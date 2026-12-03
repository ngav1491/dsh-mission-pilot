import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanupMissionWorktrees,
  ensureTaskWorktree,
  inspectGitRepo,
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

test('accepts a linked worktree on its own branch', async () => {
  const { base, main } = repo()
  try {
    assert.equal(await validateWorktree(main, join(base, 'wt-a')), join(base, 'wt-a'))
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('rejects the Lead checkout, nested paths and detached worktrees', async () => {
  const { base, main } = repo()
  try {
    await assert.rejects(validateWorktree(main, main), /checkout của Lead/)
    await assert.rejects(validateWorktree(main, join(base, 'wt-det')), /detached HEAD/)
    await assert.rejects(validateWorktree(main, join(main, 'sub')), /không tồn tại/)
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

    const sub = join(main, 'nested')
    mkdirSync(sub)
    const gitInfo = await inspectGitRepo(sub)
    assert.equal(gitInfo.isGitRepo, true)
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
    assert.ok(first.cwd.startsWith(wtRoot))
    assert.equal(first.branch, 'mission/m1/task-clean')
    assert.equal(git(main, 'status', '--porcelain').trim(), '')

    const retried = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm1', taskId: 'task-clean' })
    assert.equal(retried.reused, true)
    assert.equal(retried.cwd, first.cwd)

    const dirty = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'm1', taskId: 'task-dirty' })
    writeFileSync(join(dirty.cwd, 'new.txt'), 'uncommitted')
    const dirtySummary = await summarizeWorktreeState(dirty.worktreeTop, dirty.baseHead)
    assert.equal(dirtySummary.hasChanges, true)
    assert.equal(dirtySummary.dirtyFiles.length, 1)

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
    })
    assert.equal(cleanup.removed.length, 1)
    assert.equal(existsSync(first.cwd), false)
    assert.equal(cleanup.kept.length, 2)
    assert.equal(existsSync(dirty.cwd), true)
    assert.equal(existsSync(committed.cwd), true)
  } finally { rmSync(base, { recursive: true, force: true }) }
})
