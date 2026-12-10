// Worker dispatch orchestration: prioritized pool failover, isolated worktrees,
// lineage preparation, deadlines, and result settlement.
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MAX_DISPATCH_PROMPT_CHARS, makeSubagentName } from './dispatch.js'
import { writeWorkerReport } from './artifacts.js'
import { MAX_TASK_RUN_HISTORY } from './state.js'
import { cleanupMissionWorktrees, inspectGitRepo, summarizeWorktreeState } from './worktree.js'
import { INTEGRATION_TASK_STATUS, checkTaskScopeDiff } from './integration.js'
import { DEFAULT_MILESTONE_ID, isMilestoneDispatchable } from './contract.js'
import { pickNextPoolTier, routeKey } from './pool.js'
import { validateLiveConfig } from './models.js'
import { buildRoleAllowlist, discoverCapabilitiesCatalog } from './capabilities.js'
import { buildWorkerPrompt } from './plan-review.js'
import { ensureLegacyMilestones } from './projection.js'
import {
  clipText,
  ignore,
  isPlainObject,
  isRouteSelectionFailure,
  markPoolTierDegraded,
  poolTierModel,
  summarize,
  tierRoute,
  token,
} from './util.js'

const WORKER_EFFICIENCY_GUIDANCE = [
  'HIỆU QUẢ THỰC THI & BÁO CÁO:',
  '- KHÔNG dùng vòng lặp `sleep` hoặc gọi lặp lại `job_output` để polling chờ tiến trình nền; tránh đốt lượt chờ vô ích.',
  '- Xuất báo cáo cuối cùng ngắn gọn, có cấu trúc rõ ràng (kết luận, bằng chứng/đường dẫn tệp, kết quả kiểm tra, rủi ro còn lại).',
].join('\n')

function formatWorkerPrompt(plan, task, wtInfo, retryNotes, envOpts = undefined) {
  const base = buildWorkerPrompt(plan, task, wtInfo, retryNotes, envOpts)
  const suffix = `\n\n${WORKER_EFFICIENCY_GUIDANCE}`
  if (base.length + suffix.length <= MAX_DISPATCH_PROMPT_CHARS) {
    return `${base}${suffix}`
  }
  const budget = Math.max(0, MAX_DISPATCH_PROMPT_CHARS - suffix.length)
  return `${clipText(base, budget)}${suffix}`
}

function classifyPostActivationRouteFailure({ res = null, sum = null, errReason = null, hasPool = false } = {}) {
  if (errReason !== undefined && errReason !== null) {
    if (!isRouteSelectionFailure(errReason)) return null
    return errReason instanceof Error ? errReason : new Error(String(errReason))
  }
  if (!sum || sum.reason !== 'error') return null
  const diagnostic = typeof res?.diagnostic === 'string' ? res.diagnostic.trim() : ''
  const resErrObj = res?.error && typeof res.error === 'object' ? res.error : null
  const resErrText = typeof res?.error === 'string' ? res.error.trim() : ''
  const text = String(sum.fullText ?? sum.text ?? '').trim()
  if (resErrObj && isRouteSelectionFailure(resErrObj)) {
    return resErrObj instanceof Error
      ? resErrObj
      : new Error(String(resErrObj.message ?? diagnostic ?? text ?? 'model route error'))
  }
  if (resErrText && isRouteSelectionFailure(resErrText)) return new Error(resErrText)
  if (diagnostic && isRouteSelectionFailure(diagnostic)) return new Error(diagnostic)
  if (text && isRouteSelectionFailure(text)) return new Error(text)
  if (hasPool && !text && !diagnostic && !resErrObj && !resErrText) {
    return new Error('Worker dừng với stopReason="error" và không có output (lỗi model/route hoặc selection policy)')
  }
  return null
}

