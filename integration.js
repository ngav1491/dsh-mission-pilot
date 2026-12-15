// Host-side managed integration: mission-owned Git branch + linked worktree,
// serial merge queue in `blocked_by` order, `write_scopes` enforcement, and the
// `inspectMissionIntegration` gate used by Validator/Complete.
//
// Invariants:
//  - The Lead checkout is NEVER merged into, reset, or checked out by this module.
//  - Every merge happens inside a dedicated linked worktree on a mission-owned
//    branch (`mission/<mission-dir>/integration`), under the store lockfile.
//  - A conflicting merge is aborted before returning, leaving the integration
//    worktree exactly at its previous HEAD and the Worker branch intact.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, realpath, rmdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  buildGitEnv,
  canonicalDirectory,
  checkGitVersion,
  classifyIgnoredPaths,
  ensureWorktreeNodeModules,
  inspectGitRepo,
  isPathInside,
  releaseWorktreeLock,
  removeWorktreeNodeModules,
  summarizeWorktreeState,
  validateWorktree,
} from './worktree.js'
import {
  execFilePlatformOptions,
  gitPlatformArgs,
  resolveGitBinary,
} from './platform.js'

const run = promisify(execFile)

const GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const MAX_GIT_BUFFER = 8 * 1024 * 1024
const DEFAULT_MERGE_TIMEOUT_MS = 120_000
const ignoreError = () => {}

export const INTEGRATION_TASK_STATUS = Object.freeze({
  integrated: 'integrated',
  conflict: 'conflict',
  outOfScope: 'out_of_scope',
  superseded: 'superseded',
  noChanges: 'no_changes',
})

function isValidGitSha(value) {
  return typeof value === 'string' && GIT_SHA_RE.test(value.trim())
}

function shortHash(input, len = 6) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, len)
}

function safeSlug(input, maxLen = 28) {
  const clean = String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '')
  return clean || 'mission'
}

async function runGit(cwd, args, { timeout = 30_000, allowFailure = false } = {}) {
  const gitBin = resolveGitBinary() ?? 'git'
  const pArgs = gitPlatformArgs()
  try {
    const { stdout } = await run(gitBin, [...pArgs, '-C', cwd, ...args], execFilePlatformOptions({
      env: buildGitEnv(),
      timeout,
      maxBuffer: MAX_GIT_BUFFER,
      encoding: 'utf8',
    }))
    return { ok: true, stdout: stdout.replace(/\r?\n$/, ''), stderr: '' }
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('Không tìm thấy lệnh git trên máy chủ DSH.')
    const result = {
      ok: false,
      stdout: typeof error?.stdout === 'string' ? error.stdout.replace(/\r?\n$/, '') : '',
      stderr: typeof error?.stderr === 'string' ? error.stderr.replace(/\r?\n$/, '') : '',
      code: error?.code,
      error,
    }
    if (allowFailure) return result
    const detail = result.stderr || result.stdout || error?.message || String(error)
    throw new Error(`Lệnh Git thất bại tại "${cwd}": ${detail}`)
  }
}

/**
 * `git -c user.name=... -c user.email=...` fallback used ONLY when the repo has
 * no configured identity. Never writes any git config file.
 */
export async function withIdentityFallback(repoRoot, args) {
  const [name, email] = await Promise.all([
    runGit(repoRoot, ['config', '--get', 'user.name'], { allowFailure: true }),
    runGit(repoRoot, ['config', '--get', 'user.email'], { allowFailure: true }),
  ])
  if (name.ok && name.stdout.trim() && email.ok && email.stdout.trim()) return args
  return ['-c', 'user.name=Mission Pilot', '-c', 'user.email=mission-pilot@local', ...args]
}

async function isAncestor(cwd, ancestorSha, descendantSha) {
  if (!isValidGitSha(ancestorSha) || !isValidGitSha(descendantSha)) return false
  if (ancestorSha.trim() === descendantSha.trim()) return true
  const res = await runGit(cwd, ['merge-base', '--is-ancestor', ancestorSha.trim(), descendantSha.trim()], { allowFailure: true })
  return res.ok
}

/** Public ancestor check used by dispatch lineage and validation bindings. */
export async function isCommitAncestor(cwd, ancestorSha, descendantSha) {
  return isAncestor(cwd, ancestorSha, descendantSha)
}

/** Resolve a commit SHA from a branch ref or any rev; `null` when unknown. */
export async function resolveGitRev(cwd, rev) {
  if (typeof rev !== 'string' || !rev.trim()) return null
  const res = await runGit(cwd, ['rev-parse', '--verify', `${rev.trim()}^{commit}`], { allowFailure: true })
  return res.ok && isValidGitSha(res.stdout) ? res.stdout.trim() : null
}

