import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { createController } = await import('../controller.js')
const { APPROVE_LABEL, REVIEW_QUESTION_ID } = await import('../plan-review.js')
const { buildMissionWireView } = await import('../projection.js')
const { missionProjectionDefinition } = await import('../index.js')
const { SCHEMA_VERSION, hydratePlan, migrateSnapshot, serializePlan } = await import('../state.js')
const { resolveTransientRetryConfig } = await import('../worker-runner.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }
const validatorRoute = { provider: 'p', model: 'validator-1' }

function makeGitRepo(prefix = 'mission-watchdog-') {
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
  const promptContexts = new Map()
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
        context(spec) {
          if (spec && typeof spec.name === 'string') {
            promptContexts.set(spec.name, spec)
            return () => promptContexts.delete(spec.name)
          }
          return () => {}
        },
      },
    },
    steer(msg) {
      steers.push(msg)
    },
    cancel(reason) {
      cancels.push(reason)
    },
  }
  const emit = (event, payload) => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(payload)
    }
  }
  const listenerCount = event => (listeners.get(event)?.size ?? 0)
  return { childAgent, steers, cancels, promptContexts, emit, listenerCount }
}

function createWatchdogHarness({ repoDir, stateDir, config = {}, initialNow = 1_700_000_000_000, stallWatchdogIntervalMs = 25 }) {
  let currentNow = initialNow
  const advanceNow = ms => { currentNow += ms; return currentNow }
  const followups = []
  const pluginRecords = []
  const interrupts = []
  const pendingActivations = new Map()
  const childMocks = new Map()

  const leadAgent = {
    id: 'sess-watchdog-e2e',
    session: {
      id: 'sess-watchdog-e2e',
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
      interrupt: (id, opts) => interrupts.push({ id, opts }),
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
    stallWatchdogIntervalMs,
    now: () => currentNow,
    dispatch: async (_ctx, _inv, spec) => {
      const mock = makeMockChildAgent(spec.childId, spec.name)
      childMocks.set(spec.childId, mock)
      await control.onAgentCreated({ agent: mock.childAgent })
      let resolveResult
      let rejectResult
      const result = new Promise((resolve, reject) => {
        resolveResult = resolve
        rejectResult = reject
      })
      const entry = {
        spec,
        mock,
        disposed: false,
        resolve: resolveResult,
        reject: rejectResult,
      }
      pendingActivations.set(spec.childId, entry)
      return {
        childId: spec.childId,
        name: spec.name,
        result,
        dispose: async () => { entry.disposed = true },
      }
    },
  })
  control.markGuardInstalled()
  return {
    control,
    leadAgent,
    followups,
    pluginRecords,
    interrupts,
    pendingActivations,
    childMocks,
    now: () => currentNow,
    advanceNow,
  }
}

