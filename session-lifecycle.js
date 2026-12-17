// session-lifecycle.js — per-session state ownership & lifecycle
// (v0.6.0 Phase 3 · ADR-0011, formerly inside controller.js).
//
// Owns: session-keyed state maps & ownership (`plans`,
// `leadIsolationDisposers`, `missionChildren`, `pendingChildIsolations`,
// sessionKey/generation resolution, rehydrating isolation guards), durable
// state `persist()`/`getPlan()` + HMR isolation rehydration, `applyLeadIsolation`,
// resumed-child recovery & tracking (`trackMissionChild`,
// `untrackMissionChild`, `recoverResumedChildProfile`), plan locking, wake
// coalescing, session seal/cleanup helpers, and bounded `dispose()` teardown.
//
// Storage boundary (unchanged): `$DSH_HOME/storages/mission-pilot/` is the
// sole Source of Truth via state.js; `<repo>/.mission/` mirroring stays in
// controller.js (`syncRepoMirrorForPlan`) and is never invoked here during
// planning.
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createActivationBudget, isLiveRoot, loadHostSessionModule, publishHostProjectionRecord } from './host-adapter.js'
import { createMissionStore, hydratePlan, serializePlan, DEFAULT_MAX_VALIDATION_ROUNDS } from './state.js'
import { recordMissionHistory } from './history.js'
import { createMissionArtifacts } from './artifacts.js'
import { DEFAULT_MILESTONE_ID, syncMilestoneStatuses } from './contract.js'
import { MISSION_RECORD_TYPE, buildMissionWireView, jobCountsOf } from './projection.js'
import { INTEGRATION_TASK_STATUS } from './integration.js'
import { applyAgentIsolation, buildRoleAllowlist, computeEffectiveAllowTools, discoverCapabilitiesCatalog, isHardDeniedGroup, isHardDeniedTool } from './capabilities.js'
import * as guardMod from './guard.js'
import { clipText, ignore, isPlainObject, boundedSetAdd as boundedAdd, createMissionMessage as requireMissionMessage } from './util.js'
import { resolveDshInstallRoots, schemaAnchor } from './schema.js'

const MAX_SESSION_CACHE_ENTRIES = 500
const MAX_RECENT_JOBS = 12
export const MAX_RECENT_EVENTS = 32
export const MAX_EVENT_LABEL_CHARS = 120
export const MISSION_EVENT_KINDS = Object.freeze([
  'dispatch',
  'worker_complete',
  'integration',
  'validation_start',
  'validation_handoff',
  'validation_verdict',
  'wake',
  'wrapup',
  'stall',
  'escalation',
  'guard_denial',
  'advisory',
])
const MISSION_EVENT_KIND_SET = new Set(MISSION_EVENT_KINDS)
const VALID_ESCALATION_REASON_CODES = new Set([
  'needs_scope',
  'needs_capability',
  'missing_dependency',
  'ambiguous_contract',
  'external_blocker',
])
const DSH_PACKAGE_DEP_ROOTS = Object.freeze(resolveDshInstallRoots({
  schemaAnchor,
  includeDefaults: true,
}))

function cleanEventField(value, maxLen, fallback = '') {
  if (typeof value !== 'string') return fallback
  const singleLine = value.replace(/\s+/gu, ' ').trim()
  if (!singleLine) return fallback
  return clipText(singleLine, maxLen)
}

/**
 * Pure sanitizer for RAM-only Mission Control transition events (Rule R6).
 * Enforces allowlisted `kind`, collapses whitespace, caps `label` to <= 120 chars,
 * and never accepts raw prompt/stream text blobs.
 */
export function normalizeMissionEvent(event, { now = Date.now, id = null } = {}) {
  if (!event || typeof event !== 'object') return null
  const kind = typeof event.kind === 'string' ? event.kind.trim() : ''
  if (!MISSION_EVENT_KIND_SET.has(kind)) return null
  const at = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : now()
  const resolvedId = cleanEventField(event.id, 64) || cleanEventField(id, 64) || `ev-${at}`
  const from = cleanEventField(event.from, 48, 'system')
  const to = cleanEventField(event.to, 48, 'lead')
  const label = cleanEventField(event.label, MAX_EVENT_LABEL_CHARS, kind)
  const status = cleanEventField(event.status, 48, 'info')
  const taskId = cleanEventField(event.taskId, 80)
  const milestoneId = cleanEventField(event.milestoneId, 80)
  const childId = cleanEventField(event.childId, 120)
  return {
    id: resolvedId,
    at,
    kind,
    from,
    to,
    label,
    status,
    ...(taskId ? { taskId } : {}),
    ...(milestoneId ? { milestoneId } : {}),
    ...(childId ? { childId } : {}),
  }
}

function projectCompactRoute(route) {
  if (!route || typeof route !== 'object' || Array.isArray(route) || !route.provider || !route.model) return null
  return {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    ...(route.priority === undefined ? {} : { priority: route.priority }),
    ...(route.weight === undefined ? {} : { weight: route.weight }),
  }
}

/**
 * Create the session-lifecycle owner for one controller mount.
 *
 * @param {object} deps
 * @param {object} deps.ctx - Cordis context
 * @param {object} deps.config - plugin config (raw host snapshot source)
 * @param {Function} deps.now - clock
 * @param {string|null} deps.stateDir - resolved durable state dir
 * @param {Function} deps.rootIsLive - live-root predicate (host-adapter)
 * @param {Function} deps.cwdOf - session cwd resolver
 * @param {object} deps.callbacks - late-bound controller callbacks supplied
 *   after wiring ({ safeConfigSnapshot, isFsInspectActiveFor,
 *      isGitReadyForAgent, reconcileSurvivingChildren, stopJob, forget,
 *      stopStallWatchdog, resolveChildAgent, clearPendingWake,
 *      cancelAdvisoryCritics, onToolsChangeUnsubscribe: () => fn|null,
 *      workspaceConfigStore, defaultMaxValidationRounds, resolvedWakeBatchMs,
 *      disposeCtrl, isClosed, setClosed })
 * @returns {object} session-lifecycle API (also threaded as narrow ports)
 */
