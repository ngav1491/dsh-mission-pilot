import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const HOST_INSTALL = process.env.DSH_INSTALL_DIR
const hostRequire = createRequire(import.meta.url)
const { validateJsonSchemaValue } = await import(
  pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-tools', { paths: [HOST_INSTALL] }))
)

const {
  Config,
  DEFAULT_ACTIVATION_WAIT_TIMEOUT_MS,
  DEFAULT_MAX_PLAN_CRITIC_ROUNDS,
  DEFAULT_PLAN_CRITIC_MODE,
  computePlanningBudgetMs,
  effectiveBlockingCriticRounds,
  normalizeConfig,
} = await import('../models.js')
const { ALLOWED_WORKSPACE_OVERRIDE_KEYS } = await import('../workspace-config.js')
const { createController } = await import('../controller.js')
const {
  APPROVE_LABEL,
  REVIEW_QUESTION_ID,
  SCOPE_EXPANSION_CONFIRM_LABEL,
  SCOPE_EXPANSION_DENY_LABEL,
  SCOPE_EXPANSION_QUESTION_ID,
} = await import('../plan-review.js')
const { readArtifact } = await import('../artifacts.js')
const {
  collectApprovedWriteScopes,
  findScopesOutsideApproved,
  isScopeCoveredByApproved,
} = await import('../contract.js')
const { hydratePlan, serializePlan } = await import('../state.js')
const {
  PLAN_CRITIC_READ_BUDGET_TOOLS,
  READONLY_ALLOWED_TOOLS,
  checkPlanCriticReadBudget,
  checkPlanningTool,
  checkReadonlyTool,
  checkUserTestingTool,
} = await import('../guard.js')
const { spillSessionSubdir } = await import('../platform.js')
const {
  buildRoleAllowlist,
  classifyToolGroup,
  isWriteOrMutatingTool,
} = await import('../capabilities.js')
const { registerMissionTools, buildMissionPolicy } = await import('../tools.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }
const validatorRoute = { provider: 'p', model: 'validator-1' }

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function makeGitRepo(prefix = 'mission-adr0012-') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  mkdirSync(join(repoDir, 'test'), { recursive: true })
  git(repoDir, 'init', '-q')
  git(repoDir, 'config', 'user.email', 'adr0012@example.com')
  git(repoDir, 'config', 'user.name', 'ADR0012 Test')
  writeFileSync(join(repoDir, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
  writeFileSync(join(repoDir, 'src', 'outside.js'), 'export const outside = 1\n', 'utf8')
  writeFileSync(join(repoDir, 'test', 'a.test.js'), '// test\n', 'utf8')
  git(repoDir, 'add', '.')
  git(repoDir, 'commit', '-q', '-m', 'init')
  return { base, repoDir, stateDir }
}

function makeHarness({
  repoDir,
  stateDir,
  spillRoot = null,
  config = {},
  onAsk = null,
  onCritic = null,
  onDispatch = null,
} = {}) {
  const askCalls = []
  const criticCalls = []
  const followups = []
  const disarmEvents = []
  let activeGoal = { id: 'goal-1', phase: 'active', activation: 'armed', revision: 1, roundsStarted: 0, maxGoalRounds: 48 }

  const leadAgent = {
    id: 'lead-adr0012',
    session: {
      id: 'lead-adr0012',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: leadRoute }),
      appendPluginRecord() {},
    },
    model: { current: () => leadRoute, select() {} },
    followup(content) { followups.push(content) },
    options: leadRoute,
  }

  const services = {
    agents: { get: id => (id === leadAgent.session.id ? leadAgent : undefined) },
    subagents: { rootOf: a => (a === leadAgent ? leadAgent : undefined), interrupt() {} },
    workingDirectory: { get: () => repoDir },
    llm: { resolveCallConfig: async r => ({ ...r }), listModels: async () => [] },
    goals: {
      get: () => activeGoal,
      disarm: () => {
        activeGoal = activeGoal ? { ...activeGoal, activation: 'disarmed' } : null
        disarmEvents.push('disarm')
      },
      clear: () => { activeGoal = null },
      pause: () => {},
    },
    agentTeams: {
      isEnabled: () => true,
      setEnabled: async () => {},
      listTasks: () => [],
      createTask: async (_a, r) => ({ id: `team-${r.subject}`, revision: 1, ...r }),
      updateTask: async () => {},
      getTask: () => ({ revision: 1 }),
    },
    userQuestions: {
      ask: async req => {
        askCalls.push(req)
        if (typeof onAsk === 'function') return onAsk(req)
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    },
  }
  const ctx = {
    get: key => services[key],
    logger: { warn() {} },
    on: () => () => {},
  }
  const control = createController(ctx, {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    ...config,
  }, {
    stateDir,
    ...(spillRoot ? { spillRoot } : {}),
    wakeBatchMs: 0,
    planCritic: async (_svc, _agent, candidatePlan, signal) => {
      criticCalls.push(candidatePlan)
      if (typeof onCritic === 'function') return onCritic(candidatePlan, criticCalls.length, signal)
      return {
        ok: true,
        verdict: 'APPROVE',
        summary: 'Plan verified.',
        verifiedPaths: ['src/a.js'],
        criticalFindings: [],
        warnings: [],
        openQuestions: [],
        childId: `critic-child-${criticCalls.length}`,
        modelLabel: 'p/validator-1',
        at: new Date().toISOString(),
      }
    },
    ...(onDispatch ? { dispatch: onDispatch } : {}),
  })
  control.markGuardInstalled()
  return { control, ctx, leadAgent, askCalls, criticCalls, followups, disarmEvents }
}

function makeDeepPayload(overrides = {}) {
  return {
    title: 'Strict Final Plan Gate',
    summary: 'Verified src/a.js and test/a.test.js entries before locking execution write scopes.',
    clarifications: {
      status: 'locked_spec',
      decisions: ['Freeze post-approval write scopes to approved list'],
      assumptions: [],
    },
    design_options: [
      { title: 'Option A', summary: 'Freeze scopes upon approval', chosen: true },
      { title: 'Option B', summary: 'Unbounded fix-task scopes', chosen: false },
    ],
    risks: [
      { risk: 'Scope creep after approval', mitigation: 'Require explicit confirmation outside approvedWriteScopes' },
    ],
    assertions: [
      { id: 'A-1', description: 'src/a.js change verified cleanly', verify_hint: 'node --test test/a.test.js', verifier: 'both' },
    ],
    tasks: [
      {
        id: 't1',
        subject: 'Update a.js safely',
        description: 'Files: src/a.js. Contract: export const a = 2. Edge cases: keep exports backward-compatible. Verify: node --test test/a.test.js. Non-goals: do not touch src/outside.js.',
        mode: 'worktree',
        write_scopes: ['src/a.js'],
        assertion_ids: ['A-1'],
      },
    ],
    ...overrides,
  }
}

test('ADR-0012 §1: defaults (blocking, 2 rounds, 120s activation wait), deep-only gating, and policy strings', async () => {
  assert.equal(DEFAULT_PLAN_CRITIC_MODE, 'blocking')
  assert.equal(DEFAULT_MAX_PLAN_CRITIC_ROUNDS, 2)
  assert.equal(DEFAULT_ACTIVATION_WAIT_TIMEOUT_MS, 120_000)
  assert.equal(effectiveBlockingCriticRounds({ planCriticMode: 'blocking' }), 2)
  assert.equal(effectiveBlockingCriticRounds({ planCriticMode: 'blocking', maxPlanCriticRounds: 0 }), 0)

  const policy = buildMissionPolicy({ approved: false, phase: 'planning', planCriticMode: 'blocking' })
  assert.match(policy, /mặc định `blocking`/)
  assert.match(policy, /`todo_write`/)
  assert.equal(/\b240s\b|\b300s\b/.test(policy), false, 'policy must not hardcode timeout seconds')

  // auto mode skips Critic automatically even when worktree >= 1
  const { base, repoDir, stateDir } = makeGitRepo('mission-adr0012-gate-')
  try {
    const hAuto = makeHarness({ repoDir, stateDir, config: { planningDepth: 'auto' } })
    try {
      await hAuto.control.handler({ agent: hAuto.leadAgent, rawInput: 'Auto task', attachments: [], signal: new AbortController().signal })
      const res = await hAuto.control.proposePlan(hAuto.leadAgent, makeDeepPayload({
        tasks: [{ id: 't1', subject: 'Edit a', description: 'Files: src/a.js', mode: 'worktree', write_scopes: ['src/a.js'], assertion_ids: ['A-1'] }],
      }), { signal: new AbortController().signal })
      assert.equal(res.approved, true)
      assert.equal(hAuto.criticCalls.length, 0, 'auto mode must skip Plan Critic')
    } finally {
      await hAuto.control.dispose()
    }

    // deep mode with maxPlanCriticRounds: 0 explicitly disables blocking Critic
    const hZero = makeHarness({ repoDir, stateDir: join(base, 's2'), config: { planningDepth: 'deep', maxPlanCriticRounds: 0 } })
    try {
      await hZero.control.handler({ agent: hZero.leadAgent, rawInput: 'Deep task with rounds=0', attachments: [], signal: new AbortController().signal })
      hZero.control.getPlan(hZero.leadAgent).planningStats.researchRuns = 1
      const res = await hZero.control.proposePlan(hZero.leadAgent, makeDeepPayload(), { signal: new AbortController().signal })
      assert.equal(res.approved, true)
      assert.equal(hZero.criticCalls.length, 0, 'blocking + maxPlanCriticRounds=0 must skip Critic')
    } finally {
      await hZero.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0012 Tầng 1: blocking Critic timeout/ERROR fails closed without Review Card and matches proposePlan output schema', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-adr0012-failclosed-')
  try {
    const h = makeHarness({
      repoDir,
      stateDir,
      config: { planningDepth: 'deep' },
      onCritic: async (_plan, callIndex) => {
        if (callIndex === 1) throw new Error('Critic execution timeout after 240000ms')
        return {
          ok: false,
          verdict: 'ERROR',
          summary: '',
          verifiedPaths: [],
          criticalFindings: [],
          warnings: [],
          openQuestions: [],
          error: 'Bad gateway 502',
          childId: 'critic-err-2',
          at: new Date().toISOString(),
        }
      },
    })
    const registeredTools = new Map()
    const toolCtx = {
      logger: { warn() {} },
      on: () => () => {},
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      tools: {
        register(def) { registeredTools.set(def.name, def); return () => {} },
        guard() { return () => {} },
      },
    }
    const disposeTools = registerMissionTools(toolCtx, h.control)
    try {
      await h.control.handler({ agent: h.leadAgent, rawInput: 'Strict fail-closed check', attachments: [], signal: new AbortController().signal })
      const plan = h.control.getPlan(h.leadAgent)
      plan.planningStats.researchRuns = 1
      plan.goalId = 'goal-1'

      const criticTool = registeredTools.get('mission_critic_plan')
      const proposeTool = registeredTools.get('mission_propose_plan')
      assert.ok(criticTool)
      assert.ok(proposeTool)

      let concludeCount = 0
      const startTimeout = await criticTool.execute(makeDeepPayload(), {
        agent: h.leadAgent,
        signal: new AbortController().signal,
      })
      assert.equal(startTimeout.status, 'critic_started')
      assert.equal(startTimeout.ready_to_propose, false)
      assert.deepEqual(validateJsonSchemaValue(criticTool.output.schema, startTimeout), [])
      for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.inFlightCritic); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      assert.equal(h.askCalls.length, 0, 'PlanReviewPanel must NOT open on timeout')
      assert.equal(plan.planningState, 'stalled')
      assert.equal(plan.planningBlockedReason, 'critic_timeout')
      assert.ok(h.disarmEvents.length >= 1)

      const resTimeout = await proposeTool.execute({ use_verified_draft: true }, {
        agent: h.leadAgent,
        signal: new AbortController().signal,
        concludeTurn: () => { concludeCount++ },
      })
      assert.equal(resTimeout.status, 'critic_error')
      assert.equal(resTimeout.approved, false)
      assert.equal(concludeCount, 1)
      assert.deepEqual(validateJsonSchemaValue(proposeTool.output.schema, resTimeout), [])

      const startErr = await criticTool.execute(makeDeepPayload({ title: 'Strict Final Plan Gate v2' }), {
        agent: h.leadAgent,
        signal: new AbortController().signal,
      })
      assert.equal(startErr.status, 'critic_started')
      for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.inFlightCritic); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      const resErr = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, {
        signal: new AbortController().signal,
        concludeTurn: () => { concludeCount++ },
      })
      assert.equal(resErr.status, 'critic_error')
      assert.equal(resErr.approved, false)
      assert.equal(h.askCalls.length, 0, 'PlanReviewPanel must NOT open on ERROR verdict')
      assert.equal(concludeCount, 2)
      assert.equal(plan.planningState, 'stalled')
      assert.equal(plan.planningBlockedReason, 'critic_error')
      assert.deepEqual(validateJsonSchemaValue(proposeTool.output.schema, resErr), [])
    } finally {
      disposeTools()
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0012 Tầng 1: blocking Critic hitting default 2 rounds opens PlanReviewPanel with red unresolved warning banner', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-adr0012-redbanner-')
  try {
    const h = makeHarness({
      repoDir,
      stateDir,
      config: { planningDepth: 'deep' },
      onCritic: async (_plan, pass) => ({
        ok: true,
        verdict: 'REVISE',
        summary: `Still unresolved at pass ${pass}`,
        verifiedPaths: ['src/a.js'],
        criticalFindings: [{ area: 'scope', message: `Missing edge check #${pass}`, evidence: 'src/a.js:1' }],
        warnings: [`Open risk warning #${pass}`],
        openQuestions: [`Should callers retry #${pass}?`],
        childId: `critic-rev-${pass}`,
        modelLabel: 'p/validator-1',
        at: new Date().toISOString(),
      }),
    })
    try {
      await h.control.handler({ agent: h.leadAgent, rawInput: 'Loop cap red banner check', attachments: [], signal: new AbortController().signal })
      const plan = h.control.getPlan(h.leadAgent)
      plan.planningStats.researchRuns = 1
      plan.goalId = 'goal-1'

      // Pass 1 & 2 (distinct hashes so no cache shortcut) -> REVISE before card
      const waitCritic = async () => {
        for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.inFlightCritic); i++) {
          await new Promise(r => setTimeout(r, 10))
        }
      }
      const c1 = await h.control.criticPlan(h.leadAgent, makeDeepPayload({ title: 'Pass 1' }), { signal: new AbortController().signal })
      assert.equal(c1.status, 'critic_started')
      await waitCritic()
      assert.equal(plan.planningStats.criticLoopsUsed, 1)
      const r1 = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
      assert.equal(r1.status, 'revise')
      assert.equal(h.askCalls.length, 0)

      const c2 = await h.control.criticPlan(h.leadAgent, makeDeepPayload({ title: 'Pass 2' }), { signal: new AbortController().signal })
      assert.equal(c2.status, 'critic_started')
      await waitCritic()
      assert.equal(plan.planningStats.criticLoopsUsed, 2)
      const r2 = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
      assert.equal(r2.status, 'revise')
      assert.equal(h.askCalls.length, 0)

      // Pass 3 hits maxPlanCriticRounds = 2 -> wakes Ready & opens Review Card with red banner + all unresolved items!
      const c3 = await h.control.criticPlan(h.leadAgent, makeDeepPayload({ title: 'Pass 3' }), { signal: new AbortController().signal })
      assert.equal(c3.status, 'critic_started')
      await waitCritic()
      assert.equal(plan.pendingReview.criticBypassedByLoopCap, true)
      const r3 = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
      assert.equal(r3.approved, true)
      assert.equal(h.askCalls.length, 1)
      const detail = h.askCalls[0].questions[0].detail
      assert.match(detail, /🚨 \*\*CẢNH BÁO ĐỎ — PLAN CRITIC CHƯA DUYỆT \(đã chạm trần vòng phản biện: 2 vòng\)/)
      assert.match(detail, /Missing edge check #3/)
      assert.match(detail, /Open risk warning #3/)
      assert.match(detail, /Should callers retry #3\?/)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0012 Tầng 2 (Mức A): approvedWriteScopes freeze, immutable plan-v1.md, inside auto vs outside confirmation/deny/rollback', async () => {
  // Pure contract scope-cover helpers
  assert.equal(isScopeCoveredByApproved('src/sub/file.js', 'src'), true)
  assert.equal(isScopeCoveredByApproved('src/a.js', 'src/a.js'), true)
  assert.equal(isScopeCoveredByApproved('src/b.js', 'src/a.js'), false)
  assert.deepEqual(findScopesOutsideApproved(['src/a.js', 'src/outside.js'], ['src/a.js']), ['src/outside.js'])
  assert.deepEqual(collectApprovedWriteScopes({ approvedWriteScopes: ['src/a.js'], tasks: [{ mode: 'worktree', writeScopes: ['src/b.js'] }] }), ['src/a.js'])

  const { base, repoDir, stateDir } = makeGitRepo('mission-adr0012-muca-')
  try {
    let allowExpansion = false
    let failSpawn = false
    const h = makeHarness({
      repoDir,
      stateDir,
      config: { planningDepth: 'auto' },
      onAsk: async req => {
        const qId = req?.questions?.[0]?.id
        if (qId === SCOPE_EXPANSION_QUESTION_ID) {
          return {
            answers: [{
              id: SCOPE_EXPANSION_QUESTION_ID,
              selected: [allowExpansion ? SCOPE_EXPANSION_CONFIRM_LABEL : SCOPE_EXPANSION_DENY_LABEL],
            }],
          }
        }
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
      onDispatch: async (_ctx, _inv, spec) => {
        if (failSpawn) throw new Error('simulated spawn failure')
        return {
          childId: spec.childId,
          name: spec.name,
          result: new Promise(() => {}),
          dispose: async () => {},
        }
      },
    })
    try {
      await h.control.handler({ agent: h.leadAgent, rawInput: 'Muc A test', attachments: [], signal: new AbortController().signal })
      const approved = await h.control.proposePlan(h.leadAgent, makeDeepPayload(), { signal: new AbortController().signal })
      assert.equal(approved.approved, true)

      const plan = h.control.getPlan(h.leadAgent)
      assert.deepEqual(plan.approvedWriteScopes, ['src/a.js'])

      // State snapshot roundtrip preserves approvedWriteScopes
      const hydrated = hydratePlan(serializePlan(plan))
      assert.deepEqual(hydrated.approvedWriteScopes, ['src/a.js'])

      const v1Before = readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'plan_version', name: 'plan-v1.md' })
      assert.equal(v1Before.ok, true)
      const askCountAtApprove = h.askCalls.length

      // 1. Fail t1 cleanly so fix task can supersede it inside ['src/a.js']
      const t1 = plan.tasks.find(t => t.id === 't1')
      t1.status = 'failed'

      // Inside approvedWriteScopes -> ZERO confirmation prompt, keeps plan-v1.md immutable!
      await h.control.addFixTasks(h.leadAgent, {
        tasks: [{
          id: 'fix-in',
          subject: 'Fix within approved scope',
          description: 'Adjust src/a.js',
          mode: 'worktree',
          write_scopes: ['src/a.js'],
          assertion_ids: ['A-1'],
          supersedes_task_ids: ['t1'],
        }],
      })
      assert.equal(h.askCalls.length, askCountAtApprove, 'Inside-scope fix task must NOT prompt user')
      assert.equal(readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'plan_version', name: 'plan-v2.md' }).ok, false)
      assert.equal(plan.planVersions.length, 1)
      const latestPlanVer = await h.control.inspectArtifact(h.leadAgent, { kind: 'plan_version' })
      assert.equal(latestPlanVer.name, 'plan-v1.md')
      assert.equal(readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'plan_version', name: 'plan-v1.md' }).value.text, v1Before.value.text)

      // 2. Fix task OUTSIDE approvedWriteScopes -> prompt + DENY rejects without mutation
      allowExpansion = false
      await assert.rejects(
        () => h.control.addFixTasks(h.leadAgent, {
          tasks: [{
            id: 'fix-out',
            subject: 'Fix outside scope',
            description: 'Edit src/outside.js',
            mode: 'worktree',
            write_scopes: ['src/outside.js'],
            assertion_ids: ['A-1'],
          }],
        }),
        /từ chối mở rộng/i,
      )
      assert.equal(plan.tasks.some(t => t.id === 'fix-out'), false)
      assert.deepEqual(plan.approvedWriteScopes, ['src/a.js'])

      // 3. Fix task OUTSIDE approvedWriteScopes -> CONFIRM adds task & merges approvedWriteScopes, still keeping plan-v1.md immutable
      allowExpansion = true
      await h.control.addFixTasks(h.leadAgent, {
        tasks: [{
          id: 'fix-out',
          subject: 'Fix outside scope confirmed',
          description: 'Edit src/outside.js',
          mode: 'worktree',
          write_scopes: ['src/outside.js'],
          assertion_ids: ['A-1'],
        }],
      })
      assert.equal(plan.tasks.some(t => t.id === 'fix-out'), true)
      assert.deepEqual(plan.approvedWriteScopes, ['src/a.js', 'src/outside.js'])
      assert.equal(plan.history.some(e => e.kind === 'scope_expansion_approved'), true)
      assert.equal(readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'plan_version', name: 'plan-v2.md' }).ok, false)
      assert.equal(plan.planVersions.length, 1)

      // 4. dispatchTasks({ expand_write_scopes }) outside approvedWriteScopes: deny vs confirm+rollback vs confirm+commit
      const fixIn = plan.tasks.find(t => t.id === 'fix-in')
      fixIn.status = 'blocked'
      fixIn.blockInfo = { reasonCode: 'needs_scope', summary: 'Need src/extra.js' }

      allowExpansion = false
      await assert.rejects(
        () => h.control.dispatchTasks(h.leadAgent, { taskIds: ['fix-in'], expandWriteScopes: ['src/extra.js'] }),
        /từ chối mở rộng/i,
      )
      assert.deepEqual(fixIn.writeScopes, ['src/a.js'])
      assert.deepEqual(plan.approvedWriteScopes, ['src/a.js', 'src/outside.js'])

      // Confirm + spawn failure rolls back approvedWriteScopes & task writeScopes cleanly
      allowExpansion = true
      failSpawn = true
      await assert.rejects(
        () => h.control.dispatchTasks(h.leadAgent, { taskIds: ['fix-in'], expandWriteScopes: ['src/extra.js'] }),
        /simulated spawn failure/i,
      )
      assert.deepEqual(fixIn.writeScopes, ['src/a.js'])
      assert.deepEqual(plan.approvedWriteScopes, ['src/a.js', 'src/outside.js'])

      // Confirm + spawn success commits expansion and updates approvedWriteScopes
      failSpawn = false
      const dispatched = await h.control.dispatchTasks(h.leadAgent, { taskIds: ['fix-in'], expandWriteScopes: ['src/extra.js'] })
      assert.equal(dispatched.started.length, 1)
      assert.deepEqual(fixIn.writeScopes, ['src/a.js', 'src/extra.js'])
      assert.deepEqual(plan.approvedWriteScopes, ['src/a.js', 'src/outside.js', 'src/extra.js'])
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0012 §3 & §4: todo_write unlocked everywhere with 0 Critic read budget cost, DSH spill/artifacts preserved, and dynamic Advanced timeouts', async () => {
  assert.equal(READONLY_ALLOWED_TOOLS.has('todo_write'), true)
  assert.equal(PLAN_CRITIC_READ_BUDGET_TOOLS.has('todo_write'), false)
  assert.equal(isWriteOrMutatingTool('todo_write'), false)
  assert.equal(classifyToolGroup('todo_write'), 'todo')

  const roles = [
    'lead_planning',
    'lead_executing',
    'worker_worktree',
    'worker_readonly',
    'validator_scrutiny',
    'validator_user_testing',
    'research_capability_curator',
    'research_codebase_scout',
    'research_web_researcher',
    'planning_critic',
  ]
  for (const role of roles) {
    const allow = buildRoleAllowlist(role, { isGitReady: true, fsInspectActive: true })
    assert.equal(allow.includes('todo_write'), true, `role ${role} must include todo_write`)
  }

  assert.equal(checkPlanningTool('todo_write', { approved: false, phase: 'planning' }), undefined)
  assert.equal(checkReadonlyTool('todo_write', { todos: [] }, { allowedRoots: ['/repo'] }), undefined)
  assert.equal(checkUserTestingTool('todo_write', { todos: [] }, { allowedRoots: ['/repo'] }), undefined)
  assert.equal(checkPlanCriticReadBudget('todo_write', 25, 18), undefined, 'todo_write must never trip Critic read budget')
  assert.equal(checkPlanCriticReadBudget('read', 18, 18)?.info?.code, 'MISSION_CRITIC_READ_BUDGET_EXCEEDED')

  // Dynamic planning budget + global-only activationWaitTimeoutMs
  assert.equal(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('activationWaitTimeoutMs'), false)
  const customCfg = normalizeConfig(Config({
    planCriticMode: 'blocking',
    maxPlanCriticRounds: 3,
    planningResearchTimeoutMs: 400_000,
    planCriticTimeoutMs: 150_000,
    activationWaitTimeoutMs: 90_000,
  }))
  assert.equal(customCfg.activationWaitTimeoutMs, 90_000)
  assert.equal(computePlanningBudgetMs(customCfg, { deepPlanning: true }), 400_000 + 150_000 * 3)
  assert.equal(computePlanningBudgetMs(customCfg, { deepPlanning: false }), 400_000)

  // DSH spill root + lastCritic.childId + artifactsDir readability
  const { base, repoDir, stateDir } = makeGitRepo('mission-adr0012-spill-')
  try {
    const spillRoot = join(base, 'dsh-spill-adr12')
    const criticChildId = 'critic-spill-child-42'
    const criticSpillDir = join(spillRoot, spillSessionSubdir(criticChildId))
    mkdirSync(criticSpillDir, { recursive: true })
    const criticSpillFile = join(criticSpillDir, '0123456789ab-grep.txt')
    writeFileSync(criticSpillFile, 'critic spill evidence\n', 'utf8')

    const h = makeHarness({ repoDir, stateDir, spillRoot, config: { planningDepth: 'deep' } })
    try {
      await h.control.handler({ agent: h.leadAgent, rawInput: 'Verify dynamic planning budget & spill', attachments: [], signal: new AbortController().signal })
      const plan = h.control.getPlan(h.leadAgent)
      assert.equal(
        plan.planningStats.planningBudgetMs,
        computePlanningBudgetMs(normalizeConfig({}), { deepPlanning: true }),
      )
      plan.planningStats.lastCritic = { childId: criticChildId, verdict: 'APPROVE', at: new Date().toISOString() }
      const spillRes = h.control.checkToolGuard('read', { file_path: criticSpillFile }, h.leadAgent)
      assert.equal(spillRes, undefined, 'Lead must stay able to read lastCritic DSH spill file')
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
