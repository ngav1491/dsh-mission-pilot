// Plan review card: proposal validation, bounded review wait, durable approval,
// Agent Teams board sync, and Goal re-approval handling.
import { createHash, randomUUID } from 'node:crypto'
import {
  DEFAULT_MILESTONE_ID,
  computePlanHash,
  evaluatePlanQuality,
  normalizeDesignOptions,
  normalizePlanClarifications,
  normalizePlanContract,
  validatePlanContractAll,
  normalizePlanRisks,
  normalizeRequestedCapabilities,
  sanitizeWriteScopes,
  syncMilestoneStatuses,
} from './contract.js'
import {
  buildRoleAllowlist,
  computeCapabilitiesSummary,
  discoverCapabilitiesCatalog,
  expandToolAllowlist,
  isHardDeniedGroup,
  isHardDeniedTool,
  lookupAgencyExpert,
} from './capabilities.js'
import { bootstrapGitBaseline, inspectGitRepo } from './worktree.js'
import { gitInstallHintFor } from './platform.js'
import { currentValidationBudgetTarget, validationBudgetState } from './contract.js'
import {
  DEFAULT_ADVISOR_LENSES,
  DEFAULT_ADVISOR_MODE,
  DEFAULT_ADVISOR_TIMEOUT_MS,
  DEFAULT_MAX_ADVISOR_ROUNDS,
  DEFAULT_MAX_PLAN_CRITIC_ROUNDS,
  DEFAULT_PLAN_CRITIC_MODE,
  DEFAULT_PLAN_CRITIC_TIMEOUT_MS,
  MAX_ADVISOR_ROUNDS,
  MAX_PLAN_CRITIC_ROUNDS,
  MIN_ADVISOR_ROUNDS,
  MIN_PLAN_CRITIC_ROUNDS,
  PLAN_CRITIC_MODES as MODEL_ADVISOR_MODES,
  computePlanningBudgetMs,
  effectiveBlockingCriticRounds,
  formatRoute,
  resolveDisplayNames,
  validateLiveConfig,
} from './models.js'
import { MAX_DISPATCH_PROMPT_CHARS, makeSubagentName } from './dispatch.js'
import { coerceDesignOptionsInput } from './tools.js'
import {
  clipText,
  escapeMarkdownCell,
  poolDistributionLabel,
  poolTierModel,
  token,
} from './util.js'

const APPROVE_LABEL = 'Duyệt & Chạy Mission'
const REVISE_LABEL = 'Chỉnh sửa kế hoạch'
const REVIEW_QUESTION_ID = 'mission-plan-review'
const GIT_BOOTSTRAP_QUESTION_ID = 'mission-git-bootstrap'
const GIT_BOOTSTRAP_CONFIRM_LABEL = 'Khởi tạo Git baseline (git init + commit gốc trống) & tiếp tục'
const GIT_BOOTSTRAP_CANCEL_LABEL = 'Hủy — không khởi tạo Git'
const SCOPE_EXPANSION_QUESTION_ID = 'mission-scope-expansion'
const SCOPE_EXPANSION_CONFIRM_LABEL = 'Cho phép mở rộng phạm vi file & tiếp tục'
const SCOPE_EXPANSION_DENY_LABEL = 'Từ chối — giữ nguyên phạm vi kế hoạch đã duyệt'
// Extra slack on top of `reviewTimeoutMs` before a still-set `inFlightReview`
// flag is treated as orphaned (the wait itself is aborted at the timeout).
const REVIEW_STALE_GRACE_MS = 60_000
// Pre-card (machine-only) stale bound: derived from the Critic timeout budget
// instead of `reviewTimeoutMs + 60s` (~31 min). A wedged Critic/Git-bootstrap
// phase self-heals within roughly one Critic budget + slack.
const CRITIC_STALE_GRACE_MS = 60_000
export const DEFAULT_REVIEW_TIMEOUT_MS = 1_800_000
export const MAX_ADVISOR_LOOPS = DEFAULT_MAX_ADVISOR_ROUNDS
export const MAX_CRITIC_LOOPS = DEFAULT_MAX_PLAN_CRITIC_ROUNDS

export function criticStaleThresholdMs(cfg, { fallbackTimeoutMs = DEFAULT_ADVISOR_TIMEOUT_MS } = {}) {
  const raw = cfg?.advisorTimeoutMs ?? cfg?.planCriticTimeoutMs
  const timeoutMs = Number.isSafeInteger(raw) && raw > 0 ? raw : fallbackTimeoutMs
  const graceMs = Number.isSafeInteger(cfg?.disposeGraceMs) && cfg.disposeGraceMs > 0
    ? Math.max(CRITIC_STALE_GRACE_MS, cfg.disposeGraceMs)
    : CRITIC_STALE_GRACE_MS
  return timeoutMs + graceMs
}

export const advisorStaleThresholdMs = criticStaleThresholdMs

export function computeCriticInputHash({
  planHash,
  title,
  summary,
  designOptions,
  risks,
  capabilities,
  clarifications,
}) {
  return createHash('sha256')
    .update(JSON.stringify({
      planHash: planHash ?? null,
      title: title ?? '',
      summary: summary ?? '',
      designOptions: Array.isArray(designOptions) ? designOptions : [],
      risks: Array.isArray(risks) ? risks : [],
      capabilities: capabilities ?? null,
      clarifications: clarifications ?? null,
    }))
    .digest('hex')
}

export function resolveMaxPlanAdvisorRounds(cfg) {
  const raw = cfg?.maxAdvisorRounds ?? cfg?.maxPlanCriticRounds
  if (Number.isSafeInteger(raw) && raw >= MIN_ADVISOR_ROUNDS && raw <= MAX_ADVISOR_ROUNDS) {
    return raw
  }
  return DEFAULT_MAX_ADVISOR_ROUNDS
}

export const resolveMaxPlanCriticRounds = resolveMaxPlanAdvisorRounds

export const PLAN_ADVISOR_MODES = MODEL_ADVISOR_MODES
export const PLAN_CRITIC_MODES = PLAN_ADVISOR_MODES

export function resolvePlanAdvisorMode(cfg) {
  const raw = cfg?.advisorMode ?? cfg?.planCriticMode
  return PLAN_ADVISOR_MODES.includes(raw) ? raw : DEFAULT_ADVISOR_MODE
}

export const resolvePlanCriticMode = resolvePlanAdvisorMode

export function setPlanningState(plan, state, {
  reason = null,
  gate = null,
  detail = '',
  now = Date.now,
  lastCriticVerdict = null,
  lastAdvisorVerdict = null,
  qualityWarnings = null,
} = {}) {
  if (!plan || plan.phase !== 'planning') return
  const valid = ['drafting', 'researching', 'validating', 'advising', 'critiquing', 'card_open', 'resumable', 'stalled']
  plan.planningState = valid.includes(state) ? state : 'drafting'
  plan.planningBlockedReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 120) : null
  const stats = isPlainObject(plan.planningStats) ? plan.planningStats : {}
  if (!Number.isInteger(stats.planningStartedAtMs)) {
    stats.planningStartedAtMs = now()
    plan.planningStats = stats
  }
  const effectiveVerdict = lastAdvisorVerdict ?? lastCriticVerdict ?? (typeof stats.lastAdvisory?.verdict === 'string'
    ? stats.lastAdvisory.verdict
    : (typeof stats.lastCritic?.verdict === 'string' ? stats.lastCritic.verdict : null))
  plan.planningDiagnostics = {
    gate: typeof gate === 'string' && gate.trim() ? gate.trim().slice(0, 80) : plan.planningState,
    detail: String(detail ?? '').slice(0, 800),
    updatedAt: new Date(now()).toISOString(),
    elapsedMs: Math.max(0, now() - (Number.isInteger(stats.planningStartedAtMs) ? stats.planningStartedAtMs : now())),
    lastCriticVerdict: effectiveVerdict,
    ...(effectiveVerdict ? { lastAdvisorVerdict: effectiveVerdict } : {}),
    ...(Array.isArray(qualityWarnings) && qualityWarnings.length > 0
      ? { qualityWarnings: qualityWarnings.slice(0, 12).map(w => String(w ?? '').slice(0, 400)) }
      : {}),
  }
}

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }

function ensurePlanningStatsObj(plan) {
  if (!plan.planningStats || typeof plan.planningStats !== 'object') {
    plan.planningStats = {
      researchRuns: 0,
      catalogSearches: 0,
      researchArtifact: null,
      qualityRetries: 0,
      clarificationsAsked: 0,
      criticRuns: 0,
      criticLoopsUsed: 0,
      advisorRuns: 0,
      advisorLoopsUsed: 0,
      planningBudgetMs: 0,
      researchElapsedMs: 0,
      criticElapsedMs: 0,
      advisorElapsedMs: 0,
    }
  }
  return plan.planningStats
}

function normalizeCriticOutcome(raw, planHash, now) {
  if (!raw || typeof raw !== 'object') return null
  const validVerdicts = new Set(['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE', 'ERROR', 'SKIPPED'])
  const rawVerdict = typeof raw.verdict === 'string' ? raw.verdict.trim().toUpperCase() : 'ERROR'
  const verdict = validVerdicts.has(rawVerdict) ? rawVerdict : 'ERROR'
  const criticalFindings = Array.isArray(raw.criticalFindings)
    ? raw.criticalFindings
      .filter(item => item && typeof item === 'object')
      .slice(0, 24)
      .map(item => ({
        area: typeof item.area === 'string' && item.area.trim() ? item.area.trim().slice(0, 120) : 'general',
        ...(typeof item.lens === 'string' && item.lens.trim() ? { lens: item.lens.trim().toLowerCase().slice(0, 40) } : {}),
        message: typeof item.message === 'string' ? item.message.trim().slice(0, 800) : '',
        ...(typeof item.evidence === 'string' && item.evidence.trim() ? { evidence: item.evidence.trim().slice(0, 600) } : {}),
      }))
      .filter(item => item.message)
    : []
  const stringList = (arr, max, maxLen) => (Array.isArray(arr)
    ? arr.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim().slice(0, maxLen)).slice(0, max)
    : [])
  const lensesApplied = Array.isArray(raw.lensesApplied ?? raw.lenses_applied)
    ? stringList(raw.lensesApplied ?? raw.lenses_applied, 12, 40).map(s => s.toLowerCase())
    : []
  const gapsRaw = raw.gapsToAdd ?? raw.gaps_to_add ?? raw.gaps
  const gaps = Array.isArray(gapsRaw)
    ? gapsRaw.slice(0, 24).map(item => {
      if (typeof item === 'string' && item.trim()) return item.trim().slice(0, 600)
      if (isPlainObject(item)) {
        const area = typeof item.area === 'string' && item.area.trim() ? item.area.trim().slice(0, 120) : ''
        const missingItem = String(item.missingItem ?? item.missing_item ?? item.message ?? item.title ?? '').trim().slice(0, 500)
        const impact = typeof item.impact === 'string' && item.impact.trim() ? item.impact.trim().slice(0, 40) : ''
        const suggestedAddition = String(item.suggestedAddition ?? item.suggested_addition ?? item.addition ?? '').trim().slice(0, 800)
        if (!missingItem && !suggestedAddition) return null
        return {
          ...(area ? { area } : {}),
          missingItem: missingItem || suggestedAddition,
          ...(impact ? { impact } : {}),
          ...(suggestedAddition ? { suggestedAddition } : {}),
        }
      }
      return null
    }).filter(Boolean)
    : []
  const tradeoffsRaw = raw.adjustmentsAndTradeoffs ?? raw.adjustments_and_tradeoffs ?? raw.tradeoffs
  const tradeoffs = Array.isArray(tradeoffsRaw)
    ? tradeoffsRaw.slice(0, 24).map(item => {
      if (typeof item === 'string' && item.trim()) return item.trim().slice(0, 600)
      if (!isPlainObject(item)) return null
      const target = typeof item.target === 'string' ? item.target.trim().slice(0, 160) : ''
      const title = typeof item.title === 'string' ? item.title.trim().slice(0, 200) : ''
      const currentPlan = String(item.currentPlan ?? item.current_plan ?? item.current ?? '').trim().slice(0, 500)
      const proposedAlternative = String(item.proposedAlternative ?? item.proposed_alternative ?? item.alternative ?? '').trim().slice(0, 600)
      const pros = Array.isArray(item.pros) ? item.pros.map(p => String(p ?? '').trim()).filter(Boolean).slice(0, 8) : undefined
      const cons = Array.isArray(item.cons) ? item.cons.map(c => String(c ?? '').trim()).filter(Boolean).slice(0, 8) : undefined
      const tradeoff = typeof item.tradeoff === 'string' ? item.tradeoff.trim().slice(0, 600) : ''
      const recommendation = typeof item.recommendation === 'string' ? item.recommendation.trim().slice(0, 600) : ''
      const summary = typeof item.summary === 'string' ? item.summary.trim().slice(0, 600) : ''
      if (!target && !title && !currentPlan && !proposedAlternative && !tradeoff && !recommendation && !summary) return null
      return {
        ...(target ? { target } : {}),
        ...(title ? { title } : {}),
        ...(currentPlan ? { currentPlan } : {}),
        ...(proposedAlternative ? { proposedAlternative } : {}),
        ...(pros?.length ? { pros } : {}),
        ...(cons?.length ? { cons } : {}),
        ...(tradeoff ? { tradeoff } : {}),
        ...(recommendation ? { recommendation } : {}),
        ...(summary ? { summary } : {}),
      }
    }).filter(Boolean)
    : []
  const risks = Array.isArray(raw.risks)
    ? raw.risks.slice(0, 24).filter(item => isPlainObject(item) || (typeof item === 'string' && item.trim()))
    : []
  const recommendations = Array.isArray(raw.recommendations)
    ? raw.recommendations.slice(0, 24).filter(item => isPlainObject(item) || (typeof item === 'string' && item.trim()))
    : []
  const challengeQuestions = stringList(raw.challengeQuestions ?? raw.challenge_questions, 24, 500)
  const recommendedResources = Array.isArray(raw.recommendedResources ?? raw.recommended_resources)
    ? (raw.recommendedResources ?? raw.recommended_resources).slice(0, 24).filter(item => isPlainObject(item) || (typeof item === 'string' && item.trim()))
    : []
  const strengths = stringList(raw.strengths, 24, 600)
  const reportName = typeof raw.reportName === 'string' && raw.reportName.trim() ? raw.reportName.trim().slice(0, 160) : null
  return {
    ok: raw.ok !== false && verdict !== 'ERROR',
    verdict,
    planHash: typeof planHash === 'string' ? planHash : null,
    summary: typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 2_000) : '',
    verifiedPaths: stringList(raw.verifiedPaths ?? raw.verified_paths, 64, 260),
    criticalFindings,
    warnings: stringList(raw.warnings, 24, 600),
    openQuestions: stringList(raw.openQuestions ?? raw.open_questions, 16, 500),
    ...(reportName ? { reportName } : {}),
    ...(lensesApplied.length > 0 ? { lensesApplied } : {}),
    ...(typeof raw.stance === 'string' && raw.stance.trim() ? { stance: raw.stance.trim().slice(0, 60) } : {}),
    ...(typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
      ? { confidence: raw.confidence }
      : (typeof raw.confidence === 'string' && raw.confidence.trim() ? { confidence: raw.confidence.trim().slice(0, 24) } : {})),
    ...(strengths.length > 0 ? { strengths } : {}),
    ...(gaps.length > 0 ? { gaps, gapsToAdd: gaps } : {}),
    ...(tradeoffs.length > 0 ? { tradeoffs, adjustmentsAndTradeoffs: tradeoffs } : {}),
    ...(risks.length > 0 ? { risks } : {}),
    ...(recommendations.length > 0 ? { recommendations } : {}),
    ...(challengeQuestions.length > 0 ? { challengeQuestions } : {}),
    ...(recommendedResources.length > 0 ? { recommendedResources } : {}),
    childId: typeof raw.childId === 'string' && raw.childId.trim() ? raw.childId.trim().slice(0, 128) : null,
    modelLabel: typeof raw.modelLabel === 'string' && raw.modelLabel.trim() ? raw.modelLabel.trim().slice(0, 160) : null,
    error: typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim().slice(0, 600) : null,
    at: typeof raw.at === 'string' && raw.at.trim() ? raw.at.trim().slice(0, 64) : new Date(now()).toISOString(),
  }
}

function formatPlanCriticRejection(critic) {
  const lines = [
    `Adversarial Plan Critic (Planning Advisory) yêu cầu chỉnh sửa kế hoạch trước khi mở Thẻ Duyệt (verdict=${critic.verdict}`
      + `${critic.modelLabel ? `, model=${critic.modelLabel}` : ''}):`,
  ]
  if (critic.summary) lines.push(`Tóm tắt phản biện: ${critic.summary}`)
  if (critic.criticalFindings.length > 0) {
    lines.push('Các phát hiện nghiêm trọng cần khắc phục:')
    critic.criticalFindings.forEach((f, idx) => {
      const ev = f.evidence ? ` (bằng chứng: ${f.evidence})` : ''
      lines.push(`${idx + 1}. [${f.area}] ${f.message}${ev}`)
    })
  }
  if (critic.warnings.length > 0) {
    lines.push('Cảnh báo bổ sung:')
    for (const w of critic.warnings.slice(0, 8)) lines.push(`- ${w}`)
  }
  if (critic.openQuestions.length > 0) {
    lines.push('Câu hỏi mở cần xác minh với mã nguồn hoặc hỏi người dùng qua `ask_user_question`:')
    for (const q of critic.openQuestions.slice(0, 8)) lines.push(`- ${q}`)
  }
  lines.push('Hãy kiểm tra lại mã nguồn thực tế, chỉnh sửa kế hoạch (hoặc hỏi làm rõ người dùng nếu còn câu hỏi mở) rồi gọi lại `mission_advise_plan` (hoặc `mission_critic_plan`).')
  return lines.join('\n')
}

