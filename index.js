import { randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import {
  ROLES,
  ensureMissionRoutes,
  formatRoute,
  inspectConfig,
  resolveDisplayNames,
  validateLiveConfig,
} from './models.js'
import { MAX_DISPATCH_PROMPT_CHARS, dispatchRole, makeSubagentName } from './dispatch.js'
import {
  computePoolAllocation,
  pickNextPoolTier,
  routeKey,
} from './pool.js'
import {
  acquireWorktreeLock,
  cleanupMissionWorktrees,
  ensureTaskWorktree,
  inspectGitRepo,
  inspectUnmergedWorktrees,
  releaseWorktreeLock,
  summarizeWorktreeState,
  validateWorktree,
} from './worktree.js'
import { importHostModule } from './schema.js'
import {
  INTEGRATION_TASK_STATUS,
  checkTaskScopeDiff,
  ensureIntegrationWorktree,
  inspectMissionIntegration,
  inspectUserTestingMutations,
  isCommitAncestor,
  mergeTaskBranch,
  resolveGitHead,
  resolveGitRev,
  restoreUserTestingWorktree,
  retireIntegrationWorktree,
  topologicalTaskOrder,
} from './integration.js'
import {
  DEFAULT_MILESTONE_ID,
  appendFixTasks,
  assertionSummary,
  computePlanHash,
  defaultValidationMilestoneId,
  evaluateFinalAcceptance,
  isMilestoneDispatchable,
  milestoneOf,
  milestoneProgress,
  normalizePlanContract,
  recordMilestoneValidation,
  requiredAssertionsFor,
  sanitizeWriteScopes,
  sortedMilestones,
  syncMilestoneStatuses,
  validateAssertionResults,
} from './contract.js'
import {
  VALIDATOR_OUTPUT_SCHEMA,
  appendValidationHistory,
  combineValidatorResults,
  isPassingValidatorVerdict,
  makeValidationHistoryEntry,
  parseStructuredValidatorResult,
  resolveValidatorRoutes,
  selectValidatorKinds,
} from './validation.js'
import { createMissionArtifacts } from './artifacts.js'
import {
  DEFAULT_MAX_VALIDATION_ROUNDS,
  MAX_HISTORY_ENTRIES,
  MAX_VALIDATION_HISTORY,
  createMissionStore,
  defaultStorageRoot,
  hydratePlan,
  serializePlan,
} from './state.js'
import { MAX_MISSION_TASKS, registerMissionTools } from './tools.js'
import {
  MAX_REPORT_FILE_BYTES,
  assertReportPathContained,
  checkGoalTool,
  checkPlanningTool,
  checkReadonlyTool,
  checkUserTestingTool,
} from './guard.js'

const llmHost = await importHostModule('@deepseek-ai/dsh-llm')
const sessionHost = await importHostModule('@deepseek-ai/dsh-session').catch(() => null)

export { Config } from './models.js'
export { VALIDATOR_OUTPUT_SCHEMA } from './validation.js'
export { computePlanHash, sanitizeWriteScopes } from './contract.js'
export const name = 'mission-pilot'
export const inject = ['commands']

export const MISSION_PROJECTION_KEY = 'mission'
export const MISSION_RECORD_TYPE = 'plugin:mission-pilot/state'
export const MISSION_GOAL_MAX_ROUNDS = 48

const APPROVE_LABEL = 'Duyệt & Chạy Mission'
const REVISE_LABEL = 'Chỉnh sửa kế hoạch'
const REVIEW_QUESTION_ID = 'mission-plan-review'
const ESCALATE_QUESTION_ID = 'mission-validation-escalation'
const SEAL_WITH_WARNING_LABEL = 'Chấp nhận & Đóng Mission (kèm cảnh báo)'
const EXTEND_VALIDATION_LABEL = 'Chạy thêm 1 vòng kiểm định'
const MAX_INLINE_REPORT_CHARS = 200_000
const SNAPSHOT_INLINE_THRESHOLD = 16_000
const DEFAULT_WAKE_BATCH_MS = 150
const MAX_SESSION_CACHE_ENTRIES = 500
const STALE_KEPT_WORKTREE_MS = 7 * 24 * 60 * 60 * 1000
const LAZY_GC_INTERVAL_MS = 12 * 60 * 60 * 1000
// Extra slack on top of `reviewTimeoutMs` before a still-set `inFlightReview`
// flag is treated as orphaned (the wait itself is aborted at the timeout).
const REVIEW_STALE_GRACE_MS = 60_000
const DEFAULT_REVIEW_TIMEOUT_MS = 1_800_000

const HELP = `Mission — điều phối tự động trên DSH WebUI (Lead · Worker · Validator)
/mission <mục tiêu> — khởi chạy luồng Mission trên WebUI: Lead khảo sát → hiện Thẻ Duyệt Kế Hoạch → chạy dàn Worker → kiểm định qua Validator độc lập → báo cáo nghiệm thu
/mission plan <mục tiêu> — dạng tường minh để khởi tạo Mission mới (dùng khi mục tiêu bắt đầu bằng từ khóa lệnh)
/mission — xem nhanh trạng thái Mission hiện tại, tiến độ các Task và cấu hình 3 vai trò model
/mission models — kiểm tra chi tiết cấu hình model Lead / Worker / Validator và giới hạn maxWorkers
/mission board — xem bảng Shared tasks của Agent Teams
/mission pause | resume — tạm dừng hoặc mở lại việc cấp phát Worker/Validator mới
/mission rescue — ngắt và giải phóng các Worker/Validator đang treo hoặc stopping-unconfirmed (giữ nguyên toàn bộ worktree)
/mission clear [--force] — đóng/xóa Mission hiện tại (dùng --force để cưỡng bức tách phiên khi có tác vụ stopping-unconfirmed, vẫn giữ nguyên worktree)
/mission worktrees — liệt kê các worktree tạm đang được giữ lại (kept) và cảnh báo bản cũ >7 ngày
/mission gc [--prune-kept] — dọn trạng thái Mission đã hết hạn TTL (thêm --prune-kept để dọn các worktree kept cũ >7 ngày đã sạch/hợp nhất)`

const ok = text => ({ kind: 'success', text })
const err = text => ({ kind: 'error', text })
const ignore = () => {}
const token = () => randomBytes(8).toString('hex')
const usage = text => err(`${text}\nDùng /mission help để xem hướng dẫn.`)

// Allow ZWJ (\u200D) & variation selectors for emojis, strip BOM (\uFEFF),
// while still blocking C0/C1 controls and BiDi override/isolate controls.
const CONTROL_OR_BIDI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u

export function printable(s) {
  if (typeof s !== 'string') return false
  const stripped = s.replace(/\ufeff/gu, '')
  return !CONTROL_OR_BIDI_RE.test(stripped)
}

function stripBom(s) {
  return String(s ?? '').replace(/\ufeff/gu, '')
}

const ROUTE_FAILURE_RE = /route|model|provider|effort|adapter|resolveCallConfig|NO_ADAPTER|UNSUPPORTED_REASONING_EFFORT|không nhất quán|không khả dụng/iu
const NON_ROUTE_FAILURE_RE = /worktree|thư mục|\bgit\b|DUPLICATE_AGENT_NAME|abort|hủy|tạm dừng|đã đóng|chỉ cấp việc từ phiên gốc|không còn hoạt động|Agent Teams|autoEnableTeams/iu

/**
 * Distinguish a route/model/provider rejection (safe to fail over to another
 * pool tier) from worktree, abort, gate, duplicate-name, or policy failures
 * (must surface or be handled by the caller unchanged).
 */
function isRouteSelectionFailure(error) {
  if (!error) return false
  if (error.code === 'ABORT_ERR' || error.name === 'AbortError') return false
  if (['NO_ADAPTER', 'UNSUPPORTED_REASONING_EFFORT', 'INVALID_MODEL', 'MODEL_NOT_FOUND', 'MODEL_UNAVAILABLE'].includes(error.code)) {
    return true
  }
  const message = String(error.message ?? '')
  if (!message || NON_ROUTE_FAILURE_RE.test(message)) return false
  return ROUTE_FAILURE_RE.test(message)
}

function poolTierModel(tier) {
  if (!tier?.provider || !tier?.model) return 'chưa cấu hình'
  return `${tier.provider}/${tier.model}${tier.reasoningEffort ? `@${tier.reasoningEffort}` : ''}`
}

function tierRoute(tier) {
  return {
    provider: tier.provider,
    model: tier.model,
    ...(tier.reasoningEffort === undefined ? {} : { reasoningEffort: tier.reasoningEffort }),
  }
}

/** `#1 provider/model ×3 · #2 …` preview used in plan review, models and status. */
function poolDistributionLabel(pool = [], slots = 0, mode = 'weighted') {
  const counts = computePoolAllocation(pool, slots, mode)
  const parts = []
  pool.forEach((tier, index) => {
    if (counts[index] <= 0) return
    parts.push(`#${tier.priority ?? index + 1} ${poolTierModel(tier)} ×${counts[index]}`)
  })
  return parts.length ? parts.join(' · ') : 'không có Worker khả dụng'
}

function markPoolTierDegraded(ctx, plan, tier, error, at = Date.now()) {
  const key = routeKey(tier)
  if (!key) return
  if (!isPlainObject(plan.poolDegraded)) plan.poolDegraded = {}
  if (plan.poolDegraded[key]) return
  plan.poolDegraded[key] = {
    priority: tier.priority ?? null,
    route: key,
    reason: error?.message ? String(error.message) : String(error),
    at,
  }
  ctx.logger?.warn?.(
    `Mission: Worker Pool #${tier.priority ?? '?'} (${key}) bị đánh dấu degraded cho Mission này: ${plan.poolDegraded[key].reason}`,
  )
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Backward-compatible milestone hydration for in-memory plans created before
 * Wave C (or by tests) that only carry tasks.
 */
function ensureLegacyMilestones(plan) {
  if (!plan || !Array.isArray(plan.tasks)) return plan
  if (!Array.isArray(plan.milestones)) plan.milestones = []
  if (plan.milestones.length === 0 && plan.tasks.length > 0) {
    plan.milestones = [{ id: DEFAULT_MILESTONE_ID, title: 'Default Milestone', description: '', order: 0, status: 'active' }]
  }
  for (const task of plan.tasks) {
    if (!task.milestoneId) task.milestoneId = DEFAULT_MILESTONE_ID
    if (!Array.isArray(task.assertionIds)) task.assertionIds = []
    if (!task.origin) task.origin = 'plan'
    if (!Array.isArray(task.fixForAssertions)) task.fixForAssertions = []
  }
  if (plan.milestones.length > 0) syncMilestoneStatuses(plan)
  return plan
}

function boundedSetAdd(set, key, maxEntries = MAX_SESSION_CACHE_ENTRIES) {
  if (set.has(key)) set.delete(key)
  set.add(key)
  while (set.size > maxEntries) {
    const oldest = set.values().next().value
    set.delete(oldest)
  }
}

function phaseLabel(plan) {
  if (!plan) return 'chưa khởi tạo'
  if (plan.paused) return `tạm dừng (${plan.phase})`
  switch (plan.phase) {
    case 'planning': return 'đang khảo sát & lập kế hoạch'
    case 'executing': return 'đã duyệt — đang thực thi'
    case 'validating': return 'đang kiểm định độc lập (Validator)'
    case 'completed': return plan.sealedWithWarning ? 'đã nghiệm thu hoàn tất (có cảnh báo)' : 'đã nghiệm thu hoàn tất (PASS)'
    default: return String(plan.phase)
  }
}

function formatGoalObjective(plan) {
  const raw = String(plan?.title || plan?.objective || '').replace(/\s+/gu, ' ').trim()
  if (!raw) return '[Mission]'
  const clipped = raw.length > 140 ? `${raw.slice(0, 137)}…` : raw
  return `[Mission] ${clipped}`
}

function stripGoalPrefix(text) {
  return String(text ?? '').replace(/^\[Mission(?:\s+[^\]]+)?\]\s*/iu, '').trim()
}

function isPassingVerdict(verdict) {
  return verdict === 'PASS' || verdict === 'PASS_WITH_NOTES'
}

function clipText(text, maxChars) {
  const s = String(text ?? '')
  if (s.length <= maxChars) return s
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`
}

function boundNoticeSummary(summary) {
  const s = String(summary ?? '').replace(/\s+/gu, ' ').trim() || 'DSH Mission update'
  return s.length <= 120 ? s : `${s.slice(0, 119)}…`
}

function escapeMarkdownCell(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, ' ')
    .replaceAll('\r', ' ')
    .replaceAll('|', '\\|')
}

function kickoffMessageText(objective) {
  return [
    '[DSH Mission] Mục tiêu mới từ người dùng:',
    objective,
    '',
    'Hãy khảo sát nhanh hiện trạng liên quan bằng công cụ đọc, chia thành các task hợp lý (`mode: "readonly"` cho tác vụ chỉ đọc/đánh giá; `mode: "worktree"` cho tác vụ sửa code trong Git), rồi gọi ngay công cụ `mission_propose_plan` để hiển thị Thẻ Duyệt Kế Hoạch trên WebUI cho người dùng bấm duyệt.',
  ].join('\n')
}

/**
 * Create a plugin-sourced user-role message that NEVER carries `{ kind: 'user' }`,
 * preventing Goal authority spoofing (`dsh-tool-goal/src/authority.ts`).
 */
function createMissionMessage(text, summary, attachments = []) {
  if (typeof llmHost?.createUserMessage !== 'function') {
    throw new Error('Mission: Host không cung cấp createUserMessage.')
  }
  return llmHost.createUserMessage({
    content: [...attachments, { type: 'text', text }],
    source: {
      kind: 'mission-pilot',
      form: 'notice',
      summary: boundNoticeSummary(summary),
    },
  })
}

function buildPlanReviewMarkdown({ title, objective, summary, tasks, milestones = [], validationContract = [], live, displayNames }) {
  const initialReady = tasks.filter(t => t.blockedBy.length === 0).length
  const firstWave = Math.min(initialReady, live.maxWorkers)
  const lines = [
    `# ${title}`,
    '',
    `**Mục tiêu:** ${objective}`,
    '',
    '### Cấu hình thực thi Mission',
    `- **Lead:** \`${formatRoute(live.lead, displayNames)}\``,
    ...(live.workerPoolConfigured
      ? [
        `- **Worker Pool:** chế độ \`${live.workerPoolMode}\` — tối đa ${live.maxWorkers} worker song song`,
        ...live.workerPool.map(tier =>
          `  - #${tier.priority} \`${formatRoute(tier, displayNames)}\` — weight ${tier.weight}`),
        ...(live.workerPoolWarnings ?? []).map(w => `  - ⚠️ #${w.priority} \`${w.route}\` không khả dụng: ${w.error}`),
        `- **Phân bổ dự kiến (${firstWave} worker):** ${poolDistributionLabel(live.workerPool, firstWave, live.workerPoolMode)}`,
      ]
      : [
        `- **Worker:** \`${formatRoute(live.worker, displayNames)}\` *(tối đa ${live.maxWorkers} worker song song)*`,
        `- **Dự kiến chạy đợt đầu:** ${firstWave} / trần tối đa ${live.maxWorkers} worker`,
      ]),
    `- **Validator:** \`${formatRoute(live.validator, displayNames)}\` *(kiểm định độc lập)*`,
    `- **Chế độ kiểm định:** \`${live.validatorMode ?? 'dual'}\``
      + (live.validatorMode === 'single'
        ? ' *(chỉ Scrutiny)*'
        : ` — Scrutiny: \`${formatRoute(live.scrutinyValidator ?? live.validator, displayNames)}\`; User Testing: \`${formatRoute(live.userTestingValidator ?? live.validator, displayNames)}\``),
    ...(live.validatorSameAsWorker
      ? ['- ⚠️ Validator đang dùng cùng model với một bậc Worker Pool; nên đổi để giảm thiên lệch tự đánh giá.']
      : []),
    '',
    '### Tóm tắt khảo sát & chiến lược',
    summary,
    '',
  ]
  if (milestones.length > 0 && !(milestones.length === 1 && milestones[0].id === DEFAULT_MILESTONE_ID)) {
    lines.push('### Milestones', '| ID | Tiêu đề | Mô tả |', '|---|---|---|')
    for (const milestone of milestones) {
      lines.push(`| \`${escapeMarkdownCell(milestone.id)}\` | ${escapeMarkdownCell(milestone.title)} | ${escapeMarkdownCell(milestone.description ?? '')} |`)
    }
    lines.push('')
  }
  if (validationContract.length > 0) {
    lines.push('### Validation Contract (assertions)', '| ID | Milestone | Verifier | Bắt buộc | Hành vi |', '|---|---|---|---|---|')
    for (const assertion of validationContract) {
      lines.push(
        `| \`${escapeMarkdownCell(assertion.id)}\` | \`${escapeMarkdownCell(assertion.milestoneId)}\` | ${assertion.verifier} | `
        + `${assertion.required !== false ? 'có' : 'không'} | ${escapeMarkdownCell(assertion.description)} |`,
      )
    }
    lines.push('')
  }
  lines.push(
    '### Danh sách gói công việc (Tasks)',
    '| ID | Milestone | Công việc | Chế độ | Phụ thuộc | Phạm vi sửa file |',
    '|---|---|---|---|---|---|',
  )
  for (const t of tasks) {
    const modeLabel = t.mode === 'readonly' ? 'Chỉ đọc (`readonly`)' : 'Git Worktree (`worktree`)'
    const deps = t.blockedBy.length ? t.blockedBy.map(d => `\`${escapeMarkdownCell(d)}\``).join(', ') : '—'
    const scopes = t.writeScopes.length ? t.writeScopes.map(s => `\`${escapeMarkdownCell(s)}\``).join(', ') : '—'
    lines.push(`| \`${escapeMarkdownCell(t.id)}\` | \`${escapeMarkdownCell(t.milestoneId ?? DEFAULT_MILESTONE_ID)}\` | ${escapeMarkdownCell(t.subject)} | ${modeLabel} | ${deps} | ${scopes} |`)
  }
  lines.push('', '### Chi tiết tiêu chí nghiệm thu từng Task')
  for (const t of tasks) {
    lines.push(`#### \`${t.id}\` — ${t.subject}`, t.description, '')
  }
  return lines.join('\n')
}

function buildWorkerPrompt(plan, task, wtInfo, retryNotes) {
  const modeGuidance = task.mode === 'readonly'
    ? [
      'CHẾ ĐỘ CHỈ ĐỌC (READ-ONLY WORKER):',
      '- Chỉ đọc mã nguồn, tài liệu, cấu hình hoặc chạy lệnh kiểm tra không làm thay đổi tệp của dự án.',
      '- TUYỆT ĐỐI KHÔNG tạo, sửa hoặc xóa tệp dự án (hệ thống chặn tự động các công cụ sửa tệp).',
      '- Mọi nhận định phải kèm dẫn chứng cụ thể (đường dẫn tệp, dòng mã, kết quả kiểm tra thực tế).',
    ].join('\n')
    : [
      'CHẾ ĐỘ WORKTREE CÔ LẬP (ISOLATED GIT WORKTREE WORKER):',
      `- Bạn đang làm việc trên worktree cô lập tại "${wtInfo?.cwd}" (nhánh Git: "${wtInfo?.branch}").`,
      `- Phạm vi tệp được giao sửa đổi: ${task.writeScopes.length ? task.writeScopes.join(', ') : 'theo yêu cầu của task'}.`,
      '- Chỉ thực hiện đúng phạm vi của task này; không sửa lan sang phần việc của task khác, không merge sang nhánh chính.',
      '- Sau khi hoàn tất và chạy kiểm thử liên quan, hãy commit gọn gàng trên nhánh hiện tại (nếu có sửa tệp) và báo cáo rõ commit SHA, danh sách tệp đã đổi, kết quả kiểm thử và rủi ro còn lại.',
    ].join('\n')

  const prompt = [
    `Bạn là Mission Worker thực hiện task "${task.id}" — ${task.subject}.`,
    'Không gọi subagent con, không đổi cấu hình hệ thống DSH.',
    'KHÔNG gửi tin nhắn tiến độ giữa chừng cho Lead (không dùng send_message để báo trạng thái tạm); chỉ trả một báo cáo kết quả hoàn chỉnh duy nhất khi kết thúc lượt.',
    '',
    modeGuidance,
    '',
    'Bối cảnh mục tiêu chung của Mission (chỉ để hiểu ngữ cảnh, không tự mở rộng phạm vi):',
    clipText(plan.objective, 6_000),
    '',
    `Nhiệm vụ được giao (${task.id} — ${task.subject}):`,
    clipText(task.description, 12_000),
    ...(retryNotes ? ['', 'Yêu cầu bổ sung / chỉnh sửa từ lần kiểm định trước:', clipText(String(retryNotes).trim(), 8_000)] : []),
  ].join('\n')
  return prompt.length <= MAX_DISPATCH_PROMPT_CHARS ? prompt : clipText(prompt, MAX_DISPATCH_PROMPT_CHARS)
}

function buildValidatorPrompt(
  plan,
  { inlineReport = '', snapshotPath = null, sourceReportPath = '', fileExcerpt = '', unmergedWorktrees = [], integration = null },
  focusAreas,
) {
  const MAX_TASK_DESC_CHARS = 1_200
  const MAX_TASKS_BLOCK_CHARS = 14_000
  const taskEntries = (plan.tasks ?? []).map(t => {
    const gitLine = t.gitSummary?.branch
      ? ` | branch: ${t.gitSummary.branch}${t.gitSummary.commits?.length ? ` (${t.gitSummary.commits.length} commit)` : ''}`
      : ''
    return `- [${t.id}] (${t.mode}${gitLine}) ${t.subject}\n  Tiêu chí: ${clipText(t.description, MAX_TASK_DESC_CHARS)}`
  })
  let taskLines = taskEntries.join('\n')
  if (taskLines.length > MAX_TASKS_BLOCK_CHARS) {
    taskLines = `${taskLines.slice(0, MAX_TASKS_BLOCK_CHARS - 80)}\n… (đã rút gọn danh sách tiêu chí để giữ trong giới hạn prompt)`
  }

  const focusBlock = Array.isArray(focusAreas) && focusAreas.length > 0
    ? ['', 'Các trọng tâm cần kiểm tra kỹ:', ...focusAreas.slice(0, 20).map(item => `- ${clipText(String(item ?? '').trim(), 600)}`)].join('\n')
    : ''

  // Never fall back to mutable sourceReportPath (BUG-P0-02): only cite the immutable snapshot.
  const snapshotBlock = snapshotPath
    ? [
      '',
      `BẢN CHỤP BÁO CÁO ỨNG VIÊN BẤT BIẾN (FROZEN SNAPSHOT): ${snapshotPath}`,
      ...(sourceReportPath && sourceReportPath !== snapshotPath
        ? [`(Bản chụp cố định tạo từ nguồn "${sourceReportPath}" — CHỈ đọc và đối chiếu tệp snapshot bất biến ở trên để tránh lệch dữ liệu nếu bản gốc thay đổi.)`]
        : ['(Hãy dùng công cụ read đọc toàn bộ tệp snapshot bất biến trên để kiểm định chi tiết.)']),
    ].join('\n')
    : ''

  const unmergedBlock = Array.isArray(unmergedWorktrees) && unmergedWorktrees.length > 0
    ? [
      '',
      'CẢNH BÁO — CÁC NHÁNH WORKTREE CHƯA GỘP VÀO HEAD CỦA LEAD (allow_unmerged=true):',
      '| Task | Nhánh | HEAD SHA | Worktree | Lý do |',
      '|---|---|---|---|---|',
      ...unmergedWorktrees.map(item =>
        `| \`${escapeMarkdownCell(item.taskId)}\` | \`${escapeMarkdownCell(item.branch ?? '—')}\` | \`${escapeMarkdownCell(item.headSha ? item.headSha.slice(0, 12) : '—')}\` | \`${escapeMarkdownCell(item.worktreePath)}\` | ${escapeMarkdownCell(item.reason)} |`),
    ].join('\n')
    : ''

  const integrationBlock = integration
    ? [
      '',
      'MÃ NGUỒN ĐANG ĐƯỢC KIỂM ĐỊNH TRÊN MISSION INTEGRATION WORKTREE:',
      `- Nhánh tích hợp: \`${integration.branch}\``,
      `- HEAD tích hợp đã bind với lần kiểm định này: \`${integration.headSha}\``,
      `- Worktree: \`${integration.worktreePath}\``,
      '- Workspace hiện tại của bạn là integration worktree đã gộp (host-side) toàn bộ task worktree hoàn tất. Hãy đối chiếu git log/diff trên chính worktree này; checkout của Lead không bị thay đổi.',
    ].join('\n')
    : ''

  const header = [
    'Bạn là Mission Validator độc lập (cổng kiểm định chất lượng cuối cùng của DSH Mission).',
    '',
    'NGUYÊN TẮC BẮT BUỘC:',
    '1. TUYỆT ĐỐI KHÔNG sửa đổi, tạo mới hay xóa tệp mã nguồn của dự án (công cụ ghi/sửa bị chặn tự động).',
    '2. KHÔNG gửi tin nhắn tiến độ giữa chừng cho Lead (không dùng send_message để báo tạm); chỉ trả MỘT biên bản kiểm định hoàn chỉnh duy nhất khi kết thúc lượt.',
    '3. Tự mình đối chiếu trực tiếp mã nguồn, git diff/log, test hoặc bằng chứng thực tế trong workspace đối với từng tiêu chí nghiệm thu — không tin mù quáng vào lời tóm tắt của Worker/Lead.',
    '4. Phân biệt rõ lỗi nghiêm trọng (blocker: sai sự thật/bằng chứng, thiếu tiêu chí cốt lõi, lỗi logic) với lưu ý diễn đạt nhỏ (minor note).',
    '5. Trả kết quả theo đúng JSON Schema có cấu trúc (trường verdict nhận một trong ba giá trị "PASS", "PASS_WITH_NOTES", "RETRY" kèm summary, blockers, notes). Nếu môi trường trả về dạng văn bản thuần, dòng cuối cùng duy nhất của biên bản phải viết từ khóa MISSION_VERDICT theo sau là dấu hai chấm, một khoảng trắng và đúng một mã kết luận ("PASS", "PASS_WITH_NOTES" hoặc "RETRY"), không lặp lại từ khóa đó ở thân bài.',
    '   - PASS: đạt toàn bộ mục tiêu và tiêu chí nghiệm thu có bằng chứng xác thực, không còn lỗi đáng kể.',
    '   - PASS_WITH_NOTES: đã đạt toàn bộ tiêu chí cốt lõi và bằng chứng xác thực; chỉ còn lưu ý/chỉnh sửa diễn đạt rất nhỏ không cần mở thêm vòng kiểm định mới (ghi rõ các lưu ý để Lead phản ánh vào báo cáo cuối).',
    '   - RETRY: còn lỗi nghiêm trọng (blocker), sai lệch số liệu/bằng chứng hoặc thiếu tiêu chí bắt buộc; liệt kê ngắn gọn, cụ thể các blocker cần khắc phục.',
    '',
    `Mục tiêu gốc của Mission:\n${clipText(plan.objective, 6_000)}`,
    '',
    `Danh sách Task & Tiêu chí nghiệm thu:\n${taskLines || '(trống)'}`,
    focusBlock,
    unmergedBlock,
    integrationBlock,
    snapshotBlock,
  ].filter(Boolean).join('\n')

  const bodyLabel = inlineReport
    ? '\n\nBáo cáo tổng hợp / tóm tắt ứng viên từ Lead:\n'
    : (fileExcerpt ? '\n\nTrích đoạn mở đầu của tệp báo cáo ứng viên:\n' : '')
  const rawBody = inlineReport || fileExcerpt
  if (!rawBody) {
    return header.length <= MAX_DISPATCH_PROMPT_CHARS ? header : clipText(header, MAX_DISPATCH_PROMPT_CHARS)
  }

  const remaining = MAX_DISPATCH_PROMPT_CHARS - header.length - bodyLabel.length - 220
  if (remaining <= 0) {
    return clipText(header, MAX_DISPATCH_PROMPT_CHARS)
  }
  const clippedBody = rawBody.length > remaining
    ? `${rawBody.slice(0, remaining)}\n\n… [đã rút gọn phần trích inline; hãy đọc đầy đủ tại ${snapshotPath || 'nội dung trên'}]`
    : rawBody

  const full = `${header}${bodyLabel}${clippedBody}`
  return full.length <= MAX_DISPATCH_PROMPT_CHARS ? full : clipText(full, MAX_DISPATCH_PROMPT_CHARS)
}

