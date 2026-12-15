// Regression: `tools/change` self-trigger loop (100% CPU on dsh-web).
//
// Host `tools.restrict()` emits `tools/change` on EVERY restrict/dispose.
// Mission-pilot subscribes to `tools/change` and re-applies Lead isolation,
// whose dispose+restrict emits `tools/change` again — an unbounded loop
// that pinned the main thread at 100% and inflated every request to ~1s.
//
// Two independent breaks:
//  1. `applyLeadIsolation` skips dispose+restrict when the signature
//     (role + sorted allowTools + mode) is unchanged; intentional mutations
//     (grant/approve/resume/begin) pass `{ force: true }`.
//  2. `subscribeToolsChange` coalesces events arriving during an in-flight
//     refresh into exactly ONE trailing run instead of a fresh debounced
//     run per event.
import test from 'node:test'
import assert from 'node:assert/strict'
import { subscribeToolsChange } from '../host-adapter.js'
import { createSessionLifecycle } from '../session-lifecycle.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// subscribeToolsChange coalescing
// ---------------------------------------------------------------------------

test('subscribeToolsChange: events during an in-flight refresh coalesce into one trailing run', async () => {
  const listeners = new Set()
  const ctx = {
    on(event, fn) {
      assert.equal(event, 'tools/change')
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const emit = () => { for (const fn of [...listeners]) fn() }

  let runs = 0
  let releaseFirst
  const unsubscribe = subscribeToolsChange(ctx, () => {
    runs++
    if (runs === 1) return new Promise(resolve => { releaseFirst = resolve })
    return undefined
  }, { debounceMs: 5, logger: null })

  emit()
  await wait(30)
  assert.equal(runs, 1, 'first debounced run started')

  // A burst of events while run #1 is still in flight (this is what the
  // refresh's own restrict() calls produce).
  emit(); emit(); emit()
  await wait(30)
  assert.equal(runs, 1, 'no overlapping run while in flight')

  releaseFirst()
  await wait(30)
  assert.equal(runs, 2, 'exactly one trailing run after the burst settles')

  // After settling, normal debounced delivery still works.
  emit()
  await wait(30)
  assert.equal(runs, 3, 'idle subscription still delivers')

  unsubscribe()
  emit()
  await wait(30)
  assert.equal(runs, 3, 'unsubscribed listener receives nothing')
})

test('subscribeToolsChange: composed with a no-op second run, self-emission quiesces', async () => {
  // Mirrors the real composition: the refresh callback emits
  // `tools/change` only when it actually mutates tools (restrict), and is a
  // no-op when the signature guard skips re-applying. Coalescing alone
  // bounds the rate; the no-op run is what stops the loop.
  const listeners = new Set()
  const ctx = {
    on(event, fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const emit = () => { for (const fn of [...listeners]) fn() }

  let runs = 0
  let mutated = false
  const unsubscribe = subscribeToolsChange(ctx, () => {
    runs++
    if (!mutated) {
      mutated = true
      emit() // restrict() emits tools/change synchronously
    }
    // second (trailing) run: signature unchanged -> no restrict -> no emit
  }, { debounceMs: 5, logger: null })

  emit()
  await wait(120)
  assert.ok(runs >= 1 && runs <= 3, `self-emitting callback quiesces (runs=${runs})`)
  const settled = runs
  await wait(60)
  assert.equal(runs, settled, 'no further runs after quiescence')
  unsubscribe()
})

// ---------------------------------------------------------------------------
// applyLeadIsolation signature guard
// ---------------------------------------------------------------------------

function makeLifecycleHarness() {
  const restrictCalls = []
  const toolsService = {
    view(agent) {
      return { restrictableNames: new Set(agent.__toolNames ?? []) }
    },
    restrict(filter) {
      restrictCalls.push(filter)
      return () => {}
    },
  }
  const ctx = {
    logger: { warn: () => {} },
    get: key => (key === 'tools' ? toolsService : undefined),
    on: () => () => {},
  }
  const agent = {
    ctx,
    session: { id: 'loop-test-session' },
    __toolNames: ['read', 'bash', 'mission_fs_inspect'],
  }
  const lifecycle = createSessionLifecycle({
    ctx,
    config: {},
    now: () => 0,
    stateDir: null,
    rootIsLive: () => true,
    cwdOf: () => '/tmp',
    callbacks: {
      safeConfigSnapshot: () => ({ toolIsolation: 'strict', planningMcpGroups: [] }),
      isFsInspectActiveFor: () => false,
      isGitReadyForAgent: () => true,
      reconcileSurvivingChildren: async () => {},
      stopJob: async () => {},
      forget: async () => {},
    },
  })
  return { lifecycle, agent, restrictCalls, toolsService }
}

test('applyLeadIsolation: identical re-apply is a no-op; force and allowlist changes re-apply', async () => {
  const { lifecycle, agent, restrictCalls } = makeLifecycleHarness()
  const plan = { phase: 'planning', capabilities: {} }

  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  const afterFirst = restrictCalls.length
  assert.ok(afterFirst >= 1, 'first apply restricts tools')

  // The tools/change refresh path re-applies unconditionally on every
  // event — with an unchanged allowlist this must NOT restrict again.
  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  assert.equal(restrictCalls.length, afterFirst, 'unchanged signature skips dispose+restrict')

  // Intentional mutation (grant/approve/resume) forces re-apply.
  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning', { force: true })
  assert.ok(restrictCalls.length > afterFirst, 'force bypasses the signature guard')

  // A real allowlist change (role switch) re-applies without force.
  const afterForce = restrictCalls.length
  await lifecycle.applyLeadIsolation(agent, plan, 'lead_executing')
  assert.ok(restrictCalls.length > afterForce, 'role change re-applies')

  lifecycle.disposeLeadIsolation(agent)
  assert.equal(lifecycle.leadIsolationDisposers.has(agent), false)
})

test('applyLeadIsolation: dispose clears the signature so the next apply restricts again', async () => {
  const { lifecycle, agent, restrictCalls } = makeLifecycleHarness()
  const plan = { phase: 'planning', capabilities: {} }

  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  const afterFirst = restrictCalls.length
  lifecycle.disposeLeadIsolation(agent)
  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  assert.ok(restrictCalls.length > afterFirst, 'apply after dispose restricts again')
})

// ---------------------------------------------------------------------------
// Real host ToolsService quiescence, late tools, races & error resilience
// ---------------------------------------------------------------------------

test('real ToolsService + applyLeadIsolation + subscribeToolsChange quiesces cleanly', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const hostInstall = process.env.DSH_INSTALL_DIR || '/usr/lib/node_modules/@deepseek-ai/dsh'
  const r = createRequire(import.meta.url)
  const hostImport = name => import(pathToFileURL(r.resolve(name, { paths: [hostInstall] })))
  const { Context } = await hostImport('@deepseek-ai/cordis')
  const { createScope } = await hostImport('@deepseek-ai/dsh-scope')
  const { SystemPrompt } = await hostImport('@deepseek-ai/dsh-system-prompt')
  const { ToolsService, defineTool } = await hostImport('@deepseek-ai/dsh-tools')

  const root = new Context()
  await root.plugin(SystemPrompt, {})
  await root.plugin(ToolsService)
  await wait(50)
  assert.ok(root.tools, 'real ToolsService mounted on Context')
  const mkTool = name => defineTool({
    name,
    description: `tool ${name}`,
    parameters: { arg: { type: 'string' } },
    output: { schema: { type: 'string' }, render: () => 'ok' },
    execute: async () => 'ok',
  })
  const dTools = [
    root.tools.register(mkTool('read')),
    root.tools.register(mkTool('bash')),
    root.tools.register(mkTool('write')),
  ]

  let restrictCount = 0
  const origProtoRestrict = ToolsService.prototype.restrict
  ToolsService.prototype.restrict = function (...args) {
    restrictCount++
    return origProtoRestrict.apply(this, args)
  }

  const agent = { session: { id: 'real-tools-quiescence' } }
  const agentScope = createScope(root, agent)
  agent.ctx = agentScope.ctx
  const plan = { phase: 'planning', capabilities: {} }
  const lifecycle = createSessionLifecycle({
    ctx: root,
    config: {},
    now: () => 0,
    stateDir: null,
    rootIsLive: () => true,
    cwdOf: () => '/tmp',
    callbacks: {
      safeConfigSnapshot: () => ({ toolIsolation: 'strict', planningMcpGroups: [] }),
      isFsInspectActiveFor: () => false,
      isGitReadyForAgent: () => true,
      reconcileSurvivingChildren: async () => {},
      stopJob: async () => {},
      forget: async () => {},
    },
  })
  lifecycle.plans.set(agent, plan)

  let refreshCount = 0
  const unsub = subscribeToolsChange(root, () => {
    refreshCount++
    return lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  }, { debounceMs: 10, logger: null })

  try {
    await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
    assert.equal(lifecycle.leadIsolationDisposers.get(agent)?.restrictApplied, true, 'real scoped tools.restrict() succeeds')
    assert.equal(restrictCount, 1, 'initial isolation restricts once')
    await wait(80)
    assert.equal(restrictCount, 1, 'trailing tools/change run does NOT re-restrict when unchanged')
    const settledRefreshes = refreshCount
    assert.ok(settledRefreshes <= 2, `bounded refreshes after initial restrict (${settledRefreshes})`)

    // Registering a tool excluded from lead_planning (`edit`) must NOT re-restrict.
    dTools.push(root.tools.register(mkTool('edit')))
    await wait(80)
    assert.equal(restrictCount, 1, 'non-admitted tool causes zero extra restrict calls')

    // Registering an admitted static-group tool (`web_search`) MUST re-restrict cleanly.
    dTools.push(root.tools.register(mkTool('web_search')))
    await wait(80)
    assert.equal(restrictCount, 2, 'newly mounted static-group tool triggers exactly one re-restrict')
    assert.equal(root.tools.view(agent).visible.has('web_search'), true, 'web_search becomes visible to Lead')
    assert.equal(root.tools.view(agent).visible.has('write'), false, 'write remains hidden in lead_planning')

    await wait(60)
    assert.equal(restrictCount, 2, 'stays quiescent after update')
  } finally {
    ToolsService.prototype.restrict = origProtoRestrict
    unsub()
    lifecycle.disposeLeadIsolation(agent)
    for (const d of dTools) {
      try { d() } catch { /* ignore */ }
    }
    try { agentScope.dispose?.() } catch { /* ignore */ }
    await root.fiber?.dispose?.()
  }
})

test('applyLeadIsolation: late-mounting static-group tool (web_search) triggers re-restrict without force', async () => {
  const { lifecycle, agent, restrictCalls } = makeLifecycleHarness()
  agent.__toolNames = ['read', 'bash']
  const plan = { phase: 'planning', capabilities: {} }

  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  assert.equal(restrictCalls.length, 1)
  assert.equal(restrictCalls[0].allow.includes('web_search'), false)

  agent.__toolNames.push('web_search')
  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  assert.equal(restrictCalls.length, 2, 'effectiveAllowTools change detects late static-group tool')
  assert.equal(restrictCalls[1].allow.includes('web_search'), true)
})

test('applyLeadIsolation: concurrent apply/dispose race leaks zero disposers and preserves final state', async () => {
  const activeDisposers = new Set()
  let createdCount = 0
  let disposedCount = 0
  const appliedAllows = []
  const toolsService = {
    view: a => ({ restrictableNames: new Set(a.__toolNames ?? []) }),
    restrict(filter) {
      createdCount++
      const token = { id: createdCount, allow: filter.allow }
      appliedAllows.push(filter.allow)
      activeDisposers.add(token)
      return () => {
        if (activeDisposers.delete(token)) disposedCount++
      }
    },
  }
  const ctx = {
    logger: { warn: () => {} },
    get: key => (key === 'tools' ? toolsService : undefined),
    on: () => () => {},
  }
  const agent = {
    ctx,
    session: { id: 'race-session' },
    __toolNames: ['read', 'write', 'bash', 'mission_dispatch'],
  }
  const lifecycle = createSessionLifecycle({
    ctx,
    config: {},
    now: () => 0,
    stateDir: null,
    rootIsLive: () => true,
    cwdOf: () => '/tmp',
    callbacks: {
      safeConfigSnapshot: () => ({ toolIsolation: 'strict', planningMcpGroups: [] }),
      isFsInspectActiveFor: () => false,
      isGitReadyForAgent: () => true,
      reconcileSurvivingChildren: async () => {},
      stopJob: async () => {},
      forget: async () => {},
    },
  })
  const plan = { phase: 'planning', approved: false, capabilities: {} }

  // Race lead_planning against lead_executing { force: true }: execution wins cleanly.
  const p1 = lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  plan.phase = 'executing'
  plan.approved = true
  const p2 = lifecycle.applyLeadIsolation(agent, plan, 'lead_executing', { force: true })
  await Promise.all([p1, p2])

  assert.equal(activeDisposers.size, 1, 'exactly one active disposer remains after concurrent applies')
  const [remaining] = [...activeDisposers]
  assert.equal(remaining.allow.includes('write'), true, 'lead_executing won over earlier lead_planning')
  assert.equal(disposedCount, createdCount - 1, 'all superseded disposers were disposed')

  // Race an in-flight apply against disposeLeadIsolation: final state stays disposed.
  const p3 = lifecycle.applyLeadIsolation(agent, plan, 'lead_planning', { force: true })
  lifecycle.disposeLeadIsolation(agent)
  await p3
  assert.equal(activeDisposers.size, 0, 'dispose during/before serialized apply leaves zero active disposers')
  assert.equal(disposedCount, createdCount, 'all disposers cleaned up cleanly')
  assert.equal(lifecycle.leadIsolationDisposers.has(agent), false)
})

test('applyLeadIsolation: failed tools.restrict() skips signature cache so next refresh retries', async () => {
  let shouldThrow = true
  let restrictAttempts = 0
  const toolsService = {
    view: a => ({ restrictableNames: new Set(a.__toolNames ?? []) }),
    restrict() {
      restrictAttempts++
      if (shouldThrow) throw new Error('transient restrict failure')
      return () => {}
    },
  }
  const ctx = {
    logger: { warn: () => {} },
    get: key => (key === 'tools' ? toolsService : undefined),
    on: () => () => {},
  }
  const agent = { ctx, session: { id: 'retry-sig-session' }, __toolNames: ['read'] }
  const lifecycle = createSessionLifecycle({
    ctx,
    config: {},
    now: () => 0,
    stateDir: null,
    rootIsLive: () => true,
    cwdOf: () => '/tmp',
    callbacks: {
      safeConfigSnapshot: () => ({ toolIsolation: 'strict', planningMcpGroups: [] }),
      isFsInspectActiveFor: () => false,
      isGitReadyForAgent: () => true,
      reconcileSurvivingChildren: async () => {},
      stopJob: async () => {},
      forget: async () => {},
    },
  })
  const plan = { phase: 'planning', capabilities: {} }

  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  assert.equal(restrictAttempts, 1)
  assert.equal(lifecycle.leadIsolationDisposers.get(agent)?.restrictApplied, false)

  // Signature was NOT cached when restrictApplied === false, so next non-forced apply retries!
  shouldThrow = false
  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  assert.equal(restrictAttempts, 2, 'non-forced refresh retries after failed restrict')
  assert.equal(lifecycle.leadIsolationDisposers.get(agent)?.restrictApplied, true)

  // Subsequent identical call hits the cache cleanly.
  await lifecycle.applyLeadIsolation(agent, plan, 'lead_planning')
  assert.equal(restrictAttempts, 2, 'succeeding restrict caches signature and skips redundant call')
})

test('subscribeToolsChange: survives sync throw, async rejection, unsubscribe while inFlight, and inFlightTimeoutMs hang', async () => {
  const makeBus = () => {
    const listeners = new Set()
    return {
      ctx: {
        on(event, fn) {
          assert.equal(event, 'tools/change')
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      emit() { for (const fn of [...listeners]) fn() },
    }
  }

  // 1. Sync throw does not wedge future runs
  {
    const bus = makeBus()
    let runs = 0
    const unsub = subscribeToolsChange(bus.ctx, () => {
      runs++
      if (runs === 1) throw new Error('sync boom')
    }, { debounceMs: 5, logger: { warn: () => {} } })
    bus.emit()
    await wait(30)
    bus.emit()
    await wait(30)
    assert.equal(runs, 2, 'sync throw recovers cleanly')
    unsub()
  }

  // 2. Async rejection does not wedge future runs
  {
    const bus = makeBus()
    let runs = 0
    const unsub = subscribeToolsChange(bus.ctx, async () => {
      runs++
      if (runs === 1) throw new Error('async boom')
    }, { debounceMs: 5, logger: { warn: () => {} } })
    bus.emit()
    await wait(30)
    bus.emit()
    await wait(30)
    assert.equal(runs, 2, 'async rejection recovers cleanly')
    unsub()
  }

  // 3. Unsubscribe while inFlight drops pending trailing run
  {
    const bus = makeBus()
    let runs = 0
    let releaseFirst
    const unsub = subscribeToolsChange(bus.ctx, () => {
      runs++
      if (runs === 1) return new Promise(resolve => { releaseFirst = resolve })
    }, { debounceMs: 5, logger: null })
    bus.emit()
    await wait(25)
    assert.equal(runs, 1)
    bus.emit() // sets trailing = true
    unsub()
    releaseFirst()
    await wait(30)
    assert.equal(runs, 1, 'trailing run cancelled when unsubscribed while inFlight')
  }

  // 4. Hung async callback recovers via inFlightTimeoutMs
  {
    const bus = makeBus()
    let runs = 0
    const warnings = []
    const unsub = subscribeToolsChange(bus.ctx, () => {
      runs++
      if (runs === 1) return new Promise(() => {}) // never resolves
      return Promise.resolve()
    }, { debounceMs: 5, inFlightTimeoutMs: 30, logger: { warn: msg => warnings.push(msg) } })
    bus.emit()
    await wait(20)
    assert.equal(runs, 1)
    bus.emit() // queued as trailing while hung run #1 is inFlight
    await wait(80)
    assert.equal(runs, 2, 'hung inFlight settles after inFlightTimeoutMs and executes trailing run')
    assert.ok(warnings.some(w => w.includes('30ms')), 'timeout emits warning')
    unsub()
  }
})
