import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(rootDir, rel), 'utf8')

function makeHarness({ dispatch, config = {}, planCritic } = {}) {
  const lead = { session: { id: 'root-hard' } }
  const agent = lead
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: id => (id === agent.session.id ? agent : undefined) }
      if (name === 'subagents') return { rootOf: t => (t === agent ? agent : undefined), interrupt: () => {} }
      if (name === 'workingDirectory') return { get: () => '/repo' }
      if (name === 'llm') return { resolveCallConfig: async r => ({ ...r }) }
      if (name === 'sessionProjections') return { stateOf: () => [] }
      if (name === 'agentTeams') return { isEnabled: () => true, setEnabled: async () => {} }
      return undefined
    },
    logger: { warn: () => {} },
  }
  const control = { __ctx: ctx, __agent: agent }
  return { ctx, agent, control }
}

// ---------------------------------------------------------------------------
// P0-1: curator.js research error path must never ReferenceError (CRITIC_*)
// ---------------------------------------------------------------------------
test('P0-1: curator defines self-contained transient constants; research error path retries without ReferenceError', async () => {
  const src = read('curator.js')
  for (const name of ['CRITIC_TRANSIENT_HTTP_STATUSES', 'CRITIC_TRANSIENT_CODES', 'CRITIC_NON_TRANSIENT_CODES', 'CRITIC_NON_TRANSIENT_RE', 'CRITIC_TRANSIENT_TEXT_RE']) {
    assert.ok(new RegExp(`const ${name} =`).test(src), `curator.js must define ${name} locally`)
  }
  assert.ok(!/from\s+['"]\.\/plan-critic\.js['"]/.test(src), 'curator.js must never import plan-critic.js (Option B)')
  assert.ok(!/from\s+['"]\.\/plan-advisor\.js['"]/.test(src), 'curator.js must never import plan-advisor.js (Option B)')
  assert.ok(!/from\s+['"]\.\/host-adapter\.js['"]/.test(src), 'curator.js must never import host-adapter.js (Option B)')

  const { runPlanningResearch } = await import('../curator.js')
  let dispatchCalls = 0
  const agent = { session: { id: 'root-p0' }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const plan = {
    phase: 'planning', approved: false, paused: false, objective: 'research test',
    planningStats: { planningStartedAtMs: Date.now() },
    generation: 0, jobs: new Set(), tasks: [],
  }
  const svc = {
    ctx: {
      get(name) {
        if (name === 'subagents') return { interrupt: () => {} }
        if (name === 'agents') return { get: () => agent }
        if (name === 'llm') return { resolveCallConfig: async route => ({ ...route }) }
        if (name === 'agentTeams') return { isEnabled: () => true, setEnabled: async () => {} }
        return undefined
      },
      logger: { warn: () => {} },
    },
    config: { planningResearchTimeoutMs: 60_000, transientMaxRetries: 1, maxResearchAgents: 1 },
    now: () => Date.now(),
    rootIsLive: () => true,
    cwdOf: () => tmpdir(),
    getPlan: () => plan,
    safeConfigSnapshot: () => ({ planningResearchTimeoutMs: 60_000, planningDepth: 'deep', maxResearchAgents: 1, toolIsolation: 'strict', disposeGraceMs: 5_000, transientMaxRetries: 1, autoEnableTeams: true }),
    effectiveConfigFor: () => ({ planningResearchTimeoutMs: 60_000 }),
    isFsInspectActiveFor: () => false,
    usable: () => true,
    ensureTeamsEnabled: async () => {},
    requireGuardForReadonly: () => {},
    trackMissionChild: () => {},
    untrackMissionChild: () => {},
    registerPendingChildIsolation: () => {},
    clearPendingChildIsolation: () => {},
    disposeChildIsolation: () => {},
    planningResearchTimeoutMs: 60_000,
    getTrackedChildError: () => null,
    transientRetryOptions: undefined,
    recordPlanningResearch: () => 'research.md',
    dispatch: async (_ctx, _inv, spec) => {
      dispatchCalls++
      const err = new Error('Service Unavailable 503')
      err.status = 503
      throw err
    },
  }
  // Transient 503 on every attempt: bounded retry then per-agent error entry,
  // and crucially NO ReferenceError escaping runPlanningResearch.
  const res = await runPlanningResearch(svc, agent, { agents: [{ role: 'codebase_scout', focus: 'test focus' }] }, new AbortController().signal)
  assert.ok(res && typeof res === 'object', 'research must return a structured result, not throw')
  assert.ok(dispatchCalls >= 1, 'dispatch must have been attempted')
})

// ---------------------------------------------------------------------------
// P1-1: flashCopy must be initialized before pre-approval banner handlers run
// ---------------------------------------------------------------------------
test('P1-1: flashCopy declared before renderPlanningDiagnostics; banner handlers are TDZ-safe', () => {
  const src = read('client-src/55-plan-and-agents.js')
  const flashIdx = src.indexOf('const flashCopy =')
  const diagIdx = src.indexOf('const renderPlanningDiagnostics =')
  const earlyIdx = src.indexOf("if (!mission?.approved && !(Number(mission?.planVersion ?? 0) > 0))")
  assert.ok(flashIdx > 0 && diagIdx > 0 && earlyIdx > 0, 'all three sites must exist')
  assert.ok(flashIdx < diagIdx, 'flashCopy must be declared BEFORE renderPlanningDiagnostics (no TDZ on pre-approval banner clicks)')
  assert.ok(diagIdx < earlyIdx, 'diagnostics renderer must be defined before the pre-approval early return')
  // Exactly one flashCopy declaration (hoisted, not duplicated).
  assert.equal(src.split('const flashCopy =').length - 1, 1)
})

// ---------------------------------------------------------------------------
// P1-2: rotated childId isolation adoption via onAttemptChildId
// ---------------------------------------------------------------------------
test('P1-2: dispatchRole notifies onAttemptChildId before every attempt incl. rotation', async () => {
  const src = read('dispatch.js')
  assert.match(src, /onAttemptChildId/, 'dispatchRole must accept onAttemptChildId')
  assert.match(src, /notifyAttemptChildId\(null\)/, 'initial attempt must notify before start')
  assert.match(src, /notifyAttemptChildId\(prevChildId\)/, 'rotation must notify with prev id before next start')

  const ctrlSrc = read('controller.js')
  assert.match(ctrlSrc, /onAttemptChildId: \(newChildId, prevChildId\)/,
    'dispatchWithBudget must wrap onAttemptChildId to rebind pending isolation')
  assert.match(ctrlSrc, /pendingChildIsolations\.set\(newChildId, profile\)/,
    'pending isolation profile must be rebound under the rotated id pre-start')
  assert.match(ctrlSrc, /entry\.childId === prevChildId/,
    'tracked child entries must follow the rotated id')
})

test('P1-2: dispatchRole rotation delivers rotated id to callback before agent creation', async () => {
  const { dispatchRole } = await import('../dispatch.js')
  const parent = { session: { id: 'root-rot' }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const rotCwd = mkdtempSync(join(tmpdir(), 'mp-rot-'))
  const seen = []
  let attempts = 0
  const ctx = {
    get(name) {
      if (name === 'subagents') return {
        getProvider: () => ({ capabilities: { agentOptions: true, depthLimit: true } }),
        rootOf: () => parent,
        startActivation: async spec => {
          attempts++
          seen.push(spec.childId ?? null)
          if (attempts === 1) {
            const err = new Error('DUPLICATE_CHILD')
            err.code = 'DUPLICATE_CHILD'
            throw err
          }
          return { childId: spec.childId, name: spec.name, dispose: async () => {}, result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }) }
        },
      }
      if (name === 'agents') return { get: () => parent }
      if (name === 'workingDirectory') return { get: () => rotCwd }
      if (name === 'agentTeams') return { isEnabled: () => true }
      if (name === 'llm') return { resolveCallConfig: async route => ({ ...route }) }
      return undefined
    },
  }
  const notified = []
  const activation = await dispatchRole(ctx, { agent: parent }, {
    role: 'worker', mode: 'readonly',
    route: { provider: 'p', model: 'm' },
    prompt: 'do work', name: 'rot-worker', label: 'rot', cwd: rotCwd,
    delivery: 'caller', childId: 'original-child-id',
    onAttemptChildId: (newId, prevId) => notified.push([newId, prevId]),
  })
  assert.equal(attempts, 2, 'duplicate-child must retry once on a rotated id')
  assert.equal(notified[0][0], 'original-child-id', 'initial attempt notifies the caller-registered id')
  assert.ok(notified[1][0] && notified[1][0] !== 'original-child-id', 'rotation must notify the NEW id')
  assert.equal(notified[1][1], 'original-child-id', 'rotation notification must carry prev id')
  assert.equal(seen[1], notified[1][0], 'second startActivation must use the notified rotated id')
  assert.equal(activation.missionChildId, notified[1][0])
  rmSync(rotCwd, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// P1-3: stopJob stopping-unconfirmed retains budget slot
// ---------------------------------------------------------------------------
test('P1-3: stopJob routes through disposeChildBounded and releases slot only on confirmed disposal', () => {
  const src = read('controller.js')
  assert.match(src, /disposeChildBounded\(activation/, 'stopJob must route bounded disposal through host-adapter disposeChildBounded')
  const disposeIdx = src.indexOf('disposeChildBounded(activation')
  const after = src.slice(disposeIdx, disposeIdx + 1600)
  assert.ok(after.indexOf('stopping-unconfirmed') < after.indexOf('releaseActivationBudgetTokenNow'),
    'stopping-unconfirmed branch must be checked BEFORE releasing the budget slot')
  assert.match(after, /releaseActivationBudgetToken\(job\.runId, \{ stopping: true \}\)/,
    'unconfirmed disposal must markStopping (retain slot)')
})

// ---------------------------------------------------------------------------
// P1-4 / P1-5: strict candidatePlanHash matching on attach + reuse
// ---------------------------------------------------------------------------
test('P1-4: on-demand critic attach guarded by candidatePlanHash equality', () => {
  const src = read('commands.js')
  assert.match(src, /plan\.pendingReview\.candidatePlanHash === hash/,
    'commands.js must only attach advisoryCritic when pendingReview hash still matches the run hash')
})

test('P1-5: advisory reuse guarded by embedded advisoryCritic.planHash equality (both sites)', () => {
  const src = read('plan-review.js')
  const hits = src.split('advisoryCritic.planHash === candidatePlanHash').length - 1
  assert.ok(hits >= 2, `plan-review.js must guard both reuse sites with planHash equality (found ${hits})`)
})

// ---------------------------------------------------------------------------
// P1-6: watchdog isCurrentPlan bound (port + fallback)
// ---------------------------------------------------------------------------
test('P1-6: watchdog binds isCurrentPlan via port with identity fallback; unconfirmed abort continuation is safe', async () => {
  const portsSrc = read('ports.js')
  assert.ok(portsSrc.slice(portsSrc.indexOf('WATCHDOG_PORT_KEYS')).includes("'isCurrentPlan'"),
    'WATCHDOG_PORT_KEYS must declare isCurrentPlan')
  const wdSrc = read('watchdog.js')
  assert.match(wdSrc, /const isCurrentPlan =/, 'watchdog.js must bind isCurrentPlan (no free variable)')
  const ctrlSrc = read('controller.js')
  assert.match(ctrlSrc, /isCurrentPlan: \(\.\.\.a\) => isCurrentPlan\(\.\.\.a\)/,
    'live watchdog wiring must pass isCurrentPlan')

  // Runtime: unconfirmed stall-abort must reach syncGoalBlock + onTimeout + wake.
  const { createWatchdog } = await import('../watchdog.js')
  const calls = { goalBlock: 0, onTimeout: 0, wake: 0, budget: 0 }
  const missionChildren = new Map()
  const entry = {
    runId: 'run-s', childId: 'child-s', sessionId: 'root-1', role: 'validator',
    validatorKind: 'scrutiny', name: 'val-s', taskId: null, state: 'running',
    startedAt: 1_000, lastActivityAt: 1_000, lastStreamAt: null, lastAgentErrorAt: null,
    currentTool: null, toolCallsCount: 0, recentTools: [], stallState: 'healthy',
    stallReason: null, stalledAt: null, stallSteered: false, stallAborting: false,
    repeatErrorStreak: 0,
  }
  missionChildren.set('run-s', entry)
  const rootAgent = { session: { id: 'root-1' } }
  const job = {
    runId: 'run-s', childId: 'child-s', name: 'val-s', role: 'validator', validatorKind: 'scrutiny',
    state: 'running', finished: false, terminalSettled: false, stopping: null, timedOut: false,
    onTimeout: () => { calls.onTimeout++ },
  }
  const plan = {
    phase: 'validating', paused: false, inFlightReview: false, grantPromptInFlight: false,
    jobs: new Set([job]), maxValidationRounds: 3, roundsUsed: 3, attemptsRun: 3,
    validationBudget: {}, validationCycle: 0, tasks: [], milestones: [], validationContract: [],
  }
  let nowMs = 1_000
  const wd = createWatchdog({
    maps: {
      missionChildren, recentChildErrorsByChildId: new Map(), liveChildAgentsById: new Map(),
      childWrapUpNotices: new Map(), activeInStepRetriesBySession: new Map(),
      plans: new Map([[rootAgent, plan]]), recentGuardDenialsBySession: new Map(),
    },
    ports: {
      isClosed: () => false, now: () => nowMs,
      ctx: { get: () => undefined, logger: { warn: () => {} } },
      disposeCtrl: new AbortController(), transientRetryOptions: undefined,
      currentWatchdogCfg: () => ({
        intervalMs: 0, warnIdleMs: 90_000, thresholdIdleMs: 180_000,
        warnShellMs: 180_000, thresholdShellMs: 360_000, warnToolMs: 60_000,
        thresholdToolMs: 120_000, repeatErrorStreakThreshold: 5,
      }),
      resolveStallAutoAbortMs: () => 60_000,
      watchdogIntervalMs: 0,
      safeConfigSnapshot: () => ({ disposeGraceMs: 5_000 }),
      claimTerminalSettlement: j => { if (j.terminalSettled) return false; j.terminalSettled = true; return true },
      stopJob: async () => ({ outcome: 'stopping-unconfirmed' }),
      finish: () => { job.finished = true },
      enqueueLeadWake: () => { calls.wake++ },
      recordRecentJob: () => {},
      onBudgetExhausted: () => { calls.budget++ },
      syncGoalBlock: () => { calls.goalBlock++ },
      syncTeamTaskOnFinish: async () => {},
      artifactsFor: () => null,
      syncMissionArtifacts: () => {},
      findPlanForTrackedChild: () => plan,
      findLiveJobByChildId: () => ({ plan, job }),
      isCurrentPlan: (agent, p) => p === plan,
      defaultMaxValidationRounds: 3,
      globalConfigSnapshot: () => ({}),
    },
  })
  nowMs = 1_000 + 200_000
  wd.runStallWatchdogTick()
  assert.ok(job.stallAbortSettled, 'opt-in stall abort must attach settlement')
  await job.stallAbortSettled
  assert.equal(calls.goalBlock, 1, 'unconfirmed abort must syncGoalBlock (isCurrentPlan must not throw)')
  assert.equal(calls.onTimeout, 1, 'validator onTimeout must fire on unconfirmed abort')
  assert.equal(calls.wake, 0, 'validator-with-onTimeout path does not double-wake (onTimeout owns settlement)')
})

// ---------------------------------------------------------------------------
// P2 spot regression checks (source-level, cheap and durable)
// ---------------------------------------------------------------------------
test('P2: schema.js uses anchored dsh-scope; index parse pass-2 uses cleaned copy; agent/created contained', () => {
  assert.match(read('schema.js'), /importHostAnchoredModule\('@deepseek-ai\/dsh-scope'\)/)
  const idx = read('index.js')
  assert.ok(idx.includes('view.planningStats)) ? view.planningStats : value.planningStats'),
    'index.js pass 2 must start from pass-1 cleaned planningStats')
  assert.match(idx, /lỗi xử lý agent\/created/, 'agent/created listener must contain errors')
})

test('P2: dispose awaits bounded stops before lifting isolation; dry_run resets state without burning nudges', () => {
  const lc = read('session-lifecycle.js')
  assert.match(lc, /liftIsolationAndClear/, 'dispose must lift isolation only after bounded stops settle')
  assert.ok(lc.indexOf('liftIsolationAndClear') > lc.indexOf('cleanupDone'), 'lift must be sequenced after cleanupDone')
  const pr = read('plan-review.js')
  assert.match(pr, /Valid dry-run; no card opened/, 'valid dry-run must reset validating -> drafting')
  assert.match(pr, /if \(!dryRun\) \{\s*\n\s*stats\.qualityRetries/, 'dry-run must not burn qualityRetries/nudge flags')
})

test('P2: orchestrator never reuses aborted controller; stale diagnostics cleared on stall reset', () => {
  const o = read('planning-orchestrator.js')
  assert.match(o, /!previous\.controller\.signal\?\.aborted/, 'trackAdvisoryCritic must check controller.signal')
  assert.ok((o.match(/plan\.planningDiagnostics = null/g) ?? []).length >= 2,
    'stall resets must clear planningDiagnostics (activity + research paths)')
  assert.ok(!o.includes("from './plan-critic.js'"), 'unused plan-critic import must be gone')
})
