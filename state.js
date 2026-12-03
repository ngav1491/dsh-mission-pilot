// Lightweight per-session Mission state persistence so HMR / plugin reloads
// (for example when saving model settings in WebUI) preserve active missions.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_MAX_VALIDATION_ROUNDS = 3
export const MAX_HISTORY_ENTRIES = 40

function sanitizeFileKey(sessionId) {
  return String(sessionId ?? '').replace(/[^a-zA-Z0-9._-]/g, '_')
}

/**
 * Determine the default storage root for Mission Pilot state and managed worktrees.
 * @param {any} [ctx]
 * @returns {string}
 */
export function defaultStorageRoot(ctx) {
  const profileDir = ctx?.get?.('profileContext')?.dir ?? process.env.DSH_PROFILE_DIR
  if (typeof profileDir === 'string' && profileDir.trim()) {
    return join(dirname(dirname(profileDir)), 'storages', 'mission-pilot')
  }
  return join(homedir(), '.dsh', 'storages', 'mission-pilot')
}

/**
 * Create a JSON file-backed (or in-memory when `stateDir === null`) session store.
 * @param {string | null | undefined} stateDir
 */
export function createMissionStore(stateDir) {
  if (stateDir === null) {
    return {
      stateDir: null,
      worktreeRoot: null,
      reportsDir: null,
      load: () => null,
      save: () => {},
      remove: () => {},
      writeReportSnapshot: () => null,
      removeReportSnapshots: () => {},
    }
  }
  const sessionsDir = join(stateDir, 'sessions')
  const worktreeRoot = join(stateDir, 'worktrees')
  const reportsDir = join(stateDir, 'reports')
  const fileOf = sessionId => join(sessionsDir, `${sanitizeFileKey(sessionId)}.json`)

  function load(sessionId) {
    if (!sessionId) return null
    const path = fileOf(sessionId)
    if (!existsSync(path)) return null
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || parsed.sessionId !== sessionId) return null
      return parsed
    } catch {
      return null
    }
  }

  function save(sessionId, snapshot) {
    if (!sessionId || !snapshot) return
    try {
      mkdirSync(sessionsDir, { recursive: true })
      const target = fileOf(sessionId)
      const temp = `${target}.${process.pid}.tmp`
      writeFileSync(temp, JSON.stringify({ ...snapshot, sessionId }, null, 2), 'utf8')
      renameSync(temp, target)
    } catch {
      /* Persistence is best-effort; never crash live command/tool execution. */
    }
  }

  function writeReportSnapshot(sessionId, attempt, content) {
    if (!sessionId || typeof content !== 'string') return null
    try {
      mkdirSync(reportsDir, { recursive: true })
      const key = sanitizeFileKey(sessionId)
      const seq = Number.isSafeInteger(attempt) && attempt > 0 ? attempt : Date.now()
      const target = join(reportsDir, `${key}-candidate-v${seq}.md`)
      const temp = `${target}.${process.pid}.tmp`
      writeFileSync(temp, content, 'utf8')
      renameSync(temp, target)
      return target
    } catch {
      return null
    }
  }

  function removeReportSnapshots(sessionId) {
    if (!sessionId || !existsSync(reportsDir)) return
    const prefix = `${sanitizeFileKey(sessionId)}-candidate-`
    try {
      for (const entry of readdirSync(reportsDir)) {
        if (!entry.startsWith(prefix)) continue
        rmSync(join(reportsDir, entry), { force: true })
      }
    } catch {
      /* Best-effort snapshot cleanup. */
    }
  }

  function remove(sessionId) {
    if (!sessionId) return
    try {
      rmSync(fileOf(sessionId), { force: true })
    } catch {
      /* Ignore missing or already-removed state files. */
    }
    removeReportSnapshots(sessionId)
  }

  return { stateDir, worktreeRoot, reportsDir, load, save, remove, writeReportSnapshot, removeReportSnapshots }
}

/**
 * Convert an in-memory Mission plan object into a serializable snapshot.
 */
export function serializePlan(plan) {
  return {
    version: 3,
    id: plan.id,
    objective: plan.objective,
    title: plan.title ?? null,
    summary: plan.summary ?? null,
    goalId: plan.goalId ?? null,
    phase: plan.phase,
    paused: Boolean(plan.paused),
    approved: Boolean(plan.approved),
    validationCycle: plan.validationCycle ?? 0,
    validatedCycle: plan.validatedCycle ?? -1,
    validationAttempts: plan.validationAttempts ?? 0,
    maxValidationRounds: plan.maxValidationRounds ?? DEFAULT_MAX_VALIDATION_ROUNDS,
    sealedWithWarning: Boolean(plan.sealedWithWarning),
    lastValidation: plan.lastValidation ?? null,
    tasks: Array.isArray(plan.tasks) ? plan.tasks.map(task => ({ ...task })) : [],
    worktrees: plan.worktrees && typeof plan.worktrees === 'object' ? { ...plan.worktrees } : {},
    history: Array.isArray(plan.history) ? plan.history.slice(-MAX_HISTORY_ENTRIES) : [],
    createdAt: plan.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    completedAt: plan.completedAt ?? null,
  }
}

/**
 * Hydrate an in-memory Mission plan from a persisted snapshot after HMR/reload.
 */
export function hydratePlan(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.objective !== 'string') return null
  const tasks = Array.isArray(snapshot.tasks)
    ? snapshot.tasks.map(task => ({
      ...task,
      // Any task marked `in_progress` before a plugin reload no longer has an
      // active handle in this fresh controller instance; mark it retryable unless already completed.
      status: task.status === 'in_progress' ? 'pending' : (task.status || 'pending'),
    }))
    : []
  return {
    id: typeof snapshot.id === 'string' && snapshot.id ? snapshot.id : 'restored',
    objective: snapshot.objective,
    title: snapshot.title ?? null,
    summary: snapshot.summary ?? null,
    goalId: typeof snapshot.goalId === 'string' && snapshot.goalId ? snapshot.goalId : null,
    phase: snapshot.phase === 'validating' ? 'executing' : (snapshot.phase || 'planning'),
    paused: Boolean(snapshot.paused),
    approved: Boolean(snapshot.approved),
    epoch: 0,
    validationCycle: Number.isInteger(snapshot.validationCycle) ? snapshot.validationCycle : 0,
    validatedCycle: Number.isInteger(snapshot.validatedCycle) ? snapshot.validatedCycle : -1,
    validationAttempts: Number.isInteger(snapshot.validationAttempts) && snapshot.validationAttempts >= 0
      ? snapshot.validationAttempts
      : 0,
    maxValidationRounds: Number.isInteger(snapshot.maxValidationRounds) && snapshot.maxValidationRounds >= 1
      ? snapshot.maxValidationRounds
      : DEFAULT_MAX_VALIDATION_ROUNDS,
    sealedWithWarning: Boolean(snapshot.sealedWithWarning),
    lastValidation: snapshot.lastValidation ?? null,
    tasks,
    worktrees: snapshot.worktrees && typeof snapshot.worktrees === 'object' ? { ...snapshot.worktrees } : {},
    jobs: new Set(),
    history: Array.isArray(snapshot.history) ? [...snapshot.history] : [],
    createdAt: snapshot.createdAt ?? Date.now(),
    completedAt: snapshot.completedAt ?? null,
  }
}
