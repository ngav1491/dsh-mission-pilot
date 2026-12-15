import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { apply, MISSION_PROJECTION_KEY } = await import('../index.js')
const {
  MISSION_ADVISE_PLAN,
  MISSION_CRITIC_PLAN,
  MISSION_PROPOSE_PLAN,
  MISSION_DISPATCH,
  MISSION_INTEGRATE,
  MISSION_VALIDATE,
  MISSION_ADD_FIX_TASKS,
  MISSION_COMPLETE,
  MISSION_GIT_INSPECT,
  MISSION_FS_INSPECT,
  MISSION_INSPECT_ARTIFACT,
  MISSION_CATALOG_SEARCH,
  MISSION_PLANNING_RESEARCH,
  MISSION_GRANT_CAPABILITIES,
  MISSION_WORKER_ESCALATE,
  MAX_MISSION_TASKS,
} = await import('../tools.js')

const route = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }

/**
 * Cordis-faithful mock Context supporting deferred `ctx.inject(deps, cb)`:
 * callbacks run immediately only if all deps are present; otherwise they wait
 * until `provide(dep, service)` supplies the missing dependency.
 */
function harness({ initialServices = ['tools', 'systemPrompt', 'sessionProjections', 'settings'] } = {}) {
  const commands = []
  const listeners = []
  const effects = []
  const injected = []
  const configured = []
  const tools = []
  const guards = []
  const sections = []
  const contexts = []
  const projections = []
  const pendingInjections = []

  const available = new Set(initialServices)

  const makeServiceView = () => ({
    effect(cb, label) {
      const disposer = cb()
      effects.push({ disposer, label })
      return disposer
    },
    tools: {
      register(def, opts) {
        tools.push({ def, opts })
        return () => { def.disposed = true }
      },
      guard(fn) {
        guards.push({ fn, disposed: false })
        const entry = guards.at(-1)
        return () => { entry.disposed = true }
      },
    },
    systemPrompt: {
      section(entry) {
        sections.push(entry)
        return () => { entry.disposed = true }
      },
      context(entry) {
        contexts.push(entry)
        return () => { entry.disposed = true }
      },
    },
    sessionProjections: {
      register(def) {
        const entry = { def, disposed: false }
        projections.push(entry)
        const dispose = () => { entry.disposed = true }
        return Object.assign(dispose, Promise.resolve({ dispose }))
      },
    },
    settings: {
      configure(policy, owner) {
        configured.push({ policy, owner })
        return () => { configured.at(-1).disposed = true }
      },
    },
  })

  const tryRunInjection = item => {
    if (item.ran) return
    if (!item.deps.every(dep => available.has(dep))) return
    item.ran = true
    item.callback(makeServiceView())
  }

  const ctx = {
    fiber: {},
    commands: {
      register(definition) {
        commands.push(definition)
        return () => { definition.disposed = true }
      },
    },
    effect(callback, label) {
      const disposer = callback()
      effects.push({ disposer, label })
      return disposer
    },
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
    inject(dependencies, callback) {
      injected.push(dependencies)
      const item = { deps: dependencies, callback, ran: false }
      pendingInjections.push(item)
      tryRunInjection(item)
    },
    get() { return undefined },
    logger: { warn() {} },
  }

  function provide(dep) {
    available.add(dep)
    for (const item of pendingInjections) tryRunInjection(item)
  }

  return {
    ctx,
    provide,
    commands,
    listeners,
    effects,
    injected,
    configured,
    tools,
    guards,
    sections,
    contexts,
    projections,
  }
}

const config = { lead: {}, worker: { ...route }, validator: { ...route }, maxWorkers: 2 }

