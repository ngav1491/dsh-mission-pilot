// Dual independent Validators (P1-2): Scrutiny (read-only code/diff audit) and
// User Testing (isolated black-box assertion checks).
//
// This module owns the validator-mode/kind resolution, the structured
// assertion-level output contract, the pure logic that combines validator
// outcomes into one round verdict, and the two-kind validation run chain
// (attempt reservation → Scrutiny → User Testing handoff → settlement).
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { makeSubagentName, MAX_DISPATCH_PROMPT_CHARS } from './dispatch.js'
import { MAX_REPORT_FILE_BYTES, assertReportPathContained } from './guard.js'
import {
  DEFAULT_MILESTONE_ID,
  assertionsFor,
  defaultValidationMilestoneId,
  clearValidationBudgetBlocked,
  ensureValidationBudget,
  markValidationBudgetBlocked,
  evaluateFinalAcceptance,
  isMilestoneRecordUnlocked,
  isMilestoneValidOnHead,
  isTaskResolved,
  milestoneOf,
  recordCumulativeValidation,
  recordMilestoneValidation,
  recordValidationBudgetRound,
  requiredAssertionsFor,
  reserveValidationAttempt,
  sortedMilestones,
  syncMilestoneStatuses,
  validateAssertionResults,
  validationBudgetKey,
  validationBudgetState,
} from './contract.js'
import { inspectGitRepo, inspectUnmergedWorktrees } from './worktree.js'
import {
  INTEGRATION_TASK_STATUS,
  ensureIntegrationNodeModules,
  inspectMissionIntegration,
  inspectUserTestingMutations,
  restoreUserTestingWorktree,
} from './integration.js'
import { formatRoute, validateLiveConfig } from './models.js'
import { buildValidatorPrompt } from './plan-review.js'
import { ensureLegacyMilestones } from './projection.js'
import {
  cancellableSleep,
  classifyTransientUpstreamError,
  computeTransientRetryDelayMs,
  extractErrorMessage,
  resolveTransientRetryConfig,
} from './worker-runner.js'
import { clipText, summarize, token } from './util.js'

const MAX_INLINE_REPORT_CHARS = 200_000
const SNAPSHOT_INLINE_THRESHOLD = 16_000
const MAX_DPROMPT = MAX_DISPATCH_PROMPT_CHARS

export const VALIDATOR_MODES = Object.freeze(['dual', 'single'])
export const VALIDATOR_KINDS = Object.freeze(['scrutiny', 'user_testing'])
export const VALIDATOR_REQUEST_KINDS = Object.freeze(['scrutiny', 'user_testing', 'both'])
export const VALIDATOR_VERDICTS = Object.freeze(['PASS', 'PASS_WITH_NOTES', 'RETRY'])
export const MAX_VALIDATION_HISTORY = 30
export const MAX_KNOWLEDGE_NOTES = 20
export const MAX_ADVERSARIAL_CHECKS = 20

export const VALIDATOR_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'PASS_WITH_NOTES', 'RETRY'] },
    summary: { type: 'string' },
    blockers: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
    assertion_results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['pass', 'fail', 'blocked'] },
          evidence: { type: 'string' },
        },
        required: ['id', 'status', 'evidence'],
        additionalProperties: false,
      },
    },
    adversarial_checks: { type: 'array', items: { type: 'string' } },
    knowledge_notes: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'summary', 'blockers', 'notes', 'assertion_results', 'adversarial_checks', 'knowledge_notes'],
  additionalProperties: false,
})

const ALLOWED_STRUCTURED_KEYS = new Set([
  'verdict', 'summary', 'blockers', 'notes', 'assertion_results', 'adversarial_checks', 'knowledge_notes',
])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function strings(value, max = 20, length = 2_000) {
  if (!Array.isArray(value)) return []
  return value
    .filter(item => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, max)
    .map(item => item.slice(0, length))
}

export function normalizeValidatorMode(raw) {
  return VALIDATOR_MODES.includes(raw) ? raw : 'dual'
}

/**
 * Resolve effective validator routes. Both validators inherit the single
 * Validator route unless an explicit override is configured.
 */
export function resolveValidatorRoutes(live) {
  const primary = live?.validator ?? live?.lead ?? null
  return {
    mode: normalizeValidatorMode(live?.validatorMode),
    scrutiny: live?.scrutinyValidator ?? primary,
    userTesting: live?.userTestingValidator ?? primary,
    primary,
    warnings: Array.isArray(live?.validatorIndependenceWarnings) ? live.validatorIndependenceWarnings : [],
  }
}

/** Map `validator_kind` (+ mode) to the ordered list of validator kinds to run. */
export function selectValidatorKinds(mode, requested) {
  const resolvedMode = normalizeValidatorMode(mode)
  if (resolvedMode === 'single') {
    if (requested === 'scrutiny' || requested === 'user_testing') return { kinds: [requested], mode: resolvedMode }
    if (requested === 'both') {
      return { kinds: ['scrutiny'], mode: resolvedMode, warning: 'validatorMode="single": chỉ chạy Scrutiny; user_testing bị bỏ qua.' }
    }
    return { kinds: ['scrutiny'], mode: resolvedMode }
  }
  if (requested === 'scrutiny') return { kinds: ['scrutiny'], mode: resolvedMode }
  if (requested === 'user_testing') return { kinds: ['user_testing'], mode: resolvedMode }
  return { kinds: ['scrutiny', 'user_testing'], mode: resolvedMode }
}

/** Structural parse of assertion-level evidence (contract validation happens in contract.js). */
export function parseAssertionResults(raw) {
  if (raw === undefined || raw === null) return { ok: true, results: [] }
  if (!Array.isArray(raw)) return { ok: false, error: 'assertion_results phải là một mảng.', results: [] }
  const results = []
  for (const item of raw) {
    if (!isPlainObject(item)) return { ok: false, error: 'assertion_results chứa phần tử không phải object.', results: [] }
    if (typeof item.id !== 'string' || !item.id.trim()) return { ok: false, error: 'assertion_results thiếu id.', results: [] }
    if (!['pass', 'fail', 'blocked'].includes(item.status)) {
      return { ok: false, error: `assertion "${item.id}" có status không hợp lệ.`, results: [] }
    }
    if (typeof item.evidence !== 'string' || !item.evidence.trim()) {
      return { ok: false, error: `assertion "${item.id}" thiếu evidence.`, results: [] }
    }
    results.push({ id: item.id.trim(), status: item.status, evidence: item.evidence.trim().slice(0, 4_000) })
  }
  return { ok: true, results }
}

/** Structural parse of the validator's structured output (backward compatible). */
export function parseStructuredValidatorResult(structured) {
  if (!isPlainObject(structured)) return null
  for (const key of Object.keys(structured)) {
    if (!ALLOWED_STRUCTURED_KEYS.has(key)) return null
  }
  if (typeof structured.verdict !== 'string' || !VALIDATOR_VERDICTS.includes(structured.verdict)) return null
  if (typeof structured.summary !== 'string') return null
  if (structured.blockers !== undefined) {
    if (!Array.isArray(structured.blockers) || !structured.blockers.every(item => typeof item === 'string')) return null
  }
  if (structured.notes !== undefined) {
    if (!Array.isArray(structured.notes) || !structured.notes.every(item => typeof item === 'string')) return null
  }
  const parsedAssertions = parseAssertionResults(structured.assertion_results)
  if (!parsedAssertions.ok) return null
  if (structured.adversarial_checks !== undefined) {
    if (!Array.isArray(structured.adversarial_checks) || !structured.adversarial_checks.every(item => typeof item === 'string')) return null
  }
  const adversarialChecks = structured.adversarial_checks === undefined
    ? []
    : strings(structured.adversarial_checks, MAX_ADVERSARIAL_CHECKS)
  const knowledgeNotes = structured.knowledge_notes === undefined ? [] : strings(structured.knowledge_notes, MAX_KNOWLEDGE_NOTES)
  if (structured.knowledge_notes !== undefined && !Array.isArray(structured.knowledge_notes)) return null
  return {
    verdict: structured.verdict,
    summary: structured.summary.trim(),
    blockers: strings(structured.blockers),
    notes: strings(structured.notes),
    assertionResults: parsedAssertions.results,
    adversarialChecks,
    knowledgeNotes,
  }
}

export function isPassingValidatorVerdict(verdict) {
  return verdict === 'PASS' || verdict === 'PASS_WITH_NOTES'
}

/**
 * Combine the validator kinds of one round into a single verdict.
 * `results` is keyed by kind: `{ scrutiny: { verdict, assertionResults }, … }`.
 */
export function combineValidatorResults({ mode = 'dual', kinds = [], results = {} } = {}) {
  const expected = Array.isArray(kinds) && kinds.length > 0 ? kinds : (normalizeValidatorMode(mode) === 'single' ? ['scrutiny'] : ['scrutiny', 'user_testing'])
  const errors = []
  let overall = 'PASS'
  for (const kind of expected) {
    const entry = results[kind]
    if (!entry) {
      errors.push(`Thiếu kết quả validator "${kind}".`)
      overall = 'ERROR'
      continue
    }
    if (entry.verdict === 'ERROR') {
      errors.push(`Validator "${kind}" trả lỗi/timeout.`)
      overall = 'ERROR'
    } else if (entry.verdict === 'RETRY') {
      if (overall !== 'ERROR') overall = 'RETRY'
    } else if (entry.verdict === 'PASS_WITH_NOTES' && overall === 'PASS') {
      overall = 'PASS_WITH_NOTES'
    }
  }
  return { verdict: overall, errors, kinds: expected }
}

/** Latest assertion status across recorded validator rounds. */
export function latestAssertionStatuses(plan) {
  const map = new Map()
  const records = isPlainObject(plan?.milestoneValidations) ? plan.milestoneValidations : {}
  for (const record of Object.values(records)) {
    for (const result of Array.isArray(record?.assertionResults) ? record.assertionResults : []) {
      map.set(result.id, result)
    }
  }
  if (isPlainObject(plan?.cumulativeValidation)) {
    for (const result of Array.isArray(plan.cumulativeValidation.assertionResults) ? plan.cumulativeValidation.assertionResults : []) {
      map.set(result.id, result)
    }
  }
  if (isPlainObject(plan?.lastValidation)) {
    for (const result of Array.isArray(plan.lastValidation.assertionResults) ? plan.lastValidation.assertionResults : []) {
      map.set(result.id, result)
    }
  }
  return map
}

export function assertionFailureList(plan, assertionIds = null) {
  const latest = latestAssertionStatuses(plan)
  const wanted = Array.isArray(assertionIds) && assertionIds.length > 0 ? new Set(assertionIds) : null
  const contract = Array.isArray(plan?.validationContract) ? plan.validationContract : []
  const out = []
  for (const assertion of contract) {
    if (wanted && !wanted.has(assertion.id)) continue
    const status = latest.get(assertion.id)?.status
    if (status === 'fail' || status === 'blocked') out.push({ id: assertion.id, status, description: assertion.description })
  }
  return out
}

