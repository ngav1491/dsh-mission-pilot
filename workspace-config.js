// Per-project Workspace Model & Settings profiles (0.4.3).
//
// Invariants (FEATURE-REGISTRY Rule R5):
// - Persists EXCLUSIVELY in `$DSH_HOME/storages/mission-pilot/workspace-profiles.json`,
//   NEVER inside `<repo>` or any client-supplied host path.
// - Keyed by `normalizePathCrossPlatform(canonicalWorkspaceRoot)`.
// - Overrides are validated via `models.js` (`inspectConfig`/`normalizeConfig`)
//   and restricted strictly to `ALLOWED_WORKSPACE_OVERRIDE_KEYS`.
// - Writes are atomic via `atomicWriteSyncSafe` (`0o600` file, `0o700` dir).
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { inspectConfig, normalizeConfig, normalizeGateCommands } from './models.js'
import { atomicWriteSyncSafe, isAbsoluteCrossPlatform, normalizePathCrossPlatform } from './platform.js'
import { isPlainObject } from './util.js'

export const WORKSPACE_PROFILES_FILE = 'workspace-profiles.json'
export const WORKSPACE_PROFILES_VERSION = 1

export const ALLOWED_WORKSPACE_OVERRIDE_KEYS = Object.freeze([
  'lead',
  'worker',
  'workerPool',
  'workerPoolMode',
  'validator',
  'validatorMode',
  'advisor',
  'planCritic',
  'scrutinyValidator',
  'userTestingValidator',
  'maxWorkers',
  'workerSoftWrapUpLeadMs',
  'maxValidationRounds',
  'validationBudgetScope',
  'enforceSessionModelPolicy',
  'toolIsolation',
  'leadAutoApproveSensitive',
  'capabilityCurator',
  'repoMirrorMode',
  'repoMirrorMaxKeep',
  'fsInspectFallback',
  'planningDepth',
  'advisorMode',
  'planCriticMode',
  'maxAdvisorRounds',
  'maxPlanCriticRounds',
  'advisorLenses',
  'planningMcpGroups',
  'gateCommands',
])

const ALLOWED_OVERRIDE_SET = new Set(ALLOWED_WORKSPACE_OVERRIDE_KEYS)
const ROUTE_KEYS = new Set(['lead', 'worker', 'validator', 'advisor', 'planCritic', 'scrutinyValidator', 'userTestingValidator'])
const OVERRIDE_PAIRED_ALIASES = [
  ['advisor', 'planCritic'],
  ['advisorMode', 'planCriticMode'],
  ['maxAdvisorRounds', 'maxPlanCriticRounds'],
]
const DIR_MODE = 0o700
const FILE_MODE = 0o600

/**
 * Canonicalize an absolute workspace root path (resolving symlinks when the
 * directory exists on disk). Returns `null` for non-absolute or invalid input.
 */
export function canonicalizeWorkspaceRoot(workspaceRoot, platform = process.platform) {
  if (typeof workspaceRoot !== 'string') return null
  const trimmed = workspaceRoot.trim()
  if (!trimmed || trimmed.includes('\0') || /[\x00-\x1f]/.test(trimmed)) return null
  if (!isAbsoluteCrossPlatform(trimmed, platform)) return null
  if (platform === process.platform) {
    try {
      return realpathSync(trimmed)
    } catch {
      return resolve(trimmed)
    }
  }
  return trimmed
}

/** Canonical lookup key for a workspace root inside `workspace-profiles.json`. */
export function workspaceProfileKey(workspaceRoot, platform = process.platform) {
  const canonical = canonicalizeWorkspaceRoot(workspaceRoot, platform)
  if (!canonical) return null
  const key = normalizePathCrossPlatform(canonical, platform)
  return key || null
}

/** Human-readable short project name derived from a canonical workspace root. */
export function workspaceDisplayName(workspaceRoot, platform = process.platform) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return ''
  const norm = normalizePathCrossPlatform(workspaceRoot, platform)
  const parts = norm.split('/').filter(Boolean)
  if (parts.length > 0) return parts[parts.length - 1]
  return basename(workspaceRoot) || workspaceRoot
}