export function buildPlanReviewMarkdown({
  title,
  objective,
  summary,
  tasks,
  milestones = [],
  validationContract = [],
  designOptions = [],
  risks = [],
  capabilities = null,
  clarifications = null,
  lastClarifications = null,
  lastCritic = null,
  lastAdvisory = null,
  criticBypassedByLoopCap = false,
  advisorBypassedByLoopCap = false,
  qualityWarnings = [],
  live,
  displayNames,
}) {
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
    `- **Ngân sách kiểm định:** \`${live.validationBudgetScope === 'mission' ? 'toàn Mission' : 'theo từng milestone'}\` — tối đa ${live.maxValidationRounds} lượt cho mỗi đơn vị ngân sách (mỗi vòng dual vẫn chỉ tính 1 lượt)`,
    `- **Chế độ kiểm định:** \`${live.validatorMode ?? 'dual'}\``
      + (live.validatorMode === 'single'
        ? ' *(chỉ Scrutiny)*'
        : ` — Scrutiny: \`${formatRoute(live.scrutinyValidator ?? live.validator, displayNames)}\`; User Testing: \`${formatRoute(live.userTestingValidator ?? live.validator, displayNames)}\``),
    ...(() => {
      const mode = live.advisorMode ?? live.planCriticMode ?? DEFAULT_ADVISOR_MODE
      const routeStr = formatRoute(live.advisor ?? live.planCritic ?? live.scrutinyValidator ?? live.validator, displayNames)
      if (mode === 'off') return ['- **Planning Advisory:** tắt (`advisorMode="off"`)']
      if (mode === 'on_demand') return [`- **Planning Advisory:** \`${routeStr}\` — theo yêu cầu (\`/mission advise\`)`]
      if (mode === 'blocking') {
        const rounds = effectiveBlockingCriticRounds({
          planCriticMode: 'blocking',
          maxPlanCriticRounds: live.maxAdvisorRounds ?? live.maxPlanCriticRounds ?? DEFAULT_MAX_ADVISOR_ROUNDS,
        })
        if (rounds === 0) return ['- **Planning Advisory:** tắt (`maxAdvisorRounds=0`)']
        return [`- **Planning Advisory:** \`${routeStr}\` — chế độ \`blocking\` (tối đa ${rounds} vòng phản biện trước thẻ)`]
      }
      return [`- **Planning Advisory:** \`${routeStr}\` — chế độ \`advisory\` (1 lượt thẩm định & tư vấn trước thẻ, không chặn)`]
    })(),
    ...(live.validatorSameAsWorker
      ? ['- ⚠️ Validator đang dùng cùng model với một bậc Worker Pool; nên đổi để giảm thiên lệch tự đánh giá.']
      : []),
    ...(Array.isArray(live.policyWarnings) && live.policyWarnings.length > 0
      ? [
        `- ${live.enforceSessionModelPolicy ? '⛔' : 'ℹ️'} Allowlist của phiên: ${Array.isArray(live.sessionPolicy) && live.sessionPolicy.length > 0
          ? live.sessionPolicy.map(route => `\`${route.provider}/${route.model}\``).join(', ')
          : '(không có)'} — chế độ: ${live.enforceSessionModelPolicy ? 'bắt buộc (enforceSessionModelPolicy)' : 'chỉ cảnh báo'}`,
        ...live.policyWarnings.map(w => `  - ${w.advisory ? 'ℹ️' : '⛔'} ${w.role} → \`${w.route}\`: ${w.error}`),
      ]
      : []),
    '',
    '### Tóm tắt khảo sát & chiến lược',
    summary,
    '',
  ]
  const clarStatus = clarifications?.status ?? lastClarifications?.status ?? null
  const clarDecisions = Array.isArray(clarifications?.decisions) && clarifications.decisions.length > 0
    ? clarifications.decisions
    : (Array.isArray(lastClarifications?.decisions) ? lastClarifications.decisions : [])
  const clarAssumptions = Array.isArray(clarifications?.assumptions) && clarifications.assumptions.length > 0
    ? clarifications.assumptions
    : (Array.isArray(lastClarifications?.assumptions) ? lastClarifications.assumptions : [])
  const clarSummary = typeof lastClarifications?.summary === 'string' && lastClarifications.summary.trim()
    ? lastClarifications.summary.trim()
    : (typeof lastClarifications === 'string' && lastClarifications.trim() ? lastClarifications.trim() : '')
  if (clarStatus || clarDecisions.length > 0 || clarAssumptions.length > 0 || clarSummary) {
    lines.push('### Quyết định đã chốt & Giả định (Clarifications)')
    if (clarStatus) lines.push(`- **Trạng thái làm rõ:** \`${escapeMarkdownCell(clarStatus)}\``)
    if (clarDecisions.length > 0) {
      lines.push('- **Quyết định đã chốt:**')
      for (const item of clarDecisions.slice(0, 12)) lines.push(`  - ${item}`)
    }
    if (clarAssumptions.length > 0) {
      lines.push('- **Giả định an toàn:**')
      for (const item of clarAssumptions.slice(0, 12)) lines.push(`  - ${item}`)
    }
    if (clarDecisions.length === 0 && clarAssumptions.length === 0 && clarSummary) {
      lines.push(clipText(clarSummary, 1_500))
    }
    lines.push('')
  }
  if (Array.isArray(qualityWarnings) && qualityWarnings.length > 0) {
    lines.push('### Cảnh báo quy mô Milestone / Tác vụ & Verifier (Plan Quality)')
    for (const w of qualityWarnings.slice(0, 12)) lines.push(`- ⚠️ ${clipText(String(w ?? ''), 400)}`)
    lines.push('')
  }
  const advisoryOutcome = lastAdvisory ?? lastCritic
  const bypassedByLoopCap = Boolean(advisorBypassedByLoopCap || criticBypassedByLoopCap)
  if (advisoryOutcome && typeof advisoryOutcome === 'object' && advisoryOutcome.verdict && advisoryOutcome.verdict !== 'SKIPPED') {
    lines.push('### Thẩm định Phản biện (Adversarial Plan Critic)')
    const modelBit = advisoryOutcome.modelLabel ? ` · Model: \`${escapeMarkdownCell(advisoryOutcome.modelLabel)}\`` : ''
    const stanceBit = advisoryOutcome.stance ? ` · Lập trường: \`${escapeMarkdownCell(advisoryOutcome.stance)}\`` : ''
    const lensBit = Array.isArray(advisoryOutcome.lensesApplied) && advisoryOutcome.lensesApplied.length > 0
      ? ` · Góc nhìn: ${advisoryOutcome.lensesApplied.map(l => `\`${escapeMarkdownCell(l)}\``).join(', ')}`
      : ''
    const verifiedBit = Array.isArray(advisoryOutcome.verifiedPaths) && advisoryOutcome.verifiedPaths.length > 0
      ? ` · Đã đối chiếu ${advisoryOutcome.verifiedPaths.length} đường dẫn`
      : ''
    lines.push(`- **Kết luận Advisory:** \`${escapeMarkdownCell(advisoryOutcome.verdict)}\`${stanceBit}${modelBit}${lensBit}${verifiedBit}`)
    if (advisoryOutcome.verdict === 'ERROR') {
      lines.push(
        `> ⚠️ **Planning Advisory không thể hoàn tất phản biện do lỗi/timeout:** ${clipText(advisoryOutcome.error || 'unknown error', 400)}.`,
      )
    } else if (bypassedByLoopCap || advisoryOutcome.verdict === 'REVISE') {
      const blockingRounds = effectiveBlockingCriticRounds({
        planCriticMode: live?.advisorMode ?? live?.planCriticMode ?? DEFAULT_ADVISOR_MODE,
        maxPlanCriticRounds: live?.maxAdvisorRounds ?? live?.maxPlanCriticRounds ?? DEFAULT_MAX_ADVISOR_ROUNDS,
      })
      if ((live?.advisorMode ?? live?.planCriticMode ?? DEFAULT_ADVISOR_MODE) === 'blocking' || bypassedByLoopCap) {
        lines.push(
          `> 🚨 **CẢNH BÁO ĐỎ — PLAN CRITIC CHƯA DUYỆT (đã chạm trần vòng phản biện${blockingRounds > 0 ? `: ${blockingRounds} vòng` : ''}):** `
          + 'Kế hoạch vẫn còn các phát hiện tồn đọng dưới đây chưa được Advisor/Critic xác nhận. '
          + 'Anh hãy kiểm tra kỹ các phát hiện còn lại trước khi bấm **Chỉnh sửa kế hoạch** (để Lead xử lý tiếp) hoặc **Duyệt & Chạy Mission** (chấp nhận rủi ro).',
        )
      }
    }
    if (advisoryOutcome.summary) lines.push(`- **Nhận xét tổng quan:** ${clipText(advisoryOutcome.summary, 1_200)}`)
    if (Array.isArray(advisoryOutcome.strengths) && advisoryOutcome.strengths.length > 0) {
      lines.push('- **Điểm mạnh / Lựa chọn tốt (Strengths):**')
      for (const s of advisoryOutcome.strengths.slice(0, 12)) lines.push(`  - ✅ ${clipText(String(s ?? ''), 400)}`)
    }
    if (Array.isArray(advisoryOutcome.criticalFindings) && advisoryOutcome.criticalFindings.length > 0) {
      lines.push('- **Phát hiện nghiêm trọng:**')
      for (const f of advisoryOutcome.criticalFindings.slice(0, 12)) {
        const area = f?.area ? `[\`${escapeMarkdownCell(f.area)}\`] ` : ''
        const ev = f?.evidence ? ` _(bằng chứng: ${clipText(f.evidence, 240)})_` : ''
        lines.push(`  - ⚠️ ${area}${clipText(f?.message ?? '', 400)}${ev}`)
      }
    }
    const gapsList = advisoryOutcome.gapsToAdd ?? advisoryOutcome.gaps
    if (Array.isArray(gapsList) && gapsList.length > 0) {
      lines.push('- **Khoảng trống / Đề xuất bổ sung (Gaps & Additions):**')
      for (const g of gapsList.slice(0, 8)) {
        let txt = ''
        if (typeof g === 'string') {
          txt = g
        } else if (isPlainObject(g)) {
          const area = g.area ? `[${g.area}] ` : ''
          const missing = g.missingItem ?? g.missing_item ?? g.message ?? g.title ?? ''
          const impact = g.impact ? ` (${g.impact})` : ''
          const add = g.suggestedAddition ?? g.suggested_addition ?? ''
          const suffix = add && add !== missing ? ` → ${add}` : ''
          txt = `${area}${missing}${impact}${suffix}`.trim()
        }
        if (txt) lines.push(`  - ${clipText(txt, 400)}`)
      }
    }
    const tradeoffsList = advisoryOutcome.adjustmentsAndTradeoffs ?? advisoryOutcome.tradeoffs
    if (Array.isArray(tradeoffsList) && tradeoffsList.length > 0) {
      lines.push('- **Điều chỉnh & Đánh đổi (Adjustments & Trade-offs):**')
      for (const t of tradeoffsList.slice(0, 8)) {
        let txt = ''
        if (typeof t === 'string') {
          txt = t
        } else if (isPlainObject(t)) {
          const prefix = t.target ? `[${t.target}] ` : (t.title ? `${t.title}: ` : '')
          const cur = t.currentPlan ?? t.current_plan ?? t.current ?? ''
          const alt = t.proposedAlternative ?? t.proposed_alternative ?? t.alternative ?? ''
          const rec = t.recommendation ?? t.summary ?? t.tradeoff ?? ''
          if (cur && alt) {
            txt = `${prefix}${cur} → ${alt}${rec && rec !== alt ? ` (${rec})` : ''}`
          } else {
            txt = `${prefix}${alt || rec}`
          }
        }
        if (txt) lines.push(`  - ${clipText(txt.trim(), 400)}`)
      }
    }
    if (Array.isArray(advisoryOutcome.risks) && advisoryOutcome.risks.length > 0) {
      lines.push('- **Rủi ro & Giảm thiểu (Risks & Mitigation):**')
      for (const r of advisoryOutcome.risks.slice(0, 8)) {
        const txt = typeof r === 'string'
          ? r
          : `[${r?.severity ?? 'medium'}/${r?.category ?? 'tech'}] ${r?.risk ?? ''}${r?.mitigation ? ` → ${r.mitigation}` : ''}`
        lines.push(`  - ${clipText(txt, 400)}`)
      }
    }
    if (Array.isArray(advisoryOutcome.recommendations) && advisoryOutcome.recommendations.length > 0) {
      lines.push('- **Khuyến nghị (Recommendations):**')
      for (const rec of advisoryOutcome.recommendations.slice(0, 8)) {
        let txt = ''
        if (typeof rec === 'string') {
          txt = rec
        } else if (isPlainObject(rec)) {
          const badges = [rec.priority, rec.category].filter(Boolean).join('/')
          const prefix = `${badges ? `[${badges}] ` : ''}${rec.target ? `(${rec.target}) ` : ''}`
          const main = rec.action ?? rec.title ?? rec.summary ?? rec.recommendation ?? ''
          const why = rec.rationale && rec.rationale !== main ? ` — ${rec.rationale}` : ''
          txt = `${prefix}${main}${why}`.trim()
        }
        if (txt) lines.push(`  - ${clipText(txt, 400)}`)
      }
    }
    if (Array.isArray(advisoryOutcome.challengeQuestions) && advisoryOutcome.challengeQuestions.length > 0) {
      lines.push('- **Câu hỏi phản biện (Challenge Questions):**')
      for (const cq of advisoryOutcome.challengeQuestions.slice(0, 6)) lines.push(`  - ${clipText(cq, 400)}`)
    }
    if (Array.isArray(advisoryOutcome.recommendedResources) && advisoryOutcome.recommendedResources.length > 0) {
      lines.push('- **Tài nguyên / Chuẩn mực / Persona đề xuất:**')
      for (const rr of advisoryOutcome.recommendedResources.slice(0, 8)) {
        const txt = typeof rr === 'string' ? rr : `[${rr?.kind ?? 'pattern'}] \`${rr?.name ?? ''}\`${rr?.reason ? ` — ${rr.reason}` : ''}`
        lines.push(`  - ${clipText(txt, 400)}`)
      }
    }
    if (Array.isArray(advisoryOutcome.warnings) && advisoryOutcome.warnings.length > 0) {
      lines.push('- **Cảnh báo:**')
      for (const w of advisoryOutcome.warnings.slice(0, 12)) lines.push(`  - ${clipText(w, 400)}`)
    }
    if (Array.isArray(advisoryOutcome.openQuestions) && advisoryOutcome.openQuestions.length > 0) {
      lines.push('- **Câu hỏi mở từ Advisory:**')
      for (const q of advisoryOutcome.openQuestions.slice(0, 8)) lines.push(`  - ${clipText(q, 400)}`)
    }
    lines.push('')
  }
  if (capabilities && typeof capabilities === 'object') {
    lines.push('### Năng lực & Cô lập (Capabilities & Isolation)')
    lines.push(`- **Chế độ cô lập:** \`${capabilities.mode ?? 'strict'}\``)
    if (Array.isArray(capabilities.toolGroups) && capabilities.toolGroups.length > 0) {
      lines.push(`- **Nhóm tool bật:** ${capabilities.toolGroups.map(g => `\`${escapeMarkdownCell(g)}\``).join(', ')}`)
    }
    if (Array.isArray(capabilities.extraTools) && capabilities.extraTools.length > 0) {
      lines.push(`- **Tool bổ sung:** ${capabilities.extraTools.map(t => `\`${escapeMarkdownCell(t)}\``).join(', ')}`)
    }
    if (Array.isArray(capabilities.skills) && capabilities.skills.length > 0) {
      lines.push(`- **Skills được duyệt:** ${capabilities.skills.map(s => `\`${escapeMarkdownCell(s)}\``).join(', ')}`)
    }
    if (Array.isArray(capabilities.hiddenGroups) && capabilities.hiddenGroups.length > 0) {
      const hidden = capabilities.hiddenGroups.slice(0, 8).map(g => `\`${escapeMarkdownCell(g.id)}\` (${g.toolCount})`).join(', ')
      const saved = Number.isInteger(capabilities.estimatedSavedTokens) && capabilities.estimatedSavedTokens > 0
        ? ` — tiết kiệm ~${capabilities.estimatedSavedTokens.toLocaleString('en-US')} tok/lượt`
        : ''
      lines.push(`- **Nhóm tool đã ẩn:** ${hidden}${saved}`)
    }
    if (capabilities.reason) lines.push(`- **Lý do chọn:** ${capabilities.reason}`)
    lines.push('')
  }
  if (Array.isArray(designOptions) && designOptions.length > 0) {
    lines.push('### Phương án thiết kế & Đánh đổi (Design Options)')
    for (const opt of designOptions) {
      lines.push(`- ${opt.chosen ? '✅ **[Đã chọn]** ' : ''}**${opt.title}:** ${opt.summary}`)
      if (Array.isArray(opt.pros) && opt.pros.length > 0) lines.push(`  - Ưu điểm: ${opt.pros.join('; ')}`)
      if (Array.isArray(opt.cons) && opt.cons.length > 0) lines.push(`  - Nhược điểm: ${opt.cons.join('; ')}`)
    }
    lines.push('')
  }
  if (Array.isArray(risks) && risks.length > 0) {
    lines.push('### Rủi ro & Phương án giảm thiểu (Risks)')
    for (const item of risks) {
      lines.push(`- **Rủi ro:** ${item.risk} → **Giảm thiểu:** ${item.mitigation}`)
    }
    lines.push('')
  }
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
    const personaTag = t.personaSlug ? ` · ${t.personaEmoji || '🧩'} ${t.personaName || t.personaSlug}` : ''
    lines.push(`#### \`${t.id}\` — ${t.subject}${personaTag}`, t.description)
    const extras = []
    if (Array.isArray(t.skills) && t.skills.length > 0) extras.push(`Skills: ${t.skills.map(s => `\`${escapeMarkdownCell(s)}\``).join(', ')}`)
    if (Array.isArray(t.toolGroups) && t.toolGroups.length > 0) extras.push(`Tool groups: ${t.toolGroups.map(g => `\`${escapeMarkdownCell(g)}\``).join(', ')}`)
    if (extras.length > 0) lines.push(`_${extras.join(' · ')}_`)
    lines.push('')
  }
  return lines.join('\n')
}

export const MAX_WARM_RETRY_CONTEXT_CHARS = 8_000
const MAX_WARM_DIFF_STAT_CHARS = 2_500
const MAX_WARM_REPORT_EXCERPT_CHARS = 2_500
const MAX_WARM_BLOCKERS_CHARS = 2_500
const MAX_WARM_DIRTY_FILES = 30

export function formatWarmRetryContext(retryContext, { maxContextChars = MAX_WARM_RETRY_CONTEXT_CHARS } = {}) {
  if (!retryContext || typeof retryContext !== 'object') return ''
  const contextCeiling = Number.isSafeInteger(maxContextChars) && maxContextChars >= 1_000
    ? maxContextChars
    : MAX_WARM_RETRY_CONTEXT_CHARS
  const lines = ['BỐI CẢNH TIẾP NỐI TỪ LẦN CHẠY TRƯỚC (WARM RETRY CONTEXT):']
  const hasReused = retryContext.reusedWorktree === true
  if (hasReused) {
    lines.push(
      `- Worktree được tái sử dụng trực tiếp (reset_worktree=false${retryContext.branch ? `, nhánh "${retryContext.branch}"` : ''}${retryContext.head ? ` @ ${String(retryContext.head).slice(0, 12)}` : ''}). `
      + 'Hãy kiểm tra ngay `git status` / `git diff` để tiếp tục từ tiến độ hiện có thay vì làm lại từ đầu.',
    )
  }

  const violatingPaths = Array.isArray(retryContext.scopeViolationPaths)
    ? retryContext.scopeViolationPaths.filter(p => typeof p === 'string' && p.trim())
    : []
  if (violatingPaths.length > 0) {
    lines.push(
      `- ⚠️ CẢNH BÁO OUT_OF_SCOPE TỪ LẦN TRƯỚC: các tệp vi phạm \`write_scopes\` gồm [${violatingPaths.slice(0, 20).join(', ')}]. `
      + 'Hãy revert/restore sạch các tệp ngoài phạm vi (nếu phạm vi chưa được mở rộng) để net diff `base..HEAD` nằm gọn trong `write_scopes`, hoặc chờ Lead chạy lại với `reset_worktree: true`.',
    )
  }

  const conflictFiles = Array.isArray(retryContext.conflictFiles)
    ? retryContext.conflictFiles.filter(p => typeof p === 'string' && p.trim())
    : []
  if (conflictFiles.length > 0) {
    lines.push(
      `- ⚠️ CẢNH BÁO CONFLICT TỪ LẦN TRƯỚC: nhánh từng xung đột tích hợp tại [${conflictFiles.slice(0, 20).join(', ')}]. `
      + 'Hãy đối chiếu kỹ phần giao tiếp với nhánh đã tích hợp (hoặc để Lead chạy với `reset_worktree: true` nếu cần làm sạch).',
    )
  }

  const expandedScopes = Array.isArray(retryContext.expandedWriteScopes)
    ? retryContext.expandedWriteScopes.filter(p => typeof p === 'string' && p.trim())
    : []
  if (expandedScopes.length > 0) {
    lines.push(`- Phạm vi \`write_scopes\` vừa được Lead mở rộng thêm: ${expandedScopes.map(s => `\`${s}\``).join(', ')}.`)
  }

  if (retryContext.priorBlockInfo && typeof retryContext.priorBlockInfo === 'object' && retryContext.priorBlockInfo.summary) {
    const reasonBit = retryContext.priorBlockInfo.reasonCode ? ` [${retryContext.priorBlockInfo.reasonCode}]` : ''
    lines.push(`- Lý do escalation trước đó${reasonBit}: ${clipText(String(retryContext.priorBlockInfo.summary).trim(), 500)}`)
  }

  const commits = Array.isArray(retryContext.commits)
    ? retryContext.commits.filter(c => typeof c === 'string' && c.trim())
    : []
  if (commits.length > 0) {
    lines.push(`- Commits hiện có trên nhánh (${commits.length}):`)
    for (const c of commits.slice(0, 15)) {
      lines.push(`  * ${clipText(c.trim(), 160)}`)
    }
    if (commits.length > 15) lines.push(`  * … (+${commits.length - 15} commit khác)`)
  }

  const dirtyFiles = Array.isArray(retryContext.dirtyFiles)
    ? retryContext.dirtyFiles.filter(f => typeof f === 'string' && f.trim())
    : []
  if (dirtyFiles.length > 0) {
    lines.push(`- Tệp đang sửa dở chưa commit (${dirtyFiles.length}):`)
    for (const f of dirtyFiles.slice(0, MAX_WARM_DIRTY_FILES)) {
      lines.push(`  * ${clipText(f.trim(), 160)}`)
    }
    if (dirtyFiles.length > MAX_WARM_DIRTY_FILES) {
      lines.push(`  * … (+${dirtyFiles.length - MAX_WARM_DIRTY_FILES} tệp khác)`)
    }
  }

  const diffStat = typeof retryContext.diffStat === 'string' ? retryContext.diffStat.trim() : ''
  if (diffStat) {
    lines.push('- Tóm tắt `git diff --stat`:', '```text', clipText(diffStat, MAX_WARM_DIFF_STAT_CHARS), '```')
  }

  const blockers = Array.isArray(retryContext.validationBlockers)
    ? retryContext.validationBlockers.filter(b => typeof b === 'string' && b.trim())
    : []
  if (blockers.length > 0) {
    const blockerText = clipText(blockers.map(b => `- ${b.trim()}`).join('\n'), MAX_WARM_BLOCKERS_CHARS)
    lines.push('- Blockers từ lần Validator gần nhất (`lastValidation.blockers`):', blockerText)
  }

  const failedAssertions = Array.isArray(retryContext.failedAssertions)
    ? retryContext.failedAssertions.filter(a => a && typeof a === 'object' && a.id)
    : []
  if (failedAssertions.length > 0) {
    lines.push('- Assertions đang fail/blocked cần khắc phục:')
    for (const item of failedAssertions.slice(0, 16)) {
      const desc = item.description ? `: ${clipText(String(item.description).trim(), 220)}` : ''
      const ev = item.evidence ? ` _(bằng chứng: ${clipText(String(item.evidence).trim(), 180)})_` : ''
      lines.push(`  * \`${item.id}\` (${item.status || 'fail'})${desc}${ev}`)
    }
  }

  const excerpt = typeof retryContext.priorReportExcerpt === 'string' ? retryContext.priorReportExcerpt.trim() : ''
  if (excerpt) {
    const label = retryContext.priorReportName ? ` (${retryContext.priorReportName})` : ''
    lines.push(`- Trích đoạn báo cáo lần chạy trước${label}:`, clipText(excerpt, MAX_WARM_REPORT_EXCERPT_CHARS))
  }

  if (lines.length <= 1) return ''
  const rendered = lines.join('\n')
  return rendered.length <= contextCeiling
    ? rendered
    : clipText(rendered, contextCeiling)
}

