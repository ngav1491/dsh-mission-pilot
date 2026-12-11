// Capability Curator & Parallel Planning Research (0.4.2).
//
// Self-contained module designed for clean future extraction into an
// independent `dsh-capability-curator` package (Option B). Owns:
//   - `mission_catalog_search`: compact search across 332 Agency personas,
//     installed Skills, and live Tool Groups (~400 tokens).
//   - `mission_planning_research`: 1..3 parallel, strictly read-only planning
//     subagents (`capability_curator`, `codebase_scout`, `web_researcher`)
//     with Worker Pool failover, Lead route fallback, and 180s timeout.
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import {
  buildRepoFingerprint,
  buildRoleAllowlist,
  discoverCapabilitiesCatalog,
} from './capabilities.js'
import { MAX_DISPATCH_PROMPT_CHARS, makeSubagentName } from './dispatch.js'
import { validateLiveConfig } from './models.js'
import { probeWorkspaceGitState } from './platform.js'
import { routeKey } from './pool.js'
import {
  clipText,
  ignore,
  isRouteSelectionFailure,
  summarize,
  tierRoute,
  token,
  withTimeout,
} from './util.js'

export const CATALOG_SEARCH_TYPES = Object.freeze(['all', 'agency', 'skill', 'tool_group'])
export const RESEARCH_ROLES = Object.freeze(['capability_curator', 'codebase_scout', 'web_researcher'])
export const MAX_RESEARCH_AGENTS = 3
export const PLANNING_RESEARCH_TIMEOUT_MS = 180_000
export const MAX_RESEARCH_SUMMARY_CHARS = 6_000
export const DEFAULT_CATALOG_LIMIT = 12
export const MAX_CATALOG_LIMIT = 20

const RESEARCH_ROLE_SET = new Set(RESEARCH_ROLES)

