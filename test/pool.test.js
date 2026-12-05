import test from 'node:test'
import assert from 'node:assert/strict'
import {
  POOL_MODES,
  computePoolAllocation,
  formatPoolAllocation,
  pickNextPoolTier,
  routeKey,
} from '../pool.js'
import { isRouteSelectionFailure } from '../util.js'
import { createWorkerRunner } from '../worker-runner.js'

function tiers(weights, extra = {}) {
  return weights.map((weight, index) => ({
    provider: `p${index + 1}`,
    model: `m${index + 1}`,
    weight,
    priority: index + 1,
    ...extra,
  }))
}

test('routeKey canonicalizes provider/model/effort and rejects incomplete routes', () => {
  assert.equal(routeKey({ provider: 'p', model: 'm' }), 'p/m')
  assert.equal(routeKey({ provider: ' p ', model: ' m ', reasoningEffort: ' high ' }), 'p/m@high')
  assert.equal(routeKey({ provider: 'p' }), '')
  assert.equal(routeKey(null), '')
})

test('weighted allocation follows Largest Remainder with priority tie-break', () => {
  assert.deepEqual(computePoolAllocation(tiers([1, 1, 1]), 8, 'weighted'), [3, 3, 2])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 7, 'weighted'), [3, 2, 2])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 8, 'weighted'), [4, 2, 2])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 1, 'weighted'), [1, 0, 0])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 2, 'weighted'), [1, 1, 0])
  // Default mode is weighted.
  assert.deepEqual(computePoolAllocation(tiers([1, 1, 1]), 8), [3, 3, 2])
})

test('priority allocation fills quotas in order, then distributes overflow proportionally', () => {
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 5, 'priority'), [3, 2, 0])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 7, 'priority'), [3, 2, 2])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 8, 'priority'), [4, 2, 2])
  assert.deepEqual(computePoolAllocation(tiers([1, 1, 1]), 8, 'priority'), [3, 3, 2])
  assert.deepEqual(computePoolAllocation(tiers([1, 1, 1]), 2, 'priority'), [1, 1, 0])
})

test('disabled and degraded tiers receive zero slots without disturbing enabled tiers', () => {
  const list = tiers([3, 0, 2])
  assert.deepEqual(computePoolAllocation(list, 5, 'weighted'), [3, 0, 2])
  const degraded = [{ ...tiers([1])[0] }, { ...tiers([1])[1], degraded: true }]
  assert.deepEqual(computePoolAllocation(degraded, 2, 'weighted'), [2, 0])
  assert.deepEqual(computePoolAllocation([], 8, 'weighted'), [])
  assert.deepEqual(computePoolAllocation(tiers([1]), 0, 'weighted'), [0])
  assert.deepEqual(computePoolAllocation(tiers([0, 0]), 3, 'priority'), [0, 0])
})

test('pickNextPoolTier spreads sequential picks across target quotas deterministically', () => {
  const list = tiers([3, 2, 2])
  const inFlight = new Map()
  const cumulative = new Map()
  const picks = []
  for (let i = 0; i < 8; i++) {
    const tier = pickNextPoolTier({
      tiers: list,
      totalSlots: 8,
      mode: 'weighted',
      inFlightCounts: inFlight,
      cumulativeCounts: cumulative,
    })
    assert.ok(tier)
    picks.push(tier.priority)
    const key = routeKey(tier)
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1)
    cumulative.set(key, (cumulative.get(key) ?? 0) + 1)
  }
  const counts = [1, 2, 3].map(priority => picks.filter(value => value === priority).length)
  assert.deepEqual(counts, computePoolAllocation(list, 8, 'weighted'))
  // Priority #1 must lead the first tied wave.
  assert.equal(picks[0], 1)
})

test('pickNextPoolTier honors lowest cumulative count on equal deficits and skips degraded/disabled tiers', () => {
  const list = [
    { ...tiers([1])[0], priority: 1 },
    { ...tiers([1])[0], provider: 'p2', model: 'm2', priority: 2, degraded: true },
    { ...tiers([1])[0], provider: 'p3', model: 'm3', weight: 0, priority: 3 },
  ]
  const first = pickNextPoolTier({
    tiers: list,
    totalSlots: 2,
    mode: 'weighted',
    inFlightCounts: {},
    cumulativeCounts: {},
  })
  assert.equal(first.priority, 1)
  assert.equal(pickNextPoolTier({
    tiers: [{ ...list[0], degraded: true }, list[1], list[2]],
    totalSlots: 2,
    mode: 'weighted',
    inFlightCounts: {},
    cumulativeCounts: {},
  }), null)

  const tie = [
    { provider: 'a', model: 'a', weight: 1, priority: 1 },
    { provider: 'b', model: 'b', weight: 1, priority: 2 },
  ]
  const chosen = pickNextPoolTier({
    tiers: tie,
    totalSlots: 2,
    mode: 'weighted',
    inFlightCounts: { 'a/a': 1, 'b/b': 1 },
    cumulativeCounts: { 'a/a': 5, 'b/b': 1 },
  })
  assert.equal(chosen.provider, 'b')
})