export function buildWorkerPrompt(
  plan,
  task,
  wtInfo,
  retryNotes,
  {
    platform = process.platform,
    isGitReady = true,
    fsInspectActive = false,
    retryContext = null,
    maxWarmRetryContextChars = MAX_WARM_RETRY_CONTEXT_CHARS,
    maxPromptChars = MAX_DISPATCH_PROMPT_CHARS,
  } = {},
) {
  const promptCeiling = Number.isSafeInteger(maxPromptChars) && maxPromptChars >= 16_000
    ? maxPromptChars
    : MAX_DISPATCH_PROMPT_CHARS
  const shellLabel = platform === 'win32' ? '`pwsh`/PowerShell' : '`bash`/shell'
  const readToolsList = [
    ...(fsInspectActive ? ['`mission_fs_inspect`'] : []),
    '`read`',
    '`glob`',
    '`grep`',
    ...(isGitReady ? ['`mission_git_inspect`'] : []),
    '`working_directory` không đối số',
  ].join(', ')
  const modeGuidance = task.mode === 'readonly'
    ? [
      'CHẾ ĐỘ CHỈ ĐỌC (READ-ONLY WORKER):',
      `- Chỉ đọc mã nguồn, tài liệu, cấu hình bằng các công cụ đọc được phép (${readToolsList}).`,
      ...(!isGitReady ? ['- Thư mục làm việc hiện không phải Git repository; kiểm tra tệp trực tiếp và không gọi công cụ Git.'] : []),
      `- TUYỆT ĐỐI KHÔNG tạo, sửa hoặc xóa tệp dự án và KHÔNG gọi ${shellLabel} (hệ thống chặn tự động các công cụ sửa tệp và shell).`,
      ...(fsInspectActive
        ? [
          '- Ưu tiên `mission_fs_inspect` nếu công cụ `read`/`glob`/`grep` của Host không khả dụng (luôn dùng `path`, KHÔNG dùng `file_path`): `{"op":"list","path":"src"}` | `{"op":"glob","pattern":"**/*.js","path":"src"}` | `{"op":"grep","pattern":"foo","path":"src","include":"*.js"}` (`include` là 1 glob dương, không `!`/phẩy) | `{"op":"read","path":"src/index.js","offset":1,"limit":200}`.',
        ]
        : ['- Lưu ý `grep` chỉ nhận `{ pattern, path?, include? }` (dùng `(?i)` để không phân biệt hoa/thường; `include` là một glob dương duy nhất).']),
      '- Mọi nhận định phải kèm dẫn chứng cụ thể (đường dẫn tệp, dòng mã, kết quả kiểm tra thực tế).',
    ].join('\n')
    : [
      'CHẾ ĐỘ WORKTREE CÔ LẬP (ISOLATED GIT WORKTREE WORKER):',
      `- Bạn đang làm việc trên worktree cô lập tại "${wtInfo?.cwd}" (nhánh Git: "${wtInfo?.branch}").`,
      `- Phạm vi tệp được giao sửa đổi: ${task.writeScopes.length ? task.writeScopes.join(', ') : 'theo yêu cầu của task'}.`,
      ...(platform === 'win32' ? ['- Môi trường Windows: dùng PowerShell (`pwsh`) và cú pháp đường dẫn tương thích Windows.'] : []),
      ...(fsInspectActive
        ? [
          '- Có thể dùng `mission_fs_inspect` nếu công cụ tìm/đọc mặc định không khả dụng (luôn dùng `path`, KHÔNG dùng `file_path`): `{"op":"list","path":"src"}` | `{"op":"glob","pattern":"**/*.js","path":"src"}` | `{"op":"grep","pattern":"foo","path":"src","include":"*.js"}` | `{"op":"read","path":"src/index.js","offset":1,"limit":200}`.',
        ]
        : []),
      '- Chỉ thực hiện đúng phạm vi của task này; không sửa lan sang phần việc của task khác, không merge sang nhánh chính.',
      '- Sau khi hoàn tất và chạy kiểm thử liên quan, hãy commit gọn gàng trên nhánh hiện tại (nếu có sửa tệp) và báo cáo rõ commit SHA, danh sách tệp đã đổi, kết quả kiểm thử và rủi ro còn lại.',
    ].join('\n')

  const warmRetryBlock = formatWarmRetryContext(retryContext, { maxContextChars: maxWarmRetryContextChars })
  const prompt = [
    `Bạn là Mission Worker thực hiện task "${task.id}" — ${task.subject}.`,
    'Không gọi subagent con, không đổi cấu hình hệ thống DSH.',
    'KHÔNG gửi tin nhắn tiến độ giữa chừng cho Lead (không dùng send_message để báo trạng thái tạm); chỉ trả một báo cáo kết quả hoàn chỉnh duy nhất khi kết thúc lượt.',
    'Nếu gặp vật cản không thể tự giải quyết (thiếu quyền ghi tệp ngoài `write_scopes`, thiếu `tool_groups`/`skills`, phụ thuộc bị hỏng, mâu thuẫn hợp đồng hoặc lỗi môi trường bên ngoài), hãy giữ sạch tiến độ hiện có và gọi `mission_worker_escalate` kèm `reason_code` và tóm tắt cụ thể để nhường quyền xử lý ngay cho Lead (KHÔNG chờ hết timeout).',
    '',
    modeGuidance,
    '',
    'Bối cảnh mục tiêu chung của Mission (chỉ để hiểu ngữ cảnh, không tự mở rộng phạm vi):',
    clipText(plan.objective, 6_000),
    '',
    `Nhiệm vụ được giao (${task.id} — ${task.subject}):`,
    clipText(task.description, 12_000),
    ...(warmRetryBlock ? ['', warmRetryBlock] : []),
    ...(retryNotes ? ['', 'Yêu cầu bổ sung / chỉnh sửa từ lần kiểm định trước:', clipText(String(retryNotes).trim(), 8_000)] : []),
  ].join('\n')
  return prompt.length <= promptCeiling ? prompt : clipText(prompt, promptCeiling)
}

