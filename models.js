// Host-owned role model routing for Mission Pilot.
// The running DSH installation owns the schema runtime; schema.js locates it
// from Host anchors.
import { schemastery as z } from './schema.js'

export const ROLES = Object.freeze(['lead', 'worker', 'validator'])
const ROUTE_FIELDS = ['provider', 'model', 'reasoningEffort']
const POLICY_KEY = 'subagentModelSelectionPolicy'
export const DEFAULT_WORKERS = 2
const EXACT_ID = /^(?!\s)(?!.*\s$)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u
const id = () => z.string().min(1).pattern(EXACT_ID)
const role = description => z.object({
  provider: id().description('Exact DSH provider ID.'),
  model: id().description('Exact model ID owned by that provider.'),
  reasoningEffort: id().description('Optional effort ID advertised by this exact model. Omit for the model default.'),
}).default({}).description(description).volatile()

// An empty plugin configuration must mount so the user can edit it, and empty
// roles inherit seamlessly from the Lead session route. .volatile() exposes live
// fields to DSH Settings.
export const Config = z.object({
  lead: role('Lead: để trống để dùng model hiện tại của phiên, hoặc chọn model để tự động chuyển phiên Lead khi bắt đầu Mission.'),
  worker: role('Worker: model cho các worker thực thi song song (để trống sẽ kế thừa model của Lead).'),
  validator: role('Validator: model cho validator kiểm định độc lập (để trống sẽ kế thừa model của Lead).'),
  maxWorkers: z.natural().min(1).max(8).default(DEFAULT_WORKERS)
    .description('Số worker chạy đồng thời tối đa, từ 1 đến 8.').volatile(),
})

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new Error(`${label} must be an object`)
  return value
}

function fields(value, keys, label) {
  object(value, label)
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error(`${label} contains an unknown field`)
}

function identifier(value, label) {
  if (typeof value !== 'string' || !EXACT_ID.test(value)) {
    throw new Error(`${label} must be a nonempty exact ID without surrounding whitespace or control characters`)
  }
  return value
}

function unwrap(value) {
  return typeof value?.get === 'function' ? value.get() : value
}

function readRoute(value, label, partial = false) {
  fields(value, ROUTE_FIELDS, label)
  const route = {}
  for (const key of ROUTE_FIELDS) {
    if (Object.hasOwn(value, key) && value[key] !== undefined && value[key] !== '') {
      route[key] = identifier(value[key], `${label}.${key}`)
    }
  }
  if (!partial && (!route.provider || !route.model)) throw new Error(`${label} requires both provider and model`)
  return route
}

/** Snapshot the live form, including unfinished routes, for read-only display. */
export function inspectConfig(config = {}) {
  fields(config, [...ROLES, 'maxWorkers'], 'Mission configuration')
  const result = {}
  for (const name of ROLES) {
    const value = unwrap(config[name])
    result[name] = readRoute(value === undefined ? {} : value, name, true)
  }
  const value = unwrap(config.maxWorkers)
  const n = value === undefined ? DEFAULT_WORKERS : value
  if (!Number.isSafeInteger(n) || n < 1 || n > 8) throw new Error('maxWorkers must be an integer from 1 to 8')
  return { ...result, maxWorkers: n }
}

/** Structural validation of Mission configuration; omitted roles inherit at runtime. */
export function normalizeConfig(config = {}) {
  const { lead, worker, validator, maxWorkers } = inspectConfig(config)
  return {
    lead: Object.keys(lead).length ? readRoute(lead, 'lead') : undefined,
    worker: Object.keys(worker).length ? readRoute(worker, 'worker') : undefined,
    validator: Object.keys(validator).length ? readRoute(validator, 'validator') : undefined,
    maxWorkers,
  }
}

export function sameRoute(a, b) {
  return Boolean(a && b) && a.provider === b.provider && a.model === b.model
}

export function sameFullRoute(a, b) {
  return sameRoute(a, b) && (a.reasoningEffort ?? undefined) === (b.reasoningEffort ?? undefined)
}

/**
 * Read the effective route of the Lead session, preferring `agent.model.current()`
 * (which reflects pending `model/selection` events before the next turn starts)
 * and falling back to `session.requestHeader()` / `agent.options`.
 */
export function currentSessionRoute(agent) {
  if (typeof agent?.model?.current === 'function') {
    const selected = agent.model.current()
    if (selected?.provider && selected?.model) {
      return readRoute(
        { provider: selected.provider, model: selected.model, reasoningEffort: selected.reasoningEffort },
        'current session route',
      )
    }
  }
  if (typeof agent?.session?.requestHeader === 'function') {
    const header = agent.session.requestHeader()
    const source = header === undefined ? agent.options : header?.config
    if (source?.provider && source?.model) {
      return readRoute(
        { provider: source.provider, model: source.model, reasoningEffort: source.reasoningEffort },
        'current session route',
      )
    }
  }
  if (agent?.options?.provider && agent?.options?.model) {
    const { provider, model, reasoningEffort } = agent.options
    return readRoute({ provider, model, reasoningEffort }, 'current session route')
  }
  throw new Error('Không xác định được model hiện tại của phiên Lead.')
}

