// Phase 0 (v0.6.0) host-safety coverage: activation budget & backpressure,
// centralized zero-steer invariant, safe rootOf, separated planning locks,
// volatile unwrap parity, and HMR-overlap duplicate registration.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const {
  ACTIVATION_WAIT_TIMEOUT_MS,
  DEFAULT_MAX_ACTIVE_CHILDREN,
  HOST_MAX_ACTIVE_SUBAGENTS,
  STOPPING_UNCONFIRMED_BUDGET_MS,
  canSteerChild,
  createActivationBudget,
  isActivationLimitError,
  withActivationBudget,
} = await import('../activation-budget.js')
const { dispatchRole, safeRootOf } = await import('../dispatch.js')
const { checkPlanningTool } = await import('../guard.js')
const { normalizeConfig, Config } = await import('../models.js')
const { registerMissionTools } = await import('../tools.js')

test('Phase 0: activation budget ceiling stays <= host pool (8) with headroom reservation', () => {
  assert.equal(HOST_MAX_ACTIVE_SUBAGENTS, 8)
  assert.ok(DEFAULT_MAX_ACTIVE_CHILDREN <= HOST_MAX_ACTIVE_SUBAGENTS)
  assert.ok(DEFAULT_MAX_ACTIVE_CHILDREN < HOST_MAX_ACTIVE_SUBAGENTS, 'reserves headroom for validators/planning')

  const budget = createActivationBudget({ maxActive: 99 })
  assert.equal(budget.ceiling, HOST_MAX_ACTIVE_SUBAGENTS, 'ceiling clamped to host pool')

  const custom = createActivationBudget({ maxActive: 3 })
  const t1 = custom.acquire('a')
  custom.acquire('b')
  custom.acquire('c')
  assert.equal(custom.activeCount(), 3)
  assert.equal(custom.acquire('d'), null, '4th acquire exceeds ceiling')
  assert.equal(custom.hasCapacity(), false)
  custom.release(t1)
  assert.ok(custom.acquire('d'), 'released slot can be re-acquired')
})

test('Phase 0: stopping-unconfirmed children keep counting until the timed bound', () => {
  let nowMs = 1_000_000
  const budget = createActivationBudget({ maxActive: 1, now: () => nowMs })
  const token = budget.acquire('wedged')
  assert.ok(token)
  budget.markStopping(token)
  assert.equal(budget.activeCount(), 1, 'stopping-unconfirmed still counts')
  nowMs += STOPPING_UNCONFIRMED_BUDGET_MS + 1
  assert.equal(budget.activeCount(), 0, 'timed bound releases the wedged slot')
})

test('Phase 0: acquireWithWait applies bounded backpressure instead of hard failure', async () => {
  let attempts = 0
  const budget = createActivationBudget({
    maxActive: 1,
    pollMs: 5,
    waitTimeoutMs: 200,
    sleep: async () => {
      attempts++
      if (attempts === 3) heldRelease()
    },
  })
  const first = budget.acquire('first')
  let heldRelease = () => budget.release(first)
  const second = await budget.acquireWithWait({ key: 'second' })
  assert.ok(second, 'waiter acquires the freed slot')
  assert.ok(attempts >= 3)

  // Bounded timeout: no slot frees -> null (no throw, no hang).
  const full = createActivationBudget({ maxActive: 1, pollMs: 5, waitTimeoutMs: 30 })
  full.acquire('only')
  assert.equal(await full.acquireWithWait({ key: 'late' }), null)
})

