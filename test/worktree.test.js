import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  acquireWorktreeLock,
  buildGitEnv,
  checkGitVersion,
  cleanupMissionWorktrees,
  ensureTaskWorktree,
  inspectGitRepo,
  inspectUnmergedWorktrees,
  isPathInside,
  isWorktreeLocked,
  normalizePathForCompare,
  parseGitVersion,
  releaseWorktreeLock,
  sameNormalizedPath,
  summarizeWorktreeState,
  validateWorktree,
} from '../worktree.js'

function repo() {
  const base = mkdtempSync(join(tmpdir(), 'mission-wt-'))
  const main = join(base, 'main')
  mkdirSync(main)
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' })
  git(main, 'init', '-q', '-b', 'main')
  git(main, 'config', 'user.email', 'mission@test')
  git(main, 'config', 'user.name', 'mission')
  writeFileSync(join(main, 'a.txt'), 'a\n')
  git(main, 'add', 'a.txt')
  git(main, 'commit', '-qm', 'init')
  git(main, 'worktree', 'add', '-q', '-b', 'feat-a', join(base, 'wt-a'))
  git(main, 'worktree', 'add', '-q', '--detach', join(base, 'wt-det'))
  return { base: realpathSync(base), main: realpathSync(main), git }
}

function getDeadPid() {
  const res = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
  assert.ok(Number.isInteger(res.pid) && res.pid > 0)
  return res.pid
}