/**
 * Strictly validate a partial per-project override object against
 * `ALLOWED_WORKSPACE_OVERRIDE_KEYS` and `models.js` (`inspectConfig` + `normalizeConfig`).
 *
 * Empty route objects (`{}`) are allowed so a project can explicitly override a
 * global role route back to "inherit Lead / session". Partial routes (e.g. only
 * `provider` without `model`) are rejected.
 */
export function validateWorkspaceOverrides(rawOverrides) {
  if (rawOverrides === undefined || rawOverrides === null) return {}
  if (!isPlainObject(rawOverrides)) {
    throw new Error('workspace overrides must be a plain object')
  }
  const candidate = {}
  const presentKeys = []
  for (const [rawKey, value] of Object.entries(rawOverrides)) {
    if (value === undefined) continue
    if (rawKey === 'gate_commands') {
      candidate.gate_commands = value
      if (!Object.hasOwn(rawOverrides, 'gateCommands') || rawOverrides.gateCommands === undefined) {
        if (!presentKeys.includes('gateCommands')) presentKeys.push('gateCommands')
      }
      continue
    }
    const key = rawKey
    if (!ALLOWED_OVERRIDE_SET.has(key)) {
      throw new Error(`Workspace override field "${key}" is not allowed`)
    }
    if (ROUTE_KEYS.has(key) && value === null) {
      candidate[key] = {}
      presentKeys.push(key)
      continue
    }
    candidate[key] = value
    presentKeys.push(key)
  }
  if (presentKeys.length === 0) return {}

  // Structural + bounds validation via models.js
  const inspected = inspectConfig(candidate)
  // Reject partial routes (e.g. provider without model) via normalizeConfig
  normalizeConfig(candidate)

  const validated = {}
  for (const key of presentKeys) {
    if (ROUTE_KEYS.has(key)) {
      validated[key] = { ...inspected[key] }
    } else if (key === 'workerPool') {
      validated[key] = inspected.workerPool.map(tier => ({ ...tier }))
    } else if (key === 'planningMcpGroups') {
      validated[key] = [...inspected.planningMcpGroups]
    } else if (key === 'advisorLenses') {
      validated[key] = Array.isArray(inspected.advisorLenses) ? [...inspected.advisorLenses] : inspected.advisorLenses
    } else if (key === 'gateCommands') {
      validated[key] = inspected.gateCommands.map(item => (typeof item === 'string' ? item : { ...item }))
    } else {
      validated[key] = inspected[key]
    }
  }
  return validated
}

/**
 * Merge a validated global Mission config with optional per-project overrides,
 * returning a complete inspected config snapshot (2-tier: Workspace -> Global).
 */
export function mergeWorkspaceConfig(globalConfig = {}, overrides = null) {
  const base = inspectConfig(globalConfig ?? {})
  if (!overrides || !isPlainObject(overrides)) return base
  const cleanOverrides = validateWorkspaceOverrides(overrides)
  if (Object.keys(cleanOverrides).length === 0) return base
  const merged = { ...base }
  for (const [key, value] of Object.entries(cleanOverrides)) {
    merged[key] = value
  }
  // Keep canonical/legacy advisor <-> planCritic overrides synchronized when
  // a workspace overrides only one member of the pair.
  for (const [canonicalKey, legacyKey] of OVERRIDE_PAIRED_ALIASES) {
    const hasCanonical = Object.hasOwn(cleanOverrides, canonicalKey)
    const hasLegacy = Object.hasOwn(cleanOverrides, legacyKey)
    if (hasCanonical && !hasLegacy) {
      merged[legacyKey] = ROUTE_KEYS.has(canonicalKey)
        ? { ...cleanOverrides[canonicalKey] }
        : cleanOverrides[canonicalKey]
    } else if (hasLegacy && !hasCanonical) {
      merged[canonicalKey] = ROUTE_KEYS.has(legacyKey)
        ? { ...cleanOverrides[legacyKey] }
        : cleanOverrides[legacyKey]
    }
  }
  return inspectConfig(merged)
}

/**
 * Detect default Host Pre-Validation Gate commands from a workspace root
 * without running any shell commands. Returns normalized gate entries.
 */