/** Bounded validation history entry (last 30 kept by state/index). */
export function makeValidationHistoryEntry({
  kind,
  validatorKind = null,
  validatorName = null,
  childId = null,
  childIds = undefined,
  verdict,
  milestoneId = null,
  round = null,
  attempt = null,
  headSha = null,
  planHash = null,
  assertionResults = [],
  summary = '',
  at = Date.now(),
  startedAt = null,
  durationMs = null,
  route = null,
  stopReason = 'completed',
  reportName = null,
} = {}) {
  return {
    kind,
    validatorKind: validatorKind ?? kind ?? null,
    ...(typeof validatorName === 'string' && validatorName ? { validatorName } : {}),
    ...(typeof childId === 'string' && childId ? { childId } : {}),
    ...(childIds && typeof childIds === 'object' ? { childIds } : {}),
    verdict,
    milestoneId,
    round,
    attempt,
    headSha,
    planHash,
    stopReason,
    startedAt,
    durationMs,
    route,
    summary: String(summary ?? '').slice(0, 2_000),
    ...(typeof reportName === 'string' && reportName ? { reportName } : {}),
    assertionResults: Array.isArray(assertionResults) ? assertionResults.slice(0, 256) : [],
    at,
  }
}

export function appendValidationHistory(plan, entry) {
  if (!isPlainObject(plan)) return []
  if (!Array.isArray(plan.validationHistory)) plan.validationHistory = []
  plan.validationHistory.push(entry)
  if (plan.validationHistory.length > MAX_VALIDATION_HISTORY) {
    plan.validationHistory = plan.validationHistory.slice(-MAX_VALIDATION_HISTORY)
  }
  return plan.validationHistory
}

export function summarizeAssertionResults(results) {
  const list = Array.isArray(results) ? results : []
  const summary = { pass: 0, fail: 0, blocked: 0, total: list.length }
  for (const item of list) {
    if (item?.status === 'pass') summary.pass++
    else if (item?.status === 'fail') summary.fail++
    else if (item?.status === 'blocked') summary.blocked++
  }
  return summary
}

// ---------------------------------------------------------------------------
// Validator output parsing (strict, fail-closed)
// ---------------------------------------------------------------------------

function stripLightMarkdown(line) {
  let current = String(line ?? '').trim()
  for (let i = 0; i < 6; i++) {
    const prev = current
    current = current.replace(/^(?:>\s*|[-*]\s+)+/, '').trim()
    if (current.length >= 4 && current.startsWith('**') && current.endsWith('**')) {
      current = current.slice(2, -2).trim()
    } else if (current.length >= 4 && current.startsWith('__') && current.endsWith('__')) {
      current = current.slice(2, -2).trim()
    } else if (current.length >= 2 && current.startsWith('`') && current.endsWith('`')) {
      current = current.slice(1, -1).trim()
    }
    if (current === prev) break
  }
  return current
}

const STRICT_VERDICT_LINE_RE = /^MISSION_VERDICT:[ \t]*(PASS_WITH_NOTES|PASS|RETRY)$/
const ANY_VERDICT_PREFIX_RE = /^MISSION_VERDICT\s*:/i

/**
 * Strict fallback verdict parser for Validator plain-text output (BUG-P0-01).
 * - Fails closed to `'ERROR'` when `stopReason !== 'completed'`.
 * - Trims trailing blank lines; requires the LAST non-empty line (after stripping
 *   light surrounding markdown `**...**`, `__...__`, `` `...` ``, leading `> ` / `- `)
 *   to match `/^MISSION_VERDICT:[ \t]*(PASS_WITH_NOTES|PASS|RETRY)$/`.
 * - Requires total verdict lines across the text === 1 (`>=2`, mid-body only,
 *   newline after `:`, or malformed verdict line -> `'ERROR'`; `0` -> `'RETRY'`).
 */
export function parseValidatorVerdict(text, stopReason = 'completed') {
  if (stopReason !== 'completed') return 'ERROR'
  const lines = String(text ?? '').split(/\r?\n/)
  while (lines.length > 0 && lines.at(-1).trim() === '') {
    lines.pop()
  }
  if (lines.length === 0) return 'RETRY'

  const lastIndex = lines.length - 1
  let validVerdictCount = 0
  let lastLineVerdict = null

  for (let i = 0; i <= lastIndex; i++) {
    const cleaned = stripLightMarkdown(lines[i])
    if (!ANY_VERDICT_PREFIX_RE.test(cleaned)) continue
    const match = STRICT_VERDICT_LINE_RE.exec(cleaned)
    if (!match) {
      // Malformed verdict line (e.g. newline after `:`, lowercase, unknown token, trailing text).
      return 'ERROR'
    }
    validVerdictCount++
    if (i === lastIndex) lastLineVerdict = match[1]
  }

  if (validVerdictCount === 0) return 'RETRY'
  if (validVerdictCount >= 2) return 'ERROR'
  if (lastLineVerdict === null) return 'ERROR'
  return lastLineVerdict
}

function parseStructuredFromText(fullText) {
  const trimmed = String(fullText ?? '').trim()
  if (!trimmed) return null
  const tryParse = raw => {
    try {
      return parseStructuredValidatorResult(JSON.parse(raw))
    } catch {
      return null
    }
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const direct = tryParse(trimmed)
    if (direct) return direct
  }
  const fenceRe = /```(?:json\b)?\s*([\s\S]*?)```/gi
  const matches = [...trimmed.matchAll(fenceRe)]
  for (let i = matches.length - 1; i >= 0; i--) {
    const parsed = tryParse(matches[i][1].trim())
    if (parsed) return parsed
  }
  return null
}

export function extractValidatorOutcome(res) {
  const sum = summarize(res)
  if (sum.reason !== 'completed') {
    return {
      sum,
      verdict: 'ERROR',
      structured: null,
      summaryText: sum.text,
      blockers: [],
      notes: [],
      assertionResults: [],
      adversarialChecks: [],
      knowledgeNotes: [],
    }
  }
  const structured = res?.structured != null
    ? parseStructuredValidatorResult(res.structured)
    : parseStructuredFromText(sum.fullText)
  if (structured) {
    const parts = []
    if (structured.summary) parts.push(structured.summary)
    if (structured.blockers.length > 0) {
      parts.push(`Blockers:\n${structured.blockers.map(b => `- ${b}`).join('\n')}`)
    }
    if (structured.notes.length > 0) {
      parts.push(`Notes:\n${structured.notes.map(n => `- ${n}`).join('\n')}`)
    }
    const summaryText = clipText(parts.join('\n\n') || sum.text, 2000)
    return {
      sum: { ...sum, text: summaryText },
      verdict: structured.verdict,
      structured,
      summaryText,
      blockers: structured.blockers,
      notes: structured.notes,
      assertionResults: structured.assertionResults,
      adversarialChecks: structured.adversarialChecks,
      knowledgeNotes: structured.knowledgeNotes,
    }
  }
  const verdict = parseValidatorVerdict(sum.fullText, sum.reason)
  return {
    sum,
    verdict,
    structured: null,
    summaryText: sum.text,
    blockers: [],
    notes: [],
    assertionResults: [],
    adversarialChecks: [],
    knowledgeNotes: [],
  }
}

function readReportFileSingleFd(rawReportPath) {
  let fd
  try {
    fd = openSync(rawReportPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    const st = fstatSync(fd)
    if (!st.isFile()) {
      throw new Error(`report_path "${rawReportPath}" không phải tệp thường.`)
    }
    if (st.size === 0) {
      throw new Error(`Tệp báo cáo tại "${rawReportPath}" đang rỗng.`)
    }
    if (st.size > MAX_REPORT_FILE_BYTES) {
      throw new Error(`Tệp báo cáo tại "${rawReportPath}" vượt quá giới hạn ${Math.round(MAX_REPORT_FILE_BYTES / 1024)} KB.`)
    }
    const buf = readFileSync(fd)
    if (buf.byteLength === 0) {
      throw new Error(`Tệp báo cáo tại "${rawReportPath}" đang rỗng.`)
    }
    if (buf.byteLength > MAX_REPORT_FILE_BYTES) {
      throw new Error(`Tệp báo cáo tại "${rawReportPath}" vượt quá giới hạn ${Math.round(MAX_REPORT_FILE_BYTES / 1024)} KB.`)
    }
    return buf.toString('utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`Không tìm thấy tệp báo cáo tại report_path "${rawReportPath}".`)
    }
    if (error?.code === 'EISDIR') {
      throw new Error(`report_path "${rawReportPath}" không phải tệp thường.`)
    }
    if (error?.code === 'ELOOP') {
      throw new Error(`report_path "${rawReportPath}" là symlink; Mission từ chối đi theo symlink.`)
    }
    throw error
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore fd close errors */ }
    }
  }
}

export const VALIDATOR_RUNNER_PORT_KEYS = Object.freeze([
  'ctx',
  'config',
  'now',
  'store',
  'rootIsLive',
  'cwdOf',
  'withPlanLock',
  'getPlan',
  'safeConfigSnapshot',
  'usable',
  'isCurrentPlan',
  'persist',
  'artifactsFor',
  'syncMissionArtifacts',
  'ensureTeamsEnabled',
  'syncGoalDisarm',
  'purgeQueuedMissionWakes',
  'recordRecentJob',
  'requireGuardForReadonly',
  'trackReadonlyChild',
  'untrackReadonlyChild',
  'trackMissionChild',
  'untrackMissionChild',
  'registerPendingChildIsolation',
  'clearPendingChildIsolation',
  'disposeChildIsolation',
  'syncRepoMirrorForPlan',
  'armJobDeadline',
  'finish',
  'enqueueLeadWake',
  'dispatch',
  'defaultMaxValidationRounds',
  'isClosed',
  'onBudgetExhausted',
  'effectiveConfigFor',
  'getTrackedChildError',
  'isFsInspectActiveFor',
  'stopJob',
  'transientRetryOptions',
])
// Narrow port contract (ADR-0011): freeze the exact keys above so
// renaming a port field breaks loudly in tests instead of silently.

/**
 * Create the dual-kind validator run chain. `plan.validatingStarting` is held
 * true across the Scrutiny → User Testing handoff and released on every exit
 * path (PASS/RETRY/ERROR/timeout/rescue).
 */
