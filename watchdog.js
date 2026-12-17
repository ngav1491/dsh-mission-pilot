// watchdog.js — Zero-LLM RAM Stall Watchdog & child resilience telemetry
// (v0.6.0 Phase 3 · ADR-0011, formerly inside controller.js).
//
// Owns: stall-state tracking/reset, Stage-1/Stage-2 watchdog tick, opt-in
// stall abort settlement, child stream/status/error resilience hooks
// (in-step transient retries), wrap-up-notice storage, and the ephemeral
// live-activity snapshot backing POST /api/mission-pilot/live-activity.
//
// Invariants (ADR-0007/0009/0011):
// - RAM ONLY: never stores chunk text, never writes session.v4.jsonl (R6).
// - Zero-steer: Stage-1 cooperative steer goes ONLY through
//   host-adapter.js `safeSteerChild` and ONLY for worker children; planning
//   children (research/planning_critic) receive ZERO intervention and
//   outputSchema validators are telemetry-only.
// - One unref()ed interval, active only while tracked children exist.
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import {
  DEFAULT_MAX_ACTIVE_CHILDREN,
  canSteerChild,
  safeSteerChild,
} from './host-adapter.js'
import {
  summarizeWorktreeState,
} from './worktree.js'
import {
  MAX_TASK_RUN_HISTORY,
} from './state.js'
import {
  isValidationBudgetExhausted,
} from './contract.js'
import {
  classifyTransientUpstreamError,
  computeTransientRetryDelayMs,
  cancellableSleep,
  resolveTransientRetryConfig,
} from './worker-runner.js'
import {
  clipText,
  ignore,
  createMissionMessage as requireMissionMessage,
  poolTierModel as modelLabel,
} from './util.js'

function projectCompactRoute(route) {
  const isPlain = route && typeof route === 'object' && !Array.isArray(route)
  if (!isPlain || !route.provider || !route.model) return null
  return {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    ...(route.priority === undefined ? {} : { priority: route.priority }),
    ...(route.weight === undefined ? {} : { weight: route.weight }),
  }
}

const SHELL_TOOL_NAMES = Object.freeze(new Set([
  'bash',
  'pwsh',
  'bash_persistent',
  'pwsh_persistent',
]))

const MAX_RECENT_EVENTS_SNAPSHOT = 32

function roleNodeForEntry(entry) {
  if (!entry || typeof entry !== 'object') return 'worker'
  if (entry.validatorKind === 'scrutiny') return 'scrutiny'
  if (entry.validatorKind === 'user_testing') return 'user_testing'
  if (entry.role === 'validator') return 'validator'
  if (
    entry.role === 'planning_critic'
    || entry.role === 'planning_advisor'
    || entry.role === 'plan_advisor'
  ) {
    return 'advisor'
  }
  if (entry.role === 'research') return 'research'
  return 'worker'
}

/**
 * Create the watchdog for one controller mount.
 *
 * @param {object} deps
 * @param {object} deps.maps - shared session-lifecycle maps (missionChildren,
 *   recentChildErrorsByChildId, liveChildAgentsById, childWrapUpNotices,
 *   activeInStepRetriesBySession, plans, recentGuardDenialsBySession)
 * @param {object} deps.ports - controller-internal callback port
 *   ({ isClosed, now, ctx, disposeCtrl, currentWatchdogCfg,
 *      resolveStallAutoAbortMs, watchdogIntervalMs, transientRetryOptions,
 *      findPlanForTrackedChild, findLiveJobByChildId, claimTerminalSettlement,
 *      stopJob, finish, enqueueLeadWake, recordRecentJob, onBudgetExhausted,
 *      syncGoalBlock, syncTeamTaskOnFinish, artifactsFor, syncMissionArtifacts,
 *      safeConfigSnapshot })
 * @returns the watchdog API (also the `watchdog` port threaded into other
 *   extracted modules).
 */
