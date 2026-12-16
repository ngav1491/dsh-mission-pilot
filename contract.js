// Factory-style milestones, validation contracts, assertion-level evidence and
// milestone-aware planning gates.
//
// Everything in this module is pure and synchronous so the same rules apply to
// plan proposals, task dispatch, validation settlement, fix tasks and the
// externalized mission artifacts. No DSH host APIs are touched here.
import { createHash } from 'node:crypto'

export const DEFAULT_MILESTONE_ID = 'M1'
export const SYNTHESIZED_BASELINE_ASSERTION_ID = 'OBJ-AUTO-01'
export const MAX_MILESTONES = 32
export const MAX_ASSERTIONS = 256
export const MAX_MISSION_TASKS_TOTAL = 32
export const MAX_FIX_TASKS_PER_REQUEST = 16

export const MILESTONE_STATUSES = Object.freeze(['pending', 'active', 'validated', 'failed'])
export const ASSERTION_STATUSES = Object.freeze(['pass', 'fail', 'blocked'])
export const ASSERTION_VERIFIERS = Object.freeze(['scrutiny', 'user_testing', 'both'])

const MILESTONE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u
const ASSERTION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u
const TASK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Deterministic JSON: object keys sorted, arrays kept in order. */
export function canonicalStringify(value) {
  if (Array.isArray(value)) return `[${value.map(item => canonicalStringify(item)).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function text(value, label, { max = 12_000, required = false } = {}) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (required && !raw) throw new Error(`${label} không được rỗng.`)
  if (raw.length > max) throw new Error(`${label} vượt quá ${max.toLocaleString('vi-VN')} ký tự.`)
  return raw
}

function exactId(value, label, regex, max) {
  const raw = String(value ?? '').trim()
  if (!raw || !regex.test(raw)) {
    throw new Error(`${label} "${raw || '(rỗng)'}" không hợp lệ (tối đa ${max} ký tự chữ/số/gạch nối).`)
  }
  return raw
}

/**
 * Validate raw write_scopes at plan/fix-task time: reject absolute paths,
 * path traversal (`..`), and glob patterns (`src/*.ts`, `src/**`, `?`, `[...]`)
 * because post-task scope enforcement is prefix-based (standalone `*` / `.`
 * remains allowed as repo-wide marker).
 */
export function validateRawWriteScopes(scopes, taskId) {
  if (!Array.isArray(scopes)) return
  for (const raw of scopes) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (trimmed === '*' || trimmed === '.' || trimmed === './') continue
    if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/u.test(trimmed)) {
      throw new Error(
        `Task "${taskId}" khai báo write_scopes "${trimmed}" là đường dẫn tuyệt đối; `
        + 'chỉ chấp nhận đường dẫn tương đối tính từ gốc workspace (ví dụ "src/auth" hoặc "src/app.ts").',
      )
    }
    if (/[*?[\]{}]/.test(trimmed)) {
      throw new Error(
        `Task "${taskId}" khai báo write_scopes "${trimmed}" chứa ký tự glob (*, ?, [, ]). `
        + 'Hệ thống kiểm tra write_scopes theo tiền tố thư mục/tệp; hãy khai báo thư mục hoặc tệp cụ thể (ví dụ "src" hoặc "src/app.ts", hoặc "*" cho toàn repo).',
      )
    }
    const normalized = trimmed.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
    if (!normalized || normalized.split('/').some(seg => !seg || seg === '.' || seg === '..')) {
      throw new Error(`Task "${taskId}" khai báo write_scopes "${trimmed}" chứa đoạn đường dẫn không hợp lệ ("." hoặc "..").`)
    }
  }
}

/**
 * Normalize repo-relative write scopes. Repo-wide markers (`*`, `.`) are kept so
 * scope enforcement can treat them as whole-repository declarations.
 */
export function sanitizeWriteScopes(scopes) {
  if (!Array.isArray(scopes)) return []
  const seen = new Set()
  const clean = []
  for (const raw of scopes) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (trimmed === '*' || trimmed === '.' || trimmed === './') {
      if (!seen.has(trimmed)) {
        seen.add(trimmed)
        clean.push(trimmed)
      }
      continue
    }
    if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/u.test(trimmed)) continue
    if (/[*?[\]{}]/.test(trimmed)) continue
    const normalized = trimmed
      .replaceAll('\\', '/')
      .replace(/^(?:\.\/)+/u, '')
      .replace(/\/+$/u, '')
    if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/u.test(normalized)) continue
    const parts = normalized.split('/')
    if (parts.some(seg => !seg || seg === '.' || seg === '..')) continue
    if (!seen.has(normalized)) {
      seen.add(normalized)
      clean.push(normalized)
    }
  }
  return clean
}

/**
 * Normalize declared milestones. Omitting milestones synthesizes a single
 * default `M1` so small missions remain 100% backward compatible.
 */
export function normalizeMilestones(raw, { maxMilestones = MAX_MILESTONES } = {}) {
  const list = raw === undefined || raw === null ? [] : raw
  if (!Array.isArray(list)) throw new Error('milestones phải là một mảng (có thể bỏ trống).')
  const ceiling = Number.isSafeInteger(maxMilestones) && maxMilestones >= 1 ? maxMilestones : MAX_MILESTONES
  if (list.length > ceiling) throw new Error(`Kế hoạch hỗ trợ tối đa ${ceiling} milestone.`)
  if (list.length === 0) {
    return [{ id: DEFAULT_MILESTONE_ID, title: 'Default Milestone', description: '', order: 0, status: 'active' }]
  }
  const seen = new Set()
  return list.map((item, index) => {
    if (!isPlainObject(item)) throw new Error(`Milestone tại vị trí ${index} phải là một object.`)
    const id = exactId(item.id, 'Milestone ID', MILESTONE_ID_RE, 48)
    if (seen.has(id)) throw new Error(`Trùng lặp Milestone ID "${id}".`)
    seen.add(id)
    return {
      id,
      title: text(item.title, `Tiêu đề milestone "${id}"`, { max: 180, required: true }),
      description: text(item.description, `Mô tả milestone "${id}"`, { max: 4_000 }),
      order: index,
      status: index === 0 ? 'active' : 'pending',
    }
  })
}

/**
 * Synthesize a baseline objective assertion (ADR-0007) for standard
 * (`!deepPlanning`) plans with code-mutating `worktree` tasks that omitted
 * explicit `assertions`, so `mission_validate` never enters with an empty
 * validation contract.
 */
export function synthesizeBaselineAssertion(milestoneId = DEFAULT_MILESTONE_ID) {
  const cleanMilestoneId = typeof milestoneId === 'string' && milestoneId.trim()
    ? milestoneId.trim()
    : DEFAULT_MILESTONE_ID
  return {
    id: SYNTHESIZED_BASELINE_ASSERTION_ID,
    description: 'Verify deliverables satisfy the Mission objective and existing tests pass with zero regressions.',
    milestoneId: cleanMilestoneId,
    verifyHint: 'Run relevant tests and inspect net diff against objective.',
    required: true,
    verifier: 'both',
    synthesized: true,
  }
}

/**
 * Normalize the validation contract (assertions). Each assertion is testable,
 * bounded and maps to exactly one milestone.
 */
export function normalizeValidationContract(raw, milestones, { maxAssertions = MAX_ASSERTIONS } = {}) {
  const list = raw === undefined || raw === null ? [] : raw
  if (!Array.isArray(list)) throw new Error('assertions phải là một mảng (có thể bỏ trống).')
  const ceiling = Number.isSafeInteger(maxAssertions) && maxAssertions >= 1 ? maxAssertions : MAX_ASSERTIONS
  if (list.length > ceiling) throw new Error(`Hợp đồng kiểm định hỗ trợ tối đa ${ceiling} assertion.`)
  const milestoneIds = new Set(milestones.map(m => m.id))
  const defaultMilestone = milestones[0]?.id ?? DEFAULT_MILESTONE_ID
  const seen = new Set()
  return list.map((item, index) => {
    if (!isPlainObject(item)) throw new Error(`Assertion tại vị trí ${index} phải là một object.`)
    const id = exactId(item.id, 'Assertion ID', ASSERTION_ID_RE, 64)
    if (seen.has(id)) throw new Error(`Trùng lặp Assertion ID "${id}".`)
    seen.add(id)
    const milestoneId = item.milestone_id === undefined || item.milestone_id === null || item.milestone_id === ''
      ? defaultMilestone
      : String(item.milestone_id).trim()
    if (!milestoneIds.has(milestoneId)) {
      throw new Error(`Assertion "${id}" tham chiếu milestone "${milestoneId}" không tồn tại.`)
    }
    const verifier = item.verifier === undefined || item.verifier === null || item.verifier === ''
      ? 'both'
      : String(item.verifier)
    if (!ASSERTION_VERIFIERS.includes(verifier)) {
      throw new Error(`Assertion "${id}" có verifier "${verifier}" không hợp lệ (chỉ nhận: ${ASSERTION_VERIFIERS.join(', ')}).`)
    }
    if (item.required !== undefined && typeof item.required !== 'boolean') {
      throw new Error(`Assertion "${id}" có required phải là boolean khi được khai báo.`)
    }
    return {
      id,
      description: text(item.description, `Mô tả assertion "${id}"`, { max: 4_000, required: true }),
      milestoneId,
      verifyHint: text(item.verify_hint ?? item.verifyHint, `verify_hint của assertion "${id}"`, { max: 2_000 }),
      required: item.required !== false,
      verifier,
      ...(item.synthesized === true ? { synthesized: true } : {}),
    }
  })
}

function normalizeStringList(raw, { max = 20, maxLen = 120 } = {}) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim().slice(0, maxLen)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= max) break
  }
  return out
}

/** Normalize optional `design_options` declared in `mission_propose_plan`. */
export function normalizeDesignOptions(raw) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('design_options phải là một mảng (có thể bỏ trống).')
  return raw.slice(0, 8).map((item, idx) => {
    if (!isPlainObject(item)) throw new Error(`design_options[${idx}] phải là một object.`)
    return {
      title: text(item.title, `Tiêu đề phương án thiết kế [${idx}]`, { max: 180, required: true }),
      summary: text(item.summary, `Tóm tắt phương án thiết kế [${idx}]`, { max: 2_000, required: true }),
      pros: normalizeStringList(item.pros, { max: 12, maxLen: 400 }),
      cons: normalizeStringList(item.cons, { max: 12, maxLen: 400 }),
      chosen: Boolean(item.chosen),
    }
  })
}

/** Normalize optional `risks` declared in `mission_propose_plan`. */
export function normalizePlanRisks(raw) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('risks phải là một mảng (có thể bỏ trống).')
  return raw.slice(0, 20).map((item, idx) => {
    if (!isPlainObject(item)) throw new Error(`risks[${idx}] phải là một object.`)
    return {
      risk: text(item.risk, `Mô tả rủi ro [${idx}]`, { max: 1_000, required: true }),
      mitigation: text(item.mitigation, `Phương án giảm thiểu rủi ro [${idx}]`, { max: 1_000, required: true }),
    }
  })
}

/** Normalize optional requested `capabilities` declared in `mission_propose_plan`. */
export function normalizeRequestedCapabilities(raw) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) throw new Error('capabilities phải là một object (có thể bỏ trống).')
  const toolGroups = normalizeStringList(raw.tool_groups ?? raw.toolGroups, { max: 32, maxLen: 80 })
  const extraTools = normalizeStringList(raw.extra_tools ?? raw.extraTools, { max: 64, maxLen: 120 })
  const skills = normalizeStringList(raw.skills, { max: 24, maxLen: 120 })
  const reason = text(raw.reason, 'capabilities.reason', { max: 600 })
  return {
    toolGroups,
    extraTools,
    skills,
    reason: reason || null,
  }
}

export const CLARIFICATION_STATUSES = Object.freeze(['clarified', 'locked_spec', 'skipped_by_user'])
const CLARIFICATION_STATUS_SET = new Set(CLARIFICATION_STATUSES)

/** Normalize optional `clarifications` declared in `mission_propose_plan` (ADR-0005). */
export function normalizePlanClarifications(raw) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) {
    throw new Error('clarifications phải là một object { status, decisions?, assumptions? } (có thể bỏ trống).')
  }
  const status = typeof raw.status === 'string' ? raw.status.trim() : ''
  if (!CLARIFICATION_STATUS_SET.has(status)) {
    throw new Error(
      `clarifications.status "${status}" không hợp lệ (chỉ nhận: ${CLARIFICATION_STATUSES.join(', ')}).`,
    )
  }
  return {
    status,
    decisions: normalizeStringList(raw.decisions, { max: 24, maxLen: 500 }),
    assumptions: normalizeStringList(raw.assumptions, { max: 24, maxLen: 500 }),
  }
}

