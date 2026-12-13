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

function parseMissionProjectionView(value) {
  if (value === null) return null
  if (!isPlainObject(value)) throw new Error('mission projection must be null or an object')
  if (typeof value.id !== 'string' || !value.id) throw new Error('mission projection id must be a non-empty string')
  if (typeof value.phase !== 'string') throw new Error('mission projection phase must be a string')
  if (typeof value.paused !== 'boolean') throw new Error('mission projection paused must be a boolean')
  if (typeof value.approved !== 'boolean') throw new Error('mission projection approved must be a boolean')
  if (!Number.isInteger(value.maxWorkers)) throw new Error('mission projection maxWorkers must be an integer')
  if (!Number.isInteger(value.runningWorkers)) throw new Error('mission projection runningWorkers must be an integer')
  if (!Number.isInteger(value.runningValidators)) throw new Error('mission projection runningValidators must be an integer')
  if (!Number.isInteger(value.stoppingUnconfirmed)) throw new Error('mission projection stoppingUnconfirmed must be an integer')
  if (!Number.isInteger(value.roundsUsed)) throw new Error('mission projection roundsUsed must be an integer')
  if (!Number.isInteger(value.attemptsRun)) throw new Error('mission projection attemptsRun must be an integer')
  if (!Number.isInteger(value.maxValidationRounds)) throw new Error('mission projection maxValidationRounds must be an integer')
  if (!Array.isArray(value.tasks)) throw new Error('mission projection tasks must be an array')
  for (let i = 0; i < value.tasks.length; i++) {
    const t = value.tasks[i]
    if (!isPlainObject(t)) continue
    if (t.blockInfo !== undefined && t.blockInfo !== null) {
      if (!isPlainObject(t.blockInfo)) {
        throw new Error(`mission projection tasks[${i}].blockInfo must be an object or null`)
      }
      for (const k of ['requestedWriteScopes', 'requestedToolGroups', 'requestedSkills']) {
        if (t.blockInfo[k] !== undefined && !Array.isArray(t.blockInfo[k])) {
          throw new Error(`mission projection tasks[${i}].blockInfo.${k} must be an array`)
        }
      }
    }
    if (t.scopeExpansions !== undefined && !Array.isArray(t.scopeExpansions)) {
      throw new Error(`mission projection tasks[${i}].scopeExpansions must be an array`)
    }
    if (Array.isArray(t.runHistory)) {
      for (let j = 0; j < t.runHistory.length; j++) {
        const rh = t.runHistory[j]
        if (rh && rh.reusedWorktree !== undefined && typeof rh.reusedWorktree !== 'boolean') {
          throw new Error(`mission projection tasks[${i}].runHistory[${j}].reusedWorktree must be a boolean`)
        }
      }
    }
  }
  if (value.blockedTasksCount !== undefined && (!Number.isInteger(value.blockedTasksCount) || value.blockedTasksCount < 0)) {
    throw new Error('mission projection blockedTasksCount must be a non-negative integer')
  }
  if (!Number.isInteger(value.keptWorktreesCount)) throw new Error('mission projection keptWorktreesCount must be an integer')
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) {
    throw new Error('mission projection updatedAt must be a finite number')
  }
  if (value.validationBudget !== undefined) {
    const budget = value.validationBudget
    if (budget === null || typeof budget !== 'object' || Array.isArray(budget)) {
      throw new Error('mission projection validationBudget must be an object')
    }
    if (budget.scope !== 'milestone' && budget.scope !== 'mission') {
      throw new Error('mission projection validationBudget.scope must be "milestone" or "mission"')
    }
    if (!Number.isInteger(budget.maxRounds)) {
      throw new Error('mission projection validationBudget.maxRounds must be an integer')
    }
    for (const key of ['activeUsed', 'activeRounds', 'activeAttempts', 'activeMax']) {
      if (budget[key] !== undefined && !Number.isInteger(budget[key])) {
        throw new Error(`mission projection validationBudget.${key} must be an integer`)
      }
    }
    for (const key of ['activeExhausted', 'activeCumulative']) {
      if (budget[key] !== undefined && typeof budget[key] !== 'boolean') {
        throw new Error(`mission projection validationBudget.${key} must be a boolean`)
      }
    }
  }
  if (value.lastValidation !== undefined && value.lastValidation !== null) {
    const last = value.lastValidation
    if (typeof last !== 'object' || Array.isArray(last)) {
      throw new Error('mission projection lastValidation must be an object or null')
    }
    for (const key of ['blockers', 'notes', 'assertionResults', 'adversarialChecks']) {
      if (last[key] !== undefined && !Array.isArray(last[key])) {
        throw new Error(`mission projection lastValidation.${key} must be an array`)
      }
    }
    if (last.sameModelAsWorker !== undefined && typeof last.sameModelAsWorker !== 'boolean') {
      throw new Error('mission projection lastValidation.sameModelAsWorker must be a boolean')
    }
  }
  if (value.validationContract !== undefined) {
    if (!Array.isArray(value.validationContract)) {
      throw new Error('mission projection validationContract must be an array')
    }
    for (let i = 0; i < value.validationContract.length; i++) {
      const item = value.validationContract[i]
      if (isPlainObject(item) && item.synthesized !== undefined && typeof item.synthesized !== 'boolean') {
        throw new Error(`mission projection validationContract[${i}].synthesized must be a boolean`)
      }
    }
  }
  for (const arrayKey of ['activeJobs', 'recentJobs', 'planVersions', 'designOptions', 'risks', 'capabilityGrants']) {
    if (value[arrayKey] !== undefined && !Array.isArray(value[arrayKey])) {
      throw new Error(`mission projection ${arrayKey} must be an array`)
    }
  }
  if (value.capabilities !== undefined && value.capabilities !== null && !isPlainObject(value.capabilities)) {
    throw new Error('mission projection capabilities must be an object or null')
  }
  if (value.repoMirror !== undefined && value.repoMirror !== null && !isPlainObject(value.repoMirror)) {
    throw new Error('mission projection repoMirror must be an object or null')
  }
  if (value.blockedReason !== undefined && value.blockedReason !== null && !isPlainObject(value.blockedReason)) {
    throw new Error('mission projection blockedReason must be an object or null')
  }
  if (value.approvedRoutingSnapshot !== undefined && value.approvedRoutingSnapshot !== null
    && !isPlainObject(value.approvedRoutingSnapshot)) {
    throw new Error('mission projection approvedRoutingSnapshot must be an object or null')
  }
  if (value.deepPlanning !== undefined && typeof value.deepPlanning !== 'boolean') {
    throw new Error('mission projection deepPlanning must be a boolean')
  }
  if (value.planningStats !== undefined && value.planningStats !== null) {
    if (!isPlainObject(value.planningStats)) {
      throw new Error('mission projection planningStats must be an object or null')
    }
    const ps = value.planningStats
    for (const key of ['researchRuns', 'catalogSearches', 'qualityRetries', 'clarificationsAsked', 'criticRuns', 'criticLoopsUsed']) {
      if (ps[key] !== undefined && !Number.isInteger(ps[key])) {
        throw new Error(`mission projection planningStats.${key} must be an integer`)
      }
    }
    for (const key of ['interviewDismissed', 'interviewNudged', 'pendingAskInFlight']) {
      if (ps[key] !== undefined && typeof ps[key] !== 'boolean') {
        throw new Error(`mission projection planningStats.${key} must be a boolean`)
      }
    }
    if (ps.lastClarifications !== undefined && ps.lastClarifications !== null && !isPlainObject(ps.lastClarifications)) {
      throw new Error('mission projection planningStats.lastClarifications must be an object or null')
    }
    if (ps.lastCritic !== undefined && ps.lastCritic !== null) {
      if (!isPlainObject(ps.lastCritic)) {
        throw new Error('mission projection planningStats.lastCritic must be an object or null')
      }
      for (const key of ['verifiedPaths', 'criticalFindings', 'warnings', 'openQuestions']) {
        if (ps.lastCritic[key] !== undefined && !Array.isArray(ps.lastCritic[key])) {
          throw new Error(`mission projection planningStats.lastCritic.${key} must be an array`)
        }
      }
    }
  }
  if (value.clarifications !== undefined && value.clarifications !== null) {
    if (!isPlainObject(value.clarifications)) {
      throw new Error('mission projection clarifications must be an object or null')
    }
    for (const key of ['decisions', 'assumptions']) {
      if (value.clarifications[key] !== undefined && !Array.isArray(value.clarifications[key])) {
        throw new Error(`mission projection clarifications.${key} must be an array`)
      }
    }
  }
  return value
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
  // HMR overlap hardening (F-06): a duplicate `/mission` registration from
  // the still-mounted old fiber must not abort the new fiber's activation.
  ctx.effect(() => {
    try {
      return ctx.commands.register({
        name: 'mission',
        description: 'Khởi chạy và điều phối Mission tự động trên WebUI (Lead · Worker · Validator)',
        input: { hint: '[--deep <mục tiêu> | <mục tiêu> | plan | doctor | models | board | pause | resume | history | rescue | clear | cancel | worktrees | gc]', attachments: true },
        handler: control.handler,
      })
    } catch (error) {
      const message = String(error?.message ?? error ?? '')
      if (/already|duplicate|exists/i.test(message) || error?.code === 'DUPLICATE_COMMAND' || error?.code === 'ALREADY_REGISTERED') {
        ctx.logger?.warn?.(`Mission: bỏ qua đăng ký lệnh /mission trùng trong lúc HMR overlap: ${message}`)
        return () => {}
      }
      throw error
    }
  }, 'mission command')

  ctx.on('goal/changed', payload => {
    control.onGoalChanged(payload)
  })

  ctx.on('subagent/end', info => {
    control.onSubagentEnd(info)
  })

  ctx.on('agent/created', async payload => {
    await control.onAgentCreated?.(payload)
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
    const knownSessions = () => connectionCtx.sessions?.list?.getSnapshot?.()?.byId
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
        if (known && typeof body?.sessionId === 'string' && !Object.hasOwn(known, body.sessionId)) {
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
        if (known && !Object.hasOwn(known, sessionId)) {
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
        if (known && (!sessionId || !Object.hasOwn(known, sessionId)) && !hasValidWorkspaceId) {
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
