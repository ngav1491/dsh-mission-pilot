import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { createController } = await import('../controller.js')
const {
  MAX_EVENT_LABEL_CHARS,
  MAX_RECENT_EVENTS,
  MISSION_EVENT_KINDS,
  createSessionLifecycle,
  normalizeMissionEvent,
} = await import('../session-lifecycle.js')
const { createWatchdog } = await import('../watchdog.js')
const { APPROVE_LABEL, REVIEW_QUESTION_ID } = await import('../plan-review.js')
const { serializePlan } = await import('../state.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }
const validatorRoute = { provider: 'p', model: 'validator-1' }

function makeGitRepo(prefix = 'mission-telemetry-') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
  writeFileSync(join(repoDir, 'src', 'b.js'), 'export const b = 2\n', 'utf8')
  const git = (cwd, ...args) => execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    encoding: 'utf8',
  })
  git(repoDir, 'init', '-q')
  git(repoDir, 'add', '.')
  git(repoDir, 'commit', '-qm', 'init')
  return { base, repoDir, stateDir, git }
}

function makeMockChildAgent(childId, name) {
  const listeners = new Map()
  const steers = []
  const cancels = []
  const childAgent = {
    id: childId,
    name,
    session: { id: childId, header: { id: childId } },
    ctx: {
      on(event, fn) {
        let set = listeners.get(event)
        if (!set) {
          set = new Set()
          listeners.set(event, set)
        }
        set.add(fn)
        return () => set.delete(fn)
      },
      systemPrompt: {
        context() { return () => {} },
      },
    },
    steer(msg) { steers.push(msg) },
    cancel(reason) { cancels.push(reason) },
  }
  return { childAgent, steers, cancels }
}

function createTelemetryHarness({
  repoDir,
  stateDir,
  config = {},
  initialNow = 1_700_000_000_000,
  planAdvisor = undefined,
} = {}) {
  let currentNow = initialNow
  const advanceNow = ms => { currentNow += ms; return currentNow }
  const followups = []
  const pluginRecords = []
  const pendingActivations = new Map()
  const childMocks = new Map()
  const dispatchedSpecs = []

  const leadAgent = {
    id: 'sess-telemetry-1',
    session: {
      id: 'sess-telemetry-1',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: leadRoute }),
      appendPluginRecord(rec) { pluginRecords.push(rec) },
    },
    model: { current: () => leadRoute, select: () => {} },
    followup: msg => followups.push(msg),
    options: leadRoute,
  }

  const services = {
    agents: {
      get: id => {
        if (id === leadAgent.session.id) return leadAgent
        return childMocks.get(id)?.childAgent
      },
    },
    subagents: {
      rootOf: a => (a === leadAgent ? leadAgent : undefined),
      interrupt: () => {},
    },
    workingDirectory: { get: () => repoDir },
    llm: {
      resolveCallConfig: async route => ({ ...route }),
      listModels: async () => [],
    },
    agentTeams: {
      isEnabled: () => true,
      setEnabled: async () => {},
      listTasks: () => [],
      createTask: async (_a, req) => ({ id: `team-${req.subject}`, revision: 1, ...req }),
      updateTask: async () => {},
      getTask: () => ({ revision: 1 }),
    },
    userQuestions: {
      ask: async () => ({ answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }),
    },
  }

  const ctx = {
    get: key => services[key],
    logger: { warn() {} },
    on: () => () => {},
  }

  let control
  control = createController(ctx, {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    maxWorkers: 2,
    maxPlanCriticRounds: 0,
    ...config,
  }, {
    stateDir,
    wakeBatchMs: 0,
    stallWatchdogIntervalMs: 0,
    now: () => currentNow,
    planAdvisor,
    dispatch: async (_ctx, _inv, spec) => {
      dispatchedSpecs.push(spec)
      const mock = makeMockChildAgent(spec.childId, spec.name)
      childMocks.set(spec.childId, mock)
      await control.onAgentCreated({ agent: mock.childAgent })
      let resolveResult
      let rejectResult
      const result = new Promise((resolve, reject) => {
        resolveResult = resolve
        rejectResult = reject
      })
      const activation = {
        childId: spec.childId,
        name: spec.name,
        result,
        dispose: async () => {},
      }
      pendingActivations.set(spec.childId, {
        spec,
        mock,
        activation,
        resolveResult,
        rejectResult,
      })
      return activation
    },
  })
  control.markGuardInstalled()
  return {
    control,
    leadAgent,
    followups,
    pluginRecords,
    pendingActivations,
    childMocks,
    dispatchedSpecs,
    advanceNow,
    now: () => currentNow,
  }
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

