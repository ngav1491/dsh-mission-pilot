// planning-orchestrator.js — planning-phase coordination (v0.6.1 ·
// ADR-0011 / ADR-0014, formerly inside controller.js).
//
// Owns: Leader Interviewer observation (pendingAskInFlight,
// clarificationsAsked, timed-mode pending handling, `[user_clarifications]`
// persistence to research.md), planning-stats accounting, stalled-turn
// detection (Lead turn ends without proposing), Advisory/Critic pre-execution
// read-budget accounting helpers, and Unified Advisory background
// scheduling/cancellation (advisoryControllers / advisoryCriticControllers).
// Durable planning state transitions live in plan-review.js `setPlanningState`
// (ADR-0010); this module coordinates the controller-side observers that
// feed it and the advisory registry that plan-review/commands consume.
import {
  PLAN_CRITIC_READ_BUDGET_TOOLS,
} from './guard.js'
import {
  searchCapabilitiesCatalog,
} from './curator.js'
import {
  clipText,
  isPlainObject,
} from './util.js'

export const ADVISORY_JOB_ROLES = Object.freeze([
  'planning_advisor',
  'plan_advisor',
  'advise',
  'planning_critic',
])
const ADVISORY_JOB_ROLE_SET = new Set(ADVISORY_JOB_ROLES)

export function isAdvisorJobRole(role) {
  return typeof role === 'string' && ADVISORY_JOB_ROLE_SET.has(role)
}

/**
 * Create the planning orchestrator for one controller mount.
 *
 * @param {object} deps
 * @param {object} deps.ports - controller-internal callback port
 *   ({ now, ctx, isClosed, getPlan, persist, isCurrentPlan, isMissionLead,
 *      findMissionChild, findPlanForTrackedChild, findAgentForPlan,
 *      artifactsFor, safeConfigSnapshot, cwdOf, resolveRootCwdForSession })
 * @returns {object} planning orchestrator API (also the
 *   `planningOrchestrator` port threaded into plan-review/commands).
 */
