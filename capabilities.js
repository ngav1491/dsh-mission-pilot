// Dynamic capability catalog, role-based tool & prompt isolation, 332 Agency
// persona lookup/sanitization, and approved skill injection for Mission Pilot.
//
// Designed cleanly with zero hard dependencies on optional DSH host plugins
// (`skills`, `agencyAgentsLibrary`, `agencyAgentsPersona`, `tools.restrict`,
// `systemPrompt.suppressRuntimeContext`) so it degrades gracefully anywhere
// and can be extracted into a standalone `dsh-capability-curator` package later.
import { readdirSync } from 'node:fs'
import { extname } from 'node:path'
import { READONLY_DENIED_TOOLS } from './guard.js'
import { resolveAgentPresetScope } from './schema.js'
import { clipText, isPlainObject } from './util.js'

export const DEFAULT_MAX_PERSONA_CHARS = 6_000
export const DEFAULT_MAX_SKILL_CHARS = 6_000
export const DEFAULT_MAX_TOTAL_SKILL_CHARS = 16_000

/** Tools that Mission Pilot MUST NEVER grant to Lead or any Worker/Validator. */
export const HARD_DENYLIST = Object.freeze(new Set([
  'subagent',
  'subagent_fork',
  'spawn_subagent',
  'create_agent',
  'workflow',
  'interrupt_agent',
  'plugin_manager',
  'summon_expert',
  'summon_experts',
  'summon_expert_team',
  'get_expert_team',
  'list_expert_teams',
  'open_custom_expert_editor',
  'open_expert_team_editor',
  'team_task_create',
  'team_task_update',
  'create_goal',
  'update_goal',
  'complete_goal',
  'clear_goal',
  'disarm_goal',
]))

const UNDO_TOOL_RE = /^undo(?:_|$)/iu

/** Groups that require user approval on dynamic grant unless `leadAutoApproveSensitive === true`. */
export const SENSITIVE_GROUPS = Object.freeze(new Set([
  'mcp:frida',
  'mcp:windows',
  'android',
]))

/**
 * Vetted search/documentation MCP groups whose read-only tools are automatically
 * admitted during `planning` (Lead) and `research_web_researcher`.
 */
export const READONLY_RESEARCH_MCP_GROUPS = Object.freeze(new Set([
  'mcp:exa',
  'mcp:tavily',
  'mcp:context7',
  'mcp:brave',
  'mcp:brave-search',
  'mcp:perplexity',
  'mcp:firecrawl',
  'mcp:fetch',
  'mcp:deepwiki',
  'mcp:ref',
  'mcp:searxng',
  'mcp:kagi',
  'mcp:duckduckgo',
  'mcp:serper',
]))

export const CORE_READ_TOOLS = Object.freeze([
  'read',
  'read_image',
  'glob',
  'grep',
  'working_directory',
  'mission_git_inspect',
  'mission_fs_inspect',
  'present',
  'read_file',
  'view_file',
  'list_dir',
  'search_files',
  'find_by_name',
  'grep_search',
])

export const CORE_DEV_TOOLS = Object.freeze([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'multi_edit',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'patch_file',
  'move_file',
  'rename_file',
  'mkdir',
  'notebook_edit',
  'bash',
  'bash_persistent',
  'pwsh',
  'pwsh_persistent',
  'job_list',
  'job_output',
  'job_kill',
  'terminal',
  'terminal_open',
  'terminal_send',
  'terminal_signal',
  'terminal_close',
])

export const WEB_TOOLS = Object.freeze([
  'web_search',
  'web_fetch',
])

export const MNEMON_READ_TOOLS = Object.freeze([
  'mnemon_recall',
  'mnemon_document_search',
  'mnemon_related',
])

export const MNEMON_CORE_TOOLS = Object.freeze([
  'mnemon_recall',
  'mnemon_document_search',
  'mnemon_related',
  'mnemon_remember',
  'mnemon_runtime_memory',
])

export const MISSION_LEAD_PLANNING_TOOLS = Object.freeze([
  'mission_advise_plan',
  'mission_critic_plan',
  'mission_propose_plan',
  'mission_planning_research',
  'mission_catalog_search',
  'mission_git_inspect',
  'mission_fs_inspect',
  'mission_inspect_artifact',
  'ask_user_question',
])

export const MISSION_LEAD_TOOLS = Object.freeze([
  'mission_advise_plan',
  'mission_critic_plan',
  'mission_propose_plan',
  'mission_dispatch',
  'mission_integrate',
  'mission_validate',
  'mission_add_fix_tasks',
  'mission_complete',
  'mission_git_inspect',
  'mission_inspect_artifact',
  'mission_catalog_search',
  'mission_planning_research',
  'mission_grant_capabilities',
  'ask_user_question',
])

export const PLANNING_CRITIC_BASE_TOOLS = Object.freeze([
  'read',
  'glob',
  'grep',
  'working_directory',
  'structured_output',
  'mnemon_recall',
  'mnemon_document_search',
])

export const PLANNING_ADVISOR_BASE_TOOLS = PLANNING_CRITIC_BASE_TOOLS

const CORE_READ_SET = new Set(CORE_READ_TOOLS)
const CORE_DEV_SET = new Set(CORE_DEV_TOOLS)
const WEB_SET = new Set(WEB_TOOLS)
const MNEMON_READ_SET = new Set(MNEMON_READ_TOOLS)
const MNEMON_CORE_SET = new Set(MNEMON_CORE_TOOLS)
const MISSION_LEAD_SET = new Set(MISSION_LEAD_TOOLS)

const MUTATING_TOOL_RE = /(?:^|_)(?:write|edit|create|delete|remove|update|apply|patch|move|rename|mkdir|install|uninstall|exec|execute|shell|kill|send|interrupt|spawn|dispatch|complete|remember|save|set|put|post|push|commit|reset|restore|format|inject|hook|attach|click|type|press|tap|swipe|input)(?:_|$)/iu
const SHELL_TOOL_RE = /(?:^|_)(?:bash|pwsh|terminal|shell)(?:_|$)/iu

/** True if a tool is unconditionally forbidden from being granted inside a Mission. */
export function isHardDeniedTool(toolName) {
  if (typeof toolName !== 'string' || !toolName) return false
  return HARD_DENYLIST.has(toolName) || UNDO_TOOL_RE.test(toolName)
}

/** True if a group ID is unconditionally hard-denied. */
export function isHardDeniedGroup(groupId) {
  return groupId === 'agency' || groupId === 'undo'
}

/** True if a group ID belongs to SENSITIVE_GROUPS. */
export function isSensitiveGroup(groupId) {
  return typeof groupId === 'string' && SENSITIVE_GROUPS.has(groupId)
}

/** True if a tool name belongs to a sensitive tool group. */
export function isSensitiveTool(toolName) {
  return isSensitiveGroup(classifyToolGroup(toolName))
}