function makeSimplePlanSpec(tasks, assertions = []) {
  return {
    title: 'Telemetry Test Mission',
    summary: 'Verify RAM-only transition events and activationPool telemetry.',
    risks: [{ risk: 'Merge conflict or scope drift', mitigation: 'Isolate write_scopes and verify via integration check.' }],
    milestones: [{ id: 'M1', title: 'Core', description: 'Core milestone' }],
    assertions: assertions.length > 0 ? assertions : [{
      id: 'A1',
      description: 'Core behavior verified',
      milestone_id: 'M1',
      verifier: 'both',
      required: true,
    }],
    tasks,
  }
}

test('recordMissionEvent enforces FIFO ring-buffer cap (32), label <= 120 chars, valid kinds, and session isolation', async () => {
  let ts = 1_700_000_000_000
  const callbacks = {
    safeConfigSnapshot: () => ({ disposeGraceMs: 5_000, toolIsolation: 'off', maxWorkers: 2 }),
    isFsInspectActiveFor: () => false,
    isGitReadyForAgent: () => true,
    isMissionLead: () => false,
    reconcileSurvivingChildren: async () => {},
    stopJob: async () => ({ outcome: 'stopped' }),
    forget: async () => {},
    stopStallWatchdog: () => {},
    ensureStallWatchdogRunning: () => {},
    resolveChildAgent: () => null,
  }
  const lifecycle = createSessionLifecycle({
    ctx: { logger: { warn() {} }, get: () => undefined },
    config: {},
    now: () => ++ts,
    stateDir: null,
    rootIsLive: () => true,
    cwdOf: () => '/repo',
    callbacks,
  })

  // Validate all 12 allowed kinds + reject invalid kinds / empty sessions.
  assert.equal(MAX_RECENT_EVENTS, 32)
  assert.equal(MAX_EVENT_LABEL_CHARS, 120)
  assert.equal(MISSION_EVENT_KINDS.length, 12)
  assert.equal(lifecycle.recordMissionEvent('', { kind: 'dispatch', label: 'nope' }), null)
  assert.equal(lifecycle.recordMissionEvent('s1', { kind: 'not_a_kind', label: 'nope' }), null)
  assert.equal(normalizeMissionEvent(null), null)

  // Verify label sanitization (newlines collapsed, clipped <= 120 chars) & optional field omission.
  const longMultiline = `${'PROMPT CHUNK '.repeat(20)}\nline2\tline3`
  const first = lifecycle.recordMissionEvent('s1', {
    kind: 'dispatch',
    from: 'lead',
    to: 'worker',
    status: 'running',
    label: longMultiline,
    taskId: 't1',
    milestoneId: 'M1',
    childId: 'c1',
  })
  assert.ok(first)
  assert.ok(first.id.startsWith('ev-'))
  assert.ok(first.label.length <= MAX_EVENT_LABEL_CHARS)
  assert.ok(!first.label.includes('\n'))
  assert.equal(first.taskId, 't1')
  assert.equal(first.milestoneId, 'M1')
  assert.equal(first.childId, 'c1')

  const minimal = lifecycle.recordMissionEvent('s2', {
    kind: 'wake',
    from: 'worker',
    to: 'lead',
    status: 'delivered',
    label: 'Wake lead',
  })
  assert.equal('taskId' in minimal, false)
  assert.equal('milestoneId' in minimal, false)
  assert.equal('childId' in minimal, false)

  // Push 45 events into s1 -> ring buffer retains newest 32 (FIFO, newest last).
  for (let i = 1; i <= 45; i++) {
    const kind = MISSION_EVENT_KINDS[i % MISSION_EVENT_KINDS.length]
    lifecycle.recordMissionEvent('s1', {
      kind,
      from: 'lead',
      to: 'worker',
      status: 'ok',
      label: `event-${i}`,
    })
  }
  const s1List = lifecycle.recentEventsBySession.get('s1')
  assert.equal(s1List.length, 32)
  assert.equal(s1List[0].label, 'event-14')
  assert.equal(s1List[31].label, 'event-45')
  assert.ok(s1List[0].at < s1List[31].at)

  // Session s2 remains isolated with its 1 event.
  assert.equal(lifecycle.recentEventsBySession.get('s2')?.length, 1)

  // Clearing s1 does not clear s2; dispose clears everything.
  lifecycle.clearRecentEvents('s1')
  assert.equal(lifecycle.recentEventsBySession.has('s1'), false)
  assert.equal(lifecycle.recentEventsBySession.get('s2')?.length, 1)

  await lifecycle.dispose()
  assert.equal(lifecycle.recentEventsBySession.size, 0)
})

