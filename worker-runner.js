// Worker dispatch orchestration: prioritized pool failover, isolated worktrees,
// lineage preparation, deadlines, and result settlement.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { MAX_DISPATCH_PROMPT_CHARS, makeSubagentName } from './dispatch.js'
import * as artifactsMod from './artifacts.js'
import { writeWorkerReport } from './artifacts.js'
import { MAX_TASK_RUN_HISTORY } from './state.js'
import {
  buildGitEnv,
  cleanupMissionWorktrees,
  ensureWorktreeNodeModules,
  evaluateSalvageableWorktree,
  inspectGitRepo,
  summarizeWorktreeState,
} from './worktree.js'
import { INTEGRATION_TASK_STATUS, checkTaskScopeDiff, syncWorktreeWithIntegration } from './integration.js'
import { canSteerChild, safeSteerChild } from './host-adapter.js'
import * as contractMod from './contract.js'
import {
  DEFAULT_MILESTONE_ID,
  assertionSummary,
  collectApprovedWriteScopes,
  computePlanHash,
  describeOverlaps,
  findScopesOutsideApproved,
  isMilestoneDispatchable,
  sanitizeWriteScopes,
  validateRawWriteScopes,
} from './contract.js'
import { execFilePlatformOptions, gitPlatformArgs, resolveGitBinary } from './platform.js'
import { pickNextPoolTier, routeKey } from './pool.js'
import {
  DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS,
  MAX_WORKER_SOFT_WRAP_UP_LEAD_MS,
  MIN_WORKER_SOFT_WRAP_UP_LEAD_MS,
  computeWorkerSoftWrapUpAtMs,
  sanitizeWorkerSoftWrapUpLeadMs,
  validateLiveConfig,
} from './models.js'
import { buildRoleAllowlist, discoverCapabilitiesCatalog } from './capabilities.js'
import { buildWorkerPrompt } from './plan-review.js'
import { ensureLegacyMilestones } from './projection.js'
import {
  clipText,
  createMissionMessage,
  ignore,
  isPlainObject,
  isRouteSelectionFailure,
  markPoolTierDegraded,
  poolTierModel,
  summarize,
  tierRoute,
  token,
} from './util.js'

const execFileAsync = promisify(execFile)
const MAX_WARM_DIFF_STAT_CHARS = 2_500
const MAX_WARM_REPORT_EXCERPT_CHARS = 2_500
const MAX_WARM_DIRTY_FILES = 30

export {
  DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS,
  MAX_WORKER_SOFT_WRAP_UP_LEAD_MS,
  MIN_WORKER_SOFT_WRAP_UP_LEAD_MS,
  computeWorkerSoftWrapUpAtMs,
}
export const MIN_WORKER_SOFT_WRAP_UP_TIMEOUT_MS = 300_000

/**
 * Normalize `workerSoftWrapUpLeadMs` from Advanced config / dispatch options.
 * Delegates to `sanitizeWorkerSoftWrapUpLeadMs` (`0` disables, else `[30_000, 600_000]`).
 */
export function resolveWorkerSoftWrapUpLeadMs(input = undefined) {
  const raw = isPlainObject(input) ? input.workerSoftWrapUpLeadMs : input
  return sanitizeWorkerSoftWrapUpLeadMs(raw, DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS)
}

export function buildWorkerSoftWrapUpMessage({ taskId = null, workerName = null, remainingSec = 240 } = {}) {
  const sec = Math.max(1, Math.round(Number(remainingSec) || 1))
  const label = taskId ?? workerName ?? 'task'
  return `[DSH Mission] Cảnh báo thời gian: bạn còn khoảng ${sec}s trước khi hết hạn cho task "${label}". `
    + 'Hãy dừng mở rộng phạm vi, commit ngay các thay đổi sạch trong write_scopes (nếu là worktree), và xuất báo cáo ngắn gọn nêu rõ phần đã hoàn tất và phần còn lại.'
}

/**
 * Deliver soft wrap-up guidance safely without ever calling `steer()`/`followup()`
 * on `outputSchema` children (ADR-0008 zero-steer invariant). Structured children
 * receive the guidance via `setChildWrapUpNotice` (`mission:wrapup-notice` context).
 */
export function deliverSoftWrapUpNotice({
  job,
  remainingSec,
  childAgent = null,
  createMessage = createMissionMessage,
  setChildWrapUpNotice = null,
  logger = null,
} = {}) {
  const text = buildWorkerSoftWrapUpMessage({
    taskId: job?.taskId ?? null,
    workerName: job?.name ?? null,
    remainingSec,
  })
  if (!job || !job.childId) {
    return { delivered: false, channel: 'none', steered: false, text }
  }
  const childDescriptor = {
    ...job,
    hasOutputSchema: job.hasOutputSchema === true || (job.outputSchema !== undefined && job.outputSchema !== null),
  }
  if (!canSteerChild(childDescriptor)) {
    const noticed = typeof setChildWrapUpNotice === 'function'
      ? Boolean(setChildWrapUpNotice(job.childId, text))
      : false
    return {
      delivered: noticed,
      channel: noticed ? 'wrapup-notice' : 'blocked-zero-steer',
      steered: false,
      text,
    }
  }
  try {
    const msg = createMessage(text, `Wrap-up warning (${Math.max(1, Math.round(Number(remainingSec) || 1))}s left)`)
    const steered = safeSteerChild(childAgent, childDescriptor, msg)
    if (steered) {
      return { delivered: true, channel: 'steer', steered: true, text }
    }
    const noticed = typeof setChildWrapUpNotice === 'function'
      ? Boolean(setChildWrapUpNotice(job.childId, text))
      : false
    if (!noticed) {
      logger?.warn?.(`Mission: không thể gửi soft wrap-up steer tới @${job.name}`)
    }
    return {
      delivered: noticed,
      channel: noticed ? 'wrapup-notice-fallback' : 'steer-unavailable',
      steered: false,
      text,
    }
  } catch (error) {
    logger?.warn?.(`Mission: không thể gửi soft wrap-up steer tới @${job.name}: ${error?.message || String(error)}`)
    const noticed = typeof setChildWrapUpNotice === 'function'
      ? Boolean(setChildWrapUpNotice(job.childId, text))
      : false
    return {
      delivered: noticed,
      channel: noticed ? 'wrapup-notice-fallback' : 'error',
      steered: false,
      text,
    }
  }
}

/**
 * Evaluate whether a timed-out task worktree contains clean committed progress
 * within `write_scopes` that can be salvaged without re-running from scratch.
 * Never alters task status enums (callers keep `task.status = 'failed'`).
 */
export async function evaluateTimedOutWorkerSalvage({
  task = null,
  worktreeTop = null,
  baseHead = null,
  integrationHead = null,
  checkScope = checkTaskScopeDiff,
} = {}) {
  if (typeof worktreeTop !== 'string' || !worktreeTop) return null
  const worktreeState = await evaluateSalvageableWorktree(worktreeTop, baseHead, { integrationHead }).catch(() => null)
  if (!worktreeState) return null
  let inScope = null
  let violatingPaths = []
  const scopes = Array.isArray(task?.writeScopes) ? task.writeScopes : []
  if (worktreeState.hasCommits && worktreeState.clean && scopes.length > 0 && worktreeState.headSha) {
    const scopeRes = await checkScope(
      worktreeTop,
      worktreeState.baseHead ?? baseHead,
      worktreeState.headSha,
      scopes,
      { integrationHead },
    ).catch(() => null)
    if (scopeRes?.enforced) {
      inScope = Boolean(scopeRes.ok)
      violatingPaths = Array.isArray(scopeRes.violatingPaths) ? [...scopeRes.violatingPaths] : []
    }
  } else if (worktreeState.hasCommits && worktreeState.clean) {
    inScope = true
  }
  const salvageable = Boolean(worktreeState.hasCommits && worktreeState.clean && inScope !== false)
  return {
    salvageable,
    hasCommits: worktreeState.hasCommits,
    baseHead: worktreeState.baseHead,
    headSha: worktreeState.headSha,
    changedFiles: worktreeState.changedFiles,
    commits: worktreeState.commits,
    clean: worktreeState.clean,
    dirtyCount: worktreeState.dirtyCount,
    inScope,
    violatingPaths,
  }
}

function clearJobTimers(job) {
  if (!job || typeof job !== 'object') return
  if (job.timer) {
    clearTimeout(job.timer)
    job.timer = null
  }
  if (job.softTimer) {
    clearTimeout(job.softTimer)
    job.softTimer = null
  }
}

function isTaskResolvedHelper(task, taskById) {
  if (typeof contractMod.isTaskResolved === 'function') {
    return contractMod.isTaskResolved(task, taskById)
  }
  if (!task || typeof task !== 'object') return false
  if (task.status === 'completed') return true
  const lookup = id => (taskById instanceof Map ? taskById.get(id) : taskById?.[id])
  const visited = new Set([task.id])
  let cursor = task
  while (cursor && typeof cursor.supersededBy === 'string' && cursor.supersededBy) {
    const nextId = cursor.supersededBy
    if (visited.has(nextId)) return false
    visited.add(nextId)
    const replacement = lookup(nextId)
    if (!replacement) return false
    if (replacement.status === 'completed') return true
    cursor = replacement
  }
  return false
}

function findOverlapsHelper(tasks) {
  if (typeof contractMod.findOverlaps === 'function') {
    return contractMod.findOverlaps(tasks)
  }
  const byId = new Map(tasks.map(t => [t.id, t]))
  const depsOf = id => {
    const seen = new Set()
    const stack = [...(byId.get(id)?.blockedBy ?? [])]
    while (stack.length > 0) {
      const dep = stack.pop()
      if (!dep || seen.has(dep)) continue
      seen.add(dep)
      stack.push(...(byId.get(dep)?.blockedBy ?? []))
    }
    return seen
  }
  const overlap = (a, b) => {
    if (a === '*' || b === '*' || a === '.' || b === '.' || a === './' || b === './') return true
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
  }
  const worktree = tasks.filter(t => t.mode === 'worktree' && Array.isArray(t.writeScopes) && t.writeScopes.length > 0)
  const conflicts = []
  for (let i = 0; i < worktree.length; i++) {
    for (let j = i + 1; j < worktree.length; j++) {
      const left = worktree[i]
      const right = worktree[j]
      if (depsOf(left.id).has(right.id) || depsOf(right.id).has(left.id)) continue
      const overlapping = []
      for (const a of left.writeScopes) {
        for (const b of right.writeScopes) {
          if (overlap(a, b)) overlapping.push(b)
        }
      }
      if (overlapping.length > 0) {
        conflicts.push({ left: left.id, right: right.id, leftScopes: [...left.writeScopes], rightScopes: [...overlapping] })
      }
    }
  }
  return conflicts
}

async function collectWorktreeDiffStat(worktreeTop, baseHead, hasDirtyFiles = false) {
  if (typeof worktreeTop !== 'string' || !worktreeTop || !existsSync(worktreeTop)) return ''
  const gitBin = resolveGitBinary()
  const parts = []
  if (typeof baseHead === 'string' && /^[0-9a-f]{7,64}$/iu.test(baseHead.trim())) {
    try {
      const { stdout } = await execFileAsync(
        gitBin,
        [...gitPlatformArgs(), '-C', worktreeTop, 'diff', '--stat', `${baseHead.trim()}..HEAD`],
        execFilePlatformOptions({ env: buildGitEnv(), timeout: 10_000, maxBuffer: 64 * 1024 }),
      )
      const clean = String(stdout ?? '').trim()
      if (clean) parts.push(clean)
    } catch { /* best-effort */ }
  }
  if (hasDirtyFiles || parts.length === 0) {
    try {
      const { stdout } = await execFileAsync(
        gitBin,
        [...gitPlatformArgs(), '-C', worktreeTop, 'diff', '--stat'],
        execFilePlatformOptions({ env: buildGitEnv(), timeout: 10_000, maxBuffer: 64 * 1024 }),
      )
      const clean = String(stdout ?? '').trim()
      if (clean) parts.push(parts.length > 0 ? `[Uncommitted working tree diff]\n${clean}` : clean)
    } catch { /* best-effort */ }
  }
  const combined = parts.join('\n\n').trim()
  return combined ? clipText(combined, MAX_WARM_DIFF_STAT_CHARS) : ''
}

function collectFailedAssertionsForTask(plan, task) {
  const contract = Array.isArray(plan?.validationContract) ? plan.validationContract : []
  if (contract.length === 0) return []
  const byId = new Map()
  for (const entry of assertionSummary(plan)) {
    if (entry?.id && entry.status && entry.status !== 'pending') {
      byId.set(entry.id, entry)
    }
  }
  for (const res of Array.isArray(plan?.lastValidation?.assertionResults) ? plan.lastValidation.assertionResults : []) {
    if (res?.id && res.status) {
      byId.set(res.id, { ...(byId.get(res.id) ?? {}), ...res })
    }
  }
  const wantedIds = Array.isArray(task?.assertionIds) && task.assertionIds.length > 0
    ? new Set(task.assertionIds)
    : null
  const taskMilestone = task?.milestoneId ?? DEFAULT_MILESTONE_ID
  const out = []
  for (const assertion of contract) {
    if (wantedIds ? !wantedIds.has(assertion.id) : (assertion.milestoneId ?? DEFAULT_MILESTONE_ID) !== taskMilestone) {
      continue
    }
    const status = byId.get(assertion.id)?.status
    if (status === 'fail' || status === 'blocked') {
      out.push({
        id: assertion.id,
        status,
        description: assertion.description ?? '',
        evidence: byId.get(assertion.id)?.evidence ?? '',
      })
    }
  }
  return out
}