/** True if a tool can mutate files, execute shells, or perform side-effectful writes. */
export function isWriteOrMutatingTool(toolName) {
  if (typeof toolName !== 'string' || !toolName) return false
  if (CORE_READ_SET.has(toolName) || WEB_SET.has(toolName) || MNEMON_READ_SET.has(toolName)) return false
  if (toolName === 'mission_catalog_search' || toolName === 'mission_inspect_artifact' || toolName === 'structured_output' || toolName === 'mission_worker_escalate' || toolName === 'mission_advise_plan' || toolName === 'mission_critic_plan' || toolName === 'todo_write') {
    return false
  }
  if (READONLY_DENIED_TOOLS.has(toolName) || CORE_DEV_SET.has(toolName)) return true
  if (toolName === 'mnemon_remember' || toolName === 'mnemon_runtime_memory') return true
  if (SHELL_TOOL_RE.test(toolName) || MUTATING_TOOL_RE.test(toolName)) return true
  return false
}

/** Map a tool name to its canonical primary capability group ID. */
export function classifyToolGroup(toolName) {
  if (typeof toolName !== 'string' || !toolName) return 'other'
  if (toolName === 'mission_git_inspect' || toolName === 'mission_fs_inspect') return 'core-read'
  if (toolName === 'mission_worker_escalate') return 'mission-worker'
  if (MISSION_LEAD_SET.has(toolName)) return 'mission-lead'
  if (CORE_READ_SET.has(toolName)) return 'core-read'
  if (CORE_DEV_SET.has(toolName)) return 'core-dev'
  if (WEB_SET.has(toolName)) return 'web'
  if (MNEMON_CORE_SET.has(toolName)) return 'mnemon-core'
  if (/^mnemon_/iu.test(toolName)) return 'mnemon-extra'
  if (toolName === 'skill') return 'skills'
  if (toolName === 'todo_write') return 'todo'
  if (UNDO_TOOL_RE.test(toolName)) return 'undo'
  if (/^(?:summon_expert|get_expert|list_expert|propose_custom_expert|propose_expert_team|open_custom_expert_editor|open_expert_team_editor|agency_)/iu.test(toolName)) {
    return 'agency'
  }
  if (/^(?:agy_staff|staff_)/iu.test(toolName)) return 'agy-staff'
  if (/^(?:adb_|android_|apk_|jadx_|dex_|smali_|emulator_|mcp__android)/iu.test(toolName)) return 'android'
  if (/^(?:frida_|mcp__frida|mcp:frida)/iu.test(toolName)) return 'mcp:frida'
  if (/^(?:rea_|mcp__rea|mcp:rea)/iu.test(toolName)) return 'mcp:rea'
  if (/^(?:win_|windows_|uia_|mcp__windows|mcp:windows)/iu.test(toolName)) return 'mcp:windows'
  if (/^(?:notion_|mcp__notion|mcp:notion)/iu.test(toolName)) return 'mcp:notion'
  if (/^(?:exa_|mcp__exa|mcp:exa)/iu.test(toolName)) return 'mcp:exa'
  if (/^(?:tavily_|mcp__tavily|mcp:tavily)/iu.test(toolName)) return 'mcp:tavily'
  if (/^(?:context7_|mcp__context7|mcp:context7)/iu.test(toolName)) return 'mcp:context7'
  if (/^(?:brave_|mcp__brave|mcp:brave)/iu.test(toolName)) return 'mcp:brave'
  if (/^(?:perplexity_|mcp__perplexity|mcp:perplexity)/iu.test(toolName)) return 'mcp:perplexity'
  if (/^(?:firecrawl_|mcp__firecrawl|mcp:firecrawl)/iu.test(toolName)) return 'mcp:firecrawl'
  if (/^(?:deepwiki_|mcp__deepwiki|mcp:deepwiki)/iu.test(toolName)) return 'mcp:deepwiki'
  if (/^(?:ego_|browser_|playwright_|puppeteer_|cdp_|mcp__ego|mcp__browser|mcp__playwright)/iu.test(toolName)) {
    return 'ego-browser'
  }
  const mcpDouble = /^mcp__([a-zA-Z0-9_-]+)__/u.exec(toolName)
  if (mcpDouble && mcpDouble[1]) return `mcp:${mcpDouble[1].toLowerCase()}`
  const mcpColon = /^mcp:([a-zA-Z0-9_-]+):/u.exec(toolName)
  if (mcpColon && mcpColon[1]) return `mcp:${mcpColon[1].toLowerCase()}`
  if (toolName === 'list_mcp_resources' || toolName === 'list_mcp_resource_templates' || toolName === 'read_mcp_resource') {
    return 'mcp-resources'
  }
  if (/^office_/iu.test(toolName)) return 'office'
  if (/^schedule_/iu.test(toolName)) return 'schedule'
  if (/^(?:session_|cordis_inspect_|list_agents|list_subagent_models|get_goal)/iu.test(toolName)) return 'session'
  if (HARD_DENYLIST.has(toolName)) return 'restricted'
  return 'other'
}

/** Estimate tokens occupied by one tool's schema (JSON chars / 4, minimum 1). */
export function estimateToolTokens(definition) {
  if (!definition || typeof definition !== 'object') return 0
  try {
    const schema = {
      name: String(definition.name ?? ''),
      description: typeof definition.description === 'string' ? definition.description : '',
      parameters: definition.parameters ?? {},
    }
    const chars = JSON.stringify(schema).length
    return Math.max(1, Math.ceil(chars / 4))
  } catch {
    return 1
  }
}

/**
 * 0-token synchronous root-level scan of `repoRoot` to detect project markers
 * and suggest initial capability groups without invoking an LLM.
 */
export function buildRepoFingerprint(
  repoRoot,
  {
    platform = process.platform,
    gitState = undefined,
    fsFallbackActive = false,
  } = {},
) {
  const result = {
    repoRoot: typeof repoRoot === 'string' && repoRoot.trim() ? repoRoot.trim() : null,
    platform,
    gitState: typeof gitState === 'string' && gitState ? gitState : 'no_git',
    fsFallbackActive: Boolean(fsFallbackActive),
    markers: [],
    ecosystems: [],
    suggestedToolGroups: ['core-read', 'core-dev'],
    topEntries: [],
  }
  if (!result.repoRoot) return result

  let entries
  try {
    entries = readdirSync(result.repoRoot, { withFileTypes: true })
  } catch {
    return result
  }

  const names = entries.map(entry => entry.name).sort()
  result.topEntries = names.slice(0, 60)
  const nameSet = new Set(names)
  if (!gitState) {
    result.gitState = nameSet.has('.git') ? 'ready' : 'no_git'
  }
  const markers = new Set()
  const ecosystems = new Set()
  const suggested = new Set(['core-read'])

  const addIf = (cond, marker, eco) => {
    if (!cond) return
    if (marker) markers.add(marker)
    if (eco) ecosystems.add(eco)
  }

  addIf(nameSet.has('.git'), '.git', 'git')
  addIf(nameSet.has('package.json'), 'package.json', 'node')
  addIf(nameSet.has('tsconfig.json'), 'tsconfig.json', 'typescript')
  addIf(nameSet.has('cordis.patch.yml'), 'cordis.patch.yml', 'dsh-plugin')
  addIf(nameSet.has('manifest.json'), 'manifest.json', 'manifest')
  addIf(nameSet.has('pyproject.toml'), 'pyproject.toml', 'python')
  addIf(nameSet.has('requirements.txt'), 'requirements.txt', 'python')
  addIf(nameSet.has('setup.py'), 'setup.py', 'python')
  addIf(nameSet.has('Cargo.toml'), 'Cargo.toml', 'rust')
  addIf(nameSet.has('go.mod'), 'go.mod', 'go')
  addIf(nameSet.has('Dockerfile') || nameSet.has('docker-compose.yml') || nameSet.has('docker-compose.yaml') || nameSet.has('compose.yml'), 'Dockerfile', 'docker')
  addIf(nameSet.has('.obsidian'), '.obsidian', 'obsidian')
  addIf(nameSet.has('Makefile') || nameSet.has('CMakeLists.txt'), 'Makefile', 'native')

  for (const name of names) {
    if (/^build\.gradle(?:\.kts)?$/iu.test(name) || /^settings\.gradle(?:\.kts)?$/iu.test(name) || name === 'AndroidManifest.xml') {
      markers.add(name)
      ecosystems.add('android')
    }
    const ext = extname(name).toLowerCase()
    if (ext === '.apk' || ext === '.aab') {
      markers.add(`*${ext}`)
      ecosystems.add('android-binary')
    }
    if (/^next\.config\./iu.test(name)) {
      markers.add(name)
      ecosystems.add('nextjs')
    }
    if (/^vite\.config\./iu.test(name)) {
      markers.add(name)
      ecosystems.add('vite')
    }
  }

  const isPureVault = ecosystems.has('obsidian') && !ecosystems.has('node') && !ecosystems.has('python')
    && !ecosystems.has('rust') && !ecosystems.has('go') && !ecosystems.has('android')
  if (!isPureVault) suggested.add('core-dev')
  if (ecosystems.has('obsidian')) suggested.add('mnemon-read')
  if (ecosystems.has('android') || ecosystems.has('android-binary')) {
    suggested.add('android')
  }

  result.markers = [...markers].sort()
  result.ecosystems = [...ecosystems].sort()
  result.suggestedToolGroups = [...suggested]
  return result
}

