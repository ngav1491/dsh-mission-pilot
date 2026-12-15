import test from 'node:test'
import assert from 'node:assert/strict'
import * as models from '../models.js'
import {
  Config,
  DEFAULT_AUTO_ENABLE_TEAMS,
  DEFAULT_DISPOSE_GRACE_MS,
  DEFAULT_ENFORCE_SESSION_MODEL_POLICY,
  DEFAULT_MAX_ADVISOR_ROUNDS,
  DEFAULT_MAX_PLAN_CRITIC_ROUNDS,
  DEFAULT_MAX_VALIDATION_ROUNDS,
  DEFAULT_VALIDATION_BUDGET_SCOPE,
  DEFAULT_REVIEW_TIMEOUT_MS,
  DEFAULT_STALL_AUTO_ABORT_MS,
  DEFAULT_STATE_TTL_DAYS,
  DEFAULT_VALIDATOR_TIMEOUT_MS,
  DEFAULT_WORKERS,
  DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS,
  DEFAULT_WORKER_TIMEOUT_MS,
  MAX_PLANNING_MCP_GROUPS,
  MAX_PLAN_CRITIC_ROUNDS,
  MIN_PLAN_CRITIC_ROUNDS,
  assertChildRouteAllowed,
  computePlanningBudgetMs,
  computeWorkerSoftWrapUpAtMs,
  currentSessionRoute,
  ensureMissionRoutes,
  inspectConfig,
  normalizeConfig,
  normalizeGateCommands,
  readAdvisorLenses,
  readGateCommands,
  readSessionModelPolicy,
  sanitizeWorkerSoftWrapUpLeadMs,
  validateLiveConfig,
  validateLiveRoute,
} from '../models.js'
import { importHostModule } from '../schema.js'

const root = { provider: 'p', model: 'root' }
const worker = { provider: 'p', model: 'worker' }
const validator = { provider: 'q', model: 'judge' }
const config = { worker, validator }
const agent = { options: {}, session: { requestHeader: () => ({ config: root }) } }

const DEFAULT_EXTRAS = {
  workerPool: [],
  workerPoolMode: 'weighted',
  workerTimeoutMs: DEFAULT_WORKER_TIMEOUT_MS,
  workerSoftWrapUpLeadMs: DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS,
  validatorTimeoutMs: DEFAULT_VALIDATOR_TIMEOUT_MS,
  reviewTimeoutMs: DEFAULT_REVIEW_TIMEOUT_MS,
  disposeGraceMs: DEFAULT_DISPOSE_GRACE_MS,
  autoEnableTeams: DEFAULT_AUTO_ENABLE_TEAMS,
  stateTtlDays: DEFAULT_STATE_TTL_DAYS,
  validatorMode: 'dual',
  maxValidationRounds: DEFAULT_MAX_VALIDATION_ROUNDS,
  validationBudgetScope: 'milestone',
  enforceSessionModelPolicy: false,
  toolIsolation: 'strict',
  leadAutoApproveSensitive: false,
  capabilityCurator: 'auto',
  repoMirrorMode: 'on-approve',
  repoMirrorMaxKeep: 10,
  fsInspectFallback: 'auto',
  planningDepth: 'auto',
  advisorMode: 'blocking',
  planCriticMode: 'blocking',
  maxAdvisorRounds: DEFAULT_MAX_ADVISOR_ROUNDS,
  maxPlanCriticRounds: DEFAULT_MAX_PLAN_CRITIC_ROUNDS,
  advisorLenses: models.DEFAULT_ADVISOR_LENSES,
  planningMcpGroups: [],
  advisorTimeoutMs: models.DEFAULT_ADVISOR_TIMEOUT_MS,
  planCriticTimeoutMs: models.DEFAULT_PLAN_CRITIC_TIMEOUT_MS,
  planningResearchTimeoutMs: models.DEFAULT_PLANNING_RESEARCH_TIMEOUT_MS,
  activationWaitTimeoutMs: models.DEFAULT_ACTIVATION_WAIT_TIMEOUT_MS,
  stallAutoAbortMs: DEFAULT_STALL_AUTO_ABORT_MS,
  stallThresholdIdleMs: models.DEFAULT_STALL_THRESHOLD_IDLE_MS,
  stallThresholdShellMs: models.DEFAULT_STALL_THRESHOLD_SHELL_MS,
  stallThresholdToolMs: models.DEFAULT_STALL_THRESHOLD_TOOL_MS,
  stallRepeatErrorStreak: models.DEFAULT_STALL_REPEAT_ERROR_STREAK,
  transientMaxRetries: models.DEFAULT_TRANSIENT_MAX_RETRIES,
  maxMissionTasks: models.DEFAULT_MAX_MISSION_TASKS,
  maxMilestones: models.DEFAULT_MAX_MILESTONES,
  maxAssertions: models.DEFAULT_MAX_ASSERTIONS,
  planQualityMinDescStandard: models.DEFAULT_PLAN_QUALITY_MIN_DESC_STANDARD,
  planQualityMinDescDeep: models.DEFAULT_PLAN_QUALITY_MIN_DESC_DEEP,
  maxResearchAgents: models.DEFAULT_MAX_RESEARCH_AGENTS,
  maxResearchSummaryChars: models.DEFAULT_MAX_RESEARCH_SUMMARY_CHARS,
  maxPersonaChars: models.DEFAULT_MAX_PERSONA_CHARS,
  maxSkillChars: models.DEFAULT_MAX_SKILL_CHARS,
  maxDispatchPromptChars: models.DEFAULT_MAX_DISPATCH_PROMPT_CHARS,
  maxWarmRetryContextChars: models.DEFAULT_MAX_WARM_RETRY_CONTEXT_CHARS,
  missionGoalMaxRounds: models.DEFAULT_MISSION_GOAL_MAX_ROUNDS,
  gateCommands: [],
}

function context(policy = [worker, validator], resolve = async route => route, target = agent) {
  const lookups = []
  const services = {
    sessionProjections: {
      stateOf(session, key) {
        assert.equal(session, target.session)
        assert.equal(key, 'subagentModelSelectionPolicy')
        return policy
      },
    },
    llm: {
      resolveCallConfig(route, signal) {
        lookups.push(route)
        return resolve(route, signal)
      },
    },
  }
  return { lookups, services, get: key => services[key] }
}

test('deprecated isRouteInSessionPolicy dead code has been removed', () => {
  assert.equal('isRouteInSessionPolicy' in models, false)
})