test('formatPoolAllocation renders readable previews and mode constants stay stable', () => {
  assert.deepEqual([...POOL_MODES], ['weighted', 'priority'])
  assert.equal(
    formatPoolAllocation(tiers([3, 2, 2]), 8, 'weighted'),
    '#1 p1/m1 ×4 · #2 p2/m2 ×2 · #3 p3/m3 ×2',
  )
  assert.equal(formatPoolAllocation(tiers([1]), 2, 'weighted'), '#1 p1/m1 ×2')
})

test('isRouteSelectionFailure matches model-selection policy rejections while excluding non-route failures', () => {
  for (const input of [
    new Error('Rejected by subagent/model-selection-policy'),
    new Error('Child route blocked by selection policy'),
    new Error('Requested model clinepass/google/gemini-4-hydrogen is not allowed'),
    new Error('disallowed subagent model requested'),
    new Error('policy rejected this route'),
    new Error('Child route p/m is not allowed for this Session'),
    Object.assign(new Error('denied'), { code: 'MODEL_SELECTION_POLICY_DENIED' }),
    Object.assign(new Error('denied'), { code: 'MODEL_NOT_ALLOWED' }),
    Object.assign(new Error('offline'), { code: 'NO_ADAPTER' }),
    'model-selection-policy: not allowed',
  ]) {
    assert.equal(isRouteSelectionFailure(input), true, `expected route failure: ${String(input?.message ?? input)}`)
  }

  for (const input of [
    null,
    undefined,
    '',
    new Error('thư mục thực thi nằm ngoài worktree đã xác thực'),
    new Error('git merge failed with conflict'),
    Object.assign(new Error('model aborted'), { code: 'ABORT_ERR' }),
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
    new Error('DUPLICATE_AGENT_NAME'),
    new Error('MISSION_READONLY_DENIED: model cannot edit'),
    new Error('Agent Teams đã bị tắt'),
    new Error('Test suite failed with exit code 1'),
  ]) {
    assert.equal(isRouteSelectionFailure(input), false, `expected non-route failure: ${String(input?.message ?? input)}`)
  }
})

function makeRunnerHarness({
  pool,
  poolMode = 'priority',
  tasks,
  onDispatch,
  artifactsFor = null,
  policy = null,
} = {}) {
  const leadRoute = { provider: 'p0', model: 'lead' }
  const agent = {
    session: { id: 'sess-pool-test', requestHeader: () => ({ config: leadRoute }) },
    model: { current: () => leadRoute },
  }
  const warnings = []
  const wakes = []
  const dispatches = []
  const lockEvents = []
  const leases = new Map()
  const config = {
    workerPool: pool,
    workerPoolMode: poolMode,
    maxWorkers: 4,
    workerTimeoutMs: 60_000,
    disposeGraceMs: 5_000,
    autoEnableTeams: true,
  }
  const ctx = {
    logger: { warn: msg => warnings.push(msg) },
    get(key) {
      if (key === 'llm') return { resolveCallConfig: async route => ({ ...route }) }
      if (key === 'sessionProjections') return { stateOf: () => policy }
      return undefined
    },
  }
  const plan = {
    id: 'm-pool',
    objective: 'Test post-activation pool failover',
    phase: 'executing',
    approved: true,
    paused: false,
    completing: false,
    validatingStarting: false,
    generation: 1,
    validationCycle: 0,
    jobs: new Set(),
    dispatchingTasks: new Set(),
    protectedPaths: new Set(),
    worktrees: {},
    poolDegraded: {},
    history: [],
    milestones: [{ id: 'M1', title: 'M1', order: 0, status: 'active' }],
    milestoneValidations: {},
    tasks: tasks.map(t => ({
      status: 'pending',
      mode: 'readonly',
      blockedBy: [],
      writeScopes: [],
      milestoneId: 'M1',
      assertionIds: [],
      attempts: 0,
      ...t,
    })),
  }
  let tick = 1_000
  const svc = {
    ctx,
    config,
    now: () => ++tick,
    rootIsLive: a => a === agent,
    cwdOf: () => '/tmp/mission-pool-cwd',
    withPlanLock: async (_id, fn) => fn(),
    getPlan: () => plan,
    safeConfigSnapshot: () => ({ ...config }),
    usable: () => true,
    persist: () => {},
    resolveWorktreeRoot: () => '/tmp/mission-pool-wt-root',
    ensureTeamsEnabled: async () => {},
    syncTeamTaskOnStart: async () => {},
    syncTeamTaskOnFinish: async () => {},
    requireGuardForReadonly: () => {},
    trackReadonlyChild: () => {},
    untrackReadonlyChild: () => {},
    armJobDeadline: () => {},
    finish: (_a, p, job, summary, { terminalState = 'settled' } = {}) => {
      if (job.finished) return false
      job.terminalSettled = true
      job.finished = true
      job.state = terminalState
      p.jobs.delete(job)
      if (job.leaseKey && leases.get(job.leaseKey) === job) leases.delete(job.leaseKey)
      if (job.lockAcquired && job.worktreeTop) {
        job.lockAcquired = false
        lockEvents.push({ op: 'release', path: job.worktreeTop, runId: job.runId })
      }
      p.history.push({ name: job.name, role: job.role, taskId: job.taskId, reason: summary.reason, text: summary.text })
      return true
    },
    stopJob: async job => {
      job.stopping = Promise.resolve({ outcome: 'stopped' })
      job.ctrl.abort()
      return { outcome: 'stopped' }
    },
    enqueueLeadWake: (_a, _p, event, opts) => wakes.push({ event, opts }),
    prepareWorktreeLineage: async () => null,
    artifactsFor,
    syncMissionArtifacts: () => {},
    readyTasksOf: p => p.tasks.filter(t => t.status === 'pending' || t.status === 'failed'),
    dispatch: async (_ctx, _inv, spec) => {
      dispatches.push(spec)
      return onDispatch(spec, dispatches.length)
    },
    ensureWorktree: async (_root, { taskId }) => ({
      cwd: `/tmp/mission-pool-wt-root/${taskId}`,
      worktreeTop: `/tmp/mission-pool-wt-root/${taskId}`,
      branch: `mission/${taskId}`,
      baseHead: 'a'.repeat(40),
      reused: false,
    }),
    acquireLock: async (wtPath, meta) => {
      lockEvents.push({ op: 'acquire', path: wtPath, runId: meta.runId })
    },
    releaseLock: async (wtPath, meta) => {
      lockEvents.push({ op: 'release', path: wtPath, runId: meta.runId })
    },
    leases,
    isClosed: () => false,
  }
  const runner = createWorkerRunner(svc)
  return { agent, plan, runner, warnings, wakes, dispatches, lockEvents, leases }
}

