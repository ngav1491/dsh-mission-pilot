// Mission Pilot — Cordis plugin entry.
//
// The implementation is decomposed into focused modules:
//   controller.js    — core state, persistence, job lifecycle, integration/seal
//   plan-review.js   — plan approval card, prompts, bounded human review
//   projection.js    — WebUI wire view + Goal/Agent-Teams synchronisation
//   commands.js      — `/mission` command parser & handlers
//   worker-runner.js — prioritized Worker dispatch + result settlement
//   validation.js    — dual Scrutiny/User Testing validation chain
//   history.js       — durable, bounded missions-index.json
//   plus models/state/worktree/integration/guard/contract/artifacts/pool/dispatch/tools/util
import { MISSION_RECORD_TYPE, MISSION_PROJECTION_KEY } from './projection.js'
import { createController } from './controller.js'
import { registerMissionTools } from './tools.js'
import { isPlainObject } from './util.js'
import { registerCommandSafe } from './host-adapter.js'
import {
  MAX_ARTIFACT_BYTES,
  readArtifact,
  resolveArtifactPath,
} from './artifacts.js'
import { readSessionModelPolicy, readSubagentModelSelectionSetting } from './models.js'

export { Config } from './models.js'
export { VALIDATOR_OUTPUT_SCHEMA } from './validation.js'
export { computePlanHash, sanitizeWriteScopes } from './contract.js'
export { printable } from './util.js'
export { createController } from './controller.js'
export { MISSION_PROJECTION_KEY, MISSION_RECORD_TYPE, MISSION_GOAL_MAX_ROUNDS } from './projection.js'
export { parseValidatorVerdict } from './validation.js'
export { MAX_ARTIFACT_BYTES, resolveArtifactPath, readArtifact } from './artifacts.js'
export {
  HARD_DENYLIST,
  SENSITIVE_GROUPS,
  buildRepoFingerprint,
  discoverCapabilitiesCatalog,
  applyAgentIsolation,
} from './capabilities.js'
export { searchCapabilitiesCatalog, runPlanningResearch } from './curator.js'
export {
  ADVISOR_TIMEOUT_MS,
  PLAN_ADVISOR_TIMEOUT_MS,
  ADVISORY_VERDICTS,
  ADVISORY_STANCES,
  ADVISORY_CONFIDENCES,
  ADVISORY_RISK_CATEGORIES,
  ADVISORY_RISK_SEVERITIES,
  ADVISORY_RECOMMENDATION_CATEGORIES,
  ADVISORY_RECOMMENDATION_PRIORITIES,
  ADVISORY_RESOURCE_KINDS,
  ADVISORY_ALLOWLIST,
  ADVISOR_ALLOWLIST,
  ADVISORY_LENS_IDS,
  ADVISORY_LENSES,
  ADVISORY_OUTPUT_SCHEMA,
  normalizeAdvisoryLens,
  awaitAdvisorWithBudget,
  inspectPlanSizingSignals,
  selectAdvisorLenses,
  buildPlanAdvisorPrompt,
  parsePlanAdvisorOutput,
  runPlanAdvisor,
} from './plan-advisor.js'
export { PLAN_CRITIC_OUTPUT_SCHEMA, PLAN_CRITIC_TIMEOUT_MS, buildPlanCriticPrompt, parsePlanCriticOutput, runPlanCritic } from './plan-critic.js'
export { syncRepoMirror, ensureGitInfoExclude, pruneRepoMirrorDirs } from './repo-mirror.js'
export {
  stripWinExtendedPrefix,
  normalizePathCrossPlatform,
  samePathCrossPlatform,
  isPathInsideCrossPlatform,
  resolveGitBinary,
  gitPlatformArgs,
  execFilePlatformOptions,
  atomicWriteSyncSafe,
  runEnvironmentDoctor,
  executeFsInspect,
} from './platform.js'
export {
  ALLOWED_WORKSPACE_OVERRIDE_KEYS,
  WORKSPACE_PROFILES_FILE,
  createWorkspaceConfigStore,
  mergeWorkspaceConfig,
  validateWorkspaceOverrides,
  workspaceProfileKey,
} from './workspace-config.js'
export { bootstrapGitBaseline } from './worktree.js'