test('actual DSH schema exposes editable volatile fields with safe defaults and inheritance', () => {
  const value = Config({})
  for (const key of ['lead', 'worker', 'validator']) {
    assert.equal(Config.dict[key].meta.volatile, true)
    assert.deepEqual(Object.keys(Config.dict[key].dict), ['provider', 'model', 'reasoningEffort'])
    assert.deepEqual(value[key].get(), {})
  }
  for (const key of ['maxWorkers', 'workerTimeoutMs', 'workerSoftWrapUpLeadMs', 'validatorTimeoutMs', 'reviewTimeoutMs', 'disposeGraceMs', 'autoEnableTeams', 'stateTtlDays', 'workerPool', 'workerPoolMode', 'validatorMode', 'advisor', 'planCritic', 'scrutinyValidator', 'userTestingValidator', 'maxValidationRounds', 'validationBudgetScope', 'enforceSessionModelPolicy', 'toolIsolation', 'leadAutoApproveSensitive', 'capabilityCurator', 'repoMirrorMode', 'repoMirrorMaxKeep', 'fsInspectFallback', 'planningDepth', 'advisorMode', 'maxAdvisorRounds', 'maxPlanCriticRounds', 'advisorLenses', 'planningMcpGroups', 'advisorTimeoutMs', 'planCriticTimeoutMs', 'planningResearchTimeoutMs', 'activationWaitTimeoutMs', 'stallAutoAbortMs', 'stallThresholdIdleMs', 'stallThresholdShellMs', 'stallThresholdToolMs', 'stallRepeatErrorStreak', 'transientMaxRetries', 'maxMissionTasks', 'maxMilestones', 'maxAssertions', 'planQualityMinDescStandard', 'planQualityMinDescDeep', 'maxResearchAgents', 'maxResearchSummaryChars', 'maxPersonaChars', 'maxSkillChars', 'maxDispatchPromptChars', 'maxWarmRetryContextChars', 'missionGoalMaxRounds', 'gateCommands']) {
    assert.equal(Config.dict[key].meta.volatile, true)
  }
  assert.deepEqual(value.workerPool.get(), [])
  assert.equal(value.workerPoolMode.get(), 'weighted')
  assert.equal(DEFAULT_WORKERS, 2)
  assert.equal(DEFAULT_WORKER_TIMEOUT_MS, 1_200_000)
  assert.equal(DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS, 240_000)
  assert.equal(DEFAULT_VALIDATOR_TIMEOUT_MS, 600_000)
  assert.equal(DEFAULT_REVIEW_TIMEOUT_MS, 1_800_000)
  assert.equal(DEFAULT_DISPOSE_GRACE_MS, 15_000)
  assert.equal(DEFAULT_AUTO_ENABLE_TEAMS, true)
  assert.equal(DEFAULT_STATE_TTL_DAYS, 14)
  assert.equal(DEFAULT_MAX_VALIDATION_ROUNDS, 3)
  assert.equal(DEFAULT_VALIDATION_BUDGET_SCOPE, 'milestone')
  assert.equal(DEFAULT_ENFORCE_SESSION_MODEL_POLICY, false)
  assert.match(Config.dict.maxWorkers.meta.description, /1.*maxWorkers/)

  assert.deepEqual(inspectConfig(value), { lead: {}, worker: {}, validator: {}, advisor: {}, planCritic: {}, scrutinyValidator: {}, userTestingValidator: {}, maxWorkers: 2, advisorMode: 'blocking', planCriticMode: 'blocking', ...DEFAULT_EXTRAS })
  assert.deepEqual(normalizeConfig(value), { lead: undefined, worker: undefined, validator: undefined, advisor: undefined, planCritic: undefined, scrutinyValidator: undefined, userTestingValidator: undefined, maxWorkers: 2, advisorMode: 'blocking', planCriticMode: 'blocking', ...DEFAULT_EXTRAS })
  assert.deepEqual(normalizeConfig(Config(config)), { lead: undefined, worker, validator, advisor: undefined, planCritic: undefined, scrutinyValidator: undefined, userTestingValidator: undefined, maxWorkers: 2, ...DEFAULT_EXTRAS })
  assert.deepEqual(normalizeConfig({}), { lead: undefined, worker: undefined, validator: undefined, advisor: undefined, planCritic: undefined, scrutinyValidator: undefined, userTestingValidator: undefined, maxWorkers: 2, advisorMode: 'blocking', planCriticMode: 'blocking', ...DEFAULT_EXTRAS })
})

test('worker bound is a true integer range in both schema and execution', () => {
  for (const count of [1, 5, 8]) assert.equal(normalizeConfig(Config({ ...config, maxWorkers: count })).maxWorkers, count)
  for (const count of [0, 9, -1, 2.1, '2', NaN, Infinity]) {
    assert.throws(() => Config({ maxWorkers: count }))
    assert.throws(() => normalizeConfig({ ...config, maxWorkers: count }), /maxWorkers/)
  }
})

test('new runtime config fields validate defaults and bounds cleanly in both schema and execution', async () => {
  const custom = {
    ...config,
    workerTimeoutMs: 0,
    validatorTimeoutMs: 60_000,
    reviewTimeoutMs: 0,
    disposeGraceMs: 120_000,
    autoEnableTeams: false,
    stateTtlDays: 0,
  }
  const normalized = normalizeConfig(Config(custom))
  assert.equal(normalized.workerTimeoutMs, 0)
  assert.equal(normalized.validatorTimeoutMs, 60_000)
  assert.equal(normalized.reviewTimeoutMs, 0)
  assert.equal(normalized.disposeGraceMs, 120_000)
  assert.equal(normalized.autoEnableTeams, false)
  assert.equal(normalized.stateTtlDays, 0)

  const upper = normalizeConfig(Config({
    workerTimeoutMs: 7_200_000,
    validatorTimeoutMs: 7_200_000,
    reviewTimeoutMs: 86_400_000,
    disposeGraceMs: 5_000,
    autoEnableTeams: true,
    stateTtlDays: 365,
  }))
  assert.equal(upper.workerTimeoutMs, 7_200_000)
  assert.equal(upper.validatorTimeoutMs, 7_200_000)
  assert.equal(upper.reviewTimeoutMs, 86_400_000)
  assert.equal(upper.disposeGraceMs, 5_000)
  assert.equal(upper.autoEnableTeams, true)
  assert.equal(upper.stateTtlDays, 365)

  for (const bad of [-1, 1, 59_999, 7_200_001, 60_000.5, '60000', NaN, Infinity]) {
    assert.throws(() => Config({ workerTimeoutMs: bad }))
    assert.throws(() => normalizeConfig({ workerTimeoutMs: bad }), /workerTimeoutMs/)
    assert.throws(() => Config({ validatorTimeoutMs: bad }))
    assert.throws(() => normalizeConfig({ validatorTimeoutMs: bad }), /validatorTimeoutMs/)
  }
  assert.throws(() => normalizeConfig({ workerTimeoutMs: null }), /workerTimeoutMs/)
  assert.throws(() => normalizeConfig({ validatorTimeoutMs: null }), /validatorTimeoutMs/)

  // The plan-review wait has its own wider ceiling (24h) but keeps the 60s floor.
  for (const bad of [-1, 1, 59_999, 86_400_001, 60_000.5, '60000', NaN, Infinity]) {
    assert.throws(() => Config({ reviewTimeoutMs: bad }))
    assert.throws(() => normalizeConfig({ reviewTimeoutMs: bad }), /reviewTimeoutMs/)
  }
  assert.throws(() => normalizeConfig({ reviewTimeoutMs: null }), /reviewTimeoutMs/)

  for (const bad of [0, -1, 4_999, 120_001, 5_000.5, '15000', NaN, Infinity]) {
    assert.throws(() => Config({ disposeGraceMs: bad }))
    assert.throws(() => normalizeConfig({ disposeGraceMs: bad }), /disposeGraceMs/)
  }
  assert.throws(() => normalizeConfig({ disposeGraceMs: null }), /disposeGraceMs/)

  for (const bad of ['true', 1, 0, {}]) {
    assert.throws(() => Config({ autoEnableTeams: bad }))
    assert.throws(() => normalizeConfig({ autoEnableTeams: bad }), /autoEnableTeams/)
  }
  assert.throws(() => normalizeConfig({ autoEnableTeams: null }), /autoEnableTeams/)

  for (const bad of [-1, 366, 1.5, '14', NaN, Infinity]) {
    assert.throws(() => Config({ stateTtlDays: bad }))
    assert.throws(() => normalizeConfig({ stateTtlDays: bad }), /stateTtlDays/)
  }
  assert.throws(() => normalizeConfig({ stateTtlDays: null }), /stateTtlDays/)

  const ctx = context([])
  const live = await validateLiveConfig(ctx, Config(custom), agent)
  assert.equal(live.workerTimeoutMs, 0)
  assert.equal(live.validatorTimeoutMs, 60_000)
  assert.equal(live.disposeGraceMs, 120_000)
  assert.equal(live.autoEnableTeams, false)
  assert.equal(live.stateTtlDays, 0)
})