test('apply registers /mission, orchestration tools, guard, projection, policy order 9800, settings opt-out, and cleans up', async () => {
  const h = harness()
  apply(h.ctx, config)

  assert.equal(h.commands.length, 1)
  assert.equal(h.commands[0].name, 'mission')
  assert.equal(typeof h.commands[0].handler, 'function')

  assert.ok(h.listeners.some(entry => entry.event === 'agent/created'))
  assert.ok(h.listeners.some(entry => entry.event === 'agent/disposed'))
  assert.ok(h.listeners.some(entry => entry.event === 'goal/changed'))
  assert.ok(h.listeners.some(entry => entry.event === 'subagent/end'))

  assert.deepEqual(h.injected, [
    ['tools', 'systemPrompt'],
    ['sessionProjections'],
    ['settings'],
    ['connection', 'sessions'],
    ['connection', 'sessions', 'sessionProjections'],
  ])
  assert.deepEqual(h.tools.map(t => t.def.name), [
    MISSION_ADVISE_PLAN,
    MISSION_CRITIC_PLAN,
    MISSION_PROPOSE_PLAN,
    MISSION_DISPATCH,
    MISSION_INTEGRATE,
    MISSION_VALIDATE,
    MISSION_ADD_FIX_TASKS,
    MISSION_COMPLETE,
    MISSION_GIT_INSPECT,
    MISSION_FS_INSPECT,
    MISSION_INSPECT_ARTIFACT,
    MISSION_CATALOG_SEARCH,
    MISSION_PLANNING_RESEARCH,
    MISSION_GRANT_CAPABILITIES,
    MISSION_WORKER_ESCALATE,
  ])
  assert.equal(h.guards.length, 1)

  // OPT-04: mission:policy must sit at order 9800 to preserve prefix cache.
  assert.deepEqual(h.sections.map(s => s.name), ['mission:policy'])
  assert.equal(h.sections[0].order, 9800)
  assert.equal(h.sections[0].interpolate, false)
  assert.deepEqual(h.contexts.map(c => c.name), ['mission:state'])
  assert.equal(h.contexts[0].interpolate, false)

  // OPT-07: session projection registered under 'mission'.
  assert.equal(h.projections.length, 1)
  assert.equal(h.projections[0].def.key, MISSION_PROJECTION_KEY)

  // OPT-08: timeoutMs set on dispatch & validate, omitted on interactive propose & complete.
  const byName = new Map(h.tools.map(t => [t.def.name, t.def]))
  assert.equal(byName.get(MISSION_PROPOSE_PLAN).timeoutMs, undefined)
  assert.equal(byName.get(MISSION_COMPLETE).timeoutMs, undefined)
  assert.equal(byName.get(MISSION_DISPATCH).timeoutMs, 120_000)
  assert.equal(byName.get(MISSION_INTEGRATE).timeoutMs, 240_000)
  assert.equal(byName.get(MISSION_VALIDATE).timeoutMs, 120_000)

  assert.deepEqual(h.configured[0].policy, { auto: false })
  assert.equal(h.configured[0].owner, h.ctx.fiber)

  for (const { disposer } of [...h.effects].reverse()) await disposer?.()
  assert.equal(h.commands[0].disposed, true)
  assert.ok(h.tools.every(t => t.def.disposed === true))
  assert.equal(h.guards[0].disposed, true)
  assert.equal(h.sections[0].disposed, true)
  assert.equal(h.contexts[0].disposed, true)
  assert.equal(h.projections[0].disposed, true)
})

test('Cordis ctx.inject defers optional settings and sessionProjections without blocking command/tool registration', () => {
  const h = harness({ initialServices: ['tools', 'systemPrompt'] })
  apply(h.ctx, config)

  assert.equal(h.commands.length, 1)
  assert.equal(h.tools.length, 15)
  assert.equal(h.configured.length, 0)
  assert.equal(h.projections.length, 0)

  // Later arrival of optional services fires deferred callbacks cleanly.
  h.provide('sessionProjections')
  assert.equal(h.projections.length, 1)
  assert.equal(h.configured.length, 0)

  h.provide('settings')
  assert.equal(h.configured.length, 1)
  assert.deepEqual(h.configured[0].policy, { auto: false })
})