function safeGetService(ctxObj, name) {
  if (!ctxObj || typeof ctxObj !== 'object') return undefined
  if (typeof ctxObj.get === 'function') {
    try {
      const svc = ctxObj.get(name)
      if (svc !== undefined) return svc
    } catch { /* fall through */ }
  }
  try {
    return ctxObj[name]
  } catch {
    return undefined
  }
}

function collectGlobalToolDefinitions(ctx, scope = undefined) {
  const tools = safeGetService(ctx, 'tools')
  if (!tools || typeof tools !== 'object') return { hasTools: false, defs: [] }
  const defByName = new Map()
  const addItems = raw => {
    for (const item of Array.isArray(raw) ? raw : []) {
      const normalized = typeof item === 'string'
        ? (item ? { name: item, description: '', parameters: {} } : null)
        : (item && typeof item === 'object' && typeof item.name === 'string' && item.name ? item : null)
      if (!normalized) continue
      const prev = defByName.get(normalized.name)
      if (!prev || (!prev.description && normalized.description)) {
        defByName.set(normalized.name, normalized)
      }
    }
  }
  try {
    if (typeof tools.definitions === 'function') {
      addItems(tools.definitions())
      if (scope) {
        const presetScope = resolveAgentPresetScope(scope)
        if (presetScope && presetScope !== scope) {
          addItems(tools.definitions(presetScope))
        }
        addItems(tools.definitions(scope))
      }
    } else if (typeof tools.view === 'function') {
      const view = tools.view()
      addItems(view?.visible instanceof Map ? [...view.visible.values()] : [])
      if (scope) {
        const scopedView = tools.view(scope)
        addItems(scopedView?.visible instanceof Map ? [...scopedView.visible.values()] : [])
        if (scopedView?.restrictableNames instanceof Set) addItems([...scopedView.restrictableNames])
      }
    } else if (typeof tools.getAll === 'function') {
      addItems(tools.getAll())
      if (scope) {
        const presetScope = resolveAgentPresetScope(scope)
        if (presetScope && presetScope !== scope) {
          addItems(tools.getAll(presetScope))
        }
        addItems(tools.getAll(scope))
      }
      if (defByName.size <= 1 && defByName.has('run_code') && typeof tools.visible === 'function') {
        const globalVis = tools.visible()
        addItems(globalVis instanceof Map ? [...globalVis.values()] : [])
        if (scope) {
          const scopedVis = tools.visible(scope)
          addItems(scopedVis instanceof Map ? [...scopedVis.values()] : [])
        }
      }
    } else if (typeof tools.schemas === 'function') {
      addItems(tools.schemas())
      if (scope) addItems(tools.schemas(scope))
    } else if (typeof tools.list === 'function') {
      addItems(tools.list())
    }
  } catch {
    if (defByName.size === 0) return { hasTools: true, defs: [] }
  }
  return { hasTools: true, defs: [...defByName.values()] }
}

function normalizeAgencyExperts(rawCatalog) {
  let list = []
  if (Array.isArray(rawCatalog)) {
    list = rawCatalog
  } else if (rawCatalog instanceof Map) {
    list = [...rawCatalog.values()]
  } else if (isPlainObject(rawCatalog) && Array.isArray(rawCatalog.experts)) {
    list = rawCatalog.experts
  }
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const slug = typeof item.slug === 'string' ? item.slug.trim() : ''
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    out.push({
      slug,
      name: typeof item.name === 'string' ? item.name.trim() : slug,
      nameEn: typeof item.nameEn === 'string' ? item.nameEn.trim() : (typeof item.name === 'string' ? item.name.trim() : slug),
      description: typeof item.description === 'string' ? item.description.trim() : '',
      descriptionEn: typeof item.descriptionEn === 'string' ? item.descriptionEn.trim() : (typeof item.description === 'string' ? item.description.trim() : ''),
      emoji: typeof item.emoji === 'string' ? item.emoji.trim() : '',
      division: typeof item.division === 'string' ? item.division.trim() : '',
      divisionZh: typeof item.divisionZh === 'string' ? item.divisionZh.trim() : '',
      custom: Boolean(item.custom),
      conflict: Boolean(item.conflict),
    })
  }
  return out
}

/**
 * Inspect live global tools, installed Skills, and the 332 Agency personas catalog.
 * Reads global tool definitions (no agent scope) so even a restricted Lead can
 * discover hidden capabilities accurately.
 */
