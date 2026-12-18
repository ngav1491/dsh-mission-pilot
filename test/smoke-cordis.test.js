import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const r = createRequire(import.meta.url)
const hostImport = name => import(pathToFileURL(r.resolve(name, { paths: [process.env.DSH_INSTALL_DIR] })))
const tryHostImport = async name => {
  try {
    return await hostImport(name)
  } catch {
    return null
  }
}

const unwrapPlugin = mod => (mod && (typeof mod.apply === 'function' || typeof mod === 'function') ? mod : (mod?.default ?? mod))
const { Context } = await hostImport('@deepseek-ai/cordis')
const { SystemPrompt } = await hostImport('@deepseek-ai/dsh-system-prompt')
const { ToolsService } = await hostImport('@deepseek-ai/dsh-tools')
const nativeExecutor = unwrapPlugin((await tryHostImport('@deepseek-ai/dsh-tool-registry-native'))
  ?? (await hostImport('@deepseek-ai/dsh-tool-executor-native')))
const sessionStoreMod = (await tryHostImport('@deepseek-ai/dsh-session-store'))
  ?? (await hostImport('@deepseek-ai/dsh-session'))
const SessionStore = sessionStoreMod.SessionStore ?? sessionStoreMod.default
const sessionDataPersistedPlugin = unwrapPlugin(await tryHostImport('@deepseek-ai/dsh-session-data-persisted'))
const persistencePlugin = sessionDataPersistedPlugin
  ? unwrapPlugin(await tryHostImport('@deepseek-ai/dsh-session-persistence-jsonl'))
  : null
const { SessionProjectionRegistry } = await hostImport('@deepseek-ai/dsh-session-projection')

const missionPilot = await import('../index.js')

const leadRoute = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }

test('T-10: real @deepseek-ai/cordis Context smoke test mounts mission-pilot, registers projection/tools/guards, folds live Session events, and disposes cleanly', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'mission-cordis-smoke-'))
  const root = new Context()
  const registeredCommands = []
  const settingsPolicies = []
  const followups = []
  const projectionChanges = []
  let activeGoal = undefined

  try {
    // Mount real DSH host services into the real Cordis Context (0.2.2 + 0.3.0).
    await Promise.all([
      root.plugin(SystemPrompt, {}),
      ...(persistencePlugin ? [root.plugin(persistencePlugin, { root: join(tempHome, 'sessions'), compression: 'none' })] : []),
      ...(sessionDataPersistedPlugin ? [root.plugin(sessionDataPersistedPlugin, {})] : []),
      root.plugin(ToolsService),
      root.plugin(nativeExecutor),
      root.plugin(SessionStore),
      root.plugin(SessionProjectionRegistry),
    ])

    let detachSession = null
    let session
    if (typeof root.sessions.create === 'function') {
      session = root.sessions.create()
    } else {
      session = root.sessions.prepare(await root.sessionData.create('smoke-sess-1', {}), { mode: 'create' })
      detachSession = root.sessions.enter(session)
      root.sessions.announce?.(session)
    }
    const agent = {
      id: session.id,
      session,
      model: { current: () => leadRoute, select: () => {} },
      followup: msg => followups.push(msg),
    }

    // Provide minimal Cordis services required by mission-pilot.
    root.provide('commands')
    root.commands = {
      register(def) {
        registeredCommands.push(def)
        return () => { def.disposed = true }
      },
    }
    root.provide('settings')
    root.settings = {
      configure(policy, owner) {
        settingsPolicies.push({ policy, owner })
        return () => { settingsPolicies.at(-1).disposed = true }
      },
    }
    root.provide('profileContext')
    root.profileContext = { home: tempHome }
    root.provide('agents')
    root.agents = { get: id => (id === session.id ? agent : undefined) }
    root.provide('subagents')
    root.subagents = { rootOf: target => (target === agent ? agent : undefined) }
    root.provide('workingDirectory')
    root.workingDirectory = { get: () => tempHome }
    root.provide('agentTeams')
    root.agentTeams = { isEnabled: () => true, setEnabled: async () => {}, listTasks: () => [] }
    root.provide('llm')
    root.llm = { resolveCallConfig: async route => ({ ...route }), listModels: async () => [] }
    root.provide('goals')
    root.goals = {
      get: () => activeGoal,
      create: (_a, req) => {
        activeGoal = { id: 'g-smoke-1', revision: 1, objective: req.objective, phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: req.maxGoalRounds }
        return { ...activeGoal }
      },
      clear: () => { activeGoal = undefined },
    }

    const unsubscribe = root.sessionProjections.onChanged((s, key, val) => {
      if (s === session && key === 'mission') projectionChanges.push(val)
    })

    // Mount the real mission-pilot plugin into Cordis!
    const pluginFiber = root.plugin(missionPilot, {
      lead: {},
      worker: { ...leadRoute },
      validator: { ...leadRoute },
      workerPool: [{ ...leadRoute, weight: 2 }],
      workerPoolMode: 'priority',
      maxWorkers: 3,
    })
    await pluginFiber

    // 1. Command & settings registration verified.
    assert.equal(registeredCommands.length, 1)
    assert.equal(registeredCommands[0].name, 'mission')
    assert.equal(settingsPolicies.length, 1)
    assert.deepEqual(settingsPolicies[0].policy, { auto: false })

    // 2. Before /mission, session projection 'mission' is null.
    const snapBefore = root.sessionProjections.snapshot(session, ['mission'])
    assert.equal(snapBefore.values.mission, null)

    // 3. Start Mission via real /mission handler -> appends plugin:mission-pilot/state -> live projection updates!
    const startRes = await registeredCommands[0].handler({
      agent,
      rawInput: 'Đánh giá toàn diện hệ thống',
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'smoke-cmd-1',
    })
    assert.equal(startRes.kind, 'success')
    assert.match(startRes.text, /Worker Pool \(priority\): 1 bậc/)
    assert.match(startRes.text, /#1 dsh-opencode-go \/ deepseek-v4\.1-flash \(high\) — weight 2/)
    assert.equal(followups.length, 1)
    assert.equal(followups[0].source?.kind, 'mission-pilot')

    await new Promise(r => setTimeout(r, 30))
    const snapActive = root.sessionProjections.snapshot(session, ['mission'])
    assert.ok(snapActive.values.mission)
    assert.equal(snapActive.values.mission.phase, 'planning')
    assert.equal(snapActive.values.mission.maxWorkers, 3)
    assert.equal(snapActive.values.mission.objective, 'Đánh giá toàn diện hệ thống')
    assert.equal(snapActive.values.mission.runningWorkers, 0)
    assert.equal(snapActive.values.mission.runningValidators, 0)
    assert.equal(snapActive.values.mission.stoppingUnconfirmed, 0)
    assert.ok(projectionChanges.length >= 1)

    // 4. Real ToolsService.checkGuards denies create_goal/update_goal while managed Goal is active!
    assert.equal(root.tools.checkGuards({ name: 'create_goal', agent })?.info?.code, 'MISSION_GOAL_MANAGED')
    assert.equal(root.tools.checkGuards({ name: 'update_goal', agent })?.info?.code, 'MISSION_GOAL_MANAGED')

    // 5. Real SystemPrompt assembles mission:policy (order 9800) & mission:state!
    let assembly
    let visibleTools
    if (typeof root.tools.resolve === 'function') {
      const toolSet = await root.tools.resolve({
        agent,
        modelSelection: leadRoute,
        signal: new AbortController().signal,
      })
      assembly = await root.systemPrompt.assemble({ scope: agent, agent, toolSet })
      visibleTools = assembly.tools
      toolSet.dispose()
    } else {
      visibleTools = root.tools.getAll(agent)
      assembly = await root.systemPrompt.assemble({ scope: agent, agent })
    }
    assert.ok(assembly.sections.some(s => s.name === 'mission:policy'))
    assert.ok(assembly.contexts.some(c => c.name === 'mission:state' && c.text.includes('maxWorkers="3"')))
    assert.deepEqual(
      visibleTools.map(t => t.name).sort(),
      [
        'mission_add_fix_tasks',
        'mission_advise_plan',
        'mission_catalog_search',
        'mission_complete',
        'mission_critic_plan',
        'mission_dispatch',
        'mission_fs_inspect',
        'mission_git_inspect',
        'mission_grant_capabilities',
        'mission_inspect_artifact',
        'mission_integrate',
        'mission_planning_research',
        'mission_propose_plan',
        'mission_validate',
      ],
    )

    // 6. Real Cordis events (`goal/changed`, `subagent/end`, `agent/disposed`) route cleanly to controller!
    root.emit('goal/changed', { agent, change: { operation: 'pause', ref: { id: 'g-smoke-1', revision: 2 } } })
    assert.equal(root.sessionProjections.snapshot(session, ['mission']).values.mission.paused, true)
    root.emit('goal/changed', { agent, change: { operation: 'resume', ref: { id: 'g-smoke-1', revision: 3 } } })
    assert.equal(root.sessionProjections.snapshot(session, ['mission']).values.mission.paused, false)
    root.emit('subagent/end', { id: 'unrelated-child', stopReason: 'completed' })

    // 7. /mission clear resets projection back to null!
    const clearRes = await registeredCommands[0].handler({
      agent,
      rawInput: 'clear',
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'smoke-cmd-2',
    })
    assert.equal(clearRes.kind, 'success')
    const snapCleared = root.sessionProjections.snapshot(session, ['mission'])
    assert.equal(snapCleared.values.mission, null)

    root.emit('agent/disposed', { agent })

    // 8. Dispose plugin fiber cleanly unregisters everything.
    unsubscribe()
    await pluginFiber.dispose()
    try { detachSession?.() } catch { /* ignore */ }
    assert.equal(registeredCommands[0].disposed, true)
    assert.equal(settingsPolicies[0].disposed, true)
    assert.equal(root.tools.checkGuards({ name: 'create_goal', agent }), undefined)
  } finally {
    await root.fiber.dispose()
    rmSync(tempHome, { recursive: true, force: true })
  }
})
