// planning-orchestrator.js — planning-phase coordination (v0.6.0 Phase 3 ·
// ADR-0011, formerly inside controller.js).
//
// Owns: Leader Interviewer observation (pendingAskInFlight,
// clarificationsAsked, timed-mode pending handling, `[user_clarifications]`
// persistence to research.md), planning-stats accounting, stalled-turn
// detection (Lead turn ends without proposing), Critic pre-execution
// read-budget accounting helpers, and Post-Card Advisory Critic background
// scheduling/cancellation (inFlightCritic registry). Durable planning state
// transitions themselves live in plan-review.js `setPlanningState`
// (ADR-0010); this module coordinates the controller-side observers that
// feed it and the advisory registry that plan-review.js consumes via its
// narrow port.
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

/**
 * Create the planning orchestrator for one controller mount.
 *
 * @param {object} deps
 * @param {object} deps.ports - controller-internal callback port
 *   ({ now, ctx, isClosed, getPlan, persist, isCurrentPlan, isMissionLead,
 *      findMissionChild, findPlanForTrackedChild, findAgentForPlan,
 *      artifactsFor, safeConfigSnapshot, cwdOf, resolveRootCwdForSession,
 *      runPlanCriticImpl, svcForCritic })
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
  const advisoryCriticControllers = new Map() // sessionId -> { controller, candidatePlanHash, promise }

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
        planningBudgetMs: 0,
        researchElapsedMs: 0,
        criticElapsedMs: 0,
      }
    }
    return plan.planningStats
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
      plan.inFlightCritic = true
      plan.criticStartedAt = now()
    }
    Promise.resolve(promise).finally(() => {
      const current = advisoryCriticControllers.get(sessionId)
      if (current && current.controller === controller) {
        advisoryCriticControllers.delete(sessionId)
        if (plan) {
          plan.inFlightCritic = false
          plan.criticStartedAt = null
          try { persist(agent, plan) } catch { /* best-effort */ }
        }
      }
    }).catch(() => {})
    return controller.signal
  }

  function hasInFlightCritic(agent) {
    const sessionId = agent?.session?.id
    if (!sessionId) return false
    const entry = advisoryCriticControllers.get(sessionId)
    // Phantom entries (lazy controller created by runPlanCritic before an
    // on-demand run registers a promise) are not an in-flight critic.
    return Boolean(entry && entry.promise && !entry.controller?.signal?.aborted)
  }

  function cancelInFlightCritic(agent, reason = 'cancelled') {
    const sessionId = agent?.session?.id
    if (!sessionId) return false
    const entry = advisoryCriticControllers.get(sessionId)
    const activeEntry = entry && !entry.controller?.signal?.aborted ? entry : null
    const plan = getPlan(agent)
    if (!activeEntry && !plan?.inFlightCritic) {
      if (entry) advisoryCriticControllers.delete(sessionId)
      return false
    }
    if (entry) {
      try { entry.controller.abort(new Error(`critic-cancelled:${reason}`)) } catch { try { entry.controller.abort() } catch { /* ignore */ } }
      advisoryCriticControllers.delete(sessionId)
    }
    if (plan) {
      plan.inFlightCritic = false
      plan.criticStartedAt = null
      for (const job of [...(plan.jobs ?? [])]) {
        if (job?.role !== 'planning_critic') continue
        try { job.ctrl?.abort?.(new Error(`critic-cancelled:${reason}`)) } catch { /* best-effort */ }
      }
      if (plan.phase === 'planning' && plan.planningState === 'critiquing') {
        plan.planningState = 'drafting'
      }
      if (plan.phase === 'planning' && typeof reason === 'string' && reason) {
        plan.planningBlockedReason = plan.planningBlockedReason ?? 'critic_cancelled'
      }
      try { persist(agent, plan) } catch { /* best-effort */ }
    }
    return true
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
    if (plan.inFlightReview || plan.inFlightCritic || plan.pendingAskInFlight) return
    if (plan.planningState === 'card_open' || plan.planningState === 'resumable'
      || plan.planningState === 'researching' || plan.planningState === 'critiquing') return
    if ([...(plan.jobs ?? [])].some(job => job?.role === 'research' || job?.role === 'planning_critic')) return
    const stats = ensurePlanningStats(plan)
    const didPlanningWork = (stats.researchRuns ?? 0) > 0 || (stats.catalogSearches ?? 0) > 0
      || (stats.clarificationsAsked ?? 0) > 0 || plan.planningState === 'validating' || plan.planningState === 'drafting'
    if (!didPlanningWork) return
    if (plan.planningState === 'stalled') return
    plan.planningState = 'stalled'
    plan.planningBlockedReason = 'lead_turn_ended_without_propose'
    plan.planningDiagnostics = {
      gate: 'turn_end',
      detail: 'Lead turn ended without mission_propose_plan',
      updatedAt: new Date(now()).toISOString(),
      elapsedMs: Math.max(0, now() - (Number.isInteger(stats.planningStartedAtMs) ? stats.planningStartedAtMs : now())),
      lastCriticVerdict: typeof stats.lastCritic?.verdict === 'string' ? stats.lastCritic.verdict : null,
    }
    try { persist(agent, plan) } catch { /* best-effort */ }
  }

  /**
   * Run the Adversarial Plan Critic with advisory-cancel signal linking.
   * (Moved from controller.js `runPlanCritic`; the injected
   * `planCritic` override / real `plan-critic.js` runner are supplied via
   * `deps.runCritic` so tests that inject a fake critic keep working.)
   */
  async function runPlanCritic(agent, candidatePlan, signal = undefined, opts = undefined) {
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
    const runner = deps?.runCritic
    try {
      if (typeof runner === 'function') {
        return await runner(agent, candidatePlan, effectiveSignal, opts)
      }
      return {
        ok: false,
        verdict: 'SKIPPED',
        summary: 'Plan critic module is not available.',
        verifiedPaths: [],
        criticalFindings: [],
        warnings: [],
        openQuestions: [],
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

  return {
    extractToolResultText,
    parseAskUserAnswers,
    isPendingAskResult,
    recordLeadClarificationResult,
    ensurePlanningStats,
    recordPlanningResearch,
    searchCatalog,
    runPlanCritic,
    trackAdvisoryCritic,
    hasInFlightCritic,
    cancelInFlightCritic,
    noteLeadPlanningActivity,
    noteLeadTurnEnded,
    advisoryCriticControllers,
    PLAN_CRITIC_READ_BUDGET_TOOLS,
  }
}