test('explicit reasoningEffort: null is treated as omitted without throwing', async () => {
  const normalized = normalizeConfig({
    worker: { provider: 'p', model: 'worker', reasoningEffort: null },
    validator: { provider: 'q', model: 'judge', reasoningEffort: '' },
  })
  assert.deepEqual(normalized.worker, { provider: 'p', model: 'worker' })
  assert.deepEqual(normalized.validator, { provider: 'q', model: 'judge' })

  const sessionWithNullEffort = {
    options: {},
    model: { current: () => ({ provider: 'p', model: 'root', reasoningEffort: null }) },
    session: { requestHeader: () => ({ config: { ...root, reasoningEffort: null } }) },
  }
  assert.deepEqual(currentSessionRoute(sessionWithNullEffort), root)

  const ctx = context([worker], async route => ({ ...route, reasoningEffort: null }), sessionWithNullEffort)
  assert.deepEqual(
    await validateLiveRoute(ctx, { ...worker, reasoningEffort: null }, sessionWithNullEffort),
    worker,
  )
})

test('malformed exact IDs, partial routes, unknown options and effort-only overrides are rejected', () => {
  for (const value of ['', ' model', 'foo ', 'foo\nbar', 'foo\u0000', 'foo\u200E', '\t']) {
    assert.throws(() => normalizeConfig({ ...config, worker: { ...worker, model: value } }))
    assert.throws(() => Config({ worker: { ...worker, model: value } }))
  }
  assert.throws(() => normalizeConfig({ ...config, lead: { reasoningEffort: 'acme' } }), /lead requires both/)
  assert.throws(() => normalizeConfig({ ...config, validator: { provider: 'p' } }), /validator requires both/)
  assert.throws(() => normalizeConfig({ ...config, worker: { ...worker, reasoning_effort: 'acme' } }), /unknown field/)
  assert.throws(() => normalizeConfig({ ...config, allowAll: true }), /unknown field/)
  assert.throws(() => normalizeConfig({ ...config, worker: Object.create(worker) }))
  assert.throws(() => normalizeConfig({ ...config, worker: null }))
})

test('validateLiveConfig inherits omitted worker/validator from lead or current session', async () => {
  const ctx = context([])
  const inherited = await validateLiveConfig(ctx, Config({}), agent)
  assert.deepEqual(inherited.lead, root)
  assert.deepEqual(inherited.worker, root)
  assert.deepEqual(inherited.validator, root)
  assert.deepEqual(inherited.planCritic, root)
  assert.deepEqual(inherited.scrutinyValidator, root)
  assert.deepEqual(inherited.userTestingValidator, root)
  assert.equal(inherited.validatorMode, 'dual')
  assert.deepEqual(inherited.inherited, {
    lead: true,
    worker: true,
    validator: true,
    advisor: true,
    planCritic: true,
    scrutinyValidator: true,
    userTestingValidator: true,
  })
  assert.equal(inherited.leadNeedsSwitch, false)
  assert.equal(inherited.workerTimeoutMs, DEFAULT_WORKER_TIMEOUT_MS)
  assert.equal(inherited.validatorTimeoutMs, DEFAULT_VALIDATOR_TIMEOUT_MS)
  assert.equal(inherited.reviewTimeoutMs, DEFAULT_REVIEW_TIMEOUT_MS)
  assert.equal(inherited.disposeGraceMs, DEFAULT_DISPOSE_GRACE_MS)
  assert.equal(inherited.autoEnableTeams, DEFAULT_AUTO_ENABLE_TEAMS)
  assert.equal(inherited.stateTtlDays, DEFAULT_STATE_TTL_DAYS)
})

test('ensureMissionRoutes automatically selects configured Lead model on the session', async () => {
  const selected = []
  const leadRoute = { provider: 'q', model: 'lead-pro', reasoningEffort: 'high' }
  const parent = {
    options: { ...root },
    model: {
      current: () => root,
      select: value => selected.push(value),
    },
    session: { requestHeader: () => ({ config: root }) },
  }
  const ctx = context([], async route => route, parent)
  const resolved = await ensureMissionRoutes(ctx, Config({ lead: leadRoute }), parent)
  assert.equal(resolved.switchedLead, true)
  assert.deepEqual(selected, [leadRoute])
  assert.deepEqual(resolved.lead, leadRoute)
  assert.deepEqual(resolved.worker, leadRoute)
  assert.deepEqual(resolved.validator, leadRoute)
})

test('ensureMissionRoutes throws a structured error when leadNeedsSwitch is true but agent.model.select is missing', async () => {
  const leadRoute = { provider: 'q', model: 'lead-pro', reasoningEffort: 'high' }
  const parentWithoutSelect = {
    options: { ...root },
    model: { current: () => root },
    session: { requestHeader: () => ({ config: root }) },
  }
  const ctx = context([], async route => route, parentWithoutSelect)

  await assert.rejects(
    ensureMissionRoutes(ctx, Config({ lead: leadRoute }), parentWithoutSelect),
    error => {
      assert.equal(error.code, 'MISSION_LEAD_SWITCH_UNSUPPORTED')
      assert.deepEqual(error.targetRoute, leadRoute)
      assert.deepEqual(error.currentRoute, root)
      assert.match(error.message, /agent\.model\.select/)
      return true
    },
  )

  // When configured lead already matches current session, no switch is required.
  const sameResolved = await ensureMissionRoutes(ctx, Config({ lead: root }), parentWithoutSelect)
  assert.equal(sameResolved.leadNeedsSwitch, false)
  assert.equal(sameResolved.switchedLead, false)
})

test('Mission Pilot routes validate against live LLM runtime even when frozen session allowlist differs', async () => {
  // Policy helper still enforces strict matching when invoked directly.
  assert.throws(() => assertChildRouteAllowed([worker], root, validator), /not allowed/)
  // Mission Pilot validates via llm.resolveCallConfig without getting blocked by a stale session policy.
  const ctx = context([worker])
  const live = await validateLiveConfig(ctx, config, agent)
  assert.deepEqual(live.worker, worker)
  assert.deepEqual(live.validator, validator)
  assert.ok(live.policyWarnings.some(w => w.role === 'validator' && w.route === 'q/judge'))
})

test('readSessionModelPolicy safely reads session allowlists and no-ops when absent or throwing', () => {
  assert.equal(readSessionModelPolicy(null, agent), null)
  assert.equal(readSessionModelPolicy({ get: () => undefined }, agent), null)
  assert.equal(readSessionModelPolicy(context(null), agent), null)
  assert.equal(readSessionModelPolicy({ get: key => (key === 'sessionProjections' ? { stateOf: () => undefined } : undefined) }, agent), null)
  assert.equal(readSessionModelPolicy(context([]), agent), null)

  const throwingCtx = {
    get: key => (key === 'sessionProjections'
      ? { stateOf: () => { throw new Error('unready session') } }
      : undefined),
  }
  assert.equal(readSessionModelPolicy(throwingCtx, agent), null)

  const wrappedCtx = context({
    allowedModels: [
      { provider: 'p', model: 'worker', extra: 'ignored' },
      { provider: 'p', model: 'worker' },
      { provider: 'q', model: 'judge' },
    ],
  })
  assert.deepEqual(readSessionModelPolicy(wrappedCtx, agent), [worker, validator])

  const directSessionAgent = {
    options: {},
    session: {
      requestHeader: () => ({ config: root }),
      subagentModelSelectionPolicy: [worker],
    },
  }
  assert.deepEqual(readSessionModelPolicy({ get: () => undefined }, directSessionAgent), [worker])
})

