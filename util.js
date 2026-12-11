// Small pure helpers shared across Mission Pilot modules.
import { randomBytes } from 'node:crypto'
import { computePoolAllocation, routeKey } from './pool.js'
import { importHostModule } from './schema.js'

export const ignore = () => {}
export const token = () => randomBytes(8).toString('hex')

const llmHost = await importHostModule('@deepseek-ai/dsh-llm')

// Allow ZWJ (\u200D) & variation selectors for emojis, strip BOM (\uFEFF),
// while still blocking C0/C1 controls and BiDi override/isolate controls.
const CONTROL_OR_BIDI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u

export function printable(s) {
  if (typeof s !== 'string') return false
  const stripped = s.replace(/\ufeff/gu, '')
  return !CONTROL_OR_BIDI_RE.test(stripped)
}

export function stripBom(s) {
  return String(s ?? '').replace(/\ufeff/gu, '')
}

const ROUTE_FAILURE_RE = /route|model|provider|effort|adapter|resolveCallConfig|NO_ADAPTER|UNSUPPORTED_REASONING_EFFORT|không nhất quán|không khả dụng|model-selection-policy|selection policy|model[^\n]{0,120}not allowed|not allowed for this session|disallowed[^\n]{0,80}model|policy[^\n]{0,80}(?:reject|den(?:y|ied)|disallow)|chính sách phiên|model[^\n]{0,80}không được phép|không được phép[^\n]{0,80}model/iu
const NON_ROUTE_FAILURE_RE = /worktree|thư mục|\bgit\b|DUPLICATE_AGENT_NAME|MISSION_READONLY_DENIED|MISSION_PLANNING_READONLY|MISSION_GOAL_MANAGED|MISSION_LEAD_TOOL_DENIED|abort|hủy|tạm dừng|đã đóng|chỉ cấp việc từ phiên gốc|không còn hoạt động|Agent Teams|autoEnableTeams/iu

const ROUTE_FAILURE_CODES = new Set([
  'NO_ADAPTER',
  'UNSUPPORTED_REASONING_EFFORT',
  'INVALID_MODEL',
  'MODEL_NOT_FOUND',
  'MODEL_UNAVAILABLE',
  'MODEL_NOT_ALLOWED',
  'MODEL_SELECTION_POLICY_DENIED',
  'MODEL_POLICY_DENIED',
])

/**
 * Distinguish a route/model/provider/model-selection-policy rejection (safe to
 * fail over to another pool tier) from worktree, abort, gate, duplicate-name,
 * or tool-guard failures (must surface or be handled by the caller unchanged).
 */
export function isRouteSelectionFailure(error) {
  if (!error) return false
  if (typeof error === 'string') {
    const trimmed = error.trim()
    if (!trimmed || NON_ROUTE_FAILURE_RE.test(trimmed)) return false
    return ROUTE_FAILURE_RE.test(trimmed)
  }
  if (error.code === 'ABORT_ERR' || error.name === 'AbortError') return false
  if (ROUTE_FAILURE_CODES.has(error.code)) {
    return true
  }
  const message = String(error.message ?? '')
  if (!message || NON_ROUTE_FAILURE_RE.test(message)) return false
  return ROUTE_FAILURE_RE.test(message)
}

export function poolTierModel(tier) {
  if (!tier?.provider || !tier?.model) return 'chưa cấu hình'
  return `${tier.provider}/${tier.model}${tier.reasoningEffort ? `@${tier.reasoningEffort}` : ''}`
}

export function tierRoute(tier) {
  return {
    provider: tier.provider,
    model: tier.model,
    ...(tier.reasoningEffort === undefined ? {} : { reasoningEffort: tier.reasoningEffort }),
  }
}

/** `#1 provider/model ×3 · #2 …` preview used in plan review, models and status. */
export function poolDistributionLabel(pool = [], slots = 0, mode = 'weighted') {
  const counts = computePoolAllocation(pool, slots, mode)
  const parts = []
  pool.forEach((tier, index) => {
    if (counts[index] <= 0) return
    parts.push(`#${tier.priority ?? index + 1} ${poolTierModel(tier)} ×${counts[index]}`)
  })
  return parts.length ? parts.join(' · ') : 'không có Worker khả dụng'
}