export function buildValidatorPrompt(
  plan,
  {
    inlineReport = '',
    snapshotPath = null,
    sourceReportPath = '',
    fileExcerpt = '',
    unmergedWorktrees = [],
    integration = null,
    isGitReady = true,
    fsInspectActive = false,
    validatorSameAsWorker = false,
    deepPlanning = false,
    maxPromptChars = MAX_DISPATCH_PROMPT_CHARS,
  },
  focusAreas,
) {
  const promptCeiling = Number.isSafeInteger(maxPromptChars) && maxPromptChars >= 16_000
    ? maxPromptChars
    : MAX_DISPATCH_PROMPT_CHARS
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
      '- Workspace hiện tại của bạn là integration worktree đã gộp (host-side) toàn bộ task worktree hoàn tất. Hãy đối chiếu git log/diff trên chính worktree này (Scrutiny dùng công cụ `mission_git_inspect`, KHÔNG gọi `bash`); checkout của Lead không bị thay đổi.',
    ].join('\n')
    : ''

  const fsCheatSheetLine = fsInspectActive
    ? '  (Cú pháp `mission_fs_inspect` — luôn dùng `path`, KHÔNG dùng `file_path`: `{"op":"list","path":"src"}` | `{"op":"glob","pattern":"**/*.js","path":"src"}` | `{"op":"grep","pattern":"foo","path":"src","include":"*.js"}` | `{"op":"read","path":"src/index.js","offset":1,"limit":200}`.)'
    : ''
  const directReadTools = fsInspectActive
    ? '`mission_fs_inspect`, `read`, `glob`, `grep`'
    : '`read`, `glob`, `grep`'
  const minAdversarialChecks = validatorSameAsWorker ? 2 : 1
  const gitAvailable = Boolean(integration || isGitReady)
  const rule3 = gitAvailable
    ? '3. Tự mình đối chiếu trực tiếp mã nguồn, git diff/log, test hoặc bằng chứng thực tế trong workspace đối với từng tiêu chí nghiệm thu — không tin mù quáng vào lời tóm tắt của Worker/Lead.'
    : `3. Tự mình đối chiếu trực tiếp các tệp và bằng chứng thực tế trong workspace bằng ${directReadTools} (thư mục này không phải Git repository; KHÔNG gọi lệnh kiểm tra Git) đối với từng tiêu chí nghiệm thu — không tin mù quáng vào lời tóm tắt của Worker/Lead.`
  const falsificationRule = gitAvailable
    ? `4. TƯ DUY PHẢN CHỨNG (ADVERSARIAL FALSIFICATION): Giả định bản cài đặt vẫn có thể còn hồi quy, thiếu nối dây, test bị xóa/skip/làm yếu, hằng số/timeout bị nới lỏng để che lỗi, hoặc lỗi bị nuốt thầm (\`catch {}\`). Chủ động kiểm tra để BÁC BỎ nhận định đạt chuẩn thay vì chỉ xác nhận happy path; ghi ít nhất ${minAdversarialChecks} phép kiểm tra phản chứng cụ thể vào \`adversarial_checks[]\`${deepPlanning && !validatorSameAsWorker ? ' (khuyến nghị ≥2 ở chế độ Deep Planning)' : ''}.`
    : `4. TƯ DUY PHẢN CHỨNG (ADVERSARIAL FALSIFICATION): Giả định kết quả vẫn có thể còn sai sót, thiếu bằng chứng, test bị làm yếu/bỏ qua, hoặc xử lý biên chưa đủ. Chủ động kiểm tra trực tiếp tệp trong workspace bằng ${directReadTools} để BÁC BỎ nhận định đạt chuẩn thay vì chỉ xác nhận happy path; ghi ít nhất ${minAdversarialChecks} phép kiểm tra phản chứng cụ thể vào \`adversarial_checks[]\`${deepPlanning && !validatorSameAsWorker ? ' (khuyến nghị ≥2 ở chế độ Deep Planning)' : ''}.`
  const independenceBanner = validatorSameAsWorker
    ? [
      '',
      '[INDEPENDENCE WARNING — STRICT FALSIFICATION]',
      '- Validator hiện đang dùng CÙNG MODEL với một bậc Worker đã thực thi nhiệm vụ (nguy cơ thiên lệch tự đánh giá / confirmation bias cao).',
      '- BẮT BUỘC áp dụng chế độ phản chứng nghiêm ngặt: đối chiếu độc lập từng tuyên bố bằng tệp/mã nguồn/kết quả chạy thực tế, không tự hợp thức hóa tóm tắt của Worker/Lead, và ghi tối thiểu 2 phép kiểm tra phản chứng độc lập trong `adversarial_checks[]`.',
    ].join('\n')
    : ''

  const header = [
    'Bạn là Mission Validator độc lập (cổng kiểm định chất lượng cuối cùng của DSH Mission).',
    independenceBanner,
    '',
    'NGUYÊN TẮC BẮT BUỘC:',
    '1. TUYỆT ĐỐI KHÔNG sửa đổi, tạo mới hay xóa tệp mã nguồn của dự án (công cụ ghi/sửa bị chặn tự động).',
    '2. KHÔNG gửi tin nhắn tiến độ giữa chừng cho Lead (không dùng send_message để báo tạm); chỉ trả MỘT biên bản kiểm định hoàn chỉnh duy nhất khi kết thúc lượt.',
    rule3,
    ...(fsCheatSheetLine ? [fsCheatSheetLine] : []),
    falsificationRule,
    '5. Phân biệt rõ lỗi nghiêm trọng (blocker: sai sự thật/bằng chứng, thiếu tiêu chí cốt lõi, lỗi logic — MỌI blocker phải nêu rõ `file:line`, symbol hoặc `command + exitCode/stderr`) với lưu ý diễn đạt nhỏ (minor note). Bằng chứng `assertion_results[].evidence` không được rỗng, không được là từ xác nhận chung chung ("ok"/"pass") và không được chỉ lặp lại mô tả assertion.',
    '6. Trả kết quả theo đúng JSON Schema có cấu trúc (trường verdict nhận một trong ba giá trị "PASS", "PASS_WITH_NOTES", "RETRY" kèm summary, blockers, notes, findings, assertion_results, adversarial_checks, knowledge_notes). Nếu môi trường trả về dạng văn bản thuần, dòng cuối cùng duy nhất của biên bản phải viết từ khóa MISSION_VERDICT theo sau là dấu hai chấm, một khoảng trắng và đúng một mã kết luận ("PASS", "PASS_WITH_NOTES" hoặc "RETRY"), không lặp lại từ khóa đó ở thân bài.',
    '   - PASS: đạt toàn bộ mục tiêu và tiêu chí nghiệm thu có bằng chứng xác thực, không còn lỗi đáng kể.',
    '   - PASS_WITH_NOTES: đã đạt toàn bộ tiêu chí cốt lõi trong `validationContract` với 0 lỗi nghiêm trọng (`P0_CONTRACT` / `P1_REGRESSION`); mọi góp ý biên/hoàn thiện nhỏ không thuộc hợp đồng cốt lõi hãy gắn `P2_EDGE_NOTE` vào `findings[]` / `notes[]` thay vì ép `RETRY` (ghi rõ các lưu ý để Lead phản ánh vào báo cáo cuối).',
    '   - RETRY: còn lỗi nghiêm trọng (blocker), sai lệch số liệu/bằng chứng hoặc thiếu tiêu chí bắt buộc; liệt kê ngắn gọn, cụ thể các blocker kèm `file:line` hoặc `command + exitCode/stderr` để Worker sửa trúng đích.',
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
    return header.length <= promptCeiling ? header : clipText(header, promptCeiling)
  }

  const remaining = promptCeiling - header.length - bodyLabel.length - 220
  if (remaining <= 0) {
    return clipText(header, promptCeiling)
  }
  const clippedBody = rawBody.length > remaining
    ? `${rawBody.slice(0, remaining)}\n\n… [đã rút gọn phần trích inline; hãy đọc đầy đủ tại ${snapshotPath || 'nội dung trên'}]`
    : rawBody

  const full = `${header}${bodyLabel}${clippedBody}`
  return full.length <= promptCeiling ? full : clipText(full, promptCeiling)
}