test('validateLiveConfig keeps out-of-policy Worker Pool tiers advisory by default and blocks them only when enforced', async () => {
  const warnings = []
  const allowedA = { provider: 'p', model: 'a' }
  const disallowedB = { provider: 'clinepass', model: 'google/gemini-4-hydrogen' }
  const allowedC = { provider: 'r', model: 'c', reasoningEffort: 'high' }
  const ctx = context([allowedA, { provider: 'r', model: 'c' }])
  ctx.logger = { warn: msg => warnings.push(msg) }
  const pool = [
    { ...allowedA, weight: 3 },
    { ...disallowedB, weight: 2 },
    { ...allowedC, weight: 2 },
  ]

  // Default (advisory): DSH does not enforce the allowlist for Host-selected
  // child routes, so a stale policy must not silently disable real tiers.
  const advisory = await validateLiveConfig(ctx, { workerPool: pool, workerPoolMode: 'weighted' }, agent)
  assert.equal(advisory.enforceSessionModelPolicy, false)
  assert.equal(advisory.workerPoolConfigured, true)
  assert.deepEqual(advisory.workerPool.map(t => [t.priority, t.provider, t.model]), [
    [1, 'p', 'a'],
    [2, 'clinepass', 'google/gemini-4-hydrogen'],
    [3, 'r', 'c'],
  ])
  assert.deepEqual(advisory.workerPoolWarnings, [])
  const advisoryWarning = advisory.policyWarnings.find(w => w.role === 'workerPool#2')
  assert.ok(advisoryWarning)
  assert.equal(advisoryWarning.advisory, true)
  assert.match(advisoryWarning.error, /model-selection-policy/)
  assert.match(advisoryWarning.error, /allowedModels/)
  assert.match(advisory.policyRemediation, /allowedModels/)
  assert.deepEqual(advisory.sessionPolicy, [allowedA, { provider: 'r', model: 'c' }])

  // Opt-in enforcement filters the denied tier before dispatch.
  const lookupsBeforeEnforced = ctx.lookups.length
  const enforced = await validateLiveConfig(ctx, {
    workerPool: pool,
    workerPoolMode: 'weighted',
    enforceSessionModelPolicy: true,
  }, agent)
  assert.equal(enforced.enforceSessionModelPolicy, true)
  assert.deepEqual(enforced.workerPool.map(t => [t.priority, t.provider, t.model]), [
    [1, 'p', 'a'],
    [3, 'r', 'c'],
  ])
  assert.equal(enforced.workerPoolWarnings.length, 1)
  assert.equal(enforced.workerPoolWarnings[0].priority, 2)
  assert.equal(enforced.workerPoolWarnings[0].route, 'clinepass/google/gemini-4-hydrogen')
  assert.match(enforced.workerPoolWarnings[0].error, /model-selection-policy|not allowed/i)
  // Denied tier never reached the adapter preflight while enforcing.
  assert.equal(
    ctx.lookups.slice(lookupsBeforeEnforced).some(r => r.model === 'google/gemini-4-hydrogen'),
    false,
  )
  assert.ok(warnings.some(msg => msg.includes('clinepass/google/gemini-4-hydrogen')))

  // Enforced mode refuses a pool whose every tier is disallowed, with remediation.
  await assert.rejects(
    validateLiveConfig(ctx, {
      workerPool: [{ ...disallowedB, weight: 1 }],
      enforceSessionModelPolicy: true,
    }, agent),
    /Không có model Worker nào trong Worker Pool khả dụng.*allowedModels/s,
  )

  // Enforced mode also refuses role routes outside the allowlist.
  await assert.rejects(
    validateLiveConfig(ctx, { ...config, enforceSessionModelPolicy: true }, agent),
    /enforceSessionModelPolicy đang bật.*allowedModels/s,
  )

  // Gracefully no-ops when sessionProjections service is absent.
  const noPolicyCtx = {
    get: key => (key === 'llm' ? { resolveCallConfig: async route => route } : undefined),
  }
  const openLive = await validateLiveConfig(noPolicyCtx, {
    workerPool: [{ ...disallowedB, weight: 1 }],
  }, agent)
  assert.equal(openLive.workerPool.length, 1)
  assert.deepEqual(openLive.workerPoolWarnings, [])
  assert.deepEqual(openLive.policyWarnings, [])
  assert.equal(openLive.sessionPolicy, null)
})

test('dispatch preflight propagates adapter failures or inconsistent replies', async () => {
  const ctx = context()
  assert.deepEqual(await validateLiveRoute(ctx, worker, agent), worker)
  for (const result of [null, {}, validator, { ...worker, reasoningEffort: 'other' }]) {
    await assert.rejects(validateLiveRoute(context([worker], async () => result),
      { ...worker, reasoningEffort: 'required' }, agent), /không nhất quán/)
  }
  delete ctx.services.llm
  await assert.rejects(validateLiveRoute(ctx, validator, agent), /không khả dụng/)
  await assert.rejects(validateLiveRoute(context([worker], async () => { throw new Error('adapter offline') }), worker, agent), /adapter offline/)
})

test('cancellation before or during a preflight prevents success', async () => {
  const controller = new AbortController()
  const ctx = context([worker], async (route, signal) => {
    assert.equal(signal, controller.signal)
    controller.abort(new Error('paused'))
    return route
  })
  await assert.rejects(validateLiveRoute(ctx, worker, agent, controller.signal), /paused/)
  await assert.rejects(validateLiveRoute(ctx, worker, agent, controller.signal), /paused/)
  assert.equal(ctx.lookups.length, 1)
})

test('workerPool schema validates tiers, weights, modes, and keeps existing configs valid', () => {
  const empty = Config({})
  assert.deepEqual(normalizeConfig(empty).workerPool, [])
  assert.equal(normalizeConfig(empty).workerPoolMode, 'weighted')

  const normalized = normalizeConfig({
    workerPool: [
      { provider: 'p', model: 'a', weight: 3 },
      { provider: 'q', model: 'b', reasoningEffort: null },
    ],
    workerPoolMode: 'priority',
  })
  assert.deepEqual(normalized.workerPool, [
    { provider: 'p', model: 'a', weight: 3 },
    { provider: 'q', model: 'b', weight: 1 },
  ])
  assert.equal(normalized.workerPoolMode, 'priority')

  const viaSchema = normalizeConfig(Config({
    workerPool: [{ provider: 'p', model: 'a', weight: 0 }],
    workerPoolMode: 'weighted',
  }))
  assert.deepEqual(viaSchema.workerPool, [{ provider: 'p', model: 'a', weight: 0 }])
  assert.equal(viaSchema.workerPoolMode, 'weighted')

  assert.throws(() => Config({ workerPool: 'nope' }))
  assert.throws(() => normalizeConfig({ workerPool: 'nope' }), /array/)
  assert.throws(() => normalizeConfig({ workerPool: [{ provider: 'p' }] }), /requires both provider and model/)
  assert.throws(() => normalizeConfig({ workerPool: [{ provider: 'p', model: 'a', weight: 33 }] }), /from 0 to 32/)
  assert.throws(() => Config({ workerPool: [{ provider: 'p', model: 'a', weight: 33 }] }), /0 to 32|<= 32/)
  assert.throws(() => normalizeConfig({ workerPool: [{ provider: 'p', model: 'a', extra: true }] }), /unknown field/)
  assert.throws(() => normalizeConfig({ workerPoolMode: 'roundrobin' }), /workerPoolMode/)
  assert.throws(() => Config({ workerPoolMode: 'roundrobin' }))

  const tooMany = Array.from({ length: 17 }, (_, index) => ({ provider: 'p', model: `m${index}` }))
  assert.throws(() => normalizeConfig({ workerPool: tooMany }), /at most 16/)
})

