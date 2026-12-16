import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { importHostModule } = await import('../schema.js')
const { Context } = await importHostModule('@deepseek-ai/cordis')
const { default: ToolsService, defineTool } = await importHostModule('@deepseek-ai/dsh-tools')
const nativeExecutor = await importHostModule('@deepseek-ai/dsh-tool-executor-native')
const { default: SystemPrompt, renderPrompt } = await importHostModule('@deepseek-ai/dsh-system-prompt')
const { createScope } = await importHostModule('@deepseek-ai/dsh-scope')

const {
  Config,
  inspectConfig,
  normalizeConfig,
  DEFAULT_TOOL_ISOLATION,
  DEFAULT_LEAD_AUTO_APPROVE_SENSITIVE,
  DEFAULT_CAPABILITY_CURATOR,
  DEFAULT_REPO_MIRROR_MODE,
  DEFAULT_REPO_MIRROR_MAX_KEEP,
} = await import('../models.js')
const {
  HARD_DENYLIST,
  SENSITIVE_GROUPS,
  MNEMON_CORE_TOOLS,
  MNEMON_READ_TOOLS,
  applyAgentIsolation,
  buildRepoFingerprint,
  buildRoleAllowlist,
  classifyToolGroup,
  computeCapabilitiesSummary,
  discoverCapabilitiesCatalog,
  isHardDeniedTool,
  isSensitiveGroup,
  isSensitiveTool,
  loadApprovedSkills,
  lookupAgencyExpert,
  resolveAgencyPersona,
  sanitizePersonaPrompt,
  shouldKeepPromptSection,
} = await import('../capabilities.js')
const { searchCapabilitiesCatalog } = await import('../curator.js')
const {
  ensureGitInfoExclude,
  pruneRepoMirrorDirs,
  syncRepoMirror,
} = await import('../repo-mirror.js')
const {
  SCHEMA_VERSION,
  hydratePlan,
  migrateSnapshot,
  serializePlan,
} = await import('../state.js')
const { buildMissionWireView } = await import('../projection.js')
const {
  DISPOSABLE_IGNORED_DIRS,
  isDisposableIgnoredPath,
} = await import('../worktree.js')
const {
  checkMissionLeadTool,
  checkPlanningTool,
  checkReadonlyTool,
  checkRuntimeProtectedTool,
  checkUserTestingTool,
} = await import('../guard.js')
const { apply, createController, missionProjectionDefinition } = await import('../index.js')
const { APPROVE_LABEL, REVIEW_QUESTION_ID } = await import('../plan-review.js')

const leadRoute = { provider: 'p', model: 'lead-m' }
const workerRouteA = { provider: 'p', model: 'worker-a' }
const workerRouteB = { provider: 'p', model: 'worker-b' }

function makeDummyTool(name, description = `Tool ${name}`, extraParamCount = 1) {
  const parameters = {}
  for (let i = 0; i < extraParamCount; i++) {
    parameters[`arg_${i}`] = { type: 'string', description: `Parameter ${i} for ${name}` }
  }
  return defineTool({
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false },
      render: () => [{ type: 'text', text: 'ok' }],
    },
    async execute() { return { ok: true } },
  })
}

function makeTempDir(prefix = 'mission-042-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# test repo\n')
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

// ---------------------------------------------------------------------------
// 1. Settings (models.js)
// ---------------------------------------------------------------------------

test('0.4.2 settings validate defaults, enums, and bounds in Config, inspectConfig, normalizeConfig', () => {
  const defaults = normalizeConfig(Config({}))
  assert.equal(defaults.toolIsolation, DEFAULT_TOOL_ISOLATION)
  assert.equal(defaults.toolIsolation, 'strict')
  assert.equal(defaults.leadAutoApproveSensitive, DEFAULT_LEAD_AUTO_APPROVE_SENSITIVE)
  assert.equal(defaults.leadAutoApproveSensitive, false)
  assert.equal(defaults.capabilityCurator, DEFAULT_CAPABILITY_CURATOR)
  assert.equal(defaults.capabilityCurator, 'auto')
  assert.equal(defaults.repoMirrorMode, DEFAULT_REPO_MIRROR_MODE)
  assert.equal(defaults.repoMirrorMode, 'on-approve')
  assert.equal(defaults.repoMirrorMaxKeep, DEFAULT_REPO_MIRROR_MAX_KEEP)
  assert.equal(defaults.repoMirrorMaxKeep, 10)

  const custom = normalizeConfig(Config({
    toolIsolation: 'workers-only',
    leadAutoApproveSensitive: true,
    capabilityCurator: 'always',
    repoMirrorMode: 'on-seal',
    repoMirrorMaxKeep: 25,
  }))
  assert.equal(custom.toolIsolation, 'workers-only')
  assert.equal(custom.leadAutoApproveSensitive, true)
  assert.equal(custom.capabilityCurator, 'always')
  assert.equal(custom.repoMirrorMode, 'on-seal')
  assert.equal(custom.repoMirrorMaxKeep, 25)

  assert.throws(() => inspectConfig({ toolIsolation: 'invalid' }), /toolIsolation/)
  assert.throws(() => inspectConfig({ leadAutoApproveSensitive: 'yes' }), /leadAutoApproveSensitive/)
  assert.throws(() => inspectConfig({ capabilityCurator: 'never' }), /capabilityCurator/)
  assert.throws(() => inspectConfig({ repoMirrorMode: 'always' }), /repoMirrorMode/)
  assert.throws(() => inspectConfig({ repoMirrorMaxKeep: 0 }), /repoMirrorMaxKeep/)
  assert.throws(() => inspectConfig({ repoMirrorMaxKeep: 51 }), /repoMirrorMaxKeep/)
  assert.throws(() => Config({ repoMirrorMaxKeep: 99 }))
})

// ---------------------------------------------------------------------------
// 2. Repo Fingerprint (0-token root scan)
// ---------------------------------------------------------------------------

