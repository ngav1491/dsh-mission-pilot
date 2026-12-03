import { randomBytes } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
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
  cleanupMissionWorktrees,
  ensureTaskWorktree,
  inspectGitRepo,
  summarizeWorktreeState,
  validateWorktree,
} from './worktree.js'
import { importHostModule } from './schema.js'
import {
  DEFAULT_MAX_VALIDATION_ROUNDS,
  MAX_HISTORY_ENTRIES,
  createMissionStore,
  defaultStorageRoot,
  hydratePlan,
  serializePlan,
} from './state.js'
import { registerMissionTools } from './tools.js'

const llmHost = await importHostModule('@deepseek-ai/dsh-llm')

export { Config } from './models.js'
export const name = 'mission-pilot'
export const inject = ['commands']

const APPROVE_LABEL = 'Duyệt & Chạy Mission'
const REVISE_LABEL = 'Chỉnh sửa kế hoạch'
const REVIEW_QUESTION_ID = 'mission-plan-review'
const ESCALATE_QUESTION_ID = 'mission-validation-escalation'
const SEAL_WITH_WARNING_LABEL = 'Chấp nhận & Đóng Mission (kèm cảnh báo)'
const EXTEND_VALIDATION_LABEL = 'Chạy thêm 1 vòng kiểm định'
const MISSION_GOAL_MAX_ROUNDS = 24
const MAX_REPORT_FILE_BYTES = 512 * 1024
const MAX_INLINE_REPORT_CHARS = 200_000
const SNAPSHOT_INLINE_THRESHOLD = 16_000

const HELP = `Mission — điều phối tự động trên DSH WebUI (Lead · Worker · Validator)
/mission <mục tiêu> — khởi chạy luồng Mission trên WebUI: Lead khảo sát → hiện Thẻ Duyệt Kế Hoạch → chạy dàn Worker → kiểm định qua Validator độc lập → báo cáo nghiệm thu
/mission — xem nhanh trạng thái Mission hiện tại, tiến độ các Task và cấu hình 3 vai trò model
/mission models — kiểm tra chi tiết cấu hình model Lead / Worker / Validator và giới hạn maxWorkers
/mission board — xem bảng Shared tasks của Agent Teams
/mission pause | resume — tạm dừng hoặc mở lại việc cấp phát Worker/Validator mới
/mission clear — đóng/xóa Mission hiện tại khi không còn Worker/Validator đang chạy`

const START_USAGE = '/mission start worker|validator <worktree tuyệt đối> :: <mô tả việc>'
const ok = text => ({ kind: 'success', text })
const err = text => ({ kind: 'error', text })
const ttl = 5 * 60_000
const token = () => randomBytes(8).toString('hex')
const keyOf = r => JSON.stringify([r.provider, r.model, r.reasoningEffort ?? null])
const printable = s => typeof s === 'string' && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cf}]/u.test(s)
const usage = text => err(`${text}\nDùng /mission help để xem hướng dẫn.`)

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

function kickoffMessageText(objective) {
  return [
    '[DSH Mission] Mục tiêu mới từ người dùng:',
    objective,
    '',
    'Hãy khảo sát nhanh hiện trạng liên quan bằng công cụ đọc, chia thành các task hợp lý (`mode: "readonly"` cho tác vụ chỉ đọc/đánh giá; `mode: "worktree"` cho tác vụ sửa code trong Git), rồi gọi ngay công cụ `mission_propose_plan` để hiển thị Thẻ Duyệt Kế Hoạch trên WebUI cho người dùng bấm duyệt.',
  ].join('\n')
}

function createUserMessage(text, attachments = []) {
  if (typeof llmHost?.createUserMessage !== 'function') {
    throw new Error('Mission: Host không cung cấp createUserMessage.')
  }
  return llmHost.createUserMessage({
    content: [...attachments, { type: 'text', text }],
    source: { kind: 'user' },
  })
}

