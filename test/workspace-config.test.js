import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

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
    assert.equal(ALLOWED_WORKSPACE_OVERRIDE_KEYS.length, 18)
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
