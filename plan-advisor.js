// Unified Pre-Approve Plan Advisory Stage 1 (v0.6.1 · ADR-0014).
//
// Mission-side planning module (OUTSIDE the Option-B seam): replaces the narrow
// `Plan Critic` role with a unified `Advisory` engine combining all 7
// codebase-grounded audit checks (including Check #7: Milestone & Task Sizing +
// Verifier Alignment) and 5 strategic advisory dimensions across 4 adaptive
// lenses (`technical`, `security`, `domain`, `delivery`).
//
// Host Invariants (ADR-0008 / ADR-0009 / ADR-0014):
// - Zero `steer()` / `followup()` ever reaches an `outputSchema` child.
// - Wrap-up guidance uses ONLY the passive `mission:wrapup-notice`
//   (`systemPrompt.context({ name: 'mission:wrapup-notice', order: 660, required: true })`)
//   channel, backed by the pre-execution read-budget guard and one unified
//   deadline across route failover + transient retries.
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

export const ADVISOR_TIMEOUT_MS = DEFAULT_PLAN_CRITIC_TIMEOUT_MS
export const PLAN_ADVISOR_TIMEOUT_MS = ADVISOR_TIMEOUT_MS
export const ADVISORY_VERDICTS = Object.freeze(['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE'])
export const ADVISORY_STANCES = Object.freeze(['ENDORSE', 'SUGGEST_IMPROVEMENTS', 'CAUTION'])
export const ADVISORY_CONFIDENCES = Object.freeze(['high', 'medium', 'low'])
export const ADVISORY_RISK_CATEGORIES = Object.freeze(['tech', 'ops', 'security', 'compliance', 'delivery'])
export const ADVISORY_RISK_SEVERITIES = Object.freeze(['high', 'medium', 'low'])
export const ADVISORY_RECOMMENDATION_CATEGORIES = Object.freeze(['revision', 'addition', 'sizing', 'verifier', 'resource'])
export const ADVISORY_RECOMMENDATION_PRIORITIES = Object.freeze(['must', 'should', 'could'])
export const ADVISORY_RESOURCE_KINDS = Object.freeze(['standard', 'tool', 'skill', 'persona', 'pattern'])

export const ADVISORY_ALLOWLIST = Object.freeze([
  ...PLANNING_CRITIC_BASE_TOOLS,
  'mission_git_inspect',
])
export const ADVISOR_ALLOWLIST = ADVISORY_ALLOWLIST

export const ADVISORY_LENS_IDS = Object.freeze(['technical', 'security', 'domain', 'delivery'])

export const ADVISORY_LENSES = Object.freeze({
  technical: Object.freeze({
    id: 'technical',
    title: 'Architecture & Trade-offs',
    label: 'Architecture & Trade-offs',
    focus: 'Architecture, scalability, technical debt, refactor-vs-patch trade-offs, cross-task interface contracts, and host/core compatibility.',
    aliases: Object.freeze(['technical', 'architecture', 'architecture & trade-offs', 'architecture and trade-offs', 'arch', 'tradeoffs', 'tech', 'feasibility', 'performance']),
  }),
  security: Object.freeze({
    id: 'security',
    title: 'Risk & Edge-cases',
    label: 'Risk & Edge-cases',
    focus: 'Threat boundaries, authentication/authorization, secrets/credentials handling, containment/guards, supply-chain safety, failure/edge cases, and compliance.',
    aliases: Object.freeze(['security', 'risk', 'risk & edge-cases', 'risk and edge-cases', 'edge-cases', 'risks', 'safety', 'compliance']),
  }),
  domain: Object.freeze({
    id: 'domain',
    title: 'Domain & UX',
    label: 'Domain & UX',
    focus: 'End-user workflow, UI/UX ergonomics, i18n/EN-VI consistency, business edge cases, and acceptance-criteria value alignment.',
    aliases: Object.freeze(['domain', 'ux', 'domain & ux', 'domain and ux', 'ui', 'i18n', 'product']),
  }),
  delivery: Object.freeze({
    id: 'delivery',
    title: 'Execution & Process',
    label: 'Execution & Process',
    focus: 'Scope control, Check #7 milestone/task sizing & blast radius, cross-task dependency bottlenecks, rollout/rollback, and validation convergence.',
    aliases: Object.freeze(['delivery', 'execution', 'execution & process', 'execution and process', 'process', 'sizing', 'ops', 'scope', 'testability']),
  }),
})

export const ADVISORY_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    // 1) Executive Assessment
    verdict: { type: 'string', enum: ['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE'] },
    summary: { type: 'string' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    stance: { type: 'string', enum: ['ENDORSE', 'SUGGEST_IMPROVEMENTS', 'CAUTION'] },
    lenses_applied: {
      type: 'array',
      items: { type: 'string', enum: ['technical', 'delivery', 'security', 'domain'] },
    },
    // 2) Strengths & Sound Choices
    strengths: { type: 'array', items: { type: 'string' } },
    // Factual audit evidence (Checks #1-#7)
    verified_paths: { type: 'array', items: { type: 'string' } },
    critical_findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          area: { type: 'string' },
          lens: { type: 'string', enum: ['technical', 'delivery', 'security', 'domain'] },
          message: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['area', 'lens', 'message', 'evidence'],
        additionalProperties: false,
      },
    },
    warnings: { type: 'array', items: { type: 'string' } },
    open_questions: { type: 'array', items: { type: 'string' } },
    // 3) Gaps, Risks & Blind Spots
    gaps_to_add: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          area: { type: 'string' },
          missing_item: { type: 'string' },
          impact: { type: 'string' },
          suggested_addition: { type: 'string' },
        },
        required: ['area', 'missing_item', 'impact', 'suggested_addition'],
        additionalProperties: false,
      },
    },
    risks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: ['tech', 'ops', 'security', 'compliance', 'delivery'] },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          risk: { type: 'string' },
          mitigation: { type: 'string' },
        },
        required: ['category', 'severity', 'risk', 'mitigation'],
        additionalProperties: false,
      },
    },
    challenge_questions: { type: 'array', items: { type: 'string' } },
    // 4) Trade-offs & Alternatives
    adjustments_and_tradeoffs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          target: { type: 'string' },
          current_plan: { type: 'string' },
          proposed_alternative: { type: 'string' },
          pros: { type: 'array', items: { type: 'string' } },
          cons: { type: 'array', items: { type: 'string' } },
          recommendation: { type: 'string' },
        },
        required: ['target', 'current_plan', 'proposed_alternative', 'pros', 'cons', 'recommendation'],
        additionalProperties: false,
      },
    },
    // 5) Concrete Revisions & Additions (recommendations, Check #7 sizing/split, resources)
    recommendations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: ['revision', 'addition', 'sizing', 'verifier', 'resource'] },
          target: { type: 'string' },
          action: { type: 'string' },
          rationale: { type: 'string' },
          priority: { type: 'string', enum: ['must', 'should', 'could'] },
        },
        required: ['category', 'target', 'action', 'rationale', 'priority'],
        additionalProperties: false,
      },
    },
    recommended_resources: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['standard', 'tool', 'skill', 'persona', 'pattern'] },
          name: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['kind', 'name', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: [
    'verdict',
    'summary',
    'confidence',
    'stance',
    'lenses_applied',
    'strengths',
    'verified_paths',
    'critical_findings',
    'warnings',
    'open_questions',
    'gaps_to_add',
    'risks',
    'challenge_questions',
    'adjustments_and_tradeoffs',
    'recommendations',
    'recommended_resources',
  ],
  additionalProperties: false,
})

const ADVISORY_VERDICT_SET = new Set(ADVISORY_VERDICTS)
const ADVISORY_STANCE_SET = new Set(ADVISORY_STANCES)
const ADVISORY_CONFIDENCE_SET = new Set(ADVISORY_CONFIDENCES)
const ADVISORY_RISK_CATEGORY_SET = new Set(ADVISORY_RISK_CATEGORIES)
const ADVISORY_RISK_SEVERITY_SET = new Set(ADVISORY_RISK_SEVERITIES)
const ADVISORY_REC_CATEGORY_SET = new Set(ADVISORY_RECOMMENDATION_CATEGORIES)
const ADVISORY_REC_PRIORITY_SET = new Set(ADVISORY_RECOMMENDATION_PRIORITIES)
const ADVISORY_RESOURCE_KIND_SET = new Set(ADVISORY_RESOURCE_KINDS)

const LENS_ALIAS_LOOKUP = (() => {
  const map = new Map()
  for (const lens of Object.values(ADVISORY_LENSES)) {
    map.set(lens.id.toLowerCase(), lens.id)
    map.set(lens.title.toLowerCase(), lens.id)
    for (const alias of lens.aliases) map.set(alias.toLowerCase(), lens.id)
  }
  return map
})()