export async function discoverCapabilitiesCatalog(ctx, cwd = undefined, signal = undefined, { scope = undefined, includeSkills = true, includeExperts = true } = {}) {
  const { hasTools, defs } = collectGlobalToolDefinitions(ctx, scope)
  const toolsByName = new Map()
  const primaryGroupMap = new Map()
  let totalEstimatedTokens = 0

  for (const def of defs) {
    const name = def.name
    const groupId = classifyToolGroup(name)
    const estimatedTokens = estimateToolTokens(def)
    const entry = {
      name,
      groupId,
      estimatedTokens,
      description: typeof def.description === 'string' ? clipText(def.description, 200) : '',
      sensitive: isSensitiveGroup(groupId),
      hardDenied: isHardDeniedTool(name),
    }
    toolsByName.set(name, entry)
    totalEstimatedTokens += estimatedTokens
    let group = primaryGroupMap.get(groupId)
    if (!group) {
      group = {
        id: groupId,
        tools: [],
        toolCount: 0,
        estimatedTokens: 0,
        sensitive: isSensitiveGroup(groupId),
        hardDenied: isHardDeniedGroup(groupId),
      }
      primaryGroupMap.set(groupId, group)
    }
    group.tools.push(name)
    group.toolCount++
    group.estimatedTokens += estimatedTokens
  }

  for (const group of primaryGroupMap.values()) {
    group.tools.sort()
  }

  const primaryGroups = [...primaryGroupMap.values()].sort((a, b) => a.id.localeCompare(b.id))
  const toolGroups = primaryGroups.map(g => ({ ...g, tools: [...g.tools] }))

  // Expose `mnemon-read` (3-tool subset of `mnemon-core`) as an explicit selectable group.
  const installedMnemonRead = MNEMON_READ_TOOLS.filter(name => toolsByName.has(name)).sort()
  if (installedMnemonRead.length > 0 && !primaryGroupMap.has('mnemon-read')) {
    const tokens = installedMnemonRead.reduce((sum, name) => sum + (toolsByName.get(name)?.estimatedTokens ?? 0), 0)
    toolGroups.push({
      id: 'mnemon-read',
      tools: [...installedMnemonRead],
      toolCount: installedMnemonRead.length,
      estimatedTokens: tokens,
      sensitive: false,
      hardDenied: false,
      subsetOf: 'mnemon-core',
    })
    toolGroups.sort((a, b) => a.id.localeCompare(b.id))
  }

  // Skills service (optional).
  const skillsService = ctx?.get?.('skills')
  let skills = []
  if (includeSkills && skillsService && typeof skillsService.list === 'function') {
    try {
      const listed = await skillsService.list({
        ...(cwd ? { cwd } : {}),
        ...(signal ? { signal } : {}),
        ...(scope ? { scope } : {}),
      })
      if (Array.isArray(listed)) {
        skills = listed
          .filter(item => item && typeof item.name === 'string' && item.invocation?.modelInvocable !== false)
          .map(item => ({
            name: item.name,
            description: typeof item.description === 'string' ? clipText(item.description, 240) : '',
            provider: typeof item.provider === 'string' ? item.provider : null,
          }))
      }
    } catch { /* optional service */ }
  }

  // Agency Agents Library service (optional).
  const agencyLib = ctx?.get?.('agencyAgentsLibrary')
  let experts = []
  if (includeExperts && agencyLib && typeof agencyLib.catalog === 'function') {
    try {
      const raw = await agencyLib.catalog()
      experts = normalizeAgencyExperts(raw)
    } catch { /* optional service */ }
  }

  const agencyPersona = ctx?.get?.('agencyAgentsPersona')

  return {
    toolsByName,
    toolGroups,
    primaryGroups,
    skills,
    experts,
    totalTools: toolsByName.size,
    totalEstimatedTokens,
    services: {
      hasTools,
      hasSkills: Boolean(skillsService && typeof skillsService.list === 'function'),
      hasAgencyLibrary: Boolean(agencyLib && typeof agencyLib.catalog === 'function'),
      hasAgencyPersona: Boolean(agencyPersona && typeof agencyPersona.getPrompt === 'function'),
    },
  }
}

/** Expand a list of group IDs + extra tool names into a filtered allowlist. */
export function expandToolAllowlist({ groups = [], extraTools = [], catalog = null, readonly = false } = {}) {
  const allow = new Set()
  const rejectedHardDenied = []
  const rejectedReadonlyWrite = []
  const groupById = new Map((catalog?.toolGroups ?? []).map(g => [g.id, g]))

  const addTool = name => {
    const clean = typeof name === 'string' ? name.trim() : ''
    if (!clean || clean === 'run_code') return
    if (isHardDeniedTool(clean)) {
      rejectedHardDenied.push(clean)
      return
    }
    if (readonly && isWriteOrMutatingTool(clean)) {
      rejectedReadonlyWrite.push(clean)
      return
    }
    allow.add(clean)
  }

  const staticGroupMap = {
    'core-read': CORE_READ_TOOLS,
    'core-dev': CORE_DEV_TOOLS,
    web: WEB_TOOLS,
    'mnemon-read': MNEMON_READ_TOOLS,
    'mnemon-core': MNEMON_CORE_TOOLS,
    'mission-lead': MISSION_LEAD_TOOLS,
    skills: ['skill'],
  }

  for (const rawGroup of Array.isArray(groups) ? groups : []) {
    const groupId = typeof rawGroup === 'string' ? rawGroup.trim() : ''
    if (!groupId) continue
    if (isHardDeniedGroup(groupId)) {
      rejectedHardDenied.push(`group:${groupId}`)
      continue
    }
    if (readonly && groupId === 'core-dev') {
      rejectedReadonlyWrite.push(`group:${groupId}`)
      continue
    }
    const discovered = groupById.get(groupId)
    let matched = false
    if (discovered && Array.isArray(discovered.tools)) {
      for (const toolName of discovered.tools) addTool(toolName)
      matched = true
    }
    if (Object.hasOwn(staticGroupMap, groupId)) {
      for (const toolName of staticGroupMap[groupId]) addTool(toolName)
      matched = true
    }
    if (!matched && catalog?.toolsByName instanceof Map) {
      for (const [toolName, info] of catalog.toolsByName.entries()) {
        if (info.groupId === groupId) addTool(toolName)
      }
    }
  }

  for (const extra of Array.isArray(extraTools) ? extraTools : []) {
    addTool(extra)
  }

  return {
    allow: [...allow].sort(),
    rejectedHardDenied: [...new Set(rejectedHardDenied)],
    rejectedReadonlyWrite: [...new Set(rejectedReadonlyWrite)],
  }
}

/**
 * Resolve read-only search/docs MCP tools from `READONLY_RESEARCH_MCP_GROUPS`
 * plus any caller-configured `extraGroups`, rejecting Hard-Denylist,
 * `SENSITIVE_GROUPS`, and mutating/shell tools.
 */
export function resolvePlanningResearchMcpTools(catalog, extraGroups = []) {
  if (!catalog || !(catalog.toolsByName instanceof Map) || catalog.toolsByName.size === 0) {
    return []
  }
  const allowedGroups = new Set(READONLY_RESEARCH_MCP_GROUPS)
  for (const rawGroup of Array.isArray(extraGroups) ? extraGroups : []) {
    const groupId = typeof rawGroup === 'string' ? rawGroup.trim().toLowerCase() : ''
    if (!groupId) continue
    if (isHardDeniedGroup(groupId) || isSensitiveGroup(groupId)) continue
    allowedGroups.add(groupId)
  }
  const tools = new Set()
  for (const [toolName, info] of catalog.toolsByName.entries()) {
    if (!toolName || !info || !allowedGroups.has(info.groupId)) continue
    if (isHardDeniedTool(toolName) || isWriteOrMutatingTool(toolName) || READONLY_DENIED_TOOLS.has(toolName)) {
      continue
    }
    tools.add(toolName)
  }
  return [...tools].sort()
}

/**
 * Compute the wire-contract `capabilities` summary strictly from live global
 * tool definitions (no double counting and no fabricated token counts).
 */