function deferredActivation(name, childId) {
  let resolveResult
  let rejectResult
  const result = new Promise((resolve, reject) => {
    resolveResult = resolve
    rejectResult = reject
  })
  return {
    activation: { name, childId, result, dispose: async () => {} },
    resolve: resolveResult,
    reject: rejectResult,
  }
}

test('post-activation empty stopReason=error degrades failed tier, auto-retries next healthy tier without duplicate wakeups', async () => {
  const pending = []
  const h = makeRunnerHarness({
    pool: [
      { provider: 'clinepass', model: 'google/gemini-4-hydrogen', weight: 1 },
      { provider: 'dsh-opencode-go', model: 'qwen3.8-flash', weight: 1 },
    ],
    tasks: [{ id: 'arch-map', subject: 'Map arch', description: 'Inspect repo.', mode: 'readonly' }],
    onDispatch: spec => {
      const def = deferredActivation(spec.name, spec.childId)
      pending.push({ spec, ...def })
      return def.activation
    },
  })

  const res = await h.runner.dispatchTasks(h.agent, {})
  assert.equal(res.started.length, 1)
  assert.equal(res.started[0].model, 'clinepass/google/gemini-4-hydrogen')
  assert.equal(h.plan.jobs.size, 1)

  const firstJob = [...h.plan.jobs][0]
  // Simulate immediate failure 1s after activation with stopReason='error' and empty output.
  pending[0].resolve({ stopReason: 'error', output: [] })
  await firstJob.settled

  // Tier #1 is marked degraded; a retry job on Tier #2 is now live; NO premature failure wakeup sent!
  assert.ok(h.plan.poolDegraded['clinepass/google/gemini-4-hydrogen'])
  assert.equal(h.wakes.length, 0)
  assert.equal(h.dispatches.length, 2)
  assert.equal(h.dispatches[1].route.model, 'qwen3.8-flash')
  assert.equal(h.plan.jobs.size, 1)
  assert.equal(h.plan.tasks[0].attempts, 2)
  assert.equal(h.plan.tasks[0].route.model, 'qwen3.8-flash')

  const secondJob = [...h.plan.jobs][0]
  pending[1].resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Architecture summary ok' }] })
  await secondJob.settled

  assert.equal(h.plan.jobs.size, 0)
  assert.equal(h.plan.tasks[0].status, 'completed')
  assert.equal(h.wakes.length, 1)
  assert.equal(h.wakes[0].event.stopReason, 'completed')
  assert.equal(h.wakes[0].event.model, 'dsh-opencode-go/qwen3.8-flash')
  assert.equal(h.wakes[0].event.mode, 'readonly')
})