const ADVISOR_TRANSIENT_HTTP_STATUSES = new Set([
  408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 529, 530,
])
const ADVISOR_TRANSIENT_CODES = new Set([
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
const ADVISOR_NON_TRANSIENT_CODES = new Set([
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
const ADVISOR_NON_TRANSIENT_RE = /\b(?:ABORT_ERR|AbortError|MISSION_[A-Z_]+|DUPLICATE_AGENT_NAME)\b|invalid api key|unauthorized|forbidden|quota exceeded|context.?window.?exceeded|payload too large/iu
const ADVISOR_TRANSIENT_TEXT_RE = /\b(?:408|429|500|502|503|504|52[0-6]|529|530)\b|origin_response_timeout|cloudflare_error|bad gateway|gateway timeout|service unavailable|too many requests|rate.?limit|overloaded|temporarily unavailable|upstream (?:request )?timeout|\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b|socket hang up|premature close/iu

const RUNTIME_COMMAND_HINT_RE = /\b(?:node\s+--test|npm\s+(?:test|run|pack|ci|exec)|pnpm\s+(?:test|run|install|pack|exec)|yarn\s+(?:test|run|build)|bun\s+test|pytest|vitest|jest|mocha|cargo\s+(?:test|build|check)|go\s+test|mvn\s+|gradle\s+|make\b|curl\b|docker\b|playwright|cypress|python3?\s+-m\s+|sh\s+|bash\s+|pwsh\s+|powershell\s+|run\s+(?:the\s+)?(?:test|full\s+test|smoke|build|pack)\s+suite|exitcode|stdout|stderr)\b/iu
const STATIC_INSPECT_HINT_RE = /\b(?:git\s+diff|diff\b|inspect\b|read[- ]only|static|audit\b|review\s+docs|check\s+comments|verify\s+exports|grep\b|glob\b)\b/iu
const TECHNICAL_SIGNAL_RE = /\b(?:architect\w*|refactor\w*|interface|contract|schema|api|module|migration|scalab\w*|latency|cache|database|query|adapter|service|export\w*|signature|dependency|coupling)\b/iu
const DELIVERY_SIGNAL_RE = /\b(?:milestone|rollout|rollback|deploy\w*|release|migration|phase|wave|batch|ci|cd|pipeline|convergence|split|sizing|granularity|blast.?radius)\b/iu
const SECURITY_SIGNAL_RE = /\b(?:auth\w*|oauth|jwt|token|secret|password|credential\w*|permission\w*|access.?control|rbac|acl|guard|sandbox|containment|bypass|injection|xss|csrf|ssrf|traversal|compliance|privacy|pii|encrypt\w*|tls|ssl|proxy|network)\b/iu
const EDGE_SIGNAL_RE = /\b(?:race|deadlock|timeout|retry|win32|windows|cross[- ]platform|backward.?compat\w*|concurrency|idempoten\w*|fallback)\b/iu
const DOMAIN_SIGNAL_RE = /\b(?:ui|ux|webui|frontend|client-src|component|modal|panel|dialog|form|i18n|locale|translation|accessibility|a11y|workflow|user.?experience|obsidian|vault|onboarding|en\/vi|dict_en|dict_vi)\b/iu

/** Normalize any canonical lens ID or human label/alias (`Architecture & Trade-offs` -> `technical`, etc.). */
export function normalizeAdvisoryLens(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().toLowerCase()
  if (!clean) return null
  return LENS_ALIAS_LOOKUP.get(clean) ?? null
}

function isTransientAdvisorError(input) {
  if (!input) return false
  const items = Array.isArray(input) ? input : [input]
  for (const item of items) {
    if (!item) continue
    if (typeof item === 'object') {
      if (item.name === 'AbortError' || ADVISOR_NON_TRANSIENT_CODES.has(item.code)) return false
      if (ADVISOR_TRANSIENT_CODES.has(item.code)) return true
      const status = Number(item.status ?? item.statusCode ?? item.failure?.status ?? item.failure?.statusCode)
      if (Number.isInteger(status)) {
        if (ADVISOR_TRANSIENT_HTTP_STATUSES.has(status)) return true
        if (status >= 400 && status < 500) return false
      }
      if (typeof item.failure?.code === 'string') {
        if (ADVISOR_NON_TRANSIENT_CODES.has(item.failure.code)) return false
        if (ADVISOR_TRANSIENT_CODES.has(item.failure.code)) return true
      }
    }
    const msg = typeof item === 'string'
      ? item
      : (typeof item?.message === 'string'
        ? item.message
        : (typeof item?.failure?.message === 'string' ? item.failure.message : ''))
    if (!msg) continue
    if (ADVISOR_NON_TRANSIENT_RE.test(msg)) return false
    if (ADVISOR_TRANSIENT_TEXT_RE.test(msg)) return true
  }
  return false
}

function cancellableAdvisorSleep(ms, signal) {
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

export function awaitAdvisorWithBudget(promise, ms, childSignal, outerSignal) {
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

function resolveTaskMode(task) {
  if (task?.mode === 'worktree' || task?.mode === 'readonly') return task.mode
  const scopes = task?.writeScopes ?? task?.write_scopes ?? []
  return Array.isArray(scopes) && scopes.length > 0 ? 'worktree' : 'readonly'
}

/**
 * Deterministic Check #7 analyzer: inspects milestone/task sizing,
 * multi-milestone concentration, >4-file single-worker scopes, and
 * assertion verifier alignment before prompting the Advisory subagent.
 */
export function inspectPlanSizingSignals(candidatePlan = {}) {
  const plan = isPlainObject(candidatePlan) ? candidatePlan : {}
  const tasks = Array.isArray(plan.tasks) ? plan.tasks : []
  const rawMilestones = Array.isArray(plan.milestones) ? plan.milestones : []
  const assertions = Array.isArray(plan.validationContract)
    ? plan.validationContract
    : (Array.isArray(plan.assertions) ? plan.assertions : [])

  const milestones = rawMilestones.length > 0
    ? rawMilestones
    : [{ id: 'M1', title: 'Default Milestone' }]
  const milestoneOrder = new Map(milestones.map((m, i) => [String(m?.id || `M${i + 1}`), m]))
  const defaultMilestoneId = milestones[0]?.id ? String(milestones[0].id) : 'M1'

  const taskBuckets = new Map()
  const worktreeBuckets = new Map()
  const assertionBuckets = new Map()
  const requiredAssertionBuckets = new Map()
  for (const key of milestoneOrder.keys()) {
    taskBuckets.set(key, 0)
    worktreeBuckets.set(key, 0)
    assertionBuckets.set(key, 0)
    requiredAssertionBuckets.set(key, 0)
  }

  let worktreeTasksCount = 0
  const oversizedTasks = []
  for (const t of tasks) {
    if (!isPlainObject(t)) continue
    const msId = String(t.milestoneId ?? t.milestone_id ?? defaultMilestoneId)
    const mode = resolveTaskMode(t)
    const scopes = Array.isArray(t.writeScopes ?? t.write_scopes) ? (t.writeScopes ?? t.write_scopes).filter(s => typeof s === 'string' && s.trim()) : []
    taskBuckets.set(msId, (taskBuckets.get(msId) ?? 0) + 1)
    if (mode === 'worktree') {
      worktreeTasksCount++
      worktreeBuckets.set(msId, (worktreeBuckets.get(msId) ?? 0) + 1)
      if (scopes.length > 4) {
        oversizedTasks.push({
          taskId: String(t.id ?? '?'),
          subject: clipText(String(t.subject ?? ''), 120),
          fileCount: scopes.length,
          writeScopes: scopes.slice(0, 12),
        })
      }
    }
  }

  const verifierMismatches = []
  for (const a of assertions) {
    if (!isPlainObject(a)) continue
    const msId = String(a.milestoneId ?? a.milestone_id ?? defaultMilestoneId)
    assertionBuckets.set(msId, (assertionBuckets.get(msId) ?? 0) + 1)
    if (a.required !== false) {
      requiredAssertionBuckets.set(msId, (requiredAssertionBuckets.get(msId) ?? 0) + 1)
    }
    const verifier = typeof a.verifier === 'string' && a.verifier.trim() ? a.verifier.trim() : 'both'
    const hint = String(a.verifyHint ?? a.verify_hint ?? '').trim()
    const desc = String(a.description ?? '').trim()
    const combined = `${hint}\n${desc}`
    const needsShell = RUNTIME_COMMAND_HINT_RE.test(combined)
    const looksStatic = STATIC_INSPECT_HINT_RE.test(combined) && !needsShell

    if (verifier === 'scrutiny' && needsShell) {
      verifierMismatches.push({
        assertionId: String(a.id ?? '?'),
        milestoneId: msId,
        verifier,
        kind: 'scrutiny_shell_mismatch',
        message: `Assertion "${a.id || '?'}" requires executing shell/test commands ("${clipText(hint || desc, 100)}") but sets verifier="scrutiny" (allowShell=false), risking a blocked validation deadlock.`,
      })
    } else if (verifier === 'user_testing' && looksStatic) {
      verifierMismatches.push({
        assertionId: String(a.id ?? '?'),
        milestoneId: msId,
        verifier,
        kind: 'user_testing_static_mismatch',
        message: `Assertion "${a.id || '?'}" checks static/diff/doc criteria but sets verifier="user_testing" instead of "scrutiny".`,
      })
    } else if (verifier === 'both' && needsShell && !/(?:scrutiny|static|diff)[\s\S]{0,60}(?:user[_ ]testing|runtime|shell)/iu.test(hint) && assertions.length >= 3) {
      verifierMismatches.push({
        assertionId: String(a.id ?? '?'),
        milestoneId: msId,
        verifier,
        kind: 'both_missing_split_guidance',
        message: `Assertion "${a.id || '?'}" executes runtime commands with verifier="both" without splitting static vs runtime duties in verify_hint.`,
      })
    }
  }

  const totalTasks = tasks.length
  const totalAssertions = assertions.length
  const milestoneCount = taskBuckets.size
  const isMultiMilestone = milestoneCount >= 2
  const megaMilestones = []
  const milestoneBreakdown = []

  for (const msId of taskBuckets.keys()) {
    const taskCount = taskBuckets.get(msId) ?? 0
    const wtCount = worktreeBuckets.get(msId) ?? 0
    const assertionCount = assertionBuckets.get(msId) ?? 0
    const requiredAssertionCount = requiredAssertionBuckets.get(msId) ?? 0
    const taskSharePct = totalTasks > 0 ? Math.round((taskCount / totalTasks) * 100) : 0
    const worktreeSharePct = worktreeTasksCount > 0 ? Math.round((wtCount / worktreeTasksCount) * 100) : 0
    const assertionSharePct = totalAssertions > 0 ? Math.round((assertionCount / totalAssertions) * 100) : 0
    const reasons = []

    if (taskCount > 7) reasons.push(`${taskCount} tasks (>7)`)
    else if (wtCount > 6) reasons.push(`${wtCount} worktree tasks (>6)`)
    if (assertionCount > 7) reasons.push(`${assertionCount} assertions (>7)`)
    else if (requiredAssertionCount > 6) reasons.push(`${requiredAssertionCount} required assertions (>6)`)

    if (isMultiMilestone && totalTasks >= 5) {
      const shareThreshold = milestoneCount >= 3 ? 35 : 60
      if (taskSharePct > shareThreshold) {
        reasons.push(`${taskSharePct}% of total tasks (>${shareThreshold}% multi-milestone concentration)`)
      } else if (totalAssertions >= 5 && assertionSharePct > shareThreshold) {
        reasons.push(`${assertionSharePct}% of assertions (>${shareThreshold}% multi-milestone concentration)`)
      }
    }

    const entry = {
      milestoneId: msId,
      taskCount,
      worktreeTaskCount: wtCount,
      assertionCount,
      requiredAssertionCount,
      taskSharePct,
      worktreeSharePct,
      assertionSharePct,
    }
    milestoneBreakdown.push(entry)
    if (reasons.length > 0) {
      megaMilestones.push({ ...entry, reasons })
    }
  }

  const summaryLines = []
  for (const mm of megaMilestones) {
    summaryLines.push(`Mega-milestone "${mm.milestoneId}": ${mm.reasons.join('; ')}.`)
  }
  for (const ot of oversizedTasks) {
    summaryLines.push(`Oversized task "${ot.taskId}" touches ${ot.fileCount} write_scopes (>4): [${ot.writeScopes.join(', ')}].`)
  }
  for (const vm of verifierMismatches) {
    summaryLines.push(vm.message)
  }

  return {
    hasSignals: megaMilestones.length > 0 || oversizedTasks.length > 0 || verifierMismatches.length > 0,
    totalTasks,
    worktreeTasksCount,
    milestoneCount,
    assertionCount: totalAssertions,
    milestoneBreakdown,
    megaMilestones,
    oversizedTasks,
    verifierMismatches,
    summaryLines,
  }
}

function collectPlanCorpus(plan, opts = {}) {
  const parts = [
    plan.objective ?? opts.objective ?? '',
    plan.title ?? '',
    plan.summary ?? '',
  ]
  for (const t of Array.isArray(plan.tasks) ? plan.tasks : []) {
    if (!isPlainObject(t)) continue
    parts.push(t.subject ?? '', t.description ?? '')
    const scopes = t.writeScopes ?? t.write_scopes ?? []
    if (Array.isArray(scopes)) parts.push(scopes.join(' '))
  }
  const assertions = Array.isArray(plan.validationContract)
    ? plan.validationContract
    : (Array.isArray(plan.assertions) ? plan.assertions : [])
  for (const a of assertions) {
    if (!isPlainObject(a)) continue
    parts.push(a.description ?? '', a.verifyHint ?? a.verify_hint ?? '')
  }
  for (const r of Array.isArray(plan.risks) ? plan.risks : []) {
    if (!isPlainObject(r)) continue
    parts.push(r.risk ?? '', r.mitigation ?? '')
  }
  const designOpts = Array.isArray(plan.designOptions) ? plan.designOptions : (Array.isArray(plan.design_options) ? plan.design_options : [])
  for (const d of designOpts) {
    if (!isPlainObject(d)) continue
    parts.push(d.title ?? '', d.summary ?? '')
  }
  if (isPlainObject(plan.capabilities)) {
    const groups = plan.capabilities.toolGroups ?? plan.capabilities.tool_groups ?? []
    const extra = plan.capabilities.extraTools ?? plan.capabilities.extra_tools ?? []
    const skills = plan.capabilities.skills ?? []
    parts.push([...groups, ...extra, ...skills].join(' '), plan.capabilities.reason ?? '')
  }
  if (isPlainObject(plan.clarifications)) {
    for (const d of Array.isArray(plan.clarifications.decisions) ? plan.clarifications.decisions : []) parts.push(String(d))
    for (const a of Array.isArray(plan.clarifications.assumptions) ? plan.clarifications.assumptions : []) parts.push(String(a))
  }
  return parts.filter(Boolean).join('\n')
}

/**
 * Select and weight 1–4 adaptive Advisory lenses from repository fingerprint,
 * candidate plan signals, and optional explicit user/Lead focus.
 *
 * Default `advisorLenses: "auto"` selects 1–2 highest-weighted lenses (never
 * spawning 4 parallel subagents for small plans).
 */
export function selectAdvisorLenses(candidatePlan = {}, opts = {}) {
  const plan = isPlainObject(candidatePlan) ? candidatePlan : {}
  const tasks = Array.isArray(plan.tasks) ? plan.tasks : []
  const worktreeTasks = tasks.filter(t => resolveTaskMode(t) === 'worktree')
  const milestones = Array.isArray(plan.milestones) ? plan.milestones : []
  const risks = Array.isArray(plan.risks) ? plan.risks : []
  const designOptions = Array.isArray(plan.designOptions ?? plan.design_options) ? (plan.designOptions ?? plan.design_options) : []
  const repoFingerprint = isPlainObject(opts.repoFingerprint) ? opts.repoFingerprint : (isPlainObject(plan.repoFingerprint) ? plan.repoFingerprint : null)
  const ecosystems = new Set(Array.isArray(repoFingerprint?.ecosystems) ? repoFingerprint.ecosystems : [])
  const topEntries = Array.isArray(repoFingerprint?.topEntries) ? repoFingerprint.topEntries : []
  const sizing = isPlainObject(opts.sizingSignals) ? opts.sizingSignals : inspectPlanSizingSignals(plan)
  const corpus = collectPlanCorpus(plan, opts)

  const rawRequested = opts.lenses ?? opts.advisorLenses ?? opts.lensFocus ?? plan.advisorLenses ?? 'auto'
  const maxLenses = Number.isSafeInteger(opts.maxLenses) && opts.maxLenses >= 1
    ? Math.min(4, opts.maxLenses)
    : 2

  const scores = { technical: 0, security: 0, domain: 0, delivery: 0 }
  const reasons = { technical: [], security: [], domain: [], delivery: [] }

  // 1. Technical (Architecture & Trade-offs)
  if (worktreeTasks.length >= 1) {
    scores.technical += 3
    reasons.technical.push('code-mutating worktree tasks present')
  } else {
    scores.technical += 1
    reasons.technical.push('baseline codebase verification')
  }
  if (['node', 'typescript', 'python', 'rust', 'go', 'dsh-plugin', 'native'].some(e => ecosystems.has(e))) {
    scores.technical += 1
    reasons.technical.push('code ecosystem markers detected')
  }
  if (designOptions.length >= 2) {
    scores.technical += 1
    reasons.technical.push('multiple architectural design options')
  }
  if (TECHNICAL_SIGNAL_RE.test(corpus)) {
    scores.technical += 2
    reasons.technical.push('architecture/interface/contract terms in plan')
  }

  // 2. Delivery (Execution & Process)
  if (tasks.length >= 6 || milestones.length >= 2) {
    scores.delivery += 4
    reasons.delivery.push(`scale signal (${tasks.length} tasks, ${Math.max(1, milestones.length)} milestones)`)
  }
  if (sizing.hasSignals) {
    scores.delivery += 3
    reasons.delivery.push('Check #7 sizing/verifier alignment signals triggered')
  }
  if (tasks.some(t => Array.isArray(t?.blockedBy ?? t?.blocked_by) && (t.blockedBy ?? t.blocked_by).length > 0)) {
    scores.delivery += 1
    reasons.delivery.push('cross-task dependency chain')
  }
  if (DELIVERY_SIGNAL_RE.test(corpus)) {
    scores.delivery += 2
    reasons.delivery.push('delivery/rollout/milestone terms in plan')
  }

  // 3. Security (Risk & Edge-cases)
  const capGroups = plan.capabilities?.toolGroups ?? plan.capabilities?.tool_groups ?? []
  if (capGroups.some(g => g === 'mcp:frida' || g === 'mcp:windows' || g === 'android')) {
    scores.security += 5
    reasons.security.push('sensitive capability group requested')
  }
  if (SECURITY_SIGNAL_RE.test(corpus)) {
    scores.security += 4
    reasons.security.push('auth/guard/credentials/containment/compliance signals')
  }
  if (EDGE_SIGNAL_RE.test(corpus)) {
    scores.security += 2
    reasons.security.push('concurrency/timeout/cross-platform edge-case signals')
  }
  if (risks.length >= 2) {
    scores.security += 1
    reasons.security.push('multiple declared execution risks')
  }

  // 4. Domain (Domain & UX)
  if (['nextjs', 'vite', 'obsidian'].some(e => ecosystems.has(e)) || topEntries.some(n => /^client/iu.test(n) || /^locale/iu.test(n))) {
    scores.domain += 3
    reasons.domain.push('UI/domain ecosystem markers detected')
  }
  if (DOMAIN_SIGNAL_RE.test(corpus)) {
    scores.domain += 4
    reasons.domain.push('UI/UX/i18n/user-workflow terms in plan')
  }
  if (Array.isArray(plan.clarifications?.decisions) && plan.clarifications.decisions.length > 0) {
    scores.domain += 1
    reasons.domain.push('user clarification decisions present')
  }

  // Parse explicit override if provided (e.g. 'all', ['security', 'delivery'], or 'Risk & Edge-cases').
  let mode = 'auto'
  let explicitList = []
  if (typeof rawRequested === 'string') {
    const trimmed = rawRequested.trim()
    if (trimmed.toLowerCase() === 'all') {
      mode = 'all'
      explicitList = [...ADVISORY_LENS_IDS]
    } else if (trimmed && trimmed.toLowerCase() !== 'auto') {
      const direct = normalizeAdvisoryLens(trimmed)
      if (direct) {
        explicitList = [direct]
      } else {
        for (const part of trimmed.split(/[,|+]/u)) {
          const id = normalizeAdvisoryLens(part)
          if (id && !explicitList.includes(id)) explicitList.push(id)
        }
      }
      if (explicitList.length > 0) mode = 'explicit'
    }
  } else if (Array.isArray(rawRequested)) {
    for (const item of rawRequested) {
      if (typeof item !== 'string') continue
      if (item.trim().toLowerCase() === 'all') {
        mode = 'all'
        explicitList = [...ADVISORY_LENS_IDS]
        break
      }
      const id = normalizeAdvisoryLens(item)
      if (id && !explicitList.includes(id)) explicitList.push(id)
    }
    if (mode !== 'all' && explicitList.length > 0) mode = 'explicit'
  }

  let selectedIds
  if (mode === 'all') {
    selectedIds = [...ADVISORY_LENS_IDS]
  } else if (mode === 'explicit') {
    selectedIds = explicitList
    for (const id of selectedIds) {
      if (!reasons[id].includes('explicitly requested focus')) {
        reasons[id].unshift('explicitly requested focus')
      }
      scores[id] = Math.max(scores[id], 5)
    }
  } else {
    const tieOrder = { technical: 0, delivery: 1, security: 2, domain: 3 }
    const ranked = [...ADVISORY_LENS_IDS].sort((a, b) => scores[b] - scores[a] || tieOrder[a] - tieOrder[b])
    const top1 = ranked[0]
    const top2 = ranked[1]
    selectedIds = [top1]
    if (maxLenses >= 2 && top2 && scores[top2] >= 2) {
      selectedIds.push(top2)
    }
    for (let i = 2; i < ranked.length && selectedIds.length < maxLenses; i++) {
      const id = ranked[i]
      if (scores[id] >= 3) selectedIds.push(id)
    }
  }

  const maxScore = Math.max(1, ...selectedIds.map(id => scores[id]))
  const weights = {}
  for (const id of ADVISORY_LENS_IDS) {
    if (selectedIds.includes(id)) {
      weights[id] = Number((Math.max(1, scores[id]) / maxScore).toFixed(2))
    } else {
      weights[id] = 0
    }
  }

  const details = selectedIds.map(id => ({
    ...ADVISORY_LENSES[id],
    score: scores[id],
    weight: weights[id],
    reasons: reasons[id],
  }))

  return {
    lenses: selectedIds,
    weights,
    details,
    mode,
    signals: {
      taskCount: tasks.length,
      worktreeTaskCount: worktreeTasks.length,
      milestoneCount: Math.max(1, milestones.length),
      ecosystems: [...ecosystems],
      hasCheck7Signals: sizing.hasSignals,
    },
  }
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
    const lens = normalizeAdvisoryLens(item.lens)
    const evidence = typeof item.evidence === 'string' && item.evidence.trim()
      ? clipText(item.evidence.trim(), 1_500)
      : undefined
    out.push({
      area,
      ...(lens ? { lens } : {}),
      message: clipText(message, 1_500),
      ...(evidence !== undefined ? { evidence } : {}),
    })
    if (out.length >= 50) break
  }
  return { ok: true, list: out }
}

function normalizeLensesApplied(raw) {
  if (raw === undefined || raw === null) return { ok: true, list: [] }
  if (!Array.isArray(raw)) return { ok: false, list: [] }
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') return { ok: false, list: [] }
    const norm = normalizeAdvisoryLens(item)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
    if (out.length >= 4) break
  }
  return { ok: true, list: out }
}

function normalizeGapsList(raw) {
  if (raw === undefined || raw === null) return { ok: true, list: [] }
  if (!Array.isArray(raw)) return { ok: false, list: [] }
  const out = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const clean = item.trim()
      if (!clean) continue
      out.push({
        area: 'general',
        missingItem: clipText(clean, 500),
        impact: '',
        suggestedAddition: clipText(clean, 800),
      })
    } else if (isPlainObject(item)) {
      const missingItem = String(item.missing_item ?? item.missingItem ?? item.item ?? item.title ?? '').trim()
      const suggestedAddition = String(item.suggested_addition ?? item.suggestedAddition ?? item.suggestion ?? item.action ?? '').trim()
      if (!missingItem && !suggestedAddition) continue
      out.push({
        area: typeof item.area === 'string' && item.area.trim() ? clipText(item.area.trim(), 120) : 'general',
        missingItem: clipText(missingItem || suggestedAddition, 500),
        impact: typeof item.impact === 'string' ? clipText(item.impact.trim(), 600) : '',
        suggestedAddition: clipText(suggestedAddition || missingItem, 800),
      })
    } else {
      return { ok: false, list: [] }
    }
    if (out.length >= 30) break
  }
  return { ok: true, list: out }
}

function normalizeRisksList(raw) {
  if (raw === undefined || raw === null) return { ok: true, list: [] }
  if (!Array.isArray(raw)) return { ok: false, list: [] }
  const out = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const clean = item.trim()
      if (!clean) continue
      out.push({ category: 'tech', severity: 'medium', risk: clipText(clean, 600), mitigation: '' })
    } else if (isPlainObject(item)) {
      const risk = String(item.risk ?? item.description ?? item.message ?? '').trim()
      if (!risk) continue
      const rawCat = typeof item.category === 'string' ? item.category.trim().toLowerCase() : 'tech'
      const category = ADVISORY_RISK_CATEGORY_SET.has(rawCat) ? rawCat : 'tech'
      const rawSev = typeof item.severity === 'string' ? item.severity.trim().toLowerCase() : 'medium'
      const severity = ADVISORY_RISK_SEVERITY_SET.has(rawSev) ? rawSev : 'medium'
      const mitigation = typeof item.mitigation === 'string' ? clipText(item.mitigation.trim(), 600) : ''
      out.push({ category, severity, risk: clipText(risk, 600), mitigation })
    } else {
      return { ok: false, list: [] }
    }
    if (out.length >= 30) break
  }
  return { ok: true, list: out }
}

