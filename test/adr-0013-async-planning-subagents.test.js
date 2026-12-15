import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const { createController } = await import('../controller.js')
const { APPROVE_LABEL, REVIEW_QUESTION_ID } = await import('../plan-review.js')
const { registerMissionTools } = await import('../tools.js')
const { runPlanningResearch } = await import('../curator.js')
const { jobCountsOf, buildMissionWireView } = await import('../projection.js')
const { missionProjectionDefinition } = await import('../index.js')
const { checkPlanningTool } = await import('../guard.js')
const { readArtifact } = await import('../artifacts.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }
const validatorRoute = { provider: 'p', model: 'validator-1' }

function makeGitRepo(prefix = 'mission-adr0013-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  return { base, repoDir, stateDir }
}

function makeDeepPayload(overrides = {}) {
  return {
    title: 'ADR-0013 Async Planning Plan',
    summary: 'Async planning research + async blocking Plan Critic before opening PlanReviewPanel.',
    design_options: [
      { title: 'Async First-Class Subagents', summary: 'Track research and planning_critic in plan.jobs with wakeups', chosen: true },
      { title: 'Inline Sync Tool Calls', summary: 'Await inside tool execute calls', chosen: false },
    ],
    risks: [
      { risk: 'Out-of-order wakeups or stuck research locks', mitigation: 'Phase-locked guard + rescue reset + epoch checks' },
    ],
    clarifications: { status: 'clarified', decisions: ['Strict sequential workflow'], assumptions: [] },
    assertions: [
      { id: 'A1', description: 'src/a.js exports clean helper', milestone_id: 'M1', verify_hint: 'node --test', verifier: 'scrutiny' },
    ],
    tasks: [
      {
        id: 't1',
        subject: 'Update module A',
        description: '(1) File src/a.js export a; (2) Add helper b() cleanly; (3) Edge case empty args; (4) Verify via node --test for assertion A1; (5) Non-goals: leave README.md untouched.',
        mode: 'worktree',
        write_scopes: ['src/a.js'],
        milestone_id: 'M1',
        assertion_ids: ['A1'],
      },
    ],
    ...overrides,
  }
}

function createHarness({ repoDir, stateDir, config = {}, onDispatch = null, onAsk = null, onCritic = null }) {
  const askCalls = []
  const followups = []
  const projections = []
  const leadAgent = {
    id: 'sess-adr0013',
    session: {
      id: 'sess-adr0013',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: leadRoute }),
      appendPluginRecord(ev) { projections.push(ev) },
    },
    model: { current: () => leadRoute, select: () => {} },
    followup(msg) { followups.push(msg) },
    options: leadRoute,
  }
  const services = {
    agents: { get: id => (id === leadAgent.id ? leadAgent : undefined) },
    subagents: {
      rootOf: a => (a === leadAgent ? leadAgent : undefined),
      interrupt: () => {},
    },
    workingDirectory: { get: () => repoDir },
    llm: { resolveCallConfig: async route => ({ ...route }), listModels: async () => [] },
    agentTeams: {
      isEnabled: () => true,
      setEnabled: async () => {},
      listTasks: () => [],
      createTask: async (_a, spec) => ({ id: `team-${spec.subject}`, revision: 1, ...spec }),
      updateTask: async () => {},
      getTask: () => ({ revision: 1 }),
    },
    userQuestions: {
      ask: async req => {
        askCalls.push(req)
        if (onAsk) return onAsk(req, askCalls.length)
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    },
    sessionProjections: {
      define() {},
      update() {},
    },
  }
  const ctx = {
    get: name => services[name],
    logger: { warn() {}, info() {} },
    baseDir: HOST_INSTALL,
  }
  const fullConfig = {
    lead: leadRoute,
    workerPool: [{ ...workerRoute, weight: 1 }],
    validator: validatorRoute,
    toolIsolation: 'off',
    autoEnableTeams: true,
    maxWorkers: 2,
    planningDepth: 'deep',
    planCriticMode: 'blocking',
    maxPlanCriticRounds: 2,
    repoMirrorMode: 'off',
    ...config,
  }
  let criticCount = 0
  const control = createController(ctx, fullConfig, {
    stateDir,
    wakeBatchMs: 0,
    ...(onDispatch ? { dispatch: onDispatch } : {}),
    ...(onCritic
      ? {
        planCritic: async (_svc, _agent, candidatePlan, signal) => {
          criticCount++
          return onCritic(candidatePlan, criticCount, signal)
        },
      }
      : {}),
  })
  control.markGuardInstalled()
  return { control, leadAgent, askCalls, followups, projections }
}