async function approveTwoWorktreePlan(h) {
  const started = await h.control.handler({
    agent: h.leadAgent,
    rawInput: 'Update src/a.js and src/b.js cleanly',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(started.kind, 'success')
  const approved = await h.control.proposePlan(h.leadAgent, {
    title: 'Two-file watchdog mission',
    summary: 'Verified src/a.js and src/b.js.',
    risks: [{ risk: 'Worker hang', mitigation: 'Zero-LLM stall watchdog + targeted rescue' }],
    assertions: [{ id: 'A1', description: 'Exports valid', verify_hint: 'node -e "1"', verifier: 'both' }],
    tasks: [
      {
        id: 't1',
        subject: 'Update src/a.js',
        description: 'Modify export a in src/a.js while keeping src/b.js untouched and verifying with node import check.',
        mode: 'worktree',
        write_scopes: ['src/a.js'],
        assertion_ids: ['A1'],
      },
      {
        id: 't2',
        subject: 'Update src/b.js',
        description: 'Modify export b in src/b.js while keeping src/a.js untouched and verifying with node import check.',
        mode: 'worktree',
        write_scopes: ['src/b.js'],
        assertion_ids: ['A1'],
      },
    ],
  }, { signal: new AbortController().signal, concludeTurn: () => {} })
  assert.equal(approved.approved, true)
  return h.control.getPlan(h.leadAgent)
}

// ---------------------------------------------------------------------------
// 1. State & Projection round-trip for ADR-0007 additive fields
// ---------------------------------------------------------------------------

test('state.js, projection.js, and index.js preserve synthesized assertion flag and lastValidation adversarialChecks/sameModelAsWorker', () => {
  const plan = {
    id: 'm-adr0007',
    title: 'ADR-0007 state check',
    objective: 'Verify additive v4 schema fields',
    phase: 'executing',
    approved: true,
    paused: false,
    milestones: [{ id: 'M1', title: 'Core', description: '', order: 0, status: 'active' }],
    validationContract: [
      {
        id: 'OBJ-AUTO-01',
        description: 'Verify deliverables satisfy objective',
        milestoneId: 'M1',
        verifyHint: 'Run tests',
        required: true,
        verifier: 'both',
        synthesized: true,
      },
      {
        id: 'A2',
        description: 'Explicit assertion',
        milestoneId: 'M1',
        verifyHint: 'Check file',
        required: true,
        verifier: 'scrutiny',
      },
    ],
    lastValidation: {
      verdict: 'PASS',
      summary: 'Verified with falsification.',
      blockers: [],
      notes: [],
      assertionResults: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'npm test exited 0' }],
      adversarialChecks: ['Checked git diff for skipped tests — none', 'Probed invalid input edge case'],
      sameModelAsWorker: true,
      round: 1,
      attempt: 1,
      cycle: 1,
      at: 1_700_000_000_000,
    },
    tasks: [],
    worktrees: {},
    jobs: new Set(),
    activeJobs: [],
    recentJobs: [],
    keptWorktrees: [],
    history: [],
    validationHistory: [],
    milestoneValidations: {},
    roundsUsed: 1,
    attemptsRun: 1,
    maxValidationRounds: 3,
  }

  const serialized = serializePlan(plan, { sessionId: 's1' })
  assert.equal(serialized.version, SCHEMA_VERSION)
  assert.equal(serialized.validationContract[0].synthesized, true)
  assert.equal(Object.hasOwn(serialized.validationContract[1], 'synthesized'), false)
  assert.deepEqual(serialized.lastValidation.adversarialChecks, [
    'Checked git diff for skipped tests — none',
    'Probed invalid input edge case',
  ])
  assert.equal(serialized.lastValidation.sameModelAsWorker, true)

  const migrated = migrateSnapshot(serialized)
  const hydrated = hydratePlan(migrated)
  assert.equal(hydrated.validationContract[0].synthesized, true)
  assert.equal(hydrated.lastValidation.sameModelAsWorker, true)
  assert.equal(hydrated.lastValidation.adversarialChecks.length, 2)

  const wire = buildMissionWireView(hydrated, { maxWorkers: 2, maxValidationRounds: 3 })
  const parsed = missionProjectionDefinition.wire.viewSchema.parse(wire)
  assert.equal(parsed.validationContract[0].synthesized, true)
  assert.equal(Object.hasOwn(parsed.validationContract[1], 'synthesized'), false)
  assert.equal(parsed.lastValidation.sameModelAsWorker, true)
  assert.deepEqual(parsed.lastValidation.adversarialChecks, [
    'Checked git diff for skipped tests — none',
    'Probed invalid input edge case',
  ])

  // Tolerant parser (ADR-0009/F-16): malformed additive fields are
  // coerced/dropped instead of throwing and poisoning the projection fold.
  // Well-formed views still round-trip by reference (identity preserved).
  assert.equal(missionProjectionDefinition.wire.viewSchema.parse(wire), wire)
  const driftedSameModel = missionProjectionDefinition.wire.viewSchema.parse({
    ...wire,
    lastValidation: { ...wire.lastValidation, sameModelAsWorker: 'yes' },
  })
  assert.equal(Object.hasOwn(driftedSameModel.lastValidation, 'sameModelAsWorker'), false)
  const driftedChecks = missionProjectionDefinition.wire.viewSchema.parse({
    ...wire,
    lastValidation: { ...wire.lastValidation, adversarialChecks: 'not-an-array' },
  })
  assert.equal(Object.hasOwn(driftedChecks.lastValidation, 'adversarialChecks'), false)
  const driftedSynth = missionProjectionDefinition.wire.viewSchema.parse({
    ...wire,
    validationContract: [{ ...wire.validationContract[0], synthesized: 'true' }],
  })
  assert.equal(Object.hasOwn(driftedSynth.validationContract[0], 'synthesized'), false)
})

// ---------------------------------------------------------------------------
// 2. agent/assistant-stream & agent/status RAM-only telemetry (0 bytes persisted)
// ---------------------------------------------------------------------------