export function createSessionLifecycle(deps) {
  const { ctx, now, stateDir } = deps
  const callbacks = deps.callbacks ?? {}
  const closedRef = { value: false }
  // `closed` reads in the moved bodies must observe dispose() live.
  const isClosed = () => closedRef.value
  const store = createMissionStore(stateDir, { logger: ctx?.logger, now })
  const workspaceConfigStore = deps.workspaceConfigStore ?? null
  const artifactsBySession = new Map()
  const historyWrites = new Set()
  const defaultMaxValidationRounds = deps.defaultMaxValidationRounds ?? DEFAULT_MAX_VALIDATION_ROUNDS
  const resolvedWakeBatchMs = deps.resolvedWakeBatchMs ?? 150

  const plans = new Map() // Keyed by exact live root Agent instance.
  const sessionGenerations = new Map() // sessionId -> monotonic integer generation.
  const sessionLocks = new Map() // sessionId -> mutex tail Promise.
  const planningInFlight = new Set() // sessionId currently inside beginPlanning.
  const activationBudget = createActivationBudget({ now })
  const activationBudgetTokensByRunId = new Map() // runId -> budget token
  const clearedSessions = new Set()
  const missingSessions = new Set() // Negative cache ONLY for status === 'missing'.
  const unsupportedVersionSessions = new Set() // Refuses overwrite when newer schema on disk.
  const leases = new Map() // Exclusive worktree path -> running job.
  const draining = new Set()
  const missionChildren = new Map() // runId -> unified child tracking + live telemetry entry
  const missionSessionSpillIds = new Map() // rootSessionId -> Set<string> of Mission-tree session/child IDs
  const recentChildErrorsByChildId = new Map() // childId -> latest agent/error payload (RAM-only)
  const activeInStepRetriesBySession = new Map() // sessionId -> Set<AbortController>
  const recentGuardDenialsBySession = new Map() // sessionId -> bounded last 20 guard denials
  const recentEventsBySession = new Map() // sessionId -> bounded last 32 RAM-only transition events
  let missionEventSeq = 0
  const denialStreaksByKey = new Map() // agentKey -> { key, count }
  const denialStreaksByRef = new WeakMap() // fallback for anonymous agent mocks
  const pendingWakes = new Map() // agent -> { events: [], timer }
  const latestViews = new Map() // sessionId -> MissionWireView | null
  const leadIsolationDisposers = new Map() // agent -> () => void
  // Signature of the last successfully applied Lead isolation per agent
  // (role + post-intersection effectiveAllowTools + raw allowTools + mode).
  // `tools.restrict()` itself emits `tools/change`, so re-applying an
  // identical isolation on every tools/change refresh would self-trigger an
  // unbounded loop (dispose -> restrict -> tools/change -> refresh -> dispose ...).
  // See ADR-0011 note.
  const leadIsolationSignatures = new Map() // agent -> string
  // Per-agent serialization + monotonic sequence guard prevent concurrent
  // `applyLeadIsolation` calls (e.g. tools/change refresh vs plan approval or
  // disposeLeadIsolation) from overlapping `tools.restrict()` layers or
  // re-applying stale roles after phase transitions / clear / seal.
  const leadIsolationLocks = new WeakMap() // agent -> Promise<void>
  const leadIsolationSeq = new WeakMap() // agent -> number
  const leadIsolationDisposeSeq = new WeakMap() // agent -> number (cancels already-queued applies on synchronous dispose)
  const rehydratingIsolation = new WeakSet() // agent -> async recovery in flight
  const pendingChildIsolations = new Map() // childId -> isolation profile
  const childIsolationDisposers = new Map() // childId -> () => void
  const childWrapUpNotices = new Map() // childId -> required non-inbox wrap-up notice
  const liveChildAgentsById = new Map() // childId -> live childAgent ref (RAM-only, cleared on finish/dispose)
  const pendingChildEscalations = new Map() // childId -> structured Worker escalation payload (RAM-only)
  const stoppingBudgetReleases = new Map() // budget token -> runId (stopping-unconfirmed)
  let guardInstalled = false

  const safeConfigSnapshot = (...a) => callbacks.safeConfigSnapshot(...a)
  const isFsInspectActiveFor = (...a) => callbacks.isFsInspectActiveFor(...a)
  const isGitReadyForAgent = (...a) => callbacks.isGitReadyForAgent(...a)
  const reconcileSurvivingChildren = (...a) => callbacks.reconcileSurvivingChildren(...a)
  const stopJob = (...a) => callbacks.stopJob(...a)
  const forget = (...a) => callbacks.forget(...a)
  const stopStallWatchdog = (...a) => callbacks.stopStallWatchdog?.(...a)
  const ensureStallWatchdogRunning = (...a) => callbacks.ensureStallWatchdogRunning?.(...a)
  const resolveChildAgent = (...a) => callbacks.resolveChildAgent(...a)
  const isMissionLead = (...a) => callbacks.isMissionLead(...a)
  const rootIsLive = deps.rootIsLive
  const cwdOf = deps.cwdOf

  function artifactsFor(sessionId) {
    if (!store.stateDir || !sessionId) return null
    let artifacts = artifactsBySession.get(sessionId)
    if (!artifacts) {
      artifacts = createMissionArtifacts({ stateDir: store.stateDir, sessionId, now, logger: ctx?.logger })
      artifactsBySession.set(sessionId, artifacts)
    }
    return artifacts
  }

  /** Best-effort artifact sync; never allowed to break orchestration. */
  function syncMissionArtifacts(agent, plan, kind = 'plan') {
    try {
      const artifacts = artifactsFor(agent?.session?.id)
      if (!artifacts || !plan) return
      plan.artifactsDir = artifacts.dir
      if (kind === 'validation') artifacts.syncValidation(plan)
      else artifacts.syncPlan(plan)
    } catch (error) {
      ctx.logger?.warn?.(`Mission: đồng bộ mission artifacts thất bại: ${error?.message || String(error)}`)
    }
  }

  function removeSessionArtifacts(sessionId) {
    const artifacts = artifactsBySession.get(sessionId)
    if (artifacts) {
      artifacts.remove()
      artifactsBySession.delete(sessionId)
    }
  }

  function getLeadIsolationSeq(agent) {
    return agent && typeof agent === 'object' ? (leadIsolationSeq.get(agent) ?? 0) : 0
  }

  function bumpLeadIsolationSeq(agent) {
    if (!agent || typeof agent !== 'object') return 0
    const next = getLeadIsolationSeq(agent) + 1
    leadIsolationSeq.set(agent, next)
    return next
  }

  function getLeadIsolationDisposeSeq(agent) {
    return agent && typeof agent === 'object' ? (leadIsolationDisposeSeq.get(agent) ?? 0) : 0
  }

  function bumpLeadIsolationDisposeSeq(agent) {
    if (!agent || typeof agent !== 'object') return 0
    const next = getLeadIsolationDisposeSeq(agent) + 1
    leadIsolationDisposeSeq.set(agent, next)
    return next
  }

  function disposeLeadIsolationInner(agent, { bumpSeq = true } = {}) {
    if (!agent) return
    if (bumpSeq) {
      bumpLeadIsolationSeq(agent)
      bumpLeadIsolationDisposeSeq(agent)
    }
    leadIsolationSignatures.delete(agent)
    const dispose = leadIsolationDisposers.get(agent)
    if (dispose) {
      leadIsolationDisposers.delete(agent)
      try { dispose() } catch { /* ignore late disposal */ }
    }
  }

  function disposeLeadIsolation(agent) {
    disposeLeadIsolationInner(agent, { bumpSeq: true })
  }

  function leadIsolationSignature(role, effectiveAllowTools, rawAllowTools, toolIsolation) {
    const eff = [...new Set(Array.isArray(effectiveAllowTools) ? effectiveAllowTools : [])].sort()
    const raw = [...new Set(Array.isArray(rawAllowTools) ? rawAllowTools : [])].sort()
    return `${role ?? ''}|${toolIsolation ?? ''}|${eff.join('\u0000')}|${raw.join('\u0000')}`
  }

  async function applyLeadIsolation(agent, plan, role = 'lead_planning', { force = false } = {}) {
    if (!agent) return
    const entryDisposeSeq = getLeadIsolationDisposeSeq(agent)
    const runSerialized = async () => {
      const seq = bumpLeadIsolationSeq(agent)
      const wasRegistered = Boolean(plan && plans.get(agent) === plan)
      const isStale = () => (
        closedRef.value
        || !rootIsLive(agent)
        || getLeadIsolationSeq(agent) !== seq
        || getLeadIsolationDisposeSeq(agent) !== entryDisposeSeq
        || (plan && plan.phase === 'completed')
        || (wasRegistered && plans.get(agent) !== plan)
        || (plan && plans.has(agent) && plans.get(agent) !== plan)
      )
      if (isStale()) return
      const resolvedRole = (role === 'auto' || !role)
        ? ((!plan?.approved || plan?.phase === 'planning') ? 'lead_planning' : 'lead_executing')
        : role
      const cfg = safeConfigSnapshot(agent)
      if (cfg.toolIsolation !== 'strict') {
        disposeLeadIsolationInner(agent, { bumpSeq: false })
        return
      }
      const rootCwd = cwdOf(agent)
      // Lead never receives skills or persona overlays, so skip async
      // skills.list() / 332-persona catalog scans on every tools/change event.
      const catalog = await discoverCapabilitiesCatalog(ctx, rootCwd, undefined, {
        scope: agent,
        includeSkills: false,
        includeExperts: false,
      }).catch(() => null)
      if (isStale()) return
      const allowTools = buildRoleAllowlist(resolvedRole, {
        plan,
        catalog,
        isGitReady: isGitReadyForAgent(agent),
        fsInspectActive: isFsInspectActiveFor(agent),
        planningMcpGroups: cfg.planningMcpGroups,
      })
      const effectiveAllowTools = computeEffectiveAllowTools(agent, allowTools, {
        ctx,
        logger: ctx?.logger,
      })
      const signature = leadIsolationSignature(resolvedRole, effectiveAllowTools, allowTools, cfg.toolIsolation)
      // Skip the dispose+restrict cycle when nothing changed. Host
      // `tools.restrict()` emits `tools/change`, so an unconditional re-apply
      // from the tools/change refresh path feeding itself is an unbounded
      // self-triggered loop (100% CPU, ~1s request latency). Callers that
      // intentionally mutate capabilities (grant/approve/resume) pass
      // `{ force: true }` to bypass this guard.
      if (!force && leadIsolationDisposers.has(agent) && leadIsolationSignatures.get(agent) === signature) {
        return
      }
      // Lift any prior restriction before re-applying (DSH tools.restrict calls intersect).
      disposeLeadIsolationInner(agent, { bumpSeq: false })
      const dispose = await applyAgentIsolation(agent, {
        toolIsolation: cfg.toolIsolation,
        allowTools,
        filterPromptSections: true,
        suppressRuntimeContext: false,
        skills: [],
        personaSlug: null,
      }, { ctx, cwd: rootCwd, logger: ctx?.logger })
      if (isStale()) {
        try { dispose?.() } catch { /* ignore late disposal */ }
        return
      }
      leadIsolationDisposers.set(agent, dispose)
      if (dispose?.restrictApplied !== false) {
        leadIsolationSignatures.set(agent, signature)
      }
    }

    if (typeof agent !== 'object') return runSerialized()
    const prev = leadIsolationLocks.get(agent) ?? Promise.resolve()
    const next = prev.then(runSerialized, runSerialized)
    const settled = next.catch(() => {})
    leadIsolationLocks.set(agent, settled)
    return next
  }

  function registerPendingChildIsolation(childId, profile) {
    if (typeof childId !== 'string' || !childId || !profile) return
    pendingChildIsolations.set(childId, profile)
  }

  function clearPendingChildIsolation(childId) {
    if (typeof childId !== 'string' || !childId) return
    pendingChildIsolations.delete(childId)
  }

  function disposeChildRuntime(childId) {
    if (typeof childId !== 'string' || !childId) return
    pendingChildIsolations.delete(childId)
    childWrapUpNotices.delete(childId)
    liveChildAgentsById.delete(childId)
    const dispose = childIsolationDisposers.get(childId)
    if (dispose) {
      childIsolationDisposers.delete(childId)
      try { dispose() } catch { /* ignore late disposal */ }
    }
  }

  function clearChildSettlementState(childId) {
    if (typeof childId !== 'string' || !childId) return
    pendingChildEscalations.delete(childId)
    recentChildErrorsByChildId.delete(childId)
  }

  // Backward-compatible runtime disposal alias: must NEVER erase pending
  // settlement state (`pendingChildEscalations` / `recentChildErrorsByChildId`)
  // so `onAgentDisposed` firing before microtask settlement never swallows escalations.
  function disposeChildIsolation(childId) {
    disposeChildRuntime(childId)
  }

  function setChildWrapUpNotice(childId, text) {
    if (typeof childId !== 'string' || !childId) return false
    if (typeof text !== 'string' || !text.trim()) return false
    childWrapUpNotices.set(childId, text)
    return true
  }

  function clearChildWrapUpNotice(childId) {
    if (typeof childId !== 'string' || !childId) return false
    return childWrapUpNotices.delete(childId)
  }

  function recoverResumedChildProfile(childAgent, childId, _payload) {
    const tracked = [...missionChildren.values()].find(e => e.childId === childId) ?? null
    let ownerPlan = tracked ? findPlanForTrackedChild(tracked) : undefined
    let ownerAgent = null
    if (!ownerPlan) {
      for (const [rootAgent, candidate] of plans.entries()) {
        const rootId = rootAgent?.session?.id
        if (rootId && tracked?.sessionId && rootId === tracked.sessionId) {
          ownerPlan = candidate
          ownerAgent = rootAgent
          break
        }
        if (candidate && [...(candidate.jobs ?? [])].some(j => j.childId === childId)) {
          ownerPlan = candidate
          ownerAgent = rootAgent
          break
        }
        if (candidate?.tasks?.some(t => t.childId === childId || (t.runHistory ?? []).some(r => r?.childId === childId))) {
          ownerPlan = candidate
          ownerAgent = rootAgent
          break
        }
        const historyIds = new Set()
        for (const t of candidate?.tasks ?? []) {
          if (t.childId) historyIds.add(t.childId)
          for (const run of t.runHistory ?? []) {
            if (run?.childId) historyIds.add(run.childId)
          }
        }
        for (const recent of candidate?.recentJobs ?? []) {
          if (recent?.childId) historyIds.add(recent.childId)
        }
        for (const valEntry of candidate?.validationHistory ?? []) {
          if (valEntry?.childId) historyIds.add(valEntry.childId)
        }
        if (candidate?.planningStats?.lastCritic?.childId) {
          historyIds.add(candidate.planningStats.lastCritic.childId)
        }
        if (historyIds.has(childId)) {
          ownerPlan = candidate
          ownerAgent = rootAgent
          break
        }
      }
    }
    if (!ownerPlan && !tracked) return null
    // Only recover when this really is a Mission child (tracked, in a live
    // job, or in persisted history: tasks, runHistory, recentJobs,
    // validationHistory, or lastCritic) — foreign agents stay untouched.
    const liveJob = ownerPlan
      ? ([...(ownerPlan.jobs ?? [])].find(j => j.childId === childId) ?? null)
      : null
    const task = ownerPlan?.tasks?.find(t =>
      t.childId === childId || (t.runHistory ?? []).some(r => r?.childId === childId)) ?? null
    const recentJob = ownerPlan
      ? ((ownerPlan.recentJobs ?? []).find(r => r?.childId === childId) ?? null)
      : null
    const valHist = ownerPlan
      ? ((ownerPlan.validationHistory ?? []).find(v => v?.childId === childId) ?? null)
      : null
    const isLastCritic = ownerPlan?.planningStats?.lastCritic?.childId === childId
    if (!tracked && !liveJob && !task && !recentJob && !valHist && !isLastCritic) return null

    const role = tracked?.role
      ?? liveJob?.role
      ?? recentJob?.role
      ?? (valHist ? 'validator' : null)
      ?? (isLastCritic ? 'planning_critic' : null)
      ?? (task ? 'worker' : null)
      ?? 'worker'
    const validatorKind = tracked?.validatorKind
      ?? liveJob?.validatorKind
      ?? recentJob?.validatorKind
      ?? valHist?.kind
      ?? null
    const researchRole = tracked?.researchRole
      ?? liveJob?.researchRole
      ?? recentJob?.researchRole
      ?? null
    // Fail-closed: default unknown mode to 'readonly', never writable 'worker_worktree'.
    const mode = tracked?.mode
      ?? liveJob?.mode
      ?? recentJob?.mode
      ?? task?.mode
      ?? 'readonly'
    const profileRole = role === 'validator'
      ? (validatorKind === 'user_testing' ? 'validator_user_testing' : 'validator_scrutiny')
      : role === 'planning_critic'
        ? 'planning_critic'
        : role === 'research'
          ? (researchRole ? `research_${researchRole}` : 'research_codebase_scout')
          : (mode === 'worktree' ? 'worker_worktree' : 'worker_readonly')
    const rootAgentForPlan = ownerAgent ?? [...plans.entries()].find(([, c]) => c === ownerPlan)?.[0] ?? null
    const cwd = tracked?.cwd
      ?? tracked?.worktreeTop
      ?? liveJob?.cwd
      ?? liveJob?.worktreeTop
      ?? task?.worktree
      ?? (ownerAgent ? cwdOf(ownerAgent) : null)
      ?? (rootAgentForPlan ? cwdOf(rootAgentForPlan) : null)
      ?? undefined
    return {
      role: profileRole,
      plan: ownerPlan ?? null,
      task,
      isGitReady: tracked?.isGitReady ?? liveJob?.isGitReady ?? true,
      fsInspectActive: Boolean(tracked?.fsInspectActive ?? false),
      toolIsolation: 'strict',
      allowShell: Boolean(validatorKind === 'user_testing' && tracked?.targetHeadSource !== 'lead' && (tracked || liveJob?.integrationWorktree)),
      skills: [],
      personaSlug: tracked?.personaSlug ?? task?.personaSlug ?? null,
      cwd,
      suppressRuntimeContext: true,
      filterPromptSections: true,
      resumed: true,
    }
  }

  async function withPlanLock(sessionId, fn) {
    if (!sessionId) return fn()
    const prev = sessionLocks.get(sessionId) ?? Promise.resolve()
    let release
    const gate = new Promise(resolve => { release = resolve })
    const tail = prev.then(() => gate, () => gate)
    sessionLocks.set(sessionId, tail)
    await prev.catch(ignore)
    try {
      return await fn()
    } finally {
      release()
      if (sessionLocks.get(sessionId) === tail) sessionLocks.delete(sessionId)
    }
  }

  function ensureRuntimeFields(plan, sessionId) {
    if (!(plan.jobs instanceof Set)) plan.jobs = new Set()
    if (!(plan.dispatchingTasks instanceof Set)) plan.dispatchingTasks = new Set()
    if (!(plan.protectedPaths instanceof Set)) plan.protectedPaths = new Set()
    if (!(plan.queuedWakeIds instanceof Set)) plan.queuedWakeIds = new Set()
    if (!(plan.queuedWakeEvents instanceof Map)) plan.queuedWakeEvents = new Map()
    if (!Array.isArray(plan.activeJobs)) plan.activeJobs = []
    if (!Array.isArray(plan.recentJobs)) plan.recentJobs = []
    if (!Array.isArray(plan.keptWorktrees)) plan.keptWorktrees = []
    if (!Array.isArray(plan.history)) plan.history = []
    if (!Array.isArray(plan.planVersions)) plan.planVersions = []
    if (plan.approvedRoutingSnapshot === undefined) plan.approvedRoutingSnapshot = null
    if (!isPlainObject(plan.worktrees)) plan.worktrees = {}
    if (!isPlainObject(plan.poolDegraded)) plan.poolDegraded = {}
    if (!Number.isInteger(plan.roundsUsed)) plan.roundsUsed = Number.isInteger(plan.validationAttempts) ? plan.validationAttempts : 0
    if (!Number.isInteger(plan.attemptsRun)) plan.attemptsRun = Number.isInteger(plan.validationAttempts) ? plan.validationAttempts : 0
    if (!Number.isInteger(plan.validationAttempts)) plan.validationAttempts = plan.roundsUsed
    if (plan.generation === undefined) plan.generation = getSessionGeneration(sessionId)
    if (plan.inFlightReview === undefined) plan.inFlightReview = false
    if (plan.inFlightCritic === undefined) plan.inFlightCritic = false
    if (plan.criticStartedAt === undefined) plan.criticStartedAt = null
    if (plan.planningState === undefined) plan.planningState = plan.phase === 'planning' ? 'drafting' : null
    if (plan.planningBlockedReason === undefined) plan.planningBlockedReason = null
    if (plan.planningDiagnostics === undefined) plan.planningDiagnostics = null
    if (plan.pendingReview === undefined) plan.pendingReview = null
    if (plan.pendingAskInFlight === undefined) plan.pendingAskInFlight = false
    if (plan.clarifications === undefined) plan.clarifications = null
    if (plan.completing === undefined) plan.completing = false
    if (plan.validatingStarting === undefined) plan.validatingStarting = false
    if (plan.blockedReason === undefined) plan.blockedReason = null
    if (plan.planHash === undefined) plan.planHash = null
    if (plan.approvedAt === undefined) plan.approvedAt = null
    if (plan.integration === undefined) plan.integration = null
    if (plan.validatedHeadSha === undefined) plan.validatedHeadSha = null
    if (plan.validatedPlanHash === undefined) plan.validatedPlanHash = null
    if (!Number.isInteger(plan.planVersion) || plan.planVersion < 0) plan.planVersion = 0
    if (plan.pendingReapproval === undefined) plan.pendingReapproval = false
    if (plan.grantPromptInFlight === undefined) plan.grantPromptInFlight = false
    if (plan.lastValidationDiagnostic === undefined) plan.lastValidationDiagnostic = false
    if (!Array.isArray(plan.milestones)) plan.milestones = []
    if (!Array.isArray(plan.validationContract)) plan.validationContract = []
    if (!isPlainObject(plan.milestoneValidations)) plan.milestoneValidations = {}
    if (plan.cumulativeValidation === undefined) plan.cumulativeValidation = null
    if (!Array.isArray(plan.validationHistory)) plan.validationHistory = []
    if (plan.scrutinyValidation === undefined) plan.scrutinyValidation = null
    if (plan.userTestingValidation === undefined) plan.userTestingValidation = null
    if (plan.artifactsDir === undefined) plan.artifactsDir = null
    if (plan.validationMode === undefined) plan.validationMode = 'dual'
    if (!Array.isArray(plan.designOptions)) plan.designOptions = []
    if (!Array.isArray(plan.risks)) plan.risks = []
    if (plan.capabilities === undefined) plan.capabilities = null
    if (!Array.isArray(plan.capabilityGrants)) plan.capabilityGrants = []
    if (plan.repoMirror === undefined) plan.repoMirror = null
    // Backward compatibility: pre-Wave-C snapshots have tasks but no milestones.
    if (plan.milestones.length === 0 && plan.tasks.length > 0) {
      plan.milestones = [{ id: DEFAULT_MILESTONE_ID, title: 'Default Milestone', description: '', order: 0, status: 'active' }]
    }
    for (const task of plan.tasks) {
      if (!task.milestoneId) task.milestoneId = DEFAULT_MILESTONE_ID
      if (!Array.isArray(task.assertionIds)) task.assertionIds = []
      if (!task.origin) task.origin = 'plan'
      if (!Array.isArray(task.fixForAssertions)) task.fixForAssertions = []
      if (task.childId === undefined) task.childId = null
      if (task.lastError === undefined) task.lastError = null
      if (!Array.isArray(task.runHistory)) task.runHistory = []
      if (!Array.isArray(task.supersedesTaskIds)) task.supersedesTaskIds = []
      if (task.supersededBy === undefined) task.supersededBy = null
      if (task.personaSlug === undefined) task.personaSlug = null
      if (task.personaName === undefined) task.personaName = null
      if (task.personaEmoji === undefined) task.personaEmoji = null
      if (!Array.isArray(task.skills)) task.skills = []
      if (!Array.isArray(task.toolGroups)) task.toolGroups = []
      if (task.blockInfo === undefined) task.blockInfo = null
      if (!Array.isArray(task.scopeExpansions)) task.scopeExpansions = []
    }
    if (plan.milestones.length > 0) syncMilestoneStatuses(plan)
    return plan
  }

  function viewFor(plan, agent = null) {
    if (!plan) return null
    return buildMissionWireView(plan, {
      maxWorkers: safeConfigSnapshot(agent).maxWorkers,
      maxValidationRounds: plan.maxValidationRounds ?? defaultMaxValidationRounds,
      keptWorktreesCount: store.listKeptWorktrees().length,
      now,
    })
  }

  let sessionHostModule = null
  let sessionHostLoadStarted = false
  const pendingInitialPublishes = new Set() // agents whose first publish fired before loadHostSessionModule() settled
  function publishProjection(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId) return
    const view = plan ? viewFor(plan, agent) : null
    latestViews.set(sessionId, view)
    // Host-anchored publishing (ADR-0009, T-10 root cause): the Host
    // `appendPluginRecord` dispatches on a module-private `#appendRecord`,
    // so a second plugin-local `dsh-session` copy rejects every real
    // Session. `publishHostProjectionRecord` tries the anchored copy
    // directly (never gated on `instanceof`) and falls back to the
    // session-method path for mocks. The anchored module loads lazily on
    // first publish so controller import never blocks on the host tree.
    if (!sessionHostModule) {
      pendingInitialPublishes.add(agent)
    }
    if (!sessionHostLoadStarted) {
      sessionHostLoadStarted = true
      void loadHostSessionModule().then(mod => {
        sessionHostModule = mod
        // Republish all queued initial sessions (including explicit clears)
        // once the anchored copy is ready so no session's first projection is lost.
        const queued = [...pendingInitialPublishes]
        pendingInitialPublishes.clear()
        for (const queuedAgent of queued) {
          try {
            const sid = queuedAgent?.session?.id
            if (closedRef.value || !sid) continue
            const current = plans.get(queuedAgent)
            const queuedView = current ? viewFor(current, queuedAgent) : (latestViews.has(sid) ? latestViews.get(sid) : null)
            publishHostProjectionRecord({ sessionHost: sessionHostModule }, queuedAgent.session, MISSION_RECORD_TYPE, queuedView)
          } catch { /* ignore late republish */ }
        }
      }).catch(() => {
        sessionHostModule = null
        pendingInitialPublishes.clear()
      })
    }
    publishHostProjectionRecord({ sessionHost: sessionHostModule }, agent.session, MISSION_RECORD_TYPE, view)
  }

  function isCurrentPlan(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId || !plan) return false
    return plans.get(agent) === plan
      && !clearedSessions.has(sessionId)
      && !unsupportedVersionSessions.has(sessionId)
      && plan.generation === getSessionGeneration(sessionId)
  }

  function recordRecentJob(plan, job, { state = 'settled', finishedAt = now(), reportName = null, error = null } = {}) {
    if (!plan || !job) return
    if (!Array.isArray(plan.recentJobs)) plan.recentJobs = []
    const safeReport = typeof reportName === 'string' && reportName.trim()
      ? basename(reportName.trim())
      : null
    const entry = {
      runId: job.runId ?? null,
      childId: job.childId ?? job.activation?.childId ?? null,
      name: job.name ?? null,
      role: job.role ?? 'worker',
      researchRole: job.researchRole ?? null,
      mode: job.mode ?? null,
      validatorKind: job.validatorKind ?? null,
      taskId: job.taskId ?? null,
      milestoneId: job.milestoneId ?? null,
      state,
      route: projectCompactRoute(job.route),
      startedAt: typeof job.startedAt === 'number' && Number.isFinite(job.startedAt) ? job.startedAt : null,
      finishedAt: typeof finishedAt === 'number' && Number.isFinite(finishedAt) ? finishedAt : now(),
      reportName: safeReport,
      error: typeof error === 'string' && error.trim() ? clipText(error.trim(), 400) : null,
      personaSlug: job.personaSlug ?? null,
      personaName: job.personaName ?? null,
      ...(job.reusedWorktree === true ? { reusedWorktree: true } : {}),
    }
    plan.recentJobs = [
      ...plan.recentJobs.filter(item => !entry.runId || item?.runId !== entry.runId),
      entry,
    ].slice(-MAX_RECENT_JOBS)
  }

  function resolveRootCwdForSession(sessionId, plan = null) {
    if (sessionId) {
      for (const [rootAgent] of plans.entries()) {
        if (rootAgent?.session?.id === sessionId) {
          const dir = cwdOf(rootAgent)
          if (typeof dir === 'string' && dir) return dir
        }
      }
    }
    if (plan) {
      const rootAgent = findAgentForPlan(plan)
      if (rootAgent) {
        const dir = cwdOf(rootAgent)
        if (typeof dir === 'string' && dir) return dir
      }
      if (typeof plan.integration?.repoRoot === 'string' && plan.integration.repoRoot) {
        return plan.integration.repoRoot
      }
    }
    return null
  }

  function buildReadonlyDepRoots(dirs) {
    const depRoots = new Set(DSH_PACKAGE_DEP_ROOTS)
    for (const dir of dirs) {
      if (typeof dir !== 'string' || !dir) continue
      const nm = join(dir, 'node_modules')
      if (existsSync(nm)) depRoots.add(nm)
    }
    return [...depRoots]
  }

  function findLiveJobByChildId(childId) {
    if (!childId) return null
    for (const plan of plans.values()) {
      for (const job of plan.jobs ?? []) {
        if (job.childId === childId) return { plan, job }
      }
    }
    return null
  }

  function getTrackedChildError(runId, childId = null) {
    const entry = runId ? missionChildren.get(runId) : null
    if (entry?.lastAgentError) return entry.lastAgentError
    const cid = childId ?? entry?.childId ?? null
    if (cid && recentChildErrorsByChildId.has(cid)) return recentChildErrorsByChildId.get(cid)
    return null
  }

  function recordMissionEvent(sessionId, event) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!sid || !event || typeof event !== 'object') return null
    const entry = normalizeMissionEvent(event, {
      now,
      id: `ev-${++missionEventSeq}`,
    })
    if (!entry) return null
    let list = recentEventsBySession.get(sid)
    if (!list) {
      if (recentEventsBySession.size >= MAX_SESSION_CACHE_ENTRIES) {
        const oldest = recentEventsBySession.keys().next().value
        if (oldest !== undefined) recentEventsBySession.delete(oldest)
      }
      list = []
      recentEventsBySession.set(sid, list)
    }
    list.push(entry)
    if (list.length > MAX_RECENT_EVENTS) {
      list.splice(0, list.length - MAX_RECENT_EVENTS)
    }
    return entry
  }

  function clearRecentEvents(sessionId) {
    if (typeof sessionId === 'string' && sessionId) {
      recentEventsBySession.delete(sessionId)
    }
  }

  function recordMissionSpillId(rootSessionId, id) {
    if (typeof rootSessionId !== 'string' || !rootSessionId.trim()) return
    if (typeof id !== 'string' || !id.trim()) return
    let set = missionSessionSpillIds.get(rootSessionId)
    if (!set) {
      if (missionSessionSpillIds.size >= MAX_SESSION_CACHE_ENTRIES) {
        const oldest = missionSessionSpillIds.keys().next().value
        if (oldest !== undefined) missionSessionSpillIds.delete(oldest)
      }
      set = new Set()
      missionSessionSpillIds.set(rootSessionId, set)
    }
    boundedAdd(set, id.trim(), 256)
  }

  function abortInStepRetries(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return
    const set = activeInStepRetriesBySession.get(sessionId)
    if (!set) return
    activeInStepRetriesBySession.delete(sessionId)
    for (const ctrl of [...set]) {
      try { ctrl.abort() } catch { /* ignore */ }
    }
  }

  function trackMissionChild(job, plan = null) {
    if (!job?.runId) return
    const sessionId = job.sessionId ?? job.agentSessionId ?? null
    const isReadonly = job.role === 'validator'
      || job.role === 'planning_critic'
      || job.mode === 'readonly'
      || job.validatorKind === 'user_testing'
    const allowedRoots = []
    if (typeof job.cwd === 'string' && job.cwd) allowedRoots.push(job.cwd)
    if (typeof job.integrationWorktree === 'string' && job.integrationWorktree) {
      allowedRoots.push(job.integrationWorktree)
    }
    if (typeof store.reportsDir === 'string' && store.reportsDir) allowedRoots.push(store.reportsDir)
    const artifacts = artifactsFor(sessionId)
    if (artifacts?.dir) allowedRoots.push(artifacts.dir)
    const rootCwd = resolveRootCwdForSession(sessionId, plan)
    const readonlyDepRoots = buildReadonlyDepRoots([job.cwd, job.integrationWorktree, rootCwd])

    const existing = missionChildren.get(job.runId)
    const resolvedChildId = job.childId ?? job.activation?.childId ?? existing?.childId ?? null
    const resolvedSessionId = sessionId ?? existing?.sessionId ?? null
    if (resolvedSessionId) {
      recordMissionSpillId(resolvedSessionId, resolvedSessionId)
      if (resolvedChildId) recordMissionSpillId(resolvedSessionId, resolvedChildId)
    }
    const resolvedRole = job.role ?? existing?.role ?? 'worker'
    const resolvedMode = job.mode ?? existing?.mode ?? null
    const baseExtras = Array.isArray(job.extraAllowedTools)
      ? [...job.extraAllowedTools]
      : (Array.isArray(existing?.extraAllowedTools) ? [...existing.extraAllowedTools] : [])
    const normalizedExtras = resolvedRole === 'worker'
      ? (resolvedMode === 'readonly' ? [...new Set([...baseExtras, 'mission_worker_escalate'])] : baseExtras)
      : baseExtras.filter(name => name !== 'mission_worker_escalate')
    missionChildren.set(job.runId, {
      runId: job.runId,
      childId: resolvedChildId,
      sessionId: resolvedSessionId,
      name: job.name ?? existing?.name ?? null,
      role: resolvedRole,
      mode: resolvedMode,
      validatorKind: job.validatorKind ?? existing?.validatorKind ?? null,
      taskId: job.taskId ?? existing?.taskId ?? null,
      milestoneId: job.milestoneId ?? existing?.milestoneId ?? null,
      personaSlug: job.personaSlug ?? existing?.personaSlug ?? null,
      personaName: job.personaName ?? existing?.personaName ?? null,
      isGitReady: typeof job.isGitReady === 'boolean' ? job.isGitReady : (existing?.isGitReady ?? true),
      isCapabilityCurator: Boolean(job.isCapabilityCurator ?? existing?.isCapabilityCurator),
      extraAllowedTools: normalizedExtras,
      state: job.state ?? existing?.state ?? 'running',
      route: job.route ?? existing?.route ?? null,
      cwd: job.cwd ?? existing?.cwd ?? null,
      worktreeTop: job.worktreeTop ?? existing?.worktreeTop ?? null,
      reusedWorktree: Boolean(job.reusedWorktree ?? existing?.reusedWorktree),
      integrationWorktree: job.integrationWorktree ?? existing?.integrationWorktree ?? null,
      targetHeadSource: job.targetHeadSource ?? existing?.targetHeadSource ?? null,
      startedAt: job.startedAt ?? existing?.startedAt ?? now(),
      deadlineMs: Number.isFinite(job.deadlineMs) ? job.deadlineMs : (existing?.deadlineMs ?? 0),
      isReadonly,
      allowedRoots: [...new Set(allowedRoots)],
      readonlyDepRoots,
      currentTool: existing?.currentTool ?? null,
      toolCallsCount: existing?.toolCallsCount ?? 0,
      toolErrorsCount: existing?.toolErrorsCount ?? 0,
      guardDenialsCount: existing?.guardDenialsCount ?? 0,
      lastActivityAt: existing?.lastActivityAt ?? (job.startedAt ?? now()),
      lastStreamAt: existing?.lastStreamAt ?? null,
      streamFramesCount: existing?.streamFramesCount ?? 0,
      agentLoopStatus: existing?.agentLoopStatus ?? null,
      repeatErrorStreak: existing?.repeatErrorStreak ?? 0,
      lastErrorSignature: existing?.lastErrorSignature ?? null,
      stallState: existing?.stallState ?? 'healthy',
      stallReason: existing?.stallReason ?? null,
      stalledAt: existing?.stalledAt ?? null,
      stallSteered: Boolean(existing?.stallSteered),
      stallAborting: Boolean(existing?.stallAborting),
      recentTools: Array.isArray(existing?.recentTools) ? existing.recentTools : [],
      lastAgentError: existing?.lastAgentError ?? null,
      lastAgentErrorAt: existing?.lastAgentErrorAt ?? null,
      retryAttempt: Number.isInteger(job.retryAttempt) ? job.retryAttempt : (existing?.retryAttempt ?? 0),
      maxRetryAttempts: Number.isInteger(job.maxRetryAttempts) ? job.maxRetryAttempts : (existing?.maxRetryAttempts ?? 0),
      lastTransientError: job.lastTransientError ?? existing?.lastTransientError ?? null,
      // Centralized zero-steer invariant (F-03): structured children are
      // flagged at tracking time so `canSteerChild` never depends on callers
      // remembering their role string.
      hasOutputSchema: Boolean(
        job.hasOutputSchema === true
        || job.outputSchema !== undefined && job.outputSchema !== null
        || resolvedRole === 'planning_critic'
        || resolvedRole === 'validator'
        || existing?.hasOutputSchema === true,
      ),
    })
    if (existing?.childId && resolvedChildId && existing.childId !== resolvedChildId) {
      const stillReferenced = [...missionChildren.values()].some(e => e.runId !== job.runId && e.childId === existing.childId)
      if (!stillReferenced) {
        disposeChildRuntime(existing.childId)
      }
    }
    // Bind the activation-budget token carried on the activation (if any) so
    // terminal paths release exactly one slot per runId. Re-tracking with a
    // fresh activation (worker/validator childId refresh) rebinds cleanly.
    const activationToken = job.activation?.missionActivationToken
      ?? job.missionActivationToken
      ?? null
    if (activationToken) {
      const previousToken = activationBudgetTokensByRunId.get(job.runId)
      if (previousToken && previousToken !== activationToken) {
        activationBudget.release(previousToken)
      }
      activationBudgetTokensByRunId.set(job.runId, activationToken)
    }
    if (!existing && resolvedSessionId) {
      if (resolvedRole === 'research') {
        const scoutName = typeof job.researchRole === 'string' && job.researchRole.trim()
          ? job.researchRole.trim()
          : (job.name || job.runId)
        recordMissionEvent(resolvedSessionId, {
          kind: 'dispatch',
          from: 'lead',
          to: 'research',
          status: 'running',
          label: `Dispatched research scout: ${scoutName}`,
          childId: resolvedChildId ?? undefined,
        })
      } else if (
        resolvedRole === 'planning_critic'
        || resolvedRole === 'planning_advisor'
        || resolvedRole === 'plan_advisor'
      ) {
        recordMissionEvent(resolvedSessionId, {
          kind: 'dispatch',
          from: 'lead',
          to: 'advisor',
          status: 'running',
          label: `Dispatched Plan Advisor @${job.name || job.runId}`,
          childId: resolvedChildId ?? undefined,
        })
      }
    }
    ensureStallWatchdogRunning()
  }

  function untrackMissionChild(runId) {
    const existing = missionChildren.get(runId)
    missionChildren.delete(runId)
    if (existing?.childId) {
      const stillReferenced = [...missionChildren.values()].some(e => e.childId === existing.childId)
      if (!stillReferenced) {
        liveChildAgentsById.delete(existing.childId)
        childWrapUpNotices.delete(existing.childId)
        pendingChildIsolations.delete(existing.childId)
      }
    }
    if (missionChildren.size === 0) {
      stopStallWatchdog()
    }
  }

  function trackReadonlyChild(job, plan = null) {
    if (job.role === 'validator' || job.mode === 'readonly' || job.validatorKind === 'user_testing') {
      trackMissionChild(job, plan)
    }
  }

  function untrackReadonlyChild(runId) {
    untrackMissionChild(runId)
  }

  function findMissionChild(targetAgent) {
    if (!targetAgent) return null
    const id = targetAgent.id ?? targetAgent.session?.id ?? null
    const agentName = targetAgent.name ?? null
    for (const entry of missionChildren.values()) {
      if (id && entry.childId && entry.childId === id) return entry
      if (agentName && entry.name && entry.name === agentName) return entry
    }
    return null
  }

  function isMissionReadonlyChild(targetAgent) {
    const tracked = findMissionChild(targetAgent)
    return Boolean(tracked?.isReadonly)
  }

  function isMissionWorkerChild(targetAgent) {
    const tracked = findMissionChild(targetAgent)
    return Boolean(tracked && tracked.role === 'worker')
  }

  function hasChildEscalation(childId) {
    return Boolean(typeof childId === 'string' && childId && pendingChildEscalations.has(childId))
  }

  function consumeChildEscalation(childId) {
    if (typeof childId !== 'string' || !childId || !pendingChildEscalations.has(childId)) return null
    const entry = pendingChildEscalations.get(childId)
    pendingChildEscalations.delete(childId)
    return entry
  }

  function recordChildEscalation(targetAgent, payload = {}) {
    if (!targetAgent || isMissionLead(targetAgent)) {
      throw new Error('mission_worker_escalate chỉ dành cho Worker subagent đang thực thi task.')
    }
    const tracked = findMissionChild(targetAgent)
    if (!tracked || tracked.role !== 'worker') {
      throw new Error('mission_worker_escalate chỉ được gọi bởi Worker subagent (cấm Lead, Validator và Planning Research).')
    }
    const ownerPlan = findPlanForTrackedChild(tracked)
    const activeJob = ownerPlan
      ? ([...(ownerPlan.jobs ?? [])].find(j => j.runId === tracked.runId)
        ?? [...(ownerPlan.jobs ?? [])].find(j => tracked.childId && j.childId === tracked.childId)
        ?? null)
      : null
    if (activeJob && (activeJob.finished || activeJob.terminalSettled || activeJob.timedOut || activeJob.stalledAborted)) {
      throw new Error('Tác vụ Worker đã kết thúc; không thể gửi escalation nữa.')
    }

    const reasonCode = String(payload?.reason_code ?? payload?.reasonCode ?? '').trim()
    if (!VALID_ESCALATION_REASON_CODES.has(reasonCode)) {
      throw new Error(
        `reason_code "${reasonCode}" không hợp lệ (chỉ nhận: ${[...VALID_ESCALATION_REASON_CODES].join(', ')}).`,
      )
    }
    const summary = String(payload?.summary ?? '').trim()
    if (summary.length < 10 || summary.length > 2_000) {
      throw new Error('summary của mission_worker_escalate phải dài từ 10 đến 2.000 ký tự.')
    }
    const cleanList = (raw, max, maxLen) => (Array.isArray(raw)
      ? [...new Set(raw.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim().slice(0, maxLen)))].slice(0, max)
      : [])
    const requestedWriteScopes = cleanList(payload?.requested_write_scopes ?? payload?.requestedWriteScopes, 20, 260)
    const requestedToolGroups = cleanList(payload?.requested_tool_groups ?? payload?.requestedToolGroups, 20, 80)
    const requestedTools = cleanList(payload?.requested_tools ?? payload?.requestedTools, 32, 120)
    const requestedSkills = cleanList(payload?.requested_skills ?? payload?.requestedSkills, 20, 120)
    const blockingDepRaw = String(payload?.blocking_dep ?? payload?.blockingDep ?? '').trim()
    const blockingDep = blockingDepRaw ? blockingDepRaw.slice(0, 120) : null
    const partialProgressRaw = String(payload?.partial_progress ?? payload?.partialProgress ?? '').trim()
    const partialProgress = partialProgressRaw ? partialProgressRaw.slice(0, 2_000) : null

    // Enforce Hard-Denylist unconditionally on Worker escalations (Rule R2).
    if (typeof guardMod.checkEscalationCapabilities === 'function') {
      const capCheck = guardMod.checkEscalationCapabilities({ requestedToolGroups, requestedTools })
      if (capCheck && capCheck.ok === false) {
        const deniedList = Array.isArray(capCheck.denied) && capCheck.denied.length > 0
          ? capCheck.denied.join(', ')
          : [...requestedToolGroups, ...requestedTools].join(', ')
        throw new Error(
          `Từ chối escalation: yêu cầu công cụ/nhóm thuộc Hard-Denylist không bao giờ được cấp trong Mission: ${deniedList}.`,
        )
      }
    } else {
      const deniedHard = [
        ...requestedToolGroups.filter(g => isHardDeniedGroup(g) || isHardDeniedTool(g)),
        ...requestedTools.filter(isHardDeniedTool),
      ]
      if (deniedHard.length > 0) {
        throw new Error(
          `Từ chối escalation: yêu cầu công cụ/nhóm thuộc Hard-Denylist không bao giờ được cấp trong Mission: ${[...new Set(deniedHard)].join(', ')}.`,
        )
      }
    }

    const childId = tracked.childId ?? targetAgent.id ?? targetAgent.session?.id ?? null
    if (!childId) {
      throw new Error('Không xác định được childId của Worker để ghi nhận escalation.')
    }
    const escalation = {
      reasonCode,
      summary,
      requestedWriteScopes,
      requestedToolGroups,
      requestedSkills,
      blockingDep,
      partialProgress,
      at: new Date(now()).toISOString(),
    }
    pendingChildEscalations.set(childId, escalation)
    if (activeJob) {
      activeJob.pendingEscalation = escalation
    }
    if (tracked.sessionId) {
      recordMissionEvent(tracked.sessionId, {
        kind: 'escalation',
        from: 'worker',
        to: 'lead',
        status: reasonCode,
        label: `${tracked.taskId || tracked.name || 'Worker'} escalated (${reasonCode})`,
        taskId: tracked.taskId ?? undefined,
        milestoneId: tracked.milestoneId ?? undefined,
        childId,
      })
      Object.defineProperty(escalation, '__eventRecorded', { value: true, enumerable: false })
    }
    return {
      ok: true,
      childId,
      taskId: tracked.taskId ?? null,
      escalation,
    }
  }

  function isCapabilityCuratorChild(targetAgent) {
    const tracked = findMissionChild(targetAgent)
    return Boolean(tracked?.isCapabilityCurator)
  }

  function findPlanForTrackedChild(tracked) {
    if (!tracked) return undefined
    if (tracked.sessionId) {
      for (const [rootAgent, candidate] of plans.entries()) {
        if (rootAgent?.session?.id === tracked.sessionId) return candidate
      }
    }
    for (const candidate of plans.values()) {
      for (const job of candidate.jobs ?? []) {
        if ((tracked.childId && job.childId === tracked.childId) || (tracked.name && job.name === tracked.name)) {
          return candidate
        }
      }
    }
    return undefined
  }

  /**
   * Release the activation-budget slot bound to a runId (F-01). Safe to call
   * repeatedly; stopping-unconfirmed children keep their slot (marked
   * stopping) until `releaseActivationBudgetTokenNow` runs at real disposal.
   */

  function releaseActivationBudgetToken(runId, { stopping = false } = {}) {
    if (!runId) return
    const token = activationBudgetTokensByRunId.get(runId)
    if (!token) return
    activationBudgetTokensByRunId.delete(runId)
    if (stopping) {
      activationBudget.markStopping(token)
      // Keep a pending release so a late real disposal still frees the slot;
      // the budget's timed bound prunes it regardless after the grace window.
      stoppingBudgetReleases.set(token, runId)
    } else {
      activationBudget.release(token)
    }
  }

  function releaseActivationBudgetTokenNow(runId) {
    if (!runId) return
    const token = activationBudgetTokensByRunId.get(runId)
    if (token) {
      activationBudgetTokensByRunId.delete(runId)
      activationBudget.release(token)
    }
    for (const [pendingToken, pendingRunId] of [...stoppingBudgetReleases.entries()]) {
      if (pendingRunId === runId) {
        stoppingBudgetReleases.delete(pendingToken)
        activationBudget.release(pendingToken)
      }
    }
  }

  function settleChildTerminal({ childId = null, runId = null, preserveEscalation = false } = {}) {
    if (runId) {
      releaseActivationBudgetTokenNow(runId)
      untrackMissionChild(runId)
    }
    if (childId) {
      disposeChildRuntime(childId)
      if (!preserveEscalation) clearChildSettlementState(childId)
    }
  }

  function getPlan(agent) {
    if (!agent?.session?.id) return undefined
    const existing = plans.get(agent)
    if (existing) {
      if (existing.pendingAskInFlight === undefined) existing.pendingAskInFlight = false
      return existing
    }
    const sessionId = agent.session.id
    if (clearedSessions.has(sessionId) || missingSessions.has(sessionId) || !rootIsLive(agent)) return undefined
    const detailed = store.loadDetailed(sessionId)
    if (detailed.status === 'missing') {
      boundedAdd(missingSessions, sessionId, MAX_SESSION_CACHE_ENTRIES)
      return undefined
    }
    if (detailed.status === 'unsupported-version') {
      boundedAdd(unsupportedVersionSessions, sessionId, MAX_SESSION_CACHE_ENTRIES)
      ctx.logger?.warn?.(`Mission: phiên "${sessionId}" có schema mới hơn phiên bản hiện tại; từ chối nạp/ghi đè.`)
      return undefined
    }
    if (detailed.status === 'corrupt' || detailed.status === 'io-error') {
      ctx.logger?.warn?.(`Mission: không thể nạp trạng thái phiên "${sessionId}" (${detailed.status}): ${detailed.error?.message || 'lỗi đọc dữ liệu'}`)
      return undefined
    }
    const loaded = hydratePlan(detailed.plan, { now })
    if (loaded) {
      ensureRuntimeFields(loaded, sessionId)
      plans.set(agent, loaded)
      publishProjection(agent, loaded)
      if (!closedRef.value && loaded.phase !== 'completed' && !leadIsolationDisposers.has(agent) && !rehydratingIsolation.has(agent)) {
        rehydratingIsolation.add(agent)
        const targetRole = (!loaded.approved || loaded.phase === 'planning') ? 'lead_planning' : 'lead_executing'
        void applyLeadIsolation(agent, loaded, targetRole)
          .catch(ignore)
          .finally(() => rehydratingIsolation.delete(agent))
      }
      if (loaded.activeJobs.length > 0) {
        void reconcileSurvivingChildren(agent, loaded)
      }
      return loaded
    }
    ctx.logger?.warn?.(`Mission: dữ liệu trạng thái của phiên "${sessionId}" không hợp lệ sau hydrate.`)
    return undefined
  }

  function persist(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId || !plan) return Promise.resolve({ ok: false })
    if (!isCurrentPlan(agent, plan)) return Promise.resolve({ ok: false })
    if (plan.paused) abortInStepRetries(sessionId)
    missingSessions.delete(sessionId)
    publishProjection(agent, plan)
    const snapshot = serializePlan(plan, { now })
    const promise = store.save(sessionId, snapshot)
    void Promise.resolve(promise).then(result => {
      if (result && result.ok === false && result.error?.code !== 'SAVE_CANCELLED') {
        ctx.logger?.warn?.(`Mission: lưu trạng thái phiên "${sessionId}" thất bại: ${result.error?.message || String(result.error)}`)
      }
    })
    // Non-blocking mission index receipt (latest 100). Never breaks orchestration.
    if (store.stateDir) {
      const write = recordMissionHistory(store.stateDir, plan, { now, sessionId })
        .catch(ignore)
        .finally(() => historyWrites.delete(write))
      historyWrites.add(write)
    }
    return promise
  }

  // Goal and Agent Teams synchronisation live in projection.js.

  function clearPendingWake(agent) {
    const buf = pendingWakes.get(agent)
    if (!buf) return
    if (buf.timer) clearTimeout(buf.timer)
    pendingWakes.delete(agent)
  }

  function purgeQueuedMissionWakes(agent, plan) {
    const inbox = agent?.inbox
    const canRemove = typeof inbox?.remove === 'function'
    const idsToRemove = new Set()
    if (plan?.queuedWakeIds instanceof Set) {
      for (const id of plan.queuedWakeIds) {
        if (typeof id === 'string' && id) idsToRemove.add(id)
      }
      plan.queuedWakeIds.clear()
    }
    if (plan?.queuedWakeEvents instanceof Map) {
      plan.queuedWakeEvents.clear()
    }
    const nextTurn = Array.isArray(inbox?.nextTurn) ? inbox.nextTurn : []
    for (const item of nextTurn) {
      if (item?.source?.kind === 'mission-pilot' && typeof item.id === 'string' && item.id) {
        idsToRemove.add(item.id)
      }
    }
    let removed = 0
    if (canRemove) {
      for (const id of idsToRemove) {
        try {
          if (inbox.remove(id)) removed++
        } catch { /* already claimed or absent */ }
      }
    }
    return removed
  }

  function flushLeadWake(agent, plan) {
    const buf = pendingWakes.get(agent)
    if (!buf) return
    if (buf.timer) clearTimeout(buf.timer)
    pendingWakes.delete(agent)
    if (buf.events.length === 0) return
    if (closedRef.value || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.phase === 'completed') return
    if (typeof agent.followup !== 'function') return

    // Coalesce any still-unread mission-pilot wake notice in `agent.inbox.nextTurn`
    // so rapid completions produce ONE combined wakeup turn with zero lost events.
    let events = [...buf.events]
    const inbox = agent?.inbox
    if (typeof inbox?.remove === 'function') {
      const priorEvents = []
      const idsToCheck = new Set()
      if (plan.queuedWakeIds instanceof Set) {
        for (const id of plan.queuedWakeIds) {
          if (typeof id === 'string' && id) idsToCheck.add(id)
        }
        plan.queuedWakeIds.clear()
      }
      const nextTurn = Array.isArray(inbox.nextTurn) ? inbox.nextTurn : []
      for (const item of nextTurn) {
        if (item?.source?.kind === 'mission-pilot' && typeof item.id === 'string' && item.id) {
          idsToCheck.add(item.id)
        }
      }
      for (const oldId of idsToCheck) {
        let removed = false
        try {
          removed = Boolean(inbox.remove(oldId))
        } catch { /* ignore */ }
        if (removed && plan.queuedWakeEvents instanceof Map && plan.queuedWakeEvents.has(oldId)) {
          priorEvents.push(...plan.queuedWakeEvents.get(oldId))
        }
      }
      if (plan.queuedWakeEvents instanceof Map) plan.queuedWakeEvents.clear()
      if (priorEvents.length > 0) {
        events = [...priorEvents, ...events].slice(-24)
      }
    }

    const lines = ['[DSH Mission] Cập nhật kết quả từ tác vụ nền:']
    for (const ev of events) {
      if (ev.role === 'validator') {
        lines.push(`- Validator @${ev.name}: verdict=${ev.verdict ?? 'ERROR'} (stopReason=${ev.stopReason})`)
        if (ev.blockers?.length) lines.push(`  Blockers: ${ev.blockers.join(' | ')}`)
        if (ev.notes?.length) lines.push(`  Notes: ${ev.notes.join(' | ')}`)
        if (ev.reportPath) {
          lines.push(`  Biên bản đầy đủ: ${ev.reportPath}`)
        } else if (ev.reportName) {
          lines.push(`  Biên bản đầy đủ: reports/${ev.reportName}`)
        }
        if ((ev.verdict === 'PASS' || ev.verdict === 'PASS_WITH_NOTES')
          && Array.isArray(ev.pendingValidatorKinds)
          && ev.pendingValidatorKinds.length > 0) {
          lines.push(
            `  → Chưa thể gọi mission_complete: chế độ ${ev.validationMode || 'dual'} vẫn cần ${ev.pendingValidatorKinds.join(', ')} cho ${ev.milestoneId || 'milestone'} `
            + `(hãy gọi \`mission_validate\` với \`validator_kind: "${ev.pendingValidatorKinds[0]}"\`).`,
          )
        }
        if (ev.verdict === 'RETRY') {
          lines.push('  → Gợi ý Warm Retry: các task đã completed thuộc milestone bị RETRY có thể chạy lại trực tiếp bằng `mission_dispatch({ task_ids: [...], retry_notes })` (tự nạp ngữ cảnh worktree/diff/blockers), hoặc dùng `mission_add_fix_tasks` để thêm fix task.')
        }
        if (ev.summary) lines.push(`  Tóm tắt: ${clipText(ev.summary, 1200)}`)
      } else if (ev.role === 'planning_critic') {
        const roundInfo = Number.isInteger(ev.round) && Number.isInteger(ev.maxRounds) && ev.maxRounds > 0
          ? ` (vòng ${ev.round}/${ev.maxRounds})`
          : ''
        lines.push(`- Plan Critic @${ev.name}${roundInfo}: verdict=${ev.verdict ?? 'ERROR'}${ev.model ? ` [model=${ev.model}]` : ''}`)
        if (ev.reportName) {
          lines.push(`  Biên bản đầy đủ: reports/${ev.reportName} (đọc qua \`mission_inspect_artifact({ kind: "critic_report", name: "${ev.reportName}" })\`)`)
        }
        if (ev.summary) lines.push(`  Nhận xét: ${clipText(ev.summary, 1000)}`)
        if (Array.isArray(ev.criticalFindings) && ev.criticalFindings.length > 0) {
          lines.push('  Phát hiện nghiêm trọng:')
          for (const f of ev.criticalFindings.slice(0, 10)) {
            lines.push(`  - [${f?.area || 'general'}] ${clipText(String(f?.message ?? ''), 320)}${f?.evidence ? ` (bằng chứng: ${clipText(String(f.evidence), 180)})` : ''}`)
          }
        }
        if (Array.isArray(ev.warnings) && ev.warnings.length > 0) {
          lines.push(`  Cảnh báo: ${ev.warnings.slice(0, 6).map(w => clipText(String(w ?? ''), 200)).join(' | ')}`)
        }
        if (Array.isArray(ev.openQuestions) && ev.openQuestions.length > 0) {
          lines.push(`  Câu hỏi mở cho người dùng: ${ev.openQuestions.slice(0, 6).map(q => clipText(String(q ?? ''), 220)).join(' | ')}`)
        }
        if (ev.verdict === 'ERROR') {
          lines.push(`  ⛔ FAIL-CLOSED${ev.error ? ` (${clipText(String(ev.error), 300)})` : ''}: Không mở Thẻ Duyệt Kế Hoạch. Hãy báo rõ nguyên nhân cho người dùng và DỪNG LẠI.`)
        } else if (ev.verdict === 'REVISE' && !ev.bypassedByLoopCap) {
          lines.push('  → Hãy đọc kiểm tra lại mã nguồn/callers liên quan hoặc hỏi người dùng qua `ask_user_question` (nếu có câu hỏi mở), cập nhật bản kế hoạch rồi gọi lại `mission_critic_plan`.')
        } else if (ev.bypassedByLoopCap) {
          lines.push('  ⚠️ Đã chạm trần vòng phản biện Plan Critic (`maxPlanCriticRounds`) mà vẫn còn mục chưa duyệt — hãy gọi `mission_propose_plan({ use_verified_draft: true })` để mở Thẻ Duyệt kèm cảnh báo đỏ nổi bật cho người dùng tự quyết định.')
        } else {
          lines.push('  → Kế hoạch đã được Plan Critic thẩm định. Hãy gọi `mission_propose_plan({ use_verified_draft: true })` ngay để mở Thẻ Duyệt Kế Hoạch cho người dùng.')
        }
      } else if (ev.role === 'research') {
        lines.push(`- Planning Research hoàn tất (${ev.okCount ?? 0}/${ev.total ?? 0} subagent thành công)${ev.researchArtifact ? ` — artifact: \`${ev.researchArtifact}\` (\`mission_inspect_artifact({ kind: "research" })\`)` : ''}`)
        for (const item of Array.isArray(ev.entries) ? ev.entries : []) {
          const badge = item.name ? `@${item.name} (${item.role})` : item.role
          const reportBit = item.reportName ? ` · report: reports/${item.reportName} (\`mission_inspect_artifact({ kind: "research_report", name: "${item.reportName}" })\`)` : ''
          lines.push(`  - ${badge}: status=${item.status}${item.model ? ` [${item.model}]` : ''}${reportBit}`)
          if (item.summary) lines.push(`    ${clipText(item.summary, 900)}`)
          else if (item.error) lines.push(`    Lỗi: ${clipText(item.error, 300)}`)
        }
        lines.push('  → Bước tiếp theo theo workflow: dùng `ask_user_question` làm rõ với người dùng các điểm còn mở dựa trên bằng chứng vừa thu thập (hoặc dùng `locked_spec` nếu đặc tả đã chốt rõ), sau đó soạn Draft Plan và gửi `mission_critic_plan` (ở deep mode) / `mission_propose_plan`.')
      } else {
        const gitBit = ev.branch
          ? ` [branch=${ev.branch}${ev.commits ? `, ${ev.commits} commit` : ''}${ev.dirtyCount ? `, ${ev.dirtyCount} dirty` : ''}]`
          : ''
        lines.push(`- Worker @${ev.name}${ev.taskId ? ` (task ${ev.taskId})` : ''}: ${ev.stopReason}${ev.model ? ` [model=${ev.model}]` : ''}${gitBit}`)
        const isWorktreeTask = ev.mode === 'worktree' || (ev.mode == null && Boolean(ev.branch))
        if (ev.status === 'blocked' || ev.stopReason === 'blocked') {
          const esc = ev.escalation ?? {}
          lines.push(`  ⚠️ BLOCKED — ESCALATED (${esc.reasonCode ?? 'blocked'}): ${clipText(esc.summary ?? ev.summary ?? '', 500)}`)
          if (Array.isArray(esc.requestedWriteScopes) && esc.requestedWriteScopes.length > 0) {
            lines.push(`  Requested write_scopes: ${esc.requestedWriteScopes.join(', ')} → xử lý bằng mission_dispatch({ task_ids: ["${ev.taskId}"], expand_write_scopes: [...] }) (nếu không trùng sibling) hoặc mission_add_fix_tasks({ supersedes_task_ids: ["${ev.taskId}"] }).`)
          }
          if ((Array.isArray(esc.requestedToolGroups) && esc.requestedToolGroups.length > 0)
            || (Array.isArray(esc.requestedSkills) && esc.requestedSkills.length > 0)) {
            lines.push(`  Requested capabilities: groups=[${(esc.requestedToolGroups ?? []).join(', ')}], skills=[${(esc.requestedSkills ?? []).join(', ')}] → gọi mission_grant_capabilities({ target: "task:${ev.taskId}", ... }) rồi mission_dispatch({ task_ids: ["${ev.taskId}"] }).`)
          }
          if (esc.blockingDep) {
            lines.push(`  Blocking dependency: ${esc.blockingDep}`)
          }
        } else if (ev.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope) {
          lines.push(`  ⚠️ OUT_OF_SCOPE: task sửa tệp ngoài write_scopes — ${ev.violatingPaths?.join(', ') || 'không rõ tệp'}. Hãy sửa/re-run trong phạm vi hoặc re-plan; task này bị giữ ngoài integration và chặn validation.`)
        } else if (ev.integrationStatus === INTEGRATION_TASK_STATUS.conflict) {
          lines.push(`  ⚠️ INTEGRATION CONFLICT: ${ev.conflictFiles?.join(', ') || 'không rõ tệp'}. Nhánh Worker vẫn được giữ nguyên; hãy xử lý rồi chạy mission_integrate.`)
        } else if (ev.stopReason === 'empty_no_changes') {
          lines.push('  ⚠️ EMPTY NO-CHANGES: Worker hoàn thành nhưng worktree rỗng (0 commit, 0 tệp thay đổi) và không có báo cáo đầu ra; task được đánh dấu failed thay vì completed.')
        } else if (ev.taskId && ev.stopReason === 'completed' && isWorktreeTask && ev.integrationStatus !== INTEGRATION_TASK_STATUS.noChanges) {
          lines.push('  → Hãy gọi `mission_integrate` để gộp task này vào integration branch trước khi kiểm định.')
        }
        if (ev.salvageable?.hasCommits) {
          const scopeNote = ev.salvageable.inScope === false ? ' (ngoài write_scopes — cần rà soát)' : ''
          lines.push(`  💾 TIMEOUT SALVAGE (${ev.salvageable.commits?.length ?? 0} commit sạch @ ${ev.salvageable.headSha?.slice(0, 8) ?? 'HEAD'})${scopeNote}: có thể xác minh nhanh và tích hợp thay vì chạy lại từ đầu.`)
        }
        if (ev.reportPath) {
          lines.push(`  Báo cáo đầy đủ: ${ev.reportPath}`)
        }
        if (ev.summary) lines.push(`  Tóm tắt: ${clipText(ev.summary, 1000)}`)
      }
    }
    const { runningWorkers, runningValidators, runningResearch, runningCritics, stoppingUnconfirmed } = jobCountsOf(plan)
    const activeTotal = runningWorkers + runningValidators + runningResearch + runningCritics + stoppingUnconfirmed
    if (activeTotal > 0) {
      const parts = [
        `${runningWorkers} worker`,
        `${runningValidators} validator`,
        ...(runningResearch > 0 ? [`${runningResearch} research`] : []),
        ...(runningCritics > 0 ? [`${runningCritics} plan_critic`] : []),
        ...(stoppingUnconfirmed ? [`${stoppingUnconfirmed} stopping-unconfirmed`] : []),
      ]
      lines.push('', `Trạng thái hiện tại: còn ${activeTotal} tác vụ nền (${parts.join(', ')}).`)
    } else {
      lines.push('', 'Trạng thái hiện tại: không còn tác vụ nền đang chạy (runningJobs = 0).')
    }

    const summaryTitle = events.length === 1
      ? (events[0].role === 'validator'
        ? `Validator @${events[0].name} settled`
        : (events[0].role === 'planning_critic'
          ? `Plan Critic @${events[0].name} (${events[0].verdict ?? 'settled'})`
          : (events[0].role === 'research'
            ? `Planning Research (${events[0].okCount ?? 0}/${events[0].total ?? 0}) settled`
            : `Worker @${events[0].name} settled`)))
      : `${events.length} Mission jobs settled`

    try {
      const msg = requireMissionMessage(lines.join('\n'), summaryTitle)
      agent.followup(msg)
      if (typeof msg?.id === 'string' && msg.id) {
        if (!(plan.queuedWakeIds instanceof Set)) plan.queuedWakeIds = new Set()
        if (!(plan.queuedWakeEvents instanceof Map)) plan.queuedWakeEvents = new Map()
        plan.queuedWakeIds.add(msg.id)
        plan.queuedWakeEvents.set(msg.id, events)
      }
      const sid = agent?.session?.id ?? null
      if (sid) {
        const firstEv = events[0]
        const wakeFrom = events.length === 1
          ? (firstEv?.role === 'validator'
            ? (firstEv?.validatorKind === 'scrutiny' || firstEv?.validatorKind === 'user_testing'
              ? firstEv.validatorKind
              : 'validator')
            : (firstEv?.role === 'planning_critic' || firstEv?.role === 'planning_advisor'
              ? 'advisor'
              : (firstEv?.role === 'research' ? 'research' : 'worker')))
          : 'mission'
        recordMissionEvent(sid, {
          kind: 'wake',
          from: wakeFrom,
          to: 'lead',
          status: 'delivered',
          label: summaryTitle,
          taskId: events.length === 1 ? (firstEv?.taskId ?? undefined) : undefined,
          milestoneId: events.length === 1 ? (firstEv?.milestoneId ?? undefined) : undefined,
        })
      }
    } catch (error) {
      ctx.logger?.warn?.(`Mission: không thể đánh thức Lead qua followup: ${error?.message || String(error)}`)
    }
  }

  function enqueueLeadWake(agent, plan, event, { immediate = false } = {}) {
    if (closedRef.value || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.phase === 'completed') return
    let buf = pendingWakes.get(agent)
    if (!buf) {
      buf = { events: [], timer: null }
      pendingWakes.set(agent, buf)
    }
    buf.events.push(event)
    if (immediate || resolvedWakeBatchMs <= 0) {
      flushLeadWake(agent, plan)
      return
    }
    if (!buf.timer) {
      buf.timer = setTimeout(() => flushLeadWake(agent, plan), resolvedWakeBatchMs)
      buf.timer.unref?.()
    }
  }

  function dispose() {
    closedRef.value = true
    try { callbacks.cancelAdvisoryCritics?.() } catch { /* best-effort */ }
    try { callbacks.onToolsChangeUnsubscribe?.()?.() } catch { /* ignore late disposal */ }
    stopStallWatchdog()
    try { callbacks.disposeCtrl?.abort() } catch { /* ignore */ }
    for (const sid of [...activeInStepRetriesBySession.keys()]) abortInStepRetries(sid)
    activeInStepRetriesBySession.clear()
    // Bounded child cleanup BEFORE lifting isolation/guard (F-06): running
    // tracked children must be stopped (bounded grace) while their
    // restriction/guard is still in force, never orphaned unrestricted.
    // HMR overlap fiber cleanup rides the same path via `forget()` below.
    const graceMs = (() => {
      try { return safeConfigSnapshot().disposeGraceMs } catch { return 15_000 }
    })()
    const cleanupJobs = []
    for (const plan of plans.values()) {
      for (const job of [...(plan.jobs ?? [])]) {
        cleanupJobs.push(stopJob(job, 'dispose', graceMs).catch(() => ({ outcome: 'stopping-unconfirmed' })))
      }
    }
    // Tracked children without a live plan job (planning research/critic,
    // resumed children): cancel + interrupt their live agents directly so
    // nothing is orphaned unrestricted after isolation lifts. Their owning
    // curator flows dispose activations in `finally` under the same abort.
    const liveJobRunIds = new Set()
    for (const plan of plans.values()) {
      for (const job of plan.jobs ?? []) liveJobRunIds.add(job.runId)
    }
    for (const entry of [...missionChildren.values()]) {
      if (liveJobRunIds.has(entry.runId)) continue
      const childAgent = entry.childId ? resolveChildAgent(entry.childId) : null
      if (childAgent) {
        try { childAgent.cancel?.({ kind: 'hook', reason: 'mission-dispose' }) } catch { /* best-effort */ }
      }
      if (entry.childId) {
        try { ctx.get('subagents')?.interrupt?.(entry.childId, { kind: 'user' }) } catch { /* best-effort */ }
      }
    }
    for (const runId of [...activationBudgetTokensByRunId.keys()]) {
      releaseActivationBudgetTokenNow(runId)
    }
    const cleanupDone = Promise.race([
      Promise.allSettled(cleanupJobs),
      new Promise(resolve => {
        const timer = setTimeout(resolve, Math.min(120_000, Math.max(5_000, graceMs)))
        timer.unref?.()
      }),
    ])
    // P2-C5: bounded child stops must SETTLE before isolation/guard lift —
    // a slow-disposing child finishing its step with cleared containment
    // maps ran unrestricted. Await the bounded race, then lift.
    const liftIsolationAndClear = () => {
      for (const agent of [...leadIsolationDisposers.keys()]) disposeLeadIsolation(agent)
      leadIsolationSignatures.clear()
      const allRuntimeChildIds = new Set([...childIsolationDisposers.keys(), ...pendingChildIsolations.keys()])
      for (const childId of allRuntimeChildIds) disposeChildRuntime(childId)
      pendingChildIsolations.clear()
      childWrapUpNotices.clear()
      liveChildAgentsById.clear()
      pendingChildEscalations.clear()
      missionChildren.clear()
      for (const token of activationBudgetTokensByRunId.values()) activationBudget.release(token)
      activationBudgetTokensByRunId.clear()
      for (const token of stoppingBudgetReleases.keys()) activationBudget.release(token)
      stoppingBudgetReleases.clear()
      missionSessionSpillIds.clear()
      recentChildErrorsByChildId.clear()
      recentEventsBySession.clear()
      for (const agent of [...pendingWakes.keys()]) clearPendingWake(agent)
      for (const agent of [...plans.keys()]) void forget(agent, { deletePersisted: false })
    }
    return cleanupDone
      .then(() => { liftIsolationAndClear() })
      .then(() => Promise.all([...draining]))
      .then(() => store.flush())
      .then(() => Promise.all([...historyWrites]))
      .then(() => undefined)
  }

  function findAgentForPlan(targetPlan) {
    if (!targetPlan) return null
    for (const [candidateAgent, candidatePlan] of plans.entries()) {
      if (candidatePlan === targetPlan) return candidateAgent
    }
    return null
  }

  const getSessionGeneration = sessionId => sessionGenerations.get(sessionId) ?? 0
  const bumpSessionGeneration = sessionId => {
    const next = getSessionGeneration(sessionId) + 1
    sessionGenerations.set(sessionId, next)
    return next
  }

  function markGuardInstalled() { guardInstalled = true }
  function isGuardInstalled() { return guardInstalled }
  function _setClosed(v) { closedRef.value = Boolean(v) }

  return {
    store,
    workspaceConfigStore,
    plans,
    sessionGenerations,
    sessionLocks,
    planningInFlight,
    activationBudget,
    activationBudgetTokensByRunId,
    clearedSessions,
    missingSessions,
    unsupportedVersionSessions,
    leases,
    draining,
    missionChildren,
    missionSessionSpillIds,
    recentChildErrorsByChildId,
    activeInStepRetriesBySession,
    recentGuardDenialsBySession,
    recentEventsBySession,
    denialStreaksByKey,
    denialStreaksByRef,
    pendingWakes,
    latestViews,
    leadIsolationDisposers,
    rehydratingIsolation,
    pendingChildIsolations,
    childIsolationDisposers,
    childWrapUpNotices,
    liveChildAgentsById,
    pendingChildEscalations,
    stoppingBudgetReleases,
    artifactsBySession,
    historyWrites,
    artifactsFor,
    syncMissionArtifacts,
    removeSessionArtifacts,
    disposeLeadIsolation,
    applyLeadIsolation,
    registerPendingChildIsolation,
    clearPendingChildIsolation,
    disposeChildRuntime,
    clearChildSettlementState,
    disposeChildIsolation,
    setChildWrapUpNotice,
    clearChildWrapUpNotice,
    settleChildTerminal,
    recoverResumedChildProfile,
    withPlanLock,
    ensureRuntimeFields,
    viewFor,
    publishProjection,
    isCurrentPlan,
    recordRecentJob,
    resolveRootCwdForSession,
    buildReadonlyDepRoots,
    trackMissionChild,
    untrackMissionChild,
    trackReadonlyChild,
    untrackReadonlyChild,
    findMissionChild,
    isMissionReadonlyChild,
    isMissionWorkerChild,
    hasChildEscalation,
    consumeChildEscalation,
    recordChildEscalation,
    isCapabilityCuratorChild,
    findPlanForTrackedChild,
    releaseActivationBudgetToken,
    releaseActivationBudgetTokenNow,
    findLiveJobByChildId,
    getTrackedChildError,
    recordMissionEvent,
    clearRecentEvents,
    recordMissionSpillId,
    abortInStepRetries,
    getPlan,
    persist,
    findAgentForPlan,
    clearPendingWake,
    purgeQueuedMissionWakes,
    flushLeadWake,
    enqueueLeadWake,
    dispose,
    isClosed,
    _setClosed,
    markGuardInstalled,
    isGuardInstalled,
    getSessionGeneration,
    bumpSessionGeneration,
  }
}
