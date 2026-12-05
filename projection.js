// Mission wire projection (WebUI view) plus Goal/Agent-Teams synchronisation.
import {
  DEFAULT_MILESTONE_ID,
  assertionSummary,
  milestoneProgress,
  syncMilestoneStatuses,
} from './contract.js'
import { MAX_VALIDATION_HISTORY } from './state.js'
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

function projectTask(task, nowMs) {
  return {
    id: task.id,
    subject: task.subject,
    description: task.status === 'completed' ? clipText(task.description ?? '', 240) : (task.description ?? ''),
    status: task.status,
    mode: task.mode,
    milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
    blockedBy: Array.isArray(task.blockedBy) ? [...task.blockedBy] : [],
    assertionIds: Array.isArray(task.assertionIds) ? [...task.assertionIds] : [],
    origin: task.origin ?? 'plan',
    fixForAssertions: Array.isArray(task.fixForAssertions) ? [...task.fixForAssertions] : [],
    workerName: task.workerName ?? null,
    branch: task.branch ?? null,
    // Report basename only: the WebUI resolves it through the read-only artifact
    // route, so no absolute host path is ever projected.
    reportName: reportBaseName(task.lastReportPath),
    integrationStatus: task.integrationStatus ?? null,
    integratedHead: task.integratedHead ?? null,
    conflictFiles: Array.isArray(task.conflictFiles) ? [...task.conflictFiles] : [],
    scopeViolation: task.scopeViolation ?? null,
    changedFiles: Array.isArray(task.changedFiles) ? [...task.changedFiles] : [],
    route: task.route
      ? {
        provider: task.route.provider,
        model: task.route.model,
        ...(task.route.reasoningEffort === undefined ? {} : { reasoningEffort: task.route.reasoningEffort }),
        ...(task.route.priority === undefined ? {} : { priority: task.route.priority }),
      }
      : null,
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

export function buildMissionWireView(plan, {
  maxWorkers = 2,
  maxValidationRounds = 3,
  keptWorktreesCount = 0,
  now = Date.now,
} = {}) {
  if (!plan) return null
  ensureLegacyMilestones(plan)
  const { runningWorkers, runningValidators, stoppingUnconfirmed } = jobCountsOf(plan)
  return {
    id: plan.id,
    title: plan.title ?? null,
    objective: plan.objective,
    phase: plan.phase,
    paused: Boolean(plan.paused),
    approved: Boolean(plan.approved),
    maxWorkers,
    runningWorkers,
    runningValidators,
    stoppingUnconfirmed,
    roundsUsed: plan.roundsUsed ?? 0,
    attemptsRun: plan.attemptsRun ?? 0,
    maxValidationRounds: plan.maxValidationRounds ?? maxValidationRounds,
    lastValidation: plan.lastValidation
      ? {
        validatorName: plan.lastValidation.validatorName ?? null,
        validatorKind: plan.lastValidation.validatorKind ?? null,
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
    validationHistory: (plan.validationHistory ?? []).slice(-MAX_VALIDATION_HISTORY).map(entry => ({
      kind: entry?.kind ?? null,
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
export function createGoalSync({ ctx, now, persist, rootIsLive, getPlan, stopJob, ignore }) {
  const syncingGoals = new Set()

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
            maxGoalRounds: current.roundsStarted + MISSION_GOAL_MAX_ROUNDS,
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
