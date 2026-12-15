import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { createController } = await import('../controller.js')
const { missionProjectionDefinition } = await import('../index.js')
const {
  MISSION_PLANNING_POLICY,
  buildMissionPolicy,
  buildPlanCallMarkdown,
} = await import('../tools.js')
const { checkPlanningTool } = await import('../guard.js')
const {
  evaluatePlanQuality,
  normalizePlanClarifications,
} = await import('../contract.js')
const {
  ARTIFACT_FILES,
  appendClarificationSection,
  appendPlanCriticSection,
  readArtifact,
} = await import('../artifacts.js')
const { buildMissionWireView } = await import('../projection.js')
const { kickoffMessageText } = await import('../util.js')
const { SCHEMA_VERSION, hydratePlan, migrateSnapshot, serializePlan } = await import('../state.js')
const {
  APPROVE_LABEL,
  MAX_CRITIC_LOOPS,
  REVIEW_QUESTION_ID,
  buildPlanReviewMarkdown,
} = await import('../plan-review.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }

function makeGitRepo(prefix = 'mission-interviewer-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' })
  git(repoDir, 'init', '-q', '-b', 'main')
  git(repoDir, 'config', 'user.email', 'lead@test')
  git(repoDir, 'config', 'user.name', 'lead')
  writeFileSync(join(repoDir, 'README.md'), '# Sample\n', 'utf8')
  writeFileSync(join(repoDir, 'package.json'), '{"name":"sample"}\n', 'utf8')
  git(repoDir, 'add', 'README.md', 'package.json')
  git(repoDir, 'commit', '-qm', 'init')
  return { base: realpathSync(base), repoDir: realpathSync(repoDir), stateDir: realpathSync(stateDir) }
}

function makeDeepPayload(overrides = {}) {
  return {
    title: 'Auth Pipeline Upgrade',
    summary: 'Verified entry points in src/auth.js and callers across src/routes.js; adding strict validation helper.',
    design_options: [
      { title: 'Option A — Dedicated helper', summary: 'Extract pure helper module', pros: ['Testable'], cons: ['Extra file'], chosen: true },
      { title: 'Option B — Inline route check', summary: 'Keep inline inside route handler', pros: ['Fewer files'], cons: ['Less reusable'], chosen: false },
    ],
    risks: [
      { risk: 'Legacy client token mismatch', mitigation: 'Cover v1 and v2 token formats in unit tests' },
    ],
    assertions: [
      { id: 'AUTH-01', description: 'Helper validates v1/v2 tokens and rejects malformed inputs', verify_hint: 'node --test test/auth.test.js', verifier: 'both' },
    ],
    tasks: [
      {
        id: 't1',
        subject: 'Extract token verification helper',
        description: 'Files: src/auth.js, test/auth.test.js. Contract: export verifyToken(header) -> { ok, subject, code }. Handle empty/malformed/expired tokens with backward compat. Verify via node --test test/auth.test.js. Non-goals: do not modify login UI.',
        mode: 'worktree',
        write_scopes: ['src/auth.js', 'test/auth.test.js'],
        assertion_ids: ['AUTH-01'],
      },
    ],
    ...overrides,
  }
}

function createHarness({
  repoDir,
  stateDir,
  config = {},
  onAsk = null,
  hasUserQuestions = true,
  planCritic = undefined,
}) {
  const followups = []
  const askCalls = []
  const leadAgent = {
    id: 'sess-interviewer',
    session: {
      id: 'sess-interviewer',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: leadRoute }),
    },
    model: { current: () => leadRoute, select: () => {} },
    followup: msg => followups.push(msg),
    options: leadRoute,
  }
  const services = {
    agents: { get: id => (id === leadAgent.session.id ? leadAgent : undefined) },
    subagents: { rootOf: a => (a === leadAgent ? leadAgent : undefined) },
    workingDirectory: { get: () => repoDir },
    llm: {
      resolveCallConfig: async r => ({ ...r }),
      listModels: async () => [{ id: leadRoute.model, name: 'Lead 1' }, { id: workerRoute.model, name: 'Worker 1' }],
    },
    agentTeams: {
      isEnabled: () => true,
      setEnabled: async () => {},
      listTasks: () => [],
      createTask: async (_a, req) => ({ id: `team-${req.subject}`, revision: 1, ...req }),
      updateTask: async () => {},
      getTask: () => ({ revision: 1 }),
    },
    tools: {
      definitions: () => [
        'read', 'glob', 'grep', 'write', 'edit', 'bash', 'web_search', 'web_fetch',
        'mnemon_recall', 'mnemon_document_search', 'working_directory', 'ask_user_question',
        'mission_propose_plan', 'mission_dispatch', 'mission_integrate', 'mission_validate',
        'mission_add_fix_tasks', 'mission_complete', 'mission_git_inspect', 'mission_fs_inspect',
        'mission_inspect_artifact', 'mission_catalog_search', 'mission_planning_research',
        'mission_grant_capabilities',
      ].map(name => ({ name, description: `tool ${name}`, parameters: {} })),
    },
    ...(hasUserQuestions
      ? {
        userQuestions: {
          ask: async req => {
            askCalls.push(req)
            if (typeof onAsk === 'function') return onAsk(req)
            return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
          },
        },
      }
      : {}),
  }
  const ctx = {
    get: k => services[k],
    logger: { warn() {} },
    on: () => () => {},
  }
  const control = createController(ctx, { worker: workerRoute, validator: leadRoute, ...config }, {
    stateDir,
    wakeBatchMs: 0,
    planCritic,
  })
  control.markGuardInstalled()
  return { control, leadAgent, followups, askCalls, ctx }
}

