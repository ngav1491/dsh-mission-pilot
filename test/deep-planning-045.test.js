import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { createController } = await import('../controller.js')
const {
  MISSION_POLICY,
  MISSION_PLANNING_POLICY,
  MISSION_EXECUTION_POLICY,
  buildMissionPolicy,
} = await import('../tools.js')
const {
  MISSION_LEAD_PLANNING_TOOLS,
  buildRoleAllowlist,
} = await import('../capabilities.js')
const {
  MAX_RESEARCH_SUMMARY_CHARS,
  buildResearchPrompt,
} = await import('../curator.js')
const {
  ARTIFACT_FILES,
  createMissionArtifacts,
  readArtifact,
  resolveArtifactPath,
} = await import('../artifacts.js')
const {
  PLAN_QUALITY_MIN_DESC_DEEP,
  PLAN_QUALITY_MIN_DESC_STANDARD,
  evaluatePlanQuality,
} = await import('../contract.js')
const { kickoffMessageText } = await import('../util.js')
const { hydratePlan, migrateSnapshot, serializePlan } = await import('../state.js')
const { APPROVE_LABEL, REVISE_LABEL, REVIEW_QUESTION_ID } = await import('../plan-review.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }

function makeGitRepo(prefix = 'mission-deep-045-') {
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

function createPlanningHarness({ repoDir, stateDir, config = {}, researchOutput = null, onAsk = null }) {
  const followups = []
  const askCalls = []
  const dispatchedResearch = []
  const leadAgent = {
    id: 'sess-deep-045',
    session: {
      id: 'sess-deep-045',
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
    userQuestions: {
      ask: async req => {
        askCalls.push(req)
        if (typeof onAsk === 'function') return onAsk(req)
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    },
  }
  const ctx = {
    get: k => services[k],
    logger: { warn() {} },
    on: () => () => {},
  }
  const control = createController(ctx, { worker: workerRoute, validator: leadRoute, ...config }, {
    stateDir,
    wakeBatchMs: 0,
    dispatch: async (_ctx, _inv, spec) => {
      dispatchedResearch.push(spec)
      const text = typeof researchOutput === 'function'
        ? researchOutput(spec)
        : (researchOutput ?? `Verified scout report for ${spec.label}: exact paths, callers, tests, risks, write_scopes.`)
      return {
        childId: spec.childId,
        name: spec.name,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text }] }),
        dispose: async () => {},
      }
    },
  })
  control.markGuardInstalled()
  return { control, leadAgent, followups, askCalls, dispatchedResearch, ctx }
}

