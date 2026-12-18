// Dedicated DSH 0.3.0 compatibility contract tests for @local/dsh-mission-pilot.
// Verifies all 7 upgrade seams (0.2.2-rc.5 -> 0.3.0-rc.x) while preserving 0.2.2 fallback.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  isDuplicateRegistrationError,
  probeHostModuleIdentity,
  registerToolRegistrySafe,
} from '../host-adapter.js'
import {
  computeEffectiveAllowTools,
  discoverCapabilitiesCatalog,
} from '../capabilities.js'
import {
  readSessionModelPolicyInfo,
  readSubagentModelSelectionSetting,
} from '../models.js'
import {
  isEvaluatingToolVisibility,
  quickNeedsFsFallback,
} from '../platform.js'
import {
  MISSION_PLANNING_POLICY,
  MISSION_PROPOSE_PLAN,
  MISSION_WORKER_ESCALATE,
  createConditionalMissionToolRegistry,
  registerMissionTools,
} from '../tools.js'

test('DSH 0.3.0 [P0-1]: package.json engines.dsh and peerDependencies accept both 0.2.2-rc.5 and 0.3.0-rc.x', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.engines?.dsh, '>=0.2.2-rc.5 <0.4.0-0')
  assert.match(pkg.peerDependencies['@deepseek-ai/cordis'], /\^4\.2\.0/)
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-tools'], '>=0.2.2-rc.5 <0.4.0-0')
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-session-store'], '>=0.3.0-rc.1 <0.4.0-0')
  assert.equal(pkg.peerDependenciesMeta['@deepseek-ai/dsh-session-store']?.optional, true)
})

test('DSH 0.3.0 [P0-2a]: ConditionalMissionToolRegistry hides mission_* tools from ordinary chats, isolates Lead vs Worker, and guards re-entrancy', () => {
  const leadAgent = { id: 'lead-1', session: { id: 'lead-1' } }
  const workerAgent = { id: 'worker-1', session: { id: 'worker-1' } }
  const ordinaryAgent = { id: 'chat-1', session: { id: 'chat-1' } }

  let reentrantLiveToolsResult = 'uncalled'
  const mockCtxWithThrowingTools = {
    get(name) {
      if (name === 'tools') {
        return {
          getAll() {
            throw new Error('ToolCompositionError: inclusion cycle must never be reached')
          },
        }
      }
      return undefined
    },
  }

  const registry = createConditionalMissionToolRegistry([
    [{ name: MISSION_PROPOSE_PLAN, description: 'propose' }, ({ agent }) => agent === leadAgent],
    [{ name: MISSION_WORKER_ESCALATE, description: 'escalate' }, ({ agent }) => agent === workerAgent],
    [{ name: 'mission_fs_inspect', description: 'fs' }, ({ agent }) => {
      assert.equal(isEvaluatingToolVisibility(), true)
      reentrantLiveToolsResult = quickNeedsFsFallback(mockCtxWithThrowingTools, { cwd: '/tmp/nonexistent-mp', agent })
      return reentrantLiveToolsResult
    }],
  ])

  // Unscoped view lists all 3 definitions (required by ToolsService.include & restrictable check).
  assert.equal(registry.getAll().length, 3)
  assert.equal(registry.get(MISSION_PROPOSE_PLAN)?.name, MISSION_PROPOSE_PLAN)

  // Ordinary chat session sees ZERO mission_* tools and never triggers inclusion-cycle throw.
  assert.deepEqual(registry.getAll(ordinaryAgent), [])
  assert.equal(registry.get(MISSION_PROPOSE_PLAN, ordinaryAgent), undefined)
  assert.equal(reentrantLiveToolsResult, false)

  // Lead sees only Lead tools; Worker sees only Worker tools.
  assert.deepEqual(registry.getAll(leadAgent).map(t => t.name), [MISSION_PROPOSE_PLAN])
  assert.deepEqual(registry.getAll(workerAgent).map(t => t.name), [MISSION_WORKER_ESCALATE])
})

test('DSH 0.3.0 [P0-2b]: registerMissionTools uses tools.include() on 0.3.0 and survives HMR ToolCompositionError overlap', async () => {
  const included = []
  const listeners = new Set()
  const mockTools030 = {
    include(reg) {
      if (included.length > 0) {
        const err = new Error('tool "mission_propose_plan" has several definitions in the scope that decides it; register or include one definition per name')
        err.code = 'INVALID_TOOL_COMPOSITION'
        throw err
      }
      included.push(reg)
      return () => {
        const idx = included.indexOf(reg)
        if (idx >= 0) included.splice(idx, 1)
        for (const fn of listeners) fn()
      }
    },
    register() {
      throw new Error('0.2.2 tools.register must not be called when 0.3.0 tools.include exists')
    },
    guard: () => () => {},
  }
  assert.equal(
    isDuplicateRegistrationError(Object.assign(new Error('tool "x" has several definitions in the scope'), { code: 'INVALID_TOOL_COMPOSITION' })),
    true,
  )

  const promptEntries = new Map()
  const systemPrompt = {
    section(e) {
      if (promptEntries.has(e.name)) throw new Error(`${e.name} already registered`)
      promptEntries.set(e.name, e)
      return () => { promptEntries.delete(e.name) }
    },
    context(e) {
      if (promptEntries.has(e.name)) throw new Error(`${e.name} already registered`)
      promptEntries.set(e.name, e)
      return () => { promptEntries.delete(e.name) }
    },
  }
  const toolCtx = {
    tools: mockTools030,
    systemPrompt,
    logger: { warn: () => {} },
    on(event, fn) {
      if (event === 'tools/change') {
        listeners.add(fn)
        return () => listeners.delete(fn)
      }
      return () => {}
    },
  }
  const lead = { id: 'lead' }
  const other = { id: 'other' }
  const control = {
    isMissionLead: a => a === lead,
    renderMissionPolicy: () => 'policy',
    renderPromptContext: () => 'state',
    checkToolGuard: () => undefined,
  }

  const disposeA = registerMissionTools(toolCtx, control)
  assert.equal(included.length, 1)
  assert.equal(included[0].getAll().length, 15)
  assert.equal(included[0].getAll(other).length, 0)
  assert.ok(included[0].getAll(lead).some(t => t.name === MISSION_PROPOSE_PLAN))

  // Second overlapping mount during HMR: must not throw, and must reclaim after A unwinds.
  const disposeB = registerMissionTools(toolCtx, control)
  disposeA()
  await new Promise(r => setTimeout(r, 60))
  assert.equal(included.length, 1)
  assert.ok(included[0].get(MISSION_PROPOSE_PLAN, lead))
  disposeB()
  assert.equal(included.length, 0)
})

