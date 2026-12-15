// Git workspace inspection and automatic linked-worktree management for Mission Pilot.
// Read-only tasks (`mode: 'readonly'`) and Validator runs operate directly on an
// existing canonical directory without requiring a separate Git worktree.
// Write tasks (`mode: 'worktree'`) automatically get an isolated linked Git worktree.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readlink, realpath, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  execFilePlatformOptions,
  gitInstallHintFor,
  gitPlatformArgs,
  isPathInsideCrossPlatform,
  normalizePathCrossPlatform,
  resolveGitBinary,
  samePathCrossPlatform,
  stripWinExtendedPrefix,
} from './platform.js'

const run = promisify(execFile)

export const MIN_GIT_VERSION = Object.freeze({ major: 2, minor: 36, patch: 0 })

const GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const MAX_BRANCH_ATTEMPTS = 8
const MAX_LOCK_ATTEMPTS = 3
const ignoreError = () => {}

let cachedGitVersion = null

/**
 * Build a clean environment for child Git processes by stripping ALL `GIT_*`
 * variables from `sourceEnv` (preventing inherited `GIT_DIR`, `GIT_WORK_TREE`,
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_CONFIG_*`, etc. from hijacking repo
 * queries) while preserving non-Git vars like `PATH` and `HOME`.
 * @param {NodeJS.ProcessEnv} [sourceEnv=process.env]
 * @param {string} [platform=process.platform]
 */
export function buildGitEnv(sourceEnv = process.env, platform = process.platform) {
  const env = {}
  for (const [key, value] of Object.entries(sourceEnv ?? {})) {
    if (value === undefined) continue
    if (key.startsWith('GIT_') || (platform === 'win32' && /^git_/i.test(key))) continue
    env[key] = value
  }
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

/**
 * Parse a `git --version` output string into `{ major, minor, patch, raw }`.
 * Returns `null` if no semantic version can be parsed.
 * @param {string} str
 */
export function parseGitVersion(str) {
  if (typeof str !== 'string') return null
  const trimmed = str.trim()
  const match = trimmed.match(/(?:^|\b)(\d+)\.(\d+)(?:\.(\d+))?/)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = match[3] !== undefined ? Number(match[3]) : 0
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  return { major, minor, patch, raw: trimmed }
}

function isGitVersionSupported(version, min = MIN_GIT_VERSION) {
  if (!version) return false
  if (version.major !== min.major) return version.major > min.major
  if (version.minor !== min.minor) return version.minor > min.minor
  return version.patch >= min.patch
}

/**
 * Preflight check ensuring the host has Git >= 2.36 (required for
 * `git worktree list --porcelain -z` and `git rev-parse --path-format=absolute`).
 * Result is cached per process unless `{ force: true }` or a custom `versionRunner` is passed.
 * @param {{ force?: boolean, versionRunner?: () => Promise<string> | string }} [options]
 */
export async function checkGitVersion(options = {}) {
  const useCustomRunner = typeof options?.versionRunner === 'function'
  if (!useCustomRunner && !options?.force && cachedGitVersion) {
    return cachedGitVersion
  }

  let rawOutput
  try {
    if (useCustomRunner) {
      rawOutput = String(await options.versionRunner())
    } else {
      const gitBin = resolveGitBinary() ?? 'git'
      const { stdout } = await run(gitBin, ['--version'], execFilePlatformOptions({
        env: buildGitEnv(),
        timeout: 5_000,
        maxBuffer: 256 * 1024,
        encoding: 'utf8',
      }))
      rawOutput = stdout
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(
        `Không tìm thấy lệnh git trên máy chủ DSH. Cần cài đặt Git >= ${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor} để sử dụng chế độ worktree.`,
      )
    }
    const detail = typeof error?.stderr === 'string' && error.stderr.trim()
      ? ` (${error.stderr.trim().split('\n')[0]})`
      : (error?.message ? ` (${error.message})` : '')
    throw new Error(`Không kiểm tra được phiên bản Git${detail}.`)
  }

  const parsed = parseGitVersion(rawOutput)
  if (!parsed) {
    throw new Error(
      `Không đọc được phiên bản Git từ "${String(rawOutput ?? '').trim()}". Mission Pilot yêu cầu Git >= ${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor}.`,
    )
  }
  if (!isGitVersionSupported(parsed, MIN_GIT_VERSION)) {
    throw new Error(
      `Phiên bản Git hiện tại (${parsed.major}.${parsed.minor}.${parsed.patch}) quá cũ; Mission Pilot yêu cầu Git >= ${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor} (hỗ trợ worktree --porcelain -z và rev-parse --path-format=absolute). Hãy nâng cấp Git trên máy chủ DSH.`,
    )
  }

  const result = Object.freeze({ ...parsed, supported: true })
  if (!useCustomRunner) cachedGitVersion = result
  return result
}

/**
 * Normalize path separators, duplicate slashes, trailing slashes, and (on win32)
 * casing so Git porcelain paths can be compared safely against Node realpaths.
 * @param {string} inputPath
 * @param {string} [platform=process.platform]
 */
export function normalizePathForCompare(inputPath, platform = process.platform) {
  return normalizePathCrossPlatform(inputPath, platform)
}

/**
 * Compare two filesystem paths using platform-aware normalization.
 * @param {string} a
 * @param {string} b
 * @param {string} [platform=process.platform]
 */
export function sameNormalizedPath(a, b, platform = process.platform) {
  return samePathCrossPlatform(a, b, platform)
}

/**
 * Check whether `targetPath` is contained within `rootDir`.
 * Rejects `..` escapes, sibling-prefix bypasses, and cross-drive absolute paths.
 * @param {string} rootDir
 * @param {string} targetPath
 * @param {{ allowEqual?: boolean, platform?: string }} [options]
 */
export function isPathInside(rootDir, targetPath, { allowEqual = false, platform = process.platform } = {}) {
  return isPathInsideCrossPlatform(targetPath, rootDir, { allowEqual, platform })
}

function isValidGitSha(value) {
  return typeof value === 'string' && GIT_SHA_RE.test(value.trim())
}

function shortHash(input, len = 6) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, len)
}

async function gitRaw(cwd, args, timeout = 10_000, { gitBinary = undefined } = {}) {
  const gitBin = gitBinary || resolveGitBinary() || 'git'
  const pArgs = gitPlatformArgs()
  const { stdout } = await run(gitBin, [...pArgs, '-C', cwd, ...args], execFilePlatformOptions({
    env: buildGitEnv(),
    timeout,
    maxBuffer: 2 * 1024 * 1024,
    encoding: 'utf8',
  }))
  return stdout.replace(/\r?\n$/, '')
}

async function git(cwd, ...args) {
  try {
    return await gitRaw(cwd, args)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('Không tìm thấy lệnh git trên máy chủ DSH.')
    const stderr = typeof error?.stderr === 'string' && error.stderr.trim() ? ` (${error.stderr.trim().split('\n')[0]})` : ''
    const wrapped = new Error(`Không thực hiện được truy vấn Git tại "${cwd}"${stderr}.`)
    if (error?.code) wrapped.code = error.code
    wrapped.cause = error
    throw wrapped
  }
}

function parseWorktreeList(listed) {
  return String(listed ?? '')
    .split('\0\0')
    .map(record => record.split('\0').filter(Boolean))
    .filter(record => record.length > 0 && record[0]?.startsWith('worktree '))
}