export function computeCapabilitiesSummary({
  mode = 'strict',
  activeToolNames = [],
  toolGroups = [],
  extraTools = [],
  skills = [],
  catalog = null,
  reason = null,
  ignoreInternalTools = null,
  isGitReady = true,
  fsInspectActive = false,
} = {}) {
  const cleanGroups = [...new Set((Array.isArray(toolGroups) ? toolGroups : []).map(s => String(s ?? '').trim()).filter(Boolean))]
  const cleanExtra = [...new Set((Array.isArray(extraTools) ? extraTools : []).map(s => String(s ?? '').trim()).filter(Boolean))]
  const cleanSkills = [...new Set((Array.isArray(skills) ? skills : []).map(s => String(s ?? '').trim()).filter(Boolean))]

  const base = {
    mode: mode === 'workers-only' || mode === 'off' ? mode : 'strict',
    toolGroups: cleanGroups,
    extraTools: cleanExtra,
    skills: cleanSkills,
    hiddenGroups: [],
    reason: typeof reason === 'string' && reason.trim() ? clipText(reason.trim(), 600) : null,
  }

  if (!catalog || !(catalog.toolsByName instanceof Map) || catalog.toolsByName.size === 0) {
    return base
  }

  const activeSet = new Set(Array.isArray(activeToolNames) ? activeToolNames : [])
  const ignoredSet = new Set(
    ignoreInternalTools instanceof Set
      ? ignoreInternalTools
      : (Array.isArray(ignoreInternalTools) ? ignoreInternalTools : []),
  )
  const hiddenByGroup = new Map()
  let estimatedActiveTokens = 0
  let estimatedSavedTokens = 0

  for (const [toolName, info] of catalog.toolsByName.entries()) {
    const tokens = Number.isFinite(info.estimatedTokens) ? info.estimatedTokens : 0
    const groupId = info.groupId || 'other'
    if (base.mode === 'off' || activeSet.has(toolName)) {
      estimatedActiveTokens += tokens
    } else {
      // Skip internal Mission role-exclusive tools and disabled environment
      // fallbacks so `hiddenGroups` reflects only genuine pruned capabilities.
      if (
        ignoredSet.has(toolName)
        || groupId === 'mission-worker'
        || groupId === 'mission-lead'
        || (fsInspectActive === false && toolName === 'mission_fs_inspect')
        || (isGitReady === false && toolName === 'mission_git_inspect')
      ) {
        continue
      }
      estimatedSavedTokens += tokens
      let bucket = hiddenByGroup.get(groupId)
      if (!bucket) {
        bucket = { id: groupId, toolCount: 0, estimatedTokens: 0 }
        hiddenByGroup.set(groupId, bucket)
      }
      bucket.toolCount++
      bucket.estimatedTokens += tokens
    }
  }

  const hiddenGroups = [...hiddenByGroup.values()]
    .sort((a, b) => b.estimatedTokens - a.estimatedTokens || a.id.localeCompare(b.id))

  return {
    ...base,
    hiddenGroups,
    estimatedActiveTokens,
    estimatedSavedTokens,
  }
}

/**
 * Build the target tool allowlist for each Mission role.
 * Callers still intersect this list with `tools.view(agent).restrictableNames`
 * before calling `agent.ctx.tools.restrict({ allow })`.
 */
export function buildRoleAllowlist(role, {
  plan = null,
  task = null,
  catalog = null,
  isGitReady = true,
  fsInspectActive = false,
  allowShell = true,
  planningMcpGroups = [],
} = {}) {
  const planGroups = Array.isArray(plan?.capabilities?.toolGroups) ? plan.capabilities.toolGroups : []
  const planExtraTools = Array.isArray(plan?.capabilities?.extraTools) ? plan.capabilities.extraTools : []
  const taskGroups = Array.isArray(task?.toolGroups) ? task.toolGroups : []
  const taskExtraTools = Array.isArray(task?.extraTools) ? task.extraTools : []
  const researchMcpTools = (role === 'lead_planning' || role === 'research_web_researcher')
    ? resolvePlanningResearchMcpTools(catalog, planningMcpGroups)
    : []

  const grantGroups = []
  const grantTools = []
  for (const grant of Array.isArray(plan?.capabilityGrants) ? plan.capabilityGrants : []) {
    const matchesLead = role.startsWith('lead_') && grant?.target === 'lead'
    const matchesWorker = role.startsWith('worker_') && (
      grant?.target === 'all_workers' || (task?.id && grant?.target === `task:${task.id}`)
    )
    if (!matchesLead && !matchesWorker) continue
    if (Array.isArray(grant.addedToolGroups)) grantGroups.push(...grant.addedToolGroups)
    if (Array.isArray(grant.addedTools)) grantTools.push(...grant.addedTools)
  }

  const finalize = (list, { hideGitWhenNotReady = false, allowWorkerEscalate = false } = {}) => {
    const out = new Set(list)
    out.add('todo_write')
    if (hideGitWhenNotReady && isGitReady === false) {
      out.delete('mission_git_inspect')
    }
    if (!allowWorkerEscalate) {
      out.delete('mission_worker_escalate')
    }
    if (fsInspectActive === true) {
      out.add('mission_fs_inspect')
    } else if (fsInspectActive === false) {
      out.delete('mission_fs_inspect')
    }
    return [...out].sort()
  }

  switch (role) {
    case 'lead_planning':
      return finalize(expandToolAllowlist({
        groups: ['core-read', 'web', 'mnemon-read'],
        extraTools: [...MISSION_LEAD_PLANNING_TOOLS, ...researchMcpTools],
        catalog,
        readonly: false,
      }).allow)

    case 'lead_executing': {
      const effectiveGroups = planGroups.length > 0
        ? ['core-read', 'mission-lead', ...planGroups, ...grantGroups]
        : ['core-read', 'core-dev', 'web', 'mnemon-core', 'mission-lead', ...grantGroups]
      return finalize(expandToolAllowlist({
        groups: effectiveGroups,
        extraTools: [...planExtraTools, ...grantTools],
        catalog,
        readonly: false,
      }).allow)
    }

    case 'worker_readonly': {
      const groups = ['core-read', 'web', 'mnemon-read', ...planGroups, ...taskGroups, ...grantGroups]
      return finalize(expandToolAllowlist({
        groups,
        extraTools: [...planExtraTools, ...taskExtraTools, ...grantTools, 'mission_worker_escalate'],
        catalog,
        readonly: true,
      }).allow, { hideGitWhenNotReady: true, allowWorkerEscalate: true })
    }

    case 'worker_worktree': {
      const groups = ['core-read', 'core-dev', ...planGroups, ...taskGroups, ...grantGroups]
      if (!groups.includes('mnemon-core') && !groups.includes('mnemon-read')) {
        groups.push('mnemon-read')
      }
      return finalize(expandToolAllowlist({
        groups,
        extraTools: [...planExtraTools, ...taskExtraTools, ...grantTools, 'mission_worker_escalate'],
        catalog,
        readonly: false,
      }).allow, { hideGitWhenNotReady: true, allowWorkerEscalate: true })
    }

    case 'validator_scrutiny':
      return finalize(expandToolAllowlist({
        groups: ['core-read', 'mnemon-read'],
        extraTools: ['structured_output'],
        catalog,
        readonly: true,
      }).allow, { hideGitWhenNotReady: true })

    case 'validator_user_testing':
      // Only expose shell tools when User Testing runs inside an isolated
      // integration worktree (`allowShell !== false`). On non-Git or
      // readonly-only workspaces where no integration worktree exists,
      // `guard.js` enforces strict read-only mode (Rule R10), so hiding shell
      // tools here prevents the model from calling `pwsh`/`bash` and hitting
      // `MISSION_READONLY_DENIED`.
      return finalize(expandToolAllowlist({
        groups: ['core-read', 'mnemon-read'],
        extraTools: allowShell === false ? ['structured_output'] : ['structured_output', 'bash', 'pwsh', 'bash_persistent', 'pwsh_persistent'],
        catalog,
        readonly: allowShell === false,
      }).allow, { hideGitWhenNotReady: true })

    case 'research_capability_curator':
      return finalize(expandToolAllowlist({
        groups: [],
        extraTools: ['mission_catalog_search', 'read', 'glob', 'working_directory', 'structured_output'],
        catalog,
        readonly: true,
      }).allow)

    case 'research_codebase_scout':
      return finalize(expandToolAllowlist({
        groups: [],
        extraTools: ['read', 'glob', 'grep', 'mission_git_inspect', 'mnemon_recall', 'mnemon_document_search', 'working_directory'],
        catalog,
        readonly: true,
      }).allow, { hideGitWhenNotReady: true })

    case 'research_web_researcher':
      return finalize(expandToolAllowlist({
        groups: [],
        extraTools: ['web_search', 'web_fetch', 'read', 'grep', 'working_directory', ...researchMcpTools],
        catalog,
        readonly: true,
      }).allow)

    case 'planning_advisor':
    case 'planning_critic':
      // Strictly read-only adversarial plan critic (ADR-0005):
      // - Excludes `mission_inspect_artifact` (Lead-only; reads research.md via `read`).
      // - Never admits `ask_user_question`, write/shell tools, or delegation tools (Rule R2).
      // - Admits `mission_git_inspect` ONLY when `isGitReady === true` and
      //   `mission_fs_inspect` ONLY when `fsInspectActive === true`.
      return finalize(expandToolAllowlist({
        groups: [],
        extraTools: [
          ...PLANNING_CRITIC_BASE_TOOLS,
          ...(isGitReady === true ? ['mission_git_inspect'] : []),
        ],
        catalog,
        readonly: true,
      }).allow, { hideGitWhenNotReady: true })

    default:
      return finalize(expandToolAllowlist({ groups: ['core-read'], catalog, readonly: true }).allow, { hideGitWhenNotReady: true })
  }
}

