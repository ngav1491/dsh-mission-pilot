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
import { clipText, createMissionMessage, isPlainObject } from './util.js'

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
    } else if (job.role === 'planning_critic') {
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
  const lastCritic = isPlainObject(raw?.lastCritic) && typeof raw.lastCritic.verdict === 'string'
    ? {
      ok: raw.lastCritic.ok !== false && raw.lastCritic.verdict !== 'ERROR',
      verdict: raw.lastCritic.verdict,
      planHash: typeof raw.lastCritic.planHash === 'string' ? raw.lastCritic.planHash : null,
      summary: clipText(String(raw.lastCritic.summary ?? ''), 1_000),
      verifiedPaths: Array.isArray(raw.lastCritic.verifiedPaths)
        ? raw.lastCritic.verifiedPaths.slice(0, 64).map(p => clipText(String(p ?? ''), 260))
        : [],
      criticalFindings: Array.isArray(raw.lastCritic.criticalFindings)
        ? raw.lastCritic.criticalFindings.slice(0, 12).map(f => ({
          area: clipText(String(f?.area ?? 'general'), 80),
          message: clipText(String(f?.message ?? ''), 400),
          ...(typeof f?.evidence === 'string' && f.evidence ? { evidence: clipText(f.evidence, 300) } : {}),
        }))
        : [],
      warnings: Array.isArray(raw.lastCritic.warnings)
        ? raw.lastCritic.warnings.slice(0, 12).map(w => clipText(String(w ?? ''), 400))
        : [],
      openQuestions: Array.isArray(raw.lastCritic.openQuestions)
        ? raw.lastCritic.openQuestions.slice(0, 12).map(q => clipText(String(q ?? ''), 400))
        : [],
      childId: typeof raw.lastCritic.childId === 'string' ? raw.lastCritic.childId : null,
      modelLabel: typeof raw.lastCritic.modelLabel === 'string' ? clipText(raw.lastCritic.modelLabel, 120) : null,
      error: typeof raw.lastCritic.error === 'string' && raw.lastCritic.error ? clipText(raw.lastCritic.error, 400) : null,
      at: typeof raw.lastCritic.at === 'string' ? raw.lastCritic.at : null,
    }
    : null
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
    criticRuns: Number.isInteger(raw?.criticRuns) && raw.criticRuns >= 0 ? raw.criticRuns : 0,
    criticLoopsUsed: Number.isInteger(raw?.criticLoopsUsed) && raw.criticLoopsUsed >= 0 ? raw.criticLoopsUsed : 0,
    lastCritic,
    planningStartedAt: typeof raw?.planningStartedAt === 'string' ? raw.planningStartedAt : null,
    planningStartedAtMs: Number.isInteger(raw?.planningStartedAtMs) && raw.planningStartedAtMs >= 0 ? raw.planningStartedAtMs : null,
    planningBudgetMs: Number.isInteger(raw?.planningBudgetMs) && raw.planningBudgetMs >= 0 ? raw.planningBudgetMs : 0,
    researchElapsedMs: Number.isInteger(raw?.researchElapsedMs) && raw.researchElapsedMs >= 0 ? raw.researchElapsedMs : 0,
    criticElapsedMs: Number.isInteger(raw?.criticElapsedMs) && raw.criticElapsedMs >= 0 ? raw.criticElapsedMs : 0,
  }
}

const VALID_PLANNING_STATES_PROJ = new Set(['drafting', 'researching', 'validating', 'critiquing', 'card_open', 'resumable', 'stalled'])

function projectPlanningState(plan) {
  if (plan?.phase !== 'planning') return null
  return VALID_PLANNING_STATES_PROJ.has(plan.planningState) ? plan.planningState : 'drafting'
}

function projectPendingReview(plan) {
  const raw = isPlainObject(plan?.pendingReview) ? plan.pendingReview : null
  if (!raw || typeof raw.candidatePlanHash !== 'string' || !raw.candidatePlanHash) return null
  const ac = isPlainObject(raw.advisoryCritic) && typeof raw.advisoryCritic.verdict === 'string'
    ? {
      verdict: raw.advisoryCritic.verdict,
      planHash: typeof raw.advisoryCritic.planHash === 'string' ? raw.advisoryCritic.planHash : null,
      summary: clipText(String(raw.advisoryCritic.summary ?? ''), 1_000),
      criticalFindingsCount: Array.isArray(raw.advisoryCritic.criticalFindings) ? raw.advisoryCritic.criticalFindings.length : 0,
      warningsCount: Array.isArray(raw.advisoryCritic.warnings) ? raw.advisoryCritic.warnings.length : 0,
      at: typeof raw.advisoryCritic.at === 'string' ? raw.advisoryCritic.at : null,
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
  return {
    candidatePlanHash: raw.candidatePlanHash,
    ...(proposal ? { proposal } : {}),
    status: typeof raw.status === 'string' ? raw.status : 'resumable',
    ...(raw.criticBypassedByLoopCap === true ? { criticBypassedByLoopCap: true } : {}),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    advisoryCritic: ac,
    inFlightCritic: plan?.phase === 'planning' && Boolean(plan?.inFlightCritic),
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
      const active = validationBudgetState(plan, target.key, { defaultMax: max })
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
    inFlightCritic: Boolean(plan.inFlightCritic && plan.phase === 'planning'),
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
      const changed = plan.paused || plan.blockedReason !== null
      plan.paused = false
      plan.blockedReason = null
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