async function waitUntil(pred, maxTicks = 120) {
  for (let i = 0; i < maxTicks; i++) {
    if (pred()) return
    await new Promise(r => setTimeout(r, 10))
  }
}

test('ADR-0013: async mission_planning_research -> guards -> research_report -> recentJobs -> enqueueLeadWake + sync fallback', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-adr0013-res-')
  try {
    const pendingRes = new Map()
    const h = createHarness({
      repoDir,
      stateDir,
      onDispatch: async (_ctx, _inv, spec) => {
        let resolveResult
        const result = new Promise(resolve => { resolveResult = resolve })
        pendingRes.set(spec.name, { spec, resolve: resolveResult })
        return {
          childId: spec.childId,
          name: spec.name,
          result,
          dispose: async () => {},
        }
      },
    })
    const registered = new Map()
    const disposeTools = registerMissionTools(
      {
        logger: { warn() {} },
        on: () => () => {},
        systemPrompt: { section: () => () => {}, context: () => () => {} },
        tools: {
          register(def) { registered.set(def.name, def); return () => {} },
          guard() { return () => {} },
        },
      },
      h.control,
    )
    try {
      await h.control.handler({ agent: h.leadAgent, rawInput: 'Async research workflow', attachments: [], signal: new AbortController().signal })
      const plan = h.control.getPlan(h.leadAgent)
      const researchTool = registered.get('mission_planning_research')
      assert.ok(researchTool)

      // 1. Async dispatch returns immediately with status='started' & schema-valid output
      const started = await researchTool.execute({
        agents: [
          { role: 'codebase_scout', focus: 'Inspect src/a.js' },
          { role: 'capability_curator', focus: 'Inspect available tools' },
        ],
      }, { agent: h.leadAgent, signal: new AbortController().signal })

      assert.equal(started.ok, true)
      assert.equal(started.status, 'started')
      assert.equal(started.started.length, 2)
      assert.deepEqual(started.results, [])
      assert.deepEqual(validateJsonSchemaValue(researchTool.output.schema, started), [])

      await waitUntil(() => pendingRes.size === 2)
      assert.equal(plan.planningState, 'researching')
      assert.equal(plan.jobs.size, 2)
      assert.deepEqual(jobCountsOf(plan).runningResearch, 2)

      // 2. Phase lock guard blocks ask_user_question, mission_critic_plan, mission_propose_plan, duplicate research
      for (const blockedTool of ['ask_user_question', 'mission_critic_plan', 'mission_propose_plan', 'mission_planning_research']) {
        const denied = h.control.checkToolGuard({ agent: h.leadAgent, name: blockedTool, arguments: {} })
        assert.equal(denied?.info?.code, 'MISSION_PLANNING_RESEARCH_IN_FLIGHT', `${blockedTool} must be denied while research runs`)
      }
      // Read-only tools stay permitted while research runs
      assert.equal(h.control.checkToolGuard({ agent: h.leadAgent, name: 'read', arguments: { file_path: join(repoDir, 'README.md') } }), undefined)
      assert.equal(h.control.checkToolGuard({ agent: h.leadAgent, name: 'mission_catalog_search', arguments: { type: 'all' } }), undefined)

      // /mission clear (without --force) refuses while research runs
      const clearBlocked = await h.control.handler({ agent: h.leadAgent, rawInput: 'clear', attachments: [], signal: new AbortController().signal })
      assert.equal(clearBlocked.kind, 'error')

      // noteLeadTurnEnded does NOT mark 'stalled' while researching!
      h.control.noteLeadTurnEnded(h.leadAgent)
      assert.equal(plan.planningState, 'researching')

      // 3. Complete both background research jobs -> individual reports, recentJobs, research.md, wakeup!
      for (const [name, entry] of pendingRes.entries()) {
        entry.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: `Report from ${name} (${entry.spec.label}): verified src/a.js.` }],
        })
      }
      await waitUntil(() => plan.jobs.size === 0 && plan.planningState === 'drafting' && h.followups.length >= 2)

      assert.equal(plan.planningState, 'drafting')
      assert.equal(jobCountsOf(plan).runningResearch, 0)
      assert.equal(plan.planningStats.researchRuns, 1)
      assert.equal(plan.recentJobs.length, 2)
      assert.ok(plan.recentJobs.every(j => j.role === 'research' && j.researchRole && j.reportName?.startsWith('research-')))

      // Inspect individual report via mission_inspect_artifact(kind='research_report')
      const firstReport = await h.control.inspectArtifact(h.leadAgent, {
        kind: 'research_report',
        name: plan.recentJobs[0].reportName,
      })
      assert.equal(firstReport.ok, true)
      assert.match(firstReport.text, /Planning Research —/)

      // Wake message guides Lead cleanly to ask_user_question -> Draft Plan -> mission_critic_plan
      const wakeText = String(h.followups[h.followups.length - 1]?.content?.[0]?.text ?? '')
      assert.match(wakeText, /Planning Research hoàn tất \(2\/2 subagent thành công\)/)
      assert.match(wakeText, /ask_user_question[\s\S]*mission_critic_plan/)

      // Consolidated research.md also persisted
      const art = readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'research' })
      assert.equal(art.ok, true)
      assert.match(art.value.text, /verified src\/a\.js/)

      // 4. Direct unit sync fallback still works when opts.sync === true
      const syncOut = await runPlanningResearch(
        {
          ctx: {
            get: name => (name === 'llm' ? { resolveCallConfig: async r => ({ ...r }), listModels: async () => [] } : undefined),
            logger: { warn() {} },
          },
          config: { lead: leadRoute, workerPool: [{ ...workerRoute, weight: 1 }] },
          now: Date.now,
          rootIsLive: () => true,
          cwdOf: () => repoDir,
          getPlan: () => plan,
          usable: () => true,
          isCurrentPlan: () => true,
          ensureTeamsEnabled: async () => {},
          requireGuardForReadonly: () => {},
          safeConfigSnapshot: () => ({
            lead: leadRoute,
            workerPool: [{ ...workerRoute, weight: 1 }],
            toolIsolation: 'off',
            planningResearchTimeoutMs: 5_000,
          }),
          effectiveConfigFor: () => ({ lead: leadRoute, workerPool: [{ ...workerRoute, weight: 1 }] }),
          dispatch: async (_c, _i, spec) => ({
            childId: spec.childId,
            name: spec.name,
            result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Sync fallback OK' }] }),
            dispose: async () => {},
          }),
        },
        h.leadAgent,
        { agents: [{ role: 'codebase_scout', focus: 'Sync check' }] },
        new AbortController().signal,
        { sync: true },
      )
      assert.equal(syncOut.ok, true)
      assert.equal(syncOut.status, 'completed')
      assert.equal(syncOut.results[0].summary, 'Sync fallback OK')
    } finally {
      disposeTools()
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0013: split mission_critic_plan (async) -> enqueueLeadWake -> mission_propose_plan({ use_verified_draft: true }) & guards', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-adr0013-critic-')
  try {
    let releaseCritic
    const criticGate = new Promise(resolve => { releaseCritic = resolve })
    const h = createHarness({
      repoDir,
      stateDir,
      onCritic: async () => {
        await criticGate
        return {
          ok: true,
          verdict: 'APPROVE_WITH_NOTES',
          summary: 'Checked src/a.js and verify command cleanly.',
          verifiedPaths: ['src/a.js'],
          criticalFindings: [],
          warnings: ['Ensure negative test added in Task 1'],
          openQuestions: [],
          modelLabel: 'p/validator-1',
        }
      },
    })
    const registered = new Map()
    const disposeTools = registerMissionTools(
      {
        logger: { warn() {} },
        on: () => () => {},
        systemPrompt: { section: () => () => {}, context: () => () => {} },
        tools: {
          register(def) { registered.set(def.name, def); return () => {} },
          guard() { return () => {} },
        },
      },
      h.control,
    )
    try {
      await h.control.handler({ agent: h.leadAgent, rawInput: 'Split async critic test', attachments: [], signal: new AbortController().signal })
      const plan = h.control.getPlan(h.leadAgent)
      plan.planningStats.researchRuns = 1

      const criticTool = registered.get('mission_critic_plan')
      const proposeTool = registered.get('mission_propose_plan')
      assert.ok(criticTool)
      assert.ok(proposeTool)

      // 1. Direct propose without calling mission_critic_plan rejects in deep+blocking
      await assert.rejects(
        () => proposeTool.execute(makeDeepPayload(), { agent: h.leadAgent, signal: new AbortController().signal }),
        /bắt buộc chạy Adversarial Plan Critic[\s\S]*mission_critic_plan/i,
      )

      // 2. mission_critic_plan starts async Critic and locks ask_user_question / propose / critic
      const started = await criticTool.execute(makeDeepPayload(), { agent: h.leadAgent, signal: new AbortController().signal })
      assert.equal(started.status, 'critic_started')
      assert.equal(started.ready_to_propose, false)
      assert.ok(started.candidatePlanHash)
      assert.equal(started.started.round, 1)
      assert.deepEqual(validateJsonSchemaValue(criticTool.output.schema, started), [])

      assert.equal(plan.planningState, 'critiquing')
      assert.equal(plan.inFlightCritic, true)
      assert.equal(jobCountsOf(plan).runningCritics, 1)
      assert.equal(plan.pendingReview.status, 'critiquing')

      // Wire projection + schema tolerate 'critiquing' & runningCritics!
      const wire = buildMissionWireView(plan)
      assert.equal(wire.runningCritics, 1)
      assert.equal(wire.planningState, 'critiquing')
      const parsed = missionProjectionDefinition.wire.viewSchema.parse(wire)
      assert.equal(parsed.runningCritics, 1)
      assert.equal(parsed.planningState, 'critiquing')

      for (const blocked of ['ask_user_question', 'mission_critic_plan', 'mission_propose_plan']) {
        const denied = h.control.checkToolGuard({ agent: h.leadAgent, name: blocked, arguments: {} })
        assert.equal(denied?.info?.code, 'MISSION_PLANNING_CRITIC_LOCKED')
      }
      // noteLeadTurnEnded exempts 'critiquing'
      h.control.noteLeadTurnEnded(h.leadAgent)
      assert.equal(plan.planningState, 'critiquing')

      // 3. Settle Critic -> critic-*.md report written, recentJobs recorded, Lead woken
      releaseCritic()
      await waitUntil(() => plan.jobs.size === 0 && !plan.inFlightCritic && h.followups.length >= 2)

      assert.equal(plan.planningState, 'drafting')
      assert.equal(plan.pendingReview.status, 'critic_ready')
      const criticRecent = plan.recentJobs.find(j => j.role === 'planning_critic')
      assert.ok(criticRecent?.reportName?.startsWith('critic-'))
      const criticReport = await h.control.inspectArtifact(h.leadAgent, {
        kind: 'critic_report',
        name: criticRecent.reportName,
      })
      assert.equal(criticReport.ok, true)
      assert.match(criticReport.text, /APPROVE_WITH_NOTES/)

      const wakeText = String(h.followups[h.followups.length - 1]?.content?.[0]?.text ?? '')
      assert.match(wakeText, /Plan Critic @/)
      assert.match(wakeText, /use_verified_draft: true/)

      // 4. Second mission_critic_plan call hits cache immediately without spawning another Critic
      const cached = await criticTool.execute(makeDeepPayload(), { agent: h.leadAgent, signal: new AbortController().signal })
      assert.equal(cached.status, 'cached_approved')
      assert.equal(cached.ready_to_propose, true)
      assert.equal(cached.candidatePlanHash, started.candidatePlanHash)

      // 5. proposeTool with ONLY { use_verified_draft: true } opens PlanReviewPanel and approves Mức A scopes
      const approved = await proposeTool.execute({ use_verified_draft: true }, { agent: h.leadAgent, signal: new AbortController().signal })
      assert.equal(approved.approved, true)
      assert.equal(approved.status, 'approved')
      assert.deepEqual(validateJsonSchemaValue(proposeTool.output.schema, approved), [])
      assert.equal(h.askCalls.length, 1)
      assert.deepEqual(plan.approvedWriteScopes, ['src/a.js'])
    } finally {
      disposeTools()
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0013: /mission rescue resets research & planning_critic jobs cleanly; guard pure checks; EN/VI i18n & UI role badges', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-adr0013-rescue-')
  try {
    // Pure guard sequence check
    assert.equal(
      checkPlanningTool('mission_critic_plan', { approved: false, phase: 'planning', inFlightResearch: true })?.info?.code,
      'MISSION_PLANNING_RESEARCH_IN_FLIGHT',
    )

    // UI EN/VI key parity + agentRoleLabel checks across research sub-roles & planning_critic
    const runtimeSrc = readFileSync(new URL('../client-src/00-runtime-and-i18n.js', import.meta.url), 'utf8')
    for (const key of [
      'planning.state.researching',
      'planning.state.critiquing',
      'dock.research',
      'dock.critics',
      'agents.role.planningCritic',
      'agents.role.research',
      'agents.role.codebaseScout',
      'agents.role.capabilityCurator',
      'agents.role.webResearcher',
    ]) {
      const matches = runtimeSrc.match(new RegExp(`'${key.replaceAll('.', '\\.')}'`, 'g')) ?? []
      assert.equal(matches.length, 2, `${key} must appear in both DICT_EN and DICT_VI`)
    }
    const uiSrc = readFileSync(new URL('../client-src/55-plan-and-agents.js', import.meta.url), 'utf8')
    assert.match(uiSrc, /job\?\.role === 'planning_critic'[\s\S]*agents\.role\.planningCritic/)
    assert.match(uiSrc, /job\?\.role === 'research'[\s\S]*codebase_scout[\s\S]*capability_curator[\s\S]*web_researcher/)

    // Rescue test on hung research + hung planning_critic
    const h = createHarness({
      repoDir,
      stateDir,
      onDispatch: async (_ctx, _inv, spec) => ({
        childId: spec.childId,
        name: spec.name,
        result: new Promise(() => {}),
        dispose: async () => {},
      }),
      onCritic: async (_plan, _idx, signal) => new Promise(resolve => {
        signal?.addEventListener('abort', () => resolve({ ok: false, verdict: 'ERROR', error: 'aborted' }), { once: true })
      }),
    })
    try {
      await h.control.handler({ agent: h.leadAgent, rawInput: 'Rescue planning jobs', attachments: [], signal: new AbortController().signal })
      const plan = h.control.getPlan(h.leadAgent)

      const resStart = await h.control.runPlanningResearch(h.leadAgent, {
        agents: [{ role: 'codebase_scout', focus: 'Hang test' }],
      }, new AbortController().signal)
      assert.equal(resStart.status, 'started')
      assert.equal(plan.planningState, 'researching')

      const rescuedRes = await h.control.handler({ agent: h.leadAgent, rawInput: 'rescue', attachments: [], signal: new AbortController().signal })
      assert.equal(rescuedRes.kind, 'success')
      assert.equal(plan.planningState, 'drafting')
      assert.equal(plan.planningBlockedReason, 'rescued')

      await waitUntil(() => plan.jobs.size === 0)
      plan.planningStats.researchRuns = 1

      const critStart = await h.control.criticPlan(h.leadAgent, makeDeepPayload(), { signal: new AbortController().signal })
      assert.equal(critStart.status, 'critic_started')
      assert.equal(plan.planningState, 'critiquing')
      assert.equal(plan.inFlightCritic, true)

      const rescuedCrit = await h.control.handler({ agent: h.leadAgent, rawInput: 'rescue', attachments: [], signal: new AbortController().signal })
      assert.equal(rescuedCrit.kind, 'success')
      assert.equal(plan.inFlightCritic, false)
      assert.equal(plan.planningState, 'drafting')
      await waitUntil(() => plan.jobs.size === 0)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
