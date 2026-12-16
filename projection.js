// Mission wire projection (WebUI view) plus Goal/Agent-Teams synchronisation.
import * as contractMod from './contract.js'
import {
  DEFAULT_MILESTONE_ID,
  assertionSummary,
  milestoneProgress,
  syncMilestoneStatuses,
} from './contract.js'
import { MAX_RECENT_JOBS, MAX_TASK_RUN_HISTORY, MAX_VALIDATION_HISTORY } from './state.js'
import { currentValidationBudgetTarget, validationBudgetState } from './contract.js'
import { checkGoalResumeGuard } from './guard.js'
import { clipText, createMissionMessage, isPlainObject } from './util.js'

const ADVISOR_JOB_ROLES_PROJ = new Set(['planning_critic', 'planning_advisor', 'plan_advisor', 'advise'])

export const MISSION_PROJECTION_KEY = 'mission'
export const MISSION_RECORD_TYPE = 'plugin:mission-pilot/state'
export const MISSION_GOAL_MAX_ROUNDS = 48

/**
 * Backward-compatible milestone hydration for in-memory plans created before
 * Wave C (or by tests) that only carry tasks.
 */
export function ensureLegacyMilestones(plan) {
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

export function jobCountsOf(plan) {
  let runningWorkers = 0
  let runningValidators = 0
  let runningResearch = 0
  let runningCritics = 0
  let stoppingUnconfirmed = 0
  for (const job of plan?.jobs ?? []) {
    if (job.state === 'stopping-unconfirmed') {
      stoppingUnconfirmed++
    } else if (job.role === 'validator') {
      runningValidators++
    } else if (job.role === 'research') {
      runningResearch++
    } else if (ADVISOR_JOB_ROLES_PROJ.has(job.role)) {
      runningCritics++
    } else {
      runningWorkers++
    }
  }
  return { runningWorkers, runningValidators, runningResearch, runningCritics, stoppingUnconfirmed }
}

export function formatGoalObjective(plan) {
  const raw = String(plan?.title || plan?.objective || '').replace(/\s+/gu, ' ').trim()
  if (!raw) return '[Mission]'
  const clipped = raw.length > 140 ? `${raw.slice(0, 137)}…` : raw
  return `[Mission] ${clipped}`
}

export function stripGoalPrefix(text) {
  return String(text ?? '').replace(/^\[Mission(?:\s+[^\]]+)?\]\s*/iu, '').trim()
}

/** Browser-safe basename for a report path (no host directories leak to the UI). */
function reportBaseName(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return null
  const parts = raw.split(/[\\/]/u).filter(Boolean)
  const last = parts.length > 0 ? parts[parts.length - 1] : null
  return last && /^[A-Za-z0-9._-]{1,200}$/u.test(last) ? last : null
}

function taskDurationMs(task, fallbackNow) {
  const started = Number(task?.startedAt)
  if (!Number.isFinite(started)) return null
  const finished = Number(task?.finishedAt)
  return Math.max(0, (Number.isFinite(finished) ? finished : fallbackNow) - started)
}