export function createPlanningOrchestrator(deps) {
  const ports = deps?.ports ?? {}
  const {
    now,
    ctx,
    getPlan,
    persist,
    isCurrentPlan,
    isMissionLead,
    findMissionChild,
    findPlanForTrackedChild,
    findAgentForPlan,
    artifactsFor,
    safeConfigSnapshot,
    cwdOf,
    resolveRootCwdForSession,
  } = ports
  const advisoryCriticControllers = new Map() // sessionId -> { controller, signal, candidatePlanHash, promise }

  function extractToolResultText(result) {
    if (!result) return ''
    if (typeof result.content === 'string') return result.content
    if (Array.isArray(result.content)) {
      return result.content
        .map(part => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : (typeof part === 'string' ? part : '')))
        .filter(Boolean)
        .join('\n')
    }
    if (typeof result.text === 'string') return result.text
    return ''
  }

  function parseAskUserAnswers(result) {
    if (result && typeof result === 'object' && isPlainObject(result.value) && Array.isArray(result.value.answers)) {
      return result.value.answers
    }
    if (result && typeof result === 'object' && Array.isArray(result.answers)) {
      return result.answers
    }
    const text = extractToolResultText(result).trim()
    if (!text) return null
    try {
      const parsed = JSON.parse(text)
      if (isPlainObject(parsed) && Array.isArray(parsed.answers)) return parsed.answers
    } catch { /* non-JSON content */ }
    return null
  }

  function isPendingAskResult(result) {
    if (!result || typeof result !== 'object') return false
    if (result.pending === true || result.value?.pending === true) return true
    const text = extractToolResultText(result).trim()
    if (!text) return false
    try {
      const parsed = JSON.parse(text)
      if (isPlainObject(parsed) && parsed.pending === true) return true
    } catch { /* non-JSON content */ }
    return false
  }

  function recordLeadClarificationResult(agent, plan, exec, result) {
    if (!agent || !plan || plan.phase !== 'planning' || plan.approved) return
    // In DSH `dsh-tool-ask-user` `timed` mode, foreground timeout returns
    // `{ isError: false, value: { pending: true, callId, message } }` while the
    // UI card remains open — never misclassify this as answered/clarified.
    if (!result?.isError && isPendingAskResult(result)) return
    const at = now()
    const isoAt = new Date(at).toISOString()
    const stats = ensurePlanningStats(plan)
    stats.clarificationsAsked = (Number.isInteger(stats.clarificationsAsked) ? stats.clarificationsAsked : 0) + 1

    const toolArgs = exec?.arguments ?? exec?.input
    const rawQuestions = Array.isArray(toolArgs?.questions) ? toolArgs.questions : []
    const questionById = new Map()
    for (const q of rawQuestions) {
      if (q && typeof q === 'object' && typeof q.id === 'string' && q.id.trim()) {
        questionById.set(q.id.trim(), q)
      }
    }

    let entry
    if (result?.isError) {
      stats.interviewDismissed = true
      const rawCode = result?.error?.code ?? result?.error?.info?.code ?? result?.info?.code ?? ''
      const errText = extractToolResultText(result) || result?.error?.message || rawCode || 'ASK_CANCELLED'
      const summary = clipText(
        `Phỏng vấn làm rõ bị hủy/đóng (${rawCode || 'error'}): ${String(errText).replace(/\s+/gu, ' ').trim()}`,
        4_000,
      )
      entry = {
        status: 'cancelled',
        summary,
        answeredCount: 0,
        skippedCount: rawQuestions.length,
        cancelled: true,
        at: isoAt,
      }
    } else {
      const answers = parseAskUserAnswers(result)
      let answeredCount = 0
      let skippedCount = 0
      const lines = []
      const decisions = []
      if (Array.isArray(answers) && answers.length > 0) {
        for (const item of answers) {
          if (!item || typeof item !== 'object') continue
          const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `q${lines.length + 1}`
          const qMeta = questionById.get(id)
          const label = typeof qMeta?.question === 'string' && qMeta.question.trim()
            ? clipText(qMeta.question.trim().replace(/\s+/gu, ' '), 160)
            : (typeof qMeta?.header === 'string' && qMeta.header.trim() ? qMeta.header.trim() : id)
          const selected = Array.isArray(item.selected)
            ? item.selected.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim())
            : []
          const custom = typeof item.custom === 'string' && item.custom.trim() ? item.custom.trim() : ''
          if (selected.length === 0 && !custom) {
            skippedCount++
            lines.push(`- **${label}**: _(skipped by user)_`)
          } else {
            answeredCount++
            const answerParts = [
              ...(selected.length > 0 ? [selected.join(', ')] : []),
              ...(custom ? [`custom: ${custom}`] : []),
            ]
            const answerStr = clipText(answerParts.join(' · '), 320)
            lines.push(`- **${label}**: ${answerStr}`)
            decisions.push(clipText(`${label}: ${answerStr}`, 480))
          }
        }
      } else {
        const fallbackText = extractToolResultText(result).trim()
        if (fallbackText) {
          answeredCount = 1
          lines.push(clipText(fallbackText, 3_600))
        }
      }
      const status = answeredCount === 0 && skippedCount > 0 ? 'skipped_by_user' : 'clarified'
      const summary = clipText(lines.join('\n') || '(no clarification details)', 4_000)
      entry = {
        status,
        summary,
        answeredCount,
        skippedCount,
        ...(decisions.length > 0 ? { decisions: decisions.slice(0, 24) } : {}),
        at: isoAt,
      }
    }

    stats.lastClarifications = entry
    // Append strictly to `$DSH_HOME/.../mission/research.md` (NEVER `<repo>/.mission/` during planning — Rule R5).
    const sessionId = agent?.session?.id
    const artifacts = sessionId ? artifactsFor(sessionId) : null
    if (artifacts && typeof artifacts.appendClarifications === 'function') {
      const artName = artifacts.appendClarifications({
        objective: plan.objective,
        ...entry,
        at,
      })
      if (artName) {
        if (!plan.artifactsDir && artifacts.dir) plan.artifactsDir = artifacts.dir
        stats.researchArtifact = artName
      }
    }
    if (isCurrentPlan(agent, plan)) {
      persist(agent, plan)
    }
  }

  function ensurePlanningStats(plan) {
    if (!plan || typeof plan !== 'object') return null
    if (!isPlainObject(plan.planningStats)) {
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
    } else {
      const s = plan.planningStats
      if (!Number.isInteger(s.advisorRuns)) {
        s.advisorRuns = Number.isInteger(s.criticRuns) ? s.criticRuns : 0
      }
      if (!Number.isInteger(s.advisorLoopsUsed)) {
        s.advisorLoopsUsed = Number.isInteger(s.criticLoopsUsed) ? s.criticLoopsUsed : 0
      }
      if (!Number.isInteger(s.advisorElapsedMs)) {
        s.advisorElapsedMs = Number.isInteger(s.criticElapsedMs) ? s.criticElapsedMs : 0
      }
      if (!s.lastAdvisory && isPlainObject(s.lastCritic)) {
        s.lastAdvisory = s.lastCritic
      }
      if (!s.lastCritic && isPlainObject(s.lastAdvisory)) {
        s.lastCritic = s.lastAdvisory
      }
    }
    return plan.planningStats
  }

  function boundStrings(arr, max, maxLen) {
    if (!Array.isArray(arr)) return []
    return arr
      .filter(s => typeof s === 'string' && s.trim())
      .map(s => clipText(s.trim(), maxLen))
      .slice(0, max)
  }

  function boundObjects(arr, max) {
    if (!Array.isArray(arr)) return []
    return arr.filter(isPlainObject).slice(0, max)
  }

  function boundCriticalFindings(arr, max = 24) {
    if (!Array.isArray(arr)) return []
    return arr
      .filter(isPlainObject)
      .slice(0, max)
      .map(item => ({
        area: typeof item.area === 'string' && item.area.trim() ? item.area.trim().slice(0, 120) : 'general',
        ...(typeof item.lens === 'string' && item.lens.trim() ? { lens: item.lens.trim().slice(0, 40) } : {}),
        message: typeof item.message === 'string' ? item.message.trim().slice(0, 800) : '',
        ...(typeof item.evidence === 'string' && item.evidence.trim() ? { evidence: item.evidence.trim().slice(0, 600) } : {}),
      }))
      .filter(item => item.message)
  }

  /**
   * Persist an additive Unified Advisory outcome (`plan.advisory`,
   * `plan.planningStats.lastAdvisory`, and `plan.pendingReview.advisory`) while
   * keeping legacy `lastCritic` / `advisoryCritic` mirrors intact for
   * backward compatibility (ADR-0014 §6).
   */
  function recordAdvisoryOutcome(agent, plan, rawOutcome, {
    candidatePlanHash = null,
    reportName = null,
    elapsedMs = 0,
    incrementLoop = false,
    persistResult = true,
  } = {}) {
    if (!plan || typeof plan !== 'object' || !isPlainObject(rawOutcome)) return null
    const validVerdicts = new Set(['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE', 'ERROR', 'SKIPPED'])
    const rawVerdict = typeof rawOutcome.verdict === 'string' ? rawOutcome.verdict.trim().toUpperCase() : 'ERROR'
    const verdict = validVerdicts.has(rawVerdict) ? rawVerdict : 'ERROR'
    const hash = typeof candidatePlanHash === 'string' && candidatePlanHash
      ? candidatePlanHash
      : (typeof rawOutcome.planHash === 'string' ? rawOutcome.planHash : null)
    const cleanReportName = typeof reportName === 'string' && reportName.trim()
      ? reportName.trim().slice(0, 160)
      : (typeof rawOutcome.reportName === 'string' && rawOutcome.reportName.trim() ? rawOutcome.reportName.trim().slice(0, 160) : null)
    const criticalFindings = boundCriticalFindings(rawOutcome.criticalFindings, 24)
    const verifiedPaths = boundStrings(rawOutcome.verifiedPaths, 64, 260)
    const warnings = boundStrings(rawOutcome.warnings, 24, 600)
    const openQuestions = boundStrings(rawOutcome.openQuestions, 16, 500)
    const lensesApplied = boundStrings(rawOutcome.lensesApplied, 4, 40)
    const strengths = boundStrings(rawOutcome.strengths, 24, 600)
    const gaps = boundObjects(rawOutcome.gaps ?? rawOutcome.gapsToAdd, 24)
    const risks = boundObjects(rawOutcome.risks, 24)
    const tradeoffs = boundObjects(rawOutcome.tradeoffs ?? rawOutcome.adjustmentsAndTradeoffs, 16)
    const recommendations = boundObjects(rawOutcome.recommendations, 24)
    const recommendedResources = boundObjects(rawOutcome.recommendedResources, 16)
    const challengeQuestions = boundStrings(rawOutcome.challengeQuestions, 16, 500)
    const issues = boundStrings(rawOutcome.issues, 32, 800)
    const suggestions = boundStrings(rawOutcome.suggestions, 32, 800)
    const atIso = typeof rawOutcome.at === 'string' && rawOutcome.at.trim()
      ? rawOutcome.at.trim().slice(0, 64)
      : new Date(now()).toISOString()

    const legacyCritic = {
      ok: rawOutcome.ok !== false && verdict !== 'ERROR',
      verdict,
      planHash: hash,
      summary: typeof rawOutcome.summary === 'string' ? rawOutcome.summary.trim().slice(0, 2_000) : '',
      verifiedPaths,
      criticalFindings: criticalFindings.map(({ area, message, evidence }) => ({
        area,
        message,
        ...(evidence !== undefined ? { evidence } : {}),
      })),
      warnings,
      openQuestions,
      childId: typeof rawOutcome.childId === 'string' && rawOutcome.childId.trim() ? rawOutcome.childId.trim().slice(0, 128) : null,
      modelLabel: typeof rawOutcome.modelLabel === 'string' && rawOutcome.modelLabel.trim() ? rawOutcome.modelLabel.trim().slice(0, 160) : null,
      error: typeof rawOutcome.error === 'string' && rawOutcome.error.trim() ? rawOutcome.error.trim().slice(0, 600) : null,
      at: atIso,
    }

    const advisoryRecord = {
      ...legacyCritic,
      criticalFindings,
      confidence: typeof rawOutcome.confidence === 'string' && rawOutcome.confidence.trim()
        ? rawOutcome.confidence.trim().toLowerCase()
        : (verdict === 'APPROVE' && criticalFindings.length === 0 ? 'high' : 'medium'),
      stance: typeof rawOutcome.stance === 'string' && rawOutcome.stance.trim()
        ? rawOutcome.stance.trim().toUpperCase()
        : (verdict === 'REVISE' ? 'CAUTION' : (verdict === 'APPROVE' && warnings.length === 0 && recommendations.length === 0 ? 'ENDORSE' : 'SUGGEST_IMPROVEMENTS')),
      lensesApplied,
      strengths,
      gaps,
      gapsToAdd: gaps,
      risks,
      tradeoffs,
      adjustmentsAndTradeoffs: tradeoffs,
      recommendations,
      recommendedResources,
      challengeQuestions,
      issues,
      suggestions,
      ...(cleanReportName ? { reportName: cleanReportName } : {}),
    }

    if (verdict === 'SKIPPED') return advisoryRecord

    const stats = ensurePlanningStats(plan)
    const nextRuns = Math.max(
      Number.isInteger(stats.advisorRuns) ? stats.advisorRuns : 0,
      Number.isInteger(stats.criticRuns) ? stats.criticRuns : 0,
    ) + 1
    stats.advisorRuns = nextRuns
    stats.criticRuns = nextRuns
    if (incrementLoop) {
      const nextLoops = Math.max(
        Number.isInteger(stats.advisorLoopsUsed) ? stats.advisorLoopsUsed : 0,
        Number.isInteger(stats.criticLoopsUsed) ? stats.criticLoopsUsed : 0,
      ) + 1
      stats.advisorLoopsUsed = nextLoops
      stats.criticLoopsUsed = nextLoops
    }
    if (Number.isFinite(elapsedMs) && elapsedMs > 0) {
      const addMs = Math.round(elapsedMs)
      stats.advisorElapsedMs = (Number.isInteger(stats.advisorElapsedMs) ? stats.advisorElapsedMs : 0) + addMs
      stats.criticElapsedMs = (Number.isInteger(stats.criticElapsedMs) ? stats.criticElapsedMs : 0) + addMs
    }
    stats.lastAdvisory = advisoryRecord
    stats.lastCritic = legacyCritic
    plan.advisory = advisoryRecord

    if (isPlainObject(plan.pendingReview)
      && (!hash || !plan.pendingReview.candidatePlanHash || plan.pendingReview.candidatePlanHash === hash)) {
      const pendingAdvisory = {
        reportName: cleanReportName,
        lensesApplied,
        stance: advisoryRecord.stance,
        confidence: advisoryRecord.confidence,
        verdict,
        summary: advisoryRecord.summary,
        planHash: hash,
        topFindings: criticalFindings.slice(0, 6),
        topGaps: gaps.slice(0, 6),
        topRisks: risks.slice(0, 6),
        topTradeoffs: tradeoffs.slice(0, 6),
        recommendations: recommendations.slice(0, 8),
        strengths: strengths.slice(0, 6),
        challengeQuestions: challengeQuestions.slice(0, 6),
        recommendedResources: recommendedResources.slice(0, 8),
        issues: issues.slice(0, 12),
        suggestions: suggestions.slice(0, 12),
        at: atIso,
      }
      plan.pendingReview = {
        ...plan.pendingReview,
        advisory: pendingAdvisory,
        advisoryCritic: legacyCritic,
        updatedAt: new Date(now()).toISOString(),
      }
    }

    if (persistResult && (!agent || typeof isCurrentPlan !== 'function' || isCurrentPlan(agent, plan))) {
      try { persist(agent, plan) } catch { /* best-effort */ }
    }
    return advisoryRecord
  }

  function recordPlanningResearch(agent, plan, { fullEntries = [], at = now() } = {}) {
    if (!plan || !agent?.session?.id) return null
    const stats = ensurePlanningStats(plan)
    stats.researchRuns = (Number.isInteger(stats.researchRuns) ? stats.researchRuns : 0) + 1
    if (!Number.isInteger(stats.planningStartedAtMs)) stats.planningStartedAtMs = at
    if (!Number.isInteger(stats.planningBudgetMs) || stats.planningBudgetMs <= 0) {
      stats.planningBudgetMs = Number.isInteger(safeConfigSnapshot(agent)?.planningResearchTimeoutMs)
        ? safeConfigSnapshot(agent).planningResearchTimeoutMs : 300_000
    }
    stats.researchElapsedMs = Math.max(0, at - stats.planningStartedAtMs)
    if (plan.phase === 'planning' && (plan.planningState === 'stalled' || plan.planningState === 'researching')) {
      plan.planningState = 'drafting'
      plan.planningBlockedReason = null
      plan.planningDiagnostics = null
    }
    let artifactName = null
    const artifacts = artifactsFor(agent.session.id)
    if (artifacts && typeof artifacts.appendResearch === 'function') {
      artifactName = artifacts.appendResearch({
        runNumber: stats.researchRuns,
        objective: plan.objective,
        entries: fullEntries,
        at,
      })
      if (artifactName) {
        if (!plan.artifactsDir && artifacts.dir) plan.artifactsDir = artifacts.dir
        stats.researchArtifact = artifactName
      }
    }
    if (isCurrentPlan(agent, plan)) {
      persist(agent, plan)
    }
    return artifactName
  }

  async function searchCatalog(agent, args = {}, signal = undefined) {
    const isLead = isMissionLead(agent)
    const tracked = isLead ? null : findMissionChild(agent)
    if (!isLead && !tracked?.isCapabilityCurator) {
      throw new Error('Chỉ phiên Lead hoặc capability_curator trong Mission mới được gọi mission_catalog_search.')
    }
    const cwd = (isLead ? cwdOf(agent) : tracked?.cwd) ?? resolveRootCwdForSession(tracked?.sessionId)
    const res = await searchCapabilitiesCatalog(ctx, args, { cwd, signal, scope: agent })
    const ownerPlan = isLead ? getPlan(agent) : (tracked ? findPlanForTrackedChild(tracked) : null)
    if (ownerPlan && ownerPlan.phase === 'planning') {
      const stats = ensurePlanningStats(ownerPlan)
      stats.catalogSearches = (Number.isInteger(stats.catalogSearches) ? stats.catalogSearches : 0) + 1
      const ownerAgent = isLead ? agent : findAgentForPlan(ownerPlan)
      if (ownerAgent && isCurrentPlan(ownerAgent, ownerPlan)) {
        persist(ownerAgent, ownerPlan)
      }
    }
    return res
  }

  function trackAdvisoryCritic(agent, plan, promise, candidatePlanHash) {
    const sessionId = agent?.session?.id
    if (!sessionId || !promise) return null
    const previous = advisoryCriticControllers.get(sessionId)
    if (previous && previous.promise) {
      try { previous.controller.abort() } catch { /* best-effort */ }
    }
    const reusable = previous?.controller && !previous.controller.signal?.aborted && !previous.promise
    const controller = reusable ? previous.controller : new AbortController()
    advisoryCriticControllers.set(sessionId, { controller, signal: controller.signal, candidatePlanHash: candidatePlanHash ?? null, promise })
    if (plan) {
      const startedAt = now()
      plan.inFlightAdvisor = true
      plan.advisorStartedAt = startedAt
      plan.inFlightCritic = true
      plan.criticStartedAt = startedAt
    }
    Promise.resolve(promise).finally(() => {
      const current = advisoryCriticControllers.get(sessionId)
      if (current && current.controller === controller) {
        advisoryCriticControllers.delete(sessionId)
        if (plan) {
          plan.inFlightAdvisor = false
          plan.advisorStartedAt = null
          plan.inFlightCritic = false
          plan.criticStartedAt = null
          try { persist(agent, plan) } catch { /* best-effort */ }
        }
      }
    }).catch(() => {})
    return controller.signal
  }

  function hasInFlightAdvisor(agent) {
    const sessionId = agent?.session?.id
    if (!sessionId) return false
    const entry = advisoryCriticControllers.get(sessionId)
    // Phantom entries (lazy controller created by runPlanAdvisor/runPlanCritic
    // before an on-demand run registers a promise) are not an in-flight advisor.
    return Boolean(entry && entry.promise && !entry.controller?.signal?.aborted)
  }

  /**
   * Cancel any in-flight Advisory / Plan Critic run.
   *
   * ADR-0014 invariant: ONLY explicit user cancellations (`reason === 'user'`)
   * set `plan.planningBlockedReason = 'advisor_cancelled'`. Internal
   * cancellations (`'repropose'`, `'superseded'`, `'approved'`, `'cleared'`,
   * `'disposed'`, `'goal_edited'`, `'stale'`, `'cancelled'`) abort cleanly
   * without tainting `plan.planningBlockedReason`.
   */
  function cancelInFlightAdvisor(agent, reason = 'cancelled') {
    const sessionId = agent?.session?.id
    if (!sessionId) return false
    const entry = advisoryCriticControllers.get(sessionId)
    const activeEntry = entry && !entry.controller?.signal?.aborted ? entry : null
    const plan = getPlan(agent)
    const hasAdvisorJobs = [...(plan?.jobs ?? [])].some(job => isAdvisorJobRole(job?.role))
    if (!activeEntry && !plan?.inFlightAdvisor && !plan?.inFlightCritic && !hasAdvisorJobs) {
      if (entry) advisoryCriticControllers.delete(sessionId)
      return false
    }
    if (entry) {
      try { entry.controller.abort(new Error(`advisor-cancelled:${reason}`)) } catch { try { entry.controller.abort() } catch { /* ignore */ } }
      advisoryCriticControllers.delete(sessionId)
    }
    if (plan) {
      plan.inFlightAdvisor = false
      plan.advisorStartedAt = null
      plan.inFlightCritic = false
      plan.criticStartedAt = null
      for (const job of [...(plan.jobs ?? [])]) {
        if (!isAdvisorJobRole(job?.role)) continue
        try { job.ctrl?.abort?.(new Error(`advisor-cancelled:${reason}`)) } catch { /* best-effort */ }
      }
      if (plan.phase === 'planning' && (plan.planningState === 'critiquing' || plan.planningState === 'advising')) {
        plan.planningState = 'drafting'
      }
      if (plan.phase === 'planning' && reason === 'user') {
        plan.planningBlockedReason = plan.planningBlockedReason ?? 'advisor_cancelled'
      }
      try { persist(agent, plan) } catch { /* best-effort */ }
    }
    return true
  }

  function cancelInFlightCritic(agent, reason = 'cancelled') {
    return cancelInFlightAdvisor(agent, reason)
  }

  // Stalled-turn detection (ADR-0010 F7/F9): Lead turn ended in planning
  // without propose/ask/review -> durable `stalled` instead of silent planning.

  function noteLeadPlanningActivity(agent, toolName) {
    const plan = agent ? getPlan(agent) : undefined
    if (!plan || plan.phase !== 'planning' || plan.approved || plan.paused) return
    if (plan.planningState === 'stalled') {
      plan.planningState = 'drafting'
      plan.planningBlockedReason = null
      plan.planningDiagnostics = null
      try { persist(agent, plan) } catch { /* best-effort */ }
    }
  }

  function noteLeadTurnEnded(agent) {
    const plan = agent ? getPlan(agent) : undefined
    if (!plan || plan.phase !== 'planning' || plan.approved || plan.paused) return
    if (plan.inFlightReview || plan.inFlightCritic || plan.inFlightAdvisor || plan.pendingAskInFlight) return
    if (plan.planningState === 'card_open' || plan.planningState === 'resumable'
      || plan.planningState === 'researching' || plan.planningState === 'critiquing'
      || plan.planningState === 'advising') return
    if ([...(plan.jobs ?? [])].some(job => job?.role === 'research' || isAdvisorJobRole(job?.role))) return
    const stats = ensurePlanningStats(plan)
    const didPlanningWork = (stats.researchRuns ?? 0) > 0 || (stats.catalogSearches ?? 0) > 0
      || (stats.clarificationsAsked ?? 0) > 0 || plan.planningState === 'validating' || plan.planningState === 'drafting'
    if (!didPlanningWork) return
    if (plan.planningState === 'stalled') return
    plan.planningState = 'stalled'
    plan.planningBlockedReason = 'lead_turn_ended_without_propose'
    const lastVerdict = typeof stats.lastAdvisory?.verdict === 'string'
      ? stats.lastAdvisory.verdict
      : (typeof stats.lastCritic?.verdict === 'string' ? stats.lastCritic.verdict : null)
    plan.planningDiagnostics = {
      gate: 'turn_end',
      detail: 'Lead turn ended without mission_propose_plan',
      updatedAt: new Date(now()).toISOString(),
      elapsedMs: Math.max(0, now() - (Number.isInteger(stats.planningStartedAtMs) ? stats.planningStartedAtMs : now())),
      lastCriticVerdict: lastVerdict,
    }
    try { persist(agent, plan) } catch { /* best-effort */ }
  }

  /**
   * Run Unified Plan Advisor (with `advise` / `plan_advisor` as well as legacy
   * `critic` fallback) with advisory-cancel signal linking.
   */
  async function runPlanAdvisor(agent, candidatePlan, signal = undefined, opts = undefined) {
    const sessionId = agent?.session?.id
    let effectiveSignal = signal
    let createdOwn = false
    let ownController = null
    const entry = sessionId ? advisoryCriticControllers.get(sessionId) : null
    if (entry?.controller?.signal && !entry.controller.signal.aborted) {
      effectiveSignal = signal ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal
    } else if (sessionId) {
      ownController = new AbortController()
      createdOwn = true
      advisoryCriticControllers.set(sessionId, { controller: ownController, candidatePlanHash: candidatePlan?.planHash ?? null, promise: null })
      effectiveSignal = signal ? AbortSignal.any([signal, ownController.signal]) : ownController.signal
    }
    const runner = (opts?.mode === 'critic' && typeof deps?.runCritic === 'function')
      ? deps.runCritic
      : (typeof deps?.runAdvisor === 'function' ? deps.runAdvisor : deps?.runCritic)
    try {
      if (typeof runner === 'function') {
        return await runner(agent, candidatePlan, effectiveSignal, opts)
      }
      return {
        ok: false,
        verdict: 'SKIPPED',
        summary: 'Plan advisor module is not available.',
        confidence: 'low',
        stance: 'SUGGEST_IMPROVEMENTS',
        lensesApplied: [],
        strengths: [],
        gaps: [],
        gapsToAdd: [],
        risks: [],
        tradeoffs: [],
        adjustmentsAndTradeoffs: [],
        recommendations: [],
        recommendedResources: [],
        challengeQuestions: [],
        verifiedPaths: [],
        criticalFindings: [],
        warnings: [],
        openQuestions: [],
        issues: [],
        suggestions: [],
        childId: null,
        modelLabel: null,
        error: null,
        at: new Date(now()).toISOString(),
      }
    } finally {
      if (createdOwn && sessionId) {
        const cur = advisoryCriticControllers.get(sessionId)
        if (cur && cur.controller === ownController && !cur.promise) {
          advisoryCriticControllers.delete(sessionId)
        }
      }
    }
  }

  async function runPlanCritic(agent, candidatePlan, signal = undefined, opts = undefined) {
    return runPlanAdvisor(agent, candidatePlan, signal, opts)
  }

  return {
    extractToolResultText,
    parseAskUserAnswers,
    isPendingAskResult,
    recordLeadClarificationResult,
    ensurePlanningStats,
    recordAdvisoryOutcome,
    recordPlanningResearch,
    searchCatalog,
    runPlanAdvisor,
    runPlanCritic,
    trackAdvisoryJob: trackAdvisoryCritic,
    trackAdvisoryCritic,
    hasInFlightAdvisor,
    hasInFlightCritic: hasInFlightAdvisor,
    cancelInFlightAdvisor,
    cancelInFlightCritic,
    noteLeadPlanningActivity,
    noteLeadTurnEnded,
    advisoryControllers: advisoryCriticControllers,
    advisoryCriticControllers,
    ADVISORY_JOB_ROLES,
    isAdvisorJobRole,
    PLAN_CRITIC_READ_BUDGET_TOOLS,
  }
}
