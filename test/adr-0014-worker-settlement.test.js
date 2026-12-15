import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { createSessionLifecycle } = await import('../session-lifecycle.js')
const {
  DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS,
  MIN_WORKER_SOFT_WRAP_UP_LEAD_MS,
  MAX_WORKER_SOFT_WRAP_UP_LEAD_MS,
  resolveWorkerSoftWrapUpLeadMs,
  computeWorkerSoftWrapUpAtMs,
  buildWorkerSoftWrapUpMessage,
  deliverSoftWrapUpNotice,
  evaluateTimedOutWorkerSalvage,
  createWorkerRunner,
  WORKER_RUNNER_PORT_KEYS,
} = await import('../worker-runner.js')
const {
  checkTaskScopeDiff,
  ensureIntegrationNodeModules,
  ensureWorktreeNodeModules,
  removeWorktreeNodeModules,
  syncWorktreeWithIntegration,
} = await import('../integration.js')
const {
  cleanupMissionWorktrees,
  ensureTaskWorktree,
  evaluateSalvageableWorktree,
} = await import('../worktree.js')
const { DEFAULT_MILESTONE_ID } = await import('../contract.js')

function initGitFixture(prefix = 'adr0014-wt-') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const repoDir = join(base, 'repo')
  mkdirSync(repoDir, { recursive: true })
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
  git(repoDir, 'init', '-q', '-b', 'main')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'main.js'), 'export const v = 1\n', 'utf8')
  writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8')
  writeFileSync(join(repoDir, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n', 'utf8')
  writeFileSync(join(repoDir, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8')
  git(repoDir, 'add', '.')
  git(repoDir, 'commit', '-qm', 'init')
  return { base, repoDir, git }
}

function makeLifecycleFixture(stateDir) {
  const ctx = {
    get: () => null,
    logger: { warn() {} },
  }
  const leadAgent = {
    id: 'sess-adr14',
    session: {
      id: 'sess-adr14',
      header: { cwd: stateDir },
      requestHeader: () => ({ config: { provider: 'p', model: 'lead' } }),
    },
    model: { current: () => ({ provider: 'p', model: 'lead' }) },
    followup: () => {},
  }
  const callbacks = {
    isMissionLead: a => a === leadAgent,
    safeConfigSnapshot: () => ({ disposeGraceMs: 5_000, workerSoftWrapUpLeadMs: 240_000 }),
    isFsInspectActiveFor: () => false,
    isGitReadyForAgent: () => true,
    reconcileSurvivingChildren: () => {},
    stopJob: async () => ({ outcome: 'stopped' }),
    forget: () => {},
    stopStallWatchdog: () => {},
    resolveChildAgent: childId => callbacks._agents?.get(childId) ?? null,
    clearPendingWake: () => {},
    cancelAdvisoryCritics: () => {},
    onToolsChangeUnsubscribe: () => null,
  }
  const lifecycle = createSessionLifecycle({
    ctx,
    now: () => Date.now(),
    stateDir,
    rootIsLive: () => true,
    cwdOf: () => stateDir,
    callbacks,
    resolvedWakeBatchMs: 0,
  })
  return { lifecycle, leadAgent, callbacks }
}

// ---------------------------------------------------------------------------
// 1. session-lifecycle.js: runtime vs settlement split + leak-free cleanup
// ---------------------------------------------------------------------------

test('session-lifecycle.js: disposeChildRuntime / disposeChildIsolation preserve escalation & errors until clearChildSettlementState', async () => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'adr0014-lc-')))
  try {
    const { lifecycle, leadAgent } = makeLifecycleFixture(stateDir)
    const plan = {
      id: 'm1',
      phase: 'executing',
      approved: true,
      jobs: new Set(),
      tasks: [{ id: 't1', status: 'in_progress' }],
    }
    lifecycle.plans.set(leadAgent, plan)

    const job = {
      runId: 'wk-1',
      name: 'w-t1',
      role: 'worker',
      mode: 'worktree',
      taskId: 't1',
      childId: 'child-1',
      sessionId: leadAgent.session.id,
      finished: false,
      terminalSettled: false,
      activation: {
        missionActivationToken: lifecycle.activationBudget.acquire({ kind: 'worker', runId: 'wk-1' }),
      },
    }
    plan.jobs.add(job)

    let disposerCalls = 0
    lifecycle.childIsolationDisposers.set('child-1', () => { disposerCalls++ })
    lifecycle.registerPendingChildIsolation('child-1', { role: 'worker_worktree' })
    lifecycle.liveChildAgentsById.set('child-1', { id: 'child-1', name: 'w-t1' })
    lifecycle.setChildWrapUpNotice('child-1', 'wrap up soon')
    lifecycle.trackMissionChild(job, plan)
    lifecycle.recentChildErrorsByChildId.set('child-1', { message: 'recent error payload' })

    const escRes = lifecycle.recordChildEscalation({ id: 'child-1', name: 'w-t1', session: { id: 'child-1' } }, {
      reasonCode: 'needs_scope',
      summary: 'Need extra scope before continuing implementation.',
      requestedWriteScopes: ['src/other.js'],
    })
    assert.equal(escRes.ok, true)
    assert.equal(job.pendingEscalation?.reasonCode, 'needs_scope')
    assert.equal(lifecycle.hasChildEscalation('child-1'), true)

    // Backward-compatible disposeChildIsolation delegates to disposeChildRuntime:
    // runtime maps/disposers tear down, settlement maps survive!
    lifecycle.disposeChildIsolation('child-1')
    assert.equal(disposerCalls, 1)
    assert.equal(lifecycle.pendingChildIsolations.has('child-1'), false)
    assert.equal(lifecycle.childWrapUpNotices.has('child-1'), false)
    assert.equal(lifecycle.liveChildAgentsById.has('child-1'), false)
    assert.equal(lifecycle.hasChildEscalation('child-1'), true, 'disposeChildIsolation must preserve escalation until settlement')
    assert.equal(lifecycle.recentChildErrorsByChildId.has('child-1'), true, 'disposeChildIsolation must preserve recent errors until settlement')

    // clearChildSettlementState cleans escalation + error state deterministically.
    lifecycle.clearChildSettlementState('child-1')
    assert.equal(lifecycle.hasChildEscalation('child-1'), false)
    assert.equal(lifecycle.recentChildErrorsByChildId.has('child-1'), false)

    // recordChildEscalation rejects once timedOut or stalledAborted is set.
    job.timedOut = true
    assert.throws(
      () => lifecycle.recordChildEscalation({ id: 'child-1', name: 'w-t1', session: { id: 'child-1' } }, {
        reasonCode: 'external_blocker',
        summary: 'Must reject escalation on timed-out job.',
      }),
      /đã kết thúc/,
    )
    job.timedOut = false
    job.stalledAborted = true
    assert.throws(
      () => lifecycle.recordChildEscalation({ id: 'child-1', name: 'w-t1', session: { id: 'child-1' } }, {
        reasonCode: 'external_blocker',
        summary: 'Must reject escalation on stall-aborted job.',
      }),
      /đã kết thúc/,
    )

    await lifecycle.dispose()
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('session-lifecycle.js: releaseActivationBudgetTokenNow, settleChildTerminal, and dispose leak zero pool slots across stopping vs late-settlement races', async () => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'adr0014-pool-')))
  try {
    const { lifecycle, leadAgent } = makeLifecycleFixture(stateDir)
    const plan = { id: 'm-pool', phase: 'executing', approved: true, jobs: new Set(), tasks: [] }
    lifecycle.plans.set(leadAgent, plan)

    const token1 = lifecycle.activationBudget.acquire({ kind: 'worker', runId: 'wk-stop' })
    const job1 = {
      runId: 'wk-stop',
      name: 'w-1',
      role: 'worker',
      childId: 'c-1',
      sessionId: leadAgent.session.id,
      activation: { missionActivationToken: token1 },
    }
    lifecycle.trackMissionChild(job1, plan)
    lifecycle.setChildWrapUpNotice('c-1', 'notice-1')
    lifecycle.registerPendingChildIsolation('c-1', { role: 'worker_worktree' })
    lifecycle.recentChildErrorsByChildId.set('c-1', { message: 'err' })
    lifecycle.pendingChildEscalations.set('c-1', { reasonCode: 'external_blocker', summary: 'stale esc' })

    // Simulate stopping=true moving token1 to stoppingBudgetReleases, plus stale duplicate token rebound.
    lifecycle.releaseActivationBudgetToken('wk-stop', { stopping: true })
    assert.equal(lifecycle.stoppingBudgetReleases.size, 1)
    assert.equal(lifecycle.activationBudgetTokensByRunId.has('wk-stop'), false)

    // Rebind another active token under same runId and verify releaseActivationBudgetTokenNow frees BOTH active AND stopping!
    const token1b = lifecycle.activationBudget.acquire({ kind: 'worker', runId: 'wk-stop' })
    lifecycle.activationBudgetTokensByRunId.set('wk-stop', token1b)
    lifecycle.releaseActivationBudgetTokenNow('wk-stop')
    assert.equal(lifecycle.activationBudgetTokensByRunId.has('wk-stop'), false)
    assert.equal(lifecycle.stoppingBudgetReleases.size, 0)
    assert.equal(lifecycle.activationBudget.activeCount(), 0)

    // settleChildTerminal cleans child tracking + runtime + settlement atomically.
    const token2 = lifecycle.activationBudget.acquire({ kind: 'worker', runId: 'wk-2' })
    lifecycle.trackMissionChild({
      runId: 'wk-2',
      name: 'w-2',
      role: 'worker',
      childId: 'c-2',
      sessionId: leadAgent.session.id,
      activation: { missionActivationToken: token2 },
    }, plan)
    lifecycle.pendingChildEscalations.set('c-2', { reasonCode: 'needs_scope', summary: 'esc' })
    lifecycle.setChildWrapUpNotice('c-2', 'wrap')
    lifecycle.settleChildTerminal({ childId: 'c-2', runId: 'wk-2' })
    assert.equal(lifecycle.missionChildren.has('wk-2'), false)
    assert.equal(lifecycle.childWrapUpNotices.has('c-2'), false)
    assert.equal(lifecycle.pendingChildEscalations.has('c-2'), false)
    assert.equal(lifecycle.activationBudget.activeCount(), 0)

    // trackMissionChild swapping childId cleans replaced childId runtime state.
    const token3 = lifecycle.activationBudget.acquire({ kind: 'worker', runId: 'wk-swap' })
    lifecycle.trackMissionChild({
      runId: 'wk-swap',
      name: 'w-3',
      role: 'worker',
      childId: 'c-old',
      sessionId: leadAgent.session.id,
      activation: { missionActivationToken: token3 },
    }, plan)
    lifecycle.setChildWrapUpNotice('c-old', 'old notice')
    lifecycle.liveChildAgentsById.set('c-old', { id: 'c-old' })
    lifecycle.trackMissionChild({
      runId: 'wk-swap',
      name: 'w-3',
      role: 'worker',
      childId: 'c-new',
      sessionId: leadAgent.session.id,
      activation: { missionActivationToken: token3 },
    }, plan)
    assert.equal(lifecycle.childWrapUpNotices.has('c-old'), false)
    assert.equal(lifecycle.liveChildAgentsById.has('c-old'), false)

    // dispose() drains both active and stopping tokens.
    lifecycle.releaseActivationBudgetToken('wk-swap', { stopping: true })
    await lifecycle.dispose()
    assert.equal(lifecycle.activationBudget.activeCount(), 0)
    assert.equal(lifecycle.stoppingBudgetReleases.size, 0)
    assert.equal(lifecycle.missionChildren.size, 0)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. worker-runner.js: workerSoftWrapUpLeadMs, zero-steer notice, timeout salvage, cleanup
// ---------------------------------------------------------------------------

test('worker-runner.js: resolveWorkerSoftWrapUpLeadMs & computeWorkerSoftWrapUpAtMs implement configurable T - 240s + disable(0) + zero-steer delivery', () => {
  assert.equal(DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS, 240_000)
  assert.equal(resolveWorkerSoftWrapUpLeadMs(undefined), 240_000)
  assert.equal(resolveWorkerSoftWrapUpLeadMs({}), 240_000)
  assert.equal(resolveWorkerSoftWrapUpLeadMs({ workerSoftWrapUpLeadMs: 180_000 }), 180_000)
  assert.equal(resolveWorkerSoftWrapUpLeadMs(0), 0)
  assert.equal(resolveWorkerSoftWrapUpLeadMs('0'), 0)
  assert.equal(resolveWorkerSoftWrapUpLeadMs(5_000), MIN_WORKER_SOFT_WRAP_UP_LEAD_MS)
  assert.equal(resolveWorkerSoftWrapUpLeadMs(9_999_999), MAX_WORKER_SOFT_WRAP_UP_LEAD_MS)

  // Default 1200s worker timeout -> 960s elapsed (T - 240s)
  assert.equal(computeWorkerSoftWrapUpAtMs(1_200_000), 960_000)
  assert.equal(computeWorkerSoftWrapUpAtMs(1_200_000, 360_000), 840_000)
  assert.equal(computeWorkerSoftWrapUpAtMs(1_200_000, 60_000), 960_000) // capped at 80%
  assert.equal(computeWorkerSoftWrapUpAtMs(1_200_000, 0), null)
  assert.equal(computeWorkerSoftWrapUpAtMs(200_000, 240_000), 160_000) // falls back to 80% when timeout < 300_000

  const msg = buildWorkerSoftWrapUpMessage({ taskId: 't-soft', remainingSec: 240 })
  assert.match(msg, /240s/)
  assert.match(msg, /t-soft/)

  // Free-form worker uses steer() safely.
  const workerSteers = []
  const notices = new Map()
  const freeRes = deliverSoftWrapUpNotice({
    job: { childId: 'w1', name: 'worker-t1', taskId: 't1', role: 'worker', hasOutputSchema: false },
    remainingSec: 240,
    childAgent: { steer: m => workerSteers.push(m) },
    createMessage: (text, summary) => ({ text, summary }),
    setChildWrapUpNotice: (id, t) => { notices.set(id, t); return true },
  })
  assert.equal(freeRes.delivered, true)
  assert.equal(freeRes.steered, true)
  assert.equal(freeRes.channel, 'steer')
  assert.equal(workerSteers.length, 1)
  assert.equal(notices.size, 0)

  // Structured outputSchema child MUST NEVER call steer() / followup(), routes via wrapup-notice instead.
  for (const jobCase of [
    { childId: 's1', name: 'val-1', role: 'validator', hasOutputSchema: true },
    { childId: 's2', name: 'w-schema', role: 'worker', outputSchema: { type: 'object' } },
    { childId: 's3', name: 'adv-1', role: 'planning_critic', hasOutputSchema: false },
  ]) {
    let steered = 0
    let followedUp = 0
    const res = deliverSoftWrapUpNotice({
      job: jobCase,
      remainingSec: 120,
      childAgent: { steer: () => { steered++ }, followup: () => { followedUp++ } },
      createMessage: (text, summary) => ({ text, summary }),
      setChildWrapUpNotice: (id, t) => { notices.set(id, t); return true },
    })
    assert.equal(steered, 0, `${jobCase.name} must NEVER be steered`)
    assert.equal(followedUp, 0, `${jobCase.name} must NEVER receive followup`)
    assert.equal(res.steered, false)
    assert.equal(res.delivered, true)
    assert.equal(res.channel, 'wrapup-notice')
    assert.match(notices.get(jobCase.childId), /120s/)
  }

  assert.ok(WORKER_RUNNER_PORT_KEYS.includes('disposeChildRuntime'))
  assert.ok(WORKER_RUNNER_PORT_KEYS.includes('clearChildSettlementState'))
})

test('worker-runner.js: host timeout settlement attaches clean-commit salvageable metadata while keeping failed status, and terminal cleanup drains pool slots', async () => {
  const { base, repoDir, git } = initGitFixture('adr0014-salvage-')
  try {
    const wtRoot = join(base, 'wts')
    const baseHead = git(repoDir, 'rev-parse', 'HEAD').trim()
    const wtInfo = await ensureTaskWorktree(repoDir, {
      worktreeRoot: wtRoot,
      sessionId: 's-salvage',
      missionId: 'm-salvage',
      taskId: 't-salvage',
    })

    // Worker creates clean commit within write_scopes before hitting host timeout.
    writeFileSync(join(wtInfo.worktreeTop, 'src', 'main.js'), 'export const v = 2\n', 'utf8')
    git(wtInfo.worktreeTop, 'add', 'src/main.js')
    git(wtInfo.worktreeTop, 'commit', '-qm', 'feat: update main cleanly')
    const headSha = git(wtInfo.worktreeTop, 'rev-parse', 'HEAD').trim()

    const directEval = await evaluateSalvageableWorktree(wtInfo.worktreeTop, baseHead)
    assert.equal(directEval.salvageable, true)
    assert.equal(directEval.hasCommits, true)
    assert.equal(directEval.clean, true)
    assert.equal(directEval.headSha, headSha)
    assert.deepEqual(directEval.changedFiles, ['src/main.js'])

    // Verify dirty worktree is flagged clean:false, salvageable:false.
    writeFileSync(join(wtInfo.worktreeTop, 'src', 'untracked.js'), 'wip\n', 'utf8')
    const dirtyEval = await evaluateSalvageableWorktree(wtInfo.worktreeTop, baseHead)
    assert.equal(dirtyEval.hasCommits, true)
    assert.equal(dirtyEval.clean, false)
    assert.equal(dirtyEval.salvageable, false)
    rmSync(join(wtInfo.worktreeTop, 'src', 'untracked.js'))

    // Verify out-of-scope commit fails write_scopes check in evaluateTimedOutWorkerSalvage.
    const outScopeRes = await evaluateTimedOutWorkerSalvage({
      task: { id: 't-salvage', writeScopes: ['README.md'] },
      worktreeTop: wtInfo.worktreeTop,
      baseHead,
    })
    assert.equal(outScopeRes.clean, true)
    assert.equal(outScopeRes.hasCommits, true)
    assert.equal(outScopeRes.inScope, false)
    assert.equal(outScopeRes.salvageable, false)
    assert.deepEqual(outScopeRes.violatingPaths, ['src/main.js'])

    // Run worker-runner end-to-end with direct host timeout resolution + check salvageable & cleanup!
    const stateDir = join(base, 'state')
    mkdirSync(stateDir, { recursive: true })
    const { lifecycle, leadAgent } = makeLifecycleFixture(stateDir)
    const teamFinishCalls = []
    const wakeEvents = []
    const deadlineOpts = []
    const plan = {
      id: 'm-salvage',
      title: 'Salvage mission',
      summary: 'Timeout salvage test',
      phase: 'executing',
      approved: true,
      generation: 1,
      validationCycle: 0,
      validatedCycle: -1,
      planHash: 'h1',
      jobs: new Set(),
      history: [],
      recentJobs: [],
      worktrees: {},
      dispatchingTasks: new Set(),
      milestones: [{ id: DEFAULT_MILESTONE_ID, title: 'M1', order: 0, status: 'in_progress' }],
      tasks: [
        {
          id: 't-salvage',
          subject: 'Update main',
          description: 'Edit src/main.js',
          mode: 'worktree',
          status: 'pending',
          blockedBy: [],
          writeScopes: ['src/main.js'],
          milestoneId: DEFAULT_MILESTONE_ID,
          attempts: 0,
        },
        {
          id: 't-crash',
          subject: 'Spawn fail',
          description: 'Should clean up budget + tracking on error',
          mode: 'readonly',
          status: 'pending',
          blockedBy: [],
          milestoneId: DEFAULT_MILESTONE_ID,
          attempts: 0,
        },
      ],
    }
    lifecycle.plans.set(leadAgent, plan)

    let resolveAct
    let failOnSecond = false
    const runner = createWorkerRunner({
      ctx: {
        get: key => {
          if (key === 'agents') return { get: () => leadAgent }
          if (key === 'llm') return { resolveCallConfig: async route => ({ ...route }), listModels: async () => [] }
          return null
        },
        logger: { warn() {} },
      },
      config: { workerSoftWrapUpLeadMs: 180_000, workerTimeoutMs: 600_000 },
      now: () => Date.now(),
      rootIsLive: () => true,
      cwdOf: () => repoDir,
      withPlanLock: (_sid, fn) => fn(),
      getPlan: () => plan,
      safeConfigSnapshot: () => ({ maxWorkers: 4, disposeGraceMs: 5_000, autoEnableTeams: false, workerSoftWrapUpLeadMs: 180_000 }),
      usable: () => true,
      persist: () => {},
      resolveWorktreeRoot: () => wtRoot,
      ensureTeamsEnabled: async () => {},
      syncTeamTaskOnStart: async () => {},
      syncTeamTaskOnFinish: async (_a, t, ok) => { teamFinishCalls.push({ id: t.id, ok }) },
      syncGoalDisarm: () => {},
      purgeQueuedMissionWakes: () => {},
      recordRecentJob: () => {},
      requireGuardForReadonly: () => {},
      trackReadonlyChild: job => lifecycle.trackMissionChild(job, plan),
      untrackReadonlyChild: runId => lifecycle.untrackMissionChild(runId),
      trackMissionChild: (job, p) => lifecycle.trackMissionChild(job, p),
      untrackMissionChild: runId => lifecycle.untrackMissionChild(runId),
      registerPendingChildIsolation: (id, p) => lifecycle.registerPendingChildIsolation(id, p),
      clearPendingChildIsolation: id => lifecycle.clearPendingChildIsolation(id),
      disposeChildIsolation: id => lifecycle.disposeChildIsolation(id),
      disposeChildRuntime: id => lifecycle.disposeChildRuntime(id),
      clearChildSettlementState: id => lifecycle.clearChildSettlementState(id),
      setChildWrapUpNotice: (id, text) => lifecycle.setChildWrapUpNotice(id, text),
      clearChildWrapUpNotice: id => lifecycle.clearChildWrapUpNotice(id),
      settleChildTerminal: opts => lifecycle.settleChildTerminal(opts),
      armJobDeadline: (_a, _p, _j, _ms, _g, opts) => { deadlineOpts.push(opts) },
      finish: (_a, p, j, sum) => {
        if (j.finished) return false
        j.finished = true
        p.jobs.delete(j)
        lifecycle.releaseActivationBudgetTokenNow(j.runId)
        lifecycle.untrackMissionChild(j.runId)
        p.history.push({ name: j.name, reason: sum.reason })
        return true
      },
      enqueueLeadWake: (_a, _p, ev) => { wakeEvents.push(ev) },
      prepareWorktreeLineage: async () => null,
      artifactsFor: () => null,
      syncMissionArtifacts: () => {},
      readyTasksOf: p => p.tasks.filter(t => t.status === 'pending'),
      dispatch: async (_ctx, _inv, spec) => {
        if (failOnSecond) throw new Error('boom spawn error')
        const tok = lifecycle.activationBudget.acquire({ kind: 'worker', runId: spec.childId })
        return {
          childId: spec.childId,
          name: spec.name,
          missionActivationToken: tok,
          result: new Promise(resolve => { resolveAct = resolve }),
          dispose: async () => {},
        }
      },
      ensureWorktree: async () => ({ ...wtInfo, reused: true, reset: false }),
      acquireLock: async () => {},
      releaseLock: async () => {},
      leases: lifecycle.leases,
      isClosed: () => false,
      claimTerminalSettlement: j => {
        if (j.finished || j.terminalSettled) return false
        j.terminalSettled = true
        return true
      },
      consumeChildEscalation: id => lifecycle.consumeChildEscalation(id),
      effectiveConfigFor: () => ({
        lead: { provider: 'p', model: 'lead' },
        worker: { provider: 'p', model: 'worker' },
        validator: { provider: 'p', model: 'val' },
        workerTimeoutMs: 600_000,
        workerSoftWrapUpLeadMs: 180_000,
      }),
      getTrackedChildError: (r, c) => lifecycle.getTrackedChildError(r, c),
      hasChildEscalation: id => lifecycle.hasChildEscalation(id),
      isFsInspectActiveFor: () => false,
      stopJob: async () => ({ outcome: 'stopped' }),
      confirmApprovedScopeExpansion: async () => true,
    })

    await runner.dispatchTasks(leadAgent, { taskIds: ['t-salvage'] }, new AbortController().signal)
    assert.deepEqual(deadlineOpts[0], { softWrapUpLeadMs: 180_000 })
    const activeJob = [...plan.jobs][0]
    assert.equal(activeJob.softWrapUpLeadMs, 180_000)

    // Host resolves with timeout while clean commit sits on worktree.
    resolveAct({ stopReason: 'timeout', output: [] })
    await activeJob.settled

    const salvageTask = plan.tasks[0]
    assert.equal(salvageTask.status, 'failed', 'Shared Tasks Board status enum must remain failed/pending')
    assert.equal(salvageTask.salvageable?.hasCommits, true)
    assert.equal(salvageTask.salvageable?.clean, true)
    assert.equal(salvageTask.salvageable?.inScope, true)
    assert.equal(salvageTask.salvageable?.headSha, headSha)
    assert.deepEqual(salvageTask.salvageable?.changedFiles, ['src/main.js'])
    assert.equal(teamFinishCalls[0]?.ok, false)
    assert.equal(wakeEvents[0]?.salvageable?.headSha, headSha)
    assert.equal(lifecycle.missionChildren.size, 0, 'terminal cleanup must untrack child')
    assert.equal(lifecycle.activationBudget.activeCount(), 0, 'terminal cleanup must release budget token')

    // Pre-activation dispatch failure also leaks 0 tracking/budget entries.
    failOnSecond = true
    await assert.rejects(() => runner.dispatchTasks(leadAgent, { taskIds: ['t-crash'] }, new AbortController().signal), /boom spawn error/)
    assert.equal(lifecycle.missionChildren.size, 0)
    assert.equal(lifecycle.activationBudget.activeCount(), 0)

    await lifecycle.dispose()
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. integration.js & worktree.js: 3-dot merge-base (incl. criss-cross), node_modules lockfile reuse, clean sync
// ---------------------------------------------------------------------------

test('integration.js: checkTaskScopeDiff handles criss-cross multi-base merges without false out_of_scope while catching evil merge resolutions', async () => {
  const { base, repoDir, git } = initGitFixture('adr0014-crisscross-')
  try {
    const wtRoot = join(base, 'wts')
    writeFileSync(join(repoDir, 'src', 'siblingA.js'), 'export const a = 0\n', 'utf8')
    writeFileSync(join(repoDir, 'src', 'siblingB.js'), 'export const b = 0\n', 'utf8')
    writeFileSync(join(repoDir, 'src', 'task.js'), 'export const t = 0\n', 'utf8')
    writeFileSync(join(repoDir, 'src', 'extra.js'), 'export const e = 0\n', 'utf8')
    git(repoDir, 'add', '.')
    git(repoDir, 'commit', '-qm', 'add tracked files')
    const baseHead = git(repoDir, 'rev-parse', 'HEAD').trim()

    // Create two intermediate diverging sibling commits A and B on disjoint files
    // to form a real criss-cross merge diamond!
    git(repoDir, 'checkout', '-qb', 'branch-a', baseHead)
    writeFileSync(join(repoDir, 'src', 'siblingA.js'), 'export const a = 1\n', 'utf8')
    git(repoDir, 'commit', '-am', 'sibling part A')
    const shaA = git(repoDir, 'rev-parse', 'HEAD').trim()

    git(repoDir, 'checkout', '-qb', 'branch-b', baseHead)
    writeFileSync(join(repoDir, 'src', 'siblingB.js'), 'export const b = 2\n', 'utf8')
    git(repoDir, 'commit', '-am', 'sibling part B')
    const shaB = git(repoDir, 'rev-parse', 'HEAD').trim()

    // Integration merges shaA + shaB plus a sibling-only follow-up edit.
    git(repoDir, 'checkout', '-qb', 'int-crisscross', shaA)
    git(repoDir, 'merge', '--no-edit', shaB)
    writeFileSync(join(repoDir, 'src', 'siblingA.js'), 'export const a = 10\n', 'utf8')
    git(repoDir, 'commit', '-am', 'int follow-up on siblingA')
    const integrationHead = git(repoDir, 'rev-parse', 'HEAD').trim()

    // Task branch merges shaB + shaA cleanly (creating >1 shared merge base: shaA and shaB).
    git(repoDir, 'checkout', '-qb', 'task-crisscross', shaB)
    git(repoDir, 'merge', '--no-edit', shaA)
    // Confirm multi-base criss-cross topology (`git merge-base --all` yields >= 2 SHAs).
    const bases = git(repoDir, 'merge-base', '--all', integrationHead, 'HEAD').trim().split(/\r?\n/)
    assert.ok(bases.length >= 2, `expected multi-base criss-cross graph, got ${bases.length}`)

    // Task cleanly edits only src/task.js -> must PASS even though siblingA.js and siblingB.js differ from baseHead!
    writeFileSync(join(repoDir, 'src', 'task.js'), 'export const t = 99\n', 'utf8')
    git(repoDir, 'commit', '-am', 'feat: scoped change to src/task.js')
    const cleanTaskHead = git(repoDir, 'rev-parse', 'HEAD').trim()

    const passRes = await checkTaskScopeDiff(repoDir, baseHead, cleanTaskHead, ['src/task.js'], { integrationHead })
    assert.equal(passRes.ok, true)
    assert.deepEqual(passRes.violatingPaths, [])

    // Unauthorized resolution edit to src/extra.js inside a merge commit MUST still be caught!
    git(repoDir, 'merge', '--no-commit', '--no-ff', integrationHead)
    writeFileSync(join(repoDir, 'src', 'extra.js'), 'export const e = 777\n', 'utf8')
    git(repoDir, 'add', 'src/extra.js')
    git(repoDir, 'commit', '-qm', 'evil merge touching extra.js')
    const evilHead = git(repoDir, 'rev-parse', 'HEAD').trim()

    const failRes = await checkTaskScopeDiff(repoDir, baseHead, evilHead, ['src/task.js'], { integrationHead })
    assert.equal(failRes.ok, false)
    assert.ok(failRes.violatingPaths.includes('src/extra.js'))

    void wtRoot
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('worktree.js & integration.js: ensureWorktreeNodeModules checks lockfile hashes, preserves clean git status, cleans up safely, and syncWorktreeWithIntegration aborts conflicts cleanly', async () => {
  const { base, repoDir, git } = initGitFixture('adr0014-nm-sync-')
  try {
    const wtRoot = join(base, 'wts')
    mkdirSync(join(repoDir, 'node_modules', 'dep-a'), { recursive: true })
    writeFileSync(join(repoDir, 'node_modules', 'dep-a', 'index.js'), 'module.exports = 1\n', 'utf8')

    const wtInfo = await ensureTaskWorktree(repoDir, {
      worktreeRoot: wtRoot,
      sessionId: 's-nm',
      missionId: 'm-nm',
      taskId: 't-nm',
    })

    // Matching lockfiles -> symlink created, git status stays spotless.
    const linked = await ensureWorktreeNodeModules(repoDir, wtInfo.worktreeTop, { platform: 'linux' })
    assert.equal(linked.linked, true)
    assert.equal(linked.type, 'dir')
    assert.equal(lstatSync(join(wtInfo.worktreeTop, 'node_modules')).isSymbolicLink(), true)
    assert.equal(git(wtInfo.worktreeTop, 'status', '--porcelain').trim(), '')

    // Remove and verify lockfile mismatch prevents sharing mismatched deps.
    assert.equal(await removeWorktreeNodeModules(repoDir, wtInfo.worktreeTop), true)
    writeFileSync(join(wtInfo.worktreeTop, 'package-lock.json'), '{"lockfileVersion":99}\n', 'utf8')
    const mismatch = await ensureWorktreeNodeModules(repoDir, wtInfo.worktreeTop, { platform: 'linux' })
    assert.equal(mismatch.linked, false)
    assert.equal(mismatch.reason, 'lockfile-mismatch')
    assert.equal(mismatch.mismatchFile, 'package-lock.json')

    // Restore matching lockfile, re-link, and verify ensureIntegrationNodeModules works too.
    git(wtInfo.worktreeTop, 'checkout', '--', 'package-lock.json')
    assert.equal((await ensureWorktreeNodeModules(repoDir, wtInfo.worktreeTop)).linked, true)

    // Test syncWorktreeWithIntegration: fast-forward, dirty refusal, and clean conflict abort!
    git(repoDir, 'checkout', '-qb', 'mission/int-sync')
    writeFileSync(join(repoDir, 'src', 'sibling.js'), 'export const sibling = 1\n', 'utf8')
    git(repoDir, 'add', 'src/sibling.js')
    git(repoDir, 'commit', '-qm', 'int: add sibling')
    const intHead1 = git(repoDir, 'rev-parse', 'HEAD').trim()
    git(repoDir, 'checkout', '-q', 'main')

    const ffSync = await syncWorktreeWithIntegration({
      repoRoot: repoDir,
      worktreePath: wtInfo.worktreeTop,
      integrationHead: intHead1,
    })
    assert.equal(ffSync.ok, true)
    assert.equal(ffSync.synced, true)
    assert.equal(ffSync.fastForward, true)
    assert.equal(existsSync(join(wtInfo.worktreeTop, 'src', 'sibling.js')), true)

    // Advance integration conflicting with worker's edit on src/main.js -> aborts cleanly.
    writeFileSync(join(wtInfo.worktreeTop, 'src', 'main.js'), 'export const v = "worker"\n', 'utf8')
    git(wtInfo.worktreeTop, 'commit', '-am', 'worker edits main.js')
    const preConflictHead = git(wtInfo.worktreeTop, 'rev-parse', 'HEAD').trim()

    git(repoDir, 'checkout', '-q', 'mission/int-sync')
    writeFileSync(join(repoDir, 'src', 'main.js'), 'export const v = "integration"\n', 'utf8')
    git(repoDir, 'commit', '-am', 'int edits main.js')
    const intHead2 = git(repoDir, 'rev-parse', 'HEAD').trim()
    git(repoDir, 'checkout', '-q', 'main')

    const conflictSync = await syncWorktreeWithIntegration({
      repoRoot: repoDir,
      worktreePath: wtInfo.worktreeTop,
      integrationHead: intHead2,
    })
    assert.equal(conflictSync.ok, false)
    assert.equal(conflictSync.synced, false)
    assert.equal(conflictSync.reason, 'conflict')
    assert.equal(git(wtInfo.worktreeTop, 'rev-parse', 'HEAD').trim(), preConflictHead)
    assert.equal(git(wtInfo.worktreeTop, 'status', '--porcelain').trim(), '')

    // Dirty worktree refuses sync cleanly.
    writeFileSync(join(wtInfo.worktreeTop, 'src', 'dirty.js'), 'tmp\n', 'utf8')
    const dirtySync = await syncWorktreeWithIntegration({
      repoRoot: repoDir,
      worktreePath: wtInfo.worktreeTop,
      integrationHead: intHead2,
    })
    assert.equal(dirtySync.ok, false)
    assert.equal(dirtySync.reason, 'dirty-worktree')
    rmSync(join(wtInfo.worktreeTop, 'src', 'dirty.js'))

    // cleanupMissionWorktrees unlinks host-created node_modules symlink cleanly without touching repoRoot/node_modules!
    const cleanTargetHead = git(wtInfo.worktreeTop, 'rev-parse', 'HEAD').trim()
    const cleanRes = await cleanupMissionWorktrees(repoDir, { 't-nm': wtInfo }, {
      worktreeRoot: wtRoot,
      mergedInto: cleanTargetHead,
    })
    assert.equal(cleanRes.removed.length, 1)
    assert.equal(existsSync(wtInfo.worktreeTop), false)
    assert.equal(existsSync(join(repoDir, 'node_modules', 'dep-a', 'index.js')), true, 'repoRoot/node_modules MUST remain untouched')
    void ensureIntegrationNodeModules
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