test('Pillar 1 & 2: phase-split MISSION_POLICY, 6-Dimension Charter, 5-part worktree spec, zero "khảo sát nhanh", and lead_planning tool isolation', () => {
  // Backward-compatible MISSION_POLICY preserves both planning & execution policies
  assert.ok(MISSION_POLICY.includes(MISSION_PLANNING_POLICY))
  assert.ok(MISSION_POLICY.includes(MISSION_EXECUTION_POLICY))

  // Planning policy is focused (no executing/validating/escalation clutter)
  const planningPolicy = buildMissionPolicy({ phase: 'planning', planningDepth: 'auto' })
  assert.ok(planningPolicy.includes('Principal Architect / Technical Lead'))
  assert.ok(planningPolicy.includes('Architecture & Codebase Impact'))
  assert.ok(planningPolicy.includes('Design Options & Trade-offs'))
  assert.ok(planningPolicy.includes('Cross-Task Interface Contracts'))
  assert.ok(planningPolicy.includes('Edge Cases, Backward Compatibility & Cross-Platform'))
  assert.ok(planningPolicy.includes('Security, Storage Boundaries & Concrete Risks'))
  assert.ok(planningPolicy.includes('Verification Strategy'))
  assert.ok(planningPolicy.includes('ask_user_question'))
  assert.ok(planningPolicy.includes('1–2 cho việc nhỏ, 3–4 cho việc vừa, 5–8 chỉ cho việc lớn'))
  assert.ok(!planningPolicy.includes('mission_dispatch'))
  assert.ok(!planningPolicy.includes('mission_integrate'))
  assert.ok(!planningPolicy.includes('mission_validate'))
  assert.ok(!planningPolicy.includes('mission_complete'))
  assert.ok(!planningPolicy.includes('mission_grant_capabilities'))

  // Deep planning note appended in planning phase
  const deepPlanningPolicy = buildMissionPolicy({ phase: 'planning', planningDepth: 'deep' })
  assert.ok(deepPlanningPolicy.includes('DEEP PLANNING'))
  assert.ok(deepPlanningPolicy.includes('≥120'))

  // Executing phase emits execution/validation/guard rules without planning charter clutter
  const execPolicy = buildMissionPolicy({ phase: 'executing' })
  assert.ok(execPolicy.includes('mission_dispatch'))
  assert.ok(execPolicy.includes('mission_integrate'))
  assert.ok(execPolicy.includes('mission_validate'))
  assert.ok(execPolicy.includes('mission_complete'))
  assert.ok(execPolicy.includes('research.md'))
  assert.ok(!execPolicy.includes('HIẾN CHƯƠNG LẬP KẾ HOẠCH 6 CHIỀU'))

  // Zero "khảo sát nhanh" phrasing in kickoffMessageText, tools.js, and util.js
  assert.ok(!/khảo sát nhanh/i.test(kickoffMessageText('Build feature X')))
  assert.ok(!/khảo sát nhanh/i.test(kickoffMessageText('Build feature X', { deep: true })))
  assert.ok(!/khảo sát nhanh/i.test(MISSION_POLICY))
  assert.ok(!/khảo sát nhanh/i.test(readFileSync(new URL('../tools.js', import.meta.url), 'utf8')))
  assert.ok(!/khảo sát nhanh/i.test(readFileSync(new URL('../util.js', import.meta.url), 'utf8')))

  // `lead_planning` exposes ONLY planning-appropriate mission tools (hides execution-only tools)
  const planningAllow = buildRoleAllowlist('lead_planning', { fsInspectActive: false })
  for (const expected of [
    'mission_propose_plan',
    'mission_planning_research',
    'mission_catalog_search',
    'mission_git_inspect',
    'mission_inspect_artifact',
    'ask_user_question',
  ]) {
    assert.ok(planningAllow.includes(expected), `lead_planning must include ${expected}`)
  }
  for (const hidden of [
    'mission_dispatch',
    'mission_integrate',
    'mission_validate',
    'mission_add_fix_tasks',
    'mission_complete',
    'mission_grant_capabilities',
    'mission_fs_inspect',
  ]) {
    assert.ok(!planningAllow.includes(hidden), `lead_planning must hide ${hidden}`)
  }
  assert.ok(MISSION_LEAD_PLANNING_TOOLS.includes('mission_fs_inspect'))
  assert.ok(buildRoleAllowlist('lead_planning', { fsInspectActive: true }).includes('mission_fs_inspect'))

  // `lead_executing` retains all execution mission tools
  const execAllow = buildRoleAllowlist('lead_executing')
  for (const expected of [
    'mission_dispatch',
    'mission_integrate',
    'mission_validate',
    'mission_add_fix_tasks',
    'mission_complete',
    'mission_grant_capabilities',
  ]) {
    assert.ok(execAllow.includes(expected), `lead_executing must include ${expected}`)
  }
})

