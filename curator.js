// Capability Curator, Parallel Planning Research (0.4.2), and
// Adversarial Plan Critic (0.5.0, ADR-0005).
//
// Self-contained module designed for clean future extraction into an
// independent `dsh-capability-curator` package (Option B). Owns:
//   - `mission_catalog_search`: compact search across 332 Agency personas,
//     installed Skills, and live Tool Groups (~400 tokens).
//   - `mission_planning_research`: 1..3 parallel, strictly read-only planning
//     subagents (`capability_curator`, `codebase_scout`, `web_researcher`)
//     with Worker Pool failover, Lead route fallback, and 180s timeout.
//   - `runPlanCritic`: strictly read-only adversarial Plan Critic subagent
//     (`planning_critic`) with structured verdict schema and 120s bounded timeout.
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import {
  PLANNING_CRITIC_BASE_TOOLS,
  buildRepoFingerprint,
  buildRoleAllowlist,
  discoverCapabilitiesCatalog,
  resolvePlanningResearchMcpTools,
} from './capabilities.js'
import { MAX_DISPATCH_PROMPT_CHARS, makeSubagentName } from './dispatch.js'
import {
  DEFAULT_DISPOSE_GRACE_MS,
  DEFAULT_PLAN_CRITIC_TIMEOUT_MS,
  DEFAULT_PLANNING_RESEARCH_TIMEOUT_MS,
  validateLiveConfig,
} from './models.js'
import { probeWorkspaceGitState } from './platform.js'
import { routeKey } from './pool.js'
import {
  clipText,
  createMissionMessage,
  ignore,
  isPlainObject,
  isRouteSelectionFailure,
  poolTierModel,
  summarize,
  tierRoute,
  token,
  withTimeout,
} from './util.js'

export const CATALOG_SEARCH_TYPES = Object.freeze(['all', 'agency', 'skill', 'tool_group'])
export const RESEARCH_ROLES = Object.freeze(['capability_curator', 'codebase_scout', 'web_researcher'])
export const MAX_RESEARCH_AGENTS = 3
export const PLANNING_RESEARCH_TIMEOUT_MS = DEFAULT_PLANNING_RESEARCH_TIMEOUT_MS
export const MAX_RESEARCH_SUMMARY_CHARS = 6_000
export const DEFAULT_CATALOG_LIMIT = 12
export const MAX_CATALOG_LIMIT = 20

export const PLAN_CRITIC_TIMEOUT_MS = DEFAULT_PLAN_CRITIC_TIMEOUT_MS
export const PLAN_CRITIC_VERDICTS = Object.freeze(['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE'])
export const PLAN_CRITIC_ALLOWLIST = Object.freeze([
  ...PLANNING_CRITIC_BASE_TOOLS,
  'mission_git_inspect',
])

export const PLAN_CRITIC_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE'] },
    summary: { type: 'string' },
    verified_paths: { type: 'array', items: { type: 'string' } },
    critical_findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          area: { type: 'string' },
          message: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['area', 'message', 'evidence'],
        additionalProperties: false,
      },
    },
    warnings: { type: 'array', items: { type: 'string' } },
    open_questions: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'summary', 'verified_paths', 'critical_findings', 'warnings', 'open_questions'],
  additionalProperties: false,
})

const RESEARCH_ROLE_SET = new Set(RESEARCH_ROLES)

export const RESEARCH_ROLE_ALLOWLISTS = Object.freeze({
  capability_curator: Object.freeze(['mission_catalog_search', 'read', 'glob', 'working_directory', 'structured_output']),
  codebase_scout: Object.freeze(['read', 'glob', 'grep', 'mission_git_inspect', 'mnemon_recall', 'mnemon_document_search', 'working_directory']),
  web_researcher: Object.freeze(['web_search', 'web_fetch', 'read', 'grep', 'working_directory']),
})

function tokenizeQuery(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .split(/[^a-z0-9\p{L}_:-]+/iu)
    .map(part => part.trim())
    .filter(Boolean)
}

function scoreMatch(fields, tokens) {
  if (tokens.length === 0) return 1
  let score = 0
  for (const tok of tokens) {
    let best = 0
    for (const { text, weight } of fields) {
      if (!text) continue
      const lower = text.toLowerCase()
      if (lower === tok) best = Math.max(best, weight * 4)
      else if (lower.startsWith(tok)) best = Math.max(best, weight * 2.5)
      else if (lower.includes(tok)) best = Math.max(best, weight)
    }
    if (best === 0) return 0
    score += best
  }
  return score
}

/**
 * Compact, token-bounded search across all live Agency personas, Skills, and
 * Tool Groups. Returns ~300–500 tokens even when 332 experts and 150+ tools
 * are installed.
 */