export const RESEARCH_ROLE_ALLOWLISTS = Object.freeze({
  capability_curator: Object.freeze(['mission_catalog_search', 'read', 'glob', 'working_directory', 'structured_output']),
  codebase_scout: Object.freeze(['read', 'glob', 'grep', 'mission_git_inspect', 'mnemon_recall', 'mnemon_document_search', 'working_directory']),
  web_researcher: Object.freeze(['web_search', 'web_fetch', 'read', 'working_directory']),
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
      `Your job: inspect the live capability catalog via \`mission_catalog_search\` (and optionally \`glob\`/\`read\`${fsInspectActive ? ' or `mission_fs_inspect`' : ''} at repo root) and recommend the MINIMAL, HIGH-PRECISION set of:`,
      '1. Mission `tool_groups` (avoid heavy unrequested MCP/Android/Frida groups unless the objective genuinely requires them; NEVER recommend hard-denied groups `agency` or `undo`).',
      '2. Approved `skills` (exact names returned by `mission_catalog_search`).',
      '3. Specialist Agency `persona_slug` per task archetype (ONLY exact slugs returned by `mission_catalog_search` — NEVER fabricate a slug!).',
      '4. Heavy/irrelevant groups to keep hidden for token savings.',
      `NEVER attempt file writes or shell commands. Return a concise structured recommendation (${curatorBudget}) listing exact tool_groups, skills, candidate persona_slugs (with 1-line rationale), and heavy groups to keep hidden.`,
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
    roleInstructions = [
      'You are a READ-ONLY Web Researcher for DSH Mission planning.',
      `Use \`web_search\`, \`web_fetch\`, and \`read\`${fsInspectActive ? ' (or `mission_fs_inspect`)' : ''} to verify external APIs, documentation, version compatibility, and security/architecture best practices relevant to the focus area.`,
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

  return prompt.length <= MAX_DISPATCH_PROMPT_CHARS ? prompt : clipText(prompt, MAX_DISPATCH_PROMPT_CHARS)
}

function normalizeResearchAgents(rawAgents) {
  if (!Array.isArray(rawAgents) || rawAgents.length < 1 || rawAgents.length > MAX_RESEARCH_AGENTS) {
    throw new Error(`mission_planning_research yêu cầu từ 1 đến ${MAX_RESEARCH_AGENTS} agent trong mảng agents.`)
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

  const specs = normalizeResearchAgents(args?.agents)
  requireGuardForReadonly('Planning research subagent')

  const cfg = safeConfigSnapshot(agent)
  await ensureTeamsEnabled(agent, signal, { autoEnableTeams: cfg.autoEnableTeams })
  const effectiveCfg = typeof svc.effectiveConfigFor === 'function' ? svc.effectiveConfigFor(agent) : config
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

  const timeoutMs = Number.isSafeInteger(planningResearchTimeoutMs) && planningResearchTimeoutMs > 0
    ? planningResearchTimeoutMs
    : PLANNING_RESEARCH_TIMEOUT_MS
  const deepMode = Boolean(plan.deepPlanning || cfg.planningDepth === 'deep')
  const fullEntries = new Array(specs.length)

  const runOne = async (spec, idx) => {
    const runId = `pr-${token()}`
    const reservedChildId = randomUUID()
    const allowTools = buildRoleAllowlist(`research_${spec.role}`, {
      plan,
      catalog,
      isGitReady,
      fsInspectActive,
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
    })

    // Rotate starting route across parallel agents, with full failover to remaining routes + Lead.
    const orderedRoutes = [
      ...baseRoutes.slice(idx % baseRoutes.length),
      ...baseRoutes.slice(0, idx % baseRoutes.length),
    ]

    const ctrl = new AbortController()
    const childSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
    const baseRoleTools = (RESEARCH_ROLE_ALLOWLISTS[spec.role] ?? [])
      .filter(name => (isGitReady || name !== 'mission_git_inspect'))
    const extraAllowedTools = fsInspectActive
      ? [...new Set([...baseRoleTools, 'mission_fs_inspect'])]
      : [...baseRoleTools]
    const job = {
      runId,
      childId: reservedChildId,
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

    registerPendingChildIsolation?.(reservedChildId, {
      toolIsolation: cfg.toolIsolation,
      allowTools,
      allowMnemon: spec.role === 'codebase_scout',
      allowMcp: false,
      filterPromptSections: true,
      suppressRuntimeContext: true,
      skills: [],
      personaSlug: null,
      cwd: rootCwd,
    })
    trackMissionChild?.(job, plan)

    let activation = null
    let usedRoute = orderedRoutes[0]
    try {
      let lastErr = null
      for (const route of orderedRoutes) {
        childSignal.throwIfAborted()
        if (!usable(agent, plan, childSignal) || plan.generation !== startGen) {
          throw new Error('Phiên Mission đã đóng hoặc thay đổi trong lúc chạy planning research.')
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
            childId: reservedChildId,
            autoEnableTeams: live.autoEnableTeams,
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

      if (activation.childId && activation.childId !== reservedChildId) {
        job.childId = activation.childId
        trackMissionChild?.(job, plan)
      }

      const awaited = await withTimeout(activation.result, timeoutMs)
      if (awaited.timedOut) {
        ctrl.abort()
        const subagents = ctx.get('subagents')
        if (job.childId && typeof subagents?.interrupt === 'function') {
          try { subagents.interrupt(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
        }
        await Promise.resolve(activation.dispose?.()).catch(ignore)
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
      await Promise.resolve(activation.dispose?.()).catch(ignore)
      const rawText = sum.fullText || sum.text || '(không có phản hồi)'
      const doneEntry = {
        role: spec.role,
        focus: spec.focus,
        status: sum.reason === 'completed' ? 'completed' : sum.reason,
        model: `${usedRoute.provider}/${usedRoute.model}`,
        summary: clipText(rawText, MAX_RESEARCH_SUMMARY_CHARS),
        ...(sum.reason !== 'completed' ? { error: `stopReason=${sum.reason}` } : {}),
      }
      fullEntries[idx] = { ...doneEntry, fullText: rawText }
      return doneEntry
    } catch (error) {
      ctrl.abort()
      if (activation) await Promise.resolve(activation.dispose?.()).catch(ignore)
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
    } finally {
      clearPendingChildIsolation?.(reservedChildId)
      disposeChildIsolation?.(job.childId ?? reservedChildId)
      untrackMissionChild?.(runId)
    }
  }

  const settled = await Promise.all(specs.map((spec, idx) => runOne(spec, idx)))
  const okCount = settled.filter(r => r.status === 'completed').length
  const persistedArtifact = await Promise.resolve(
    svc.recordPlanningResearch?.(agent, plan, {
      results: settled,
      fullEntries: fullEntries.filter(Boolean),
      okCount,
      at: now(),
    }),
  ).catch(() => null)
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