test('Interviewer policy & kickoffMessageText enforce code-first grounding, 5 axes, batching, skip/cancel rules, and clarifications call card', () => {
  assert.ok(MISSION_PLANNING_POLICY.includes('Code-First Grounding'))
  assert.ok(MISSION_PLANNING_POLICY.includes('5 trục'))
  assert.ok(MISSION_PLANNING_POLICY.includes('1–2'))
  assert.ok(MISSION_PLANNING_POLICY.includes('ASK_CANCELLED'))
  assert.ok(MISSION_PLANNING_POLICY.includes('clarifications'))
  assert.ok(!/khảo sát nhanh/i.test(MISSION_PLANNING_POLICY))

  const noUqPolicy = buildMissionPolicy({ phase: 'planning', planningDepth: 'deep', hasUserQuestions: false })
  assert.ok(noUqPolicy.includes('userQuestions'))
  assert.ok(noUqPolicy.includes('locked_spec'))
  assert.ok(noUqPolicy.includes('Adversarial Plan Critic'))

  const kickoffStd = kickoffMessageText('Build feature X')
  const kickoffDeep = kickoffMessageText('Build feature X', { deep: true })
  assert.ok(kickoffStd.includes('Code-First Grounding'))
  assert.ok(kickoffDeep.includes('Code-First Grounding'))
  assert.ok(kickoffDeep.includes('--deep'))
  assert.ok(kickoffDeep.includes('clarifications'))
  assert.ok(!/khảo sát nhanh/i.test(kickoffStd))
  assert.ok(!/khảo sát nhanh/i.test(kickoffDeep))

  const callMd = buildPlanCallMarkdown({
    title: 'Test Plan',
    summary: 'Summary',
    clarifications: {
      status: 'clarified',
      decisions: ['Use SQLite for local index'],
      assumptions: ['Default retention is 14 days'],
    },
    tasks: [{ id: 't1', subject: 'Do thing', description: 'Details', mode: 'readonly' }],
  })
  assert.ok(callMd.includes('Clarifications (`clarified`)'))
  assert.ok(callMd.includes('Use SQLite for local index'))
  assert.ok(callMd.includes('Default retention is 14 days'))
})