export async function searchCapabilitiesCatalog(ctx, args = {}, { cwd = undefined, signal = undefined, catalog = null, scope = undefined } = {}) {
  const rawType = typeof args?.type === 'string' && args.type.trim() ? args.type.trim() : 'all'
  const type = CATALOG_SEARCH_TYPES.includes(rawType) ? rawType : 'all'
  const query = typeof args?.query === 'string' ? args.query.trim() : ''
  const division = typeof args?.division === 'string' ? args.division.trim().toLowerCase() : ''
  const rawLimit = Number.isInteger(args?.limit) ? args.limit : DEFAULT_CATALOG_LIMIT
  const limit = Math.max(1, Math.min(MAX_CATALOG_LIMIT, rawLimit))
  const tokens = tokenizeQuery(query)

  const liveCatalog = catalog ?? await discoverCapabilitiesCatalog(ctx, cwd, signal, { scope })
  const validExperts = (liveCatalog.experts ?? []).filter(item => !item.conflict)

  // Budget per bucket when type === 'all' so output stays compact (~400 tokens).
  const agencyLimit = type === 'all' ? Math.max(4, Math.ceil(limit * 0.5)) : (type === 'agency' ? limit : 0)
  const skillLimit = type === 'all' ? Math.max(3, Math.floor(limit * 0.25)) : (type === 'skill' ? limit : 0)
  const groupLimit = type === 'all' ? Math.max(4, limit - agencyLimit) : (type === 'tool_group' ? limit : 0)

  let agency = []
  if (agencyLimit > 0) {
    agency = validExperts
      .filter(expert => {
        if (!division) return true
        return expert.division.toLowerCase().includes(division)
          || expert.divisionZh.toLowerCase().includes(division)
      })
      .map(expert => ({
        expert,
        score: scoreMatch([
          { text: expert.slug, weight: 5 },
          { text: expert.nameEn, weight: 4 },
          { text: expert.name, weight: 4 },
          { text: expert.division, weight: 3 },
          { text: expert.divisionZh, weight: 2 },
          { text: expert.descriptionEn, weight: 2 },
          { text: expert.description, weight: 2 },
        ], tokens),
      }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.expert.slug.localeCompare(b.expert.slug))
      .slice(0, agencyLimit)
      .map(({ expert }) => ({
        slug: expert.slug,
        name: expert.nameEn || expert.name || expert.slug,
        ...(expert.name && expert.name !== (expert.nameEn || expert.slug) ? { name_local: expert.name } : {}),
        emoji: expert.emoji || '🧩',
        division: expert.division || '',
        description: clipText(expert.descriptionEn || expert.description || '', 140),
      }))
  }

  let skills = []
  if (skillLimit > 0) {
    skills = (liveCatalog.skills ?? [])
      .map(skill => ({
        skill,
        score: scoreMatch([
          { text: skill.name, weight: 5 },
          { text: skill.description, weight: 2 },
        ], tokens),
      }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
      .slice(0, skillLimit)
      .map(({ skill }) => ({
        name: skill.name,
        description: clipText(skill.description || '', 140),
      }))
  }

  let toolGroups = []
  if (groupLimit > 0) {
    toolGroups = (liveCatalog.toolGroups ?? [])
      .map(group => ({
        group,
        score: scoreMatch([
          { text: group.id, weight: 5 },
          { text: group.tools.join(' '), weight: 2 },
        ], tokens),
      }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.group.estimatedTokens - a.group.estimatedTokens || a.group.id.localeCompare(b.group.id))
      .slice(0, groupLimit)
      .map(({ group }) => ({
        id: group.id,
        tool_count: group.toolCount,
        estimated_tokens: group.estimatedTokens,
        sensitive: Boolean(group.sensitive),
        hard_denied: Boolean(group.hardDenied),
        sample_tools: group.tools.slice(0, 6),
      }))
  }

  const lines = [
    `Catalog search (type=${type}${query ? `, query="${query}"` : ''}${division ? `, division="${division}"` : ''}): `
      + `${validExperts.length} agency experts, ${(liveCatalog.skills ?? []).length} skills, ${(liveCatalog.toolGroups ?? []).length} tool groups.`,
  ]
  if (agency.length > 0) {
    lines.push('Agency personas:')
    for (const item of agency) {
      lines.push(`- ${item.emoji} \`${item.slug}\` (${item.division || 'general'}) — ${item.name}: ${item.description}`)
    }
  }
  if (skills.length > 0) {
    lines.push('Skills:')
    for (const item of skills) {
      lines.push(`- \`${item.name}\` — ${item.description}`)
    }
  }
  if (toolGroups.length > 0) {
    lines.push('Tool groups:')
    for (const item of toolGroups) {
      const flags = [
        item.sensitive ? 'sensitive' : null,
        item.hard_denied ? 'HARD-DENIED' : null,
      ].filter(Boolean).join(', ')
      lines.push(
        `- \`${item.id}\` (${item.tool_count} tools, ~${item.estimated_tokens} tok${flags ? `, ${flags}` : ''}): ${item.sample_tools.join(', ')}`,
      )
    }
  }
  if (agency.length === 0 && skills.length === 0 && toolGroups.length === 0) {
    lines.push('No matching entries found.')
  }

  return {
    ok: true,
    type,
    query,
    total_agency: validExperts.length,
    total_skills: (liveCatalog.skills ?? []).length,
    total_tool_groups: (liveCatalog.toolGroups ?? []).length,
    agency,
    skills,
    tool_groups: toolGroups,
    summary: lines.join('\n'),
  }
}

export function buildResearchPrompt(role, {
  objective = '',
  focus = '',
  queryHints = [],
  repoFingerprint = null,
  catalogOverview = '',
  platform = process.platform,
  isGitReady = true,
  fsInspectActive = false,
  deep = false,
  researchMcpTools = [],
  maxPromptChars = MAX_DISPATCH_PROMPT_CHARS,
} = {}) {
  const hintsLine = Array.isArray(queryHints) && queryHints.length > 0
    ? `Query hints: ${queryHints.map(h => `"${String(h).trim()}"`).filter(Boolean).join(', ')}`
    : ''
  const fpLine = repoFingerprint?.markers?.length
    ? `Repo fingerprint: markers=[${repoFingerprint.markers.join(', ')}], ecosystems=[${repoFingerprint.ecosystems.join(', ')}], suggested_groups=[${repoFingerprint.suggestedToolGroups.join(', ')}]`
    : ''
  const envLine = `Environment: platform=${platform}, gitReady=${Boolean(isGitReady)}, fsInspectFallback=${Boolean(fsInspectActive)}, depth=${deep ? 'deep' : 'standard'}`
  const summaryBudget = deep ? '3,500–6,000 chars' : '3,500–4,500 chars'

  let roleInstructions
  if (role === 'capability_curator') {
    const curatorBudget = deep ? '<3,000 chars' : '<2,000 chars'
    roleInstructions = [
      'You are the READ-ONLY Capability Curator for DSH Mission planning.',
      `Your job: inspect the live capability catalog via \`mission_catalog_search\` (and optionally \`glob\`/\`read\`${fsInspectActive ? ' or `mission_fs_inspect`' : ''} at repo root) and audit ALL installed tool groups (including every \`mcp:*\` server), skills, and Agency personas to recommend the MINIMAL, HIGH-PRECISION set of:`,
      '1. Mission `tool_groups` (evaluate BOTH built-in groups and installed `mcp:*` search/docs/domain servers from the live catalog — avoid heavy unrequested MCP/Android/Frida groups unless the objective genuinely requires them; NEVER recommend hard-denied groups `agency` or `undo`).',
      '2. Approved `skills` (exact names returned by `mission_catalog_search`).',
      '3. Specialist Agency `persona_slug` per task archetype (ONLY exact slugs returned by `mission_catalog_search` — NEVER fabricate a slug!).',
      '4. Groups to keep hidden for token savings AND which vetted `mcp:*` groups are needed (note that `web_researcher` automatically sees vetted read-only search/docs MCP tools).',
      `NEVER attempt file writes or shell commands. Return a concise structured recommendation (${curatorBudget}) listing exact tool_groups (including any needed mcp:* group), skills, candidate persona_slugs (with 1-line rationale), and heavy groups to keep hidden.`,
    ].join('\n')
  } else if (role === 'codebase_scout') {
    const scoutTools = [
      '`read`',
      '`glob`',
      '`grep`',
      ...(fsInspectActive ? ['`mission_fs_inspect` (pure-Node read/list/glob/grep fallback)'] : []),
      ...(isGitReady ? ['`mission_git_inspect`'] : []),
      '`mnemon_recall`/`mnemon_document_search` (if available)',
    ]
    const envNotes = [
      ...(isGitReady ? [] : ['- Workspace is NOT a ready Git repository: DO NOT call `mission_git_inspect`.']),
      ...(platform === 'win32' ? ['- Host OS is Windows (`win32`): report POSIX-style relative paths cleanly and flag any Windows path/shell portability edge cases.'] : []),
    ]
    roleInstructions = [
      'You are a Principal-level READ-ONLY Codebase Scout for DSH Mission planning.',
      `Available read-only tools: ${scoutTools.join(', ')}.`,
      ...envNotes,
      'Inspect real files directly (zero guessing) and organize your evidence-backed report under these 5 exact headings:',
      '1. **Architecture & Entry Points**: exact file paths, module responsibilities, exported symbols, config/schema definitions, and repo conventions (`AGENTS.md`, ADRs, `README`).',
      '2. **Callers & Impact Radius**: who imports/calls each target symbol, shared wire/storage contracts, and downstream consumers that could break.',
      '3. **Existing Patterns & Test Runner**: test framework, exact test files, reusable test helpers/fixtures, and exact commands to verify changes.',
      '4. **Edge Cases & Risks**: backward compatibility, error/empty/concurrency states, security/storage boundaries, and cross-platform (`win32`/`linux`, non-Git) considerations.',
      '5. **Disjoint `write_scopes` & Cross-Task Interface Contracts**: concrete non-overlapping file/directory scopes for parallel workers and exact function signatures, HTTP routes, JSON schemas, or error codes tasks must pin.',
      `NEVER attempt file writes or shell commands. Return a dense, evidence-backed technical report (${summaryBudget}) citing verified file paths and line numbers/symbols.`,
    ].join('\n')
  } else {
    const mcpSearchLine = Array.isArray(researchMcpTools) && researchMcpTools.length > 0
      ? `Installed vetted read-only search/docs MCP tools you MAY also call: ${researchMcpTools.map(t => `\`${t}\``).join(', ')}.`
      : 'If vetted read-only search/docs MCP tools (e.g., Exa, Tavily, Context7) are present in this session, prefer them alongside `web_search` and `web_fetch`.'
    roleInstructions = [
      'You are a READ-ONLY Web Researcher for DSH Mission planning.',
      `Use \`web_search\`, \`web_fetch\`, and \`read\`${fsInspectActive ? ' (or `mission_fs_inspect`)' : ''} to verify external APIs, documentation, version compatibility, and security/architecture best practices relevant to the focus area.`,
      mcpSearchLine,
      'Organize your findings under these 4 exact headings:',
      '1. **Authoritative Sources & Exact Versions**: official docs, specs, or changelogs with URLs and version numbers.',
      '2. **API & Behavior Contracts**: exact signatures, return shapes, status/error codes, limits, and compatibility requirements.',
      '3. **Caveats, Breaking Changes & Cross-Platform Edge Cases**: OS differences (`win32`/POSIX), deprecations, failure modes, and security pitfalls.',
      '4. **Recommended Integration Pattern & Verification**: concrete implementation guidance and how to verify behavior.',
      `NEVER attempt file writes or shell commands. Return a dense, source-cited technical summary (${summaryBudget}) of verified facts and caveats.`,
    ].join('\n')
  }

  const prompt = [
    roleInstructions,
    '',
    envLine,
    '',
    `Mission objective:\n${clipText(objective, 3_000)}`,
    '',
    `Assigned research focus:\n${clipText(focus, 2_000)}`,
    hintsLine,
    fpLine,
    catalogOverview ? `Live catalog snapshot:\n${clipText(catalogOverview, 1_500)}` : '',
  ].filter(Boolean).join('\n')

  const promptLimit = Number.isSafeInteger(maxPromptChars) && maxPromptChars >= 4_000
    ? maxPromptChars
    : MAX_DISPATCH_PROMPT_CHARS
  return prompt.length <= promptLimit ? prompt : clipText(prompt, promptLimit)
}

function normalizeResearchAgents(rawAgents, maxAgents = MAX_RESEARCH_AGENTS) {
  const safeMax = Number.isSafeInteger(maxAgents) && maxAgents >= 1 ? Math.min(maxAgents, MAX_RESEARCH_AGENTS) : MAX_RESEARCH_AGENTS
  if (!Array.isArray(rawAgents) || rawAgents.length < 1 || rawAgents.length > safeMax) {
    throw new Error(`mission_planning_research yêu cầu từ 1 đến ${safeMax} agent trong mảng agents.`)
  }
  return rawAgents.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`agents[${idx}] phải là object { role, focus, query_hints? }.`)
    }
    const role = typeof item.role === 'string' ? item.role.trim() : ''
    if (!RESEARCH_ROLE_SET.has(role)) {
      throw new Error(`agents[${idx}].role "${role}" không hợp lệ (chỉ nhận: ${RESEARCH_ROLES.join(', ')}).`)
    }
    const focus = typeof item.focus === 'string' ? item.focus.trim() : ''
    if (!focus || focus.length > 2_000) {
      throw new Error(`agents[${idx}].focus không được rỗng và tối đa 2.000 ký tự.`)
    }
    const queryHints = Array.isArray(item.query_hints)
      ? item.query_hints.filter(h => typeof h === 'string').map(h => h.trim()).filter(Boolean).slice(0, 10)
      : []
    return { role, focus, queryHints }
  })
}

/**
 * Best-effort cooperative wrap-up steer for a running planning subagent,
 * always wrapping the prompt in a canonical `createMissionMessage(...)` UserMessage.
 */
function sendCooperativeWrapUpSteer(ctx, job, childSignal, text, summary) {
  if (childSignal?.aborted || job?.state !== 'running' || !job?.childId) return false
  try {
    const childAgent = ctx?.get?.('agents')?.get?.(job.childId)
    if (typeof childAgent?.steer !== 'function') return false
    childAgent.steer(createMissionMessage(text, summary))
    return true
  } catch (error) {
    ctx?.logger?.warn?.(
      `Mission: không thể gửi soft wrap-up steer tới @${job?.name ?? job?.childId}: ${error?.message || String(error)}`,
    )
    return false
  }
}

/**
 * Dispose a subagent activation with a bounded grace timeout so a wedged
 * `activation.dispose()` can never hang planning research or plan critic indefinitely.
 */
async function disposeActivationBounded(activation, graceMs, ctx, childId) {
  if (typeof activation?.dispose !== 'function') return
  const safeGrace = Number.isSafeInteger(graceMs) && graceMs > 0 ? graceMs : DEFAULT_DISPOSE_GRACE_MS
  try {
    const res = await withTimeout(Promise.resolve(activation.dispose()), safeGrace)
    if (res.timedOut) {
      if (childId) {
        try { ctx?.get?.('subagents')?.interrupt?.(childId, { kind: 'user' }) } catch { /* best-effort */ }
      }
      ctx?.logger?.warn?.(
        `Mission: activation.dispose() vượt quá ${safeGrace}ms cho subagent ${childId ?? 'unknown'}.`,
      )
    }
  } catch { /* best-effort */ }
}

