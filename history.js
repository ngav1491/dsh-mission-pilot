// Durable, bounded mission history index (`missions-index.json`).
//
// Each persisted Mission keeps a lightweight receipt so `/mission history` and
// `/mission resume <id>` can discover missions even after their session state is
// gone. Completed and cleared entries are preserved as history receipts.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fallbackAtomicWrite } from './state.js'
import { INTEGRATION_TASK_STATUS } from './integration.js'
import { isPlainObject } from './util.js'

export const MISSIONS_INDEX_FILE = 'missions-index.json'
export const MISSIONS_INDEX_VERSION = 1
export const MAX_MISSION_HISTORY = 100

const writeQueues = new Map()

export function missionIndexPath(storeRoot) {
  return join(String(storeRoot), MISSIONS_INDEX_FILE)
}

function emptyIndex() {
  return { version: MISSIONS_INDEX_VERSION, updatedAt: null, missions: [] }
}

function readIndexSync(storeRoot) {
  if (!storeRoot) return emptyIndex()
  const file = missionIndexPath(storeRoot)
  if (!existsSync(file)) return emptyIndex()
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!isPlainObject(parsed) || !Array.isArray(parsed.missions)) return emptyIndex()
    return {
      version: Number.isInteger(parsed.version) ? parsed.version : MISSIONS_INDEX_VERSION,
      updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null,
      missions: parsed.missions.filter(isPlainObject),
    }
  } catch {
    // A corrupt index must never break orchestration; rebuild from live missions.
    return emptyIndex()
  }
}

/** Bounded history list, newest first. */
export function listMissionHistory(storeRoot, { limit = 20 } = {}) {
  const capped = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, MAX_MISSION_HISTORY) : 20
  return readIndexSync(storeRoot)
    .missions
    .slice()
    .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
    .slice(0, capped)
}

/**
 * Resolve an exact mission id or a unique prefix.
 * @returns {{ entry: object | null, matches: object[] }}
 */
export function resolveMissionHistoryEntry(storeRoot, idPrefix) {
  const needle = String(idPrefix ?? '').trim()
  if (!needle) return { entry: null, matches: [] }
  const missions = listMissionHistory(storeRoot, { limit: MAX_MISSION_HISTORY })
  const exact = missions.find(entry => entry.missionId === needle)
  if (exact) return { entry: exact, matches: [exact] }
  const matches = missions.filter(entry => String(entry.missionId ?? '').startsWith(needle))
  return { entry: matches.length === 1 ? matches[0] : null, matches }
}

/** Exact id or unique-prefix lookup; `null` when missing or ambiguous. */
export function getMissionHistoryEntry(storeRoot, idPrefix) {
  return resolveMissionHistoryEntry(storeRoot, idPrefix).entry
}

function countTasks(plan) {
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : []
  let completed = 0
  let failed = 0
  let conflict = 0
  let outOfScope = 0
  for (const task of tasks) {
    if (task?.status === 'completed') completed++
    else if (task?.status === 'failed') failed++
    if (task?.integrationStatus === INTEGRATION_TASK_STATUS.conflict) conflict++
    else if (task?.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope) outOfScope++
  }
  return { total: tasks.length, completed, failed, conflict, outOfScope }
}

function countMilestones(plan) {
  const milestones = Array.isArray(plan?.milestones) ? plan.milestones : []
  const records = isPlainObject(plan?.milestoneValidations) ? plan.milestoneValidations : {}
  const validated = milestones.filter(milestone => records[milestone.id]?.status === 'validated').length
  return { total: milestones.length, validated }
}

export function buildMissionHistoryEntry(plan, { now = Date.now, clearedAt = undefined } = {}) {
  const timestamp = now()
  return {
    missionId: String(plan?.id ?? ''),
    sessionId: String(plan?.sessionId ?? plan?.session?.id ?? ''),
    title: plan?.title ?? null,
    objective: String(plan?.objective ?? ''),
    phase: String(plan?.phase ?? 'planning'),
    createdAt: Number.isFinite(Number(plan?.createdAt)) ? Number(plan.createdAt) : timestamp,
    updatedAt: timestamp,
    ...(plan?.completedAt ? { completedAt: plan.completedAt } : {}),
    ...(clearedAt ? { clearedAt } : {}),
    milestoneCounts: countMilestones(plan),
    taskCounts: countTasks(plan),
    ...(plan?.integration?.branch ? { integrationBranch: plan.integration.branch } : {}),
    ...(plan?.integration?.headSha ? { integrationHead: plan.integration.headSha } : {}),
    ...(plan?.lastValidation?.verdict ? { lastVerdict: plan.lastValidation.verdict } : {}),
    attemptsRun: Number(plan?.attemptsRun ?? 0),
    roundsUsed: Number(plan?.roundsUsed ?? 0),
    ...(plan?.finalSummary ? { finalSummary: String(plan.finalSummary).slice(0, 2_000) } : {}),
  }
}

function enqueue(storeRoot, fn) {
  const key = String(storeRoot)
  const prev = writeQueues.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tracked = next.finally(() => {
    if (writeQueues.get(key) === tracked) writeQueues.delete(key)
  })
  writeQueues.set(key, tracked)
  return next
}

/**
 * Upsert a lightweight receipt for a Mission. Serialized per store root so
 * concurrent persist calls cannot lose updates; the file is written atomically
 * (temp file + rename, 0o600) and capped at the latest 100 entries.
 */
export function recordMissionHistory(storeRoot, plan, { now = Date.now, clearedAt = undefined, sessionId = undefined } = {}) {
  if (!storeRoot || !plan?.id) return Promise.resolve({ ok: false })
  const entryBase = buildMissionHistoryEntry(
    { ...plan, ...(sessionId ? { sessionId } : {}) },
    { now, clearedAt },
  )
  return enqueue(storeRoot, async () => {
    const file = missionIndexPath(storeRoot)
    const index = readIndexSync(storeRoot)
    const previous = index.missions.find(item => item.missionId === entryBase.missionId) ?? null
    const merged = previous ? { ...previous, ...entryBase } : entryBase
    if (!entryBase.sessionId && previous?.sessionId) merged.sessionId = previous.sessionId
    if (!entryBase.clearedAt && previous?.clearedAt) merged.clearedAt = previous.clearedAt
    const missions = [merged, ...index.missions.filter(item => item.missionId !== entryBase.missionId)]
      .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
      .slice(0, MAX_MISSION_HISTORY)
    const next = { version: MISSIONS_INDEX_VERSION, updatedAt: now(), missions }
    try {
      mkdirSync(storeRoot, { recursive: true, mode: 0o700 })
      await fallbackAtomicWrite.writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      return { ok: true, path: file, entry: merged }
    } catch (error) {
      return { ok: false, path: file, error }
    }
  })
}

/** Test helper: flush any queued writes for a root. */
export function waitForMissionHistoryWrites(storeRoot) {
  const pending = writeQueues.get(String(storeRoot))
  return pending ? pending.then(() => undefined, () => undefined) : Promise.resolve()
}