export function detectWorkspaceGateCommands(workspaceRoot) {
  const canonical = canonicalizeWorkspaceRoot(workspaceRoot)
  if (!canonical) return []
  const commands = []
  const pkgPath = join(canonical, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      const scripts = isPlainObject(pkg?.scripts) ? pkg.scripts : null
      if (scripts) {
        if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim()) {
          commands.push({ command: 'npm run typecheck', label: 'typecheck' })
        }
        if (typeof scripts.test === 'string' && scripts.test.trim() && !/no test specified/i.test(scripts.test)) {
          commands.push({ command: 'npm test', label: 'test' })
        }
      }
    } catch {
      /* Ignore unreadable/malformed package.json during optional gate auto-detect. */
    }
  }
  if (existsSync(join(canonical, 'Cargo.toml'))) {
    commands.push({ command: 'cargo test', label: 'cargo test' })
  }
  if (existsSync(join(canonical, 'go.mod'))) {
    commands.push({ command: 'go test ./...', label: 'go test' })
  }
  if (existsSync(join(canonical, 'pyproject.toml')) || existsSync(join(canonical, 'pytest.ini'))) {
    commands.push({ command: 'pytest', label: 'pytest' })
  }
  return normalizeGateCommands(commands)
}

/**
 * Resolve effective Host Pre-Validation Gate commands from merged config
 * (`gateCommands` / `gate_commands`), falling back optionally to workspace
 * auto-detection when `gateCommands` is empty.
 */
export function resolveWorkspaceGateCommands(config = {}, workspaceRoot = null, { autoDetect = true } = {}) {
  const raw = config?.gateCommands !== undefined ? config.gateCommands : config?.gate_commands
  const configured = normalizeGateCommands(raw)
  if (configured.length > 0) {
    return { source: 'configured', commands: configured }
  }
  if (!autoDetect || !workspaceRoot) {
    return { source: 'none', commands: [] }
  }
  const detected = detectWorkspaceGateCommands(workspaceRoot)
  return {
    source: detected.length > 0 ? 'auto-detected' : 'none',
    commands: detected,
  }
}

function emptyStoreDoc() {
  return { version: WORKSPACE_PROFILES_VERSION, profiles: {} }
}

/**
 * Create a durable per-project workspace profile store backed by
 * `<stateDir>/workspace-profiles.json` (sole Source of Truth under `$DSH_HOME`).
 */