function normalizePlanTask(item, milestones, assertions) {
  const id = exactId(item?.id, 'Task ID', TASK_ID_RE, 48)
  const milestoneIds = new Set(milestones.map(m => m.id))
  const defaultMilestone = milestones[0]?.id ?? DEFAULT_MILESTONE_ID
  const milestoneId = item?.milestone_id === undefined || item?.milestone_id === null || item?.milestone_id === ''
    ? defaultMilestone
    : String(item.milestone_id).trim()
  if (!milestoneIds.has(milestoneId)) {
    throw new Error(`Task "${id}" tham chiếu milestone "${milestoneId}" không tồn tại trong kế hoạch.`)
  }
  const subject = text(item?.subject, `Tiêu đề task "${id}"`, { max: 180, required: true })
  const description = text(item?.description, `Mô tả task "${id}"`, { max: 12_000, required: true })
  validateRawWriteScopes(item?.write_scopes, id)
  const rawScopes = sanitizeWriteScopes(item?.write_scopes)
  const rawMode = item?.mode === undefined || item?.mode === null || item?.mode === ''
    ? (rawScopes.length > 0 ? 'worktree' : 'readonly')
    : item.mode
  const mode = rawMode === 'readonly' ? 'readonly' : rawMode === 'worktree' ? 'worktree' : null
  if (!mode) throw new Error(`Task "${id}" phải khai báo mode là "readonly" hoặc "worktree".`)
  const writeScopes = mode === 'readonly' ? [] : rawScopes
  const blockedBy = Array.isArray(item?.blocked_by)
    ? [...new Set(item.blocked_by.map(dep => String(dep ?? '').trim()).filter(Boolean))]
    : []
  const rawAssertions = Array.isArray(item?.assertion_ids) ? item.assertion_ids : []
  const assertionIds = [...new Set(rawAssertions.map(value => String(value ?? '').trim()).filter(Boolean))]
  for (const assertionId of assertionIds) {
    const assertion = assertions.find(entry => entry.id === assertionId)
    if (!assertion) throw new Error(`Task "${id}" tham chiếu assertion "${assertionId}" không có trong validation contract.`)
    if (assertion.milestoneId !== milestoneId) {
      throw new Error(`Task "${id}" (milestone ${milestoneId}) không thể nhận assertion "${assertionId}" của milestone ${assertion.milestoneId}.`)
    }
  }
  const rawPersonaSlug = item?.persona_slug ?? item?.personaSlug
  const personaSlug = typeof rawPersonaSlug === 'string' && rawPersonaSlug.trim()
    ? rawPersonaSlug.trim().slice(0, 120)
    : null
  const rawPersonaName = item?.persona_name ?? item?.personaName
  const personaName = typeof rawPersonaName === 'string' && rawPersonaName.trim()
    ? rawPersonaName.trim().slice(0, 160)
    : null
  const rawPersonaEmoji = item?.persona_emoji ?? item?.personaEmoji
  const personaEmoji = typeof rawPersonaEmoji === 'string' && rawPersonaEmoji.trim()
    ? rawPersonaEmoji.trim().slice(0, 16)
    : null
  const skills = normalizeStringList(item?.skills, { max: 16, maxLen: 120 })
  const toolGroups = normalizeStringList(item?.tool_groups ?? item?.toolGroups, { max: 16, maxLen: 80 })
  return {
    id,
    subject,
    description,
    mode,
    writeScopes,
    blockedBy,
    milestoneId,
    assertionIds,
    personaSlug,
    personaName,
    personaEmoji,
    skills,
    toolGroups,
    origin: 'plan',
    fixForAssertions: [],
    teamTaskId: null,
    status: 'pending',
    workerName: null,
    worktree: null,
    branch: null,
    attempts: 0,
    lastSummary: null,
    gitSummary: null,
  }
}

/**
 * Normalize a full proposed plan (tasks + milestones + assertions) with strict
 * reference, cycle, milestone-DAG order and write-scope-overlap validation.
 * The milestone DAG rule: a task may depend on tasks from an earlier milestone
 * (or its own), never on a later milestone.
 */
export function normalizePlanContract({
  tasks: rawTasks,
  milestones: rawMilestones,
  assertions: rawAssertions,
  deepPlanning = false,
  maxTasks = MAX_MISSION_TASKS_TOTAL,
  maxMilestones = MAX_MILESTONES,
  maxAssertions = MAX_ASSERTIONS,
} = {}) {
  if (!Array.isArray(rawTasks) || rawTasks.length < 1) {
    throw new Error('Kế hoạch Mission cần ít nhất 1 task.')
  }
  const taskCeiling = Number.isSafeInteger(maxTasks) && maxTasks >= 1 ? maxTasks : MAX_MISSION_TASKS_TOTAL
  if (rawTasks.length > taskCeiling) {
    throw new Error(`Kế hoạch Mission hỗ trợ tối đa ${taskCeiling} task (bao gồm fix task).`)
  }
  const milestones = normalizeMilestones(rawMilestones, { maxMilestones })
  const validationContract = normalizeValidationContract(rawAssertions, milestones, { maxAssertions })
  const tasks = rawTasks.map(item => normalizePlanTask(item, milestones, validationContract))

  const byId = new Map()
  for (const task of tasks) {
    if (byId.has(task.id)) throw new Error(`Trùng lặp Task ID "${task.id}" trong kế hoạch.`)
    byId.set(task.id, task)
  }

  const orderOf = new Map(milestones.map(m => [m.id, m.order]))
  for (const task of tasks) {
    for (const dep of task.blockedBy) {
      if (dep === task.id) throw new Error(`Task "${task.id}" không thể tự phụ thuộc vào chính nó.`)
      const dependency = byId.get(dep)
      if (!dependency) throw new Error(`Task "${task.id}" khai báo blocked_by "${dep}" không tồn tại trong kế hoạch.`)
      if ((orderOf.get(dependency.milestoneId) ?? 0) > (orderOf.get(task.milestoneId) ?? 0)) {
        throw new Error(
          `Task "${task.id}" thuộc milestone ${task.milestoneId} không thể phụ thuộc vào task "${dep}" `
          + `của milestone ${dependency.milestoneId} (milestone sau). Thứ tự milestone chỉ được tiến tới.`,
        )
      }
    }
  }

  // Detect dependency cycles via DFS coloring (0 = unvisited, 1 = visiting, 2 = visited).
  const color = new Map()
  const visit = id => {
    const state = color.get(id) ?? 0
    if (state === 1) throw new Error(`Phát hiện vòng lặp phụ thuộc (cycle) tại task "${id}".`)
    if (state === 2) return
    color.set(id, 1)
    for (const dep of byId.get(id).blockedBy) visit(dep)
    color.set(id, 2)
  }
  for (const task of tasks) visit(task.id)

  // Write-scope concurrency only matters inside one milestone: milestones run
  // strictly one after another (k+1 waits for k to be validated).
  const conflicts = []
  for (const milestone of milestones) {
    const group = tasks.filter(task => task.milestoneId === milestone.id)
    if (group.length > 1) conflicts.push(...findOverlaps(group))
  }
  if (conflicts.length > 0) throw new Error(describeOverlaps(conflicts))

  // ADR-0007: ensure code-mutating standard plans never enter mission_validate
  // with an empty validation contract. Multi-worktree & deep plans still require
  // Lead-declared assertions in evaluatePlanQuality (which ignores synthesized items).
  const worktreeTasks = tasks.filter(task => task.mode === 'worktree')
  if (!deepPlanning && worktreeTasks.length >= 1 && validationContract.length === 0) {
    const targetMilestoneId = worktreeTasks[0].milestoneId ?? milestones[0]?.id ?? DEFAULT_MILESTONE_ID
    validationContract.push(synthesizeBaselineAssertion(targetMilestoneId))
  }

  return { tasks, milestones, validationContract }
}


/**
 * Single-pass multi-error contract validation (ADR-0010, Phase 2).
 *
 * Collects ALL field-level / cross-milestone / `tool_groups` /
 * `capabilities.reason` / `write_scopes` / scale-cap errors in one pass
 * instead of throwing on the first error, so Lead receives every
 * structured diagnostic in a single `mission_propose_plan` response
 * (no blind one-error-at-a-time retry loops, no LLM spend).
 *
 * Returns `{ ok, errors: [{ field, message }], warnings: [], plan? }`.
 * When `ok`, `plan` is the fully normalized contract (same output as
 * `normalizePlanContract` + design options/risks/capabilities/clarifications
 * when those raw fields are supplied). Never throws for plan-shape errors.
 */
export function validatePlanContractAll(rawPlan = {}, opts = {}) {
  const errors = []
  const warnings = []
  const push = (field, message) => { errors.push({ field, message: String(message) }) }
  const plan = isPlainObject(rawPlan) ? rawPlan : {}
  if (!isPlainObject(rawPlan)) push('plan', 'Kế hoạch phải là một object.')
  const rawTasks = plan.tasks
  const tasksIsArray = Array.isArray(rawTasks)
  if (!tasksIsArray) push('tasks', 'tasks phải là một mảng.')
  else if (rawTasks.length < 1) push('tasks', 'Kế hoạch Mission cần ít nhất 1 task.')
  const taskCeiling = Number.isSafeInteger(opts.maxTasks) && opts.maxTasks >= 1 ? opts.maxTasks : MAX_MISSION_TASKS_TOTAL
  if (tasksIsArray && rawTasks.length > taskCeiling) {
    push('tasks', `Kế hoạch Mission hỗ trợ tối đa ${taskCeiling} task (bao gồm fix task).`)
  }
  // Milestones (best-effort: fall back to synthesized M1 for cross-checks).
  let milestones = null
  let milestonesThrew = false
  try { milestones = normalizeMilestones(plan.milestones, { maxMilestones: opts.maxMilestones }) }
  catch (e) { milestonesThrew = true; push('milestones', e.message); milestones = [{ id: DEFAULT_MILESTONE_ID, title: 'Default Milestone', description: '', order: 0, status: 'active' }] }
  const msCeiling = Number.isSafeInteger(opts.maxMilestones) && opts.maxMilestones >= 1 ? opts.maxMilestones : MAX_MILESTONES
  if (!milestonesThrew && Array.isArray(plan.milestones) && plan.milestones.length > msCeiling) {
    push('milestones', `Kế hoạch hỗ trợ tối đa ${msCeiling} milestone.`)
  }
  let validationContract = []
  try { validationContract = normalizeValidationContract(plan.assertions, milestones, { maxAssertions: opts.maxAssertions }) }
  catch (e) { push('assertions', e.message) }
  // Per-task field errors (collect every task, every field class).
  const normalizedTasks = []
  const seenTaskIds = new Set()
  if (tasksIsArray) {
    rawTasks.forEach((item, i) => {
      const label = `tasks[${i}]`
      if (!isPlainObject(item)) { push(label, `${label} phải là một object.`); return }
      const taskIdForMsg = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : label
      try {
        const task = normalizePlanTask(item, milestones, validationContract)
        if (seenTaskIds.has(task.id)) push(`${label}.id`, `Trùng lặp Task ID "${task.id}" trong kế hoạch.`)
        seenTaskIds.add(task.id)
        normalizedTasks.push(task)
      } catch (e) {
        push(label, e.message)
        // Still register a parseable id so dependency checks below stay useful.
        if (typeof item.id === 'string' && item.id.trim() && TASK_ID_RE.test(item.id.trim())) seenTaskIds.add(item.id.trim())
      }
      // tool_groups / capabilities-adjacent checks that normalizePlanTask tolerates silently.
      const tg = item.tool_groups ?? item.toolGroups
      if (tg !== undefined && !Array.isArray(tg)) push(`${label}.tool_groups`, `Task "${taskIdForMsg}" khai báo tool_groups phải là một mảng.`)
      if (Array.isArray(tg) && tg.length > 16) push(`${label}.tool_groups`, `Task "${taskIdForMsg}" khai báo tối đa 16 tool_groups.`)
      const hasScopes = Array.isArray(item.write_scopes) && item.write_scopes.some(s => typeof s === 'string' && s.trim().length > 0)
      const hasCoreDev = Array.isArray(tg) && tg.some(g => typeof g === 'string' && g.trim() === 'core-dev')
      if ((item.mode === 'readonly' || (!item.mode && !hasScopes)) && hasCoreDev) {
        push(`${label}.tool_groups`, `Task "${taskIdForMsg}" ở mode readonly không được khai báo tool_groups "core-dev".`)
      }
    })
  }
  // Cross-task checks on the successfully normalized subset.
  const byId = new Map()
  for (const t of normalizedTasks) {
    if (!byId.has(t.id)) byId.set(t.id, t)
  }
  const orderOf = new Map(milestones.map(m => [m.id, m.order]))
  for (const task of normalizedTasks) {
    for (const dep of task.blockedBy) {
      if (dep === task.id) push(`tasks.${task.id}.blocked_by`, `Task "${task.id}" không thể tự phụ thuộc vào chính nó.`)
      else if (!seenTaskIds.has(dep)) push(`tasks.${task.id}.blocked_by`, `Task "${task.id}" khai báo blocked_by "${dep}" không tồn tại trong kế hoạch.`)
      else if (byId.has(dep) && (orderOf.get(byId.get(dep).milestoneId) ?? 0) > (orderOf.get(task.milestoneId) ?? 0)) {
        push(`tasks.${task.id}.blocked_by`, `Task "${task.id}" thuộc milestone ${task.milestoneId} không thể phụ thuộc vào task "${dep}" của milestone ${byId.get(dep).milestoneId} (milestone sau).`)
      }
    }
  }
  // Cycle detection (iterative-safe via existing DFS semantics, collected not thrown).
  try {
    const color = new Map()
    const visit = id => {
      const st = color.get(id) ?? 0
      if (st === 1) throw new Error(`Phát hiện vòng lặp phụ thuộc (cycle) tại task "${id}".`)
      if (st === 2) return
      color.set(id, 1)
      for (const dep of byId.get(id)?.blockedBy ?? []) if (byId.has(dep)) visit(dep)
      color.set(id, 2)
    }
    for (const task of normalizedTasks) visit(task.id)
  } catch (e) { push('tasks.blocked_by', e.message) }
  // write_scopes overlaps per milestone.
  const conflicts = []
  for (const m of milestones) {
    const group = normalizedTasks.filter(t => t.milestoneId === m.id)
    if (group.length > 1) conflicts.push(...findOverlaps(group))
  }
  if (conflicts.length > 0) push('tasks.write_scopes', describeOverlaps(conflicts))
  // Optional sections.
  let designOptions = []
  let risks = []
  let capabilities = null
  let clarifications = null
  try { designOptions = normalizeDesignOptions(opts.designOptionsRaw !== undefined ? opts.designOptionsRaw : plan.design_options ?? plan.designOptions) }
  catch (e) { push('design_options', e.message) }
  try { risks = normalizePlanRisks(plan.risks) }
  catch (e) { push('risks', e.message) }
  try { capabilities = normalizeRequestedCapabilities(plan.capabilities) }
  catch (e) { push('capabilities', e.message) }
  try { clarifications = normalizePlanClarifications(plan.clarifications) }
  catch (e) { push('clarifications', e.message) }
  // Title/summary scale checks (mirrors proposePlan guards).
  if (opts.requireTitleSummary) {
    const title = String(plan.title ?? '').trim()
    const summary = String(plan.summary ?? '').trim()
    if (!title || title.length > 200) push('title', 'Tiêu đề kế hoạch không được rỗng và tối đa 200 ký tự.')
    if (!summary || summary.length > 8000) push('summary', 'Tóm tắt khảo sát không được rỗng và tối đa 8.000 ký tự.')
  }
  if (errors.length > 0) return { ok: false, errors, warnings }
  // Fully valid: run the canonical normalizer for the synthesized baseline etc.
  let normalized
  try {
    normalized = normalizePlanContract({
      tasks: rawTasks,
      milestones: plan.milestones,
      assertions: plan.assertions,
      deepPlanning: Boolean(opts.deepPlanning ?? plan.deepPlanning),
      maxTasks: opts.maxTasks,
      maxMilestones: opts.maxMilestones,
      maxAssertions: opts.maxAssertions,
    })
  } catch (e) {
    push('plan', e.message)
    return { ok: false, errors, warnings }
  }
  return {
    ok: true,
    errors,
    warnings,
    plan: {
      ...normalized,
      designOptions,
      risks,
      capabilities,
      clarifications,
    },
  }
}