test('watchdog getLiveActivity returns cloned recentEvents and activationPool (live snapshot + fallback)', async () => {
  const recentEventsBySession = new Map([
    ['s1', [{
      id: 'ev-1',
      at: 1_700_000_001_000,
      kind: 'dispatch',
      from: 'lead',
      to: 'worker',
      label: 'Dispatched t1',
      status: 'running',
      taskId: 't1',
    }]],
  ])
  const missionChildren = new Map([
    ['run-1', {
      runId: 'run-1',
      childId: 'child-1',
      sessionId: 's1',
      name: 'mw-t1',
      role: 'worker',
      taskId: 't1',
      milestoneId: 'M1',
      state: 'running',
      startedAt: 1_700_000_000_000,
      lastActivityAt: 1_700_000_000_000,
      lastStreamAt: null,
      lastAgentErrorAt: null,
      currentTool: null,
      toolCallsCount: 0,
      recentTools: [],
      stallState: 'healthy',
      stallReason: null,
      stalledAt: null,
      stallSteered: false,
      repeatErrorStreak: 0,
    }],
  ])
  const plan = {
    phase: 'executing',
    paused: false,
    inFlightReview: false,
    grantPromptInFlight: false,
    jobs: new Set([{ runId: 'run-1', childId: 'child-1', name: 'mw-t1', role: 'worker', state: 'running' }]),
  }

  // Fallback without getActivationPoolSnapshot: defaults ceiling to 6 and active to activeJobs.length.
  const wdFallback = createWatchdog({
    maps: {
      missionChildren,
      recentChildErrorsByChildId: new Map(),
      liveChildAgentsById: new Map(),
      childWrapUpNotices: new Map(),
      activeInStepRetriesBySession: new Map(),
      plans: new Map([[{ session: { id: 's1' } }, plan]]),
      recentGuardDenialsBySession: new Map(),
      recentEventsBySession,
    },
    ports: {
      isClosed: () => false,
      now: () => 1_700_000_005_000,
      ctx: { get: () => undefined, logger: { warn() {} } },
      disposeCtrl: new AbortController(),
      currentWatchdogCfg: () => ({
        intervalMs: 0, warnIdleMs: 90_000, thresholdIdleMs: 180_000,
        warnShellMs: 180_000, thresholdShellMs: 360_000,
        warnToolMs: 60_000, thresholdToolMs: 120_000, repeatErrorStreakThreshold: 5,
      }),
      resolveStallAutoAbortMs: () => 0,
      watchdogIntervalMs: 0,
      safeConfigSnapshot: () => ({ disposeGraceMs: 5_000 }),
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

  const snap1 = wdFallback.getLiveActivity('s1')
  assert.deepEqual(snap1.activationPool, { active: 1, max: 6 })
  assert.equal(snap1.recentEvents.length, 1)
  assert.equal(snap1.recentEvents[0].label, 'Dispatched t1')

  // Mutating returned snapshot must NOT mutate internal ring buffer.
  snap1.recentEvents[0].label = 'MUTATED'
  snap1.recentEvents.push({ id: 'ev-fake' })
  const snap2 = wdFallback.getLiveActivity('s1')
  assert.equal(snap2.recentEvents.length, 1)
  assert.equal(snap2.recentEvents[0].label, 'Dispatched t1')

  // Live activationPool snapshot port (e.g., 3 tokens active including stopping-unconfirmed, ceiling 8).
  const wdWithPool = createWatchdog({
    maps: {
      missionChildren,
      recentChildErrorsByChildId: new Map(),
      liveChildAgentsById: new Map(),
      childWrapUpNotices: new Map(),
      activeInStepRetriesBySession: new Map(),
      plans: new Map([[{ session: { id: 's1' } }, plan]]),
      recentGuardDenialsBySession: new Map(),
      recentEventsBySession,
    },
    ports: {
      isClosed: () => false,
      now: () => 1_700_000_005_000,
      ctx: { get: () => undefined, logger: { warn() {} } },
      disposeCtrl: new AbortController(),
      currentWatchdogCfg: () => ({
        intervalMs: 0, warnIdleMs: 90_000, thresholdIdleMs: 180_000,
        warnShellMs: 180_000, thresholdShellMs: 360_000,
        warnToolMs: 60_000, thresholdToolMs: 120_000, repeatErrorStreakThreshold: 5,
      }),
      resolveStallAutoAbortMs: () => 0,
      watchdogIntervalMs: 0,
      safeConfigSnapshot: () => ({ disposeGraceMs: 5_000 }),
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
      getActivationPoolSnapshot: () => ({ active: 3, max: 8 }),
    },
  })
  assert.deepEqual(wdWithPool.getLiveActivity('s1').activationPool, { active: 3, max: 8 })
})

test('end-to-end controller emits dispatch, stall, guard_denial, escalation, worker_complete, integration, advisory, wake with ZERO JSONL bloat', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo()
  const h = createTelemetryHarness({
    repoDir,
    stateDir,
    planAdvisor: async () => ({
      ok: true,
      verdict: 'APPROVE',
      summary: 'Looks good.',
      verifiedPaths: ['src/a.js'],
      criticalFindings: [],
      warnings: [],
      openQuestions: [],
      childId: 'advisor-child-1',
    }),
  })
  const sid = h.leadAgent.session.id

  try {
    // 1. Start planning + trigger research tracking + advisor run -> dispatch & advisory events.
    const startRes = await h.control.handler({
      agent: h.leadAgent,
      rawInput: 'Build telemetry cockpit',
      attachments: [],
      signal: new AbortController().signal,
    })
    assert.equal(startRes.kind, 'success')
    h.control.trackMissionChild({
      runId: 'res-run-1',
      childId: 'res-child-1',
      sessionId: sid,
      name: 'scout-1',
      role: 'research',
      researchRole: 'codebase_scout',
      cwd: repoDir,
    }, h.control.getPlan(h.leadAgent))
    // Re-tracking the same runId must NOT duplicate the dispatch event.
    h.control.trackMissionChild({
      runId: 'res-run-1',
      childId: 'res-child-1',
      sessionId: sid,
      name: 'scout-1',
      role: 'research',
      researchRole: 'codebase_scout',
      cwd: repoDir,
    }, h.control.getPlan(h.leadAgent))
    h.control.untrackMissionChild('res-run-1')

    await h.control.runPlanAdvisor(h.leadAgent, { title: 'Draft', tasks: [] })

    // 2. Propose & approve a 2-task plan (t1 readonly for escalation/denial/stall, t2 worktree for merge).
    await h.control.proposePlan(h.leadAgent, makeSimplePlanSpec([
      {
        id: 't1',
        subject: 'Readonly audit task',
        description: 'Inspect src/a.js carefully and report findings or escalate if write scope is required.',
        mode: 'readonly',
        milestone_id: 'M1',
        assertion_ids: ['A1'],
      },
      {
        id: 't2',
        subject: 'Update src/a.js',
        description: 'Modify src/a.js to export updated value cleanly inside declared write_scopes.',
        mode: 'worktree',
        write_scopes: ['src/a.js'],
        milestone_id: 'M1',
        assertion_ids: ['A1'],
      },
    ]))

    // 3. Dispatch both workers -> dispatch events & activationPool active === 2.
    await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1', 't2'] })
    const midLive = h.control.getLiveActivity(sid)
    assert.deepEqual(midLive.activationPool, { active: 2, max: 6 })
    const dispatchEvents = midLive.recentEvents.filter(e => e.kind === 'dispatch')
    assert.ok(dispatchEvents.some(e => e.to === 'research'), 'expected research dispatch event')
    assert.equal(dispatchEvents.filter(e => e.to === 'research').length, 1, 're-tracking same research runId must not duplicate')
    assert.ok(dispatchEvents.some(e => e.to === 'advisor'), 'expected advisor dispatch event')
    assert.ok(dispatchEvents.some(e => e.to === 'worker' && e.taskId === 't1'), 'expected worker t1 dispatch event')
    assert.ok(dispatchEvents.some(e => e.to === 'worker' && e.taskId === 't2'), 'expected worker t2 dispatch event')
    assert.ok(midLive.recentEvents.some(e => e.kind === 'advisory' && e.status === 'APPROVE'), 'expected advisory verdict event')

    // 4. Verify ZERO session.v4.jsonl / disk writes during RAM-only guard denials, stall ticks, and live-activity polling (Rule R6).
    await h.control.flushStore(sid)
    const recordsBeforeRamOps = h.pluginRecords.length
    const stateFilesBefore = readdirSync(stateDir).sort()
    const planFile = join(stateDir, 'sessions', `${sid}.json`)
    const planSnapshotBefore = existsSync(planFile) ? readFileSync(planFile, 'utf8') : null

    const t1Job = [...h.control.getPlan(h.leadAgent).jobs].find(j => j.taskId === 't1')
    const t2Job = [...h.control.getPlan(h.leadAgent).jobs].find(j => j.taskId === 't2')
    const t1Agent = h.childMocks.get(t1Job.childId).childAgent

    // Guard denial on readonly worker attempting bash.
    const denied = h.control.checkToolGuard({
      agent: t1Agent,
      name: 'bash',
      arguments: { command: 'rm -rf /' },
    })
    assert.ok(denied?.reason)

    // Stall watchdog tick: warning -> repeated tick (no duplicate) -> stalled.
    h.advanceNow(100_000)
    h.control.runStallWatchdogTick()
    const afterWarn = h.control.getLiveActivity(sid)
    const warnEvents = afterWarn.recentEvents.filter(e => e.kind === 'stall' && e.taskId === 't1' && e.status === 'warning')
    assert.equal(warnEvents.length, 1, 'expected exactly 1 stall warning event for t1')

    h.advanceNow(10_000)
    h.control.runStallWatchdogTick()
    const afterWarnRepeat = h.control.getLiveActivity(sid)
    assert.equal(
      afterWarnRepeat.recentEvents.filter(e => e.kind === 'stall' && e.taskId === 't1' && e.status === 'warning').length,
      1,
      'subsequent ticks in same stall warning state must NOT spam ring buffer',
    )

    h.advanceNow(90_000)
    h.control.runStallWatchdogTick()
    const afterStall = h.control.getLiveActivity(sid)
    assert.ok(afterStall.recentEvents.some(e => e.kind === 'stall' && e.taskId === 't1' && e.status === 'stalled'))
    assert.ok(afterStall.recentEvents.some(e => e.kind === 'guard_denial' && e.taskId === 't1' && e.status === 'denied'))

    // Direct RAM event recording + polling must write ZERO projection records and ZERO disk files (Rule R6).
    h.control.recordMissionEvent(sid, {
      kind: 'wrapup',
      from: 'watchdog',
      to: 'worker',
      status: 'warn',
      label: 'Soft wrap-up notice (240s left) → t2',
      taskId: 't2',
      milestoneId: 'M1',
      childId: t2Job.childId,
    })
    h.control.getLiveActivity(sid)
    await h.control.flushStore(sid)
    assert.equal(h.pluginRecords.length, recordsBeforeRamOps, 'RAM telemetry must write 0 session.v4.jsonl records (Rule R6)')
    assert.deepEqual(readdirSync(stateDir).sort(), stateFilesBefore)
    if (planSnapshotBefore !== null) {
      assert.equal(readFileSync(planFile, 'utf8'), planSnapshotBefore, 'RAM telemetry must not rewrite durable session snapshot')
    }
    const serialized = serializePlan(h.control.getPlan(h.leadAgent), { now: h.now })
    assert.equal('recentEvents' in serialized, false, 'serialized durable plan must never include recentEvents')

    // 5. Escalate t1 via recordChildEscalation + settle -> exactly 1 escalation event, clean blockInfo, and wake event.
    h.control.recordChildEscalation(t1Agent, {
      reason_code: 'needs_scope',
      summary: 'Need write scope on src/b.js to complete the change safely.',
      requested_write_scopes: ['src/b.js'],
    })
    h.pendingActivations.get(t1Job.childId).resolveResult({ stopReason: 'completed', text: 'Escalated.' })
    await t1Job.settled
    await flushMicrotasks()

    const afterEsc = h.control.getLiveActivity(sid)
    const escEvents = afterEsc.recentEvents.filter(e => e.kind === 'escalation' && e.taskId === 't1')
    assert.equal(escEvents.length, 1, 'escalation must emit exactly once without duplicating on settlement')
    assert.equal(escEvents[0].status, 'needs_scope')
    assert.equal(escEvents[0].from, 'worker')
    assert.equal(escEvents[0].to, 'lead')
    assert.ok(afterEsc.recentEvents.some(e => e.kind === 'wake' && e.to === 'lead'))
    const t1Task = h.control.getPlan(h.leadAgent).tasks.find(t => t.id === 't1')
    assert.equal(Object.keys(t1Task.blockInfo).includes('__eventRecorded'), false)

    // 6. Commit inside t2 worktree, settle t2 -> worker_complete, then integrate -> integration merged.
    writeFileSync(join(t2Job.worktreeTop, 'src', 'a.js'), 'export const a = 42\n', 'utf8')
    git(t2Job.worktreeTop, 'add', 'src/a.js')
    git(t2Job.worktreeTop, 'commit', '-qm', 'feat: update a')
    h.pendingActivations.get(t2Job.childId).resolveResult({ stopReason: 'completed', text: 'Updated src/a.js.' })
    await t2Job.settled
    await flushMicrotasks()

    const afterT2 = h.control.getLiveActivity(sid)
    assert.ok(afterT2.recentEvents.some(e => e.kind === 'worker_complete' && e.taskId === 't2' && e.status === 'completed'))
    assert.deepEqual(afterT2.activationPool, { active: 0, max: 6 })

    const intRes = await h.control.integrateTasks(h.leadAgent, { taskIds: ['t2'] })
    assert.equal(intRes.integrated.length, 1)
    const afterInt = h.control.getLiveActivity(sid)
    assert.ok(afterInt.recentEvents.some(e => e.kind === 'integration' && e.taskId === 't2' && e.status === 'merged' && e.to === 'integration'))

    // 7. Clear / forget session wipes recentEvents completely.
    await h.control.forget(h.leadAgent, { deletePersisted: true })
    const afterClear = h.control.getLiveActivity(sid)
    assert.deepEqual(afterClear.recentEvents, [])
    assert.deepEqual(afterClear.activationPool, { active: 0, max: 6 })

    // 8. Re-record an event then dispose agent via onAgentDisposed -> also clears recentEvents.
    h.control.recordMissionEvent(sid, {
      kind: 'dispatch',
      from: 'lead',
      to: 'worker',
      status: 'running',
      label: 'Transient before dispose',
    })
    assert.equal(h.control.getLiveActivity(sid).recentEvents.length, 1)
    await h.control.onAgentDisposed(h.leadAgent)
    assert.deepEqual(h.control.getLiveActivity(sid).recentEvents, [])
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('validation pipeline emits Host Gate, Scrutiny, handoff, User Testing, and verdict transition events', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-val-telemetry-')
  const h = createTelemetryHarness({
    repoDir,
    stateDir,
    config: {
      validatorMode: 'dual',
    },
  })
  const sid = h.leadAgent.session.id

  try {
    const startRes = await h.control.handler({
      agent: h.leadAgent,
      rawInput: 'Validate dual pipeline events',
      attachments: [],
      signal: new AbortController().signal,
    })
    assert.equal(startRes.kind, 'success')
    await h.control.proposePlan(h.leadAgent, makeSimplePlanSpec([
      {
        id: 't1',
        subject: 'Edit src/a.js',
        description: 'Update src/a.js export cleanly within write_scopes and commit.',
        mode: 'worktree',
        write_scopes: ['src/a.js'],
        milestone_id: 'M1',
        assertion_ids: ['A1'],
      },
    ], [{
      id: 'A1',
      description: 'src/a.js exports 99',
      milestone_id: 'M1',
      verifier: 'both',
      required: true,
    }]))

    await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] })
    const t1Job = [...h.control.getPlan(h.leadAgent).jobs][0]
    writeFileSync(join(t1Job.worktreeTop, 'src', 'a.js'), 'export const a = 99\n', 'utf8')
    git(t1Job.worktreeTop, 'add', 'src/a.js')
    git(t1Job.worktreeTop, 'commit', '-qm', 'feat: a=99')
    h.pendingActivations.get(t1Job.childId).resolveResult({ stopReason: 'completed', text: 'Done.' })
    await t1Job.settled
    await flushMicrotasks()
    await h.control.integrateTasks(h.leadAgent, { taskIds: ['t1'] })

    // 1. Host Gate fast-fail emits validation_start (host_gate) + validation_verdict (RETRY from host_gate).
    const failRes = await h.control.runValidator(h.leadAgent, {
      candidateReport: 'Candidate ready for host gate fail test.',
      milestoneId: 'M1',
      gateCommands: ['node -e "process.exit(1)"'],
    })
    assert.equal(failRes.validator_name, 'host-gate')
    const afterGateFail = h.control.getLiveActivity(sid).recentEvents
    assert.ok(afterGateFail.some(e => e.kind === 'validation_start' && e.from === 'integration' && e.to === 'host_gate'))
    assert.ok(afterGateFail.some(e => e.kind === 'validation_verdict' && e.from === 'host_gate' && e.to === 'lead' && e.status === 'RETRY'))

    // 2. Host Gate pass -> Scrutiny -> User Testing handoff -> Combined PASS verdict.
    await h.control.runValidator(h.leadAgent, {
      candidateReport: 'Candidate ready for full dual validation.',
      milestoneId: 'M1',
      gateCommands: ['node -e "process.exit(0)"'],
    })

    // Resolve Scrutiny validator (first validator job).
    const scrutinyJob = [...h.control.getPlan(h.leadAgent).jobs].find(j => j.validatorKind === 'scrutiny')
    assert.ok(scrutinyJob, 'Scrutiny job should be active')
    // Drive Scrutiny read calls up to the soft wrap-up threshold to verify real `wrapup` event emission.
    const scrutinyAgent = h.childMocks.get(scrutinyJob.childId).childAgent
    for (let i = 0; i < 50; i++) {
      h.control.checkToolGuard({
        agent: scrutinyAgent,
        name: 'read',
        arguments: { file_path: join(scrutinyJob.cwd, 'src', 'a.js') },
      })
    }
    assert.ok(
      h.control.getLiveActivity(sid).recentEvents.some(
        e => e.kind === 'wrapup' && e.from === 'guard' && e.to === 'scrutiny' && e.status === 'warn',
      ),
      'expected Scrutiny soft read-budget wrapup event',
    )
    h.pendingActivations.get(scrutinyJob.childId).resolveResult({
      stopReason: 'completed',
      structured: {
        verdict: 'PASS',
        summary: 'Diff and contract verified cleanly.',
        blockers: [],
        notes: [],
        findings: [],
        assertion_results: [{ id: 'A1', status: 'pass', evidence: 'src/a.js:1 exports a = 99 verified in diff.' }],
        adversarial_checks: ['Checked diff integrity: no tests skipped or weakened.'],
        knowledge_notes: [],
      },
    })
    await scrutinyJob.settled
    await flushMicrotasks(12)

    // Resolve User Testing validator (second validator job handed off from Scrutiny).
    const utJob = [...h.control.getPlan(h.leadAgent).jobs].find(j => j.validatorKind === 'user_testing')
    assert.ok(utJob, 'User Testing job should be active after Scrutiny handoff')
    h.pendingActivations.get(utJob.childId).resolveResult({
      stopReason: 'completed',
      structured: {
        verdict: 'PASS',
        summary: 'Runtime check passed.',
        blockers: [],
        notes: [],
        findings: [],
        assertion_results: [{ id: 'A1', status: 'pass', evidence: 'node import verified a === 99 with exit code 0.' }],
        adversarial_checks: ['Negative check: module exports immutable constant without side effects.'],
        knowledge_notes: [],
      },
    })
    await utJob.settled
    await flushMicrotasks(12)

    const events = h.control.getLiveActivity(sid).recentEvents
    assert.ok(events.some(e => e.kind === 'validation_handoff' && e.from === 'host_gate' && e.to === 'scrutiny' && e.status === 'pass'))
    assert.ok(events.some(e => e.kind === 'validation_start' && e.from === 'host_gate' && e.to === 'scrutiny'))
    assert.ok(events.some(e => e.kind === 'validation_handoff' && e.from === 'scrutiny' && e.to === 'user_testing'))
    assert.ok(events.some(e => e.kind === 'validation_start' && e.from === 'scrutiny' && e.to === 'user_testing'))
    assert.ok(events.some(e => e.kind === 'validation_verdict' && e.from === 'user_testing' && e.to === 'lead' && e.status === 'PASS'))
    assert.ok(events.every(e => e.label.length <= MAX_EVENT_LABEL_CHARS))
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('integration out_of_scope/conflict, repeat_tool_errors stall, and worker soft wrapup emit transition events', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-edge-telemetry-')
  const h = createTelemetryHarness({
    repoDir,
    stateDir,
    config: {
      workerTimeoutMs: 60_000,
      workerSoftWrapUpLeadMs: 59_950, // soft wrapup fires in ~50ms on test timeout override? Wait: computeWorkerSoftWrapUpAtMs requires timeoutMs >= 300_000 for leadMs; < 300_000 uses 0.8*timeout!
      stallRepeatErrorStreak: 2,
    },
  })
  const sid = h.leadAgent.session.id

  try {
    const startRes = await h.control.handler({
      agent: h.leadAgent,
      rawInput: 'Test integration conflict, out_of_scope, and repeat_tool_errors',
      attachments: [],
      signal: new AbortController().signal,
    })
    assert.equal(startRes.kind, 'success')
    await h.control.proposePlan(h.leadAgent, makeSimplePlanSpec([
      {
        id: 't1',
        subject: 'Out of scope worker',
        description: 'Modifies src/a.js inside declared write_scopes, exports updated constant, and verifies via node import check cleanly.',
        mode: 'worktree',
        write_scopes: ['src/a.js'],
        milestone_id: 'M1',
        assertion_ids: ['A1'],
      },
      {
        id: 't2',
        subject: 'Conflicting worker',
        description: 'Modifies src/b.js inside declared write_scopes, exports updated constant, and verifies via node import check cleanly.',
        mode: 'worktree',
        write_scopes: ['src/b.js'],
        milestone_id: 'M1',
        assertion_ids: ['A1'],
      },
    ]))

    await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1', 't2'] })
    const t1Job = [...h.control.getPlan(h.leadAgent).jobs].find(j => j.taskId === 't1')
    const t2Job = [...h.control.getPlan(h.leadAgent).jobs].find(j => j.taskId === 't2')
    const t2Agent = h.childMocks.get(t2Job.childId).childAgent

    // Trigger repeat_tool_errors stall via onToolResult (streak threshold = 2).
    h.control.onToolResult({ agent: t2Agent, name: 'read', arguments: { path: 'missing.js' } }, { isError: true })
    h.control.onToolResult({ agent: t2Agent, name: 'read', arguments: { path: 'missing.js' } }, { isError: true })
    h.control.onToolResult({ agent: t2Agent, name: 'read', arguments: { path: 'missing.js' } }, { isError: true })
    const repeatEvents = h.control.getLiveActivity(sid).recentEvents.filter(
      e => e.kind === 'stall' && e.taskId === 't2' && e.status === 'stalled',
    )
    assert.equal(repeatEvents.length, 1, 'repeat_tool_errors stall must emit once and not spam on 3rd error')

    // t1 commits a file outside write_scopes (src/b.js) -> out_of_scope on completion & integration.
    writeFileSync(join(t1Job.worktreeTop, 'src', 'b.js'), 'export const b = 100\n', 'utf8')
    git(t1Job.worktreeTop, 'add', 'src/b.js')
    git(t1Job.worktreeTop, 'commit', '-qm', 'oops: touched b.js')
    h.pendingActivations.get(t1Job.childId).resolveResult({ stopReason: 'completed', text: 'Done t1.' })
    await t1Job.settled
    await flushMicrotasks()

    const oosInt = await h.control.integrateTasks(h.leadAgent, { taskIds: ['t1'] })
    assert.equal(oosInt.out_of_scope.length, 1)
    assert.ok(
      h.control.getLiveActivity(sid).recentEvents.some(
        e => e.kind === 'integration' && e.taskId === 't1' && e.status === 'out_of_scope',
      ),
      'expected integration out_of_scope event',
    )

    // Complete t2 with a valid commit on src/b.js, then create a conflicting change on integration branch to trigger conflict.
    writeFileSync(join(t2Job.worktreeTop, 'src', 'b.js'), 'export const b = 200\n', 'utf8')
    git(t2Job.worktreeTop, 'add', 'src/b.js')
    git(t2Job.worktreeTop, 'commit', '-qm', 'feat: b=200')
    h.pendingActivations.get(t2Job.childId).resolveResult({ stopReason: 'completed', text: 'Done t2.' })
    await t2Job.settled
    await flushMicrotasks()

    // First integrate t2 cleanly -> merged.
    const firstMerge = await h.control.integrateTasks(h.leadAgent, { taskIds: ['t2'] })
    assert.equal(firstMerge.integrated.length, 1)

    // Now force a conflicting commit on integration worktree and rewind t2 branch to conflict on src/b.js.
    const intWt = h.control.getPlan(h.leadAgent).integration.worktreePath
    writeFileSync(join(intWt, 'src', 'b.js'), 'export const b = 999 // integration side\n', 'utf8')
    git(intWt, 'add', 'src/b.js')
    git(intWt, 'commit', '-qm', 'chore: divergent integration edit')
    h.control.getPlan(h.leadAgent).integration.headSha = git(intWt, 'rev-parse', 'HEAD').trim()

    // Commit divergent edit on t2's branch from base and reset its integrationStatus so integrateTasks attempts merge.
    git(t2Job.worktreeTop, 'checkout', '--quiet', t2Job.branch)
    writeFileSync(join(t2Job.worktreeTop, 'src', 'b.js'), 'export const b = 777 // worker side\n', 'utf8')
    git(t2Job.worktreeTop, 'add', 'src/b.js')
    git(t2Job.worktreeTop, 'commit', '-qm', 'feat: divergent worker edit')
    const t2Task = h.control.getPlan(h.leadAgent).tasks.find(t => t.id === 't2')
    t2Task.integrationStatus = null
    delete h.control.getPlan(h.leadAgent).integration.integratedTasks.t2

    const conflictRes = await h.control.integrateTasks(h.leadAgent, { taskIds: ['t2'] })
    assert.equal(conflictRes.conflicts.length, 1)
    assert.ok(
      h.control.getLiveActivity(sid).recentEvents.some(
        e => e.kind === 'integration' && e.taskId === 't2' && e.status === 'conflict',
      ),
      'expected integration conflict event',
    )
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})