function normalizeTradeoffsList(raw) {
  if (raw === undefined || raw === null) return { ok: true, list: [] }
  if (!Array.isArray(raw)) return { ok: false, list: [] }
  const out = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const clean = item.trim()
      if (!clean) continue
      out.push({
        target: 'plan',
        currentPlan: '',
        proposedAlternative: clipText(clean, 600),
        pros: [],
        cons: [],
        recommendation: clipText(clean, 600),
      })
    } else if (isPlainObject(item)) {
      const currentPlan = String(item.current_plan ?? item.currentPlan ?? '').trim()
      const proposedAlternative = String(item.proposed_alternative ?? item.proposedAlternative ?? item.alternative ?? '').trim()
      const recommendation = String(item.recommendation ?? '').trim()
      if (!currentPlan && !proposedAlternative && !recommendation) continue
      const pros = Array.isArray(item.pros) ? item.pros.filter(s => typeof s === 'string' && s.trim()).map(s => clipText(s.trim(), 300)).slice(0, 8) : []
      const cons = Array.isArray(item.cons) ? item.cons.filter(s => typeof s === 'string' && s.trim()).map(s => clipText(s.trim(), 300)).slice(0, 8) : []
      out.push({
        target: typeof item.target === 'string' && item.target.trim() ? clipText(item.target.trim(), 160) : 'plan',
        currentPlan: clipText(currentPlan, 600),
        proposedAlternative: clipText(proposedAlternative, 600),
        pros,
        cons,
        recommendation: clipText(recommendation || proposedAlternative, 600),
      })
    } else {
      return { ok: false, list: [] }
    }
    if (out.length >= 24) break
  }
  return { ok: true, list: out }
}