test('Pillar 3: upgraded buildResearchPrompt, research.md persistence & containment under $DSH_HOME, ZERO .mission/ writes in planning, and Option-B R11 seam', async () => {
  // Check upgraded prompts across OS/Git/FS/deep combinations
  const scoutNonGitWin = buildResearchPrompt('codebase_scout', {
    objective: 'Refactor parser',
    focus: 'Inspect parser callers & tests',
    platform: 'win32',
    isGitReady: false,
    fsInspectActive: true,
    deep: true,
  })
  assert.ok(scoutNonGitWin.includes('Architecture & Entry Points'))
  assert.ok(scoutNonGitWin.includes('Callers & Impact Radius'))
  assert.ok(scoutNonGitWin.includes('Existing Patterns & Test Runner'))
  assert.ok(scoutNonGitWin.includes('Edge Cases & Risks'))
  assert.ok(scoutNonGitWin.includes('Cross-Task Interface Contracts'))
  assert.ok(scoutNonGitWin.includes('3,500–6,000 chars'))
  assert.ok(scoutNonGitWin.includes('mission_fs_inspect'))
  assert.ok(scoutNonGitWin.includes('DO NOT call `mission_git_inspect`'))
  assert.ok(scoutNonGitWin.includes('Windows (`win32`)'))

  const scoutGitStd = buildResearchPrompt('codebase_scout', {
    objective: 'Refactor parser',
    focus: 'Inspect callers',
    platform: 'linux',
    isGitReady: true,
    fsInspectActive: false,
    deep: false,
  })
  assert.ok(scoutGitStd.includes('`mission_git_inspect`'))
  assert.ok(scoutGitStd.includes('3,500–4,500 chars'))

  const webPrompt = buildResearchPrompt('web_researcher', {
    objective: 'Verify API',
    focus: 'Check HTTP contract',
    deep: false,
  })
  assert.ok(webPrompt.includes('Authoritative Sources & Exact Versions'))
  assert.ok(webPrompt.includes('API & Behavior Contracts'))
  assert.ok(webPrompt.includes('3,500–4,500 chars'))

  // Verify Rule R11 Option-B seam: capabilities.js and curator.js never import orchestration modules
  const forbiddenImports = /(?:controller|plan-review|worktree|integration|projection|repo-mirror|artifacts)\.js/
  assert.equal(forbiddenImports.test(readFileSync(new URL('../capabilities.js', import.meta.url), 'utf8')), false)
  assert.equal(forbiddenImports.test(readFileSync(new URL('../curator.js', import.meta.url), 'utf8')), false)

  // E2E: runPlanningResearch persists full (>6,000 char) output into `$DSH_HOME/.../mission/research.md`,
  // clips inline tool summary to 6,000 chars, updates planningStats & <mission-state>, and NEVER writes `<repo>/.mission/`!
  const { base, repoDir, stateDir } = makeGitRepo()
  try {
    const longScoutReport = `EVIDENCE_HEAD\n${'Verified module detail line.\n'.repeat(300)}EVIDENCE_TAIL_MARKER`
    assert.ok(longScoutReport.length > MAX_RESEARCH_SUMMARY_CHARS)
    const h = createPlanningHarness({
      repoDir,
      stateDir,
      config: { planningDepth: 'deep', planCriticMode: 'off' },
      researchOutput: () => longScoutReport,
    })
    try {
      // Starting `/mission <objective>` WITHOUT `--deep` activates deepPlanning via config `planningDepth: 'deep'`!
      const started = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Upgrade auth pipeline cleanly',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(started.kind, 'success')
      const plan = h.control.getPlan(h.leadAgent)
      assert.equal(plan.deepPlanning, true, 'planningDepth="deep" must activate deepPlanning automatically')
      assert.ok(h.followups[0].content[0].text.includes('--deep'))

      // Turn 1 <mission-state> does NOT rush `mission_propose_plan` and shows planning stats + stage hint
      const ctxBefore = h.control.renderPromptContext(h.leadAgent)
      assert.ok(!ctxBefore.includes('hãy gọi mission_propose_plan'))
      assert.ok(ctxBefore.includes('planningDepth="deep"'))
      assert.ok(ctxBefore.includes('researchRuns=0'))
      assert.ok(ctxBefore.includes('catalogSearches=0'))

      // Catalog search increments catalogSearches
      await h.control.searchCatalog(h.leadAgent, { type: 'tool_group' })
      assert.equal(plan.planningStats.catalogSearches, 1)

      // Parallel async planning research persists full output into research.md + research-*.md under $DSH_HOME
      const res = await h.control.runPlanningResearch(h.leadAgent, {
        agents: [{ role: 'codebase_scout', focus: 'Map auth entry points & callers' }],
      }, new AbortController().signal)
      assert.equal(res.ok, true)
      assert.equal(res.status, 'started')
      assert.equal(res.started.length, 1)
      for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.planningState === 'researching'); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      await new Promise(r => setTimeout(r, 15))
      assert.equal(plan.planningState, 'drafting')
      assert.equal(plan.planningStats.researchArtifact, ARTIFACT_FILES.research)
      assert.equal(plan.recentJobs.length, 1)
      assert.equal(plan.recentJobs[0].role, 'research')
      assert.equal(plan.recentJobs[0].researchRole, 'codebase_scout')
      assert.ok(plan.recentJobs[0].reportName?.startsWith('research-'))
      assert.ok(h.followups.some(f => String(f?.content?.[0]?.text ?? '').includes('research.md')))

      // Zero `<repo>/.mission/` writes during planning (ADR-0003)!
      assert.equal(existsSync(join(repoDir, '.mission')), false)

      // Full unclipped content (including tail marker beyond 6,000 chars) is readable via readArtifact & mission_inspect_artifact!
      const art = readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'research' })
      assert.equal(art.ok, true)
      assert.equal(art.value.name, 'research.md')
      assert.ok(art.value.text.includes('EVIDENCE_HEAD'))
      assert.ok(art.value.text.includes('EVIDENCE_TAIL_MARKER'))

      const inspected = await h.control.inspectArtifact(h.leadAgent, { kind: 'research', offset: 1, limit: 500 })
      assert.equal(inspected.ok, true)
      assert.equal(inspected.kind, 'research')
      assert.ok(inspected.text.includes('EVIDENCE_TAIL_MARKER'))

      // <mission-state> now reflects researchRuns=1, catalogSearches=1, researchArtifact=research.md
      const ctxAfter = h.control.renderPromptContext(h.leadAgent)
      assert.ok(ctxAfter.includes('researchRuns=1'))
      assert.ok(ctxAfter.includes('catalogSearches=1'))
      assert.ok(ctxAfter.includes('researchArtifact=research.md'))

      // Symlink refusal & invalid name rejection on research.md
      const arts = createMissionArtifacts({ stateDir, sessionId: 'sess-symlink-check' })
      arts.ensure()
      const outside = join(base, 'secret.txt')
      writeFileSync(outside, 'SECRET\n', 'utf8')
      symlinkSync(outside, join(arts.dir, 'research.md'))
      assert.ok(resolveArtifactPath(stateDir, { sessionId: 'sess-symlink-check', kind: 'research' }))
      assert.equal(resolveArtifactPath(stateDir, { sessionId: 'sess-symlink-check', kind: 'research', name: '../secret.txt' }), null)
      const symRes = readArtifact(stateDir, { sessionId: 'sess-symlink-check', kind: 'research' })
      assert.equal(symRes.ok, false)

      // Per-workspace `planningDepth: 'deep'` override activates deepPlanning even when global config is 'auto'
      const wsHarness = createPlanningHarness({
        repoDir,
        stateDir: join(base, 'state-ws-depth'),
        config: { planningDepth: 'auto' },
      })
      try {
        wsHarness.control.workspaceConfigStore.setProfile(repoDir, { planningDepth: 'deep' })
        const wsStarted = await wsHarness.control.handler({
          agent: wsHarness.leadAgent,
          rawInput: 'Per-workspace deep planning activation',
          attachments: [],
          signal: new AbortController().signal,
        })
        assert.equal(wsStarted.kind, 'success')
        assert.equal(wsHarness.control.getPlan(wsHarness.leadAgent).deepPlanning, true)
        const modelsCmd = await wsHarness.control.handler({
          agent: wsHarness.leadAgent,
          rawInput: 'models',
          attachments: [],
          signal: new AbortController().signal,
        })
        assert.equal(modelsCmd.kind, 'success')
        assert.match(modelsCmd.text, /planningDepth: deep/)
      } finally {
        await wsHarness.control.dispose()
      }

      // State serialization & hydration round-trips planningStats cleanly
      const snap = serializePlan(plan, { sessionId: h.leadAgent.session.id })
      const migrated = migrateSnapshot(snap)
      const hydrated = hydratePlan(migrated)
      assert.equal(hydrated.deepPlanning, true)
      assert.equal(hydrated.planningStats.researchRuns, 1)
      assert.equal(hydrated.planningStats.catalogSearches, 1)
      assert.equal(hydrated.planningStats.researchArtifact, 'research.md')
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('Pillar 4: Calibrated Plan Quality Gate (deep + standard multi-worktree rejection, readonly passthrough, non-deadlocking nudge, upgraded revise guidance)', async () => {
  // Pure unit checks on evaluatePlanQuality
  assert.equal(PLAN_QUALITY_MIN_DESC_STANDARD, 80)
  assert.equal(PLAN_QUALITY_MIN_DESC_DEEP, 120)

  // 1. Small readonly-only mission -> zero friction
  assert.deepEqual(evaluatePlanQuality({
    tasks: [{ id: 'ro-1', mode: 'readonly', description: 'Quick audit' }],
    deepPlanning: false,
  }), { ok: true, issues: [], researchNudge: false })

  // 2. Standard multi-worktree shallow plan -> rejected with actionable errors
  const shallowStd = evaluatePlanQuality({
    tasks: [
      { id: 'w1', mode: 'worktree', description: 'Edit a.js' },
      { id: 'w2', mode: 'worktree', description: 'Edit b.js' },
    ],
    validationContract: [],
    risks: [],
    deepPlanning: false,
  })
  assert.equal(shallowStd.ok, false)
  assert.equal(shallowStd.issues.length, 3)

  // 3. E2E deep planning gate + non-deadlocking research nudge + revise feedback
  const { base, repoDir, stateDir } = makeGitRepo('mission-gate-045-')
  try {
    let askMode = 'revise'
    const h = createPlanningHarness({
      repoDir,
      stateDir,
      config: { planningDepth: 'deep', planCriticMode: 'off' },
      onAsk: async () => {
        if (askMode === 'revise') {
          return { answers: [{ id: REVIEW_QUESTION_ID, selected: [REVISE_LABEL], custom: 'Split auth validation into separate helper' }] }
        }
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Refactor auth handler',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = h.control.getPlan(h.leadAgent)
      assert.equal(plan.deepPlanning, true)

      const deepValidPayload = {
        title: 'Auth Handler Refactor',
        summary: 'Verified entry points in src/auth.js and callers across src/routes.js; introducing validated token helper.',
        design_options: [
          { title: 'Option A — Dedicated helper module', summary: 'Extract pure verification helper', pros: ['Testable'], cons: ['Extra file'], chosen: true },
          { title: 'Option B — Inline middleware', summary: 'Keep checks inside route handler', pros: ['Fewer files'], cons: ['Hard to reuse'], chosen: false },
        ],
        risks: [
          { risk: 'Token format regression on legacy clients', mitigation: 'Add backward-compat unit tests covering both v1 and v2 headers' },
        ],
        assertions: [
          { id: 'AUTH-1', description: 'Auth helper accepts valid v1/v2 tokens and rejects malformed inputs', verify_hint: 'node --test test/auth.test.js', verifier: 'both' },
        ],
        tasks: [
          {
            id: 't1',
            subject: 'Extract auth token verification helper',
            description: 'Files: src/auth.js, test/auth.test.js. Contract: export verifyToken(header) -> { ok, subject, code }. Handle empty/malformed/expired tokens with backward compat. Verify via node --test test/auth.test.js. Non-goals: do not modify login UI.',
            mode: 'worktree',
            write_scopes: ['src/auth.js', 'test/auth.test.js'],
            assertion_ids: ['AUTH-1'],
          },
        ],
      }

      // First deep call with 0 researchRuns -> ONE-TIME research nudge (never invokes userQuestions.ask!)
      await assert.rejects(
        () => h.control.proposePlan(h.leadAgent, deepValidPayload, { signal: new AbortController().signal }),
        /mission_planning_research/i,
      )
      assert.equal(h.askCalls.length, 0, 'Quality gate must block BEFORE opening Review Card to user')
      assert.equal(plan.planningStats.qualityNudged, true)
      assert.equal(plan.planningStats.qualityRetries, 1)

      // Shallow deep plan on 2nd call -> still rejected for missing assertions/verify_hint/risks/design_options/desc <120
      await assert.rejects(
        () => h.control.proposePlan(h.leadAgent, {
          title: 'Shallow',
          summary: 'Too short',
          tasks: [{ id: 't1', subject: 'Edit', description: 'Short desc', mode: 'worktree', write_scopes: ['README.md'] }],
        }, { signal: new AbortController().signal }),
        /assertions[\s\S]*risks[\s\S]*design_options[\s\S]*120/i,
      )
      assert.equal(h.askCalls.length, 0)
      assert.equal(plan.planningStats.qualityRetries, 2)

      // Substantive deep plan on next call proceeds past one-time research nudge (NEVER deadlocks!)
      // and tests upgraded `revise` guidance
      const reviseRes = await h.control.proposePlan(h.leadAgent, deepValidPayload, { signal: new AbortController().signal })
      assert.equal(h.askCalls.length, 1)
      assert.equal(reviseRes.status, 'revise')
      assert.equal(reviseRes.approved, false)
      assert.match(reviseRes.message, /kiểm tra lại mã nguồn thực tế.*callers.*mission_planning_research/i)
      assert.match(reviseRes.message, /Cross-Task Interface Contracts/i)

      // Approval succeeds cleanly
      askMode = 'approve'
      const approved = await h.control.proposePlan(h.leadAgent, deepValidPayload, { signal: new AbortController().signal })
      assert.equal(approved.approved, true)
      assert.equal(plan.phase, 'executing')
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