function projectRoute(route) {
  if (!isPlainObject(route) || !route.provider || !route.model) return null
  return {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    ...(route.priority === undefined ? {} : { priority: route.priority }),
    ...(route.weight === undefined ? {} : { weight: route.weight }),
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

function projectTask(task, nowMs) {
  return {
    id: task.id,
    subject: task.subject,
    description: clipText(task.description ?? '', 4_000),
    status: task.status,
    mode: task.mode,
    milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
    blockedBy: Array.isArray(task.blockedBy) ? [...task.blockedBy] : [],
    writeScopes: Array.isArray(task.writeScopes) ? [...task.writeScopes] : [],
    assertionIds: Array.isArray(task.assertionIds) ? [...task.assertionIds] : [],
    personaSlug: typeof task.personaSlug === 'string' && task.personaSlug ? task.personaSlug : null,
    personaName: typeof task.personaName === 'string' && task.personaName ? task.personaName : null,
    personaEmoji: typeof task.personaEmoji === 'string' && task.personaEmoji ? task.personaEmoji : null,
    skills: Array.isArray(task.skills) ? [...task.skills] : [],
    toolGroups: Array.isArray(task.toolGroups) ? [...task.toolGroups] : [],
    origin: task.origin ?? 'plan',
    fixForAssertions: Array.isArray(task.fixForAssertions) ? [...task.fixForAssertions] : [],
    supersedesTaskIds: Array.isArray(task.supersedesTaskIds) ? [...task.supersedesTaskIds] : [],
    supersededBy: task.supersededBy ?? null,
    attempts: Number.isInteger(task.attempts) ? task.attempts : 0,
    workerName: task.workerName ?? null,
    childId: task.childId ?? null,
    teamTaskId: task.teamTaskId ?? null,
    branch: task.branch ?? null,
    // Report basename only: the WebUI resolves it through the read-only artifact
    // route, so no absolute host path is ever projected.
    reportName: reportBaseName(task.lastReportPath),
    lastSummary: typeof task.lastSummary === 'string' && task.lastSummary.trim()
      ? clipText(task.lastSummary, 600)
      : null,
    lastError: typeof task.lastError === 'string' && task.lastError.trim()
      ? clipText(task.lastError, 400)
      : null,
    runHistory: Array.isArray(task.runHistory)
      ? task.runHistory.slice(-MAX_TASK_RUN_HISTORY).map(entry => ({
        attempt: Number.isInteger(entry?.attempt) ? entry.attempt : 1,
        workerName: entry?.workerName ?? null,
        childId: entry?.childId ?? null,
        route: projectRoute(entry?.route),
        status: entry?.status ?? 'failed',
        startedAt: typeof entry?.startedAt === 'number' && Number.isFinite(entry.startedAt) ? entry.startedAt : null,
        finishedAt: typeof entry?.finishedAt === 'number' && Number.isFinite(entry.finishedAt) ? entry.finishedAt : null,
        reportName: reportBaseName(entry?.reportName),
        ...(entry?.reusedWorktree !== undefined ? { reusedWorktree: Boolean(entry.reusedWorktree) } : {}),
      }))
      : [],
    blockInfo: isPlainObject(task.blockInfo)
      ? {
        reasonCode: String(task.blockInfo.reasonCode ?? 'external_blocker'),
        summary: clipText(String(task.blockInfo.summary ?? ''), 1_000),
        requestedWriteScopes: Array.isArray(task.blockInfo.requestedWriteScopes)
          ? task.blockInfo.requestedWriteScopes.slice(0, 20).map(s => clipText(String(s ?? ''), 260))
          : [],
        requestedToolGroups: Array.isArray(task.blockInfo.requestedToolGroups)
          ? task.blockInfo.requestedToolGroups.slice(0, 20).map(s => clipText(String(s ?? ''), 80))
          : [],
        requestedSkills: Array.isArray(task.blockInfo.requestedSkills)
          ? task.blockInfo.requestedSkills.slice(0, 20).map(s => clipText(String(s ?? ''), 120))
          : [],
        blockingDep: typeof task.blockInfo.blockingDep === 'string' && task.blockInfo.blockingDep
          ? clipText(task.blockInfo.blockingDep, 120)
          : null,
        partialProgress: typeof task.blockInfo.partialProgress === 'string' && task.blockInfo.partialProgress
          ? clipText(task.blockInfo.partialProgress, 1_000)
          : null,
        at: typeof task.blockInfo.at === 'string' ? task.blockInfo.at : null,
      }
      : null,
    scopeExpansions: Array.isArray(task.scopeExpansions)
      ? task.scopeExpansions.slice(-16).map(item => ({
        addedScopes: Array.isArray(item?.addedScopes)
          ? item.addedScopes.slice(0, 20).map(s => clipText(String(s ?? ''), 260))
          : [],
        at: typeof item?.at === 'string' ? item.at : null,
        reason: typeof item?.reason === 'string' ? clipText(item.reason, 400) : '',
      }))
      : [],
    integrationStatus: task.integrationStatus ?? null,
    integratedHead: task.integratedHead ?? null,
    conflictFiles: Array.isArray(task.conflictFiles) ? [...task.conflictFiles] : [],
    scopeViolation: task.scopeViolation ?? null,
    changedFiles: Array.isArray(task.changedFiles) ? [...task.changedFiles] : [],
    route: projectRoute(task.route),
    startedAt: Number.isFinite(Number(task.startedAt)) ? Number(task.startedAt) : null,
    // `Number(null) === 0`: never project a running task as "finished at epoch 0".
    finishedAt: typeof task.finishedAt === 'number' && Number.isFinite(task.finishedAt)
      ? task.finishedAt
      : null,
    durationMs: taskDurationMs(task, nowMs),
    gitSummary: task.gitSummary
      ? {
        branch: task.gitSummary.branch ?? null,
        head: task.gitSummary.head ?? null,
        baseHead: task.gitSummary.baseHead ?? null,
        commits: Array.isArray(task.gitSummary.commits) ? task.gitSummary.commits.length : 0,
        dirtyFiles: Array.isArray(task.gitSummary.dirtyFiles) ? task.gitSummary.dirtyFiles.length : 0,
      }
      : null,
    // Only surface usage the host actually reported; never fabricate numbers.
    usage: isPlainObject(task.usage) ? { ...task.usage } : null,
    ...(isPlainObject(task.salvageable)
      ? {
        salvageable: {
          ...(typeof task.salvageable.salvageable === 'boolean' ? { salvageable: task.salvageable.salvageable } : {}),
          hasCommits: Boolean(task.salvageable.hasCommits),
          ...(typeof task.salvageable.clean === 'boolean' ? { clean: task.salvageable.clean } : {}),
          ...(Number.isInteger(task.salvageable.dirtyCount) && task.salvageable.dirtyCount >= 0 ? { dirtyCount: task.salvageable.dirtyCount } : {}),
          ...(typeof task.salvageable.inScope === 'boolean' ? { inScope: task.salvageable.inScope } : {}),
          ...(Array.isArray(task.salvageable.violatingPaths)
            ? { violatingPaths: task.salvageable.violatingPaths.slice(0, 32).map(s => clipText(String(s ?? ''), 260)) }
            : {}),
          baseHead: typeof task.salvageable.baseHead === 'string' ? task.salvageable.baseHead : null,
          headSha: typeof task.salvageable.headSha === 'string' ? task.salvageable.headSha : null,
          branch: typeof task.salvageable.branch === 'string' ? task.salvageable.branch : null,
          changedFiles: Array.isArray(task.salvageable.changedFiles)
            ? task.salvageable.changedFiles.slice(0, 64).map(s => clipText(String(s ?? ''), 260))
            : [],
          ...(Array.isArray(task.salvageable.commits)
            ? { commits: task.salvageable.commits.slice(0, 32).map(c => clipText(String(c ?? ''), 120)) }
            : (Number.isInteger(task.salvageable.commits) && task.salvageable.commits >= 0
              ? { commits: task.salvageable.commits }
              : {})),
          ...(typeof task.salvageable.at === 'number' && Number.isFinite(task.salvageable.at) ? { at: task.salvageable.at } : {}),
        },
      }
      : {}),
  }
}

function projectActiveJobs(plan) {
  const source = plan?.jobs instanceof Set && plan.jobs.size > 0
    ? [...plan.jobs]
    : (Array.isArray(plan?.activeJobs) ? plan.activeJobs : [])
  return source.map(job => ({
    runId: job?.runId ?? null,
    childId: job?.childId ?? job?.activation?.childId ?? null,
    name: job?.name ?? null,
    role: job?.role ?? 'worker',
    ...(typeof job?.researchRole === 'string' && job.researchRole ? { researchRole: job.researchRole } : {}),
    mode: job?.mode ?? null,
    validatorKind: job?.validatorKind ?? null,
    taskId: job?.taskId ?? null,
    milestoneId: job?.milestoneId ?? null,
    state: job?.state ?? 'running',
    route: projectRoute(job?.route),
    branch: job?.branch ?? null,
    startedAt: typeof job?.startedAt === 'number' && Number.isFinite(job.startedAt) ? job.startedAt : null,
    deadlineMs: Number.isFinite(job?.deadlineMs) && job.deadlineMs >= 0 ? job.deadlineMs : 0,
    survivedHmr: Boolean(job?.survivedHmr),
    ...(job?.reusedWorktree === true ? { reusedWorktree: true } : {}),
    personaSlug: typeof job?.personaSlug === 'string' && job.personaSlug ? job.personaSlug : null,
    personaName: typeof job?.personaName === 'string' && job.personaName ? job.personaName : null,
  }))
}

function projectRecentJobs(plan) {
  return (Array.isArray(plan?.recentJobs) ? plan.recentJobs : [])
    .slice(-MAX_RECENT_JOBS)
    .map(job => ({
      runId: job?.runId ?? null,
      childId: job?.childId ?? null,
      name: job?.name ?? null,
      role: job?.role ?? 'worker',
      ...(typeof job?.researchRole === 'string' && job.researchRole ? { researchRole: job.researchRole } : {}),
      mode: job?.mode ?? null,
      validatorKind: job?.validatorKind ?? null,
      taskId: job?.taskId ?? null,
      milestoneId: job?.milestoneId ?? null,
      state: job?.state ?? 'settled',
      route: projectRoute(job?.route),
      startedAt: typeof job?.startedAt === 'number' && Number.isFinite(job.startedAt) ? job.startedAt : null,
      finishedAt: typeof job?.finishedAt === 'number' && Number.isFinite(job.finishedAt) ? job.finishedAt : null,
      reportName: reportBaseName(job?.reportName),
      error: typeof job?.error === 'string' && job.error ? clipText(job.error, 400) : null,
      personaSlug: typeof job?.personaSlug === 'string' && job.personaSlug ? job.personaSlug : null,
      personaName: typeof job?.personaName === 'string' && job.personaName ? job.personaName : null,
      ...(job?.reusedWorktree === true ? { reusedWorktree: true } : {}),
    }))
}

function projectAdvisoryGap(item) {
  if (typeof item === 'string') {
    const clean = item.trim()
    return clean ? clipText(clean, 500) : null
  }
  if (!isPlainObject(item)) return null
  const area = typeof item.area === 'string' && item.area.trim() ? clipText(item.area.trim(), 80) : ''
  const rawMissing = item.missingItem ?? item.missing_item ?? item.message ?? item.title ?? ''
  const missingItem = typeof rawMissing === 'string' && rawMissing.trim() ? clipText(rawMissing.trim(), 400) : ''
  const impact = typeof item.impact === 'string' && item.impact.trim() ? clipText(item.impact.trim(), 40) : ''
  const rawAdd = item.suggestedAddition ?? item.suggested_addition ?? item.addition ?? ''
  const suggestedAddition = typeof rawAdd === 'string' && rawAdd.trim() ? clipText(rawAdd.trim(), 500) : ''
  if (!missingItem && !suggestedAddition) return null
  return {
    ...(area ? { area } : {}),
    missingItem: missingItem || suggestedAddition,
    ...(impact ? { impact } : {}),
    ...(suggestedAddition ? { suggestedAddition } : {}),
  }
}

function projectAdvisoryTradeoff(item) {
  if (typeof item === 'string') {
    const clean = item.trim()
    return clean ? clipText(clean, 500) : null
  }
  if (!isPlainObject(item)) return null
  const target = typeof item.target === 'string' && item.target.trim() ? clipText(item.target.trim(), 160) : ''
  const title = typeof item.title === 'string' && item.title.trim() ? clipText(item.title.trim(), 160) : ''
  const rawCur = item.currentPlan ?? item.current_plan ?? item.current ?? ''
  const currentPlan = typeof rawCur === 'string' && rawCur.trim() ? clipText(rawCur.trim(), 400) : ''
  const rawAlt = item.proposedAlternative ?? item.proposed_alternative ?? item.alternative ?? ''
  const proposedAlternative = typeof rawAlt === 'string' && rawAlt.trim() ? clipText(rawAlt.trim(), 400) : ''
  const pros = Array.isArray(item.pros)
    ? item.pros.slice(0, 8).map(p => clipText(String(p ?? ''), 240)).filter(Boolean)
    : (typeof item.pros === 'string' && item.pros.trim() ? [clipText(item.pros.trim(), 240)] : [])
  const cons = Array.isArray(item.cons)
    ? item.cons.slice(0, 8).map(c => clipText(String(c ?? ''), 240)).filter(Boolean)
    : (typeof item.cons === 'string' && item.cons.trim() ? [clipText(item.cons.trim(), 240)] : [])
  const tradeoff = typeof item.tradeoff === 'string' && item.tradeoff.trim() ? clipText(item.tradeoff.trim(), 400) : ''
  const recommendation = typeof item.recommendation === 'string' && item.recommendation.trim() ? clipText(item.recommendation.trim(), 400) : ''
  const summary = typeof item.summary === 'string' && item.summary.trim() ? clipText(item.summary.trim(), 400) : ''
  if (!target && !title && !currentPlan && !proposedAlternative && pros.length === 0 && cons.length === 0 && !tradeoff && !recommendation && !summary) {
    return null
  }
  return {
    ...(target ? { target } : {}),
    ...(title ? { title } : {}),
    ...(currentPlan ? { currentPlan } : {}),
    ...(proposedAlternative ? { proposedAlternative } : {}),
    ...(pros.length > 0 ? { pros } : {}),
    ...(cons.length > 0 ? { cons } : {}),
    ...(tradeoff ? { tradeoff } : {}),
    ...(recommendation ? { recommendation } : {}),
    ...(summary ? { summary } : {}),
  }
}

function projectAdvisoryRisk(item) {
  if (typeof item === 'string') {
    const clean = item.trim()
    return clean ? clipText(clean, 500) : null
  }
  if (!isPlainObject(item)) return null
  const category = typeof item.category === 'string' && item.category.trim() ? clipText(item.category.trim(), 40) : ''
  const severity = typeof item.severity === 'string' && item.severity.trim() ? clipText(item.severity.trim(), 24) : ''
  const risk = typeof item.risk === 'string' && item.risk.trim() ? clipText(item.risk.trim(), 400) : ''
  const mitigation = typeof item.mitigation === 'string' && item.mitigation.trim() ? clipText(item.mitigation.trim(), 400) : ''
  if (!risk && !mitigation) return null
  return {
    ...(category ? { category } : {}),
    ...(severity ? { severity } : {}),
    risk: risk || mitigation,
    ...(mitigation ? { mitigation } : {}),
  }
}

function projectAdvisoryRecommendation(item) {
  if (typeof item === 'string') {
    const clean = item.trim()
    return clean ? clipText(clean, 500) : null
  }
  if (!isPlainObject(item)) return null
  const category = typeof item.category === 'string' && item.category.trim() ? clipText(item.category.trim(), 40) : ''
  const priority = typeof item.priority === 'string' && item.priority.trim() ? clipText(item.priority.trim(), 24) : ''
  const target = typeof item.target === 'string' && item.target.trim() ? clipText(item.target.trim(), 160) : ''
  const action = typeof item.action === 'string' && item.action.trim() ? clipText(item.action.trim(), 400) : ''
  const rationale = typeof item.rationale === 'string' && item.rationale.trim() ? clipText(item.rationale.trim(), 400) : ''
  const title = typeof item.title === 'string' && item.title.trim() ? clipText(item.title.trim(), 200) : ''
  const recommendation = typeof item.recommendation === 'string' && item.recommendation.trim() ? clipText(item.recommendation.trim(), 400) : ''
  const summary = typeof item.summary === 'string' && item.summary.trim() ? clipText(item.summary.trim(), 400) : ''
  if (!action && !title && !recommendation && !summary && !rationale) return null
  return {
    ...(category ? { category } : {}),
    ...(priority ? { priority } : {}),
    ...(target ? { target } : {}),
    ...(action ? { action } : {}),
    ...(rationale ? { rationale } : {}),
    ...(title ? { title } : {}),
    ...(recommendation ? { recommendation } : {}),
    ...(summary ? { summary } : {}),
  }
}

function projectAdvisoryResource(item) {
  if (typeof item === 'string') {
    const clean = item.trim()
    return clean ? clipText(clean, 400) : null
  }
  if (!isPlainObject(item)) return null
  const kind = typeof item.kind === 'string' && item.kind.trim() ? clipText(item.kind.trim(), 40) : ''
  const name = typeof item.name === 'string' && item.name.trim() ? clipText(item.name.trim(), 160) : ''
  const reason = typeof item.reason === 'string' && item.reason.trim() ? clipText(item.reason.trim(), 400) : ''
  const note = typeof item.note === 'string' && item.note.trim() ? clipText(item.note.trim(), 400) : ''
  const url = typeof item.url === 'string' && item.url.trim() ? clipText(item.url.trim(), 300) : ''
  if (!name && !reason && !note && !url) return null
  return {
    ...(kind ? { kind } : {}),
    ...(name ? { name } : {}),
    ...(reason ? { reason } : {}),
    ...(note ? { note } : {}),
    ...(url ? { url } : {}),
  }
}

function projectAdvisoryRecord(rawEntry) {
  if (!isPlainObject(rawEntry) || typeof rawEntry.verdict !== 'string') return null
  const rawGaps = Array.isArray(rawEntry.gapsToAdd)
    ? rawEntry.gapsToAdd
    : (Array.isArray(rawEntry.gaps) ? rawEntry.gaps : (Array.isArray(rawEntry.topGaps) ? rawEntry.topGaps : null))
  const projectedGaps = rawGaps ? rawGaps.slice(0, 16).map(projectAdvisoryGap).filter(Boolean) : null
  const rawTradeoffs = rawEntry.adjustmentsAndTradeoffs ?? rawEntry.tradeoffs ?? rawEntry.topTradeoffs
  const projectedTradeoffs = isPlainObject(rawTradeoffs)
    ? { ...rawTradeoffs }
    : (Array.isArray(rawTradeoffs) ? rawTradeoffs.slice(0, 16).map(projectAdvisoryTradeoff).filter(Boolean) : null)
  const rawRisks = Array.isArray(rawEntry.risks)
    ? rawEntry.risks
    : (Array.isArray(rawEntry.topRisks) ? rawEntry.topRisks : null)
  const projectedRisks = rawRisks ? rawRisks.slice(0, 16).map(projectAdvisoryRisk).filter(Boolean) : null
  const projectedRecs = Array.isArray(rawEntry.recommendations)
    ? rawEntry.recommendations.slice(0, 16).map(projectAdvisoryRecommendation).filter(Boolean)
    : null
  const projectedResources = Array.isArray(rawEntry.recommendedResources)
    ? rawEntry.recommendedResources.slice(0, 16).map(projectAdvisoryResource).filter(Boolean)
    : null
  const rawFindings = Array.isArray(rawEntry.criticalFindings)
    ? rawEntry.criticalFindings
    : (Array.isArray(rawEntry.topFindings) ? rawEntry.topFindings : [])
  return {
    ok: rawEntry.ok !== false && rawEntry.verdict !== 'ERROR',
    verdict: rawEntry.verdict,
    planHash: typeof rawEntry.planHash === 'string' ? rawEntry.planHash : null,
    summary: clipText(String(rawEntry.summary ?? ''), 1_000),
    verifiedPaths: Array.isArray(rawEntry.verifiedPaths)
      ? rawEntry.verifiedPaths.slice(0, 64).map(p => clipText(String(p ?? ''), 260))
      : [],
    criticalFindings: rawFindings.slice(0, 12).map(f => ({
      area: clipText(String(f?.area ?? 'general'), 80),
      ...(typeof f?.lens === 'string' && f.lens ? { lens: clipText(f.lens, 40) } : {}),
      message: clipText(String(f?.message ?? ''), 400),
      ...(typeof f?.evidence === 'string' && f.evidence ? { evidence: clipText(f.evidence, 300) } : {}),
    })),
    warnings: Array.isArray(rawEntry.warnings)
      ? rawEntry.warnings.slice(0, 12).map(w => clipText(String(w ?? ''), 400))
      : [],
    openQuestions: Array.isArray(rawEntry.openQuestions)
      ? rawEntry.openQuestions.slice(0, 12).map(q => clipText(String(q ?? ''), 400))
      : [],
    ...(typeof rawEntry.reportName === 'string' && rawEntry.reportName ? { reportName: reportBaseName(rawEntry.reportName) } : {}),
    ...(Array.isArray(rawEntry.lensesApplied)
      ? { lensesApplied: rawEntry.lensesApplied.slice(0, 12).map(l => clipText(String(l ?? ''), 40)).filter(Boolean) }
      : {}),
    ...(typeof rawEntry.stance === 'string' && rawEntry.stance ? { stance: clipText(rawEntry.stance, 60) } : {}),
    ...(typeof rawEntry.confidence === 'number' && Number.isFinite(rawEntry.confidence)
      ? { confidence: rawEntry.confidence }
      : (typeof rawEntry.confidence === 'string' && rawEntry.confidence ? { confidence: clipText(rawEntry.confidence, 24) } : {})),
    ...(Array.isArray(rawEntry.strengths) ? { strengths: rawEntry.strengths.slice(0, 16).map(s => clipText(String(s ?? ''), 400)) } : {}),
    ...(projectedGaps ? { gaps: projectedGaps, gapsToAdd: projectedGaps } : {}),
    ...(projectedTradeoffs
      ? {
        tradeoffs: projectedTradeoffs,
        adjustmentsAndTradeoffs: projectedTradeoffs,
      }
      : {}),
    ...(projectedRisks ? { risks: projectedRisks } : {}),
    ...(projectedRecs ? { recommendations: projectedRecs } : {}),
    ...(Array.isArray(rawEntry.challengeQuestions) ? { challengeQuestions: rawEntry.challengeQuestions.slice(0, 16).map(s => clipText(String(s ?? ''), 400)) } : {}),
    ...(projectedResources ? { recommendedResources: projectedResources } : {}),
    childId: typeof rawEntry.childId === 'string' ? rawEntry.childId : null,
    modelLabel: typeof rawEntry.modelLabel === 'string' ? clipText(rawEntry.modelLabel, 120) : null,
    error: typeof rawEntry.error === 'string' && rawEntry.error ? clipText(rawEntry.error, 400) : null,
    at: typeof rawEntry.at === 'string' ? rawEntry.at : null,
  }
}

function projectBlockerEntry(item) {
  if (!isPlainObject(item)) return null
  const id = typeof item.id === 'string' && item.id.trim() ? clipText(item.id.trim(), 64) : null
  const rawAssertionId = item.assertionId ?? item.assertion_id
  const assertionId = typeof rawAssertionId === 'string' && rawAssertionId.trim() ? clipText(rawAssertionId.trim(), 64) : null
  const message = typeof item.message === 'string' ? clipText(item.message.trim(), 600) : ''
  if (!id && !assertionId && !message) return null
  return {
    ...(id ? { id } : {}),
    ...(assertionId ? { assertionId } : {}),
    ...(typeof item.severity === 'string' && item.severity.trim() ? { severity: clipText(item.severity.trim(), 40) } : {}),
    ...(typeof item.status === 'string' && item.status.trim() ? { status: clipText(item.status.trim(), 40) } : {}),
    ...(typeof item.fingerprint === 'string' && item.fingerprint.trim() ? { fingerprint: clipText(item.fingerprint.trim(), 200) } : {}),
    ...(Number.isInteger(item.firstRound) && item.firstRound >= 0 ? { firstRound: item.firstRound } : {}),
    ...(Number.isInteger(item.lastRound) && item.lastRound >= 0 ? { lastRound: item.lastRound } : {}),
    ...(Number.isInteger(item.firstSeenRound) && item.firstSeenRound >= 0 ? { firstSeenRound: item.firstSeenRound } : {}),
    ...(Number.isInteger(item.lastSeenRound) && item.lastSeenRound >= 0 ? { lastSeenRound: item.lastSeenRound } : {}),
    ...(Number.isInteger(item.resolvedInRound) && item.resolvedInRound >= 0 ? { resolvedInRound: item.resolvedInRound } : {}),
    ...(Number.isInteger(item.round) && item.round >= 0 ? { round: item.round } : {}),
    ...(typeof item.fileLine === 'string' && item.fileLine.trim() ? { fileLine: clipText(item.fileLine.trim(), 260) } : {}),
    message,
  }
}

function projectBlockerLedger(raw) {
  if (Array.isArray(raw)) {
    return raw.slice(0, 64).map(projectBlockerEntry).filter(Boolean)
  }
  if (!isPlainObject(raw)) return null
  const entries = Array.isArray(raw.entries)
    ? raw.entries.slice(0, 64).map(projectBlockerEntry).filter(Boolean)
    : (Array.isArray(raw.items) ? raw.items.slice(0, 64).map(projectBlockerEntry).filter(Boolean) : [])
  return {
    entries,
    ...(Number.isInteger(raw.round) && raw.round >= 0 ? { round: raw.round } : {}),
    ...(typeof raw.milestoneId === 'string' && raw.milestoneId.trim() ? { milestoneId: clipText(raw.milestoneId.trim(), 64) } : {}),
    ...(typeof raw.headSha === 'string' && raw.headSha.trim() ? { headSha: raw.headSha.trim().slice(0, 80) } : {}),
    ...(typeof raw.prevHeadSha === 'string' && raw.prevHeadSha.trim() ? { prevHeadSha: raw.prevHeadSha.trim().slice(0, 80) } : {}),
    ...(isPlainObject(raw.counts) ? { counts: { ...raw.counts } } : {}),
    ...(typeof raw.scopeDriftWarning === 'boolean'
      ? { scopeDriftWarning: raw.scopeDriftWarning }
      : (typeof raw.scopeDriftWarning === 'string' && raw.scopeDriftWarning.trim()
        ? { scopeDriftWarning: clipText(raw.scopeDriftWarning.trim(), 400) }
        : {})),
    ...(Array.isArray(raw.scopeDriftReasons)
      ? { scopeDriftReasons: raw.scopeDriftReasons.slice(0, 16).map(s => clipText(String(s ?? ''), 400)) }
      : {}),
    ...(Array.isArray(raw.unrelatedBlockers)
      ? { unrelatedBlockers: raw.unrelatedBlockers.slice(0, 16).map(s => clipText(String(s ?? ''), 400)) }
      : {}),
    ...(Number.isInteger(raw.resolvedCount) && raw.resolvedCount >= 0 ? { resolvedCount: raw.resolvedCount } : {}),
    ...(Number.isInteger(raw.unresolvedCount) && raw.unresolvedCount >= 0 ? { unresolvedCount: raw.unresolvedCount } : {}),
    ...(typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
  }
}

function projectHostGate(raw) {
  if (!isPlainObject(raw)) return null
  return {
    status: typeof raw.status === 'string' ? raw.status : (raw.passed === false ? 'fail' : (raw.passed === true ? 'pass' : 'skipped')),
    passed: typeof raw.passed === 'boolean' ? raw.passed : raw.status !== 'fail' && raw.status !== 'error',
    ...(typeof raw.source === 'string' && raw.source ? { source: raw.source } : {}),
    ranAt: raw.ranAt ?? null,
    durationMs: typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? raw.durationMs : null,
    headSha: typeof raw.headSha === 'string' ? raw.headSha : null,
    ...(typeof raw.runId === 'string' && raw.runId ? { runId: raw.runId } : {}),
    commands: Array.isArray(raw.commands) ? raw.commands.slice(0, 16) : [],
    failedCommands: Array.isArray(raw.failedCommands) ? raw.failedCommands.slice(0, 16).map(c => clipText(String(c ?? ''), 300)) : [],
    reportName: reportBaseName(raw.reportName ?? raw.reportPath),
    ...(typeof raw.reason === 'string' && raw.reason ? { reason: clipText(raw.reason, 400) } : {}),
    summary: clipText(String(raw.summary ?? ''), 1_000),
  }
}

function projectValidationFindings(raw) {
  if (!Array.isArray(raw)) return null
  return raw.slice(0, 32).filter(isPlainObject).map(item => ({
    ...(typeof item.id === 'string' && item.id ? { id: clipText(item.id, 64) } : {}),
    ...(typeof (item.assertionId ?? item.assertion_id) === 'string' && (item.assertionId ?? item.assertion_id)
      ? { assertionId: clipText(item.assertionId ?? item.assertion_id, 64) }
      : {}),
    severity: typeof item.severity === 'string' ? item.severity : 'warning',
    ...(typeof (item.fileLine ?? item.file_line) === 'string' && (item.fileLine ?? item.file_line)
      ? { fileLine: clipText(item.fileLine ?? item.file_line, 260) }
      : {}),
    ...(typeof item.file === 'string' && item.file ? { file: clipText(item.file, 260) } : {}),
    ...(Number.isInteger(item.line) ? { line: item.line } : {}),
    message: clipText(String(item.message ?? item.summary ?? ''), 600),
  }))
}

function projectPlanningStats(plan) {
  const raw = isPlainObject(plan?.planningStats) ? plan.planningStats : null
  const pendingAskInFlight = Boolean(plan?.pendingAskInFlight && plan?.phase === 'planning' && !plan?.approved)
  if (!raw && !pendingAskInFlight) return null
  const lastClar = isPlainObject(raw?.lastClarifications)
    ? {
      ...(typeof raw.lastClarifications.status === 'string' ? { status: raw.lastClarifications.status } : {}),
      summary: clipText(String(raw.lastClarifications.summary ?? ''), 2_000),
      answeredCount: Number.isInteger(raw.lastClarifications.answeredCount) && raw.lastClarifications.answeredCount >= 0
        ? raw.lastClarifications.answeredCount
        : 0,
      skippedCount: Number.isInteger(raw.lastClarifications.skippedCount) && raw.lastClarifications.skippedCount >= 0
        ? raw.lastClarifications.skippedCount
        : 0,
      ...(raw.lastClarifications.cancelled ? { cancelled: true } : {}),
      ...(Array.isArray(raw.lastClarifications.decisions) && raw.lastClarifications.decisions.length > 0
        ? { decisions: raw.lastClarifications.decisions.slice(0, 24).map(d => clipText(String(d ?? ''), 400)) }
        : {}),
      ...(Array.isArray(raw.lastClarifications.assumptions) && raw.lastClarifications.assumptions.length > 0
        ? { assumptions: raw.lastClarifications.assumptions.slice(0, 24).map(a => clipText(String(a ?? ''), 400)) }
        : {}),
      at: typeof raw.lastClarifications.at === 'string' ? raw.lastClarifications.at : null,
    }
    : (typeof raw?.lastClarifications === 'string' && raw.lastClarifications.trim()
      ? { summary: clipText(raw.lastClarifications.trim(), 2_000), answeredCount: 0, skippedCount: 0, at: null }
      : null)
  const lastAdvisory = projectAdvisoryRecord(raw?.lastAdvisory) ?? projectAdvisoryRecord(raw?.lastCritic)
  const advisoryRuns = Number.isInteger(raw?.advisoryRuns) && raw.advisoryRuns >= 0
    ? raw.advisoryRuns
    : (Number.isInteger(raw?.advisorRuns) && raw.advisorRuns >= 0
      ? raw.advisorRuns
      : (Number.isInteger(raw?.criticRuns) && raw.criticRuns >= 0 ? raw.criticRuns : 0))
  const advisoryLoopsUsed = Number.isInteger(raw?.advisoryLoopsUsed) && raw.advisoryLoopsUsed >= 0
    ? raw.advisoryLoopsUsed
    : (Number.isInteger(raw?.advisorLoopsUsed) && raw.advisorLoopsUsed >= 0
      ? raw.advisorLoopsUsed
      : (Number.isInteger(raw?.criticLoopsUsed) && raw.criticLoopsUsed >= 0 ? raw.criticLoopsUsed : 0))
  const advisoryElapsedMs = Number.isInteger(raw?.advisoryElapsedMs) && raw.advisoryElapsedMs >= 0
    ? raw.advisoryElapsedMs
    : (Number.isInteger(raw?.advisorElapsedMs) && raw.advisorElapsedMs >= 0
      ? raw.advisorElapsedMs
      : (Number.isInteger(raw?.criticElapsedMs) && raw.criticElapsedMs >= 0 ? raw.criticElapsedMs : 0))
  return {
    researchRuns: Number.isInteger(raw?.researchRuns) && raw.researchRuns >= 0 ? raw.researchRuns : 0,
    catalogSearches: Number.isInteger(raw?.catalogSearches) && raw.catalogSearches >= 0 ? raw.catalogSearches : 0,
    researchArtifact: typeof raw?.researchArtifact === 'string' && raw.researchArtifact ? raw.researchArtifact : null,
    qualityRetries: Number.isInteger(raw?.qualityRetries) && raw.qualityRetries >= 0 ? raw.qualityRetries : 0,
    clarificationsAsked: Number.isInteger(raw?.clarificationsAsked) && raw.clarificationsAsked >= 0 ? raw.clarificationsAsked : 0,
    interviewDismissed: Boolean(raw?.interviewDismissed),
    interviewNudged: Boolean(raw?.interviewNudged),
    pendingAskInFlight,
    lastClarifications: lastClar,
    criticRuns: advisoryRuns,
    criticLoopsUsed: advisoryLoopsUsed,
    lastCritic: lastAdvisory,
    advisoryRuns,
    advisoryLoopsUsed,
    advisoryElapsedMs,
    lastAdvisory,
    planningStartedAt: typeof raw?.planningStartedAt === 'string' ? raw.planningStartedAt : null,
    planningStartedAtMs: Number.isInteger(raw?.planningStartedAtMs) && raw.planningStartedAtMs >= 0 ? raw.planningStartedAtMs : null,
    planningBudgetMs: Number.isInteger(raw?.planningBudgetMs) && raw.planningBudgetMs >= 0 ? raw.planningBudgetMs : 0,
    researchElapsedMs: Number.isInteger(raw?.researchElapsedMs) && raw.researchElapsedMs >= 0 ? raw.researchElapsedMs : 0,
    criticElapsedMs: advisoryElapsedMs,
  }
}

const VALID_PLANNING_STATES_PROJ = new Set(['drafting', 'researching', 'validating', 'advising', 'critiquing', 'card_open', 'resumable', 'stalled'])

function projectPlanningState(plan) {
  if (plan?.phase !== 'planning') return null
  return VALID_PLANNING_STATES_PROJ.has(plan.planningState) ? plan.planningState : 'drafting'
}

function projectPendingReview(plan) {
  const raw = isPlainObject(plan?.pendingReview) ? plan.pendingReview : null
  if (!raw || typeof raw.candidatePlanHash !== 'string' || !raw.candidatePlanHash) return null
  const rawAdvisory = isPlainObject(raw.advisory) && typeof raw.advisory.verdict === 'string'
    ? raw.advisory
    : (isPlainObject(raw.advisoryCritic) && typeof raw.advisoryCritic.verdict === 'string' ? raw.advisoryCritic : null)
  const pendingFindings = Array.isArray(rawAdvisory?.topFindings)
    ? rawAdvisory.topFindings
    : (Array.isArray(rawAdvisory?.criticalFindings) ? rawAdvisory.criticalFindings : null)
  const pendingGapsRaw = Array.isArray(rawAdvisory?.topGaps)
    ? rawAdvisory.topGaps
    : (Array.isArray(rawAdvisory?.gapsToAdd) ? rawAdvisory.gapsToAdd : (Array.isArray(rawAdvisory?.gaps) ? rawAdvisory.gaps : null))
  const pendingGaps = pendingGapsRaw ? pendingGapsRaw.slice(0, 6).map(projectAdvisoryGap).filter(Boolean) : null
  const pendingRisksRaw = Array.isArray(rawAdvisory?.topRisks)
    ? rawAdvisory.topRisks
    : (Array.isArray(rawAdvisory?.risks) ? rawAdvisory.risks : null)
  const pendingRisks = pendingRisksRaw ? pendingRisksRaw.slice(0, 6).map(projectAdvisoryRisk).filter(Boolean) : null
  const pendingTradeoffsRaw = Array.isArray(rawAdvisory?.topTradeoffs)
    ? rawAdvisory.topTradeoffs
    : (Array.isArray(rawAdvisory?.adjustmentsAndTradeoffs)
      ? rawAdvisory.adjustmentsAndTradeoffs
      : (Array.isArray(rawAdvisory?.tradeoffs) ? rawAdvisory.tradeoffs : null))
  const pendingTradeoffs = pendingTradeoffsRaw ? pendingTradeoffsRaw.slice(0, 6).map(projectAdvisoryTradeoff).filter(Boolean) : null
  const ac = rawAdvisory
    ? {
      verdict: rawAdvisory.verdict,
      planHash: typeof rawAdvisory.planHash === 'string' ? rawAdvisory.planHash : null,
      summary: clipText(String(rawAdvisory.summary ?? ''), 1_000),
      criticalFindingsCount: pendingFindings ? pendingFindings.length : 0,
      warningsCount: Array.isArray(rawAdvisory.warnings) ? rawAdvisory.warnings.length : 0,
      ...(typeof rawAdvisory.reportName === 'string' && rawAdvisory.reportName ? { reportName: reportBaseName(rawAdvisory.reportName) } : {}),
      ...(Array.isArray(rawAdvisory.lensesApplied)
        ? { lensesApplied: rawAdvisory.lensesApplied.slice(0, 12).map(l => clipText(String(l ?? ''), 40)).filter(Boolean) }
        : {}),
      ...(typeof rawAdvisory.stance === 'string' && rawAdvisory.stance ? { stance: clipText(rawAdvisory.stance, 60) } : {}),
      ...(typeof rawAdvisory.confidence === 'number' && Number.isFinite(rawAdvisory.confidence)
        ? { confidence: rawAdvisory.confidence }
        : (typeof rawAdvisory.confidence === 'string' && rawAdvisory.confidence ? { confidence: clipText(rawAdvisory.confidence, 24) } : {})),
      ...(pendingFindings ? { topFindings: pendingFindings.slice(0, 6) } : {}),
      ...(pendingGaps ? { topGaps: pendingGaps } : {}),
      ...(pendingRisks ? { topRisks: pendingRisks } : {}),
      ...(pendingTradeoffs ? { topTradeoffs: pendingTradeoffs } : {}),
      ...(Array.isArray(rawAdvisory.recommendations) ? { recommendations: rawAdvisory.recommendations.slice(0, 8).map(projectAdvisoryRecommendation).filter(Boolean) } : {}),
      ...(Array.isArray(rawAdvisory.strengths) ? { strengths: rawAdvisory.strengths.slice(0, 6) } : {}),
      ...(Array.isArray(rawAdvisory.challengeQuestions) ? { challengeQuestions: rawAdvisory.challengeQuestions.slice(0, 6) } : {}),
      ...(Array.isArray(rawAdvisory.recommendedResources) ? { recommendedResources: rawAdvisory.recommendedResources.slice(0, 8).map(projectAdvisoryResource).filter(Boolean) } : {}),
      ...(pendingRisks ? { risksCount: pendingRisks.length } : {}),
      ...(Array.isArray(rawAdvisory.recommendations) ? { recommendationsCount: rawAdvisory.recommendations.length } : {}),
      at: typeof rawAdvisory.at === 'string' ? rawAdvisory.at : null,
    }
    : null
  const rawProp = isPlainObject(raw.proposal) ? raw.proposal : null
  const proposal = rawProp
    ? {
      title: clipText(String(rawProp.title ?? ''), 200),
      summary: clipText(String(rawProp.summary ?? ''), 800),
      basePlanHash: typeof rawProp.basePlanHash === 'string' ? rawProp.basePlanHash : null,
    }
    : null
  const bypassed = raw.advisorBypassedByLoopCap === true || raw.criticBypassedByLoopCap === true
  const inFlightAdvisorNow = plan?.phase === 'planning' && Boolean(plan?.inFlightAdvisor || plan?.inFlightCritic)
  return {
    candidatePlanHash: raw.candidatePlanHash,
    ...(proposal ? { proposal } : {}),
    status: typeof raw.status === 'string' ? raw.status : 'resumable',
    ...(bypassed ? { criticBypassedByLoopCap: true, advisorBypassedByLoopCap: true } : {}),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    advisoryCritic: ac,
    advisory: ac,
    inFlightCritic: inFlightAdvisorNow,
    inFlightAdvisor: inFlightAdvisorNow,
  }
}

function projectPlanningDiagnostics(plan) {
  const raw = isPlainObject(plan?.planningDiagnostics) ? plan.planningDiagnostics : null
  if (!raw) return null
  return {
    gate: typeof raw.gate === 'string' ? raw.gate : null,
    detail: clipText(String(raw.detail ?? ''), 800),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    elapsedMs: Number.isInteger(raw.elapsedMs) && raw.elapsedMs >= 0 ? raw.elapsedMs : 0,
    lastCriticVerdict: typeof raw.lastCriticVerdict === 'string' ? raw.lastCriticVerdict : null,
    ...(typeof raw.lastAdvisorVerdict === 'string' && raw.lastAdvisorVerdict ? { lastAdvisorVerdict: raw.lastAdvisorVerdict } : {}),
    ...(Array.isArray(raw.qualityWarnings)
      ? { qualityWarnings: raw.qualityWarnings.slice(0, 12).map(w => clipText(String(w ?? ''), 400)) }
      : {}),
  }
}

export function buildMissionWireView(plan, {
  maxWorkers = 2,
  maxValidationRounds = 3,
  keptWorktreesCount = 0,
  now = Date.now,
} = {}) {
  if (!plan) return null
  ensureLegacyMilestones(plan)
  const { runningWorkers, runningValidators, runningResearch, runningCritics, stoppingUnconfirmed } = jobCountsOf(plan)
  return {
    id: plan.id,
    title: plan.title ?? null,
    objective: plan.objective,
    summary: typeof plan.summary === 'string' && plan.summary ? clipText(plan.summary, 8_000) : null,
    phase: plan.phase,
    paused: Boolean(plan.paused),
    blockedReason: isPlainObject(plan.blockedReason)
      ? { code: String(plan.blockedReason.code ?? 'blocked'), message: clipText(String(plan.blockedReason.message ?? ''), 400) }
      : null,
    approved: Boolean(plan.approved),
    planVersion: Number.isInteger(plan.planVersion) ? plan.planVersion : 0,
    planHash: plan.planHash ?? null,
    approvedAt: plan.approvedAt ?? null,
    pendingReapproval: Boolean(plan.pendingReapproval),
    validationMode: plan.validationMode === 'single' ? 'single' : 'dual',
    planVersions: (Array.isArray(plan.planVersions) ? plan.planVersions : []).map(v => ({
      version: v.version,
      planHash: v.planHash ?? null,
      approvedAt: v.approvedAt ?? null,
      artifactName: v.artifactName ?? `plan-v${v.version}.md`,
    })),
    approvedRoutingSnapshot: isPlainObject(plan.approvedRoutingSnapshot)
      ? {
        lead: projectRoute(plan.approvedRoutingSnapshot.lead),
        workerPool: Array.isArray(plan.approvedRoutingSnapshot.workerPool)
          ? plan.approvedRoutingSnapshot.workerPool.map(projectRoute).filter(Boolean)
          : [],
        validator: projectRoute(plan.approvedRoutingSnapshot.validator),
        maxValidationRounds: Number.isInteger(plan.approvedRoutingSnapshot.maxValidationRounds)
          ? plan.approvedRoutingSnapshot.maxValidationRounds
          : (plan.maxValidationRounds ?? maxValidationRounds),
      }
      : null,
    maxWorkers,
    runningWorkers,
    runningValidators,
    runningResearch,
    runningCritics,
    stoppingUnconfirmed,
    activeJobs: projectActiveJobs(plan),
    recentJobs: projectRecentJobs(plan),
    roundsUsed: plan.roundsUsed ?? 0,
    attemptsRun: plan.attemptsRun ?? 0,
    maxValidationRounds: plan.maxValidationRounds ?? maxValidationRounds,
    lastValidation: plan.lastValidation
      ? {
        validatorName: plan.lastValidation.validatorName ?? null,
        validatorKind: plan.lastValidation.validatorKind ?? null,
        childId: plan.lastValidation.childId ?? null,
        childIds: isPlainObject(plan.lastValidation.childIds)
          ? {
            scrutiny: plan.lastValidation.childIds.scrutiny ?? null,
            userTesting: plan.lastValidation.childIds.userTesting ?? null,
          }
          : null,
        milestoneId: plan.lastValidation.milestoneId ?? null,
        verdict: plan.lastValidation.verdict ?? null,
        stopReason: plan.lastValidation.stopReason ?? null,
        summary: plan.lastValidation.summary ?? null,
        blockers: Array.isArray(plan.lastValidation.blockers)
          ? plan.lastValidation.blockers.slice(0, 20).map(item => clipText(String(item ?? ''), 400))
          : [],
        notes: Array.isArray(plan.lastValidation.notes)
          ? plan.lastValidation.notes.slice(0, 20).map(item => clipText(String(item ?? ''), 400))
          : [],
        assertionResults: Array.isArray(plan.lastValidation.assertionResults)
          ? plan.lastValidation.assertionResults.slice(0, 64).map(item => ({
            id: String(item?.id ?? ''),
            status: String(item?.status ?? 'pending'),
            evidence: clipText(String(item?.evidence ?? ''), 400),
          }))
          : [],
        ...(Array.isArray(plan.lastValidation.adversarialChecks)
          ? {
            adversarialChecks: plan.lastValidation.adversarialChecks
              .filter(item => typeof item === 'string' && item.trim())
              .slice(0, 24)
              .map(item => clipText(item.trim(), 400)),
          }
          : {}),
        ...(typeof plan.lastValidation.sameModelAsWorker === 'boolean'
          ? { sameModelAsWorker: plan.lastValidation.sameModelAsWorker }
          : {}),
        ...(projectHostGate(plan.lastValidation.hostGate)
          ? { hostGate: projectHostGate(plan.lastValidation.hostGate) }
          : {}),
        ...(projectValidationFindings(plan.lastValidation.findings)
          ? { findings: projectValidationFindings(plan.lastValidation.findings) }
          : {}),
        ...(projectBlockerLedger(plan.lastValidation.blockerLedger)
          ? { blockerLedger: projectBlockerLedger(plan.lastValidation.blockerLedger) }
          : {}),
        ...(typeof plan.lastValidation.scopeDriftWarning === 'boolean'
          ? { scopeDriftWarning: plan.lastValidation.scopeDriftWarning }
          : (typeof plan.lastValidation.scopeDriftWarning === 'string' && plan.lastValidation.scopeDriftWarning.trim()
            ? { scopeDriftWarning: clipText(plan.lastValidation.scopeDriftWarning.trim(), 400) }
            : (Array.isArray(plan.lastValidation.scopeDriftWarning)
              ? { scopeDriftWarning: plan.lastValidation.scopeDriftWarning.slice(0, 16).map(s => clipText(String(s ?? ''), 300)) }
              : {}))),
        ...(Array.isArray(plan.lastValidation.scopeDriftReasons)
          ? { scopeDriftReasons: plan.lastValidation.scopeDriftReasons.slice(0, 16).map(s => clipText(String(s ?? ''), 300)) }
          : {}),
        // Never fall back to snapshotPath: candidate snapshots are named
        // `<sessionKey>-candidate-…` and the artifact route rejects that prefix.
        reportName: reportBaseName(plan.lastValidation.reportName),
        round: plan.lastValidation.round ?? null,
        attempt: plan.lastValidation.attempt ?? null,
        cycle: plan.lastValidation.cycle ?? null,
        at: plan.lastValidation.at ?? null,
      }
      : null,
    tasks: (plan.tasks ?? []).map(task => projectTask(task, now())),
    blockedTasksCount: (() => {
      const byId = new Map((plan.tasks ?? []).map(t => [t.id, t]))
      return (plan.tasks ?? []).filter(t => t.status === 'blocked' && !isTaskResolvedHelper(t, byId)).length
    })(),
    ...(projectBlockerLedger(plan.blockerLedger) ? { blockerLedger: projectBlockerLedger(plan.blockerLedger) } : {}),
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
        ...(assertion.synthesized === true ? { synthesized: true } : {}),
        status: summary.get(assertion.id)?.status ?? 'pending',
        evidence: summary.get(assertion.id)?.evidence ?? '',
      }))
    })(),
    validationHistory: (plan.validationHistory ?? []).slice(-MAX_VALIDATION_HISTORY).map(entry => ({
      kind: entry?.kind ?? null,
      validatorKind: entry?.validatorKind ?? entry?.kind ?? null,
      validatorName: entry?.validatorName ?? null,
      childId: entry?.childId ?? null,
      childIds: isPlainObject(entry?.childIds)
        ? {
          scrutiny: entry.childIds.scrutiny ?? null,
          userTesting: entry.childIds.userTesting ?? null,
        }
        : null,
      verdict: entry?.verdict ?? null,
      milestoneId: entry?.milestoneId ?? null,
      round: entry?.round ?? null,
      attempt: entry?.attempt ?? null,
      headSha: entry?.headSha ?? null,
      stopReason: entry?.stopReason ?? null,
      summary: clipText(String(entry?.summary ?? ''), 400),
      reportName: reportBaseName(entry?.reportName),
      durationMs: Number.isFinite(Number(entry?.durationMs)) ? Number(entry.durationMs) : null,
      route: entry?.route ?? null,
      at: entry?.at ?? null,
    })),
    validationBudget: (() => {
      const scope = plan.validationBudget?.scope === 'mission' ? 'mission' : 'milestone'
      const max = Number.isInteger(plan.maxValidationRounds) ? plan.maxValidationRounds : maxValidationRounds
      const target = currentValidationBudgetTarget(plan)
      const activeKey = scope === 'mission' ? '__mission__' : target.key
      const active = validationBudgetState(plan, activeKey, { defaultMax: max })
      const s = active.kinds?.scrutiny ?? null
      const ut = active.kinds?.user_testing ?? null
      return {
        scope,
        maxRounds: max,
        used: Number.isInteger(plan.attemptsRun) ? plan.attemptsRun : 0,
        rounds: Number.isInteger(plan.roundsUsed) ? plan.roundsUsed : 0,
        // The bucket the next mission_validate draws from: the only numbers that
        // can legitimately be compared against `maxRounds`.
        activeKey: target.cumulative ? null : target.milestoneId,
        activeMilestoneId: target.milestoneId,
        activeCumulative: target.cumulative,
        activeUsed: Math.max(active.attempts, active.rounds),
        activeRounds: active.rounds,
        activeAttempts: active.attempts,
        activeMax: active.max,
        activeExhausted: active.exhausted,
        ...(s && ut ? {
          activeKinds: {
            scrutiny: {
              attempts: s.attempts,
              rounds: s.rounds,
              max: s.max,
              remaining: s.remaining,
              exhausted: s.exhausted,
            },
            user_testing: {
              attempts: ut.attempts,
              rounds: ut.rounds,
              max: ut.max,
              remaining: ut.remaining,
              exhausted: ut.exhausted,
            },
          },
        } : {}),
      }
    })(),
    scrutinyValidation: plan.scrutinyValidation ?? null,
    userTestingValidation: plan.userTestingValidation ?? null,
    artifactsDir: plan.artifactsDir ?? null,
    designOptions: Array.isArray(plan.designOptions)
      ? plan.designOptions.slice(0, 12).map(opt => ({
        title: clipText(String(opt?.title ?? ''), 180),
        summary: clipText(String(opt?.summary ?? ''), 2_000),
        pros: Array.isArray(opt?.pros) ? opt.pros.slice(0, 12).map(p => clipText(String(p ?? ''), 400)) : [],
        cons: Array.isArray(opt?.cons) ? opt.cons.slice(0, 12).map(c => clipText(String(c ?? ''), 400)) : [],
        chosen: Boolean(opt?.chosen),
      }))
      : [],
    risks: Array.isArray(plan.risks)
      ? plan.risks.slice(0, 24).map(item => ({
        risk: clipText(String(item?.risk ?? ''), 1_000),
        mitigation: clipText(String(item?.mitigation ?? ''), 1_000),
      }))
      : [],
    capabilities: isPlainObject(plan.capabilities)
      ? {
        mode: plan.capabilities.mode === 'workers-only' || plan.capabilities.mode === 'off' ? plan.capabilities.mode : 'strict',
        toolGroups: Array.isArray(plan.capabilities.toolGroups) ? [...plan.capabilities.toolGroups] : [],
        extraTools: Array.isArray(plan.capabilities.extraTools) ? [...plan.capabilities.extraTools] : [],
        skills: Array.isArray(plan.capabilities.skills) ? [...plan.capabilities.skills] : [],
        hiddenGroups: Array.isArray(plan.capabilities.hiddenGroups)
          ? plan.capabilities.hiddenGroups.slice(0, 64).map(g => ({
            id: String(g?.id ?? 'other'),
            toolCount: Number.isInteger(g?.toolCount) ? g.toolCount : 0,
            estimatedTokens: Number.isInteger(g?.estimatedTokens) ? g.estimatedTokens : 0,
          }))
          : [],
        ...(Number.isInteger(plan.capabilities.estimatedActiveTokens)
          ? { estimatedActiveTokens: plan.capabilities.estimatedActiveTokens }
          : {}),
        ...(Number.isInteger(plan.capabilities.estimatedSavedTokens)
          ? { estimatedSavedTokens: plan.capabilities.estimatedSavedTokens }
          : {}),
        reason: typeof plan.capabilities.reason === 'string' && plan.capabilities.reason
          ? clipText(plan.capabilities.reason, 600)
          : null,
      }
      : null,
    capabilityGrants: Array.isArray(plan.capabilityGrants)
      ? plan.capabilityGrants.slice(-64).map(grant => ({
        id: String(grant?.id ?? 'grant'),
        at: String(grant?.at ?? ''),
        target: String(grant?.target ?? 'lead'),
        grantedBy: grant?.grantedBy === 'user' ? 'user' : 'lead',
        addedToolGroups: Array.isArray(grant?.addedToolGroups) ? [...grant.addedToolGroups] : [],
        addedTools: Array.isArray(grant?.addedTools) ? [...grant.addedTools] : [],
        addedSkills: Array.isArray(grant?.addedSkills) ? [...grant.addedSkills] : [],
        personaSlug: typeof grant?.personaSlug === 'string' && grant.personaSlug ? grant.personaSlug : null,
        reason: clipText(String(grant?.reason ?? ''), 1_000),
      }))
      : [],
    repoMirror: isPlainObject(plan.repoMirror)
      ? {
        mode: plan.repoMirror.mode === 'on-seal' || plan.repoMirror.mode === 'off' ? plan.repoMirror.mode : 'on-approve',
        dir: typeof plan.repoMirror.dir === 'string' && plan.repoMirror.dir ? plan.repoMirror.dir : null,
        lastSyncedAt: typeof plan.repoMirror.lastSyncedAt === 'string' && plan.repoMirror.lastSyncedAt ? plan.repoMirror.lastSyncedAt : null,
        error: typeof plan.repoMirror.error === 'string' && plan.repoMirror.error ? clipText(plan.repoMirror.error, 400) : null,
      }
      : null,
    deepPlanning: Boolean(plan.deepPlanning),
    planningState: projectPlanningState(plan),
    planningBlockedReason: plan.phase === 'planning' && typeof plan.planningBlockedReason === 'string' ? plan.planningBlockedReason : null,
    planningDiagnostics: projectPlanningDiagnostics(plan),
    pendingReview: projectPendingReview(plan),
    inFlightCritic: Boolean((plan.inFlightCritic || plan.inFlightAdvisor) && plan.phase === 'planning'),
    inFlightAdvisor: Boolean((plan.inFlightAdvisor || plan.inFlightCritic) && plan.phase === 'planning'),
    planningStats: projectPlanningStats(plan),
    clarifications: isPlainObject(plan.clarifications)
      ? {
        status: String(plan.clarifications.status ?? ''),
        decisions: Array.isArray(plan.clarifications.decisions)
          ? plan.clarifications.decisions.slice(0, 24).map(d => clipText(String(d ?? ''), 400))
          : [],
        assumptions: Array.isArray(plan.clarifications.assumptions)
          ? plan.clarifications.assumptions.slice(0, 24).map(a => clipText(String(a ?? ''), 400))
          : [],
      }
      : null,
    keptWorktreesCount,
    createdAt: plan.createdAt ?? null,
    completedAt: plan.completedAt ?? null,
    finalSummary: plan.finalSummary ?? null,
    updatedAt: now(),
  }
}