export const name = 'mission-pilot'
export const inject = ['commands']

// Read-only, allowlisted artifact, live-activity, route-policy & workspace-config routes for the WebUI.
// No caller-supplied host path is ever accepted (P0-4).
export const ARTIFACT_ROUTE = '/api/mission-pilot/artifact'
export const LIVE_ACTIVITY_ROUTE = '/api/mission-pilot/live-activity'
export const ROUTE_POLICY_ROUTE = '/api/mission-pilot/route-policy'
export const WORKSPACE_CONFIG_ROUTE = '/api/mission-pilot/workspace-config'

/**
 * Tolerant projection view parser (F-16, ADR-0009).
 *
 * The durable projection fold must NEVER throw on drifted fields: a single
 * bad field (version skew after downgrade, a bug emitting `null` where an
 * integer is expected, a future additive field with a new type) previously
 * poisoned the session's projection cell permanently — every subsequent
 * fold threw and the WebUI board/dock froze on stale state.
 *
 * Policy (copy-on-write, identity-preserving):
 *  - FUNDAMENTALS stay strict: non-object / missing-or-empty `id` /
 *    missing-or-non-string `phase` still throw (a view without identity
 *    or phase is not a Mission view at all).
 *  - Everything else is COERCED or DROPPED only when actually drifted:
 *    wrong-typed booleans → `false`, wrong-typed integers → `0`,
 *    wrong-typed arrays → `[]`, wrong-typed nested objects → dropped.
 *  - A well-formed view is returned BY REFERENCE (`parse(view) === view`),
 *    preserving the host fold's identity semantics and every additive
 *    field verbatim (`validationBudget.activeKey`, `used`, ...). The
 *    input record is never mutated; copies are made lazily per section.
 */
