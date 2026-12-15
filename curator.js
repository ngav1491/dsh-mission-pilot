// Capability Curator and Parallel Planning Research (0.4.2).
//
// Self-contained module designed for clean future extraction into an
// independent `dsh-capability-curator` package (Option B). Owns:
//   - `mission_catalog_search`: compact search across 332 Agency personas,
//     installed Skills, and live Tool Groups (~400 tokens).
//   - `mission_planning_research`: 1..3 parallel, strictly read-only planning
//     subagents (`capability_curator`, `codebase_scout`, `web_researcher`)
//     with Worker Pool failover, Lead route fallback, and 180s timeout.
//
// The Adversarial Plan Critic lives in `./plan-critic.js` (v0.6.0 Phase 2,
// ADR-0010) — Mission-side, outside this Option-B seam. This module stays a
// lean catalog + research orchestrator with zero orchestration imports.
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import {
  buildRepoFingerprint,
  buildRoleAllowlist,
  discoverCapabilitiesCatalog,
  resolvePlanningResearchMcpTools,
} from './capabilities.js'
import { MAX_DISPATCH_PROMPT_CHARS, makeSubagentName } from './dispatch.js'
import {
  DEFAULT_DISPOSE_GRACE_MS,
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

// Self-contained research transient classification (ADR-0010 deliberate
// duplication: curator.js may not import plan-critic.js — Option-B seam).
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


/**
 * Dispose a subagent activation with a bounded grace timeout so a wedged
 * `activation.dispose()` can never hang planning research or plan critic indefinitely.
 */
// Bounded child disposal (F-06): intentionally self-contained here —
// this module sits inside the Option-B seam and must NOT import the
// host-adapter module (ADR-0009). The mission controller owns the
// canonical bounded-dispose helper and exposes it via svc for
// Mission-side callers; this local copy preserves the identical grace +
// interrupt-on-timeout semantics for the research/critic cleanup paths.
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
export async function runPlanningResearch(svc, agent, args = {}, signal = undefined, opts = {}) {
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
  const runAsync = opts?.sync !== true && plan.jobs instanceof Set && typeof svc?.enqueueLeadWake === 'function'
  if (runAsync && [...plan.jobs].some(j => j?.role === 'research')) {
    throw new Error('Đang có đợt Planning Research chạy nền; hãy kết thúc lượt để chờ các subagent khảo sát hoàn tất.')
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
  const startEpoch = plan.epoch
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
  // ONE unified total deadline across timeout + transient retries + route
  // failover (ADR-0010): every attempt draws from this single clock.
  const deadlineAt = now() + timeoutMs
  const remainingMs = () => deadlineAt - now()
  const waitSignal = runAsync ? null : signal
  const nextRunNumber = (Number.isInteger(plan?.planningStats?.researchRuns) ? plan.planningStats.researchRuns : 0) + 1
  const fullEntries = new Array(specs.length)
  const reportNames = new Array(specs.length).fill(null)

  const preppedJobs = specs.map((spec, idx) => {
    const runId = `pr-${token()}`
    const roleLabel = spec.role.replaceAll('_', '-')
    const subagentName = makeSubagentName('worker', `pr-${roleLabel}`)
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
    const job = {
      runId,
      childId: randomUUID(),
      sessionId,
      name: subagentName,
      role: 'research',
      researchRole: spec.role,
      focus: spec.focus,
      mode: 'readonly',
      isGitReady,
      taskId: null,
      milestoneId: null,
      route: orderedRoutes[0],
      cwd: rootCwd,
      startedAt: now(),
      deadlineMs: Math.max(1, timeoutMs),
      state: 'running',
      stopping: null,
      isCapabilityCurator: spec.role === 'capability_curator',
      ctrl: new AbortController(),
      extraAllowedTools,
      activation: null,
    }
    return { spec, idx, job, orderedRoutes }
  })

  if (runAsync) {
    plan.planningState = 'researching'
    for (const { job } of preppedJobs) {
      plan.jobs.add(job)
      trackMissionChild?.(job, plan)
    }
    try { svc.syncGoalDisarm?.(agent, plan) } catch { /* best-effort */ }
    try { await Promise.resolve(svc.persist?.(agent, plan)) } catch { /* best-effort */ }
  }

  const runOne = async ({ spec, idx, job, orderedRoutes }) => {
    const runId = job.runId
    const subagentName = job.name
    const jobCtrl = job.ctrl
    const allowTools = buildRoleAllowlist(`research_${spec.role}`, {
      plan,
      catalog,
      isGitReady,
      fsInspectActive,
      planningMcpGroups,
    })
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

    const settleJob = (entry, finishedAt) => {
      const fullText = fullEntries[idx]?.fullText ?? entry.summary ?? ''
      let reportName = null
      try {
        const artifacts = svc.artifactsFor?.(sessionId)
        if (artifacts && typeof artifacts.writeResearchReport === 'function') {
          reportName = artifacts.writeResearchReport({
            runNumber: nextRunNumber,
            runId,
            role: spec.role,
            focus: spec.focus,
            status: entry.status,
            model: entry.model,
            fullText,
            error: entry.error ?? null,
            at: finishedAt,
          })
        }
      } catch { /* best-effort */ }
      reportNames[idx] = reportName
      job.state = entry.status === 'completed'
        ? 'completed'
        : (entry.status === 'timed_out' ? 'timeout' : (entry.status === 'aborted' ? 'aborted' : 'error'))
      job.finishedAt = finishedAt
      if (runAsync) {
        plan.jobs.delete(job)
        untrackMissionChild?.(runId)
        try {
          svc.recordRecentJob?.(plan, job, {
            state: job.state,
            finishedAt,
            reportName,
            error: entry.error ?? null,
          })
        } catch { /* best-effort */ }
      }
      return entry
    }

    let transientRetriesUsed = 0
    try {
      while (true) {
        if (waitSignal?.aborted || jobCtrl.signal.aborted) {
          const abortedEntry = {
            role: spec.role,
            focus: spec.focus,
            status: 'aborted',
            model: `${orderedRoutes[0].provider}/${orderedRoutes[0].model}`,
            summary: '',
            error: 'Planning research bị hủy bởi người dùng (aborted).',
          }
          fullEntries[idx] = { ...abortedEntry, fullText: '' }
          return settleJob(abortedEntry, now())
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
          return settleJob(timedEntry, now())
        }

        let activeChildId = transientRetriesUsed === 0 ? job.childId : randomUUID()
        job.childId = activeChildId
        const allocatedChildIds = new Set([activeChildId])
        const ctrl = new AbortController()
        const childSignal = waitSignal
          ? AbortSignal.any([waitSignal, jobCtrl.signal, ctrl.signal])
          : AbortSignal.any([jobCtrl.signal, ctrl.signal])
        job.route = orderedRoutes[0]
        job.deadlineMs = Math.max(1, budgetLeft)
        job.state = transientRetriesUsed > 0 ? 'retrying' : 'running'
        job.activation = null

        registerPendingChildIsolation?.(activeChildId, researchIsolationProfile)
        trackMissionChild?.(job, plan)

        let activation = null
        let usedRoute = orderedRoutes[0]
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
              // Keep the failed attempt's id in the cleanup set (Phase 0):
              // deleting it here leaked its tracking/isolation entry when the
              // `finally` block swept only the surviving id.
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
                onAttemptChildId: newId => {
                  if (newId) {
                    activeChildId = newId
                    allocatedChildIds.add(newId)
                    job.childId = newId
                  }
                },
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

          job.activation = activation
          if (activation.childId && activation.childId !== activeChildId) {
            allocatedChildIds.add(activation.childId)
            job.childId = activation.childId
            trackMissionChild?.(job, plan)
          }

          const budgetBeforeAwait = Math.max(1, remainingMs())
          const combinedAbortSignal = waitSignal
            ? AbortSignal.any([waitSignal, jobCtrl.signal])
            : jobCtrl.signal
          const awaited = await awaitCriticWithBudget(activation.result, budgetBeforeAwait, childSignal, combinedAbortSignal)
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
            return settleJob(abortedEntry, now())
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
            return settleJob(timedEntry, now())
          }

          const sum = summarize(awaited.value)
          await disposeActivationBounded(activation, live.disposeGraceMs, ctx, job.childId)
          if (sum.reason !== 'completed') {
            const capturedChildError = getTrackedChildError?.(runId, job.childId) ?? null
            if (!waitSignal?.aborted
              && !jobCtrl.signal.aborted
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
              return settleJob(incompleteEntry, now())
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
            return settleJob(doneEntry, now())
          }
        } catch (error) {
          job.state = 'error'
          ctrl.abort()
          if (activation) await disposeActivationBounded(activation, live.disposeGraceMs, ctx, job.childId)
          if (!waitSignal?.aborted
            && !jobCtrl.signal.aborted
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
            return settleJob(errEntry, now())
          }
        } finally {
          if (job.childId) allocatedChildIds.add(job.childId)
          for (const cid of allocatedChildIds) {
            clearPendingChildIsolation?.(cid)
            disposeChildIsolation?.(cid)
          }
          if (!runAsync) untrackMissionChild?.(runId)
        }

        if (shouldRetryTransient) {
          transientRetriesUsed++
          const delayMs = Math.min(retryBaseDelayMs, Math.max(0, remainingMs() - 50))
          ctx?.logger?.warn?.(
            `Mission: research "${spec.role}" gặp lỗi upstream tạm thời (${retryLogMsg}); thử lại (${transientRetriesUsed}/${maxTransientRetries}) sau ${delayMs}ms.`,
          )
          const sleepSignal = waitSignal ? AbortSignal.any([waitSignal, jobCtrl.signal]) : jobCtrl.signal
          const slept = await cancellableCriticSleep(delayMs, sleepSignal)
          if (!slept || waitSignal?.aborted || jobCtrl.signal.aborted) {
            const abortedEntry = {
              role: spec.role,
              focus: spec.focus,
              status: 'aborted',
              model: `${usedRoute.provider}/${usedRoute.model}`,
              summary: '',
              error: 'Planning research bị hủy trong lúc chờ thử lại (aborted).',
            }
            fullEntries[idx] = { ...abortedEntry, fullText: '' }
            return settleJob(abortedEntry, now())
          }
          continue
        }
        break
      }
    } finally {
      if (runAsync && plan.jobs.has(job)) {
        plan.jobs.delete(job)
        untrackMissionChild?.(runId)
      }
    }
  }

  if (runAsync) {
    const wavePromise = Promise.all(preppedJobs.map(item => runOne(item))).then(async settled => {
      const okCount = settled.filter(r => r.status === 'completed').length
      const allAborted = preppedJobs.every(({ job }) => job.ctrl?.signal?.aborted)
        || (settled.length > 0 && settled.every(r => r.status === 'aborted'))
      const alive = (typeof svc.isCurrentPlan === 'function' ? svc.isCurrentPlan(agent, plan) : true)
        && plan.generation === startGen
        && plan.epoch === startEpoch
        && !plan.approved
        && !plan.paused
        && plan.phase === 'planning'
        && rootIsLive(agent)
      if (!alive || allAborted) {
        if (plan.phase === 'planning' && plan.planningState === 'researching' && plan.jobs.size === 0) {
          plan.planningState = 'drafting'
          try { await Promise.resolve(svc.persist?.(agent, plan)) } catch { /* best-effort */ }
        }
        return settled
      }
      const persistedArtifact = await Promise.resolve(
        svc.recordPlanningResearch?.(agent, plan, {
          results: settled,
          fullEntries: fullEntries.filter(Boolean),
          okCount,
          at: now(),
        }),
      ).catch(() => null)
      if (plan.phase === 'planning' && plan.planningState === 'researching') {
        plan.planningState = 'drafting'
      }
      try { await Promise.resolve(svc.persist?.(agent, plan)) } catch { /* best-effort */ }
      svc.enqueueLeadWake(agent, plan, {
        role: 'research',
        okCount,
        total: settled.length,
        researchArtifact: typeof persistedArtifact === 'string' ? persistedArtifact : null,
        entries: settled.map((entry, idx) => ({
          role: entry.role,
          name: preppedJobs[idx]?.job?.name ?? null,
          status: entry.status,
          model: entry.model,
          summary: entry.summary,
          error: entry.error,
          reportName: reportNames[idx] ?? null,
        })),
      }, { immediate: true })
      return settled
    }).catch(error => {
      ctx?.logger?.warn?.(`Mission: background planning research wave failed: ${error?.message || String(error)}`)
      for (const { job } of preppedJobs) {
        if (plan.jobs.has(job)) plan.jobs.delete(job)
        untrackMissionChild?.(job.runId)
      }
      if (plan.phase === 'planning' && plan.planningState === 'researching') {
        plan.planningState = 'drafting'
        try { svc.persist?.(agent, plan) } catch { /* best-effort */ }
      }
    })
    void wavePromise
    const startedList = preppedJobs.map(({ job }) => ({
      role: job.researchRole,
      name: job.name,
      child_id: job.childId,
      run_id: job.runId,
      focus: job.focus,
      model: `${job.route.provider}/${job.route.model}`,
    }))
    return {
      ok: true,
      status: 'started',
      started: startedList,
      results: [],
      message: `Đã khởi chạy nền ${startedList.length} subagent Planning Research (${startedList.map(s => `@${s.name} [${s.role}]`).join(', ')}). Hãy kết thúc lượt ngay để hệ thống đánh thức kèm đầy đủ kết quả khảo sát.`,
    }
  }

  const settled = await Promise.all(preppedJobs.map(item => runOne(item)))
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
    status: 'completed',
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