function normalizeRecommendationsList(raw) {
  if (raw === undefined || raw === null) return { ok: true, list: [] }
  if (!Array.isArray(raw)) return { ok: false, list: [] }
  const out = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const clean = item.trim()
      if (!clean) continue
      out.push({
        category: 'revision',
        target: 'plan',
        action: clipText(clean, 800),
        rationale: '',
        priority: 'should',
      })
    } else if (isPlainObject(item)) {
      const action = String(item.action ?? item.recommendation ?? item.message ?? item.suggested_addition ?? '').trim()
      if (!action) continue
      const rawCat = typeof item.category === 'string' ? item.category.trim().toLowerCase() : 'revision'
      const category = ADVISORY_REC_CATEGORY_SET.has(rawCat) ? rawCat : 'revision'
      const rawPri = typeof item.priority === 'string' ? item.priority.trim().toLowerCase() : 'should'
      const priority = ADVISORY_REC_PRIORITY_SET.has(rawPri) ? rawPri : 'should'
      out.push({
        category,
        target: typeof item.target === 'string' && item.target.trim() ? clipText(item.target.trim(), 160) : 'plan',
        action: clipText(action, 800),
        rationale: typeof item.rationale === 'string' ? clipText(item.rationale.trim(), 600) : '',
        priority,
      })
    } else {
      return { ok: false, list: [] }
    }
    if (out.length >= 30) break
  }
  return { ok: true, list: out }
}