function parseMissionProjectionView(value) {
  if (value === null) return null
  if (!isPlainObject(value)) throw new Error('mission projection must be null or an object')
  if (typeof value.id !== 'string' || !value.id) throw new Error('mission projection id must be a non-empty string')
  if (typeof value.phase !== 'string' || !value.phase) throw new Error('mission projection phase must be a string')

  let view = value
  const ensureCopy = () => {
    if (view === value) view = { ...value }
    return view
  }
  const coerceBool = (key, fallback = false) => {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') ensureCopy()[key] = fallback
  }
  const coerceInt = (key, fallback = 0) => {
    if (value[key] !== undefined && !Number.isInteger(value[key])) ensureCopy()[key] = fallback
    else if (value[key] === undefined) { /* absent stays absent (identity) */ }
  }
  const coerceArray = key => {
    if (value[key] !== undefined && !Array.isArray(value[key])) ensureCopy()[key] = []
  }
  const dropWrongObject = key => {
    const v = value[key]
    if (v !== undefined && v !== null && !isPlainObject(v)) delete ensureCopy()[key]
  }

  coerceBool('paused')
  coerceBool('approved')
  for (const key of ['maxWorkers', 'runningWorkers', 'runningValidators', 'runningResearch', 'runningCritics', 'stoppingUnconfirmed', 'roundsUsed', 'attemptsRun', 'maxValidationRounds', 'keptWorktreesCount']) {
    coerceInt(key)
  }
  if (value.updatedAt !== undefined && (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt))) {
    ensureCopy().updatedAt = 0
  }
  if (value.blockedTasksCount !== undefined
    && (!Number.isInteger(value.blockedTasksCount) || value.blockedTasksCount < 0)) {
    ensureCopy().blockedTasksCount = 0
  }
  if (value.deepPlanning !== undefined && typeof value.deepPlanning !== 'boolean') {
    delete ensureCopy().deepPlanning
  }

  // tasks[] — copy-on-write per task/entry.
  if (value.tasks !== undefined && !Array.isArray(value.tasks)) {
    ensureCopy().tasks = []
  } else if (Array.isArray(value.tasks)) {
    const tasks = value.tasks.map(t => {
      if (!isPlainObject(t)) return t
      let task = t
      const taskCopy = () => {
        if (task === t) task = { ...t }
        return task
      }
      if (t.blockInfo !== undefined && t.blockInfo !== null) {
        if (!isPlainObject(t.blockInfo)) {
          taskCopy().blockInfo = null
        } else {
          let biCopy = null
          for (const k of ['requestedWriteScopes', 'requestedToolGroups', 'requestedSkills']) {
            if (t.blockInfo[k] !== undefined && !Array.isArray(t.blockInfo[k])) {
              if (!biCopy) biCopy = { ...t.blockInfo }
              delete biCopy[k]
            }
          }
          if (biCopy) taskCopy().blockInfo = biCopy
        }
      }
      if (t.scopeExpansions !== undefined && !Array.isArray(t.scopeExpansions)) {
        delete taskCopy().scopeExpansions
      }
      if (Array.isArray(t.runHistory)) {
        let rhDirty = false
        const cleaned = t.runHistory.map(rh => {
          if (!rh || typeof rh !== 'object') return rh
          if (rh.reusedWorktree !== undefined && typeof rh.reusedWorktree !== 'boolean') {
            rhDirty = true
            const { reusedWorktree, ...rest } = rh
            return rest
          }
          return rh
        })
        if (rhDirty) taskCopy().runHistory = cleaned
      }
      return task
    })
    if (tasks.some((t, i) => t !== value.tasks[i])) {
      ensureCopy().tasks = tasks
    }
  }

  // validationBudget — preserve unknown additive keys (activeKey, used, …).
  if (value.validationBudget !== undefined) {
    const budget = value.validationBudget
    if (budget === null || typeof budget !== 'object' || Array.isArray(budget)) {
      delete ensureCopy().validationBudget
    } else {
      let clean = null
      const cleanCopy = () => { if (!clean) clean = { ...budget }; return clean }
      if (budget.scope !== 'milestone' && budget.scope !== 'mission') cleanCopy().scope = 'milestone'
      if (budget.maxRounds !== undefined && !Number.isInteger(budget.maxRounds)) cleanCopy().maxRounds = 0
      for (const key of ['activeUsed', 'activeRounds', 'activeAttempts', 'activeMax']) {
        if (budget[key] !== undefined && !Number.isInteger(budget[key])) cleanCopy()[key] = 0
      }
      for (const key of ['activeExhausted', 'activeCumulative']) {
        if (budget[key] !== undefined && typeof budget[key] !== 'boolean') cleanCopy()[key] = false
      }
      if (budget.activeKinds !== undefined) {
        if (!isPlainObject(budget.activeKinds)) {
          delete cleanCopy().activeKinds
        } else {
          const cleanKinds = {}
          let kindsDirty = false
          for (const k of ['scrutiny', 'user_testing']) {
            const entry = budget.activeKinds[k]
            if (entry === undefined) continue
            if (!isPlainObject(entry)) {
              kindsDirty = true
              continue
            }
            cleanKinds[k] = {
              attempts: Number.isInteger(entry.attempts) && entry.attempts >= 0 ? entry.attempts : 0,
              rounds: Number.isInteger(entry.rounds) && entry.rounds >= 0 ? entry.rounds : 0,
              max: Number.isInteger(entry.max) && entry.max >= 1 ? entry.max : 3,
              remaining: Number.isInteger(entry.remaining) && entry.remaining >= 0 ? entry.remaining : 0,
              exhausted: typeof entry.exhausted === 'boolean' ? entry.exhausted : false,
            }
            if (cleanKinds[k].attempts !== entry.attempts
              || cleanKinds[k].rounds !== entry.rounds
              || cleanKinds[k].max !== entry.max
              || cleanKinds[k].remaining !== entry.remaining
              || cleanKinds[k].exhausted !== entry.exhausted) {
              kindsDirty = true
            }
          }
          if (kindsDirty) cleanCopy().activeKinds = cleanKinds
        }
      }
      if (clean) ensureCopy().validationBudget = clean
    }
  }

  if (value.lastValidation !== undefined && value.lastValidation !== null) {
    const last = value.lastValidation
    if (typeof last !== 'object' || Array.isArray(last)) {
      ensureCopy().lastValidation = null
    } else {
      let clean = null
      const cleanCopy = () => { if (!clean) clean = { ...last }; return clean }
      for (const key of ['blockers', 'notes', 'assertionResults', 'adversarialChecks', 'findings', 'scopeDriftReasons']) {
        if (last[key] !== undefined && !Array.isArray(last[key])) delete cleanCopy()[key]
      }
      if (last.hostGate !== undefined && last.hostGate !== null && !isPlainObject(last.hostGate)) {
        delete cleanCopy().hostGate
      }
      if (last.blockerLedger !== undefined && last.blockerLedger !== null && !Array.isArray(last.blockerLedger) && !isPlainObject(last.blockerLedger)) {
        delete cleanCopy().blockerLedger
      }
      if (last.scopeDriftWarning !== undefined
        && typeof last.scopeDriftWarning !== 'boolean'
        && typeof last.scopeDriftWarning !== 'string'
        && !Array.isArray(last.scopeDriftWarning)) {
        delete cleanCopy().scopeDriftWarning
      }
      if (last.sameModelAsWorker !== undefined && typeof last.sameModelAsWorker !== 'boolean') {
        delete cleanCopy().sameModelAsWorker
      }
      if (clean) ensureCopy().lastValidation = clean
    }
  }

  if (value.validationContract !== undefined) {
    if (!Array.isArray(value.validationContract)) {
      ensureCopy().validationContract = []
    } else {
      let vcDirty = false
      const cleaned = value.validationContract.map(item => {
        if (!isPlainObject(item)) return item
        if (item.synthesized !== undefined && typeof item.synthesized !== 'boolean') {
          vcDirty = true
          const { synthesized, ...rest } = item
          return rest
        }
        return item
      })
      if (vcDirty) ensureCopy().validationContract = cleaned
    }
  }

  if (value.blockerLedger !== undefined && value.blockerLedger !== null && !Array.isArray(value.blockerLedger) && !isPlainObject(value.blockerLedger)) {
    delete ensureCopy().blockerLedger
  }
  for (const arrayKey of ['activeJobs', 'recentJobs', 'planVersions', 'designOptions', 'risks', 'capabilityGrants']) {
    coerceArray(arrayKey)
  }
  for (const objectKey of ['capabilities', 'repoMirror', 'blockedReason', 'approvedRoutingSnapshot']) {
    dropWrongObject(objectKey)
  }

  if (value.planningStats !== undefined && value.planningStats !== null) {
    if (!isPlainObject(value.planningStats)) {
      delete ensureCopy().planningStats
    } else {
      const ps = value.planningStats
      let cleanPs = null
      const psCopy = () => { if (!cleanPs) cleanPs = { ...ps }; return cleanPs }
      for (const key of ['researchRuns', 'catalogSearches', 'qualityRetries', 'clarificationsAsked', 'criticRuns', 'criticLoopsUsed', 'advisoryRuns', 'advisoryLoopsUsed']) {
        if (ps[key] !== undefined && !Number.isInteger(ps[key])) delete psCopy()[key]
      }
      for (const key of ['interviewDismissed', 'interviewNudged', 'pendingAskInFlight']) {
        if (ps[key] !== undefined && typeof ps[key] !== 'boolean') delete psCopy()[key]
      }
      if (ps.lastClarifications !== undefined && ps.lastClarifications !== null && !isPlainObject(ps.lastClarifications)) {
        delete psCopy().lastClarifications
      }
      for (const advKey of ['lastCritic', 'lastAdvisory']) {
        if (ps[advKey] !== undefined && ps[advKey] !== null) {
          if (!isPlainObject(ps[advKey])) {
            delete psCopy()[advKey]
          } else {
            let cleanCritic = null
            for (const key of ['verifiedPaths', 'criticalFindings', 'warnings', 'openQuestions', 'lensesApplied', 'strengths', 'gaps', 'gapsToAdd', 'risks', 'recommendations', 'challengeQuestions', 'recommendedResources']) {
              if (ps[advKey][key] !== undefined && !Array.isArray(ps[advKey][key])) {
                if (!cleanCritic) cleanCritic = { ...ps[advKey] }
                delete cleanCritic[key]
              }
            }
            if (cleanCritic) psCopy()[advKey] = cleanCritic
          }
        }
      }
      if (cleanPs) ensureCopy().planningStats = cleanPs
    }
  }

  // Planning state machine (ADR-0010 / ADR-0013 / ADR-0014): coerce/drop drifted additive fields.
  if (value.planningState !== undefined && value.planningState !== null
    && !['drafting', 'researching', 'validating', 'advising', 'critiquing', 'card_open', 'resumable', 'stalled'].includes(value.planningState)) {
    ensureCopy().planningState = null
  }
  if (value.planningBlockedReason !== undefined && value.planningBlockedReason !== null
    && typeof value.planningBlockedReason !== 'string') {
    ensureCopy().planningBlockedReason = null
  }
  if (value.inFlightCritic !== undefined && typeof value.inFlightCritic !== 'boolean') {
    ensureCopy().inFlightCritic = false
  }
  if (value.inFlightAdvisor !== undefined && typeof value.inFlightAdvisor !== 'boolean') {
    ensureCopy().inFlightAdvisor = false
  }
  for (const ok2 of ['planningDiagnostics', 'pendingReview']) {
    if (value[ok2] !== undefined && value[ok2] !== null && !isPlainObject(value[ok2])) {
      delete ensureCopy()[ok2]
    }
  }
  if (value.planningStats !== undefined && value.planningStats !== null && isPlainObject(value.planningStats)) {
    // P2-C2: start from the PASS-1 cleaned copy (if any) so fields already
    // coerced/dropped there are never resurrected from the raw input.
    const ps = (view !== value && isPlainObject(view.planningStats)) ? view.planningStats : value.planningStats
    let cleanPs2 = null
    for (const key of ['planningBudgetMs', 'researchElapsedMs', 'criticElapsedMs', 'advisoryElapsedMs', 'planningStartedAtMs']) {
      if (ps[key] !== undefined && !(key === 'planningStartedAtMs' && ps[key] === null) && !(Number.isInteger(ps[key]) && ps[key] >= 0)) {
        if (!cleanPs2) cleanPs2 = { ...ps }
        delete cleanPs2[key]
      }
    }
    if (cleanPs2) ensureCopy().planningStats = cleanPs2
  }

  if (value.clarifications !== undefined && value.clarifications !== null) {
    if (!isPlainObject(value.clarifications)) {
      delete ensureCopy().clarifications
    } else {
      let clean = null
      for (const key of ['decisions', 'assumptions']) {
        if (value.clarifications[key] !== undefined && !Array.isArray(value.clarifications[key])) {
          if (!clean) clean = { ...value.clarifications }
          delete clean[key]
        }
      }
      if (clean) ensureCopy().clarifications = clean
    }
  }
  return view
}

