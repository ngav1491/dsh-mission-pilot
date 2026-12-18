import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import vm from 'node:vm'

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Lightweight, synchronous React + Hooks test runtime for Node tests.
 * Supports useState, useRef, useMemo, useCallback, useEffect (with cleanup),
 * useSyncExternalStore, and recursive tree rendering of functional components.
 */
function createReactHarness() {
  const states = new Map()
  let currentPath = null
  let hookIndex = 0
  let activePaths = new Set()
  const pendingEffects = []

  function getSlot(path) {
    let slot = states.get(path)
    if (!slot) {
      slot = { hooks: [], cleanups: new Map() }
      states.set(path, slot)
    }
    return slot
  }

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i++) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  const React = {
    createElement(type, props, ...children) {
      const flat = []
      const push = item => {
        if (Array.isArray(item)) item.forEach(push)
        else if (item !== null && item !== undefined && item !== false && item !== true) flat.push(item)
      }
      children.forEach(push)
      return { type, props: props || {}, children: flat }
    },
    useState(initial) {
      const path = currentPath
      const slot = getSlot(path)
      const idx = hookIndex++
      if (idx >= slot.hooks.length) {
        slot.hooks[idx] = typeof initial === 'function' ? initial() : initial
      }
      const setState = next => {
        const prev = slot.hooks[idx]
        const value = typeof next === 'function' ? next(prev) : next
        slot.hooks[idx] = value
      }
      return [slot.hooks[idx], setState]
    },
    useRef(initial) {
      const slot = getSlot(currentPath)
      const idx = hookIndex++
      if (idx >= slot.hooks.length) slot.hooks[idx] = { current: initial }
      return slot.hooks[idx]
    },
    useMemo(factory, deps) {
      const slot = getSlot(currentPath)
      const idx = hookIndex++
      if (idx >= slot.hooks.length || depsChanged(slot.hooks[idx].deps, deps)) {
        slot.hooks[idx] = { value: factory(), deps }
      }
      return slot.hooks[idx].value
    },
    useCallback(fn, deps) {
      return React.useMemo(() => fn, deps)
    },
    useEffect(fn, deps) {
      const path = currentPath
      const slot = getSlot(path)
      const idx = hookIndex++
      const prev = slot.hooks[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        slot.hooks[idx] = { deps }
        pendingEffects.push({ path, idx, fn })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const path = currentPath
      const slot = getSlot(path)
      const idx = hookIndex++
      const prev = slot.hooks[idx]
      if (!prev || prev.subscribe !== subscribe) {
        if (prev?.unsub) prev.unsub()
        const unsub = subscribe(() => {})
        slot.hooks[idx] = { subscribe, unsub }
        slot.cleanups.set(`uses-${idx}`, () => { try { unsub?.() } catch {} })
      }
      return getSnapshot()
    },
  }

  function renderNode(node, path) {
    if (node === null || node === undefined || typeof node !== 'object') return node
    const renderFn = typeof node.type === 'function'
      ? node.type
      : (node.type && typeof node.type === 'object' && typeof node.type.type === 'function' ? node.type.type : null)
    if (renderFn) {
      activePaths.add(path)
      const prevPath = currentPath
      const prevIdx = hookIndex
      currentPath = path
      hookIndex = 0
      const out = renderFn({ ...node.props, children: node.children })
      currentPath = prevPath
      hookIndex = prevIdx
      return renderNode(out, `${path}>0`)
    }
    return {
      ...node,
      children: node.children.map((child, i) => renderNode(child, `${path}.${child?.props?.key ?? i}`)),
    }
  }

  function flushEffects() {
    while (pendingEffects.length > 0) {
      const { path, idx, fn } = pendingEffects.shift()
      const slot = states.get(path)
      if (!slot) continue
      const prevCleanup = slot.cleanups.get(idx)
      if (typeof prevCleanup === 'function') {
        slot.cleanups.delete(idx)
        prevCleanup()
      }
      const cleanup = fn()
      if (typeof cleanup === 'function') slot.cleanups.set(idx, cleanup)
    }
  }

  let mountId = 0

  function mount(Component, props = {}) {
    const rootPath = `root#${++mountId}`
    let currentProps = props
    let tree = null
    const render = (nextProps = currentProps) => {
      currentProps = nextProps
      activePaths = new Set()
      tree = renderNode(React.createElement(Component, currentProps), rootPath)
      const prefix = `${rootPath}`
      for (const [path, slot] of [...states.entries()]) {
        if ((path === prefix || path.startsWith(`${prefix}>`) || path.startsWith(`${prefix}.`)) && !activePaths.has(path)) {
          for (const cleanup of slot.cleanups.values()) cleanup()
          states.delete(path)
        }
      }
      flushEffects()
      return tree
    }
    const rerender = (nextProps = currentProps) => {
      render(nextProps)
      return render(nextProps)
    }
    const unmount = () => {
      const prefix = `${rootPath}`
      for (const [path, slot] of [...states.entries()]) {
        if (path === prefix || path.startsWith(`${prefix}>`) || path.startsWith(`${prefix}.`)) {
          for (const cleanup of slot.cleanups.values()) cleanup()
          states.delete(path)
        }
      }
    }
    render(props)
    // Second pass picks up synchronous effects (e.g., initial draft hydration).
    render(props)
    return {
      get tree() { return tree },
      render,
      rerender,
      unmount,
    }
  }

  return { React, mount }
}

function loadClient(React, globals = {}) {
  let registration
  const windowObj = { __ModuleLoader__: { load(entry) { registration = entry } } }
  vm.runInNewContext(clientSource, {
    window: windowObj,
    require: id => {
      if (id === 'react') return React
      throw new Error(`unexpected module ${id}`)
    },
    console,
    ...globals,
  })
  const mod = registration.factory(id => {
    if (id === 'react') return React
    throw new Error(`unexpected factory module ${id}`)
  })
  return { registration, mod }
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, predicate, out)
  }
  return out
}

function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

const flush = () => new Promise(resolve => setImmediate(resolve))

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && Array.isArray(node.children)) return node.children.map(textOf).join('')
  return ''
}

function createObservable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: fn => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    set(next) {
      value = next
      for (const fn of [...listeners]) fn()
    },
  }
}

function createMockForm(initialValue = {}, initialRevision = 1, { writable = true, mutateImpl } = {}) {
  let snapshot = { status: 'ready', value: initialValue, revision: initialRevision, writable }
  const listeners = new Set()
  const mutateCalls = []
  return {
    mutateCalls,
    getSnapshot: () => snapshot,
    subscribe: fn => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    push(next) {
      snapshot = { ...snapshot, ...next }
      for (const fn of [...listeners]) fn()
    },
    async mutate(ops, revision) {
      mutateCalls.push({ ops, revision })
      if (mutateImpl) return await mutateImpl(ops, revision, this)
      if (revision !== snapshot.revision) return false
      const nextValue = structuredClone(snapshot.value || {})
      for (const op of ops) {
        if (op.op === 'set') {
          let cur = nextValue
          for (let i = 0; i < op.path.length - 1; i++) {
            const key = op.path[i]
            if (!cur[key] || typeof cur[key] !== 'object') cur[key] = {}
            cur = cur[key]
          }
          cur[op.path[op.path.length - 1]] = op.value
        } else if (op.op === 'unset') {
          let cur = nextValue
          for (let i = 0; i < op.path.length - 1; i++) {
            cur = cur?.[op.path[i]]
          }
          if (cur && typeof cur === 'object') delete cur[op.path[op.path.length - 1]]
        }
      }
      snapshot = { ...snapshot, value: nextValue, revision: snapshot.revision + 1 }
      for (const fn of [...listeners]) fn()
      return true
    },
  }
}

function createMockCtx({ form, catalogFn, localeActive = 'en', sessionsMap = new Map() } = {}) {
  const ctxListeners = new Map()
  const remoteListeners = new Map()
  const disposed = []
  const localeState = createObservable({ active: localeActive, revision: 0 })
  const localeDicts = new Map()
  const openedTabs = []
  const executedCommands = []

  const ctx = {
    ctxListeners,
    remoteListeners,
    disposed,
    localeState,
    openedTabs,
    executedCommands,
    on(event, fn) {
      if (!ctxListeners.has(event)) ctxListeners.set(event, new Set())
      ctxListeners.get(event).add(fn)
      return () => {
        ctxListeners.get(event)?.delete(fn)
        disposed.push(`ctx.on:${event}`)
      }
    },
    emit(event, ...args) {
      for (const fn of [...(ctxListeners.get(event) ?? [])]) fn(...args)
    },
    configForms: {
      get: () => form,
    },
    remote: {
      $on(event, fn) {
        if (!remoteListeners.has(event)) remoteListeners.set(event, new Set())
        remoteListeners.get(event).add(fn)
        return () => {
          remoteListeners.get(event)?.delete(fn)
          disposed.push(`remote.$on:${event}`)
        }
      },
      $emit(event, ...args) {
        for (const fn of [...(remoteListeners.get(event) ?? [])]) fn(...args)
      },
      session: {
        modelCatalog: catalogFn ?? (async () => ({ ok: true, value: { groups: [], failures: [] } })),
      },
      commands: {
        execute: async (sessionId, line, attachments) => {
          executedCommands.push({ sessionId, line, attachments })
          return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
        },
      },
    },
    locale: {
      getSnapshot: () => localeState.getSnapshot(),
      subscribe: fn => localeState.subscribe(fn),
      register(ns, dicts) {
        localeDicts.set(ns, dicts)
        return () => {
          localeDicts.delete(ns)
          disposed.push(`locale:${ns}`)
        }
      },
      bind(ns) {
        return (key, params) => {
          const active = localeState.getSnapshot().active
          const dicts = localeDicts.get(ns)
          const lang = String(active || 'en').toLowerCase().startsWith('vi') ? 'vi' : 'en'
          const tpl = dicts?.[lang]?.[key] ?? dicts?.en?.[key] ?? key
          if (!params) return tpl
          return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m))
        }
      },
      setActive(active) {
        localeState.set({ active, revision: localeState.getSnapshot().revision + 1 })
      },
    },
    sessions: {
      binding: id => sessionsMap.get(id),
      subagentAddress: () => undefined,
    },
    sidebarRight: {
      openTab: (kind, opts) => { openedTabs.push({ kind, opts }) },
    },
    get(key) {
      return this[key]
    },
  }
  return ctx
}

const SAMPLE_GROUPS = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    models: [
      {
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        reasoning: {
          defaultEffort: 'medium',
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'medium', name: 'Medium' },
            { id: 'high', name: 'High' },
          ],
        },
      },
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
      },
    ],
  },
]

test('toDraft & operations handle defaults, validation, and minimal changed-field mutations', () => {
  const { React } = createReactHarness()
  const { mod } = loadClient(React)
  const { toDraft, operations, DEFAULTS } = mod.__internals

  const base = toDraft({})
  assert.equal(base.maxWorkers, String(DEFAULTS.maxWorkers))
  assert.equal(base.workerTimeoutMs, String(DEFAULTS.workerTimeoutMs))
  assert.equal(base.validatorTimeoutMs, String(DEFAULTS.validatorTimeoutMs))
  assert.equal(base.reviewTimeoutMs, String(DEFAULTS.reviewTimeoutMs))
  assert.equal(base.disposeGraceMs, String(DEFAULTS.disposeGraceMs))
  assert.equal(base.autoEnableTeams, DEFAULTS.autoEnableTeams)
  assert.equal(base.stateTtlDays, String(DEFAULTS.stateTtlDays))

  // Minimal diff when baseDraft is supplied: only changed field is emitted.
  const onlyWorkers = operations({ ...base, maxWorkers: '4' }, base)
  assert.deepEqual(plain(onlyWorkers), [{ op: 'set', path: ['maxWorkers'], value: 4 }])

  // Changing advanced fields emits exact typed values.
  const advOps = operations({
    ...base,
    workerTimeoutMs: '0',
    validatorTimeoutMs: '300000',
    reviewTimeoutMs: '0',
    disposeGraceMs: '20000',
    autoEnableTeams: false,
    stateTtlDays: '30',
  }, base)
  assert.deepEqual(plain(advOps), [
    { op: 'set', path: ['workerTimeoutMs'], value: 0 },
    { op: 'set', path: ['validatorTimeoutMs'], value: 300000 },
    { op: 'set', path: ['reviewTimeoutMs'], value: 0 },
    { op: 'set', path: ['disposeGraceMs'], value: 20000 },
    { op: 'set', path: ['autoEnableTeams'], value: false },
    { op: 'set', path: ['stateTtlDays'], value: 30 },
  ])

  // Validation errors for out-of-range inputs and incomplete routes.
  assert.throws(() => operations({ ...base, maxWorkers: '9' }, base), /1 to 8/)
  assert.throws(() => operations({ ...base, workerTimeoutMs: '1000' }, base), /60,000/)
  assert.throws(() => operations({ ...base, validatorTimeoutMs: '9000000' }, base), /7,200,000/)
  assert.throws(() => operations({ ...base, reviewTimeoutMs: '90000000' }, base), /86,400,000/)
  assert.throws(() => operations({ ...base, disposeGraceMs: '1000' }, base), /5,000/)
  assert.throws(() => operations({ ...base, stateTtlDays: '400' }, base), /365/)
  assert.throws(() => operations({ ...base, lead: { provider: 'deepseek', model: '', reasoningEffort: '' } }, base), /provider and model/)

  // Validation budget defaults ride the same draft/ops contract.
  assert.equal(base.maxValidationRounds, String(DEFAULTS.maxValidationRounds))
  assert.equal(base.validationBudgetScope, DEFAULTS.validationBudgetScope)
  assert.equal(base.enforceSessionModelPolicy, DEFAULTS.enforceSessionModelPolicy)

  const budgetOps = operations({
    ...base,
    maxValidationRounds: '6',
    validationBudgetScope: 'mission',
    enforceSessionModelPolicy: true,
  }, base)
  assert.deepEqual(plain(budgetOps), [
    { op: 'set', path: ['maxValidationRounds'], value: 6 },
    { op: 'set', path: ['validationBudgetScope'], value: 'mission' },
    { op: 'set', path: ['enforceSessionModelPolicy'], value: true },
  ])

  // Bounds are enforced client-side as well as in the Host schema.
  assert.throws(() => operations({ ...base, maxValidationRounds: '0' }, base), /1 to 12/)
  assert.throws(() => operations({ ...base, maxValidationRounds: '13' }, base), /1 to 12/)
  assert.throws(() => operations({ ...base, maxValidationRounds: 'abc' }, base), /1 to 12/)
  // An unknown scope falls back to the documented default instead of being emitted.
  assert.equal(operations({ ...base, validationBudgetScope: 'weird' }, base).length, 0)
  // Reading a stored snapshot keeps only known values.
  const stored = toDraft({ maxValidationRounds: 5, validationBudgetScope: 'mission', enforceSessionModelPolicy: true })
  assert.equal(stored.maxValidationRounds, '5')
  assert.equal(stored.validationBudgetScope, 'mission')
  assert.equal(stored.enforceSessionModelPolicy, true)
  // A stored out-of-range value is surfaced verbatim so Save reports the range
  // error instead of silently rewriting the user's configuration.
  const outOfRange = toDraft({ maxValidationRounds: 0 })
  assert.equal(outOfRange.maxValidationRounds, '0')
  assert.throws(() => operations(outOfRange, toDraft({})), /1 to 12/)
})

test('toDraft/operations normalize prioritized Worker Pool drafts and emit wholesale mutations', () => {
  const { React } = createReactHarness()
  const { mod } = loadClient(React)
  const { toDraft, operations, computePoolAllocation, poolPreview, createLocalTranslator } = mod.__internals

  const base = toDraft({})
  assert.equal(base.workerPool.length, 0)
  assert.equal(base.workerPoolMode, 'weighted')

  const draft = {
    ...base,
    workerPool: [
      { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high', weight: '3' },
      { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: '', weight: '0' },
    ],
    workerPoolMode: 'priority',
  }
  assert.deepEqual(plain(operations(draft, base)), [
    {
      op: 'set',
      path: ['workerPool'],
      value: [
        { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high', weight: 3 },
        { provider: 'deepseek', model: 'deepseek-chat', weight: 0 },
      ],
    },
    { op: 'set', path: ['workerPoolMode'], value: 'priority' },
  ])

  const savedPool = toDraft({
    workerPool: [
      { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high', weight: 3 },
      { provider: 'deepseek', model: 'deepseek-chat', weight: 0 },
    ],
    workerPoolMode: 'priority',
  })
  assert.deepEqual(plain(operations(savedPool, savedPool)), [])

  assert.throws(() => operations({
    ...base,
    workerPool: [{ provider: '', model: 'm', weight: '1' }],
  }, base), /priority #1.*provider and model/i)
  assert.throws(() => operations({
    ...base,
    workerPool: [{ provider: 'p', model: 'm', weight: '33' }],
  }, base), /weight must be an integer from 0 to 32/)
  assert.throws(() => operations({
    ...base,
    workerPool: Array.from({ length: 17 }, (_, index) => ({ provider: 'p', model: `m${index}`, weight: '1' })),
  }, base), /at most 16/)

  const mirrored = [
    { provider: 'a', model: 'a', weight: 1 },
    { provider: 'b', model: 'b', weight: 1 },
    { provider: 'c', model: 'c', weight: 1 },
  ]
  assert.deepEqual(computePoolAllocation(mirrored, 8, 'weighted'), [3, 3, 2])
  assert.deepEqual(computePoolAllocation(mirrored, 8, 'priority'), [3, 3, 2])
  assert.equal(
    poolPreview({
      ...base,
      workerPool: [
        { provider: 'a', model: 'a', reasoningEffort: 'high', weight: '3' },
        { provider: 'b', model: 'b', reasoningEffort: '', weight: '2' },
        { provider: 'c', model: 'c', reasoningEffort: '', weight: '2' },
      ],
      workerPoolMode: 'weighted',
    }, 8, createLocalTranslator('en')),
    '#1 a/a@high ×4 · #2 b/b ×2 · #3 c/c ×2',
  )
})

test('MissionForm edits the prioritized Worker Pool, previews allocation, reorders/removes, and saves wholesale', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionForm } = mod.__internals

  const form = createMockForm({ maxWorkers: 2 }, 1)
  const ctx = createMockCtx({
    form,
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  const view = mount(MissionForm, { ctx })
  await flush()
  view.rerender()

  const byId = id => findAll(view.tree, n => n.props?.id === id)[0]
  assert.ok(byId('mp-worker-pool-mode'), 'pool mode selector must render')
  assert.ok(byId('mp-worker-pool-add'), 'add worker model button must render')
  assert.ok(textOf(view.tree).includes('Worker Pool'))
  assert.ok(textOf(view.tree).includes('Allocation preview for 2 workers'))

  // Add two tiers from catalog defaults, then make the second one a different model.
  byId('mp-worker-pool-add').props.onClick()
  view.rerender()
  byId('mp-worker-pool-add').props.onClick()
  view.rerender()
  assert.ok(byId('mp-worker-pool-0-model'))
  assert.ok(byId('mp-worker-pool-1-model'))

  byId('mp-worker-pool-1-model').props.onChange({ target: { value: 'deepseek-chat' } })
  view.rerender()
  byId('mp-worker-pool-0-weight').props.onChange({ target: { value: '2' } })
  view.rerender()
  byId('mp-worker-pool-mode').props.onChange({ target: { value: 'priority' } })
  view.rerender()

  // Pool entries override the legacy Worker route, so that section is disabled.
  assert.equal(byId('mp-worker-provider').props.disabled, true,
    'single Worker route must be disabled while the pool has entries')

  // Reorder #2 up: the model at index 0 becomes deepseek-chat.
  findAll(view.tree, n => n.type === 'button' && n.props['aria-label'] === 'Move priority #2 up')[0].props.onClick()
  view.rerender()
  assert.equal(byId('mp-worker-pool-0-model').props.value, 'deepseek-chat')

  // Remove #1 and confirm one tier remains.
  findAll(view.tree, n => n.type === 'button' && n.props['aria-label'] === 'Remove priority #1')[0].props.onClick()
  view.rerender()
  assert.equal(byId('mp-worker-pool-1-model'), undefined)

  const saveBtn = findAll(view.tree, n => n.type === 'button' && textOf(n).includes('Save configuration'))[0]
  assert.equal(saveBtn.props.disabled, false)
  await saveBtn.props.onClick()
  view.rerender()

  assert.equal(form.mutateCalls.length, 1)
  const ops = plain(form.mutateCalls[0].ops)
  const poolOp = ops.find(op => op.path[0] === 'workerPool')
  const modeOp = ops.find(op => op.path[0] === 'workerPoolMode')
  assert.ok(poolOp, 'save must send workerPool wholesale')
  assert.equal(poolOp.value.length, 1)
  assert.equal(poolOp.value[0].weight, 2)
  assert.equal(typeof poolOp.value[0].weight, 'number')
  assert.deepEqual(modeOp, { op: 'set', path: ['workerPoolMode'], value: 'priority' })
  view.unmount()
})

test('MissionBoardTab renders a compact assigned-model badge with a full route tooltip', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionBoardTab } = mod.__internals

  const face = createObservable({
    id: 'm-pool',
    title: 'Pooled mission',
    objective: 'Show model badges',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 4,
    runningWorkers: 1,
    runningValidators: 0,
    stoppingUnconfirmed: false,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    lastValidation: null,
    tasks: [{
      id: 'pool-1',
      subject: 'Audit pool',
      status: 'in_progress',
      mode: 'readonly',
      workerName: 'mw-pool-1-a',
      branch: null,
      route: { provider: 'opencode', model: 'hy4-flash', reasoningEffort: 'high', priority: 2 },
    }],
    keptWorktreesCount: 0,
    updatedAt: Date.now(),
  })
  const view = mount(MissionBoardTab, { ctx: createMockCtx(), sessionId: 's1', missionFace: face })
  const text = textOf(view.tree)
  assert.ok(text.includes('hy4-flash'))
  const badge = findAll(view.tree, n => n.type === 'span' && n.props?.title === 'opencode/hy4-flash@high')[0]
  assert.ok(badge, 'model badge must expose the full provider/model@effort as a tooltip')
  view.unmount()
})

test('useCatalog subscribes to ctx.on(connection/reset) & llm/models-updated, handles races, preserves groups on error, and cleans up', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { useCatalog } = mod.__internals

  const resolvers = []
  const ctx = createMockCtx({
    catalogFn: () => new Promise((resolve, reject) => { resolvers.push({ resolve, reject }) }),
  })

  let latest
  function Harness() {
    latest = useCatalog(ctx)
    return React.createElement('div', null, latest.status)
  }

  const view = mount(Harness)
  assert.equal(ctx.ctxListeners.get('connection/reset')?.size, 1, 'must subscribe via ctx.on("connection/reset")')
  assert.equal(ctx.remoteListeners.get('connection/reset'), undefined, 'must NOT subscribe to dead ctx.remote.$on("connection/reset")')
  assert.equal(ctx.remoteListeners.get('llm/models-updated')?.size, 1, 'must subscribe to llm/models-updated')
  assert.equal(ctx.remoteListeners.get('llm/adapters-updated')?.size, 1)
  assert.equal(ctx.remoteListeners.get('settings/document-updated'), undefined, 'must NOT subscribe to settings/document-updated')
  assert.equal(resolvers.length, 1)

  // Trigger a second load via llm/models-updated before request #1 resolves (out-of-order race).
  ctx.remote.$emit('llm/models-updated', 'deepseek')
  assert.equal(resolvers.length, 2)

  // Request #2 resolves FIRST with fresh groups.
  resolvers[1].resolve({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } })
  await flush()
  view.render()
  assert.equal(latest.status, 'ready')
  assert.deepEqual(plain(latest.groups), SAMPLE_GROUPS)

  // Stale request #1 resolves AFTER request #2 with stale data -> MUST be ignored!
  resolvers[0].resolve({ ok: true, value: { groups: [{ id: 'stale', models: [] }], failures: [] } })
  await flush()
  view.render()
  assert.equal(latest.status, 'ready')
  assert.deepEqual(plain(latest.groups), SAMPLE_GROUPS)

  // Trigger reload via ctx.on('connection/reset') and fail -> prior groups MUST be preserved!
  ctx.emit('connection/reset')
  assert.equal(resolvers.length, 3)
  resolvers[2].reject(new Error('network blip'))
  await flush()
  view.render()
  assert.equal(latest.status, 'error')
  assert.deepEqual(plain(latest.groups), SAMPLE_GROUPS, 'transient reload error must preserve prior groups')

  // Unmount must dispose ALL listeners including connection/reset.
  view.unmount()
  assert.equal(ctx.ctxListeners.get('connection/reset')?.size, 0)
  assert.equal(ctx.remoteListeners.get('llm/models-updated')?.size, 0)
  assert.ok(ctx.disposed.includes('ctx.on:connection/reset'))
  assert.ok(ctx.disposed.includes('remote.$on:llm/models-updated'))
})

test('MissionForm syncs external snapshot when clean, preserves draftRevision when dirty, and detects conflicts cleanly', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionForm } = mod.__internals

  const form = createMockForm({ maxWorkers: 2 }, 10)
  const ctx = createMockCtx({
    form,
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  mod.apply({ ...ctx, slots: { inject() {}, register() {} } })

  const view = mount(MissionForm, { ctx })
  await flush()
  view.rerender()

  const maxSelect = () => findAll(view.tree, n => n.type === 'select' && n.props.id === 'mp-max-workers')[0]
  assert.equal(maxSelect().props.value, '2')

  // External update while clean -> draft syncs automatically!
  form.push({ value: { maxWorkers: 5 }, revision: 11 })
  view.rerender()
  assert.equal(maxSelect().props.value, '5')

  // User starts editing -> draft becomes dirty with draftRevision=11.
  maxSelect().props.onChange({ target: { value: '6' } })
  view.rerender()
  assert.equal(maxSelect().props.value, '6')

  // External update arrives while dirty (revision 12, maxWorkers 3) -> MUST NOT overwrite user's draft!
  form.push({ value: { maxWorkers: 3 }, revision: 12 })
  view.rerender()
  assert.equal(maxSelect().props.value, '6')

  // Saving passes draftRevision (11), NOT snapshot.revision (12), so Host detects the conflict!
  const saveBtn = findAll(view.tree, n => n.type === 'button' && textOf(n).includes('Save configuration'))[0]
  await saveBtn.props.onClick()
  view.rerender()

  assert.equal(form.mutateCalls.length, 1)
  assert.equal(form.mutateCalls[0].revision, 11)
  assert.deepEqual(plain(form.mutateCalls[0].ops), [{ op: 'set', path: ['maxWorkers'], value: 6 }])

  // Conflict notice has role="alert", preserves staged draft ('6'), updates base/revision to 12, and offers "Apply again".
  const alerts = findAll(view.tree, n => n.props?.role === 'alert')
  assert.ok(alerts.some(n => textOf(n).includes('Host rejected')))
  assert.equal(maxSelect().props.value, '6')
  const applyAgainBtn = findAll(view.tree, n => n.type === 'button' && textOf(n) === 'Apply again')[0]
  assert.ok(applyAgainBtn, 'conflict notice must offer an actionable Apply again button')
  await applyAgainBtn.props.onClick()
  view.rerender()
  assert.equal(form.mutateCalls.length, 2)
  assert.equal(form.mutateCalls[1].revision, 12)
  assert.deepEqual(plain(form.mutateCalls[1].ops), [{ op: 'set', path: ['maxWorkers'], value: 6 }])
  assert.equal(maxSelect().props.value, '6')
  view.unmount()
})

test('RoleSection keeps Reasoning <select> enabled for stale unsupported reasoningEffort so user can clear it', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { RoleSection, toDraft, createLocalTranslator } = mod.__internals

  const t = createLocalTranslator('en')
  const staleDraft = toDraft({
    worker: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
  })
  const view = mount(RoleSection, {
    role: 'worker',
    draft: staleDraft,
    catalog: { status: 'ready', groups: SAMPLE_GROUPS, failures: [] },
    disabled: false,
    onProvider: () => {},
    onModel: () => {},
    onEffort: () => {},
    t,
  })

  const reasoningSelect = findAll(view.tree, n => n.type === 'select' && n.props.id === 'mp-worker-reasoning')[0]
  assert.equal(reasoningSelect.props.disabled, false, 'stale unsupported effort must remain clearable')
  const optionValues = findAll(reasoningSelect, n => n.type === 'option').map(o => o.props.value)
  assert.ok(optionValues.includes(''), 'must include default "" option to clear stale effort')
  assert.ok(optionValues.includes('high'), 'must show stored stale effort option')
  view.unmount()

  // When model has no efforts and stored effort is empty, Reasoning select IS disabled.
  const cleanDraft = toDraft({
    worker: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const view2 = mount(RoleSection, {
    role: 'worker',
    draft: cleanDraft,
    catalog: { status: 'ready', groups: SAMPLE_GROUPS, failures: [] },
    disabled: false,
    onProvider: () => {},
    onModel: () => {},
    onEffort: () => {},
    t,
  })
  const reasoningSelect2 = findAll(view2.tree, n => n.type === 'select' && n.props.id === 'mp-worker-reasoning')[0]
  assert.equal(reasoningSelect2.props.disabled, true)
  view2.unmount()
})

test('MissionForm blocks Save while catalog is loading, validates reasoningEffort when ready, and warns/confirms on catalog error', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionForm } = mod.__internals

  // 1. Catalog loading blocks Save.
  let resolveCatalog
  const form1 = createMockForm({ maxWorkers: 2 }, 1)
  const ctx1 = createMockCtx({
    form: form1,
    catalogFn: () => new Promise(resolve => { resolveCatalog = resolve }),
  })
  const view1 = mount(MissionForm, { ctx: ctx1 })
  findAll(view1.tree, n => n.type === 'select' && n.props.id === 'mp-max-workers')[0].props.onChange({ target: { value: '3' } })
  view1.rerender()
  const saveBtn1 = findAll(view1.tree, n => n.type === 'button' && textOf(n).includes('Save'))[0]
  assert.equal(saveBtn1.props.disabled, true, 'Save button must be disabled while catalog is loading')
  await saveBtn1.props.onClick()
  assert.equal(form1.mutateCalls.length, 0)
  resolveCatalog({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } })
  await flush()
  view1.unmount()

  // 2. Catalog ready validates unsupported reasoningEffort and blocks Save.
  const form2 = createMockForm({
    worker: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
    maxWorkers: 2,
  }, 1)
  const ctx2 = createMockCtx({
    form: form2,
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  const view2 = mount(MissionForm, { ctx: ctx2 })
  await flush()
  view2.rerender()
  findAll(view2.tree, n => n.type === 'select' && n.props.id === 'mp-max-workers')[0].props.onChange({ target: { value: '4' } })
  view2.rerender()
  const saveBtn2 = findAll(view2.tree, n => n.type === 'button' && textOf(n).includes('Save'))[0]
  await saveBtn2.props.onClick()
  view2.rerender()
  assert.equal(form2.mutateCalls.length, 0, 'Save must be blocked when reasoningEffort is unsupported')
  assert.ok(findAll(view2.tree, n => n.props?.role === 'alert').some(n => textOf(n).includes('not supported')))
  view2.unmount()

  // 3. Catalog error requires explicit confirmation before saving.
  const form3 = createMockForm({ maxWorkers: 2 }, 1)
  const ctx3 = createMockCtx({
    form: form3,
    catalogFn: async () => ({ ok: false }),
  })
  const view3 = mount(MissionForm, { ctx: ctx3 })
  await flush()
  view3.rerender()
  findAll(view3.tree, n => n.type === 'select' && n.props.id === 'mp-max-workers')[0].props.onChange({ target: { value: '4' } })
  view3.rerender()
  const saveBtn3 = findAll(view3.tree, n => n.type === 'button' && textOf(n).includes('Save'))[0]
  await saveBtn3.props.onClick()
  view3.rerender()
  assert.equal(form3.mutateCalls.length, 0, 'first Save click on catalog error should warn and ask confirmation')
  assert.ok(findAll(view3.tree, n => n.props?.role === 'alert').some(n => textOf(n).includes('failed to load')))

  const confirmBtn = findAll(view3.tree, n => n.type === 'button' && textOf(n).includes('Save without catalog check'))[0]
  assert.ok(confirmBtn, 'second click label should clearly indicate unverified save')
  await confirmBtn.props.onClick()
  view3.rerender()
  assert.equal(form3.mutateCalls.length, 1, 'confirmed Save should proceed')
  view3.unmount()
})

test('MissionForm supports en vs vi localization, collapsible Advanced fields, and full a11y attributes', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionForm, DICT_EN, DICT_VI } = mod.__internals

  // 100% key parity between en and vi dictionaries.
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())

  const form = createMockForm({ maxWorkers: 2 }, 1)
  const ctx = createMockCtx({
    form,
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  mod.apply({ ...ctx, slots: { inject() {}, register() {} } })

  const view = mount(MissionForm, { ctx })
  await Promise.resolve()
  view.rerender()

  // English default text & dynamic scaling clarity on maxWorkers.
  const enText = textOf(view.tree)
  assert.ok(enText.includes('Upper ceiling (1–8, default 2)'))
  assert.ok(enText.includes('1..maxWorkers'))
  assert.ok(enText.includes('Advanced'))

  // Open collapsible Advanced section and verify all 5 volatile fields.
  const advBtn = findAll(view.tree, n => n.type === 'button' && n.props.id === 'mp-advanced-toggle')[0]
  assert.equal(advBtn.props['aria-expanded'], false)
  advBtn.props.onClick()
  view.rerender()
  const advBtnOpen = findAll(view.tree, n => n.type === 'button' && n.props.id === 'mp-advanced-toggle')[0]
  assert.equal(advBtnOpen.props['aria-expanded'], true)

  for (const fieldId of [
    'mp-worker-timeout-ms',
    'mp-validator-timeout-ms',
    'mp-dispose-grace-ms',
    'mp-auto-enable-teams',
    'mp-state-ttl-days',
  ]) {
    const field = findAll(view.tree, n => n.props?.id === fieldId)[0]
    assert.ok(field, `expected advanced field #${fieldId}`)
  }

  // Accessibility checks across the entire rendered form.
  const allButtons = findAll(view.tree, n => n.type === 'button')
  assert.ok(allButtons.length >= 4)
  for (const btn of allButtons) {
    assert.equal(btn.props.type, 'button', 'every <button> must declare type="button"')
  }

  const allControls = findAll(view.tree, n => n.type === 'select' || n.type === 'input')
  const allIds = new Set(findAll(view.tree, n => typeof n.props?.id === 'string').map(n => n.props.id))
  for (const ctrl of allControls) {
    assert.ok(ctrl.props['aria-describedby'], `control ${ctrl.props.id} must have aria-describedby`)
    assert.ok(allIds.has(ctrl.props['aria-describedby']), `aria-describedby target ${ctrl.props['aria-describedby']} must exist`)
  }
  assert.equal(view.tree.props['aria-busy'], false)
  assert.ok(findAll(view.tree, n => n.props?.['aria-live'] === 'polite').length >= 1)

  // Switch active locale to Vietnamese -> UI updates cleanly to Vietnamese!
  ctx.locale.setActive('vi')
  view.rerender()
  const viText = textOf(view.tree)
  assert.ok(viText.includes('Giới hạn trần (1–8, mặc định 2)'))
  assert.ok(viText.includes('Nâng cao'))
  assert.ok(viText.includes('Lưu cấu hình'))
  view.unmount()
})

test('MissionForm sets aria-busy while saving, saves changed Advanced fields cleanly, and emits polite save notice', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionForm } = mod.__internals

  let finishMutate
  const form = createMockForm({ maxWorkers: 2 }, 5, {
    mutateImpl: (_ops, _rev, self) => new Promise(resolve => {
      finishMutate = () => {
        self.push({
          value: { maxWorkers: 2, workerTimeoutMs: 300000, autoEnableTeams: false },
          revision: 6,
        })
        resolve(true)
      }
    }),
  })
  const ctx = createMockCtx({
    form,
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  const view = mount(MissionForm, { ctx })
  await flush()
  view.rerender()

  // Open Advanced and edit workerTimeoutMs + autoEnableTeams.
  findAll(view.tree, n => n.type === 'button' && n.props.id === 'mp-advanced-toggle')[0].props.onClick()
  view.rerender()
  findAll(view.tree, n => n.props?.id === 'mp-worker-timeout-ms')[0].props.onChange({ target: { value: '300000' } })
  view.rerender()
  findAll(view.tree, n => n.props?.id === 'mp-auto-enable-teams')[0].props.onChange({ target: { checked: false } })
  view.rerender()

  const saveBtn = findAll(view.tree, n => n.type === 'button' && textOf(n).includes('Save configuration'))[0]
  const pendingSave = saveBtn.props.onClick()
  view.rerender()
  assert.equal(view.tree.props['aria-busy'], true, 'form must set aria-busy=true while save is in flight')

  finishMutate()
  await pendingSave
  view.rerender()
  assert.equal(view.tree.props['aria-busy'], false)
  assert.deepEqual(plain(form.mutateCalls[0].ops), [
    { op: 'set', path: ['workerTimeoutMs'], value: 300000 },
    { op: 'set', path: ['autoEnableTeams'], value: false },
  ])
  const politeNotices = findAll(view.tree, n => n.props?.['aria-live'] === 'polite')
  assert.ok(politeNotices.some(n => textOf(n).includes('Mission configuration saved')))
  view.unmount()
})

test('MissionDock and MissionSessionBadge handle paused, stoppingUnconfirmed, and completed/null states', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionDock, MissionSessionBadge } = mod.__internals

  const face = createObservable({
    id: 'm-9',
    title: 'Paused run',
    objective: 'Check paused UI',
    phase: 'executing',
    paused: true,
    approved: true,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: false,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    lastValidation: null,
    tasks: [],
    keptWorktreesCount: 0,
    updatedAt: Date.now(),
  })
  const ctx = createMockCtx()
  const dock = mount(MissionDock, { ctx, sessionId: 's1', missionFace: face })
  assert.ok(textOf(dock.tree).includes('Paused'))
  const resumeBtn = findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Resume')[0]
  assert.ok(resumeBtn)
  await resumeBtn.props.onClick()
  assert.equal(ctx.executedCommands.at(-1).line, '/mission resume')

  const badge = mount(MissionSessionBadge, { ctx, sessionId: 's1', missionFace: face })
  assert.equal(badge.tree.props['data-mission-session-badge'], 'paused')

  // Completed mission hides both dock and sidebar indicator badge.
  face.set({ ...face.getSnapshot(), phase: 'completed', paused: false })
  dock.rerender()
  badge.rerender()
  assert.equal(dock.tree, null)
  assert.equal(badge.tree, null)

  dock.unmount()
  badge.unmount()
})

test('MissionSessionBadge supports unopened sidebar sessions via useSessions and sessions.list projection fallback', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionSessionBadge } = mod.__internals

  const ctx = createMockCtx()
  const unopenedSessions = { binding: () => undefined }

  // 1. Unopened row resolved from useSessions -> byId[sessionId].projectionValues.mission
  const summarySnapshot = {
    ids: ['s-unopened', 's-alt'],
    byId: {
      's-unopened': {
        projectionValues: {
          mission: { id: 'm-1', phase: 'executing', paused: false },
        },
      },
    },
    projectionsBySession: {
      's-alt': {
        values: {
          mission: { id: 'm-2', phase: 'validating', paused: true },
        },
      },
    },
  }
  const useSessions = selector => selector(summarySnapshot)

  const badge1 = mount(MissionSessionBadge, {
    ctx,
    sessionId: 's-unopened',
    sessions: unopenedSessions,
    useSessions,
  })
  assert.equal(badge1.tree?.props?.['data-mission-session-badge'], 'active')
  badge1.unmount()

  // 2. Unopened row resolved from useSessions -> projectionsBySession[sessionId].values.mission
  const badge2 = mount(MissionSessionBadge, {
    ctx,
    sessionId: 's-alt',
    sessions: unopenedSessions,
    useSessions,
  })
  assert.equal(badge2.tree?.props?.['data-mission-session-badge'], 'paused')
  badge2.unmount()

  // 3. Fallback to sessions.list store when useSessions is not passed
  const listStore = createObservable(summarySnapshot)
  const badge3 = mount(MissionSessionBadge, {
    ctx,
    sessionId: 's-unopened',
    sessions: { binding: () => undefined, list: listStore },
  })
  assert.equal(badge3.tree?.props?.['data-mission-session-badge'], 'active')

  // Live cleared binding (null) takes precedence over stale summary entry.
  const clearedFace = createObservable(null)
  const badge4 = mount(MissionSessionBadge, {
    ctx,
    sessionId: 's-unopened',
    sessions: {
      binding: id => (id === 's-unopened' ? { session: { projections: { faceOf: k => (k === 'mission' ? clearedFace : null) } } } : undefined),
      list: listStore,
    },
    useSessions,
  })
  assert.equal(badge4.tree, null)
  badge3.unmount()
  badge4.unmount()
})

test('CSS tokens in client.js have no invalid variables and match DSH design-platform.css', () => {
  const { React } = createReactHarness()
  const { mod } = loadClient(React)

  assert.equal('warn' in mod.__internals.S, false, 'unused invalid S.warn must be deleted')
  assert.equal(clientSource.includes('--dsw-alias-label-on-accent'), false)
  assert.equal(clientSource.includes('--dsw-alias-state-warning-primary'), false)
  assert.equal(clientSource.includes('--dsw-alias-label-primary-foreground'), true)

  const usedTokens = [...new Set(clientSource.match(/--dsw-[a-z0-9-]+/g) ?? [])]
  assert.ok(usedTokens.length > 0)

  const themeCssPath = '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles/design-platform.css'
  if (existsSync(themeCssPath)) {
    const themeCss = readFileSync(themeCssPath, 'utf8')
    for (const token of usedTokens) {
      assert.ok(themeCss.includes(`${token}:`), `CSS token ${token} not found in design-platform.css`)
    }
  }
})

test('WebUI slots, MissionDock, MissionBoardTab, commandUi.decorate, session badge, and disposer cleanup', async () => {
  const { React, mount } = createReactHarness()

  // Mock minimal document.head to test :focus-visible style injection & cleanup.
  let injectedStyle = null
  const mockDocument = {
    head: {
      querySelector: () => injectedStyle,
      appendChild(el) { injectedStyle = el },
    },
    createElement(tag) {
      return {
        tag,
        attrs: {},
        textContent: '',
        setAttribute(k, v) { this.attrs[k] = v },
        remove() { injectedStyle = null },
      }
    },
  }

  const { registration, mod } = loadClient(React, { document: mockDocument })
  assert.equal(registration.id, '@local/dsh-mission-pilot')
  assert.deepEqual([...mod.inject], [
    'slots',
    'configForms',
    'remote',
    'remote.commands',
    'remote.session',
    'sessions',
    'sidebarRight',
    'sidebarRightTabs',
    'commandUi',
    'locale',
    'resources',
  ])

  const missionProjection = createObservable({
    id: 'm-42',
    title: 'Refactor auth layer',
    objective: 'Refactor authentication and add tests',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 4,
    runningWorkers: 2,
    runningValidators: 0,
    stoppingUnconfirmed: false,
    roundsUsed: 1,
    attemptsRun: 1,
    maxValidationRounds: 3,
    lastValidation: { validatorName: 'mv-check-1', verdict: 'RETRY', summary: 'Missing edge test', milestoneId: 'M1' },
    milestones: [{
      id: 'M1', title: 'Core refactor', status: 'active', total: 2, completed: 1,
      scrutiny: { verdict: 'PASS' }, userTesting: { verdict: 'RETRY' },
    }],
    validationContract: [{
      id: 'A1', description: 'Login rejects expired token', milestoneId: 'M1', verifier: 'both',
      required: true, status: 'fail', evidence: 'Observed 200 instead of 401',
    }],
    validationHistory: [{
      kind: 'scrutiny', verdict: 'PASS', round: 1, attempt: 1, headSha: 'abcdef1234567890',
      durationMs: 42_000, route: 'dsh-opencode-go / deepseek-v4.1-flash',
    }],
    scrutinyValidation: { verdict: 'PASS' },
    userTestingValidation: { verdict: 'RETRY' },
    integration: { branch: 'mission/m-42', headSha: 'abcdef1234567890' },
    tasks: [
      {
        id: 't1', subject: 'Audit middleware', status: 'completed', mode: 'readonly', workerName: 'mw-t1-a', branch: null,
        route: { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
        integrationStatus: 'integrated', integratedHead: 'abcdef1234567890',
        gitSummary: { head: 'abcdef1234567890', branch: 'mission/m-42/t1', commits: 2, dirtyFiles: 0 },
        startedAt: 1_000, finishedAt: 43_000, durationMs: 42_000,
      },
      { id: 't2', subject: 'Patch token parser', status: 'in_progress', mode: 'worktree', workerName: 'mw-t2-b', branch: 'mission/m-42/t2' },
    ],
    keptWorktreesCount: 1,
    updatedAt: Date.now(),
  })

  const sessionsMap = new Map([
    ['sess-1', { session: { projections: { faceOf: key => (key === 'mission' ? missionProjection : null) } } }],
  ])

  const slotDisposed = []
  const registeredSlots = new Map()
  const registeredTabs = []
  let decoratedCommand = null
  const form = createMockForm({}, 1)
  const ctx = createMockCtx({ form, sessionsMap })

  ctx.slots = {
    inject(name, cb) {
      const inner = cb()
      return () => {
        inner?.()
        slotDisposed.push(name)
      }
    },
    register(entry, render) {
      registeredSlots.set(entry.name, { entry, render })
      return () => { registeredSlots.delete(entry.name) }
    },
  }
  ctx.sidebarRightTabs = {
    register(def) {
      registeredTabs.push(def)
      return () => { registeredTabs.length = 0 }
    },
  }
  ctx.commandUi = {
    decorate(dec) {
      decoratedCommand = dec
      return () => { decoratedCommand = null }
    },
  }

  const dispose = mod.apply(ctx)
  assert.ok(injectedStyle && injectedStyle.textContent.includes(':focus-visible'), 'focus-visible CSS must be injected')

  // Verify all 8 slots registered (including conversation.view Mission Control cockpit).
  for (const name of [
    'plugins.row.config',
    'conversation.input.dock',
    'sidebar.right.pane.tab',
    'sidebar.right.pane.tab.title',
    'conversation.session.header.actions',
    'sidebar.session.row.leading',
    'conversation.chat.turnTail',
    'conversation.view',
  ]) {
    assert.ok(registeredSlots.has(name), `slot ${name} must be registered`)
  }
  assert.equal(registeredSlots.get('conversation.input.dock').entry.order, 15)
  assert.equal(registeredSlots.get('conversation.view').entry.id, 'mission-control')
  assert.equal(registeredSlots.get('conversation.view').entry.order, 20)
  assert.equal(registeredSlots.get('conversation.view').entry.label(), 'Mission Control')
  assert.equal(registeredTabs.length, 2)
  const boardTab = registeredTabs.find(def => def.kind === 'missionBoard')
  assert.ok(boardTab)
  assert.equal(boardTab.priority, 'extension')
  assert.ok(Array.isArray(boardTab.guide) && boardTab.guide.length === 1)
  assert.equal(boardTab.guide[0].id, 'board')
  assert.equal(boardTab.guide[0].order, 28)
  assert.equal(boardTab.guide[0].title(), 'Mission Board')
  assert.ok(boardTab.guide[0].description().length > 0)
  const artifactTab = registeredTabs.find(def => def.kind === 'missionArtifact')
  assert.ok(artifactTab)
  assert.equal(artifactTab.canOpen('dsh-resource://mission-pilot/sess-1/plan'), true)

  // Render MissionDock via slot registration and trigger Pause & Board.
  const dockSlot = registeredSlots.get('conversation.input.dock')
  const dockInjected = dockSlot.entry.inject('sess-1')
  const dockView = mount(dockSlot.render, { sessionId: 'sess-1', ...dockInjected })
  const dockText = textOf(dockView.tree)
  assert.ok(dockText.includes('Executing'))
  assert.ok(dockText.includes('1/2 tasks'))
  assert.ok(dockText.includes('2/4 workers'))
  assert.ok(dockText.includes('Val 1/3'))
  for (const btn of findAll(dockView.tree, n => n.type === 'button')) {
    assert.equal(btn.props.type, 'button')
  }
  const pauseBtn = findAll(dockView.tree, n => n.type === 'button' && textOf(n) === 'Pause')[0]
  await pauseBtn.props.onClick()
  assert.equal(ctx.executedCommands.at(-1).line, '/mission pause')
  const boardBtn = findAll(dockView.tree, n => n.type === 'button' && textOf(n) === 'Board')[0]
  boardBtn.props.onClick()
  assert.equal(ctx.openedTabs.at(-1).kind, 'missionBoard')
  dockView.unmount()

  // Render MissionBoardTab & MissionBoardTabTitle.
  const boardSlot = registeredSlots.get('sidebar.right.pane.tab')
  const boardView = mount(boardSlot.render, { sessionId: 'sess-1', ...boardSlot.entry.inject('sess-1') })
  const sectionToggle = id => findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === id)[0]
  assert.equal(sectionToggle('tasks').props['aria-expanded'], true)
  assert.equal(sectionToggle('validation').props['aria-expanded'], true)
  for (const collapsedId of ['milestones', 'contract', 'artifacts', 'validationHistory', 'integration']) {
    assert.equal(sectionToggle(collapsedId).props['aria-expanded'], false)
  }
  const initialBoardText = textOf(boardView.tree)
  assert.ok(initialBoardText.includes('Patch token parser'))
  assert.ok(initialBoardText.includes('@mw-t2-b'))
  assert.ok(initialBoardText.includes('mission/m-42/t2'))
  assert.ok(initialBoardText.includes('RETRY'))
  assert.ok(initialBoardText.includes('Missing edge test'))
  assert.ok(initialBoardText.includes('Validation history (1)'))
  assert.ok(initialBoardText.includes('integrated'))
  assert.ok(initialBoardText.includes('commit abcdef12'))
  assert.ok(initialBoardText.includes('42s'))
  assert.ok(initialBoardText.includes('deepseek-v4.1-flash'))

  // Expand collapsed sections and verify all P1-7 observability details.
  for (const collapsedId of ['milestones', 'contract', 'artifacts', 'validationHistory']) {
    sectionToggle(collapsedId).props.onClick()
  }
  boardView.rerender()
  const boardText = textOf(boardView.tree)
  assert.ok(boardText.includes('M1 — Core refactor'))
  assert.ok(boardText.includes('1/2 tasks'))
  assert.ok(boardText.includes('Scrutiny: PASS'))
  assert.ok(boardText.includes('User Testing: RETRY'))
  assert.ok(boardText.includes('Validation history (1)'))
  assert.ok(boardText.includes('round 1 · attempt 1'))
  assert.ok(boardText.includes('abcdef12'))
  assert.ok(boardText.includes('42s'))
  assert.ok(boardText.includes('A1 — Login rejects expired token'))
  assert.ok(boardText.includes('FAIL'))
  assert.ok(boardText.includes('Observed 200 instead of 401'))
  assert.ok(boardText.includes('integrated'))
  assert.ok(boardText.includes('commit abcdef12'))
  assert.ok(boardText.includes('deepseek-v4.1-flash'))

  // Click-through: the board's artifact button must call the injected handler
  // with (kind, name, tabInfo), not (sessionId, kind) — the P0 caught by UX review.
  const openedArtifacts = []
  const originalOpenResource = ctx.sidebarRight?.openResource
  if (ctx.sidebarRight) ctx.sidebarRight.openResource = (address, options) => openedArtifacts.push({ address, options })
  const artifactButton = findAll(boardView.tree, n => n.type === 'button' && n.props?.title === 'Plan')[0]
  assert.ok(artifactButton)
  artifactButton.props.onClick()
  assert.equal(openedArtifacts.length, 1)
  assert.equal(openedArtifacts[0].address, 'dsh-resource://mission-pilot/sess-1/plan')
  assert.equal(openedArtifacts[0].options.preferNewPane, true)
  if (ctx.sidebarRight && originalOpenResource) ctx.sidebarRight.openResource = originalOpenResource
  boardView.unmount()

  const titleSlot = registeredSlots.get('sidebar.right.pane.tab.title')
  const titleView = mount(titleSlot.render, { sessionId: 'sess-1', ...titleSlot.entry.inject('sess-1') })
  assert.equal(textOf(titleView.tree), 'Mission · 1/2')
  titleView.unmount()

  // Render MissionHeaderAction & MissionSessionBadge.
  const headerSlot = registeredSlots.get('conversation.session.header.actions')
  const headerView = mount(headerSlot.render, { sessionId: 'sess-1', ...headerSlot.entry.inject('sess-1') })
  assert.ok(textOf(headerView.tree).includes('Mission 1/2'))
  headerView.unmount()

  const badgeSlot = registeredSlots.get('sidebar.session.row.leading')
  const badgeView = mount(badgeSlot.render, { sessionId: 'sess-1', ...badgeSlot.entry.inject() })
  assert.equal(badgeView.tree.props['data-mission-session-badge'], 'active')
  badgeView.unmount()

  // Verify /mission commandUi.decorate is NOT registered (Tab inserts /mission chip via input.hint),
  // while buildCommandOptions remains intact for reference.
  assert.equal(decoratedCommand, null)
  const opts = mod.__internals.buildCommandOptions(ctx)
  assert.deepEqual(plain(opts.map(o => o.id)), ['status', 'models', 'doctor', 'board', 'history', 'worktrees', 'advise', 'pause', 'resume', 'rescue', 'clear'])
  const clearOpt = opts.find(o => o.id === 'clear')
  assert.ok(clearOpt.confirmation && clearOpt.confirmation.title && clearOpt.confirmation.confirmLabel)

  // Disposer cleans up EVERYTHING (HMR-safe) and is idempotent.
  dispose()
  dispose()
  assert.equal(registeredSlots.size, 0)
  assert.equal(registeredTabs.length, 0)
  assert.equal(decoratedCommand, null)
  assert.equal(injectedStyle, null)
  assert.ok(ctx.disposed.includes('locale:missionPilot'))
  assert.equal(slotDisposed.length, 10)
})

test('apply(ctx) degrades gracefully when optional services are absent', () => {
  const { React } = createReactHarness()
  const { mod } = loadClient(React)
  const registered = []
  const dispose = mod.apply({
    slots: {
      inject(name, cb) { cb() },
      register(entry, render) {
        registered.push(entry.name)
        return () => {}
      },
    },
    configForms: { get: id => ({ id }) },
  })
  assert.ok(registered.includes('plugins.row.config'))
  assert.equal(typeof dispose, 'function')
  dispose()
})

test('locale/en.json points to English docs/DETAIL.md and locale/vi.json points to Vietnamese docs/DETAIL.vi.md', () => {
  const en = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))
  const vi = JSON.parse(readFileSync(new URL('../locale/vi.json', import.meta.url), 'utf8'))

  assert.equal(en.meta.detail, 'docs/DETAIL.md')
  assert.equal(vi.meta.detail, 'docs/DETAIL.vi.md')

  const enDoc = readFileSync(new URL('../docs/DETAIL.md', import.meta.url), 'utf8')
  const viDoc = readFileSync(new URL('../docs/DETAIL.vi.md', import.meta.url), 'utf8')
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')

  assert.ok(enDoc.includes('Workflow in DSH WebUI'))
  assert.ok(enDoc.includes('PlanReviewPanel'))
  assert.ok(enDoc.includes('PASS_WITH_NOTES'))
  assert.ok(enDoc.includes('ToolsService.guard'))
  assert.ok(enDoc.includes('/mission rescue'))
  assert.ok(enDoc.includes('/mission gc --prune-kept'))
  assert.ok(enDoc.includes('/mission clear --force'))
  assert.ok(enDoc.includes('DSH_HOME'))
  assert.ok(enDoc.includes('2.36'))

  assert.ok(viDoc.includes('Luồng hoạt động trên DSH WebUI'))
  assert.ok(viDoc.includes('PlanReviewPanel'))
  assert.ok(viDoc.includes('PASS_WITH_NOTES'))
  assert.ok(viDoc.includes('ToolsService.guard'))
  assert.ok(viDoc.includes('/mission rescue'))
  assert.ok(viDoc.includes('/mission gc --prune-kept'))
  assert.ok(viDoc.includes('/mission clear --force'))
  assert.ok(viDoc.includes('DSH_HOME'))
  assert.ok(viDoc.includes('2.36'))

  assert.ok(readme.includes('docs/DETAIL.md'))
  assert.ok(readme.includes('docs/DETAIL.vi.md'))
  assert.ok(readme.includes('ToolsService.guard'))
  assert.ok(readme.includes('outputSchema'))
})

test('(a) openMissionBoard respects sidebarRight.mounted, prefers commandTarget->openTabFromTarget, falls back to openTab without params, and catches throws', async () => {
  const { React } = createReactHarness()
  const { mod } = loadClient(React)
  const { openMissionBoard } = mod.__internals

  // 1. mounted mismatch or undefined returns false without opening
  const calls = []
  const mounted = createObservable('sess-other')
  const ctxMismatch = {
    sidebarRight: {
      mounted,
      commandTarget: () => ({ sessionId: 'sess-other', paneId: 'p1', host: 'dock' }),
      openTabFromTarget: (kind, target) => calls.push(['fromTarget', kind, target]),
      openTab: (...args) => calls.push(['openTab', ...args]),
    },
  }
  assert.equal(openMissionBoard(ctxMismatch, 'sess-1'), false)
  mounted.set(undefined)
  assert.equal(openMissionBoard(ctxMismatch, 'sess-1'), false)
  assert.equal(calls.length, 0)

  // 2. mounted matches and commandTarget(null) returns target -> uses openTabFromTarget
  mounted.set('sess-1')
  assert.equal(openMissionBoard(ctxMismatch, 'sess-1'), true)
  assert.deepEqual(plain(calls), [['fromTarget', 'missionBoard', { sessionId: 'sess-other', paneId: 'p1', host: 'dock' }]])

  // 3. commandTarget(null) returns undefined -> falls back to openTab(kind) with NO { params: { sessionId } }
  const openTabCalls = []
  const ctxFallbackOpenTab = {
    sidebarRight: {
      mounted: createObservable('sess-1'),
      commandTarget: () => undefined,
      openTabFromTarget: () => { throw new Error('must not be called') },
      openTab: (...args) => openTabCalls.push(args),
    },
  }
  assert.equal(openMissionBoard(ctxFallbackOpenTab, 'sess-1'), true)
  assert.deepEqual(plain(openTabCalls), [['missionBoard']])

  // 4. openTab / openTabFromTarget throwing -> caught and returns false
  const ctxThrows = {
    sidebarRight: {
      mounted: createObservable('sess-1'),
      commandTarget: () => undefined,
      openTabFromTarget: () => {},
      openTab: () => { throw new Error('sidebarRight: no session surface is mounted') },
    },
  }
  assert.equal(openMissionBoard(ctxThrows, 'sess-1'), false)
})

test('(b) MissionForm conflict (mutate=false) preserves staged draft, updates base/revision, shows sticky bar + Apply again, and shows inherited routes', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionForm } = mod.__internals

  const form = createMockForm({
    lead: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    maxWorkers: 2,
  }, 1)
  const ctx = createMockCtx({
    form,
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  const view = mount(MissionForm, { ctx })
  await flush()
  view.rerender()

  // Clean state: no sticky bar, inherit roles show effective inherited route text.
  assert.equal(findAll(view.tree, n => n.props?.['data-mission-unsaved-bar'] !== undefined).length, 0)
  const initialText = textOf(view.tree)
  assert.ok(initialText.includes('Effective inherited route: deepseek/deepseek-reasoner@high'))

  // Edit maxWorkers to 5 and validator to deepseek-chat -> sticky bar appears near top.
  findAll(view.tree, n => n.props?.id === 'mp-max-workers')[0].props.onChange({ target: { value: '5' } })
  view.rerender()
  findAll(view.tree, n => n.props?.id === 'mp-validator-provider')[0].props.onChange({ target: { value: 'deepseek' } })
  view.rerender()
  findAll(view.tree, n => n.props?.id === 'mp-validator-model')[0].props.onChange({ target: { value: 'deepseek-chat' } })
  view.rerender()
  assert.equal(findAll(view.tree, n => n.props?.['data-mission-unsaved-bar'] !== undefined).length, 1)
  assert.ok(textOf(view.tree).includes('Effective inherited route: deepseek/deepseek-chat'))

  // Simulate concurrent external change to revision 2 (lead changed, maxWorkers=4), then save against revision 1 -> mutate returns false.
  form.push({
    value: {
      lead: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' },
      maxWorkers: 4,
    },
    revision: 2,
  })
  view.rerender()

  const saveBtn = findAll(view.tree, n => n.type === 'button' && textOf(n).includes('Save configuration'))[0]
  await saveBtn.props.onClick()
  view.rerender()

  // Staged draft MUST be preserved (maxWorkers='5', validator='deepseek-chat'), while base/revision updated to 2.
  assert.equal(findAll(view.tree, n => n.props?.id === 'mp-max-workers')[0].props.value, '5')
  assert.equal(findAll(view.tree, n => n.props?.id === 'mp-validator-model')[0].props.value, 'deepseek-chat')
  const applyAgain = findAll(view.tree, n => n.type === 'button' && textOf(n) === 'Apply again')[0]
  assert.ok(applyAgain, 'Apply again affordance must be rendered on conflict')

  // Clicking Apply again retries against revision 2 and sends diff relative to new base (includes lead + validator + maxWorkers).
  await applyAgain.props.onClick()
  view.rerender()
  assert.equal(form.mutateCalls.length, 2)
  assert.equal(form.mutateCalls[1].revision, 2)
  const retryOps = plain(form.mutateCalls[1].ops)
  assert.ok(retryOps.some(op => op.path[0] === 'maxWorkers' && op.value === 5))
  assert.ok(retryOps.some(op => op.path[0] === 'validator' && op.path[1] === 'model' && op.value === 'deepseek-chat'))
  assert.equal(findAll(view.tree, n => n.props?.['data-mission-unsaved-bar'] !== undefined).length, 0)
  view.unmount()
})

test('(c) missing-label gating: stored provider/model/effort are only marked missing when catalog.status === ready', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { RoleSection, toDraft, createLocalTranslator } = mod.__internals

  const t = createLocalTranslator('en')
  const draft = toDraft({
    worker: { provider: 'legacy-provider', model: 'legacy-model', reasoningEffort: 'ultra' },
  })

  for (const status of ['loading', 'error']) {
    const view = mount(RoleSection, {
      role: 'worker',
      draft,
      catalog: { status, groups: [], failures: [] },
      disabled: false,
      onProvider: () => {},
      onModel: () => {},
      onEffort: () => {},
      t,
    })
    const text = textOf(view.tree)
    assert.equal(text.includes('no longer in catalog'), false, `must not show missing label when catalog is ${status}`)
    assert.equal(text.includes('no longer supported'), false, `must not show unsupported effort label when catalog is ${status}`)
    // Stored values still appear as selectable options so <select> preserves value.
    assert.equal(findAll(view.tree, n => n.props?.id === 'mp-worker-provider')[0].props.value, 'legacy-provider')
    assert.equal(findAll(view.tree, n => n.props?.id === 'mp-worker-model')[0].props.value, 'legacy-model')
    assert.equal(findAll(view.tree, n => n.props?.id === 'mp-worker-reasoning')[0].props.value, 'ultra')
    view.unmount()
  }

  const readyView = mount(RoleSection, {
    role: 'worker',
    draft,
    catalog: { status: 'ready', groups: SAMPLE_GROUPS, failures: [] },
    disabled: false,
    onProvider: () => {},
    onModel: () => {},
    onEffort: () => {},
    t,
  })
  const readyText = textOf(readyView.tree)
  assert.ok(readyText.includes('legacy-provider (no longer in catalog)'))
  assert.ok(readyText.includes('legacy-model (no longer in catalog)'))
  assert.ok(readyText.includes('ultra (no longer supported)'))
  readyView.unmount()
})

test('(d) missionBoard tab definition registers localized guide entry (id board, order 28) in en and vi', () => {
  const { React } = createReactHarness()
  const { mod } = loadClient(React)
  const registeredTabs = []
  const ctx = createMockCtx({ localeActive: 'vi' })
  ctx.slots = { inject: (_n, cb) => { cb(); return () => {} }, register: () => () => {} }
  ctx.sidebarRightTabs = { register: def => { registeredTabs.push(def); return () => {} } }

  const dispose = mod.apply(ctx)
  assert.equal(registeredTabs.length, 2)
  const boardDefinition = registeredTabs.find(def => def.kind === 'missionBoard')
  const artifactDefinition = registeredTabs.find(def => def.kind === 'missionArtifact')
  assert.ok(boardDefinition)
  assert.ok(artifactDefinition)
  assert.equal(artifactDefinition.multiple, true)
  assert.equal(artifactDefinition.patterns.length, 1)
  assert.equal(artifactDefinition.patterns[0], 'dsh-resource://mission-pilot/**')
  assert.equal(artifactDefinition.canOpen('dsh-resource://mission-pilot/s1/plan'), true)
  assert.equal(artifactDefinition.canOpen('dsh-resource://mission-pilot/s1/bad'), false)
  const [guideEntry] = boardDefinition.guide
  assert.equal(guideEntry.id, 'board')
  assert.equal(guideEntry.order, 28)
  assert.equal(guideEntry.title(), 'Bảng Mission')
  assert.ok(guideEntry.description().includes('Mission'))

  ctx.locale.setActive('en')
  assert.equal(guideEntry.title(), 'Mission Board')
  assert.ok(guideEntry.description().includes('Mission'))
  dispose()
})

test('(e) MissionForm uses props.form when supplied (ConfigForm and DSH ConfigPageForm shapes) and slot forwards props.form', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionForm } = mod.__internals

  // 1. ConfigForm passed via props.form takes precedence over ctx.configForms.get()
  const propForm = createMockForm({ maxWorkers: 7 }, 3)
  const fallbackForm = createMockForm({ maxWorkers: 1 }, 1)
  const ctx = createMockCtx({
    form: fallbackForm,
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  const view1 = mount(MissionForm, { ctx, form: propForm })
  await flush()
  view1.rerender()
  assert.equal(findAll(view1.tree, n => n.props?.id === 'mp-max-workers')[0].props.value, '7')
  view1.unmount()

  // 2. DSH ConfigPageForm ({ state, mutate }) passed via props.form works including conflict recovery on re-render
  const pageMutateCalls = []
  let pageForm = {
    state: { status: 'ready', value: { maxWorkers: 2 }, revision: 10, writable: true },
    mutate: async (ops, revision) => {
      pageMutateCalls.push({ ops, revision })
      return pageMutateCalls.length > 1
    },
  }
  const view2 = mount(MissionForm, { ctx, form: pageForm })
  await flush()
  view2.rerender()
  findAll(view2.tree, n => n.props?.id === 'mp-max-workers')[0].props.onChange({ target: { value: '5' } })
  view2.rerender()
  await findAll(view2.tree, n => n.type === 'button' && textOf(n).includes('Save configuration'))[0].props.onClick()
  // Parent PluginManagerPage re-renders with recovered state (revision 11, maxWorkers 3)
  pageForm = {
    ...pageForm,
    state: { status: 'ready', value: { maxWorkers: 3 }, revision: 11, writable: true },
  }
  view2.rerender({ ctx, form: pageForm })
  assert.equal(findAll(view2.tree, n => n.props?.id === 'mp-max-workers')[0].props.value, '5')
  const applyAgainBtn = findAll(view2.tree, n => n.type === 'button' && textOf(n) === 'Apply again')[0]
  assert.ok(applyAgainBtn)
  await applyAgainBtn.props.onClick()
  assert.equal(pageMutateCalls[1].revision, 11)
  assert.deepEqual(plain(pageMutateCalls[1].ops), [{ op: 'set', path: ['maxWorkers'], value: 5 }])
  view2.unmount()

  // 3. plugins.row.config slot render passes props.form to MissionForm
  const registeredSlots = new Map()
  const slotCtx = createMockCtx({
    form: fallbackForm,
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  slotCtx.slots = {
    inject: (_n, cb) => { cb(); return () => {} },
    register: (entry, render) => { registeredSlots.set(entry.name, { entry, render }); return () => {} },
  }
  const dispose = mod.apply(slotCtx)
  const rowSlot = registeredSlots.get('plugins.row.config')
  const slotView = mount(rowSlot.render, { view: 'page', form: propForm })
  await flush()
  slotView.rerender()
  assert.equal(findAll(slotView.tree, n => n.props?.id === 'mp-max-workers')[0].props.value, '7')
  slotView.unmount()
  dispose()
})

test('mission artifact address parser and openResource helper (deep-link)', () => {
  const { React } = createReactHarness()
  const { mod } = loadClient(React)
  const internals = mod.__internals
  const address = internals.missionArtifactAddress('sess-1', 'plan')
  assert.equal(address, 'dsh-resource://mission-pilot/sess-1/plan')
  const parsed = internals.parseMissionArtifactAddress(address)
  assert.equal(parsed.sessionId, 'sess-1')
  assert.equal(parsed.kind, 'plan')
  assert.equal(parsed.name, null)
  assert.equal(internals.parseMissionArtifactAddress('dsh-resource://mission-pilot/sess-1/bad'), null)
  assert.equal(internals.parseMissionArtifactAddress('dsh-resource://mission-pilot/sess-1/report/../../etc/passwd'), null)
  assert.equal(internals.parseMissionArtifactAddress('dsh-resource://other/sess-1/plan'), null)
  const report = internals.missionArtifactAddress('sess-1', 'report', 'candidate-run1.md')
  assert.equal(internals.parseMissionArtifactAddress(report).name, 'candidate-run1.md')

  let opened = null
  const tabInfo = { tab: { actions: { openResource: (addr, opts) => { opened = { addr, opts } } } } }
  assert.equal(internals.openMissionArtifact({}, 'sess-1', 'contract', undefined, tabInfo), true)
  assert.equal(opened.addr, 'dsh-resource://mission-pilot/sess-1/contract')
  assert.equal(opened.opts.preferNewPane, true)
  assert.equal(internals.openMissionArtifact({}, 'sess-1', 'bad', undefined, tabInfo), false)
})

test('Cordis inject enforcement: remote.commands and uiSession never throw without inject error', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionDock, MissionBoardTab, executeMissionCommand } = mod.__internals

  const face = createObservable({
    id: 'm-cordis',
    title: 'Cordis test',
    phase: 'executing',
    paused: true,
    maxWorkers: 8,
    runningWorkers: 0,
    runningValidators: 0,
    roundsUsed: 0,
    maxValidationRounds: 3,
    tasks: [],
  })
  const baseCtx = createMockCtx()
  const injectedSet = new Set(mod.inject)
  const services = {
    slots: {
      inject(_name, cb) { return cb() },
      register(entry, render) { registeredSlots.set(entry.name, { entry, render }); return () => {} },
    },
    configForms: baseCtx.configForms,
    'remote.commands': baseCtx.remote.commands,
    'remote.session': baseCtx.remote.session,
    sessions: {
      binding: id => (id === 'sess-1' ? { session: { projections: { faceOf: key => (key === 'mission' ? face : null) } } } : undefined),
      subagentAddress: () => undefined,
    },
    sidebarRight: baseCtx.sidebarRight,
    sidebarRightTabs: { register: def => { registeredTabs.push(def); return () => {} } },
    commandUi: { decorate: () => () => {} },
    locale: baseCtx.locale,
    resources: { register: () => () => {} },
    uiSession: { adapter: { current: { getSnapshot: () => ({ key: 'sess-1' }) } } },
  }
  const registeredSlots = new Map()
  const registeredTabs = []

  const makeCordisProxy = allowed => {
    const remoteProxy = new Proxy({}, {
      get(_target, prop) {
        if (prop === '$on') {
          if (!allowed.has('remote')) throw new Error('cannot get property "remote" without inject')
          return baseCtx.remote.$on
        }
        const key = `remote.${String(prop)}`
        if (!allowed.has(key)) throw new Error(`cannot get property "${key}" without inject`)
        return services[key]
      },
    })
    return new Proxy({}, {
      get(_target, prop) {
        if (prop === 'get') return name => services[name]
        if (prop === 'on') return baseCtx.on
        if (prop === 'effect') return () => () => {}
        if (prop === 'inject') {
          return (deps, cb) => {
            const childAllowed = new Set(allowed)
            for (const dep of deps) childAllowed.add(dep)
            cb(makeCordisProxy(childAllowed))
            return { dispose() {} }
          }
        }
        if (prop === 'remote') {
          if (!allowed.has('remote')) throw new Error('cannot get property "remote" without inject')
          return remoteProxy
        }
        if (!allowed.has(String(prop))) {
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        }
        return services[String(prop)]
      },
    })
  }
  const cordisCtx = makeCordisProxy(injectedSet)

  assert.ok(mod.inject.includes('remote.commands'))
  const dispose = mod.apply(cordisCtx)

  // Artifact tab canOpen reads uiSession safely even though uiSession is not in mod.inject.
  const artifactTab = registeredTabs.find(t => t.kind === 'missionArtifact')
  assert.equal(artifactTab.canOpen('dsh-resource://mission-pilot/sess-1/plan'), true)
  assert.equal(artifactTab.canOpen('dsh-resource://mission-pilot/sess-other/plan'), false)

  // MissionDock Resume & Rescue execute through remote.commands without throwing.
  const dockSlot = registeredSlots.get('conversation.input.dock')
  const dock = mount(dockSlot.render, { sessionId: 'sess-1', ...dockSlot.entry.inject('sess-1') })
  findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Resume')[0].props.onClick()
  await flush()
  assert.equal(baseCtx.executedCommands.at(-1).line, '/mission resume')
  findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Rescue')[0].props.onClick()
  await flush()
  assert.equal(baseCtx.executedCommands.at(-1).line, '/mission rescue')
  dock.unmount()

  // MissionBoardTab also runs Resume/Rescue cleanly with cordisCtx.
  const board = mount(MissionBoardTab, { ctx: cordisCtx, sessionId: 'sess-1', missionFace: face })
  findAll(board.tree, n => n.type === 'button' && textOf(n) === 'Rescue')[0].props.onClick()
  await flush()
  assert.equal(baseCtx.executedCommands.at(-1).line, '/mission rescue')
  board.unmount()

  // Even on a strict un-injected proxy whose ctx.remote.commands throws, executeMissionCommand falls back to ctx.get('remote.commands').
  const uninjectedCtx = {
    get: name => (name === 'remote.commands' ? baseCtx.remote.commands : undefined),
    remote: {
      get commands() {
        throw new Error('cannot get property "remote.commands" without inject')
      },
    },
  }
  const fallbackRes = await executeMissionCommand(uninjectedCtx, 'sess-1', '/mission resume')
  assert.equal(fallbackRes.ok, true)
  assert.equal(baseCtx.executedCommands.at(-1).line, '/mission resume')

  // When genuinely unavailable, returns structured error rather than throwing.
  const missingRes = await executeMissionCommand({}, 'sess-1', '/mission rescue')
  assert.equal(missingRes.ok, false)
  assert.match(missingRes.message, /unavailable/)

  dispose()
})

test('MissionDock aligns width to chat composer, truncates long titles cleanly, and toggles bounded details drawer', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionDock, S } = mod.__internals

  // Width and max-height sizing align with DSH chat content / TodoPanel constraints.
  assert.equal(S.dock.boxSizing, 'border-box')
  assert.equal(S.dock.margin, '0 auto')
  assert.ok(String(S.dock.width).includes('--dsh-composer-side-clearance'))
  assert.ok(String(S.dock.width).includes('--dsh-composer-dock-inset'))
  assert.ok(String(S.dock.maxWidth).includes('--dsh-composer-card-max-width'))
  assert.ok(S.dock.maxHeight)
  assert.equal(S.dockTitle.textOverflow, 'ellipsis')
  assert.equal(S.dockTitle.whiteSpace, 'nowrap')
  assert.equal(S.dockTitle.minWidth, 0)

  const longTitle = 'Phân tích, đánh giá & hướng dẫn triển khai GithubStarsManager'
  const face = createObservable({
    id: 'm-long',
    title: longTitle,
    objective: 'Detailed architecture review and implementation guide for GithubStarsManager repository',
    phase: 'executing',
    paused: true,
    approved: true,
    maxWorkers: 8,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: true,
    roundsUsed: 0,
    attemptsRun: 1,
    maxValidationRounds: 3,
    lastValidation: { verdict: 'ERROR', summary: 'Validator timed out waiting on build step' },
    tasks: [
      { id: 't1', subject: 'Inspect repository structure', status: 'completed' },
      { id: 't2', subject: 'Analyze star sync service and rate limiting', status: 'in_progress' },
    ],
    keptWorktreesCount: 1,
    updatedAt: Date.now(),
  })

  const ctx = createMockCtx()
  const dock = mount(MissionDock, {
    ctx,
    sessionId: 's-long',
    missionFace: face,
    onRunCommand: async () => ({ ok: false, message: 'remote.commands.execute unavailable' }),
  })

  // Collapsed by default: shows compact status, counts, verdict, and toggle button, but hides details drawer.
  assert.equal(findAll(dock.tree, n => n.props?.['data-mission-dock-details'] !== undefined).length, 0)
  const toggleBtn = findAll(dock.tree, n => n.props?.['data-mission-dock-toggle'] !== undefined)[0]
  assert.ok(toggleBtn)
  assert.equal(toggleBtn.props['aria-expanded'], false)
  const collapsedText = textOf(dock.tree)
  assert.ok(collapsedText.includes('5/7') === false && collapsedText.includes('1/2 tasks'))
  assert.ok(collapsedText.includes('0/8 workers'))
  assert.ok(collapsedText.includes('Val 0/3'))
  assert.ok(collapsedText.includes('ERROR'))
  assert.ok(collapsedText.includes('1 kept worktree'))

  // Expanding reveals full wrapped title, objective, validation summary, stopping warning, and tasks.
  toggleBtn.props.onClick()
  dock.rerender()
  const toggleBtnOpen = findAll(dock.tree, n => n.props?.['data-mission-dock-toggle'] !== undefined)[0]
  assert.equal(toggleBtnOpen.props['aria-expanded'], true)
  const details = findAll(dock.tree, n => n.props?.['data-mission-dock-details'] !== undefined)[0]
  assert.ok(details)
  assert.equal(details.props.style.overflowY, 'auto')
  const detailsText = textOf(details)
  assert.ok(detailsText.includes(longTitle))
  assert.ok(detailsText.includes('Detailed architecture review'))
  assert.ok(detailsText.includes('Validator timed out waiting on build step'))
  assert.ok(detailsText.includes('t2 — Analyze star sync service'))

  // Clicking Rescue surfaces inline error cleanly without breaking layout.
  findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Rescue')[0].props.onClick()
  await flush()
  dock.rerender()
  const errEl = findAll(dock.tree, n => n.props?.['data-mission-dock-error'] !== undefined)[0]
  assert.ok(errEl)
  assert.equal(errEl.props.role, 'alert')
  assert.ok(textOf(errEl).includes('remote.commands.execute unavailable'))

  dock.unmount()
})

test('MissionDock and MissionBoardTab surface validation attemptsRun alongside Val X/Y when attemptsRun > roundsUsed', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionDock, MissionBoardTab } = mod.__internals

  const face = createObservable({
    id: 'm-attempts',
    title: 'Validation attempts display',
    phase: 'executing',
    paused: true,
    maxWorkers: 8,
    runningWorkers: 0,
    runningValidators: 0,
    roundsUsed: 0,
    attemptsRun: 3,
    maxValidationRounds: 3,
    lastValidation: { verdict: 'ERROR', summary: 'Guard denied structured_output' },
    tasks: [],
  })

  // English locale
  const ctxEn = createMockCtx({ localeActive: 'en' })
  const dockEn = mount(MissionDock, { ctx: ctxEn, sessionId: 's-att', missionFace: face })
  const boardEn = mount(MissionBoardTab, { ctx: ctxEn, sessionId: 's-att', missionFace: face })
  for (const view of [dockEn, boardEn]) {
    const pill = findAll(view.tree, n => n.props?.['data-mission-validation-attempts'] !== undefined)[0]
    assert.ok(pill, 'attempts pill must render when attemptsRun > roundsUsed')
    assert.equal(textOf(pill), '3 tries (3 err)')
    assert.ok(String(pill.props.title).includes('0/3'))
    assert.ok(String(pill.props.title).includes('3'))
  }
  dockEn.unmount()
  boardEn.unmount()

  // Vietnamese locale
  const ctxVi = createMockCtx({ localeActive: 'vi' })
  const dockVi = mount(MissionDock, { ctx: ctxVi, sessionId: 's-att', missionFace: face })
  const pillVi = findAll(dockVi.tree, n => n.props?.['data-mission-validation-attempts'] !== undefined)[0]
  assert.ok(pillVi)
  assert.equal(textOf(pillVi), '3 lượt (3 lỗi)')
  assert.ok(String(pillVi.props.title).includes('0/3'))
  dockVi.unmount()

  // Hidden when attemptsRun === roundsUsed
  face.set({ ...face.getSnapshot(), roundsUsed: 1, attemptsRun: 1 })
  const dockClean = mount(MissionDock, { ctx: ctxEn, sessionId: 's-att', missionFace: face })
  assert.equal(findAll(dockClean.tree, n => n.props?.['data-mission-validation-attempts'] !== undefined).length, 0)
  dockClean.unmount()
})

test('taskStatusStyle, taskSecondaryText, task filters, and live elapsed ticker compute semantic styles and durations', () => {
  const { React, mount } = createReactHarness()
  const intervals = []
  let nowValue = 10_000
  const fakeDate = Object.assign(function FakeDate(...args) { return new Date(...args) }, {
    now: () => nowValue,
  })
  const { mod } = loadClient(React, {
    Date: fakeDate,
    setInterval(fn, ms) {
      const entry = { fn, ms, cleared: false }
      intervals.push(entry)
      return entry
    },
    clearInterval(entry) {
      if (entry) entry.cleared = true
    },
  })
  const {
    S,
    taskStatusStyle,
    taskSecondaryText,
    resolveTaskDurationMs,
    MissionBoardTab,
    MissionDock,
    createLocalTranslator,
  } = mod.__internals

  assert.deepEqual(plain(taskStatusStyle('in_progress')), plain({ ...S.pill, ...S.pillActive }))
  assert.deepEqual(plain(taskStatusStyle('completed')), plain({ ...S.pill, ...S.pillSuccess }))
  assert.deepEqual(plain(taskStatusStyle('failed')), plain({ ...S.pill, ...S.pillError }))
  assert.equal(taskStatusStyle('pending'), S.pill)
  assert.deepEqual(plain(taskStatusStyle('blocked')), plain({ ...S.pill, ...S.pillWarn }))
  assert.equal(taskStatusStyle(undefined), S.pill)

  const tEn = createLocalTranslator('en')
  assert.equal(taskSecondaryText({ blockedBy: ['t1', 't2'], origin: 'fix', fixForAssertions: ['A1'] }, tEn), 'waiting: t1, t2 · origin: fix (A1)')
  assert.equal(taskSecondaryText({ origin: 'fix', fixForAssertions: [] }, tEn), 'origin: fix')
  assert.equal(taskSecondaryText({ origin: 'plan', lastSummary: 'ignored' }, tEn), null)

  assert.equal(resolveTaskDurationMs({ status: 'in_progress', startedAt: 4_000, finishedAt: null, durationMs: 1_000 }, 10_000), 6_000)
  assert.equal(resolveTaskDurationMs({ status: 'pending', startedAt: 4_000, finishedAt: null, durationMs: 1_000 }, 10_000), 1_000)
  assert.equal(resolveTaskDurationMs({ status: 'completed', startedAt: 4_000, finishedAt: 9_000, durationMs: 5_000 }, 25_000), 5_000)

  const face = createObservable({
    id: 'm-live',
    title: 'Live run',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 3,
    runningWorkers: 1,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    tasks: [
      { id: 't1', subject: 'Running worker', status: 'in_progress', startedAt: 5_000, finishedAt: null, durationMs: 1_000 },
      { id: 't2', subject: 'Done worker', status: 'completed', startedAt: 1_000, finishedAt: 4_000, durationMs: 3_000 },
      { id: 't3', subject: 'Conflicted fix', status: 'completed', origin: 'fix', fixForAssertions: ['A2'], blockedBy: ['t2'], integrationStatus: 'conflict', conflictFiles: ['a.js'], durationMs: 2_000 },
    ],
  })

  const ctx = createMockCtx()
  const board = mount(MissionBoardTab, { ctx, sessionId: 's1', missionFace: face })
  const dock = mount(MissionDock, { ctx, sessionId: 's1', missionFace: face })
  findAll(dock.tree, n => n.props?.['data-mission-dock-toggle'] !== undefined)[0].props.onClick()
  dock.rerender()

  assert.equal(intervals.filter(i => !i.cleared).length, 1, 'Board and Dock share a single ref-counted 1s leaf ticker while workers run')
  assert.ok(textOf(board.tree).includes('5s'))
  assert.ok(textOf(board.tree).includes('waiting: t2 · origin: fix (A2)'))
  assert.ok(textOf(dock.tree).includes('5s'))

  // Advance clock and fire interval tick -> running task updates to 12s while finished task stays 3s.
  nowValue = 17_000
  for (const timer of intervals) if (!timer.cleared) timer.fn()
  board.rerender()
  dock.rerender()
  assert.ok(textOf(board.tree).includes('12s'))
  assert.ok(textOf(board.tree).includes('3s'))
  assert.ok(textOf(dock.tree).includes('12s'))

  // Task filters: Running / Pending / Done / Problems / All include live counts and keep 2/3 tasks header count intact.
  const filterBtn = key => findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-task-filter'] === key)[0]
  assert.equal(textOf(filterBtn('all')), 'All (3)')
  assert.equal(textOf(filterBtn('running')), 'Running (1)')
  assert.equal(textOf(filterBtn('pending')), 'Pending (0)')
  assert.equal(textOf(filterBtn('done')), 'Done (2)')
  assert.equal(textOf(filterBtn('problems')), 'Problems (1)')
  assert.equal(filterBtn('all').props.style.color, S.dockBtnAccent.color)
  filterBtn('running').props.onClick()
  board.rerender()
  assert.equal(filterBtn('running').props['aria-pressed'], true)
  assert.ok(textOf(board.tree).includes('Running worker'))
  assert.equal(textOf(board.tree).includes('Conflicted fix'), false)
  assert.ok(textOf(board.tree).includes('2/3 tasks'))

  filterBtn('problems').props.onClick()
  board.rerender()
  assert.ok(textOf(board.tree).includes('Conflicted fix'))
  assert.equal(textOf(board.tree).includes('Running worker'), false)

  // Stopping workers clears tickers automatically.
  face.set({ ...face.getSnapshot(), runningWorkers: 0, runningValidators: 0 })
  board.rerender()
  dock.rerender()
  assert.equal(intervals.filter(i => !i.cleared).length, 0)
  board.unmount()
  dock.unmount()
})

test('Integration section shows branch, short SHAs, conflict/out_of_scope tasks, and never renders diff or copy-git buttons', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionBoardTab } = mod.__internals

  const face = createObservable({
    id: 'm-int',
    title: 'Worktree mission',
    objective: 'Integrate branches safely',
    phase: 'completed',
    paused: false,
    approved: true,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 1,
    attemptsRun: 1,
    maxValidationRounds: 3,
    integration: {
      branch: 'mission/m-int-integration',
      baseHead: '1111222233334444',
      headSha: '9999aaaabbbbcccc',
      worktreePath: '/tmp/wt/m-int',
      conflictTaskIds: ['t-conflict'],
    },
    tasks: [
      { id: 't-ok', subject: 'Clean change', status: 'completed', mode: 'worktree', integrationStatus: 'integrated', changedFiles: ['secret-changed-file.js'] },
      { id: 't-conflict', subject: 'Conflict change', status: 'completed', mode: 'worktree', integrationStatus: 'conflict', conflictFiles: ['x.js'] },
      { id: 't-oos', subject: 'Scope violation', status: 'completed', mode: 'worktree', integrationStatus: 'out_of_scope', scopeViolation: { violatingPaths: ['y.js'] } },
    ],
  })

  for (const localeActive of ['en', 'vi']) {
    const ctx = createMockCtx({ localeActive })
    const board = mount(MissionBoardTab, { ctx, sessionId: 's-int', missionFace: face })

    // Collapsed by default, yet header badge already exposes the branch name in monospace.
    const getToggle = () => findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === 'integration')[0]
    const toggle = getToggle()
    assert.ok(toggle, 'Integration section disclosure must render when integration.branch exists')
    assert.equal(toggle.props['aria-expanded'], false)
    assert.ok(textOf(board.tree).includes('mission/m-int-integration'))

    toggle.props.onClick()
    board.rerender()
    assert.equal(getToggle().props['aria-expanded'], true)

    const intSection = findAll(board.tree, n => n.props?.['data-mission-board-section'] === 'integration')[0]
    const intText = textOf(intSection)
    assert.ok(intText.includes('mission/m-int-integration'))
    assert.ok(intText.includes('11112222 → 9999aaaa'))
    assert.ok(intText.includes('1 (t-conflict)'))
    assert.ok(intText.includes('1 (t-oos)'))
    const monoBranch = findAll(intSection, n => n.type === 'code' && textOf(n) === 'mission/m-int-integration')[0]
    assert.ok(monoBranch && monoBranch.props.style?.fontFamily === 'monospace')

    // User constraint: NO diff text, NO git merge / checkout command, NO changed-file list, NO copy button.
    const fullBoardText = textOf(board.tree)
    assert.equal(/git\s+(merge|checkout|cherry-pick|diff)/i.test(fullBoardText), false)
    assert.equal(/\bdiff\b/i.test(intText), false)
    assert.equal(fullBoardText.includes('secret-changed-file.js'), false)
    const buttons = findAll(intSection, n => n.type === 'button')
    assert.equal(buttons.length, 1, 'Integration section must have only its collapse/expand disclosure button')
    board.unmount()
  }
})

test('MissionDock renders dismissible completed summary only when integration/finalSummary exists and requires confirm for non-stuck Rescue', async () => {
  const { React, mount } = createReactHarness()
  let nowValue = 50_000
  const timers = []
  const fakeDate = Object.assign(function FakeDate(...args) { return new Date(...args) }, {
    now: () => nowValue,
  })
  const { mod } = loadClient(React, {
    Date: fakeDate,
    setTimeout(fn, ms) {
      const entry = { fn, ms, cleared: false }
      timers.push(entry)
      return entry
    },
    clearTimeout(entry) {
      if (entry) entry.cleared = true
    },
  })
  const { MissionDock, S } = mod.__internals

  // 1. Completed WITHOUT integration.branch or finalSummary -> renders nothing.
  const face = createObservable({
    id: 'm-done-empty',
    title: 'Readonly finished',
    phase: 'completed',
    paused: false,
    approved: true,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 1,
    attemptsRun: 1,
    maxValidationRounds: 3,
    lastValidation: { verdict: 'PASS' },
    tasks: [],
  })
  const ctx = createMockCtx()
  const dock = mount(MissionDock, { ctx, sessionId: 's1', missionFace: face })
  assert.equal(dock.tree, null)

  // 2. Completed WITH integration.branch -> renders single compact summary row with Board + dismiss, keyed by mission.id.
  face.set({
    ...face.getSnapshot(),
    id: 'm-done-wt',
    title: 'Shipped feature',
    integration: { branch: 'mission/m-done-wt', headSha: 'deadbeef1234' },
  })
  dock.rerender()
  assert.ok(dock.tree, 'completed mission with integration.branch must render compact dock summary')
  assert.equal(dock.tree.props['data-mission-dock'], 'completed')
  const summaryText = textOf(dock.tree)
  assert.ok(summaryText.includes('Completed'))
  assert.ok(summaryText.includes('Shipped feature'))
  assert.ok(summaryText.includes('PASS'))
  assert.equal(findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Pause').length, 0)
  assert.equal(findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Rescue').length, 0)

  const boardBtn = findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Board')[0]
  assert.ok(boardBtn)
  boardBtn.props.onClick()
  assert.equal(ctx.openedTabs.at(-1).kind, 'missionBoard')

  // Dismiss hides summary for m-done-wt, then a new completed mission id shows again.
  const dismissBtn = findAll(dock.tree, n => n.type === 'button' && n.props['aria-label'] === 'Dismiss completed Mission summary')[0]
  assert.ok(dismissBtn)
  dismissBtn.props.onClick()
  dock.rerender()
  assert.equal(dock.tree, null)

  face.set({ ...face.getSnapshot(), id: 'm-done-wt-2', integration: null, finalSummary: 'All checks passed' })
  dock.rerender()
  assert.ok(dock.tree, 'new mission.id with finalSummary must render summary again')

  // 3. Rescue confirm when stoppingUnconfirmed === 0 and workers are running.
  face.set({
    id: 'm-active-rescue',
    title: 'Active run',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 2,
    runningWorkers: 1,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    tasks: [{ id: 't1', subject: 'Work', status: 'in_progress' }],
  })
  dock.rerender()
  const rescueBtn1 = findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Rescue')[0]
  assert.equal(rescueBtn1.props.style, S.dockBtn, 'Rescue must use plain S.dockBtn')
  rescueBtn1.props.onClick()
  dock.rerender()
  assert.equal(ctx.executedCommands.filter(c => c.line === '/mission rescue').length, 0, 'first Rescue click must only arm confirm')
  assert.ok(findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Confirm rescue')[0])

  // Any other action (e.g. Board) resets the Rescue confirm state.
  findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Board')[0].props.onClick()
  dock.rerender()
  assert.ok(findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Rescue')[0])

  // Re-arm and expire after 5s -> resets without running; second click within 5s executes '/mission rescue'.
  findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Rescue')[0].props.onClick()
  dock.rerender()
  nowValue += 6_000
  for (const t of timers) if (!t.cleared) t.fn()
  dock.rerender()
  assert.ok(findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Rescue')[0])

  findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Rescue')[0].props.onClick()
  dock.rerender()
  nowValue += 1_000
  findAll(dock.tree, n => n.type === 'button' && textOf(n) === 'Confirm rescue')[0].props.onClick()
  await flush()
  assert.equal(ctx.executedCommands.at(-1).line, '/mission rescue')
  dock.unmount()
})

test('Validation budget scope pills, per-milestone attempts/maxAttempts + budgetExhausted warn pill, and empty/no-tasks quick actions', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionDock, MissionBoardTab, S } = mod.__internals

  // 1. Empty board (no mission) renders Start guidance + Models/Worktrees/History quick actions.
  const ctxEn = createMockCtx({ localeActive: 'en' })
  const emptyBoard = mount(MissionBoardTab, { ctx: ctxEn, sessionId: 's-empty', missionFace: createObservable(null) })
  assert.equal(emptyBoard.tree.props['data-mission-board'], 'empty')
  assert.ok(textOf(emptyBoard.tree).includes('Start:'))
  for (const [label, cmd] of [['Models', '/mission models'], ['Worktrees', '/mission worktrees'], ['History', '/mission history']]) {
    const btn = findAll(emptyBoard.tree, n => n.type === 'button' && n.props?.role !== 'tab' && textOf(n) === label)[0]
    assert.ok(btn, `empty board must render ${label} quick action`)
    await btn.props.onClick()
    assert.equal(ctxEn.executedCommands.at(-1).line, cmd)
  }
  emptyBoard.unmount()

  // 2. Active mission with tasks.length === 0 also renders quick actions, budget scope pill, and milestone budget pills.
  const face = createObservable({
    id: 'm-budget',
    title: 'Scoped budget mission',
    phase: 'validating',
    paused: false,
    approved: false,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 1,
    stoppingUnconfirmed: 0,
    roundsUsed: 1,
    attemptsRun: 2,
    maxValidationRounds: 3,
    validationBudget: { scope: 'milestone', maxRounds: 3, used: 2, rounds: 1 },
    milestones: [
      { id: 'M1', title: 'Setup', status: 'validated', completed: 2, total: 2, attempts: 1, maxAttempts: 3, budgetExhausted: false },
      { id: 'M2', title: 'Hard gate', status: 'failed', completed: 1, total: 1, attempts: 3, maxAttempts: 3, budgetExhausted: true },
    ],
    tasks: [],
  })

  const dockVi = mount(MissionDock, { ctx: createMockCtx({ localeActive: 'vi' }), sessionId: 's-b', missionFace: face })
  assert.ok(textOf(dockVi.tree).includes('KĐ 1/3 · theo milestone'))
  dockVi.unmount()

  const board = mount(MissionBoardTab, { ctx: ctxEn, sessionId: 's-b', missionFace: face })
  assert.ok(textOf(board.tree).includes('Val 1/3 · per milestone'))
  assert.ok(textOf(board.tree).includes('Plan not yet approved'))
  assert.ok(findAll(board.tree, n => n.type === 'button' && textOf(n) === 'Models')[0])

  // Switch scope to mission -> updates pill label.
  face.set({ ...face.getSnapshot(), validationBudget: { scope: 'mission', maxRounds: 3, used: 2, rounds: 1 } })
  board.rerender()
  assert.ok(textOf(board.tree).includes('Val 1/3 · whole mission'))

  // Expand Milestones and verify attempts/maxAttempts + warn pill on budgetExhausted.
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === 'milestones')[0].props.onClick()
  board.rerender()
  const msText = textOf(board.tree)
  assert.ok(msText.includes('Budget 1/3'))
  assert.ok(msText.includes('Budget 3/3'))
  const exhaustedPill = findAll(board.tree, n => n.type === 'span' && textOf(n) === 'budget exhausted')[0]
  assert.ok(exhaustedPill)
  assert.equal(exhaustedPill.props.style.color, S.pillWarn.color)
  board.unmount()
})

test('Report buttons on task, lastValidation, and validationHistory open report artifacts, and MissionArtifactTab handles titles, JSON, and reload', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    MissionBoardTab,
    MissionArtifactTab,
    MissionArtifactTabTitle,
    missionArtifactAddress,
    parseMissionArtifactAddress,
  } = mod.__internals

  // Worker report basenames round-trip cleanly through parseMissionArtifactAddress.
  const workerAddr = missionArtifactAddress('s1', 'report', 'worker-t1-a1.md')
  assert.deepEqual(plain(parseMissionArtifactAddress(workerAddr)), {
    sessionId: 's1',
    kind: 'report',
    name: 'worker-t1-a1.md',
  })

  const opened = []
  const fakeTabInfo = { tab: { id: 'tab-board' } }
  const face = createObservable({
    id: 'm-rep',
    title: 'Report deep links',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 2,
    attemptsRun: 2,
    maxValidationRounds: 3,
    lastValidation: {
      validatorName: 'mv-1',
      verdict: 'RETRY',
      summary: 'Needs fix',
      blockers: ['Missing auth header check'],
      notes: ['Consider caching JWKS'],
      reportName: 'validator-m1-r2.md',
    },
    validationHistory: [
      { kind: 'scrutiny', verdict: 'PASS', round: 1, attempt: 1, headSha: '1234567890', durationMs: 12_000, reportName: 'validator-m1-r1.md' },
      { kind: 'user-testing', verdict: 'RETRY', round: 2, attempt: 2, headSha: 'abcdef1234', durationMs: 18_000, reportName: 'validator-m1-r2-ut.md' },
    ],
    tasks: [
      { id: 't1', subject: 'Implement auth', status: 'completed', mode: 'worktree', reportName: 'worker-t1-a1.md' },
    ],
  })

  const ctx = createMockCtx()
  const board = mount(MissionBoardTab, {
    ctx,
    sessionId: 's1',
    missionFace: face,
    useTabInfo: () => fakeTabInfo,
    onOpenArtifact: (kind, name, info) => opened.push({ kind, name, info }),
  })

  const boardText = textOf(board.tree)
  assert.ok(boardText.includes('Missing auth header check'))
  assert.ok(boardText.includes('Consider caching JWKS'))

  // 1. Task Report button
  const taskReportBtn = findAll(board.tree, n => n.type === 'button' && n.props?.title === 'worker-t1-a1.md')[0]
  assert.ok(taskReportBtn, 'task with reportName must render a Report button')
  taskReportBtn.props.onClick()
  assert.deepEqual(plain(opened.at(-1)), { kind: 'report', name: 'worker-t1-a1.md', info: fakeTabInfo })

  // 2. Last validation Open verdict report button
  const verdictReportBtn = findAll(board.tree, n => n.type === 'button' && textOf(n) === 'Open verdict report')[0]
  assert.ok(verdictReportBtn)
  verdictReportBtn.props.onClick()
  assert.deepEqual(plain(opened.at(-1)), { kind: 'report', name: 'validator-m1-r2.md', info: fakeTabInfo })

  // 3. Validation history (newest first) report buttons
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === 'validationHistory')[0].props.onClick()
  board.rerender()
  const histSection = findAll(board.tree, n => n.props?.['data-mission-board-section'] === 'validationHistory')[0]
  assert.ok(textOf(histSection).indexOf('round 2') < textOf(histSection).indexOf('round 1'), 'validationHistory must render newest first')
  const histReportBtn = findAll(histSection, n => n.type === 'button' && n.props?.title === 'validator-m1-r2-ut.md')[0]
  assert.ok(histReportBtn)
  histReportBtn.props.onClick()
  assert.deepEqual(plain(opened.at(-1)), { kind: 'report', name: 'validator-m1-r2-ut.md', info: fakeTabInfo })
  board.unmount()

  // 4. MissionArtifactTabTitle uses navigation address when present and falls back to static title.
  const titleReport = mount(MissionArtifactTabTitle, {
    ctx,
    useTabInfo: () => ({ tab: { navigation: { address: workerAddr } } }),
  })
  assert.equal(textOf(titleReport.tree), 'Mission artifact · report · worker-t1-a1.md')
  titleReport.unmount()

  const titleFallback = mount(MissionArtifactTabTitle, { ctx })
  assert.equal(textOf(titleFallback.tree), 'Mission artifact')
  titleFallback.unmount()

  // 5. MissionArtifactTab pretty-prints tasks JSON, renders updatedAt, and wires/disables Refresh cleanly.
  const tasksAddr = missionArtifactAddress('s1', 'tasks')
  let reloaded = 0
  const tabWithReload = mount(MissionArtifactTab, {
    ctx,
    sessionId: 's1',
    useTabInfo: () => ({ tab: { navigation: { address: tasksAddr }, actions: { reload: () => { reloaded += 1 } } } }),
    useResource: () => ({ status: 'live', value: { text: '{"tasks":[{"id":"t1"}]}', updatedAt: 1_700_000_000_000 } }),
  })
  const pre = findAll(tabWithReload.tree, n => n.type === 'pre')[0]
  assert.equal(textOf(pre), '{\n  "tasks": [\n    {\n      "id": "t1"\n    }\n  ]\n}')
  assert.ok(textOf(tabWithReload.tree).includes('Updated '))
  const refreshBtn = findAll(tabWithReload.tree, n => n.type === 'button' && textOf(n) === 'Refresh')[0]
  assert.equal(refreshBtn.props.disabled, false)
  refreshBtn.props.onClick()
  assert.equal(reloaded, 1)
  tabWithReload.unmount()

  const tabNoReload = mount(MissionArtifactTab, {
    ctx,
    sessionId: 's1',
    useTabInfo: () => ({ tab: { navigation: { address: tasksAddr }, actions: {} } }),
    useResource: () => ({ status: 'live', value: { text: '{broken-json' } }),
  })
  assert.equal(textOf(findAll(tabNoReload.tree, n => n.type === 'pre')[0]), '{broken-json')
  const disabledRefresh = findAll(tabNoReload.tree, n => n.type === 'button' && textOf(n) === 'Refresh')[0]
  assert.equal(disabledRefresh.props.disabled, true)
  assert.ok(disabledRefresh.props.title.includes('unavailable'))
  tabNoReload.unmount()
})

test('MissionForm renders the validation-budget controls, the session allowlist banner, and collision warning', async () => {
  const { React, mount } = createReactHarness()
  const fetchCalls = []
  const { mod } = loadClient(React, {
    fetch: async (url, init) => {
      fetchCalls.push({ url, init })
      return {
        ok: true,
        json: async () => ({
          ok: true,
          value: {
            setting: { enabled: true, allowedModels: [{ provider: 'codex', model: 'gpt-6.1-terra' }] },
            sessionPolicy: [{ provider: 'codex', model: 'gpt-6.1-terra' }],
          },
        }),
      }
    },
  })
  const { MissionForm } = mod.__internals

  const form = createMockForm({ maxWorkers: 2, maxValidationRounds: 4, validationBudgetScope: 'mission' }, 1)
  const ctx = createMockCtx({
    form,
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  mod.apply({ ...ctx, slots: { inject() {}, register() {} } })

  const view = mount(MissionForm, { ctx })
  await flush()
  view.rerender()
  await flush()
  const text = textOf(view.tree)

  // Budget section reflects the stored values and explains the active scope.
  assert.ok(text.includes('Validation budget'))
  assert.ok(text.includes('Rounds per budget unit'))
  assert.ok(text.includes('The whole Mission shares 4 Scrutiny + 4 User Testing rounds in dual mode (4 total in single mode).'))

  // Session allowlist banner lists the authorized routes from the Host probe and
  // keeps the session record distinct from the profile setting.
  assert.equal(fetchCalls.length >= 1, true)
  assert.equal(fetchCalls[0].url, '/api/mission-pilot/route-policy')
  assert.ok(text.includes('Child model allowlist (session & profile)'))
  assert.ok(text.includes('Current session allowlist'))
  assert.ok(text.includes('Profile setting (applies to new sessions only)'))
  assert.ok(text.includes('codex/gpt-6.1-terra'))
  assert.ok(text.includes('model-selection-settings'))
  assert.ok(text.includes('only affects sessions created afterwards'))

  // The enforce switch is a real checkbox with a hint that states its effect.
  const enforce = findAll(view.tree, n => n.type === 'input' && n.props.id === 'mp-enforce-model-policy')[0]
  assert.equal(enforce.props.type, 'checkbox')
  assert.equal(enforce.props.checked, false)
  assert.ok(text.includes('Routes outside the allowlist are accepted with a warning.'))

  // Budget inputs expose their bounds for keyboard/screen-reader users.
  const rounds = findAll(view.tree, n => n.type === 'input' && n.props.id === 'mp-max-validation-rounds')[0]
  assert.equal(rounds.props.min, 1)
  assert.equal(rounds.props.max, 12)
  const scope = findAll(view.tree, n => n.type === 'select' && n.props.id === 'mp-validation-budget-scope')[0]
  assert.equal(scope.props.value, 'mission')
})

test('MissionForm warns when an effective Validator route collides with an enabled Worker Pool tier', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionForm } = mod.__internals

  const form = createMockForm({
    lead: { provider: 'codex', model: 'gpt-6.1-terra', reasoningEffort: '' },
    validator: { provider: 'codex', model: 'gpt-6.1-terra', reasoningEffort: '' },
    workerPool: [{ provider: 'codex', model: 'gpt-6.1-terra', reasoningEffort: '', weight: 1 }],
  }, 1)
  const ctx = createMockCtx({
    form,
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  mod.apply({ ...ctx, slots: { inject() {}, register() {} } })

  const view = mount(MissionForm, { ctx })
  await flush()
  view.rerender()
  await flush()
  view.rerender()
  const warnings = findAll(view.tree, n => n.props?.['data-mission-validator-collision'] !== undefined)
  assert.equal(warnings.length, 1)
  assert.match(textOf(warnings[0]), /same model as Worker/)
})

test('milestone-scope budget labels come from the active bucket, never from cross-milestone totals', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionBoardTab } = mod.__internals

  // Four milestones already validated on their first round each, the fifth live
  // and untouched: global totals (4) exceed the per-milestone ceiling (3).
  const face = createObservable({
    id: 'm-budget',
    title: 'Four down, one live',
    objective: 'Per-milestone accounting',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 2,
    runningWorkers: 1,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    keptWorktreesCount: 0,
    roundsUsed: 4,
    attemptsRun: 5,
    maxValidationRounds: 3,
    validationBudget: {
      scope: 'milestone',
      maxRounds: 3,
      used: 5,
      rounds: 4,
      activeKey: 'M5',
      activeMilestoneId: 'M5',
      activeCumulative: false,
      activeUsed: 0,
      activeRounds: 0,
      activeAttempts: 0,
      activeMax: 3,
      activeExhausted: false,
    },
    tasks: [],
    milestones: [],
    validationContract: [],
    validationHistory: [],
    lastValidation: null,
    integration: null,
  })
  const ctx = createMockCtx({ localeActive: 'en' })
  const board = mount(MissionBoardTab, { ctx, sessionId: 's-budget', missionFace: face })
  const text = textOf(board.tree)

  // Live bucket is displayed, so 4/3 (impossible) can never appear.
  assert.ok(text.includes('Val 0/3'), `expected the active bucket label, got: ${text.slice(0, 400)}`)
  assert.equal(text.includes('Val 4/3'), false)
  assert.equal(text.includes('Val 5/3'), false)
  // Totals remain available in the tooltip.
  const budgetPill = findAll(board.tree, n => n.type === 'span' && /Val 0\/3/.test(textOf(n)))[0]
  assert.ok(budgetPill)
  assert.match(String(budgetPill.props.title || ''), /4|5/)

  // Mission scope keeps the global counters compared against the shared ceiling.
  face.set({
    ...face.getSnapshot(),
    roundsUsed: 2,
    attemptsRun: 2,
    validationBudget: { scope: 'mission', maxRounds: 3, used: 2, rounds: 2, activeMax: 3, activeUsed: 2 },
  })
  board.rerender()
  const missionText = textOf(board.tree)
  assert.ok(missionText.includes('Val 2/3'))
  board.unmount()
})

test('Mission Board Rescue requires a second click while healthy workers run', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionBoardTab } = mod.__internals

  const face = createObservable({
    id: 'm-rescue',
    title: 'Rescue guard',
    objective: 'Do not abort healthy workers',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 2,
    runningWorkers: 1,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    keptWorktreesCount: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    tasks: [],
    milestones: [],
    validationContract: [],
    validationHistory: [],
    lastValidation: null,
    integration: null,
  })
  const ctx = createMockCtx({ localeActive: 'en' })
  const board = mount(MissionBoardTab, { ctx, sessionId: 's-rescue', missionFace: face })

  const rescue = () => findAll(board.tree, n => n.type === 'button' && /Rescue|Confirm rescue/.test(textOf(n)))[0]
  const first = rescue()
  assert.ok(first)
  assert.equal(first.props['aria-pressed'], undefined)
  first.props.onClick()
  board.rerender()
  // Nothing ran on the first click; the button is armed for confirmation.
  assert.equal(ctx.executedCommands.length, 0)
  const armed = rescue()
  assert.equal(armed.props['aria-pressed'], true)
  assert.match(textOf(armed), /Confirm rescue/i)
  armed.props.onClick()
  await flush()
  board.rerender()
  assert.equal(ctx.executedCommands.at(-1)?.line, '/mission rescue')

  // When something is genuinely stuck, one click is enough (no confirmation).
  face.set({ ...face.getSnapshot(), stoppingUnconfirmed: 2 })
  board.rerender()
  ctx.executedCommands.length = 0
  const stuck = rescue()
  assert.equal(stuck.props['aria-pressed'], undefined)
  stuck.props.onClick()
  await flush()
  board.rerender()
  assert.equal(ctx.executedCommands.at(-1)?.line, '/mission rescue')
  board.unmount()
})

test('disclosure toggles only reference mounted panels and expose stable hooks', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionBoardTab, DICT_EN, DICT_VI } = mod.__internals

  const face = createObservable({
    id: 'm-a11y',
    title: 'A11y',
    objective: 'Disclosure semantics',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    keptWorktreesCount: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    tasks: [],
    milestones: [],
    validationContract: [],
    validationHistory: [],
    lastValidation: null,
    integration: { branch: 'mission/m-a11y/integration', baseHead: 'a'.repeat(40), headSha: 'b'.repeat(40), conflictTaskIds: [] },
  })
  const ctx = createMockCtx({ localeActive: 'en' })
  const board = mount(MissionBoardTab, { ctx, sessionId: 's-a11y', missionFace: face })

  // Collapsed sections must not point at an unmounted panel.
  const integrationToggle = findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === 'integration')[0]
  assert.ok(integrationToggle)
  assert.equal(integrationToggle.props['aria-expanded'], false)
  assert.equal(integrationToggle.props['aria-controls'], undefined)
  integrationToggle.props.onClick()
  board.rerender()
  const expanded = findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === 'integration')[0]
  assert.equal(expanded.props['aria-expanded'], true)
  const panelId = expanded.props['aria-controls']
  assert.equal(typeof panelId, 'string')
  assert.ok(panelId.includes('s-a11y'), 'panel ids must be scoped per session')
  assert.ok(findAll(board.tree, n => n.props?.id === panelId).length > 0, 'aria-controls must reference a mounted panel')

  // The dedicated boolean-field error key exists in both dictionaries.
  for (const dict of [DICT_EN, DICT_VI]) {
    assert.equal(typeof dict['error.enforceSessionModelPolicy'], 'string')
  }
  board.unmount()
})

test('Layout contract: MissionBoardTab & MissionArtifactTab own flex scrollports, MissionDock prevents clipping, MissionForm fixes marginTop prop, and HMR updates styles', async () => {
  const { React, mount } = createReactHarness()
  const existingStyle = { attrs: { 'data-mission-pilot-styles': '1' }, textContent: '/* old */', remove() {} }
  const mockDocument = {
    head: {
      querySelector: () => existingStyle,
      appendChild() { throw new Error('should update existing style on HMR') },
    },
    createElement() { throw new Error('should not create duplicate style') },
  }
  const { mod } = loadClient(React, { document: mockDocument })
  const { S, FOCUS_CSS, MissionBoardTab, MissionArtifactTab, MissionForm } = mod.__internals

  // Two-layer scrollport contract for DSH .P3OORG_tabBody (height:100%; overflow:hidden).
  assert.equal(S.boardShell.display, 'flex')
  assert.equal(S.boardShell.flexDirection, 'column')
  assert.equal(S.boardShell.height, '100%')
  assert.equal(S.boardShell.minHeight, 0)
  assert.equal(S.boardShell.minWidth, 0)
  assert.equal(S.boardShell.boxSizing, 'border-box')
  assert.equal(S.boardShell.overflow, 'hidden')
  assert.equal(S.boardHeader.flex, '0 0 auto')
  assert.equal(S.boardScroll.flex, '1 1 auto')
  assert.equal(S.boardScroll.minHeight, 0)
  assert.equal(S.boardScroll.overflowY, 'auto')
  assert.equal(S.boardScroll.overscrollBehavior, 'contain')

  // MissionDock flex-shrink & details scrollport guards.
  assert.equal(S.dockHeader.flexShrink, 0)
  assert.equal(S.dockMeta.flexShrink, 0)
  assert.equal(S.dockError.flexShrink, 0)
  assert.equal(S.dockDetails.flex, '0 1 auto')
  assert.equal(S.dockDetails.minHeight, 0)
  assert.equal(S.dockDetails.overflowY, 'auto')

  // HMR style refresh updates existing <style> element textContent.
  const ctx = createMockCtx({ form: createMockForm({}, 1), catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }) })
  ctx.slots = { inject: (_n, cb) => { cb(); return () => {} }, register: () => () => {} }
  const dispose = mod.apply(ctx)
  assert.equal(existingStyle.textContent, FOCUS_CSS)
  assert.ok(FOCUS_CSS.includes('.mp-drawer'))
  dispose()

  // MissionBoardTab (empty & active) and MissionArtifactTab mount boardShell + boardScroll.
  const emptyBoard = mount(MissionBoardTab, { ctx, sessionId: 's-lay', missionFace: createObservable(null) })
  assert.equal(emptyBoard.tree.props['data-mission-board'], 'empty')
  assert.equal(emptyBoard.tree.props.style.height, '100%')
  assert.equal(findAll(emptyBoard.tree, n => n.props?.['data-mission-board-scroll'] !== undefined)[0].props.style.overflowY, 'auto')
  emptyBoard.unmount()

  const activeBoard = mount(MissionBoardTab, {
    ctx,
    sessionId: 's-lay',
    missionFace: createObservable({
      id: 'm-lay', title: 'Scrollable', phase: 'executing', paused: false, approved: true,
      maxWorkers: 2, runningWorkers: 0, runningValidators: 0, stoppingUnconfirmed: 0,
      roundsUsed: 0, attemptsRun: 0, maxValidationRounds: 3, tasks: [],
    }),
  })
  assert.equal(activeBoard.tree.props['data-mission-board'], 'active')
  assert.equal(activeBoard.tree.props.style.overflow, 'hidden')
  assert.equal(findAll(activeBoard.tree, n => n.props?.['data-mission-board-scroll'] !== undefined)[0].props.style.overflowY, 'auto')
  activeBoard.unmount()

  const artTab = mount(MissionArtifactTab, {
    ctx,
    sessionId: 's-lay',
    useTabInfo: () => ({ tab: { navigation: { address: 'dsh-resource://mission-pilot/s-lay/plan' }, actions: {} } }),
    useResource: () => ({ status: 'live', value: { text: '# Plan' } }),
  })
  assert.equal(artTab.tree.props['data-mission-artifact'], 'plan')
  assert.equal(artTab.tree.props.style.height, '100%')
  assert.equal(findAll(artTab.tree, n => n.props?.['data-mission-artifact-scroll'] !== undefined)[0].props.style.overflowY, 'auto')
  artTab.unmount()

  // MissionForm line 513 fix: no stray top-level `marginTop` DOM prop on <p>.
  const formView = mount(MissionForm, { ctx })
  await flush()
  formView.rerender()
  const badPropNodes = findAll(formView.tree, n => n.props && Object.prototype.hasOwnProperty.call(n.props, 'marginTop'))
  assert.equal(badPropNodes.length, 0, 'marginTop must be inside style, never a top-level DOM prop')
  formView.unmount()
})

test('Artifact route omits name:null, unwraps string errors, supports plan_version, wires bindCommands({ refresh }), and renders MarkdownText + Copy', async () => {
  const { React, mount } = createReactHarness()
  const fetchLog = []
  let fetchCount = 0
  const copied = []
  let mdRenderedProps = null

  // Simulate DSH production React.memo()-wrapped MarkdownText (typeof === 'object').
  const MockPrimitives = {
    MarkdownText: {
      $$typeof: Symbol.for('react.memo'),
      type(props) {
        mdRenderedProps = props
        return React.createElement('div', { 'data-mock-markdown': 'true' }, props.text)
      },
    },
  }

  let registration
  const windowObj = { __ModuleLoader__: { load(entry) { registration = entry } } }
  vm.runInNewContext(clientSource, {
    window: windowObj,
    require: id => {
      if (id === 'react') return React
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return MockPrimitives
      throw new Error(`unexpected module ${id}`)
    },
    console,
    navigator: { clipboard: { writeText: async text => { copied.push(text) } } },
    fetch: async (url, init) => {
      fetchCount += 1
      const parsedBody = JSON.parse(init.body)
      fetchLog.push({ url, body: parsedBody })
      if (parsedBody.kind === 'knowledge') {
        return { ok: true, status: 200, json: async () => ({ ok: false, error: 'artifact unavailable' }) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          value: { text: `# Plan v${fetchCount}`, updatedAt: 1_700_000_000_000 + fetchCount * 1000 },
        }),
      }
    },
    AbortController,
  })
  const mod = registration.factory(id => {
    if (id === 'react') return React
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return MockPrimitives
    throw new Error(`unexpected factory module ${id}`)
  })
  const {
    buildArtifactFetchBody,
    extractApiError,
    missionArtifactAddress,
    parseMissionArtifactAddress,
    MissionArtifactTab,
    MissionArtifactTabTitle,
  } = mod.__internals

  // 1. buildArtifactFetchBody omits name when null/undefined, keeps it for report & plan_version.
  assert.deepEqual(plain(buildArtifactFetchBody({ sessionId: 's1', kind: 'plan', name: null })), { sessionId: 's1', kind: 'plan' })
  assert.deepEqual(plain(buildArtifactFetchBody({ sessionId: 's1', kind: 'plan_version', name: 'plan-v2.md' })), { sessionId: 's1', kind: 'plan_version', name: 'plan-v2.md' })
  assert.equal(extractApiError({ ok: false, error: 'invalid artifact address' }, 200), 'invalid artifact address')
  assert.equal(extractApiError({ ok: false, error: { message: 'nested msg' } }, 500), 'nested msg')

  // 2. plan_version address round-trip & strict validation.
  const pvAddr = missionArtifactAddress('s1', 'plan_version', 'plan-v2.md')
  assert.equal(pvAddr, 'dsh-resource://mission-pilot/s1/plan_version/plan-v2.md')
  assert.deepEqual(plain(parseMissionArtifactAddress(pvAddr)), { sessionId: 's1', kind: 'plan_version', name: 'plan-v2.md' })
  assert.equal(parseMissionArtifactAddress('dsh-resource://mission-pilot/s1/plan_version/bad.md'), null)
  assert.equal(parseMissionArtifactAddress('dsh-resource://mission-pilot/s1/plan_version/../plan-v1.md'), null)

  // 3. Registered resources.open omits name:null and unwraps string error.
  let resourceProvider = null
  const ctx = createMockCtx({ localeActive: 'en' })
  ctx.slots = { inject: (_n, cb) => { cb(); return () => {} }, register: () => () => {} }
  ctx.resources = { register: p => { resourceProvider = p; return () => {} } }
  const dispose = mod.apply(ctx)
  assert.ok(resourceProvider)

  const planFrames = []
  for await (const frame of resourceProvider.open('dsh-resource://mission-pilot/s1/plan', {})) planFrames.push(frame)
  assert.equal(planFrames[0].ok, true)
  assert.equal(Object.hasOwn(fetchLog[0].body, 'name'), false, 'non-report fetch payload must NOT contain name:null')

  const errFrames = []
  for await (const frame of resourceProvider.open('dsh-resource://mission-pilot/s1/knowledge', {})) errFrames.push(frame)
  assert.equal(errFrames[0].ok, false)
  assert.equal(errFrames[0].error.message, 'artifact unavailable', 'string result.error must be surfaced instead of HTTP 200')

  // 4. MissionArtifactTabTitle supports plan_version.
  const pvTitle = mount(MissionArtifactTabTitle, {
    ctx,
    useTabInfo: () => ({ tab: { navigation: { address: pvAddr } } }),
  })
  assert.equal(textOf(pvTitle.tree), 'Mission plan · plan-v2.md')
  pvTitle.unmount()

  // 5. MissionArtifactTab renders MarkdownText with localized labels, toggles Raw/Rendered, copies, and wires real Refresh + bindCommands({ refresh }).
  let boundCommands = null
  let bindReleased = false
  const artView = mount(MissionArtifactTab, {
    ctx,
    sessionId: 's1',
    useTabInfo: () => ({
      tab: {
        navigation: { address: 'dsh-resource://mission-pilot/s1/plan' },
        actions: {
          bindCommands: cmds => {
            boundCommands = cmds
            return () => { bindReleased = true }
          },
        },
      },
    }),
    useResource: () => ({ status: 'live', value: { text: '# Initial Plan', updatedAt: 1_700_000_000_000 } }),
  })
  assert.ok(findAll(artView.tree, n => n.props?.['data-mock-markdown'] === 'true').length === 1)
  assert.ok(mdRenderedProps?.labels?.code?.copyLabel === 'Copy')
  assert.ok(typeof boundCommands?.refresh === 'function', 'must bind refresh command for host shortcut')

  // Switch to Raw mode -> renders <pre>.
  findAll(artView.tree, n => n.type === 'button' && textOf(n) === 'Raw')[0].props.onClick()
  artView.rerender()
  assert.equal(findAll(artView.tree, n => n.type === 'pre').length, 1)

  // Copy button copies text.
  await findAll(artView.tree, n => n.type === 'button' && n.props?.['data-mission-artifact-copy'] !== undefined)[0].props.onClick()
  assert.equal(copied.at(-1), '# Initial Plan')

  // Refresh button is enabled (even without actions.reload) and re-fetches content.
  const refreshBtn = findAll(artView.tree, n => n.type === 'button' && textOf(n) === 'Refresh')[0]
  assert.equal(refreshBtn.props.disabled, false)
  await refreshBtn.props.onClick()
  await flush()
  artView.rerender()
  assert.ok(textOf(artView.tree).includes('# Plan v3'))

  // Triggering host bound refresh command also re-fetches.
  boundCommands.refresh()
  await flush()
  artView.rerender()
  assert.ok(textOf(artView.tree).includes('# Plan v4'))

  artView.unmount()
  assert.equal(bindReleased, true)
  dispose()
})

test('Finalized Plan Review view: Board/Plan segmented tabs, Dock Plan button, version selector, routing snapshot, and Inspect on Board jump', async () => {
  const { React, mount } = createReactHarness()
  const fetchCalls = []
  const { mod } = loadClient(React, {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      fetchCalls.push({ url, body })
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, value: { text: `# Snapshot ${body.name || body.kind}\n\nLocked content.` } }),
      }
    },
    AbortController,
  })
  const { MissionBoardTab, MissionDock } = mod.__internals

  const face = createObservable({
    id: 'm-plan',
    title: 'Auth Overhaul',
    objective: 'Modernize token verification',
    summary: 'Surveyed middleware; splitting into M1 core and M2 tests.',
    phase: 'executing',
    paused: false,
    approved: true,
    planVersion: 2,
    planHash: 'deadbeef12345678',
    approvedAt: '2026-12-08T10:00:00.000Z',
    validationMode: 'dual',
    planVersions: [
      { version: 1, planHash: '1111aaaa2222bbbb', approvedAt: '2026-12-08T09:00:00.000Z', artifactName: 'plan-v1.md' },
      { version: 2, planHash: 'deadbeef12345678', approvedAt: '2026-12-08T10:00:00.000Z', artifactName: 'plan-v2.md' },
    ],
    approvedRoutingSnapshot: {
      lead: { provider: 'deepseek', model: 'deepseek-reasoner' },
      workerPool: [{ provider: 'codex', model: 'gpt-6', priority: 1 }],
      validator: { provider: 'anthropic', model: 'claude-4' },
      maxValidationRounds: 3,
    },
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    milestones: [
      { id: 'M1', title: 'Core', description: 'Token parser & verifier', status: 'active', completed: 0, total: 1 },
    ],
    validationContract: [
      { id: 'A1', milestoneId: 'M1', verifier: 'scrutiny', required: true, description: 'Rejects expired JWT', verifyHint: 'Run auth.test.js', status: 'pending' },
    ],
    tasks: [
      {
        id: 't1', subject: 'Implement verifier', description: 'Validate exp and iss claims cleanly.',
        status: 'in_progress', mode: 'worktree', milestoneId: 'M1',
        writeScopes: ['src/auth/verify.js'], blockedBy: [], assertionIds: ['A1'],
      },
    ],
  })

  const ctx = createMockCtx({ localeActive: 'en' })
  // 1. Clicking Plan on MissionDock sets board view intent and opens Mission Board on Plan view.
  const dock = mount(MissionDock, { ctx, sessionId: 's-plan', missionFace: face })
  const dockPlanBtn = findAll(dock.tree, n => n.type === 'button' && n.props?.['data-mission-dock-plan'] !== undefined)[0]
  assert.ok(dockPlanBtn, 'approved mission dock must render Plan button')
  dockPlanBtn.props.onClick()
  assert.equal(ctx.openedTabs.at(-1).kind, 'missionBoard')
  dock.unmount()

  // MissionDock openPlan surfaces async { ok: false } errors cleanly.
  const errDock = mount(MissionDock, {
    ctx,
    sessionId: 's-plan-err',
    missionFace: face,
    onOpenPlan: async () => ({ ok: false, message: 'plan pane unavailable' }),
  })
  findAll(errDock.tree, n => n.type === 'button' && n.props?.['data-mission-dock-plan'] !== undefined)[0].props.onClick()
  await flush()
  errDock.rerender()
  assert.ok(textOf(findAll(errDock.tree, n => n.props?.['data-mission-dock-error'] !== undefined)[0]).includes('plan pane unavailable'))
  errDock.unmount()

  // 2. Mounting MissionBoardTab consumes the Plan view intent once (won't snap later missions/remounts).
  const openedArtifacts = []
  const board = mount(MissionBoardTab, {
    ctx,
    sessionId: 's-plan',
    missionFace: face,
    onOpenArtifact: (kind, name) => { openedArtifacts.push({ kind, name }); return true },
  })
  assert.ok(findAll(board.tree, n => n.props?.['data-mission-plan-view'] === 'structured').length === 1)
  const planText = textOf(board.tree)
  assert.ok(planText.includes('Approved · Locked'))
  assert.ok(planText.includes('Hash deadbeef'))
  assert.ok(planText.includes('Surveyed middleware'))
  assert.ok(planText.includes('Token parser & verifier'))
  assert.ok(planText.includes('src/auth/verify.js'))
  assert.ok(planText.includes('Validate exp and iss claims cleanly.'))
  assert.ok(planText.includes('Run auth.test.js'))
  assert.ok(planText.includes('deepseek/deepseek-reasoner'))

  // 2b. Switching to Markdown on latest v2 prefers immutable plan_version (plan-v2.md), and Open in split pane uses plan_version too.
  findAll(board.tree, n => n.type === 'button' && textOf(n) === 'Markdown')[0].props.onClick()
  board.rerender()
  await flush()
  board.rerender()
  assert.deepEqual(plain(fetchCalls.at(-1).body), { sessionId: 's-plan', kind: 'plan_version', name: 'plan-v2.md' })
  assert.ok(textOf(board.tree).includes('# Snapshot plan-v2.md'))
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-open-plan-split'] !== undefined)[0].props.onClick()
  assert.deepEqual(plain(openedArtifacts.at(-1)), { kind: 'plan_version', name: 'plan-v2.md' })
  findAll(board.tree, n => n.type === 'button' && textOf(n) === 'Structured')[0].props.onClick()
  board.rerender()

  // 3. Selecting v1 in version dropdown fetches immutable plan-v1.md via plan_version artifact kind.
  const versionSelect = findAll(board.tree, n => n.type === 'select' && n.props?.['data-mission-plan-version-select'] !== undefined)[0]
  assert.ok(versionSelect)
  versionSelect.props.onChange({ target: { value: '1' } })
  board.rerender()
  await flush()
  board.rerender()
  assert.deepEqual(plain(fetchCalls.at(-1).body), { sessionId: 's-plan', kind: 'plan_version', name: 'plan-v1.md' })
  assert.ok(textOf(board.tree).includes('# Snapshot plan-v1.md'))

  // Switch back to v2 and click Inspect on Board -> switches to board view & opens t1 Task Detail Drawer.
  findAll(board.tree, n => n.type === 'select' && n.props?.['data-mission-plan-version-select'] !== undefined)[0].props.onChange({ target: { value: '2' } })
  board.rerender()
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-plan-inspect-task'] === 't1')[0].props.onClick()
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-drawer'] === 't1').length, 1)

  // Starting a new mission or remounting after intent was consumed stays on Board view (does NOT snap back to Plan).
  face.set({ ...face.getSnapshot(), id: 'm-plan-next' })
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-plan-view'] !== undefined).length, 0)
  board.unmount()
  const remounted = mount(MissionBoardTab, { ctx, sessionId: 's-plan', missionFace: face })
  assert.equal(findAll(remounted.tree, n => n.props?.['data-mission-plan-view'] !== undefined).length, 0)
  remounted.unmount()
})

test('Active Agents strip polls live-activity only while active, merges tool telemetry, reads real child tokens, and opens subagentchat URI', async () => {
  const { React, mount } = createReactHarness()
  const livePolls = []
  const intervals = []
  const refreshedChildren = []
  let fakeNow = 100_000
  const fakeDate = Object.assign(function FakeDate(...args) { return new Date(...args) }, { now: () => fakeNow })
  const { mod } = loadClient(React, {
    Date: fakeDate,
    fetch: async (url, init) => {
      if (url !== '/api/mission-pilot/live-activity') {
        return { ok: false, status: 404, json: async () => ({ ok: false }) }
      }
      livePolls.push({ url, body: JSON.parse(init.body) })
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          sessionId: 's-live',
          timestamp: fakeNow,
          activeJobs: [{
            runId: 'run-1',
            childId: 'child-uuid-1',
            name: 'mw-t1',
            role: 'worker',
            taskId: 't1',
            milestoneId: 'M1',
            state: 'running',
            startedAt: fakeNow - 12_000,
            currentTool: { name: 'read', target: 'src/index.js', startedAt: fakeNow - 500 },
            toolCallsCount: 7,
            toolErrorsCount: 1,
            guardDenialsCount: 1,
            recentTools: [{ name: 'grep', target: 'verify', ok: true, durationMs: 120 }],
          }],
          recentGuardDenials: [{ agent: 'mw-t1', role: 'worker', tool: 'bash', code: 'MISSION_READONLY_DENIED', at: fakeNow }],
        }),
      }
    },
    setInterval(fn, ms) {
      const entry = { fn, ms, cleared: false }
      intervals.push(entry)
      return entry
    },
    clearInterval(entry) {
      if (entry) entry.cleared = true
    },
    AbortController,
  })
  const { MissionBoardTab, subagentChatAddress } = mod.__internals

  assert.equal(
    subagentChatAddress('sess/1', 'child-1', 'one-shot'),
    'dsh-resource://subagentchat/session/child-1?parent=sess%2F1&mode=one-shot',
  )

  const sessionsList = createObservable({
    byId: { 'child-uuid-1': { running: true } },
    projectionsBySession: {
      'child-uuid-1': { values: { tokenUsage: { uncachedInputTokens: 12_000, outputTokens: 2_500, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
    },
  })
  const face = createObservable({
    id: 'm-agents',
    title: 'Active agents test',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 2,
    runningWorkers: 1,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    activeJobs: [{
      runId: 'run-1', childId: 'child-uuid-1', name: 'mw-t1', role: 'worker', mode: 'worktree',
      taskId: 't1', milestoneId: 'M1', state: 'running',
      route: { provider: 'codex', model: 'gpt-6' }, startedAt: Date.now() - 12_000,
    }],
    recentJobs: [{
      runId: 'run-0', childId: 'child-uuid-0', name: 'mw-t0', role: 'worker',
      taskId: 't0', milestoneId: 'M1', state: 'completed', reportName: 'worker-t0-a1.md',
    }],
    tasks: [
      { id: 't1', subject: 'Build parser', status: 'in_progress', mode: 'worktree', workerName: 'mw-t1', childId: 'child-uuid-1' },
    ],
  })

  const openedResources = []
  const ctx = createMockCtx({ localeActive: 'en' })
  ctx.sidebarRight.openResource = (address, opts) => { openedResources.push({ address, opts }) }
  ctx.sessions.list = sessionsList
  ctx.sessions.refreshProjections = id => { refreshedChildren.push(id) }

  const board = mount(MissionBoardTab, { ctx, sessionId: 's-live', missionFace: face, sessions: ctx.sessions })
  await flush()
  board.rerender()

  assert.equal(livePolls.length, 1)
  assert.equal(livePolls[0].url, '/api/mission-pilot/live-activity')
  assert.deepEqual(plain(livePolls[0].body), { sessionId: 's-live' })
  assert.equal(refreshedChildren.filter(id => id === 'child-uuid-1').length, 1)

  // Advancing clock +4.5s and triggering live-activity poll refreshes child projections again (not stale!).
  fakeNow += 4_500
  const pollInterval = intervals.find(i => i.ms === 2000 && !i.cleared)
  assert.ok(pollInterval)
  pollInterval.fn()
  await flush()
  board.rerender()
  assert.equal(refreshedChildren.filter(id => id === 'child-uuid-1').length, 2, 'active child token projections must refresh after throttle window')

  const text = textOf(board.tree)
  assert.ok(text.includes('Active agents (1)'))
  assert.ok(text.includes('@mw-t1'))
  assert.ok(text.includes('Tool: read · src/index.js'))
  assert.ok(text.includes('7 calls · 1 err'))
  assert.ok(text.includes('1 guard denied'))
  assert.ok(text.includes('14.5K tok'))
  assert.ok(text.includes('MISSION_READONLY_DENIED'))

  // Clicking Inspect Live Chat opens subagentchat resource URI in split pane.
  const chatBtn = findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-agent-chat'] === 'child-uuid-1')[0]
  assert.ok(chatBtn)
  chatBtn.props.onClick()
  assert.equal(openedResources.length, 1)
  assert.equal(openedResources[0].address, 'dsh-resource://subagentchat/session/child-uuid-1?parent=s-live&mode=one-shot')
  assert.equal(openedResources[0].opts.kind, 'subagentchat')
  assert.equal(openedResources[0].opts.preferNewPane, true)

  // Toggle Show recent reveals recentJobs.
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-agents-recent-toggle'] !== undefined)[0].props.onClick()
  board.rerender()
  assert.ok(textOf(board.tree).includes('@mw-t0'))

  // Stopping all workers cancels live-activity polling interval.
  face.set({ ...face.getSnapshot(), runningWorkers: 0, runningValidators: 0, activeJobs: [] })
  board.rerender()
  assert.equal(intervals.filter(i => !i.cleared).length, 0)
  board.unmount()
})

test('Task Detail Drawer, search/milestone filtering, completed controls, banners, history expand, error surfacing, and 100% EN/VI i18n parity', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionBoardTab, MissionDock, DICT_EN, DICT_VI, formatCompactTokens } = mod.__internals

  // 100% EN/VI key parity check.
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())
  assert.equal(formatCompactTokens(850), '850 tok')
  assert.equal(formatCompactTokens(14_500), '14.5K tok')
  assert.equal(formatCompactTokens(2_340_000), '2.3M tok')
  assert.equal(formatCompactTokens(null), null)

  const historyItems = Array.from({ length: 10 }, (_, i) => ({
    kind: 'scrutiny',
    verdict: 'PASS',
    milestoneId: 'M1',
    round: i + 1,
    attempt: i + 1,
    headSha: 'abcdef12',
    route: i === 9 ? { provider: 'anthropic', model: 'claude-4', reasoningEffort: 'high' } : 'codex/gpt-6',
  }))
  const face = createObservable({
    id: 'm-full',
    title: 'Interactive Mission',
    objective: 'Ship interactive board',
    phase: 'completed',
    paused: false,
    approved: true,
    planVersion: 1,
    blockedReason: { code: 'BUDGET', message: 'Budget paused' },
    pendingReapproval: true,
    finalSummary: 'All milestones verified and sealed.',
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 1,
    attemptsRun: 1,
    maxValidationRounds: 3,
    milestones: [
      { id: 'M1', title: 'Alpha', status: 'validated', completed: 1, total: 1 },
      { id: 'M2', title: 'Beta', status: 'validated', completed: 1, total: 1 },
    ],
    validationContract: [
      { id: 'A1', milestoneId: 'M1', verifier: 'scrutiny', required: true, description: 'Schema valid', verifyHint: 'Check schema.test.js', status: 'pass', evidence: '265 tests pass' },
    ],
    validationHistory: historyItems,
    tasks: [
      {
        id: 't1', subject: 'Core parser', description: 'Parse wire format completely.',
        status: 'completed', mode: 'worktree', milestoneId: 'M1', workerName: 'mw-1', childId: 'c-1',
        writeScopes: ['src/parser.js'], blockedBy: [], assertionIds: ['A1'],
        integrationStatus: 'conflict', conflictFiles: ['src/conflict.js'],
        changedFiles: ['hidden-changed.js'], lastError: 'Merge conflict', lastSummary: 'Implemented parser',
        attempts: 2, reportName: 'worker-t1-a2.md', usage: { totalTokens: 42_300 },
        runHistory: [{ attempt: 1, workerName: 'mw-1', childId: 'c-0', status: 'failed', reportName: 'worker-t1-a1.md' }],
      },
      {
        id: 't2', subject: 'Downstream consumer', description: 'Consume parser output.',
        status: 'completed', mode: 'readonly', milestoneId: 'M2', blockedBy: ['t1'],
      },
    ],
  })

  const ctx = createMockCtx({ localeActive: 'en' })
  // Completed board hides Pause & Rescue, renders finalSummary + blocked/reapproval banners.
  const board = mount(MissionBoardTab, {
    ctx,
    sessionId: 's-full',
    missionFace: face,
    onOpenArtifact: () => false,
    onOpenSubagent: () => false,
  })
  assert.equal(findAll(board.tree, n => n.type === 'button' && textOf(n) === 'Pause').length, 0, 'completed board must hide Pause')
  assert.equal(findAll(board.tree, n => n.type === 'button' && textOf(n) === 'Rescue').length, 0, 'completed board must hide Rescue')
  assert.ok(textOf(board.tree).includes('All milestones verified and sealed.'))
  assert.ok(textOf(board.tree).includes('Mission blocked: Budget paused (BUDGET)'))
  assert.ok(textOf(board.tree).includes('plan re-approval is required'))
  assert.ok(textOf(board.tree).includes('42.3K tok'))
  // Grouped by milestone by default when >1 milestones.
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-milestone-group'] === 'M1').length, 1)
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-milestone-group'] === 'M2').length, 1)

  // Clicking task card t1 opens Task Detail Drawer with diagnostics, reverse blocks (t2), assertions, runHistory, and NEVER leaks changedFiles.
  const cardT1 = findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't1')[0]
  assert.ok(cardT1)
  cardT1.props.onClick()
  board.rerender()
  const drawer = findAll(board.tree, n => n.props?.['data-mission-task-drawer'] === 't1')[0]
  assert.ok(drawer)
  const drawerText = textOf(drawer)
  assert.ok(drawerText.includes('Parse wire format completely.'))
  assert.ok(drawerText.includes('src/parser.js'))
  assert.ok(drawerText.includes('src/conflict.js'))
  assert.ok(drawerText.includes('Merge conflict'))
  assert.ok(drawerText.includes('Implemented parser'))
  assert.ok(drawerText.includes('Check schema.test.js'))
  assert.ok(drawerText.includes('265 tests pass'))
  assert.ok(drawerText.includes('Run history (1)'))
  assert.equal(drawerText.includes('hidden-changed.js'), false, 'changedFiles must not leak')

  // Clicking reverse-blocks chip jumps drawer to t2.
  findAll(drawer, n => n.type === 'button' && n.props?.['data-mission-drawer-jump-task'] === 't2')[0].props.onClick()
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-drawer'] === 't2').length, 1)

  // Failed openSubagent surfaces actionError visibly.
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-drawer-close'] !== undefined)[0].props.onClick()
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-drawer'] !== undefined).length, 0)

  // Failed openArtifact surfaces actionError visibly.
  let stopped = false
  findAll(board.tree, n => n.type === 'button' && n.props?.title === 'worker-t1-a2.md')[0].props.onClick({ stopPropagation() { stopped = true } })
  board.rerender()
  assert.equal(stopped, true)
  assert.ok(textOf(findAll(board.tree, n => n.props?.['data-mission-board-error'] !== undefined)[0]).includes('Unable to open artifact'))

  // Search filters task cards.
  findAll(board.tree, n => n.props?.['data-mission-task-search'] !== undefined)[0].props.onChange({ target: { value: 'Downstream' } })
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't2').length, 1)
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't1').length, 0)

  // Validation history > 8 shows expand toggle and formats object routes cleanly (never [object Object]).
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === 'validationHistory')[0].props.onClick()
  board.rerender()
  const histText = textOf(board.tree)
  assert.ok(histText.includes('anthropic/claude-4@high'))
  assert.equal(histText.includes('[object Object]'), false)
  const expandHist = findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-history-expand'] !== undefined)[0]
  assert.ok(expandHist)
  assert.ok(textOf(expandHist).includes('Show all (10)'))
  expandHist.props.onClick()
  board.rerender()
  assert.ok(textOf(board.tree).includes('round 1 · attempt 1'))

  // Switching mission.id resets stale actionError and search filters cleanly.
  face.set({ ...face.getSnapshot(), id: 'm-next' })
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-board-error'] !== undefined).length, 0)
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't1').length, 1)
  board.unmount()

  // Active MissionDock also renders blockedReason and pendingReapproval banners.
  face.set({ ...face.getSnapshot(), phase: 'executing' })
  const dock = mount(MissionDock, { ctx, sessionId: 's-full', missionFace: face })
  assert.ok(findAll(dock.tree, n => n.props?.['data-mission-dock-blocked'] !== undefined).length === 1)
  assert.ok(findAll(dock.tree, n => n.props?.['data-mission-dock-reapproval'] !== undefined).length === 1)
  dock.unmount()
})

test('0.4.2 Config Form settings: toolIsolation, leadAutoApproveSensitive, capabilityCurator, repoMirrorMode, repoMirrorMaxKeep (draft, save, validation, EN+VI)', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    DEFAULTS,
    toDraft,
    operations,
    MissionForm,
    createLocalTranslator,
    DICT_EN,
    DICT_VI,
  } = mod.__internals

  // Defaults match pinned 0.4.2 contract.
  assert.equal(DEFAULTS.toolIsolation, 'strict')
  assert.equal(DEFAULTS.leadAutoApproveSensitive, false)
  assert.equal(DEFAULTS.capabilityCurator, 'auto')
  assert.equal(DEFAULTS.repoMirrorMode, 'on-approve')
  assert.equal(DEFAULTS.repoMirrorMaxKeep, 10)

  const base = toDraft({})
  assert.equal(base.toolIsolation, 'strict')
  assert.equal(base.leadAutoApproveSensitive, false)
  assert.equal(base.capabilityCurator, 'auto')
  assert.equal(base.repoMirrorMode, 'on-approve')
  assert.equal(base.repoMirrorMaxKeep, '10')
  assert.deepEqual(plain(operations(base, base)), [])

  // Minimal diff mutations for all 5 new fields.
  const changedOps = operations({
    ...base,
    toolIsolation: 'workers-only',
    leadAutoApproveSensitive: true,
    capabilityCurator: 'always',
    repoMirrorMode: 'on-seal',
    repoMirrorMaxKeep: '25',
  }, base)
  assert.deepEqual(plain(changedOps), [
    { op: 'set', path: ['toolIsolation'], value: 'workers-only' },
    { op: 'set', path: ['leadAutoApproveSensitive'], value: true },
    { op: 'set', path: ['capabilityCurator'], value: 'always' },
    { op: 'set', path: ['repoMirrorMode'], value: 'on-seal' },
    { op: 'set', path: ['repoMirrorMaxKeep'], value: 25 },
  ])

  // Unknown enum strings normalize safely to defaults without emitting invalid values.
  assert.deepEqual(plain(operations({
    ...base,
    toolIsolation: 'bogus',
    capabilityCurator: 'bogus',
    repoMirrorMode: 'bogus',
  }, base)), [])

  // Validation enforces 1..50 integer range on repoMirrorMaxKeep and boolean on leadAutoApproveSensitive (EN & VI).
  const tEn = createLocalTranslator('en')
  const tVi = createLocalTranslator('vi')
  assert.throws(() => operations({ ...base, repoMirrorMaxKeep: '0' }, base, tEn), /1 to 50/)
  assert.throws(() => operations({ ...base, repoMirrorMaxKeep: '51' }, base, tEn), /1 to 50/)
  assert.throws(() => operations({ ...base, repoMirrorMaxKeep: 'abc' }, base, tEn), /1 to 50/)
  assert.throws(() => operations({ ...base, repoMirrorMaxKeep: '0' }, base, tVi), /1 đến 50/)
  assert.throws(() => operations({ ...base, leadAutoApproveSensitive: 'yes' }, base, tEn), /boolean/)
  assert.throws(() => operations({ ...base, leadAutoApproveSensitive: 'yes' }, base, tVi), /boolean/)

  // Stored out-of-range integer is preserved verbatim so Save surfaces the validation error.
  const storedBad = toDraft({ repoMirrorMaxKeep: 0 })
  assert.equal(storedBad.repoMirrorMaxKeep, '0')
  assert.throws(() => operations(storedBad, base, tEn), /1 to 50/)

  // Interactive MissionForm UI under collapsible Advanced section (EN + VI + a11y + Save).
  const form = createMockForm({ maxWorkers: 2 }, 1)
  const ctx = createMockCtx({
    form,
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  const view = mount(MissionForm, { ctx })
  await flush()
  view.rerender()

  // Open Advanced section.
  findAll(view.tree, n => n.type === 'button' && n.props.id === 'mp-advanced-toggle')[0].props.onClick()
  view.rerender()

  const newFieldIds = [
    'mp-tool-isolation',
    'mp-lead-auto-approve-sensitive',
    'mp-capability-curator',
    'mp-repo-mirror-mode',
    'mp-repo-mirror-max-keep',
  ]
  const allIds = new Set(findAll(view.tree, n => typeof n.props?.id === 'string').map(n => n.props.id))
  for (const fieldId of newFieldIds) {
    const ctrl = findAll(view.tree, n => n.props?.id === fieldId)[0]
    assert.ok(ctrl, `expected Advanced field #${fieldId}`)
    assert.ok(ctrl.props['aria-describedby'], `field #${fieldId} must have aria-describedby`)
    assert.ok(allIds.has(ctrl.props['aria-describedby']), `aria-describedby target for #${fieldId} must exist`)
  }
  const enText = textOf(view.tree)
  assert.ok(enText.includes(DICT_EN['advanced.toolIsolation.label']))
  assert.ok(enText.includes(DICT_EN['advanced.leadAutoApproveSensitive.label']))
  assert.ok(enText.includes(DICT_EN['advanced.capabilityCurator.label']))
  assert.ok(enText.includes(DICT_EN['advanced.repoMirrorMode.label']))
  assert.ok(enText.includes(DICT_EN['advanced.repoMirrorMaxKeep.label']))

  // Switch to Vietnamese and verify localized labels.
  ctx.locale.setActive('vi')
  view.rerender()
  const viText = textOf(view.tree)
  assert.ok(viText.includes(DICT_VI['advanced.toolIsolation.label']))
  assert.ok(viText.includes(DICT_VI['advanced.leadAutoApproveSensitive.label']))
  assert.ok(viText.includes(DICT_VI['advanced.capabilityCurator.label']))
  assert.ok(viText.includes(DICT_VI['advanced.repoMirrorMode.label']))
  assert.ok(viText.includes(DICT_VI['advanced.repoMirrorMaxKeep.label']))

  // Edit all 5 fields and save.
  ctx.locale.setActive('en')
  view.rerender()
  findAll(view.tree, n => n.props?.id === 'mp-tool-isolation')[0].props.onChange({ target: { value: 'off' } })
  view.rerender()
  findAll(view.tree, n => n.props?.id === 'mp-lead-auto-approve-sensitive')[0].props.onChange({ target: { checked: true } })
  view.rerender()
  findAll(view.tree, n => n.props?.id === 'mp-capability-curator')[0].props.onChange({ target: { value: 'inline' } })
  view.rerender()
  findAll(view.tree, n => n.props?.id === 'mp-repo-mirror-mode')[0].props.onChange({ target: { value: 'on-seal' } })
  view.rerender()
  findAll(view.tree, n => n.props?.id === 'mp-repo-mirror-max-keep')[0].props.onChange({ target: { value: '15' } })
  view.rerender()

  const saveBtn = findAll(view.tree, n => n.type === 'button' && textOf(n).includes('Save configuration'))[0]
  await saveBtn.props.onClick()
  view.rerender()
  assert.equal(form.mutateCalls.length, 1)
  assert.deepEqual(plain(form.mutateCalls[0].ops), [
    { op: 'set', path: ['toolIsolation'], value: 'off' },
    { op: 'set', path: ['leadAutoApproveSensitive'], value: true },
    { op: 'set', path: ['capabilityCurator'], value: 'inline' },
    { op: 'set', path: ['repoMirrorMode'], value: 'on-seal' },
    { op: 'set', path: ['repoMirrorMaxKeep'], value: 15 },
  ])
  view.unmount()
})

test('0.4.2 FinalizedPlanView renders Capabilities & Isolation, Design Options, Risks, Task Personas/Skills/ToolGroups, markdown fallback, and keeps legacy missions clean', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { FinalizedPlanView, buildClientPlanMarkdownFallback } = mod.__internals
  const ctx = createMockCtx({ localeActive: 'en' })
  const t = mod.__internals.createLocalTranslator('en')

  // 1. Legacy v0.4.0/0.4.1 mission (no 0.4.2 fields) stays clean without empty sections.
  const legacyMission = {
    id: 'm-legacy',
    title: 'Legacy Plan',
    objective: 'Keep backwards compatibility',
    summary: 'Classic summary',
    phase: 'executing',
    approved: true,
    planVersion: 1,
    tasks: [{ id: 't1', subject: 'Classic task', status: 'pending', mode: 'worktree', milestoneId: 'M1' }],
  }
  const legacyView = mount(FinalizedPlanView, { ctx, sessionId: 's-leg', mission: legacyMission, t })
  assert.equal(findAll(legacyView.tree, n => n.props?.['data-mission-plan-capabilities'] !== undefined).length, 0)
  assert.equal(findAll(legacyView.tree, n => n.props?.['data-mission-plan-design-options'] !== undefined).length, 0)
  assert.equal(findAll(legacyView.tree, n => n.props?.['data-mission-plan-risks'] !== undefined).length, 0)
  assert.equal(findAll(legacyView.tree, n => n.props?.['data-mission-persona-badge'] !== undefined).length, 0)
  legacyView.unmount()

  // 2. Capabilities WITHOUT estimatedActiveTokens / estimatedSavedTokens NEVER fabricates token counts.
  const noTokMission = {
    ...legacyMission,
    id: 'm-notok',
    capabilities: {
      mode: 'strict',
      toolGroups: ['core-fs', 'git'],
      hiddenGroups: [{ id: 'mcp:frida', toolCount: 71 }],
    },
  }
  const noTokView = mount(FinalizedPlanView, { ctx, sessionId: 's-nt', mission: noTokMission, t })
  assert.equal(findAll(noTokView.tree, n => n.props?.['data-mission-plan-capabilities'] !== undefined).length, 1)
  assert.equal(findAll(noTokView.tree, n => n.props?.['data-mission-cap-active-tokens'] !== undefined).length, 0)
  assert.equal(findAll(noTokView.tree, n => n.props?.['data-mission-cap-saved-tokens'] !== undefined).length, 0)
  assert.ok(textOf(noTokView.tree).includes('mcp:frida (71)'))
  assert.equal(textOf(noTokView.tree).includes('tok'), false, 'must never fabricate token counts')
  noTokView.unmount()

  // 3. Full 0.4.2 mission projection renders every new section & badge cleanly.
  const richMission = {
    id: 'm-042',
    title: 'Capability Isolation Rollout',
    objective: 'Curate tools and personas cleanly',
    summary: 'Curated strict tool groups and specialist personas.',
    phase: 'executing',
    approved: true,
    planVersion: 1,
    capabilities: {
      mode: 'strict',
      toolGroups: ['core-fs', 'shell', 'git'],
      extraTools: ['mission_git_inspect'],
      skills: ['tdd-workflow', 'node-test'],
      hiddenGroups: [
        { id: 'mcp:frida', toolCount: 71, estimatedTokens: 18_500 },
        { id: 'android', toolCount: 20, estimatedTokens: 5_200 },
      ],
      estimatedActiveTokens: 3_200,
      estimatedSavedTokens: 23_700,
      reason: 'Node.js repository; mobile/frida toolsets excluded.',
    },
    repoMirror: {
      mode: 'on-approve',
      dir: '/mnt/data/repo/.mission/m-042',
      lastSyncedAt: '2026-12-09T03:00:00.000Z',
      error: null,
    },
    designOptions: [
      {
        title: 'Strict tools.restrict() allowlist',
        summary: 'Intersect target allowlist with global tool registry.',
        pros: ['Saves ~23.7K tokens per turn', 'Reversible on seal'],
        cons: ['Requires emergency grant tool'],
        chosen: true,
      },
      {
        title: 'Prompt-only soft rules',
        summary: 'Keep all tools visible and instruct model not to call them.',
        pros: ['Zero runtime wiring'],
        cons: ['Zero token savings'],
        chosen: false,
      },
    ],
    risks: [
      { risk: 'Worker needs unexpected diagnostic tool', mitigation: 'Use mission_grant_capabilities audit valve.' },
    ],
    milestones: [{ id: 'M1', title: 'Core', status: 'active', completed: 0, total: 2 }],
    tasks: [
      {
        id: 't1',
        subject: 'Implement capability catalog',
        status: 'in_progress',
        mode: 'worktree',
        milestoneId: 'M1',
        personaSlug: 'engineering-backend-architect',
        personaName: 'Backend Architect',
        personaEmoji: '🏗️',
        skills: ['tdd-workflow'],
        toolGroups: ['core-fs', 'shell'],
        writeScopes: ['capabilities.js'],
      },
      {
        id: 't2',
        subject: 'Audit prompt filter',
        status: 'pending',
        mode: 'readonly',
        milestoneId: 'M1',
        personaSlug: 'security-auditor',
      },
    ],
  }

  const richView = mount(FinalizedPlanView, { ctx, sessionId: 's-042', mission: richMission, t })
  const text = textOf(richView.tree)

  // Capabilities & Isolation Card
  assert.equal(findAll(richView.tree, n => n.props?.['data-mission-plan-capabilities'] !== undefined).length, 1)
  assert.ok(text.includes('Isolation: strict'))
  assert.ok(text.includes('Active ~3.2K tok'))
  assert.ok(text.includes('Saved ~23.7K tok'))
  assert.ok(text.includes('core-fs'))
  assert.ok(text.includes('mission_git_inspect'))
  assert.ok(text.includes('tdd-workflow'))
  assert.ok(text.includes('mcp:frida (71)'))
  assert.ok(text.includes('android (20)'))
  assert.ok(text.includes('Node.js repository; mobile/frida toolsets excluded.'))
  assert.ok(text.includes('Mirror: .mission/m-042'))

  // Design Options & Trade-offs
  assert.equal(findAll(richView.tree, n => n.props?.['data-mission-plan-design-options'] !== undefined).length, 1)
  const chosenCards = findAll(richView.tree, n => n.props?.['data-chosen'] === 'true')
  assert.equal(chosenCards.length, 1)
  assert.ok(textOf(chosenCards[0]).includes('Strict tools.restrict() allowlist'))
  assert.ok(textOf(chosenCards[0]).includes('Chosen'))
  assert.ok(textOf(chosenCards[0]).includes('+ Saves ~23.7K tokens per turn'))
  assert.ok(textOf(chosenCards[0]).includes('− Requires emergency grant tool'))
  assert.ok(text.includes('Prompt-only soft rules'))

  // Risks & Mitigations
  assert.equal(findAll(richView.tree, n => n.props?.['data-mission-plan-risks'] !== undefined).length, 1)
  assert.ok(text.includes('Worker needs unexpected diagnostic tool'))
  assert.ok(text.includes('Use mission_grant_capabilities audit valve.'))

  // Tasks in Plan: Persona badges (custom emoji + default 🧩 fallback) + skills + toolGroups
  const personaBadges = findAll(richView.tree, n => n.props?.['data-mission-persona-badge'] !== undefined)
  assert.equal(personaBadges.length, 2)
  assert.equal(textOf(personaBadges[0]), '🏗️ Backend Architect')
  assert.equal(textOf(personaBadges[1]), '🧩 security-auditor')
  assert.equal(findAll(richView.tree, n => n.props?.['data-mission-task-skills'] === 't1').length, 1)
  assert.equal(findAll(richView.tree, n => n.props?.['data-mission-task-tool-groups'] === 't1').length, 1)
  richView.unmount()

  // Markdown fallback includes Capabilities, Design Options, Risks, and Task Personas/Skills/ToolGroups.
  const fallbackMd = buildClientPlanMarkdownFallback(richMission)
  assert.ok(fallbackMd.includes('## Capabilities & Isolation'))
  assert.ok(fallbackMd.includes('`mcp:frida` (71)'))
  assert.ok(fallbackMd.includes('saved ~23.7K tok'))
  assert.ok(fallbackMd.includes('.mission/m-042'))
  assert.ok(fallbackMd.includes('## Design Options & Trade-offs'))
  assert.ok(fallbackMd.includes('Strict tools.restrict() allowlist (chosen)'))
  assert.ok(fallbackMd.includes('## Risks & Mitigations'))
  assert.ok(fallbackMd.includes('🏗️ Backend Architect (`engineering-backend-architect`)'))
  assert.ok(fallbackMd.includes('🧩 security-auditor'))
  assert.ok(fallbackMd.includes('Skills: `tdd-workflow`'))
  assert.ok(fallbackMd.includes('Tool groups: `core-fs`, `shell`'))

  // Fallback markdown for legacy mission omits empty 0.4.2 sections and never fabricates tokens.
  const legacyMd = buildClientPlanMarkdownFallback(legacyMission)
  assert.equal(legacyMd.includes('## Capabilities & Isolation'), false)
  assert.equal(legacyMd.includes('## Design Options'), false)
  assert.equal(legacyMd.includes('## Risks'), false)
})

test('0.4.2 MissionBoardTab, ActiveAgentsStrip, and TaskDetailDrawer render personas, skills/toolGroups, Capability Grants Audit, Repo Mirror chip, and persona search', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React, {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        sessionId: 's-042-b',
        timestamp: 200_000,
        activeJobs: [{
          runId: 'run-live-1',
          childId: 'child-1',
          name: 'mw-t1',
          role: 'worker',
          taskId: 't1',
          state: 'running',
          currentTool: { name: 'edit_file', target: 'capabilities.js' },
        }],
        recentGuardDenials: [],
      }),
    }),
    setInterval: () => 1,
    clearInterval: () => {},
    AbortController,
  })
  const { MissionBoardTab, formatRepoMirrorDir, DICT_EN, DICT_VI } = mod.__internals

  // 100% EN/VI i18n parity check after all 0.4.2 additions.
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())

  // formatRepoMirrorDir normalizes absolute & relative paths cleanly.
  assert.equal(formatRepoMirrorDir('/mnt/data/repo/.mission/m-42'), '.mission/m-42')
  assert.equal(formatRepoMirrorDir('.mission/m-42'), '.mission/m-42')
  assert.equal(formatRepoMirrorDir(null), null)

  const face = createObservable({
    id: 'm-042-b',
    title: 'Board 0.4.2',
    objective: 'Verify personas, grants, and mirror UI',
    phase: 'executing',
    paused: false,
    approved: true,
    planVersion: 1,
    maxWorkers: 2,
    runningWorkers: 1,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    repoMirror: {
      mode: 'on-approve',
      dir: '/mnt/data/repo/.mission/m-042-b',
      lastSyncedAt: '2026-12-09T03:15:00.000Z',
      error: null,
    },
    capabilityGrants: [
      {
        id: 'g-1',
        at: '2026-12-09T03:10:00.000Z',
        target: 'task:t1',
        grantedBy: 'lead',
        addedToolGroups: ['web'],
        addedTools: ['fetch_url'],
        addedSkills: ['api-design'],
        personaSlug: 'engineering-backend-architect',
        reason: 'Need HTTP spec check during implementation.',
      },
      {
        id: 'g-2',
        at: '2026-12-09T03:12:00.000Z',
        target: 'all_workers',
        grantedBy: 'user',
        addedToolGroups: ['mcp:frida'],
        reason: 'User approved runtime instrumentation.',
      },
    ],
    activeJobs: [{
      runId: 'run-live-1',
      childId: 'child-1',
      name: 'mw-t1',
      role: 'worker',
      taskId: 't1',
      milestoneId: 'M1',
      state: 'running',
      personaSlug: 'engineering-backend-architect',
      personaName: 'Backend Architect',
    }],
    recentJobs: [{
      runId: 'run-prev-0',
      childId: 'child-0',
      name: 'mw-t0',
      role: 'worker',
      taskId: 't2',
      milestoneId: 'M1',
      state: 'completed',
      personaSlug: 'testing-api-tester',
      personaName: 'API Tester',
    }],
    tasks: [
      {
        id: 't1',
        subject: 'Build catalog module',
        description: 'Implement dynamic group catalog.',
        status: 'in_progress',
        mode: 'worktree',
        milestoneId: 'M1',
        workerName: 'mw-t1',
        childId: 'child-1',
        personaSlug: 'engineering-backend-architect',
        personaName: 'Backend Architect',
        personaEmoji: '🏗️',
        skills: ['tdd-workflow', 'node-test'],
        toolGroups: ['core-fs', 'shell', 'web'],
      },
      {
        id: 't2',
        subject: 'Write integration tests',
        description: 'Verify API contracts.',
        status: 'pending',
        mode: 'worktree',
        milestoneId: 'M1',
        personaSlug: 'testing-api-tester',
        personaName: 'API Tester',
      },
    ],
  })

  const ctx = createMockCtx({ localeActive: 'en' })
  const board = mount(MissionBoardTab, { ctx, sessionId: 's-042-b', missionFace: face })
  await flush()
  board.rerender()

  // 1. Repo Mirror compact header indicator pill (active state).
  const mirrorPill = findAll(board.tree, n => n.props?.['data-mission-repo-mirror'] === 'active')[0]
  assert.ok(mirrorPill, 'expected active repoMirror pill in Board header')
  assert.equal(textOf(mirrorPill), '.mission/m-042-b')
  assert.ok(mirrorPill.props.title.includes('on-approve'))

  // 2. Active Agents Strip preserves persona across live-activity merge & borrows task emoji.
  const activeAgentCard = findAll(board.tree, n => n.props?.['data-mission-agent-card'] === 'run-live-1')[0]
  assert.ok(activeAgentCard)
  assert.ok(textOf(activeAgentCard).includes('🏗️ Backend Architect'))

  // Expanding recent agents shows default 🧩 fallback for persona without emoji.
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-agents-recent-toggle'] !== undefined)[0].props.onClick()
  board.rerender()
  const recentAgentCard = findAll(board.tree, n => n.props?.['data-mission-agent-card'] === 'run-prev-0')[0]
  assert.ok(recentAgentCard)
  assert.ok(textOf(recentAgentCard).includes('🧩 API Tester'))

  // 3. Capability Grants Audit collapsible section renders both Lead & User grants and toggles cleanly.
  const grantsSection = findAll(board.tree, n => n.props?.['data-mission-capability-grants'] !== undefined)[0]
  assert.ok(grantsSection, 'expected capability grants audit list')
  const grantsText = textOf(grantsSection)
  assert.ok(grantsText.includes('+unlocked by Lead'))
  assert.ok(grantsText.includes('+unlocked by User'))
  assert.ok(grantsText.includes('Target: task:t1'))
  assert.ok(grantsText.includes('Target: all_workers'))
  assert.ok(grantsText.includes('mcp:frida'))
  assert.ok(grantsText.includes('fetch_url'))
  assert.ok(grantsText.includes('api-design'))
  assert.ok(grantsText.includes('🧩 engineering-backend-architect'))
  assert.ok(grantsText.includes('User approved runtime instrumentation.'))
  // Collapsing capabilityGrants toggles aria-expanded and hides panel.
  const grantsToggle = findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === 'capabilityGrants')[0]
  assert.equal(grantsToggle.props['aria-expanded'], true)
  grantsToggle.props.onClick()
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-capability-grants'] !== undefined).length, 0)

  // 4. Task Cards display persona badges.
  const cardT1 = findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't1')[0]
  const cardT2 = findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't2')[0]
  assert.ok(textOf(cardT1).includes('🏗️ Backend Architect'))
  assert.ok(textOf(cardT2).includes('🧩 API Tester'))

  // 5. Clicking task t1 opens TaskDetailDrawer with persona badge + skills + toolGroups chips.
  cardT1.props.onClick()
  board.rerender()
  const drawer = findAll(board.tree, n => n.props?.['data-mission-task-drawer'] === 't1')[0]
  assert.ok(drawer)
  const drawerText = textOf(drawer)
  assert.ok(drawerText.includes('🏗️ Backend Architect'))
  assert.equal(findAll(drawer, n => n.props?.['data-mission-drawer-capabilities'] !== undefined).length, 1)
  assert.ok(drawerText.includes('tdd-workflow'))
  assert.ok(drawerText.includes('node-test'))
  assert.ok(drawerText.includes('core-fs'))
  assert.ok(drawerText.includes('shell'))
  assert.ok(drawerText.includes('web'))
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-drawer-close'] !== undefined)[0].props.onClick()
  board.rerender()

  // 6. Quick search matches task.personaSlug and task.personaName.
  const searchInput = findAll(board.tree, n => n.props?.['data-mission-task-search'] !== undefined)[0]
  searchInput.props.onChange({ target: { value: 'testing-api-tester' } })
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't2').length, 1)
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't1').length, 0)

  findAll(board.tree, n => n.props?.['data-mission-task-search'] !== undefined)[0].props.onChange({ target: { value: 'backend architect' } })
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't1').length, 1)
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't2').length, 0)

  // 7. Repo Mirror error state shows error pill with error tooltip; empty grants hides audit section.
  face.set({
    ...face.getSnapshot(),
    capabilityGrants: [],
    repoMirror: { mode: 'on-approve', dir: null, lastSyncedAt: null, error: 'EROFS: read-only filesystem' },
  })
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-board-section'] === 'capabilityGrants').length, 0)
  const errPill = findAll(board.tree, n => n.props?.['data-mission-repo-mirror'] === 'error')[0]
  assert.ok(errPill, 'expected error repoMirror pill when mirror fails')
  assert.ok(errPill.props.title.includes('EROFS: read-only filesystem'))

  // 8. Vietnamese locale renders localized grants & mirror labels cleanly.
  ctx.locale.setActive('vi')
  face.set({
    ...face.getSnapshot(),
    capabilityGrants: [{ id: 'g-vi', at: '2026-12-09T03:20:00.000Z', target: 'lead', grantedBy: 'lead', addedToolGroups: ['web'], reason: 'Kiểm tra tài liệu' }],
  })
  board.rerender()
  const viBoardText = textOf(board.tree)
  assert.ok(viBoardText.includes('Cấp quyền năng lực (1)'))
  assert.ok(viBoardText.includes('Lỗi bản sao'))
  board.unmount()
})

test('0.4.3 fsInspectFallback setting: DEFAULTS, toDraft, operations, buildWorkspaceOverrides, and MissionForm (EN/VI + projectHint)', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    DEFAULTS,
    FS_INSPECT_FALLBACK_MODES,
    toDraft,
    operations,
    buildWorkspaceOverrides,
    MissionForm,
    DICT_EN,
    DICT_VI,
  } = mod.__internals

  assert.equal(DEFAULTS.fsInspectFallback, 'auto')
  assert.deepEqual(plain(FS_INSPECT_FALLBACK_MODES), ['auto', 'always', 'off'])

  const base = toDraft({})
  assert.equal(base.fsInspectFallback, 'auto')
  assert.deepEqual(plain(operations(base, base)), [])

  // Minimal diff mutation and invalid enum fallback.
  assert.deepEqual(plain(operations({ ...base, fsInspectFallback: 'always' }, base)), [
    { op: 'set', path: ['fsInspectFallback'], value: 'always' },
  ])
  assert.deepEqual(plain(operations({ ...base, fsInspectFallback: 'off' }, base)), [
    { op: 'set', path: ['fsInspectFallback'], value: 'off' },
  ])
  assert.deepEqual(plain(operations({ ...base, fsInspectFallback: 'invalid-mode' }, base)), [])

  // buildWorkspaceOverrides emits minimal diff against globalDraft, including explicit {} when clearing a global role.
  const globalDraft = toDraft({
    lead: { provider: 'deepseek', model: 'deepseek-reasoner' },
    worker: { provider: 'codex', model: 'gpt-6' },
    maxWorkers: 2,
    fsInspectFallback: 'auto',
  })
  const projectDraft = {
    ...globalDraft,
    worker: { provider: '', model: '', reasoningEffort: '' },
    maxWorkers: '4',
    fsInspectFallback: 'always',
  }
  assert.deepEqual(plain(buildWorkspaceOverrides(projectDraft, globalDraft)), {
    worker: {},
    maxWorkers: 4,
    fsInspectFallback: 'always',
  })
  assert.deepEqual(plain(buildWorkspaceOverrides(globalDraft, globalDraft)), {})

  // Interactive MissionForm under plugins.row.config shows projectHint + Advanced fsInspectFallback (EN + VI + a11y + Save).
  const form = createMockForm({ maxWorkers: 2 }, 1)
  const ctx = createMockCtx({
    form,
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  const view = mount(MissionForm, { ctx })
  await flush()
  view.rerender()

  const hintNode = findAll(view.tree, n => n.props?.['data-mission-project-hint'] !== undefined)[0]
  assert.ok(hintNode, 'Global MissionForm must show hint pointing to Right Sidebar Models tab')
  assert.ok(textOf(hintNode).includes('Models'))

  findAll(view.tree, n => n.type === 'button' && n.props.id === 'mp-advanced-toggle')[0].props.onClick()
  view.rerender()

  const fsCtrl = findAll(view.tree, n => n.props?.id === 'mp-fs-inspect-fallback')[0]
  assert.ok(fsCtrl, 'Advanced section must render #mp-fs-inspect-fallback')
  const allIds = new Set(findAll(view.tree, n => typeof n.props?.id === 'string').map(n => n.props.id))
  assert.ok(fsCtrl.props['aria-describedby'] && allIds.has(fsCtrl.props['aria-describedby']))
  assert.ok(textOf(view.tree).includes(DICT_EN['advanced.fsInspectFallback.label']))

  // Switch to VI and verify localized labels.
  ctx.locale.setActive('vi')
  view.rerender()
  assert.ok(textOf(view.tree).includes(DICT_VI['advanced.fsInspectFallback.label']))
  assert.ok(textOf(view.tree).includes(DICT_VI['form.projectHint']))

  // Edit fsInspectFallback and save.
  ctx.locale.setActive('en')
  view.rerender()
  findAll(view.tree, n => n.props?.id === 'mp-fs-inspect-fallback')[0].props.onChange({ target: { value: 'always' } })
  view.rerender()
  const saveBtn = findAll(view.tree, n => n.type === 'button' && textOf(n).includes('Save configuration'))[0]
  await saveBtn.props.onClick()
  view.rerender()
  assert.equal(form.mutateCalls.length, 1)
  assert.deepEqual(plain(form.mutateCalls[0].ops), [
    { op: 'set', path: ['fsInspectFallback'], value: 'always' },
  ])
  view.unmount()

  // Embedded MissionForm inside Sidebar omits the redundant projectHint note and uses mp-global prefix.
  const embeddedView = mount(MissionForm, { ctx, embedded: true })
  await flush()
  embeddedView.rerender()
  assert.equal(findAll(embeddedView.tree, n => n.props?.['data-mission-project-hint'] !== undefined).length, 0)
  assert.ok(findAll(embeddedView.tree, n => n.props?.id === 'mp-global-lead-provider').length === 1)
  embeddedView.unmount()
})

test('0.4.3 3-tab MissionBoardTab ([Board|Models] empty & planning, [Board|Plan|Models] approved), scrollport invariant, and Dock/Header Models shortcuts', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React, {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        sessionId: 's-tabs',
        workspaceRoot: '/mnt/data/demo-repo',
        workspaceName: 'demo-repo',
        hasWorkspaceProfile: false,
        updatedAt: null,
        globalConfig: { maxWorkers: 2, validatorMode: 'dual', fsInspectFallback: 'auto' },
        workspaceOverrides: {},
        effectiveConfig: { maxWorkers: 2, validatorMode: 'dual', fsInspectFallback: 'auto' },
        environment: {
          platform: 'linux',
          arch: 'x64',
          checkedAt: '2026-12-10T10:00:00.000Z',
          overall: 'ok',
          gitState: 'ready',
          shellTool: 'bash',
          fsFallbackActive: false,
          checks: [{ id: 'git', label: 'Git', status: 'ok', detail: 'git 2.45.0', installHint: null }],
        },
      }),
    }),
    AbortController,
  })
  const { MissionBoardTab, MissionDock, MissionHeaderAction, requestMissionBoardView } = mod.__internals

  const ctx = createMockCtx({
    form: createMockForm({ maxWorkers: 2 }, 1),
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })

  // 1. Empty pre-mission screen renders [ Board | Models ] with data-mission-board="empty" and bounded scrollport.
  const emptyFace = createObservable(null)
  const emptyBoard = mount(MissionBoardTab, { ctx, sessionId: 's-tabs', missionFace: emptyFace })
  await flush()
  emptyBoard.rerender()

  assert.equal(emptyBoard.tree.props['data-mission-board'], 'empty')
  assert.equal(emptyBoard.tree.props['data-mission-board-view'], 'board')
  assert.equal(emptyBoard.tree.props.style.height, '100%')
  assert.equal(emptyBoard.tree.props.style.overflow, 'hidden')
  const emptyTabs = findAll(emptyBoard.tree, n => n.type === 'button' && n.props?.role === 'tab')
  assert.deepEqual(emptyTabs.map(n => n.props['data-mission-board-view-tab']), ['board', 'models'])
  assert.equal(findAll(emptyBoard.tree, n => n.props?.['data-mission-env-alert'] !== undefined).length, 0, 'ok environment must not show alert banner')

  // Switching to Models on empty pre-mission screen keeps boardShell + boardScroll and mounts MissionModelsPanel.
  emptyTabs.find(n => n.props['data-mission-board-view-tab'] === 'models').props.onClick()
  emptyBoard.rerender()
  assert.equal(emptyBoard.tree.props['data-mission-board'], 'empty')
  assert.equal(emptyBoard.tree.props['data-mission-board-view'], 'models')
  const emptyScroll = findAll(emptyBoard.tree, n => n.props?.['data-mission-board-scroll'] !== undefined)[0]
  assert.equal(emptyScroll.props.style.overflowY, 'auto')
  assert.equal(emptyScroll.props.style.overscrollBehavior, 'contain')
  assert.equal(findAll(emptyBoard.tree, n => n.props?.['data-mission-models-panel'] === 'project').length, 1)
  assert.ok(textOf(emptyBoard.tree).includes('This Project (demo-repo)'))
  emptyBoard.unmount()

  // 2. Planning phase (unapproved) shows [ Board | Models ] (no Plan tab yet).
  const missionFace = createObservable({
    id: 'm-tabs',
    title: 'Tabs test',
    objective: 'Verify 3-tab navigation',
    phase: 'planning',
    paused: false,
    approved: false,
    planVersion: 0,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    tasks: [],
  })
  const activeBoard = mount(MissionBoardTab, { ctx, sessionId: 's-tabs', missionFace })
  await flush()
  activeBoard.rerender()
  const planningTabs = findAll(activeBoard.tree, n => n.type === 'button' && n.props?.['data-mission-board-view-tab'] !== undefined)
  assert.deepEqual(planningTabs.map(n => n.props['data-mission-board-view-tab']), ['board', 'models'])

  // 3. Approved mission shows [ Board | Plan v2 | Models ] and bounded scrollport on Models view.
  missionFace.set({
    ...missionFace.getSnapshot(),
    phase: 'executing',
    approved: true,
    planVersion: 2,
    tasks: [{ id: 't1', subject: 'Task one', status: 'in_progress', mode: 'worktree', milestoneId: 'M1' }],
  })
  activeBoard.rerender()
  const approvedTabs = findAll(activeBoard.tree, n => n.type === 'button' && n.props?.['data-mission-board-view-tab'] !== undefined)
  assert.deepEqual(approvedTabs.map(n => n.props['data-mission-board-view-tab']), ['board', 'plan', 'models'])
  assert.equal(textOf(approvedTabs[1]), 'Plan v2')

  // Open TaskDetailDrawer, then switch to Models -> drawer closes and Models panel renders inside boardScroll.
  findAll(activeBoard.tree, n => n.props?.['data-mission-task-card'] === 't1')[0].props.onClick()
  activeBoard.rerender()
  assert.equal(findAll(activeBoard.tree, n => n.props?.['data-mission-task-drawer'] === 't1').length, 1)
  findAll(activeBoard.tree, n => n.props?.['data-mission-board-view-tab'] === 'models')[0].props.onClick()
  activeBoard.rerender()
  assert.equal(findAll(activeBoard.tree, n => n.props?.['data-mission-task-drawer'] !== undefined).length, 0)
  assert.equal(activeBoard.tree.props['data-mission-board-view'], 'models')
  assert.equal(activeBoard.tree.props.style.height, '100%')
  assert.equal(findAll(activeBoard.tree, n => n.props?.['data-mission-board-scroll'] !== undefined)[0].props.style.overflowY, 'auto')
  assert.ok(findAll(activeBoard.tree, n => n.props?.['data-mission-models-active-mission-note'] !== undefined).length === 1)
  activeBoard.unmount()

  // 4. MissionDock ⚙ Models button & MissionHeaderAction ⚙ button set 'models' intent and open MissionBoardTab directly on Models.
  const dock = mount(MissionDock, { ctx, sessionId: 's-dock-m', missionFace })
  const dockModelsBtn = findAll(dock.tree, n => n.type === 'button' && n.props?.['data-mission-dock-models'] !== undefined)[0]
  assert.ok(dockModelsBtn, 'MissionDock must render ⚙ Models button')
  assert.ok(textOf(dockModelsBtn).includes('⚙'))
  assert.ok(textOf(dockModelsBtn).includes('Models'))
  dockModelsBtn.props.onClick()
  assert.equal(ctx.openedTabs.at(-1).kind, 'missionBoard')
  dock.unmount()

  // Mounting MissionBoardTab consumes 'models' intent once.
  const openedBoard = mount(MissionBoardTab, { ctx, sessionId: 's-dock-m', missionFace })
  await flush()
  openedBoard.rerender()
  assert.equal(openedBoard.tree.props['data-mission-board-view'], 'models')
  // Live requestMissionBoardView('board') switches an already-mounted board back to Board.
  requestMissionBoardView('s-dock-m', 'board')
  openedBoard.rerender()
  assert.equal(openedBoard.tree.props['data-mission-board-view'], 'board')
  openedBoard.unmount()

  // MissionDock onOpenModels surfaces async { ok: false } errors cleanly.
  const errDock = mount(MissionDock, {
    ctx,
    sessionId: 's-dock-err',
    missionFace,
    onOpenModels: async () => ({ ok: false, message: 'models pane unavailable' }),
  })
  findAll(errDock.tree, n => n.type === 'button' && n.props?.['data-mission-dock-models'] !== undefined)[0].props.onClick()
  await flush()
  errDock.rerender()
  assert.ok(textOf(findAll(errDock.tree, n => n.props?.['data-mission-dock-error'] !== undefined)[0]).includes('models pane unavailable'))
  errDock.unmount()

  // MissionHeaderAction renders quick ⚙ Models button alongside Mission 0/1.
  const header = mount(MissionHeaderAction, { ctx, sessionId: 's-hdr-m', missionFace })
  const hdrModelsBtn = findAll(header.tree, n => n.type === 'button' && n.props?.['data-mission-header-models'] !== undefined)[0]
  assert.ok(hdrModelsBtn, 'MissionHeaderAction must render ⚙ Models shortcut')
  hdrModelsBtn.props.onClick()
  assert.equal(ctx.openedTabs.at(-1).kind, 'missionBoard')
  header.unmount()
  const hdrBoard = mount(MissionBoardTab, { ctx, sessionId: 's-hdr-m', missionFace: createObservable(null) })
  await flush()
  hdrBoard.rerender()
  assert.equal(hdrBoard.tree.props['data-mission-board-view'], 'models')
  hdrBoard.unmount()
})

test('0.4.3 MissionModelsPanel: Project vs Global scope, workspace-config get/set/reset/doctor, Reset to Global, and graceful 404 fallback', async () => {
  const { React, mount } = createReactHarness()
  const requests = []
  let serverState = {
    ok: true,
    sessionId: 's-ws',
    workspaceRoot: 'C:\\Users\\dev\\my-app',
    workspaceName: 'my-app',
    hasWorkspaceProfile: false,
    updatedAt: null,
    globalConfig: {
      lead: { provider: 'deepseek', model: 'deepseek-reasoner' },
      worker: {},
      workerPool: [],
      workerPoolMode: 'weighted',
      validator: {},
      validatorMode: 'dual',
      maxWorkers: 2,
      maxValidationRounds: 3,
      validationBudgetScope: 'milestone',
      fsInspectFallback: 'auto',
    },
    workspaceOverrides: {},
    effectiveConfig: {
      lead: { provider: 'deepseek', model: 'deepseek-reasoner' },
      worker: {},
      workerPool: [],
      workerPoolMode: 'weighted',
      validator: {},
      validatorMode: 'dual',
      maxWorkers: 2,
      maxValidationRounds: 3,
      validationBudgetScope: 'milestone',
      fsInspectFallback: 'auto',
    },
    environment: {
      platform: 'win32',
      arch: 'x64',
      checkedAt: '2026-12-10T10:10:00.000Z',
      overall: 'ok',
      gitState: 'ready',
      shellTool: 'pwsh',
      fsFallbackActive: false,
      checks: [
        { id: 'git', label: 'Git', status: 'ok', detail: 'git 2.47.0.windows.1', installHint: null },
        { id: 'shell', label: 'PowerShell', status: 'ok', detail: 'pwsh 7.4', installHint: null },
      ],
    },
  }

  const { mod } = loadClient(React, {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      requests.push({ url, body })
      if (url === '/api/mission-pilot/route-policy') {
        return { ok: false, status: 404, json: async () => ({ ok: false }) }
      }
      if (url === '/api/mission-pilot/workspace-config') {
        if (body.action === 'set') {
          const overrides = body.overrides || {}
          serverState = {
            ...serverState,
            hasWorkspaceProfile: Object.keys(overrides).length > 0,
            updatedAt: '2026-12-10T10:15:00.000Z',
            workspaceOverrides: overrides,
            effectiveConfig: { ...serverState.globalConfig, ...overrides },
          }
        } else if (body.action === 'reset') {
          serverState = {
            ...serverState,
            hasWorkspaceProfile: false,
            updatedAt: null,
            workspaceOverrides: {},
            effectiveConfig: { ...serverState.globalConfig },
          }
        } else if (body.action === 'doctor') {
          serverState = {
            ...serverState,
            environment: {
              ...serverState.environment,
              checkedAt: '2026-12-10T10:20:00.000Z',
            },
          }
        }
        return { ok: true, status: 200, json: async () => serverState }
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) }
    },
    AbortController,
  })
  const { MissionModelsPanel } = mod.__internals

  const globalForm = createMockForm({
    lead: { provider: 'deepseek', model: 'deepseek-reasoner' },
    maxWorkers: 2,
  }, 1)
  const ctx = createMockCtx({
    form: globalForm,
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })

  const panel = mount(MissionModelsPanel, { ctx, sessionId: 's-ws' })
  await flush()
  panel.rerender()

  // 1. Initial load fetches workspace-config { action: 'get', sessionId: 's-ws' } and defaults to This Project scope.
  const wsRequests = () => requests.filter(r => r.url === '/api/mission-pilot/workspace-config')
  assert.deepEqual(plain(wsRequests()[0].body), { action: 'get', sessionId: 's-ws' })
  assert.equal(panel.tree.props['data-mission-models-panel'], 'project')
  assert.equal(findAll(panel.tree, n => n.props?.['data-mission-models-profile-status'] === 'inheriting').length, 1)
  assert.ok(textOf(panel.tree).includes('Inheriting global defaults'))
  assert.ok(textOf(findAll(panel.tree, n => n.props?.['data-mission-models-effective-strip'] !== undefined)[0]).includes('deepseek/deepseek-reasoner'))

  // Reset to Global Defaults button is disabled while inheriting.
  const resetGlobalBtn0 = findAll(panel.tree, n => n.props?.['data-mission-models-reset-global'] !== undefined)[0]
  assert.equal(resetGlobalBtn0.props.disabled, true)

  // 2. Edit maxWorkers and Advanced fsInspectFallback in This Project -> Save sends minimal overrides via action:'set'.
  findAll(panel.tree, n => n.props?.id === 'mp-ws-max-workers')[0].props.onChange({ target: { value: '4' } })
  panel.rerender()
  findAll(panel.tree, n => n.props?.id === 'mp-ws-advanced-toggle')[0].props.onClick()
  panel.rerender()
  findAll(panel.tree, n => n.props?.id === 'mp-ws-fs-inspect-fallback')[0].props.onChange({ target: { value: 'always' } })
  panel.rerender()

  const saveProjectBtn = findAll(panel.tree, n => n.props?.['data-mission-models-save'] !== undefined)[0]
  assert.equal(saveProjectBtn.props.disabled, false)
  await saveProjectBtn.props.onClick()
  await flush()
  panel.rerender()

  assert.deepEqual(plain(wsRequests().at(-1).body), {
    action: 'set',
    sessionId: 's-ws',
    overrides: { maxWorkers: 4, fsInspectFallback: 'always' },
  })
  assert.equal(findAll(panel.tree, n => n.props?.['data-mission-models-profile-status'] === 'custom').length, 1)
  assert.ok(textOf(panel.tree).includes('Custom project config'))
  assert.ok(textOf(panel.tree).includes('Saved per-project configuration'))

  // 3. Reset to Global Defaults is now enabled and calls { action: 'reset', sessionId: 's-ws' }.
  const resetGlobalBtn = findAll(panel.tree, n => n.props?.['data-mission-models-reset-global'] !== undefined)[0]
  assert.equal(resetGlobalBtn.props.disabled, false)
  await resetGlobalBtn.props.onClick()
  await flush()
  panel.rerender()

  assert.deepEqual(plain(wsRequests().at(-1).body), { action: 'reset', sessionId: 's-ws' })
  assert.equal(findAll(panel.tree, n => n.props?.['data-mission-models-profile-status'] === 'inheriting').length, 1)
  assert.equal(findAll(panel.tree, n => n.props?.id === 'mp-ws-max-workers')[0].props.value, '2')

  // 4. Switch to Global Default scope -> renders embedded MissionForm and mutates globalForm directly.
  findAll(panel.tree, n => n.props?.['data-mission-models-scope'] === 'global')[0].props.onClick()
  panel.rerender()
  await flush()
  panel.rerender()
  assert.equal(panel.tree.props['data-mission-models-panel'], 'global')
  assert.equal(findAll(panel.tree, n => n.props?.['data-mission-global-form'] !== undefined).length, 1)
  findAll(panel.tree, n => n.props?.id === 'mp-global-max-workers')[0].props.onChange({ target: { value: '5' } })
  panel.rerender()
  await findAll(panel.tree, n => n.type === 'button' && textOf(n).includes('Save configuration'))[0].props.onClick()
  panel.rerender()
  assert.equal(globalForm.mutateCalls.length, 1)
  assert.deepEqual(plain(globalForm.mutateCalls[0].ops), [{ op: 'set', path: ['maxWorkers'], value: 5 }])

  // Switching back to This Project triggers a fresh 'get'.
  findAll(panel.tree, n => n.props?.['data-mission-models-scope'] === 'project')[0].props.onClick()
  await flush()
  panel.rerender()
  assert.equal(wsRequests().at(-1).body.action, 'get')
  panel.unmount()

  // 5. Graceful degradation: when /api/mission-pilot/workspace-config returns 404 or network error, fall back to Global Default without crashing.
  const { mod: modFallback } = loadClient(React, {
    fetch: async () => ({ ok: false, status: 404, json: async () => ({ ok: false }) }),
    AbortController,
  })
  const fallbackPanel = mount(modFallback.__internals.MissionModelsPanel, { ctx, sessionId: 's-404' })
  await flush()
  fallbackPanel.rerender()
  assert.equal(fallbackPanel.tree.props['data-mission-models-panel'], 'global')
  assert.equal(findAll(fallbackPanel.tree, n => n.props?.['data-mission-models-fallback'] !== undefined).length, 1)
  assert.equal(findAll(fallbackPanel.tree, n => n.props?.['data-mission-global-form'] !== undefined).length, 1)
  fallbackPanel.unmount()

  const { mod: modNetErr } = loadClient(React, {
    fetch: async () => { throw new TypeError('network down') },
    AbortController,
  })
  const netErrPanel = mount(modNetErr.__internals.MissionModelsPanel, { ctx, sessionId: 's-net' })
  await flush()
  netErrPanel.rerender()
  assert.equal(netErrPanel.tree.props['data-mission-models-panel'], 'global')
  assert.equal(findAll(netErrPanel.tree, n => n.props?.['data-mission-global-form'] !== undefined).length, 1)
  netErrPanel.unmount()
})

test('0.4.3 Environment Doctor Card & Board Alert Banner: platform/gitState/fsFallback, installHint Copy, Re-check, click-through, dismiss, and 100% EN/VI parity', async () => {
  const { React, mount } = createReactHarness()
  const copied = []
  const doctorCalls = []
  let doctorRunCount = 0

  const makePayload = (overall, gitState, checkedAt) => ({
    ok: true,
    sessionId: 's-doc',
    workspaceRoot: 'C:\\Projects\\app',
    workspaceName: 'app',
    hasWorkspaceProfile: false,
    updatedAt: null,
    globalConfig: { maxWorkers: 2, fsInspectFallback: 'auto' },
    workspaceOverrides: {},
    effectiveConfig: { maxWorkers: 2, fsInspectFallback: 'auto' },
    environment: {
      platform: 'win32',
      arch: 'x64',
      checkedAt,
      overall,
      gitState,
      shellTool: overall === 'error' ? null : 'pwsh',
      fsFallbackActive: overall !== 'ok',
      checks: [
        {
          id: 'git',
          label: 'Git binary',
          status: overall === 'ok' ? 'ok' : 'error',
          detail: overall === 'ok' ? 'git 2.47.0 detected' : 'git executable not found in PATH',
          installHint: overall === 'ok' ? null : 'winget install --id Git.Git -e',
        },
        {
          id: 'rg',
          label: 'Ripgrep',
          status: overall === 'ok' ? 'ok' : 'warn',
          detail: overall === 'ok' ? 'rg 14.1.0 detected' : 'rg missing; pure-Node mission_fs_inspect active',
          installHint: overall === 'ok' ? null : 'winget install BurntSushi.ripgrep.MSVC',
        },
      ],
    },
  })

  const { mod } = loadClient(React, {
    navigator: { clipboard: { writeText: async text => { copied.push(text) } } },
    fetch: async (url, init) => {
      if (url !== '/api/mission-pilot/workspace-config') {
        return { ok: false, status: 404, json: async () => ({ ok: false }) }
      }
      const body = JSON.parse(init.body)
      doctorCalls.push(body)
      if (body.action === 'doctor') {
        doctorRunCount += 1
        return {
          ok: true,
          status: 200,
          json: async () => makePayload('ok', 'ready', `2026-12-10T11:0${doctorRunCount}:00.000Z`),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => makePayload('error', 'no_git_binary', '2026-12-10T11:00:00.000Z'),
      }
    },
    AbortController,
  })
  const { MissionBoardTab, DICT_EN, DICT_VI } = mod.__internals

  // 100% EN/VI i18n parity check after all 0.4.3 additions.
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())

  const ctx = createMockCtx({
    form: createMockForm({ maxWorkers: 2 }, 1),
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  const board = mount(MissionBoardTab, { ctx, sessionId: 's-doc', missionFace: createObservable(null) })
  await flush()
  board.rerender()

  // 1. Compact Environment Alert Banner appears at top of Board when overall is 'error'.
  const alertBanner = findAll(board.tree, n => n.props?.['data-mission-env-alert'] === 'error')[0]
  assert.ok(alertBanner, 'Board must display EnvironmentAlertBanner when environment.overall === error')
  assert.ok(textOf(alertBanner).includes('Git binary'))
  assert.ok(textOf(alertBanner).includes('Ripgrep'))

  // Click-through 'Open Models' switches MissionBoardTab directly to the Models view.
  findAll(alertBanner, n => n.props?.['data-mission-env-alert-open'] !== undefined)[0].props.onClick()
  board.rerender()
  assert.equal(board.tree.props['data-mission-board-view'], 'models')

  // 2. Environment Doctor Card displays platform/arch, gitState, shellTool, fsFallbackActive, check rows, and Copy installHint buttons.
  const doctorCard = findAll(board.tree, n => n.props?.['data-mission-env-doctor'] === 'error')[0]
  assert.ok(doctorCard, 'Models tab must render EnvironmentDoctorCard')
  assert.equal(textOf(findAll(doctorCard, n => n.props?.['data-mission-doctor-platform'] !== undefined)[0]), 'win32/x64')
  assert.ok(textOf(findAll(doctorCard, n => n.props?.['data-mission-doctor-git-state'] === 'no_git_binary')[0]).includes('no_git_binary'))
  assert.equal(findAll(doctorCard, n => n.props?.['data-mission-doctor-fs-fallback'] === 'active').length, 1)
  const docText = textOf(doctorCard)
  assert.ok(docText.includes('❌ Git binary'))
  assert.ok(docText.includes('⚠️ Ripgrep'))
  assert.ok(docText.includes('winget install --id Git.Git -e'))
  assert.ok(docText.includes('winget install BurntSushi.ripgrep.MSVC'))

  // One-click Copy button copies installHint to clipboard and shows Copied feedback.
  const copyGitBtn = findAll(doctorCard, n => n.props?.['data-mission-doctor-copy'] === 'git')[0]
  copyGitBtn.props.onClick()
  await flush()
  board.rerender()
  assert.equal(copied.at(-1), 'winget install --id Git.Git -e')
  assert.equal(textOf(findAll(board.tree, n => n.props?.['data-mission-doctor-copy'] === 'git')[0]), 'Copied')

  // 3. Re-check button sends { action: 'doctor', sessionId: 's-doc', force: true } and updates state to healthy.
  const recheckBtn = findAll(board.tree, n => n.props?.['data-mission-doctor-recheck'] !== undefined)[0]
  await recheckBtn.props.onClick()
  await flush()
  board.rerender()
  assert.deepEqual(plain(doctorCalls.at(-1)), { action: 'doctor', sessionId: 's-doc', force: true })
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-env-doctor'] === 'ok').length, 1)
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-doctor-fs-fallback'] === 'standby').length, 1)
  assert.ok(textOf(board.tree).includes('✅ Git binary'))

  // Switch back to Board -> healthy environment no longer shows the alert banner.
  findAll(board.tree, n => n.props?.['data-mission-board-view-tab'] === 'board')[0].props.onClick()
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-env-alert'] !== undefined).length, 0)

  // 4. Verify dismissible warning banner + Vietnamese localization.
  ctx.locale.setActive('vi')
  const warnBoard = mount(MissionBoardTab, { ctx, sessionId: 's-doc', missionFace: createObservable(null) })
  await flush()
  warnBoard.rerender()
  const viAlert = findAll(warnBoard.tree, n => n.props?.['data-mission-env-alert'] === 'error')[0]
  assert.ok(viAlert)
  assert.ok(textOf(viAlert).includes('Mở tab Model'))
  findAll(viAlert, n => n.props?.['data-mission-env-alert-dismiss'] !== undefined)[0].props.onClick()
  warnBoard.rerender()
  assert.equal(findAll(warnBoard.tree, n => n.props?.['data-mission-env-alert'] !== undefined).length, 0)

  // Switch to Models in VI and confirm Vietnamese Doctor & Models labels.
  findAll(warnBoard.tree, n => n.props?.['data-mission-board-view-tab'] === 'models')[0].props.onClick()
  warnBoard.rerender()
  const viModelsText = textOf(warnBoard.tree)
  assert.ok(viModelsText.includes('Chẩn đoán môi trường'))
  assert.ok(viModelsText.includes('Kiểm tra lại'))
  assert.ok(viModelsText.includes('Dự án này (app)'))
  assert.ok(viModelsText.includes('Mặc định toàn cục'))
  assert.ok(viModelsText.includes('Dự phòng FS đang bật'))

  warnBoard.unmount()
  board.unmount()
})

test('0.4.3 Phase 1 verifier fixes: 18-key project allowlist, cross-session race isolation, Board/Models shortcuts, and doctorError/Retry/needsFsFallback', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    PROJECT_OVERRIDE_KEYS,
    toDraft,
    buildWorkspaceOverrides,
    EnvironmentDoctorCard,
    createLocalTranslator,
  } = mod.__internals

  // 1. PROJECT_OVERRIDE_KEYS matches the exact 29 backend-allowed workspace override keys, and buildWorkspaceOverrides never emits global-only keys.
  assert.equal(PROJECT_OVERRIDE_KEYS.length, 29)
  assert.ok(PROJECT_OVERRIDE_KEYS.includes('planningDepth'))
  assert.ok(PROJECT_OVERRIDE_KEYS.includes('advisor'))
  assert.ok(PROJECT_OVERRIDE_KEYS.includes('advisorMode'))
  assert.ok(PROJECT_OVERRIDE_KEYS.includes('maxAdvisorRounds'))
  assert.ok(PROJECT_OVERRIDE_KEYS.includes('advisorLenses'))
  assert.ok(PROJECT_OVERRIDE_KEYS.includes('workerSoftWrapUpLeadMs'))
  assert.ok(PROJECT_OVERRIDE_KEYS.includes('gateCommands'))
  assert.ok(PROJECT_OVERRIDE_KEYS.includes('planningMcpGroups'))
  const baseGlobal = toDraft({
    workerTimeoutMs: 1_200_000,
    validatorTimeoutMs: 600_000,
    reviewTimeoutMs: 1_800_000,
    disposeGraceMs: 15_000,
    autoEnableTeams: true,
    stateTtlDays: 14,
    maxWorkers: 2,
    toolIsolation: 'strict',
  })
  const dirtyDraft = {
    ...baseGlobal,
    workerTimeoutMs: '120000',
    validatorTimeoutMs: '120000',
    reviewTimeoutMs: '120000',
    disposeGraceMs: '10000',
    autoEnableTeams: false,
    stateTtlDays: '30',
    maxWorkers: '6',
    toolIsolation: 'workers-only',
  }
  const overrides = buildWorkspaceOverrides(dirtyDraft, baseGlobal)
  assert.deepEqual(plain(overrides), { maxWorkers: 6, toolIsolation: 'workers-only' })
  for (const forbidden of ['workerTimeoutMs', 'validatorTimeoutMs', 'reviewTimeoutMs', 'disposeGraceMs', 'autoEnableTeams', 'stateTtlDays']) {
    assert.equal(Object.hasOwn(overrides, forbidden), false, `global-only key ${forbidden} must never be emitted in project overrides`)
  }

  // 2. EnvironmentDoctorCard falls back to environment.needsFsFallback when fsFallbackActive is omitted.
  const tEn = createLocalTranslator('en')
  const docNeedsFs = mount(EnvironmentDoctorCard, {
    environment: {
      platform: 'win32',
      arch: 'x64',
      overall: 'warn',
      gitState: 'ready',
      shellTool: 'pwsh',
      needsFsFallback: true,
      checks: [],
    },
    t: tEn,
  })
  assert.equal(findAll(docNeedsFs.tree, n => n.props?.['data-mission-doctor-fs-fallback'] === 'active').length, 1)
  docNeedsFs.unmount()

  // 3. Cross-session stale data & in-flight race isolation + hidden global-only fields in Project scope + scoped doctorError + Retry on error.
  let resolveSlowSetA = null
  let failGetBOnce = true
  let failSaveB = false
  let failDoctorB = false
  const abortedSignals = []

  const payloadFor = (sid, name, workers, overall = 'ok') => ({
    ok: true,
    sessionId: sid,
    workspaceRoot: `/repos/${name}`,
    workspaceName: name,
    hasWorkspaceProfile: false,
    updatedAt: null,
    globalConfig: { maxWorkers: 2, fsInspectFallback: 'auto', toolIsolation: 'strict' },
    workspaceOverrides: {},
    effectiveConfig: { maxWorkers: workers, fsInspectFallback: 'auto', toolIsolation: 'strict' },
    environment: {
      platform: 'linux',
      arch: 'x64',
      checkedAt: `2026-12-10T12:00:00.000Z`,
      overall,
      gitState: 'ready',
      shellTool: 'bash',
      fsFallbackActive: false,
      checks: [{ id: 'git', label: 'Git', status: 'ok', detail: 'ok', installHint: null }],
    },
  })

  const { mod: raceMod } = loadClient(React, {
    fetch: async (url, init) => {
      if (url !== '/api/mission-pilot/workspace-config') {
        return { ok: false, status: 404, json: async () => ({ ok: false }) }
      }
      if (init?.signal) {
        init.signal.addEventListener('abort', () => { abortedSignals.push(JSON.parse(init.body)) })
      }
      const body = JSON.parse(init.body)
      if (body.sessionId === 'sess-A' && body.action === 'set') {
        return await new Promise(resolve => {
          resolveSlowSetA = () => resolve({
            ok: true,
            status: 200,
            json: async () => payloadFor('sess-A', 'repo-A', 7),
          })
        })
      }
      if (body.sessionId === 'sess-A') {
        return { ok: true, status: 200, json: async () => payloadFor('sess-A', 'repo-A', 3) }
      }
      if (body.sessionId === 'sess-B' && body.action === 'get' && failGetBOnce) {
        failGetBOnce = false
        return { ok: false, status: 500, json: async () => ({ ok: false, error: 'temporary backend error' }) }
      }
      if (body.sessionId === 'sess-B' && body.action === 'set' && failSaveB) {
        return { ok: false, status: 400, json: async () => ({ ok: false, error: 'save rejected' }) }
      }
      if (body.sessionId === 'sess-B' && body.action === 'doctor' && failDoctorB) {
        return { ok: false, status: 500, json: async () => ({ ok: false, error: 'doctor probe failed' }) }
      }
      return { ok: true, status: 200, json: async () => payloadFor('sess-B', 'repo-B', 5) }
    },
    AbortController,
  })
  const { MissionModelsPanel, MissionBoardTab, MissionDock, MissionHeaderAction } = raceMod.__internals

  const ctx = createMockCtx({
    form: createMockForm({ maxWorkers: 2 }, 1),
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })

  const panel = mount(MissionModelsPanel, { ctx, sessionId: 'sess-A' })
  await flush()
  panel.rerender()
  assert.ok(textOf(panel.tree).includes('This Project (repo-A)'))

  // Open Advanced in Project scope: 6 project-overridable fields exist, 6 global-only fields are hidden.
  findAll(panel.tree, n => n.props?.id === 'mp-ws-advanced-toggle')[0].props.onClick()
  panel.rerender()
  for (const hiddenId of [
    'mp-ws-worker-timeout-ms',
    'mp-ws-validator-timeout-ms',
    'mp-ws-review-timeout-ms',
    'mp-ws-dispose-grace-ms',
    'mp-ws-auto-enable-teams',
    'mp-ws-state-ttl-days',
  ]) {
    assert.equal(findAll(panel.tree, n => n.props?.id === hiddenId).length, 0, `Project scope must hide global-only #${hiddenId}`)
  }
  for (const visibleId of [
    'mp-ws-tool-isolation',
    'mp-ws-lead-auto-approve-sensitive',
    'mp-ws-capability-curator',
    'mp-ws-repo-mirror-mode',
    'mp-ws-repo-mirror-max-keep',
    'mp-ws-fs-inspect-fallback',
    'mp-ws-planning-depth',
  ]) {
    assert.equal(findAll(panel.tree, n => n.props?.id === visibleId).length, 1, `Project scope must show #${visibleId}`)
  }

  // Trigger slow in-flight 'set' on sess-A, then switch sessionId to sess-B before sess-A resolves.
  findAll(panel.tree, n => n.props?.id === 'mp-ws-max-workers')[0].props.onChange({ target: { value: '7' } })
  panel.rerender()
  const savePromiseA = findAll(panel.tree, n => n.props?.['data-mission-models-save'] !== undefined)[0].props.onClick()
  panel.rerender({ ctx, sessionId: 'sess-B' })
  // Immediately after switching to sess-B, sess-A's repo-A data must NOT appear and in-flight A request must be aborted.
  assert.equal(textOf(panel.tree).includes('repo-A'), false, 'switching session must not render previous session workspace')
  assert.ok(abortedSignals.some(b => b.sessionId === 'sess-A' && b.action === 'set'), 'in-flight set from previous session must be aborted')

  // First get for sess-B returns 500 -> shows error + Retry button (NOT stale repo-A data).
  await flush()
  panel.rerender({ ctx, sessionId: 'sess-B' })
  assert.equal(textOf(panel.tree).includes('repo-A'), false)
  assert.ok(textOf(panel.tree).includes('temporary backend error'))
  const retryBtn = findAll(panel.tree, n => n.props?.['data-mission-models-retry'] !== undefined)[0]
  assert.ok(retryBtn, 'error state without draft must render Retry button')

  // Even if slow sess-A promise resolves now, it must NOT overwrite sess-B!
  resolveSlowSetA?.()
  await savePromiseA
  await flush()
  panel.rerender({ ctx, sessionId: 'sess-B' })
  assert.equal(textOf(panel.tree).includes('repo-A'), false)

  // Clicking Retry loads sess-B cleanly.
  retryBtn.props.onClick()
  await flush()
  panel.rerender({ ctx, sessionId: 'sess-B' })
  assert.ok(textOf(panel.tree).includes('This Project (repo-B)'))
  assert.equal(findAll(panel.tree, n => n.props?.id === 'mp-ws-max-workers')[0].props.value, '5')

  // Failed Save shows notice ONLY in Models panel, NEVER bleeding into EnvironmentDoctorCard.
  failSaveB = true
  findAll(panel.tree, n => n.props?.id === 'mp-ws-max-workers')[0].props.onChange({ target: { value: '6' } })
  panel.rerender({ ctx, sessionId: 'sess-B' })
  await findAll(panel.tree, n => n.props?.['data-mission-models-save'] !== undefined)[0].props.onClick()
  await flush()
  panel.rerender({ ctx, sessionId: 'sess-B' })
  assert.ok(textOf(findAll(panel.tree, n => n.props?.['data-mission-models-notice'] === 'error')[0]).includes('save rejected'))
  assert.equal(findAll(panel.tree, n => n.props?.['data-mission-doctor-error'] !== undefined).length, 0, 'save error must not bleed into EnvironmentDoctorCard')

  // Failed Re-check surfaces doctorError inside EnvironmentDoctorCard cleanly.
  failDoctorB = true
  findAll(panel.tree, n => n.props?.['data-mission-doctor-recheck'] !== undefined)[0].props.onClick()
  await flush()
  panel.rerender({ ctx, sessionId: 'sess-B' })
  assert.ok(textOf(findAll(panel.tree, n => n.props?.['data-mission-doctor-error'] !== undefined)[0]).includes('doctor probe failed'))
  panel.unmount()

  // 4. Clicking Board on MissionDock or main pill on MissionHeaderAction switches an already-open MissionBoardTab from Models back to Board;
  //    MissionDock Models button falls back to `/mission models` when sidebarRight cannot open.
  const activeFace = createObservable({
    id: 'm-nav',
    title: 'Nav check',
    phase: 'executing',
    paused: false,
    approved: true,
    planVersion: 1,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    tasks: [],
  })
  const navBoard = mount(MissionBoardTab, { ctx, sessionId: 'sess-B', missionFace: activeFace })
  await flush()
  navBoard.rerender()
  findAll(navBoard.tree, n => n.props?.['data-mission-board-view-tab'] === 'models')[0].props.onClick()
  navBoard.rerender()
  assert.equal(navBoard.tree.props['data-mission-board-view'], 'models')

  const navDock = mount(MissionDock, { ctx, sessionId: 'sess-B', missionFace: activeFace })
  findAll(navDock.tree, n => n.type === 'button' && textOf(n) === 'Board')[0].props.onClick()
  navBoard.rerender()
  assert.equal(navBoard.tree.props['data-mission-board-view'], 'board', 'MissionDock Board click must switch open tab from Models back to Board')

  // Switch to Plan, then click main MissionHeaderAction pill -> switches back to Board.
  findAll(navBoard.tree, n => n.props?.['data-mission-board-view-tab'] === 'plan')[0].props.onClick()
  navBoard.rerender()
  assert.equal(navBoard.tree.props['data-mission-board-view'], 'plan')
  const navHdr = mount(MissionHeaderAction, { ctx, sessionId: 'sess-B', missionFace: activeFace })
  findAll(navHdr.tree, n => n.props?.['data-mission-header-action'] !== undefined)[0].props.onClick()
  navBoard.rerender()
  assert.equal(navBoard.tree.props['data-mission-board-view'], 'board', 'MissionHeaderAction main pill must switch open tab back to Board')
  navHdr.unmount()
  navDock.unmount()
  navBoard.unmount()

  // MissionDock Models fallback runs `/mission models` (not `/mission board`) when sidebarRight is unavailable.
  const noSidebarCtx = createMockCtx({ localeActive: 'en' })
  noSidebarCtx.sidebarRight = null
  const fallbackDock = mount(MissionDock, { ctx: noSidebarCtx, sessionId: 'sess-fb', missionFace: activeFace })
  findAll(fallbackDock.tree, n => n.props?.['data-mission-dock-models'] !== undefined)[0].props.onClick()
  await flush()
  assert.equal(noSidebarCtx.executedCommands.at(-1).line, '/mission models')
  fallbackDock.unmount()
})

test('0.4.4 ActiveAgentsStrip retrying state pill (S.pillWarn), retryAttempt/lastTransientError telemetry, and EN/VI i18n parity', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { ActiveAgentsStrip, DICT_EN, DICT_VI, S, createLocalTranslator } = mod.__internals

  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())
  assert.equal(DICT_EN['agents.state.retrying'], 'Retrying')
  assert.equal(DICT_VI['agents.state.retrying'], 'Đang thử lại')

  const mission = {
    id: 'm-retry',
    phase: 'executing',
    runningWorkers: 1,
    runningValidators: 0,
    tasks: [{ id: 'ego-browse', subject: 'Browse' }],
    activeJobs: [{
      runId: 'wk-1',
      childId: 'child-1',
      name: 'mw-ego-browse-abc',
      role: 'worker',
      taskId: 'ego-browse',
      state: 'retrying',
      startedAt: Date.now() - 3_000,
    }],
    recentJobs: [],
  }
  const liveActivity = {
    activeJobs: [{
      runId: 'wk-1',
      childId: 'child-1',
      name: 'mw-ego-browse-abc',
      role: 'worker',
      taskId: 'ego-browse',
      state: 'retrying',
      retryAttempt: 1,
      maxRetryAttempts: 2,
      lastTransientError: 'HTTP 524 (origin_response_timeout): proxy read timeout',
    }],
    recentGuardDenials: [],
  }

  const enTree = mount(ActiveAgentsStrip, {
    mission,
    liveActivity,
    open: true,
    t: createLocalTranslator('en'),
  })
  const enText = textOf(enTree.tree)
  assert.ok(enText.includes('Retrying'))
  assert.ok(enText.includes('Retry 1/2'))
  assert.ok(enText.includes('HTTP 524 (origin_response_timeout)'))
  const warnPills = findAll(enTree.tree, n => n.type === 'span' && textOf(n) === 'Retrying')
  assert.equal(warnPills.length, 1)
  assert.equal(warnPills[0].props.style.color, S.pillWarn.color)
  assert.equal(findAll(enTree.tree, n => n.props?.['data-mission-agent-retry'] === '1/2').length, 1)
  enTree.unmount()

  const viTree = mount(ActiveAgentsStrip, {
    mission,
    liveActivity,
    open: true,
    t: createLocalTranslator('vi'),
  })
  const viText = textOf(viTree.tree)
  assert.ok(viText.includes('Đang thử lại'))
  assert.ok(viText.includes('Thử lại 1/2'))
  viTree.unmount()
})

test('0.4.5 planningDepth: DEFAULTS, 19-key PROJECT_OVERRIDE_KEYS, MissionForm (Global) and MissionModelsPanel (Project) saves, EN/VI parity & CSS tokens', async () => {
  const { React, mount } = createReactHarness()
  const wsCalls = []
  let serverState = {
    ok: true,
    sessionId: 's-plan',
    workspaceRoot: '/repos/demo',
    workspaceName: 'demo',
    hasWorkspaceProfile: false,
    updatedAt: null,
    globalConfig: { maxWorkers: 2, planningDepth: 'auto' },
    workspaceOverrides: {},
    effectiveConfig: { maxWorkers: 2, planningDepth: 'auto' },
    environment: {
      platform: 'linux',
      arch: 'x64',
      checkedAt: '2026-12-11T10:00:00.000Z',
      overall: 'ok',
      gitState: 'ready',
      shellTool: 'bash',
      fsFallbackActive: false,
      checks: [],
    },
  }

  const { mod } = loadClient(React, {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      if (url === '/api/mission-pilot/workspace-config') {
        wsCalls.push({ url, init, body })
        if (body.action === 'set') {
          const overrides = body.overrides || {}
          serverState = {
            ...serverState,
            hasWorkspaceProfile: Object.keys(overrides).length > 0,
            workspaceOverrides: overrides,
            effectiveConfig: { ...serverState.globalConfig, ...overrides },
          }
        }
        return { ok: true, status: 200, json: async () => serverState }
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) }
    },
    AbortController,
  })
  const {
    DEFAULTS,
    PLANNING_DEPTH_MODES,
    PROJECT_OVERRIDE_KEYS,
    DICT_EN,
    DICT_VI,
    S,
    FOCUS_CSS,
    toDraft,
    operations,
    buildWorkspaceOverrides,
    MissionForm,
    MissionModelsPanel,
  } = mod.__internals

  // 1. DEFAULTS, PLANNING_DEPTH_MODES, PROJECT_OVERRIDE_KEYS (22 keys), and 100% EN/VI parity.
  assert.equal(DEFAULTS.planningDepth, 'auto')
  assert.deepEqual(plain(PLANNING_DEPTH_MODES), ['auto', 'deep'])
  assert.equal(PROJECT_OVERRIDE_KEYS.length, 29)
  assert.ok(PROJECT_OVERRIDE_KEYS.includes('planningDepth'))
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())
  assert.equal(DICT_EN['advanced.planningDepth.auto'], 'Adaptive (standard)')
  assert.equal(DICT_VI['advanced.planningDepth.auto'], 'Thích ứng (mặc định)')
  assert.ok(DICT_EN['advanced.planningDepth.deep'].includes('Deep planning'))
  assert.ok(DICT_VI['advanced.planningDepth.deep'].includes('Lập kế hoạch chuyên sâu'))

  // Valid --dsw-* (and DSH layout --dsh-*) CSS tokens check across styles + focus CSS.
  const styleBlob = `${JSON.stringify(S)}\n${FOCUS_CSS}`
  const customVars = [...styleBlob.matchAll(/var\((--[a-z0-9-]+)/gi)].map(m => m[1])
  assert.ok(customVars.length > 0)
  for (const token of customVars) {
    assert.ok(
      token.startsWith('--dsw-') || token.startsWith('--dsh-'),
      `unexpected CSS custom property ${token}; must use --dsw-* or --dsh-*`,
    )
  }

  // 2. toDraft / operations / buildWorkspaceOverrides handle planningDepth cleanly.
  const baseDraft = toDraft({})
  assert.equal(baseDraft.planningDepth, 'auto')
  const deepDraft = { ...baseDraft, planningDepth: 'deep' }
  assert.deepEqual(plain(operations(deepDraft, baseDraft)), [{ op: 'set', path: ['planningDepth'], value: 'deep' }])
  assert.deepEqual(plain(buildWorkspaceOverrides(deepDraft, baseDraft)), { planningDepth: 'deep' })
  assert.equal(toDraft({ planningDepth: 'invalid-mode' }).planningDepth, 'auto')

  // 3. Global MissionForm renders #mp-planning-depth in Advanced and saves { op: 'set', path: ['planningDepth'], value: 'deep' }.
  const globalForm = createMockForm({ maxWorkers: 2, planningDepth: 'auto' }, 1)
  const ctx = createMockCtx({
    form: globalForm,
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  const formView = mount(MissionForm, { ctx })
  await flush()
  formView.rerender()
  findAll(formView.tree, n => n.props?.id === 'mp-advanced-toggle')[0].props.onClick()
  formView.rerender()
  const globalSelect = findAll(formView.tree, n => n.props?.id === 'mp-planning-depth')[0]
  assert.ok(globalSelect, 'Global MissionForm Advanced must render #mp-planning-depth')
  assert.equal(globalSelect.props.value, 'auto')
  globalSelect.props.onChange({ target: { value: 'deep' } })
  formView.rerender()
  await findAll(formView.tree, n => n.type === 'button' && textOf(n).includes('Save configuration'))[0].props.onClick()
  formView.rerender()
  assert.deepEqual(plain(globalForm.mutateCalls.at(-1).ops), [{ op: 'set', path: ['planningDepth'], value: 'deep' }])
  formView.unmount()

  // 4. MissionModelsPanel (This Project scope) renders #mp-ws-planning-depth and saves { planningDepth: 'deep' }.
  const panel = mount(MissionModelsPanel, { ctx, sessionId: 's-plan' })
  await flush()
  panel.rerender()
  findAll(panel.tree, n => n.props?.id === 'mp-ws-advanced-toggle')[0].props.onClick()
  panel.rerender()
  const projectSelect = findAll(panel.tree, n => n.props?.id === 'mp-ws-planning-depth')[0]
  assert.ok(projectSelect, 'Project scope Advanced must render #mp-ws-planning-depth')
  assert.equal(projectSelect.props.value, 'auto')
  projectSelect.props.onChange({ target: { value: 'deep' } })
  panel.rerender()
  await findAll(panel.tree, n => n.props?.['data-mission-models-save'] !== undefined)[0].props.onClick()
  await flush()
  panel.rerender()
  assert.deepEqual(plain(wsCalls.at(-1).body), {
    action: 'set',
    sessionId: 's-plan',
    overrides: { planningDepth: 'deep' },
  })
  panel.unmount()
})

test('0.4.5 Sidebar Project Models fix: no-workspace JSON vs route-404, Retry recovery, uiSession fallback, workspaceId discovery, credentials, and document.baseURI URLs', async () => {
  const { React, mount } = createReactHarness()
  const recordedFetches = []

  // 1. Verify fetchWorkspaceConfig distinguishes structured mission-workspace-config/no-workspace 404 from true missing-route 404,
  //    passes credentials: 'same-origin', sanitizes workspaceId (rejecting host paths), and resolves subpath document.baseURI.
  {
    const { mod } = loadClient(React, {
      URL,
      document: {
        baseURI: 'https://proxy.example.com/dsh/',
        querySelector: selector => (selector === 'base[href]' ? { href: 'https://proxy.example.com/dsh/' } : null),
      },
      fetch: async (url, init) => {
        recordedFetches.push({ url, credentials: init?.credentials, body: JSON.parse(init.body) })
        const body = JSON.parse(init.body)
        if (body.sessionId === 's-no-ws') {
          return {
            ok: false,
            status: 404,
            json: async () => ({
              ok: false,
              error: { code: 'mission-workspace-config/no-workspace', message: 'workspace root is unavailable for this session' },
            }),
          }
        }
        if (body.sessionId === 's-inactive') {
          return {
            ok: false,
            status: 403,
            json: async () => ({
              ok: false,
              error: { code: 'mission-workspace-config/session', message: 'workspace-config session is not active' },
            }),
          }
        }
        if (body.sessionId === 's-route-404') {
          return {
            ok: false,
            status: 404,
            json: async () => ({ ok: false, error: 'Not Found' }),
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            sessionId: body.sessionId,
            workspaceRoot: '/repos/demo',
            workspaceName: 'demo',
            effectiveConfig: { maxWorkers: 2 },
            globalConfig: { maxWorkers: 2 },
          }),
        }
      },
      AbortController,
    })
    const {
      fetchWorkspaceConfig,
      fetchMissionArtifact,
      resolveMissionApiUrl,
      sanitizeWorkspaceId,
      WORKSPACE_CONFIG_ROUTE,
      ARTIFACT_ROUTE,
    } = mod.__internals

    assert.equal(
      resolveMissionApiUrl(WORKSPACE_CONFIG_ROUTE),
      'https://proxy.example.com/dsh/api/mission-pilot/workspace-config',
    )
    assert.equal(sanitizeWorkspaceId('550e8400-e29b-41d4-a716-446655440000'), '550e8400-e29b-41d4-a716-446655440000')
    assert.equal(sanitizeWorkspaceId('/mnt/data/secret'), null)
    assert.equal(sanitizeWorkspaceId('C:\\Users\\dev\\repo'), null)
    assert.equal(sanitizeWorkspaceId('../escape'), null)

    const noWs = await fetchWorkspaceConfig({ action: 'get', sessionId: 's-no-ws', workspaceId: '/forbidden/path' })
    assert.equal(noWs.ok, false)
    assert.equal(noWs.unavailable, false, 'structured mission-workspace-config/no-workspace MUST NOT set unavailable=true')
    assert.equal(noWs.error.code, 'mission-workspace-config/no-workspace')
    assert.equal(recordedFetches.at(-1).url, 'https://proxy.example.com/dsh/api/mission-pilot/workspace-config')
    assert.equal(recordedFetches.at(-1).credentials, 'same-origin')
    assert.equal('workspaceId' in recordedFetches.at(-1).body, false, 'filesystem path must be stripped from workspaceId')

    const inactive = await fetchWorkspaceConfig({ action: 'get', sessionId: 's-inactive', workspaceId: 'ws-uuid-1' })
    assert.equal(inactive.ok, false)
    assert.equal(inactive.unavailable, false)
    assert.equal(inactive.error.code, 'mission-workspace-config/session')
    assert.equal(recordedFetches.at(-1).body.workspaceId, 'ws-uuid-1')

    const route404 = await fetchWorkspaceConfig({ action: 'get', sessionId: 's-route-404' })
    assert.equal(route404.ok, false)
    assert.equal(route404.unavailable, true, 'bare 404 without mission-workspace-config/* code must set unavailable=true')

    await fetchMissionArtifact({ sessionId: 's-ok', kind: 'plan' })
    assert.equal(recordedFetches.at(-1).url, `https://proxy.example.com/dsh/${ARTIFACT_ROUTE.slice(1)}`)
    assert.equal(recordedFetches.at(-1).credentials, 'same-origin')
  }

  // Root deployment (`document.baseURI === 'http://127.0.0.1:3000/'`) and same-origin SPA routes
  // (`/sessions/sess-123` without `<base href>`) keep canonical root-relative `/api/mission-pilot/...` routes,
  // while cross-origin Electron `<base href="http://127.0.0.1:43210/">` resolves against baseURI.
  {
    const { mod } = loadClient(React, {
      URL,
      document: { baseURI: 'http://127.0.0.1:3000/', querySelector: () => null },
    })
    assert.equal(mod.__internals.resolveMissionApiUrl('/api/mission-pilot/workspace-config'), '/api/mission-pilot/workspace-config')
  }
  {
    const { mod } = loadClient(React, {
      URL,
      location: { origin: 'https://dsh.example.com' },
      document: { baseURI: 'https://dsh.example.com/sessions/sess-123', querySelector: () => null },
    })
    assert.equal(
      mod.__internals.resolveMissionApiUrl('/api/mission-pilot/workspace-config'),
      '/api/mission-pilot/workspace-config',
      'same-origin SPA /sessions/<id> without <base href> must NOT rewrite to /sessions/api/...',
    )
  }
  {
    const { mod } = loadClient(React, {
      URL,
      location: { origin: 'null' },
      document: { baseURI: 'http://127.0.0.1:43210/', querySelector: () => null },
    })
    assert.equal(
      mod.__internals.resolveMissionApiUrl('/api/mission-pilot/workspace-config'),
      'http://127.0.0.1:43210/api/mission-pilot/workspace-config',
    )
  }

  // 2. MissionModelsPanel & MissionBoardTab:
  //    - `mission-workspace-config/no-workspace` keeps This Project clickable (NOT disabled!), shows localized error + Retry + Open Global Default.
  //    - `uiSession` fallback provides `sessionId` when prop is omitted and updates when switching sessions.
  //    - `workspaces.list` provides `workspaceId` (UUID, never path) and auto-recovers once workspace list hydrates!
  //    - Even on true route-404 (`unavailable`), This Project tab stays clickable and compact Retry re-probes cleanly.
  const panelCalls = []
  let mode = 'no-workspace'
  const { mod } = loadClient(React, {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      panelCalls.push({ url, credentials: init?.credentials, body })
      if (url === '/api/mission-pilot/route-policy') {
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { sessionId: body.sessionId } }) }
      }
      if (url === '/api/mission-pilot/workspace-config') {
        if (mode === 'route-404') {
          return { ok: false, status: 404, json: async () => ({ ok: false }) }
        }
        if (mode === 'no-workspace' && !body.workspaceId) {
          return {
            ok: false,
            status: 404,
            json: async () => ({
              ok: false,
              error: { code: 'mission-workspace-config/no-workspace', message: 'workspace root is unavailable for this session' },
            }),
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            sessionId: body.sessionId,
            workspaceRoot: '/repos/hydrated-app',
            workspaceName: 'hydrated-app',
            hasWorkspaceProfile: false,
            updatedAt: null,
            globalConfig: { maxWorkers: 2, planningDepth: 'auto' },
            workspaceOverrides: {},
            effectiveConfig: { maxWorkers: 2, planningDepth: 'auto' },
            environment: {
              platform: 'linux',
              arch: 'x64',
              checkedAt: '2026-12-11T10:30:00.000Z',
              overall: 'ok',
              gitState: 'ready',
              shellTool: 'bash',
              fsFallbackActive: false,
              checks: [],
            },
          }),
        }
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) }
    },
    AbortController,
  })
  const { MissionBoardTab, MissionModelsPanel } = mod.__internals

  const uiSessionCurrent = createObservable({ key: 'sess-blank-1' })
  const workspacesList = createObservable({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'pending', error: null })
  const ctx = createMockCtx({
    form: createMockForm({ maxWorkers: 2 }, 1),
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  ctx.uiSession = { adapter: { current: uiSessionCurrent } }
  ctx.workspaces = { list: workspacesList }

  // Mount MissionModelsPanel WITHOUT passing props.sessionId -> falls back to uiSession ('sess-blank-1').
  const panel = mount(MissionModelsPanel, { ctx })
  await flush()
  panel.rerender()

  // Verify credentials: 'same-origin' on BOTH route-policy and workspace-config calls!
  assert.ok(panelCalls.some(c => c.url === '/api/mission-pilot/route-policy' && c.credentials === 'same-origin'))
  const wsCalls0 = panelCalls.filter(c => c.url === '/api/mission-pilot/workspace-config')
  assert.equal(wsCalls0.at(-1).body.sessionId, 'sess-blank-1')
  assert.equal(wsCalls0.at(-1).credentials, 'same-origin')

  // Host returned 404 with mission-workspace-config/no-workspace -> This Project stays ACTIVE and NOT disabled!
  assert.equal(panel.tree.props['data-mission-models-panel'], 'project')
  const projTab = findAll(panel.tree, n => n.props?.['data-mission-models-scope'] === 'project')[0]
  assert.notEqual(projTab.props.disabled, true, 'This Project tab must NEVER be disabled on no-workspace')
  assert.equal(findAll(panel.tree, n => n.props?.['data-mission-models-fallback'] !== undefined).length, 0)
  assert.equal(findAll(panel.tree, n => n.props?.['data-mission-models-error'] === 'mission-workspace-config/no-workspace').length, 1)
  assert.ok(textOf(panel.tree).includes('No workspace directory is bound to this session yet'))
  assert.equal(findAll(panel.tree, n => n.props?.['data-mission-models-retry'] !== undefined).length, 1)
  assert.equal(findAll(panel.tree, n => n.props?.['data-mission-models-open-global'] !== undefined).length, 1)

  // Hydrate workspaces.list with a real workspaceId for 'sess-blank-1' -> auto-reprobes with workspaceId and unlocks This Project!
  workspacesList.set({
    items: [{
      workspaceId: '550e8400-e29b-41d4-a716-446655440000',
      path: '/repos/hydrated-app',
      title: 'hydrated-app',
      sessionIds: ['sess-blank-1'],
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  })
  panel.rerender()
  await flush()
  panel.rerender()

  const wsCalls1 = panelCalls.filter(c => c.url === '/api/mission-pilot/workspace-config')
  assert.equal(wsCalls1.at(-1).body.workspaceId, '550e8400-e29b-41d4-a716-446655440000')
  assert.equal(panel.tree.props['data-mission-models-panel'], 'project')
  assert.ok(textOf(panel.tree).includes('This Project (hydrated-app)'))

  // Switch active session via uiSession -> MissionModelsPanel reactively fetches for the new session!
  uiSessionCurrent.set({ key: 'sess-blank-2' })
  workspacesList.set({
    items: [{
      workspaceId: '660e8400-e29b-41d4-a716-446655440001',
      path: '/repos/second-app',
      title: 'second-app',
      sessionIds: ['sess-blank-2'],
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  })
  panel.rerender()
  await flush()
  panel.rerender()
  const wsCalls2 = panelCalls.filter(c => c.url === '/api/mission-pilot/workspace-config')
  assert.equal(wsCalls2.at(-1).body.sessionId, 'sess-blank-2')
  assert.equal(wsCalls2.at(-1).body.workspaceId, '660e8400-e29b-41d4-a716-446655440001')
  panel.unmount()

  // 3. Even on true route-404 (unavailable), This Project tab stays clickable + fallback has Retry; when server recovers, clicking This Project loads project config!
  mode = 'route-404'
  const board = mount(MissionBoardTab, { ctx, missionFace: createObservable(null) })
  await flush()
  board.rerender()
  findAll(board.tree, n => n.props?.['data-mission-board-view-tab'] === 'models')[0].props.onClick()
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-models-fallback'] !== undefined).length, 1)
  const unavailableProjTab = findAll(board.tree, n => n.props?.['data-mission-models-scope'] === 'project')[0]
  assert.notEqual(unavailableProjTab.props.disabled, true, 'This Project tab remains clickable to re-probe even when unavailable')
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-models-retry'] !== undefined).length, 1)

  mode = 'ok'
  unavailableProjTab.props.onClick()
  await flush()
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-models-fallback'] !== undefined).length, 0)
  assert.ok(textOf(board.tree).includes('This Project (hydrated-app)'))
  board.unmount()

  // 4. Regression: if workspaceId hydrates WHILE the initial workspace-less GET is still in-flight
  //    (status === 'loading'), settling to no-workspace MUST still trigger the bounded auto-reprobe
  //    once per workspaceId (and not loop if the hydrated workspaceId also fails).
  let resolveInitialGet = null
  const inflightCalls = []
  let failHydratedOnce = false
  const { mod: inflightMod } = loadClient(React, {
    fetch: async (url, init) => {
      if (url !== '/api/mission-pilot/workspace-config') {
        return { ok: false, status: 404, json: async () => ({ ok: false }) }
      }
      const body = JSON.parse(init.body)
      inflightCalls.push(body)
      if (!body.workspaceId) {
        return await new Promise(resolve => {
          resolveInitialGet = () => resolve({
            ok: false,
            status: 404,
            json: async () => ({
              ok: false,
              error: { code: 'mission-workspace-config/no-workspace', message: 'workspace root is unavailable for this session' },
            }),
          })
        })
      }
      if (failHydratedOnce) {
        return {
          ok: false,
          status: 404,
          json: async () => ({
            ok: false,
            error: { code: 'mission-workspace-config/no-workspace', message: 'still missing' },
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          sessionId: body.sessionId,
          workspaceRoot: '/repos/inflight-app',
          workspaceName: 'inflight-app',
          hasWorkspaceProfile: false,
          updatedAt: null,
          globalConfig: { maxWorkers: 2, planningDepth: 'auto' },
          workspaceOverrides: {},
          effectiveConfig: { maxWorkers: 2, planningDepth: 'auto' },
          environment: {
            platform: 'linux',
            arch: 'x64',
            checkedAt: '2026-12-11T10:45:00.000Z',
            overall: 'ok',
            gitState: 'ready',
            shellTool: 'bash',
            fsFallbackActive: false,
            checks: [],
          },
        }),
      }
    },
    AbortController,
  })
  const inflightWsList = createObservable({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'pending', error: null })
  const inflightCtx = createMockCtx({
    form: createMockForm({ maxWorkers: 2 }, 1),
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  inflightCtx.workspaces = { list: inflightWsList }

  const inflightPanel = mount(inflightMod.__internals.MissionModelsPanel, { ctx: inflightCtx, sessionId: 'sess-inflight' })
  assert.equal(inflightCalls.length, 1)
  assert.equal('workspaceId' in inflightCalls[0], false)

  // Hydrate workspaces.list WHILE the initial workspace-less GET is still pending (loading).
  inflightWsList.set({
    items: [{
      workspaceId: '770e8400-e29b-41d4-a716-446655440002',
      path: '/repos/inflight-app',
      title: 'inflight-app',
      sessionIds: ['sess-inflight'],
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  })
  inflightPanel.rerender()
  assert.equal(inflightCalls.length, 1, 'should not duplicate GET while initial request is still loading')

  // Now the initial GET settles to 404 no-workspace -> effect fires on state.status transition and auto-reprobes with workspaceId!
  resolveInitialGet?.()
  await flush()
  inflightPanel.rerender()
  await flush()
  inflightPanel.rerender()
  assert.equal(inflightCalls.length, 2)
  assert.equal(inflightCalls[1].workspaceId, '770e8400-e29b-41d4-a716-446655440002')
  assert.ok(textOf(inflightPanel.tree).includes('This Project (inflight-app)'))
  inflightPanel.unmount()

  // Also verify boundedness: if the hydrated workspaceId also fails, it re-probes strictly once (no loop).
  inflightCalls.length = 0
  failHydratedOnce = true
  const boundedWsList = createObservable({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'pending', error: null })
  inflightCtx.workspaces = { list: boundedWsList }
  const boundedPanel = mount(inflightMod.__internals.MissionModelsPanel, { ctx: inflightCtx, sessionId: 'sess-bounded' })
  boundedWsList.set({
    items: [{
      workspaceId: '880e8400-e29b-41d4-a716-446655440003',
      path: '/repos/bounded-app',
      title: 'bounded-app',
      sessionIds: ['sess-bounded'],
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  })
  boundedPanel.rerender()
  resolveInitialGet?.()
  await flush()
  boundedPanel.rerender()
  await flush()
  boundedPanel.rerender()
  await flush()
  boundedPanel.rerender()
  assert.equal(inflightCalls.length, 2, 'must re-probe at most once per workspaceId even when reprobe fails')
  boundedPanel.unmount()
})

test('0.4.6 buildWorkspaceOverrides always emits complete { provider, model, reasoningEffort? } routes and passes backend validateWorkspaceOverrides', async () => {
  const { validateWorkspaceOverrides } = await import('../workspace-config.js')
  const { React } = createReactHarness()
  const { mod } = loadClient(React)
  const { toDraft, buildWorkspaceOverrides } = mod.__internals

  const globalDraft = toDraft({
    lead: { provider: 'codex', model: 'gpt-6.2-astra', reasoningEffort: 'high' },
    worker: { provider: 'dsh-opencode-go', model: 'hy4-flash', reasoningEffort: 'high' },
    validator: { provider: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' },
  })

  // (a) Changing only `model` while keeping same `provider` must emit full { provider, model, reasoningEffort }.
  const sameProviderDiffModel = {
    ...globalDraft,
    lead: { provider: 'codex', model: 'gpt-6.2-mini', reasoningEffort: 'high' },
  }
  const ovModel = plain(buildWorkspaceOverrides(sameProviderDiffModel, globalDraft))
  assert.deepEqual(ovModel, {
    lead: { provider: 'codex', model: 'gpt-6.2-mini', reasoningEffort: 'high' },
  })
  assert.deepEqual(validateWorkspaceOverrides(ovModel), ovModel)

  // (b) Changing only `reasoningEffort` must emit full route.
  const sameModelDiffEffort = {
    ...globalDraft,
    worker: { provider: 'dsh-opencode-go', model: 'hy4-flash', reasoningEffort: 'low' },
  }
  const ovEffort = plain(buildWorkspaceOverrides(sameModelDiffEffort, globalDraft))
  assert.deepEqual(ovEffort, {
    worker: { provider: 'dsh-opencode-go', model: 'hy4-flash', reasoningEffort: 'low' },
  })
  assert.deepEqual(validateWorkspaceOverrides(ovEffort), ovEffort)

  // (c) Clearing ONLY `reasoningEffort` must keep `{ provider, model }` (not wipe role to `{}`).
  const clearEffortOnly = {
    ...globalDraft,
    validator: { provider: 'claude', model: 'claude-opus-5-5', reasoningEffort: '' },
  }
  const ovClearEffort = plain(buildWorkspaceOverrides(clearEffortOnly, globalDraft))
  assert.deepEqual(ovClearEffort, {
    validator: { provider: 'claude', model: 'claude-opus-5-5' },
  })
  assert.deepEqual(validateWorkspaceOverrides(ovClearEffort), ovClearEffort)

  // (d) Clearing whole role resets override to `{}` (inherit).
  const clearRole = {
    ...globalDraft,
    validator: { provider: '', model: '', reasoningEffort: '' },
  }
  const ovClearRole = plain(buildWorkspaceOverrides(clearRole, globalDraft))
  assert.deepEqual(ovClearRole, { validator: {} })
  assert.deepEqual(validateWorkspaceOverrides(ovClearRole), ovClearRole)
})

test('0.5.0 stallAutoAbortMs global-only setting, 100% EN/VI parity, package.json version & Rule R7 inject check', async () => {
  const { validateWorkspaceOverrides, ALLOWED_WORKSPACE_OVERRIDE_KEYS } = await import('../workspace-config.js')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '0.6.2')
  assert.equal(
    pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-ui-primitives'),
    false,
    'Rule R7: @deepseek-ai/dsh-client-ui-primitives must NEVER be added to dsh.client.inject',
  )

  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React, {
    fetch: async (url, init) => {
      const body = JSON.parse(init?.body || '{}')
      if (url === '/api/mission-pilot/route-policy') {
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { sessionId: body.sessionId } }) }
      }
      if (url === '/api/mission-pilot/workspace-config') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            sessionId: body.sessionId,
            workspaceRoot: '/repos/v05-proj',
            workspaceName: 'v05-proj',
            hasWorkspaceProfile: false,
            updatedAt: null,
            globalConfig: { maxWorkers: 2, stallAutoAbortMs: 180_000 },
            workspaceOverrides: {},
            effectiveConfig: { maxWorkers: 2, stallAutoAbortMs: 180_000 },
            environment: { platform: 'linux', arch: 'x64', overall: 'ok', gitState: 'ready', shellTool: 'bash', fsFallbackActive: false, checks: [] },
          }),
        }
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) }
    },
    AbortController,
  })
  const {
    DEFAULTS,
    PROJECT_OVERRIDE_KEYS,
    DICT_EN,
    DICT_VI,
    toDraft,
    operations,
    buildWorkspaceOverrides,
    MissionForm,
    MissionModelsPanel,
  } = mod.__internals

  // 1. 100% EN/VI key parity + DEFAULTS + 22-key global-only boundary.
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())
  for (const key of Object.keys(DICT_EN)) {
    assert.ok(String(DICT_EN[key]).trim().length > 0, `DICT_EN[${key}] must be non-empty`)
    assert.ok(String(DICT_VI[key]).trim().length > 0, `DICT_VI[${key}] must be non-empty`)
  }
  assert.equal(DEFAULTS.stallAutoAbortMs, 0)
  assert.equal(PROJECT_OVERRIDE_KEYS.length, 29)
  assert.deepEqual([...PROJECT_OVERRIDE_KEYS].sort(), [...ALLOWED_WORKSPACE_OVERRIDE_KEYS].sort())
  assert.equal(PROJECT_OVERRIDE_KEYS.includes('stallAutoAbortMs'), false)

  // 2. toDraft & operations validation bounds (0 or 60_000..7_200_000).
  const base = toDraft({})
  assert.equal(base.stallAutoAbortMs, '0')
  assert.equal(toDraft({ stallAutoAbortMs: 240_000 }).stallAutoAbortMs, '240000')
  assert.deepEqual(
    plain(operations({ ...base, stallAutoAbortMs: '240000' }, base)),
    [{ op: 'set', path: ['stallAutoAbortMs'], value: 240_000 }],
  )
  assert.deepEqual(
    plain(operations({ ...base, stallAutoAbortMs: '0' }, toDraft({ stallAutoAbortMs: 240_000 }))),
    [{ op: 'set', path: ['stallAutoAbortMs'], value: 0 }],
  )
  for (const bad of ['1000', '59999', '7200001', '-1', 'abc']) {
    assert.throws(() => operations({ ...base, stallAutoAbortMs: bad }, base), /60,000/)
  }

  // 3. buildWorkspaceOverrides NEVER emits stallAutoAbortMs (even if dirty or invalid in draft).
  const overrides = plain(buildWorkspaceOverrides(
    { ...base, stallAutoAbortMs: '300000', maxWorkers: '4' },
    base,
  ))
  assert.deepEqual(overrides, { maxWorkers: 4 })
  assert.equal(Object.hasOwn(overrides, 'stallAutoAbortMs'), false)
  assert.deepEqual(validateWorkspaceOverrides(overrides), overrides)

  // 4. MissionForm (Global Defaults) exposes stallAutoAbortMs in Advanced (EN + VI) and saves cleanly.
  const form = createMockForm({ maxWorkers: 2, stallAutoAbortMs: 0 }, 1)
  const ctx = createMockCtx({
    form,
    localeActive: 'en',
    catalogFn: async () => ({ ok: true, value: { groups: SAMPLE_GROUPS, failures: [] } }),
  })
  const view = mount(MissionForm, { ctx, form })
  await flush()
  view.rerender()
  findAll(view.tree, n => n.type === 'button' && n.props?.id === 'mp-advanced-toggle')[0].props.onClick()
  view.rerender()

  const stallInput = findAll(view.tree, n => n.type === 'input' && n.props?.id === 'mp-stall-auto-abort-ms')[0]
  assert.ok(stallInput, 'Global Defaults Advanced pane must render stallAutoAbortMs input')
  assert.equal(stallInput.props.value, '0')
  assert.ok(textOf(view.tree).includes(DICT_EN['advanced.stallAutoAbortMs.label']))

  stallInput.props.onChange({ target: { value: '180000' } })
  view.rerender()
  const saveBtn = findAll(view.tree, n => n.type === 'button' && textOf(n) === DICT_EN['actions.save'])[0]
  await saveBtn.props.onClick()
  await flush()
  view.rerender()
  assert.equal(form.mutateCalls.length, 1)
  assert.deepEqual(plain(form.mutateCalls[0].ops), [{ op: 'set', path: ['stallAutoAbortMs'], value: 180_000 }])

  ctx.locale.setActive('vi')
  view.rerender()
  assert.ok(textOf(view.tree).includes(DICT_VI['advanced.stallAutoAbortMs.label']))
  view.unmount()

  // 5. MissionModelsPanel (Project scope) NEVER renders stallAutoAbortMs in Advanced.
  const wsPanel = mount(MissionModelsPanel, { ctx, sessionId: 's-v05-proj', form })
  await flush()
  wsPanel.rerender()
  const projAdvToggle = findAll(wsPanel.tree, n => n.type === 'button' && n.props?.id === 'mp-ws-advanced-toggle')[0]
  assert.ok(projAdvToggle)
  projAdvToggle.props.onClick()
  wsPanel.rerender()
  assert.equal(
    findAll(wsPanel.tree, n => n.type === 'input' && String(n.props?.id || '').includes('stall-auto-abort')).length,
    0,
    'Project workspace override form must NEVER render global-only stallAutoAbortMs',
  )
  wsPanel.unmount()
})

test('0.5.0 blocked status styling, isProblemTask, and MissionDock stalledCount / blockedTasksCount / pendingAskInFlight badges + 2-click Rescue', async () => {
  const { React, mount } = createReactHarness()
  const livePolls = []
  const intervals = []
  const { mod } = loadClient(React, {
    fetch: async (url, init) => {
      if (url === '/api/mission-pilot/live-activity') {
        livePolls.push(JSON.parse(init?.body || '{}'))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            sessionId: 's-dock-v05',
            timestamp: Date.now(),
            stalledCount: 2,
            activeJobs: [
              { runId: 'run-1', childId: 'c1', name: 'mw-t1', role: 'worker', taskId: 't1', state: 'running', stallState: 'stalled', stallReason: 'idle_no_stream', idleMs: 200_000 },
              { runId: 'run-2', childId: 'c2', name: 'mw-t2', role: 'worker', taskId: 't2', state: 'running', stallState: 'stalled', stallReason: 'tool_hang', idleMs: 130_000 },
            ],
            recentGuardDenials: [],
          }),
        }
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) }
    },
    setInterval(fn, ms) {
      const entry = { fn, ms, cleared: false }
      intervals.push(entry)
      return entry
    },
    clearInterval(entry) {
      if (entry) entry.cleared = true
    },
    AbortController,
  })
  const {
    S,
    taskStatusStyle,
    taskStatusLabel,
    isProblemTask,
    filterMissionTasks,
    shouldPollLiveActivity,
    MissionDock,
    MissionBoardTab,
    createLocalTranslator,
  } = mod.__internals

  // 1. blocked pill styling, isProblemTask, and localized label.
  assert.deepEqual(plain(taskStatusStyle('blocked')), plain({ ...S.pill, ...S.pillWarn }))
  assert.equal(isProblemTask({ id: 't-blk', status: 'blocked' }), true)
  assert.equal(isProblemTask({ id: 't-ok', status: 'completed' }), false)
  assert.equal(taskStatusLabel('blocked', createLocalTranslator('en')), 'blocked')
  assert.equal(taskStatusLabel('blocked', createLocalTranslator('vi')), 'bị chặn')
  assert.deepEqual(
    filterMissionTasks([{ id: 't1', status: 'blocked' }, { id: 't2', status: 'completed' }], 'problems').map(t => t.id),
    ['t1'],
  )

  // 2. MissionDock during planning + pendingAskInFlight shows "Awaiting clarification" (EN & VI).
  const planningFace = createObservable({
    id: 'm-plan-ask',
    title: 'Clarify API design',
    phase: 'planning',
    paused: false,
    approved: false,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    deepPlanning: true,
    planningStats: { pendingAskInFlight: true, clarificationsAsked: 0 },
    tasks: [],
  })
  const ctxEn = createMockCtx({ localeActive: 'en' })
  const planDock = mount(MissionDock, { ctx: ctxEn, sessionId: 's-plan-ask', missionFace: planningFace })
  assert.equal(findAll(planDock.tree, n => n.props?.['data-mission-dock-clarification'] !== undefined).length, 1)
  assert.ok(textOf(planDock.tree).includes('Awaiting clarification'))
  ctxEn.locale.setActive('vi')
  planDock.rerender()
  assert.ok(textOf(planDock.tree).includes('Chờ làm rõ'))
  assert.equal(livePolls.filter(p => p.sessionId === 's-plan-ask').length, 1, 'MissionDock should poll live-activity in planning phase')
  planDock.unmount()

  // 3. MissionDock + MissionBoardTab share a single live-activity poll channel, surface stalledCount & blockedTasksCount,
  //    and keep existing 2-click confirm on Dock global Rescue intact.
  const execFace = createObservable({
    id: 'm-exec-v05',
    title: 'Execute with stall & blocked',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 3,
    runningWorkers: 2,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    blockedTasksCount: 1,
    activeJobs: [
      { runId: 'run-1', childId: 'c1', name: 'mw-t1', role: 'worker', taskId: 't1', state: 'running' },
      { runId: 'run-2', childId: 'c2', name: 'mw-t2', role: 'worker', taskId: 't2', state: 'running' },
    ],
    tasks: [
      { id: 't1', subject: 'Running task', status: 'in_progress' },
      { id: 't2', subject: 'Another running task', status: 'in_progress' },
      { id: 't3', subject: 'Escalated blocked task', status: 'blocked', blockInfo: { reasonCode: 'needs_scope', summary: 'Need extra file' } },
    ],
  })
  const cmds = []
  const ctx = createMockCtx({ localeActive: 'en' })
  const dock = mount(MissionDock, {
    ctx,
    sessionId: 's-dock-v05',
    missionFace: execFace,
    onRunCommand: async line => { cmds.push(line); return { ok: true } },
  })
  const board = mount(MissionBoardTab, {
    ctx,
    sessionId: 's-dock-v05',
    missionFace: execFace,
    onRunCommand: async line => { cmds.push(line); return { ok: true } },
  })
  await flush()
  dock.rerender()
  board.rerender()

  // Shared live-activity channel: exactly 1 live-activity poll & 1 2000ms interval across Dock + Board.
  assert.equal(livePolls.filter(p => p.sessionId === 's-dock-v05').length, 1, 'MissionDock and MissionBoardTab should share a single live-activity poll')
  assert.equal(intervals.filter(i => i.ms === 2000 && !i.cleared).length, 1)

  assert.equal(findAll(dock.tree, n => n.props?.['data-mission-dock-stalled'] === '2').length, 1)
  assert.ok(textOf(dock.tree).includes('2 stalled'))
  assert.equal(findAll(dock.tree, n => n.props?.['data-mission-dock-blocked-tasks'] === '1').length, 1)
  assert.ok(textOf(dock.tree).includes('1 blocked'))

  // 2-click confirm on Dock global Rescue stays intact.
  const dockRescueBtn = () => findAll(dock.tree, n => n.type === 'button' && (textOf(n) === 'Rescue' || textOf(n) === 'Confirm rescue'))[0]
  dockRescueBtn().props.onClick()
  dock.rerender()
  assert.equal(cmds.length, 0, 'First click on Dock Rescue must only arm confirmation while workers run')
  assert.equal(textOf(dockRescueBtn()), 'Confirm rescue')
  dockRescueBtn().props.onClick()
  await flush()
  assert.deepEqual(cmds, ['/mission rescue'])

  dock.unmount()
  board.unmount()
  assert.equal(intervals.filter(i => !i.cleared).length, 0, 'Unmounting Dock and Board clears all timers')
})

test('0.5.0 ActiveAgentsStrip stallState (warning & stalled), idle duration, Warm Retry, and single-click targeted onRescue(targetId)', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React, {
    fetch: async url => {
      if (url === '/api/mission-pilot/live-activity') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            sessionId: 's-strip-v05',
            timestamp: 500_000,
            stalledCount: 1,
            activeJobs: [
              {
                runId: 'run-healthy',
                childId: 'child-h',
                name: 'mw-healthy',
                role: 'worker',
                taskId: 't-healthy',
                state: 'running',
                startedAt: 480_000,
                idleMs: 15_000,
                stallState: 'healthy',
                stallReason: null,
              },
              {
                runId: 'run-warn',
                childId: 'child-w',
                name: 'mw-warn',
                role: 'worker',
                taskId: 't-warn',
                state: 'running',
                startedAt: 350_000,
                idleMs: 95_000,
                stallState: 'warning',
                stallReason: 'idle_no_stream',
                reusedWorktree: true,
              },
              {
                runId: null,
                childId: 'child-s',
                name: 'mw-stalled',
                role: 'worker',
                taskId: 't-stalled',
                state: 'running',
                startedAt: 200_000,
                idleMs: 185_000,
                stallState: 'stalled',
                stallReason: 'repeat_tool_errors',
                repeatErrorStreak: 5,
              },
            ],
            recentGuardDenials: [],
          }),
        }
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) }
    },
    setInterval: () => 1,
    clearInterval: () => {},
    AbortController,
  })
  const { MissionBoardTab, DICT_VI } = mod.__internals

  const face = createObservable({
    id: 'm-strip-v05',
    title: 'Watchdog strip test',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 3,
    runningWorkers: 3,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    activeJobs: [
      { runId: 'run-healthy', childId: 'child-h', name: 'mw-healthy', role: 'worker', taskId: 't-healthy', state: 'running', startedAt: 480_000 },
      { runId: 'run-warn', childId: 'child-w', name: 'mw-warn', role: 'worker', taskId: 't-warn', state: 'running', startedAt: 350_000 },
      { runId: null, childId: 'child-s', name: 'mw-stalled', role: 'worker', taskId: 't-stalled', state: 'running', startedAt: 200_000 },
    ],
    tasks: [
      { id: 't-healthy', subject: 'Healthy', status: 'in_progress' },
      { id: 't-warn', subject: 'Warning', status: 'in_progress' },
      { id: 't-stalled', subject: 'Stalled', status: 'in_progress' },
    ],
  })

  const cmds = []
  const ctx = createMockCtx({ localeActive: 'en' })
  const board = mount(MissionBoardTab, {
    ctx,
    sessionId: 's-strip-v05',
    missionFace: face,
    onRunCommand: async line => { cmds.push(line); return { ok: true } },
  })
  await flush()
  board.rerender()

  const text = textOf(board.tree)
  // Healthy card has idle age but no stall badge & no inline Rescue button.
  assert.ok(text.includes('Idle 15s'))
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-agent-rescue'] === 'run-healthy').length, 0)

  // Warning card renders warning badge, idle_no_stream reason, idle duration, Warm Retry, and inline targeted Rescue.
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-agent-stall'] === 'warning').length, 1)
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-agent-warm-retry'] !== undefined).length, 1)
  assert.ok(text.includes('Slow · warning'))
  assert.ok(text.includes('No stream/activity'))
  assert.ok(text.includes('Idle 1m 35s'))
  assert.ok(text.includes('Warm Retry'))

  // Stalled card renders stalled badge, repeat_tool_errors reason, repeat error streak, idle duration, and targeted Rescue falling back to taskId.
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-agent-stall'] === 'stalled').length, 1)
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-agent-repeat-errors'] === '5').length, 1)
  assert.ok(text.includes('Stalled'))
  assert.ok(text.includes('Repeated tool errors'))
  assert.ok(text.includes('5 repeat err'))
  assert.ok(text.includes('Idle 3m 5s'))

  // Single-click targeted Rescue emits `/mission rescue <targetId>` immediately (no 2-click confirm!).
  const warnRescueBtn = findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-agent-rescue'] === 'run-warn')[0]
  assert.ok(warnRescueBtn)
  warnRescueBtn.props.onClick()
  await flush()
  assert.deepEqual(cmds, ['/mission rescue run-warn'])

  const stalledRescueBtn = findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-agent-rescue'] === 't-stalled')[0]
  assert.ok(stalledRescueBtn)
  stalledRescueBtn.props.onClick()
  await flush()
  assert.deepEqual(cmds, ['/mission rescue run-warn', '/mission rescue t-stalled'])

  // Global Board Rescue button (no target) still requires 2-click confirm while workers run.
  const globalRescueBtn = findAll(board.tree, n => n.type === 'button' && textOf(n) === 'Rescue' && !n.props?.['data-mission-agent-rescue'])[0]
  assert.ok(globalRescueBtn)
  globalRescueBtn.props.onClick()
  board.rerender()
  assert.equal(cmds.length, 2, 'Global Rescue must still require 2-click confirm')
  const confirmBtn = findAll(board.tree, n => n.type === 'button' && textOf(n) === 'Confirm rescue')[0]
  assert.ok(confirmBtn)
  confirmBtn.props.onClick()
  await flush()
  assert.deepEqual(cmds, ['/mission rescue run-warn', '/mission rescue t-stalled', '/mission rescue'])

  // VI localization check.
  ctx.locale.setActive('vi')
  board.rerender()
  const viText = textOf(board.tree)
  assert.ok(viText.includes(DICT_VI['agents.stall.warning']))
  assert.ok(viText.includes(DICT_VI['agents.stall.stalled']))
  assert.ok(viText.includes(DICT_VI['agents.warmRetry']))
  board.unmount()

  // Recent-job & runHistory `'blocked'` and `'stalled'` styling, dot color, and EN/VI localization.
  const {
    S,
    agentStateStyle,
    agentStateDotColor,
    agentStateText,
    taskStatusStyle,
    taskStatusLabel,
    ActiveAgentsStrip,
    createLocalTranslator,
  } = mod.__internals
  const tEn = createLocalTranslator('en')
  const tVi = createLocalTranslator('vi')
  assert.deepEqual(plain(agentStateStyle('blocked')), plain({ ...S.pill, ...S.pillWarn }))
  assert.deepEqual(plain(agentStateStyle('stalled')), plain({ ...S.pill, ...S.pillError }))
  assert.equal(agentStateDotColor('blocked'), 'var(--dsw-alias-state-warn-primary)')
  assert.equal(agentStateDotColor('stalled'), 'var(--dsw-alias-state-error-primary)')
  assert.equal(agentStateText('blocked', tEn), 'blocked')
  assert.equal(agentStateText('blocked', tVi), 'bị chặn')
  assert.equal(agentStateText('stalled', tEn), 'Stalled')
  assert.equal(agentStateText('stalled', tVi), 'Bị treo')
  assert.deepEqual(plain(taskStatusStyle('stalled')), plain({ ...S.pill, ...S.pillError }))
  assert.equal(taskStatusLabel('stalled', tEn), 'Stalled')
  assert.equal(taskStatusLabel('stalled', tVi), 'Bị treo')

  const recentStrip = mount(ActiveAgentsStrip, {
    sessionId: 's-recent-v05',
    mission: {
      activeJobs: [],
      recentJobs: [
        { runId: 'r-blk', name: 'mw-blk', role: 'worker', taskId: 't1', state: 'blocked' },
        { runId: 'r-stl', name: 'mw-stl', role: 'worker', taskId: 't2', state: 'stalled', reusedWorktree: true },
      ],
      tasks: [],
    },
    liveActivity: null,
    open: true,
    onToggle: () => {},
    t: tVi,
  })
  findAll(recentStrip.tree, n => n.type === 'button' && n.props?.['data-mission-agents-recent-toggle'] !== undefined)[0].props.onClick()
  recentStrip.rerender()
  const recentViText = textOf(recentStrip.tree)
  assert.ok(recentViText.includes('bị chặn'))
  assert.ok(recentViText.includes('Bị treo'))
  assert.ok(recentViText.includes('Thử lại ấm'))
  recentStrip.unmount()
})

test('0.5.0 TaskDetailDrawer renders blockInfo, scopeExpansions, Warm Retry vs Clean Reset, and stalled task Rescue', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { TaskDetailDrawer, createLocalTranslator } = mod.__internals
  const tEn = createLocalTranslator('en')
  const tVi = createLocalTranslator('vi')

  const mission = {
    id: 'm-drawer-v05',
    phase: 'executing',
    runningWorkers: 1,
    tasks: [
      {
        id: 't-dep',
        subject: 'Base schema',
        status: 'in_progress',
      },
      {
        id: 't-blk',
        subject: 'Update API controller',
        status: 'blocked',
        mode: 'worktree',
        milestoneId: 'M1',
        writeScopes: ['src/api.js', 'src/types.js'],
        blockInfo: {
          reasonCode: 'needs_scope',
          summary: 'Need write access to shared router registration file.',
          requestedWriteScopes: ['src/router.js'],
          requestedToolGroups: ['core-dev'],
          requestedSkills: ['api-schema'],
          blockingDep: 't-dep',
          partialProgress: 'Controller handler updated and unit tested locally.',
          at: '2026-12-12T07:30:00Z',
        },
        scopeExpansions: [
          {
            addedScopes: ['src/types.js'],
            reason: 'Approved shared type export expansion',
            at: '2026-12-12T07:15:00Z',
          },
        ],
        runHistory: [
          { attempt: 1, workerName: 'mw-1', status: 'failed', reusedWorktree: false, startedAt: 1000, finishedAt: 5000 },
          { attempt: 2, workerName: 'mw-2', status: 'blocked', reusedWorktree: true, startedAt: 6000, finishedAt: 12000 },
          { attempt: 3, workerName: 'mw-3', status: 'completed', startedAt: 13000, finishedAt: 15000 },
        ],
      },
    ],
    validationContract: [],
  }

  const jumped = []
  const rescued = []
  const drawer = mount(TaskDetailDrawer, {
    sessionId: 's-drawer',
    mission,
    task: mission.tasks[1],
    liveJob: {
      runId: 'run-stall-9',
      taskId: 't-blk',
      state: 'running',
      stallState: 'stalled',
      stallReason: 'shell_tool_hang',
      idleMs: 365_000,
    },
    onClose: () => {},
    onSelectTask: id => jumped.push(id),
    onRescue: targetId => rescued.push(targetId),
    t: tEn,
  })

  const text = textOf(drawer.tree)
  assert.equal(findAll(drawer.tree, n => n.props?.['data-mission-drawer-block-info'] === 'needs_scope').length, 1)
  assert.ok(text.includes('Escalation & blocker details'))
  assert.ok(text.includes('Needs write scope'))
  assert.ok(text.includes('Need write access to shared router registration file.'))
  assert.ok(text.includes('src/router.js'))
  assert.ok(text.includes('core-dev'))
  assert.ok(text.includes('api-schema'))
  assert.ok(text.includes('Controller handler updated and unit tested locally.'))

  // Clicking blockingDep chip selects the blocking dependency task.
  const depBtn = findAll(drawer.tree, n => n.type === 'button' && n.props?.['data-mission-block-jump-dep'] === 't-dep')[0]
  assert.ok(depBtn)
  depBtn.props.onClick()
  assert.deepEqual(jumped, ['t-dep'])

  // Scope expansions rendered with + prefix and reason.
  assert.equal(findAll(drawer.tree, n => n.props?.['data-mission-drawer-scope-expansions'] === '1').length, 1)
  assert.ok(text.includes('Scope expansions (1)'))
  assert.ok(text.includes('+ src/types.js'))
  assert.ok(text.includes('Approved shared type export expansion'))

  // Run history Warm Retry vs Clean Reset (and omitted when reusedWorktree is undefined).
  assert.equal(findAll(drawer.tree, n => n.props?.['data-mission-run-retry-mode'] === 'warm').length, 1)
  assert.equal(findAll(drawer.tree, n => n.props?.['data-mission-run-retry-mode'] === 'clean').length, 1)
  assert.ok(text.includes('Warm Retry'))
  assert.ok(text.includes('Clean Reset'))

  // Active stall alert + targeted Rescue button inside drawer.
  assert.equal(findAll(drawer.tree, n => n.props?.['data-mission-drawer-stall'] === 'stalled').length, 1)
  assert.ok(text.includes('Long shell command'))
  assert.ok(text.includes('Idle 6m 5s'))
  const drawerRescueBtn = findAll(drawer.tree, n => n.type === 'button' && n.props?.['data-mission-drawer-rescue'] === 'run-stall-9')[0]
  assert.ok(drawerRescueBtn)
  drawerRescueBtn.props.onClick()
  assert.deepEqual(rescued, ['run-stall-9'])

  // VI rendering check.
  drawer.rerender({
    sessionId: 's-drawer',
    mission,
    task: mission.tasks[1],
    liveJob: null,
    onClose: () => {},
    onSelectTask: () => {},
    t: tVi,
  })
  const viText = textOf(drawer.tree)
  assert.ok(viText.includes('Chi tiết báo kẹt & điểm chặn'))
  assert.ok(viText.includes('Thử lại ấm'))
  assert.ok(viText.includes('Đặt lại sạch'))
  drawer.unmount()
})

test('0.5.0 FinalizedPlanView & Board Validation render Interview/Critic badges, synthesized tag, adversarialChecks, sameModelAsWorker & preserve R3/R8', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { FinalizedPlanView, MissionBoardTab, S, createLocalTranslator } = mod.__internals
  const tEn = createLocalTranslator('en')
  const tVi = createLocalTranslator('vi')
  const ctx = createMockCtx({ localeActive: 'en' })

  // 1. Planning-phase Board renders Interview/Critic planning summary + awaiting clarification banner.
  const planningFace = createObservable({
    id: 'm-plan-gov',
    title: 'Deep plan in progress',
    phase: 'planning',
    paused: false,
    approved: false,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    deepPlanning: true,
    planningStats: {
      pendingAskInFlight: true,
      clarificationsAsked: 2,
      criticRuns: 1,
      lastCritic: {
        verdict: 'APPROVE_WITH_NOTES',
        summary: 'Verified all target paths.',
        criticalFindings: [],
        warnings: ['Watch long test runtime'],
      },
    },
    tasks: [],
  })
  const planBoard = mount(MissionBoardTab, { ctx, sessionId: 's-plan-gov', missionFace: planningFace })
  assert.equal(findAll(planBoard.tree, n => n.props?.['data-mission-board-planning-summary'] !== undefined).length, 1)
  assert.equal(findAll(planBoard.tree, n => n.props?.['data-mission-board-clarification-banner'] !== undefined).length, 1)
  const planBoardText = textOf(planBoard.tree)
  assert.ok(planBoardText.includes('Interview: 2 asked'))
  assert.ok(planBoardText.includes('Advisor: APPROVE_WITH_NOTES'))
  assert.ok(planBoardText.includes('1 warning(s)'))
  assert.ok(planBoardText.includes('Planning is awaiting your clarification response.'))
  planBoard.unmount()

  // 2. FinalizedPlanView renders Interview & Plan Critic governance card + synthesized assertion tag (EN & VI).
  const richMission = {
    id: 'm-v05-full',
    title: 'Mission v0.5.0',
    objective: 'Ship hardened validation & planning',
    phase: 'validating',
    paused: false,
    approved: true,
    planVersion: 1,
    planHash: 'abcdef1234567890',
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 1,
    attemptsRun: 1,
    maxValidationRounds: 3,
    deepPlanning: true,
    clarifications: {
      status: 'clarified',
      decisions: ['Keep SQLite storage format'],
      assumptions: ['Single-user workspace'],
    },
    planningStats: {
      clarificationsAsked: 2,
      criticRuns: 2,
      criticLoopsUsed: 1,
      lastCritic: {
        verdict: 'REVISE',
        summary: 'Caller signature mismatch detected in one module.',
        criticalFindings: [{ area: 'interface', message: 'Missing param in caller' }],
        warnings: ['Consider larger timeout'],
      },
    },
    milestones: [{ id: 'M1', title: 'Core', status: 'active', total: 1, completed: 1 }],
    tasks: [{ id: 't1', subject: 'Implement change', status: 'completed', mode: 'worktree', milestoneId: 'M1', assertionIds: ['OBJ-AUTO-01'] }],
    validationContract: [
      {
        id: 'OBJ-AUTO-01',
        description: 'Verify deliverables satisfy the Mission objective.',
        milestoneId: 'M1',
        verifier: 'both',
        required: true,
        synthesized: true,
        status: 'pass',
      },
    ],
    lastValidation: {
      verdict: 'PASS',
      validatorName: 'val-1',
      milestoneId: 'M1',
      summary: 'Checks passed under strict falsification.',
      blockers: [],
      notes: [],
      assertionResults: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'npm test 100% pass' }],
      adversarialChecks: [
        'Audited net diff: zero skipped or weakened test assertions',
        'Verified empty payload returns HTTP 400 error code',
      ],
      sameModelAsWorker: true,
    },
    integration: {
      branch: 'mission/v05-integration',
      baseHead: 'aaaa1111bbbb2222',
      headSha: 'cccc3333dddd4444',
      conflictTaskIds: [],
    },
  }

  const planView = mount(FinalizedPlanView, { ctx, sessionId: 's-v05', mission: richMission, t: tEn })
  assert.equal(findAll(planView.tree, n => n.props?.['data-mission-plan-governance'] !== undefined).length, 1)
  assert.equal(findAll(planView.tree, n => n.props?.['data-mission-interview-asked'] === '2').length, 1)
  assert.equal(findAll(planView.tree, n => n.props?.['data-mission-clarification-status'] === 'clarified').length, 1)
  assert.equal(findAll(planView.tree, n => n.props?.['data-mission-critic-runs'] === '2').length, 1)
  assert.equal(findAll(planView.tree, n => n.props?.['data-mission-critic-verdict'] === 'REVISE').length, 1)
  assert.equal(findAll(planView.tree, n => n.props?.['data-mission-critic-findings'] === '1').length, 1)
  assert.equal(findAll(planView.tree, n => n.props?.['data-mission-critic-warnings'] === '1').length, 1)
  assert.equal(findAll(planView.tree, n => n.props?.['data-mission-assertion-synthesized'] === 'OBJ-AUTO-01').length, 1)
  const pvText = textOf(planView.tree)
  assert.ok(pvText.includes('Interview & Planning Advisory'))
  assert.ok(pvText.includes('Clarified'))
  assert.ok(pvText.includes('Keep SQLite storage format'))
  assert.ok(pvText.includes('Single-user workspace'))
  assert.ok(pvText.includes('Advisor: REVISE'))
  assert.ok(pvText.includes('synthesized'))

  planView.rerender({ ctx, sessionId: 's-v05', mission: richMission, t: tVi })
  const pvViText = textOf(planView.tree)
  assert.ok(pvViText.includes('Phỏng vấn & Tư vấn kế hoạch'))
  assert.ok(pvViText.includes('tự tổng hợp'))
  planView.unmount()

  // 3. MissionBoardTab Validation section renders adversarialChecks & sameModelAsWorker warning,
  //    Contract section renders synthesized tag, and R3 + R8 invariants hold.
  const board = mount(MissionBoardTab, { ctx, sessionId: 's-v05', missionFace: createObservable(richMission) })
  // R8 scrollport containment check.
  assert.equal(board.tree.props.style.flex, S.boardShell.flex)
  assert.equal(board.tree.props.style.minHeight, 0)
  assert.equal(board.tree.props.style.overflow, 'hidden')
  const scrollNode = findAll(board.tree, n => n.props?.['data-mission-board-scroll'] !== undefined)[0]
  assert.ok(scrollNode)
  assert.equal(scrollNode.props.style.overflowY, 'auto')

  // Validation section sameModelAsWorker warning & adversarialChecks list.
  const sameModelEl = findAll(board.tree, n => n.props?.['data-mission-validation-same-model'] === 'true')[0]
  assert.ok(sameModelEl, 'Validation section must render prominent sameModelAsWorker independence warning')
  assert.equal(sameModelEl.props.role, 'alert')
  assert.ok(textOf(sameModelEl).includes('Same model as Worker — independence warning'))

  const advEl = findAll(board.tree, n => n.props?.['data-mission-validation-adversarial-checks'] === '2')[0]
  assert.ok(advEl, 'Validation section must render adversarialChecks list')
  assert.ok(textOf(advEl).includes('Adversarial checks (2)'))
  assert.ok(textOf(advEl).includes('Audited net diff: zero skipped or weakened test assertions'))
  assert.ok(textOf(advEl).includes('Verified empty payload returns HTTP 400 error code'))

  // Open Contract section -> synthesized assertion tag appears.
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === 'contract')[0].props.onClick()
  board.rerender()
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-assertion-synthesized'] === 'OBJ-AUTO-01').length, 1)

  // R3 Integration Panel Scope Lock: only 1 toggle button inside integration section, no diff/git-copy controls.
  findAll(board.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === 'integration')[0].props.onClick()
  board.rerender()
  const intSection = findAll(board.tree, n => n.props?.['data-mission-board-section'] === 'integration')[0]
  assert.equal(findAll(intSection, n => n.type === 'button').length, 1)
  board.unmount()

  // Legacy mission without v0.5.0 fields stays clean (zero governance card, zero sameModel warning, zero adversarial list).
  const legacyMission = {
    ...richMission,
    deepPlanning: false,
    clarifications: null,
    planningStats: null,
    lastValidation: { verdict: 'PASS', summary: 'Clean pass', blockers: [], notes: [], assertionResults: [] },
  }
  const legBoard = mount(MissionBoardTab, { ctx, sessionId: 's-leg', missionFace: createObservable(legacyMission) })
  assert.equal(findAll(legBoard.tree, n => n.props?.['data-mission-validation-same-model'] !== undefined).length, 0)
  assert.equal(findAll(legBoard.tree, n => n.props?.['data-mission-validation-adversarial-checks'] !== undefined).length, 0)
  legBoard.unmount()
})

test('0.5.1 client: advisor/planCritic effectiveRoute chain, Models tab controls, maxAdvisorRounds/planningMcpGroups validation, always-on planning summary & liveActivity.pendingAskInFlight', async () => {
  const { ALLOWED_WORKSPACE_OVERRIDE_KEYS } = await import('../workspace-config.js')
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    DEFAULTS,
    PROJECT_OVERRIDE_KEYS,
    DICT_EN,
    DICT_VI,
    S,
    FOCUS_CSS,
    toDraft,
    effectiveRoute,
    operations,
    buildWorkspaceOverrides,
    parsePlanningMcpGroupsDraft,
    MissionForm,
    MissionBoardTab,
  } = mod.__internals

  assert.equal(DEFAULTS.maxAdvisorRounds, 2) // ADR-0014 canonical default blocking rounds
  assert.equal(DEFAULTS.advisorMode, 'blocking')
  assert.equal(DEFAULTS.advisorLenses, 'auto')
  assert.equal(DEFAULTS.workerSoftWrapUpLeadMs, 240_000)
  assert.deepEqual(plain(DEFAULTS.gateCommands), [])
  assert.equal(DEFAULTS.activationWaitTimeoutMs, 120_000)
  assert.deepEqual(plain(DEFAULTS.planningMcpGroups), [])
  assert.deepEqual([...PROJECT_OVERRIDE_KEYS].sort(), [...ALLOWED_WORKSPACE_OVERRIDE_KEYS].sort())
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())

  // CSS tokens validity check
  const styleBlob = `${JSON.stringify(S)}\n${FOCUS_CSS}`
  for (const m of styleBlob.matchAll(/var\((--[a-z0-9-]+)/gi)) {
    assert.ok(m[1].startsWith('--dsw-') || m[1].startsWith('--dsh-'), `invalid CSS token ${m[1]}`)
  }

  // effectiveRoute must skip empty draft route objects and follow advisor/planCritic -> scrutinyValidator -> validator -> lead
  const baseLead = { provider: 'p', model: 'lead-1', reasoningEffort: '' }
  const dLeadOnly = toDraft({ lead: baseLead })
  assert.deepEqual(plain(effectiveRoute(dLeadOnly, 'advisor')), { ...baseLead })
  assert.deepEqual(plain(effectiveRoute(dLeadOnly, 'planCritic')), { ...baseLead })
  assert.deepEqual(plain(effectiveRoute(dLeadOnly, 'worker')), { ...baseLead })
  assert.deepEqual(plain(effectiveRoute(dLeadOnly, 'validator')), { ...baseLead })

  const dWithVal = toDraft({ lead: baseLead, validator: { provider: 'p', model: 'val-1' } })
  assert.equal(effectiveRoute(dWithVal, 'advisor').model, 'val-1')
  assert.equal(effectiveRoute(dWithVal, 'planCritic').model, 'val-1')

  const dWithScrutiny = toDraft({
    lead: baseLead,
    validator: { provider: 'p', model: 'val-1' },
    scrutinyValidator: { provider: 'p', model: 'scrutiny-1' },
  })
  assert.equal(effectiveRoute(dWithScrutiny, 'advisor').model, 'scrutiny-1')

  const dExplicit = toDraft({
    lead: baseLead,
    validator: { provider: 'p', model: 'val-1' },
    scrutinyValidator: { provider: 'p', model: 'scrutiny-1' },
    planCritic: { provider: 'q', model: 'critic-1' },
  })
  assert.equal(effectiveRoute(dExplicit, 'advisor').model, 'critic-1')
  assert.equal(effectiveRoute(dExplicit, 'planCritic').model, 'critic-1')

  // operations & buildWorkspaceOverrides handle advisor, maxAdvisorRounds, planningMcpGroups
  const edited = {
    ...dLeadOnly,
    advisor: { provider: 'q', model: 'advisor-dedicated', reasoningEffort: '' },
    maxAdvisorRounds: '4',
    planningMcpGroups: 'MCP:Docs, mcp:docs, my_search',
  }
  assert.deepEqual(plain(parsePlanningMcpGroupsDraft(edited.planningMcpGroups)), ['mcp:docs', 'my_search'])
  const ops = operations(edited, dLeadOnly)
  assert.ok(ops.some(op => op.op === 'set' && op.path[0] === 'maxAdvisorRounds' && op.value === 4))
  assert.ok(ops.some(op => op.op === 'set' && op.path[0] === 'planningMcpGroups' && op.value.length === 2))
  const wsOv = plain(buildWorkspaceOverrides(edited, dLeadOnly))
  assert.deepEqual(wsOv, {
    maxAdvisorRounds: 4,
    planningMcpGroups: ['mcp:docs', 'my_search'],
    advisor: { provider: 'q', model: 'advisor-dedicated' },
  })
  assert.throws(() => operations({ ...dLeadOnly, maxAdvisorRounds: '6' }, dLeadOnly), /maxAdvisorRounds/)
  assert.throws(() => operations({ ...dLeadOnly, planningMcpGroups: 'mcp:frida' }, dLeadOnly), /planningMcpGroups/)

  // MissionForm renders advisor role section + advanced fields when expanded
  const formCtx = createMockCtx({ localeActive: 'en' })
  const form = mount(MissionForm, {
    ctx: formCtx,
    form: {
      state: { status: 'ready', writable: true, revision: 1, value: { maxAdvisorRounds: 3, planningMcpGroups: ['mcp:docs'] } },
      subscribe: () => () => {},
    },
  })
  const advBtn = findAll(form.tree, n => n.type === 'button' && n.props?.id?.includes('advanced'))[0]
    ?? findAll(form.tree, n => n.type === 'button' && textOf(n).includes('Advanced'))[0]
  assert.ok(advBtn, 'Advanced toggle button should exist')
  advBtn.props.onClick()
  form.rerender()
  const formText = textOf(form.tree)
  assert.ok(formText.includes('Planning Advisor (optional override)'))
  assert.ok(formText.includes('Max Advisor rounds'))
  assert.ok(formText.includes('Additional planning MCP groups'))
  form.unmount()

  // MissionBoardTab always renders planning summary during planning phase (even in auto mode with zero stats),
  // and reacts to liveActivity.pendingAskInFlight alongside clarificationsAsked.
  const boardCtx = createMockCtx({ localeActive: 'en' })
  const autoPlanning = createObservable({
    id: 'm-auto-plan',
    title: 'Auto planning',
    phase: 'planning',
    paused: false,
    approved: false,
    deepPlanning: false,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    tasks: [],
  })
  const b1 = mount(MissionBoardTab, { ctx: boardCtx, sessionId: 's-auto', missionFace: autoPlanning })
  assert.equal(findAll(b1.tree, n => n.props?.['data-mission-board-planning-summary'] !== undefined).length, 1)
  const b1Text = textOf(b1.tree)
  assert.ok(b1Text.includes('Planning: Auto'))
  assert.ok(b1Text.includes('Interview: Ready'))
  assert.ok(b1Text.includes('Advisor: Standby'))
  assert.equal(findAll(b1.tree, n => n.props?.['data-mission-board-clarification-banner'] !== undefined).length, 0)
  b1.unmount()
})

test('0.5.1 Group A & B client UI: all 19 global-only Advanced fields validate bounds, keep 100% EN/VI parity, stay excluded from Project overrides, and render in MissionForm vs hidden in MissionModelsPanel', async () => {
  const { ALLOWED_WORKSPACE_OVERRIDE_KEYS } = await import('../workspace-config.js')
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    DEFAULTS,
    PROJECT_OVERRIDE_KEYS,
    GLOBAL_ADVANCED_INT_FIELDS,
    DICT_EN,
    DICT_VI,
    toDraft,
    operations,
    buildWorkspaceOverrides,
    MissionForm,
    MissionModelsPanel,
  } = mod.__internals

  assert.equal(GLOBAL_ADVANCED_INT_FIELDS.length, 20)
  assert.equal(PROJECT_OVERRIDE_KEYS.length, 29)
  assert.deepEqual([...PROJECT_OVERRIDE_KEYS].sort(), [...ALLOWED_WORKSPACE_OVERRIDE_KEYS].sort())
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())

  const base = toDraft({})
  const edited = { ...base }
  for (const spec of GLOBAL_ADVANCED_INT_FIELDS) {
    assert.ok(DICT_EN[`advanced.${spec.key}.label`], `missing EN label for ${spec.key}`)
    assert.ok(DICT_EN[`advanced.${spec.key}.hint`], `missing EN hint for ${spec.key}`)
    assert.ok(DICT_EN[`error.${spec.key}`], `missing EN error for ${spec.key}`)
    assert.equal(PROJECT_OVERRIDE_KEYS.includes(spec.key), false, `${spec.key} must not be in PROJECT_OVERRIDE_KEYS`)

    const nextVal = spec.max === DEFAULTS[spec.key] ? spec.min : Math.min(spec.max, DEFAULTS[spec.key] + spec.step)
    edited[spec.key] = String(nextVal)
    assert.throws(() => operations({ ...base, [spec.key]: String(spec.min - 1) }, base), new RegExp(spec.key))
    assert.throws(() => operations({ ...base, [spec.key]: String(spec.max + 1) }, base), new RegExp(spec.key))
  }

  const ops = operations(edited, base)
  assert.equal(ops.length, 20)
  // buildWorkspaceOverrides must NEVER leak any of the 19 global-only keys
  const wsOv = plain(buildWorkspaceOverrides(edited, base))
  assert.deepEqual(wsOv, {})

  // Global MissionForm Advanced shows all 19 new field labels + 3 sub-headings
  const form = mount(MissionForm, {
    ctx: createMockCtx({ localeActive: 'en' }),
    form: {
      state: { status: 'ready', writable: true, revision: 1, value: {} },
      subscribe: () => () => {},
    },
  })
  const advBtn = findAll(form.tree, n => n.type === 'button' && textOf(n).includes('Advanced'))[0]
  assert.ok(advBtn)
  advBtn.props.onClick()
  form.rerender()
  const formText = textOf(form.tree)
  assert.ok(formText.includes('Timeouts, retries & lifecycle (Global-only)'))
  assert.ok(formText.includes('Stall Watchdog thresholds (Global-only)'))
  assert.ok(formText.includes('Mission scale, quality & prompt caps (Global-only)'))
  assert.ok(formText.includes('Planning Advisor timeout (ms)'))
  assert.ok(formText.includes('Planning research timeout (ms)'))
  assert.ok(formText.includes('Max proposed Mission tasks'))
  form.unmount()

  // Project-scope MissionModelsPanel keeps Global-only fields hidden
  const projCtx = createMockCtx({
    localeActive: 'en',
    workspaceConfig: { workspaceRoot: '/repo', workspaceName: 'repo', overrides: {} },
  })
  const panel = mount(MissionModelsPanel, { ctx: projCtx, sessionId: 's-proj-ab' })
  await new Promise(r => setTimeout(r, 15))
  panel.rerender()
  const projAdvBtn = findAll(panel.tree, n => n.type === 'button' && textOf(n).includes('Advanced'))[0]
  if (projAdvBtn) {
    projAdvBtn.props.onClick()
    panel.rerender()
  }
  const projText = textOf(panel.tree)
  assert.equal(projText.includes('Planning Advisor timeout (ms)'), false)
  assert.equal(projText.includes('Max proposed Mission tasks'), false)
  panel.unmount()
})

test('0.5.1 client fixes: shouldPollLiveActivity in planning/validating & clearing invalid baseDraft.planningMcpGroups', async () => {
  const { React } = createReactHarness()
  const { mod } = loadClient(React)
  const { shouldPollLiveActivity, operations, toDraft, DEFAULTS, createLocalTranslator } = mod.__internals

  assert.equal(shouldPollLiveActivity(null), false)
  assert.equal(shouldPollLiveActivity({ phase: 'planning', paused: false }), true)
  assert.equal(shouldPollLiveActivity({ phase: 'validating', paused: false }), true)
  assert.equal(shouldPollLiveActivity({ phase: 'planning', paused: true }), false)
  assert.equal(shouldPollLiveActivity({ phase: 'completed', paused: false }), false)
  assert.equal(shouldPollLiveActivity({ phase: 'executing', paused: false, runningWorkers: 1 }), true)

  const t = createLocalTranslator('en')
  const invalidBase = toDraft({ ...DEFAULTS, planningMcpGroups: ['mcp:frida'] })
  const clearedDraft = { ...invalidBase, planningMcpGroups: '' }
  const ops = operations(clearedDraft, invalidBase, t)
  assert.deepEqual(plain(ops), [{ op: 'set', path: ['planningMcpGroups'], value: [] }])
})

test('0.6.0 MissionBoardTab: renders PlanningDiagnosticsPanel in pre-approval planning & ignores failed Cancel Critic', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionBoardTab } = mod.__internals

  const boardCtx = createMockCtx({ localeActive: 'en' })
  boardCtx.remote.commands.execute = async (sessionId, line) => {
    boardCtx.executedCommands.push({ sessionId, line })
    return { ok: false, error: { message: 'cancel failed' } }
  }

  const stalledFace = createObservable({
    id: 'm-diag-1',
    title: 'Diagnostics planning',
    objective: 'Diagnostics planning',
    phase: 'planning',
    paused: false,
    approved: false,
    planVersion: 0,
    deepPlanning: true,
    planningState: 'stalled',
    planningBlockedReason: 'lead_turn_ended_without_propose',
    inFlightCritic: true,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    tasks: [],
  })

  const mounted = mount(MissionBoardTab, { ctx: boardCtx, sessionId: 's-diag-1', missionFace: stalledFace })
  assert.equal(findAll(mounted.tree, n => n.props?.['data-mission-planning-diagnostics'] !== undefined).length, 1,
    'PlanningDiagnosticsPanel renders on Board during pre-approval planning')
  assert.equal(findAll(mounted.tree, n => n.props?.['data-mission-planning-resume'] !== undefined).length, 1,
    'Resume copy button renders for stalled planning state')
  const cancelBtns = findAll(mounted.tree, n => n.props?.['data-mission-critic-cancel'] !== undefined)
  assert.equal(cancelBtns.length, 1, 'Cancel Advisor button renders while inFlightCritic is true')
  assert.equal(textOf(cancelBtns[0]), 'Cancel Advisor')

  cancelBtns[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 15))
  mounted.rerender()

  assert.equal(boardCtx.executedCommands.some(c => c.line === '/mission critic cancel'), true)
  const cancelBtnsAfter = findAll(mounted.tree, n => n.props?.['data-mission-critic-cancel'] !== undefined)
  assert.equal(cancelBtnsAfter.length, 1)
  assert.equal(textOf(cancelBtnsAfter[0]), 'Cancel Advisor',
    'failed cancel must NOT flip label to "Advisor cancelled"')

  // Settled advisoryCritic renders cleanly even when inFlightCritic settles to false
  stalledFace.set({
    ...stalledFace.getSnapshot(),
    planningState: 'resumable',
    planningBlockedReason: 'review_card_timeout',
    inFlightCritic: false,
    pendingReview: {
      candidatePlanHash: 'hash-1',
      status: 'open',
      advisoryCritic: {
        verdict: 'APPROVE_WITH_NOTES',
        summary: 'Checked paths',
        warningsCount: 1,
      },
    },
  })
  mounted.rerender()
  const advisoryChip = findAll(mounted.tree, n => n.props?.['data-mission-advisory-critic'] === 'APPROVE_WITH_NOTES')
  assert.equal(advisoryChip.length, 1, 'settled advisoryCritic renders on Board in pre-approval planning')
  mounted.unmount()
})

test('0.6.1 Advanced settings: workerSoftWrapUpLeadMs, gateCommands, advisorLenses, legacy planCritic* fallback & reset unset, Project vs Global form, EN/VI parity', async () => {
  const { ALLOWED_WORKSPACE_OVERRIDE_KEYS, validateWorkspaceOverrides } = await import('../workspace-config.js')
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    DEFAULTS,
    PROJECT_OVERRIDE_KEYS,
    ADVISOR_LENS_OPTIONS,
    ADVISOR_MODES,
    DICT_EN,
    DICT_VI,
    toDraft,
    operations,
    buildWorkspaceOverrides,
    parseAdvisorLensesDraft,
    parseGateCommandsDraft,
    MissionForm,
    MissionModelsPanel,
  } = mod.__internals

  assert.equal(DEFAULTS.workerSoftWrapUpLeadMs, 240_000)
  assert.equal(DEFAULTS.advisorMode, 'blocking')
  assert.equal(DEFAULTS.maxAdvisorRounds, 2)
  assert.equal(DEFAULTS.advisorLenses, 'auto')
  assert.equal(DEFAULTS.advisorTimeoutMs, 240_000)
  assert.deepEqual(plain(DEFAULTS.gateCommands), [])
  assert.deepEqual(plain(ADVISOR_MODES), ['blocking', 'advisory', 'on_demand', 'off'])
  assert.deepEqual(plain(ADVISOR_LENS_OPTIONS), ['technical', 'delivery', 'security', 'domain'])
  assert.deepEqual([...PROJECT_OVERRIDE_KEYS].sort(), [...ALLOWED_WORKSPACE_OVERRIDE_KEYS].sort())

  // 100% EN/VI parity & non-empty strings
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())
  for (const key of Object.keys(DICT_EN)) {
    assert.ok(String(DICT_EN[key]).trim().length > 0, `empty EN translation ${key}`)
    assert.ok(String(DICT_VI[key]).trim().length > 0, `empty VI translation ${key}`)
  }

  // Legacy planCritic* hydration & Schemastery non-default precedence fallback
  const hydratedLegacy = toDraft({
    advisor: {},
    planCritic: { provider: 'legacy-p', model: 'legacy-critic', reasoningEffort: 'low' },
    advisorMode: 'blocking', // schema default
    planCriticMode: 'off', // stored legacy non-default overrides hydrated default
    maxAdvisorRounds: 2,
    maxPlanCriticRounds: 4,
    advisorTimeoutMs: 240_000,
    planCriticTimeoutMs: 120_000,
  })
  assert.deepEqual(plain(hydratedLegacy.advisor), { provider: 'legacy-p', model: 'legacy-critic', reasoningEffort: 'low' })
  assert.equal(hydratedLegacy.advisorMode, 'off')
  assert.equal(hydratedLegacy.maxAdvisorRounds, '4')
  assert.equal(hydratedLegacy.advisorTimeoutMs, '120000')

  // Canonical non-default beats legacy
  const canonicalPreferred = toDraft({
    advisor: { provider: 'canon-p', model: 'canon-adv' },
    planCritic: { provider: 'legacy-p', model: 'legacy-critic' },
    advisorMode: 'advisory',
    planCriticMode: 'off',
    maxAdvisorRounds: 1,
    maxPlanCriticRounds: 4,
    advisorTimeoutMs: 360_000,
    planCriticTimeoutMs: 120_000,
  })
  assert.equal(canonicalPreferred.advisor.model, 'canon-adv')
  assert.equal(canonicalPreferred.advisorMode, 'advisory')
  assert.equal(canonicalPreferred.maxAdvisorRounds, '1')
  assert.equal(canonicalPreferred.advisorTimeoutMs, '360000')

  // Resetting back to defaults/empty from legacy-populated draft also unsets legacy keys
  const resetOps = plain(operations({
    ...hydratedLegacy,
    advisor: { provider: '', model: '', reasoningEffort: '' },
    advisorMode: 'blocking',
    maxAdvisorRounds: '2',
    advisorTimeoutMs: '240000',
  }, hydratedLegacy))
  assert.ok(resetOps.some(op => op.op === 'unset' && op.path[0] === 'advisor'))
  assert.ok(resetOps.some(op => op.op === 'unset' && op.path[0] === 'planCritic'))
  assert.ok(resetOps.some(op => op.op === 'set' && op.path[0] === 'advisorMode' && op.value === 'blocking'))
  assert.ok(resetOps.some(op => op.op === 'unset' && op.path[0] === 'planCriticMode'))
  assert.ok(resetOps.some(op => op.op === 'unset' && op.path[0] === 'maxPlanCriticRounds'))
  assert.ok(resetOps.some(op => op.op === 'unset' && op.path[0] === 'planCriticTimeoutMs'))

  // workerSoftWrapUpLeadMs bounds + project overrides
  const base = toDraft({})
  assert.deepEqual(plain(operations({ ...base, workerSoftWrapUpLeadMs: '0' }, base)), [
    { op: 'set', path: ['workerSoftWrapUpLeadMs'], value: 0 },
  ])
  assert.deepEqual(plain(operations({ ...base, workerSoftWrapUpLeadMs: '30000' }, base)), [
    { op: 'set', path: ['workerSoftWrapUpLeadMs'], value: 30_000 },
  ])
  assert.deepEqual(plain(operations({ ...base, workerSoftWrapUpLeadMs: '600000' }, base)), [
    { op: 'set', path: ['workerSoftWrapUpLeadMs'], value: 600_000 },
  ])
  for (const bad of ['1', '29999', '600001', '-1', 'abc']) {
    assert.throws(() => operations({ ...base, workerSoftWrapUpLeadMs: bad }, base), /workerSoftWrapUpLeadMs/)
  }

  // gateCommands multiline & unquoted comma parsing + validation + workspace override
  assert.deepEqual(
    plain(parseGateCommandsDraft('npm run typecheck, "node -e \'console.log(1,2)\'"\nnpm test\nnpm run typecheck')),
    ['npm run typecheck', '"node -e \'console.log(1,2)\'"', 'npm test'],
  )
  assert.throws(() => parseGateCommandsDraft(Array.from({ length: 17 }, (_, i) => `cmd-${i}`)), /gateCommands/)
  assert.throws(() => parseGateCommandsDraft('x'.repeat(513)), /gateCommands/)
  assert.throws(() => parseGateCommandsDraft(['bad\ncmd']), /gateCommands/)

  // advisorLenses normalization + canonical 4-lens validation + legacy alias normalization
  assert.equal(parseAdvisorLensesDraft('auto'), 'auto')
  assert.deepEqual(plain(parseAdvisorLensesDraft('Security, architecture, technical, security')), ['security', 'technical'])
  assert.deepEqual(plain(parseAdvisorLensesDraft(['technical', 'delivery', 'domain'])), ['technical', 'delivery', 'domain'])
  assert.throws(() => parseAdvisorLensesDraft([]), /advisorLenses/)
  assert.throws(() => parseAdvisorLensesDraft(['unknown']), /advisorLenses/)

  const wsEdited = {
    ...base,
    workerSoftWrapUpLeadMs: '180000',
    advisorMode: 'advisory',
    maxAdvisorRounds: '3',
    advisorLenses: ['security', 'testability'],
    gateCommands: 'npm run lint\nnpm test',
  }
  const wsOv = plain(buildWorkspaceOverrides(wsEdited, base))
  assert.deepEqual(wsOv, {
    workerSoftWrapUpLeadMs: 180_000,
    advisorMode: 'advisory',
    maxAdvisorRounds: 3,
    advisorLenses: ['security', 'delivery'],
    gateCommands: ['npm run lint', 'npm test'],
  })
  validateWorkspaceOverrides(wsOv)

  // Global MissionForm Advanced renders workerSoftWrapUpLeadMs, advisorMode, maxAdvisorRounds, advisorLenses + checkboxes, gateCommands
  const form = mount(MissionForm, {
    ctx: createMockCtx({ localeActive: 'en' }),
    form: {
      state: {
        status: 'ready',
        writable: true,
        revision: 1,
        value: {
          workerSoftWrapUpLeadMs: 180_000,
          advisorLenses: ['technical', 'security'],
          gateCommands: ['npm run check'],
        },
      },
      subscribe: () => () => {},
    },
  })
  findAll(form.tree, n => n.type === 'button' && n.props?.id?.includes('advanced'))[0].props.onClick()
  form.rerender()
  assert.ok(findAll(form.tree, n => n.props?.id === 'mp-worker-soft-wrap-up-lead-ms').length === 1)
  assert.ok(findAll(form.tree, n => n.props?.id === 'mp-advisor-mode').length === 1)
  assert.ok(findAll(form.tree, n => n.props?.id === 'mp-max-advisor-rounds').length === 1)
  assert.ok(findAll(form.tree, n => n.props?.id === 'mp-advisor-lenses').length === 1)
  assert.ok(findAll(form.tree, n => n.props?.id === 'mp-advisor-lens-security')[0].props.checked === true)
  assert.ok(findAll(form.tree, n => n.props?.id === 'mp-advisor-lens-technical')[0].props.checked === true)
  assert.ok(findAll(form.tree, n => n.props?.id === 'mp-advisor-lens-delivery')[0].props.checked === false)
  assert.equal(findAll(form.tree, n => n.props?.id === 'mp-gate-commands')[0].props.value, 'npm run check')
  form.unmount()

  // Project-scope MissionModelsPanel renders workerSoftWrapUpLeadMs + gateCommands + advisorLenses under Advanced too!
  const projLoad = loadClient(React, {
    fetch: async (url, init) => {
      const body = JSON.parse(init?.body || '{}')
      if (url === '/api/mission-pilot/workspace-config') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            sessionId: body.sessionId,
            workspaceRoot: '/repo-061',
            workspaceName: 'repo-061',
            hasWorkspaceProfile: false,
            updatedAt: null,
            globalConfig: { maxWorkers: 2, workerSoftWrapUpLeadMs: 240_000 },
            workspaceOverrides: {},
            effectiveConfig: { maxWorkers: 2, workerSoftWrapUpLeadMs: 240_000 },
            environment: { platform: 'linux', arch: 'x64', overall: 'ok', gitState: 'ready', shellTool: 'bash', fsFallbackActive: false, checks: [] },
          }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: { sessionId: body.sessionId } }) }
    },
    AbortController,
  })
  const projCtx = createMockCtx({
    localeActive: 'en',
    workspaceConfig: { workspaceRoot: '/repo-061', workspaceName: 'repo-061', overrides: {} },
  })
  const panel = mount(projLoad.mod.__internals.MissionModelsPanel, { ctx: projCtx, sessionId: 's-proj-061' })
  await new Promise(resolve => setTimeout(resolve, 20))
  panel.rerender()
  const projAdvBtn = findAll(panel.tree, n => n.type === 'button' && textOf(n).includes('Advanced'))[0]
  assert.ok(projAdvBtn, 'Project scope Advanced toggle should render')
  projAdvBtn.props.onClick()
  panel.rerender()
  const panelText = textOf(panel.tree)
  assert.ok(panelText.includes('Worker soft wrap-up lead (ms)'))
  assert.ok(panelText.includes('Host Pre-Validation Gate commands'))
  assert.ok(panelText.includes('Advisor lenses'))
  panel.unmount()
})

test('0.6.1 Unified Advisory UI: advising state, 5 blocks, 4 lenses, Check #7 qualityWarnings, /mission advise trigger & compat fallback', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    MissionDock,
    MissionBoardTab,
    FinalizedPlanView,
    PlanningDiagnosticsPanel,
    ActiveAgentsStrip,
    resolveAdvisoryView,
    parseMissionArtifactAddress,
    createLocalTranslator,
  } = mod.__internals

  const tEn = createLocalTranslator('en')
  const tVi = createLocalTranslator('vi')
  assert.ok(parseMissionArtifactAddress('dsh-resource://mission-pilot/s-adv/report/critic-r1-adv.md'))

  // 1. Dock + Pre-approval advising + /mission advise cancel
  const ctx = createMockCtx({ localeActive: 'en' })
  const opened = []
  ctx.openResource = async req => { opened.push(req); return true }
  ctx.remote.commands.execute = async (sessionId, line) => {
    ctx.executedCommands.push({ sessionId, line })
    return { ok: true }
  }

  const advisingFace = createObservable({
    id: 'm-adv-1',
    title: 'Unified Advisory mission',
    objective: 'Ship Unified Advisory UI',
    phase: 'planning',
    paused: false,
    approved: false,
    planVersion: 0,
    deepPlanning: true,
    planningState: 'advising',
    inFlightAdvisor: true,
    inFlightCritic: true,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    runningCritics: 1,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    tasks: [],
  })

  const dock = mount(MissionDock, { ctx, sessionId: 's-adv', missionFace: advisingFace })
  assert.equal(findAll(dock.tree, n => n.props?.['data-mission-dock-advisor-running'] !== undefined).length, 1)
  assert.ok(textOf(dock.tree).includes('Planning Advisor running in background'))
  dock.unmount()

  const diagAdvising = mount(PlanningDiagnosticsPanel, { ctx, sessionId: 's-adv', mission: advisingFace.getSnapshot(), t: tEn })
  const cancelBtn = findAll(diagAdvising.tree, n => n.props?.['data-mission-advisor-cancel'] !== undefined)[0]
  assert.ok(cancelBtn)
  cancelBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(ctx.executedCommands.some(c => c.line === '/mission advise cancel'))
  diagAdvising.unmount()

  // 2. ActiveAgentsStrip distinguishes planning_advisor vs legacy planning_critic
  const strip = mount(ActiveAgentsStrip, {
    sessionId: 's-adv',
    mission: {
      activeJobs: [
        { runId: 'r-adv', childId: 'c-adv', name: 'advisor-1', role: 'planning_advisor', state: 'running', statusText: 'Reviewing' },
        { runId: 'r-cri', childId: 'c-cri', name: 'critic-1', role: 'planning_critic', state: 'completed', statusText: 'Done' },
      ],
      recentJobs: [],
    },
    liveActivity: {
      activeJobs: [
        { runId: 'r-adv', childId: 'c-adv', name: 'advisor-1', role: 'planning_advisor', state: 'running', statusText: 'Reviewing' },
        { runId: 'r-cri', childId: 'c-cri', name: 'critic-1', role: 'planning_critic', state: 'completed', statusText: 'Done' },
      ],
    },
    open: true,
    t: tEn,
  })
  const stripText = textOf(strip.tree)
  assert.ok(stripText.includes('Planning Advisor'))
  assert.ok(stripText.includes('Plan Critic'))
  strip.unmount()

  // 3. Settled Unified Advisory: 5 blocks + 4 lenses + Check #7 qualityWarnings + /mission advise trigger + FinalizedPlanView
  const advisoryMission = {
    id: 'm-adv-1',
    title: 'Unified Advisory mission',
    objective: 'Ship Unified Advisory UI',
    phase: 'validating',
    paused: false,
    approved: true,
    planVersion: 1,
    planHash: 'hash-adv-1',
    planningState: 'card_open',
    inFlightAdvisor: false,
    inFlightCritic: false,
    deepPlanning: true,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    planningDiagnostics: {
      gate: 'advisory',
      qualityWarnings: ['Task t1 mixes 6 distinct file scopes; consider splitting into smaller milestones.'],
    },
    pendingReview: {
      candidatePlanHash: 'hash-adv-1',
      status: 'open',
      advisory: {
        verdict: 'APPROVE_WITH_NOTES',
        stance: 'SUGGEST_IMPROVEMENTS',
        confidence: 'high',
        lensesApplied: ['technical', 'security', 'domain', 'delivery'],
        summary: 'Strong modular boundary; tighten two edge cases.',
        reportName: 'critic-r1-adv.md',
      },
    },
    planningStats: {
      advisoryRuns: 1,
      advisoryLoopsUsed: 1,
      advisoryElapsedMs: 12_000,
      lastAdvisory: {
        verdict: 'APPROVE_WITH_NOTES',
        stance: 'SUGGEST_IMPROVEMENTS',
        confidence: 'high',
        lensesApplied: ['technical', 'security', 'domain', 'delivery'],
        summary: 'Strong modular boundary; tighten two edge cases.',
        reportName: 'critic-r1-adv.md',
        strengths: ['Clean host-vs-UI ownership split'],
        criticalFindings: [{ severity: 'P1', area: 'API', description: 'Validate null input' }],
        gaps: [{ area: 'Tests', description: 'Missing negative test case', suggestedAddition: 'Add bounds check test' }],
        risks: [{ risk: 'Timeout under load', mitigation: 'Increase soft wrap-up lead' }],
        tradeoffs: [{ area: 'Bundle', currentPlan: 'Single bundle', alternative: 'Dynamic split', recommendation: 'Keep single bundle' }],
        recommendations: ['Add Check #7 smoke coverage'],
        recommendedResources: [{ name: 'vitest', purpose: 'Fast snapshot test runner' }],
      },
    },
    tasks: [],
  }

  // Trigger /mission advise [lens] on pendingReview
  const diagOpen = mount(PlanningDiagnosticsPanel, { ctx, sessionId: 's-adv', mission: advisoryMission, t: tEn })
  const lensSelect = findAll(diagOpen.tree, n => n.props?.['data-mission-advise-lens'] !== undefined)[0]
  const triggerBtn = findAll(diagOpen.tree, n => n.props?.['data-mission-advise-trigger'] !== undefined)[0]
  assert.ok(lensSelect && triggerBtn)
  lensSelect.props.onChange({ target: { value: 'security' } })
  diagOpen.rerender()
  findAll(diagOpen.tree, n => n.props?.['data-mission-advise-trigger'] !== undefined)[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(ctx.executedCommands.some(c => c.line === '/mission advise security'))
  diagOpen.unmount()

  // Approved FinalizedPlanView renders Check #7, all 4 lenses, all 5 advisory blocks, report button (EN & VI)
  const pv = mount(FinalizedPlanView, {
    ctx,
    sessionId: 's-adv',
    mission: advisoryMission,
    onOpenArtifact: spec => { opened.push(spec) },
    t: tEn,
  })
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-planning-quality-warnings'] === '1').length, 1)
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisor-runs'] === '1').length, 1)
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisor-loops'] === '1').length, 1)
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisory-stance'] === 'SUGGEST_IMPROVEMENTS').length, 1)
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisory-confidence'] === 'high').length, 1)
  for (const lens of ['technical', 'security', 'domain', 'delivery']) {
    assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisory-lens'] === lens).length, 1, `missing lens ${lens}`)
  }
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisory-strengths'] === '1').length, 1)
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisory-gaps'] === '1').length, 1)
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisory-risks'] === '1').length, 1)
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisory-tradeoffs'] === '1').length, 1)
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisory-recommendations'] === '1').length, 1)
  assert.equal(findAll(pv.tree, n => n.props?.['data-mission-advisory-resources'] === '1').length, 1)

  const reportBtn = findAll(pv.tree, n => n.props?.['data-mission-advisory-report'] === 'critic-r1-adv.md')[0]
  assert.ok(reportBtn)
  reportBtn.props.onClick()
  assert.equal(opened.at(-1).name, 'critic-r1-adv.md')

  const pvText = textOf(pv.tree)
  assert.ok(pvText.includes('Architecture & Trade-offs'))
  assert.ok(pvText.includes('Risk & Edge-cases'))
  assert.ok(pvText.includes('Domain & UX'))
  assert.ok(pvText.includes('Execution & Process'))
  assert.ok(pvText.includes('Task t1 mixes 6 distinct file scopes'))

  pv.rerender({ ctx, sessionId: 's-adv', mission: advisoryMission, t: tVi })
  assert.ok(textOf(pv.tree).includes('Kiến trúc & Đánh đổi'))
  pv.unmount()

  // Canonical camelCase `plan-advisor.js` shapes survive resolveAdvisoryView + AdvisoryBlocksView cleanly with zero `[object Object]`
  const camelAdvisoryMission = {
    ...advisoryMission,
    pendingReview: {
      candidatePlanHash: 'hash-adv-camel',
      status: 'open',
      advisory: {
        verdict: 'APPROVE_WITH_NOTES',
        stance: 'SUGGEST_IMPROVEMENTS',
        confidence: 'high',
        lensesApplied: ['technical', 'delivery'],
        summary: 'CamelCase structured payload check.',
        strengths: ['Clean modular split'],
        topGaps: [{ area: 'rollback', missingItem: 'No snapshot fallback test', impact: 'high', suggestedAddition: 'Add snapshot fallback test' }],
        topRisks: [{ category: 'delivery', severity: 'medium', risk: 'Parallel lock contention', mitigation: 'Enforce disjoint lock' }],
        topTradeoffs: [{ target: 'M1', currentPlan: 'Sync write', proposedAlternative: 'Atomic swap', recommendation: 'Use atomic swap' }],
        recommendations: [{ category: 'sizing', priority: 'should', target: 'M1', action: 'Split UI work into M2', rationale: 'Keep milestone bounded' }],
        recommendedResources: [{ kind: 'pattern', name: 'Atomic Swap', reason: 'Prevents partial writes' }],
      },
    },
    planningStats: {
      advisoryRuns: 1,
      advisoryLoopsUsed: 0,
      advisoryElapsedMs: 2_000,
      lastAdvisory: {
        verdict: 'APPROVE_WITH_NOTES',
        stance: 'SUGGEST_IMPROVEMENTS',
        confidence: 'high',
        lensesApplied: ['technical', 'delivery'],
        summary: 'CamelCase structured payload check.',
        strengths: ['Clean modular split'],
        gapsToAdd: [{ area: 'rollback', missingItem: 'No snapshot fallback test', impact: 'high', suggestedAddition: 'Add snapshot fallback test' }],
        risks: [{ category: 'delivery', severity: 'medium', risk: 'Parallel lock contention', mitigation: 'Enforce disjoint lock' }],
        adjustmentsAndTradeoffs: [{ target: 'M1', currentPlan: 'Sync write', proposedAlternative: 'Atomic swap', recommendation: 'Use atomic swap' }],
        recommendations: [{ category: 'sizing', priority: 'should', target: 'M1', action: 'Split UI work into M2', rationale: 'Keep milestone bounded' }],
        recommendedResources: [{ kind: 'pattern', name: 'Atomic Swap', reason: 'Prevents partial writes' }],
      },
    },
  }
  const camelResolved = resolveAdvisoryView(camelAdvisoryMission)
  assert.equal(camelResolved.gaps.length, 1)
  assert.equal(camelResolved.tradeoffs.length, 1)
  const pvCamel = mount(FinalizedPlanView, {
    ctx,
    sessionId: 's-adv-camel',
    mission: camelAdvisoryMission,
    t: tEn,
  })
  const camelText = textOf(pvCamel.tree)
  assert.ok(!camelText.includes('[object Object]'))
  assert.ok(camelText.includes('No snapshot fallback test'))
  assert.ok(camelText.includes('Add snapshot fallback test'))
  assert.ok(camelText.includes('Atomic swap'))
  assert.ok(camelText.includes('Split UI work into M2'))
  assert.ok(camelText.includes('Keep milestone bounded'))
  assert.ok(camelText.includes('Prevents partial writes'))
  pvCamel.unmount()

  // Planning-phase MissionBoardTab renders Unified Advisory stats cleanly
  const mb = mount(MissionBoardTab, {
    ctx,
    sessionId: 's-adv',
    missionFace: createObservable({ ...advisoryMission, phase: 'planning', approved: false }),
  })
  const mbText = textOf(mb.tree)
  assert.ok(mbText.includes('1 advisor run(s)'))
  assert.ok(mbText.includes('1 loop(s)'))
  assert.ok(mbText.includes('Advisor: APPROVE_WITH_NOTES'))
  mb.unmount()

  // Legacy critiquing / lastCritic / advisoryCritic fallback still renders cleanly
  const legacyDiag = mount(PlanningDiagnosticsPanel, {
    ctx,
    sessionId: 's-leg-adv',
    mission: {
      phase: 'planning',
      approved: false,
      planningState: 'critiquing',
      planningStats: {
        criticRuns: 1,
        lastCritic: { verdict: 'REVISE', summary: 'Legacy critic note', criticalFindings: ['Gap in A1'] },
      },
    },
    t: tEn,
  })
  assert.ok(textOf(legacyDiag.tree).includes('Gap in A1'))
  assert.ok(textOf(legacyDiag.tree).includes('Advisor: REVISE'))
  legacyDiag.unmount()
})

test('0.6.1 Settlement & Validation UI: tasks[].salvageable, hostGate (+ .log artifacts), P0/P1/P2 findings, blockerLedger & scopeDrift', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    MissionBoardTab,
    MissionArtifactTab,
    parseMissionArtifactAddress,
    missionArtifactAddress,
  } = mod.__internals

  // 1. Artifact protocol supports host-gate-*.log/.md and critic/research reports, and MissionArtifactTab leaves .log raw
  const logAddr = missionArtifactAddress('s-set', 'report', 'host-gate-abc123-1.log')
  assert.deepEqual(plain(parseMissionArtifactAddress(logAddr)), {
    sessionId: 's-set',
    kind: 'report',
    name: 'host-gate-abc123-1.log',
  })
  const ctx = createMockCtx({ localeActive: 'en' })
  const logTab = mount(MissionArtifactTab, {
    ctx,
    sessionId: 's-set',
    useTabInfo: () => ({ tab: { navigation: { address: logAddr }, actions: {} } }),
    useResource: () => ({ status: 'live', value: { text: 'FAIL test/x.test.js\nExpected 1 to equal 2' } }),
  })
  assert.equal(findAll(logTab.tree, n => n.type === 'button' && textOf(n) === 'Rendered').length, 0, '.log artifact omits Markdown Rendered toggle')
  assert.ok(textOf(logTab.tree).includes('FAIL test/x.test.js'))
  logTab.unmount()

  // 2. MissionBoardTab renders salvageable badges + TaskDetailDrawer + hostGate + P0/P1/P2 findings + blockerLedger + scopeDrift
  const settlementMission = {
    id: 'm-settle',
    title: 'Settlement & Validation UX',
    objective: 'Verify salvageable commits, host gate, findings, and blocker ledger',
    phase: 'validating',
    paused: false,
    approved: true,
    planVersion: 1,
    maxWorkers: 2,
    runningWorkers: 0,
    runningValidators: 0,
    stoppingUnconfirmed: 0,
    roundsUsed: 2,
    attemptsRun: 2,
    maxValidationRounds: 4,
    tasks: [
      {
        id: 't1',
        subject: 'Clean timeout commit',
        status: 'timeout',
        mode: 'worktree',
        salvageable: {
          salvageable: true,
          clean: true,
          inScope: true,
          dirtyCount: 0,
          commits: ['deadbeef1234'],
          hasCommits: true,
          headSha: 'deadbeef1234',
          changedFiles: ['src/worker.js'],
        },
      },
      {
        id: 't2',
        subject: 'Partial dirty out-of-scope',
        status: 'failed',
        mode: 'worktree',
        salvageable: {
          salvageable: false,
          clean: false,
          inScope: false,
          dirtyCount: 2,
          commits: 1,
          hasCommits: true,
          headSha: 'cafebabe5678',
          violatingPaths: ['etc/unplanned.js'],
          changedFiles: ['etc/unplanned.js'],
        },
      },
    ],
    lastValidation: {
      verdict: 'RETRY',
      summary: 'Pre-validation gate & scrutiny checks raised blockers.',
      blockers: ['Missing boundary assertion'],
      notes: ['Check edge latency'],
      hostGate: {
        status: 'fail',
        source: 'configured',
        durationMs: 4200,
        reportName: 'host-gate-abc123-1.log',
        commands: [{ command: 'npm run lint', ok: true, exitCode: 0 }, { command: 'npm test', ok: false, exitCode: 1 }],
        failedCommands: ['npm test'],
        summary: '1 configured gate command failed',
      },
      findings: [
        { id: 'F0', severity: 'P0_CONTRACT', assertionId: 'OBJ-1', fileLine: 'src/api.js:42', message: 'Null deref on empty body' },
        { id: 'F1', severity: 'P1_REGRESSION', assertionId: 'OBJ-2', file: 'src/ui.js', line: 17, message: 'Button disabled state sticks' },
        { id: 'F2', severity: 'P2_EDGE_NOTE', message: 'Consider caching parsed list' },
      ],
      blockerLedger: {
        round: 2,
        counts: { open: 1, resolved: 1, persistent: 1, newly_introduced: 0 },
        unresolvedCount: 2,
        entries: [
          { id: 'B0', severity: 'P0_CONTRACT', status: 'persistent', assertionId: 'OBJ-1', message: 'Null deref still open' },
          { id: 'B1', severity: 'P1_REGRESSION', status: 'resolved', assertionId: 'OBJ-2', message: 'Fixed stale label' },
        ],
      },
      scopeDriftWarning: true,
      scopeDriftReasons: ['Prior blocker B1 closed while new files outside milestone were modified'],
    },
  }

  const board = mount(MissionBoardTab, { ctx, sessionId: 's-set', missionFace: createObservable(settlementMission) })

  // Task card salvageable badges
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-salvageable'] === 'clean').length, 1)
  assert.equal(findAll(board.tree, n => n.props?.['data-mission-task-salvageable'] === 'partial').length, 1)
  const boardText = textOf(board.tree)
  assert.ok(boardText.includes('Salvageable · 1 commit(s)'))
  assert.ok(boardText.includes('Partial · 1 commit(s)'))

  // hostGate section
  const hgEl = findAll(board.tree, n => n.props?.['data-mission-validation-host-gate'] === 'fail')[0]
  assert.ok(hgEl)
  assert.ok(textOf(hgEl).includes('Host Pre-Validation Gate'))
  assert.ok(textOf(hgEl).includes('FAIL'))
  assert.ok(textOf(hgEl).includes('npm test'))
  assert.ok(findAll(hgEl, n => n.props?.['data-mission-host-gate-log'] === 'host-gate-abc123-1.log').length === 1)

  // Findings P0_CONTRACT, P1_REGRESSION, P2_EDGE_NOTE + legacy blockers/notes
  const findingsEl = findAll(board.tree, n => n.props?.['data-mission-validation-findings'] === '3')[0]
  assert.ok(findingsEl)
  assert.equal(findAll(findingsEl, n => n.props?.['data-mission-finding-severity'] === 'P0_CONTRACT').length, 1)
  assert.equal(findAll(findingsEl, n => n.props?.['data-mission-finding-severity'] === 'P1_REGRESSION').length, 1)
  assert.equal(findAll(findingsEl, n => n.props?.['data-mission-finding-severity'] === 'P2_EDGE_NOTE').length, 1)
  assert.ok(textOf(findingsEl).includes('src/api.js:42'))
  assert.ok(textOf(findingsEl).includes('src/ui.js:17'))
  assert.ok(boardText.includes('Missing boundary assertion'))
  assert.ok(boardText.includes('Check edge latency'))

  // Blocker ledger + Scope drift warning
  const ledgerEl = findAll(board.tree, n => n.props?.['data-mission-validation-blocker-ledger'] === '2')[0]
  assert.ok(ledgerEl)
  assert.ok(textOf(ledgerEl).includes('1 resolved · 2 open'))
  assert.equal(findAll(ledgerEl, n => n.props?.['data-mission-ledger-status'] === 'persistent').length, 1)
  assert.equal(findAll(ledgerEl, n => n.props?.['data-mission-ledger-status'] === 'resolved').length, 1)
  const driftEl = findAll(board.tree, n => n.props?.['data-mission-validation-scope-drift'] === 'true')[0]
  assert.ok(driftEl)
  assert.ok(textOf(driftEl).includes('Prior blocker B1 closed'))

  // Open TaskDetailDrawer for t1 (clean salvageable) and t2 (partial + dirty + out-of-scope)
  findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't1')[0].props.onClick()
  board.rerender()
  const d1 = findAll(board.tree, n => n.props?.['data-mission-drawer-salvageable'] === 'clean')[0]
  assert.ok(d1)
  assert.ok(textOf(d1).includes('Clean & in-scope (salvageable)'))
  assert.ok(textOf(d1).includes('src/worker.js'))

  findAll(board.tree, n => n.props?.['data-mission-task-card'] === 't2')[0].props.onClick()
  board.rerender()
  const d2 = findAll(board.tree, n => n.props?.['data-mission-drawer-salvageable'] === 'partial')[0]
  assert.ok(d2)
  assert.ok(textOf(d2).includes('Partial commits (needs review)'))
  assert.ok(textOf(d2).includes('2 uncommitted file(s)'))
  assert.ok(textOf(d2).includes('Out-of-scope paths in timed-out diff'))
  board.unmount()
})

test('ADR-0015 conversation.chat.turnTail renders Plan Advisor / Critic / Validator structured_output outside Completed-in fold and strictly excludes foreign subagents', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    MissionStructuredOutputTail,
    extractStructuredOutputFromToolBlocks,
    extractTurnStructuredOutput,
    classifyMissionStructuredOutput,
  } = mod.__internals
  const ctx = createMockCtx({ localeActive: 'en' })

  const validatorJson = JSON.stringify({
    verdict: 'RETRY',
    summary: 'Found breaking **DSH API** bug.',
    blockers: ['Domain name has hyphen'],
    notes: ['Consider updating doc wording'],
    findings: [{ id: 'F-1', assertion_id: 'DSH-001', severity: 'P0_CONTRACT', file_line: 'src/backend.ts:10', message: 'UNIT_NAME_RE fails' }],
    assertion_results: [{ id: 'DSH-001', status: 'fail', evidence: 'src/backend.ts:10 rejects hyphens' }],
    adversarial_checks: ['Checked UNIT_NAME_RE regex directly'],
    knowledge_notes: ['Use underscore in domain names'],
  })
  const advisorJson = JSON.stringify({
    verdict: 'APPROVE_WITH_NOTES',
    summary: 'Solid architecture with two sizing notes.',
    confidence: 'high',
    stance: 'SUGGEST_IMPROVEMENTS',
    lenses_applied: ['technical', 'delivery'],
    strengths: ['Clean worktree isolation'],
    critical_findings: [],
    gaps_to_add: [{ area: 'tests', missing_item: 'Add edge case test', impact: 'high', suggested_addition: 'Cover empty input' }],
    risks: [{ category: 'delivery', severity: 'medium', risk: 'Large M1 scope', mitigation: 'Split M1 into 2 milestones' }],
    adjustments_and_tradeoffs: [],
    recommendations: [{ category: 'sizing', target: 'M1', action: 'Split docs out', rationale: 'Faster convergence', priority: 'should' }],
    recommended_resources: [],
    challenge_questions: ['What happens on HMR reload?'],
    warnings: ['Verify node_modules junction on Windows'],
    open_questions: [],
    verified_paths: ['src/backend.ts:10'],
  })
  const criticJson = JSON.stringify({
    verdict: 'REVISE',
    summary: 'Missing caller update.',
    verified_paths: ['src/caller.js'],
    critical_findings: [{ area: 'contracts', message: 'Old signature called', evidence: 'src/caller.js:22' }],
    warnings: ['Check timeout'],
    open_questions: ['Should this be sync?'],
  })

  // 1. Strict scoping rejects foreign / non-Mission labels, error tool results, and malformed JSON.
  assert.equal(classifyMissionStructuredOutput(validatorJson, 'Research Helper'), null)
  assert.equal(classifyMissionStructuredOutput('{bad json', 'Mission · validator · scrutiny'), null)
  assert.equal(
    extractStructuredOutputFromToolBlocks([
      { root: { kind: 'tool-result', isError: true, name: 'structured_output', call: { name: 'structured_output', argsRaw: validatorJson }, subCalls: [] } },
    ]),
    null,
  )

  // 2. turnDataSource path for Mission Validator (User Testing) + clickable file_line + extras & Raw JSON toggles.
  const openedFiles = []
  const turnSource = {
    subscribe: () => () => {},
    getSnapshot: () => [
      {
        root: {
          kind: 'tool-result',
          isError: false,
          name: 'structured_output',
          call: { name: 'structured_output', argsRaw: validatorJson },
          subCalls: [],
        },
      },
    ],
  }
  const useChatLive = selector => selector({
    nodes: {
      turnDataSource: (turnNo, kind) => (turnNo === 1 && kind === 'tool-call' ? turnSource : { subscribe: () => () => {}, getSnapshot: () => [] }),
    },
  })
  const valView = mount(MissionStructuredOutputTail, {
    ctx,
    turn: { turn: 1 },
    sessionId: 'child-ut-1',
    openFile: (path, opts) => openedFiles.push({ path, opts }),
    useChat: useChatLive,
    useProjection: key => (key === 'subagent' ? { mode: 'one-shot', label: 'Mission · validator · user_testing' } : null),
  })
  const valText = textOf(valView.tree)
  assert.ok(valText.includes('Validator · User Testing'))
  assert.ok(valText.includes('RETRY'))
  assert.ok(valText.includes('Domain name has hyphen'))
  assert.ok(valText.includes('UNIT_NAME_RE fails'))
  assert.ok(valText.includes('DSH-001'))
  const fileBtn = findAll(valView.tree, n => n.type === 'button' && textOf(n) === 'src/backend.ts:10')[0]
  assert.ok(fileBtn)
  fileBtn.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(openedFiles[0])), { path: 'src/backend.ts', opts: { line: 10 } })
  findAll(valView.tree, n => n.props?.['data-mission-turn-tail-extra-toggle'] !== undefined)[0].props.onClick()
  findAll(valView.tree, n => n.props?.['data-mission-turn-tail-raw-toggle'] !== undefined)[0].props.onClick()
  valView.rerender()
  assert.ok(textOf(valView.tree).includes('Checked UNIT_NAME_RE regex directly'))
  assert.ok(findAll(valView.tree, n => n.props?.['data-mission-turn-tail-raw'] !== undefined).length === 1)
  valView.unmount()

  // 3. Snapshot fallback path for Plan Advisor + Legacy Plan Critic (including PTC subCalls).
  const fallbackSnap = {
    locations: { getTurn: tno => (tno === 2 ? ['n-ptc'] : []) },
    nodes: {
      get: k => (k === 'n-ptc' ? {
        kind: 'tool-call',
        data: {
          root: {
            kind: 'tool-result',
            isError: false,
            name: 'run_code',
            call: { name: 'run_code', argsRaw: '{}' },
            subCalls: [
              { kind: 'tool-result', isError: false, name: 'structured_output', call: { name: 'structured_output', argsRaw: advisorJson }, subCalls: [] },
            ],
          },
        },
      } : undefined),
    },
  }
  assert.equal(extractTurnStructuredOutput(fallbackSnap, 2), advisorJson)
  const advView = mount(MissionStructuredOutputTail, {
    ctx,
    turn: { turn: 2 },
    sessionId: 'child-adv-1',
    useChat: selector => selector(fallbackSnap),
    useSessions: selector => selector({ byId: { 'child-adv-1': { projectionValues: { subagent: { label: 'Mission · planning_advisor' } } } } }),
  })
  const advText = textOf(advView.tree)
  assert.ok(advText.includes('Plan Advisor'))
  assert.ok(advText.includes('APPROVE_WITH_NOTES'))
  assert.ok(advText.includes('Clean worktree isolation'))
  assert.ok(advText.includes('Add edge case test'))
  assert.ok(advText.includes('What happens on HMR reload?'))
  advView.unmount()

  const criticSnap = {
    locations: { getTurn: () => ['n1'] },
    nodes: {
      get: () => ({
        kind: 'tool-call',
        data: { root: { kind: 'tool-result', isError: false, name: 'structured_output', call: { name: 'structured_output', argsRaw: criticJson }, subCalls: [] } },
      }),
    },
  }
  const criticView = mount(MissionStructuredOutputTail, {
    ctx,
    turn: 1,
    sessionId: 'child-critic-1',
    useChat: selector => selector(criticSnap),
    useProjection: key => (key === 'subagent' ? { label: 'Mission · planning_critic' } : null),
  })
  assert.ok(textOf(criticView.tree).includes('Plan Critic'))
  assert.ok(textOf(criticView.tree).includes('REVISE'))
  assert.ok(textOf(criticView.tree).includes('Old signature called'))
  criticView.unmount()

  // Foreign subagent renders nothing.
  const foreignView = mount(MissionStructuredOutputTail, {
    ctx,
    turn: 1,
    sessionId: 'child-foreign',
    useChat: selector => selector(criticSnap),
    useProjection: key => (key === 'subagent' ? { label: 'Other Plugin Subagent' } : null),
  })
  assert.equal(foreignView.tree, null)
  foreignView.unmount()
})

test('MissionBoardTab & MissionDock: additive Kanban view, progress stepper/bars, milestone strip, per-kind dual budgets, and dual-validator cards', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    MissionBoardTab,
    MissionDock,
    partitionKanbanTasks,
    computeTaskProgressSegments,
    computeMissionPhaseSteps,
  } = mod.__internals

  // 1. Pure helpers: mutually exclusive Kanban columns, progress segments, and 4-stage phase steps.
  const sampleTasks = [
    { id: 't1', subject: 'Schema', status: 'completed', milestoneId: 'M1' },
    { id: 't2', subject: 'Conflict done', status: 'completed', integrationStatus: 'conflict', milestoneId: 'M1' },
    { id: 't3', subject: 'Running API', status: 'in_progress', milestoneId: 'M1', childId: 'child-t3' },
    { id: 't4', subject: 'Blocked auth', status: 'blocked', milestoneId: 'M2', blockInfo: { reasonCode: 'missing_scope' } },
    { id: 't5', subject: 'Pending UI', status: 'pending', milestoneId: 'M2' },
  ]
  const cols = partitionKanbanTasks(sampleTasks)
  assert.deepEqual(Array.from(cols.done, x => x.id), ['t1'])
  assert.deepEqual(Array.from(cols.problems, x => x.id), ['t2', 't4'])
  assert.deepEqual(Array.from(cols.running, x => x.id), ['t3'])
  assert.deepEqual(Array.from(cols.pending, x => x.id), ['t5'])

  const segs = computeTaskProgressSegments(sampleTasks)
  assert.equal(segs.total, 5)
  assert.equal(segs.done, 1)
  assert.equal(segs.running, 1)
  assert.equal(segs.problems, 2)
  assert.equal(segs.pending, 1)
  assert.equal(segs.pct, 20)
  assert.ok(segs.donePct + segs.runningPct + segs.problemsPct <= 100)

  const valSteps = computeMissionPhaseSteps({ phase: 'validating', paused: false })
  assert.deepEqual(Array.from(valSteps, s => `${s.id}:${s.state}`), [
    'planning:done',
    'executing:done',
    'validating:active',
    'completed:pending',
  ])
  const completedSteps = computeMissionPhaseSteps({ phase: 'completed', paused: false })
  assert.equal(completedSteps[3].state, 'done')

  // 2. Dual-kind budgets in MissionDock + slim segmented progress bar.
  const dualMission = {
    id: 'm-ux',
    title: 'Upgrade Mission Board UX',
    objective: 'Add Kanban + progress visibility',
    phase: 'validating',
    paused: false,
    approved: true,
    validationMode: 'dual',
    maxWorkers: 3,
    runningWorkers: 1,
    runningValidators: 1,
    roundsUsed: 2,
    attemptsRun: 2,
    maxValidationRounds: 3,
    validationBudget: {
      scope: 'milestone',
      rounds: 2,
      used: 2,
      maxRounds: 3,
      activeUsed: 2,
      activeMax: 3,
      activeMilestoneId: 'M1',
      activeKinds: {
        scrutiny: { attempts: 2, rounds: 2, max: 3, remaining: 1, exhausted: false },
        user_testing: { attempts: 1, rounds: 1, max: 3, remaining: 2, exhausted: false },
      },
    },
    milestones: [
      {
        id: 'M1', title: 'Core API', status: 'active', total: 3, completed: 1,
        attempts: 2, maxAttempts: 3,
        scrutiny: { verdict: 'PASS_WITH_NOTES' }, userTesting: { verdict: 'RETRY' },
        scrutinyBudget: { attempts: 2, rounds: 2, max: 3, exhausted: false },
        userTestingBudget: { attempts: 1, rounds: 1, max: 3, exhausted: false },
      },
      {
        id: 'M2', title: 'UI Polish', status: 'pending', total: 2, completed: 0,
        attempts: 0, maxAttempts: 3,
        scrutiny: { verdict: null }, userTesting: { verdict: null },
        scrutinyBudget: { attempts: 0, rounds: 0, max: 3, exhausted: false },
        userTestingBudget: { attempts: 0, rounds: 0, max: 3, exhausted: false },
      },
    ],
    tasks: sampleTasks,
    lastValidation: {
      validatorName: 'mv-ut-1',
      verdict: 'RETRY',
      summary: 'Need tighter input validation',
      milestoneId: 'M1',
      childIds: { scrutiny: 'child-scr-1', userTesting: 'child-ut-1' },
    },
    scrutinyValidation: { verdict: 'PASS_WITH_NOTES', summary: 'Static checks green', durationMs: 18_000, validatorName: 'mv-scr-1' },
    userTestingValidation: { verdict: 'RETRY', summary: 'Form rejects hyphen', durationMs: 24_000, validatorName: 'mv-ut-1' },
    activeJobs: [],
  }

  const ctx = createMockCtx({ localeActive: 'en', form: createMockForm({}, 1) })
  const dockView = mount(MissionDock, { ctx, sessionId: 'sess-ux', useProjection: key => (key === 'mission' ? dualMission : null) })
  assert.ok(textOf(dockView.tree).includes('S 2/3 · UT 1/3 · per milestone'))
  assert.ok(findAll(dockView.tree, n => n.props?.['data-mission-dock-progress'] !== undefined).length === 1)
  dockView.unmount()

  // 3. MissionBoardTab: header stepper, progress bar, clickable milestone strip (keeping Milestones collapsed!), dual validator cards, and Kanban toggle.
  const openedSubagents = []
  const boardView = mount(MissionBoardTab, {
    ctx,
    sessionId: 'sess-ux',
    useProjection: key => (key === 'mission' ? dualMission : null),
    onOpenSubagent: (childId, tabInfo, mode) => {
      openedSubagents.push({ childId, mode })
      return true
    },
  })

  const sectionToggle = id => findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === id)[0]
  assert.equal(sectionToggle('milestones').props['aria-expanded'], false)

  // Stepper, board progress, milestone strip, per-kind header badge, dual validator cards.
  assert.equal(findAll(boardView.tree, n => n.props?.['data-mission-phase-stepper'] !== undefined).length, 1)
  const boardProgress = findAll(boardView.tree, n => n.props?.['data-mission-board-progress'] !== undefined)[0]
  assert.ok(boardProgress && textOf(boardProgress).includes('1/5 done (20%)'))
  const m1Chip = findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-milestone-chip'] === 'M1')[0]
  const m2Chip = findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-milestone-chip'] === 'M2')[0]
  assert.ok(m1Chip && textOf(m1Chip).includes('M1 (1/3)'))
  assert.ok(m2Chip && textOf(m2Chip).includes('M2 (0/2)'))
  assert.ok(textOf(boardView.tree).includes('S 2/3 · UT 1/3 · per milestone'))
  assert.equal(findAll(boardView.tree, n => n.props?.['data-mission-dual-validator-strip'] !== undefined).length, 1)
  const scrChatBtn = findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-dual-val-chat'] === 'scrutiny')[0]
  assert.ok(scrChatBtn)
  scrChatBtn.props.onClick()
  assert.equal(openedSubagents.at(-1).childId, 'child-scr-1')

  // All 5 filter pills remain present alongside additive Kanban toggle.
  for (const key of ['all', 'running', 'pending', 'done', 'problems']) {
    assert.equal(findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-task-filter'] === key).length, 1)
  }
  const kanbanToggle = findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-task-view-toggle'] === 'kanban')[0]
  assert.ok(kanbanToggle)
  assert.equal(kanbanToggle.props['aria-pressed'], false)
  kanbanToggle.props.onClick()
  boardView.rerender()

  const kanbanToggleAfter = findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-task-view-toggle'] === 'kanban')[0]
  assert.equal(kanbanToggleAfter.props['aria-pressed'], true)
  for (const colKey of ['pending', 'running', 'problems', 'done']) {
    const col = findAll(boardView.tree, n => n.props?.['data-mission-kanban-col'] === colKey)[0]
    assert.ok(col, `Kanban column ${colKey} must render`)
  }
  const doneCol = findAll(boardView.tree, n => n.props?.['data-mission-kanban-col'] === 'done')[0]
  assert.ok(textOf(doneCol).includes('t1 — Schema'))
  const probCol = findAll(boardView.tree, n => n.props?.['data-mission-kanban-col'] === 'problems')[0]
  assert.ok(textOf(probCol).includes('t4 — Blocked auth'))

  // Clicking Chat inside a Kanban card calls onOpenSubagent without opening the TaskDetailDrawer.
  let stopCalled = false
  const t3ChatBtn = findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-kanban-chat'] === 't3')[0]
  assert.ok(t3ChatBtn)
  t3ChatBtn.props.onClick({ stopPropagation: () => { stopCalled = true } })
  boardView.rerender()
  assert.equal(stopCalled, true)
  assert.equal(openedSubagents.at(-1).childId, 'child-t3')
  assert.equal(findAll(boardView.tree, n => n.props?.['data-mission-task-drawer'] !== undefined).length, 0)

  // Clicking the Kanban card itself opens TaskDetailDrawer; clicking milestone chip M1 filters Kanban cards.
  const t3Card = findAll(boardView.tree, n => n.props?.['data-mission-kanban-card'] === 't3')[0]
  assert.ok(t3Card)
  t3Card.props.onClick()
  boardView.rerender()
  assert.equal(findAll(boardView.tree, n => n.props?.['data-mission-task-drawer'] !== undefined).length, 1)

  m2Chip.props.onClick()
  boardView.rerender()
  assert.equal(findAll(boardView.tree, n => n.props?.['data-mission-kanban-card'] === 't3').length, 0)
  assert.equal(findAll(boardView.tree, n => n.props?.['data-mission-kanban-card'] === 't5').length, 1)

  // Clear M2 filter and expand Milestones section to verify milestone-level progress bar + dual budget badge.
  m2Chip.props.onClick()
  sectionToggle('milestones').props.onClick()
  boardView.rerender()
  assert.equal(findAll(boardView.tree, n => n.props?.['data-mission-milestone-progress'] === 'M1').length, 1)
  assert.ok(textOf(boardView.tree).includes('S 2/3 · UT 1/3'))
  boardView.unmount()
})

test('ADR-0016 MissionBoardTab Pop-out Float / Dock button and quick Cockpit switcher preserve defaults', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionBoardTab, DICT_EN, DICT_VI } = mod.__internals
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())

  const floated = []
  const docked = []
  let cockpitOpened = 0
  const ctx = createMockCtx()
  ctx.sidebarRight = {
    ...ctx.sidebarRight,
    float: tabId => floated.push(tabId),
    dock: paneId => docked.push(paneId),
  }
  const missionFace = createObservable({
    id: 'm-float',
    title: 'Float Test Mission',
    objective: 'Verify pop-out float and dock controls',
    phase: 'executing',
    approved: true,
    planVersion: 1,
    milestones: [{ id: 'M1', title: 'Core', status: 'active', total: 1, completed: 0 }],
    tasks: [{ id: 't1', subject: 'Build UI', status: 'in_progress', mode: 'worktree', milestoneId: 'M1' }],
    updatedAt: Date.now(),
  })

  // 1. Docked tab renders Pop out button and calls sidebarRight.float(tabInfo.tab.id).
  const dockedTabInfo = { tab: { id: 'tab-mission-1' }, panel: { id: 'pane-dock-1', isFloating: false } }
  const viewDocked = mount(MissionBoardTab, {
    ctx,
    sessionId: 's-float',
    missionFace,
    useTabInfo: () => dockedTabInfo,
    onOpenCockpit: () => { cockpitOpened += 1 },
  })
  const floatBtn = findAll(viewDocked.tree, n => n.type === 'button' && n.props?.['data-mission-board-float'] !== undefined)[0]
  assert.ok(floatBtn, 'docked board must render float button')
  assert.equal(floatBtn.props.type, 'button')
  assert.equal(findAll(viewDocked.tree, n => n.type === 'button' && n.props?.['data-mission-board-dock'] !== undefined).length, 0)
  floatBtn.props.onClick()
  assert.deepEqual(floated, ['tab-mission-1'])

  // Quick Cockpit button invokes onOpenCockpit without touching milestones collapsed state.
  const cockpitBtn = findAll(viewDocked.tree, n => n.type === 'button' && n.props?.['data-mission-open-cockpit'] !== undefined)[0]
  assert.ok(cockpitBtn)
  cockpitBtn.props.onClick()
  assert.equal(cockpitOpened, 1)
  const msToggle = findAll(viewDocked.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle'] === 'milestones')[0]
  assert.equal(msToggle.props['aria-expanded'], false)
  viewDocked.unmount()

  // 2. Floating tab renders Dock button and calls sidebarRight.dock(tabInfo.panel.id).
  const floatingTabInfo = { tab: { id: 'tab-mission-1' }, panel: { id: 'pane-float-9', isFloating: true } }
  const viewFloating = mount(MissionBoardTab, {
    ctx,
    sessionId: 's-float',
    missionFace,
    useTabInfo: () => floatingTabInfo,
  })
  const dockBtn = findAll(viewFloating.tree, n => n.type === 'button' && n.props?.['data-mission-board-dock'] !== undefined)[0]
  assert.ok(dockBtn, 'floating board must render dock button')
  assert.equal(dockBtn.props.type, 'button')
  dockBtn.props.onClick()
  assert.deepEqual(docked, ['pane-float-9'])
  viewFloating.unmount()

  // 3. Empty pre-mission board also exposes Float and Cockpit buttons cleanly.
  const emptyFace = createObservable(null)
  const viewEmpty = mount(MissionBoardTab, {
    ctx,
    sessionId: 's-float',
    missionFace: emptyFace,
    useTabInfo: () => dockedTabInfo,
  })
  assert.equal(viewEmpty.tree.props['data-mission-board'], 'empty')
  assert.equal(findAll(viewEmpty.tree, n => n.type === 'button' && n.props?.['data-mission-board-float'] !== undefined).length, 1)
  assert.equal(findAll(viewEmpty.tree, n => n.type === 'button' && n.props?.['data-mission-open-cockpit'] !== undefined).length, 1)
  viewEmpty.unmount()
})

test('ADR-0016 MissionTopologyGraph, MissionDagGraph, MissionGanttTimeline, MissionExecutiveHud, and MissionQualityPanel render rich visuals and honor Rule R4', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    buildMissionTopologyModel,
    MissionTopologyGraph,
    computeTaskDagLayout,
    MissionDagGraph,
    buildMissionTimelineLanes,
    MissionGanttTimeline,
    buildAssertionMatrixModel,
    buildBlockerConvergenceSeries,
    buildExecutiveKpiModel,
    MissionExecutiveHud,
    MissionQualityPanel,
    createLocalTranslator,
  } = mod.__internals
  const t = createLocalTranslator('en')
  const nowMs = 1_750_000_000_000

  const mission = {
    id: 'm-cockpit',
    title: 'Visual Cockpit Mission',
    objective: 'Build animated Mission Control center',
    phase: 'executing',
    approved: true,
    planVersion: 2,
    maxWorkers: 3,
    runningWorkers: 1,
    runningValidators: 1,
    workerSoftWrapUpLeadMs: 240_000,
    capabilities: {
      mode: 'strict',
      toolGroups: ['core-read', 'core-dev'],
      hiddenGroups: [{ id: 'mcp:heavy', toolCount: 18, estimatedTokens: 4200 }],
      estimatedSavedTokens: 4200,
    },
    validationBudget: {
      scope: 'milestone',
      maxRounds: 3,
      activeTarget: 'M1',
      activeKinds: {
        scrutiny: { attempts: 2, rounds: 2, max: 3, remaining: 1, exhausted: false },
        user_testing: { attempts: 1, rounds: 1, max: 3, remaining: 2, exhausted: false },
      },
    },
    milestones: [
      { id: 'M1', title: 'Foundation', status: 'active', total: 3, completed: 1 },
      { id: 'M2', title: 'Polish', status: 'pending', total: 1, completed: 0 },
    ],
    validationContract: [
      { id: 'A-01', description: 'API schema passes', milestoneId: 'M1', verifier: 'scrutiny', required: true, status: 'pass', evidence: 'Checked types' },
      { id: 'A-02', description: 'E2E flow passes', milestoneId: 'M1', verifier: 'both', required: true, status: 'fail', evidence: 'Returned 500' },
    ],
    lastValidation: {
      verdict: 'RETRY',
      milestoneId: 'M1',
      hostGate: { status: 'pass', passed: true },
      findings: [{ id: 'f1', assertionId: 'A-02', severity: 'P0_CONTRACT', fileLine: 'api.js:42', message: 'Null guard missing' }],
      blockerLedger: {
        entries: [
          { id: 'b1', status: 'resolved', severity: 'P1_REGRESSION', message: 'Old bug fixed' },
          { id: 'b2', status: 'newly_introduced', severity: 'P0_CONTRACT', assertionId: 'A-02', message: 'Null guard missing' },
        ],
        scopeDriftWarning: true,
        scopeDriftReasons: ['New blocker outside prior scope'],
      },
      assertionResults: [
        { id: 'A-01', status: 'pass', evidence: 'Verified cleanly' },
        { id: 'A-02', status: 'fail', evidence: '500 on empty body' },
      ],
    },
    scrutinyValidation: { verdict: 'PASS_WITH_NOTES', round: 2, childId: 'child-scr-2' },
    userTestingValidation: { verdict: 'RETRY', round: 1, childId: 'child-ut-1' },
    validationHistory: [
      { kind: 'scrutiny', verdict: 'RETRY', round: 1, attempt: 1, startedAt: nowMs - 300_000, finishedAt: nowMs - 240_000, durationMs: 60_000, blockers: ['b1'], childId: 'child-scr-1' },
      { kind: 'scrutiny', verdict: 'PASS_WITH_NOTES', round: 2, attempt: 2, startedAt: nowMs - 180_000, finishedAt: nowMs - 120_000, durationMs: 60_000, blockers: [], childId: 'child-scr-2' },
    ],
    integration: { branch: 'mission/cockpit/integration', baseHead: '1111111', headSha: 'abcdef1234', conflictTaskIds: [] },
    tasks: [
      {
        id: 't1', subject: 'Core schema', status: 'completed', mode: 'worktree', milestoneId: 'M1',
        assertionIds: ['A-01'], route: { provider: 'p1', model: 'm-fast' },
        startedAt: nowMs - 500_000, finishedAt: nowMs - 380_000, durationMs: 120_000,
        childId: 'child-t1', usage: { uncachedInputTokens: 1200, outputTokens: 800 },
      },
      {
        id: 't2', subject: 'API handler', status: 'in_progress', mode: 'worktree', milestoneId: 'M1',
        blockedBy: ['t1'], assertionIds: ['A-02'], workerName: 'mw-t2',
        route: { provider: 'p1', model: 'm-pro' },
        startedAt: nowMs - 1_000_000, childId: 'child-t2',
        runHistory: [{ attempt: 1, startedAt: nowMs - 1_100_000, finishedAt: nowMs - 1_020_000, reusedWorktree: false }, { attempt: 2, startedAt: nowMs - 1_000_000, reusedWorktree: true }],
      },
      {
        id: 't3', subject: 'Fix contract bug', status: 'pending', mode: 'worktree', milestoneId: 'M1',
        origin: 'fix', blockedBy: ['t2'], supersedesTaskIds: ['t1'],
      },
      {
        id: 't4', subject: 'Final UI pass', status: 'pending', mode: 'readonly', milestoneId: 'M2',
        blockedBy: ['t3'],
      },
    ],
  }

  const liveActivity = {
    ok: true,
    timestamp: nowMs,
    stalledCount: 1,
    activationPool: { active: 2, max: 6 },
    activeJobs: [
      {
        runId: 'run-t2', role: 'worker', taskId: 't2', childId: 'child-t2', name: 'mw-t2',
        status: 'running', currentTool: 'edit', startedAt: nowMs - 1_000_000, deadlineMs: 1_200_000,
        stallState: 'stalled', stallReason: 'idle_no_stream', idleMs: 195_000,
        route: { provider: 'p1', model: 'm-pro' },
      },
      {
        runId: 'run-ut', role: 'validator', kind: 'user_testing', childId: 'child-ut-live',
        status: 'running', currentTool: 'bash', startedAt: nowMs - 60_000, deadlineMs: 600_000,
      },
    ],
    recentGuardDenials: [{ tool: 'bash', code: 'MISSION_TEST_DENY' }],
    recentEvents: [
      { id: 'ev-1', at: nowMs - 3_000, kind: 'dispatch', from: 'lead', to: 't2', taskId: 't2', label: 'Dispatched t2', status: 'active' },
      { id: 'ev-2', at: nowMs - 1_000, kind: 'validation_handoff', from: 'val-scrutiny', to: 'val-user-testing', label: 'Handoff to User Testing', status: 'active' },
    ],
  }

  // 1. Topology pure model + SVG + feed + rescue/chat/task callbacks.
  const topoModel = buildMissionTopologyModel(mission, liveActivity, nowMs)
  assert.equal(topoModel.activeCount, 2)
  assert.equal(topoModel.stalledCount, 1)
  assert.ok(topoModel.nodes.some(n => n.id === 'lead'))
  assert.ok(topoModel.nodes.some(n => n.taskId === 't2' && n.health === 'stalled'))
  assert.ok(topoModel.edges.some(e => e.pulsing === true))

  const selectedTasks = []
  const openedChats = []
  const rescued = []
  const topoView = mount(MissionTopologyGraph, {
    mission,
    liveActivity,
    onSelectTask: id => selectedTasks.push(id),
    onOpenSubagent: (childId, mode) => openedChats.push({ childId, mode }),
    onRescue: id => rescued.push(id),
    t,
  })
  assert.equal(findAll(topoView.tree, n => n.props?.['data-mission-topology-svg'] !== undefined).length, 1)
  assert.equal(findAll(topoView.tree, n => n.props?.['data-mission-topo-feed'] !== undefined).length, 1)
  const rescueBtn = findAll(topoView.tree, n => n.type === 'button' && n.props?.['data-mission-topo-rescue'] !== undefined)[0]
  assert.ok(rescueBtn)
  rescueBtn.props.onClick()
  assert.equal(rescued.length, 1)
  const chatBtn = findAll(topoView.tree, n => n.type === 'button' && n.props?.['data-mission-topo-feed-chat'] !== undefined)[0]
  assert.ok(chatBtn)
  chatBtn.props.onClick()
  assert.equal(openedChats.length, 1)
  topoView.unmount()

  // 2. DAG pure layout (including cycle safety & critical path) + SVG click.
  const dagLayout = computeTaskDagLayout(mission.tasks, mission.milestones)
  assert.ok(dagLayout.criticalTaskIds.includes('t1'))
  assert.ok(dagLayout.criticalTaskIds.includes('t4'))
  assert.equal(dagLayout.lanes.length, 2)
  const cyclicLayout = computeTaskDagLayout([
    { id: 'c1', subject: 'Cycle A', status: 'pending', blockedBy: ['c2'] },
    { id: 'c2', subject: 'Cycle B', status: 'pending', blockedBy: ['c1'] },
  ], [])
  assert.equal(cyclicLayout.nodes.length, 2)

  const dagView = mount(MissionDagGraph, {
    tasks: mission.tasks,
    milestones: mission.milestones,
    onSelectTask: id => selectedTasks.push(id),
    t,
  })
  assert.equal(findAll(dagView.tree, n => n.props?.['data-mission-dag-svg'] !== undefined).length, 1)
  const dagNodeT2 = findAll(dagView.tree, n => n.props?.['data-mission-dag-node'] === 't2')[0]
  assert.ok(dagNodeT2)
  dagNodeT2.props.onClick()
  assert.equal(selectedTasks.at(-1), 't2')
  dagView.unmount()

  // 3. Gantt timeline pure lanes (wrap-up T-240s + deadline) + rendered bars.
  const timeline = buildMissionTimelineLanes(mission, liveActivity, nowMs)
  assert.ok(timeline.lanes.length >= 2)
  const workerSegs = timeline.lanes.flatMap(l => l.segments).filter(s => s.taskId === 't2')
  assert.ok(workerSegs.some(s => s.wrapUpPct !== null && s.deadlinePct !== null))
  const ganttView = mount(MissionGanttTimeline, {
    mission,
    liveActivity,
    nowMs,
    onSelectTask: id => selectedTasks.push(id),
    onOpenSubagent: (childId, mode) => openedChats.push({ childId, mode }),
    t,
  })
  assert.equal(ganttView.tree.props['data-mission-gantt'], 'ready')
  assert.ok(findAll(ganttView.tree, n => n.props?.['data-mission-gantt-wrapup'] !== undefined).length >= 1)
  assert.ok(findAll(ganttView.tree, n => n.props?.['data-mission-gantt-deadline'] !== undefined).length >= 1)
  ganttView.unmount()

  // 4. Executive HUD (dual gauges + Rule R4 real Host tokens vs unreported).
  const kpiWithUsage = buildExecutiveKpiModel(mission, liveActivity, id => (id === 'child-t2' ? 3500 : null))
  assert.equal(kpiWithUsage.activationPool.active, 2)
  assert.equal(kpiWithUsage.activationPool.max, 6)
  assert.equal(kpiWithUsage.roleTokens.total, 5500)
  const kpiWithoutUsage = buildExecutiveKpiModel(
    { ...mission, tasks: mission.tasks.map(tk => ({ ...tk, usage: undefined })) },
    liveActivity,
    () => null,
  )
  assert.equal(kpiWithoutUsage.roleTokens.total, null, 'Rule R4: never fabricate token totals when unreported')

  const hudView = mount(MissionExecutiveHud, {
    mission,
    liveActivity,
    tokenTotalFor: id => (id === 'child-t2' ? 3500 : null),
    t,
  })
  assert.equal(findAll(hudView.tree, n => n.props?.['data-mission-kpi-hud'] !== undefined).length, 1)
  assert.equal(findAll(hudView.tree, n => n.props?.['data-mission-budget-gauges'] === 'dual').length, 1)
  assert.equal(findAll(hudView.tree, n => n.props?.['data-mission-kpi-host-tokens'] === '5500').length, 1)
  hudView.unmount()

  const hudNoUsage = mount(MissionExecutiveHud, {
    mission: { ...mission, tasks: mission.tasks.map(tk => ({ ...tk, usage: undefined })) },
    liveActivity,
    tokenTotalFor: () => null,
    t,
  })
  assert.equal(findAll(hudNoUsage.tree, n => n.props?.['data-mission-kpi-host-tokens'] === 'unavailable').length, 1)
  hudNoUsage.unmount()

  // 5. Quality Panel (Assertion x Verifier Matrix + Blocker Convergence burn-down + Scope Drift).
  const matrixModel = buildAssertionMatrixModel(mission)
  assert.equal(matrixModel.rows.length, 2)
  assert.equal(matrixModel.summary.pass, 1)
  assert.equal(matrixModel.summary.fail, 1)
  const convergence = buildBlockerConvergenceSeries(mission)
  assert.equal(convergence.scopeDriftWarning, true)
  assert.ok(convergence.rounds.length >= 2)

  const qualityView = mount(MissionQualityPanel, {
    mission,
    onSelectTask: id => selectedTasks.push(id),
    t,
  })
  assert.equal(findAll(qualityView.tree, n => n.props?.['data-mission-assertion-matrix'] === '2').length, 1)
  assert.equal(findAll(qualityView.tree, n => n.props?.['data-mission-scope-drift-badge'] === 'true').length, 1)
  const cellBtn = findAll(qualityView.tree, n => n.type === 'button' && n.props?.['data-mission-matrix-cell'] === 'A-02:scrutiny')[0]
  assert.ok(cellBtn)
  cellBtn.props.onClick()
  qualityView.rerender()
  assert.equal(findAll(qualityView.tree, n => n.props?.['data-mission-matrix-detail'] === 'A-02').length, 1)
  const taskJumpBtn = findAll(qualityView.tree, n => n.type === 'button' && n.props?.['data-mission-matrix-task-jump'] === 't2')[0]
  assert.ok(taskJumpBtn)
  taskJumpBtn.props.onClick()
  assert.equal(selectedTasks.at(-1), 't2')
  qualityView.unmount()
})

test('ADR-0016 MissionControlView (conversation.view) handles empty state, bounded scrollport, all 5 subviews, Rescue 2-click confirm, Drawer, and Back to Chat', async () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionControlView } = mod.__internals
  const ctx = createMockCtx()
  const openedViews = []
  let completedRequests = 0

  // 1. Empty state when no Mission is active.
  const emptyFace = createObservable(null)
  const emptyView = mount(MissionControlView, {
    ctx,
    sessionId: 's-cockpit',
    missionFace: emptyFace,
    openView: viewId => openedViews.push(viewId),
  })
  assert.equal(emptyView.tree.props['data-mission-cockpit'], 'empty')
  assert.equal(emptyView.tree.props['data-conversation-composer-overlay'], '')
  const emptyScroll = findAll(emptyView.tree, n => n.props?.['data-mission-cockpit-scroll'] !== undefined)[0]
  assert.ok(String(emptyScroll.props.style?.paddingBottom || '').includes('--dsh-composer-height'))
  assert.ok(textOf(emptyView.tree).includes('/mission <objective>'))
  const backBtnEmpty = findAll(emptyView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-back-chat'] !== undefined)[0]
  backBtnEmpty.props.onClick()
  assert.equal(openedViews.at(-1), 'chat')
  const openModelsBtn = findAll(emptyView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-open-models'] !== undefined)[0]
  openModelsBtn.props.onClick()
  assert.equal(ctx.openedTabs.at(-1).kind, 'missionBoard')
  emptyView.unmount()

  // 2. Active Mission cockpit across all 5 subviews + interactions.
  const commandsRun = []
  const openedChats = []
  const missionFace = createObservable({
    id: 'm-live',
    title: 'Cockpit Live Mission',
    objective: 'Ship visual command center',
    phase: 'executing',
    paused: false,
    approved: true,
    maxWorkers: 2,
    runningWorkers: 1,
    runningValidators: 0,
    milestones: [{ id: 'M1', title: 'Core', status: 'active', total: 2, completed: 1 }],
    tasks: [
      { id: 't1', subject: 'Setup', status: 'completed', mode: 'readonly', milestoneId: 'M1', startedAt: 1000, finishedAt: 4000, durationMs: 3000 },
      { id: 't2', subject: 'Implement view', status: 'in_progress', mode: 'worktree', milestoneId: 'M1', blockedBy: ['t1'], workerName: 'mw-t2', childId: 'child-live-t2', startedAt: 5000 },
    ],
    validationContract: [{ id: 'V1', description: 'Passes tests', milestoneId: 'M1', verifier: 'scrutiny', required: true, status: 'pending' }],
    updatedAt: Date.now(),
  })
  const liveActivity = {
    ok: true,
    timestamp: 10_000,
    stalledCount: 0,
    activationPool: { active: 1, max: 6 },
    activeJobs: [{ runId: 'r-t2', role: 'worker', taskId: 't2', childId: 'child-live-t2', name: 'mw-t2', status: 'running', currentTool: 'edit', startedAt: 5000, deadlineMs: 1_200_000 }],
    recentEvents: [{ id: 'e1', at: 9_000, kind: 'dispatch', from: 'lead', to: 't2', taskId: 't2', label: 'Dispatch t2', status: 'active' }],
  }

  const cockpitView = mount(MissionControlView, {
    ctx,
    sessionId: 's-cockpit',
    missionFace,
    liveActivity,
    openView: viewId => openedViews.push(viewId),
    viewRequest: { view: 'mission-control', focus: 'kanban' },
    completeViewRequest: () => { completedRequests += 1 },
    onRunCommand: async line => { commandsRun.push(line); return { ok: true } },
    onOpenSubagent: (childId, _ti, mode) => { openedChats.push({ childId, mode }); return true },
  })
  assert.equal(cockpitView.tree.props['data-mission-cockpit'], 'active')
  assert.equal(completedRequests, 1, 'focus viewRequest must be acknowledged')
  assert.equal(cockpitView.tree.props['data-mission-cockpit-subview'], 'kanban')
  for (const btn of findAll(cockpitView.tree, n => n.type === 'button')) {
    assert.equal(btn.props.type, 'button')
  }

  // Click a task card in Kanban -> inline TaskDetailDrawer opens; click Chat -> subagent chat opens.
  const kanbanChat = findAll(cockpitView.tree, n => n.type === 'button' && n.props?.['data-mission-kanban-chat'] === 't2')[0]
  assert.ok(kanbanChat)
  kanbanChat.props.onClick({ stopPropagation() {} })
  assert.equal(openedChats.at(-1).childId, 'child-live-t2')

  const kanbanCard = findAll(cockpitView.tree, n => n.props?.['data-mission-kanban-card'] === 't2')[0]
  kanbanCard.props.onClick()
  cockpitView.rerender()
  assert.equal(findAll(cockpitView.tree, n => n.props?.['data-mission-task-drawer'] !== undefined).length, 1)

  // Switch through all 5 subviews and verify expected sections mount cleanly.
  const clickSubtab = id => {
    const tab = findAll(cockpitView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-tab'] === id)[0]
    assert.ok(tab, `subview tab ${id} must exist`)
    tab.props.onClick()
    cockpitView.rerender()
  }
  clickSubtab('overview')
  assert.equal(findAll(cockpitView.tree, n => n.props?.['data-mission-kpi-hud'] !== undefined).length, 1)
  assert.equal(findAll(cockpitView.tree, n => n.props?.['data-mission-topology-svg'] !== undefined).length, 1)
  clickSubtab('topology')
  assert.equal(findAll(cockpitView.tree, n => n.props?.['data-mission-cockpit-section'] === 'active-agents').length, 1)
  clickSubtab('timeline')
  assert.equal(findAll(cockpitView.tree, n => n.props?.['data-mission-dag-svg'] !== undefined).length, 1)
  assert.equal(findAll(cockpitView.tree, n => n.props?.['data-mission-gantt'] !== undefined).length, 1)
  clickSubtab('quality')
  assert.equal(findAll(cockpitView.tree, n => n.props?.['data-mission-assertion-matrix'] !== undefined).length, 1)

  // Pause & 2-click confirmed Rescue & Back to Chat.
  const pauseBtn = findAll(cockpitView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-pause-resume'] === 'pause')[0]
  pauseBtn.props.onClick()
  await flush()
  cockpitView.rerender()
  assert.equal(commandsRun.at(-1), '/mission pause')

  const rescueBtn1 = findAll(cockpitView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-rescue'] === 'idle')[0]
  rescueBtn1.props.onClick()
  cockpitView.rerender()
  assert.equal(commandsRun.includes('/mission rescue'), false, 'first click arms 2-click confirm while worker runs')
  const rescueBtn2 = findAll(cockpitView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-rescue'] === 'armed')[0]
  assert.ok(rescueBtn2)
  assert.equal(rescueBtn2.props['aria-pressed'], true)
  rescueBtn2.props.onClick()
  await flush()
  cockpitView.rerender()
  assert.equal(commandsRun.at(-1), '/mission rescue')

  const backBtn = findAll(cockpitView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-back-chat'] !== undefined)[0]
  backBtn.props.onClick()
  assert.equal(openedViews.at(-1), 'chat')
  cockpitView.unmount()
})

test('ADR-0016 web regression: openMissionCockpit never crashes on strict Cordis proxy, falls back to inline Cockpit in MissionBoardTab when center tab is unavailable, and MissionDock Cockpit button works', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    MissionBoardTab,
    MissionDock,
    openMissionCockpit,
  } = mod.__internals

  // Simulate strict Cordis Context proxy that throws on any un-injected service property access.
  const injectedSet = new Set(mod.inject)
  const baseServices = createMockCtx({ localeActive: 'en', form: createMockForm({}, 1) })
  const strictCordisCtx = new Proxy(baseServices, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !injectedSet.has(prop) && prop !== 'get' && prop !== 'effect' && prop !== 'inject') {
        throw new Error(`cannot get property "${prop}" without inject`)
      }
      return Reflect.get(target, prop, receiver)
    },
  })

  // 1. openMissionCockpit must NOT throw under strict Cordis proxy when 'conversation' is not in mod.inject.
  assert.equal(openMissionCockpit(strictCordisCtx, 'Mission Control'), false)

  // 2. Clicking Cockpit in MissionBoardTab when center tab strip is absent/folded falls back to inline Cockpit view.
  const activeMission = {
    id: 'm-web-cockpit',
    title: 'Web Cockpit Verification',
    objective: 'Verify inline fallback and strict Cordis safety',
    phase: 'executing',
    approved: true,
    maxWorkers: 2,
    runningWorkers: 1,
    tasks: [
      { id: 't1', subject: 'Build UI', status: 'in_progress', mode: 'worktree', milestoneId: 'M1', startedAt: Date.now() - 10_000 },
    ],
    milestones: [{ id: 'M1', title: 'Core', status: 'active', total: 1, completed: 0 }],
    validationContract: [{ id: 'A1', description: 'Cockpit opens cleanly', milestoneId: 'M1', status: 'pending' }],
    activeJobs: [],
  }
  const boardView = mount(MissionBoardTab, {
    ctx: strictCordisCtx,
    sessionId: 'sess-web-1',
    useProjection: key => (key === 'mission' ? activeMission : null),
  })
  assert.equal(boardView.tree.props['data-mission-board-view'], 'board')
  const cockpitBtn = findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-open-cockpit'] !== undefined)[0]
  assert.ok(cockpitBtn)
  cockpitBtn.props.onClick()
  boardView.rerender()
  assert.equal(boardView.tree.props['data-mission-board-view'], 'cockpit')
  const embeddedCockpit = findAll(boardView.tree, n => n.props?.['data-mission-cockpit'] === 'active')[0]
  assert.ok(embeddedCockpit, 'inline Cockpit fallback must mount inside MissionBoardTab')
  assert.equal(embeddedCockpit.props['data-conversation-composer-overlay'], undefined, 'embedded Cockpit must not claim conversation composer overlay')

  // Clicking Cockpit button again toggles back to Board cleanly.
  const cockpitBtnActive = findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-open-cockpit'] !== undefined)[0]
  assert.equal(cockpitBtnActive.props['aria-pressed'], true)
  cockpitBtnActive.props.onClick()
  boardView.rerender()
  assert.equal(boardView.tree.props['data-mission-board-view'], 'board')
  boardView.unmount()

  // 3. MissionDock exposes Cockpit button with type="button" and fires onOpenCockpit.
  let dockCockpitOpened = 0
  const dockView = mount(MissionDock, {
    ctx: strictCordisCtx,
    sessionId: 'sess-web-1',
    useProjection: key => (key === 'mission' ? activeMission : null),
    onOpenCockpit: () => { dockCockpitOpened += 1; return { ok: true } },
  })
  const dockCockpitBtn = findAll(dockView.tree, n => n.type === 'button' && n.props?.['data-mission-dock-cockpit'] !== undefined)[0]
  assert.ok(dockCockpitBtn)
  assert.equal(dockCockpitBtn.props.type, 'button')
  dockCockpitBtn.props.onClick()
  assert.equal(dockCockpitOpened, 1)
  dockView.unmount()
})

test('Responsive flow viewport: multi-screen Auto-Fit, adaptive multi-column Worker Pool (zero lost flows), and interactive Zoom/Fit/100%/Expand for Topology & DAG', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const {
    FLOW_ZOOM_MIN,
    FLOW_ZOOM_MAX,
    clampFlowZoom,
    computeFlowFitScale,
    buildMissionTopologyModel,
    MissionTopologyGraph,
    MissionDagGraph,
    createLocalTranslator,
    DICT_EN,
    DICT_VI,
  } = mod.__internals
  const t = createLocalTranslator('en')

  // 1. Verify EN/VI parity for all new flow/topology keys.
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())

  // 2. Pure zoom clamp & multi-screen computeFlowFitScale checks.
  assert.equal(clampFlowZoom(0.05), FLOW_ZOOM_MIN)
  assert.equal(clampFlowZoom(9.9), FLOW_ZOOM_MAX)
  assert.equal(clampFlowZoom(NaN), 1)

  const sidebarFit = computeFlowFitScale(964, 566, 380, 360)
  assert.ok(sidebarFit >= 0.35 && sidebarFit <= 0.42, `narrow sidebar fit should keep all 4 columns visible, got ${sidebarFit}`)

  const laptopFit = computeFlowFitScale(964, 566, 900, 460)
  assert.ok(laptopFit >= 0.72 && laptopFit <= 0.85, `laptop fit should stay bounded vertically, got ${laptopFit}`)

  const desktop27Fit = computeFlowFitScale(964, 566, 1920, 560)
  assert.ok(desktop27Fit >= 0.9 && desktop27Fit <= 1.2, `27-inch standard fit must never inflate past 1.2x, got ${desktop27Fit}`)

  const desktop27ExpandedFit = computeFlowFitScale(964, 566, 1920, 860, { maxFitScale: 1.35 })
  assert.equal(desktop27ExpandedFit, 1.35, 'expanded 27-inch fit caps cleanly at maxFitScale instead of bloating 2x+')

  const largePool27Fit = computeFlowFitScale(1408, 918, 1760, 560)
  assert.ok(largePool27Fit >= 0.55 && largePool27Fit <= 0.65, `31-flow 3-col pool fits completely on 27-inch viewport, got ${largePool27Fit}`)

  // 3. Adaptive multi-column Worker Pool with 31 tasks: ZERO lost flows, all coords inside viewBox.
  const nowMs = 1_760_000_000_000
  const makeTasks = count => Array.from({ length: count }, (_, idx) => ({
    id: `t${idx + 1}`,
    subject: `Implement flow segment ${idx + 1}`,
    status: idx < 2 ? 'in_progress' : (idx < 10 ? 'completed' : (idx === 10 ? 'failed' : 'pending')),
    mode: idx % 3 === 0 ? 'readonly' : 'worktree',
    milestoneId: idx < 12 ? 'M1' : 'M2',
    blockedBy: idx > 0 && idx % 5 === 0 ? [`t${idx}`] : [],
    workerName: idx < 10 ? `w${(idx % 4) + 1}` : undefined,
    childId: idx < 2 ? `child-t${idx + 1}` : undefined,
    integrationStatus: idx < 8 ? 'integrated' : undefined,
    startedAt: nowMs - (idx + 1) * 30_000,
    finishedAt: idx >= 2 && idx < 10 ? nowMs - idx * 10_000 : undefined,
  }))

  const mission31 = {
    id: 'm-31-flows',
    title: 'Large Multi-Agent Mission',
    objective: 'Verify zero lost flows with 31 tasks',
    phase: 'executing',
    approved: true,
    maxWorkers: 4,
    runningWorkers: 2,
    tasks: makeTasks(31),
    milestones: [
      { id: 'M1', title: 'Core', status: 'active', total: 12, completed: 8 },
      { id: 'M2', title: 'Expansion', status: 'pending', total: 19, completed: 0 },
    ],
    validationContract: [{ id: 'A1', description: 'All flows visible', milestoneId: 'M1', status: 'pending' }],
    activeJobs: [],
  }
  const live31 = {
    ok: true,
    timestamp: nowMs,
    activeJobs: [
      { runId: 'run-t1', role: 'worker', taskId: 't1', childId: 'child-t1', name: 'w1', state: 'running', startedAt: nowMs - 30_000 },
      { runId: 'run-t2', role: 'worker', taskId: 't2', childId: 'child-t2', name: 'w2', state: 'running', startedAt: nowMs - 20_000 },
    ],
    recentEvents: [
      { id: 'ev-row2', at: nowMs - 1_500, kind: 'dispatch', from: 'lead', to: 't5', taskId: 't5', label: 'Dispatched t5', status: 'active' },
    ],
  }

  const full31 = buildMissionTopologyModel(mission31, live31, nowMs)
  assert.equal(full31.totalTaskCount, 31)
  assert.equal(full31.shownTaskCount, 31, 'default topology must show ALL 31 tasks with zero silent truncation')
  assert.equal(full31.hiddenTaskCount, 0)
  assert.equal(full31.col2SubCols, 3, '31 tasks should lay out in 3-column widescreen Worker Pool')
  assert.ok(full31.poolFrame && full31.poolFrame.count === 31 && full31.poolFrame.rows === 11)
  // Verify every node + 3px halo fits strictly inside [0..width, 0..height].
  for (const node of full31.nodes) {
    assert.ok(node.x - 3 >= 0, `node ${node.id} left halo clipped`)
    assert.ok(node.y - 3 >= 0, `node ${node.id} top halo clipped`)
    assert.ok(node.x + node.w + 3 <= full31.width, `node ${node.id} right halo clipped (${node.x + node.w + 3} > ${full31.width})`)
    assert.ok(node.y + node.h + 3 <= full31.height, `node ${node.id} bottom halo clipped (${node.y + node.h + 3} > ${full31.height})`)
  }
  // Live event on t5 should pulse its pool dispatch row conduit.
  assert.ok(full31.edges.some(e => Array.isArray(e.taskIds) && e.taskIds.includes('t5') && e.pulsing === true))

  // 12 tasks -> 2-column pool; 40 tasks -> 4-column pool.
  const model12 = buildMissionTopologyModel({ ...mission31, tasks: makeTasks(12) }, live31, nowMs)
  assert.equal(model12.col2SubCols, 2)
  assert.equal(model12.shownTaskCount, 12)
  const model40 = buildMissionTopologyModel({ ...mission31, tasks: makeTasks(40) }, live31, nowMs)
  assert.equal(model40.col2SubCols, 4)
  assert.equal(model40.shownTaskCount, 40)

  // Compact mode caps to 6 priority flows in 1-column direct Bezier mode.
  const compact31 = buildMissionTopologyModel(mission31, live31, nowMs, { compact: true })
  assert.equal(compact31.shownTaskCount, 6)
  assert.equal(compact31.hiddenTaskCount, 25)
  assert.equal(compact31.col2SubCols, 1)
  assert.equal(compact31.poolFrame, null)

  // 4. Interactive Topology zoom, Fit, 100%, Expand, keyboard shortcuts, and All/Compact toggle.
  const mission15 = { ...mission31, tasks: makeTasks(15) }
  const topoView = mount(MissionTopologyGraph, {
    mission: mission15,
    liveActivity: live31,
    t,
  })
  assert.equal(findAll(topoView.tree, n => n.props?.['data-mission-flow-zoom-controls'] === 'topology').length, 1)
  assert.equal(findAll(topoView.tree, n => n.props?.['data-mission-topo-pool-frame'] === '15').length, 1)
  const allButtons = findAll(topoView.tree, n => n.type === 'button')
  assert.ok(allButtons.length > 0 && allButtons.every(b => b.props.type === 'button'), 'every button must set type="button"')

  const getZoomValue = view => Number(findAll(view.tree, n => n.props?.['data-mission-flow-zoom-value'] !== undefined)[0]?.props?.['data-mission-flow-zoom-value'])
  const getZoomMode = view => findAll(view.tree, n => n.props?.['data-mission-flow-zoom-mode'] !== undefined)[0]?.props?.['data-mission-flow-zoom-mode']
  const getTopoSvg = view => findAll(view.tree, n => n.props?.['data-mission-topology-svg'] !== undefined)[0]

  const initialFitPct = getZoomValue(topoView)
  assert.equal(getZoomMode(topoView), 'fit')
  assert.ok(initialFitPct >= 25 && initialFitPct <= 120)

  // Zoom in (+) switches to manual mode and grows rendered SVG dimensions.
  const beforeSvgW = getTopoSvg(topoView).props.width
  findAll(topoView.tree, n => n.type === 'button' && n.props?.['data-mission-flow-zoom-in'] === 'topology')[0].props.onClick()
  topoView.rerender()
  assert.equal(getZoomMode(topoView), 'manual')
  assert.ok(getZoomValue(topoView) > initialFitPct)
  assert.ok(getTopoSvg(topoView).props.width > beforeSvgW)

  // Reset 100% sets exact 1:1 native model dimensions.
  findAll(topoView.tree, n => n.type === 'button' && n.props?.['data-mission-flow-zoom-reset'] === 'topology')[0].props.onClick()
  topoView.rerender()
  assert.equal(getZoomValue(topoView), 100)
  const expected15 = buildMissionTopologyModel(mission15, live31, nowMs)
  assert.equal(getTopoSvg(topoView).props.width, expected15.width)
  assert.equal(getTopoSvg(topoView).props.height, expected15.height)

  // Zoom out (-) shrinks below 100%.
  findAll(topoView.tree, n => n.type === 'button' && n.props?.['data-mission-flow-zoom-out'] === 'topology')[0].props.onClick()
  topoView.rerender()
  assert.ok(getZoomValue(topoView) < 100)

  // Fit button restores auto-fit mode.
  findAll(topoView.tree, n => n.type === 'button' && n.props?.['data-mission-flow-zoom-fit'] === 'topology')[0].props.onClick()
  topoView.rerender()
  assert.equal(getZoomMode(topoView), 'fit')

  // Expand button toggles tall viewport and raises fit scale.
  const viewportBefore = findAll(topoView.tree, n => n.props?.['data-mission-flow-viewport'] === 'topology')[0]
  assert.equal(viewportBefore.props['data-expanded'], 'false')
  findAll(topoView.tree, n => n.type === 'button' && n.props?.['data-mission-flow-expand'] === 'topology')[0].props.onClick()
  topoView.rerender()
  const viewportAfter = findAll(topoView.tree, n => n.props?.['data-mission-flow-viewport'] === 'topology')[0]
  assert.equal(viewportAfter.props['data-expanded'], 'true')

  // Keyboard shortcuts (+ / 0) work on viewport.
  viewportAfter.props.onKeyDown({ key: '+', preventDefault() {} })
  topoView.rerender()
  assert.equal(getZoomMode(topoView), 'manual')
  findAll(topoView.tree, n => n.props?.['data-mission-flow-viewport'] === 'topology')[0].props.onKeyDown({ key: '0', preventDefault() {} })
  topoView.rerender()
  assert.equal(getZoomMode(topoView), 'fit')

  // All flows / Compact toggle switches between 15-task 2-col pool and 6-task 1-col view.
  const toggleBtn = findAll(topoView.tree, n => n.type === 'button' && n.props?.['data-mission-topo-show-all'] !== undefined)[0]
  assert.equal(toggleBtn.props['data-mission-topo-show-all'], 'all')
  toggleBtn.props.onClick()
  topoView.rerender()
  assert.equal(findAll(topoView.tree, n => n.type === 'button' && n.props?.['data-mission-topo-show-all'] === 'compact').length, 1)
  assert.equal(getTopoSvg(topoView).props['data-mission-topo-pool-cols'], '1')
  findAll(topoView.tree, n => n.type === 'button' && n.props?.['data-mission-topo-show-all'] === 'compact')[0].props.onClick()
  topoView.rerender()
  assert.equal(getTopoSvg(topoView).props['data-mission-topo-pool-cols'], '2')
  topoView.unmount()

  // 5. MissionDagGraph exposes matching FlowViewport zoom controls while preserving node selection.
  const pickedDagTasks = []
  const dagView = mount(MissionDagGraph, {
    tasks: mission15.tasks,
    milestones: mission15.milestones,
    onSelectTask: id => pickedDagTasks.push(id),
    t,
  })
  assert.equal(findAll(dagView.tree, n => n.props?.['data-mission-flow-zoom-controls'] === 'dag').length, 1)
  assert.equal(getZoomMode(dagView), 'fit')
  findAll(dagView.tree, n => n.type === 'button' && n.props?.['data-mission-flow-zoom-reset'] === 'dag')[0].props.onClick()
  dagView.rerender()
  assert.equal(getZoomValue(dagView), 100)
  const dagNode = findAll(dagView.tree, n => n.props?.['data-mission-dag-node'] === 't3')[0]
  assert.ok(dagNode)
  dagNode.props.onClick()
  assert.equal(pickedDagTasks.at(-1), 't3')
  dagView.unmount()
})

test('Collapsible long Objective and Header Compact toggle keep Cockpit & Board charts unobstructed', () => {
  const { React, mount } = createReactHarness()
  const { mod } = loadClient(React)
  const { MissionControlView, MissionBoardTab, DICT_EN, DICT_VI } = mod.__internals
  const ctx = createMockCtx()
  assert.deepEqual(Object.keys(DICT_EN).sort(), Object.keys(DICT_VI).sort())

  const longObjective = 'Hãy phân tích toàn bộ codebase hiện có, sau đó đề xuất phương án chi tiết để chuyển chức năng liên quan thành plugin cho dsh, thay thế cách sử dụng mcp hoặc cli call hiện tại và trình bày rõ kiến trúc từng bước.'
  const mission = {
    id: 'm-long-obj',
    title: 'Kiến trúc plugin DSH',
    objective: longObjective,
    phase: 'executing',
    approved: true,
    maxWorkers: 2,
    runningWorkers: 0,
    tasks: [{ id: 't1', subject: 'Analyze', status: 'completed', mode: 'readonly', milestoneId: 'M1' }],
    milestones: [{ id: 'M1', title: 'Core', status: 'validated', total: 1, completed: 1 }],
    validationContract: [],
    activeJobs: [],
  }

  // 1. MissionControlView: long objective starts clamped (1-line), expands/collapses, and header minimize hides objective+stepper while keeping subview tabs.
  const cockpitView = mount(MissionControlView, {
    ctx,
    sessionId: 's-long-obj',
    missionFace: createObservable(mission),
  })
  assert.equal(cockpitView.tree.props['data-mission-cockpit-header-collapsed'], 'false')
  const objTextInit = findAll(cockpitView.tree, n => n.type === 'p' && n.props?.className === 'mp-objective-text')[0]
  assert.ok(objTextInit)
  assert.equal(objTextInit.props['data-clamped'], 'true', 'long objective must default to 1-line clamped')
  assert.equal(objTextInit.props['data-expanded'], 'false')

  const objToggle = findAll(cockpitView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-toggle-objective'] === 'collapsed')[0]
  assert.ok(objToggle)
  assert.equal(objToggle.props.type, 'button')
  objToggle.props.onClick()
  cockpitView.rerender()
  const objTextExp = findAll(cockpitView.tree, n => n.type === 'p' && n.props?.className === 'mp-objective-text')[0]
  assert.equal(objTextExp.props['data-clamped'], 'false')
  assert.equal(objTextExp.props['data-expanded'], 'true')

  // Collapse entire header -> hides objective & stepper, preserves subview tabs for navigation.
  const headerToggle = findAll(cockpitView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-toggle-header'] === 'expanded')[0]
  assert.ok(headerToggle)
  assert.equal(headerToggle.props.type, 'button')
  headerToggle.props.onClick()
  cockpitView.rerender()
  assert.equal(cockpitView.tree.props['data-mission-cockpit-header-collapsed'], 'true')
  assert.equal(findAll(cockpitView.tree, n => n.props?.['data-mission-cockpit-objective'] !== undefined).length, 0)
  assert.equal(findAll(cockpitView.tree, n => n.props?.['data-mission-cockpit-stepper'] !== undefined).length, 0)
  const topoTabWhileCollapsed = findAll(cockpitView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-tab'] === 'topology')[0]
  assert.ok(topoTabWhileCollapsed, 'subview tabs must stay reachable when header is collapsed')
  topoTabWhileCollapsed.props.onClick()
  cockpitView.rerender()
  assert.equal(cockpitView.tree.props['data-mission-cockpit-subview'], 'topology')

  // Expand header back restores objective & stepper.
  const headerExpand = findAll(cockpitView.tree, n => n.type === 'button' && n.props?.['data-mission-cockpit-toggle-header'] === 'collapsed')[0]
  headerExpand.props.onClick()
  cockpitView.rerender()
  assert.equal(cockpitView.tree.props['data-mission-cockpit-header-collapsed'], 'false')
  assert.equal(findAll(cockpitView.tree, n => n.props?.['data-mission-cockpit-stepper'] !== undefined).length, 1)
  cockpitView.unmount()

  // 2. MissionBoardTab: long objective also defaults to 1-line clamped and toggles cleanly.
  const boardView = mount(MissionBoardTab, {
    ctx,
    sessionId: 's-long-obj',
    useProjection: key => (key === 'mission' ? mission : null),
  })
  const boardObjText = findAll(boardView.tree, n => n.type === 'p' && n.props?.className === 'mp-objective-text')[0]
  assert.ok(boardObjText)
  assert.equal(boardObjText.props['data-clamped'], 'true')
  const boardObjBtn = findAll(boardView.tree, n => n.type === 'button' && n.props?.['data-mission-board-toggle-objective'] === 'collapsed')[0]
  assert.ok(boardObjBtn)
  assert.equal(boardObjBtn.props.type, 'button')
  boardObjBtn.props.onClick()
  boardView.rerender()
  assert.equal(findAll(boardView.tree, n => n.type === 'p' && n.props?.className === 'mp-objective-text')[0].props['data-expanded'], 'true')
  boardView.unmount()
})