test('Phase 0: ACTIVATION_LIMIT_REACHED detection + withActivationBudget single retry', async () => {
  assert.equal(isActivationLimitError(Object.assign(new Error('x'), { code: 'ACTIVATION_LIMIT_REACHED' })), true)
  assert.equal(isActivationLimitError(new Error('activation limit reached for root session')), true)
  assert.equal(isActivationLimitError(new Error('Activation pool: limit reached (8)')), true)
  assert.equal(isActivationLimitError(new Error('model unavailable')), false)
  assert.equal(isActivationLimitError(null), false)

  const budget = createActivationBudget({ maxActive: 2, pollMs: 1, waitTimeoutMs: 50 })
  let calls = 0
  const value = await withActivationBudget(budget, async () => {
    calls++
    if (calls === 1) {
      throw Object.assign(new Error('ACTIVATION_LIMIT_REACHED'), { code: 'ACTIVATION_LIMIT_REACHED' })
    }
    return 'spawned'
  })
  assert.equal(value, 'spawned')
  assert.equal(calls, 2, 'host-limit rejection retries once under budget')
  assert.equal(budget.activeCount(), 0, 'slots released after success')
})

test('Phase 0: centralized zero-steer invariant blocks every outputSchema child regardless of role', () => {
  assert.equal(canSteerChild({ role: 'worker' }), true)
  assert.equal(canSteerChild({ role: 'research' }), true, 'free-form research stays steerable by callers (watchdog no longer uses it)')
  assert.equal(canSteerChild({ role: 'worker', hasOutputSchema: true }), false)
  assert.equal(canSteerChild({ role: 'worker', outputSchema: { type: 'object' } }), false)
  assert.equal(canSteerChild({ role: 'validator', hasOutputSchema: true }), false)
  assert.equal(canSteerChild({ role: 'planning_critic' }), false, 'legacy structured role without flag is still blocked')
  assert.equal(canSteerChild({ role: 'validator' }), false)
  assert.equal(canSteerChild(null), false)
  assert.equal(canSteerChild(undefined), false)
})

test('Phase 0: safeRootOf never throws for foreign/unattached agents', () => {
  const throwing = {
    rootOf() {
      const err = new Error('UNAUTHORIZED')
      err.code = 'UNAUTHORIZED'
      throw err
    },
  }
  assert.equal(safeRootOf(throwing, { id: 'foreign' }), undefined)
  assert.equal(safeRootOf(null, { id: 'x' }), undefined)
  assert.equal(safeRootOf({ rootOf: a => a }, null), undefined)
  const agent = { id: 'lead' }
  assert.equal(safeRootOf({ rootOf: a => a }, agent), agent)
})

