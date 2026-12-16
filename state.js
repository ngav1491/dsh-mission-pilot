// Per-session Mission state persistence, schema migration, immutable report snapshots,
// TTL garbage collection, and kept-worktrees tracking.
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delayMs } from 'node:timers/promises'
import { importHostModule } from './schema.js'
import { atomicWriteSyncSafe, renameAsyncSafe } from './platform.js'
import {
  ADVISOR_LENSES,
  ADVISOR_LENS_ALIASES,
  ADVISOR_MODES,
  DEFAULT_ADVISOR_LENSES,
  DEFAULT_MAX_ADVISOR_ROUNDS,
  MAX_ADVISOR_ROUNDS,
  MIN_ADVISOR_ROUNDS,
  readGateCommands,
  sanitizeWorkerSoftWrapUpLeadMs,
} from './models.js'

export const SCHEMA_VERSION = 4
export const DEFAULT_MAX_VALIDATION_ROUNDS = 3
export const MAX_HISTORY_ENTRIES = 40
export const MAX_VALIDATION_HISTORY = 30
export const MAX_RECENT_JOBS = 12
export const MAX_TASK_RUN_HISTORY = 8
export const MAX_PLAN_VERSIONS = 32
export const MAX_SNAPSHOT_BYTES = 512 * 1024

export const VALID_PHASES = Object.freeze(['planning', 'executing', 'validating', 'completed'])
export const VALID_TASK_STATUSES = Object.freeze(['pending', 'in_progress', 'blocked', 'completed', 'failed'])
export const VALID_TASK_MODES = Object.freeze(['readonly', 'worktree'])
export const VALID_PLANNING_STATES = Object.freeze([
  'drafting',
  'researching',
  'validating',
  'critiquing',
  'advising',
  'card_open',
  'resumable',
  'stalled',
])
const VALID_PLANNING_STATE_SET = new Set(VALID_PLANNING_STATES)
export const VALID_PENDING_REVIEW_STATUSES = Object.freeze([
  'card_open',
  'resumable',
  'approved',
  'dismissed',
  'timed_out',
  'critiquing',
  'critic_ready',
  'critic_loop_cap',
  'critic_revise',
  'critic_error',
  'advising',
  'advisor_ready',
  'advisor_loop_cap',
  'advisor_revise',
  'advisor_error',
])

const VALID_PHASE_SET = new Set(VALID_PHASES)
const VALID_TASK_STATUS_SET = new Set(VALID_TASK_STATUSES)
const VALID_TASK_MODE_SET = new Set(VALID_TASK_MODES)

const DIR_MODE = 0o700
const FILE_MODE = 0o600
const KEPT_WORKTREES_FILE = 'kept-worktrees.json'
const KEPT_WORKTREES_VERSION = 1
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

const DEFAULT_LOCK_WAIT_MS = 2_000
const LOCK_RETRY_INITIAL_MS = 20
const LOCK_RETRY_MAX_MS = 200

// ---------------------------------------------------------------------------
// Built-in atomic write + file lock fallback (mirrors @deepseek-ai/dsh-atomic-write)
// ---------------------------------------------------------------------------