test('agent/assistant-stream updates RAM lastStreamAt with zero session.v4.jsonl persistence and unsubscribes on finish', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-stream-ram-')
  try {
    const h = createWatchdogHarness({ repoDir, stateDir, stallWatchdogIntervalMs: 0 })
    try {
      const plan = await approveTwoWorktreePlan(h)
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const job1 = [...plan.jobs][0]
      const mock1 = h.childMocks.get(job1.childId)
      assert.equal(mock1.listenerCount('agent/assistant-stream'), 1)
      assert.equal(mock1.listenerCount('agent/status'), 1)

      const recordCountBefore = h.pluginRecords.length
      h.advanceNow(70_000)
      mock1.emit('agent/assistant-stream', { agent: mock1.childAgent, frame: { type: 'text', text: 'SECRET_CHUNK_SHOULD_NOT_BE_STORED' } })
      mock1.emit('agent/status', { agent: mock1.childAgent, status: 'running' })
      h.control.runStallWatchdogTick()

      // Rule R6: zero session.v4.jsonl persistence for stream chunks or watchdog ticks
      assert.equal(h.pluginRecords.length, recordCountBefore, 'stream/status/watchdog must emit zero plugin records')

      const live1 = h.control.getLiveActivity(h.leadAgent.session.id)
      assert.equal(live1.stalledCount, 0)
      assert.equal(live1.activeJobs.length, 1)
      assert.equal(live1.activeJobs[0].lastStreamAt, h.now())
      assert.equal(live1.activeJobs[0].idleMs, 0)
      assert.equal(live1.activeJobs[0].stallState, 'healthy')
      assert.ok(!JSON.stringify(live1).includes('SECRET_CHUNK_SHOULD_NOT_BE_STORED'), 'chunk text must never be stored')

      // Advance 85s after stream pulse -> still healthy (< 90s)
      h.advanceNow(85_000)
      h.control.runStallWatchdogTick()
      const live2 = h.control.getLiveActivity(h.leadAgent.session.id)
      assert.equal(live2.activeJobs[0].stallState, 'healthy')
      assert.equal(live2.activeJobs[0].idleMs, 85_000)

      // Settle job -> stream/status listeners cleaned up cleanly
      h.pendingActivations.get(job1.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
      await job1.settled
      assert.equal(mock1.listenerCount('agent/assistant-stream'), 0, 'stream listener must be disposed on finish')
      assert.equal(mock1.listenerCount('agent/status'), 0, 'status listener must be disposed on finish')
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. Zero false positives: shell < 360s, non-shell tool hang, hard exemptions
// ---------------------------------------------------------------------------

test('stall watchdog enforces phase-aware shell (360s) & non-shell (120s) thresholds and hard exemptions with zero mid-shell steer', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-exempt-')
  try {
    const h = createWatchdogHarness({ repoDir, stateDir, stallWatchdogIntervalMs: 0 })
    try {
      const plan = await approveTwoWorktreePlan(h)
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const job1 = [...plan.jobs][0]
      const mock1 = h.childMocks.get(job1.childId)

      // Start a long-running bash command
      h.control.checkToolGuard({ agent: mock1.childAgent, name: 'bash', arguments: { command: 'npm test' } })

      // 170s into bash -> still healthy
      h.advanceNow(170_000)
      h.control.runStallWatchdogTick()
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0].stallState, 'healthy')

      // 200s into bash -> warning (shell_tool_hang), NEVER steer mid-shell!
      h.advanceNow(30_000)
      h.control.runStallWatchdogTick()
      let act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.stallState, 'warning')
      assert.equal(act.stallReason, 'shell_tool_hang')
      assert.equal(mock1.steers.length, 0, 'watchdog must NEVER steer while a shell tool is running')

      // 350s into bash -> still warning (< 360s, zero false stalled)
      h.advanceNow(150_000)
      h.control.runStallWatchdogTick()
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0].stallState, 'warning')
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).stalledCount, 0)

      // 360s into bash -> stalled (shell_tool_hang), still zero steer & zero auto-abort (default stallAutoAbortMs=0)
      h.advanceNow(10_000)
      h.control.runStallWatchdogTick()
      act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.stallState, 'stalled')
      assert.equal(act.stallReason, 'shell_tool_hang')
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).stalledCount, 1)
      assert.equal(mock1.steers.length, 0)
      assert.equal(mock1.cancels.length, 0)

      // Bash finishes OK -> resets to healthy
      h.control.onToolResult({ agent: mock1.childAgent, name: 'bash' }, { isError: false, content: 'ok' })
      act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.stallState, 'healthy')
      assert.equal(act.stallReason, null)

      // Non-shell tool (`read`) hang: warning at 60s, stalled at 120s
      h.control.checkToolGuard({ agent: mock1.childAgent, name: 'read', arguments: { path: 'src/a.js' } })
      h.advanceNow(60_000)
      h.control.runStallWatchdogTick()
      act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.stallState, 'warning')
      assert.equal(act.stallReason, 'tool_hang')
      assert.equal(mock1.steers.length, 0, 'must not steer while tool is executing')
      h.advanceNow(60_000)
      h.control.runStallWatchdogTick()
      act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.stallState, 'stalled')
      assert.equal(act.stallReason, 'tool_hang')

      // Reset to healthy, then test ALL hard exemptions
      h.control.onToolResult({ agent: mock1.childAgent, name: 'read' }, { isError: false, content: 'ok' })
      for (const setupExempt of [
        () => { job1.state = 'retrying' },
        () => { job1.state = 'stopping-unconfirmed' },
        () => { job1.state = 'running'; plan.paused = true },
        () => { plan.paused = false; plan.inFlightReview = true },
        () => { plan.inFlightReview = false; plan.grantPromptInFlight = true },
      ]) {
        setupExempt()
        h.advanceNow(600_000)
        h.control.runStallWatchdogTick()
        const snap = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
        assert.equal(snap.stallState, 'healthy', 'hard-exempt job must never be flagged as warning/stalled')
        assert.equal(mock1.steers.length, 0)
      }

      // Restore & finish cleanly
      plan.grantPromptInFlight = false
      job1.state = 'running'
      h.pendingActivations.get(job1.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] })
      await job1.settled
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. Idle warning + 1-time steer + stalled at 180s + recovery & repeatErrorStreak >= 5
// ---------------------------------------------------------------------------

