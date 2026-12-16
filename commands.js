// `/mission` command parsing and handlers.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  ADVISOR_LENSES,
  DEFAULT_ADVISOR_LENSES,
  DEFAULT_ADVISOR_MODE,
  DEFAULT_MAX_ADVISOR_ROUNDS,
  DEFAULT_MAX_PLAN_CRITIC_ROUNDS,
  DEFAULT_PLAN_CRITIC_MODE,
  DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS,
  ROLES,
  computePlanningBudgetMs,
  ensureMissionRoutes,
  formatRoute,
  inspectConfig,
  resolveDisplayNames,
  validateLiveConfig,
} from './models.js'
import { ADVISORY_LENS_IDS } from './plan-advisor.js'
import { cleanupMissionWorktrees, inspectGitRepo } from './worktree.js'
import { INTEGRATION_TASK_STATUS } from './integration.js'
import { formatEnvironmentDoctorText, runEnvironmentDoctor } from './platform.js'
import { resolveAgentPresetScope } from './schema.js'
import { hydratePlan } from './state.js'
import {
  listMissionHistory,
  recordMissionHistory,
  resolveMissionHistoryEntry,
} from './history.js'
import { jobCountsOf } from './projection.js'
import { makeSubagentName } from './dispatch.js'
import { MISSION_BUDGET_KEY, milestoneProgress, validationBudgetState } from './contract.js'
import { buildRepoFingerprint } from './capabilities.js'
import {
  clipText,
  createMissionMessage,
  formatDuration,
  isPlainObject,
  kickoffMessageText,
  phaseLabel,
  poolDistributionLabel,
  poolTierModel,
  printable,
  stripBom,
  token,
} from './util.js'

const HELP = `Mission — điều phối tự động trên DSH WebUI (Lead · Worker · Validator)
/mission <mục tiêu> — khởi chạy luồng Mission trên WebUI: Lead khảo sát → hiện Thẻ Duyệt Kế Hoạch → chạy dàn Worker → kiểm định qua Validator độc lập → báo cáo nghiệm thu
/mission --deep <mục tiêu> — khởi chạy Adaptive Planning chuyên sâu (khảo sát song song + brainstorm phương án/rủi ro + chọn năng lực/persona)
/mission plan [--deep] <mục tiêu> — dạng tường minh để khởi tạo Mission mới (dùng khi mục tiêu bắt đầu bằng từ khóa lệnh)
/mission — xem nhanh trạng thái Mission hiện tại, tiến độ các Task và cấu hình 3 vai trò model
/mission models — kiểm tra chi tiết cấu hình model Lead / Worker / Validator và giới hạn maxWorkers
/mission doctor — kiểm tra chẩn đoán môi trường (Git, Shell, Host FS tools, ripgrep, longpaths) và gợi ý cài đặt
/mission board — xem bảng Shared tasks của Agent Teams
/mission history [limit] — xem các Mission gần đây từ missions-index.json (mặc định 20, tối đa 100)
/mission pause | resume — tạm dừng hoặc mở lại việc cấp phát Worker/Validator mới
/mission resume <missionId> — khôi phục Mission đã tạm dừng/đang dở từ lịch sử vào phiên hiện tại (hoặc in bản tổng kết nếu đã hoàn tất)
/mission rescue [taskId|runId] — ngắt và giải phóng đúng 1 Worker/Validator đang treo theo taskId/runId/childId (hoặc tất cả nếu bỏ trống), giữ nguyên toàn bộ worktree
/mission advise [lens] — chạy Planning Advisory bất đồng bộ cho pendingReview hiện tại (tùy chọn lens: technical, delivery, security, domain)
/mission advise cancel — hủy lượt Planning Advisory / Plan Critic nền đang chạy mà không cần /mission clear
/mission critic [cancel] — bí danh tương thích của /mission advise [cancel]
/mission clear [--force] | cancel [--force] — đóng/xóa Mission hiện tại và khôi phục toàn bộ tool của Lead (dùng --force để cưỡng bức tách phiên khi có tác vụ stopping-unconfirmed, vẫn giữ nguyên worktree)
/mission worktrees — liệt kê các worktree tạm đang được giữ lại (kept) và cảnh báo bản cũ >7 ngày
/mission gc [--prune-kept] — dọn trạng thái Mission đã hết hạn TTL (thêm --prune-kept để dọn các worktree kept cũ >7 ngày đã sạch/hợp nhất)`

const STALE_KEPT_WORKTREE_MS = 7 * 24 * 60 * 60 * 1000

const ok = text => ({ kind: 'success', text })
const err = text => ({ kind: 'error', text })
const usage = text => err(`${text}\nDùng /mission help để xem hướng dẫn.`)

function formatTimestamp(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
}

function shortSha(value) {
  const sha = String(value ?? '').trim()
  return sha ? sha.slice(0, 8) : '—'
}

function historyLine(entry) {
  const milestones = entry.milestoneCounts ?? { total: 0, validated: 0 }
  const tasks = entry.taskCounts ?? { total: 0, completed: 0, failed: 0, conflict: 0, outOfScope: 0 }
  const extras = []
  if (tasks.failed) extras.push(`${tasks.failed} lỗi`)
  if (tasks.conflict) extras.push(`${tasks.conflict} conflict`)
  if (tasks.outOfScope) extras.push(`${tasks.outOfScope} out-of-scope`)
  const taskText = `${tasks.completed}/${tasks.total}${extras.length ? ` (${extras.join(', ')})` : ''}`
  const verdict = entry.lastVerdict ? ` · verdict ${entry.lastVerdict}` : ''
  const integration = entry.integrationBranch
    ? ` · ${entry.integrationBranch}@${shortSha(entry.integrationHead)}`
    : ''
  const stateTag = entry.clearedAt ? ' · đã clear' : (entry.phase === 'completed' ? ' · đã đóng' : '')
  return `• [${entry.missionId}] ${entry.title || clipText(entry.objective || '', 90)} — ${entry.phase}${stateTag}`
    + ` | milestone ${milestones.validated}/${milestones.total} | task ${taskText}${verdict}${integration}`
    + ` | cập nhật ${formatTimestamp(entry.updatedAt)}`
}

export const COMMANDS_PORT_KEYS = Object.freeze([
  'ctx',
  'config',
  'now',
  'store',
  'rootIsLive',
  'cwdOf',
  'withPlanLock',
  'getPlan',
  'safeConfigSnapshot',
  'persist',
  'recordRecentJob',
  'forget',
  'stopJob',
  'artifactsFor',
  'publishProjection',
  'syncGoalStart',
  'syncGoalClear',
  'syncGoalPause',
  'syncGoalResume',
  'maybeRunLazyGc',
  'ensureTeamsEnabled',
  'resolveWorktreeRoot',
  'getProtectedPaths',
  'plans',
  'sessionGenerations',
  'clearedSessions',
  'missingSessions',
  'unsupportedVersionSessions',
  'bumpSessionGeneration',
  'adoptPlan',
  'isClosed',
  'defaultMaxValidationRounds',
  'applyLeadIsolation',
  'cancelInFlightCritic',
  'cancelInFlightAdvisor',
  'clearChildSettlementState',
  'disposeChildIsolation',
  'disposeChildRuntime',
  'disposeLeadIsolation',
  'effectiveConfigFor',
  'enqueueLeadWake',
  'explicitMaxValidationRounds',
  'getWorkspaceProfileFor',
  'hasInFlightCritic',
  'hasInFlightAdvisor',
  'isCurrentPlan',
  'leases',
  'planningInFlight',
  'probeHostModuleIdentity',
  'recordAdvisoryOutcome',
  'releaseActivationBudgetToken',
  'releaseActivationBudgetTokenNow',
  'releaseLock',
  'runPlanCritic',
  'runPlanAdvisor',
  'syncTeamTaskOnFinish',
  'trackAdvisoryCritic',
  'trackAdvisoryJob',
  'untrackMissionChild',
  'untrackReadonlyChild',
])
// Narrow port contract (ADR-0011): freeze the exact keys above so
// renaming a port field breaks loudly in tests instead of silently.

