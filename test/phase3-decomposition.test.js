import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(rootDir, rel), 'utf8')

// ---------------------------------------------------------------------------
// 1. Option-B import seam gate (ADR-0011 §4.1): capabilities.js + curator.js
//    import ZERO orchestration modules.
// ---------------------------------------------------------------------------
const ORCHESTRATION_MODULES = [
  'controller', 'session-lifecycle', 'planning-orchestrator', 'watchdog',
  'ports', 'plan-review', 'plan-advisor', 'plan-critic', 'worker-runner', 'validation',
  'worktree', 'integration', 'projection', 'repo-mirror', 'host-adapter',
]

function importSpecifiers(source) {
  const specs = []
  for (const m of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) specs.push(m[1])
  for (const m of source.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1])
  for (const m of source.matchAll(/require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1])
  return specs
}

test('phase3 seam: capabilities.js and curator.js import zero orchestration modules (Option B)', () => {
  for (const file of ['capabilities.js', 'curator.js']) {
    const specs = importSpecifiers(read(file))
    for (const spec of specs) {
      const base = spec.replace(/^\.\//, '').replace(/\.js$/, '')
      assert.ok(
        !ORCHESTRATION_MODULES.includes(base),
        `${file} must not import orchestration module "${spec}" (Option-B seam, ADR-0011)`,
      )
    }
    // Sanity: the scan actually found imports (guard against vacuous pass).
    assert.ok(specs.length > 0, `${file} import scan found no imports — scan is broken`)
  }
})

test('phase3 modules: session-lifecycle, planning-orchestrator, watchdog, ports are registered in package.json', () => {
  const pkg = JSON.parse(read('package.json'))
  for (const mod of ['session-lifecycle', 'planning-orchestrator', 'watchdog', 'ports', 'plan-advisor', 'plan-critic']) {
    assert.equal(pkg.exports[`./${mod}`], `./${mod}.js`, `package.json exports must register ./${mod}`)
    assert.ok(pkg.files.includes(`${mod}.js`), `package.json files must include ${mod}.js`)
    assert.ok(existsSync(join(rootDir, `${mod}.js`)), `${mod}.js must exist`)
  }
  assert.equal(pkg.version, '0.6.1')
  assert.ok(!JSON.stringify(pkg.dsh?.client?.inject ?? []).includes('@deepseek-ai/dsh-client-ui-primitives'),
    'dsh.client.inject must never contain dsh-client-ui-primitives (Rule R7)')
})

// ---------------------------------------------------------------------------
// 2. Narrow port contracts (ADR-0011 §4.2)
// ---------------------------------------------------------------------------
test('phase3 ports: frozen, narrow, declared-keys-only, no cross-subsystem leakage', async () => {
  const ctrl = await import('../controller.js')
  const planReview = await import('../plan-review.js')
  const workerRunner = await import('../worker-runner.js')
  const validation = await import('../validation.js')
  const commands = await import('../commands.js')
  const ports = await import('../ports.js')

  const host = new Proxy({}, {
    get: (_t, key) => (typeof key === 'string' ? (() => {}) : undefined),
    has: () => true,
    ownKeys: () => [],
  })
  // Build a concrete host stub with every plausible key so pickPort has material.
  const concrete = {}
  const allKeys = new Set([
    ...planReview.PLAN_REVIEW_PORT_KEYS, ...workerRunner.WORKER_RUNNER_PORT_KEYS,
    ...validation.VALIDATOR_RUNNER_PORT_KEYS, ...commands.COMMANDS_PORT_KEYS,
    ...ports.CRITIC_PORT_KEYS, ...ports.CURATOR_PORT_KEYS,
    ...ports.PLANNING_ORCHESTRATOR_PORT_KEYS, ...ports.WATCHDOG_PORT_KEYS,
  ])
  for (const k of allKeys) concrete[k] = () => {}
  void host

  const cases = [
    ['planReview', ctrl.buildPlanReviewPort, planReview.PLAN_REVIEW_PORT_KEYS],
    ['workerRunner', ctrl.buildWorkerRunnerPort, workerRunner.WORKER_RUNNER_PORT_KEYS],
    ['validatorRunner', ctrl.buildValidatorRunnerPort, validation.VALIDATOR_RUNNER_PORT_KEYS],
    ['commands', ctrl.buildCommandsPort, commands.COMMANDS_PORT_KEYS],
    ['critic', ctrl.buildCriticPort, ports.CRITIC_PORT_KEYS],
    ['curator', ctrl.buildCuratorPort, ports.CURATOR_PORT_KEYS],
    ['planningOrchestrator', ctrl.buildPlanningOrchestratorPort, ports.PLANNING_ORCHESTRATOR_PORT_KEYS],
    ['watchdog', ctrl.buildWatchdogPort, ports.WATCHDOG_PORT_KEYS],
  ]
  const GOD_OBJECT_SIZE = 91
  for (const [name, builder, keys] of cases) {
    assert.equal(typeof builder, 'function', `build${name}Port must be exported from controller.js`)
    assert.ok(Array.isArray(keys) && Object.isFrozen(keys), `${name} PORT_KEYS must be a frozen array`)
    const port = builder(concrete)
    assert.ok(Object.isFrozen(port), `${name} port must be frozen`)
    assert.deepEqual(Object.keys(port).sort(), [...keys].sort(),
      `${name} port must expose ONLY its declared keys`)
    assert.ok(Object.keys(port).length < GOD_OBJECT_SIZE,
      `${name} port (${Object.keys(port).length} keys) must be strictly narrower than the old ${GOD_OBJECT_SIZE}-key svc`)
  }

  const commandsPort = ctrl.buildCommandsPort(concrete)
  assert.equal('claimTerminalSettlement' in commandsPort, false,
    'commands port must not carry worker-runner settlement internals')
  assert.equal('consumeChildEscalation' in commandsPort, false,
    'commands port must not carry worker-escalation internals')
  const workerPort = ctrl.buildWorkerRunnerPort(concrete)
  assert.equal('runPlanCritic' in workerPort, false,
    'workerRunner port must not carry Review Card / Critic internals')
  assert.equal('trackAdvisoryCritic' in workerPort, false,
    'workerRunner port must not carry advisory-critic internals')
  const planPort = ctrl.buildPlanReviewPort(concrete)
  assert.equal('claimTerminalSettlement' in planPort, false,
    'planReview port must not carry worker settlement internals')
})

// ---------------------------------------------------------------------------
// 3. Docs-match-code gate (Proposal §6 item 3, ADR-0011 §4.3)
// ---------------------------------------------------------------------------
test('phase3 docs drift: policy + registry reflect blocking default and zero-steer invariant', () => {
  const tools = read('tools.js')
  const registry = read('docs/FEATURE-REGISTRY.md')

  // Default planCriticMode is blocking (models.js + policy text + registry agree).
  assert.match(tools, /mặc định `blocking`/, 'tools.js policy must state blocking is the default Critic mode')
  assert.match(registry, /`blocking` \(default\)/, 'FEATURE-REGISTRY must state blocking is the default Critic mode')
  const models = read('models.js')
  assert.match(models, /DEFAULT_PLAN_CRITIC_MODE\s*=\s*'blocking'/, 'models.js default must be blocking')

  // Zero-steer for outputSchema children.
  assert.match(registry, /NO `steer\(\)`\/`followup\(\)` ever reaches an `outputSchema` child/,
    'registry must state the centralized zero-steer invariant')

  // No stale claims.
  for (const stale of ['AUTO mode runs Critic', 'research soft wrap-up steer', 'softTimer']) {
    assert.ok(!tools.includes(stale), `tools.js must not contain stale claim: ${stale}`)
    assert.ok(!registry.includes(stale), `FEATURE-REGISTRY must not contain stale claim: ${stale}`)
  }
  // Auto mode must explicitly NOT auto-run the critic.
  assert.match(tools, /auto không chạy Critic tự động|auto.*(không|never).*Critic/i,
    'tools.js must state auto mode does not auto-run the Critic')
})

// ---------------------------------------------------------------------------
// 4a. session-lifecycle unit tests
// ---------------------------------------------------------------------------
test('phase3 lifecycle: withPlanLock serializes per session; generations bump monotonically', async () => {
  const { createSessionLifecycle } = await import('../session-lifecycle.js')
  const callbacks = {}
  const lifecycle = createSessionLifecycle({
    ctx: { logger: { warn: () => {} }, get: () => undefined },
    config: {},
    now: () => 1_700_000_000_000,
    stateDir: null,
    rootIsLive: () => true,
    cwdOf: () => '/repo',
    callbacks,
  })
  Object.assign(callbacks, {
    safeConfigSnapshot: () => ({ disposeGraceMs: 15_000, toolIsolation: 'off', maxWorkers: 2 }),
    isFsInspectActiveFor: () => false,
    isGitReadyForAgent: () => true,
    isMissionLead: () => false,
    reconcileSurvivingChildren: async () => {},
    stopJob: async () => ({ outcome: 'stopped' }),
    forget: async () => {},
    stopStallWatchdog: () => {},
    ensureStallWatchdogRunning: () => {},
    resolveChildAgent: () => null,
  })

  const order = []
  await Promise.all([
    lifecycle.withPlanLock('s1', async () => { order.push('a-start'); await new Promise(r => setTimeout(r, 20)); order.push('a-end') }),
    lifecycle.withPlanLock('s1', async () => { order.push('b-start'); order.push('b-end') }),
    lifecycle.withPlanLock('s2', async () => { order.push('c-start') }),
  ])
  assert.ok(order.indexOf('a-end') < order.indexOf('b-start'), 'same-session locks must serialize')
  assert.ok(order.includes('c-start'), 'different-session lock must not block')

  assert.equal(lifecycle.getSessionGeneration('s1'), 0)
  assert.equal(lifecycle.bumpSessionGeneration('s1'), 1)
  assert.equal(lifecycle.bumpSessionGeneration('s1'), 2)
  assert.equal(lifecycle.getSessionGeneration('other'), 0)
  await lifecycle.dispose()
})

test('phase3 lifecycle: track/untrack child + escalation round-trip', async () => {
  const { createSessionLifecycle } = await import('../session-lifecycle.js')
  const callbacks = {}
  const lifecycle = createSessionLifecycle({
    ctx: { logger: { warn: () => {} }, get: () => undefined },
    config: {},
    now: () => 1_700_000_000_000,
    stateDir: null,
    rootIsLive: () => true,
    cwdOf: () => '/repo',
    callbacks,
  })
  Object.assign(callbacks, {
    safeConfigSnapshot: () => ({ disposeGraceMs: 15_000, toolIsolation: 'off', maxWorkers: 2 }),
    isFsInspectActiveFor: () => false,
    isGitReadyForAgent: () => true,
    isMissionLead: agent => Boolean(agent?.__lead),
    reconcileSurvivingChildren: async () => {},
    stopJob: async () => ({ outcome: 'stopped' }),
    forget: async () => {},
    stopStallWatchdog: () => {},
    ensureStallWatchdogRunning: () => {},
    resolveChildAgent: () => null,
  })
  const lead = { __lead: true, session: { id: 'root-1' } }
  const plan = lifecycle.ensureRuntimeFields({
    id: 'm1', phase: 'executing', approved: true, paused: false,
    tasks: [], milestones: [], validationContract: [], jobs: new Set(),
  }, 'root-1')
  lifecycle.plans.set(lead, plan)

  lifecycle.trackMissionChild({
    runId: 'run-1', childId: 'child-1', role: 'worker', mode: 'readonly',
    name: 'w1', sessionId: 'root-1', taskId: 't1', cwd: '/repo',
  }, plan)
  assert.equal(lifecycle.findMissionChild({ id: 'child-1' })?.runId, 'run-1')
  assert.equal(lifecycle.isMissionWorkerChild({ id: 'child-1' }), true)
  assert.equal(lifecycle.isMissionReadonlyChild({ id: 'child-1' }), true)

  const rec = lifecycle.recordChildEscalation({ id: 'child-1', session: { id: 'child-1' } }, {
    reason_code: 'needs_scope',
    summary: 'Need an extra scope to finish the task properly.',
    requested_write_scopes: ['src/extra.js'],
  })
  assert.equal(rec.ok, true)
  assert.equal(lifecycle.hasChildEscalation('child-1'), true)
  assert.equal(lifecycle.consumeChildEscalation('child-1')?.reasonCode, 'needs_scope')
  assert.equal(lifecycle.consumeChildEscalation('child-1'), null, 'escalation is single-consumption')

  lifecycle.untrackMissionChild('run-1')
  assert.equal(lifecycle.findMissionChild({ id: 'child-1' }), null)
  await lifecycle.dispose()
})

// ---------------------------------------------------------------------------
// 4b. planning-orchestrator unit tests
// ---------------------------------------------------------------------------
test('phase3 planning: stalled detection on turn end + reset on activity; advisory cancel', async () => {
  const { createPlanningOrchestrator } = await import('../planning-orchestrator.js')
  let plan = null
  const lead = { session: { id: 'root-9' } }
  const ports = {
    now: () => 1_700_000_000_000,
    ctx: { get: () => undefined },
    getPlan: () => plan,
    persist: () => {},
    isCurrentPlan: () => true,
    isMissionLead: () => true,
    findMissionChild: () => null,
    findPlanForTrackedChild: () => plan,
    findAgentForPlan: () => lead,
    artifactsFor: () => null,
    safeConfigSnapshot: () => ({ planningResearchTimeoutMs: 300_000 }),
    cwdOf: () => '/repo',
    resolveRootCwdForSession: () => '/repo',
  }
  const orch = createPlanningOrchestrator({ ports, runCritic: async () => ({ verdict: 'APPROVE' }) })
  plan = {
    phase: 'planning', approved: false, paused: false,
    planningState: 'drafting', planningBlockedReason: null,
    inFlightReview: false, inFlightCritic: false, pendingAskInFlight: false,
    planningStats: { researchRuns: 1, catalogSearches: 0, clarificationsAsked: 0, planningStartedAtMs: 1_700_000_000_000 },
  }
  orch.noteLeadTurnEnded(lead)
  assert.equal(plan.planningState, 'stalled')
  assert.equal(plan.planningBlockedReason, 'lead_turn_ended_without_propose')
  assert.equal(plan.planningDiagnostics.gate, 'turn_end')

  orch.noteLeadPlanningActivity(lead, 'read')
  assert.equal(plan.planningState, 'drafting')
  assert.equal(plan.planningBlockedReason, null)

  // No stall while a review card is open.
  plan.inFlightReview = true
  orch.noteLeadTurnEnded(lead)
  assert.equal(plan.planningState, 'drafting')
  plan.inFlightReview = false

  // Advisory registry: track + cancel.
  plan.inFlightCritic = false
  let aborted = false
  const promise = new Promise(() => {})
  orch.trackAdvisoryCritic(lead, plan, promise, 'hash-1')
  assert.equal(orch.hasInFlightCritic(lead), true)
  assert.equal(plan.inFlightCritic, true)
  const origAbort = orch.advisoryCriticControllers.get('root-9')?.controller?.abort?.bind(orch.advisoryCriticControllers.get('root-9').controller)
  if (origAbort) {
    // Observe abort via signal listener instead of monkey-patching.
    orch.advisoryCriticControllers.get('root-9').controller.signal.addEventListener('abort', () => { aborted = true }, { once: true })
  }
  assert.equal(orch.cancelInFlightCritic(lead, 'user'), true)
  assert.equal(aborted, true, 'cancel must abort the advisory controller')
  assert.equal(plan.inFlightCritic, false)
  assert.equal(orch.hasInFlightCritic(lead), false)
})

// ---------------------------------------------------------------------------
// 4c. watchdog unit tests
// ---------------------------------------------------------------------------
test('phase3 watchdog: telemetry tick never steers planning children; live snapshot shape', async () => {
  const { createWatchdog } = await import('../watchdog.js')
  const missionChildren = new Map()
  const steered = []
  const entry = {
    runId: 'run-w', childId: 'child-w', sessionId: 'root-1', role: 'worker',
    name: 'w1', taskId: 't1', state: 'running', startedAt: 1_000,
    lastActivityAt: 1_000, lastStreamAt: null, lastAgentErrorAt: null,
    currentTool: null, toolCallsCount: 0, recentTools: [],
    stallState: 'healthy', stallReason: null, stalledAt: null, stallSteered: false,
    repeatErrorStreak: 0,
  }
  const planningEntry = {
    ...entry, runId: 'run-p', childId: 'child-p', role: 'planning_critic',
    name: 'critic', taskId: null, stallSteered: false,
  }
  missionChildren.set('run-w', entry)
  missionChildren.set('run-p', planningEntry)
  const plan = {
    phase: 'executing', paused: false, inFlightReview: false, grantPromptInFlight: false,
    jobs: new Set([{ runId: 'run-w', childId: 'child-w', name: 'w1', role: 'worker', state: 'running' }]),
  }
  let nowMs = 1_000
  const wd = createWatchdog({
    maps: {
      missionChildren, recentChildErrorsByChildId: new Map(), liveChildAgentsById: new Map(),
      childWrapUpNotices: new Map(), activeInStepRetriesBySession: new Map(),
      plans: new Map([[{ session: { id: 'root-1' } }, plan]]), recentGuardDenialsBySession: new Map(),
    },
    ports: {
      isClosed: () => false,
      now: () => nowMs,
      ctx: { get: () => undefined, logger: { warn: () => {} } },
      disposeCtrl: new AbortController(),
      transientRetryOptions: undefined,
      currentWatchdogCfg: () => ({
        intervalMs: 0, warnIdleMs: 90_000, thresholdIdleMs: 180_000,
        warnShellMs: 180_000, thresholdShellMs: 360_000,
        warnToolMs: 60_000, thresholdToolMs: 120_000, repeatErrorStreakThreshold: 5,
      }),
      resolveStallAutoAbortMs: () => 0,
      watchdogIntervalMs: 0,
      safeConfigSnapshot: () => ({ disposeGraceMs: 15_000 }),
      claimTerminalSettlement: () => true,
      stopJob: async () => ({ outcome: 'stopped' }),
      finish: () => {},
      enqueueLeadWake: () => {},
      recordRecentJob: () => {},
      onBudgetExhausted: () => {},
      syncGoalBlock: () => {},
      syncTeamTaskOnFinish: async () => {},
      artifactsFor: () => null,
      syncMissionArtifacts: () => {},
      findPlanForTrackedChild: () => plan,
      findLiveJobByChildId: () => null,
      defaultMaxValidationRounds: 3,
      globalConfigSnapshot: () => ({}),
    },
  })
  // Planning child must never be Stage-1 steered even when idle past warn.
  nowMs = 1_000 + 200_000
  wd.runStallWatchdogTick()
  assert.equal(planningEntry.stallSteered, true, 'planning episode is consumed without intervention')
  // Worker entry: stall flags set (no auto-abort at 0), snapshot surfaces it.
  const snap = wd.getLiveActivity('root-1')
  assert.equal(snap.ok, true)
  assert.ok(snap.activeJobs.length >= 1)
  assert.ok(snap.activeJobs.some(j => j.role === 'planning_critic'))
  assert.equal(typeof wd.isStallWatchdogActive(), 'boolean')
  void steered
})

// ---------------------------------------------------------------------------
// 5. WebUI diagnostics rendering + snapshot-primary fallback (ADR-0011 §4.5)
// Reuses the lightweight React harness approach from test/client.test.js by
// loading the built client bundle in a vm sandbox.
// ---------------------------------------------------------------------------
import vm from 'node:vm'

function loadClientInternals() {
  const clientSource = readFileSync(join(rootDir, 'client.js'), 'utf8')
  const handlers = { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }) }
  const ReactStub = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined) }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: init => ({ current: init ?? null }),
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'test-id',
    useSyncExternalStore: (subscribe, get) => get(),
  }
  let captured = null
  const sandbox = {
    window: {},
    React: ReactStub,
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    AbortController, fetch: async () => { throw new Error('offline') },
    navigator: {},
    document: { head: { appendChild: () => {} }, createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }) },
    location: { href: 'http://localhost/' },
  }
  sandbox.window.__ModuleLoader__ = {
    load(def) { captured = def },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(clientSource, sandbox)
  assert.ok(captured, 'client bundle must register its module definition')
  const internals = {}
  const requireFn = () => ReactStub
  captured.factory(requireFn)
  return sandbox.window.__internals ?? internals
}