test('stall watchdog handles idle warning/1-time-steer/stalled, stream recovery, and repeatErrorStreak >= 5', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-idle-repeat-')
  try {
    const h = createWatchdogHarness({ repoDir, stateDir, stallWatchdogIntervalMs: 0 })
    try {
      const plan = await approveTwoWorktreePlan(h)
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const job1 = [...plan.jobs][0]
      const mock1 = h.childMocks.get(job1.childId)

      // 89s idle -> healthy
      h.advanceNow(89_000)
      h.control.runStallWatchdogTick()
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0].stallState, 'healthy')
      assert.equal(mock1.steers.length, 0)

      // 90s idle -> warning + exactly 1 cooperative steer
      h.advanceNow(1_000)
      h.control.runStallWatchdogTick()
      let act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.stallState, 'warning')
      assert.equal(act.stallReason, 'idle_no_stream')
      assert.equal(mock1.steers.length, 1)

      // 180s idle -> stalled, still 1 steer total and zero auto-abort (default stallAutoAbortMs=0)
      h.advanceNow(90_000)
      h.control.runStallWatchdogTick()
      act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.stallState, 'stalled')
      assert.equal(act.stallReason, 'idle_no_stream')
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).stalledCount, 1)
      assert.equal(mock1.steers.length, 1, 'must send at most 1 steer per stall episode')
      assert.equal(mock1.cancels.length, 0, 'default stallAutoAbortMs=0 must never auto-abort')

      // Stream frame resumes -> resets to healthy
      mock1.emit('agent/assistant-stream', { agent: mock1.childAgent, frame: { type: 'text', text: 'back' } })
      act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.stallState, 'healthy')
      assert.equal(act.stallReason, null)
      assert.equal(act.stalledAt, null)

      // Repeat identical tool error streak: 4 failures -> healthy, 5th -> immediate stalled (repeat_tool_errors)
      for (let i = 1; i <= 4; i++) {
        h.control.checkToolGuard({ agent: mock1.childAgent, name: 'grep', arguments: { pattern: 'missing' } })
        h.control.onToolResult({ agent: mock1.childAgent, name: 'grep', arguments: { pattern: 'missing' } }, { isError: true, content: 'fail' })
        const snap = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
        assert.equal(snap.repeatErrorStreak, i)
        assert.equal(snap.stallState, 'healthy')
      }
      h.control.checkToolGuard({ agent: mock1.childAgent, name: 'grep', arguments: { pattern: 'missing' } })
      h.control.onToolResult({ agent: mock1.childAgent, name: 'grep', arguments: { pattern: 'missing' } }, { isError: true, content: 'fail' })
      act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.repeatErrorStreak, 5)
      assert.equal(act.stallState, 'stalled')
      assert.equal(act.stallReason, 'repeat_tool_errors')
      h.control.runStallWatchdogTick()
      assert.equal(mock1.steers.length, 2, 'new stall episode after recovery sends 1 steer')

      // Any successful tool call resets repeatErrorStreak and stallState cleanly
      h.control.checkToolGuard({ agent: mock1.childAgent, name: 'read', arguments: { path: 'src/a.js' } })
      h.control.onToolResult({ agent: mock1.childAgent, name: 'read', arguments: { path: 'src/a.js' } }, { isError: false, content: 'ok' })
      act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.repeatErrorStreak, 0)
      assert.equal(act.stallState, 'healthy')
      assert.equal(act.stallReason, null)

      // Flat MISSION_* error code in onToolResult must NOT double-count repeatErrorStreak or toolErrorsCount
      const errCountBeforeFlat = act.toolErrorsCount
      h.control.onToolResult(
        { agent: mock1.childAgent, name: 'bash', arguments: { command: 'rm -rf /' } },
        { isError: true, error: { code: 'MISSION_RUNTIME_PROTECTED', message: 'denied' } },
      )
      act = h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0]
      assert.equal(act.repeatErrorStreak, 0, 'flat MISSION_* guard denial in onToolResult must not double-increment repeatErrorStreak')
      assert.equal(act.toolErrorsCount, errCountBeforeFlat, 'flat MISSION_* guard denial in onToolResult must not double-increment toolErrorsCount')

      h.pendingActivations.get(job1.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
      await job1.settled
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. Opt-in stallAutoAbortMs > 0 aborts stalled Worker (partial report + lock release + wake)
//    and stalled Validator (ERROR verdict preserving ADR-0001 budget)
// ---------------------------------------------------------------------------

test('opt-in stallAutoAbortMs > 0 cleanly aborts stalled Worker and stalled Validator preserving worktree & ADR-0001 budget', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-auto-abort-')
  try {
    const h = createWatchdogHarness({
      repoDir,
      stateDir,
      config: { stallAutoAbortMs: 180_000 },
      stallWatchdogIntervalMs: 0,
    })
    try {
      const plan = await approveTwoWorktreePlan(h)
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const job1 = [...plan.jobs][0]
      const mock1 = h.childMocks.get(job1.childId)
      const wtPath = job1.worktreeTop

      // Leave partial commit & dirty file in worktree
      writeFileSync(join(wtPath, 'src', 'a.js'), 'export const a = 55\n', 'utf8')
      git(wtPath, 'add', 'src/a.js')
      git(wtPath, 'commit', '-qm', 'wip: partial before stall')
      writeFileSync(join(wtPath, 'src', 'a.js'), 'export const a = 56 // dirty\n', 'utf8')

      const wakesBefore = h.followups.length
      h.advanceNow(185_000)
      h.control.runStallWatchdogTick()

      assert.ok(job1.stallAbortSettled, 'watchdog must attach stallAbortSettled promise on opt-in auto-abort')
      await job1.stallAbortSettled
      assert.equal(job1.finished, true, 'stalled worker job must be auto-aborted when stallAutoAbortMs > 0')
      assert.deepEqual(mock1.cancels, [{ kind: 'hook', reason: 'mission-stall-watchdog' }])

      const t1 = plan.tasks.find(t => t.id === 't1')
      assert.equal(t1.status, 'failed')
      assert.ok(t1.lastReportPath && existsSync(t1.lastReportPath))
      assert.match(readFileSync(t1.lastReportPath, 'utf8'), /# \[STALLED — PARTIAL\] Worker report/)
      assert.ok(readFileSync(join(wtPath, 'src', 'a.js'), 'utf8').includes('dirty'), 'partial worktree preserved')
      assert.ok(h.followups.length > wakesBefore, 'Lead must be woken after stall auto-abort')

      const locksDir = join(stateDir, 'worktrees', '.locks')
      if (existsSync(locksDir)) {
        assert.equal(readdirSync(locksDir).filter(f => f.endsWith('.lock')).length, 0, 'worktree lockfile released after stall auto-abort')
      }

      // Now complete both t1 and t2, integrate, launch Validator, and stall-abort Validator
      // to confirm ADR-0001 budget semantics (verdict: ERROR, reserved attempt kept).
      writeFileSync(join(wtPath, 'src', 'a.js'), 'export const a = 55\n', 'utf8')
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1', 't2'] }, new AbortController().signal)
      for (const j of [...plan.jobs]) {
        if (j.taskId === 't2') {
          writeFileSync(join(j.worktreeTop, 'src', 'b.js'), 'export const b = 22\n', 'utf8')
          git(j.worktreeTop, 'add', 'src/b.js')
          git(j.worktreeTop, 'commit', '-qm', 'feat: b=22')
        }
        h.pendingActivations.get(j.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
        await j.settled
      }
      await h.control.integrateTasks(h.leadAgent, {})

      await h.control.runValidator(
        h.leadAgent,
        { candidateReport: 'Ready for validation' },
        new AbortController().signal,
      )
      const valJob = [...plan.jobs].find(j => j.role === 'validator')
      assert.ok(valJob)
      const valMock = h.childMocks.get(valJob.childId)
      const attemptsBeforeAbort = plan.attemptsRun

      h.advanceNow(185_000)
      h.control.runStallWatchdogTick()
      assert.ok(valJob.stallAbortSettled, 'watchdog must attach stallAbortSettled promise on validator stall auto-abort')
      await valJob.stallAbortSettled
      assert.equal(valJob.finished, true)
      assert.deepEqual(valMock.cancels, [{ kind: 'hook', reason: 'mission-stall-watchdog' }])
      assert.equal(plan.lastValidation?.verdict, 'ERROR')
      assert.match(String(plan.lastValidation?.summary ?? ''), /Stall Watchdog/i, 'lastValidation.summary must reflect Stall Watchdog')
      assert.ok(!String(plan.lastValidation?.summary ?? '').includes('vượt quá giới hạn thời gian'), 'lastValidation.summary must not show false 600s timeout message')
      assert.ok(plan.recentJobs.some(r => r.runId === valJob.runId && r.state === 'stalled'), 'recentJobs must record stalled state for validator')
      assert.equal(plan.phase, 'executing')
      assert.equal(plan.attemptsRun, attemptsBeforeAbort, 'ADR-0001 reserved validation attempt must be preserved')
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6. Targeted /mission rescue [taskId|runId] isolates target without killing sibling
// ---------------------------------------------------------------------------

test('targeted /mission rescue <taskId|runId> aborts only target job while healthy sibling keeps running, and no-arg rescues all', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-targeted-rescue-')
  try {
    const h = createWatchdogHarness({ repoDir, stateDir, stallWatchdogIntervalMs: 0 })
    try {
      const plan = await approveTwoWorktreePlan(h)
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1', 't2'] }, new AbortController().signal)
      assert.equal(plan.jobs.size, 2)
      const jobT1 = [...plan.jobs].find(j => j.taskId === 't1')
      const jobT2 = [...plan.jobs].find(j => j.taskId === 't2')
      assert.ok(jobT1 && jobT2)

      // Unknown target returns error and leaves both jobs running
      const badRes = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'rescue does-not-exist',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(badRes.kind, 'error')
      assert.equal(plan.jobs.size, 2)

      // Targeted rescue by taskId (`t1`) aborts ONLY t1; t2 remains running cleanly!
      const resT1 = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'rescue t1',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(resT1.kind, 'success')
      assert.equal(jobT1.finished, true)
      assert.equal(jobT1.ctrl.signal.aborted, true)
      assert.equal(plan.tasks.find(t => t.id === 't1').status, 'failed')
      assert.equal(jobT2.finished, false, 'healthy sibling t2 must NOT be aborted')
      assert.equal(jobT2.ctrl.signal.aborted, false)
      assert.equal(plan.jobs.size, 1)
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).activeJobs.length, 1)
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0].taskId, 't2')

      // Healthy sibling t2 finishes normally
      h.pendingActivations.get(jobT2.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 't2 ok' }] })
      await jobT2.settled
      assert.equal(plan.tasks.find(t => t.id === 't2').status, 'completed')

      // Re-dispatch t1 and test targeted rescue by runId
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const jobT1Retry = [...plan.jobs].find(j => j.taskId === 't1')
      const resByRunId = await h.control.handler({
        agent: h.leadAgent,
        rawInput: `rescue ${jobT1Retry.runId}`,
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(resByRunId.kind, 'success')
      assert.equal(jobT1Retry.finished, true)
      assert.equal(plan.jobs.size, 0)

      // No-arg `/mission rescue` still rescues all active jobs
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      assert.equal(plan.jobs.size, 1)
      const resAll = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'rescue',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(resAll.kind, 'success')
      assert.equal(plan.jobs.size, 0)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 7. Watchdog interval lifecycle: auto-starts when active, auto-stops on empty & dispose()
// ---------------------------------------------------------------------------

test('watchdog interval starts only while missionChildren is non-empty and clears cleanly on empty & dispose()', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-timer-life-')
  try {
    const h = createWatchdogHarness({ repoDir, stateDir, stallWatchdogIntervalMs: 20 })
    try {
      assert.equal(h.control.isStallWatchdogActive(), false, 'timer must not run before any child is active')
      const plan = await approveTwoWorktreePlan(h)
      assert.equal(h.control.isStallWatchdogActive(), false)

      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      assert.equal(h.control.isStallWatchdogActive(), true, 'timer must start once a mission child is tracked')

      // Advance clock so the live unref()ed interval fires automatically and detects warning
      h.advanceNow(95_000)
      await new Promise(r => setTimeout(r, 60))
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).activeJobs[0].stallState, 'warning')

      const job1 = [...plan.jobs][0]
      h.pendingActivations.get(job1.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
      await job1.settled
      assert.equal(h.control.isStallWatchdogActive(), false, 'timer must auto-clear when missionChildren empties')

      // Re-start child and confirm dispose() clears timer and unsubscribes hooks
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t2'] }, new AbortController().signal)
      const job2 = [...plan.jobs][0]
      const mock2 = h.childMocks.get(job2.childId)
      assert.equal(h.control.isStallWatchdogActive(), true)
      await h.control.dispose()
      assert.equal(h.control.isStallWatchdogActive(), false, 'timer must clear on controller.dispose()')
      assert.equal(mock2.listenerCount('agent/assistant-stream'), 0)
      assert.equal(mock2.listenerCount('agent/status'), 0)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('resolveTransientRetryConfig honors transientMaxRetries; globalConfigSnapshot survives bad planningMcpGroups; watchdog protects research/planning_critic', async () => {
  assert.deepEqual(resolveTransientRetryConfig({ maxRetries: 0 }), {
    maxRetries: 0,
    baseDelayMs: 2_000,
    maxBackoffMs: 15_000,
    inStepMaxRetries: 0,
    inStepMaxTotalPerChild: 0,
  })
  assert.deepEqual(resolveTransientRetryConfig({ maxRetries: 4 }), {
    maxRetries: 4,
    baseDelayMs: 2_000,
    maxBackoffMs: 15_000,
    inStepMaxRetries: 4,
    inStepMaxTotalPerChild: 8,
  })
  assert.deepEqual(resolveTransientRetryConfig(), {
    maxRetries: 2,
    baseDelayMs: 2_000,
    maxBackoffMs: 15_000,
    inStepMaxRetries: 2,
    inStepMaxTotalPerChild: 4,
  })

  const { base, repoDir, stateDir } = makeGitRepo('mission-wd-051-')
  try {
    // Part A: malformed planningMcpGroups in global config preserves other valid settings in safeConfigSnapshot()
    const badMcpHarness = createWatchdogHarness({
      repoDir,
      stateDir,
      config: {
        maxWorkers: 6,
        planningMcpGroups: ['mcp:frida'],
      },
      stallWatchdogIntervalMs: 0,
    })
    try {
      const snap = badMcpHarness.control.safeConfigSnapshot(badMcpHarness.leadAgent)
      assert.equal(snap.maxWorkers, 6, 'invalid planningMcpGroups must not wipe other valid global settings')
      assert.deepEqual(snap.planningMcpGroups, [])
    } finally {
      await badMcpHarness.control.dispose()
    }

    // Part B: Watchdog role-specific guidance & stallAutoAbortMs protection for research/planning_critic
    const h = createWatchdogHarness({
      repoDir,
      stateDir,
      config: {
        stallAutoAbortMs: 180_000,
      },
      stallWatchdogIntervalMs: 0,
    })
    try {
      const started = await h.control.handler({ agent: h.leadAgent, rawInput: 'Test research watchdog', attachments: [], signal: new AbortController().signal })
      assert.equal(started.kind, 'success')

      // Start live research & critic children through controller
      const resPromise = h.control.runPlanningResearch(
        h.leadAgent,
        { agents: [{ role: 'codebase_scout', focus: 'Check watchdog steer' }] },
        new AbortController().signal,
      )
      for (let i = 0; i < 20 && h.pendingActivations.size < 1; i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      assert.equal(h.pendingActivations.size, 1)
      const [resChildId, resPending] = [...h.pendingActivations.entries()][0]
      const resMock = h.childMocks.get(resChildId)

      h.advanceNow(200_000)
      h.control.runStallWatchdogTick()
      assert.equal(resMock.steers.length, 0, 'stall watchdog must NEVER call steer() on planning_research')
      assert.equal(resMock.cancels.length, 0, 'stallAutoAbortMs must not cancel curator-owned research child')
      assert.equal(h.control.getLiveActivity(h.leadAgent.session.id).activeJobs.find(j => j.childId === resChildId)?.stallState, 'stalled')
      resPending.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done research' }] })
      await resPromise

      const critPromise = h.control.runPlanCritic(
        h.leadAgent,
        {
          title: 'Plan',
          objective: 'Test critic watchdog',
          tasks: [{ id: 't1', subject: 'Inspect', description: 'Read', mode: 'readonly' }],
        },
        new AbortController().signal,
      )
      for (let i = 0; i < 20 && h.pendingActivations.size < 2; i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      assert.equal(h.pendingActivations.size, 2)
      const [critChildId, critPending] = [...h.pendingActivations.entries()][1]
      const critMock = h.childMocks.get(critChildId)

      h.advanceNow(200_000)
      h.control.runStallWatchdogTick()
      assert.equal(critMock.steers.length, 0, 'stall watchdog must NEVER call steer() on outputSchema planning_critic')
      assert.equal(critMock.cancels.length, 0, 'stallAutoAbortMs must not cancel curator-owned planning_critic child')
      const wrapSpec = critMock.promptContexts.get('mission:wrapup-notice')
      assert.ok(wrapSpec, 'planning_critic must register mission:wrapup-notice context')
      assert.equal(wrapSpec.required, true, 'mission:wrapup-notice must set required: true')
      // Phase 0: Watchdog Stage-1 no longer intervenes on planning children
      // at all — the wrap-up notice stays empty (Critic soft guidance comes
      // from the 12-read budget / curator soft timer, never the Watchdog).
      assert.equal(wrapSpec.text(), '', 'Phase 0: watchdog must not populate wrap-up notice for planning_critic')
      critPending.resolve({
        stopReason: 'completed',
        structured: { verdict: 'APPROVE', summary: 'Ok', verified_paths: [], critical_findings: [], warnings: [], open_questions: [] },
      })
      await critPromise
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('armJobDeadline skips soft wrap-up timer for validator while keeping soft wrap-up timer for worker', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-arm-deadline-')
  try {
    const h = createWatchdogHarness({
      repoDir,
      stateDir,
      config: { workerTimeoutMs: 300_000, validatorTimeoutMs: 300_000 },
      stallWatchdogIntervalMs: 0,
    })
    try {
      const plan = await approveTwoWorktreePlan(h)
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1', 't2'] }, new AbortController().signal)
      const workerJob = [...plan.jobs].find(j => j.role === 'worker')
      assert.ok(workerJob.softTimer != null, 'worker >= 300s must arm softTimer steer')

      for (const j of [...plan.jobs]) {
        const fileRel = j.taskId === 't1' ? 'src/a.js' : 'src/b.js'
        writeFileSync(join(j.worktreeTop, fileRel), `export const ${j.taskId} = 99\n`, 'utf8')
        git(j.worktreeTop, 'add', fileRel)
        git(j.worktreeTop, 'commit', '-qm', `feat: ${j.taskId}`)
        h.pendingActivations.get(j.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
        await j.settled
      }
      await h.control.integrateTasks(h.leadAgent, {})

      await h.control.runValidator(
        h.leadAgent,
        { candidateReport: 'Ready for validation' },
        new AbortController().signal,
      )
      const valJob = [...plan.jobs].find(j => j.role === 'validator')
      assert.ok(valJob, 'validator job must be active')
      assert.equal(valJob.softTimer ?? null, null, 'validator must NOT arm softTimer (clean 0.4.6 zero-steer behavior)')

      // Even if watchdog detects stall on validator, it never calls steer()
      h.advanceNow(100_000)
      h.control.runStallWatchdogTick()
      const valMock = h.childMocks.get(valJob.childId)
      assert.equal(valMock.steers.length, 0, 'validator must never receive Watchdog steer()')

      h.pendingActivations.get(valJob.childId).resolve({
        stopReason: 'completed',
        structured: {
          verdict: 'PASS',
          summary: 'Verified clean',
          assertion_results: [{ id: 'A1', status: 'PASS', evidence: 'ok' }],
          issues: [],
        },
      })
      await valJob.settled
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