/**
 * Execute 1..3 parallel, strictly read-only planning research subagents
 * during `phase === 'planning'` (Lead only). Uses Worker Pool routes with
 * failover and Lead route fallback, bounded by a 180s timeout.
 */
export async function runPlanningResearch(svc, agent, args = {}, signal = undefined) {
  const {
    ctx,
    config,
    now,
    rootIsLive,
    cwdOf,
    getPlan,
    safeConfigSnapshot,
    usable,
    ensureTeamsEnabled,
    requireGuardForReadonly,
    trackMissionChild,
    untrackMissionChild,
    registerPendingChildIsolation,
    clearPendingChildIsolation,
    disposeChildIsolation,
    dispatch,
    planningResearchTimeoutMs,
    getTrackedChildError,
    transientRetryOptions,
  } = svc

  if (!rootIsLive(agent)) {
    throw new Error('Chỉ phiên Lead gốc mới được gọi mission_planning_research.')
  }
  const plan = getPlan(agent)
  if (!plan || plan.phase !== 'planning' || plan.approved) {
    throw new Error('mission_planning_research chỉ được dùng trong giai đoạn planning (trước khi kế hoạch được duyệt).')
  }
  if (plan.paused) {
    throw new Error('Mission đang tạm dừng (/mission pause).')
  }

  const cfg = safeConfigSnapshot(agent)
  const effectiveCfg = typeof svc.effectiveConfigFor === 'function' ? svc.effectiveConfigFor(agent) : config
  const maxAgents = Number.isSafeInteger(cfg?.maxResearchAgents) && cfg.maxResearchAgents >= 1
    ? Math.min(cfg.maxResearchAgents, MAX_RESEARCH_AGENTS)
    : MAX_RESEARCH_AGENTS
  const specs = normalizeResearchAgents(args?.agents, maxAgents)
  requireGuardForReadonly('Planning research subagent')

  await ensureTeamsEnabled(agent, signal, { autoEnableTeams: cfg.autoEnableTeams })
  const live = await validateLiveConfig(ctx, effectiveCfg, agent, signal)
  const rootCwd = cwdOf(agent)
  if (!isAbsolute(rootCwd ?? '')) {
    throw new Error('Không xác định được thư mục làm việc tuyệt đối của phiên Lead.')
  }

  const sessionId = agent.session.id
  const startGen = plan.generation
  const gitProbe = await probeWorkspaceGitState(rootCwd).catch(() => ({ gitState: 'no_git' }))
  const isGitReady = gitProbe.gitState === 'ready'
  const fsInspectActive = Boolean(svc.isFsInspectActiveFor?.(agent))
  const repoFingerprint = buildRepoFingerprint(rootCwd, {
    platform: process.platform,
    gitState: gitProbe.gitState,
    fsFallbackActive: fsInspectActive,
  })
  const catalog = await discoverCapabilitiesCatalog(ctx, rootCwd, signal, { scope: agent })
  const catalogOverview = [
    `Total installed global tools: ${catalog.totalTools} (~${catalog.totalEstimatedTokens} tok)`,
    `Tool groups: ${catalog.toolGroups.map(g => `${g.id}(${g.toolCount})`).join(', ') || '(none)'}`,
    `Skills: ${catalog.skills.length}, Agency experts: ${catalog.experts.filter(e => !e.conflict).length}`,
  ].join('\n')

  // Build route candidate list: Worker Pool tiers in priority order, plus Lead fallback.
  const baseRoutes = []
  const seenKeys = new Set()
  for (const tier of live.workerPool ?? []) {
    const key = routeKey(tier)
    if (!key || seenKeys.has(key) || plan.poolDegraded?.[key]) continue
    seenKeys.add(key)
    baseRoutes.push(tierRoute(tier))
  }
  const leadRoute = tierRoute(live.lead)
  const leadKey = routeKey(leadRoute)
  if (leadKey && !seenKeys.has(leadKey)) {
    seenKeys.add(leadKey)
    baseRoutes.push(leadRoute)
  }
  if (baseRoutes.length === 0) {
    throw new Error('Không có route model nào khả dụng để chạy planning research.')
  }

  const timeoutMs = (Number.isSafeInteger(planningResearchTimeoutMs) && planningResearchTimeoutMs > 0)
    ? planningResearchTimeoutMs
    : ((Number.isSafeInteger(cfg?.planningResearchTimeoutMs) && cfg.planningResearchTimeoutMs > 0)
      ? cfg.planningResearchTimeoutMs
      : PLANNING_RESEARCH_TIMEOUT_MS)
  const maxSummaryChars = Number.isSafeInteger(cfg?.maxResearchSummaryChars) && cfg.maxResearchSummaryChars >= 1_000
    ? cfg.maxResearchSummaryChars
    : MAX_RESEARCH_SUMMARY_CHARS
  const maxPromptChars = Number.isSafeInteger(cfg?.maxDispatchPromptChars) && cfg.maxDispatchPromptChars >= 16_000
    ? cfg.maxDispatchPromptChars
    : MAX_DISPATCH_PROMPT_CHARS
  const deepMode = Boolean(plan.deepPlanning || cfg.planningDepth === 'deep')
  const planningMcpGroups = Array.isArray(cfg?.planningMcpGroups)
    ? cfg.planningMcpGroups
    : (Array.isArray(live?.planningMcpGroups) ? live.planningMcpGroups : [])
  const vettedResearchMcpTools = resolvePlanningResearchMcpTools(catalog, planningMcpGroups)
  const maxTransientRetries = Number.isSafeInteger(cfg?.transientMaxRetries) && cfg.transientMaxRetries >= 0
    ? Math.min(cfg.transientMaxRetries, 5)
    : 2
  const retryBaseDelayMs = Number.isSafeInteger(transientRetryOptions?.baseDelayMs)
    ? transientRetryOptions.baseDelayMs
    : 1_500
  const deadlineAt = now() + timeoutMs
  const remainingMs = () => deadlineAt - now()
  const fullEntries = new Array(specs.length)

  const runOne = async (spec, idx) => {
    const runId = `pr-${token()}`
    const allowTools = buildRoleAllowlist(`research_${spec.role}`, {
      plan,
      catalog,
      isGitReady,
      fsInspectActive,
      planningMcpGroups,
    })
    const roleLabel = spec.role.replaceAll('_', '-')
    const subagentName = makeSubagentName('worker', `pr-${roleLabel}`)
    const prompt = buildResearchPrompt(spec.role, {
      objective: plan.objective,
      focus: spec.focus,
      queryHints: spec.queryHints,
      repoFingerprint,
      catalogOverview: spec.role === 'capability_curator' ? catalogOverview : '',
      platform: process.platform,
      isGitReady,
      fsInspectActive,
      deep: deepMode,
      researchMcpTools: spec.role === 'web_researcher' ? vettedResearchMcpTools : [],
      maxPromptChars,
    })

    // Rotate starting route across parallel agents, with full failover to remaining routes + Lead.
    const orderedRoutes = [
      ...baseRoutes.slice(idx % baseRoutes.length),
      ...baseRoutes.slice(0, idx % baseRoutes.length),
    ]

    const baseRoleTools = (RESEARCH_ROLE_ALLOWLISTS[spec.role] ?? [])
      .filter(name => (isGitReady || name !== 'mission_git_inspect'))
    const extraAllowedTools = [
      ...new Set([
        ...baseRoleTools,
        ...(fsInspectActive ? ['mission_fs_inspect'] : []),
        ...(spec.role === 'web_researcher' ? vettedResearchMcpTools : []),
      ]),
    ]
    const researchIsolationProfile = {
      toolIsolation: cfg.toolIsolation,
      allowTools,
      allowMnemon: spec.role === 'codebase_scout',
      allowMcp: spec.role === 'web_researcher' && vettedResearchMcpTools.length > 0,
      filterPromptSections: true,
      suppressRuntimeContext: true,
      skills: [],
      personaSlug: null,
      cwd: rootCwd,
    }

    let transientRetriesUsed = 0
    while (true) {
      if (signal?.aborted) {
        const abortedEntry = {
          role: spec.role,
          focus: spec.focus,
          status: 'aborted',
          model: `${orderedRoutes[0].provider}/${orderedRoutes[0].model}`,
          summary: '',
          error: 'Planning research bị hủy bởi người dùng (aborted).',
        }
        fullEntries[idx] = { ...abortedEntry, fullText: '' }
        return abortedEntry
      }
      const budgetLeft = remainingMs()
      if (budgetLeft <= 0) {
        const timedEntry = {
          role: spec.role,
          focus: spec.focus,
          status: 'timed_out',
          model: `${orderedRoutes[0].provider}/${orderedRoutes[0].model}`,
          summary: '',
          error: `Research agent "${spec.role}" vượt quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`,
        }
        fullEntries[idx] = { ...timedEntry, fullText: '' }
        return timedEntry
      }

      let activeChildId = randomUUID()
      const allocatedChildIds = new Set([activeChildId])
      const ctrl = new AbortController()
      const childSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
      const job = {
        runId,
        childId: activeChildId,
        sessionId,
        name: subagentName,
        role: 'research',
        researchRole: spec.role,
        mode: 'readonly',
        isGitReady,
        taskId: null,
        milestoneId: null,
        route: orderedRoutes[0],
        cwd: rootCwd,
        startedAt: now(),
        deadlineMs: timeoutMs,
        state: 'running',
        isCapabilityCurator: spec.role === 'capability_curator',
        extraAllowedTools,
      }

      registerPendingChildIsolation?.(activeChildId, researchIsolationProfile)
      trackMissionChild?.(job, plan)

      let activation = null
      let usedRoute = orderedRoutes[0]
      let softTimer = null
      let shouldRetryTransient = false
      let retryLogMsg = ''

      try {
        let lastErr = null
        for (let routeIdx = 0; routeIdx < orderedRoutes.length; routeIdx++) {
          const route = orderedRoutes[routeIdx]
          childSignal.throwIfAborted()
          if (!usable(agent, plan, childSignal) || plan.generation !== startGen) {
            throw new Error('Phiên Mission đã đóng hoặc thay đổi trong lúc chạy planning research.')
          }
          if (routeIdx > 0) {
            const prevChildId = activeChildId
            clearPendingChildIsolation?.(prevChildId)
            disposeChildIsolation?.(prevChildId)
            allocatedChildIds.delete(prevChildId)
            activeChildId = randomUUID()
            allocatedChildIds.add(activeChildId)
            job.childId = activeChildId
            registerPendingChildIsolation?.(activeChildId, researchIsolationProfile)
            trackMissionChild?.(job, plan)
          }
          try {
            usedRoute = route
            job.route = route
            activation = await dispatch(ctx, { agent }, {
              role: 'worker',
              mode: 'readonly',
              route,
              prompt,
              name: subagentName,
              label: `Mission · research · ${spec.role}`,
              cwd: rootCwd,
              delivery: 'caller',
              childId: activeChildId,
              autoEnableTeams: live.autoEnableTeams,
              maxPromptChars,
              signal: childSignal,
            })
            break
          } catch (error) {
            lastErr = error
            if (childSignal.aborted || !isRouteSelectionFailure(error)) throw error
          }
        }
        if (!activation) {
          throw lastErr ?? new Error('Không thể khởi chạy research subagent trên bất kỳ route nào.')
        }

        if (activation.childId && activation.childId !== activeChildId) {
          allocatedChildIds.add(activation.childId)
          job.childId = activation.childId
          trackMissionChild?.(job, plan)
        }

        const budgetBeforeAwait = Math.max(1, remainingMs())
        if (budgetBeforeAwait >= 45_000) {
          const softAtMs = Math.max(Math.floor(budgetBeforeAwait * 0.75), budgetBeforeAwait - 45_000)
          if (softAtMs > 0 && softAtMs < budgetBeforeAwait) {
            softTimer = setTimeout(() => {
              softTimer = null
              const remSec = Math.max(1, Math.round((budgetBeforeAwait - softAtMs) / 1000))
              sendCooperativeWrapUpSteer(
                ctx,
                job,
                childSignal,
                `[DSH Mission] Còn khoảng ${remSec}s trước timeout planning_research. `
                + 'Hãy dừng gọi thêm tool đọc/tìm mới và xuất ngay báo cáo tóm tắt có trích dẫn bằng chứng đã kiểm chứng.',
                `Planning research wrap-up (${remSec}s left)`,
              )
            }, softAtMs)
            softTimer.unref?.()
          }
        }

        const awaited = await awaitCriticWithBudget(activation.result, budgetBeforeAwait, childSignal, signal)
        if (softTimer) {
          clearTimeout(softTimer)
          softTimer = null
        }
        if (awaited.aborted) {
          job.state = 'aborted'
          ctrl.abort()
          const subagents = ctx.get('subagents')
          if (job.childId && typeof subagents?.interrupt === 'function') {
            try { subagents.interrupt(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
          }
          await disposeActivationBounded(activation, live.disposeGraceMs, ctx, job.childId)
          const abortedEntry = {
            role: spec.role,
            focus: spec.focus,
            status: 'aborted',
            model: `${usedRoute.provider}/${usedRoute.model}`,
            summary: '',
            error: 'Planning research bị hủy bởi người dùng (aborted).',
          }
          fullEntries[idx] = { ...abortedEntry, fullText: '' }
          return abortedEntry
        }
        if (awaited.timedOut) {
          job.state = 'timed_out'
          ctrl.abort()
          const subagents = ctx.get('subagents')
          if (job.childId && typeof subagents?.interrupt === 'function') {
            try { subagents.interrupt(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
          }
          await disposeActivationBounded(activation, live.disposeGraceMs, ctx, job.childId)
          const timedEntry = {
            role: spec.role,
            focus: spec.focus,
            status: 'timed_out',
            model: `${usedRoute.provider}/${usedRoute.model}`,
            summary: '',
            error: `Research agent "${spec.role}" vượt quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`,
          }
          fullEntries[idx] = { ...timedEntry, fullText: '' }
          return timedEntry
        }

        const sum = summarize(awaited.value)
        await disposeActivationBounded(activation, live.disposeGraceMs, ctx, job.childId)
        if (sum.reason !== 'completed') {
          const capturedChildError = getTrackedChildError?.(runId, job.childId) ?? null
          if (!signal?.aborted
            && transientRetriesUsed < maxTransientRetries
            && isTransientCriticError([awaited.value, sum.text, capturedChildError])
            && remainingMs() > 3_000) {
            shouldRetryTransient = true
            retryLogMsg = `stopReason=${sum.reason}`
          } else {
            job.state = sum.reason
            const rawText = sum.fullText || sum.text || '(không có phản hồi)'
            const incompleteEntry = {
              role: spec.role,
              focus: spec.focus,
              status: sum.reason,
              model: `${usedRoute.provider}/${usedRoute.model}`,
              summary: clipText(rawText, maxSummaryChars),
              error: `stopReason=${sum.reason}`,
            }
            fullEntries[idx] = { ...incompleteEntry, fullText: rawText }
            return incompleteEntry
          }
        } else {
          job.state = 'completed'
          const rawText = sum.fullText || sum.text || '(không có phản hồi)'
          const doneEntry = {
            role: spec.role,
            focus: spec.focus,
            status: 'completed',
            model: `${usedRoute.provider}/${usedRoute.model}`,
            summary: clipText(rawText, maxSummaryChars),
          }
          fullEntries[idx] = { ...doneEntry, fullText: rawText }
          return doneEntry
        }
      } catch (error) {
        if (softTimer) {
          clearTimeout(softTimer)
          softTimer = null
        }
        job.state = 'error'
        ctrl.abort()
        if (activation) await disposeActivationBounded(activation, live.disposeGraceMs, ctx, job.childId)
        if (!signal?.aborted
          && transientRetriesUsed < maxTransientRetries
          && isTransientCriticError(error)
          && remainingMs() > 3_000) {
          shouldRetryTransient = true
          retryLogMsg = clipText(error?.message || String(error), 200)
        } else {
          const errEntry = {
            role: spec.role,
            focus: spec.focus,
            status: 'error',
            model: `${usedRoute.provider}/${usedRoute.model}`,
            summary: '',
            error: clipText(error?.message || String(error), 400),
          }
          fullEntries[idx] = { ...errEntry, fullText: '' }
          return errEntry
        }
      } finally {
        if (softTimer) clearTimeout(softTimer)
        if (job.childId) allocatedChildIds.add(job.childId)
        for (const cid of allocatedChildIds) {
          clearPendingChildIsolation?.(cid)
          disposeChildIsolation?.(cid)
        }
        untrackMissionChild?.(runId)
      }

      if (shouldRetryTransient) {
        transientRetriesUsed++
        const delayMs = Math.min(retryBaseDelayMs, Math.max(0, remainingMs() - 50))
        ctx?.logger?.warn?.(
          `Mission: research "${spec.role}" gặp lỗi upstream tạm thời (${retryLogMsg}); thử lại (${transientRetriesUsed}/${maxTransientRetries}) sau ${delayMs}ms.`,
        )
        const slept = await cancellableCriticSleep(delayMs, signal)
        if (!slept || signal?.aborted) {
          const abortedEntry = {
            role: spec.role,
            focus: spec.focus,
            status: 'aborted',
            model: `${usedRoute.provider}/${usedRoute.model}`,
            summary: '',
            error: 'Planning research bị hủy trong lúc chờ thử lại (aborted).',
          }
          fullEntries[idx] = { ...abortedEntry, fullText: '' }
          return abortedEntry
        }
        continue
      }
      break
    }
  }

  const settled = await Promise.all(specs.map((spec, idx) => runOne(spec, idx)))
  const okCount = settled.filter(r => r.status === 'completed').length
  const canPersistResearch = !signal?.aborted
    && (typeof usable !== 'function' || (usable(agent, plan, signal) && plan.generation === startGen))
  const persistedArtifact = canPersistResearch
    ? await Promise.resolve(
      svc.recordPlanningResearch?.(agent, plan, {
        results: settled,
        fullEntries: fullEntries.filter(Boolean),
        okCount,
        at: now(),
      }),
    ).catch(() => null)
    : null
  const sections = settled.map(entry => [
    `### [${entry.role}] (${entry.status} · ${entry.model}) — ${entry.focus}`,
    entry.summary || (entry.error ? `Error: ${entry.error}` : '(trống)'),
  ].join('\n'))
  const artifactHint = typeof persistedArtifact === 'string' && persistedArtifact
    ? `Đã lưu toàn bộ kết quả khảo sát tại artifact \`${persistedArtifact}\` (gọi \`mission_inspect_artifact({ kind: "research" })\` để xem đầy đủ).`
    : ''

  return {
    ok: okCount > 0,
    results: settled,
    ...(typeof persistedArtifact === 'string' && persistedArtifact ? { research_artifact: persistedArtifact } : {}),
    message: [
      `Planning research hoàn tất (${okCount}/${settled.length} agent thành công).`,
      ...(artifactHint ? [artifactHint] : []),
      '',
      ...sections,
    ].join('\n\n'),
  }
}

// ---------------------------------------------------------------------------
// Adversarial Plan Critic (0.5.0 · ADR-0005)
// ---------------------------------------------------------------------------

const PLAN_CRITIC_VERDICT_SET = new Set(PLAN_CRITIC_VERDICTS)

const CRITIC_TRANSIENT_HTTP_STATUSES = new Set([
  408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 529, 530,
])
const CRITIC_TRANSIENT_CODES = new Set([
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'RATE_LIMIT',
  'EMPTY_RESPONSE',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'HTTP_408',
  'HTTP_429',
  'HTTP_500',
  'HTTP_502',
  'HTTP_503',
  'HTTP_504',
  'HTTP_520',
  'HTTP_521',
  'HTTP_522',
  'HTTP_523',
  'HTTP_524',
  'HTTP_525',
  'HTTP_526',
  'HTTP_529',
  'HTTP_530',
])
const CRITIC_NON_TRANSIENT_CODES = new Set([
  'ABORT_ERR',
  'ABORTED',
  'AUTH',
  'QUOTA',
  'INVALID_REQUEST',
  'CONTEXT_WINDOW_EXCEEDED',
  'NO_ADAPTER',
  'UNSUPPORTED_REASONING_EFFORT',
  'INVALID_MODEL',
  'MODEL_NOT_FOUND',
  'MODEL_UNAVAILABLE',
  'MODEL_NOT_ALLOWED',
  'MODEL_SELECTION_POLICY_DENIED',
  'MODEL_POLICY_DENIED',
  'DUPLICATE_AGENT_NAME',
  'MISSION_SESSION_CHANGED',
])
const CRITIC_NON_TRANSIENT_RE = /\b(?:ABORT_ERR|AbortError|MISSION_[A-Z_]+|DUPLICATE_AGENT_NAME)\b|invalid api key|unauthorized|forbidden|quota exceeded|context.?window.?exceeded|payload too large/iu
const CRITIC_TRANSIENT_TEXT_RE = /\b(?:408|429|500|502|503|504|52[0-6]|529|530)\b|origin_response_timeout|cloudflare_error|bad gateway|gateway timeout|service unavailable|too many requests|rate.?limit|overloaded|temporarily unavailable|upstream (?:request )?timeout|\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b|socket hang up|premature close/iu

function isTransientCriticError(input) {
  if (!input) return false
  const items = Array.isArray(input) ? input : [input]
  for (const item of items) {
    if (!item) continue
    if (typeof item === 'object') {
      if (item.name === 'AbortError' || CRITIC_NON_TRANSIENT_CODES.has(item.code)) return false
      if (CRITIC_TRANSIENT_CODES.has(item.code)) return true
      const status = Number(item.status ?? item.statusCode ?? item.failure?.status ?? item.failure?.statusCode)
      if (Number.isInteger(status)) {
        if (CRITIC_TRANSIENT_HTTP_STATUSES.has(status)) return true
        if (status >= 400 && status < 500) return false
      }
      if (typeof item.failure?.code === 'string') {
        if (CRITIC_NON_TRANSIENT_CODES.has(item.failure.code)) return false
        if (CRITIC_TRANSIENT_CODES.has(item.failure.code)) return true
      }
    }
    const msg = typeof item === 'string'
      ? item
      : (typeof item?.message === 'string'
        ? item.message
        : (typeof item?.failure?.message === 'string' ? item.failure.message : ''))
    if (!msg) continue
    if (CRITIC_NON_TRANSIENT_RE.test(msg)) return false
    if (CRITIC_TRANSIENT_TEXT_RE.test(msg)) return true
  }
  return false
}

function cancellableCriticSleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false)
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve(true)
  return new Promise(resolve => {
    let done = false
    const onAbort = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      signal?.removeEventListener?.('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function awaitCriticWithBudget(promise, ms, childSignal, outerSignal) {
  return new Promise((resolve, reject) => {
    if (outerSignal?.aborted) {
      Promise.resolve(promise).catch(ignore)
      resolve({ timedOut: false, aborted: true })
      return
    }
    if (childSignal?.aborted) {
      Promise.resolve(promise).catch(ignore)
      resolve({ timedOut: true, aborted: false })
      return
    }
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      childSignal?.removeEventListener?.('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ timedOut: !outerSignal?.aborted, aborted: Boolean(outerSignal?.aborted) })
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ timedOut: true, aborted: false })
    }, Math.max(1, ms))
    timer.unref?.()
    childSignal?.addEventListener?.('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      value => {
        if (settled) return
        settled = true
        cleanup()
        resolve({ timedOut: false, aborted: false, value })
      },
      error => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

function normalizeStringList(raw, { max = 50, maxChars = 1_000 } = {}) {
  if (raw === undefined || raw === null) return { ok: true, list: [] }
  if (!Array.isArray(raw)) return { ok: false, list: [] }
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') return { ok: false, list: [] }
    const clean = item.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clipText(clean, maxChars))
    if (out.length >= max) break
  }
  return { ok: true, list: out }
}

function normalizeCriticalFindings(raw) {
  if (raw === undefined || raw === null) return { ok: true, list: [] }
  if (!Array.isArray(raw)) return { ok: false, list: [] }
  const out = []
  for (const item of raw) {
    if (!isPlainObject(item)) return { ok: false, list: [] }
    const message = typeof item.message === 'string' ? item.message.trim() : ''
    if (!message) continue
    const area = typeof item.area === 'string' && item.area.trim()
      ? clipText(item.area.trim(), 120)
      : 'general'
    const evidence = typeof item.evidence === 'string' && item.evidence.trim()
      ? clipText(item.evidence.trim(), 1_500)
      : undefined
    out.push({
      area,
      message: clipText(message, 1_500),
      ...(evidence !== undefined ? { evidence } : {}),
    })
    if (out.length >= 50) break
  }
  return { ok: true, list: out }
}

function validateStructuredCriticObject(obj) {
  if (!isPlainObject(obj)) return null
  const verdict = typeof obj.verdict === 'string' ? obj.verdict.trim() : ''
  if (!PLAN_CRITIC_VERDICT_SET.has(verdict)) return null
  if (typeof obj.summary !== 'string') return null

  const verifiedPathsRes = normalizeStringList(obj.verified_paths ?? obj.verifiedPaths, { max: 100, maxChars: 500 })
  if (!verifiedPathsRes.ok) return null
  const findingsRes = normalizeCriticalFindings(obj.critical_findings ?? obj.criticalFindings)
  if (!findingsRes.ok) return null
  const warningsRes = normalizeStringList(obj.warnings, { max: 50, maxChars: 1_000 })
  if (!warningsRes.ok) return null
  const openQuestionsRes = normalizeStringList(obj.open_questions ?? obj.openQuestions, { max: 30, maxChars: 1_000 })
  if (!openQuestionsRes.ok) return null

  return {
    verdict,
    summary: clipText(obj.summary.trim(), 4_000),
    verifiedPaths: verifiedPathsRes.list,
    criticalFindings: findingsRes.list,
    warnings: warningsRes.list,
    openQuestions: openQuestionsRes.list,
  }
}

function parseCriticJsonFromText(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  const tryJson = candidate => {
    try {
      return validateStructuredCriticObject(JSON.parse(candidate))
    } catch {
      return null
    }
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const direct = tryJson(trimmed)
    if (direct) return direct
  }
  const fenceRe = /```(?:json\b)?\s*([\s\S]*?)```/gi
  const matches = [...trimmed.matchAll(fenceRe)]
  for (let i = matches.length - 1; i >= 0; i--) {
    const parsed = tryJson(matches[i][1].trim())
    if (parsed) return parsed
  }
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const embedded = tryJson(trimmed.slice(firstBrace, lastBrace + 1))
    if (embedded) return embedded
  }
  return null
}

/**
 * Parse and normalize Plan Critic output from a structured payload, raw JSON
 * string, or full subagent activation result envelope. Returns `null` when
 * incomplete or malformed (fail-closed on parser, fail-open in `runPlanCritic`).
 */
export function parsePlanCriticOutput(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') return parseCriticJsonFromText(raw)
  if (!isPlainObject(raw)) return null

  // Direct structured payload.
  if (typeof raw.verdict === 'string') {
    return validateStructuredCriticObject(raw)
  }

  // Subagent activation result envelope (`{ stopReason, structured, output }`).
  if (raw.stopReason !== undefined && raw.stopReason !== 'completed') {
    return null
  }
  const structuredCandidate = raw.structured ?? raw.structuredOutput ?? null
  if (structuredCandidate !== null && structuredCandidate !== undefined) {
    return validateStructuredCriticObject(structuredCandidate)
  }
  if (Array.isArray(raw.output)) {
    const sum = summarize(raw)
    if (sum.reason !== 'completed') return null
    return parseCriticJsonFromText(sum.fullText)
  }
  return null
}

/**
 * Build the adversarial read-only prompt for the `planning_critic` subagent
 * verifying a candidate Mission plan directly against the repository.
 */
export function buildPlanCriticPrompt(candidatePlan = {}, opts = {}) {
  const plan = isPlainObject(candidatePlan) ? candidatePlan : {}
  const platform = typeof opts.platform === 'string' && opts.platform ? opts.platform : process.platform
  const isGitReady = opts.isGitReady !== false
  const fsInspectActive = Boolean(opts.fsInspectActive)
  const researchArtifactPath = typeof opts.researchArtifactPath === 'string' && opts.researchArtifactPath.trim()
    ? opts.researchArtifactPath.trim()
    : null
  const repoFingerprint = isPlainObject(opts.repoFingerprint) ? opts.repoFingerprint : null
  const previousCritic = isPlainObject(opts.previousCritic) ? opts.previousCritic : null

  const availableTools = [
    '`read`',
    '`glob`',
    '`grep`',
    '`working_directory`',
    '`structured_output`',
    ...(fsInspectActive ? ['`mission_fs_inspect` (pure-Node read/list/glob/grep fallback)'] : []),
    ...(isGitReady ? ['`mission_git_inspect`'] : []),
    '`mnemon_recall`/`mnemon_document_search` (if available)',
  ]

  const envNotes = [
    ...(isGitReady ? [] : ['- Workspace is NOT a ready Git repository: DO NOT call `mission_git_inspect`.']),
    ...(platform === 'win32' ? ['- Host OS is Windows (`win32`): flag Windows path/shell portability edge cases.'] : []),
    ...(researchArtifactPath
      ? [`- Prior planning research & user clarifications live at \`${researchArtifactPath}\` — read only targeted sections via \`read\` (limit/offset) if checking a concrete contradiction; do NOT read the entire file unless necessary (DO NOT call \`mission_inspect_artifact\`, which is Lead-only).`]
      : ['- DO NOT call `mission_inspect_artifact` (Lead-only).']),
  ]

  const objective = String(plan.objective ?? opts.objective ?? '').trim()
  const title = String(plan.title ?? '').trim()
  const summary = String(plan.summary ?? '').trim()
  const tasks = Array.isArray(plan.tasks) ? plan.tasks : []
  const milestones = Array.isArray(plan.milestones) ? plan.milestones : []
  const assertions = Array.isArray(plan.validationContract)
    ? plan.validationContract
    : (Array.isArray(plan.assertions) ? plan.assertions : [])
  const designOptions = Array.isArray(plan.designOptions)
    ? plan.designOptions
    : (Array.isArray(plan.design_options) ? plan.design_options : [])
  const risks = Array.isArray(plan.risks) ? plan.risks : []
  const capabilities = isPlainObject(plan.capabilities) ? plan.capabilities : null
  const clarifications = isPlainObject(plan.clarifications) ? plan.clarifications : null

  const sections = [
    [
      'You are an independent, adversarial READ-ONLY Plan Critic for DSH Mission planning.',
      `Available read-only tools: ${availableTools.join(', ')}.`,
      ...envNotes,
      '- NEVER attempt file writes, edits, shell commands, or spawning subagents.',
      '- NEVER call `ask_user_question` (subagents cannot prompt the user directly). Put any unresolved user-facing ambiguity in `open_questions[]` so Lead can clarify with the user.',
      '',
      'Inspection Budget (CRITICAL — avoid timeout):',
      '- Batch parallel read-only calls into **2–3 focused waves (<= 10–12 tool calls total)** rather than reading the entire repo sequentially.',
      '- Spot-check cited paths/symbols/callers/`write_scopes`/test entrypoints directly; stop exploring and call `structured_output` immediately once your 6 checks are grounded.',
      '',
      'Verify this candidate plan directly against the real repository (zero guessing) across 6 checks:',
      '1. **File Paths & Symbols**: Verify cited paths, exported functions, routes, and config keys exist in the repo. Flag hallucinated paths or wrong signatures.',
      '2. **Callers & Impact Radius**: Check callers, importers, and tests of every symbol being modified; flag missed callers or breaking contract regressions.',
      '3. **`write_scopes` Completeness & Disjointness**: Verify every file a `worktree` task plans to modify (including tests/generated outputs) is covered by its `write_scopes`, and parallel sibling tasks do not collide.',
      '4. **Cross-Task Interface Contracts & Dependencies**: Verify parallel/dependent tasks agree on exact function signatures, HTTP routes, JSON schemas, error codes, and `blocked_by` ordering.',
      '5. **Verification & Assertions (`verify_hint`)**: Verify cited test files, scripts, and commands actually exist and genuinely verify the objective.',
      '6. **Clarifications, Governance & Edge Cases**: Check alignment with user clarifications/assumptions, repo governance docs (`AGENTS.md`, registries, ADRs if present), backward compatibility, and OS/non-Git boundaries.',
      '',
      'Verdict rules (return strictly via `structured_output` matching `PLAN_CRITIC_OUTPUT_SCHEMA`):',
      '- `APPROVE`: Plan is grounded in verified codebase evidence with zero blocking defects.',
      '- `APPROVE_WITH_NOTES`: Plan is safe for human review; put non-blocking improvements in `warnings[]`.',
      '- `REVISE`: Use ONLY when you verified concrete blocking defects backed by codebase evidence in `critical_findings[]` (`{ area, message, evidence }`). Do NOT reject on style preferences.',
      '- Populate `verified_paths[]` with the actual repo files you inspected.',
    ].join('\n'),
    `Environment: platform=${platform}, gitReady=${isGitReady}, fsInspectFallback=${fsInspectActive}`,
  ]

  if (repoFingerprint?.markers?.length) {
    sections.push(
      `Repo fingerprint: markers=[${repoFingerprint.markers.join(', ')}], ecosystems=[${(repoFingerprint.ecosystems ?? []).join(', ')}]`,
    )
  }

  if (previousCritic && typeof previousCritic.verdict === 'string') {
    const prevFindings = Array.isArray(previousCritic.criticalFindings) ? previousCritic.criticalFindings : []
    const prevLines = [
      `Previous Critic Review (verdict=${previousCritic.verdict}): ${clipText(previousCritic.summary || '', 600)}`,
      ...prevFindings.slice(0, 8).map(f => `- [${f.area || 'general'}] ${clipText(f.message || '', 300)}`),
    ]
    sections.push(prevLines.join('\n'))
  }

  sections.push([
    '## Candidate Plan',
    objective ? `Objective: ${clipText(objective, 2_500)}` : '',
    title ? `Title: ${clipText(title, 300)}` : '',
    summary ? `Summary:\n${clipText(summary, 4_000)}` : '',
  ].filter(Boolean).join('\n'))

  if (clarifications) {
    const cLines = ['## User Clarifications & Assumptions']
    if (clarifications.status) cLines.push(`Status: ${clarifications.status}`)
    if (Array.isArray(clarifications.decisions) && clarifications.decisions.length > 0) {
      cLines.push('Decisions:', ...clarifications.decisions.slice(0, 15).map(d => `- ${clipText(String(d), 400)}`))
    }
    if (Array.isArray(clarifications.assumptions) && clarifications.assumptions.length > 0) {
      cLines.push('Assumptions:', ...clarifications.assumptions.slice(0, 15).map(a => `- ${clipText(String(a), 400)}`))
    }
    sections.push(cLines.join('\n'))
  }

  if (milestones.length > 0) {
    sections.push([
      '## Milestones',
      ...milestones.slice(0, 12).map(m =>
        `- ${m.id}: ${clipText(m.title || '', 160)}${m.description ? ` — ${clipText(m.description, 300)}` : ''}`),
    ].join('\n'))
  }

  if (tasks.length > 0) {
    const taskLines = ['## Tasks']
    for (const t of tasks.slice(0, 32)) {
      const scopes = t.writeScopes ?? t.write_scopes ?? []
      const deps = t.blockedBy ?? t.blocked_by ?? []
      const assertionIds = t.assertionIds ?? t.assertion_ids ?? []
      const toolGroups = t.toolGroups ?? t.tool_groups ?? []
      const milestoneId = t.milestoneId ?? t.milestone_id ?? ''
      const personaSlug = t.personaSlug ?? t.persona_slug ?? ''
      const meta = [
        `mode=${t.mode || 'worktree'}`,
        milestoneId ? `milestone=${milestoneId}` : null,
        deps.length ? `blocked_by=[${deps.join(', ')}]` : null,
        scopes.length ? `write_scopes=[${scopes.join(', ')}]` : null,
        assertionIds.length ? `assertions=[${assertionIds.join(', ')}]` : null,
        toolGroups.length ? `tool_groups=[${toolGroups.join(', ')}]` : null,
        personaSlug ? `persona=${personaSlug}` : null,
      ].filter(Boolean).join(' · ')
      taskLines.push(`### ${t.id || '?'} — ${clipText(t.subject || '', 200)} (${meta})`)
      if (t.description) taskLines.push(clipText(t.description, 1_800))
    }
    sections.push(taskLines.join('\n'))
  }

  if (assertions.length > 0) {
    sections.push([
      '## Validation Assertions',
      ...assertions.slice(0, 32).map(a => {
        const hint = a.verifyHint ?? a.verify_hint ?? ''
        const ms = a.milestoneId ?? a.milestone_id ?? ''
        return `- ${a.id || '?'} (${a.verifier || 'both'}${ms ? `, ${ms}` : ''}): ${clipText(a.description || '', 400)}${hint ? ` | verify_hint: ${clipText(hint, 300)}` : ''}`
      }),
    ].join('\n'))
  }

  if (designOptions.length > 0) {
    sections.push([
      '## Design Options',
      ...designOptions.slice(0, 8).map(opt =>
        `- ${opt.chosen ? '[CHOSEN] ' : ''}${clipText(opt.title || '', 160)}: ${clipText(opt.summary || '', 400)}`),
    ].join('\n'))
  }

  if (risks.length > 0) {
    sections.push([
      '## Risks & Mitigations',
      ...risks.slice(0, 16).map(r =>
        `- Risk: ${clipText(r.risk || '', 300)} | Mitigation: ${clipText(r.mitigation || '', 300)}`),
    ].join('\n'))
  }

  if (capabilities) {
    const groups = capabilities.toolGroups ?? capabilities.tool_groups ?? []
    const extra = capabilities.extraTools ?? capabilities.extra_tools ?? []
    const skills = capabilities.skills ?? []
    sections.push([
      '## Requested Capabilities',
      `tool_groups=[${groups.join(', ')}], extra_tools=[${extra.join(', ')}], skills=[${skills.join(', ')}]`,
      capabilities.reason ? `reason: ${clipText(capabilities.reason, 400)}` : '',
    ].filter(Boolean).join('\n'))
  }

  const maxPromptChars = Number.isSafeInteger(opts?.maxPromptChars) && opts.maxPromptChars >= 16_000
    ? opts.maxPromptChars
    : MAX_DISPATCH_PROMPT_CHARS
  const prompt = sections.filter(Boolean).join('\n\n')
  return prompt.length <= maxPromptChars ? prompt : clipText(prompt, maxPromptChars)
}

/**
 * Run the strictly read-only Adversarial Plan Critic (`planning_critic`) against
 * a candidate Mission plan prior to Git bootstrap & PlanReviewPanel.
 *
 * Always fails open on timeout/error/malformed output (returning
 * `{ ok: false, verdict: 'ERROR', error, ... }`) and always cleans up pending
 * isolation & child tracking in `finally` so `proposePlan` can never deadlock.
 */
export async function runPlanCritic(svc, agent, candidatePlan = {}, signal = undefined, opts = {}) {
  const nowFn = typeof svc?.now === 'function' ? svc.now : () => Date.now()
  const makeAt = () => new Date(nowFn()).toISOString()
  const makeResult = (fields = {}) => ({
    ok: Boolean(fields.ok),
    verdict: fields.verdict ?? 'ERROR',
    summary: typeof fields.summary === 'string' ? fields.summary : '',
    verifiedPaths: Array.isArray(fields.verifiedPaths) ? fields.verifiedPaths : [],
    criticalFindings: Array.isArray(fields.criticalFindings) ? fields.criticalFindings : [],
    warnings: Array.isArray(fields.warnings) ? fields.warnings : [],
    openQuestions: Array.isArray(fields.openQuestions) ? fields.openQuestions : [],
    childId: fields.childId ?? null,
    modelLabel: fields.modelLabel ?? null,
    error: fields.error ?? null,
    at: fields.at ?? makeAt(),
  })

  try {
    const {
      ctx,
      config,
      rootIsLive,
      cwdOf,
      getPlan,
      safeConfigSnapshot,
      effectiveConfigFor,
      getEffectiveConfig,
      usable,
      ensureTeamsEnabled,
      requireGuardForReadonly,
      trackMissionChild,
      untrackMissionChild,
      registerPendingChildIsolation,
      clearPendingChildIsolation,
      disposeChildIsolation,
      dispatch,
      isFsInspectActiveFor,
      isGitReadyForAgent,
      getGitStatus,
      artifactsFor,
      getArtifactsDir,
      getTrackedChildError,
      planCriticTimeoutMs,
      transientRetryOptions,
    } = svc ?? {}

    if (signal?.aborted) {
      return makeResult({ ok: false, verdict: 'ERROR', error: 'Plan critic bị hủy trước khi khởi chạy (aborted).' })
    }
    if (typeof rootIsLive === 'function' && !rootIsLive(agent)) {
      return makeResult({ ok: false, verdict: 'ERROR', error: 'Chỉ phiên Lead gốc mới được chạy Plan Critic.' })
    }

    const plan = typeof getPlan === 'function' ? getPlan(agent) : null
    if (plan && (plan.paused || plan.phase === 'completed' || plan.approved)) {
      return makeResult({
        ok: false,
        verdict: 'SKIPPED',
        summary: 'Bỏ qua Plan Critic vì trạng thái Mission không còn ở giai đoạn planning.',
      })
    }

    // Fail-closed security invariant: never spawn a read-only critic without tools.guard.
    if (typeof requireGuardForReadonly === 'function') {
      requireGuardForReadonly('Plan critic subagent')
    }

    const resolveEffectiveCfg = typeof effectiveConfigFor === 'function'
      ? effectiveConfigFor
      : (typeof getEffectiveConfig === 'function' ? getEffectiveConfig : null)
    const cfg = typeof safeConfigSnapshot === 'function'
      ? safeConfigSnapshot(agent)
      : (resolveEffectiveCfg ? resolveEffectiveCfg(agent) : (config ?? {}))
    const effectiveCfg = resolveEffectiveCfg ? resolveEffectiveCfg(agent) : (config ?? cfg ?? {})

    if (typeof ensureTeamsEnabled === 'function') {
      await ensureTeamsEnabled(agent, signal, { autoEnableTeams: cfg?.autoEnableTeams })
    }

    const live = await validateLiveConfig(ctx, effectiveCfg, agent, signal)
    const rootCwd = (typeof cwdOf === 'function' ? cwdOf(agent) : null)
      ?? ctx?.get?.('workingDirectory')?.get?.(agent?.session)
      ?? agent?.session?.header?.cwd
      ?? null
    if (!isAbsolute(rootCwd ?? '')) {
      return makeResult({ ok: false, verdict: 'ERROR', error: 'Không xác định được thư mục làm việc tuyệt đối của phiên Lead.' })
    }

    const sessionId = agent?.session?.id ?? null
    const startGen = plan?.generation

    let gitState = 'no_git'
    let isGitReady = false
    if (typeof opts?.isGitReady === 'boolean') {
      isGitReady = opts.isGitReady
      gitState = isGitReady ? 'ready' : 'no_git'
    } else if (typeof getGitStatus === 'function') {
      const gs = await Promise.resolve(getGitStatus(agent, rootCwd)).catch(() => null)
      gitState = typeof gs?.gitState === 'string' && gs.gitState
        ? gs.gitState
        : (gs?.isGitReady === true || gs?.isGitRepo === true ? 'ready' : 'no_git')
      isGitReady = gitState === 'ready' || gs?.isGitReady === true
    } else {
      const gitProbe = await probeWorkspaceGitState(rootCwd).catch(() => null)
      if (gitProbe && typeof gitProbe.gitState === 'string') {
        gitState = gitProbe.gitState
        isGitReady = gitState === 'ready'
      } else if (typeof isGitReadyForAgent === 'function') {
        isGitReady = Boolean(isGitReadyForAgent(agent))
        gitState = isGitReady ? 'ready' : 'no_git'
      }
    }

    const fsInspectActive = typeof opts?.fsInspectActive === 'boolean'
      ? opts.fsInspectActive
      : Boolean(isFsInspectActiveFor?.(agent))

    const artifactsDir = candidatePlan?.artifactsDir
      ?? (typeof getArtifactsDir === 'function' ? getArtifactsDir(agent, plan) : null)
      ?? (sessionId && typeof artifactsFor === 'function' ? artifactsFor(sessionId)?.dir : null)
      ?? plan?.artifactsDir
      ?? null
    const researchFile = candidatePlan?.researchArtifact ?? plan?.planningStats?.researchArtifact ?? null
    const researchArtifactPath = typeof artifactsDir === 'string' && artifactsDir && typeof researchFile === 'string' && researchFile
      ? join(artifactsDir, researchFile)
      : null

    const catalog = await discoverCapabilitiesCatalog(ctx, rootCwd, signal, { scope: agent }).catch(() => null)
    const allowTools = buildRoleAllowlist('planning_critic', {
      plan,
      catalog,
      isGitReady,
      fsInspectActive,
    })

    const platform = typeof opts?.platform === 'string' && opts.platform ? opts.platform : process.platform
    const repoFingerprint = plan?.repoFingerprint ?? buildRepoFingerprint(rootCwd, {
      platform,
      gitState,
      fsFallbackActive: fsInspectActive,
    })

    // Route priority: planCritic -> scrutinyValidator ?? validator -> workerPool[0..N] -> lead.
    const candidateRoutes = []
    const seenKeys = new Set()
    const pushRoute = rawRoute => {
      if (!rawRoute?.provider || !rawRoute?.model) return
      const normalized = tierRoute(rawRoute)
      const key = routeKey(normalized)
      if (!key || seenKeys.has(key)) return
      seenKeys.add(key)
      candidateRoutes.push(normalized)
    }
    pushRoute(live.planCritic)
    pushRoute(live.scrutinyValidator ?? live.validator)
    pushRoute(live.validator)
    for (const tier of Array.isArray(live.workerPool) ? live.workerPool : []) {
      const key = routeKey(tier)
      if (key && plan?.poolDegraded?.[key]) continue
      pushRoute(tier)
    }
    pushRoute(live.lead)
    if (candidateRoutes.length === 0) {
      return makeResult({ ok: false, verdict: 'ERROR', error: 'Không có route model nào khả dụng để chạy Plan Critic.' })
    }

    const maxPromptChars = Number.isSafeInteger(cfg?.maxDispatchPromptChars) && cfg.maxDispatchPromptChars >= 16_000
      ? cfg.maxDispatchPromptChars
      : MAX_DISPATCH_PROMPT_CHARS
    const prompt = buildPlanCriticPrompt(candidatePlan, {
      objective: candidatePlan?.objective ?? plan?.objective ?? '',
      platform,
      isGitReady,
      fsInspectActive,
      researchArtifactPath,
      repoFingerprint,
      previousCritic: opts?.previousCritic ?? plan?.planningStats?.lastCritic ?? null,
      maxPromptChars,
    })

    const rawTimeout = opts?.timeoutMs ?? planCriticTimeoutMs ?? cfg?.planCriticTimeoutMs
    const timeoutMs = Number.isSafeInteger(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : PLAN_CRITIC_TIMEOUT_MS
    const deadlineAt = nowFn() + timeoutMs
    const remainingMs = () => deadlineAt - nowFn()
    const maxTransientRetries = Number.isSafeInteger(opts?.maxTransientRetries) && opts.maxTransientRetries >= 0
      ? Math.min(opts.maxTransientRetries, 5)
      : (Number.isSafeInteger(cfg?.transientMaxRetries) && cfg.transientMaxRetries >= 0
        ? Math.min(cfg.transientMaxRetries, 5)
        : 1)
    const retryBaseDelayMs = Number.isSafeInteger(opts?.retryDelayMs) && opts.retryDelayMs >= 0
      ? opts.retryDelayMs
      : (Number.isSafeInteger(transientRetryOptions?.baseDelayMs) ? transientRetryOptions.baseDelayMs : 1_500)

    let transientRetriesUsed = 0

    while (true) {
      if (signal?.aborted) {
        return makeResult({ ok: false, verdict: 'ERROR', error: 'Plan critic bị hủy (aborted).' })
      }
      const budgetLeft = remainingMs()
      if (budgetLeft <= 0) {
        return makeResult({
          ok: false,
          verdict: 'ERROR',
          error: `Plan critic vượt quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`,
        })
      }

      const runId = `pc-${token()}`
      let activeChildId = randomUUID()
      const allocatedChildIds = new Set([activeChildId])
      const subagentName = makeSubagentName('validator', 'plan-critic')
      const ctrl = new AbortController()
      const childSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
      const attemptTimer = setTimeout(() => ctrl.abort(new Error('Plan critic timed out')), Math.max(1, budgetLeft))
      attemptTimer.unref?.()

      let usedRoute = candidateRoutes[0]
      let activation = null
      let softTimer = null
      const job = {
        runId,
        childId: activeChildId,
        sessionId,
        name: subagentName,
        role: 'planning_critic',
        mode: 'readonly',
        isGitReady,
        taskId: null,
        milestoneId: null,
        route: usedRoute,
        cwd: rootCwd,
        startedAt: nowFn(),
        deadlineMs: timeoutMs,
        state: 'running',
        extraAllowedTools: [],
      }

      const criticIsolationProfile = {
        role: 'planning_critic',
        toolIsolation: cfg?.toolIsolation ?? 'strict',
        allowTools,
        allowMnemon: true,
        allowMcp: false,
        filterPromptSections: true,
        suppressRuntimeContext: true,
        skills: [],
        personaSlug: null,
        cwd: rootCwd,
        isGitReady,
        fsInspectActive,
        plan,
      }
      registerPendingChildIsolation?.(activeChildId, criticIsolationProfile)
      trackMissionChild?.(job, plan)

      const startChild = async (route, childIdForAttempt) => {
        if (typeof dispatch === 'function') {
          return dispatch(ctx, { agent }, {
            role: 'validator',
            mode: 'readonly',
            route,
            prompt,
            name: subagentName,
            label: 'Mission · planning_critic',
            cwd: rootCwd,
            delivery: 'caller',
            outputSchema: PLAN_CRITIC_OUTPUT_SCHEMA,
            childId: childIdForAttempt,
            autoEnableTeams: live.autoEnableTeams ?? cfg?.autoEnableTeams ?? true,
            maxPromptChars,
            signal: childSignal,
          })
        }
        const subagents = ctx?.get?.('subagents')
        if (typeof subagents?.startActivation !== 'function') {
          throw new Error('Dịch vụ subagent không khả dụng để chạy Plan Critic.')
        }
        return subagents.startActivation({
          provider: 'spawn',
          parent: agent,
          name: subagentName,
          label: 'Mission · planning_critic',
          cwd: rootCwd,
          maxDepth: 1,
          agentOptions: {
            provider: route.provider,
            model: route.model,
            ...(route.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
          },
          prompt: [{ type: 'text', text: prompt }],
          signal: childSignal,
          delivery: 'caller',
          outputSchema: PLAN_CRITIC_OUTPUT_SCHEMA,
          suppressRuntimeContext: true,
          childId: childIdForAttempt,
        })
      }

      let shouldRetryTransient = false
      let retryLogMsg = ''

      try {
        let lastRouteErr = null
        for (let routeIdx = 0; routeIdx < candidateRoutes.length; routeIdx++) {
          const route = candidateRoutes[routeIdx]
          childSignal.throwIfAborted()
          if (typeof usable === 'function' && plan && (!usable(agent, plan, childSignal) || (startGen !== undefined && plan.generation !== startGen))) {
            throw Object.assign(
              new Error('Phiên Mission đã đóng hoặc thay đổi trong lúc chạy Plan Critic.'),
              { code: 'MISSION_SESSION_CHANGED' },
            )
          }
          if (routeIdx > 0) {
            const prevChildId = activeChildId
            clearPendingChildIsolation?.(prevChildId)
            disposeChildIsolation?.(prevChildId)
            allocatedChildIds.delete(prevChildId)
            activeChildId = randomUUID()
            allocatedChildIds.add(activeChildId)
            job.childId = activeChildId
            registerPendingChildIsolation?.(activeChildId, criticIsolationProfile)
            trackMissionChild?.(job, plan)
          }
          try {
            usedRoute = route
            job.route = route
            activation = await startChild(route, activeChildId)
            break
          } catch (error) {
            lastRouteErr = error
            if (childSignal.aborted || !isRouteSelectionFailure(error)) throw error
          }
        }
        if (!activation) {
          throw lastRouteErr ?? new Error('Không thể khởi chạy Plan Critic trên bất kỳ route nào.')
        }

        if (activation.childId && activation.childId !== activeChildId) {
          allocatedChildIds.add(activation.childId)
          job.childId = activation.childId
          trackMissionChild?.(job, plan)
        }

        const modelLabel = usedRoute?.provider && usedRoute?.model ? poolTierModel(usedRoute) : null
        const budgetBeforeAwait = Math.max(1, remainingMs())
        if (budgetBeforeAwait >= 45_000) {
          const softAtMs = Math.max(Math.floor(budgetBeforeAwait * 0.72), budgetBeforeAwait - 45_000)
          if (softAtMs > 0 && softAtMs < budgetBeforeAwait) {
            softTimer = setTimeout(() => {
              softTimer = null
              const remSec = Math.max(1, Math.round((budgetBeforeAwait - softAtMs) / 1000))
              sendCooperativeWrapUpSteer(
                ctx,
                job,
                childSignal,
                `[DSH Mission] Còn khoảng ${remSec}s trước timeout Plan Critic. `
                + 'Hãy DỪNG gọi thêm tool đọc file ngay và xuất kết quả `structured_output` dựa trên các phát hiện đã kiểm chứng.',
                `Plan critic wrap-up (${remSec}s left)`,
              )
            }, softAtMs)
            softTimer.unref?.()
          }
        }
        const awaited = await awaitCriticWithBudget(activation.result, budgetBeforeAwait, childSignal, signal)
        if (softTimer) {
          clearTimeout(softTimer)
          softTimer = null
        }

        if (awaited.aborted) {
          job.state = 'aborted'
          ctrl.abort()
          const subagents = ctx?.get?.('subagents')
          if (job.childId && typeof subagents?.interrupt === 'function') {
            try { subagents.interrupt(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
          }
          await disposeActivationBounded(activation, live.disposeGraceMs, ctx, job.childId)
          return makeResult({
            ok: false,
            verdict: 'ERROR',
            childId: job.childId,
            modelLabel,
            error: 'Plan critic bị hủy (aborted).',
          })
        }

        if (awaited.timedOut) {
          job.state = 'timed_out'
          ctrl.abort()
          const subagents = ctx?.get?.('subagents')
          if (job.childId && typeof subagents?.interrupt === 'function') {
            try { subagents.interrupt(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
          }
          await disposeActivationBounded(activation, live.disposeGraceMs, ctx, job.childId)
          return makeResult({
            ok: false,
            verdict: 'ERROR',
            childId: job.childId,
            modelLabel,
            error: `Plan critic vượt quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`,
          })
        }

        const resValue = awaited.value
        job.state = 'completed'
        await disposeActivationBounded(activation, live.disposeGraceMs, ctx, job.childId)

        const sum = summarize(resValue)
        if (sum.reason !== 'completed') {
          const capturedChildError = getTrackedChildError?.(runId, job.childId) ?? null
          if (!signal?.aborted
            && transientRetriesUsed < maxTransientRetries
            && isTransientCriticError([resValue, sum.text, capturedChildError])
            && remainingMs() > 0) {
            shouldRetryTransient = true
            retryLogMsg = `stopReason=${sum.reason}`
          } else {
            return makeResult({
              ok: false,
              verdict: 'ERROR',
              childId: job.childId,
              modelLabel,
              error: clipText(`Plan critic dừng sớm (stopReason=${sum.reason})${sum.text ? `: ${sum.text}` : ''}`, 400),
            })
          }
        } else {
          const parsed = parsePlanCriticOutput(resValue)
          if (!parsed) {
            return makeResult({
              ok: false,
              verdict: 'ERROR',
              childId: job.childId,
              modelLabel,
              error: 'Plan critic trả về kết quả không khớp PLAN_CRITIC_OUTPUT_SCHEMA.',
            })
          }
          return makeResult({
            ok: true,
            verdict: parsed.verdict,
            summary: parsed.summary,
            verifiedPaths: parsed.verifiedPaths,
            criticalFindings: parsed.criticalFindings,
            warnings: parsed.warnings,
            openQuestions: parsed.openQuestions,
            childId: job.childId,
            modelLabel,
            error: null,
          })
        }
      } catch (error) {
        if (softTimer) {
          clearTimeout(softTimer)
          softTimer = null
        }
        job.state = 'error'
        const abortedByTimeout = ctrl.signal.aborted && !signal?.aborted
        ctrl.abort()
        if (activation) await disposeActivationBounded(activation, live.disposeGraceMs, ctx, job.childId)
        const modelLabel = usedRoute?.provider && usedRoute?.model ? poolTierModel(usedRoute) : null
        if (!signal?.aborted
          && !abortedByTimeout
          && error?.code !== 'MISSION_SESSION_CHANGED'
          && transientRetriesUsed < maxTransientRetries
          && isTransientCriticError(error)
          && remainingMs() > 0) {
          shouldRetryTransient = true
          retryLogMsg = clipText(error?.message || String(error), 200)
        } else {
          const timedOutByTimer = abortedByTimeout || (!signal?.aborted && remainingMs() <= 0)
          return makeResult({
            ok: false,
            verdict: 'ERROR',
            childId: job.childId,
            modelLabel,
            error: timedOutByTimer
              ? `Plan critic vượt quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`
              : clipText(error?.message || String(error), 400),
          })
        }
      } finally {
        clearTimeout(attemptTimer)
        if (softTimer) clearTimeout(softTimer)
        if (job.childId) allocatedChildIds.add(job.childId)
        for (const cid of allocatedChildIds) {
          clearPendingChildIsolation?.(cid)
          disposeChildIsolation?.(cid)
        }
        untrackMissionChild?.(runId)
      }

      if (shouldRetryTransient) {
        transientRetriesUsed++
        const delayMs = Math.min(retryBaseDelayMs, Math.max(0, remainingMs() - 50))
        ctx?.logger?.warn?.(
          `Mission: Plan Critic gặp lỗi upstream tạm thời (${retryLogMsg}); thử lại (${transientRetriesUsed}/${maxTransientRetries}) sau ${delayMs}ms.`,
        )
        const slept = await cancellableCriticSleep(delayMs, signal)
        if (!slept || signal?.aborted) {
          return makeResult({ ok: false, verdict: 'ERROR', error: 'Plan critic bị hủy trong lúc chờ thử lại (aborted).' })
        }
        continue
      }
      break
    }

    return makeResult({ ok: false, verdict: 'ERROR', error: 'Plan critic kết thúc không có kết quả.' })
  } catch (error) {
    return makeResult({
      ok: false,
      verdict: 'ERROR',
      error: clipText(error?.message || String(error), 400),
    })
  }
}