/**
 * Neutralize DSH strict `{{...}}` template interpolation inside untrusted or
 * third-party persona/skill prose and cap length cleanly.
 */
export function sanitizePersonaPrompt(raw, maxChars = DEFAULT_MAX_PERSONA_CHARS) {
  const text = String(raw ?? '').replaceAll('{{', '{ {').replaceAll('}}', '} }').trim()
  if (!text) return ''
  const limit = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_PERSONA_CHARS
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
}

/** Look up a single non-conflicting Agency expert metadata entry by slug. */
export async function lookupAgencyExpert(ctx, slug) {
  const cleanSlug = typeof slug === 'string' ? slug.trim() : ''
  if (!cleanSlug) return null
  const agencyLib = ctx?.get?.('agencyAgentsLibrary')
  if (!agencyLib || typeof agencyLib.catalog !== 'function') return null
  try {
    const experts = normalizeAgencyExperts(await agencyLib.catalog())
    const found = experts.find(item => item.slug === cleanSlug && !item.conflict)
    return found ?? null
  } catch {
    return null
  }
}

/**
 * Resolve and sanitize an Agency expert persona prompt via optional
 * `agencyAgentsLibrary` + `agencyAgentsPersona` services.
 * Degrades cleanly to `null` whenever services are absent or lookup fails.
 */
export async function resolveAgencyPersona(ctx, { slug, division = undefined, locale = 'en', maxChars = DEFAULT_MAX_PERSONA_CHARS } = {}) {
  const cleanSlug = typeof slug === 'string' ? slug.trim() : ''
  if (!cleanSlug) return null
  const normalizedLocale = locale === 'zh' ? 'zh' : 'en'
  const expert = await lookupAgencyExpert(ctx, cleanSlug)
  const effectiveDivision = (expert?.division || (typeof division === 'string' ? division.trim() : ''))
  const personaService = ctx?.get?.('agencyAgentsPersona')
  if (!personaService || typeof personaService.getPrompt !== 'function') {
    return expert
      ? {
        slug: expert.slug,
        name: expert.nameEn || expert.name || expert.slug,
        nameEn: expert.nameEn || expert.name || expert.slug,
        emoji: expert.emoji || '🧩',
        division: expert.division || '',
        prompt: '',
      }
      : null
  }
  if (!effectiveDivision) return null
  try {
    const raw = await personaService.getPrompt(cleanSlug, effectiveDivision, normalizedLocale)
    const promptText = typeof raw === 'string' ? raw : (typeof raw?.prompt === 'string' ? raw.prompt : '')
    const sanitized = sanitizePersonaPrompt(promptText, maxChars)
    if (!sanitized) return null
    return {
      slug: expert?.slug ?? cleanSlug,
      name: expert?.nameEn || expert?.name || cleanSlug,
      nameEn: expert?.nameEn || expert?.name || cleanSlug,
      emoji: expert?.emoji || '🧩',
      division: effectiveDivision,
      prompt: sanitized,
    }
  } catch {
    return null
  }
}

/**
 * Load ONLY approved skills via `ctx.get('skills').get(name, { cwd, signal, scope })`,
 * sanitize `{{`, and render a bounded markdown block for scoped injection.
 */
export async function loadApprovedSkills(ctx, skillNames, {
  cwd = undefined,
  signal = undefined,
  scope = undefined,
  maxCharsPerSkill = DEFAULT_MAX_SKILL_CHARS,
  maxTotalChars = DEFAULT_MAX_TOTAL_SKILL_CHARS,
} = {}) {
  const names = [...new Set((Array.isArray(skillNames) ? skillNames : []).map(s => String(s ?? '').trim()).filter(Boolean))]
  if (names.length === 0) return { loaded: [], missing: [], renderedText: '' }
  const skillsService = ctx?.get?.('skills')
  if (!skillsService || typeof skillsService.get !== 'function') {
    return { loaded: [], missing: names, renderedText: '' }
  }

  const loaded = []
  const missing = []
  let totalChars = 0

  for (const name of names) {
    if (totalChars >= maxTotalChars) break
    try {
      const skill = await skillsService.get(name, {
        ...(cwd ? { cwd } : {}),
        ...(signal ? { signal } : {}),
        ...(scope ? { scope } : {}),
      })
      const rawContent = typeof skill?.content === 'string' ? skill.content : ''
      if (!rawContent.trim()) {
        missing.push(name)
        continue
      }
      const remaining = Math.max(256, maxTotalChars - totalChars)
      const cap = Math.min(maxCharsPerSkill, remaining)
      const safe = sanitizePersonaPrompt(rawContent, cap)
      loaded.push({ name: skill.name || name, content: safe })
      totalChars += safe.length
    } catch {
      missing.push(name)
    }
  }

  if (loaded.length === 0) return { loaded, missing, renderedText: '' }
  const blocks = loaded.map(entry => [
    `## Approved Skill: ${entry.name}`,
    '',
    entry.content,
  ].join('\n'))
  return {
    loaded,
    missing,
    renderedText: [
      '# Mission Approved Skills (scoped instructions — Mission safety and write_scopes rules always take precedence)',
      '',
      ...blocks,
    ].join('\n\n'),
  }
}