test('validateLiveConfig preflights pool tiers, tolerates partial failures, and fails only when none is routable', async () => {
  const ctx = context([], async route => {
    if (route.model === 'offline') throw Object.assign(new Error('adapter offline'), { code: 'NO_ADAPTER' })
    return route
  })

  const live = await validateLiveConfig(ctx, {
    workerPool: [
      { provider: 'p', model: 'a', weight: 3 },
      { provider: 'q', model: 'offline', weight: 2 },
      { provider: 'r', model: 'c', reasoningEffort: 'high', weight: 2 },
    ],
    workerPoolMode: 'priority',
  }, agent)
  assert.equal(live.workerPoolConfigured, true)
  assert.equal(live.workerPoolMode, 'priority')
  assert.deepEqual(live.workerPool.map(tier => [tier.priority, tier.provider, tier.model, tier.weight]), [
    [1, 'p', 'a', 3],
    [3, 'r', 'c', 2],
  ])
  assert.deepEqual(live.workerPoolWarnings, [
    { priority: 2, route: 'q/offline', error: 'adapter offline' },
  ])
  // live.worker stays the first healthy tier for legacy callers.
  assert.deepEqual(live.worker, { provider: 'p', model: 'a' })

  await assert.rejects(
    validateLiveConfig(ctx, { workerPool: [{ provider: 'q', model: 'offline', weight: 1 }] }, agent),
    /Không có model Worker nào trong Worker Pool khả dụng.*\/mission models/s,
  )
  await assert.rejects(
    validateLiveConfig(ctx, { workerPool: [{ provider: 'p', model: 'a', weight: 0 }] }, agent),
    /weight = 0/,
  )
})

test('validateLiveConfig keeps the single worker/lead fallback when workerPool is empty', async () => {
  const ctx = context([])
  const configured = await validateLiveConfig(ctx, { worker }, agent)
  assert.equal(configured.workerPoolConfigured, false)
  assert.deepEqual(configured.worker, worker)
  assert.deepEqual(configured.workerPool, [{ ...worker, weight: 1, priority: 1, source: 'worker' }])
  assert.deepEqual(configured.workerPoolWarnings, [])

  const inherited = await validateLiveConfig(ctx, {}, agent)
  assert.deepEqual(inherited.workerPool, [{ ...root, weight: 1, priority: 1, source: 'lead' }])
})

// Integration test using the installed DSH LlmRuntime and an offline adapter in an isolated Cordis context.
test('actual host LlmRuntime validates provider-owned efforts per exact model', async t => {
  const { Context } = await importHostModule('@deepseek-ai/cordis')
  const { LlmRuntime, LlmAdapter } = await importHostModule('@deepseek-ai/dsh-llm')
  const llm = new LlmRuntime(new Context())
  class LocalAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      const info = { provider, id, name: id }
      if (id === 'worker') info.reasoning = { efforts: [{ id: 'vendor-exact', name: 'Exact' }], defaultEffort: 'vendor-exact' }
      return info
    }
  }
  const release = llm.registerAdapter(['p'], new LocalAdapter())
  t.after(() => release())
  const ctx = context([worker, root, validator]); ctx.services.llm = llm
  const selected = { ...worker, reasoningEffort: 'vendor-exact' }
  assert.deepEqual(await validateLiveRoute(ctx, selected, agent), selected)
  assert.deepEqual(await validateLiveRoute(ctx, worker, agent), selected)
  for (const [route, code] of [[{ ...worker, reasoningEffort: 'high' }, 'UNSUPPORTED_REASONING_EFFORT'],
    [{ ...root, reasoningEffort: 'vendor-exact' }, 'UNSUPPORTED_REASONING_EFFORT'], [validator, 'NO_ADAPTER']]) {
    await assert.rejects(validateLiveRoute(ctx, route, agent), error => error.code === code)
  }
})

test('readSubagentModelSelectionSetting and policy helpers expose actionable remediation', async () => {
  const { readSubagentModelSelectionSetting, policyAllowsRoute, policyRemediationHint } = models

  // Absent service / unready / throwing readings degrade to null (advisory path).
  assert.equal(readSubagentModelSelectionSetting({ get: () => undefined }), null)
  assert.equal(readSubagentModelSelectionSetting(null), null)
  assert.equal(readSubagentModelSelectionSetting({ get: () => ({ current: () => { throw new Error('unready') } }) }), null)
  assert.equal(readSubagentModelSelectionSetting({ get: () => ({ current: () => null }) }), null)

  // Profile-level setting is normalized to provider/model pairs only.
  const setting = readSubagentModelSelectionSetting({
    get: () => ({
      current: () => ({
        enabled: true,
        allowedModels: [
          { provider: 'p', model: 'a', extra: 'dropped' },
          { provider: 'q', model: 'b' },
          { provider: 'broken' },
          null,
        ],
      }),
    }),
  })
  assert.deepEqual(setting, { enabled: true, allowedModels: [{ provider: 'p', model: 'a' }, { provider: 'q', model: 'b' }] })

  assert.equal(readSubagentModelSelectionSetting({ get: () => ({ current: () => ({ enabled: false, allowedModels: [] }) }) })
    .enabled, false)

  assert.equal(policyAllowsRoute([{ provider: 'p', model: 'a' }], { provider: 'p', model: 'a', reasoningEffort: 'high' }), true)
  assert.equal(policyAllowsRoute([{ provider: 'p', model: 'a' }], { provider: 'p', model: 'b' }), false)
  assert.equal(policyAllowsRoute([], { provider: 'p', model: 'a' }), false)

  const hint = policyRemediationHint({ allowed: [{ provider: 'p', model: 'a' }] })
  assert.match(hint, /model-selection-settings/)
  assert.match(hint, /allowedModels/)
  assert.match(hint, /p\/a/)
  assert.match(policyRemediationHint({ allowed: [] }), /chưa ghi nhận allowlist/)
})

test('enforceSessionModelPolicy only blocks explicitly configured routes, not inherited ones', async () => {
  const ctx = context([{ provider: 'p', model: 'a' }])
  // Inherited worker/validator (same as Lead session route p/root) stays allowed.
  const inherited = await validateLiveConfig(ctx, { enforceSessionModelPolicy: true }, agent)
  assert.equal(inherited.enforceSessionModelPolicy, true)
  assert.deepEqual(inherited.policyWarnings, [])

  // An explicitly configured route outside the allowlist fails closed.
  await assert.rejects(
    validateLiveConfig(ctx, { worker: { provider: 'z', model: 'x' }, enforceSessionModelPolicy: true }, agent),
    /allowlist của phiên.*allowedModels/s,
  )
  // Advisory mode keeps it usable and records why.
  const advisory = await validateLiveConfig(ctx, { worker: { provider: 'z', model: 'x' } }, agent)
  assert.deepEqual(advisory.worker, { provider: 'z', model: 'x' })
  assert.ok(advisory.policyWarnings.some(entry => entry.role === 'worker' && entry.advisory === true))
})

