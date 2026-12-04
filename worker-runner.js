// Worker dispatch orchestration: prioritized pool failover, isolated worktrees,
// lineage preparation, deadlines, and result settlement.
import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { makeSubagentName } from './dispatch.js'
import { cleanupMissionWorktrees, summarizeWorktreeState } from './worktree.js'
import { INTEGRATION_TASK_STATUS, checkTaskScopeDiff } from './integration.js'
import { DEFAULT_MILESTONE_ID, isMilestoneDispatchable } from './contract.js'
import { pickNextPoolTier, routeKey } from './pool.js'
import { validateLiveConfig } from './models.js'
import { buildWorkerPrompt } from './plan-review.js'
import { ensureLegacyMilestones } from './projection.js'
import {
  ignore,
  isPlainObject,
  isRouteSelectionFailure,
  markPoolTierDegraded,
  poolTierModel,
  summarize,
  tierRoute,
  token,
} from './util.js'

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
    requireGuardForReadonly,
    trackReadonlyChild,
    untrackReadonlyChild,
    armJobDeadline,
    finish,
    enqueueLeadWake,
    prepareWorktreeLineage,
    syncMissionArtifacts,
    readyTasksOf,
    dispatch,
    ensureWorktree,
    acquireLock,
    releaseLock,
    leases,
    isClosed,
  } = svc

  async function dispatchTasks(agent, { taskIds, retryNotes, limit } = {}, signal) {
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

      const cfg = safeConfigSnapshot()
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
      // so a dependent Worker always starts from its prerequisite's integrated tree.
      for (const task of [...toStart]) {
        if (task.mode !== 'worktree') continue
        const issue = await prepareWorktreeLineage(agent, plan, task)
        if (issue) {
          plan.dispatchingTasks.delete(task.id)
          toStart = toStart.filter(candidate => candidate !== task)
          preflightFailures.push({ task_id: task.id, error: issue })
          continue
        }
        taskBaseRefs.set(task.id, plan.integration?.headSha ?? null)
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
      const cfg = safeConfigSnapshot()
      await ensureTeamsEnabled(agent, signal, { autoEnableTeams: cfg.autoEnableTeams })
      if (!usable(agent, plan, signal) || plan.generation !== startGen) {
        throw new Error('Cổng nhận việc của Mission đã đóng hoặc thay đổi trong lúc bật Agent Teams.')
      }
      live = await validateLiveConfig(ctx, config, agent, signal)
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

    for (const task of toStart) {
      let wtInfo = null
      let targetCwd = rootCwd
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
        const prompt = buildWorkerPrompt(plan, task, wtInfo, retryNotes)
        // Reserve the child id before dispatch so a guard hit during startup can
        // still be matched to this job (C4).
        const reservedChildId = randomUUID()
        job = {
          runId,
          name: workerName,
          role: 'worker',
          mode: task.mode,
          taskId: task.id,
          route: tierRoute(assignedTier),
          cwd: targetCwd,
          worktreeTop: wtInfo?.worktreeTop ?? null,
          leaseKey,
          lockAcquired,
          state: 'running',
          childId: reservedChildId,
          sessionId,
          startedAt: now(),
          deadlineMs: live.workerTimeoutMs,
          timer: null,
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
        trackReadonlyChild(job)
        job.start = Promise.resolve().then(async () => {
          startSignal.throwIfAborted()
          if (!usable(agent, plan, startSignal) || plan.generation !== startGen) {
            throw new Error('Cổng Mission đã đóng trước khi khởi chạy Worker.')
          }

          let candidate = assignedTier
          let lastRouteError = null
          const tried = new Set()
          while (candidate) {
            const key = routeKey(candidate)
            if (tried.has(key)) break
            tried.add(key)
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
              // Only route/model/provider rejections are failover-eligible; user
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
          untrackReadonlyChild(job.runId)
          throw error
        })

        const activation = await job.start
        if (!activation || typeof activation.dispose !== 'function' || typeof activation.result?.then !== 'function') {
          throw new Error('Dịch vụ subagent trả về activation không hợp lệ.')
        }
        job.activation = activation
        job.childId = activation.childId ?? reservedChildId
        job.name = activation.name || workerName
        untrackReadonlyChild(job.runId)
        trackReadonlyChild(job)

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
        persist(agent, plan)

        await syncTeamTaskOnStart(agent, task, activation.childId, startSignal)

        job.settled = activation.result.then(
          async res => {
            if (job.finished || job.terminalSettled) return
            let sum = { reason: 'error', text: '' }
            let okRun = false
            try {
              sum = summarize(res)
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
              }
              if (job.finished || job.terminalSettled) return
              task.status = okRun ? 'completed' : 'failed'
              task.lastSummary = sum.text
              await syncTeamTaskOnFinish(agent, task, okRun)
              syncMissionArtifacts(agent, plan, 'plan')
            } catch (handlerErr) {
              ctx.logger?.warn?.(`Mission: lỗi xử lý kết quả Worker @${job.name}: ${handlerErr?.message || String(handlerErr)}`)
              task.status = 'failed'
              task.finishedAt = now()
              sum = { reason: 'error', text: handlerErr?.message || String(handlerErr) }
            } finally {
              const didFinish = finish(agent, plan, job, sum, { terminalState: 'settled' })
              if (didFinish) {
                enqueueLeadWake(agent, plan, {
                  role: 'worker',
                  name: job.name,
                  taskId: task.id,
                  stopReason: sum.reason,
                  summary: sum.text,
                  model: poolTierModel(job.route),
                  branch: task.gitSummary?.branch ?? task.branch ?? null,
                  commits: task.gitSummary?.commits?.length ?? 0,
                  dirtyCount: task.gitSummary?.dirtyFiles?.length ?? 0,
                  integrationStatus: task.integrationStatus ?? null,
                  conflictFiles: Array.isArray(task.conflictFiles) ? task.conflictFiles : [],
                  violatingPaths: task.scopeViolation?.violatingPaths ?? [],
                }, { immediate: plan.jobs.size === 0 })
              }
            }
          },
          async errReason => {
            if (job.finished || job.terminalSettled) return
            const msg = errReason?.message ? String(errReason.message) : ''
            try {
              if (!job.finished) {
                task.status = 'failed'
                task.finishedAt = now()
                if (msg) task.lastSummary = msg
                await syncTeamTaskOnFinish(agent, task, false)
              }
            } catch (handlerErr) {
              ctx.logger?.warn?.(`Mission: lỗi xử lý thất bại Worker @${job.name}: ${handlerErr?.message || String(handlerErr)}`)
            } finally {
              const didFinish = finish(agent, plan, job, { reason: 'error', text: msg }, { terminalState: 'settled' })
              if (didFinish) {
                enqueueLeadWake(agent, plan, {
                  role: 'worker',
                  name: job.name,
                  taskId: task.id,
                  stopReason: 'error',
                  summary: msg,
                  model: poolTierModel(job.route),
                }, { immediate: plan.jobs.size === 0 })
              }
            }
          },
        ).catch(unhandled => {
          ctx.logger?.warn?.(`Mission: ngoại lệ cuối trên Worker @${job.name}: ${unhandled?.message || String(unhandled)}`)
        })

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
      'Khi các Worker hoàn thành, kết quả sẽ tự động được gộp và gửi về đánh thức phiên Lead. Hãy kết thúc lượt hiện tại để chờ báo cáo từ các Worker.',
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