test('buildRepoFingerprint detects project markers and suggests initial tool groups with 0 LLM tokens', () => {
  const dir = makeTempDir('fp-')
  try {
    writeFileSync(join(dir, 'package.json'), '{}')
    writeFileSync(join(dir, 'cordis.patch.yml'), 'id: test\n')
    writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22\n')
    writeFileSync(join(dir, 'build.gradle.kts'), '')
    writeFileSync(join(dir, 'app-debug.apk'), '')
    mkdirSync(join(dir, '.obsidian'))

    const fp = buildRepoFingerprint(dir)
    assert.ok(fp.markers.includes('package.json'))
    assert.ok(fp.markers.includes('cordis.patch.yml'))
    assert.ok(fp.markers.includes('Dockerfile'))
    assert.ok(fp.markers.includes('build.gradle.kts'))
    assert.ok(fp.markers.includes('*.apk'))
    assert.ok(fp.markers.includes('.obsidian'))
    assert.ok(fp.ecosystems.includes('node'))
    assert.ok(fp.ecosystems.includes('dsh-plugin'))
    assert.ok(fp.ecosystems.includes('android'))
    assert.ok(fp.suggestedToolGroups.includes('core-read'))
    assert.ok(fp.suggestedToolGroups.includes('core-dev'))
    assert.ok(fp.suggestedToolGroups.includes('android'))
    assert.ok(fp.suggestedToolGroups.includes('mnemon-read'))

    // Graceful missing directory handling.
    const missing = buildRepoFingerprint(join(dir, 'non-existent-sub'))
    assert.deepEqual(missing.markers, [])
    assert.deepEqual(missing.suggestedToolGroups, ['core-read', 'core-dev'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. Dynamic Catalog, mnemon-core/mnemon-read split, real DSH tools.restrict()
//    intersection & system-prompt/assemble filter + suppressRuntimeContext()
// ---------------------------------------------------------------------------

test('discoverCapabilitiesCatalog, tools.restrict() intersection, system-prompt/assemble filter & suppressRuntimeContext on real DSH services', async () => {
  const root = new Context()
  await Promise.all([
    root.plugin(SystemPrompt, {}),
    root.plugin(ToolsService),
    root.plugin(nativeExecutor),
  ])

  try {
    // Register realistic global tools across multiple groups.
    const globalToolNames = [
      'read', 'glob', 'grep', 'working_directory',
      'write', 'edit', 'bash',
      'web_search', 'web_fetch',
      ...MNEMON_CORE_TOOLS,
      'skill',
      'mcp__frida__attach', 'mcp__frida__eval', 'mcp__frida__list',
      'adb_shell', 'adb_devices',
      'summon_expert', 'undo_restore',
      'mission_propose_plan', 'mission_catalog_search',
    ]
    for (const name of globalToolNames) {
      root.tools.register(makeDummyTool(name, `Description for ${name}`, name.startsWith('mcp__frida') ? 8 : 2))
    }

    // Register foreign & core system prompt sections + optional/required runtime contexts.
    root.systemPrompt.section({ name: 'tool:read', order: 1100, text: 'read guidance' })
    root.systemPrompt.section({ name: 'tool:bash', order: 1000, text: 'bash guidance' })
    root.systemPrompt.section({ name: 'mnemon', order: 120, text: 'mnemon guidance' })
    root.systemPrompt.section({ name: 'mnemon:snapshot-history', order: 121, text: 'mnemon history' })
    root.systemPrompt.section({ name: 'agency:experts', order: 117, text: 'agency experts bloat' })
    root.systemPrompt.section({ name: 'agency:teams', order: 118, text: 'agency teams bloat' })
    root.systemPrompt.section({ name: 'tool:dsh-undo-savepoint', order: 119, text: 'undo bloat' })
    root.systemPrompt.section({ name: 'rea:guide', order: 125, text: 'rea bloat' })
    root.systemPrompt.section({ name: 'mcp-resources:list', order: 126, text: 'mcp resources bloat' })
    root.systemPrompt.context({ name: 'working-directory:current', order: 100, required: true, text: 'CWD=/repo' })
    root.systemPrompt.context({ name: 'optional:noise', order: 200, text: 'OPTIONAL_NOISE' })

    const catalog = await discoverCapabilitiesCatalog(root)
    assert.equal(catalog.totalTools, globalToolNames.length)
    assert.ok(catalog.totalEstimatedTokens > 0)

    const mnemonCore = catalog.toolGroups.find(g => g.id === 'mnemon-core')
    const mnemonRead = catalog.toolGroups.find(g => g.id === 'mnemon-read')
    const frida = catalog.toolGroups.find(g => g.id === 'mcp:frida')
    const android = catalog.toolGroups.find(g => g.id === 'android')
    assert.equal(mnemonCore.toolCount, 5)
    assert.equal(mnemonRead.toolCount, 3)
    assert.deepEqual(mnemonRead.tools, [...MNEMON_READ_TOOLS].sort())
    assert.equal(frida.toolCount, 3)
    assert.equal(frida.sensitive, true)
    assert.equal(android.toolCount, 2)
    assert.equal(android.sensitive, true)

    // Summary math has zero double counting: active + saved === total.
    const activePlanning = buildRoleAllowlist('lead_planning', { catalog })
    const summary = computeCapabilitiesSummary({
      mode: 'strict',
      activeToolNames: activePlanning,
      toolGroups: ['core-read', 'web', 'mnemon-read'],
      catalog,
    })
    assert.equal(summary.estimatedActiveTokens + summary.estimatedSavedTokens, catalog.totalEstimatedTokens)
    assert.ok(summary.hiddenGroups.some(g => g.id === 'mcp:frida' && g.toolCount === 3))
    assert.ok(summary.hiddenGroups.some(g => g.id === 'android' && g.toolCount === 2))
    assert.ok(summary.hiddenGroups.some(g => g.id === 'skills' && g.toolCount === 1))

    // Create scoped agent & apply isolation with intentionally unknown + reserved tools to verify intersection!
    const agent = { id: 'child-1', session: { id: 'child-1' } }
    const scope = createScope(root, agent)
    agent.ctx = scope.ctx

    // Register own-scope `structured_output` (must stay visible despite not being in restrictableNames).
    agent.ctx.get('tools').register(makeDummyTool('structured_output', 'Structured output'))

    const disposeIsolation = await applyAgentIsolation(agent, {
      toolIsolation: 'strict',
      allowTools: [
        'read', 'glob', 'grep', 'mnemon_recall',
        'non_existent_tool_xyz', 'run_code', 'structured_output', 'summon_expert',
      ],
      filterPromptSections: true,
      suppressRuntimeContext: true,
    }, { ctx: root })

    const visibleAfter = [...root.tools.view(agent).visible.keys()].sort()
    assert.deepEqual(visibleAfter, ['glob', 'grep', 'mnemon_recall', 'read', 'structured_output'])
    // `skill`, `mcp__frida__*`, `adb_*`, `bash`, `summon_expert`, `undo_restore` are all hidden!
    assert.equal(root.tools.get('skill', agent), undefined)
    assert.equal(root.tools.get('mcp__frida__attach', agent), undefined)

    // Assemble system prompt for this isolated child.
    const assembly = await root.systemPrompt.assemble({ scope: agent, agent })
    const sectionNames = assembly.sections.map(s => s.name)
    assert.ok(sectionNames.includes('harness:identity'))
    assert.ok(sectionNames.includes('tool:read'))
    assert.ok(sectionNames.includes('mnemon'))
    assert.ok(sectionNames.includes('mnemon:snapshot-history'))
    assert.ok(!sectionNames.includes('tool:bash'))
    assert.ok(!sectionNames.includes('agency:experts'))
    assert.ok(!sectionNames.includes('agency:teams'))
    assert.ok(!sectionNames.includes('tool:dsh-undo-savepoint'))
    assert.ok(!sectionNames.includes('rea:guide'))
    assert.ok(!sectionNames.includes('mcp-resources:list'))

    // Runtime context suppression keeps required `working-directory:current` and strips `optional:noise`.
    const ctxNames = assembly.contexts.map(c => c.name)
    assert.ok(ctxNames.includes('working-directory:current'))
    assert.ok(!ctxNames.includes('optional:noise'))

    // Verify mnemon sections are stripped when mnemon is NOT enabled.
    assert.equal(shouldKeepPromptSection('mnemon', { allowMnemon: false }), false)
    assert.equal(shouldKeepPromptSection('mnemon:snapshot-history', { allowMnemon: false }), false)
    assert.equal(shouldKeepPromptSection('mnemon', { allowMnemon: true }), true)
    // Verify DSH structured_output instruction sections are preserved for outputSchema subagents.
    assert.equal(shouldKeepPromptSection('tool:structured_output', { allowToolSet: new Set(['read']) }), true)
    assert.equal(shouldKeepPromptSection('tool:structured-output', { allowToolSet: new Set(['read']) }), true)

    // Disposing isolation restores ALL global tools cleanly!
    disposeIsolation()
    const visibleRestored = [...root.tools.view(agent).visible.keys()]
    assert.ok(visibleRestored.includes('skill'))
    assert.ok(visibleRestored.includes('mcp__frida__attach'))
    assert.ok(visibleRestored.includes('bash'))
    assert.equal(visibleRestored.length, globalToolNames.length + 1)

    await scope.dispose()
  } finally {
    await root.fiber.dispose()
  }
})

// ---------------------------------------------------------------------------
// 4. 332 Agency Persona Lookup/Sanitize/Overlay + Approved Skills + Absent Fallback
// ---------------------------------------------------------------------------

test('Agency persona lookup/sanitize/overlay & approved skill injection work with mock services and degrade when absent', async () => {
  const root = new Context()
  await Promise.all([
    root.plugin(SystemPrompt, {}),
    root.plugin(ToolsService),
    root.plugin(nativeExecutor),
  ])

  try {
    const experts = [
      {
        slug: 'backend-architect',
        name: '后端架构师',
        nameEn: 'Backend Architect',
        description: '设计高可用后端系统',
        descriptionEn: 'Designs resilient backend architectures and APIs',
        emoji: '🏗️',
        division: 'engineering',
        divisionZh: '工程',
        custom: false,
        conflict: false,
      },
      {
        slug: 'conflicted-expert',
        name: '冲突专家',
        nameEn: 'Conflicted Expert',
        description: 'conflict',
        descriptionEn: 'conflict',
        emoji: '⚠️',
        division: 'engineering',
        divisionZh: '工程',
        custom: true,
        conflict: true,
      },
    ]
    const getPromptCalls = []
    const mockCtx = {
      get(serviceName) {
        if (serviceName === 'agencyAgentsLibrary') {
          return { catalog: async () => ({ experts, enabled: [], revision: 1 }) }
        }
        if (serviceName === 'agencyAgentsPersona') {
          return {
            async getPrompt(slug, division, locale) {
              getPromptCalls.push({ slug, division, locale })
              // Returns object `{ prompt }` matching real `@michengai/dsh-agency-agents`!
              return { prompt: `Expert {{unsafe_var}} instructions.\n${'A'.repeat(7_500)}` }
            },
          }
        }
        if (serviceName === 'skills') {
          return {
            async list() {
              return [
                { name: 'tdd-workflow', description: 'Test-driven development', invocation: { modelInvocable: true } },
                { name: 'hidden-skill', description: 'User only', invocation: { modelInvocable: false } },
              ]
            },
            async get(name, opts) {
              assert.ok(opts.scope, 'skills.get must pass scope: agent')
              if (name === 'tdd-workflow') return { name, content: 'Always write failing test first {{no_interp}}' }
              return undefined
            },
          }
        }
        return root.get(serviceName)
      },
    }

    // Conflict entry is skipped.
    assert.equal(await lookupAgencyExpert(mockCtx, 'conflicted-expert'), null)
    const found = await lookupAgencyExpert(mockCtx, 'backend-architect')
    assert.equal(found.nameEn, 'Backend Architect')

    // Persona prompt unwraps `{ prompt }`, escapes `{{`, and caps at 6,000 chars.
    const resolved = await resolveAgencyPersona(mockCtx, { slug: 'backend-architect' })
    assert.equal(getPromptCalls.length, 1)
    assert.deepEqual(getPromptCalls[0], { slug: 'backend-architect', division: 'engineering', locale: 'en' })
    assert.ok(resolved.prompt.includes('{ {unsafe_var} }'))
    assert.ok(!resolved.prompt.includes('{{'))
    assert.ok(resolved.prompt.length <= 6_000)

    // Catalog filters out non-model-invocable skills.
    const cat = await discoverCapabilitiesCatalog(mockCtx)
    assert.deepEqual(cat.skills.map(s => s.name), ['tdd-workflow'])

    // Apply isolation with persona + approved skill onto a real scoped child agent and render prompt!
    root.systemPrompt.section({ name: 'mission:policy', order: 9800, interpolate: false, text: 'MISSION_RULES' })
    const child = { id: 'w-1', session: { id: 'w-1' } }
    const scope = createScope(root, child)
    child.ctx = scope.ctx

    const dispose = await applyAgentIsolation(child, {
      toolIsolation: 'strict',
      allowTools: [],
      skills: ['tdd-workflow', 'missing-skill'],
      personaSlug: 'backend-architect',
    }, { ctx: mockCtx, cwd: '/tmp' })

    const assembly = await root.systemPrompt.assemble({ scope: child, agent: child })
    const names = assembly.sections.map(s => s.name)
    assert.ok(names.indexOf('mission:policy') < names.indexOf('mission:approved-skills'))
    assert.ok(names.indexOf('mission:approved-skills') < names.indexOf('mission:worker-persona'))

    // Rendering via real `renderPrompt()` must NOT throw on escaped `{{`!
    const rendered = renderPrompt(assembly)
    assert.ok(rendered.includes('Mission Specialist Persona: 🏗️ Backend Architect'))
    assert.ok(rendered.includes('ALWAYS take precedence'))
    assert.ok(rendered.includes('Approved Skill: tdd-workflow'))
    assert.ok(rendered.includes('{ {no_interp} }'))

    dispose()
    await scope.dispose()

    // Absent services degrade cleanly without throwing.
    const emptyCtx = { get: () => undefined }
    assert.equal(await lookupAgencyExpert(emptyCtx, 'backend-architect'), null)
    assert.equal(await resolveAgencyPersona(emptyCtx, { slug: 'backend-architect' }), null)
    const emptySkills = await loadApprovedSkills(emptyCtx, ['tdd-workflow'])
    assert.deepEqual(emptySkills.loaded, [])
    assert.deepEqual(emptySkills.missing, ['tdd-workflow'])
    assert.equal(sanitizePersonaPrompt('hello {{world}}'), 'hello { {world} }')
  } finally {
    await root.fiber.dispose()
  }
})

// ---------------------------------------------------------------------------
// 5. mission_catalog_search
// ---------------------------------------------------------------------------

test('mission_catalog_search returns compact, division/query-filtered results and excludes conflicts', async () => {
  const mockCtx = {
    get(key) {
      if (key === 'tools') {
        return {
          definitions: () => [
            makeDummyTool('read'),
            makeDummyTool('mcp__frida__attach'),
            makeDummyTool('adb_shell'),
            makeDummyTool('undo_restore'),
          ],
        }
      }
      if (key === 'skills') {
        return {
          list: async () => [
            { name: 'android-re', description: 'Android APK reverse engineering', invocation: { modelInvocable: true } },
            { name: 'react-perf', description: 'React rendering optimization', invocation: { modelInvocable: true } },
          ],
        }
      }
      if (key === 'agencyAgentsLibrary') {
        return {
          catalog: async () => ({
            experts: [
              { slug: 'security-auditor', name: '安全审计', nameEn: 'Security Auditor', descriptionEn: 'Security and Frida audit', emoji: '🛡️', division: 'security', divisionZh: '安全', conflict: false },
              { slug: 'frontend-dev', name: '前端开发', nameEn: 'Frontend Developer', descriptionEn: 'React UI engineer', emoji: '🎨', division: 'engineering', divisionZh: '工程', conflict: false },
              { slug: 'security-dup', name: '重复', nameEn: 'Dup Security', descriptionEn: 'Security', emoji: '⚠️', division: 'security', conflict: true },
            ],
          }),
        }
      }
      return undefined
    },
  }

  const allRes = await searchCapabilitiesCatalog(mockCtx, { type: 'all', limit: 99 })
  assert.equal(allRes.ok, true)
  assert.equal(allRes.total_agency, 2) // conflicted excluded
  assert.equal(allRes.total_skills, 2)
  assert.ok(allRes.tool_groups.some(g => g.id === 'mcp:frida' && g.sensitive === true))
  assert.ok(allRes.tool_groups.some(g => g.id === 'undo' && g.hard_denied === true))

  const secRes = await searchCapabilitiesCatalog(mockCtx, { type: 'agency', division: 'security', query: 'audit', limit: 5 })
  assert.equal(secRes.agency.length, 1)
  assert.equal(secRes.agency[0].slug, 'security-auditor')
  assert.equal(secRes.skills.length, 0)
  assert.equal(secRes.tool_groups.length, 0)

  const skillRes = await searchCapabilitiesCatalog(mockCtx, { type: 'skill', query: 'android' })
  assert.deepEqual(skillRes.skills.map(s => s.name), ['android-re'])
})

// ---------------------------------------------------------------------------
// 6. End-to-End Controller: --deep planning, parallel mission_planning_research,
//    Lead isolation & restore, mission_grant_capabilities (safe + Hard-Denylist
//    + Sensitive Gate + auto-approve + audit trail), and repo-mirror lifecycle
// ---------------------------------------------------------------------------

function createFullHarness({ configOverrides = {}, repoDir, stateDir, withAgency = true, askHandler = null } = {}) {
  const root = new Context()

  const followups = []
  const askCalls = []
  const dispatched = []
  let teamEnabled = true

  const leadAgent = {
    id: 'lead-042',
    session: {
      id: 'lead-042',
      requestHeader: () => ({ config: leadRoute }),
      appendPluginRecord() {},
    },
    options: { ...leadRoute },
    model: { current: () => leadRoute, select() {} },
    followup(msg) { followups.push(msg) },
  }

  const agentsMap = new Map([[leadAgent.session.id, leadAgent]])
  const workdirs = new Map([[leadAgent.session, repoDir]])

  const mockExperts = [
    {
      slug: 'backend-architect',
      name: '后端架构师',
      nameEn: 'Backend Architect',
      descriptionEn: 'Backend systems & APIs',
      emoji: '🏗️',
      division: 'engineering',
      divisionZh: '工程',
      conflict: false,
    },
  ]

  const extraServices = {
    agents: { get: id => agentsMap.get(id) },
    subagents: {
      rootOf: a => (a === leadAgent ? leadAgent : leadAgent),
      getProvider: () => ({ capabilities: { agentOptions: true, depthLimit: true } }),
      interrupt() {},
    },
    workingDirectory: { get: session => workdirs.get(session) },
    agentTeams: {
      isEnabled: () => teamEnabled,
      setEnabled: async (_a, val) => { teamEnabled = val },
      createTask: async (_a, t) => ({ id: `tt-${t.subject.slice(0, 8)}`, revision: 1 }),
      updateTask: async () => {},
      getTask: () => ({ revision: 1 }),
    },
    llm: {
      resolveCallConfig: async r => r,
      listModels: async () => [],
    },
    userQuestions: {
      ask: async req => {
        askCalls.push(req)
        if (askHandler) return askHandler(req)
        const q = req.questions[0]
        return { answers: [{ id: q.id, selected: [q.options[0].label] }] }
      },
    },
    skills: {
      list: async () => [{ name: 'tdd-workflow', description: 'TDD skill', invocation: { modelInvocable: true } }],
      get: async name => (name === 'tdd-workflow' ? { name, content: 'Write tests first {{safe}}' } : undefined),
    },
    ...(withAgency
      ? {
        agencyAgentsLibrary: { catalog: async () => ({ experts: mockExperts, enabled: [], revision: 1 }) },
        agencyAgentsPersona: {
          getPrompt: async (slug, division) => ({ prompt: `Persona for ${slug} (${division}) {{escaped}}` }),
        },
      }
      : {}),
  }

  for (const [key, service] of Object.entries(extraServices)) {
    root.provide(key)
    root[key] = service
  }
  root.provide('commands')
  root.commands = { register: () => () => {} }

  const config = {
    lead: {},
    worker: workerRouteA,
    workerPool: [
      { ...workerRouteA, weight: 2 },
      { ...workerRouteB, weight: 1 },
    ],
    validator: { provider: 'q', model: 'judge' },
    maxWorkers: 3,
    toolIsolation: 'strict',
    leadAutoApproveSensitive: false,
    capabilityCurator: 'auto',
    repoMirrorMode: 'on-approve',
    repoMirrorMaxKeep: 10,
    ...configOverrides,
  }

  const dispatchMock = async (_ctx, _inv, opts) => {
    dispatched.push(opts)
    // Simulate DSH firing `agent/created` for the child before first LLM turn!
    const childAgent = { id: opts.childId, name: opts.name, session: { id: opts.childId } }
    const childScope = createScope(root, childAgent)
    childAgent.ctx = childScope.ctx
    childAgent.ctx.get('tools').register(makeDummyTool('structured_output', 'Structured output'))
    await control.onAgentCreated({ agent: childAgent })

    const visibleTools = [...root.tools.view(childAgent).visible.keys()].sort()
    const assembled = await root.systemPrompt.assemble({ scope: childAgent, agent: childAgent })
    opts._observed = {
      childAgent,
      visibleTools,
      sectionNames: assembled.sections.map(s => s.name),
      renderedPrompt: renderPrompt(assembled),
      canSearchCatalog: Boolean(control.isCapabilityCuratorChild(childAgent)),
    }

    let resultPayload
    if (opts.role === 'validator') {
      resultPayload = {
        stopReason: 'completed',
        output: [{ type: 'text', text: JSON.stringify({ verdict: 'PASS', summary: 'All good', blockers: [], notes: [], assertion_results: [], knowledge_notes: [] }) }],
      }
    } else {
      resultPayload = {
        stopReason: 'completed',
        output: [{ type: 'text', text: `Report from ${opts.label}: tools=${visibleTools.join(',')}` }],
      }
    }

    return {
      childId: opts.childId,
      name: opts.name,
      result: Promise.resolve(resultPayload),
      dispose: async () => { await childScope.dispose() },
    }
  }

  let control
  return {
    root,
    leadAgent,
    config,
    followups,
    askCalls,
    dispatched,
    async start() {
      await Promise.all([
        root.plugin(SystemPrompt, {}),
        root.plugin(ToolsService),
        root.plugin(nativeExecutor),
      ])
      // Register realistic global tools so tools.restrict() has real tools to restrict!
      for (const name of [
        'read', 'glob', 'grep', 'working_directory',
        'write', 'edit', 'bash',
        'web_search', 'web_fetch',
        ...MNEMON_CORE_TOOLS,
        'skill', 'ask_user_question',
        'mcp__frida__attach', 'mcp__windows__click', 'adb_shell',
        'summon_expert', 'undo_restore',
      ]) {
        root.tools.register(makeDummyTool(name))
      }
      // Attach scoped context to leadAgent.
      const leadScope = createScope(root, leadAgent)
      leadAgent.ctx = leadScope.ctx
      this._leadScope = leadScope

      control = createController(root, config, {
        stateDir,
        dispatch: dispatchMock,
        planningResearchTimeoutMs: 5_000,
        wakeBatchMs: 0,
      })
      const { registerMissionTools } = await import('../tools.js')
      this._disposeTools = registerMissionTools(root, control)
      this.control = control
      return control
    },
    async stop() {
      await control?.dispose()
      this._disposeTools?.()
      await this._leadScope?.dispose()
      await root.fiber.dispose()
    },
  }
}

test('E2E 0.4.2: --deep planning, Lead isolation, parallel mission_planning_research, plan approval + repo-mirror, mission_grant_capabilities (safe/hard-deny/sensitive gate), worker persona overlay, and Lead tool restore on seal & cancel', async () => {
  const repoDir = makeTempDir('repo-e2e-')
  const stateDir = makeTempDir('state-e2e-')
  initGitRepo(repoDir)
  writeFileSync(join(repoDir, 'package.json'), '{"name":"demo"}')

  let sensitiveDecision = 'approve'
  const h = createFullHarness({
    repoDir,
    stateDir,
    askHandler: async req => {
      const q = req.questions[0]
      if (q.id === REVIEW_QUESTION_ID) {
        return { answers: [{ id: q.id, selected: [APPROVE_LABEL] }] }
      }
      if (q.id === 'mission-grant-sensitive') {
        const label = sensitiveDecision === 'approve' ? q.options[0].label : q.options[1].label
        return { answers: [{ id: q.id, selected: [label] }] }
      }
      return { answers: [{ id: q.id, selected: [q.options[0].label] }] }
    },
  })

  try {
    const control = await h.start()

    // 1. Start `/mission --deep <objective>` -> Lead immediately restricted for planning!
    const res = await control.handler({
      agent: h.leadAgent,
      rawInput: '--deep Build payment service with strict isolation',
      signal: new AbortController().signal,
    })
    assert.equal(res.kind, 'success')
    const plan = control.getPlan(h.leadAgent)
    assert.equal(plan.deepPlanning, true)
    assert.ok(h.followups[0].content[0].text.includes('--deep'))
    assert.ok(h.followups[0].content[0].text.includes('package.json'))

    // Lead in planning: `skill`, `mcp__frida__attach`, `adb_shell`, `bash` are hidden!
    const leadPlanningTools = [...h.root.tools.view(h.leadAgent).visible.keys()]
    assert.ok(leadPlanningTools.includes('read'))
    assert.ok(leadPlanningTools.includes('mission_catalog_search'))
    assert.ok(leadPlanningTools.includes('mission_planning_research'))
    assert.ok(!leadPlanningTools.includes('skill'))
    assert.ok(!leadPlanningTools.includes('mcp__frida__attach'))
    assert.ok(!leadPlanningTools.includes('bash'))

    // Repo mirror MUST NOT exist during planning!
    assert.equal(existsSync(join(repoDir, '.mission')), false)

    // mission_grant_capabilities MUST be denied during planning (both guard & direct call).
    assert.equal(checkPlanningTool('mission_grant_capabilities', { approved: false, phase: 'planning' })?.info?.code, 'MISSION_PLANNING_DENIED')
    await assert.rejects(
      () => control.grantCapabilities(h.leadAgent, { target: 'lead', add_tool_groups: ['web'], reason: 'too early' }),
      /sau khi kế hoạch đã duyệt/,
    )

    // 2. Run parallel async `mission_planning_research` (3 read-only subagents).
    const research = await control.runPlanningResearch(h.leadAgent, {
      agents: [
        { role: 'capability_curator', focus: 'Select minimal tool groups and backend persona', query_hints: ['backend'] },
        { role: 'codebase_scout', focus: 'Map repo structure' },
        { role: 'web_researcher', focus: 'Verify payment API specs' },
      ],
    }, new AbortController().signal)
    assert.equal(research.ok, true)
    assert.equal(research.status, 'started')
    assert.equal(research.started.length, 3)
    for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.planningState === 'researching'); i++) {
      await new Promise(r => setTimeout(r, 10))
    }
    assert.equal(plan.jobs.size, 0)
    assert.equal(plan.recentJobs.filter(j => j.role === 'research').length, 3)

    // Verify strict per-role tool isolation on each research subagent!
    const curatorCall = h.dispatched.find(d => d.label.includes('capability_curator'))
    const scoutCall = h.dispatched.find(d => d.label.includes('codebase_scout'))
    const webCall = h.dispatched.find(d => d.label.includes('web_researcher'))
    assert.ok(curatorCall._observed.visibleTools.includes('mission_catalog_search'))
    assert.ok(!curatorCall._observed.visibleTools.includes('bash'))
    assert.ok(!curatorCall._observed.visibleTools.includes('mcp__frida__attach'))
    assert.ok(scoutCall._observed.visibleTools.includes('mnemon_recall'))
    assert.ok(!scoutCall._observed.visibleTools.includes('web_search'))
    assert.ok(webCall._observed.visibleTools.includes('web_search'))
    assert.ok(!webCall._observed.visibleTools.includes('mnemon_recall'))

    // 3. Propose & approve plan with design_options, risks, capabilities, and task persona/skills.
    const proposal = await control.proposePlan(h.leadAgent, {
      title: 'Payment Service',
      summary: 'Minimal isolated implementation',
      design_options: [
        { title: 'Event-driven', summary: 'Async queue', pros: ['Resilient'], cons: ['Complexity'], chosen: true },
        { title: 'Sync RPC', summary: 'Direct calls', pros: ['Simple'], cons: ['Tightly coupled'], chosen: false },
      ],
      risks: [
        { risk: 'Duplicate charges', mitigation: 'Idempotency keys' },
      ],
      capabilities: {
        tool_groups: ['core-read', 'mnemon-read'],
        skills: ['tdd-workflow'],
        reason: 'Read-only audit mission',
      },
      tasks: [
        {
          id: 't1',
          subject: 'Audit payment architecture',
          description: 'Review payment flow',
          mode: 'readonly',
          persona_slug: 'backend-architect',
          skills: ['tdd-workflow'],
          tool_groups: ['web'],
        },
      ],
    }, { signal: new AbortController().signal })
    assert.equal(proposal.approved, true)

    // Verify enriched task persona + wire projection schema compliance!
    const viewAfterApprove = control.getMissionView(h.leadAgent)
    assert.equal(missionProjectionDefinition.wire.viewSchema.parse(viewAfterApprove), viewAfterApprove)
    assert.equal(viewAfterApprove.designOptions.length, 2)
    assert.equal(viewAfterApprove.designOptions[0].chosen, true)
    assert.equal(viewAfterApprove.risks.length, 1)
    assert.equal(viewAfterApprove.capabilities.mode, 'strict')
    assert.ok(viewAfterApprove.capabilities.estimatedSavedTokens > 0)
    assert.equal(viewAfterApprove.tasks[0].personaSlug, 'backend-architect')
    assert.equal(viewAfterApprove.tasks[0].personaName, 'Backend Architect')
    assert.equal(viewAfterApprove.tasks[0].personaEmoji, '🏗️')
    assert.deepEqual(viewAfterApprove.tasks[0].skills, ['tdd-workflow'])
    assert.deepEqual(viewAfterApprove.tasks[0].toolGroups, ['web'])

    // Verify repo mirror wrote on approval (`on-approve`), added `.git/info/exclude`, did NOT edit `.gitignore`!
    assert.equal(viewAfterApprove.repoMirror.dir, `.mission/${plan.id}`)
    assert.equal(viewAfterApprove.repoMirror.error, null)
    assert.ok(existsSync(join(repoDir, '.mission', plan.id, 'plan.md')))
    assert.ok(existsSync(join(repoDir, '.mission', plan.id, 'plan-v1.md')))
    assert.ok(existsSync(join(repoDir, '.mission', plan.id, 'tasks.json')))
    assert.ok(existsSync(join(repoDir, '.mission', 'LATEST.md')))
    assert.equal(existsSync(join(repoDir, '.mission', plan.id, 'summary.md')), false) // only on seal
    assert.equal(readFileSync(join(repoDir, '.gitignore'), 'utf8'), 'node_modules/\n')
    const excludeText = readFileSync(join(repoDir, '.git', 'info', 'exclude'), 'utf8')
    assert.match(excludeText, /# dsh-mission-pilot\n\.mission\//)

    // 4. `mission_grant_capabilities`:
    // 4a. Hard-Denylist unconditionally rejected.
    await assert.rejects(
      () => control.grantCapabilities(h.leadAgent, { target: 'lead', add_tools: ['summon_expert'], reason: 'try bypass' }),
      /Hard-Denylist/,
    )
    await assert.rejects(
      () => control.grantCapabilities(h.leadAgent, { target: 'lead', add_tools: ['undo_restore'], reason: 'try undo' }),
      /Hard-Denylist/,
    )
    await assert.rejects(
      () => control.grantCapabilities(h.leadAgent, { target: 'lead', add_tool_groups: ['agency'], reason: 'try agency' }),
      /Hard-Denylist/,
    )

    // 4b. Readonly task refuses write/shell tools.
    await assert.rejects(
      () => control.grantCapabilities(h.leadAgent, { target: 'task:t1', add_tool_groups: ['core-dev'], reason: 'write on readonly' }),
      /readonly/,
    )
    await assert.rejects(
      () => control.grantCapabilities(h.leadAgent, { target: 'task:t1', add_tools: ['write'], reason: 'write tool' }),
      /readonly/,
    )

    // 4c. Safe grant to Lead auto-approves immediately (`grantedBy: 'lead'`) AND expands Lead's live tools.restrict()!
    assert.equal(h.root.tools.get('web_search', h.leadAgent), undefined) // not in capabilities.tool_groups initially
    const safeGrant = await control.grantCapabilities(h.leadAgent, {
      target: 'lead',
      add_tool_groups: ['web'],
      reason: 'Need web_search for spec check',
    })
    assert.equal(safeGrant.granted, true)
    assert.equal(safeGrant.granted_by, 'lead')
    assert.ok(h.root.tools.get('web_search', h.leadAgent), 'Lead tools.restrict() must immediately expose newly granted web_search')

    // 4d. Sensitive Group Gate when `leadAutoApproveSensitive === false`:
    sensitiveDecision = 'deny'
    const deniedSensitive = await control.grantCapabilities(h.leadAgent, {
      target: 'lead',
      add_tool_groups: ['mcp:frida'],
      reason: 'Need dynamic instrumentation',
    })
    assert.equal(deniedSensitive.status, 'denied')
    assert.equal(deniedSensitive.granted, false)
    assert.equal(h.root.tools.get('mcp__frida__attach', h.leadAgent), undefined)

    sensitiveDecision = 'approve'
    const approvedSensitive = await control.grantCapabilities(h.leadAgent, {
      target: 'lead',
      add_tool_groups: ['mcp:frida'],
      reason: 'User confirmed instrumentation',
    })
    assert.equal(approvedSensitive.granted, true)
    assert.equal(approvedSensitive.granted_by, 'user')
    assert.ok(h.root.tools.get('mcp__frida__attach', h.leadAgent))

    // Verify audit trail recorded both grants cleanly.
    const viewWithGrants = control.getMissionView(h.leadAgent)
    assert.equal(viewWithGrants.capabilityGrants.length, 2)
    assert.equal(viewWithGrants.capabilityGrants[0].grantedBy, 'lead')
    assert.equal(viewWithGrants.capabilityGrants[1].grantedBy, 'user')
    assert.deepEqual(viewWithGrants.capabilityGrants[1].addedToolGroups, ['mcp:frida'])

    // 5. Dispatch worker `t1` and verify persona + approved skill overlay applied via `agent/created`!
    const disp = await control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
    assert.equal(disp.started.length, 1)
    const workerCall = h.dispatched.find(d => d.label === 'Mission · t1')
    assert.ok(workerCall._observed.sectionNames.includes('mission:worker-persona'))
    assert.ok(workerCall._observed.sectionNames.includes('mission:approved-skills'))
    assert.ok(workerCall._observed.renderedPrompt.includes('Backend Architect'))
    assert.ok(workerCall._observed.renderedPrompt.includes('Write tests first { {safe} }'))
    assert.ok(workerCall._observed.visibleTools.includes('web_search'))
    assert.ok(!workerCall._observed.visibleTools.includes('write'))
    assert.ok(!workerCall._observed.visibleTools.includes('skill'))

    // Wait for worker settlement, run validator, and seal Mission -> Lead full toolset restored + summary.md mirrored!
    await new Promise(r => setTimeout(r, 40))
    await control.runValidator(h.leadAgent, { candidateReport: 'Verified t1' }, new AbortController().signal)
    await new Promise(r => setTimeout(r, 60))

    const seal = await control.completeMission(h.leadAgent, { summary: 'Mission sealed cleanly' }, { signal: new AbortController().signal })
    assert.equal(seal.status, 'completed')
    // Full Lead toolset MUST be restored after seal!
    assert.ok(h.root.tools.get('skill', h.leadAgent), 'skill tool must be restored on Lead after mission_complete')
    assert.ok(h.root.tools.get('adb_shell', h.leadAgent), 'adb_shell must be restored on Lead after mission_complete')
    assert.ok(existsSync(join(repoDir, '.mission', plan.id, 'summary.md')))

    // 6. Start a second Mission and cancel via `/mission cancel` -> Lead full toolset restored immediately!
    const res2 = await control.handler({
      agent: h.leadAgent,
      rawInput: 'Second mission to test cancel restore',
      signal: new AbortController().signal,
    })
    assert.equal(res2.kind, 'success')
    assert.equal(h.root.tools.get('skill', h.leadAgent), undefined)
    const cancelRes = await control.handler({
      agent: h.leadAgent,
      rawInput: 'cancel',
      signal: new AbortController().signal,
    })
    assert.equal(cancelRes.kind, 'success')
    assert.ok(h.root.tools.get('skill', h.leadAgent), 'skill tool must be restored on Lead after /mission cancel')
  } finally {
    await h.stop()
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('mission_grant_capabilities auto-approves Sensitive Groups when leadAutoApproveSensitive=true', async () => {
  const repoDir = makeTempDir('repo-auto-')
  const stateDir = makeTempDir('state-auto-')
  const h = createFullHarness({
    repoDir,
    stateDir,
    configOverrides: { leadAutoApproveSensitive: true, repoMirrorMode: 'off' },
  })
  try {
    const control = await h.start()
    await control.handler({ agent: h.leadAgent, rawInput: 'Android diagnostic', signal: new AbortController().signal })
    await control.proposePlan(h.leadAgent, {
      title: 'Android Check',
      summary: 'Summary',
      tasks: [{ id: 't1', subject: 'Inspect', description: 'Inspect', mode: 'readonly' }],
    }, { signal: new AbortController().signal })

    const askCountBefore = h.askCalls.length
    const res = await control.grantCapabilities(h.leadAgent, {
      target: 'lead',
      add_tool_groups: ['android'],
      reason: 'Auto-approved sensitive group',
    })
    assert.equal(res.granted, true)
    assert.equal(res.granted_by, 'lead')
    assert.equal(h.askCalls.length, askCountBefore, 'Must not prompt user when leadAutoApproveSensitive=true')
    assert.ok(h.root.tools.get('adb_shell', h.leadAgent))
  } finally {
    await h.stop()
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 7. Repo Mirror modes (`on-approve`, `on-seal`, `off`), pruning, git exclude,
//    DISPOSABLE_IGNORED_DIRS, guard `.mission` protection, read-only resilience
// ---------------------------------------------------------------------------

test('repo-mirror respects modes, prunes oldest dirs beyond repoMirrorMaxKeep, never touches .gitignore, and degrades on read-only repos', async () => {
  const repoDir = makeTempDir('mirror-repo-')
  const dshHomeArtifacts = makeTempDir('mirror-dsh-')
  initGitRepo(repoDir)

  try {
    writeFileSync(join(dshHomeArtifacts, 'plan.md'), '# Canonical Plan\n')
    writeFileSync(join(dshHomeArtifacts, 'plan-v1.md'), '# Plan v1\n')
    writeFileSync(join(dshHomeArtifacts, 'tasks.json'), '{"version":1}\n')
    writeFileSync(join(dshHomeArtifacts, 'validation-contract.md'), '# Contract\n')
    writeFileSync(join(dshHomeArtifacts, 'knowledge.md'), '# Knowledge\n')
    mkdirSync(join(dshHomeArtifacts, 'reports'), { recursive: true })
    writeFileSync(join(dshHomeArtifacts, 'reports', 'worker-t1-a1.md'), '# Worker report\n')

    const planningPlan = { id: 'm-plan', objective: 'O', phase: 'planning', approved: false, tasks: [] }
    // Never writes during planning!
    const rPlan = await syncRepoMirror({ repoRoot: repoDir, plan: planningPlan, artifactsDir: dshHomeArtifacts, mode: 'on-approve' })
    assert.equal(rPlan.synced, false)
    assert.equal(rPlan.skipped, 'planning')
    assert.equal(existsSync(join(repoDir, '.mission')), false)

    // `off` mode never writes even when approved/completed.
    const approvedPlan = { id: 'm-1', title: 'M1', objective: 'O', phase: 'executing', approved: true, tasks: [] }
    const rOff = await syncRepoMirror({ repoRoot: repoDir, plan: approvedPlan, artifactsDir: dshHomeArtifacts, mode: 'off' })
    assert.equal(rOff.synced, false)
    assert.equal(existsSync(join(repoDir, '.mission')), false)

    // `on-seal` skips executing, writes on completed.
    const rSealWait = await syncRepoMirror({ repoRoot: repoDir, plan: approvedPlan, artifactsDir: dshHomeArtifacts, mode: 'on-seal' })
    assert.equal(rSealWait.synced, false)
    assert.equal(rSealWait.skipped, 'awaiting-seal')
    assert.equal(existsSync(join(repoDir, '.mission')), false)

    const completedPlan = { ...approvedPlan, phase: 'completed', finalSummary: 'All done', completedAt: Date.now() }
    const rSeal = await syncRepoMirror({ repoRoot: repoDir, plan: completedPlan, artifactsDir: dshHomeArtifacts, mode: 'on-seal' })
    assert.equal(rSeal.synced, true)
    assert.ok(existsSync(join(repoDir, '.mission', 'm-1', 'summary.md')))
    assert.ok(existsSync(join(repoDir, '.mission', 'm-1', 'reports', 'worker-t1-a1.md')))
    assert.ok(existsSync(join(repoDir, '.mission', 'LATEST.md')))

    // Idempotent `.git/info/exclude` (never duplicates lines, never touches `.gitignore`).
    const ex1 = await ensureGitInfoExclude(repoDir)
    assert.equal(ex1.ok, true)
    assert.equal(ex1.added, false)
    const excludeBody = readFileSync(join(repoDir, '.git', 'info', 'exclude'), 'utf8')
    assert.equal(excludeBody.match(/^\.mission\/$/gm)?.length, 1)
    assert.equal(readFileSync(join(repoDir, '.gitignore'), 'utf8'), 'node_modules/\n')

    // Pruning beyond `maxKeep` deletes oldest dirs strictly inside `.mission/` and preserves `$DSH_HOME`.
    const mirrorRoot = join(repoDir, '.mission')
    for (let i = 1; i <= 5; i++) {
      const dir = join(mirrorRoot, `old-${i}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'plan.md'), `old ${i}`)
      const t = new Date(Date.now() - (10 - i) * 60_000)
      utimesSync(dir, t, t)
    }
    const pruned = pruneRepoMirrorDirs(mirrorRoot, { maxKeep: 3, keepId: 'm-1' })
    assert.equal(pruned.length, 3)
    assert.deepEqual(pruned, ['old-1', 'old-2', 'old-3'])
    const remainingDirs = readdirSync(mirrorRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
    assert.deepEqual(remainingDirs, ['m-1', 'old-4', 'old-5'])
    assert.ok(existsSync(join(dshHomeArtifacts, 'plan.md')), '$DSH_HOME artifacts must never be touched by mirror pruning')

    // `.mission` is recognized as disposable ignored dir in worktree.js.
    assert.equal(DISPOSABLE_IGNORED_DIRS.has('.mission'), true)
    assert.equal(isDisposableIgnoredPath('.mission/m-1/plan.md'), true)

    // Guard protects `<repo>/.mission/` from Worker and User Testing writes!
    const workerWriteMirror = checkRuntimeProtectedTool('write', { file_path: join(repoDir, '.mission', 'm-1', 'plan.md') }, {
      cwd: repoDir,
      repoRoot: repoDir,
      protectRepoMirror: true,
    })
    assert.equal(workerWriteMirror.allowed, false)
    assert.match(workerWriteMirror.reason, /\.mission/)

    const utShellMirror = checkUserTestingTool('bash', { command: `cat ${join(repoDir, '.mission', 'LATEST.md')}` }, {
      allowedRoots: [repoDir],
      integrationWorktree: repoDir,
      repoRoot: repoDir,
    })
    assert.ok(utShellMirror?.reason && /\.mission/.test(utShellMirror.reason))

    // Non-blocking error handling when `.mission` is a symlink (cannot write safely even as root).
    const hostileRepo = makeTempDir('mirror-hostile-')
    const outsideTarget = makeTempDir('mirror-outside-')
    try {
      symlinkSync(outsideTarget, join(hostileRepo, '.mission'))
      const resErr = await syncRepoMirror({ repoRoot: hostileRepo, plan: completedPlan, mode: 'on-approve' })
      assert.equal(resErr.synced, false)
      assert.ok(typeof resErr.error === 'string' && resErr.error.length > 0)
      assert.equal(resErr.state.error, resErr.error)
      assert.equal(readdirSync(outsideTarget).length, 0)
    } finally {
      rmSync(hostileRepo, { recursive: true, force: true })
      rmSync(outsideTarget, { recursive: true, force: true })
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(dshHomeArtifacts, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 8. Schema v4 Backward Compatibility (v3/v4 legacy + 0.4.2 round-trip)
// ---------------------------------------------------------------------------

test('Schema stays v4: legacy v3/v4 snapshots load cleanly and 0.4.2 additive fields round-trip through state & projection', () => {
  assert.equal(SCHEMA_VERSION, 4)

  // Legacy v3 snapshot without any 0.4.2 fields.
  const legacyV3 = {
    version: 3,
    id: 'leg-1',
    objective: 'Legacy objective',
    phase: 'executing',
    approved: true,
    tasks: [
      { id: 't1', subject: 'S1', description: 'D1', status: 'pending', mode: 'readonly', blockedBy: [] },
    ],
  }
  const migrated = migrateSnapshot(legacyV3)
  assert.equal(migrated.version, 4)
  assert.deepEqual(migrated.designOptions, [])
  assert.deepEqual(migrated.risks, [])
  assert.equal(migrated.capabilities, null)
  assert.deepEqual(migrated.capabilityGrants, [])
  assert.equal(migrated.repoMirror, null)
  assert.equal(migrated.tasks[0].personaSlug, null)
  assert.deepEqual(migrated.tasks[0].skills, [])
  assert.deepEqual(migrated.tasks[0].toolGroups, [])

  const legacyHydrated = hydratePlan(legacyV3)
  const legacyView = buildMissionWireView(legacyHydrated)
  assert.equal(missionProjectionDefinition.wire.viewSchema.parse(legacyView), legacyView)

  // Rich 0.4.2 snapshot round-trip.
  const richPlan = {
    ...legacyHydrated,
    designOptions: [{ title: 'Opt A', summary: 'Use queue', pros: ['Fast'], cons: ['RAM'], chosen: true }],
    risks: [{ risk: 'Drift', mitigation: 'Tests' }],
    capabilities: {
      mode: 'strict',
      toolGroups: ['core-read', 'mnemon-core'],
      extraTools: ['web_search'],
      skills: ['tdd-workflow'],
      hiddenGroups: [{ id: 'mcp:frida', toolCount: 71, estimatedTokens: 12000 }],
      estimatedActiveTokens: 3200,
      estimatedSavedTokens: 12000,
      reason: 'Minimal safe profile',
    },
    capabilityGrants: [{
      id: 'grant-1',
      at: '2026-12-09T11:00:00.000Z',
      target: 'task:t1',
      grantedBy: 'user',
      addedToolGroups: ['mcp:frida'],
      addedTools: [],
      addedSkills: ['tdd-workflow'],
      personaSlug: 'backend-architect',
      reason: 'Need Frida',
    }],
    repoMirror: {
      mode: 'on-approve',
      dir: '.mission/leg-1',
      lastSyncedAt: '2026-12-09T11:00:05.000Z',
      error: null,
    },
    tasks: [{
      ...legacyHydrated.tasks[0],
      personaSlug: 'backend-architect',
      personaName: 'Backend Architect',
      personaEmoji: '🏗️',
      skills: ['tdd-workflow'],
      toolGroups: ['web'],
    }],
    activeJobs: [{
      runId: 'wk-1',
      childId: 'c-1',
      name: 'mw-t1-abc',
      role: 'worker',
      taskId: 't1',
      state: 'running',
      personaSlug: 'backend-architect',
      personaName: 'Backend Architect',
    }],
  }

  const serialized = serializePlan(richPlan)
  assert.equal(serialized.version, 4)
  const hydrated = hydratePlan(serialized)
  const view = buildMissionWireView(hydrated)
  assert.equal(missionProjectionDefinition.wire.viewSchema.parse(view), view)
  assert.equal(view.designOptions[0].title, 'Opt A')
  assert.equal(view.risks[0].risk, 'Drift')
  assert.equal(view.capabilities.estimatedSavedTokens, 12000)
  assert.equal(view.capabilityGrants[0].grantedBy, 'user')
  assert.equal(view.repoMirror.dir, '.mission/leg-1')
  assert.equal(view.tasks[0].personaSlug, 'backend-architect')
  assert.equal(view.tasks[0].personaEmoji, '🏗️')
  assert.equal(view.activeJobs[0].personaSlug, 'backend-architect')
  assert.equal(view.activeJobs[0].personaName, 'Backend Architect')

  // Guard checks for new constants.
  assert.equal(isHardDeniedTool('subagent'), true)
  assert.equal(isHardDeniedTool('undo_savepoint'), true)
  assert.equal(isSensitiveGroup('mcp:frida'), true)
  assert.equal(isSensitiveTool('adb_devices'), true)
  assert.equal(HARD_DENYLIST.has('summon_expert_team'), true)
  assert.equal(SENSITIVE_GROUPS.has('mcp:windows'), true)
  assert.equal(checkReadonlyTool('mnemon_recall', {}, { allowedRoots: ['/tmp'] }), undefined)
})

// ---------------------------------------------------------------------------
// 9. toolIsolation modes ('workers-only' & 'off') + planning research failover/timeout
// ---------------------------------------------------------------------------

test('toolIsolation="workers-only" keeps Lead unrestricted while isolating Workers; "off" skips tools.restrict()', async () => {
  const repoDir = makeTempDir('repo-modes-')
  const stateDir = makeTempDir('state-modes-')
  const h = createFullHarness({
    repoDir,
    stateDir,
    configOverrides: { toolIsolation: 'workers-only', repoMirrorMode: 'off' },
  })
  try {
    const control = await h.start()
    await control.handler({ agent: h.leadAgent, rawInput: 'Workers-only mode check', signal: new AbortController().signal })
    // Lead is NOT restricted in 'workers-only' mode!
    assert.ok(h.root.tools.get('skill', h.leadAgent))
    assert.ok(h.root.tools.get('mcp__frida__attach', h.leadAgent))

    // Planning research child IS restricted!
    const res1 = await control.runPlanningResearch(h.leadAgent, {
      agents: [{ role: 'codebase_scout', focus: 'Scan codebase' }],
    }, new AbortController().signal)
    assert.equal(res1.status, 'started')
    const p1 = control.getPlan(h.leadAgent)
    for (let i = 0; i < 100 && (p1.jobs.size > 0 || p1.planningState === 'researching'); i++) {
      await new Promise(r => setTimeout(r, 10))
    }
    const scoutCall = h.dispatched.find(d => d.label.includes('codebase_scout'))
    assert.ok(scoutCall._observed.visibleTools.includes('read'))
    assert.ok(!scoutCall._observed.visibleTools.includes('skill'))
    assert.ok(!scoutCall._observed.visibleTools.includes('mcp__frida__attach'))
  } finally {
    await h.stop()
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(stateDir, { recursive: true, force: true })
  }

  const repoDir2 = makeTempDir('repo-off-')
  const stateDir2 = makeTempDir('state-off-')
  const h2 = createFullHarness({
    repoDir: repoDir2,
    stateDir: stateDir2,
    configOverrides: { toolIsolation: 'off', repoMirrorMode: 'off' },
  })
  try {
    const control2 = await h2.start()
    await control2.handler({ agent: h2.leadAgent, rawInput: 'Off mode check', signal: new AbortController().signal })
    assert.ok(h2.root.tools.get('skill', h2.leadAgent))
    await control2.runPlanningResearch(h2.leadAgent, {
      agents: [{ role: 'codebase_scout', focus: 'Scan codebase' }],
    }, new AbortController().signal)
    const p2 = control2.getPlan(h2.leadAgent)
    for (let i = 0; i < 100 && (p2.jobs.size > 0 || p2.planningState === 'researching'); i++) {
      await new Promise(r => setTimeout(r, 10))
    }
    const scoutCall2 = h2.dispatched.find(d => d.label.includes('codebase_scout'))
    // In 'off' mode, tools.restrict is not applied so skill stays visible.
    assert.ok(scoutCall2._observed.visibleTools.includes('skill'))
  } finally {
    await h2.stop()
    rmSync(repoDir2, { recursive: true, force: true })
    rmSync(stateDir2, { recursive: true, force: true })
  }
})

test('mission_planning_research fails over across Worker Pool to Lead route, bounds timeouts, and grant set_persona_slug updates task', async () => {
  const repoDir = makeTempDir('repo-failover-')
  const stateDir = makeTempDir('state-failover-')
  const h = createFullHarness({
    repoDir,
    stateDir,
    configOverrides: { repoMirrorMode: 'off' },
  })
  try {
    await h.root.plugin(SystemPrompt, {})
    await h.root.plugin(ToolsService)
    await h.root.plugin(nativeExecutor)
    for (const name of ['read', 'glob', 'grep', 'working_directory']) {
      h.root.tools.register(makeDummyTool(name))
    }
    const leadScope = createScope(h.root, h.leadAgent)
    h.leadAgent.ctx = leadScope.ctx

    const triedModels = []
    let mode = 'failover'
    const customDispatch = async (_ctx, _inv, opts) => {
      triedModels.push(opts.route.model)
      if (mode === 'failover' && opts.route.model !== leadRoute.model) {
        const err = new Error(`model ${opts.route.model} not allowed`)
        err.code = 'MODEL_NOT_ALLOWED'
        throw err
      }
      if (mode === 'timeout') {
        return {
          childId: opts.childId,
          name: opts.name,
          result: new Promise(() => {}), // hangs past timeout
          dispose: async () => {},
        }
      }
      return {
        childId: opts.childId,
        name: opts.name,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Lead fallback succeeded' }] }),
        dispose: async () => {},
      }
    }

    const control = createController(h.root, h.config, {
      stateDir,
      dispatch: customDispatch,
      planningResearchTimeoutMs: 40,
      wakeBatchMs: 0,
    })
    const { registerMissionTools } = await import('../tools.js')
    const disposeTools = registerMissionTools(h.root, control)

    try {
      await control.handler({ agent: h.leadAgent, rawInput: 'Failover research test', signal: new AbortController().signal })
      const failoverPlan = control.getPlan(h.leadAgent)
      const res = await control.runPlanningResearch(h.leadAgent, {
        agents: [{ role: 'capability_curator', focus: 'Test pool failover' }],
      }, new AbortController().signal)
      assert.equal(res.ok, true)
      assert.equal(res.status, 'started')
      const hasLeadFollowup = () => h.followups.some(f =>
        String(f?.content?.[0]?.text ?? '').includes(`${leadRoute.provider}/${leadRoute.model}`))
      for (let i = 0; i < 400 && (failoverPlan.jobs.size > 0 || failoverPlan.planningState === 'researching' || !hasLeadFollowup()); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      assert.equal(failoverPlan.recentJobs[0].state, 'completed')
      assert.ok(hasLeadFollowup())
      assert.ok(triedModels.includes(workerRouteA.model))
      assert.ok(triedModels.includes(workerRouteB.model))
      assert.ok(triedModels.includes(leadRoute.model))

      mode = 'timeout'
      const timed = await control.runPlanningResearch(h.leadAgent, {
        agents: [{ role: 'web_researcher', focus: 'Slow external page' }],
      }, new AbortController().signal)
      assert.equal(timed.ok, true)
      assert.equal(timed.status, 'started')
      for (let i = 0; i < 400 && (failoverPlan.jobs.size > 0 || failoverPlan.planningState === 'researching' || failoverPlan.recentJobs.length < 2); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      assert.equal(failoverPlan.recentJobs[failoverPlan.recentJobs.length - 1].state, 'timeout')

      // Approve plan, then test `set_persona_slug` via `mission_grant_capabilities`.
      mode = 'ok'
      await control.proposePlan(h.leadAgent, {
        title: 'Grant Persona Plan',
        summary: 'Summary',
        tasks: [{ id: 't1', subject: 'Design API', description: 'API task', mode: 'readonly' }],
      }, { signal: new AbortController().signal })
      const grantPersona = await control.grantCapabilities(h.leadAgent, {
        target: 'task:t1',
        set_persona_slug: 'backend-architect',
        add_skills: ['tdd-workflow'],
        reason: 'Assign backend specialist',
      })
      assert.equal(grantPersona.granted, true)
      assert.equal(grantPersona.persona_slug, 'backend-architect')
      const view = control.getMissionView(h.leadAgent)
      assert.equal(view.tasks[0].personaSlug, 'backend-architect')
      assert.equal(view.tasks[0].personaName, 'Backend Architect')
      assert.equal(view.tasks[0].personaEmoji, '🏗️')
      assert.deepEqual(view.tasks[0].skills, ['tdd-workflow'])
    } finally {
      await control.dispose()
      disposeTools()
      await leadScope.dispose()
    }
  } finally {
    await h.root.fiber.dispose()
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 10. Phase 2 verifier regression tests (#1, #2, #4, #5, #6)
// ---------------------------------------------------------------------------

test('Phase 2 regressions: target-scoped grants & Sensitive Gate isolation, addFixTasks security gate, readonly approved non-mutating tool, resume Lead isolation, and Agency defense-in-depth guard', async () => {
  const repoDir = makeTempDir('repo-reg-')
  const stateDir = makeTempDir('state-reg-')
  initGitRepo(repoDir)

  const h = createFullHarness({
    repoDir,
    stateDir,
    configOverrides: { toolIsolation: 'strict', leadAutoApproveSensitive: false, repoMirrorMode: 'on-approve' },
  })

  try {
    const control = await h.start()
    // Register read-only & mutating Notion MCP tools to test #5.
    h.root.tools.register(makeDummyTool('mcp__notion__search', 'Search Notion pages'))
    h.root.tools.register(makeDummyTool('mcp__notion__delete_page', 'Delete Notion page'))

    await control.handler({ agent: h.leadAgent, rawInput: 'Regression test mission', signal: new AbortController().signal })
    await control.proposePlan(h.leadAgent, {
      title: 'Scoped Plan',
      summary: 'Two readonly tasks with separate scopes',
      capabilities: {
        tool_groups: ['core-read', 'mcp:notion'],
        skills: [],
      },
      tasks: [
        { id: 't1', subject: 'Task 1', description: 'First readonly task', mode: 'readonly' },
        { id: 't2', subject: 'Task 2', description: 'Second readonly task', mode: 'readonly' },
      ],
    }, { signal: new AbortController().signal })

    // #1a: Approve sensitive `mcp:frida` + skill `tdd-workflow` ONLY for `task:t1`.
    const asksBefore = h.askCalls.length
    const g1 = await control.grantCapabilities(h.leadAgent, {
      target: 'task:t1',
      add_tool_groups: ['mcp:frida'],
      add_skills: ['tdd-workflow'],
      reason: 'Only t1 needs Frida read & TDD skill',
    })
    assert.equal(g1.granted, true)
    assert.equal(g1.granted_by, 'user')
    assert.equal(h.askCalls.length, asksBefore + 1, 'Sensitive Gate must prompt for task:t1')

    // #1b: Grant for `task:t1` must NOT leak `mcp__frida__attach` to Lead or `task:t2`,
    // and must NOT leak `tdd-workflow` skill to `task:t2`!
    assert.equal(h.root.tools.get('mcp__frida__attach', h.leadAgent), undefined)
    const disp = await control.dispatchTasks(h.leadAgent, { taskIds: ['t1', 't2'] }, new AbortController().signal)
    assert.equal(disp.started.length, 2)
    const callT1 = h.dispatched.find(d => d.label === 'Mission · t1')
    const callT2 = h.dispatched.find(d => d.label === 'Mission · t2')
    assert.ok(callT1._observed.sectionNames.includes('mission:approved-skills'))
    assert.ok(!callT2._observed.sectionNames.includes('mission:approved-skills'), 't1 skill must not leak to sibling t2')
    assert.ok(!callT2._observed.visibleTools.includes('mcp__frida__attach'), 't1 frida grant must not leak to sibling t2')

    // #5: Approved non-mutating non-core tool (`mcp__notion__search`) is BOTH visible
    // via tools.restrict AND allowed by `checkToolGuard` on readonly worker t2, while
    // mutating `mcp__notion__delete_page` and `write` remain denied!
    assert.ok(callT2._observed.visibleTools.includes('mcp__notion__search'))
    assert.ok(!callT2._observed.visibleTools.includes('mcp__notion__delete_page'))
    assert.equal(
      control.checkToolGuard({ agent: callT2._observed.childAgent, name: 'mcp__notion__search', arguments: {} }),
      undefined,
      'Approved non-mutating tool must pass readonly guard',
    )
    assert.equal(
      control.checkToolGuard({ agent: callT2._observed.childAgent, name: 'mcp__notion__delete_page', arguments: {} })?.info?.code,
      'MISSION_READONLY_DENIED',
    )
    assert.equal(
      control.checkToolGuard({ agent: callT2._observed.childAgent, name: 'write', arguments: { file_path: join(repoDir, 'a.txt') } })?.info?.code,
      'MISSION_READONLY_DENIED',
    )

    // #1c: Prior approval for `task:t1` must NOT bypass Sensitive Gate for `lead`, `task:t2`, or `all_workers`!
    const asksBeforeLead = h.askCalls.length
    const gLead = await control.grantCapabilities(h.leadAgent, {
      target: 'lead',
      add_tool_groups: ['mcp:frida'],
      reason: 'Now Lead requests Frida',
    })
    assert.equal(gLead.granted_by, 'user')
    assert.equal(h.askCalls.length, asksBeforeLead + 1, 'Sensitive Gate must re-prompt for Lead')

    const asksBeforeT2 = h.askCalls.length
    const gT2 = await control.grantCapabilities(h.leadAgent, {
      target: 'task:t2',
      add_tool_groups: ['mcp:frida'],
      reason: 'Now t2 requests Frida',
    })
    assert.equal(gT2.granted_by, 'user')
    assert.equal(h.askCalls.length, asksBeforeT2 + 1, 'Sensitive Gate must re-prompt for task:t2')

    // Wait for t1 & t2 settlement before testing #2 (`addFixTasks`).
    await new Promise(r => setTimeout(r, 40))

    // #2: `mission_add_fix_tasks` must reject Hard-Denylist, `core-dev` on readonly, and unapproved Sensitive Groups!
    const taskCountBefore = control.getPlan(h.leadAgent).tasks.length
    await assert.rejects(
      () => control.addFixTasks(h.leadAgent, {
        tasks: [{ id: 'fix-1', subject: 'Bad agency', description: 'desc', mode: 'readonly', tool_groups: ['agency'] }],
      }),
      /Hard-Denylist/,
    )
    await assert.rejects(
      () => control.addFixTasks(h.leadAgent, {
        tasks: [{ id: 'fix-2', subject: 'Bad write', description: 'desc', mode: 'readonly', tool_groups: ['core-dev'] }],
      }),
      /readonly/,
    )
    await assert.rejects(
      () => control.addFixTasks(h.leadAgent, {
        tasks: [{ id: 'fix-3', subject: 'Bypass sensitive', description: 'desc', mode: 'readonly', tool_groups: ['android'] }],
      }),
      /nhóm nhạy cảm chưa được duyệt/,
    )
    assert.equal(control.getPlan(h.leadAgent).tasks.length, taskCountBefore, 'Rejected fix tasks must not mutate plan.tasks')

    // #4: `/mission clear` then `/mission resume <missionId>` re-applies Lead isolation!
    const snapshotPlan = { ...control.getPlan(h.leadAgent), id: 'resm042', paused: true }
    await control.handler({ agent: h.leadAgent, rawInput: 'clear', signal: new AbortController().signal })
    // After clear, Lead has full toolset restored (`skill` visible).
    assert.ok(h.root.tools.get('skill', h.leadAgent), 'Lead toolset restored after clear')

    // Persist an active Mission in another session's storage + history index, then resume it into Lead.
    const { recordMissionHistory } = await import('../history.js')
    const { createMissionStore } = await import('../state.js')
    const rawStore = createMissionStore(stateDir)
    rawStore.save('other-session-1', snapshotPlan)
    await rawStore.flush('other-session-1')
    await recordMissionHistory(stateDir, snapshotPlan, { sessionId: 'other-session-1' })

    const resumed = await control.handler({
      agent: h.leadAgent,
      rawInput: 'resume resm042',
      signal: new AbortController().signal,
    })
    assert.equal(resumed.kind, 'success', resumed.text)
    // Lead isolation MUST be re-applied after `/mission resume <missionId>`!
    assert.equal(h.root.tools.get('skill', h.leadAgent), undefined, 'Lead isolation must be re-applied on /mission resume <id>')

    // #6: Defense-in-depth Agency guard holds even without `tools.restrict()` (`toolIsolation: 'off'`).
    assert.equal(checkMissionLeadTool('summon_expert', {}).allowed, false)
    assert.equal(checkMissionLeadTool('summon_expert', {}).code, 'MISSION_DELEGATION_MANAGED')
    assert.equal(checkMissionLeadTool('summon_experts', {}).allowed, false)
    assert.equal(checkMissionLeadTool('summon_expert_team', {}).allowed, false)
    assert.equal(checkReadonlyTool('summon_experts', {}, { allowedRoots: [repoDir] })?.info?.code, 'MISSION_READONLY_DENIED')
    assert.equal(classifyToolGroup('open_custom_expert_editor'), 'agency')
    assert.equal(classifyToolGroup('open_expert_team_editor'), 'agency')
    assert.equal(HARD_DENYLIST.has('open_custom_expert_editor'), true)
    assert.equal(HARD_DENYLIST.has('open_expert_team_editor'), true)
  } finally {
    await h.stop()
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('0.5.1 capabilities.js: vetted search/docs MCPs auto-admit in planning/research and hiddenGroups excludes internal/disabled tools', async () => {
  const {
    READONLY_RESEARCH_MCP_GROUPS,
    resolvePlanningResearchMcpTools,
    buildRoleAllowlist,
    computeCapabilitiesSummary,
  } = await import('../capabilities.js')

  for (const grp of ['mcp:exa', 'mcp:tavily', 'mcp:context7', 'mcp:brave', 'mcp:perplexity', 'mcp:firecrawl', 'mcp:fetch', 'mcp:deepwiki']) {
    assert.ok(READONLY_RESEARCH_MCP_GROUPS.has(grp))
  }

  const tools = new Map([
    ['read', { name: 'read', groupId: 'core-read', estimatedTokens: 120 }],
    ['glob', { name: 'glob', groupId: 'core-read', estimatedTokens: 100 }],
    ['grep', { name: 'grep', groupId: 'core-read', estimatedTokens: 100 }],
    ['working_directory', { name: 'working_directory', groupId: 'core-read', estimatedTokens: 60 }],
    ['web_search', { name: 'web_search', groupId: 'web', estimatedTokens: 150 }],
    ['web_fetch', { name: 'web_fetch', groupId: 'web', estimatedTokens: 150 }],
    ['mission_fs_inspect', { name: 'mission_fs_inspect', groupId: 'core-read', estimatedTokens: 200 }],
    ['mission_git_inspect', { name: 'mission_git_inspect', groupId: 'git', estimatedTokens: 180 }],
    ['mission_worker_escalate', { name: 'mission_worker_escalate', groupId: 'mission-worker', estimatedTokens: 190 }],
    ['mission_propose_plan', { name: 'mission_propose_plan', groupId: 'mission-lead', estimatedTokens: 210 }],
    ['mcp__exa__search', { name: 'mcp__exa__search', groupId: 'mcp:exa', estimatedTokens: 240 }],
    ['mcp__exa__write_file', { name: 'mcp__exa__write_file', groupId: 'mcp:exa', estimatedTokens: 240 }],
    ['tavily_search', { name: 'tavily_search', groupId: 'mcp:tavily', estimatedTokens: 220 }],
    ['mcp__context7__query-docs', { name: 'mcp__context7__query-docs', groupId: 'mcp:context7', estimatedTokens: 220 }],
    ['mcp__my-docs__lookup', { name: 'mcp__my-docs__lookup', groupId: 'mcp:my-docs', estimatedTokens: 200 }],
    ['mcp__frida__attach', { name: 'mcp__frida__attach', groupId: 'mcp:frida', estimatedTokens: 300 }],
    ['adb_shell', { name: 'adb_shell', groupId: 'android', estimatedTokens: 300 }],
  ])
  const catalog = { toolsByName: tools }

  const resolved = resolvePlanningResearchMcpTools(catalog, ['mcp:my-docs', 'mcp:frida', 'android'])
  assert.deepEqual(resolved, [
    'mcp__context7__query-docs',
    'mcp__exa__search',
    'mcp__my-docs__lookup',
    'tavily_search',
  ])
  assert.equal(resolved.includes('mcp__exa__write_file'), false)
  assert.equal(resolved.includes('mcp__frida__attach'), false)
  assert.equal(resolved.includes('adb_shell'), false)

  const leadAllow = new Set(buildRoleAllowlist('lead_planning', { catalog, planningMcpGroups: ['mcp:my-docs'] }))
  assert.ok(leadAllow.has('mcp__exa__search'))
  assert.ok(leadAllow.has('tavily_search'))
  assert.ok(leadAllow.has('mcp__context7__query-docs'))
  assert.ok(leadAllow.has('mcp__my-docs__lookup'))
  assert.equal(leadAllow.has('mcp__exa__write_file'), false)

  const researcherAllow = new Set(buildRoleAllowlist('research_web_researcher', { catalog, planningMcpGroups: ['mcp:my-docs'] }))
  assert.ok(researcherAllow.has('mcp__exa__search'))
  assert.ok(researcherAllow.has('tavily_search'))
  assert.ok(researcherAllow.has('mcp__my-docs__lookup'))

  const capSummary = computeCapabilitiesSummary({
    toolIsolation: 'strict',
    activeToolNames: ['read', 'glob', 'grep', 'working_directory', 'web_search', 'web_fetch'],
    toolGroups: ['core-read'],
    catalog,
    isGitReady: false,
    fsInspectActive: false,
  })
  const hiddenIds = capSummary.hiddenGroups.map(g => g.id)
  assert.equal(hiddenIds.includes('core-read'), false, 'disabled mission_fs_inspect must not produce false core-read (1)')
  assert.equal(hiddenIds.includes('mission-worker'), false, 'worker-only mission_worker_escalate must not appear in hiddenGroups')
  assert.equal(hiddenIds.includes('mission-lead'), false, 'lead-only tools must not appear in hiddenGroups')
  assert.equal(hiddenIds.includes('git'), false, 'disabled mission_git_inspect on non-Git repos must not pollute hiddenGroups')
})