const CORE_KEPT_SECTION_PREFIXES = [
  'harness:',
  'mission:',
  'deployment:',
  'structured',
  'tool:structured_output',
  'tool:structured-output',
  'subagent:',
  'working-directory',
  'sandbox',
  'file-reference',
  'deliverable',
  'ptc:',
  'tools:sdk',
  'web-surface',
]

const CORE_TOOL_SECTION_ALLOW = new Set([
  'tool:read',
  'tool:write',
  'tool:edit',
  'tool:apply-patch',
  'tool:glob',
  'tool:grep',
  'tool:bash',
  'tool:pwsh',
  'tool:jobs',
  'tool:pty',
  'tool:pty-panel',
  'tool:web-search',
  'tool:web-fetch',
  'tool:working-directory',
])

const FOREIGN_STRIPPED_PATTERNS = [
  /^agency(?::|$)/iu,
  /^tool:dsh-undo/iu,
  /^undo(?:[:_-]|$)/iu,
  /^rea(?:[:_-]|$)/iu,
  /^mcp-resources/iu,
  /^tool:subagent/iu,
  /^tool:goal/iu,
  /^tool:schedule/iu,
  /^tool:ralph/iu,
  /^tool:agent-team/iu,
  /^team:policy/iu,
  /^plan:policy/iu,
]

/**
 * Pure section predicate for `system-prompt/assemble` filtering.
 * Keeps core DSH + Mission sections, selectively retains `mnemon` / `mcp`
 * sections only when enabled in `profile`, and strips unapproved foreign bloat.
 */
export function shouldKeepPromptSection(sectionName, profile = {}) {
  const name = typeof sectionName === 'string' ? sectionName.trim() : ''
  if (!name) return true

  // Always keep harness identity, Mission, and deployment sections.
  if (CORE_KEPT_SECTION_PREFIXES.some(prefix => name.startsWith(prefix))) {
    return true
  }

  // Mnemon sections: keep only when mnemon is enabled for this agent.
  if (name === 'mnemon' || name.startsWith('mnemon:')) {
    return Boolean(profile.allowMnemon)
  }

  // MCP server guidance: keep only when at least one MCP group/tool is active.
  if (name === 'mcp-servers' || name.startsWith('mcp:')) {
    return Boolean(profile.allowMcp)
  }

  // Explicitly strip known unapproved foreign plugin prompt sections.
  if (FOREIGN_STRIPPED_PATTERNS.some(re => re.test(name))) {
    return false
  }

  // Keep core built-in tool guidance (for tools that are actually allowed when allowSet provided).
  if (CORE_TOOL_SECTION_ALLOW.has(name)) {
    if (profile.allowToolSet instanceof Set && profile.allowToolSet.size > 0) {
      const toolKey = name.slice('tool:'.length).replaceAll('-', '_')
      if (toolKey === 'jobs') return profile.allowToolSet.has('job_list') || profile.allowToolSet.has('job_output')
      if (toolKey === 'pty' || toolKey === 'pty_panel') {
        return profile.allowToolSet.has('terminal') || profile.allowToolSet.has('bash') || profile.allowToolSet.has('pwsh')
      }
      if (toolKey === 'working_directory') return true
      return profile.allowToolSet.has(toolKey)
    }
    return true
  }

  // Explicitly approved extra section prefixes (extensibility hook).
  if (Array.isArray(profile.allowSectionPrefixes)) {
    if (profile.allowSectionPrefixes.some(prefix => prefix && name.startsWith(prefix))) return true
  }

  // Default: strip unapproved foreign sections in strict/isolated mode.
  return false
}

function resolveRestrictableNames(agent, fallbackCtx) {
  const tools = safeGetService(agent?.ctx, 'tools') ?? safeGetService(fallbackCtx, 'tools')
  if (!tools || typeof tools !== 'object') return null
  try {
    if (typeof tools.view === 'function') {
      const view = tools.view(agent)
      if (view?.restrictableNames instanceof Set) return view.restrictableNames
      if (view?.visible instanceof Map) return new Set(view.visible.keys())
    }
    if (typeof tools.definitions === 'function') {
      return new Set(tools.definitions().map(d => d?.name).filter(Boolean))
    }
    if (typeof tools.names === 'function' && agent) {
      const info = tools.names(agent)
      if (info?.restrictable instanceof Set) return info.restrictable
    }
    if (typeof tools.getAll === 'function') {
      const names = new Set()
      const collect = list => {
        for (const item of Array.isArray(list) ? list : []) {
          const name = typeof item === 'string' ? item : item?.name
          if (typeof name === 'string' && name) names.add(name)
        }
      }
      collect(tools.getAll())
      if (agent) {
        const presetScope = resolveAgentPresetScope(agent)
        if (presetScope && presetScope !== agent) {
          collect(tools.getAll(presetScope))
        } else {
          collect(tools.getAll(agent))
        }
      }
      if (names.size <= 1 && names.has('run_code') && typeof tools.visible === 'function') {
        const vis = tools.visible(agent ?? undefined)
        if (vis instanceof Map) {
          for (const key of vis.keys()) names.add(key)
        }
      }
      return names
    }
    if (typeof tools.list === 'function') {
      return new Set((tools.list() ?? []).map(item => (typeof item === 'string' ? item : item?.name)).filter(Boolean))
    }
  } catch { /* fall through */ }
  return null
}

const FILE_READ_TOOL_RE = /^(?:read|read_file|view_file|glob|grep|list_dir|search_files|find_by_name|grep_search|mission_fs_inspect)$/i
const GENERIC_SAFE_FILE_READ_RE = /(?:^|_)(?:read|view|list|find|search|glob|grep|inspect)(?:_|$)/i

/**
 * Compute the effective post-intersection tool allowlist that `tools.restrict`
 * will receive (intersected with live `restrictableNames` plus the
 * anti-blindness safe-read fallback). Exported so Lead isolation signature
 * guards detect late-mounting static-group tools (e.g., `web_search`,
 * `mnemon_recall`) instead of caching a stale pre-intersection allowlist.
 */
export function computeEffectiveAllowTools(agent, allowTools = [], { ctx = null, logger = null } = {}) {
  const allowToolSet = new Set(
    (Array.isArray(allowTools) ? allowTools : [])
      .filter(name => typeof name === 'string' && name && name !== 'run_code' && !isHardDeniedTool(name)),
  )
  const restrictable = resolveRestrictableNames(agent, ctx)
  let intersected = restrictable instanceof Set
    ? [...allowToolSet].filter(name => restrictable.has(name) && name !== 'run_code')
    : [...allowToolSet]
  // Anti-blindness safety guard: if `allowToolSet` expected file-reading tools
  // but host tool names didn't intersect with any file-reading tool, preserve
  // safe read/inspect tools (including `mission_fs_inspect`) so the agent is
  // never blinded to zero file tools.
  if (restrictable instanceof Set) {
    const wantedFileRead = [...allowToolSet].some(name => FILE_READ_TOOL_RE.test(name))
    const gotFileRead = intersected.some(name => FILE_READ_TOOL_RE.test(name))
    if (wantedFileRead && !gotFileRead) {
      const fallbackSafeReads = [...restrictable].filter(name =>
        name !== 'run_code'
        && !isHardDeniedTool(name)
        && !isWriteOrMutatingTool(name)
        && (FILE_READ_TOOL_RE.test(name) || GENERIC_SAFE_FILE_READ_RE.test(name)))
      if (fallbackSafeReads.length > 0) {
        logger?.warn?.(
          `Mission capabilities: tools.restrict() giao xuống 0 công cụ đọc tệp; giữ lại ${fallbackSafeReads.length} công cụ đọc an toàn (${fallbackSafeReads.join(', ')}) để không làm mù agent.`,
        )
        intersected = [...new Set([...intersected, ...fallbackSafeReads])].sort()
      }
    }
  }
  return [...intersected].sort()
}