function buildBlockedWorkerReport({ task, job, escalation, gitSummary, outputText, at }) {
  if (typeof artifactsMod.formatBlockedWorkerReport === 'function') {
    return artifactsMod.formatBlockedWorkerReport({ task, job, escalation, gitSummary, outputText, at })
  }
  const lines = [
    `# [BLOCKED — ESCALATED] Worker report: \`${task.id}\``,
    '',
    `- **Worker:** @${job?.name ?? 'worker'}`,
    `- **Reason code:** \`${escalation?.reasonCode ?? 'external_blocker'}\``,
    `- **Escalated at:** ${escalation?.at ?? new Date(at ?? Date.now()).toISOString()}`,
    `- **Summary:** ${escalation?.summary ?? ''}`,
  ]
  if (Array.isArray(escalation?.requestedWriteScopes) && escalation.requestedWriteScopes.length > 0) {
    lines.push(`- **Requested write_scopes:** ${escalation.requestedWriteScopes.map(s => `\`${s}\``).join(', ')}`)
  }
  if (Array.isArray(escalation?.requestedToolGroups) && escalation.requestedToolGroups.length > 0) {
    lines.push(`- **Requested tool_groups:** ${escalation.requestedToolGroups.map(g => `\`${g}\``).join(', ')}`)
  }
  if (Array.isArray(escalation?.requestedSkills) && escalation.requestedSkills.length > 0) {
    lines.push(`- **Requested skills:** ${escalation.requestedSkills.map(s => `\`${s}\``).join(', ')}`)
  }
  if (escalation?.blockingDep) {
    lines.push(`- **Blocking dependency:** \`${escalation.blockingDep}\``)
  }
  if (escalation?.partialProgress) {
    lines.push('', '## Partial progress', '', escalation.partialProgress)
  }
  if (gitSummary) {
    lines.push(
      '',
      '## Preserved Worktree State',
      '',
      `- **Branch:** \`${gitSummary.branch ?? '—'}\``,
      `- **HEAD:** \`${gitSummary.head ?? '—'}\``,
      `- **Commits:** ${Array.isArray(gitSummary.commits) ? gitSummary.commits.length : 0}`,
      `- **Dirty files:** ${Array.isArray(gitSummary.dirtyFiles) ? gitSummary.dirtyFiles.length : 0}`,
    )
    if (Array.isArray(gitSummary.commits) && gitSummary.commits.length > 0) {
      lines.push(...gitSummary.commits.slice(0, 15).map(c => `  - ${c}`))
    }
    if (Array.isArray(gitSummary.dirtyFiles) && gitSummary.dirtyFiles.length > 0) {
      lines.push(...gitSummary.dirtyFiles.slice(0, 30).map(f => `  - \`${f}\``))
    }
  }
  if (typeof outputText === 'string' && outputText.trim()) {
    lines.push('', '## Worker output before escalation', '', clipText(outputText.trim(), 8_000))
  }
  return `${lines.join('\n').trim()}\n`
}

const WORKER_EFFICIENCY_GUIDANCE = [
  'HIỆU QUẢ THỰC THI & BÁO CÁO:',
  '- KHÔNG dùng vòng lặp `sleep` hoặc gọi lặp lại `job_output` để polling chờ tiến trình nền; tránh đốt lượt chờ vô ích.',
  '- Xuất báo cáo cuối cùng ngắn gọn, có cấu trúc rõ ràng (kết luận, bằng chứng/đường dẫn tệp, kết quả kiểm tra, rủi ro còn lại).',
].join('\n')

export const TRANSIENT_RETRY_DEFAULTS = Object.freeze({
  maxRetries: 2,
  baseDelayMs: 2_000,
  maxBackoffMs: 15_000,
  inStepMaxRetries: 2,
  inStepMaxTotalPerChild: 4,
})

