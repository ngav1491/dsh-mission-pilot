// Dual independent Validators (P1-2): Scrutiny (read-only code/diff audit) and
// User Testing (isolated black-box assertion checks).
//
// This module owns the validator-mode/kind resolution, the structured
// assertion-level output contract, the pure logic that combines validator
// outcomes into one round verdict, and the two-kind validation run chain
// (attempt reservation → Scrutiny → User Testing handoff → settlement).
import { execFile } from 'node:child_process'
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { writeHostGateReport } from './artifacts.js'
import { makeSubagentName, MAX_DISPATCH_PROMPT_CHARS } from './dispatch.js'
import { MAX_REPORT_FILE_BYTES, assertReportPathContained } from './guard.js'
import {
  DEFAULT_MILESTONE_ID,
  VALIDATION_BUDGET_KINDS,
  assertionsFor,
  defaultValidationMilestoneId,
  clearValidationBudgetBlocked,
  ensureValidationBudget,
  isValidationBudgetExhausted,
  markValidationBudgetBlocked,
  evaluateFinalAcceptance,
  isMilestoneRecordUnlocked,
  isMilestoneValidOnHead,
  isTaskResolved,
  milestoneOf,
  neededValidationKindsForKey,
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
import {
  DEFAULT_GATE_COMMAND_TIMEOUT_MS,
  DEFAULT_GATE_OUTPUT_MAX_BYTES,
  MAX_GATE_COMMANDS,
  detectProjectGateCommands,
  execFilePlatformOptions,
  executeGateCommand,
  gitPlatformArgs,
  globToRegExp,
  isPathInsideCrossPlatform,
  resolveGitBinary,
} from './platform.js'
import { buildGitEnv, inspectGitRepo, inspectUnmergedWorktrees } from './worktree.js'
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

export { writeHostGateReport }

const execFileAsync = promisify(execFile)
const MAX_INLINE_REPORT_CHARS = 200_000
const SNAPSHOT_INLINE_THRESHOLD = 16_000
const MAX_DPROMPT = MAX_DISPATCH_PROMPT_CHARS

export const VALIDATOR_MODES = Object.freeze(['dual', 'single'])
export const VALIDATOR_KINDS = Object.freeze(['scrutiny', 'user_testing'])
export const VALIDATOR_REQUEST_KINDS = Object.freeze(['scrutiny', 'user_testing', 'both'])
export const VALIDATOR_VERDICTS = Object.freeze(['PASS', 'PASS_WITH_NOTES', 'RETRY'])
export const FINDING_SEVERITIES = Object.freeze(['P0_CONTRACT', 'P1_REGRESSION', 'P2_EDGE_NOTE'])
export const BLOCKER_LEDGER_STATUSES = Object.freeze(['open', 'resolved', 'persistent', 'newly_introduced'])
export const MAX_VALIDATION_HISTORY = 30
export const MAX_KNOWLEDGE_NOTES = 20
export const MAX_ADVERSARIAL_CHECKS = 20
export const MAX_FINDINGS = 40
export const DEFAULT_SCRUTINY_SOFT_READ_LIMIT = 50
export const DEFAULT_SCRUTINY_HARD_READ_LIMIT = 85
export const DEFAULT_HOST_GATE_TOTAL_TIMEOUT_MS = 300_000
export const DEFAULT_VALIDATOR_INFRA_MAX_RETRIES = 2

const FINDING_SEVERITY_SET = new Set(FINDING_SEVERITIES)

export const VALIDATOR_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'PASS_WITH_NOTES', 'RETRY'] },
    summary: { type: 'string' },
    blockers: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          assertion_id: { type: 'string' },
          severity: { type: 'string', enum: ['P0_CONTRACT', 'P1_REGRESSION', 'P2_EDGE_NOTE'] },
          file_line: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['id', 'assertion_id', 'severity', 'file_line', 'message'],
        additionalProperties: false,
      },
    },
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
  required: [
    'verdict',
    'summary',
    'blockers',
    'notes',
    'findings',
    'assertion_results',
    'adversarial_checks',
    'knowledge_notes',
  ],
  additionalProperties: false,
})