// Local copies of integration.js scope-overlap logic keep contract.js free of
// filesystem/Git imports (and therefore trivially unit-testable).
function normalizeScopePath(raw) {
  if (typeof raw !== 'string') return null
  let value = raw.trim().replaceAll('\\', '/')
  if (!value) return null
  if (value === '.' || value === '*' || value === './') return ''
  value = value.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  if (!value) return ''
  if (value.startsWith('/') || /^[a-zA-Z]:/u.test(value)) return null
  const parts = value.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) return null
  return value
}

function scopesOverlap(a, b) {
  const left = normalizeScopePath(a)
  const right = normalizeScopePath(b)
  if (left === null || right === null) return false
  if (left === '' || right === '') return true
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

export function isScopeCoveredByApproved(requestedScope, approvedScope) {
  const reqNorm = normalizeScopePath(requestedScope)
  const appNorm = normalizeScopePath(approvedScope)
  if (reqNorm === null || appNorm === null) return false
  if (appNorm === '') return true
  if (reqNorm === '') return false
  return reqNorm === appNorm || reqNorm.startsWith(`${appNorm}/`)
}

export function findScopesOutsideApproved(requestedScopes, approvedScopes) {
  const requested = sanitizeWriteScopes(requestedScopes)
  if (requested.length === 0) return []
  const approved = sanitizeWriteScopes(approvedScopes)
  if (approved.length === 0) return requested
  return requested.filter(req => !approved.some(app => isScopeCoveredByApproved(req, app)))
}

/**
 * Collect the baseline approved write_scopes for a Mission plan.
 * Uses `plan.approvedWriteScopes` recorded at Plan Review approval (Tầng 2 Mức A),
 * falling back to non-fix worktree task scopes for legacy pre-ADR-0012 snapshots.
 */
export function collectApprovedWriteScopes(plan) {
  if (Array.isArray(plan?.approvedWriteScopes)) {
    return sanitizeWriteScopes(plan.approvedWriteScopes)
  }
  const baseScopes = (Array.isArray(plan?.tasks) ? plan.tasks : [])
    .filter(task => task && task.origin !== 'fix' && !task.isFixTask && task.mode === 'worktree')
    .flatMap(task => (Array.isArray(task.writeScopes) ? task.writeScopes : []))
  return sanitizeWriteScopes(baseScopes)
}

function transitiveDependencies(tasks, taskId) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const seen = new Set()
  const stack = [...(byId.get(taskId)?.blockedBy ?? [])]
  while (stack.length > 0) {
    const dep = stack.pop()
    if (seen.has(dep) || !byId.has(dep)) continue
    seen.add(dep)
    stack.push(...(byId.get(dep)?.blockedBy ?? []))
  }
  return seen
}

export function findOverlaps(tasks) {
  const worktree = tasks.filter(task =>
    task.mode === 'worktree' && Array.isArray(task.writeScopes) && task.writeScopes.length > 0)
  const conflicts = []
  for (let i = 0; i < worktree.length; i++) {
    for (let j = i + 1; j < worktree.length; j++) {
      const left = worktree[i]
      const right = worktree[j]
      const leftDeps = transitiveDependencies(tasks, left.id)
      const rightDeps = transitiveDependencies(tasks, right.id)
      if (leftDeps.has(right.id) || rightDeps.has(left.id)) continue
      const overlapping = []
      for (const a of left.writeScopes) {
        for (const b of right.writeScopes) {
          if (scopesOverlap(a, b)) overlapping.push(b)
        }
      }
      if (overlapping.length > 0) {
        conflicts.push({ left: left.id, right: right.id, leftScopes: [...left.writeScopes], rightScopes: [...overlapping] })
      }
    }
  }
  return conflicts
}

export function describeOverlaps(conflicts) {
  const lines = conflicts.map(c =>
    `- Task "${c.left}" (${c.leftScopes.join(', ')}) và Task "${c.right}" (${c.rightScopes.join(', ')}) cùng sửa chung phạm vi.`)
  return [
    'Kế hoạch có các task worktree chạy song song nhưng phạm vi sửa file (write_scopes) chồng lấn:',
    ...lines,
    'Hãy tách phạm vi rõ ràng, thêm blocked_by để chạy tuần tự, hoặc gộp hai task lại.',
  ].join('\n')
}

/** Canonical payload bound by `planHash` (objective + milestones + contract + tasks). */
export function contractPayload(plan) {
  return {
    objective: String(plan?.objective ?? ''),
    milestones: Array.isArray(plan?.milestones)
      ? [...plan.milestones]
        .sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
        .map(milestone => ({
          id: String(milestone?.id ?? ''),
          title: String(milestone?.title ?? ''),
          description: String(milestone?.description ?? ''),
          order: Number.isInteger(milestone?.order) ? milestone.order : 0,
        }))
      : [],
    validationContract: Array.isArray(plan?.validationContract)
      ? [...plan.validationContract]
        .sort((left, right) => String(left.id).localeCompare(String(right.id)))
        .map(assertion => ({
          id: String(assertion?.id ?? ''),
          description: String(assertion?.description ?? ''),
          milestoneId: String(assertion?.milestoneId ?? ''),
          verifyHint: String(assertion?.verifyHint ?? ''),
          required: assertion?.required !== false,
          verifier: String(assertion?.verifier ?? 'both'),
          ...(assertion?.synthesized === true ? { synthesized: true } : {}),
        }))
      : [],
    tasks: Array.isArray(plan?.tasks)
      ? plan.tasks.map(task => ({
        id: String(task?.id ?? ''),
        subject: String(task?.subject ?? ''),
        description: String(task?.description ?? ''),
        mode: String(task?.mode ?? ''),
        milestoneId: String(task?.milestoneId ?? DEFAULT_MILESTONE_ID),
        writeScopes: Array.isArray(task?.writeScopes) ? [...task.writeScopes].map(String).sort() : [],
        blockedBy: Array.isArray(task?.blockedBy) ? [...task.blockedBy].map(String).sort() : [],
        assertionIds: Array.isArray(task?.assertionIds) ? [...task.assertionIds].map(String).sort() : [],
      }))
      : [],
  }
}

export function planHashPayloadString(plan) {
  return canonicalStringify(contractPayload(plan))
}

/** Canonical SHA-256 binding of an approved plan (objective + contract + tasks). */
export function computePlanHash(plan) {
  return createHash('sha256').update(planHashPayloadString(plan)).digest('hex')
}

// ---------------------------------------------------------------------------
// Milestone progression & assertion evidence
// ---------------------------------------------------------------------------

export function milestoneOf(plan, milestoneId) {
  return (plan?.milestones ?? []).find(m => m.id === milestoneId) ?? null
}

export function sortedMilestones(plan) {
  return [...(plan?.milestones ?? [])].sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
}

function milestoneValidationRecord(plan, milestoneId) {
  const map = isPlainObject(plan?.milestoneValidations) ? plan.milestoneValidations : {}
  return isPlainObject(map[milestoneId]) ? map[milestoneId] : null
}

export function isMilestoneRecordUnlocked(record) {
  return isPlainObject(record) && (record.unlocked === true || record.status === 'validated')
}

export function isValidationRecordCurrent(record, { headSha = null, planHash = null } = {}) {
  if (!isPlainObject(record) || record.status !== 'validated') return false
  if (headSha && record.validatedHeadSha !== headSha) return false
  if (planHash && record.validatedPlanHash !== planHash) return false
  return true
}

export function isMilestoneValidOnHead(plan, milestoneId, { headSha = null, planHash = null } = {}) {
  return isValidationRecordCurrent(milestoneValidationRecord(plan, milestoneId), { headSha, planHash })
}

/** True when every earlier milestone already has a historical unlock receipt. */
export function isMilestoneUnlocked(plan, milestoneId) {
  const milestones = sortedMilestones(plan)
  // Legacy snapshots (tasks only, no milestones) stay fully dispatchable.
  if (milestones.length === 0) return true
  const index = milestones.findIndex(m => m.id === milestoneId)
  if (index < 0) return false
  return milestones.slice(0, index).every(earlier =>
    isMilestoneRecordUnlocked(milestoneValidationRecord(plan, earlier.id)))
}

/** Milestone progression gate used by `readyTasksOf` and dispatch. */
export function isMilestoneDispatchable(plan, milestoneId) {
  return isMilestoneUnlocked(plan, milestoneId)
}

// ---------------------------------------------------------------------------
// Validation budget (shared by reservation, escalation and projection)
// ---------------------------------------------------------------------------

export const VALIDATION_BUDGET_SCOPES = Object.freeze(['milestone', 'mission'])
export const VALIDATION_BUDGET_KINDS = Object.freeze(['scrutiny', 'user_testing'])
/** Budget bucket used by the cumulative final validation (all milestones unlocked). */
export const FINAL_BUDGET_KEY = '__final__'
/** Budget bucket used when the scope is mission-wide. */
export const MISSION_BUDGET_KEY = '__mission__'

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value >= 1 ? value : fallback
}

function normalizeBudgetKind(kind) {
  if (kind === 'single' || kind === 'scrutiny') return 'scrutiny'
  if (kind === 'user_testing') return 'user_testing'
  return null
}

function normalizeBudgetCounterEntry(raw) {
  if (!isPlainObject(raw)) return null
  return {
    attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
    rounds: Number.isInteger(raw.rounds) && raw.rounds >= 0 ? raw.rounds : 0,
    ...(Number.isInteger(raw.max) && raw.max >= 1 ? { max: raw.max } : {}),
  }
}

function ensureBucketKinds(bucket, existingBucket) {
  if (isPlainObject(bucket.kinds)) return bucket.kinds
  const seedFromExisting = isPlainObject(existingBucket) && !isPlainObject(existingBucket.kinds)
  const kinds = {}
  if (seedFromExisting) {
    for (const k of VALIDATION_BUDGET_KINDS) {
      kinds[k] = {
        attempts: Number.isInteger(existingBucket.attempts) && existingBucket.attempts >= 0 ? existingBucket.attempts : 0,
        rounds: Number.isInteger(existingBucket.rounds) && existingBucket.rounds >= 0 ? existingBucket.rounds : 0,
        ...(Number.isInteger(existingBucket.max) && existingBucket.max >= 1 ? { max: existingBucket.max } : {}),
      }
    }
  }
  bucket.kinds = kinds
  return kinds
}

function syncAggregateBucketCounters(bucket) {
  if (!isPlainObject(bucket) || !isPlainObject(bucket.kinds)) return
  let maxAttempts = 0
  let maxRounds = 0
  for (const k of VALIDATION_BUDGET_KINDS) {
    const entry = bucket.kinds[k]
    if (!isPlainObject(entry)) continue
    if (Number.isInteger(entry.attempts) && entry.attempts > maxAttempts) maxAttempts = entry.attempts
    if (Number.isInteger(entry.rounds) && entry.rounds > maxRounds) maxRounds = entry.rounds
  }
  bucket.attempts = maxAttempts
  bucket.rounds = maxRounds
}

/**
 * Determine which validator kinds still need a passing receipt on `key`
 * under the current plan (`single` -> ['scrutiny']; `dual` -> unpassed kinds).
 */
export function neededValidationKindsForKey(plan, key) {
  if (plan?.validationMode === 'single') return ['scrutiny']
  let record = null
  if (key === FINAL_BUDGET_KEY) {
    record = isPlainObject(plan?.cumulativeValidation) ? plan.cumulativeValidation : null
  } else if (key === MISSION_BUDGET_KEY) {
    const target = currentValidationBudgetTarget(plan)
    record = target.cumulative
      ? (isPlainObject(plan?.cumulativeValidation) ? plan.cumulativeValidation : null)
      : milestoneValidationRecord(plan, target.milestoneId)
  } else {
    record = milestoneValidationRecord(plan, key)
  }
  if (!record) return [...VALIDATION_BUDGET_KINDS]
  if (record.status === 'validated' && (!plan?.planHash || (record.validatedPlanHash ?? null) === plan.planHash)) {
    const activeHead = plan?.integration?.headSha ?? null
    if (!activeHead || (record.validatedHeadSha ?? null) === activeHead) return []
  }
  const planHash = plan?.planHash ?? null
  const activeHead = plan?.integration?.headSha ?? null
  const needed = []
  for (const k of VALIDATION_BUDGET_KINDS) {
    const side = record[k]
    const passed = side?.passed === true
      && (!planHash || (side.planHash ?? null) === planHash)
      && (!activeHead || (side.headSha ?? null) === activeHead)
    if (!passed) needed.push(k)
  }
  return needed
}