const TRANSIENT_HTTP_STATUSES = new Set([
  408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 529, 530,
])
const NON_TRANSIENT_HTTP_STATUSES = new Set([
  400, 401, 402, 403, 404, 405, 409, 410, 413, 415, 422,
])
const NON_TRANSIENT_FAILURE_CODES = new Set([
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
])
const TRANSIENT_FAILURE_CODES = new Set([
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
const LEADING_OR_LABELED_STATUS_RE = /(?:^(?:Failure reason:\s*)?(?:HTTP\s+|Error\s+)?|(?:\b(?:HTTP|status|statusCode|error_code)\b[\s:="']*|\bError\s+))([45]\d\d)\b/i
const NON_TRANSIENT_TEXT_RE = /\b(?:ABORT_ERR|AbortError|MISSION_[A-Z_]+|DUPLICATE_AGENT_NAME)\b|invalid api key|unauthorized|forbidden|quota exceeded|context.?window.?exceeded|payload too large|request body too large/iu
const TRANSIENT_GATEWAY_TEXT_RE = /origin_response_timeout|cloudflare_error|cloudflare-5xx-errors|proxy read timeout|bad gateway|gateway timeout|service unavailable|too many requests|overloaded_error|temporarily unavailable|upstream (?:request )?timeout/iu
const TRANSIENT_NETWORK_TEXT_RE = /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b|socket hang up|other side closed|premature close|stream ended (?:before|without)\b|HTTP2 request did not get a response|WebSocket closed unexpectedly/iu

export function resolveTransientRetryConfig(overrides = null) {
  const src = overrides && typeof overrides === 'object' ? overrides : {}
  const clampInt = (val, fallback, min, max) => (
    Number.isSafeInteger(val) && val >= min && val <= max ? val : fallback
  )
  const maxRetries = clampInt(src.maxRetries, TRANSIENT_RETRY_DEFAULTS.maxRetries, 0, 5)
  const baseDelayMs = clampInt(src.baseDelayMs, TRANSIENT_RETRY_DEFAULTS.baseDelayMs, 0, 30_000)
  const maxBackoffMs = Math.max(
    baseDelayMs,
    clampInt(src.maxBackoffMs, TRANSIENT_RETRY_DEFAULTS.maxBackoffMs, 0, 60_000),
  )
  const inStepDefault = Number.isSafeInteger(src.maxRetries)
    ? Math.min(maxRetries, 4)
    : TRANSIENT_RETRY_DEFAULTS.inStepMaxRetries
  const totalDefault = Number.isSafeInteger(src.maxRetries)
    ? (maxRetries === 0 ? 0 : Math.min(8, Math.max(4, maxRetries * 2)))
    : TRANSIENT_RETRY_DEFAULTS.inStepMaxTotalPerChild
  const inStepMaxRetries = clampInt(src.inStepMaxRetries, inStepDefault, 0, 4)
  const inStepMaxTotalPerChild = clampInt(
    src.inStepMaxTotalPerChild,
    totalDefault,
    0,
    8,
  )
  return Object.freeze({
    maxRetries,
    baseDelayMs,
    maxBackoffMs,
    inStepMaxRetries,
    inStepMaxTotalPerChild,
  })
}

function tryParseEmbeddedJson(text) {
  if (typeof text !== 'string') return null
  const start = text.indexOf('{')
  if (start < 0) return null
  const end = text.lastIndexOf('}')
  if (end <= start) return null
  try {
    const parsed = JSON.parse(text.slice(start, end + 1))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function extractErrorMessage(input) {
  if (!input) return ''
  if (typeof input === 'string') return input.trim()
  if (input instanceof Error) {
    if (typeof input.failure?.message === 'string' && input.failure.message.trim()) {
      return input.failure.message.trim()
    }
    return String(input.message || input).trim()
  }
  if (typeof input === 'object') {
    for (const field of ['message', 'diagnostic', 'detail', 'fullText', 'text']) {
      if (typeof input[field] === 'string' && input[field].trim()) return input[field].trim()
    }
    if (input.failure) {
      const nested = extractErrorMessage(input.failure)
      if (nested) return nested
    }
    if (input.error) {
      const nested = extractErrorMessage(input.error)
      if (nested) return nested
    }
  }
  return ''
}

function collectErrorNodes(input, out, seen, depth = 0) {
  if (input === null || input === undefined || depth > 4) return
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed) out.push(trimmed)
    return
  }
  if (Array.isArray(input)) {
    for (const item of input) collectErrorNodes(item, out, seen, depth + 1)
    return
  }
  if (typeof input !== 'object' || seen.has(input)) return
  seen.add(input)
  out.push(input)
  for (const key of ['failure', 'error', 'cause']) {
    if (input[key] !== undefined && input[key] !== null) {
      collectErrorNodes(input[key], out, seen, depth + 1)
    }
  }
  for (const key of ['diagnostic', 'message', 'detail', 'fullText', 'text']) {
    if (typeof input[key] === 'string' && input[key].trim()) {
      out.push(input[key].trim())
    }
  }
}

/**
 * Classify whether an error / subagent settlement represents a transient,
 * retryable upstream gateway, rate-limit, or transport failure (e.g. Cloudflare
 * HTTP 524 `origin_response_timeout`, 502/503/504/429, `ECONNRESET`, `ETIMEDOUT`,
 * or structured `retryable: true`).
 *
 * Returns `null` for aborts, guard denials, auth/quota/invalid-request failures,
 * route/model-policy rejections, and ordinary logic/test failures.
 */
export function classifyTransientUpstreamError(input) {
  const nodes = []
  collectErrorNodes(input, nodes, new Set(), 0)
  if (nodes.length === 0) return null

  let status = null
  let code = null
  let errorName = null
  let cloudflare = false
  let retryableFlag = false
  let retryAfterMs = null
  let detail = ''
  let rawMessage = ''
  let textTransientMatch = false

  for (const node of nodes) {
    if (typeof node === 'string') {
      if (!rawMessage || node.length > rawMessage.length) rawMessage = node
      if (NON_TRANSIENT_TEXT_RE.test(node)) return null

      const parsed = tryParseEmbeddedJson(node)
      if (parsed) {
        const jStatus = Number(parsed.status ?? parsed.error_code)
        if (Number.isInteger(jStatus)) {
          if (NON_TRANSIENT_HTTP_STATUSES.has(jStatus)) return null
          if (status === null) status = jStatus
        }
        if (typeof parsed.error_name === 'string' && parsed.error_name.trim() && !errorName) {
          errorName = parsed.error_name.trim()
        }
        if (parsed.cloudflare_error === true) cloudflare = true
        if (parsed.retryable === true) retryableFlag = true
        if (typeof parsed.retry_after === 'number' && Number.isFinite(parsed.retry_after) && parsed.retry_after > 0) {
          if (retryAfterMs === null) retryAfterMs = Math.round(parsed.retry_after * 1000)
        }
        if (typeof parsed.detail === 'string' && parsed.detail.trim() && !detail) {
          detail = parsed.detail.trim()
        } else if (typeof parsed.title === 'string' && parsed.title.trim() && !detail) {
          detail = parsed.title.trim()
        }
      }

      const statusMatch = LEADING_OR_LABELED_STATUS_RE.exec(node)
      if (statusMatch) {
        const parsedStatus = Number(statusMatch[1])
        if (NON_TRANSIENT_HTTP_STATUSES.has(parsedStatus)) return null
        if (status === null) status = parsedStatus
      }
      if (!errorName) {
        const nameMatch = /"error_name"\s*:\s*"([A-Za-z0-9._-]+)"/u.exec(node)
        if (nameMatch) errorName = nameMatch[1]
      }
      if (!detail) {
        const detailMatch = /"detail"\s*:\s*"([^"]{4,300})"/u.exec(node)
        if (detailMatch) detail = detailMatch[1]
      }
      if (/"cloudflare_error"\s*:\s*true/i.test(node)) cloudflare = true
      if (/"retryable"\s*:\s*true/i.test(node)) retryableFlag = true
      if (retryAfterMs === null) {
        const raMatch = /(?:"retry_after"|retry[-_ ]after)\s*[:=]\s*"?(\d+(?:\.\d+)?)"?/i.exec(node)
        if (raMatch) {
          const sec = Number(raMatch[1])
          if (Number.isFinite(sec) && sec > 0) retryAfterMs = Math.round(sec * 1000)
        }
      }
      if (TRANSIENT_GATEWAY_TEXT_RE.test(node) || TRANSIENT_NETWORK_TEXT_RE.test(node)) {
        textTransientMatch = true
      }
      continue
    }

    if (node.name === 'AbortError') return null
    const rawCode = typeof node.code === 'string' ? node.code.trim() : ''
    if (rawCode) {
      if (NON_TRANSIENT_FAILURE_CODES.has(rawCode) || rawCode.startsWith('MISSION_')) return null
      if (!code) code = rawCode
    }
    const rawStatus = Number(node.status ?? node.statusCode ?? node.error_code)
    if (Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599) {
      if (NON_TRANSIENT_HTTP_STATUSES.has(rawStatus)) return null
      if (status === null) status = rawStatus
    }
    if (typeof node.error_name === 'string' && node.error_name.trim() && !errorName) {
      errorName = node.error_name.trim()
    }
    if (node.cloudflare_error === true) cloudflare = true
    if (node.retryable === true) retryableFlag = true
    if (retryAfterMs === null) {
      if (typeof node.providerRetryAfterMs === 'number' && Number.isFinite(node.providerRetryAfterMs) && node.providerRetryAfterMs > 0) {
        retryAfterMs = Math.round(node.providerRetryAfterMs)
      } else if (typeof node.retryAfterMs === 'number' && Number.isFinite(node.retryAfterMs) && node.retryAfterMs > 0) {
        retryAfterMs = Math.round(node.retryAfterMs)
      } else if (typeof node.retry_after === 'number' && Number.isFinite(node.retry_after) && node.retry_after > 0) {
        retryAfterMs = Math.round(node.retry_after * 1000)
      }
    }
  }

  const isTransient = (status !== null && TRANSIENT_HTTP_STATUSES.has(status))
    || (code !== null && TRANSIENT_FAILURE_CODES.has(code))
    || cloudflare
    || retryableFlag
    || textTransientMatch

  if (!isTransient) return null

  const labelParts = []
  if (status !== null) labelParts.push(`HTTP ${status}`)
  else if (code) labelParts.push(code)
  else labelParts.push('transient upstream error')
  if (errorName) labelParts.push(`(${errorName})`)
  const head = labelParts.join(' ')
  const body = detail || rawMessage
  const summary = body && !body.startsWith(head)
    ? clipText(`${head}: ${body}`, 240)
    : clipText(body || head, 240)

  return {
    retryable: true,
    status,
    code,
    errorName,
    cloudflare,
    retryAfterMs,
    summary,
    rawMessage: clipText(rawMessage || summary, 600),
  }
}

/**
 * Compute capped retry delay in milliseconds, honoring `retryAfterMs` up to
 * `maxBackoffMs` and refusing to sleep past `remainingDeadlineMs`.
 * Returns `null` when insufficient time remains before deadline.
 */
export function computeTransientRetryDelayMs({
  attempt = 1,
  retryAfterMs = null,
  baseDelayMs = TRANSIENT_RETRY_DEFAULTS.baseDelayMs,
  maxBackoffMs = TRANSIENT_RETRY_DEFAULTS.maxBackoffMs,
  remainingDeadlineMs = null,
} = {}) {
  const safeAttempt = Math.max(1, Number.isSafeInteger(attempt) ? attempt : 1)
  const safeBase = Number.isFinite(baseDelayMs) && baseDelayMs >= 0 ? baseDelayMs : TRANSIENT_RETRY_DEFAULTS.baseDelayMs
  const safeMax = Number.isFinite(maxBackoffMs) && maxBackoffMs >= 0 ? Math.max(safeBase, maxBackoffMs) : TRANSIENT_RETRY_DEFAULTS.maxBackoffMs
  const exp = Math.min(safeMax, safeBase * (2 ** Math.min(safeAttempt - 1, 10)))
  let delay = exp
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    delay = Math.min(safeMax, Math.max(exp, retryAfterMs))
  }
  delay = Math.max(0, Math.round(delay))
  if (remainingDeadlineMs !== null && remainingDeadlineMs !== undefined && Number.isFinite(remainingDeadlineMs)) {
    if (remainingDeadlineMs <= 0 || delay >= remainingDeadlineMs) return null
  }
  return delay
}

export const WORKER_RUNNER_PORT_KEYS = Object.freeze([
  'ctx',
  'config',
  'now',
  'rootIsLive',
  'cwdOf',
  'withPlanLock',
  'getPlan',
  'safeConfigSnapshot',
  'usable',
  'persist',
  'resolveWorktreeRoot',
  'ensureTeamsEnabled',
  'syncTeamTaskOnStart',
  'syncTeamTaskOnFinish',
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
  'disposeChildRuntime',
  'clearChildSettlementState',
  'setChildWrapUpNotice',
  'clearChildWrapUpNotice',
  'settleChildTerminal',
  'armJobDeadline',
  'finish',
  'enqueueLeadWake',
  'prepareWorktreeLineage',
  'artifactsFor',
  'syncMissionArtifacts',
  'readyTasksOf',
  'dispatch',
  'ensureWorktree',
  'acquireLock',
  'releaseLock',
  'leases',
  'isClosed',
  'claimTerminalSettlement',
  'consumeChildEscalation',
  'effectiveConfigFor',
  'getTrackedChildError',
  'hasChildEscalation',
  'isFsInspectActiveFor',
  'stopJob',
  'transientRetryOptions',
  'confirmApprovedScopeExpansion',
  'recordMissionEvent',
])
// Narrow port contract (ADR-0011): freeze the exact keys above so
// renaming a port field breaks loudly in tests instead of silently.

/**
 * Sleep for `ms` milliseconds, resolving immediately to `false` when `signal`
 * aborts (and clearing the timer cleanly so nothing leaks).
 */
export function cancellableSleep(ms, signal = undefined) {
  if (signal?.aborted) return Promise.resolve(false)
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve(true)
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function formatWorkerPrompt(plan, task, wtInfo, retryNotes, envOpts = undefined) {
  const maxPromptChars = Number.isSafeInteger(envOpts?.maxPromptChars) && envOpts.maxPromptChars >= 16_000
    ? envOpts.maxPromptChars
    : MAX_DISPATCH_PROMPT_CHARS
  const base = buildWorkerPrompt(plan, task, wtInfo, retryNotes, { ...envOpts, maxPromptChars })
  const suffix = `\n\n${WORKER_EFFICIENCY_GUIDANCE}`
  if (base.length + suffix.length <= maxPromptChars) {
    return `${base}${suffix}`
  }
  const budget = Math.max(0, maxPromptChars - suffix.length)
  return `${clipText(base, budget)}${suffix}`
}

function classifyPostActivationRouteFailure({ res = null, sum = null, errReason = null, hasPool = false } = {}) {
  if (errReason !== undefined && errReason !== null) {
    if (!isRouteSelectionFailure(errReason)) return null
    return errReason instanceof Error ? errReason : new Error(String(errReason))
  }
  if (!sum || sum.reason !== 'error') return null
  const diagnostic = typeof res?.diagnostic === 'string' ? res.diagnostic.trim() : ''
  const resErrObj = res?.error && typeof res.error === 'object' ? res.error : null
  const resErrText = typeof res?.error === 'string' ? res.error.trim() : ''
  const text = String(sum.fullText ?? sum.text ?? '').trim()
  if (resErrObj && isRouteSelectionFailure(resErrObj)) {
    return resErrObj instanceof Error
      ? resErrObj
      : new Error(String(resErrObj.message ?? diagnostic ?? text ?? 'model route error'))
  }
  if (resErrText && isRouteSelectionFailure(resErrText)) return new Error(resErrText)
  if (diagnostic && isRouteSelectionFailure(diagnostic)) return new Error(diagnostic)
  if (text && isRouteSelectionFailure(text)) return new Error(text)
  if (hasPool && !text && !diagnostic && !resErrObj && !resErrText) {
    return new Error('Worker dừng với stopReason="error" và không có output (lỗi model/route hoặc selection policy)')
  }
  return null
}

export function createWorkerRunner(svc) {
  const {
    ctx,
    config,
    now,
    rootIsLive,
    cwdOf,
    withPlanLock,
    getPlan,
    safeConfigSnapshot,
    usable,
    persist,
    resolveWorktreeRoot,
    ensureTeamsEnabled,
    syncTeamTaskOnStart,
    syncTeamTaskOnFinish,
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
    disposeChildRuntime,
    clearChildSettlementState,
    setChildWrapUpNotice,
    clearChildWrapUpNotice,
    settleChildTerminal,
    armJobDeadline,
    finish,
    enqueueLeadWake,
    prepareWorktreeLineage,
    artifactsFor,
    syncMissionArtifacts,
    readyTasksOf,
    dispatch,
    ensureWorktree,
    acquireLock,
    releaseLock,
    leases,
    isClosed,
    confirmApprovedScopeExpansion,
  } = svc

  const disposeRuntime = cid => {
    if (typeof disposeChildRuntime === 'function') disposeChildRuntime(cid)
    else disposeChildIsolation?.(cid)
  }
  const clearSettlement = cid => {
    clearChildSettlementState?.(cid)
  }

  async function dispatchTasks(
    agent,
    {
      taskIds,
      retryNotes,
      limit,
      resetWorktree = false,
      expandWriteScopes = null,
      inheritRetryContext = true,
      syncIntegration = false,
    } = {},
    signal,
  ) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được điều phối Worker.')
    if (limit !== undefined && limit !== null) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8) {
        throw new Error('Tham số limit phải là số nguyên từ 1 đến 8.')
      }
    }

    const sessionId = agent.session.id
    let plan
    let startGen
    let toStart = []
    let deferred = []
    let earlyReturn = null
    let preflightFailures = []
    let pendingScopeExpansion = null
    let needScopeConfirm = null
    const taskBaseRefs = new Map()

    const enterDispatchPhase = async (allowOutsideScopeConfirm, { expectedGeneration = null, confirmedOutside = false } = {}) => {
      await withPlanLock(sessionId, async () => {
        toStart = []
        deferred = []
        earlyReturn = null
        preflightFailures = []
        pendingScopeExpansion = null
        needScopeConfirm = null
        taskBaseRefs.clear()

        plan = getPlan(agent)
        ensureLegacyMilestones(plan)
        if (!plan || !plan.approved) throw new Error('Kế hoạch Mission chưa được duyệt. Hãy gọi mission_propose_plan trước.')
        if (plan.phase === 'completed') throw new Error('Mission này đã nghiệm thu và đóng.')
        if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')
        if (plan.completing) throw new Error('Mission đang trong quá trình đóng (seal); không thể cấp phát thêm Worker.')
        if (plan.validatingStarting || [...plan.jobs].some(job => job.role === 'validator')) {
          throw new Error('Validator đang chạy; hãy đợi Validator hoàn tất trước khi cấp phát Worker.')
        }
        if (expectedGeneration !== null && plan.generation !== expectedGeneration) {
          throw new Error('Phiên Mission đã đặt lại hoặc thay đổi trong lúc chờ xác nhận mở rộng write_scopes.')
        }
        startGen = plan.generation

        const byId = new Map(plan.tasks.map(t => [t.id, t]))
        const hasExpandScopes = expandWriteScopes !== undefined && expandWriteScopes !== null
        let uniqueIds = []
        let candidates
        if (Array.isArray(taskIds) && taskIds.length > 0) {
          uniqueIds = [...new Set(taskIds.map(id => String(id ?? '').trim()).filter(Boolean))]
          candidates = uniqueIds.map(id => {
            const t = byId.get(id)
            if (!t) throw new Error(`Không tìm thấy task "${id}" trong kế hoạch Mission.`)
            if (t.status === 'in_progress' || plan.dispatchingTasks.has(id)) {
              throw new Error(`Task "${id}" đang có Worker thực thi hoặc đang được khởi tạo (${t.workerName || 'starting'}).`)
            }
            if (!isMilestoneDispatchable(plan, t.milestoneId ?? DEFAULT_MILESTONE_ID)) {
              throw new Error(
                `Task "${id}" thuộc milestone ${t.milestoneId ?? DEFAULT_MILESTONE_ID} chưa được mở: `
                + 'milestone trước đó phải hoàn tất và được cả hai validator xác nhận trước khi dispatch milestone kế tiếp.',
              )
            }
            const unmet = t.blockedBy.filter(dep => !isTaskResolvedHelper(byId.get(dep), byId))
            if (unmet.length > 0) {
              throw new Error(`Task "${id}" vẫn đang chờ các task phụ thuộc hoàn thành: ${unmet.join(', ')}.`)
            }
            return t
          })
        } else {
          if (hasExpandScopes) {
            throw new Error('expand_write_scopes chỉ được dùng khi truyền đúng 1 task_ids cho task đang bị blocked (needs_scope).')
          }
          candidates = readyTasksOf(plan)
        }

        if (hasExpandScopes) {
          if (!Array.isArray(expandWriteScopes) || expandWriteScopes.length === 0) {
            throw new Error('expand_write_scopes phải là mảng không rỗng các đường dẫn tương đối.')
          }
          if (uniqueIds.length !== 1 || candidates.length !== 1) {
            throw new Error('expand_write_scopes chỉ được dùng cho đúng 1 task cụ thể qua task_ids.')
          }
          const targetTask = candidates[0]
          if (targetTask.status !== 'blocked' || targetTask.blockInfo?.reasonCode !== 'needs_scope') {
            throw new Error(
              `expand_write_scopes chỉ hợp lệ cho task đang ở trạng thái blocked với reasonCode="needs_scope" `
              + `(task "${targetTask.id}" hiện có status="${targetTask.status}", reasonCode="${targetTask.blockInfo?.reasonCode ?? 'none'}").`,
            )
          }
          if (targetTask.mode !== 'worktree') {
            throw new Error(`Task "${targetTask.id}" ở chế độ readonly; không thể mở rộng write_scopes.`)
          }
          validateRawWriteScopes(expandWriteScopes, targetTask.id)
          const sanitizedAdded = sanitizeWriteScopes(expandWriteScopes)
          if (sanitizedAdded.length === 0) {
            throw new Error('expand_write_scopes không chứa đường dẫn hợp lệ nào sau khi chuẩn hóa.')
          }
          const existingScopes = Array.isArray(targetTask.writeScopes) ? targetTask.writeScopes : []
          const mergedScopes = [...new Set([...existingScopes, ...sanitizedAdded])]
          const addedScopes = sanitizedAdded.filter(s => !existingScopes.includes(s))
          const targetMilestone = targetTask.milestoneId ?? DEFAULT_MILESTONE_ID
          const milestoneTasks = (plan.tasks ?? [])
            .filter(t => (t.milestoneId ?? DEFAULT_MILESTONE_ID) === targetMilestone && !t.supersededBy)
            .map(t => (t.id === targetTask.id ? { ...t, writeScopes: mergedScopes } : t))
          const conflicts = findOverlapsHelper(milestoneTasks)
            .filter(c => c.left === targetTask.id || c.right === targetTask.id)
          if (conflicts.length > 0) {
            const conflictIds = [...new Set(conflicts.map(c => (c.left === targetTask.id ? c.right : c.left)))]
            throw new Error(
              `Không thể mở rộng write_scopes cho task "${targetTask.id}" vì chồng lấn với các task cùng milestone: ${conflictIds.join(', ')}.\n`
              + `${describeOverlaps(conflicts)}\n`
              + `Hãy đợi đợt Worker hiện tại dừng (runningJobs = 0) rồi dùng mission_add_fix_tasks kèm supersedes_task_ids: ["${targetTask.id}"].`,
            )
          }
          const reason = retryNotes
            ? clipText(String(retryNotes).trim(), 400)
            : (targetTask.blockInfo?.summary ? clipText(targetTask.blockInfo.summary, 400) : 'Expanded write_scopes for blocked task')
          if (allowOutsideScopeConfirm && addedScopes.length > 0) {
            const approvedSnapshot = collectApprovedWriteScopes(plan)
            const outsideScopes = findScopesOutsideApproved(addedScopes, approvedSnapshot)
            if (outsideScopes.length > 0) {
              needScopeConfirm = {
                taskId: targetTask.id,
                outsideScopes,
                approvedSnapshot,
                reason,
              }
              return
            }
          }
          pendingScopeExpansion = {
            taskId: targetTask.id,
            milestoneId: targetMilestone,
            mergedScopes,
            addedScopes,
            reason,
            confirmedOutside,
          }
        }

        if (candidates.length === 0) {
          earlyReturn = {
            started: [],
            failed: [],
            deferred_task_ids: [],
            running_count: plan.jobs.size,
            message: plan.jobs.size > 0
              ? `Hiện không có thêm task mới sẵn sàng; đang có ${plan.jobs.size} Worker chạy nền. Hãy kết thúc lượt để chờ các Worker hoàn tất.`
              : 'Không còn task nào ở trạng thái chờ chạy. Nếu tất cả task đã hoàn tất, hãy gọi mission_validate.',
          }
          return
        }

        const cfg = safeConfigSnapshot(agent)
        const activeCount = plan.jobs.size + plan.dispatchingTasks.size
        const availableSlots = Math.max(0, cfg.maxWorkers - activeCount)
        if (availableSlots === 0) {
          earlyReturn = {
            started: [],
            failed: [],
            deferred_task_ids: candidates.map(t => t.id),
            running_count: plan.jobs.size,
            message: `Đã đạt trần ${cfg.maxWorkers} Worker chạy đồng thời. Các task chờ lượt kế tiếp: ${candidates.map(t => t.id).join(', ')}. Hãy kết thúc lượt chờ Worker hiện tại hoàn thành.`,
          }
          return
        }

        const effectiveLimit = Math.min(availableSlots, limit ?? availableSlots)
        toStart = candidates.slice(0, effectiveLimit)
        deferred = candidates.slice(effectiveLimit).map(t => t.id)
        for (const task of toStart) plan.dispatchingTasks.add(task.id)

        // P0-1: integrate completed dependency branches BEFORE branching dependents
        // (both worktree tasks and readonly tasks depending on worktree tasks) so
        // dependent Workers always see every prerequisite's integrated tree.
        const byIdForLineage = new Map(plan.tasks.map(t => [t.id, t]))
        const resolveCompletedWorktreeDep = depId => {
          const seen = new Set()
          let cur = byIdForLineage.get(depId)
          while (cur && !seen.has(cur.id)) {
            seen.add(cur.id)
            if (cur.status === 'completed' && cur.mode === 'worktree') return cur
            if (typeof cur.supersededBy === 'string' && cur.supersededBy) {
              cur = byIdForLineage.get(cur.supersededBy)
            } else {
              break
            }
          }
          return null
        }
        for (const task of [...toStart]) {
          const hasWorktreeDeps = (task.blockedBy ?? []).some(depId => Boolean(resolveCompletedWorktreeDep(depId)))
          if (task.mode !== 'worktree' && !hasWorktreeDeps) continue
          const issue = await prepareWorktreeLineage(agent, plan, task)
          if (issue) {
            plan.dispatchingTasks.delete(task.id)
            toStart = toStart.filter(candidate => candidate !== task)
            preflightFailures.push({ task_id: task.id, error: issue })
            continue
          }
          if (task.mode === 'worktree') {
            taskBaseRefs.set(task.id, plan.integration?.headSha ?? null)
          }
        }
      })
    }

    await enterDispatchPhase(true)
    if (needScopeConfirm) {
      if (typeof confirmApprovedScopeExpansion !== 'function') {
        throw new Error(
          `expand_write_scopes yêu cầu mở rộng ra ngoài phạm vi plan đã duyệt (${needScopeConfirm.outsideScopes.join(', ')}) `
          + 'nhưng dịch vụ confirmApprovedScopeExpansion không khả dụng.',
        )
      }
      const confirm = await confirmApprovedScopeExpansion(agent, plan, {
        source: 'expand_scopes',
        taskIds: [needScopeConfirm.taskId],
        requestedScopes: needScopeConfirm.outsideScopes,
        approvedScopes: needScopeConfirm.approvedSnapshot,
        reason: needScopeConfirm.reason,
        signal,
      })
      if (!confirm?.approved) {
        throw new Error(confirm?.message || 'Người dùng từ chối mở rộng write_scopes ra ngoài phạm vi plan đã duyệt.')
      }
      const expectedGen = startGen
      needScopeConfirm = null
      await enterDispatchPhase(false, { expectedGeneration: expectedGen, confirmedOutside: true })
    }

    if (earlyReturn) return earlyReturn
    if (toStart.length === 0 && preflightFailures.length > 0) {
      throw new Error(preflightFailures.map(failure => `${failure.task_id}: ${failure.error}`).join('; '))
    }

    const releaseAllReservations = () => {
      for (const t of toStart) plan.dispatchingTasks.delete(t.id)
    }

    let live
    let rootCwd
    let softWrapUpLeadMs = DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS
    try {
      const cfg = safeConfigSnapshot(agent)
      await ensureTeamsEnabled(agent, signal, { autoEnableTeams: cfg.autoEnableTeams })
      if (!usable(agent, plan, signal) || plan.generation !== startGen) {
        throw new Error('Cổng nhận việc của Mission đã đóng hoặc thay đổi trong lúc bật Agent Teams.')
      }
      const effectiveCfg = typeof svc.effectiveConfigFor === 'function' ? svc.effectiveConfigFor(agent) : config
      live = await validateLiveConfig(ctx, effectiveCfg, agent, signal)
      softWrapUpLeadMs = resolveWorkerSoftWrapUpLeadMs(
        live?.workerSoftWrapUpLeadMs ?? cfg?.workerSoftWrapUpLeadMs ?? effectiveCfg?.workerSoftWrapUpLeadMs,
      )
      if (!usable(agent, plan, signal) || plan.generation !== startGen) {
        throw new Error('Cổng nhận việc của Mission đã đóng hoặc thay đổi trong lúc kiểm tra cấu hình model.')
      }
      rootCwd = cwdOf(agent)
      if (!isAbsolute(rootCwd ?? '')) throw new Error('Không xác định được thư mục làm việc tuyệt đối của phiên Lead.')
    } catch (error) {
      releaseAllReservations()
      throw error
    }

    const started = []
    const failed = [...preflightFailures]
    let bumpedCycle = false

    // Worker Pool bookkeeping for this wave.
    const poolMode = live.workerPoolMode ?? 'weighted'
    const inFlightCounts = new Map()
    for (const runningJob of plan.jobs) {
      if (runningJob.role !== 'worker') continue
      const key = routeKey(runningJob.route)
      if (!key) continue
      inFlightCounts.set(key, (inFlightCounts.get(key) ?? 0) + 1)
    }
    const cumulativeCounts = new Map()
    for (const knownTask of plan.tasks ?? []) {
      const key = routeKey(knownTask.route)
      if (!key) continue
      cumulativeCounts.set(key, (cumulativeCounts.get(key) ?? 0) + 1)
    }
    const inFlightWorkers = [...plan.jobs].filter(runningJob => runningJob.role === 'worker').length
    const effectiveSlots = Math.max(1, Math.min(live.maxWorkers, inFlightWorkers + toStart.length))
    const healthyPoolTiers = () => (live.workerPool ?? []).map(tier => ({
      ...tier,
      degraded: Boolean(plan.poolDegraded?.[routeKey(tier)]),
    }))
    const nextPoolTier = () => pickNextPoolTier({
      tiers: healthyPoolTiers(),
      totalSlots: effectiveSlots,
      mode: poolMode,
      inFlightCounts,
      cumulativeCounts,
    })
    const consumeSlot = tier => {
      const key = routeKey(tier)
      if (!key) return
      inFlightCounts.set(key, (inFlightCounts.get(key) ?? 0) + 1)
      cumulativeCounts.set(key, (cumulativeCounts.get(key) ?? 0) + 1)
    }
    const hasPool = Boolean(live.workerPoolConfigured || (live.workerPool?.length ?? 0) > 1)
    const pickFailoverTier = (excludeJob, triedKeys) => {
      const currentInFlight = new Map()
      for (const runningJob of plan.jobs) {
        if (runningJob === excludeJob || runningJob.role !== 'worker') continue
        const key = routeKey(runningJob.route)
        if (!key) continue
        currentInFlight.set(key, (currentInFlight.get(key) ?? 0) + 1)
      }
      const currentCumulative = new Map()
      for (const knownTask of plan.tasks ?? []) {
        const key = routeKey(knownTask.route)
        if (!key) continue
        currentCumulative.set(key, (currentCumulative.get(key) ?? 0) + 1)
      }
      const tiers = (live.workerPool ?? []).map(tier => {
        const key = routeKey(tier)
        return {
          ...tier,
          degraded: Boolean(plan.poolDegraded?.[key] || triedKeys?.has(key)),
        }
      })
      return pickNextPoolTier({
        tiers,
        totalSlots: effectiveSlots,
        mode: poolMode,
        inFlightCounts: currentInFlight,
        cumulativeCounts: currentCumulative,
      })
    }
    const persistWorkerReport = (targetTask, fullText) => {
      if (typeof fullText !== 'string' || !fullText.trim()) return null
      const artifacts = typeof artifactsFor === 'function' ? artifactsFor(sessionId) : null
      let reportPath = null
      if (typeof artifacts?.writeWorkerReport === 'function') {
        reportPath = artifacts.writeWorkerReport({
          taskId: targetTask.id,
          attempt: targetTask.attempts ?? 1,
          content: fullText,
        })
        if (reportPath && !plan.artifactsDir && artifacts.dir) {
          plan.artifactsDir = artifacts.dir
        }
      } else {
        const artifactsDir = artifacts?.dir ?? (typeof plan.artifactsDir === 'string' && plan.artifactsDir.trim() ? plan.artifactsDir : null)
        if (artifactsDir) {
          reportPath = writeWorkerReport(artifactsDir, {
            taskId: targetTask.id,
            attempt: targetTask.attempts ?? 1,
            content: fullText,
            logger: ctx?.logger,
          })
        }
      }
      if (reportPath) targetTask.lastReportPath = reportPath
      return reportPath
    }

    const reportBaseName = value => {
      const raw = String(value ?? '').trim()
      if (!raw) return null
      const last = raw.split(/[\\/]/u).filter(Boolean).pop() ?? null
      return last && /^[A-Za-z0-9._-]{1,200}$/u.test(last) ? last : null
    }
    const appendTaskRunHistory = (targetTask, activeJob, { status, finishedAt, reportPath }) => {
      if (!Array.isArray(targetTask.runHistory)) targetTask.runHistory = []
      targetTask.runHistory.push({
        attempt: targetTask.attempts ?? 1,
        workerName: activeJob.name,
        childId: activeJob.childId ?? null,
        route: activeJob.route ? { ...activeJob.route } : null,
        status,
        startedAt: activeJob.startedAt ?? targetTask.startedAt ?? null,
        finishedAt: finishedAt ?? now(),
        reportName: reportBaseName(reportPath),
        reusedWorktree: Boolean(activeJob.reusedWorktree),
      })
      if (targetTask.runHistory.length > MAX_TASK_RUN_HISTORY) {
        targetTask.runHistory = targetTask.runHistory.slice(-MAX_TASK_RUN_HISTORY)
      }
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
    const hasReadonlyTask = toStart.some(t => t.mode === 'readonly')
    const waveCatalog = hasReadonlyTask
      ? await discoverCapabilitiesCatalog(ctx, rootCwd, signal, { scope: agent }).catch(() => null)
      : null
    const waveGitReady = Boolean(plan.integration?.worktreePath)
      || (hasReadonlyTask
        ? (await inspectGitRepo(rootCwd).catch(() => ({ gitState: 'no_git' }))).gitState === 'ready'
        : true)
    const fsInspectActive = Boolean(svc.isFsInspectActiveFor?.(agent))

    for (const task of toStart) {
      let wtInfo = null
      let targetCwd = rootCwd
      if (task.mode === 'readonly' && plan.integration?.worktreePath && existsSync(plan.integration.worktreePath)) {
        targetCwd = plan.integration.worktreePath
      }
      let leaseKey = null
      let lockAcquired = false
      let job = null
      let assignedTier = null
      const runId = `wk-${token()}`
      const wtRoot = resolveWorktreeRoot(agent)
      const taskMilestoneId = task.milestoneId ?? DEFAULT_MILESTONE_ID
      const hadMilestoneValidation = isPlainObject(plan.milestoneValidations)
        && Object.hasOwn(plan.milestoneValidations, taskMilestoneId)
      const prevMilestoneValidation = hadMilestoneValidation
        ? structuredClone(plan.milestoneValidations[taskMilestoneId])
        : undefined
      let expandedPersisted = false
      const prevSnapshot = {
        status: task.status,
        workerName: task.workerName,
        worktree: task.worktree,
        branch: task.branch,
        attempts: task.attempts,
        route: task.route,
        startedAt: task.startedAt ?? null,
        finishedAt: task.finishedAt ?? null,
        integrationStatus: task.integrationStatus ?? null,
        integratedHead: task.integratedHead ?? null,
        conflictFiles: Array.isArray(task.conflictFiles) ? [...task.conflictFiles] : (task.conflictFiles ?? null),
        scopeViolation: task.scopeViolation ? { ...task.scopeViolation, violatingPaths: [...(task.scopeViolation.violatingPaths ?? [])] } : null,
        changedFiles: Array.isArray(task.changedFiles) ? [...task.changedFiles] : (task.changedFiles ?? null),
        blockInfo: task.blockInfo ? { ...task.blockInfo } : null,
        salvageable: task.salvageable ? { ...task.salvageable } : (task.salvageable ?? null),
        writeScopes: Array.isArray(task.writeScopes) ? [...task.writeScopes] : [],
        scopeExpansions: Array.isArray(task.scopeExpansions) ? [...task.scopeExpansions] : [],
        approvedWriteScopes: Array.isArray(plan.approvedWriteScopes) ? [...plan.approvedWriteScopes] : null,
        planHash: plan.planHash ?? null,
        validatedCycle: plan.validatedCycle,
        validatedPlanHash: plan.validatedPlanHash ?? null,
        hadMilestoneValidation,
        milestoneValidation: prevMilestoneValidation,
      }

      const rollbackTaskFields = () => {
        task.status = prevSnapshot.status
        task.workerName = prevSnapshot.workerName
        task.worktree = prevSnapshot.worktree
        task.branch = prevSnapshot.branch
        task.attempts = prevSnapshot.attempts
        task.route = prevSnapshot.route
        task.startedAt = prevSnapshot.startedAt
        task.finishedAt = prevSnapshot.finishedAt
        task.integrationStatus = prevSnapshot.integrationStatus
        task.integratedHead = prevSnapshot.integratedHead
        task.conflictFiles = prevSnapshot.conflictFiles
        task.scopeViolation = prevSnapshot.scopeViolation
        task.changedFiles = prevSnapshot.changedFiles
        task.blockInfo = prevSnapshot.blockInfo
        task.salvageable = prevSnapshot.salvageable
        task.writeScopes = prevSnapshot.writeScopes
        task.scopeExpansions = prevSnapshot.scopeExpansions
        plan.approvedWriteScopes = Array.isArray(prevSnapshot.approvedWriteScopes)
          ? [...prevSnapshot.approvedWriteScopes]
          : prevSnapshot.approvedWriteScopes
        plan.planHash = prevSnapshot.planHash
        plan.validatedCycle = prevSnapshot.validatedCycle
        plan.validatedPlanHash = prevSnapshot.validatedPlanHash
        if (prevSnapshot.hadMilestoneValidation) {
          if (!isPlainObject(plan.milestoneValidations)) plan.milestoneValidations = {}
          plan.milestoneValidations[taskMilestoneId] = structuredClone(prevSnapshot.milestoneValidation)
        } else if (isPlainObject(plan.milestoneValidations)) {
          delete plan.milestoneValidations[taskMilestoneId]
        }
        if (expandedPersisted) {
          expandedPersisted = false
          try { syncMissionArtifacts(agent, plan, 'plan') } catch { /* best-effort rollback */ }
          try { persist(agent, plan) } catch { /* best-effort rollback */ }
        }
      }

      const finalizeTerminalRuntime = (activeJob, sum, terminalState = 'settled') => {
        const didFinish = finish(agent, plan, activeJob, sum, { terminalState })
        clearJobTimers(activeJob)
        activeJob.pendingEscalation = null
        if (activeJob.state !== 'stopping-unconfirmed') {
          clearSettlement(activeJob.childId)
          disposeRuntime(activeJob.childId)
          untrackChild(activeJob.runId)
        }
        return didFinish
      }

      try {
        signal?.throwIfAborted()
        if (!usable(agent, plan, signal) || plan.generation !== startGen) {
          throw new Error('Cổng nhận việc của Mission đã đóng hoặc tạm dừng.')
        }
        if (task.mode === 'readonly') requireGuardForReadonly('Worker chế độ readonly')

        if (task.mode === 'worktree') {
          // A fresh attempt discards prior integration verdicts for the old head.
          task.integrationStatus = null
          task.integratedHead = null
          task.conflictFiles = []
          task.scopeViolation = null
          task.changedFiles = []
          task.salvageable = null
          wtInfo = await ensureWorktree(rootCwd, {
            worktreeRoot: wtRoot,
            sessionId,
            missionId: plan.id,
            taskId: task.id,
            baseRef: taskBaseRefs.get(task.id) ?? null,
            reset: Boolean(resetWorktree),
          })
          // If /mission clear or pause happened mid-provisioning, cancel & clean up freshly created worktree.
          if (!usable(agent, plan, signal) || plan.generation !== startGen) {
            if (!wtInfo.reused && wtRoot) {
              await cleanupMissionWorktrees(rootCwd, { [task.id]: wtInfo }, { worktreeRoot: wtRoot }).catch(ignore)
            }
            throw new Error('Mission đã bị xóa hoặc tạm dừng trong lúc tạo worktree.')
          }
          if (leases.has(wtInfo.worktreeTop)) {
            deferred.push(task.id)
            continue
          }
          await acquireLock(wtInfo.worktreeTop, {
            worktreeRoot: wtRoot,
            runId,
            taskId: task.id,
            missionId: plan.id,
          })
          lockAcquired = true
          if (!usable(agent, plan, signal) || plan.generation !== startGen) {
            await Promise.resolve(releaseLock(wtInfo.worktreeTop, { runId, worktreeRoot: wtRoot })).catch(ignore)
            lockAcquired = false
            if (!wtInfo.reused && wtRoot) {
              await cleanupMissionWorktrees(rootCwd, { [task.id]: wtInfo }, { worktreeRoot: wtRoot }).catch(ignore)
            }
            throw new Error('Mission đã bị xóa hoặc tạm dừng ngay sau khi khóa worktree.')
          }
          if (wtInfo?.worktreeTop) {
            if (syncIntegration && (plan.integration?.headSha || plan.integration?.branch)) {
              const syncRes = await syncWorktreeWithIntegration({
                repoRoot: rootCwd,
                worktreePath: wtInfo.worktreeTop,
                integrationBranch: plan.integration?.branch ?? null,
                integrationHead: plan.integration?.headSha ?? null,
              }).catch(() => null)
              if (syncRes?.synced) {
                wtInfo.syncedIntegration = true
                if (syncRes.headSha) wtInfo.syncedHead = syncRes.headSha
              }
            }
            await ensureWorktreeNodeModules(rootCwd, wtInfo.worktreeTop).catch(ignore)
          }
          targetCwd = wtInfo.cwd
          leaseKey = wtInfo.worktreeTop
          plan.worktrees[task.id] = wtInfo
        }

        assignedTier = nextPoolTier()
        if (!assignedTier) {
          throw new Error(
            'Worker Pool không còn model nào khả dụng (tất cả đã bị đánh dấu degraded hoặc weight = 0). '
            + 'Hãy chạy /mission models, sửa Worker Pool trong Settings → Plugins → Mission Pilot, rồi thử lại.',
          )
        }
        consumeSlot(assignedTier)

        const expandedForTask = pendingScopeExpansion && pendingScopeExpansion.taskId === task.id
          ? pendingScopeExpansion
          : null
        if (expandedForTask) {
          // Stage expanded `writeScopes` in memory so `formatWorkerPrompt` sees
          // the new scope; defer `scopeExpansions`, `planHash`, milestone
          // invalidation, `plan.md`, and `persist` until after `job.start` +
          // gate check succeed so spawn failures leave zero stale disk/receipt state.
          task.writeScopes = [...expandedForTask.mergedScopes]
        }

        const workerName = makeSubagentName('worker', task.id)
        const taskGitReady = task.mode === 'worktree' ? true : waveGitReady
        const reusedWorktree = Boolean(wtInfo?.reused === true && wtInfo?.reset !== true)
        const hasPriorRun = (Array.isArray(task.runHistory) && task.runHistory.length > 0)
          || (Array.isArray(task.supersedesTaskIds) && task.supersedesTaskIds.length > 0)
        let retryContext = null
        if (hasPriorRun && reusedWorktree && inheritRetryContext !== false) {
          const liveSummary = wtInfo?.worktreeTop
            ? await summarizeWorktreeState(wtInfo.worktreeTop, wtInfo.baseHead).catch(() => null)
            : null
          const effectiveGit = liveSummary ?? task.gitSummary ?? null
          const dirtyFiles = Array.isArray(effectiveGit?.dirtyFiles)
            ? effectiveGit.dirtyFiles.slice(0, MAX_WARM_DIRTY_FILES)
            : []
          const commits = Array.isArray(effectiveGit?.commits)
            ? effectiveGit.commits.slice(0, 15)
            : []
          const diffStat = await collectWorktreeDiffStat(
            wtInfo?.worktreeTop,
            wtInfo?.baseHead ?? effectiveGit?.baseHead ?? null,
            dirtyFiles.length > 0,
          )
          const artifacts = typeof artifactsFor === 'function' ? artifactsFor(sessionId) : null
          const artifactsDir = artifacts?.dir ?? (typeof plan.artifactsDir === 'string' && plan.artifactsDir.trim() ? plan.artifactsDir : null)
          let priorReportTarget = task.lastReportPath
            ?? (Array.isArray(task.runHistory) && task.runHistory.length > 0
              ? task.runHistory[task.runHistory.length - 1]?.reportName
              : null)
          if (!priorReportTarget && Array.isArray(task.supersedesTaskIds) && task.supersedesTaskIds.length > 0) {
            const supTask = (plan.tasks ?? []).find(t => t.id === task.supersedesTaskIds[0])
            priorReportTarget = supTask?.lastReportPath
              ?? (Array.isArray(supTask?.runHistory) && supTask.runHistory.length > 0
                ? supTask.runHistory[supTask.runHistory.length - 1]?.reportName
                : null)
          }
          const priorReportExcerpt = (artifactsDir && priorReportTarget && typeof artifactsMod.readWorkerReportExcerpt === 'function')
            ? artifactsMod.readWorkerReportExcerpt(artifactsDir, priorReportTarget, MAX_WARM_REPORT_EXCERPT_CHARS)
            : (typeof artifacts?.readWorkerReportExcerpt === 'function' && priorReportTarget
              ? artifacts.readWorkerReportExcerpt(priorReportTarget, MAX_WARM_REPORT_EXCERPT_CHARS)
              : null)
          retryContext = {
            reusedWorktree: true,
            branch: effectiveGit?.branch ?? wtInfo?.branch ?? task.branch ?? null,
            head: effectiveGit?.head ?? null,
            baseHead: wtInfo?.baseHead ?? effectiveGit?.baseHead ?? null,
            commits,
            dirtyFiles,
            diffStat,
            priorReportName: reportBaseName(priorReportTarget),
            priorReportExcerpt: priorReportExcerpt || null,
            validationBlockers: Array.isArray(plan.lastValidation?.blockers) ? [...plan.lastValidation.blockers] : [],
            failedAssertions: collectFailedAssertionsForTask(plan, task),
            scopeViolationPaths: Array.isArray(prevSnapshot.scopeViolation?.violatingPaths)
              ? [...prevSnapshot.scopeViolation.violatingPaths]
              : [],
            conflictFiles: Array.isArray(prevSnapshot.conflictFiles) ? [...prevSnapshot.conflictFiles] : [],
            priorBlockInfo: prevSnapshot.blockInfo ?? null,
            expandedWriteScopes: expandedForTask ? [...expandedForTask.addedScopes] : [],
          }
        }
        const maxPromptChars = Number.isSafeInteger(live.maxDispatchPromptChars) && live.maxDispatchPromptChars >= 16_000
          ? live.maxDispatchPromptChars
          : MAX_DISPATCH_PROMPT_CHARS
        const maxWarmRetryContextChars = Number.isSafeInteger(live.maxWarmRetryContextChars) && live.maxWarmRetryContextChars >= 1_000
          ? live.maxWarmRetryContextChars
          : undefined
        const prompt = formatWorkerPrompt(plan, task, wtInfo, retryNotes, {
          platform: process.platform,
          isGitReady: taskGitReady,
          fsInspectActive,
          retryContext,
          maxWarmRetryContextChars,
          maxPromptChars,
        })
        const failoverState = {
          triedKeys: new Set(),
          retries: 0,
          maxRetries: Math.max(0, (live.workerPool?.length ?? 1) - 1),
        }
        const transientCfg = resolveTransientRetryConfig({
          ...(Number.isSafeInteger(live.transientMaxRetries) ? { maxRetries: live.transientMaxRetries } : {}),
          ...(svc.transientRetryOptions ?? {}),
        })
        const transientState = {
          retries: 0,
          maxRetries: transientCfg.maxRetries,
          lastError: null,
        }
        const taskWaveStartedAt = now()
        const remainingWorkerDeadlineMs = () => (
          Number.isSafeInteger(live.workerTimeoutMs) && live.workerTimeoutMs > 0
            ? Math.max(0, (taskWaveStartedAt + live.workerTimeoutMs) - now())
            : null
        )
        // Reserve the child id before dispatch so a guard hit or agent/created
        // isolation hook during startup can still be matched to this job (C4).
        const reservedChildId = randomUUID()
        const grantedTaskSkills = (Array.isArray(plan.capabilityGrants) ? plan.capabilityGrants : [])
          .filter(g => g?.target === 'all_workers' || g?.target === `task:${task.id}`)
          .flatMap(g => (Array.isArray(g.addedSkills) ? g.addedSkills : []))
        const taskSkills = [...new Set([
          ...(Array.isArray(plan.capabilities?.skills) ? plan.capabilities.skills : []),
          ...(Array.isArray(task.skills) ? task.skills : []),
          ...grantedTaskSkills,
        ])]
        const readonlyExtraAllowedTools = task.mode === 'readonly'
          ? buildRoleAllowlist('worker_readonly', {
            plan,
            task,
            catalog: waveCatalog,
            isGitReady: taskGitReady,
            fsInspectActive,
          })
          : []
        const buildWorkerIsolationProfile = () => ({
          role: task.mode === 'readonly' ? 'worker_readonly' : 'worker_worktree',
          plan,
          task,
          isGitReady: taskGitReady,
          fsInspectActive,
          toolIsolation: live.toolIsolation ?? 'strict',
          skills: taskSkills,
          personaSlug: task.personaSlug ?? null,
          maxPersonaChars: live.maxPersonaChars,
          maxSkillChars: live.maxSkillChars,
          cwd: targetCwd,
          suppressRuntimeContext: true,
          filterPromptSections: true,
        })
        job = {
          runId,
          name: workerName,
          role: 'worker',
          mode: task.mode,
          isGitReady: taskGitReady,
          taskId: task.id,
          milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
          personaSlug: task.personaSlug ?? null,
          personaName: task.personaName ?? null,
          ...(readonlyExtraAllowedTools.length > 0 ? { extraAllowedTools: readonlyExtraAllowedTools } : {}),
          route: tierRoute(assignedTier),
          cwd: targetCwd,
          branch: wtInfo?.branch ?? null,
          worktreeTop: wtInfo?.worktreeTop ?? null,
          reusedWorktree,
          leaseKey,
          lockAcquired,
          state: 'running',
          childId: reservedChildId,
          sessionId,
          startedAt: now(),
          deadlineMs: live.workerTimeoutMs,
          softWrapUpLeadMs,
          pendingEscalation: null,
          timer: null,
          softTimer: null,
          ctrl: new AbortController(),
          start: null,
          activation: null,
          stopping: null,
          settled: null,
          finished: false,
        }
        plan.jobs.add(job)
        if (leaseKey) leases.set(leaseKey, job)

        const startSignal = AbortSignal.any([signal, job.ctrl.signal].filter(Boolean))
        const allocatedIds = new Set([reservedChildId])
        let activeChildId = reservedChildId
        registerPendingChildIsolation?.(reservedChildId, buildWorkerIsolationProfile())
        trackChild(job)
        job.start = Promise.resolve().then(async () => {
          startSignal.throwIfAborted()
          if (!usable(agent, plan, startSignal) || plan.generation !== startGen) {
            throw new Error('Cổng Mission đã đóng trước khi khởi chạy Worker.')
          }

          let candidate = assignedTier
          let lastRouteError = null
          while (candidate) {
            const key = routeKey(candidate)
            if (failoverState.triedKeys.has(key)) break
            failoverState.triedKeys.add(key)
            startSignal.throwIfAborted()
            try {
              const activation = await dispatch(ctx, { agent }, {
                role: 'worker',
                mode: task.mode,
                route: tierRoute(candidate),
                prompt,
                name: workerName,
                label: `Mission · ${task.id}`,
                cwd: targetCwd,
                worktreeTop: wtInfo?.worktreeTop,
                delivery: 'caller',
                childId: activeChildId,
                autoEnableTeams: live.autoEnableTeams,
                maxPromptChars,
                signal: startSignal,
                onAttemptChildId: newId => {
                  if (newId) {
                    allocatedIds.add(newId)
                    activeChildId = newId
                    job.childId = newId
                  }
                },
              })
              job.route = {
                ...tierRoute(candidate),
                ...(candidate.priority === undefined ? {} : { priority: candidate.priority }),
              }
              return activation
            } catch (error) {
              if (startSignal.aborted) throw error
              const transientPre = classifyTransientUpstreamError(error)
              if (transientPre && transientState.retries < transientState.maxRetries) {
                const delayMs = computeTransientRetryDelayMs({
                  attempt: transientState.retries + 1,
                  retryAfterMs: transientPre.retryAfterMs,
                  baseDelayMs: transientCfg.baseDelayMs,
                  maxBackoffMs: transientCfg.maxBackoffMs,
                  remainingDeadlineMs: remainingWorkerDeadlineMs(),
                })
                if (delayMs !== null) {
                  transientState.retries++
                  transientState.lastError = transientPre.summary
                  ctx.logger?.warn?.(
                    `Mission: khởi chạy Worker @${workerName} (${task.id}) gặp lỗi upstream tạm thời (${transientPre.summary}); thử lại (${transientState.retries}/${transientState.maxRetries}) sau ${delayMs}ms.`,
                  )
                  const slept = await cancellableSleep(delayMs, startSignal)
                  if (!slept || startSignal.aborted || !usable(agent, plan, startSignal) || plan.generation !== startGen) {
                    throw new Error('Cổng Mission đã đóng hoặc tạm dừng trong lúc chờ thử lại Worker.')
                  }
                  disposeRuntime(activeChildId)
                  registerPendingChildIsolation?.(activeChildId, buildWorkerIsolationProfile())
                  failoverState.triedKeys.delete(key)
                  continue
                }
              }
              if (transientPre) throw error
              // Only route/model/provider/policy rejections are failover-eligible; user
              // aborts, worktree problems, gate closures and duplicate names are
              // real failures that must surface unchanged.
              if (!isRouteSelectionFailure(error)) throw error
              lastRouteError = error
              markPoolTierDegraded(ctx, plan, candidate, error, now())
              candidate = nextPoolTier()
              if (candidate) {
                consumeSlot(candidate)
                disposeRuntime(activeChildId)
                registerPendingChildIsolation?.(activeChildId, buildWorkerIsolationProfile())
              }
            }
          }

          const detail = lastRouteError?.message ? String(lastRouteError.message) : 'không rõ lỗi route'
          throw new Error(
            `Không thể khởi chạy Worker trên bất kỳ model nào còn khả dụng trong Worker Pool. Lỗi route cuối: ${detail}`,
          )
        }).catch(error => {
          for (const cid of allocatedIds) {
            clearPendingChildIsolation?.(cid)
            if (cid !== job.childId || error) {
              clearSettlement(cid)
              disposeRuntime(cid)
            }
          }
          untrackChild(job.runId)
          throw error
        })

        const activation = await job.start
        if (!activation || typeof activation.dispose !== 'function' || typeof activation.result?.then !== 'function') {
          throw new Error('Dịch vụ subagent trả về activation không hợp lệ.')
        }
        job.activation = activation
        job.childId = activation.childId ?? activeChildId
        job.name = activation.name || workerName
        untrackChild(job.runId)
        trackChild(job)

        // Check gate BEFORE mutating task fields or attaching `.then` (BUG-P1-03).
        if (!usable(agent, plan, startSignal) || job.stopping || plan.generation !== startGen) {
          const stopRes = await svc.stopJob(job, 'gate-closed', live.disposeGraceMs)
          finish(agent, plan, job, { reason: 'aborted', text: 'Mission đóng trong lúc khởi tạo Worker.' }, {
            terminalState: stopRes?.outcome === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'stopped',
          })
          throw new Error('Mission đã tạm dừng/đóng ngay trong lúc khởi tạo Worker.')
        }

        if (expandedForTask) {
          if (!Array.isArray(task.scopeExpansions)) task.scopeExpansions = []
          if (expandedForTask.addedScopes.length > 0) {
            task.scopeExpansions.push({
              addedScopes: [...expandedForTask.addedScopes],
              at: new Date(now()).toISOString(),
              reason: expandedForTask.reason,
            })
            if (task.scopeExpansions.length > 16) {
              task.scopeExpansions = task.scopeExpansions.slice(-16)
            }
            if (Array.isArray(plan.approvedWriteScopes) || expandedForTask.confirmedOutside) {
              plan.approvedWriteScopes = sanitizeWriteScopes([
                ...collectApprovedWriteScopes(plan),
                ...expandedForTask.addedScopes,
              ])
            }
          }
          if (isPlainObject(plan.milestoneValidations)) {
            delete plan.milestoneValidations[expandedForTask.milestoneId]
          }
          plan.validatedCycle = -1
          plan.validatedPlanHash = null
          plan.planHash = computePlanHash(plan)
        }
        task.status = 'in_progress'
        task.blockInfo = null
        task.workerName = job.name
        task.childId = job.childId
        task.lastError = null
        task.worktree = targetCwd
        task.branch = wtInfo?.branch ?? null
        task.route = job.route ? { ...job.route } : null
        task.attempts = (task.attempts ?? 0) + 1
        task.startedAt = now()
        task.finishedAt = null
        plan.phase = 'executing'
        if (!bumpedCycle) {
          plan.validationCycle++
          bumpedCycle = true
        }
        armJobDeadline(agent, plan, job, live.workerTimeoutMs, live.disposeGraceMs, { softWrapUpLeadMs })
        syncGoalDisarm?.(agent, plan)
        if (expandedForTask) {
          syncMissionArtifacts(agent, plan, 'plan')
          expandedPersisted = true
        }
        persist(agent, plan)
        svc.recordMissionEvent?.(sessionId, {
          kind: 'dispatch',
          from: 'lead',
          to: 'worker',
          status: reusedWorktree ? 'warm_retry' : 'running',
          label: reusedWorktree
            ? `Warm Retry ${task.id} → @${job.name}`
            : `Dispatched ${task.id} → @${job.name}`,
          taskId: task.id,
          milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
          childId: job.childId ?? undefined,
        })

        await syncTeamTaskOnStart(agent, task, activation.childId, startSignal)

        const attemptPostActivationFailover = async (failedJob, routeError, failSum) => {
          const failedKey = routeKey(failedJob.route)
          if (failedKey) failoverState.triedKeys.add(failedKey)
          if (failedJob.route) {
            markPoolTierDegraded(ctx, plan, failedJob.route, routeError, now())
          }
          if (
            isClosed()
            || !usable(agent, plan)
            || plan.generation !== startGen
            || plan.completing
            || plan.validatingStarting
            || plan.phase === 'validating'
            || failedJob.stopping
            || failedJob.timedOut
            || failedJob.ctrl.signal.aborted
            || failoverState.retries >= failoverState.maxRetries
          ) {
            return false
          }
          const nextTier = pickFailoverTier(failedJob, failoverState.triedKeys)
          if (!nextTier) return false

          failedJob.terminalSettled = true
          clearJobTimers(failedJob)
          failoverState.retries++

          const nextWorkerName = makeSubagentName('worker', task.id)
          const nextChildId = randomUUID()
          const transferLock = Boolean(failedJob.lockAcquired && failedJob.worktreeTop)
          const retryRunId = transferLock ? failedJob.runId : `wk-${token()}`
          if (transferLock) failedJob.lockAcquired = false

          const retryJob = {
            runId: retryRunId,
            name: nextWorkerName,
            role: 'worker',
            mode: task.mode,
            isGitReady: taskGitReady,
            taskId: task.id,
            milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
            personaSlug: task.personaSlug ?? null,
            personaName: task.personaName ?? null,
            ...(readonlyExtraAllowedTools.length > 0 ? { extraAllowedTools: readonlyExtraAllowedTools } : {}),
            route: tierRoute(nextTier),
            cwd: targetCwd,
            branch: wtInfo?.branch ?? null,
            worktreeTop: wtInfo?.worktreeTop ?? null,
            reusedWorktree,
            leaseKey,
            lockAcquired: transferLock,
            state: 'running',
            childId: nextChildId,
            sessionId,
            startedAt: now(),
            deadlineMs: live.workerTimeoutMs,
            softWrapUpLeadMs,
            pendingEscalation: null,
            timer: null,
            softTimer: null,
            ctrl: new AbortController(),
            start: null,
            activation: null,
            stopping: null,
            settled: null,
            finished: false,
          }

          plan.jobs.add(retryJob)
          if (leaseKey) leases.set(leaseKey, retryJob)
          finish(agent, plan, failedJob, failSum, { terminalState: 'settled' })
          clearSettlement(failedJob.childId)
          disposeRuntime(failedJob.childId)
          untrackChild(failedJob.runId)

          ctx.logger?.warn?.(
            `Mission: Worker @${failedJob.name} (${task.id}) lỗi route/policy trên ${poolTierModel(failedJob.route)} sau kích hoạt; tự động chuyển sang ${poolTierModel(nextTier)} (@${nextWorkerName}).`,
          )

          const retryStartSignal = retryJob.ctrl.signal
          const retryAllocatedIds = new Set([nextChildId])
          let activeRetryId = nextChildId
          registerPendingChildIsolation?.(nextChildId, buildWorkerIsolationProfile())
          trackChild(retryJob)
          retryJob.start = Promise.resolve().then(async () => {
            retryStartSignal.throwIfAborted()
            if (isClosed() || !usable(agent, plan, retryStartSignal) || plan.generation !== startGen) {
              throw new Error('Cổng Mission đã đóng trước khi thử lại Worker trên bậc Pool kế tiếp.')
            }

            let candidate = nextTier
            let lastRouteError = routeError
            while (candidate) {
              const key = routeKey(candidate)
              if (failoverState.triedKeys.has(key)) break
              failoverState.triedKeys.add(key)
              retryStartSignal.throwIfAborted()
              try {
                const retryAct = await dispatch(ctx, { agent }, {
                  role: 'worker',
                  mode: task.mode,
                  route: tierRoute(candidate),
                  prompt,
                  name: nextWorkerName,
                  label: `Mission · ${task.id}`,
                  cwd: targetCwd,
                  worktreeTop: wtInfo?.worktreeTop,
                  delivery: 'caller',
                  childId: activeRetryId,
                  autoEnableTeams: live.autoEnableTeams,
                  signal: retryStartSignal,
                  onAttemptChildId: newId => {
                    if (newId) {
                      retryAllocatedIds.add(newId)
                      activeRetryId = newId
                      retryJob.childId = newId
                    }
                  },
                })
                retryJob.route = {
                  ...tierRoute(candidate),
                  ...(candidate.priority === undefined ? {} : { priority: candidate.priority }),
                }
                return retryAct
              } catch (error) {
                if (retryStartSignal.aborted || !isRouteSelectionFailure(error)) throw error
                lastRouteError = error
                markPoolTierDegraded(ctx, plan, candidate, error, now())
                candidate = pickFailoverTier(retryJob, failoverState.triedKeys)
                if (candidate) {
                  disposeRuntime(activeRetryId)
                  registerPendingChildIsolation?.(activeRetryId, buildWorkerIsolationProfile())
                }
              }
            }

            const detail = lastRouteError?.message ? String(lastRouteError.message) : 'không rõ lỗi route'
            throw new Error(
              `Không thể khởi chạy lại Worker trên bất kỳ model nào còn khả dụng trong Worker Pool. Lỗi route cuối: ${detail}`,
            )
          }).catch(error => {
            for (const cid of retryAllocatedIds) {
              clearPendingChildIsolation?.(cid)
              clearSettlement(cid)
              disposeRuntime(cid)
            }
            untrackChild(retryJob.runId)
            throw error
          })

          try {
            const retryActivation = await retryJob.start
            if (!retryActivation || typeof retryActivation.dispose !== 'function' || typeof retryActivation.result?.then !== 'function') {
              throw new Error('Dịch vụ subagent trả về activation không hợp lệ khi failover.')
            }
            retryJob.activation = retryActivation
            retryJob.childId = retryActivation.childId ?? activeRetryId
            retryJob.name = retryActivation.name || nextWorkerName
            untrackChild(retryJob.runId)
            trackChild(retryJob)

            if (isClosed() || !usable(agent, plan, retryStartSignal) || retryJob.stopping || plan.generation !== startGen) {
              const stopRes = typeof svc.stopJob === 'function'
                ? await svc.stopJob(retryJob, 'gate-closed', live.disposeGraceMs)
                : { outcome: 'stopped' }
              finish(agent, plan, retryJob, { reason: 'aborted', text: 'Mission đóng trong lúc failover Worker.' }, {
                terminalState: stopRes?.outcome === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'stopped',
              })
              return true
            }

            task.status = 'in_progress'
            task.workerName = retryJob.name
            task.childId = retryJob.childId
            task.lastError = null
            task.route = retryJob.route ? { ...retryJob.route } : null
            task.attempts = (task.attempts ?? 0) + 1
            task.startedAt = now()
            task.finishedAt = null
            armJobDeadline(agent, plan, retryJob, live.workerTimeoutMs, live.disposeGraceMs, { softWrapUpLeadMs })
            syncGoalDisarm?.(agent, plan)
            persist(agent, plan)
            svc.recordMissionEvent?.(sessionId, {
              kind: 'dispatch',
              from: 'lead',
              to: 'worker',
              status: 'failover',
              label: `Pool failover ${task.id} → @${retryJob.name}`,
              taskId: task.id,
              milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
              childId: retryJob.childId ?? undefined,
            })

            await syncTeamTaskOnStart(agent, task, retryActivation.childId, retryStartSignal)
            attachSettlement(retryJob, retryActivation)
            return true
          } catch (retryError) {
            if (retryJob.activation && !retryJob.stopping) {
              await Promise.resolve(retryJob.activation.dispose()).catch(ignore)
            }
            const retryMsg = retryError?.message || String(retryError)
            if (retryJob.stopping || isClosed() || !usable(agent, plan) || plan.generation !== startGen) {
              if (!retryJob.finished) {
                finish(agent, plan, retryJob, { reason: 'aborted', text: retryMsg }, { terminalState: 'stopped' })
              }
              return true
            }
            if (!retryJob.finished) {
              task.status = 'failed'
              task.finishedAt = now()
              task.lastSummary = retryMsg
              task.lastError = clipText(retryMsg, 400)
              appendTaskRunHistory(task, retryJob, { status: 'failed', finishedAt: task.finishedAt, reportPath: null })
              recordRecentJob?.(plan, retryJob, { state: 'failed', finishedAt: task.finishedAt, reportName: null, error: retryMsg })
              await syncTeamTaskOnFinish(agent, task, false).catch(ignore)
              syncMissionArtifacts(agent, plan, 'plan')
              const didFinish = finish(agent, plan, retryJob, { reason: 'error', text: retryMsg }, { terminalState: 'stopped' })
              if (retryJob.lockReleasePromise) {
                await retryJob.lockReleasePromise.catch(ignore)
              }
              if (didFinish) {
                enqueueLeadWake(agent, plan, {
                  role: 'worker',
                  name: retryJob.name,
                  taskId: task.id,
                  mode: task.mode,
                  stopReason: 'error',
                  summary: retryMsg,
                  model: poolTierModel(retryJob.route),
                }, { immediate: plan.jobs.size === 0 })
              }
            }
            return true
          }
        }

        const attemptTransientWorkerRetry = async (failedJob, transientErr, failSum) => {
          if (
            isClosed()
            || !usable(agent, plan)
            || plan.generation !== startGen
            || plan.completing
            || plan.validatingStarting
            || plan.phase === 'validating'
            || failedJob.stopping
            || failedJob.timedOut
            || failedJob.ctrl.signal.aborted
            || transientState.retries >= transientState.maxRetries
          ) {
            return false
          }
          const remainingMs = remainingWorkerDeadlineMs()
          const delayMs = computeTransientRetryDelayMs({
            attempt: transientState.retries + 1,
            retryAfterMs: transientErr.retryAfterMs,
            baseDelayMs: transientCfg.baseDelayMs,
            maxBackoffMs: transientCfg.maxBackoffMs,
            remainingDeadlineMs: remainingMs,
          })
          if (delayMs === null) return false

          failedJob.terminalSettled = true
          clearJobTimers(failedJob)
          transientState.retries++
          transientState.lastError = transientErr.summary

          const nextWorkerName = makeSubagentName('worker', task.id)
          const nextChildId = randomUUID()
          const transferLock = Boolean(failedJob.lockAcquired && failedJob.worktreeTop)
          const retryRunId = transferLock ? failedJob.runId : `wk-${token()}`
          if (transferLock) failedJob.lockAcquired = false

          const retryRoute = failedJob.route ? { ...failedJob.route } : tierRoute(assignedTier)
          const retryJob = {
            runId: retryRunId,
            name: nextWorkerName,
            role: 'worker',
            mode: task.mode,
            isGitReady: taskGitReady,
            taskId: task.id,
            milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
            personaSlug: task.personaSlug ?? null,
            personaName: task.personaName ?? null,
            ...(readonlyExtraAllowedTools.length > 0 ? { extraAllowedTools: readonlyExtraAllowedTools } : {}),
            route: retryRoute,
            cwd: targetCwd,
            branch: wtInfo?.branch ?? null,
            worktreeTop: wtInfo?.worktreeTop ?? null,
            reusedWorktree,
            leaseKey,
            lockAcquired: transferLock,
            state: 'retrying',
            retryAttempt: transientState.retries,
            maxRetryAttempts: transientState.maxRetries,
            lastTransientError: transientErr.summary,
            childId: nextChildId,
            sessionId,
            startedAt: now(),
            deadlineMs: remainingMs ?? live.workerTimeoutMs,
            softWrapUpLeadMs,
            pendingEscalation: null,
            timer: null,
            softTimer: null,
            ctrl: new AbortController(),
            start: null,
            activation: null,
            stopping: null,
            settled: null,
            finished: false,
          }

          plan.jobs.add(retryJob)
          if (leaseKey) leases.set(leaseKey, retryJob)
          finish(agent, plan, failedJob, failSum, { terminalState: 'settled' })
          clearSettlement(failedJob.childId)
          disposeRuntime(failedJob.childId)
          untrackChild(failedJob.runId)
          trackChild(retryJob)
          persist(agent, plan)

          ctx.logger?.warn?.(
            `Mission: Worker @${failedJob.name} (${task.id}) gặp lỗi upstream tạm thời (${transientErr.summary}); `
            + `tự động thử lại (${transientState.retries}/${transientState.maxRetries}) sau ${delayMs}ms (@${nextWorkerName}).`,
          )

          const retryStartSignal = retryJob.ctrl.signal
          const slept = await cancellableSleep(delayMs, retryStartSignal)
          if (!slept || isClosed() || !usable(agent, plan, retryStartSignal) || retryJob.stopping || plan.generation !== startGen) {
            if (!retryJob.finished) {
              if (task.status === 'in_progress') {
                task.status = 'failed'
                task.finishedAt = now()
                task.lastError = clipText(
                  `Đã hủy thử lại Worker sau lỗi upstream tạm thời (${transientErr.summary}) do Mission tạm dừng/đóng.`,
                  400,
                )
                await syncTeamTaskOnFinish(agent, task, false).catch(ignore)
              }
              finish(agent, plan, retryJob, {
                reason: 'aborted',
                text: `Đã hủy thử lại Worker sau lỗi upstream tạm thời (${transientErr.summary}).`,
              }, { terminalState: 'stopped' })
            }
            clearSettlement(retryJob.childId)
            disposeRuntime(retryJob.childId)
            untrackChild(retryJob.runId)
            return true
          }

          retryJob.state = 'running'
          retryJob.startedAt = now()
          const transientAllocatedIds = new Set([nextChildId])
          let activeTransientId = nextChildId
          registerPendingChildIsolation?.(nextChildId, buildWorkerIsolationProfile())
          trackChild(retryJob)
          retryJob.start = Promise.resolve().then(async () => {
            retryStartSignal.throwIfAborted()
            if (isClosed() || !usable(agent, plan, retryStartSignal) || plan.generation !== startGen) {
              throw new Error('Cổng Mission đã đóng trước khi thử lại Worker sau lỗi upstream tạm thời.')
            }
            return dispatch(ctx, { agent }, {
              role: 'worker',
              mode: task.mode,
              route: tierRoute(retryRoute),
              prompt,
              name: nextWorkerName,
              label: `Mission · ${task.id}`,
              cwd: targetCwd,
              worktreeTop: wtInfo?.worktreeTop,
              delivery: 'caller',
              childId: activeTransientId,
              autoEnableTeams: live.autoEnableTeams,
              signal: retryStartSignal,
              onAttemptChildId: newId => {
                if (newId) {
                  transientAllocatedIds.add(newId)
                  activeTransientId = newId
                  retryJob.childId = newId
                }
              },
            })
          }).catch(error => {
            for (const cid of transientAllocatedIds) {
              clearPendingChildIsolation?.(cid)
              clearSettlement(cid)
              disposeRuntime(cid)
            }
            untrackChild(retryJob.runId)
            throw error
          })

          try {
            const retryActivation = await retryJob.start
            if (!retryActivation || typeof retryActivation.dispose !== 'function' || typeof retryActivation.result?.then !== 'function') {
              throw new Error('Dịch vụ subagent trả về activation không hợp lệ khi thử lại sau lỗi upstream tạm thời.')
            }
            retryJob.activation = retryActivation
            retryJob.childId = retryActivation.childId ?? activeTransientId
            retryJob.name = retryActivation.name || nextWorkerName
            untrackChild(retryJob.runId)
            trackChild(retryJob)

            if (isClosed() || !usable(agent, plan, retryStartSignal) || retryJob.stopping || plan.generation !== startGen) {
              const stopRes = typeof svc.stopJob === 'function'
                ? await svc.stopJob(retryJob, 'gate-closed', live.disposeGraceMs)
                : { outcome: 'stopped' }
              finish(agent, plan, retryJob, { reason: 'aborted', text: 'Mission đóng trong lúc thử lại Worker.' }, {
                terminalState: stopRes?.outcome === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'stopped',
              })
              return true
            }

            task.status = 'in_progress'
            task.workerName = retryJob.name
            task.childId = retryJob.childId
            task.lastError = null
            task.route = retryJob.route ? { ...retryJob.route } : null
            task.attempts = (task.attempts ?? 0) + 1
            task.startedAt = now()
            task.finishedAt = null
            const nextDeadlineMs = remainingWorkerDeadlineMs()
            const effectiveDeadline = nextDeadlineMs !== null ? Math.max(1_000, nextDeadlineMs) : live.workerTimeoutMs
            retryJob.deadlineMs = effectiveDeadline
            armJobDeadline(agent, plan, retryJob, effectiveDeadline, live.disposeGraceMs, { softWrapUpLeadMs })
            syncGoalDisarm?.(agent, plan)
            persist(agent, plan)
            svc.recordMissionEvent?.(sessionId, {
              kind: 'dispatch',
              from: 'lead',
              to: 'worker',
              status: 'retry',
              label: `Transient retry ${task.id} → @${retryJob.name}`,
              taskId: task.id,
              milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
              childId: retryJob.childId ?? undefined,
            })

            await syncTeamTaskOnStart(agent, task, retryActivation.childId, retryStartSignal)
            attachSettlement(retryJob, retryActivation)
            return true
          } catch (retryError) {
            if (retryJob.activation && !retryJob.stopping) {
              await Promise.resolve(retryJob.activation.dispose()).catch(ignore)
            }
            const nextTransient = classifyTransientUpstreamError(retryError)
            if (nextTransient && transientState.retries < transientState.maxRetries) {
              const chained = await attemptTransientWorkerRetry(
                retryJob,
                nextTransient,
                { reason: 'error', text: nextTransient.summary, fullText: '' },
              )
              if (chained) return true
            }
            const retryMsg = nextTransient
              ? `Lỗi upstream tạm thời sau ${transientState.retries}/${transientState.maxRetries} lần thử lại: ${nextTransient.summary}`
              : (retryError?.message || String(retryError))
            if (retryJob.stopping || isClosed() || !usable(agent, plan) || plan.generation !== startGen) {
              if (!retryJob.finished) {
                finish(agent, plan, retryJob, { reason: 'aborted', text: retryMsg }, { terminalState: 'stopped' })
              }
              return true
            }
            if (!retryJob.finished) {
              task.status = 'failed'
              task.finishedAt = now()
              task.lastSummary = retryMsg
              task.lastError = clipText(retryMsg, 400)
              appendTaskRunHistory(task, retryJob, { status: 'failed', finishedAt: task.finishedAt, reportPath: null })
              recordRecentJob?.(plan, retryJob, { state: 'failed', finishedAt: task.finishedAt, reportName: null, error: retryMsg })
              await syncTeamTaskOnFinish(agent, task, false).catch(ignore)
              syncMissionArtifacts(agent, plan, 'plan')
              const didFinish = finish(agent, plan, retryJob, { reason: 'error', text: retryMsg }, { terminalState: 'stopped' })
              if (retryJob.lockReleasePromise) {
                await retryJob.lockReleasePromise.catch(ignore)
              }
              if (didFinish) {
                enqueueLeadWake(agent, plan, {
                  role: 'worker',
                  name: retryJob.name,
                  taskId: task.id,
                  mode: task.mode,
                  stopReason: 'error',
                  summary: retryMsg,
                  model: poolTierModel(retryJob.route),
                }, { immediate: plan.jobs.size === 0 })
              }
            }
            return true
          }
        }

        const claimJobTerminal = targetJob => {
          if (typeof svc.claimTerminalSettlement === 'function') {
            return svc.claimTerminalSettlement(targetJob)
          }
          if (!targetJob || targetJob.finished || targetJob.terminalSettled) return false
          targetJob.terminalSettled = true
          return true
        }

        const consumeJobEscalation = targetJob => {
          const esc = targetJob.pendingEscalation
            ?? (svc.hasChildEscalation?.(targetJob.childId) ? svc.consumeChildEscalation?.(targetJob.childId) : null)
            ?? null
          if (esc) {
            if (targetJob.pendingEscalation && svc.hasChildEscalation?.(targetJob.childId)) {
              svc.consumeChildEscalation?.(targetJob.childId)
            }
            targetJob.pendingEscalation = null
          }
          return esc
        }

        const settleAsBlockedEscalation = async (activeJob, { res = null, outputText = '' } = {}) => {
          const hasEsc = Boolean(activeJob.pendingEscalation) || Boolean(svc.hasChildEscalation?.(activeJob.childId))
          if (!hasEsc) return { handled: false, settledAsBlocked: false }
          const claimed = claimJobTerminal(activeJob)
          if (!claimed) return { handled: true, handoffRetried: true, settledAsBlocked: false }
          clearJobTimers(activeJob)
          const escalation = consumeJobEscalation(activeJob)
          if (!escalation) return { handled: false, settledAsBlocked: false }
          task.finishedAt = now()
          const reportedUsage = res?.usage ?? res?.tokenUsage ?? res?.result?.usage ?? null
          if (isPlainObject(reportedUsage)) task.usage = { ...reportedUsage }
          if (task.mode === 'worktree' && wtInfo?.worktreeTop) {
            task.gitSummary = await summarizeWorktreeState(wtInfo.worktreeTop, wtInfo.baseHead).catch(() => null)
          }
          task.status = 'blocked'
          task.blockInfo = { ...escalation }
          task.lastSummary = escalation.summary
          task.lastError = null
          const blockedReport = buildBlockedWorkerReport({
            task,
            job: activeJob,
            escalation,
            gitSummary: task.gitSummary ?? null,
            outputText,
            at: task.finishedAt,
          })
          const reportPath = persistWorkerReport(task, blockedReport)
          appendTaskRunHistory(task, activeJob, {
            status: 'blocked',
            finishedAt: task.finishedAt,
            reportPath,
          })
          recordRecentJob?.(plan, activeJob, {
            state: 'blocked',
            finishedAt: task.finishedAt,
            reportName: reportBaseName(reportPath),
            error: null,
          })
          await syncTeamTaskOnFinish(agent, task, false).catch(ignore)
          syncMissionArtifacts(agent, plan, 'plan')
          if (!escalation.__eventRecorded) {
            svc.recordMissionEvent?.(sessionId, {
              kind: 'escalation',
              from: 'worker',
              to: 'lead',
              status: escalation.reasonCode || 'blocked',
              label: `${task.id} escalated (${escalation.reasonCode || 'blocked'})`,
              taskId: task.id,
              milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
              childId: activeJob.childId ?? undefined,
            })
          }
          return {
            handled: true,
            handoffRetried: false,
            settledAsBlocked: true,
            blockedEscalation: escalation,
            reportPath,
            sum: { reason: 'blocked', text: escalation.summary, fullText: blockedReport },
          }
        }

        const attachSettlement = (activeJob, activeActivation) => {
          activeJob.settled = activeActivation.result.then(
            async res => {
              if (activeJob.finished || activeJob.terminalSettled) return
              let sum = { reason: 'error', text: '', fullText: '' }
              let okRun = false
              let reportPath = null
              let handoffRetried = false
              let settledAsBlocked = false
              let blockedEscalation = null
              try {
                sum = summarize(res)
                // Early `'blocked'` escalation path (ADR-0006 / ADR-0014): check synchronous
                // `activeJob.pendingEscalation` + map BEFORE `okRun` / `checkTaskScopeDiff` /
                // `noChanges` classification, claiming settlement against timeout.
                const escOutcome = await settleAsBlockedEscalation(activeJob, {
                  res,
                  outputText: sum.fullText || sum.text || '',
                })
                if (escOutcome.handled) {
                  handoffRetried = Boolean(escOutcome.handoffRetried)
                  if (escOutcome.settledAsBlocked) {
                    settledAsBlocked = true
                    blockedEscalation = escOutcome.blockedEscalation
                    reportPath = escOutcome.reportPath
                    sum = escOutcome.sum
                  }
                  return
                }
                const capturedChildError = svc.getTrackedChildError?.(activeJob.runId, activeJob.childId) ?? null
                if (sum.reason === 'error') {
                  if (!sum.text && capturedChildError) {
                    const capturedText = extractErrorMessage(capturedChildError)
                    if (capturedText) {
                      sum = {
                        ...sum,
                        text: clipText(capturedText, 2_000),
                        fullText: sum.fullText || capturedText,
                      }
                    }
                  }
                  const transientErr = classifyTransientUpstreamError([res, sum, capturedChildError])
                  if (transientErr) {
                    const retried = await attemptTransientWorkerRetry(
                      activeJob,
                      transientErr,
                      { reason: 'error', text: transientErr.summary, fullText: sum.fullText },
                    )
                    if (retried) {
                      handoffRetried = true
                      return
                    }
                    const exhaustedSummary = transientState.retries > 0
                      ? `Lỗi upstream tạm thời sau ${transientState.retries}/${transientState.maxRetries} lần thử lại: ${transientErr.summary}`
                      : `Lỗi upstream tạm thời: ${transientErr.summary}`
                    sum = {
                      ...sum,
                      text: exhaustedSummary,
                      fullText: sum.fullText || transientErr.rawMessage || exhaustedSummary,
                    }
                  } else {
                    const routeError = classifyPostActivationRouteFailure({ res, sum, hasPool })
                    if (routeError) {
                      const failText = sum.text || routeError.message
                      const retried = await attemptPostActivationFailover(
                        activeJob,
                        routeError,
                        { reason: 'error', text: failText, fullText: sum.fullText },
                      )
                      if (retried) {
                        handoffRetried = true
                        return
                      }
                      if (!sum.text && routeError.message) {
                        sum = { ...sum, text: routeError.message }
                      }
                    }
                  }
                }
                okRun = sum.reason === 'completed'
                task.finishedAt = now()
                // Only adopt host-reported usage; never synthesize token numbers.
                const reportedUsage = res?.usage ?? res?.tokenUsage ?? res?.result?.usage ?? null
                if (isPlainObject(reportedUsage)) task.usage = { ...reportedUsage }
                if (task.mode === 'worktree' && wtInfo?.worktreeTop) {
                  task.gitSummary = await summarizeWorktreeState(wtInfo.worktreeTop, wtInfo.baseHead).catch(() => null)
                  // P0-7 / ADR-0014: 3-dot merge-base scope check against integrationHead when present.
                  if (okRun && task.gitSummary?.head && Array.isArray(task.writeScopes) && task.writeScopes.length > 0) {
                    const scopeCheck = await checkTaskScopeDiff(
                      wtInfo.worktreeTop,
                      task.gitSummary.baseHead ?? wtInfo.baseHead,
                      task.gitSummary.head,
                      task.writeScopes,
                      { integrationHead: plan.integration?.headSha ?? null },
                    ).catch(() => null)
                    if (scopeCheck?.enforced && !scopeCheck.ok) {
                      task.integrationStatus = INTEGRATION_TASK_STATUS.outOfScope
                      task.scopeViolation = { violatingPaths: scopeCheck.violatingPaths, checkedAt: now() }
                    }
                  }
                  if (okRun && !task.integrationStatus && task.gitSummary
                    && (task.gitSummary.commits?.length ?? 0) === 0
                    && (task.gitSummary.dirtyFiles?.length ?? 0) === 0) {
                    const hasOutputSummary = sum.text.trim().length > 0 || sum.fullText.trim().length > 0
                    const explicitlyExempt = task.allowNoChanges === true
                    if (!hasOutputSummary && !explicitlyExempt) {
                      okRun = false
                      const emptyMsg = `Worker @${activeJob.name} hoàn thành với worktree rỗng (0 commit, 0 tệp thay đổi) và không có báo cáo đầu ra.`
                      sum = { reason: 'empty_no_changes', text: emptyMsg, fullText: '' }
                      task.integrationStatus = INTEGRATION_TASK_STATUS.noChanges
                    } else {
                      task.integrationStatus = INTEGRATION_TASK_STATUS.noChanges
                    }
                  }
                  if (!okRun && (sum.reason === 'timeout' || activeJob.timedOut)) {
                    const salvage = await evaluateTimedOutWorkerSalvage({
                      task,
                      worktreeTop: wtInfo.worktreeTop,
                      baseHead: task.gitSummary?.baseHead ?? wtInfo.baseHead,
                      integrationHead: plan.integration?.headSha ?? null,
                    }).catch(() => null)
                    if (salvage?.hasCommits) {
                      task.salvageable = {
                        hasCommits: salvage.hasCommits,
                        baseHead: salvage.baseHead,
                        headSha: salvage.headSha,
                        changedFiles: salvage.changedFiles,
                        commits: salvage.commits,
                        clean: salvage.clean,
                        dirtyCount: salvage.dirtyCount,
                        inScope: salvage.inScope,
                        violatingPaths: salvage.violatingPaths,
                      }
                    }
                  }
                }
                const claimedNormal = claimJobTerminal(activeJob)
                if (!claimedNormal) {
                  handoffRetried = true
                  return
                }
                clearJobTimers(activeJob)
                task.status = okRun ? 'completed' : 'failed'
                task.lastSummary = sum.text
                task.lastError = okRun ? null : clipText(sum.text || `stopReason=${sum.reason}`, 400)
                reportPath = persistWorkerReport(task, sum.fullText)
                appendTaskRunHistory(task, activeJob, {
                  status: okRun ? 'completed' : 'failed',
                  finishedAt: task.finishedAt,
                  reportPath,
                })
                recordRecentJob?.(plan, activeJob, {
                  state: okRun ? 'completed' : 'failed',
                  finishedAt: task.finishedAt,
                  reportName: reportBaseName(reportPath),
                  error: okRun ? null : (sum.text || sum.reason),
                })
                await syncTeamTaskOnFinish(agent, task, okRun)
                syncMissionArtifacts(agent, plan, 'plan')
                const completeStatus = okRun
                  ? (task.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope ? 'out_of_scope' : 'completed')
                  : (sum.reason === 'empty_no_changes'
                    ? 'empty_no_changes'
                    : ((sum.reason === 'timeout' || activeJob.timedOut) ? 'timeout' : 'failed'))
                svc.recordMissionEvent?.(sessionId, {
                  kind: 'worker_complete',
                  from: 'worker',
                  to: 'lead',
                  status: completeStatus,
                  label: `Worker ${task.id} ${completeStatus} (@${activeJob.name})`,
                  taskId: task.id,
                  milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
                  childId: activeJob.childId ?? undefined,
                })
              } catch (handlerErr) {
                if (activeJob.finished || (activeJob.terminalSettled && !settledAsBlocked)) {
                  handoffRetried = true
                  return
                }
                ctx.logger?.warn?.(`Mission: lỗi xử lý kết quả Worker @${activeJob.name}: ${handlerErr?.message || String(handlerErr)}`)
                task.status = 'failed'
                task.finishedAt = now()
                const errText = handlerErr?.message || String(handlerErr)
                task.lastError = clipText(errText, 400)
                sum = { reason: 'error', text: errText, fullText: '' }
                appendTaskRunHistory(task, activeJob, { status: 'failed', finishedAt: task.finishedAt, reportPath: null })
                recordRecentJob?.(plan, activeJob, { state: 'failed', finishedAt: task.finishedAt, reportName: null, error: errText })
              } finally {
                if (!handoffRetried) {
                  const didFinish = finalizeTerminalRuntime(activeJob, sum, 'settled')
                  if (activeJob.lockReleasePromise) {
                    await activeJob.lockReleasePromise.catch(ignore)
                  }
                  if (didFinish) {
                    enqueueLeadWake(agent, plan, {
                      role: 'worker',
                      name: activeJob.name,
                      taskId: task.id,
                      mode: task.mode,
                      ...(settledAsBlocked ? { status: 'blocked', escalation: blockedEscalation } : {}),
                      ...(reportPath ? { reportPath } : {}),
                      ...(task.salvageable ? { salvageable: task.salvageable } : {}),
                      stopReason: sum.reason,
                      summary: sum.text,
                      model: poolTierModel(activeJob.route),
                      branch: task.gitSummary?.branch ?? task.branch ?? null,
                      commits: task.gitSummary?.commits?.length ?? 0,
                      dirtyCount: task.gitSummary?.dirtyFiles?.length ?? 0,
                      integrationStatus: task.integrationStatus ?? null,
                      conflictFiles: Array.isArray(task.conflictFiles) ? task.conflictFiles : [],
                      violatingPaths: task.scopeViolation?.violatingPaths ?? [],
                    }, { immediate: settledAsBlocked || plan.jobs.size === 0 })
                  }
                }
              }
            },
            async errReason => {
              if (activeJob.finished || activeJob.terminalSettled) return
              const capturedChildError = svc.getTrackedChildError?.(activeJob.runId, activeJob.childId) ?? null
              let msg = extractErrorMessage(errReason) || extractErrorMessage(capturedChildError)
              let handoffRetried = false
              let settledAsBlocked = false
              let blockedEscalation = null
              let reportPath = null
              let sum = { reason: 'error', text: msg }
              try {
                // Synchronous/pending escalation must win even if child shutdown caused rejection.
                const escOutcome = await settleAsBlockedEscalation(activeJob)
                if (escOutcome.handled) {
                  handoffRetried = Boolean(escOutcome.handoffRetried)
                  if (escOutcome.settledAsBlocked) {
                    settledAsBlocked = true
                    blockedEscalation = escOutcome.blockedEscalation
                    reportPath = escOutcome.reportPath
                    sum = escOutcome.sum
                  }
                  return
                }
                const transientErr = classifyTransientUpstreamError([errReason, capturedChildError])
                if (transientErr) {
                  const retried = await attemptTransientWorkerRetry(
                    activeJob,
                    transientErr,
                    { reason: 'error', text: transientErr.summary, fullText: '' },
                  )
                  if (retried) {
                    handoffRetried = true
                    return
                  }
                  msg = transientState.retries > 0
                    ? `Lỗi upstream tạm thời sau ${transientState.retries}/${transientState.maxRetries} lần thử lại: ${transientErr.summary}`
                    : `Lỗi upstream tạm thời: ${transientErr.summary}`
                  sum = { reason: 'error', text: msg }
                } else {
                  const routeError = classifyPostActivationRouteFailure({ errReason, hasPool })
                  if (routeError) {
                    const failText = msg || routeError.message
                    const retried = await attemptPostActivationFailover(
                      activeJob,
                      routeError,
                      { reason: 'error', text: failText, fullText: '' },
                    )
                    if (retried) {
                      handoffRetried = true
                      return
                    }
                  }
                }
                if (!claimJobTerminal(activeJob)) {
                  handoffRetried = true
                  return
                }
                clearJobTimers(activeJob)
                task.status = 'failed'
                task.finishedAt = now()
                if (msg) task.lastSummary = msg
                task.lastError = clipText(msg || 'Worker thất bại', 400)
                if (task.mode === 'worktree' && wtInfo?.worktreeTop) {
                  task.gitSummary = await summarizeWorktreeState(wtInfo.worktreeTop, wtInfo.baseHead).catch(() => null)
                  if (activeJob.timedOut || /timed?\s*out/i.test(msg || '')) {
                    const salvage = await evaluateTimedOutWorkerSalvage({
                      task,
                      worktreeTop: wtInfo.worktreeTop,
                      baseHead: task.gitSummary?.baseHead ?? wtInfo.baseHead,
                      integrationHead: plan.integration?.headSha ?? null,
                    }).catch(() => null)
                    if (salvage?.hasCommits) {
                      task.salvageable = {
                        hasCommits: salvage.hasCommits,
                        baseHead: salvage.baseHead,
                        headSha: salvage.headSha,
                        changedFiles: salvage.changedFiles,
                        commits: salvage.commits,
                        clean: salvage.clean,
                        dirtyCount: salvage.dirtyCount,
                        inScope: salvage.inScope,
                        violatingPaths: salvage.violatingPaths,
                      }
                    }
                  }
                }
                sum = { reason: 'error', text: msg }
                appendTaskRunHistory(task, activeJob, { status: 'failed', finishedAt: task.finishedAt, reportPath: null })
                recordRecentJob?.(plan, activeJob, { state: 'failed', finishedAt: task.finishedAt, reportName: null, error: msg || 'error' })
                await syncTeamTaskOnFinish(agent, task, false)
                syncMissionArtifacts(agent, plan, 'plan')
                const rejectStatus = activeJob.timedOut ? 'timeout' : 'failed'
                svc.recordMissionEvent?.(sessionId, {
                  kind: 'worker_complete',
                  from: 'worker',
                  to: 'lead',
                  status: rejectStatus,
                  label: `Worker ${task.id} ${rejectStatus} (@${activeJob.name})`,
                  taskId: task.id,
                  milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
                  childId: activeJob.childId ?? undefined,
                })
              } catch (handlerErr) {
                if (activeJob.finished || (activeJob.terminalSettled && !settledAsBlocked)) {
                  handoffRetried = true
                  return
                }
                ctx.logger?.warn?.(`Mission: lỗi xử lý thất bại Worker @${activeJob.name}: ${handlerErr?.message || String(handlerErr)}`)
              } finally {
                if (!handoffRetried) {
                  const didFinish = finalizeTerminalRuntime(activeJob, sum, 'settled')
                  if (activeJob.lockReleasePromise) {
                    await activeJob.lockReleasePromise.catch(ignore)
                  }
                  if (didFinish) {
                    enqueueLeadWake(agent, plan, {
                      role: 'worker',
                      name: activeJob.name,
                      taskId: task.id,
                      mode: task.mode,
                      ...(settledAsBlocked ? { status: 'blocked', escalation: blockedEscalation } : {}),
                      ...(reportPath ? { reportPath } : {}),
                      ...(task.salvageable ? { salvageable: task.salvageable } : {}),
                      stopReason: sum.reason,
                      summary: sum.text,
                      model: poolTierModel(activeJob.route),
                      branch: task.gitSummary?.branch ?? task.branch ?? null,
                      commits: task.gitSummary?.commits?.length ?? 0,
                      dirtyCount: task.gitSummary?.dirtyFiles?.length ?? 0,
                    }, { immediate: settledAsBlocked || plan.jobs.size === 0 })
                  }
                }
              }
            },
          ).catch(unhandled => {
            ctx.logger?.warn?.(`Mission: ngoại lệ cuối trên Worker @${activeJob.name}: ${unhandled?.message || String(unhandled)}`)
          })
        }

        attachSettlement(job, activation)

        started.push({
          task_id: task.id,
          worker_name: job.name,
          mode: task.mode,
          cwd: targetCwd,
          branch: wtInfo?.branch ?? '(workspace)',
          model: poolTierModel(job.route),
          ...(job.route?.priority === undefined ? {} : { priority: job.route.priority }),
        })
      } catch (error) {
        rollbackTaskFields()
        if (job) {
          if (!job.finished) {
            finalizeTerminalRuntime(job, { reason: 'error', text: error?.message ?? '' }, 'stopped')
          } else if (job.state !== 'stopping-unconfirmed') {
            clearJobTimers(job)
            clearSettlement(job.childId)
            disposeRuntime(job.childId)
            untrackChild(job.runId)
          }
        } else if (lockAcquired && wtInfo?.worktreeTop) {
          await Promise.resolve(releaseLock(wtInfo.worktreeTop, { runId, worktreeRoot: wtRoot })).catch(ignore)
        }
        failed.push({
          task_id: task.id,
          error: error?.message || String(error),
        })
        if (started.length === 0 && toStart.length === 1) {
          releaseAllReservations()
          throw error
        }
      } finally {
        plan.dispatchingTasks.delete(task.id)
      }
    }

    if (started.length === 0 && failed.length > 0) {
      throw new Error(failed.map(f => `${f.task_id}: ${f.error}`).join('; '))
    }

    const summaryLines = [
      `Đã khởi chạy ${started.length} Worker song song (${started.map(s => `${s.task_id} → @${s.worker_name}`).join(', ')}).`,
      ...(failed.length ? [`Không khởi chạy được ${failed.length} task: ${failed.map(f => `${f.task_id} (${f.error})`).join('; ')}.`] : []),
      ...(deferred.length ? [`Các task chờ slot trống tiếp theo: ${deferred.join(', ')}.`] : []),
      'Khi các Worker hoàn thành, kết quả sẽ tự động được gộp và gửi về đánh thức phiên Lead. Hãy kết thúc lượt hiện tại để chờ báo cáo từ các Worker — KHÔNG chạy `sleep` hay vòng lặp polling chờ Worker.',
    ]
    return {
      started,
      failed,
      deferred_task_ids: deferred,
      running_count: plan.jobs.size,
      message: summaryLines.join('\n'),
    }
  }

  return { dispatchTasks }
}