test('T-03: tools.js presentCall and presentResult render safely for all 6 Mission tools', () => {
  assert.equal(MAX_MISSION_TASKS, 16)
  const h = harness()
  apply(h.ctx, config)
  const byName = new Map(h.tools.map(t => [t.def.name, t.def]))

  // mission_propose_plan
  const propose = byName.get(MISSION_PROPOSE_PLAN)
  const proposeCall = propose.presentCall({
    title: 'Kiểm toán API',
    summary: 'Chia 2 gói',
    tasks: [
      { id: 't1', subject: 'S1', description: 'D1', mode: 'readonly' },
      { id: 't2', subject: 'S2', description: 'D2', write_scopes: ['src/a.js'] },
    ],
  })
  assert.equal(proposeCall.card, 'generic')
  assert.match(proposeCall.title, /Kiểm toán API/)
  // The call card must carry the full plan (mirrors DSH's `exit_plan_mode`), so the
  // user can read it even when the sidebar plan preview is unavailable.
  assert.match(proposeCall.content[0].text, /^\| `t1` \| `M1` \| S1 \| readonly \|/m)
  assert.match(proposeCall.content[0].text, /^\| `t2` \| `M1` \| S2 \| worktree \|/m)
  assert.match(proposeCall.content[0].text, /#### `t1` — S1/)
  assert.match(proposeCall.content[0].text, /#### `t2` — S2/)

  // defineTool safely returns undefined (fallback to generic UI card) when args fail schema validation.
  assert.equal(propose.presentCall({}), undefined)

  const proposeOk = propose.presentResult({
    title: 'Kiểm toán API',
    summary: 'Chia 2 gói',
    tasks: [{ id: 't1', subject: 'S1', description: 'D1' }],
  }, { isError: false, content: [{ type: 'text', text: 'OK' }] })
  assert.equal(proposeOk.title, 'Duyệt kế hoạch Mission')
  const proposeErr = propose.presentResult({
    title: 'Kiểm toán API',
    summary: 'Chia 2 gói',
    tasks: [{ id: 't1', subject: 'S1', description: 'D1' }],
  }, { isError: true, content: [{ type: 'text', text: 'Fail' }] })
  assert.match(proposeErr.title, /Lỗi/)

  // mission_dispatch
  const disp = byName.get(MISSION_DISPATCH)
  const dispAll = disp.presentCall({})
  assert.match(dispAll.title, /sẵn sàng/)
  const dispScoped = disp.presentCall({ task_ids: ['t1', 't2'], limit: 3 })
  assert.match(dispScoped.title, /t1, t2/)
  assert.match(dispScoped.title, /giới hạn 3/)
  assert.equal(disp.presentResult({}, { isError: false, content: [] }).card, 'generic')
  assert.match(disp.presentResult({}, { isError: true, content: [] }).title, /Lỗi/)

  // mission_integrate
  const integ = byName.get(MISSION_INTEGRATE)
  assert.match(integ.presentCall({}).title, /Tích hợp/)
  assert.match(integ.presentCall({ task_ids: ['t1'] }).title, /t1/)
  assert.equal(integ.presentResult({}, { isError: false, content: [] }).card, 'generic')
  assert.match(integ.presentResult({}, { isError: true, content: [] }).title, /Lỗi/)

  // mission_validate
  const val = byName.get(MISSION_VALIDATE)
  assert.match(val.presentCall({}).title, /độc lập/)
  assert.match(val.presentCall({ report_path: '/tmp/r.md' }).title, /\/tmp\/r\.md/)
  assert.equal(val.presentResult({}, { isError: false, content: [] }).card, 'generic')
  assert.match(val.presentResult({}, { isError: true, content: [] }).title, /Lỗi/)

  // mission_complete
  const comp = byName.get(MISSION_COMPLETE)
  assert.match(comp.presentCall({ summary: 'done' }).title, /Seal/)
  assert.equal(comp.presentResult({ summary: 'done' }, { isError: false, content: [] }).card, 'generic')
  assert.match(comp.presentResult({ summary: 'done' }, { isError: true, content: [] }).title, /Lỗi/)

  // mission_git_inspect
  const gitInspect = byName.get(MISSION_GIT_INSPECT)
  assert.match(gitInspect.presentCall({ op: 'status', target: 'integration' }).title, /status/)
  assert.equal(gitInspect.presentResult({ op: 'status' }, { isError: false, content: [] }).card, 'generic')
  assert.match(gitInspect.presentResult({ op: 'status' }, { isError: true, content: [] }).title, /Lỗi/)

  // mission_inspect_artifact
  const inspectArtifact = byName.get(MISSION_INSPECT_ARTIFACT)
  assert.match(inspectArtifact.presentCall({ kind: 'plan_version', name: 'plan-v1.md' }).title, /plan_version/)
  assert.equal(inspectArtifact.presentResult({ kind: 'plan' }, { isError: false, content: [] }).card, 'generic')
  assert.match(inspectArtifact.presentResult({ kind: 'plan' }, { isError: true, content: [] }).title, /Lỗi/)

  // mission_catalog_search
  const catalogSearch = byName.get(MISSION_CATALOG_SEARCH)
  assert.match(catalogSearch.presentCall({ type: 'agency', query: 'backend' }).title, /backend/)
  assert.equal(catalogSearch.presentResult({ type: 'all' }, { isError: false, content: [] }).card, 'generic')
  assert.match(catalogSearch.presentResult({ type: 'all' }, { isError: true, content: [] }).title, /Lỗi/)

  // mission_planning_research
  const planningResearch = byName.get(MISSION_PLANNING_RESEARCH)
  assert.match(planningResearch.presentCall({ agents: [{ role: 'capability_curator', focus: 'pick tools' }] }).title, /capability_curator/)
  assert.equal(planningResearch.presentResult({ agents: [{ role: 'capability_curator', focus: 'x' }] }, { isError: false, content: [] }).card, 'generic')
  assert.match(planningResearch.presentResult({ agents: [{ role: 'capability_curator', focus: 'x' }] }, { isError: true, content: [] }).title, /Lỗi/)

  // mission_grant_capabilities
  const grantCaps = byName.get(MISSION_GRANT_CAPABILITIES)
  assert.match(grantCaps.presentCall({ target: 'lead', reason: 'need web' }).title, /lead/)
  assert.equal(grantCaps.presentResult({ target: 'lead', reason: 'x' }, { isError: false, content: [] }).card, 'generic')
  assert.match(grantCaps.presentResult({ target: 'lead', reason: 'x' }, { isError: true, content: [] }).title, /Lỗi/)

  // mission_worker_escalate
  const workerEscalate = byName.get(MISSION_WORKER_ESCALATE)
  assert.match(workerEscalate.presentCall({ reason_code: 'needs_scope', summary: 'Need extra file scope.' }).title, /needs_scope/)
  assert.equal(workerEscalate.presentResult({ reason_code: 'needs_scope', summary: 'Need extra file scope.' }, { isError: false, content: [] }).card, 'generic')
  assert.match(workerEscalate.presentResult({ reason_code: 'needs_scope', summary: 'Need extra file scope.' }, { isError: true, content: [] }).title, /Lỗi/)
})
