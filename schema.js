// Locate the Schemastery runtime and DSH host packages owned by the *running*
// DSH installation.
//
// A user bundle installed from a directory is linked into the profile, not
// copied under it, and DSH launches Node with default symlink resolution, so a
// bare `import '@deepseek-ai/schemastery'` inside this package does not resolve
// through the profile. DSH_INSTALL_DIR is only injected into tool-shell
// environments, never into the Host process. This resolver therefore walks the
// real anchors a running Host provably has: its CLI entry (process.argv[1]),
// the working directory, the bundle's own directory, and the documented global
// prefixes. It never installs or downloads anything.
import { createRequire } from 'node:module'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const MODULE = '@deepseek-ai/schemastery'
const require = createRequire(import.meta.url)
const hostImports = new Map()

function safeRealpath(path) {
  try { return realpathSync(path) } catch { return resolve(path) }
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
 * Build the ordered, de-duplicated list of directories whose
 * `node_modules/<MODULE>` should be tried.
 * @param {{argv1?: string, cwd?: string, moduleDir?: string, env?: Record<string, string|undefined>}} [input]
 * @returns {string[]}
 */
export function schemaAnchors({ argv1 = process.argv[1], cwd = process.cwd(), moduleDir = dirname(fileURLToPath(import.meta.url)), env = process.env } = {}) {
  const seeds = []
  const add = (value, base) => {
    if (typeof value !== 'string' || value.trim() === '') return
    seeds.push(isAbsolute(value) ? value : join(base, value))
  }
  // An explicit override wins for offline tests and unusual launches.
  add(env.MISSION_SCHEMA_ANCHOR, cwd)
  add(env.DSH_INSTALL_DIR, cwd)
  add(env.DSH_PROFILE_DIR, cwd)
  if (typeof argv1 === 'string' && argv1 !== '') add(safeRealpath(argv1), cwd)
  add(cwd, cwd)
  add(moduleDir, cwd)
  add('/usr/lib/node_modules/@deepseek-ai/dsh', cwd)
  add('/usr/local/lib/node_modules/@deepseek-ai/dsh', cwd)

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
 * Resolve any DSH-owned module from the same Host anchors.
 * @param {string} specifier exact package specifier
 * @param {Parameters<typeof schemaAnchors>[0]} [input]
 * @returns {{entry: string, anchor: string}}
 * @throws when no candidate resolves the specifier.
 */
export function resolveHostModule(specifier, input) {
  const anchors = schemaAnchors(input)
  for (const anchor of anchors) {
    try {
      const entry = createRequire(join(anchor, 'noop.js')).resolve(specifier)
      return { entry, anchor }
    } catch { /* try the next anchor */ }
  }
  throw new Error(
    `Mission không tìm thấy ${specifier}. Hãy chắc chắn DSH đang chạy từ một bản cài đặt hoàn chỉnh `
    + `hoặc đặt MISSION_SCHEMA_ANCHOR trỏ tới thư mục gốc của bản cài đặt DSH. `
    + `Đã thử ${anchors.length} thư mục.`,
  )
}

/**
 * Dynamically import and cache a DSH-owned module resolved from Host anchors.
 * @param {string} specifier exact package specifier
 * @returns {Promise<Record<string, any>>}
 */
export function importHostModule(specifier) {
  let pending = hostImports.get(specifier)
  if (!pending) {
    pending = Promise.resolve().then(() => {
      const { entry } = resolveHostModule(specifier)
      return import(pathToFileURL(entry).href)
    }).catch(error => {
      hostImports.delete(specifier)
      throw error
    })
    hostImports.set(specifier, pending)
  }
  return pending
}

/**
 * Resolve the schema runtime entry and the anchor directory that provided it.
 * @param {Parameters<typeof schemaAnchors>[0]} [input]
 * @returns {{entry: string, anchor: string}}
 * @throws when no candidate contains the package.
 */
export function resolveSchema(input) {
  const anchors = schemaAnchors(input)
  for (const anchor of anchors) {
    const manifest = join(anchor, 'node_modules', MODULE, 'package.json')
    if (!existsSync(manifest)) continue
    try {
      const entry = createRequire(join(anchor, 'noop.js')).resolve(MODULE)
      return { entry, anchor }
    } catch { /* try the next anchor */ }
  }
  throw new Error(
    `Mission không tìm thấy ${MODULE}. Hãy chắc chắn DSH đang chạy từ một bản cài đặt hoàn chỉnh `
    + `hoặc đặt MISSION_SCHEMA_ANCHOR trỏ tới thư mục gốc của bản cài đặt DSH. `
    + `Đã thử ${anchors.length} thư mục.`,
  )
}

const located = resolveSchema()
export const schemaAnchor = located.anchor
export const schemastery = require(located.entry)
export default schemastery