test('Phase 0: dispatchRole survives throwing rootOf and retries ACTIVATION_LIMIT_REACHED once', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'mp-phase0-dispatch-'))
  try {
    const leadRoute = { provider: 'mock', model: 'mock-model' }
    const parent = {
      id: 'lead-1',
      session: { id: 'lead-1', header: { cwd: repoDir } },
      model: { current: () => leadRoute, select: () => {} },
      options: leadRoute,
    }
    let startCalls = 0
    const budget = createActivationBudget({ maxActive: 2, pollMs: 1, waitTimeoutMs: 100 })
    const ctx = {
      get: key => ({
        subagents: {
          rootOf: a => {
            if (a === parent) return parent
            const err = new Error('UNAUTHORIZED')
            err.code = 'UNAUTHORIZED'
            throw err
          },
          getProvider: () => ({ capabilities: { agentOptions: true, depthLimit: true } }),
          startActivation: async spec => {
            startCalls++
            if (startCalls === 1) {
              throw Object.assign(new Error('ACTIVATION_LIMIT_REACHED'), { code: 'ACTIVATION_LIMIT_REACHED' })
            }
            return { childId: spec.childId ?? 'child-1', name: spec.name, dispose: async () => {}, result: Promise.resolve({}) }
          },
        },
        agents: { get: id => (id === 'lead-1' ? parent : undefined) },
        workingDirectory: { get: () => repoDir },
        agentTeams: { isEnabled: () => true, setEnabled: async () => {} },
        llm: { resolveCallConfig: async r => ({ ...r }), listModels: async () => [] },
      })[key],
    }
    const activation = await dispatchRole(ctx, { agent: parent }, {
      role: 'worker',
      mode: 'readonly',
      route: leadRoute,
      prompt: 'Do the task',
      name: 'mw-phase0-01',
      cwd: repoDir,
      childId: 'child-phase0-1',
      activationBudget: budget,
      activationWaitTimeoutMs: 100,
    })
    assert.equal(startCalls, 2, 'host limit rejection retried once with backpressure')
    // Phase 1 (ADR-0009, F-07): the limit retry rotates `childId` defensively
    // (the failed attempt may have partially reserved the identity), so the
    // live activation carries the rotated id, exposed via `missionChildId`.
    assert.notEqual(activation.childId, 'child-phase0-1', 'limit retry rotates childId defensively (F-07)')
    assert.equal(activation.missionChildId, activation.childId)
    assert.ok(activation.missionActivationToken, 'budget token rides on the activation')
    await activation.dispose()
    assert.equal(budget.activeCount(), 0, 'dispose wrapper releases the budget slot')
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('Phase 0: separated planning locks — review lock vs critic lock', () => {
  const base = { approved: false, phase: 'planning' }
  // Review Card actually open -> MISSION_PLANNING_REVIEW_LOCKED
  const reviewLocked = checkPlanningTool('ask_user_question', { ...base, inFlightReview: true })
  assert.equal(reviewLocked?.info?.code, 'MISSION_PLANNING_REVIEW_LOCKED')
  // Critic running (machine phase) -> its own code, never the review lock
  const criticLocked = checkPlanningTool('ask_user_question', { ...base, inFlightCritic: true })
  assert.equal(criticLocked?.info?.code, 'MISSION_PLANNING_CRITIC_LOCKED')
  // Neither lock -> allowed
  assert.equal(checkPlanningTool('ask_user_question', { ...base }), undefined)
  // Non-question tools unaffected by either lock
  assert.equal(checkPlanningTool('read', { ...base, inFlightReview: true, inFlightCritic: true }), undefined)
})

test('Phase 0: volatile unwrap parity — effectiveConfigFor readers see unwrapped values', async () => {
  // `Config` from a real Schemastery schema yields volatile refs for the
  // declared keys; normalizeConfig must unwrap them (single path used by
  // both safeConfigSnapshot and effectiveConfigFor).
  const cfg = Config({ maxWorkers: 5, maxPlanCriticRounds: 2 })
  const normalized = normalizeConfig(cfg)
  assert.equal(normalized.maxWorkers, 5)
  assert.equal(normalized.maxPlanCriticRounds, 2)
  assert.equal(typeof normalized.maxWorkers, 'number', 'volatile ref unwrapped to a plain value')

  // Raw (non-volatile) plain objects keep working through the same reader.
  assert.equal(normalizeConfig({ maxWorkers: 3 }).maxWorkers, 3)
  // ADR-0012 default: unset maxPlanCriticRounds resolves to 2 (blocking default).
  assert.equal(normalizeConfig({}).maxPlanCriticRounds, 2)
  assert.equal(normalizeConfig(Config({})).maxPlanCriticRounds, 2)
  assert.equal(normalizeConfig({}).planCriticMode, 'blocking')
})

test('Phase 0: HMR-overlap duplicate tool registration is skipped gracefully', () => {
  const control = {
    isMissionLead: () => false,
    renderMissionPolicy: () => '',
    renderPromptContext: () => '',
    checkToolGuard: () => undefined,
    onToolResult: () => {},
    markGuardInstalled: () => {},
  }
  const registered = []
  const toolCtx = {
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
    },
    tools: {
      register: tool => {
        registered.push(tool.name)
        if (registered.length > 2) {
          const err = new Error(`tool ${tool.name} already registered`)
          err.code = 'ALREADY_REGISTERED'
          throw err
        }
        return () => {}
      },
      guard: () => () => {},
    },
    on: () => () => {},
    logger: { warn: () => {} },
  }
  // Must not throw despite every registration after the second duplicating.
  const dispose = registerMissionTools(toolCtx, control)
  assert.ok(registered.length >= 12, 'all 12+ tools attempted registration')
  dispose()
})

