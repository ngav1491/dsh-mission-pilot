// Locate the Schemastery runtime and DSH host packages owned by the *running*
// DSH installation.
//
// Resolution priority:
// 1. Standard ESM/CJS host resolution (zero anchor walk when DSH's `routeLinked`
//    intercepts packages declared in `peerDependencies`).
// 2. Running Host entry (`argv1`, resolving relative paths against injected `cwd`).
// 3. Explicit environment overrides (`MISSION_SCHEMA_ANCHOR`, `DSH_INSTALL_DIR`,
//    `DSH_PROFILE_DIR`).
// 4. Current working directory, bundle directory, and documented global prefixes.
// It never installs or downloads anything.
import { createRequire } from 'node:module'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, posix, resolve, sep, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
 * @param {{
 *   argv1?: string,
 *   cwd?: string,
 *   moduleDir?: string,
 *   env?: Record<string, string|undefined>,
 *   fallbackPaths?: readonly string[],
 * }} [input]
 * @returns {string[]}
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
 * @param {string} specifier exact package specifier
 * @param {Parameters<typeof schemaAnchors>[0] & { tryStandard?: boolean, standardResolver?: { resolve(id: string): string } }} [input]
 * @returns {{entry: string, anchor: string}}
 * @throws when no candidate resolves the specifier.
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
 * over the plugin's own directory. In repo/test layouts the plugin dir
 * contains a second local copy under `node_modules`; identity-sensitive
 * modules (`@deepseek-ai/dsh-session` private `#appendRecord`,
 * `@deepseek-ai/dsh-scope` Symbol registries) must load the Host's copy or
 * `instanceof`/private dispatch fails against every real Host instance.
 * Falls back to standard anchor resolution when no Host-tree copy resolves.
 * @param {string} specifier exact package specifier
 * @returns {{entry: string, anchor: string}}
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
 * @param {string} specifier exact package specifier
 * @returns {Promise<Record<string, any>>}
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
 * Tries bare ESM `import(specifier)` first (for DSH `routeLinked` via `peerDependencies`),
 * then falls back to Host anchor resolution.
 * @param {string} specifier exact package specifier
 * @returns {Promise<Record<string, any>>}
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
 * @param {Parameters<typeof schemaAnchors>[0] & { tryStandard?: boolean, standardResolver?: { resolve(id: string): string } }} [input]
 * @returns {{entry: string, anchor: string}}
 * @throws when no candidate contains the package.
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
 * @param {Parameters<typeof resolveSchema>[0]} [input]
 * @returns {{entry: string, anchor: string, schemastery: any}}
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

const located = loadSchemastery()
export const schemaAnchor = located.anchor
export const schemastery = located.schemastery
export const z = schemastery
export default schemastery

const dshScope = await importHostModule('@deepseek-ai/dsh-scope').catch(() => null)

/**
 * Resolve the enclosing Preset scope key for a live DSH Agent using
 * `@deepseek-ai/dsh-scope` (`scopeParentOf(scopeOf(agent.ctx))`), or
 * `undefined` when unavailable / unattached.
 * @param {any} agent
 */
export function resolveAgentPresetScope(agent) {
  if (!agent || typeof agent !== 'object') return undefined
  const scopeOfFn = dshScope?.scopeOf
  const scopeParentOfFn = dshScope?.scopeParentOf
  if (typeof scopeParentOfFn !== 'function') return undefined
  let key
  try {
    key = typeof scopeOfFn === 'function' && agent.ctx ? scopeOfFn(agent.ctx) : undefined
  } catch {
    key = undefined
  }
  if (key === undefined) key = agent
  try {
    return scopeParentOfFn(key) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve all canonical `@deepseek-ai` dependency roots belonging to both the
 * active profile (`schemaAnchor`) and the running DSH installation
 * (`@deepseek-ai/dsh`, `DSH_INSTALL_DIR`, `argv1`, fallback prefixes).
 * @param {{
 *   anchor?: string,
 *   schemaAnchor?: string,
 *   installDir?: string|null,
 *   locateDshPackage?: (() => string|null)|null,
 *   existsFn?: (p: string) => boolean,
 *   realpathFn?: (p: string) => string,
 *   exists?: (p: string) => boolean,
 *   realpath?: (p: string) => string,
 *   env?: Record<string, string|undefined>,
 *   execPath?: string,
 *   platform?: string,
 *   argv1?: string,
 *   includeDefaults?: boolean,
 * }} [input]
 * @returns {string[]}
 */
export function resolveDshInstallRoots(input = {}) {
  const opts = input && typeof input === 'object' ? input : {}
  const existsFn = opts.existsFn ?? opts.exists ?? existsSync
  const realpathFn = opts.realpathFn ?? opts.realpath ?? safeRealpath
  const anchorVal = Object.hasOwn(opts, 'anchor')
    ? opts.anchor
    : (Object.hasOwn(opts, 'schemaAnchor') ? opts.schemaAnchor : schemaAnchor)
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
