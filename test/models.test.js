import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import {
  Config,
  DEFAULT_WORKERS,
  assertChildRouteAllowed,
  ensureMissionRoutes,
  inspectConfig,
  normalizeConfig,
  validateLiveConfig,
  validateLiveRoute,
} from '../models.js'

const root = { provider: 'p', model: 'root' }
const worker = { provider: 'p', model: 'worker' }
const validator = { provider: 'q', model: 'judge' }
const config = { worker, validator }
const agent = { options: {}, session: { requestHeader: () => ({ config: root }) } }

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

test('actual DSH schema exposes editable volatile role objects with safe defaults and inheritance', () => {
  const value = Config({})
  for (const key of ['lead', 'worker', 'validator']) {
    assert.equal(Config.dict[key].meta.volatile, true)
    assert.deepEqual(Object.keys(Config.dict[key].dict), ['provider', 'model', 'reasoningEffort'])
    assert.deepEqual(value[key].get(), {})
  }
  assert.equal(Config.dict.maxWorkers.meta.volatile, true)
  assert.equal(DEFAULT_WORKERS, 2)
  assert.deepEqual(inspectConfig(value), { lead: {}, worker: {}, validator: {}, maxWorkers: 2 })
  assert.deepEqual(normalizeConfig(value), { lead: undefined, worker: undefined, validator: undefined, maxWorkers: 2 })
  assert.deepEqual(normalizeConfig(Config(config)), { lead: undefined, worker, validator, maxWorkers: 2 })
})

test('worker bound is a true integer range in both schema and execution', () => {
  for (const count of [1, 5, 8]) assert.equal(normalizeConfig(Config({ ...config, maxWorkers: count })).maxWorkers, count)
  for (const count of [0, 9, -1, 2.1, '2', NaN, Infinity]) {
    assert.throws(() => Config({ maxWorkers: count }))
    assert.throws(() => normalizeConfig({ ...config, maxWorkers: count }), /maxWorkers/)
  }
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
  assert.deepEqual(inherited.inherited, { lead: true, worker: true, validator: true })
  assert.equal(inherited.leadNeedsSwitch, false)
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

test('Mission Pilot routes validate against live LLM runtime even when frozen session allowlist differs', async () => {
  // Policy helper still enforces strict matching when invoked directly.
  assert.throws(() => assertChildRouteAllowed([worker], root, validator), /not allowed/)
  // Mission Pilot validates via llm.resolveCallConfig without getting blocked by a stale session policy.
  const ctx = context([worker])
  const live = await validateLiveConfig(ctx, config, agent)
  assert.deepEqual(live.worker, worker)
  assert.deepEqual(live.validator, validator)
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

// Integration test using the installed DSH LlmRuntime and an offline adapter in an isolated Cordis context.
test('actual host LlmRuntime validates provider-owned efforts per exact model', async t => {
  const r = createRequire(import.meta.url)
  const host = name => import(pathToFileURL(r.resolve(name, process.env.DSH_INSTALL_DIR ? { paths: [process.env.DSH_INSTALL_DIR] } : undefined)))
  const { Context } = await host('@deepseek-ai/cordis')
  const { LlmRuntime, LlmAdapter } = await host('@deepseek-ai/dsh-llm')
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