function sanitizeWriteScopes(scopes) {
  if (!Array.isArray(scopes)) return []
  const seen = new Set()
  const clean = []
  for (const raw of scopes) {
    if (typeof raw !== 'string') continue
    const normalized = raw.trim().replaceAll('\\', '/').replace(/^\.\//u, '').replace(/^\/+/u, '').replace(/\/+$/u, '')
    if (!normalized || normalized === '.' || /^[a-z]:/iu.test(normalized)) continue
    const parts = normalized.split('/')
    if (parts.some(seg => !seg || seg === '.' || seg === '..')) continue
    if (!seen.has(normalized)) {
      seen.add(normalized)
      clean.push(normalized)
    }
  }
  return clean
}

function validateProposedTasks(rawTasks) {
  if (!Array.isArray(rawTasks) || rawTasks.length < 1 || rawTasks.length > 16) {
    throw new Error('Kế hoạch Mission cần từ 1 đến 16 task.')
  }
  const byId = new Map()
  const normalized = []
  for (const item of rawTasks) {
    const id = String(item?.id ?? '').trim()
    if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(id)) {
      throw new Error(`Task ID "${id}" không hợp lệ (chỉ dùng chữ cái, số, gạch ngang/dưới, dài 1–48 ký tự).`)
    }
    if (byId.has(id)) throw new Error(`Trùng lặp Task ID "${id}" trong kế hoạch.`)
    const subject = String(item?.subject ?? '').trim()
    if (!subject || subject.length > 180) {
      throw new Error(`Tiêu đề của task "${id}" không được rỗng và tối đa 180 ký tự.`)
    }
    const description = String(item?.description ?? '').trim()
    if (!description || description.length > 12_000) {
      throw new Error(`Mô tả của task "${id}" không được rỗng và tối đa 12.000 ký tự.`)
    }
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
    const entry = {
      id,
      subject,
      description,
      mode,
      writeScopes,
      blockedBy,
      teamTaskId: null,
      status: 'pending',
      workerName: null,
      worktree: null,
      branch: null,
      attempts: 0,
      lastSummary: null,
      gitSummary: null,
    }
    byId.set(id, entry)
    normalized.push(entry)
  }

  for (const task of normalized) {
    for (const dep of task.blockedBy) {
      if (dep === task.id) throw new Error(`Task "${task.id}" không thể tự phụ thuộc vào chính nó.`)
      if (!byId.has(dep)) throw new Error(`Task "${task.id}" khai báo blocked_by "${dep}" không tồn tại trong kế hoạch.`)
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
  for (const task of normalized) visit(task.id)

  return normalized
}

function buildPlanReviewMarkdown({ title, objective, summary, tasks, live, displayNames }) {
  const lines = [
    `# ${title}`,
    '',
    `**Mục tiêu:** ${objective}`,
    '',
    '### Cấu hình thực thi Mission',
    `- **Lead:** \`${formatRoute(live.lead, displayNames)}\``,
    `- **Worker:** \`${formatRoute(live.worker, displayNames)}\` *(tối đa ${live.maxWorkers} worker song song)*`,
    `- **Validator:** \`${formatRoute(live.validator, displayNames)}\` *(kiểm định độc lập)*`,
    '',
    '### Tóm tắt khảo sát & chiến lược',
    summary,
    '',
    '### Danh sách gói công việc (Tasks)',
    '| ID | Công việc | Chế độ | Phụ thuộc | Phạm vi sửa file |',
    '|---|---|---|---|---|',
  ]
  for (const t of tasks) {
    const modeLabel = t.mode === 'readonly' ? 'Chỉ đọc (`readonly`)' : 'Git Worktree (`worktree`)'
    const deps = t.blockedBy.length ? t.blockedBy.map(d => `\`${d}\``).join(', ') : '—'
    const scopes = t.writeScopes.length ? t.writeScopes.map(s => `\`${s}\``).join(', ') : '—'
    lines.push(`| \`${t.id}\` | ${t.subject.replaceAll('|', '\\|')} | ${modeLabel} | ${deps} | ${scopes} |`)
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
      '- TUYỆT ĐỐI KHÔNG tạo, sửa hoặc xóa tệp dự án.',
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

function buildValidatorPrompt(plan, { inlineReport = '', snapshotPath = null, sourceReportPath = '', fileExcerpt = '' }, focusAreas) {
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

  const snapshotBlock = snapshotPath
    ? [
      '',
      `BẢN CHỤP BÁO CÁO ỨNG VIÊN BẤT BIẾN (FROZEN SNAPSHOT): ${snapshotPath}`,
      ...(sourceReportPath && sourceReportPath !== snapshotPath
        ? [`(Bản chụp cố định từ nguồn: ${sourceReportPath} — CHỈ đối chiếu tệp snapshot bất biến ở trên để tránh lệch dữ liệu nếu bản gốc thay đổi.)`]
        : ['(Hãy dùng công cụ read đọc toàn bộ tệp snapshot bất biến trên để kiểm định chi tiết.)']),
    ].join('\n')
    : (sourceReportPath
      ? `\nĐường dẫn tệp báo cáo ứng viên: ${sourceReportPath} (hãy dùng công cụ read đọc đầy đủ để đối chiếu).`
      : '')

  const header = [
    'Bạn là Mission Validator độc lập (cổng kiểm định chất lượng cuối cùng của DSH Mission).',
    '',
    'NGUYÊN TẮC BẮT BUỘC:',
    '1. TUYỆT ĐỐI KHÔNG sửa đổi, tạo mới hay xóa tệp mã nguồn của dự án.',
    '2. KHÔNG gửi tin nhắn tiến độ giữa chừng cho Lead (không dùng send_message để báo tạm); chỉ trả MỘT biên bản kiểm định hoàn chỉnh duy nhất khi kết thúc lượt.',
    '3. Tự mình đối chiếu trực tiếp mã nguồn, git diff/log, test hoặc bằng chứng thực tế trong workspace đối với từng tiêu chí nghiệm thu — không tin mù quáng vào lời tóm tắt của Worker/Lead.',
    '4. Phân biệt rõ lỗi nghiêm trọng (blocker: sai sự thật/bằng chứng, thiếu tiêu chí cốt lõi, lỗi logic) với lưu ý diễn đạt nhỏ (minor note).',
    '5. Ở cuối biên bản, BẮT BUỘC ghi rõ đúng một dòng kết luận theo một trong ba định dạng:',
    '   MISSION_VERDICT: PASS',
    '   MISSION_VERDICT: PASS_WITH_NOTES',
    '   MISSION_VERDICT: RETRY',
    '   - PASS: đạt toàn bộ mục tiêu và tiêu chí nghiệm thu có bằng chứng xác thực, không còn lỗi đáng kể.',
    '   - PASS_WITH_NOTES: đã đạt toàn bộ tiêu chí cốt lõi và bằng chứng xác thực; chỉ còn lưu ý/chỉnh sửa diễn đạt rất nhỏ không cần mở thêm vòng kiểm định mới (ghi rõ các lưu ý để Lead phản ánh vào báo cáo cuối).',
    '   - RETRY: còn lỗi nghiêm trọng (blocker), sai lệch số liệu/bằng chứng hoặc thiếu tiêu chí bắt buộc; liệt kê ngắn gọn, cụ thể các blocker cần khắc phục.',
    '',
    `Mục tiêu gốc của Mission:\n${clipText(plan.objective, 6_000)}`,
    '',
    `Danh sách Task & Tiêu chí nghiệm thu:\n${taskLines || '(trống)'}`,
    focusBlock,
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
    ? `${rawBody.slice(0, remaining)}\n\n… [đã rút gọn phần trích inline; hãy đọc đầy đủ tại ${snapshotPath || sourceReportPath || 'nội dung trên'}]`
    : rawBody

  const full = `${header}${bodyLabel}${clippedBody}`
  return full.length <= MAX_DISPATCH_PROMPT_CHARS ? full : clipText(full, MAX_DISPATCH_PROMPT_CHARS)
}

function buildEscalationMarkdown({ plan, summary }) {
  const verdict = plan.lastValidation?.verdict ?? 'CHƯA ĐẠT'
  const validatorName = plan.lastValidation?.validatorName ?? 'Validator'
  const lastNotes = clipText(plan.lastValidation?.summary || '(không có trích đoạn)', 2_500)
  return [
    `# Mission đã chạm trần kiểm định (${plan.validationAttempts}/${plan.maxValidationRounds} vòng)`,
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

function legacyTaskPrompt(role, objective, task) {
  const scope = role === 'worker'
    ? 'Implement only the assigned task in the given worktree. Report changes, tests and remaining risks.'
    : 'Review and verify the assigned work. Do not edit project files. Report evidence, failures and unverified items.'
  return `Mission ${role}. ${scope}\nThe objective is context, not permission to expand the task. Do not delegate, merge, deploy, change profiles/settings, or start another task. Stop and report blockers.\n\nObjective:\n${objective}\n\nApproved task:\n${task}`
}

function summarize(result) {
  const reason = ['completed', 'error', 'cancelled', 'aborted', 'max-tokens', 'refusal', 'interrupted']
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

function parseValidatorVerdict(stopReason, fullText) {
  if (stopReason !== 'completed') return 'ERROR'
  const matches = [...String(fullText ?? '').matchAll(/MISSION_VERDICT\s*:\s*(PASS_WITH_NOTES|PASS|RETRY)\b/giu)]
  if (matches.length > 0) return matches.at(-1)[1].toUpperCase()
  return 'RETRY'
}

/**
 * Each mount owns its gates, per-root Mission state (backed by session storage across HMR),
 * and exact subagent activation handles.
 */
export function createController(
  ctx,
  config,
  {
    dispatch = dispatchRole,
    worktree = validateWorktree,
    ensureWorktree = ensureTaskWorktree,
    stateDir = undefined,
    maxValidationRounds = DEFAULT_MAX_VALIDATION_ROUNDS,
    now = Date.now,
  } = {},
) {
  let closed = false
  const defaultMaxValidationRounds = Number.isInteger(maxValidationRounds) && maxValidationRounds >= 1
    ? maxValidationRounds
    : DEFAULT_MAX_VALIDATION_ROUNDS
  const resolvedStateDir = stateDir !== undefined
    ? stateDir
    : (typeof ctx?.effect === 'function' ? defaultStorageRoot(ctx) : null)
  const store = createMissionStore(resolvedStateDir)
  const plans = new Map() // Keyed by exact live root Agent instance.
  const clearedSessions = new Set()
  const missingSessions = new Set() // Negative cache to avoid repeated fs checks for non-mission sessions.
  const syncingGoals = new Set() // Re-entrancy guard for Mission <-> DSH GoalService sync.
  const leases = new Map() // Exclusive worktree path -> running job.
  const draining = new Set()

  const rootIsLive = agent => !closed && !!agent?.session?.id &&
    ctx.get('agents')?.get(agent.session.id) === agent && ctx.get('subagents')?.rootOf(agent) === agent
  const cwdOf = agent => ctx.get('workingDirectory')?.get(agent.session)

  function getPlan(agent) {
    if (!agent?.session?.id) return undefined
    const existing = plans.get(agent)
    if (existing) return existing
    const sessionId = agent.session.id
    if (clearedSessions.has(sessionId) || missingSessions.has(sessionId) || !rootIsLive(agent)) return undefined
    const loaded = hydratePlan(store.load(sessionId))
    if (loaded) {
      plans.set(agent, loaded)
      return loaded
    }
    missingSessions.add(sessionId)
    return undefined
  }

  function persist(agent, plan) {
    if (!agent?.session?.id || !plan) return
    missingSessions.delete(agent.session.id)
    store.save(agent.session.id, serializePlan(plan))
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

    if (change.operation === 'pause') {
      plan.paused = true
      plan.epoch++
      plan.pending = null
      for (const job of plan.jobs) if (!job.activation) stopJob(job).catch(() => {})
      persist(agent, plan)
      return
    }
    if (change.operation === 'resume') {
      if (plan.paused) {
        plan.paused = false
        persist(agent, plan)
      }
      return
    }
    if (change.operation === 'edit' && typeof change.goal?.objective === 'string') {
      const edited = stripGoalPrefix(change.goal.objective)
      if (edited) {
        plan.objective = edited
        if (plan.title) plan.title = edited
        persist(agent, plan)
      }
      return
    }
    if (change.operation === 'clear' || (change.operation === 'complete' && plan.phase !== 'completed')) {
      plan.goalId = null
      persist(agent, plan)
    }
  }

  const usable = (agent, plan, signal) =>
    !signal?.aborted && rootIsLive(agent) && getPlan(agent) === plan && !plan.paused

  function isMissionLead(agent) {
    if (!rootIsLive(agent)) return false
    const plan = getPlan(agent)
    return Boolean(plan && plan.phase !== 'completed')
  }

  async function ensureTeamsEnabled(agent, signal) {
    const teams = ctx.get('agentTeams')
    if (!teams) return undefined
    if (teams.isEnabled(agent) !== true) {
      if (typeof teams.setEnabled === 'function') {
        await teams.setEnabled(agent, true, signal)
      } else {
        throw new Error('Mission cần Agent Teams: hãy bật Enable agent teamwork ở menu model của phiên gốc rồi thử lại.')
      }
    }
    return teams
  }

  function room(plan, role, cwd, maxWorkers, mode = 'worktree') {
    if (mode === 'worktree' && leases.has(cwd)) return false
    if (role === 'validator') return plan.jobs.size === 0
    return plan.jobs.size < maxWorkers && [...plan.jobs].every(job => job.role === 'worker')
  }

  async function syncTeamTaskOnStart(agent, task, childId, signal) {
    const teams = ctx.get('agentTeams')
    if (!task?.teamTaskId || typeof teams?.getTask !== 'function' || typeof teams?.updateTask !== 'function') return
    try {
      let current = teams.getTask(agent, task.teamTaskId)
      if (current.status === 'completed') {
        current = await teams.updateTask(agent, {
          taskId: task.teamTaskId,
          expectedRevision: current.revision,
          action: 'reopen',
        }, signal)
      }
      if (childId && (current.status === 'pending' || current.status === 'in_progress')) {
        await teams.updateTask(agent, {
          taskId: task.teamTaskId,
          expectedRevision: current.revision,
          action: 'reassign',
          owner: childId,
        }, signal)
      }
    } catch {
      /* Board synchronization is best-effort so mock/offline tests never fail on missing child catalog entries. */
    }
  }

  async function syncTeamTaskOnFinish(agent, task, completed) {
    const teams = ctx.get('agentTeams')
    if (!task?.teamTaskId || typeof teams?.getTask !== 'function' || typeof teams?.updateTask !== 'function') return
    try {
      let current = teams.getTask(agent, task.teamTaskId)
      if (current.status === 'pending' && completed) {
        current = await teams.updateTask(agent, {
          taskId: task.teamTaskId,
          expectedRevision: current.revision,
          action: 'claim',
        })
      }
      if (current.status !== 'in_progress') return
      await teams.updateTask(agent, {
        taskId: task.teamTaskId,
        expectedRevision: current.revision,
        action: completed ? 'complete' : 'release',
      })
    } catch {
      /* Ignore board races if user/teammate already updated the task. */
    }
  }

  function finish(agent, plan, job, summary) {
    if (!plan.jobs.delete(job)) return
    if (job.leaseKey && leases.get(job.leaseKey) === job) leases.delete(job.leaseKey)
    plan.history.push({ name: job.name, role: job.role, taskId: job.taskId ?? null, reason: summary.reason, text: summary.text })
    if (plan.history.length > MAX_HISTORY_ENTRIES) plan.history.shift()
    persist(agent, plan)
  }

  function stopJob(job) {
    job.ctrl.abort()
    return job.stopping ??= (async () => {
      const activation = await job.start?.catch(() => undefined)
      if (activation) await activation.dispose()
    })()
  }

  function forget(agent, { deletePersisted = false } = {}) {
    const plan = plans.get(agent)
    if (deletePersisted && agent?.session?.id) {
      clearedSessions.add(agent.session.id)
      missingSessions.add(agent.session.id)
      store.remove(agent.session.id)
    }
    if (!plan) return Promise.resolve()
    plans.delete(agent)
    plan.pending = null
    plan.epoch++
    const done = Promise.allSettled([...plan.jobs].map(stopJob)).then(out => {
      if (out.some(v => v.status === 'rejected')) {
        throw new Error('Mission: không thể xác nhận đã dừng tất cả activation.')
      }
    })
    draining.add(done)
    done.then(() => draining.delete(done), () => draining.delete(done))
    return done
  }

  function dispose() {
    closed = true
    for (const agent of [...plans.keys()]) forget(agent, { deletePersisted: false })
    return Promise.all([...draining]).then(() => undefined)
  }

  function readyTasksOf(plan) {
    if (!Array.isArray(plan?.tasks)) return []
    const byId = new Map(plan.tasks.map(t => [t.id, t]))
    return plan.tasks.filter(task =>
      (task.status === 'pending' || task.status === 'failed') &&
      task.blockedBy.every(depId => byId.get(depId)?.status === 'completed'))
  }

  function renderPromptContext(agent) {
    const plan = getPlan(agent)
    if (!plan || plan.phase === 'completed') return ''
    const running = [...plan.jobs].map(j => `${j.name} (${j.role}${j.taskId ? ` · ${j.taskId}` : ''})`)
    const taskLines = (plan.tasks ?? []).map(t => {
      const deps = t.blockedBy?.length ? ` blockedBy=[${t.blockedBy.join(',')}]` : ''
      const branch = t.branch ? ` branch=${t.branch}` : ''
      const worker = t.workerName ? ` worker=${t.workerName}` : ''
      return `  - ${t.id}: status=${t.status} mode=${t.mode}${deps}${worker}${branch} — ${t.subject}`
    })
    const attempts = plan.validationAttempts ?? 0
    const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
    const passedCurrent = plan.validatedCycle === plan.validationCycle && isPassingVerdict(plan.lastValidation?.verdict)
    const validationLine = plan.lastValidation
      ? `Validator gần nhất (${plan.lastValidation.validatorName}): verdict=${plan.lastValidation.verdict} (vòng ${attempts}/${maxRounds}, cycle=${plan.lastValidation.cycle}/${plan.validationCycle})`
      : `Validator: chưa chạy cho chu kỳ hiện tại (vòng ${attempts}/${maxRounds})`
    const limitAlert = !passedCurrent && attempts >= maxRounds && plan.jobs.size === 0
      ? `⚠️ ĐÃ CHẠM TRẦN KIỂM ĐỊNH (${attempts}/${maxRounds}): hãy gọi mission_complete ngay để mở thẻ xin quyết định của người dùng (không gọi mission_validate thêm).`
      : null
    return [
      `<mission-state id="${plan.id}" phase="${plan.phase}" paused="${plan.paused}" runningJobs="${plan.jobs.size}" validationAttempts="${attempts}" maxValidationRounds="${maxRounds}">`,
      `Mục tiêu: ${plan.objective}`,
      `Đang chạy (${plan.jobs.size}): ${running.length ? running.join(', ') : 'không có'}`,
      taskLines.length ? `Tasks (${plan.tasks.length}):\n${taskLines.join('\n')}` : 'Tasks: chưa lập kế hoạch (hãy gọi mission_propose_plan)',
      validationLine,
      ...(limitAlert ? [limitAlert] : []),
      '</mission-state>',
    ].join('\n')
  }

  async function proposePlan(agent, args, exec) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được đề xuất kế hoạch Mission.')
    const plan = getPlan(agent)
    if (!plan || plan.phase === 'completed') throw new Error('Chưa có Mission đang mở trên phiên này.')
    if (plan.approved) throw new Error('Kế hoạch Mission đã được duyệt; hãy gọi mission_dispatch hoặc mission_validate.')
    if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause). Hãy mở lại bằng /mission resume trước.')
    if (plan.jobs.size > 0) throw new Error('Đang có Worker/Validator chạy; không thể thay đổi kế hoạch lúc này.')

    const title = String(args?.title ?? '').trim()
    const summary = String(args?.summary ?? '').trim()
    if (!title || title.length > 200) throw new Error('Tiêu đề kế hoạch không được rỗng và tối đa 200 ký tự.')
    if (!summary || summary.length > 8000) throw new Error('Tóm tắt khảo sát không được rỗng và tối đa 8.000 ký tự.')

    const tasks = validateProposedTasks(args?.tasks)
    if (tasks.some(t => t.mode === 'worktree')) {
      const rootCwd = cwdOf(agent)
      const repo = await inspectGitRepo(rootCwd)
      if (!repo.isGitRepo || !repo.head) {
        throw new Error(
          `Kế hoạch có task dùng mode="worktree" nhưng thư mục "${rootCwd}" không phải Git repository đã có commit HEAD. `
          + 'Nếu chỉ phân tích/đánh giá, hãy chuyển các task sang mode="readonly"; nếu sửa code, hãy khởi tạo Git commit trước.',
        )
      }
    }

    const live = await validateLiveConfig(ctx, config, agent, exec?.signal)
    const displayNames = await resolveDisplayNames(ctx, [live.lead, live.worker, live.validator])
    const markdown = buildPlanReviewMarkdown({
      title,
      objective: plan.objective,
      summary,
      tasks,
      live,
      displayNames,
    })

    const interaction = ctx.get('userQuestions')
    if (typeof interaction?.ask !== 'function') {
      throw new Error('Không tìm thấy dịch vụ thẻ tương tác WebUI (userQuestions) trên phiên này.')
    }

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
          intent: { kind: 'plan-review', approve: APPROVE_LABEL, callId: exec?.callId },
        }],
        agent,
        signal: exec?.signal,
      })
    } catch (cause) {
      if (cause && typeof cause === 'object' && cause.code === 'ASK_CANCELLED') {
        exec?.concludeTurn?.()
        // Disarm DSH Goal continuation so goal-round-driver does not hijack the turn
        // before the user finishes typing their feedback in the chat box.
        syncGoalDisarm(agent, plan)
        return {
          status: 'dismissed',
          approved: false,
          ready_task_ids: [],
          feedback: '',
          message: 'Người dùng đã đóng thẻ duyệt kế hoạch để phản hồi trực tiếp trong khung chat. Giữ nguyên trạng thái lập kế hoạch.',
        }
      }
      throw cause
    }

    if (closed || !rootIsLive(agent) || getPlan(agent) !== plan) {
      throw new Error('Phiên Mission đã đóng hoặc tải lại trong lúc chờ duyệt; hãy trình bày lại kế hoạch.')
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

    // Populate Agent Teams Shared Task Board automatically.
    const teams = await ensureTeamsEnabled(agent, exec?.signal)
    if (typeof teams?.createTask === 'function') {
      const idMap = new Map()
      for (const t of tasks) {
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
    }

    plan.title = title
    plan.summary = summary
    plan.tasks = tasks
    plan.approved = true
    plan.phase = 'executing'
    plan.validationCycle++
    persist(agent, plan)
    syncGoalOnApprove(agent, plan)

    const readyIds = readyTasksOf(plan).map(t => t.id)
    return {
      status: 'approved',
      approved: true,
      ready_task_ids: readyIds,
      feedback: '',
      message: `Người dùng đã DUYỆT kế hoạch Mission (${tasks.length} task đã được tạo trên bảng Shared Tasks). Các task sẵn sàng chạy ngay: ${readyIds.join(', ')}. Hãy gọi mission_dispatch ngay ở bước tiếp theo!`,
    }
  }

  async function dispatchTasks(agent, { taskIds, retryNotes } = {}, signal) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được điều phối Worker.')
    const plan = getPlan(agent)
    if (!plan || !plan.approved) throw new Error('Kế hoạch Mission chưa được duyệt. Hãy gọi mission_propose_plan trước.')
    if (plan.phase === 'completed') throw new Error('Mission này đã nghiệm thu và đóng.')
    if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')
    if ([...plan.jobs].some(job => job.role === 'validator')) {
      throw new Error('Validator đang chạy; hãy đợi Validator hoàn tất trước khi cấp phát Worker.')
    }

    await ensureTeamsEnabled(agent, signal)
    const live = await validateLiveConfig(ctx, config, agent, signal)
    const rootCwd = cwdOf(agent)
    if (!isAbsolute(rootCwd ?? '')) throw new Error('Không xác định được thư mục làm việc tuyệt đối của phiên Lead.')

    const byId = new Map(plan.tasks.map(t => [t.id, t]))
    let candidates
    if (Array.isArray(taskIds) && taskIds.length > 0) {
      const uniqueIds = [...new Set(taskIds.map(id => String(id ?? '').trim()).filter(Boolean))]
      candidates = uniqueIds.map(id => {
        const t = byId.get(id)
        if (!t) throw new Error(`Không tìm thấy task "${id}" trong kế hoạch Mission.`)
        if (t.status === 'in_progress') throw new Error(`Task "${id}" đang có Worker thực thi (${t.workerName}).`)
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
      return {
        started: [],
        deferred_task_ids: [],
        running_count: plan.jobs.size,
        message: plan.jobs.size > 0
          ? `Hiện không có thêm task mới sẵn sàng; đang có ${plan.jobs.size} Worker chạy nền. Hãy kết thúc lượt để chờ các Worker hoàn tất.`
          : 'Không còn task nào ở trạng thái chờ chạy. Nếu tất cả task đã hoàn tất, hãy gọi mission_validate.',
      }
    }

    const availableSlots = Math.max(0, live.maxWorkers - plan.jobs.size)
    if (availableSlots === 0) {
      return {
        started: [],
        deferred_task_ids: candidates.map(t => t.id),
        running_count: plan.jobs.size,
        message: `Đã đạt trần ${live.maxWorkers} Worker chạy đồng thời. Các task chờ lượt kế tiếp: ${candidates.map(t => t.id).join(', ')}. Hãy kết thúc lượt chờ Worker hiện tại hoàn thành.`,
      }
    }

    const toStart = candidates.slice(0, availableSlots)
    const deferred = candidates.slice(availableSlots).map(t => t.id)
    const started = []
    let bumpedCycle = false

    for (const task of toStart) {
      signal?.throwIfAborted()
      if (!usable(agent, plan, signal)) throw new Error('Cổng nhận việc của Mission đã đóng hoặc tạm dừng.')

      let wtInfo = null
      let targetCwd = rootCwd
      let leaseKey = null

      if (task.mode === 'worktree') {
        const wtRoot = store.worktreeRoot || `${rootCwd}.mission-worktrees`
        wtInfo = await ensureWorktree(rootCwd, {
          worktreeRoot: wtRoot,
          missionId: plan.id,
          taskId: task.id,
        })
        if (leases.has(wtInfo.worktreeTop)) {
          deferred.push(task.id)
          continue
        }
        targetCwd = wtInfo.cwd
        leaseKey = wtInfo.worktreeTop
        plan.worktrees[task.id] = wtInfo
      }

      const workerName = makeSubagentName('worker', task.id, token().slice(0, 6))
      const prompt = buildWorkerPrompt(plan, task, wtInfo, retryNotes)
      const job = {
        name: workerName,
        role: 'worker',
        mode: task.mode,
        taskId: task.id,
        route: live.worker,
        cwd: targetCwd,
        leaseKey,
        ctrl: new AbortController(),
      }
      plan.jobs.add(job)
      if (leaseKey) leases.set(leaseKey, job)

      const startSignal = AbortSignal.any([signal, job.ctrl.signal].filter(Boolean))
      job.start = Promise.resolve().then(() => {
        startSignal.throwIfAborted()
        if (!usable(agent, plan, startSignal)) throw new Error('Cổng Mission đã đóng trước khi khởi chạy Worker.')
        return dispatch(ctx, { agent }, {
          role: 'worker',
          mode: task.mode,
          route: live.worker,
          prompt,
          name: workerName,
          label: `Mission · ${task.id}`,
          cwd: targetCwd,
          worktreeTop: wtInfo?.worktreeTop,
          delivery: 'parent',
          signal: startSignal,
        })
      })

      try {
        const activation = await job.start
        if (!activation || typeof activation.dispose !== 'function' || typeof activation.result?.then !== 'function') {
          throw new Error('Dịch vụ subagent trả về activation không hợp lệ.')
        }
        job.activation = activation
        job.name = activation.name || workerName
        task.status = 'in_progress'
        task.workerName = job.name
        task.worktree = targetCwd
        task.branch = wtInfo?.branch ?? null
        task.attempts = (task.attempts ?? 0) + 1
        plan.phase = 'executing'
        if (!bumpedCycle) {
          plan.validationCycle++
          bumpedCycle = true
        }
        persist(agent, plan)

        await syncTeamTaskOnStart(agent, task, activation.childId, startSignal)

        activation.result.then(
          async res => {
            const sum = summarize(res)
            const okRun = sum.reason === 'completed'
            if (task.mode === 'worktree' && wtInfo?.worktreeTop) {
              task.gitSummary = await summarizeWorktreeState(wtInfo.worktreeTop, wtInfo.baseHead)
            }
            task.status = okRun ? 'completed' : 'failed'
            task.lastSummary = sum.text
            await syncTeamTaskOnFinish(agent, task, okRun)
            finish(agent, plan, job, sum)
          },
          async () => {
            task.status = 'failed'
            await syncTeamTaskOnFinish(agent, task, false)
            finish(agent, plan, job, { reason: 'error', text: '' })
          },
        )

        if (!usable(agent, plan, startSignal) || job.stopping) {
          await stopJob(job)
          throw new Error('Mission đã tạm dừng/đóng ngay trong lúc khởi tạo Worker.')
        }

        started.push({
          task_id: task.id,
          worker_name: job.name,
          mode: task.mode,
          cwd: targetCwd,
          branch: wtInfo?.branch ?? '(workspace)',
        })
      } catch (error) {
        task.status = 'pending'
        finish(agent, plan, job, { reason: 'error', text: error?.message ?? '' })
        throw error
      }
    }

    const summaryLines = [
      `Đã khởi chạy ${started.length} Worker song song (${started.map(s => `${s.task_id} → @${s.worker_name}`).join(', ')}).`,
      ...(deferred.length ? [`Các task chờ slot trống tiếp theo: ${deferred.join(', ')}.`] : []),
      'Khi mỗi Worker hoàn thành, kết quả sẽ tự động gửi về đánh thức phiên Lead. Hãy kết thúc lượt hiện tại để chờ báo cáo từ các Worker.',
    ]
    return {
      started,
      deferred_task_ids: deferred,
      running_count: plan.jobs.size,
      message: summaryLines.join('\n'),
    }
  }

  async function runValidator(agent, { candidateReport, reportPath, focusAreas } = {}, signal) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được gọi Validator.')
    const plan = getPlan(agent)
    if (!plan || !plan.approved) throw new Error('Kế hoạch Mission chưa được duyệt.')
    if (plan.phase === 'completed') throw new Error('Mission này đã đóng.')
    if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')
    if (plan.jobs.size > 0) {
      const names = [...plan.jobs].map(j => j.name).join(', ')
      throw new Error(`Không thể chạy Validator khi vẫn còn ${plan.jobs.size} tác vụ đang chạy (${names}). Hãy đợi tất cả Worker hoàn tất trước.`)
    }
    const incomplete = (plan.tasks ?? []).filter(t => t.status !== 'completed')
    if (incomplete.length > 0) {
      throw new Error(`Chưa thể kiểm định: còn ${incomplete.length} task chưa hoàn tất (${incomplete.map(t => `${t.id}:${t.status}`).join(', ')}).`)
    }

    const attempts = plan.validationAttempts ?? 0
    const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
    if (attempts >= maxRounds) {
      throw new Error(
        `Đã chạm trần ${attempts}/${maxRounds} vòng kiểm định Validator. `
        + 'Hãy gọi mission_complete ngay để hiển thị thẻ quyết định cho người dùng chọn "Chấp nhận & Đóng Mission (kèm cảnh báo)" hoặc "Chạy thêm 1 vòng kiểm định".',
      )
    }

    const inlineReport = typeof candidateReport === 'string' ? candidateReport.trim() : ''
    const rawReportPath = typeof reportPath === 'string' ? reportPath.trim() : ''
    if (!inlineReport && !rawReportPath) {
      throw new Error('Cần truyền candidate_report hoặc report_path (đường dẫn tuyệt đối tới tệp báo cáo ứng viên) để Validator kiểm định.')
    }
    if (inlineReport.length > MAX_INLINE_REPORT_CHARS) {
      throw new Error(`candidate_report vượt quá giới hạn ${MAX_INLINE_REPORT_CHARS.toLocaleString('vi-VN')} ký tự; hãy ghi ra tệp và truyền qua report_path.`)
    }

    let fileContent = ''
    if (rawReportPath) {
      if (!isAbsolute(rawReportPath)) {
        throw new Error('report_path phải là đường dẫn tuyệt đối tới tệp báo cáo ứng viên.')
      }
      let stat
      try {
        stat = statSync(rawReportPath)
      } catch {
        throw new Error(`Không tìm thấy tệp báo cáo tại report_path "${rawReportPath}".`)
      }
      if (!stat.isFile()) {
        throw new Error(`report_path "${rawReportPath}" không phải tệp thường.`)
      }
      if (stat.size === 0) {
        throw new Error(`Tệp báo cáo tại "${rawReportPath}" đang rỗng.`)
      }
      if (stat.size > MAX_REPORT_FILE_BYTES) {
        throw new Error(`Tệp báo cáo tại "${rawReportPath}" vượt quá giới hạn ${Math.round(MAX_REPORT_FILE_BYTES / 1024)} KB.`)
      }
      fileContent = readFileSync(rawReportPath, 'utf8')
      if (!fileContent.trim()) {
        throw new Error(`Tệp báo cáo tại "${rawReportPath}" chỉ chứa khoảng trắng.`)
      }
    }

    await ensureTeamsEnabled(agent, signal)
    const live = await validateLiveConfig(ctx, config, agent, signal)
    const rootCwd = cwdOf(agent)
    if (!isAbsolute(rootCwd ?? '')) throw new Error('Không xác định được thư mục làm việc của Lead.')

    const nextRound = attempts + 1
    let snapshotPath = null
    if (rawReportPath) {
      snapshotPath = store.writeReportSnapshot(agent.session.id, nextRound, fileContent)
    } else if (inlineReport.length > SNAPSHOT_INLINE_THRESHOLD) {
      snapshotPath = store.writeReportSnapshot(agent.session.id, nextRound, inlineReport)
    }

    const validatorName = makeSubagentName('validator', 'audit', token().slice(0, 6))
    const prompt = buildValidatorPrompt(
      plan,
      {
        inlineReport: snapshotPath && !rawReportPath && inlineReport.length > SNAPSHOT_INLINE_THRESHOLD
          ? clipText(inlineReport, 6_000)
          : inlineReport,
        snapshotPath,
        sourceReportPath: rawReportPath,
        fileExcerpt: !inlineReport && fileContent ? clipText(fileContent, 6_000) : '',
      },
      focusAreas,
    )
    const cycleAtStart = plan.validationCycle
    const job = {
      name: validatorName,
      role: 'validator',
      mode: 'readonly',
      taskId: null,
      route: live.validator,
      cwd: rootCwd,
      leaseKey: null,
      ctrl: new AbortController(),
    }
    plan.jobs.add(job)
    plan.phase = 'validating'
    persist(agent, plan)

    const startSignal = AbortSignal.any([signal, job.ctrl.signal].filter(Boolean))
    job.start = Promise.resolve().then(() => {
      startSignal.throwIfAborted()
      if (!usable(agent, plan, startSignal)) throw new Error('Cổng Mission đã đóng trước khi khởi chạy Validator.')
      return dispatch(ctx, { agent }, {
        role: 'validator',
        mode: 'readonly',
        route: live.validator,
        prompt,
        name: validatorName,
        label: 'Mission · validator',
        cwd: rootCwd,
        delivery: 'parent',
        signal: startSignal,
      })
    })

    try {
      const activation = await job.start
      if (!activation || typeof activation.dispose !== 'function' || typeof activation.result?.then !== 'function') {
        throw new Error('Dịch vụ subagent trả về Validator activation không hợp lệ.')
      }
      job.activation = activation
      job.name = activation.name || validatorName
      plan.validationAttempts = nextRound
      persist(agent, plan)

      activation.result.then(
        res => {
          const sum = summarize(res)
          const verdict = parseValidatorVerdict(sum.reason, sum.fullText)
          plan.lastValidation = {
            validatorName: job.name,
            stopReason: sum.reason,
            verdict,
            summary: sum.text,
            cycle: cycleAtStart,
            round: nextRound,
            snapshotPath: snapshotPath ?? null,
            at: now(),
          }
          if (isPassingVerdict(verdict) && plan.validationCycle === cycleAtStart) {
            plan.validatedCycle = cycleAtStart
          }
          if (plan.phase === 'validating') plan.phase = 'executing'
          finish(agent, plan, job, sum)
        },
        () => {
          plan.lastValidation = {
            validatorName: job.name,
            stopReason: 'error',
            verdict: 'ERROR',
            summary: '',
            cycle: cycleAtStart,
            round: nextRound,
            snapshotPath: snapshotPath ?? null,
            at: now(),
          }
          if (plan.phase === 'validating') plan.phase = 'executing'
          finish(agent, plan, job, { reason: 'error', text: '' })
        },
      )

      if (!usable(agent, plan, startSignal) || job.stopping) {
        await stopJob(job)
        plan.phase = 'executing'
        persist(agent, plan)
        throw new Error('Mission đã tạm dừng/đóng trong lúc khởi tạo Validator.')
      }

      const routeStr = formatRoute(live.validator)
      const snapNote = snapshotPath ? ` (bản chụp snapshot bất biến: ${snapshotPath})` : ''
      return {
        validator_name: job.name,
        model: routeStr,
        cwd: rootCwd,
        ...(snapshotPath ? { snapshot_path: snapshotPath } : {}),
        validation_round: nextRound,
        max_validation_rounds: maxRounds,
        message: `Đã khởi chạy Validator độc lập @${job.name} (${routeStr}, vòng ${nextRound}/${maxRounds})${snapNote}. Hãy kết thúc lượt hiện tại và KHÔNG chỉnh sửa tệp báo cáo trong lúc chờ; biên bản kiểm định sẽ tự động gửi về đánh thức phiên Lead khi hoàn tất.`,
      }
    } catch (error) {
      if (plan.phase === 'validating') plan.phase = 'executing'
      finish(agent, plan, job, { reason: 'error', text: error?.message ?? '' })
      throw error
    }
  }

  async function completeMission(agent, { summary } = {}, exec) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được đóng Mission.')
    const plan = getPlan(agent)
    if (!plan || !plan.approved) throw new Error('Chưa có Mission đã duyệt để đóng.')
    if (plan.jobs.size > 0) throw new Error('Vẫn còn Worker/Validator đang chạy; không thể đóng Mission.')
    const incomplete = (plan.tasks ?? []).filter(t => t.status !== 'completed')
    if (incomplete.length > 0) {
      throw new Error(`Còn ${incomplete.length} task chưa hoàn tất (${incomplete.map(t => t.id).join(', ')}).`)
    }

    const passed = plan.validatedCycle === plan.validationCycle && isPassingVerdict(plan.lastValidation?.verdict)
    let sealedWithWarning = false
    let finalVerdict = plan.lastValidation?.verdict ?? 'PASS'

    if (!passed) {
      const attempts = plan.validationAttempts ?? 0
      const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
      if (attempts < maxRounds) {
        const currentVerdict = plan.lastValidation?.verdict ?? 'CHƯA KIỂM ĐỊNH'
        throw new Error(
          `Chưa qua cổng kiểm định Validator cho chu kỳ hiện tại (trạng thái: ${currentVerdict}, vòng ${attempts}/${maxRounds}). `
          + 'Bắt buộc gọi mission_validate và đạt MISSION_VERDICT: PASS hoặc PASS_WITH_NOTES trước khi gọi mission_complete.',
        )
      }

      const interaction = ctx.get('userQuestions')
      if (typeof interaction?.ask !== 'function') {
        throw new Error(
          `Đã chạm trần ${attempts}/${maxRounds} vòng kiểm định (trạng thái gần nhất: ${plan.lastValidation?.verdict ?? 'RETRY'}) `
          + 'nhưng không có thẻ tương tác WebUI (userQuestions) để xin quyết định người dùng. Dùng /mission clear nếu muốn đóng thủ công.',
        )
      }

      let answer
      try {
        answer = await interaction.ask({
          questions: [{
            id: ESCALATE_QUESTION_ID,
            header: 'Quyết định cổng kiểm định Mission',
            question: `Mission đã chạm trần ${attempts}/${maxRounds} vòng kiểm định mà Validator chưa trả PASS. Anh muốn xử lý thế nào?`,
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
        if (cause && typeof cause === 'object' && cause.code === 'ASK_CANCELLED') {
          exec?.concludeTurn?.()
          syncGoalBlock(
            agent,
            plan,
            'validation-limit-reached',
            `Mission đã chạm trần ${attempts}/${maxRounds} vòng kiểm định; đang chờ người dùng quyết định.`,
          )
          return {
            status: 'paused_at_limit',
            validator_verdict: plan.lastValidation?.verdict ?? 'RETRY',
            removed_worktrees: 0,
            kept_worktrees: 0,
            message: `Người dùng đã đóng thẻ quyết định tại trần kiểm định (${attempts}/${maxRounds}). Đã tạm dừng tự động lặp Goal để chờ chỉ dẫn trực tiếp từ người dùng.`,
          }
        }
        throw cause
      }

      if (closed || !rootIsLive(agent) || getPlan(agent) !== plan) {
        throw new Error('Phiên Mission đã đóng hoặc tải lại trong lúc chờ quyết định kiểm định.')
      }

      const item = answer?.answers?.find(entry => entry.id === ESCALATE_QUESTION_ID)
      const acceptSeal = item?.selected?.length === 1 && item.selected[0] === SEAL_WITH_WARNING_LABEL && item.custom === undefined
      if (!acceptSeal) {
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
          message: `Người dùng chọn cấp thêm 1 vòng kiểm định (trần mới: ${plan.validationAttempts}/${plan.maxValidationRounds}).${noteSuffix} Hãy khắc phục đúng các blocker rồi gọi lại mission_validate.`,
        }
      }

      sealedWithWarning = true
      finalVerdict = 'PASSED_WITH_WARNING'
    }

    const rootCwd = cwdOf(agent)
    const cleanup = rootCwd
      ? await cleanupMissionWorktrees(rootCwd, plan.worktrees)
      : { removed: [], kept: [] }

    plan.phase = 'completed'
    plan.sealedWithWarning = sealedWithWarning
    plan.completedAt = now()
    plan.finalSummary = String(summary ?? '').trim()
    persist(agent, plan)
    syncGoalComplete(agent, plan)

    const keptNote = cleanup.kept.length
      ? ` Giữ lại ${cleanup.kept.length} worktree còn thay đổi chưa gộp (${cleanup.kept.map(k => `${k.taskId}: ${k.cwd}`).join('; ')}).`
      : ''
    const verdictDesc = sealedWithWarning
      ? `được người dùng chấp nhận đóng kèm cảnh báo kiểm định (sau ${plan.validationAttempts} vòng)`
      : `nghiệm thu đạt chuẩn (${finalVerdict} bởi @${plan.lastValidation.validatorName})`
    return {
      status: 'completed',
      validator_verdict: finalVerdict,
      removed_worktrees: cleanup.removed.length,
      kept_worktrees: cleanup.kept.length,
      message: `Mission "${plan.title || plan.objective}" đã ${verdictDesc} và đóng thành công. Đã dọn ${cleanup.removed.length} worktree tạm.${keptNote} Hãy xuất báo cáo tổng hợp cuối cùng cho người dùng.`,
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
    lines.push(
      `maxWorkers: ${cfg.maxWorkers}`,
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
    if (plan.pending && plan.pending.until <= now()) plan.pending = null
    const counts = {
      pending: 0,
      in_progress: 0,
      completed: 0,
      failed: 0,
    }
    for (const t of plan.tasks ?? []) counts[t.status] = (counts[t.status] ?? 0) + 1
    const taskProgress = plan.tasks?.length
      ? `Tiến độ Task (${plan.tasks.length}): ${counts.completed} hoàn thành · ${counts.in_progress} đang chạy · ${counts.pending} chờ · ${counts.failed} lỗi`
      : 'Tiến độ Task: đang chờ lập/duyệt kế hoạch'

    const goals = goalsService()
    const liveGoal = goals && agent && plan.goalId ? (() => {
      try { return ownedGoal(goals, agent, plan) } catch { return null }
    })() : null
    const attempts = plan.validationAttempts ?? 0
    const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds

    return [
      `Mission [${plan.id}]: ${phaseLabel(plan)}`,
      ...(plan.title ? [`Tiêu đề: ${plan.title}`] : []),
      `Mục tiêu: ${plan.objective}`,
      ...(liveGoal ? [`Goal UI: ${liveGoal.phase} (${liveGoal.activation}) — ${liveGoal.objective}`] : []),
      taskProgress,
      ...(plan.tasks ?? []).map(t =>
        `  • [${t.status}] ${t.id} (${t.mode}${t.workerName ? ` · @${t.workerName}` : ''}${t.branch ? ` · ${t.branch}` : ''}) — ${t.subject}`),
      `Đang chạy: ${plan.jobs.size}`,
      ...[...plan.jobs].map(j => `  • @${j.name} (${j.role} · ${formatRoute(j.route)}) — ${j.cwd}`),
      ...(plan.lastValidation || attempts > 0
        ? [`Kiểm định (${attempts}/${maxRounds} vòng)${plan.lastValidation ? ` — gần nhất (@${plan.lastValidation.validatorName}): ${plan.lastValidation.verdict}` : ''}`]
        : []),
      ...(plan.pending
        ? [`Bản xem trước thủ công đang chờ xác nhận: ${plan.pending.role} — ${plan.pending.cwd}`]
        : []),
      ...plan.history.slice(-4).map(h =>
        `Kết quả @${h.name}: ${h.reason}${h.text ? '\n' + h.text.slice(0, 600) : ''}`),
    ].join('\n')
  }

  async function preflightManual(inv, role, candidate) {
    await ensureTeamsEnabled(inv.agent, inv.signal)
    const rootCwd = cwdOf(inv.agent)
    if (!isAbsolute(rootCwd ?? '') || !isAbsolute(candidate)) {
      throw new Error('Đường dẫn thư mục của Lead và worktree phải là đường dẫn tuyệt đối.')
    }
    const mode = role === 'validator' && candidate === rootCwd ? 'readonly' : 'worktree'
    const cwd = mode === 'worktree' ? await worktree(rootCwd, candidate) : candidate
    const live = await validateLiveConfig(ctx, config, inv.agent, inv.signal)
    if (!isAbsolute(cwd) || rootCwd !== cwdOf(inv.agent)) {
      throw new Error('Thư mục làm việc của phiên Lead đã thay đổi trong lúc kiểm tra.')
    }
    return { cwd, rootCwd, mode, route: live[role], maxWorkers: live.maxWorkers }
  }

  async function beginPlanning(inv, objective) {
    const text = String(objective ?? '').trim()
    if (!text || text.length > 6000) return usage('Mục tiêu phải dài 1–6000 ký tự.')
    if (!rootIsLive(inv.agent)) return err('Chỉ bắt đầu Mission từ phiên Lead gốc còn hoạt động.')

    let routesInfo
    try {
      await ensureTeamsEnabled(inv.agent, inv.signal)
      routesInfo = await ensureMissionRoutes(ctx, config, inv.agent, inv.signal)
    } catch (error) {
      return err(`Không thể khởi tạo Mission: ${error?.message || String(error)}`)
    }

    const missionId = token().slice(0, 8)
    clearedSessions.delete(inv.agent.session.id)
    missingSessions.delete(inv.agent.session.id)
    const plan = {
      id: missionId,
      objective: text,
      title: null,
      summary: null,
      goalId: null,
      phase: 'planning',
      paused: false,
      approved: false,
      epoch: 0,
      validationCycle: 0,
      validatedCycle: -1,
      validationAttempts: 0,
      maxValidationRounds: defaultMaxValidationRounds,
      sealedWithWarning: false,
      lastValidation: null,
      pending: null,
      tasks: [],
      worktrees: {},
      jobs: new Set(),
      history: [],
      createdAt: now(),
      completedAt: null,
    }
    plans.set(inv.agent, plan)
    persist(inv.agent, plan)

    try {
      const msg = createUserMessage(kickoffMessageText(text), inv.attachments ?? [])
      inv.agent.followup(msg)
    } catch (error) {
      plans.delete(inv.agent)
      missingSessions.add(inv.agent.session.id)
      store.remove(inv.agent.session.id)
      return err(`Không gửi được yêu cầu khởi chạy Mission cho Lead: ${error?.message || 'kiểm tra model của phiên rồi thử lại.'}`)
    }

    const goalSync = syncGoalStart(inv.agent, plan)

    const display = await resolveDisplayNames(ctx, [routesInfo.lead, routesInfo.worker, routesInfo.validator])
    const goalLine = goalSync.attached
      ? '• Goal UI: đã bật tự động trên thanh Goal của DSH WebUI (đồng bộ Pause/Resume/Edit/Complete).'
      : goalSync.existing
        ? '• Goal UI: phiên đang có sẵn Goal thủ công chưa đóng nên Mission giữ nguyên Goal đó (không ghi đè).'
        : null
    return ok([
      `Đã khởi tạo Mission [${missionId}] trên WebUI!`,
      `• Lead: ${formatRoute(routesInfo.lead, display)}${routesInfo.switchedLead ? ' (đã tự động chuyển phiên sang model Lead)' : ''}`,
      `• Worker: ${formatRoute(routesInfo.worker, display)} (tối đa ${routesInfo.maxWorkers} song song)`,
      `• Validator: ${formatRoute(routesInfo.validator, display)}`,
      ...(goalLine ? [goalLine] : []),
      'Lead đang khảo sát và sẽ hiển thị Thẻ Duyệt Kế Hoạch ngay trên khung chat để anh bấm duyệt.',
    ].join('\n'))
  }

  async function handle(inv) {
    const { agent, rawInput, signal } = inv
    if (closed || !signal || signal.aborted) return err('Mission đã đóng hoặc lệnh đã hủy.')
    if (!printable(rawInput) || rawInput.length > 12_000) return err('Lệnh quá dài hoặc chứa ký tự điều khiển.')
    const line = rawInput.trim()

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
        'Lệnh nhanh: `/mission <mục tiêu>` | `/mission pause` | `/mission resume` | `/mission clear`',
      ].join('\n'))
    }

    const isCreateInput = /^plan\s/u.test(line)
      || !/^(help|models|status|board|pause|resume|clear|start|confirm|plan)(?:\s|$)/u.test(line)
    if (inv.attachments?.length && !isCreateInput) {
      return err('Tệp đính kèm chỉ đi kèm khi khởi tạo mục tiêu: `/mission <mục tiêu>`.')
    }

    if (line === 'models') {
      const models = await renderModelsReport(agent, signal)
      if (closed || signal.aborted) return err('Lệnh đã hủy.')
      return ok(models.text)
    }

    if (line === 'status') return ok(renderStatusReport(plan, agent))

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
      const rows = tasks.slice(0, 60).map(task => {
        const owner = task.ownerName ? `@${task.ownerName}` : 'chưa gán'
        const blocked = task.blockedBy?.length ? ` · chờ ${task.blockedBy.length}` : ''
        const warn = task.writeScopeWarnings?.length ? ' · cảnh báo trùng scope' : ''
        return `#${String(task.id).slice(0, 14)} [${task.status}] ${owner}${blocked}${warn} — ${String(task.subject).slice(0, 100)}`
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
      if (plan && plan.phase === 'completed') await forget(agent, { deletePersisted: true })
      return beginPlanning(inv, objective)
    }

    const commandLike = /^(help|models|status|board|pause|resume|clear|start|confirm|plan)(?:\s|$)/u.test(line)
    if (!commandLike) {
      if (plan && plan.phase !== 'completed') {
        return err(`Mission hiện tại đang mở ("${plan.objective.slice(0, 80)}"). Dùng /mission clear trước khi bắt đầu Mission mới.`)
      }
      if (plan && plan.phase === 'completed') await forget(agent, { deletePersisted: true })
      return beginPlanning(inv, line)
    }

    if (!plan) return usage('Chưa có Mission đang mở. Dùng `/mission <mục tiêu>` để bắt đầu.')

    if (line === 'pause') {
      plan.paused = true
      plan.epoch++
      plan.pending = null
      for (const job of plan.jobs) if (!job.activation) stopJob(job).catch(() => {})
      persist(agent, plan)
      syncGoalPause(agent, plan)
      return ok('Đã tạm dừng nhận việc mới và hủy mã xem trước. Các Worker/Validator đã khởi chạy vẫn chạy nốt lượt hiện tại.')
    }

    if (line === 'resume') {
      plan.paused = false
      persist(agent, plan)
      syncGoalResume(agent, plan)
      return ok('Đã mở lại cổng điều phối Mission. Không tự động khởi chạy lại việc cũ.')
    }

    if (line === 'clear') {
      if (plan.jobs.size) {
        return err(`Còn ${plan.jobs.size} Worker/Validator đang chạy; hãy đợi hoàn tất trước khi /mission clear.`)
      }
      const rootCwd = cwdOf(agent)
      const cleanup = rootCwd
        ? await cleanupMissionWorktrees(rootCwd, plan.worktrees)
        : { removed: [], kept: [] }
      syncGoalClear(agent, plan)
      await forget(agent, { deletePersisted: true })
      const wtMsg = cleanup.removed.length ? ` Đã dọn ${cleanup.removed.length} worktree tạm sạch.` : ''
      const keptMsg = cleanup.kept.length ? ` Giữ lại ${cleanup.kept.length} worktree còn thay đổi chưa gộp.` : ''
      return ok(`Đã xóa trạng thái Mission hiện tại.${wtMsg}${keptMsg}`)
    }

    if (plan.paused) return err('Mission đang tạm dừng. Dùng `/mission resume` để mở lại.')

    // Optional manual per-task preview/confirm override preserved with transparent error reporting.
    if (/^start(?:\s|$)/u.test(line)) {
      const match = /^start\s+(worker|validator)\s+([^\r\n]+?)\s+::\s+([\s\S]+)$/u.exec(line)
      if (!match || !isAbsolute(match[2].trim()) || match[3].trim().length > 6000) return usage(START_USAGE)
      const [, role, path, task] = match
      const epoch = ++plan.epoch
      plan.pending = null
      let checked
      try {
        checked = await preflightManual(inv, role, path.trim())
      } catch (error) {
        return err(`Không thể xem trước: ${error?.message || 'kiểm tra worktree và cấu hình model.'}`)
      }
      if (!usable(agent, plan, signal) || plan.epoch !== epoch) return err('Bản xem trước đã hết hiệu lực.')
      if (!room(plan, role, checked.cwd, checked.maxWorkers, checked.mode)) {
        return err('Worktree đã bận, đã đạt trần maxWorkers, hoặc Validator cần chạy riêng khi không còn Worker.')
      }
      const nonce = token()
      const prompt = legacyTaskPrompt(role, plan.objective, task.trim())
      plan.pending = { ...checked, role, prompt, nonce, until: now() + ttl }
      return ok(
        `CHỈ XEM TRƯỚC — chưa chạy.\nVai trò: ${role}\nModel: ${formatRoute(checked.route)}\nThư mục: ${checked.cwd}\nPrompt:\n${prompt}\n\nNếu đồng ý giao việc này, dùng /mission confirm ${nonce} trong 5 phút.`,
      )
    }

    if (/^confirm(?:\s|$)/u.test(line)) {
      const p = plan.pending
      if (!p || line !== `confirm ${p.nonce}` || p.until <= now()) {
        return err('Mã xác nhận không khớp hoặc đã hết hạn 5 phút. Xem trước lại bằng `/mission start`.')
      }
      plan.pending = null
      const epoch = ++plan.epoch
      let ck
      try {
        ck = await preflightManual(inv, p.role, p.cwd)
      } catch (error) {
        return err(`Không thể xác nhận: ${error?.message || 'worktree hoặc cấu hình model đã thay đổi.'}`)
      }
      if (!usable(agent, plan, signal) || plan.epoch !== epoch || now() >= p.until ||
          ck.cwd !== p.cwd || ck.rootCwd !== p.rootCwd || keyOf(ck.route) !== keyOf(p.route)) {
        return err('Ngữ cảnh thư mục hoặc route model đã thay đổi; cần xem trước lại.')
      }
      if (!room(plan, p.role, ck.cwd, ck.maxWorkers, ck.mode)) {
        return err('Hết slot hoặc worktree đã bận. Cần xem trước lại.')
      }
      const subName = makeSubagentName(p.role, 'manual', token().slice(0, 6))
      const leaseKey = ck.mode === 'worktree' ? ck.cwd : null
      const job = { name: subName, role: p.role, mode: ck.mode, route: ck.route, cwd: ck.cwd, leaseKey, ctrl: new AbortController() }
      plan.jobs.add(job)
      if (leaseKey) leases.set(leaseKey, job)
      const startSignal = AbortSignal.any([signal, job.ctrl.signal].filter(Boolean))
      job.start = Promise.resolve().then(() => {
        startSignal.throwIfAborted()
        if (!usable(agent, plan, startSignal)) throw new Error('gate closed')
        return dispatch(ctx, inv, {
          name: job.name,
          role: job.role,
          mode: ck.mode,
          cwd: job.cwd,
          route: ck.route,
          prompt: p.prompt,
          delivery: 'parent',
          signal: startSignal,
        })
      })
      try {
        const activation = await job.start
        if (!activation || typeof activation.dispose !== 'function' || typeof activation.result?.then !== 'function') {
          throw new Error('Activation không hợp lệ.')
        }
        job.activation = activation
        job.name = activation.name || subName
        activation.result.then(
          r => finish(agent, plan, job, summarize(r)),
          () => finish(agent, plan, job, { reason: 'error', text: '' }),
        )
        if (!usable(agent, plan, startSignal) || job.stopping) {
          await stopJob(job)
          return err('Cổng nhận việc đã đóng trong lúc khởi tạo; đã dừng activation.')
        }
        return ok(`Đã khởi chạy @${job.name}. Kết quả sẽ tự động gửi về đánh thức phiên Lead khi hoàn tất.`)
      } catch (error) {
        finish(agent, plan, job, { reason: 'error', text: '' })
        return err(`Không thể khởi chạy activation: ${error?.message || 'kiểm tra dịch vụ subagent, worktree và model.'}`)
      }
    }

    return usage('Cú pháp lệnh `/mission` không hợp lệ.')
  }

  return {
    handler: inv => handle(inv).catch(error => err(`Mission gặp lỗi: ${error?.message || 'kiểm tra cấu hình vai trò và dịch vụ.'}`)),
    isMissionLead,
    renderPromptContext,
    proposePlan,
    dispatchTasks,
    runValidator,
    completeMission,
    onGoalChanged,
    getPlan,
    forget,
    dispose,
  }
}

export function apply(ctx, config) {
  const control = createController(ctx, config)
  ctx.effect(() => ctx.commands.register({
    name: 'mission',
    description: 'Khởi chạy và điều phối Mission tự động trên WebUI (Lead · Worker · Validator)',
    input: { hint: '[<mục tiêu> | pause | resume | clear | models | board]', attachments: true },
    handler: control.handler,
  }), 'mission command')

  ctx.on('goal/changed', payload => {
    control.onGoalChanged(payload)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    void control.forget(agent, { deletePersisted: false }).catch(() => {
      ctx.logger.warn('Mission: lỗi khi dừng activation lúc đóng phiên.')
    })
  })

  // Register WebUI orchestration tools and prompt guidance synchronously once tools + systemPrompt compose.
  ctx.inject(['tools', 'systemPrompt'], toolCtx => {
    toolCtx.effect(() => registerMissionTools(toolCtx, control), 'mission orchestration tools')
  })

  // This plugin ships its own custom configuration UI row in client.js.
  ctx.inject(['settings'], settingsCtx => {
    settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber), 'mission settings presentation')
  })

  // Registered last: close gates before other registration effects unwind.
  ctx.effect(() => () => control.dispose())
}
