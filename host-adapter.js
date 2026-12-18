// Mission Pilot — DSH host-adapter seam (ADR-0009, v0.6.0 Phase 1).
//
// SINGLE OWNER of every mechanical `@deepseek-ai/dsh*` host contract:
//   1. Activation pool budgeter + `ACTIVATION_LIMIT_REACHED` backpressure
//      (host pool ceiling 8; Mission ceiling defaults to 6 with headroom).
//   2. Safe `rootOf()` + throw-proof foreign-agent guard wrapper.
//   3. Centralized zero-`steer()` invariant for `outputSchema` children.
//   4. Host-anchored module loading + startup module-identity self-probe
//      (`@deepseek-ai/dsh-scope` / `@deepseek-ai/dsh-session` dual-copy guard).
//   5. Unified volatile-unwrapped config snapshot reads.
//   6. Resumed-child isolation recovery + HMR-overlap registration safety +
//      bounded child disposal helpers.
//   7. Dynamic `tools/change` catalog refresh subscription.
//   8. Host-anchored projection publishing (`plugin:mission-pilot/state`).
//
// This module is a LEAF: it imports only `node:*` builtins. Mission domain
// logic (plans, tasks, policies) stays in `controller.js` and friends;
// `capabilities.js` / `curator.js` never import this module (Option-B seam,
// ADR-0009) — they consume pure descriptors returned by the controller.
import { createRequire } from 'node:module'
import { existsSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, posix, resolve, sep, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------
// 1. Activation pool budgeter (moved verbatim from `activation-budget.js`)
// ---------------------------------------------------------------------------

/** Host per-root activation ceiling (`maxActiveSubagents` default). */
export const HOST_MAX_ACTIVE_SUBAGENTS = 8
/**
 * Mission-side concurrent activation ceiling. Defaults to the host ceiling
 * minus reserved headroom so validators/planning always have slots; callers
 * may configure `<= HOST_MAX_ACTIVE_SUBAGENTS`.
 */
export const DEFAULT_MAX_ACTIVE_CHILDREN = 6
export const MIN_MAX_ACTIVE_CHILDREN = 1
export const MAX_MAX_ACTIVE_CHILDREN = HOST_MAX_ACTIVE_SUBAGENTS
/** Bounded backpressure: total wait for a free activation slot. */
export const ACTIVATION_WAIT_TIMEOUT_MS = 120_000
/** Poll cadence while waiting for a free slot. */
export const ACTIVATION_WAIT_POLL_MS = 250
/** Timed bound after which a stopping-unconfirmed child stops counting. */
export const STOPPING_UNCONFIRMED_BUDGET_MS = 120_000

const ACTIVATION_LIMIT_RE = /activation.*limit|limit reached|ACTIVATION_LIMIT_REACHED/i

export function isActivationLimitError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === 'ACTIVATION_LIMIT_REACHED') return true
  return ACTIVATION_LIMIT_RE.test(String(error.message ?? ''))
}

const DUPLICATE_CHILD_RE = /DUPLICATE_CHILD|already exists/i

/**
 * Whether an error is the host's `DUPLICATE_CHILD` rejection (a persisted
 * or resident child id collision). Used to rotate `childId` defensively on
 * any `startActivation` retry (F-07).
 */
export function isDuplicateChildError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === 'DUPLICATE_CHILD') return true
  return DUPLICATE_CHILD_RE.test(String(error.message ?? ''))
}

/**
 * Create a bounded activation budget with FIFO backpressure.
 * `now`/`sleep` are injectable for deterministic tests.
 */
