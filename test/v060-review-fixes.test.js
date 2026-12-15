import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const HOST_INSTALL = process.env.DSH_INSTALL_DIR
const requireFromTest = createRequire(import.meta.url)
const hostImport = name => import(pathToFileURL(requireFromTest.resolve(name, { paths: [HOST_INSTALL] })))
const { validateJsonSchemaValue } = await hostImport('@deepseek-ai/dsh-tools')

const { missionProjectionDefinition } = await import('../index.js')
const { registerMissionTools } = await import('../tools.js')
const { createController } = await import('../controller.js')
const { APPROVE_LABEL, REVISE_LABEL, REVIEW_QUESTION_ID } = await import('../plan-review.js')
const { dispatchRole } = await import('../dispatch.js')
const { createSessionLifecycle } = await import('../session-lifecycle.js')
const {
  createActivationBudget,
  probeHostModuleIdentity,
  wrapForeignSafeGuard,
} = await import('../host-adapter.js')
const { serializePlan, hydratePlan, VALID_PLANNING_STATES } = await import('../state.js')

const LEAD_ROUTE = { provider: 'mock', model: 'lead-m' }
const WORKER_ROUTE = { provider: 'mock', model: 'worker-m' }
const VALIDATOR_ROUTE = { provider: 'mock', model: 'validator-m' }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, { timeoutMs = 2_000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await wait(intervalMs)
  }
  return Boolean(predicate())
}

function makeTempRepo(prefix = 'mp-v060-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe', encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'lead@test')
  git('config', 'user.name', 'lead')
  writeFileSync(join(repoDir, 'README.md'), '# Repo\n', 'utf8')
  writeFileSync(join(repoDir, 'src.js'), 'export const x = 1\n', 'utf8')
  git('add', 'README.md', 'src.js')
  git('commit', '-qm', 'init')
  return { base: realpathSync(base), repoDir: realpathSync(repoDir), stateDir: realpathSync(stateDir) }
}

function makeControlHarness({ repoDir, stateDir, config = {}, planCritic = undefined, onAsk = undefined, dispatch = undefined, startActivation = undefined }) {
  const restrictCalls = []
  const askCalls = []
  let activeLeadAgent
  const services = {
    agents: { get: id => (id === activeLeadAgent.session.id ? activeLeadAgent : undefined) },
    subagents: {
      rootOf: a => (a === activeLeadAgent ? activeLeadAgent : undefined),
      interrupt: () => {},
      getProvider: () => ({ capabilities: { agentOptions: true, depthLimit: true } }),
      startActivation: startActivation ?? (async spec => ({
        childId: spec.childId || `child-${Date.now()}`,
        name: spec.name || 'worker-child',
        result: new Promise(() => {}),
        dispose: async () => {},
      })),
    },
    workingDirectory: { get: () => repoDir },
    llm: {
      resolveCallConfig: async route => ({ ...route }),
      listModels: async () => [{ id: LEAD_ROUTE.model }, { id: WORKER_ROUTE.model }, { id: VALIDATOR_ROUTE.model }],
    },
    agentTeams: {
      isEnabled: () => true,
      setEnabled: async () => {},
      listTasks: () => [],
      createTask: async (_a, r) => ({ id: `team-${r.subject}`, revision: 1, ...r }),
      updateTask: async (_a, r) => ({ id: r.taskId, revision: (r.expectedRevision ?? 1) + 1 }),
      getTask: (_a, id) => ({ id, revision: 1, status: 'pending' }),
    },
    goal: {
      set: async (_a, g) => ({ id: 'goal-1', revision: 1, objective: g?.objective ?? '' }),
      disarm: async () => {},
      clear: async () => {},
      complete: async () => {},
      pause: async () => {},
      resume: async () => {},
    },
    userQuestions: {
      ask: async req => {
        askCalls.push(req)
        if (onAsk) return onAsk(req, askCalls.length)
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    },
    tools: {
      view: () => ({ visible: new Map(), restrictableNames: new Set(['read', 'bash', 'write', 'ask_user_question']) }),
      restrict: filter => {
        restrictCalls.push(filter)
        return () => {}
      },
      definitions: () => [{ name: 'read' }, { name: 'bash' }, { name: 'write' }],
    },
  }
  const ctx = {
    get: key => services[key],
    on: () => () => {},
    logger: { warn: () => {} },
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
    },
  }
  activeLeadAgent = {
    id: 'sess-v060',
    ctx,
    session: {
      id: 'sess-v060',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: LEAD_ROUTE }),
      appendPluginRecord() {},
    },
    model: { current: () => LEAD_ROUTE, select: () => {} },
    followup() {},
    options: LEAD_ROUTE,
  }
  const control = createController(ctx, {
    lead: LEAD_ROUTE,
    worker: WORKER_ROUTE,
    validator: VALIDATOR_ROUTE,
    validatorMode: 'single',
    toolIsolation: 'strict',
    ...config,
  }, {
    stateDir,
    ...(planCritic ? { planCritic } : {}),
    ...(dispatch ? { dispatch } : {}),
  })
  control.markGuardInstalled()
  return { control, leadAgent: activeLeadAgent, askCalls, restrictCalls, services, ctx }
}