const missionProjectionSchema = Object.freeze({ parse: parseMissionProjectionView })

/**
 * Server-side DSH Session Projection definition for Mission state (`OPT-07`).
 * Folds `plugin:mission-pilot/state` ignorable whole-value plugin records.
 */
export const missionProjectionDefinition = Object.freeze({
  key: MISSION_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: missionProjectionSchema,
  init: () => null,
  apply(state, event) {
    if (!event || event.type !== MISSION_RECORD_TYPE) return state
    return event.data === undefined ? null : event.data
  },
  wire: Object.freeze({
    viewSchema: missionProjectionSchema,
    view: state => state,
    summary: true,
  }),
})

function safeService(scopeCtx, fallbackCtx, name) {
  for (const candidate of [scopeCtx, fallbackCtx]) {
    if (!candidate || typeof candidate !== 'object') continue
    if (typeof candidate.get === 'function') {
      try {
        const value = candidate.get(name)
        if (value !== undefined) return value
      } catch { /* ignore uninjected Cordis lookup */ }
    } else if (candidate[name] !== undefined) {
      return candidate[name]
    }
  }
  return undefined
}

export function apply(ctx, config) {
  const control = createController(ctx, config)
  // HMR overlap hardening (F-06, ADR-0009): a duplicate `/mission`
  // registration from the still-mounted old fiber must not abort the new
  // fiber's activation. Delegated to `host-adapter.js` `registerCommandSafe`.
  ctx.effect(() => registerCommandSafe(ctx, {
    name: 'mission',
    description: 'Khởi chạy và điều phối Mission tự động trên WebUI (Lead · Worker · Validator)',
    input: { hint: '[--deep <mục tiêu> | <mục tiêu> | plan | doctor | models | advise [lens|cancel] | critic [cancel] | board | pause | resume | history | rescue | clear | cancel | worktrees | gc]', attachments: true },
    handler: control.handler,
  }, { logger: ctx.logger }), 'mission command')

  ctx.on('goal/changed', payload => {
    control.onGoalChanged(payload)
  })

  ctx.on('subagent/end', info => {
    control.onSubagentEnd(info)
  })

  ctx.on('agent/created', async payload => {
    try {
      await control.onAgentCreated?.(payload)
    } catch (error) {
      try { ctx.logger?.warn?.(`Mission: lỗi xử lý agent/created: ${error?.message || String(error)}`) } catch { /* ignore */ }
    }
  })

  // Stalled-turn detection (ADR-0010): Lead turn ends in planning without
  // propose -> durable `stalled` (visible) instead of silent planning.
  ctx.on('agent/status', payload => {
    try {
      const agent = payload?.agent ?? (typeof payload === 'object' && payload !== null ? payload : null)
      const status = typeof payload === 'string' ? payload : payload?.status ?? payload?.state
      if (!agent || (status !== 'idle' && status !== 'completed' && status !== 'stopped')) return
      control.noteLeadTurnEnded?.(agent)
    } catch { /* never break host loop */ }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    void control.onAgentDisposed(agent).catch(() => {
      ctx.logger.warn('Mission: lỗi khi dừng activation lúc đóng phiên.')
    })
  })

  // Register WebUI orchestration tools, tool guards, and prompt guidance once tools + systemPrompt compose.
  ctx.inject(['tools', 'systemPrompt'], toolCtx => {
    toolCtx.effect(() => registerMissionTools(toolCtx, control), 'mission orchestration tools')
  })

  // Optional server-side session projection (`mission`) for live WebUI state sync (OPT-07).
  ctx.inject(['sessionProjections'], projCtx => {
    if (typeof projCtx.sessionProjections?.register !== 'function') return
    const registration = projCtx.sessionProjections.register(missionProjectionDefinition)
    if (typeof registration?.catch === 'function') {
      void registration.catch(error => {
        ctx.logger?.warn?.(`Mission: không thể đăng ký session projection "${MISSION_PROJECTION_KEY}": ${error?.message || String(error)}`)
      })
    }
    if (typeof registration === 'function') {
      projCtx.effect(() => () => {
        try { registration() } catch { /* ignore late disposal */ }
      }, 'mission session projection')
    }
  })

  // This plugin ships its own custom configuration UI row in client.js.
  ctx.inject(['settings'], settingsCtx => {
    settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber), 'mission settings presentation')
  })

  // Read-only artifact route for the WebUI deep-link inspector. It never takes
  // a host path from the browser and never writes into the chat transcript.
  ctx.inject(['connection', 'sessions'], connectionCtx => {
    if (typeof connectionCtx.connection?.fetch?.register !== 'function') return
    // Session gate (F-17, ADR-0009): the verified snapshot path is
    // `sessions.list.getSnapshot().byId` (the host's session-list service,
    // covering entered AND persisted sessions). `sessions.get(id)` /
    // `sessions.list()` on SessionStore only enumerate ENTERED sessions —
    // idle/persisted sessions (the common workspace-config case for a
    // freshly opened tab, resolved via `sessionPersistence.stat`) would
    // false-403, so neither may activate the gate alone. Policy: gate on
    // the snapshot byId set when available; otherwise skip (`null`) with
    // the remaining validations (presence + server-side workspace
    // derivation + verified workspaceId) still applying. This preserves
    // the pre-F-17 fail-open-on-unknown-shape behavior for partial hosts.
    const knownSessions = () => {
      const sessions = connectionCtx.sessions
      if (!sessions || typeof sessions !== 'object') return null
      if (typeof sessions.list?.getSnapshot === 'function') {
        try {
          const byId = sessions.list.getSnapshot()?.byId
          if (byId && typeof byId === 'object') {
            return { __missionKnownIds: new Set(Object.keys(byId)) }
          }
        } catch { /* undeterminable — skip gate */ }
      }
      return null
    }
    const isKnownSession = (known, sessionId) => {
      if (!known || typeof sessionId !== 'string' || !sessionId) return false
      if (known.__missionKnownIds instanceof Set) return known.__missionKnownIds.has(sessionId)
      return Object.hasOwn(known, sessionId)
    }
    connectionCtx.effect(() => connectionCtx.connection.fetch.register({
      path: ARTIFACT_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({
            ok: false,
            error: { code: 'mission-artifact/bad-request', message: 'body must be JSON' },
          }, { status: 400, headers: { 'cache-control': 'no-store' } })
        }
        const known = knownSessions()
        if (known && typeof body?.sessionId === 'string' && !isKnownSession(known, body.sessionId)) {
          return Response.json({
            ok: false,
            error: { code: 'mission-artifact/session', message: 'artifact session is not active' },
          }, { status: 403, headers: { 'cache-control': 'no-store' } })
        }
        return Response.json(readArtifact(control.stateDir, body), {
          headers: { 'cache-control': 'no-store' },
        })
      },
    }), 'mission-pilot: artifact route')

    // Tier-2 in-memory live worker/validator tool activity route (never writes
    // to session.v4.jsonl).
    connectionCtx.effect(() => connectionCtx.connection.fetch.register({
      path: LIVE_ACTIVITY_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({
            ok: false,
            error: { code: 'mission-live-activity/bad-request', message: 'body must be JSON' },
          }, { status: 400, headers: { 'cache-control': 'no-store' } })
        }
        const sessionId = typeof body?.sessionId === 'string' && body.sessionId ? body.sessionId : null
        if (!sessionId) {
          return Response.json({
            ok: false,
            error: { code: 'mission-live-activity/bad-request', message: 'sessionId is required' },
          }, { status: 400, headers: { 'cache-control': 'no-store' } })
        }
        const known = knownSessions()
        if (known && !isKnownSession(known, sessionId)) {
          return Response.json({
            ok: false,
            error: { code: 'mission-live-activity/session', message: 'live-activity session is not active' },
          }, { status: 403, headers: { 'cache-control': 'no-store' } })
        }
        return Response.json(control.getLiveActivity(sessionId), {
          headers: { 'cache-control': 'no-store' },
        })
      },
    }), 'mission-pilot: live activity route')

    // Per-project Workspace Model Config + Environment Doctor route.
    // Workspace root is strictly derived server-side from `sessionId` (never from client body).
    connectionCtx.effect(() => connectionCtx.connection.fetch.register({
      path: WORKSPACE_CONFIG_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({
            ok: false,
            error: { code: 'mission-workspace-config/bad-request', message: 'body must be JSON' },
          }, { status: 400, headers: { 'cache-control': 'no-store' } })
        }
        const sessionId = typeof body?.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null
        const workspaceId = typeof body?.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : null
        if (!sessionId && !workspaceId) {
          return Response.json({
            ok: false,
            error: { code: 'mission-workspace-config/bad-request', message: 'sessionId is required' },
          }, { status: 400, headers: { 'cache-control': 'no-store' } })
        }
        const known = knownSessions()
        const wsReg = safeService(connectionCtx, ctx, 'workspaceRegistry')
        let hasValidWorkspaceId = false
        if (workspaceId && wsReg) {
          try {
            if (typeof wsReg.get === 'function' && wsReg.get(workspaceId)) {
              hasValidWorkspaceId = true
            }
          } catch { /* fail closed before WorkspaceRegistry startup completes */ }
          if (!hasValidWorkspaceId) {
            try {
              if (typeof wsReg.list === 'function' && wsReg.list()?.some?.(w => w?.id === workspaceId)) {
                hasValidWorkspaceId = true
              }
            } catch { /* fail closed before WorkspaceRegistry startup completes */ }
          }
        }
        if (known && (!sessionId || !isKnownSession(known, sessionId)) && !hasValidWorkspaceId) {
          return Response.json({
            ok: false,
            error: { code: 'mission-workspace-config/session', message: 'workspace-config session is not active' },
          }, { status: 403, headers: { 'cache-control': 'no-store' } })
        }
        try {
          const result = await control.handleWorkspaceConfig(body, connectionCtx)
          return Response.json(result.body, {
            status: result.status,
            headers: { 'cache-control': 'no-store' },
          })
        } catch (error) {
          ctx.logger?.warn?.(`Mission workspace-config internal error: ${error?.message || String(error)}`)
          return Response.json({
            ok: false,
            error: { code: 'mission-workspace-config/internal', message: error?.message || 'workspace config error' },
          }, { status: 500, headers: { 'cache-control': 'no-store' } })
        }
      },
    }), 'mission-pilot: workspace config route')
  })

  // Read-only route-policy probe for the settings form: tells the WebUI which
  // child routes the Host session allowlist actually permits, so the model
  // dropdowns can explain a "not allowed for this session" rejection instead of
  // letting the user pick unusable models.
  ctx.inject(['connection', 'sessions', 'sessionProjections'], policyCtx => {
    if (typeof policyCtx.connection?.fetch?.register !== 'function') return
    policyCtx.effect(() => policyCtx.connection.fetch.register({
      path: ROUTE_POLICY_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body = {}
        try {
          body = await request.json()
        } catch {
          body = {}
        }
        const sessionId = typeof body?.sessionId === 'string' && body.sessionId ? body.sessionId : null
        let sessionPolicy = null
        let sessionRoute = null
        try {
          const session = sessionId && typeof policyCtx.sessions?.get === 'function'
            ? policyCtx.sessions.get(sessionId)
            : undefined
          if (session) {
            sessionPolicy = readSessionModelPolicy(policyCtx, { session })
            const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
            const route = header?.config ?? null
            if (route?.provider && route?.model) {
              sessionRoute = {
                provider: route.provider,
                model: route.model,
                ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
              }
            }
          }
        } catch { /* policy unavailable */ }
        let setting = null
        try {
          setting = readSubagentModelSelectionSetting(policyCtx)
        } catch { /* setting unavailable */ }
        return Response.json({
          ok: true,
          value: { sessionId, sessionPolicy, sessionRoute, setting },
        }, { headers: { 'cache-control': 'no-store' } })
      },
    }), 'mission-pilot: route policy probe')
  })

  // Registered last: close gates before other registration effects unwind.
  ctx.effect(() => () => control.dispose())
}