async function findWorktreeRecord(records, targetCanonical) {
  for (const record of records) {
    const wtPath = record[0].slice('worktree '.length)
    if (sameNormalizedPath(wtPath, targetCanonical)) return record
  }
  for (const record of records) {
    const wtPath = record[0].slice('worktree '.length)
    try {
      const resolved = await realpath(wtPath)
      if (sameNormalizedPath(resolved, targetCanonical)) return record
    } catch {
      /* Ignore stale/prunable worktree paths that no longer exist on disk. */
    }
  }
  return undefined
}

async function isBareGitDir(dir) {
  try {
    const flag = await gitRaw(dir, ['rev-parse', '--is-bare-repository'])
    return flag.trim() === 'true'
  } catch {
    return false
  }
}

export async function canonicalDirectory(path, label = 'Thư mục') {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\x00-\x1f]/.test(path)) {
    throw new Error(`${label} phải là đường dẫn tuyệt đối, không chứa ký tự điều khiển.`)
  }
  let resolved
  try {
    resolved = await realpath(path)
  } catch (cause) {
    const err = new Error(`${label} không tồn tại hoặc không truy cập được: ${path}`)
    if (cause?.code) err.code = cause.code
    err.cause = cause
    throw err
  }
  let info
  try {
    info = await stat(resolved)
  } catch (cause) {
    const err = new Error(`${label} không truy cập được: ${resolved}`)
    if (cause?.code) err.code = cause.code
    err.cause = cause
    throw err
  }
  if (!info.isDirectory()) throw new Error(`${label} không phải là thư mục: ${resolved}`)
  return resolved
}

function safeSlug(input, maxLen = 28) {
  const clean = String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '')
  return clean || 'task'
}

// P0-6: reproducible build/dependency/cache artifacts that `.gitignore` hides.
// They may be discarded (or ignored) without risking user data.
export const DISPOSABLE_IGNORED_DIRS = Object.freeze(new Set([
  'node_modules',
  '.next',
  '.nuxt',
  '.turbo',
  '.parcel-cache',
  '.vite',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  'target',
  '.gradle',
  '.pnpm-store',
  '.npm',
  '.yarn',
  '.vitest',
  '.jest-cache',
  '.mission',
]))

export const DISPOSABLE_IGNORED_FILES = Object.freeze(new Set([
  '.DS_Store',
  'Thumbs.db',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  '.eslintcache',
  '.stylelintcache',
  '.prettiercache',
]))

export const DISPOSABLE_IGNORED_EXTENSIONS = Object.freeze(new Set([
  '.pyc',
  '.pyo',
  '.tsbuildinfo',
]))

/** True when an ignored path is a known disposable build/dependency artifact. */
export function isDisposableIgnoredPath(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath) return false
  const normalized = inputPath.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  if (!normalized) return false
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) return false
  for (const segment of segments) {
    if (DISPOSABLE_IGNORED_DIRS.has(segment)) return true
    if (DISPOSABLE_IGNORED_FILES.has(segment)) return true
  }
  const base = segments[segments.length - 1]
  const dot = base.lastIndexOf('.')
  if (dot > 0 && DISPOSABLE_IGNORED_EXTENSIONS.has(base.slice(dot).toLowerCase())) return true
  return false
}

/**
 * Split `.gitignore`d paths into disposable build/cache artifacts and unknown
 * local files that must be preserved (fail closed).
 * @param {string[]} ignoredFiles
 */
export function classifyIgnoredPaths(ignoredFiles) {
  const disposableIgnored = []
  const unknownIgnored = []
  for (const filePath of Array.isArray(ignoredFiles) ? ignoredFiles : []) {
    if (typeof filePath !== 'string' || !filePath) continue
    if (isDisposableIgnoredPath(filePath)) disposableIgnored.push(filePath)
    else unknownIgnored.push(filePath)
  }
  return { disposableIgnored, unknownIgnored }
}

// ---------------------------------------------------------------------------
// Cross-HMR per-worktree lockfiles stored OUTSIDE the worktree working tree
// under `<lockRoot>/.locks/<sha256(wtReal)>.lock` so `git status` stays clean.
// ---------------------------------------------------------------------------

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM indicates the process exists under another user.
    return error?.code === 'EPERM'
  }
}

function lockFileNameFor(wtReal) {
  const key = createHash('sha256').update(normalizePathForCompare(wtReal)).digest('hex')
  return `${key}.lock`
}

async function resolveLockFileCandidates(wtPath, worktreeRoot) {
  let wtReal
  try {
    wtReal = await realpath(wtPath)
  } catch {
    wtReal = wtPath
  }
  const fileName = lockFileNameFor(wtReal)
  const roots = []
  if (typeof worktreeRoot === 'string' && isAbsolute(worktreeRoot) && !/[\x00-\x1f]/.test(worktreeRoot)) {
    try {
      roots.push(await realpath(worktreeRoot))
    } catch {
      roots.push(worktreeRoot)
    }
  } else {
    const parent = dirname(wtReal)
    const grandParent = dirname(parent)
    if (parent && parent !== wtReal) roots.push(parent)
    if (grandParent && grandParent !== parent) roots.push(grandParent)
  }
  const seen = new Set()
  const candidates = []
  for (const root of roots) {
    const norm = normalizePathForCompare(root)
    if (seen.has(norm)) continue
    seen.add(norm)
    candidates.push(join(root, '.locks', fileName))
  }
  return { wtReal, candidates }
}

async function inspectLockFile(lockPath) {
  let raw
  try {
    raw = await readFile(lockPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'absent', data: null }
    // Unreadable lock file: fail closed.
    return { state: 'live', data: null }
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    // Corrupt or mid-write lock file: fail closed.
    return { state: 'live', data: null }
  }
  if (!data || typeof data !== 'object' || !Number.isInteger(data.pid) || data.pid <= 0) {
    return { state: 'stale', data }
  }
  if (isPidAlive(data.pid)) {
    return { state: 'live', data }
  }
  return { state: 'stale', data }
}

/**
 * Acquire a cross-HMR lockfile for a worktree outside its working tree
 * (`<worktreeRoot>/.locks/<sha256(wtReal)>.lock`). Automatically reclaims
 * stale locks owned by dead PIDs.
 * @param {string} wtPath
 * @param {{ worktreeRoot?: string, runId?: string, taskId?: string, missionId?: string, pid?: number }} [meta]
 */