test('enforceSessionModelPolicy fails closed when no allowlist is recorded, and checks inherited routes', async () => {
  const { readSessionModelPolicyInfo } = models

  // Projection available but no policy event => DSH "parent route only".
  const noPolicyCtx = {
    get(name) {
      if (name === 'llm') return { resolveCallConfig: async route => ({ ...route }), listModels: async () => [] }
      if (name === 'sessionProjections') return { stateOf: () => null }
      return undefined
    },
  }
  assert.deepEqual(readSessionModelPolicyInfo(noPolicyCtx, agent), { available: true, routes: null })
  // Projection service missing => unknowable, never assert.
  assert.deepEqual(readSessionModelPolicyInfo({ get: () => undefined }, agent), { available: false, routes: null })

  // Advisory mode keeps an out-of-session route usable without warnings noise.
  const advisory = await validateLiveConfig(noPolicyCtx, { worker: { provider: 'z', model: 'x' } }, agent)
  assert.deepEqual(advisory.worker, { provider: 'z', model: 'x' })
  assert.deepEqual(advisory.policyWarnings, [])
  assert.equal(advisory.sessionPolicyAvailable, true)

  // Enforcing without a recorded allowlist rejects any non-session child route.
  await assert.rejects(
    validateLiveConfig(noPolicyCtx, { worker: { provider: 'z', model: 'x' }, enforceSessionModelPolicy: true }, agent),
    /chưa ghi nhận allowlist|allowlist model/i,
  )
  // ...but the session's own route is still allowed (no explicit selection).
  const inherited = await validateLiveConfig(noPolicyCtx, { enforceSessionModelPolicy: true }, agent)
  assert.deepEqual(inherited.worker, root)
  assert.deepEqual(inherited.policyWarnings, [])

  // An inherited route from a configured `lead` is an explicit child selection:
  // it differs from the session route and must be checked.
  const withPolicy = context([{ provider: 'p', model: 'a' }])
  await assert.rejects(
    validateLiveConfig(withPolicy, {
      lead: { provider: 'z', model: 'x' },
      enforceSessionModelPolicy: true,
    }, agent),
    /allowlist của phiên|allowedModels/i,
  )
  const advisoryLead = await validateLiveConfig(withPolicy, { lead: { provider: 'z', model: 'x' } }, agent)
  assert.ok(advisoryLead.policyWarnings.some(entry => entry.role === 'validator' && entry.advisory === true))
})

test('planningDepth validates default "auto", accepts "auto" | "deep", and rejects invalid values', () => {
  assert.equal(models.DEFAULT_PLANNING_DEPTH, 'auto')
  assert.deepEqual(models.PLANNING_DEPTH_MODES, ['auto', 'deep'])
  assert.equal(Config({}).planningDepth.get(), 'auto')
  assert.equal(inspectConfig({}).planningDepth, 'auto')
  assert.equal(normalizeConfig({}).planningDepth, 'auto')
  assert.equal(inspectConfig(Config({ planningDepth: 'deep' })).planningDepth, 'deep')
  assert.equal(normalizeConfig(Config({ planningDepth: 'deep' })).planningDepth, 'deep')
  assert.equal(normalizeConfig({ planningDepth: 'auto' }).planningDepth, 'auto')
  for (const bad of ['fast', 'shallow', 1, true]) {
    assert.throws(() => Config({ planningDepth: bad }))
    assert.throws(() => inspectConfig({ planningDepth: bad }), /planningDepth/)
    assert.throws(() => normalizeConfig({ planningDepth: bad }), /planningDepth/)
  }
})

test('0.5.1: planCritic route inheritance, maxPlanCriticRounds (0..5), and planningMcpGroups validation', async () => {
  assert.equal(DEFAULT_MAX_PLAN_CRITIC_ROUNDS, 2) // ADR-0012 default blocking rounds; set 0 to disable blocking Critic
  assert.equal(models.DEFAULT_ACTIVATION_WAIT_TIMEOUT_MS, 120_000)
  assert.equal(normalizeConfig(Config({ activationWaitTimeoutMs: 45_000 })).activationWaitTimeoutMs, 45_000)
  assert.throws(() => Config({ activationWaitTimeoutMs: 9_000 }))
  assert.throws(() => normalizeConfig({ activationWaitTimeoutMs: 700_000 }), /activationWaitTimeoutMs/)
  assert.equal(MIN_PLAN_CRITIC_ROUNDS, 0)
  assert.equal(MAX_PLAN_CRITIC_ROUNDS, 5)
  assert.equal(MAX_PLANNING_MCP_GROUPS, 16)

  for (const rounds of [0, 1, 2, 3, 5]) {
    assert.equal(normalizeConfig(Config({ maxPlanCriticRounds: rounds })).maxPlanCriticRounds, rounds)
  }
  for (const bad of [-1, 6, 1.5, '2', NaN]) {
    assert.throws(() => Config({ maxPlanCriticRounds: bad }))
    assert.throws(() => normalizeConfig({ maxPlanCriticRounds: bad }), /maxPlanCriticRounds/)
  }

  // planningMcpGroups trims, lowercases, deduplicates, and rejects blocked groups + > 16
  assert.deepEqual(
    normalizeConfig({ planningMcpGroups: [' MCP:Custom-Docs ', 'mcp:custom-docs', 'my_search'] }).planningMcpGroups,
    ['mcp:custom-docs', 'my_search'],
  )
  for (const blocked of ['mcp:frida', 'mcp:windows', 'android', 'agency', 'undo', 'restricted']) {
    assert.throws(() => normalizeConfig({ planningMcpGroups: [blocked] }), /blocked|Hard-Denylist|sensitive/i)
  }
  const tooMany = Array.from({ length: 17 }, (_, i) => `mcp:grp${i}`)
  assert.throws(() => normalizeConfig({ planningMcpGroups: tooMany }), /at most 16/i)

  // planCritic inheritance order: explicit -> scrutinyValidator -> validator -> lead
  const criticRoute = { provider: 'p', model: 'critic-1' }
  const scrutinyRoute = { provider: 'p', model: 'scrutiny-1' }
  const ctx = context([worker, validator, criticRoute, scrutinyRoute])
  const liveExplicit = await validateLiveConfig(ctx, { worker, validator, scrutinyValidator: scrutinyRoute, planCritic: criticRoute, maxPlanCriticRounds: 1 }, agent)
  assert.deepEqual(liveExplicit.planCritic, criticRoute)
  assert.equal(liveExplicit.inherited.planCritic, false)

  const liveFromScrutiny = await validateLiveConfig(ctx, { worker, validator, scrutinyValidator: scrutinyRoute }, agent)
  assert.deepEqual(liveFromScrutiny.planCritic, scrutinyRoute)
  assert.equal(liveFromScrutiny.inherited.planCritic, true)

  const liveFromValidator = await validateLiveConfig(ctx, { worker, validator }, agent)
  assert.deepEqual(liveFromValidator.planCritic, validator)
  assert.equal(liveFromValidator.inherited.planCritic, true)
})