test('accepts a linked worktree on its own branch', async () => {
  const { base, main } = repo()
  try {
    assert.equal(await validateWorktree(main, join(base, 'wt-a')), join(base, 'wt-a'))
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('rejects the Lead checkout, nested paths inside worktree and detached worktrees', async () => {
  const { base, main } = repo()
  try {
    mkdirSync(join(base, 'wt-a', 'sub'))
    await assert.rejects(validateWorktree(main, main), /checkout của Lead/)
    await assert.rejects(validateWorktree(main, join(base, 'wt-det')), /detached HEAD/)
    await assert.rejects(validateWorktree(main, join(base, 'wt-a', 'sub')), /không phải thư mục con/)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('rejects relative, missing and non-repository paths', async () => {
  const { base, main } = repo()
  try {
    await assert.rejects(validateWorktree(main, 'wt-a'), /tuyệt đối/)
    await assert.rejects(validateWorktree(main, join(base, 'missing')), /không tồn tại/)
    await assert.rejects(validateWorktree(main, tmpdir()), /repository Git/)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('inspectGitRepo distinguishes plain directories from Git repositories without throwing', async () => {
  const { base, main } = repo()
  try {
    const plain = await inspectGitRepo(tmpdir())
    assert.equal(plain.isGitRepo, false)
    assert.equal(plain.isBare, false)

    const sub = join(main, 'nested')
    mkdirSync(sub)
    const gitInfo = await inspectGitRepo(sub)
    assert.equal(gitInfo.isGitRepo, true)
    assert.equal(gitInfo.isBare, false)
    assert.equal(gitInfo.topLevel, main)
    assert.equal(gitInfo.subPath, 'nested')
    assert.equal(gitInfo.branch, 'main')
    assert.ok(gitInfo.head)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('ensureTaskWorktree provisions external clean worktrees, reuses on retry, and cleanup preserves unmerged edits', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    const first = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm1', taskId: 'task-clean' })
    assert.equal(first.reused, false)
    assert.ok(isPathInside(wtRoot, first.cwd))
    assert.match(first.branch, /^mission\/m1-[0-9a-f]{6}\/task-clean-[0-9a-f]{6}$/)
    assert.equal(git(main, 'status', '--porcelain').trim(), '')

    const retried = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm1', taskId: 'task-clean' })
    assert.equal(retried.reused, true)
    assert.equal(retried.cwd, first.cwd)
    assert.equal(retried.branch, first.branch)

    const dirty = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm1', taskId: 'task-dirty' })
    writeFileSync(join(dirty.cwd, 'new.txt'), 'uncommitted')
    const dirtySummary = await summarizeWorktreeState(dirty.worktreeTop, dirty.baseHead)
    assert.equal(Object.hasOwn(dirtySummary, 'hasChanges'), false)
    assert.equal(dirtySummary.dirtyFiles.length, 1)
    assert.deepEqual(dirtySummary.ignoredFiles, [])

    const committed = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm1', taskId: 'task-commit' })
    git(committed.cwd, 'config', 'user.email', 'worker@test')
    git(committed.cwd, 'config', 'user.name', 'worker')
    writeFileSync(join(committed.cwd, 'feat.txt'), 'feat\n')
    git(committed.cwd, 'add', 'feat.txt')
    git(committed.cwd, 'commit', '-qm', 'worker commit')
    const commitSummary = await summarizeWorktreeState(committed.worktreeTop, committed.baseHead)
    assert.equal(commitSummary.commits.length, 1)

    const cleanup = await cleanupMissionWorktrees(main, {
      'task-clean': first,
      'task-dirty': dirty,
      'task-commit': committed,
    }, { worktreeRoot: wtRoot })
    assert.equal(cleanup.removed.length, 1)
    assert.equal(existsSync(first.cwd), false)
    assert.equal(cleanup.kept.length, 2)
    assert.equal(existsSync(dirty.cwd), true)
    assert.equal(existsSync(committed.cwd), true)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('cleanup preserves worktrees containing .gitignore-d files', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    writeFileSync(join(main, '.gitignore'), '*.secret\n.env\n')
    git(main, 'add', '.gitignore')
    git(main, 'commit', '-qm', 'add gitignore')

    const wt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-ign', taskId: 'task-env' })
    writeFileSync(join(wt.cwd, '.env'), 'SECRET_KEY=123\n')

    const summary = await summarizeWorktreeState(wt.worktreeTop, wt.baseHead)
    assert.deepEqual(summary.dirtyFiles, [])
    assert.deepEqual(summary.ignoredFiles, ['.env'])

    const cleanup = await cleanupMissionWorktrees(main, { 'task-env': wt }, { worktreeRoot: wtRoot })
    assert.equal(cleanup.removed.length, 0)
    assert.equal(cleanup.kept.length, 1)
    assert.match(cleanup.kept[0].reason, /\.gitignore/)
    assert.equal(existsSync(wt.cwd), true)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('P0-6: disposable ignored build caches never block validation/cleanup while unknown ignored files do', async () => {
  const { base, main } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    writeFileSync(join(main, '.gitignore'), 'node_modules/\ncoverage/\ndist/\n*.local\n')
    execFileSync('git', ['-C', main, 'add', '.gitignore'], { stdio: 'pipe' })
    execFileSync('git', ['-C', main, 'commit', '-qm', 'ignore artifacts'], { stdio: 'pipe' })

    const cached = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-cache', taskId: 't-cache' })
    mkdirSync(join(cached.cwd, 'node_modules/pkg'), { recursive: true })
    mkdirSync(join(cached.cwd, 'coverage'), { recursive: true })
    writeFileSync(join(cached.cwd, 'node_modules/pkg/index.js'), 'x\n')
    writeFileSync(join(cached.cwd, 'coverage/lcov.info'), 'x\n')

    const state = await summarizeWorktreeState(cached.cwd, cached.baseHead)
    assert.deepEqual(state.dirtyFiles, [])
    assert.deepEqual(state.unknownIgnored, [])
    assert.ok(state.disposableIgnored.includes('node_modules/'))
    assert.ok(state.disposableIgnored.includes('coverage/'))

    // Disposable ignored files alone do not mark the worktree unmerged.
    const check = await inspectUnmergedWorktrees(main, { cached })
    assert.equal(check.ok, true)

    // Cleanup removes a worktree whose only ignored entries are disposable caches.
    const cleanup = await cleanupMissionWorktrees(main, { cached }, { worktreeRoot: wtRoot })
    assert.equal(cleanup.removed.length, 1)
    assert.equal(existsSync(cached.cwd), false)

    // An unknown ignored local file still blocks cleanup (fail closed).
    const local = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-cache', taskId: 't-local' })
    writeFileSync(join(local.cwd, 'notes.local'), 'private data\n')
    const localState = await summarizeWorktreeState(local.cwd, local.baseHead)
    assert.deepEqual(localState.unknownIgnored, ['notes.local'])
    const keptCheck = await cleanupMissionWorktrees(main, { local }, { worktreeRoot: wtRoot })
    assert.equal(keptCheck.removed.length, 0)
    assert.equal(keptCheck.kept.length, 1)
    assert.match(keptCheck.kept[0].reason, /\.gitignore/)
    assert.match(keptCheck.kept[0].reason, /không xác định/)
    assert.equal(existsSync(local.cwd), true)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('cleanup refuses external worktrees outside worktreeRoot, omitted worktreeRoot, unlisted dirs and protectedPaths', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    const extWt = join(base, 'wt-a')
    const baseHead = git(main, 'rev-parse', 'HEAD').trim()
    const managed = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-guard', taskId: 'task-managed' })

    // 1. Omitted worktreeRoot -> refuses all deletions.
    const noRoot = await cleanupMissionWorktrees(main, { 'task-managed': managed })
    assert.equal(noRoot.removed.length, 0)
    assert.equal(noRoot.kept.length, 1)
    assert.match(noRoot.kept[0].reason, /worktreeRoot/)
    assert.equal(existsSync(managed.cwd), true)

    // 2. External clean linked worktree outside worktreeRoot -> REFUSED.
    const external = await cleanupMissionWorktrees(main, {
      ext: { worktreeTop: extWt, cwd: extWt, branch: 'feat-a', baseHead },
    }, { worktreeRoot: wtRoot })
    assert.equal(external.removed.length, 0)
    assert.equal(external.kept.length, 1)
    assert.match(external.kept[0].reason, /nằm ngoài worktreeRoot/)
    assert.equal(existsSync(extWt), true)

    // 3. Unlisted directory inside worktreeRoot (not in git worktree list) -> REFUSED.
    const plainDir = join(wtRoot, 'not-a-worktree')
    mkdirSync(plainDir, { recursive: true })
    const unlisted = await cleanupMissionWorktrees(main, {
      plain: { worktreeTop: plainDir, cwd: plainDir, branch: null, baseHead },
    }, { worktreeRoot: wtRoot })
    assert.equal(unlisted.removed.length, 0)
    assert.equal(unlisted.kept.length, 1)
    assert.match(unlisted.kept[0].reason, /git worktree list/)
    assert.equal(existsSync(plainDir), true)

    // 4. Clean managed worktree in protectedPaths -> KEPT.
    const protectedRes = await cleanupMissionWorktrees(main, {
      'task-managed': managed,
    }, { worktreeRoot: wtRoot, protectedPaths: new Set([managed.worktreeTop]) })
    assert.equal(protectedRes.removed.length, 0)
    assert.equal(protectedRes.kept.length, 1)
    assert.match(protectedRes.kept[0].reason, /protectedPaths/)
    assert.equal(existsSync(managed.cwd), true)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('main-repo git stash does NOT block clean worktree cleanup', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    const clean = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-stash', taskId: 'task-1' })

    // Create a stash in main repo (repo-global refs/stash).
    writeFileSync(join(main, 'a.txt'), 'stashed change\n')
    git(main, 'stash', 'push', '-m', 'lead stash')
    assert.ok(git(main, 'stash', 'list').trim().length > 0)

    const cleanup = await cleanupMissionWorktrees(main, { 'task-1': clean }, { worktreeRoot: wtRoot })
    assert.equal(cleanup.removed.length, 1)
    assert.equal(cleanup.kept.length, 0)
    assert.equal(existsSync(clean.cwd), false)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('cleanup fails closed when worktree HEAD or Lead HEAD is null (unborn branch)', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    // Case A: Worktree on an unborn orphan branch (state.head === null).
    const orphanWt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-null', taskId: 'orphan-wt' })
    git(orphanWt.worktreeTop, 'checkout', '--orphan', 'mission/orphan-branch')
    git(orphanWt.worktreeTop, 'rm', '-rf', '.')
    const state = await summarizeWorktreeState(orphanWt.worktreeTop, orphanWt.baseHead)
    assert.equal(state.head, null)
    assert.deepEqual(state.dirtyFiles, [])

    const resA = await cleanupMissionWorktrees(main, { 'orphan-wt': orphanWt }, { worktreeRoot: wtRoot })
    assert.equal(resA.removed.length, 0)
    assert.equal(resA.kept.length, 1)
    assert.match(resA.kept[0].reason, /HEAD hợp lệ/)
    assert.equal(existsSync(orphanWt.cwd), true)

    // Case B: Lead checkout on an unborn orphan branch (repo.head === null).
    const cleanWt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-null', taskId: 'clean-wt' })
    git(main, 'checkout', '--orphan', 'empty-lead')
    git(main, 'rm', '-rf', '.')
    const leadInfo = await inspectGitRepo(main)
    assert.equal(leadInfo.head, null)

    const resB = await cleanupMissionWorktrees(main, { 'clean-wt': cleanWt }, { worktreeRoot: wtRoot })
    assert.equal(resB.removed.length, 0)
    assert.equal(resB.kept.length, 1)
    assert.match(resB.kept[0].reason, /HEAD hợp lệ/)
    assert.equal(existsSync(cleanWt.cwd), true)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('cleanup reports all entries in kept when inspectGitRepo fails or stat hits non-ENOENT error', async () => {
  const { base, main } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    const wt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-err', taskId: 't1' })

    // 1. inspectGitRepo fails (non-git rootCwd) -> reports ALL entries in kept.
    const nonGit = join(base, 'plain-root')
    mkdirSync(nonGit)
    const failRepo = await cleanupMissionWorktrees(nonGit, { t1: wt }, { worktreeRoot: wtRoot })
    assert.equal(failRepo.removed.length, 0)
    assert.equal(failRepo.kept.length, 1)
    assert.equal(failRepo.kept[0].taskId, 't1')
    assert.match(failRepo.kept[0].reason, /Git repository/)

    // 2. Non-ENOENT filesystem error (ENOTDIR: file used as parent dir) -> kept, NOT treated as ENOENT removed.
    const blockerFile = join(wtRoot, 'regular-file')
    writeFileSync(blockerFile, 'not a dir')
    const impossiblePath = join(blockerFile, 'child-wt')
    const errStat = await cleanupMissionWorktrees(main, {
      't-enotdir': { worktreeTop: impossiblePath, cwd: impossiblePath, branch: 'mission/x/y' },
    }, { worktreeRoot: wtRoot })
    assert.equal(errStat.removed.length, 0)
    assert.equal(errStat.kept.length, 1)
    assert.match(errStat.kept[0].reason, /ENOTDIR/)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('ensureTaskWorktree and cleanup reject symlink escapes', async () => {
  const { base, main } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  const outside = join(base, 'outside-target')
  mkdirSync(outside)
  try {
    // 1. Symlink as worktreeRoot itself -> rejected.
    const symRoot = join(base, 'sym-root')
    symlinkSync(outside, symRoot)
    await assert.rejects(
      ensureTaskWorktree(main, { worktreeRoot: symRoot, missionId: 'm1', taskId: 't1' }),
      /symlink/,
    )

    // 2. Symlink planted at candidate task path -> rejected on ensureTaskWorktree and kept on cleanup.
    const probe = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-sym', taskId: 't-sym' })
    const exactCandidate = probe.worktreeTop
    const cleanRes = await cleanupMissionWorktrees(main, { 't-sym': probe }, { worktreeRoot: wtRoot })
    assert.equal(cleanRes.removed.length, 1)
    // Empty mission parent directory is pruned after removing its last worktree.
    assert.equal(existsSync(dirname(exactCandidate)), false)
    mkdirSync(dirname(exactCandidate), { recursive: true })

    symlinkSync(outside, exactCandidate)
    await assert.rejects(
      ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-sym', taskId: 't-sym' }),
      /symlink/,
    )
    const cleanupSym = await cleanupMissionWorktrees(main, {
      't-sym': { worktreeTop: exactCandidate, cwd: exactCandidate, branch: probe.branch },
    }, { worktreeRoot: wtRoot })
    assert.equal(cleanupSym.removed.length, 0)
    assert.equal(cleanupSym.kept.length, 1)
    assert.match(cleanupSym.kept[0].reason, /symlink/)
    assert.equal(existsSync(outside), true)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('ensureTaskWorktree prevents collisions for long shared prefixes, foo_1 vs foo-1, sessions, and existing branches', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    const long1 = await ensureTaskWorktree(main, {
      worktreeRoot: wtRoot,
      sessionId: 'sess-1',
      missionId: 'mission-long',
      taskId: 'task_with_very_long_shared_prefix_1',
    })
    const long2 = await ensureTaskWorktree(main, {
      worktreeRoot: wtRoot,
      sessionId: 'sess-1',
      missionId: 'mission-long',
      taskId: 'task_with_very_long_shared_prefix_2',
    })
    assert.notEqual(long1.worktreeTop, long2.worktreeTop)
    assert.notEqual(long1.branch, long2.branch)

    const under = await ensureTaskWorktree(main, {
      worktreeRoot: wtRoot,
      sessionId: 'sess-1',
      missionId: 'm-punct',
      taskId: 'foo_1',
    })
    const dash = await ensureTaskWorktree(main, {
      worktreeRoot: wtRoot,
      sessionId: 'sess-1',
      missionId: 'm-punct',
      taskId: 'foo-1',
    })
    assert.notEqual(under.worktreeTop, dash.worktreeTop)
    assert.notEqual(under.branch, dash.branch)

    // Different sessionId produces distinct worktree & branch.
    const otherSess = await ensureTaskWorktree(main, {
      worktreeRoot: wtRoot,
      sessionId: 'sess-2',
      missionId: 'm-punct',
      taskId: 'foo-1',
    })
    assert.notEqual(dash.worktreeTop, otherSess.worktreeTop)
    assert.notEqual(dash.branch, otherSess.branch)

    // Pre-existing branch collision -> appends random hex suffix cleanly.
    const branchToCollide = dash.branch
    await cleanupMissionWorktrees(main, { 'foo-1': dash }, { worktreeRoot: wtRoot })
    git(main, 'branch', branchToCollide)
    const collided = await ensureTaskWorktree(main, {
      worktreeRoot: wtRoot,
      sessionId: 'sess-1',
      missionId: 'm-punct',
      taskId: 'foo-1',
    })
    assert.equal(collided.reused, false)
    assert.notEqual(collided.branch, branchToCollide)
    assert.match(collided.branch, new RegExp(`^${branchToCollide}-[0-9a-f]{6}$`))
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('worktree lockfile protects live worktree without polluting git status and cleans dead-PID stale locks', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    const wt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-lock', taskId: 't-lock' })
    assert.equal(await isWorktreeLocked(wt.worktreeTop, { worktreeRoot: wtRoot }), false)

    const lock = await acquireWorktreeLock(wt.worktreeTop, {
      worktreeRoot: wtRoot,
      runId: 'run-live-1',
      taskId: 't-lock',
      missionId: 'm-lock',
    })
    assert.ok(lock.lockPath.startsWith(join(wtRoot, '.locks')))
    assert.equal(await isWorktreeLocked(wt.worktreeTop, { worktreeRoot: wtRoot }), true)
    assert.equal(await isWorktreeLocked(wt.worktreeTop), true)

    // Lockfile must NEVER pollute git status inside the worktree.
    assert.equal(git(wt.worktreeTop, 'status', '--porcelain', '--ignored=matching').trim(), '')

    // Competing run cannot steal live lock.
    await assert.rejects(
      acquireWorktreeLock(wt.worktreeTop, { worktreeRoot: wtRoot, runId: 'run-other' }),
      err => err?.code === 'WORKTREE_LOCKED',
    )

    // Cleanup refuses to delete locked clean worktree.
    const keptWhileLocked = await cleanupMissionWorktrees(main, { 't-lock': wt }, { worktreeRoot: wtRoot })
    assert.equal(keptWhileLocked.removed.length, 0)
    assert.equal(keptWhileLocked.kept.length, 1)
    assert.match(keptWhileLocked.kept[0].reason, /lockfile/)
    assert.equal(existsSync(wt.cwd), true)

    // Wrong runId does not release lock.
    assert.equal(await releaseWorktreeLock(wt.worktreeTop, 'wrong-run', { worktreeRoot: wtRoot }), false)
    assert.equal(await isWorktreeLocked(wt.worktreeTop, { worktreeRoot: wtRoot }), true)

    // Correct runId releases lock.
    assert.equal(await releaseWorktreeLock(wt.worktreeTop, 'run-live-1', { worktreeRoot: wtRoot }), true)
    assert.equal(await isWorktreeLocked(wt.worktreeTop, { worktreeRoot: wtRoot }), false)

    // Dead PID lock is treated as stale, auto-cleaned, and allows acquisition & cleanup.
    const deadPid = getDeadPid()
    const staleLock = await acquireWorktreeLock(wt.worktreeTop, {
      worktreeRoot: wtRoot,
      runId: 'run-dead',
      pid: deadPid,
    })
    assert.equal(existsSync(staleLock.lockPath), true)
    assert.equal(await isWorktreeLocked(wt.worktreeTop, { worktreeRoot: wtRoot }), false)
    assert.equal(existsSync(staleLock.lockPath), false)

    // Re-plant dead-PID lock and verify acquireWorktreeLock reclaims it.
    await acquireWorktreeLock(wt.worktreeTop, { worktreeRoot: wtRoot, runId: 'run-dead-2', pid: deadPid })
    const reclaimed = await acquireWorktreeLock(wt.worktreeTop, { worktreeRoot: wtRoot, runId: 'run-new' })
    assert.equal(reclaimed.staleCleared, true)
    assert.equal(reclaimed.runId, 'run-new')
    assert.equal(await releaseWorktreeLock(wt.worktreeTop, 'run-new', { worktreeRoot: wtRoot }), true)

    // Now cleanup succeeds cleanly.
    const removedAfterUnlock = await cleanupMissionWorktrees(main, { 't-lock': wt }, { worktreeRoot: wtRoot })
    assert.equal(removedAfterUnlock.removed.length, 1)
    assert.equal(existsSync(wt.cwd), false)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('Windows path normalization helper handles backslashes, drive casing, and trailing slashes', () => {
  assert.equal(normalizePathForCompare('C:\\Users\\Dev\\wt-a\\', 'win32'), 'c:/users/dev/wt-a')
  assert.equal(sameNormalizedPath('C:\\Users\\Dev\\wt-a\\', 'c:/users/dev/wt-a', 'win32'), true)
  assert.equal(sameNormalizedPath('D:\\Repo\\\\sub\\wt', 'd:/repo/sub/wt/', 'win32'), true)
  assert.equal(sameNormalizedPath('/tmp/Wt-A', '/tmp/wt-a', 'linux'), false)
  assert.equal(sameNormalizedPath('/tmp/wt-a/', '/tmp/wt-a', 'linux'), true)
})

test('buildGitEnv scrubs ALL GIT_* variables while preserving PATH/HOME, and real git calls ignore poisoned GIT_* env', async () => {
  const scrubbed = buildGitEnv({
    PATH: '/usr/bin',
    HOME: '/root',
    CUSTOM_APP_VAR: 'keep-me',
    GIT_DIR: '/poison/.git',
    GIT_WORK_TREE: '/poison',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: '/poison/objects',
    GIT_CONFIG_PARAMETERS: "'core.bare=true'",
    GIT_INDEX_FILE: '/poison/index',
  }, 'linux')
  assert.equal(scrubbed.PATH, '/usr/bin')
  assert.equal(scrubbed.HOME, '/root')
  assert.equal(scrubbed.CUSTOM_APP_VAR, 'keep-me')
  assert.equal(scrubbed.GIT_OPTIONAL_LOCKS, '0')
  assert.equal(scrubbed.GIT_TERMINAL_PROMPT, '0')
  for (const key of Object.keys(scrubbed)) {
    if (key.startsWith('GIT_')) {
      assert.ok(key === 'GIT_OPTIONAL_LOCKS' || key === 'GIT_TERMINAL_PROMPT', `unexpected GIT_* key: ${key}`)
    }
  }

  const { base, main } = repo()
  const prevGitDir = process.env.GIT_DIR
  const prevGitConfig = process.env.GIT_CONFIG_PARAMETERS
  try {
    process.env.GIT_DIR = join(base, 'nonexistent.git')
    process.env.GIT_CONFIG_PARAMETERS = "'core.bare=true'"
    const info = await inspectGitRepo(main)
    assert.equal(info.isGitRepo, true)
    assert.equal(info.isBare, false)
    assert.equal(await validateWorktree(main, join(base, 'wt-a')), join(base, 'wt-a'))
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = prevGitDir
    if (prevGitConfig === undefined) delete process.env.GIT_CONFIG_PARAMETERS
    else process.env.GIT_CONFIG_PARAMETERS = prevGitConfig
    rmSync(base, { recursive: true, force: true })
  }
})

test('detects bare repositories with clear diagnostic messages', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-bare-'))
  const bare = join(base, 'repo.git')
  const wtRoot = join(base, 'worktrees')
  try {
    execFileSync('git', ['init', '--bare', '-q', bare], { stdio: 'pipe' })
    const info = await inspectGitRepo(bare)
    assert.equal(info.isGitRepo, true)
    assert.equal(info.isBare, true)
    assert.equal(info.topLevel, null)
    assert.match(info.error, /bare repository/)

    await assert.rejects(
      ensureTaskWorktree(bare, { worktreeRoot: wtRoot, missionId: 'm1', taskId: 't1' }),
      /bare repository/,
    )
    await assert.rejects(
      validateWorktree(bare, bare),
      /bare repository/,
    )
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('ensureTaskWorktree rejects untracked subPath missing in worktree HEAD without leaking orphan worktree', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    const untrackedSub = join(main, 'untracked-subdir')
    mkdirSync(untrackedSub)
    await assert.rejects(
      ensureTaskWorktree(untrackedSub, { worktreeRoot: wtRoot, missionId: 'm-sub', taskId: 't-sub' }),
      /untracked-subdir.*HEAD/,
    )
    // Verify freshly created worktree was cleaned up (only main, wt-a, wt-det remain).
    const listed = git(main, 'worktree', 'list', '--porcelain')
    assert.equal(listed.includes('m-sub'), false)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('ensureTaskWorktree does not swallow locked or detached errors on reuse', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    const wt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-reuse', taskId: 't-locked' })
    git(main, 'worktree', 'lock', wt.worktreeTop)
    await assert.rejects(
      ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-reuse', taskId: 't-locked' }),
      /đang bị khóa/,
    )
    git(main, 'worktree', 'unlock', wt.worktreeTop)

    git(wt.worktreeTop, 'checkout', '-q', '--detach')
    await assert.rejects(
      ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-reuse', taskId: 't-locked' }),
      /detached HEAD/,
    )
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('parseGitVersion and checkGitVersion validate Git >= 2.36 and cache host result', async () => {
  assert.deepEqual(parseGitVersion('git version 2.43.0'), { major: 2, minor: 43, patch: 0, raw: 'git version 2.43.0' })
  assert.deepEqual(parseGitVersion('git version 2.36.0.windows.1'), { major: 2, minor: 36, patch: 0, raw: 'git version 2.36.0.windows.1' })
  assert.deepEqual(parseGitVersion('git version 2.39.3 (Apple Git-146)'), { major: 2, minor: 39, patch: 3, raw: 'git version 2.39.3 (Apple Git-146)' })
  assert.equal(parseGitVersion('not a version'), null)

  await assert.rejects(
    checkGitVersion({ versionRunner: () => 'git version 2.35.9' }),
    /2\.35\.9.*2\.36/,
  )
  const exactMin = await checkGitVersion({ versionRunner: () => 'git version 2.36.0' })
  assert.equal(exactMin.supported, true)
  assert.equal(exactMin.minor, 36)

  const v3 = await checkGitVersion({ versionRunner: () => 'git version 3.0.1' })
  assert.equal(v3.supported, true)

  const first = await checkGitVersion()
  const second = await checkGitVersion()
  assert.equal(first, second)
  assert.equal(first.supported, true)
})

test('inspectUnmergedWorktrees detects unmerged commits, dirty files, and ignored files', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    writeFileSync(join(main, '.gitignore'), '*.local\n')
    git(main, 'add', '.gitignore')
    git(main, 'commit', '-qm', 'ignore local')

    const clean = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-chk', taskId: 't-clean' })
    const dirty = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-chk', taskId: 't-dirty' })
    const ignored = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-chk', taskId: 't-ignored' })
    const committed = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-chk', taskId: 't-commit' })

    writeFileSync(join(dirty.cwd, 'wip.txt'), 'wip')
    writeFileSync(join(ignored.cwd, 'notes.local'), 'secret')

    git(committed.cwd, 'config', 'user.email', 'worker@test')
    git(committed.cwd, 'config', 'user.name', 'worker')
    writeFileSync(join(committed.cwd, 'feature.txt'), 'feat\n')
    git(committed.cwd, 'add', 'feature.txt')
    git(committed.cwd, 'commit', '-qm', 'unmerged feature')

    const check = await inspectUnmergedWorktrees(main, {
      't-clean': clean,
      't-dirty': dirty,
      't-ignored': ignored,
      't-commit': committed,
    })
    assert.equal(check.ok, false)
    assert.equal(check.unmerged.length, 3)

    const byId = new Map(check.unmerged.map(u => [u.taskId, u]))
    assert.equal(byId.has('t-clean'), false)
    assert.equal(byId.get('t-dirty').dirtyCount, 1)
    assert.equal(byId.get('t-dirty').ignoredCount, 0)
    assert.equal(byId.get('t-ignored').dirtyCount, 0)
    assert.equal(byId.get('t-ignored').ignoredCount, 1)
    assert.equal(byId.get('t-commit').branch, committed.branch)
    assert.ok(byId.get('t-commit').headSha)
    assert.equal(byId.get('t-commit').worktreePath, committed.worktreeTop)
    assert.match(byId.get('t-commit').reason, /chưa gộp/)

    // Merge committed branch into main -> now clean + committed both pass.
    git(main, 'merge', '--ff-only', committed.branch)
    const afterMerge = await inspectUnmergedWorktrees(main, {
      't-clean': clean,
      't-commit': committed,
    })
    assert.equal(afterMerge.ok, true)
    assert.deepEqual(afterMerge.unmerged, [])
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('inspectUnmergedWorktrees handles empty map, invalid/bare repo, absent worktrees, and access/git errors', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    assert.deepEqual(await inspectUnmergedWorktrees(main, {}), { ok: true, unmerged: [] })

    const committed = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-u2', taskId: 't-gone' })
    git(committed.cwd, 'config', 'user.email', 'worker@test')
    git(committed.cwd, 'config', 'user.name', 'worker')
    writeFileSync(join(committed.cwd, 'x.txt'), 'x\n')
    git(committed.cwd, 'add', 'x.txt')
    git(committed.cwd, 'commit', '-qm', 'unmerged commit')

    // 1. Non-git rootCwd fails closed for all entries.
    const plain = join(base, 'plain')
    mkdirSync(plain)
    const badRepo = await inspectUnmergedWorktrees(plain, { 't-gone': committed })
    assert.equal(badRepo.ok, false)
    assert.equal(badRepo.unmerged.length, 1)
    assert.match(badRepo.unmerged[0].reason, /Git repository/)

    // 2. Bare repo rootCwd fails closed with bare message.
    const bare = join(base, 'bare.git')
    execFileSync('git', ['init', '--bare', '-q', bare], { stdio: 'pipe' })
    const bareRes = await inspectUnmergedWorktrees(bare, { 't-gone': committed })
    assert.equal(bareRes.ok, false)
    assert.match(bareRes.unmerged[0].reason, /bare repo/)

    // 3. Worktree directory removed manually (ENOENT) while unmerged branch still exists.
    rmSync(committed.worktreeTop, { recursive: true, force: true })
    const missingDir = await inspectUnmergedWorktrees(main, { 't-gone': committed })
    assert.equal(missingDir.ok, false)
    assert.equal(missingDir.unmerged.length, 1)
    assert.match(missingDir.unmerged[0].reason, /chưa gộp/)

    // 4. Absent worktree whose branch was already deleted -> ok: true.
    git(main, 'worktree', 'prune')
    git(main, 'branch', '-D', committed.branch)
    const goneBoth = await inspectUnmergedWorktrees(main, { 't-gone': committed })
    assert.equal(goneBoth.ok, true)

    // 5. Non-ENOENT stat error (ENOTDIR) and non-git existing dir (summarizeWorktreeState returns null).
    const fileBlocker = join(base, 'blocker')
    writeFileSync(fileBlocker, 'x')
    const errCheck = await inspectUnmergedWorktrees(main, {
      enotdir: { worktreeTop: join(fileBlocker, 'sub'), branch: 'mission/a/b' },
      nongit: { worktreeTop: plain, branch: 'mission/a/c' },
    })
    assert.equal(errCheck.ok, false)
    assert.equal(errCheck.unmerged.length, 2)
    assert.match(errCheck.unmerged[0].reason, /ENOTDIR/)
    assert.match(errCheck.unmerged[1].reason, /không đọc được trạng thái Git/)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('checkGitVersion reports ENOENT, runner error, and unparseable version outputs cleanly', async () => {
  await assert.rejects(
    checkGitVersion({
      versionRunner: () => {
        const err = new Error('spawn git ENOENT')
        err.code = 'ENOENT'
        throw err
      },
    }),
    /Không tìm thấy lệnh git/,
  )
  await assert.rejects(
    checkGitVersion({
      versionRunner: () => {
        const err = new Error('boom')
        err.stderr = 'fatal: broken binary\nmore'
        throw err
      },
    }),
    /fatal: broken binary/,
  )
  await assert.rejects(
    checkGitVersion({ versionRunner: () => 'totally invalid output' }),
    /Không đọc được phiên bản Git/,
  )
})

test('path helpers handle UNC paths, non-strings, and allowEqual boundaries', () => {
  assert.equal(normalizePathForCompare('\\\\server\\share\\\\sub\\', 'win32'), '//server/share/sub')
  assert.equal(normalizePathForCompare(null), '')
  assert.equal(sameNormalizedPath('', '/tmp'), false)
  assert.equal(isPathInside('', '/tmp'), false)
  assert.equal(isPathInside('/tmp/wt', '/tmp/wt', { allowEqual: false }), false)
  assert.equal(isPathInside('/tmp/wt', '/tmp/wt', { allowEqual: true }), true)
  assert.equal(isPathInside('/tmp/wt', '/tmp/wt-sibling'), false)
})

test('lockfile edge cases: default lock root, re-entrant same owner, object release, corrupt/invalid lockfiles', async () => {
  const { base, main } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    const wt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-lk2', taskId: 't-lk2' })

    // Invalid worktreeRoot rejected.
    await assert.rejects(
      acquireWorktreeLock(wt.worktreeTop, { worktreeRoot: 'relative/path' }),
      /đường dẫn tuyệt đối/,
    )

    // Default lock root (no worktreeRoot passed) stores sibling .locks outside worktree.
    const lock1 = await acquireWorktreeLock(wt.worktreeTop, { runId: 'same-run' })
    assert.equal(await isWorktreeLocked(wt.worktreeTop), true)

    // Re-entrant acquisition with same runId and same pid succeeds cleanly.
    const reentrant = await acquireWorktreeLock(wt.worktreeTop, { runId: 'same-run', pid: process.pid })
    assert.equal(reentrant.runId, 'same-run')

    // Object form releaseWorktreeLock(wtPath, { runId }).
    assert.equal(await releaseWorktreeLock(wt.worktreeTop, { runId: 'same-run' }), true)
    assert.equal(await isWorktreeLocked(wt.worktreeTop), false)

    // Corrupt JSON lockfile fails closed (treated as live).
    writeFileSync(lock1.lockPath, '{not-valid-json')
    assert.equal(await isWorktreeLocked(wt.worktreeTop), true)
    rmSync(lock1.lockPath)

    // Lockfile with invalid pid (pid: -1) is treated as stale and cleaned by releaseWorktreeLock.
    writeFileSync(lock1.lockPath, JSON.stringify({ pid: -1, runId: 'bad-pid' }))
    assert.equal(await releaseWorktreeLock(wt.worktreeTop, 'other-run'), true)
    assert.equal(existsSync(lock1.lockPath), false)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('validateWorktree, ensureTaskWorktree, summarizeWorktreeState, and cleanup cover remaining safety branches', async () => {
  const { base, main, git } = repo()
  const wtRoot = join(base, 'managed-worktrees')
  try {
    // 1. validateWorktree rejects worktree belonging to a different Git repo.
    const otherRepo = join(base, 'other-repo')
    mkdirSync(otherRepo)
    git(otherRepo, 'init', '-q', '-b', 'main')
    git(otherRepo, 'config', 'user.email', 'o@test')
    git(otherRepo, 'config', 'user.name', 'o')
    writeFileSync(join(otherRepo, 'b.txt'), 'b\n')
    git(otherRepo, 'add', 'b.txt')
    git(otherRepo, 'commit', '-qm', 'init other')
    const otherWt = join(base, 'other-wt')
    git(otherRepo, 'worktree', 'add', '-q', '-b', 'other-feat', otherWt)
    await assert.rejects(validateWorktree(main, otherWt), /cùng một repository Git/)

    // 2. inspectGitRepo & summarizeWorktreeState on detached HEAD + invalid baseHead + non-git dir.
    const detDir = join(base, 'wt-det')
    const detRepo = await inspectGitRepo(detDir)
    assert.equal(detRepo.isGitRepo, true)
    assert.equal(detRepo.branch, null)
    const detState = await summarizeWorktreeState(detDir, '0000000000000000000000000000000000000000')
    assert.equal(detState.branch, null)
    assert.deepEqual(detState.commits, [])
    assert.equal(await summarizeWorktreeState(join(base, 'missing-dir'), null), null)

    // 3. ensureTaskWorktree rejects non-git dir, unborn HEAD repo, and relative worktreeRoot.
    const plain = join(base, 'plain-dir')
    mkdirSync(plain)
    await assert.rejects(
      ensureTaskWorktree(plain, { worktreeRoot: wtRoot, missionId: 'm', taskId: 't' }),
      /không nằm trong repository Git/,
    )
    const unborn = join(base, 'unborn-repo')
    mkdirSync(unborn)
    git(unborn, 'init', '-q', '-b', 'main')
    await assert.rejects(
      ensureTaskWorktree(unborn, { worktreeRoot: wtRoot, missionId: 'm', taskId: 't' }),
      /chưa có commit khởi tạo/,
    )
    await assert.rejects(
      ensureTaskWorktree(main, { worktreeRoot: 'relative-root', missionId: 'm', taskId: 't' }),
      /đường dẫn tuyệt đối/,
    )

    // 4. ensureTaskWorktree rejects non-directory file at candidateDir and symlink at parentDir.
    const sample = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-edge', taskId: 't-file' })
    const samplePath = sample.worktreeTop
    const sampleBranch = sample.branch
    await cleanupMissionWorktrees(main, { 't-file': sample }, wtRoot)
    mkdirSync(dirname(samplePath), { recursive: true })
    writeFileSync(samplePath, 'not a dir')
    await assert.rejects(
      ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-edge', taskId: 't-file' }),
      /không phải thư mục/,
    )
    rmSync(samplePath)

    // Reuse path when untracked subPath does not exist inside an existing worktree.
    const reuseWt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm-edge', taskId: 't-file' })
    const untrackedInMain = join(main, 'late-untracked')
    mkdirSync(untrackedInMain)
    await assert.rejects(
      ensureTaskWorktree(untrackedInMain, { worktreeRoot: wtRoot, missionId: 'm-edge', taskId: 't-file' }),
      /late-untracked.*HEAD/,
    )
    rmSync(untrackedInMain, { recursive: true, force: true })

    // 5. cleanupMissionWorktrees handles git-locked worktree, ENOENT absent worktree with mission/ branch,
    //    empty worktrees map, and invalid (non-directory) worktreeRoot.
    assert.deepEqual(await cleanupMissionWorktrees(main, {}, { worktreeRoot: wtRoot }), { removed: [], kept: [] })

    git(main, 'worktree', 'lock', reuseWt.worktreeTop)
    const gitLockedRes = await cleanupMissionWorktrees(main, { 't-file': reuseWt }, { worktreeRoot: wtRoot })
    assert.equal(gitLockedRes.removed.length, 0)
    assert.equal(gitLockedRes.kept.length, 1)
    assert.match(gitLockedRes.kept[0].reason, /git worktree lock/)
    git(main, 'worktree', 'unlock', reuseWt.worktreeTop)

    // ENOENT worktree with missing mission/ branch (branch -d fails safely, worktree marked absent/removed)
    // and ENOENT worktree with existing clean mission/ branch (branch deleted safely).
    const orphanCleanBranch = 'mission/m-edge/clean-absent'
    git(main, 'branch', orphanCleanBranch)
    const absentRes = await cleanupMissionWorktrees(main, {
      't-absent-clean': { worktreeTop: join(wtRoot, 'does-not-exist-1'), branch: orphanCleanBranch },
      't-absent-missing': { worktreeTop: join(wtRoot, 'does-not-exist-2'), branch: 'mission/m-edge/nonexistent' },
    }, { worktreeRoot: wtRoot })
    assert.equal(absentRes.removed.length, 2)
    assert.equal(git(main, 'branch', '--list', orphanCleanBranch).trim(), '')

    // worktreeRoot is a regular file (canonicalDirectory throws non-ENOENT error).
    const fileRoot = join(base, 'file-root')
    writeFileSync(fileRoot, 'file')
    const badRootRes = await cleanupMissionWorktrees(main, { 't-file': reuseWt }, { worktreeRoot: fileRoot })
    assert.equal(badRootRes.removed.length, 0)
    assert.equal(badRootRes.kept.length, 1)
    assert.match(badRootRes.kept[0].reason, /không xác thực được worktreeRoot/)

    // Clean up reuseWt cleanly.
    const finalClean = await cleanupMissionWorktrees(main, { 't-file': reuseWt }, wtRoot)
    assert.equal(finalClean.removed.length, 1)
  } finally { rmSync(base, { recursive: true, force: true }) }
})