/** Current `HEAD` SHA of a worktree / repository, or `null` when unavailable. */
export async function resolveGitHead(cwd) {
  return resolveGitRev(cwd, 'HEAD')
}

// ---------------------------------------------------------------------------
// User Testing checkout integrity (P1-2)
// ---------------------------------------------------------------------------

/**
 * List tracked-file mutations in a worktree. Untracked (`??`) files are ignored:
 * User Testing may legitimately create caches, logs or build output, but it must
 * never modify tracked source. Fails closed when `git status` is unavailable.
 */
export async function inspectUserTestingMutations(worktreePath) {
  const res = await runGit(worktreePath, ['status', '--porcelain', '-z'], { allowFailure: true })
  if (!res.ok) {
    return { ok: false, clean: false, trackedMutations: [], error: res.stderr || 'git status failed' }
  }
  const tokens = res.stdout.split('\0')
  const trackedMutations = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token || token.length < 4) continue
    const status = token.slice(0, 2)
    if (status === '??' || status === '!!') continue
    const file = token.slice(3)
    trackedMutations.push({ status, file })
    if (status.includes('R') || status.includes('C')) i++ // rename/copy consumes the old path
  }
  return { ok: trackedMutations.length === 0, clean: trackedMutations.length === 0, trackedMutations }
}

/**
 * Restore an integration worktree to the validated HEAD after User Testing
 * mutated tracked files. Host-side countermeasure: User Testing itself is denied
 * destructive Git commands by the guard.
 */
export async function restoreUserTestingWorktree(worktreePath, headSha = null) {
  const target = typeof headSha === 'string' && headSha.trim() ? headSha.trim() : 'HEAD'
  const reset = await runGit(worktreePath, ['reset', '--hard', target], { allowFailure: true })
  const clean = await runGit(worktreePath, ['clean', '-fd'], { allowFailure: true })
  return { ok: reset.ok && clean.ok, head: await resolveGitHead(worktreePath) }
}

// ---------------------------------------------------------------------------
// write_scopes enforcement (P0-7)
// ---------------------------------------------------------------------------

/**
 * Normalize a declared write scope to a POSIX relative path.
 * `.` and `*` are the repo-wide marker (empty string). Returns `null` for
 * unusable scopes (absolute paths, traversal, control characters).
 */
export function normalizeScopePath(raw) {
  if (typeof raw !== 'string') return null
  let value = raw.trim().replaceAll('\\', '/')
  if (!value || /[\x00-\x1f]/.test(value)) return null
  if (value === '.' || value === '*' || value === './') return ''
  value = value.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  if (!value) return ''
  if (value === '.' || value === '*') return ''
  if (value.startsWith('/') || /^[a-zA-Z]:/u.test(value)) return null
  const parts = value.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) return null
  return value
}