/** Optional helper kept for checking generic subagent-tool policy lists when needed. */
export function assertChildRouteAllowed(policy, parent, route) {
  readRoute(route, 'child route')
  if (policy === null) {
    if (sameRoute(route, readRoute(parent, 'parent route'))) return
  } else {
    if (!Array.isArray(policy) || !policy.length) throw new Error('Mission session model allowlist unavailable or invalid')
    const seen = new Set()
    let allowed = false
    for (const entry of policy) {
      fields(entry, ['provider', 'model'], 'session model allowlist')
      const candidate = readRoute(entry, 'session model allowlist')
      const key = JSON.stringify([candidate.provider, candidate.model])
      if (seen.has(key)) continue
      seen.add(key)
      if (sameRoute(route, candidate)) allowed = true
    }
    if (allowed) return
  }
  throw new Error(`Child route ${route.provider}/${route.model} is not allowed for this session`)
}

/** Diagnostic-only check whether a route is also listed in the generic subagent allowlist. */
export function isRouteInSessionPolicy(ctx, agent, route) {
  try {
    const registry = ctx?.get?.('sessionProjections')
    if (typeof registry?.stateOf !== 'function' || !agent?.session) return undefined
    const policy = registry.stateOf(agent.session, POLICY_KEY)
    if (policy === undefined) return undefined
    assertChildRouteAllowed(policy, currentSessionRoute(agent), route)
    return true
  } catch {
    return false
  }
}

export async function resolveRoute(ctx, route, signal) {
  signal?.throwIfAborted()
  const checked = readRoute(route, 'route')
  const llm = ctx?.get?.('llm')
  if (typeof llm?.resolveCallConfig !== 'function') {
    throw new Error('Dịch vụ kiểm tra model (llm.resolveCallConfig) không khả dụng.')
  }
  const resolved = await llm.resolveCallConfig({ ...checked }, signal)
  signal?.throwIfAborted()
  if (!resolved || !sameRoute(checked, resolved) ||
      (checked.reasoningEffort !== undefined && checked.reasoningEffort !== resolved.reasoningEffort)) {
    throw new Error(`Model ${checked.provider}/${checked.model} trả về cấu hình route/effort không nhất quán.`)
  }
  const { provider, model, reasoningEffort } = resolved
  return readRoute({ provider, model, reasoningEffort }, 'resolved route')
}

/** Validate a concrete child route against the live LLM adapter runtime. */
export async function validateLiveRoute(ctx, input, agent, signal) {
  signal?.throwIfAborted()
  currentSessionRoute(agent)
  const route = readRoute(input, 'child route')
  return resolveRoute(ctx, route, signal)
}

/**
 * Resolve effective `lead`, `worker`, and `validator` routes from the Host-owned
 * Mission Pilot configuration, inheriting from the Lead route when a role is left blank.
 */
export async function validateLiveConfig(ctx, config, agent, signal) {
  signal?.throwIfAborted()
  const { lead: configuredLead, worker: configuredWorker, validator: configuredValidator, maxWorkers } = normalizeConfig(config)
  const sessionRoute = currentSessionRoute(agent)
  const targetLead = configuredLead ?? sessionRoute
  const lead = await resolveRoute(ctx, targetLead, signal)
  const worker = configuredWorker ? await resolveRoute(ctx, configuredWorker, signal) : { ...lead }
  const validator = configuredValidator ? await resolveRoute(ctx, configuredValidator, signal) : { ...lead }
  const leadNeedsSwitch = Boolean(configuredLead) && !sameFullRoute(sessionRoute, lead)
  return {
    lead,
    worker,
    validator,
    maxWorkers,
    sessionRoute,
    leadNeedsSwitch,
    inherited: {
      lead: !configuredLead,
      worker: !configuredWorker,
      validator: !configuredValidator,
    },
  }
}

/**
 * Validate Mission routes and, if `config.lead` specifies a different model/effort
 * than the active session, switch the Lead session to that route via `agent.model.select`.
 */
export async function ensureMissionRoutes(ctx, config, agent, signal) {
  const live = await validateLiveConfig(ctx, config, agent, signal)
  let switchedLead = false
  if (live.leadNeedsSwitch && typeof agent?.model?.select === 'function') {
    agent.model.select({
      provider: live.lead.provider,
      model: live.lead.model,
      ...(live.lead.reasoningEffort === undefined ? {} : { reasoningEffort: live.lead.reasoningEffort }),
    })
    switchedLead = true
  }
  return { ...live, switchedLead }
}

/** Fetch human-readable model display names from active LLM providers (best-effort). */
export async function resolveDisplayNames(ctx, routes) {
  const display = new Map()
  const llm = ctx?.get?.('llm')
  if (typeof llm?.listModels !== 'function') return display
  const providers = [...new Set(routes.map(route => route?.provider).filter(Boolean))]
  await Promise.all(providers.map(async provider => {
    try {
      for (const model of await llm.listModels(provider)) {
        if (model?.id && model?.name) display.set(`${provider}\0${model.id}`, model.name)
      }
    } catch {
      /* Display names are decorative; exact provider/model IDs remain authoritative. */
    }
  }))
  return display
}

export function formatRoute(route, displayMap) {
  if (!route?.provider || !route?.model) return 'chưa cấu hình'
  const displayName = displayMap?.get?.(`${route.provider}\0${route.model}`)
  const suffix = displayName && displayName !== route.model ? ` — ${displayName}` : ''
  return `${route.provider} / ${route.model}${suffix} (${route.reasoningEffort ?? 'mặc định'})`
}
