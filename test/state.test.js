import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_MAX_VALIDATION_ROUNDS,
  MAX_SNAPSHOT_BYTES,
  SCHEMA_VERSION,
  createMissionStore,
  defaultStorageRoot,
  fallbackAtomicWrite,
  hydratePlan,
  legacySanitizeFileKey,
  listKeptWorktrees,
  loadDetailed,
  migrateSnapshot,
  pruneExpiredState,
  recordKeptWorktrees,
  removeKeptWorktreeRecord,
  sanitizeFileKey,
  serializePlan,
} from '../state.js'

function makeTempDir(prefix = 'mission-state-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeTask(overrides = {}) {
  return {
    id: 'task-1',
    subject: 'Inspect module',
    description: 'Read and verify module invariants.',
    mode: 'readonly',
    writeScopes: [],
    blockedBy: [],
    teamTaskId: null,
    status: 'pending',
    workerName: null,
    worktree: null,
    branch: null,
    attempts: 0,
    lastSummary: null,
    gitSummary: null,
    ...overrides,
  }
}

function makePlan(overrides = {}) {
  return {
    id: 'm-001',
    objective: 'Verify durable state persistence',
    title: 'State hardening',
    summary: 'Persist safely',
    finalSummary: null,
    goalId: 'goal-1',
    phase: 'executing',
    paused: false,
    approved: true,
    validationCycle: 1,
    validatedCycle: -1,
    validationAttempts: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: DEFAULT_MAX_VALIDATION_ROUNDS,
    validationInterrupted: false,
    sealedWithWarning: false,
    lastValidation: null,
    tasks: [makeTask()],
    worktrees: {},
    jobs: new Set(),
    activeJobs: [],
    keptWorktrees: [],
    history: [],
    revision: 0,
    createdAt: 1_700_000_000_000,
    completedAt: null,
    ...overrides,
  }
}

test('task.route is optional, strictly validated, and preserved across serialize/migrate/hydrate', () => {
  const route = { provider: 'opencode', model: 'hy4-flash', reasoningEffort: 'high', priority: 2 }
  const plan = makePlan({ tasks: [makeTask({ route })] })
  const snapshot = serializePlan(plan, { now: () => 1_700_000_000_000 })
  assert.deepEqual(snapshot.tasks[0].route, route)

  const migrated = migrateSnapshot(snapshot, { now: () => 1_700_000_000_000 })
  assert.deepEqual(migrated.tasks[0].route, route)
  const hydrated = hydratePlan(snapshot, { now: () => 1_700_000_000_000 })
  assert.deepEqual(hydrated.tasks[0].route, route)

  // Missing and explicit null routes stay backward compatible with old v3 snapshots.
  const absent = migrateSnapshot({
    ...serializePlan(makePlan(), { now: () => 1 }),
    tasks: [makeTask()],
  }, { now: () => 1 })
  assert.equal(absent.tasks[0].route, null)
  const nullRoute = migrateSnapshot({
    ...serializePlan(makePlan(), { now: () => 1 }),
    tasks: [makeTask({ route: null })],
  }, { now: () => 1 })
  assert.equal(nullRoute.tasks[0].route, null)

  for (const bad of [
    'route',
    [],
    { provider: 'p' },
    { model: 'm' },
    { provider: ' ', model: 'm' },
    { provider: 'p', model: 'm', priority: 0 },
    { provider: 'p', model: 'm', priority: 1.5 },
    { provider: 'p', model: 'm', extra: true },
    { provider: 'p', model: 'm', reasoningEffort: 12 },
  ]) {
    assert.throws(() => migrateSnapshot({
      ...serializePlan(makePlan(), { now: () => 1 }),
      tasks: [makeTask({ route: bad })],
    }, { now: () => 1 }), /route/)
  }
})

test('activeJobs preserve validator handoff metadata across serialize/migrate/hydrate (C4/HMR)', () => {
  const now = () => 1_700_000_000_000
  const job = {
    runId: 'run-1',
    childId: 'child-reserved-1',
    taskId: null,
    role: 'validator',
    state: 'running',
    startedAt: now(),
    validatorKind: 'user_testing',
    integrationWorktree: '/tmp/mission-integration',
    milestoneId: 'M2',
    targetHeadSha: 'a'.repeat(40),
  }
  const plan = makePlan({ jobs: new Set([job]) })
  const snapshot = serializePlan(plan, { now })
  const active = snapshot.activeJobs[0]
  assert.equal(active.validatorKind, 'user_testing')
  assert.equal(active.integrationWorktree, '/tmp/mission-integration')
  assert.equal(active.milestoneId, 'M2')
  assert.equal(active.targetHeadSha, 'a'.repeat(40))

  const migrated = migrateSnapshot(snapshot, { now })
  assert.equal(migrated.activeJobs[0].validatorKind, 'user_testing')
  assert.equal(migrated.activeJobs[0].integrationWorktree, '/tmp/mission-integration')
  const hydrated = hydratePlan(snapshot, { now })
  assert.equal(hydrated.jobs.size, 0, 'activeJobs are reconciled by the controller, not re-added blindly')
})