test('Phase 0: activation wait budget constant is bounded', () => {
  assert.ok(ACTIVATION_WAIT_TIMEOUT_MS > 0 && ACTIVATION_WAIT_TIMEOUT_MS <= 300_000)
})

// ---------------------------------------------------------------------------
// Controller-level Phase 0 coverage (mock ctx, real controller logic)
// ---------------------------------------------------------------------------

const { createController } = await import('../controller.js')
const { execFileSync } = await import('node:child_process')
const { mkdirSync, writeFileSync, realpathSync } = await import('node:fs')

function makePhase0Repo(prefix) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), '# phase0\n', 'utf8')
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }
  execFileSync('git', ['init', '-q'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repoDir, env: gitEnv })
  return { base, repoDir, stateDir }
}

function makeControllerHarness({ repoDir, stateDir, dispatch }) {
  const leadRoute = { provider: 'mock', model: 'mock-model' }
  const leadAgent = {
    id: 'sess-phase0',
    session: {
      id: 'sess-phase0',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: leadRoute }),
      appendPluginRecord() {},
    },
    model: { current: () => leadRoute, select: () => {} },
    followup() {},
    options: leadRoute,
  }
  const prompts = { sections: [] }
  const childAgents = new Map()
  const services = {
    agents: { get: id => (id === leadAgent.id ? leadAgent : childAgents.get(id)) },
    subagents: {
      rootOf: a => {
        if (a === leadAgent) return leadAgent
        const err = new Error('UNAUTHORIZED')
        err.code = 'UNAUTHORIZED'
        throw err
      },
      interrupt: () => {},
    },
    workingDirectory: { get: () => repoDir },
    llm: { resolveCallConfig: async r => ({ ...r }), listModels: async () => [] },
    agentTeams: {
      isEnabled: () => true,
      setEnabled: async () => {},
      listTasks: () => [],
      createTask: async (_a, r) => ({ id: `t-${r.subject}`, revision: 1, ...r }),
      updateTask: async () => {},
      getTask: () => ({ revision: 1 }),
    },
    userQuestions: {
      ask: async req => ({ answers: [{ id: req.questions[0].id, selected: ['__approve__'] }] }),
    },
  }
  const ctx = { get: key => services[key], logger: { warn() {} }, on: () => () => {} }
  const control = createController(ctx, { lead: leadRoute, maxPlanCriticRounds: 0 }, {
    stateDir,
    dispatch,
  })
  control.markGuardInstalled()
  return { control, leadAgent, leadRoute, childAgents, prompts, services }
}

function makeMockChild(childId, prompts) {
  const child = {
    id: childId,
    name: `mock-${childId}`,
    session: { id: childId, header: { id: childId } },
    ctx: {
      on: () => () => {},
      systemPrompt: {
        section: entry => { prompts.sections.push(entry); return () => {} },
        context: entry => () => {},
        suppressRuntimeContext: () => {},
      },
      get: () => undefined,
    },
    steer() {},
    cancel() {},
  }
  return child
}

