import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const r = createRequire(import.meta.url)
const hostImport = name => import(pathToFileURL(r.resolve(name, { paths: [process.env.DSH_INSTALL_DIR] })))
const { Context } = await hostImport('@deepseek-ai/cordis')
const { SessionStore } = await hostImport('@deepseek-ai/dsh-session')

const {
  ALLOWED_WORKSPACE_OVERRIDE_KEYS,
  WORKSPACE_PROFILES_FILE,
  createWorkspaceConfigStore,
  mergeWorkspaceConfig,
  validateWorkspaceOverrides,
  workspaceProfileKey,
} = await import('../workspace-config.js')

const { apply, WORKSPACE_CONFIG_ROUTE } = await import('../index.js')
const { createController } = await import('../controller.js')
const { clearEnvironmentDoctorCache } = await import('../platform.js')

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' })
  writeFileSync(join(dir, 'README.md'), '# test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' })
}

test('workspace-config.js: validates allowed keys, enforces models.js rules, merges 2-tier Workspace -> Global, and persists only under stateDir', () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-ws-store-'))
  try {
    const stateDir = join(base, 'dsh-storage')
    const projectA = join(base, 'project-a')
    const projectB = join(base, 'project-b')
    mkdirSync(projectA, { recursive: true })
    mkdirSync(projectB, { recursive: true })

    // Disallowed keys & partial routes are rejected
    assert.throws(() => validateWorkspaceOverrides({ workerTimeoutMs: 90_000 }), /not allowed/)
    assert.throws(() => validateWorkspaceOverrides({ unknownKey: true }), /not allowed/)
    assert.throws(() => validateWorkspaceOverrides({ worker: { provider: 'p-only' } }), /requires both provider and model/)
    assert.throws(() => validateWorkspaceOverrides({ maxWorkers: 99 }), /maxWorkers/)
    assert.throws(() => validateWorkspaceOverrides({ fsInspectFallback: 'bogus' }), /fsInspectFallback/)

    // Explicit empty route `{}` is valid (overrides a global role back to inherit Lead)
    const emptyRouteOverride = validateWorkspaceOverrides({ worker: {}, maxWorkers: 4, fsInspectFallback: 'always' })
    assert.deepEqual(emptyRouteOverride, { worker: {}, maxWorkers: 4, fsInspectFallback: 'always' })

    const globalConfig = {
      lead: { provider: 'global-p', model: 'global-lead' },
      worker: { provider: 'global-p', model: 'global-worker' },
      validator: { provider: 'global-p', model: 'global-val' },
      maxWorkers: 2,
      toolIsolation: 'strict',
    }
    const merged = mergeWorkspaceConfig(globalConfig, emptyRouteOverride)
    assert.deepEqual(merged.lead, { provider: 'global-p', model: 'global-lead' })
    assert.deepEqual(merged.worker, {})
    assert.equal(merged.maxWorkers, 4)
    assert.equal(merged.fsInspectFallback, 'always')
    assert.equal(merged.toolIsolation, 'strict')
    // Global config object is never mutated
    assert.deepEqual(globalConfig.worker, { provider: 'global-p', model: 'global-worker' })
    assert.equal(globalConfig.maxWorkers, 2)

    // Store persistence strictly under $DSH_HOME stateDir (Rule R5: zero files written in <repo>)
    const store = createWorkspaceConfigStore(stateDir)
    assert.equal(store.filePath, join(stateDir, WORKSPACE_PROFILES_FILE))

    const initialA = store.getProfile(projectA)
    assert.equal(initialA.hasWorkspaceProfile, false)
    assert.deepEqual(initialA.overrides, {})

    const savedA = store.setProfile(projectA, {
      worker: { provider: 'projA', model: 'fast-a' },
      maxWorkers: 5,
      fsInspectFallback: 'always',
    })
    assert.equal(savedA.hasWorkspaceProfile, true)
    assert.ok(savedA.updatedAt)
    assert.equal(existsSync(join(stateDir, WORKSPACE_PROFILES_FILE)), true)
    assert.equal(existsSync(join(projectA, WORKSPACE_PROFILES_FILE)), false)
    assert.equal(existsSync(join(projectA, '.mission')), false)

    // Project B remains completely unaffected
    const profileB = store.getProfile(projectB)
    assert.equal(profileB.hasWorkspaceProfile, false)
    assert.deepEqual(profileB.overrides, {})

    // Reload from disk verifies durable JSON persistence
    const reloadedStore = createWorkspaceConfigStore(stateDir)
    const reloadedA = reloadedStore.getProfile(projectA)
    assert.equal(reloadedA.hasWorkspaceProfile, true)
    assert.equal(reloadedA.overrides.maxWorkers, 5)
    assert.deepEqual(reloadedA.overrides.worker, { provider: 'projA', model: 'fast-a' })

    // Reset removes project A profile cleanly
    const afterReset = reloadedStore.resetProfile(projectA)
    assert.equal(afterReset.hasWorkspaceProfile, false)
    assert.deepEqual(afterReset.overrides, {})
    const diskDoc = JSON.parse(readFileSync(join(stateDir, WORKSPACE_PROFILES_FILE), 'utf8'))
    assert.equal(Object.keys(diskDoc.profiles).length, 0)

    // Windows key canonicalization is case-insensitive & slash-agnostic
    assert.equal(
      workspaceProfileKey('C:\\Users\\Dev\\MyRepo\\', 'win32'),
      workspaceProfileKey('c:/users/dev/myrepo', 'win32'),
    )
    assert.equal(ALLOWED_WORKSPACE_OVERRIDE_KEYS.length, 29)
    assert.ok(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('planningDepth'))
    assert.ok(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('advisor'))
    assert.ok(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('advisorMode'))
    assert.ok(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('maxAdvisorRounds'))
    assert.ok(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('advisorLenses'))
    assert.ok(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('workerSoftWrapUpLeadMs'))
    assert.ok(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('gateCommands'))
    assert.ok(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('planCritic'))
    assert.ok(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('maxPlanCriticRounds'))
    assert.ok(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('planningMcpGroups'))
    assert.deepEqual(validateWorkspaceOverrides({ planningDepth: 'deep' }), { planningDepth: 'deep' })
    assert.deepEqual(
      validateWorkspaceOverrides({
        planCritic: { provider: 'p', model: 'critic-a' },
        maxPlanCriticRounds: 3,
        planningMcpGroups: ['mcp:my-docs'],
      }),
      {
        planCritic: { provider: 'p', model: 'critic-a' },
        maxPlanCriticRounds: 3,
        planningMcpGroups: ['mcp:my-docs'],
      },
    )
    assert.throws(() => validateWorkspaceOverrides({ planningDepth: 'shallow' }), /planningDepth/)
    assert.throws(() => validateWorkspaceOverrides({ maxPlanCriticRounds: 9 }), /maxPlanCriticRounds/)
    assert.throws(() => validateWorkspaceOverrides({ planningMcpGroups: ['mcp:frida'] }), /Hard-Denylist|sensitive/i)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('POST /api/mission-pilot/workspace-config enforces auth, derives root strictly from sessionId, supports get/set/reset/doctor, and isolates per-project execution', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-ws-route-'))
  try {
    const stateDir = join(base, 'dsh-home')
    const projectA = join(base, 'alpha-app')
    const projectB = join(base, 'beta-app')
    mkdirSync(projectA, { recursive: true })
    mkdirSync(projectB, { recursive: true })
    initGitRepo(projectA)

    const globalLead = { provider: 'global', model: 'lead-1' }
    const globalWorker = { provider: 'global', model: 'worker-1' }
    const projAWorker = { provider: 'alpha', model: 'worker-a' }
    const globalConfig = {
      lead: globalLead,
      worker: globalWorker,
      validator: globalLead,
      maxWorkers: 2,
    }

    const sessionA = { id: 'sess-alpha' }
    const sessionB = { id: 'sess-beta' }
    const agentA = { session: sessionA, options: globalLead, followup() {}, model: { current: () => globalLead, select() {} } }
    const agentB = { session: sessionB, options: globalLead, followup() {}, model: { current: () => globalLead, select() {} } }
    const cwdBySession = new Map([[sessionA, projectA], [sessionB, projectB]])

    const routes = new Map()
    const services = {
      profileContext: { home: stateDir },
      agents: { get: id => (id === 'sess-alpha' ? agentA : (id === 'sess-beta' ? agentB : undefined)) },
      subagents: { rootOf: a => a },
      workingDirectory: { get: s => cwdBySession.get(s) },
      llm: { resolveCallConfig: async r => ({ ...r }) },
      tools: {
        definitions: () => ['read', 'write', 'edit', 'glob', 'grep', 'bash'].map(name => ({ name })),
        register() { return () => {} },
        guard() { return () => {} },
      },
      systemPrompt: { section() { return () => {} }, context() { return () => {} } },
      sessions: {
        list: { getSnapshot: () => ({ byId: { 'sess-alpha': { cwd: projectA }, 'sess-beta': { cwd: projectB } } }) },
        get: id => (id === 'sess-alpha' ? sessionA : (id === 'sess-beta' ? sessionB : undefined)),
      },
      connection: {
        fetch: {
          register(def) {
            routes.set(def.path, def)
            return () => {}
          },
        },
      },
    }

    const effects = []
    const ctx = {
      fiber: {},
      commands: { register() { return () => {} } },
      effect(cb) { const d = cb(); effects.push(d); return d },
      on() { return () => {} },
      inject(deps, cb) {
        if (deps.every(d => services[d])) {
          cb({
            ...services,
            effect(c) { const d = c(); effects.push(d); return d },
            get: k => services[k],
          })
        }
      },
      get: k => services[k],
      logger: { warn() {} },
    }

    clearEnvironmentDoctorCache()
    apply(ctx, globalConfig)
    const wsRoute = routes.get(WORKSPACE_CONFIG_ROUTE)
    assert.ok(wsRoute, 'workspace-config route must be registered')
    assert.deepEqual(wsRoute.methods, ['POST'])

    const callRoute = async body => {
      const resp = await wsRoute.fetch({ json: async () => body })
      return {
        status: resp.status,
        cacheControl: resp.headers.get('cache-control'),
        data: await resp.json(),
      }
    }

    try {
      // 1. Auth & validation checks
      const unknownSession = await callRoute({ action: 'get', sessionId: 'sess-rogue' })
      assert.equal(unknownSession.status, 403)
      assert.equal(unknownSession.cacheControl, 'no-store')

      const missingSession = await callRoute({ action: 'get' })
      assert.equal(missingSession.status, 400)

      const badAction = await callRoute({ action: 'delete', sessionId: 'sess-alpha' })
      assert.equal(badAction.status, 400)

      // 2. GET initial state (ignores spoofed client workspaceRoot/cwd!)
      const getInit = await callRoute({
        action: 'get',
        sessionId: 'sess-alpha',
        workspaceRoot: '/etc/passwd',
        cwd: '/etc',
      })
      assert.equal(getInit.status, 200)
      assert.equal(getInit.cacheControl, 'no-store')
      assert.equal(getInit.data.ok, true)
      assert.equal(getInit.data.sessionId, 'sess-alpha')
      assert.equal(getInit.data.workspaceRoot, projectA)
      assert.equal(getInit.data.workspaceName, 'alpha-app')
      assert.equal(getInit.data.hasWorkspaceProfile, false)
      assert.equal(getInit.data.updatedAt, null)
      assert.equal(getInit.data.globalConfig.maxWorkers, 2)
      assert.deepEqual(getInit.data.workspaceOverrides, {})
      assert.equal(getInit.data.effectiveConfig.maxWorkers, 2)
      assert.equal(getInit.data.environment.gitState, 'ready')
      assert.equal(getInit.data.environment.fsFallbackActive, false)
      assert.ok(Array.isArray(getInit.data.environment.checks))

      // 3. SET invalid override -> 400
      const setBad = await callRoute({
        action: 'set',
        sessionId: 'sess-alpha',
        overrides: { workerTimeoutMs: 60_000 },
      })
      assert.equal(setBad.status, 400)

      // 4. SET valid per-project overrides for alpha-app
      const setOk = await callRoute({
        action: 'set',
        sessionId: 'sess-alpha',
        overrides: {
          worker: projAWorker,
          maxWorkers: 5,
          fsInspectFallback: 'always',
        },
      })
      assert.equal(setOk.status, 200)
      assert.equal(setOk.data.hasWorkspaceProfile, true)
      assert.ok(setOk.data.updatedAt)
      assert.deepEqual(setOk.data.effectiveConfig.worker, projAWorker)
      assert.equal(setOk.data.effectiveConfig.maxWorkers, 5)
      assert.equal(setOk.data.effectiveConfig.fsInspectFallback, 'always')
      assert.equal(setOk.data.environment.fsFallbackActive, true)
      assert.equal(setOk.data.globalConfig.maxWorkers, 2)

      // 5. Project B (beta-app, non-Git) stays completely isolated with Global Defaults!
      const getBeta = await callRoute({ action: 'get', sessionId: 'sess-beta' })
      assert.equal(getBeta.status, 200)
      assert.equal(getBeta.data.workspaceRoot, projectB)
      assert.equal(getBeta.data.hasWorkspaceProfile, false)
      assert.deepEqual(getBeta.data.effectiveConfig.worker, globalWorker)
      assert.equal(getBeta.data.effectiveConfig.maxWorkers, 2)
      assert.equal(getBeta.data.environment.gitState, 'no_git')

      // 6. DOCTOR action with force: true refreshes diagnostics
      const doctorRes = await callRoute({ action: 'doctor', sessionId: 'sess-alpha', force: true })
      assert.equal(doctorRes.status, 200)
      assert.equal(doctorRes.data.ok, true)
      assert.equal(doctorRes.data.environment.gitState, 'ready')

      // 7. Verify controller runtime resolution picks up alpha-app overrides immediately without touching beta-app!
      const dispatched = []
      let releaseHeldChild = null
      const worktreeDir = join(base, 'temp-worktree-t1')
      mkdirSync(worktreeDir, { recursive: true })
      const runtimeControl = createController(ctx, globalConfig, {
        stateDir: join(stateDir, 'storages', 'mission-pilot'),
        wakeBatchMs: 0,
        ensureWorktree: async () => ({
          cwd: worktreeDir,
          worktreeTop: worktreeDir,
          branch: 'mission/t1',
          headSha: 'abc1234',
        }),
        dispatch: async (_ctx, _inv, spec) => {
          dispatched.push({ cwd: spec.cwd, route: spec.route, childId: spec.childId, name: spec.name })
          return {
            name: spec.name,
            childId: spec.childId,
            result: new Promise(resolve => {
              releaseHeldChild = () => resolve({ stopReason: 'completed', output: [] })
            }),
            dispose: async () => {},
          }
        },
      })
      runtimeControl.markGuardInstalled()
      try {
        assert.equal(runtimeControl.safeConfigSnapshot(agentA).maxWorkers, 5)
        assert.deepEqual(runtimeControl.safeConfigSnapshot(agentA).worker, projAWorker)
        assert.equal(runtimeControl.safeConfigSnapshot(agentB).maxWorkers, 2)
        assert.deepEqual(runtimeControl.safeConfigSnapshot(agentB).worker, globalWorker)

        const modelsA = await runtimeControl.handler({
          agent: agentA,
          rawInput: 'models',
          attachments: [],
          signal: new AbortController().signal,
          commandId: 'm-a',
        })
        assert.equal(modelsA.kind, 'success')
        assert.match(modelsA.text, /alpha \/ worker-a/)
        assert.match(modelsA.text, /maxWorkers: 5/)

        const modelsB = await runtimeControl.handler({
          agent: agentB,
          rawInput: 'models',
          attachments: [],
          signal: new AbortController().signal,
          commandId: 'm-b',
        })
        assert.equal(modelsB.kind, 'success')
        assert.match(modelsB.text, /global \/ worker-1/)
        assert.match(modelsB.text, /maxWorkers: 2/)

        // Start & dispatch a worktree worker on alpha-app: verify route AND verify child agent
        // running inside an external worktree cwd still inherits alpha-app workspace overrides & doctor!
        await runtimeControl.handler({
          agent: agentA,
          rawInput: 'Check alpha',
          attachments: [],
          signal: new AbortController().signal,
          commandId: 's-a',
        })
        const planA = runtimeControl.getPlan(agentA)
        planA.approved = true
        planA.phase = 'executing'
        planA.tasks = [{
          id: 't1', subject: 'Implement in worktree', description: 'Check', mode: 'worktree',
          writeScopes: ['src/'], blockedBy: [], status: 'pending', attempts: 0, milestoneId: 'M1', assertionIds: [],
        }]
        await runtimeControl.dispatchTasks(agentA, {})
        assert.equal(dispatched.length, 1)
        assert.deepEqual(dispatched[0].route, projAWorker)

        const worktreeChildAgent = {
          id: dispatched[0].childId,
          name: dispatched[0].name,
          session: { id: dispatched[0].childId, cwd: worktreeDir },
          cwd: worktreeDir,
        }
        assert.equal(runtimeControl.safeConfigSnapshot(worktreeChildAgent).maxWorkers, 5)
        assert.equal(runtimeControl.safeConfigSnapshot(worktreeChildAgent).fsInspectFallback, 'always')
        assert.equal(runtimeControl.isFsInspectActiveFor(worktreeChildAgent), true)
        assert.equal(runtimeControl.shouldAdmitFsInspect(worktreeChildAgent), true)

        releaseHeldChild?.()
        await new Promise(r => setImmediate(r))
      } finally {
        releaseHeldChild?.()
        await runtimeControl.dispose()
      }

      // 8. RESET alpha-app back to Global Defaults
      const resetRes = await callRoute({ action: 'reset', sessionId: 'sess-alpha' })
      assert.equal(resetRes.status, 200)
      assert.equal(resetRes.data.hasWorkspaceProfile, false)
      assert.deepEqual(resetRes.data.workspaceOverrides, {})
      assert.deepEqual(resetRes.data.effectiveConfig.worker, globalWorker)
      assert.equal(resetRes.data.effectiveConfig.maxWorkers, 2)
    } finally {
      for (const d of effects.reverse()) await d?.()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('0.4.5 resolveSessionWorkspaceRoot & workspace-config route handle real DSH Host session.header.cwd, sessionPersistence.stat, workspaceRegistry, defaultDirectory, and strictly reject client paths', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-ws-dsh-host-'))
  try {
    const stateDir = join(base, 'dsh-home')
    const dirAgent = join(base, 'agent-header-app')
    const dirSession = join(base, 'session-header-app')
    const dirPersisted = join(base, 'persisted-app')
    const dirWsById = join(base, 'ws-by-id-app')
    const dirWsOwner = join(base, 'ws-owner-app')
    const dirDefault = join(base, 'default-dir-app')
    for (const d of [dirAgent, dirSession, dirPersisted, dirWsById, dirWsOwner, dirDefault]) {
      mkdirSync(d, { recursive: true })
    }

    const liveAgentOnlyHeader = { id: 'sess-agent-hdr', session: { id: 'sess-agent-hdr', header: { cwd: dirAgent } } }
    const liveSessionOnlyHeader = { id: 'sess-live-hdr', header: { cwd: dirSession } }
    const liveSessionNoCwd = { id: 'sess-no-cwd', header: {} }
    const liveSessionBlankWithDefault = { id: 'sess-blank-live', header: {} }

    const workspaces = new Map([
      ['ws-uuid-1', { id: 'ws-uuid-1', path: dirWsById, sessionIds: [] }],
      ['ws-uuid-2', { id: 'ws-uuid-2', record: { path: dirWsOwner }, sessionIds: ['sess-ws-owned'] }],
    ])

    const routes = new Map()
    let currentWorkspaces = workspaces
    const services = {
      profileContext: { home: stateDir },
      agents: {
        get: id => (id === 'sess-agent-hdr' ? liveAgentOnlyHeader : undefined),
      },
      subagents: { rootOf: a => a },
      workingDirectory: {
        defaultDirectory: dirDefault,
        // Mirrors real DSH WorkingDirectory.get(): falls back to defaultDirectory when session has no cwd!
        get: session => {
          if (session?.header?.cwd) return session.header.cwd
          return dirDefault
        },
      },
      sessionPersistence: {
        stat: async id => {
          if (id === 'sess-persisted') return { header: { id, version: 4, cwd: dirPersisted, isSeeded: false } }
          if (id === 'sess-persisted-no-cwd') return { header: { id, version: 4, isSeeded: false } }
          return undefined
        },
      },
      workspaceRegistry: {
        get: id => currentWorkspaces.get(id),
        list: () => [...currentWorkspaces.values()],
      },
      // Real DSH Host SessionStore exposes `list(): Session[]` (method, NOT `.getSnapshot().byId`)!
      sessions: {
        get: id => {
          if (id === 'sess-live-hdr') return liveSessionOnlyHeader
          if (id === 'sess-no-cwd') return liveSessionNoCwd
          if (id === 'sess-blank-live') return liveSessionBlankWithDefault
          return undefined
        },
        list: () => [liveSessionOnlyHeader, liveSessionNoCwd, liveSessionBlankWithDefault],
      },
      tools: {
        definitions: () => ['read', 'glob', 'grep'].map(name => ({ name })),
        register() { return () => {} },
        guard() { return () => {} },
      },
      systemPrompt: { section() { return () => {} }, context() { return () => {} } },
      connection: {
        fetch: {
          register(def) {
            routes.set(def.path, def)
            return () => {}
          },
        },
      },
    }

    const effects = []
    const ctx = {
      fiber: {},
      commands: { register() { return () => {} } },
      effect(cb) { const d = cb(); effects.push(d); return d },
      on() { return () => {} },
      inject(deps, cb) {
        if (deps.every(d => services[d])) {
          cb({
            ...services,
            effect(c) { const d = c(); effects.push(d); return d },
            get: k => services[k],
          })
        }
      },
      get: k => services[k],
      logger: { warn() {} },
    }

    clearEnvironmentDoctorCache()
    apply(ctx, { maxWorkers: 2, planningDepth: 'auto' })
    const wsRoute = routes.get(WORKSPACE_CONFIG_ROUTE)
    assert.ok(wsRoute, 'workspace-config route must be registered on real DSH services')

    const callRoute = async body => {
      const resp = await wsRoute.fetch({ json: async () => body })
      return { status: resp.status, data: await resp.json() }
    }

    try {
      // (a) liveAgent.session.header.cwd
      const rAgent = await callRoute({ action: 'get', sessionId: 'sess-agent-hdr' })
      assert.equal(rAgent.status, 200)
      assert.equal(rAgent.data.workspaceRoot, dirAgent)

      // (b) liveSession.header.cwd (with real DSH `sessions.list()` method)
      const rLive = await callRoute({ action: 'get', sessionId: 'sess-live-hdr' })
      assert.equal(rLive.status, 200)
      assert.equal(rLive.data.workspaceRoot, dirSession)

      // (d) Idle / unopened persisted session via `await sessionPersistence.stat(sessionId)`
      const rPersisted = await callRoute({ action: 'get', sessionId: 'sess-persisted' })
      assert.equal(rPersisted.status, 200)
      assert.equal(rPersisted.data.workspaceRoot, dirPersisted)

      // (e1) Brand-new blank session passing DSH `workspaceId` -> resolved strictly via workspaceRegistry.get()
      const rWsId = await callRoute({
        action: 'get',
        sessionId: 'sess-brand-new-unpersisted',
        workspaceId: 'ws-uuid-1',
        workspaceRoot: '/etc/passwd',
        cwd: '/tmp',
      })
      assert.equal(rWsId.status, 200)
      assert.equal(rWsId.data.workspaceRoot, dirWsById)

      // (e1b) Brand-new live session with no header.cwd where wdSvc.get() returns defaultDirectory:
      // explicit `workspaceId` MUST resolve to ws-uuid-1 instead of being preempted by defaultDirectory!
      const rBlankWithWsId = await callRoute({
        action: 'get',
        sessionId: 'sess-blank-live',
        workspaceId: 'ws-uuid-1',
      })
      assert.equal(rBlankWithWsId.status, 200)
      assert.equal(rBlankWithWsId.data.workspaceRoot, dirWsById)

      // (e1c) workspaceId-only request (blank composer before sessionId exists)
      const rWsIdOnly = await callRoute({ action: 'get', workspaceId: 'ws-uuid-1' })
      assert.equal(rWsIdOnly.status, 200)
      assert.equal(rWsIdOnly.data.workspaceRoot, dirWsById)

      // (e2) Session owned by a workspace via `workspaceRegistry.list()` (`sessionIds` + `.record.path`)
      const rWsOwned = await callRoute({ action: 'get', sessionId: 'sess-ws-owned' })
      assert.equal(rWsOwned.status, 200)
      assert.equal(rWsOwned.data.workspaceRoot, dirWsOwner)

      // (g1) Known persisted session without recorded cwd -> falls back safely to `wdSvc.defaultDirectory`
      const rPersistedDefault = await callRoute({ action: 'get', sessionId: 'sess-persisted-no-cwd' })
      assert.equal(rPersistedDefault.status, 200)
      assert.equal(rPersistedDefault.data.workspaceRoot, dirDefault)

      // Security: unknown session + spoofed filesystem path in workspaceId/workspaceRoot/cwd with 2 workspaces -> 404 no-workspace!
      const rSpoofed = await callRoute({
        action: 'get',
        sessionId: 'sess-totally-unknown',
        workspaceId: dirAgent,
        workspaceRoot: dirAgent,
        cwd: dirAgent,
      })
      assert.equal(rSpoofed.status, 404)
      assert.equal(rSpoofed.data.ok, false)
      assert.equal(rSpoofed.data.error.code, 'mission-workspace-config/no-workspace')

      // (g2) Brand-new blank session with no workspaceId on a single-workspace Host -> safely resolves that single workspace
      currentWorkspaces = new Map([['ws-only', { id: 'ws-only', path: dirWsById, sessionIds: [] }]])
      const rSingleWs = await callRoute({ action: 'get', sessionId: 'sess-blank-single-ws' })
      assert.equal(rSingleWs.status, 200)
      assert.equal(rSingleWs.data.workspaceRoot, dirWsById)

      // Persist per-project `planningDepth: 'deep'` override through the route and read it back cleanly
      const rSetDepth = await callRoute({
        action: 'set',
        sessionId: 'sess-persisted',
        overrides: { planningDepth: 'deep' },
      })
      assert.equal(rSetDepth.status, 200)
      assert.equal(rSetDepth.data.hasWorkspaceProfile, true)
      assert.equal(rSetDepth.data.workspaceOverrides.planningDepth, 'deep')
      assert.equal(rSetDepth.data.effectiveConfig.planningDepth, 'deep')
      assert.equal(rSetDepth.data.globalConfig.planningDepth, 'auto')

      // Snapshot-store `knownSessions()` + brand-new blank session with valid workspaceId bypasses spurious 403,
      // while spoofed workspaceId STILL fails closed with 403!
      services.sessions.get = () => undefined
      services.sessions.list = { getSnapshot: () => ({ byId: { 'sess-known': { cwd: dirSession } } }) }
      const rBlankValidWs = await callRoute({
        action: 'get',
        sessionId: 'sess-brand-new-blank',
        workspaceId: 'ws-only',
      })
      assert.equal(rBlankValidWs.status, 200)
      assert.equal(rBlankValidWs.data.workspaceRoot, dirWsById)

      const rBlankSpoofWs = await callRoute({
        action: 'get',
        sessionId: 'sess-brand-new-blank',
        workspaceId: '/etc/passwd',
      })
      assert.equal(rBlankSpoofWs.status, 403)
      assert.equal(rBlankSpoofWs.data.error.code, 'mission-workspace-config/session')

      // Crash-safety: if WorkspaceRegistry.get/list throws before startup completes, route fails closed cleanly (403, never unhandled 500)
      const origWsGet = services.workspaceRegistry.get
      const origWsList = services.workspaceRegistry.list
      services.workspaceRegistry.get = () => { throw new Error('workspace registry not initialized') }
      services.workspaceRegistry.list = () => { throw new Error('workspace registry not initialized') }
      try {
        const rNotReady = await callRoute({
          action: 'get',
          sessionId: 'sess-brand-new-blank',
          workspaceId: 'ws-only',
        })
        assert.equal(rNotReady.status, 403)
        assert.equal(rNotReady.data.error.code, 'mission-workspace-config/session')
      } finally {
        services.workspaceRegistry.get = origWsGet
        services.workspaceRegistry.list = origWsList
      }
    } finally {
      for (const d of effects.reverse()) await d?.()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('0.4.6 real Cordis Context enforces inject boundaries: POST /api/mission-pilot/workspace-config succeeds without "without inject" error', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-ws-real-cordis-'))
  const root = new Context()
  try {
    const projectDir = join(base, 'real-project')
    const homeDir = join(base, 'dsh-home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    await root.plugin(SessionStore)
    const session = root.sessions.create('sess-real-cordis-1', { meta: { cwd: projectDir } })

    // Register real uninjected services on `root` (mirroring DSH Host):
    // reading them as `connectionCtx.workspaceRegistry` or `routeCtx.workingDirectory`
    // directly would throw `cannot get property "..." without inject`.
    root.provide('commands')
    root.commands = { register: () => () => {} }
    root.provide('profileContext')
    root.profileContext = { home: homeDir }
    root.provide('workspaceRegistry')
    root.workspaceRegistry = {
      get: id => (id === 'ws-real-1' ? { id: 'ws-real-1', path: projectDir, sessionIds: [session.id] } : undefined),
      list: () => [{ id: 'ws-real-1', path: projectDir, sessionIds: [session.id] }],
    }
    root.provide('workingDirectory')
    root.workingDirectory = {
      defaultDirectory: projectDir,
      get: s => s?.header?.cwd ?? projectDir,
    }

    const routes = new Map()
    root.provide('connection')
    root.connection = {
      fetch: {
        register(def) {
          routes.set(def.path, def)
          return () => { routes.delete(def.path) }
        },
      },
    }

    clearEnvironmentDoctorCache()
    const pluginFiber = root.plugin({ name: 'mission-pilot-test', apply }, { maxWorkers: 2 })
    await pluginFiber

    const wsRoute = routes.get(WORKSPACE_CONFIG_ROUTE)
    assert.ok(wsRoute, 'workspace-config route must register under real Cordis Context')

    const callRoute = async body => {
      const resp = await wsRoute.fetch(new Request(`http://127.0.0.1${WORKSPACE_CONFIG_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
      return { status: resp.status, data: await resp.json() }
    }

    const rGet = await callRoute({ action: 'get', sessionId: session.id, workspaceId: 'ws-real-1' })
    assert.equal(rGet.status, 200)
    assert.equal(rGet.data.ok, true)
    assert.equal(rGet.data.workspaceRoot, projectDir)

    const rSet = await callRoute({
      action: 'set',
      sessionId: session.id,
      workspaceId: 'ws-real-1',
      overrides: {
        lead: { provider: 'codex', model: 'gpt-6.2-astra', reasoningEffort: 'medium' },
        planningDepth: 'deep',
      },
    })
    assert.equal(rSet.status, 200)
    assert.equal(rSet.data.ok, true)
    assert.equal(rSet.data.effectiveConfig.lead.model, 'gpt-6.2-astra')
    assert.equal(rSet.data.effectiveConfig.planningDepth, 'deep')
  } finally {
    await root.fiber.dispose().catch(() => {})
    rmSync(base, { recursive: true, force: true })
  }
})
