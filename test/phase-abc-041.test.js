import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const {
  apply,
  createController,
  missionProjectionDefinition,
  LIVE_ACTIVITY_ROUTE,
  ARTIFACT_ROUTE,
  resolveArtifactPath,
  readArtifact,
} = await import('../index.js')
const { createMissionArtifacts } = await import('../artifacts.js')
const {
  assertReportPathContained,
  checkMissionLeadTool,
  checkPlanningTool,
  checkReadonlyTool,
  checkRuntimeProtectedTool,
  checkUserTestingTool,
  inspectUserTestingShellCommand,
} = await import('../guard.js')
const {
  INTEGRATION_TASK_STATUS,
  checkTaskScopeDiff,
  ensureIntegrationNodeModules,
  ensureIntegrationWorktree,
  inspectMissionIntegration,
  retireIntegrationWorktree,
} = await import('../integration.js')
const {
  cleanupMissionWorktrees,
  ensureTaskWorktree,
  inspectUnmergedWorktrees,
} = await import('../worktree.js')
const { normalizePlanContract } = await import('../contract.js')
const { serializePlan, hydratePlan, migrateSnapshot } = await import('../state.js')
const { buildMissionWireView } = await import('../projection.js')
const { registerMissionTools } = await import('../tools.js')

const leadRoute = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-lead' }
const workerRoute = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-worker' }
const validatorRoute = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-validator' }

function makeGitRepo(prefix = 'mission-041-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const main = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(main, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const git = (cwd, ...args) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim()
  git(main, 'init', '-q', '-b', 'main')
  git(main, 'config', 'user.email', 'test@example.com')
  git(main, 'config', 'user.name', 'Test')
  writeFileSync(join(main, 'README.md'), '# Repo\n', 'utf8')
  writeFileSync(join(main, 'a.txt'), 'alpha\n', 'utf8')
  writeFileSync(join(main, 'b.txt'), 'beta\n', 'utf8')
  writeFileSync(join(main, '.gitignore'), 'node_modules/\npnpm-lock.yaml\n.eslintcache\n*.tsbuildinfo\n.vitest/\nlocal.db\nsecret.env\n', 'utf8')
  git(main, 'add', '.')
  git(main, 'commit', '-q', '-m', 'init')
  return { base, main, stateDir, git }
}

function makeHarness({
  repoDir,
  stateDir,
  config = {},
  sessionId = 'sess-041',
  maxValidationRounds = 3,
  withGoal = true,
  withTeams = true,
  withInbox = true,
  spillRoot = null,
} = {}) {
  const sentFollowups = []
  const inboxQueue = []
  const inboxRemoved = []
  const nextAnswers = []
  const pendingActivations = new Map()
  const createdTeamTasks = []
  const teamUpdates = []
  const goalCalls = []
  const projectionRecords = []
  const childAgents = new Map()
  let goalState = null
  let teamEnabled = true
  let teamSeq = 0

  const session = {
    id: sessionId,
    requestHeader: () => ({ config: leadRoute }),
    appendPluginRecord: (type, data) => {
      projectionRecords.push({ type, data })
    },
  }
  const agent = {
    id: sessionId,
    session,
    model: {
      current: () => leadRoute,
      select: () => {},
    },
    followup: msg => {
      sentFollowups.push(msg)
      if (withInbox) inboxQueue.push(msg)
    },
    ...(withInbox ? {
      inbox: {
        get nextTurn() { return [...inboxQueue] },
        remove(id) {
          const idx = inboxQueue.findIndex(m => m?.id === id)
          if (idx === -1) return false
          inboxQueue.splice(idx, 1)
          inboxRemoved.push(id)
          return true
        },
      },
    } : {}),
  }

  const goals = {
    get: () => goalState,
    create: (_a, { objective, maxGoalRounds }) => {
      goalState = { id: 'goal-1', revision: 1, phase: 'active', activation: 'armed', objective, maxGoalRounds, roundsStarted: 0 }
      goalCalls.push({ op: 'create' })
      return goalState
    },
    edit: (_a, _ref, patch) => {
      goalState = { ...goalState, ...patch, revision: (goalState?.revision ?? 0) + 1 }
      goalCalls.push({ op: 'edit', patch })
      return goalState
    },
    disarm: () => {
      if (goalState) goalState = { ...goalState, activation: 'disarmed' }
      goalCalls.push({ op: 'disarm' })
    },
    resume: () => {
      if (goalState) goalState = { ...goalState, phase: 'active', activation: 'armed', revision: goalState.revision + 1 }
      goalCalls.push({ op: 'resume' })
    },
    pause: () => {
      if (goalState) goalState = { ...goalState, phase: 'paused', activation: 'disarmed', revision: goalState.revision + 1 }
      goalCalls.push({ op: 'pause' })
    },
    block: (_a, _ref, info) => {
      if (goalState) goalState = { ...goalState, phase: 'blocked', activation: 'disarmed', blocked: info, revision: goalState.revision + 1 }
      goalCalls.push({ op: 'block', info })
    },
    complete: () => {
      if (goalState) goalState = { ...goalState, phase: 'complete', activation: 'disarmed', revision: goalState.revision + 1 }
      goalCalls.push({ op: 'complete' })
    },
    clear: () => {
      goalState = null
      goalCalls.push({ op: 'clear' })
    },
  }

  const teams = {
    isEnabled: () => teamEnabled,
    setEnabled: async (_a, next) => { teamEnabled = Boolean(next) },
    createTask: async (_a, spec) => {
      const created = { id: `tt-${++teamSeq}`, revision: 1, ...spec }
      createdTeamTasks.push(created)
      return created
    },
    getTask: (_a, id) => createdTeamTasks.find(t => t.id === id) ?? { id, revision: 1 },
    updateTask: async (_a, update) => {
      teamUpdates.push(update)
      const existing = createdTeamTasks.find(t => t.id === update.taskId)
      if (existing) existing.revision++
      return existing
    },
  }

  const userQuestions = {
    ask: async payload => {
      const next = nextAnswers.shift()
      if (!next) throw Object.assign(new Error('no answer queued'), { code: 'ASK_CANCELLED' })
      return typeof next === 'function' ? next(payload) : next
    },
  }

  const dispatch = async (_ctx, _parent, opts) => {
    let resolveDone
    let rejectDone
    const result = new Promise((res, rej) => { resolveDone = res; rejectDone = rej })
    const childId = opts.childId ?? `child-${opts.name}`
    const steers = []
    childAgents.set(childId, {
      id: childId,
      name: opts.name,
      session: { id: childId },
      steer: msg => steers.push(msg),
    })
    const rec = {
      opts,
      childId,
      steers,
      disposed: false,
      resolve: val => resolveDone(val),
      reject: err => rejectDone(err),
    }
    pendingActivations.set(opts.name, rec)
    return {
      name: opts.name,
      childId,
      result,
      dispose: async () => { rec.disposed = true },
    }
  }

  const services = {
    agents: {
      get: id => (id === sessionId ? agent : childAgents.get(id)),
    },
    subagents: {
      rootOf: a => (a === agent ? agent : undefined),
      interrupt: () => {},
    },
    workingDirectory: { get: () => repoDir },
    userQuestions,
    ...(withGoal ? { goals } : {}),
    ...(withTeams ? { agentTeams: teams } : {}),
    ...(spillRoot ? { spillStore: { root: spillRoot } } : {}),
    llm: {
      resolveCallConfig: async route => ({ ...route }),
      listModels: async () => [
        { id: leadRoute.model, name: 'Lead' },
        { id: workerRoute.model, name: 'Worker' },
        { id: validatorRoute.model, name: 'Validator' },
      ],
    },
  }

  const ctx = {
    get: name => services[name],
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
  }

  const fullConfig = {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    validatorMode: 'single',
    maxWorkers: 4,
    maxPlanCriticRounds: 0,
    ...config,
  }
  const control = createController(ctx, fullConfig, {
    dispatch,
    stateDir,
    maxValidationRounds,
    wakeBatchMs: 0,
  })
  control.markGuardInstalled()

  return {
    ctx,
    agent,
    control,
    sentFollowups,
    inboxQueue,
    inboxRemoved,
    nextAnswers,
    pendingActivations,
    createdTeamTasks,
    teamUpdates,
    goalCalls,
    projectionRecords,
    childAgents,
    getGoal: () => goalState,
  }
}