function buildEscalationMarkdown({ plan, summary }) {
  const verdict = plan.lastValidation?.verdict ?? 'CHƯA ĐẠT'
  const validatorName = plan.lastValidation?.validatorName ?? 'Validator'
  const lastNotes = clipText(plan.lastValidation?.summary || '(không có trích đoạn)', 2_500)
  const roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? 0
  const attemptsRun = plan.attemptsRun ?? roundsUsed
  return [
    `# Mission đã dùng hết ngân sách kiểm định (${attemptsRun}/${plan.maxValidationRounds} lượt, ${roundsUsed} vòng có verdict)`,
    '',
    `**Mục tiêu:** ${plan.title || plan.objective}`,
    `**Trạng thái kiểm định gần nhất (@${validatorName}):** \`${verdict}\``,
    '',
    '### Trích biên bản Validator gần nhất',
    lastNotes,
    '',
    '### Tóm tắt đề xuất đóng của Lead',
    clipText(summary || '(trống)', 2_000),
    '',
    'Anh muốn đóng (seal) Mission ngay kèm cảnh báo kiểm định, hay cấp thêm 1 vòng kiểm định nữa?',
  ].join('\n')
}

function summarize(result) {
  const reason = ['completed', 'error', 'cancelled', 'aborted', 'max-tokens', 'refusal', 'interrupted', 'timeout']
    .includes(result?.stopReason)
    ? result.stopReason
    : 'unknown'
  let fullText = ''
  for (const b of Array.isArray(result?.output) ? result.output : []) {
    if (b?.type !== 'text' || typeof b.text !== 'string') continue
    fullText += (fullText ? '\n' : '') + b.text
  }
  const clipped = fullText.slice(0, 2000).replace(/[\p{Cc}\p{Cf}]/gu, c => (c === '\n' ? c : ' '))
    + (fullText.length > 2000 ? '…' : '')
  return { reason, text: clipped, fullText }
}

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

function extractValidatorOutcome(res) {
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
      knowledgeNotes: [],
    }
  }
  const structured = parseStructuredValidatorResult(res?.structured)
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

function withTimeout(promise, ms) {
  let timer
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms)
    timer.unref?.()
    Promise.resolve(promise).then(
      value => {
        clearTimeout(timer)
        resolve({ timedOut: false, value })
      },
      error => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function parseMissionProjectionView(value) {
  if (value === null) return null
  if (!isPlainObject(value)) throw new Error('mission projection must be null or an object')
  if (typeof value.id !== 'string' || !value.id) throw new Error('mission projection id must be a non-empty string')
  if (typeof value.phase !== 'string') throw new Error('mission projection phase must be a string')
  if (typeof value.paused !== 'boolean') throw new Error('mission projection paused must be a boolean')
  if (typeof value.approved !== 'boolean') throw new Error('mission projection approved must be a boolean')
  if (!Number.isInteger(value.maxWorkers)) throw new Error('mission projection maxWorkers must be an integer')
  if (!Number.isInteger(value.runningWorkers)) throw new Error('mission projection runningWorkers must be an integer')
  if (!Number.isInteger(value.runningValidators)) throw new Error('mission projection runningValidators must be an integer')
  if (!Number.isInteger(value.stoppingUnconfirmed)) throw new Error('mission projection stoppingUnconfirmed must be an integer')
  if (!Number.isInteger(value.roundsUsed)) throw new Error('mission projection roundsUsed must be an integer')
  if (!Number.isInteger(value.attemptsRun)) throw new Error('mission projection attemptsRun must be an integer')
  if (!Number.isInteger(value.maxValidationRounds)) throw new Error('mission projection maxValidationRounds must be an integer')
  if (!Array.isArray(value.tasks)) throw new Error('mission projection tasks must be an array')
  if (!Number.isInteger(value.keptWorktreesCount)) throw new Error('mission projection keptWorktreesCount must be an integer')
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) {
    throw new Error('mission projection updatedAt must be a finite number')
  }
  return value
}

const missionProjectionSchema = Object.freeze({ parse: parseMissionProjectionView })

/**
 * Server-side DSH Session Projection definition for Mission state (`OPT-07`).
 * Folds `plugin:mission-pilot/state` ignorable whole-value plugin records.
 */
export const missionProjectionDefinition = Object.freeze({
  key: MISSION_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: missionProjectionSchema,
  init: () => null,
  apply(state, event) {
    if (!event || event.type !== MISSION_RECORD_TYPE) return state
    return event.data === undefined ? null : event.data
  },
  wire: Object.freeze({
    viewSchema: missionProjectionSchema,
    view: state => state,
    summary: true,
  }),
})

function jobCountsOf(plan) {
  let runningWorkers = 0
  let runningValidators = 0
  let stoppingUnconfirmed = 0
  for (const job of plan?.jobs ?? []) {
    if (job.state === 'stopping-unconfirmed') {
      stoppingUnconfirmed++
    } else if (job.role === 'validator') {
      runningValidators++
    } else {
      runningWorkers++
    }
  }
  return { runningWorkers, runningValidators, stoppingUnconfirmed }
}

/**
 * Each mount owns its gates, per-root Mission state (backed by session storage across HMR),
 * per-session serialization mutex, monotonic generation guard, and exact activation handles.
 */
