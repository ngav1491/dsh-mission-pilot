// Cross-platform core utilities, Environment Doctor diagnostics, and pure-Node
// zero-shell filesystem inspection helper (`executeFsInspect`) for Mission Pilot.
//
// Leaf module invariant (FEATURE-REGISTRY Rule R11): depends ONLY on Node.js
// built-ins so `guard.js`, `capabilities.js`, `worktree.js`, `integration.js`,
// `artifacts.js`, `state.js`, `repo-mirror.js`, `workspace-config.js`, and
// `scripts/doctor.mjs` can all import it without circular dependencies.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpath as realpathCb,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { lstat, open, readdir, readFile, realpath as realpathPromise } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const realpathNativeAsync = typeof realpathCb?.native === 'function'
  ? promisify(realpathCb.native)
  : realpathPromise
const localRequire = createRequire(import.meta.url)
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

export const MIN_GIT_VERSION = Object.freeze({ major: 2, minor: 36, patch: 0 })
export const DOCTOR_CACHE_TTL_MS = 60_000
export const MAX_FS_INSPECT_BYTES = 32 * 1024
export const DEFAULT_FS_READ_LIMIT = 200
export const MAX_FS_READ_LIMIT = 1_000
export const DEFAULT_FS_MAX_RESULTS = 100
export const MAX_FS_MAX_RESULTS = 500
export const DSH_SPILL_ROOT_NAME_RE = /^dsh-spill-[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/
export const DSH_SPILL_SESSION_DIR_RE = /^session-[0-9a-f]{12}$/
export const DSH_SPILL_FILENAME_RE = /^[0-9a-f]{12}-[A-Za-z0-9._~-]+$/

const WIN_SHORT_SEGMENT_RE = /^[^\\/]*~\d+(?:\.[^\\/]*)?$/
const RAW_TRAVERSAL_SEG_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/
const DSH_SPILL_SENSITIVE_NAME_RE = /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.gnupg|\.kube|.*credentials.*|.*secrets?.*|id_rsa.*|id_ed25519.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks)$/iu

const SKIP_DIRS = new Set(['.git', 'node_modules'])
const RETRYABLE_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const WIN_IGNORABLE_CHMOD_CODES = new Set(['EPERM', 'ENOSYS', 'EINVAL'])
const GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const CORE_READ_ALIASES = new Set([
  'read', 'read_file', 'view_file',
  'glob', 'find_by_name', 'search_files', 'list_dir',
  'grep', 'grep_search',
])

const doctorCache = new Map()

// ---------------------------------------------------------------------------
// Cross-platform path helpers (parameterized by `platform` for Linux testing)
// ---------------------------------------------------------------------------

/**
 * Strip Windows extended-length path prefixes (`\\?\UNC\...` -> `\\...`,
 * `\\?\C:\...` -> `C:\...`, plus forward-slash equivalents `//?/UNC/` & `//?/`).
 */