test('DSH 0.3.0 [P0-2c]: capabilities & catalog discovery work via 0.3.0 tools.getAll() without view()/definitions()', async () => {
  const hostTools030 = {
    getAll(scope) {
      if (!scope) return [{ name: MISSION_PROPOSE_PLAN, description: 'Propose plan' }]
      return [
        { name: 'read', description: 'Read file' },
        { name: 'glob', description: 'Glob files' },
        { name: 'grep', description: 'Grep text' },
        { name: 'apply_patch', description: 'Apply patch' },
        { name: 'bash', description: 'Run bash' },
      ]
    },
  }
  const agent = { id: 'lead', ctx: { get: k => (k === 'tools' ? hostTools030 : undefined) } }
  const ctx = { get: k => (k === 'tools' ? hostTools030 : undefined) }

  // Unmounted aliases like `read_file` or `pwsh` are filtered out so 0.3.0 `tools.restrict({ allow })` never throws.
  const effective = computeEffectiveAllowTools(agent, ['read', 'read_file', 'glob', 'grep', 'pwsh', MISSION_PROPOSE_PLAN], { ctx })
  assert.deepEqual(effective, ['glob', 'grep', MISSION_PROPOSE_PLAN, 'read'])

  const catalog = await discoverCapabilitiesCatalog(ctx, undefined, undefined, { scope: agent, includeSkills: false, includeExperts: false })
  const toolNames = (catalog.toolGroups ?? []).flatMap(g => g.tools ?? [])
  assert.ok(toolNames.includes('read'))
  assert.ok(toolNames.includes('apply_patch'))
})

test('DSH 0.3.0 [P0-3]: probeHostModuleIdentity resolves @deepseek-ai/dsh-session-store when @deepseek-ai/dsh-session is interface-only', async () => {
  const probe = await probeHostModuleIdentity({
    ctx: null,
    resolveInstall: spec => ({
      entry: `/host/node_modules/${spec}/lib/index.js`,
      anchor: '/host',
    }),
    importAnchored: async spec => {
      if (spec === '@deepseek-ai/dsh-scope') {
        return { createScope: () => {}, scopeOf: () => {}, scopeParentOf: () => {} }
      }
      if (spec === '@deepseek-ai/dsh-session') {
        // 0.3.0 interface-only module: no Session constructor, no appendPluginRecord!
        return {}
      }
      if (spec === '@deepseek-ai/dsh-session-store') {
        return { Session: function Session() {}, appendPluginRecord: () => {} }
      }
      throw new Error(`unexpected ${spec}`)
    },
  })
  assert.equal(probe.session.ok, true)
  assert.equal(probe.session.hasAppendPluginRecord, true)
  assert.match(probe.session.entry, /@deepseek-ai\/dsh-session-store/)
})

test('DSH 0.3.0 [P1-2 & P2-2]: subagentModelSelection.allowedRoutes() live policy and working_directory removal in prompt', () => {
  const ctxEnabled = {
    get: name => (name === 'subagentModelSelection'
      ? { allowedRoutes: () => [{ provider: 'openai', model: 'gpt-5' }] }
      : undefined),
  }
  assert.deepEqual(readSubagentModelSelectionSetting(ctxEnabled), {
    enabled: true,
    allowedModels: [{ provider: 'openai', model: 'gpt-5' }],
  })
  assert.deepEqual(readSessionModelPolicyInfo(ctxEnabled, { session: {} }), {
    available: true,
    routes: [{ provider: 'openai', model: 'gpt-5' }],
  })

  const ctxDisabled = {
    get: name => (name === 'subagentModelSelection'
      ? { allowedRoutes: () => undefined }
      : undefined),
  }
  assert.deepEqual(readSubagentModelSelectionSetting(ctxDisabled), {
    enabled: false,
    allowedModels: [],
  })
  assert.deepEqual(readSessionModelPolicyInfo(ctxDisabled, { session: {} }), {
    available: true,
    routes: null,
  })

  // Prompt no longer instructs Lead to call `working_directory()`.
  assert.ok(!MISSION_PLANNING_POLICY.includes('`working_directory()` không đối số'))
  assert.ok(MISSION_PLANNING_POLICY.includes('Current working directory:'))
})