test('Lead ask_user_question observation tracks pendingAskInFlight in RAM, increments clarificationsAsked, bounds summary <=4KB, appends research.md under $DSH_HOME, and NEVER writes <repo>/.mission/ in planning', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-iv-track-')
  try {
    const h = createHarness({ repoDir, stateDir, config: { planningDepth: 'deep' } })
    try {
      const started = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Implement caching layer',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(started.kind, 'success')
      const plan = h.control.getPlan(h.leadAgent)
      assert.equal(plan.phase, 'planning')
      assert.equal(plan.pendingAskInFlight, false)

      const askExec = {
        agent: h.leadAgent,
        name: 'ask_user_question',
        arguments: {
          questions: [
            { id: 'q-store', question: 'Which backing store should cache use?' },
            { id: 'q-ttl', question: 'What default TTL should apply?' },
          ],
        },
      }

      // Synchronous checkToolGuard sets RAM-only pendingAskInFlight=true
      const guardRes = h.control.checkToolGuard(askExec)
      assert.equal(guardRes, undefined)
      assert.equal(plan.pendingAskInFlight, true)

      const ctxWhileAsking = h.control.renderPromptContext(h.leadAgent)
      assert.ok(ctxWhileAsking.includes('pendingAskInFlight=true'))

      // Wire projection reflects pendingAskInFlight safely through parseMissionProjectionView
      const wireWhileAsking = buildMissionWireView(plan)
      const parsedAsking = missionProjectionDefinition.stateSchema.parse(wireWhileAsking)
      assert.equal(parsedAsking.planningStats.pendingAskInFlight, true)
      assert.equal(parsedAsking.planningStats.clarificationsAsked, 0)

      // onToolResult fires BEFORE child lookup, clears pendingAskInFlight, parses JSON answers,
      // bounds summary <= 4KB, and writes [user_clarifications] strictly to $DSH_HOME/.../mission/research.md
      const giantCustom = 'X'.repeat(8_000)
      h.control.onToolResult(askExec, {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            answers: [
              { id: 'q-store', selected: ['In-memory LRU (Recommended)'] },
              { id: 'q-ttl', selected: [], custom: giantCustom },
            ],
          }),
        }],
      })

      assert.equal(plan.pendingAskInFlight, false)
      assert.equal(plan.planningStats.clarificationsAsked, 1)
      assert.equal(Boolean(plan.planningStats.interviewDismissed), false)
      assert.equal(plan.planningStats.lastClarifications.status, 'clarified')
      assert.equal(plan.planningStats.lastClarifications.answeredCount, 2)
      assert.equal(plan.planningStats.lastClarifications.skippedCount, 0)
      assert.ok(plan.planningStats.lastClarifications.summary.length <= 4_096, 'summary must be bounded <= 4KB')
      assert.equal(plan.planningStats.researchArtifact, ARTIFACT_FILES.research)

      // Rule R5: ZERO <repo>/.mission/ writes during planning!
      assert.equal(existsSync(join(repoDir, '.mission')), false)

      // research.md under $DSH_HOME contains [user_clarifications] section
      const art = readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'research' })
      assert.equal(art.ok, true)
      assert.ok(art.value.text.includes('## [user_clarifications]'))
      assert.ok(art.value.text.includes('In-memory LRU (Recommended)'))

      // Context & projection reflect clarificationsAsked=1
      const ctxAfter = h.control.renderPromptContext(h.leadAgent)
      assert.ok(ctxAfter.includes('clarificationsAsked=1'))
      assert.ok(!ctxAfter.includes('pendingAskInFlight=true'))

      const wireAfter = buildMissionWireView(plan)
      const parsedAfter = missionProjectionDefinition.stateSchema.parse(wireAfter)
      assert.equal(parsedAfter.planningStats.clarificationsAsked, 1)
      assert.equal(parsedAfter.planningStats.pendingAskInFlight, false)
      assert.equal(parsedAfter.planningStats.lastClarifications.answeredCount, 2)

      // State serialization & hydration round-trips cleanly at SCHEMA_VERSION = 4
      const snap = serializePlan(plan)
      assert.equal(snap.version, SCHEMA_VERSION)
      assert.equal(snap.version, 4)
      const hydrated = hydratePlan(migrateSnapshot(snap))
      assert.equal(hydrated.planningStats.clarificationsAsked, 1)
      assert.equal(hydrated.planningStats.lastClarifications.status, 'clarified')
      assert.equal(hydrated.planningStats.lastClarifications.answeredCount, 2)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('Skip ({ selected: [] }) and ASK_CANCELLED (result.isError) record non-looping state and never trigger interviewNudge', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-iv-skip-')
  try {
    // 1. All-skipped answers -> status='skipped_by_user', clarificationsAsked=1, no deadlock
    const hSkip = createHarness({ repoDir, stateDir: join(stateDir, 'skip'), config: { planningDepth: 'deep' } })
    try {
      await hSkip.control.handler({
        agent: hSkip.leadAgent,
        rawInput: 'Refactor scheduler',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = hSkip.control.getPlan(hSkip.leadAgent)
      const askExec = {
        agent: hSkip.leadAgent,
        name: 'ask_user_question',
        arguments: { questions: [{ id: 'q1', question: 'Pick strategy?' }, { id: 'q2', question: 'Pick timeout?' }] },
      }
      hSkip.control.checkToolGuard(askExec)
      hSkip.control.onToolResult(askExec, {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({ answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: [] }] }),
        }],
      })
      assert.equal(plan.pendingAskInFlight, false)
      assert.equal(plan.planningStats.clarificationsAsked, 1)
      assert.equal(plan.planningStats.lastClarifications.status, 'skipped_by_user')
      assert.equal(plan.planningStats.lastClarifications.answeredCount, 0)
      assert.equal(plan.planningStats.lastClarifications.skippedCount, 2)
      assert.equal(existsSync(join(repoDir, '.mission')), false)

      const qualityAfterSkip = evaluatePlanQuality({
        tasks: makeDeepPayload().tasks,
        validationContract: [{ id: 'A1', verifyHint: 'npm test' }],
        designOptions: makeDeepPayload().design_options,
        risks: makeDeepPayload().risks,
        deepPlanning: true,
        planningStats: { ...plan.planningStats, researchRuns: 1 },
        hasUserQuestions: true,
      })
      assert.equal(qualityAfterSkip.ok, true)
      assert.equal(qualityAfterSkip.interviewNudge, false)
    } finally {
      await hSkip.control.dispose()
    }

    // 2. ASK_CANCELLED -> sets interviewDismissed=true, appends research.md, surfaces non-loop note in <mission-state>
    const hCancel = createHarness({ repoDir, stateDir: join(stateDir, 'cancel'), config: { planningDepth: 'deep' } })
    try {
      await hCancel.control.handler({
        agent: hCancel.leadAgent,
        rawInput: 'Refactor scheduler cancel case',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = hCancel.control.getPlan(hCancel.leadAgent)
      const askExec = {
        agent: hCancel.leadAgent,
        name: 'ask_user_question',
        arguments: { questions: [{ id: 'q1', question: 'Pick mode?' }] },
      }
      hCancel.control.checkToolGuard(askExec)
      assert.equal(plan.pendingAskInFlight, true)
      hCancel.control.onToolResult(askExec, {
        isError: true,
        error: { code: 'ASK_CANCELLED', message: 'User closed question card' },
        content: [{ type: 'text', text: 'ASK_CANCELLED' }],
      })

      assert.equal(plan.pendingAskInFlight, false)
      assert.equal(plan.planningStats.clarificationsAsked, 1)
      assert.equal(plan.planningStats.interviewDismissed, true)
      assert.equal(plan.planningStats.lastClarifications.cancelled, true)

      const promptCtx = hCancel.control.renderPromptContext(hCancel.leadAgent)
      assert.ok(promptCtx.includes('interviewDismissed=true'))
      assert.ok(promptCtx.includes('KHÔNG mở lại popup ask_user_question'))

      const art = readArtifact(join(stateDir, 'cancel'), { sessionId: hCancel.leadAgent.session.id, kind: 'research' })
      assert.equal(art.ok, true)
      assert.ok(art.value.text.includes('## [user_clarifications]'))
      assert.ok(art.value.text.includes('Cancelled/Dismissed:** yes'))

      const qualityAfterCancel = evaluatePlanQuality({
        tasks: makeDeepPayload().tasks,
        validationContract: [{ id: 'A1', verifyHint: 'npm test' }],
        designOptions: makeDeepPayload().design_options,
        risks: makeDeepPayload().risks,
        deepPlanning: true,
        planningStats: { researchRuns: 1, clarificationsAsked: 0, interviewDismissed: true },
        hasUserQuestions: true,
      })
      assert.equal(qualityAfterCancel.ok, true)
      assert.equal(qualityAfterCancel.interviewNudge, false)
    } finally {
      await hCancel.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('evaluatePlanQuality & proposePlan enforce 1-time non-deadlocking interviewNudge and respect locked_spec / headless / 1-worktree standard', async () => {
  // Pure unit validation of normalizePlanClarifications
  assert.equal(normalizePlanClarifications(null), null)
  assert.deepEqual(
    normalizePlanClarifications({ status: 'locked_spec', decisions: ['D1'], assumptions: ['A1'] }),
    { status: 'locked_spec', decisions: ['D1'], assumptions: ['A1'] },
  )
  assert.throws(() => normalizePlanClarifications({ status: 'bogus' }), /không hợp lệ/)

  // 1-worktree standard plan keeps zero friction (preserves 340 baseline tests)
  const stdOneWt = evaluatePlanQuality({
    tasks: [{ id: 't1', mode: 'worktree', description: 'Short edit' }],
    deepPlanning: false,
    hasUserQuestions: true,
  })
  assert.deepEqual(stdOneWt, { ok: true, issues: [], researchNudge: false })

  // Deep plan with researchRuns=1, clarificationsAsked=0, no clarifications.status, hasUserQuestions=true -> 1-time interviewNudge
  const deepSample = makeDeepPayload()
  const baseDeepArgs = {
    tasks: deepSample.tasks,
    validationContract: [{ id: 'AUTH-01', verifyHint: 'node --test' }],
    designOptions: deepSample.design_options,
    risks: deepSample.risks,
    deepPlanning: true,
  }
  const nudged = evaluatePlanQuality({
    ...baseDeepArgs,
    planningStats: { researchRuns: 1, clarificationsAsked: 0, interviewNudged: false },
    hasUserQuestions: true,
  })
  assert.equal(nudged.ok, false)
  assert.equal(nudged.researchNudge, false)
  assert.equal(nudged.interviewNudge, true)
  assert.match(nudged.issues[0], /ask_user_question[\s\S]*locked_spec/i)

  // Retry after interviewNudged=true -> passes (zero deadlock!)
  const afterNudge = evaluatePlanQuality({
    ...baseDeepArgs,
    planningStats: { researchRuns: 1, clarificationsAsked: 0, interviewNudged: true },
    hasUserQuestions: true,
  })
  assert.equal(afterNudge.ok, true)
  assert.equal(afterNudge.interviewNudge, false)

  // Explicit clarifications.status='locked_spec' -> passes on 1st call
  const lockedSpec = evaluatePlanQuality({
    ...baseDeepArgs,
    planningStats: { researchRuns: 1, clarificationsAsked: 0, interviewNudged: false },
    clarifications: { status: 'locked_spec', decisions: ['Spec fully defined'], assumptions: [] },
    hasUserQuestions: true,
  })
  assert.equal(lockedSpec.ok, true)
  assert.equal(lockedSpec.interviewNudge, false)

  // Headless (hasUserQuestions=false) -> never nudges
  const headless = evaluatePlanQuality({
    ...baseDeepArgs,
    planningStats: { researchRuns: 1, clarificationsAsked: 0, interviewNudged: false },
    hasUserQuestions: false,
  })
  assert.equal(headless.ok, true)
  assert.equal(headless.interviewNudge, false)

  // E2E proposePlan 1-time non-deadlocking interviewNudge + clarifications rendered in PlanReviewPanel
  const { base, repoDir, stateDir } = makeGitRepo('mission-iv-nudge-')
  try {
    const h = createHarness({
      repoDir,
      stateDir,
      config: { planningDepth: 'deep', maxPlanCriticRounds: 1, planCriticMode: 'blocking' },
      planCritic: async () => ({
        ok: true,
        verdict: 'APPROVE',
        summary: 'All paths verified.',
        verifiedPaths: ['src/auth.js'],
        criticalFindings: [],
        warnings: [],
        openQuestions: [],
        at: new Date().toISOString(),
      }),
    })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Upgrade auth pipeline',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = h.control.getPlan(h.leadAgent)
      // Simulate research already completed so ONLY interviewNudge fires
      plan.planningStats = { researchRuns: 1, catalogSearches: 0, researchArtifact: 'research.md', qualityRetries: 0 }

      // Call 1: rejected once by interviewNudge (even via mission_critic_plan)
      await assert.rejects(
        () => h.control.criticPlan(h.leadAgent, deepSample, { signal: new AbortController().signal }),
        /ask_user_question[\s\S]*clarifications/i,
      )
      assert.equal(h.askCalls.length, 0)
      assert.equal(plan.planningStats.interviewNudged, true)
      assert.equal(plan.inFlightReview, false)

      // Call 2: mission_critic_plan starts async Critic -> settles APPROVE -> proposePlan opens Review Card!
      const startedCritic = await h.control.criticPlan(h.leadAgent, {
        ...deepSample,
        clarifications: {
          status: 'locked_spec',
          decisions: ['Keep v1 token format backward compatible'],
          assumptions: ['Timeout remains 30s'],
        },
      }, { signal: new AbortController().signal })
      assert.equal(startedCritic.status, 'critic_started')
      for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.inFlightCritic); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      const approved = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
      assert.equal(approved.approved, true)
      assert.equal(h.askCalls.length, 1)
      const cardDetail = h.askCalls[0].questions[0].detail
      assert.ok(cardDetail.includes('Quyết định đã chốt & Giả định (Clarifications)'))
      assert.ok(cardDetail.includes('Keep v1 token format backward compatible'))
      assert.ok(cardDetail.includes('Timeout remains 30s'))
      assert.ok(cardDetail.includes('Thẩm định Phản biện (Adversarial Plan Critic)'))
      assert.ok(cardDetail.includes('APPROVE'))
      assert.deepEqual(plan.clarifications, {
        status: 'locked_spec',
        decisions: ['Keep v1 token format backward compatible'],
        assumptions: ['Timeout remains 30s'],
      })
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('guard.js & controller.js block ask_user_question with MISSION_PLANNING_REVIEW_LOCKED while inFlightReview === true', async () => {
  // Pure guard unit check
  assert.equal(checkPlanningTool('ask_user_question', { approved: false, phase: 'planning', inFlightReview: false }), undefined)
  const locked = checkPlanningTool('ask_user_question', { approved: false, phase: 'planning', inFlightReview: true })
  assert.ok(locked)
  assert.equal(locked.info.code, 'MISSION_PLANNING_REVIEW_LOCKED')
  // Other safe read-only tools remain allowed even while review is in flight
  assert.equal(checkPlanningTool('read', { approved: false, phase: 'planning', inFlightReview: true }), undefined)
  // After approval, ask_user_question is not blocked by planning guard
  assert.equal(checkPlanningTool('ask_user_question', { approved: true, phase: 'executing', inFlightReview: true }), undefined)

  // Controller E2E: while proposePlan is waiting inside userQuestions.ask (inFlightReview === true),
  // Lead calling ask_user_question is rejected with MISSION_PLANNING_REVIEW_LOCKED and does not mutate stats
  const { base, repoDir, stateDir } = makeGitRepo('mission-iv-lock-')
  try {
    let releaseCard
    const cardGate = new Promise(resolve => { releaseCard = resolve })
    let guardDenialDuringCard = null
    const h = createHarness({
      repoDir,
      stateDir,
      config: { planningDepth: 'auto' },
      onAsk: async () => {
        guardDenialDuringCard = h.control.checkToolGuard({
          agent: h.leadAgent,
          name: 'ask_user_question',
          arguments: { questions: [{ id: 'overlap', question: 'Should not overlap' }] },
        })
        await cardGate
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Small readonly audit',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = h.control.getPlan(h.leadAgent)
      const proposePromise = h.control.proposePlan(h.leadAgent, {
        title: 'Audit',
        summary: 'Readonly audit of README.md',
        tasks: [{ id: 'ro1', subject: 'Inspect README', description: 'Check README', mode: 'readonly' }],
      }, { signal: new AbortController().signal })

      // Wait until onAsk has captured the guard check
      await new Promise(r => setTimeout(r, 20))
      assert.equal(plan.inFlightReview, true)
      assert.equal(guardDenialDuringCard?.info?.code, 'MISSION_PLANNING_REVIEW_LOCKED')
      assert.equal(plan.pendingAskInFlight, false, 'denied ask_user_question must not set pendingAskInFlight')

      // Guard-blocked onToolResult must NOT increment clarificationsAsked, set interviewDismissed,
      // or clobber pendingAskInFlight (both result.info.code and result.error.code shapes)
      plan.pendingAskInFlight = true
      h.control.onToolResult(
        { agent: h.leadAgent, name: 'ask_user_question', arguments: { questions: [{ id: 'overlap', question: 'Overlap' }] } },
        { isError: true, info: { code: 'MISSION_PLANNING_REVIEW_LOCKED' } },
      )
      h.control.onToolResult(
        { agent: h.leadAgent, name: 'ask_user_question', arguments: { questions: [{ id: 'overlap', question: 'Overlap 2' }] } },
        { isError: true, error: { code: 'MISSION_PLANNING_REVIEW_LOCKED', message: 'Review locked' } },
      )
      assert.equal(plan.pendingAskInFlight, true, 'MISSION_* guard denial must not mutate pendingAskInFlight')
      assert.equal(plan.planningStats?.clarificationsAsked ?? 0, 0)
      assert.equal(Boolean(plan.planningStats?.interviewDismissed), false)

      releaseCard()
      const res = await proposePromise
      assert.equal(res.approved, true)
      assert.equal(plan.inFlightReview, false)
      assert.equal(plan.pendingAskInFlight, false, 'proposePlan approval must clear any stale pendingAskInFlight')
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('timed-mode ask_user_question { pending: true } does not increment clarificationsAsked or pollute research.md, and stale pendingAskInFlight never leaks past planning', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-iv-timed-')
  try {
    const h = createHarness({ repoDir, stateDir, config: { planningDepth: 'auto' } })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Small timed-mode check',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = h.control.getPlan(h.leadAgent)
      const askExec = {
        agent: h.leadAgent,
        name: 'ask_user_question',
        arguments: { questions: [{ id: 'q-timed', question: 'Prefer A or B?' }] },
      }

      // 1. Timed mode foreground timeout via result.value.pending === true
      h.control.checkToolGuard(askExec)
      assert.equal(plan.pendingAskInFlight, true)
      h.control.onToolResult(askExec, {
        isError: false,
        value: { pending: true, callId: 'call-123', message: 'Still waiting for user' },
        content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: 'call-123', message: 'Still waiting for user' }) }],
      })
      assert.equal(plan.pendingAskInFlight, true, 'Phase 0: timed-mode pending result keeps pendingAskInFlight (card still open)')
      assert.equal(plan.pendingAskCallId, 'call-123')
      assert.equal(plan.planningStats?.clarificationsAsked ?? 0, 0)
      assert.equal(plan.planningStats?.lastClarifications ?? null, null)
      assert.equal(readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'research' }).ok, false)

      // 2. Timed mode via JSON content only (no result.value)
      h.control.checkToolGuard(askExec)
      h.control.onToolResult(askExec, {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: 'call-456' }) }],
      })
      assert.equal(plan.planningStats?.clarificationsAsked ?? 0, 0)
      assert.equal(readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'research' }).ok, false)

      // 3. Stale pendingAskInFlight left from an aborted turn / F5 is healed on proposePlan entry
      //    and NEVER leaks into executing/completed projection wire view!
      plan.pendingAskInFlight = true
      const approved = await h.control.proposePlan(h.leadAgent, {
        title: 'Timed Audit',
        summary: 'Readonly audit after stale pendingAskInFlight',
        tasks: [{ id: 'ro1', subject: 'Check README', description: 'Read README', mode: 'readonly' }],
      }, { signal: new AbortController().signal })
      assert.equal(approved.approved, true)
      assert.equal(plan.phase, 'executing')
      assert.equal(plan.pendingAskInFlight, false)

      // Even if a plan in executing/completed somehow carries pendingAskInFlight=true in RAM,
      // projection.js gates it strictly on phase === 'planning' && !approved.
      plan.pendingAskInFlight = true
      plan.planningStats = { researchRuns: 0, catalogSearches: 0, researchArtifact: null, qualityRetries: 0, clarificationsAsked: 0 }
      const execView = buildMissionWireView(plan)
      assert.equal(execView.planningStats.pendingAskInFlight, false)
      const parsedExec = missionProjectionDefinition.stateSchema.parse(execView)
      assert.equal(parsedExec.planningStats.pendingAskInFlight, false)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('plan-review.js Plan Critic loop: deep-only gating, configurable REVISE cap (default 2, test with 1), planHash cache, fail-closed on error, research.md persistence, and inFlightReview cleanup', async () => {
  assert.equal(MAX_CRITIC_LOOPS, 2) // ADR-0012 default blocking rounds; test overrides maxPlanCriticRounds: 1
  const { base, repoDir, stateDir } = makeGitRepo('mission-critic-loop-')
  try {
    let criticCalls = 0
    let criticMode = 'revise'
    const h = createHarness({
      repoDir,
      stateDir,
      config: { planningDepth: 'deep', maxPlanCriticRounds: 1, planCriticMode: 'blocking' },
      planCritic: async (_svc, _agent, candidatePlan) => {
        criticCalls++
        if (criticMode === 'revise') {
          return {
            ok: true,
            verdict: 'REVISE',
            summary: 'Missing caller update in src/routes.js.',
            verifiedPaths: ['src/auth.js'],
            criticalFindings: [{ area: 'callers', message: 'src/routes.js still calls legacy parseToken()', evidence: 'src/routes.js:42' }],
            warnings: ['Verify token clock skew'],
            openQuestions: ['Should expired v1 tokens return 401 or 403?'],
            modelLabel: 'p/validator-1',
            at: new Date().toISOString(),
          }
        }
        if (criticMode === 'throw') {
          throw new Error('Upstream 524 timeout')
        }
        return {
          ok: true,
          verdict: 'APPROVE_WITH_NOTES',
          summary: `Verified updated plan (${candidatePlan.title}).`,
          verifiedPaths: ['src/auth.js', 'src/routes.js'],
          criticalFindings: [],
          warnings: ['Keep test runtime under 5s'],
          openQuestions: [],
          modelLabel: 'p/validator-1',
          at: new Date().toISOString(),
        }
      },
    })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Upgrade auth pipeline',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = h.control.getPlan(h.leadAgent)
      plan.planningStats = { researchRuns: 1, catalogSearches: 0, researchArtifact: 'research.md', qualityRetries: 0, clarificationsAsked: 1 }

      const payload1 = makeDeepPayload({ clarifications: { status: 'clarified', decisions: ['Return 401 on expired tokens'] } })

      // 1. First submit via mission_critic_plan: Critic settles REVISE -> increments criticLoopsUsed=1; proposePlan returns revise without card
      const waitSettled = async p => {
        for (let i = 0; i < 100 && (p.jobs.size > 0 || p.inFlightCritic); i++) {
          await new Promise(r => setTimeout(r, 10))
        }
      }
      const crit1 = await h.control.criticPlan(h.leadAgent, payload1, { signal: new AbortController().signal })
      assert.equal(crit1.status, 'critic_started')
      await waitSettled(plan)
      const reviseRes1 = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
      assert.equal(reviseRes1.status, 'revise')
      assert.equal(reviseRes1.approved, false)
      assert.match(
        String(reviseRes1.feedback ?? ''),
        /Adversarial Plan Critic[\s\S]*src\/routes\.js still calls legacy parseToken/i,
      )
      assert.equal(criticCalls, 1)
      assert.equal(h.askCalls.length, 0)
      assert.equal(plan.inFlightReview, false)
      assert.equal(plan.planningStats.criticRuns, 1)
      assert.equal(plan.planningStats.criticLoopsUsed, 1)
      assert.equal(plan.planningStats.lastCritic.verdict, 'REVISE')
      assert.equal(existsSync(join(repoDir, '.mission')), false)

      // research.md contains [plan_critic] entry
      const art1 = readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'research' })
      assert.equal(art1.ok, true)
      assert.ok(art1.value.text.includes('## [plan_critic]'))
      assert.ok(art1.value.text.includes('src/routes.js still calls legacy parseToken()'))

      // 2. Identical re-submission hits computePlanHash cache (NO extra LLM critic call!)
      //    and hits MAX_CRITIC_LOOPS=1 -> fails open into PlanReviewPanel with prominent warning banner!
      //    Force revise on card so plan stays in planning for test #3.
      let cardChoice = 'revise'
      const h2 = createHarness({
        repoDir,
        stateDir: join(stateDir, 'loop2'),
        config: { planningDepth: 'deep', maxPlanCriticRounds: 1, planCriticMode: 'blocking' },
        onAsk: async () => (cardChoice === 'approve'
          ? { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
          : { answers: [{ id: REVIEW_QUESTION_ID, selected: ['Chỉnh sửa kế hoạch'] }] }),
        planCritic: async () => {
          criticCalls++
          if (criticMode === 'throw') throw new Error('Upstream 524 timeout')
          return {
            ok: true,
            verdict: 'REVISE',
            summary: 'Missing caller update.',
            verifiedPaths: ['src/auth.js'],
            criticalFindings: [{ area: 'callers', message: 'Caller missing', evidence: 'src/routes.js:42' }],
            warnings: [],
            openQuestions: [],
            modelLabel: 'p/validator-1',
            at: new Date().toISOString(),
          }
        },
      })
      try {
        criticCalls = 0
        criticMode = 'revise'
        await h2.control.handler({
          agent: h2.leadAgent,
          rawInput: 'Upgrade auth pipeline 2',
          attachments: [],
          signal: new AbortController().signal,
        })
        const p2 = h2.control.getPlan(h2.leadAgent)
        p2.planningStats = { researchRuns: 1, catalogSearches: 0, researchArtifact: null, qualityRetries: 0, clarificationsAsked: 1 }

        // First call -> criticPlan settles REVISE (criticCalls=1) -> proposePlan returns revise
        const cRev1 = await h2.control.criticPlan(h2.leadAgent, payload1, { signal: new AbortController().signal })
        assert.equal(cRev1.status, 'critic_started')
        await waitSettled(p2)
        const rev1 = await h2.control.proposePlan(h2.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
        assert.equal(rev1.status, 'revise')
        assert.equal(rev1.approved, false)
        assert.equal(criticCalls, 1)

        // Identical re-submit to mission_critic_plan -> cached (still criticCalls=1) + hits MAX_CRITIC_LOOPS=1 -> opens card with red warning banner
        const cRev2 = await h2.control.criticPlan(h2.leadAgent, payload1, { signal: new AbortController().signal })
        assert.equal(cRev2.status, 'cached_loop_cap')
        assert.equal(cRev2.ready_to_propose, true)
        const openRes = await h2.control.proposePlan(h2.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
        assert.equal(criticCalls, 1, 'identical planHash must hit critic cache without extra LLM call')
        assert.equal(h2.askCalls.length, 1)
        assert.equal(openRes.status, 'revise')
        assert.ok(h2.askCalls[0].questions[0].detail.includes('CẢNH BÁO ĐỎ — PLAN CRITIC CHƯA DUYỆT'))
        assert.ok(h2.askCalls[0].questions[0].detail.includes('Caller missing'))

        // Modified plan with critic throwing -> fails closed in blocking mode (no Review Card, stalled, releases inFlightReview)
        criticMode = 'throw'
        cardChoice = 'approve'
        const payload2 = makeDeepPayload({
          title: 'Auth Pipeline Upgrade v2',
          clarifications: { status: 'clarified', decisions: ['Return 401'] },
          tasks: [{
            ...payload1.tasks[0],
            write_scopes: ['src/auth.js', 'src/routes.js', 'test/auth.test.js'],
          }],
        })
        let errConcluded = 0
        const cErr = await h2.control.criticPlan(h2.leadAgent, payload2, { signal: new AbortController().signal })
        assert.equal(cErr.status, 'critic_started')
        await waitSettled(p2)
        const errOpenRes = await h2.control.proposePlan(h2.leadAgent, { use_verified_draft: true }, {
          signal: new AbortController().signal,
          concludeTurn: () => { errConcluded++ },
        })
        assert.equal(criticCalls, 2)
        assert.equal(errOpenRes.status, 'critic_error')
        assert.equal(errOpenRes.approved, false)
        assert.equal(h2.askCalls.length, 1, 'Review Card must NOT open on blocking Critic timeout/error')
        assert.equal(errConcluded, 1)
        assert.equal(p2.planningState, 'stalled')
        assert.equal(p2.planningBlockedReason, 'critic_timeout')
        assert.equal(p2.inFlightReview, false)
        assert.equal(p2.planningStats.lastCritic.verdict, 'ERROR')
        assert.match(errOpenRes.message, /blocking/i)
      } finally {
        await h2.control.dispose()
      }
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('artifacts.js appendClarificationSection & appendPlanCriticSection preserve FIFO research.md sections cleanly, and buildPlanReviewMarkdown renders both sections', () => {
  let doc = appendClarificationSection('', {
    objective: 'Test objective',
    status: 'clarified',
    summary: '- **Scope?**: Backend only',
    answeredCount: 1,
    skippedCount: 0,
    at: 1_700_000_000_000,
  })
  doc = appendPlanCriticSection(doc, {
    objective: 'Test objective',
    verdict: 'APPROVE_WITH_NOTES',
    summary: 'Paths checked.',
    modelLabel: 'p/v1',
    planHash: 'a'.repeat(64),
    verifiedPaths: ['src/index.js'],
    criticalFindings: [],
    warnings: ['Double check error code'],
    openQuestions: [],
    at: 1_700_000_010_000,
  })
  assert.ok(doc.includes('## [user_clarifications]'))
  assert.ok(doc.includes('## [plan_critic]'))
  assert.ok(doc.includes('Backend only'))
  assert.ok(doc.includes('APPROVE_WITH_NOTES'))

  const md = buildPlanReviewMarkdown({
    title: 'Sample',
    objective: 'Obj',
    summary: 'Sum',
    tasks: [{ id: 't1', subject: 'S', description: 'D', mode: 'readonly', blockedBy: [], writeScopes: [] }],
    clarifications: { status: 'clarified', decisions: ['D1'], assumptions: ['A1'] },
    lastCritic: {
      verdict: 'APPROVE_WITH_NOTES',
      summary: 'Verified',
      verifiedPaths: ['src/a.js'],
      criticalFindings: [],
      warnings: ['Watch memory usage'],
      openQuestions: [],
      modelLabel: 'p/v1',
    },
    live: {
      lead: leadRoute,
      worker: workerRoute,
      validator: leadRoute,
      maxWorkers: 2,
      maxValidationRounds: 3,
      validatorMode: 'dual',
    },
    displayNames: new Map(),
  })
  assert.ok(md.includes('### Quyết định đã chốt & Giả định (Clarifications)'))
  assert.ok(md.includes('### Thẩm định Phản biện (Adversarial Plan Critic)'))
  assert.ok(md.includes('Watch memory usage'))
})

test('plan-review.js aborts cleanly on epoch change during async Plan Critic await and always releases inFlightReview in finally', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-critic-epoch-')
  try {
    let releaseCritic
    const criticGate = new Promise(resolve => { releaseCritic = resolve })
    const h = createHarness({
      repoDir,
      stateDir,
      config: { planningDepth: 'deep', maxPlanCriticRounds: 1, planCriticMode: 'blocking' },
      planCritic: async () => {
        await criticGate
        return {
          ok: true,
          verdict: 'APPROVE',
          summary: 'Late approval',
          verifiedPaths: [],
          criticalFindings: [],
          warnings: [],
          openQuestions: [],
          at: new Date().toISOString(),
        }
      },
    })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Upgrade auth pipeline epoch guard',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = h.control.getPlan(h.leadAgent)
      plan.planningStats = { researchRuns: 1, catalogSearches: 0, researchArtifact: null, qualityRetries: 0, clarificationsAsked: 1 }

      const criticStart = await h.control.criticPlan(
        h.leadAgent,
        makeDeepPayload({ clarifications: { status: 'locked_spec' } }),
        { signal: new AbortController().signal },
      )
      assert.equal(criticStart.status, 'critic_started')
      await new Promise(r => setTimeout(r, 15))
      assert.equal(plan.inFlightCritic, true, 'Critic runs under inFlightCritic, not inFlightReview (Phase 0 lock separation)')
      assert.equal(plan.inFlightReview, false, 'inFlightReview is set only when the human Review Card actually opens')
      // Simulate concurrent pause / epoch bump while Plan Critic is running in background
      plan.epoch++
      releaseCritic()
      for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.inFlightCritic); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      assert.equal(plan.inFlightCritic, false, 'inFlightCritic must be released when epoch changes')
      assert.equal(plan.inFlightReview, false, 'inFlightReview must stay false')
      assert.equal(h.askCalls.length, 0)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('0.5.1 controller.getLiveActivity exposes live pendingAskInFlight during planning ask_user_question and clears on tool result', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-live-ask-')
  try {
    const h = createHarness({ repoDir, stateDir })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Clarify API contract before planning',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = h.control.getPlan(h.leadAgent)
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).pendingAskInFlight, false)

      const askExec = {
        agent: h.leadAgent,
        name: 'ask_user_question',
        arguments: { questions: [{ id: 'q1', header: 'Q1', question: 'Confirm choice?' }] },
      }
      assert.equal(h.control.checkToolGuard(askExec), undefined)
      assert.equal(plan.pendingAskInFlight, true)
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).pendingAskInFlight, true)

      h.control.onToolResult(askExec, {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({ answers: [{ id: 'q1', selected: ['A'] }] }),
        }],
      })
      assert.equal(plan.pendingAskInFlight, false)
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).pendingAskInFlight, false)
      assert.equal(plan.planningStats.clarificationsAsked, 1)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