function normalizeRecommendedResources(raw) {
  if (raw === undefined || raw === null) return { ok: true, list: [] }
  if (!Array.isArray(raw)) return { ok: false, list: [] }
  const out = []
  for (const item of raw) {
    if (!isPlainObject(item)) return { ok: false, list: [] }
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (!name) continue
    const rawKind = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : 'pattern'
    const kind = ADVISORY_RESOURCE_KIND_SET.has(rawKind) ? rawKind : 'pattern'
    const reason = typeof item.reason === 'string' ? clipText(item.reason.trim(), 500) : ''
    out.push({ kind, name: clipText(name, 200), reason })
    if (out.length >= 24) break
  }
  return { ok: true, list: out }
}

function projectLegacyIssuesAndSuggestions({
  criticalFindings,
  warnings,
  recommendations,
  gaps,
  tradeoffs,
  recommendedResources,
  rawIssues,
  rawSuggestions,
}) {
  const issues = []
  const seenIssues = new Set()
  const addIssue = str => {
    const clean = typeof str === 'string' ? str.trim() : ''
    if (!clean || seenIssues.has(clean)) return
    seenIssues.add(clean)
    issues.push(clipText(clean, 1_500))
  }
  for (const f of criticalFindings) {
    const ev = f.evidence ? ` (${f.evidence})` : ''
    addIssue(`[${f.area}] ${f.message}${ev}`)
  }
  for (const w of warnings) addIssue(w)
  if (Array.isArray(rawIssues)) {
    for (const item of rawIssues) {
      if (typeof item === 'string') addIssue(item)
    }
  }

  const suggestions = []
  const seenSuggestions = new Set()
  const addSuggestion = str => {
    const clean = typeof str === 'string' ? str.trim() : ''
    if (!clean || seenSuggestions.has(clean)) return
    seenSuggestions.add(clean)
    suggestions.push(clipText(clean, 1_200))
  }
  for (const rec of recommendations) {
    const prefix = rec.target && rec.target !== 'plan' ? `[${rec.target}] ` : ''
    addSuggestion(`${prefix}${rec.action}`)
  }
  for (const g of gaps) {
    const prefix = g.area && g.area !== 'general' ? `[${g.area}] ` : ''
    addSuggestion(`${prefix}${g.suggestedAddition || g.missingItem}`)
  }
  for (const tr of tradeoffs) {
    const prefix = tr.target && tr.target !== 'plan' ? `[${tr.target}] ` : ''
    addSuggestion(`${prefix}${tr.recommendation || tr.proposedAlternative}`)
  }
  for (const res of recommendedResources) {
    addSuggestion(`${res.kind}: ${res.name}${res.reason ? ` — ${res.reason}` : ''}`)
  }
  if (Array.isArray(rawSuggestions)) {
    for (const item of rawSuggestions) {
      if (typeof item === 'string') addSuggestion(item)
    }
  }
  return { issues, suggestions }
}

function validateStructuredAdvisorObject(obj) {
  if (!isPlainObject(obj)) return null
  const verdict = typeof obj.verdict === 'string' ? obj.verdict.trim() : ''
  if (!ADVISORY_VERDICT_SET.has(verdict)) return null
  if (typeof obj.summary !== 'string') return null

  const verifiedPathsRes = normalizeStringList(obj.verified_paths ?? obj.verifiedPaths, { max: 100, maxChars: 500 })
  if (!verifiedPathsRes.ok) return null
  const findingsRes = normalizeCriticalFindings(obj.critical_findings ?? obj.criticalFindings)
  if (!findingsRes.ok) return null
  const warningsRes = normalizeStringList(obj.warnings, { max: 50, maxChars: 1_000 })
  if (!warningsRes.ok) return null
  const openQuestionsRes = normalizeStringList(obj.open_questions ?? obj.openQuestions, { max: 30, maxChars: 1_000 })
  if (!openQuestionsRes.ok) return null

  const lensesRes = normalizeLensesApplied(obj.lenses_applied ?? obj.lensesApplied)
  if (!lensesRes.ok) return null
  const strengthsRes = normalizeStringList(obj.strengths, { max: 30, maxChars: 800 })
  if (!strengthsRes.ok) return null
  const gapsRes = normalizeGapsList(obj.gaps_to_add ?? obj.gapsToAdd ?? obj.gaps)
  if (!gapsRes.ok) return null
  const risksRes = normalizeRisksList(obj.risks)
  if (!risksRes.ok) return null
  const tradeoffsRes = normalizeTradeoffsList(obj.adjustments_and_tradeoffs ?? obj.adjustmentsAndTradeoffs ?? obj.tradeoffs)
  if (!tradeoffsRes.ok) return null
  const recommendationsRes = normalizeRecommendationsList(obj.recommendations)
  if (!recommendationsRes.ok) return null
  const resourcesRes = normalizeRecommendedResources(obj.recommended_resources ?? obj.recommendedResources)
  if (!resourcesRes.ok) return null
  const challengeRes = normalizeStringList(obj.challenge_questions ?? obj.challengeQuestions, { max: 24, maxChars: 800 })
  if (!challengeRes.ok) return null

  const rawConfidence = typeof obj.confidence === 'string' ? obj.confidence.trim().toLowerCase() : ''
  const confidence = ADVISORY_CONFIDENCE_SET.has(rawConfidence)
    ? rawConfidence
    : (verdict === 'APPROVE' && findingsRes.list.length === 0 ? 'high' : 'medium')

  const rawStance = typeof obj.stance === 'string' ? obj.stance.trim().toUpperCase() : ''
  const stance = ADVISORY_STANCE_SET.has(rawStance)
    ? rawStance
    : (verdict === 'REVISE'
      ? 'CAUTION'
      : (verdict === 'APPROVE' && warningsRes.list.length === 0 && recommendationsRes.list.length === 0
        ? 'ENDORSE'
        : 'SUGGEST_IMPROVEMENTS'))

  const { issues, suggestions } = projectLegacyIssuesAndSuggestions({
    criticalFindings: findingsRes.list,
    warnings: warningsRes.list,
    recommendations: recommendationsRes.list,
    gaps: gapsRes.list,
    tradeoffs: tradeoffsRes.list,
    recommendedResources: resourcesRes.list,
    rawIssues: obj.issues,
    rawSuggestions: obj.suggestions,
  })

  return {
    verdict,
    summary: clipText(obj.summary.trim(), 4_000),
    confidence,
    stance,
    lensesApplied: lensesRes.list,
    strengths: strengthsRes.list,
    gaps: gapsRes.list,
    gapsToAdd: gapsRes.list,
    risks: risksRes.list,
    tradeoffs: tradeoffsRes.list,
    adjustmentsAndTradeoffs: tradeoffsRes.list,
    recommendations: recommendationsRes.list,
    recommendedResources: resourcesRes.list,
    challengeQuestions: challengeRes.list,
    verifiedPaths: verifiedPathsRes.list,
    criticalFindings: findingsRes.list,
    warnings: warningsRes.list,
    openQuestions: openQuestionsRes.list,
    issues,
    suggestions,
  }
}