test('0.5.1 Group A & B: all global-only Advanced settings validate bounds and stay outside workspace overrides', async () => {
  const { ALLOWED_WORKSPACE_OVERRIDE_KEYS } = await import('../workspace-config.js')
  assert.equal(ALLOWED_WORKSPACE_OVERRIDE_KEYS.length, 29)

  const cases = [
    ['advisorTimeoutMs', 300_000, [59_999, 7_200_001, 0, '300000']],
    ['planCriticTimeoutMs', 300_000, [59_999, 7_200_001, 0, '300000']],
    ['planningResearchTimeoutMs', 420_000, [59_999, 7_200_001, 0]],
    ['stallThresholdIdleMs', 240_000, [29_999, 3_600_001]],
    ['stallThresholdShellMs', 480_000, [59_999, 3_600_001]],
    ['stallThresholdToolMs', 180_000, [29_999, 3_600_001]],
    ['stallRepeatErrorStreak', 8, [1, 21]],
    ['transientMaxRetries', 4, [-1, 6]],
    ['maxMissionTasks', 24, [0, 65]],
    ['maxMilestones', 48, [0, 65]],
    ['maxAssertions', 300, [0, 513]],
    ['planQualityMinDescStandard', 0, [-1, 501]],
    ['planQualityMinDescDeep', 200, [-1, 501]],
    ['maxResearchAgents', 2, [0, 4]],
    ['maxResearchSummaryChars', 10_000, [999, 24_001]],
    ['maxPersonaChars', 12_000, [999, 24_001]],
    ['maxSkillChars', 9_000, [999, 24_001]],
    ['maxDispatchPromptChars', 100_000, [15_999, 200_001]],
    ['maxWarmRetryContextChars', 16_000, [999, 32_001]],
    ['missionGoalMaxRounds', 100, [4, 201]],
  ]

  const customCfg = { worker, validator }
  for (const [key, validVal, badVals] of cases) {
    assert.equal(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes(key), false, `${key} must be Global-only`)
    customCfg[key] = validVal
    assert.equal(normalizeConfig(Config({ [key]: validVal }))[key], validVal)
    for (const bad of badVals) {
      assert.throws(() => Config({ [key]: bad }), `${key}=${bad} should reject in Config`)
      assert.throws(() => normalizeConfig({ [key]: bad }), new RegExp(key))
    }
  }

  const live = await validateLiveConfig(context([worker, validator]), customCfg, agent)
  for (const [key, validVal] of cases) {
    assert.equal(live[key], validVal)
  }
})

test('validateLiveConfig skips offline planCritic when disabled and falls back with warning when enabled', async () => {
  const brokenCritic = { provider: 'p', model: 'offline-critic' }
  const scrutinyRoute = { provider: 'q', model: 'scrutiny-ok' }
  const resolveWithOfflineCritic = async route => {
    if (route.model === brokenCritic.model) {
      throw new Error('model offline')
    }
    return route
  }

  // 1. planCriticMode = 'off' skips resolving broken planCritic route completely
  const disabledLive = await validateLiveConfig(
    context([worker, validator, scrutinyRoute], resolveWithOfflineCritic),
    { worker, validator, scrutinyValidator: scrutinyRoute, planCritic: brokenCritic, maxPlanCriticRounds: 0, planCriticMode: 'off' },
    agent,
  )
  assert.deepEqual(disabledLive.planCritic, scrutinyRoute)
  assert.equal(disabledLive.inherited.planCritic, true)
  assert.equal(disabledLive.policyWarnings.some(w => w.role === 'planCritic'), false)

  // 2. Advisory (enabled) warns and falls back cleanly when planCritic route is offline
  const fallbackLive = await validateLiveConfig(
    context([worker, validator, scrutinyRoute], resolveWithOfflineCritic),
    { worker, validator, scrutinyValidator: scrutinyRoute, planCritic: brokenCritic, maxPlanCriticRounds: 2, planCriticMode: 'advisory' },
    agent,
  )
  assert.deepEqual(fallbackLive.planCritic, scrutinyRoute)
  assert.equal(fallbackLive.inherited.planCritic, true)
  assert.equal(fallbackLive.policyWarnings.some(w => w.role === 'planCritic' && w.advisory === true), true)
})

test('ADR-0014 workerSoftWrapUpLeadMs validates bounds, sanitizes permissively, overrides per workspace, and computes soft wrap-up deadlines', async () => {
  const { validateWorkspaceOverrides, mergeWorkspaceConfig } = await import('../workspace-config.js')
  assert.equal(normalizeConfig({}).workerSoftWrapUpLeadMs, 240_000)
  assert.equal(normalizeConfig(Config({})).workerSoftWrapUpLeadMs, 240_000)
  assert.equal(normalizeConfig(Config({ workerSoftWrapUpLeadMs: 0 })).workerSoftWrapUpLeadMs, 0)
  assert.equal(normalizeConfig(Config({ workerSoftWrapUpLeadMs: 30_000 })).workerSoftWrapUpLeadMs, 30_000)
  assert.equal(normalizeConfig(Config({ workerSoftWrapUpLeadMs: 600_000 })).workerSoftWrapUpLeadMs, 600_000)
  for (const bad of [29_999, 600_001, -1, 120.5, '240000']) {
    assert.throws(() => Config({ workerSoftWrapUpLeadMs: bad }))
    assert.throws(() => normalizeConfig({ workerSoftWrapUpLeadMs: bad }), /workerSoftWrapUpLeadMs/)
  }

  assert.equal(sanitizeWorkerSoftWrapUpLeadMs(0), 0)
  assert.equal(sanitizeWorkerSoftWrapUpLeadMs(5_000), 30_000)
  assert.equal(sanitizeWorkerSoftWrapUpLeadMs(900_000), 600_000)
  assert.equal(sanitizeWorkerSoftWrapUpLeadMs(-50), 240_000)

  assert.equal(computeWorkerSoftWrapUpAtMs(0, 240_000), null)
  assert.equal(computeWorkerSoftWrapUpAtMs(1_200_000, 240_000), 960_000)
  assert.equal(computeWorkerSoftWrapUpAtMs(600_000, 240_000), 360_000)
  assert.equal(computeWorkerSoftWrapUpAtMs(1_800_000, 240_000), 1_440_000)
  assert.equal(computeWorkerSoftWrapUpAtMs(1_200_000, 0), null)
  assert.equal(computeWorkerSoftWrapUpAtMs(240_000, 240_000), 192_000)
  assert.equal(computeWorkerSoftWrapUpAtMs(200_000, 240_000), 160_000)

  const wsValid = validateWorkspaceOverrides({ workerSoftWrapUpLeadMs: 180_000 })
  assert.equal(wsValid.workerSoftWrapUpLeadMs, 180_000)
  const merged = mergeWorkspaceConfig({ workerSoftWrapUpLeadMs: 240_000 }, { workerSoftWrapUpLeadMs: 120_000 })
  assert.equal(merged.workerSoftWrapUpLeadMs, 120_000)
})

