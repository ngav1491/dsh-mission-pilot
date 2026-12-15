// Adversarial Plan Critic (0.5.0 · ADR-0005/0008, extracted v0.6.0 Phase 2 · ADR-0010).
//
// Mission-side planning module (OUTSIDE the Option-B seam): owns the
// strictly read-only `planning_critic` child, its structured verdict
// schema/prompt/parser, route failover, and ONE unified total budget
// (timeout + transient retries + route failover share a single deadline).
// Zero `steer()` ever reaches the critic (ADR-0009 `host-adapter.js`
// invariant); wrap-up guidance is the passive, step-boundary
// `mission:wrapup-notice` hint, with real enforcement in the
// pre-execution read-budget guard (`guard.js`) + the unified deadline.
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import {
  PLANNING_CRITIC_BASE_TOOLS,
  buildRepoFingerprint,
  buildRoleAllowlist,
  discoverCapabilitiesCatalog,
} from './capabilities.js'
import { MAX_DISPATCH_PROMPT_CHARS, makeSubagentName } from './dispatch.js'
import { disposeChildBounded } from './host-adapter.js'
import {
  DEFAULT_DISPOSE_GRACE_MS,
  DEFAULT_PLAN_CRITIC_TIMEOUT_MS,
  validateLiveConfig,
} from './models.js'
import { probeWorkspaceGitState } from './platform.js'
import { routeKey } from './pool.js'
import {
  clipText,
  ignore,
  isPlainObject,
  isRouteSelectionFailure,
  poolTierModel,
  summarize,
  tierRoute,
  token,
} from './util.js'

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
      'Inspection Budget (CRITICAL — runtime enforced):',
      '- Batch parallel read-only calls into **2–3 focused waves (soft nudge at 12 calls, hard guard stop at 18 read calls)** rather than reading the entire repo sequentially.',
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
 *
 * ONE unified total budget: `deadlineAt` is computed once from
 * `planCriticTimeoutMs` and shared across route failover AND transient
 * retries — a retry never receives a fresh full timeout (ADR-0010).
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

    const sharedJob = opts?.sharedJob && typeof opts.sharedJob === 'object' ? opts.sharedJob : null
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

      const runId = (typeof sharedJob?.runId === 'string' && sharedJob.runId) ? sharedJob.runId : `pc-${token()}`
      let activeChildId = (transientRetriesUsed === 0 && typeof sharedJob?.childId === 'string' && sharedJob.childId)
        ? sharedJob.childId
        : randomUUID()
      const allocatedChildIds = new Set([activeChildId])
      const subagentName = (typeof sharedJob?.name === 'string' && sharedJob.name)
        ? sharedJob.name
        : makeSubagentName('validator', 'plan-critic')
      const ctrl = new AbortController()
      const childSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
      const attemptTimer = setTimeout(() => ctrl.abort(new Error('Plan critic timed out')), Math.max(1, budgetLeft))
      attemptTimer.unref?.()

      let usedRoute = candidateRoutes[0]
      let activation = null
      let softTimer = null
      const jobFields = {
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
        startedAt: sharedJob?.startedAt ?? nowFn(),
        deadlineMs: Math.max(1, budgetLeft),
        state: transientRetriesUsed > 0 ? 'retrying' : 'running',
        extraAllowedTools: [],
      }
      const job = sharedJob ? Object.assign(sharedJob, jobFields) : jobFields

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
            onAttemptChildId: newId => {
              if (newId) {
                activeChildId = newId
                allocatedChildIds.add(newId)
                job.childId = newId
              }
            },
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
            // Keep the failed attempt's id in the cleanup set (Phase 0):
            // deleting it here leaked its tracking/isolation entry when the
            // `finally` block swept only the surviving id.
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
        job.state = 'running'

        const modelLabel = usedRoute?.provider && usedRoute?.model ? poolTierModel(usedRoute) : null
        const budgetBeforeAwait = Math.max(1, remainingMs())
        // Passive, step-boundary wrap-up hint only (never a steer/inbox push):
        // `mission:wrapup-notice` is refreshed via systemPrompt context, not an
        // active soft-budget interrupt. Real enforcement is the pre-execution
        // read-budget guard (guard.js, 12 soft / 18 hard) + this unified deadline.
        if (budgetBeforeAwait >= 45_000) {
          const softAtMs = Math.max(Math.floor(budgetBeforeAwait * 0.72), budgetBeforeAwait - 45_000)
          if (softAtMs > 0 && softAtMs < budgetBeforeAwait) {
            softTimer = setTimeout(() => {
              softTimer = null
              if (childSignal?.aborted || (job?.state !== 'running' && job?.state !== 'retrying') || !job?.childId) return
              const remSec = Math.max(1, Math.round((budgetBeforeAwait - softAtMs) / 1000))
              svc.setChildWrapUpNotice?.(
                job.childId,
                `[DSH Mission] Còn khoảng ${remSec}s trước timeout Plan Critic. `
                + 'Hãy DỪNG gọi thêm tool đọc file ngay và xuất kết quả `structured_output` dựa trên các phát hiện đã kiểm chứng.',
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
          await disposeChildBounded(activation, { graceMs: live.disposeGraceMs, subagents: ctx?.get?.('subagents'), childId: job.childId, logger: ctx?.logger })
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
          await disposeChildBounded(activation, { graceMs: live.disposeGraceMs, subagents: ctx?.get?.('subagents'), childId: job.childId, logger: ctx?.logger })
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
        await disposeChildBounded(activation, { graceMs: live.disposeGraceMs, subagents: ctx?.get?.('subagents'), childId: job.childId, logger: ctx?.logger })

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
        job.state = 'error'
        const abortedByTimeout = ctrl.signal.aborted && !signal?.aborted
        ctrl.abort()
        if (activation) await disposeChildBounded(activation, { graceMs: live.disposeGraceMs, subagents: ctx?.get?.('subagents'), childId: job.childId, logger: ctx?.logger })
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
        if (!sharedJob || !shouldRetryTransient) untrackMissionChild?.(runId)
      }

      if (shouldRetryTransient) {
        transientRetriesUsed++
        const delayMs = Math.min(retryBaseDelayMs, Math.max(0, remainingMs() - 50))
        ctx?.logger?.warn?.(
          `Mission: Plan Critic gặp lỗi upstream tạm thời (${retryLogMsg}); thử lại (${transientRetriesUsed}/${maxTransientRetries}) sau ${delayMs}ms.`,
        )
        const slept = await cancellableCriticSleep(delayMs, signal)
        if (!slept || signal?.aborted) {
          untrackMissionChild?.(runId)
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