async function settleJobs(plan, trigger) {
  const jobs = [...plan.jobs]
  trigger(jobs)
  await Promise.allSettled(jobs.map(j => j.settled).filter(Boolean))
  await new Promise(r => setImmediate(r))
}

// ---------------------------------------------------------------------------
// Phase A.1: Artifact route `name: null` & `kind: 'plan_version'`
// ---------------------------------------------------------------------------
test('Phase A.1: resolveArtifactPath & readArtifact accept name:null and kind:plan_version while refusing traversal & symlinks', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mission-a1-'))
  try {
    const artifacts = createMissionArtifacts({ stateDir, sessionId: 's-a1' })
    const plan = {
      id: 'm-a1',
      title: 'Snapshot Demo',
      objective: 'Test snapshots',
      summary: 'Survey summary',
      approved: true,
      approvedAt: '2026-12-08T00:00:00.000Z',
      planVersion: 1,
      planHash: 'abc123def456',
      validationMode: 'dual',
      milestones: [{ id: 'M1', title: 'Core', description: 'Build core', order: 0, status: 'active' }],
      validationContract: [{ id: 'A1', description: 'Must pass', milestoneId: 'M1', verifier: 'both', required: true }],
      tasks: [{ id: 't1', subject: 'Do it', description: 'Full details', mode: 'readonly', milestoneId: 'M1', blockedBy: [], writeScopes: [], assertionIds: ['A1'] }],
    }
    artifacts.syncPlan(plan)
    artifacts.writePlanVersionSnapshot(plan, { version: 1 })

    // Both omitted name and explicit null work for fixed single-file kinds.
    for (const kind of ['plan', 'contract', 'tasks']) {
      assert.equal(readArtifact(stateDir, { sessionId: 's-a1', kind }).ok, true)
      assert.equal(readArtifact(stateDir, { sessionId: 's-a1', kind, name: null }).ok, true)
      assert.equal(resolveArtifactPath(stateDir, { sessionId: 's-a1', kind, name: 'extra.md' }), null)
    }

    // plan_version allows strict plan-v<N>.md only.
    const pv = readArtifact(stateDir, { sessionId: 's-a1', kind: 'plan_version', name: 'plan-v1.md' })
    assert.equal(pv.ok, true)
    assert.match(pv.value.text, /Kế hoạch Mission \(v1\): Snapshot Demo/)
    assert.match(pv.value.text, /Build core/)
    assert.equal(resolveArtifactPath(stateDir, { sessionId: 's-a1', kind: 'plan_version', name: 'plan.md' }), null)
    assert.equal(resolveArtifactPath(stateDir, { sessionId: 's-a1', kind: 'plan_version', name: '../plan-v1.md' }), null)
    assert.equal(resolveArtifactPath(stateDir, { sessionId: 's-a1', kind: 'plan_version', name: 'plan-v12345.md' }), null)

    // Symlink planted as plan-v2.md is refused.
    const outside = join(stateDir, 'outside.md')
    writeFileSync(outside, 'secret', 'utf8')
    symlinkSync(outside, join(artifacts.dir, 'plan-v2.md'))
    assert.equal(readArtifact(stateDir, { sessionId: 's-a1', kind: 'plan_version', name: 'plan-v2.md' }).ok, false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase A.2: Wakeup storm elimination (syncGoalDisarm + inbox coalescing/purge)
// ---------------------------------------------------------------------------
test('Phase A.2: dispatch/validate disarm Goal, inbox coalesces unread notices, and completeMission purges stale wakes', async () => {
  const { base, main, stateDir } = makeGitRepo('mission-a2-')
  const h = makeHarness({ repoDir: main, stateDir })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'Wakeup storm test', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.control.proposePlan(h.agent, {
      title: 'Wakeup Storm',
      summary: '2 readonly tasks',
      tasks: [
        { id: 't1', subject: 'Task 1', description: 'Desc 1', mode: 'readonly' },
        { id: 't2', subject: 'Task 2', description: 'Desc 2', mode: 'readonly' },
      ],
    })
    assert.equal(h.getGoal().activation, 'armed')
    // Simulate Lead having claimed the initial planning prompt from inbox.
    h.inboxQueue.length = 0

    await h.control.dispatchTasks(h.agent, {})
    assert.equal(h.getGoal().activation, 'disarmed', 'Goal must be disarmed while workers run')

    const plan = h.control.getPlan(h.agent)
    const [j1, j2] = [...plan.jobs]
    // Settle j1 first (unread wake lands in inboxQueue), then settle j2 before Lead reads j1's wake!
    h.pendingActivations.get(j1.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'T1 done' }] })
    await j1.settled
    await new Promise(r => setImmediate(r))
    assert.equal(h.inboxQueue.length, 1)
    const firstWakeId = h.inboxQueue[0].id

    h.pendingActivations.get(j2.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'T2 done' }] })
    await j2.settled
    await new Promise(r => setImmediate(r))

    // Coalescing removed the stale unread first wake and combined BOTH t1 and t2 into ONE unread notice!
    assert.ok(h.inboxRemoved.includes(firstWakeId))
    assert.equal(h.inboxQueue.length, 1)
    const combinedText = h.inboxQueue[0].content[0].text
    assert.match(combinedText, /task t1/)
    assert.match(combinedText, /task t2/)

    // Calling mission_validate purges any remaining unread mission-pilot notices and disarms Goal.
    await h.control.runValidator(h.agent, { candidateReport: 'All done' }, new AbortController().signal)
    assert.equal(h.inboxQueue.length, 0)
    assert.equal(h.getGoal().activation, 'disarmed')

    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Looks good' }],
        structured: { verdict: 'PASS', summary: 'Verified', blockers: [], notes: [], assertion_results: [], knowledge_notes: [] },
      })
    })
    assert.equal(h.inboxQueue.length, 1)
    // Validator wake notice carries the full report path/name!
    const valWakeText = h.inboxQueue[0].content[0].text
    assert.match(valWakeText, /Biên bản đầy đủ:.*validator-r1-a1\.md/)

    // Sealing with mission_complete purges unread wake notices so zero post-seal wakeup fires!
    await h.control.completeMission(h.agent, { summary: 'Sealed cleanly' })
    assert.equal(h.inboxQueue.length, 0)
    assert.equal(plan.phase, 'completed')
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase A.3: Disposable ignored lockfiles/caches vs named unknown ignored files
// ---------------------------------------------------------------------------
test('Phase A.3: gitignored lockfiles/caches are disposable while unknown ignored files are named explicitly', async () => {
  const { base, main } = makeGitRepo('mission-a3-')
  const wtRoot = join(base, 'wts')
  try {
    const wt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-a3', taskId: 't1' })
    // Disposable ignored files should NEVER block validation or cleanup.
    writeFileSync(join(wt.worktreeTop, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')
    writeFileSync(join(wt.worktreeTop, '.eslintcache'), '{}', 'utf8')
    writeFileSync(join(wt.worktreeTop, 'tsconfig.tsbuildinfo'), '{}', 'utf8')
    mkdirSync(join(wt.worktreeTop, '.vitest'), { recursive: true })
    writeFileSync(join(wt.worktreeTop, '.vitest', 'cache.json'), '{}', 'utf8')

    const cleanInspect = await inspectUnmergedWorktrees(main, { t1: wt })
    assert.equal(cleanInspect.unmerged.length, 0)

    // Unknown ignored files (local.db, secret.env) MUST block AND be named in error reason.
    writeFileSync(join(wt.worktreeTop, 'local.db'), 'sqlite', 'utf8')
    writeFileSync(join(wt.worktreeTop, 'secret.env'), 'TOKEN=1', 'utf8')
    const blockedInspect = await inspectUnmergedWorktrees(main, { t1: wt })
    assert.equal(blockedInspect.unmerged.length, 1)
    assert.match(blockedInspect.unmerged[0].reason, /local\.db/)
    assert.match(blockedInspect.unmerged[0].reason, /secret\.env/)

    const cleanupRes = await cleanupMissionWorktrees(main, { t1: wt }, { worktreeRoot: wtRoot })
    assert.equal(cleanupRes.kept.length, 1)
    assert.match(cleanupRes.kept[0].reason, /local\.db/)

    // Removing unknown ignored files lets cleanup succeed AND removes empty mission dir.
    rmSync(join(wt.worktreeTop, 'local.db'))
    rmSync(join(wt.worktreeTop, 'secret.env'))
    const finalClean = await cleanupMissionWorktrees(main, { t1: wt }, { worktreeRoot: wtRoot })
    assert.equal(finalClean.removed.length, 1)
    assert.equal(existsSync(dirname(wt.worktreeTop)), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase A.4 & A.5: Status formatting, report_path reportsDirs, ADR-0001 durability, stopping-unconfirmed unblock
// ---------------------------------------------------------------------------
test('Phase A.4 & A.5: /mission status fix_tasks_added, reportsDirs containment, ADR-0001 state & stopping-unconfirmed unblock', async () => {
  const { base, main, stateDir } = makeGitRepo('mission-a45-')
  try {
    // 1. assertReportPathContained allows artifacts.reportsDir via reportsDirs array.
    const artifacts = createMissionArtifacts({ stateDir, sessionId: 's-r' })
    artifacts.ensure()
    const reportFile = join(artifacts.reportsDir, 'candidate-1.md')
    writeFileSync(reportFile, '# Report\n', 'utf8')
    assert.equal(
      assertReportPathContained(reportFile, { workspaceDir: main, reportsDirs: [join(stateDir, 'reports'), artifacts.reportsDir] }),
      reportFile,
    )

    // 2. state.js preserves blockedBucket, validator side-state fields, and does NOT leak leaseKey into integrationWorktree.
    const rawPlan = {
      id: 'm-state',
      objective: 'State test',
      phase: 'executing',
      approved: true,
      planVersion: 2,
      planHash: 'hash-2',
      validationMode: 'dual',
      blockedReason: { code: 'stopping-unconfirmed', message: 'waiting' },
      planVersions: [{ version: 1, planHash: 'hash-1', approvedAt: '2026-12-08T00:00:00Z', artifactName: 'plan-v1.md' }],
      approvedRoutingSnapshot: { lead: leadRoute, workerPool: [workerRoute], validator: validatorRoute, maxValidationRounds: 3 },
      validationBudget: { scope: 'milestone', maxRounds: 3, blockedBucket: 'M2', buckets: { M1: { attempts: 2, rounds: 1 } } },
      scrutinyValidation: {
        kind: 'scrutiny',
        verdict: 'PASS',
        summary: 'ok',
        startedAt: 1000,
        durationMs: 500,
        route: validatorRoute,
        skipped: false,
        error: null,
        childId: 'child-scr-1',
        validatorName: 'val-scr-1',
        at: 1500,
      },
      jobs: new Set([{
        runId: 'wk-1',
        childId: 'child-1',
        name: 'worker-1',
        role: 'worker',
        mode: 'worktree',
        taskId: 't1',
        leaseKey: '/tmp/should-not-leak',
        worktreeTop: '/tmp/wt-1',
        integrationWorktree: null,
        budgetKey: 'M1',
        cumulativeRound: false,
        state: 'running',
        startedAt: 1000,
        deadlineMs: 600_000,
      }]),
      tasks: [{
        id: 't1',
        subject: 'T1',
        description: 'D1',
        mode: 'worktree',
        status: 'in_progress',
        milestoneId: 'M1',
        blockedBy: [],
        writeScopes: ['a.txt'],
        childId: 'child-1',
        lastError: 'err-1',
        runHistory: [{ attempt: 1, workerName: 'worker-1', childId: 'child-1', route: workerRoute, status: 'failed', startedAt: 100, finishedAt: 200, reportName: 'worker-t1-a1.md' }],
        supersedesTaskIds: ['t0'],
        supersededBy: null,
      }],
    }
    const serialized = serializePlan(rawPlan)
    assert.equal(serialized.validationBudget.blockedBucket, 'M2')
    assert.equal(serialized.activeJobs[0].integrationWorktree, null, 'leaseKey must never leak into integrationWorktree')
    assert.equal(serialized.scrutinyValidation.childId, 'child-scr-1')
    assert.equal(serialized.scrutinyValidation.validatorName, 'val-scr-1')
    assert.equal(serialized.scrutinyValidation.durationMs, 500)

    const hydrated = hydratePlan(migrateSnapshot(serialized))
    assert.equal(hydrated.validationBudget.blockedBucket, 'M2')
    assert.equal(hydrated.scrutinyValidation.childId, 'child-scr-1')
    assert.equal(hydrated.blockedReason.code, 'stopping-unconfirmed')
    assert.equal(hydrated.tasks[0].childId, 'child-1')
    assert.equal(hydrated.tasks[0].lastError, 'err-1')
    assert.equal(hydrated.tasks[0].runHistory.length, 1)
    assert.deepEqual(hydrated.tasks[0].supersedesTaskIds, ['t0'])

    // 3. /mission status formats fix_tasks_added cleanly (no @undefined) and onSubagentEnd unblocks stopping-unconfirmed!
    const h = makeHarness({ repoDir: main, stateDir })
    try {
      await h.control.handler({ agent: h.agent, rawInput: 'Status & unblock', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
      h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
      await h.control.proposePlan(h.agent, {
        title: 'Status Test',
        summary: 'Summary',
        tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
      })
      const plan = h.control.getPlan(h.agent)
      await h.control.addFixTasks(h.agent, {
        tasks: [{ id: 'fix-1', subject: 'Fix 1', description: 'D fix', mode: 'readonly' }],
      })
      const statusRes = await h.control.handler({ agent: h.agent, rawInput: '', attachments: [], signal: new AbortController().signal, commandId: 'c2' })
      assert.equal(statusRes.text.includes('@undefined'), false)
      assert.match(statusRes.text, /Thêm 1 fix task \(fix-1\)/)

      // Simulate a stopping-unconfirmed job whose child later emits subagent/end -> clears block & resumes Goal!
      const stuckJob = {
        runId: 'wk-stuck',
        childId: 'child-stuck',
        name: 'worker-stuck',
        role: 'worker',
        mode: 'readonly',
        taskId: 't1',
        state: 'stopping-unconfirmed',
        startedAt: Date.now(),
        deadlineMs: 60_000,
        finished: true,
        terminalSettled: true,
        ctrl: new AbortController(),
      }
      plan.jobs.add(stuckJob)
      plan.blockedReason = { code: 'stopping-unconfirmed', message: 'stuck' }
      h.ctx.get('goals').block(h.agent, { id: 'goal-1', revision: 1 }, { code: 'stopping-unconfirmed', message: 'stuck' })

      h.control.onSubagentEnd({ id: 'child-stuck', stopReason: 'cancelled', lastAssistantMessage: [] })
      assert.equal(plan.blockedReason, null)
      assert.equal(h.getGoal().activation, 'armed')
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase B.6: mission_git_inspect, mission_inspect_artifact & repeat-denial circuit breaker
// ---------------------------------------------------------------------------
test('Phase B.6: mission_git_inspect, mission_inspect_artifact & repeat-denial circuit breaker', async () => {
  const { base, main, stateDir } = makeGitRepo('mission-b6-')
  const h = makeHarness({ repoDir: main, stateDir })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'Tools & breaker', attachments: [], signal: new AbortController().signal, commandId: 'c1' })

    // Lead in planning phase: bash is blocked, 2nd consecutive hit triggers repeat circuit-breaker!
    const d1 = h.control.checkToolGuard({ name: 'bash', agent: h.agent, arguments: { command: 'git status' } })
    assert.equal(d1.info.code, 'MISSION_PLANNING_DENIED')
    assert.match(d1.reason, /mission_git_inspect/)
    assert.equal(d1.reason.includes('LẶP LẠI'), false)

    const d2 = h.control.checkToolGuard({ name: 'bash', agent: h.agent, arguments: { command: 'git log' } })
    assert.equal(d2.info.code, 'MISSION_PLANNING_DENIED')
    assert.match(d2.reason, /LẶP LẠI LẦN 2 — KHÔNG THỬ LẠI/)

    // Successful tool call resets the streak!
    h.control.onToolResult({ name: 'mission_git_inspect', agent: h.agent }, { isError: false })
    const d3 = h.control.checkToolGuard({ name: 'bash', agent: h.agent, arguments: { command: 'git status' } })
    assert.equal(d3.reason.includes('LẶP LẠI'), false)

    // mission_git_inspect works in planning phase (allowed by checkToolGuard) and rejects ref/path injection!
    assert.equal(h.control.checkToolGuard({ name: 'mission_git_inspect', agent: h.agent, arguments: { op: 'status' } }), undefined)
    const gitStatus = await h.control.gitInspect(h.agent, { op: 'status' })
    assert.equal(gitStatus.ok, true)
    assert.match(gitStatus.output, /## main/)
    const gitLog = await h.control.gitInspect(h.agent, { op: 'log', limit: 5 })
    assert.match(gitLog.output, /init/)
    await assert.rejects(h.control.gitInspect(h.agent, { op: 'log', ref: '--exec=evil' }), /không phải git ref hợp lệ/)
    await assert.rejects(h.control.gitInspect(h.agent, { op: 'diff', path: '../etc/passwd' }), /không được chứa "\.\."/)

    // Approve plan so plan-v1.md exists -> inspect with mission_inspect_artifact + offset/limit slicing!
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.control.proposePlan(h.agent, {
      title: 'Inspectable Plan',
      summary: 'Survey details here',
      tasks: [{ id: 't1', subject: 'Readonly Task', description: 'Audit repo', mode: 'readonly' }],
    })
    const art = await h.control.inspectArtifact(h.agent, { kind: 'plan_version', name: 'plan-v1.md', offset: 1, limit: 5 })
    assert.equal(art.ok, true)
    assert.equal(art.name, 'plan-v1.md')
    assert.equal(art.truncated, true)
    assert.match(art.text, /Kế hoạch Mission \(v1\): Inspectable Plan/)

    // Dispatch readonly worker -> verify child is admitted to mission_git_inspect!
    await h.control.dispatchTasks(h.agent, {})
    const plan = h.control.getPlan(h.agent)
    const job = [...plan.jobs][0]
    const childAgent = { id: job.childId, name: job.name, session: { id: job.childId } }
    assert.equal(h.control.isMissionReadonlyChild(childAgent), true)
    assert.equal(h.control.checkToolGuard({ name: 'mission_git_inspect', agent: childAgent, arguments: { op: 'branch' } }), undefined)
    const childGit = await h.control.gitInspect(childAgent, { op: 'branch' })
    assert.equal(childGit.ok, true)
    assert.match(childGit.output, /main/)
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase B.7: Role/Phase guards, internal symlinks, spill/dep roots, quote-aware User Testing, integration node_modules
// ---------------------------------------------------------------------------
test('Phase B.7: guard fixes (planning, delegation, working_directory, internal symlink, dep/spill roots, worktree runtime, quote-aware UT, integration node_modules)', async () => {
  const { base, main, stateDir } = makeGitRepo('mission-b7-')
  const spillRoot = join(base, 'dsh-spill-test')
  mkdirSync(spillRoot, { recursive: true })
  try {
    // 1. Planning guard blocks mission_add_fix_tasks; allows mission_git_inspect & mission_inspect_artifact.
    assert.equal(checkPlanningTool('mission_add_fix_tasks', { approved: false, phase: 'planning' })?.info?.code, 'MISSION_PLANNING_DENIED')
    assert.equal(checkPlanningTool('mission_git_inspect', { approved: false, phase: 'planning' }), undefined)
    assert.equal(checkPlanningTool('mission_inspect_artifact', { approved: false, phase: 'planning' }), undefined)

    // 2. Lead guard blocks raw subagent/spawn_subagent/create_agent.
    for (const rawTool of ['subagent', 'spawn_subagent', 'create_agent']) {
      const res = checkMissionLeadTool(rawTool, {})
      assert.equal(res.allowed, false)
      assert.equal(res.code, 'MISSION_DELEGATION_MANAGED')
    }

    // 3. Readonly guard: working_directory read-only allowed; internal symlink allowed; escaping symlink denied; dep roots guarded against sensitive files.
    const internalTarget = join(main, 'a.txt')
    const internalLink = join(main, 'link-inside.txt')
    symlinkSync(internalTarget, internalLink)
    const externalFile = join(base, 'outside-secret.txt')
    writeFileSync(externalFile, 'nope', 'utf8')
    const externalLink = join(main, 'link-outside.txt')
    symlinkSync(externalFile, externalLink)

    assert.equal(checkReadonlyTool('working_directory', {}, { allowedRoots: [main] }), undefined)
    assert.equal(checkReadonlyTool('working_directory', { cd: main }, { allowedRoots: [main] }), undefined)
    assert.equal(checkReadonlyTool('working_directory', { cd: base }, { allowedRoots: [main] })?.info?.code, 'MISSION_READONLY_PATH_DENIED')
    assert.equal(checkReadonlyTool('read', { file_path: internalLink }, { allowedRoots: [main] }), undefined)
    assert.match(checkReadonlyTool('read', { file_path: externalLink }, { allowedRoots: [main] })?.reason ?? '', /symlink/)

    const depRoot = join(main, 'node_modules')
    mkdirSync(join(depRoot, 'pkg'), { recursive: true })
    writeFileSync(join(depRoot, 'pkg', 'index.js'), 'export const x = 1\n', 'utf8')
    writeFileSync(join(depRoot, '.env'), 'SECRET=1\n', 'utf8')
    assert.equal(checkReadonlyTool('read', { file_path: join(depRoot, 'pkg', 'index.js') }, { allowedRoots: [join(base, 'other-wt')], readonlyDepRoots: [depRoot] }), undefined)
    assert.equal(checkReadonlyTool('read', { file_path: join(depRoot, '.env') }, { allowedRoots: [join(base, 'other-wt')], readonlyDepRoots: [depRoot] })?.info?.code, 'MISSION_READONLY_PATH_DENIED')

    // 4. Child spill subdir isolation via controller.checkToolGuard!
    const h = makeHarness({ repoDir: main, stateDir, spillRoot })
    try {
      await h.control.handler({ agent: h.agent, rawInput: 'Spill test', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
      h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
      await h.control.proposePlan(h.agent, {
        title: 'Spill & Worktree Guard',
        summary: 'Test child guards',
        tasks: [
          { id: 'ro', subject: 'RO', description: 'D', mode: 'readonly' },
          { id: 'wt', subject: 'WT', description: 'D', mode: 'worktree', write_scopes: ['a.txt'] },
        ],
      })
      await h.control.dispatchTasks(h.agent, {})
      const plan = h.control.getPlan(h.agent)
      const roJob = [...plan.jobs].find(j => j.taskId === 'ro')
      const wtJob = [...plan.jobs].find(j => j.taskId === 'wt')
      const roAgent = { id: roJob.childId, name: roJob.name, session: { id: roJob.childId } }
      const wtAgent = { id: wtJob.childId, name: wtJob.name, session: { id: wtJob.childId } }

      const ownSubdir = `session-${createHash('sha256').update(roJob.childId).digest('hex').slice(0, 12)}`
      const ownSpillFile = join(spillRoot, ownSubdir, 'tool-1.txt')
      mkdirSync(dirname(ownSpillFile), { recursive: true })
      writeFileSync(ownSpillFile, 'large output', 'utf8')
      const otherSpillFile = join(spillRoot, 'session-deadbeefcafe', 'tool-2.txt')
      mkdirSync(dirname(otherSpillFile), { recursive: true })
      writeFileSync(otherSpillFile, 'other output', 'utf8')

      assert.equal(h.control.checkToolGuard({ name: 'read', agent: roAgent, arguments: { file_path: ownSpillFile } }), undefined)
      assert.equal(h.control.checkToolGuard({ name: 'read', agent: roAgent, arguments: { file_path: otherSpillFile } })?.info?.code, 'MISSION_READONLY_PATH_DENIED')

      // Writable worktree worker can write in its own worktree, run tests whose paths mention
      // sessions/bundles inside its own worktree, and CANNOT touch runtime sessions, sibling worktrees, or dsh-web.service!
      assert.equal(h.control.checkToolGuard({ name: 'write', agent: wtAgent, arguments: { file_path: join(wtJob.worktreeTop, 'a.txt') } }), undefined)
      assert.equal(
        h.control.checkToolGuard({ name: 'write', agent: wtAgent, arguments: { file_path: join(stateDir, 'sessions', 'sess-041.json') } })?.info?.code,
        'MISSION_RUNTIME_PROTECTED',
      )
      assert.equal(
        h.control.checkToolGuard({ name: 'bash', agent: wtAgent, arguments: { command: 'systemctl restart dsh-web.service' } })?.info?.code,
        'MISSION_RUNTIME_PROTECTED',
      )
      const dshHomeSim = join(base, '.dsh')
      const ownWtUnderDsh = join(dshHomeSim, 'storages', 'mission-pilot', 'worktrees', 'm1', 't1')
      assert.equal(
        checkRuntimeProtectedTool('bash', { command: `node ${ownWtUnderDsh}/test/sessions.test.js` }, {
          dshHome: dshHomeSim,
          cwd: ownWtUnderDsh,
          allowWorktreePath: ownWtUnderDsh,
        }).allowed,
        true,
      )
      assert.equal(
        checkRuntimeProtectedTool('bash', { command: `node ${ownWtUnderDsh}/dist/bundles.js` }, {
          dshHome: dshHomeSim,
          cwd: ownWtUnderDsh,
          allowWorktreePath: ownWtUnderDsh,
        }).allowed,
        true,
      )
      assert.equal(
        checkRuntimeProtectedTool('bash', { command: 'node -e "fs.rmSync(process.env.DSH_HOME + \'/storages/mission-pilot/worktrees/m1/other-task\')"' }, {
          dshHome: dshHomeSim,
          cwd: ownWtUnderDsh,
          allowWorktreePath: ownWtUnderDsh,
        }).code,
        'MISSION_RUNTIME_PROTECTED',
      )
      assert.equal(
        checkRuntimeProtectedTool('bash', { command: `rm -rf ${ownWtUnderDsh}-other/file.js` }, {
          dshHome: dshHomeSim,
          cwd: ownWtUnderDsh,
          allowWorktreePath: ownWtUnderDsh,
        }).code,
        'MISSION_RUNTIME_PROTECTED',
      )
    } finally {
      await h.control.dispose()
    }

    // 5. Quote- and heredoc-aware User Testing shell scanner.
    assert.equal(inspectUserTestingShellCommand("python3 - <<'EOF'\nif len(items) > 0:\n    cmd = 'rm -rf /'\nEOF"), null)
    assert.equal(inspectUserTestingShellCommand('node -e "const fn = x => x > 1 && \'cp a b\'; console.log(fn(2))"'), null)
    assert.equal(inspectUserTestingShellCommand('npm test 2>/dev/null'), null)
    assert.ok(inspectUserTestingShellCommand('echo pwn > hacked.txt'))
    assert.ok(inspectUserTestingShellCommand('npm test | tee out.log'))
    assert.ok(inspectUserTestingShellCommand('echo $(touch evil.txt)'))
    assert.ok(inspectUserTestingShellCommand('git commit -m bad'))
    assert.equal(
      checkUserTestingTool('bash', { command: 'npm test', cwd: base }, { allowedRoots: [main], integrationWorktree: main })?.info?.code,
      'MISSION_USER_TESTING_PATH_DENIED',
    )

    // 6. Host-side safe symlink for integrationWorktree node_modules ONLY + clean removal on retire.
    const wtRoot = join(base, 'int-wts')
    const intInfo = await ensureIntegrationWorktree(main, { worktreeRoot: wtRoot, sessionId: 's-nm', missionId: 'm-nm' })
    const nmRes = await ensureIntegrationNodeModules(main, intInfo.worktreePath)
    assert.equal(nmRes.linked, true)
    assert.equal(lstatSync(join(intInfo.worktreePath, 'node_modules')).isSymbolicLink(), true)
    const retired = await retireIntegrationWorktree({ repoRoot: main, integration: intInfo, worktreeRoot: wtRoot })
    assert.equal(retired.removed, true)
    assert.equal(existsSync(intInfo.worktreePath), false)
    assert.equal(existsSync(join(main, 'node_modules', 'pkg', 'index.js')), true, 'repoRoot node_modules must stay untouched')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase B.8: Net-diff out_of_scope, write_scopes validation, reset_worktree, conflict retry, supersedes_task_ids, timeout partial report
// ---------------------------------------------------------------------------
test('Phase B.8: net-diff scope revert, write_scopes glob rejection, reset_worktree, conflict retry, supersedes_task_ids & no_changes', async () => {
  const { base, main, stateDir, git } = makeGitRepo('mission-b8-')
  const wtRoot = join(base, 'wts')
  try {
    // 1. write_scopes rejects globs and absolute paths, accepts standalone '*' and clean relative paths.
    assert.throws(
      () => normalizePlanContract({ tasks: [{ id: 't1', subject: 'S', description: 'D', mode: 'worktree', write_scopes: ['src/*.js'] }] }),
      /glob/,
    )
    assert.throws(
      () => normalizePlanContract({ tasks: [{ id: 't1', subject: 'S', description: 'D', mode: 'worktree', write_scopes: ['/etc/passwd'] }] }),
      /tương đối/,
    )
    const okContract = normalizePlanContract({ tasks: [{ id: 't1', subject: 'S', description: 'D', mode: 'worktree', write_scopes: ['*'] }] })
    assert.deepEqual(okContract.tasks[0].writeScopes, ['*'])

    // 2. checkTaskScopeDiff evaluates net range diff (reverted out-of-scope file passes!).
    const wt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-net', taskId: 't-net' })
    writeFileSync(join(wt.worktreeTop, 'a.txt'), 'alpha v2\n', 'utf8')
    writeFileSync(join(wt.worktreeTop, 'b.txt'), 'accidental\n', 'utf8')
    git(wt.worktreeTop, 'add', '.')
    git(wt.worktreeTop, 'commit', '-q', '-m', 'oops touched b.txt')
    // Revert b.txt in a follow-up commit -> net diff only touches a.txt!
    git(wt.worktreeTop, 'checkout', wt.baseHead, '--', 'b.txt')
    git(wt.worktreeTop, 'commit', '-q', '-m', 'revert b.txt')
    const head = git(wt.worktreeTop, 'rev-parse', 'HEAD')
    const netCheck = await checkTaskScopeDiff(wt.worktreeTop, wt.baseHead, head, ['a.txt'])
    assert.equal(netCheck.ok, true)
    assert.deepEqual(netCheck.violatingPaths, [])

    // 3. ensureTaskWorktree({ reset: true }) resets reused worktree cleanly back to baseHead.
    const resetWt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-net', taskId: 't-net', reset: true })
    assert.equal(resetWt.reused, true)
    assert.equal(git(resetWt.worktreeTop, 'rev-parse', 'HEAD'), wt.baseHead)
    await cleanupMissionWorktrees(main, { 't-net': resetWt }, { worktreeRoot: wtRoot })

    // 4. End-to-end: conflict retry on live tip + supersedes_task_ids + Shared Tasks sync + no_changes + worktrees pruning!
    const h = makeHarness({ repoDir: main, stateDir })
    try {
      await h.control.handler({ agent: h.agent, rawInput: 'Conflict & supersede', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
      h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
      await h.control.proposePlan(h.agent, {
        title: 'Conflict & Supersede',
        summary: 'Test conflict retry and superseding fix task',
        assertions: [
          { id: 'A1', description: 'a.txt and b.txt integrate strictly within write_scopes', verify_hint: 'git status && inspect diff' },
        ],
        risks: [
          { risk: 'Worker out-of-scope write or merge conflict on shared files', mitigation: 'Enforce net-diff write_scopes and supersede violating branch' },
        ],
        tasks: [
          { id: 't1', subject: 'Edit A', description: 'Files: a.txt. Update a.txt strictly within write_scopes and commit clean change for integration verification.', mode: 'worktree', write_scopes: ['a.txt'], assertion_ids: ['A1'] },
          { id: 't2', subject: 'Edit B', description: 'Files: b.txt. Update b.txt strictly within write_scopes without touching a.txt and verify clean merge.', mode: 'worktree', write_scopes: ['b.txt'], assertion_ids: ['A1'] },
          { id: 't3', subject: 'Noop', description: 'Files: README.md. Inspect README.md and leave unchanged if no edits are needed, recording clean no_changes status.', mode: 'worktree', write_scopes: ['README.md'] },
        ],
      })
      const plan = h.control.getPlan(h.agent)

      // Dispatch all 3 worktree tasks.
      await h.control.dispatchTasks(h.agent, {})
      const t1Wt = plan.worktrees.t1.worktreeTop
      const t2Wt = plan.worktrees.t2.worktreeTop
      // t1 edits a.txt cleanly.
      writeFileSync(join(t1Wt, 'a.txt'), 'from t1\n', 'utf8')
      git(t1Wt, 'add', 'a.txt')
      git(t1Wt, 'commit', '-q', '-m', 't1 change')
      // t2 ALSO touches a.txt (violates scope -> out_of_scope) and b.txt.
      writeFileSync(join(t2Wt, 'a.txt'), 'conflict from t2\n', 'utf8')
      writeFileSync(join(t2Wt, 'b.txt'), 'from t2\n', 'utf8')
      git(t2Wt, 'add', '.')
      git(t2Wt, 'commit', '-q', '-m', 't2 change')
      // t3 makes 0 commits -> gets integrationStatus = 'no_changes'!

      await settleJobs(plan, jobs => {
        for (const j of jobs) {
          h.pendingActivations.get(j.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: `done ${j.taskId}` }] })
        }
      })
      assert.equal(plan.tasks.find(t => t.id === 't3').integrationStatus, INTEGRATION_TASK_STATUS.noChanges)
      assert.equal(plan.tasks.find(t => t.id === 't2').integrationStatus, INTEGRATION_TASK_STATUS.outOfScope)

      // Integrate t1 cleanly.
      const int1 = await h.control.integrateTasks(h.agent, { taskIds: ['t1'] })
      assert.equal(int1.integrated.length, 1)

      // Add a superseding fix task (no assertions required!) that supersedes t2 AND syncs Agent Teams Shared Tasks.
      const teamBefore = h.createdTeamTasks.length
      await h.control.addFixTasks(h.agent, {
        tasks: [{
          id: 'fix-t2',
          subject: 'Clean B edit',
          description: 'Replace t2 cleanly',
          mode: 'worktree',
          write_scopes: ['b.txt'],
          supersedes_task_ids: ['t2'],
        }],
      })
      assert.equal(h.createdTeamTasks.length, teamBefore + 1)
      assert.ok(plan.tasks.find(t => t.id === 'fix-t2').teamTaskId)
      // ADR-0012 Mức A: approved plan-v1.md and plan.planVersions stay strictly immutable on addFixTasks.
      assert.equal(readArtifact(stateDir, { sessionId: 'sess-041', kind: 'plan_version', name: 'plan-v1.md' }).ok, true)
      assert.equal(readArtifact(stateDir, { sessionId: 'sess-041', kind: 'plan_version', name: 'plan-v2.md' }).ok, false)
      assert.equal(plan.planVersions.length, 1)
      assert.equal(plan.planVersions[0].artifactName, 'plan-v1.md')

      // Dispatch and complete fix-t2 cleanly.
      await h.control.dispatchTasks(h.agent, { taskIds: ['fix-t2'] })
      const fixWt = plan.worktrees['fix-t2'].worktreeTop
      writeFileSync(join(fixWt, 'b.txt'), 'clean from fix-t2\n', 'utf8')
      git(fixWt, 'add', 'b.txt')
      git(fixWt, 'commit', '-q', '-m', 'fix-t2 clean')
      await settleJobs(plan, jobs => {
        h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'fix done' }] })
      })

      // Integrating fix-t2 marks t2 as 'superseded' and unblocks inspection/validation!
      const intFix = await h.control.integrateTasks(h.agent, { taskIds: ['fix-t2'] })
      assert.equal(intFix.integrated.length, 1)
      assert.equal(plan.tasks.find(t => t.id === 't2').integrationStatus, INTEGRATION_TASK_STATUS.superseded)
      const inspectAfter = await inspectMissionIntegration({
        repoRoot: main,
        integration: plan.integration,
        tasks: plan.tasks.map(t => ({
          taskId: t.id,
          mode: t.mode,
          status: t.status,
          branch: t.branch,
          taskHead: t.gitSummary?.head ?? null,
          worktreePath: plan.worktrees?.[t.id]?.worktreeTop ?? null,
          integrationStatus: t.integrationStatus,
        })),
      })
      assert.equal(inspectAfter.ok, true)

      // Test conflict retry on live tip: branch fix-a2 cleanly from current integration head,
      // advance integration on a.txt (simulating a competing branch), then commit conflicting a.txt on fix-a2!
      await h.control.addFixTasks(h.agent, {
        tasks: [{ id: 'fix-a2', subject: 'Edit A again', description: 'Conflict retry test', mode: 'worktree', write_scopes: ['a.txt'], supersedes_task_ids: ['t1'] }],
      })
      await h.control.dispatchTasks(h.agent, { taskIds: ['fix-a2'] })
      const a2Wt = plan.worktrees['fix-a2'].worktreeTop
      // Competing commit directly on integration worktree edits a.txt first.
      writeFileSync(join(plan.integration.worktreePath, 'a.txt'), 'competing integration edit\n', 'utf8')
      git(plan.integration.worktreePath, 'add', 'a.txt')
      git(plan.integration.worktreePath, 'commit', '-q', '-m', 'competing edit on integration')
      plan.integration.headSha = git(plan.integration.worktreePath, 'rev-parse', 'HEAD')
      // fix-a2 edits a.txt in-scope from its baseHead -> genuine merge conflict!
      writeFileSync(join(a2Wt, 'a.txt'), 'conflicting edit from fix-a2\n', 'utf8')
      git(a2Wt, 'add', 'a.txt')
      git(a2Wt, 'commit', '-q', '-m', 'conflicting edit')
      await settleJobs(plan, jobs => {
        h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'wrote a' }] })
      })
      const conflictRes = await h.control.integrateTasks(h.agent, { taskIds: ['fix-a2'] })
      assert.equal(conflictRes.conflicts.length, 1)
      // Now resolve conflict on the task branch with a new commit on top of integration head!
      git(a2Wt, 'reset', '--hard', plan.integration.headSha)
      writeFileSync(join(a2Wt, 'a.txt'), 'competing integration edit\nresolved cleanly\n', 'utf8')
      git(a2Wt, 'add', 'a.txt')
      git(a2Wt, 'commit', '-q', '-m', 'resolved on top of integration')
      const retryRes = await h.control.integrateTasks(h.agent, { taskIds: ['fix-a2'] })
      assert.equal(retryRes.conflicts.length, 0)
      assert.equal(retryRes.integrated.length, 1)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase B.8 (Timeout): Hard worker timeout saves partial git summary & report
// ---------------------------------------------------------------------------
test('Phase B.8: soft wrap-up steer and hard worker timeout persist [TIMED OUT — PARTIAL] report and record recentJobs/runHistory', async t => {
  const { base, main, stateDir, git } = makeGitRepo('mission-timeout-')
  const h = makeHarness({
    repoDir: main,
    stateDir,
    config: { workerTimeoutMs: 300_000, disposeGraceMs: 5_000 },
  })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'Timeout test', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.control.proposePlan(h.agent, {
      title: 'Timeout Test',
      summary: 'One worktree task that times out',
      tasks: [{ id: 't-slow', subject: 'Slow task', description: 'Takes too long', mode: 'worktree', write_scopes: ['a.txt'] }],
    })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await h.control.dispatchTasks(h.agent, {})
    const plan = h.control.getPlan(h.agent)
    const job = [...plan.jobs][0]
    const rec = h.pendingActivations.get(job.name)
    const wtPath = plan.worktrees['t-slow'].worktreeTop
    writeFileSync(join(wtPath, 'a.txt'), 'partial progress\n', 'utf8')
    git(wtPath, 'add', 'a.txt')
    git(wtPath, 'commit', '-q', '-m', 'partial commit')

    // Soft wrap-up fires at max(0.8 * 300_000, 300_000 - 120_000) = 240_000ms and steers the child agent!
    assert.equal(rec.steers.length, 0)
    t.mock.timers.tick(240_000)
    assert.equal(rec.steers.length, 1)
    assert.match(rec.steers[0].content[0].text, /Cảnh báo thời gian/)

    // Hard timeout fires at 300_000ms -> summarizes worktree and writes [TIMED OUT — PARTIAL] report.
    t.mock.timers.tick(60_000)
    t.mock.timers.reset()
    // Let async stopJob + summarizeWorktreeState settle.
    for (let i = 0; i < 30 && plan.tasks[0].status === 'in_progress'; i++) {
      await new Promise(r => setTimeout(r, 20))
    }

    const task = plan.tasks.find(t => t.id === 't-slow')
    assert.equal(task.status, 'failed')
    assert.equal(task.gitSummary?.commits?.length, 1)
    assert.ok(task.lastReportPath && existsSync(task.lastReportPath))
    const reportText = readFileSync(task.lastReportPath, 'utf8')
    assert.match(reportText, /\[TIMED OUT — PARTIAL\]/)
    assert.match(reportText, /partial commit/)
    assert.equal(task.runHistory.length, 1)
    assert.equal(task.runHistory[0].status, 'timeout')
    assert.equal(plan.recentJobs.length, 1)
    assert.equal(plan.recentJobs[0].state, 'timeout')
  } finally {
    t.mock.timers.reset()
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase C.10 & C.11: Full Phase C projection, backward compatibility & POST /api/mission-pilot/live-activity
// ---------------------------------------------------------------------------
test('Phase C: projection fields, v3/v4 backward compatibility, and POST /api/mission-pilot/live-activity route', async () => {
  const { base, main, stateDir } = makeGitRepo('mission-c-')
  try {
    // 1. Legacy projection (missing all new Phase C keys) still parses cleanly!
    const legacyView = {
      id: 'm-legacy',
      title: 'Old',
      objective: 'Legacy objective',
      phase: 'executing',
      paused: false,
      approved: true,
      maxWorkers: 2,
      runningWorkers: 0,
      runningValidators: 0,
      stoppingUnconfirmed: 0,
      roundsUsed: 0,
      attemptsRun: 0,
      maxValidationRounds: 3,
      tasks: [],
      keptWorktreesCount: 0,
      updatedAt: Date.now(),
    }
    assert.deepEqual(missionProjectionDefinition.stateSchema.parse(legacyView), legacyView)

    // 2. Live activity route + auth + no-store + tool activity tracking without touching session.v4.jsonl!
    const routes = new Map()
    const toolResultListeners = []
    let registeredGuard = null
    let liveChild = null
    const sessionId = 'sess-live'
    const mockSession = {
      id: sessionId,
      requestHeader: () => ({ config: leadRoute }),
      appendPluginRecord: () => { recordAppends++ },
    }
    let recordAppends = 0
    const mockAgent = {
      id: sessionId,
      session: mockSession,
      model: { current: () => leadRoute },
      followup: () => {},
    }

    const services = {
      commands: { register: () => () => {} },
      tools: {
        register: () => () => {},
        guard: fn => { registeredGuard = fn; return () => {} },
      },
      systemPrompt: {
        section: () => () => {},
        context: () => () => {},
      },
      sessionProjections: { register: () => () => {} },
      settings: { configure: () => () => {} },
      connection: {
        fetch: {
          register: def => { routes.set(def.path, def); return () => {} },
        },
      },
      sessions: {
        list: { getSnapshot: () => ({ byId: { [sessionId]: { id: sessionId } } }) },
        get: id => (id === sessionId ? mockSession : undefined),
      },
      agents: { get: id => (id === sessionId ? mockAgent : liveChild) },
      subagents: { rootOf: a => (a === mockAgent ? mockAgent : undefined) },
      workingDirectory: { get: () => main },
    }
    const disposers = []
    const cordisCtx = {
      ...services,
      fiber: {},
      logger: { warn: () => {}, info: () => {} },
      get: name => services[name],
      on: (event, fn) => {
        if (event === 'tools/result') toolResultListeners.push(fn)
        return () => {}
      },
      effect: fn => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      inject: (_deps, cb) => cb(cordisCtx),
    }

    apply(cordisCtx, { lead: leadRoute, worker: workerRoute, validator: validatorRoute })
    assert.ok(routes.has(ARTIFACT_ROUTE))
    assert.ok(routes.has(LIVE_ACTIVITY_ROUTE))
    const liveRoute = routes.get(LIVE_ACTIVITY_ROUTE)

    // 400 on bad JSON and missing sessionId; 403 on unknown session; 200 + cache-control: no-store on known session.
    const badJson = await liveRoute.fetch({ json: async () => { throw new Error('bad') } })
    assert.equal(badJson.status, 400)
    const noSid = await liveRoute.fetch({ json: async () => ({}) })
    assert.equal(noSid.status, 400)
    const unknownSid = await liveRoute.fetch({ json: async () => ({ sessionId: 'other-sess' }) })
    assert.equal(unknownSid.status, 403)
    const okEmpty = await liveRoute.fetch({ json: async () => ({ sessionId }) })
    assert.equal(okEmpty.status, 200)
    assert.equal(okEmpty.headers.get('cache-control'), 'no-store')
    const emptyBody = await okEmpty.json()
    assert.equal(emptyBody.ok, true)
    assert.deepEqual(emptyBody.activeJobs, [])
    assert.deepEqual(emptyBody.recentGuardDenials, [])

    for (const d of disposers.reverse()) await d()

    // 3. Full controller live activity telemetry + Phase C projection view.
    const h = makeHarness({ repoDir: main, stateDir })
    try {
      await h.control.handler({ agent: h.agent, rawInput: 'Phase C test', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
      h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
      await h.control.proposePlan(h.agent, {
        title: 'Phase C Plan',
        summary: 'Detailed survey summary for UI drawer',
        milestones: [{ id: 'M1', title: 'Alpha', description: 'Milestone description here' }],
        tasks: [{ id: 't1', subject: 'Inspect', description: 'A'.repeat(600), mode: 'readonly', milestone_id: 'M1' }],
      })
      await h.control.dispatchTasks(h.agent, {})
      const plan = h.control.getPlan(h.agent)
      const job = [...plan.jobs][0]
      const childAgent = { id: job.childId, name: job.name, session: { id: job.childId } }

      const appendsBeforeTool = h.projectionRecords.length
      // Simulate allowed read call -> currentTool populated!
      assert.equal(h.control.checkToolGuard({ name: 'read', agent: childAgent, arguments: { file_path: join(main, 'README.md') } }), undefined)
      const midActivity = h.control.getLiveActivity('sess-041')
      assert.equal(midActivity.activeJobs.length, 1)
      assert.equal(midActivity.activeJobs[0].currentTool.name, 'read')
      assert.match(midActivity.activeJobs[0].currentTool.target, /README\.md/)
      assert.equal(h.projectionRecords.length, appendsBeforeTool, 'live tool pings must NEVER write to session.v4.jsonl')

      // Simulate tool result -> currentTool cleared, toolCallsCount incremented, recentTools populated!
      h.control.onToolResult({ name: 'read', agent: childAgent, arguments: { file_path: join(main, 'README.md') } }, { isError: false })
      // Simulate guard denial -> guardDenialsCount incremented & recorded in recentGuardDenials!
      assert.ok(h.control.checkToolGuard({ name: 'bash', agent: childAgent, arguments: { command: 'ls' } }))
      const afterActivity = h.control.getLiveActivity('sess-041')
      assert.equal(afterActivity.activeJobs[0].currentTool, null)
      assert.equal(afterActivity.activeJobs[0].toolCallsCount, 2)
      assert.equal(afterActivity.activeJobs[0].toolErrorsCount, 1)
      assert.equal(afterActivity.activeJobs[0].guardDenialsCount, 1)
      assert.equal(afterActivity.activeJobs[0].recentTools.length, 2)
      assert.equal(afterActivity.recentGuardDenials.length, 1)
      assert.equal(afterActivity.recentGuardDenials[0].code, 'MISSION_READONLY_DENIED')
      assert.equal(h.projectionRecords.length, appendsBeforeTool)

      // Verify all Phase C wire projection fields parse cleanly.
      const view = buildMissionWireView(plan)
      assert.equal(missionProjectionDefinition.stateSchema.parse(view), view)
      assert.equal(view.summary, 'Detailed survey summary for UI drawer')
      assert.equal(view.planVersion, 1)
      assert.equal(view.planVersions.length, 1)
      assert.equal(view.planVersions[0].artifactName, 'plan-v1.md')
      assert.equal(view.approvedRoutingSnapshot.lead.model, leadRoute.model)
      assert.equal(view.milestones[0].description, 'Milestone description here')
      assert.equal(view.activeJobs.length, 1)
      assert.equal(view.activeJobs[0].childId, job.childId)
      assert.equal(view.tasks[0].childId, job.childId)
      assert.equal(view.tasks[0].description.length, 600)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase A.4/A.5 extra: Multi-milestone counter (no 4/3) & HMR budgetKey/cumulativeRound restore
// ---------------------------------------------------------------------------
test('Phase A.4/A.5: multi-milestone counter never prints 4/3 and HMR restores budgetKey/cumulativeRound', async () => {
  const { base, main, stateDir } = makeGitRepo('mission-m2-hmr-')
  const h = makeHarness({ repoDir: main, stateDir, maxValidationRounds: 2 })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'Multi-milestone counter & HMR', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.control.proposePlan(h.agent, {
      title: 'Two Milestones',
      summary: 'M1 and M2',
      milestones: [
        { id: 'M1', title: 'First', description: 'Phase 1' },
        { id: 'M2', title: 'Second', description: 'Phase 2' },
      ],
      tasks: [
        { id: 't1', subject: 'T1', description: 'D1', mode: 'readonly', milestone_id: 'M1' },
        { id: 't2', subject: 'T2', description: 'D2', mode: 'readonly', milestone_id: 'M2', blocked_by: ['t1'] },
      ],
    })
    const plan = h.control.getPlan(h.agent)
    await h.control.dispatchTasks(h.agent, {})
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 't1 done' }] })
    })

    // M1 attempt 1 -> RETRY, M1 attempt 2 -> PASS (global attempts=2, rounds=2, max=2).
    await h.control.runValidator(h.agent, { candidateReport: 'm1-r1', milestoneId: 'M1' }, new AbortController().signal)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'retry' }],
        structured: { verdict: 'RETRY', summary: 'fix', blockers: ['b1'], notes: [], assertion_results: [], knowledge_notes: [] },
      })
    })
    await h.control.runValidator(h.agent, { candidateReport: 'm1-r2', milestoneId: 'M1' }, new AbortController().signal)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'pass' }],
        structured: { verdict: 'PASS', summary: 'ok', blockers: [], notes: [], assertion_results: [], knowledge_notes: [] },
      })
    })

    // Dispatch & complete M2 task t2.
    await h.control.dispatchTasks(h.agent, {})
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 't2 done' }] })
    })

    // Start M2 validator (global attempt 3, M2 bucket attempt 1/2): MUST show 1/2, NEVER 3/2!
    const vM2 = await h.control.runValidator(h.agent, { candidateReport: 'm2-r1', milestoneId: 'M2' }, new AbortController().signal)
    assert.match(vM2.message, /ngân sách milestone M2.*lượt 1\/2/)
    assert.equal(vM2.message.includes('3/2'), false)

    const ctxText = h.control.renderPromptContext(h.agent)
    assert.equal(ctxText.includes('3/2'), false)
    const statusText = (await h.control.handler({ agent: h.agent, rawInput: '', attachments: [], signal: new AbortController().signal, commandId: 'c2' })).text
    assert.equal(statusText.includes('3/2'), false)

    // Flush state & reload in a fresh controller (HMR simulation): verify budgetKey & cumulativeRound are restored!
    const valJob = [...plan.jobs][0]
    await h.control.flushStore('sess-041')
    const reloaded = createController({
      get: name => {
        if (name === 'agents') return { get: id => (id === 'sess-041' ? h.agent : id === valJob.childId ? { id: valJob.childId } : undefined) }
        if (name === 'subagents') {
          return {
            rootOf: () => h.agent,
            listDescendants: async () => [{ kind: 'child', id: valJob.childId, activity: 'running' }],
          }
        }
        if (name === 'workingDirectory') return { get: () => main }
        return undefined
      },
      logger: { warn: () => {} },
    }, { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'single' }, { stateDir, maxValidationRounds: 2, wakeBatchMs: 0 })

    const hydrated = reloaded.getPlan(h.agent)
    await Promise.resolve()
    await Promise.resolve()
    const restoredJob = [...hydrated.jobs].find(j => j.childId === valJob.childId)
    assert.ok(restoredJob)
    assert.equal(restoredJob.budgetKey, 'M2')
    assert.equal(restoredJob.cumulativeRound, false)
    await reloaded.dispose()
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase B.7/B.8 extra: Readonly task depending on worktree runs in integrationWorktree + seal prunes plan.worktrees
// ---------------------------------------------------------------------------
test('Phase B.7/B.8: readonly task with worktree dep spawns in integration worktree and completeMission prunes plan.worktrees', async () => {
  const { base, main, stateDir, git } = makeGitRepo('mission-ro-int-')
  const h = makeHarness({ repoDir: main, stateDir })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'RO integration lineage', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.control.proposePlan(h.agent, {
      title: 'RO Lineage',
      summary: 'Worktree task followed by readonly audit',
      tasks: [
        { id: 'wt1', subject: 'Edit A', description: 'Edit a.txt', mode: 'worktree', write_scopes: ['a.txt'] },
        { id: 'ro1', subject: 'Audit A', description: 'Verify a.txt', mode: 'readonly', blocked_by: ['wt1'] },
      ],
    })
    const plan = h.control.getPlan(h.agent)
    await h.control.dispatchTasks(h.agent, {})
    const wtPath = plan.worktrees.wt1.worktreeTop
    writeFileSync(join(wtPath, 'a.txt'), 'updated by wt1\n', 'utf8')
    git(wtPath, 'add', 'a.txt')
    git(wtPath, 'commit', '-q', '-m', 'wt1 update')
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'wt1 done' }] })
    })

    // Dispatch ro1 -> prepareWorktreeLineage auto-integrates wt1 and spawns ro1 in plan.integration.worktreePath!
    const roDisp = await h.control.dispatchTasks(h.agent, {})
    assert.equal(roDisp.started.length, 1)
    assert.equal(roDisp.started[0].task_id, 'ro1')
    assert.ok(plan.integration?.worktreePath)
    assert.equal(roDisp.started[0].cwd, plan.integration.worktreePath)
    assert.equal(readFileSync(join(roDisp.started[0].cwd, 'a.txt'), 'utf8'), 'updated by wt1\n')
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ro1 verified' }] })
    })

    // Validate & completeMission -> cleanup.removed pruned from plan.worktrees!
    await h.control.runValidator(h.agent, { candidateReport: 'all good' }, new AbortController().signal)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'PASS' }],
        structured: {
          verdict: 'PASS',
          summary: 'Clean',
          blockers: [],
          notes: [],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'Verified a.txt updated by wt1 and audited cleanly by ro1' }],
          knowledge_notes: [],
        },
      })
    })
    const sealed = await h.control.completeMission(h.agent, { summary: 'All done' })
    assert.equal(sealed.status, 'completed')
    assert.equal(sealed.removed_worktrees, 1)
    assert.equal(plan.worktrees.wt1, undefined, 'removed worktree must be pruned from plan.worktrees')
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

