import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { apply, ROUTE_POLICY_ROUTE, ARTIFACT_ROUTE, LIVE_ACTIVITY_ROUTE, WORKSPACE_CONFIG_ROUTE } = await import('../index.js')

/**
 * Minimal Cordis-shaped context that runs every `inject` callback immediately
 * and exposes the same services through `get` and property access (index.js uses
 * both), so the registered fetch routes can be exercised directly.
 */
function harness({ allowlist = null, session = null, setting = null } = {}) {
  const routes = []
  const projections = { stateOf: () => allowlist }
  const services = {
    connection: {
      fetch: {
        register(definition) {
          routes.push(definition)
          return () => { definition.disposed = true }
        },
      },
    },
    sessions: {
      list: { getSnapshot: () => ({ byId: { s1: { id: 's1' } } }) },
      get: id => (id === 's1' ? session : undefined),
    },
    sessionProjections: projections,
    subagentModelSelection: { current: () => setting },
    settings: { configure: () => () => {} },
    commands: { register: () => () => {} },
    tools: { register: () => () => {}, guard: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
  }
  const view = {
    ...services,
    get: name => services[name],
    fiber: {},
    logger: { warn() {} },
    effect: callback => {
      const disposer = callback()
      return () => { try { disposer?.() } catch { /* late */ } }
    },
    on: () => () => {},
    inject(_deps, callback) { callback(view) },
  }
  apply(view, { lead: {}, worker: {}, validator: {}, maxWorkers: 2 })
  return { routes, services, view }
}

function jsonRequest(body) {
  return { json: async () => body }
}

test('route-policy probe reports profile setting and the session allowlist separately', async () => {
  const session = { id: 's1', requestHeader: () => ({ config: { provider: 'codex', model: 'gpt-6.1-terra' } }) }
  const h = harness({
    allowlist: [{ provider: 'codex', model: 'gpt-6.1-terra' }],
    session,
    setting: { enabled: true, allowedModels: [{ provider: 'codex', model: 'gpt-6.1-terra' }, { provider: 'z', model: 'x' }] },
  })
  assert.equal(ROUTE_POLICY_ROUTE, '/api/mission-pilot/route-policy')
  const route = h.routes.find(entry => entry.path === ROUTE_POLICY_ROUTE)
  assert.ok(route, 'route-policy endpoint must be registered')
  assert.deepEqual(route.methods, ['POST'])

  const response = await route.fetch(jsonRequest({ sessionId: 's1' }))
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.value.sessionPolicy, [{ provider: 'codex', model: 'gpt-6.1-terra' }])
  assert.deepEqual(payload.value.sessionRoute, { provider: 'codex', model: 'gpt-6.1-terra' })
  assert.deepEqual(payload.value.setting.allowedModels.map(entry => `${entry.provider}/${entry.model}`), [
    'codex/gpt-6.1-terra',
    'z/x',
  ])
})

test('route-policy probe survives missing session, unknown body shape, and absent services', async () => {
  const h = harness({ allowlist: null, session: null, setting: null })
  const route = h.routes.find(entry => entry.path === ROUTE_POLICY_ROUTE)
  assert.ok(route)

  // Unknown / missing session id must not throw; it simply reports no session policy.
  for (const body of [{ sessionId: 'nope' }, {}, null]) {
    const response = await route.fetch({ json: async () => body })
    const payload = await response.json()
    assert.equal(payload.ok, true)
    assert.equal(payload.value.sessionPolicy, null)
    assert.equal(payload.value.sessionId, body?.sessionId === 'nope' ? 'nope' : null)
  }

  // A malformed JSON body is tolerated (body -> {}).
  const broken = await route.fetch({ json: async () => { throw new Error('bad json') } })
  const brokenPayload = await broken.json()
  assert.equal(brokenPayload.ok, true)
  assert.equal(brokenPayload.value.sessionPolicy, null)
})

test('artifact route registration is separate from the policy probe', () => {
  const h = harness()
  const paths = h.routes.map(entry => entry.path).sort()
  assert.deepEqual(paths, [ARTIFACT_ROUTE, LIVE_ACTIVITY_ROUTE, ROUTE_POLICY_ROUTE, WORKSPACE_CONFIG_ROUTE].sort())
  for (const route of h.routes) {
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
  }
})