export function markPoolTierDegraded(ctx, plan, tier, error, at = Date.now()) {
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

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function boundedSetAdd(set, key, maxEntries) {
  if (set.has(key)) set.delete(key)
  set.add(key)
  while (set.size > maxEntries) {
    const oldest = set.values().next().value
    set.delete(oldest)
  }
}

export function phaseLabel(plan) {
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

export function isPassingVerdict(verdict) {
  return verdict === 'PASS' || verdict === 'PASS_WITH_NOTES'
}

export function clipText(text, maxChars) {
  const s = String(text ?? '')
  if (s.length <= maxChars) return s
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`
}

export function boundNoticeSummary(summary) {
  const s = String(summary ?? '').replace(/\s+/gu, ' ').trim() || 'DSH Mission update'
  return s.length <= 120 ? s : `${s.slice(0, 119)}…`
}

export function escapeMarkdownCell(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, ' ')
    .replaceAll('\r', ' ')
    .replaceAll('|', '\\|')
}

export function kickoffMessageText(objective, { deep = false, fingerprint = null, capabilityCurator = 'auto' } = {}) {
  const fpMarkers = Array.isArray(fingerprint?.markers) && fingerprint.markers.length > 0
    ? fingerprint.markers.join(', ')
    : null
  const fpGroups = Array.isArray(fingerprint?.suggestedToolGroups) && fingerprint.suggestedToolGroups.length > 0
    ? fingerprint.suggestedToolGroups.join(', ')
    : null
  const fpLine = fpMarkers
    ? `Repo fingerprint (0-token): markers=[${fpMarkers}]${fpGroups ? `; suggested_tool_groups=[${fpGroups}]` : ''}.`
    : null
  const modeHint = deep
    ? 'Chế độ `--deep` (`planningDepth="deep"`) đang BẬT: hãy lập kế hoạch chuyên sâu dựa trên bằng chứng — (1) **Code-First Grounding TRƯỚC khi hỏi**: đọc entry points/quy ước repo và gọi `mission_planning_research` song song (`capability_curator`, `codebase_scout`, và `web_researcher` nếu cần) để xác minh mã nguồn thực tế, callers, tests và `write_scopes` (báo cáo đầy đủ được lưu tại `research.md`), (2) **Phỏng vấn có cấu trúc**: rà soát 5 trục mơ hồ (scope/non-goals, acceptance, architecture/API trade-offs, UX/edge cases, constraints) và hỏi gộp 1–2 batch câu hỏi bám mã nguồn qua `ask_user_question` (hoặc bỏ qua nếu đặc tả đã khóa chặt; nếu người dùng skip/hủy thì chốt giả định an toàn, không hỏi lặp), (3) gọi `mission_propose_plan` kèm `clarifications`, ≥2 `design_options` (có `chosen: true`), `risks`, `assertions` có `verify_hint`, `capabilities`, `persona_slug`/`skills`/`tool_groups` và mô tả 5 phần chi tiết cho từng task `worktree`.'
    : (capabilityCurator === 'always'
      ? 'Hãy thực hiện **Code-First Grounding TRƯỚC khi hỏi**: đọc quy ước repo, entry points, callers, tests liên quan và gọi `mission_planning_research` (kèm `capability_curator`) để chọn tối thiểu `tool_groups`/`skills` và Agency persona phù hợp; sau khi đã nắm mã nguồn, rà soát 5 trục mơ hồ và hỏi gộp 1–2 batch bám mã nguồn qua `ask_user_question` nếu yêu cầu còn mở hoặc có đánh đổi lớn (nếu skip/hủy thì dùng giả định an toàn, không hỏi lặp), rồi gọi `mission_propose_plan` kèm `clarifications`, bằng chứng, phương án, rủi ro và hợp đồng kiểm thử để hiển thị Thẻ Duyệt Kế Hoạch trên WebUI.'
      : 'Hãy thực hiện **Code-First Grounding TRƯỚC khi hỏi**: khảo sát có hệ thống hiện trạng mã nguồn bằng công cụ chỉ đọc (đọc quy ước repo, entry points, callers, tests thực tế; gọi `mission_planning_research` song song cho nhiệm vụ vừa/lớn hoặc `mission_catalog_search` để chọn năng lực/persona); sau khi đã nắm mã nguồn, hỏi gộp 1–2 batch bám ngữ cảnh qua `ask_user_question` khi phạm vi còn mở hoặc có đánh đổi kiến trúc/UX quan trọng (nếu đặc tả đã khóa thì bỏ qua; nếu skip/hủy thì dùng giả định an toàn, không hỏi lặp), rồi gọi `mission_propose_plan` kèm `clarifications`, `design_options`, `risks`, `assertions`, `capabilities` và phân công task (`mode: "readonly"` hoặc `"worktree"` với mô tả 5 phần + Cross-Task Interface Contracts) để hiển thị Thẻ Duyệt Kế Hoạch trên WebUI.')
  return [
    '[DSH Mission] Mục tiêu mới từ người dùng:',
    objective,
    ...(fpLine ? ['', fpLine] : []),
    '',
    modeHint,
  ].join('\n')
}

/**
 * Create a plugin-sourced user-role message that NEVER carries `{ kind: 'user' }`,
 * preventing Goal authority spoofing (`dsh-tool-goal/src/authority.ts`).
 */
export function createMissionMessage(text, summary, attachments = []) {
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

export function summarize(result) {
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

export function withTimeout(promise, ms) {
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

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}
