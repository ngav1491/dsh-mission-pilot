// Dual independent Validators (P1-2): Scrutiny (read-only code/diff audit) and
// User Testing (isolated black-box assertion checks).
//
// This module owns the validator-mode/kind resolution, the structured
// assertion-level output contract, and the pure logic that combines validator
// outcomes into one round verdict. Spawning, guards and persistence stay in
// index.js / guard.js so this module remains easy to test.

export const VALIDATOR_MODES = Object.freeze(['dual', 'single'])
export const VALIDATOR_KINDS = Object.freeze(['scrutiny', 'user_testing'])
export const VALIDATOR_REQUEST_KINDS = Object.freeze(['scrutiny', 'user_testing', 'both'])
export const VALIDATOR_VERDICTS = Object.freeze(['PASS', 'PASS_WITH_NOTES', 'RETRY'])
export const MAX_VALIDATION_HISTORY = 30
export const MAX_KNOWLEDGE_NOTES = 20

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
    knowledge_notes: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'summary'],
  additionalProperties: false,
})

const ALLOWED_STRUCTURED_KEYS = new Set([
  'verdict', 'summary', 'blockers', 'notes', 'assertion_results', 'knowledge_notes',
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
  const knowledgeNotes = structured.knowledge_notes === undefined ? [] : strings(structured.knowledge_notes, MAX_KNOWLEDGE_NOTES)
  if (structured.knowledge_notes !== undefined && !Array.isArray(structured.knowledge_notes)) return null
  return {
    verdict: structured.verdict,
    summary: structured.summary.trim(),
    blockers: strings(structured.blockers),
    notes: strings(structured.notes),
    assertionResults: parsedAssertions.results,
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
  verdict,
  milestoneId = null,
  round = null,
  attempt = null,
  headSha = null,
  planHash = null,
  assertionResults = [],
  summary = '',
  at = Date.now(),
  stopReason = 'completed',
} = {}) {
  return {
    kind,
    verdict,
    milestoneId,
    round,
    attempt,
    headSha,
    planHash,
    stopReason,
    summary: String(summary ?? '').slice(0, 2_000),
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
