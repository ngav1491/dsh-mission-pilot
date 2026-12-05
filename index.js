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
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { MISSION_RECORD_TYPE, MISSION_PROJECTION_KEY } from './projection.js'
import { createController } from './controller.js'
import { registerMissionTools } from './tools.js'
import { isPlainObject } from './util.js'
import { ARTIFACT_FILES, missionArtifactDir } from './artifacts.js'
import { readSessionModelPolicy, readSubagentModelSelectionSetting } from './models.js'

export { Config } from './models.js'
export { VALIDATOR_OUTPUT_SCHEMA } from './validation.js'
export { computePlanHash, sanitizeWriteScopes } from './contract.js'
export { printable } from './util.js'
export { createController } from './controller.js'
export { MISSION_PROJECTION_KEY, MISSION_RECORD_TYPE, MISSION_GOAL_MAX_ROUNDS } from './projection.js'
export { parseValidatorVerdict } from './validation.js'

export const name = 'mission-pilot'
export const inject = ['commands']

// Read-only, allowlisted artifact access. No caller-supplied host path is ever
// accepted: only the fixed artifact names below (plus bounded report snapshots)
// can be resolved inside one session's mission directory (P0-4).
export const ARTIFACT_ROUTE = '/api/mission-pilot/artifact'
export const ROUTE_POLICY_ROUTE = '/api/mission-pilot/route-policy'
export const MAX_ARTIFACT_BYTES = 256 * 1024
const ARTIFACT_KINDS = Object.freeze({
  plan: ARTIFACT_FILES.plan,
  contract: ARTIFACT_FILES.contract,
  tasks: ARTIFACT_FILES.tasks,
  knowledge: ARTIFACT_FILES.knowledge,
})

export function resolveArtifactPath(stateDir, body) {
  if (typeof stateDir !== 'string' || !stateDir || !isPlainObject(body)) return null
  const { sessionId, kind, name } = body
  if (typeof sessionId !== 'string' || !sessionId) return null
  const base = resolve(missionArtifactDir(stateDir, sessionId) ?? '')
  if (!base || base === resolve('')) return null
  let relative
  if (typeof kind === 'string' && Object.hasOwn(ARTIFACT_KINDS, kind) && name === undefined) {
    relative = ARTIFACT_KINDS[kind]
  } else if (kind === 'report' && typeof name === 'string'
    && /^(?:candidate|validator|worker)-[A-Za-z0-9._-]{1,160}\.md$/.test(name)
    && !name.includes('..')) {
    relative = join(ARTIFACT_FILES.reports, name)
  } else {
    return null
  }
  const full = resolve(base, relative)
  if (!full.startsWith(base + sep)) return null
  return { full, label: relative }
}

function resolveMissionDir(stateDir, sessionId) {
  if (typeof stateDir !== 'string' || !stateDir || typeof sessionId !== 'string' || !sessionId) return null
  return missionArtifactDir(stateDir, sessionId)
}

export function readArtifact(stateDir, body) {
  const located = resolveArtifactPath(stateDir, body)
  if (!located) return { ok: false, error: 'invalid artifact address' }
  try {
    // Lexical containment is not enough: a symlink planted inside reports/
    // (e.g. by a worktree Worker) would otherwise be followed out of the
    // mission directory. Reject links and re-verify the real path.
    const link = lstatSync(located.full)
    if (link.isSymbolicLink()) return { ok: false, error: 'artifact unavailable' }
    const realFile = realpathSync(located.full)
    const realBase = realpathSync(resolveMissionDir(stateDir, body?.sessionId) ?? resolve(located.full, '..'))
    if (realFile !== realBase && !realFile.startsWith(realBase + sep)) {
      return { ok: false, error: 'artifact unavailable' }
    }
    const stat = statSync(realFile)
    if (!stat.isFile() || stat.size > MAX_ARTIFACT_BYTES) return { ok: false, error: 'artifact unavailable or too large' }
    const text = readFileSync(realFile, 'utf8')
    return {
      ok: true,
      value: {
        name: located.label,
        text,
        updatedAt: stat.mtimeMs,
        revision: createHash('sha256').update(text).digest('hex').slice(0, 16),
      },
    }
  } catch {
    return { ok: false, error: 'artifact unavailable' }
  }
}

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
    for (const key of ['blockers', 'notes', 'assertionResults']) {
      if (last[key] !== undefined && !Array.isArray(last[key])) {
        throw new Error(`mission projection lastValidation.${key} must be an array`)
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

export function apply(ctx, config) {
  const control = createController(ctx, config)
  ctx.effect(() => ctx.commands.register({
    name: 'mission',
    description: 'Khởi chạy và điều phối Mission tự động trên WebUI (Lead · Worker · Validator)',
    input: { hint: '[<mục tiêu> | plan | pause | resume | history | rescue | clear | worktrees | gc | models | board]', attachments: true },
    handler: control.handler,
  }), 'mission command')

  ctx.on('goal/changed', payload => {
    control.onGoalChanged(payload)
  })

  ctx.on('subagent/end', info => {
    control.onSubagentEnd(info)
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