const ALLOWED_STRUCTURED_KEYS = new Set([
  'verdict', 'summary', 'blockers', 'notes', 'findings', 'assertion_results', 'adversarial_checks', 'knowledge_notes',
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

/** Normalize additive `findings[]` from validator structured output. */
export function normalizeValidatorFindings(raw) {
  if (raw === undefined || raw === null) return { ok: true, findings: [] }
  if (!Array.isArray(raw)) return { ok: false, error: 'findings phải là một mảng.', findings: [] }
  const findings = []
  for (let idx = 0; idx < raw.length && findings.length < MAX_FINDINGS; idx++) {
    const item = raw[idx]
    if (!isPlainObject(item)) return { ok: false, error: 'findings chứa phần tử không phải object.', findings: [] }
    const severity = typeof item.severity === 'string' ? item.severity.trim() : ''
    if (!FINDING_SEVERITY_SET.has(severity)) {
      return { ok: false, error: `finding[${idx}] có severity "${severity}" không hợp lệ.`, findings: [] }
    }
    const message = typeof item.message === 'string' ? item.message.trim() : ''
    if (!message) return { ok: false, error: `finding[${idx}] thiếu message.`, findings: [] }
    const rawId = item.id
    if (rawId !== undefined && rawId !== null && typeof rawId !== 'string') {
      return { ok: false, error: `finding[${idx}].id phải là chuỗi.`, findings: [] }
    }
    const rawAssertionId = item.assertion_id ?? item.assertionId
    if (rawAssertionId !== undefined && rawAssertionId !== null && typeof rawAssertionId !== 'string') {
      return { ok: false, error: `finding[${idx}].assertion_id phải là chuỗi.`, findings: [] }
    }
    const rawFileLine = item.file_line ?? item.fileLine
    if (rawFileLine !== undefined && rawFileLine !== null && typeof rawFileLine !== 'string') {
      return { ok: false, error: `finding[${idx}].file_line phải là chuỗi.`, findings: [] }
    }
    const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim().slice(0, 64) : `F-${idx + 1}`
    const assertionId = typeof rawAssertionId === 'string' ? rawAssertionId.trim().slice(0, 80) : ''
    const fileLine = typeof rawFileLine === 'string' ? rawFileLine.trim().slice(0, 260) : ''
    findings.push({
      id,
      assertionId,
      severity,
      fileLine,
      message: message.slice(0, 1_500),
    })
  }
  return { ok: true, findings }
}

function formatFindingLine(finding) {
  const aid = finding.assertionId ? ` (${finding.assertionId})` : ''
  const loc = finding.fileLine ? ` ${finding.fileLine}:` : ''
  return `[${finding.severity}]${aid}${loc} ${finding.message}`.slice(0, 2_000)
}

/**
 * Route additive `findings[]` into UI-compatible `blockers: string[]` and
 * `notes: string[]` while preserving `findings[]` additively:
 * - `P0_CONTRACT` / `P1_REGRESSION` -> `blockers[]`
 * - `P2_EDGE_NOTE` -> `notes[]` (never `blockers[]`)
 */
export function routeFindingsToBlockersAndNotes({ findings = [], blockers = [], notes = [] } = {}) {
  const baseBlockers = strings(blockers, 40)
  const baseNotes = strings(notes, 40)
  const norm = Array.isArray(findings) ? findings : []
  const outBlockers = [...baseBlockers]
  const outNotes = [...baseNotes]
  let p0Count = 0
  let p1Count = 0
  let p2Count = 0

  const appendUnique = (list, finding, rawMsg) => {
    const line = formatFindingLine(finding)
    const msgLower = rawMsg.toLowerCase()
    if (!list.some(existing => existing === line || existing.toLowerCase().includes(msgLower))) {
      list.push(line)
    }
  }

  for (const finding of norm) {
    if (!isPlainObject(finding)) continue
    if (finding.severity === 'P0_CONTRACT') {
      p0Count++
      appendUnique(outBlockers, finding, finding.message ?? '')
    } else if (finding.severity === 'P1_REGRESSION') {
      p1Count++
      appendUnique(outBlockers, finding, finding.message ?? '')
    } else if (finding.severity === 'P2_EDGE_NOTE') {
      p2Count++
      appendUnique(outNotes, finding, finding.message ?? '')
    }
  }

  return {
    blockers: [...new Set(outBlockers)].slice(0, 40),
    notes: [...new Set(outNotes)].slice(0, 40),
    findings: norm,
    p0Count,
    p1Count,
    p2Count,
  }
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
  const parsedFindings = normalizeValidatorFindings(structured.findings)
  if (!parsedFindings.ok) return null
  const parsedAssertions = parseAssertionResults(structured.assertion_results)
  if (!parsedAssertions.ok) return null
  if (structured.adversarial_checks !== undefined) {
    if (!Array.isArray(structured.adversarial_checks) || !structured.adversarial_checks.every(item => typeof item === 'string')) return null
  }
  const adversarialChecks = structured.adversarial_checks === undefined
    ? []
    : strings(structured.adversarial_checks, MAX_ADVERSARIAL_CHECKS)
  if (structured.knowledge_notes !== undefined && (!Array.isArray(structured.knowledge_notes) || !structured.knowledge_notes.every(item => typeof item === 'string'))) {
    return null
  }
  const knowledgeNotes = structured.knowledge_notes === undefined ? [] : strings(structured.knowledge_notes, MAX_KNOWLEDGE_NOTES)
  const rawBlockers = strings(structured.blockers, 40)
  const rawNotes = strings(structured.notes, 40)
  const routed = routeFindingsToBlockersAndNotes({
    findings: parsedFindings.findings,
    blockers: rawBlockers,
    notes: rawNotes,
  })
  return {
    verdict: structured.verdict,
    summary: structured.summary.trim(),
    blockers: routed.blockers,
    notes: routed.notes,
    rawBlockers,
    rawNotes,
    findings: routed.findings,
    p0Count: routed.p0Count,
    p1Count: routed.p1Count,
    p2Count: routed.p2Count,
    assertionResults: parsedAssertions.results,
    adversarialChecks,
    knowledgeNotes,
  }
}

export function isPassingValidatorVerdict(verdict) {
  return verdict === 'PASS' || verdict === 'PASS_WITH_NOTES'
}

/**
 * Merge assertion results across sequential Scrutiny -> User Testing kinds.
 * - `fail` always takes highest precedence over `blocked` and `pass`.
 * - `user_testing` `pass` resolves `scrutiny` `blocked` cleanly to `pass`.
 * - Preserves `status ∈ { 'pass', 'fail', 'blocked' }`.
 */
export function mergeCombinedAssertionResults({
  scrutinyResults = [],
  userTestingResults = [],
  orderedResults = [],
} = {}) {
  const severity = status => (status === 'fail' ? 3 : (status === 'blocked' ? 2 : (status === 'pass' ? 1 : 0)))
  const scrutinyList = Array.isArray(scrutinyResults) ? scrutinyResults : []
  const utList = Array.isArray(userTestingResults) ? userTestingResults : []
  const byId = new Map()

  if (scrutinyList.length === 0 && utList.length === 0 && Array.isArray(orderedResults)) {
    for (const item of orderedResults) {
      if (!item?.id) continue
      const prev = byId.get(item.id)
      if (!prev || severity(item.status) >= severity(prev.status)) {
        byId.set(item.id, item)
      }
    }
    return [...byId.values()]
  }

  for (const item of scrutinyList) {
    if (!item?.id) continue
    const prev = byId.get(item.id)
    if (!prev || severity(item.status) >= severity(prev.status)) {
      byId.set(item.id, item)
    }
  }
  for (const item of utList) {
    if (!item?.id) continue
    const prev = byId.get(item.id)
    if (!prev) {
      byId.set(item.id, item)
      continue
    }
    if (prev.status === 'fail') continue
    if (item.status === 'fail') {
      byId.set(item.id, item)
    } else if (prev.status === 'blocked' && item.status === 'pass') {
      byId.set(item.id, {
        ...item,
        evidence: prev.evidence
          ? `${item.evidence} (resolved after Scrutiny shell-blocked: ${clipText(prev.evidence, 240)})`
          : item.evidence,
      })
    } else if (severity(item.status) >= severity(prev.status)) {
      byId.set(item.id, item)
    }
  }
  return [...byId.values()]
}

const SHELL_UNAVAILABLE_BLOCKER_RE = /\b(?:allowShell|shell|read-?only|user[ _-]?testing|bash|pwsh|pnpm|npm|vitest|pytest|cargo|go\s+test|cannot\s+(?:run|execute)|unable\s+to\s+(?:run|execute)|blocked\s+on\s+shell|requires?\s+shell)\b|không\s*thể\s*chạy\s*lệnh|chế\s*độ\s*chỉ\s*đọc/iu

/**
 * Determine whether an inconclusive/`blocked` Scrutiny outcome should hand off
 * sequentially to `user_testing` instead of deadlocking `both` assertions.
 *
 * Never triggers if Scrutiny falsely claimed `PASS`/`PASS_WITH_NOTES` while an
 * assertion was `blocked` (fail-closed ADR-0007 invariant), if Scrutiny had any
 * `fail` assertion, if a `scrutiny`-only assertion was `blocked`, or if Scrutiny
 * raised code-level `P0_CONTRACT`/`P1_REGRESSION` defects.
 */
export function canHandoffScrutinyToUserTesting({
  outcome = null,
  evaluation = null,
  plan = null,
  milestoneId = null,
  isCumulativeRound = false,
  nextKind = null,
  userTestingRunnable = true,
} = {}) {
  if (nextKind !== 'user_testing' || !userTestingRunnable) {
    return { handoff: false, reason: 'no_user_testing_next', blockedBothIds: [], shellOnlyBlockers: [] }
  }
  if (!outcome || outcome.verdict === 'ERROR') {
    return { handoff: false, reason: 'scrutiny_error', blockedBothIds: [], shellOnlyBlockers: [] }
  }
  // Fail-closed ADR-0007 invariant: claiming PASS/PASS_WITH_NOTES on a blocked assertion must reject.
  if (isPassingValidatorVerdict(outcome.verdict)) {
    return { handoff: false, reason: 'passing_verdict_not_deferred', blockedBothIds: [], shellOnlyBlockers: [] }
  }
  if (evaluation && evaluation.ok === false) {
    return { handoff: false, reason: 'evaluation_errors', blockedBothIds: [], shellOnlyBlockers: [] }
  }

  const results = Array.isArray(evaluation?.results)
    ? evaluation.results
    : (Array.isArray(outcome.assertionResults) ? outcome.assertionResults : [])
  if (results.some(r => r.status === 'fail')) {
    return { handoff: false, reason: 'assertion_failed', blockedBothIds: [], shellOnlyBlockers: [] }
  }

  const scopeMilestoneId = isCumulativeRound ? null : milestoneId
  const contract = plan ? assertionsFor(plan, { milestoneId: scopeMilestoneId }) : []
  const byId = new Map(contract.map(a => [a.id, a]))

  const blocked = results.filter(r => r.status === 'blocked')
  if (blocked.length === 0) {
    return { handoff: false, reason: 'no_blocked_assertions', blockedBothIds: [], shellOnlyBlockers: [] }
  }

  const blockedBothIds = []
  for (const item of blocked) {
    const spec = byId.get(item.id)
    if (spec && spec.verifier === 'scrutiny') {
      return { handoff: false, reason: 'scrutiny_only_assertion_blocked', blockedBothIds: [], shellOnlyBlockers: [] }
    }
    if (!spec || spec.verifier === 'both' || spec.verifier === 'user_testing') {
      blockedBothIds.push(item.id)
    }
  }
  if (blockedBothIds.length === 0) {
    return { handoff: false, reason: 'no_runnable_both_assertions', blockedBothIds: [], shellOnlyBlockers: [] }
  }

  const findings = Array.isArray(outcome.findings) ? outcome.findings : []
  const blockingFindings = findings.filter(f => f.severity === 'P0_CONTRACT' || f.severity === 'P1_REGRESSION')
  if (blockingFindings.length > 0) {
    const blockedIdSet = new Set(blockedBothIds)
    const allShellDeferred = blockingFindings.every(f =>
      (!f.assertionId || blockedIdSet.has(f.assertionId))
      && SHELL_UNAVAILABLE_BLOCKER_RE.test(`${f.message ?? ''} ${f.fileLine ?? ''}`))
    if (!allShellDeferred) {
      return { handoff: false, reason: 'code_level_findings_present', blockedBothIds: [], shellOnlyBlockers: [] }
    }
  }

  const blockers = Array.isArray(outcome.blockers) ? outcome.blockers : []
  const shellOnlyBlockers = []
  for (const b of blockers) {
    const mentionsBlockedId = blockedBothIds.some(id => b.includes(id))
    if (SHELL_UNAVAILABLE_BLOCKER_RE.test(b) || (mentionsBlockedId && /blocked|shell|user_testing/i.test(b))) {
      shellOnlyBlockers.push(b)
    } else {
      return { handoff: false, reason: 'code_level_blockers_present', blockedBothIds: [], shellOnlyBlockers: [] }
    }
  }

  return {
    handoff: true,
    reason: 'scrutiny_blocked_shell_handoff',
    blockedBothIds,
    shellOnlyBlockers,
  }
}

/**
 * Combine the validator kinds of one round into a single verdict.
 * `results` is keyed by kind: `{ scrutiny: { verdict, assertionResults }, … }`.
 */
export function combineValidatorResults({ mode = 'dual', kinds = [], results = {}, handoffResolved = false } = {}) {
  const expected = Array.isArray(kinds) && kinds.length > 0 ? kinds : (normalizeValidatorMode(mode) === 'single' ? ['scrutiny'] : ['scrutiny', 'user_testing'])
  const errors = []
  let overall = 'PASS'
  const scrutinyEntry = results.scrutiny
  const utEntry = results.user_testing
  let resolvedHandoff = Boolean(handoffResolved)
  if (!resolvedHandoff && scrutinyEntry?.deferredToUserTesting && utEntry && isPassingValidatorVerdict(utEntry.verdict)) {
    const merged = mergeCombinedAssertionResults({
      scrutinyResults: scrutinyEntry.assertionResults ?? [],
      userTestingResults: utEntry.assertionResults ?? [],
    })
    const hasBlockedOrFail = merged.some(item => item.status === 'fail' || item.status === 'blocked')
    if (!hasBlockedOrFail) resolvedHandoff = true
  }

  for (const kind of expected) {
    const entry = results[kind]
    if (!entry) {
      errors.push(`Thiếu kết quả validator "${kind}".`)
      overall = 'ERROR'
      continue
    }
    let effectiveVerdict = entry.verdict
    if (kind === 'scrutiny' && resolvedHandoff && entry.verdict === 'RETRY') {
      effectiveVerdict = 'PASS_WITH_NOTES'
    }
    if (effectiveVerdict === 'ERROR') {
      errors.push(`Validator "${kind}" trả lỗi/timeout.`)
      overall = 'ERROR'
    } else if (effectiveVerdict === 'RETRY') {
      if (overall !== 'ERROR') overall = 'RETRY'
    } else if (effectiveVerdict === 'PASS_WITH_NOTES' && overall === 'PASS') {
      overall = 'PASS_WITH_NOTES'
    }
  }
  return { verdict: overall, errors, kinds: expected, handoffResolved: resolvedHandoff }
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
  infraRetry = false,
  infraRetryCount = 0,
  verdictRoundConsumed = undefined,
  deferredToUserTesting = false,
  hostGate = null,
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
    ...(infraRetry ? { infraRetry: true } : {}),
    ...(Number.isInteger(infraRetryCount) && infraRetryCount > 0 ? { infraRetryCount } : {}),
    ...(typeof verdictRoundConsumed === 'boolean' ? { verdictRoundConsumed } : {}),
    ...(deferredToUserTesting ? { deferredToUserTesting: true } : {}),
    ...(isPlainObject(hostGate) ? { hostGate } : {}),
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

function looksLikeMalformedJsonText(fullText) {
  const trimmed = String(fullText ?? '').trim()
  if (!trimmed) return false
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return true
  if (/```(?:json\b)?/iu.test(trimmed)) return true
  return false
}

function hasExplicitVerdictLine(fullText) {
  const lines = String(fullText ?? '').split(/\r?\n/)
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  if (lines.length === 0) return false
  const cleaned = stripLightMarkdown(lines.at(-1))
  return STRICT_VERDICT_LINE_RE.test(cleaned)
}

const INFRA_CRASH_TEXT_RE = /\b(?:SIGKILL|SIGSEGV|SIGABRT|SIGTERM|ERR_IPC_|child process crashed|unexpected exit|spawn\s+\w+\s+ENOENT|EMPTY_RESPONSE)\b/iu

/**
 * Classify whether a validator turn suffered an infrastructure / schema-capture
 * failure (timeout, child crash, transient upstream 429/5xx/transport, or
 * empty/malformed JSON outputSchema failure) rather than producing a genuine
 * domain verdict.
 */
export function classifyValidatorInfraFailure(
  res,
  outcome = null,
  capturedChildError = null,
  { expectStructured = true } = {},
) {
  const transient = classifyTransientUpstreamError([res, outcome?.sum, outcome?.summaryText, capturedChildError])
  if (transient) {
    return {
      isInfraFailure: true,
      retryable: true,
      category: 'transient_upstream',
      reason: transient.summary,
      retryAfterMs: transient.retryAfterMs ?? null,
    }
  }
  const stopReason = outcome?.stopReason ?? outcome?.sum?.reason ?? res?.stopReason ?? null
  if (stopReason === 'timeout') {
    return {
      isInfraFailure: true,
      retryable: false,
      category: 'timeout',
      reason: outcome?.summaryText || 'Validator timed out',
      retryAfterMs: null,
    }
  }
  if (stopReason === 'aborted') {
    return {
      isInfraFailure: true,
      retryable: false,
      category: 'aborted',
      reason: outcome?.summaryText || 'Validator aborted',
      retryAfterMs: null,
    }
  }
  if (stopReason === 'error' || outcome?.verdict === 'ERROR') {
    const errText = [
      outcome?.summaryText,
      extractErrorMessage(capturedChildError),
      extractErrorMessage(res),
    ].filter(Boolean).join(' ')
    const retryable = INFRA_CRASH_TEXT_RE.test(errText)
    return {
      isInfraFailure: true,
      retryable,
      category: 'child_crash',
      reason: errText || 'Validator child crashed/errored',
      retryAfterMs: null,
    }
  }
  if (expectStructured && stopReason === 'completed' && !outcome?.structured) {
    const fullText = String(outcome?.sum?.fullText ?? '')
    if (res?.structured !== undefined && res?.structured !== null) {
      return {
        isInfraFailure: true,
        retryable: true,
        category: 'invalid_structured_json',
        reason: 'Validator structured output failed outputSchema validation.',
        retryAfterMs: null,
      }
    }
    if (!fullText.trim()) {
      return {
        isInfraFailure: true,
        retryable: true,
        category: 'empty_output',
        reason: 'Validator completed with empty output.',
        retryAfterMs: null,
      }
    }
    if (looksLikeMalformedJsonText(fullText) && !hasExplicitVerdictLine(fullText)) {
      return {
        isInfraFailure: true,
        retryable: true,
        category: 'invalid_structured_json',
        reason: 'Validator returned malformed/truncated JSON instead of valid structured output.',
        retryAfterMs: null,
      }
    }
  }
  return {
    isInfraFailure: false,
    retryable: false,
    category: null,
    reason: null,
    retryAfterMs: null,
  }
}

/** True only when a validator outcome represents a genuine verdict round (not ERROR/infra failure). */
export function shouldConsumeVerdictRound(outcome) {
  if (!outcome || outcome.verdict === 'ERROR') return false
  if (outcome.infraFailure?.isInfraFailure) return false
  return true
}

export function extractValidatorOutcome(res) {
  const sum = summarize(res)
  if (sum.reason !== 'completed') {
    const base = {
      sum,
      verdict: 'ERROR',
      structured: null,
      summaryText: sum.text,
      blockers: [],
      notes: [],
      findings: [],
      p0Count: 0,
      p1Count: 0,
      p2Count: 0,
      assertionResults: [],
      adversarialChecks: [],
      knowledgeNotes: [],
      stopReason: sum.reason,
    }
    return {
      ...base,
      infraFailure: classifyValidatorInfraFailure(res, base, null),
    }
  }
  const structured = res?.structured != null
    ? parseStructuredValidatorResult(res.structured)
    : parseStructuredFromText(sum.fullText)
  if (structured) {
    let effectiveVerdict = structured.verdict
    const p0p1Count = (structured.p0Count ?? 0) + (structured.p1Count ?? 0)
    if (p0p1Count > 0 && isPassingValidatorVerdict(effectiveVerdict)) {
      effectiveVerdict = 'RETRY'
    } else if (
      effectiveVerdict === 'RETRY'
      && structured.findings.length > 0
      && p0p1Count === 0
      && (structured.rawBlockers?.length ?? 0) === 0
      && structured.assertionResults.every(item => item.status === 'pass')
    ) {
      effectiveVerdict = 'PASS_WITH_NOTES'
    } else if (effectiveVerdict === 'PASS' && (structured.notes.length > 0 || (structured.p2Count ?? 0) > 0)) {
      effectiveVerdict = 'PASS_WITH_NOTES'
    }
    const parts = []
    if (structured.summary) parts.push(structured.summary)
    if (structured.blockers.length > 0) {
      parts.push(`Blockers:\n${structured.blockers.map(b => `- ${b}`).join('\n')}`)
    }
    if (structured.notes.length > 0) {
      parts.push(`Notes:\n${structured.notes.map(n => `- ${n}`).join('\n')}`)
    }
    const summaryText = clipText(parts.join('\n\n') || sum.text, 2000)
    const outcome = {
      sum: { ...sum, text: summaryText },
      verdict: effectiveVerdict,
      structured,
      summaryText,
      blockers: structured.blockers,
      notes: structured.notes,
      rawBlockers: structured.rawBlockers,
      rawNotes: structured.rawNotes,
      findings: structured.findings,
      p0Count: structured.p0Count,
      p1Count: structured.p1Count,
      p2Count: structured.p2Count,
      assertionResults: structured.assertionResults,
      adversarialChecks: structured.adversarialChecks,
      knowledgeNotes: structured.knowledgeNotes,
      stopReason: sum.reason,
    }
    return {
      ...outcome,
      infraFailure: { isInfraFailure: false, retryable: false, category: null, reason: null, retryAfterMs: null },
    }
  }
  const verdict = parseValidatorVerdict(sum.fullText, sum.reason)
  const fallback = {
    sum,
    verdict,
    structured: null,
    summaryText: sum.text,
    blockers: [],
    notes: [],
    findings: [],
    p0Count: 0,
    p1Count: 0,
    p2Count: 0,
    assertionResults: [],
    adversarialChecks: [],
    knowledgeNotes: [],
    stopReason: sum.reason,
  }
  return {
    ...fallback,
    infraFailure: classifyValidatorInfraFailure(res, fallback, null),
  }
}

// ---------------------------------------------------------------------------
// Deterministic Host Pre-Validation Gate (ADR-0014 Wave 2)
// ---------------------------------------------------------------------------

function normalizeGateCommandEntries(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const cmd = item.trim()
      if (!cmd || cmd.includes('\0')) continue
      out.push({ command: cmd.slice(0, 1_000), required: true })
    } else if (isPlainObject(item) && typeof item.command === 'string') {
      const cmd = item.command.trim()
      if (!cmd || cmd.includes('\0')) continue
      out.push({
        command: cmd.slice(0, 1_000),
        required: item.required !== false,
        ...(typeof item.cwd === 'string' && item.cwd.trim() ? { cwd: item.cwd.trim().slice(0, 260) } : {}),
        ...(Number.isFinite(Number(item.timeoutMs)) && Number(item.timeoutMs) > 0
          ? { timeoutMs: Math.floor(Number(item.timeoutMs)) }
          : {}),
        ...(typeof item.label === 'string' && item.label.trim() ? { label: item.label.trim().slice(0, 120) } : {}),
      })
    }
    if (out.length >= MAX_GATE_COMMANDS) break
  }
  return out
}

/**
 * Resolve configured (or explicitly `'auto'`-detected) Host Pre-Validation Gate
 * commands from explicit args -> milestone -> plan -> live/workspace config.
 */
export function resolveHostGateCommands({
  gateCommands = undefined,
  plan = null,
  milestone = null,
  config = null,
  worktreePath = null,
  autoDetect = false,
  detectCommandsFn = detectProjectGateCommands,
} = {}) {
  const isNonEmptyOrAuto = cand => {
    if (cand === undefined || cand === null) return false
    if (cand === 'auto' || (isPlainObject(cand) && cand.mode === 'auto')) return true
    return Array.isArray(cand) && cand.length > 0
  }
  let selected
  if (gateCommands !== undefined && gateCommands !== null) {
    selected = gateCommands
  } else {
    const fallbacks = [
      milestone?.gateCommands ?? milestone?.gate_commands,
      plan?.gateCommands ?? plan?.gate_commands,
      config?.gateCommands ?? config?.gate_commands,
    ]
    selected = fallbacks.find(isNonEmptyOrAuto)
  }
  if (selected === 'auto' || (isPlainObject(selected) && selected.mode === 'auto')) {
    return typeof detectCommandsFn === 'function' && worktreePath
      ? normalizeGateCommandEntries(detectCommandsFn(worktreePath))
      : []
  }
  if (Array.isArray(selected)) {
    return normalizeGateCommandEntries(selected)
  }
  if (autoDetect && worktreePath && typeof detectCommandsFn === 'function') {
    return normalizeGateCommandEntries(detectCommandsFn(worktreePath))
  }
  return []
}

/**
 * Execute configured/detected `gate_commands` sequentially on `worktreePath`
 * (zero LLM subagent slots), write an immutable SHA-pinned transcript artifact
 * via `writeHostGateReport`, and return the concise `hostGate` summary + `results`.
 */
export async function runHostPreValidationGate({
  worktreePath,
  repoRoot = null,
  headSha = null,
  runId = null,
  milestoneId = null,
  gateCommands = undefined,
  autoDetect = false,
  commandTimeoutMs = DEFAULT_GATE_COMMAND_TIMEOUT_MS,
  totalTimeoutMs = DEFAULT_HOST_GATE_TOTAL_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_GATE_OUTPUT_MAX_BYTES,
  artifactsDir = null,
  linkNodeModules = true,
  stopOnFailure = true,
  signal = undefined,
  now = Date.now,
  logger = null,
  execCommandFn = null,
  detectCommandsFn = detectProjectGateCommands,
  ensureNodeModulesFn = ensureIntegrationNodeModules,
} = {}) {
  const startedAt = now()
  const resolved = resolveHostGateCommands({
    gateCommands,
    worktreePath,
    autoDetect,
    detectCommandsFn,
  })
  if (resolved.length === 0) {
    return {
      ...writeHostGateReport(null, {
        runId,
        headSha,
        milestoneId,
        worktreePath,
        status: 'skipped',
        ranAt: startedAt,
        durationMs: 0,
        commands: [],
        reason: 'no_gate_commands',
        logger,
      }),
      results: [],
    }
  }

  if (typeof worktreePath !== 'string' || !worktreePath.trim() || !existsSync(worktreePath.trim())) {
    const missingErr = `Host gate worktreePath không tồn tại hoặc không hợp lệ: "${String(worktreePath ?? '')}".`
    const failedResult = {
      command: resolved[0].command,
      ok: false,
      exitCode: null,
      timedOut: false,
      aborted: false,
      durationMs: 0,
      stdout: '',
      stderr: missingErr,
      stdoutTruncated: false,
      stderrTruncated: false,
      error: missingErr,
    }
    const summary = writeHostGateReport(artifactsDir, {
      runId,
      headSha,
      milestoneId,
      worktreePath,
      status: 'fail',
      ranAt: startedAt,
      durationMs: Math.max(0, now() - startedAt),
      results: [failedResult],
      reason: 'missing_worktree',
      logger,
    })
    return { ...summary, results: [failedResult] }
  }

  const targetDir = worktreePath.trim()
  if (linkNodeModules && typeof repoRoot === 'string' && repoRoot.trim() && repoRoot.trim() !== targetDir) {
    await Promise.resolve(ensureNodeModulesFn(repoRoot.trim(), targetDir)).catch(() => {})
  }

  const runExec = typeof execCommandFn === 'function' ? execCommandFn : executeGateCommand
  const boundedTotal = Number.isFinite(Number(totalTimeoutMs)) && Number(totalTimeoutMs) > 0
    ? Math.floor(Number(totalTimeoutMs))
    : DEFAULT_HOST_GATE_TOTAL_TIMEOUT_MS
  const results = []

  for (const cmd of resolved) {
    if (signal?.aborted) {
      results.push({
        command: cmd.command,
        ...(cmd.label ? { label: cmd.label } : {}),
        ok: false,
        exitCode: null,
        timedOut: false,
        aborted: true,
        durationMs: 0,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        error: 'Host Pre-Validation Gate aborted',
      })
      break
    }
    const elapsed = Math.max(0, now() - startedAt)
    const remainingTotal = Math.max(100, boundedTotal - elapsed)
    if (elapsed >= boundedTotal) {
      results.push({
        command: cmd.command,
        ...(cmd.label ? { label: cmd.label } : {}),
        ok: false,
        exitCode: null,
        timedOut: true,
        aborted: false,
        durationMs: 0,
        stdout: '',
        stderr: `Total Host Gate timeout (${boundedTotal}ms) exceeded before running "${cmd.command}".`,
        stdoutTruncated: false,
        stderrTruncated: false,
        error: `Total Host Gate timeout (${boundedTotal}ms) exceeded`,
      })
      break
    }
    const cmdTimeout = Math.min(cmd.timeoutMs ?? commandTimeoutMs, remainingTotal)
    let cmdCwd = targetDir
    if (typeof cmd.cwd === 'string' && cmd.cwd.trim()) {
      const candidateCwd = resolve(targetDir, cmd.cwd.trim())
      if (!isPathInsideCrossPlatform(candidateCwd, targetDir, { allowEqual: true })) {
        const containmentErr = `Gate command cwd "${cmd.cwd}" thoát ra ngoài worktree "${targetDir}".`
        const res = {
          command: cmd.command,
          ...(cmd.label ? { label: cmd.label } : {}),
          required: cmd.required !== false,
          cwd: cmd.cwd,
          ok: false,
          exitCode: null,
          timedOut: false,
          aborted: false,
          durationMs: 0,
          stdout: '',
          stderr: containmentErr,
          stdoutTruncated: false,
          stderrTruncated: false,
          error: containmentErr,
        }
        results.push(res)
        if (cmd.required !== false && stopOnFailure) break
        continue
      }
      cmdCwd = candidateCwd
    }
    const rawRes = await runExec(cmd, {
      cwd: cmdCwd,
      timeoutMs: cmdTimeout,
      maxOutputBytes,
      signal,
      now,
    })
    const res = {
      ...rawRes,
      required: cmd.required !== false,
      ...(cmd.cwd ? { cwd: cmd.cwd } : {}),
    }
    results.push(res)
    if (!res.ok && cmd.required !== false && stopOnFailure) {
      break
    }
  }

  const totalDurationMs = Math.max(0, now() - startedAt)
  const failed = results.filter(r => !r.ok && r.required !== false)
  const status = failed.length > 0 ? 'fail' : 'pass'
  const summary = writeHostGateReport(artifactsDir, {
    runId,
    headSha,
    milestoneId,
    worktreePath: targetDir,
    status,
    ranAt: startedAt,
    durationMs: totalDurationMs,
    results,
    logger,
  })
  return { ...summary, results }
}

/**
 * Create a deterministic fast-fail verdict payload when the Host Pre-Validation
 * Gate fails, preserving `lastValidation.blockers: string[]` compatibility so
 * callers can short-circuit without burning a `validator_scrutiny` LLM turn.
 */
export function buildHostGateFailureVerdict(
  hostGate,
  {
    milestoneId = null,
    headSha = null,
    planHash = null,
    cycle = 0,
    round = 0,
    attempt = 0,
    now = Date.now,
  } = {},
) {
  if (!isPlainObject(hostGate) || hostGate.status !== 'fail') return null
  const results = Array.isArray(hostGate.results) ? hostGate.results : []
  const failedResults = results.filter(r => !r?.ok && r?.required !== false)
  const reportLoc = hostGate.reportName ? `reports/${hostGate.reportName}` : (hostGate.reportPath || 'integrationWorktree')
  const blockers = []
  const findings = []

  if (failedResults.length > 0) {
    failedResults.forEach((res, idx) => {
      const exitLabel = res.timedOut
        ? 'TIMEOUT'
        : (res.aborted ? 'ABORTED' : `exit ${res.exitCode ?? 'null'}`)
      const rawTail = String(res.stderr || res.stdout || res.error || '').trim()
      const tailSnippet = rawTail ? clipText(rawTail.split(/\r?\n/).slice(-6).join(' | '), 320) : ''
      const msg = `[HOST GATE FAIL] \`${res.command}\` (${exitLabel}, ${res.durationMs ?? 0}ms; transcript: ${reportLoc})${tailSnippet ? `: ${tailSnippet}` : ''}`
      blockers.push(msg.slice(0, 2_000))
      findings.push({
        id: `HG-${idx + 1}`,
        assertionId: '',
        severity: 'P0_CONTRACT',
        fileLine: reportLoc,
        message: msg.slice(0, 1_500),
      })
    })
  } else {
    const failedCmds = Array.isArray(hostGate.failedCommands) ? hostGate.failedCommands : []
    failedCmds.forEach((cmd, idx) => {
      const msg = `[HOST GATE FAIL] \`${cmd}\` failed (transcript: ${reportLoc})`
      blockers.push(msg)
      findings.push({
        id: `HG-${idx + 1}`,
        assertionId: '',
        severity: 'P0_CONTRACT',
        fileLine: reportLoc,
        message: msg,
      })
    })
  }
  if (blockers.length === 0) {
    blockers.push(`[HOST GATE FAIL] Host Pre-Validation Gate failed (transcript: ${reportLoc}).`)
  }

  const notes = hostGate.reportName
    ? [`Host Pre-Validation Gate transcript: reports/${hostGate.reportName}`]
    : (hostGate.reportPath ? [`Host Pre-Validation Gate transcript: ${hostGate.reportPath}`] : [])
  const totalCount = Array.isArray(hostGate.commands) ? hostGate.commands.length : results.length
  const failedCount = Math.max(failedResults.length, Array.isArray(hostGate.failedCommands) ? hostGate.failedCommands.length : 0)
  const summary = `Host Pre-Validation Gate FAILED (${failedCount}/${totalCount || failedCount} failed in ${hostGate.durationMs ?? 0}ms)${hostGate.reportName ? ` — transcript: reports/${hostGate.reportName}` : ''}. Short-circuited without invoking Scrutiny LLM.`

  const conciseGate = {
    status: hostGate.status,
    ranAt: hostGate.ranAt ?? now(),
    durationMs: hostGate.durationMs ?? 0,
    headSha: hostGate.headSha ?? headSha ?? null,
    runId: hostGate.runId ?? null,
    commands: Array.isArray(hostGate.commands) ? hostGate.commands : [],
    failedCommands: Array.isArray(hostGate.failedCommands) ? hostGate.failedCommands : [],
    reportName: hostGate.reportName ?? null,
    reportPath: hostGate.reportPath ?? null,
  }
  const at = now()
  const transitions = [
    { stage: 'host_gate', status: 'fail', verdict: 'RETRY', at, detail: `${failedCount} command(s) failed` },
    { stage: 'scrutiny', status: 'skipped', verdict: null, at, detail: 'Short-circuited by Host Pre-Validation Gate failure' },
    { stage: 'user_testing', status: 'skipped', verdict: null, at, detail: 'Short-circuited by Host Pre-Validation Gate failure' },
    { stage: 'combined', status: 'completed', verdict: 'RETRY', at },
  ]

  return {
    validatorName: 'host-gate',
    validatorKind: 'host_gate',
    childId: null,
    childIds: { scrutiny: null, userTesting: null },
    milestoneId,
    stopReason: 'host_gate_failed',
    verdict: 'RETRY',
    summary,
    blockers: blockers.slice(0, 40),
    notes,
    findings,
    assertionResults: [],
    adversarialChecks: [],
    sameModelAsWorker: false,
    hostGate: conciseGate,
    transitions,
    verdictRoundConsumed: false,
    ...(hostGate.reportName ? { reportName: hostGate.reportName } : {}),
    cycle,
    round,
    attempt,
    validatedHeadSha: headSha ?? conciseGate.headSha ?? null,
    validatedPlanHash: planHash ?? null,
    at,
  }
}

/**
 * Format verified Host Pre-Validation Gate transcript summary for injection into
 * Scrutiny / User Testing prompts as host ground truth.
 */
export function formatHostGatePromptSection(hostGate, { artifactsDir = null } = {}) {
  if (!isPlainObject(hostGate) || !hostGate.status || hostGate.status === 'skipped') return ''
  const cmds = Array.isArray(hostGate.commands) ? hostGate.commands : []
  const lines = [
    '',
    'HOST PRE-VALIDATION GATE (HOST-VERIFIED GROUND TRUTH — 0 LLM SLOTS):',
    `- Status: ${String(hostGate.status).toUpperCase()} | Head SHA: \`${hostGate.headSha ?? 'none'}\` | Duration: ${hostGate.durationMs ?? 0}ms`,
  ]
  if (hostGate.reportPath || hostGate.reportName) {
    const rel = hostGate.reportName ? `reports/${hostGate.reportName}` : hostGate.reportPath
    const full = hostGate.reportPath || (artifactsDir && hostGate.reportName ? join(artifactsDir, 'reports', hostGate.reportName) : rel)
    lines.push(`- Immutable transcript: \`${full}\` (artifact: \`${rel}\`). Read it directly for full command output; treat this as verified Host ground truth rather than Lead claims.`)
  }
  for (const c of cmds) {
    lines.push(`  - \`${c.command}\` → ${c.ok ? 'PASS' : 'FAIL'} (exit=${c.exitCode ?? 'null'}, ${c.durationMs ?? 0}ms)`)
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Round 2+ Blocker Ledger, Scope Drift Detection & Delta Audit (ADR-0014 §3)
// ---------------------------------------------------------------------------

const FILE_REF_RE = /(?:^|[\s(`'"])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+(?:\.[A-Za-z0-9_-]+)?|[A-Za-z0-9._-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|py|go|rs|yml|yaml|sh|css|html))(?:[:#]\d+)?/gu

export function extractFileRefsFromText(text) {
  const out = new Set()
  const raw = String(text ?? '')
  for (const match of raw.matchAll(FILE_REF_RE)) {
    const cleaned = String(match[1] ?? '').replace(/[:#]\d+$/u, '').replace(/^\.\//u, '').trim()
    if (cleaned && !cleaned.startsWith('http')) out.add(cleaned)
  }
  return [...out]
}

export function normalizeBlockerFingerprint(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/^\[(?:p0_contract|p1_regression|p2_edge_note|host gate fail)\]\s*/iu, '')
    .replace(/\([a-z0-9_-]+\)\s*/iu, '')
    .replace(/:\d+(?::\d+)?/gu, '')
    .replace(/[^a-z0-9_./-]+/gu, ' ')
    .trim()
    .slice(0, 240)
}

function blockerTokenSet(fp) {
  return new Set(
    String(fp ?? '')
      .split(/\s+/u)
      .filter(tok => tok.length >= 3),
  )
}

function blockersMatch(priorEntry, currentCandidate) {
  if (!priorEntry || !currentCandidate) return false
  if (priorEntry.fingerprint && priorEntry.fingerprint === currentCandidate.fingerprint) return true
  if (priorEntry.assertionId && currentCandidate.assertionId && priorEntry.assertionId !== currentCandidate.assertionId) {
    return false
  }
  const pFiles = extractFileRefsFromText(`${priorEntry.fileLine ?? ''} ${priorEntry.message ?? ''}`)
  const cFiles = extractFileRefsFromText(`${currentCandidate.fileLine ?? ''} ${currentCandidate.message ?? ''}`)
  const sharedFile = pFiles.length > 0 && pFiles.some(f => cFiles.includes(f))
  const pTokens = blockerTokenSet(priorEntry.fingerprint)
  const cTokens = blockerTokenSet(currentCandidate.fingerprint)
  if (pTokens.size === 0 || cTokens.size === 0) return false
  let overlap = 0
  for (const t of pTokens) {
    if (cTokens.has(t)) overlap++
  }
  const union = new Set([...pTokens, ...cTokens]).size
  const jaccard = union > 0 ? overlap / union : 0
  if (sharedFile && jaccard >= 0.4) return true
  if (priorEntry.assertionId && priorEntry.assertionId === currentCandidate.assertionId && jaccard >= 0.45) return true
  return jaccard >= 0.65
}

function fileMatchesBaselineScope(filePath, scopes) {
  const cleanFile = String(filePath ?? '').replaceAll('\\', '/').replace(/^\.\//u, '').trim()
  if (!cleanFile) return false
  for (const rawScope of Array.isArray(scopes) ? scopes : []) {
    const scope = String(rawScope ?? '').replaceAll('\\', '/').replace(/^\.\//u, '').trim()
    if (!scope) continue
    if (scope === '*' || scope === '.' || scope === './') return true
    if (cleanFile === scope || cleanFile.startsWith(`${scope.replace(/\/+$/u, '')}/`)) return true
    if (scope.includes('*') || scope.includes('?') || scope.includes('{')) {
      try {
        if (globToRegExp(scope).test(cleanFile)) return true
      } catch { /* ignore invalid glob */ }
    }
  }
  return false
}

/**
 * Detect `scope_drift_warning` in Round 2+ when a verdict introduces blockers
 * outside baseline milestone/assertion contracts without justification (or after
 * all prior blockers closed yet new unrelated blockers appear on untouched code).
 */
export function detectScopeDriftWarning({
  round = 1,
  priorLedger = null,
  entries = [],
  contractAssertions = [],
  touchedFiles = [],
  baselineScopes = [],
} = {}) {
  if (!Number.isInteger(round) || round < 2) {
    return { scopeDriftWarning: false, reasons: [], unrelatedBlockers: [] }
  }
  const list = Array.isArray(entries) ? entries : []
  const newlyIntroduced = list.filter(e => e.status === 'newly_introduced')
  if (newlyIntroduced.length === 0) {
    return { scopeDriftWarning: false, reasons: [], unrelatedBlockers: [] }
  }
  const priorEntries = Array.isArray(priorLedger?.entries) ? priorLedger.entries : []
  const priorOpenCount = priorEntries.filter(e => e.status !== 'resolved').length
  const persistentCount = list.filter(e => e.status === 'persistent').length
  const allPriorClosed = priorOpenCount > 0 && persistentCount === 0

  const contractIds = new Set(
    (Array.isArray(contractAssertions) ? contractAssertions : [])
      .map(a => a?.id)
      .filter(Boolean),
  )
  const touchedSet = new Set(
    (Array.isArray(touchedFiles) ? touchedFiles : [])
      .map(f => String(f ?? '').replaceAll('\\', '/').replace(/^\.\//u, '').trim())
      .filter(Boolean),
  )
  const scopes = Array.isArray(baselineScopes) ? baselineScopes : []

  const reasons = []
  const unrelatedBlockers = []
  for (const entry of newlyIntroduced) {
    const aid = typeof entry.assertionId === 'string' ? entry.assertionId.trim() : ''
    const hasValidAssertion = Boolean(aid && (contractIds.size === 0 || contractIds.has(aid)))
    const hasOutOfMilestoneAssertion = Boolean(aid && contractIds.size > 0 && !contractIds.has(aid))
    const refs = extractFileRefsFromText(`${entry.fileLine ?? ''} ${entry.message ?? ''}`)
    const touchesFixDiff = refs.some(f => touchedSet.has(f))
    const inBaselineScopes = scopes.length === 0 || refs.length === 0 || refs.some(f => fileMatchesBaselineScope(f, scopes))

    if (hasOutOfMilestoneAssertion) {
      reasons.push(`Blocker ${entry.id} cites assertion "${aid}" outside the current milestone validation contract.`)
      unrelatedBlockers.push(entry.id)
      continue
    }
    if (refs.length > 0 && !touchesFixDiff && scopes.length > 0 && !inBaselineScopes) {
      reasons.push(`Blocker ${entry.id} targets "${refs.join(', ')}" outside baseline milestone write_scopes and fix diff.`)
      unrelatedBlockers.push(entry.id)
      continue
    }
    if (allPriorClosed && !touchesFixDiff && !hasValidAssertion) {
      reasons.push(`All prior blockers closed in round ${round}, yet unrelated blocker ${entry.id} appeared without baseline assertion/fix-diff justification.`)
      unrelatedBlockers.push(entry.id)
    }
  }

  return {
    scopeDriftWarning: reasons.length > 0,
    reasons: [...new Set(reasons)].slice(0, 12),
    unrelatedBlockers: [...new Set(unrelatedBlockers)],
  }
}

/**
 * Update the durable Blocker Ledger across genuine verdict rounds (`open`,
 * `resolved`, `persistent`, `newly_introduced`). Never mutates on `ERROR`
 * infrastructure failures so transient failures cannot corrupt the ledger.
 */
export function updateBlockerLedger(
  previousLedger = null,
  {
    round = 1,
    milestoneId = null,
    headSha = null,
    prevHeadSha = null,
    verdict = 'RETRY',
    findings = [],
    blockers = [],
    contractAssertions = [],
    touchedFiles = [],
    baselineScopes = [],
    now = Date.now,
  } = {},
) {
  if (verdict === 'ERROR') {
    return previousLedger ?? null
  }
  const safeRound = Number.isInteger(round) && round >= 1 ? round : 1
  const prevEntries = Array.isArray(previousLedger?.entries) ? previousLedger.entries : []
  const priorOpen = prevEntries.filter(e => e && e.status !== 'resolved')
  const priorResolved = prevEntries.filter(e => e && e.status === 'resolved')

  // Build normalized candidate blockers from P0/P1 findings + raw blockers.
  const candidates = []
  const seenMsgs = new Set()
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!isPlainObject(f)) continue
    if (f.severity !== 'P0_CONTRACT' && f.severity !== 'P1_REGRESSION') continue
    const msg = formatFindingLine(f)
    const fp = normalizeBlockerFingerprint(msg)
    if (!fp || seenMsgs.has(fp)) continue
    seenMsgs.add(fp)
    candidates.push({
      severity: f.severity,
      assertionId: f.assertionId || null,
      fileLine: f.fileLine || null,
      fingerprint: fp,
      message: msg,
    })
  }
  for (const rawB of Array.isArray(blockers) ? blockers : []) {
    if (typeof rawB !== 'string' || !rawB.trim()) continue
    const msg = rawB.trim().slice(0, 2_000)
    const fp = normalizeBlockerFingerprint(msg)
    if (!fp || seenMsgs.has(fp)) continue
    if (candidates.some(c => c.fingerprint === fp || c.message.toLowerCase().includes(msg.toLowerCase()))) continue
    seenMsgs.add(fp)
    const refs = extractFileRefsFromText(msg)
    candidates.push({
      severity: msg.startsWith('[P0_CONTRACT]') ? 'P0_CONTRACT' : (msg.startsWith('[P1_REGRESSION]') ? 'P1_REGRESSION' : 'BLOCKER'),
      assertionId: null,
      fileLine: refs[0] ?? null,
      fingerprint: fp,
      message: msg,
    })
  }

  const nextEntries = [...priorResolved.map(e => ({ ...e }))]
  const matchedPriorIndices = new Set()
  let newSeq = 0

  for (const cand of candidates) {
    let matchedIdx = -1
    for (let i = 0; i < priorOpen.length; i++) {
      if (matchedPriorIndices.has(i)) continue
      if (blockersMatch(priorOpen[i], cand)) {
        matchedIdx = i
        break
      }
    }
    if (matchedIdx >= 0) {
      matchedPriorIndices.add(matchedIdx)
      const prev = priorOpen[matchedIdx]
      nextEntries.push({
        ...prev,
        lastSeenRound: safeRound,
        status: safeRound >= 2 ? 'persistent' : 'open',
        severity: cand.severity !== 'BLOCKER' ? cand.severity : (prev.severity ?? 'BLOCKER'),
        assertionId: cand.assertionId ?? prev.assertionId ?? null,
        fileLine: cand.fileLine ?? prev.fileLine ?? null,
        message: cand.message,
        resolvedInRound: null,
      })
    } else {
      newSeq++
      nextEntries.push({
        id: `R${safeRound}-B${newSeq}`,
        roundIntroduced: safeRound,
        lastSeenRound: safeRound,
        status: safeRound >= 2 && previousLedger ? 'newly_introduced' : 'open',
        severity: cand.severity,
        assertionId: cand.assertionId,
        fileLine: cand.fileLine,
        fingerprint: cand.fingerprint,
        message: cand.message,
        resolvedInRound: null,
      })
    }
  }

  for (let i = 0; i < priorOpen.length; i++) {
    if (matchedPriorIndices.has(i)) continue
    const prev = priorOpen[i]
    nextEntries.push({
      ...prev,
      status: 'resolved',
      resolvedInRound: safeRound,
    })
  }

  const counts = { open: 0, resolved: 0, persistent: 0, newly_introduced: 0 }
  for (const e of nextEntries) {
    if (e.status === 'resolved') counts.resolved++
    else {
      counts.open++
      if (e.status === 'persistent') counts.persistent++
      else if (e.status === 'newly_introduced') counts.newly_introduced++
    }
  }

  const drift = detectScopeDriftWarning({
    round: safeRound,
    priorLedger: previousLedger,
    entries: nextEntries,
    contractAssertions,
    touchedFiles,
    baselineScopes,
  })

  return {
    round: safeRound,
    milestoneId: milestoneId ?? null,
    headSha: headSha ?? null,
    prevHeadSha: prevHeadSha ?? previousLedger?.headSha ?? null,
    entries: nextEntries.slice(-60),
    counts,
    scopeDriftWarning: drift.scopeDriftWarning,
    scopeDriftReasons: drift.reasons,
    unrelatedBlockers: drift.unrelatedBlockers,
    updatedAt: now(),
  }
}

/**
 * Compute Round 2+ delta verification context (`prevHeadSha..currentHeadSha`
 * changed files, diff stat, prior Blocker Ledger, and impacted assertions).
 */
export async function computeValidationDeltaContext({
  plan = null,
  milestoneId = null,
  isCumulativeRound = false,
  currentHeadSha = null,
  repoPath = null,
  isGitReady = false,
  budgetKey = null,
  kind = null,
  gitDiffFn = null,
} = {}) {
  const key = budgetKey || (isCumulativeRound ? '__final__' : (milestoneId ?? DEFAULT_MILESTONE_ID))
  const normalizedKind = kind === 'scrutiny' || kind === 'user_testing' ? kind : null
  const kindKey = normalizedKind ? `${key}:${normalizedKind}` : null
  const hasOtherKindLedger = normalizedKind === 'user_testing'
    && Boolean(plan?.blockerLedgers?.[`${key}:scrutiny`])
  const fallbackRootLedger = !hasOtherKindLedger
    && plan?.blockerLedger
    && (plan.blockerLedger.milestoneId ?? null) === (milestoneId ?? null)
    && (!normalizedKind || !plan.blockerLedger.kind || plan.blockerLedger.kind === normalizedKind)
    ? plan.blockerLedger
    : null
  const priorLedger = (kindKey ? plan?.blockerLedgers?.[kindKey] : null)
    ?? (!hasOtherKindLedger ? plan?.blockerLedgers?.[key] : null)
    ?? fallbackRootLedger
  let prevHeadSha = priorLedger?.headSha ?? null
  if (!prevHeadSha && Array.isArray(plan?.validationHistory)) {
    for (let i = plan.validationHistory.length - 1; i >= 0; i--) {
      const h = plan.validationHistory[i]
      if (!h || h.verdict === 'ERROR' || h.kind === 'host_gate' || h.validatorKind === 'host_gate') continue
      if (normalizedKind && h.validatorKind && h.validatorKind !== normalizedKind) continue
      if (milestoneId && h.milestoneId && h.milestoneId !== milestoneId) continue
      if (typeof h.headSha === 'string' && h.headSha) {
        prevHeadSha = h.headSha
        break
      }
    }
  }

  const scopeMilestoneId = isCumulativeRound ? null : milestoneId
  const contract = plan ? assertionsFor(plan, { milestoneId: scopeMilestoneId }) : []
  const latestMap = plan ? latestAssertionStatuses(plan) : new Map()
  const roundNumber = priorLedger
    ? (priorLedger.round + 1)
    : (prevHeadSha ? ((plan?.roundsUsed ?? 0) + 1) : 1)

  let changedFiles = []
  let diffStat = ''
  if (prevHeadSha && currentHeadSha && prevHeadSha !== currentHeadSha && (repoPath || typeof gitDiffFn === 'function')) {
    if (typeof gitDiffFn === 'function') {
      const diffRes = await gitDiffFn({ repoPath, prevHeadSha, currentHeadSha }).catch(() => null)
      changedFiles = Array.isArray(diffRes?.changedFiles) ? diffRes.changedFiles : []
      diffStat = typeof diffRes?.diffStat === 'string' ? diffRes.diffStat : ''
    } else if (isGitReady && repoPath) {
      try {
        const gitBin = resolveGitBinary()
        if (gitBin) {
          const opts = execFilePlatformOptions({ env: buildGitEnv(), timeout: 10_000, maxBuffer: 256 * 1024 })
          const [namesRes, statRes] = await Promise.all([
            execFileAsync(gitBin, [...gitPlatformArgs(), '-C', repoPath, 'diff', '--name-only', `${prevHeadSha}..${currentHeadSha}`], opts),
            execFileAsync(gitBin, [...gitPlatformArgs(), '-C', repoPath, 'diff', '--stat', `${prevHeadSha}..${currentHeadSha}`], opts),
          ])
          changedFiles = String(namesRes?.stdout ?? '')
            .split(/\r?\n/)
            .map(s => s.trim())
            .filter(Boolean)
            .slice(0, 200)
          diffStat = clipText(String(statRes?.stdout ?? '').trim(), 2_500)
        }
      } catch {
        changedFiles = []
        diffStat = ''
      }
    }
  }

  const baselineTasks = (plan?.tasks ?? []).filter(t =>
    (!scopeMilestoneId || (t.milestoneId ?? DEFAULT_MILESTONE_ID) === scopeMilestoneId)
    && !t.supersededBy
    && t.integrationStatus !== INTEGRATION_TASK_STATUS.superseded)
  const baselineScopes = [...new Set(baselineTasks.flatMap(t => Array.isArray(t.writeScopes) ? t.writeScopes : []))]

  const previouslyPassed = []
  const impactedAssertions = []
  const untouchedPassedAssertions = []
  const openLedgerEntries = Array.isArray(priorLedger?.entries)
    ? priorLedger.entries.filter(e => e.status !== 'resolved')
    : []
  const ledgerAssertionIds = new Set(openLedgerEntries.map(e => e.assertionId).filter(Boolean))

  for (const a of contract) {
    const prev = latestMap.get(a.id)
    if (prev?.status === 'pass') {
      previouslyPassed.push(a.id)
      const linkedTaskScopes = baselineTasks
        .filter(t => Array.isArray(t.assertionIds) && t.assertionIds.includes(a.id))
        .flatMap(t => Array.isArray(t.writeScopes) ? t.writeScopes : [])
      const touchedByDiff = changedFiles.length === 0
        || ledgerAssertionIds.has(a.id)
        || changedFiles.some(f => fileMatchesBaselineScope(f, linkedTaskScopes))
      if (touchedByDiff) impactedAssertions.push(a.id)
      else untouchedPassedAssertions.push(a.id)
    } else {
      impactedAssertions.push(a.id)
    }
  }

  return {
    isDeltaRound: roundNumber >= 2 && Boolean(priorLedger || prevHeadSha),
    roundNumber,
    prevHeadSha,
    currentHeadSha,
    changedFiles,
    diffStat,
    priorLedger: priorLedger ?? null,
    openLedgerEntries,
    baselineScopes,
    previouslyPassed,
    impactedAssertions,
    untouchedPassedAssertions,
  }
}

/**
 * Format targeted Round 2+ Delta Audit & Blocker-Closure prompt section for
 * Scrutiny, preventing moving-goalpost audits on untouched code.
 */
export function buildDeltaAuditPromptSection({
  round = 2,
  deltaContext = null,
  maxChars = 6_000,
} = {}) {
  if (!deltaContext || (!deltaContext.isDeltaRound && round < 2)) return ''
  const openEntries = Array.isArray(deltaContext.openLedgerEntries) ? deltaContext.openLedgerEntries : []
  const lines = [
    '',
    `DELTA AUDIT & BLOCKER-CLOSURE MODE (ROUND ${round}):`,
    `- Previous validated head: \`${deltaContext.prevHeadSha ?? 'none'}\` -> Current head: \`${deltaContext.currentHeadSha ?? 'none'}\`.`,
  ]
  if (Array.isArray(deltaContext.changedFiles) && deltaContext.changedFiles.length > 0) {
    lines.push(`- Changed files in fix diff (${deltaContext.changedFiles.length}): ${deltaContext.changedFiles.slice(0, 40).map(f => `\`${f}\``).join(', ')}`)
  } else if (deltaContext.prevHeadSha && deltaContext.currentHeadSha && deltaContext.prevHeadSha === deltaContext.currentHeadSha) {
    lines.push('- Read-only / report-only delta (HEAD unchanged): verify closure of prior blockers in the updated candidate report.')
  }
  if (deltaContext.diffStat) {
    lines.push(`- Diff stat:\n\`\`\`\n${clipText(deltaContext.diffStat, 1_400)}\n\`\`\``)
  }
  if (openEntries.length > 0) {
    lines.push('- PRIOR BLOCKER LEDGER (verify closure of each item first):')
    for (const entry of openEntries.slice(0, 20)) {
      lines.push(`  * \`${entry.id}\` [${entry.status}] (${entry.severity ?? 'BLOCKER'}${entry.assertionId ? ` · ${entry.assertionId}` : ''}): ${clipText(entry.message, 400)}`)
    }
  } else {
    lines.push('- PRIOR BLOCKER LEDGER: 0 open blockers from prior round.')
  }
  if (Array.isArray(deltaContext.untouchedPassedAssertions) && deltaContext.untouchedPassedAssertions.length > 0) {
    lines.push(`- Untouched previously-passed assertions (do NOT re-audit untouched code): ${deltaContext.untouchedPassedAssertions.join(', ')}`)
  }
  if (Array.isArray(deltaContext.impactedAssertions) && deltaContext.impactedAssertions.length > 0) {
    lines.push(`- Target assertions to re-verify in this delta round: ${deltaContext.impactedAssertions.join(', ')}`)
  }
  lines.push(
    '- DELTA AUDIT RULES:',
    '  (a) Verify closure of every open item in the Prior Blocker Ledger above.',
    '  (b) Re-check previously passed assertions ONLY when impacted by the changed files above.',
    '  (c) Check strictly for P0_CONTRACT or P1_REGRESSION defects introduced by this fix diff.',
    '  (d) DO NOT raise unrelated P2_EDGE_NOTE blockers on untouched code (route minor edge/polish observations to `findings[]` with `severity: "P2_EDGE_NOTE"` and return `PASS_WITH_NOTES` once P0/P1 items are closed).',
  )
  return clipText(lines.join('\n'), maxChars)
}

/**
 * Compute targeted read-call budget for `validator_scrutiny` matching ADR-0014 §3
 * Zero-Inbox Scrutiny Read Budget (~50 soft wrap-up, ~80-90 hard cap).
 */
export function computeScrutinyReadBudget(changedFilesCount = 0) {
  const count = Number.isFinite(Number(changedFilesCount)) && Number(changedFilesCount) >= 0
    ? Math.floor(Number(changedFilesCount))
    : 0
  const extra = Math.min(10, Math.floor(count / 5) * 2)
  const softLimit = Math.min(60, DEFAULT_SCRUTINY_SOFT_READ_LIMIT + extra)
  const hardLimit = Math.min(90, DEFAULT_SCRUTINY_HARD_READ_LIMIT + Math.min(5, Math.floor(count / 8)))
  return { softLimit, hardLimit }
}

/**
 * Build passive zero-inbox `mission:wrapup-notice` text for `outputSchema`
 * validators (`validator_scrutiny`) without ever calling `steer()`/`followup()`.
 */
export function buildValidatorWrapUpNotice({ used = 0, hardLimit = DEFAULT_SCRUTINY_HARD_READ_LIMIT, round = 1, isDelta = false } = {}) {
  const scopeNote = isDelta || round >= 2
    ? 'Đây là vòng delta kiểm tra đóng blocker/hồi quy trên diff mới; không đọc sâu ngoài phạm vi thay đổi.'
    : 'Hãy chốt đánh giá theo Validation Contract hiện có.'
  return `[DSH Mission] Validator đã dùng ${used}/${hardLimit} lượt đọc kiểm tra. ${scopeNote} Hãy DỪNG mở rộng khảo sát và gọi ngay \`structured_output\` dựa trên bằng chứng đã xác minh.`
}

/**
 * Build the ADR-0008 zero-steer `systemPrompt.context` registration spec
 * (`mission:wrapup-notice`, `order: 660`, `required: true`) for structured validators.
 */
export function buildValidatorWrapUpContextSpec(getNoticeText) {
  return {
    name: 'mission:wrapup-notice',
    order: 660,
    required: true,
    text: typeof getNoticeText === 'function' ? getNoticeText : () => String(getNoticeText ?? ''),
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
  'recordMissionEvent',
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
  const recordMissionEvent = typeof svc.recordMissionEvent === 'function' ? svc.recordMissionEvent : null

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
    gateCommands = undefined,
    gate_commands = undefined,
    autoDetectGateCommands = false,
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
      // Budget key is resolved upfront; per-kind pre-flight exhaustion check runs
      // right after `kindPlan` is known so independent dual-kind budgets
      // (Scrutiny vs User Testing) never block each other.
      ensureValidationBudget(plan, { maxRounds, now })
      budgetKey = validationBudgetKey({
        scope: plan.validationBudget?.scope,
        milestoneId: targetMilestoneId,
        cumulative: requestedCumulative || !targetMilestoneId,
      })
      budgetState = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds })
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

      // Per-kind pre-flight budget check: only refuse if a requested validator
      // kind has already spent its independent budget on this target bucket.
      const exhaustedKinds = []
      for (const k of kindPlan.kinds) {
        const ks = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds, kind: k })
        if (ks.exhausted) exhaustedKinds.push({ kind: k, state: ks })
      }
      if (exhaustedKinds.length > 0) {
        const firstEx = exhaustedKinds[0]
        await withPlanLock(sessionId, async () => {
          markValidationBudgetBlocked(plan, budgetKey, { defaultMax: maxRounds, kind: firstEx.kind })
          await persist(agent, plan)
        })
        const scopeLabel = firstEx.state.scope === 'milestone'
          ? `milestone ${targetMilestoneId ?? '(final validation)'}`
          : 'toàn Mission'
        const kindDetails = kindPlan.kinds
          .map(k => {
            const st = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds, kind: k })
            return `${k}=${Math.max(st.attempts, st.rounds)}/${st.max}`
          })
          .join(', ')
        const reason =
          `Đã dùng hết ngân sách kiểm định cho ${scopeLabel} (${firstEx.kind} `
          + `${Math.max(firstEx.state.attempts, firstEx.state.rounds)}/${firstEx.state.max} lượt`
          + `${kindPlan.mode === 'dual' ? `; ${kindDetails}` : ''}). `
          + 'Mọi verdict ERROR/timeout đều tính vào trần này. Hãy gọi mission_complete ngay để hiển thị thẻ quyết định cho người dùng chọn "Chấp nhận & Đóng Mission (kèm cảnh báo)" hoặc "Chạy thêm 1 vòng kiểm định".'
        notifyBudgetExhausted(plan, reason, agent)
        throw new Error(reason)
      }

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

      const runId = `val-${token()}`
      const artifactsDir = plan.artifactsDir ?? artifactsFor(sessionId)?.dir ?? null
      const targetMilestoneObj = targetMilestoneId ? milestoneOf(plan, targetMilestoneId) : null
      const resolvedGateCommands = resolveHostGateCommands({
        gateCommands: gateCommands ?? gate_commands,
        plan,
        milestone: targetMilestoneObj,
        config: {
          ...(cfg ?? {}),
          ...(live ?? {}),
        },
        worktreePath: validatorCwd,
        autoDetect: Boolean(autoDetectGateCommands),
      })
      if (resolvedGateCommands.length > 0) {
        recordMissionEvent?.(sessionId, {
          kind: 'validation_start',
          from: 'integration',
          to: 'host_gate',
          status: 'running',
          label: `Host Gate started (${resolvedGateCommands.length} cmd${resolvedGateCommands.length === 1 ? '' : 's'})`,
          milestoneId: targetMilestoneId ?? undefined,
        })
      }
      const hostGateRun = await runHostPreValidationGate({
        worktreePath: validatorCwd,
        repoRoot: rootCwd,
        headSha: validationTarget.headSha ?? null,
        runId,
        milestoneId: targetMilestoneId,
        gateCommands: resolvedGateCommands.length > 0 ? resolvedGateCommands : undefined,
        autoDetect: false,
        artifactsDir,
        linkNodeModules: Boolean(integrationWorktree),
        signal,
        now,
        logger: ctx?.logger,
      })
      if (!usable(agent, plan, signal) || plan.generation !== startGen) {
        throw new Error('Mission đã đóng hoặc tạm dừng trong lúc chạy Host Pre-Validation Gate.')
      }
      const conciseHostGate = {
        status: hostGateRun.status,
        ranAt: hostGateRun.ranAt,
        durationMs: hostGateRun.durationMs,
        headSha: hostGateRun.headSha,
        runId: hostGateRun.runId,
        commands: hostGateRun.commands,
        failedCommands: hostGateRun.failedCommands,
        reportName: hostGateRun.reportName,
        reportPath: hostGateRun.reportPath,
        ...(hostGateRun.reason ? { reason: hostGateRun.reason } : {}),
      }
      plan.hostGate = conciseHostGate

      if (hostGateRun.status === 'fail') {
        const currentAttempts = plan.attemptsRun ?? roundsUsed
        const failVerdict = buildHostGateFailureVerdict(hostGateRun, {
          milestoneId: targetMilestoneId,
          headSha: validationTarget.headSha ?? null,
          planHash: plan.planHash ?? null,
          cycle: cycleAtStart,
          round: roundsUsed,
          attempt: currentAttempts,
          now,
        })
        plan.lastValidation = failVerdict
        plan.validatedCycle = -1
        plan.validatingStarting = false
        if (plan.phase === 'validating') plan.phase = 'executing'
        appendValidationHistory(plan, makeValidationHistoryEntry({
          kind: 'host_gate',
          validatorKind: 'host_gate',
          validatorName: 'host-gate',
          verdict: 'RETRY',
          milestoneId: targetMilestoneId,
          round: roundsUsed,
          attempt: currentAttempts,
          headSha: validationTarget.headSha ?? null,
          planHash: plan.planHash ?? null,
          summary: failVerdict.summary,
          stopReason: 'host_gate_failed',
          reportName: hostGateRun.reportName ?? null,
          durationMs: hostGateRun.durationMs ?? 0,
          verdictRoundConsumed: false,
          hostGate: conciseHostGate,
          at: now(),
        }))
        persist(agent, plan)
        syncMissionArtifacts(agent, plan, 'validation')
        recordMissionEvent?.(sessionId, {
          kind: 'validation_verdict',
          from: 'host_gate',
          to: 'lead',
          status: 'RETRY',
          label: `Host Gate FAILED (${hostGateRun.failedCommands?.length ?? 0} failed)`,
          milestoneId: targetMilestoneId ?? undefined,
        })
        void Promise.resolve(syncRepoMirrorForPlan?.(agent, plan)).catch(() => {})
        const budgetAttemptsNow = budgetState ? budgetState.attempts : currentAttempts
        const budgetRoundsNow = budgetState ? budgetState.rounds : roundsUsed
        const budgetUsedNow = Math.max(budgetAttemptsNow, budgetRoundsNow)
        const budgetMaxNow = budgetState ? budgetState.max : maxRounds
        return {
          validator_name: 'host-gate',
          model: 'host-deterministic',
          cwd: validatorCwd,
          ...(hostGateRun.reportPath ? { snapshot_path: hostGateRun.reportPath } : {}),
          validation_round: roundsUsed,
          validation_attempt: currentAttempts,
          rounds_used: roundsUsed,
          max_validation_rounds: maxRounds,
          ...(targetMilestoneId ? { milestone_id: targetMilestoneId } : {}),
          ...(budgetState ? {
            budget_scope: budgetState.scope,
            budget_used: budgetUsedNow,
            budget_max: budgetMaxNow,
          } : {}),
          validator_kinds: ['host_gate'],
          message: `Host Pre-Validation Gate FAILED (0 LLM slots, 0 verdict rounds burned): ${failVerdict.summary} `
            + `${failVerdict.blockers.slice(0, 3).join(' | ')}. Hãy sửa lỗi rồi gọi lại \`mission_validate\`.`,
        }
      }

      if (hostGateRun.status === 'pass') {
        const nextStage = kindPlan.kinds[0] ?? 'scrutiny'
        recordMissionEvent?.(sessionId, {
          kind: 'validation_handoff',
          from: 'host_gate',
          to: nextStage,
          status: 'pass',
          label: `Host Gate passed → ${nextStage === 'user_testing' ? 'User Testing' : 'Scrutiny'}`,
          milestoneId: targetMilestoneId ?? undefined,
        })
      }

      // Per-kind ADR-0001 attempt reservation now occurs inside `startKind(kind)`
      // on `retryIndex === 0` (AFTER Host Gate passes), so Scrutiny fast-fails
      // leave `user_testing` at 0/3 and Host Gate failures burn 0 attempts.
      let roundAttemptCounted = false
      roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? roundsUsed
      nextRound = roundsUsed + 1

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
      const deltaByKind = {}
      for (const k of kindPlan.kinds) {
        deltaByKind[k] = await computeValidationDeltaContext({
          plan,
          milestoneId: targetMilestoneId,
          isCumulativeRound,
          currentHeadSha: validationTarget.headSha ?? null,
          repoPath: validatorCwd,
          isGitReady,
          budgetKey,
          kind: k,
        })
      }
      const deltaContext = deltaByKind.scrutiny ?? deltaByKind[kindPlan.kinds[0]] ?? await computeValidationDeltaContext({
        plan,
        milestoneId: targetMilestoneId,
        isCumulativeRound,
        currentHeadSha: validationTarget.headSha ?? null,
        repoPath: validatorCwd,
        isGitReady,
        budgetKey,
      })
      const scrutinyReadBudget = computeScrutinyReadBudget(deltaContext.changedFiles.length)
      const hostGatePromptSection = conciseHostGate.status === 'pass'
        ? formatHostGatePromptSection(conciseHostGate, { artifactsDir })
        : ''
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
          hostGate: conciseHostGate,
          deltaContext,
        },
        focusAreas,
      )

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
          : (kind === 'user_testing' && !integrationWorktree
            ? '\nThis read-only/proposal milestone declares no `user_testing` runtime assertions; return `assertion_results: []`, focus your falsification on concrete consumer/API/contract correctness (routes, schemas, error handling, compatibility with real code/types), route minor wording or style suggestions to `findings[]` with `severity: "P2_EDGE_NOTE"` (notes[]), and reserve `RETRY` strictly for concrete P0_CONTRACT or P1_REGRESSION defects backed by file:line evidence.'
            : '\nThis mission/milestone declares no assertions for this validator; return `assertion_results: []` and still record concrete verification evidence in summary and `adversarial_checks`.')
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
        const findingsGuidanceLine =
          '- Populate `findings[]` = [{ id, assertion_id, severity: "P0_CONTRACT" | "P1_REGRESSION" | "P2_EDGE_NOTE", file_line, message }] (use `""` for `assertion_id`/`file_line` if unlinked): `P0_CONTRACT` / `P1_REGRESSION` map to `blockers[]` (`RETRY`); `P2_EDGE_NOTE` routes to `notes[]` without blocking `PASS_WITH_NOTES` once core `validationContract` assertions pass.'
        const scrutinyBudgetLine = kind === 'scrutiny'
          ? `- READ BUDGET & CONTAINMENT: stay targeted within ~${scrutinyReadBudget.softLimit}/${scrutinyReadBudget.hardLimit} read calls and avoid deep exploratory reads inside \`node_modules/\` unless explicitly referenced in the approved plan.`
          : null
        const bothHandoffLine = kind === 'scrutiny' && roundState.kinds.includes('user_testing')
          ? '- SEQUENTIAL `both` HANDOFF: if a `verifier: "both"` assertion requires runtime/shell execution that read-only Scrutiny cannot run and your static audit finds ZERO code defects, mark that assertion `status: "blocked"` (citing static checks + `"Requires User Testing shell execution"`), keep `blockers: []` (put handoff context in `notes[]`), and set `verdict: "RETRY"` so Host hands off cleanly to `User Testing`.'
          : (kind === 'user_testing' && roundState.handoff?.blockedBothIds?.length > 0
            ? `- SCRUTINY HANDOFF FOCUS: Scrutiny deferred shell verification of \`${roundState.handoff.blockedBothIds.join(', ')}\` — execute real runtime commands for those assertions now.`
            : null)
        let kindBlock
        if (kind === 'scrutiny') {
          kindBlock = (integrationWorktree || isGitReady)
            ? [
              '',
              'SCRUTINY VALIDATOR (adversarial read-only code/diff audit):',
              '- You are the independent code-quality and contract-coverage reviewer. Actively attempt to falsify the candidate report rather than rubber-stamping Worker/Lead claims.',
              `- You may read the mission artifacts directory and the integrated worktree using ${fsToolsLabel}, and \`mission_git_inspect\` (for \`git status\`/\`log\`/\`diff\`/\`show\`/\`changed_files\`). Shell (${shellLabel}) and file mutations are blocked.`,
              ...(fsCheatLine ? [fsCheatLine] : []),
              ...(scrutinyBudgetLine ? [scrutinyBudgetLine] : []),
              findingsGuidanceLine,
              ...(bothHandoffLine ? [bothHandoffLine] : []),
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
              ...(scrutinyBudgetLine ? [scrutinyBudgetLine] : []),
              findingsGuidanceLine,
              ...(bothHandoffLine ? [bothHandoffLine] : []),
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
              findingsGuidanceLine,
              ...(bothHandoffLine ? [bothHandoffLine] : []),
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
                findingsGuidanceLine,
                ...(bothHandoffLine ? [bothHandoffLine] : []),
                '- Document this read-only/no-shell environment limitation explicitly in `notes[]` and cite concrete observed file contents/lines instead of speculating about runtime behavior.',
                strictIndependenceLine,
                '- Report optional durable `knowledge_notes` for knowledge.md.',
              ].join('\n')
              : [
                '',
                'USER TESTING VALIDATOR (adversarial read-only workspace verification):',
                '- This workspace is not a Git repository; strict read-only verification applies directly on the workspace directory (shell commands are unavailable).',
                `- Verify deliverables, tests, and edge/error paths directly using ${fsToolsLabel} and the mission artifacts directory. Shell commands (${shellLabel}) and file mutations are blocked.`,
                findingsGuidanceLine,
                ...(bothHandoffLine ? [bothHandoffLine] : []),
                '- Document this read-only/no-shell environment limitation explicitly in `notes[]` and cite concrete observed file contents/lines instead of speculating about runtime behavior.',
                strictIndependenceLine,
                '- Report optional durable `knowledge_notes` for knowledge.md.',
              ].join('\n'))
        }
        const artifactBlock = artifactsDir
          ? `\nMISSION ARTIFACTS: \`${artifactsDir}\` (plan.md, validation-contract.md, tasks.json, knowledge.md, reports/). Read them directly.`
          : ''
        const hostGateBlock = hostGatePromptSection && !basePrompt.includes('HOST PRE-VALIDATION GATE')
          ? hostGatePromptSection
          : ''
        const kindDelta = deltaByKind[kind] ?? deltaContext
        const kindDeltaPromptSection = buildDeltaAuditPromptSection({
          round: kindDelta?.priorLedger ? (kindDelta.roundNumber ?? nextRound) : (kindDelta?.isDeltaRound ? nextRound : 1),
          deltaContext: kindDelta,
        })
        const deltaBlock = kindDeltaPromptSection && !basePrompt.includes('DELTA AUDIT & BLOCKER-CLOSURE')
          ? kindDeltaPromptSection
          : ''
        const maxPromptChars = Number.isSafeInteger(live.maxDispatchPromptChars) && live.maxDispatchPromptChars >= 16_000
          ? live.maxDispatchPromptChars
          : MAX_DPROMPT
        const composed = `${basePrompt}${hostGateBlock}${deltaBlock}\n${kindBlock}\n${assertionBlock}${artifactBlock}`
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
        hostGate: conciseHostGate,
        handoff: null,
        transitions: [
          {
            stage: 'host_gate',
            status: conciseHostGate.status,
            verdict: conciseHostGate.status === 'pass' ? 'PASS' : null,
            at: conciseHostGate.ranAt,
            durationMs: conciseHostGate.durationMs,
          },
        ],
      }
      round = roundState

      const mergeSideAssertions = () => mergeCombinedAssertionResults({
        scrutinyResults: roundState.results.scrutiny?.assertionResults ?? [],
        userTestingResults: roundState.results.user_testing?.assertionResults ?? [],
        orderedResults: Object.values(roundState.results).flatMap(r => Array.isArray(r?.assertionResults) ? r.assertionResults : []),
      })

      const recordKind = (kind, outcome) => {
        const jobForKind = roundState.jobs[kind]
        const durationMs = Number.isFinite(Number(jobForKind?.startedAt))
          ? Math.max(0, now() - Number(jobForKind.startedAt))
          : null
        const retriesForKind = kindTransientRetries[kind] ?? 0
        const side = {
          kind,
          verdict: outcome.verdict ?? null,
          summary: outcome.summaryText ?? '',
          assertionResults: outcome.assertionResults ?? [],
          findings: outcome.findings ?? [],
          at: now(),
          startedAt: jobForKind?.startedAt ?? null,
          durationMs,
          childId: jobForKind?.childId ?? null,
          validatorName: jobForKind?.name ?? outcome.name ?? null,
          route: jobForKind?.route ? formatRoute(jobForKind.route) : null,
          headSha: validationTarget.headSha ?? null,
          planHash: plan.planHash ?? null,
          skipped: Boolean(outcome.skipped),
          ...(outcome.deferredToUserTesting ? { deferredToUserTesting: true } : {}),
          ...(retriesForKind > 0 ? { infraRetryCount: retriesForKind } : {}),
          ...(outcome.infraFailure?.isInfraFailure ? { infraFailure: outcome.infraFailure } : {}),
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
          ...(snapshotSha256 ? { snapshotSha256 } : {}),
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
          infraRetry: Boolean(retriesForKind > 0 || outcome.infraFailure?.isInfraFailure),
          infraRetryCount: retriesForKind,
          verdictRoundConsumed: outcome.verdict !== 'ERROR',
          deferredToUserTesting: Boolean(outcome.deferredToUserTesting),
        }))
        if (Array.isArray(outcome.knowledgeNotes) && outcome.knowledgeNotes.length > 0) {
          artifactsFor(sessionId)?.appendKnowledge(outcome.knowledgeNotes, { source: `validator:${kind}` })
        }
      }

      const finishRound = () => {
        if (roundState.finalized) return
        roundState.finalized = true
        try {
          const activeKinds = Object.keys(roundState.results).filter(kind => !roundState.results[kind]?.skipped)
          const mergedAssertionsPre = mergeSideAssertions()
          let handoffResolved = false
          if (
            roundState.handoff
            && roundState.results.scrutiny?.deferredToUserTesting
            && roundState.results.user_testing
            && isPassingValidatorVerdict(roundState.results.user_testing.verdict)
            && !mergedAssertionsPre.some(item => item.status === 'fail' || item.status === 'blocked')
          ) {
            handoffResolved = true
            const shellOnly = new Set(roundState.handoff.shellOnlyBlockers ?? [])
            if (shellOnly.size > 0 && Array.isArray(roundState.results.scrutiny.blockers)) {
              const moved = []
              roundState.results.scrutiny.blockers = roundState.results.scrutiny.blockers.filter(b => {
                if (shellOnly.has(b)) {
                  moved.push(`Resolved in User Testing: ${b}`)
                  return false
                }
                return true
              })
              roundState.results.scrutiny.notes = [...(roundState.results.scrutiny.notes ?? []), ...moved]
            }
            if (Array.isArray(roundState.results.scrutiny.findings) && roundState.handoff.blockedBothIds?.length > 0) {
              const blockedIdSet = new Set(roundState.handoff.blockedBothIds)
              roundState.results.scrutiny.findings = roundState.results.scrutiny.findings.map(f =>
                (f.severity === 'P0_CONTRACT' || f.severity === 'P1_REGRESSION')
                && (!f.assertionId || blockedIdSet.has(f.assertionId))
                && SHELL_UNAVAILABLE_BLOCKER_RE.test(`${f.message ?? ''} ${f.fileLine ?? ''}`)
                  ? { ...f, severity: 'P2_EDGE_NOTE' }
                  : f)
            }
            if (plan.scrutinyValidation) {
              plan.scrutinyValidation = {
                ...plan.scrutinyValidation,
                verdict: 'PASS_WITH_NOTES',
                resolvedByUserTesting: true,
              }
            }
            if (!allowUnmerged) {
              const resolvedScrutinyArgs = {
                kind: 'scrutiny',
                verdict: 'PASS_WITH_NOTES',
                at: now(),
                headSha: validationTarget.headSha ?? null,
                planHash: plan.planHash ?? null,
                summary: `${roundState.results.scrutiny.summaryText ?? ''}\n[Resolved by User Testing shell verification]`.trim(),
              }
              if (targetMilestoneId) {
                const targetAssertionIds = isCumulativeRound
                  ? new Set(assertionsFor(plan, { milestoneId: targetMilestoneId }).map(item => item.id))
                  : null
                const milestoneAssertions = targetAssertionIds
                  ? (roundState.results.scrutiny.assertionResults ?? []).filter(item => targetAssertionIds.has(item.id))
                  : (roundState.results.scrutiny.assertionResults ?? [])
                recordMilestoneValidation(plan, targetMilestoneId, {
                  ...resolvedScrutinyArgs,
                  assertionResults: milestoneAssertions,
                })
                const utRes = roundState.results.user_testing
                const utMilestoneAssertions = targetAssertionIds
                  ? (utRes.assertionResults ?? []).filter(item => targetAssertionIds.has(item.id))
                  : (utRes.assertionResults ?? [])
                recordMilestoneValidation(plan, targetMilestoneId, {
                  kind: 'user_testing',
                  verdict: utRes.verdict,
                  at: now(),
                  headSha: validationTarget.headSha ?? null,
                  planHash: plan.planHash ?? null,
                  summary: utRes.summaryText ?? '',
                  assertionResults: utMilestoneAssertions,
                })
              }
              if (isCumulativeRound) {
                recordCumulativeValidation(plan, {
                  ...resolvedScrutinyArgs,
                  assertionResults: roundState.results.scrutiny.assertionResults ?? [],
                })
                recordCumulativeValidation(plan, {
                  kind: 'user_testing',
                  verdict: roundState.results.user_testing.verdict,
                  at: now(),
                  headSha: validationTarget.headSha ?? null,
                  planHash: plan.planHash ?? null,
                  summary: roundState.results.user_testing.summaryText ?? '',
                  assertionResults: roundState.results.user_testing.assertionResults ?? [],
                })
              }
            }
          }

          const combined = combineValidatorResults({
            mode: roundState.mode,
            kinds: activeKinds,
            results: roundState.results,
            handoffResolved,
          })
          roundState.transitions.push({
            stage: 'combined',
            status: combined.verdict === 'ERROR' ? 'error' : 'completed',
            verdict: combined.verdict,
            at: now(),
          })
          const verdictRoundConsumed = combined.verdict !== 'ERROR'
          // ERROR/timeout consumes the attempt (reserved per kind before spawn)
          // while non-ERROR verdicts count a verdict round per kind in settleKind
          // and advance global `roundsUsed` once per round here.
          if (verdictRoundConsumed) {
            plan.roundsUsed = (plan.roundsUsed ?? 0) + 1
            plan.validationAttempts = plan.roundsUsed
            if (budgetKey) {
              budgetState = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds })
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
          const findings = Object.values(roundState.results)
            .flatMap(result => Array.isArray(result?.findings) ? result.findings : [])
            .slice(0, MAX_FINDINGS)
          const adversarialChecks = [...new Set(
            Object.values(roundState.results).flatMap(result =>
              Array.isArray(result?.adversarialChecks) ? result.adversarialChecks : []),
          )].slice(0, 24)
          const combinedKinds = activeKinds
          const assertionResultsForReport = mergeSideAssertions()

          // Per-kind & combined Blocker Ledger + Scope Drift Detection (NEVER corrupt on ERROR).
          const ledgerBaseKey = budgetKey || (isCumulativeRound ? '__final__' : (targetMilestoneId ?? DEFAULT_MILESTONE_ID))
          if (verdictRoundConsumed) {
            if (!isPlainObject(plan.blockerLedgers)) plan.blockerLedgers = {}
            for (const kind of activeKinds) {
              const outcomeForKind = roundState.results[kind]
              if (!outcomeForKind || outcomeForKind.verdict === 'ERROR') continue
              const kindDelta = deltaByKind[kind] ?? deltaContext
              const kindLedger = updateBlockerLedger(kindDelta?.priorLedger ?? null, {
                round: kindDelta?.roundNumber ?? plan.roundsUsed,
                milestoneId: targetMilestoneId,
                headSha: validationTarget.headSha ?? null,
                prevHeadSha: kindDelta?.prevHeadSha ?? null,
                verdict: outcomeForKind.verdict,
                findings: Array.isArray(outcomeForKind.findings) ? outcomeForKind.findings : [],
                blockers: Array.isArray(outcomeForKind.blockers) ? outcomeForKind.blockers : [],
                contractAssertions,
                touchedFiles: kindDelta?.changedFiles ?? [],
                baselineScopes: kindDelta?.baselineScopes ?? [],
                now,
              })
              kindLedger.kind = kind
              plan.blockerLedgers[`${ledgerBaseKey}:${kind}`] = kindLedger
            }
          }
          const nextLedger = verdictRoundConsumed
            ? updateBlockerLedger(deltaContext.priorLedger, {
              round: plan.roundsUsed,
              milestoneId: targetMilestoneId,
              headSha: validationTarget.headSha ?? null,
              prevHeadSha: deltaContext.prevHeadSha,
              verdict: combined.verdict,
              findings,
              blockers,
              contractAssertions,
              touchedFiles: deltaContext.changedFiles,
              baselineScopes: deltaContext.baselineScopes,
              now,
            })
            : deltaContext.priorLedger
          if (verdictRoundConsumed && nextLedger) {
            if (!isPlainObject(plan.blockerLedgers)) plan.blockerLedgers = {}
            plan.blockerLedgers[ledgerBaseKey] = nextLedger
            plan.blockerLedger = nextLedger
          }
          const scopeDriftWarning = Boolean(verdictRoundConsumed && nextLedger?.scopeDriftWarning)
          const scopeDriftReasons = verdictRoundConsumed && Array.isArray(nextLedger?.scopeDriftReasons)
            ? nextLedger.scopeDriftReasons
            : []
          const totalInfraRetries = (kindTransientRetries.scrutiny ?? 0) + (kindTransientRetries.user_testing ?? 0)
          const firstInfraFailure = Object.values(roundState.results).find(r => r?.infraFailure?.isInfraFailure)?.infraFailure ?? null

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
              findings,
              hostGate: conciseHostGate,
              blockerLedger: nextLedger,
              scopeDriftWarning,
              scopeDriftReasons,
              transitions: roundState.transitions,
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
            ...(findings.length > 0 ? { findings } : {}),
            ...(conciseHostGate.status !== 'skipped' ? { hostGate: conciseHostGate } : {}),
            ...(nextLedger ? { blockerLedger: nextLedger } : {}),
            ...(scopeDriftWarning ? {
              scopeDriftWarning: true,
              scope_drift_warning: true,
              scopeDriftReasons,
            } : {}),
            transitions: roundState.transitions,
            verdictRoundConsumed,
            ...(totalInfraRetries > 0 ? { infraRetries: totalInfraRetries } : {}),
            ...(firstInfraFailure ? { infraFailure: firstInfraFailure } : {}),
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
          const lastStage = activeKinds.length > 0 ? activeKinds[activeKinds.length - 1] : 'validator'
          recordMissionEvent?.(sessionId, {
            kind: 'validation_verdict',
            from: lastStage,
            to: 'lead',
            status: combined.verdict,
            label: `Validation verdict: ${combined.verdict}${targetMilestoneId ? ` (${targetMilestoneId})` : ''}`,
            milestoneId: targetMilestoneId ?? undefined,
            childId: plan.lastValidation?.childId ?? undefined,
          })
          void Promise.resolve(syncRepoMirrorForPlan?.(agent, plan)).catch(() => {})
          if (snapshotPath) {
            try { artifactsFor(sessionId)?.mirrorReport({ kind: 'validator', runId, sourcePath: snapshotPath }) } catch { /* best-effort */ }
          }
          const validatorReportPath = reportName && artifactsFor(sessionId)?.reportsDir
            ? join(artifactsFor(sessionId).reportsDir, reportName)
            : null
          const neededAfter = budgetKey
            ? neededValidationKindsForKey(plan, budgetKey)
            : []
          const pendingValidatorKinds = !(milestoneValidated && cumulativeValidated)
            ? neededAfter
            : []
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
            milestoneValidated: Boolean(milestoneValidated && cumulativeValidated),
            validationMode: plan.validationMode ?? roundState.mode,
            pendingValidatorKinds,
            ...(scopeDriftWarning ? { scope_drift_warning: true, scopeDriftReasons } : {}),
            ...(reportName ? { reportName } : {}),
            ...(validatorReportPath ? { reportPath: validatorReportPath } : {}),
          }, { immediate: true })
          const postExhausted = !allPassed && isValidationBudgetExhausted(plan, { defaultMax: maxRounds })
          if (postExhausted) {
            const postBudget = budgetKey
              ? validationBudgetState(plan, budgetKey, { defaultMax: maxRounds })
              : null
            const scopeLabel = postBudget?.scope === 'milestone'
              ? `của ${postBudget.key === '__final__' ? 'vòng nghiệm thu cuối' : postBudget.key}`
              : 'toàn Mission'
            const perKindSummary = kindPlan.mode === 'dual' && budgetKey
              ? VALIDATION_BUDGET_KINDS
                .map(k => {
                  const ks = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds, kind: k })
                  return `${k} ${Math.max(ks.attempts, ks.rounds)}/${ks.max}`
                })
                .join(', ')
              : null
            const countSummary = perKindSummary
              ? `(${perKindSummary})`
              : (postBudget ? `${Math.max(postBudget.attempts, postBudget.rounds)}/${postBudget.max} lượt` : '')
            const exhaustedReason =
              `Đã dùng hết ngân sách kiểm định ${scopeLabel} ${countSummary} `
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
        if (shouldConsumeVerdictRound(outcome) && budgetKey) {
          budgetState = recordValidationBudgetRound(plan, budgetKey, { defaultMax: maxRounds, kind })
        }
        roundState.transitions.push({
          stage: kind,
          status: outcome.deferredToUserTesting
            ? 'blocked_handoff'
            : (outcome.verdict === 'ERROR' ? 'error' : 'completed'),
          verdict: outcome.verdict ?? null,
          at: now(),
        })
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
        const allowHandoff = Boolean(outcome.deferredToUserTesting)
        const index = roundState.kinds.indexOf(kind)
        const nextKind = index >= 0 ? roundState.kinds[index + 1] : undefined
        if (!passing && !allowHandoff && nextKind) {
          // Fail fast: don't burn User Testing tokens after a failed Scrutiny,
          // unless Scrutiny only blocked on shell-required `both` assertions.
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
          roundState.transitions.push({
            stage: nextKind,
            status: 'skipped',
            verdict: null,
            at: now(),
            detail: plan.userTestingValidation.summary,
          })
          return finishRound()
        }
        if (nextKind) {
          recordMissionEvent?.(sessionId, {
            kind: 'validation_handoff',
            from: kind,
            to: nextKind,
            status: allowHandoff ? 'deferred' : 'pass',
            label: allowHandoff
              ? 'Scrutiny deferred shell assertions → User Testing'
              : `${kind === 'scrutiny' ? 'Scrutiny' : kind} passed → ${nextKind === 'user_testing' ? 'User Testing' : nextKind}`,
            milestoneId: targetMilestoneId ?? undefined,
            childId: job?.childId ?? undefined,
          })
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
              findings: [],
              stopReason: 'error',
              name: nextKind,
            }
            recordKind(nextKind, roundState.results[nextKind])
            roundState.transitions.push({
              stage: nextKind,
              status: 'error',
              verdict: 'ERROR',
              at: now(),
            })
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
        if (retryIndex === 0 && budgetKey) {
          await withPlanLock(sessionId, async () => {
            if (isClosed() || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen
              || plan.phase === 'completed' || plan.paused) {
              throw new Error('Mission đã đóng hoặc tạm dừng trước khi đặt trước lượt kiểm định.')
            }
            const reserved = reserveValidationAttempt(plan, budgetKey, { defaultMax: maxRounds, kind })
            if (!reserved.ok) {
              markValidationBudgetBlocked(plan, budgetKey, { defaultMax: maxRounds, kind })
              const kindSt = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds, kind })
              const reason =
                `Đã dùng hết ngân sách kiểm định ${kindSt.scope === 'milestone' ? `của ${budgetKey === '__final__' ? 'vòng nghiệm thu cuối' : budgetKey}` : 'toàn Mission'} `
                + `(${kind} ${Math.max(reserved.attempts, reserved.rounds)}/${reserved.max} lượt); không thể khởi chạy thêm Validator. `
                + 'Hãy gọi mission_complete để mở thẻ quyết định của người dùng.'
              notifyBudgetExhausted(plan, reason, agent)
              throw new Error(reason)
            }
            clearValidationBudgetBlocked(plan, { defaultMax: maxRounds })
            if (!roundAttemptCounted) {
              const currentRounds = plan.roundsUsed ?? plan.validationAttempts ?? 0
              plan.attemptsRun = Math.max(plan.attemptsRun ?? currentRounds, currentRounds) + 1
              attemptAtStart = plan.attemptsRun
              roundAttemptCounted = true
            }
            budgetState = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds })
            plan.lastValidationDiagnostic = Boolean(allowUnmerged)
            await persist(agent, plan)
          })
        }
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
          ...(kind === 'scrutiny' ? {
            scrutinyReadBudget,
            wrapUpNoticeChannel: 'mission:wrapup-notice',
          } : {}),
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
        const fromStage = kind === 'user_testing' && roundState.results.scrutiny
          ? 'scrutiny'
          : (conciseHostGate.status === 'pass' ? 'host_gate' : 'integration')
        const kindLabel = kind === 'user_testing' ? 'User Testing' : 'Scrutiny'
        recordMissionEvent?.(sessionId, {
          kind: 'validation_start',
          from: fromStage,
          to: kind,
          status: retryIndex > 0 ? 'retry' : 'running',
          label: retryIndex > 0
            ? `${kindLabel} retry #${retryIndex} (@${job.name})`
            : `${kindLabel} started (@${job.name})`,
          milestoneId: targetMilestoneId ?? undefined,
          childId: job.childId ?? undefined,
        })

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
                findings: [],
                stopReason: 'error',
                name: job.name,
              }
            }
            const infra = classifyValidatorInfraFailure(res, outcome, capturedChildError, { expectStructured: true })
            if (infra.isInfraFailure) {
              if (infra.retryable) {
                const retried = await attemptTransientValidatorRetry(kind, job, {
                  summary: infra.reason,
                  retryAfterMs: infra.retryAfterMs,
                })
                if (retried) return
              }
              const retriesUsed = kindTransientRetries[kind] ?? 0
              const exhaustedMsg = retriesUsed > 0
                ? `Validator ${kind} gặp lỗi hạ tầng (${infra.category}) sau ${retriesUsed}/${transientCfg.maxRetries} lần thử lại: ${infra.reason}`
                : (infra.category === 'transient_upstream'
                  ? `Validator ${kind} gặp lỗi upstream tạm thời: ${infra.reason}`
                  : (outcome.summaryText || infra.reason))
              outcome = {
                ...outcome,
                verdict: 'ERROR',
                stopReason: infra.category === 'empty_output' || infra.category === 'invalid_structured_json'
                  ? 'invalid_output'
                  : (outcome.stopReason ?? 'error'),
                summaryText: exhaustedMsg,
                blockers: [exhaustedMsg],
                assertionResults: [],
                infraFailure: infra,
              }
            }
            try {
              // Host-side integrity check for black-box User Testing.
              if (kind === 'user_testing' && userTestingIsolated && outcome.verdict !== 'ERROR') {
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

                if (kind === 'scrutiny' && failClosedErrors.length === 0) {
                  const kIdx = roundState.kinds.indexOf(kind)
                  const nextK = kIdx >= 0 ? roundState.kinds[kIdx + 1] : undefined
                  const handoffCheck = canHandoffScrutinyToUserTesting({
                    outcome,
                    evaluation,
                    plan,
                    milestoneId: targetMilestoneId,
                    isCumulativeRound,
                    nextKind: nextK,
                    userTestingRunnable: true,
                  })
                  if (handoffCheck.handoff) {
                    outcome.deferredToUserTesting = true
                    outcome.blockedBothIds = handoffCheck.blockedBothIds
                    outcome.shellOnlyBlockers = handoffCheck.shellOnlyBlockers
                    roundState.handoff = handoffCheck
                  }
                }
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
                findings: [],
                stopReason: 'error',
                name: job.name,
              }
            }
            await settleKind(kind, outcome)
          },
          async errReason => {
            if (job.finished || job.terminalSettled) return
            const capturedChildError = svc.getTrackedChildError?.(job.runId, job.childId) ?? null
            const infra = classifyValidatorInfraFailure(errReason, { stopReason: 'error', verdict: 'ERROR', summaryText: extractErrorMessage(errReason) }, capturedChildError, { expectStructured: false })
            if (infra.isInfraFailure && infra.retryable) {
              const retried = await attemptTransientValidatorRetry(kind, job, {
                summary: infra.reason,
                retryAfterMs: infra.retryAfterMs,
              })
              if (retried) return
              const retriesUsed = kindTransientRetries[kind] ?? 0
              const exhaustedMsg = retriesUsed > 0
                ? `Validator ${kind} gặp lỗi upstream tạm thời sau ${retriesUsed}/${transientCfg.maxRetries} lần thử lại: ${infra.reason}`
                : `Validator ${kind} gặp lỗi upstream tạm thời: ${infra.reason}`
              await settleKind(kind, {
                verdict: 'ERROR',
                summaryText: exhaustedMsg,
                assertionResults: [],
                blockers: [exhaustedMsg],
                notes: [],
                findings: [],
                infraFailure: infra,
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
              findings: [],
              infraFailure: infra,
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
      const firstKindKey = kindPlan.kinds[0]
      const activeKindBudget = budgetKey
        ? validationBudgetState(plan, budgetKey, { defaultMax: maxRounds, kind: firstKindKey })
        : null
      const siblingKindBudget = kindPlan.mode === 'dual' && budgetKey
        ? validationBudgetState(plan, budgetKey, {
          defaultMax: maxRounds,
          kind: firstKindKey === 'scrutiny' ? 'user_testing' : 'scrutiny',
        })
        : null
      const budgetAttemptsNow = activeKindBudget ? activeKindBudget.attempts : attemptAtStart
      const budgetRoundsNow = activeKindBudget ? activeKindBudget.rounds : roundsUsed
      const budgetUsedNow = Math.max(budgetAttemptsNow, budgetRoundsNow)
      const budgetMaxNow = activeKindBudget ? activeKindBudget.max : maxRounds
      const dualDetail = kindPlan.mode === 'dual' && activeKindBudget && siblingKindBudget
        ? ` [S:${firstKindKey === 'scrutiny' ? `${Math.max(activeKindBudget.attempts, activeKindBudget.rounds)}/${activeKindBudget.max}` : `${Math.max(siblingKindBudget.attempts, siblingKindBudget.rounds)}/${siblingKindBudget.max}`}, UT:${firstKindKey === 'user_testing' ? `${Math.max(activeKindBudget.attempts, activeKindBudget.rounds)}/${activeKindBudget.max}` : `${Math.max(siblingKindBudget.attempts, siblingKindBudget.rounds)}/${siblingKindBudget.max}`}]`
        : ''
      const budgetSummaryText = budgetState?.scope === 'milestone'
        ? `ngân sách ${targetLabel}: ${firstKindKey} lượt ${budgetAttemptsNow}/${budgetMaxNow}, đã có ${budgetRoundsNow}/${budgetMaxNow} vòng verdict${dualDetail} · tổng toàn Mission: ${attemptAtStart} lượt/${roundsUsed} vòng`
        : `lượt ${attemptAtStart}/${maxRounds}, đã có ${roundsUsed}/${maxRounds} vòng verdict cho ${targetLabel}${dualDetail}`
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