test('Phase 0: resumed Mission child recovers isolation fail-closed (never unrestricted)', async () => {
  const { base, repoDir, stateDir } = makePhase0Repo('mp-phase0-resume-')
  try {
    const harness = makeControllerHarness({
      repoDir,
      stateDir,
      dispatch: async (_c, _i, spec) => ({
        childId: spec.childId,
        name: spec.name,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }),
        dispose: async () => {},
      }),
    })
    const { control, leadAgent, childAgents } = harness
    try {
      await control.handler({
        agent: leadAgent,
        rawInput: 'Phase0 resume recovery check',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = control.getPlan(leadAgent)
      assert.ok(plan, 'planning plan exists')

      // Track a historical worker child, then simulate its isolation being
      // disposed at settlement and the user reopening it ('resume' source).
      const historicalChildId = 'mw-historical-resume-1'
      const historicalChild = makeMockChild(historicalChildId, harness.prompts)
      childAgents.set(historicalChildId, historicalChild)
      control.trackMissionChild({
        runId: 'run-resume-1',
        childId: historicalChildId,
        sessionId: leadAgent.session.id,
        name: historicalChild.name,
        role: 'worker',
        mode: 'readonly',
        taskId: null,
        state: 'running',
        cwd: repoDir,
      }, plan)
      // No pending isolation entry -> resume path must recover a profile.
      await control.onAgentCreated({ agent: historicalChild, source: 'resume' })
      // Recovered isolation registered a disposer + resilience hooks; the
      // child is tracked and guard applies fail-closed readonly rules.
      const denial = control.checkToolGuard({
        agent: historicalChild,
        name: 'bash',
        arguments: { command: 'echo pwned' },
      })
      assert.ok(denial?.info?.code, 'resumed readonly worker must be guard-contained')

      // Foreign agents (never tracked, no Mission history) stay untouched.
      const foreign = makeMockChild('foreign-agent-1', harness.prompts)
      assert.equal(control.checkToolGuard({ agent: foreign, name: 'bash', arguments: { command: 'echo x' } }), undefined)
    } finally {
      await control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('Phase 0: checkToolGuard never throws for foreign agents even when rootOf throws', async () => {
  const { base, repoDir, stateDir } = makePhase0Repo('mp-phase0-guard-')
  try {
    const harness = makeControllerHarness({
      repoDir,
      stateDir,
      dispatch: async () => { throw new Error('unused') },
    })
    const { control, leadAgent } = harness
    try {
      const foreign = {
        id: 'foreign-xyz',
        session: { id: 'foreign-xyz', header: { id: 'foreign-xyz' } },
        model: { current: () => ({ provider: 'mock', model: 'mock-model' }) },
      }
      // rootOf throws UNAUTHORIZED for this agent; guard must fail open.
      assert.equal(control.checkToolGuard({ agent: foreign, name: 'read', arguments: { file_path: '/etc/passwd' } }), undefined)
      assert.equal(control.isMissionLead(foreign), false)
      // Lead classification still works.
      assert.equal(control.isMissionLead(leadAgent), false, 'no plan yet -> not Lead')
    } finally {
      await control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('Phase 0: dispose() bounded-stops tracked children before lifting isolation', async () => {
  const { base, repoDir, stateDir } = makePhase0Repo('mp-phase0-dispose-')
  try {
    let disposeCalls = 0
    const harness = makeControllerHarness({
      repoDir,
      stateDir,
      dispatch: async (_c, _i, spec) => ({
        childId: spec.childId,
        name: spec.name,
        result: new Promise(() => {}),
        dispose: async () => { disposeCalls++ },
      }),
    })
    const { control, leadAgent, childAgents } = harness
    await control.handler({
      agent: leadAgent,
      rawInput: 'Phase0 dispose check',
      attachments: [],
      signal: new AbortController().signal,
    })
    const plan = control.getPlan(leadAgent)
    // Track a running worker job + activation, then dispose the controller.
    const childId = 'mw-dispose-1'
    const child = makeMockChild(childId, harness.prompts)
    let cancelCalls = 0
    child.cancel = () => { cancelCalls++ }
    childAgents.set(childId, child)
    const activation = {
      childId,
      name: child.name,
      result: new Promise(() => {}),
      dispose: async () => { disposeCalls++ },
    }
    const job = {
      runId: 'run-dispose-1',
      childId,
      sessionId: leadAgent.session.id,
      name: child.name,
      role: 'worker',
      mode: 'readonly',
      taskId: null,
      state: 'running',
      cwd: repoDir,
      activation,
      ctrl: new AbortController(),
      timer: null,
      softTimer: null,
      stopping: null,
      finished: false,
    }
    plan.jobs.add(job)
    control.trackMissionChild(job, plan)
    await control.dispose()
    assert.ok(
      disposeCalls >= 1 || cancelCalls >= 1,
      'dispose must stop tracked child activations (bounded cleanup)',
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
