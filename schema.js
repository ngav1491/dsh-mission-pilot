// Backwards-compatible Schemastery loader shim (ADR-0009, v0.6.0 Phase 1).
//
// The host module locators (`resolveHostModule`, `resolveHostInstallModule`,
// `importHostModule`, `importHostAnchoredModule`, `loadSchemastery`,
// `schemaAnchors`, `validateSchemastery`, `buildDefaultFallbackPaths`,
// `resolveDshInstallRoots`, `resolveSchema`,
// `probeHostModuleIdentity`) now live in `host-adapter.js` — the single
// owner of every DSH host contract. This module re-exports them so existing
// importers (`capabilities.js`, `models.js`, `util.js`, `tools.js`,
// `state.js`, `commands.js`, tests) keep working unchanged, and owns only:
//   - the loaded `schemastery` / `z` runtime singleton (+ default export)
//   - `schemaAnchor` (the anchor that provided schemastery)
//   - `resolveAgentPresetScope(agent)` (via host-anchored `dsh-scope`)
//
// It never installs or downloads anything.
import {
  importHostAnchoredModule,
  importHostModule,
  loadSchemastery,
  resolveDshInstallRoots as resolveDshInstallRootsImpl,
} from './host-adapter.js'

export {
  buildDefaultFallbackPaths,
  DEFAULT_FALLBACK_PATHS,
  importHostAnchoredModule,
  importHostModule,
  loadSchemastery,
  probeHostModuleIdentity,
  resolveHostInstallModule,
  resolveHostModule,
  resolveSchema,
  schemaAnchors,
  validateSchemastery,
} from './host-adapter.js'

const located = loadSchemastery()
export const schemaAnchor = located.anchor
export const schemastery = located.schemastery
export const z = schemastery
export default schemastery

/**
 * Resolve all canonical `@deepseek-ai` dependency roots belonging to both the
 * active profile (`schemaAnchor`) and the running DSH installation
 * (`@deepseek-ai/dsh`, `DSH_INSTALL_DIR`, `argv1`, fallback prefixes).
 * Delegates to `host-adapter.js`, injecting this module's `schemaAnchor`
 * (the anchor that actually provided schemastery).
 */
export function resolveDshInstallRoots(input = {}) {
  return resolveDshInstallRootsImpl(input, schemaAnchor)
}

const dshScope = await importHostAnchoredModule('@deepseek-ai/dsh-scope').catch(() => null)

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