function holderExited(record) {
  if (!/^\d+\n$/.test(record)) return false
  const pid = Number(record.trim())
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

async function fallbackWriteFileAtomic(filename, content, options = {}) {
  const mode = options?.mode ?? FILE_MODE
  const dirMode = options?.dirMode ?? DIR_MODE
  await mkdir(dirname(filename), { recursive: true, mode: dirMode })
  const temp = `${filename}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, content, { mode, flag: 'wx' })
    await renameAsyncSafe(temp, filename, { renameFn: rename })
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

async function fallbackWithFileLock(filename, operation, options = {}) {
  const lockPath = `${filename}.lock`
  const deadline = Date.now() + (options?.waitMs ?? DEFAULT_LOCK_WAIT_MS)
  let delay = LOCK_RETRY_INITIAL_MS

  for (;;) {
    options?.signal?.throwIfAborted()
    try {
      await writeFile(lockPath, `${process.pid}\n`, { mode: FILE_MODE, flag: 'wx' })
      break
    } catch (error) {
      const code = error?.code
      let contended = code === 'EEXIST'
      if (!contended && code === 'EPERM') {
        try {
          await lstat(lockPath)
          contended = true
        } catch {
          contended = false
        }
      }
      if (!contended) throw error

      // Take over lock if recorded PID has exited.
      try {
        const record = await readFile(lockPath, 'utf8')
        if (holderExited(record)) {
          const claim = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
          let claimed = false
          try {
            await writeFile(claim, `${process.pid}\n`, { mode: FILE_MODE, flag: 'wx' })
            claimed = true
            const again = await readFile(lockPath, 'utf8').catch(() => undefined)
            if (again === record && holderExited(record)) {
              await rm(lockPath, { force: true }).catch(() => {})
              continue
            }
          } catch {
            // Another contender claimed it; retry after backoff.
          } finally {
            if (claimed) await rm(claim, { force: true }).catch(() => {})
          }
        }
      } catch {
        // Lock disappeared or unreadable; retry.
      }
    }

    if (Date.now() >= deadline) {
      const timeoutErr = new Error(`atomic-write: timed out waiting for the writer lock at ${lockPath}`)
      timeoutErr.code = 'ELOCKTIMEOUT'
      throw timeoutErr
    }
    await delayMs(delay, undefined, { signal: options?.signal })
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS)
  }

  try {
    options?.signal?.throwIfAborted()
    return await operation()
  } finally {
    await rm(lockPath, { force: true }).catch(() => {})
  }
}

export const fallbackAtomicWrite = Object.freeze({
  writeFileAtomic: fallbackWriteFileAtomic,
  withFileLock: fallbackWithFileLock,
})

let cachedAtomicWritePromise = null

async function resolveAtomicWrite(override) {
  if (override && typeof override.writeFileAtomic === 'function' && typeof override.withFileLock === 'function') {
    return override
  }
  if (!cachedAtomicWritePromise) {
    cachedAtomicWritePromise = importHostModule('@deepseek-ai/dsh-atomic-write')
      .then(mod => {
        if (typeof mod?.writeFileAtomic === 'function' && typeof mod?.withFileLock === 'function') {
          return mod
        }
        return fallbackAtomicWrite
      })
      .catch(() => fallbackAtomicWrite)
  }
  return cachedAtomicWritePromise
}

// ---------------------------------------------------------------------------
// File key sanitization & storage root resolution
// ---------------------------------------------------------------------------

/**
 * Legacy key sanitization (pre-Wave 1) kept exclusively for transparent read migration
 * of pre-existing session files on disk.
 * @param {string} id
 * @returns {string}
 */
export function legacySanitizeFileKey(id) {
  return String(id ?? '').replace(/[^a-zA-Z0-9._-]/g, '_')
}

/**
 * Injective, fixed-length-bounded file key: `<safePrefix-24>-<sha256(id).slice(0,16)>`.
 * Immune to separator collisions (`a/b` vs `a:b`), prefix collisions (`abc` vs `abc-candidate-1`),
 * path traversal (`..`), and filesystem NAME_MAX limits (>255 byte IDs).
 * @param {string} id
 * @returns {string}
 */
export function sanitizeFileKey(id) {
  const raw = String(id ?? '')
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16)
  const prefix = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 's'
  return `${prefix}-${hash}`
}

function isSafeLegacyKey(key) {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key.length <= 200 &&
    key !== '.' &&
    key !== '..' &&
    !key.includes('/') &&
    !key.includes('\\')
  )
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripTrailingSeparators(pathStr) {
  const trimmed = pathStr.trim()
  const stripped = trimmed.replace(/[\\/]+$/, '')
  return stripped || trimmed
}

/**
 * Determine the default storage root for Mission Pilot state and managed worktrees.
 * Priority:
 *  1. `ctx?.get?.('profileContext')?.home`
 *  2. `env.DSH_HOME`
 *  3. `profileDir` (`ctx?.get?.('profileContext')?.dir ?? env.DSH_PROFILE_DIR`):
 *     - walks 2 levels up ONLY when `basename(dirname(profileDir)) === 'profiles'`
 *     - otherwise stores under `join(profileDir, 'storages', 'mission-pilot')`
 *  4. fallback `join(homedir(), '.dsh', 'storages', 'mission-pilot')`
 * @param {any} [ctx]
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function defaultStorageRoot(ctx, env = process.env) {
  const profileContext = ctx?.get?.('profileContext')
  const ctxHome = profileContext?.home
  if (typeof ctxHome === 'string' && ctxHome.trim()) {
    return join(stripTrailingSeparators(ctxHome), 'storages', 'mission-pilot')
  }

  const envHome = env?.DSH_HOME
  if (typeof envHome === 'string' && envHome.trim()) {
    return join(stripTrailingSeparators(envHome), 'storages', 'mission-pilot')
  }

  const profileDir = profileContext?.dir ?? env?.DSH_PROFILE_DIR
  if (typeof profileDir === 'string' && profileDir.trim()) {
    const cleanProfile = stripTrailingSeparators(profileDir)
    if (basename(dirname(cleanProfile)) === 'profiles') {
      return join(dirname(dirname(cleanProfile)), 'storages', 'mission-pilot')
    }
    return join(cleanProfile, 'storages', 'mission-pilot')
  }

  return join(homedir(), '.dsh', 'storages', 'mission-pilot')
}

// ---------------------------------------------------------------------------
// Strict validation, schema migration (v1 -> v2 -> v3), serialization & hydration
// ---------------------------------------------------------------------------

function makeStateError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneShallowObject(obj) {
  return isPlainObject(obj) ? { ...obj } : {}
}

function normalizeActiveJob(job, now) {
  if (!isPlainObject(job)) return null
  return {
    runId: typeof job.runId === 'string' && job.runId ? job.runId : null,
    childId: typeof job.childId === 'string' && job.childId ? job.childId : null,
    name: typeof job.name === 'string' && job.name ? job.name : null,
    taskId: typeof job.taskId === 'string' && job.taskId ? job.taskId : null,
    role: typeof job.role === 'string' && job.role ? job.role : 'worker',
    mode: typeof job.mode === 'string' && job.mode ? job.mode : null,
    worktreeTop: typeof job.worktreeTop === 'string' && job.worktreeTop ? job.worktreeTop : null,
    branch: typeof job.branch === 'string' && job.branch ? job.branch : null,
    route: isPlainObject(job.route) && typeof job.route.provider === 'string' && typeof job.route.model === 'string'
      ? {
        provider: job.route.provider,
        model: job.route.model,
        ...(typeof job.route.reasoningEffort === 'string' && job.route.reasoningEffort ? { reasoningEffort: job.route.reasoningEffort } : {}),
        ...(Number.isInteger(job.route.priority) && job.route.priority >= 1 ? { priority: job.route.priority } : {}),
      }
      : null,
    state: typeof job.state === 'string' && job.state ? job.state : 'running',
    startedAt: typeof job.startedAt === 'number' && Number.isFinite(job.startedAt) ? job.startedAt : now(),
    deadlineMs: Number.isFinite(job.deadlineMs) && job.deadlineMs >= 0 ? job.deadlineMs : 0,
    validatorKind: typeof job.validatorKind === 'string' && job.validatorKind ? job.validatorKind : null,
    integrationWorktree: typeof job.integrationWorktree === 'string' && job.integrationWorktree ? job.integrationWorktree : null,
    milestoneId: typeof job.milestoneId === 'string' && job.milestoneId ? job.milestoneId : null,
    targetHeadSha: typeof job.targetHeadSha === 'string' && job.targetHeadSha ? job.targetHeadSha : null,
    // Durable validation-budget bucket for a validator job, so an HMR/reload
    // settlement books the round where the attempt was reserved.
    budgetKey: typeof job.budgetKey === 'string' && job.budgetKey ? job.budgetKey : null,
    cumulativeRound: job.cumulativeRound === true,
    ...(typeof job.personaSlug === 'string' && job.personaSlug ? { personaSlug: job.personaSlug.slice(0, 120) } : {}),
    ...(typeof job.personaName === 'string' && job.personaName ? { personaName: job.personaName.slice(0, 160) } : {}),
  }
}

function normalizeCompactRoute(raw) {
  if (!isPlainObject(raw)) return null
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (!provider || !model) return null
  return {
    provider,
    model,
    ...(typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim() ? { reasoningEffort: raw.reasoningEffort.trim() } : {}),
    ...(Number.isInteger(raw.priority) && raw.priority >= 1 ? { priority: raw.priority } : {}),
    ...(Number.isInteger(raw.weight) && raw.weight >= 0 ? { weight: raw.weight } : {}),
  }
}

function normalizeBlockedReason(raw) {
  if (!isPlainObject(raw)) return null
  const code = typeof raw.code === 'string' && raw.code.trim() ? raw.code.trim().slice(0, 80) : null
  const message = typeof raw.message === 'string' ? raw.message.slice(0, 1_000) : ''
  if (!code && !message) return null
  return { code: code ?? 'blocked', message }
}

function normalizePlanVersionEntry(raw) {
  if (!isPlainObject(raw)) return null
  const version = Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : null
  if (!version) return null
  return {
    version,
    planHash: typeof raw.planHash === 'string' ? raw.planHash : null,
    approvedAt: typeof raw.approvedAt === 'string' ? raw.approvedAt : null,
    artifactName: typeof raw.artifactName === 'string' && /^plan-v\d{1,4}\.md$/.test(raw.artifactName)
      ? raw.artifactName
      : `plan-v${version}.md`,
  }
}

const ADVISOR_MODE_SET = new Set(ADVISOR_MODES)
const STATE_ADVISOR_LENS_SET = new Set(ADVISOR_LENSES)
const VALID_HOST_GATE_STATUSES = new Set(['pass', 'fail', 'skipped', 'error', 'none'])

function normalizeStateAdvisorLens(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().toLowerCase()
  if (!clean) return null
  return ADVISOR_LENS_ALIASES[clean] ?? (STATE_ADVISOR_LENS_SET.has(clean) ? clean : null)
}

function sanitizeSnapshotGateCommands(raw) {
  if (!Array.isArray(raw)) return null
  const validEntries = []
  for (const item of raw) {
    try {
      const parsed = readGateCommands([item])
      if (parsed.length > 0) validEntries.push(parsed[0])
    } catch {
      /* Skip malformed persisted gate command entries instead of breaking reload. */
    }
  }
  return validEntries
}

function sanitizeSnapshotAdvisorLenses(raw) {
  if (raw === DEFAULT_ADVISOR_LENSES) return DEFAULT_ADVISOR_LENSES
  if (!Array.isArray(raw)) return null
  const out = []
  const seen = new Set()
  for (const item of raw) {
    const clean = normalizeStateAdvisorLens(item)
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

function normalizeSnapshotPlanSettings(source) {
  if (!isPlainObject(source)) return {}
  const out = {}
  if (source.workerSoftWrapUpLeadMs !== undefined && source.workerSoftWrapUpLeadMs !== null) {
    out.workerSoftWrapUpLeadMs = sanitizeWorkerSoftWrapUpLeadMs(source.workerSoftWrapUpLeadMs)
  }
  const rawGate = source.gateCommands !== undefined ? source.gateCommands : source.gate_commands
  if (rawGate !== undefined && rawGate !== null) {
    const cleanGate = sanitizeSnapshotGateCommands(rawGate)
    if (cleanGate) out.gateCommands = cleanGate
  }
  const rawMode = source.advisorMode !== undefined ? source.advisorMode : source.planCriticMode
  if (typeof rawMode === 'string' && ADVISOR_MODE_SET.has(rawMode.trim())) {
    out.advisorMode = rawMode.trim()
    out.planCriticMode = out.advisorMode
  }
  const rawRounds = source.maxAdvisorRounds !== undefined ? source.maxAdvisorRounds : source.maxPlanCriticRounds
  if (rawRounds !== undefined && rawRounds !== null) {
    const n = Number.isInteger(rawRounds) ? rawRounds : DEFAULT_MAX_ADVISOR_ROUNDS
    out.maxAdvisorRounds = Math.min(MAX_ADVISOR_ROUNDS, Math.max(MIN_ADVISOR_ROUNDS, n))
    out.maxPlanCriticRounds = out.maxAdvisorRounds
  }
  const rawTimeout = source.advisorTimeoutMs !== undefined ? source.advisorTimeoutMs : source.planCriticTimeoutMs
  if (Number.isSafeInteger(rawTimeout) && rawTimeout >= 60_000 && rawTimeout <= 7_200_000) {
    out.advisorTimeoutMs = rawTimeout
    out.planCriticTimeoutMs = rawTimeout
  }
  if (source.advisorLenses !== undefined && source.advisorLenses !== null) {
    const cleanLenses = sanitizeSnapshotAdvisorLenses(source.advisorLenses)
    if (cleanLenses !== null) out.advisorLenses = cleanLenses
  }
  const rawAdvisorRoute = normalizeCompactRoute(source.advisor) ?? normalizeCompactRoute(source.planCritic)
  if (rawAdvisorRoute) {
    out.advisor = rawAdvisorRoute
    out.planCritic = rawAdvisorRoute
  }
  return out
}

function normalizeApprovedRoutingSnapshot(raw) {
  if (!isPlainObject(raw)) return null
  const lead = normalizeCompactRoute(raw.lead)
  const validator = normalizeCompactRoute(raw.validator)
  const workerPool = Array.isArray(raw.workerPool)
    ? raw.workerPool.map(normalizeCompactRoute).filter(Boolean).slice(0, 16)
    : []
  const maxValidationRounds = Number.isInteger(raw.maxValidationRounds) && raw.maxValidationRounds >= 1
    ? raw.maxValidationRounds
    : null
  const settings = normalizeSnapshotPlanSettings(raw)
  if (!lead && !validator && workerPool.length === 0 && Object.keys(settings).length === 0) return null
  return { lead, workerPool, validator, maxValidationRounds, ...settings }
}

function normalizeRecentJobEntry(raw) {
  if (!isPlainObject(raw)) return null
  return {
    runId: typeof raw.runId === 'string' ? raw.runId : null,
    childId: typeof raw.childId === 'string' ? raw.childId : null,
    name: typeof raw.name === 'string' ? raw.name : null,
    role: typeof raw.role === 'string' ? raw.role : 'worker',
    researchRole: typeof raw.researchRole === 'string' && raw.researchRole ? raw.researchRole.slice(0, 64) : null,
    mode: typeof raw.mode === 'string' ? raw.mode : null,
    validatorKind: typeof raw.validatorKind === 'string' ? raw.validatorKind : null,
    taskId: typeof raw.taskId === 'string' ? raw.taskId : null,
    milestoneId: typeof raw.milestoneId === 'string' ? raw.milestoneId : null,
    state: typeof raw.state === 'string' ? raw.state : 'settled',
    route: normalizeCompactRoute(raw.route),
    startedAt: typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) ? raw.startedAt : null,
    finishedAt: typeof raw.finishedAt === 'number' && Number.isFinite(raw.finishedAt) ? raw.finishedAt : null,
    reportName: typeof raw.reportName === 'string' && raw.reportName ? raw.reportName.slice(0, 200) : null,
    error: typeof raw.error === 'string' && raw.error ? raw.error.slice(0, 400) : null,
    ...(typeof raw.personaSlug === 'string' && raw.personaSlug ? { personaSlug: raw.personaSlug.slice(0, 120) } : {}),
    ...(typeof raw.personaName === 'string' && raw.personaName ? { personaName: raw.personaName.slice(0, 160) } : {}),
  }
}

function normalizeTaskRunHistoryEntry(raw) {
  if (!isPlainObject(raw)) return null
  return {
    attempt: Number.isInteger(raw.attempt) && raw.attempt >= 1 ? raw.attempt : 1,
    workerName: typeof raw.workerName === 'string' ? raw.workerName : null,
    childId: typeof raw.childId === 'string' ? raw.childId : null,
    route: normalizeCompactRoute(raw.route),
    status: typeof raw.status === 'string' ? raw.status : 'failed',
    startedAt: typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) ? raw.startedAt : null,
    finishedAt: typeof raw.finishedAt === 'number' && Number.isFinite(raw.finishedAt) ? raw.finishedAt : null,
    reportName: typeof raw.reportName === 'string' && raw.reportName ? raw.reportName.slice(0, 200) : null,
    ...(typeof raw.reusedWorktree === 'boolean' ? { reusedWorktree: raw.reusedWorktree } : {}),
  }
}

const VALID_BLOCK_REASON_CODES = new Set([
  'needs_scope',
  'needs_capability',
  'missing_dependency',
  'ambiguous_contract',
  'external_blocker',
])

function normalizeTaskBlockInfo(raw) {
  if (!isPlainObject(raw)) return null
  const rawCode = typeof raw.reasonCode === 'string'
    ? raw.reasonCode.trim()
    : (typeof raw.reason_code === 'string' ? raw.reason_code.trim() : '')
  const reasonCode = VALID_BLOCK_REASON_CODES.has(rawCode)
    ? rawCode
    : (rawCode ? rawCode.slice(0, 80) : '')
  const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 2_000) : ''
  if (!reasonCode && !summary) return null
  const requestedWriteScopes = normalizeOptionalStringArray(
    raw.requestedWriteScopes ?? raw.requested_write_scopes,
    20,
  ).map(s => s.slice(0, 300))
  const requestedToolGroups = normalizeOptionalStringArray(
    raw.requestedToolGroups ?? raw.requested_tool_groups,
    20,
  ).map(s => s.slice(0, 120))
  const requestedSkills = normalizeOptionalStringArray(
    raw.requestedSkills ?? raw.requested_skills,
    20,
  ).map(s => s.slice(0, 120))
  const rawDep = raw.blockingDep ?? raw.blocking_dep
  const blockingDep = typeof rawDep === 'string' && rawDep.trim() ? rawDep.trim().slice(0, 200) : null
  const rawPartial = raw.partialProgress ?? raw.partial_progress
  const partialProgress = typeof rawPartial === 'string' && rawPartial.trim() ? rawPartial.trim().slice(0, 2_000) : null
  const at = typeof raw.at === 'string' && raw.at.trim()
    ? raw.at.trim()
    : (typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : null)
  return {
    reasonCode: reasonCode || 'external_blocker',
    summary,
    requestedWriteScopes,
    requestedToolGroups,
    requestedSkills,
    blockingDep,
    partialProgress,
    at,
  }
}

function normalizeTaskScopeExpansions(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const addedScopes = normalizeOptionalStringArray(item.addedScopes ?? item.added_scopes, 32)
      .map(s => s.slice(0, 300))
    if (addedScopes.length === 0) continue
    const at = typeof item.at === 'string' && item.at.trim()
      ? item.at.trim()
      : (typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : null)
    const reason = typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim().slice(0, 1_000) : null
    out.push({ addedScopes, at, reason })
    if (out.length >= 32) break
  }
  return out
}

/**
 * Optional per-task Worker route `{ provider, model, reasoningEffort?, priority }`.
 * Older v3 snapshots have no route; `null`/`undefined` stays backward compatible.
 */
function cloneIntegrationRecord(value) {
  if (!isPlainObject(value)) return value
  return {
    ...value,
    files: Array.isArray(value.files) ? [...value.files] : [],
  }
}

/**
 * Normalize optional `plan.integration` (P0-1). Legacy v3 snapshots without it
 * load cleanly as `null`.
 */
function normalizeIntegrationState(raw) {
  if (!isPlainObject(raw)) return null
  const map = field => (isPlainObject(field)
    ? Object.fromEntries(Object.entries(field).map(([key, value]) => [key, cloneIntegrationRecord(value)]))
    : {})
  return {
    repoRoot: typeof raw.repoRoot === 'string' ? raw.repoRoot : null,
    baseHead: typeof raw.baseHead === 'string' ? raw.baseHead : null,
    branch: typeof raw.branch === 'string' ? raw.branch : null,
    worktreePath: typeof raw.worktreePath === 'string' ? raw.worktreePath : null,
    headSha: typeof raw.headSha === 'string' ? raw.headSha : null,
    integratedTasks: map(raw.integratedTasks),
    conflicts: map(raw.conflicts),
    pendingMerge: isPlainObject(raw.pendingMerge)
      ? {
        taskId: typeof raw.pendingMerge.taskId === 'string' ? raw.pendingMerge.taskId : null,
        branch: typeof raw.pendingMerge.branch === 'string' ? raw.pendingMerge.branch : null,
        taskHead: typeof raw.pendingMerge.taskHead === 'string' ? raw.pendingMerge.taskHead : null,
        integrationHead: typeof raw.pendingMerge.integrationHead === 'string' ? raw.pendingMerge.integrationHead : null,
        at: Number.isFinite(raw.pendingMerge.at) ? raw.pendingMerge.at : null,
      }
      : null,
  }
}

function normalizeTaskRoute(raw) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) {
    throw makeStateError('INVALID_SNAPSHOT', 'Task route must be a non-null object when present.')
  }
  const allowed = new Set(['provider', 'model', 'reasoningEffort', 'priority'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw makeStateError('INVALID_SNAPSHOT', `Task route contains unknown field "${key}".`)
    }
  }
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (!provider || !model) {
    throw makeStateError('INVALID_SNAPSHOT', 'Task route requires non-empty provider and model.')
  }
  const route = { provider, model }
  if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null && raw.reasoningEffort !== '') {
    if (typeof raw.reasoningEffort !== 'string' || !raw.reasoningEffort.trim()) {
      throw makeStateError('INVALID_SNAPSHOT', 'Task route reasoningEffort must be a non-empty string when present.')
    }
    route.reasoningEffort = raw.reasoningEffort.trim()
  }
  if (raw.priority !== undefined) {
    if (!Number.isInteger(raw.priority) || raw.priority < 1) {
      throw makeStateError('INVALID_SNAPSHOT', 'Task route priority must be a positive integer when present.')
    }
    route.priority = raw.priority
  }
  return route
}

function normalizeOptionalStringArray(value, max = 256) {
  return Array.isArray(value)
    ? value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()).slice(0, max)
    : []
}

function normalizeDesignOptionsState(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isPlainObject)
    .slice(0, 12)
    .map(item => ({
      title: typeof item.title === 'string' ? item.title.trim().slice(0, 180) : '',
      summary: typeof item.summary === 'string' ? item.summary.trim().slice(0, 2_000) : '',
      pros: normalizeOptionalStringArray(item.pros, 16).map(s => s.slice(0, 400)),
      cons: normalizeOptionalStringArray(item.cons, 16).map(s => s.slice(0, 400)),
      chosen: Boolean(item.chosen),
    }))
    .filter(item => item.title || item.summary)
}

function normalizeRisksState(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isPlainObject)
    .slice(0, 24)
    .map(item => ({
      risk: typeof item.risk === 'string' ? item.risk.trim().slice(0, 1_000) : '',
      mitigation: typeof item.mitigation === 'string' ? item.mitigation.trim().slice(0, 1_000) : '',
    }))
    .filter(item => item.risk || item.mitigation)
}

function normalizeCapabilitiesState(raw) {
  if (!isPlainObject(raw)) return null
  const mode = raw.mode === 'workers-only' || raw.mode === 'off' ? raw.mode : 'strict'
  const hiddenGroups = Array.isArray(raw.hiddenGroups)
    ? raw.hiddenGroups
      .filter(isPlainObject)
      .slice(0, 64)
      .map(entry => ({
        id: typeof entry.id === 'string' ? entry.id.trim().slice(0, 80) : 'other',
        toolCount: Number.isInteger(entry.toolCount) && entry.toolCount >= 0 ? entry.toolCount : 0,
        estimatedTokens: Number.isInteger(entry.estimatedTokens) && entry.estimatedTokens >= 0 ? entry.estimatedTokens : 0,
      }))
    : []
  return {
    mode,
    toolGroups: normalizeOptionalStringArray(raw.toolGroups, 48).map(s => s.slice(0, 80)),
    extraTools: normalizeOptionalStringArray(raw.extraTools, 96).map(s => s.slice(0, 120)),
    skills: normalizeOptionalStringArray(raw.skills, 32).map(s => s.slice(0, 120)),
    hiddenGroups,
    ...(Number.isInteger(raw.estimatedActiveTokens) && raw.estimatedActiveTokens >= 0
      ? { estimatedActiveTokens: raw.estimatedActiveTokens }
      : {}),
    ...(Number.isInteger(raw.estimatedSavedTokens) && raw.estimatedSavedTokens >= 0
      ? { estimatedSavedTokens: raw.estimatedSavedTokens }
      : {}),
    reason: typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim().slice(0, 600) : null,
  }
}

function normalizeCapabilityGrantsState(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isPlainObject)
    .slice(-64)
    .map(item => ({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : 'grant',
      at: typeof item.at === 'string' && item.at.trim() ? item.at.trim().slice(0, 64) : '',
      target: typeof item.target === 'string' && item.target.trim() ? item.target.trim().slice(0, 80) : 'lead',
      grantedBy: item.grantedBy === 'user' ? 'user' : 'lead',
      addedToolGroups: normalizeOptionalStringArray(item.addedToolGroups, 32).map(s => s.slice(0, 80)),
      addedTools: normalizeOptionalStringArray(item.addedTools, 64).map(s => s.slice(0, 120)),
      addedSkills: normalizeOptionalStringArray(item.addedSkills, 24).map(s => s.slice(0, 120)),
      personaSlug: typeof item.personaSlug === 'string' && item.personaSlug.trim() ? item.personaSlug.trim().slice(0, 120) : null,
      reason: typeof item.reason === 'string' ? item.reason.trim().slice(0, 1_000) : '',
    }))
}

function normalizeRepoMirrorState(raw) {
  if (!isPlainObject(raw)) return null
  const mode = raw.mode === 'on-seal' || raw.mode === 'off' ? raw.mode : 'on-approve'
  return {
    mode,
    dir: typeof raw.dir === 'string' && raw.dir.trim() ? raw.dir.trim().slice(0, 200) : null,
    lastSyncedAt: typeof raw.lastSyncedAt === 'string' && raw.lastSyncedAt.trim() ? raw.lastSyncedAt.trim().slice(0, 64) : null,
    error: typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim().slice(0, 400) : null,
  }
}

const MAX_CLARIFICATIONS_SUMMARY_CHARS = 4_096
const VALID_CLARIFICATION_STATUSES = new Set(['clarified', 'locked_spec', 'skipped_by_user'])
const VALID_LAST_CLARIFICATION_STATUSES = new Set(['clarified', 'locked_spec', 'skipped_by_user', 'cancelled'])
const VALID_CRITIC_VERDICTS = new Set(['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE', 'ERROR', 'SKIPPED'])

function normalizePlanClarificationsState(raw) {
  if (!isPlainObject(raw)) return null
  const status = typeof raw.status === 'string' && VALID_CLARIFICATION_STATUSES.has(raw.status.trim())
    ? raw.status.trim()
    : null
  if (!status) return null
  return {
    status,
    decisions: normalizeOptionalStringArray(raw.decisions, 24).map(s => s.slice(0, 500)),
    assumptions: normalizeOptionalStringArray(raw.assumptions, 24).map(s => s.slice(0, 500)),
  }
}

function normalizeLastClarificationsState(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? trimmed.slice(0, MAX_CLARIFICATIONS_SUMMARY_CHARS) : null
  }
  if (!isPlainObject(raw)) return null
  const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, MAX_CLARIFICATIONS_SUMMARY_CHARS) : ''
  const answeredCount = Number.isInteger(raw.answeredCount) && raw.answeredCount >= 0 ? raw.answeredCount : 0
  const skippedCount = Number.isInteger(raw.skippedCount) && raw.skippedCount >= 0 ? raw.skippedCount : 0
  const cancelled = Boolean(raw.cancelled)
  const at = typeof raw.at === 'string' && raw.at.trim() ? raw.at.trim().slice(0, 64) : null
  const status = typeof raw.status === 'string' && VALID_LAST_CLARIFICATION_STATUSES.has(raw.status.trim())
    ? raw.status.trim()
    : null
  const decisions = normalizeOptionalStringArray(raw.decisions, 24).map(s => s.slice(0, 500))
  const assumptions = normalizeOptionalStringArray(raw.assumptions, 24).map(s => s.slice(0, 500))
  if (!summary && answeredCount === 0 && skippedCount === 0 && !cancelled && !status && decisions.length === 0 && assumptions.length === 0) {
    return null
  }
  return {
    ...(status ? { status } : {}),
    summary,
    answeredCount,
    skippedCount,
    ...(cancelled ? { cancelled: true } : {}),
    ...(decisions.length > 0 ? { decisions } : {}),
    ...(assumptions.length > 0 ? { assumptions } : {}),
    at,
  }
}

function normalizeAdvisorGaps(raw) {
  if (!Array.isArray(raw)) return null
  const out = []
  for (const item of raw.slice(0, 24)) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim().slice(0, 600))
    } else if (isPlainObject(item)) {
      const area = typeof item.area === 'string' ? item.area.trim().slice(0, 120) : ''
      const rawMissing = item.missingItem ?? item.missing_item ?? item.message ?? item.title ?? ''
      const missingItem = typeof rawMissing === 'string' ? rawMissing.trim().slice(0, 500) : ''
      const impact = typeof item.impact === 'string' ? item.impact.trim().slice(0, 80) : ''
      const rawAdd = item.suggestedAddition ?? item.suggested_addition ?? item.addition ?? ''
      const suggestedAddition = typeof rawAdd === 'string' ? rawAdd.trim().slice(0, 800) : ''
      if (missingItem || suggestedAddition) {
        out.push({
          ...(area ? { area } : {}),
          missingItem: missingItem || suggestedAddition,
          ...(impact ? { impact } : {}),
          ...(suggestedAddition ? { suggestedAddition } : {}),
        })
      }
    }
  }
  return out
}

function normalizeAdvisorAdjustments(raw) {
  if (!Array.isArray(raw)) return null
  const out = []
  for (const item of raw.slice(0, 24)) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim().slice(0, 600))
    } else if (isPlainObject(item)) {
      const target = typeof item.target === 'string' ? item.target.trim().slice(0, 200) : ''
      const title = typeof item.title === 'string' ? item.title.trim().slice(0, 200) : ''
      const rawCurrent = item.currentPlan ?? item.current_plan ?? item.current ?? ''
      const currentPlan = typeof rawCurrent === 'string' ? rawCurrent.trim().slice(0, 500) : ''
      const rawAlt = item.proposedAlternative ?? item.proposed_alternative ?? item.alternative ?? ''
      const proposedAlternative = typeof rawAlt === 'string' ? rawAlt.trim().slice(0, 600) : ''
      const pros = Array.isArray(item.pros)
        ? normalizeOptionalStringArray(item.pros, 12).map(s => s.slice(0, 300))
        : (typeof item.pros === 'string' && item.pros.trim() ? [item.pros.trim().slice(0, 300)] : [])
      const cons = Array.isArray(item.cons)
        ? normalizeOptionalStringArray(item.cons, 12).map(s => s.slice(0, 300))
        : (typeof item.cons === 'string' && item.cons.trim() ? [item.cons.trim().slice(0, 300)] : [])
      const tradeoff = typeof item.tradeoff === 'string' ? item.tradeoff.trim().slice(0, 600) : ''
      const recommendation = typeof item.recommendation === 'string' ? item.recommendation.trim().slice(0, 600) : ''
      const summary = typeof item.summary === 'string' ? item.summary.trim().slice(0, 600) : ''
      if (target || title || currentPlan || proposedAlternative || pros.length > 0 || cons.length > 0 || tradeoff || recommendation || summary) {
        out.push({
          ...(target ? { target } : {}),
          ...(title ? { title } : {}),
          ...(currentPlan ? { currentPlan } : {}),
          ...(proposedAlternative ? { proposedAlternative } : {}),
          ...(pros.length > 0 ? { pros } : {}),
          ...(cons.length > 0 ? { cons } : {}),
          ...(tradeoff ? { tradeoff } : {}),
          ...(recommendation ? { recommendation } : {}),
          ...(summary ? { summary } : {}),
        })
      }
    }
  }
  return out
}

function normalizeAdvisorRisks(raw) {
  if (!Array.isArray(raw)) return null
  const out = []
  for (const item of raw.slice(0, 24)) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim().slice(0, 600))
    } else if (isPlainObject(item)) {
      const category = typeof item.category === 'string' ? item.category.trim().toLowerCase().slice(0, 40) : ''
      const severity = typeof item.severity === 'string' ? item.severity.trim().toLowerCase().slice(0, 24) : ''
      const risk = typeof item.risk === 'string' ? item.risk.trim().slice(0, 600) : ''
      const mitigation = typeof item.mitigation === 'string' ? item.mitigation.trim().slice(0, 600) : ''
      if (risk || mitigation) {
        out.push({
          ...(category ? { category } : {}),
          ...(severity ? { severity } : {}),
          risk: risk || mitigation,
          ...(mitigation ? { mitigation } : {}),
        })
      }
    }
  }
  return out
}

function normalizeLastCriticState(raw) {
  if (!isPlainObject(raw)) return null
  const verdict = typeof raw.verdict === 'string' && VALID_CRITIC_VERDICTS.has(raw.verdict.trim())
    ? raw.verdict.trim()
    : null
  if (!verdict) return null
  const rawFindings = Array.isArray(raw.criticalFindings)
    ? raw.criticalFindings
    : (Array.isArray(raw.topFindings) ? raw.topFindings : [])
  const criticalFindings = rawFindings
    .filter(isPlainObject)
    .slice(0, 24)
    .map(item => ({
      area: typeof item.area === 'string' && item.area.trim() ? item.area.trim().slice(0, 120) : 'general',
      ...(typeof item.lens === 'string' && item.lens.trim() ? { lens: normalizeStateAdvisorLens(item.lens) ?? item.lens.trim().toLowerCase().slice(0, 40) } : {}),
      message: typeof item.message === 'string' ? item.message.trim().slice(0, 800) : '',
      ...(typeof item.evidence === 'string' && item.evidence.trim() ? { evidence: item.evidence.trim().slice(0, 600) } : {}),
    }))
    .filter(item => item.message)
  const base = {
    ok: raw.ok !== false && verdict !== 'ERROR',
    verdict,
    planHash: typeof raw.planHash === 'string' && /^[a-f0-9]{64}$/u.test(raw.planHash) ? raw.planHash : null,
    summary: typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 2_000) : '',
    verifiedPaths: normalizeOptionalStringArray(raw.verifiedPaths, 64).map(s => s.slice(0, 260)),
    criticalFindings,
    warnings: normalizeOptionalStringArray(raw.warnings, 24).map(s => s.slice(0, 600)),
    openQuestions: normalizeOptionalStringArray(raw.openQuestions, 16).map(s => s.slice(0, 500)),
    childId: typeof raw.childId === 'string' && raw.childId.trim() ? raw.childId.trim().slice(0, 128) : null,
    modelLabel: typeof raw.modelLabel === 'string' && raw.modelLabel.trim() ? raw.modelLabel.trim().slice(0, 160) : null,
    ...(typeof raw.reportName === 'string' && raw.reportName.trim() ? { reportName: raw.reportName.trim().slice(0, 160) } : {}),
    error: typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim().slice(0, 600) : null,
    at: typeof raw.at === 'string' && raw.at.trim() ? raw.at.trim().slice(0, 64) : null,
  }
  const lensesApplied = Array.isArray(raw.lensesApplied)
    ? [...new Set(normalizeOptionalStringArray(raw.lensesApplied, 12).map(normalizeStateAdvisorLens).filter(Boolean))]
    : null
  const stance = typeof raw.stance === 'string' && raw.stance.trim() ? raw.stance.trim().slice(0, 60) : null
  const confidence = typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
    ? Math.max(0, Math.min(1, raw.confidence))
    : (typeof raw.confidence === 'string' && raw.confidence.trim() ? raw.confidence.trim().slice(0, 24) : null)
  const strengths = Array.isArray(raw.strengths) ? normalizeOptionalStringArray(raw.strengths, 24).map(s => s.slice(0, 600)) : null
  const gapsToAdd = normalizeAdvisorGaps(raw.gapsToAdd ?? raw.gaps ?? raw.topGaps)
  const gaps = normalizeAdvisorGaps(raw.gaps ?? raw.gapsToAdd ?? raw.topGaps)
  const adjustmentsAndTradeoffs = normalizeAdvisorAdjustments(raw.adjustmentsAndTradeoffs ?? raw.tradeoffs ?? raw.topTradeoffs)
  const tradeoffs = normalizeAdvisorAdjustments(raw.tradeoffs ?? raw.adjustmentsAndTradeoffs ?? raw.topTradeoffs)
  const advisorRisks = normalizeAdvisorRisks(raw.risks ?? raw.topRisks)
  const recommendations = Array.isArray(raw.recommendations)
    ? raw.recommendations.slice(0, 24).map(item => (typeof item === 'string' ? item.trim().slice(0, 600) : (isPlainObject(item) ? { ...item } : null))).filter(Boolean)
    : null
  const challengeQuestions = Array.isArray(raw.challengeQuestions)
    ? normalizeOptionalStringArray(raw.challengeQuestions, 24).map(s => s.slice(0, 500))
    : null
  const recommendedResources = Array.isArray(raw.recommendedResources)
    ? raw.recommendedResources.slice(0, 24).map(item => (typeof item === 'string' ? item.trim().slice(0, 400) : (isPlainObject(item) ? { ...item } : null))).filter(Boolean)
    : null
  return {
    ...base,
    ...(lensesApplied ? { lensesApplied } : {}),
    ...(stance ? { stance } : {}),
    ...(confidence !== null ? { confidence } : {}),
    ...(strengths ? { strengths } : {}),
    ...(gaps ? { gaps } : {}),
    ...(gapsToAdd ? { gapsToAdd } : {}),
    ...(tradeoffs ? { tradeoffs } : {}),
    ...(adjustmentsAndTradeoffs ? { adjustmentsAndTradeoffs } : {}),
    ...(advisorRisks ? { risks: advisorRisks } : {}),
    ...(recommendations ? { recommendations } : {}),
    ...(challengeQuestions ? { challengeQuestions } : {}),
    ...(recommendedResources ? { recommendedResources } : {}),
  }
}

export function normalizeLastAdvisoryState(raw) {
  return normalizeLastCriticState(raw)
}

function normalizePlanningStatsState(raw) {
  if (!isPlainObject(raw)) return null
  const researchRuns = Number.isInteger(raw.researchRuns) && raw.researchRuns >= 0 ? raw.researchRuns : 0
  const catalogSearches = Number.isInteger(raw.catalogSearches) && raw.catalogSearches >= 0 ? raw.catalogSearches : 0
  const qualityRetries = Number.isInteger(raw.qualityRetries) && raw.qualityRetries >= 0 ? raw.qualityRetries : 0
  const researchArtifact = typeof raw.researchArtifact === 'string' && raw.researchArtifact.trim()
    ? raw.researchArtifact.trim().slice(0, 120)
    : null
  const qualityNudged = Boolean(raw.qualityNudged)
  const clarificationsAsked = Number.isInteger(raw.clarificationsAsked) && raw.clarificationsAsked >= 0
    ? raw.clarificationsAsked
    : 0
  const interviewDismissed = Boolean(raw.interviewDismissed)
  const interviewNudged = Boolean(raw.interviewNudged)
  const lastClarifications = normalizeLastClarificationsState(raw.lastClarifications)
  const nonNegIntOrNull = v => (Number.isInteger(v) && v >= 0 ? v : null)
  const advisoryRuns = nonNegIntOrNull(raw.advisoryRuns) ?? nonNegIntOrNull(raw.criticRuns) ?? 0
  const criticRuns = advisoryRuns
  const advisoryLoopsUsed = nonNegIntOrNull(raw.advisoryLoopsUsed) ?? nonNegIntOrNull(raw.criticLoopsUsed) ?? 0
  const criticLoopsUsed = advisoryLoopsUsed
  const lastAdvisory = normalizeLastCriticState(raw.lastAdvisory) ?? normalizeLastCriticState(raw.lastCritic)
  const posInt = v => (Number.isInteger(v) && v >= 0 ? v : 0)
  const advisoryElapsedMs = nonNegIntOrNull(raw.advisoryElapsedMs) ?? nonNegIntOrNull(raw.criticElapsedMs) ?? 0
  const planningStartedAt = typeof raw.planningStartedAt === 'string' && raw.planningStartedAt.trim()
    ? raw.planningStartedAt.trim().slice(0, 64) : null
  const planningStartedAtMs = Number.isInteger(raw.planningStartedAtMs) && raw.planningStartedAtMs >= 0
    ? raw.planningStartedAtMs : null
  const hasCanonicalAdvisory = raw.lastAdvisory !== undefined || raw.advisoryRuns !== undefined
    || raw.advisoryLoopsUsed !== undefined || raw.advisoryElapsedMs !== undefined
  return {
    researchRuns,
    catalogSearches,
    researchArtifact,
    qualityRetries,
    ...(qualityNudged ? { qualityNudged: true } : {}),
    clarificationsAsked,
    ...(interviewDismissed ? { interviewDismissed: true } : {}),
    ...(interviewNudged ? { interviewNudged: true } : {}),
    ...(lastClarifications !== null ? { lastClarifications } : {}),
    criticRuns,
    criticLoopsUsed,
    ...(lastAdvisory !== null ? { lastCritic: lastAdvisory, lastAdvisory } : {}),
    ...(hasCanonicalAdvisory ? { advisoryRuns, advisoryLoopsUsed, advisoryElapsedMs } : {}),
    ...(planningStartedAt ? { planningStartedAt } : {}),
    ...(planningStartedAtMs !== null ? { planningStartedAtMs } : {}),
    planningBudgetMs: posInt(raw.planningBudgetMs),
    researchElapsedMs: posInt(raw.researchElapsedMs),
    criticElapsedMs: advisoryElapsedMs,
  }
}

function normalizePlanningStateValue(raw, phase) {
  if (phase !== 'planning') return null
  return typeof raw === 'string' && VALID_PLANNING_STATE_SET.has(raw) ? raw : 'drafting'
}

function normalizePlanningBlockedReason(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().slice(0, 120)
  return clean || null
}

function normalizePlanningDiagnostics(raw) {
  if (!isPlainObject(raw)) return null
  const gate = typeof raw.gate === 'string' && raw.gate.trim() ? raw.gate.trim().slice(0, 80) : null
  const detail = typeof raw.detail === 'string' ? raw.detail.trim().slice(0, 800) : ''
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim().slice(0, 64) : null
  const elapsedMs = Number.isInteger(raw.elapsedMs) && raw.elapsedMs >= 0 ? raw.elapsedMs : 0
  const lastVerdict = typeof raw.lastCriticVerdict === 'string' && raw.lastCriticVerdict.trim()
    ? raw.lastCriticVerdict.trim().slice(0, 40) : null
  if (!gate && !detail) return null
  return {
    gate: gate ?? 'planning',
    detail,
    updatedAt,
    elapsedMs,
    lastCriticVerdict: lastVerdict,
  }
}

function normalizeProposalTaskEntry(raw) {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : null
  if (!id) return null
  return {
    id,
    subject: typeof raw.subject === 'string' ? raw.subject.trim().slice(0, 200) : id,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 12_000) : '',
    mode: raw.mode === 'worktree' ? 'worktree' : 'readonly',
    writeScopes: normalizeOptionalStringArray(raw.writeScopes, 64).map(s => s.slice(0, 260)),
    blockedBy: normalizeOptionalStringArray(raw.blockedBy, 64).map(s => s.slice(0, 64)),
    milestoneId: typeof raw.milestoneId === 'string' && raw.milestoneId.trim() ? raw.milestoneId.trim().slice(0, 64) : 'M1',
    assertionIds: normalizeOptionalStringArray(raw.assertionIds, 64).map(s => s.slice(0, 64)),
    personaSlug: typeof raw.personaSlug === 'string' && raw.personaSlug.trim() ? raw.personaSlug.trim().slice(0, 120) : null,
    personaName: typeof raw.personaName === 'string' && raw.personaName.trim() ? raw.personaName.trim().slice(0, 160) : null,
    personaEmoji: typeof raw.personaEmoji === 'string' && raw.personaEmoji.trim() ? raw.personaEmoji.trim().slice(0, 16) : null,
    skills: normalizeOptionalStringArray(raw.skills, 24).map(s => s.slice(0, 120)),
    toolGroups: normalizeOptionalStringArray(raw.toolGroups, 24).map(s => s.slice(0, 80)),
  }
}

function normalizePendingReviewState(raw) {
  if (!isPlainObject(raw)) return null
  const candidatePlanHash = typeof raw.candidatePlanHash === 'string' && /^[a-f0-9]{64}$/u.test(raw.candidatePlanHash)
    ? raw.candidatePlanHash : null
  if (!candidatePlanHash) return null
  const proposal = isPlainObject(raw.proposal) ? raw.proposal : {}
  // Bounded proposal snapshot: keep compact candidate details so `/mission critic`
  // evaluates the real pending proposal even after HMR/restart.
  const proposalTasks = Array.isArray(proposal.tasks)
    ? proposal.tasks.map(normalizeProposalTaskEntry).filter(Boolean).slice(0, 64)
    : null
  const proposalMilestones = Array.isArray(proposal.milestones)
    ? proposal.milestones.map(normalizeMilestoneEntry).filter(Boolean).slice(0, 64)
    : null
  const proposalAssertions = Array.isArray(proposal.validationContract)
    ? proposal.validationContract.map(normalizeAssertionEntry).filter(Boolean).slice(0, 512)
    : null
  const proposalDesignOptions = Array.isArray(proposal.designOptions)
    ? normalizeDesignOptionsState(proposal.designOptions)
    : null
  const proposalRisks = Array.isArray(proposal.risks)
    ? normalizeRisksState(proposal.risks)
    : null
  const proposalCaps = isPlainObject(proposal.capabilities)
    ? normalizeCapabilitiesState(proposal.capabilities)
    : null
  const proposalClarifications = isPlainObject(proposal.clarifications)
    ? normalizePlanClarificationsState(proposal.clarifications)
    : null
  const compactProposal = {
    title: typeof proposal.title === 'string' ? proposal.title.slice(0, 200) : '',
    summary: typeof proposal.summary === 'string' ? proposal.summary.slice(0, 8_000) : '',
    basePlanHash: typeof proposal.basePlanHash === 'string' ? proposal.basePlanHash.slice(0, 64) : null,
    ...(proposalTasks ? { tasks: proposalTasks } : {}),
    ...(proposalMilestones ? { milestones: proposalMilestones } : {}),
    ...(proposalAssertions ? { validationContract: proposalAssertions } : {}),
    ...(proposalDesignOptions ? { designOptions: proposalDesignOptions } : {}),
    ...(proposalRisks ? { risks: proposalRisks } : {}),
    ...(proposalCaps ? { capabilities: proposalCaps } : {}),
    ...(proposalClarifications ? { clarifications: proposalClarifications } : {}),
  }
  const status = VALID_PENDING_REVIEW_STATUSES.includes(raw.status) ? raw.status : 'resumable'
  const advisory = normalizeLastCriticState(raw.advisory) ?? normalizeLastCriticState(raw.advisoryCritic)
  const bypassed = raw.advisorBypassedByLoopCap === true || raw.criticBypassedByLoopCap === true
  return {
    candidatePlanHash,
    proposal: compactProposal,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt.slice(0, 64) : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt.slice(0, 64) : null,
    status,
    ...(bypassed ? { criticBypassedByLoopCap: true, advisorBypassedByLoopCap: true } : {}),
    ...(advisory !== null ? { advisoryCritic: advisory, advisory } : {}),
  }
}

function normalizeMilestoneEntry(raw, index) {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null
  if (!id) return null
  return {
    id,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 180) : id,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 4_000) : '',
    order: Number.isInteger(raw.order) && raw.order >= 0 ? raw.order : index,
    status: ['pending', 'active', 'validated', 'failed'].includes(raw.status) ? raw.status : (index === 0 ? 'active' : 'pending'),
  }
}

function normalizeAssertionEntry(raw) {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null
  if (!id) return null
  return {
    id,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 4_000) : '',
    milestoneId: typeof raw.milestoneId === 'string' && raw.milestoneId.trim() ? raw.milestoneId.trim() : 'M1',
    verifyHint: typeof raw.verifyHint === 'string' ? raw.verifyHint.slice(0, 2_000) : '',
    required: raw.required !== false,
    verifier: ['scrutiny', 'user_testing', 'both'].includes(raw.verifier) ? raw.verifier : 'both',
    ...(raw.synthesized === true ? { synthesized: true } : {}),
  }
}

function normalizeTaskSalvageableState(raw) {
  if (!isPlainObject(raw)) return null
  const changedFiles = normalizeOptionalStringArray(raw.changedFiles ?? raw.changed_files, 512).map(s => s.slice(0, 300))
  let commits
  if (Array.isArray(raw.commits)) {
    commits = raw.commits
      .filter(c => typeof c === 'string' && c.trim())
      .map(c => c.trim().slice(0, 120))
      .slice(0, 64)
  } else if (Number.isInteger(raw.commits) && raw.commits >= 0) {
    commits = raw.commits
  }
  const hasCommits = typeof raw.hasCommits === 'boolean'
    ? raw.hasCommits
    : (Array.isArray(commits) ? commits.length > 0 : (typeof commits === 'number' ? commits > 0 : false))
  const violatingPaths = Array.isArray(raw.violatingPaths)
    ? normalizeOptionalStringArray(raw.violatingPaths, 128).map(s => s.slice(0, 300))
    : null
  return {
    ...(typeof raw.salvageable === 'boolean' ? { salvageable: raw.salvageable } : {}),
    hasCommits,
    ...(typeof raw.clean === 'boolean' ? { clean: raw.clean } : {}),
    ...(Number.isInteger(raw.dirtyCount) && raw.dirtyCount >= 0 ? { dirtyCount: raw.dirtyCount } : {}),
    ...(typeof raw.inScope === 'boolean' ? { inScope: raw.inScope } : {}),
    ...(violatingPaths ? { violatingPaths } : {}),
    baseHead: typeof raw.baseHead === 'string' && raw.baseHead.trim() ? raw.baseHead.trim().slice(0, 80) : null,
    headSha: typeof raw.headSha === 'string' && raw.headSha.trim() ? raw.headSha.trim().slice(0, 80) : null,
    branch: typeof raw.branch === 'string' && raw.branch.trim() ? raw.branch.trim().slice(0, 160) : null,
    changedFiles,
    ...(commits !== undefined ? { commits } : {}),
    ...(typeof raw.at === 'number' && Number.isFinite(raw.at) ? { at: raw.at } : {}),
  }
}

function normalizeHostGateState(raw) {
  if (!isPlainObject(raw)) return null
  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : ''
  const status = VALID_HOST_GATE_STATUSES.has(rawStatus)
    ? rawStatus
    : (raw.passed === false ? 'fail' : (raw.passed === true ? 'pass' : 'skipped'))
  const passed = typeof raw.passed === 'boolean'
    ? raw.passed
    : (status === 'pass' || status === 'skipped' || status === 'none')
  const commands = Array.isArray(raw.commands)
    ? raw.commands.slice(0, 32).map(cmd => {
      if (typeof cmd === 'string' && cmd.trim()) return cmd.trim().slice(0, 512)
      if (!isPlainObject(cmd) || typeof cmd.command !== 'string' || !cmd.command.trim()) return null
      return {
        command: cmd.command.trim().slice(0, 512),
        ...(typeof cmd.label === 'string' && cmd.label.trim() ? { label: cmd.label.trim().slice(0, 120) } : {}),
        ...(typeof cmd.ok === 'boolean' ? { ok: cmd.ok } : {}),
        ...(Number.isInteger(cmd.exitCode) ? { exitCode: cmd.exitCode } : {}),
        ...(typeof cmd.durationMs === 'number' && Number.isFinite(cmd.durationMs) && cmd.durationMs >= 0 ? { durationMs: cmd.durationMs } : {}),
        ...(typeof cmd.required === 'boolean' ? { required: cmd.required } : {}),
        ...(typeof cmd.summary === 'string' && cmd.summary.trim() ? { summary: cmd.summary.trim().slice(0, 600) } : {}),
      }
    }).filter(Boolean)
    : []
  const failedCommands = normalizeOptionalStringArray(raw.failedCommands, 32).map(s => s.slice(0, 512))
  const ranAt = typeof raw.ranAt === 'number' && Number.isFinite(raw.ranAt)
    ? raw.ranAt
    : (typeof raw.ranAt === 'string' && raw.ranAt.trim() ? raw.ranAt.trim().slice(0, 64) : null)
  const durationMs = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
    ? raw.durationMs
    : null
  const source = typeof raw.source === 'string' && ['configured', 'auto-detected', 'none'].includes(raw.source.trim())
    ? raw.source.trim()
    : null
  return {
    status,
    passed,
    ...(source ? { source } : {}),
    ranAt,
    durationMs,
    headSha: typeof raw.headSha === 'string' && raw.headSha.trim() ? raw.headSha.trim().slice(0, 80) : null,
    ...(typeof raw.runId === 'string' && raw.runId.trim() ? { runId: raw.runId.trim().slice(0, 128) } : {}),
    commands,
    failedCommands,
    reportName: typeof raw.reportName === 'string' && raw.reportName.trim() ? raw.reportName.trim().slice(0, 200) : null,
    ...(typeof raw.reportPath === 'string' && raw.reportPath.trim() ? { reportPath: raw.reportPath.trim().slice(0, 400) } : {}),
    ...(typeof raw.reason === 'string' && raw.reason.trim() ? { reason: raw.reason.trim().slice(0, 400) } : {}),
    summary: typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 2_000) : '',
  }
}

function normalizeFindingsList(raw) {
  if (!Array.isArray(raw)) return null
  const out = []
  for (const item of raw.slice(0, 64)) {
    if (!isPlainObject(item)) continue
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : null
    const rawAssertionId = item.assertionId ?? item.assertion_id
    const assertionId = typeof rawAssertionId === 'string' && rawAssertionId.trim() ? rawAssertionId.trim().slice(0, 64) : null
    const message = typeof item.message === 'string' ? item.message.trim().slice(0, 1_000) : ''
    if (!id && !message) continue
    const severity = typeof item.severity === 'string' && item.severity.trim() ? item.severity.trim().slice(0, 40) : 'warning'
    const rawFileLine = item.fileLine ?? item.file_line
    const fileLine = typeof rawFileLine === 'string' && rawFileLine.trim() ? rawFileLine.trim().slice(0, 260) : null
    out.push({
      ...(id ? { id } : {}),
      ...(assertionId ? { assertionId } : {}),
      severity,
      ...(fileLine ? { fileLine } : {}),
      ...(typeof item.file === 'string' && item.file.trim() ? { file: item.file.trim().slice(0, 260) } : {}),
      ...(Number.isInteger(item.line) && item.line >= 0 ? { line: item.line } : {}),
      message,
    })
  }
  return out
}

function normalizeBlockerEntry(item) {
  if (!isPlainObject(item)) return null
  const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : null
  const rawAssertionId = item.assertionId ?? item.assertion_id
  const assertionId = typeof rawAssertionId === 'string' && rawAssertionId.trim() ? rawAssertionId.trim().slice(0, 64) : null
  const message = typeof item.message === 'string' ? item.message.trim().slice(0, 2_000) : ''
  if (!id && !assertionId && !message) return null
  return {
    ...(id ? { id } : {}),
    ...(assertionId ? { assertionId } : {}),
    ...(typeof item.severity === 'string' && item.severity.trim() ? { severity: item.severity.trim().slice(0, 40) } : {}),
    ...(typeof item.status === 'string' && item.status.trim() ? { status: item.status.trim().slice(0, 40) } : {}),
    ...(typeof item.fingerprint === 'string' && item.fingerprint.trim() ? { fingerprint: item.fingerprint.trim().slice(0, 200) } : {}),
    ...(Number.isInteger(item.firstRound) && item.firstRound >= 0 ? { firstRound: item.firstRound } : {}),
    ...(Number.isInteger(item.lastRound) && item.lastRound >= 0 ? { lastRound: item.lastRound } : {}),
    ...(Number.isInteger(item.firstSeenRound) && item.firstSeenRound >= 0 ? { firstSeenRound: item.firstSeenRound } : {}),
    ...(Number.isInteger(item.lastSeenRound) && item.lastSeenRound >= 0 ? { lastSeenRound: item.lastSeenRound } : {}),
    ...(Number.isInteger(item.resolvedInRound) && item.resolvedInRound >= 0 ? { resolvedInRound: item.resolvedInRound } : {}),
    ...(Number.isInteger(item.round) && item.round >= 0 ? { round: item.round } : {}),
    ...(typeof item.fileLine === 'string' && item.fileLine.trim() ? { fileLine: item.fileLine.trim().slice(0, 260) } : {}),
    message,
  }
}

function normalizeBlockerLedgerState(raw) {
  if (Array.isArray(raw)) {
    return raw.slice(0, 64).map(normalizeBlockerEntry).filter(Boolean)
  }
  if (!isPlainObject(raw)) return null
  const entries = Array.isArray(raw.entries)
    ? raw.entries.slice(0, 64).map(normalizeBlockerEntry).filter(Boolean)
    : []
  const items = Array.isArray(raw.items) && entries.length === 0
    ? raw.items.slice(0, 64).map(normalizeBlockerEntry).filter(Boolean)
    : null
  const out = {
    entries: items ?? entries,
    ...(Number.isInteger(raw.round) && raw.round >= 0 ? { round: raw.round } : {}),
    ...(typeof raw.milestoneId === 'string' && raw.milestoneId.trim() ? { milestoneId: raw.milestoneId.trim().slice(0, 64) } : {}),
    ...(typeof raw.headSha === 'string' && raw.headSha.trim() ? { headSha: raw.headSha.trim().slice(0, 80) } : {}),
    ...(typeof raw.prevHeadSha === 'string' && raw.prevHeadSha.trim() ? { prevHeadSha: raw.prevHeadSha.trim().slice(0, 80) } : {}),
    ...(isPlainObject(raw.counts) ? { counts: { ...raw.counts } } : {}),
    ...(typeof raw.scopeDriftWarning === 'boolean'
      ? { scopeDriftWarning: raw.scopeDriftWarning }
      : (typeof raw.scopeDriftWarning === 'string' && raw.scopeDriftWarning.trim()
        ? { scopeDriftWarning: raw.scopeDriftWarning.trim().slice(0, 600) }
        : {})),
    ...(Array.isArray(raw.scopeDriftReasons)
      ? { scopeDriftReasons: normalizeOptionalStringArray(raw.scopeDriftReasons, 24).map(s => s.slice(0, 400)) }
      : {}),
    ...(Array.isArray(raw.unrelatedBlockers)
      ? { unrelatedBlockers: normalizeOptionalStringArray(raw.unrelatedBlockers, 24).map(s => s.slice(0, 400)) }
      : {}),
    ...(Number.isInteger(raw.resolvedCount) && raw.resolvedCount >= 0 ? { resolvedCount: raw.resolvedCount } : {}),
    ...(Number.isInteger(raw.unresolvedCount) && raw.unresolvedCount >= 0 ? { unresolvedCount: raw.unresolvedCount } : {}),
    ...(typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
  }
  return out
}

function normalizeLastValidationState(raw) {
  if (!isPlainObject(raw)) return null
  const next = { ...raw }
  if (Array.isArray(raw.adversarialChecks)) {
    next.adversarialChecks = raw.adversarialChecks
      .filter(s => typeof s === 'string' && s.trim())
      .map(s => s.trim().slice(0, 600))
      .slice(0, 24)
  } else if (raw.adversarialChecks !== undefined) {
    delete next.adversarialChecks
  }
  if (typeof raw.sameModelAsWorker === 'boolean') {
    next.sameModelAsWorker = raw.sameModelAsWorker
  } else if (raw.sameModelAsWorker !== undefined) {
    delete next.sameModelAsWorker
  }
  if (raw.hostGate !== undefined) {
    const cleanGate = normalizeHostGateState(raw.hostGate)
    if (cleanGate) next.hostGate = cleanGate
    else delete next.hostGate
  }
  if (raw.findings !== undefined) {
    const cleanFindings = normalizeFindingsList(raw.findings)
    if (cleanFindings) next.findings = cleanFindings
    else delete next.findings
  }
  if (raw.blockerLedger !== undefined) {
    const cleanLedger = normalizeBlockerLedgerState(raw.blockerLedger)
    if (cleanLedger) next.blockerLedger = cleanLedger
    else delete next.blockerLedger
  }
  if (raw.scopeDriftWarning !== undefined) {
    if (typeof raw.scopeDriftWarning === 'boolean') {
      next.scopeDriftWarning = raw.scopeDriftWarning
    } else if (typeof raw.scopeDriftWarning === 'string' && raw.scopeDriftWarning.trim()) {
      next.scopeDriftWarning = raw.scopeDriftWarning.trim().slice(0, 600)
    } else if (Array.isArray(raw.scopeDriftWarning)) {
      next.scopeDriftWarning = normalizeOptionalStringArray(raw.scopeDriftWarning, 16).map(s => s.slice(0, 400))
    } else {
      delete next.scopeDriftWarning
    }
  }
  if (raw.scopeDriftReasons !== undefined) {
    if (Array.isArray(raw.scopeDriftReasons)) {
      next.scopeDriftReasons = normalizeOptionalStringArray(raw.scopeDriftReasons, 24).map(s => s.slice(0, 400))
    } else {
      delete next.scopeDriftReasons
    }
  }
  return next
}

function normalizeAssertionResultEntry(raw) {
  if (!isPlainObject(raw)) return null
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null
  if (!['pass', 'fail', 'blocked'].includes(raw.status)) return null
  if (typeof raw.evidence !== 'string' || !raw.evidence.trim()) return null
  return { id: raw.id.trim(), status: raw.status, evidence: raw.evidence.slice(0, 4_000) }
}

function normalizeMilestoneValidationRecord(raw) {
  if (!isPlainObject(raw)) return null
  const kind = value => (isPlainObject(value)
    ? {
      verdict: typeof value.verdict === 'string' ? value.verdict : null,
      passed: Boolean(value.passed),
      skipped: Boolean(value.skipped),
      summary: typeof value.summary === 'string' ? value.summary.slice(0, 4_000) : '',
      assertionResults: Array.isArray(value.assertionResults)
        ? value.assertionResults.map(normalizeAssertionResultEntry).filter(Boolean)
        : [],
      at: Number.isFinite(value.at) ? value.at : null,
      headSha: typeof value.headSha === 'string' ? value.headSha : null,
      planHash: typeof value.planHash === 'string' ? value.planHash : null,
      ...(typeof value.snapshotSha256 === 'string' && value.snapshotSha256 ? { snapshotSha256: value.snapshotSha256 } : {}),
      ...(typeof value.error === 'string' ? { error: value.error.slice(0, 2_000) } : {}),
    }
    : null)
  return {
    status: ['pending', 'validated', 'failed'].includes(raw.status) ? raw.status : 'pending',
    unlocked: Boolean(raw.unlocked || raw.status === 'validated'),
    unlockedAt: Number.isFinite(raw.unlockedAt) ? raw.unlockedAt : null,
    unlockedHeadSha: typeof raw.unlockedHeadSha === 'string' ? raw.unlockedHeadSha : null,
    unlockedPlanHash: typeof raw.unlockedPlanHash === 'string' ? raw.unlockedPlanHash : null,
    validatedAt: Number.isFinite(raw.validatedAt) ? raw.validatedAt : null,
    validatedHeadSha: typeof raw.validatedHeadSha === 'string' ? raw.validatedHeadSha : null,
    validatedPlanHash: typeof raw.validatedPlanHash === 'string' ? raw.validatedPlanHash : null,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : null,
    assertionResults: Array.isArray(raw.assertionResults)
      ? raw.assertionResults.map(normalizeAssertionResultEntry).filter(Boolean)
      : [],
    scrutiny: kind(raw.scrutiny),
    user_testing: kind(raw.user_testing),
    ...(kind(raw.single) ? { single: kind(raw.single) } : {}),
  }
}

function normalizeValidationContractState(raw) {
  if (!isPlainObject(raw)) return {}
  return Object.fromEntries(
    Object.entries(raw)
      .map(([id, record]) => {
        const normalized = normalizeMilestoneValidationRecord(record)
        return normalized ? [id, normalized] : null
      })
      .filter(Boolean),
  )
}

export const VALIDATION_BUDGET_SCOPES = Object.freeze(['milestone', 'mission'])
// Up to 64 milestones + `__final__` + `__mission__` buckets.
const MAX_VALIDATION_BUDGET_BUCKETS = 66

/**
 * Normalize the durable per-bucket validation budget. `seed` supplies counters
 * for legacy snapshots that predate the budget block, so a reload can never
 * hand an in-flight Mission a fresh allowance.
 */
function normalizeValidationBudgetKindEntry(raw) {
  if (!isPlainObject(raw)) return null
  return {
    attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
    rounds: Number.isInteger(raw.rounds) && raw.rounds >= 0 ? raw.rounds : 0,
    ...(Number.isInteger(raw.max) && raw.max >= 1 ? { max: raw.max } : {}),
  }
}

function normalizeValidationBudgetState(raw, { maxRounds, seedAttempts = 0, seedRounds = 0 } = {}) {
  const fallbackMax = Number.isInteger(maxRounds) && maxRounds >= 1 ? maxRounds : DEFAULT_MAX_VALIDATION_ROUNDS
  const source = isPlainObject(raw) ? raw : {}
  const buckets = {}
  if (isPlainObject(source.buckets)) {
    for (const [key, entry] of Object.entries(source.buckets).slice(0, MAX_VALIDATION_BUDGET_BUCKETS)) {
      if (!isPlainObject(entry) || typeof key !== 'string' || !key) continue
      let cleanKinds
      if (isPlainObject(entry.kinds)) {
        cleanKinds = {}
        for (const k of ['scrutiny', 'user_testing']) {
          const normalized = normalizeValidationBudgetKindEntry(entry.kinds[k])
          if (normalized) cleanKinds[k] = normalized
        }
      }
      buckets[key] = {
        attempts: Number.isInteger(entry.attempts) && entry.attempts >= 0 ? entry.attempts : 0,
        rounds: Number.isInteger(entry.rounds) && entry.rounds >= 0 ? entry.rounds : 0,
        ...(Number.isInteger(entry.max) && entry.max >= 1 ? { max: entry.max } : {}),
        ...(cleanKinds && Object.keys(cleanKinds).length > 0 ? { kinds: cleanKinds } : {}),
      }
    }
  }
  const empty = Object.keys(buckets).length === 0
  if (empty && (seedAttempts > 0 || seedRounds > 0)) {
    // Legacy snapshot: attribute the spent budget to the mission-wide bucket so
    // the old one-budget-for-everything semantics stay intact until the plan is
    // re-approved.
    buckets.__mission__ = { attempts: seedAttempts, rounds: seedRounds }
  }
  const blockedKind = source.blockedKind === 'scrutiny' || source.blockedKind === 'user_testing'
    ? source.blockedKind
    : null
  return {
    scope: VALIDATION_BUDGET_SCOPES.includes(source.scope)
      ? source.scope
      : (empty && (seedAttempts > 0 || seedRounds > 0) ? 'mission' : 'milestone'),
    maxRounds: Number.isInteger(source.maxRounds) && source.maxRounds >= 1 ? source.maxRounds : fallbackMax,
    buckets,
    // ADR-0001: preserve refused bucket across persist/reload so escalation
    // never wedges between mission_validate and mission_complete.
    blockedBucket: typeof source.blockedBucket === 'string' && source.blockedBucket ? source.blockedBucket : null,
    ...(blockedKind ? { blockedKind } : {}),
    updatedAt: Number.isFinite(source.updatedAt) ? source.updatedAt : null,
  }
}

function normalizeValidationHistoryEntry(raw) {
  if (!isPlainObject(raw)) return null
  return {
    kind: typeof raw.kind === 'string' ? raw.kind : null,
    validatorKind: typeof raw.validatorKind === 'string' ? raw.validatorKind : (typeof raw.kind === 'string' ? raw.kind : null),
    validatorName: typeof raw.validatorName === 'string' && raw.validatorName ? raw.validatorName : null,
    childId: typeof raw.childId === 'string' && raw.childId ? raw.childId : null,
    ...(isPlainObject(raw.childIds)
      ? {
        childIds: {
          scrutiny: typeof raw.childIds.scrutiny === 'string' ? raw.childIds.scrutiny : null,
          userTesting: typeof raw.childIds.userTesting === 'string' ? raw.childIds.userTesting : null,
        },
      }
      : {}),
    verdict: typeof raw.verdict === 'string' ? raw.verdict : null,
    milestoneId: typeof raw.milestoneId === 'string' ? raw.milestoneId : null,
    round: Number.isInteger(raw.round) ? raw.round : null,
    attempt: Number.isInteger(raw.attempt) ? raw.attempt : null,
    headSha: typeof raw.headSha === 'string' ? raw.headSha : null,
    planHash: typeof raw.planHash === 'string' ? raw.planHash : null,
    stopReason: typeof raw.stopReason === 'string' ? raw.stopReason : null,
    startedAt: typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) ? raw.startedAt : null,
    durationMs: typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? raw.durationMs : null,
    route: typeof raw.route === 'string' ? raw.route : normalizeCompactRoute(raw.route),
    summary: typeof raw.summary === 'string' ? raw.summary.slice(0, 2_000) : '',
    ...(typeof raw.reportName === 'string' && raw.reportName ? { reportName: raw.reportName.slice(0, 200) } : {}),
    assertionResults: Array.isArray(raw.assertionResults)
      ? raw.assertionResults.map(normalizeAssertionResultEntry).filter(Boolean)
      : [],
    ...(raw.hostGate !== undefined && normalizeHostGateState(raw.hostGate)
      ? { hostGate: normalizeHostGateState(raw.hostGate) }
      : {}),
    ...(raw.findings !== undefined && normalizeFindingsList(raw.findings)
      ? { findings: normalizeFindingsList(raw.findings) }
      : {}),
    ...(raw.blockerLedger !== undefined && normalizeBlockerLedgerState(raw.blockerLedger)
      ? { blockerLedger: normalizeBlockerLedgerState(raw.blockerLedger) }
      : {}),
    at: Number.isFinite(raw.at) ? raw.at : null,
  }
}

function normalizeValidatorSideState(raw) {
  if (!isPlainObject(raw)) return null
  return {
    ...(typeof raw.kind === 'string' ? { kind: raw.kind } : {}),
    verdict: typeof raw.verdict === 'string' ? raw.verdict : null,
    milestoneId: typeof raw.milestoneId === 'string' ? raw.milestoneId : null,
    summary: typeof raw.summary === 'string' ? raw.summary.slice(0, 2_000) : '',
    round: Number.isInteger(raw.round) ? raw.round : null,
    attempt: Number.isInteger(raw.attempt) ? raw.attempt : null,
    headSha: typeof raw.headSha === 'string' ? raw.headSha : null,
    planHash: typeof raw.planHash === 'string' ? raw.planHash : null,
    ...(typeof raw.childId === 'string' && raw.childId ? { childId: raw.childId } : {}),
    ...(typeof raw.validatorName === 'string' && raw.validatorName ? { validatorName: raw.validatorName } : {}),
    ...(typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) ? { startedAt: raw.startedAt } : {}),
    ...(typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? { durationMs: raw.durationMs } : {}),
    ...(typeof raw.route === 'string' && raw.route ? { route: raw.route } : {}),
    ...(typeof raw.skipped === 'boolean' ? { skipped: raw.skipped } : {}),
    ...(typeof raw.error === 'string' && raw.error ? { error: raw.error.slice(0, 2_000) } : {}),
    assertionResults: Array.isArray(raw.assertionResults)
      ? raw.assertionResults.map(normalizeAssertionResultEntry).filter(Boolean)
      : [],
    ...(raw.hostGate !== undefined && normalizeHostGateState(raw.hostGate)
      ? { hostGate: normalizeHostGateState(raw.hostGate) }
      : {}),
    ...(raw.findings !== undefined && normalizeFindingsList(raw.findings)
      ? { findings: normalizeFindingsList(raw.findings) }
      : {}),
    ...(raw.blockerLedger !== undefined && normalizeBlockerLedgerState(raw.blockerLedger)
      ? { blockerLedger: normalizeBlockerLedgerState(raw.blockerLedger) }
      : {}),
    at: Number.isFinite(raw.at) ? raw.at : null,
  }
}

function normalizeKeptWorktreeEntry(entry, now) {
  if (!isPlainObject(entry)) return null
  const worktreePath = String(entry.worktreePath ?? entry.cwd ?? '').trim()
  if (!worktreePath) return null
  return {
    worktreePath,
    cwd: typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : worktreePath,
    taskId: typeof entry.taskId === 'string' && entry.taskId ? entry.taskId : null,
    sessionId: typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId : null,
    missionId: typeof entry.missionId === 'string' && entry.missionId ? entry.missionId : null,
    branch: typeof entry.branch === 'string' && entry.branch ? entry.branch : null,
    headSha: typeof entry.headSha === 'string' && entry.headSha ? entry.headSha : null,
    reason: typeof entry.reason === 'string' && entry.reason ? entry.reason : 'kept',
    dirtyCount: Number.isInteger(entry.dirtyCount) && entry.dirtyCount >= 0 ? entry.dirtyCount : 0,
    ignoredCount: Number.isInteger(entry.ignoredCount) && entry.ignoredCount >= 0 ? entry.ignoredCount : 0,
    recordedAt: typeof entry.recordedAt === 'number' && Number.isFinite(entry.recordedAt) ? entry.recordedAt : now(),
  }
}

/**
 * Strictly validate and normalize a tasks array (fields, blockedBy array, duplicates,
 * dangling references, self-dependencies, and cycles).
 * @param {unknown} rawTasks
 * @returns {Array<Record<string, any>>}
 */
export function validateSnapshotTasks(rawTasks) {
  if (!Array.isArray(rawTasks)) {
    throw makeStateError('INVALID_SNAPSHOT', 'Snapshot tasks must be an array.')
  }

  const byId = new Map()
  const normalized = []

  for (let i = 0; i < rawTasks.length; i++) {
    const task = rawTasks[i]
    if (!isPlainObject(task)) {
      throw makeStateError('INVALID_SNAPSHOT', `Task at index ${i} must be a non-null object.`)
    }
    if (typeof task.id !== 'string' || !task.id.trim()) {
      throw makeStateError('INVALID_SNAPSHOT', `Task at index ${i} has invalid or empty id.`)
    }
    const id = task.id.trim()
    if (byId.has(id)) {
      throw makeStateError('INVALID_SNAPSHOT', `Duplicate task id "${id}".`)
    }
    if (typeof task.subject !== 'string' || !task.subject.trim()) {
      throw makeStateError('INVALID_SNAPSHOT', `Task "${id}" has invalid or empty subject.`)
    }
    if (typeof task.description !== 'string' || !task.description.trim()) {
      throw makeStateError('INVALID_SNAPSHOT', `Task "${id}" has invalid or empty description.`)
    }
    if (typeof task.status !== 'string' || !VALID_TASK_STATUS_SET.has(task.status)) {
      throw makeStateError('INVALID_SNAPSHOT', `Task "${id}" has invalid status "${String(task.status)}".`)
    }
    if (typeof task.mode !== 'string' || !VALID_TASK_MODE_SET.has(task.mode)) {
      throw makeStateError('INVALID_SNAPSHOT', `Task "${id}" has invalid mode "${String(task.mode)}".`)
    }
    if (!Array.isArray(task.blockedBy)) {
      throw makeStateError('INVALID_SNAPSHOT', `Task "${id}" must have an array blockedBy field.`)
    }

    const blockedBy = []
    const seenDeps = new Set()
    for (const dep of task.blockedBy) {
      if (typeof dep !== 'string' || !dep.trim()) {
        throw makeStateError('INVALID_SNAPSHOT', `Task "${id}" has an invalid blockedBy entry.`)
      }
      const trimmedDep = dep.trim()
      if (!seenDeps.has(trimmedDep)) {
        seenDeps.add(trimmedDep)
        blockedBy.push(trimmedDep)
      }
    }

    const entry = {
      ...task,
      id,
      subject: task.subject.trim(),
      description: task.description,
      status: task.status,
      mode: task.mode,
      blockedBy,
      writeScopes: Array.isArray(task.writeScopes)
        ? task.writeScopes.filter(s => typeof s === 'string')
        : [],
      milestoneId: typeof task.milestoneId === 'string' && task.milestoneId.trim() ? task.milestoneId.trim() : 'M1',
      assertionIds: normalizeOptionalStringArray(task.assertionIds),
      origin: task.origin === 'fix' ? 'fix' : 'plan',
      fixForAssertions: normalizeOptionalStringArray(task.fixForAssertions),
      supersedesTaskIds: normalizeOptionalStringArray(task.supersedesTaskIds),
      supersededBy: typeof task.supersededBy === 'string' && task.supersededBy.trim() ? task.supersededBy.trim() : null,
      personaSlug: typeof task.personaSlug === 'string' && task.personaSlug.trim() ? task.personaSlug.trim().slice(0, 120) : null,
      personaName: typeof task.personaName === 'string' && task.personaName.trim() ? task.personaName.trim().slice(0, 160) : null,
      personaEmoji: typeof task.personaEmoji === 'string' && task.personaEmoji.trim() ? task.personaEmoji.trim().slice(0, 16) : null,
      skills: normalizeOptionalStringArray(task.skills, 24).map(s => s.slice(0, 120)),
      toolGroups: normalizeOptionalStringArray(task.toolGroups, 24).map(s => s.slice(0, 80)),
      childId: typeof task.childId === 'string' && task.childId ? task.childId : null,
      lastError: typeof task.lastError === 'string' && task.lastError ? task.lastError.slice(0, 1_000) : null,
      runHistory: Array.isArray(task.runHistory)
        ? task.runHistory.map(normalizeTaskRunHistoryEntry).filter(Boolean).slice(-MAX_TASK_RUN_HISTORY)
        : [],
      route: normalizeTaskRoute(task.route),
      blockInfo: normalizeTaskBlockInfo(task.blockInfo),
      scopeExpansions: normalizeTaskScopeExpansions(task.scopeExpansions),
    }
    const salvageable = normalizeTaskSalvageableState(task.salvageable)
    if (salvageable) entry.salvageable = salvageable
    else delete entry.salvageable
    byId.set(id, entry)
    normalized.push(entry)
  }

  // Validate references (self-dependency & dangling blockedBy).
  for (const task of normalized) {
    for (const dep of task.blockedBy) {
      if (dep === task.id) {
        throw makeStateError('INVALID_SNAPSHOT', `Task "${task.id}" cannot depend on itself.`)
      }
      if (!byId.has(dep)) {
        throw makeStateError('INVALID_SNAPSHOT', `Task "${task.id}" references missing blockedBy task "${dep}".`)
      }
    }
  }

  // Detect cycles via 3-color DFS (0 = unvisited, 1 = visiting, 2 = visited).
  const color = new Map()
  const visit = id => {
    const state = color.get(id) ?? 0
    if (state === 1) {
      throw makeStateError('INVALID_SNAPSHOT', `Dependency cycle detected involving task "${id}".`)
    }
    if (state === 2) return
    color.set(id, 1)
    for (const dep of byId.get(id).blockedBy) {
      visit(dep)
    }
    color.set(id, 2)
  }
  for (const task of normalized) {
    visit(task.id)
  }

  return normalized
}

function migrateV1ToV2(v1, now) {
  const tasks = Array.isArray(v1.tasks)
    ? v1.tasks.map(t => {
      if (!isPlainObject(t)) return t
      const inferredMode = t.mode ?? (Array.isArray(t.writeScopes) && t.writeScopes.length > 0 ? 'worktree' : 'readonly')
      return {
        ...t,
        mode: inferredMode,
        status: t.status ?? 'pending',
        writeScopes: Array.isArray(t.writeScopes) ? [...t.writeScopes] : [],
        blockedBy: Array.isArray(t.blockedBy) ? [...t.blockedBy] : [],
      }
    })
    : v1.tasks

  return {
    ...v1,
    version: 2,
    title: v1.title ?? null,
    summary: v1.summary ?? null,
    phase: v1.phase ?? 'planning',
    paused: Boolean(v1.paused),
    approved: Boolean(v1.approved),
    validationCycle: Number.isInteger(v1.validationCycle) ? v1.validationCycle : 0,
    validatedCycle: Number.isInteger(v1.validatedCycle) ? v1.validatedCycle : -1,
    lastValidation: isPlainObject(v1.lastValidation) ? { ...v1.lastValidation } : null,
    tasks,
    worktrees: cloneShallowObject(v1.worktrees),
    history: Array.isArray(v1.history) ? v1.history.map(h => (isPlainObject(h) ? { ...h } : h)) : [],
    createdAt: typeof v1.createdAt === 'number' && Number.isFinite(v1.createdAt) ? v1.createdAt : now(),
    updatedAt: typeof v1.updatedAt === 'number' && Number.isFinite(v1.updatedAt) ? v1.updatedAt : now(),
    completedAt: typeof v1.completedAt === 'number' && Number.isFinite(v1.completedAt) ? v1.completedAt : null,
  }
}

function inferV2ValidationAttempts(v2) {
  if (Number.isInteger(v2.validationAttempts) && v2.validationAttempts >= 0) {
    return v2.validationAttempts
  }
  if (isPlainObject(v2.lastValidation) && Number.isInteger(v2.lastValidation.round) && v2.lastValidation.round >= 0) {
    return v2.lastValidation.round
  }
  if (Array.isArray(v2.history)) {
    const validatorRuns = v2.history.filter(h => isPlainObject(h) && h.role === 'validator').length
    if (validatorRuns > 0) return validatorRuns
  }
  return isPlainObject(v2.lastValidation) ? 1 : 0
}

function migrateV2ToV3(v2, now) {
  const attempts = inferV2ValidationAttempts(v2)
  const roundsUsed = Number.isInteger(v2.roundsUsed) && v2.roundsUsed >= 0 ? v2.roundsUsed : attempts
  const attemptsRun = Number.isInteger(v2.attemptsRun) && v2.attemptsRun >= 0 ? v2.attemptsRun : attempts
  const maxValidationRounds =
    Number.isInteger(v2.maxValidationRounds) && v2.maxValidationRounds >= 1
      ? v2.maxValidationRounds
      : DEFAULT_MAX_VALIDATION_ROUNDS

  return {
    ...v2,
    version: 3,
    goalId: typeof v2.goalId === 'string' && v2.goalId ? v2.goalId : null,
    finalSummary: typeof v2.finalSummary === 'string' ? v2.finalSummary : null,
    validationAttempts: attempts,
    roundsUsed,
    attemptsRun,
    maxValidationRounds,
    validationInterrupted: Boolean(v2.validationInterrupted),
    sealedWithWarning: Boolean(v2.sealedWithWarning),
    activeJobs: Array.isArray(v2.activeJobs)
      ? v2.activeJobs.map(j => normalizeActiveJob(j, now)).filter(Boolean)
      : [],
    keptWorktrees: Array.isArray(v2.keptWorktrees)
      ? v2.keptWorktrees.map(k => normalizeKeptWorktreeEntry(k, now)).filter(Boolean)
      : [],
    revision: Number.isInteger(v2.revision) && v2.revision >= 0 ? v2.revision : 0,
  }
}

function migrateV3ToV4(v3, now) {
  const attemptsRun = Number.isInteger(v3.attemptsRun) && v3.attemptsRun >= 0 ? v3.attemptsRun : 0
  const roundsUsed = Number.isInteger(v3.roundsUsed) && v3.roundsUsed >= 0 ? v3.roundsUsed : attemptsRun
  return {
    ...v3,
    version: 4,
    validationBudget: {
      ...normalizeValidationBudgetState(null, {
        maxRounds: v3.maxValidationRounds,
        seedAttempts: attemptsRun,
        seedRounds: roundsUsed,
      }),
      // Pre-v4 Missions were budgeted mission-wide; keep that even when no
      // attempt has been spent yet, so an upgrade cannot hand out per-milestone
      // allowances the user never configured.
      scope: 'mission',
    },
    validationBudgetSeededAt: Number.isFinite(v3.createdAt) ? v3.createdAt : now(),
  }
}

/**
 * Pure migration chain `v1 -> v2 -> v3 -> v4` with strict schema validation.
 * Never mutates `raw`. Throws with `error.code === 'UNSUPPORTED_VERSION'` for `version > SCHEMA_VERSION`
 * or `error.code === 'INVALID_SNAPSHOT'` for malformed snapshots.
 * @param {unknown} raw
 * @param {{ now?: () => number }} [options]
 * @returns {Record<string, any>}
 */
export function migrateSnapshot(raw, { now = Date.now } = {}) {
  if (!isPlainObject(raw)) {
    throw makeStateError('INVALID_SNAPSHOT', 'Snapshot must be a non-null JSON object.')
  }

  const rawVersion = raw.version === undefined ? 1 : raw.version
  if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion < 1) {
    throw makeStateError('INVALID_SNAPSHOT', `Invalid snapshot version: ${String(raw.version)}.`)
  }
  if (rawVersion > SCHEMA_VERSION) {
    throw makeStateError(
      'UNSUPPORTED_VERSION',
      `Snapshot version ${rawVersion} is newer than supported schema version ${SCHEMA_VERSION}.`,
    )
  }

  let current = { ...raw }
  if (rawVersion === 1) {
    current = migrateV1ToV2(current, now)
  }
  if (current.version === 2) {
    current = migrateV2ToV3(current, now)
  }
  if (current.version === 3) {
    current = migrateV3ToV4(current, now)
  }

  // Validate & normalize v3 shape strictly.
  if (typeof current.objective !== 'string' || !current.objective.trim()) {
    throw makeStateError('INVALID_SNAPSHOT', 'Snapshot objective must be a non-empty string.')
  }
  if (typeof current.phase !== 'string' || !VALID_PHASE_SET.has(current.phase)) {
    throw makeStateError('INVALID_SNAPSHOT', `Invalid snapshot phase: "${String(current.phase)}".`)
  }

  const tasks = validateSnapshotTasks(current.tasks)
  const validationAttempts =
    Number.isInteger(current.validationAttempts) && current.validationAttempts >= 0
      ? current.validationAttempts
      : 0
  const roundsUsed =
    Number.isInteger(current.roundsUsed) && current.roundsUsed >= 0
      ? current.roundsUsed
      : validationAttempts
  const attemptsRun =
    Number.isInteger(current.attemptsRun) && current.attemptsRun >= 0
      ? current.attemptsRun
      : validationAttempts
  const maxValidationRounds =
    Number.isInteger(current.maxValidationRounds) && current.maxValidationRounds >= 1
      ? current.maxValidationRounds
      : DEFAULT_MAX_VALIDATION_ROUNDS

  const worktrees = isPlainObject(current.worktrees)
    ? Object.fromEntries(
      Object.entries(current.worktrees).map(([k, v]) => [k, isPlainObject(v) ? { ...v } : v]),
    )
    : {}

  const history = Array.isArray(current.history)
    ? current.history.map(h => (isPlainObject(h) ? { ...h } : h))
    : []

  const activeJobs = Array.isArray(current.activeJobs)
    ? current.activeJobs.map(j => normalizeActiveJob(j, now)).filter(Boolean)
    : []

  const keptWorktrees = Array.isArray(current.keptWorktrees)
    ? current.keptWorktrees.map(k => normalizeKeptWorktreeEntry(k, now)).filter(Boolean)
    : []

  const migrated = {
    version: SCHEMA_VERSION,
    ...(typeof current.sessionId === 'string' && current.sessionId ? { sessionId: current.sessionId } : {}),
    id: typeof current.id === 'string' && current.id ? current.id : 'restored',
    objective: current.objective,
    title: typeof current.title === 'string' ? current.title : null,
    summary: typeof current.summary === 'string' ? current.summary : null,
    finalSummary: typeof current.finalSummary === 'string' ? current.finalSummary : null,
    goalId: typeof current.goalId === 'string' && current.goalId ? current.goalId : null,
    phase: current.phase,
    paused: Boolean(current.paused),
    blockedReason: normalizeBlockedReason(current.blockedReason),
    approved: Boolean(current.approved),
    planHash: typeof current.planHash === 'string' && /^[a-f0-9]{64}$/u.test(current.planHash) ? current.planHash : null,
    approvedAt: typeof current.approvedAt === 'string' && !Number.isNaN(Date.parse(current.approvedAt)) ? current.approvedAt : null,
    planVersion: Number.isInteger(current.planVersion) && current.planVersion >= 0 ? current.planVersion : 0,
    planVersions: Array.isArray(current.planVersions)
      ? current.planVersions.map(normalizePlanVersionEntry).filter(Boolean).slice(-MAX_PLAN_VERSIONS)
      : [],
    approvedWriteScopes: Array.isArray(current.approvedWriteScopes)
      ? current.approvedWriteScopes.filter(s => typeof s === 'string').slice(0, 512)
      : null,
    approvedRoutingSnapshot: normalizeApprovedRoutingSnapshot(current.approvedRoutingSnapshot),
    ...normalizeSnapshotPlanSettings(current),
    validationMode: current.validationMode === 'single' ? 'single' : 'dual',
    pendingReapproval: Boolean(current.pendingReapproval),
    lastValidationDiagnostic: Boolean(current.lastValidationDiagnostic),
    integration: normalizeIntegrationState(current.integration),
    milestones: Array.isArray(current.milestones)
      ? current.milestones.map(normalizeMilestoneEntry).filter(Boolean).slice(0, 64)
      : [],
    validationContract: Array.isArray(current.validationContract)
      ? current.validationContract.map(normalizeAssertionEntry).filter(Boolean).slice(0, 512)
      : [],
    milestoneValidations: normalizeValidationContractState(current.milestoneValidations),
    cumulativeValidation: normalizeMilestoneValidationRecord(current.cumulativeValidation),
    validationHistory: Array.isArray(current.validationHistory)
      ? current.validationHistory.map(normalizeValidationHistoryEntry).filter(Boolean).slice(-MAX_VALIDATION_HISTORY)
      : [],
    scrutinyValidation: normalizeValidatorSideState(current.scrutinyValidation),
    userTestingValidation: normalizeValidatorSideState(current.userTestingValidation),
    artifactsDir: typeof current.artifactsDir === 'string' ? current.artifactsDir : null,
    designOptions: normalizeDesignOptionsState(current.designOptions),
    risks: normalizeRisksState(current.risks),
    capabilities: normalizeCapabilitiesState(current.capabilities),
    capabilityGrants: normalizeCapabilityGrantsState(current.capabilityGrants),
    repoMirror: normalizeRepoMirrorState(current.repoMirror),
    ...(current.deepPlanning === true ? { deepPlanning: true } : {}),
    ...(normalizePlanClarificationsState(current.clarifications)
      ? { clarifications: normalizePlanClarificationsState(current.clarifications) }
      : {}),
    ...(normalizePlanningStatsState(current.planningStats)
      ? { planningStats: normalizePlanningStatsState(current.planningStats) }
      : {}),
    ...(normalizeLastCriticState(current.advisory)
      ? { advisory: normalizeLastCriticState(current.advisory) }
      : {}),
    planningState: normalizePlanningStateValue(current.planningState, current.phase),
    planningBlockedReason: current.phase === 'planning' ? normalizePlanningBlockedReason(current.planningBlockedReason) : null,
    ...(normalizePlanningDiagnostics(current.planningDiagnostics)
      ? { planningDiagnostics: normalizePlanningDiagnostics(current.planningDiagnostics) } : {}),
    ...(normalizePendingReviewState(current.pendingReview)
      ? { pendingReview: normalizePendingReviewState(current.pendingReview) } : {}),
    validatedHeadSha: typeof current.validatedHeadSha === 'string' ? current.validatedHeadSha : null,
    validatedPlanHash: typeof current.validatedPlanHash === 'string' ? current.validatedPlanHash : null,
    validationCycle: Number.isInteger(current.validationCycle) ? current.validationCycle : 0,
    validatedCycle: Number.isInteger(current.validatedCycle) ? current.validatedCycle : -1,
    validationAttempts,
    roundsUsed,
    attemptsRun,
    maxValidationRounds,
    validationBudget: normalizeValidationBudgetState(current.validationBudget, {
      maxRounds: maxValidationRounds,
      seedAttempts: attemptsRun,
      seedRounds: roundsUsed,
    }),
    validationInterrupted: Boolean(current.validationInterrupted),
    sealedWithWarning: Boolean(current.sealedWithWarning),
    lastValidation: normalizeLastValidationState(current.lastValidation),
    ...(normalizeBlockerLedgerState(current.blockerLedger)
      ? { blockerLedger: normalizeBlockerLedgerState(current.blockerLedger) }
      : {}),
    tasks,
    worktrees,
    activeJobs,
    recentJobs: Array.isArray(current.recentJobs)
      ? current.recentJobs.map(normalizeRecentJobEntry).filter(Boolean).slice(-MAX_RECENT_JOBS)
      : [],
    keptWorktrees,
    history,
    revision: Number.isInteger(current.revision) && current.revision >= 0 ? current.revision : 0,
    createdAt: typeof current.createdAt === 'number' && Number.isFinite(current.createdAt) ? current.createdAt : now(),
    updatedAt: typeof current.updatedAt === 'number' && Number.isFinite(current.updatedAt) ? current.updatedAt : now(),
    completedAt: typeof current.completedAt === 'number' && Number.isFinite(current.completedAt) ? current.completedAt : null,
  }

  return migrated
}

/**
 * Convert an in-memory Mission plan object into a serializable v3 snapshot.
 * Pure function; accepts injected `now` clock.
 * @param {Record<string, any>} plan
 * @param {{ now?: () => number }} [options]
 */
export function serializePlan(plan, { now = Date.now } = {}) {
  const timestamp = now()
  const validationAttempts =
    Number.isInteger(plan.validationAttempts) && plan.validationAttempts >= 0
      ? plan.validationAttempts
      : (Number.isInteger(plan.roundsUsed) && plan.roundsUsed >= 0 ? plan.roundsUsed : 0)
  const roundsUsed =
    Number.isInteger(plan.roundsUsed) && plan.roundsUsed >= 0
      ? plan.roundsUsed
      : validationAttempts
  const attemptsRun =
    Number.isInteger(plan.attemptsRun) && plan.attemptsRun >= 0
      ? plan.attemptsRun
      : validationAttempts

  let activeJobs = []
  if (plan.jobs instanceof Set && plan.jobs.size > 0) {
    activeJobs = [...plan.jobs]
      .map(job => normalizeActiveJob({
        runId: job?.runId ?? null,
        childId: job?.childId ?? job?.activation?.childId ?? null,
        name: job?.name ?? null,
        taskId: job?.taskId ?? null,
        role: job?.role ?? 'worker',
        mode: job?.mode ?? null,
        worktreeTop: job?.worktreeTop ?? job?.leaseKey ?? null,
        branch: job?.branch ?? null,
        route: job?.route ?? null,
        state: job?.state ?? 'running',
        startedAt: job?.startedAt ?? timestamp,
        deadlineMs: job?.deadlineMs ?? 0,
        validatorKind: job?.validatorKind ?? null,
        integrationWorktree: job?.integrationWorktree ?? null,
        milestoneId: job?.milestoneId ?? null,
        targetHeadSha: job?.targetHeadSha ?? null,
        budgetKey: job?.budgetKey ?? null,
        cumulativeRound: job?.cumulativeRound === true,
        personaSlug: job?.personaSlug ?? null,
        personaName: job?.personaName ?? null,
      }, () => timestamp))
      .filter(Boolean)
  } else if (Array.isArray(plan.activeJobs)) {
    activeJobs = plan.activeJobs.map(j => normalizeActiveJob(j, () => timestamp)).filter(Boolean)
  }

  return {
    version: SCHEMA_VERSION,
    id: plan.id,
    objective: plan.objective,
    title: plan.title ?? null,
    summary: plan.summary ?? null,
    finalSummary: typeof plan.finalSummary === 'string' ? plan.finalSummary : null,
    goalId: plan.goalId ?? null,
    phase: plan.phase,
    paused: Boolean(plan.paused),
    blockedReason: normalizeBlockedReason(plan.blockedReason),
    approved: Boolean(plan.approved),
    planHash: typeof plan.planHash === 'string' ? plan.planHash : null,
    approvedAt: typeof plan.approvedAt === 'string' ? plan.approvedAt : null,
    planVersion: Number.isInteger(plan.planVersion) && plan.planVersion >= 0 ? plan.planVersion : 0,
    planVersions: Array.isArray(plan.planVersions)
      ? plan.planVersions.map(normalizePlanVersionEntry).filter(Boolean).slice(-MAX_PLAN_VERSIONS)
      : [],
    approvedWriteScopes: Array.isArray(plan.approvedWriteScopes)
      ? plan.approvedWriteScopes.filter(s => typeof s === 'string').slice(0, 512)
      : null,
    approvedRoutingSnapshot: normalizeApprovedRoutingSnapshot(plan.approvedRoutingSnapshot),
    ...normalizeSnapshotPlanSettings(plan),
    validationMode: plan.validationMode === 'single' ? 'single' : 'dual',
    pendingReapproval: Boolean(plan.pendingReapproval),
    lastValidationDiagnostic: Boolean(plan.lastValidationDiagnostic),
    integration: normalizeIntegrationState(plan.integration),
    milestones: Array.isArray(plan.milestones)
      ? plan.milestones.map(normalizeMilestoneEntry).filter(Boolean).slice(0, 64)
      : [],
    validationContract: Array.isArray(plan.validationContract)
      ? plan.validationContract.map(normalizeAssertionEntry).filter(Boolean).slice(0, 512)
      : [],
    milestoneValidations: normalizeValidationContractState(plan.milestoneValidations),
    cumulativeValidation: normalizeMilestoneValidationRecord(plan.cumulativeValidation),
    validationHistory: Array.isArray(plan.validationHistory)
      ? plan.validationHistory.map(normalizeValidationHistoryEntry).filter(Boolean).slice(-MAX_VALIDATION_HISTORY)
      : [],
    scrutinyValidation: normalizeValidatorSideState(plan.scrutinyValidation),
    userTestingValidation: normalizeValidatorSideState(plan.userTestingValidation),
    artifactsDir: typeof plan.artifactsDir === 'string' ? plan.artifactsDir : null,
    designOptions: normalizeDesignOptionsState(plan.designOptions),
    risks: normalizeRisksState(plan.risks),
    capabilities: normalizeCapabilitiesState(plan.capabilities),
    capabilityGrants: normalizeCapabilityGrantsState(plan.capabilityGrants),
    repoMirror: normalizeRepoMirrorState(plan.repoMirror),
    ...(plan.deepPlanning === true ? { deepPlanning: true } : {}),
    ...(normalizePlanClarificationsState(plan.clarifications)
      ? { clarifications: normalizePlanClarificationsState(plan.clarifications) }
      : {}),
    ...(normalizePlanningStatsState(plan.planningStats)
      ? { planningStats: normalizePlanningStatsState(plan.planningStats) }
      : {}),
    ...(normalizeLastCriticState(plan.advisory)
      ? { advisory: normalizeLastCriticState(plan.advisory) }
      : {}),
    planningState: normalizePlanningStateValue(plan.planningState, plan.phase),
    planningBlockedReason: plan.phase === 'planning' ? normalizePlanningBlockedReason(plan.planningBlockedReason) : null,
    ...(normalizePlanningDiagnostics(plan.planningDiagnostics)
      ? { planningDiagnostics: normalizePlanningDiagnostics(plan.planningDiagnostics) } : {}),
    ...(normalizePendingReviewState(plan.pendingReview)
      ? { pendingReview: normalizePendingReviewState(plan.pendingReview) } : {}),
    validatedHeadSha: typeof plan.validatedHeadSha === 'string' ? plan.validatedHeadSha : null,
    validatedPlanHash: typeof plan.validatedPlanHash === 'string' ? plan.validatedPlanHash : null,
    validationCycle: Number.isInteger(plan.validationCycle) ? plan.validationCycle : 0,
    validatedCycle: Number.isInteger(plan.validatedCycle) ? plan.validatedCycle : -1,
    validationAttempts,
    roundsUsed,
    attemptsRun,
    maxValidationRounds:
      Number.isInteger(plan.maxValidationRounds) && plan.maxValidationRounds >= 1
        ? plan.maxValidationRounds
        : DEFAULT_MAX_VALIDATION_ROUNDS,
    validationBudget: normalizeValidationBudgetState(plan.validationBudget, {
      maxRounds: plan.maxValidationRounds,
      seedAttempts: attemptsRun,
      seedRounds: roundsUsed,
    }),
    validationInterrupted: Boolean(plan.validationInterrupted),
    sealedWithWarning: Boolean(plan.sealedWithWarning),
    lastValidation: normalizeLastValidationState(plan.lastValidation),
    ...(normalizeBlockerLedgerState(plan.blockerLedger)
      ? { blockerLedger: normalizeBlockerLedgerState(plan.blockerLedger) }
      : {}),
    tasks: Array.isArray(plan.tasks)
      ? plan.tasks.map(task => {
        const blockInfo = normalizeTaskBlockInfo(task?.blockInfo)
        const scopeExpansions = normalizeTaskScopeExpansions(task?.scopeExpansions)
        const salvageable = normalizeTaskSalvageableState(task?.salvageable)
        const serializedTask = {
          ...task,
          blockedBy: Array.isArray(task?.blockedBy) ? [...task.blockedBy] : [],
          writeScopes: Array.isArray(task?.writeScopes) ? [...task.writeScopes] : [],
          runHistory: Array.isArray(task?.runHistory)
            ? task.runHistory.map(normalizeTaskRunHistoryEntry).filter(Boolean).slice(-MAX_TASK_RUN_HISTORY)
            : [],
          blockInfo,
          scopeExpansions,
        }
        if (salvageable) serializedTask.salvageable = salvageable
        else delete serializedTask.salvageable
        return serializedTask
      })
      : [],
    worktrees: isPlainObject(plan.worktrees)
      ? Object.fromEntries(
        Object.entries(plan.worktrees).map(([k, v]) => [k, isPlainObject(v) ? { ...v } : v]),
      )
      : {},
    activeJobs,
    recentJobs: Array.isArray(plan.recentJobs)
      ? plan.recentJobs.map(normalizeRecentJobEntry).filter(Boolean).slice(-MAX_RECENT_JOBS)
      : [],
    keptWorktrees: Array.isArray(plan.keptWorktrees)
      ? plan.keptWorktrees.map(k => normalizeKeptWorktreeEntry(k, () => timestamp)).filter(Boolean)
      : [],
    history: Array.isArray(plan.history)
      ? plan.history.slice(-MAX_HISTORY_ENTRIES).map(h => (isPlainObject(h) ? { ...h } : h))
      : [],
    revision: Number.isInteger(plan.revision) && plan.revision >= 0 ? plan.revision : 0,
    createdAt: typeof plan.createdAt === 'number' && Number.isFinite(plan.createdAt) ? plan.createdAt : timestamp,
    updatedAt: timestamp,
    completedAt: typeof plan.completedAt === 'number' && Number.isFinite(plan.completedAt) ? plan.completedAt : null,
  }
}

/**
 * Hydrate an in-memory Mission plan from a persisted snapshot after HMR/reload.
 * Validates strictly via `migrateSnapshot` and applies HMR recovery resets:
 *  - `in_progress` tasks -> `pending`, clearing dead `workerName = null` while preserving `worktree`/`branch`
 *    plus metadata (`interruptedAtHydration`, `previousWorkerName`, `needsWorktreeCheck`).
 *  - `validating` phase -> `executing` with `validationInterrupted = true`, preserving `roundsUsed` and `attemptsRun`.
 * Returns `null` if the snapshot is invalid or unsupported.
 * @param {unknown} snapshot
 * @param {{ now?: () => number }} [options]
 */
export function hydratePlan(snapshot, { now = Date.now } = {}) {
  let migrated
  try {
    migrated = migrateSnapshot(snapshot, { now })
  } catch {
    return null
  }

  const tasks = migrated.tasks.map(task => {
    const clonedBlockInfo = normalizeTaskBlockInfo(task.blockInfo)
    const clonedScopeExpansions = normalizeTaskScopeExpansions(task.scopeExpansions)
    const clonedSalvageable = normalizeTaskSalvageableState(task.salvageable)
    const clonedRunHistory = Array.isArray(task.runHistory)
      ? task.runHistory.map(entry => ({ ...entry }))
      : []
    if (task.status === 'in_progress') {
      const preservedWorktree = task.worktree ?? null
      const preservedBranch = task.branch ?? null
      return {
        ...task,
        status: 'pending',
        workerName: null,
        worktree: preservedWorktree,
        branch: preservedBranch,
        previousWorkerName: typeof task.workerName === 'string' && task.workerName ? task.workerName : null,
        interruptedAtHydration: true,
        needsWorktreeCheck: Boolean(preservedWorktree || preservedBranch),
        blockInfo: clonedBlockInfo,
        scopeExpansions: clonedScopeExpansions,
        ...(clonedSalvageable ? { salvageable: clonedSalvageable } : {}),
        runHistory: clonedRunHistory,
      }
    }
    return {
      ...task,
      blockInfo: clonedBlockInfo,
      scopeExpansions: clonedScopeExpansions,
      ...(clonedSalvageable ? { salvageable: clonedSalvageable } : {}),
      runHistory: clonedRunHistory,
    }
  })

  const wasValidating = migrated.phase === 'validating'
  const phase = wasValidating ? 'executing' : migrated.phase
  const validationInterrupted = wasValidating ? true : Boolean(migrated.validationInterrupted)

  return {
    id: migrated.id,
    objective: migrated.objective,
    title: migrated.title,
    summary: migrated.summary,
    finalSummary: migrated.finalSummary,
    goalId: migrated.goalId,
    phase,
    paused: migrated.paused,
    blockedReason: migrated.blockedReason ? { ...migrated.blockedReason } : null,
    approved: migrated.approved,
    planHash: migrated.planHash,
    approvedAt: migrated.approvedAt,
    planVersion: migrated.planVersion,
    planVersions: migrated.planVersions.map(v => ({ ...v })),
    approvedWriteScopes: Array.isArray(migrated.approvedWriteScopes) ? [...migrated.approvedWriteScopes] : null,
    approvedRoutingSnapshot: migrated.approvedRoutingSnapshot
      ? {
        ...migrated.approvedRoutingSnapshot,
        lead: migrated.approvedRoutingSnapshot.lead ? { ...migrated.approvedRoutingSnapshot.lead } : null,
        validator: migrated.approvedRoutingSnapshot.validator ? { ...migrated.approvedRoutingSnapshot.validator } : null,
        workerPool: migrated.approvedRoutingSnapshot.workerPool.map(t => ({ ...t })),
        ...(migrated.approvedRoutingSnapshot.advisor ? { advisor: { ...migrated.approvedRoutingSnapshot.advisor } } : {}),
        ...(migrated.approvedRoutingSnapshot.planCritic ? { planCritic: { ...migrated.approvedRoutingSnapshot.planCritic } } : {}),
        ...(Array.isArray(migrated.approvedRoutingSnapshot.advisorLenses)
          ? { advisorLenses: [...migrated.approvedRoutingSnapshot.advisorLenses] }
          : {}),
        ...(Array.isArray(migrated.approvedRoutingSnapshot.gateCommands)
          ? { gateCommands: migrated.approvedRoutingSnapshot.gateCommands.map(g => (typeof g === 'string' ? g : { ...g })) }
          : {}),
      }
      : null,
    ...normalizeSnapshotPlanSettings(migrated),
    validationMode: migrated.validationMode,
    pendingReapproval: migrated.pendingReapproval,
    lastValidationDiagnostic: migrated.lastValidationDiagnostic,
    integration: migrated.integration ? normalizeIntegrationState(migrated.integration) : null,
    milestones: migrated.milestones.map(m => ({ ...m })),
    validationContract: migrated.validationContract.map(a => ({ ...a })),
    milestoneValidations: Object.fromEntries(
      Object.entries(migrated.milestoneValidations).map(([id, record]) => [id, {
        ...record,
        assertionResults: record.assertionResults.map(item => ({ ...item })),
        scrutiny: record.scrutiny ? { ...record.scrutiny, assertionResults: record.scrutiny.assertionResults.map(item => ({ ...item })) } : null,
        user_testing: record.user_testing ? { ...record.user_testing, assertionResults: record.user_testing.assertionResults.map(item => ({ ...item })) } : null,
      }]),
    ),
    cumulativeValidation: migrated.cumulativeValidation
      ? {
        ...migrated.cumulativeValidation,
        assertionResults: migrated.cumulativeValidation.assertionResults.map(item => ({ ...item })),
        scrutiny: migrated.cumulativeValidation.scrutiny
          ? {
            ...migrated.cumulativeValidation.scrutiny,
            assertionResults: migrated.cumulativeValidation.scrutiny.assertionResults.map(item => ({ ...item })),
          }
          : null,
        user_testing: migrated.cumulativeValidation.user_testing
          ? {
            ...migrated.cumulativeValidation.user_testing,
            assertionResults: migrated.cumulativeValidation.user_testing.assertionResults.map(item => ({ ...item })),
          }
          : null,
      }
      : null,
    validationHistory: migrated.validationHistory.map(entry => ({ ...entry, assertionResults: entry.assertionResults.map(item => ({ ...item })) })),
    scrutinyValidation: migrated.scrutinyValidation ? { ...migrated.scrutinyValidation } : null,
    userTestingValidation: migrated.userTestingValidation ? { ...migrated.userTestingValidation } : null,
    artifactsDir: migrated.artifactsDir ?? null,
    designOptions: normalizeDesignOptionsState(migrated.designOptions),
    risks: normalizeRisksState(migrated.risks),
    capabilities: normalizeCapabilitiesState(migrated.capabilities),
    capabilityGrants: normalizeCapabilityGrantsState(migrated.capabilityGrants),
    repoMirror: normalizeRepoMirrorState(migrated.repoMirror),
    ...(migrated.deepPlanning === true ? { deepPlanning: true } : {}),
    ...(normalizePlanClarificationsState(migrated.clarifications)
      ? { clarifications: normalizePlanClarificationsState(migrated.clarifications) }
      : {}),
    ...(normalizePlanningStatsState(migrated.planningStats)
      ? { planningStats: normalizePlanningStatsState(migrated.planningStats) }
      : {}),
    ...(normalizeLastCriticState(migrated.advisory)
      ? { advisory: normalizeLastCriticState(migrated.advisory) }
      : {}),
    planningState: (() => {
      const hydratedPlanningState = normalizePlanningStateValue(migrated.planningState, migrated.phase)
      if (migrated.phase !== 'planning') return null
      if (hydratedPlanningState === 'card_open') return 'resumable'
      if (hydratedPlanningState === 'validating' || hydratedPlanningState === 'researching' || hydratedPlanningState === 'critiquing' || hydratedPlanningState === 'advising') {
        return 'drafting'
      }
      return hydratedPlanningState
    })(),
    planningBlockedReason: migrated.phase === 'planning' ? normalizePlanningBlockedReason(migrated.planningBlockedReason) : null,
    ...(normalizePlanningDiagnostics(migrated.planningDiagnostics)
      ? { planningDiagnostics: normalizePlanningDiagnostics(migrated.planningDiagnostics) } : {}),
    ...(() => {
      const pr = normalizePendingReviewState(migrated.pendingReview)
      if (!pr) return {}
      if (migrated.phase === 'planning' && (pr.status === 'card_open' || pr.status === 'critiquing' || pr.status === 'advising')) {
        const nextStatus = pr.status === 'card_open'
          ? 'resumable'
          : (pr.status === 'advising' ? 'advisor_error' : 'critic_error')
        return { pendingReview: { ...pr, status: nextStatus } }
      }
      return { pendingReview: pr }
    })(),
    validatedHeadSha: migrated.validatedHeadSha ?? null,
    validatedPlanHash: migrated.validatedPlanHash ?? null,
    epoch: 0,
    validationCycle: migrated.validationCycle,
    validatedCycle: migrated.validatedCycle,
    validationAttempts: migrated.validationAttempts,
    roundsUsed: migrated.roundsUsed,
    attemptsRun: migrated.attemptsRun,
    maxValidationRounds: migrated.maxValidationRounds,
    // Must be carried through hydration: dropping it would reset the durable
    // per-bucket budget on every reload/HMR/resume (ADR-0001).
    validationBudget: normalizeValidationBudgetState(migrated.validationBudget, {
      maxRounds: migrated.maxValidationRounds,
      seedAttempts: migrated.attemptsRun,
      seedRounds: migrated.roundsUsed,
    }),
    validationInterrupted,
    sealedWithWarning: migrated.sealedWithWarning,
    lastValidation: normalizeLastValidationState(migrated.lastValidation),
    ...(normalizeBlockerLedgerState(migrated.blockerLedger)
      ? { blockerLedger: normalizeBlockerLedgerState(migrated.blockerLedger) }
      : {}),
    tasks,
    worktrees: Object.fromEntries(
      Object.entries(migrated.worktrees).map(([k, v]) => [k, isPlainObject(v) ? { ...v } : v]),
    ),
    jobs: new Set(),
    activeJobs: migrated.activeJobs.map(j => ({ ...j })),
    recentJobs: migrated.recentJobs.map(j => ({ ...j })),
    keptWorktrees: migrated.keptWorktrees.map(k => ({ ...k })),
    history: migrated.history.map(h => (isPlainObject(h) ? { ...h } : h)),
    revision: migrated.revision,
    createdAt: migrated.createdAt,
    updatedAt: migrated.updatedAt,
    completedAt: migrated.completedAt,
  }
}

// ---------------------------------------------------------------------------
// Kept worktrees registry (`kept-worktrees.json`)
// ---------------------------------------------------------------------------

const registryQueues = new Map()

function enqueueRegistry(stateDir, fn) {
  const prev = registryQueues.get(stateDir) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const cleanup = next.finally(() => {
    if (registryQueues.get(stateDir) === cleanup) registryQueues.delete(stateDir)
  })
  registryQueues.set(stateDir, cleanup)
  return next
}

function readKeptWorktreesFile(filePath) {
  if (!existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!isPlainObject(parsed) || !Array.isArray(parsed.entries)) return []
    return parsed.entries.filter(isPlainObject)
  } catch {
    return []
  }
}

/**
 * List persisted unmerged kept worktree records from `<stateDir>/kept-worktrees.json`.
 * @param {string | null | undefined} stateDir
 * @returns {Array<Record<string, any>>}
 */
export function listKeptWorktrees(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) return []
  return readKeptWorktreesFile(join(stateDir, KEPT_WORKTREES_FILE))
}

/**
 * Atomically record/upsert kept worktree entries in `<stateDir>/kept-worktrees.json`.
 * @param {string | null | undefined} stateDir
 * @param {Array<Record<string, any>>} entries
 * @param {{ now?: () => number, atomicWrite?: { writeFileAtomic: Function, withFileLock: Function }, logger?: any, onWarn?: Function }} [options]
 * @returns {Promise<{ ok: boolean, path: string | null, entries?: Array<Record<string, any>>, error?: Error }>}
 */
export async function recordKeptWorktrees(stateDir, entries, options = {}) {
  const now = options?.now ?? Date.now
  const list = Array.isArray(entries) ? entries : []
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    return { ok: false, path: null, error: new Error('Cannot record kept worktrees without a valid stateDir.') }
  }
  const normalizedIncoming = list.map(e => normalizeKeptWorktreeEntry(e, now)).filter(Boolean)
  const target = join(stateDir, KEPT_WORKTREES_FILE)

  return enqueueRegistry(stateDir, async () => {
    try {
      const atomic = await resolveAtomicWrite(options?.atomicWrite)
      await mkdir(stateDir, { recursive: true, mode: DIR_MODE })
      let merged = []
      await atomic.withFileLock(target, async () => {
        const existing = readKeptWorktreesFile(target)
        const byPath = new Map()
        for (const item of existing) {
          const norm = normalizeKeptWorktreeEntry(item, now)
          if (norm) byPath.set(norm.worktreePath, norm)
        }
        for (const item of normalizedIncoming) {
          const prev = byPath.get(item.worktreePath)
          byPath.set(item.worktreePath, prev ? { ...prev, ...item, recordedAt: prev.recordedAt } : item)
        }
        merged = [...byPath.values()]
        const payload = JSON.stringify({
          version: KEPT_WORKTREES_VERSION,
          updatedAt: now(),
          entries: merged,
        }, null, 2)
        await atomic.writeFileAtomic(target, payload, { mode: FILE_MODE, dirMode: DIR_MODE })
      })
      return { ok: true, path: target, entries: merged }
    } catch (error) {
      const msg = `Mission state: failed to update ${KEPT_WORKTREES_FILE}: ${error?.message || String(error)}`
      options?.onWarn?.(msg, error)
      options?.logger?.warn?.(msg)
      return { ok: false, path: target, error }
    }
  })
}

/**
 * Atomically remove a kept worktree record by path from `<stateDir>/kept-worktrees.json`.
 * @param {string | null | undefined} stateDir
 * @param {string} wtPath
 * @param {{ now?: () => number, atomicWrite?: { writeFileAtomic: Function, withFileLock: Function }, logger?: any, onWarn?: Function }} [options]
 * @returns {Promise<{ ok: boolean, removed: boolean, path: string | null, entries?: Array<Record<string, any>>, error?: Error }>}
 */
export async function removeKeptWorktreeRecord(stateDir, wtPath, options = {}) {
  const now = options?.now ?? Date.now
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    return { ok: false, removed: false, path: null, error: new Error('Cannot remove kept worktree record without a valid stateDir.') }
  }
  const needle = String(wtPath ?? '').trim()
  const target = join(stateDir, KEPT_WORKTREES_FILE)
  if (!needle) {
    return { ok: true, removed: false, path: target, entries: readKeptWorktreesFile(target) }
  }

  return enqueueRegistry(stateDir, async () => {
    try {
      if (!existsSync(target)) {
        return { ok: true, removed: false, path: target, entries: [] }
      }
      const atomic = await resolveAtomicWrite(options?.atomicWrite)
      await mkdir(stateDir, { recursive: true, mode: DIR_MODE })
      let removed = false
      let remaining = []
      await atomic.withFileLock(target, async () => {
        const existing = readKeptWorktreesFile(target)
        remaining = existing.filter(entry => {
          const p = String(entry?.worktreePath ?? entry?.cwd ?? '').trim()
          if (p === needle) {
            removed = true
            return false
          }
          return true
        })
        if (removed) {
          const payload = JSON.stringify({
            version: KEPT_WORKTREES_VERSION,
            updatedAt: now(),
            entries: remaining,
          }, null, 2)
          await atomic.writeFileAtomic(target, payload, { mode: FILE_MODE, dirMode: DIR_MODE })
        }
      })
      return { ok: true, removed, path: target, entries: remaining }
    } catch (error) {
      const msg = `Mission state: failed to remove kept worktree record "${needle}": ${error?.message || String(error)}`
      options?.onWarn?.(msg, error)
      options?.logger?.warn?.(msg)
      return { ok: false, removed: false, path: target, error }
    }
  })
}

// ---------------------------------------------------------------------------
// Report snapshot cleanup & TTL garbage collection
// ---------------------------------------------------------------------------

function removeSessionReportFiles(reportsDir, sessionId) {
  const removed = []
  if (!sessionId || !reportsDir || !existsSync(reportsDir)) return removed
  const hashedPrefix = `${sanitizeFileKey(sessionId)}-candidate-`
  const legacyKey = legacySanitizeFileKey(sessionId)
  const legacyPattern = isSafeLegacyKey(legacyKey)
    ? new RegExp(`^${escapeRegExp(legacyKey)}-candidate-v\\d+\\.md$`)
    : null

  try {
    for (const entry of readdirSync(reportsDir)) {
      const matchesHashed = entry.startsWith(hashedPrefix)
      const matchesLegacy = legacyPattern ? legacyPattern.test(entry) : false
      if (!matchesHashed && !matchesLegacy) continue
      const fullPath = join(reportsDir, entry)
      rmSync(fullPath, { force: true })
      removed.push(fullPath)
    }
  } catch {
    /* Best-effort snapshot cleanup. */
  }
  return removed
}

/**
 * Lazily prune expired `completed` session files & associated report snapshots older than
 * `stateTtlDays`, plus orphan `*.tmp` files older than `tmpMaxAgeMs`.
 * NEVER prunes active, paused, or uncompleted sessions, nor `kept-worktrees.json` or `worktrees/`.
 *
 * Accepts either `(stateDir, options)` or `({ stateDir, stateTtlDays, tmpMaxAgeMs, now })`.
 */
export function pruneExpiredState(stateDirOrOptions, maybeOptions = {}) {
  let stateDir
  let opts
  if (isPlainObject(stateDirOrOptions)) {
    stateDir = stateDirOrOptions.stateDir
    opts = stateDirOrOptions
  } else {
    stateDir = stateDirOrOptions
    opts = maybeOptions ?? {}
  }

  const prunedSessions = []
  const prunedReports = []
  const prunedTempFiles = []
  const prunedMissionDirs = []

  if (typeof stateDir !== 'string' || !stateDir.trim() || !existsSync(stateDir)) {
    return { prunedSessions, prunedReports, prunedTempFiles, prunedMissionDirs }
  }

  const stateTtlDays = typeof opts.stateTtlDays === 'number' && opts.stateTtlDays >= 0 ? opts.stateTtlDays : 14
  const tmpMaxAgeMs = typeof opts.tmpMaxAgeMs === 'number' && opts.tmpMaxAgeMs >= 0 ? opts.tmpMaxAgeMs : 3_600_000
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now
  const currentTime = nowFn()
  const ttlMs = stateTtlDays * 24 * 60 * 60 * 1000

  const sessionsDir = join(stateDir, 'sessions')
  const reportsDir = join(stateDir, 'reports')

  // 1. Prune orphan *.tmp files across stateDir root, sessionsDir, and reportsDir.
  for (const dir of [stateDir, sessionsDir, reportsDir]) {
    if (!existsSync(dir)) continue
    let entries
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.endsWith('.tmp')) continue
      const fullPath = join(dir, entry)
      try {
        const st = statSync(fullPath)
        if (!st.isFile()) continue
        if (currentTime - st.mtimeMs > tmpMaxAgeMs) {
          rmSync(fullPath, { force: true })
          prunedTempFiles.push(fullPath)
        }
      } catch {
        // Ignore transient or inaccessible files.
      }
    }
  }

  // 2. Prune expired completed (and non-paused) session JSON files + their .bak & report snapshots.
  if (existsSync(sessionsDir)) {
    let entries
    try {
      entries = readdirSync(sessionsDir)
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue
      if (entry.includes('.corrupt.')) continue
      const fullPath = join(sessionsDir, entry)
      let st
      try {
        st = statSync(fullPath)
        if (!st.isFile()) continue
      } catch {
        continue
      }

      let parsed
      try {
        parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
      } catch {
        continue
      }
      if (!isPlainObject(parsed)) continue
      // Never prune active, uncompleted, or paused sessions.
      if (parsed.phase !== 'completed' || parsed.paused === true) continue

      const refTime =
        typeof parsed.completedAt === 'number' && Number.isFinite(parsed.completedAt)
          ? parsed.completedAt
          : (typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
            ? parsed.updatedAt
            : st.mtimeMs)

      if (currentTime - refTime <= ttlMs) continue

      try {
        rmSync(fullPath, { force: true })
        rmSync(`${fullPath}.bak`, { force: true })
        prunedSessions.push(fullPath)
        if (typeof parsed.sessionId === 'string' && parsed.sessionId) {
          const removedReports = removeSessionReportFiles(reportsDir, parsed.sessionId)
          prunedReports.push(...removedReports)
        }
        // Keep the externalized mission directory lifecycle bound to the state file.
        const missionDir = join(sessionsDir, entry.slice(0, -'.json'.length), 'mission')
        try {
          if (existsSync(missionDir)) {
            rmSync(missionDir, { recursive: true, force: true })
            prunedMissionDirs.push(missionDir)
          }
        } catch {
          /* Best-effort artifact GC. */
        }
      } catch {
        // Best-effort GC.
      }
    }
  }

  return { prunedSessions, prunedReports, prunedTempFiles, prunedMissionDirs }
}

// ---------------------------------------------------------------------------
// Session store (`createMissionStore` & standalone `loadDetailed`)
// ---------------------------------------------------------------------------

/**
 * Create a JSON file-backed (or in-memory when `stateDir === null`) Mission session store.
 * @param {string | null | undefined} stateDir
 * @param {{
 *   logger?: { warn?: (msg: string) => void },
 *   onWarn?: (msg: string, error?: unknown) => void,
 *   now?: () => number,
 *   atomicWrite?: { writeFileAtomic: Function, withFileLock: Function },
 * }} [options]
 */
export function createMissionStore(stateDir, options = {}) {
  const logger = options?.logger
  const onWarn = options?.onWarn
  const now = typeof options?.now === 'function' ? options.now : Date.now
  const atomicOverride = options?.atomicWrite

  const warn = (message, error) => {
    try { onWarn?.(message, error) } catch { /* ignore hook errors */ }
    try { logger?.warn?.(message) } catch { /* ignore logger errors */ }
  }

  if (stateDir === null) {
    let memKept = []
    return {
      stateDir: null,
      worktreeRoot: null,
      reportsDir: null,
      load: () => null,
      loadDetailed: () => ({ status: 'missing', plan: null }),
      save: async () => ({ ok: true, path: null }),
      flush: async () => {},
      remove: () => {},
      writeReportSnapshot: () => {
        throw makeStateError('STATE_DIR_MISSING', 'Cannot write report snapshot when stateDir is null.')
      },
      removeReportSnapshots: () => {},
      pruneExpiredState: () => ({ prunedSessions: [], prunedReports: [], prunedTempFiles: [], prunedMissionDirs: [] }),
      recordKeptWorktrees: async entries => {
        const list = (Array.isArray(entries) ? entries : [])
          .map(e => normalizeKeptWorktreeEntry(e, now))
          .filter(Boolean)
        const byPath = new Map(memKept.map(e => [e.worktreePath, e]))
        for (const item of list) {
          const prev = byPath.get(item.worktreePath)
          byPath.set(item.worktreePath, prev ? { ...prev, ...item, recordedAt: prev.recordedAt } : item)
        }
        memKept = [...byPath.values()]
        return { ok: true, path: null, entries: memKept.map(e => ({ ...e })) }
      },
      listKeptWorktrees: () => memKept.map(e => ({ ...e })),
      removeKeptWorktreeRecord: async wtPath => {
        const needle = String(wtPath ?? '').trim()
        const before = memKept.length
        memKept = memKept.filter(e => e.worktreePath !== needle)
        return { ok: true, removed: memKept.length < before, path: null, entries: memKept.map(e => ({ ...e })) }
      },
    }
  }

  const sessionsDir = join(stateDir, 'sessions')
  const worktreeRoot = join(stateDir, 'worktrees')
  const reportsDir = join(stateDir, 'reports')

  const fileOf = sessionId => join(sessionsDir, `${sanitizeFileKey(sessionId)}.json`)
  const legacyFileOf = sessionId => {
    const legacyKey = legacySanitizeFileKey(sessionId)
    return isSafeLegacyKey(legacyKey) ? join(sessionsDir, `${legacyKey}.json`) : null
  }

  const writeQueues = new Map()
  const writeGenerations = new Map()

  const getGen = key => writeGenerations.get(key) ?? 0
  const bumpGen = key => {
    const next = getGen(key) + 1
    writeGenerations.set(key, next)
    return next
  }

  function enqueue(key, fn) {
    const prev = writeQueues.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const cleanup = next.finally(() => {
      if (writeQueues.get(key) === cleanup) writeQueues.delete(key)
    })
    writeQueues.set(key, cleanup)
    return next
  }

  function parseAndValidateCandidate(rawText, sessionId) {
    let parsed
    try {
      parsed = JSON.parse(rawText)
    } catch (error) {
      return { kind: 'corrupt', error }
    }

    if (!isPlainObject(parsed)) {
      return { kind: 'corrupt', error: makeStateError('INVALID_SNAPSHOT', 'Persisted state is not a JSON object.') }
    }
    if (parsed.sessionId !== sessionId) {
      return {
        kind: 'corrupt',
        error: makeStateError('SESSION_MISMATCH', `Snapshot sessionId mismatch for "${sessionId}".`),
      }
    }

    const rawVersion = parsed.version === undefined ? 1 : parsed.version
    if (typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion > SCHEMA_VERSION) {
      return {
        kind: 'unsupported-version',
        error: makeStateError(
          'UNSUPPORTED_VERSION',
          `Snapshot version ${rawVersion} exceeds supported schema version ${SCHEMA_VERSION}.`,
        ),
      }
    }

    try {
      const migrated = migrateSnapshot(parsed, { now })
      return {
        kind: 'ok',
        plan: { ...migrated, sessionId },
        ...(rawVersion < SCHEMA_VERSION ? { migratedFrom: rawVersion } : {}),
      }
    } catch (error) {
      if (error?.code === 'UNSUPPORTED_VERSION') {
        return { kind: 'unsupported-version', error }
      }
      return { kind: 'corrupt', error }
    }
  }

  function quarantineCorruptFile(filePath) {
    const baseCorrupt = `${filePath}.corrupt.${now()}.json`
    const target = existsSync(baseCorrupt)
      ? `${filePath}.corrupt.${now()}-${randomBytes(3).toString('hex')}.json`
      : baseCorrupt
    try {
      const raw = readFileSync(filePath, 'utf8')
      atomicWriteSyncSafe(target, raw, { mode: FILE_MODE, dirMode: DIR_MODE })
      try { rmSync(filePath, { force: true }) } catch { /* best-effort */ }
      return target
    } catch {
      try {
        renameSync(filePath, target)
        return target
      } catch (error) {
        warn(`Mission state: failed to quarantine corrupt state file "${filePath}": ${error?.message || String(error)}`, error)
        return null
      }
    }
  }

  function loadDetailed(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') {
      return { status: 'missing', plan: null }
    }

    const primaryPath = fileOf(sessionId)
    const legacyPath = legacyFileOf(sessionId)

    let targetPath = primaryPath
    if (!existsSync(primaryPath)) {
      if (legacyPath && legacyPath !== primaryPath && existsSync(legacyPath)) {
        targetPath = legacyPath
      } else {
        return { status: 'missing', plan: null }
      }
    }

    let rawText
    try {
      rawText = readFileSync(targetPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { status: 'missing', plan: null }
      }
      warn(`Mission state: failed to read "${targetPath}": ${error?.message || String(error)}`, error)
      return { status: 'io-error', plan: null, error }
    }

    const primary = parseAndValidateCandidate(rawText, sessionId)
    if (primary.kind === 'ok') {
      return {
        status: 'ok',
        plan: primary.plan,
        ...(primary.migratedFrom !== undefined ? { migratedFrom: primary.migratedFrom } : {}),
      }
    }
    if (primary.kind === 'unsupported-version') {
      warn(`Mission state: refusing to load unsupported schema version at "${targetPath}": ${primary.error.message}`, primary.error)
      return { status: 'unsupported-version', plan: null, error: primary.error }
    }

    // Corrupt primary: quarantine for forensics, then attempt backup recovery.
    const quarantined = quarantineCorruptFile(targetPath)
    const backupCandidates = [`${targetPath}.bak`]
    if (targetPath !== primaryPath) backupCandidates.push(`${primaryPath}.bak`)

    for (const bakPath of backupCandidates) {
      if (!existsSync(bakPath)) continue
      try {
        const bakText = readFileSync(bakPath, 'utf8')
        const bakResult = parseAndValidateCandidate(bakText, sessionId)
        if (bakResult.kind === 'ok') {
          warn(
            `Mission state: quarantined corrupt state (${quarantined ?? targetPath}) and recovered session "${sessionId}" from backup "${bakPath}".`,
            primary.error,
          )
          return {
            status: 'ok',
            plan: bakResult.plan,
            recoveredFromBackup: true,
            ...(bakResult.migratedFrom !== undefined ? { migratedFrom: bakResult.migratedFrom } : {}),
          }
        }
      } catch {
        // Backup unreadable; fall through.
      }
    }

    warn(
      `Mission state: state file for session "${sessionId}" is corrupt (quarantined to ${quarantined ?? 'unknown'}) and no valid backup was available.`,
      primary.error,
    )
    return { status: 'corrupt', plan: null, error: primary.error }
  }

  function load(sessionId) {
    const result = loadDetailed(sessionId)
    return result.status === 'ok' ? result.plan : null
  }

  function save(sessionId, snapshot) {
    if (!sessionId || typeof sessionId !== 'string' || !isPlainObject(snapshot)) {
      const error = makeStateError('INVALID_ARGUMENT', 'save() requires a valid sessionId and snapshot object.')
      warn(error.message, error)
      return Promise.resolve({ ok: false, error })
    }

    const key = sanitizeFileKey(sessionId)
    const expectedGen = getGen(key)
    const target = fileOf(sessionId)
    const legacyPath = legacyFileOf(sessionId)
    // Snapshot copy taken synchronously so caller mutations after save() cannot race serialization.
    const snapshotCopy = { ...snapshot, sessionId }

    return enqueue(key, async () => {
      if (getGen(key) !== expectedGen) {
        return { ok: false, error: makeStateError('SAVE_CANCELLED', 'Save cancelled by concurrent remove().') }
      }

      try {
        const atomic = await resolveAtomicWrite(atomicOverride)
        await mkdir(sessionsDir, { recursive: true, mode: DIR_MODE })

        let persistedRevision = 0
        await atomic.withFileLock(target, async () => {
          if (getGen(key) !== expectedGen) {
            throw makeStateError('SAVE_CANCELLED', 'Save cancelled by concurrent remove().')
          }

          let existingRevision = -1
          let validExistingRaw = null
          let migrateFromLegacy = false

          const inspectExisting = async pathToCheck => {
            try {
              const raw = await readFile(pathToCheck, 'utf8')
              const parsed = JSON.parse(raw)
              if (isPlainObject(parsed) && parsed.sessionId === sessionId) {
                const ver = parsed.version === undefined ? 1 : parsed.version
                if (typeof ver === 'number' && ver > SCHEMA_VERSION) {
                  throw makeStateError(
                    'UNSUPPORTED_VERSION',
                    `Refusing to overwrite newer schema version ${ver} at "${pathToCheck}".`,
                  )
                }
                if (Number.isInteger(parsed.revision) && parsed.revision >= 0) {
                  existingRevision = Math.max(existingRevision, parsed.revision)
                } else {
                  existingRevision = Math.max(existingRevision, 0)
                }
                return raw
              }
            } catch (error) {
              if (error?.code === 'UNSUPPORTED_VERSION') throw error
            }
            return null
          }

          validExistingRaw = await inspectExisting(target)
          if (validExistingRaw === null && legacyPath && legacyPath !== target && existsSync(legacyPath)) {
            validExistingRaw = await inspectExisting(legacyPath)
            if (validExistingRaw !== null) migrateFromLegacy = true
          }

          // Backup previous valid state before replacing.
          if (validExistingRaw !== null) {
            await atomic.writeFileAtomic(`${target}.bak`, validExistingRaw, {
              mode: FILE_MODE,
              dirMode: DIR_MODE,
            })
          }

          const incomingRev =
            Number.isInteger(snapshotCopy.revision) && snapshotCopy.revision >= 0
              ? snapshotCopy.revision
              : 0
          persistedRevision = existingRevision >= 0
            ? Math.max(incomingRev, existingRevision + 1)
            : (incomingRev > 0 ? incomingRev : 1)

          const payload = JSON.stringify({
            ...snapshotCopy,
            version: snapshotCopy.version ?? SCHEMA_VERSION,
            revision: persistedRevision,
            sessionId,
          }, null, 2)

          await atomic.writeFileAtomic(target, payload, {
            mode: FILE_MODE,
            dirMode: DIR_MODE,
          })

          // Clean up legacy filename once migrated to the hashed key file.
          if (migrateFromLegacy && legacyPath && legacyPath !== target) {
            await rm(legacyPath, { force: true }).catch(() => {})
            await rm(`${legacyPath}.bak`, { force: true }).catch(() => {})
          }
        })

        return { ok: true, path: target, revision: persistedRevision }
      } catch (error) {
        if (error?.code !== 'SAVE_CANCELLED') {
          warn(`Mission state: failed to save session "${sessionId}": ${error?.message || String(error)}`, error)
        }
        return { ok: false, error }
      }
    })
  }

  function flush(sessionId) {
    if (sessionId) {
      const key = sanitizeFileKey(sessionId)
      return (writeQueues.get(key) ?? Promise.resolve()).then(() => undefined)
    }
    return Promise.all([...writeQueues.values()]).then(() => undefined)
  }

  /**
   * Write an immutable candidate report snapshot + SHA-256 metadata sidecar.
   * Always writes with `O_CREAT|O_EXCL` (`wx`, mode `0o600`), enforces `MAX_SNAPSHOT_BYTES`,
   * and THROWS on any validation or I/O error.
   *
   * Supported call forms:
   *  - `writeReportSnapshot(sessionId, { runId?, round?, sourcePath?, maxBytes?, createdAt? }, content)`
   *  - `writeReportSnapshot(sessionId, { content, runId?, round?, sourcePath?, maxBytes?, createdAt? })`
   *  - `writeReportSnapshot(sessionId, runIdOrRound, content, meta?)`
   *
   * @returns {{ path: string, metaPath: string, runId: string, sha256: string, bytes: number }}
   */
  function writeReportSnapshot(sessionId, optionsOrRound, maybeContent, maybeMeta) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw makeStateError('INVALID_ARGUMENT', 'writeReportSnapshot requires a non-empty sessionId.')
    }

    let content
    let explicitRunId = null
    let round = null
    let sourcePath = null
    let maxBytes = MAX_SNAPSHOT_BYTES
    let createdAt = null

    if (isPlainObject(optionsOrRound)) {
      content = maybeContent !== undefined ? maybeContent : optionsOrRound.content
      if (optionsOrRound.runId !== undefined && optionsOrRound.runId !== null) {
        explicitRunId = String(optionsOrRound.runId)
      }
      if (Number.isSafeInteger(optionsOrRound.round) && optionsOrRound.round > 0) {
        round = optionsOrRound.round
      }
      if (typeof optionsOrRound.sourcePath === 'string' && optionsOrRound.sourcePath.trim()) {
        sourcePath = optionsOrRound.sourcePath.trim()
      }
      if (Number.isInteger(optionsOrRound.maxBytes) && optionsOrRound.maxBytes > 0) {
        maxBytes = optionsOrRound.maxBytes
      }
      if (typeof optionsOrRound.createdAt === 'number' && Number.isFinite(optionsOrRound.createdAt)) {
        createdAt = optionsOrRound.createdAt
      }
    } else {
      content = maybeContent
      const meta = isPlainObject(maybeMeta) ? maybeMeta : {}
      if (typeof optionsOrRound === 'number' && Number.isSafeInteger(optionsOrRound) && optionsOrRound > 0) {
        round = optionsOrRound
      } else if (typeof optionsOrRound === 'string' && optionsOrRound.trim()) {
        explicitRunId = optionsOrRound.trim()
      }
      if (meta.runId !== undefined && meta.runId !== null) explicitRunId = String(meta.runId)
      if (Number.isSafeInteger(meta.round) && meta.round > 0) round = meta.round
      if (typeof meta.sourcePath === 'string' && meta.sourcePath.trim()) sourcePath = meta.sourcePath.trim()
      if (Number.isInteger(meta.maxBytes) && meta.maxBytes > 0) maxBytes = meta.maxBytes
      if (typeof meta.createdAt === 'number' && Number.isFinite(meta.createdAt)) createdAt = meta.createdAt
    }

    if (typeof content !== 'string') {
      throw makeStateError('INVALID_ARGUMENT', 'writeReportSnapshot requires string content.')
    }

    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > maxBytes) {
      throw makeStateError(
        'SNAPSHOT_TOO_LARGE',
        `Report snapshot size (${bytes} bytes) exceeds maximum allowed (${maxBytes} bytes).`,
      )
    }

    let runId
    if (explicitRunId !== null) {
      if (!SAFE_RUN_ID_RE.test(explicitRunId)) {
        throw makeStateError('INVALID_ARGUMENT', `Invalid snapshot runId "${explicitRunId}".`)
      }
      runId = explicitRunId
    } else {
      const rand = randomBytes(8).toString('hex')
      runId = round !== null ? `r${round}-${rand}` : rand
    }

    mkdirSync(reportsDir, { recursive: true, mode: DIR_MODE })

    const key = sanitizeFileKey(sessionId)
    const target = join(reportsDir, `${key}-candidate-${runId}.md`)
    const metaPath = join(reportsDir, `${key}-candidate-${runId}.meta.json`)
    const sha256 = createHash('sha256').update(content, 'utf8').digest('hex')
    const metaPayload = JSON.stringify({
      runId,
      sha256,
      bytes,
      createdAt: createdAt ?? now(),
      sourcePath,
      round,
    }, null, 2)

    writeFileSync(target, content, { encoding: 'utf8', flag: 'wx', mode: FILE_MODE })
    try {
      writeFileSync(metaPath, metaPayload, { encoding: 'utf8', flag: 'wx', mode: FILE_MODE })
    } catch (error) {
      try { rmSync(target, { force: true }) } catch { /* ignore rollback error */ }
      throw error
    }

    return { path: target, metaPath, runId, sha256, bytes }
  }

  function removeReportSnapshots(sessionId) {
    removeSessionReportFiles(reportsDir, sessionId)
  }

  function remove(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return
    const key = sanitizeFileKey(sessionId)
    bumpGen(key)

    const primaryPath = fileOf(sessionId)
    const legacyPath = legacyFileOf(sessionId)
    const cleanupNow = () => {
      for (const p of [primaryPath, `${primaryPath}.bak`, `${primaryPath}.lock`]) {
        try { rmSync(p, { force: true }) } catch { /* ignore */ }
      }
      if (legacyPath && legacyPath !== primaryPath) {
        for (const p of [legacyPath, `${legacyPath}.bak`, `${legacyPath}.lock`]) {
          try { rmSync(p, { force: true }) } catch { /* ignore */ }
        }
      }
      try { rmSync(join(sessionsDir, key, 'mission'), { recursive: true, force: true }) } catch { /* ignore */ }
      removeReportSnapshots(sessionId)
    }

    cleanupNow()
    // Also schedule cleanup after any currently executing queued write for this key.
    enqueue(key, async () => { cleanupNow() })
  }

  return {
    stateDir,
    worktreeRoot,
    reportsDir,
    load,
    loadDetailed,
    save,
    flush,
    remove,
    writeReportSnapshot,
    removeReportSnapshots,
    pruneExpiredState: opts => pruneExpiredState(stateDir, { now, ...opts }),
    recordKeptWorktrees: entries => recordKeptWorktrees(stateDir, entries, { now, atomicWrite: atomicOverride, logger, onWarn }),
    listKeptWorktrees: () => listKeptWorktrees(stateDir),
    removeKeptWorktreeRecord: wtPath => removeKeptWorktreeRecord(stateDir, wtPath, { now, atomicWrite: atomicOverride, logger, onWarn }),
  }
}

/**
 * Standalone helper to load a session with detailed status diagnostics.
 * @param {string | null | undefined} stateDir
 * @param {string} sessionId
 * @param {Parameters<typeof createMissionStore>[1]} [options]
 */
export function loadDetailed(stateDir, sessionId, options = {}) {
  return createMissionStore(stateDir, options).loadDetailed(sessionId)
}