/** Normalize a scope list, keeping order and dropping invalid/duplicate scopes. */
export function normalizeWriteScopes(scopes) {
  if (!Array.isArray(scopes)) return []
  const seen = new Set()
  const out = []
  for (const raw of scopes) {
    const normalized = normalizeScopePath(raw)
    if (normalized === null) continue
    if (seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

/** True when `filePath` is `scope` itself or nested underneath it. */
export function scopeContainsPath(scope, filePath) {
  const normalizedScope = normalizeScopePath(scope)
  if (normalizedScope === null) return false
  if (normalizedScope === '') return true
  const normalizedFile = String(filePath ?? '')
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/u, '')
  if (!normalizedFile) return false
  return normalizedFile === normalizedScope || normalizedFile.startsWith(`${normalizedScope}/`)
}

/** True when two normalized scopes are equal, nested, or either is repo-wide. */
export function scopesOverlap(a, b) {
  const left = normalizeScopePath(a)
  const right = normalizeScopePath(b)
  if (left === null || right === null) return false
  if (left === '' || right === '') return true
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

function transitiveDependencySet(tasks, taskId) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const seen = new Set()
  const stack = [...(byId.get(taskId)?.blockedBy ?? [])]
  while (stack.length > 0) {
    const dep = stack.pop()
    if (seen.has(dep) || !byId.has(dep)) continue
    seen.add(dep)
    stack.push(...(byId.get(dep)?.blockedBy ?? []))
  }
  return seen
}

/**
 * Plan-time `write_scopes` overlap detection.
 *
 * Two `worktree` tasks are concurrent iff neither transitively depends on the
 * other. Both must declare at least one non-empty scope for a pair to be
 * checked (tasks that omit scopes stay permissive for backward compatibility).
 *
 * @returns {Array<{ taskIds: [string, string], overlaps: Array<{ taskId: string, scope: string, otherScope: string }> }>}
 */
export function findWriteScopeOverlaps(tasks) {
  const list = Array.isArray(tasks) ? tasks.filter(task => task && typeof task.id === 'string') : []
  const dependents = new Map(list.map(task => [task.id, transitiveDependencySet(list, task.id)]))
  const conflicts = []
  for (let i = 0; i < list.length; i++) {
    const left = list[i]
    if (left.mode !== 'worktree') continue
    const leftScopes = normalizeWriteScopes(left.writeScopes)
    if (leftScopes.length === 0) continue
    for (let j = i + 1; j < list.length; j++) {
      const right = list[j]
      if (right.mode !== 'worktree') continue
      const rightScopes = normalizeWriteScopes(right.writeScopes)
      if (rightScopes.length === 0) continue
      if (dependents.get(left.id)?.has(right.id) || dependents.get(right.id)?.has(left.id)) continue
      const overlaps = []
      for (const scope of leftScopes) {
        for (const otherScope of rightScopes) {
          if (!scopesOverlap(scope, otherScope)) continue
          overlaps.push({ taskId: left.id, scope, otherScope })
        }
      }
      if (overlaps.length > 0) {
        conflicts.push({ taskIds: [left.id, right.id], overlaps })
      }
    }
  }
  return conflicts
}

/** Human-readable plan-time rejection for overlapping concurrent scopes. */
export function describeWriteScopeConflicts(conflicts) {
  const pairs = conflicts.map(conflict => {
    const scopes = [...new Set(conflict.overlaps
      .map(overlap => `\`${overlap.scope || '.'}\` ↔ \`${overlap.otherScope || '.'}\``))]
    return `- ${conflict.taskIds[0]} ↔ ${conflict.taskIds[1]}: ${scopes.join(', ')}`
  })
  return [
    'Kế hoạch bị từ chối vì các task worktree chạy SONG SONG có write_scopes chồng lấn:',
    ...pairs,
    'Hãy tách write_scopes thành các vùng tệp không giao nhau, hoặc thêm blocked_by để tuần tự hóa các task này.',
  ].join('\n')
}

function parseNameStatusRecords(raw) {
  const tokens = String(raw ?? '').split('\0')
  const entries = []
  let i = 0
  while (i < tokens.length) {
    const status = tokens[i]
    if (!status) {
      i++
      continue
    }
    if (/^[RC]\d*/u.test(status)) {
      const oldPath = tokens[i + 1]
      const newPath = tokens[i + 2]
      if (oldPath) entries.push({ status, path: oldPath, old: true })
      if (newPath) entries.push({ status, path: newPath, old: false })
      i += 3
      continue
    }
    const path = tokens[i + 1]
    if (path) entries.push({ status, path, old: false })
    i += 2
  }
  return entries
}

async function resolveScopeDiffBase(cwd, baseSha, headSha, integrationHead) {
  const cleanBase = isValidGitSha(baseSha) ? baseSha.trim() : null
  const cleanHead = isValidGitSha(headSha) ? headSha.trim() : null
  const cleanInt = isValidGitSha(integrationHead) ? integrationHead.trim() : null
  if (!cleanHead) return { mode: 'none', effectiveBase: cleanBase, mergeBases: [] }
  if (!cleanInt) return { mode: 'range', effectiveBase: cleanBase, mergeBases: cleanBase ? [cleanBase] : [] }
  if (cleanInt === cleanHead) {
    return { mode: 'empty', effectiveBase: cleanHead, mergeBases: [cleanHead] }
  }
  const mb = await runGit(cwd, ['merge-base', '--all', cleanInt, cleanHead], { allowFailure: true })
  const bases = mb.ok
    ? [...new Set(mb.stdout.split(/\r?\n/).map(s => s.trim()).filter(isValidGitSha))]
    : []
  if (bases.length === 1) {
    const candidate = bases[0]
    if (!cleanBase || candidate === cleanInt || candidate === cleanBase || await isAncestor(cwd, cleanBase, candidate)) {
      return { mode: 'range', effectiveBase: candidate, mergeBases: bases }
    }
    return { mode: 'range', effectiveBase: cleanBase, mergeBases: bases }
  }
  if (bases.length > 1) {
    // Criss-cross merge: inspect task commits exclusive of integrationHead and
    // combined conflict-resolution edits on merge commits.
    return { mode: 'criss-cross', effectiveBase: cleanInt, mergeBases: bases }
  }
  return { mode: 'range', effectiveBase: cleanBase ?? cleanInt, mergeBases: [] }
}

async function collectTaskDiffPaths(cwd, baseSha, headSha, options = {}) {
  const paths = new Set()
  const cleanHead = isValidGitSha(headSha) ? headSha.trim() : null
  if (!cleanHead) return { paths, effectiveBase: isValidGitSha(baseSha) ? baseSha.trim() : null }

  const resolution = await resolveScopeDiffBase(cwd, baseSha, cleanHead, options?.integrationHead ?? null)
  if (resolution.mode === 'empty') {
    return { paths, effectiveBase: resolution.effectiveBase }
  }
  if (resolution.mode === 'criss-cross') {
    const intSha = resolution.effectiveBase
    const nonMergeRevs = await runGit(cwd, ['rev-list', '--no-merges', `${intSha}..${cleanHead}`], { allowFailure: true })
    if (nonMergeRevs.ok) {
      for (const sha of nonMergeRevs.stdout.split(/\r?\n/).map(s => s.trim()).filter(isValidGitSha)) {
        const dt = await runGit(cwd, ['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', '-C', '-z', '--root', sha], { allowFailure: true })
        if (dt.ok) {
          for (const entry of parseNameStatusRecords(dt.stdout)) paths.add(entry.path)
        }
      }
    }
    const mergeRevs = await runGit(cwd, ['rev-list', '--merges', `${intSha}..${cleanHead}`], { allowFailure: true })
    if (mergeRevs.ok) {
      for (const sha of mergeRevs.stdout.split(/\r?\n/).map(s => s.trim()).filter(isValidGitSha)) {
        const cc = await runGit(cwd, ['diff-tree', '--cc', '--no-commit-id', '--name-only', '-r', '-z', sha], { allowFailure: true })
        if (cc.ok) {
          for (const p of parseConflictFiles(cc.stdout)) paths.add(p)
        }
      }
    }
    return { paths, effectiveBase: resolution.effectiveBase }
  }

  if (!isValidGitSha(resolution.effectiveBase)) {
    return { paths, effectiveBase: null }
  }

  // Enforce write_scopes against the net range diff from effectiveBase (3-dot
  // merge-base when integrationHead is present, else baseSha) so sibling commits
  // already on integrationHead are never blamed on this task and reverted
  // out-of-scope edits pass without destructive history rewrites.
  const range = await runGit(cwd, ['diff', '--name-status', '-M', '-C', '-z', `${resolution.effectiveBase}..${cleanHead}`], { allowFailure: true })
  if (range.ok) {
    for (const entry of parseNameStatusRecords(range.stdout)) paths.add(entry.path)
  }
  return { paths, effectiveBase: resolution.effectiveBase }
}

/**
 * Host-side post-task diff verification: checks every added/modified/deleted/
 * renamed/copied path across every task commit (using 3-dot `merge-base` against
 * `integrationHead` when provided) against the task's declared `write_scopes`.
 *
 * @returns {Promise<{ enforced: boolean, ok: boolean, checkedPaths: string[], violatingPaths: string[], effectiveBase?: string | null, reason?: string }>}
 */
export async function checkTaskScopeDiff(worktreePath, baseSha, headSha, writeScopes, options = {}) {
  const scopes = normalizeWriteScopes(writeScopes)
  if (scopes.length === 0) {
    return { enforced: false, ok: true, checkedPaths: [], violatingPaths: [] }
  }
  const hasBaseOrInt = isValidGitSha(baseSha) || isValidGitSha(options?.integrationHead)
  if (!hasBaseOrInt || !isValidGitSha(headSha)) {
    return { enforced: true, ok: true, checkedPaths: [], violatingPaths: [], reason: 'invalid-sha' }
  }
  const { paths, effectiveBase } = await collectTaskDiffPaths(worktreePath, baseSha, headSha, options)
  const checkedPaths = [...paths].sort()
  const violatingPaths = checkedPaths.filter(filePath => !scopes.some(scope => scopeContainsPath(scope, filePath)))
  return { enforced: true, ok: violatingPaths.length === 0, checkedPaths, violatingPaths, effectiveBase }
}

// ---------------------------------------------------------------------------
// Integration branch + linked worktree
// ---------------------------------------------------------------------------

/**
 * Provision (or reuse) the mission integration worktree and its owned branch.
 * The worktree is created from `baseHead` (Lead HEAD at first setup) and never
 * touches the Lead checkout.
 *
 * @param {string} rootCwd Lead working directory inside the repository
 * @param {{ worktreeRoot: string, sessionId?: string, missionId: string, baseHead?: string }} options
 */
export async function ensureIntegrationWorktree(rootCwd, { worktreeRoot, sessionId = '', missionId, baseHead } = {}) {
  await checkGitVersion()
  const repo = await inspectGitRepo(rootCwd)
  if (repo.isBare) throw new Error(`Repository "${rootCwd}" là bare repo nên không thể tạo integration worktree.`)
  if (!repo.isGitRepo || !repo.topLevel || !repo.head) {
    throw new Error(`Thư mục "${rootCwd}" không phải Git repository đã có commit HEAD; chưa thể tạo integration worktree.`)
  }
  if (typeof worktreeRoot !== 'string' || !isAbsolute(worktreeRoot) || /[\x00-\x1f]/.test(worktreeRoot)) {
    throw new Error('Thư mục gốc lưu trữ worktree của Mission phải là đường dẫn tuyệt đối, không chứa ký tự điều khiển.')
  }
  try {
    const leaf = await lstat(worktreeRoot)
    if (leaf.isSymbolicLink()) throw new Error(`Thư mục gốc worktree "${worktreeRoot}" là symlink — từ chối để đảm bảo an toàn đường dẫn.`)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await mkdir(worktreeRoot, { recursive: true, mode: 0o700 })
  const rootReal = await canonicalDirectory(worktreeRoot, 'Thư mục gốc lưu trữ worktree của Mission')

  const mSlug = safeSlug(missionId, 16)
  const mHash = shortHash(`${sessionId}\0${missionId}`, 6)
  const missionDirName = `${mSlug}-${mHash}`
  const parentDir = join(rootReal, missionDirName)
  await mkdir(parentDir, { recursive: true, mode: 0o700 })
  const parentReal = await canonicalDirectory(parentDir, 'Thư mục chứa worktree Mission')
  if (!isPathInside(rootReal, parentReal, { allowEqual: false })) {
    throw new Error(`Thư mục chứa integration worktree "${parentReal}" thoát ra ngoài worktreeRoot.`)
  }
  const candidateDir = join(parentReal, 'integration')
  if (!isPathInside(rootReal, candidateDir, { allowEqual: false })) {
    throw new Error(`Đường dẫn integration worktree "${candidateDir}" nằm ngoài worktreeRoot.`)
  }

  const branch = `mission/${missionDirName}/integration`
  const startPoint = isValidGitSha(baseHead) ? baseHead.trim() : repo.head

  let exists = false
  try {
    const info = await lstat(candidateDir)
    if (info.isSymbolicLink()) throw new Error(`Integration worktree "${candidateDir}" là symlink — từ chối.`)
    if (!info.isDirectory()) throw new Error(`Integration worktree "${candidateDir}" tồn tại nhưng không phải thư mục.`)
    exists = true
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  let reused = false
  if (exists) {
    try {
      await validateWorktree(repo.topLevel, candidateDir)
      const existingBranch = await runGit(candidateDir, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true })
      const headSha = await resolveGitHead(candidateDir)
      return {
        repoRoot: repo.topLevel,
        baseHead: startPoint,
        branch: existingBranch.ok && existingBranch.stdout.trim() ? existingBranch.stdout.trim() : branch,
        worktreePath: candidateDir,
        headSha,
        reused: true,
      }
    } catch {
      // Stale directory that is not a valid worktree; fall through to recreate.
      reused = false
    }
  }

  await runGit(repo.topLevel, ['worktree', 'prune'], { allowFailure: true })
  const branchExists = await runGit(repo.topLevel, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true })

  if (!branchExists.ok) {
    await runGit(repo.topLevel, ['worktree', 'add', '-q', '-b', branch, candidateDir, startPoint])
  } else {
    await runGit(repo.topLevel, ['worktree', 'add', '-q', candidateDir, branch])
  }

  const verified = await validateWorktree(repo.topLevel, candidateDir)
  if (!isPathInside(rootReal, verified, { allowEqual: false })) {
    throw new Error(`Integration worktree vừa tạo "${verified}" thoát ra ngoài worktreeRoot.`)
  }
  const headSha = await resolveGitHead(verified)
  return {
    repoRoot: repo.topLevel,
    baseHead: startPoint,
    branch,
    worktreePath: verified,
    headSha,
    reused,
  }
}

/**
 * Safely link `<integrationWorktree>/node_modules -> <repoRoot>/node_modules`
 * ONLY when `node_modules` exists in `repoRoot`, is gitignored (never tracked),
 * and is absent from the integration worktree.
 */
export async function ensureIntegrationNodeModules(repoRoot, integrationWorktree, options = {}) {
  return ensureWorktreeNodeModules(repoRoot, integrationWorktree, {
    requireLockfileMatch: false,
    ...options,
  })
}

export { ensureWorktreeNodeModules, removeWorktreeNodeModules }

/**
 * Remove a host-created `<integrationWorktree>/node_modules` symlink/junction
 * before checking cleanliness or removing the worktree. Never touches real directories.
 */
export async function removeIntegrationNodeModules(repoRoot, integrationWorktree, options = {}) {
  return removeWorktreeNodeModules(repoRoot, integrationWorktree, options)
}

/**
 * Host-managed clean sync of a task worktree with `integrationHead` / `integrationBranch`.
 * Only runs when the task worktree has zero dirty files; auto-aborts cleanly on
 * conflict so neither the task branch nor integration branch is left dirty.
 */
export async function syncWorktreeWithIntegration({
  repoRoot,
  worktreePath,
  integrationBranch = null,
  integrationHead = null,
  mergeTimeoutMs = DEFAULT_MERGE_TIMEOUT_MS,
} = {}) {
  if (!worktreePath) {
    return { ok: false, synced: false, reason: 'missing-worktree', headSha: null }
  }
  const status = await runGit(worktreePath, ['status', '--porcelain'], { allowFailure: true })
  if (!status.ok) {
    return { ok: false, synced: false, reason: 'status-failed', headSha: null }
  }
  const currentHead = await resolveGitHead(worktreePath)
  if (status.stdout.trim()) {
    return { ok: false, synced: false, reason: 'dirty-worktree', headSha: currentHead }
  }
  if (!isValidGitSha(currentHead)) {
    return { ok: false, synced: false, reason: 'no-worktree-head', headSha: null }
  }

  let targetHead = isValidGitSha(integrationHead) ? integrationHead.trim() : null
  if (!targetHead && integrationBranch) {
    targetHead = await resolveGitRev(worktreePath, integrationBranch)
  }
  if (!isValidGitSha(targetHead)) {
    return { ok: true, synced: false, reason: 'no-integration-head', headSha: currentHead }
  }
  if (currentHead === targetHead || await isAncestor(worktreePath, targetHead, currentHead)) {
    return { ok: true, synced: false, alreadyCurrent: true, headSha: currentHead }
  }

  const fastForward = await isAncestor(worktreePath, currentHead, targetHead)
  const mergeArgs = fastForward
    ? ['merge', '--ff-only', targetHead]
    : ['merge', '--no-ff', '--no-edit', targetHead]
  const args = await withIdentityFallback(repoRoot || worktreePath, mergeArgs)
  const merged = await runGit(worktreePath, args, {
    timeout: mergeTimeoutMs,
    allowFailure: true,
  })
  if (merged.ok) {
    const headSha = await resolveGitHead(worktreePath)
    return { ok: true, synced: true, fastForward, previousHead: currentHead, headSha }
  }

  const conflicted = await runGit(worktreePath, ['diff', '--name-only', '--diff-filter=U', '-z'], { allowFailure: true })
  const conflictFiles = parseConflictFiles(conflicted.stdout)
  const abort = await runGit(worktreePath, ['merge', '--abort'], { allowFailure: true })
  if (!abort.ok) {
    await runGit(worktreePath, ['reset', '--hard', currentHead], { allowFailure: true })
  }
  const afterHead = await resolveGitHead(worktreePath) ?? currentHead
  return {
    ok: false,
    synced: false,
    reason: conflictFiles.length > 0 || /conflict/iu.test(merged.stderr || merged.stdout || '') ? 'conflict' : 'merge-failed',
    conflictFiles,
    headSha: afterHead,
    error: merged.stderr || merged.stdout || 'sync failed',
  }
}

/** Release any integration worktree lockfile (safe when none exists). */
export async function releaseIntegrationLock(integration, { worktreeRoot, runId } = {}) {
  if (!integration?.worktreePath) return false
  try {
    return await releaseWorktreeLock(integration.worktreePath, { runId, worktreeRoot })
  } catch {
    return false
  }
}

function parseConflictFiles(raw) {
  return String(raw ?? '')
    .split('\0')
    .map(item => item.trim())
    .filter(Boolean)
}

/**
 * Merge one completed Worker branch into the integration worktree.
 *
 * Fast-forwards when the integration HEAD is a direct ancestor of the task
 * HEAD; otherwise creates a real merge commit (`--no-ff`). On conflict the merge
 * is aborted before returning, so the integration worktree stays at its
 * previous HEAD and the Worker branch/worktree is untouched.
 */
export async function mergeTaskBranch({
  repoRoot,
  integrationWorktree,
  integrationHead,
  branch,
  taskHead,
}) {
  if (!integrationWorktree) throw new Error('Chưa có integration worktree để merge.')
  if (!branch) throw new Error('Task không có nhánh Git để tích hợp.')

  const status = await runGit(integrationWorktree, ['status', '--porcelain'], { allowFailure: true })
  if (!status.ok) throw new Error(`Không đọc được trạng thái integration worktree "${integrationWorktree}".`)
  if (status.stdout.trim()) {
    throw new Error(`Integration worktree "${integrationWorktree}" đang bẩn trước khi merge; hãy xử lý trạng thái này trước.`)
  }

  const currentHead = await resolveGitHead(integrationWorktree) ?? integrationHead
  if (isValidGitSha(taskHead) && await isAncestor(repoRoot, taskHead, currentHead)) {
    return { status: 'already', headSha: currentHead, files: [] }
  }

  const fastForward = isValidGitSha(currentHead) && await isAncestor(repoRoot, currentHead, taskHead)
  const mergeArgs = fastForward
    ? ['merge', '--ff-only', branch]
    : ['merge', '--no-ff', '--no-edit', branch]
  const args = await withIdentityFallback(repoRoot, mergeArgs)
  const merged = await runGit(integrationWorktree, args, {
    timeout: DEFAULT_MERGE_TIMEOUT_MS,
    allowFailure: true,
  })

  if (merged.ok) {
    const headSha = await resolveGitHead(integrationWorktree)
    const diff = await runGit(integrationWorktree, ['diff', '--name-only', '-z', `${currentHead}..${headSha}`], { allowFailure: true })
    const files = parseConflictFiles(diff.stdout)
    return { status: 'integrated', headSha, files, fastForward }
  }

  // Capture conflicted paths BEFORE abort; `git merge --abort` clears them.
  const conflicted = await runGit(integrationWorktree, ['diff', '--name-only', '--diff-filter=U', '-z'], { allowFailure: true })
  const conflictFiles = parseConflictFiles(conflicted.stdout)
  const abort = await runGit(integrationWorktree, ['merge', '--abort'], { allowFailure: true })
  if (!abort.ok && isValidGitSha(currentHead)) {
    // Belt-and-braces: keep the mission-owned integration worktree clean at the
    // exact pre-merge HEAD even if `merge --abort` could not finish.
    await runGit(integrationWorktree, ['reset', '--hard', currentHead], { allowFailure: true })
  }
  const detail = merged.stderr || merged.stdout || 'merge thất bại'
  const afterAbortHead = await resolveGitHead(integrationWorktree)

  if (conflictFiles.length > 0 || /conflict/iu.test(detail)) {
    return {
      status: 'conflict',
      headSha: afterAbortHead ?? currentHead,
      conflictFiles,
      aborted: abort.ok,
      message: detail,
    }
  }
  return {
    status: 'error',
    headSha: afterAbortHead ?? currentHead,
    conflictFiles,
    aborted: abort.ok,
    message: detail,
  }
}

/**
 * Inspect integration readiness for a set of completed worktree tasks.
 *
 * A task is ready when its HEAD is already an ancestor of the Lead HEAD
 * (backward-compatible manual merge) or of the current integration HEAD, and
 * its worktree has no uncommitted tracked/untracked files. Disposable ignored
 * build caches never block; unknown ignored files do (fail closed).
 */
export async function inspectMissionIntegration({ repoRoot, integration, entries = [] } = {}) {
  const lead = await inspectGitRepo(repoRoot)
  const leadHead = lead.isGitRepo && !lead.isBare ? lead.head : null
  let integrationHead = null
  if (integration?.worktreePath && existsSync(integration.worktreePath)) {
    integrationHead = await resolveGitHead(integration.worktreePath)
  } else if (isValidGitSha(integration?.headSha)) {
    integrationHead = integration.headSha.trim()
  }
  const blocked = []
  const tasks = {}
  for (const entry of entries) {
    if (entry?.integrationStatus === INTEGRATION_TASK_STATUS.superseded) {
      tasks[entry.taskId] = {
        taskId: entry.taskId,
        branch: entry.branch ?? null,
        headSha: entry.headSha ?? null,
        worktreePath: entry.worktreePath ?? null,
        mergedIntoLead: false,
        integrated: true,
        superseded: true,
        dirtyCount: 0,
        unknownIgnoredCount: 0,
        disposableIgnoredCount: 0,
        ok: true,
        reason: '',
      }
      continue
    }
    const worktreePath = entry?.worktreePath ?? null
    let state = null
    if (worktreePath && existsSync(worktreePath)) {
      state = await summarizeWorktreeState(worktreePath, entry?.baseHead)
    }
    let headSha = isValidGitSha(entry?.headSha) ? entry.headSha.trim() : null
    if (!headSha && entry?.branch) headSha = await resolveGitRev(repoRoot, `refs/heads/${entry.branch}`)
    const dirtyCount = state?.dirtyFiles?.length ?? 0
    const unknownIgnored = state?.unknownIgnored ?? []
    const unknownIgnoredCount = unknownIgnored.length
    const disposableIgnoredCount = state?.disposableIgnored?.length ?? 0
    const mergedIntoLead = headSha ? await isAncestor(repoRoot, headSha, leadHead) : false
    const integrated = headSha && integrationHead ? await isAncestor(repoRoot, headSha, integrationHead) : false
    const reasons = []
    if (!mergedIntoLead && !integrated) {
      reasons.push(headSha ? 'còn commit chưa được tích hợp vào integration branch hoặc HEAD của Lead' : 'không xác định được HEAD hợp lệ của worktree')
    }
    if (dirtyCount > 0) reasons.push(`còn ${dirtyCount} tệp chưa commit`)
    if (unknownIgnoredCount > 0) {
      const sample = unknownIgnored.slice(0, 10).join(', ')
      const more = unknownIgnoredCount > 10 ? ` (+${unknownIgnoredCount - 10})` : ''
      reasons.push(`còn ${unknownIgnoredCount} tệp bị .gitignore không xác định (${sample}${more})`)
    }
    const record = {
      taskId: entry.taskId,
      branch: entry.branch ?? null,
      headSha,
      worktreePath,
      mergedIntoLead,
      integrated,
      dirtyCount,
      unknownIgnoredCount,
      disposableIgnoredCount,
      ok: reasons.length === 0,
      reason: reasons.join('; '),
    }
    tasks[entry.taskId] = record
    if (!record.ok) blocked.push(record)
  }
  return {
    ok: blocked.length === 0,
    leadHead,
    integrationHead,
    worktreePath: integration?.worktreePath ?? null,
    tasks,
    blocked,
  }
}

/**
 * Remove the temporary integration worktree checkout once its commits live on
 * the owned branch. The branch ref is preserved whenever it is ahead of the
 * Lead HEAD, with an exact handoff merge command. Never force-removes.
 */
export async function retireIntegrationWorktree({ repoRoot, integration, worktreeRoot, leadHead }) {
  const worktreePath = integration?.worktreePath
  const branch = integration?.branch
  if (!worktreePath || !branch) {
    return { removed: false, branchKept: false, aheadOfLead: false, handoffCommand: null }
  }

  const branchHead = await resolveGitRev(repoRoot, `refs/heads/${branch}`)
  const aheadOfLead = branchHead ? !(await isAncestor(repoRoot, branchHead, leadHead)) : false

  await releaseIntegrationLock(integration, { worktreeRoot, runId: 'mission-retire' }).catch(ignoreError)

  let removed = false
  if (existsSync(worktreePath)) {
    await removeIntegrationNodeModules(repoRoot, worktreePath).catch(ignoreError)
    const status = await runGit(worktreePath, ['status', '--porcelain'], { allowFailure: true })
    const clean = status.ok && !status.stdout.trim()
    if (clean) {
      const res = await runGit(repoRoot, ['worktree', 'remove', worktreePath], { allowFailure: true })
      removed = res.ok
    }
  } else {
    removed = true
  }
  await runGit(repoRoot, ['worktree', 'prune'], { allowFailure: true })
  if (removed && worktreeRoot) {
    const parentDir = dirname(worktreePath)
    const rootReal = await realpath(worktreeRoot).catch(() => worktreeRoot)
    if (isPathInside(rootReal, parentDir, { allowEqual: false })) {
      await rmdir(parentDir).catch(ignoreError)
    }
  }

  return {
    removed,
    branchKept: Boolean(branchHead),
    aheadOfLead,
    branch,
    branchHead,
    handoffCommand: aheadOfLead ? `git merge ${branch}` : null,
  }
}

/**
 * Deterministic topological order of tasks (dependencies first), preserving
 * declaration order among ready tasks.
 */
export function topologicalTaskOrder(tasks) {
  const list = Array.isArray(tasks) ? tasks.filter(task => task && typeof task.id === 'string') : []
  const byId = new Map(list.map(task => [task.id, task]))
  const order = []
  const visited = new Set()
  const visiting = new Set()
  const visit = task => {
    if (!task || visited.has(task.id)) return
    if (visiting.has(task.id)) return
    visiting.add(task.id)
    for (const dep of task.blockedBy ?? []) visit(byId.get(dep))
    visiting.delete(task.id)
    visited.add(task.id)
    order.push(task)
  }
  for (const task of list) visit(task)
  return order
}