export function stripWinExtendedPrefix(p) {
  if (typeof p !== 'string' || !p) return ''
  if (/^\\\\\?\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`
  if (/^\/\/\?\/UNC\//i.test(p)) return `//${p.slice(8)}`
  if (p.startsWith('\\\\?\\')) return p.slice(4)
  if (p.startsWith('//?/')) return p.slice(4)
  return p
}

/** True if `p` is an absolute path for the given `platform` (`win32` vs POSIX). */
export function isAbsoluteCrossPlatform(p, platform = process.platform) {
  if (typeof p !== 'string' || !p) return false
  const clean = stripWinExtendedPrefix(p)
  if (platform === 'win32') {
    return /^[a-zA-Z]:[\\/]/.test(clean) || /^\\\\[^\\]/.test(clean) || /^\/\/[^/]/.test(clean) || clean.startsWith('/') || clean.startsWith('\\')
  }
  return posix.isAbsolute(clean)
}

/**
 * Normalize a filesystem path for cross-platform comparison:
 * - strips `\\?\` / `\\?\UNC\` extended prefixes
 * - normalizes `\` -> `/` and resolves lexical `.` / `..` segments
 * - collapses duplicate slashes while preserving UNC `//server/share`
 * - strips trailing `/` (except `/` or `C:/`)
 * - lowercases on `win32`
 */
export function normalizePathCrossPlatform(p, platform = process.platform) {
  if (typeof p !== 'string' || !p) return ''
  const stripped = stripWinExtendedPrefix(p)
  if (!stripped) return ''

  let normalized
  if (platform === 'win32') {
    const isUnc = /^\\\\[^\\]/.test(stripped) || /^\/\/[^/]/.test(stripped)
    // Convert forward slashes so `win32.normalize` resolves `.` and `..` consistently.
    const winInput = stripped.replaceAll('/', '\\')
    const winNorm = win32.normalize(winInput)
    normalized = winNorm.replaceAll('\\', '/')
    if (isUnc) {
      normalized = `//${normalized.replace(/^\/+/, '').replace(/\/+/g, '/')}`
    } else if (normalized.startsWith('//')) {
      normalized = `//${normalized.slice(2).replace(/\/+/g, '/')}`
    } else {
      normalized = normalized.replace(/\/+/g, '/')
    }
  } else {
    const slashNorm = stripped.replaceAll('\\', '/')
    if (slashNorm.startsWith('//') && !slashNorm.startsWith('///')) {
      const rest = slashNorm.slice(2).replace(/\/+/g, '/')
      const normRest = posix.normalize(rest)
      normalized = `//${normRest.replace(/^\/+/, '')}`
    } else {
      normalized = posix.normalize(slashNorm).replace(/\/+/g, '/')
    }
  }

  if (normalized.length > 1 && normalized.endsWith('/') && !/^[a-zA-Z]:\/$/.test(normalized) && normalized !== '//') {
    normalized = normalized.slice(0, -1)
  }
  if (platform === 'win32') {
    normalized = normalized.toLowerCase()
  }
  return normalized
}

/** True when `a` and `b` denote the same path under `platform` normalization. */
export function samePathCrossPlatform(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  if (a.includes('\0') || b.includes('\0')) return false
  return normalizePathCrossPlatform(a, platform) === normalizePathCrossPlatform(b, platform)
}

/**
 * True when `child` is inside `parent` (or equal when `allowEqual: true`).
 * Case-insensitive on `win32`; handles `C:\` vs `c:\`, mixed `/` and `\`,
 * `\\?\`, UNC shares, cross-drive `C:` vs `D:`, and rejects `..` / sibling-prefix bypasses.
 */
export function isPathInsideCrossPlatform(child, parent, { allowEqual = true, platform = process.platform } = {}) {
  if (typeof child !== 'string' || typeof parent !== 'string' || !child || !parent) return false
  if (child.includes('\0') || parent.includes('\0')) return false

  const cleanChild = stripWinExtendedPrefix(child)
  const cleanParent = stripWinExtendedPrefix(parent)
  const childAbs = isAbsoluteCrossPlatform(cleanChild, platform)
  const parentAbs = isAbsoluteCrossPlatform(cleanParent, platform)

  let cInput = cleanChild
  let pInput = cleanParent
  if (platform === process.platform && (!childAbs || !parentAbs)) {
    cInput = resolve(cleanChild)
    pInput = resolve(cleanParent)
  } else if (childAbs !== parentAbs) {
    return false
  }

  const nc = normalizePathCrossPlatform(cInput, platform)
  const np = normalizePathCrossPlatform(pInput, platform)
  if (!nc || !np) return false

  // Reject cross-drive comparisons on Windows (`c:/...` vs `d:/...`) and UNC vs non-UNC.
  const cUnc = nc.startsWith('//')
  const pUnc = np.startsWith('//')
  if (cUnc !== pUnc) return false
  if (cUnc && pUnc) {
    const cRoot = nc.slice(2).split('/').slice(0, 2).join('/')
    const pRoot = np.slice(2).split('/').slice(0, 2).join('/')
    if (cRoot !== pRoot) return false
  }

  if (nc === np) return Boolean(allowEqual)
  if (np === '.') {
    return nc !== '..' && !nc.startsWith('../')
  }
  if (np.endsWith('/')) {
    return nc.startsWith(np)
  }
  return nc.startsWith(`${np}/`)
}

/** True when any path component looks like a Windows 8.3 short name (e.g. `HUNGPV~1`). */
export function hasWindowsShortPathSegment(p) {
  if (typeof p !== 'string' || !p) return false
  return stripWinExtendedPrefix(p).split(/[\\/]/).some(seg => WIN_SHORT_SEGMENT_RE.test(seg))
}

function joinCrossPlatform(base, segments, platform = process.platform) {
  if (!Array.isArray(segments) || segments.length === 0) return base
  const pathMod = platform === 'win32' ? win32 : posix
  return pathMod.join(base, ...segments)
}

function dirnameCrossPlatform(p, platform = process.platform) {
  const pathMod = platform === 'win32' ? win32 : posix
  return pathMod.dirname(p)
}

function basenameCrossPlatform(p, platform = process.platform) {
  const pathMod = platform === 'win32' ? win32 : posix
  return pathMod.basename(p)
}

function resolveCrossPlatform(p, platform = process.platform, baseDir = null) {
  const clean = stripWinExtendedPrefix(String(p ?? '').trim())
  if (!clean) return ''
  if (platform === process.platform) {
    return isAbsolute(clean) || !baseDir ? resolve(clean) : resolve(baseDir, clean)
  }
  const pathMod = platform === 'win32' ? win32 : posix
  if (isAbsoluteCrossPlatform(clean, platform) || !baseDir) {
    return pathMod.normalize(platform === 'win32' ? clean.replaceAll('/', '\\') : clean.replaceAll('\\', '/'))
  }
  const cleanBase = stripWinExtendedPrefix(String(baseDir).trim())
  return pathMod.resolve(
    platform === 'win32' ? cleanBase.replaceAll('/', '\\') : cleanBase.replaceAll('\\', '/'),
    platform === 'win32' ? clean.replaceAll('/', '\\') : clean.replaceAll('\\', '/'),
  )
}

/**
 * Resolve canonical filesystem path using native OS realpath (`fs.realpathSync.native`
 * on Windows expands 8.3 short names like `HUNGPV~1` via `GetFinalPathNameByHandleW`)
 * and strip any `\\?\` extended-length prefix. Returns `null` when unavailable.
 */
export function canonicalPathSync(p, { realpathFn = null, platform = process.platform } = {}) {
  if (typeof p !== 'string' || !p.trim()) return null
  if (typeof realpathFn !== 'function' && platform !== process.platform) return null
  const fn = typeof realpathFn === 'function'
    ? realpathFn
    : (typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync)
  try {
    const out = fn(p)
    return typeof out === 'string' && out ? stripWinExtendedPrefix(out) : null
  } catch {
    return null
  }
}

/** Async twin of `canonicalPathSync` using `fs.realpath.native`. */
export async function canonicalPathAsync(p, { realpathFn = null, platform = process.platform } = {}) {
  if (typeof p !== 'string' || !p.trim()) return null
  if (typeof realpathFn !== 'function' && platform !== process.platform) return null
  const fn = typeof realpathFn === 'function' ? realpathFn : realpathNativeAsync
  try {
    const out = await fn(p)
    return typeof out === 'string' && out ? stripWinExtendedPrefix(out) : null
  } catch {
    return null
  }
}

/**
 * Canonicalize the nearest existing ancestor via `canonicalPathSync` and re-attach
 * any non-existent tail segments so Windows 8.3 short paths and symlink escapes on
 * not-yet-existing files still canonicalize reliably.
 */
export function canonicalPathWithMissingTailSync(target, { realpathFn = null, platform = process.platform } = {}) {
  if (typeof target !== 'string' || !target.trim()) return null
  if (typeof realpathFn !== 'function' && platform !== process.platform) return null
  let cursor = resolveCrossPlatform(target, platform)
  const tail = []
  for (let i = 0; i < 64; i++) {
    const real = canonicalPathSync(cursor, { realpathFn, platform })
    if (real) {
      return tail.length > 0 ? joinCrossPlatform(real, tail.reverse(), platform) : real
    }
    const parent = platform === process.platform ? dirname(cursor) : dirnameCrossPlatform(cursor, platform)
    if (!parent || parent === cursor) return null
    const leaf = platform === process.platform ? relative(parent, cursor) : basenameCrossPlatform(cursor, platform)
    tail.push(leaf)
    cursor = parent
  }
  return null
}

/** Async twin of `canonicalPathWithMissingTailSync`. */
export async function canonicalPathWithMissingTailAsync(target, { realpathFn = null, platform = process.platform } = {}) {
  if (typeof target !== 'string' || !target.trim()) return null
  if (typeof realpathFn !== 'function' && platform !== process.platform) return null
  let cursor = resolveCrossPlatform(target, platform)
  const tail = []
  for (let i = 0; i < 64; i++) {
    const real = await canonicalPathAsync(cursor, { realpathFn, platform })
    if (real) {
      return tail.length > 0 ? joinCrossPlatform(real, tail.reverse(), platform) : real
    }
    const parent = platform === process.platform ? dirname(cursor) : dirnameCrossPlatform(cursor, platform)
    if (!parent || parent === cursor) return null
    const leaf = platform === process.platform ? relative(parent, cursor) : basenameCrossPlatform(cursor, platform)
    tail.push(leaf)
    cursor = parent
  }
  return null
}

// ---------------------------------------------------------------------------
// DSH local spill-file path matcher (read-only scoping, 8.3 & symlink safe)
// ---------------------------------------------------------------------------

/**
 * Derive the exact `@deepseek-ai/dsh-spill-local` session subdirectory name:
 * `session-${sha256(sessionId).slice(0, 12)}`.
 */
export function spillSessionSubdir(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null
  return `session-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`
}

function buildSpillBaseEntries(rawPaths, { platform, realpathFn }) {
  const out = []
  const seen = new Set()
  for (const item of rawPaths) {
    if (typeof item !== 'string' || !item.trim()) continue
    const declared = resolveCrossPlatform(item, platform)
    const declaredNorm = normalizePathCrossPlatform(declared, platform)
    if (!declaredNorm) continue
    const canonRaw = canonicalPathWithMissingTailSync(declared, { realpathFn, platform })
    const canonNorm = canonRaw ? normalizePathCrossPlatform(canonRaw, platform) : null
    const key = `${declaredNorm}\0${canonNorm ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ declared, declaredNorm, canonRaw, canonNorm })
  }
  return out
}

function matchSpillNormalized(normCandidate, { configuredRoots, tempBases }) {
  for (const sr of configuredRoots) {
    for (const baseNorm of new Set([sr.canonNorm, sr.declaredNorm].filter(Boolean))) {
      const prefix = baseNorm.endsWith('/') ? baseNorm : `${baseNorm}/`
      if (!normCandidate.startsWith(prefix)) continue
      const segs = normCandidate.slice(prefix.length).split('/').filter(Boolean)
      if (segs.length !== 2) continue
      const [sessionDir, fileName] = segs
      if (!DSH_SPILL_SESSION_DIR_RE.test(sessionDir)) continue
      if (!fileName || fileName === '.' || fileName === '..' || DSH_SPILL_SENSITIVE_NAME_RE.test(fileName)) continue
      return { kind: 'configured', spillRootNorm: baseNorm, sessionDir, fileName }
    }
  }
  for (const tb of tempBases) {
    for (const baseNorm of new Set([tb.canonNorm, tb.declaredNorm].filter(Boolean))) {
      const prefix = baseNorm.endsWith('/') ? baseNorm : `${baseNorm}/`
      if (!normCandidate.startsWith(prefix)) continue
      const segs = normCandidate.slice(prefix.length).split('/').filter(Boolean)
      if (segs.length !== 3) continue
      const [spillDirName, sessionDir, fileName] = segs
      if (!DSH_SPILL_ROOT_NAME_RE.test(spillDirName)) continue
      if (!DSH_SPILL_SESSION_DIR_RE.test(sessionDir)) continue
      if (!fileName || fileName === '.' || fileName === '..' || DSH_SPILL_SENSITIVE_NAME_RE.test(fileName)) continue
      return {
        kind: 'tmpdir',
        spillDirName,
        spillRootNorm: baseNorm.endsWith('/') ? `${baseNorm}${spillDirName}` : `${baseNorm}/${spillDirName}`,
        sessionDir,
        fileName,
      }
    }
  }
  return null
}

/**
 * Strictly validate whether `candidatePath` is a legitimate READ-ONLY DSH local
 * spill file (`<tmpdir>/dsh-spill-<rand>/session-<12hex>/<file>` or
 * `<spillRoot>/session-<12hex>/<file>`).
 *
 * Security invariants:
 * - Rejects NUL bytes, relative paths, raw `..` traversal, directory-level paths,
 *   nested subdirs, sensitive filenames, and arbitrary non-spill temp files.
 * - Resolves Windows 8.3 short paths (`HUNGPV~1`) via `realpathSync.native` so
 *   short-path vs long-path mismatches never cause false denials or escapes.
 * - When `allowedSessionIds` is non-empty, ONLY spill files belonging to those
 *   exact session hashes are allowed (foreign sessions are rejected).
 * - When `allowedSessionIds` is empty and `allowAnySession === true`, requires
 *   DSH's exact `<12hex>-<safeName>` filename shape.
 * - Verifies via `lstat` (on live fs or injected `lstatFn`) that neither the
 *   default `dsh-spill-*` dir, nor `session-<12hex>`, nor the target file is a
 *   symlink, that an existing target is a regular file, and that canonical
 *   `realpath` remains strictly inside the spill session directory.
 */
export function matchDshSpillFilePath(
  candidatePath,
  {
    platform = process.platform,
    tempDir = undefined,
    tempDirs = [],
    spillRoot = null,
    spillRoots = [],
    allowedSessionIds = null,
    allowAnySession = false,
    realpathFn = null,
    lstatFn = null,
  } = {},
) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) {
    return { matched: false, reason: 'invalid_path' }
  }
  if (candidatePath.includes('\0')) {
    return { matched: false, reason: 'null_byte' }
  }
  const cleanRaw = stripWinExtendedPrefix(candidatePath.trim())
  if (RAW_TRAVERSAL_SEG_RE.test(cleanRaw)) {
    return { matched: false, reason: 'traversal' }
  }
  if (!isAbsoluteCrossPlatform(cleanRaw, platform)) {
    return { matched: false, reason: 'not_absolute' }
  }

  const rawTempList = []
  if (typeof tempDir === 'string' && tempDir.trim()) {
    rawTempList.push(tempDir.trim())
  } else {
    rawTempList.push(tmpdir())
    if (platform === 'win32' && process.platform === 'win32') {
      if (typeof process.env.TEMP === 'string' && process.env.TEMP.trim()) rawTempList.push(process.env.TEMP.trim())
      if (typeof process.env.TMP === 'string' && process.env.TMP.trim()) rawTempList.push(process.env.TMP.trim())
    }
  }
  if (Array.isArray(tempDirs)) {
    for (const extra of tempDirs) {
      if (typeof extra === 'string' && extra.trim()) rawTempList.push(extra.trim())
    }
  }

  const rawSpillRoots = []
  if (typeof spillRoot === 'string' && spillRoot.trim()) rawSpillRoots.push(spillRoot.trim())
  if (Array.isArray(spillRoots)) {
    for (const extra of spillRoots) {
      if (typeof extra === 'string' && extra.trim()) rawSpillRoots.push(extra.trim())
    }
  }

  const configuredRoots = buildSpillBaseEntries(rawSpillRoots, { platform, realpathFn })
  const tempBases = buildSpillBaseEntries(rawTempList, { platform, realpathFn })

  const resolvedRaw = resolveCrossPlatform(cleanRaw, platform)
  const rawNorm = normalizePathCrossPlatform(resolvedRaw, platform)
  const canInspectReal = typeof realpathFn === 'function' || platform === process.platform
  const canonCandidate = canInspectReal
    ? canonicalPathWithMissingTailSync(resolvedRaw, { realpathFn, platform })
    : null
  const canonNorm = canonCandidate ? normalizePathCrossPlatform(canonCandidate, platform) : null

  const match = canonNorm
    ? matchSpillNormalized(canonNorm, { configuredRoots, tempBases })
    : matchSpillNormalized(rawNorm, { configuredRoots, tempBases })
  if (!match) {
    // If raw looked like a spill path but canonical target escaped, label it clearly.
    if (canonNorm && matchSpillNormalized(rawNorm, { configuredRoots, tempBases })) {
      return { matched: false, reason: 'symlink_escape' }
    }
    return { matched: false, reason: 'outside_spill' }
  }

  const allowedSubdirs = new Set()
  if (allowedSessionIds) {
    for (const id of allowedSessionIds) {
      if (typeof id !== 'string' || !id) continue
      if (DSH_SPILL_SESSION_DIR_RE.test(id)) allowedSubdirs.add(id)
      const hashed = spillSessionSubdir(id)
      if (hashed) allowedSubdirs.add(hashed)
    }
  }

  if (allowedSubdirs.size > 0) {
    if (!allowedSubdirs.has(match.sessionDir)) {
      return { matched: false, reason: 'session_mismatch', sessionDir: match.sessionDir }
    }
  } else {
    if (!allowAnySession) {
      return { matched: false, reason: 'session_required', sessionDir: match.sessionDir }
    }
    if (!DSH_SPILL_FILENAME_RE.test(match.fileName)) {
      return { matched: false, reason: 'invalid_spill_filename', sessionDir: match.sessionDir }
    }
  }

  const doLstat = typeof lstatFn === 'function'
    ? lstatFn
    : (platform === process.platform ? lstatSync : null)
  if (doLstat) {
    const sessionDirPath = platform === process.platform
      ? dirname(resolvedRaw)
      : dirnameCrossPlatform(resolvedRaw, platform)
    const spillRootPath = platform === process.platform
      ? dirname(sessionDirPath)
      : dirnameCrossPlatform(sessionDirPath, platform)

    if (match.kind === 'tmpdir') {
      try {
        const stRoot = doLstat(spillRootPath)
        if (stRoot.isSymbolicLink() || !stRoot.isDirectory()) {
          return { matched: false, reason: 'symlink_or_not_dir' }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') return { matched: false, reason: 'stat_error' }
      }
    }

    try {
      const stSess = doLstat(sessionDirPath)
      if (stSess.isSymbolicLink() || !stSess.isDirectory()) {
        return { matched: false, reason: 'symlink_or_not_dir' }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') return { matched: false, reason: 'stat_error' }
    }

    try {
      const stFile = doLstat(resolvedRaw)
      if (stFile.isSymbolicLink()) return { matched: false, reason: 'symlink' }
      if (!stFile.isFile()) return { matched: false, reason: 'not_file' }
      const realFile = canonicalPathSync(resolvedRaw, { realpathFn, platform })
      const realSess = canonicalPathSync(sessionDirPath, { realpathFn, platform })
      if (realFile && realSess && !isPathInsideCrossPlatform(realFile, realSess, { allowEqual: false, platform })) {
        return { matched: false, reason: 'symlink_escape' }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') return { matched: false, reason: 'stat_error' }
    }
  }

  return {
    matched: true,
    kind: match.kind,
    spillRoot: match.spillRootNorm,
    sessionDir: match.sessionDir,
    fileName: match.fileName,
    realPath: canonCandidate || resolvedRaw,
  }
}

// ---------------------------------------------------------------------------
// Git & child_process cross-platform helpers
// ---------------------------------------------------------------------------

function readPathEnv(env, platform) {
  if (!env || typeof env !== 'object') return ''
  if (platform === 'win32') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === 'path' && typeof v === 'string') return v
    }
    return ''
  }
  return typeof env.PATH === 'string' ? env.PATH : ''
}

function readEnvCI(env, name) {
  if (!env || typeof env !== 'object') return undefined
  if (typeof env[name] === 'string' && env[name].trim()) return env[name].trim()
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

function findBinaryOnPath(names, { env = process.env, platform = process.platform, existsFn = existsSync } = {}) {
  const pathVal = readPathEnv(env, platform)
  if (!pathVal) return null
  const sep = platform === 'win32' ? ';' : ':'
  const pathMod = platform === 'win32' ? win32 : posix
  const dirs = pathVal.split(sep).map(s => s.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = pathMod.join(dir, name)
      try {
        if (existsFn(candidate)) return candidate
      } catch { /* ignore unreadable path entry */ }
    }
  }
  return null
}

/**
 * Locate the `git` executable on `PATH`, with standard Windows install-path
 * fallbacks (`%ProgramFiles%\Git\cmd\git.exe`, `%ProgramFiles(x86)%\Git\cmd\git.exe`,
 * `%LocalAppData%\Programs\Git\cmd\git.exe`).
 */
export function resolveGitBinary({ env = process.env, platform = process.platform, existsFn = existsSync } = {}) {
  if (platform === 'win32') {
    const fromPath = findBinaryOnPath(['git.exe', 'git.cmd', 'git.bat'], { env, platform, existsFn })
    if (fromPath) return fromPath

    const pf = readEnvCI(env, 'ProgramFiles') || 'C:\\Program Files'
    const pf86 = readEnvCI(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)'
    const localAppData = readEnvCI(env, 'LocalAppData')
    const candidates = [
      win32.join(pf, 'Git', 'cmd', 'git.exe'),
      win32.join(pf86, 'Git', 'cmd', 'git.exe'),
      ...(localAppData ? [win32.join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe')] : []),
    ]
    for (const candidate of candidates) {
      try {
        if (existsFn(candidate)) return candidate
      } catch { /* try next */ }
    }
    return null
  }

  return findBinaryOnPath(['git'], { env, platform, existsFn })
}

/** Return extra Git CLI arguments required for the platform (`-c core.longpaths=true` on win32). */
export function gitPlatformArgs(platform = process.platform) {
  return platform === 'win32' ? ['-c', 'core.longpaths=true'] : []
}

/** Decorate `execFile` options with `windowsHide: true` on `win32`. */
export function execFilePlatformOptions(opts = {}, platform = process.platform) {
  const base = opts && typeof opts === 'object' ? { ...opts } : {}
  if (platform === 'win32' && base.windowsHide === undefined) {
    base.windowsHide = true
  }
  return base
}

/** Build clean Git environment stripping all `GIT_*` overrides. */
function buildCleanGitEnv(sourceEnv = process.env, platform = process.platform) {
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

// ---------------------------------------------------------------------------
// Cross-platform atomic write with Windows rename retry & chmod tolerance
// ---------------------------------------------------------------------------

function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return
  try {
    const sab = new SharedArrayBuffer(4)
    Atomics.wait(new Int32Array(sab), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* bounded fallback wait */ }
  }
}

/**
 * Atomic file write using temp `wx` + `renameSync` with bounded Windows retry
 * (up to 4 retries on `EPERM`/`EBUSY`/`EACCES` on `win32`) and best-effort
 * `chmodSync` (ignoring `EPERM`/`ENOSYS` on `win32`).
 */
export function atomicWriteSyncSafe(
  filePath,
  content,
  {
    mode = 0o600,
    dirMode = 0o700,
    platform = process.platform,
    maxRetries = 4,
    retryDelayMs = 25,
    fsOps = null,
  } = {},
) {
  const ops = {
    mkdirSync: fsOps?.mkdirSync ?? mkdirSync,
    writeFileSync: fsOps?.writeFileSync ?? writeFileSync,
    renameSync: fsOps?.renameSync ?? renameSync,
    chmodSync: fsOps?.chmodSync ?? chmodSync,
    rmSync: fsOps?.rmSync ?? rmSync,
  }
  ops.mkdirSync(dirname(filePath), { recursive: true, mode: dirMode })
  const temp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
  try {
    ops.writeFileSync(temp, content, { encoding: 'utf8', mode, flag: 'wx' })
    const retries = platform === 'win32' ? Math.max(0, Math.min(8, Number(maxRetries) || 0)) : 0
    for (let attempt = 0; ; attempt++) {
      try {
        ops.renameSync(temp, filePath)
        break
      } catch (error) {
        if (attempt < retries && RETRYABLE_WIN_RENAME_CODES.has(error?.code)) {
          sleepSyncMs(retryDelayMs * (attempt + 1))
          continue
        }
        throw error
      }
    }
    try {
      ops.chmodSync(filePath, mode)
    } catch (error) {
      if (!(platform === 'win32' && WIN_IGNORABLE_CHMOD_CODES.has(error?.code))) {
        throw error
      }
    }
  } catch (error) {
    try { ops.rmSync(temp, { force: true }) } catch { /* best-effort temp cleanup */ }
    throw error
  }
}

/** Async bounded rename retry helper for Windows antivirus/indexer locks. */
export async function renameAsyncSafe(src, dest, { platform = process.platform, maxRetries = 4, retryDelayMs = 25, renameFn = null } = {}) {
  const doRename = renameFn ?? (await import('node:fs/promises')).rename
  const retries = platform === 'win32' ? Math.max(0, Math.min(8, Number(maxRetries) || 0)) : 0
  for (let attempt = 0; ; attempt++) {
    try {
      await doRename(src, dest)
      return
    } catch (error) {
      if (attempt < retries && RETRYABLE_WIN_RENAME_CODES.has(error?.code)) {
        await new Promise(r => setTimeout(r, retryDelayMs * (attempt + 1)))
        continue
      }
      throw error
    }
  }
}

// ---------------------------------------------------------------------------
// Environment Doctor (cached 60s per (cwd, platform))
// ---------------------------------------------------------------------------

function parseGitSemver(str) {
  if (typeof str !== 'string') return null
  const match = str.trim().match(/(?:^|\b)(\d+)\.(\d+)(?:\.(\d+))?/)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = match[3] !== undefined ? Number(match[3]) : 0
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  return { major, minor, patch, raw: str.trim() }
}

function isGitVersionAtLeast(ver, min = MIN_GIT_VERSION) {
  if (!ver) return false
  if (ver.major !== min.major) return ver.major > min.major
  if (ver.minor !== min.minor) return ver.minor > min.minor
  return ver.patch >= min.patch
}

export function gitInstallHintFor(platform = process.platform) {
  if (platform === 'win32') return 'winget install --id Git.Git -e --source winget'
  if (platform === 'darwin') return 'brew install git'
  return 'sudo apt-get install -y git'
}

export function ripgrepInstallHintFor(platform = process.platform) {
  if (platform === 'win32') return 'winget install --id BurntSushi.ripgrep.MSVC -e --source winget'
  if (platform === 'darwin') return 'brew install ripgrep'
  return 'sudo apt-get install -y ripgrep'
}

export function pwshInstallHintFor() {
  return 'winget install --id Microsoft.PowerShell -e --source winget'
}

let toolVisibilityEvalDepth = 0
let lastObservedHostToolNames = null

/**
 * Refresh the cached snapshot of live host tool names OUTSIDE `ToolsService.read()`
 * (at plugin load and on `tools/change`), so `quickNeedsFsFallback` (`fsInspectFallback: "auto"`)
 * can still detect missing `read`/`glob`/`grep` inside a DSH 0.3.0 tool visibility
 * predicate without re-entering `ctx.tools`.
 */
export function refreshObservedHostToolNames(ctx, agent = null, resolvePresetScope = null) {
  if (toolVisibilityEvalDepth > 0) return lastObservedHostToolNames
  const observed = collectLiveToolNames(ctx, agent, resolvePresetScope)
  if (observed instanceof Set) {
    lastObservedHostToolNames = observed
  }
  return lastObservedHostToolNames
}

/**
 * Guard evaluation of per-Agent tool visibility predicates (DSH >= 0.3.0
 * included `ToolRegistry`) so nested helpers never re-enter `ctx.tools` while
 * `ToolsService.read()` holds `viewing = true` (which would throw an
 * inclusion-cycle `ToolCompositionError`).
 */
export function runInToolVisibilityPredicate(fn) {
  toolVisibilityEvalDepth++
  try {
    return fn()
  } finally {
    toolVisibilityEvalDepth--
  }
}

export function isEvaluatingToolVisibility() {
  return toolVisibilityEvalDepth > 0
}

function collectLiveToolNames(ctx, agent = null, resolvePresetScope = null) {
  if (toolVisibilityEvalDepth > 0) return lastObservedHostToolNames
  if (!ctx || typeof ctx !== 'object') return null
  let tools
  try {
    tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools
  } catch {
    tools = ctx.tools
  }
  if (!tools || typeof tools !== 'object') return null
  const names = new Set()
  const addItems = raw => {
    for (const item of Array.isArray(raw) ? raw : []) {
      if (typeof item === 'string' && item) names.add(item)
      else if (item && typeof item === 'object' && typeof item.name === 'string' && item.name) names.add(item.name)
    }
  }
  let targetAgent = agent
  if (!targetAgent) {
    try {
      const agentsSvc = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
      const listed = typeof agentsSvc?.list === 'function' ? agentsSvc.list() : null
      if (Array.isArray(listed) && listed.length > 0) targetAgent = listed[0]
    } catch { /* optional agents service */ }
  }
  let gotAnyList = false
  try {
    if (typeof tools.definitions === 'function') {
      const globalDefs = tools.definitions()
      if (Array.isArray(globalDefs)) { gotAnyList = true; addItems(globalDefs) }
      if (targetAgent) {
        const presetScope = typeof resolvePresetScope === 'function' ? resolvePresetScope(targetAgent) : undefined
        if (presetScope && presetScope !== targetAgent) {
          addItems(tools.definitions(presetScope))
        }
        addItems(tools.definitions(targetAgent))
      }
    }
    if (typeof tools.view === 'function') {
      const globalView = tools.view()
      if (globalView?.visible instanceof Map) { gotAnyList = true; addItems([...globalView.visible.keys()]) }
      if (targetAgent) {
        const agentView = tools.view(targetAgent)
        if (agentView?.visible instanceof Map) { gotAnyList = true; addItems([...agentView.visible.keys()]) }
        if (agentView?.restrictableNames instanceof Set) { gotAnyList = true; addItems([...agentView.restrictableNames]) }
      }
    }
    if (!gotAnyList && typeof tools.getAll === 'function') {
      const globalAll = tools.getAll()
      if (Array.isArray(globalAll)) { gotAnyList = true; addItems(globalAll) }
      if (targetAgent) {
        const presetScope = typeof resolvePresetScope === 'function' ? resolvePresetScope(targetAgent) : undefined
        if (presetScope && presetScope !== targetAgent) {
          addItems(tools.getAll(presetScope))
        }
        addItems(tools.getAll(targetAgent))
      }
      if (names.size <= 1 && names.has('run_code') && typeof tools.visible === 'function') {
        const vis = tools.visible(targetAgent ?? undefined)
        if (vis instanceof Map) { gotAnyList = true; addItems([...vis.keys()]) }
      }
    }
    if (!gotAnyList && typeof tools.list === 'function') {
      const listed = tools.list()
      if (Array.isArray(listed)) { gotAnyList = true; addItems(listed) }
    }
  } catch {
    if (!gotAnyList && names.size === 0) return null
  }
  return gotAnyList || names.size > 0 ? names : null
}

function candidateDshAnchors(env = process.env, platform = process.platform) {
  const pathMod = platform === 'win32' ? win32 : posix
  const seeds = []
  const push = v => { if (typeof v === 'string' && v.trim()) seeds.push(v.trim()) }
  push(readEnvCI(env, 'MISSION_SCHEMA_ANCHOR'))
  push(readEnvCI(env, 'DSH_INSTALL_DIR'))
  push(readEnvCI(env, 'DSH_PROFILE_DIR'))
  push(process.argv?.[1] ? dirname(process.argv[1]) : null)
  push(process.execPath ? pathMod.join(dirname(process.execPath), 'node_modules', '@deepseek-ai', 'dsh') : null)
  push(MODULE_DIR)
  if (platform === 'win32') {
    const appData = readEnvCI(env, 'APPDATA')
    const localAppData = readEnvCI(env, 'LOCALAPPDATA')
    if (appData) push(win32.join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh'))
    if (localAppData) push(win32.join(localAppData, 'pnpm', 'global', '5', 'node_modules', '@deepseek-ai', 'dsh'))
  } else {
    push('/usr/lib/node_modules/@deepseek-ai/dsh')
    push('/usr/local/lib/node_modules/@deepseek-ai/dsh')
  }
  return [...new Set(seeds)]
}

async function probeVscodeRipgrep({ env = process.env, platform = process.platform, execFn = execFileAsync, existsFn = existsSync } = {}) {
  let rgPath = null
  let resolveErr = null

  // 1. Try direct ESM import (works under DSH routeLinked).
  try {
    const mod = await import('@vscode/ripgrep')
    if (typeof mod?.rgPath === 'string' && mod.rgPath) rgPath = mod.rgPath
  } catch (err) {
    resolveErr = err
  }

  // 2. Try DSH install anchors (`node_modules/@vscode/ripgrep`).
  if (!rgPath) {
    for (const anchor of candidateDshAnchors(env, platform)) {
      try {
        const entry = createRequire(join(anchor, 'noop.js')).resolve('@vscode/ripgrep')
        if (entry) {
          const mod = await import(pathToFileURL(entry).href)
          if (typeof mod?.rgPath === 'string' && mod.rgPath) {
            rgPath = mod.rgPath
            resolveErr = null
            break
          }
        }
      } catch {
        // Also try walking up ancestors of anchor
        let cursor = anchor
        for (let depth = 0; depth < 4; depth++) {
          const pkgEntry = join(cursor, 'node_modules', '@vscode', 'ripgrep', 'lib', 'index.js')
          if (existsFn(pkgEntry)) {
            try {
              const mod = await import(pathToFileURL(pkgEntry).href)
              if (typeof mod?.rgPath === 'string' && mod.rgPath) {
                rgPath = mod.rgPath
                resolveErr = null
                break
              }
            } catch (err) {
              resolveErr = err
            }
          }
          const parent = dirname(cursor)
          if (parent === cursor) break
          cursor = parent
        }
        if (rgPath) break
      }
    }
  }

  if (!rgPath) {
    return { ok: false, rgPath: null, version: null, error: resolveErr?.message || '@vscode/ripgrep not resolved' }
  }
  if (!existsFn(rgPath)) {
    return { ok: false, rgPath, version: null, error: `rgPath missing on disk (${rgPath})` }
  }
  try {
    const { stdout } = await execFn(rgPath, ['--version'], execFilePlatformOptions({ timeout: 4_000, encoding: 'utf8' }, platform))
    const firstLine = String(stdout ?? '').trim().split(/\r?\n/)[0] || 'ripgrep'
    return { ok: true, rgPath, version: firstLine, error: null }
  } catch (err) {
    return { ok: false, rgPath, version: null, error: err?.message || String(err) }
  }
}

async function probeSystemRipgrep({ env = process.env, platform = process.platform, execFn = execFileAsync, existsFn = existsSync } = {}) {
  const names = platform === 'win32' ? ['rg.exe', 'rg.cmd', 'rg.bat'] : ['rg']
  const found = findBinaryOnPath(names, { env, platform, existsFn })
  if (!found) return { ok: false, path: null, version: null }
  try {
    const { stdout } = await execFn(found, ['--version'], execFilePlatformOptions({ timeout: 4_000, encoding: 'utf8' }, platform))
    const firstLine = String(stdout ?? '').trim().split(/\r?\n/)[0] || 'ripgrep'
    return { ok: true, path: found, version: firstLine }
  } catch {
    return { ok: false, path: null, version: null }
  }
}

/**
 * Self-contained lightweight Git workspace state probe for Doctor.
 * Returns `{ gitState: 'ready'|'unborn_head'|'no_git'|'bare'|'no_git_binary', topLevel, head, gitBinary }`.
 */
export async function probeWorkspaceGitState(
  cwd,
  { env = process.env, platform = process.platform, existsFn = existsSync, execFn = execFileAsync } = {},
) {
  const gitBinary = resolveGitBinary({ env, platform, existsFn })
  if (!gitBinary) {
    return { gitState: 'no_git_binary', topLevel: null, head: null, gitBinary: null }
  }
  if (typeof cwd !== 'string' || !cwd.trim()) {
    return { gitState: 'no_git', topLevel: null, head: null, gitBinary }
  }
  const gitEnv = buildCleanGitEnv(env, platform)
  const opts = execFilePlatformOptions({ env: gitEnv, timeout: 5_000, encoding: 'utf8', maxBuffer: 256 * 1024 }, platform)
  const pArgs = gitPlatformArgs(platform)
  try {
    const bareRes = await execFn(gitBinary, [...pArgs, '-C', cwd, 'rev-parse', '--is-bare-repository'], opts)
    if (String(bareRes?.stdout ?? '').trim() === 'true') {
      return { gitState: 'bare', topLevel: null, head: null, gitBinary }
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { gitState: 'no_git_binary', topLevel: null, head: null, gitBinary: null }
    }
    return { gitState: 'no_git', topLevel: null, head: null, gitBinary }
  }

  let topLevel = null
  try {
    const topRes = await execFn(gitBinary, [...pArgs, '-C', cwd, 'rev-parse', '--show-toplevel'], opts)
    topLevel = String(topRes?.stdout ?? '').trim() || null
  } catch {
    return { gitState: 'no_git', topLevel: null, head: null, gitBinary }
  }
  if (!topLevel) return { gitState: 'no_git', topLevel: null, head: null, gitBinary }

  try {
    const headRes = await execFn(gitBinary, [...pArgs, '-C', topLevel, 'rev-parse', '--verify', 'HEAD'], opts)
    const sha = String(headRes?.stdout ?? '').trim()
    if (GIT_SHA_RE.test(sha)) {
      return { gitState: 'ready', topLevel, head: sha, gitBinary }
    }
    return { gitState: 'unborn_head', topLevel, head: null, gitBinary }
  } catch {
    return { gitState: 'unborn_head', topLevel, head: null, gitBinary }
  }
}

function doctorCacheKey(cwd, platform, hasLiveTools) {
  const normCwd = cwd ? normalizePathCrossPlatform(cwd, platform) : ''
  return `${platform}\0${normCwd}\0${hasLiveTools ? '1' : '0'}`
}

/** Clear cached Environment Doctor snapshots (primarily for unit tests). */
export function clearEnvironmentDoctorCache() {
  doctorCache.clear()
}

/**
 * Synchronous lookup of the most recent cached Environment Doctor report for
 * `(cwd, platform)` (within TTL), or `null` if not yet cached.
 */
export function getCachedEnvironmentDoctor({ cwd = '', platform = process.platform, now = Date.now } = {}) {
  for (const flag of [true, false]) {
    const entry = doctorCache.get(doctorCacheKey(cwd, platform, flag))
    if (entry && (now() - entry.at) < DOCTOR_CACHE_TTL_MS) return entry.report
  }
  return null
}

/**
 * Synchronous heuristic used by tool `when` predicates when Doctor hasn't been
 * warmed yet: checks cached doctor first, then live `ctx.tools` for missing
 * core FS tools (`read`, `glob`, `grep`).
 */
export function quickNeedsFsFallback(ctx, { cwd = '', platform = process.platform, now = Date.now, agent = null, resolvePresetScope = null } = {}) {
  const cached = getCachedEnvironmentDoctor({ cwd, platform, now })
  if (cached) return Boolean(cached.needsFsFallback)
  const liveTools = collectLiveToolNames(ctx, agent, resolvePresetScope)
  if (!liveTools) return false
  const hasRead = liveTools.has('read') || liveTools.has('read_file') || liveTools.has('view_file')
  const hasGlob = liveTools.has('glob') || liveTools.has('find_by_name') || liveTools.has('search_files')
  const hasGrep = liveTools.has('grep') || liveTools.has('grep_search')
  return !(hasRead && hasGlob && hasGrep)
}

/**
 * Run comprehensive cross-platform Environment Doctor checks (cached 60s per
 * `(cwd, platform)` unless `force: true`).
 *
 * Checks:
 *  (a) `git` — binary resolution + version >= 2.36
 *  (b) `shell` — live shell tool + `pwsh.exe`/`powershell.exe` on win32 or `bash` on POSIX
 *  (c) `fs_tools` — `read`, `write`, `edit`, `glob`, `grep` registered in live `ctx.tools`
 *  (d) `ripgrep` — `@vscode/ripgrep` `rgPath` + `--version` AND system `rg`/`rg.exe` on `PATH`
 *  (e) `workspace_git` — workspace `gitState` (`ready|unborn_head|no_git|bare|no_git_binary`)
 *  (f) `longpaths` — (win32 only) `git config --get core.longpaths`
 */
export async function runEnvironmentDoctor(
  ctx = null,
  {
    cwd = process.cwd(),
    platform = process.platform,
    arch = process.arch,
    force = false,
    env = process.env,
    now = Date.now,
    probes = null,
    agent = null,
    resolvePresetScope = null,
  } = {},
) {
  const liveToolNames = probes?.liveToolNames instanceof Set
    ? probes.liveToolNames
    : (Array.isArray(probes?.liveToolNames) ? new Set(probes.liveToolNames) : collectLiveToolNames(ctx, agent, resolvePresetScope))
  const hasLiveTools = liveToolNames !== null
  const cacheKey = doctorCacheKey(cwd, platform, hasLiveTools)

  if (!force && !probes) {
    const cached = doctorCache.get(cacheKey)
    if (cached && (now() - cached.at) < DOCTOR_CACHE_TTL_MS) {
      return cached.report
    }
  }

  const existsFn = probes?.existsFn ?? existsSync
  const execFn = probes?.execFn ?? execFileAsync
  const checks = []
  let needsFsFallback = false

  // (a) Git binary & version >= 2.36
  const gitBinary = probes?.gitBinary !== undefined
    ? probes.gitBinary
    : resolveGitBinary({ env, platform, existsFn })
  let gitVersionOk = false
  if (!gitBinary) {
    checks.push({
      id: 'git',
      label: 'Git CLI (>= 2.36)',
      status: 'error',
      detail: 'Không tìm thấy lệnh git trên PATH hoặc thư mục cài đặt chuẩn.',
      installHint: gitInstallHintFor(platform),
    })
  } else {
    try {
      const { stdout } = await execFn(
        gitBinary,
        ['--version'],
        execFilePlatformOptions({ env: buildCleanGitEnv(env, platform), timeout: 5_000, encoding: 'utf8' }, platform),
      )
      const parsed = parseGitSemver(stdout)
      if (!parsed) {
        checks.push({
          id: 'git',
          label: 'Git CLI (>= 2.36)',
          status: 'error',
          detail: `Không đọc được phiên bản Git từ "${String(stdout ?? '').trim()}" (${gitBinary}).`,
          installHint: gitInstallHintFor(platform),
        })
      } else if (!isGitVersionAtLeast(parsed, MIN_GIT_VERSION)) {
        checks.push({
          id: 'git',
          label: 'Git CLI (>= 2.36)',
          status: 'error',
          detail: `Git ${parsed.major}.${parsed.minor}.${parsed.patch} quá cũ; Mission Pilot yêu cầu >= ${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor} (${gitBinary}).`,
          installHint: gitInstallHintFor(platform),
        })
      } else {
        gitVersionOk = true
        checks.push({
          id: 'git',
          label: 'Git CLI (>= 2.36)',
          status: 'ok',
          detail: `${parsed.raw} (${gitBinary})`,
          installHint: null,
        })
      }
    } catch (error) {
      checks.push({
        id: 'git',
        label: 'Git CLI (>= 2.36)',
        status: 'error',
        detail: `Không chạy được "${gitBinary} --version": ${error?.message || String(error)}`,
        installHint: gitInstallHintFor(platform),
      })
    }
  }

  // (b) Shell tool & binary
  let shellTool = null
  if (platform === 'win32') {
    const pwshBin = probes?.pwshBin !== undefined
      ? probes.pwshBin
      : findBinaryOnPath(['pwsh.exe'], { env, platform, existsFn })
    const winPsBin = probes?.powershellBin !== undefined
      ? probes.powershellBin
      : findBinaryOnPath(['powershell.exe'], { env, platform, existsFn })
    const hasPwshTool = liveToolNames ? (liveToolNames.has('pwsh') || liveToolNames.has('pwsh_persistent')) : Boolean(pwshBin || winPsBin)
    const hasBashTool = liveToolNames ? (liveToolNames.has('bash') || liveToolNames.has('bash_persistent')) : false
    shellTool = hasPwshTool ? 'pwsh' : (hasBashTool ? 'bash' : null)

    if (hasPwshTool && pwshBin) {
      checks.push({
        id: 'shell',
        label: 'Shell (PowerShell)',
        status: 'ok',
        detail: `PowerShell 7 khả dụng (${pwshBin})${liveToolNames ? '; tool pwsh đã đăng ký' : ''}.`,
        installHint: null,
      })
    } else if (hasPwshTool && winPsBin) {
      checks.push({
        id: 'shell',
        label: 'Shell (PowerShell)',
        status: 'warn',
        detail: `Chỉ tìm thấy Windows PowerShell 5.1 (${winPsBin}); khuyến nghị cài PowerShell 7 (pwsh.exe) để tương thích UTF-8 và cú pháp hiện đại.`,
        installHint: pwshInstallHintFor(),
      })
    } else if (hasBashTool) {
      checks.push({
        id: 'shell',
        label: 'Shell (PowerShell / Bash)',
        status: 'warn',
        detail: 'Đang dùng bash trên Windows (chưa phát hiện pwsh).',
        installHint: pwshInstallHintFor(),
      })
    } else {
      checks.push({
        id: 'shell',
        label: 'Shell (PowerShell)',
        status: 'error',
        detail: 'Không phát hiện công cụ shell pwsh/powershell trên Windows.',
        installHint: pwshInstallHintFor(),
      })
    }
  } else {
    const bashBin = probes?.bashBin !== undefined
      ? probes.bashBin
      : (findBinaryOnPath(['bash'], { env, platform, existsFn }) || (existsFn('/bin/bash') ? '/bin/bash' : null))
    const hasBashTool = liveToolNames ? (liveToolNames.has('bash') || liveToolNames.has('bash_persistent')) : Boolean(bashBin)
    const hasPwshTool = liveToolNames ? (liveToolNames.has('pwsh') || liveToolNames.has('pwsh_persistent')) : false
    shellTool = hasBashTool ? 'bash' : (hasPwshTool ? 'pwsh' : null)

    if (hasBashTool && bashBin) {
      checks.push({
        id: 'shell',
        label: 'Shell (Bash)',
        status: 'ok',
        detail: `Bash khả dụng (${bashBin})${liveToolNames ? '; tool bash đã đăng ký' : ''}.`,
        installHint: null,
      })
    } else if (shellTool) {
      checks.push({
        id: 'shell',
        label: 'Shell',
        status: 'ok',
        detail: `Shell tool "${shellTool}" đã đăng ký.`,
        installHint: null,
      })
    } else {
      checks.push({
        id: 'shell',
        label: 'Shell (Bash)',
        status: 'warn',
        detail: 'Không tìm thấy bash trên PATH hoặc tool shell trong phiên DSH.',
        installHint: null,
      })
    }
  }

  // (c) FS tools in live host
  if (liveToolNames) {
    const requiredCore = ['read', 'write', 'edit', 'glob', 'grep']
    const presentCore = requiredCore.filter(t => liveToolNames.has(t))
    const missingRead = ['read', 'glob', 'grep'].filter(t => {
      if (liveToolNames.has(t)) return false
      if (t === 'read' && (liveToolNames.has('read_file') || liveToolNames.has('view_file'))) return false
      if (t === 'glob' && (liveToolNames.has('find_by_name') || liveToolNames.has('search_files'))) return false
      if (t === 'grep' && liveToolNames.has('grep_search')) return false
      return true
    })
    const missingWrite = ['write', 'edit'].filter(t => !liveToolNames.has(t))
    if (missingRead.length > 0) {
      needsFsFallback = true
      checks.push({
        id: 'fs_tools',
        label: 'Host FS Tools (read/write/edit/glob/grep)',
        status: 'warn',
        detail: `Thiếu công cụ đọc/tìm tệp của Host: ${missingRead.join(', ')} (đã có: ${presentCore.join(', ') || 'không có'}). Tự động kích hoạt mission_fs_inspect.`,
        installHint: null,
      })
    } else if (missingWrite.length > 0) {
      checks.push({
        id: 'fs_tools',
        label: 'Host FS Tools (read/write/edit/glob/grep)',
        status: 'warn',
        detail: `Đủ công cụ đọc (${presentCore.join(', ')}); thiếu công cụ ghi: ${missingWrite.join(', ')}.`,
        installHint: null,
      })
    } else {
      checks.push({
        id: 'fs_tools',
        label: 'Host FS Tools (read/write/edit/glob/grep)',
        status: 'ok',
        detail: `Đầy đủ 5 công cụ FS cốt lõi (${presentCore.join(', ')}).`,
        installHint: null,
      })
    }
  } else {
    checks.push({
      id: 'fs_tools',
      label: 'Host FS Tools (read/write/edit/glob/grep)',
      status: 'ok',
      detail: 'Chế độ chẩn đoán CLI (không gắn phiên DSH trực tiếp); công cụ FS sẽ được kiểm tra theo phiên khi chạy.',
      installHint: null,
    })
  }

  // (d) Ripgrep (@vscode/ripgrep + system rg on PATH)
  const vscodeRg = probes?.vscodeRg !== undefined
    ? probes.vscodeRg
    : await probeVscodeRipgrep({ env, platform, execFn, existsFn })
  const systemRg = probes?.systemRg !== undefined
    ? probes.systemRg
    : await probeSystemRipgrep({ env, platform, execFn, existsFn })
  const systemRgPath = systemRg?.ok && systemRg?.path ? systemRg.path : null

  if (vscodeRg?.ok) {
    checks.push({
      id: 'ripgrep',
      label: 'Ripgrep (@vscode/ripgrep & system rg)',
      status: 'ok',
      detail: `@vscode/ripgrep hoạt động (${vscodeRg.version})${systemRgPath ? `; system rg: ${systemRgPath}` : ''}.`,
      installHint: null,
    })
  } else if (systemRgPath) {
    needsFsFallback = true
    checks.push({
      id: 'ripgrep',
      label: 'Ripgrep (@vscode/ripgrep & system rg)',
      status: 'warn',
      detail: `@vscode/ripgrep không chạy được (${vscodeRg?.error || 'missing'}); đã tìm thấy system rg tại ${systemRgPath}. Mission Pilot sẽ tự bật mission_fs_inspect tăng tốc bằng system rg.`,
      installHint: ripgrepInstallHintFor(platform),
    })
  } else {
    needsFsFallback = true
    checks.push({
      id: 'ripgrep',
      label: 'Ripgrep (@vscode/ripgrep & system rg)',
      status: 'warn',
      detail: `Không chạy được @vscode/ripgrep (${vscodeRg?.error || 'missing'}) và không có rg trên PATH. Mission Pilot sẽ tự bật mission_fs_inspect (thuần Node.js, không cần shell/rg).`,
      installHint: ripgrepInstallHintFor(platform),
    })
  }

  // (e) Workspace Git repository state
  const workspaceGit = probes?.workspaceGit !== undefined
    ? probes.workspaceGit
    : (gitBinary
      ? await probeWorkspaceGitState(cwd, { env, platform, existsFn, execFn })
      : { gitState: 'no_git_binary', topLevel: null, head: null, gitBinary: null })
  const gitState = workspaceGit?.gitState || 'no_git'

  if (gitState === 'ready') {
    checks.push({
      id: 'workspace_git',
      label: 'Workspace Git Repository',
      status: 'ok',
      detail: `Git repository sẵn sàng (HEAD ${String(workspaceGit.head ?? '').slice(0, 10) || 'ok'}). Hỗ trợ đầy đủ cả readonly và worktree.`,
      installHint: null,
    })
  } else if (gitState === 'unborn_head') {
    checks.push({
      id: 'workspace_git',
      label: 'Workspace Git Repository',
      status: 'warn',
      detail: 'Đã có thư mục .git nhưng chưa có commit đầu tiên (unborn HEAD). Task readonly chạy bình thường; task worktree có thể dùng nút 1-click Git Baseline Bootstrap khi duyệt kế hoạch.',
      installHint: 'git commit --allow-empty -m "chore: initial baseline before mission"',
    })
  } else if (gitState === 'no_git') {
    checks.push({
      id: 'workspace_git',
      label: 'Workspace Git Repository',
      status: 'warn',
      detail: 'Thư mục làm việc chưa phải Git repository. Task readonly chạy bình thường (tự ẩn mission_git_inspect); task worktree có thể dùng 1-click Git Baseline Bootstrap khi duyệt kế hoạch.',
      installHint: 'git init && git commit --allow-empty -m "chore: initial baseline before mission"',
    })
  } else if (gitState === 'bare') {
    checks.push({
      id: 'workspace_git',
      label: 'Workspace Git Repository',
      status: 'error',
      detail: 'Thư mục là Git bare repository (không có working tree); không hỗ trợ worktree.',
      installHint: null,
    })
  } else {
    checks.push({
      id: 'workspace_git',
      label: 'Workspace Git Repository',
      status: 'error',
      detail: 'Không thể kiểm tra Git repository vì máy chưa có lệnh git.',
      installHint: gitInstallHintFor(platform),
    })
  }

  // (f) Windows core.longpaths check
  if (platform === 'win32') {
    let longPathsEnabled = false
    if (probes?.longPathsEnabled !== undefined) {
      longPathsEnabled = Boolean(probes.longPathsEnabled)
    } else if (gitBinary && gitVersionOk) {
      try {
        const { stdout } = await execFn(
          gitBinary,
          ['config', '--get', 'core.longpaths'],
          execFilePlatformOptions({ env: buildCleanGitEnv(env, platform), timeout: 4_000, encoding: 'utf8' }, platform),
        )
        longPathsEnabled = String(stdout ?? '').trim().toLowerCase() === 'true'
      } catch {
        longPathsEnabled = false
      }
    }
    checks.push({
      id: 'longpaths',
      label: 'Windows Git core.longpaths',
      status: longPathsEnabled ? 'ok' : 'warn',
      detail: longPathsEnabled
        ? 'Git core.longpaths=true đã được bật trên hệ thống.'
        : 'Git core.longpaths chưa bật ở cấu hình global (Mission Pilot tự truyền -c core.longpaths=true cho lệnh Git nội bộ, nhưng khuyến nghị bật global).',
      installHint: longPathsEnabled ? null : 'git config --global core.longpaths true',
    })
  }

  const hasError = checks.some(c => c.status === 'error')
  const hasWarn = checks.some(c => c.status === 'warn')
  const report = {
    platform,
    arch,
    checkedAt: new Date(now()).toISOString(),
    overall: hasError ? 'error' : (hasWarn ? 'warn' : 'ok'),
    gitState,
    shellTool,
    needsFsFallback,
    systemRgPath,
    checks,
  }

  if (!probes) {
    doctorCache.set(cacheKey, { at: now(), report })
  }
  return report
}

// ---------------------------------------------------------------------------
// Pure-Node zero-shell FS Inspect helper (`list` | `glob` | `grep` | `read`)
// ---------------------------------------------------------------------------

/** Convert a simple POSIX glob pattern (`*`, `**`, `?`, `{a,b}`) into a RegExp. */
export function globToRegExp(pattern, { caseInsensitive = false } = {}) {
  const clean = String(pattern ?? '').trim().replaceAll('\\', '/')
  if (!clean) return /^$/
  // If pattern contains no `/`, match against either full relative path or basename.
  const hasSlash = clean.includes('/')
  let src = hasSlash ? '^' : '(?:^|/)'
  let i = 0
  while (i < clean.length) {
    const ch = clean[i]
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') {
          src += '(?:.*/)?'
          i += 3
        } else {
          src += '.*'
          i += 2
        }
      } else {
        src += '[^/]*'
        i++
      }
    } else if (ch === '?') {
      src += '[^/]'
      i++
    } else if (ch === '{') {
      const close = clean.indexOf('}', i + 1)
      if (close > i + 1) {
        const alts = clean.slice(i + 1, close).split(',').map(part =>
          part.replace(/[.+^$|()[\]\\]/g, '\\$&').replaceAll('*', '[^/]*').replaceAll('?', '[^/]'))
        src += `(?:${alts.join('|')})`
        i = close + 1
      } else {
        src += '\\{'
        i++
      }
    } else if ('/.+^$|()[]\\'.includes(ch)) {
      src += `\\${ch}`
      i++
    } else {
      src += ch
      i++
    }
  }
  src += '$'
  return new RegExp(src, caseInsensitive ? 'i' : '')
}

async function isBinaryFile(filePath) {
  let handle
  try {
    handle = await open(filePath, 'r')
    const buf = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true
    }
    return false
  } catch {
    return true
  } finally {
    await handle?.close?.().catch(() => {})
  }
}

function capOutputBytes(text, maxBytes = MAX_FS_INSPECT_BYTES) {
  const buf = Buffer.from(String(text ?? ''), 'utf8')
  if (buf.byteLength <= maxBytes) return { text: String(text ?? ''), truncated: false }
  const clipped = buf.subarray(0, maxBytes).toString('utf8')
  return {
    text: `${clipped}\n... [đã cắt bớt ở giới hạn ${Math.round(maxBytes / 1024)}KB]`,
    truncated: true,
  }
}

function hasSensitiveFsSegment(targetPath) {
  return String(targetPath ?? '')
    .split(/[\\/]/)
    .some(part => part && part !== '.' && part !== '..' && DSH_SPILL_SENSITIVE_NAME_RE.test(part))
}

async function resolveContainedTarget(
  targetPath,
  rootDir,
  allowedRoots = [],
  {
    op = 'read',
    platform = process.platform,
    readonlyDepRoots = [],
    spillRoot = null,
    spillRoots = [],
    spillSessionIds = null,
    allowDshSpillRead = false,
    tempDir = undefined,
    realpathFn = null,
    lstatFn = null,
  } = {},
) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('executeFsInspect yêu cầu rootDir hợp lệ.')
  }
  const roots = []
  for (const candidateRoot of [rootDir, ...(Array.isArray(allowedRoots) ? allowedRoots : [])]) {
    if (typeof candidateRoot !== 'string' || !candidateRoot.trim()) continue
    const resolved = resolveCrossPlatform(candidateRoot, platform)
    const real = (await canonicalPathAsync(resolved, { realpathFn, platform })) ?? resolved
    roots.push({ resolved, real })
  }
  const depRoots = []
  for (const candidateDep of Array.isArray(readonlyDepRoots) ? readonlyDepRoots : []) {
    if (typeof candidateDep !== 'string' || !candidateDep.trim()) continue
    const resolved = resolveCrossPlatform(candidateDep, platform)
    const real = (await canonicalPathAsync(resolved, { realpathFn, platform })) ?? resolved
    depRoots.push({ resolved, real })
  }
  if (roots.length === 0) throw new Error('Không xác định được thư mục gốc được phép cho mission_fs_inspect.')

  const rawTarget = typeof targetPath === 'string' && targetPath.trim() ? targetPath.trim() : roots[0].real
  if (rawTarget.includes('\0')) throw new Error('Đường dẫn chứa ký tự null không hợp lệ.')
  const cleanRawTarget = stripWinExtendedPrefix(rawTarget)
  const resolvedTarget = isAbsoluteCrossPlatform(cleanRawTarget, platform)
    ? resolveCrossPlatform(cleanRawTarget, platform)
    : resolveCrossPlatform(cleanRawTarget, platform, roots[0].real)

  const matchesList = (list, p) => list.some(r =>
    isPathInsideCrossPlatform(p, r.resolved, { allowEqual: true, platform })
    || isPathInsideCrossPlatform(p, r.real, { allowEqual: true, platform }))

  let lexicalInWorkspace = matchesList(roots, resolvedTarget)
  let lexicalInDep = !lexicalInWorkspace && matchesList(depRoots, resolvedTarget)

  let aliasInWorkspace = false
  let aliasInDep = false
  if (!lexicalInWorkspace && !lexicalInDep && !RAW_TRAVERSAL_SEG_RE.test(cleanRawTarget)) {
    const canonCandidate = await canonicalPathWithMissingTailAsync(resolvedTarget, { realpathFn, platform })
    if (canonCandidate) {
      const inWs = roots.some(r => isPathInsideCrossPlatform(canonCandidate, r.real, { allowEqual: true, platform }))
      const inDep = !inWs && depRoots.some(r => isPathInsideCrossPlatform(canonCandidate, r.real, { allowEqual: true, platform }))
      if (inWs || inDep) {
        let isExtSymlink = false
        try {
          const stCheck = typeof lstatFn === 'function' ? await lstatFn(resolvedTarget) : await lstat(resolvedTarget)
          isExtSymlink = Boolean(stCheck?.isSymbolicLink?.())
        } catch { /* ENOENT handled below */ }
        if (!isExtSymlink) {
          aliasInWorkspace = inWs
          aliasInDep = inDep
        }
      }
    }
  }

  if (!lexicalInWorkspace && !aliasInWorkspace && !lexicalInDep && !aliasInDep) {
    const canCheckSpill = (op === 'read' || op === 'grep')
      && (Boolean(spillRoot)
        || (Array.isArray(spillRoots) && spillRoots.length > 0)
        || Boolean(spillSessionIds && [...spillSessionIds].length > 0)
        || Boolean(allowDshSpillRead))
    if (canCheckSpill) {
      const spillCheck = matchDshSpillFilePath(cleanRawTarget, {
        platform,
        tempDir,
        spillRoot,
        spillRoots,
        allowedSessionIds: spillSessionIds,
        allowAnySession: Boolean(allowDshSpillRead),
        realpathFn,
        lstatFn,
      })
      if (spillCheck.matched) {
        let st
        try {
          st = typeof lstatFn === 'function' ? await lstatFn(resolvedTarget) : await lstat(resolvedTarget)
        } catch (error) {
          if (error?.code === 'ENOENT') {
            throw new Error(`Không tìm thấy đường dẫn "${rawTarget}".`)
          }
          throw error
        }
        if (st.isSymbolicLink()) {
          throw new Error(`Đường dẫn "${rawTarget}" là symlink thoát ra ngoài workspace được phép.`)
        }
        if (!st.isFile()) {
          throw new Error(`Đường dẫn "${rawTarget}" không phải tệp thường trong thư mục spill được phép.`)
        }
        const realTarget = (await canonicalPathAsync(resolvedTarget, { realpathFn, platform })) ?? spillCheck.realPath
        const recheck = matchDshSpillFilePath(realTarget, {
          platform,
          tempDir,
          spillRoot,
          spillRoots,
          allowedSessionIds: spillSessionIds,
          allowAnySession: Boolean(allowDshSpillRead),
          realpathFn,
          lstatFn,
        })
        if (!recheck.matched) {
          throw new Error(`Đường dẫn "${rawTarget}" thoát ra ngoài thư mục spill được phép qua symlink.`)
        }
        return { realTarget, stat: st, rootReal: roots[0].real, roots, isSpillFile: true }
      }
      if (spillCheck.reason === 'symlink' || spillCheck.reason === 'symlink_escape' || spillCheck.reason === 'symlink_or_not_dir') {
        throw new Error(`Đường dẫn "${rawTarget}" là symlink thoát ra ngoài thư mục spill được phép.`)
      }
    }
    throw new Error(`Đường dẫn "${rawTarget}" nằm ngoài thư mục workspace được phép.`)
  }

  if ((lexicalInDep || aliasInDep) && hasSensitiveFsSegment(resolvedTarget)) {
    throw new Error(`Đường dẫn "${rawTarget}" trỏ tới tệp nhạy cảm trong thư mục phụ thuộc.`)
  }

  let st
  try {
    st = typeof lstatFn === 'function' ? await lstatFn(resolvedTarget) : await lstat(resolvedTarget)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`Không tìm thấy đường dẫn "${rawTarget}".`)
    }
    throw error
  }
  const realTarget = (await canonicalPathAsync(resolvedTarget, { realpathFn, platform })) ?? await realpathPromise(resolvedTarget)
  const realInWorkspace = roots.some(r => isPathInsideCrossPlatform(realTarget, r.real, { allowEqual: true, platform }))
  const realInDep = !realInWorkspace && depRoots.some(r => isPathInsideCrossPlatform(realTarget, r.real, { allowEqual: true, platform }))
  if (!realInWorkspace && !realInDep) {
    throw new Error(
      st.isSymbolicLink()
        ? `Đường dẫn "${rawTarget}" là symlink thoát ra ngoài workspace được phép.`
        : `Đường dẫn "${rawTarget}" thoát ra ngoài workspace được phép qua symlink.`,
    )
  }
  if (realInDep && hasSensitiveFsSegment(realTarget)) {
    throw new Error(`Đường dẫn "${rawTarget}" trỏ tới tệp nhạy cảm trong thư mục phụ thuộc.`)
  }
  const targetStat = st.isSymbolicLink()
    ? (typeof lstatFn === 'function' ? await lstatFn(realTarget) : await lstat(realTarget))
    : st
  return { realTarget, stat: targetStat, rootReal: realInDep ? depRoots[0].real : roots[0].real, roots, isSpillFile: false }
}

async function walkFilesPureNode(startDir, rootReal, { maxFiles = 20_000, onFile }) {
  let visited = 0
  const stack = [startDir]
  while (stack.length > 0 && visited < maxFiles) {
    const dir = stack.pop()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    const subdirs = []
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        subdirs.push(full)
      } else if (entry.isFile()) {
        visited++
        const rel = relative(startDir, full).replaceAll('\\', '/')
        const stop = await onFile(full, rel)
        if (stop === true) return
        if (visited >= maxFiles) return
      }
    }
    // Push in reverse so alphabetical order is preserved on pop.
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i])
    }
  }
}

function compileSearchRegex(rawPattern, caseInsensitive = false) {
  let pat = String(rawPattern ?? '')
  let ci = Boolean(caseInsensitive)
  if (pat.startsWith('(?i)')) {
    ci = true
    pat = pat.slice(4)
  }
  try {
    return new RegExp(pat, ci ? 'i' : '')
  } catch (error) {
    throw new Error(`Biểu thức tìm kiếm pattern="${rawPattern}" không hợp lệ: ${error?.message || String(error)}`)
  }
}

const RG_IGNORE_GLOB_ARGS = Object.freeze([
  '--glob=!.git',
  '--glob=!.git/**',
  '--glob=!**/.git/**',
  '--glob=!node_modules',
  '--glob=!node_modules/**',
  '--glob=!**/node_modules/**',
])

function hasIgnoredFsSegment(relPath) {
  const parts = String(relPath ?? '').replaceAll('\\', '/').split('/')
  return parts.some(seg => SKIP_DIRS.has(seg))
}

function stripLeadingDotSlash(p) {
  return String(p ?? '').replace(/^\.[\\/]/, '').replaceAll('\\', '/')
}

/**
 * Pure-Node (zero shell!) filesystem inspector supporting `list`, `glob`,
 * `grep`, and `read`, with optional `systemRgPath` acceleration for `glob`/`grep`
 * and automatic fallback to pure-Node streaming scan.
 */
export async function executeFsInspect({
  op,
  targetPath = undefined,
  rootDir,
  allowedRoots = [],
  readonlyDepRoots = [],
  spillRoot = null,
  spillRoots = [],
  spillSessionIds = null,
  allowDshSpillRead = false,
  pattern = undefined,
  include = undefined,
  caseInsensitive = false,
  offset = 1,
  limit = DEFAULT_FS_READ_LIMIT,
  maxResults = DEFAULT_FS_MAX_RESULTS,
  systemRgPath = null,
  platform = process.platform,
  tempDir = undefined,
  realpathFn = null,
  lstatFn = null,
} = {}) {
  const cleanOp = String(op ?? '').trim()
  if (!['list', 'glob', 'grep', 'read'].includes(cleanOp)) {
    throw new Error(`Thao tác mission_fs_inspect "${cleanOp}" không hợp lệ (hỗ trợ: list, glob, grep, read).`)
  }
  const safeMax = Number.isInteger(maxResults) && maxResults >= 1
    ? Math.min(maxResults, MAX_FS_MAX_RESULTS)
    : DEFAULT_FS_MAX_RESULTS

  const { realTarget, stat: targetStat, rootReal, isSpillFile } = await resolveContainedTarget(targetPath, rootDir, allowedRoots, {
    op: cleanOp,
    platform,
    readonlyDepRoots,
    spillRoot,
    spillRoots,
    spillSessionIds,
    allowDshSpillRead,
    tempDir,
    realpathFn,
    lstatFn,
  })

  if (cleanOp === 'list') {
    if (!targetStat.isDirectory()) {
      throw new Error(
        `op="list" yêu cầu path là thư mục ("${realTarget}" là tệp). `
        + 'Để đọc tệp hãy gọi {"op":"read","path":"<tệp>","offset":1,"limit":200}, hoặc bỏ trống path để liệt kê thư mục gốc.',
      )
    }
    const entries = await readdir(realTarget, { withFileTypes: true })
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    const rows = []
    let truncated = false
    for (const entry of entries) {
      if (rows.length >= safeMax) {
        truncated = true
        break
      }
      if (entry.isDirectory()) {
        rows.push(`${entry.name}/`)
      } else if (entry.isSymbolicLink()) {
        rows.push(`${entry.name}@`)
      } else {
        let sizeStr = ''
        try {
          const st = statSync(join(realTarget, entry.name))
          sizeStr = ` (${st.size} B)`
        } catch { /* ignore */ }
        rows.push(`${entry.name}${sizeStr}`)
      }
    }
    const capped = capOutputBytes(rows.join('\n'))
    return {
      ok: true,
      op: 'list',
      path: realTarget,
      output: capped.text,
      matchesCount: rows.length,
      truncated: truncated || capped.truncated,
      engine: 'node',
    }
  }

  if (cleanOp === 'read') {
    const rawTarget = typeof targetPath === 'string' ? targetPath.trim() : ''
    if (!rawTarget) {
      throw new Error(
        'op="read" yêu cầu tham số path trỏ tới một tệp cụ thể (KHÔNG dùng file_path). '
        + 'Ví dụ: {"op":"read","path":"package.json","offset":1,"limit":200}. Nếu chưa rõ tên tệp, hãy gọi {"op":"list"} hoặc {"op":"glob","pattern":"**/*"}.',
      )
    }
    if (!targetStat.isFile()) {
      throw new Error(
        `op="read" yêu cầu path là tệp thường ("${realTarget}" là thư mục). `
        + 'Hãy gọi {"op":"list","path":"<thư_mục>"} để xem tệp bên trong rồi dùng {"op":"read","path":"<tệp>"}.',
      )
    }
    if (await isBinaryFile(realTarget)) {
      return {
        ok: true,
        op: 'read',
        path: realTarget,
        output: `[Tệp nhị phân (${targetStat.size} bytes) — bỏ qua nội dung văn bản]`,
        matchesCount: 0,
        totalLines: 0,
        truncated: false,
        engine: 'node',
      }
    }
    const raw = await readFile(realTarget, 'utf8')
    const lines = raw.split(/\r?\n/)
    const totalLines = lines.length
    const startLine = Number.isInteger(offset) && offset >= 1 ? offset : 1
    const maxLines = Number.isInteger(limit) && limit >= 1 ? Math.min(limit, MAX_FS_READ_LIMIT) : DEFAULT_FS_READ_LIMIT
    const slice = lines.slice(startLine - 1, startLine - 1 + maxLines)
    const numbered = slice.map((line, idx) => `${startLine + idx}: ${line}`).join('\n')
    const capped = capOutputBytes(numbered)
    const lineTruncated = (startLine - 1 + slice.length) < totalLines
    return {
      ok: true,
      op: 'read',
      path: realTarget,
      output: capped.text,
      matchesCount: slice.length,
      totalLines,
      truncated: lineTruncated || capped.truncated,
      engine: 'node',
    }
  }

  if (cleanOp === 'glob') {
    const cleanPattern = typeof pattern === 'string' && pattern.trim() ? pattern.trim() : '**/*'
    if (!targetStat.isDirectory()) {
      throw new Error(
        `op="glob" yêu cầu path là thư mục ("${realTarget}" là tệp). `
        + 'Hãy truyền thư mục cha (hoặc bỏ trống path để tìm từ gốc workspace), hoặc dùng {"op":"read","path":"<tệp>"} để đọc trực tiếp.',
      )
    }

    // Optional system `rg --files` acceleration with automatic pure-Node fallback.
    if (typeof systemRgPath === 'string' && systemRgPath.trim()) {
      try {
        const rgArgs = [
          '--no-config',
          '--files',
          `--glob=${cleanPattern}`,
          ...RG_IGNORE_GLOB_ARGS,
          '--',
          '.',
        ]
        const { stdout } = await execFileAsync(
          systemRgPath,
          rgArgs,
          execFilePlatformOptions({ cwd: realTarget, timeout: 10_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }, platform),
        )
        const relLines = String(stdout ?? '')
          .split(/\r?\n/)
          .map(s => stripLeadingDotSlash(s.trim()))
          .filter(rel => rel && !hasIgnoredFsSegment(rel))
          .sort()
        const truncatedByCount = relLines.length > safeMax
        const chosen = relLines.slice(0, safeMax)
        const capped = capOutputBytes(chosen.join('\n'))
        return {
          ok: true,
          op: 'glob',
          path: realTarget,
          output: capped.text,
          matchesCount: chosen.length,
          truncated: truncatedByCount || capped.truncated,
          engine: 'rg',
        }
      } catch (error) {
        // Exit code 1 means zero matches in ripgrep; other errors fall back to pure-Node.
        if (error?.code === 1) {
          return {
            ok: true,
            op: 'glob',
            path: realTarget,
            output: '',
            matchesCount: 0,
            truncated: false,
            engine: 'rg',
          }
        }
      }
    }

    const matcher = globToRegExp(cleanPattern, { caseInsensitive: platform === 'win32' })
    const matches = []
    let truncatedByCount = false
    await walkFilesPureNode(realTarget, rootReal, {
      onFile: (_full, rel) => {
        if (!matcher.test(rel)) return false
        if (matches.length >= safeMax) {
          truncatedByCount = true
          return true
        }
        matches.push(rel)
        return false
      },
    })
    const capped = capOutputBytes(matches.join('\n'))
    return {
      ok: true,
      op: 'glob',
      path: realTarget,
      output: capped.text,
      matchesCount: matches.length,
      truncated: truncatedByCount || capped.truncated,
      engine: 'node',
    }
  }

  // op === 'grep'
  const cleanPattern = typeof pattern === 'string' ? pattern : ''
  if (!cleanPattern.trim()) {
    throw new Error(
      'op="grep" yêu cầu tham số pattern (regex) không rỗng. '
      + 'Ví dụ hợp lệ: {"op":"grep","pattern":"createController","path":"src","include":"*.js"}.',
    )
  }
  const regex = compileSearchRegex(cleanPattern, caseInsensitive)
  const cleanInclude = typeof include === 'string' && include.trim() ? include.trim() : null
  if (cleanInclude && (cleanInclude.startsWith('!') || /(?:^|[^\\]),(?![^{}]*\})/u.test(cleanInclude))) {
    throw new Error(
      `Tham số include ("${cleanInclude}") không hợp lệ: chỉ nhận MỘT mẫu glob dương duy nhất (ví dụ "*.js" hoặc "*.{js,ts}"), `
      + 'không dùng phủ định "!" hay danh sách cách dấu phẩy.',
    )
  }

  // Optional system `rg` acceleration with automatic pure-Node fallback.
  if (typeof systemRgPath === 'string' && systemRgPath.trim()) {
    try {
      const effectiveCi = Boolean(caseInsensitive) || cleanPattern.startsWith('(?i)')
      const rgPattern = cleanPattern.startsWith('(?i)') ? cleanPattern.slice(4) : cleanPattern
      const rgCwd = targetStat.isDirectory() ? realTarget : dirname(realTarget)
      const rgTarget = targetStat.isDirectory() ? '.' : basename(realTarget)
      const rgArgs = [
        '--no-config',
        '--line-number',
        '--no-heading',
        '--color=never',
        '--with-filename',
        ...(effectiveCi ? ['-i'] : []),
        ...(cleanInclude ? [`--glob=${cleanInclude}`] : []),
        ...RG_IGNORE_GLOB_ARGS,
        '--',
        rgPattern,
        rgTarget,
      ]
      const { stdout } = await execFileAsync(
        systemRgPath,
        rgArgs,
        execFilePlatformOptions({ cwd: rgCwd, timeout: 10_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }, platform),
      )
      const lines = String(stdout ?? '')
        .split(/\r?\n/)
        .filter(Boolean)
        .map(line => {
          const match = /^(.+?):(\d+):(.*)$/.exec(line)
          if (!match) return { line, filePart: '' }
          const filePart = stripLeadingDotSlash(match[1])
          return { line: `${filePart}:${match[2]}:${match[3]}`, filePart }
        })
        .filter(({ filePart }) => !filePart || !hasIgnoredFsSegment(filePart))
        .map(({ line }) => line)
      const truncatedByCount = lines.length > safeMax
      const chosen = lines.slice(0, safeMax)
      const capped = capOutputBytes(chosen.join('\n'))
      return {
        ok: true,
        op: 'grep',
        path: realTarget,
        output: capped.text,
        matchesCount: chosen.length,
        truncated: truncatedByCount || capped.truncated,
        engine: 'rg',
      }
    } catch (error) {
      if (error?.code === 1) {
        return {
          ok: true,
          op: 'grep',
          path: realTarget,
          output: '',
          matchesCount: 0,
          truncated: false,
          engine: 'rg',
        }
      }
      // Any other error (e.g., EPERM, invalid rg build) falls through to pure-Node.
    }
  }

  const includeRe = cleanInclude ? globToRegExp(cleanInclude, { caseInsensitive: platform === 'win32' }) : null
  const hits = []
  let truncatedByCount = false
  let byteCount = 0

  const scanFile = async (fullPath, relLabel) => {
    if (includeRe && !includeRe.test(relLabel)) return false
    if (await isBinaryFile(fullPath)) return false
    let text
    try {
      const st = statSync(fullPath)
      if (st.size > 4 * 1024 * 1024) return false
      text = await readFile(fullPath, 'utf8')
    } catch {
      return false
    }
    const lines = text.split(/\r?\n/)
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx]
      if (!regex.test(line)) continue
      if (hits.length >= safeMax || byteCount >= MAX_FS_INSPECT_BYTES + 2048) {
        truncatedByCount = true
        return true
      }
      const formatted = `${relLabel}:${idx + 1}:${line.length > 400 ? `${line.slice(0, 400)}…` : line}`
      hits.push(formatted)
      byteCount += Buffer.byteLength(formatted, 'utf8') + 1
    }
    return false
  }

  if (targetStat.isFile()) {
    const label = isSpillFile
      ? basename(realTarget)
      : (relative(rootReal, realTarget).replaceAll('\\', '/') || realTarget)
    await scanFile(realTarget, label)
  } else {
    await walkFilesPureNode(realTarget, rootReal, { onFile: scanFile })
  }

  const capped = capOutputBytes(hits.join('\n'))
  return {
    ok: true,
    op: 'grep',
    path: realTarget,
    output: capped.text,
    matchesCount: hits.length,
    truncated: truncatedByCount || capped.truncated,
    engine: 'node',
  }
}

export function formatEnvironmentDoctorText(report, { fsInspectFallback = 'auto', workspaceProfile = null, hostModuleIdentity = null } = {}) {
  if (!report || typeof report !== 'object') return 'Environment Doctor không khả dụng.'
  const iconOf = status => (status === 'ok' ? '✅' : (status === 'warn' ? '⚠️' : '❌'))
  const fsActive = fsInspectFallback === 'always'
    ? true
    : (fsInspectFallback === 'off' ? false : Boolean(report.needsFsFallback))
  const identityLines = []
  if (hostModuleIdentity && typeof hostModuleIdentity === 'object') {
    if (hostModuleIdentity.ok) {
      identityLines.push('• Host module identity: ✅ dsh-scope + dsh-session nạp từ host install tree (không lệch bản sao).')
    } else {
      identityLines.push('• Host module identity: ❌ PHÁT HIỆN LỆCH BẢN SAO host module — preset tools / projection có thể tắt âm thầm:')
      for (const warning of Array.isArray(hostModuleIdentity.warnings) ? hostModuleIdentity.warnings : []) {
        identityLines.push(`   ↳ ${warning}`)
      }
    }
  }
  const lines = [
    `Mission Pilot Environment Doctor (${report.platform}/${report.arch}) — Trạng thái chung: ${iconOf(report.overall)} ${String(report.overall).toUpperCase()}`,
    `• Git state: ${report.gitState} | Shell: ${report.shellTool ?? 'không rõ'} | mission_fs_inspect fallback: ${fsActive ? 'ACTIVE' : 'off'} (mode=${fsInspectFallback})`,
    ...identityLines,
    ...(workspaceProfile
      ? [`• Workspace Profile: ${workspaceProfile.hasWorkspaceProfile ? `Custom (${workspaceProfile.workspaceName})` : `Inheriting Global Defaults (${workspaceProfile.workspaceName})`}`]
      : []),
    '',
    'Chi tiết kiểm tra:',
  ]
  for (const check of Array.isArray(report.checks) ? report.checks : []) {
    lines.push(`${iconOf(check.status)} ${check.label}: ${check.detail}`)
    if (check.installHint) {
      lines.push(`   ↳ Gợi ý cài đặt/sửa: ${check.installHint}`)
    }
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Deterministic Host Pre-Validation Gate command runner (ADR-0014 Wave 2)
// ---------------------------------------------------------------------------

export const DEFAULT_GATE_COMMAND_TIMEOUT_MS = 120_000
export const MIN_GATE_COMMAND_TIMEOUT_MS = 100
export const MAX_GATE_COMMAND_TIMEOUT_MS = 600_000
export const DEFAULT_GATE_OUTPUT_MAX_BYTES = 24 * 1024
export const MAX_GATE_COMMANDS = 16

const INTERACTIVE_OR_WATCH_SCRIPT_RE = /(?:^|\s)(?:--watch(?:All)?|watch|dev|serve|start|nodemon)(?:\s|$)/i
const NPM_PLACEHOLDER_TEST_RE = /no test specified/i

/**
 * Tail-truncate UTF-8 command output to at most `maxBytes`, keeping the latest
 * lines (failure summaries / stack traces) without splitting multi-byte chars.
 */
export function truncateOutputTail(text, maxBytes = DEFAULT_GATE_OUTPUT_MAX_BYTES) {
  const str = typeof text === 'string' ? text : String(text ?? '')
  const totalBytes = Buffer.byteLength(str, 'utf8')
  const limit = Number.isFinite(Number(maxBytes)) ? Math.max(0, Math.floor(Number(maxBytes))) : DEFAULT_GATE_OUTPUT_MAX_BYTES
  if (totalBytes <= limit) {
    return { text: str, truncated: false, totalBytes, keptBytes: totalBytes }
  }
  if (limit === 0) {
    return { text: '', truncated: true, totalBytes, keptBytes: 0 }
  }
  const buf = Buffer.from(str, 'utf8')
  if (limit < 96) {
    let start = Math.max(0, buf.byteLength - limit)
    while (start < buf.byteLength && (buf[start] & 0xc0) === 0x80) start++
    const out = buf.subarray(start).toString('utf8')
    return { text: out, truncated: true, totalBytes, keptBytes: Buffer.byteLength(out, 'utf8') }
  }
  const placeholderHeader = `...[truncated ${totalBytes} earlier bytes; showing tail]...\n`
  const reserve = Buffer.byteLength(placeholderHeader, 'utf8') + 16
  const tailBudget = Math.max(16, limit - reserve)
  let start = Math.max(0, buf.byteLength - tailBudget)
  while (start < buf.byteLength && (buf[start] & 0xc0) === 0x80) start++
  const tailText = buf.subarray(start).toString('utf8')
  const omitted = start
  const header = `...[truncated ${omitted} earlier bytes; showing last ${Buffer.byteLength(tailText, 'utf8')} bytes]...\n`
  let combined = `${header}${tailText}`
  if (Buffer.byteLength(combined, 'utf8') > limit) {
    const excess = Buffer.byteLength(combined, 'utf8') - limit
    let trimStart = Math.min(buf.byteLength, start + excess)
    while (trimStart < buf.byteLength && (buf[trimStart] & 0xc0) === 0x80) trimStart++
    const trimmedTail = buf.subarray(trimStart).toString('utf8')
    combined = `...[truncated ${trimStart} earlier bytes]...\n${trimmedTail}`
  }
  return {
    text: combined,
    truncated: true,
    totalBytes,
    keptBytes: Buffer.byteLength(combined, 'utf8'),
  }
}

/**
 * Build a clean environment for gate commands on an integration worktree:
 * preserves PATH/runtime vars while stripping inherited `GIT_*` overrides so
 * nested git commands target `cwd` rather than a parent checkout.
 */
export function buildCleanGateEnv(sourceEnv = process.env, platform = process.platform) {
  return buildCleanGitEnv(sourceEnv, platform)
}

/**
 * Auto-detect deterministic verification commands (`typecheck`, `check`, `test`)
 * inside `cwd` when `gate_commands` is configured as `'auto'`.
 */
export function detectProjectGateCommands(
  cwd,
  { existsFn = existsSync, readFileFn = readFileSync } = {},
) {
  if (typeof cwd !== 'string' || !cwd.trim()) return []
  const dir = cwd.trim()
  const detected = []
  const pkgPath = join(dir, 'package.json')
  try {
    if (existsFn(pkgPath)) {
      const pkg = JSON.parse(readFileFn(pkgPath, 'utf8'))
      const scripts = pkg && typeof pkg === 'object' && pkg.scripts && typeof pkg.scripts === 'object'
        ? pkg.scripts
        : {}
      const pm = existsFn(join(dir, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : (existsFn(join(dir, 'yarn.lock'))
          ? 'yarn'
          : (existsFn(join(dir, 'bun.lockb')) || existsFn(join(dir, 'bun.lock')) ? 'bun' : 'npm'))
      const runScript = name => {
        if (name === 'test') return pm === 'npm' ? 'npm test' : `${pm} test`
        return pm === 'yarn' ? `yarn ${name}` : `${pm} run ${name}`
      }
      for (const scriptName of ['typecheck', 'check', 'test']) {
        const rawCmd = typeof scripts[scriptName] === 'string' ? scripts[scriptName].trim() : ''
        if (!rawCmd) continue
        if (scriptName === 'test' && NPM_PLACEHOLDER_TEST_RE.test(rawCmd)) continue
        if (INTERACTIVE_OR_WATCH_SCRIPT_RE.test(rawCmd)) continue
        detected.push(runScript(scriptName))
      }
      return detected.slice(0, MAX_GATE_COMMANDS)
    }
  } catch {
    return []
  }
  try {
    if (existsFn(join(dir, 'Cargo.toml'))) return ['cargo test']
    if (existsFn(join(dir, 'go.mod'))) return ['go test ./...']
    if (existsFn(join(dir, 'pyproject.toml')) || existsFn(join(dir, 'pytest.ini'))) return ['pytest']
  } catch { /* ignore fs errors */ }
  return []
}

function appendBoundedChunk(state, chunk, rollingCapBytes) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8')
  state.totalBytes += buf.byteLength
  if (buf.byteLength === 0) return
  state.chunks.push(buf)
  state.bufferedBytes += buf.byteLength
  while (state.bufferedBytes > rollingCapBytes && state.chunks.length > 1) {
    const dropped = state.chunks.shift()
    state.bufferedBytes -= dropped.byteLength
  }
  if (state.bufferedBytes > rollingCapBytes && state.chunks.length === 1) {
    const only = state.chunks[0]
    state.chunks[0] = only.subarray(only.byteLength - rollingCapBytes)
    state.bufferedBytes = state.chunks[0].byteLength
  }
}

function decodeBoundedTail(state, maxOutputBytes) {
  if (state.totalBytes === 0) {
    return { text: '', truncated: false, totalBytes: 0, keptBytes: 0 }
  }
  const merged = Buffer.concat(state.chunks)
  let start = 0
  while (start < merged.byteLength && (merged[start] & 0xc0) === 0x80) start++
  const rawTail = merged.subarray(start).toString('utf8')
  if (state.totalBytes <= maxOutputBytes) {
    return truncateOutputTail(rawTail, maxOutputBytes)
  }
  const truncatedTail = truncateOutputTail(rawTail, Math.max(64, maxOutputBytes - 96))
  const omitted = Math.max(0, state.totalBytes - Buffer.byteLength(truncatedTail.text, 'utf8'))
  const header = `...[truncated ${omitted} earlier bytes; showing tail]...\n`
  const combined = `${header}${truncatedTail.text}`
  const capped = Buffer.byteLength(combined, 'utf8') > maxOutputBytes
    ? truncateOutputTail(combined, maxOutputBytes).text
    : combined
  return {
    text: capped,
    truncated: true,
    totalBytes: state.totalBytes,
    keptBytes: Buffer.byteLength(capped, 'utf8'),
  }
}

function killSpawnedGateProcess(child, platform) {
  if (!child) return
  try {
    if (platform !== 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
      try { process.kill(-child.pid, 'SIGKILL') } catch { /* ignore group kill */ }
    }
    child.kill('SIGKILL')
  } catch { /* ignore already exited */ }
}

/**
 * Execute one deterministic Host Pre-Validation Gate command inside `cwd`
 * with bounded timeout, process-group cleanup, and UTF-8 tail truncation.
 */
export async function executeGateCommand(
  commandInput,
  {
    cwd,
    timeoutMs = DEFAULT_GATE_COMMAND_TIMEOUT_MS,
    maxOutputBytes = DEFAULT_GATE_OUTPUT_MAX_BYTES,
    env = process.env,
    platform = process.platform,
    signal = undefined,
    spawnFn = null,
    execFn = null,
    now = Date.now,
  } = {},
) {
  const cmdSpec = typeof commandInput === 'string'
    ? { command: commandInput }
    : (commandInput && typeof commandInput === 'object' ? commandInput : {})
  const command = typeof cmdSpec.command === 'string' ? cmdSpec.command.trim() : ''
  const label = typeof cmdSpec.label === 'string' && cmdSpec.label.trim() ? cmdSpec.label.trim() : null
  if (!command || command.includes('\0')) {
    throw new Error('Gate command phải là chuỗi lệnh hợp lệ không rỗng.')
  }
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new Error('executeGateCommand yêu cầu cwd hợp lệ.')
  }
  const rawTimeout = Number(cmdSpec.timeoutMs ?? timeoutMs)
  const effectiveTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.max(MIN_GATE_COMMAND_TIMEOUT_MS, Math.min(MAX_GATE_COMMAND_TIMEOUT_MS, Math.floor(rawTimeout)))
    : DEFAULT_GATE_COMMAND_TIMEOUT_MS
  const outputLimit = Number.isFinite(Number(maxOutputBytes)) && Number(maxOutputBytes) >= 0
    ? Math.floor(Number(maxOutputBytes))
    : DEFAULT_GATE_OUTPUT_MAX_BYTES
  const cleanEnv = buildCleanGateEnv(env, platform)
  const startedAt = now()

  if (signal?.aborted) {
    return {
      command,
      ...(label ? { label } : {}),
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutBytes: 0,
      stderrBytes: 0,
      error: 'Gate command aborted before start',
    }
  }

  if (typeof execFn === 'function') {
    try {
      const res = await execFn(command, {
        cwd: cwd.trim(),
        env: cleanEnv,
        timeout: effectiveTimeoutMs,
        signal,
      })
      const durationMs = Math.max(0, now() - startedAt)
      const timedOut = Boolean(res?.timedOut || res?.killed && res?.signal === 'SIGKILL')
      const aborted = Boolean(res?.aborted || signal?.aborted)
      const exitCode = Number.isInteger(res?.exitCode)
        ? res.exitCode
        : (Number.isInteger(res?.code) ? res.code : (res?.error ? 1 : 0))
      const outTail = truncateOutputTail(res?.stdout ?? '', outputLimit)
      const errTail = truncateOutputTail(res?.stderr ?? '', outputLimit)
      const ok = !timedOut && !aborted && !res?.error && exitCode === 0
      return {
        command,
        ...(label ? { label } : {}),
        ok,
        exitCode,
        signal: res?.signal ?? null,
        timedOut,
        aborted,
        durationMs,
        stdout: outTail.text,
        stderr: errTail.text,
        stdoutTruncated: outTail.truncated,
        stderrTruncated: errTail.truncated,
        stdoutBytes: outTail.totalBytes,
        stderrBytes: errTail.totalBytes,
        error: ok
          ? null
          : (typeof res?.error === 'string' ? res.error : (res?.error?.message ?? (timedOut ? `Command timed out after ${effectiveTimeoutMs}ms` : null))),
      }
    } catch (error) {
      const durationMs = Math.max(0, now() - startedAt)
      const timedOut = Boolean(error?.killed && !signal?.aborted) || /timed?\s*out/i.test(String(error?.message ?? ''))
      const aborted = Boolean(signal?.aborted || error?.name === 'AbortError')
      const exitCode = Number.isInteger(error?.code) ? error.code : null
      const outTail = truncateOutputTail(error?.stdout ?? '', outputLimit)
      const errTail = truncateOutputTail(error?.stderr ?? '', outputLimit)
      return {
        command,
        ...(label ? { label } : {}),
        ok: false,
        exitCode,
        signal: error?.signal ?? null,
        timedOut,
        aborted,
        durationMs,
        stdout: outTail.text,
        stderr: errTail.text,
        stdoutTruncated: outTail.truncated,
        stderrTruncated: errTail.truncated,
        stdoutBytes: outTail.totalBytes,
        stderrBytes: errTail.totalBytes,
        error: timedOut
          ? `Command timed out after ${effectiveTimeoutMs}ms`
          : (aborted ? 'Gate command aborted' : (error?.message || String(error))),
      }
    }
  }

  const doSpawn = typeof spawnFn === 'function' ? spawnFn : spawn
  const rollingCapBytes = Math.max(outputLimit * 2, 64 * 1024)
  const outState = { chunks: [], bufferedBytes: 0, totalBytes: 0 }
  const errState = { chunks: [], bufferedBytes: 0, totalBytes: 0 }

  return new Promise(resolvePromise => {
    let settled = false
    let timedOut = false
    let aborted = false
    let spawnError = null
    let timeoutTimer = null
    let forceSettleTimer = null
    let child = null

    const finish = (exitCode, exitSignal) => {
      if (settled) return
      settled = true
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (forceSettleTimer) clearTimeout(forceSettleTimer)
      signal?.removeEventListener?.('abort', onAbort)
      const durationMs = Math.max(0, now() - startedAt)
      const outTail = decodeBoundedTail(outState, outputLimit)
      const errTail = decodeBoundedTail(errState, outputLimit)
      const ok = !timedOut && !aborted && !spawnError && exitCode === 0
      resolvePromise({
        command,
        ...(label ? { label } : {}),
        ok,
        exitCode: Number.isInteger(exitCode) ? exitCode : null,
        signal: exitSignal ?? null,
        timedOut,
        aborted,
        durationMs,
        stdout: outTail.text,
        stderr: errTail.text,
        stdoutTruncated: outTail.truncated,
        stderrTruncated: errTail.truncated,
        stdoutBytes: outTail.totalBytes,
        stderrBytes: errTail.totalBytes,
        error: spawnError
          ? (spawnError.message || String(spawnError))
          : (timedOut
            ? `Command timed out after ${effectiveTimeoutMs}ms`
            : (aborted ? 'Gate command aborted' : null)),
      })
    }

    const onAbort = () => {
      if (settled) return
      aborted = true
      killSpawnedGateProcess(child, platform)
      forceSettleTimer = setTimeout(() => finish(null, 'SIGKILL'), 300)
      forceSettleTimer.unref?.()
    }

    try {
      if (platform === 'win32') {
        child = doSpawn(command, [], execFilePlatformOptions({
          cwd: cwd.trim(),
          env: cleanEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: true,
        }, platform))
      } else {
        const shellBin = findBinaryOnPath(['bash'], { env: cleanEnv, platform })
          || (existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh')
        child = doSpawn(shellBin, ['-c', command], {
          cwd: cwd.trim(),
          env: cleanEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        })
      }
    } catch (error) {
      spawnError = error
      finish(null, null)
      return
    }

    child.stdout?.on?.('data', chunk => appendBoundedChunk(outState, chunk, rollingCapBytes))
    child.stderr?.on?.('data', chunk => appendBoundedChunk(errState, chunk, rollingCapBytes))
    child.on?.('error', err => {
      spawnError = err
      finish(null, null)
    })
    child.on?.('close', (code, sig) => {
      finish(code, sig)
    })

    signal?.addEventListener?.('abort', onAbort, { once: true })
    timeoutTimer = setTimeout(() => {
      if (settled) return
      timedOut = true
      killSpawnedGateProcess(child, platform)
      forceSettleTimer = setTimeout(() => finish(null, 'SIGKILL'), 300)
      forceSettleTimer.unref?.()
    }, effectiveTimeoutMs)
    timeoutTimer.unref?.()
  })
}