export function createWorkspaceConfigStore(
  stateDir,
  { now = Date.now, logger = null, platform = process.platform } = {},
) {
  const filePath = typeof stateDir === 'string' && stateDir.trim()
    ? join(stateDir.trim(), WORKSPACE_PROFILES_FILE)
    : null
  // In-memory fallback when stateDir is null (e.g. ephemeral unit-test controllers).
  let memoryDoc = emptyStoreDoc()

  const readDoc = () => {
    if (!filePath) return memoryDoc
    if (!existsSync(filePath)) return emptyStoreDoc()
    try {
      const raw = readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!isPlainObject(parsed) || parsed.version !== WORKSPACE_PROFILES_VERSION || !isPlainObject(parsed.profiles)) {
        return emptyStoreDoc()
      }
      return {
        version: WORKSPACE_PROFILES_VERSION,
        profiles: { ...parsed.profiles },
      }
    } catch (error) {
      logger?.warn?.(`Mission workspace-config: không đọc được "${filePath}": ${error?.message || String(error)}`)
      return emptyStoreDoc()
    }
  }

  const writeDoc = doc => {
    const normalized = {
      version: WORKSPACE_PROFILES_VERSION,
      profiles: isPlainObject(doc?.profiles) ? doc.profiles : {},
    }
    if (!filePath) {
      memoryDoc = normalized
      return
    }
    atomicWriteSyncSafe(
      filePath,
      `${JSON.stringify(normalized, null, 2)}\n`,
      { mode: FILE_MODE, dirMode: DIR_MODE, platform },
    )
  }

  function getProfile(workspaceRoot) {
    const canonical = canonicalizeWorkspaceRoot(workspaceRoot, platform)
    const key = canonical ? normalizePathCrossPlatform(canonical, platform) : null
    if (!key) {
      return {
        key: null,
        workspaceRoot: null,
        workspaceName: '',
        hasWorkspaceProfile: false,
        updatedAt: null,
        overrides: {},
      }
    }
    const doc = readDoc()
    const entry = doc.profiles[key]
    if (!isPlainObject(entry) || !isPlainObject(entry.overrides)) {
      return {
        key,
        workspaceRoot: canonical,
        workspaceName: workspaceDisplayName(canonical, platform),
        hasWorkspaceProfile: false,
        updatedAt: null,
        overrides: {},
      }
    }
    let validatedOverrides = {}
    try {
      validatedOverrides = validateWorkspaceOverrides(entry.overrides)
    } catch (error) {
      logger?.warn?.(`Mission workspace-config: bỏ qua profile không hợp lệ cho "${key}": ${error?.message || String(error)}`)
      return {
        key,
        workspaceRoot: canonical,
        workspaceName: workspaceDisplayName(canonical, platform),
        hasWorkspaceProfile: false,
        updatedAt: null,
        overrides: {},
      }
    }
    const hasOverrides = Object.keys(validatedOverrides).length > 0
    return {
      key,
      workspaceRoot: typeof entry.workspaceRoot === 'string' && entry.workspaceRoot ? entry.workspaceRoot : canonical,
      workspaceName: workspaceDisplayName(canonical, platform),
      hasWorkspaceProfile: hasOverrides,
      updatedAt: hasOverrides && typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
      overrides: validatedOverrides,
    }
  }

  function setProfile(workspaceRoot, rawOverrides) {
    const canonical = canonicalizeWorkspaceRoot(workspaceRoot, platform)
    const key = canonical ? normalizePathCrossPlatform(canonical, platform) : null
    if (!key) {
      throw new Error('Không xác định được thư mục gốc workspace hợp lệ để lưu cấu hình dự án.')
    }
    const validated = validateWorkspaceOverrides(rawOverrides)
    const doc = readDoc()
    if (Object.keys(validated).length === 0) {
      if (Object.hasOwn(doc.profiles, key)) {
        delete doc.profiles[key]
        writeDoc(doc)
      }
      return {
        key,
        workspaceRoot: canonical,
        workspaceName: workspaceDisplayName(canonical, platform),
        hasWorkspaceProfile: false,
        updatedAt: null,
        overrides: {},
      }
    }
    const updatedAt = new Date(now()).toISOString()
    doc.profiles[key] = {
      workspaceRoot: canonical,
      updatedAt,
      overrides: validated,
    }
    writeDoc(doc)
    return {
      key,
      workspaceRoot: canonical,
      workspaceName: workspaceDisplayName(canonical, platform),
      hasWorkspaceProfile: true,
      updatedAt,
      overrides: validated,
    }
  }

  function resetProfile(workspaceRoot) {
    const canonical = canonicalizeWorkspaceRoot(workspaceRoot, platform)
    const key = canonical ? normalizePathCrossPlatform(canonical, platform) : null
    if (!key) {
      return {
        key: null,
        workspaceRoot: null,
        workspaceName: '',
        hasWorkspaceProfile: false,
        updatedAt: null,
        overrides: {},
      }
    }
    const doc = readDoc()
    if (Object.hasOwn(doc.profiles, key)) {
      delete doc.profiles[key]
      writeDoc(doc)
    }
    return {
      key,
      workspaceRoot: canonical,
      workspaceName: workspaceDisplayName(canonical, platform),
      hasWorkspaceProfile: false,
      updatedAt: null,
      overrides: {},
    }
  }

  function listProfiles() {
    const doc = readDoc()
    return Object.entries(doc.profiles).map(([key, entry]) => ({
      key,
      workspaceRoot: entry?.workspaceRoot ?? key,
      updatedAt: entry?.updatedAt ?? null,
      overrides: isPlainObject(entry?.overrides) ? entry.overrides : {},
    }))
  }

  return {
    filePath,
    getProfile,
    setProfile,
    resetProfile,
    listProfiles,
  }
}