export function buildEscalationMarkdown({ plan, summary }) {
  const verdict = plan.lastValidation?.verdict ?? 'CHƯA ĐẠT'
  const validatorName = plan.lastValidation?.validatorName ?? 'Validator'
  const lastNotes = clipText(plan.lastValidation?.summary || '(không có trích đoạn)', 2_500)
  const roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? 0
  const attemptsRun = plan.attemptsRun ?? roundsUsed
  const maxRounds = plan.maxValidationRounds ?? 3
  const target = currentValidationBudgetTarget(plan)
  const budgetKey = plan?.validationBudget?.scope === 'mission' ? '__mission__' : target.key
  const budget = validationBudgetState(plan, budgetKey, { defaultMax: maxRounds })
  const budgetLabel = budget.scope === 'milestone'
    ? (target.cumulative ? 'vòng nghiệm thu cuối' : `milestone ${target.milestoneId}`)
    : 'toàn Mission'
  const perKindBit = plan?.validationMode !== 'single' && budget.kinds
    ? ` (Scrutiny ${Math.max(budget.kinds.scrutiny.attempts, budget.kinds.scrutiny.rounds)}/${budget.kinds.scrutiny.max}, User Testing ${Math.max(budget.kinds.user_testing.attempts, budget.kinds.user_testing.rounds)}/${budget.kinds.user_testing.max})`
    : ''
  return [
    `# Mission đã dùng hết ngân sách kiểm định ${budgetLabel} `
      + `(${Math.max(budget.attempts, budget.rounds)}/${budget.max} lượt${perKindBit}; tổng ${roundsUsed} vòng/${attemptsRun} lượt có verdict)`,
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

export const PLAN_REVIEW_PORT_KEYS = Object.freeze([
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
  'syncGoalDisarm',
  'syncGoalOnApprove',
  'ensureTeamsEnabled',
  'readyTasksOf',
  'isClosed',
  'applyLeadIsolation',
  'cancelInFlightCritic',
  'cancelInFlightAdvisor',
  'effectiveConfigFor',
  'hasInFlightCritic',
  'hasInFlightAdvisor',
  'isFsInspectActiveFor',
  'isGitReadyForAgent',
  'runPlanCritic',
  'runPlanAdvisor',
  'recordAdvisoryOutcome',
  'syncRepoMirrorForPlan',
  'trackAdvisoryCritic',
  'trackAdvisoryJob',
  'recordRecentJob',
  'enqueueLeadWake',
  'stopJob',
])
// Narrow port contract (ADR-0011): freeze the exact keys above so
// renaming a port field breaks loudly in tests instead of silently.

/**
 * @param {object} svc narrow frozen port (see PLAN_REVIEW_PORT_KEYS above; ADR-0011).
 */
export function createPlanReview(svc) {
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
    syncGoalDisarm,
    syncGoalOnApprove,
    ensureTeamsEnabled,
    readyTasksOf,
    isClosed,
  } = svc

  function hydrateProposalInput(plan, args) {
    const useDraft = args?.use_verified_draft === true || args?.useVerifiedDraft === true
    if (!useDraft) return args ?? {}
    const proposal = isPlainObject(plan?.pendingReview?.proposal) ? plan.pendingReview.proposal : null
    if (!proposal || !Array.isArray(proposal.tasks) || proposal.tasks.length === 0) {
      throw new Error(
        'Chưa có bản kế hoạch ứng viên đã thẩm định (`pendingReview.proposal`). '
        + 'Hãy gọi `mission_critic_plan` với đầy đủ nội dung kế hoạch trước, hoặc truyền đầy đủ `title`, `summary`, `tasks` trực tiếp vào `mission_propose_plan`.',
      )
    }
    const rawTasks = Array.isArray(args?.tasks)
      ? args.tasks
      : proposal.tasks.map(t => ({
        id: t.id,
        milestone_id: t.milestoneId ?? t.milestone_id,
        subject: t.subject,
        description: t.description,
        mode: t.mode,
        write_scopes: Array.isArray(t.writeScopes) ? [...t.writeScopes] : (Array.isArray(t.write_scopes) ? [...t.write_scopes] : []),
        blocked_by: Array.isArray(t.blockedBy) ? [...t.blockedBy] : (Array.isArray(t.blocked_by) ? [...t.blocked_by] : []),
        assertion_ids: Array.isArray(t.assertionIds) ? [...t.assertionIds] : (Array.isArray(t.assertion_ids) ? [...t.assertion_ids] : []),
        persona_slug: t.personaSlug ?? t.persona_slug ?? null,
        persona_name: t.personaName ?? t.persona_name ?? null,
        persona_emoji: t.personaEmoji ?? t.persona_emoji ?? null,
        skills: Array.isArray(t.skills) ? [...t.skills] : [],
        tool_groups: Array.isArray(t.toolGroups) ? [...t.toolGroups] : (Array.isArray(t.tool_groups) ? [...t.tool_groups] : []),
      }))
    const rawAssertions = Array.isArray(args?.assertions)
      ? args.assertions
      : (Array.isArray(proposal.validationContract)
        ? proposal.validationContract
          .filter(a => a.synthesized !== true || proposal.tasks.some(t => Array.isArray(t.assertionIds) && t.assertionIds.includes(a.id)))
          .map(a => ({
            id: a.id,
            milestone_id: a.milestoneId ?? a.milestone_id,
            verifier: a.verifier,
            required: a.required,
            description: a.description,
            verify_hint: a.verifyHint ?? a.verify_hint ?? '',
            ...(a.synthesized === true ? { synthesized: true } : {}),
          }))
        : undefined)
    const rawCaps = args?.capabilities ?? (proposal.capabilities
      ? {
        tool_groups: Array.isArray(proposal.capabilities.toolGroups) ? [...proposal.capabilities.toolGroups] : [],
        extra_tools: Array.isArray(proposal.capabilities.extraTools) ? [...proposal.capabilities.extraTools] : [],
        skills: Array.isArray(proposal.capabilities.skills) ? [...proposal.capabilities.skills] : [],
        ...(proposal.capabilities.reason ? { reason: proposal.capabilities.reason } : {}),
      }
      : undefined)
    return {
      title: String(args?.title ?? '').trim() || proposal.title,
      summary: String(args?.summary ?? '').trim() || proposal.summary,
      tasks: rawTasks,
      milestones: Array.isArray(args?.milestones)
        ? args.milestones
        : (Array.isArray(proposal.milestones) ? proposal.milestones.map(m => ({ ...m })) : undefined),
      assertions: rawAssertions,
      design_options: Array.isArray(args?.design_options)
        ? args.design_options
        : (Array.isArray(proposal.designOptions) ? proposal.designOptions.map(d => ({ ...d })) : undefined),
      risks: Array.isArray(args?.risks)
        ? args.risks
        : (Array.isArray(proposal.risks) ? proposal.risks.map(r => ({ ...r })) : undefined),
      capabilities: rawCaps,
      clarifications: args?.clarifications ?? (proposal.clarifications ? { ...proposal.clarifications } : undefined),
      dry_run: args?.dry_run,
      dryRun: args?.dryRun,
    }
  }

  function preparePlanSubmissionLock(plan, agent, { allowCancelAdvisoryCritic = true } = {}) {
    if (plan && Array.isArray(plan.tasks) && Array.isArray(plan.milestones) && plan.milestones.length === 0 && plan.tasks.length > 0) {
      plan.milestones = [{ id: DEFAULT_MILESTONE_ID, title: 'Default Milestone', description: '', order: 0, status: 'active' }]
      for (const task of plan.tasks) {
        if (!task.milestoneId) task.milestoneId = DEFAULT_MILESTONE_ID
        if (!Array.isArray(task.assertionIds)) task.assertionIds = []
      }
      syncMilestoneStatuses(plan)
    }
    if (!plan || plan.phase === 'completed') throw new Error('Chưa có Mission đang mở trên phiên này.')
    if (plan.approved) throw new Error('Kế hoạch Mission đã được duyệt; hãy gọi mission_dispatch hoặc mission_validate.')
    if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause). Hãy mở lại bằng /mission resume trước.')

    const jobsList = [...(plan.jobs ?? [])]
    const researchJobs = jobsList.filter(j => j?.role === 'research')
    if (researchJobs.length > 0) {
      throw new Error('Các subagent Planning Research đang chạy nền; hãy chờ khảo sát hoàn tất trước khi kiểm định hoặc mở Thẻ Duyệt.')
    }
    const nonCriticJobs = jobsList.filter(j => j?.role !== 'planning_critic')
    if (nonCriticJobs.length > 0) {
      throw new Error('Đang có Worker/Validator chạy; không thể thay đổi kế hoạch lúc này.')
    }

    const { reviewTimeoutMs } = safeConfigSnapshot(agent)
    if (plan.inFlightReview) {
      const startedAt = Number(plan.reviewStartedAt)
      const cfgForReviewStale = safeConfigSnapshot(agent)
      const reviewGraceMs = Number.isSafeInteger(cfgForReviewStale?.disposeGraceMs) && cfgForReviewStale.disposeGraceMs > 0
        ? Math.max(REVIEW_STALE_GRACE_MS, cfgForReviewStale.disposeGraceMs)
        : REVIEW_STALE_GRACE_MS
      const stale = reviewTimeoutMs > 0 && Number.isFinite(startedAt)
        && now() - startedAt > reviewTimeoutMs + reviewGraceMs
      if (!stale) throw new Error('Đang có Thẻ Duyệt Kế Hoạch đang mở; hãy chờ người dùng phản hồi.')
      ctx.logger?.warn?.('Mission: tự động giải phóng Thẻ Duyệt Kế Hoạch treo (inFlightReview quá hạn).')
      plan.inFlightReview = false
      plan.reviewStartedAt = null
    }

    const criticJobs = jobsList.filter(j => ['planning_critic', 'planning_advisor', 'plan_advisor', 'advise'].includes(j?.role))
    if (plan.inFlightCritic || plan.inFlightAdvisor || criticJobs.length > 0) {
      const modeNow = resolvePlanAdvisorMode(safeConfigSnapshot(agent))
      if (allowCancelAdvisoryCritic && (modeNow === 'advisory' || modeNow === 'on_demand' || modeNow === 'off')) {
        try { (svc.cancelInFlightAdvisor ?? svc.cancelInFlightCritic)?.(agent, 'repropose') } catch { /* best-effort */ }
        for (const cj of criticJobs) {
          try { cj.ctrl?.abort?.() } catch { /* ignore */ }
          plan.jobs.delete(cj)
        }
        plan.inFlightCritic = false
        plan.inFlightAdvisor = false
        plan.criticStartedAt = null
      } else {
        const startedAt = Number(plan.criticStartedAt ?? criticJobs[0]?.startedAt)
        const staleMs = criticStaleThresholdMs(safeConfigSnapshot(agent))
        const stale = Number.isFinite(startedAt) && now() - startedAt > staleMs
        if (!stale) {
          throw new Error('Planning Advisory đang chạy nền; hãy chờ lượt thẩm định hoàn tất hoặc hủy bằng /mission advise cancel.')
        }
        ctx.logger?.warn?.('Mission: tự động giải phóng khóa Advisory treo (inFlightAdvisor quá hạn theo ngân sách Advisory).')
        try { (svc.cancelInFlightAdvisor ?? svc.cancelInFlightCritic)?.(agent, 'stale') } catch { /* best-effort */ }
        for (const cj of criticJobs) {
          try { cj.ctrl?.abort?.() } catch { /* ignore */ }
          plan.jobs.delete(cj)
        }
        plan.inFlightCritic = false
        plan.inFlightAdvisor = false
        plan.criticStartedAt = null
      }
    }

    const cfgStats = safeConfigSnapshot(agent)
    const stats0 = ensurePlanningStatsObj(plan)
    if (!Number.isInteger(stats0.planningStartedAtMs)) stats0.planningStartedAtMs = now()
    if (!stats0.planningStartedAt) stats0.planningStartedAt = new Date(stats0.planningStartedAtMs).toISOString()
    const computedBudgetMs = computePlanningBudgetMs(cfgStats, { deepPlanning: Boolean(plan.deepPlanning) })
    if (!Number.isInteger(stats0.planningBudgetMs) || stats0.planningBudgetMs < computedBudgetMs) {
      stats0.planningBudgetMs = computedBudgetMs
    }
    setPlanningState(plan, 'validating', { gate: 'contract', detail: 'Single-pass validation', now })
  }

  function validateProposalCandidate(plan, rawArgs, cfgForPlan, { agent = null, dryRun = false, toolLabel = 'mission_propose_plan' } = {}) {
    const title = String(rawArgs?.title ?? '').trim()
    const summary = String(rawArgs?.summary ?? '').trim()
    let coercedDesignOptions
    let designOptionsCoerceError = null
    try { coercedDesignOptions = coerceDesignOptionsInput(rawArgs?.design_options, { strict: true }) }
    catch (e) { designOptionsCoerceError = e }
    const allResult = validatePlanContractAll(
      {
        title, summary,
        tasks: rawArgs?.tasks, milestones: rawArgs?.milestones, assertions: rawArgs?.assertions,
        risks: rawArgs?.risks, capabilities: rawArgs?.capabilities, clarifications: rawArgs?.clarifications,
      },
      {
        deepPlanning: Boolean(plan.deepPlanning),
        maxTasks: cfgForPlan?.maxMissionTasks,
        maxMilestones: cfgForPlan?.maxMilestones,
        maxAssertions: cfgForPlan?.maxAssertions,
        designOptionsRaw: designOptionsCoerceError ? undefined : coercedDesignOptions,
        requireTitleSummary: true,
      },
    )
    if (designOptionsCoerceError) {
      allResult.ok = false
      allResult.errors = [{ field: 'design_options', message: designOptionsCoerceError.message }, ...(allResult.errors ?? [])]
    }
    if (!allResult.ok) {
      setPlanningState(plan, 'drafting', { reason: 'contract_validation_failed', gate: 'contract', detail: allResult.errors.map(e => e.message).join(' | ').slice(0, 800), now })
      try { persist(agent ?? agentForPersist(plan), plan) } catch { /* best-effort */ }
      if (dryRun) {
        return {
          ok: false,
          earlyResult: {
            status: 'invalid', valid: false, approved: false,
            ...(toolLabel === 'mission_critic_plan' || toolLabel === 'mission_advise_plan' ? { ready_to_propose: false } : {}),
            ready_task_ids: [],
            errors: allResult.errors, warnings: allResult.warnings ?? [],
            feedback: '',
            message: `Kế hoạch chưa hợp lệ contract (${allResult.errors.length} lỗi):\n` + allResult.errors.map((e, i) => `${i + 1}. [${e.field}] ${e.message}`).join('\n'),
          },
        }
      }
      throw new Error(
        `Kế hoạch chưa hợp lệ contract (${allResult.errors.length} lỗi trong một lượt kiểm tra):\n`
        + allResult.errors.map((e, i) => `${i + 1}. [${e.field}] ${e.message}`).join('\n')
        + `\nHãy sửa TẤT CẢ các lỗi trên rồi gọi lại ${toolLabel} (hoặc kiểm tra trước bằng dry_run: true).`,
      )
    }

    const { tasks, milestones, validationContract } = allResult.plan
    const designOptions = allResult.plan.designOptions
    const risks = allResult.plan.risks
    const requestedCaps = allResult.plan.capabilities
    const clarifications = allResult.plan.clarifications

    const capErrors = []
    const badGroups = [
      ...(requestedCaps?.toolGroups ?? []),
      ...tasks.flatMap(t => t.toolGroups ?? []),
    ].filter(isHardDeniedGroup)
    const badTools = (requestedCaps?.extraTools ?? []).filter(isHardDeniedTool)
    if (badGroups.length > 0 || badTools.length > 0) {
      const deniedList = [...new Set([...badGroups.map(g => `group:${g}`), ...badTools])]
      capErrors.push({
        field: 'capabilities',
        message: `Kế hoạch yêu cầu năng lực thuộc Hard-Denylist không bao giờ được cấp trong Mission: ${deniedList.join(', ')}.`,
      })
    }
    for (const t of tasks) {
      if (t.mode === 'readonly' && (t.toolGroups ?? []).includes('core-dev')) {
        capErrors.push({
          field: `tasks.${t.id}.tool_groups`,
          message: `Task readonly "${t.id}" không được khai báo tool_groups "core-dev".`,
        })
      }
    }
    if (capErrors.length > 0) {
      setPlanningState(plan, 'drafting', {
        reason: 'contract_validation_failed',
        gate: 'capabilities',
        detail: capErrors.map(e => e.message).join(' | ').slice(0, 800),
        now,
      })
      try { persist(agent ?? agentForPersist(plan), plan) } catch { /* best-effort */ }
      if (dryRun) {
        return {
          ok: false,
          earlyResult: {
            status: 'invalid', valid: false, approved: false,
            ...(toolLabel === 'mission_critic_plan' || toolLabel === 'mission_advise_plan' ? { ready_to_propose: false } : {}),
            ready_task_ids: [],
            errors: capErrors, warnings: [],
            feedback: '',
            message: `Kế hoạch vi phạm chính sách năng lực (${capErrors.length} lỗi):\n` + capErrors.map((e, i) => `${i + 1}. [${e.field}] ${e.message}`).join('\n'),
          },
        }
      }
      throw new Error(capErrors[0].message)
    }

    const hasUserQuestions = typeof ctx.get('userQuestions')?.ask === 'function'
    const quality = evaluatePlanQuality({
      tasks,
      milestones,
      validationContract,
      designOptions,
      risks,
      deepPlanning: Boolean(plan.deepPlanning),
      planningStats: plan.planningStats ?? null,
      clarifications,
      hasUserQuestions,
      minDescStandard: cfgForPlan?.planQualityMinDescStandard,
      minDescDeep: cfgForPlan?.planQualityMinDescDeep,
    })
    const qualityWarnings = Array.isArray(quality.warnings) ? quality.warnings : []
    const basePlanHashForCritic = computePlanHash({ objective: plan.objective, tasks, milestones, validationContract })
    const candidatePlanHash = computeCriticInputHash({
      planHash: basePlanHashForCritic, title, summary, designOptions, risks,
      capabilities: requestedCaps, clarifications,
    })
    if (!quality.ok) {
      const stats = ensurePlanningStatsObj(plan)
      if (!dryRun) {
        stats.qualityRetries = (Number.isInteger(stats.qualityRetries) ? stats.qualityRetries : 0) + 1
        if (quality.researchNudge) stats.qualityNudged = true
        if (quality.interviewNudge) stats.interviewNudged = true
      }
      setPlanningState(plan, 'drafting', {
        reason: 'contract_validation_failed',
        gate: 'quality',
        detail: quality.issues.join(' | ').slice(0, 800),
        qualityWarnings,
        now,
      })
      try { persist(agent ?? agentForPersist(plan), plan) } catch { /* best-effort */ }
      if (dryRun) {
        return {
          ok: false,
          earlyResult: {
            status: 'invalid', valid: false, approved: false,
            ...(toolLabel === 'mission_critic_plan' || toolLabel === 'mission_advise_plan' ? { ready_to_propose: false } : {}),
            ready_task_ids: [],
            errors: quality.issues.map(m => ({ field: 'quality', message: m })),
            warnings: qualityWarnings, candidatePlanHash, feedback: '',
            message: 'Kế hoạch chưa đạt Plan Quality Gate:\n' + quality.issues.map((line, i) => `${i + 1}. ${line}`).join('\n'),
          },
        }
      }
      throw new Error(
        `Kế hoạch chưa đạt chuẩn chất lượng trước khi thẩm định/mở Thẻ Duyệt Kế Hoạch:\n`
        + quality.issues.map((line, i) => `${i + 1}. ${line}`).join('\n')
        + `\nHãy bổ sung đầy đủ rồi gọi lại \`${toolLabel}\`.`,
      )
    }

    const criticMode = resolvePlanAdvisorMode(cfgForPlan)
    const blockingLoops = effectiveBlockingCriticRounds({
      planCriticMode: criticMode,
      maxPlanCriticRounds: resolveMaxPlanAdvisorRounds(cfgForPlan),
    })
    const worktreeTasks = tasks.filter(t => t.mode === 'worktree')
    const meetsCriticThreshold = Boolean(plan.deepPlanning && (worktreeTasks.length >= 1 || tasks.length >= 3))

    return {
      ok: true,
      title,
      summary,
      tasks,
      milestones,
      validationContract,
      designOptions,
      risks,
      requestedCaps,
      clarifications,
      qualityWarnings,
      basePlanHashForCritic,
      candidatePlanHash,
      criticMode,
      blockingLoops,
      meetsCriticThreshold,
    }
  }

  function agentForPersist(plan) {
    return typeof svc.isCurrentPlan === 'function'
      ? { session: { id: plan.sessionId } }
      : null
  }

  function settleCriticOutcome(agent, plan, sessionId, rawCritic, candidatePlanHash, stats, {
    isAdvisory = false,
    expectedGen = plan.generation,
    expectedEpoch = plan.epoch,
    advisorySignal = null,
    reportName = null,
  } = {}) {
    if (isAdvisory) {
      const closedNow = typeof isClosed === 'function' ? isClosed() : false
      const currentOk = typeof isCurrentPlan === 'function' ? isCurrentPlan(agent, plan) : true
      if (closedNow || !rootIsLive(agent) || !currentOk
        || plan.approved || plan.phase !== 'planning'
        || plan.generation !== expectedGen || plan.epoch !== expectedEpoch
        || advisorySignal?.aborted
        || plan.pendingReview?.status === 'approved'
        || plan.pendingReview?.candidatePlanHash !== candidatePlanHash) {
        return null
      }
    }
    const normalizedCritic = normalizeCriticOutcome(rawCritic, candidatePlanHash, now)
    if (!normalizedCritic || normalizedCritic.verdict === 'SKIPPED') return null
    if (reportName && !normalizedCritic.reportName) normalizedCritic.reportName = reportName
    if (typeof svc.recordAdvisoryOutcome === 'function') {
      svc.recordAdvisoryOutcome(agent, plan, normalizedCritic, {
        candidatePlanHash,
        reportName,
        incrementLoop: false,
        persistResult: false,
      })
    } else {
      stats.criticRuns = (Number.isInteger(stats.criticRuns) ? stats.criticRuns : 0) + 1
      stats.advisorRuns = Math.max(Number.isInteger(stats.advisorRuns) ? stats.advisorRuns : 0, stats.criticRuns)
      stats.lastCritic = normalizedCritic
      stats.lastAdvisory = normalizedCritic
      plan.advisory = normalizedCritic
      if (isPlainObject(plan.pendingReview) && plan.pendingReview.candidatePlanHash === candidatePlanHash) {
        plan.pendingReview = {
          ...plan.pendingReview,
          advisoryCritic: normalizedCritic,
          advisory: normalizedCritic,
          updatedAt: new Date(now()).toISOString(),
        }
      }
    }
    const artifacts = artifactsFor(sessionId)
    if (artifacts && typeof artifacts.appendPlanCritic === 'function') {
      const artName = artifacts.appendPlanCritic({ objective: plan.objective, ...normalizedCritic, at: now() })
      if (artName) {
        if (!plan.artifactsDir && artifacts.dir) plan.artifactsDir = artifacts.dir
        stats.researchArtifact = artName
      }
    }
    try { persist(agent, plan) } catch { /* best-effort */ }
    return normalizedCritic
  }

  function launchCriticJob({
    agent,
    plan,
    sessionId,
    startGen,
    startEpoch,
    candidatePlan,
    candidatePlanHash,
    blockingLoops,
    roundNumber,
    stats,
    notifyLeadOnSettle = false,
    singlePassAdvisory = false,
    lenses = null,
    onAdvisorySettled = null,
  }) {
    const criticStartedAt = now()
    const cfgSnap = safeConfigSnapshot(agent)
    const runId = `pc-${token()}`
    const initialChildId = randomUUID()
    const subagentName = makeSubagentName('validator', 'plan-advisor')
    const criticCtrl = new AbortController()
    const configuredTimeoutMs = cfgSnap?.advisorTimeoutMs ?? cfgSnap?.planCriticTimeoutMs
    const criticJob = {
      runId,
      childId: initialChildId,
      sessionId,
      name: subagentName,
      role: 'planning_critic',
      mode: 'readonly',
      taskId: null,
      milestoneId: null,
      route: null,
      cwd: cwdOf(agent),
      startedAt: criticStartedAt,
      deadlineMs: Number.isSafeInteger(configuredTimeoutMs) && configuredTimeoutMs > 0
        ? configuredTimeoutMs
        : DEFAULT_ADVISOR_TIMEOUT_MS,
      state: 'running',
      stopping: null,
      ctrl: criticCtrl,
      extraAllowedTools: [],
    }

    plan.jobs.add(criticJob)
    plan.inFlightCritic = true
    plan.inFlightAdvisor = true
    plan.criticStartedAt = criticStartedAt
    if (notifyLeadOnSettle) {
      if (isPlainObject(plan.pendingReview) && plan.pendingReview.candidatePlanHash === candidatePlanHash) {
        plan.pendingReview = {
          ...plan.pendingReview,
          status: 'critiquing',
          criticBypassedByLoopCap: false,
          advisorBypassedByLoopCap: false,
          updatedAt: new Date(criticStartedAt).toISOString(),
        }
      }
      setPlanningState(plan, 'critiquing', {
        gate: singlePassAdvisory ? 'advisory' : 'critic',
        detail: singlePassAdvisory
          ? `Planning Advisory 1-pass running (@${subagentName})`
          : `Plan Critic round ${roundNumber}${blockingLoops > 0 ? `/${blockingLoops}` : ''} running (@${subagentName})`,
        now,
      })
      if (isCurrentPlan(agent, plan)) syncGoalDisarm(agent, plan)
      try { persist(agent, plan) } catch { /* best-effort */ }
    }

    const trackerFn = svc.trackAdvisoryJob ?? svc.trackAdvisoryCritic
    const hasInFlightFn = svc.hasInFlightAdvisor ?? svc.hasInFlightCritic
    const advisorRunner = svc.runPlanAdvisor ?? svc.runPlanCritic
    const useTracked = typeof trackerFn === 'function'
    const combinedCtrl = new AbortController()
    const forwardAbort = () => {
      if (!combinedCtrl.signal.aborted) {
        try { combinedCtrl.abort() } catch { /* ignore */ }
      }
    }
    criticCtrl.signal.addEventListener('abort', forwardAbort, { once: true })
    let trackedSignal = null

    const criticPromise = Promise.resolve()
      .then(() => {
        if (trackedSignal) {
          if (trackedSignal.aborted) forwardAbort()
          else trackedSignal.addEventListener('abort', forwardAbort, { once: true })
        }
        if (combinedCtrl.signal.aborted) {
          return {
            ok: false,
            verdict: 'ERROR',
            summary: '',
            verifiedPaths: [],
            criticalFindings: [],
            warnings: [],
            openQuestions: [],
            childId: criticJob.childId,
            modelLabel: criticJob.route ? poolTierModel(criticJob.route) : null,
            error: 'Planning Advisory bị hủy (aborted).',
            at: new Date(now()).toISOString(),
          }
        }
        return advisorRunner(agent, candidatePlan, combinedCtrl.signal, {
          sharedJob: criticJob,
          lenses: lenses ?? candidatePlan?.lenses ?? cfgSnap?.advisorLenses ?? null,
          mode: singlePassAdvisory ? 'advisory' : 'blocking',
        })
      })
      .catch(error => ({
        ok: false,
        verdict: 'ERROR',
        summary: '',
        verifiedPaths: [],
        criticalFindings: [],
        warnings: [],
        openQuestions: [],
        childId: criticJob.childId ?? null,
        modelLabel: criticJob.route ? poolTierModel(criticJob.route) : null,
        error: error?.message || String(error),
        at: new Date(now()).toISOString(),
      }))
      .then(rawCritic => {
        const finishedAt = now()
        plan.jobs.delete(criticJob)
        const addedElapsed = Math.max(0, finishedAt - criticStartedAt)
        stats.criticElapsedMs = (Number.isInteger(stats.criticElapsedMs) ? stats.criticElapsedMs : 0) + addedElapsed
        stats.advisorElapsedMs = (Number.isInteger(stats.advisorElapsedMs) ? stats.advisorElapsedMs : 0) + addedElapsed
        const externallyAborted = criticCtrl.signal.aborted || Boolean(trackedSignal?.aborted)
        const closedNow = typeof isClosed === 'function' ? isClosed() : false
        const currentOk = typeof isCurrentPlan === 'function' ? isCurrentPlan(agent, plan) : true
        const staleOrChanged = externallyAborted
          || closedNow
          || !rootIsLive(agent)
          || !currentOk
          || plan.approved
          || plan.phase !== 'planning'
          || plan.generation !== startGen
          || plan.epoch !== startEpoch
          || plan.paused

        const verdictNorm = normalizeCriticOutcome(rawCritic, candidatePlanHash, now)
        const resolvedVerdict = verdictNorm?.verdict ?? (externallyAborted ? 'ABORTED' : 'ERROR')
        const resolvedModel = verdictNorm?.modelLabel ?? (criticJob.route ? poolTierModel(criticJob.route) : null)

        let reportName = null
        try {
          const artifacts = artifactsFor(sessionId)
          if (artifacts && typeof artifacts.writeCriticReport === 'function') {
            reportName = artifacts.writeCriticReport({
              runId: criticJob.runId,
              round: roundNumber,
              verdict: resolvedVerdict,
              model: resolvedModel,
              planHash: candidatePlanHash,
              summary: verdictNorm?.summary || rawCritic?.summary || '',
              verifiedPaths: verdictNorm?.verifiedPaths ?? [],
              criticalFindings: verdictNorm?.criticalFindings ?? [],
              warnings: verdictNorm?.warnings ?? [],
              openQuestions: verdictNorm?.openQuestions ?? [],
              error: verdictNorm?.error || rawCritic?.error || null,
            })
            if (reportName && !plan.artifactsDir && artifacts.dir) plan.artifactsDir = artifacts.dir
          }
        } catch { /* best-effort report */ }

        try {
          if (typeof svc.recordRecentJob === 'function') {
            svc.recordRecentJob(plan, criticJob, {
              status: externallyAborted ? 'aborted' : (resolvedVerdict === 'ERROR' ? 'error' : 'completed'),
              stopReason: externallyAborted ? 'aborted' : (resolvedVerdict === 'ERROR' ? 'error' : 'completed'),
              verdict: resolvedVerdict,
              summary: clipText(verdictNorm?.summary || verdictNorm?.error || rawCritic?.error || resolvedVerdict, 260),
              reportName,
              finishedAt,
            })
          }
        } catch { /* best-effort recent job */ }

        if (staleOrChanged) {
          if (!useTracked || !hasInFlightFn?.(agent)) {
            plan.inFlightCritic = false
            plan.inFlightAdvisor = false
            plan.criticStartedAt = null
          }
          try { persist(agent, plan) } catch { /* best-effort */ }
          return null
        }

        const settled = settleCriticOutcome(agent, plan, sessionId, rawCritic, candidatePlanHash, stats, {
          isAdvisory: !notifyLeadOnSettle,
          expectedGen: startGen,
          expectedEpoch: startEpoch,
          advisorySignal: combinedCtrl.signal,
          reportName,
        })

        if (!notifyLeadOnSettle) {
          if (settled && typeof onAdvisorySettled === 'function') onAdvisorySettled(settled)
          if (!useTracked) {
            plan.inFlightCritic = false
            plan.inFlightAdvisor = false
            plan.criticStartedAt = null
          }
          try { persist(agent, plan) } catch { /* best-effort */ }
          return settled
        }

        const activePending = isPlainObject(plan.pendingReview) && plan.pendingReview.candidatePlanHash === candidatePlanHash
        if (!settled || settled.verdict === 'ERROR' || settled.verdict === 'SKIPPED') {
          const errText = clipText(String(settled?.error || rawCritic?.error || 'Planning Advisory error/timeout'), 500)
          const isTimeout = /timeout|quá hạn|vượt quá thời gian/i.test(errText)
          if (singlePassAdvisory) {
            // ADR-0014 §6 Stage 1: pre-card `advisory` mode is 1-pass and FAILS OPEN on error/timeout.
            if (!settled) {
              settleCriticOutcome(agent, plan, sessionId, {
                ok: false,
                verdict: 'ERROR',
                summary: '',
                error: errText,
                childId: criticJob.childId ?? null,
                modelLabel: resolvedModel,
              }, candidatePlanHash, stats, { reportName })
            }
            if (activePending) {
              plan.pendingReview = {
                ...plan.pendingReview,
                status: 'advisor_error',
                criticBypassedByLoopCap: false,
                advisorBypassedByLoopCap: false,
                updatedAt: new Date(finishedAt).toISOString(),
              }
            }
            setPlanningState(plan, 'drafting', {
              gate: 'advisory',
              detail: `Advisory 1-pass encountered error/timeout (fail-open): ${errText}`,
              now,
              lastCriticVerdict: 'ERROR',
            })
            plan.inFlightCritic = false
            plan.inFlightAdvisor = false
            plan.criticStartedAt = null
            try { persist(agent, plan) } catch { /* best-effort */ }
            svc.enqueueLeadWake?.(agent, plan, {
              role: 'planning_critic',
              name: criticJob.name,
              round: roundNumber,
              maxRounds: 1,
              advisoryOnly: true,
              verdict: 'ERROR',
              model: resolvedModel,
              reportName,
              error: errText,
              summary: settled?.summary || '',
              criticalFindings: settled?.criticalFindings ?? [],
              warnings: settled?.warnings ?? [],
              openQuestions: settled?.openQuestions ?? [],
              bypassedByLoopCap: false,
            }, { immediate: true })
            return settled
          }
          if (activePending) {
            plan.pendingReview = {
              ...plan.pendingReview,
              status: 'critic_error',
              criticBypassedByLoopCap: false,
              advisorBypassedByLoopCap: false,
              updatedAt: new Date(finishedAt).toISOString(),
            }
          }
          setPlanningState(plan, 'stalled', {
            reason: isTimeout ? 'critic_timeout' : 'critic_error',
            gate: 'critic',
            detail: errText,
            now,
            lastCriticVerdict: 'ERROR',
          })
          plan.inFlightCritic = false
          plan.inFlightAdvisor = false
          plan.criticStartedAt = null
          if (isCurrentPlan(agent, plan)) syncGoalDisarm(agent, plan)
          try { persist(agent, plan) } catch { /* best-effort */ }
          svc.enqueueLeadWake?.(agent, plan, {
            role: 'planning_critic',
            name: criticJob.name,
            round: roundNumber,
            maxRounds: blockingLoops,
            verdict: 'ERROR',
            model: resolvedModel,
            reportName,
            error: errText,
            summary: settled?.summary || '',
            criticalFindings: settled?.criticalFindings ?? [],
            warnings: settled?.warnings ?? [],
            openQuestions: settled?.openQuestions ?? [],
            bypassedByLoopCap: false,
          }, { immediate: true })
          return settled
        }

        let bypassedByLoopCap = false
        if (singlePassAdvisory) {
          // ADR-0014 §6 Stage 1: pre-card `advisory` never forces REVISE loop; opens card cleanly.
          if (activePending) {
            plan.pendingReview = {
              ...plan.pendingReview,
              status: 'critic_ready',
              criticBypassedByLoopCap: false,
              advisorBypassedByLoopCap: false,
              updatedAt: new Date(finishedAt).toISOString(),
            }
          }
          setPlanningState(plan, 'drafting', {
            gate: 'advisory',
            detail: `Advisory 1-pass ${settled.verdict}; ready for mission_propose_plan`,
            now,
            lastCriticVerdict: settled.verdict,
          })
        } else if (settled.verdict === 'REVISE') {
          const hasCritical = Array.isArray(settled.criticalFindings) && settled.criticalFindings.length > 0
          const loopsUsed = Math.max(
            Number.isInteger(stats.advisorLoopsUsed) ? stats.advisorLoopsUsed : 0,
            Number.isInteger(stats.criticLoopsUsed) ? stats.criticLoopsUsed : 0,
          )
          if (hasCritical && loopsUsed < blockingLoops) {
            stats.criticLoopsUsed = loopsUsed + 1
            stats.advisorLoopsUsed = loopsUsed + 1
            if (activePending) {
              plan.pendingReview = {
                ...plan.pendingReview,
                status: 'critic_revise',
                criticBypassedByLoopCap: false,
                advisorBypassedByLoopCap: false,
                updatedAt: new Date(finishedAt).toISOString(),
              }
            }
            setPlanningState(plan, 'drafting', {
              reason: 'critic_revise',
              gate: 'critic',
              detail: settled.summary || 'Critic requested revision',
              now,
              lastCriticVerdict: 'REVISE',
            })
          } else {
            bypassedByLoopCap = true
            if (activePending) {
              plan.pendingReview = {
                ...plan.pendingReview,
                status: 'critic_loop_cap',
                criticBypassedByLoopCap: true,
                advisorBypassedByLoopCap: true,
                updatedAt: new Date(finishedAt).toISOString(),
              }
            }
            setPlanningState(plan, 'drafting', {
              reason: 'critic_loop_cap',
              gate: 'critic',
              detail: settled.summary || 'Critic loop cap reached; user decision required on Review Card',
              now,
              lastCriticVerdict: 'REVISE',
            })
          }
        } else {
          if (activePending) {
            plan.pendingReview = {
              ...plan.pendingReview,
              status: 'critic_ready',
              criticBypassedByLoopCap: false,
              advisorBypassedByLoopCap: false,
              updatedAt: new Date(finishedAt).toISOString(),
            }
          }
          setPlanningState(plan, 'drafting', {
            gate: 'critic',
            detail: `Critic ${settled.verdict}; ready for mission_propose_plan`,
            now,
            lastCriticVerdict: settled.verdict,
          })
        }

        plan.inFlightCritic = false
        plan.inFlightAdvisor = false
        plan.criticStartedAt = null
        try { persist(agent, plan) } catch { /* best-effort */ }
        svc.enqueueLeadWake?.(agent, plan, {
          role: 'planning_critic',
          name: criticJob.name,
          round: roundNumber,
          maxRounds: singlePassAdvisory ? 1 : blockingLoops,
          ...(singlePassAdvisory ? { advisoryOnly: true } : {}),
          verdict: settled.verdict,
          model: resolvedModel,
          reportName,
          summary: settled.summary,
          criticalFindings: settled.criticalFindings,
          warnings: settled.warnings,
          openQuestions: settled.openQuestions,
          ...(Array.isArray(settled.gaps) ? { gaps: settled.gaps } : {}),
          ...(Array.isArray(settled.risks) ? { risks: settled.risks } : {}),
          ...(Array.isArray(settled.recommendations) ? { recommendations: settled.recommendations } : {}),
          bypassedByLoopCap,
        }, { immediate: true })
        return settled
      })

    if (useTracked) {
      trackedSignal = trackerFn(agent, plan, criticPromise, candidatePlanHash) ?? null
    }
    criticPromise.catch(() => {})
    return { criticJob, criticPromise }
  }

  async function advisePlan(agent, args, _exec) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được gửi kế hoạch cho Planning Advisory thẩm định.')
    const sessionId = agent.session.id
    let plan
    let startEpoch
    let startGen

    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      preparePlanSubmissionLock(plan, agent, { allowCancelAdvisoryCritic: true })
      plan.pendingAskInFlight = false
      startEpoch = plan.epoch
      startGen = plan.generation
    })

    let settledNormally = false
    try {
      const cfgForPlan = safeConfigSnapshot(agent)
      const dryRun = args?.dry_run === true || args?.dryRun === true
      const effectiveArgs = hydrateProposalInput(plan, args)
      const validated = validateProposalCandidate(plan, effectiveArgs, cfgForPlan, {
        agent,
        dryRun,
        toolLabel: 'mission_advise_plan',
      })
      if (!validated.ok) {
        settledNormally = true
        return validated.earlyResult
      }
      const {
        title, summary, tasks, milestones, validationContract,
        designOptions, risks, requestedCaps, clarifications,
        qualityWarnings, basePlanHashForCritic, candidatePlanHash, criticMode, blockingLoops, meetsCriticThreshold,
      } = validated

      if (dryRun) {
        setPlanningState(plan, 'drafting', {
          gate: 'dry_run',
          detail: 'Valid dry-run in mission_advise_plan',
          qualityWarnings,
          now,
        })
        try { persist(agent, plan) } catch { /* best-effort */ }
        settledNormally = true
        return {
          status: 'valid',
          valid: true,
          ready_to_propose: false,
          candidatePlanHash,
          errors: [],
          warnings: qualityWarnings,
          message: 'Kế hoạch hợp lệ contract & đạt Plan Quality Gate (dry-run: chưa khởi chạy Planning Advisory).',
        }
      }

      const existingPending = isPlainObject(plan.pendingReview) ? plan.pendingReview : null
      const sameHash = Boolean(existingPending && existingPending.candidatePlanHash === candidatePlanHash)
      plan.pendingReview = {
        candidatePlanHash,
        proposal: {
          title,
          summary,
          basePlanHash: basePlanHashForCritic,
          tasks,
          milestones,
          validationContract,
          designOptions,
          risks,
          capabilities: requestedCaps,
          clarifications,
        },
        createdAt: sameHash && typeof existingPending.createdAt === 'string'
          ? existingPending.createdAt
          : new Date(now()).toISOString(),
        updatedAt: new Date(now()).toISOString(),
        status: 'resumable',
        criticBypassedByLoopCap: sameHash ? Boolean(existingPending.criticBypassedByLoopCap) : false,
        advisorBypassedByLoopCap: sameHash ? Boolean(existingPending.advisorBypassedByLoopCap ?? existingPending.criticBypassedByLoopCap) : false,
        ...(sameHash && isPlainObject(existingPending.advisoryCritic) ? { advisoryCritic: existingPending.advisoryCritic } : {}),
        ...(sameHash && isPlainObject(existingPending.advisory) ? { advisory: existingPending.advisory } : {}),
      }

      const stats = ensurePlanningStatsObj(plan)
      const advisorRunner = svc.runPlanAdvisor ?? svc.runPlanCritic
      const hasRunner = typeof advisorRunner === 'function'
      const needsBlockingCritic = criticMode === 'blocking' && blockingLoops > 0 && meetsCriticThreshold && hasRunner
      const needsAdvisoryPass = criticMode === 'advisory' && meetsCriticThreshold && hasRunner
      if (!needsBlockingCritic && !needsAdvisoryPass) {
        setPlanningState(plan, 'drafting', {
          gate: 'critic',
          detail: `Advisory not required (mode=${criticMode}, threshold=${meetsCriticThreshold})`,
          qualityWarnings,
          now,
        })
        try { persist(agent, plan) } catch { /* best-effort */ }
        settledNormally = true
        return {
          status: 'not_required',
          ready_to_propose: true,
          candidatePlanHash,
          warnings: qualityWarnings,
          message: `Bản nháp đã lưu (` + `candidatePlanHash=${candidatePlanHash.slice(0, 12)}` + `) và không bắt buộc Planning Advisory trước thẻ (mode=${criticMode}, deep=${Boolean(plan.deepPlanning)}). Hãy gọi \`mission_propose_plan({ use_verified_draft: true })\` để mở Thẻ Duyệt.`,
        }
      }

      const prevCritic = stats.lastAdvisory ?? stats.lastCritic
      if (needsAdvisoryPass) {
        if (prevCritic && prevCritic.planHash === candidatePlanHash && typeof prevCritic.verdict === 'string' && prevCritic.verdict !== 'SKIPPED') {
          const isErr = prevCritic.verdict === 'ERROR'
          plan.pendingReview = {
            ...plan.pendingReview,
            status: isErr ? 'advisor_error' : 'critic_ready',
            criticBypassedByLoopCap: false,
            advisorBypassedByLoopCap: false,
            advisoryCritic: prevCritic,
            advisory: prevCritic,
            updatedAt: new Date(now()).toISOString(),
          }
          setPlanningState(plan, 'drafting', {
            gate: 'advisory',
            detail: isErr ? 'Cached Advisory ERROR (fail-open)' : `Cached Advisory ${prevCritic.verdict}`,
            qualityWarnings,
            now,
            lastCriticVerdict: prevCritic.verdict,
          })
          try { persist(agent, plan) } catch { /* best-effort */ }
          settledNormally = true
          return {
            status: isErr ? 'cached_advisory_error' : 'cached_approved',
            ready_to_propose: true,
            candidatePlanHash,
            verdict: prevCritic.verdict,
            warnings: qualityWarnings,
            message: isErr
              ? 'Lượt Planning Advisory trước đó gặp lỗi/quá hạn (chế độ advisory không chặn). Hãy gọi `mission_propose_plan({ use_verified_draft: true })` để mở Thẻ Duyệt.'
              : `Bản kế hoạch đã qua Planning Advisory 1 lượt (${prevCritic.verdict}). Hãy gọi \`mission_propose_plan({ use_verified_draft: true })\` ngay để mở Thẻ Duyệt.`,
          }
        }
        const candidatePlan = {
          title, objective: plan.objective, summary, tasks, milestones, validationContract,
          designOptions, risks, capabilities: requestedCaps, clarifications,
          sizingWarnings: qualityWarnings,
          lenses: args?.lenses ?? cfgForPlan?.advisorLenses ?? null,
          planHash: candidatePlanHash, deepPlanning: Boolean(plan.deepPlanning),
          artifactsDir: artifactsFor(sessionId)?.dir ?? plan.artifactsDir ?? null,
          researchArtifact: stats.researchArtifact ?? null,
        }
        const { criticJob } = launchCriticJob({
          agent,
          plan,
          sessionId,
          startGen,
          startEpoch,
          candidatePlan,
          candidatePlanHash,
          blockingLoops: 0,
          roundNumber: 1,
          stats,
          notifyLeadOnSettle: true,
          singlePassAdvisory: true,
          lenses: args?.lenses ?? null,
        })
        settledNormally = true
        return {
          status: 'critic_started',
          advisor_status: 'advisor_started',
          ready_to_propose: false,
          candidatePlanHash,
          warnings: qualityWarnings,
          started: {
            child_id: criticJob.childId,
            run_id: criticJob.runId,
            name: criticJob.name,
            round: 1,
            max_rounds: 1,
            mode: 'advisory',
          },
          message: `Đã khởi chạy subagent Planning Advisory @${criticJob.name} chạy nền (1 lượt pre-card, chế độ \`advisory\`). `
            + 'Hãy kết thúc lượt ngay để hệ thống tự đánh thức bạn với đánh giá đầy đủ rồi gọi `mission_propose_plan({ use_verified_draft: true })`.',
        }
      }

      if (prevCritic && prevCritic.planHash === candidatePlanHash
        && typeof prevCritic.verdict === 'string' && prevCritic.verdict !== 'ERROR' && prevCritic.verdict !== 'SKIPPED') {
        const hasCritical = Array.isArray(prevCritic.criticalFindings) && prevCritic.criticalFindings.length > 0
        const loopsUsed = Math.max(
          Number.isInteger(stats.advisorLoopsUsed) ? stats.advisorLoopsUsed : 0,
          Number.isInteger(stats.criticLoopsUsed) ? stats.criticLoopsUsed : 0,
        )
        const bypassed = prevCritic.verdict === 'REVISE' && (!hasCritical || loopsUsed >= blockingLoops || Boolean(plan.pendingReview.criticBypassedByLoopCap || plan.pendingReview.advisorBypassedByLoopCap))
        if (prevCritic.verdict !== 'REVISE' || bypassed) {
          plan.pendingReview = {
            ...plan.pendingReview,
            status: bypassed ? 'critic_loop_cap' : 'critic_ready',
            criticBypassedByLoopCap: bypassed,
            advisorBypassedByLoopCap: bypassed,
            advisoryCritic: prevCritic,
            advisory: prevCritic,
            updatedAt: new Date(now()).toISOString(),
          }
          setPlanningState(plan, 'drafting', {
            gate: 'critic',
            detail: bypassed ? 'Cached Critic loop-cap REVISE' : `Cached Critic ${prevCritic.verdict}`,
            qualityWarnings,
            now,
            lastCriticVerdict: prevCritic.verdict,
          })
          try { persist(agent, plan) } catch { /* best-effort */ }
          settledNormally = true
          return {
            status: bypassed ? 'cached_loop_cap' : 'cached_approved',
            ready_to_propose: true,
            candidatePlanHash,
            verdict: prevCritic.verdict,
            warnings: qualityWarnings,
            message: bypassed
              ? `Bản kế hoạch này đã qua trần ${blockingLoops} vòng phản biện (${prevCritic.verdict}). Hãy gọi \`mission_propose_plan({ use_verified_draft: true })\` để mở Thẻ Duyệt kèm cảnh báo đỏ cho người dùng tự quyết.`
              : `Bản kế hoạch này đã được Planning Advisory thẩm định (${prevCritic.verdict}). Hãy gọi \`mission_propose_plan({ use_verified_draft: true })\` ngay để mở Thẻ Duyệt.`,
          }
        }
      }

      const loopsUsed = Math.max(
        Number.isInteger(stats.advisorLoopsUsed) ? stats.advisorLoopsUsed : 0,
        Number.isInteger(stats.criticLoopsUsed) ? stats.criticLoopsUsed : 0,
      )
      const roundNumber = Math.min(blockingLoops, loopsUsed + 1)
      const candidatePlan = {
        title, objective: plan.objective, summary, tasks, milestones, validationContract,
        designOptions, risks, capabilities: requestedCaps, clarifications,
        sizingWarnings: qualityWarnings,
        lenses: args?.lenses ?? cfgForPlan?.advisorLenses ?? null,
        planHash: candidatePlanHash, deepPlanning: Boolean(plan.deepPlanning),
        artifactsDir: artifactsFor(sessionId)?.dir ?? plan.artifactsDir ?? null,
        researchArtifact: stats.researchArtifact ?? null,
      }
      const { criticJob } = launchCriticJob({
        agent,
        plan,
        sessionId,
        startGen,
        startEpoch,
        candidatePlan,
        candidatePlanHash,
        blockingLoops,
        roundNumber,
        stats,
        notifyLeadOnSettle: true,
        singlePassAdvisory: false,
        lenses: args?.lenses ?? null,
      })

      settledNormally = true
      return {
        status: 'critic_started',
        advisor_status: 'advisor_started',
        ready_to_propose: false,
        candidatePlanHash,
        warnings: qualityWarnings,
        started: {
          child_id: criticJob.childId,
          run_id: criticJob.runId,
          name: criticJob.name,
          round: roundNumber,
          max_rounds: blockingLoops,
          mode: 'blocking',
        },
        message: `Đã khởi chạy subagent Planning Advisory @${criticJob.name} chạy nền (vòng ${roundNumber}/${blockingLoops}). `
          + 'Hãy kết thúc lượt ngay để hệ thống tự đánh thức bạn kèm biên bản phản biện khi Advisory hoàn tất — không tự ý mở Thẻ Duyệt trước khi nhận kết quả.',
      }
    } finally {
      if (plan && !settledNormally && plan.phase === 'planning' && !plan.approved && plan.planningState === 'validating') {
        setPlanningState(plan, 'drafting', {
          reason: plan.planningBlockedReason ?? 'validation_error',
          gate: 'contract',
          detail: 'mission_advise_plan validation interrupted',
          now,
        })
        try { persist(agent, plan) } catch { /* best-effort */ }
      }
    }
  }

  async function proposePlan(agent, args, exec) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được đề xuất kế hoạch Mission.')
    const sessionId = agent.session.id
    const { reviewTimeoutMs } = safeConfigSnapshot(agent)
    let plan
    let startEpoch
    let startGen

    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      const modeAtEntry = resolvePlanAdvisorMode(safeConfigSnapshot(agent))
      preparePlanSubmissionLock(plan, agent, {
        allowCancelAdvisoryCritic: modeAtEntry === 'on_demand' || modeAtEntry === 'off',
      })
      // Pre-card phase: do NOT set `inFlightReview` yet — it is set when the
      // human Review Card actually opens (see below).
      plan.pendingAskInFlight = false
      plan.proposeStartedAt = now()
      startEpoch = plan.epoch
      startGen = plan.generation
    })

    let settledNormally = false
    try {
      const cfgForPlan = safeConfigSnapshot(agent)
      const dryRun = args?.dry_run === true || args?.dryRun === true
      const effectiveArgs = hydrateProposalInput(plan, args)
      const validated = validateProposalCandidate(plan, effectiveArgs, cfgForPlan, {
        agent,
        dryRun,
        toolLabel: 'mission_propose_plan',
      })
      if (!validated.ok) {
        settledNormally = true
        return validated.earlyResult
      }
      const {
        title, summary, tasks, milestones, validationContract,
        designOptions, risks, requestedCaps, clarifications,
        qualityWarnings, basePlanHashForCritic, candidatePlanHash, criticMode, blockingLoops, meetsCriticThreshold,
      } = validated

      if (dryRun) {
        setPlanningState(plan, 'drafting', { gate: 'dry_run', detail: 'Valid dry-run; no card opened', qualityWarnings, now })
        try { persist(agent, plan) } catch { /* best-effort */ }
        settledNormally = true
        return {
          status: 'valid', valid: true, approved: false, ready_task_ids: [],
          errors: [], warnings: qualityWarnings, candidatePlanHash,
          feedback: '', message: 'Kế hoạch hợp lệ contract & đạt Plan Quality Gate (dry-run: chưa mở Thẻ Duyệt, chưa chạy Planning Advisory).',
        }
      }

      const priorPending = isPlainObject(plan.pendingReview) ? plan.pendingReview : null
      const resumeSameHash = Boolean(priorPending && priorPending.candidatePlanHash === candidatePlanHash)
      let criticResult = null
      let criticBypassedByLoopCap = false
      const advisorRunner = svc.runPlanAdvisor ?? svc.runPlanCritic
      const hasAdvisoryRunner = typeof advisorRunner === 'function'

      if (criticMode === 'blocking' && blockingLoops > 0 && meetsCriticThreshold && hasAdvisoryRunner) {
        const stats = ensurePlanningStatsObj(plan)
        const prevCritic = stats.lastAdvisory ?? stats.lastCritic
        if (!prevCritic || prevCritic.planHash !== candidatePlanHash || prevCritic.verdict === 'SKIPPED') {
          setPlanningState(plan, 'drafting', {
            reason: 'critic_required',
            gate: 'critic',
            detail: 'Blocking Planning Advisory has not settled for this candidatePlanHash',
            qualityWarnings,
            now,
          })
          try { persist(agent, plan) } catch { /* best-effort */ }
          throw new Error(
            'Ở chế độ Deep Planning + blocking, bắt buộc chạy Adversarial Plan Critic (Planning Advisory) trên đúng bản kế hoạch hiện tại trước khi mở Thẻ Duyệt. '
            + 'Hãy gọi `mission_advise_plan` (hoặc `mission_critic_plan`) trước, kết thúc lượt để chờ hoàn tất, rồi mới gọi `mission_propose_plan({ use_verified_draft: true })`.',
          )
        }
        if (prevCritic.verdict === 'ERROR') {
          const errText = clipText(String(prevCritic.error || 'Planning Advisory error/timeout'), 500)
          const isTimeout = /timeout|quá hạn|vượt quá thời gian/i.test(errText)
          setPlanningState(plan, 'stalled', {
            reason: isTimeout ? 'critic_timeout' : 'critic_error',
            gate: 'critic',
            detail: errText,
            qualityWarnings,
            now,
            lastCriticVerdict: 'ERROR',
          })
          try { persist(agent, plan) } catch { /* best-effort */ }
          exec?.concludeTurn?.()
          if (isCurrentPlan(agent, plan)) syncGoalDisarm(agent, plan)
          const stopMsg = [
            `Plan Critic gặp lỗi${isTimeout ? ' (quá thời gian)' : ''} ở chế độ \`blocking\`: ${errText}.`,
            'Kế hoạch CHƯA hoàn thiện nên hệ thống TẠM DỪNG và KHÔNG mở Thẻ Duyệt Kế Hoạch.',
            'Hãy báo rõ nguyên nhân cho người dùng và DỪNG LẠI (không bỏ qua bước thẩm định). Người dùng có thể kiểm tra `/mission models`, tăng `advisorTimeoutMs` (`planCriticTimeoutMs`) trong mục Advanced của plugin, hoặc thử đề xuất lại sau khi khắc phục.',
          ].join(' ')
          settledNormally = true
          return {
            status: 'critic_error',
            approved: false,
            ready_task_ids: [],
            feedback: stopMsg,
            message: stopMsg,
          }
        }
        criticResult = prevCritic
        if (criticResult.verdict === 'REVISE') {
          const hasCritical = Array.isArray(criticResult.criticalFindings) && criticResult.criticalFindings.length > 0
          const loopsUsed = Math.max(
            Number.isInteger(stats.advisorLoopsUsed) ? stats.advisorLoopsUsed : 0,
            Number.isInteger(stats.criticLoopsUsed) ? stats.criticLoopsUsed : 0,
          )
          const alreadyBypassed = Boolean(
            priorPending?.candidatePlanHash === candidatePlanHash
            && (priorPending?.criticBypassedByLoopCap === true || priorPending?.advisorBypassedByLoopCap === true),
          )
          if (hasCritical && !alreadyBypassed && loopsUsed <= blockingLoops) {
            setPlanningState(plan, 'drafting', {
              reason: 'critic_revise',
              gate: 'critic',
              detail: criticResult.summary || 'Critic requested revision',
              qualityWarnings,
              now,
              lastCriticVerdict: 'REVISE',
            })
            persist(agent, plan)
            const feedback = formatPlanCriticRejection(criticResult)
            settledNormally = true
            return { status: 'revise', approved: false, ready_task_ids: [], feedback, message: feedback }
          }
          criticBypassedByLoopCap = true
        }
      } else if (criticMode === 'advisory') {
        const stats = ensurePlanningStatsObj(plan)
        const candidatePrior = stats.lastAdvisory ?? stats.lastCritic
        const priorPendingAdv = resumeSameHash
          ? (isPlainObject(priorPending?.advisory) ? priorPending.advisory : priorPending?.advisoryCritic)
          : null
        const priorVerdict = (priorPendingAdv && priorPendingAdv.planHash === candidatePlanHash && priorPendingAdv.verdict !== 'SKIPPED')
          ? priorPendingAdv
          : (candidatePrior && candidatePrior.planHash === candidatePlanHash && candidatePrior.verdict !== 'SKIPPED'
            ? candidatePrior
            : null)
        if (meetsCriticThreshold && hasAdvisoryRunner && !priorVerdict) {
          setPlanningState(plan, 'drafting', {
            reason: 'advisor_required',
            gate: 'advisory',
            detail: 'Pre-card 1-pass Advisory has not settled for this candidatePlanHash',
            qualityWarnings,
            now,
          })
          try { persist(agent, plan) } catch { /* best-effort */ }
          throw new Error(
            'Ở chế độ Deep Planning + advisory, hệ thống chạy 1 lượt Planning Advisory trước khi mở Thẻ Duyệt (không mở thẻ chạy ngầm). '
            + 'Hãy gọi `mission_advise_plan` trước, kết thúc lượt để chờ hoàn tất, rồi gọi `mission_propose_plan({ use_verified_draft: true })`.',
          )
        }
        if (priorVerdict) criticResult = priorVerdict
      }

      // Enrich tasks with Agency persona display name/emoji when available (best-effort).
      await Promise.all(tasks.map(async task => {
        if (!task.personaSlug) return
        const expert = await lookupAgencyExpert(ctx, task.personaSlug).catch(() => null)
        if (expert) {
          task.personaName = task.personaName || expert.nameEn || expert.name || task.personaSlug
          task.personaEmoji = task.personaEmoji || expert.emoji || '🧩'
        }
      }))
      if (tasks.some(t => t.mode === 'worktree')) {
        const rootCwd = cwdOf(agent)
        const repo = await inspectGitRepo(rootCwd)
        if (!usable(agent, plan, exec?.signal) || plan.generation !== startGen || plan.epoch !== startEpoch) {
          throw new Error('Phiên Mission đã thay đổi hoặc tạm dừng trong lúc kiểm tra Git repository.')
        }
        if (repo.gitState === 'no_git_binary') {
          throw new Error(
            `Kế hoạch có task dùng mode="worktree" nhưng máy chủ chưa cài đặt lệnh git. `
            + `Hãy cài đặt Git (>= 2.36) bằng lệnh: \`${gitInstallHintFor()}\`, hoặc chuyển các task sang mode="readonly".`,
          )
        }
        if (repo.gitState === 'bare' || repo.isBare) {
          throw new Error(
            `Kế hoạch có task dùng mode="worktree" nhưng thư mục "${rootCwd}" là Git bare repository (không có working tree). `
            + 'Hãy mở Lead tại một checkout có working tree hợp lệ hoặc chuyển các task sang mode="readonly".',
          )
        }
        if (repo.gitState === 'no_git' || repo.gitState === 'unborn_head' || !repo.isGitRepo || !repo.head) {
          const interaction = ctx.get('userQuestions')
          if (typeof interaction?.ask !== 'function') {
            throw new Error(
              `Kế hoạch có task dùng mode="worktree" nhưng thư mục "${rootCwd}" chưa phải Git repository đã có commit HEAD (${repo.gitState}). `
              + 'Nếu chỉ phân tích/đánh giá, hãy chuyển các task sang mode="readonly"; nếu sửa code, hãy khởi tạo Git commit trước.',
            )
          }
          const stateExplanation = repo.gitState === 'unborn_head'
            ? `Thư mục \`${rootCwd}\` đã có \`.git\` nhưng **chưa có commit đầu tiên (unborn HEAD)** nên chưa thể tạo Git worktree cô lập.`
            : `Thư mục \`${rootCwd}\` **chưa phải Git repository** nên chưa thể tạo Git worktree cô lập cho các task ghi mã.`
          const bootstrapDetail = [
            stateExplanation,
            '',
            'Nếu anh chọn khởi tạo Git baseline:',
            '- Chỉ chạy `git init` (nếu cần) và tạo **1 commit gốc trống** (`git commit --allow-empty -m "chore: initial baseline before mission"`).',
            '- **TUYỆT ĐỐI KHÔNG** chạy `git add -A` — các tệp chưa theo dõi hoặc tệp nhạy cảm trong thư mục vẫn được giữ nguyên vẹn.',
            '- Sau đó Thẻ Duyệt Kế Hoạch sẽ mở tiếp ngay lập tức.',
          ].join('\n')

          let bootstrapAnswer
          try {
            bootstrapAnswer = await interaction.ask({
              questions: [{
                id: GIT_BOOTSTRAP_QUESTION_ID,
                header: 'Khởi tạo Git Baseline cho Worktree',
                question: 'Kế hoạch có task sửa tệp (`mode="worktree"`), anh có muốn khởi tạo Git baseline trống để tiếp tục không?',
                detail: bootstrapDetail,
                options: [
                  {
                    label: GIT_BOOTSTRAP_CONFIRM_LABEL,
                    description: 'Chạy git init (nếu cần) + 1 commit trống (--allow-empty, không git add tệp nhạy cảm) rồi mở Thẻ Duyệt Kế Hoạch.',
                  },
                  {
                    label: GIT_BOOTSTRAP_CANCEL_LABEL,
                    description: 'Hủy đề xuất kế hoạch để chuyển task sang mode="readonly" hoặc tự khởi tạo Git thủ công.',
                  },
                ],
              }],
              agent,
              signal: exec?.signal,
            })
          } catch (cause) {
            const code = cause && typeof cause === 'object' ? cause.code : undefined
            if (code === 'ASK_CANCELLED' || code === 'ASK_TIMED_OUT') {
              throw new Error(
                `Đã hủy khởi tạo Git baseline (${code}). Kế hoạch có task mode="worktree" yêu cầu Git repository có commit HEAD; `
                + 'hãy chuyển các task sang mode="readonly" hoặc khởi tạo Git thủ công trước khi gọi lại mission_propose_plan.',
              )
            }
            throw cause
          }

          if (isClosed() || !rootIsLive(agent) || !isCurrentPlan(agent, plan)
            || plan.generation !== startGen || plan.epoch !== startEpoch || plan.paused || plan.approved) {
            throw new Error('Phiên Mission đã thay đổi hoặc tạm dừng trong lúc xác nhận khởi tạo Git baseline.')
          }

          const bootItem = bootstrapAnswer?.answers?.find(entry => entry?.id === GIT_BOOTSTRAP_QUESTION_ID)
          const confirmed = bootItem?.selected?.length === 1
            && bootItem.selected[0] === GIT_BOOTSTRAP_CONFIRM_LABEL
            && bootItem.custom === undefined
          if (!confirmed) {
            throw new Error(
              `Người dùng không khởi tạo Git baseline cho "${rootCwd}". `
              + 'Hãy chuyển các task sang mode="readonly" (chỉ đọc) hoặc tự khởi tạo Git thủ công rồi gọi lại mission_propose_plan.',
            )
          }

          await bootstrapGitBaseline(rootCwd, { allowInit: repo.gitState === 'no_git' })
          if (plan.repoFingerprint && typeof plan.repoFingerprint === 'object') {
            plan.repoFingerprint.gitState = 'ready'
            if (Array.isArray(plan.repoFingerprint.markers) && !plan.repoFingerprint.markers.includes('.git')) {
              plan.repoFingerprint.markers = [...plan.repoFingerprint.markers, '.git'].sort()
            }
          }
        }
      }

      let live
      try {
        const effectiveCfg = typeof svc.effectiveConfigFor === 'function' ? svc.effectiveConfigFor(agent) : config
        live = await validateLiveConfig(ctx, effectiveCfg, agent, exec?.signal)
      } catch (error) {
        throw new Error(
          `Không thể mở Thẻ Duyệt Kế Hoạch vì cấu hình model của Mission không hợp lệ: ${error?.message || String(error)}. `
          + 'Chạy /mission models để kiểm tra Lead/Worker/Validator, hoặc sửa lại trong Settings → Plugins → Mission Pilot.',
        )
      }
      const displayNames = await resolveDisplayNames(ctx, [
        live.lead,
        live.worker,
        live.validator,
        live.advisor ?? live.planCritic,
        live.scrutinyValidator,
        live.userTestingValidator,
      ])
      if (!usable(agent, plan, exec?.signal) || plan.generation !== startGen || plan.epoch !== startEpoch) {
        throw new Error('Phiên Mission đã thay đổi hoặc tạm dừng trước khi mở thẻ duyệt.')
      }

      const rootCwdForCatalog = cwdOf(agent)
      const catalog = await discoverCapabilitiesCatalog(ctx, rootCwdForCatalog, exec?.signal, { scope: agent }).catch(() => null)
      const defaultGroups = tasks.some(t => t.mode === 'worktree')
        ? ['core-read', 'core-dev', 'web', 'mnemon-core']
        : ['core-read', 'web', 'mnemon-read']
      const effectiveToolGroups = requestedCaps?.toolGroups?.length
        ? requestedCaps.toolGroups
        : defaultGroups
      const effectiveExtraTools = requestedCaps?.extraTools ?? []
      // Keep mission-wide baseline skills distinct from per-task skills so a
      // skill attached to one task never leaks onto sibling tasks.
      const effectiveSkills = [...new Set(requestedCaps?.skills ?? [])]
      const previewPlanCaps = {
        toolGroups: effectiveToolGroups,
        extraTools: effectiveExtraTools,
        skills: effectiveSkills,
      }
      const leadGitReady = typeof svc.isGitReadyForAgent === 'function'
        ? Boolean(svc.isGitReadyForAgent(agent))
        : true
      const leadFsInspectActive = typeof svc.isFsInspectActiveFor === 'function'
        ? Boolean(svc.isFsInspectActiveFor(agent))
        : false
      const activeToolNames = buildRoleAllowlist('lead_executing', {
        plan: { capabilities: previewPlanCaps, capabilityGrants: [] },
        catalog,
        isGitReady: leadGitReady,
        fsInspectActive: leadFsInspectActive,
      })
      const taskExtraUnion = expandToolAllowlist({
        groups: tasks.flatMap(t => t.toolGroups ?? []),
        catalog,
        readonly: false,
      }).allow
      const capabilitiesSummary = computeCapabilitiesSummary({
        mode: live.toolIsolation ?? 'strict',
        activeToolNames: [...new Set([...activeToolNames, ...taskExtraUnion])],
        toolGroups: effectiveToolGroups,
        extraTools: effectiveExtraTools,
        skills: effectiveSkills,
        catalog,
        reason: requestedCaps?.reason ?? null,
        isGitReady: leadGitReady,
        fsInspectActive: leadFsInspectActive,
      })

      const markdown = buildPlanReviewMarkdown({
        title,
        objective: plan.objective,
        summary,
        tasks,
        milestones,
        validationContract,
        designOptions,
        risks,
        capabilities: capabilitiesSummary,
        clarifications,
        lastClarifications: plan.planningStats?.lastClarifications ?? null,
        lastCritic: criticResult,
        lastAdvisory: criticResult,
        criticBypassedByLoopCap,
        advisorBypassedByLoopCap: criticBypassedByLoopCap,
        qualityWarnings,
        live,
        displayNames,
      })

      const interaction = ctx.get('userQuestions')
      if (typeof interaction?.ask !== 'function') {
        throw new Error('Không tìm thấy dịch vụ thẻ tương tác WebUI (userQuestions) trên phiên này.')
      }

      // Resumable pendingReview (ADR-0010): durable candidate record created
      // BEFORE the card opens so timeout/dismiss/HMR can resume instantly.
      {
        const existingPending = isPlainObject(plan.pendingReview) ? plan.pendingReview : null
        const prevAdvisoryEntry = existingPending && existingPending.candidatePlanHash === candidatePlanHash
          ? (isPlainObject(existingPending.advisory) && existingPending.advisory.planHash === candidatePlanHash
            ? existingPending.advisory
            : (isPlainObject(existingPending.advisoryCritic) && existingPending.advisoryCritic.planHash === candidatePlanHash
              ? existingPending.advisoryCritic
              : null))
          : null
        const keepAdvisory = prevAdvisoryEntry ?? criticResult
        const keepLegacyCritic = existingPending && existingPending.candidatePlanHash === candidatePlanHash
          && isPlainObject(existingPending.advisoryCritic)
          && existingPending.advisoryCritic.planHash === candidatePlanHash
          ? existingPending.advisoryCritic
          : criticResult
        plan.pendingReview = {
          candidatePlanHash,
          proposal: {
            title,
            summary,
            basePlanHash: basePlanHashForCritic,
            tasks,
            milestones,
            validationContract,
            designOptions,
            risks,
            capabilities: requestedCaps,
            clarifications,
          },
          createdAt: existingPending?.candidatePlanHash === candidatePlanHash && typeof existingPending.createdAt === 'string'
            ? existingPending.createdAt : new Date(now()).toISOString(),
          updatedAt: new Date(now()).toISOString(),
          status: 'card_open',
          criticBypassedByLoopCap,
          advisorBypassedByLoopCap: criticBypassedByLoopCap,
          ...(keepLegacyCritic ? { advisoryCritic: keepLegacyCritic } : {}),
          ...(keepAdvisory ? { advisory: keepAdvisory } : {}),
        }
        setPlanningState(plan, 'card_open', {
          gate: 'card',
          detail: resumeSameHash ? 'Re-opened resumable pendingReview' : 'Review Card opening',
          qualityWarnings,
          now,
          lastCriticVerdict: keepAdvisory?.verdict ?? null,
        })
        try { persist(agent, plan) } catch { /* best-effort */ }
      }

      // The human Review Card is about to open: ONLY now does
      // `inFlightReview` become true (Phase 0 lock separation — Critic and
      // Git-bootstrap machine phases above never set it).
      plan.inFlightReview = true
      plan.reviewStartedAt = now()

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
          if (isPlainObject(plan.pendingReview)) plan.pendingReview = { ...plan.pendingReview, status: 'resumable', updatedAt: new Date(now()).toISOString() }
          setPlanningState(plan, 'resumable', { reason: 'card_timeout', gate: 'card', detail: 'Review Card timed out; pendingReview resumable', now })
          try { persist(agent, plan) } catch { /* best-effort */ }
          exec?.concludeTurn?.()
          if (isCurrentPlan(agent, plan)) syncGoalDisarm(agent, plan)
          settledNormally = true
          return {
            status: 'timed_out',
            approved: false,
            ready_task_ids: [],
            feedback: '',
            message: `Thẻ duyệt kế hoạch đã hết thời gian chờ (${Math.round(reviewTimeoutMs / 60_000)} phút). Giữ nguyên trạng thái lập kế hoạch; hãy gọi lại mission_propose_plan nếu người dùng muốn duyệt lại.`,
          }
        }
        if (code === 'ASK_CANCELLED') {
          if (isPlainObject(plan.pendingReview)) plan.pendingReview = { ...plan.pendingReview, status: 'resumable', updatedAt: new Date(now()).toISOString() }
          setPlanningState(plan, 'resumable', { reason: 'card_dismissed', gate: 'card', detail: 'Review Card dismissed; pendingReview resumable', now })
          try { persist(agent, plan) } catch { /* best-effort */ }
          exec?.concludeTurn?.()
          if (isCurrentPlan(agent, plan)) syncGoalDisarm(agent, plan)
          settledNormally = true
          return {
            status: 'revise_requested',
            approved: false,
            ready_task_ids: [],
            feedback: '',
            message: 'Người dùng đã đóng thẻ duyệt kế hoạch để trao đổi/chỉnh sửa trực tiếp trong khung chat. Giữ nguyên trạng thái lập kế hoạch (planning).',
          }
        }
        if (code === 'ASK_TIMED_OUT') {
          if (isPlainObject(plan.pendingReview)) plan.pendingReview = { ...plan.pendingReview, status: 'resumable', updatedAt: new Date(now()).toISOString() }
          setPlanningState(plan, 'resumable', { reason: 'card_timeout', gate: 'card', detail: 'Review Card ASK_TIMED_OUT; pendingReview resumable', now })
          try { persist(agent, plan) } catch { /* best-effort */ }
          exec?.concludeTurn?.()
          if (isCurrentPlan(agent, plan)) syncGoalDisarm(agent, plan)
          settledNormally = true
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

      if (isClosed() || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen) {
        throw new Error('Phiên Mission đã đóng hoặc tải lại trong lúc chờ duyệt; hãy trình bày lại kế hoạch.')
      }
      if (plan.paused || plan.approved || plan.phase === 'completed' || plan.epoch !== startEpoch) {
        throw new Error('Trạng thái Mission đã thay đổi (tạm dừng, đã duyệt hoặc đã đóng) trong lúc chờ duyệt; từ chối áp dụng bản duyệt cũ.')
      }

      const item = answer?.answers?.find(entry => entry.id === REVIEW_QUESTION_ID)
      const approved = item?.selected?.length === 1 && item.selected[0] === APPROVE_LABEL && item.custom === undefined
      if (!approved) {
        if (isPlainObject(plan.pendingReview)) plan.pendingReview = { ...plan.pendingReview, status: 'resumable', updatedAt: new Date(now()).toISOString() }
        setPlanningState(plan, 'resumable', { reason: 'card_dismissed', gate: 'card', detail: 'User requested revision; pendingReview resumable for identical hash', now })
        try { persist(agent, plan) } catch { /* best-effort */ }
        const feedback = String(item?.custom ?? '').trim()
        const msg = feedback
          ? `Người dùng yêu cầu chỉnh sửa kế hoạch với góp ý: "${feedback}". `
            + 'Trước khi gọi lại mission_propose_plan, hãy kiểm tra lại mã nguồn thực tế (tệp, callers, tests) tại các mảng liên quan đến góp ý — dùng công cụ chỉ đọc hoặc mission_planning_research nếu cần — cập nhật rõ design_options, Cross-Task Interface Contracts, risks/assertions và mô tả task tương ứng rồi mới trình lại Thẻ Duyệt Kế Hoạch.'
          : 'Người dùng chọn chỉnh sửa kế hoạch. Hãy làm rõ điểm cần điều chỉnh (và kiểm tra lại mã nguồn thực tế ở các phần liên quan nếu cần), cập nhật kế hoạch và gọi lại mission_propose_plan.'
        settledNormally = true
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
        if (isClosed() || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen
          || plan.paused || plan.approved || plan.phase === 'completed' || plan.epoch !== startEpoch) {
          throw new Error('Trạng thái Mission đã thay đổi trước khi hoàn tất duyệt kế hoạch.')
        }
        plan.title = title
        plan.summary = summary
        plan.tasks = tasks
        plan.approvedWriteScopes = sanitizeWriteScopes(
          tasks.filter(t => t.mode === 'worktree').flatMap(t => t.writeScopes ?? []),
        )
        plan.milestones = milestones
        plan.validationContract = validationContract
        plan.designOptions = designOptions
        plan.risks = risks
        plan.capabilities = capabilitiesSummary
        if (clarifications) plan.clarifications = clarifications
        if (!Array.isArray(plan.capabilityGrants)) plan.capabilityGrants = []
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
        plan.pendingAskInFlight = false
        plan.approved = true
        plan.phase = 'executing'
        plan.planningState = null
        plan.planningBlockedReason = null
        plan.planningDiagnostics = null
        if (isPlainObject(plan.pendingReview)) plan.pendingReview = { ...plan.pendingReview, status: 'approved', updatedAt: new Date(now()).toISOString() }
        try { (svc.cancelInFlightAdvisor ?? svc.cancelInFlightCritic)?.(agent, 'approved') } catch { /* best-effort */ }
        plan.validationCycle++
        const pickRoute = r => (r?.provider && r?.model
          ? {
            provider: r.provider,
            model: r.model,
            ...(r.reasoningEffort === undefined ? {} : { reasoningEffort: r.reasoningEffort }),
          }
          : null)
        plan.approvedRoutingSnapshot = {
          lead: pickRoute(live.lead),
          workerPool: (live.workerPool ?? []).map(tier => ({
            ...pickRoute(tier),
            weight: tier.weight ?? 1,
            priority: tier.priority ?? null,
          })),
          validator: pickRoute(live.validator),
          maxValidationRounds: plan.maxValidationRounds ?? live.maxValidationRounds ?? 3,
        }
        if (!Array.isArray(plan.planVersions)) plan.planVersions = []
        const versionEntry = {
          version: plan.planVersion,
          planHash: plan.planHash,
          approvedAt: plan.approvedAt,
          artifactName: `plan-v${plan.planVersion}.md`,
        }
        const artifacts = artifactsFor(sessionId)
        if (artifacts) {
          artifacts.ensure()
          plan.artifactsDir = artifacts.dir
          artifacts.syncPlan(plan)
          artifacts.writePlanVersionSnapshot?.(plan, {
            version: plan.planVersion,
            routingSnapshot: plan.approvedRoutingSnapshot,
          })
        }
        plan.planVersions = [
          ...plan.planVersions.filter(entry => entry?.version !== versionEntry.version),
          versionEntry,
        ].slice(-32)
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

      // Apply Lead executing-phase tool isolation & trigger one-way repo mirror (best-effort).
      // force: approval changes the lead role (planning -> executing).
      await Promise.resolve(svc.applyLeadIsolation?.(agent, plan, 'lead_executing', { force: true })).catch(() => {})
      await Promise.resolve(svc.syncRepoMirrorForPlan?.(agent, plan)).catch(() => {})

      const readyIds = readyTasksOf(plan).map(t => t.id)
      const boardLine = boardWarning || ` (${tasks.length} task đã được tạo trên bảng Shared Tasks)`
      settledNormally = true
      return {
        status: 'approved',
        approved: true,
        ready_task_ids: readyIds,
        feedback: '',
        message: `Người dùng đã DUYỆT kế hoạch Mission${boardLine}. Các task sẵn sàng chạy ngay: ${readyIds.join(', ')}. Hãy gọi mission_dispatch ngay ở bước tiếp theo!`,
      }
    } finally {
      if (plan) {
        if (!settledNormally && plan.phase === 'planning' && !plan.approved) {
          if (plan.planningState === 'card_open') {
            if (isPlainObject(plan.pendingReview) && plan.pendingReview.status === 'card_open') {
              plan.pendingReview = { ...plan.pendingReview, status: 'resumable', updatedAt: new Date(now()).toISOString() }
            }
            setPlanningState(plan, 'resumable', { reason: 'card_aborted', gate: 'card', detail: 'Review Card aborted before completion', now })
            try { persist(agent, plan) } catch { /* best-effort */ }
          } else if (plan.planningState === 'validating') {
            setPlanningState(plan, 'drafting', {
              reason: plan.planningBlockedReason ?? 'validation_error',
              gate: 'contract',
              detail: 'Planning validation interrupted',
              now,
            })
            try { persist(agent, plan) } catch { /* best-effort */ }
          }
        }
        // Advisory Critic tracked via svc (controller) owns inFlightCritic
        // until it settles; blocking-mode Critic already cleared its flag.
        // Only clear it here when no advisory run is tracked.
        const advisoryTracked = typeof (svc.hasInFlightAdvisor ?? svc.hasInFlightCritic) === 'function'
          ? (svc.hasInFlightAdvisor ?? svc.hasInFlightCritic)(agent)
          : false
        if (!advisoryTracked) {
          plan.inFlightCritic = false
          plan.inFlightAdvisor = false
          plan.criticStartedAt = null
        }
        plan.inFlightReview = false
        plan.reviewStartedAt = null
        plan.proposeStartedAt = null
      }
    }
  }

  return { advisePlan, criticPlan: advisePlan, proposePlan }
}

// Re-exported for tests that construct a plan review card directly.
export {
  REVIEW_QUESTION_ID,
  APPROVE_LABEL,
  REVISE_LABEL,
  GIT_BOOTSTRAP_QUESTION_ID,
  GIT_BOOTSTRAP_CONFIRM_LABEL,
  GIT_BOOTSTRAP_CANCEL_LABEL,
  SCOPE_EXPANSION_QUESTION_ID,
  SCOPE_EXPANSION_CONFIRM_LABEL,
  SCOPE_EXPANSION_DENY_LABEL,
}