/**
 * Normalize the durable budget block on a plan. Safe to call on legacy plans:
 * missing state is seeded from the global counters so an in-flight Mission never
 * gains a fresh budget after a reload.
 */
export function ensureValidationBudget(plan, {
  scope = 'milestone',
  maxRounds = 3,
  now = Date.now,
} = {}) {
  const normalizedScope = VALIDATION_BUDGET_SCOPES.includes(scope) ? scope : 'milestone'
  const normalizedMax = positiveInt(maxRounds, 3)
  const existing = isPlainObject(plan?.validationBudget) ? plan.validationBudget : {}
  const buckets = isPlainObject(existing.buckets) ? { ...existing.buckets } : {}
  const clean = {}
  for (const [key, entry] of Object.entries(buckets)) {
    if (!isPlainObject(entry)) continue
    let cleanKinds
    if (isPlainObject(entry.kinds)) {
      cleanKinds = {}
      for (const k of VALIDATION_BUDGET_KINDS) {
        const normalized = normalizeBudgetCounterEntry(entry.kinds[k])
        if (normalized) cleanKinds[k] = normalized
      }
    }
    clean[key] = {
      attempts: Number.isInteger(entry.attempts) && entry.attempts >= 0 ? entry.attempts : 0,
      rounds: Number.isInteger(entry.rounds) && entry.rounds >= 0 ? entry.rounds : 0,
      ...(Number.isInteger(entry.max) && entry.max >= 1 ? { max: entry.max } : {}),
      ...(cleanKinds && Object.keys(cleanKinds).length > 0 ? { kinds: cleanKinds } : {}),
    }
  }
  const normalizedBlockedKind = normalizeBudgetKind(existing.blockedKind)
  const budget = {
    scope: VALIDATION_BUDGET_SCOPES.includes(existing.scope) ? existing.scope : normalizedScope,
    maxRounds: positiveInt(existing.maxRounds, normalizedMax),
    buckets: clean,
    // Bucket that refused the most recent attempt. `mission_complete` escalates
    // on it even when the default target still has room, so an explicit
    // re-validation can never wedge the Mission between the two tools.
    blockedBucket: typeof existing.blockedBucket === 'string' && existing.blockedBucket
      ? existing.blockedBucket
      : null,
    ...(normalizedBlockedKind ? { blockedKind: normalizedBlockedKind } : {}),
    updatedAt: Number.isFinite(existing.updatedAt) ? existing.updatedAt : now(),
  }
  if (plan && typeof plan === 'object') plan.validationBudget = budget
  return budget
}

/** Bucket key for one validation target under the given scope. */
export function validationBudgetKey({ scope = 'milestone', milestoneId = null, cumulative = false } = {}) {
  if (scope !== 'milestone') return MISSION_BUDGET_KEY
  if (cumulative || !milestoneId) return FINAL_BUDGET_KEY
  return String(milestoneId)
}

/**
 * Read-only budget view for one bucket (or one validator kind within that bucket).
 * `max` is resolved from the kind entry, then the bucket, then the plan, then the caller default.
 */
export function validationBudgetState(plan, key, { defaultMax = 3, kind = null } = {}) {
  const budget = isPlainObject(plan?.validationBudget) ? plan.validationBudget : {}
  const buckets = isPlainObject(budget.buckets) ? budget.buckets : {}
  const bucket = isPlainObject(buckets[key]) ? buckets[key] : null
  const scope = VALIDATION_BUDGET_SCOPES.includes(budget.scope) ? budget.scope : 'milestone'
  const legacy = !bucket && Object.keys(buckets).length === 0
  const legacyAttempts = Number.isInteger(plan?.attemptsRun) && plan.attemptsRun >= 0 ? plan.attemptsRun : 0
  const legacyRounds = Number.isInteger(plan?.roundsUsed) && plan.roundsUsed >= 0 ? plan.roundsUsed : 0
  const planOrBudgetMax = positiveInt(plan?.maxValidationRounds, positiveInt(budget.maxRounds, defaultMax))
  const normalizedKind = normalizeBudgetKind(kind)

  if (normalizedKind) {
    const hasKindsMap = isPlainObject(bucket?.kinds)
    const kindEntry = hasKindsMap && isPlainObject(bucket.kinds[normalizedKind])
      ? bucket.kinds[normalizedKind]
      : null
    const attempts = kindEntry && Number.isInteger(kindEntry.attempts) && kindEntry.attempts >= 0
      ? kindEntry.attempts
      : (hasKindsMap
        ? 0
        : (Number.isInteger(bucket?.attempts) && bucket.attempts >= 0
          ? bucket.attempts
          : (legacy ? legacyAttempts : 0)))
    const rounds = kindEntry && Number.isInteger(kindEntry.rounds) && kindEntry.rounds >= 0
      ? kindEntry.rounds
      : (hasKindsMap
        ? 0
        : (Number.isInteger(bucket?.rounds) && bucket.rounds >= 0
          ? bucket.rounds
          : (legacy ? legacyRounds : 0)))
    const max = positiveInt(kindEntry?.max, positiveInt(bucket?.max, planOrBudgetMax))
    return {
      scope,
      key,
      kind: normalizedKind,
      attempts,
      rounds,
      max,
      remaining: Math.max(0, max - Math.max(attempts, rounds)),
      exhausted: attempts >= max || rounds >= max,
    }
  }

  const attempts = Number.isInteger(bucket?.attempts) && bucket.attempts >= 0
    ? bucket.attempts
    : (legacy ? legacyAttempts : 0)
  const rounds = Number.isInteger(bucket?.rounds) && bucket.rounds >= 0
    ? bucket.rounds
    : (legacy ? legacyRounds : 0)
  // Precedence: a bucket-level grant (escalation "+1 round") wins, then the
  // plan-level ceiling (the long-standing `maxValidationRounds` knob), then the
  // budget block and finally the caller default.
  const max = positiveInt(bucket?.max, planOrBudgetMax)
  const kinds = {
    scrutiny: validationBudgetState(plan, key, { defaultMax, kind: 'scrutiny' }),
    user_testing: validationBudgetState(plan, key, { defaultMax, kind: 'user_testing' }),
  }
  let exhausted
  if (isPlainObject(bucket?.kinds)) {
    const needed = neededValidationKindsForKey(plan, key)
    if (needed.length > 0) {
      exhausted = needed.some(k => kinds[k].exhausted)
    } else {
      exhausted = plan?.validationMode === 'single'
        ? kinds.scrutiny.exhausted
        : (kinds.scrutiny.exhausted && kinds.user_testing.exhausted)
    }
  } else {
    exhausted = attempts >= max || rounds >= max
  }
  return {
    scope,
    key,
    attempts,
    rounds,
    max,
    remaining: Math.max(0, max - Math.max(attempts, rounds)),
    exhausted,
    kinds,
  }
}

/**
 * Reserve exactly one validation attempt in the bucket (or kind sub-bucket).
 * Reservation is write-ahead (persisted before spawning) so a crash never refunds a round.
 * @returns {{ok: boolean, max: number, attempts: number, rounds: number}}
 */
export function reserveValidationAttempt(plan, key, { defaultMax = 3, kind = null } = {}) {
  const budget = ensureValidationBudget(plan, { maxRounds: defaultMax })
  const normalizedKind = normalizeBudgetKind(kind)
  const state = validationBudgetState(plan, key, { defaultMax, kind: normalizedKind })
  if (state.exhausted) return { ok: false, max: state.max, attempts: state.attempts, rounds: state.rounds }

  if (normalizedKind) {
    const existingBucket = isPlainObject(budget.buckets[key]) ? budget.buckets[key] : null
    const bucket = existingBucket ?? { attempts: 0, rounds: 0 }
    const kinds = ensureBucketKinds(bucket, existingBucket)
    const prevEntry = isPlainObject(kinds[normalizedKind]) ? kinds[normalizedKind] : {}
    kinds[normalizedKind] = {
      attempts: state.attempts + 1,
      rounds: state.rounds,
      ...(Number.isInteger(prevEntry.max) && prevEntry.max >= 1 ? { max: prevEntry.max } : {}),
    }
    syncAggregateBucketCounters(bucket)
    budget.buckets[key] = bucket
    budget.updatedAt = Date.now()
    return {
      ok: true,
      max: state.max,
      attempts: kinds[normalizedKind].attempts,
      rounds: kinds[normalizedKind].rounds,
    }
  }

  const bucket = budget.buckets[key] ?? { attempts: 0, rounds: 0 }
  bucket.attempts = state.attempts + 1
  bucket.rounds = state.rounds
  budget.buckets[key] = bucket
  budget.updatedAt = Date.now()
  return { ok: true, max: state.max, attempts: bucket.attempts, rounds: bucket.rounds }
}

/** Count one completed verdict round (ERROR/timeout consumes an attempt only). */
export function recordValidationBudgetRound(plan, key, { defaultMax = 3, kind = null } = {}) {
  const budget = ensureValidationBudget(plan, { maxRounds: defaultMax })
  const normalizedKind = normalizeBudgetKind(kind)
  const state = validationBudgetState(plan, key, { defaultMax, kind: normalizedKind })

  if (normalizedKind) {
    const existingBucket = isPlainObject(budget.buckets[key]) ? budget.buckets[key] : null
    const bucket = existingBucket ?? { attempts: state.attempts, rounds: state.rounds }
    const kinds = ensureBucketKinds(bucket, existingBucket)
    const prevEntry = isPlainObject(kinds[normalizedKind]) ? kinds[normalizedKind] : {}
    kinds[normalizedKind] = {
      attempts: state.attempts,
      rounds: state.rounds + 1,
      ...(Number.isInteger(prevEntry.max) && prevEntry.max >= 1 ? { max: prevEntry.max } : {}),
    }
    syncAggregateBucketCounters(bucket)
    // Never pin the ceiling here: an implicit copy would freeze today's
    // `maxValidationRounds` into the bucket and silently defeat a later grant.
    budget.buckets[key] = bucket
    budget.updatedAt = Date.now()
    return {
      max: prevEntry.max ?? bucket.max,
      attempts: kinds[normalizedKind].attempts,
      rounds: kinds[normalizedKind].rounds,
    }
  }

  const bucket = budget.buckets[key] ?? { attempts: state.attempts, rounds: state.rounds }
  bucket.attempts = state.attempts
  bucket.rounds = state.rounds + 1
  // Never pin the ceiling here: an implicit copy would freeze today's
  // `maxValidationRounds` into the bucket and silently defeat a later grant.
  budget.buckets[key] = bucket
  budget.updatedAt = Date.now()
  return { max: bucket.max, attempts: bucket.attempts, rounds: bucket.rounds }
}

/** Grant exactly one extra round to a bucket/kind (or to every bucket for `all`). */
export function extendValidationBudget(plan, key, { defaultMax = 3, all = false, kind = null } = {}) {
  const budget = ensureValidationBudget(plan, { maxRounds: defaultMax })
  const normalizedKind = normalizeBudgetKind(kind)
  if (all) {
    budget.maxRounds = positiveInt(budget.maxRounds, defaultMax) + 1
    for (const bucket of Object.values(budget.buckets)) {
      if (!isPlainObject(bucket)) continue
      bucket.max = positiveInt(bucket.max, budget.maxRounds - 1) + 1
      if (isPlainObject(bucket.kinds)) {
        for (const k of VALIDATION_BUDGET_KINDS) {
          if (isPlainObject(bucket.kinds[k])) {
            bucket.kinds[k].max = positiveInt(bucket.kinds[k].max, budget.maxRounds - 1) + 1
          }
        }
      }
    }
  } else if (normalizedKind) {
    const state = validationBudgetState(plan, key, { defaultMax, kind: normalizedKind })
    const existingBucket = isPlainObject(budget.buckets[key]) ? budget.buckets[key] : null
    const bucket = existingBucket ?? { attempts: state.attempts, rounds: state.rounds }
    const kinds = ensureBucketKinds(bucket, existingBucket)
    kinds[normalizedKind] = {
      attempts: state.attempts,
      rounds: state.rounds,
      max: state.max + 1,
    }
    syncAggregateBucketCounters(bucket)
    budget.buckets[key] = bucket
  } else {
    const state = validationBudgetState(plan, key, { defaultMax })
    const bucket = budget.buckets[key] ?? { attempts: state.attempts, rounds: state.rounds }
    bucket.attempts = state.attempts
    bucket.rounds = state.rounds
    bucket.max = state.max + 1
    if (isPlainObject(bucket.kinds)) {
      for (const k of VALIDATION_BUDGET_KINDS) {
        if (isPlainObject(bucket.kinds[k])) {
          bucket.kinds[k].max = Math.max(positiveInt(bucket.kinds[k].max, state.max), bucket.max)
        }
      }
    }
    budget.buckets[key] = bucket
  }
  budget.updatedAt = Date.now()
  return validationBudgetState(plan, key, { defaultMax: budget.maxRounds, kind: normalizedKind })
}