export function createActivationBudget({
  maxActive = DEFAULT_MAX_ACTIVE_CHILDREN,
  waitTimeoutMs = ACTIVATION_WAIT_TIMEOUT_MS,
  pollMs = ACTIVATION_WAIT_POLL_MS,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const ceiling = Number.isSafeInteger(maxActive)
    ? Math.min(MAX_MAX_ACTIVE_CHILDREN, Math.max(MIN_MAX_ACTIVE_CHILDREN, maxActive))
    : DEFAULT_MAX_ACTIVE_CHILDREN
  const safeWaitTimeoutMs = Number.isSafeInteger(waitTimeoutMs) && waitTimeoutMs > 0
    ? waitTimeoutMs
    : ACTIVATION_WAIT_TIMEOUT_MS
  const safePollMs = Number.isSafeInteger(pollMs) && pollMs > 0 ? pollMs : ACTIVATION_WAIT_POLL_MS
  const held = new Map() // token -> { key, stoppingSince }

  function pruneStopping(nowMs) {
    for (const [token, entry] of held) {
      if (entry.stoppingSince !== null && nowMs - entry.stoppingSince >= STOPPING_UNCONFIRMED_BUDGET_MS) {
        held.delete(token)
      }
    }
  }

  function activeCount() {
    pruneStopping(now())
    return held.size
  }

  function hasCapacity() {
    return activeCount() < ceiling
  }

  function acquire(key = null) {
    pruneStopping(now())
    if (held.size >= ceiling) return null
    const token = randomUUID()
    held.set(token, { key: typeof key === 'string' && key ? key : null, stoppingSince: null })
    return token
  }

  function tryAcquire(key = null) {
    return acquire(key)
  }

  /**
   * Acquire a slot, waiting (bounded) for one to free. Resolves `null` when
   * the wait budget expires or the caller's signal aborts.
   */
  async function acquireWithWait({ key = null, signal = undefined, waitTimeoutMs: waitOverride } = {}) {
    const deadline = now() + (Number.isSafeInteger(waitOverride) && waitOverride >= 0 ? waitOverride : safeWaitTimeoutMs)
    for (;;) {
      if (signal?.aborted) return null
      const token = acquire(key)
      if (token) return token
      if (now() >= deadline) return null
      const remainingMs = deadline - now()
      try {
        await sleep(Math.min(safePollMs, Math.max(1, remainingMs)))
      } catch {
        return null
      }
    }
  }

  function release(token) {
    if (!token) return false
    return held.delete(token)
  }

  /** Keep counting a stopping-unconfirmed child until disposal finishes. */
  function markStopping(token) {
    const entry = held.get(token)
    if (entry && entry.stoppingSince === null) entry.stoppingSince = now()
  }

  function unmarkStopping(token) {
    const entry = held.get(token)
    if (entry) entry.stoppingSince = null
  }

  return {
    ceiling,
    activeCount,
    hasCapacity,
    acquire,
    tryAcquire,
    acquireWithWait,
    release,
    markStopping,
    unmarkStopping,
    get size() { return activeCount() },
  }
}

/**
 * Run `fn` under the activation budget: acquire a slot (bounded wait), call
 * `fn`, and on a host `ACTIVATION_LIMIT_REACHED` rejection release + wait +
 * retry within the same bounded budget instead of failing the spawn.
 */
export async function withActivationBudget(budget, fn, {
  key = null,
  signal = undefined,
  waitTimeoutMs = ACTIVATION_WAIT_TIMEOUT_MS,
  now = Date.now,
  sleep = (ms, sig) => new Promise(resolve => {
    if (sig?.aborted) { resolve(false); return }
    let timer = null
    const onAbort = () => {
      if (timer) { clearTimeout(timer); timer = null }
      resolve(false)
    }
    if (sig) sig.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      timer = null
      if (sig) sig.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
  }),
} = {}) {
  if (!budget || typeof budget.acquireWithWait !== 'function') {
    return fn()
  }
  const token = await budget.acquireWithWait({ key, signal, waitTimeoutMs })
  if (!token) {
    const error = new Error(
      'Mission activation budget exhausted: chờ tối đa '
      + `${Math.round((Number.isSafeInteger(waitTimeoutMs) ? waitTimeoutMs : ACTIVATION_WAIT_TIMEOUT_MS) / 1000)}s `
      + 'vẫn không còn slot kích hoạt subagent nào (đã gồm các child stopping-unconfirmed).',
    )
    error.code = 'MISSION_ACTIVATION_BUDGET_EXHAUSTED'
    throw error
  }
  let activeToken = token
  try {
    return await fn(activeToken)
  } catch (error) {
    if (isActivationLimitError(error)) {
      budget.release(activeToken)
      activeToken = null
      const waitStarted = now()
      const retryToken = await budget.acquireWithWait({ key, signal, waitTimeoutMs })
      if (!retryToken) throw error
      activeToken = retryToken
      // When foreign non-Mission subagents saturate the host pool while
      // Mission holds < ceiling, acquireWithWait resolves immediately in 0ms;
      // yield briefly so the pool has a chance to drain instead of spinning.
      if (now() - waitStarted < 100 && !signal?.aborted) {
        const slept = await sleep(250, signal)
        if (!slept || signal?.aborted) throw error
      }
      return await fn(activeToken)
    }
    throw error
  } finally {
    if (activeToken) budget.release(activeToken)
  }
}

// ---------------------------------------------------------------------------
// 2. Safe `rootOf()` + throw-proof foreign-agent guard wrapper (F-05, F-12)
// ---------------------------------------------------------------------------

/**
 * Safe `subagents.rootOf()` wrapper (F-05/F-12): the real host throws
 * `UNAUTHORIZED` (or worse) for foreign/unattached agents instead of
 * returning `undefined`, so every call site must treat a throw as "not the
 * root" instead of crashing the guard/dispatch path.
 */
export function safeRootOf(subagents, agent) {
  if (!subagents || typeof subagents.rootOf !== 'function' || !agent) return undefined
  try {
    return subagents.rootOf(agent)
  } catch {
    return undefined
  }
}

/** True when `agent` is the exact live tree root (never throws). */
export function isLiveRoot(subagents, agentsService, agent) {
  if (!agent?.session?.id) return false
  try {
    if (agentsService?.get?.(agent.session.id) !== agent) return false
  } catch {
    return false
  }
  return safeRootOf(subagents, agent) === agent
}

/**
 * Wrap a tool-guard predicate so it NEVER throws for foreign agents
 * (fail-open `undefined`), while Mission Lead / tracked children keep
 * strict fail-closed semantics: an unexpected internal error for *our*
 * agents is logged, contained (never rethrown into the global `tools.guard`
 * pipeline where it would break foreign sessions — F-12), and returns a
 * structured denial so `ToolsService.checkGuards()` blocks execution instead
 * of failing open.
 *
 * @param {(exec: any) => any} innerGuard - the real guard implementation
 * @param {{ isOurs?: (agent: any) => boolean, logger?: any }} [opts]
 */
export function wrapForeignSafeGuard(innerGuard, { isOurs, logger } = {}) {
  if (typeof innerGuard !== 'function') return () => undefined
  return function foreignSafeGuard(exec) {
    if (!exec?.agent || !exec?.name) return undefined
    try {
      return innerGuard(exec)
    } catch (error) {
      let ours = false
      try {
        ours = typeof isOurs === 'function' ? Boolean(isOurs(exec.agent)) : false
      } catch { /* foreign classification must never throw */ }
      if (!ours) return undefined
      try {
        logger?.warn?.(`Mission: lỗi nội bộ tools.guard cho agent Mission (đã chứa, fail-closed mặc định): ${error?.message || String(error)}`)
      } catch { /* logging must never break the guard */ }
      return {
        reason: `Mission guard gặp lỗi nội bộ và đã chặn fail-closed (${error?.message || String(error)}).`,
        info: {
          name: 'MissionGuardInternalError',
          code: 'MISSION_GUARD_INTERNAL_ERROR',
        },
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Centralized zero-`steer()` invariant for `outputSchema` children (F-03)
// ---------------------------------------------------------------------------

/**
 * Whether a Mission child may receive `steer()`/`followup()` nudges.
 * Any child spawned with `outputSchema` (Plan Critic, Validators, or any
 * future structured child) is NEVER steerable, whatever its role string.
 * @param {{hasOutputSchema?: boolean, outputSchema?: any, role?: string}} [child]
 */
export function canSteerChild(child) {
  if (!child || typeof child !== 'object') return false
  if (child.hasOutputSchema === true) return false
  if (child.outputSchema !== undefined && child.outputSchema !== null) return false
  // Defensive role fallback for legacy tracked entries without an explicit
  // outputSchema flag: structured roles are never steerable. Plain workers
  // and free-form research children remain steerable by the caller.
  if (child.role === 'planning_critic' || child.role === 'validator') return false
  return true
}

/**
 * Assert (loudly) that `child` may be steered. Throws with
 * `code: 'MISSION_STRUCTURED_CHILD_STEER_BLOCKED'` for structured children —
 * the single enforcement point every steer call site must pass when it
 * wants fail-loud semantics.
 */
export function assertCanSteerChild(child, label = 'child') {
  if (!canSteerChild(child)) {
    const error = new Error(
      `Mission: cấm steer()/followup() vào structured-output child (${label}); `
      + '`structured_output` sẽ bị host từ chối với "Process pending messages before submitting structured output." '
      + 'Hãy dùng `mission:wrapup-notice` (required: true) thay thế.',
    )
    error.code = 'MISSION_STRUCTURED_CHILD_STEER_BLOCKED'
    throw error
  }
  return true
}

/**
 * Safely steer a child: returns `false` (no-op, never throws) when the
 * child is structured or has no `steer()`; otherwise calls `steer()` once
 * with `message` and returns `true`. This is the ONLY sanctioned path for
 * watchdog/soft-wrap-up nudges (F-03).
 */
export function safeSteerChild(childAgent, child, message) {
  if (!message) return false
  if (!canSteerChild(child)) return false
  if (!childAgent || typeof childAgent.steer !== 'function') return false
  try {
    childAgent.steer(message)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// 4. Host-anchored module loading + module-identity self-probe (F-09, F-16)
//    (migrated from `schema.js`; `schema.js` re-exports for compatibility)
// ---------------------------------------------------------------------------

const MODULE = '@deepseek-ai/schemastery'
const DEFAULT_MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * Build default global DSH install fallback directories for the current/target
 * platform, including Windows npm/pnpm global prefixes and `execPath` sibling.
 */
export function buildDefaultFallbackPaths({
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
} = {}) {
  const pathMod = platform === 'win32' ? win32 : posix
  const paths = []
  if (platform === 'win32') {
    const appData = env?.APPDATA || env?.appdata
    const localAppData = env?.LOCALAPPDATA || env?.localappdata
    if (typeof appData === 'string' && appData.trim()) {
      paths.push(win32.join(appData.trim(), 'npm', 'node_modules', '@deepseek-ai', 'dsh'))
    }
    if (typeof localAppData === 'string' && localAppData.trim()) {
      paths.push(win32.join(localAppData.trim(), 'pnpm', 'global', '5', 'node_modules', '@deepseek-ai', 'dsh'))
    }
    if (typeof execPath === 'string' && execPath.trim()) {
      paths.push(win32.join(win32.dirname(execPath.trim()), 'node_modules', '@deepseek-ai', 'dsh'))
    }
  } else {
    paths.push(
      '/usr/lib/node_modules/@deepseek-ai/dsh',
      '/usr/local/lib/node_modules/@deepseek-ai/dsh',
    )
    if (typeof execPath === 'string' && execPath.trim()) {
      paths.push(pathMod.join(pathMod.dirname(execPath.trim()), 'node_modules', '@deepseek-ai', 'dsh'))
    }
  }
  return [...new Set(paths)]
}

export const DEFAULT_FALLBACK_PATHS = Object.freeze(buildDefaultFallbackPaths())

const require = createRequire(import.meta.url)
const hostImports = new Map()

function safeRealpath(path) {
  try { return realpathSync(path) } catch { return resolve(path) }
}

function resolveSeed(value, base) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(base, trimmed)
}

function inferAnchorFromEntry(entry) {
  const marker = `${sep}node_modules${sep}`
  const idx = entry.lastIndexOf(marker)
  if (idx > 0) return entry.slice(0, idx)
  return dirname(entry)
}

function tryStandardResolve(specifier, resolver = require) {
  if (typeof resolver?.resolve !== 'function') return null
  try {
    const entry = resolver.resolve(specifier)
    if (typeof entry === 'string' && entry.length > 0) {
      return { entry, anchor: inferAnchorFromEntry(entry) }
    }
  } catch { /* fall through to Host anchors */ }
  return null
}

function isModuleNotFound(error) {
  return error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND'
}

/** Return `start` and each existing parent directory, nearest first. */
function ancestors(start) {
  const result = []
  let dir = resolve(start)
  for (;;) {
    result.push(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return result
}

/**
 * Validate that a loaded module exposes the expected Schemastery API shape.
 * @param {any} mod
 * @param {string} [source]
 */
export function validateSchemastery(mod, source = MODULE) {
  const candidate = typeof mod?.object === 'function' ? mod : mod?.default
  if (
    typeof candidate?.object !== 'function'
    || typeof candidate?.string !== 'function'
    || typeof candidate?.natural !== 'function'
  ) {
    const error = new Error(
      `Mission đã nạp ${MODULE} từ "${source}" nhưng module không có API Schemastery hợp lệ `
      + `(thiếu object/string/natural). Hãy kiểm tra phiên bản @deepseek-ai/schemastery (>= 3.18.0) `
      + `hoặc đặt MISSION_SCHEMA_ANCHOR trỏ tới bản cài đặt DSH hoàn chỉnh.`,
    )
    error.code = 'MISSION_INVALID_SCHEMASTERY'
    error.source = source
    throw error
  }
  return candidate
}

/**
 * Build the ordered, de-duplicated list of directories whose
 * `node_modules/<MODULE>` should be tried.
 */
export function schemaAnchors(input) {
  const opts = input && typeof input === 'object' ? input : {}
  const baseCwd = typeof opts.cwd === 'string' && opts.cwd.trim() !== ''
    ? resolve(opts.cwd)
    : process.cwd()
  const argv1 = Object.hasOwn(opts, 'argv1') ? opts.argv1 : process.argv[1]
  const moduleDir = Object.hasOwn(opts, 'moduleDir') ? opts.moduleDir : DEFAULT_MODULE_DIR
  const env = Object.hasOwn(opts, 'env')
    ? (opts.env && typeof opts.env === 'object' ? opts.env : {})
    : (process.env ?? {})
  const fallbackPaths = Object.hasOwn(opts, 'fallbackPaths')
    ? (Array.isArray(opts.fallbackPaths) ? opts.fallbackPaths : [])
    : buildDefaultFallbackPaths({
      env,
      execPath: Object.hasOwn(opts, 'execPath') ? opts.execPath : process.execPath,
      platform: Object.hasOwn(opts, 'platform') ? opts.platform : process.platform,
    })

  const seeds = []
  const add = (value, { realpath = false } = {}) => {
    const resolved = resolveSeed(value, baseCwd)
    if (!resolved) return
    seeds.push(realpath ? safeRealpath(resolved) : resolved)
  }

  // 1. Running Host entry first (resolving relative argv1 against injected cwd).
  add(argv1, { realpath: true })
  // 2. Explicit env overrides next for offline tests and unusual launches.
  add(env.MISSION_SCHEMA_ANCHOR)
  add(env.DSH_INSTALL_DIR)
  add(env.DSH_PROFILE_DIR)
  // 3. Working directory, bundle directory, and documented global prefixes.
  add(baseCwd)
  add(moduleDir)
  for (const fallback of fallbackPaths) add(fallback)

  const seen = new Set()
  const anchors = []
  for (const seed of seeds) {
    for (const dir of ancestors(seed)) {
      if (seen.has(dir)) continue
      seen.add(dir)
      anchors.push(dir)
    }
  }
  return anchors
}

/**
 * Resolve any DSH-owned module using standard Host resolution first, then Host anchors.
 */
export function resolveHostModule(specifier, input) {
  if (typeof specifier !== 'string' || !specifier.trim()) {
    const error = new Error('Mission: specifier của host module phải là chuỗi không rỗng.')
    error.code = 'MISSION_INVALID_SPECIFIER'
    throw error
  }
  if (input === undefined || input?.tryStandard === true) {
    const direct = tryStandardResolve(specifier, input?.standardResolver)
    if (direct) return direct
  }
  const anchors = schemaAnchors(input)
  for (const anchor of anchors) {
    try {
      const entry = createRequire(join(anchor, 'noop.js')).resolve(specifier)
      return { entry, anchor }
    } catch { /* try the next anchor */ }
  }
  const error = new Error(
    `Mission không tìm thấy ${specifier}. Hãy chắc chắn DSH đang chạy từ một bản cài đặt hoàn chỉnh `
    + `hoặc đặt MISSION_SCHEMA_ANCHOR trỏ tới thư mục gốc của bản cài đặt DSH. `
    + `Đã thử ${anchors.length} thư mục.`,
  )
  error.code = 'MISSION_HOST_MODULE_NOT_FOUND'
  error.specifier = specifier
  error.anchors = anchors
  throw error
}

/**
 * Resolve a DSH-owned module entry from the *running Host's* install tree,
 * preferring Host-entry anchors (`argv1`, `DSH_INSTALL_DIR`, profile anchors)
 * over the plugin's own directory. Identity-sensitive modules
 * (`@deepseek-ai/dsh-session` private `#appendRecord`, `@deepseek-ai/dsh-scope`
 * Symbol registries) must load the Host's copy or `instanceof`/private
 * dispatch fails against every real Host instance.
 */
export function resolveHostInstallModule(specifier, input) {
  const opts = input && typeof input === 'object' ? input : {}
  const moduleDir = (() => {
    try { return safeRealpath(DEFAULT_MODULE_DIR) } catch { return DEFAULT_MODULE_DIR }
  })()
  const anchors = schemaAnchors(opts)
  const isInside = (entry, dir) => {
    if (!entry || !dir) return false
    const e = (() => { try { return safeRealpath(entry) } catch { return entry } })()
    const d = (() => { try { return safeRealpath(dir) } catch { return dir } })()
    return e === d || e.startsWith(d.endsWith(sep) ? d : d + sep)
  }
  let firstOutside = null
  for (const anchor of anchors) {
    let entry
    try {
      entry = createRequire(join(anchor, 'noop.js')).resolve(specifier)
    } catch { continue }
    if (!isInside(entry, moduleDir)) return { entry, anchor }
    if (!firstOutside) firstOutside = { entry, anchor }
  }
  if (firstOutside) return firstOutside
  return resolveHostModule(specifier, { ...opts, tryStandard: false })
}

/**
 * Import the running Host's own copy of a DSH-owned module (see
 * `resolveHostInstallModule`). Falls back to the standard
 * `importHostModule` path when no Host-tree copy resolves.
 */
export function importHostAnchoredModule(specifier) {
  if (typeof specifier !== 'string' || !specifier.trim()) {
    const error = new Error('Mission: specifier của host module phải là chuỗi không rỗng.')
    error.code = 'MISSION_INVALID_SPECIFIER'
    return Promise.reject(error)
  }
  const cacheKey = `${specifier}::anchored`
  let pending = hostImports.get(cacheKey)
  if (!pending) {
    pending = Promise.resolve()
      .then(() => {
        const { entry } = resolveHostInstallModule(specifier)
        return import(pathToFileURL(entry).href)
      })
      .catch(() => importHostModule(specifier))
      .catch(error => {
        hostImports.delete(cacheKey)
        throw error
      })
    hostImports.set(cacheKey, pending)
  }
  return pending
}

/**
 * Dynamically import and cache a DSH-owned module.
 * Tries bare ESM `import(specifier)` first (for DSH `routeLinked` via
 * `peerDependencies`), then falls back to Host anchor resolution.
 */
export function importHostModule(specifier) {
  if (typeof specifier !== 'string' || !specifier.trim()) {
    const error = new Error('Mission: specifier của host module phải là chuỗi không rỗng.')
    error.code = 'MISSION_INVALID_SPECIFIER'
    return Promise.reject(error)
  }
  let pending = hostImports.get(specifier)
  if (!pending) {
    pending = Promise.resolve()
      .then(() => import(specifier))
      .catch(error => {
        if (!isModuleNotFound(error)) throw error
        const { entry } = resolveHostModule(specifier)
        return import(pathToFileURL(entry).href)
      })
      .catch(error => {
        hostImports.delete(specifier)
        throw error
      })
    hostImports.set(specifier, pending)
  }
  return pending
}

/**
 * Resolve the schema runtime entry and the anchor directory that provided it.
 */
export function resolveSchema(input) {
  if (input === undefined || input?.tryStandard === true) {
    const direct = tryStandardResolve(MODULE, input?.standardResolver)
    if (direct) return direct
  }
  const anchors = schemaAnchors(input)
  for (const anchor of anchors) {
    const manifest = join(anchor, 'node_modules', MODULE, 'package.json')
    if (!existsSync(manifest)) continue
    try {
      const entry = createRequire(join(anchor, 'noop.js')).resolve(MODULE)
      return { entry, anchor }
    } catch { /* try the next anchor */ }
  }
  const error = new Error(
    `Mission không tìm thấy ${MODULE}. Hãy chắc chắn DSH đang chạy từ một bản cài đặt hoàn chỉnh `
    + `hoặc đặt MISSION_SCHEMA_ANCHOR trỏ tới thư mục gốc của bản cài đặt DSH. `
    + `Đã thử ${anchors.length} thư mục.`,
  )
  error.code = 'MISSION_SCHEMA_NOT_FOUND'
  error.specifier = MODULE
  error.anchors = anchors
  throw error
}

/**
 * Resolve, require, and validate the Schemastery runtime.
 */
export function loadSchemastery(input) {
  const located = resolveSchema(input)
  let loaded
  try {
    loaded = require(located.entry)
  } catch (cause) {
    const error = new Error(
      `Mission không thể nạp ${MODULE} từ "${located.entry}": ${cause?.message || String(cause)}`,
      { cause },
    )
    error.code = 'MISSION_SCHEMASTERY_LOAD_FAILED'
    error.entry = located.entry
    throw error
  }
  return {
    ...located,
    schemastery: validateSchemastery(loaded, located.entry),
  }
}

/**
 * Resolve all canonical `@deepseek-ai` dependency roots belonging to both the
 * active profile (`schemaAnchor`) and the running DSH installation.
 */
export function resolveDshInstallRoots(input = {}, schemaAnchorValue = null) {
  const opts = input && typeof input === 'object' ? input : {}
  const existsFn = opts.existsFn ?? opts.exists ?? existsSync
  const realpathFn = opts.realpathFn ?? opts.realpath ?? safeRealpath
  const anchorVal = Object.hasOwn(opts, 'anchor')
    ? opts.anchor
    : (Object.hasOwn(opts, 'schemaAnchor') ? opts.schemaAnchor : schemaAnchorValue)
  const installDir = Object.hasOwn(opts, 'installDir')
    ? opts.installDir
    : (opts.env?.DSH_INSTALL_DIR ?? process.env.DSH_INSTALL_DIR)
  const locateDshPackage = Object.hasOwn(opts, 'locateDshPackage')
    ? opts.locateDshPackage
    : () => {
      try {
        return dirname(resolveHostModule('@deepseek-ai/dsh/package.json').entry)
      } catch {
        return null
      }
    }

  const roots = new Set()
  const addRoot = raw => {
    if (typeof raw !== 'string' || !raw.trim()) return
    const target = raw.trim()
    let real
    try {
      real = realpathFn(target)
    } catch {
      real = resolve(target)
    }
    const nestedDeepseek = join(real, 'node_modules', '@deepseek-ai')
    if (existsFn(nestedDeepseek)) roots.add(nestedDeepseek)
    if (basename(real) === 'dsh' && basename(dirname(real)) === '@deepseek-ai') {
      roots.add(dirname(real))
    } else if (basename(dirname(real)) === '@deepseek-ai' && existsFn(join(real, 'package.json'))) {
      roots.add(dirname(real))
    }
  }

  addRoot(anchorVal)
  addRoot(installDir)
  if (typeof locateDshPackage === 'function') addRoot(locateDshPackage())
  if (opts.includeDefaults === true) {
    const argv1 = Object.hasOwn(opts, 'argv1') ? opts.argv1 : process.argv[1]
    if (typeof argv1 === 'string' && argv1.trim()) {
      for (const dir of ancestors(safeRealpath(argv1.trim()))) {
        if (existsFn(dir)) addRoot(dir)
      }
    }
    const fallbacks = buildDefaultFallbackPaths({
      env: opts.env ?? process.env,
      execPath: opts.execPath ?? process.execPath,
      platform: opts.platform ?? process.platform,
    })
    for (const candidate of fallbacks) {
      if (existsFn(candidate)) addRoot(candidate)
    }
  }
  return [...roots]
}

function isInsideDir(entry, dir) {
  if (!entry || !dir) return false
  const e = safeRealpath(entry)
  const d = safeRealpath(dir)
  return e === d || e.startsWith(d.endsWith(sep) ? d : d + sep)
}

/**
 * Startup module-identity self-probe (F-09/F-16, ADR-0009).
 *
 * `@deepseek-ai/dsh-scope` tags contexts with a module-local
 * `Symbol("dsh.scope")` (NOT `Symbol.for`): a second copy of the module
 * reads a different symbol, so `scopeOf()` silently misses every
 * host-created scope and preset tools vanish. `@deepseek-ai/dsh-session`
 * dispatches `appendPluginRecord` on a module-private `#appendRecord`, so
 * a second copy rejects every real `Session`. Both failures are silent
 * degradations — this probe makes them LOUD.
 *
 * Verifies, using the host-anchored imports:
 *  - `dsh-scope`: `createScope`/`scopeOf`/`scopeParentOf` round-trip on a
 *    synthetic child scope created under a probe parent. A mismatched
 *    copy fails the round-trip (foreign symbol) OR resolves outside the
 *    host install tree.
 *  - `dsh-session`: module loads, exposes `Session` + `appendPluginRecord`,
 *    and its resolved entry lives inside the host install tree.
 *
 * @param {{ ctx?: any, logger?: any, importAnchored?: (spec: string) => Promise<any>,
 *           resolveInstall?: (spec: string) => {entry: string, anchor: string},
 *           moduleDir?: string }} [opts]
 * @returns {Promise<{ ok: boolean, scope: object, session: object, warnings: string[] }>}
 *          Never throws; failures are reported in `warnings` and logged.
 */
export async function probeHostModuleIdentity(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {}
  const importAnchored = typeof options.importAnchored === 'function'
    ? options.importAnchored
    : importHostAnchoredModule
  const resolveInstall = typeof options.resolveInstall === 'function'
    ? options.resolveInstall
    : resolveHostInstallModule
  const moduleDir = typeof options.moduleDir === 'string' && options.moduleDir
    ? options.moduleDir
    : DEFAULT_MODULE_DIR
  const scopeWarnings = []
  const sessionWarnings = []
  const scope = { ok: false, entry: null, foreignSymbol: false, roundTrip: false }
  const session = { ok: false, entry: null, hasAppendPluginRecord: false }

  // --- dsh-scope identity probe -------------------------------------------
  try {
    const located = resolveInstall('@deepseek-ai/dsh-scope')
    scope.entry = located?.entry ?? null
  } catch (error) {
    scopeWarnings.push(`dsh-scope: không resolve được từ host install tree (${error?.message || String(error)})`)
  }
  try {
    const mod = await importAnchored('@deepseek-ai/dsh-scope')
    const { createScope, scopeOf, scopeParentOf } = mod ?? {}
    if (typeof createScope !== 'function' || typeof scopeOf !== 'function' || typeof scopeParentOf !== 'function') {
      scopeWarnings.push('dsh-scope: module thiếu createScope/scopeOf/scopeParentOf (có thể là bản sao sai/phiên bản khác).')
    } else {
      const probeCtx = options.ctx ?? null
      if (probeCtx && typeof probeCtx.plugin === 'function') {
        const parentKey = { probe: 'mission-host-probe-parent' }
        const childKey = { probe: 'mission-host-probe-child' }
        try {
          const parentScope = createScope(probeCtx, parentKey)
          // `createScope(ctx, key, { parent })` binds key -> parent via
          // `bindScopeParent` (WeakMap by key identity); `scopeChainOf`
          // then walks child -> parent. A foreign module copy uses a
          // different `Symbol("dsh.scope")`, so `scopeOf` misses entirely.
          const childScope = createScope(parentScope.ctx, childKey, { parent: parentKey })
          const readBack = scopeOf(childScope.ctx)
          const parent = scopeParentOf(readBack)
          const chain = typeof mod.scopeChainOf === 'function' ? mod.scopeChainOf(readBack) : []
          // `scopeChainOf(key)` = [key, parent, grandparent, …] (self first).
          scope.roundTrip = readBack === childKey && parent === parentKey
            && Array.isArray(chain) && chain[0] === childKey && chain[1] === parentKey
          if (!scope.roundTrip) {
            scope.foreignSymbol = true
            scopeWarnings.push(
              'dsh-scope: createScope/scopeOf round-trip THẤT BẠI — bản sao @deepseek-ai/dsh-scope '
              + 'đang nạp khác với bản sao của Host (Symbol("dsh.scope") là module-local). '
              + 'Preset tools sẽ biến mất âm thầm. Hãy chắc chắn Mission Pilot nạp dsh-scope từ host install tree.',
            )
          }
          try { childScope.dispose?.() } catch { /* ignore */ }
          try { parentScope.dispose?.() } catch { /* ignore */ }
        } catch (error) {
          scopeWarnings.push(`dsh-scope: probe round-trip lỗi (${error?.message || String(error)}).`)
        }
      } else {
        // No live Cordis ctx to mint scopes under: at least prove the
        // module shape + host-tree location.
        scope.roundTrip = false
        scopeWarnings.push('dsh-scope: chưa có Cordis ctx sống để probe createScope/scopeOf round-trip; chỉ kiểm tra hình dạng module + vị trí host-tree.')
      }
    }
  } catch (error) {
    scopeWarnings.push(`dsh-scope: import host-anchored thất bại (${error?.message || String(error)}).`)
  }
  if (scope.entry && isInsideDir(scope.entry, moduleDir)) {
    scopeWarnings.push(
      `dsh-scope: entry "${scope.entry}" nằm TRONG thư mục plugin ("${moduleDir}") — `
      + 'đây là bản sao cục bộ thứ hai, không phải host install tree. Module identity sẽ lệch với Host.',
    )
  }

  // --- dsh-session / dsh-session-store identity probe (DSH 0.2.2 + 0.3.0) ---
  // In DSH >= 0.3.0 (`session-store-package`), `@deepseek-ai/dsh-session` is an
  // interface-only library while `Session` (class) and `appendPluginRecord`
  // live in `@deepseek-ai/dsh-session-store`. Probe `dsh-session-store` first
  // when resolvable and carrying runtime symbols, falling back to `dsh-session`
  // on 0.2.2 hosts and single-specifier test harnesses.
  let sessionSpecifier = '@deepseek-ai/dsh-session'
  let sessionMod = null
  let sessionImportError = null
  try {
    const storeLocated = resolveInstall('@deepseek-ai/dsh-session-store')
    const storeMod = await importAnchored('@deepseek-ai/dsh-session-store')
    if (typeof storeMod?.Session === 'function' || typeof storeMod?.appendPluginRecord === 'function') {
      sessionSpecifier = '@deepseek-ai/dsh-session-store'
      session.entry = storeLocated?.entry ?? null
      sessionMod = storeMod
    }
  } catch {
    /* 0.2.2 host or test harness without dsh-session-store — fall through to dsh-session */
  }
  if (!sessionMod) {
    try {
      const located = resolveInstall('@deepseek-ai/dsh-session')
      session.entry = located?.entry ?? null
    } catch (error) {
      sessionWarnings.push(`dsh-session: không resolve được từ host install tree (${error?.message || String(error)})`)
    }
    try {
      sessionMod = await importAnchored('@deepseek-ai/dsh-session')
    } catch (error) {
      sessionImportError = error
    }
  }
  if (sessionImportError) {
    sessionWarnings.push(`${sessionSpecifier}: import host-anchored thất bại (${sessionImportError?.message || String(sessionImportError)}).`)
  } else {
    session.hasAppendPluginRecord = typeof sessionMod?.appendPluginRecord === 'function'
    if (typeof sessionMod?.Session !== 'function') {
      sessionWarnings.push(`${sessionSpecifier}: module thiếu Session constructor (có thể là bản sao sai/phiên bản khác).`)
    }
    if (!session.hasAppendPluginRecord) {
      sessionWarnings.push(`${sessionSpecifier}: module thiếu appendPluginRecord — projection publishing sẽ tắt âm thầm.`)
    }
  }
  if (session.entry && isInsideDir(session.entry, moduleDir)) {
    sessionWarnings.push(
      `${sessionSpecifier}: entry "${session.entry}" nằm TRONG thư mục plugin ("${moduleDir}") — `
      + 'đây là bản sao cục bộ thứ hai; appendPluginRecord sẽ reject mọi Session thật của Host (T-10).',
    )
  }

  const warnings = [...scopeWarnings, ...sessionWarnings]
  const ok = warnings.length === 0
  scope.ok = scopeWarnings.length === 0 && scope.roundTrip === true
  session.ok = sessionWarnings.length === 0 && session.hasAppendPluginRecord === true && typeof session.entry === 'string'
  if (!ok) {
    try {
      options.logger?.warn?.(
        `Mission host-adapter: module-identity self-probe phát hiện lệch bản sao host module: ${warnings.join(' | ')}`,
      )
    } catch { /* logging must never break startup */ }
  }
  return { ok, scope, session, warnings }
}

// ---------------------------------------------------------------------------
// 5. Unified volatile-unwrapped config snapshot (F-02)
// ---------------------------------------------------------------------------

/**
 * Unwrap one volatile config value (cosmokit ref `{ get() }`) to its plain
 * value. ALL config reads in Mission Pilot must go through this single
 * path — a missed unwrap silently resurrects the 0.4.x "settings ignored"
 * bug class (F-02). Non-ref values pass through unchanged.
 */
export function unwrapVolatileValue(value) {
  return typeof value?.get === 'function' ? value.get() : value
}

/**
 * Read a whole host config object through the unwrapped path: every own
 * enumerable field is passed through `unwrapVolatileValue` (one level —
 * volatile refs wrap top-level fields; nested route/pool objects are plain
 * JSON once unwrapped). `inspect(value)` (e.g. `models.js` `inspectConfig`)
 * may normalize/validate the unwrapped snapshot further.
 */
export function readHostConfigSnapshot(config, inspect) {
  const source = config && typeof config === 'object' ? config : {}
  const unwrapped = {}
  for (const key of Object.keys(source)) {
    unwrapped[key] = unwrapVolatileValue(source[key])
  }
  if (typeof inspect === 'function') return inspect(unwrapped)
  return unwrapped
}

// ---------------------------------------------------------------------------
// 6. HMR-overlap registration safety + bounded child disposal (F-06)
// ---------------------------------------------------------------------------

const DUPLICATE_REGISTRATION_MESSAGE_RE = /already|duplicate|exists|several definitions/i

export function isDuplicateRegistrationError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === 'DUPLICATE_TOOL' || error.code === 'DUPLICATE_COMMAND' || error.code === 'ALREADY_REGISTERED') return true
  if (error.code === 'INVALID_TOOL_COMPOSITION' && /several definitions/i.test(String(error.message ?? ''))) return true
  return DUPLICATE_REGISTRATION_MESSAGE_RE.test(String(error.message ?? ''))
}

const DEFAULT_HMR_RETRY_DELAYS_MS = Object.freeze([25, 75, 200, 500, 1_000, 2_000])

function registerWithHmrRetry({
  registerOnce,
  eventName = null,
  dupMessage,
  failMessage,
  ctx = null,
  logger = null,
  retryDelaysMs = DEFAULT_HMR_RETRY_DELAYS_MS,
}) {
  let realDispose = null
  let disposed = false
  let timer = null
  let unsubChange = null
  let attemptIdx = 0
  const cleanupPending = () => {
    if (timer) { clearTimeout(timer); timer = null }
    if (unsubChange) {
      const u = unsubChange
      unsubChange = null
      try { u() } catch { /* ignore */ }
    }
  }
  const compositeDispose = () => {
    if (disposed) return
    disposed = true
    cleanupPending()
    const fn = realDispose
    realDispose = null
    if (typeof fn === 'function') {
      try { fn() } catch { /* ignore late disposal */ }
    }
  }
  const tryRegisterAgain = () => {
    if (disposed || realDispose) return true
    try {
      realDispose = registerOnce()
      cleanupPending()
      return true
    } catch (err) {
      if (isDuplicateRegistrationError(err)) return false
      cleanupPending()
      try { logger?.warn?.(failMessage(err)) } catch { /* ignore */ }
      return true
    }
  }
  const scheduleTimer = () => {
    if (disposed || realDispose) return
    const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : DEFAULT_HMR_RETRY_DELAYS_MS
    if (attemptIdx >= delays.length) return
    const delay = delays[attemptIdx++]
    if (!Number.isFinite(delay) || delay < 0) return
    timer = setTimeout(() => {
      timer = null
      if (!tryRegisterAgain()) scheduleTimer()
    }, delay)
    timer.unref?.()
  }
  try {
    realDispose = registerOnce()
    return compositeDispose
  } catch (error) {
    if (isDuplicateRegistrationError(error)) {
      try { logger?.warn?.(dupMessage(error)) } catch { /* ignore */ }
      if (eventName && ctx && typeof ctx.on === 'function') {
        try {
          unsubChange = ctx.on(eventName, () => {
            if (!disposed && !realDispose) void tryRegisterAgain()
          })
        } catch { unsubChange = null }
      }
      scheduleTimer()
      return compositeDispose
    }
    throw error
  }
}

/**
 * Register a `/mission` slash command, tolerating a still-mounted old
 * fiber during HMR overlap (F-06). On duplicate registration, schedules
 * bounded retries so once the old fiber finishes unwinding, the surviving
 * fiber reclaims `/mission` instead of leaving the host commandless.
 */
export function registerCommandSafe(ctx, definition, { logger, retryDelaysMs = DEFAULT_HMR_RETRY_DELAYS_MS } = {}) {
  return registerWithHmrRetry({
    registerOnce: () => ctx.commands.register(definition),
    dupMessage: error => `Mission: bỏ qua đăng ký lệnh /mission trùng trong lúc HMR overlap: ${error?.message ?? String(error)}`,
    failMessage: err => `Mission: đăng ký lại lệnh /mission sau HMR overlap thất bại: ${err?.message ?? String(err)}`,
    logger,
    retryDelaysMs,
  })
}

/**
 * Register one model-facing tool, tolerating HMR-overlap duplicates
 * (F-06). On duplicate registration, subscribes to `tools/change` (when
 * `ctx` is supplied) and schedules bounded fallback retries so the surviving
 * fiber claims the tool slot as soon as the disposing fiber unregisters it.
 */
export function registerToolsSafe(toolsService, tool, options, { ctx = null, logger, retryDelaysMs = DEFAULT_HMR_RETRY_DELAYS_MS } = {}) {
  return registerWithHmrRetry({
    registerOnce: () => toolsService.register(tool, options),
    eventName: 'tools/change',
    dupMessage: error => `Mission: bỏ qua đăng ký tool trùng trong lúc HMR overlap: ${tool?.name ?? '(unknown)'} (${error?.message ?? String(error)})`,
    failMessage: err => `Mission: đăng ký lại tool ${tool?.name ?? '(unknown)'} sau HMR overlap thất bại: ${err?.message ?? String(err)}`,
    ctx,
    logger,
    retryDelaysMs,
  })
}

/**
 * Include a composable per-Agent tool registry on `ctx.tools` (DSH >= 0.3.0
 * `tool-registry-roots`), tolerating HMR mount-overlap conflicts (`ToolCompositionError:
 * tool "..." has several definitions`). On duplicate conflict, retries via
 * `tools/change` + bounded timers so the surviving fiber reclaims all Mission
 * tools immediately when the disposing fiber unwinds.
 */
export function registerToolRegistrySafe(toolsService, registry, { ctx = null, logger, retryDelaysMs = DEFAULT_HMR_RETRY_DELAYS_MS } = {}) {
  return registerWithHmrRetry({
    registerOnce: () => toolsService.include(registry),
    eventName: 'tools/change',
    dupMessage: error => `Mission: bỏ qua đăng ký tool registry trùng trong lúc HMR overlap (${error?.message ?? String(error)})`,
    failMessage: err => `Mission: đăng ký lại tool registry sau HMR overlap thất bại: ${err?.message ?? String(err)}`,
    ctx,
    logger,
    retryDelaysMs,
  })
}

/**
 * Register one global system prompt `section` or `context` entry,
 * tolerating HMR-overlap duplicates (F-06). Subscribes to `system-prompt/change`
 * and schedules bounded fallback retries so the surviving fiber reclaims
 * `mission:policy` / `mission:state` immediately when the old fiber unwinds.
 */
export function registerPromptEntrySafe(systemPromptService, kind, entry, { ctx = null, logger, retryDelaysMs = DEFAULT_HMR_RETRY_DELAYS_MS } = {}) {
  if (kind !== 'section' && kind !== 'context') {
    throw new TypeError(`registerPromptEntrySafe: unsupported kind "${String(kind)}"`)
  }
  const entryName = entry?.name ?? '(unknown)'
  return registerWithHmrRetry({
    registerOnce: () => systemPromptService[kind](entry),
    eventName: 'system-prompt/change',
    dupMessage: error => `Mission: bỏ qua đăng ký prompt ${kind} trùng "${entryName}" trong lúc HMR overlap (${error?.message ?? String(error)})`,
    failMessage: err => `Mission: đăng ký lại prompt ${kind} "${entryName}" sau HMR overlap thất bại: ${err?.message ?? String(err)}`,
    ctx,
    logger,
    retryDelaysMs,
  })
}

/**
 * Dispose one child activation with a hard time bound (F-06): races
 * `activation.dispose()` against `graceMs`, interrupts via the subagents
 * service on timeout, and ALWAYS resolves (never rejects/hangs) with
 * `{ outcome: 'disposed' | 'stopping-unconfirmed', ... }` so controller
 * teardown can proceed while the child's host slot stays accounted by the
 * activation budget (`stopping-unconfirmed`).
 */
export async function disposeChildBounded(activation, { graceMs = 15_000, subagents = null, childId = null, logger = null, now = Date.now } = {}) {
  const safeGraceMs = Number.isSafeInteger(graceMs) && graceMs > 0 ? graceMs : 15_000
  if (!activation || typeof activation.dispose !== 'function') {
    return { outcome: 'disposed', childId: childId ?? activation?.childId ?? null }
  }
  const startedAt = now()
  let timer = null
  const timedOut = new Promise(resolve => {
    timer = setTimeout(() => resolve('timeout'), safeGraceMs)
    timer.unref?.()
  })
  const disposal = Promise.resolve()
    .then(() => activation.dispose())
    .then(() => 'disposed', error => ({ error }))
  const winner = await Promise.race([disposal, timedOut])
  if (timer) clearTimeout(timer)
  if (winner === 'disposed') {
    return { outcome: 'disposed', childId: childId ?? activation.childId ?? null, elapsedMs: now() - startedAt }
  }
  if (winner === 'timeout') {
    try { logger?.warn?.(`Mission: activation.dispose() vượt quá ${safeGraceMs}ms cho subagent ${childId ?? activation.childId ?? 'unknown'}.`) } catch { /* ignore */ }
    const targetId = childId ?? activation.childId ?? null
    if (targetId && subagents && typeof subagents.interrupt === 'function') {
      try { subagents.interrupt(targetId, { kind: 'user' }) } catch { /* best-effort */ }
    }
    return { outcome: 'stopping-unconfirmed', childId: targetId, elapsedMs: now() - startedAt }
  }
  // dispose() itself rejected within grace: contained as stopping-unconfirmed
  // so teardown never wedges on one bad child.
  return {
    outcome: 'stopping-unconfirmed',
    childId: childId ?? activation.childId ?? null,
    elapsedMs: now() - startedAt,
    error: winner?.error ?? null,
  }
}

// ---------------------------------------------------------------------------
// 7. Dynamic `tools/change` catalog refresh subscription (F-18)
// ---------------------------------------------------------------------------

/**
 * Subscribe to the host `tools/change` event (emitted on every tool-layer
 * mutation — MCP connect/disconnect, plugin load/unload) with debounce.
 * `onToolsChanged` is invoked (debounced, errors contained) so the caller
 * can refresh the capability catalog and re-apply Lead restriction.
 *
 * Works with any Cordis-like ctx exposing `.on(event, fn)` returning a
 * disposer (or `undefined`). Returns an unsubscribe function.
 */
export function subscribeToolsChange(ctx, onToolsChanged, { debounceMs = 150, inFlightTimeoutMs = 30_000, logger = null } = {}) {
  if (!ctx || typeof ctx.on !== 'function' || typeof onToolsChanged !== 'function') return () => {}
  const safeDebounceMs = Number.isSafeInteger(debounceMs) && debounceMs >= 0 ? debounceMs : 150
  const safeInFlightTimeoutMs = Number.isSafeInteger(inFlightTimeoutMs) && inFlightTimeoutMs >= 0 ? inFlightTimeoutMs : 30_000
  let timer = null
  let inFlightTimer = null
  let disposed = false
  // Coalescing state: while a refresh is in flight, further `tools/change`
  // events (including the ones emitted by the refresh's own
  // `tools.restrict()` calls) collapse into exactly ONE trailing run.
  // A bounded `inFlightTimeoutMs` guarantees a hung async callback (e.g.,
  // hung MCP/skills provider) can never wedge `inFlight` permanently.
  let inFlight = false
  let trailing = false
  let activeRunId = 0
  const clearInFlightTimer = () => {
    if (inFlightTimer) {
      clearTimeout(inFlightTimer)
      inFlightTimer = null
    }
  }
  const settleFor = runId => {
    if (runId !== activeRunId) return
    clearInFlightTimer()
    inFlight = false
    if (disposed) {
      trailing = false
      return
    }
    if (trailing) {
      trailing = false
      schedule()
    }
  }
  const run = () => {
    if (disposed || inFlight) return
    inFlight = true
    const runId = ++activeRunId
    let result
    try {
      result = onToolsChanged()
    } catch (error) {
      try { logger?.warn?.(`Mission: tools/change refresh lỗi: ${error?.message || String(error)}`) } catch { /* ignore */ }
      settleFor(runId)
      return
    }
    if (result && typeof result.then === 'function') {
      if (safeInFlightTimeoutMs > 0) {
        clearInFlightTimer()
        inFlightTimer = setTimeout(() => {
          inFlightTimer = null
          if (runId !== activeRunId || !inFlight) return
          try { logger?.warn?.(`Mission: tools/change refresh quá hạn ${safeInFlightTimeoutMs}ms; tự giải phóng cờ inFlight.`) } catch { /* ignore */ }
          settleFor(runId)
        }, safeInFlightTimeoutMs)
        inFlightTimer.unref?.()
      }
      result.then(
        () => settleFor(runId),
        error => {
          try { logger?.warn?.(`Mission: tools/change refresh lỗi: ${error?.message || String(error)}`) } catch { /* ignore */ }
          settleFor(runId)
        },
      )
    } else {
      settleFor(runId)
    }
  }
  const schedule = () => {
    if (disposed) return
    if (inFlight) {
      trailing = true
      return
    }
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      run()
    }, safeDebounceMs)
    timer.unref?.()
  }
  let disposeListener = null
  try {
    disposeListener = ctx.on('tools/change', () => {
      if (disposed) return
      schedule()
    })
  } catch {
    return () => {}
  }
  return () => {
    disposed = true
    trailing = false
    activeRunId++
    clearInFlightTimer()
    if (timer) { clearTimeout(timer); timer = null }
    try { disposeListener?.() } catch { /* ignore late disposal */ }
  }
}

// ---------------------------------------------------------------------------
// 8. Host-anchored projection publishing (F-16 via T-10 root-cause fix)
// ---------------------------------------------------------------------------

/**
 * Publish one durable projection record through the host-anchored
 * `@deepseek-ai/dsh-session` copy. `appendPluginRecord` dispatches on a
 * module-private `#appendRecord`, so a second plugin-local copy rejects
 * every real Session — the anchored copy is tried FIRST (directly, never
 * gated on `instanceof`), then the session-method fallback (mocks).
 * All failures are swallowed by design: projection is a live-sync mirror,
 * durable file state remains the source of truth.
 *
 * @param {{ sessionHost?: any }} deps - lazily loaded host-anchored session module
 * @param {any} session
 * @param {string} recordType
 * @param {any} view
 * @returns {boolean} true when a publish path accepted the record
 */
export function publishHostProjectionRecord({ sessionHost } = {}, session, recordType, view) {
  if (!session || !recordType) return false
  try {
    if (typeof sessionHost?.appendPluginRecord === 'function') {
      sessionHost.appendPluginRecord(session, recordType, view)
      return true
    }
  } catch {
    /* fall through to the session-method fallback below */
  }
  try {
    if (typeof session?.appendPluginRecord === 'function') {
      session.appendPluginRecord(recordType, view)
      return true
    }
  } catch {
    /* Ignore projection append when session is mock, unentered, or reentering publication. */
  }
  return false
}

/**
 * Lazily load (once) the host-anchored `@deepseek-ai/dsh-session-store` (DSH >= 0.3.0)
 * or `@deepseek-ai/dsh-session` (DSH 0.2.2) module for projection publishing.
 * Resolves `null` when unavailable — publishing then falls back to the
 * session-method path only.
 */
let cachedSessionHostPromise = null
export function loadHostSessionModule() {
  if (!cachedSessionHostPromise) {
    let specifier = '@deepseek-ai/dsh-session'
    try {
      if (resolveHostInstallModule('@deepseek-ai/dsh-session-store')?.entry) {
        specifier = '@deepseek-ai/dsh-session-store'
      }
    } catch {
      specifier = '@deepseek-ai/dsh-session'
    }
    cachedSessionHostPromise = importHostAnchoredModule(specifier).catch(() => null)
  }
  return cachedSessionHostPromise
}