test('atomic save sets 0o700/0o600 permissions, writes .bak, serializes concurrent saves, and leaves no .tmp', async () => {
  const stateDir = makeTempDir()
  try {
    let clock = 1_700_000_000_000
    const store = createMissionStore(stateDir, { now: () => clock })
    const sessionId = 'session-atomic-1'

    const snap1 = serializePlan(makePlan({ objective: 'Version 1' }), { now: () => clock })
    const r1 = await store.save(sessionId, snap1)
    assert.equal(r1.ok, true)
    assert.equal(r1.revision, 1)
    assert.ok(existsSync(r1.path))
    assert.equal(existsSync(`${r1.path}.bak`), false)

    // Verify permissions on sessions dir and state file.
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(stateDir, 'sessions')).mode & 0o777, 0o700)
      assert.equal(statSync(r1.path).mode & 0o777, 0o600)
    }

    // Second save must create .bak with previous valid content.
    clock += 1000
    const snap2 = serializePlan(makePlan({ objective: 'Version 2' }), { now: () => clock })
    const r2 = await store.save(sessionId, snap2)
    assert.equal(r2.ok, true)
    assert.equal(r2.revision, 2)
    assert.ok(existsSync(`${r2.path}.bak`))
    if (process.platform !== 'win32') {
      assert.equal(statSync(`${r2.path}.bak`).mode & 0o777, 0o600)
    }
    const bakParsed = JSON.parse(readFileSync(`${r2.path}.bak`, 'utf8'))
    assert.equal(bakParsed.objective, 'Version 1')
    assert.equal(bakParsed.revision, 1)

    // Concurrent saves must serialize cleanly in FIFO order with monotonic revisions.
    const concurrentResults = await Promise.all(
      Array.from({ length: 8 }, (_, idx) => {
        clock += 100
        return store.save(sessionId, serializePlan(makePlan({ objective: `Concurrent #${idx + 1}` }), { now: () => clock }))
      }),
    )
    assert.ok(concurrentResults.every(res => res.ok === true))
    assert.deepEqual(
      concurrentResults.map(res => res.revision),
      [3, 4, 5, 6, 7, 8, 9, 10],
    )

    const loaded = store.loadDetailed(sessionId)
    assert.equal(loaded.status, 'ok')
    assert.equal(loaded.plan.objective, 'Concurrent #8')
    assert.equal(loaded.plan.revision, 10)

    const bakAfter = JSON.parse(readFileSync(`${r2.path}.bak`, 'utf8'))
    assert.equal(bakAfter.objective, 'Concurrent #7')
    assert.equal(bakAfter.revision, 9)

    // Zero orphan .tmp or .lock files.
    const sessionFiles = readdirSync(join(stateDir, 'sessions'))
    assert.equal(sessionFiles.some(f => f.endsWith('.tmp') || f.endsWith('.lock')), false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('built-in fallbackAtomicWrite works standalone with 0o700/0o600 and cleans up .tmp on error', async () => {
  const stateDir = makeTempDir()
  try {
    const store = createMissionStore(stateDir, { atomicWrite: fallbackAtomicWrite })
    const res1 = await store.save('fallback-sess', serializePlan(makePlan({ objective: 'Fallback v1' })))
    assert.equal(res1.ok, true)
    assert.equal(res1.revision, 1)
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(stateDir, 'sessions')).mode & 0o777, 0o700)
      assert.equal(statSync(res1.path).mode & 0o777, 0o600)
    }

    const res2 = await store.save('fallback-sess', serializePlan(makePlan({ objective: 'Fallback v2' })))
    assert.equal(res2.ok, true)
    assert.equal(res2.revision, 2)
    assert.equal(store.load('fallback-sess').objective, 'Fallback v2')

    // Cleanup .tmp when rename fails (target path is a directory).
    const dirTarget = join(stateDir, 'dir-as-file')
    mkdirSync(dirTarget, { recursive: true })
    await assert.rejects(
      () => fallbackAtomicWrite.writeFileAtomic(dirTarget, 'hello', { mode: 0o600, dirMode: 0o700 }),
    )
    const entries = readdirSync(stateDir)
    assert.equal(entries.some(f => f.endsWith('.tmp')), false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('save() returns { ok: false, error } on EACCES / write failure, warns via hook, and preserves existing file', async () => {
  const stateDir = makeTempDir()
  try {
    const warnings = []
    const storeOk = createMissionStore(stateDir)
    const initial = await storeOk.save('s-err', serializePlan(makePlan({ objective: 'Safe existing' })))
    assert.equal(initial.ok, true)

    // Simulated EACCES (works reliably even when running tests as root).
    const eaccesAtomic = {
      withFileLock: async (_file, fn) => fn(),
      writeFileAtomic: async () => {
        const err = new Error('EACCES: permission denied')
        err.code = 'EACCES'
        throw err
      },
    }
    const storeFail = createMissionStore(stateDir, {
      atomicWrite: eaccesAtomic,
      onWarn: (msg, err) => warnings.push({ msg, code: err?.code }),
    })
    const failed = await storeFail.save('s-err', serializePlan(makePlan({ objective: 'Should fail' })))
    assert.equal(failed.ok, false)
    assert.equal(failed.error.code, 'EACCES')
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].code, 'EACCES')

    // Original valid state on disk must remain untouched.
    const reloaded = storeOk.loadDetailed('s-err')
    assert.equal(reloaded.status, 'ok')
    assert.equal(reloaded.plan.objective, 'Safe existing')

    // Real filesystem error when sessionsDir parent is blocked by a regular file.
    const blockedRoot = join(stateDir, 'blocked-file')
    writeFileSync(blockedRoot, 'not-a-directory', 'utf8')
    const storeBlocked = createMissionStore(blockedRoot)
    const blockedRes = await storeBlocked.save('s-blocked', serializePlan(makePlan()))
    assert.equal(blockedRes.ok, false)
    assert.ok(blockedRes.error instanceof Error)

    // When non-root on POSIX, also exercise real kernel EACCES via chmod 0o500.
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const roDir = join(stateDir, 'readonly-state')
      mkdirSync(join(roDir, 'sessions'), { recursive: true })
      chmodSync(join(roDir, 'sessions'), 0o500)
      try {
        const roStore = createMissionStore(roDir)
        const roRes = await roStore.save('s-ro', serializePlan(makePlan()))
        assert.equal(roRes.ok, false)
        assert.equal(roRes.error.code, 'EACCES')
      } finally {
        chmodSync(join(roDir, 'sessions'), 0o700)
      }
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('corrupt primary JSON is quarantined to .corrupt.<ts>.json and recovered from valid .bak', async () => {
  const stateDir = makeTempDir()
  try {
    let clock = 1_700_000_050_000
    const warnings = []
    const store = createMissionStore(stateDir, {
      now: () => clock,
      onWarn: msg => warnings.push(msg),
    })

    const r1 = await store.save('s-recover', serializePlan(makePlan({ objective: 'Good backup state' })))
    assert.equal(r1.ok, true)
    const r2 = await store.save('s-recover', serializePlan(makePlan({ objective: 'Latest state' })))
    assert.equal(r2.ok, true)

    // Corrupt primary file while .bak remains valid.
    writeFileSync(r2.path, '{ broken json !!!', 'utf8')
    clock = 1_700_000_099_999

    const detailed = store.loadDetailed('s-recover')
    assert.equal(detailed.status, 'ok')
    assert.equal(detailed.recoveredFromBackup, true)
    assert.equal(detailed.plan.objective, 'Good backup state')
    assert.ok(warnings.some(m => m.includes('recovered')))

    // Primary file was renamed aside for forensics.
    const files = readdirSync(join(stateDir, 'sessions'))
    const corruptFile = files.find(f => f.includes('.corrupt.1700000099999.json'))
    assert.ok(corruptFile, 'expected forensic .corrupt.<ts>.json file')
    assert.equal(readFileSync(join(stateDir, 'sessions', corruptFile), 'utf8'), '{ broken json !!!')

    // Now test corrupt primary with NO valid backup -> status: 'corrupt', plan: null.
    const r3 = await store.save('s-nobak', serializePlan(makePlan({ objective: 'Only primary' })))
    assert.equal(r3.ok, true)
    writeFileSync(r3.path, 'not json at all', 'utf8')
    const corruptNoBak = store.loadDetailed('s-nobak')
    assert.equal(corruptNoBak.status, 'corrupt')
    assert.equal(corruptNoBak.plan, null)
    assert.ok(corruptNoBak.error instanceof Error)
    assert.equal(store.load('s-nobak'), null)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('version=999 snapshot returns unsupported-version and NEVER overwrites or deletes the file', async () => {
  const stateDir = makeTempDir()
  try {
    const store = createMissionStore(stateDir)
    const sessionId = 's-future'
    const sessionsDir = join(stateDir, 'sessions')
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
    const filePath = join(sessionsDir, `${sanitizeFileKey(sessionId)}.json`)
    const futureRaw = JSON.stringify({
      version: 999,
      sessionId,
      id: 'fut-1',
      objective: 'Future schema mission',
      phase: 'executing',
      tasks: [],
    }, null, 2)
    writeFileSync(filePath, futureRaw, 'utf8')

    const detailed = store.loadDetailed(sessionId)
    assert.equal(detailed.status, 'unsupported-version')
    assert.equal(detailed.plan, null)
    assert.equal(detailed.error.code, 'UNSUPPORTED_VERSION')
    assert.equal(store.load(sessionId), null)

    // Standalone loadDetailed helper behaves identically.
    const standalone = loadDetailed(stateDir, sessionId)
    assert.equal(standalone.status, 'unsupported-version')

    // File must remain completely untouched and no .corrupt file created.
    assert.equal(existsSync(filePath), true)
    assert.equal(readFileSync(filePath, 'utf8'), futureRaw)
    assert.equal(readdirSync(sessionsDir).some(f => f.includes('.corrupt.')), false)

    // save() must also refuse to clobber a newer schema version file.
    const saveRes = await store.save(sessionId, serializePlan(makePlan()))
    assert.equal(saveRes.ok, false)
    assert.equal(saveRes.error.code, 'UNSUPPORTED_VERSION')
    assert.equal(readFileSync(filePath, 'utf8'), futureRaw)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('loadDetailed returns missing on ENOENT', () => {
  const stateDir = makeTempDir()
  try {
    const store = createMissionStore(stateDir)
    assert.deepEqual(store.loadDetailed('does-not-exist'), { status: 'missing', plan: null })
    assert.equal(store.load('does-not-exist'), null)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('migrateSnapshot migrates v1 -> v2 -> v3 -> v4 and real on-disk v2 legacy sessions seamlessly', async () => {
  const stateDir = makeTempDir()
  try {
    const fixedNow = 1_796_300_000_000

    // 1. v1 (unversioned) -> v3
    const v1Raw = {
      id: 'legacy-v1',
      objective: 'Old v1 mission',
      phase: 'planning',
      tasks: [
        { id: 't1', subject: 'Read', description: 'Read repo', status: 'pending' },
      ],
    }
    const v1SnapshotCopy = structuredClone(v1Raw)
    const migratedV1 = migrateSnapshot(v1Raw, { now: () => fixedNow })
    // Pure: must not mutate input!
    assert.deepEqual(v1Raw, v1SnapshotCopy)
    assert.equal(migratedV1.version, SCHEMA_VERSION)
    assert.equal(migratedV1.tasks[0].mode, 'readonly')
    assert.deepEqual(migratedV1.tasks[0].blockedBy, [])
    assert.equal(migratedV1.createdAt, fixedNow)

    // 2. Real v2 snapshot matching /root/.dsh/storages/mission-pilot/sessions/session-38ed329e-...json
    const sessionId = 'session-38ed329e-9977-4477-995d-0d7b6ddeab63'
    const sessionsDir = join(stateDir, 'sessions')
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
    const legacyPath = join(sessionsDir, `${legacySanitizeFileKey(sessionId)}.json`)
    const realV2 = {
      version: 2,
      id: 'e0b81e55',
      objective: 'Đánh giá toàn diện repo ilab-business',
      title: 'Đánh giá toàn diện repo ilab-business & đề xuất cải thiện',
      summary: 'Chạy 7 task readonly song song.',
      phase: 'executing',
      paused: false,
      approved: true,
      validationCycle: 15,
      validatedCycle: -1,
      lastValidation: {
        validatorName: 'mv-6e5ca5',
        stopReason: 'completed',
        verdict: 'RETRY',
        summary: 'Validator notes',
        cycle: 15,
        at: 1_796_213_093_418,
      },
      tasks: [
        makeTask({ id: 'arch-structure', status: 'completed' }),
        makeTask({ id: 'security', status: 'completed', blockedBy: ['arch-structure'] }),
      ],
      worktrees: {},
      history: [
        { name: 'mw-1', role: 'worker', taskId: 'arch-structure', reason: 'completed', text: 'ok' },
        { name: 'mv-1', role: 'validator', taskId: null, reason: 'completed', text: 'retry 1' },
        { name: 'mv-2', role: 'validator', taskId: null, reason: 'completed', text: 'retry 2' },
      ],
      createdAt: 1_796_207_595_126,
      updatedAt: 1_796_213_093_418,
      completedAt: null,
      sessionId,
    }
    writeFileSync(legacyPath, JSON.stringify(realV2, null, 2), 'utf8')

    const store = createMissionStore(stateDir, { now: () => fixedNow })
    const loaded = store.loadDetailed(sessionId)
    assert.equal(loaded.status, 'ok')
    assert.equal(loaded.migratedFrom, 2)
    assert.equal(loaded.plan.version, 4)
    assert.equal(loaded.plan.goalId, null)
    assert.equal(loaded.plan.validationAttempts, 2)
    assert.equal(loaded.plan.roundsUsed, 2)
    assert.equal(loaded.plan.attemptsRun, 2)
    assert.equal(loaded.plan.maxValidationRounds, DEFAULT_MAX_VALIDATION_ROUNDS)
    assert.equal(loaded.plan.sealedWithWarning, false)
    assert.equal(loaded.plan.finalSummary, null)
    assert.deepEqual(loaded.plan.activeJobs, [])
    assert.deepEqual(loaded.plan.keptWorktrees, [])
    // Legacy missions keep their one-budget-for-everything semantics after v4.
    assert.equal(loaded.plan.validationBudget.scope, 'mission')
    assert.deepEqual(loaded.plan.validationBudget.buckets.__mission__, { attempts: 2, rounds: 2 })

    const hydrated = hydratePlan(loaded.plan, { now: () => fixedNow })
    assert.ok(hydrated)
    assert.equal(hydrated.tasks.length, 2)

    // Saving migrates seamlessly to the new hashed filename and removes the legacy filename.
    const saved = await store.save(sessionId, serializePlan(hydrated, { now: () => fixedNow }))
    assert.equal(saved.ok, true)
    assert.notEqual(saved.path, legacyPath)
    assert.equal(existsSync(saved.path), true)
    assert.equal(existsSync(`${saved.path}.bak`), true)
    assert.equal(existsSync(legacyPath), false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('strict validation rejects invalid phase, null tasks, missing blockedBy, duplicates, dangling deps, self-deps, and cycles', () => {
  const base = serializePlan(makePlan())

  // Invalid phase
  assert.throws(() => migrateSnapshot({ ...base, phase: 'unknown-phase' }), /Invalid snapshot phase/)
  assert.equal(hydratePlan({ ...base, phase: 'unknown-phase' }), null)

  // Null / non-object task
  assert.throws(() => migrateSnapshot({ ...base, tasks: [null] }), /non-null object/)
  assert.equal(hydratePlan({ ...base, tasks: ['not-an-object'] }), null)

  // Missing blockedBy (non-array)
  const taskNoBlockedBy = makeTask()
  delete taskNoBlockedBy.blockedBy
  assert.throws(() => migrateSnapshot({ ...base, tasks: [taskNoBlockedBy] }), /array blockedBy/)
  assert.equal(hydratePlan({ ...base, tasks: [{ ...makeTask(), blockedBy: 'task-1' }] }), null)

  // Invalid status / mode
  assert.equal(hydratePlan({ ...base, tasks: [makeTask({ status: 'bogus' })] }), null)
  assert.equal(hydratePlan({ ...base, tasks: [makeTask({ mode: 'hybrid' })] }), null)

  // Duplicate task IDs
  assert.throws(
    () => migrateSnapshot({ ...base, tasks: [makeTask({ id: 'dup' }), makeTask({ id: 'dup' })] }),
    /Duplicate task id/,
  )

  // Dangling blockedBy
  assert.throws(
    () => migrateSnapshot({ ...base, tasks: [makeTask({ id: 'a', blockedBy: ['missing-task'] })] }),
    /missing blockedBy/,
  )

  // Self-dependency
  assert.throws(
    () => migrateSnapshot({ ...base, tasks: [makeTask({ id: 'a', blockedBy: ['a'] })] }),
    /depend on itself/,
  )

  // 2-node and 3-node cycles
  assert.throws(
    () => migrateSnapshot({
      ...base,
      tasks: [
        makeTask({ id: 'a', blockedBy: ['b'] }),
        makeTask({ id: 'b', blockedBy: ['a'] }),
      ],
    }),
    /cycle/i,
  )
  assert.equal(
    hydratePlan({
      ...base,
      tasks: [
        makeTask({ id: 'a', blockedBy: ['c'] }),
        makeTask({ id: 'b', blockedBy: ['a'] }),
        makeTask({ id: 'c', blockedBy: ['b'] }),
      ],
    }),
    null,
  )
})

test('HMR hydration resets in_progress->pending (clearing dead workerName, preserving worktree/branch) and validating->executing (preserving roundsUsed vs attemptsRun, activeJobs, finalSummary, keptWorktrees, injected now)', () => {
  const t0 = 1_750_000_000_000
  const t1 = 1_750_000_010_000
  const plan = makePlan({
    phase: 'validating',
    finalSummary: 'Draft final report',
    validationAttempts: 2,
    roundsUsed: 1,
    attemptsRun: 3,
    revision: 7,
    tasks: [
      makeTask({
        id: 'wt-task',
        mode: 'worktree',
        status: 'in_progress',
        workerName: 'mw-dead-worker',
        worktree: '/tmp/wt/wt-task',
        branch: 'mission/m-001/wt-task',
      }),
      makeTask({
        id: 'done-task',
        mode: 'readonly',
        status: 'completed',
        workerName: 'mw-done',
      }),
    ],
    jobs: new Set([{
      childId: 'child-42',
      taskId: 'wt-task',
      role: 'worker',
      worktreeTop: '/tmp/wt/wt-task',
      state: 'running',
      startedAt: t0,
    }]),
    keptWorktrees: [{
      worktreePath: '/tmp/wt/kept-1',
      taskId: 'wt-task',
      branch: 'mission/m-001/wt-task',
      reason: 'dirty files',
      recordedAt: t0,
    }],
    createdAt: t0,
  })

  const serialized = serializePlan(plan, { now: () => t1 })
  assert.equal(serialized.version, SCHEMA_VERSION)
  assert.equal(serialized.updatedAt, t1)
  assert.equal(serialized.finalSummary, 'Draft final report')
  assert.equal(serialized.roundsUsed, 1)
  assert.equal(serialized.attemptsRun, 3)
  assert.equal(serialized.revision, 7)
  assert.equal(serialized.activeJobs.length, 1)
  assert.equal(serialized.activeJobs[0].childId, 'child-42')
  assert.equal(serialized.keptWorktrees.length, 1)

  const hydrated = hydratePlan(serialized, { now: () => t1 + 5000 })
  assert.ok(hydrated)
  assert.equal(hydrated.phase, 'executing')
  assert.equal(hydrated.validationInterrupted, true)
  assert.equal(hydrated.roundsUsed, 1)
  assert.equal(hydrated.attemptsRun, 3)
  assert.equal(hydrated.finalSummary, 'Draft final report')
  assert.equal(hydrated.revision, 7)
  assert.equal(hydrated.jobs.size, 0)
  assert.equal(hydrated.activeJobs.length, 1)
  assert.equal(hydrated.activeJobs[0].childId, 'child-42')
  assert.equal(hydrated.keptWorktrees[0].worktreePath, '/tmp/wt/kept-1')

  const wtTask = hydrated.tasks.find(t => t.id === 'wt-task')
  assert.equal(wtTask.status, 'pending')
  assert.equal(wtTask.workerName, null)
  assert.equal(wtTask.worktree, '/tmp/wt/wt-task')
  assert.equal(wtTask.branch, 'mission/m-001/wt-task')
  assert.equal(wtTask.previousWorkerName, 'mw-dead-worker')
  assert.equal(wtTask.interruptedAtHydration, true)
  assert.equal(wtTask.needsWorktreeCheck, true)

  const doneTask = hydrated.tasks.find(t => t.id === 'done-task')
  assert.equal(doneTask.status, 'completed')
  assert.equal(doneTask.workerName, 'mw-done')
})

test('writeReportSnapshot enforces wx uniqueness, writes sha256 sidecar, enforces size cap, and throws on failure or null stateDir', () => {
  const stateDir = makeTempDir()
  try {
    const fixedNow = 1_760_000_000_000
    const store = createMissionStore(stateDir, { now: () => fixedNow })

    // 1. Options form with explicit runId
    const content1 = '# Candidate Report v1\nEvidence line.\n'
    const snap1 = store.writeReportSnapshot(
      'sess-snap',
      { runId: 'run-fixed-01', round: 1, sourcePath: '/tmp/report.md' },
      content1,
    )
    assert.equal(snap1.runId, 'run-fixed-01')
    assert.equal(snap1.bytes, Buffer.byteLength(content1, 'utf8'))
    assert.equal(snap1.sha256, createHash('sha256').update(content1, 'utf8').digest('hex'))
    assert.equal(readFileSync(snap1.path, 'utf8'), content1)

    const sidecar = JSON.parse(readFileSync(snap1.metaPath, 'utf8'))
    assert.deepEqual(sidecar, {
      runId: 'run-fixed-01',
      sha256: snap1.sha256,
      bytes: snap1.bytes,
      createdAt: fixedNow,
      sourcePath: '/tmp/report.md',
      round: 1,
    })

    if (process.platform !== 'win32') {
      assert.equal(statSync(join(stateDir, 'reports')).mode & 0o777, 0o700)
      assert.equal(statSync(snap1.path).mode & 0o777, 0o600)
      assert.equal(statSync(snap1.metaPath).mode & 0o777, 0o600)
    }

    // 2. wx immutability: reusing the same runId MUST throw EEXIST and keep original untouched!
    assert.throws(
      () => store.writeReportSnapshot('sess-snap', { runId: 'run-fixed-01' }, '# Overwrite attempt'),
      err => err.code === 'EEXIST',
    )
    assert.equal(readFileSync(snap1.path, 'utf8'), content1)

    // 3. Backward-compatible positional form `(sessionId, round, content, meta)` generates unique runIds per call.
    const snapA = store.writeReportSnapshot('sess-snap', 1, 'Attempt A', { sourcePath: '/tmp/a.md' })
    const snapB = store.writeReportSnapshot('sess-snap', 1, 'Attempt B', { sourcePath: '/tmp/b.md' })
    assert.notEqual(snapA.runId, snapB.runId)
    assert.notEqual(snapA.path, snapB.path)
    assert.equal(readFileSync(snapA.path, 'utf8'), 'Attempt A')
    assert.equal(readFileSync(snapB.path, 'utf8'), 'Attempt B')

    // 4. Size cap enforcement (default MAX_SNAPSHOT_BYTES = 512 KiB & custom maxBytes)
    assert.equal(MAX_SNAPSHOT_BYTES, 512 * 1024)
    assert.throws(
      () => store.writeReportSnapshot('sess-snap', { maxBytes: 10 }, '01234567890'),
      err => err.code === 'SNAPSHOT_TOO_LARGE',
    )
    assert.throws(
      () => store.writeReportSnapshot('sess-snap', 2, 'x'.repeat(MAX_SNAPSHOT_BYTES + 1)),
      err => err.code === 'SNAPSHOT_TOO_LARGE',
    )

    // 5. Null stateDir MUST throw (never return null).
    const nullStore = createMissionStore(null)
    assert.throws(
      () => nullStore.writeReportSnapshot('sess-snap', 1, 'report'),
      err => err.code === 'STATE_DIR_MISSING',
    )

    // 6. Write failure (reports dir blocked by file) MUST throw.
    const blockedState = join(stateDir, 'blocked-reports-state')
    mkdirSync(blockedState, { recursive: true })
    writeFileSync(join(blockedState, 'reports'), 'file-blocking-dir', 'utf8')
    const brokenStore = createMissionStore(blockedState)
    assert.throws(() => brokenStore.writeReportSnapshot('sess-snap', 1, 'report'))
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('sanitizeFileKey prevents collisions (a/b vs a:b, 400-char IDs, abc vs abc-candidate-1) and removeReportSnapshots is isolated', async () => {
  const stateDir = makeTempDir()
  try {
    const kSlash = sanitizeFileKey('a/b')
    const kColon = sanitizeFileKey('a:b')
    assert.notEqual(kSlash, kColon)
    assert.match(kSlash, /^a_b-[0-9a-f]{16}$/)
    assert.match(kColon, /^a_b-[0-9a-f]{16}$/)

    // 400-char IDs with identical 390-char prefix stay bounded <= 41 chars and distinct.
    const long1 = `${'x'.repeat(390)}-one`
    const long2 = `${'x'.repeat(390)}-two`
    const kLong1 = sanitizeFileKey(long1)
    const kLong2 = sanitizeFileKey(long2)
    assert.ok(kLong1.length <= 41)
    assert.ok(kLong2.length <= 41)
    assert.notEqual(kLong1, kLong2)

    const store = createMissionStore(stateDir)
    assert.equal((await store.save('a/b', serializePlan(makePlan({ objective: 'slash' })))).ok, true)
    assert.equal((await store.save('a:b', serializePlan(makePlan({ objective: 'colon' })))).ok, true)
    assert.equal((await store.save(long1, serializePlan(makePlan({ objective: 'long1' })))).ok, true)
    assert.equal((await store.save(long2, serializePlan(makePlan({ objective: 'long2' })))).ok, true)

    assert.equal(store.load('a/b').objective, 'slash')
    assert.equal(store.load('a:b').objective, 'colon')
    assert.equal(store.load(long1).objective, 'long1')
    assert.equal(store.load(long2).objective, 'long2')

    // Sibling session prefix isolation: `abc` vs `abc-candidate-1`
    const snapAbc = store.writeReportSnapshot('abc', 1, 'Report for abc')
    const snapSibling = store.writeReportSnapshot('abc-candidate-1', 1, 'Report for abc-candidate-1')
    // Also plant a legacy v1 snapshot for `abc` AND a legacy snapshot for `abc-candidate-1`.
    const legacyAbc = join(stateDir, 'reports', 'abc-candidate-v1.md')
    const legacySibling = join(stateDir, 'reports', 'abc-candidate-1-candidate-v1.md')
    writeFileSync(legacyAbc, 'legacy abc', 'utf8')
    writeFileSync(legacySibling, 'legacy sibling', 'utf8')

    store.removeReportSnapshots('abc')
    assert.equal(existsSync(snapAbc.path), false)
    assert.equal(existsSync(snapAbc.metaPath), false)
    assert.equal(existsSync(legacyAbc), false)

    // Sibling session snapshots MUST remain untouched!
    assert.equal(existsSync(snapSibling.path), true)
    assert.equal(existsSync(snapSibling.metaPath), true)
    assert.equal(existsSync(legacySibling), true)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('defaultStorageRoot honors priority: profileContext.home -> DSH_HOME -> DSH_PROFILE_DIR (profiles check) -> homedir fallback', () => {
  // 1. profileContext.home wins over everything
  const ctxWithHome = {
    get: key => (key === 'profileContext' ? { home: '/srv/dsh-home/', dir: '/ignored/profiles/web' } : undefined),
  }
  assert.equal(
    defaultStorageRoot(ctxWithHome, { DSH_HOME: '/env/home', DSH_PROFILE_DIR: '/env/profiles/x' }),
    join('/srv/dsh-home', 'storages', 'mission-pilot'),
  )

  // 2. DSH_HOME when profileContext.home absent
  const ctxWithDirOnly = {
    get: key => (key === 'profileContext' ? { dir: '/opt/dsh/profiles/web' } : undefined),
  }
  assert.equal(
    defaultStorageRoot(ctxWithDirOnly, { DSH_HOME: '/env/dsh-home' }),
    join('/env/dsh-home', 'storages', 'mission-pilot'),
  )

  // 3a. profileDir inside `.../profiles/<name>` walks up 2 levels
  assert.equal(
    defaultStorageRoot(undefined, { DSH_PROFILE_DIR: '/root/.dsh/profiles/web/' }),
    join('/root/.dsh', 'storages', 'mission-pilot'),
  )

  // 3b. profileDir NOT inside `profiles/` does NOT walk up 2 levels!
  assert.equal(
    defaultStorageRoot(undefined, { DSH_PROFILE_DIR: '/tmp/custom-profile' }),
    join('/tmp/custom-profile', 'storages', 'mission-pilot'),
  )

  // 4. Fallback to ~/.dsh/storages/mission-pilot
  assert.equal(
    defaultStorageRoot(undefined, {}),
    join(homedir(), '.dsh', 'storages', 'mission-pilot'),
  )
})

test('pruneExpiredState prunes expired completed sessions + reports + old .tmp files while preserving active/paused sessions and kept worktrees', async () => {
  const stateDir = makeTempDir()
  try {
    const DAY = 24 * 60 * 60 * 1000
    const nowTs = 1_800_000_000_000
    const oldTs = nowTs - 20 * DAY
    const freshTs = nowTs - 3 * DAY

    const store = createMissionStore(stateDir, { now: () => nowTs })

    // 1. Expired completed session + backup + report snapshot -> SHOULD BE PRUNED
    const exp1 = await store.save('expired-done', serializePlan(makePlan({ phase: 'completed', completedAt: oldTs }), { now: () => oldTs }))
    await store.save('expired-done', serializePlan(makePlan({ phase: 'completed', completedAt: oldTs }), { now: () => oldTs }))
    const expSnap = store.writeReportSnapshot('expired-done', 1, 'old report')

    // 2. Fresh completed session -> MUST STAY
    const freshDone = await store.save('fresh-done', serializePlan(makePlan({ phase: 'completed', completedAt: freshTs }), { now: () => freshTs }))
    const freshSnap = store.writeReportSnapshot('fresh-done', 1, 'fresh report')

    // 3. Very old active (executing) session -> MUST STAY
    const oldActive = await store.save('old-active', serializePlan(makePlan({ phase: 'executing' }), { now: () => oldTs }))
    const activeSnap = store.writeReportSnapshot('old-active', 1, 'active report')

    // 4. Very old paused completed session -> MUST STAY
    const oldPaused = await store.save('old-paused', serializePlan(makePlan({ phase: 'completed', paused: true, completedAt: oldTs }), { now: () => oldTs }))

    // 5. Orphan .tmp files (one old, one fresh)
    const oldTmp = join(stateDir, 'sessions', 'orphan-old.tmp')
    const freshTmp = join(stateDir, 'reports', 'orphan-fresh.tmp')
    writeFileSync(oldTmp, 'stale', 'utf8')
    writeFileSync(freshTmp, 'recent', 'utf8')
    const oldDate = new Date(nowTs - 7_200_000) // 2 hours old
    const freshDate = new Date(nowTs - 60_000) // 1 min old
    utimesSync(oldTmp, oldDate, oldDate)
    utimesSync(freshTmp, freshDate, freshDate)

    // 6. Kept worktrees registry -> MUST STAY untouched
    await store.recordKeptWorktrees([{
      worktreePath: '/tmp/wt/unmerged-1',
      taskId: 't-unmerged',
      reason: 'unmerged commits',
      recordedAt: oldTs,
    }])

    const result = pruneExpiredState(stateDir, {
      stateTtlDays: 14,
      tmpMaxAgeMs: 3_600_000,
      now: () => nowTs,
    })

    assert.equal(result.prunedSessions.includes(exp1.path), true)
    assert.equal(existsSync(exp1.path), false)
    assert.equal(existsSync(`${exp1.path}.bak`), false)
    assert.equal(existsSync(expSnap.path), false)
    assert.equal(existsSync(expSnap.metaPath), false)
    assert.ok(result.prunedReports.length >= 2)

    assert.equal(existsSync(freshDone.path), true)
    assert.equal(existsSync(freshSnap.path), true)
    assert.equal(existsSync(oldActive.path), true)
    assert.equal(existsSync(activeSnap.path), true)
    assert.equal(existsSync(oldPaused.path), true)

    assert.equal(result.prunedTempFiles.includes(oldTmp), true)
    assert.equal(existsSync(oldTmp), false)
    assert.equal(existsSync(freshTmp), true)

    // Kept worktrees preserved!
    assert.equal(store.listKeptWorktrees().length, 1)
    assert.equal(store.listKeptWorktrees()[0].worktreePath, '/tmp/wt/unmerged-1')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('kept-worktrees registry persists atomically, survives store.remove(), deduplicates, and removes cleanly', async () => {
  const stateDir = makeTempDir()
  try {
    const t0 = 1_770_000_000_000
    const store = createMissionStore(stateDir, { now: () => t0 })

    // Save a session and record kept worktrees
    await store.save('s-clear', serializePlan(makePlan()))
    const rec1 = await store.recordKeptWorktrees([
      {
        worktreePath: '/tmp/worktrees/m1/task-a',
        taskId: 'task-a',
        sessionId: 's-clear',
        branch: 'mission/m1/task-a',
        reason: 'dirty files',
      },
      {
        worktreePath: '/tmp/worktrees/m1/task-b',
        taskId: 'task-b',
        sessionId: 's-clear',
        branch: 'mission/m1/task-b',
        reason: 'unmerged commits',
      },
    ])
    assert.equal(rec1.ok, true)
    assert.equal(rec1.entries.length, 2)
    if (process.platform !== 'win32') {
      assert.equal(statSync(rec1.path).mode & 0o777, 0o600)
    }

    // Upsert same worktreePath updates metadata without duplicating and preserves original recordedAt.
    const rec2 = await recordKeptWorktrees(
      stateDir,
      [{ worktreePath: '/tmp/worktrees/m1/task-a', taskId: 'task-a', reason: 'still dirty' }],
      { now: () => t0 + 9999 },
    )
    assert.equal(rec2.ok, true)
    assert.equal(rec2.entries.length, 2)
    const updatedA = listKeptWorktrees(stateDir).find(e => e.worktreePath === '/tmp/worktrees/m1/task-a')
    assert.equal(updatedA.reason, 'still dirty')
    assert.equal(updatedA.recordedAt, t0)

    // Clearing/removing the session MUST NOT erase kept-worktrees.json!
    store.remove('s-clear')
    await store.flush('s-clear')
    assert.equal(store.load('s-clear'), null)
    assert.equal(store.listKeptWorktrees().length, 2)

    // Remove a single worktree record once user merges/cleans it.
    const rem = await removeKeptWorktreeRecord(stateDir, '/tmp/worktrees/m1/task-a')
    assert.equal(rem.ok, true)
    assert.equal(rem.removed, true)
    assert.equal(rem.entries.length, 1)
    assert.equal(store.listKeptWorktrees()[0].worktreePath, '/tmp/worktrees/m1/task-b')

    // Removing non-existent path is a clean no-op.
    const remMissing = await store.removeKeptWorktreeRecord('/tmp/worktrees/non-existent')
    assert.equal(remMissing.ok, true)
    assert.equal(remMissing.removed, false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('remove() cancels queued save() so a cleared session is never resurrected', async () => {
  const stateDir = makeTempDir()
  try {
    const store = createMissionStore(stateDir)
    const pendingSave = store.save('s-race', serializePlan(makePlan({ objective: 'Should not resurrect' })))
    store.remove('s-race')
    await pendingSave
    await store.flush('s-race')
    assert.equal(store.load('s-race'), null)
    assert.equal(store.loadDetailed('s-race').status, 'missing')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('loadDetailed returns io-error on unreadable target (EISDIR) and quarantines invalid-schema JSON with backup recovery', async () => {
  const stateDir = makeTempDir()
  try {
    const store = createMissionStore(stateDir)
    const sessionsDir = join(stateDir, 'sessions')
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })

    // EISDIR -> io-error
    const dirSessionId = 's-eisdir'
    mkdirSync(join(sessionsDir, `${sanitizeFileKey(dirSessionId)}.json`))
    const ioRes = store.loadDetailed(dirSessionId)
    assert.equal(ioRes.status, 'io-error')
    assert.equal(ioRes.plan, null)
    assert.equal(ioRes.error.code, 'EISDIR')

    // Valid JSON but invalid schema (cyclic tasks) -> quarantined & recovered from .bak
    const r1 = await store.save('s-bad-schema', serializePlan(makePlan({ objective: 'Valid backup before cycle' })))
    assert.equal(r1.ok, true)
    const r2 = await store.save('s-bad-schema', serializePlan(makePlan({ objective: 'Valid latest' })))
    assert.equal(r2.ok, true)

    writeFileSync(r2.path, JSON.stringify({
      version: 3,
      sessionId: 's-bad-schema',
      id: 'bad',
      objective: 'Cyclic tasks',
      phase: 'executing',
      tasks: [
        makeTask({ id: 'a', blockedBy: ['b'] }),
        makeTask({ id: 'b', blockedBy: ['a'] }),
      ],
    }), 'utf8')

    const recovered = store.loadDetailed('s-bad-schema')
    assert.equal(recovered.status, 'ok')
    assert.equal(recovered.recoveredFromBackup, true)
    assert.equal(recovered.plan.objective, 'Valid backup before cycle')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('fallbackAtomicWrite.withFileLock takes over a lock left by a dead PID', async () => {
  const stateDir = makeTempDir()
  try {
    const target = join(stateDir, 'locked-file.json')
    // PID 99999999 is non-existent (ESRCH)
    writeFileSync(`${target}.lock`, '99999999\n', { mode: 0o600 })
    let ran = false
    await fallbackAtomicWrite.withFileLock(target, async () => {
      ran = true
    })
    assert.equal(ran, true)
    assert.equal(existsSync(`${target}.lock`), false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})


test('P0-3: plan approval binding fields persist durably and legacy v3 snapshots still load', () => {
  const approvedAt = '2026-12-03T10:00:00.000Z'
  const plan = makePlan({
    planHash: 'a'.repeat(64),
    approvedAt,
    planVersion: 2,
    pendingReapproval: true,
    lastValidationDiagnostic: true,
  })
  const snapshot = serializePlan(plan, { now: () => 1_700_000_000_000 })
  assert.equal(snapshot.planHash, 'a'.repeat(64))
  assert.equal(snapshot.approvedAt, approvedAt)
  assert.equal(snapshot.planVersion, 2)
  assert.equal(snapshot.pendingReapproval, true)
  assert.equal(snapshot.lastValidationDiagnostic, true)

  const hydrated = hydratePlan(snapshot, { now: () => 1_700_000_000_000 })
  assert.equal(hydrated.planHash, 'a'.repeat(64))
  assert.equal(hydrated.approvedAt, approvedAt)
  assert.equal(hydrated.planVersion, 2)
  assert.equal(hydrated.pendingReapproval, true)
  assert.equal(hydrated.lastValidationDiagnostic, true)

  // A legacy v3 snapshot without the new optional fields loads with safe defaults.
  const legacy = serializePlan(makePlan(), { now: () => 1_700_000_000_000 })
  delete legacy.planHash
  delete legacy.approvedAt
  delete legacy.planVersion
  delete legacy.pendingReapproval
  delete legacy.lastValidationDiagnostic
  const legacyHydrated = hydratePlan(legacy, { now: () => 1_700_000_000_000 })
  assert.ok(legacyHydrated)
  assert.equal(legacyHydrated.planHash, null)
  assert.equal(legacyHydrated.approvedAt, null)
  assert.equal(legacyHydrated.planVersion, 0)
  assert.equal(legacyHydrated.pendingReapproval, false)
  assert.equal(legacyHydrated.lastValidationDiagnostic, false)

  // Malformed values are sanitized rather than rejecting the snapshot.
  const malformed = {
    ...serializePlan(makePlan(), { now: () => 1_700_000_000_000 }),
    planHash: 'not-a-hash',
    approvedAt: 'not-a-date',
    planVersion: -4,
    pendingReapproval: 'yes',
    lastValidationDiagnostic: 'yes',
  }
  const sanitized = hydratePlan(malformed, { now: () => 1_700_000_000_000 })
  assert.equal(sanitized.planHash, null)
  assert.equal(sanitized.approvedAt, null)
  assert.equal(sanitized.planVersion, 0)
  assert.equal(sanitized.pendingReapproval, true)
  assert.equal(sanitized.lastValidationDiagnostic, true)
})

test('P0-1: integration journal and validated head/plan bindings persist; legacy v3 loads without them', () => {
  const integration = {
    repoRoot: '/repo',
    baseHead: 'a'.repeat(40),
    branch: 'mission/demo/integration',
    worktreePath: '/worktrees/demo/integration',
    headSha: 'b'.repeat(40),
    integratedTasks: {
      'task-1': {
        branch: 'mission/demo/task-1',
        taskHead: 'c'.repeat(40),
        integratedHead: 'b'.repeat(40),
        mergedAt: 1_700_000_000_000,
        files: ['src/a.js'],
      },
    },
    conflicts: {
      'task-2': {
        branch: 'mission/demo/task-2',
        taskHead: 'd'.repeat(40),
        files: ['src/a.js'],
        message: 'merge conflict',
        at: 1_700_000_000_001,
      },
    },
    pendingMerge: null,
  }
  const plan = makePlan({
    integration,
    validatedHeadSha: 'b'.repeat(40),
    validatedPlanHash: 'e'.repeat(64),
    tasks: [
      makeTask({
        mode: 'worktree',
        writeScopes: ['src'],
        status: 'completed',
        integrationStatus: 'integrated',
        integratedHead: 'b'.repeat(40),
        conflictFiles: [],
        changedFiles: ['src/a.js'],
        scopeViolation: null,
      }),
    ],
  })
  const snapshot = serializePlan(plan, { now: () => 1_700_000_000_000 })
  assert.deepEqual(snapshot.integration, integration)
  assert.equal(snapshot.validatedHeadSha, 'b'.repeat(40))
  assert.equal(snapshot.validatedPlanHash, 'e'.repeat(64))
  assert.equal(snapshot.tasks[0].integrationStatus, 'integrated')
  assert.deepEqual(snapshot.tasks[0].changedFiles, ['src/a.js'])

  // Serialized snapshot must not alias live nested integration objects.
  snapshot.integration.conflicts['task-2'].files.push('mutated')
  assert.deepEqual(integration.conflicts['task-2'].files, ['src/a.js'])

  const hydrated = hydratePlan(snapshot, { now: () => 1_700_000_000_000 })
  assert.equal(hydrated.integration.branch, 'mission/demo/integration')
  assert.equal(hydrated.integration.integratedTasks['task-1'].taskHead, 'c'.repeat(40))
  assert.deepEqual(hydrated.integration.conflicts['task-2'].files, ['src/a.js', 'mutated'])
  assert.equal(hydrated.validatedHeadSha, 'b'.repeat(40))
  assert.equal(hydrated.tasks[0].integrationStatus, 'integrated')

  // Legacy v3 snapshot without integration bindings still loads cleanly.
  const legacy = serializePlan(makePlan(), { now: () => 1_700_000_000_000 })
  delete legacy.integration
  delete legacy.validatedHeadSha
  delete legacy.validatedPlanHash
  const legacyHydrated = hydratePlan(legacy, { now: () => 1_700_000_000_000 })
  assert.ok(legacyHydrated)
  assert.equal(legacyHydrated.integration, null)
  assert.equal(legacyHydrated.validatedHeadSha, null)
  assert.equal(legacyHydrated.validatedPlanHash, null)

  // Malformed integration is sanitized to a safe shape rather than rejecting.
  const malformed = hydratePlan({
    ...serializePlan(makePlan(), { now: () => 1_700_000_000_000 }),
    integration: { branch: 42, integratedTasks: 'nope', conflicts: { bad: 'nope' } },
  }, { now: () => 1_700_000_000_000 })
  assert.equal(malformed.integration.branch, null)
  assert.deepEqual(malformed.integration.integratedTasks, {})
  assert.deepEqual(malformed.integration.conflicts, { bad: 'nope' })
})