function makeValidPayload(overrides = {}) {
  return {
    title: 'Sample Refactor',
    summary: 'Verified src.js and README.md before proposing tasks.',
    clarifications: { status: 'locked_spec', decisions: ['Keep export x'], assumptions: ['No extra deps'] },
    design_options: [
      { title: 'Option A', summary: 'Minimal refactor', pros: ['Safe'], cons: ['Small'], chosen: true },
      { title: 'Option B', summary: 'Rewrite', pros: ['Fresh'], cons: ['Risky'], chosen: false },
    ],
    risks: [{ risk: 'Regressions', mitigation: 'Run unit tests' }],
    assertions: [{ id: 'A-1', description: 'src.js exports x === 1', verify_hint: 'node --test', verifier: 'scrutiny' }],
    tasks: [{
      id: 't1',
      subject: 'Update src.js helper',
      description: 'Files: src.js. Contract: export const x = 1 with helper check. Edge cases: invalid input handling. Verify: node --test. Non-goals: leave README untouched.',
      mode: 'worktree',
      write_scopes: ['src.js'],
      assertion_ids: ['A-1'],
    }],
    ...overrides,
  }
}

test('v0.6.0-1: mission_propose_plan({ dry_run: true }) invalid payloads pass real dsh-tools output schema', async () => {
  const { base, repoDir, stateDir } = makeTempRepo()
  const { control, leadAgent } = makeControlHarness({ repoDir, stateDir, config: { planningDepth: 'auto' } })
  const registeredTools = new Map()
  const toolCtx = {
    logger: { warn: () => {} },
    on: () => () => {},
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: {
      register(def) { registeredTools.set(def.name, def); return () => {} },
      guard() { return () => {} },
    },
  }
  const disposeTools = registerMissionTools(toolCtx, control)
  try {
    const startRes = await control.handler({ agent: leadAgent, rawInput: 'Schema dry_run test', attachments: [], signal: new AbortController().signal })
    assert.equal(startRes.kind, 'success')
    const proposeTool = registeredTools.get('mission_propose_plan')
    assert.ok(proposeTool, 'mission_propose_plan tool registered')
    const outputJsonSchema = proposeTool.output.schema

    // Case A: contract validation error
    const resContractErr = await proposeTool.execute(
      { ...makeValidPayload(), tasks: [], dry_run: true },
      { agent: leadAgent, signal: new AbortController().signal },
    )
    assert.equal(resContractErr.status, 'invalid')
    assert.equal(Object.hasOwn(resContractErr, 'candidatePlanHash'), false)
    assert.deepEqual(validateJsonSchemaValue(outputJsonSchema, resContractErr), [])

    // Case B: Hard-Denylist / readonly core-dev capability error
    const resCapErr = await proposeTool.execute(
      {
        ...makeValidPayload({
          tasks: [{ id: 't1', subject: 'Inspect src', description: 'Inspect files readonly mode', mode: 'readonly' }],
          capabilities: { tool_groups: ['core-dev'], extra_tools: ['interrupt_agent'], reason: 'test' },
        }),
        dry_run: true,
      },
      { agent: leadAgent, signal: new AbortController().signal },
    )
    assert.equal(resCapErr.status, 'invalid')
    assert.ok(resCapErr.errors.length >= 1)
    assert.equal(Object.hasOwn(resCapErr, 'candidatePlanHash'), false)
    assert.deepEqual(validateJsonSchemaValue(outputJsonSchema, resCapErr), [])
  } finally {
    disposeTools()
    await control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('v0.6.0-2: /mission critic passes full tasks, appends research.md, checks off/inFlight, and drops mid-flight approvals', async () => {
  const { base, repoDir, stateDir } = makeTempRepo()
  const criticSeenTasks = []
  let criticGateResolve
  let blockCritic = false

  const h = makeControlHarness({
    repoDir,
    stateDir,
    config: { planningDepth: 'deep', planCriticMode: 'on_demand' },
    planCritic: async (_svc, _agent, candidate, _signal) => {
      criticSeenTasks.push(candidate.tasks)
      if (blockCritic) {
        await new Promise(resolve => { criticGateResolve = resolve })
      }
      return {
        ok: true,
        verdict: 'APPROVE_WITH_NOTES',
        summary: 'Verified all tasks.',
        verifiedPaths: ['src.js'],
        criticalFindings: [],
        warnings: ['Check edge'],
        openQuestions: [],
        childId: 'critic-ondemand-1',
        modelLabel: 'mock/lead-m',
        error: null,
        at: new Date().toISOString(),
      }
    },
  })
  const { control, leadAgent } = h
  try {
    await control.handler({ agent: leadAgent, rawInput: '--deep On-demand critic mission', attachments: [], signal: new AbortController().signal })
    const plan = control.getPlan(leadAgent)
    plan.planningStats.researchRuns = 1

    // Keep card closed after creating pendingReview by answering with non-approve choice.
    h.services.userQuestions.ask = async () => ({ answers: [{ id: REVIEW_QUESTION_ID, selected: [REVISE_LABEL], custom: 'hold for critic' }] })
    await control.proposePlan(leadAgent, makeValidPayload(), { agent: leadAgent, signal: new AbortController().signal })
    assert.ok(plan.pendingReview?.proposal?.tasks?.length === 1)

    // 1. Run /mission critic in on_demand mode -> passes full tasks + appends research.md
    const okRes = await control.handler({ agent: leadAgent, rawInput: 'critic', attachments: [], signal: new AbortController().signal })
    assert.equal(okRes.kind, 'success')
    assert.equal(criticSeenTasks.length, 1)
    assert.equal(criticSeenTasks[0].length, 1)
    assert.deepEqual(criticSeenTasks[0][0].writeScopes, ['src.js'])
    assert.ok(plan.artifactsDir, 'plan.artifactsDir initialized')
    const researchMd = readFileSync(join(plan.artifactsDir, 'research.md'), 'utf8')
    assert.match(researchMd, /\[plan_critic\]/)

    // 2. Active inFlightCritic rejects /mission critic
    plan.inFlightCritic = true
    const busyRes = await control.handler({ agent: leadAgent, rawInput: 'critic', attachments: [], signal: new AbortController().signal })
    assert.equal(busyRes.kind, 'error')
    assert.match(busyRes.text, /Đang có lượt Plan Critic/)
    plan.inFlightCritic = false

    // 3. planCriticMode: 'off' rejects /mission critic
    const offH = makeControlHarness({ repoDir, stateDir: mkdtempSync(join(base, 'off-')), config: { planCriticMode: 'off' } })
    try {
      await offH.control.handler({ agent: offH.leadAgent, rawInput: 'Off check', attachments: [], signal: new AbortController().signal })
      const offRes = await offH.control.handler({ agent: offH.leadAgent, rawInput: 'critic', attachments: [], signal: new AbortController().signal })
      assert.equal(offRes.kind, 'error')
      assert.match(offRes.text, /planCriticMode="off"/)
    } finally {
      await offH.control.dispose()
    }

    // 4. Mid-flight approval discards late /mission critic verdict cleanly
    plan.pendingReview.advisoryCritic = null
    plan.planningStats.lastCritic = null
    blockCritic = true
    const cmdPromise = control.handler({ agent: leadAgent, rawInput: 'critic', attachments: [], signal: new AbortController().signal })
    await waitFor(() => Boolean(criticGateResolve))
    assert.ok(criticGateResolve, 'critic suspended in flight')
    plan.approved = true
    plan.phase = 'executing'
    criticGateResolve()
    const midRes = await cmdPromise
    assert.equal(midRes.kind, 'success')
    assert.match(midRes.text, /bị hủy hoặc kế hoạch đã thay đổi/)
    assert.equal(plan.pendingReview.advisoryCritic, null, 'approved plan rejects late critic attachment')
  } finally {
    await control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('v0.6.0-3: advisory Critic abort never attaches ERROR, stale #1 finally ignores #2, forget/dispose cancel Critic', async () => {
  const { base, repoDir, stateDir } = makeTempRepo()
  const signals = []
  const criticResolvers = []
  const askResolvers = []
  const h = makeControlHarness({
    repoDir,
    stateDir,
    config: { planningDepth: 'deep', planCriticMode: 'advisory' },
    onAsk: () => new Promise(resolve => { askResolvers.push(resolve) }),
    planCritic: (_svc, _agent, _candidate, signal) => {
      signals.push(signal)
      return new Promise(resolve => { criticResolvers.push(resolve) })
    },
  })
  const { control, leadAgent } = h
  try {
    await control.handler({ agent: leadAgent, rawInput: '--deep Advisory lifecycle', attachments: [], signal: new AbortController().signal })
    const plan = control.getPlan(leadAgent)
    plan.planningStats.researchRuns = 1

    // 1. Approving while advisory critic runs cancels it and never attaches ERROR
    const propose1 = control.proposePlan(leadAgent, makeValidPayload(), { agent: leadAgent, signal: new AbortController().signal })
    await waitFor(() => Boolean(signals[0] && askResolvers[0]))
    assert.ok(signals[0], 'background advisory critic started')
    assert.ok(askResolvers[0], 'review card opened immediately')
    askResolvers[0]({ answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] })
    await propose1
    assert.equal(plan.approved, true)
    assert.equal(signals[0].aborted, true)
    criticResolvers[0]({ ok: false, verdict: 'ERROR', error: 'aborted', summary: 'aborted' })
    await wait(20)
    assert.equal(plan.pendingReview?.advisoryCritic ?? null, null, 'aborted advisory critic never attaches ERROR')

    // 2. Critic #1 .finally() never clears Critic #2's inFlightCritic; onAgentDisposed cancels #2
    await control.handler({ agent: leadAgent, rawInput: 'clear --force', attachments: [], signal: new AbortController().signal })
    await control.handler({ agent: leadAgent, rawInput: '--deep Advisory race check', attachments: [], signal: new AbortController().signal })
    const plan2 = control.getPlan(leadAgent)
    plan2.planningStats.researchRuns = 1

    const propA = control.proposePlan(leadAgent, makeValidPayload(), { agent: leadAgent, signal: new AbortController().signal })
    await waitFor(() => Boolean(signals[1] && askResolvers[1]))
    assert.ok(signals[1], 'critic #1 started')
    // Request changes so propA closes card while critic #1 stays active, then propose revised v2 starting critic #2
    askResolvers[1]({ answers: [{ id: REVIEW_QUESTION_ID, selected: [REVISE_LABEL], custom: 'revise' }] })
    await propA

    const propB = control.proposePlan(leadAgent, makeValidPayload({ title: 'Sample Refactor v2' }), { agent: leadAgent, signal: new AbortController().signal })
    await waitFor(() => Boolean(signals[2] && askResolvers[2]))
    assert.ok(signals[2], 'critic #2 started')
    assert.equal(signals[1].aborted, true, 'critic #2 supersedes and aborts critic #1')
    criticResolvers[1]({ ok: true, verdict: 'APPROVE', summary: 'stale #1' })
    await wait(20)
    assert.equal(control.hasInFlightCritic(leadAgent), true, 'Critic #1 finally did NOT clear Critic #2')
    assert.equal(plan2.inFlightCritic, true)

    await control.onAgentDisposed(leadAgent)
    assert.equal(signals[2].aborted, true, 'onAgentDisposed aborts in-flight critic')
    askResolvers[2]?.({ answers: [{ id: REVIEW_QUESTION_ID, selected: [REVISE_LABEL] }] })
    await propB.catch(() => {})
    criticResolvers[2]?.({ ok: false, verdict: 'ERROR', error: 'disposed' })

    // 3. forget() cancels active critic cleanly
    await control.handler({ agent: leadAgent, rawInput: '--deep Forget check', attachments: [], signal: new AbortController().signal })
    const plan3 = control.getPlan(leadAgent)
    plan3.planningStats.researchRuns = 1
    const propC = control.proposePlan(leadAgent, makeValidPayload(), { agent: leadAgent, signal: new AbortController().signal })
    await waitFor(() => Boolean(signals[3] && askResolvers[3]))
    assert.ok(signals[3], 'critic #3 started')
    await control.forget(leadAgent)
    assert.equal(signals[3].aborted, true, 'forget aborts in-flight critic')
    askResolvers[3]?.({ answers: [{ id: REVIEW_QUESTION_ID, selected: [REVISE_LABEL] }] })
    await propC.catch(() => {})
    criticResolvers[3]?.({ ok: false, verdict: 'ERROR', error: 'forgotten' })
  } finally {
    await control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('v0.6.0-4: wrapForeignSafeGuard returns MISSION_GUARD_INTERNAL_ERROR for Mission agents and undefined for foreign', () => {
  const guarded = wrapForeignSafeGuard(
    () => { throw new Error('internal guard failure') },
    { isOurs: a => a?.id === 'mission-agent', logger: { warn: () => {} } },
  )
  const denial = guarded({ agent: { id: 'mission-agent' }, name: 'bash' })
  assert.ok(denial)
  assert.match(denial.reason, /internal guard failure/)
  assert.deepEqual(denial.info, {
    name: 'MissionGuardInternalError',
    code: 'MISSION_GUARD_INTERNAL_ERROR',
  })
  assert.equal(guarded({ agent: { id: 'foreign-agent' }, name: 'bash' }), undefined)
})

test('v0.6.0-5: recoverResumedChildProfile recovers validationHistory, lastCritic, runHistory & fails closed to readonly', () => {
  const ctx = { get: () => undefined, on: () => () => {}, logger: { warn: () => {} } }
  const lifecycle = createSessionLifecycle({
    ctx,
    config: {},
    now: () => 0,
    stateDir: null,
    rootIsLive: () => true,
    cwdOf: () => '/tmp',
    callbacks: {
      safeConfigSnapshot: () => ({ toolIsolation: 'strict' }),
      isFsInspectActiveFor: () => false,
      isGitReadyForAgent: () => true,
      reconcileSurvivingChildren: async () => {},
      stopJob: async () => {},
      forget: async () => {},
    },
  })
  const rootAgent = { session: { id: 'root-resume' } }
  lifecycle.plans.set(rootAgent, {
    id: 'm1',
    phase: 'executing',
    tasks: [
      { id: 't-ro', mode: 'readonly', childId: 'c-t-ro', runHistory: [{ childId: 'c-hist-ro' }] },
      { id: 't-unknown', runHistory: [{ childId: 'c-hist-nomode' }] },
    ],
    validationHistory: [{ childId: 'c-val-1', kind: 'scrutiny' }],
    planningStats: { lastCritic: { childId: 'c-crit-1', verdict: 'APPROVE' } },
    jobs: new Set(),
    recentJobs: [],
  })

  const valProfile = lifecycle.recoverResumedChildProfile({}, 'c-val-1')
  assert.equal(valProfile.role, 'validator_scrutiny')

  const critProfile = lifecycle.recoverResumedChildProfile({}, 'c-crit-1')
  assert.equal(critProfile.role, 'planning_critic')

  const histRoProfile = lifecycle.recoverResumedChildProfile({}, 'c-hist-ro')
  assert.equal(histRoProfile.role, 'worker_readonly', 'readonly task runHistory recovers fail-closed as worker_readonly')

  const unknownModeProfile = lifecycle.recoverResumedChildProfile({}, 'c-hist-nomode')
  assert.equal(unknownModeProfile.role, 'worker_readonly', 'omitted mode fails closed to worker_readonly, never worker_worktree')

  assert.equal(lifecycle.recoverResumedChildProfile({}, 'non-mission-child'), null)
})

test('v0.6.0-6: >6 consecutive /mission rescue calls never exhaust activationBudget', async () => {
  const { base, repoDir, stateDir } = makeTempRepo()
  let spawnCounter = 0
  const h = makeControlHarness({
    repoDir,
    stateDir,
    startActivation: async spec => ({
      childId: `rescue-child-${++spawnCounter}`,
      name: spec.name || `rescue-worker-${spawnCounter}`,
      result: new Promise(() => {}),
      dispose: async () => {},
    }),
  })
  const { control, leadAgent } = h
  try {
    await control.handler({ agent: leadAgent, rawInput: 'Rescue budget loop', attachments: [], signal: new AbortController().signal })
    const tasks = Array.from({ length: 8 }, (_, idx) => ({
      id: `t${idx + 1}`,
      subject: `Readonly task ${idx + 1}`,
      description: `Read README.md carefully for check ${idx + 1}. `.repeat(3),
      mode: 'readonly',
    }))
    await control.proposePlan(
      leadAgent,
      makeValidPayload({ tasks, assertions: [{ id: 'A-1', description: 'Check README', verify_hint: 'cat README.md', verifier: 'scrutiny' }] }),
      { agent: leadAgent, signal: new AbortController().signal },
    )

    for (let i = 1; i <= 8; i++) {
      const disp = await control.dispatchTasks(leadAgent, { taskIds: [`t${i}`] }, new AbortController().signal)
      assert.ok(disp.started.some(s => s.task_id === `t${i}`), `dispatch #${i} succeeded without budget deadlock`)
      const rescueRes = await control.handler({ agent: leadAgent, rawInput: `rescue t${i}`, attachments: [], signal: new AbortController().signal })
      assert.equal(rescueRes.kind, 'success', `rescue #${i} succeeded`)
    }
    assert.equal(spawnCounter, 8, '8 consecutive dispatches (>6 budget cap) succeeded without exhausting activationBudget')
  } finally {
    await control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('v0.6.0-7: dispatchRole hitting ACTIVATION_LIMIT_REACHED on final attempt rejects cleanly with zero leaked budget tokens', async () => {
  const { base, repoDir } = makeTempRepo()
  try {
    const budget = createActivationBudget({ maxActive: 2 })
    const parent = {
      id: 'lead-disp',
      session: {
        id: 'lead-disp',
        header: { cwd: repoDir },
        requestHeader: () => ({ config: LEAD_ROUTE }),
      },
      model: { current: () => LEAD_ROUTE },
    }
    const services = {
      agents: { get: id => (id === 'lead-disp' ? parent : undefined) },
      workingDirectory: { get: () => repoDir },
      agentTeams: { isEnabled: () => true },
      llm: {
        resolveCallConfig: async r => ({ ...r }),
        listModels: async () => [{ id: WORKER_ROUTE.model }],
      },
      subagents: {
        rootOf: a => a,
        getProvider: () => ({ capabilities: { agentOptions: true, depthLimit: true } }),
        startActivation: async () => {
          const err = new Error('Maximum active subagents reached')
          err.code = 'ACTIVATION_LIMIT_REACHED'
          throw err
        },
      },
    }
    const ctx = { get: k => services[k], logger: { warn: () => {} } }
    await assert.rejects(
      dispatchRole(ctx, { agent: parent }, {
        role: 'worker',
        mode: 'readonly',
        route: WORKER_ROUTE,
        prompt: 'Inspect repo files cleanly.',
        name: 'worker-limit',
        cwd: repoDir,
        delivery: 'caller',
        activationBudget: budget,
        activationWaitTimeoutMs: 20,
      }),
      /Maximum active subagents/,
    )
    assert.equal(budget.activeCount(), 0, 'failed final retry does not leak activation budget token')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('v0.6.0-8: advisory Critic never blocks ask_user_question while blocking mode enforces MISSION_PLANNING_CRITIC_LOCKED', async () => {
  const { base, repoDir, stateDir } = makeTempRepo()
  const adv = makeControlHarness({ repoDir, stateDir, config: { planCriticMode: 'advisory' } })
  const blkDir = join(base, 'blk-state')
  mkdirSync(blkDir, { recursive: true })
  const blk = makeControlHarness({ repoDir, stateDir: blkDir, config: { planCriticMode: 'blocking' } })
  try {
    await adv.control.handler({ agent: adv.leadAgent, rawInput: 'Adv lock check', attachments: [], signal: new AbortController().signal })
    adv.control.getPlan(adv.leadAgent).inFlightCritic = true
    const advGuard = adv.control.checkToolGuard({ agent: adv.leadAgent, name: 'ask_user_question', arguments: { questions: [] } })
    assert.equal(advGuard, undefined, 'advisory mode does not lock ask_user_question')

    await blk.control.handler({ agent: blk.leadAgent, rawInput: 'Blk lock check', attachments: [], signal: new AbortController().signal })
    blk.control.getPlan(blk.leadAgent).inFlightCritic = true
    const blkGuard = blk.control.checkToolGuard({ agent: blk.leadAgent, name: 'ask_user_question', arguments: { questions: [] } })
    assert.equal(blkGuard?.info?.code, 'MISSION_PLANNING_CRITIC_LOCKED')
  } finally {
    await adv.control.dispose()
    await blk.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('v0.6.0-9: hydratePlan downgrades transient card_open -> resumable and validating -> drafting', () => {
  assert.ok(VALID_PLANNING_STATES.includes('card_open'))
  assert.ok(VALID_PLANNING_STATES.includes('validating'))

  const cardOpen = hydratePlan(serializePlan({
    id: 'p-card',
    objective: 'obj',
    phase: 'planning',
    approved: false,
    planningState: 'card_open',
    tasks: [],
  }))
  assert.equal(cardOpen.planningState, 'resumable')

  const validating = hydratePlan(serializePlan({
    id: 'p-val',
    objective: 'obj',
    phase: 'planning',
    approved: false,
    planningState: 'validating',
    tasks: [],
  }))
  assert.equal(validating.planningState, 'drafting')
})

test('v0.6.0-10: onGoalChanged cancels in-flight Critic, resets planningState/pendingReview, and restores lead_planning', async () => {
  const { base, repoDir, stateDir } = makeTempRepo()
  let criticSignal = null
  let criticResolve = null
  let askResolve = null
  let customAsk = false
  const h = makeControlHarness({
    repoDir,
    stateDir,
    config: { toolIsolation: 'strict', planningDepth: 'deep', planCriticMode: 'advisory' },
    onAsk: () => (customAsk
      ? new Promise(resolve => { askResolve = resolve })
      : Promise.resolve({ answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] })),
    planCritic: (_svc, _agent, _candidate, signal) => {
      criticSignal = signal
      return new Promise(resolve => { criticResolve = resolve })
    },
  })
  const { control, leadAgent, restrictCalls } = h
  try {
    // Part A: unapproved planning phase with active advisory Critic + card_open -> cancels Critic & resets pendingReview
    await control.handler({ agent: leadAgent, rawInput: '--deep Goal edit in planning', attachments: [], signal: new AbortController().signal })
    const plan = control.getPlan(leadAgent)
    plan.planningStats.researchRuns = 1
    plan.goalId = 'goal-1'
    customAsk = true
    const propP = control.proposePlan(leadAgent, makeValidPayload(), { agent: leadAgent, signal: new AbortController().signal })
    await waitFor(() => Boolean(criticSignal && askResolve))
    assert.ok(criticSignal, 'advisory critic active')
    assert.equal(plan.planningState, 'card_open')

    control.onGoalChanged({
      agent: leadAgent,
      change: {
        ref: { id: 'goal-1' },
        operation: 'edit',
        goal: { objective: 'Edited completely new objective' },
      },
    })
    assert.equal(criticSignal.aborted, true, 'in-flight critic cancelled on goal edit')
    assert.equal(plan.planningState, 'drafting')
    assert.equal(plan.pendingReview, null)
    askResolve?.({ answers: [{ id: REVIEW_QUESTION_ID, selected: [REVISE_LABEL] }] })
    await propP.catch(() => {})
    criticResolve?.({ ok: false, verdict: 'ERROR', error: 'goal_edited' })

    // Part B: approved executing phase -> revokes approval, resets planningState/pendingReview, restores lead_planning
    customAsk = false
    const propApproved = await control.proposePlan(leadAgent, makeValidPayload(), { agent: leadAgent, signal: new AbortController().signal })
    assert.equal(propApproved.approved, true)
    assert.equal(plan.phase, 'executing')
    assert.equal(restrictCalls.at(-1).allow.includes('write'), true, 'write allowed during execution')
    plan.goalId = 'goal-1'
    const countBefore = restrictCalls.length

    control.onGoalChanged({
      agent: leadAgent,
      change: {
        ref: { id: 'goal-1' },
        operation: 'edit',
        goal: { objective: 'Second goal edit after approval' },
      },
    })
    await waitFor(() => restrictCalls.length > countBefore)

    assert.equal(plan.approved, false)
    assert.equal(plan.phase, 'planning')
    assert.equal(plan.planningState, 'drafting')
    assert.equal(plan.pendingReview, null)
    assert.ok(restrictCalls.length > countBefore, 'Lead isolation restored to lead_planning')
    assert.equal(restrictCalls.at(-1).allow.includes('write'), false, 'write hidden again in lead_planning')
  } finally {
    await control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('v0.6.0-11: state.js round-trips 40 milestones, 300 assertions, and 65 validation budget buckets incl. __final__', () => {
  const milestones = Array.from({ length: 40 }, (_, i) => ({ id: `M${i + 1}`, title: `Milestone ${i + 1}` }))
  const validationContract = Array.from({ length: 300 }, (_, i) => ({
    id: `A-${i + 1}`,
    description: `Assertion ${i + 1}`,
    milestoneId: `M${(i % 40) + 1}`,
    required: true,
    verifier: 'scrutiny',
  }))
  const buckets = { __final__: { attempts: 1, rounds: 1, max: 3 } }
  for (let i = 1; i <= 64; i++) {
    buckets[`M${i}`] = { attempts: i % 3, rounds: i % 3, max: 3 }
  }
  const hydrated = hydratePlan(serializePlan({
    id: 'p-caps',
    objective: 'Large scale plan',
    phase: 'executing',
    milestones,
    validationContract,
    tasks: [],
    validationBudget: { scope: 'milestone', maxRounds: 3, buckets },
  }))
  assert.equal(hydrated.milestones.length, 40)
  assert.equal(hydrated.validationContract.length, 300)
  assert.equal(Object.keys(hydrated.validationBudget.buckets).length, 65)
  assert.deepEqual(hydrated.validationBudget.buckets.__final__, { attempts: 1, rounds: 1, max: 3 })
})

test('v0.6.0-12: parseMissionProjectionView preserves planningStats.planningStartedAtMs === null', () => {
  const input = {
    id: 'm-null-start',
    phase: 'planning',
    paused: false,
    approved: false,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    tasks: [],
    keptWorktreesCount: 0,
    updatedAt: 1_700_000_000_000,
    planningStats: { planningStartedAtMs: null, planningBudgetMs: 300_000 },
  }
  const parsed = missionProjectionDefinition.stateSchema.parse(input)
  assert.equal(parsed, input, 'valid projection with planningStartedAtMs: null preserves reference equality')
  assert.equal(parsed.planningStats.planningStartedAtMs, null)
})

test('v0.6.0-13: probeHostModuleIdentity({ ctx: null }) keeps session.ok === true when only dsh-scope warns', async () => {
  const probe = await probeHostModuleIdentity({ ctx: null })
  assert.equal(probe.scope.ok, false, 'dsh-scope reports not ok without live ctx')
  assert.ok(probe.warnings.some(w => w.includes('dsh-scope')))
  assert.equal(probe.session.ok, true, 'dsh-session stays ok independently when only scope warns')
})