export async function acquireWorktreeLock(wtPath, meta = {}) {
  const wtReal = await canonicalDirectory(wtPath, 'Thư mục worktree')
  let lockRoot
  if (meta?.worktreeRoot !== undefined) {
    if (typeof meta.worktreeRoot !== 'string' || !isAbsolute(meta.worktreeRoot) || /[\x00-\x1f]/.test(meta.worktreeRoot)) {
      throw new Error('worktreeRoot cho lockfile phải là đường dẫn tuyệt đối, không chứa ký tự điều khiển.')
    }
    await mkdir(meta.worktreeRoot, { recursive: true, mode: 0o700 })
    lockRoot = await canonicalDirectory(meta.worktreeRoot, 'Thư mục gốc worktree')
  } else {
    lockRoot = dirname(wtReal)
  }

  const lockDir = join(lockRoot, '.locks')
  await mkdir(lockDir, { recursive: true, mode: 0o700 })
  const lockPath = join(lockDir, lockFileNameFor(wtReal))

  const pid = Number.isInteger(meta?.pid) && meta.pid > 0 ? meta.pid : process.pid
  const runId = typeof meta?.runId === 'string' && meta.runId.trim()
    ? meta.runId.trim()
    : randomBytes(8).toString('hex')
  const payload = {
    pid,
    runId,
    taskId: meta?.taskId ?? null,
    missionId: meta?.missionId ?? null,
    worktreePath: wtReal,
    acquiredAt: Date.now(),
  }

  let staleCleared = false
  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt++) {
    try {
      await writeFile(lockPath, JSON.stringify(payload, null, 2), { flag: 'wx', mode: 0o600 })
      return { ...payload, lockPath, staleCleared }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const inspected = await inspectLockFile(lockPath)
      if (inspected.state === 'absent') continue
      if (inspected.state === 'stale') {
        await unlink(lockPath).catch(ignoreError)
        staleCleared = true
        continue
      }
      if (inspected.data && inspected.data.runId === runId && inspected.data.pid === pid) {
        return { ...inspected.data, lockPath, staleCleared }
      }
      const holder = inspected.data
        ? `pid=${inspected.data.pid}, runId=${inspected.data.runId}`
        : 'tiến trình khác'
      const lockErr = new Error(`Worktree "${wtReal}" đang bị khóa bởi ${holder}.`)
      lockErr.code = 'WORKTREE_LOCKED'
      lockErr.lock = inspected.data
      throw lockErr
    }
  }
  const err = new Error(`Không thể chiếm khóa worktree "${wtReal}" do xung đột ghi đồng thời.`)
  err.code = 'WORKTREE_LOCKED'
  throw err
}

/**
 * Release a worktree lockfile previously acquired via `acquireWorktreeLock`.
 * When `runId` is specified, only releases if the lock is owned by that `runId`
 * (or if the owning PID is already dead).
 * @param {string} wtPath
 * @param {string | { runId?: string, worktreeRoot?: string }} [runIdOrOptions]
 * @param {{ worktreeRoot?: string }} [options]
 * @returns {Promise<boolean>} true if a lockfile was removed
 */