/**
 * Pin one bucket's (or kind's) ceiling to an absolute value (used by the
 * escalation card, which grants exactly one extra round to the bucket/kind that ran out).
 */
export function setValidationBudgetCeiling(plan, key, ceiling, { defaultMax = 3, kind = null } = {}) {
  const budget = ensureValidationBudget(plan, { maxRounds: defaultMax })
  const normalizedKind = normalizeBudgetKind(kind)
  if (normalizedKind) {
    const state = validationBudgetState(plan, key, { defaultMax, kind: normalizedKind })
    const max = positiveInt(ceiling, state.max)
    const existingBucket = isPlainObject(budget.buckets[key]) ? budget.buckets[key] : null
    const bucket = existingBucket ?? { attempts: state.attempts, rounds: state.rounds }
    const kinds = ensureBucketKinds(bucket, existingBucket)
    kinds[normalizedKind] = {
      attempts: state.attempts,
      rounds: state.rounds,
      max,
    }
    syncAggregateBucketCounters(bucket)
    budget.buckets[key] = bucket
    budget.updatedAt = Date.now()
    return validationBudgetState(plan, key, { defaultMax, kind: normalizedKind })
  }
  const state = validationBudgetState(plan, key, { defaultMax })
  const max = positiveInt(ceiling, state.max)
  budget.maxRounds = Math.max(positiveInt(budget.maxRounds, defaultMax), max)
  const bucket = budget.buckets[key] ?? { attempts: state.attempts, rounds: state.rounds }
  bucket.attempts = state.attempts
  bucket.rounds = state.rounds
  bucket.max = max
  if (isPlainObject(bucket.kinds)) {
    for (const k of VALIDATION_BUDGET_KINDS) {
      if (isPlainObject(bucket.kinds[k])) {
        bucket.kinds[k].max = Math.max(positiveInt(bucket.kinds[k].max, state.max), max)
      }
    }
  }
  budget.buckets[key] = bucket
  budget.updatedAt = Date.now()
  return validationBudgetState(plan, key, { defaultMax: max })
}

/**
 * Budget bucket the Mission is currently blocked on: the first milestone that
 * still needs a validation receipt, or the cumulative final bucket once every
 * milestone is unlocked.
 */
export function currentValidationBudgetTarget(plan) {
  for (const milestone of sortedMilestones(plan)) {
    if (!isMilestoneRecordUnlocked(milestoneValidationRecord(plan, milestone.id))) {
      return { key: milestone.id, milestoneId: milestone.id, cumulative: false }
    }
  }
  return { key: FINAL_BUDGET_KEY, milestoneId: null, cumulative: true }
}

/**
 * Record that a bucket (and optional kind) refused an attempt, so the
 * escalation card can offer a decision instead of leaving the Mission wedged.
 * Cleared on any successful reservation, ceiling grant, or completion.
 */
export function markValidationBudgetBlocked(plan, key, { defaultMax = 3, kind = null } = {}) {
  const budget = ensureValidationBudget(plan, { maxRounds: defaultMax })
  budget.blockedBucket = typeof key === 'string' && key ? key : null
  const normalizedKind = normalizeBudgetKind(kind)
  if (normalizedKind) budget.blockedKind = normalizedKind
  else delete budget.blockedKind
  budget.updatedAt = Date.now()
  return budget.blockedBucket
}

export function clearValidationBudgetBlocked(plan, { defaultMax = 3 } = {}) {
  const budget = ensureValidationBudget(plan, { maxRounds: defaultMax })
  budget.blockedBucket = null
  delete budget.blockedKind
  budget.updatedAt = Date.now()
}

/**
 * True when the Mission cannot make validation progress: a still-needed kind on
 * the active bucket is spent, or the blocked bucket/kind that refused an attempt
 * is spent (explicit re-validation of an earlier milestone).
 */
export function isValidationBudgetExhausted(plan, { defaultMax = 3 } = {}) {
  const budget = ensureValidationBudget(plan, { maxRounds: defaultMax })
  const checkTargetKey = (targetKey, preferredKind = null) => {
    if (preferredKind) {
      return validationBudgetState(plan, targetKey, { defaultMax, kind: preferredKind }).exhausted
    }
    const bucket = isPlainObject(budget.buckets?.[targetKey]) ? budget.buckets[targetKey] : null
    const hasPerKind = isPlainObject(bucket?.kinds)
    const needed = neededValidationKindsForKey(plan, targetKey)
    if (needed.some(k => validationBudgetState(plan, targetKey, { defaultMax, kind: k }).exhausted)) {
      return true
    }
    if (!hasPerKind && targetKey === MISSION_BUDGET_KEY) {
      const state = validationBudgetState(plan, MISSION_BUDGET_KEY, { defaultMax })
      const globalAttempts = Number.isInteger(plan?.attemptsRun) ? plan.attemptsRun : 0
      const globalRounds = Number.isInteger(plan?.roundsUsed) ? plan.roundsUsed : 0
      return state.exhausted || globalAttempts >= state.max || globalRounds >= state.max
    }
    return false
  }
  const primaryKey = budget.scope === 'mission'
    ? MISSION_BUDGET_KEY
    : currentValidationBudgetTarget(plan).key
  if (checkTargetKey(primaryKey)) return true
  const blocked = budget.blockedBucket
  if (!blocked) return false
  if (budget.blockedKind) {
    return validationBudgetState(plan, blocked, { defaultMax, kind: budget.blockedKind }).exhausted
  }
  const blockedEntry = isPlainObject(budget.buckets?.[blocked]) ? budget.buckets[blocked] : null
  if (isPlainObject(blockedEntry?.kinds)) {
    return VALIDATION_BUDGET_KINDS.some(k => validationBudgetState(plan, blocked, { defaultMax, kind: k }).exhausted)
  }
  return validationBudgetState(plan, blocked, { defaultMax }).exhausted
}

/**
 * Pure cycle-safe resolution predicate (ADR-0006):
 * True when `task.status === 'completed'` OR its `supersededBy` chain reaches a
 * replacement task whose status is `'completed'`. Accepts a `Map`, task array,
 * or plain id-keyed object for `taskById`.
 */
export function isTaskResolved(task, taskById) {
  if (!task || typeof task !== 'object') return false
  if (task.status === 'completed') return true
  if (typeof task.supersededBy !== 'string' || !task.supersededBy.trim() || !taskById) return false
  const lookup = id => (taskById instanceof Map
    ? taskById.get(id)
    : (Array.isArray(taskById) ? taskById.find(item => item?.id === id) : taskById[id]))
  const visited = new Set()
  if (typeof task.id === 'string' && task.id) visited.add(task.id)
  let cursor = task
  while (cursor && typeof cursor.supersededBy === 'string' && cursor.supersededBy.trim()) {
    const nextId = cursor.supersededBy.trim()
    if (visited.has(nextId)) return false
    visited.add(nextId)
    const replacement = lookup(nextId)
    if (!replacement) return false
    if (replacement.status === 'completed') return true
    cursor = replacement
  }
  return false
}

export function milestoneProgress(plan) {
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : []
  const taskById = new Map(tasks.map(task => [task.id, task]))
  return sortedMilestones(plan).map(milestone => {
    const group = tasks.filter(task => (task.milestoneId ?? DEFAULT_MILESTONE_ID) === milestone.id)
    const resolved = group.filter(task => isTaskResolved(task, taskById)).length
    const blocked = group.filter(task => task.status === 'blocked' && !isTaskResolved(task, taskById)).length
    const completed = resolved
    const record = milestoneValidationRecord(plan, milestone.id)
    const unlocked = isMilestoneRecordUnlocked(record)
    // Mission-wide scope has a single bucket: every milestone reports the shared
    // usage instead of a permanent 0/max that never reflects the real budget.
    const budgetKey = plan?.validationBudget?.scope === 'mission' ? MISSION_BUDGET_KEY : milestone.id
    const budgetState = validationBudgetState(plan, budgetKey, {
      defaultMax: positiveInt(plan?.maxValidationRounds, 3),
    })
    return {
      id: milestone.id,
      title: milestone.title,
      description: milestone.description ?? '',
      order: milestone.order,
      status: record?.status === 'validated'
        ? 'validated'
        : record?.status === 'failed'
          ? 'failed'
          : unlocked
            ? 'validated'
            : (milestone.status ?? 'pending'),
      unlocked,
      total: group.length,
      completed,
      resolved,
      blocked,
      allTasksCompleted: group.length > 0 && blocked === 0 && resolved === group.length,
      validatedAt: record?.validatedAt ?? null,
      validatedHeadSha: record?.validatedHeadSha ?? null,
      scrutiny: record?.scrutiny ?? null,
      userTesting: record?.user_testing ?? record?.userTesting ?? null,
      assertionResults: Array.isArray(record?.assertionResults) ? record.assertionResults : [],
      attempts: budgetState.attempts,
      rounds: budgetState.rounds,
      maxAttempts: budgetState.max,
      budgetExhausted: budgetState.exhausted,
      scrutinyBudget: {
        attempts: budgetState.kinds.scrutiny.attempts,
        rounds: budgetState.kinds.scrutiny.rounds,
        max: budgetState.kinds.scrutiny.max,
        exhausted: budgetState.kinds.scrutiny.exhausted,
      },
      userTestingBudget: {
        attempts: budgetState.kinds.user_testing.attempts,
        rounds: budgetState.kinds.user_testing.rounds,
        max: budgetState.kinds.user_testing.max,
        exhausted: budgetState.kinds.user_testing.exhausted,
      },
    }
  })
}

/**
 * The validation target a plain `mission_validate` call defaults to: the first
 * un-unlocked milestone whose own tasks are all resolved (and none remain
 * unresolved `'blocked'`). Returns `null` once every milestone is unlocked
 * (final cumulative mission validation).
 */
export function defaultValidationMilestoneId(plan) {
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : []
  const taskById = new Map(tasks.map(task => [task.id, task]))
  for (const milestone of sortedMilestones(plan)) {
    const record = milestoneValidationRecord(plan, milestone.id)
    if (isMilestoneRecordUnlocked(record)) continue
    const group = tasks.filter(task => (task.milestoneId ?? DEFAULT_MILESTONE_ID) === milestone.id)
    const hasUnresolvedBlocked = group.some(task => task.status === 'blocked' && !isTaskResolved(task, taskById))
    const allDone = group.length > 0 && !hasUnresolvedBlocked && group.every(task => isTaskResolved(task, taskById))
    if (allDone) return milestone.id
  }
  return null
}

export function assertionsFor(plan, { milestoneId = null, verifier = null } = {}) {
  return (plan?.validationContract ?? []).filter(assertion => {
    if (milestoneId !== null && assertion.milestoneId !== milestoneId) return false
    if (verifier !== null && assertion.verifier !== 'both' && assertion.verifier !== verifier) return false
    return true
  })
}

export function requiredAssertionsFor(plan, { milestoneId = null, verifier = null } = {}) {
  return assertionsFor(plan, { milestoneId, verifier }).filter(assertion => assertion.required !== false)
}

function normalizeEvidenceText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

const BARE_RUBBER_STAMP_RE = /^(?:ok|okay|pass|passed|done|yes|true|good|lgtm|verified|checked|works|working|looks good|looks fine|all good|achieved|satisfied|confirmed|completed|đạt|xong|ổn|được|đúng|đã xong|đã kiểm tra|đã xác nhận)$/iu
const EVIDENCE_WRAPPER_PREFIX_RE = /^(?:(?:verified|confirmed|checked|passed|pass|ok|okay|satisfied|achieved|yes|true|assertion|requirement|that|đã xác nhận|đã kiểm tra|xác nhận|đạt)\s+)+/iu
const EVIDENCE_WRAPPER_SUFFIX_RE = /(?:\s+(?:verified|confirmed|checked|passed|pass|ok|okay|satisfied|achieved|works|working|done|cleanly|properly|successfully|as expected|đạt|xong))+$/iu
const FILLER_ONLY_RE = /^(?:ok|okay|pass|passed|done|yes|true|good|lgtm|verified|checked|works|working|cleanly|properly|successfully|as expected|satisfied|confirmed|completed|is|are|was|were|that|this|the|đạt|xong|ổn|đúng|\s)*$/iu

/**
 * Pure check for empty or tautological assertion evidence (ADR-0007):
 * rejects bare rubber-stamp words (`"ok"`, `"pass"`, `"verified"`, `"LGTM"`),
 * ID-only restatements (`"OBJ-AUTO-01 pass"`), or verbatim/subset echoes of the
 * assertion description with zero new observed evidence.
 */
export function isTautologicalAssertionEvidence(evidence, assertion = null) {
  const normEv = normalizeEvidenceText(evidence)
  if (!normEv) return true
  if (BARE_RUBBER_STAMP_RE.test(normEv)) return true

  const normId = normalizeEvidenceText(assertion?.id)
  if (normId) {
    if (normEv === normId) return true
    const withoutId = normEv.replace(normId, ' ').replace(/\s+/gu, ' ').trim()
    if (!withoutId || BARE_RUBBER_STAMP_RE.test(withoutId)) return true
  }

  const normDesc = normalizeEvidenceText(assertion?.description)
  if (normDesc) {
    const strippedEv = normEv
      .replace(EVIDENCE_WRAPPER_PREFIX_RE, '')
      .replace(EVIDENCE_WRAPPER_SUFFIX_RE, '')
      .trim()
    if (!strippedEv || BARE_RUBBER_STAMP_RE.test(strippedEv)) return true
    if (strippedEv === normDesc) return true
    if (normDesc.length >= 12) {
      if (normDesc.includes(strippedEv)) return true
      if (strippedEv.includes(normDesc)) {
        const remainder = strippedEv.replace(normDesc, ' ').replace(/\s+/gu, ' ').trim()
        if (!remainder || FILLER_ONLY_RE.test(remainder)) return true
      }
    }
  }
  return false
}