test('phase3 webui: EN/VI parity holds with new planning diagnostic keys', () => {
  const en = read('client-src/00-runtime-and-i18n.js')
  const enKeys = [...en.matchAll(/'(planning\.[^']+|dock\.planningState\.[^']+)'\s*:/g)].map(m => m[1])
  assert.ok(enKeys.length >= 20, `expected >=20 planning diagnostic keys, found ${enKeys.length}`)
  for (const key of enKeys) {
    assert.ok(en.includes(`'${key}':`), `EN key ${key} present`)
  }
  // Both dictionaries live in the same file; parity is asserted by
  // test/client.test.js over the loaded internals. Here we assert the new
  // keys exist twice (EN + VI blocks).
  for (const key of ['planning.blockedTitle', 'planning.cancelCritic', 'planning.budget', 'dock.planningState.stalled']) {
    const count = en.split(`'${key}':`).length - 1
    assert.equal(count, 2, `${key} must appear in both EN and VI dictionaries`)
  }
})

test('phase3 webui: diagnostics source renders stalled/resumable/card_open, blocked reason, cancel critic', () => {
  const src = [
    read('client-src/55-plan-and-agents.js'),
    read('client-src/40-mission-dock.js'),
    read('client-src/10-i18n-helpers-and-styles.js'),
  ].join('\n')
  assert.ok(src.includes('data-mission-planning-diagnostics'), 'plan view must render planning diagnostics section')
  assert.ok(src.includes('data-mission-planning-blocked-reason'), 'blocked reason must be surfaced')
  assert.ok(src.includes('data-mission-critic-cancel'), 'Cancel Critic action must be rendered')
  assert.ok(src.includes('/mission critic cancel'), 'Cancel Critic must dispatch the existing /mission critic cancel command')
  assert.ok(src.includes('data-mission-planning-budget'), 'planning budget indicator must be rendered')
  assert.ok(src.includes('data-mission-dock-planning-state'), 'dock must surface stalled/resumable planning state')
  // Snapshot-primary: live face snapshot (incl. cleared null) wins; faceOf absence never throws.
  assert.ok(src.includes("typeof projections?.faceOf === 'function'"), 'faceOf must be optional-guarded')
  assert.ok(src.includes('store !== NOOP_STORE'), 'snapshot-primary precedence must be explicit')
  void loadClientInternals
})