export function createWatchdog(deps) {
  const { maps, ports } = deps ?? {}
  const {
    missionChildren,
    recentChildErrorsByChildId,
    liveChildAgentsById,
    childWrapUpNotices,
    activeInStepRetriesBySession,
    plans,
    recentGuardDenialsBySession,
    recentEventsBySession = null,
  } = maps
  const {
    isClosed: closedFn,
    now,
    ctx,
    disposeCtrl,
    transientRetryOptions,
  } = ports
  // The moved bodies below reference controller-closure names directly;
  // bind them once from the internal port so the cut stays verbatim.
  const closedRef = { get value() { return closedFn() } }
  const currentWatchdogCfg = ports.currentWatchdogCfg
  const resolveStallAutoAbortMs = ports.resolveStallAutoAbortMs
  const watchdogCfg = { intervalMs: ports.watchdogIntervalMs }
  const safeConfigSnapshot = ports.safeConfigSnapshot
  const claimTerminalSettlement = ports.claimTerminalSettlement
  const stopJob = ports.stopJob
  const finish = ports.finish
  const enqueueLeadWake = ports.enqueueLeadWake
  const recordRecentJob = ports.recordRecentJob
  const onBudgetExhausted = ports.onBudgetExhausted
  const syncGoalBlock = ports.syncGoalBlock
  const syncTeamTaskOnFinish = ports.syncTeamTaskOnFinish
  const artifactsFor = ports.artifactsFor
  const syncMissionArtifacts = ports.syncMissionArtifacts
  const findPlanForTrackedChild = ports.findPlanForTrackedChild
  const isCurrentPlan = typeof ports.isCurrentPlan === 'function' ? ports.isCurrentPlan : ((agent, plan) => findOwnerForPlan(plan) === agent)
  const findLiveJobByChildId = ports.findLiveJobByChildId
  const defaultMaxValidationRounds = ports.defaultMaxValidationRounds
  const globalConfigSnapshot = ports.globalConfigSnapshot ?? (() => null)
  const recordMissionEvent = typeof ports.recordMissionEvent === 'function' ? ports.recordMissionEvent : null
  const getActivationPoolSnapshot = typeof ports.getActivationPoolSnapshot === 'function' ? ports.getActivationPoolSnapshot : null
  let stallWatchdogTimer = null

  function setChildWrapUpNotice(childId, text) {
    if (typeof childId !== 'string' || !childId) return false
    const clean = typeof text === 'string' ? text.trim() : ''
    if (!clean) {
      childWrapUpNotices.delete(childId)
      return false
    }
    childWrapUpNotices.set(childId, clean)
    return true
  }

  function resetChildStallState(entry, { preserveRepeatErrors = false } = {}) {
    if (!entry) return
    if (
      entry.stallState === 'healthy'
      && !entry.stallReason
      && !entry.stalledAt
      && !entry.stallSteered
    ) {
      return
    }
    if (preserveRepeatErrors && (entry.repeatErrorStreak ?? 0) > 0) {
      const liveWd = currentWatchdogCfg()
      if ((entry.repeatErrorStreak ?? 0) >= liveWd.repeatErrorStreakThreshold) {
        return
      }
    }
    entry.stallState = 'healthy'
    entry.stallReason = null
    entry.stalledAt = null
    entry.stallSteered = false
  }

  function resolveChildAgent(childId) {
    if (!childId) return null
    return ctx.get('agents')?.get?.(childId) ?? liveChildAgentsById.get(childId) ?? null
  }

  function findOwnerForPlan(targetPlan) {
    if (!targetPlan) return null
    for (const [rootAgent, candidate] of plans.entries()) {
      if (candidate === targetPlan) return rootAgent
    }
    return null
  }

  function isChildExemptFromStall(entry) {
    if (closedRef.value || !entry) return true
    const ownerPlan = findPlanForTrackedChild(entry)
    const liveJob = ownerPlan
      ? [...(ownerPlan.jobs ?? [])].find(j => j.runId === entry.runId) ?? null
      : null
    const effectiveState = liveJob?.state ?? entry.state ?? 'running'
    if (effectiveState !== 'running') return true
    if (liveJob && (liveJob.finished || liveJob.terminalSettled || Boolean(liveJob.stopping) || liveJob.timedOut)) {
      return true
    }
    if (ownerPlan && (
      ownerPlan.paused === true
      || (entry.role !== 'planning_critic' && ownerPlan.inFlightReview === true)
      || ownerPlan.grantPromptInFlight === true
      || ownerPlan.phase === 'completed'
    )) {
      return true
    }
    return false
  }

  function abortStalledJob(ownerAgent, ownerPlan, liveJob, entry, reason, idleMs) {
    if (!liveJob || !ownerPlan || !ownerAgent) {
      const orphanChild = resolveChildAgent(entry?.childId)
      try { orphanChild?.cancel?.({ kind: 'hook', reason: 'mission-stall-watchdog' }) } catch { /* best-effort */ }
      return
    }
    if (!claimTerminalSettlement(liveJob)) return
    liveJob.stalledAborted = true
    const abortSid = ownerAgent?.session?.id ?? entry?.sessionId ?? null
    if (abortSid && recordMissionEvent) {
      recordMissionEvent(abortSid, {
        kind: 'stall',
        from: roleNodeForEntry(entry ?? liveJob),
        to: 'watchdog',
        status: 'aborted',
        label: `Watchdog aborted ${liveJob.taskId || `@${liveJob.name}`} (${reason})`,
        taskId: liveJob.taskId ?? entry?.taskId ?? undefined,
        milestoneId: liveJob.milestoneId ?? entry?.milestoneId ?? undefined,
        childId: liveJob.childId ?? entry?.childId ?? undefined,
      })
    }
    const childAgent = resolveChildAgent(liveJob.childId ?? entry?.childId)
    try { childAgent?.cancel?.({ kind: 'hook', reason: 'mission-stall-watchdog' }) } catch { /* best-effort */ }

    const liveWd = currentWatchdogCfg()
    const idleSec = Math.max(1, Math.round(idleMs / 1000))
    const stallDetail = reason === 'repeat_tool_errors'
      ? `lặp lỗi công cụ ${entry?.repeatErrorStreak ?? liveWd.repeatErrorStreakThreshold} lần liên tiếp`
      : `im lặng ${idleSec}s (${reason})`
    const stallMsg = `Tác vụ @${liveJob.name} bị ngắt tự động bởi Stall Watchdog do ${stallDetail}.`
    const graceMs = safeConfigSnapshot(ownerAgent).disposeGraceMs

    liveJob.stallAbortSettled = stopJob(liveJob, 'stalled', graceMs).then(async stopRes => {
      if (liveJob.finished) return
      const unconfirmed = stopRes?.outcome === 'stopping-unconfirmed'
      const finishedAt = now()
      let wakeBranch = liveJob.branch ?? null
      let wakeCommits = 0
      let wakeDirtyCount = 0
      let wakeReportPath = null
      let wakeSummary = stallMsg
      if (liveJob.role === 'worker' && liveJob.taskId) {
        const task = (ownerPlan.tasks ?? []).find(t => t.id === liveJob.taskId)
        if (task && task.status === 'in_progress') {
          const baseHead = ownerPlan.worktrees?.[liveJob.taskId]?.baseHead ?? task.gitSummary?.baseHead ?? null
          const partialGit = liveJob.worktreeTop && existsSync(liveJob.worktreeTop)
            ? await summarizeWorktreeState(liveJob.worktreeTop, baseHead).catch(() => null)
            : null
          if (partialGit) {
            task.gitSummary = {
              branch: partialGit.branch ?? task.branch ?? liveJob.branch ?? null,
              head: partialGit.head ?? null,
              baseHead: baseHead ?? partialGit.head ?? null,
              commits: partialGit.commits ?? [],
              dirtyFiles: partialGit.dirtyFiles ?? [],
            }
            wakeBranch = task.gitSummary.branch
            wakeCommits = task.gitSummary.commits.length
            wakeDirtyCount = task.gitSummary.dirtyFiles.length
          }
          const progressParts = []
          if (wakeCommits > 0) progressParts.push(`${wakeCommits} commit đã ghi`)
          if (wakeDirtyCount > 0) progressParts.push(`${wakeDirtyCount} tệp đang sửa dở`)
          wakeSummary = progressParts.length > 0
            ? `${stallMsg} Tiến độ từng phần trong worktree: ${progressParts.join(', ')}.`
            : stallMsg
          const artifacts = artifactsFor(ownerAgent?.session?.id)
          if (artifacts) {
            const partialLines = [
              `# [STALLED — PARTIAL] Worker report: \`${task.id}\``,
              '',
              `- **Worker:** @${liveJob.name}`,
              `- **Stall reason:** \`${reason}\``,
              `- **Idle duration:** ${idleSec}s`,
              `- **Mode:** ${task.mode}`,
              `- **Branch:** ${wakeBranch ?? '—'}`,
              `- **Commits ahead:** ${wakeCommits}`,
              `- **Dirty files:** ${wakeDirtyCount}`,
              '',
              '## Trạng thái khi Stall Watchdog ngắt',
              '',
              wakeSummary,
              '',
              '## Gợi ý tiếp theo',
              '',
              '- Có thể gọi `mission_dispatch` để tiếp tục trên worktree hiện tại (Warm Retry), hoặc truyền `reset_worktree: true` để bắt đầu lại từ gốc sạch.',
            ]
            wakeReportPath = artifacts.writeWorkerReport({
              taskId: task.id,
              attempt: Number.isInteger(task.attempts) && task.attempts > 0 ? task.attempts : 1,
              content: `${partialLines.join('\n').trim()}\n`,
            })
          }
          task.status = 'failed'
          task.finishedAt = finishedAt
          task.lastSummary = wakeSummary
          task.lastError = clipText(wakeSummary, 400)
          if (wakeReportPath) task.lastReportPath = wakeReportPath
          if (!Array.isArray(task.runHistory)) task.runHistory = []
          task.runHistory = [
            ...task.runHistory,
            {
              attempt: Number.isInteger(task.attempts) && task.attempts > 0 ? task.attempts : 1,
              workerName: liveJob.name ?? task.workerName ?? null,
              childId: liveJob.childId ?? task.childId ?? null,
              route: projectCompactRoute(liveJob.route ?? task.route),
              status: 'stalled',
              startedAt: liveJob.startedAt ?? task.startedAt ?? null,
              finishedAt,
              reportName: wakeReportPath ? basename(wakeReportPath) : null,
              reusedWorktree: Boolean(liveJob.reusedWorktree),
            },
          ].slice(-MAX_TASK_RUN_HISTORY)
          recordRecentJob(ownerPlan, liveJob, {
            state: 'stalled',
            finishedAt,
            reportName: wakeReportPath ? basename(wakeReportPath) : null,
            error: wakeSummary,
          })
          await syncTeamTaskOnFinish(ownerAgent, task, false).catch(ignore)
          syncMissionArtifacts(ownerAgent, ownerPlan, 'plan')
        }
      } else if (liveJob.role === 'validator') {
        // ADR-0001: validation attempt was already reserved; settle cleanly as ERROR.
        ownerPlan.lastValidation = {
          validatorName: liveJob.name,
          validatorKind: liveJob.validatorKind ?? null,
          childId: liveJob.childId ?? null,
          stopReason: 'stalled',
          verdict: 'ERROR',
          summary: stallMsg,
          blockers: [],
          notes: [],
          cycle: ownerPlan.validationCycle,
          round: ownerPlan.roundsUsed ?? 0,
          attempt: ownerPlan.attemptsRun ?? 0,
          snapshotPath: liveJob.snapshotPath ?? null,
          at: finishedAt,
        }
        recordRecentJob(ownerPlan, liveJob, {
          state: 'stalled',
          finishedAt,
          reportName: null,
          error: stallMsg,
        })
        if (ownerPlan.phase === 'validating') ownerPlan.phase = 'executing'
      }
      finish(ownerAgent, ownerPlan, liveJob, { reason: 'stalled', text: wakeSummary }, {
        terminalState: unconfirmed ? 'stopping-unconfirmed' : 'stopped',
      })
      if (liveJob.lockReleasePromise) {
        await liveJob.lockReleasePromise.catch(ignore)
      }
      if (unconfirmed && isCurrentPlan(ownerAgent, ownerPlan)) {
        syncGoalBlock(
          ownerAgent,
          ownerPlan,
          'stopping-unconfirmed',
          `Tác vụ @${liveJob.name} ở trạng thái stopping-unconfirmed sau Stall Watchdog; cần chạy /mission rescue hoặc /mission clear --force.`,
        )
      }
      if (typeof liveJob.onTimeout === 'function') {
        try {
          liveJob.onTimeout({
            stopReason: 'stalled',
            summaryText: stallMsg,
            blocker: `${liveJob.validatorKind ?? 'validator'} stalled (${reason})`,
          })
        } catch (error) {
          ctx.logger?.warn?.(`Mission: lỗi xử lý stall abort Validator: ${error?.message || String(error)}`)
        }
      } else if (liveJob.role === 'validator') {
        if (ownerPlan.jobs.size === 0) {
          const maxRounds = ownerPlan.maxValidationRounds ?? defaultMaxValidationRounds
          if (isValidationBudgetExhausted(ownerPlan, { defaultMax: maxRounds })) {
            onBudgetExhausted(ownerAgent, ownerPlan, stallMsg)
          }
        }
        enqueueLeadWake(ownerAgent, ownerPlan, {
          role: 'validator',
          name: liveJob.name,
          taskId: liveJob.taskId,
          mode: liveJob.mode,
          stopReason: 'stalled',
          verdict: 'ERROR',
          summary: stallMsg,
        }, { immediate: true })
      } else if (liveJob.role === 'worker') {
        enqueueLeadWake(ownerAgent, ownerPlan, {
          role: 'worker',
          name: liveJob.name,
          taskId: liveJob.taskId,
          mode: liveJob.mode,
          ...(wakeReportPath ? { reportPath: wakeReportPath } : {}),
          stopReason: 'stalled',
          summary: wakeSummary,
          model: modelLabel(liveJob.route),
          branch: wakeBranch,
          commits: wakeCommits,
          dirtyCount: wakeDirtyCount,
        }, { immediate: true })
      }
    }).catch(error => {
      ctx.logger?.warn?.(`Mission: lỗi khi Stall Watchdog ngắt @${liveJob.name}: ${error?.message || String(error)}`)
    })
  }

  function runStallWatchdogTick() {
    if (closedRef.value) {
      stopStallWatchdog()
      return
    }
    if (missionChildren.size === 0) {
      stopStallWatchdog()
      return
    }
    const ts = now()
    const autoAbortMs = resolveStallAutoAbortMs()
    for (const entry of [...missionChildren.values()]) {
      if (isChildExemptFromStall(entry)) continue
      const ownerPlan = findPlanForTrackedChild(entry)
      const liveJob = ownerPlan
        ? [...(ownerPlan.jobs ?? [])].find(j => j.runId === entry.runId) ?? null
        : null
      const liveWd = currentWatchdogCfg()
      const lastPulseAt = Math.max(
        entry.lastActivityAt ?? 0,
        entry.lastStreamAt ?? 0,
        entry.lastAgentErrorAt ?? 0,
        entry.startedAt ?? 0,
      )
      const idleMs = Math.max(0, ts - lastPulseAt)
      let nextState = 'healthy'
      let nextReason = null

      if ((entry.repeatErrorStreak ?? 0) >= liveWd.repeatErrorStreakThreshold) {
        nextState = 'stalled'
        nextReason = 'repeat_tool_errors'
      } else if (entry.currentTool !== null && entry.currentTool !== undefined) {
        const toolName = String(entry.currentTool.name ?? '').trim()
        const isShell = SHELL_TOOL_NAMES.has(toolName)
        const warnMs = isShell ? liveWd.warnShellMs : liveWd.warnToolMs
        const stallMs = isShell ? liveWd.thresholdShellMs : liveWd.thresholdToolMs
        const reason = isShell ? 'shell_tool_hang' : 'tool_hang'
        if (idleMs >= stallMs) {
          nextState = 'stalled'
          nextReason = reason
        } else if (idleMs >= warnMs) {
          nextState = 'warning'
          nextReason = reason
        }
      } else {
        if (idleMs >= liveWd.thresholdIdleMs) {
          nextState = 'stalled'
          nextReason = 'idle_no_stream'
        } else if (idleMs >= liveWd.warnIdleMs) {
          nextState = 'warning'
          nextReason = 'idle_no_stream'
        }
      }

      if (nextState === 'healthy') {
        resetChildStallState(entry)
        continue
      }

      const prevStallState = entry.stallState ?? 'healthy'
      const prevStallReason = entry.stallReason ?? null
      entry.stallState = nextState
      entry.stallReason = nextReason
      if (!entry.stalledAt) entry.stalledAt = ts
      if (entry.sessionId && recordMissionEvent && (prevStallState !== nextState || prevStallReason !== nextReason)) {
        recordMissionEvent(entry.sessionId, {
          kind: 'stall',
          from: roleNodeForEntry(entry),
          to: 'watchdog',
          status: nextState,
          label: `${entry.taskId || `@${entry.name || entry.runId}`} ${nextState} (${nextReason})`,
          taskId: entry.taskId ?? undefined,
          milestoneId: entry.milestoneId ?? undefined,
          childId: liveJob?.childId ?? entry.childId ?? undefined,
        })
      }

      // Stage 1 (Phase 0 scope): Stall Watchdog intervention is limited to
      // approved-execution Worker telemetry. Planning children (research /
      // planning_critic) get NO Stage-1 intervention at all — their budgets
      // are owned by curator deadlines + the Critic hard read guard — and
      // Validators (outputSchema) are telemetry-only. The centralized
      // `canSteerChild` guard additionally blocks any structured child.
      const isPlanningChild = entry.role === 'planning_critic' || entry.role === 'research'
      const isRunningShell = entry.currentTool !== null
        && entry.currentTool !== undefined
        && SHELL_TOOL_NAMES.has(String(entry.currentTool.name ?? '').trim())
      const watchdogCanSteer = !entry.stallSteered
        && !isRunningShell
        && !isPlanningChild
        && canSteerChild(entry)
        && (entry.currentTool === null || entry.currentTool === undefined || nextReason === 'repeat_tool_errors')
      if (watchdogCanSteer) {
        const targetChildId = liveJob?.childId ?? entry.childId
        const targetLabel = entry.taskId ? `task "${entry.taskId}"` : (entry.name || entry.runId)
        if (entry.role === 'worker') {
          const childAgent = resolveChildAgent(targetChildId)
          if (typeof childAgent?.steer === 'function') {
            entry.stallSteered = true
            // Centralized zero-steer enforcement point (ADR-0009):
            // `safeSteerChild` re-checks `canSteerChild` and never throws.
            const steered = safeSteerChild(childAgent, entry, requireMissionMessage(
              `[DSH Mission Watchdog] Phát hiện chậm tiến độ (${nextReason}) trên ${targetLabel}. `
              + 'Hãy tóm tắt ngắn gọn tiến độ hoặc gọi ngay `mission_worker_escalate` nếu đang gặp vật cản/lặp lỗi để nhường Lead xử lý.',
              `Stall watchdog nudge (${nextReason})`,
            ))
            if (!steered) {
              ctx.logger?.warn?.(`Mission: không thể gửi watchdog steer tới @${entry.name || entry.childId}`)
            }
          }
        } else {
          // Validator (outputSchema) & any other non-worker: telemetry only.
          entry.stallSteered = true
        }
      } else if (!entry.stallSteered && isPlanningChild) {
        // Planning children: mark the episode consumed without intervening.
        entry.stallSteered = true
      }

      // Stage 2: default stallAutoAbortMs === 0 NEVER auto-kills; opt-in > 0 triggers clean abort
      // for tracked Worker/Validator jobs (curator-owned research/planning_critic have dedicated deadlines).
      if (
        nextState === 'stalled'
        && autoAbortMs > 0
        && !entry.stallAborting
        && !isPlanningChild
        && (liveJob || (entry.role !== 'research' && entry.role !== 'planning_critic'))
        && (idleMs >= autoAbortMs || nextReason === 'repeat_tool_errors')
      ) {
        entry.stallAborting = true
        const ownerAgent = findOwnerForPlan(ownerPlan)
        abortStalledJob(ownerAgent, ownerPlan, liveJob, entry, nextReason, idleMs)
      }
    }
  }

  function ensureStallWatchdogRunning() {
    if (closedRef.value || stallWatchdogTimer !== null || missionChildren.size === 0 || watchdogCfg.intervalMs <= 0) return
    stallWatchdogTimer = setInterval(() => {
      runStallWatchdogTick()
    }, watchdogCfg.intervalMs)
    stallWatchdogTimer.unref?.()
  }

  function stopStallWatchdog() {
    if (stallWatchdogTimer !== null) {
      clearInterval(stallWatchdogTimer)
      stallWatchdogTimer = null
    }
  }

  function attachChildResilienceHooks(childAgent, childId) {
    const disposers = []
    if (childId && childAgent) {
      liveChildAgentsById.set(childId, childAgent)
      disposers.push(() => {
        if (liveChildAgentsById.get(childId) === childAgent) {
          liveChildAgentsById.delete(childId)
        }
      })
    }
    if (typeof childAgent?.ctx?.on !== 'function') {
      return () => {
        for (let i = disposers.length - 1; i >= 0; i--) {
          try { disposers[i]() } catch { /* ignore */ }
        }
      }
    }

    const liveTransientMax = globalConfigSnapshot()?.transientMaxRetries
    const transientCfg = resolveTransientRetryConfig({
      ...(Number.isSafeInteger(liveTransientMax) ? { maxRetries: liveTransientMax } : {}),
      ...(transientRetryOptions ?? {}),
    })
    const stepRetries = new Map() // `${turn}:${step}` -> count
    let totalInStepRetries = 0

    // Zero-LLM RAM stream telemetry (ADR-0007 / Rule R6): update ONLY integer
    // counters in RAM; NEVER store chunk text or write to session.v4.jsonl.
    try {
      const disposeStream = childAgent.ctx.on('agent/assistant-stream', payload => {
        if (payload?.agent && payload.agent !== childAgent) return
        const ts = now()
        for (const entry of missionChildren.values()) {
          if (entry.childId === childId) {
            entry.lastStreamAt = ts
            entry.streamFramesCount = (entry.streamFramesCount ?? 0) + 1
            resetChildStallState(entry, { preserveRepeatErrors: true })
          }
        }
      })
      if (typeof disposeStream === 'function') disposers.push(disposeStream)
    } catch { /* host may not support agent/assistant-stream */ }

    try {
      const disposeStatus = childAgent.ctx.on('agent/status', payload => {
        if (payload?.agent && payload.agent !== childAgent) return
        const nextStatus = typeof payload === 'string'
          ? payload
          : (typeof payload?.status === 'string'
            ? payload.status
            : (typeof payload?.state === 'string' ? payload.state : null))
        if (!nextStatus) return
        for (const entry of missionChildren.values()) {
          if (entry.childId === childId) {
            entry.agentLoopStatus = nextStatus
          }
        }
      })
      if (typeof disposeStatus === 'function') disposers.push(disposeStatus)
    } catch { /* host may not support agent/status */ }

    try {
      const disposeErr = childAgent.ctx.on('agent/error', payload => {
        if (payload?.agent && payload.agent !== childAgent) return
        const err = payload?.error
        if (!err) return
        recentChildErrorsByChildId.set(childId, err)
        for (const entry of missionChildren.values()) {
          if (entry.childId === childId) {
            entry.lastAgentError = err
            entry.lastAgentErrorAt = now()
          }
        }
      })
      if (typeof disposeErr === 'function') disposers.push(disposeErr)
    } catch { /* host may not support agent/error */ }

    if (transientCfg.inStepMaxRetries > 0 && transientCfg.inStepMaxTotalPerChild > 0) {
      try {
        const disposeReq = childAgent.ctx.on('agent/request-error', async (reqPayload, next) => {
          const upstream = typeof next === 'function' ? await next() : undefined
          if (upstream?.kind === 'retry') return upstream
          if (closedRef.value || reqPayload?.signal?.aborted) return upstream
          if (reqPayload?.agent && reqPayload.agent !== childAgent) return upstream

          const transient = classifyTransientUpstreamError(reqPayload?.failure)
          if (!transient) return upstream

          const live = findLiveJobByChildId(childId)
          const tracked = [...missionChildren.values()].find(e => e.childId === childId) ?? null
          const activePlan = live?.plan ?? (tracked ? findPlanForTrackedChild(tracked) : null)
          if (!activePlan || activePlan.paused || activePlan.phase === 'completed') return upstream
          if (live?.job && (live.job.stopping || live.job.timedOut || live.job.finished || live.job.ctrl?.signal?.aborted)) {
            return upstream
          }

          const stepKey = `${reqPayload?.turn ?? 0}:${reqPayload?.step ?? 0}`
          const currentStepCount = stepRetries.get(stepKey) ?? 0
          if (currentStepCount >= transientCfg.inStepMaxRetries || totalInStepRetries >= transientCfg.inStepMaxTotalPerChild) {
            return upstream
          }

          const deadlineMs = live?.job?.deadlineMs ?? tracked?.deadlineMs ?? 0
          const startedAt = live?.job?.startedAt ?? tracked?.startedAt ?? null
          const remainingDeadlineMs = Number.isSafeInteger(deadlineMs) && deadlineMs > 0 && Number.isFinite(startedAt)
            ? Math.max(0, (startedAt + deadlineMs) - now())
            : null
          const nextAttempt = currentStepCount + 1
          const delayMs = computeTransientRetryDelayMs({
            attempt: nextAttempt,
            retryAfterMs: transient.retryAfterMs,
            baseDelayMs: transientCfg.baseDelayMs,
            maxBackoffMs: transientCfg.maxBackoffMs,
            remainingDeadlineMs,
          })
          if (delayMs === null) return upstream

          stepRetries.set(stepKey, nextAttempt)
          totalInStepRetries++
          if (tracked) {
            tracked.retryAttempt = totalInStepRetries
            tracked.maxRetryAttempts = transientCfg.inStepMaxTotalPerChild
            tracked.lastTransientError = transient.summary
            tracked.lastActivityAt = now()
          }
          ctx.logger?.warn?.(
            `Mission: child @${tracked?.name || childId} (${tracked?.role || 'child'}) gặp lỗi upstream tạm thời `
            + `(${transient.summary}); thử lại bước ${stepKey} (${nextAttempt}/${transientCfg.inStepMaxRetries}) sau ${delayMs}ms.`,
          )

          const retryCtrl = new AbortController()
          const rootSid = tracked?.sessionId
            ?? (() => {
              for (const [rootAgent, candidate] of plans.entries()) {
                if (candidate === activePlan) return rootAgent?.session?.id ?? null
              }
              return null
            })()
          let sessionRetries = null
          if (rootSid) {
            sessionRetries = activeInStepRetriesBySession.get(rootSid)
            if (!sessionRetries) {
              sessionRetries = new Set()
              activeInStepRetriesBySession.set(rootSid, sessionRetries)
            }
            sessionRetries.add(retryCtrl)
          }

          const fusedSignal = AbortSignal.any(
            [reqPayload?.signal, live?.job?.ctrl?.signal, retryCtrl.signal, disposeCtrl?.signal].filter(Boolean),
          )
          let slept = false
          try {
            slept = await cancellableSleep(delayMs, fusedSignal)
          } finally {
            if (sessionRetries) {
              sessionRetries.delete(retryCtrl)
              if (sessionRetries.size === 0 && activeInStepRetriesBySession.get(rootSid) === sessionRetries) {
                activeInStepRetriesBySession.delete(rootSid)
              }
            }
          }
          if (!slept || closedRef.value || fusedSignal.aborted || activePlan.paused || activePlan.phase === 'completed') {
            return undefined
          }
          if (live?.job && (live.job.stopping || live.job.timedOut || live.job.finished)) {
            return undefined
          }
          return { kind: 'retry' }
        })
        if (typeof disposeReq === 'function') disposers.push(disposeReq)
      } catch { /* host may not support agent/request-error */ }
    }

    return () => {
      for (let i = disposers.length - 1; i >= 0; i--) {
        try { disposers[i]() } catch { /* ignore */ }
      }
    }
  }

  /** Build the RAM-only Tier-2 telemetry snapshot for `/api/mission-pilot/live-activity`. */
  function getLiveActivity(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId : ''
    let livePlan = null
    if (sid) {
      for (const [rootAgent, candidate] of plans.entries()) {
        if (rootAgent?.session?.id === sid) {
          livePlan = candidate
          break
        }
      }
    }
    const liveJobsByRunId = new Map()
    for (const job of livePlan?.jobs ?? []) {
      if (job?.runId) liveJobsByRunId.set(job.runId, job)
    }
    const ts = now()
    const activeJobs = []
    for (const entry of missionChildren.values()) {
      if (!sid || entry.sessionId !== sid) continue
      const liveJob = liveJobsByRunId.get(entry.runId)
      const lastPulseAt = Math.max(
        entry.lastActivityAt ?? 0,
        entry.lastStreamAt ?? 0,
        entry.lastAgentErrorAt ?? 0,
        entry.startedAt ?? 0,
      )
      const idleMs = Math.max(0, ts - lastPulseAt)
      activeJobs.push({
        runId: entry.runId,
        childId: liveJob?.childId ?? entry.childId ?? null,
        name: liveJob?.name ?? entry.name ?? null,
        role: liveJob?.role ?? entry.role ?? 'worker',
        researchRole: liveJob?.researchRole ?? entry.researchRole ?? null,
        validatorKind: liveJob?.validatorKind ?? entry.validatorKind ?? null,
        taskId: liveJob?.taskId ?? entry.taskId ?? null,
        milestoneId: liveJob?.milestoneId ?? entry.milestoneId ?? null,
        personaSlug: liveJob?.personaSlug ?? entry.personaSlug ?? null,
        personaName: liveJob?.personaName ?? entry.personaName ?? null,
        state: liveJob?.state ?? entry.state ?? 'running',
        route: projectCompactRoute(liveJob?.route ?? entry.route),
        startedAt: liveJob?.startedAt ?? entry.startedAt ?? null,
        deadlineMs: Number.isFinite(liveJob?.deadlineMs) ? liveJob.deadlineMs : (entry.deadlineMs ?? 0),
        currentTool: entry.currentTool ? { ...entry.currentTool } : null,
        toolCallsCount: entry.toolCallsCount ?? 0,
        toolErrorsCount: entry.toolErrorsCount ?? 0,
        guardDenialsCount: entry.guardDenialsCount ?? 0,
        lastActivityAt: entry.lastActivityAt ?? entry.startedAt ?? null,
        lastStreamAt: entry.lastStreamAt ?? null,
        idleMs,
        stallState: entry.stallState ?? 'healthy',
        stallReason: entry.stallReason ?? null,
        stalledAt: entry.stalledAt ?? null,
        repeatErrorStreak: entry.repeatErrorStreak ?? 0,
        ...(Boolean(liveJob?.reusedWorktree ?? entry.reusedWorktree) ? { reusedWorktree: true } : {}),
        recentTools: entry.recentTools.map(item => ({ ...item })),
        ...(Number.isInteger(liveJob?.retryAttempt ?? entry.retryAttempt) && (liveJob?.retryAttempt ?? entry.retryAttempt) > 0
          ? {
            retryAttempt: liveJob?.retryAttempt ?? entry.retryAttempt,
            maxRetryAttempts: liveJob?.maxRetryAttempts ?? entry.maxRetryAttempts ?? 0,
            lastTransientError: liveJob?.lastTransientError ?? entry.lastTransientError ?? null,
          }
          : {}),
      })
    }
    const stalledCount = activeJobs.filter(item => item.stallState === 'stalled').length
    const recentGuardDenials = (recentGuardDenialsBySession?.get(sid) ?? []).map(item => ({ ...item }))
    const recentEvents = (recentEventsBySession?.get(sid) ?? [])
      .slice(-MAX_RECENT_EVENTS_SNAPSHOT)
      .map(item => ({ ...item }))
    const poolSnap = (() => {
      if (!getActivationPoolSnapshot) return null
      try { return getActivationPoolSnapshot() } catch { return null }
    })()
    const poolMax = Number.isSafeInteger(poolSnap?.max) && poolSnap.max > 0
      ? poolSnap.max
      : DEFAULT_MAX_ACTIVE_CHILDREN
    const poolActiveRaw = Number.isSafeInteger(poolSnap?.active) && poolSnap.active >= 0
      ? poolSnap.active
      : 0
    const activationPool = {
      active: Math.max(poolActiveRaw, activeJobs.length),
      max: poolMax,
    }
    const pendingAskInFlight = Boolean(livePlan?.phase === 'planning' && !livePlan?.approved && livePlan?.pendingAskInFlight)
    return {
      ok: true,
      sessionId: sid,
      timestamp: ts,
      stalledCount,
      pendingAskInFlight,
      activeJobs,
      recentGuardDenials,
      recentEvents,
      activationPool,
    }
  }
  return {
    getLiveActivity,
    setChildWrapUpNotice,
    resetChildStallState,
    resolveChildAgent,
    findOwnerForPlan,
    isChildExemptFromStall,
    abortStalledJob,
    runStallWatchdogTick,
    ensureStallWatchdogRunning,
    stopStallWatchdog,
    attachChildResilienceHooks,
    isStallWatchdogActive: () => stallWatchdogTimer !== null,
  }
}