/**
 * Fail-closed assertion evidence evaluator.
 *
 * Rejects: non-array results, duplicate IDs, unknown IDs (outside the approved
 * contract for this milestone+verifier), missing required assertions and any
 * result with empty or tautological evidence text.
 */
export function validateAssertionResults({ plan, milestoneId = null, verifier = null, results } = {}) {
  const raw = results === undefined || results === null ? [] : results
  if (!Array.isArray(raw)) {
    return { ok: false, errors: ['assertion_results phải là một mảng (có thể rỗng khi hợp đồng không có assertion).'], results: [] }
  }
  const allowed = assertionsFor(plan, { milestoneId, verifier })
  const allowedById = new Map(allowed.map(assertion => [assertion.id, assertion]))
  const required = allowed.filter(assertion => assertion.required !== false)
  const seen = new Set()
  const errors = []
  const normalized = []
  for (const item of raw) {
    if (!isPlainObject(item)) {
      errors.push('Mỗi assertion_results phải là object { id, status, evidence }.')
      continue
    }
    const id = String(item.id ?? '').trim()
    if (!id) {
      errors.push('assertion_results có mục thiếu id.')
      continue
    }
    if (seen.has(id)) {
      errors.push(`assertion_results có ID trùng lặp "${id}".`)
      continue
    }
    seen.add(id)
    const assertion = allowedById.get(id)
    if (!assertion) {
      errors.push(`assertion_results chứa assertion "${id}" không thuộc hợp đồng đã duyệt cho milestone/verifier này.`)
      continue
    }
    const status = String(item.status ?? '').trim()
    if (!ASSERTION_STATUSES.includes(status)) {
      errors.push(`Assertion "${id}" có status "${status}" không hợp lệ (pass|fail|blocked).`)
      continue
    }
    const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : ''
    if (!evidence) {
      errors.push(`Assertion "${id}" thiếu evidence cụ thể (không được rỗng).`)
      continue
    }
    if (isTautologicalAssertionEvidence(evidence, assertion)) {
      errors.push(
        `Assertion "${id}" có evidence lặp lại mô tả hoặc quá chung chung (tautological); `
        + 'hãy nêu bằng chứng quan sát cụ thể (tệp/dòng mã, lệnh kiểm thử, output hoặc kết quả thực tế).',
      )
      continue
    }
    normalized.push({ id, status, evidence: evidence.slice(0, 4_000) })
  }
  for (const assertion of required) {
    if (!seen.has(assertion.id)) {
      errors.push(`Thiếu kết quả cho assertion bắt buộc "${assertion.id}": ${assertion.description}`)
    }
  }
  return { ok: errors.length === 0, errors, results: normalized }
}

export function assertionSummary(plan, { milestoneId = null } = {}) {
  const assertions = assertionsFor(plan, { milestoneId })
  const allowedIds = new Set(assertions.map(assertion => assertion.id))
  const byId = new Map()
  const records = isPlainObject(plan?.milestoneValidations) ? plan.milestoneValidations : {}
  for (const milestone of sortedMilestones(plan)) {
    if (milestoneId !== null && milestone.id !== milestoneId) continue
    const record = records[milestone.id]
    const updatedAt = record?.updatedAt ?? 0
    for (const result of Array.isArray(record?.assertionResults) ? record.assertionResults : []) {
      if (allowedIds.has(result.id)) byId.set(result.id, { ...result, _at: updatedAt })
    }
  }
  if (isPlainObject(plan?.cumulativeValidation) && Array.isArray(plan.cumulativeValidation.assertionResults)) {
    const cumAt = plan.cumulativeValidation.updatedAt ?? 0
    for (const result of plan.cumulativeValidation.assertionResults) {
      if (!allowedIds.has(result.id)) continue
      const prev = byId.get(result.id)
      if (!prev || cumAt >= prev._at) {
        byId.set(result.id, { ...result, _at: cumAt })
      }
    }
  }
  return assertions.map(assertion => ({
    id: assertion.id,
    milestoneId: assertion.milestoneId,
    description: assertion.description,
    required: assertion.required !== false,
    verifier: assertion.verifier,
    ...(assertion.synthesized === true ? { synthesized: true } : {}),
    status: byId.get(assertion.id)?.status ?? 'pending',
    evidence: byId.get(assertion.id)?.evidence ?? '',
  }))
}

const LEGAL_COMBINED_STATUSES = new Set(['pass', 'fail', 'blocked'])

function normalizeCombinedStatus(status) {
  return LEGAL_COMBINED_STATUSES.has(status) ? status : 'blocked'
}

/**
 * Merge per-assertion results across matching `(headSha, planHash)` validator
 * sides while preserving `assertion.status ∈ {pass, fail, blocked}`:
 * - `fail` always takes precedence over `pass`/`blocked`
 * - `user_testing = pass` resolves `scrutiny = blocked` (convergence fix: REG-001)
 * - `scrutiny = pass` + `user_testing = blocked` remains `blocked`
 */
export function combineKindAssertionResults(record, kinds, headSha, planHash, fallbackEntry) {
  const byId = new Map()
  const entries = []
  const kindList = Array.isArray(kinds) ? kinds : []
  for (const kindName of kindList) {
    const side = record?.[kindName]
    if (isPlainObject(side)
      && (side.headSha ?? null) === (headSha ?? null)
      && (side.planHash ?? null) === (planHash ?? null)) {
      entries.push({ kind: kindName, side })
    }
  }
  const sources = entries.length > 0
    ? entries
    : (fallbackEntry ? [{ kind: kindList[0] ?? 'scrutiny', side: fallbackEntry }] : [])

  for (const { kind, side } of sources) {
    for (const rawItem of Array.isArray(side?.assertionResults) ? side.assertionResults : []) {
      if (!rawItem || !rawItem.id) continue
      const status = normalizeCombinedStatus(rawItem.status)
      const item = rawItem.status === status ? rawItem : { ...rawItem, status }
      let slot = byId.get(item.id)
      if (!slot) {
        slot = { items: [] }
        byId.set(item.id, slot)
      }
      slot.items.push({ kind, item })
    }
  }

  const combined = []
  for (const slot of byId.values()) {
    const failEntry = slot.items.find(entry => entry.item.status === 'fail')
    if (failEntry) {
      combined.push(failEntry.item)
      continue
    }
    const userTestingPass = slot.items.find(
      entry => entry.kind === 'user_testing' && entry.item.status === 'pass',
    )
    if (userTestingPass) {
      combined.push(userTestingPass.item)
      continue
    }
    const blockedEntry = slot.items.find(entry => entry.item.status === 'blocked')
    if (blockedEntry) {
      combined.push(blockedEntry.item)
      continue
    }
    const passEntry = slot.items[slot.items.length - 1]
    if (passEntry) combined.push(passEntry.item)
  }
  return combined
}

function buildValidationRecord(previous, plan, {
  kind,
  verdict = null,
  assertionResults = [],
  at = Date.now(),
  headSha = null,
  planHash = null,
  snapshotSha256 = null,
  summary = '',
  skipped = false,
  error = null,
} = {}, { preserveUnlock = true } = {}) {
  const normalizedKind = kind === 'single' ? 'scrutiny' : kind
  const entry = {
    verdict,
    passed: verdict === 'PASS' || verdict === 'PASS_WITH_NOTES',
    skipped: Boolean(skipped),
    summary: String(summary ?? '').slice(0, 4_000),
    assertionResults: Array.isArray(assertionResults) ? assertionResults : [],
    at,
    headSha,
    planHash,
    ...(typeof snapshotSha256 === 'string' && snapshotSha256 ? { snapshotSha256 } : {}),
    ...(error ? { error: String(error).slice(0, 2_000) } : {}),
  }
  const requiredKinds = plan?.validationMode === 'single' ? ['scrutiny'] : ['scrutiny', 'user_testing']
  const activeKinds = [...new Set([...requiredKinds, normalizedKind])]
  const record = {
    ...previous,
    [normalizedKind]: entry,
    validatedHeadSha: headSha,
    validatedPlanHash: planHash,
    updatedAt: at,
  }
  record.assertionResults = combineKindAssertionResults(record, activeKinds, headSha, planHash, entry)
  const kindsPassed = requiredKinds.every(required => {
    const side = record[required]
    return side?.passed === true
      && (side.headSha ?? null) === (headSha ?? null)
      && (side.planHash ?? null) === (planHash ?? null)
  })
  const assertionPass = record.assertionResults.every(item => item.status === 'pass')
  record.status = kindsPassed && assertionPass && verdict !== 'ERROR' ? 'validated' : (verdict === 'ERROR' ? 'failed' : 'pending')
  if (record.status === 'validated') record.validatedAt = at
  if (preserveUnlock) {
    const wasUnlocked = isMilestoneRecordUnlocked(previous)
    const nowValidated = record.status === 'validated'
    record.unlocked = Boolean(wasUnlocked || nowValidated)
    record.unlockedAt = previous.unlockedAt ?? (wasUnlocked ? previous.validatedAt ?? null : null) ?? (nowValidated ? at : null)
    record.unlockedHeadSha = previous.unlockedHeadSha ?? (wasUnlocked ? previous.validatedHeadSha ?? null : null) ?? (nowValidated ? headSha : null)
    record.unlockedPlanHash = previous.unlockedPlanHash ?? (wasUnlocked ? previous.validatedPlanHash ?? null : null) ?? (nowValidated ? planHash : null)
  }
  return record
}

/**
 * Record one validator kind's result for a milestone. A milestone becomes
 * `validated` (and earns a durable historical `unlocked` receipt) only when
 * every required validator kind has passed on the same headSha/planHash AND the
 * assertion evidence evaluator accepted the submitted results.
 */
export function recordMilestoneValidation(plan, milestoneId, options = {}) {
  if (!isPlainObject(plan.milestoneValidations)) plan.milestoneValidations = {}
  const previous = isPlainObject(plan.milestoneValidations[milestoneId]) ? plan.milestoneValidations[milestoneId] : {}
  const record = buildValidationRecord(previous, plan, options, { preserveUnlock: true })
  plan.milestoneValidations[milestoneId] = record
  syncMilestoneStatuses(plan)
  return record
}

/**
 * Record one validator kind's result for the cumulative final mission check on
 * the final integrated head across all required assertions.
 */
export function recordCumulativeValidation(plan, options = {}) {
  const previous = isPlainObject(plan.cumulativeValidation) ? plan.cumulativeValidation : {}
  const record = buildValidationRecord(previous, plan, options, { preserveUnlock: false })
  plan.cumulativeValidation = record
  return record
}

export function syncMilestoneStatuses(plan) {
  if (!Array.isArray(plan?.milestones)) return plan?.milestones
  const records = isPlainObject(plan.milestoneValidations) ? plan.milestoneValidations : {}
  if (Object.keys(records).length === 0 && isPlainObject(plan) && plan.cumulativeValidation) {
    plan.cumulativeValidation = null
  }
  let previousUnlocked = true
  for (const milestone of sortedMilestones(plan)) {
    const record = records[milestone.id]
    const unlocked = isMilestoneRecordUnlocked(record)
    if (record?.status === 'validated') {
      milestone.status = 'validated'
    } else if (record?.status === 'failed') {
      milestone.status = 'failed'
      if (!unlocked) previousUnlocked = false
    } else if (unlocked) {
      milestone.status = 'validated'
    } else if (previousUnlocked) {
      milestone.status = 'active'
      previousUnlocked = false
    } else {
      milestone.status = 'pending'
      previousUnlocked = false
    }
  }
  return plan.milestones
}

/**
 * Cumulative final acceptance: every milestone must hold a historical unlock
 * receipt, either a cumulative validation on `(headSha, planHash)` or current
 * per-milestone receipts on `(headSha, planHash)` must exist, and every
 * required assertion across all milestones must have passed on `(headSha, planHash)`.
 */