export async function releaseWorktreeLock(wtPath, runIdOrOptions, options = {}) {
  let runId
  let worktreeRoot
  if (runIdOrOptions && typeof runIdOrOptions === 'object') {
    runId = runIdOrOptions.runId
    worktreeRoot = runIdOrOptions.worktreeRoot
  } else {
    runId = runIdOrOptions
    worktreeRoot = options?.worktreeRoot
  }

  const { candidates } = await resolveLockFileCandidates(wtPath, worktreeRoot)
  let released = false
  for (const lockPath of candidates) {
    const inspected = await inspectLockFile(lockPath)
    if (inspected.state === 'absent') continue
    if (inspected.state === 'stale') {
      await unlink(lockPath).catch(ignoreError)
      released = true
      continue
    }
    if (runId && inspected.data?.runId && inspected.data.runId !== runId) {
      continue
    }
    try {
      await unlink(lockPath)
      released = true
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return released
}

/**
 * Check whether a worktree currently has a live lockfile.
 * Automatically removes any stale lockfile whose owning PID is no longer alive.
 * @param {string} wtPath
 * @param {{ worktreeRoot?: string }} [options]
 * @returns {Promise<boolean>}
 */
export async function isWorktreeLocked(wtPath, options = {}) {
  const { candidates } = await resolveLockFileCandidates(wtPath, options?.worktreeRoot)
  for (const lockPath of candidates) {
    const inspected = await inspectLockFile(lockPath)
    if (inspected.state === 'absent') continue
    if (inspected.state === 'stale') {
      await unlink(lockPath).catch(ignoreError)
      continue
    }
    return true
  }
  return false
}

/**
 * Non-throwing Git inspection for diagnostics and read-only vs worktree checks.
 * Returns explicit `gitState` (`'ready' | 'unborn_head' | 'no_git' | 'bare' | 'no_git_binary'`),
 * `hasCommits`, and `gitBinary` alongside repository metadata.
 * @param {string} cwd
 * @param {{ gitBinary?: string | null }} [options]
 */
export async function inspectGitRepo(cwd, options = {}) {
  const gitBinary = Object.hasOwn(options, 'gitBinary') ? options.gitBinary : resolveGitBinary()
  if (!gitBinary) {
    return {
      isGitRepo: false,
      isBare: false,
      cwd,
      gitState: 'no_git_binary',
      hasCommits: false,
      gitBinary: null,
      error: `Không tìm thấy lệnh git trên hệ thống (cài đặt: ${gitInstallHintFor()}).`,
    }
  }
  try {
    const dir = await canonicalDirectory(cwd, 'Thư mục làm việc')
    if (await isBareGitDir(dir)) {
      return {
        isGitRepo: true,
        isBare: true,
        cwd: dir,
        topLevel: null,
        subPath: '',
        head: null,
        branch: null,
        dirty: false,
        gitState: 'bare',
        hasCommits: false,
        gitBinary,
        error: `Thư mục "${dir}" là Git bare repository (không có working tree).`,
      }
    }
    const topRaw = await gitRaw(dir, ['rev-parse', '--show-toplevel'], 10_000, { gitBinary })
    const topLevel = await canonicalDirectory(topRaw, 'Gốc Git repository')
    let head = null
    try {
      const candidateHead = await gitRaw(topLevel, ['rev-parse', '--verify', 'HEAD'], 10_000, { gitBinary })
      head = isValidGitSha(candidateHead) ? candidateHead.trim() : null
    } catch {
      head = null
    }
    let branch = null
    try {
      branch = await gitRaw(topLevel, ['symbolic-ref', '--short', '-q', 'HEAD'], 10_000, { gitBinary })
    } catch {
      branch = null
    }
    const status = await gitRaw(topLevel, ['status', '--porcelain'], 10_000, { gitBinary })
    const hasCommits = Boolean(head)
    return {
      isGitRepo: true,
      isBare: false,
      cwd: dir,
      topLevel,
      subPath: relative(topLevel, dir),
      head,
      branch,
      dirty: status.trim().length > 0,
      gitState: hasCommits ? 'ready' : 'unborn_head',
      hasCommits,
      gitBinary,
    }
  } catch (error) {
    if (error?.code === 'ENOENT' && !existsSync(gitBinary)) {
      return {
        isGitRepo: false,
        isBare: false,
        cwd,
        gitState: 'no_git_binary',
        hasCommits: false,
        gitBinary: null,
      }
    }
    return {
      isGitRepo: false,
      isBare: false,
      cwd,
      gitState: 'no_git',
      hasCommits: false,
      gitBinary,
    }
  }
}

/**
 * Safe 1-click Git Baseline Bootstrap for non-Git or unborn-HEAD workspaces.
 * - Verifies `cwd` exists and is not bare.
 * - If `no_git` and `allowInit`, runs `git init`.
 * - If still no `HEAD` (`unborn_head`), creates an EMPTY baseline commit via
 *   `git -c user.name="DSH Mission" -c user.email="mission@local" commit --allow-empty -m "chore: initial baseline before mission"`.
 * - NEVER runs `git add` — untracked and sensitive files remain completely untouched!
 */
export async function bootstrapGitBaseline(cwd, { allowInit = true } = {}) {
  const dir = await canonicalDirectory(cwd, 'Thư mục làm việc')
  const gitBinary = resolveGitBinary()
  if (!gitBinary) {
    throw new Error(
      `Không tìm thấy lệnh git trên máy chủ DSH nên không thể khởi tạo Git baseline. `
      + `Hãy cài đặt Git (>= ${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor}): ${gitInstallHintFor()}`,
    )
  }
  const initial = await inspectGitRepo(dir, { gitBinary })
  if (initial.gitState === 'bare') {
    throw new Error(`Thư mục "${dir}" là Git bare repository nên không thể khởi tạo Git baseline.`)
  }
  if (initial.gitState === 'ready') {
    return initial
  }
  if (initial.gitState === 'no_git') {
    if (!allowInit) {
      throw new Error(`Thư mục "${dir}" chưa phải Git repository và allowInit=false.`)
    }
    await gitRaw(dir, ['init'], 15_000, { gitBinary })
  }

  const afterInit = await inspectGitRepo(dir, { gitBinary })
  if (afterInit.gitState === 'unborn_head') {
    const commitTarget = afterInit.topLevel || dir
    await gitRaw(
      commitTarget,
      [
        '-c', 'user.name=DSH Mission',
        '-c', 'user.email=mission@local',
        'commit', '--allow-empty', '-m', 'chore: initial baseline before mission',
      ],
      15_000,
      { gitBinary },
    )
  }

  const verified = await inspectGitRepo(dir, { gitBinary })
  if (verified.gitState !== 'ready') {
    throw new Error(`Không thể xác minh Git baseline sau khi khởi tạo tại "${dir}" (gitState=${verified.gitState}).`)
  }
  return verified
}

/**
 * Accept a candidate only when it is the root of a linked worktree of the same
 * repository as `rootCwd` (or its enclosing repo root), on its own attached branch,
 * and not locked, prunable or checked out twice.
 * @param {string} rootCwd absolute Lead checkout root (or directory inside it)
 * @param {string} candidate absolute worker worktree root
 * @returns {Promise<string>} canonical absolute worktree root
 */
export async function validateWorktree(rootCwd, candidate) {
  for (const [value, label] of [[rootCwd, 'Thư mục của Lead'], [candidate, 'Worktree được giao']]) {
    if (typeof value !== 'string' || !isAbsolute(value) || /[\x00-\x1f]/.test(value)) {
      throw new Error(`${label} phải là đường dẫn tuyệt đối, không chứa ký tự điều khiển.`)
    }
  }
  await checkGitVersion()

  const [rootDir, child] = await Promise.all([
    canonicalDirectory(rootCwd, 'Thư mục của Lead'),
    canonicalDirectory(candidate, 'Worktree được giao'),
  ])

  const [rootBare, childBare] = await Promise.all([
    isBareGitDir(rootDir),
    isBareGitDir(child),
  ])
  if (rootBare || childBare) {
    throw new Error('Không hỗ trợ Git bare repository cho worktree; cả Lead và worktree phải là checkout có working tree hợp lệ.')
  }

  let rootTopRaw, childTopRaw
  try {
    ;[rootTopRaw, childTopRaw] = await Promise.all([
      gitRaw(rootDir, ['rev-parse', '--show-toplevel']),
      gitRaw(child, ['rev-parse', '--show-toplevel']),
    ])
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('Không tìm thấy lệnh git trên máy chủ DSH.')
    throw new Error('Lead và worktree được giao phải nằm trong một repository Git hợp lệ.')
  }

  const [root, childTop] = await Promise.all([
    canonicalDirectory(rootTopRaw, 'Gốc worktree của Lead'),
    canonicalDirectory(childTopRaw, 'Gốc worktree được giao'),
  ])

  if (sameNormalizedPath(root, child) || sameNormalizedPath(rootDir, child)) {
    throw new Error('Không giao task sửa file (worktree) trực tiếp trên chính checkout của Lead. Hãy dùng worktree cô lập.')
  }
  if (!sameNormalizedPath(childTop, child)) {
    throw new Error('Worktree được giao phải là thư mục gốc của worktree, không phải thư mục con.')
  }

  const [rootCommon, childCommon, listed] = await Promise.all([
    git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    git(child, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    git(root, 'worktree', 'list', '--porcelain', '-z'),
  ])
  const [rootCommonReal, childCommonReal] = await Promise.all([
    canonicalDirectory(rootCommon, 'Git chung của Lead'),
    canonicalDirectory(childCommon, 'Git chung của worktree'),
  ])
  if (!sameNormalizedPath(rootCommonReal, childCommonReal)) {
    throw new Error('Lead và worker phải thuộc cùng một repository Git.')
  }

  const records = parseWorktreeList(listed)
  const entry = await findWorktreeRecord(records, child)
  if (!entry) throw new Error('Worktree này không có trong danh sách worktree của repository.')
  if (records[0] === entry) throw new Error('Đây là checkout chính của repository, không phải worktree phụ.')
  if (entry.some(field => /^(locked|prunable)( |$)/.test(field))) {
    throw new Error('Worktree đang bị khóa hoặc có thể bị dọn; hãy xử lý trước khi giao việc.')
  }
  const branch = entry.find(field => field.startsWith('branch '))
  if (!branch) throw new Error('Worktree phải ở trạng thái gắn với một nhánh, không phải detached HEAD.')
  if (records.some(record => record !== entry && record.includes(branch))) {
    throw new Error('Nhánh này đang được checkout tại một worktree khác.')
  }
  return child
}

/**
 * Automatically create (or reuse on task retry) a clean linked Git worktree
 * outside the user's checkout so `git status` in the main repo stays untouched.
 * @param {string} rootCwd Lead working directory
 * @param {{ worktreeRoot: string, sessionId?: string, missionId: string, taskId: string }} options
 */
export async function ensureTaskWorktree(rootCwd, { worktreeRoot, sessionId = '', missionId, taskId, baseRef = null, reset = false } = {}) {
  await checkGitVersion()

  const repo = await inspectGitRepo(rootCwd)
  if (repo.isBare) {
    throw new Error(
      `Thư mục "${rootCwd}" là Git bare repository (không có working tree) nên không thể tạo worktree cô lập cho task "${taskId}". Hãy dùng một checkout có working tree hợp lệ.`,
    )
  }
  if (!repo.isGitRepo || !repo.topLevel) {
    throw new Error(`Thư mục "${rootCwd}" không nằm trong repository Git nên không thể tạo worktree cô lập cho task "${taskId}". Nếu đây là tác vụ chỉ đọc/đánh giá, hãy đặt mode="readonly".`)
  }
  if (!repo.head) {
    throw new Error(`Repository Git tại "${repo.topLevel}" chưa có commit khởi tạo (HEAD) nên chưa thể tách worktree.`)
  }
  // Lineage: dependent worktrees branch from the integrated mission HEAD so they
  // inherit every prerequisite commit instead of a stale Lead HEAD.
  const startPoint = isValidGitSha(baseRef) ? baseRef.trim() : repo.head
  if (typeof worktreeRoot !== 'string' || !isAbsolute(worktreeRoot) || /[\x00-\x1f]/.test(worktreeRoot)) {
    throw new Error('Thư mục gốc lưu trữ worktree của Mission phải là đường dẫn tuyệt đối, không chứa ký tự điều khiển.')
  }

  // Reject symlink at worktreeRoot leaf itself.
  try {
    const wtRootStat = await lstat(worktreeRoot)
    if (wtRootStat.isSymbolicLink()) {
      throw new Error(`Thư mục gốc worktree "${worktreeRoot}" là symlink — từ chối để đảm bảo an toàn đường dẫn.`)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  await mkdir(worktreeRoot, { recursive: true, mode: 0o700 })
  const rootReal = await canonicalDirectory(worktreeRoot, 'Thư mục gốc lưu trữ worktree của Mission')

  const mSlug = safeSlug(missionId, 16)
  const tSlug = safeSlug(taskId, 24)
  const mHash = shortHash(`${sessionId}\0${missionId}`, 6)
  const tHash = shortHash(`${sessionId}\0${missionId}\0${taskId}`, 6)
  const missionDirName = `${mSlug}-${mHash}`
  const taskDirName = `${tSlug}-${tHash}`

  const parentDir = join(rootReal, missionDirName)
  try {
    const parentStat = await lstat(parentDir)
    if (parentStat.isSymbolicLink()) {
      throw new Error(`Thư mục chứa worktree Mission "${parentDir}" là symlink — từ chối để ngăn thoát khỏi worktreeRoot.`)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  await mkdir(parentDir, { recursive: true, mode: 0o700 })
  const parentReal = await canonicalDirectory(parentDir, 'Thư mục chứa worktree Mission')
  if (!isPathInside(rootReal, parentReal, { allowEqual: false })) {
    throw new Error(`Thư mục chứa worktree Mission "${parentReal}" thoát ra ngoài worktreeRoot "${rootReal}".`)
  }

  const candidateDir = join(parentReal, taskDirName)
  if (!isPathInside(rootReal, candidateDir, { allowEqual: false }) || !isPathInside(parentReal, candidateDir, { allowEqual: false })) {
    throw new Error(`Đường dẫn worktree "${candidateDir}" nằm ngoài phạm vi worktreeRoot "${rootReal}".`)
  }

  const baseBranch = `mission/${missionDirName}/${taskDirName}`

  // Check whether candidateDir already exists; reject symlinks and narrow reuse catch to ENOENT only.
  let candidateExists = false
  try {
    const candStat = await lstat(candidateDir)
    if (candStat.isSymbolicLink()) {
      throw new Error(`Đường dẫn worktree "${candidateDir}" là symlink — từ chối để ngăn thoát khỏi worktreeRoot.`)
    }
    if (!candStat.isDirectory()) {
      throw new Error(`Đường dẫn worktree "${candidateDir}" đã tồn tại nhưng không phải thư mục.`)
    }
    candidateExists = true
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  if (candidateExists) {
    try {
      const existing = await validateWorktree(repo.topLevel, candidateDir)
      if (!isPathInside(rootReal, existing, { allowEqual: false })) {
        throw new Error(`Worktree tái sử dụng "${existing}" thoát ra ngoài worktreeRoot "${rootReal}".`)
      }
      const branch = await gitRaw(existing, ['symbolic-ref', '--short', 'HEAD'])
      const cwd = repo.subPath ? join(existing, repo.subPath) : existing
      if (repo.subPath && !existsSync(cwd)) {
        throw new Error(
          `Thư mục con "${repo.subPath}" không tồn tại trong HEAD của worktree "${existing}" (có thể là thư mục chưa được commit vào Git). Hãy commit thư mục này hoặc mở Lead tại gốc repository "${repo.topLevel}".`,
        )
      }
      if (reset) {
        await git(existing, 'reset', '--hard', startPoint)
        await git(existing, 'clean', '-fd')
        return { worktreeTop: existing, cwd, branch, baseHead: startPoint, reused: true, reset: true }
      }
      // Derive the task's real fork point so commits already integrated before a
      // retry are not re-attributed to this task's scope check.
      const reusedBase = await gitRaw(existing, ['merge-base', startPoint, 'HEAD']).catch(() => startPoint)
      return { worktreeTop: existing, cwd, branch, baseHead: isValidGitSha(reusedBase) ? reusedBase.trim() : startPoint, reused: true }
    } catch (error) {
      // Only fall through to fresh creation if the directory disappeared concurrently (ENOENT).
      // Rethrow locked, detached HEAD, timeout, ENOBUFS, symlink, or subPath errors immediately.
      if (error?.code !== 'ENOENT') throw error
    }
  }

  // Prune any stale git worktree metadata before creating.
  await gitRaw(repo.topLevel, ['worktree', 'prune']).catch(ignoreError)

  let branch = baseBranch
  let created = false
  let lastError = null
  for (let attempt = 0; attempt < MAX_BRANCH_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      branch = `${baseBranch}-${randomBytes(3).toString('hex')}`
    }
    let branchExists = false
    try {
      await gitRaw(repo.topLevel, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      branchExists = true
    } catch {
      branchExists = false
    }
    if (branchExists) continue

    try {
      await git(repo.topLevel, 'worktree', 'add', '-q', '-b', branch, candidateDir, startPoint)
      created = true
      break
    } catch (error) {
      lastError = error
      const detail = `${error?.message ?? ''} ${error?.cause?.stderr ?? ''}`
      if (/already exists/i.test(detail) && /branch/i.test(detail)) {
        continue
      }
      throw error
    }
  }

  if (!created) {
    throw lastError ?? new Error(`Không thể tạo nhánh Git duy nhất từ "${baseBranch}" sau ${MAX_BRANCH_ATTEMPTS} lần thử.`)
  }

  const verifiedTop = await validateWorktree(repo.topLevel, candidateDir)
  if (!isPathInside(rootReal, verifiedTop, { allowEqual: false })) {
    throw new Error(`Worktree vừa tạo "${verifiedTop}" thoát ra ngoài worktreeRoot "${rootReal}".`)
  }

  const cwd = repo.subPath ? join(verifiedTop, repo.subPath) : verifiedTop
  if (repo.subPath && !existsSync(cwd)) {
    // Best-effort cleanup of the freshly created worktree and branch so we don't leak orphans.
    await gitRaw(repo.topLevel, ['worktree', 'remove', verifiedTop]).catch(ignoreError)
    if (branch.startsWith('mission/')) {
      await gitRaw(repo.topLevel, ['branch', '-d', branch]).catch(ignoreError)
    }
    throw new Error(
      `Thư mục con "${repo.subPath}" không tồn tại trong HEAD của worktree "${verifiedTop}" (có thể là thư mục chưa được commit vào Git). Hãy commit thư mục này hoặc mở Lead tại gốc repository "${repo.topLevel}".`,
    )
  }

  return { worktreeTop: verifiedTop, cwd, branch, baseHead: startPoint, reused: false }
}

/**
 * Inspect commits, uncommitted edits, and `.gitignore`d files inside a task's worktree.
 * Note: Intentionally does NOT check `git stash list` because `refs/stash` is repo-global.
 */
export async function summarizeWorktreeState(worktreeTop, baseHead) {
  try {
    let head = null
    try {
      const headRaw = await gitRaw(worktreeTop, ['rev-parse', '--verify', 'HEAD'])
      head = isValidGitSha(headRaw) ? headRaw.trim() : null
    } catch {
      head = null
    }
    const branch = await gitRaw(worktreeTop, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => null)
    const statusRaw = await gitRaw(worktreeTop, ['status', '--porcelain=v1', '-z', '--ignored=matching'])
    const dirtyFiles = []
    const ignoredFiles = []
    const tokens = statusRaw.split('\0')
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (!token) continue
      const code = token.slice(0, 2)
      const entryPath = token.slice(3)
      if (code === '!!') {
        if (entryPath) ignoredFiles.push(entryPath)
        continue
      }
      const trimmed = token.trim()
      if (trimmed) dirtyFiles.push(trimmed)
      // Rename/copy records carry the original path as the next NUL token.
      if (/^[RC]/u.test(code)) i++
    }
    const { disposableIgnored, unknownIgnored } = classifyIgnoredPaths(ignoredFiles)
    let commits = []
    if (baseHead && head && baseHead !== head) {
      const logRaw = await gitRaw(worktreeTop, ['log', '--oneline', `${baseHead}..HEAD`]).catch(() => '')
      commits = logRaw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    }
    return {
      branch,
      head,
      baseHead: baseHead ?? null,
      commits,
      dirtyFiles,
      ignoredFiles,
      disposableIgnored,
      unknownIgnored,
    }
  } catch {
    return null
  }
}

const WORKTREE_NODE_MODULES_LOCKFILES = Object.freeze([
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'package.json',
])

async function hashOptionalFile(filePath) {
  try {
    const data = await readFile(filePath)
    return createHash('sha256').update(data).digest('hex')
  } catch {
    return null
  }
}

async function worktreeLockfilesMatch(repoRoot, worktreePath) {
  for (const filename of WORKTREE_NODE_MODULES_LOCKFILES) {
    const [repoHash, wtHash] = await Promise.all([
      hashOptionalFile(join(repoRoot, filename)),
      hashOptionalFile(join(worktreePath, filename)),
    ])
    if (repoHash !== wtHash) {
      return { ok: false, mismatchFile: filename }
    }
  }
  return { ok: true, mismatchFile: null }
}

/**
 * Safely link `<worktreePath>/node_modules -> <repoRoot>/node_modules`
 * ONLY when `node_modules` exists in `repoRoot`, is gitignored (never tracked),
 * is absent from `worktreePath`, and (by default) package/lockfile hashes match
 * `repoRoot` so isolated tasks with modified dependencies never mutate or misuse
 * the Lead checkout dependencies.
 */
export async function ensureWorktreeNodeModules(repoRoot, worktreePath, options = {}) {
  const {
    platform = process.platform,
    symlinkFn = symlink,
    requireLockfileMatch = true,
  } = options ?? {}
  if (!repoRoot || !worktreePath) return { linked: false, reason: 'missing-path' }
  const source = join(repoRoot, 'node_modules')
  const target = join(worktreePath, 'node_modules')
  if (!existsSync(source)) return { linked: false, reason: 'no-source' }
  try {
    await lstat(target)
    return { linked: false, reason: 'already-present' }
  } catch (error) {
    if (error?.code !== 'ENOENT') return { linked: false, reason: 'stat-error' }
  }
  try {
    await gitRaw(repoRoot, ['check-ignore', '-q', 'node_modules'])
  } catch {
    return { linked: false, reason: 'not-gitignored' }
  }
  if (requireLockfileMatch) {
    const lockCheck = await worktreeLockfilesMatch(repoRoot, worktreePath)
    if (!lockCheck.ok) {
      return { linked: false, reason: 'lockfile-mismatch', mismatchFile: lockCheck.mismatchFile }
    }
  }
  try {
    const realSource = await realpath(source)
    // Use unprivileged `'junction'` on Windows so non-Admin users without Developer Mode succeed.
    const linkType = platform === 'win32' ? 'junction' : 'dir'
    await symlinkFn(realSource, target, linkType)
    await ensureSymlinkedNodeModulesGitExcluded(worktreePath).catch(ignoreError)
    return { linked: true, target, source: realSource, type: linkType }
  } catch {
    return { linked: false, reason: 'symlink-failed' }
  }
}

async function ensureSymlinkedNodeModulesGitExcluded(worktreePath) {
  // Repos whose `.gitignore` writes `node_modules/` (trailing slash) ignore real
  // directories in `repoRoot` (`git check-ignore` passes) while leaving a symlink
  // `node_modules` (`S_IFLNK`) untracked (`?? node_modules`) in worktrees. Record
  // `/node_modules` in the shared private `.git/info/exclude` when needed so
  // `git status`, `git add .`, and cleanliness checks stay untouched.
  const wtStatus = await gitRaw(worktreePath, ['status', '--porcelain=v1', '--untracked-files=all', '--', 'node_modules']).catch(() => '')
  if (!wtStatus.split(/\r?\n/).some(line => line.trim() === '?? node_modules')) return
  const commonDir = await gitRaw(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => '')
  const trimmedDir = commonDir.trim()
  if (!trimmedDir) return
  const infoDir = join(trimmedDir, 'info')
  const excludeFile = join(infoDir, 'exclude')
  await mkdir(infoDir, { recursive: true })
  const current = await readFile(excludeFile, 'utf8').catch(() => '')
  const lines = current.split(/\r?\n/).map(line => line.trim())
  if (lines.includes('/node_modules') || lines.includes('node_modules')) return
  const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : ''
  await writeFile(excludeFile, `${current}${prefix}/node_modules\n`, 'utf8')
}

/**
 * Remove a host-created `<worktreePath>/node_modules` symlink/junction safely
 * without modifying real `node_modules` directories or `<repoRoot>/node_modules`.
 */
export async function removeWorktreeNodeModules(repoRoot, worktreePath, options = {}) {
  const { platform = process.platform } = options ?? {}
  if (!worktreePath) return false
  const target = join(worktreePath, 'node_modules')
  try {
    const info = await lstat(target)
    if (!info.isSymbolicLink()) return false
    if (repoRoot) {
      const rawLinkDest = await readlink(target)
      const cleanDest = stripWinExtendedPrefix(rawLinkDest)
      const rawExpected = join(repoRoot, 'node_modules')
      const expected = await realpath(rawExpected).catch(() => rawExpected)
      const matches = samePathCrossPlatform(cleanDest, expected, platform)
        || samePathCrossPlatform(cleanDest, rawExpected, platform)
      if (!matches) return false
    }
    try {
      await unlink(target)
    } catch (unlinkErr) {
      if (platform === 'win32' && (unlinkErr?.code === 'EPERM' || unlinkErr?.code === 'EISDIR')) {
        await rmdir(target)
      } else {
        throw unlinkErr
      }
    }
    return true
  } catch {
    return false
  }
}

/**
 * Inspect a timed-out task worktree to determine whether it has clean committed
 * work ahead of `baseHead` (or `merge-base(integrationHead, HEAD)` when present)
 * that can be salvaged without re-running from scratch.
 * @param {string} worktreePath
 * @param {string | null} baseHead
 * @param {{ integrationHead?: string | null }} [options]
 */
export async function evaluateSalvageableWorktree(worktreePath, baseHead, options = {}) {
  if (typeof worktreePath !== 'string' || !worktreePath) return null
  const state = await summarizeWorktreeState(worktreePath, baseHead)
  if (!state) return null

  let effectiveBase = isValidGitSha(baseHead) ? baseHead.trim() : null
  const intHead = isValidGitSha(options?.integrationHead) ? options.integrationHead.trim() : null
  if (intHead && isValidGitSha(state.head)) {
    const mb = await gitRaw(worktreePath, ['merge-base', intHead, state.head]).catch(() => null)
    if (isValidGitSha(mb)) effectiveBase = mb.trim()
  }

  let commits = state.commits ?? []
  if (effectiveBase && isValidGitSha(state.head)) {
    if (effectiveBase === state.head) {
      commits = []
    } else if (effectiveBase !== baseHead) {
      const logRaw = await gitRaw(worktreePath, ['log', '--oneline', `${effectiveBase}..${state.head}`]).catch(() => '')
      commits = logRaw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    }
  }

  const hasCommits = commits.length > 0
  let changedFiles = []
  if (hasCommits && effectiveBase && isValidGitSha(state.head)) {
    const diffRaw = await gitRaw(worktreePath, ['diff', '--name-only', '-z', `${effectiveBase}..${state.head}`]).catch(() => '')
    changedFiles = [...new Set(String(diffRaw).split('\0').filter(Boolean))].sort()
  }

  const dirtyCount = state.dirtyFiles?.length ?? 0
  const clean = dirtyCount === 0 && isValidGitSha(state.head)
  return {
    salvageable: Boolean(hasCommits && clean),
    hasCommits,
    baseHead: effectiveBase,
    headSha: state.head,
    branch: state.branch,
    commits,
    changedFiles,
    clean,
    dirtyCount,
  }
}

async function isHeadMergedIntoLead(repoTopLevel, stateHead, leadHead) {
  if (!isValidGitSha(stateHead) || !isValidGitSha(leadHead)) return false
  if (stateHead === leadHead) return true
  try {
    await gitRaw(repoTopLevel, ['merge-base', '--is-ancestor', stateHead, leadHead])
    return true
  } catch {
    return false
  }
}

/**
 * Pre-validation check: detect any task worktrees with commits not yet merged into
 * `rootCwd`'s `HEAD`, uncommitted dirty files, or `.gitignore`d files.
 * @param {string} rootCwd
 * @param {Record<string, { worktreeTop?: string, cwd?: string, branch?: string, baseHead?: string }>} [worktrees]
 * @returns {Promise<{ ok: boolean, unmerged: Array<{ taskId: string, branch: string | null, headSha: string | null, worktreePath: string, reason: string, dirtyCount: number, ignoredCount: number }> }>}
 */
export async function inspectUnmergedWorktrees(rootCwd, worktrees = {}) {
  const unmerged = []
  const entries = Object.entries(worktrees ?? {})
  if (entries.length === 0) return { ok: true, unmerged }

  const repo = await inspectGitRepo(rootCwd)
  if (!repo.isGitRepo || repo.isBare || !repo.topLevel || !isValidGitSha(repo.head)) {
    const reason = repo.isBare
      ? 'repository là bare repo (không có working tree)'
      : 'không xác định được Git repository hoặc HEAD hợp lệ của Lead'
    for (const [taskId, info] of entries) {
      const wtPath = info?.worktreeTop || info?.cwd
      if (!wtPath) continue
      unmerged.push({
        taskId,
        branch: info?.branch ?? null,
        headSha: null,
        worktreePath: wtPath,
        reason,
        dirtyCount: 0,
        ignoredCount: 0,
      })
    }
    return { ok: unmerged.length === 0, unmerged }
  }

  for (const [taskId, info] of entries) {
    const wtPath = info?.worktreeTop || info?.cwd
    if (!wtPath) continue

    try {
      await stat(wtPath)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // Worktree directory is absent; still check if its branch carries unmerged commits.
        if (typeof info?.branch === 'string' && info.branch) {
          try {
            const branchHead = (await gitRaw(repo.topLevel, ['rev-parse', '--verify', `refs/heads/${info.branch}`])).trim()
            const merged = await isHeadMergedIntoLead(repo.topLevel, branchHead, repo.head)
            if (!merged) {
              unmerged.push({
                taskId,
                branch: info.branch,
                headSha: isValidGitSha(branchHead) ? branchHead : null,
                worktreePath: wtPath,
                reason: 'nhánh task còn commit chưa gộp vào HEAD của Lead (thư mục worktree đã không còn)',
                dirtyCount: 0,
                ignoredCount: 0,
              })
            }
          } catch {
            /* Branch already deleted; nothing unmerged. */
          }
        }
        continue
      }
      unmerged.push({
        taskId,
        branch: info?.branch ?? null,
        headSha: null,
        worktreePath: wtPath,
        reason: `không truy cập được thư mục worktree (${error?.code || error?.message || 'lỗi hệ thống tệp'})`,
        dirtyCount: 0,
        ignoredCount: 0,
      })
      continue
    }

    const state = await summarizeWorktreeState(wtPath, info?.baseHead)
    if (!state) {
      unmerged.push({
        taskId,
        branch: info?.branch ?? null,
        headSha: null,
        worktreePath: wtPath,
        reason: 'không đọc được trạng thái Git của worktree',
        dirtyCount: 0,
        ignoredCount: 0,
      })
      continue
    }

    const merged = await isHeadMergedIntoLead(repo.topLevel, state.head, repo.head)
    const reasons = []
    if (!merged) {
      reasons.push(isValidGitSha(state.head)
        ? 'còn commit trên nhánh task chưa gộp vào HEAD của Lead'
        : 'không xác định được HEAD hợp lệ của worktree')
    }
    if (state.dirtyFiles.length > 0) {
      reasons.push(`còn ${state.dirtyFiles.length} tệp chưa commit`)
    }
    const unknownIgnored = state.unknownIgnored ?? state.ignoredFiles ?? []
    if (unknownIgnored.length > 0) {
      const sample = unknownIgnored.slice(0, 10).join(', ')
      const more = unknownIgnored.length > 10 ? ` (+${unknownIgnored.length - 10})` : ''
      reasons.push(`còn ${unknownIgnored.length} tệp bị .gitignore không xác định (${sample}${more}; cần giữ lại)`)
    }

    if (reasons.length > 0) {
      unmerged.push({
        taskId,
        branch: state.branch ?? info?.branch ?? null,
        headSha: state.head ?? null,
        worktreePath: wtPath,
        reason: reasons.join('; '),
        dirtyCount: state.dirtyFiles.length,
        ignoredCount: unknownIgnored.length,
        disposableIgnoredCount: state.disposableIgnored?.length ?? 0,
        unknownIgnoredCount: unknownIgnored.length,
      })
    }
  }

  return { ok: unmerged.length === 0, unmerged }
}

async function buildNormalizedPathSet(paths) {
  const set = new Set()
  if (!paths) return set
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw) continue
    set.add(normalizePathForCompare(raw))
    try {
      set.add(normalizePathForCompare(await realpath(raw)))
    } catch {
      /* Keep raw normalized path when target does not exist. */
    }
  }
  return set
}

/**
 * Safely remove temporary Mission worktrees that are strictly inside `worktreeRoot`,
 * registered in `git worktree list --porcelain -z`, unlocked, unprotected, have NO
 * uncommitted files, NO unknown `.gitignore`d files (disposable build caches are
 * allowed), and NO unmerged commits relative to `mergedInto` (defaults to the Lead
 * repository `HEAD`). Fail-closed on every error so zero data is ever lost.
 *
 * @param {string} rootCwd
 * @param {Record<string, { worktreeTop?: string, cwd?: string, branch?: string, baseHead?: string }>} [worktrees]
 * @param {{ worktreeRoot?: string, protectedPaths?: Iterable<string>, mergedInto?: string } | string} [options]
 */
export async function cleanupMissionWorktrees(rootCwd, worktrees = {}, options = {}) {
  const removed = []
  const kept = []
  const entries = Object.entries(worktrees ?? {})
  if (entries.length === 0) return { removed, kept }

  const opts = typeof options === 'string' ? { worktreeRoot: options } : (options ?? {})
  const worktreeRoot = opts.worktreeRoot

  const keepAll = reason => {
    for (const [taskId, info] of entries) {
      const wtPath = info?.worktreeTop || info?.cwd
      if (!wtPath) continue
      kept.push({ taskId, cwd: wtPath, branch: info?.branch ?? null, reason })
    }
    return { removed, kept }
  }

  const repo = await inspectGitRepo(rootCwd)
  if (!repo.isGitRepo || repo.isBare || !repo.topLevel) {
    return keepAll(repo.isBare
      ? 'repository là bare repo (không có working tree)'
      : 'không đọc được Git repository của Lead')
  }

  if (typeof worktreeRoot !== 'string' || !worktreeRoot.trim() || !isAbsolute(worktreeRoot) || /[\x00-\x1f]/.test(worktreeRoot)) {
    return keepAll('thiếu hoặc không hợp lệ worktreeRoot nên từ chối xóa worktree')
  }

  let rootReal = null
  try {
    rootReal = await canonicalDirectory(worktreeRoot, 'Thư mục gốc worktree')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return keepAll(`không xác thực được worktreeRoot (${error?.code || error?.message || 'lỗi hệ thống tệp'})`)
    }
  }

  let listedRecords
  try {
    const listed = await git(repo.topLevel, 'worktree', 'list', '--porcelain', '-z')
    listedRecords = parseWorktreeList(listed)
  } catch {
    return keepAll('không đọc được danh sách git worktree')
  }

  const protectedSet = await buildNormalizedPathSet(opts.protectedPaths)

  for (const [taskId, info] of entries) {
    const wtPath = info?.worktreeTop || info?.cwd
    if (!wtPath) continue

    // Check existence and reject symlinks before calling stat/realpath.
    let linkInfo
    try {
      linkInfo = await lstat(wtPath)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (typeof info?.branch === 'string' && info.branch.startsWith('mission/')) {
          await gitRaw(repo.topLevel, ['branch', '-d', info.branch]).catch(ignoreError)
        }
        removed.push(wtPath)
        continue
      }
      kept.push({
        taskId,
        cwd: wtPath,
        branch: info?.branch ?? null,
        reason: `không kiểm tra được thư mục worktree (${error?.code || error?.message || 'lỗi hệ thống tệp'})`,
      })
      continue
    }

    if (linkInfo.isSymbolicLink()) {
      kept.push({ taskId, cwd: wtPath, branch: info?.branch ?? null, reason: 'đường dẫn worktree là symlink nên từ chối xóa' })
      continue
    }

    let wtReal
    try {
      await stat(wtPath)
      wtReal = await realpath(wtPath)
    } catch (error) {
      kept.push({
        taskId,
        cwd: wtPath,
        branch: info?.branch ?? null,
        reason: `không xác định được đường dẫn thực của worktree (${error?.code || error?.message || 'lỗi hệ thống tệp'})`,
      })
      continue
    }

    if (!rootReal || !isPathInside(rootReal, wtReal, { allowEqual: false })) {
      kept.push({
        taskId,
        cwd: wtPath,
        branch: info?.branch ?? null,
        reason: 'worktree nằm ngoài worktreeRoot nên từ chối xóa',
      })
      continue
    }

    const record = await findWorktreeRecord(listedRecords, wtReal)
    if (!record) {
      kept.push({
        taskId,
        cwd: wtPath,
        branch: info?.branch ?? null,
        reason: 'worktree không có trong danh sách git worktree list nên từ chối xóa',
      })
      continue
    }
    if (record === listedRecords[0]) {
      kept.push({
        taskId,
        cwd: wtPath,
        branch: info?.branch ?? null,
        reason: 'đây là checkout chính của repository nên từ chối xóa',
      })
      continue
    }

    if (protectedSet.has(normalizePathForCompare(wtPath)) || protectedSet.has(normalizePathForCompare(wtReal))) {
      kept.push({
        taskId,
        cwd: wtPath,
        branch: info?.branch ?? null,
        reason: 'worktree đang được bảo vệ (protectedPaths)',
      })
      continue
    }

    const gitLocked = record.some(field => /^locked( |$)/.test(field))
    const fileLocked = (await isWorktreeLocked(wtReal, { worktreeRoot: rootReal }))
      || (await isWorktreeLocked(wtReal))
    if (gitLocked || fileLocked) {
      kept.push({
        taskId,
        cwd: wtPath,
        branch: info?.branch ?? null,
        reason: gitLocked
          ? 'worktree đang bị khóa bởi git worktree lock'
          : 'worktree đang có phiên/tiến trình hoạt động giữ khóa (lockfile)',
      })
      continue
    }

    const state = await summarizeWorktreeState(wtReal, info?.baseHead)
    if (!state) {
      kept.push({ taskId, cwd: wtPath, branch: info?.branch ?? null, reason: 'không đọc được trạng thái Git' })
      continue
    }
    if (state.dirtyFiles.length > 0) {
      kept.push({ taskId, cwd: wtPath, branch: state.branch, reason: `còn ${state.dirtyFiles.length} tệp chưa commit` })
      continue
    }
    const unknownIgnored = state.unknownIgnored ?? state.ignoredFiles ?? []
    if (unknownIgnored.length > 0) {
      const sample = unknownIgnored.slice(0, 10).join(', ')
      const more = unknownIgnored.length > 10 ? ` (+${unknownIgnored.length - 10})` : ''
      kept.push({
        taskId,
        cwd: wtPath,
        branch: state.branch,
        reason: `còn ${unknownIgnored.length} tệp bị .gitignore không xác định (${sample}${more}; giữ lại để tránh mất dữ liệu cục bộ)`,
      })
      continue
    }

    // Fail-closed: default false; only true when both SHAs are valid and merged
    // into the integration HEAD (or Lead HEAD when no integration exists).
    const targetHead = isValidGitSha(opts.mergedInto) ? opts.mergedInto.trim() : repo.head
    const mergedIntoLead = await isHeadMergedIntoLead(repo.topLevel, state.head, targetHead)
    if (!mergedIntoLead) {
      const reason = (!isValidGitSha(state.head) || !isValidGitSha(targetHead))
        ? 'không xác định được HEAD hợp lệ để xác minh đã gộp vào nhánh chính'
        : 'còn commit trên nhánh task chưa gộp vào nhánh chính'
      kept.push({ taskId, cwd: wtPath, branch: state.branch, reason })
      continue
    }

    try {
      await removeWorktreeNodeModules(repo.topLevel, wtReal).catch(ignoreError)
      await gitRaw(repo.topLevel, ['worktree', 'remove', wtReal])
      if (state.branch && state.branch.startsWith('mission/')) {
        await gitRaw(repo.topLevel, ['branch', '-d', state.branch]).catch(ignoreError)
      }
      removed.push(wtPath)
      const parentDir = dirname(wtReal)
      if (rootReal && isPathInside(rootReal, parentDir, { allowEqual: false })) {
        await rmdir(parentDir).catch(ignoreError)
      }
    } catch {
      kept.push({ taskId, cwd: wtPath, branch: state.branch, reason: 'git worktree remove từ chối xóa' })
    }
  }

  await gitRaw(repo.topLevel, ['worktree', 'prune']).catch(ignoreError)
  return { removed, kept }
}