/**
 * Apply scoped tool restriction, system-prompt section filtering, optional
 * runtime-context suppression, approved skill injection, and Agency persona
 * overlay to an agent. Returns a synchronous idempotent composite disposer.
 */
export async function applyAgentIsolation(agent, profile = {}, { ctx = null, cwd = undefined, signal = undefined, logger = null } = {}) {
  const disposers = []
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const fn of [...disposers].reverse()) {
      try { fn?.() } catch { /* ignore late disposal */ }
    }
    disposers.length = 0
  }

  const agentCtx = agent?.ctx
  if (!agent || !agentCtx) {
    dispose.restrictApplied = false
    dispose.effectiveAllowTools = []
    return dispose
  }

  const mode = profile.toolIsolation ?? 'strict'
  const isolateTools = mode !== 'off' && Array.isArray(profile.allowTools)
  const allowToolSet = new Set(
    (Array.isArray(profile.allowTools) ? profile.allowTools : [])
      .filter(name => typeof name === 'string' && name && name !== 'run_code' && !isHardDeniedTool(name)),
  )
  let restrictApplied = !isolateTools
  let effectiveAllowTools = [...allowToolSet].sort()

  // 1. Tool visibility restriction (intersected with live `restrictableNames`).
  if (isolateTools) {
    effectiveAllowTools = computeEffectiveAllowTools(agent, profile.allowTools, { ctx, logger })
    const toolsService = safeGetService(agentCtx, 'tools')
    if (toolsService && typeof toolsService.restrict === 'function') {
      try {
        const undoRestrict = toolsService.restrict({ allow: effectiveAllowTools })
        if (typeof undoRestrict === 'function') disposers.push(undoRestrict)
        restrictApplied = true
      } catch (error) {
        restrictApplied = false
        logger?.warn?.(`Mission capabilities: tools.restrict() thất bại: ${error?.message || String(error)}`)
      }
    } else {
      restrictApplied = true
    }
  }
  dispose.restrictApplied = restrictApplied
  dispose.effectiveAllowTools = effectiveAllowTools

  // 2. Scoped `system-prompt/assemble` waterfall filter.
  const filterPromptSections = mode !== 'off' && profile.filterPromptSections !== false
  if (filterPromptSections && typeof agentCtx.on === 'function') {
    const allowMnemon = profile.allowMnemon ?? [...allowToolSet].some(name => name.startsWith('mnemon_'))
    const allowMcp = profile.allowMcp ?? [...allowToolSet].some(name => classifyToolGroup(name).startsWith('mcp:'))
    const filterProfile = {
      allowMnemon,
      allowMcp,
      allowToolSet: allowToolSet.size > 0 ? allowToolSet : undefined,
      allowSectionPrefixes: profile.allowSectionPrefixes,
    }
    try {
      const undoAssemble = agentCtx.on('system-prompt/assemble', async (assembly, _context, next) => {
        const out = typeof next === 'function' ? await next() : assembly
        if (!out || !Array.isArray(out.sections)) return out
        return {
          ...out,
          sections: out.sections.filter(section => shouldKeepPromptSection(section?.name, filterProfile)),
        }
      }, { prepend: true })
      if (typeof undoAssemble === 'function') disposers.push(undoAssemble)
    } catch (error) {
      logger?.warn?.(`Mission capabilities: đăng ký system-prompt/assemble filter thất bại: ${error?.message || String(error)}`)
    }
  }

  const systemPromptService = safeGetService(agentCtx, 'systemPrompt')

  // 3. Optional runtime context suppression on child agents.
  if (mode !== 'off' && profile.suppressRuntimeContext === true
    && typeof systemPromptService?.suppressRuntimeContext === 'function') {
    try {
      const undoSuppress = systemPromptService.suppressRuntimeContext()
      if (typeof undoSuppress === 'function') disposers.push(undoSuppress)
    } catch (error) {
      logger?.warn?.(`Mission capabilities: suppressRuntimeContext() thất bại: ${error?.message || String(error)}`)
    }
  }

  // 4. Approved skills injection (scoped, bounded, sanitized).
  const requestedSkills = Array.isArray(profile.skills) ? profile.skills : []
  if (requestedSkills.length > 0 && typeof systemPromptService?.section === 'function') {
    try {
      const perSkillLimit = Number.isSafeInteger(profile.maxSkillChars) && profile.maxSkillChars >= 1_000
        ? profile.maxSkillChars
        : DEFAULT_MAX_SKILL_CHARS
      const totalSkillLimit = Number.isSafeInteger(profile.maxTotalSkillChars) && profile.maxTotalSkillChars >= 1_000
        ? profile.maxTotalSkillChars
        : Math.max(DEFAULT_MAX_TOTAL_SKILL_CHARS, perSkillLimit * 3)
      const loaded = await loadApprovedSkills(ctx ?? agentCtx, requestedSkills, {
        cwd,
        signal,
        scope: agent,
        maxCharsPerSkill: perSkillLimit,
        maxTotalChars: totalSkillLimit,
      })
      if (loaded.renderedText) {
        const undoSkills = systemPromptService.section({
          name: 'mission:approved-skills',
          order: 9840,
          interpolate: false,
          text: loaded.renderedText,
        })
        if (typeof undoSkills === 'function') disposers.push(undoSkills)
      }
    } catch (error) {
      logger?.warn?.(`Mission capabilities: nạp skill thất bại: ${error?.message || String(error)}`)
    }
  }

  // 5. Agency specialist persona overlay (placed AFTER Mission rules at order 9850).
  if (typeof profile.personaSlug === 'string' && profile.personaSlug.trim()
    && typeof systemPromptService?.section === 'function') {
    try {
      const resolved = await resolveAgencyPersona(ctx ?? agentCtx, {
        slug: profile.personaSlug.trim(),
        division: profile.personaDivision,
        locale: profile.locale || 'en',
        maxChars: profile.maxPersonaChars ?? DEFAULT_MAX_PERSONA_CHARS,
      })
      if (resolved?.prompt) {
        const heading = `# Mission Specialist Persona: ${resolved.emoji || '🧩'} ${resolved.name} (\`${resolved.slug}\`)`
        const precedenceNote = '> Note: This specialist persona guides domain expertise and methodology ONLY. Mission safety guards, read-only restrictions, `write_scopes`, and reporting rules ALWAYS take precedence.'
        const undoPersona = systemPromptService.section({
          name: 'mission:worker-persona',
          order: 9850,
          interpolate: false,
          text: `${heading}\n${precedenceNote}\n\n${resolved.prompt}`,
        })
        if (typeof undoPersona === 'function') disposers.push(undoPersona)
      }
    } catch (error) {
      logger?.warn?.(`Mission capabilities: nạp Agency persona "${profile.personaSlug}" thất bại: ${error?.message || String(error)}`)
    }
  }

  return dispose
}