export function evaluateFinalAcceptance(plan, { headSha = null, planHash = null } = {}) {
  const errors = []
  const milestones = sortedMilestones(plan)
  if (milestones.length === 0) {
    errors.push('Mission không có milestone nào để nghiệm thu.')
    return { ok: false, errors }
  }
  const records = isPlainObject(plan?.milestoneValidations) ? plan.milestoneValidations : {}
  for (const milestone of milestones) {
    const record = records[milestone.id]
    if (!isMilestoneRecordUnlocked(record)) {
      errors.push(`Milestone ${milestone.id} chưa được cả hai validator xác nhận.`)
    }
  }
  const cumulativeRecord = isPlainObject(plan?.cumulativeValidation) ? plan.cumulativeValidation : null
  const hasCumulativeOnTarget = isValidationRecordCurrent(cumulativeRecord, { headSha, planHash })
  if (!hasCumulativeOnTarget) {
    for (const milestone of milestones) {
      const record = records[milestone.id]
      if (!isMilestoneRecordUnlocked(record)) continue
      if (record.status !== 'validated') {
        errors.push(`Milestone ${milestone.id} chưa hoàn tất kiểm định trên HEAD hiện tại; phải kiểm định lại.`)
        continue
      }
      if (headSha && record.validatedHeadSha !== headSha) {
        errors.push(
          `Milestone ${milestone.id} được xác nhận trên ${String(record.validatedHeadSha ?? 'unknown').slice(0, 12)} `
          + `nhưng HEAD tích hợp hiện tại là ${String(headSha).slice(0, 12)}; phải kiểm định lại.`,
        )
      }
      if (planHash && record.validatedPlanHash !== planHash) {
        errors.push(`Milestone ${milestone.id} được xác nhận trên planHash cũ; phải kiểm định lại.`)
      }
    }
  }
  const verifiedById = new Map()
  for (const milestone of milestones) {
    const record = records[milestone.id]
    if (!isValidationRecordCurrent(record, { headSha, planHash })) continue
    for (const item of Array.isArray(record?.assertionResults) ? record.assertionResults : []) {
      verifiedById.set(item.id, item)
    }
  }
  if (hasCumulativeOnTarget) {
    for (const item of Array.isArray(cumulativeRecord?.assertionResults) ? cumulativeRecord.assertionResults : []) {
      verifiedById.set(item.id, item)
    }
  }
  const fallbackById = new Map()
  for (const milestone of milestones) {
    for (const item of Array.isArray(records[milestone.id]?.assertionResults) ? records[milestone.id].assertionResults : []) {
      fallbackById.set(item.id, item)
    }
  }
  for (const item of Array.isArray(cumulativeRecord?.assertionResults) ? cumulativeRecord.assertionResults : []) {
    fallbackById.set(item.id, item)
  }
  for (const assertion of requiredAssertionsFor(plan)) {
    const currentResult = verifiedById.get(assertion.id)
    if (currentResult) {
      if (currentResult.status !== 'pass') {
        errors.push(`Assertion bắt buộc "${assertion.id}" hiện là "${currentResult.status}", không phải pass.`)
      }
      continue
    }
    const latest = fallbackById.get(assertion.id)
    if (latest && latest.status !== 'pass') {
      errors.push(`Assertion bắt buộc "${assertion.id}" hiện là "${latest.status}", không phải pass.`)
    } else {
      errors.push(`Assertion bắt buộc "${assertion.id}" chưa có bằng chứng trên HEAD/planHash hiện tại; phải kiểm định lại.`)
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Whether a plan task has been superseded by a fix task (excluding it from
 * `maxTotalTasks` capacity checks and active scope overlap checks while leaving
 * Shared Tasks Board legal enums and `blockedBy` references intact).
 */
export function isSupersededTask(task, newlySupersededIds = null) {
  if (!task || typeof task !== 'object') return false
  if (typeof task.supersededBy === 'string' && task.supersededBy.trim().length > 0) return true
  if (task.integrationStatus === 'superseded') return true
  if (newlySupersededIds && newlySupersededIds.has(task.id)) return true
  return false
}

/** Count non-superseded active tasks when checking `maxTotalTasks` capacity. */
export function countActiveTasks(tasks, newlySupersededIds = null) {
  if (!Array.isArray(tasks)) return 0
  return tasks.filter(task => !isSupersededTask(task, newlySupersededIds)).length
}

/**
 * Append targeted fix tasks linked to failed assertions inside their milestone.
 * Enforces the active task cap (excluding superseded tasks), scope overlap inside the
 * milestone, and resets that milestone's validation record so fixes cannot be
 * sealed without re-validation.
 */
export function appendFixTasks(plan, rawTasks, {
  at = Date.now(),
  maxTotalTasks = MAX_MISSION_TASKS_TOTAL,
  maxFixTasks = MAX_FIX_TASKS_PER_REQUEST,
} = {}) {
  const list = Array.isArray(rawTasks) ? rawTasks : []
  if (list.length === 0) throw new Error('mission_add_fix_tasks cần ít nhất 1 fix task.')
  const fixCap = Number.isSafeInteger(maxFixTasks) && maxFixTasks >= 1 ? maxFixTasks : MAX_FIX_TASKS_PER_REQUEST
  if (list.length > fixCap) {
    throw new Error(`Mỗi lần chỉ được thêm tối đa ${fixCap} fix task.`)
  }
  const totalCap = Number.isSafeInteger(maxTotalTasks) && maxTotalTasks >= 1 ? maxTotalTasks : MAX_MISSION_TASKS_TOTAL
  const existing = Array.isArray(plan?.tasks) ? plan.tasks : []
  const byId = new Map(existing.map(task => [task.id, task]))
  const incomingSupersedes = new Set()
  for (const item of list) {
    if (!Array.isArray(item?.supersedes_task_ids)) continue
    for (const targetId of item.supersedes_task_ids) {
      const cleanId = String(targetId ?? '').trim()
      if (cleanId && byId.has(cleanId)) incomingSupersedes.add(cleanId)
    }
  }
  const activeExisting = countActiveTasks(existing, incomingSupersedes)
  const projected = activeExisting + list.length
  if (projected > totalCap) {
    throw new Error(`Tổng số task vượt trần ${totalCap} (hiện ${activeExisting} active + ${list.length} fix).`)
  }
  const milestones = Array.isArray(plan?.milestones) ? plan.milestones : []
  const milestoneIds = new Set(milestones.map(m => m.id))
  const assertions = Array.isArray(plan?.validationContract) ? plan.validationContract : []
  const failedAssertions = new Set()
  const records = isPlainObject(plan?.milestoneValidations) ? plan.milestoneValidations : {}
  for (const record of Object.values(records)) {
    for (const result of Array.isArray(record?.assertionResults) ? record.assertionResults : []) {
      if (result.status === 'fail' || result.status === 'blocked') failedAssertions.add(result.id)
    }
  }
  for (const result of Array.isArray(plan?.cumulativeValidation?.assertionResults) ? plan.cumulativeValidation.assertionResults : []) {
    if (result.status === 'fail' || result.status === 'blocked') failedAssertions.add(result.id)
  }
  for (const result of Array.isArray(plan?.lastValidation?.assertionResults) ? plan.lastValidation.assertionResults : []) {
    if (result.status === 'fail' || result.status === 'blocked') failedAssertions.add(result.id)
  }
  const defaultMilestone = defaultValidationMilestoneId(plan)
    ?? sortedMilestones(plan).find(m => m.status === 'active' || m.status === 'failed')?.id
    ?? sortedMilestones(plan)[0]?.id
    ?? DEFAULT_MILESTONE_ID
  const added = []
  const supersededLinks = []
  for (const item of list) {
    const id = exactId(item?.id, 'Fix task ID', TASK_ID_RE, 48)
    if (byId.has(id)) throw new Error(`Fix task ID "${id}" đã tồn tại trong Mission.`)
    const assertionIds = Array.isArray(item?.assertion_ids)
      ? [...new Set(item.assertion_ids.map(value => String(value ?? '').trim()).filter(Boolean))]
      : []
    const supersedesTaskIds = Array.isArray(item?.supersedes_task_ids)
      ? [...new Set(item.supersedes_task_ids.map(value => String(value ?? '').trim()).filter(Boolean))]
      : []
    let milestoneId
    if (assertions.length > 0 && assertionIds.length === 0 && supersedesTaskIds.length === 0) {
      throw new Error(`Fix task "${id}" phải liên kết ít nhất một assertion_ids bị fail (hoặc supersedes_task_ids).`)
    }
    if (assertionIds.length > 0) {
      const resolvedAssertions = assertionIds.map(assertionId => {
        const assertion = assertions.find(entry => entry.id === assertionId)
        if (!assertion) throw new Error(`Fix task "${id}" tham chiếu assertion "${assertionId}" không tồn tại.`)
        if (failedAssertions.size > 0 && !failedAssertions.has(assertionId)) {
          throw new Error(`Fix task "${id}" chỉ được liên kết assertion đang fail/blocked; "${assertionId}" không nằm trong danh sách lỗi.`)
        }
        return assertion
      })
      const assertionMilestones = new Set(resolvedAssertions.map(assertion => assertion.milestoneId))
      if (assertionMilestones.size > 1) {
        throw new Error(`Fix task "${id}" gắn assertion thuộc nhiều milestone; hãy tách thành nhiều fix task.`)
      }
      milestoneId = item?.milestone_id === undefined || item?.milestone_id === null || item?.milestone_id === ''
        ? [...assertionMilestones][0]
        : String(item.milestone_id).trim()
      if (!milestoneIds.has(milestoneId)) throw new Error(`Fix task "${id}" tham chiếu milestone "${milestoneId}" không tồn tại.`)
      if ([...assertionMilestones][0] !== milestoneId) {
        throw new Error(`Fix task "${id}" phải nằm trong milestone ${[...assertionMilestones][0]} của assertion bị lỗi.`)
      }
    } else {
      const firstSuperseded = supersedesTaskIds.length > 0 ? byId.get(supersedesTaskIds[0]) : null
      milestoneId = item?.milestone_id === undefined || item?.milestone_id === null || item?.milestone_id === ''
        ? (firstSuperseded?.milestoneId ?? defaultMilestone)
        : String(item.milestone_id).trim()
      if (!milestoneIds.has(milestoneId)) throw new Error(`Fix task "${id}" tham chiếu milestone "${milestoneId}" không tồn tại.`)
    }
    for (const targetId of supersedesTaskIds) {
      const target = byId.get(targetId)
      if (!target) throw new Error(`Fix task "${id}" khai báo supersedes_task_ids "${targetId}" không tồn tại trong Mission.`)
      if ((target.milestoneId ?? DEFAULT_MILESTONE_ID) !== milestoneId) {
        throw new Error(`Fix task "${id}" (milestone ${milestoneId}) không thể supersede task "${targetId}" thuộc milestone ${target.milestoneId ?? DEFAULT_MILESTONE_ID}.`)
      }
      supersededLinks.push({ target, fixTaskId: id })
    }
    const task = normalizePlanTask({ ...item, milestone_id: milestoneId, assertion_ids: assertionIds }, milestones, assertions)
    task.assertionIds = assertionIds
    task.origin = 'fix'
    task.fixForAssertions = assertionIds
    task.supersedesTaskIds = supersedesTaskIds
    added.push(task)
    byId.set(id, task)
  }
  // Compute supersedesSet BEFORE overlap checks so a fix task superseding a
  // failed/blocked task never self-conflicts on write_scopes (ADR-0006).
  const supersedesSet = new Set(supersededLinks.map(({ target }) => target.id))
  // Scope overlap among the projected active (non-completed, non-superseded) tasks of the same milestone.
  const milestoneGroups = new Map()
  for (const task of [
    ...existing.filter(task => task.status !== 'completed' && !isSupersededTask(task, supersedesSet)),
    ...added,
  ]) {
    const key = task.milestoneId ?? DEFAULT_MILESTONE_ID
    if (!milestoneGroups.has(key)) milestoneGroups.set(key, [])
    milestoneGroups.get(key).push(task)
  }
  for (const group of milestoneGroups.values()) {
    const conflicts = findOverlaps(group)
    if (conflicts.length > 0) throw new Error(describeOverlaps(conflicts))
  }
  for (const { target, fixTaskId } of supersededLinks) {
    target.supersededBy = fixTaskId
  }
  plan.tasks = [...existing, ...added]
  for (const milestoneId of new Set(added.map(task => task.milestoneId))) {
    if (isPlainObject(plan.milestoneValidations)) delete plan.milestoneValidations[milestoneId]
  }
  if (!isPlainObject(plan.milestoneValidations)) plan.milestoneValidations = {}
  plan.cumulativeValidation = null
  syncMilestoneStatuses(plan)
  plan.validatedCycle = -1
  plan.validatedHeadSha = null
  plan.validatedPlanHash = null
  plan.validationCycle = (Number.isInteger(plan.validationCycle) ? plan.validationCycle : 0) + 1
  plan.planHash = computePlanHash(plan)
  plan.planVersion = (Number.isInteger(plan.planVersion) ? plan.planVersion : 0) + 1
  plan.updatedAt = at
  if (!Array.isArray(plan.history)) plan.history = []
  const fixSummary = `Thêm ${added.length} fix task (${added.map(task => task.id).join(', ')})`
    + (added.some(task => task.fixForAssertions.length > 0) ? ' cho assertion bị lỗi.' : '.')
  plan.history.push({
    name: 'lead',
    role: 'lead',
    kind: 'fix_tasks_added',
    reason: 'fix_tasks_added',
    taskIds: added.map(task => task.id),
    assertionIds: [...new Set(added.flatMap(task => task.fixForAssertions))],
    at,
    summary: fixSummary,
    text: fixSummary,
  })
  return added
}

export const PLAN_QUALITY_MIN_DESC_STANDARD = 80
export const PLAN_QUALITY_MIN_DESC_DEEP = 120
export const PLAN_QUALITY_MAX_SINGLE_TASK_FILES = 4
export const PLAN_QUALITY_MAX_MILESTONE_TASKS = 7
export const PLAN_QUALITY_MAX_MILESTONE_WORKTREES_LARGE = 6
export const PLAN_QUALITY_MAX_MILESTONE_ASSERTIONS = 7
export const PLAN_QUALITY_MAX_MILESTONE_SHARE = 0.65
const VERIFIER_EXECUTION_HINT_RE = /(?:^|\s|['"`])(?:npm\s+(?:test|run|exec)|pnpm\s+(?:test|run|exec)|yarn\s+(?:test|run)|bun\s+(?:test|run)|npx\s+|node\s+--test\b|node\s+-[ec]\b|pytest\b|vitest\b|jest\b|mocha\b|cargo\s+(?:test|build|check)\b|go\s+test\b|make\b|docker\b|curl\b|playwright\b|cypress\b|(?:npm|pnpm)\s+pack\b|tsc\s+--noEmit\b)/iu

function taskWriteScopesList(task) {
  const raw = Array.isArray(task?.writeScopes)
    ? task.writeScopes
    : (Array.isArray(task?.write_scopes) ? task.write_scopes : [])
  return [...new Set(raw.map(s => String(s ?? '').trim()).filter(Boolean))]
}

function taskMilestoneKey(task) {
  const id = task?.milestoneId ?? task?.milestone_id
  return typeof id === 'string' && id.trim() ? id.trim() : DEFAULT_MILESTONE_ID
}

function assertionMilestoneKey(assertion) {
  const id = assertion?.milestoneId ?? assertion?.milestone_id
  return typeof id === 'string' && id.trim() ? id.trim() : DEFAULT_MILESTONE_ID
}

/**
 * Calibrated Plan Quality Gate (pure).
 *
 * - Keeps small `readonly`-only missions (and single-worktree standard missions)
 *   lightweight with zero extra friction when no sizing/verifier warnings trigger.
 * - Enforces ADR-0014 Milestone & Task Sizing + Verifier Type checks:
 *   * Gates mega-milestones carrying >65% worktree share when >=8 worktrees,
 *     or >7 tasks / >7 assertions in multi-milestone plans (or >6 worktrees when >=8).
 *   * Warns on oversized single-worker tasks (>4 write_scopes; severe if >25).
 *   * Warns when `verifier: "scrutiny"` declares runtime test/build/pack commands
 *     in `verify_hint` (recommending `verifier: "user_testing"`).
 */
export function evaluatePlanQuality({
  tasks = [],
  milestones = [],
  validationContract = [],
  designOptions = [],
  risks = [],
  deepPlanning = false,
  planningStats = null,
  clarifications = null,
  hasUserQuestions = false,
  minDescStandard = PLAN_QUALITY_MIN_DESC_STANDARD,
  minDescDeep = PLAN_QUALITY_MIN_DESC_DEEP,
} = {}) {
  const deepDescMin = Number.isSafeInteger(minDescDeep) && minDescDeep >= 0 ? minDescDeep : PLAN_QUALITY_MIN_DESC_DEEP
  const stdDescMin = Number.isSafeInteger(minDescStandard) && minDescStandard >= 0 ? minDescStandard : PLAN_QUALITY_MIN_DESC_STANDARD
  const taskList = Array.isArray(tasks) ? tasks : []
  const worktreeTasks = taskList.filter(t => t?.mode === 'worktree')
  const assertions = Array.isArray(validationContract) ? validationContract : []
  // Synthesized baseline assertions (OBJ-AUTO-01) guard single-worktree standard
  // missions at validation time, but must never satisfy the explicit assertion
  // requirement on deepPlanning or multi-worktree (>=2) plans.
  const declaredAssertions = assertions.filter(a => a?.synthesized !== true)
  const options = Array.isArray(designOptions) ? designOptions : []
  const riskList = Array.isArray(risks) ? risks : []
  const researchRuns = Number.isInteger(planningStats?.researchRuns) ? planningStats.researchRuns : 0
  const qualityNudged = Boolean(planningStats?.qualityNudged)
  const clarificationsAsked = Number.isInteger(planningStats?.clarificationsAsked) ? planningStats.clarificationsAsked : 0
  const interviewNudged = Boolean(planningStats?.interviewNudged)
  const interviewDismissed = Boolean(planningStats?.interviewDismissed)
  const hasClarificationStatus = typeof clarifications?.status === 'string' && clarifications.status.trim().length > 0

  // ADR-0014 Milestone & Task Sizing + Verifier Type checks
  const sizingIssues = []
  const warnings = []
  const milestoneList = Array.isArray(milestones) ? milestones : []
  const distinctMilestones = new Set(milestoneList.map(m => m?.id).filter(Boolean))
  for (const task of taskList) distinctMilestones.add(taskMilestoneKey(task))
  for (const assertion of declaredAssertions) distinctMilestones.add(assertionMilestoneKey(assertion))
  const isMultiMilestone = distinctMilestones.size >= 2

  const tasksByMilestone = new Map()
  const worktreesByMilestone = new Map()
  for (const task of taskList) {
    const mId = taskMilestoneKey(task)
    tasksByMilestone.set(mId, (tasksByMilestone.get(mId) ?? 0) + 1)
    if (task?.mode === 'worktree') {
      worktreesByMilestone.set(mId, (worktreesByMilestone.get(mId) ?? 0) + 1)
    }
  }
  const assertionsByMilestone = new Map()
  const requiredAssertionsByMilestone = new Map()
  for (const assertion of declaredAssertions) {
    const mId = assertionMilestoneKey(assertion)
    assertionsByMilestone.set(mId, (assertionsByMilestone.get(mId) ?? 0) + 1)
    if (assertion?.required !== false) {
      requiredAssertionsByMilestone.set(mId, (requiredAssertionsByMilestone.get(mId) ?? 0) + 1)
    }
  }

  for (const mId of distinctMilestones) {
    const mTasks = tasksByMilestone.get(mId) ?? 0
    const mWorktrees = worktreesByMilestone.get(mId) ?? 0
    const mAssertions = assertionsByMilestone.get(mId) ?? 0
    const mRequiredAssertions = requiredAssertionsByMilestone.get(mId) ?? 0
    if (worktreeTasks.length >= 8) {
      const share = mWorktrees / worktreeTasks.length
      if (mWorktrees > PLAN_QUALITY_MAX_MILESTONE_WORKTREES_LARGE || share > PLAN_QUALITY_MAX_MILESTONE_SHARE) {
        const pct = Math.round(share * 100)
        sizingIssues.push(
          `Mega-milestone "${mId}" chiếm quá lớn (${mWorktrees}/${worktreeTasks.length} worktree tasks, ${pct}%; giới hạn ≤${PLAN_QUALITY_MAX_MILESTONE_WORKTREES_LARGE} worktree và ≤65% khi ≥8 worktree). Hãy tách bớt sang milestone khác.`,
        )
      }
      if (mRequiredAssertions > PLAN_QUALITY_MAX_MILESTONE_WORKTREES_LARGE) {
        sizingIssues.push(
          `Milestone "${mId}" có ${mRequiredAssertions} required assertions (>6 trong kế hoạch ≥8 worktree). Hãy chia nhỏ milestone để tránh phình ngữ cảnh kiểm định.`,
        )
      }
    } else if (isMultiMilestone) {
      if (mTasks > PLAN_QUALITY_MAX_MILESTONE_TASKS) {
        sizingIssues.push(
          `Mega-milestone "${mId}" trong kế hoạch đa milestone chứa ${mTasks} tasks (>${PLAN_QUALITY_MAX_MILESTONE_TASKS}). Hãy cân bằng lại sang milestone khác.`,
        )
      }
      if (mAssertions > PLAN_QUALITY_MAX_MILESTONE_ASSERTIONS) {
        sizingIssues.push(
          `Mega-milestone "${mId}" trong kế hoạch đa milestone chứa ${mAssertions} assertions (>${PLAN_QUALITY_MAX_MILESTONE_ASSERTIONS}). Hãy phân bổ lại assertion theo từng milestone.`,
        )
      }
    }
  }

  for (const task of worktreeTasks) {
    const scopes = taskWriteScopesList(task)
    if (scopes.length > PLAN_QUALITY_MAX_SINGLE_TASK_FILES) {
      const severityNote = scopes.length > 25 ? ' (>25 scopes — rủi ro rất cao)' : ''
      warnings.push(
        `Task worktree "${task.id}" gộp quá nhiều phạm vi ghi (${scopes.length} > ${PLAN_QUALITY_MAX_SINGLE_TASK_FILES} write_scopes${severityNote}); nên tách nhỏ task theo module để tránh timeout và phình diff.`,
      )
    }
  }

  for (const assertion of declaredAssertions) {
    if (assertion?.verifier !== 'scrutiny') continue
    const hint = String(assertion?.verifyHint ?? assertion?.verify_hint ?? '').trim()
    if (hint && VERIFIER_EXECUTION_HINT_RE.test(hint)) {
      warnings.push(
        `Assertion "${assertion.id}" đặt verifier="scrutiny" nhưng verify_hint yêu cầu chạy lệnh thực thi ("${hint.slice(0, 120)}"); hãy đổi sang verifier="user_testing" để tránh Scrutiny bị chặn bởi Zero-Exec Sandbox.`,
      )
    }
  }

  // Small readonly-only or single-worktree standard plans stay lightweight.
  if (!deepPlanning && worktreeTasks.length < 2 && sizingIssues.length === 0 && warnings.length === 0) {
    return { ok: true, issues: [], researchNudge: false }
  }

  const isSubstantiveDeepPlan = worktreeTasks.length >= 1 || taskList.length >= 3
  const shouldInterviewNudge = Boolean(
    deepPlanning
    && isSubstantiveDeepPlan
    && hasUserQuestions
    && clarificationsAsked === 0
    && !hasClarificationStatus
    && !interviewNudged
    && !interviewDismissed,
  )

  const interviewNudgeMessage = 'Chế độ Deep Planning đang BẬT nhưng chưa có bước phỏng vấn làm rõ (`ask_user_question`) và chưa khai báo `clarifications.status`. '
    + 'Hãy đọc mã nguồn thực tế trước rồi hỏi 1–2 batch câu hỏi ngắn gọn có phương án khuyến nghị qua `ask_user_question` nếu còn điểm mở (phạm vi/non-goals, tiêu chí nghiệm thu, đánh đổi kiến trúc/UX/dữ liệu), '
    + 'hoặc nếu đặc tả đã khóa chặt không còn đánh đổi mở, hãy gọi lại `mission_propose_plan` kèm `clarifications: { status: "locked_spec", decisions: [...], assumptions: [...] }`.'

  // Deep planning one-time research nudge (never deadlocks on retry).
  // When both research and interview have not run yet, combine into one non-deadlocking
  // nudge so Lead addresses both without wasting extra turns or deadlocking retries.
  if (deepPlanning && worktreeTasks.length >= 1 && researchRuns === 0 && !qualityNudged) {
    const nudgeIssues = [
      'Chế độ Deep Planning đang BẬT nhưng chưa chạy `mission_planning_research` trước khi đề xuất kế hoạch có task `worktree`. '
      + 'Hãy chạy ít nhất 1 đợt khảo sát song song (`codebase_scout` và/hoặc `capability_curator`, `web_researcher`) để xác minh mã nguồn thực tế, callers, test và `write_scopes`. '
      + '(Nếu môi trường offline hoặc đã đọc trực tiếp đủ tệp liên quan, hãy gọi lại `mission_propose_plan` lần nữa để tiếp tục.)',
      ...(shouldInterviewNudge ? [interviewNudgeMessage] : []),
    ]
    return {
      ok: false,
      researchNudge: true,
      interviewNudge: shouldInterviewNudge,
      issues: nudgeIssues,
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  const issues = [...sizingIssues]
  if (deepPlanning) {
    if (worktreeTasks.length >= 1) {
      if (declaredAssertions.length === 0) {
        issues.push('Thiếu `assertions` (validation contract): kế hoạch Deep Planning có task `worktree` bắt buộc có ít nhất 1 assertion kiểm chứng được.')
      } else if (!declaredAssertions.some(a => typeof a?.verifyHint === 'string' && a.verifyHint.trim().length > 0)) {
        issues.push('Thiếu `verify_hint` trong `assertions`: ít nhất 1 assertion phải nêu rõ lệnh kiểm thử hoặc kịch bản xác minh cụ thể trong `verify_hint`.')
      }
    }
    if (riskList.length < 1) {
      issues.push('Thiếu `risks`: kế hoạch Deep Planning bắt buộc khai báo ít nhất 1 rủi ro và biện pháp giảm thiểu (`[{ risk, mitigation }]`).')
    }
    if (options.length < 2 || !options.some(o => o?.chosen === true)) {
      issues.push('Thiếu `design_options` đạt chuẩn: kế hoạch Deep Planning bắt buộc cân nhắc ít nhất 2 phương án thiết kế (`[{ title, summary, pros?, cons?, chosen? }]`) và đánh dấu ít nhất 1 phương án `chosen: true`.')
    }
    const shallowWorktrees = deepDescMin > 0
      ? worktreeTasks.filter(t => String(t?.description ?? '').trim().length < deepDescMin)
      : []
    if (shallowWorktrees.length > 0) {
      issues.push(
        `Mô tả quá sơ sài (<${deepDescMin} ký tự) ở task worktree: ${shallowWorktrees.map(t => `"${t.id}"`).join(', ')}. `
        + 'Hãy viết đủ 5 phần: tệp/symbol đã xác minh, thay đổi + Cross-Task Interface Contract, edge cases/guardrails, lệnh kiểm thử & tiêu chí nghiệm thu, và non-goals.',
      )
    }
    if (shouldInterviewNudge) {
      issues.push(interviewNudgeMessage)
    }
  } else if (worktreeTasks.length >= 2) {
    // Standard multi-worktree plan (`worktreeTasks.length >= 2`).
    if (declaredAssertions.length === 0) {
      issues.push('Kế hoạch đa worktree (≥2 task `worktree`) bắt buộc khai báo ít nhất 1 assertion trong `assertions` để Validator kiểm chứng thay đổi.')
    }
    if (riskList.length < 1) {
      issues.push('Kế hoạch đa worktree (≥2 task `worktree`) bắt buộc khai báo ít nhất 1 rủi ro và biện pháp giảm thiểu trong `risks` (`[{ risk, mitigation }]`).')
    }
    const shallowWorktrees = stdDescMin > 0
      ? worktreeTasks.filter(t => String(t?.description ?? '').trim().length < stdDescMin)
      : []
    if (shallowWorktrees.length > 0) {
      issues.push(
        `Mô tả task worktree quá ngắn (<${stdDescMin} ký tự): ${shallowWorktrees.map(t => `"${t.id}"`).join(', ')}. `
        + 'Với kế hoạch đa worktree, mỗi task `worktree` cần nêu rõ tệp/symbol, thay đổi + Cross-Task Interface Contract và tiêu chí/lệnh kiểm thử.',
      )
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    warnings,
    researchNudge: false,
    interviewNudge: shouldInterviewNudge,
  }
}