test('post-activation failover is strictly bounded across tiers and settles failed once all healthy tiers are exhausted', async () => {
  const pending = []
  const h = makeRunnerHarness({
    pool: [
      { provider: 'p1', model: 'bad-policy', weight: 1 },
      { provider: 'p2', model: 'also-rejected', weight: 1 },
    ],
    tasks: [{ id: 'build-verify', subject: 'Verify build', description: 'Check build.', mode: 'readonly' }],
    onDispatch: spec => {
      const def = deferredActivation(spec.name, spec.childId)
      pending.push({ spec, ...def })
      return def.activation
    },
  })

  await h.runner.dispatchTasks(h.agent, {})
  const job1 = [...h.plan.jobs][0]
  // First tier rejects with model-selection-policy error.
  pending[0].reject(new Error('Child route p1/bad-policy rejected by subagent/model-selection-policy'))
  await job1.settled

  assert.ok(h.plan.poolDegraded['p1/bad-policy'])
  assert.equal(h.wakes.length, 0)
  assert.equal(h.dispatches.length, 2)
  assert.equal(h.dispatches[1].route.model, 'also-rejected')

  // Second (last) tier also fails with route/policy diagnostic.
  const job2 = [...h.plan.jobs][0]
  pending[1].resolve({ stopReason: 'error', output: [], diagnostic: 'model p2/also-rejected is not allowed for this Session' })
  await job2.settled

  assert.ok(h.plan.poolDegraded['p2/also-rejected'])
  // Bounded: never retries a 3rd time.
  assert.equal(h.dispatches.length, 2)
  assert.equal(h.plan.jobs.size, 0)
  assert.equal(h.plan.tasks[0].status, 'failed')
  assert.equal(h.wakes.length, 1)
  assert.equal(h.wakes[0].event.stopReason, 'error')
  assert.match(h.wakes[0].event.summary, /not allowed/i)
})

test('post-activation non-route error does not degrade tier or retry, and worktree failover preserves lock ownership until final settlement', async () => {
  // 1. Non-route failure must NOT degrade or failover.
  const pending1 = []
  const h1 = makeRunnerHarness({
    pool: [
      { provider: 'p1', model: 'm1', weight: 1 },
      { provider: 'p2', model: 'm2', weight: 1 },
    ],
    tasks: [{ id: 't-nonroute', subject: 'Run check', description: 'Run check.', mode: 'readonly' }],
    onDispatch: spec => {
      const def = deferredActivation(spec.name, spec.childId)
      pending1.push({ spec, ...def })
      return def.activation
    },
  })
  await h1.runner.dispatchTasks(h1.agent, {})
  const j1 = [...h1.plan.jobs][0]
  pending1[0].resolve({ stopReason: 'error', output: [{ type: 'text', text: 'SyntaxError in src/app.js' }] })
  await j1.settled
  assert.equal(h1.dispatches.length, 1)
  assert.deepEqual(h1.plan.poolDegraded, {})
  assert.equal(h1.wakes.length, 1)
  assert.equal(h1.plan.tasks[0].status, 'failed')

  // 2. Worktree failover transfers lock & lease ownership without releasing mid-retry.
  const pending2 = []
  const h2 = makeRunnerHarness({
    pool: [
      { provider: 'p1', model: 'm1', weight: 1 },
      { provider: 'p2', model: 'm2', weight: 1 },
    ],
    tasks: [{ id: 'wt-task', subject: 'Edit code', description: 'Edit file.', mode: 'worktree' }],
    onDispatch: spec => {
      const def = deferredActivation(spec.name, spec.childId)
      pending2.push({ spec, ...def })
      return def.activation
    },
  })
  await h2.runner.dispatchTasks(h2.agent, {})
  const acquiredRunId = h2.lockEvents[0].runId
  const wtJob1 = [...h2.plan.jobs][0]
  pending2[0].resolve({ stopReason: 'error', output: [] })
  await wtJob1.settled

  // Still holding the lock and lease on the retry job!
  assert.equal(h2.lockEvents.filter(e => e.op === 'release').length, 0)
  const wtJob2 = [...h2.plan.jobs][0]
  assert.equal(h2.leases.get(wtJob2.leaseKey), wtJob2)

  pending2[1].resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Committed cleanly.' }] })
  await wtJob2.settled

  const releases = h2.lockEvents.filter(e => e.op === 'release')
  assert.equal(releases.length, 1)
  assert.equal(releases[0].runId, acquiredRunId)
  assert.equal(h2.leases.size, 0)
  assert.equal(h2.wakes.length, 1)
  assert.equal(h2.wakes[0].event.mode, 'worktree')
})