export function createController(
  ctx,
  config,
  {
    dispatch = dispatchRole,
    worktree = validateWorktree,
    ensureWorktree = ensureTaskWorktree,
    acquireLock = acquireWorktreeLock,
    releaseLock = releaseWorktreeLock,
    stateDir = undefined,
    maxValidationRounds = DEFAULT_MAX_VALIDATION_ROUNDS,
    wakeBatchMs = DEFAULT_WAKE_BATCH_MS,
    now = Date.now,
  } = {},
) {
  let closed = false
  let lastGcAt = -Infinity
  const defaultMaxValidationRounds = Number.isInteger(maxValidationRounds) && maxValidationRounds >= 1
    ? maxValidationRounds
    : DEFAULT_MAX_VALIDATION_ROUNDS
  const resolvedWakeBatchMs = Number.isSafeInteger(wakeBatchMs) && wakeBatchMs >= 0
    ? wakeBatchMs
    : DEFAULT_WAKE_BATCH_MS
  const resolvedStateDir = stateDir !== undefined
    ? stateDir
    : (typeof ctx?.effect === 'function' ? defaultStorageRoot(ctx) : null)
  const store = createMissionStore(resolvedStateDir, { logger: ctx?.logger, now })
  const artifactsBySession = new Map()

  function artifactsFor(sessionId) {
    if (!store.stateDir || !sessionId) return null
    let artifacts = artifactsBySession.get(sessionId)
    if (!artifacts) {
      artifacts = createMissionArtifacts({ stateDir: store.stateDir, sessionId, now, logger: ctx?.logger })
      artifactsBySession.set(sessionId, artifacts)
    }
    return artifacts
  }

  /** Best-effort artifact sync; never allowed to break orchestration. */
  function syncMissionArtifacts(agent, plan, kind = 'plan') {
    try {
      const artifacts = artifactsFor(agent?.session?.id)
      if (!artifacts || !plan) return
      plan.artifactsDir = artifacts.dir
      if (kind === 'validation') artifacts.syncValidation(plan)
      else artifacts.syncPlan(plan)
    } catch (error) {
      ctx.logger?.warn?.(`Mission: đồng bộ mission artifacts thất bại: ${error?.message || String(error)}`)
    }
  }

  function removeSessionArtifacts(sessionId) {
    const artifacts = artifactsBySession.get(sessionId)
    if (artifacts) {
      artifacts.remove()
      artifactsBySession.delete(sessionId)
    }
  }

  const plans = new Map() // Keyed by exact live root Agent instance.
  const sessionGenerations = new Map() // sessionId -> monotonic integer generation.
  const sessionLocks = new Map() // sessionId -> mutex tail Promise.
  const planningInFlight = new Set() // sessionId currently inside beginPlanning.
  const clearedSessions = new Set()
  const missingSessions = new Set() // Negative cache ONLY for status === 'missing'.
  const unsupportedVersionSessions = new Set() // Refuses overwrite when newer schema on disk.
  const syncingGoals = new Set() // Re-entrancy guard for Mission <-> DSH GoalService sync.
  const leases = new Map() // Exclusive worktree path -> running job.
  const draining = new Set()
  const readonlyChildren = new Map() // runId -> { childId, name, role, allowedRoots }
  let guardInstalled = false
  const pendingWakes = new Map() // agent -> { events: [], timer }
  const latestViews = new Map() // sessionId -> MissionWireView | null

  const rootIsLive = agent => !closed && !!agent?.session?.id &&
    ctx.get('agents')?.get(agent.session.id) === agent && ctx.get('subagents')?.rootOf(agent) === agent
  const cwdOf = agent => ctx.get('workingDirectory')?.get(agent.session)

  const getSessionGeneration = sessionId => sessionGenerations.get(sessionId) ?? 0
  const bumpSessionGeneration = sessionId => {
    const next = getSessionGeneration(sessionId) + 1
    sessionGenerations.set(sessionId, next)
    return next
  }

  function safeConfigSnapshot() {
    try {
      return inspectConfig(config)
    } catch {
      return {
        workerPool: [],
        workerPoolMode: 'weighted',
        maxWorkers: 2,
        workerTimeoutMs: 1_200_000,
        validatorTimeoutMs: 600_000,
        reviewTimeoutMs: DEFAULT_REVIEW_TIMEOUT_MS,
        disposeGraceMs: 15_000,
        autoEnableTeams: true,
        stateTtlDays: 14,
        validatorMode: 'dual',
        scrutinyValidator: {},
        userTestingValidator: {},
      }
    }
  }

  function resolveWorktreeRoot(agent) {
    if (store.worktreeRoot) return store.worktreeRoot
    const rootCwd = agent ? cwdOf(agent) : null
    if (typeof rootCwd === 'string' && isAbsolute(rootCwd)) {
      return `${rootCwd}.mission-worktrees`
    }
    return null
  }

  function maybeRunLazyGc() {
    if (!store.stateDir) return
    const current = now()
    if (current - lastGcAt < LAZY_GC_INTERVAL_MS) return
    const { stateTtlDays } = safeConfigSnapshot()
    if (!stateTtlDays || stateTtlDays <= 0) return
    lastGcAt = current
    try {
      store.pruneExpiredState({ stateTtlDays, now })
    } catch (error) {
      ctx.logger?.warn?.(`Mission GC: lỗi khi dọn trạng thái hết hạn: ${error?.message || String(error)}`)
    }
  }

  async function withPlanLock(sessionId, fn) {
    if (!sessionId) return fn()
    const prev = sessionLocks.get(sessionId) ?? Promise.resolve()
    let release
    const gate = new Promise(resolve => { release = resolve })
    const tail = prev.then(() => gate, () => gate)
    sessionLocks.set(sessionId, tail)
    await prev.catch(ignore)
    try {
      return await fn()
    } finally {
      release()
      if (sessionLocks.get(sessionId) === tail) sessionLocks.delete(sessionId)
    }
  }

  function ensureRuntimeFields(plan, sessionId) {
    if (!(plan.jobs instanceof Set)) plan.jobs = new Set()
    if (!(plan.dispatchingTasks instanceof Set)) plan.dispatchingTasks = new Set()
    if (!(plan.protectedPaths instanceof Set)) plan.protectedPaths = new Set()
    if (!Array.isArray(plan.activeJobs)) plan.activeJobs = []
    if (!Array.isArray(plan.keptWorktrees)) plan.keptWorktrees = []
    if (!Array.isArray(plan.history)) plan.history = []
    if (!isPlainObject(plan.worktrees)) plan.worktrees = {}
    if (!isPlainObject(plan.poolDegraded)) plan.poolDegraded = {}
    if (!Number.isInteger(plan.roundsUsed)) plan.roundsUsed = Number.isInteger(plan.validationAttempts) ? plan.validationAttempts : 0
    if (!Number.isInteger(plan.attemptsRun)) plan.attemptsRun = Number.isInteger(plan.validationAttempts) ? plan.validationAttempts : 0
    if (!Number.isInteger(plan.validationAttempts)) plan.validationAttempts = plan.roundsUsed
    if (plan.generation === undefined) plan.generation = getSessionGeneration(sessionId)
    if (plan.inFlightReview === undefined) plan.inFlightReview = false
    if (plan.completing === undefined) plan.completing = false
    if (plan.validatingStarting === undefined) plan.validatingStarting = false
    if (plan.blockedReason === undefined) plan.blockedReason = null
    if (plan.planHash === undefined) plan.planHash = null
    if (plan.approvedAt === undefined) plan.approvedAt = null
    if (plan.integration === undefined) plan.integration = null
    if (plan.validatedHeadSha === undefined) plan.validatedHeadSha = null
    if (plan.validatedPlanHash === undefined) plan.validatedPlanHash = null
    if (!Number.isInteger(plan.planVersion) || plan.planVersion < 0) plan.planVersion = 0
    if (plan.pendingReapproval === undefined) plan.pendingReapproval = false
    if (plan.lastValidationDiagnostic === undefined) plan.lastValidationDiagnostic = false
    if (!Array.isArray(plan.milestones)) plan.milestones = []
    if (!Array.isArray(plan.validationContract)) plan.validationContract = []
    if (!isPlainObject(plan.milestoneValidations)) plan.milestoneValidations = {}
    if (!Array.isArray(plan.validationHistory)) plan.validationHistory = []
    if (plan.scrutinyValidation === undefined) plan.scrutinyValidation = null
    if (plan.userTestingValidation === undefined) plan.userTestingValidation = null
    if (plan.artifactsDir === undefined) plan.artifactsDir = null
    if (plan.validationMode === undefined) plan.validationMode = 'dual'
    // Backward compatibility: pre-Wave-C snapshots have tasks but no milestones.
    if (plan.milestones.length === 0 && plan.tasks.length > 0) {
      plan.milestones = [{ id: DEFAULT_MILESTONE_ID, title: 'Default Milestone', description: '', order: 0, status: 'active' }]
    }
    for (const task of plan.tasks) {
      if (!task.milestoneId) task.milestoneId = DEFAULT_MILESTONE_ID
      if (!Array.isArray(task.assertionIds)) task.assertionIds = []
      if (!task.origin) task.origin = 'plan'
      if (!Array.isArray(task.fixForAssertions)) task.fixForAssertions = []
    }
    if (plan.milestones.length > 0) syncMilestoneStatuses(plan)
    return plan
  }

  function buildMissionWireView(plan) {
    if (!plan) return null
    ensureLegacyMilestones(plan)
    const cfg = safeConfigSnapshot()
    const { runningWorkers, runningValidators, stoppingUnconfirmed } = jobCountsOf(plan)
    return {
      id: plan.id,
      title: plan.title ?? null,
      objective: plan.objective,
      phase: plan.phase,
      paused: Boolean(plan.paused),
      approved: Boolean(plan.approved),
      maxWorkers: cfg.maxWorkers,
      runningWorkers,
      runningValidators,
      stoppingUnconfirmed,
      roundsUsed: plan.roundsUsed ?? 0,
      attemptsRun: plan.attemptsRun ?? 0,
      maxValidationRounds: plan.maxValidationRounds ?? defaultMaxValidationRounds,
      lastValidation: plan.lastValidation
        ? {
          validatorName: plan.lastValidation.validatorName ?? null,
          verdict: plan.lastValidation.verdict ?? null,
          stopReason: plan.lastValidation.stopReason ?? null,
          summary: plan.lastValidation.summary ?? null,
          round: plan.lastValidation.round ?? null,
          cycle: plan.lastValidation.cycle ?? null,
          at: plan.lastValidation.at ?? null,
        }
        : null,
      tasks: (plan.tasks ?? []).map(t => ({
        id: t.id,
        subject: t.subject,
        status: t.status,
        mode: t.mode,
        milestoneId: t.milestoneId ?? DEFAULT_MILESTONE_ID,
        assertionIds: Array.isArray(t.assertionIds) ? [...t.assertionIds] : [],
        origin: t.origin ?? 'plan',
        fixForAssertions: Array.isArray(t.fixForAssertions) ? [...t.fixForAssertions] : [],
        workerName: t.workerName ?? null,
        branch: t.branch ?? null,
        integrationStatus: t.integrationStatus ?? null,
        integratedHead: t.integratedHead ?? null,
        conflictFiles: Array.isArray(t.conflictFiles) ? [...t.conflictFiles] : [],
        scopeViolation: t.scopeViolation ?? null,
        changedFiles: Array.isArray(t.changedFiles) ? [...t.changedFiles] : [],
        route: t.route
          ? {
            provider: t.route.provider,
            model: t.route.model,
            ...(t.route.reasoningEffort === undefined ? {} : { reasoningEffort: t.route.reasoningEffort }),
            ...(t.route.priority === undefined ? {} : { priority: t.route.priority }),
          }
          : null,
      })),
      integration: plan.integration
        ? {
          branch: plan.integration.branch ?? null,
          baseHead: plan.integration.baseHead ?? null,
          worktreePath: plan.integration.worktreePath ?? null,
          headSha: plan.integration.headSha ?? null,
          conflictTaskIds: Object.keys(plan.integration.conflicts ?? {}),
        }
        : null,
      validatedHeadSha: plan.validatedHeadSha ?? null,
      validatedPlanHash: plan.validatedPlanHash ?? null,
      milestones: milestoneProgress(plan),
      validationContract: (() => {
        const summary = new Map(assertionSummary(plan).map(entry => [entry.id, entry]))
        return (plan.validationContract ?? []).map(assertion => ({
          id: assertion.id,
          description: assertion.description,
          milestoneId: assertion.milestoneId,
          verifyHint: assertion.verifyHint ?? '',
          required: assertion.required !== false,
          verifier: assertion.verifier ?? 'both',
          status: summary.get(assertion.id)?.status ?? 'pending',
          evidence: summary.get(assertion.id)?.evidence ?? '',
        }))
      })(),
      validationHistory: (plan.validationHistory ?? []).slice(-MAX_VALIDATION_HISTORY),
      scrutinyValidation: plan.scrutinyValidation ?? null,
      userTestingValidation: plan.userTestingValidation ?? null,
      artifactsDir: plan.artifactsDir ?? null,
      keptWorktreesCount: store.listKeptWorktrees().length,
      updatedAt: now(),
    }
  }

  function publishProjection(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId) return
    const view = plan ? buildMissionWireView(plan) : null
    latestViews.set(sessionId, view)
    try {
      if (sessionHost?.Session && agent.session instanceof sessionHost.Session
        && typeof sessionHost.appendPluginRecord === 'function') {
        sessionHost.appendPluginRecord(agent.session, MISSION_RECORD_TYPE, view)
      } else if (typeof agent?.session?.appendPluginRecord === 'function') {
        agent.session.appendPluginRecord(MISSION_RECORD_TYPE, view)
      }
    } catch {
      /* Ignore projection append when session is mock, unentered, or reentering publication. */
    }
  }

  function isCurrentPlan(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId || !plan) return false
    return plans.get(agent) === plan
      && !clearedSessions.has(sessionId)
      && !unsupportedVersionSessions.has(sessionId)
      && plan.generation === getSessionGeneration(sessionId)
  }

  function trackReadonlyChild(job) {
    if (job.role === 'validator' || job.mode === 'readonly' || job.validatorKind === 'user_testing') {
      const allowedRoots = []
      if (typeof job.cwd === 'string' && job.cwd) allowedRoots.push(job.cwd)
      if (typeof store.reportsDir === 'string' && store.reportsDir) allowedRoots.push(store.reportsDir)
      const artifacts = artifactsFor(job.sessionId ?? job.agentSessionId ?? null)
      if (artifacts?.dir) allowedRoots.push(artifacts.dir)
      readonlyChildren.set(job.runId, {
        childId: job.childId ?? null,
        name: job.name,
        role: job.role,
        allowedRoots,
        validatorKind: job.validatorKind ?? null,
        integrationWorktree: job.integrationWorktree ?? null,
      })
    }
  }

  function untrackReadonlyChild(runId) {
    readonlyChildren.delete(runId)
  }

  function findReadonlyChild(targetAgent) {
    if (!targetAgent) return null
    const id = targetAgent.id ?? targetAgent.session?.id ?? null
    const agentName = targetAgent.name ?? null
    for (const entry of readonlyChildren.values()) {
      if (id && entry.childId && entry.childId === id) return entry
      if (agentName && entry.name && entry.name === agentName) return entry
    }
    return null
  }

  function checkToolGuard(exec) {
    if (!exec?.agent || !exec?.name) return undefined
    const plan = getPlan(exec.agent)
    if (isMissionLead(exec.agent)) {
      const goalDenial = checkGoalTool(exec.name, { isMissionLead: true, plan })
      if (goalDenial) return goalDenial
      const planningDenial = checkPlanningTool(exec.name, {
        approved: Boolean(plan?.approved),
        phase: plan?.phase ?? 'planning',
      })
      if (planningDenial) return planningDenial
      return undefined
    }
    const tracked = findReadonlyChild(exec.agent)
    if (tracked) {
      const plan = getPlan(exec.agent)
      if (tracked.validatorKind === 'user_testing') {
        const integrationWorktree = tracked.integrationWorktree
          ?? (plan?.integration?.worktreePath && existsSync(plan.integration.worktreePath) ? plan.integration.worktreePath : null)
        return checkUserTestingTool(exec.name, exec.arguments, {
          allowedRoots: tracked.allowedRoots,
          integrationWorktree,
        })
      }
      // Fail closed for a tracked read-only child: even if tools.guard was
      // installed after spawn, the child may only use the allowlist.
      return checkReadonlyTool(exec.name, exec.arguments, { allowedRoots: tracked.allowedRoots })
    }
    return undefined
  }

  function markGuardInstalled() {
    guardInstalled = true
  }

  function isGuardInstalled() {
    return guardInstalled
  }

  function requireGuardForReadonly(roleLabel) {
    if (guardInstalled) return
    throw new Error(
      `Không thể khởi chạy ${roleLabel} ở chế độ chỉ đọc vì host chưa cài đặt tools.guard (không thể cưỡng chế read-only). `
      + 'Mission từ chối chạy không có guard bảo vệ; hãy cập nhật DSH hoặc tắt các task chỉ đọc.',
    )
  }

  function getProtectedPaths(plan) {
    const paths = new Set()
    for (const p of plan?.protectedPaths ?? []) {
      if (typeof p === 'string' && p) paths.add(p)
    }
    for (const job of plan?.jobs ?? []) {
      if (job.worktreeTop) paths.add(job.worktreeTop)
      if (job.leaseKey) paths.add(job.leaseKey)
    }
    return paths
  }

  async function reconcileSurvivingChildren(agent, plan) {
    if (!plan || !Array.isArray(plan.activeJobs) || plan.activeJobs.length === 0) return
    const agents = ctx.get('agents')
    const subagents = ctx.get('subagents')
    const runningIds = new Set()

    if (typeof subagents?.listDescendants === 'function') {
      try {
        const descendants = await subagents.listDescendants(agent.session.id)
        for (const entry of Array.isArray(descendants) ? descendants : []) {
          if (entry?.kind === 'child' && entry.activity === 'running' && entry.id) {
            runningIds.add(entry.id)
          }
        }
      } catch (error) {
        ctx.logger?.warn?.(`Mission HMR: không thể truy vấn listDescendants: ${error?.message || String(error)}`)
      }
    }

    if (!isCurrentPlan(agent, plan) || !rootIsLive(agent)) return

    const stillActive = []
    for (const entry of plan.activeJobs) {
      const cid = entry?.childId
      const isLive = Boolean(cid && (runningIds.has(cid) || agents?.get?.(cid)))
      if (!isLive) {
        if (entry?.worktreeTop) {
          releaseLock(entry.worktreeTop, { worktreeRoot: resolveWorktreeRoot(agent) }).catch(ignore)
        }
        continue
      }
      stillActive.push(entry)
      const alreadyTracked = [...plan.jobs].some(j => j.childId === cid)
      if (alreadyTracked) continue
      const task = entry.taskId ? (plan.tasks ?? []).find(t => t.id === entry.taskId) : null
      const mode = entry.role === 'validator' ? 'readonly' : (task?.mode ?? (entry.worktreeTop ? 'worktree' : 'readonly'))
      const runId = `hmr-${token().slice(0, 8)}`
      const job = {
        runId,
        name: task?.previousWorkerName || cid,
        role: entry.role || 'worker',
        mode,
        taskId: entry.taskId ?? null,
        route: null,
        cwd: task?.worktree ?? entry.worktreeTop ?? cwdOf(agent) ?? '',
        worktreeTop: entry.worktreeTop ?? null,
        leaseKey: entry.worktreeTop ?? null,
        lockAcquired: Boolean(entry.worktreeTop),
        state: entry.state === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'running',
        childId: cid,
        sessionId: agent.session.id,
        startedAt: entry.startedAt ?? now(),
        deadlineMs: 0,
        timer: null,
        ctrl: new AbortController(),
        start: null,
        activation: null,
        stopping: null,
        settled: null,
        finished: false,
        survivedHmr: true,
      }
      plan.jobs.add(job)
      if (job.leaseKey) leases.set(job.leaseKey, job)
      if (job.worktreeTop) plan.protectedPaths.add(job.worktreeTop)
      if (task && job.state === 'running') {
        task.status = 'in_progress'
        task.workerName = job.name
      }
      if (job.role === 'validator' && job.state === 'running') {
        plan.phase = 'validating'
      }
      trackReadonlyChild(job)
    }

    plan.activeJobs = stillActive
    persist(agent, plan)
  }

  function onSubagentEnd(info) {
    const childId = info?.id
    if (!childId) return
    for (const [agent, plan] of plans.entries()) {
      for (const job of [...plan.jobs]) {
        if (job.childId !== childId) continue
        // Only handle surviving HMR jobs or stopping-unconfirmed jobs whose activation promise isn't tracking them.
        if (!job.survivedHmr && job.state !== 'stopping-unconfirmed') continue
        const stopReason = info.stopReason ?? 'completed'
        const okRun = stopReason === 'completed'
        const outputBlocks = Array.isArray(info.lastAssistantMessage) ? info.lastAssistantMessage : []
        const sum = summarize({ stopReason, output: outputBlocks })

        if (job.worktreeTop) plan.protectedPaths.delete(job.worktreeTop)
        if (job.role === 'worker' && job.taskId) {
          const task = (plan.tasks ?? []).find(t => t.id === job.taskId)
          if (task && job.survivedHmr) {
            task.status = okRun ? 'completed' : 'failed'
            task.lastSummary = sum.text
          }
        } else if (job.role === 'validator' && job.survivedHmr) {
          const verdict = parseValidatorVerdict(sum.fullText, sum.reason)
          if (verdict !== 'ERROR') {
            plan.roundsUsed = (plan.roundsUsed ?? 0) + 1
            plan.validationAttempts = plan.roundsUsed
          }
          plan.lastValidation = {
            validatorName: job.name,
            stopReason: sum.reason,
            verdict,
            summary: sum.text,
            blockers: [],
            notes: [],
            cycle: plan.validationCycle,
            round: plan.roundsUsed,
            attempt: plan.attemptsRun,
            snapshotPath: null,
            at: now(),
          }
          if (isPassingVerdict(verdict)) plan.validatedCycle = plan.validationCycle
          if (plan.phase === 'validating') plan.phase = 'executing'
        }

        // Force-settle even if job.finished was previously set during stopping-unconfirmed.
        job.finished = false
        job.terminalSettled = false
        finish(agent, plan, job, sum, { terminalState: 'settled' })
        if (job.survivedHmr && rootIsLive(agent)) {
          enqueueLeadWake(agent, plan, {
            role: job.role,
            name: job.name,
            taskId: job.taskId,
            stopReason: sum.reason,
            summary: sum.text,
            verdict: job.role === 'validator' ? plan.lastValidation?.verdict : null,
          }, { immediate: job.role === 'validator' || plan.jobs.size === 0 })
        }
      }
    }
  }

  function getPlan(agent) {
    if (!agent?.session?.id) return undefined
    const existing = plans.get(agent)
    if (existing) return existing
    const sessionId = agent.session.id
    if (clearedSessions.has(sessionId) || missingSessions.has(sessionId) || !rootIsLive(agent)) return undefined
    const detailed = store.loadDetailed(sessionId)
    if (detailed.status === 'missing') {
      boundedSetAdd(missingSessions, sessionId)
      return undefined
    }
    if (detailed.status === 'unsupported-version') {
      boundedSetAdd(unsupportedVersionSessions, sessionId)
      ctx.logger?.warn?.(`Mission: phiên "${sessionId}" có schema mới hơn phiên bản hiện tại; từ chối nạp/ghi đè.`)
      return undefined
    }
    if (detailed.status === 'corrupt' || detailed.status === 'io-error') {
      ctx.logger?.warn?.(`Mission: không thể nạp trạng thái phiên "${sessionId}" (${detailed.status}): ${detailed.error?.message || 'lỗi đọc dữ liệu'}`)
      return undefined
    }
    const loaded = hydratePlan(detailed.plan, { now })
    if (loaded) {
      ensureRuntimeFields(loaded, sessionId)
      plans.set(agent, loaded)
      publishProjection(agent, loaded)
      if (loaded.activeJobs.length > 0) {
        void reconcileSurvivingChildren(agent, loaded)
      }
      return loaded
    }
    ctx.logger?.warn?.(`Mission: dữ liệu trạng thái của phiên "${sessionId}" không hợp lệ sau hydrate.`)
    return undefined
  }

  function persist(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId || !plan) return Promise.resolve({ ok: false })
    if (!isCurrentPlan(agent, plan)) return Promise.resolve({ ok: false })
    missingSessions.delete(sessionId)
    publishProjection(agent, plan)
    const snapshot = serializePlan(plan, { now })
    const promise = store.save(sessionId, snapshot)
    void Promise.resolve(promise).then(result => {
      if (result && result.ok === false && result.error?.code !== 'SAVE_CANCELLED') {
        ctx.logger?.warn?.(`Mission: lưu trạng thái phiên "${sessionId}" thất bại: ${result.error?.message || String(result.error)}`)
      }
    })
    return promise
  }

  function goalsService() {
    const goals = ctx.get('goals')
    return goals && typeof goals.get === 'function' ? goals : null
  }

  function ownedGoal(goals, agent, plan) {
    if (!goals || !plan?.goalId) return null
    const current = goals.get(agent)
    if (!current || current.id !== plan.goalId) return null
    return current
  }

  function withGoalSync(agent, fn) {
    const goals = goalsService()
    if (!goals || !rootIsLive(agent)) return null
    syncingGoals.add(agent)
    try {
      return fn(goals)
    } catch (error) {
      ctx.logger?.warn?.(`Mission: không thể đồng bộ DSH Goal UI: ${error?.message || String(error)}`)
      return null
    } finally {
      syncingGoals.delete(agent)
    }
  }

  function syncGoalStart(agent, plan) {
    return withGoalSync(agent, goals => {
      if (typeof goals.create !== 'function') return { attached: false, existing: false }
      const existing = goals.get(agent)
      if (existing && existing.phase !== 'complete') {
        return { attached: false, existing: true, goal: existing }
      }
      const created = goals.create(agent, {
        objective: formatGoalObjective(plan),
        maxGoalRounds: MISSION_GOAL_MAX_ROUNDS,
      })
      plan.goalId = created.id
      persist(agent, plan)
      return { attached: true, existing: false, goal: created }
    }) ?? { attached: false, existing: false }
  }

  function syncGoalDisarm(agent, plan) {
    withGoalSync(agent, goals => {
      const current = ownedGoal(goals, agent, plan)
      if (!current || current.activation !== 'armed' || typeof goals.disarm !== 'function') return
      goals.disarm(agent)
    })
  }

  function syncGoalResume(agent, plan) {
    withGoalSync(agent, goals => {
      let current = ownedGoal(goals, agent, plan)
      if (!current || current.phase === 'complete' || typeof goals.resume !== 'function') return
      if (current.phase === 'active' && current.activation === 'armed') return
      if (current.roundsStarted >= current.maxGoalRounds && typeof goals.edit === 'function') {
        current = goals.edit(agent, { id: current.id, revision: current.revision }, {
          maxGoalRounds: current.roundsStarted + MISSION_GOAL_MAX_ROUNDS,
        })
      }
      goals.resume(agent, { id: current.id, revision: current.revision })
    })
  }

  function syncGoalOnApprove(agent, plan) {
    withGoalSync(agent, goals => {
      let current = ownedGoal(goals, agent, plan)
      if (!current || current.phase === 'complete') return
      const nextObjective = formatGoalObjective(plan)
      if (typeof goals.edit === 'function' && current.objective !== nextObjective) {
        current = goals.edit(agent, { id: current.id, revision: current.revision }, { objective: nextObjective })
      }
      if ((current.phase !== 'active' || current.activation !== 'armed') && typeof goals.resume === 'function') {
        if (current.roundsStarted >= current.maxGoalRounds && typeof goals.edit === 'function') {
          current = goals.edit(agent, { id: current.id, revision: current.revision }, {
            maxGoalRounds: current.roundsStarted + MISSION_GOAL_MAX_ROUNDS,
          })
        }
        goals.resume(agent, { id: current.id, revision: current.revision })
      }
    })
  }

  function syncGoalPause(agent, plan) {
    withGoalSync(agent, goals => {
      const current = ownedGoal(goals, agent, plan)
      if (!current || current.phase !== 'active' || typeof goals.pause !== 'function') return
      goals.pause(agent, { id: current.id, revision: current.revision })
    })
  }

  function syncGoalBlock(agent, plan, code, message) {
    withGoalSync(agent, goals => {
      const current = ownedGoal(goals, agent, plan)
      if (!current || current.phase === 'complete') return
      if (current.phase === 'active' && typeof goals.block === 'function') {
        goals.block(agent, { id: current.id, revision: current.revision }, { code, message })
      } else if (current.activation === 'armed' && typeof goals.disarm === 'function') {
        goals.disarm(agent)
      }
    })
  }

  function syncGoalComplete(agent, plan) {
    withGoalSync(agent, goals => {
      const current = ownedGoal(goals, agent, plan)
      if (!current || current.phase === 'complete' || typeof goals.complete !== 'function') return
      goals.complete(agent, { id: current.id, revision: current.revision })
    })
  }

  function syncGoalClear(agent, plan) {
    withGoalSync(agent, goals => {
      const current = ownedGoal(goals, agent, plan)
      if (!current || typeof goals.clear !== 'function') return
      goals.clear(agent, { id: current.id, revision: current.revision })
    })
  }

  function onGoalChanged({ agent, change } = {}) {
    if (!agent || !change || syncingGoals.has(agent) || !rootIsLive(agent)) return
    const plan = getPlan(agent)
    if (!plan || !plan.goalId || change.ref?.id !== plan.goalId) return
    if (plan.phase === 'completed') return

    if (change.operation === 'pause') {
      plan.paused = true
      plan.epoch++
      for (const job of plan.jobs) if (!job.activation) stopJob(job, 'paused').catch(ignore)
      persist(agent, plan)
      return
    }
    if (change.operation === 'block') {
      plan.paused = true
      plan.blockedReason = change.goal?.blockedReason ?? null
      plan.epoch++
      for (const job of plan.jobs) if (!job.activation) stopJob(job, 'blocked').catch(ignore)
      persist(agent, plan)
      return
    }
    if (change.operation === 'resume') {
      const changed = plan.paused || plan.blockedReason !== null
      plan.paused = false
      plan.blockedReason = null
      if (changed) persist(agent, plan)
      return
    }
    if (change.operation === 'edit' && typeof change.goal?.objective === 'string') {
      const edited = stripGoalPrefix(change.goal.objective)
      // Ignore edits that are just Mission re-rendering its own title as the
      // goal objective; only a real scope change revokes approval.
      if (edited && edited !== plan.objective && edited !== plan.title) {
        const wasApproved = plan.approved
        plan.objective = edited
        if (wasApproved) {
          plan.approved = false
          plan.phase = 'planning'
          plan.pendingReapproval = true
          plan.planHash = null
          plan.approvedAt = null
          plan.planVersion = Number.isInteger(plan.planVersion) ? plan.planVersion : 0
        }
        // Do NOT overwrite plan.title; invalidate prior validation pass so re-validation is required.
        plan.validationCycle++
        plan.validatedCycle = -1
        plan.lastValidation = null
        plan.lastValidationDiagnostic = false
        persist(agent, plan)
        if (wasApproved) {
          syncGoalDisarm(agent, plan)
          try {
            agent.followup(createMissionMessage(
              '[DSH Mission] Mục tiêu của Mission vừa bị sửa trên Goal UI sau khi kế hoạch đã được duyệt. '
              + `Phê duyệt cũ đã bị thu hồi (planVersion=${plan.planVersion}). Kế hoạch hiện ở trạng thái planning, `
              + 'các worktree/bằng chứng cũ vẫn được giữ nguyên. Hãy khảo sát lại phạm vi và gọi mission_propose_plan '
              + 'để người dùng duyệt lại trước khi dispatch hoặc seal Mission.',
              'Mission cần duyệt lại kế hoạch',
            ))
          } catch (error) {
            ctx.logger?.warn?.(`Mission: không thể thông báo re-approval cho Lead: ${error?.message || String(error)}`)
          }
        }
      }
      return
    }
    if (change.operation === 'clear' || change.operation === 'complete') {
      plan.goalId = null
      persist(agent, plan)
    }
  }

  const usable = (agent, plan, signal) =>
    !signal?.aborted && rootIsLive(agent) && isCurrentPlan(agent, plan) && !plan.paused && plan.phase !== 'completed'

  function isMissionLead(agent) {
    if (!rootIsLive(agent)) return false
    const plan = getPlan(agent)
    return Boolean(plan && plan.phase !== 'completed')
  }

  async function ensureTeamsEnabled(agent, signal, { autoEnableTeams = safeConfigSnapshot().autoEnableTeams } = {}) {
    const teams = ctx.get('agentTeams')
    if (!teams) return undefined
    if (teams.isEnabled(agent) !== true) {
      if (!autoEnableTeams) {
        throw new Error('Mission cần Agent Teams nhưng autoEnableTeams=false: hãy bật Enable agent teamwork thủ công trên phiên gốc hoặc bật autoEnableTeams trong cài đặt.')
      }
      if (typeof teams.setEnabled === 'function') {
        await teams.setEnabled(agent, true, signal)
      } else {
        throw new Error('Mission cần Agent Teams: hãy bật Enable agent teamwork ở menu model của phiên gốc rồi thử lại.')
      }
    }
    return teams
  }

  function isCasMismatchError(error) {
    if (!error) return false
    const code = String(error.code ?? '')
    const msg = String(error.message ?? '')
    return code === 'TASK_STALE_REVISION' || code === 'STALE_REVISION' || /revision|stale|conflict/i.test(msg)
  }

  async function runTeamTaskUpdate(teams, agent, taskId, stepFn, signal) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const current = teams.getTask(agent, taskId)
        return await stepFn(current)
      } catch (error) {
        if (attempt === 0 && isCasMismatchError(error)) continue
        ctx.logger?.warn?.(`Mission: đồng bộ Shared Task "${taskId}" thất bại: ${error?.message || String(error)}`)
        return undefined
      }
    }
    return undefined
  }

  async function syncTeamTaskOnStart(agent, task, childId, signal) {
    const teams = ctx.get('agentTeams')
    if (!task?.teamTaskId || typeof teams?.getTask !== 'function' || typeof teams?.updateTask !== 'function') return
    await runTeamTaskUpdate(teams, agent, task.teamTaskId, async current => {
      let latest = current
      if (latest.status === 'completed') {
        latest = await teams.updateTask(agent, {
          taskId: task.teamTaskId,
          expectedRevision: latest.revision,
          action: 'reopen',
        }, signal)
      }
      if (childId && (latest.status === 'pending' || latest.status === 'in_progress')) {
        await teams.updateTask(agent, {
          taskId: task.teamTaskId,
          expectedRevision: latest.revision,
          action: 'reassign',
          owner: childId,
        }, signal)
      }
    }, signal)
  }

  async function syncTeamTaskOnFinish(agent, task, completed) {
    const teams = ctx.get('agentTeams')
    if (!task?.teamTaskId || typeof teams?.getTask !== 'function' || typeof teams?.updateTask !== 'function') return
    await runTeamTaskUpdate(teams, agent, task.teamTaskId, async current => {
      let latest = current
      if (!completed && latest.status === 'completed') {
        await teams.updateTask(agent, {
          taskId: task.teamTaskId,
          expectedRevision: latest.revision,
          action: 'reopen',
        })
        return
      }
      if (latest.status === 'pending' && completed) {
        latest = await teams.updateTask(agent, {
          taskId: task.teamTaskId,
          expectedRevision: latest.revision,
          action: 'claim',
        })
      }
      if (latest.status !== 'in_progress') return
      await teams.updateTask(agent, {
        taskId: task.teamTaskId,
        expectedRevision: latest.revision,
        action: completed ? 'complete' : 'release',
      })
    })
  }

  function clearPendingWake(agent) {
    const buf = pendingWakes.get(agent)
    if (!buf) return
    if (buf.timer) clearTimeout(buf.timer)
    pendingWakes.delete(agent)
  }

  function flushLeadWake(agent, plan) {
    const buf = pendingWakes.get(agent)
    if (!buf) return
    if (buf.timer) clearTimeout(buf.timer)
    pendingWakes.delete(agent)
    if (buf.events.length === 0) return
    if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan)) return
    if (typeof agent.followup !== 'function') return

    const lines = ['[DSH Mission] Cập nhật kết quả từ tác vụ nền:']
    for (const ev of buf.events) {
      if (ev.role === 'validator') {
        lines.push(`- Validator @${ev.name}: verdict=${ev.verdict ?? 'ERROR'} (stopReason=${ev.stopReason})`)
        if (ev.blockers?.length) lines.push(`  Blockers: ${ev.blockers.join(' | ')}`)
        if (ev.notes?.length) lines.push(`  Notes: ${ev.notes.join(' | ')}`)
        if (ev.summary) lines.push(`  Tóm tắt: ${clipText(ev.summary, 1200)}`)
      } else {
        const gitBit = ev.branch
          ? ` [branch=${ev.branch}${ev.commits ? `, ${ev.commits} commit` : ''}${ev.dirtyCount ? `, ${ev.dirtyCount} dirty` : ''}]`
          : ''
        lines.push(`- Worker @${ev.name}${ev.taskId ? ` (task ${ev.taskId})` : ''}: ${ev.stopReason}${ev.model ? ` [model=${ev.model}]` : ''}${gitBit}`)
        if (ev.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope) {
          lines.push(`  ⚠️ OUT_OF_SCOPE: task sửa tệp ngoài write_scopes — ${ev.violatingPaths?.join(', ') || 'không rõ tệp'}. Hãy sửa/re-run trong phạm vi hoặc re-plan; task này bị giữ ngoài integration và chặn validation.`)
        } else if (ev.integrationStatus === INTEGRATION_TASK_STATUS.conflict) {
          lines.push(`  ⚠️ INTEGRATION CONFLICT: ${ev.conflictFiles?.join(', ') || 'không rõ tệp'}. Nhánh Worker vẫn được giữ nguyên; hãy xử lý rồi chạy mission_integrate.`)
        } else if (ev.taskId && ev.stopReason === 'completed') {
          lines.push('  → Hãy gọi `mission_integrate` để gộp task này vào integration branch trước khi kiểm định.')
        }
        if (ev.summary) lines.push(`  Tóm tắt: ${clipText(ev.summary, 1000)}`)
      }
    }
    const { runningWorkers, runningValidators, stoppingUnconfirmed } = jobCountsOf(plan)
    const activeTotal = runningWorkers + runningValidators + stoppingUnconfirmed
    if (activeTotal > 0) {
      lines.push('', `Trạng thái hiện tại: còn ${activeTotal} tác vụ nền (${runningWorkers} worker, ${runningValidators} validator${stoppingUnconfirmed ? `, ${stoppingUnconfirmed} stopping-unconfirmed` : ''}).`)
    } else {
      lines.push('', 'Trạng thái hiện tại: không còn tác vụ nền đang chạy (runningJobs = 0).')
    }

    const summaryTitle = buf.events.length === 1
      ? `${buf.events[0].role === 'validator' ? 'Validator' : 'Worker'} @${buf.events[0].name} settled`
      : `${buf.events.length} Mission jobs settled`

    try {
      agent.followup(createMissionMessage(lines.join('\n'), summaryTitle))
    } catch (error) {
      ctx.logger?.warn?.(`Mission: không thể đánh thức Lead qua followup: ${error?.message || String(error)}`)
    }
  }

  function enqueueLeadWake(agent, plan, event, { immediate = false } = {}) {
    if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan)) return
    let buf = pendingWakes.get(agent)
    if (!buf) {
      buf = { events: [], timer: null }
      pendingWakes.set(agent, buf)
    }
    buf.events.push(event)
    if (immediate || resolvedWakeBatchMs <= 0) {
      flushLeadWake(agent, plan)
      return
    }
    if (!buf.timer) {
      buf.timer = setTimeout(() => flushLeadWake(agent, plan), resolvedWakeBatchMs)
      buf.timer.unref?.()
    }
  }

  function claimTerminalSettlement(job) {
    if (job.finished || job.terminalSettled) return false
    job.terminalSettled = true
    return true
  }

  function finish(agent, plan, job, summary, { terminalState = 'settled' } = {}) {
    if (job.finished) return false
    job.terminalSettled = true
    job.finished = true
    if (job.timer) {
      clearTimeout(job.timer)
      job.timer = null
    }

    if (terminalState === 'stopping-unconfirmed') {
      job.state = 'stopping-unconfirmed'
      if (job.worktreeTop) plan.protectedPaths.add(job.worktreeTop)
      if (job.leaseKey) plan.protectedPaths.add(job.leaseKey)
      plan.history.push({
        name: job.name,
        role: job.role,
        taskId: job.taskId ?? null,
        reason: summary.reason,
        text: summary.text,
      })
      if (plan.history.length > MAX_HISTORY_ENTRIES) plan.history.shift()
      persist(agent, plan)
      return true
    }

    job.state = terminalState
    untrackReadonlyChild(job.runId)
    plan.jobs.delete(job)
    if (job.leaseKey && leases.get(job.leaseKey) === job) leases.delete(job.leaseKey)
    if (job.lockAcquired && job.worktreeTop) {
      job.lockAcquired = false
      const wtRoot = resolveWorktreeRoot(agent)
      void Promise.resolve(releaseLock(job.worktreeTop, { runId: job.runId, worktreeRoot: wtRoot })).catch(error => {
        ctx.logger?.warn?.(`Mission: không thể giải phóng lockfile cho worktree "${job.worktreeTop}": ${error?.message || String(error)}`)
      })
    }
    plan.history.push({
      name: job.name,
      role: job.role,
      taskId: job.taskId ?? null,
      reason: summary.reason,
      text: summary.text,
    })
    if (plan.history.length > MAX_HISTORY_ENTRIES) plan.history.shift()
    persist(agent, plan)
    return true
  }

  function stopJob(job, reason = 'stopped', graceMs = safeConfigSnapshot().disposeGraceMs) {
    if (job.stopping) return job.stopping
    if (job.finished) return Promise.resolve({ outcome: job.state, reason })
    // Claim the terminal slot synchronously so a late child result can never
    // overwrite a timeout/abort settlement.
    job.terminalSettled = true
    if (job.timer) {
      clearTimeout(job.timer)
      job.timer = null
    }
    job.ctrl.abort()
    return job.stopping ??= (async () => {
      let activation = job.activation
      if (!activation && job.start) {
        try {
          const waited = await withTimeout(
            Promise.resolve(job.start).then(act => ({ ok: true, act }), () => ({ ok: false, act: undefined })),
            graceMs,
          )
          if (waited.timedOut) {
            job.state = 'stopping-unconfirmed'
            if (job.childId) {
              try { ctx.get('subagents')?.interrupt?.(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
            }
            ctx.logger?.warn?.(`Mission: quá thời gian chờ (${graceMs}ms) khi dừng khởi tạo @${job.name} (${reason}); đánh dấu stopping-unconfirmed.`)
            return { outcome: 'stopping-unconfirmed', reason }
          }
          activation = waited.value.act
        } catch {
          activation = undefined
        }
      }
      if (!activation) {
        if (job.childId) {
          try { ctx.get('subagents')?.interrupt?.(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
        }
        job.state = 'stopped'
        return { outcome: 'stopped', reason }
      }
      try {
        const disposed = await withTimeout(Promise.resolve(activation.dispose()), graceMs)
        if (disposed.timedOut) {
          job.state = 'stopping-unconfirmed'
          if (job.childId) {
            try { ctx.get('subagents')?.interrupt?.(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
          }
          ctx.logger?.warn?.(`Mission: activation.dispose() của @${job.name} vượt quá ${graceMs}ms (${reason}); đánh dấu stopping-unconfirmed.`)
          return { outcome: 'stopping-unconfirmed', reason }
        }
        job.state = 'stopped'
        return { outcome: 'stopped', reason }
      } catch (error) {
        job.state = 'stopping-unconfirmed'
        if (job.childId) {
          try { ctx.get('subagents')?.interrupt?.(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
        }
        ctx.logger?.warn?.(`Mission: lỗi khi dừng @${job.name} (${reason}): ${error?.message || String(error)}`)
        return { outcome: 'stopping-unconfirmed', reason, error }
      }
    })()
  }

  function armJobDeadline(agent, plan, job, timeoutMs, graceMs) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return
    job.timer = setTimeout(() => {
      job.timer = null
      if (job.finished || job.state !== 'running') return
      if (!claimTerminalSettlement(job)) return
      job.timedOut = true
      const timeoutMsg = `Tác vụ @${job.name} vượt quá giới hạn thời gian (${Math.round(timeoutMs / 1000)}s).`
      void stopJob(job, 'timeout', graceMs).then(async stopRes => {
        if (job.finished) return
        const unconfirmed = stopRes?.outcome === 'stopping-unconfirmed'
        if (job.role === 'worker' && job.taskId) {
          const task = (plan.tasks ?? []).find(t => t.id === job.taskId)
          if (task && task.status === 'in_progress') {
            task.status = 'failed'
            task.lastSummary = timeoutMsg
            await syncTeamTaskOnFinish(agent, task, false)
          }
        } else if (job.role === 'validator') {
          plan.lastValidation = {
            validatorName: job.name,
            stopReason: 'timeout',
            verdict: 'ERROR',
            summary: timeoutMsg,
            blockers: [],
            notes: [],
            cycle: plan.validationCycle,
            round: plan.roundsUsed ?? 0,
            attempt: plan.attemptsRun ?? 0,
            snapshotPath: job.snapshotPath ?? null,
            at: now(),
          }
          if (plan.phase === 'validating') plan.phase = 'executing'
        }
        finish(agent, plan, job, { reason: 'timeout', text: timeoutMsg }, {
          terminalState: unconfirmed ? 'stopping-unconfirmed' : 'stopped',
        })
        if (typeof job.onTimeout === 'function') {
          try { job.onTimeout() } catch (error) {
            ctx.logger?.warn?.(`Mission: lỗi xử lý timeout Validator: ${error?.message || String(error)}`)
          }
        }
        enqueueLeadWake(agent, plan, {
          role: job.role,
          name: job.name,
          taskId: job.taskId,
          stopReason: 'timeout',
          verdict: job.role === 'validator' ? 'ERROR' : null,
          summary: timeoutMsg,
        }, { immediate: job.role === 'validator' || plan.jobs.size === 0 })
      })
    }, timeoutMs)
    job.timer.unref?.()
  }

  function forget(agent, { deletePersisted = false, skipStopWait = false } = {}) {
    const plan = plans.get(agent)
    const sessionId = agent?.session?.id
    clearPendingWake(agent)
    if (deletePersisted && sessionId) {
      bumpSessionGeneration(sessionId)
      boundedSetAdd(clearedSessions, sessionId)
      boundedSetAdd(missingSessions, sessionId)
      unsupportedVersionSessions.delete(sessionId)
      store.remove(sessionId)
      removeSessionArtifacts(sessionId)
      publishProjection(agent, null)
    }
    if (!plan) return Promise.resolve()
    plans.delete(agent)
    plan.epoch++
    const jobsToStop = [...plan.jobs]
    for (const job of jobsToStop) {
      if (job.timer) {
        clearTimeout(job.timer)
        job.timer = null
      }
      if (skipStopWait) {
        job.ctrl.abort()
        untrackReadonlyChild(job.runId)
        plan.jobs.delete(job)
        if (job.leaseKey && leases.get(job.leaseKey) === job) leases.delete(job.leaseKey)
        if (job.lockAcquired && job.worktreeTop) {
          job.lockAcquired = false
          void Promise.resolve(releaseLock(job.worktreeTop, { runId: job.runId, worktreeRoot: resolveWorktreeRoot(agent) })).catch(ignore)
        }
      }
    }
    if (skipStopWait) return Promise.resolve()

    const graceMs = safeConfigSnapshot().disposeGraceMs
    const done = Promise.allSettled(jobsToStop.map(job => stopJob(job, 'forget', graceMs))).then(out => {
      let anyUnconfirmed = false
      for (let i = 0; i < jobsToStop.length; i++) {
        const job = jobsToStop[i]
        const res = out[i]
        const outcome = res.status === 'fulfilled' ? res.value?.outcome : 'stopping-unconfirmed'
        if (outcome === 'stopping-unconfirmed') {
          anyUnconfirmed = true
          if (job.worktreeTop) plan.protectedPaths.add(job.worktreeTop)
        } else {
          untrackReadonlyChild(job.runId)
          plan.jobs.delete(job)
          if (job.leaseKey && leases.get(job.leaseKey) === job) leases.delete(job.leaseKey)
          if (job.lockAcquired && job.worktreeTop) {
            job.lockAcquired = false
            void Promise.resolve(releaseLock(job.worktreeTop, { runId: job.runId, worktreeRoot: resolveWorktreeRoot(agent) })).catch(ignore)
          }
        }
      }
      if (anyUnconfirmed) {
        ctx.logger?.warn?.('Mission: có activation chưa xác nhận dừng kịp trong thời gian disposeGraceMs (stopping-unconfirmed).')
      }
    })
    draining.add(done)
    done.then(() => draining.delete(done), () => draining.delete(done))
    return done
  }

  function onAgentDisposed(agent) {
    const sessionId = agent?.session?.id
    const res = forget(agent, { deletePersisted: false })
    if (sessionId) {
      clearedSessions.delete(sessionId)
      missingSessions.delete(sessionId)
      unsupportedVersionSessions.delete(sessionId)
      latestViews.delete(sessionId)
    }
    return res
  }

  function dispose() {
    closed = true
    for (const agent of [...pendingWakes.keys()]) clearPendingWake(agent)
    for (const agent of [...plans.keys()]) void forget(agent, { deletePersisted: false })
    return Promise.all([...draining]).then(() => undefined)
  }

  function readyTasksOf(plan) {
    if (!Array.isArray(plan?.tasks)) return []
    const byId = new Map(plan.tasks.map(t => [t.id, t]))
    return plan.tasks.filter(task =>
      (task.status === 'pending' || task.status === 'failed')
      && !plan.dispatchingTasks?.has(task.id)
      && isMilestoneDispatchable(plan, task.milestoneId ?? DEFAULT_MILESTONE_ID)
      && task.blockedBy.every(depId => byId.get(depId)?.status === 'completed'))
  }

  function renderPromptContext(agent) {
    const plan = getPlan(agent)
    if (!plan || plan.phase === 'completed') return ''
    const { maxWorkers } = safeConfigSnapshot()
    const { runningWorkers, runningValidators, stoppingUnconfirmed } = jobCountsOf(plan)
    const running = [...plan.jobs].map(j => `${j.name} (${j.role}${j.taskId ? ` · ${j.taskId}` : ''}${j.state === 'stopping-unconfirmed' ? ' · stopping-unconfirmed' : ''})`)

    const taskLines = (plan.tasks ?? []).map(t => {
      const model = t.route ? ` model=${poolTierModel(t.route)}` : ''
      if (t.status === 'completed') {
        const branch = t.branch ? ` branch=${t.branch}` : ''
        const sha = t.gitSummary?.head ? ` sha=${t.gitSummary.head.slice(0, 10)}` : ''
        const integration = t.integrationStatus
          ? ` integration=${t.integrationStatus}${Array.isArray(t.conflictFiles) && t.conflictFiles.length ? ` conflicts=[${t.conflictFiles.join(',')}]` : ''}${t.scopeViolation?.violatingPaths?.length ? ` outOfScope=[${t.scopeViolation.violatingPaths.join(',')}]` : ''}`
          : ''
        return `  - ${t.id}: status=completed${model}${branch}${sha}${integration}`
      }
      const deps = t.blockedBy?.length ? ` blockedBy=[${t.blockedBy.join(',')}]` : ''
      const branch = t.branch ? ` branch=${t.branch}` : ''
      const worker = t.workerName ? ` worker=${t.workerName}` : ''
      return `  - ${t.id}: status=${t.status} mode=${t.mode}${model}${deps}${worker}${branch} — ${t.subject}`
    })

    const roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? 0
    const attemptsRun = plan.attemptsRun ?? roundsUsed
    const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
    const milestoneLines = milestoneProgress(plan).map(milestone =>
      `- ${milestone.id} [${milestone.status}] ${milestone.completed}/${milestone.total} — ${milestone.title}`
      + `${milestone.scrutiny?.verdict ? ` scrutiny=${milestone.scrutiny.verdict}` : ''}`
      + `${milestone.userTesting?.verdict ? ` user_testing=${milestone.userTesting.verdict}` : ''}`)
    const failedAssertions = requiredAssertionsFor(plan).filter(assertion => {
      const record = plan.milestoneValidations?.[assertion.milestoneId]
      const result = (record?.assertionResults ?? []).find(item => item.id === assertion.id)
      return result && result.status !== 'pass'
    })
    const assertionLine = (plan.validationContract ?? []).length > 0
      ? `Validation contract: ${(plan.validationContract ?? []).length} assertion`
        + `${failedAssertions.length ? `; đang lỗi: ${failedAssertions.map(a => a.id).join(', ')}` : ''}`
        + `${plan.artifactsDir ? `; artifacts: ${plan.artifactsDir}` : ''}`
      : null
    const passedCurrent = plan.validatedCycle === plan.validationCycle
      && isPassingVerdict(plan.lastValidation?.verdict)
      && !plan.lastValidationDiagnostic
    const validationLine = plan.lastValidation
      ? `Validator gần nhất (${plan.lastValidation.validatorName}): verdict=${plan.lastValidation.verdict}${plan.lastValidationDiagnostic ? ' [allow_unmerged diagnostic — không thể seal thường]' : ''} (vòng ${roundsUsed}/${maxRounds}, lượt chạy ${attemptsRun}, cycle=${plan.lastValidation.cycle}/${plan.validationCycle})`
      : `Validator: chưa chạy cho chu kỳ hiện tại (vòng ${roundsUsed}/${maxRounds}, lượt chạy ${attemptsRun})`
    const limitAlert = !passedCurrent && (attemptsRun >= maxRounds || roundsUsed >= maxRounds) && plan.jobs.size === 0
      ? `⚠️ ĐÃ DÙNG HẾT NGÂN SÁCH KIỂM ĐỊNH (${Math.max(attemptsRun, roundsUsed)}/${maxRounds} lượt): hãy gọi mission_complete ngay để mở thẻ xin quyết định của người dùng (không gọi mission_validate thêm).`
      : null
    const objectiveLine = plan.phase === 'planning' ? plan.objective : clipText(plan.objective, 200)
    const conflicts = Object.keys(plan.integration?.conflicts ?? {})
    const integrationLine = plan.integration
      ? `Integration: branch=${plan.integration.branch} head=${String(plan.integration.headSha ?? '').slice(0, 12) || '—'} (call mission_integrate before mission_validate)`
        + (conflicts.length ? `; CONFLICTS: ${conflicts.join(', ')}` : '')
        + ((plan.tasks ?? []).some(t => t.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope)
          ? `; OUT_OF_SCOPE: ${(plan.tasks ?? []).filter(t => t.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope).map(t => t.id).join(', ')}`
          : '')
      : null
    return [
      `<mission-state id="${plan.id}" phase="${plan.phase}" paused="${plan.paused}" maxWorkers="${maxWorkers}" runningJobs="${plan.jobs.size}" runningWorkers="${runningWorkers}" runningValidators="${runningValidators}" stoppingUnconfirmed="${stoppingUnconfirmed}" roundsUsed="${roundsUsed}" attemptsRun="${attemptsRun}" maxValidationRounds="${maxRounds}">`,
      `Mục tiêu: ${objectiveLine}`,
      `Đang chạy (${runningWorkers} worker / trần ${maxWorkers}, ${runningValidators} validator${stoppingUnconfirmed ? `, ${stoppingUnconfirmed} stopping-unconfirmed` : ''}): ${running.length ? running.join(', ') : 'không có'}`,
      taskLines.length ? `Tasks (${plan.tasks.length}):\n${taskLines.join('\n')}` : 'Tasks: chưa lập kế hoạch (hãy gọi mission_propose_plan)',
      milestoneLines.length ? `Milestones (${milestoneLines.length}):\n${milestoneLines.join('\n')}` : null,
      assertionLine,
      validationLine,
      ...(integrationLine ? [integrationLine] : []),
      ...(limitAlert ? [limitAlert] : []),
      '</mission-state>',
    ].join('\n')
  }

  async function proposePlan(agent, args, exec) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được đề xuất kế hoạch Mission.')
    const sessionId = agent.session.id
    const { reviewTimeoutMs } = safeConfigSnapshot()
    let plan
    let startEpoch
    let startGen

    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      ensureLegacyMilestones(plan)
      if (!plan || plan.phase === 'completed') throw new Error('Chưa có Mission đang mở trên phiên này.')
      if (plan.approved) throw new Error('Kế hoạch Mission đã được duyệt; hãy gọi mission_dispatch hoặc mission_validate.')
      if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause). Hãy mở lại bằng /mission resume trước.')
      if (plan.jobs.size > 0) throw new Error('Đang có Worker/Validator chạy; không thể thay đổi kế hoạch lúc này.')
      if (plan.inFlightReview) {
        // A request that never settled (client gone, swallowed promise, reload race)
        // would otherwise keep refusing every plan for the rest of the process.
        const startedAt = Number(plan.reviewStartedAt)
        const stale = reviewTimeoutMs > 0 && Number.isFinite(startedAt)
          && now() - startedAt > reviewTimeoutMs + REVIEW_STALE_GRACE_MS
        if (!stale) throw new Error('Đang có Thẻ Duyệt Kế Hoạch đang mở; hãy chờ người dùng phản hồi.')
        ctx.logger?.warn?.('Mission: tự động giải phóng Thẻ Duyệt Kế Hoạch treo (inFlightReview quá hạn).')
        plan.inFlightReview = false
        plan.reviewStartedAt = null
      }
      plan.inFlightReview = true
      plan.reviewStartedAt = now()
      startEpoch = plan.epoch
      startGen = plan.generation
    })

    try {
      const title = String(args?.title ?? '').trim()
      const summary = String(args?.summary ?? '').trim()
      if (!title || title.length > 200) throw new Error('Tiêu đề kế hoạch không được rỗng và tối đa 200 ký tự.')
      if (!summary || summary.length > 8000) throw new Error('Tóm tắt khảo sát không được rỗng và tối đa 8.000 ký tự.')

      const { tasks, milestones, validationContract } = normalizePlanContract({
        tasks: args?.tasks,
        milestones: args?.milestones,
        assertions: args?.assertions,
      })
      if (tasks.some(t => t.mode === 'worktree')) {
        const rootCwd = cwdOf(agent)
        const repo = await inspectGitRepo(rootCwd)
        if (!usable(agent, plan, exec?.signal) || plan.generation !== startGen || plan.epoch !== startEpoch) {
          throw new Error('Phiên Mission đã thay đổi hoặc tạm dừng trong lúc kiểm tra Git repository.')
        }
        if (!repo.isGitRepo || repo.isBare || !repo.head) {
          throw new Error(
            `Kế hoạch có task dùng mode="worktree" nhưng thư mục "${rootCwd}" không phải Git repository đã có commit HEAD. `
            + 'Nếu chỉ phân tích/đánh giá, hãy chuyển các task sang mode="readonly"; nếu sửa code, hãy khởi tạo Git commit trước.',
          )
        }
      }

      let live
      try {
        live = await validateLiveConfig(ctx, config, agent, exec?.signal)
      } catch (error) {
        throw new Error(
          `Không thể mở Thẻ Duyệt Kế Hoạch vì cấu hình model của Mission không hợp lệ: ${error?.message || String(error)}. `
          + 'Chạy /mission models để kiểm tra Lead/Worker/Validator, hoặc sửa lại trong Settings → Plugins → Mission Pilot.',
        )
      }
      const displayNames = await resolveDisplayNames(ctx, [live.lead, live.worker, live.validator])
      if (!usable(agent, plan, exec?.signal) || plan.generation !== startGen || plan.epoch !== startEpoch) {
        throw new Error('Phiên Mission đã thay đổi hoặc tạm dừng trước khi mở thẻ duyệt.')
      }

      const markdown = buildPlanReviewMarkdown({
        title,
        objective: plan.objective,
        summary,
        tasks,
        milestones,
        validationContract,
        live,
        displayNames,
      })

      const interaction = ctx.get('userQuestions')
      if (typeof interaction?.ask !== 'function') {
        throw new Error('Không tìm thấy dịch vụ thẻ tương tác WebUI (userQuestions) trên phiên này.')
      }

      // Bound the human review wait: a request that never settles must not keep
      // the Lead turn running forever or leave `inFlightReview` orphaned.
      const reviewAbort = new AbortController()
      const reviewTimer = reviewTimeoutMs > 0
        ? setTimeout(() => reviewAbort.abort(), reviewTimeoutMs)
        : null
      reviewTimer?.unref?.()
      const reviewSignal = exec?.signal
        ? AbortSignal.any([exec.signal, reviewAbort.signal])
        : reviewAbort.signal

      let answer
      try {
        answer = await interaction.ask({
          questions: [{
            id: REVIEW_QUESTION_ID,
            header: 'Duyệt kế hoạch Mission',
            question: 'Anh xác nhận duyệt kế hoạch này để bắt đầu điều phối dàn Worker & Validator?',
            detail: markdown,
            options: [
              {
                label: APPROVE_LABEL,
                description: 'Tự động tạo bảng Shared Tasks, khởi chạy dàn Worker và kiểm định qua Validator độc lập.',
              },
              {
                label: REVISE_LABEL,
                description: 'Giữ ở bước lập kế hoạch; gửi góp ý để Lead điều chỉnh lại.',
              },
            ],
            // `callId` is deliberately omitted. DSH resolves it through the
            // `submitted-plan` resource, which only matches `exit_plan_mode` calls
            // carrying `args.plan`; Mission's plan is not logged that way, so the
            // preview ("View full plan" and its auto-open) would always render
            // "This plan was not found". Without `callId`, DSH opens the temporary
            // plan-review preview straight from this `detail` markdown.
            intent: { kind: 'plan-review', approve: APPROVE_LABEL },
          }],
          agent,
          signal: reviewSignal,
        })
      } catch (cause) {
        const code = cause && typeof cause === 'object' ? cause.code : undefined
        const abortedByReviewTimeout = reviewAbort.signal.aborted && !exec?.signal?.aborted
        if (abortedByReviewTimeout) {
          exec?.concludeTurn?.()
          if (isCurrentPlan(agent, plan)) syncGoalDisarm(agent, plan)
          return {
            status: 'timed_out',
            approved: false,
            ready_task_ids: [],
            feedback: '',
            message: `Thẻ duyệt kế hoạch đã hết thời gian chờ (${Math.round(reviewTimeoutMs / 60_000)} phút). Giữ nguyên trạng thái lập kế hoạch; hãy gọi lại mission_propose_plan nếu người dùng muốn duyệt lại.`,
          }
        }
        if (code === 'ASK_CANCELLED') {
          exec?.concludeTurn?.()
          if (isCurrentPlan(agent, plan)) syncGoalDisarm(agent, plan)
          return {
            status: 'revise_requested',
            approved: false,
            ready_task_ids: [],
            feedback: '',
            message: 'Người dùng đã đóng thẻ duyệt kế hoạch để trao đổi/chỉnh sửa trực tiếp trong khung chat. Giữ nguyên trạng thái lập kế hoạch (planning).',
          }
        }
        if (code === 'ASK_TIMED_OUT') {
          exec?.concludeTurn?.()
          if (isCurrentPlan(agent, plan)) syncGoalDisarm(agent, plan)
          return {
            status: 'timed_out',
            approved: false,
            ready_task_ids: [],
            feedback: '',
            message: 'Thẻ duyệt kế hoạch đã hết thời gian chờ phản hồi (ASK_TIMED_OUT). Giữ nguyên trạng thái lập kế hoạch.',
          }
        }
        if (code === 'ASK_ABORTED') {
          throw new Error('Thẻ duyệt kế hoạch đã bị hủy giữa chừng (ASK_ABORTED); giữ nguyên trạng thái lập kế hoạch.')
        }
        throw cause
      } finally {
        if (reviewTimer) clearTimeout(reviewTimer)
      }

      if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen) {
        throw new Error('Phiên Mission đã đóng hoặc tải lại trong lúc chờ duyệt; hãy trình bày lại kế hoạch.')
      }
      if (plan.paused || plan.approved || plan.phase === 'completed' || plan.epoch !== startEpoch) {
        throw new Error('Trạng thái Mission đã thay đổi (tạm dừng, đã duyệt hoặc đã đóng) trong lúc chờ duyệt; từ chối áp dụng bản duyệt cũ.')
      }

      const item = answer?.answers?.find(entry => entry.id === REVIEW_QUESTION_ID)
      const approved = item?.selected?.length === 1 && item.selected[0] === APPROVE_LABEL && item.custom === undefined
      if (!approved) {
        const feedback = String(item?.custom ?? '').trim()
        const msg = feedback
          ? `Người dùng yêu cầu chỉnh sửa kế hoạch với góp ý: "${feedback}". Hãy điều chỉnh và gọi lại mission_propose_plan.`
          : 'Người dùng chọn chỉnh sửa kế hoạch. Hãy rà soát/điều chỉnh và gọi lại mission_propose_plan.'
        return {
          status: 'revise',
          approved: false,
          ready_task_ids: [],
          feedback,
          message: msg,
        }
      }

      // Record the human's decision first: the Agent Teams board is a best-effort
      // mirror and must never be able to discard an approval the user already made.
      await withPlanLock(sessionId, async () => {
        if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen
          || plan.paused || plan.approved || plan.phase === 'completed' || plan.epoch !== startEpoch) {
          throw new Error('Trạng thái Mission đã thay đổi trước khi hoàn tất duyệt kế hoạch.')
        }
        plan.title = title
        plan.summary = summary
        plan.tasks = tasks
        plan.milestones = milestones
        plan.validationContract = validationContract
        plan.milestoneValidations = {}
        plan.validationHistory = []
        plan.scrutinyValidation = null
        plan.userTestingValidation = null
        plan.validationMode = live.validatorMode ?? 'dual'
        syncMilestoneStatuses(plan)
        plan.planHash = computePlanHash({ objective: plan.objective, tasks, milestones, validationContract })
        plan.approvedAt = new Date(now()).toISOString()
        plan.planVersion = (Number.isInteger(plan.planVersion) ? plan.planVersion : 0) + 1
        plan.pendingReapproval = false
        plan.approved = true
        plan.phase = 'executing'
        plan.validationCycle++
        const artifacts = artifactsFor(sessionId)
        if (artifacts) {
          artifacts.ensure()
          plan.artifactsDir = artifacts.dir
          artifacts.syncPlan(plan)
        }
        persist(agent, plan)
      })

      // Populate the Agent Teams Shared Task Board automatically (best effort).
      let boardWarning = ''
      try {
        const teams = await ensureTeamsEnabled(agent, exec?.signal, { autoEnableTeams: live.autoEnableTeams })
        if (typeof teams?.createTask === 'function') {
          const idMap = new Map()
          for (const t of tasks) {
            if (!usable(agent, plan, exec?.signal) || plan.generation !== startGen) {
              throw new Error('Mission đã thay đổi hoặc bị xóa trong lúc khởi tạo bảng Shared Tasks.')
            }
            const created = await teams.createTask(agent, {
              subject: `[${t.id}] ${t.subject}`.slice(0, 200),
              description: t.description.slice(0, 16_000),
              writeScopes: t.writeScopes,
            }, exec?.signal)
            t.teamTaskId = created.id
            idMap.set(t.id, created.id)
          }
          if (typeof teams.updateTask === 'function') {
            for (const t of tasks) {
              if (!t.blockedBy.length || !t.teamTaskId) continue
              const mappedBlockers = t.blockedBy.map(dep => idMap.get(dep)).filter(Boolean)
              if (!mappedBlockers.length) continue
              const latest = teams.getTask ? teams.getTask(agent, t.teamTaskId) : { revision: 1 }
              await teams.updateTask(agent, {
                taskId: t.teamTaskId,
                expectedRevision: latest.revision,
                action: 'set_dependencies',
                blockedBy: mappedBlockers,
              }, exec?.signal)
            }
          }
          await withPlanLock(sessionId, async () => {
            if (isCurrentPlan(agent, plan) && plan.generation === startGen) persist(agent, plan)
          })
        }
      } catch (error) {
        boardWarning = ` Cảnh báo: chưa đồng bộ được bảng Shared Tasks (${error?.message || String(error)}); kế hoạch vẫn đã được duyệt.`
        ctx.logger?.warn?.(`Mission: đồng bộ bảng Shared Tasks thất bại sau khi người dùng duyệt: ${error?.message || String(error)}`)
      }

      syncGoalOnApprove(agent, plan)

      const readyIds = readyTasksOf(plan).map(t => t.id)
      const boardLine = boardWarning || ` (${tasks.length} task đã được tạo trên bảng Shared Tasks)`
      return {
        status: 'approved',
        approved: true,
        ready_task_ids: readyIds,
        feedback: '',
        message: `Người dùng đã DUYỆT kế hoạch Mission${boardLine}. Các task sẵn sàng chạy ngay: ${readyIds.join(', ')}. Hãy gọi mission_dispatch ngay ở bước tiếp theo!`,
      }
    } finally {
      if (plan) {
        plan.inFlightReview = false
        plan.reviewStartedAt = null
      }
    }
  }

  const GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
  const isSha = value => typeof value === 'string' && GIT_SHA_RE.test(value.trim())

  async function resolveTaskHead(repoRoot, task) {
    const fromSummary = task?.gitSummary?.head
    if (isSha(fromSummary)) return fromSummary.trim()
    const branch = task?.gitSummary?.branch ?? task?.branch ?? null
    if (!branch) return null
    return resolveGitRev(repoRoot, `refs/heads/${branch}`)
  }

  function completedWorktreeEntries(plan, taskIds) {
    const ids = Array.isArray(taskIds) && taskIds.length > 0 ? new Set(taskIds) : null
    return topologicalTaskOrder(plan.tasks ?? [])
      .filter(task => task.mode === 'worktree' && task.status === 'completed')
      .filter(task => !ids || ids.has(task.id))
      .map(task => {
        const wt = plan.worktrees?.[task.id] ?? null
        return {
          task,
          taskId: task.id,
          branch: task.gitSummary?.branch ?? task.branch ?? wt?.branch ?? null,
          taskHead: isSha(task.gitSummary?.head) ? task.gitSummary.head.trim() : null,
          baseHead: wt?.baseHead ?? task.gitSummary?.baseHead ?? null,
          worktreePath: wt?.worktreeTop ?? task.worktree ?? null,
          writeScopes: Array.isArray(task.writeScopes) ? task.writeScopes : [],
        }
      })
  }

  /** Provision (or reuse) the mission-owned integration branch/worktree. */
  async function ensurePlanIntegration(agent, plan, { baseHead = null, persistState = true } = {}) {
    if (plan.integration?.worktreePath && existsSync(plan.integration.worktreePath)) return plan.integration
    const rootCwd = cwdOf(agent)
    const wtRoot = resolveWorktreeRoot(agent)
    if (!wtRoot) throw new Error('Không xác định được thư mục gốc worktree của Mission để tạo integration branch.')
    const repo = await inspectGitRepo(rootCwd)
    if (!repo.isGitRepo || repo.isBare || !repo.head) {
      throw new Error(`Không thể tạo integration worktree vì "${rootCwd}" không phải Git repository đã có commit HEAD.`)
    }
    const info = await ensureIntegrationWorktree(rootCwd, {
      worktreeRoot: wtRoot,
      sessionId: agent.session.id,
      missionId: plan.id,
      baseHead: plan.integration?.baseHead ?? baseHead ?? repo.head,
    })
    plan.integration = {
      repoRoot: info.repoRoot,
      baseHead: plan.integration?.baseHead ?? info.baseHead,
      branch: info.branch,
      worktreePath: info.worktreePath,
      headSha: info.headSha,
      integratedTasks: plan.integration?.integratedTasks ?? {},
      conflicts: plan.integration?.conflicts ?? {},
      pendingMerge: plan.integration?.pendingMerge ?? null,
    }
    if (persistState) persist(agent, plan)
    return plan.integration
  }

  function markIntegrationAdvanced(plan, nextHead) {
    const previousHead = plan.integration?.headSha ?? null
    plan.integration.headSha = nextHead
    if (nextHead && previousHead && previousHead !== nextHead) {
      // Any new integrated commit invalidates milestone receipts: cumulative
      // final acceptance must be proven on the latest head, not waived.
      plan.milestoneValidations = {}
      syncMilestoneStatuses(plan)
    }
    if (plan.validatedHeadSha && plan.validatedHeadSha !== nextHead) {
      // A prior PASS no longer describes the integrated tree.
      plan.validatedCycle = -1
    }
  }

  /**
   * Serially integrate completed worktree branches (topological `blocked_by`
   * order) into the mission integration worktree. Never mutates Lead checkout.
   */
  async function integrateTaskSet(agent, plan, taskIds = null, { auto = false } = {}) {
    const rootCwd = cwdOf(agent)
    const repo = await inspectGitRepo(rootCwd)
    const result = {
      integrated: [],
      alreadyIntegrated: [],
      conflicts: [],
      outOfScope: [],
      skipped: [],
      auto,
    }
    const entries = completedWorktreeEntries(plan, taskIds)
    if (entries.length === 0) {
      return { ...result, integrationBranch: plan.integration?.branch ?? null, integrationHead: plan.integration?.headSha ?? null }
    }

    // Resolve heads first: entries without commits need no integration worktree.
    for (const entry of entries) {
      if (!entry.taskHead) entry.taskHead = await resolveTaskHead(repo.topLevel, entry.task)
    }

    let integration = plan.integration
    let lockRunId = null
    try {
      for (const entry of entries) {
        const { task } = entry
        const head = entry.taskHead
        if (!head) {
          result.skipped.push({ taskId: entry.taskId, reason: 'không có commit trên nhánh task' })
          continue
        }
        if (task.integrationStatus === INTEGRATION_TASK_STATUS.conflict) {
          result.conflicts.push({
            taskId: entry.taskId,
            branch: entry.branch,
            files: Array.isArray(task.conflictFiles) ? [...task.conflictFiles] : [],
            message: 'task đã ở trạng thái conflict; hãy sửa/xoá conflict trong worktree rồi chạy lại',
          })
          continue
        }

        const record = integration?.integratedTasks?.[entry.taskId] ?? null
        const integratedHead = integration?.headSha ?? null
        const alreadyIntegrated = (record && record.taskHead === head)
          || (integratedHead ? await isCommitAncestor(repo.topLevel, head, integratedHead) : false)
        if (alreadyIntegrated) {
          task.integrationStatus = INTEGRATION_TASK_STATUS.integrated
          task.integratedHead = integratedHead ?? head
          task.conflictFiles = []
          if (integration?.conflicts) delete integration.conflicts[entry.taskId]
          result.alreadyIntegrated.push({ taskId: entry.taskId, headSha: task.integratedHead })
          continue
        }

        // Cleanliness: no uncommitted tracked/untracked edits. Disposable ignored
        // build caches are fine; unknown ignored files are local data, not commits.
        if (entry.worktreePath && existsSync(entry.worktreePath)) {
          const state = await summarizeWorktreeState(entry.worktreePath, entry.baseHead)
          if (!state) {
            result.skipped.push({ taskId: entry.taskId, reason: 'không đọc được trạng thái Git của worktree' })
            continue
          }
          if (state.dirtyFiles.length > 0) {
            result.skipped.push({ taskId: entry.taskId, reason: `còn ${state.dirtyFiles.length} tệp chưa commit trong worktree` })
            continue
          }
        }

        // P0-7: post-task diff must stay inside declared write_scopes.
        if (entry.writeScopes.length > 0) {
          const diffCwd = entry.worktreePath && existsSync(entry.worktreePath) ? entry.worktreePath : repo.topLevel
          const baseSha = entry.baseHead ?? plan.integration?.baseHead ?? repo.head
          const scopeCheck = await checkTaskScopeDiff(diffCwd, baseSha, head, entry.writeScopes)
          if (scopeCheck.enforced && !scopeCheck.ok) {
            task.integrationStatus = INTEGRATION_TASK_STATUS.outOfScope
            task.scopeViolation = { violatingPaths: scopeCheck.violatingPaths, checkedAt: now() }
            result.outOfScope.push({
              taskId: entry.taskId,
              violatingPaths: scopeCheck.violatingPaths,
              checkedPaths: scopeCheck.checkedPaths,
            })
            continue
          }
        }

        integration = await ensurePlanIntegration(agent, plan, { persistState: false })
        if (!lockRunId) {
          lockRunId = `int-${token()}`
          await acquireLock(integration.worktreePath, {
            worktreeRoot: resolveWorktreeRoot(agent),
            runId: lockRunId,
            taskId: entry.taskId,
            missionId: plan.id,
          })
        }

        const before = integration.headSha
        // Journal the candidate before merging so an HMR/crash mid-merge leaves
        // an auditable record of exactly which refs were being combined.
        integration.pendingMerge = {
          taskId: entry.taskId,
          branch: entry.branch,
          taskHead: head,
          integrationHead: before,
          at: now(),
        }
        await persist(agent, plan)
        const merged = await mergeTaskBranch({
          repoRoot: integration.repoRoot,
          integrationWorktree: integration.worktreePath,
          integrationHead: before,
          branch: entry.branch,
          taskHead: head,
        })
        integration.pendingMerge = null

        if (merged.status === 'integrated' || merged.status === 'already') {
          markIntegrationAdvanced(plan, merged.headSha ?? before)
          task.integrationStatus = INTEGRATION_TASK_STATUS.integrated
          task.integratedHead = plan.integration.headSha
          task.conflictFiles = []
          task.scopeViolation = null
          task.changedFiles = Array.isArray(merged.files) ? merged.files : []
          integration.integratedTasks[entry.taskId] = {
            branch: entry.branch,
            taskHead: head,
            integratedHead: plan.integration.headSha,
            mergedAt: now(),
            files: task.changedFiles,
          }
          delete integration.conflicts[entry.taskId]
          if (merged.status === 'already') {
            result.alreadyIntegrated.push({ taskId: entry.taskId, headSha: plan.integration.headSha })
          } else {
            result.integrated.push({
              taskId: entry.taskId,
              branch: entry.branch,
              taskHead: head,
              integrationHead: plan.integration.headSha,
              files: task.changedFiles,
              fastForward: Boolean(merged.fastForward),
            })
          }
        } else if (merged.status === 'conflict') {
          plan.integration.headSha = merged.headSha ?? before
          task.integrationStatus = INTEGRATION_TASK_STATUS.conflict
          task.conflictFiles = merged.conflictFiles
          integration.conflicts[entry.taskId] = {
            branch: entry.branch,
            taskHead: head,
            files: merged.conflictFiles,
            message: merged.message,
            at: now(),
          }
          result.conflicts.push({
            taskId: entry.taskId,
            branch: entry.branch,
            files: merged.conflictFiles,
            message: merged.message,
            aborted: merged.aborted !== false,
          })
        } else {
          result.skipped.push({ taskId: entry.taskId, reason: merged.message || 'merge thất bại' })
        }
      }
    } finally {
      if (lockRunId && integration?.worktreePath) {
        await Promise.resolve(releaseLock(integration.worktreePath, {
          runId: lockRunId,
          worktreeRoot: resolveWorktreeRoot(agent),
        })).catch(ignore)
      }
      if (integration) persist(agent, plan)
      syncMissionArtifacts(agent, plan, 'plan')
    }

    return {
      ...result,
      integrationBranch: plan.integration?.branch ?? null,
      integrationHead: plan.integration?.headSha ?? null,
    }
  }

  /**
   * P0-1 lineage: before branching a dependent worktree task, make sure every
   * completed worktree prerequisite is integrated (or already in Lead HEAD).
   * Clean in-scope prerequisites are auto-integrated; conflict/out-of-scope
   * prerequisites block the dependent with an actionable message.
   */
  async function prepareWorktreeLineage(agent, plan, task) {
    const deps = (task.blockedBy ?? [])
      .map(id => (plan.tasks ?? []).find(candidate => candidate.id === id))
      .filter(dep => dep && dep.mode === 'worktree' && dep.status === 'completed')
    if (deps.length === 0) return null

    const rootCwd = cwdOf(agent)
    const repo = await inspectGitRepo(rootCwd)
    if (!repo.isGitRepo || repo.isBare || !repo.head) {
      return 'không xác định được Git repository/HEAD của Lead để chuẩn bị lineage cho task phụ thuộc'
    }
    const pending = []
    for (const dep of deps) {
      const head = await resolveTaskHead(repo.topLevel, dep)
      if (!head) continue
      if (dep.integrationStatus === INTEGRATION_TASK_STATUS.conflict) {
        return `task phụ thuộc "${dep.id}" đang CONFLICT (${(dep.conflictFiles ?? []).join(', ') || 'chưa rõ tệp'}); hãy xử lý conflict và chạy mission_integrate lại trước khi chạy "${task.id}"`
      }
      if (dep.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope) {
        return `task phụ thuộc "${dep.id}" vi phạm write_scopes (${(dep.scopeViolation?.violatingPaths ?? []).join(', ') || 'chưa rõ tệp'}); hãy sửa/chạy lại trong phạm vi hoặc re-plan trước khi chạy "${task.id}"`
      }
      const mergedIntoLead = await isCommitAncestor(repo.topLevel, head, repo.head)
      if (mergedIntoLead) continue
      if (plan.integration?.headSha && await isCommitAncestor(repo.topLevel, head, plan.integration.headSha)) continue
      pending.push(dep.id)
    }
    if (pending.length === 0) return null

    const integrated = await integrateTaskSet(agent, plan, pending, { auto: true })
    if (integrated.conflicts.length > 0) {
      return `tự động tích hợp task phụ thuộc thất bại do CONFLICT: ${integrated.conflicts.map(c => `${c.taskId} (${c.files.join(', ') || 'không rõ tệp'})`).join('; ')}. Hãy xử lý và chạy mission_integrate trước.`
    }
    if (integrated.outOfScope.length > 0) {
      return `tự động tích hợp task phụ thuộc thất bại vì vi phạm write_scopes: ${integrated.outOfScope.map(c => `${c.taskId} (${c.violatingPaths.join(', ')})`).join('; ')}.`
    }
    if (integrated.skipped.length > 0) {
      return `không thể tích hợp task phụ thuộc: ${integrated.skipped.map(c => `${c.taskId} (${c.reason})`).join('; ')}.`
    }
    return null
  }

  /** Effective HEAD bound to the current integrated tree. */
  async function resolveCurrentMissionHead(agent, plan) {
    if (plan.integration?.worktreePath && existsSync(plan.integration.worktreePath)) {
      const head = await resolveGitHead(plan.integration.worktreePath)
      if (head) return { headSha: head, worktreePath: plan.integration.worktreePath, source: 'integration' }
    }
    const rootCwd = cwdOf(agent)
    const repo = await inspectGitRepo(rootCwd)
    return { headSha: repo.isGitRepo && !repo.isBare ? repo.head : null, worktreePath: rootCwd, source: 'lead' }
  }

  async function integrateTasks(agent, { taskIds } = {}) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được tích hợp kết quả worktree.')
    const sessionId = agent.session.id
    let plan
    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      ensureLegacyMilestones(plan)
      if (!plan || !plan.approved) throw new Error('Kế hoạch Mission chưa được duyệt.')
      if (plan.phase === 'completed') throw new Error('Mission này đã đóng.')
      if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')
      if (plan.completing) throw new Error('Mission đang trong quá trình đóng (seal).')
      if ([...plan.jobs].some(job => job.role === 'validator')) {
        throw new Error('Validator đang chạy; không thể tích hợp. Hãy đợi Validator hoàn tất.')
      }
      const ids = Array.isArray(taskIds) ? [...new Set(taskIds.map(id => String(id ?? '').trim()).filter(Boolean))] : []
      if (ids.length > 0) {
        for (const id of ids) {
          const task = (plan.tasks ?? []).find(candidate => candidate.id === id)
          if (!task) throw new Error(`Không tìm thấy task "${id}" trong kế hoạch Mission.`)
          if (task.mode !== 'worktree') throw new Error(`Task "${id}" là readonly, không có nhánh worktree để tích hợp.`)
          if (task.status !== 'completed') throw new Error(`Task "${id}" chưa hoàn tất (status=${task.status}).`)
        }
      }
      const hasCompletedWorktree = (plan.tasks ?? []).some(task => task.mode === 'worktree' && task.status === 'completed')
      if (!hasCompletedWorktree) {
        throw new Error('Chưa có task worktree nào hoàn tất để tích hợp.')
      }
    })

    const result = await withPlanLock(sessionId, async () => {
      const current = getPlan(agent)
      if (current !== plan) throw new Error('Mission đã thay đổi; hãy thử lại.')
      return integrateTaskSet(agent, plan, taskIds)
    })

    const lines = []
    if (result.integrated.length > 0) {
      lines.push(`Đã tích hợp ${result.integrated.length} task: ${result.integrated.map(item => `${item.taskId} → ${String(item.integrationHead).slice(0, 12)}`).join(', ')}.`)
    }
    if (result.alreadyIntegrated.length > 0) {
      lines.push(`Đã có sẵn trong integration branch: ${result.alreadyIntegrated.map(item => item.taskId).join(', ')}.`)
    }
    if (result.conflicts.length > 0) {
      lines.push(`CONFLICT (giữ nguyên nhánh Worker, đã abort merge): ${result.conflicts.map(item => `${item.taskId} [${item.files.join(', ') || 'không rõ tệp'}]`).join('; ')}.`)
    }
    if (result.outOfScope.length > 0) {
      lines.push(`OUT_OF_SCOPE (giữ ngoài integration): ${result.outOfScope.map(item => `${item.taskId} [${item.violatingPaths.join(', ') || 'không rõ tệp'}]`).join('; ')}.`)
    }
    if (result.skipped.length > 0) {
      lines.push(`Bỏ qua: ${result.skipped.map(item => `${item.taskId} (${item.reason})`).join('; ')}.`)
    }
    if (lines.length === 0) lines.push('Không có thay đổi mới cần tích hợp.')

    return {
      integrated: result.integrated,
      already_integrated: result.alreadyIntegrated,
      conflicts: result.conflicts,
      out_of_scope: result.outOfScope,
      skipped: result.skipped,
      integration_branch: result.integrationBranch,
      integration_head: result.integrationHead,
      message: `${lines.join(' ')} Integration branch: ${result.integrationBranch ?? '(chưa tạo)'} @ ${String(result.integrationHead ?? '').slice(0, 12) || '—'}. Hãy gọi mission_validate khi mọi task worktree đã được tích hợp.`,
    }
  }

  async function dispatchTasks(agent, { taskIds, retryNotes, limit } = {}, signal) {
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
    const taskBaseRefs = new Map()

    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      ensureLegacyMilestones(plan)
      if (!plan || !plan.approved) throw new Error('Kế hoạch Mission chưa được duyệt. Hãy gọi mission_propose_plan trước.')
      if (plan.phase === 'completed') throw new Error('Mission này đã nghiệm thu và đóng.')
      if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')
      if (plan.completing) throw new Error('Mission đang trong quá trình đóng (seal); không thể cấp phát thêm Worker.')
      if (plan.validatingStarting || [...plan.jobs].some(job => job.role === 'validator')) {
        throw new Error('Validator đang chạy; hãy đợi Validator hoàn tất trước khi cấp phát Worker.')
      }
      startGen = plan.generation

      const byId = new Map(plan.tasks.map(t => [t.id, t]))
      let candidates
      if (Array.isArray(taskIds) && taskIds.length > 0) {
        const uniqueIds = [...new Set(taskIds.map(id => String(id ?? '').trim()).filter(Boolean))]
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
          const unmet = t.blockedBy.filter(dep => byId.get(dep)?.status !== 'completed')
          if (unmet.length > 0) {
            throw new Error(`Task "${id}" vẫn đang chờ các task phụ thuộc hoàn thành: ${unmet.join(', ')}.`)
          }
          return t
        })
      } else {
        candidates = readyTasksOf(plan)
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

      const cfg = safeConfigSnapshot()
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
      // so a dependent Worker always starts from its prerequisite's integrated tree.
      for (const task of [...toStart]) {
        if (task.mode !== 'worktree') continue
        const issue = await prepareWorktreeLineage(agent, plan, task)
        if (issue) {
          plan.dispatchingTasks.delete(task.id)
          toStart = toStart.filter(candidate => candidate !== task)
          preflightFailures.push({ task_id: task.id, error: issue })
          continue
        }
        taskBaseRefs.set(task.id, plan.integration?.headSha ?? null)
      }
    })

    if (earlyReturn) return earlyReturn
    if (toStart.length === 0 && preflightFailures.length > 0) {
      throw new Error(preflightFailures.map(failure => `${failure.task_id}: ${failure.error}`).join('; '))
    }

    const releaseAllReservations = () => {
      for (const t of toStart) plan.dispatchingTasks.delete(t.id)
    }

    let live
    let rootCwd
    try {
      const cfg = safeConfigSnapshot()
      await ensureTeamsEnabled(agent, signal, { autoEnableTeams: cfg.autoEnableTeams })
      if (!usable(agent, plan, signal) || plan.generation !== startGen) {
        throw new Error('Cổng nhận việc của Mission đã đóng hoặc thay đổi trong lúc bật Agent Teams.')
      }
      live = await validateLiveConfig(ctx, config, agent, signal)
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

    for (const task of toStart) {
      let wtInfo = null
      let targetCwd = rootCwd
      let leaseKey = null
      let lockAcquired = false
      let job = null
      let assignedTier = null
      const runId = `wk-${token()}`
      const wtRoot = resolveWorktreeRoot(agent)
      const prevSnapshot = {
        status: task.status,
        workerName: task.workerName,
        worktree: task.worktree,
        branch: task.branch,
        attempts: task.attempts,
        route: task.route,
        integrationStatus: task.integrationStatus ?? null,
        integratedHead: task.integratedHead ?? null,
        conflictFiles: task.conflictFiles ?? null,
        scopeViolation: task.scopeViolation ?? null,
        changedFiles: task.changedFiles ?? null,
      }

      const rollbackTaskFields = () => {
        task.status = prevSnapshot.status
        task.workerName = prevSnapshot.workerName
        task.worktree = prevSnapshot.worktree
        task.branch = prevSnapshot.branch
        task.attempts = prevSnapshot.attempts
        task.route = prevSnapshot.route
        task.integrationStatus = prevSnapshot.integrationStatus
        task.integratedHead = prevSnapshot.integratedHead
        task.conflictFiles = prevSnapshot.conflictFiles
        task.scopeViolation = prevSnapshot.scopeViolation
        task.changedFiles = prevSnapshot.changedFiles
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
          wtInfo = await ensureWorktree(rootCwd, {
            worktreeRoot: wtRoot,
            sessionId,
            missionId: plan.id,
            taskId: task.id,
            baseRef: taskBaseRefs.get(task.id) ?? null,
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

        const workerName = makeSubagentName('worker', task.id)
        const prompt = buildWorkerPrompt(plan, task, wtInfo, retryNotes)
        job = {
          runId,
          name: workerName,
          role: 'worker',
          mode: task.mode,
          taskId: task.id,
          route: tierRoute(assignedTier),
          cwd: targetCwd,
          worktreeTop: wtInfo?.worktreeTop ?? null,
          leaseKey,
          lockAcquired,
          state: 'running',
          childId: null,
          sessionId,
          startedAt: now(),
          deadlineMs: live.workerTimeoutMs,
          timer: null,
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
        job.start = Promise.resolve().then(async () => {
          startSignal.throwIfAborted()
          if (!usable(agent, plan, startSignal) || plan.generation !== startGen) {
            throw new Error('Cổng Mission đã đóng trước khi khởi chạy Worker.')
          }

          let candidate = assignedTier
          let lastRouteError = null
          const tried = new Set()
          while (candidate) {
            const key = routeKey(candidate)
            if (tried.has(key)) break
            tried.add(key)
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
                autoEnableTeams: live.autoEnableTeams,
                signal: startSignal,
              })
              job.route = {
                ...tierRoute(candidate),
                ...(candidate.priority === undefined ? {} : { priority: candidate.priority }),
              }
              return activation
            } catch (error) {
              // Only route/model/provider rejections are failover-eligible; user
              // aborts, worktree problems, gate closures and duplicate names are
              // real failures that must surface unchanged.
              if (startSignal.aborted || !isRouteSelectionFailure(error)) throw error
              lastRouteError = error
              markPoolTierDegraded(ctx, plan, candidate, error, now())
              candidate = nextPoolTier()
              if (candidate) consumeSlot(candidate)
            }
          }

          const detail = lastRouteError?.message ? String(lastRouteError.message) : 'không rõ lỗi route'
          throw new Error(
            `Không thể khởi chạy Worker trên bất kỳ model nào còn khả dụng trong Worker Pool. Lỗi route cuối: ${detail}`,
          )
        })

        const activation = await job.start
        if (!activation || typeof activation.dispose !== 'function' || typeof activation.result?.then !== 'function') {
          throw new Error('Dịch vụ subagent trả về activation không hợp lệ.')
        }
        job.activation = activation
        job.childId = activation.childId ?? null
        job.name = activation.name || workerName

        // Check gate BEFORE mutating task fields or attaching `.then` (BUG-P1-03).
        if (!usable(agent, plan, startSignal) || job.stopping || plan.generation !== startGen) {
          const stopRes = await stopJob(job, 'gate-closed', live.disposeGraceMs)
          finish(agent, plan, job, { reason: 'aborted', text: 'Mission đóng trong lúc khởi tạo Worker.' }, {
            terminalState: stopRes?.outcome === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'stopped',
          })
          throw new Error('Mission đã tạm dừng/đóng ngay trong lúc khởi tạo Worker.')
        }

        trackReadonlyChild(job)
        task.status = 'in_progress'
        task.workerName = job.name
        task.worktree = targetCwd
        task.branch = wtInfo?.branch ?? null
        task.route = job.route ? { ...job.route } : null
        task.attempts = (task.attempts ?? 0) + 1
        plan.phase = 'executing'
        if (!bumpedCycle) {
          plan.validationCycle++
          bumpedCycle = true
        }
        armJobDeadline(agent, plan, job, live.workerTimeoutMs, live.disposeGraceMs)
        persist(agent, plan)

        await syncTeamTaskOnStart(agent, task, activation.childId, startSignal)

        job.settled = activation.result.then(
          async res => {
            if (job.finished || job.terminalSettled) return
            let sum = { reason: 'error', text: '' }
            let okRun = false
            try {
              sum = summarize(res)
              okRun = sum.reason === 'completed'
              if (task.mode === 'worktree' && wtInfo?.worktreeTop) {
                task.gitSummary = await summarizeWorktreeState(wtInfo.worktreeTop, wtInfo.baseHead).catch(() => null)
                // P0-7: surface scope violations immediately (also re-checked at integration).
                if (okRun && task.gitSummary?.head && Array.isArray(task.writeScopes) && task.writeScopes.length > 0) {
                  const scopeCheck = await checkTaskScopeDiff(
                    wtInfo.worktreeTop,
                    task.gitSummary.baseHead ?? wtInfo.baseHead,
                    task.gitSummary.head,
                    task.writeScopes,
                  ).catch(() => null)
                  if (scopeCheck?.enforced && !scopeCheck.ok) {
                    task.integrationStatus = INTEGRATION_TASK_STATUS.outOfScope
                    task.scopeViolation = { violatingPaths: scopeCheck.violatingPaths, checkedAt: now() }
                  }
                }
              }
              if (job.finished || job.terminalSettled) return
              task.status = okRun ? 'completed' : 'failed'
              task.lastSummary = sum.text
              await syncTeamTaskOnFinish(agent, task, okRun)
              syncMissionArtifacts(agent, plan, 'plan')
            } catch (handlerErr) {
              ctx.logger?.warn?.(`Mission: lỗi xử lý kết quả Worker @${job.name}: ${handlerErr?.message || String(handlerErr)}`)
              task.status = 'failed'
              sum = { reason: 'error', text: handlerErr?.message || String(handlerErr) }
            } finally {
              const didFinish = finish(agent, plan, job, sum, { terminalState: 'settled' })
              if (didFinish) {
                enqueueLeadWake(agent, plan, {
                  role: 'worker',
                  name: job.name,
                  taskId: task.id,
                  stopReason: sum.reason,
                  summary: sum.text,
                  model: poolTierModel(job.route),
                  branch: task.gitSummary?.branch ?? task.branch ?? null,
                  commits: task.gitSummary?.commits?.length ?? 0,
                  dirtyCount: task.gitSummary?.dirtyFiles?.length ?? 0,
                  integrationStatus: task.integrationStatus ?? null,
                  conflictFiles: Array.isArray(task.conflictFiles) ? task.conflictFiles : [],
                  violatingPaths: task.scopeViolation?.violatingPaths ?? [],
                }, { immediate: plan.jobs.size === 0 })
              }
            }
          },
          async errReason => {
            if (job.finished || job.terminalSettled) return
            const msg = errReason?.message ? String(errReason.message) : ''
            try {
              if (!job.finished) {
                task.status = 'failed'
                if (msg) task.lastSummary = msg
                await syncTeamTaskOnFinish(agent, task, false)
              }
            } catch (handlerErr) {
              ctx.logger?.warn?.(`Mission: lỗi xử lý thất bại Worker @${job.name}: ${handlerErr?.message || String(handlerErr)}`)
            } finally {
              const didFinish = finish(agent, plan, job, { reason: 'error', text: msg }, { terminalState: 'settled' })
              if (didFinish) {
                enqueueLeadWake(agent, plan, {
                  role: 'worker',
                  name: job.name,
                  taskId: task.id,
                  stopReason: 'error',
                  summary: msg,
                  model: poolTierModel(job.route),
                }, { immediate: plan.jobs.size === 0 })
              }
            }
          },
        ).catch(unhandled => {
          ctx.logger?.warn?.(`Mission: ngoại lệ cuối trên Worker @${job.name}: ${unhandled?.message || String(unhandled)}`)
        })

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
            finish(agent, plan, job, { reason: 'error', text: error?.message ?? '' }, { terminalState: 'stopped' })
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
      'Khi các Worker hoàn thành, kết quả sẽ tự động được gộp và gửi về đánh thức phiên Lead. Hãy kết thúc lượt hiện tại để chờ báo cáo từ các Worker.',
    ]
    return {
      started,
      failed,
      deferred_task_ids: deferred,
      running_count: plan.jobs.size,
      message: summaryLines.join('\n'),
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
    let live = null
    let kindPlan = null
    let attemptAtStart = null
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
      const attemptsRun = plan.attemptsRun ?? roundsUsed
      if (attemptsRun >= maxRounds || roundsUsed >= maxRounds) {
        throw new Error(
          `Đã dùng hết ngân sách kiểm định ${Math.max(attemptsRun, roundsUsed)}/${maxRounds} lượt (roundsUsed=${roundsUsed}, attemptsRun=${attemptsRun}). `
          + 'Mọi verdict ERROR/timeout đều tính vào trần này. Hãy gọi mission_complete ngay để hiển thị thẻ quyết định cho người dùng chọn "Chấp nhận & Đóng Mission (kèm cảnh báo)" hoặc "Chạy thêm 1 vòng kiểm định".',
        )
      }

      const milestones = sortedMilestones(plan)
      if (milestones.length === 0) throw new Error('Mission chưa có milestone nào; hãy lập kế hoạch lại.')
      if (milestoneId !== null && milestoneId !== undefined && milestoneId !== '') {
        const requested = String(milestoneId).trim()
        if (!milestones.some(m => m.id === requested)) {
          throw new Error(`Milestone "${requested}" không tồn tại trong kế hoạch Mission.`)
        }
        targetMilestoneId = requested
      } else {
        targetMilestoneId = defaultValidationMilestoneId(plan)
        if (!targetMilestoneId) {
          throw new Error(
            'Không còn milestone nào sẵn sàng kiểm định: mọi milestone đã validated hoặc milestone kế tiếp chưa hoàn tất task. '
            + 'Hãy dispatch/hoàn tất task của milestone hiện tại, hoặc gọi mission_complete nếu tất cả đã validated.',
          )
        }
      }
      const targetRecord = plan.milestoneValidations?.[targetMilestoneId]
      if (targetRecord?.status === 'validated') {
        throw new Error(`Milestone ${targetMilestoneId} đã được cả hai validator xác nhận; không cần chạy lại.`)
      }
      const targetTasks = (plan.tasks ?? []).filter(task => (task.milestoneId ?? DEFAULT_MILESTONE_ID) === targetMilestoneId)
      if (targetTasks.length === 0) throw new Error(`Milestone ${targetMilestoneId} không có task nào để kiểm định.`)
      const incomplete = targetTasks.filter(task => task.status !== 'completed')
      if (incomplete.length > 0) {
        throw new Error(`Chưa thể kiểm định milestone ${targetMilestoneId}: còn ${incomplete.length} task chưa hoàn tất (${incomplete.map(t => `${t.id}:${t.status}`).join(', ')}).`)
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
        safeReportPath = assertReportPathContained(rawReportPath, {
          rootCwd,
          reportsDir: store.reportsDir,
          maxBytes: MAX_REPORT_FILE_BYTES,
        })
        fileContent = readReportFileSingleFd(safeReportPath)
        if (!fileContent.trim()) {
          throw new Error(`Tệp báo cáo tại "${rawReportPath}" chỉ chứa khoảng trắng.`)
        }
      }

      const cfg = safeConfigSnapshot()
      await ensureTeamsEnabled(agent, signal, { autoEnableTeams: cfg.autoEnableTeams })
      if (!usable(agent, plan, signal) || plan.generation !== startGen) {
        throw new Error('Mission đã đóng hoặc tạm dừng trước khi khởi chạy Validator.')
      }
      live = await validateLiveConfig(ctx, config, agent, signal)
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
      const completedWorktreeTasks = (plan.tasks ?? []).filter(t => t.mode === 'worktree' && t.status === 'completed')
      if (completedWorktreeTasks.length > 0) {
        const entries = completedWorktreeTasks.map(t => ({
          taskId: t.id,
          branch: t.gitSummary?.branch ?? t.branch ?? plan.worktrees?.[t.id]?.branch ?? null,
          headSha: t.gitSummary?.head ?? null,
          baseHead: plan.worktrees?.[t.id]?.baseHead ?? t.gitSummary?.baseHead ?? null,
          worktreePath: plan.worktrees?.[t.id]?.worktreeTop ?? t.worktree ?? null,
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
            }
          }
        } else if (Object.keys(plan.worktrees ?? {}).length > 0) {
          const mergeCheck = await inspectUnmergedWorktrees(rootCwd, plan.worktrees)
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
        }
      }
      const integrationPromptContext = validationTarget.source === 'integration'
        ? {
          branch: plan.integration.branch,
          headSha: validationTarget.headSha,
          worktreePath: validationTarget.worktreePath,
        }
        : null

      // P0-5: reserve exactly ONE attempt per `mission_validate` round. Both
      // Scrutiny and User Testing run inside that attempt, so maxValidationRounds
      // still means N full dual rounds before escalation.
      await withPlanLock(sessionId, async () => {
        if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen
          || plan.phase === 'completed' || plan.paused) {
          throw new Error('Mission đã đóng hoặc tạm dừng trước khi đặt trước lượt kiểm định.')
        }
        const currentRounds = plan.roundsUsed ?? plan.validationAttempts ?? 0
        const currentAttempts = plan.attemptsRun ?? currentRounds
        if (currentAttempts >= maxRounds || currentRounds >= maxRounds) {
          throw new Error(
            `Đã dùng hết ngân sách kiểm định ${Math.max(currentAttempts, currentRounds)}/${maxRounds} lượt; không thể khởi chạy thêm Validator. `
            + 'Hãy gọi mission_complete để mở thẻ quyết định của người dùng.',
          )
        }
        plan.attemptsRun = currentAttempts + 1
        attemptAtStart = plan.attemptsRun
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
      if (snapshotPath) {
        try { artifactsFor(sessionId)?.mirrorReport({ kind: 'candidate', runId, sourcePath: snapshotPath }) } catch { /* best-effort */ }
      }

      const milestone = milestoneOf(plan, targetMilestoneId)
      const contractAssertions = requiredAssertionsFor(plan, { milestoneId: targetMilestoneId })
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
        },
        focusAreas,
      )

      const artifactsDir = plan.artifactsDir ?? artifactsFor(sessionId)?.dir ?? null
      const buildKindPrompt = kind => {
        const assertions = contractAssertions.filter(assertion =>
          assertion.verifier === kind || assertion.verifier === 'both')
        const assertionBlock = assertions.length > 0
          ? [
            '',
            `ASSERTION EVIDENCE REQUIRED FOR ${kind.toUpperCase()} (milestone ${targetMilestoneId} — ${milestone?.title ?? ''}):`,
            ...assertions.map(assertion =>
              `- \`${assertion.id}\`${assertion.required !== false ? ' [required]' : ''}: ${assertion.description}`
              + `${assertion.verifyHint ? `\n  verify hint: ${assertion.verifyHint}` : ''}`),
            'Return `assertion_results` = [{ id, status: "pass" | "fail" | "blocked", evidence }] with concrete observed evidence for every required assertion. Missing/duplicate/unknown IDs or empty evidence are rejected (fail-closed).',
          ].join('\n')
          : '\nThis mission/milestone declares no assertions for this validator; return `assertion_results: []` and still record concrete verification evidence in summary.'
        const kindBlock = kind === 'scrutiny'
          ? [
            '',
            'SCRUTINY VALIDATOR (read-only code/diff audit):',
            '- You are the code-quality and contract-coverage reviewer. Inspect diffs, scope compliance, regressions, tests and the approved validation contract.',
            '- You may read the mission artifacts directory and the integrated worktree. Shell and file mutations are blocked.',
            '- Report optional durable `knowledge_notes` (architectural notes, pitfalls, conventions, verification tips) for knowledge.md.',
          ].join('\n')
          : [
            '',
            'USER TESTING VALIDATOR (black-box behavioral verification):',
            `- Verify behavior like a real user inside the isolated integration worktree${integrationWorktree ? ` \`${integrationWorktree}\`` : ' (no integration worktree exists; strict read-only fallback applies)'}.`,
            '- You may run bounded read-only verification commands (`bash`/`pwsh` only; `git commit/push/reset/checkout/clean`, file writes and remote commands are blocked).',
            '- Never edit tracked source files. Host verifies `git status --porcelain` afterwards and fails the round if tracked files changed.',
            '- Evidence must be concrete observed behavior (command + output, UI state, status codes), not a restatement of the claim.',
            '- Report optional durable `knowledge_notes` for knowledge.md.',
          ].join('\n')
        const artifactBlock = artifactsDir
          ? `\nMISSION ARTIFACTS: \`${artifactsDir}\` (plan.md, validation-contract.md, tasks.json, knowledge.md, reports/). Read them directly.`
          : ''
        const composed = `${basePrompt}\n${kindBlock}\n${assertionBlock}${artifactBlock}`
        return composed.length <= MAX_DISPATCH_PROMPT_CHARS
          ? composed
          : clipText(composed, MAX_DISPATCH_PROMPT_CHARS)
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
        const side = {
          kind,
          verdict: outcome.verdict ?? null,
          summary: outcome.summaryText ?? '',
          assertionResults: outcome.assertionResults ?? [],
          at: now(),
          headSha: validationTarget.headSha ?? null,
          planHash: plan.planHash ?? null,
          skipped: Boolean(outcome.skipped),
          ...(outcome.error ? { error: outcome.error } : {}),
        }
        if (kind === 'user_testing') plan.userTestingValidation = side
        else plan.scrutinyValidation = side
        recordMilestoneValidation(plan, targetMilestoneId, {
          kind,
          verdict: outcome.verdict ?? null,
          assertionResults: outcome.assertionResults ?? [],
          at: now(),
          headSha: validationTarget.headSha ?? null,
          planHash: plan.planHash ?? null,
          summary: outcome.summaryText ?? '',
          skipped: Boolean(outcome.skipped),
          error: outcome.error ?? null,
        })
        appendValidationHistory(plan, makeValidationHistoryEntry({
          kind,
          verdict: outcome.verdict ?? null,
          milestoneId: targetMilestoneId,
          round: nextRound,
          attempt: attemptAtStart,
          headSha: validationTarget.headSha ?? null,
          planHash: plan.planHash ?? null,
          assertionResults: outcome.assertionResults ?? [],
          summary: outcome.summaryText ?? '',
          at: now(),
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
          }
          const record = plan.milestoneValidations?.[targetMilestoneId]
          const milestoneValidated = record?.status === 'validated'
          const allPassed = isPassingValidatorVerdict(combined.verdict) && milestoneValidated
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
          plan.lastValidation = {
            validatorName: Object.values(roundState.results).map(result => result.name).filter(Boolean).join(' + ')
              || 'validator',
            validatorKind: roundState.mode === 'single' ? 'single' : roundState.requested,
            milestoneId: targetMilestoneId,
            stopReason: combined.verdict === 'ERROR' ? 'error' : 'completed',
            verdict: combined.verdict,
            summary: combinedSummary,
            blockers: [...new Set(blockers)].slice(0, 40),
            notes: [...new Set(notes)].slice(0, 40),
            assertionResults: mergeSideAssertions(),
            cycle: cycleAtStart,
            round: plan.roundsUsed,
            attempt: attemptAtStart,
            snapshotPath: snapshotPath ?? null,
            snapshotSha256: snapshotSha256 ?? null,
            validatedHeadSha: validationTarget.headSha ?? null,
            validatedPlanHash: plan.planHash ?? null,
            at: now(),
          }
          if (plan.phase === 'validating') plan.phase = 'executing'
          plan.validatingStarting = false
          persist(agent, plan)
          syncMissionArtifacts(agent, plan, 'validation')
          if (snapshotPath) {
            try { artifactsFor(sessionId)?.mirrorReport({ kind: 'validator', runId, sourcePath: snapshotPath }) } catch { /* best-effort */ }
          }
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
          }, { immediate: true })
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
            roundState.results[nextKind] = {
              verdict: 'ERROR',
              summaryText: error?.message ? String(error.message) : String(error),
              assertionResults: [],
              blockers: [],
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

      const startKind = async kind => {
        if (!usable(agent, plan, signal) || plan.generation !== startGen) {
          throw new Error('Mission đã đóng hoặc tạm dừng trước khi khởi chạy Validator.')
        }
        const route = kind === 'user_testing' ? kindPlan.routes.user_testing : kindPlan.routes.scrutiny
        const kindCwd = kind === 'user_testing' ? validatorCwd : validatorCwd
        const userTestingIsolated = kind === 'user_testing' && validationTarget.source === 'integration'
        const prompt = buildKindPrompt(kind)
        const name = makeSubagentName('validator', kind === 'user_testing' ? 'user-testing' : 'audit')
        const job = {
          runId: `${runId}-${kind}`,
          name,
          role: 'validator',
          mode: 'readonly',
          validatorKind: kind,
          taskId: null,
          route,
          cwd: kindCwd,
          integrationWorktree: userTestingIsolated ? integrationWorktree : null,
          targetHeadSha: validationTarget.headSha ?? null,
          targetHeadSource: validationTarget.source,
          milestoneId: targetMilestoneId,
          worktreeTop: null,
          leaseKey: null,
          lockAcquired: false,
          state: 'running',
          childId: null,
          sessionId,
          startedAt: now(),
          deadlineMs: live.validatorTimeoutMs,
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
        persist(agent, plan)

        const startSignal = AbortSignal.any([signal, job.ctrl.signal].filter(Boolean))
        job.start = Promise.resolve().then(() => {
          startSignal.throwIfAborted()
          if (!usable(agent, plan, startSignal) || plan.generation !== startGen) {
            throw new Error('Cổng Mission đã đóng trước khi khởi chạy Validator.')
          }
          return dispatch(ctx, { agent }, {
            role: 'validator',
            mode: 'readonly',
            route,
            prompt,
            name,
            label: `Mission · validator · ${kind}`,
            cwd: kindCwd,
            delivery: 'caller',
            outputSchema: VALIDATOR_OUTPUT_SCHEMA,
            autoEnableTeams: live.autoEnableTeams,
            signal: startSignal,
          })
        })

        const activation = await job.start
        if (!activation || typeof activation.dispose !== 'function' || typeof activation.result?.then !== 'function') {
          throw new Error('Dịch vụ subagent trả về Validator activation không hợp lệ.')
        }
        job.activation = activation
        job.childId = activation.childId ?? null
        job.name = activation.name || name

        if (!usable(agent, plan, startSignal) || job.stopping || plan.generation !== startGen) {
          const stopRes = await stopJob(job, 'gate-closed', live.disposeGraceMs)
          finish(agent, plan, job, { reason: 'aborted', text: 'Mission đóng trong lúc khởi tạo Validator.' }, {
            terminalState: stopRes?.outcome === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'stopped',
          })
          if (plan.phase === 'validating') plan.phase = 'executing'
          throw new Error('Mission đã tạm dừng/đóng trong lúc khởi tạo Validator.')
        }

        trackReadonlyChild(job)
        armJobDeadline(agent, plan, job, live.validatorTimeoutMs, live.disposeGraceMs)
        job.onTimeout = () => {
          if (roundState.finalized || roundState.results[kind]?.verdict) return
          void settleKind(kind, {
            verdict: 'ERROR',
            summaryText: `Validator ${kind} vượt quá giới hạn thời gian (${Math.round(live.validatorTimeoutMs / 1000)}s).`,
            assertionResults: [],
            blockers: [`${kind} timeout`],
            notes: [],
            stopReason: 'timeout',
            name: job.name,
          })
        }
        persist(agent, plan)

        job.settled = activation.result.then(
          async res => {
            if (job.finished || job.terminalSettled) return
            let outcome
            try {
              outcome = extractValidatorOutcome(res)
              outcome.name = job.name
              outcome.stopReason = outcome.sum.reason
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
              // Fail-closed assertion evidence evaluator.
              const verifier = kind === 'user_testing' ? 'user_testing' : 'scrutiny'
              const evaluation = validateAssertionResults({
                plan,
                milestoneId: targetMilestoneId,
                verifier,
                results: outcome.assertionResults ?? [],
              })
              if (!evaluation.ok) {
                const detail = evaluation.errors.slice(0, 20).join('; ')
                outcome = {
                  ...outcome,
                  verdict: isPassingValidatorVerdict(outcome.verdict) ? 'RETRY' : outcome.verdict,
                  blockers: [...(outcome.blockers ?? []), ...evaluation.errors].slice(0, 40),
                  summaryText: `${outcome.summaryText ?? ''}\n\n[ASSERTION EVIDENCE FAIL-CLOSED] ${detail}`.trim(),
                }
              }
              outcome.assertionResults = evaluation.results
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
            await settleKind(kind, outcome)
          },
          async errReason => {
            if (job.finished || job.terminalSettled) return
            const msg = errReason?.message ? String(errReason.message) : ''
            await settleKind(kind, {
              verdict: 'ERROR',
              summaryText: msg,
              assertionResults: [],
              blockers: [],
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
      return {
        validator_name: firstJob?.name ?? 'validator',
        model: kindPlan.kinds.map(kind => formatRoute(kindPlan.routes[kind])).join(' + '),
        cwd: validatorCwd,
        ...(snapshotPath ? { snapshot_path: snapshotPath } : {}),
        validation_round: nextRound,
        max_validation_rounds: maxRounds,
        milestone_id: targetMilestoneId,
        validator_kinds: kindPlan.kinds,
        message: `Đã khởi chạy ${kindPlan.kinds.map(kind => kind === 'user_testing' ? 'User Testing' : 'Scrutiny').join(' + ')} Validator (vòng ${nextRound}/${maxRounds}) cho milestone ${targetMilestoneId}`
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

  async function addFixTasks(agent, { tasks } = {}) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được thêm fix task Mission.')
    const sessionId = agent.session.id
    let plan
    let added = []
    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      ensureLegacyMilestones(plan)
      if (!plan || !plan.approved) throw new Error('Kế hoạch Mission chưa được duyệt.')
      if (plan.phase === 'completed') throw new Error('Mission này đã đóng.')
      if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')
      if (plan.completing) throw new Error('Mission đang trong quá trình đóng (seal).')
      if (plan.jobs.size > 0 || plan.dispatchingTasks.size > 0 || plan.validatingStarting) {
        throw new Error('Vẫn còn Worker/Validator đang chạy; hãy đợi hoàn tất rồi mới thêm fix task.')
      }
      added = appendFixTasks(plan, tasks, { at: now() })
      syncMissionArtifacts(agent, plan, 'plan')
      await persist(agent, plan)
    })
    const readyIds = new Set(readyTasksOf(plan).map(task => task.id))
    return {
      added: added.map(task => ({
        task_id: task.id,
        milestone_id: task.milestoneId,
        assertion_ids: [...task.assertionIds],
        mode: task.mode,
      })),
      ready_task_ids: added.filter(task => readyIds.has(task.id)).map(task => task.id),
      message: `Đã thêm ${added.length} fix task (${added.map(task => task.id).join(', ')}). Milestone tương ứng đã được reset để bắt buộc validate lại sau khi fix task hoàn tất; hãy gọi mission_dispatch cho các task sẵn sàng.`,
    }
  }

  async function completeMission(agent, { summary } = {}, exec) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được đóng Mission.')
    const sessionId = agent.session.id
    let plan
    let startCycle
    let startEpoch
    let startGen

    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      ensureLegacyMilestones(plan)
      if (!plan || !plan.approved) throw new Error('Chưa có Mission đã duyệt để đóng.')
      if (plan.phase === 'completed') throw new Error('Mission này đã được đóng trước đó.')
      if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause). Hãy mở lại trước khi đóng.')
      if (plan.completing) throw new Error('Mission đang trong quá trình nghiệm thu/đóng.')
      if (plan.jobs.size > 0 || plan.dispatchingTasks.size > 0 || plan.validatingStarting) {
        throw new Error('Vẫn còn Worker/Validator đang chạy; không thể đóng Mission.')
      }
      const incomplete = (plan.tasks ?? []).filter(t => t.status !== 'completed')
      if (incomplete.length > 0) {
        throw new Error(`Còn ${incomplete.length} task chưa hoàn tất (${incomplete.map(t => t.id).join(', ')}).`)
      }
      plan.completing = true
      startCycle = plan.validationCycle
      startEpoch = plan.epoch
      startGen = plan.generation
    })

    try {
      const milestones = sortedMilestones(plan)
      const missingMilestones = milestones.filter(milestone =>
        plan.milestoneValidations?.[milestone.id]?.status !== 'validated')
      const budgetExhausted = (plan.attemptsRun ?? 0) >= (plan.maxValidationRounds ?? defaultMaxValidationRounds)
        || (plan.roundsUsed ?? 0) >= (plan.maxValidationRounds ?? defaultMaxValidationRounds)
      if (milestones.length > 0 && missingMilestones.length > 0 && !budgetExhausted) {
        throw new Error(
          `Chưa thể đóng Mission: ${missingMilestones.length} milestone chưa được cả hai validator xác nhận `
          + `(${missingMilestones.map(m => m.id).join(', ')}). Hãy chạy mission_validate cho từng milestone còn lại trước khi seal.`,
        )
      }
      const passed = plan.validatedCycle === plan.validationCycle
        && isPassingValidatorVerdict(plan.lastValidation?.verdict)
        && !plan.lastValidationDiagnostic
      let sealedWithWarning = false
      let finalVerdict = plan.lastValidation?.verdict ?? 'PASS'
      let warningNote = ''

      // P0-1: a PASS verdict is bound to the exact integrated HEAD + plan hash.
      // Any later commit (integration or Lead HEAD) invalidates an ordinary seal.
      if (passed) {
        const current = await resolveCurrentMissionHead(agent, plan)
        if (plan.validatedPlanHash && plan.planHash && plan.validatedPlanHash !== plan.planHash) {
          plan.validatedCycle = -1
          plan.validatedHeadSha = null
          persist(agent, plan)
          throw new Error(
            'Kế hoạch Mission đã thay đổi sau lần kiểm định PASS (planHash khác). Không thể đóng Mission thường; hãy chạy mission_validate lại trên kế hoạch hiện tại.',
          )
        }
        if (plan.validatedHeadSha && current.headSha && plan.validatedHeadSha !== current.headSha) {
          plan.validatedCycle = -1
          persist(agent, plan)
          throw new Error(
            `Mã nguồn đã thay đổi sau lần kiểm định PASS: validatedHeadSha=${String(plan.validatedHeadSha).slice(0, 12)} nhưng HEAD hiện tại=${String(current.headSha).slice(0, 12)} (${current.source}). `
            + 'PASS cũ không còn hiệu lực; hãy chạy mission_validate lại trên cây đã tích hợp trước khi đóng Mission.',
          )
        }
        // Cumulative final acceptance: earlier milestone receipts are NOT
        // waivers. Every required assertion must pass on the latest head.
        const finalAcceptance = evaluateFinalAcceptance(plan, {
          headSha: current.headSha ?? null,
          planHash: plan.planHash ?? null,
        })
        if (!finalAcceptance.ok) {
          plan.validatedCycle = -1
          persist(agent, plan)
          throw new Error(
            'Cumulative final acceptance thất bại; không thể seal Mission:\n'
            + finalAcceptance.errors.slice(0, 20).map(line => `- ${line}`).join('\n')
            + '\nHãy chạy mission_validate lại các milestone bị ảnh hưởng (hoặc thêm fix task) trước khi đóng.',
          )
        }
      }

      if (!passed) {
        const roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? 0
        const attemptsRun = plan.attemptsRun ?? roundsUsed
        const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
        if (roundsUsed < maxRounds && attemptsRun < maxRounds) {
          const currentVerdict = plan.lastValidation?.verdict ?? 'CHƯA KIỂM ĐỊNH'
          const diagnosticNote = plan.lastValidationDiagnostic
            ? ' Lần kiểm định gần nhất dùng allow_unmerged (chẩn đoán trên nhánh chưa gộp) nên KHÔNG thể dùng để đóng Mission; hãy tích hợp sạch vào HEAD rồi chạy mission_validate lại.'
            : ''
          throw new Error(
            `Chưa qua cổng kiểm định Validator cho chu kỳ hiện tại (trạng thái: ${currentVerdict}, vòng ${roundsUsed}/${maxRounds}, lượt chạy ${attemptsRun}/${maxRounds}).${diagnosticNote} `
            + 'Bắt buộc gọi mission_validate và đạt PASS hoặc PASS_WITH_NOTES trước khi gọi mission_complete.',
          )
        }

        const interaction = ctx.get('userQuestions')
        if (typeof interaction?.ask !== 'function') {
          throw new Error(
            `Đã dùng hết ngân sách ${attemptsRun}/${maxRounds} lượt kiểm định (trạng thái gần nhất: ${plan.lastValidation?.verdict ?? 'RETRY'}) `
            + 'nhưng không có thẻ tương tác WebUI (userQuestions) để xin quyết định người dùng. Dùng /mission clear nếu muốn đóng thủ công.',
          )
        }

        let answer
        try {
          answer = await interaction.ask({
            questions: [{
              id: ESCALATE_QUESTION_ID,
              header: 'Quyết định cổng kiểm định Mission',
              question: `Mission đã dùng hết ${attemptsRun}/${maxRounds} lượt kiểm định (${roundsUsed} vòng có verdict) mà Validator chưa trả PASS. Anh muốn xử lý thế nào?`,
              detail: buildEscalationMarkdown({ plan, summary }),
              options: [
                {
                  label: SEAL_WITH_WARNING_LABEL,
                  description: 'Đóng (seal) Mission ngay kèm cảnh báo từ biên bản Validator gần nhất, dọn worktree sạch và hoàn tất Goal.',
                },
                {
                  label: EXTEND_VALIDATION_LABEL,
                  description: `Tăng giới hạn lên ${maxRounds + 1} vòng để Lead khắc phục tiếp rồi chạy Validator lại.`,
                },
              ],
            }],
            agent,
            signal: exec?.signal,
          })
        } catch (cause) {
          const code = cause && typeof cause === 'object' ? cause.code : undefined
          if (code === 'ASK_CANCELLED') {
            exec?.concludeTurn?.()
            if (isCurrentPlan(agent, plan)) {
              syncGoalBlock(
                agent,
                plan,
                'validation-limit-reached',
                `Mission đã chạm trần ${roundsUsed}/${maxRounds} vòng kiểm định; đang chờ người dùng quyết định.`,
              )
            }
            return {
              status: 'paused_at_limit',
              validator_verdict: plan.lastValidation?.verdict ?? 'RETRY',
              removed_worktrees: 0,
              kept_worktrees: 0,
              message: `Người dùng đã đóng thẻ quyết định tại trần kiểm định (${roundsUsed}/${maxRounds}). Đã tạm dừng tự động lặp Goal để chờ chỉ dẫn trực tiếp từ người dùng.`,
            }
          }
          if (code === 'ASK_TIMED_OUT') {
            exec?.concludeTurn?.()
            if (isCurrentPlan(agent, plan)) {
              syncGoalBlock(
                agent,
                plan,
                'validation-limit-reached',
                `Thẻ quyết định tại trần kiểm định (${roundsUsed}/${maxRounds}) đã hết hạn chờ phản hồi.`,
              )
            }
            return {
              status: 'timed_out',
              validator_verdict: plan.lastValidation?.verdict ?? 'RETRY',
              removed_worktrees: 0,
              kept_worktrees: 0,
              message: `Thẻ quyết định tại trần kiểm định (${roundsUsed}/${maxRounds}) đã hết thời gian chờ (ASK_TIMED_OUT). Đã tạm dừng tự động lặp Goal.`,
            }
          }
          if (code === 'ASK_ABORTED') {
            throw new Error('Thẻ quyết định tại trần kiểm định đã bị hủy giữa chừng (ASK_ABORTED).')
          }
          throw cause
        }

        // BUG-P1-04: Re-verify ALL invariants after await ask().
        const allCompleted = (plan.tasks ?? []).every(t => t.status === 'completed')
        if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen
          || plan.paused || plan.phase === 'completed' || plan.jobs.size > 0 || !allCompleted
          || plan.validationCycle !== startCycle || plan.epoch !== startEpoch) {
          throw new Error('Trạng thái Mission đã thay đổi trong lúc chờ quyết định kiểm định; từ chối áp dụng câu trả lời cũ.')
        }

        const matchedItems = Array.isArray(answer?.answers)
          ? answer.answers.filter(entry => entry?.id === ESCALATE_QUESTION_ID)
          : []
        const item = matchedItems.length === 1 ? matchedItems[0] : null
        const selected = Array.isArray(item?.selected) ? item.selected : []
        const isSeal = selected.length === 1 && selected[0] === SEAL_WITH_WARNING_LABEL
        const isExtend = selected.length === 1 && selected[0] === EXTEND_VALIDATION_LABEL

        if (!isSeal && !isExtend) {
          return {
            status: 'invalid_answer',
            validator_verdict: plan.lastValidation?.verdict ?? 'RETRY',
            removed_worktrees: 0,
            kept_worktrees: 0,
            message: 'Phản hồi từ thẻ quyết định kiểm định không khớp lựa chọn hợp lệ (trống hoặc sai ID); giữ nguyên trần kiểm định hiện tại.',
          }
        }

        if (isExtend) {
          plan.maxValidationRounds = maxRounds + 1
          persist(agent, plan)
          syncGoalResume(agent, plan)
          const customNote = String(item?.custom ?? '').trim()
          const noteSuffix = customNote ? ` Góp ý thêm từ người dùng: "${customNote}".` : ''
          return {
            status: 'continue',
            validator_verdict: plan.lastValidation?.verdict ?? 'RETRY',
            removed_worktrees: 0,
            kept_worktrees: 0,
            message: `Người dùng chọn cấp thêm 1 vòng kiểm định (trần mới: ${plan.attemptsRun}/${plan.maxValidationRounds} lượt).${noteSuffix} Hãy khắc phục đúng các blocker rồi gọi lại mission_validate.`,
          }
        }

        sealedWithWarning = true
        finalVerdict = 'PASSED_WITH_WARNING'
        warningNote = String(item?.custom ?? '').trim()
      }

      const rootCwd = cwdOf(agent)
      const wtRoot = resolveWorktreeRoot(agent)
      const effectiveHead = await resolveCurrentMissionHead(agent, plan)
      const cleanup = rootCwd && Object.keys(plan.worktrees ?? {}).length > 0
        ? await cleanupMissionWorktrees(rootCwd, plan.worktrees, {
          worktreeRoot: wtRoot,
          protectedPaths: getProtectedPaths(plan),
          mergedInto: effectiveHead.headSha ?? undefined,
        })
        : { removed: [], kept: [] }

      // P0-1: remove the temporary integration checkout, preserving the branch
      // ref (and exact handoff command) whenever it is ahead of Lead HEAD.
      let integrationRetire = null
      if (plan.integration?.worktreePath || plan.integration?.branch) {
        const repoNow = await inspectGitRepo(rootCwd)
        integrationRetire = await retireIntegrationWorktree({
          repoRoot: plan.integration?.repoRoot ?? repoNow.topLevel ?? rootCwd,
          integration: plan.integration,
          worktreeRoot: wtRoot,
          leadHead: repoNow.head ?? null,
        }).catch(() => null)
      }

      if (cleanup.kept.length > 0) {
        const keptRecords = cleanup.kept.map(k => ({
          worktreePath: k.cwd,
          cwd: k.cwd,
          taskId: k.taskId,
          sessionId,
          missionId: plan.id,
          branch: k.branch,
          reason: k.reason,
          recordedAt: now(),
        }))
        plan.keptWorktrees = keptRecords
        await store.recordKeptWorktrees(keptRecords)
      }

      await withPlanLock(sessionId, async () => {
        if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen) {
          throw new Error('Phiên Mission đã đóng hoặc thay đổi trước khi hoàn tất seal.')
        }
        plan.phase = 'completed'
        plan.sealedWithWarning = sealedWithWarning
        plan.completedAt = now()
        const baseSummary = String(summary ?? '').trim()
        plan.finalSummary = warningNote
          ? `${baseSummary}${baseSummary ? '\n\n' : ''}[Ghi chú cảnh báo từ người dùng]: ${warningNote}`
          : baseSummary
        persist(agent, plan)
        syncMissionArtifacts(agent, plan, 'validation')
      })
      syncGoalComplete(agent, plan)

      const keptNote = cleanup.kept.length
        ? ` Giữ lại ${cleanup.kept.length} worktree còn thay đổi chưa gộp (${cleanup.kept.map(k => `${k.taskId}: ${k.cwd}`).join('; ')}).`
        : ''
      const integrationNote = integrationRetire?.aheadOfLead
        ? ` Integration branch ${integrationRetire.branch} giữ ${String(integrationRetire.branchHead ?? '').slice(0, 12)} và ĐANG ĐI TRƯỚC Lead HEAD; checkout của Lead không bị thay đổi. Để nhận kết quả: \`${integrationRetire.handoffCommand}\` (hoặc \`git merge ${integrationRetire.branch}\`).`
        : (integrationRetire?.branchKept
          ? ` Đã dọn integration worktree tạm; nhánh ${integrationRetire.branch} đã nằm trong Lead HEAD.`
          : '')
      const verdictDesc = sealedWithWarning
        ? `được người dùng chấp nhận đóng kèm cảnh báo kiểm định (sau ${plan.roundsUsed} vòng)`
        : `nghiệm thu đạt chuẩn (${finalVerdict} bởi @${plan.lastValidation.validatorName})`
      return {
        status: 'completed',
        validator_verdict: finalVerdict,
        removed_worktrees: cleanup.removed.length,
        kept_worktrees: cleanup.kept.length,
        message: `Mission "${plan.title || plan.objective}" đã ${verdictDesc} và đóng thành công. Đã dọn ${cleanup.removed.length} worktree tạm.${keptNote}${integrationNote} Hãy xuất báo cáo tổng hợp cuối cùng cho người dùng.`,
      }
    } finally {
      if (plan) plan.completing = false
    }
  }

  async function renderModelsReport(agent, signal) {
    const cfg = inspectConfig(config)
    let live, preflightError
    try {
      live = await validateLiveConfig(ctx, config, agent, signal)
    } catch (error) {
      preflightError = error?.message
    }
    const display = live
      ? await resolveDisplayNames(ctx, [live.lead, live.worker, live.validator])
      : new Map()
    const lines = ROLES.map(role => {
      if (live) {
        const inheritedTag = live.inherited[role]
          ? (role === 'lead' ? ' [kế thừa phiên hiện tại]' : ' [kế thừa Lead]')
          : ''
        return `${role}: ${formatRoute(live[role], display)}${inheritedTag}`
      }
      return `${role}: ${Object.keys(cfg[role]).length ? formatRoute(cfg[role]) : 'kế thừa mặc định'}`
    })
    if (cfg.workerPool.length > 0 || live?.workerPoolConfigured) {
      const pool = live?.workerPoolConfigured ? live.workerPool : cfg.workerPool
      const mode = live?.workerPoolConfigured ? live.workerPoolMode : cfg.workerPoolMode
      lines.push(`Worker Pool: chế độ ${mode} — ${pool.length} bậc`)
      pool.forEach((tier, index) => {
        lines.push(`  #${tier.priority ?? index + 1} ${formatRoute(tier, display)} — weight ${tier.weight ?? 1} [${live?.workerPoolConfigured ? 'OK' : 'chưa preflight'}]`)
      })
      if (live?.workerPoolConfigured) {
        for (const warning of live.workerPoolWarnings ?? []) {
          lines.push(`  #${warning.priority} ${warning.route} — DEGRADED: ${warning.error}`)
        }
      }
      lines.push(
        `  Phân bổ dự kiến (${cfg.maxWorkers} worker): `
        + poolDistributionLabel(pool, cfg.maxWorkers, mode),
      )
    }
    lines.push(
      `maxWorkers: ${cfg.maxWorkers} (Lead tự chọn 1–${cfg.maxWorkers} worker song song theo độ phức tạp)`,
      `autoEnableTeams: ${cfg.autoEnableTeams} | workerTimeoutMs: ${cfg.workerTimeoutMs} | validatorTimeoutMs: ${cfg.validatorTimeoutMs} | disposeGraceMs: ${cfg.disposeGraceMs} | stateTtlDays: ${cfg.stateTtlDays}`,
      live
        ? 'Preflight: SẴN SÀNG (cả 3 vai trò đều hợp lệ trên DSH runtime).'
        : `Preflight: LỖI — ${preflightError ?? 'kiểm tra cấu hình model/effort trong Plugins → Mission pilot.'}`,
    )
    return { live, preflightError, text: lines.join('\n') }
  }

  function renderStatusReport(plan, agent) {
    if (!plan) {
      return 'Chưa có Mission đang mở. Gõ `/mission <mục tiêu>` trên khung chat WebUI để bắt đầu.'
    }
    const counts = { pending: 0, in_progress: 0, completed: 0, failed: 0 }
    for (const t of plan.tasks ?? []) counts[t.status] = (counts[t.status] ?? 0) + 1
    const taskProgress = plan.tasks?.length
      ? `Tiến độ Task (${plan.tasks.length}): ${counts.completed} hoàn thành · ${counts.in_progress} đang chạy · ${counts.pending} chờ · ${counts.failed} lỗi`
      : 'Tiến độ Task: đang chờ lập/duyệt kế hoạch'

    const goals = goalsService()
    const liveGoal = goals && agent && plan.goalId ? (() => {
      try { return ownedGoal(goals, agent, plan) } catch { return null }
    })() : null

    const cfg = safeConfigSnapshot()
    const { runningWorkers, runningValidators, stoppingUnconfirmed } = jobCountsOf(plan)
    const roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? 0
    const attemptsRun = plan.attemptsRun ?? roundsUsed
    const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds

    const runningSummary = `Đang chạy: ${runningWorkers} worker / trần ${cfg.maxWorkers}`
      + (runningValidators > 0 ? ` · ${runningValidators} validator` : '')
      + (stoppingUnconfirmed > 0 ? ` · ⚠️ ${stoppingUnconfirmed} stopping-unconfirmed (dùng /mission rescue)` : '')

    return [
      `Mission [${plan.id}]: ${phaseLabel(plan)}`,
      ...(plan.title ? [`Tiêu đề: ${plan.title}`] : []),
      `Mục tiêu: ${plan.objective}`,
      ...(plan.blockedReason ? [`Lý do chặn Goal: [${plan.blockedReason.code}] ${plan.blockedReason.message}`] : []),
      ...(liveGoal ? [`Goal UI: ${liveGoal.phase} (${liveGoal.activation}) — ${liveGoal.objective}`] : []),
      taskProgress,
      ...(plan.tasks ?? []).map(t =>
        `  • [${t.status}] ${t.id} (${t.mode}${t.route ? ` · ${poolTierModel(t.route)}` : ''}${t.workerName ? ` · @${t.workerName}` : ''}${t.branch ? ` · ${t.branch}` : ''}) — ${t.subject}`),
      runningSummary,
      ...[...plan.jobs].map(j => `  • @${j.name} (${j.role}${j.state !== 'running' ? ` · ${j.state}` : ''} · ${formatRoute(j.route)}) — ${j.cwd}`),
      ...(isPlainObject(plan.poolDegraded) && Object.keys(plan.poolDegraded).length > 0
        ? [`Worker Pool degraded: ${Object.values(plan.poolDegraded)
          .map(d => `#${d.priority ?? '?'} ${d.route} (${d.reason})`)
          .join('; ')}`]
        : []),
      ...(cfg.workerPool.length > 0
        ? [`Worker Pool: chế độ ${cfg.workerPoolMode} · ${poolDistributionLabel(cfg.workerPool, cfg.maxWorkers, cfg.workerPoolMode)}`]
        : []),
      ...(plan.lastValidation || roundsUsed > 0 || attemptsRun > 0
        ? [`Kiểm định (${roundsUsed}/${maxRounds} vòng · ${attemptsRun} lượt chạy)${plan.lastValidation ? ` — gần nhất (@${plan.lastValidation.validatorName}): ${plan.lastValidation.verdict}` : ''}`]
        : []),
      ...(plan.integration
        ? [
          `Integration: ${plan.integration.branch ?? '(chưa có branch)'} @ ${String(plan.integration.headSha ?? '').slice(0, 12) || '—'}`
            + ` (worktree: ${plan.integration.worktreePath ?? '—'})`,
          ...(Object.keys(plan.integration.conflicts ?? {}).length > 0
            ? [`  ⚠️ Conflict: ${Object.entries(plan.integration.conflicts).map(([id, c]) => `${id} [${(c.files ?? []).join(', ') || 'không rõ tệp'}]`).join('; ')}`]
            : []),
          ...((plan.tasks ?? []).filter(t => t.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope).length > 0
            ? [`  ⚠️ Out of scope: ${(plan.tasks ?? []).filter(t => t.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope).map(t => `${t.id} [${(t.scopeViolation?.violatingPaths ?? []).join(', ') || 'không rõ tệp'}]`).join('; ')}`]
            : []),
        ]
        : []),
      ...plan.history.slice(-4).map(h =>
        `Kết quả @${h.name}: ${h.reason}${h.text ? '\n' + h.text.slice(0, 600) : ''}`),
    ].join('\n')
  }

  async function beginPlanning(inv, objective) {
    const text = String(objective ?? '').trim()
    if (!text || text.length > 6000) return usage('Mục tiêu phải dài 1–6000 ký tự.')
    if (!rootIsLive(inv.agent)) return err('Chỉ bắt đầu Mission từ phiên Lead gốc còn hoạt động.')

    const sessionId = inv.agent.session.id
    if (unsupportedVersionSessions.has(sessionId)) {
      return err('Phiên này đang lưu trạng thái Mission ở phiên bản schema mới hơn; từ chối ghi đè. Hãy nâng cấp plugin Mission Pilot.')
    }
    if (planningInFlight.has(sessionId)) {
      return err('Đang khởi tạo Mission cho phiên này; vui lòng chờ hoàn tất.')
    }

    planningInFlight.add(sessionId)
    try {
      maybeRunLazyGc()
      const cfg = safeConfigSnapshot()
      let routesInfo
      try {
        await ensureTeamsEnabled(inv.agent, inv.signal, { autoEnableTeams: cfg.autoEnableTeams })
        routesInfo = await ensureMissionRoutes(ctx, config, inv.agent, inv.signal)
      } catch (error) {
        return err(`Không thể khởi tạo Mission: ${error?.message || String(error)}`)
      }

      if (closed || !rootIsLive(inv.agent) || inv.signal?.aborted) {
        return err('Phiên Lead đã đóng hoặc lệnh đã hủy trong lúc khởi tạo Mission.')
      }

      let plan
      let createdErr = null
      await withPlanLock(sessionId, async () => {
        const existing = getPlan(inv.agent)
        if (existing && existing.phase !== 'completed') {
          createdErr = err(`Đang có Mission chưa đóng ("${existing.objective.slice(0, 80)}"). Dùng /mission clear trước khi tạo Mission mới.`)
          return
        }
        if (existing && existing.phase === 'completed') {
          await forget(inv.agent, { deletePersisted: true })
        }
        const missionId = token().slice(0, 8)
        const gen = bumpSessionGeneration(sessionId)
        clearedSessions.delete(sessionId)
        missingSessions.delete(sessionId)
        plan = {
          id: missionId,
          generation: gen,
          objective: text,
          title: null,
          summary: null,
          finalSummary: null,
          goalId: null,
          phase: 'planning',
          paused: false,
          blockedReason: null,
          approved: false,
          planHash: null,
          approvedAt: null,
          planVersion: 0,
          pendingReapproval: false,
          lastValidationDiagnostic: false,
          epoch: 0,
          validationCycle: 0,
          validatedCycle: -1,
          validationAttempts: 0,
          roundsUsed: 0,
          attemptsRun: 0,
          maxValidationRounds: defaultMaxValidationRounds,
          validationInterrupted: false,
          sealedWithWarning: false,
          lastValidation: null,
          milestones: [],
          validationContract: [],
          milestoneValidations: {},
          validationHistory: [],
          scrutinyValidation: null,
          userTestingValidation: null,
          artifactsDir: null,
          validationMode: 'dual',
          pending: null,
          inFlightReview: false,
          completing: false,
          validatingStarting: false,
          tasks: [],
          worktrees: {},
          jobs: new Set(),
          dispatchingTasks: new Set(),
          protectedPaths: new Set(),
          activeJobs: [],
          keptWorktrees: [],
          history: [],
          revision: 0,
          createdAt: now(),
          completedAt: null,
        }
        plans.set(inv.agent, plan)
        const artifacts = artifactsFor(sessionId)
        if (artifacts) {
          artifacts.ensure()
          plan.artifactsDir = artifacts.dir
        }
        persist(inv.agent, plan)
      })
      if (createdErr) return createdErr

      try {
        const msg = createMissionMessage(
          kickoffMessageText(text),
          `Khởi tạo Mission: ${text}`,
          inv.attachments ?? [],
        )
        inv.agent.followup(msg)
      } catch (error) {
        plans.delete(inv.agent)
        bumpSessionGeneration(sessionId)
        boundedSetAdd(missingSessions, sessionId)
        store.remove(sessionId)
        publishProjection(inv.agent, null)
        return err(`Không gửi được yêu cầu khởi chạy Mission cho Lead: ${error?.message || 'kiểm tra model của phiên rồi thử lại.'}`)
      }

      const goalSync = syncGoalStart(inv.agent, plan)
      const display = await resolveDisplayNames(ctx, [routesInfo.lead, routesInfo.worker, routesInfo.validator])
      const goalLine = goalSync.attached
        ? '• Goal UI: đã bật tự động trên thanh Goal của DSH WebUI (đồng bộ Pause/Resume/Edit/Block/Complete).'
        : goalSync.existing
          ? '• Goal UI: phiên đang có sẵn Goal thủ công chưa đóng nên Mission giữ nguyên Goal đó (không ghi đè).'
          : null
      return ok([
        `Đã khởi tạo Mission [${plan.id}] trên WebUI!`,
        `• Lead: ${formatRoute(routesInfo.lead, display)}${routesInfo.switchedLead ? ' (đã tự động chuyển phiên sang model Lead)' : ''}`,
        ...(routesInfo.workerPoolConfigured
          ? [
            `• Worker Pool (${routesInfo.workerPoolMode}): ${routesInfo.workerPool.length} bậc — trần ${routesInfo.maxWorkers} song song`,
            ...routesInfo.workerPool.map(tier =>
              `   #${tier.priority} ${formatRoute(tier, display)} — weight ${tier.weight}`),
            ...(routesInfo.workerPoolWarnings ?? []).map(w =>
              `   ⚠️ #${w.priority} ${w.route} không khả dụng: ${w.error}`),
            `   Phân bổ dự kiến (${routesInfo.maxWorkers} worker): ${poolDistributionLabel(routesInfo.workerPool, routesInfo.maxWorkers, routesInfo.workerPoolMode)}`,
          ]
          : [`• Worker: ${formatRoute(routesInfo.worker, display)} (trần ${routesInfo.maxWorkers} song song — Lead tự chọn 1–${routesInfo.maxWorkers})`]),
        `• Validator: ${formatRoute(routesInfo.validator, display)}`,
        ...(goalLine ? [goalLine] : []),
        'Lead đang khảo sát và sẽ hiển thị Thẻ Duyệt Kế Hoạch ngay trên khung chat để anh bấm duyệt.',
      ].join('\n'))
    } finally {
      planningInFlight.delete(sessionId)
    }
  }

  async function handleRescue(agent, plan) {
    if (plan.jobs.size === 0) {
      return ok('Không có Worker/Validator nào đang chạy hoặc stopping-unconfirmed cần giải cứu.')
    }
    const subagents = ctx.get('subagents')
    const wtRoot = resolveWorktreeRoot(agent)
    const rescued = []
    const keptToRecord = []

    for (const job of [...plan.jobs]) {
      job.ctrl.abort()
      if (job.timer) {
        clearTimeout(job.timer)
        job.timer = null
      }
      if (job.childId && typeof subagents?.interrupt === 'function') {
        try { subagents.interrupt(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
      }
      if (job.worktreeTop) {
        plan.protectedPaths.add(job.worktreeTop)
        const wtEntry = job.taskId ? plan.worktrees?.[job.taskId] : null
        keptToRecord.push({
          worktreePath: job.worktreeTop,
          cwd: job.cwd || job.worktreeTop,
          taskId: job.taskId,
          sessionId: agent.session.id,
          missionId: plan.id,
          branch: wtEntry?.branch ?? null,
          reason: 'giữ lại sau /mission rescue',
          recordedAt: now(),
        })
      }
      if (job.role === 'worker' && job.taskId) {
        const task = (plan.tasks ?? []).find(t => t.id === job.taskId)
        if (task && task.status === 'in_progress') {
          task.status = 'failed'
          task.lastSummary = 'Đã ngắt & giải cứu qua /mission rescue.'
          await syncTeamTaskOnFinish(agent, task, false)
        }
      }
      if (job.role === 'validator' && plan.phase === 'validating') {
        plan.phase = 'executing'
      }
      untrackReadonlyChild(job.runId)
      job.finished = true
      job.state = 'stopped'
      plan.jobs.delete(job)
      if (job.leaseKey && leases.get(job.leaseKey) === job) leases.delete(job.leaseKey)
      if (job.lockAcquired && job.worktreeTop) {
        job.lockAcquired = false
        await Promise.resolve(releaseLock(job.worktreeTop, { runId: job.runId, worktreeRoot: wtRoot })).catch(ignore)
      }
      rescued.push(`@${job.name} (${job.role}${job.taskId ? ` · ${job.taskId}` : ''})`)
    }

    if (keptToRecord.length > 0) {
      await store.recordKeptWorktrees(keptToRecord)
    }
    if (plan.validatingStarting) plan.validatingStarting = false
    for (const job of [...plan.jobs]) {
      if (job.role === 'validator' && typeof job.onTimeout === 'function') {
        try { job.onTimeout() } catch { /* best-effort settlement */ }
      }
    }
    plan.epoch++
    persist(agent, plan)
    const wtNote = keptToRecord.length ? ` Đã bảo toàn nguyên vẹn ${keptToRecord.length} worktree.` : ''
    return ok(`Đã giải cứu và giải phóng ${rescued.length} tác vụ (${rescued.join(', ')}).${wtNote}`)
  }

  async function handle(inv) {
    const { agent, rawInput, signal } = inv
    if (closed || !signal || signal.aborted) return err('Mission đã đóng hoặc lệnh đã hủy.')
    if (!printable(rawInput) || rawInput.length > 12_000) return err('Lệnh quá dài hoặc chứa ký tự điều khiển.')
    const line = stripBom(rawInput).trim()

    if (line === 'help') return ok(HELP)
    if (!rootIsLive(agent)) {
      return err('Chỉ dùng `/mission` từ phiên Lead gốc còn hoạt động (không chạy bên trong subagent).')
    }

    const plan = getPlan(agent)

    // `/mission` with no arguments shows the unified WebUI overview (status + models + commands).
    if (!line) {
      if (inv.attachments?.length) {
        return err('Tệp đính kèm chỉ đi kèm khi khởi tạo mục tiêu: `/mission <mục tiêu>`.')
      }
      const models = await renderModelsReport(agent, signal)
      if (closed || signal.aborted) return err('Lệnh đã hủy.')
      return ok([
        renderStatusReport(plan, agent),
        '',
        '--- Cấu hình Model Mission ---',
        models.text,
        '',
        'Lệnh nhanh: `/mission <mục tiêu>` | `/mission pause` | `/mission resume` | `/mission rescue` | `/mission clear` | `/mission worktrees` | `/mission gc`',
      ].join('\n'))
    }

    const COMMAND_HEAD_RE = /^(help|models|status|board|pause|resume|clear|rescue|worktrees|gc|start|confirm|plan)(?:\s|$)/u
    const isCreateInput = /^plan\s/u.test(line) || !COMMAND_HEAD_RE.test(line)
    if (inv.attachments?.length && !isCreateInput) {
      return err('Tệp đính kèm chỉ đi kèm khi khởi tạo mục tiêu: `/mission <mục tiêu>`.')
    }

    if (line === 'models') {
      const models = await renderModelsReport(agent, signal)
      if (closed || signal.aborted) return err('Lệnh đã hủy.')
      return ok(models.text)
    }

    if (line === 'status') return ok(renderStatusReport(plan, agent))

    if (line === 'worktrees') {
      const kept = store.listKeptWorktrees()
      if (kept.length === 0) {
        return ok('Không có worktree nào đang được giữ lại (kept).')
      }
      const currentTime = now()
      const rows = kept.map(entry => {
        const ageDays = Math.max(0, Math.floor((currentTime - (entry.recordedAt ?? currentTime)) / (24 * 60 * 60 * 1000)))
        const staleFlag = (currentTime - (entry.recordedAt ?? currentTime)) > STALE_KEPT_WORKTREE_MS
          ? ' ⚠️ [cũ >7 ngày — cân nhắc kiểm tra hoặc dọn bằng /mission gc --prune-kept]'
          : ''
        return `• ${entry.taskId || '(task)'} (${entry.branch || 'detached'}) — ${entry.worktreePath} | ${entry.reason} (${ageDays} ngày)${staleFlag}`
      })
      return ok([
        `Danh sách worktree đang giữ lại (${kept.length}):`,
        ...rows,
      ].join('\n'))
    }

    if (line === 'gc' || line === 'gc --prune-kept') {
      const pruneKept = line === 'gc --prune-kept'
      const cfg = safeConfigSnapshot()
      const gcRes = store.pruneExpiredState({ stateTtlDays: cfg.stateTtlDays, now })
      const lines = [
        `Đã chạy dọn rác trạng thái (TTL ${cfg.stateTtlDays} ngày): xóa ${gcRes.prunedSessions.length} phiên cũ, ${gcRes.prunedReports.length} bản chụp báo cáo, ${gcRes.prunedTempFiles.length} tệp tạm.`,
      ]
      const kept = store.listKeptWorktrees()
      const currentTime = now()
      const stale = kept.filter(e => (currentTime - (e.recordedAt ?? currentTime)) > STALE_KEPT_WORKTREE_MS)

      if (pruneKept) {
        if (stale.length === 0) {
          lines.push('Không có worktree kept nào cũ hơn 7 ngày để dọn.')
        } else {
          const rootCwd = cwdOf(agent)
          const wtRoot = resolveWorktreeRoot(agent)
          const protectedSet = plan ? getProtectedPaths(plan) : new Set()
          let removedCount = 0
          let stillKeptCount = 0
          for (const entry of stale) {
            if (!existsSync(entry.worktreePath)) {
              await store.removeKeptWorktreeRecord(entry.worktreePath)
              removedCount++
              continue
            }
            if (rootCwd && wtRoot) {
              const res = await cleanupMissionWorktrees(
                rootCwd,
                { [entry.taskId || 'kept']: { worktreeTop: entry.worktreePath, cwd: entry.cwd, branch: entry.branch } },
                { worktreeRoot: wtRoot, protectedPaths: protectedSet },
              )
              if (res.removed.length > 0) {
                await store.removeKeptWorktreeRecord(entry.worktreePath)
                removedCount++
              } else {
                stillKeptCount++
              }
            } else {
              stillKeptCount++
            }
          }
          lines.push(`Dọn kept worktrees cũ >7 ngày: đã gỡ ${removedCount}, giữ lại ${stillKeptCount} (còn thay đổi chưa gộp hoặc đang được bảo vệ).`)
        }
      } else if (stale.length > 0) {
        lines.push(`Hiện có ${stale.length} worktree kept cũ >7 ngày (dùng \`/mission gc --prune-kept\` để chủ động dọn những bản đã hợp nhất/không còn tồn tại).`)
      }
      return ok(lines.join('\n'))
    }

    if (line === 'board') {
      const teams = ctx.get('agentTeams')
      if (typeof teams?.listTasks !== 'function') return err('Agent Teams không khả dụng trong hồ sơ này.')
      if (teams.isEnabled(agent) !== true) {
        return ok('Bảng Shared tasks chưa bật cho phiên này (sẽ tự động bật ngay khi anh chạy `/mission <mục tiêu>`).')
      }
      let tasks
      try { tasks = teams.listTasks(agent) } catch (error) {
        return err(`Không đọc được bảng Shared tasks: ${error?.message || 'lỗi không xác định'}`)
      }
      if (!Array.isArray(tasks) || tasks.length === 0) {
        return ok('Bảng Shared tasks đang trống. Khi anh bấm [Duyệt & Chạy Mission] trên WebUI, các task sẽ tự động điền vào đây.')
      }
      const statusById = new Map(tasks.map(t => [t.id, t.status]))
      const rows = tasks.slice(0, 60).map(task => {
        const owner = task.ownerName ? `@${task.ownerName}` : 'chưa gán'
        let blockerBit = ''
        if (task.status === 'pending') {
          if (typeof task.ready === 'boolean') {
            if (task.ready) {
              blockerBit = ' · sẵn sàng'
            } else {
              const incomplete = (task.blockedBy ?? []).filter(dep => statusById.get(dep) !== 'completed').length
                || (task.blockedBy?.length ?? 0)
              if (incomplete > 0) blockerBit = ` · chờ ${incomplete}`
            }
          } else {
            const incomplete = (task.blockedBy ?? []).filter(dep => statusById.get(dep) !== 'completed').length
            if (incomplete > 0) blockerBit = ` · chờ ${incomplete}`
          }
        }
        const warn = task.writeScopeWarnings?.length ? ' · cảnh báo trùng scope' : ''
        return `#${String(task.id).slice(0, 14)} [${task.status}] ${owner}${blockerBit}${warn} — ${String(task.subject).slice(0, 100)}`
      })
      return ok([
        `Shared tasks (${tasks.length}):`,
        ...rows,
        tasks.length > 60 ? `… và ${tasks.length - 60} task khác.` : '',
      ].filter(Boolean).join('\n'))
    }

    if (/^plan\s/u.test(line)) {
      const objective = line.slice(5).trim()
      if (!objective || objective.length > 6000) return usage('Mục tiêu phải dài 1–6000 ký tự.')
      if (plan && plan.phase !== 'completed') {
        return err(`Đang có Mission chưa đóng ("${plan.objective.slice(0, 80)}"). Dùng /mission clear trước khi tạo Mission mới.`)
      }
      return beginPlanning(inv, objective)
    }

    const commandLike = COMMAND_HEAD_RE.test(line)
    if (!commandLike) {
      if (plan && plan.phase !== 'completed') {
        return err(`Mission hiện tại đang mở ("${plan.objective.slice(0, 80)}"). Dùng /mission clear trước khi bắt đầu Mission mới.`)
      }
      return beginPlanning(inv, line)
    }

    if (!plan) return usage('Chưa có Mission đang mở. Dùng `/mission <mục tiêu>` để bắt đầu.')

    if (line === 'rescue') {
      return handleRescue(agent, plan)
    }

    if (line === 'clear' || line === 'clear --force') {
      const force = line === 'clear --force'
      const { runningWorkers, runningValidators, stoppingUnconfirmed } = jobCountsOf(plan)
      const runningTotal = runningWorkers + runningValidators

      if (!force) {
        if (stoppingUnconfirmed > 0) {
          return err(
            `Còn ${stoppingUnconfirmed} tác vụ ở trạng thái stopping-unconfirmed; từ chối /mission clear thường để tránh mất dữ liệu. `
            + 'Hãy dùng `/mission rescue` để giải cứu hoặc `/mission clear --force` để tách phiên (giữ nguyên worktree).',
          )
        }
        if (runningTotal > 0 || plan.dispatchingTasks.size > 0 || plan.validatingStarting) {
          return err(`Còn ${runningTotal + plan.dispatchingTasks.size + (plan.validatingStarting ? 1 : 0)} Worker/Validator đang chạy; hãy đợi hoàn tất trước khi /mission clear (hoặc dùng /mission rescue).`)
        }
        const rootCwd = cwdOf(agent)
        const wtRoot = resolveWorktreeRoot(agent)
        const cleanup = rootCwd && Object.keys(plan.worktrees ?? {}).length > 0
          ? await cleanupMissionWorktrees(rootCwd, plan.worktrees, {
            worktreeRoot: wtRoot,
            protectedPaths: getProtectedPaths(plan),
          })
          : { removed: [], kept: [] }
        if (cleanup.kept.length > 0) {
          await store.recordKeptWorktrees(cleanup.kept.map(k => ({
            worktreePath: k.cwd,
            cwd: k.cwd,
            taskId: k.taskId,
            sessionId: agent.session.id,
            missionId: plan.id,
            branch: k.branch,
            reason: k.reason,
            recordedAt: now(),
          })))
        }
        syncGoalClear(agent, plan)
        await forget(agent, { deletePersisted: true })
        const wtMsg = cleanup.removed.length ? ` Đã dọn ${cleanup.removed.length} worktree tạm sạch.` : ''
        const keptMsg = cleanup.kept.length ? ` Giữ lại ${cleanup.kept.length} worktree còn thay đổi chưa gộp.` : ''
        return ok(`Đã xóa trạng thái Mission hiện tại.${wtMsg}${keptMsg}`)
      }

      // `/mission clear --force`: interrupt children, record ALL worktrees as kept (never delete), detach Goal & state.
      const subagents = ctx.get('subagents')
      for (const job of [...plan.jobs]) {
        job.ctrl.abort()
        if (job.childId && typeof subagents?.interrupt === 'function') {
          try { subagents.interrupt(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
        }
      }
      const allKept = Object.entries(plan.worktrees ?? {})
        .map(([taskId, info]) => {
          const wtPath = info?.worktreeTop || info?.cwd
          if (!wtPath) return null
          return {
            worktreePath: wtPath,
            cwd: info?.cwd || wtPath,
            taskId,
            sessionId: agent.session.id,
            missionId: plan.id,
            branch: info?.branch ?? null,
            reason: 'giữ lại do /mission clear --force',
            recordedAt: now(),
          }
        })
        .filter(Boolean)
      if (allKept.length > 0) {
        await store.recordKeptWorktrees(allKept)
      }
      syncGoalClear(agent, plan)
      await forget(agent, { deletePersisted: true, skipStopWait: true })
      const keptNote = allKept.length ? ` Đã ghi nhận và bảo toàn ${allKept.length} worktree trong danh sách kept.` : ''
      return ok(`Đã cưỡng bức đóng & tách trạng thái Mission hiện tại (--force).${keptNote}`)
    }

    // BUG-P1-05: Completed missions are immutable for pause/resume/start/confirm.
    if (plan.phase === 'completed') {
      return err('Mission này đã nghiệm thu và đóng. Dùng `/mission clear` hoặc `/mission <mục tiêu mới>` để mở Mission mới.')
    }

    if (line === 'pause') {
      plan.paused = true
      plan.epoch++
      for (const job of plan.jobs) if (!job.activation) stopJob(job, 'paused').catch(ignore)
      persist(agent, plan)
      syncGoalPause(agent, plan)
      return ok('Đã tạm dừng nhận việc mới và hủy mã xem trước. Các Worker/Validator đã khởi chạy vẫn chạy nốt lượt hiện tại.')
    }

    if (line === 'resume') {
      plan.paused = false
      plan.blockedReason = null
      persist(agent, plan)
      syncGoalResume(agent, plan)
      return ok('Đã mở lại cổng điều phối Mission. Không tự động khởi chạy lại việc cũ.')
    }

    if (plan.paused) return err('Mission đang tạm dừng. Dùng `/mission resume` để mở lại.')

    // Legacy manual admission is retired (P0-3). Workers/Validators may only be
    // dispatched from an approved plan through mission_dispatch / mission_validate.
    if (/^start(?:\s|$)/u.test(line) || /^confirm(?:\s|$)/u.test(line)) {
      return err(
        'Lệnh `/mission start` và `/mission confirm` đã bị gỡ bỏ vì có thể cấp việc trước khi kế hoạch được duyệt. '
        + 'Hãy dùng `/mission <mục tiêu>`, để Lead gọi mission_propose_plan và người dùng duyệt trên Thẻ Duyệt Kế Hoạch; '
        + 'sau đó Lead chỉ được cấp việc bằng mission_dispatch (và kiểm định bằng mission_validate).',
      )
    }

    return usage('Cú pháp lệnh `/mission` không hợp lệ.')
  }

  return {
    handler: inv => handle(inv).catch(error => {
      ctx.logger?.warn?.(`Mission command error: ${error?.stack || error?.message || String(error)}`)
      return err(`Mission gặp lỗi: ${error?.message || 'kiểm tra cấu hình vai trò và dịch vụ.'}`)
    }),
    isMissionLead,
    checkToolGuard,
    markGuardInstalled,
    isGuardInstalled,
    renderPromptContext,
    proposePlan,
    dispatchTasks,
    integrateTasks,
    runValidator,
    addFixTasks,
    completeMission,
    onGoalChanged,
    onSubagentEnd,
    onAgentDisposed,
    getPlan,
    getMissionView: agent => (agent?.session?.id ? (latestViews.get(agent.session.id) ?? null) : null),
    flushStore: sessionId => store.flush(sessionId),
    forget,
    dispose,
  }
}

export function apply(ctx, config) {
  const control = createController(ctx, config)
  ctx.effect(() => ctx.commands.register({
    name: 'mission',
    description: 'Khởi chạy và điều phối Mission tự động trên WebUI (Lead · Worker · Validator)',
    input: { hint: '[<mục tiêu> | plan | pause | resume | rescue | clear | worktrees | gc | models | board]', attachments: true },
    handler: control.handler,
  }), 'mission command')

  ctx.on('goal/changed', payload => {
    control.onGoalChanged(payload)
  })

  ctx.on('subagent/end', info => {
    control.onSubagentEnd(info)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    void control.onAgentDisposed(agent).catch(() => {
      ctx.logger.warn('Mission: lỗi khi dừng activation lúc đóng phiên.')
    })
  })

  // Register WebUI orchestration tools, tool guards, and prompt guidance once tools + systemPrompt compose.
  ctx.inject(['tools', 'systemPrompt'], toolCtx => {
    toolCtx.effect(() => registerMissionTools(toolCtx, control), 'mission orchestration tools')
  })

  // Optional server-side session projection (`mission`) for live WebUI state sync (OPT-07).
  ctx.inject(['sessionProjections'], projCtx => {
    if (typeof projCtx.sessionProjections?.register !== 'function') return
    const registration = projCtx.sessionProjections.register(missionProjectionDefinition)
    if (typeof registration?.catch === 'function') {
      void registration.catch(error => {
        ctx.logger?.warn?.(`Mission: không thể đăng ký session projection "${MISSION_PROJECTION_KEY}": ${error?.message || String(error)}`)
      })
    }
    if (typeof registration === 'function') {
      projCtx.effect(() => () => {
        try { registration() } catch { /* ignore late disposal */ }
      }, 'mission session projection')
    }
  })

  // This plugin ships its own custom configuration UI row in client.js.
  ctx.inject(['settings'], settingsCtx => {
    settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber), 'mission settings presentation')
  })

  // Registered last: close gates before other registration effects unwind.
  ctx.effect(() => () => control.dispose())
}