export function createWorkerRunner(svc) {
  const {
    ctx,
    config,
    now,
    rootIsLive,
    cwdOf,
    withPlanLock,
    getPlan,
    safeConfigSnapshot,
    usable,
    persist,
    resolveWorktreeRoot,
    ensureTeamsEnabled,
    syncTeamTaskOnStart,
    syncTeamTaskOnFinish,
    syncGoalDisarm,
    purgeQueuedMissionWakes,
    recordRecentJob,
    requireGuardForReadonly,
    trackReadonlyChild,
    untrackReadonlyChild,
    trackMissionChild,
    untrackMissionChild,
    registerPendingChildIsolation,
    clearPendingChildIsolation,
    armJobDeadline,
    finish,
    enqueueLeadWake,
    prepareWorktreeLineage,
    artifactsFor,
    syncMissionArtifacts,
    readyTasksOf,
    dispatch,
    ensureWorktree,
    acquireLock,
    releaseLock,
    leases,
    isClosed,
  } = svc

  async function dispatchTasks(agent, { taskIds, retryNotes, limit, resetWorktree = false } = {}, signal) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được điều phối Worker.')
    if (limit !== undefined && limit !== null) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8) {
        throw new Error('Tham số limit phải là số nguyên từ 1 đến 8.')
      }
    }

    const sessionId = agent.session.id
    let plan
    let startGen
    let toStart = []
    let deferred = []
    let earlyReturn = null
    let preflightFailures = []
    const taskBaseRefs = new Map()

    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      ensureLegacyMilestones(plan)
      if (!plan || !plan.approved) throw new Error('Kế hoạch Mission chưa được duyệt. Hãy gọi mission_propose_plan trước.')
      if (plan.phase === 'completed') throw new Error('Mission này đã nghiệm thu và đóng.')
      if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')
      if (plan.completing) throw new Error('Mission đang trong quá trình đóng (seal); không thể cấp phát thêm Worker.')
      if (plan.validatingStarting || [...plan.jobs].some(job => job.role === 'validator')) {
        throw new Error('Validator đang chạy; hãy đợi Validator hoàn tất trước khi cấp phát Worker.')
      }
      startGen = plan.generation

      const byId = new Map(plan.tasks.map(t => [t.id, t]))
      let candidates
      if (Array.isArray(taskIds) && taskIds.length > 0) {
        const uniqueIds = [...new Set(taskIds.map(id => String(id ?? '').trim()).filter(Boolean))]
        candidates = uniqueIds.map(id => {
          const t = byId.get(id)
          if (!t) throw new Error(`Không tìm thấy task "${id}" trong kế hoạch Mission.`)
          if (t.status === 'in_progress' || plan.dispatchingTasks.has(id)) {
            throw new Error(`Task "${id}" đang có Worker thực thi hoặc đang được khởi tạo (${t.workerName || 'starting'}).`)
          }
          if (!isMilestoneDispatchable(plan, t.milestoneId ?? DEFAULT_MILESTONE_ID)) {
            throw new Error(
              `Task "${id}" thuộc milestone ${t.milestoneId ?? DEFAULT_MILESTONE_ID} chưa được mở: `
              + 'milestone trước đó phải hoàn tất và được cả hai validator xác nhận trước khi dispatch milestone kế tiếp.',
            )
          }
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
        earlyReturn = {
          started: [],
          failed: [],
          deferred_task_ids: [],
          running_count: plan.jobs.size,
          message: plan.jobs.size > 0
            ? `Hiện không có thêm task mới sẵn sàng; đang có ${plan.jobs.size} Worker chạy nền. Hãy kết thúc lượt để chờ các Worker hoàn tất.`
            : 'Không còn task nào ở trạng thái chờ chạy. Nếu tất cả task đã hoàn tất, hãy gọi mission_validate.',
        }
        return
      }

      const cfg = safeConfigSnapshot(agent)
      const activeCount = plan.jobs.size + plan.dispatchingTasks.size
      const availableSlots = Math.max(0, cfg.maxWorkers - activeCount)
      if (availableSlots === 0) {
        earlyReturn = {
          started: [],
          failed: [],
          deferred_task_ids: candidates.map(t => t.id),
          running_count: plan.jobs.size,
          message: `Đã đạt trần ${cfg.maxWorkers} Worker chạy đồng thời. Các task chờ lượt kế tiếp: ${candidates.map(t => t.id).join(', ')}. Hãy kết thúc lượt chờ Worker hiện tại hoàn thành.`,
        }
        return
      }

      const effectiveLimit = Math.min(availableSlots, limit ?? availableSlots)
      toStart = candidates.slice(0, effectiveLimit)
      deferred = candidates.slice(effectiveLimit).map(t => t.id)
      for (const task of toStart) plan.dispatchingTasks.add(task.id)

      // P0-1: integrate completed dependency branches BEFORE branching dependents
      // (both worktree tasks and readonly tasks depending on worktree tasks) so
      // dependent Workers always see every prerequisite's integrated tree.
      const byIdForLineage = new Map(plan.tasks.map(t => [t.id, t]))
      for (const task of [...toStart]) {
        const hasWorktreeDeps = (task.blockedBy ?? []).some(depId => {
          const dep = byIdForLineage.get(depId)
          return dep && dep.mode === 'worktree' && dep.status === 'completed'
        })
        if (task.mode !== 'worktree' && !hasWorktreeDeps) continue
        const issue = await prepareWorktreeLineage(agent, plan, task)
        if (issue) {
          plan.dispatchingTasks.delete(task.id)
          toStart = toStart.filter(candidate => candidate !== task)
          preflightFailures.push({ task_id: task.id, error: issue })
          continue
        }
        if (task.mode === 'worktree') {
          taskBaseRefs.set(task.id, plan.integration?.headSha ?? null)
        }
      }
    })

    if (earlyReturn) return earlyReturn
    if (toStart.length === 0 && preflightFailures.length > 0) {
      throw new Error(preflightFailures.map(failure => `${failure.task_id}: ${failure.error}`).join('; '))
    }

    const releaseAllReservations = () => {
      for (const t of toStart) plan.dispatchingTasks.delete(t.id)
    }

    let live
    let rootCwd
    try {
      const cfg = safeConfigSnapshot(agent)
      await ensureTeamsEnabled(agent, signal, { autoEnableTeams: cfg.autoEnableTeams })
      if (!usable(agent, plan, signal) || plan.generation !== startGen) {
        throw new Error('Cổng nhận việc của Mission đã đóng hoặc thay đổi trong lúc bật Agent Teams.')
      }
      const effectiveCfg = typeof svc.effectiveConfigFor === 'function' ? svc.effectiveConfigFor(agent) : config
      live = await validateLiveConfig(ctx, effectiveCfg, agent, signal)
      if (!usable(agent, plan, signal) || plan.generation !== startGen) {
        throw new Error('Cổng nhận việc của Mission đã đóng hoặc thay đổi trong lúc kiểm tra cấu hình model.')
      }
      rootCwd = cwdOf(agent)
      if (!isAbsolute(rootCwd ?? '')) throw new Error('Không xác định được thư mục làm việc tuyệt đối của phiên Lead.')
    } catch (error) {
      releaseAllReservations()
      throw error
    }

    const started = []
    const failed = [...preflightFailures]
    let bumpedCycle = false

    // Worker Pool bookkeeping for this wave.
    const poolMode = live.workerPoolMode ?? 'weighted'
    const inFlightCounts = new Map()
    for (const runningJob of plan.jobs) {
      if (runningJob.role !== 'worker') continue
      const key = routeKey(runningJob.route)
      if (!key) continue
      inFlightCounts.set(key, (inFlightCounts.get(key) ?? 0) + 1)
    }
    const cumulativeCounts = new Map()
    for (const knownTask of plan.tasks ?? []) {
      const key = routeKey(knownTask.route)
      if (!key) continue
      cumulativeCounts.set(key, (cumulativeCounts.get(key) ?? 0) + 1)
    }
    const inFlightWorkers = [...plan.jobs].filter(runningJob => runningJob.role === 'worker').length
    const effectiveSlots = Math.max(1, Math.min(live.maxWorkers, inFlightWorkers + toStart.length))
    const healthyPoolTiers = () => (live.workerPool ?? []).map(tier => ({
      ...tier,
      degraded: Boolean(plan.poolDegraded?.[routeKey(tier)]),
    }))
    const nextPoolTier = () => pickNextPoolTier({
      tiers: healthyPoolTiers(),
      totalSlots: effectiveSlots,
      mode: poolMode,
      inFlightCounts,
      cumulativeCounts,
    })
    const consumeSlot = tier => {
      const key = routeKey(tier)
      if (!key) return
      inFlightCounts.set(key, (inFlightCounts.get(key) ?? 0) + 1)
      cumulativeCounts.set(key, (cumulativeCounts.get(key) ?? 0) + 1)
    }
    const hasPool = Boolean(live.workerPoolConfigured || (live.workerPool?.length ?? 0) > 1)
    const pickFailoverTier = (excludeJob, triedKeys) => {
      const currentInFlight = new Map()
      for (const runningJob of plan.jobs) {
        if (runningJob === excludeJob || runningJob.role !== 'worker') continue
        const key = routeKey(runningJob.route)
        if (!key) continue
        currentInFlight.set(key, (currentInFlight.get(key) ?? 0) + 1)
      }
      const currentCumulative = new Map()
      for (const knownTask of plan.tasks ?? []) {
        const key = routeKey(knownTask.route)
        if (!key) continue
        currentCumulative.set(key, (currentCumulative.get(key) ?? 0) + 1)
      }
      const tiers = (live.workerPool ?? []).map(tier => {
        const key = routeKey(tier)
        return {
          ...tier,
          degraded: Boolean(plan.poolDegraded?.[key] || triedKeys?.has(key)),
        }
      })
      return pickNextPoolTier({
        tiers,
        totalSlots: effectiveSlots,
        mode: poolMode,
        inFlightCounts: currentInFlight,
        cumulativeCounts: currentCumulative,
      })
    }
    const persistWorkerReport = (targetTask, fullText) => {
      if (typeof fullText !== 'string' || !fullText.trim()) return null
      const artifacts = typeof artifactsFor === 'function' ? artifactsFor(sessionId) : null
      let reportPath = null
      if (typeof artifacts?.writeWorkerReport === 'function') {
        reportPath = artifacts.writeWorkerReport({
          taskId: targetTask.id,
          attempt: targetTask.attempts ?? 1,
          content: fullText,
        })
        if (reportPath && !plan.artifactsDir && artifacts.dir) {
          plan.artifactsDir = artifacts.dir
        }
      } else {
        const artifactsDir = artifacts?.dir ?? (typeof plan.artifactsDir === 'string' && plan.artifactsDir.trim() ? plan.artifactsDir : null)
        if (artifactsDir) {
          reportPath = writeWorkerReport(artifactsDir, {
            taskId: targetTask.id,
            attempt: targetTask.attempts ?? 1,
            content: fullText,
            logger: ctx?.logger,
          })
        }
      }
      if (reportPath) targetTask.lastReportPath = reportPath
      return reportPath
    }

    const reportBaseName = value => {
      const raw = String(value ?? '').trim()
      if (!raw) return null
      const last = raw.split(/[\\/]/u).filter(Boolean).pop() ?? null
      return last && /^[A-Za-z0-9._-]{1,200}$/u.test(last) ? last : null
    }
    const appendTaskRunHistory = (targetTask, activeJob, { status, finishedAt, reportPath }) => {
      if (!Array.isArray(targetTask.runHistory)) targetTask.runHistory = []
      targetTask.runHistory.push({
        attempt: targetTask.attempts ?? 1,
        workerName: activeJob.name,
        childId: activeJob.childId ?? null,
        route: activeJob.route ? { ...activeJob.route } : null,
        status,
        startedAt: activeJob.startedAt ?? targetTask.startedAt ?? null,
        finishedAt: finishedAt ?? now(),
        reportName: reportBaseName(reportPath),
      })
      if (targetTask.runHistory.length > MAX_TASK_RUN_HISTORY) {
        targetTask.runHistory = targetTask.runHistory.slice(-MAX_TASK_RUN_HISTORY)
      }
    }
    const trackChild = targetJob => {
      if (typeof trackMissionChild === 'function') trackMissionChild(targetJob, plan)
      else trackReadonlyChild(targetJob)
    }
    const untrackChild = targetRunId => {
      if (typeof untrackMissionChild === 'function') untrackMissionChild(targetRunId)
      else untrackReadonlyChild(targetRunId)
    }

    purgeQueuedMissionWakes?.(agent, plan)
    const hasReadonlyTask = toStart.some(t => t.mode === 'readonly')
    const waveCatalog = hasReadonlyTask
      ? await discoverCapabilitiesCatalog(ctx, rootCwd, signal, { scope: agent }).catch(() => null)
      : null
    const waveGitReady = Boolean(plan.integration?.worktreePath)
      || (hasReadonlyTask
        ? (await inspectGitRepo(rootCwd).catch(() => ({ gitState: 'no_git' }))).gitState === 'ready'
        : true)
    const fsInspectActive = Boolean(svc.isFsInspectActiveFor?.(agent))

    for (const task of toStart) {
      let wtInfo = null
      let targetCwd = rootCwd
      if (task.mode === 'readonly' && plan.integration?.worktreePath && existsSync(plan.integration.worktreePath)) {
        targetCwd = plan.integration.worktreePath
      }
      let leaseKey = null
      let lockAcquired = false
      let job = null
      let assignedTier = null
      const runId = `wk-${token()}`
      const wtRoot = resolveWorktreeRoot(agent)
      const prevSnapshot = {
        status: task.status,
        workerName: task.workerName,
        worktree: task.worktree,
        branch: task.branch,
        attempts: task.attempts,
        route: task.route,
        startedAt: task.startedAt ?? null,
        finishedAt: task.finishedAt ?? null,
        integrationStatus: task.integrationStatus ?? null,
        integratedHead: task.integratedHead ?? null,
        conflictFiles: task.conflictFiles ?? null,
        scopeViolation: task.scopeViolation ?? null,
        changedFiles: task.changedFiles ?? null,
      }

      const rollbackTaskFields = () => {
        task.status = prevSnapshot.status
        task.workerName = prevSnapshot.workerName
        task.worktree = prevSnapshot.worktree
        task.branch = prevSnapshot.branch
        task.attempts = prevSnapshot.attempts
        task.route = prevSnapshot.route
        task.startedAt = prevSnapshot.startedAt
        task.finishedAt = prevSnapshot.finishedAt
        task.integrationStatus = prevSnapshot.integrationStatus
        task.integratedHead = prevSnapshot.integratedHead
        task.conflictFiles = prevSnapshot.conflictFiles
        task.scopeViolation = prevSnapshot.scopeViolation
        task.changedFiles = prevSnapshot.changedFiles
      }

      try {
        signal?.throwIfAborted()
        if (!usable(agent, plan, signal) || plan.generation !== startGen) {
          throw new Error('Cổng nhận việc của Mission đã đóng hoặc tạm dừng.')
        }
        if (task.mode === 'readonly') requireGuardForReadonly('Worker chế độ readonly')

        if (task.mode === 'worktree') {
          // A fresh attempt discards prior integration verdicts for the old head.
          task.integrationStatus = null
          task.integratedHead = null
          task.conflictFiles = []
          task.scopeViolation = null
          task.changedFiles = []
          wtInfo = await ensureWorktree(rootCwd, {
            worktreeRoot: wtRoot,
            sessionId,
            missionId: plan.id,
            taskId: task.id,
            baseRef: taskBaseRefs.get(task.id) ?? null,
            reset: Boolean(resetWorktree),
          })
          // If /mission clear or pause happened mid-provisioning, cancel & clean up freshly created worktree.
          if (!usable(agent, plan, signal) || plan.generation !== startGen) {
            if (!wtInfo.reused && wtRoot) {
              await cleanupMissionWorktrees(rootCwd, { [task.id]: wtInfo }, { worktreeRoot: wtRoot }).catch(ignore)
            }
            throw new Error('Mission đã bị xóa hoặc tạm dừng trong lúc tạo worktree.')
          }
          if (leases.has(wtInfo.worktreeTop)) {
            deferred.push(task.id)
            continue
          }
          await acquireLock(wtInfo.worktreeTop, {
            worktreeRoot: wtRoot,
            runId,
            taskId: task.id,
            missionId: plan.id,
          })
          lockAcquired = true
          if (!usable(agent, plan, signal) || plan.generation !== startGen) {
            await Promise.resolve(releaseLock(wtInfo.worktreeTop, { runId, worktreeRoot: wtRoot })).catch(ignore)
            lockAcquired = false
            if (!wtInfo.reused && wtRoot) {
              await cleanupMissionWorktrees(rootCwd, { [task.id]: wtInfo }, { worktreeRoot: wtRoot }).catch(ignore)
            }
            throw new Error('Mission đã bị xóa hoặc tạm dừng ngay sau khi khóa worktree.')
          }
          targetCwd = wtInfo.cwd
          leaseKey = wtInfo.worktreeTop
          plan.worktrees[task.id] = wtInfo
        }

        assignedTier = nextPoolTier()
        if (!assignedTier) {
          throw new Error(
            'Worker Pool không còn model nào khả dụng (tất cả đã bị đánh dấu degraded hoặc weight = 0). '
            + 'Hãy chạy /mission models, sửa Worker Pool trong Settings → Plugins → Mission Pilot, rồi thử lại.',
          )
        }
        consumeSlot(assignedTier)

        const workerName = makeSubagentName('worker', task.id)
        const taskGitReady = task.mode === 'worktree' ? true : waveGitReady
        const prompt = formatWorkerPrompt(plan, task, wtInfo, retryNotes, {
          platform: process.platform,
          isGitReady: taskGitReady,
          fsInspectActive,
        })
        const failoverState = {
          triedKeys: new Set(),
          retries: 0,
          maxRetries: Math.max(0, (live.workerPool?.length ?? 1) - 1),
        }
        // Reserve the child id before dispatch so a guard hit or agent/created
        // isolation hook during startup can still be matched to this job (C4).
        const reservedChildId = randomUUID()
        const grantedTaskSkills = (Array.isArray(plan.capabilityGrants) ? plan.capabilityGrants : [])
          .filter(g => g?.target === 'all_workers' || g?.target === `task:${task.id}`)
          .flatMap(g => (Array.isArray(g.addedSkills) ? g.addedSkills : []))
        const taskSkills = [...new Set([
          ...(Array.isArray(plan.capabilities?.skills) ? plan.capabilities.skills : []),
          ...(Array.isArray(task.skills) ? task.skills : []),
          ...grantedTaskSkills,
        ])]
        const readonlyExtraAllowedTools = task.mode === 'readonly'
          ? buildRoleAllowlist('worker_readonly', {
            plan,
            task,
            catalog: waveCatalog,
            isGitReady: taskGitReady,
            fsInspectActive,
          })
          : []
        const buildWorkerIsolationProfile = () => ({
          role: task.mode === 'readonly' ? 'worker_readonly' : 'worker_worktree',
          plan,
          task,
          isGitReady: taskGitReady,
          fsInspectActive,
          toolIsolation: live.toolIsolation ?? 'strict',
          skills: taskSkills,
          personaSlug: task.personaSlug ?? null,
          cwd: targetCwd,
          suppressRuntimeContext: true,
          filterPromptSections: true,
        })
        job = {
          runId,
          name: workerName,
          role: 'worker',
          mode: task.mode,
          isGitReady: taskGitReady,
          taskId: task.id,
          milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
          personaSlug: task.personaSlug ?? null,
          personaName: task.personaName ?? null,
          ...(readonlyExtraAllowedTools.length > 0 ? { extraAllowedTools: readonlyExtraAllowedTools } : {}),
          route: tierRoute(assignedTier),
          cwd: targetCwd,
          branch: wtInfo?.branch ?? null,
          worktreeTop: wtInfo?.worktreeTop ?? null,
          leaseKey,
          lockAcquired,
          state: 'running',
          childId: reservedChildId,
          sessionId,
          startedAt: now(),
          deadlineMs: live.workerTimeoutMs,
          timer: null,
          softTimer: null,
          ctrl: new AbortController(),
          start: null,
          activation: null,
          stopping: null,
          settled: null,
          finished: false,
        }
        plan.jobs.add(job)
        if (leaseKey) leases.set(leaseKey, job)

        const startSignal = AbortSignal.any([signal, job.ctrl.signal].filter(Boolean))
        registerPendingChildIsolation?.(reservedChildId, buildWorkerIsolationProfile())
        trackChild(job)
        job.start = Promise.resolve().then(async () => {
          startSignal.throwIfAborted()
          if (!usable(agent, plan, startSignal) || plan.generation !== startGen) {
            throw new Error('Cổng Mission đã đóng trước khi khởi chạy Worker.')
          }

          let candidate = assignedTier
          let lastRouteError = null
          while (candidate) {
            const key = routeKey(candidate)
            if (failoverState.triedKeys.has(key)) break
            failoverState.triedKeys.add(key)
            startSignal.throwIfAborted()
            try {
              const activation = await dispatch(ctx, { agent }, {
                role: 'worker',
                mode: task.mode,
                route: tierRoute(candidate),
                prompt,
                name: workerName,
                label: `Mission · ${task.id}`,
                cwd: targetCwd,
                worktreeTop: wtInfo?.worktreeTop,
                delivery: 'caller',
                childId: reservedChildId,
                autoEnableTeams: live.autoEnableTeams,
                signal: startSignal,
              })
              job.route = {
                ...tierRoute(candidate),
                ...(candidate.priority === undefined ? {} : { priority: candidate.priority }),
              }
              return activation
            } catch (error) {
              // Only route/model/provider/policy rejections are failover-eligible; user
              // aborts, worktree problems, gate closures and duplicate names are
              // real failures that must surface unchanged.
              if (startSignal.aborted || !isRouteSelectionFailure(error)) throw error
              lastRouteError = error
              markPoolTierDegraded(ctx, plan, candidate, error, now())
              candidate = nextPoolTier()
              if (candidate) consumeSlot(candidate)
            }
          }

          const detail = lastRouteError?.message ? String(lastRouteError.message) : 'không rõ lỗi route'
          throw new Error(
            `Không thể khởi chạy Worker trên bất kỳ model nào còn khả dụng trong Worker Pool. Lỗi route cuối: ${detail}`,
          )
        }).catch(error => {
          clearPendingChildIsolation?.(reservedChildId)
          untrackChild(job.runId)
          throw error
        })

        const activation = await job.start
        if (!activation || typeof activation.dispose !== 'function' || typeof activation.result?.then !== 'function') {
          throw new Error('Dịch vụ subagent trả về activation không hợp lệ.')
        }
        job.activation = activation
        job.childId = activation.childId ?? reservedChildId
        job.name = activation.name || workerName
        untrackChild(job.runId)
        trackChild(job)

        // Check gate BEFORE mutating task fields or attaching `.then` (BUG-P1-03).
        if (!usable(agent, plan, startSignal) || job.stopping || plan.generation !== startGen) {
          const stopRes = await svc.stopJob(job, 'gate-closed', live.disposeGraceMs)
          finish(agent, plan, job, { reason: 'aborted', text: 'Mission đóng trong lúc khởi tạo Worker.' }, {
            terminalState: stopRes?.outcome === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'stopped',
          })
          throw new Error('Mission đã tạm dừng/đóng ngay trong lúc khởi tạo Worker.')
        }

        task.status = 'in_progress'
        task.workerName = job.name
        task.childId = job.childId
        task.lastError = null
        task.worktree = targetCwd
        task.branch = wtInfo?.branch ?? null
        task.route = job.route ? { ...job.route } : null
        task.attempts = (task.attempts ?? 0) + 1
        task.startedAt = now()
        task.finishedAt = null
        plan.phase = 'executing'
        if (!bumpedCycle) {
          plan.validationCycle++
          bumpedCycle = true
        }
        armJobDeadline(agent, plan, job, live.workerTimeoutMs, live.disposeGraceMs)
        syncGoalDisarm?.(agent, plan)
        persist(agent, plan)

        await syncTeamTaskOnStart(agent, task, activation.childId, startSignal)

        const attemptPostActivationFailover = async (failedJob, routeError, failSum) => {
          const failedKey = routeKey(failedJob.route)
          if (failedKey) failoverState.triedKeys.add(failedKey)
          if (failedJob.route) {
            markPoolTierDegraded(ctx, plan, failedJob.route, routeError, now())
          }
          if (
            isClosed()
            || !usable(agent, plan)
            || plan.generation !== startGen
            || plan.completing
            || plan.validatingStarting
            || plan.phase === 'validating'
            || failedJob.stopping
            || failedJob.timedOut
            || failedJob.ctrl.signal.aborted
            || failoverState.retries >= failoverState.maxRetries
          ) {
            return false
          }
          const nextTier = pickFailoverTier(failedJob, failoverState.triedKeys)
          if (!nextTier) return false

          failedJob.terminalSettled = true
          if (failedJob.timer) {
            clearTimeout(failedJob.timer)
            failedJob.timer = null
          }
          failoverState.retries++

          const nextWorkerName = makeSubagentName('worker', task.id)
          const nextChildId = randomUUID()
          const transferLock = Boolean(failedJob.lockAcquired && failedJob.worktreeTop)
          const retryRunId = transferLock ? failedJob.runId : `wk-${token()}`
          if (transferLock) failedJob.lockAcquired = false

          const retryJob = {
            runId: retryRunId,
            name: nextWorkerName,
            role: 'worker',
            mode: task.mode,
            isGitReady: taskGitReady,
            taskId: task.id,
            milestoneId: task.milestoneId ?? DEFAULT_MILESTONE_ID,
            personaSlug: task.personaSlug ?? null,
            personaName: task.personaName ?? null,
            ...(readonlyExtraAllowedTools.length > 0 ? { extraAllowedTools: readonlyExtraAllowedTools } : {}),
            route: tierRoute(nextTier),
            cwd: targetCwd,
            branch: wtInfo?.branch ?? null,
            worktreeTop: wtInfo?.worktreeTop ?? null,
            leaseKey,
            lockAcquired: transferLock,
            state: 'running',
            childId: nextChildId,
            sessionId,
            startedAt: now(),
            deadlineMs: live.workerTimeoutMs,
            timer: null,
            softTimer: null,
            ctrl: new AbortController(),
            start: null,
            activation: null,
            stopping: null,
            settled: null,
            finished: false,
          }

          plan.jobs.add(retryJob)
          if (leaseKey) leases.set(leaseKey, retryJob)
          finish(agent, plan, failedJob, failSum, { terminalState: 'settled' })

          ctx.logger?.warn?.(
            `Mission: Worker @${failedJob.name} (${task.id}) lỗi route/policy trên ${poolTierModel(failedJob.route)} sau kích hoạt; tự động chuyển sang ${poolTierModel(nextTier)} (@${nextWorkerName}).`,
          )

          const retryStartSignal = retryJob.ctrl.signal
          registerPendingChildIsolation?.(nextChildId, buildWorkerIsolationProfile())
          trackChild(retryJob)
          retryJob.start = Promise.resolve().then(async () => {
            retryStartSignal.throwIfAborted()
            if (isClosed() || !usable(agent, plan, retryStartSignal) || plan.generation !== startGen) {
              throw new Error('Cổng Mission đã đóng trước khi thử lại Worker trên bậc Pool kế tiếp.')
            }

            let candidate = nextTier
            let lastRouteError = routeError
            while (candidate) {
              const key = routeKey(candidate)
              if (failoverState.triedKeys.has(key)) break
              failoverState.triedKeys.add(key)
              retryStartSignal.throwIfAborted()
              try {
                const retryAct = await dispatch(ctx, { agent }, {
                  role: 'worker',
                  mode: task.mode,
                  route: tierRoute(candidate),
                  prompt,
                  name: nextWorkerName,
                  label: `Mission · ${task.id}`,
                  cwd: targetCwd,
                  worktreeTop: wtInfo?.worktreeTop,
                  delivery: 'caller',
                  childId: nextChildId,
                  autoEnableTeams: live.autoEnableTeams,
                  signal: retryStartSignal,
                })
                retryJob.route = {
                  ...tierRoute(candidate),
                  ...(candidate.priority === undefined ? {} : { priority: candidate.priority }),
                }
                return retryAct
              } catch (error) {
                if (retryStartSignal.aborted || !isRouteSelectionFailure(error)) throw error
                lastRouteError = error
                markPoolTierDegraded(ctx, plan, candidate, error, now())
                candidate = pickFailoverTier(retryJob, failoverState.triedKeys)
              }
            }

            const detail = lastRouteError?.message ? String(lastRouteError.message) : 'không rõ lỗi route'
            throw new Error(
              `Không thể khởi chạy lại Worker trên bất kỳ model nào còn khả dụng trong Worker Pool. Lỗi route cuối: ${detail}`,
            )
          }).catch(error => {
            clearPendingChildIsolation?.(nextChildId)
            untrackChild(retryJob.runId)
            throw error
          })

          try {
            const retryActivation = await retryJob.start
            if (!retryActivation || typeof retryActivation.dispose !== 'function' || typeof retryActivation.result?.then !== 'function') {
              throw new Error('Dịch vụ subagent trả về activation không hợp lệ khi failover.')
            }
            retryJob.activation = retryActivation
            retryJob.childId = retryActivation.childId ?? nextChildId
            retryJob.name = retryActivation.name || nextWorkerName
            untrackChild(retryJob.runId)
            trackChild(retryJob)

            if (isClosed() || !usable(agent, plan, retryStartSignal) || retryJob.stopping || plan.generation !== startGen) {
              const stopRes = typeof svc.stopJob === 'function'
                ? await svc.stopJob(retryJob, 'gate-closed', live.disposeGraceMs)
                : { outcome: 'stopped' }
              finish(agent, plan, retryJob, { reason: 'aborted', text: 'Mission đóng trong lúc failover Worker.' }, {
                terminalState: stopRes?.outcome === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'stopped',
              })
              return true
            }

            task.status = 'in_progress'
            task.workerName = retryJob.name
            task.childId = retryJob.childId
            task.lastError = null
            task.route = retryJob.route ? { ...retryJob.route } : null
            task.attempts = (task.attempts ?? 0) + 1
            task.startedAt = now()
            task.finishedAt = null
            armJobDeadline(agent, plan, retryJob, live.workerTimeoutMs, live.disposeGraceMs)
            syncGoalDisarm?.(agent, plan)
            persist(agent, plan)

            await syncTeamTaskOnStart(agent, task, retryActivation.childId, retryStartSignal)
            attachSettlement(retryJob, retryActivation)
            return true
          } catch (retryError) {
            if (retryJob.activation && !retryJob.stopping) {
              await Promise.resolve(retryJob.activation.dispose()).catch(ignore)
            }
            const retryMsg = retryError?.message || String(retryError)
            if (retryJob.stopping || isClosed() || !usable(agent, plan) || plan.generation !== startGen) {
              if (!retryJob.finished) {
                finish(agent, plan, retryJob, { reason: 'aborted', text: retryMsg }, { terminalState: 'stopped' })
              }
              return true
            }
            if (!retryJob.finished) {
              task.status = 'failed'
              task.finishedAt = now()
              task.lastSummary = retryMsg
              task.lastError = clipText(retryMsg, 400)
              appendTaskRunHistory(task, retryJob, { status: 'failed', finishedAt: task.finishedAt, reportPath: null })
              recordRecentJob?.(plan, retryJob, { state: 'failed', finishedAt: task.finishedAt, reportName: null, error: retryMsg })
              await syncTeamTaskOnFinish(agent, task, false).catch(ignore)
              syncMissionArtifacts(agent, plan, 'plan')
              const didFinish = finish(agent, plan, retryJob, { reason: 'error', text: retryMsg }, { terminalState: 'stopped' })
              if (didFinish) {
                enqueueLeadWake(agent, plan, {
                  role: 'worker',
                  name: retryJob.name,
                  taskId: task.id,
                  mode: task.mode,
                  stopReason: 'error',
                  summary: retryMsg,
                  model: poolTierModel(retryJob.route),
                }, { immediate: plan.jobs.size === 0 })
              }
            }
            return true
          }
        }

        const attachSettlement = (activeJob, activeActivation) => {
          activeJob.settled = activeActivation.result.then(
            async res => {
              if (activeJob.finished || activeJob.terminalSettled) return
              let sum = { reason: 'error', text: '', fullText: '' }
              let okRun = false
              let reportPath = null
              let handoffRetried = false
              try {
                sum = summarize(res)
                if (sum.reason === 'error') {
                  const routeError = classifyPostActivationRouteFailure({ res, sum, hasPool })
                  if (routeError) {
                    const failText = sum.text || routeError.message
                    const retried = await attemptPostActivationFailover(
                      activeJob,
                      routeError,
                      { reason: 'error', text: failText, fullText: sum.fullText },
                    )
                    if (retried) {
                      handoffRetried = true
                      return
                    }
                    if (!sum.text && routeError.message) {
                      sum = { ...sum, text: routeError.message }
                    }
                  }
                }
                okRun = sum.reason === 'completed'
                task.finishedAt = now()
                // Only adopt host-reported usage; never synthesize token numbers.
                const reportedUsage = res?.usage ?? res?.tokenUsage ?? res?.result?.usage ?? null
                if (isPlainObject(reportedUsage)) task.usage = { ...reportedUsage }
                if (task.mode === 'worktree' && wtInfo?.worktreeTop) {
                  task.gitSummary = await summarizeWorktreeState(wtInfo.worktreeTop, wtInfo.baseHead).catch(() => null)
                  // P0-7: surface scope violations immediately (also re-checked at integration).
                  if (okRun && task.gitSummary?.head && Array.isArray(task.writeScopes) && task.writeScopes.length > 0) {
                    const scopeCheck = await checkTaskScopeDiff(
                      wtInfo.worktreeTop,
                      task.gitSummary.baseHead ?? wtInfo.baseHead,
                      task.gitSummary.head,
                      task.writeScopes,
                    ).catch(() => null)
                    if (scopeCheck?.enforced && !scopeCheck.ok) {
                      task.integrationStatus = INTEGRATION_TASK_STATUS.outOfScope
                      task.scopeViolation = { violatingPaths: scopeCheck.violatingPaths, checkedAt: now() }
                    }
                  }
                  if (okRun && !task.integrationStatus && task.gitSummary
                    && (task.gitSummary.commits?.length ?? 0) === 0
                    && (task.gitSummary.dirtyFiles?.length ?? 0) === 0) {
                    task.integrationStatus = INTEGRATION_TASK_STATUS.noChanges
                  }
                }
                if (activeJob.finished || activeJob.terminalSettled) return
                task.status = okRun ? 'completed' : 'failed'
                task.lastSummary = sum.text
                task.lastError = okRun ? null : clipText(sum.text || `stopReason=${sum.reason}`, 400)
                reportPath = persistWorkerReport(task, sum.fullText)
                appendTaskRunHistory(task, activeJob, {
                  status: okRun ? 'completed' : 'failed',
                  finishedAt: task.finishedAt,
                  reportPath,
                })
                recordRecentJob?.(plan, activeJob, {
                  state: okRun ? 'completed' : 'failed',
                  finishedAt: task.finishedAt,
                  reportName: reportBaseName(reportPath),
                  error: okRun ? null : (sum.text || sum.reason),
                })
                await syncTeamTaskOnFinish(agent, task, okRun)
                syncMissionArtifacts(agent, plan, 'plan')
              } catch (handlerErr) {
                ctx.logger?.warn?.(`Mission: lỗi xử lý kết quả Worker @${activeJob.name}: ${handlerErr?.message || String(handlerErr)}`)
                task.status = 'failed'
                task.finishedAt = now()
                const errText = handlerErr?.message || String(handlerErr)
                task.lastError = clipText(errText, 400)
                sum = { reason: 'error', text: errText, fullText: '' }
                appendTaskRunHistory(task, activeJob, { status: 'failed', finishedAt: task.finishedAt, reportPath: null })
                recordRecentJob?.(plan, activeJob, { state: 'failed', finishedAt: task.finishedAt, reportName: null, error: errText })
              } finally {
                if (!handoffRetried) {
                  const didFinish = finish(agent, plan, activeJob, sum, { terminalState: 'settled' })
                  if (didFinish) {
                    enqueueLeadWake(agent, plan, {
                      role: 'worker',
                      name: activeJob.name,
                      taskId: task.id,
                      mode: task.mode,
                      ...(reportPath ? { reportPath } : {}),
                      stopReason: sum.reason,
                      summary: sum.text,
                      model: poolTierModel(activeJob.route),
                      branch: task.gitSummary?.branch ?? task.branch ?? null,
                      commits: task.gitSummary?.commits?.length ?? 0,
                      dirtyCount: task.gitSummary?.dirtyFiles?.length ?? 0,
                      integrationStatus: task.integrationStatus ?? null,
                      conflictFiles: Array.isArray(task.conflictFiles) ? task.conflictFiles : [],
                      violatingPaths: task.scopeViolation?.violatingPaths ?? [],
                    }, { immediate: plan.jobs.size === 0 })
                  }
                }
              }
            },
            async errReason => {
              if (activeJob.finished || activeJob.terminalSettled) return
              const msg = errReason?.message ? String(errReason.message) : ''
              let handoffRetried = false
              try {
                const routeError = classifyPostActivationRouteFailure({ errReason, hasPool })
                if (routeError) {
                  const failText = msg || routeError.message
                  const retried = await attemptPostActivationFailover(
                    activeJob,
                    routeError,
                    { reason: 'error', text: failText, fullText: '' },
                  )
                  if (retried) {
                    handoffRetried = true
                    return
                  }
                }
                if (!activeJob.finished && !activeJob.terminalSettled) {
                  task.status = 'failed'
                  task.finishedAt = now()
                  if (msg) task.lastSummary = msg
                  task.lastError = clipText(msg || 'Worker thất bại', 400)
                  appendTaskRunHistory(task, activeJob, { status: 'failed', finishedAt: task.finishedAt, reportPath: null })
                  recordRecentJob?.(plan, activeJob, { state: 'failed', finishedAt: task.finishedAt, reportName: null, error: msg || 'error' })
                  await syncTeamTaskOnFinish(agent, task, false)
                  syncMissionArtifacts(agent, plan, 'plan')
                }
              } catch (handlerErr) {
                ctx.logger?.warn?.(`Mission: lỗi xử lý thất bại Worker @${activeJob.name}: ${handlerErr?.message || String(handlerErr)}`)
              } finally {
                if (!handoffRetried) {
                  const didFinish = finish(agent, plan, activeJob, { reason: 'error', text: msg }, { terminalState: 'settled' })
                  if (didFinish) {
                    enqueueLeadWake(agent, plan, {
                      role: 'worker',
                      name: activeJob.name,
                      taskId: task.id,
                      mode: task.mode,
                      stopReason: 'error',
                      summary: msg,
                      model: poolTierModel(activeJob.route),
                    }, { immediate: plan.jobs.size === 0 })
                  }
                }
              }
            },
          ).catch(unhandled => {
            ctx.logger?.warn?.(`Mission: ngoại lệ cuối trên Worker @${activeJob.name}: ${unhandled?.message || String(unhandled)}`)
          })
        }

        attachSettlement(job, activation)

        started.push({
          task_id: task.id,
          worker_name: job.name,
          mode: task.mode,
          cwd: targetCwd,
          branch: wtInfo?.branch ?? '(workspace)',
          model: poolTierModel(job.route),
          ...(job.route?.priority === undefined ? {} : { priority: job.route.priority }),
        })
      } catch (error) {
        rollbackTaskFields()
        if (job) {
          if (!job.finished) {
            finish(agent, plan, job, { reason: 'error', text: error?.message ?? '' }, { terminalState: 'stopped' })
          }
        } else if (lockAcquired && wtInfo?.worktreeTop) {
          await Promise.resolve(releaseLock(wtInfo.worktreeTop, { runId, worktreeRoot: wtRoot })).catch(ignore)
        }
        failed.push({
          task_id: task.id,
          error: error?.message || String(error),
        })
        if (started.length === 0 && toStart.length === 1) {
          releaseAllReservations()
          throw error
        }
      } finally {
        plan.dispatchingTasks.delete(task.id)
      }
    }

    if (started.length === 0 && failed.length > 0) {
      throw new Error(failed.map(f => `${f.task_id}: ${f.error}`).join('; '))
    }

    const summaryLines = [
      `Đã khởi chạy ${started.length} Worker song song (${started.map(s => `${s.task_id} → @${s.worker_name}`).join(', ')}).`,
      ...(failed.length ? [`Không khởi chạy được ${failed.length} task: ${failed.map(f => `${f.task_id} (${f.error})`).join('; ')}.`] : []),
      ...(deferred.length ? [`Các task chờ slot trống tiếp theo: ${deferred.join(', ')}.`] : []),
      'Khi các Worker hoàn thành, kết quả sẽ tự động được gộp và gửi về đánh thức phiên Lead. Hãy kết thúc lượt hiện tại để chờ báo cáo từ các Worker — KHÔNG chạy `sleep` hay vòng lặp polling chờ Worker.',
    ]
    return {
      started,
      failed,
      deferred_task_ids: deferred,
      running_count: plan.jobs.size,
      message: summaryLines.join('\n'),
    }
  }

  return { dispatchTasks }
}