function goalsService(ctx) {
  const goals = ctx.get('goals')
  return goals && typeof goals.get === 'function' ? goals : null
}

function ownedGoal(goals, agent, plan) {
  if (!goals || !plan?.goalId) return null
  const current = goals.get(agent)
  if (!current || current.id !== plan.goalId) return null
  return current
}

/** Goal UI synchronisation (create/pause/resume/edit/block/complete/clear). */
export function createGoalSync({
  ctx,
  now,
  persist,
  rootIsLive,
  getPlan,
  stopJob,
  ignore,
  getGoalMaxRounds = null,
  cancelInFlightCritic = null,
  applyLeadIsolation = null,
}) {
  const syncingGoals = new Set()
  const goalMaxRounds = () => {
    const raw = typeof getGoalMaxRounds === 'function' ? getGoalMaxRounds() : MISSION_GOAL_MAX_ROUNDS
    return Number.isSafeInteger(raw) && raw >= 1 ? raw : MISSION_GOAL_MAX_ROUNDS
  }

  function withGoalSync(agent, fn) {
    const goals = goalsService(ctx)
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
        maxGoalRounds: goalMaxRounds(),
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
          maxGoalRounds: current.roundsStarted + goalMaxRounds(),
        })
      }
      goals.resume(agent, { id: current.id, revision: current.revision })
      if (plan && plan.blockedReason !== null) {
        plan.blockedReason = null
        persist(agent, plan)
      }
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
            maxGoalRounds: current.roundsStarted + goalMaxRounds(),
          })
        }
        goals.resume(agent, { id: current.id, revision: current.revision })
      }
      if (plan && plan.blockedReason !== null) {
        plan.blockedReason = null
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
        try {
          goals.block(agent, { id: current.id, revision: current.revision }, { code, message })
          if (plan) {
            plan.blockedReason = { code, message }
            persist(agent, plan)
          }
          return
        } catch (error) {
          if (typeof goals.disarm === 'function') {
            try { goals.disarm(agent) } catch { /* ignore */ }
          }
          throw error
        }
      }
      if (current.activation === 'armed' && typeof goals.disarm === 'function') {
        goals.disarm(agent)
      }
      if (plan && code && !plan.blockedReason) {
        plan.blockedReason = { code, message }
        persist(agent, plan)
      }
    })
  }

  function syncGoalComplete(agent, plan) {
    withGoalSync(agent, goals => {
      const current = ownedGoal(goals, agent, plan)
      if (!current || current.phase === 'complete' || typeof goals.complete !== 'function') return
      goals.complete(agent, { id: current.id, revision: current.revision })
      if (plan && plan.blockedReason !== null) {
        plan.blockedReason = null
      }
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
      const resumeCheck = checkGoalResumeGuard({ plan, goal: change.goal, action: 'resume' })
      const driftedOnBudget = Boolean(resumeCheck && resumeCheck.allowed === false && resumeCheck.code === 'MISSION_GOAL_BUDGET_BLOCKED')
      const changed = plan.paused || plan.blockedReason !== null || (driftedOnBudget && plan.goalDriftWarning !== resumeCheck.reason)
      plan.paused = false
      plan.blockedReason = null
      if (driftedOnBudget) {
        plan.goalDriftWarning = resumeCheck.reason
      } else if (plan.goalDriftWarning) {
        plan.goalDriftWarning = null
      }
      if (changed) persist(agent, plan)
      return
    }
    if (change.operation === 'edit' && typeof change.goal?.objective === 'string') {
      const edited = stripGoalPrefix(change.goal.objective)
      const rendered = stripGoalPrefix(formatGoalObjective(plan))
      // Ignore edits that are just Mission re-rendering its own title/objective
      // (including >140-char clipped forms); only a real scope change revokes approval.
      if (edited && edited !== plan.objective && edited !== plan.title && edited !== rendered) {
        const wasApproved = plan.approved
        plan.objective = edited
        if (typeof cancelInFlightCritic === 'function') {
          try { cancelInFlightCritic(agent, 'goal_edited') } catch { /* best-effort */ }
        }
        if (wasApproved) {
          plan.approved = false
          plan.phase = 'planning'
          plan.pendingReapproval = true
          plan.planHash = null
          plan.approvedAt = null
          plan.planVersion = Number.isInteger(plan.planVersion) ? plan.planVersion : 0
        }
        if (plan.phase === 'planning' || wasApproved) {
          plan.planningState = 'drafting'
          plan.planningBlockedReason = null
          plan.planningDiagnostics = null
          plan.pendingReview = null
        }
        // Do NOT overwrite plan.title; invalidate prior validation pass so re-validation is required.
        plan.validationCycle++
        plan.validatedCycle = -1
        plan.lastValidation = null
        plan.lastValidationDiagnostic = false
        persist(agent, plan)
        if (wasApproved) {
          if (typeof applyLeadIsolation === 'function') {
            void Promise.resolve(applyLeadIsolation(agent, plan, 'lead_planning', { force: true })).catch(() => {})
          }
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

  return {
    syncGoalStart,
    syncGoalDisarm,
    syncGoalResume,
    syncGoalOnApprove,
    syncGoalPause,
    syncGoalBlock,
    syncGoalComplete,
    syncGoalClear,
    onGoalChanged,
  }
}

function isCasMismatchError(error) {
  if (!error) return false
  const code = String(error.code ?? '')
  const msg = String(error.message ?? '')
  return code === 'TASK_STALE_REVISION' || code === 'STALE_REVISION' || /revision|stale|conflict/i.test(msg)
}

/** Agent Teams Shared Task synchronisation with CAS retry/reopen. */
export function createTeamSync({ ctx }) {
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

  async function ensureTeamsEnabled(agent, signal, { autoEnableTeams = true } = {}) {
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

  return { ensureTeamsEnabled, syncTeamTaskOnStart, syncTeamTaskOnFinish }
}