export function createValidatorRunner(svc) {
  const {
    ctx,
    config,
    now,
    store,
    rootIsLive,
    cwdOf,
    withPlanLock,
    getPlan,
    safeConfigSnapshot,
    usable,
    isCurrentPlan,
    persist,
    artifactsFor,
    syncMissionArtifacts,
    ensureTeamsEnabled,
    syncGoalDisarm,
    purgeQueuedMissionWakes,
    recordRecentJob,
    requireGuardForReadonly,
    trackReadonlyChild,
    untrackReadonlyChild,
    trackMissionChild,
    untrackMissionChild,
    registerPendingChildIsolation,
    clearPendingChildIsolation,
    disposeChildIsolation,
    syncRepoMirrorForPlan,
    armJobDeadline,
    finish,
    enqueueLeadWake,
    dispatch,
    defaultMaxValidationRounds,
    isClosed,
    onBudgetExhausted,
  } = svc

  const notifyBudgetExhausted = (targetPlan, reason, targetAgent) => {
    if (typeof onBudgetExhausted !== 'function') return
    try {
      onBudgetExhausted(targetPlan, reason, targetAgent)
    } catch (error) {
      ctx?.logger?.warn?.(`Mission: lỗi callback onBudgetExhausted: ${error?.message || String(error)}`)
    }
  }

  async function runValidator(agent, {
    candidateReport,
    reportPath,
    focusAreas,
    allowUnmerged = false,
    milestoneId = null,
    validatorKind = null,
  } = {}, signal) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được gọi Validator.')
    const sessionId = agent.session.id
    let plan
    let startGen
    let roundsUsed
    let maxRounds
    let targetMilestoneId = null
    let explicitMilestoneId = null
    let requestedCumulative = false
    let isCumulativeRound = false
    let live = null
    let kindPlan = null
    let attemptAtStart = null
    let budgetKey = null
    let budgetState = null
    let validationTarget = null
    let validatorCwd = null
    let integrationWorktree = null
    let snapshotPath = null
    let snapshotSha256 = null
    let cycleAtStart = null
    let nextRound = null
    let round = null

    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      ensureLegacyMilestones(plan)
      if (!plan || !plan.approved) throw new Error('Kế hoạch Mission chưa được duyệt.')
      if (plan.phase === 'completed') throw new Error('Mission này đã đóng.')
      if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')
      if (plan.completing) throw new Error('Mission đang trong quá trình đóng (seal).')
      const stoppingUnconfirmed = [...plan.jobs].filter(job => job.state === 'stopping-unconfirmed')
      if (stoppingUnconfirmed.length > 0) {
        const names = stoppingUnconfirmed.map(j => j.name).join(', ')
        throw new Error(
          `Không thể chạy Validator vì còn ${stoppingUnconfirmed.length} tác vụ ở trạng thái stopping-unconfirmed (${names}). `
          + 'Hãy dùng `/mission rescue` để giải cứu/giải phóng tác vụ treo hoặc `/mission clear --force` để tách phiên (giữ nguyên worktree).',
        )
      }
      if (plan.validatingStarting || [...plan.jobs].some(job => job.role === 'validator')) {
        throw new Error('Validator đang được khởi tạo/chạy; không thể gọi đồng thời.')
      }
      if (plan.jobs.size > 0 || plan.dispatchingTasks.size > 0) {
        const names = [...plan.jobs].map(j => j.name).join(', ')
        const total = plan.jobs.size + plan.dispatchingTasks.size
        throw new Error(`Không thể chạy Validator khi vẫn còn ${total} tác vụ đang chạy (${names || [...plan.dispatchingTasks].join(', ')}). Hãy đợi tất cả Worker hoàn tất trước.`)
      }
      roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? 0
      maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds

      const milestones = sortedMilestones(plan)
      if (milestones.length === 0) throw new Error('Mission chưa có milestone nào; hãy lập kế hoạch lại.')
      const taskById = new Map((plan.tasks ?? []).map(task => [task.id, task]))
      if (milestoneId !== null && milestoneId !== undefined && String(milestoneId).trim() !== '') {
        const requested = String(milestoneId).trim()
        if (!milestones.some(m => m.id === requested)) {
          throw new Error(`Milestone "${requested}" không tồn tại trong kế hoạch Mission.`)
        }
        explicitMilestoneId = requested
        targetMilestoneId = requested
      } else {
        targetMilestoneId = defaultValidationMilestoneId(plan)
        if (!targetMilestoneId) {
          const allTasks = plan.tasks ?? []
          const allTasksDone = allTasks.length > 0 && allTasks.every(task => isTaskResolved(task, taskById))
          const allMilestonesUnlocked = milestones.every(m => isMilestoneRecordUnlocked(plan.milestoneValidations?.[m.id]))
          if (!allTasksDone || !allMilestonesUnlocked) {
            throw new Error(
              'Không còn milestone nào sẵn sàng kiểm định: mọi milestone đã validated hoặc milestone kế tiếp chưa hoàn tất task. '
              + 'Hãy dispatch/hoàn tất task của milestone hiện tại, hoặc gọi mission_complete nếu tất cả đã validated.',
            )
          }
          requestedCumulative = true
          if (milestones.length === 1) targetMilestoneId = milestones[0].id
        }
      }
      if (targetMilestoneId) {
        const targetTasks = (plan.tasks ?? []).filter(task => (task.milestoneId ?? DEFAULT_MILESTONE_ID) === targetMilestoneId)
        if (targetTasks.length === 0) throw new Error(`Milestone ${targetMilestoneId} không có task nào để kiểm định.`)
        const incomplete = targetTasks.filter(task => !isTaskResolved(task, taskById))
        if (incomplete.length > 0) {
          throw new Error(`Chưa thể kiểm định milestone ${targetMilestoneId}: còn ${incomplete.length} task chưa hoàn tất (${incomplete.map(t => `${t.id}:${t.status}`).join(', ')}).`)
        }
      }
      // Budget gate runs against the concrete target so a per-milestone allowance
      // never borrows rounds from a milestone that already validated.
      ensureValidationBudget(plan, { maxRounds, now })
      budgetKey = validationBudgetKey({
        scope: plan.validationBudget?.scope,
        milestoneId: targetMilestoneId,
        cumulative: requestedCumulative || !targetMilestoneId,
      })
      budgetState = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds })
      if (budgetState.exhausted) {
        markValidationBudgetBlocked(plan, budgetKey, { defaultMax: maxRounds })
        const scopeLabel = budgetState.scope === 'milestone'
          ? `milestone ${targetMilestoneId ?? '(final validation)'}`
          : 'toàn Mission'
        const reason =
          `Đã dùng hết ngân sách kiểm định cho ${scopeLabel}: ${Math.max(budgetState.attempts, budgetState.rounds)}/${budgetState.max} lượt `
          + `(roundsUsed=${budgetState.rounds}, attemptsRun=${budgetState.attempts}). `
          + 'Mọi verdict ERROR/timeout đều tính vào trần này. Hãy gọi mission_complete ngay để hiển thị thẻ quyết định cho người dùng chọn "Chấp nhận & Đóng Mission (kèm cảnh báo)" hoặc "Chạy thêm 1 vòng kiểm định".'
        notifyBudgetExhausted(plan, reason, agent)
        throw new Error(reason)
      }
      plan.validatingStarting = true
      startGen = plan.generation
      cycleAtStart = plan.validationCycle
    })

    try {
      const inlineReport = typeof candidateReport === 'string' ? candidateReport.trim() : ''
      const rawReportPath = typeof reportPath === 'string' ? reportPath.trim() : ''
      if (!inlineReport && !rawReportPath) {
        throw new Error('Cần truyền candidate_report hoặc report_path (đường dẫn tuyệt đối tới tệp báo cáo ứng viên) để Validator kiểm định.')
      }
      if (inlineReport.length > MAX_INLINE_REPORT_CHARS) {
        throw new Error(`candidate_report vượt quá giới hạn ${MAX_INLINE_REPORT_CHARS.toLocaleString('vi-VN')} ký tự; hãy ghi ra tệp và truyền qua report_path.`)
      }

      let fileContent = ''
      let safeReportPath = ''
      if (rawReportPath) {
        const rootCwd = cwdOf(agent)
        const sessionArtifacts = artifactsFor(sessionId)
        safeReportPath = assertReportPathContained(rawReportPath, {
          rootCwd,
          reportsDir: store.reportsDir,
          reportsDirs: [store.reportsDir, sessionArtifacts?.reportsDir].filter(Boolean),
          maxBytes: MAX_REPORT_FILE_BYTES,
        })
        fileContent = readReportFileSingleFd(safeReportPath)
        if (!fileContent.trim()) {
          throw new Error(`Tệp báo cáo tại "${rawReportPath}" chỉ chứa khoảng trắng.`)
        }
      }

      const cfg = safeConfigSnapshot(agent)
      await ensureTeamsEnabled(agent, signal, { autoEnableTeams: cfg.autoEnableTeams })
      if (!usable(agent, plan, signal) || plan.generation !== startGen) {
        throw new Error('Mission đã đóng hoặc tạm dừng trước khi khởi chạy Validator.')
      }
      const effectiveCfg = typeof svc.effectiveConfigFor === 'function' ? svc.effectiveConfigFor(agent) : config
      live = await validateLiveConfig(ctx, effectiveCfg, agent, signal)
      if (!usable(agent, plan, signal) || plan.generation !== startGen) {
        throw new Error('Mission đã đóng hoặc tạm dừng trước khi khởi chạy Validator.')
      }
      const routes = resolveValidatorRoutes(live)
      const selected = selectValidatorKinds(routes.mode, validatorKind)
      if (selected.warning) ctx.logger?.warn?.(`Mission: ${selected.warning}`)
      kindPlan = {
        mode: routes.mode,
        requested: validatorKind ?? (routes.mode === 'dual' ? 'both' : 'single'),
        kinds: selected.kinds,
        routes: {
          scrutiny: routes.scrutiny,
          user_testing: routes.userTesting,
        },
      }
      plan.validationMode = routes.mode

      const rootCwd = cwdOf(agent)
      if (!isAbsolute(rootCwd ?? '')) throw new Error('Không xác định được thư mục làm việc của Lead.')
      requireGuardForReadonly('Validator chế độ chỉ đọc')

      // P0-1/P0-6: prefer the integrated tree when every completed worktree task
      // is integrated (or already merged into Lead HEAD).
      let unmergedWorktrees = []
      validatorCwd = rootCwd
      const completedWorktreeTasks = (plan.tasks ?? []).filter(
        t => t.mode === 'worktree'
          && t.status === 'completed'
          && !t.supersededBy
          && t.integrationStatus !== INTEGRATION_TASK_STATUS.superseded,
      )
      if (completedWorktreeTasks.length > 0) {
        const entries = completedWorktreeTasks.map(t => ({
          taskId: t.id,
          branch: t.gitSummary?.branch ?? t.branch ?? plan.worktrees?.[t.id]?.branch ?? null,
          headSha: t.gitSummary?.head ?? null,
          baseHead: plan.worktrees?.[t.id]?.baseHead ?? t.gitSummary?.baseHead ?? null,
          worktreePath: plan.worktrees?.[t.id]?.worktreeTop ?? t.worktree ?? null,
          integrationStatus: t.integrationStatus ?? null,
        }))
        if (plan.integration?.worktreePath) {
          const integrationCheck = await inspectMissionIntegration({
            repoRoot: rootCwd,
            integration: plan.integration,
            entries,
          })
          if (!usable(agent, plan, signal) || plan.generation !== startGen) {
            throw new Error('Mission đã đóng hoặc tạm dừng trong lúc kiểm tra integration worktree.')
          }
          if (!integrationCheck.ok) {
            if (!allowUnmerged) {
              const detail = integrationCheck.blocked
                .map(u => `- ${u.taskId} (${u.branch ?? 'detached'} @ ${u.worktreePath}): ${u.reason}`)
                .join('\n')
              throw new Error(
                `Chưa thể chạy Validator vì còn ${integrationCheck.blocked.length} worktree chưa được tích hợp sạch vào integration branch/HEAD của Lead:\n${detail}\n`
                + 'Hãy gọi mission_integrate để gộp sạch (hoặc merge vào nhánh Lead), rồi chạy lại; chỉ truyền allow_unmerged: true nếu muốn Validator kiểm định chẩn đoán trên các nhánh chưa gộp.',
              )
            }
            unmergedWorktrees = integrationCheck.blocked
          } else {
            validatorCwd = plan.integration.worktreePath
            integrationWorktree = plan.integration.worktreePath
            validationTarget = {
              headSha: integrationCheck.integrationHead,
              worktreePath: plan.integration.worktreePath,
              source: 'integration',
              gitState: 'ready',
            }
          }
        } else if (Object.keys(plan.worktrees ?? {}).length > 0) {
          const activeWorktrees = {}
          for (const [tid, wt] of Object.entries(plan.worktrees ?? {})) {
            const matched = (plan.tasks ?? []).find(t => t.id === tid)
            if (matched && (matched.supersededBy || matched.integrationStatus === INTEGRATION_TASK_STATUS.superseded)) continue
            activeWorktrees[tid] = wt
          }
          const mergeCheck = Object.keys(activeWorktrees).length > 0
            ? await inspectUnmergedWorktrees(rootCwd, activeWorktrees)
            : { ok: true, unmerged: [] }
          if (!usable(agent, plan, signal) || plan.generation !== startGen) {
            throw new Error('Mission đã đóng hoặc tạm dừng trong lúc kiểm tra worktree chưa gộp.')
          }
          if (!mergeCheck.ok) {
            if (!allowUnmerged) {
              const detail = mergeCheck.unmerged
                .map(u => `- ${u.taskId} (${u.branch ?? 'detached'} @ ${u.worktreePath}): ${u.reason}`)
                .join('\n')
              throw new Error(
                `Chưa thể chạy Validator vì còn ${mergeCheck.unmerged.length} worktree chưa được gộp sạch vào HEAD của Lead:\n${detail}\n`
                + 'Hãy gọi mission_integrate hoặc merge/tích hợp sạch vào nhánh Lead trước, hoặc truyền allow_unmerged: true nếu muốn Validator kiểm định trực tiếp trên các nhánh chưa gộp.',
              )
            }
            unmergedWorktrees = mergeCheck.unmerged
          }
        }
      }
      if (!validationTarget) {
        const repoAtValidation = await inspectGitRepo(rootCwd)
        validationTarget = {
          headSha: repoAtValidation.isGitRepo && !repoAtValidation.isBare ? repoAtValidation.head : null,
          worktreePath: rootCwd,
          source: 'lead',
          gitState: repoAtValidation.gitState ?? (repoAtValidation.isGitRepo && !repoAtValidation.isBare && repoAtValidation.head ? 'ready' : 'no_git'),
        }
      }
      const isGitReady = validationTarget.source === 'integration' || validationTarget.gitState === 'ready'
      const fsInspectActive = Boolean(svc.isFsInspectActiveFor?.(agent))
      const integrationPromptContext = validationTarget.source === 'integration'
        ? {
          branch: plan.integration.branch,
          headSha: validationTarget.headSha,
          worktreePath: validationTarget.worktreePath,
        }
        : null

      const milestonesAtRun = sortedMilestones(plan)
      const taskByIdAtRun = new Map((plan.tasks ?? []).map(task => [task.id, task]))
      const allMissionTasksCompleted = (plan.tasks ?? []).length > 0
        && (plan.tasks ?? []).every(task => isTaskResolved(task, taskByIdAtRun))
      const otherMilestonesUnlocked = milestonesAtRun.every(m =>
        m.id === targetMilestoneId || isMilestoneRecordUnlocked(plan.milestoneValidations?.[m.id]))
      const anyOtherMilestoneStale = milestonesAtRun.some(m =>
        m.id !== targetMilestoneId
        && !isMilestoneValidOnHead(plan, m.id, {
          headSha: validationTarget.headSha ?? null,
          planHash: plan.planHash ?? null,
        }))
      isCumulativeRound = requestedCumulative
        || (allMissionTasksCompleted
          && otherMilestonesUnlocked
          && (!explicitMilestoneId
            || explicitMilestoneId === milestonesAtRun.at(-1)?.id
            || !isMilestoneRecordUnlocked(plan.milestoneValidations?.[targetMilestoneId]))
          && anyOtherMilestoneStale)

      if (!allowUnmerged && !plan.lastValidationDiagnostic) {
        if (isCumulativeRound) {
          const alreadyValid = plan.validatedCycle === cycleAtStart
            && evaluateFinalAcceptance(plan, {
              headSha: validationTarget.headSha ?? null,
              planHash: plan.planHash ?? null,
            }).ok
          if (alreadyValid) {
            throw new Error(
              `Mission đã được cả hai validator xác nhận trên HEAD hiện tại (${String(validationTarget.headSha ?? 'workspace').slice(0, 12)}); `
              + 'không cần chạy lại — hãy gọi mission_complete.',
            )
          }
        } else if (targetMilestoneId) {
          const finalSingleStep = allMissionTasksCompleted && otherMilestonesUnlocked
          const alreadyValid = (!finalSingleStep || plan.validatedCycle === cycleAtStart)
            && isMilestoneValidOnHead(plan, targetMilestoneId, {
              headSha: validationTarget.headSha ?? null,
              planHash: plan.planHash ?? null,
            })
          if (alreadyValid) {
            throw new Error(
              `Milestone ${targetMilestoneId} đã được cả hai validator xác nhận trên HEAD hiện tại (${String(validationTarget.headSha ?? 'workspace').slice(0, 12)}); `
              + 'không cần chạy lại.',
            )
          }
        }
      }

      // P0-5: reserve exactly ONE attempt per `mission_validate` round. Both
      // Scrutiny and User Testing run inside that attempt, so the budget still
      // means N full dual rounds before escalation. Reservation is per budget
      // bucket (milestone or mission, depending on `validationBudgetScope`).
      await withPlanLock(sessionId, async () => {
        if (isClosed() || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen
          || plan.phase === 'completed' || plan.paused) {
          throw new Error('Mission đã đóng hoặc tạm dừng trước khi đặt trước lượt kiểm định.')
        }
        const reserved = reserveValidationAttempt(plan, budgetKey, { defaultMax: maxRounds })
        if (!reserved.ok) {
          markValidationBudgetBlocked(plan, budgetKey, { defaultMax: maxRounds })
          budgetState = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds })
          const reason =
            `Đã dùng hết ngân sách kiểm định ${budgetState.scope === 'milestone' ? `của ${budgetKey === '__final__' ? 'vòng nghiệm thu cuối' : budgetKey}` : 'toàn Mission'} `
            + `${Math.max(reserved.attempts, reserved.rounds)}/${reserved.max} lượt; không thể khởi chạy thêm Validator. `
            + 'Hãy gọi mission_complete để mở thẻ quyết định của người dùng.'
          notifyBudgetExhausted(plan, reason, agent)
          throw new Error(reason)
        }
        clearValidationBudgetBlocked(plan, { defaultMax: maxRounds })
        const currentRounds = plan.roundsUsed ?? plan.validationAttempts ?? 0
        plan.attemptsRun = Math.max(plan.attemptsRun ?? currentRounds, currentRounds) + 1
        attemptAtStart = plan.attemptsRun
        budgetState = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds })
        plan.lastValidationDiagnostic = Boolean(allowUnmerged)
        await persist(agent, plan)
      })
      roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? roundsUsed
      nextRound = roundsUsed + 1

      const runId = `val-${token()}`
      if (rawReportPath) {
        const snap = store.writeReportSnapshot(sessionId, {
          runId,
          round: nextRound,
          sourcePath: safeReportPath,
        }, fileContent)
        snapshotPath = snap.path
        snapshotSha256 = snap.sha256
      } else if (inlineReport.length > SNAPSHOT_INLINE_THRESHOLD) {
        const snap = store.writeReportSnapshot(sessionId, {
          runId,
          round: nextRound,
        }, inlineReport)
        snapshotPath = snap.path
        snapshotSha256 = snap.sha256
      }
      let candidateSnapshotName = null
      if (snapshotPath) {
        try {
          const mirrored = artifactsFor(sessionId)?.mirrorReport({ kind: 'candidate', runId, sourcePath: snapshotPath })
          candidateSnapshotName = mirrored ? String(mirrored).split(/[\\/]/u).pop() : null
        } catch { /* best-effort */ }
      }

      const assertionScopeMilestoneId = isCumulativeRound ? null : targetMilestoneId
      const milestone = targetMilestoneId ? milestoneOf(plan, targetMilestoneId) : null
      const contractAssertions = requiredAssertionsFor(plan, { milestoneId: assertionScopeMilestoneId })
      const sameModelAsWorker = Boolean(live.validatorSameAsWorker)
      const basePrompt = buildValidatorPrompt(
        plan,
        {
          inlineReport: snapshotPath && !rawReportPath && inlineReport.length > SNAPSHOT_INLINE_THRESHOLD
            ? clipText(inlineReport, 6_000)
            : inlineReport,
          snapshotPath,
          sourceReportPath: safeReportPath,
          fileExcerpt: !inlineReport && fileContent ? clipText(fileContent, 6_000) : '',
          unmergedWorktrees,
          integration: integrationPromptContext,
          isGitReady,
          fsInspectActive,
          validatorSameAsWorker: sameModelAsWorker,
          deepPlanning: Boolean(plan.deepPlanning),
        },
        focusAreas,
      )

      const artifactsDir = plan.artifactsDir ?? artifactsFor(sessionId)?.dir ?? null
      const minAdversarialChecks = sameModelAsWorker ? 2 : 1
      const buildKindPrompt = kind => {
        const assertions = contractAssertions.filter(assertion =>
          assertion.verifier === kind || assertion.verifier === 'both')
        const assertionScopeLabel = isCumulativeRound
          ? `cumulative final validation across ${milestonesAtRun.map(m => m.id).join(', ')}`
          : `milestone ${targetMilestoneId} — ${milestone?.title ?? ''}`
        const assertionBlock = assertions.length > 0
          ? [
            '',
            `ASSERTION EVIDENCE REQUIRED FOR ${kind.toUpperCase()} (${assertionScopeLabel}):`,
            ...assertions.map(assertion =>
              `- \`${assertion.id}\`${assertion.required !== false ? ' [required]' : ''}${assertion.synthesized === true ? ' [auto-baseline]' : ''}: ${assertion.description}`
              + `${assertion.verifyHint ? `\n  verify hint: ${assertion.verifyHint}` : ''}`),
            'Return `assertion_results` = [{ id, status: "pass" | "fail" | "blocked", evidence }] with concrete observed evidence (file:line, command, exit code/output) for every required assertion. Missing/duplicate/unknown IDs, empty or tautological evidence (such as "ok"/"pass" or echoing the assertion description), or any required fail/blocked assertion under a passing verdict are rejected fail-closed.',
          ].join('\n')
          : '\nThis mission/milestone declares no assertions for this validator; return `assertion_results: []` and still record concrete verification evidence in summary and `adversarial_checks`.'
        const fsToolsLabel = fsInspectActive
          ? '`mission_fs_inspect`, `read`, `glob`, `grep`'
          : '`read`, `glob`, `grep` (only `{ pattern, path?, include? }`)'
        const fsCheatLine = fsInspectActive
          ? '- `mission_fs_inspect` syntax (always use `path`, NEVER `file_path`): `{"op":"list","path":"src"}` | `{"op":"glob","pattern":"**/*.js","path":"src"}` | `{"op":"grep","pattern":"foo","path":"src","include":"*.js"}` (`include` = single positive glob, no `!`/comma) | `{"op":"read","path":"src/index.js","offset":1,"limit":200}`.'
          : null
        const shellLabel = process.platform === 'win32' ? '`pwsh`' : '`bash`'
        const strictIndependenceLine = sameModelAsWorker
          ? `- [INDEPENDENCE WARNING — STRICT FALSIFICATION] Same model as Worker detected: you MUST record at least ${minAdversarialChecks} independent falsification checks in \`adversarial_checks[]\`.`
          : `- Populate \`adversarial_checks[]\` with at least ${minAdversarialChecks} concrete falsification hypothesis/check you actively tried to disprove.`
        let kindBlock
        if (kind === 'scrutiny') {
          kindBlock = (integrationWorktree || isGitReady)
            ? [
              '',
              'SCRUTINY VALIDATOR (adversarial read-only code/diff audit):',
              '- You are the independent code-quality and contract-coverage reviewer. Actively attempt to falsify the candidate report rather than rubber-stamping Worker/Lead claims.',
              `- You may read the mission artifacts directory and the integrated worktree using ${fsToolsLabel}, and \`mission_git_inspect\` (for \`git status\`/\`log\`/\`diff\`/\`show\`/\`changed_files\`). Shell (${shellLabel}) and file mutations are blocked.`,
              ...(fsCheatLine ? [fsCheatLine] : []),
              '- MANDATORY ADVERSARIAL FALSIFICATION CHECKLIST:',
              '  1. Diff Integrity Audit: inspect `git diff` via `mission_git_inspect` for deleted, `.skip`/`.todo`, or weakened tests; loosened constants/timeouts/thresholds masking bugs; mocked/stubbed real logic; or swallowed exceptions (`catch {}`).',
              '  2. Contract & Caller Cross-Check: verify cross-task interface contracts, exported signatures, and ALL callers/tests across the repository — do not read only the files listed by the Worker.',
              '  3. Negative & Edge Path Inspection: inspect null/empty inputs, FS/network error handling, lock/race cleanup, and Windows/POSIX path containment.',
              `  4. Anti-Self-Certification: record at least ${minAdversarialChecks} falsification hypothesis/check in \`adversarial_checks[]\` with concrete file/line or diff evidence. Every blocker MUST cite \`file:line\` or exact diff evidence.`,
              strictIndependenceLine,
              '- Report optional durable `knowledge_notes` (architectural notes, pitfalls, conventions, verification tips) for knowledge.md.',
            ].join('\n')
            : [
              '',
              'SCRUTINY VALIDATOR (adversarial read-only workspace audit):',
              '- You are the independent quality and contract-coverage reviewer. Actively attempt to falsify the candidate report rather than rubber-stamping Worker/Lead claims.',
              `- This workspace is not a Git repository; inspect files directly using ${fsToolsLabel} and read the mission artifacts directory. Shell and file mutations are blocked.`,
              ...(fsCheatLine ? [fsCheatLine] : []),
              '- MANDATORY ADVERSARIAL FALSIFICATION CHECKLIST (Direct File & Test Inspection):',
              `  1. Direct File & Test Inspection: inspect deliverables and test files directly with ${fsToolsLabel} for deleted/skipped/weakened tests, loosened constants/timeouts, stubbed logic, or swallowed exceptions (\`catch {}\`).`,
              '  2. Contract & Caller Cross-Check: verify cross-task interface contracts, signatures, and ALL callers/tests across the workspace — do not trust only the Worker summary.',
              '  3. Negative & Edge Path Inspection: inspect null/empty inputs, FS/network error handling, lock/race cleanup, and Windows/POSIX path containment.',
              `  4. Anti-Self-Certification: record at least ${minAdversarialChecks} falsification hypothesis/check in \`adversarial_checks[]\` with concrete file/line evidence. Every blocker MUST cite \`file:line\` or exact observed file evidence.`,
              strictIndependenceLine,
              '- Report optional durable `knowledge_notes` (architectural notes, pitfalls, conventions, verification tips) for knowledge.md.',
            ].join('\n')
        } else {
          kindBlock = integrationWorktree
            ? [
              '',
              'USER TESTING VALIDATOR (adversarial black-box behavioral verification):',
              `- Verify behavior like a skeptical real user inside the isolated integration worktree \`${integrationWorktree}\`.`,
              `- You may run bounded read-only verification commands (${shellLabel} only; \`git commit/push/reset/checkout/clean\`, file writes and remote commands are blocked).`,
              '- Never edit tracked source files. Host verifies `git status --porcelain` afterwards and fails the round if tracked files changed.',
              `- MANDATORY BEHAVIORAL FALSIFICATION: run the existing relevant test suite AND execute at least 1 negative/boundary probe (invalid input, error path, or edge condition) via real ${shellLabel} commands.`,
              '- Evidence must be concrete observed behavior (`command + exitCode/output`, UI state, status codes), never empty or a restatement of the assertion. Every blocker MUST cite `command + exitCode/stderr` or `file:line`.',
              strictIndependenceLine,
              '- Report optional durable `knowledge_notes` for knowledge.md.',
            ].join('\n')
            : (isGitReady
              ? [
                '',
                'USER TESTING VALIDATOR (adversarial read-only behavioral verification):',
                '- Strict read-only verification applies directly on the workspace directory (no isolated writable test worktree is active; shell commands are unavailable).',
                `- Verify deliverables, tests, and edge/error paths using ${fsToolsLabel} and \`mission_git_inspect\`. Shell commands (${shellLabel}) and file mutations are blocked.`,
                ...(fsCheatLine ? [fsCheatLine] : []),
                '- Document this read-only/no-shell environment limitation explicitly in `notes[]` and cite concrete observed file contents/lines instead of speculating about runtime behavior.',
                strictIndependenceLine,
                '- Report optional durable `knowledge_notes` for knowledge.md.',
              ].join('\n')
              : [
                '',
                'USER TESTING VALIDATOR (adversarial read-only workspace verification):',
                '- This workspace is not a Git repository; strict read-only verification applies directly on the workspace directory (shell commands are unavailable).',
                `- Verify deliverables, tests, and edge/error paths directly using ${fsToolsLabel} and the mission artifacts directory. Shell commands (${shellLabel}) and file mutations are blocked.`,
                '- Document this read-only/no-shell environment limitation explicitly in `notes[]` and cite concrete observed file contents/lines instead of speculating about runtime behavior.',
                strictIndependenceLine,
                '- Report optional durable `knowledge_notes` for knowledge.md.',
              ].join('\n'))
        }
        const artifactBlock = artifactsDir
          ? `\nMISSION ARTIFACTS: \`${artifactsDir}\` (plan.md, validation-contract.md, tasks.json, knowledge.md, reports/). Read them directly.`
          : ''
        const maxPromptChars = Number.isSafeInteger(live.maxDispatchPromptChars) && live.maxDispatchPromptChars >= 16_000
          ? live.maxDispatchPromptChars
          : MAX_DPROMPT
        const composed = `${basePrompt}\n${kindBlock}\n${assertionBlock}${artifactBlock}`
        return composed.length <= maxPromptChars
          ? composed
          : clipText(composed, maxPromptChars)
      }

      const roundState = {
        finalized: false,
        results: {},
        jobs: {},
        kinds: kindPlan.kinds,
        mode: kindPlan.mode,
        requested: kindPlan.requested,
        milestoneId: targetMilestoneId,
      }
      round = roundState

      const mergeSideAssertions = () => {
        const byId = new Map()
        for (const result of Object.values(roundState.results)) {
          for (const item of Array.isArray(result?.assertionResults) ? result.assertionResults : []) {
            byId.set(item.id, item)
          }
        }
        return [...byId.values()]
      }

      const recordKind = (kind, outcome) => {
        const jobForKind = roundState.jobs[kind]
        const durationMs = Number.isFinite(Number(jobForKind?.startedAt))
          ? Math.max(0, now() - Number(jobForKind.startedAt))
          : null
        const side = {
          kind,
          verdict: outcome.verdict ?? null,
          summary: outcome.summaryText ?? '',
          assertionResults: outcome.assertionResults ?? [],
          at: now(),
          startedAt: jobForKind?.startedAt ?? null,
          durationMs,
          childId: jobForKind?.childId ?? null,
          validatorName: jobForKind?.name ?? outcome.name ?? null,
          route: jobForKind?.route ? formatRoute(jobForKind.route) : null,
          headSha: validationTarget.headSha ?? null,
          planHash: plan.planHash ?? null,
          skipped: Boolean(outcome.skipped),
          ...(outcome.error ? { error: outcome.error } : {}),
        }
        if (kind === 'user_testing') plan.userTestingValidation = side
        else plan.scrutinyValidation = side
        const commonRecordArgs = {
          kind,
          verdict: outcome.verdict ?? null,
          at: now(),
          headSha: validationTarget.headSha ?? null,
          planHash: plan.planHash ?? null,
          summary: outcome.summaryText ?? '',
          skipped: Boolean(outcome.skipped),
          error: outcome.error ?? null,
        }
        // Diagnostic runs (`allow_unmerged: true`) are evidence only: they must
        // never mint a milestone unlock receipt, otherwise a PASS on unmerged
        // work would open the next milestone (and skip the seal gate).
        if (!allowUnmerged) {
          if (targetMilestoneId) {
            const targetAssertionIds = isCumulativeRound
              ? new Set(assertionsFor(plan, { milestoneId: targetMilestoneId }).map(item => item.id))
              : null
            const milestoneAssertions = targetAssertionIds
              ? (outcome.assertionResults ?? []).filter(item => targetAssertionIds.has(item.id))
              : (outcome.assertionResults ?? [])
            recordMilestoneValidation(plan, targetMilestoneId, {
              ...commonRecordArgs,
              assertionResults: milestoneAssertions,
            })
          }
          if (isCumulativeRound) {
            recordCumulativeValidation(plan, {
              ...commonRecordArgs,
              assertionResults: outcome.assertionResults ?? [],
            })
          }
        }
        appendValidationHistory(plan, makeValidationHistoryEntry({
          kind,
          validatorKind: kind,
          validatorName: jobForKind?.name ?? outcome.name ?? null,
          childId: jobForKind?.childId ?? null,
          verdict: outcome.verdict ?? null,
          milestoneId: targetMilestoneId,
          round: nextRound,
          attempt: attemptAtStart,
          headSha: validationTarget.headSha ?? null,
          planHash: plan.planHash ?? null,
          assertionResults: outcome.assertionResults ?? [],
          summary: outcome.summaryText ?? '',
          at: now(),
          startedAt: jobForKind?.startedAt ?? null,
          durationMs,
          route: jobForKind?.route ? formatRoute(jobForKind.route) : null,
          stopReason: outcome.stopReason ?? 'completed',
        }))
        if (Array.isArray(outcome.knowledgeNotes) && outcome.knowledgeNotes.length > 0) {
          artifactsFor(sessionId)?.appendKnowledge(outcome.knowledgeNotes, { source: `validator:${kind}` })
        }
      }

      const finishRound = () => {
        if (roundState.finalized) return
        roundState.finalized = true
        try {
          const combined = combineValidatorResults({
            mode: roundState.mode,
            kinds: Object.keys(roundState.results).filter(kind => !roundState.results[kind]?.skipped),
            results: roundState.results,
          })
          // ERROR/timeout consumes the attempt (reserved before spawn) but not a
          // verdict round; RETRY/PASS_WITH_NOTES/PASS each count as one round.
          if (combined.verdict !== 'ERROR') {
            plan.roundsUsed = (plan.roundsUsed ?? 0) + 1
            plan.validationAttempts = plan.roundsUsed
            if (budgetKey) {
              budgetState = recordValidationBudgetRound(plan, budgetKey, { defaultMax: maxRounds })
            }
          }
          const record = targetMilestoneId ? plan.milestoneValidations?.[targetMilestoneId] : null
          const milestoneValidated = targetMilestoneId
            ? record?.status === 'validated'
            : milestonesAtRun.every(m => isMilestoneRecordUnlocked(plan.milestoneValidations?.[m.id]))
          const cumulativeValidated = isCumulativeRound ? plan.cumulativeValidation?.status === 'validated' : true
          const allPassed = isPassingValidatorVerdict(combined.verdict) && milestoneValidated && cumulativeValidated
          const diagnostic = Boolean(allowUnmerged)
          if (allPassed && !diagnostic && plan.validationCycle === cycleAtStart) {
            plan.validatedCycle = cycleAtStart
            plan.validatedHeadSha = validationTarget.headSha ?? null
            plan.validatedPlanHash = plan.planHash ?? null
          } else {
            plan.validatedCycle = -1
          }
          syncMilestoneStatuses(plan)
          const sideSummaries = Object.entries(roundState.results).map(([kind, result]) =>
            `[${kind}] ${result.verdict ?? 'SKIPPED'} — ${clipText(result.summaryText ?? '', 800)}`)
          const combinedSummary = Object.keys(roundState.results).length === 1
            ? clipText(roundState.results[Object.keys(roundState.results)[0]]?.summaryText ?? '', 2_000)
            : sideSummaries.join('\n\n').slice(0, 2_000)
          const blockers = Object.values(roundState.results).flatMap(result => result.blockers ?? [])
          const notes = Object.values(roundState.results).flatMap(result => result.notes ?? [])
          const adversarialChecks = [...new Set(
            Object.values(roundState.results).flatMap(result =>
              Array.isArray(result?.adversarialChecks) ? result.adversarialChecks : []),
          )].slice(0, 24)
          const combinedKinds = Object.keys(roundState.results).filter(kind => !roundState.results[kind]?.skipped)
          const assertionResultsForReport = mergeSideAssertions()
          let reportName = null
          try {
            reportName = artifactsFor(sessionId)?.writeValidationReport({
              round: plan.roundsUsed,
              attempt: attemptAtStart ?? 0,
              milestoneId: targetMilestoneId,
              verdict: combined.verdict,
              summary: combinedSummary,
              blockers,
              notes,
              assertionResults: assertionResultsForReport,
              adversarialChecks,
              sameModelAsWorker,
              kinds: combinedKinds,
              headSha: validationTarget.headSha ?? null,
              planHash: plan.planHash ?? null,
              route: combinedKinds
                .map(kind => (roundState.jobs?.[kind]?.route ? formatRoute(roundState.jobs[kind].route) : null))
                .filter(Boolean)
                .join(' + ') || null,
              candidateReportName: typeof candidateSnapshotName === 'string' ? candidateSnapshotName : null,
              at: now(),
            }) ?? null
          } catch { /* best-effort report */ }
          const childIds = {
            scrutiny: roundState.jobs?.scrutiny?.childId ?? null,
            userTesting: roundState.jobs?.user_testing?.childId ?? null,
          }
          plan.lastValidation = {
            validatorName: Object.values(roundState.results).map(result => result.name).filter(Boolean).join(' + ')
              || 'validator',
            validatorKind: roundState.mode === 'single' ? 'single' : roundState.requested,
            childId: roundState.jobs?.user_testing?.childId ?? roundState.jobs?.scrutiny?.childId ?? null,
            childIds,
            milestoneId: targetMilestoneId,
            stopReason: combined.verdict === 'ERROR' ? 'error' : 'completed',
            verdict: combined.verdict,
            summary: combinedSummary,
            blockers: [...new Set(blockers)].slice(0, 40),
            notes: [...new Set(notes)].slice(0, 40),
            assertionResults: assertionResultsForReport,
            adversarialChecks,
            sameModelAsWorker,
            ...(reportName ? { reportName } : {}),
            cycle: cycleAtStart,
            round: plan.roundsUsed,
            attempt: attemptAtStart,
            snapshotPath: snapshotPath ?? null,
            snapshotSha256: snapshotSha256 ?? null,
            validatedHeadSha: validationTarget.headSha ?? null,
            validatedPlanHash: plan.planHash ?? null,
            at: now(),
          }
          if (Array.isArray(plan.validationHistory)) {
            // The per-kind history entries are appended in settleKind, before the
            // combined report exists; attach reportName + childIds now so each
            // round can open its verdict report and live sessions from the WebUI.
            for (let index = plan.validationHistory.length - 1; index >= 0; index--) {
              const entry = plan.validationHistory[index]
              if (!entry) break
              if (entry.attempt !== attemptAtStart) break
              if (reportName && !entry.reportName) entry.reportName = reportName
              entry.childIds = { ...childIds }
            }
          }
          if (plan.phase === 'validating') plan.phase = 'executing'
          plan.validatingStarting = false
          persist(agent, plan)
          syncMissionArtifacts(agent, plan, 'validation')
          void Promise.resolve(syncRepoMirrorForPlan?.(agent, plan)).catch(() => {})
          if (snapshotPath) {
            try { artifactsFor(sessionId)?.mirrorReport({ kind: 'validator', runId, sourcePath: snapshotPath }) } catch { /* best-effort */ }
          }
          const validatorReportPath = reportName && artifactsFor(sessionId)?.reportsDir
            ? join(artifactsFor(sessionId).reportsDir, reportName)
            : null
          enqueueLeadWake(agent, plan, {
            role: 'validator',
            name: plan.lastValidation.validatorName,
            taskId: null,
            stopReason: plan.lastValidation.stopReason,
            verdict: combined.verdict,
            summary: plan.lastValidation.summary,
            blockers: plan.lastValidation.blockers,
            notes: plan.lastValidation.notes,
            milestoneId: targetMilestoneId,
            validatorKinds: Object.keys(roundState.results),
            ...(reportName ? { reportName } : {}),
            ...(validatorReportPath ? { reportPath: validatorReportPath } : {}),
          }, { immediate: true })
          const postBudget = budgetKey
            ? validationBudgetState(plan, budgetKey, { defaultMax: maxRounds })
            : null
          if (!allPassed && postBudget?.exhausted) {
            const scopeLabel = postBudget.scope === 'milestone'
              ? `của ${postBudget.key === '__final__' ? 'vòng nghiệm thu cuối' : postBudget.key}`
              : 'toàn Mission'
            const exhaustedReason =
              `Đã dùng hết ngân sách kiểm định ${scopeLabel} ${Math.max(postBudget.attempts, postBudget.rounds)}/${postBudget.max} lượt `
              + `(verdict=${combined.verdict}); cần gọi mission_complete để mở thẻ quyết định của người dùng.`
            notifyBudgetExhausted(plan, exhaustedReason, agent)
          }
        } catch (error) {
          ctx.logger?.warn?.(`Mission: lỗi tổng hợp kết quả Validator: ${error?.message || String(error)}`)
          plan.validatingStarting = false
          if (plan.phase === 'validating') plan.phase = 'executing'
          persist(agent, plan)
        }
      }

      const settleKind = async (kind, outcome) => {
        if (roundState.finalized || roundState.results[kind]) return
        roundState.results[kind] = outcome
        recordKind(kind, outcome)
        const job = roundState.jobs[kind]
        if (job && !job.finished) {
          recordRecentJob?.(plan, job, {
            state: outcome.verdict === 'ERROR' ? 'failed' : 'settled',
            finishedAt: now(),
            reportName: null,
            error: outcome.verdict === 'ERROR' ? (outcome.summaryText || outcome.stopReason || 'error') : null,
          })
          finish(agent, plan, job, { reason: outcome.stopReason ?? 'completed', text: outcome.summaryText ?? '' }, {
            terminalState: 'settled',
          })
        }
        const passing = isPassingValidatorVerdict(outcome.verdict)
        const index = roundState.kinds.indexOf(kind)
        const nextKind = index >= 0 ? roundState.kinds[index + 1] : undefined
        if (!passing && nextKind) {
          // Fail fast: don't burn User Testing tokens after a failed Scrutiny,
          // unless the Lead explicitly requested `validator_kind: "user_testing"`.
          plan.userTestingValidation = {
            kind: 'user_testing',
            verdict: null,
            skipped: true,
            summary: `Bỏ qua User Testing vì Scrutiny trả ${outcome.verdict ?? 'ERROR'}.`,
            assertionResults: [],
            at: now(),
            headSha: validationTarget.headSha ?? null,
            planHash: plan.planHash ?? null,
          }
          return finishRound()
        }
        if (nextKind) {
          try {
            await startKind(nextKind)
            return
          } catch (error) {
            ctx.logger?.warn?.(`Mission: không khởi chạy được ${nextKind} validator: ${error?.message || String(error)}`)
            const errMsg = error?.message ? String(error.message) : String(error)
            roundState.results[nextKind] = {
              verdict: 'ERROR',
              summaryText: errMsg,
              assertionResults: [],
              blockers: [errMsg || `Validator ${nextKind} lỗi khi khởi chạy.`],
              notes: [],
              stopReason: 'error',
              name: nextKind,
            }
            recordKind(nextKind, roundState.results[nextKind])
            return finishRound()
          }
        }
        return finishRound()
      }

      const trackChild = targetJob => {
        if (typeof trackMissionChild === 'function') trackMissionChild(targetJob, plan)
        else trackReadonlyChild(targetJob)
      }
      const untrackChild = targetRunId => {
        if (typeof untrackMissionChild === 'function') untrackMissionChild(targetRunId)
        else untrackReadonlyChild(targetRunId)
      }

      purgeQueuedMissionWakes?.(agent, plan)

      const transientCfg = resolveTransientRetryConfig({
        ...(Number.isSafeInteger(live.transientMaxRetries) ? { maxRetries: live.transientMaxRetries } : {}),
        ...(svc.transientRetryOptions ?? {}),
      })
      const kindTransientRetries = { scrutiny: 0, user_testing: 0 }
      const kindStartedAt = {}
      const remainingValidatorDeadlineMs = kind => {
        if (!Number.isSafeInteger(live.validatorTimeoutMs) || live.validatorTimeoutMs <= 0) return null
        const started = kindStartedAt[kind]
        if (!Number.isFinite(started)) return live.validatorTimeoutMs
        return Math.max(0, (started + live.validatorTimeoutMs) - now())
      }

      const attemptTransientValidatorRetry = async (kind, failedJob, transientErr) => {
        const currentRetries = kindTransientRetries[kind] ?? 0
        if (
          roundState.finalized
          || roundState.results[kind]
          || isClosed()
          || !usable(agent, plan)
          || plan.generation !== startGen
          || failedJob.stopping
          || failedJob.timedOut
          || failedJob.ctrl.signal.aborted
          || currentRetries >= transientCfg.maxRetries
        ) {
          return false
        }
        const remainingMs = remainingValidatorDeadlineMs(kind)
        const delayMs = computeTransientRetryDelayMs({
          attempt: currentRetries + 1,
          retryAfterMs: transientErr.retryAfterMs,
          baseDelayMs: transientCfg.baseDelayMs,
          maxBackoffMs: transientCfg.maxBackoffMs,
          remainingDeadlineMs: remainingMs,
        })
        if (delayMs === null) return false

        const nextRetryAttempt = currentRetries + 1
        kindTransientRetries[kind] = nextRetryAttempt
        failedJob.terminalSettled = true
        if (failedJob.timer) {
          clearTimeout(failedJob.timer)
          failedJob.timer = null
        }

        const backoffJob = {
          runId: `${runId}-${kind}-backoff-${nextRetryAttempt}`,
          name: failedJob.name,
          role: 'validator',
          mode: 'readonly',
          validatorKind: kind,
          taskId: null,
          route: failedJob.route,
          cwd: failedJob.cwd,
          integrationWorktree: failedJob.integrationWorktree,
          isGitReady: failedJob.isGitReady,
          targetHeadSha: failedJob.targetHeadSha ?? null,
          targetHeadSource: failedJob.targetHeadSource,
          milestoneId: targetMilestoneId,
          budgetKey,
          cumulativeRound: Boolean(isCumulativeRound),
          worktreeTop: null,
          leaseKey: null,
          lockAcquired: false,
          state: 'retrying',
          retryAttempt: nextRetryAttempt,
          maxRetryAttempts: transientCfg.maxRetries,
          lastTransientError: transientErr.summary,
          childId: null,
          sessionId,
          startedAt: now(),
          deadlineMs: remainingMs ?? live.validatorTimeoutMs,
          snapshotPath,
          timer: null,
          ctrl: new AbortController(),
          start: null,
          activation: null,
          stopping: null,
          settled: null,
          finished: false,
        }
        roundState.jobs[kind] = backoffJob
        plan.jobs.add(backoffJob)
        finish(agent, plan, failedJob, { reason: 'error', text: transientErr.summary }, { terminalState: 'settled' })
        trackChild(backoffJob)
        persist(agent, plan)

        ctx.logger?.warn?.(
          `Mission: Validator @${failedJob.name} (${kind}) gặp lỗi upstream tạm thời (${transientErr.summary}); `
          + `tự động thử lại (${nextRetryAttempt}/${transientCfg.maxRetries}) sau ${delayMs}ms trong cùng lượt ngân sách kiểm định.`,
        )

        const backoffSignal = AbortSignal.any([signal, backoffJob.ctrl.signal].filter(Boolean))
        const slept = await cancellableSleep(delayMs, backoffSignal)
        backoffJob.terminalSettled = true
        backoffJob.finished = true
        untrackChild(backoffJob.runId)
        plan.jobs.delete(backoffJob)

        if (!slept || roundState.finalized || isClosed() || !usable(agent, plan, backoffSignal) || backoffJob.stopping || plan.generation !== startGen) {
          if (plan.phase === 'validating') plan.phase = 'executing'
          plan.validatingStarting = false
          persist(agent, plan)
          return true
        }

        try {
          await startKind(kind)
          return true
        } catch (retryStartError) {
          const retryTransient = classifyTransientUpstreamError(retryStartError)
          const errMsg = retryTransient
            ? `Validator ${kind} gặp lỗi upstream tạm thời sau ${kindTransientRetries[kind]}/${transientCfg.maxRetries} lần thử lại: ${retryTransient.summary}`
            : (retryStartError?.message ? String(retryStartError.message) : String(retryStartError))
          await settleKind(kind, {
            verdict: 'ERROR',
            summaryText: errMsg,
            assertionResults: [],
            blockers: [errMsg || `Validator ${kind} lỗi khi thử lại.`],
            notes: [],
            stopReason: 'error',
            name: failedJob.name,
          })
          return true
        }
      }

      const startKind = async kind => {
        if (!usable(agent, plan, signal) || plan.generation !== startGen) {
          throw new Error('Mission đã đóng hoặc tạm dừng trước khi khởi chạy Validator.')
        }
        if (kindStartedAt[kind] === undefined) kindStartedAt[kind] = now()
        const retryIndex = kindTransientRetries[kind] ?? 0
        const route = kind === 'user_testing' ? kindPlan.routes.user_testing : kindPlan.routes.scrutiny
        const kindCwd = validatorCwd
        const userTestingIsolated = kind === 'user_testing' && validationTarget.source === 'integration'
        if (userTestingIsolated && integrationWorktree) {
          // Host-side read-only node_modules symlink strictly for integrationWorktree
          // so User Testing can run vitest/tsc without mutating checkout.
          await ensureIntegrationNodeModules(rootCwd, integrationWorktree).catch(() => {})
        }
        const prompt = buildKindPrompt(kind)
        const name = makeSubagentName('validator', kind === 'user_testing' ? 'user-testing' : 'audit')
        // Reserve the child id BEFORE dispatch: DSH wakes a local subagent loop
        // before startActivation resolves, so a late trackReadonlyChild misses
        // guard checks performed during startup (C4).
        const reservedChildId = randomUUID()
        const effectiveTimeoutMs = remainingValidatorDeadlineMs(kind) ?? live.validatorTimeoutMs
        const job = {
          runId: retryIndex > 0 ? `${runId}-${kind}-r${retryIndex}` : `${runId}-${kind}`,
          name,
          role: 'validator',
          mode: 'readonly',
          validatorKind: kind,
          taskId: null,
          route,
          cwd: kindCwd,
          integrationWorktree: userTestingIsolated ? integrationWorktree : null,
          isGitReady,
          targetHeadSha: validationTarget.headSha ?? null,
          targetHeadSource: validationTarget.source,
          milestoneId: targetMilestoneId,
          // Durable bucket key: a single-milestone cumulative round reserves in
          // `__final__` while still reporting `milestoneId: 'M1'`, so settlement
          // (including after HMR) must not re-derive the key from milestoneId.
          budgetKey,
          cumulativeRound: Boolean(isCumulativeRound),
          worktreeTop: null,
          leaseKey: null,
          lockAcquired: false,
          state: 'running',
          ...(retryIndex > 0 ? { retryAttempt: retryIndex, maxRetryAttempts: transientCfg.maxRetries } : {}),
          childId: reservedChildId,
          sessionId,
          startedAt: now(),
          deadlineMs: effectiveTimeoutMs,
          snapshotPath,
          timer: null,
          ctrl: new AbortController(),
          start: null,
          activation: null,
          stopping: null,
          settled: null,
          finished: false,
        }
        roundState.jobs[kind] = job
        plan.jobs.add(job)
        plan.phase = 'validating'
        syncGoalDisarm?.(agent, plan)
        persist(agent, plan)

        const startSignal = AbortSignal.any([signal, job.ctrl.signal].filter(Boolean))
        const buildValidatorIsolationProfile = () => ({
          role: kind === 'user_testing' ? 'validator_user_testing' : 'validator_scrutiny',
          plan,
          task: null,
          isGitReady,
          fsInspectActive,
          allowShell: userTestingIsolated,
          toolIsolation: live.toolIsolation ?? 'strict',
          skills: [],
          personaSlug: null,
          cwd: kindCwd,
          suppressRuntimeContext: true,
          filterPromptSections: true,
        })
        // Guard & isolation profile must be live before the child loop can run any tool.
        const allocatedIds = new Set([reservedChildId])
        let activeChildId = reservedChildId
        registerPendingChildIsolation?.(reservedChildId, buildValidatorIsolationProfile())
        trackChild(job)
        job.start = Promise.resolve().then(async () => {
          while (true) {
            startSignal.throwIfAborted()
            if (!usable(agent, plan, startSignal) || plan.generation !== startGen) {
              throw new Error('Cổng Mission đã đóng trước khi khởi chạy Validator.')
            }
            try {
              return await dispatch(ctx, { agent }, {
                role: 'validator',
                mode: 'readonly',
                route,
                prompt,
                name,
                label: `Mission · validator · ${kind}`,
                cwd: kindCwd,
                delivery: 'caller',
                outputSchema: VALIDATOR_OUTPUT_SCHEMA,
                childId: activeChildId,
                autoEnableTeams: live.autoEnableTeams,
                maxPromptChars: live.maxDispatchPromptChars,
                signal: startSignal,
                onAttemptChildId: newId => {
                  if (newId) {
                    allocatedIds.add(newId)
                    activeChildId = newId
                    job.childId = newId
                  }
                },
              })
            } catch (error) {
              if (startSignal.aborted) throw error
              const transientPre = classifyTransientUpstreamError(error)
              const curRetries = kindTransientRetries[kind] ?? 0
              if (transientPre && curRetries < transientCfg.maxRetries) {
                const delayMs = computeTransientRetryDelayMs({
                  attempt: curRetries + 1,
                  retryAfterMs: transientPre.retryAfterMs,
                  baseDelayMs: transientCfg.baseDelayMs,
                  maxBackoffMs: transientCfg.maxBackoffMs,
                  remainingDeadlineMs: remainingValidatorDeadlineMs(kind),
                })
                if (delayMs !== null) {
                  kindTransientRetries[kind] = curRetries + 1
                  ctx.logger?.warn?.(
                    `Mission: khởi chạy Validator @${name} (${kind}) gặp lỗi upstream tạm thời (${transientPre.summary}); `
                    + `thử lại (${kindTransientRetries[kind]}/${transientCfg.maxRetries}) sau ${delayMs}ms.`,
                  )
                  const slept = await cancellableSleep(delayMs, startSignal)
                  if (!slept || startSignal.aborted || !usable(agent, plan, startSignal) || plan.generation !== startGen) {
                    throw new Error('Mission đã đóng hoặc tạm dừng trong lúc chờ thử lại Validator.')
                  }
                  disposeChildIsolation?.(activeChildId)
                  registerPendingChildIsolation?.(activeChildId, buildValidatorIsolationProfile())
                  continue
                }
              }
              throw error
            }
          }
        }).catch(error => {
          for (const cid of allocatedIds) {
            clearPendingChildIsolation?.(cid)
            disposeChildIsolation?.(cid)
          }
          untrackChild(job.runId)
          throw error
        })

        const activation = await job.start
        if (!activation || typeof activation.dispose !== 'function' || typeof activation.result?.then !== 'function') {
          throw new Error('Dịch vụ subagent trả về Validator activation không hợp lệ.')
        }
        job.activation = activation
        job.childId = activation.childId ?? activeChildId
        job.name = activation.name || name
        // Refresh the guard entry with the provider-assigned child id, if any.
        untrackChild(job.runId)
        trackChild(job)

        if (!usable(agent, plan, startSignal) || job.stopping || plan.generation !== startGen) {
          const stopRes = await svc.stopJob(job, 'gate-closed', live.disposeGraceMs)
          finish(agent, plan, job, { reason: 'aborted', text: 'Mission đóng trong lúc khởi tạo Validator.' }, {
            terminalState: stopRes?.outcome === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'stopped',
          })
          if (plan.phase === 'validating') plan.phase = 'executing'
          throw new Error('Mission đã tạm dừng/đóng trong lúc khởi tạo Validator.')
        }

        const deadlineForRun = remainingValidatorDeadlineMs(kind)
        const armedDeadline = deadlineForRun !== null ? Math.max(1_000, deadlineForRun) : live.validatorTimeoutMs
        job.deadlineMs = armedDeadline
        armJobDeadline(agent, plan, job, armedDeadline, live.disposeGraceMs)
        job.onTimeout = (override = null) => {
          if (roundState.finalized || roundState.results[kind]?.verdict) return
          const summaryText = typeof override?.summaryText === 'string' && override.summaryText.trim()
            ? override.summaryText.trim()
            : `Validator ${kind} vượt quá giới hạn thời gian (${Math.round(live.validatorTimeoutMs / 1000)}s).`
          const overrideBlockers = Array.isArray(override?.blockers)
            ? override.blockers.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
            : (typeof override?.blocker === 'string' && override.blocker.trim() ? [override.blocker.trim()] : [])
          const blockers = overrideBlockers.length > 0 ? overrideBlockers : [`${kind} timeout`]
          const stopReason = typeof override?.stopReason === 'string' && override.stopReason.trim()
            ? override.stopReason.trim()
            : 'timeout'
          void settleKind(kind, {
            verdict: 'ERROR',
            summaryText,
            assertionResults: [],
            blockers,
            notes: [],
            adversarialChecks: [],
            stopReason,
            name: job.name,
          })
        }
        persist(agent, plan)

        job.settled = activation.result.then(
          async res => {
            if (job.finished || job.terminalSettled) return
            const capturedChildError = svc.getTrackedChildError?.(job.runId, job.childId) ?? null
            let outcome
            try {
              outcome = extractValidatorOutcome(res)
              outcome.name = job.name
              outcome.stopReason = outcome.sum.reason
              if (outcome.verdict === 'ERROR' && (!outcome.summaryText || outcome.summaryText.startsWith('Validator dừng sớm')) && capturedChildError) {
                const capturedMsg = extractErrorMessage(capturedChildError)
                if (capturedMsg) outcome.summaryText = clipText(capturedMsg, 2_000)
              }
            } catch (error) {
              outcome = {
                verdict: 'ERROR',
                summaryText: error?.message ? String(error.message) : String(error),
                assertionResults: [],
                blockers: [],
                notes: [],
                stopReason: 'error',
                name: job.name,
              }
            }
            if (outcome.verdict === 'ERROR') {
              const transientErr = classifyTransientUpstreamError([res, outcome.sum, outcome.summaryText, capturedChildError])
              if (transientErr) {
                const retried = await attemptTransientValidatorRetry(kind, job, transientErr)
                if (retried) return
                const retriesUsed = kindTransientRetries[kind] ?? 0
                const exhaustedMsg = retriesUsed > 0
                  ? `Validator ${kind} gặp lỗi upstream tạm thời sau ${retriesUsed}/${transientCfg.maxRetries} lần thử lại: ${transientErr.summary}`
                  : `Validator ${kind} gặp lỗi upstream tạm thời: ${transientErr.summary}`
                outcome = {
                  ...outcome,
                  summaryText: exhaustedMsg,
                  blockers: [exhaustedMsg],
                }
              }
            }
            try {
              // Host-side integrity check for black-box User Testing.
              if (kind === 'user_testing' && userTestingIsolated) {
                const mutations = await inspectUserTestingMutations(validatorCwd).catch(error => ({
                  ok: false,
                  clean: false,
                  trackedMutations: [],
                  error: error?.message || String(error),
                }))
                if (!mutations.ok) {
                  const files = (mutations.trackedMutations ?? []).map(item => `${item.status} ${item.file}`).join(', ')
                  const detail = mutations.clean === false
                    ? `User Testing đã thay đổi tệp tracked trong integration worktree: ${files || mutations.error || 'không rõ'}.`
                    : `Không xác minh được trạng thái checkout sau User Testing: ${mutations.error || 'git status lỗi'}.`
                  await restoreUserTestingWorktree(validatorCwd, validationTarget.headSha).catch(() => {})
                  outcome = {
                    ...outcome,
                    verdict: 'RETRY',
                    blockers: [...(outcome.blockers ?? []), detail, 'Integration worktree đã được khôi phục về HEAD đã kiểm định.'],
                    summaryText: `${outcome.summaryText ?? ''}\n\n[FAIL-CLOSED] ${detail}`.trim(),
                  }
                }
              }
              // Fail-closed assertion evidence evaluator (ADR-0007):
              // Reject missing/duplicate/unknown IDs, empty/tautological evidence,
              // and any required assertion marked fail/blocked under a passing verdict.
              // Skip when outcome.verdict === 'ERROR' so blockers reflect the real
              // error instead of fake missing assertion errors.
              if (outcome.verdict !== 'ERROR') {
                const verifier = kind === 'user_testing' ? 'user_testing' : 'scrutiny'
                const evaluation = validateAssertionResults({
                  plan,
                  milestoneId: assertionScopeMilestoneId,
                  verifier,
                  results: outcome.assertionResults ?? [],
                })
                const failClosedErrors = [...evaluation.errors]
                if (isPassingValidatorVerdict(outcome.verdict)) {
                  const requiredIds = new Set(
                    requiredAssertionsFor(plan, { milestoneId: assertionScopeMilestoneId, verifier }).map(item => item.id),
                  )
                  for (const item of evaluation.results) {
                    if (requiredIds.has(item.id) && (item.status === 'fail' || item.status === 'blocked')) {
                      failClosedErrors.push(
                        `Assertion bắt buộc "${item.id}" có trạng thái "${item.status}" nên không thể trả verdict ${outcome.verdict}.`,
                      )
                    }
                  }
                }
                if (failClosedErrors.length > 0) {
                  const detail = failClosedErrors.slice(0, 20).join('; ')
                  outcome = {
                    ...outcome,
                    verdict: isPassingValidatorVerdict(outcome.verdict) ? 'RETRY' : outcome.verdict,
                    blockers: [...(outcome.blockers ?? []), ...failClosedErrors].slice(0, 40),
                    summaryText: `${outcome.summaryText ?? ''}\n\n[ASSERTION EVIDENCE FAIL-CLOSED] ${detail}`.trim(),
                  }
                }
                outcome.assertionResults = evaluation.results
              } else if (!Array.isArray(outcome.blockers) || outcome.blockers.length === 0) {
                const errDetail = clipText(String(outcome.summaryText ?? '').trim(), 240)
                const errBlocker = errDetail
                  ? `Validator ${kind} lỗi (stopReason=${outcome.stopReason ?? 'error'}): ${errDetail}`
                  : `Validator ${kind} lỗi (stopReason=${outcome.stopReason ?? 'error'}).`
                outcome = {
                  ...outcome,
                  blockers: [errBlocker],
                }
              }
            } catch (error) {
              const errMsg = error?.message ? String(error.message) : String(error)
              outcome = {
                verdict: 'ERROR',
                summaryText: errMsg,
                assertionResults: [],
                blockers: [errMsg || `Validator ${kind} lỗi (stopReason=error).`],
                notes: [],
                stopReason: 'error',
                name: job.name,
              }
            }
            await settleKind(kind, outcome)
          },
          async errReason => {
            if (job.finished || job.terminalSettled) return
            const capturedChildError = svc.getTrackedChildError?.(job.runId, job.childId) ?? null
            const transientErr = classifyTransientUpstreamError([errReason, capturedChildError])
            if (transientErr) {
              const retried = await attemptTransientValidatorRetry(kind, job, transientErr)
              if (retried) return
              const retriesUsed = kindTransientRetries[kind] ?? 0
              const exhaustedMsg = retriesUsed > 0
                ? `Validator ${kind} gặp lỗi upstream tạm thời sau ${retriesUsed}/${transientCfg.maxRetries} lần thử lại: ${transientErr.summary}`
                : `Validator ${kind} gặp lỗi upstream tạm thời: ${transientErr.summary}`
              await settleKind(kind, {
                verdict: 'ERROR',
                summaryText: exhaustedMsg,
                assertionResults: [],
                blockers: [exhaustedMsg],
                notes: [],
                stopReason: 'error',
                name: job.name,
              })
              return
            }
            const msg = extractErrorMessage(errReason) || extractErrorMessage(capturedChildError)
            await settleKind(kind, {
              verdict: 'ERROR',
              summaryText: msg,
              assertionResults: [],
              blockers: [msg || `Validator ${kind} lỗi (stopReason=error).`],
              notes: [],
              stopReason: 'error',
              name: job.name,
            })
          },
        ).catch(unhandled => {
          ctx.logger?.warn?.(`Mission: ngoại lệ cuối trên Validator @${job.name}: ${unhandled?.message || String(unhandled)}`)
        })
        return job
      }

      const firstJob = await startKind(kindPlan.kinds[0])
      const targetLabel = isCumulativeRound
        ? (targetMilestoneId
          ? `milestone ${targetMilestoneId} (kiểm định tích lũy ${milestonesAtRun.map(m => m.id).join(', ')})`
          : `kiểm định tích lũy toàn bộ Mission (${milestonesAtRun.map(m => m.id).join(', ')})`)
        : `milestone ${targetMilestoneId}`
      const budgetAttemptsNow = budgetState ? budgetState.attempts : attemptAtStart
      const budgetRoundsNow = budgetState ? budgetState.rounds : roundsUsed
      const budgetUsedNow = Math.max(budgetAttemptsNow, budgetRoundsNow)
      const budgetMaxNow = budgetState ? budgetState.max : maxRounds
      const budgetSummaryText = budgetState?.scope === 'milestone'
        ? `ngân sách ${targetLabel}: lượt ${budgetAttemptsNow}/${budgetMaxNow}, đã có ${budgetRoundsNow}/${budgetMaxNow} vòng verdict · tổng toàn Mission: ${attemptAtStart} lượt/${roundsUsed} vòng`
        : `lượt ${attemptAtStart}/${maxRounds}, đã có ${roundsUsed}/${maxRounds} vòng verdict cho ${targetLabel}`
      return {
        validator_name: firstJob?.name ?? 'validator',
        model: kindPlan.kinds.map(kind => formatRoute(kindPlan.routes[kind])).join(' + '),
        cwd: validatorCwd,
        ...(snapshotPath ? { snapshot_path: snapshotPath } : {}),
        validation_round: nextRound,
        validation_attempt: attemptAtStart,
        rounds_used: roundsUsed,
        max_validation_rounds: maxRounds,
        ...(targetMilestoneId ? { milestone_id: targetMilestoneId } : {}),
        ...(budgetState ? {
          budget_scope: budgetState.scope,
          budget_used: budgetUsedNow,
          budget_max: budgetMaxNow,
        } : {}),
        validator_kinds: kindPlan.kinds,
        message: `Đã khởi chạy ${kindPlan.kinds.map(kind => kind === 'user_testing' ? 'User Testing' : 'Scrutiny').join(' + ')} Validator `
          + `(${budgetSummaryText})`
          + `${snapshotPath ? ` (bản chụp snapshot bất biến: ${snapshotPath})` : ''}`
          + ` trên ${validationTarget.source === 'integration' ? `integration worktree ${validatorCwd}` : 'workspace của Lead'}. `
          + 'Hãy kết thúc lượt hiện tại và KHÔNG chỉnh sửa tệp báo cáo trong lúc chờ; biên bản kiểm định sẽ tự động gửi về đánh thức phiên Lead khi hoàn tất.',
      }
    } catch (error) {
      if (plan) {
        plan.validatingStarting = false
        if (plan.phase === 'validating') plan.phase = 'executing'
        if (round?.jobs) {
          for (const job of Object.values(round.jobs)) {
            if (!job.finished) finish(agent, plan, job, { reason: 'error', text: error?.message ?? '' }, { terminalState: 'stopped' })
          }
        }
        persist(agent, plan)
      }
      throw error
    }
  }

  return { runValidator }
}