test('ADR-0014 advisor* canonical fields normalize cleanly and fall back transparently to legacy planCritic* keys', async () => {
  const { readHostConfigSnapshot } = await import('../host-adapter.js')
  const { validateWorkspaceOverrides, mergeWorkspaceConfig } = await import('../workspace-config.js')
  const advisorRoute = { provider: 'p', model: 'advisor-2', reasoningEffort: 'high' }
  const criticRoute = { provider: 'q', model: 'legacy-critic-1' }

  // 1. Legacy planCritic* only via plain object, Schemastery Config, and readHostConfigSnapshot
  const fromLegacyPlain = normalizeConfig({
    planCritic: criticRoute,
    planCriticMode: 'advisory',
    maxPlanCriticRounds: 4,
    planCriticTimeoutMs: 180_000,
  })
  assert.deepEqual(fromLegacyPlain.advisor, criticRoute)
  assert.deepEqual(fromLegacyPlain.planCritic, criticRoute)
  assert.equal(fromLegacyPlain.advisorMode, 'advisory')
  assert.equal(fromLegacyPlain.planCriticMode, 'advisory')
  assert.equal(fromLegacyPlain.maxAdvisorRounds, 4)
  assert.equal(fromLegacyPlain.maxPlanCriticRounds, 4)
  assert.equal(fromLegacyPlain.advisorTimeoutMs, 180_000)
  assert.equal(fromLegacyPlain.planCriticTimeoutMs, 180_000)
  assert.equal(fromLegacyPlain.advisorLenses, 'auto')

  const legacySchema = Config({
    planCritic: criticRoute,
    planCriticMode: 'on_demand',
    maxPlanCriticRounds: 0,
    planCriticTimeoutMs: 120_000,
  })
  const fromLegacySchema = readHostConfigSnapshot(legacySchema, inspectConfig)
  assert.deepEqual(fromLegacySchema.advisor, criticRoute)
  assert.equal(fromLegacySchema.advisorMode, 'on_demand')
  assert.equal(fromLegacySchema.maxAdvisorRounds, 0)
  assert.equal(fromLegacySchema.advisorTimeoutMs, 120_000)

  // 2. Canonical advisor* takes precedence over legacy planCritic* when both present
  const canonicalWins = normalizeConfig({
    advisor: advisorRoute,
    planCritic: criticRoute,
    advisorMode: 'blocking',
    planCriticMode: 'off',
    maxAdvisorRounds: 3,
    maxPlanCriticRounds: 0,
    advisorTimeoutMs: 360_000,
    planCriticTimeoutMs: 90_000,
    advisorLenses: ['Security', 'technical', 'architecture', 'security'],
  })
  assert.deepEqual(canonicalWins.advisor, advisorRoute)
  assert.deepEqual(canonicalWins.planCritic, advisorRoute)
  assert.equal(canonicalWins.advisorMode, 'blocking')
  assert.equal(canonicalWins.maxAdvisorRounds, 3)
  assert.equal(canonicalWins.advisorTimeoutMs, 360_000)
  assert.deepEqual(canonicalWins.advisorLenses, ['security', 'technical'])
  assert.equal(computePlanningBudgetMs(canonicalWins, { deepPlanning: true }), 300_000 + 360_000 * 3)

  // 3. advisorLenses supports canonical 4 lenses, maps legacy aliases, and rejects unknown lenses
  assert.deepEqual(models.ADVISOR_LENSES, ['technical', 'delivery', 'security', 'domain'])
  assert.deepEqual(readAdvisorLenses('auto'), 'auto')
  assert.deepEqual(readAdvisorLenses(['technical', 'delivery', 'domain', 'security']), ['technical', 'delivery', 'domain', 'security'])
  assert.deepEqual(readAdvisorLenses(['architecture', 'feasibility', 'scope', 'testability']), ['technical', 'delivery'])
  assert.throws(() => normalizeConfig({ advisorLenses: ['unknown-lens'] }), /advisorLenses/)

  // 4. Workspace overrides sync paired advisor* <-> planCritic* keys cleanly
  const wsMergedFromLegacy = mergeWorkspaceConfig(
    { advisorMode: 'blocking', maxAdvisorRounds: 2, advisor: advisorRoute },
    { planCriticMode: 'advisory', maxPlanCriticRounds: 1, planCritic: {} },
  )
  assert.equal(wsMergedFromLegacy.advisorMode, 'advisory')
  assert.equal(wsMergedFromLegacy.maxAdvisorRounds, 1)
  assert.deepEqual(wsMergedFromLegacy.advisor, {})

  const wsMergedCanonical = mergeWorkspaceConfig(
    { planCriticMode: 'advisory', maxPlanCriticRounds: 4 },
    { advisorMode: 'off', maxAdvisorRounds: 0, advisorLenses: ['testability', 'scope', 'delivery'] },
  )
  assert.equal(wsMergedCanonical.advisorMode, 'off')
  assert.equal(wsMergedCanonical.planCriticMode, 'off')
  assert.equal(wsMergedCanonical.maxPlanCriticRounds, 0)
  assert.deepEqual(wsMergedCanonical.advisorLenses, ['delivery'])

  assert.throws(() => validateWorkspaceOverrides({ advisorTimeoutMs: 120_000 }), /not allowed/)
})

test('ADR-0014 gateCommands and gate_commands validate strings/objects, workspace overrides, and optional auto-detect fallback', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const {
    validateWorkspaceOverrides,
    mergeWorkspaceConfig,
    detectWorkspaceGateCommands,
    resolveWorkspaceGateCommands,
  } = await import('../workspace-config.js')

  const strCfg = normalizeConfig(Config({ gateCommands: ['  npm test  ', 'npm run check:client', 'npm test'] }))
  assert.deepEqual(strCfg.gateCommands, ['npm test', 'npm run check:client'])

  const snakeCfg = normalizeConfig({ gate_commands: [{ command: 'node --test', label: 'Unit', timeoutMs: 60_000, required: true }] })
  assert.deepEqual(snakeCfg.gateCommands, [{ command: 'node --test', label: 'Unit', timeoutMs: 60_000, required: true }])
  assert.deepEqual(normalizeGateCommands(snakeCfg.gateCommands), [{
    command: 'node --test',
    label: 'Unit',
    timeoutMs: 60_000,
    cwd: null,
    required: true,
  }])

  assert.throws(() => readGateCommands(['']), /gateCommands/)
  assert.throws(() => readGateCommands(['npm test\nrm -rf /']), /gateCommands/)
  assert.throws(() => readGateCommands([{ command: 'npm test', timeoutMs: 100 }]), /timeoutMs/)

  const wsSnake = validateWorkspaceOverrides({ gate_commands: ['npm test'] })
  assert.deepEqual(wsSnake, { gateCommands: ['npm test'] })
  const wsMerged = mergeWorkspaceConfig({ gateCommands: ['npm test'] }, { gateCommands: ['pnpm test'] })
  assert.deepEqual(wsMerged.gateCommands, ['pnpm test'])

  const dir = mkdtempSync(join(tmpdir(), 'mp-gate-detect-'))
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'demo',
      scripts: { typecheck: 'tsc --noEmit', test: 'node --test' },
    }), 'utf8')
    const detected = detectWorkspaceGateCommands(dir)
    assert.deepEqual(detected.map(d => d.command), ['npm run typecheck', 'npm test'])

    const fromAuto = resolveWorkspaceGateCommands({ gateCommands: [] }, dir)
    assert.equal(fromAuto.source, 'auto-detected')
    assert.deepEqual(fromAuto.commands.map(d => d.command), ['npm run typecheck', 'npm test'])

    const fromExplicit = resolveWorkspaceGateCommands({ gateCommands: ['npm run custom'] }, dir)
    assert.equal(fromExplicit.source, 'configured')
    assert.deepEqual(fromExplicit.commands.map(d => d.command), ['npm run custom'])

    const disabledAuto = resolveWorkspaceGateCommands({ gateCommands: [] }, dir, { autoDetect: false })
    assert.equal(disabledAuto.source, 'none')
    assert.deepEqual(disabledAuto.commands, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