export function createCommands(svc) {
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
    persist,
    forget,
    stopJob,
    artifactsFor,
    publishProjection,
    syncGoalStart,
    syncGoalClear,
    syncGoalPause,
    syncGoalResume,
    maybeRunLazyGc,
    ensureTeamsEnabled,
    resolveWorktreeRoot,
    getProtectedPaths,
    plans,
    sessionGenerations,
    clearedSessions,
    missingSessions,
    unsupportedVersionSessions,
    bumpSessionGeneration,
    adoptPlan,
    isClosed,
    defaultMaxValidationRounds,
  } = svc

  function resetSessionCaches(sessionId) {
    clearedSessions.delete(sessionId)
    missingSessions.delete(sessionId)
    unsupportedVersionSessions.delete(sessionId)
  }

  async function renderModelsReport(agent, signal) {
    const effectiveCfg = typeof svc.effectiveConfigFor === 'function' ? svc.effectiveConfigFor(agent) : config
    const cfg = inspectConfig(effectiveCfg)
    const wsProfile = svc.getWorkspaceProfileFor?.(agent) ?? null
    let live, preflightError
    try {
      live = await validateLiveConfig(ctx, effectiveCfg, agent, signal)
    } catch (error) {
      preflightError = error?.message
    }
    const display = live
      ? await resolveDisplayNames(ctx, [live.lead, live.worker, live.validator, live.advisor ?? live.planCritic])
      : new Map()
    const advisorRouteCfg = Object.keys(cfg.advisor ?? {}).length ? cfg.advisor : (cfg.planCritic ?? {})
    const advisorLiveRoute = live?.advisor ?? live?.planCritic
    const advisorInherited = live?.inherited?.advisor ?? live?.inherited?.planCritic
    const effectiveAdvisorMode = cfg.advisorMode ?? cfg.planCriticMode ?? DEFAULT_ADVISOR_MODE
    const effectiveMaxAdvisorRounds = cfg.maxAdvisorRounds ?? cfg.maxPlanCriticRounds ?? DEFAULT_MAX_ADVISOR_ROUNDS
    const effectiveAdvisorTimeoutMs = cfg.advisorTimeoutMs ?? cfg.planCriticTimeoutMs
    const effectiveAdvisorLenses = Array.isArray(cfg.advisorLenses)
      ? cfg.advisorLenses.join(', ')
      : (cfg.advisorLenses ?? DEFAULT_ADVISOR_LENSES)
    const effectiveSoftWrapUpMs = cfg.workerSoftWrapUpLeadMs ?? DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS
    const effectiveGateCommands = Array.isArray(cfg.gateCommands) && cfg.gateCommands.length > 0
      ? cfg.gateCommands.join(' && ')
      : '(auto/none)'
    const lines = [
      ...(wsProfile?.hasWorkspaceProfile
        ? [`Phạm vi cấu hình: Dự án hiện tại (${wsProfile.workspaceName}) — đang ghi đè Global Defaults (${Object.keys(wsProfile.overrides ?? {}).join(', ')})`]
        : []),
      ...ROLES.map(role => {
        if (live) {
          const inheritedTag = live.inherited[role]
            ? (role === 'lead' ? ' [kế thừa phiên hiện tại]' : ' [kế thừa Lead]')
            : ''
          return `${role}: ${formatRoute(live[role], display)}${inheritedTag}`
        }
        return `${role}: ${Object.keys(cfg[role]).length ? formatRoute(cfg[role]) : 'kế thừa mặc định'}`
      }),
      live
        ? `advisor (planCritic): ${formatRoute(advisorLiveRoute, display)}${advisorInherited ? ' [kế thừa Scrutiny/Validator/Lead]' : ''}`
        : `advisor (planCritic): ${Object.keys(advisorRouteCfg).length ? formatRoute(advisorRouteCfg) : 'kế thừa mặc định'}`,
    ]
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
    const budgetScope = live?.validationBudgetScope ?? cfg.validationBudgetScope
    const budgetMax = live?.maxValidationRounds ?? cfg.maxValidationRounds
    const policyList = Array.isArray(live?.sessionPolicy) ? live.sessionPolicy : []
    if (live) {
      lines.push(
        `Session model allowlist: ${policyList.length > 0
          ? policyList.map(route => `${route.provider}/${route.model}`).join(', ')
          : '(không có — chỉ route của phiên Lead được chọn tường minh)'}`
        + ` | enforceSessionModelPolicy: ${live.enforceSessionModelPolicy ? 'bật' : 'tắt (chỉ cảnh báo)'}`,
      )
      for (const warning of live.policyWarnings ?? []) {
        lines.push(`  ${warning.advisory ? 'ℹ️' : '⚠️'} ${warning.role} → ${warning.route}: ${warning.error}`)
      }
    }
    lines.push(
      `maxWorkers: ${cfg.maxWorkers} (Lead tự chọn 1–${cfg.maxWorkers} worker song song theo độ phức tạp)`,
      `Ngân sách kiểm định: ${budgetScope === 'mission' ? 'toàn Mission' : 'theo từng milestone'} · tối đa ${budgetMax} lượt/đơn vị (ERROR/timeout vẫn tính lượt)`,
      `autoEnableTeams: ${cfg.autoEnableTeams} | workerTimeoutMs: ${cfg.workerTimeoutMs} | workerSoftWrapUpLeadMs: ${effectiveSoftWrapUpMs} | validatorTimeoutMs: ${cfg.validatorTimeoutMs} | advisorTimeoutMs: ${effectiveAdvisorTimeoutMs} (planCriticTimeoutMs=${cfg.planCriticTimeoutMs}) | planningResearchTimeoutMs: ${cfg.planningResearchTimeoutMs} | activationWaitTimeoutMs: ${cfg.activationWaitTimeoutMs} | disposeGraceMs: ${cfg.disposeGraceMs} | stateTtlDays: ${cfg.stateTtlDays}`,
      `toolIsolation: ${cfg.toolIsolation} | capabilityCurator: ${cfg.capabilityCurator} | leadAutoApproveSensitive: ${cfg.leadAutoApproveSensitive} | repoMirrorMode: ${cfg.repoMirrorMode} (maxKeep=${cfg.repoMirrorMaxKeep}) | fsInspectFallback: ${cfg.fsInspectFallback} | planningDepth: ${cfg.planningDepth} | advisorMode: ${effectiveAdvisorMode} (planCriticMode=${cfg.planCriticMode ?? DEFAULT_PLAN_CRITIC_MODE}) | maxAdvisorRounds: ${effectiveMaxAdvisorRounds} | advisorLenses: ${effectiveAdvisorLenses} | gateCommands: ${effectiveGateCommands}${Array.isArray(cfg.planningMcpGroups) && cfg.planningMcpGroups.length > 0 ? ` | planningMcpGroups: ${cfg.planningMcpGroups.join(', ')}` : ''}`,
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

    const goals = ctx.get('goals')
    const liveGoal = goals && typeof goals.get === 'function' && agent && plan.goalId
      ? (() => {
        try {
          const current = goals.get(agent)
          return current && current.id === plan.goalId ? current : null
        } catch {
          return null
        }
      })()
      : null

    const cfg = safeConfigSnapshot(agent)
    const { runningWorkers, runningValidators, runningResearch, runningCritics, stoppingUnconfirmed } = jobCountsOf(plan)
    const roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? 0
    const attemptsRun = plan.attemptsRun ?? roundsUsed
    const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds

    const runningSummary = `Đang chạy: ${runningWorkers} worker / trần ${cfg.maxWorkers}`
      + (runningValidators > 0 ? ` · ${runningValidators} validator` : '')
      + (runningResearch > 0 ? ` · ${runningResearch} research` : '')
      + (runningCritics > 0 ? ` · ${runningCritics} plan_critic` : '')
      + (stoppingUnconfirmed > 0 ? ` · ⚠️ ${stoppingUnconfirmed} stopping-unconfirmed (dùng /mission rescue)` : '')

    return [
      `Mission [${plan.id}]: ${phaseLabel(plan)}`,
      ...(plan.title ? [`Tiêu đề: ${plan.title}`] : []),
      `Mục tiêu: ${plan.objective}`,
      ...(plan.phase === 'planning' ? [`Planning: ${plan.planningState ?? 'drafting'}${plan.planningBlockedReason ? ` (${plan.planningBlockedReason})` : ''}${plan.pendingReview?.candidatePlanHash ? ` · pendingReview=${String(plan.pendingReview.candidatePlanHash).slice(0, 12)}…/${plan.pendingReview.status ?? 'resumable'}` : ''}${plan.inFlightAdvisor || plan.inFlightCritic ? ' · Planning Advisory đang chạy nền' : ''}`] : []),
      ...(plan.blockedReason ? [`Lý do chặn Goal: [${plan.blockedReason.code}] ${plan.blockedReason.message}`] : []),
      ...(liveGoal ? [`Goal UI: ${liveGoal.phase} (${liveGoal.activation}) — ${liveGoal.objective}`] : []),
      taskProgress,
      ...(plan.tasks ?? []).map(t =>
        `  • [${t.status}] ${t.id} (${t.mode}${t.route ? ` · ${poolTierModel(t.route)}` : ''}${t.workerName ? ` · @${t.workerName}` : ''}${t.branch ? ` · ${t.branch}` : ''}${t.salvageable?.hasCommits ? ` · salvageable(${Array.isArray(t.salvageable.commits) ? t.salvageable.commits.length : (t.salvageable.commits ?? 1)}c)` : ''}) — ${t.subject}`),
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
        ? [(() => {
          const scope = plan.validationBudget?.scope === 'mission' ? 'mission' : 'milestone'
          const countText = scope === 'milestone'
            ? `tổng toàn Mission: ${roundsUsed} vòng · ${attemptsRun} lượt chạy; trần ${maxRounds}/milestone`
            : `${roundsUsed}/${maxRounds} vòng · ${attemptsRun} lượt chạy`
          return `Kiểm định (${countText})${plan.lastValidation ? ` — gần nhất (@${plan.lastValidation.validatorName}): ${plan.lastValidation.verdict}` : ''}`
        })()]
        : []),
      ...(validationBudgetLines(plan, maxRounds)),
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
      ...plan.history.slice(-4).map(h => {
        if (h?.kind === 'fix_tasks_added') {
          const ids = Array.isArray(h.taskIds) && h.taskIds.length ? ` (${h.taskIds.join(', ')})` : ''
          return `Cập nhật Lead [fix_tasks_added]${ids}: ${String(h.summary ?? h.text ?? '').slice(0, 600)}`
        }
        const actor = h?.name ? `@${h.name}` : (h?.role || 'mission')
        const reason = h?.reason || h?.kind || 'update'
        const body = h?.text || h?.summary || ''
        return `Kết quả ${actor}: ${reason}${body ? '\n' + String(body).slice(0, 600) : ''}`
      }),
    ].join('\n')
  }

  /** Per-milestone budget usage lines for `/mission` and `/mission status`. */
  function validationBudgetLines(plan, fallbackMax) {
    const scope = plan?.validationBudget?.scope === 'mission' ? 'mission' : 'milestone'
    const isDual = plan?.validationMode !== 'single'
    if (scope === 'mission') {
      const view = validationBudgetState(plan, MISSION_BUDGET_KEY, { defaultMax: fallbackMax })
      const kindText = isDual && view.kinds
        ? ` [S:${Math.max(view.kinds.scrutiny.attempts, view.kinds.scrutiny.rounds)}/${view.kinds.scrutiny.max}, UT:${Math.max(view.kinds.user_testing.attempts, view.kinds.user_testing.rounds)}/${view.kinds.user_testing.max}]`
        : ''
      return [`Ngân sách kiểm định: toàn Mission ${Math.max(view.attempts, view.rounds)}/${view.max} lượt${kindText}`]
    }
    const lines = []
    for (const milestone of milestoneProgress(plan)) {
      const used = Math.max(Number(milestone.attempts ?? 0), Number(milestone.rounds ?? 0))
      const max = Number(milestone.maxAttempts ?? fallbackMax)
      const s = milestone.scrutinyBudget
      const ut = milestone.userTestingBudget
      if (used === 0 && (!s || s.attempts === 0) && (!ut || ut.attempts === 0) && milestone.status === 'pending') continue
      const kindText = isDual && s && ut
        ? `S:${Math.max(s.attempts, s.rounds)}/${s.max}, UT:${Math.max(ut.attempts, ut.rounds)}/${ut.max}`
        : `${used}/${max}`
      lines.push(`  • Ngân sách ${milestone.id}: ${kindText}${milestone.budgetExhausted ? ' — ĐÃ HẾT (cần escalation)' : ''}`)
    }
    return lines.length > 0 ? ['Ngân sách kiểm định theo milestone:', ...lines] : []
  }

  function renderHistoricalMission(entry, plan) {
    const p = plan ?? null
    const lines = [
      `Mission [${entry.missionId}] — ${entry.phase}${entry.clearedAt ? ' (đã clear)' : ''}`,
      ...(entry.title ? [`Tiêu đề: ${entry.title}`] : []),
      `Mục tiêu: ${entry.objective}`,
      `Milestone: ${entry.milestoneCounts?.validated ?? 0}/${entry.milestoneCounts?.total ?? 0} đã validated · Task: ${entry.taskCounts?.completed ?? 0}/${entry.taskCounts?.total ?? 0} hoàn tất`,
      `Kiểm định: ${entry.roundsUsed ?? 0} vòng · ${entry.attemptsRun ?? 0} lượt${entry.lastVerdict ? ` · verdict cuối ${entry.lastVerdict}` : ''}`,
      entry.integrationBranch
        ? `Integration: ${entry.integrationBranch} @ ${shortSha(entry.integrationHead)}`
        : 'Integration: (chưa có nhánh tích hợp)',
      `Tạo lúc ${formatTimestamp(entry.createdAt)} · cập nhật ${formatTimestamp(entry.updatedAt)}${entry.completedAt ? ` · hoàn tất ${formatTimestamp(entry.completedAt)}` : ''}`,
    ]
    if (entry.finalSummary || p?.finalSummary) {
      lines.push('', 'Tổng kết cuối:', String(p?.finalSummary ?? entry.finalSummary).slice(0, 4_000))
    }
    const history = Array.isArray(p?.validationHistory) ? p.validationHistory.slice(-8) : []
    if (history.length > 0) {
      lines.push('', 'Lịch sử kiểm định:')
      for (const item of history) {
        const duration = formatDuration(item.durationMs)
        lines.push(
          `  • vòng ${item.round ?? '—'} · ${item.kind ?? 'validator'} · ${item.verdict ?? '—'}`
          + `${item.headSha ? ` · ${shortSha(item.headSha)}` : ''}${duration ? ` · ${duration}` : ''}`,
        )
      }
    }
    if (Array.isArray(p?.tasks) && p.tasks.length > 0) {
      lines.push('', 'Task:')
      for (const task of p.tasks) {
        lines.push(`  • [${task.status}] ${task.id} (${task.mode}) — ${task.subject}`)
      }
    }
    return lines.join('\n')
  }

  async function handleHistory(line) {
    if (!store.stateDir) {
      return err('Không có thư mục lưu trạng thái Mission để đọc lịch sử trên phiên này.')
    }
    const [, rawLimit] = line.split(/\s+/u)
    let limit = 20
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit)
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
        return usage('Số lượng lịch sử phải là số nguyên từ 1 đến 100.')
      }
      limit = parsed
    }
    const entries = listMissionHistory(store.stateDir, { limit })
    if (entries.length === 0) {
      return ok('Chưa có Mission nào trong lịch sử (missions-index.json). Hãy chạy `/mission <mục tiêu>` để bắt đầu.')
    }
    return ok([
      `Lịch sử Mission (${entries.length}/${Math.min(limit, 100)} gần nhất) — dùng \`/mission resume <missionId>\` để mở lại:`,
      ...entries.map(historyLine),
    ].join('\n'))
  }

  async function resumeById(agent, missionId) {
    if (!store.stateDir) {
      return err('Không có thư mục lưu trạng thái Mission để khôi phục lịch sử trên phiên này.')
    }
    const resolved = resolveMissionHistoryEntry(store.stateDir, missionId)
    if (!resolved.entry) {
      if (resolved.matches.length > 1) {
        return err(
          `MissionId "${missionId}" không duy nhất; các ứng viên: ${resolved.matches.map(m => m.missionId).join(', ')}. Hãy dùng ID đầy đủ.`,
        )
      }
      return err(`Không tìm thấy Mission "${missionId}" trong lịch sử. Dùng \`/mission history\` để xem danh sách.`)
    }
    const entry = resolved.entry
    const current = getPlan(agent)
    if (current && current.phase !== 'completed') {
      return err(
        `Phiên này đang có Mission chưa đóng [${current.id}] ("${String(current.objective).slice(0, 80)}"). `
        + 'Hãy `/mission clear` trước khi khôi phục Mission khác, hoặc mở lại Mission đó trong phiên gốc của nó.',
      )
    }
    if (current && current.phase === 'completed' && current.id === entry.missionId) {
      return ok(renderHistoricalMission(entry, current))
    }

    const detailed = store.loadDetailed(entry.sessionId)
    if (detailed.status !== 'ok' || !detailed.plan) {
      const reason = detailed.status === 'missing'
        ? 'snapshot không còn trên đĩa'
        : (detailed.error?.message || detailed.status)
      return err(`Không thể khôi phục Mission "${entry.missionId}": ${reason}.`)
    }
    const source = hydratePlan(detailed.plan, { now })
    if (!source) return err(`Snapshot của Mission "${entry.missionId}" không hợp lệ sau khi hydrate.`)

    if (source.phase === 'completed' || entry.phase === 'completed') {
      return ok(renderHistoricalMission(entry, source))
    }
    if (!['planning', 'executing', 'validating'].includes(source.phase)) {
      return err(`Mission "${entry.missionId}" ở pha "${source.phase}" không thể resume.`)
    }

    const adopted = adoptPlan(agent, source)
    await Promise.resolve(
      // force: resume after HMR/restart must re-apply even if a stale disposer entry lingers.
      svc.applyLeadIsolation?.(agent, adopted, (!adopted.approved || adopted.phase === 'planning') ? 'lead_planning' : 'lead_executing', { force: true }),
    ).catch(() => {})
    return ok([
      `Đã khôi phục Mission [${adopted.id}] vào phiên hiện tại từ ${formatTimestamp(entry.updatedAt)}.`,
      `Mục tiêu: ${adopted.objective}`,
      `Pha: ${phaseLabel(adopted)} · Task hoàn tất: ${(adopted.tasks ?? []).filter(t => t.status === 'completed').length}/${(adopted.tasks ?? []).length}`,
      ...(adopted.integration?.branch ? [`Integration: ${adopted.integration.branch} @ ${shortSha(adopted.integration.headSha)}`] : []),
      'Các task đang dở đã được đưa về pending và worker cũ đã được gỡ; worktree/integration/artifact được giữ nguyên.',
      adopted.approved
        ? 'Kế hoạch vẫn đã duyệt — hãy gọi mission_dispatch hoặc mission_validate để tiếp tục.'
        : 'Kế hoạch chưa duyệt — hãy để Lead gọi mission_propose_plan.',
    ].join('\n'))
  }

  async function beginPlanning(inv, objective, { deep = false } = {}) {
    const text = String(objective ?? '').trim()
    if (!text || text.length > 6000) return usage('Mục tiêu phải dài 1–6000 ký tự.')
    if (!rootIsLive(inv.agent)) return err('Chỉ bắt đầu Mission từ phiên Lead gốc còn hoạt động.')

    const sessionId = inv.agent.session.id
    if (unsupportedVersionSessions.has(sessionId)) {
      return err('Phiên này đang lưu trạng thái Mission ở phiên bản schema mới hơn; từ chối ghi đè. Hãy nâng cấp plugin Mission Pilot.')
    }
    if (svc.planningInFlight.has(sessionId)) {
      return err('Đang khởi tạo Mission cho phiên này; vui lòng chờ hoàn tất.')
    }

    svc.planningInFlight.add(sessionId)
    try {
      maybeRunLazyGc()
      const cfg = safeConfigSnapshot(inv.agent)
      const effectiveCfg = typeof svc.effectiveConfigFor === 'function' ? svc.effectiveConfigFor(inv.agent) : config
      let routesInfo
      try {
        await ensureTeamsEnabled(inv.agent, inv.signal, { autoEnableTeams: cfg.autoEnableTeams })
        routesInfo = await ensureMissionRoutes(ctx, effectiveCfg, inv.agent, inv.signal)
      } catch (error) {
        return err(`Không thể khởi tạo Mission: ${error?.message || String(error)}`)
      }

      if (isClosed() || !rootIsLive(inv.agent) || inv.signal?.aborted) {
        return err('Phiên Lead đã đóng hoặc lệnh đã hủy trong lúc khởi tạo Mission.')
      }

      const rootCwd = cwdOf(inv.agent)
      const [repoInfo, doctorInfo] = await Promise.all([
        rootCwd ? inspectGitRepo(rootCwd).catch(() => null) : Promise.resolve(null),
        runEnvironmentDoctor(ctx, {
          cwd: rootCwd || process.cwd(),
          agent: inv.agent,
          resolvePresetScope: resolveAgentPresetScope,
        }).catch(() => null),
      ])
      const gitState = repoInfo?.gitState ?? doctorInfo?.gitState ?? 'no_git'
      const fsFallbackActive = cfg.fsInspectFallback === 'always'
        || (cfg.fsInspectFallback === 'auto' && Boolean(doctorInfo?.needsFsFallback))
      const fingerprint = buildRepoFingerprint(rootCwd, {
        platform: process.platform,
        gitState,
        fsFallbackActive,
      })
      const planMaxRounds = svc.explicitMaxValidationRounds ?? cfg.maxValidationRounds ?? defaultMaxValidationRounds
      const planBudgetScope = cfg.validationBudgetScope === 'mission' ? 'mission' : 'milestone'
      const deepPlanning = Boolean(deep) || cfg.planningDepth === 'deep'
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
          planVersions: [],
          approvedRoutingSnapshot: null,
          pendingReapproval: false,
          lastValidationDiagnostic: false,
          designOptions: [],
          risks: [],
          capabilities: null,
          capabilityGrants: [],
          repoMirror: null,
          repoFingerprint: fingerprint,
          deepPlanning,
          planningState: 'drafting',
          planningBlockedReason: null,
          planningDiagnostics: null,
          pendingReview: null,
          inFlightCritic: false,
          inFlightAdvisor: false,
          planningStats: {
            researchRuns: 0,
            catalogSearches: 0,
            researchArtifact: null,
            qualityRetries: 0,
            clarificationsAsked: 0,
            criticRuns: 0,
            criticLoopsUsed: 0,
            advisorRuns: 0,
            advisorLoopsUsed: 0,
            planningStartedAtMs: now(),
            planningBudgetMs: computePlanningBudgetMs(cfg, { deepPlanning }),
            researchElapsedMs: 0,
            criticElapsedMs: 0,
            advisorElapsedMs: 0,
          },
          epoch: 0,
          validationCycle: 0,
          validatedCycle: -1,
          validationAttempts: 0,
          roundsUsed: 0,
          attemptsRun: 0,
          maxValidationRounds: planMaxRounds,
          validationBudget: {
            scope: planBudgetScope,
            maxRounds: planMaxRounds,
            buckets: {},
            updatedAt: now(),
          },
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
          recentJobs: [],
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

      // Isolate Lead's visible tools & system prompt for planning BEFORE the kickoff turn.
      await Promise.resolve(svc.applyLeadIsolation?.(inv.agent, plan, 'lead_planning', { force: true })).catch(() => {})

      try {
        const msg = createMissionMessage(
          kickoffMessageText(text, { deep: deepPlanning, fingerprint, capabilityCurator: cfg.capabilityCurator }),
          `Khởi tạo Mission: ${text}`,
          inv.attachments ?? [],
        )
        inv.agent.followup(msg)
      } catch (error) {
        svc.disposeLeadIsolation?.(inv.agent)
        plans.delete(inv.agent)
        bumpSessionGeneration(sessionId)
        missingSessions.add(sessionId)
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
      svc.planningInFlight.delete(sessionId)
    }
  }

  async function handleRescue(agent, plan, targetId = null) {
    if (plan.jobs.size === 0) {
      return ok('Không có Worker/Validator nào đang chạy hoặc stopping-unconfirmed cần giải cứu.')
    }
    const cleanTarget = typeof targetId === 'string' && targetId.trim() ? targetId.trim() : null
    const targetJobs = cleanTarget
      ? [...plan.jobs].filter(job =>
        job.runId === cleanTarget
        || job.taskId === cleanTarget
        || job.childId === cleanTarget)
      : [...plan.jobs]
    if (cleanTarget && targetJobs.length === 0) {
      const activeList = [...plan.jobs]
        .map(j => `${j.taskId ? `${j.taskId} (` : ''}${j.runId}${j.taskId ? ')' : ''}`)
        .join(', ')
      return err(`Không tìm thấy tác vụ đang chạy khớp với "${cleanTarget}". Các tác vụ đang hoạt động: ${activeList || 'không có'}.`)
    }

    const subagents = ctx.get('subagents')
    const wtRoot = resolveWorktreeRoot(agent)
    const rescued = []
    const rescuedJobs = []
    const keptToRecord = []

    for (const job of targetJobs) {
      rescuedJobs.push(job)
      job.ctrl.abort()
      if (job.timer) {
        clearTimeout(job.timer)
        job.timer = null
      }
      if (job.softTimer) {
        clearTimeout(job.softTimer)
        job.softTimer = null
      }
      let stopRes = null
      if (job.state === 'stopping-unconfirmed' || job.stopping) {
        if (!job.stopping && job.childId && typeof subagents?.interrupt === 'function') {
          try { subagents.interrupt(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
        }
        stopRes = { outcome: 'stopping-unconfirmed' }
      } else if (typeof svc.stopJob === 'function') {
        const rescueGraceMs = Math.min(3_000, safeConfigSnapshot(agent)?.disposeGraceMs ?? 15_000)
        stopRes = await Promise.resolve(svc.stopJob(job, 'rescue', rescueGraceMs))
          .catch(() => ({ outcome: 'stopping-unconfirmed' }))
      } else {
        if (job.childId && typeof subagents?.interrupt === 'function') {
          try { subagents.interrupt(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
        }
        if (typeof job.activation?.dispose === 'function') {
          await Promise.resolve(job.activation.dispose()).catch(() => {})
        }
      }
      if (stopRes?.outcome === 'stopping-unconfirmed') {
        svc.releaseActivationBudgetToken?.(job.runId, { stopping: true })
      } else {
        svc.releaseActivationBudgetTokenNow?.(job.runId)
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
          reason: cleanTarget ? `giữ lại sau /mission rescue ${cleanTarget}` : 'giữ lại sau /mission rescue',
          recordedAt: now(),
        })
      }
      if (job.role === 'worker' && job.taskId) {
        const task = (plan.tasks ?? []).find(t => t.id === job.taskId)
        if (task && task.status === 'in_progress') {
          task.status = 'failed'
          task.finishedAt = now()
          task.lastSummary = cleanTarget
            ? `Đã ngắt & giải cứu qua /mission rescue ${cleanTarget}.`
            : 'Đã ngắt & giải cứu qua /mission rescue.'
          await svc.syncTeamTaskOnFinish(agent, task, false)
        }
      }
      if (job.childId) {
        if (typeof svc.disposeChildRuntime === 'function') svc.disposeChildRuntime(job.childId)
        else svc.disposeChildIsolation?.(job.childId)
        svc.clearChildSettlementState?.(job.childId)
      }
      svc.untrackMissionChild?.(job.runId) ?? svc.untrackReadonlyChild(job.runId)
      job.terminalSettled = true
      job.finished = true
      job.state = stopRes?.outcome === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'stopped'
      plan.jobs.delete(job)
      if (job.leaseKey && svc.leases.get(job.leaseKey) === job) svc.leases.delete(job.leaseKey)
      if (job.lockAcquired && job.worktreeTop) {
        job.lockAcquired = false
        await Promise.resolve(svc.releaseLock(job.worktreeTop, { runId: job.runId, worktreeRoot: wtRoot })).catch(() => {})
      }
      rescued.push(`@${job.name} (${job.role}${job.taskId ? ` · ${job.taskId}` : ''})`)
    }

    const rescuedValidator = rescuedJobs.some(job => job.role === 'validator')
    const hasRemainingValidator = [...plan.jobs].some(job => job.role === 'validator')
    if (rescuedValidator && !hasRemainingValidator && plan.phase === 'validating') {
      plan.phase = 'executing'
    }
    const rescuedResearch = rescuedJobs.some(job => job.role === 'research')
    const hasRemainingResearch = [...plan.jobs].some(job => job.role === 'research')
    if (rescuedResearch && !hasRemainingResearch && plan.phase === 'planning'
      && (plan.planningState === 'researching' || plan.planningState === 'drafting')) {
      plan.planningState = 'drafting'
      plan.planningBlockedReason = 'rescued'
    }
    const isAdvisorRole = r => ['planning_critic', 'planning_advisor', 'plan_advisor', 'advise'].includes(r)
    const rescuedCritic = rescuedJobs.some(job => isAdvisorRole(job.role))
    const hasRemainingCritic = [...plan.jobs].some(job => isAdvisorRole(job.role))
    if (rescuedCritic && !hasRemainingCritic) {
      plan.inFlightCritic = false
      plan.inFlightAdvisor = false
      plan.criticStartedAt = null
      if (plan.phase === 'planning' && (plan.planningState === 'critiquing' || plan.planningState === 'advising' || plan.planningState === 'drafting')) {
        plan.planningState = 'drafting'
        plan.planningBlockedReason = 'rescued'
      }
    }
    if (keptToRecord.length > 0) {
      await store.recordKeptWorktrees(keptToRecord)
    }
    if (plan.validatingStarting && (!cleanTarget || rescuedValidator || plan.jobs.size === 0)) {
      plan.validatingStarting = false
    }
    const stillStoppingUnconfirmed = [...plan.jobs].some(job => job.state === 'stopping-unconfirmed')
    const hadStoppingBlock = plan.blockedReason?.code === 'stopping-unconfirmed'
    if (hadStoppingBlock && !stillStoppingUnconfirmed) plan.blockedReason = null
    for (const job of rescuedJobs) {
      if (job.role === 'validator' && typeof job.onTimeout === 'function') {
        const kindLabel = job.validatorKind ? `${job.validatorKind} ` : ''
        try {
          job.onTimeout({
            stopReason: 'aborted',
            summaryText: `Validator ${kindLabel}đã bị ngắt qua /mission rescue.`,
            blocker: `${job.validatorKind ?? 'validator'} rescued`,
          })
        } catch { /* best-effort settlement */ }
      }
    }
    plan.epoch++
    persist(agent, plan)
    if (hadStoppingBlock && !stillStoppingUnconfirmed && !plan.paused && !plan.blockedReason) {
      syncGoalResume(agent, plan)
    }
    const wtNote = keptToRecord.length ? ` Đã bảo toàn nguyên vẹn ${keptToRecord.length} worktree.` : ''
    const remainNote = cleanTarget && plan.jobs.size > 0
      ? ` Còn ${plan.jobs.size} tác vụ khác vẫn tiếp tục chạy bình thường.`
      : ''
    return ok(`Đã giải cứu và giải phóng ${rescued.length} tác vụ (${rescued.join(', ')}).${wtNote}${remainNote}`)
  }

  async function handle(inv) {
    const { agent, rawInput, signal } = inv
    if (isClosed() || !signal || signal.aborted) return err('Mission đã đóng hoặc lệnh đã hủy.')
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
      if (isClosed() || signal.aborted) return err('Lệnh đã hủy.')
      return ok([
        renderStatusReport(plan, agent),
        '',
        '--- Cấu hình Model Mission ---',
        models.text,
        '',
        'Lệnh nhanh: `/mission <mục tiêu>` | `/mission doctor` | `/mission models` | `/mission advise [lens|cancel]` | `/mission critic [cancel]` | `/mission pause` | `/mission resume` | `/mission history` | `/mission rescue` | `/mission clear` | `/mission worktrees` | `/mission gc`',
      ].join('\n'))
    }

    const COMMAND_HEAD_RE = /^(help|models|doctor|status|board|history|pause|resume|clear|rescue|worktrees|gc|start|confirm|plan|advise|critic)(?:\s|$)/u
    const isCancelCmd = line === 'cancel' || line === 'cancel --force'
    const isDeepObjective = /^--deep(?:\s|$)/u.test(line)
    const isCreateInput = isDeepObjective || /^plan\s/u.test(line) || (!COMMAND_HEAD_RE.test(line) && !isCancelCmd)
    if (inv.attachments?.length && !isCreateInput) {
      return err('Tệp đính kèm chỉ đi kèm khi khởi tạo mục tiêu: `/mission <mục tiêu>`.')
    }

    if (line === 'models') {
      const models = await renderModelsReport(agent, signal)
      if (isClosed() || signal.aborted) return err('Lệnh đã hủy.')
      return ok(models.text)
    }

    if (line === 'doctor' || line === 'doctor --refresh') {
      const rootCwd = cwdOf(agent) || process.cwd()
      const report = await runEnvironmentDoctor(ctx, {
        cwd: rootCwd,
        force: true,
        agent,
        resolvePresetScope: resolveAgentPresetScope,
      })
      if (isClosed() || signal.aborted) return err('Lệnh đã hủy.')
      const cfg = safeConfigSnapshot(agent)
      const wsProfile = svc.getWorkspaceProfileFor?.(agent) ?? null
      // Host module-identity self-probe (ADR-0009): loud dual-copy warning
      // in Doctor instead of silent preset/projection blindness (F-09/F-16).
      let hostModuleIdentity = null
      try {
        if (typeof svc.probeHostModuleIdentity === 'function') {
          hostModuleIdentity = await svc.probeHostModuleIdentity(ctx)
        }
      } catch { /* probe must never break doctor */ }
      if (isClosed() || signal.aborted) return err('Lệnh đã hủy.')
      return ok(formatEnvironmentDoctorText(report, {
        fsInspectFallback: cfg.fsInspectFallback,
        workspaceProfile: wsProfile,
        hostModuleIdentity,
      }))
    }

    if (line === 'status') return ok(renderStatusReport(plan, agent))

    if (/^history(?:\s|$)/u.test(line)) return handleHistory(line)

    // Resume by mission id works from history even when this session has no plan.
    if (/^resume\s+\S+/u.test(line)) {
      return resumeById(agent, line.slice('resume'.length).trim())
    }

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
      const cfg = safeConfigSnapshot(agent)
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

    if (isDeepObjective) {
      const objective = line.slice('--deep'.length).trim()
      if (!objective || objective.length > 6000) return usage('Mục tiêu phải dài 1–6000 ký tự.')
      if (plan && plan.phase !== 'completed') {
        return err(`Đang có Mission chưa đóng ("${plan.objective.slice(0, 80)}"). Dùng /mission clear trước khi tạo Mission mới.`)
      }
      return beginPlanning(inv, objective, { deep: true })
    }

    if (/^plan\s/u.test(line)) {
      const rawTail = line.slice(5).trim()
      const deepFlag = /^--deep(?:\s|$)/u.test(rawTail)
      const objective = deepFlag ? rawTail.slice('--deep'.length).trim() : rawTail
      if (!objective || objective.length > 6000) return usage('Mục tiêu phải dài 1–6000 ký tự.')
      if (plan && plan.phase !== 'completed') {
        return err(`Đang có Mission chưa đóng ("${plan.objective.slice(0, 80)}"). Dùng /mission clear trước khi tạo Mission mới.`)
      }
      return beginPlanning(inv, objective, { deep: deepFlag })
    }

    const commandLike = COMMAND_HEAD_RE.test(line) || isCancelCmd
    if (!commandLike) {
      if (plan && plan.phase !== 'completed') {
        return err(`Mission hiện tại đang mở ("${plan.objective.slice(0, 80)}"). Dùng /mission clear trước khi bắt đầu Mission mới.`)
      }
      return beginPlanning(inv, line)
    }

    if (!plan) return usage('Chưa có Mission đang mở. Dùng `/mission <mục tiêu>` để bắt đầu.')

    const isAdviseCmd = line === 'advise' || line.startsWith('advise ')
    const isCriticCmd = line === 'critic' || line.startsWith('critic ')
    if (isAdviseCmd || isCriticCmd) {
      const cmdPrefix = isAdviseCmd ? 'advise' : 'critic'
      const argStr = line.slice(cmdPrefix.length).trim()
      if (argStr === 'cancel') {
        const cancelFn = svc.cancelInFlightAdvisor ?? svc.cancelInFlightCritic
        const cancelled = cancelFn?.(agent, 'user') ?? false
        return ok(cancelled
          ? 'Đã hủy lượt Planning Advisory / Plan Critic nền đang chạy.'
          : 'Không có lượt Planning Advisory / Plan Critic nền nào đang chạy để hủy.')
      }
      let requestedLenses = null
      if (argStr) {
        const validLenses = [...new Set([...ADVISOR_LENSES, ...ADVISORY_LENS_IDS])]
        const parsedLenses = argStr.split(/[\s,]+/u).map(s => s.trim().toLowerCase()).filter(Boolean)
        const invalidLens = parsedLenses.find(l => !validLenses.includes(l))
        if (invalidLens) {
          return usage(`Góc nhìn lens không hợp lệ ("${invalidLens}"). Các lens hợp lệ: ${validLenses.join(', ')}.`)
        }
        if (parsedLenses.length > 0) requestedLenses = [...new Set(parsedLenses)]
      }

      // On-demand Unified Advisory (async background subagent, ADR-0010 / ADR-0014 §6).
      const cfgNow = safeConfigSnapshot(agent)
      const effectiveMode = cfgNow?.advisorMode ?? cfgNow?.planCriticMode ?? DEFAULT_ADVISOR_MODE
      if (effectiveMode === 'off') {
        return err('Planning Advisory đang tắt (advisorMode="off" / planCriticMode="off"). Hãy đổi advisorMode trước khi chạy /mission advise.')
      }
      if (!isPlainObject(plan.pendingReview)) {
        return err('Chưa có pendingReview để chạy Planning Advisory theo yêu cầu. Hãy để Lead gọi mission_propose_plan hoặc mission_advise_plan trước để tạo ứng viên, rồi dùng /mission advise.')
      }
      if (plan.phase !== 'planning' || plan.approved) return err('Chỉ chạy Planning Advisory trong giai đoạn planning chưa duyệt.')
      const hasInFlightFn = svc.hasInFlightAdvisor ?? svc.hasInFlightCritic
      if (plan.inFlightCritic || plan.inFlightAdvisor || hasInFlightFn?.(agent)) {
        return err('Đang có lượt Plan Critic / Planning Advisory đang chạy; hãy chờ hoàn tất hoặc hủy bằng /mission advise cancel.')
      }
      const advisorRunner = svc.runPlanAdvisor ?? svc.runPlanCritic
      if (typeof advisorRunner !== 'function') return err('Planning Advisory không khả dụng trong phiên này.')
      const hash = plan.pendingReview.candidatePlanHash
      const stats = isPlainObject(plan.planningStats) ? plan.planningStats : {}
      const prior = isPlainObject(plan.pendingReview.advisory)
        ? plan.pendingReview.advisory
        : (isPlainObject(plan.pendingReview.advisoryCritic)
          ? plan.pendingReview.advisoryCritic
          : (stats.lastAdvisory ?? stats.lastCritic))
      if (!requestedLenses && prior && prior.planHash === hash && prior.verdict !== 'ERROR' && prior.verdict !== 'SKIPPED') {
        return ok(`Planning Advisory đã có verdict cho ứng viên hiện tại: ${prior.verdict}${prior.summary ? ` — ${String(prior.summary).slice(0, 400)}` : ''}`)
      }
      const prop = isPlainObject(plan.pendingReview.proposal) ? plan.pendingReview.proposal : {}
      const candidateTasks = Array.isArray(prop.tasks) ? prop.tasks : []
      if (candidateTasks.length === 0) {
        return err('Ứng viên pendingReview chưa lưu danh sách tasks đầy đủ để thẩm định; hãy để Lead gọi lại mission_advise_plan / mission_propose_plan rồi chạy /mission advise.')
      }
      const title = (typeof prop.title === 'string' && prop.title) ? prop.title : (typeof plan.title === 'string' && plan.title ? plan.title : plan.objective)
      const summary = typeof prop.summary === 'string' ? prop.summary : ''
      const milestones = Array.isArray(prop.milestones) ? prop.milestones : []
      const validationContract = Array.isArray(prop.validationContract) ? prop.validationContract : []
      const designOptions = Array.isArray(prop.designOptions) ? prop.designOptions : []
      const risks = Array.isArray(prop.risks) ? prop.risks : []
      const capabilities = isPlainObject(prop.capabilities) ? prop.capabilities : null
      const clarifications = isPlainObject(prop.clarifications) ? prop.clarifications : (plan.clarifications ?? null)
      const startGen = plan.generation
      const startEpoch = plan.epoch
      const startedAt = now()
      const jobCtrl = new AbortController()
      const criticJob = {
        runId: `pc-${token()}`,
        childId: randomUUID(),
        sessionId: agent?.session?.id ?? plan.sessionId ?? null,
        name: makeSubagentName('validator', 'plan-advisor'),
        role: 'planning_critic',
        mode: 'readonly',
        taskId: null,
        milestoneId: null,
        route: null,
        cwd: cwdOf(agent),
        startedAt,
        state: 'running',
        stopping: null,
        ctrl: jobCtrl,
        extraAllowedTools: [],
      }
      plan.jobs.add(criticJob)
      plan.inFlightCritic = true
      plan.inFlightAdvisor = true
      plan.criticStartedAt = startedAt
      try { persist(agent, plan) } catch { /* best-effort */ }

      const trackerFn = svc.trackAdvisoryJob ?? svc.trackAdvisoryCritic
      let trackedSignal = null
      const combinedCtrl = new AbortController()
      const forwardAbort = () => {
        if (!combinedCtrl.signal.aborted) {
          try { combinedCtrl.abort() } catch { /* ignore */ }
        }
      }
      jobCtrl.signal.addEventListener('abort', forwardAbort, { once: true })

      const jobPromise = Promise.resolve()
        .then(() => {
          if (trackedSignal) {
            if (trackedSignal.aborted) forwardAbort()
            else trackedSignal.addEventListener('abort', forwardAbort, { once: true })
          }
          if (combinedCtrl.signal.aborted) {
            return { ok: false, verdict: 'ERROR', error: 'Planning Advisory bị hủy (aborted).' }
          }
          return advisorRunner(agent, {
            title,
            objective: plan.objective,
            summary,
            tasks: candidateTasks,
            milestones,
            validationContract,
            designOptions,
            risks,
            capabilities,
            clarifications,
            lenses: requestedLenses ?? cfgNow?.advisorLenses ?? null,
            planHash: hash,
            deepPlanning: Boolean(plan.deepPlanning),
            artifactsDir: plan.artifactsDir ?? null,
            researchArtifact: stats.researchArtifact ?? null,
          }, combinedCtrl.signal, { sharedJob: criticJob, lenses: requestedLenses ?? null, mode: 'advise' })
        })
        .catch(error => ({ ok: false, verdict: 'ERROR', error: error?.message || String(error) }))
        .then(raw => {
          const finishedAt = now()
          const stillActive = plan.jobs.has(criticJob)
            && Boolean(plan.inFlightCritic || plan.inFlightAdvisor || !trackerFn || hasInFlightFn?.(agent))
          plan.jobs.delete(criticJob)
          const artifacts = agent?.session?.id ? artifactsFor(agent.session.id) : null
          const rawVerdict = typeof raw?.verdict === 'string' ? raw.verdict : 'ERROR'
          let reportName = null
          if (artifacts && typeof artifacts.writeCriticReport === 'function') {
            try {
              const runsSoFar = Math.max(
                Number.isInteger(plan.planningStats?.advisorRuns) ? plan.planningStats.advisorRuns : 0,
                Number.isInteger(plan.planningStats?.criticRuns) ? plan.planningStats.criticRuns : 0,
              )
              reportName = artifacts.writeCriticReport({
                runId: criticJob.runId,
                round: runsSoFar + 1,
                verdict: rawVerdict,
                model: typeof raw?.modelLabel === 'string' ? raw.modelLabel : null,
                planHash: hash,
                summary: typeof raw?.summary === 'string' ? raw.summary : '',
                verifiedPaths: Array.isArray(raw?.verifiedPaths) ? raw.verifiedPaths : [],
                criticalFindings: Array.isArray(raw?.criticalFindings) ? raw.criticalFindings : [],
                warnings: Array.isArray(raw?.warnings) ? raw.warnings : [],
                openQuestions: Array.isArray(raw?.openQuestions) ? raw.openQuestions : [],
                error: typeof raw?.error === 'string' ? raw.error : null,
              })
              if (reportName && !plan.artifactsDir && artifacts.dir) plan.artifactsDir = artifacts.dir
            } catch { /* best-effort report */ }
          }
          if (typeof svc.recordRecentJob === 'function') {
            try {
              svc.recordRecentJob(plan, criticJob, {
                status: combinedCtrl.signal.aborted ? 'aborted' : (rawVerdict === 'ERROR' ? 'error' : 'completed'),
                stopReason: combinedCtrl.signal.aborted ? 'aborted' : (rawVerdict === 'ERROR' ? 'error' : 'completed'),
                verdict: rawVerdict,
                summary: clipText(String(raw?.summary || raw?.error || rawVerdict), 260),
                reportName,
                finishedAt,
              })
            } catch { /* best-effort */ }
          }
          const staleOrApproved = !stillActive
            || combinedCtrl.signal.aborted
            || isClosed()
            || !rootIsLive(agent)
            || (typeof svc.isCurrentPlan === 'function' && !svc.isCurrentPlan(agent, plan))
            || plan.approved
            || plan.phase !== 'planning'
            || plan.generation !== startGen
            || plan.epoch !== startEpoch
          if (!trackerFn || !hasInFlightFn?.(agent)) {
            plan.inFlightCritic = false
            plan.inFlightAdvisor = false
            plan.criticStartedAt = null
          }
          if (staleOrApproved) {
            try { persist(agent, plan) } catch { /* best-effort */ }
            return null
          }
          const elapsedMs = Math.max(0, finishedAt - startedAt)
          if (typeof svc.recordAdvisoryOutcome === 'function') {
            svc.recordAdvisoryOutcome(agent, plan, raw, {
              candidatePlanHash: hash,
              reportName,
              elapsedMs,
              incrementLoop: false,
              persistResult: false,
            })
          } else {
            const verdict = typeof raw?.verdict === 'string' ? raw.verdict : 'ERROR'
            const normalized = {
              ok: raw?.ok !== false && verdict !== 'ERROR',
              verdict,
              planHash: hash,
              summary: typeof raw?.summary === 'string' ? raw.summary.slice(0, 2_000) : '',
              verifiedPaths: Array.isArray(raw?.verifiedPaths) ? raw.verifiedPaths.slice(0, 64) : [],
              criticalFindings: Array.isArray(raw?.criticalFindings) ? raw.criticalFindings.slice(0, 24) : [],
              warnings: Array.isArray(raw?.warnings) ? raw.warnings.slice(0, 24) : [],
              openQuestions: Array.isArray(raw?.openQuestions) ? raw.openQuestions.slice(0, 16) : [],
              ...(Array.isArray(raw?.lensesApplied) ? { lensesApplied: raw.lensesApplied } : {}),
              ...(typeof raw?.stance === 'string' ? { stance: raw.stance } : {}),
              ...(Array.isArray(raw?.gaps) ? { gaps: raw.gaps, gapsToAdd: raw.gaps } : {}),
              ...(Array.isArray(raw?.risks) ? { risks: raw.risks } : {}),
              ...(Array.isArray(raw?.tradeoffs) ? { tradeoffs: raw.tradeoffs, adjustmentsAndTradeoffs: raw.tradeoffs } : {}),
              ...(Array.isArray(raw?.recommendations) ? { recommendations: raw.recommendations } : {}),
              ...(Array.isArray(raw?.challengeQuestions) ? { challengeQuestions: raw.challengeQuestions } : {}),
              ...(Array.isArray(raw?.recommendedResources) ? { recommendedResources: raw.recommendedResources } : {}),
              childId: typeof raw?.childId === 'string' ? raw.childId : null,
              modelLabel: typeof raw?.modelLabel === 'string' ? raw.modelLabel : null,
              error: typeof raw?.error === 'string' ? raw.error.slice(0, 600) : null,
              at: new Date(finishedAt).toISOString(),
            }
            if (!isPlainObject(plan.planningStats)) plan.planningStats = {}
            const nextRuns = (Number.isInteger(plan.planningStats.criticRuns) ? plan.planningStats.criticRuns : 0) + 1
            plan.planningStats.criticRuns = nextRuns
            plan.planningStats.advisorRuns = nextRuns
            plan.planningStats.lastCritic = normalized
            plan.planningStats.lastAdvisory = normalized
            plan.advisory = normalized
            const nextElapsed = (Number.isInteger(plan.planningStats.criticElapsedMs) ? plan.planningStats.criticElapsedMs : 0) + elapsedMs
            plan.planningStats.criticElapsedMs = nextElapsed
            plan.planningStats.advisorElapsedMs = nextElapsed
            if (isPlainObject(plan.pendingReview) && plan.pendingReview.candidatePlanHash === hash) {
              plan.pendingReview = {
                ...plan.pendingReview,
                advisoryCritic: normalized,
                advisory: normalized,
                updatedAt: new Date(finishedAt).toISOString(),
              }
            }
          }
          if (artifacts && typeof artifacts.appendPlanCritic === 'function') {
            const settledRec = plan.planningStats?.lastAdvisory ?? plan.planningStats?.lastCritic ?? raw
            const artName = artifacts.appendPlanCritic({ objective: plan.objective, ...settledRec, at: finishedAt })
            if (artName) {
              if (!plan.artifactsDir && artifacts.dir) plan.artifactsDir = artifacts.dir
              if (isPlainObject(plan.planningStats)) plan.planningStats.researchArtifact = artName
            }
          }
          if (!trackerFn || !hasInFlightFn?.(agent)) {
            plan.inFlightCritic = false
            plan.inFlightAdvisor = false
            plan.criticStartedAt = null
          }
          try { persist(agent, plan) } catch { /* best-effort */ }
          svc.enqueueLeadWake?.(agent, plan, {
            role: 'planning_critic',
            name: criticJob.name,
            round: 1,
            maxRounds: 1,
            advisoryOnly: true,
            verdict: rawVerdict,
            reportName,
            summary: typeof raw?.summary === 'string' ? raw.summary : '',
            criticalFindings: Array.isArray(raw?.criticalFindings) ? raw.criticalFindings : [],
            warnings: Array.isArray(raw?.warnings) ? raw.warnings : [],
            openQuestions: Array.isArray(raw?.openQuestions) ? raw.openQuestions : [],
            error: typeof raw?.error === 'string' ? raw.error : null,
          }, { immediate: true })
          return raw
        })

      if (typeof trackerFn === 'function') {
        trackedSignal = trackerFn(agent, plan, jobPromise, hash) ?? null
      }
      jobPromise.catch(() => {})
      const lensLabel = requestedLenses ? ` (lens: ${requestedLenses.join(', ')})` : ''
      return ok(`Đã khởi chạy Planning Advisory @${criticJob.name} chạy nền${lensLabel}. Dùng \`/mission advise cancel\` để hủy nếu cần.`)
    }

    if (line === 'rescue' || line === 'rescue ' || line.startsWith('rescue ')) {
      const targetId = line === 'rescue' ? null : line.slice('rescue'.length).trim()
      return handleRescue(agent, plan, targetId || null)
    }

    if (line === 'clear' || line === 'clear --force' || isCancelCmd) {
      const force = line === 'clear --force' || line === 'cancel --force'
      const { runningWorkers, runningValidators, runningResearch, runningCritics, stoppingUnconfirmed } = jobCountsOf(plan)
      const runningTotal = runningWorkers + runningValidators + runningResearch + runningCritics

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
        if (cleanup.removed.length > 0 && isPlainObject(plan.worktrees)) {
          const removedSet = new Set(cleanup.removed)
          for (const [taskId, info] of Object.entries(plan.worktrees)) {
            const wtPath = info?.worktreeTop || info?.cwd
            if (wtPath && removedSet.has(wtPath)) delete plan.worktrees[taskId]
          }
        }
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
        await recordMissionHistory(store.stateDir, plan, { now, clearedAt: now(), sessionId: agent.session.id })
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
      await recordMissionHistory(store.stateDir, plan, { now, clearedAt: now(), sessionId: agent.session.id })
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
      for (const job of plan.jobs) if (!job.activation) stopJob(job, 'paused').catch(() => {})
      await persist(agent, plan)
      syncGoalPause(agent, plan)
      return ok('Đã tạm dừng nhận việc mới và hủy mã xem trước. Các Worker/Validator đã khởi chạy vẫn chạy nốt lượt hiện tại.')
    }

    if (line === 'resume') {
      plan.paused = false
      plan.blockedReason = null
      await persist(agent, plan)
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

  return { handle, renderModelsReport, renderStatusReport, beginPlanning, handleRescue, HELP }
}

export { HELP, ok, err, usage }