function parseAdvisorJsonFromText(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  const tryJson = candidate => {
    try {
      return validateStructuredAdvisorObject(JSON.parse(candidate))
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
 * Parse and normalize Plan Advisor output from a structured payload, raw JSON
 * string, or full subagent activation result envelope. Accepts both the full
 * 5-block `ADVISORY_OUTPUT_SCHEMA` and legacy `PLAN_CRITIC_OUTPUT_SCHEMA`
 * payloads. Returns `null` when incomplete or malformed.
 */
export function parsePlanAdvisorOutput(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') return parseAdvisorJsonFromText(raw)
  if (!isPlainObject(raw)) return null

  if (typeof raw.verdict === 'string') {
    return validateStructuredAdvisorObject(raw)
  }

  if (raw.stopReason !== undefined && raw.stopReason !== 'completed') {
    return null
  }
  const structuredCandidate = raw.structured ?? raw.structuredOutput ?? null
  if (structuredCandidate !== null && structuredCandidate !== undefined) {
    return validateStructuredAdvisorObject(structuredCandidate)
  }
  if (Array.isArray(raw.output)) {
    const sum = summarize(raw)
    if (sum.reason !== 'completed') return null
    return parseAdvisorJsonFromText(sum.fullText)
  }
  return null
}

function formatCatalogSnapshot(catalog) {
  if (!catalog || typeof catalog !== 'object') return ''
  const lines = []
  const groups = Array.isArray(catalog.toolGroups)
    ? catalog.toolGroups.filter(g => g && !g.hardDenied).slice(0, 16)
    : []
  if (groups.length > 0) {
    lines.push(`- Tool groups: ${groups.map(g => `${g.id}${g.sensitive ? ' (sensitive)' : ''}`).join(', ')}`)
  }
  const skills = Array.isArray(catalog.skills) ? catalog.skills.slice(0, 16) : []
  if (skills.length > 0) {
    lines.push(`- Installed skills: ${skills.map(s => s.name).join(', ')}`)
  }
  const experts = Array.isArray(catalog.experts)
    ? catalog.experts.filter(e => e && !e.conflict).slice(0, 20)
    : []
  if (experts.length > 0) {
    lines.push(`- Agency persona slugs (sample): ${experts.map(e => `${e.slug}${e.division ? ` (${e.division})` : ''}`).join(', ')}`)
  }
  return lines.join('\n')
}

/**
 * Build the strictly read-only prompt for the Unified Stage 1 Plan Advisor
 * (`planning_critic` / `planning_advisor`) combining all 7 verification checks
 * (incl. Check #7 sizing/verifier fit) and 4 adaptive advisory lenses.
 */
export function buildPlanAdvisorPrompt(candidatePlan = {}, opts = {}) {
  const plan = isPlainObject(candidatePlan) ? candidatePlan : {}
  const platform = typeof opts.platform === 'string' && opts.platform ? opts.platform : process.platform
  const isGitReady = opts.isGitReady !== false
  const fsInspectActive = Boolean(opts.fsInspectActive)
  const researchArtifactPath = typeof opts.researchArtifactPath === 'string' && opts.researchArtifactPath.trim()
    ? opts.researchArtifactPath.trim()
    : null
  const repoFingerprint = isPlainObject(opts.repoFingerprint) ? opts.repoFingerprint : null
  const previousAdvisor = isPlainObject(opts.previousAdvisor)
    ? opts.previousAdvisor
    : (isPlainObject(opts.previousCritic) ? opts.previousCritic : null)
  const softReadLimit = Number.isSafeInteger(opts.softReadLimit) && opts.softReadLimit >= 1 ? opts.softReadLimit : 14
  const hardReadLimit = Number.isSafeInteger(opts.hardReadLimit) && opts.hardReadLimit >= softReadLimit ? opts.hardReadLimit : 20
  const schemaMode = opts.schemaMode === 'critic' ? 'critic' : 'advisor'
  const sizing = isPlainObject(opts.sizingSignals) ? opts.sizingSignals : inspectPlanSizingSignals(plan)
  const lensSelection = isPlainObject(opts.lensSelection)
    ? opts.lensSelection
    : selectAdvisorLenses(plan, { ...opts, repoFingerprint, sizingSignals: sizing })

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
  const catalogOverview = typeof opts.catalogOverview === 'string' && opts.catalogOverview.trim()
    ? opts.catalogOverview.trim()
    : formatCatalogSnapshot(opts.catalog)

  const lensLines = lensSelection.details.map(item =>
    `- **${item.id} — ${item.title}** (weight=${item.weight}; signals: ${item.reasons.join(', ')}): ${item.focus}`)

  const outputContractLines = schemaMode === 'critic'
    ? [
      'Verdict rules (return strictly via `structured_output` matching `PLAN_CRITIC_OUTPUT_SCHEMA`):',
      '- `APPROVE`: Plan is grounded in verified codebase evidence with zero blocking defects.',
      '- `APPROVE_WITH_NOTES`: Plan is safe for human review; put non-blocking improvements in `warnings[]`.',
      '- `REVISE`: Use ONLY when you verified concrete blocking defects backed by codebase evidence in `critical_findings[]` (`{ area, message, evidence }`). Do NOT reject on style preferences.',
      '- Populate `verified_paths[]` with the actual repo files you inspected.',
    ]
    : [
      'Return strictly via `structured_output` matching `ADVISORY_OUTPUT_SCHEMA` across all 5 Advisory Output Blocks:',
      '1. **Executive Assessment**: `verdict` (`APPROVE` | `APPROVE_WITH_NOTES` | `REVISE`), `summary`, `confidence` (`high` | `medium` | `low`), `stance` (`ENDORSE` | `SUGGEST_IMPROVEMENTS` | `CAUTION`), `lenses_applied` (canonical IDs from `["technical", "security", "domain", "delivery"]`).',
      '2. **Strengths & Sound Choices**: `strengths[]` highlighting well-grounded design, scoping, contracts, and test choices.',
      '3. **Gaps, Risks & Blind Spots**: `gaps_to_add[]` (missing components/edge paths/tests), `risks[]` (across `tech | ops | security | compliance | delivery` with severity + concrete mitigation), `open_questions[]`, and `challenge_questions[]` probing blind spots.',
      '4. **Trade-offs & Alternatives**: `adjustments_and_tradeoffs[]` weighing current approach vs stronger alternatives (`pros`, `cons`, `recommendation`).',
      '5. **Concrete Revisions & Additions**: `recommendations[]` (category `revision | addition | sizing | verifier | resource`, including Check #7 milestone/task split and verifier alignment guidance), `recommended_resources[]` grounded ONLY in real catalog slugs/tools/skills/standards, plus factual `verified_paths[]`, `critical_findings[]`, and `warnings[]`.',
      '',
      'Gating vs. Consulting Rule:',
      '- Set `verdict: "REVISE"` ONLY when you verified concrete codebase/contract/structural blocking defects in `critical_findings[]` (`{ area, lens, message, evidence }`) — e.g., nonexistent paths/symbols, `write_scopes` collisions, broken interface contracts, or deterministic `verifier="scrutiny"` shell deadlocks.',
      '- Do NOT force `REVISE` for constructive trade-offs, optional enhancements, or advisory `gaps_to_add` / `recommendations` — return `APPROVE_WITH_NOTES` (with `stance: "SUGGEST_IMPROVEMENTS"`) so Lead and the human reviewer decide without revision churn.',
    ]

  const sections = [
    [
      'You are the independent READ-ONLY Plan Advisor (Unified Advisory Stage 1) for DSH Mission planning.',
      `Available read-only tools: ${availableTools.join(', ')}.`,
      ...envNotes,
      '- NEVER attempt file writes, edits, shell commands, or spawning subagents.',
      '- NEVER call `ask_user_question` (subagents cannot prompt the user directly). Put unresolved user-facing ambiguity in `open_questions[]` and strategic blind-spot probes in `challenge_questions[]`.',
      '',
      'Inspection Budget (CRITICAL — runtime enforced):',
      `- Batch parallel read-only calls into **2–3 focused waves (soft nudge at ${softReadLimit} calls, hard guard stop at ${hardReadLimit} read calls)** rather than reading the entire repo sequentially.`,
      '- Spot-check cited paths/symbols/callers/`write_scopes`/test entrypoints directly; stop exploring and call `structured_output` immediately once your 7 checks and selected lenses are grounded.',
      '',
      'Adaptive Advisory Lenses Active for This Plan:',
      ...lensLines,
      '',
      'Verify this candidate plan directly against the real repository (zero guessing) across 7 checks:',
      '1. **File Paths & Symbols**: Verify cited paths, exported functions, routes, and config keys exist in the repo. Flag hallucinated paths or wrong signatures.',
      '2. **Callers & Impact Radius**: Check callers, importers, and tests of every symbol being modified; flag missed callers or breaking contract regressions.',
      '3. **`write_scopes` Completeness & Disjointness**: Verify every file a `worktree` task plans to modify (including tests/generated outputs) is covered by its `write_scopes`, and parallel sibling tasks do not collide.',
      '4. **Cross-Task Interface Contracts & Dependencies**: Verify parallel/dependent tasks agree on exact function signatures, HTTP routes, JSON schemas, error codes, and `blocked_by` ordering.',
      '5. **Verification & Assertions (`verify_hint`)**: Verify cited test files, scripts, and commands actually exist and genuinely verify the objective.',
      '6. **Clarifications, Governance & Edge Cases**: Check alignment with user clarifications/assumptions, repo governance docs (`AGENTS.md`, registries, ADRs if present), backward compatibility, and OS/non-Git boundaries.',
      '7. **Milestone & Task Sizing + Verifier Alignment**: Catch mega-milestones (>7 tasks/assertions or >35–40% concentration in multi-milestone plans), oversized >4-file single-worker tasks, and verifier type mismatches (`scrutiny` is strictly read-only with `allowShell: false`, `user_testing` executes runtime/shell suites, and `both` needs explicit static vs runtime split guidance). Recommend concrete milestone splits, task splits, or verifier adjustments.',
      '',
      ...outputContractLines,
    ].join('\n'),
    `Environment: platform=${platform}, gitReady=${isGitReady}, fsInspectFallback=${fsInspectActive}, selectedLenses=[${lensSelection.lenses.join(', ')}]`,
  ]

  if (repoFingerprint?.markers?.length) {
    sections.push(
      `Repo fingerprint: markers=[${repoFingerprint.markers.join(', ')}], ecosystems=[${(repoFingerprint.ecosystems ?? []).join(', ')}]`,
    )
  }

  if (catalogOverview) {
    sections.push([
      '## Installed Capability Catalog (ground `recommended_resources` strictly on real entries)',
      clipText(catalogOverview, 1_500),
    ].join('\n'))
  }

  if (sizing.totalTasks > 0) {
    const msSummary = sizing.milestoneBreakdown
      .map(m => `${m.milestoneId}: ${m.taskCount} tasks (${m.worktreeTaskCount} worktree, ${m.taskSharePct}%), ${m.assertionCount} assertions`)
      .join(' | ')
    const sizingLines = [
      '## Check #7 Pre-Computed Sizing & Verifier Telemetry',
      `Totals: tasks=${sizing.totalTasks} (worktree=${sizing.worktreeTasksCount}), milestones=${sizing.milestoneCount}, assertions=${sizing.assertionCount}`,
      `Milestone distribution: ${msSummary}`,
    ]
    if (sizing.summaryLines.length > 0) {
      sizingLines.push('Detected Check #7 Signals:', ...sizing.summaryLines.slice(0, 12).map(l => `- ${l}`))
    }
    sections.push(sizingLines.join('\n'))
  }

  if (previousAdvisor && typeof previousAdvisor.verdict === 'string') {
    const prevFindings = Array.isArray(previousAdvisor.criticalFindings) ? previousAdvisor.criticalFindings : []
    const prevLines = [
      `Previous Advisory Review (verdict=${previousAdvisor.verdict}): ${clipText(previousAdvisor.summary || '', 600)}`,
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
 * Run the strictly read-only Unified Plan Advisor (`planning_critic` /
 * `planning_advisor`) against a candidate Mission plan prior to Git bootstrap &
 * PlanReviewPanel.
 *
 * Always fails open on timeout/error/malformed output (returning
 * `{ ok: false, verdict: 'ERROR', error, ... }`), enforces the zero-steer
 * invariant on `outputSchema` children (`mission:wrapup-notice` required:true),
 * and always cleans up pending isolation & child tracking in `finally`.
 *
 * ONE unified total budget: `deadlineAt` is computed once from
 * `advisorTimeoutMs ?? planCriticTimeoutMs` and shared across route failover AND
 * transient retries (ADR-0010 / ADR-0014).
 */
export async function runPlanAdvisor(svc, agent, candidatePlan = {}, signal = undefined, opts = {}) {
  const nowFn = typeof svc?.now === 'function' ? svc.now : () => Date.now()
  const makeAt = () => new Date(nowFn()).toISOString()
  const roleLabel = typeof opts?.roleLabel === 'string' && opts.roleLabel ? opts.roleLabel : 'Plan Advisor'
  const guardLabel = typeof opts?.guardLabel === 'string' && opts.guardLabel ? opts.guardLabel : 'Plan advisor subagent'
  const subagentSlug = typeof opts?.subagentSlug === 'string' && opts.subagentSlug ? opts.subagentSlug : 'plan-advisor'
  const jobRole = typeof opts?.role === 'string' && opts.role ? opts.role : 'planning_critic'
  const activeOutputSchema = opts?.outputSchema ?? ADVISORY_OUTPUT_SCHEMA
  const schemaMode = opts?.schemaMode === 'critic' ? 'critic' : 'advisor'
  const sizingSignals = inspectPlanSizingSignals(candidatePlan)

  const makeResult = (fields = {}) => ({
    ok: Boolean(fields.ok),
    verdict: fields.verdict ?? 'ERROR',
    summary: typeof fields.summary === 'string' ? fields.summary : '',
    confidence: fields.confidence ?? (fields.ok ? 'medium' : 'low'),
    stance: fields.stance ?? (fields.verdict === 'APPROVE'
      ? 'ENDORSE'
      : (fields.verdict === 'REVISE' ? 'CAUTION' : 'SUGGEST_IMPROVEMENTS')),
    lensesApplied: Array.isArray(fields.lensesApplied) ? fields.lensesApplied : [],
    strengths: Array.isArray(fields.strengths) ? fields.strengths : [],
    gaps: Array.isArray(fields.gaps) ? fields.gaps : [],
    gapsToAdd: Array.isArray(fields.gapsToAdd) ? fields.gapsToAdd : (Array.isArray(fields.gaps) ? fields.gaps : []),
    risks: Array.isArray(fields.risks) ? fields.risks : [],
    tradeoffs: Array.isArray(fields.tradeoffs) ? fields.tradeoffs : [],
    adjustmentsAndTradeoffs: Array.isArray(fields.adjustmentsAndTradeoffs)
      ? fields.adjustmentsAndTradeoffs
      : (Array.isArray(fields.tradeoffs) ? fields.tradeoffs : []),
    recommendations: Array.isArray(fields.recommendations) ? fields.recommendations : [],
    recommendedResources: Array.isArray(fields.recommendedResources) ? fields.recommendedResources : [],
    challengeQuestions: Array.isArray(fields.challengeQuestions) ? fields.challengeQuestions : [],
    verifiedPaths: Array.isArray(fields.verifiedPaths) ? fields.verifiedPaths : [],
    criticalFindings: Array.isArray(fields.criticalFindings) ? fields.criticalFindings : [],
    warnings: Array.isArray(fields.warnings) ? fields.warnings : [],
    openQuestions: Array.isArray(fields.openQuestions) ? fields.openQuestions : [],
    issues: Array.isArray(fields.issues) ? fields.issues : [],
    suggestions: Array.isArray(fields.suggestions) ? fields.suggestions : [],
    sizingSignals: fields.sizingSignals ?? sizingSignals,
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
      advisorTimeoutMs,
      planCriticTimeoutMs,
      transientRetryOptions,
    } = svc ?? {}

    if (signal?.aborted) {
      return makeResult({ ok: false, verdict: 'ERROR', error: `${roleLabel} bị hủy trước khi khởi chạy (aborted).` })
    }
    if (typeof rootIsLive === 'function' && !rootIsLive(agent)) {
      return makeResult({ ok: false, verdict: 'ERROR', error: `Chỉ phiên Lead gốc mới được chạy ${roleLabel}.` })
    }

    const plan = typeof getPlan === 'function' ? getPlan(agent) : null
    if (plan && (plan.paused || plan.phase === 'completed' || plan.approved)) {
      return makeResult({
        ok: false,
        verdict: 'SKIPPED',
        summary: `Bỏ qua ${roleLabel} vì trạng thái Mission không còn ở giai đoạn planning.`,
      })
    }

    // Fail-closed security invariant: never spawn a read-only advisor without tools.guard.
    if (typeof requireGuardForReadonly === 'function') {
      requireGuardForReadonly(guardLabel)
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

    // Route priority: opts.advisorRoute -> advisor -> planCritic -> scrutinyValidator ?? validator -> workerPool[0..N] -> lead.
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
    pushRoute(opts?.advisorRoute)
    pushRoute(live.advisor)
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
      return makeResult({ ok: false, verdict: 'ERROR', error: `Không có route model nào khả dụng để chạy ${roleLabel}.` })
    }

    const lensSelection = selectAdvisorLenses(candidatePlan, {
      lenses: opts?.lenses ?? opts?.advisorLenses ?? opts?.lensFocus ?? cfg?.advisorLenses ?? effectiveCfg?.advisorLenses,
      repoFingerprint,
      objective: candidatePlan?.objective ?? plan?.objective ?? '',
      sizingSignals,
      maxLenses: opts?.maxLenses,
    })

    const maxPromptChars = Number.isSafeInteger(cfg?.maxDispatchPromptChars) && cfg.maxDispatchPromptChars >= 16_000
      ? cfg.maxDispatchPromptChars
      : MAX_DISPATCH_PROMPT_CHARS
    const prompt = buildPlanAdvisorPrompt(candidatePlan, {
      objective: candidatePlan?.objective ?? plan?.objective ?? '',
      platform,
      isGitReady,
      fsInspectActive,
      researchArtifactPath,
      repoFingerprint,
      catalog,
      sizingSignals,
      lensSelection,
      schemaMode,
      softReadLimit: opts?.softReadLimit ?? cfg?.advisorSoftReadLimit,
      hardReadLimit: opts?.hardReadLimit ?? cfg?.advisorHardReadLimit,
      previousAdvisor: opts?.previousAdvisor
        ?? opts?.previousCritic
        ?? plan?.planningStats?.lastAdvisory
        ?? plan?.planningStats?.lastCritic
        ?? null,
      maxPromptChars,
    })

    const rawTimeout = opts?.timeoutMs
      ?? advisorTimeoutMs
      ?? planCriticTimeoutMs
      ?? cfg?.advisorTimeoutMs
      ?? cfg?.planCriticTimeoutMs
    const timeoutMs = Number.isSafeInteger(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : ADVISOR_TIMEOUT_MS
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
        return makeResult({
          ok: false,
          verdict: 'ERROR',
          lensesApplied: lensSelection.lenses,
          error: `${roleLabel} bị hủy (aborted).`,
        })
      }
      const budgetLeft = remainingMs()
      if (budgetLeft <= 0) {
        return makeResult({
          ok: false,
          verdict: 'ERROR',
          lensesApplied: lensSelection.lenses,
          error: `${roleLabel} vượt quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`,
        })
      }

      const runId = (typeof sharedJob?.runId === 'string' && sharedJob.runId) ? sharedJob.runId : `pa-${token()}`
      let activeChildId = (transientRetriesUsed === 0 && typeof sharedJob?.childId === 'string' && sharedJob.childId)
        ? sharedJob.childId
        : randomUUID()
      const allocatedChildIds = new Set([activeChildId])
      const subagentName = (typeof sharedJob?.name === 'string' && sharedJob.name)
        ? sharedJob.name
        : makeSubagentName('validator', subagentSlug)
      const ctrl = new AbortController()
      const childSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
      const attemptTimer = setTimeout(() => ctrl.abort(new Error(`${roleLabel} timed out`)), Math.max(1, budgetLeft))
      attemptTimer.unref?.()

      let usedRoute = candidateRoutes[0]
      let activation = null
      let softTimer = null
      let disposeLocalWrapUpCtx = null
      let localWrapUpText = ''
      const jobFields = {
        runId,
        childId: activeChildId,
        sessionId,
        name: subagentName,
        role: jobRole,
        mode: 'readonly',
        hasOutputSchema: true,
        outputSchema: activeOutputSchema,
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

      const advisorIsolationProfile = {
        role: jobRole,
        hasOutputSchema: true,
        outputSchema: activeOutputSchema,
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
      registerPendingChildIsolation?.(activeChildId, advisorIsolationProfile)
      trackMissionChild?.(job, plan)

      const startChild = async (route, childIdForAttempt) => {
        if (typeof dispatch === 'function') {
          return dispatch(ctx, { agent }, {
            role: 'validator',
            mode: 'readonly',
            route,
            prompt,
            name: subagentName,
            label: `Mission · ${jobRole}`,
            cwd: rootCwd,
            delivery: 'caller',
            outputSchema: activeOutputSchema,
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
          throw new Error(`Dịch vụ subagent không khả dụng để chạy ${roleLabel}.`)
        }
        return subagents.startActivation({
          provider: 'spawn',
          parent: agent,
          name: subagentName,
          label: `Mission · ${jobRole}`,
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
          outputSchema: activeOutputSchema,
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
              new Error(`Phiên Mission đã đóng hoặc thay đổi trong lúc chạy ${roleLabel}.`),
              { code: 'MISSION_SESSION_CHANGED' },
            )
          }
          if (routeIdx > 0) {
            const prevChildId = activeChildId
            clearPendingChildIsolation?.(prevChildId)
            disposeChildIsolation?.(prevChildId)
            activeChildId = randomUUID()
            allocatedChildIds.add(activeChildId)
            job.childId = activeChildId
            registerPendingChildIsolation?.(activeChildId, advisorIsolationProfile)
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
          throw lastRouteErr ?? new Error(`Không thể khởi chạy ${roleLabel} trên bất kỳ route nào.`)
        }

        if (activation.childId && activation.childId !== activeChildId) {
          allocatedChildIds.add(activation.childId)
          job.childId = activation.childId
          trackMissionChild?.(job, plan)
        }
        job.state = 'running'

        // Zero-steer invariant (ADR-0008): when running standalone without
        // controller's `setChildWrapUpNotice`, attach `mission:wrapup-notice`
        // directly to the child's SystemPrompt if available (never calling steer()).
        if (typeof svc?.setChildWrapUpNotice !== 'function') {
          const childAgent = activation?.agent ?? ctx?.get?.('agents')?.get?.(job.childId)
          let childSystemPrompt = null
          try {
            childSystemPrompt = childAgent?.ctx?.get?.('systemPrompt') ?? childAgent?.ctx?.systemPrompt ?? null
          } catch {
            childSystemPrompt = null
          }
          if (typeof childSystemPrompt?.context === 'function') {
            try {
              disposeLocalWrapUpCtx = childSystemPrompt.context({
                name: 'mission:wrapup-notice',
                order: 660,
                required: true,
                text: () => localWrapUpText,
              })
            } catch {
              disposeLocalWrapUpCtx = null
            }
          }
        }

        const modelLabel = usedRoute?.provider && usedRoute?.model ? poolTierModel(usedRoute) : null
        const budgetBeforeAwait = Math.max(1, remainingMs())
        // Passive, step-boundary wrap-up hint only (never a steer/inbox push).
        if (budgetBeforeAwait >= 45_000) {
          const softAtMs = Math.max(Math.floor(budgetBeforeAwait * 0.72), budgetBeforeAwait - 45_000)
          if (softAtMs > 0 && softAtMs < budgetBeforeAwait) {
            softTimer = setTimeout(() => {
              softTimer = null
              if (childSignal?.aborted || (job?.state !== 'running' && job?.state !== 'retrying') || !job?.childId) return
              const remSec = Math.max(1, Math.round((budgetBeforeAwait - softAtMs) / 1000))
              const noticeText = `[DSH Mission] Còn khoảng ${remSec}s trước timeout ${roleLabel}. `
                + 'Hãy DỪNG gọi thêm tool đọc file ngay và xuất kết quả `structured_output` dựa trên các phát hiện đã kiểm chứng.'
              localWrapUpText = noticeText
              svc?.setChildWrapUpNotice?.(job.childId, noticeText)
            }, softAtMs)
            softTimer.unref?.()
          }
        }

        const awaited = await awaitAdvisorWithBudget(activation.result, budgetBeforeAwait, childSignal, signal)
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
          await disposeChildBounded(activation, { graceMs: live.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS, subagents: ctx?.get?.('subagents'), childId: job.childId, logger: ctx?.logger })
          return makeResult({
            ok: false,
            verdict: 'ERROR',
            lensesApplied: lensSelection.lenses,
            childId: job.childId,
            modelLabel,
            error: `${roleLabel} bị hủy (aborted).`,
          })
        }

        if (awaited.timedOut) {
          job.state = 'timed_out'
          ctrl.abort()
          const subagents = ctx?.get?.('subagents')
          if (job.childId && typeof subagents?.interrupt === 'function') {
            try { subagents.interrupt(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
          }
          await disposeChildBounded(activation, { graceMs: live.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS, subagents: ctx?.get?.('subagents'), childId: job.childId, logger: ctx?.logger })
          return makeResult({
            ok: false,
            verdict: 'ERROR',
            lensesApplied: lensSelection.lenses,
            childId: job.childId,
            modelLabel,
            error: `${roleLabel} vượt quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`,
          })
        }

        const resValue = awaited.value
        job.state = 'completed'
        await disposeChildBounded(activation, { graceMs: live.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS, subagents: ctx?.get?.('subagents'), childId: job.childId, logger: ctx?.logger })

        const sum = summarize(resValue)
        if (sum.reason !== 'completed') {
          const capturedChildError = getTrackedChildError?.(runId, job.childId) ?? null
          if (!signal?.aborted
            && transientRetriesUsed < maxTransientRetries
            && isTransientAdvisorError([resValue, sum.text, capturedChildError])
            && remainingMs() > 0) {
            shouldRetryTransient = true
            retryLogMsg = `stopReason=${sum.reason}`
          } else {
            return makeResult({
              ok: false,
              verdict: 'ERROR',
              lensesApplied: lensSelection.lenses,
              childId: job.childId,
              modelLabel,
              error: clipText(`${roleLabel} dừng sớm (stopReason=${sum.reason})${sum.text ? `: ${sum.text}` : ''}`, 400),
            })
          }
        } else {
          const parsed = parsePlanAdvisorOutput(resValue)
          if (!parsed) {
            return makeResult({
              ok: false,
              verdict: 'ERROR',
              lensesApplied: lensSelection.lenses,
              childId: job.childId,
              modelLabel,
              error: `${roleLabel} trả về kết quả không khớp ${schemaMode === 'critic' ? 'PLAN_CRITIC_OUTPUT_SCHEMA' : 'ADVISORY_OUTPUT_SCHEMA'}.`,
            })
          }
          return makeResult({
            ...parsed,
            ok: true,
            lensesApplied: parsed.lensesApplied.length > 0 ? parsed.lensesApplied : lensSelection.lenses,
            sizingSignals,
            childId: job.childId,
            modelLabel,
            error: null,
          })
        }
      } catch (error) {
        job.state = 'error'
        const abortedByTimeout = ctrl.signal.aborted && !signal?.aborted
        ctrl.abort()
        if (activation) {
          await disposeChildBounded(activation, { graceMs: live.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS, subagents: ctx?.get?.('subagents'), childId: job.childId, logger: ctx?.logger })
        }
        const modelLabel = usedRoute?.provider && usedRoute?.model ? poolTierModel(usedRoute) : null
        if (!signal?.aborted
          && !abortedByTimeout
          && error?.code !== 'MISSION_SESSION_CHANGED'
          && transientRetriesUsed < maxTransientRetries
          && isTransientAdvisorError(error)
          && remainingMs() > 0) {
          shouldRetryTransient = true
          retryLogMsg = clipText(error?.message || String(error), 200)
        } else {
          const timedOutByTimer = abortedByTimeout || (!signal?.aborted && remainingMs() <= 0)
          return makeResult({
            ok: false,
            verdict: 'ERROR',
            lensesApplied: lensSelection.lenses,
            childId: job.childId,
            modelLabel,
            error: timedOutByTimer
              ? `${roleLabel} vượt quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`
              : clipText(error?.message || String(error), 400),
          })
        }
      } finally {
        clearTimeout(attemptTimer)
        if (softTimer) clearTimeout(softTimer)
        try { disposeLocalWrapUpCtx?.() } catch { /* best-effort */ }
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
          `Mission: ${roleLabel} gặp lỗi upstream tạm thời (${retryLogMsg}); thử lại (${transientRetriesUsed}/${maxTransientRetries}) sau ${delayMs}ms.`,
        )
        const slept = await cancellableAdvisorSleep(delayMs, signal)
        if (!slept || signal?.aborted) {
          untrackMissionChild?.(runId)
          return makeResult({
            ok: false,
            verdict: 'ERROR',
            lensesApplied: lensSelection.lenses,
            error: `${roleLabel} bị hủy trong lúc chờ thử lại (aborted).`,
          })
        }
        continue
      }
      break
    }

    return makeResult({
      ok: false,
      verdict: 'ERROR',
      lensesApplied: lensSelection.lenses,
      error: `${roleLabel} kết thúc không có kết quả.`,
    })
  } catch (error) {
    return makeResult({
      ok: false,
      verdict: 'ERROR',
      error: clipText(error?.message || String(error), 400),
    })
  }
}
