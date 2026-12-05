// Mission controller core: per-root state, session persistence, job lifecycle,
// integration/lineage, completion/seal, and wiring of the extracted modules.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { dispatchRole } from './dispatch.js'
import {
  acquireWorktreeLock,
  cleanupMissionWorktrees,
  ensureTaskWorktree,
  inspectGitRepo,
  inspectUnmergedWorktrees,
  releaseWorktreeLock,
  summarizeWorktreeState,
  validateWorktree,
} from './worktree.js'
import { importHostModule } from './schema.js'
import {
  INTEGRATION_TASK_STATUS,
  checkTaskScopeDiff,
  ensureIntegrationWorktree,
  inspectMissionIntegration,
  inspectUserTestingMutations,
  isCommitAncestor,
  mergeTaskBranch,
  resolveGitHead,
  resolveGitRev,
  restoreUserTestingWorktree,
  retireIntegrationWorktree,
  topologicalTaskOrder,
} from './integration.js'
import {
  DEFAULT_MILESTONE_ID,
  appendFixTasks,
  assertionSummary,
  currentValidationBudgetTarget,
  ensureValidationBudget,
  evaluateFinalAcceptance,
  clearValidationBudgetBlocked,
  setValidationBudgetCeiling,
  isMilestoneDispatchable,
  isMilestoneRecordUnlocked,
  isValidationBudgetExhausted,
  milestoneProgress,
  recordCumulativeValidation,
  recordMilestoneValidation,
  requiredAssertionsFor,
  sortedMilestones,
  syncMilestoneStatuses,
  validateAssertionResults,
  recordValidationBudgetRound,
  validationBudgetKey,
  validationBudgetState,
} from './contract.js'
import { createValidatorRunner, extractValidatorOutcome, isPassingValidatorVerdict } from './validation.js'
import { createMissionArtifacts } from './artifacts.js'
import {
  DEFAULT_MAX_VALIDATION_ROUNDS,
  MAX_HISTORY_ENTRIES,
  createMissionStore,
  defaultStorageRoot,
  hydratePlan,
  serializePlan,
} from './state.js'
import {
  checkGoalTool,
  checkMissionLeadTool,
  checkPlanningTool,
  checkReadonlyTool,
  checkUserTestingTool,
} from './guard.js'
import {
  MISSION_GOAL_MAX_ROUNDS,
  MISSION_RECORD_TYPE,
  buildMissionWireView,
  createGoalSync,
  createTeamSync,
  ensureLegacyMilestones,
  jobCountsOf,
} from './projection.js'
import { DEFAULT_REVIEW_TIMEOUT_MS, buildEscalationMarkdown, createPlanReview } from './plan-review.js'
import { createWorkerRunner } from './worker-runner.js'
import { createCommands } from './commands.js'
import { recordMissionHistory } from './history.js'
import {
  clipText,
  ignore,
  isPlainObject,
  isPassingVerdict,
  token,
  withTimeout,
  boundedSetAdd as boundedAdd,
  createMissionMessage as requireMissionMessage,
  poolTierModel as modelLabel,
  summarize as requireSummarize,
} from './util.js'
import { inspectConfig as inspectConfigLocal } from './models.js'

const ESCALATE_QUESTION_ID = 'mission-validation-escalation'
const SEAL_WITH_WARNING_LABEL = 'Chấp nhận & Đóng Mission (kèm cảnh báo)'
const EXTEND_VALIDATION_LABEL = 'Chạy thêm 1 vòng kiểm định'
const ABORT_MISSION_LABEL = 'Tạm dừng Mission (chờ xử lý thủ công)'
const DEFAULT_WAKE_BATCH_MS = 150
const MAX_SESSION_CACHE_ENTRIES = 500
const LAZY_GC_INTERVAL_MS = 12 * 60 * 60 * 1000

const sessionHost = await importHostModule('@deepseek-ai/dsh-session').catch(() => null)

/**
 * Each mount owns its gates, per-root Mission state (backed by session storage across HMR),
 * per-session serialization mutex, monotonic generation guard, and exact activation handles.
 */
export function createController(
  ctx,
  config,
  {
    dispatch = dispatchRole,
    worktree = validateWorktree,
    ensureWorktree = ensureTaskWorktree,
    acquireLock = acquireWorktreeLock,
    releaseLock = releaseWorktreeLock,
    stateDir = undefined,
    // Left undefined on purpose: an explicit option (tests/embedders) wins, and
    // otherwise the Host configuration decides (see below).
    maxValidationRounds = undefined,
    wakeBatchMs = DEFAULT_WAKE_BATCH_MS,
    now = Date.now,
  } = {},
) {
  let closed = false
  let lastGcAt = -Infinity
  // The explicit option (used by tests/embedders) wins; otherwise the Host
  // configuration's `maxValidationRounds` becomes the per-bucket default.
  const configuredMaxRounds = (() => {
    try {
      const value = inspectConfigLocal(config)?.maxValidationRounds
      return Number.isInteger(value) && value >= 1 ? value : undefined
    } catch {
      return undefined
    }
  })()
  const defaultMaxValidationRounds = Number.isInteger(maxValidationRounds) && maxValidationRounds >= 1
    ? maxValidationRounds
    : (configuredMaxRounds ?? DEFAULT_MAX_VALIDATION_ROUNDS)
  const defaultValidationBudgetScope = (() => {
    try {
      return inspectConfigLocal(config)?.validationBudgetScope === 'mission' ? 'mission' : 'milestone'
    } catch {
      return 'milestone'
    }
  })()
  const resolvedWakeBatchMs = Number.isSafeInteger(wakeBatchMs) && wakeBatchMs >= 0
    ? wakeBatchMs
    : DEFAULT_WAKE_BATCH_MS
  const resolvedStateDir = stateDir !== undefined
    ? stateDir
    : (typeof ctx?.effect === 'function' ? defaultStorageRoot(ctx) : null)
  const store = createMissionStore(resolvedStateDir, { logger: ctx?.logger, now })
  const artifactsBySession = new Map()
  const historyWrites = new Set()

  function artifactsFor(sessionId) {
    if (!store.stateDir || !sessionId) return null
    let artifacts = artifactsBySession.get(sessionId)
    if (!artifacts) {
      artifacts = createMissionArtifacts({ stateDir: store.stateDir, sessionId, now, logger: ctx?.logger })
      artifactsBySession.set(sessionId, artifacts)
    }
    return artifacts
  }

  /** Best-effort artifact sync; never allowed to break orchestration. */
  function syncMissionArtifacts(agent, plan, kind = 'plan') {
    try {
      const artifacts = artifactsFor(agent?.session?.id)
      if (!artifacts || !plan) return
      plan.artifactsDir = artifacts.dir
      if (kind === 'validation') artifacts.syncValidation(plan)
      else artifacts.syncPlan(plan)
    } catch (error) {
      ctx.logger?.warn?.(`Mission: đồng bộ mission artifacts thất bại: ${error?.message || String(error)}`)
    }
  }

  function removeSessionArtifacts(sessionId) {
    const artifacts = artifactsBySession.get(sessionId)
    if (artifacts) {
      artifacts.remove()
      artifactsBySession.delete(sessionId)
    }
  }

  const plans = new Map() // Keyed by exact live root Agent instance.
  const sessionGenerations = new Map() // sessionId -> monotonic integer generation.
  const sessionLocks = new Map() // sessionId -> mutex tail Promise.
  const planningInFlight = new Set() // sessionId currently inside beginPlanning.
  const clearedSessions = new Set()
  const missingSessions = new Set() // Negative cache ONLY for status === 'missing'.
  const unsupportedVersionSessions = new Set() // Refuses overwrite when newer schema on disk.
  const leases = new Map() // Exclusive worktree path -> running job.
  const draining = new Set()
  const readonlyChildren = new Map() // runId -> { childId, name, role, allowedRoots }
  let guardInstalled = false
  const pendingWakes = new Map() // agent -> { events: [], timer }
  const latestViews = new Map() // sessionId -> MissionWireView | null

  const rootIsLive = agent => !closed && !!agent?.session?.id &&
    ctx.get('agents')?.get(agent.session.id) === agent && ctx.get('subagents')?.rootOf(agent) === agent
  const cwdOf = agent => ctx.get('workingDirectory')?.get(agent.session)

  const getSessionGeneration = sessionId => sessionGenerations.get(sessionId) ?? 0
  const bumpSessionGeneration = sessionId => {
    const next = getSessionGeneration(sessionId) + 1
    sessionGenerations.set(sessionId, next)
    return next
  }

  function safeConfigSnapshot() {
    try {
      return inspectConfigLocal(config)
    } catch {
      return {
        workerPool: [],
        workerPoolMode: 'weighted',
        maxWorkers: 2,
        workerTimeoutMs: 1_200_000,
        validatorTimeoutMs: 600_000,
        reviewTimeoutMs: DEFAULT_REVIEW_TIMEOUT_MS,
        disposeGraceMs: 15_000,
        autoEnableTeams: true,
        stateTtlDays: 14,
        validatorMode: 'dual',
        scrutinyValidator: {},
        userTestingValidator: {},
        maxValidationRounds: defaultMaxValidationRounds,
        validationBudgetScope: defaultValidationBudgetScope,
        enforceSessionModelPolicy: false,
      }
    }
  }

  function resolveWorktreeRoot(agent) {
    if (store.worktreeRoot) return store.worktreeRoot
    const rootCwd = agent ? cwdOf(agent) : null
    if (typeof rootCwd === 'string' && isAbsolute(rootCwd)) {
      return `${rootCwd}.mission-worktrees`
    }
    return null
  }

  function resolveDshHome() {
    const profileContext = ctx?.get?.('profileContext')
    if (typeof profileContext?.home === 'string' && profileContext.home.trim()) {
      return profileContext.home.trim()
    }
    if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()) {
      return process.env.DSH_HOME.trim()
    }
    const profileDir = profileContext?.dir ?? process.env.DSH_PROFILE_DIR
    if (typeof profileDir === 'string' && profileDir.trim()) {
      const clean = profileDir.trim().replace(/[\\/]+$/, '')
      if (basename(dirname(clean)) === 'profiles') {
        return dirname(dirname(clean))
      }
    }
    return join(homedir(), '.dsh')
  }

  function maybeRunLazyGc() {
    if (!store.stateDir) return
    const current = now()
    if (current - lastGcAt < LAZY_GC_INTERVAL_MS) return
    const { stateTtlDays } = safeConfigSnapshot()
    if (!stateTtlDays || stateTtlDays <= 0) return
    lastGcAt = current
    try {
      store.pruneExpiredState({ stateTtlDays, now })
    } catch (error) {
      ctx.logger?.warn?.(`Mission GC: lỗi khi dọn trạng thái hết hạn: ${error?.message || String(error)}`)
    }
  }

  async function withPlanLock(sessionId, fn) {
    if (!sessionId) return fn()
    const prev = sessionLocks.get(sessionId) ?? Promise.resolve()
    let release
    const gate = new Promise(resolve => { release = resolve })
    const tail = prev.then(() => gate, () => gate)
    sessionLocks.set(sessionId, tail)
    await prev.catch(ignore)
    try {
      return await fn()
    } finally {
      release()
      if (sessionLocks.get(sessionId) === tail) sessionLocks.delete(sessionId)
    }
  }

  function ensureRuntimeFields(plan, sessionId) {
    if (!(plan.jobs instanceof Set)) plan.jobs = new Set()
    if (!(plan.dispatchingTasks instanceof Set)) plan.dispatchingTasks = new Set()
    if (!(plan.protectedPaths instanceof Set)) plan.protectedPaths = new Set()
    if (!Array.isArray(plan.activeJobs)) plan.activeJobs = []
    if (!Array.isArray(plan.keptWorktrees)) plan.keptWorktrees = []
    if (!Array.isArray(plan.history)) plan.history = []
    if (!isPlainObject(plan.worktrees)) plan.worktrees = {}
    if (!isPlainObject(plan.poolDegraded)) plan.poolDegraded = {}
    if (!Number.isInteger(plan.roundsUsed)) plan.roundsUsed = Number.isInteger(plan.validationAttempts) ? plan.validationAttempts : 0
    if (!Number.isInteger(plan.attemptsRun)) plan.attemptsRun = Number.isInteger(plan.validationAttempts) ? plan.validationAttempts : 0
    if (!Number.isInteger(plan.validationAttempts)) plan.validationAttempts = plan.roundsUsed
    if (plan.generation === undefined) plan.generation = getSessionGeneration(sessionId)
    if (plan.inFlightReview === undefined) plan.inFlightReview = false
    if (plan.completing === undefined) plan.completing = false
    if (plan.validatingStarting === undefined) plan.validatingStarting = false
    if (plan.blockedReason === undefined) plan.blockedReason = null
    if (plan.planHash === undefined) plan.planHash = null
    if (plan.approvedAt === undefined) plan.approvedAt = null
    if (plan.integration === undefined) plan.integration = null
    if (plan.validatedHeadSha === undefined) plan.validatedHeadSha = null
    if (plan.validatedPlanHash === undefined) plan.validatedPlanHash = null
    if (!Number.isInteger(plan.planVersion) || plan.planVersion < 0) plan.planVersion = 0
    if (plan.pendingReapproval === undefined) plan.pendingReapproval = false
    if (plan.lastValidationDiagnostic === undefined) plan.lastValidationDiagnostic = false
    if (!Array.isArray(plan.milestones)) plan.milestones = []
    if (!Array.isArray(plan.validationContract)) plan.validationContract = []
    if (!isPlainObject(plan.milestoneValidations)) plan.milestoneValidations = {}
    if (plan.cumulativeValidation === undefined) plan.cumulativeValidation = null
    if (!Array.isArray(plan.validationHistory)) plan.validationHistory = []
    if (plan.scrutinyValidation === undefined) plan.scrutinyValidation = null
    if (plan.userTestingValidation === undefined) plan.userTestingValidation = null
    if (plan.artifactsDir === undefined) plan.artifactsDir = null
    if (plan.validationMode === undefined) plan.validationMode = 'dual'
    // Backward compatibility: pre-Wave-C snapshots have tasks but no milestones.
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

  function viewFor(plan) {
    if (!plan) return null
    return buildMissionWireView(plan, {
      maxWorkers: safeConfigSnapshot().maxWorkers,
      maxValidationRounds: defaultMaxValidationRounds,
      keptWorktreesCount: store.listKeptWorktrees().length,
      now,
    })
  }

  function publishProjection(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId) return
    const view = plan ? viewFor(plan) : null
    latestViews.set(sessionId, view)
    try {
      if (sessionHost?.Session && agent.session instanceof sessionHost.Session
        && typeof sessionHost.appendPluginRecord === 'function') {
        sessionHost.appendPluginRecord(agent.session, MISSION_RECORD_TYPE, view)
      } else if (typeof agent?.session?.appendPluginRecord === 'function') {
        agent.session.appendPluginRecord(MISSION_RECORD_TYPE, view)
      }
    } catch {
      /* Ignore projection append when session is mock, unentered, or reentering publication. */
    }
  }

  function isCurrentPlan(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId || !plan) return false
    return plans.get(agent) === plan
      && !clearedSessions.has(sessionId)
      && !unsupportedVersionSessions.has(sessionId)
      && plan.generation === getSessionGeneration(sessionId)
  }

  function trackReadonlyChild(job) {
    if (job.role === 'validator' || job.mode === 'readonly' || job.validatorKind === 'user_testing') {
      const allowedRoots = []
      if (typeof job.cwd === 'string' && job.cwd) allowedRoots.push(job.cwd)
      if (typeof store.reportsDir === 'string' && store.reportsDir) allowedRoots.push(store.reportsDir)
      const sessionId = job.sessionId ?? job.agentSessionId ?? null
      const artifacts = artifactsFor(sessionId)
      if (artifacts?.dir) allowedRoots.push(artifacts.dir)
      readonlyChildren.set(job.runId, {
        childId: job.childId ?? null,
        sessionId,
        name: job.name,
        role: job.role,
        allowedRoots,
        validatorKind: job.validatorKind ?? null,
        integrationWorktree: job.integrationWorktree ?? null,
      })
    }
  }

  function untrackReadonlyChild(runId) {
    readonlyChildren.delete(runId)
  }

  function findReadonlyChild(targetAgent) {
    if (!targetAgent) return null
    const id = targetAgent.id ?? targetAgent.session?.id ?? null
    const agentName = targetAgent.name ?? null
    for (const entry of readonlyChildren.values()) {
      if (id && entry.childId && entry.childId === id) return entry
      if (agentName && entry.name && entry.name === agentName) return entry
    }
    return null
  }

  function findPlanForTrackedChild(tracked) {
    if (!tracked) return undefined
    if (tracked.sessionId) {
      for (const [rootAgent, candidate] of plans.entries()) {
        if (rootAgent?.session?.id === tracked.sessionId) return candidate
      }
    }
    for (const candidate of plans.values()) {
      for (const job of candidate.jobs ?? []) {
        if ((tracked.childId && job.childId === tracked.childId) || (tracked.name && job.name === tracked.name)) {
          return candidate
        }
      }
    }
    return undefined
  }

  function checkToolGuard(exec) {
    if (!exec?.agent || !exec?.name) return undefined
    const plan = getPlan(exec.agent)
    if (isMissionLead(exec.agent)) {
      const goalDenial = checkGoalTool(exec.name, { isMissionLead: true, plan })
      if (goalDenial) return goalDenial
      const leadCheck = checkMissionLeadTool(exec.name, exec.arguments ?? exec.input, {
        dshHome: resolveDshHome(),
        storageDir: store.stateDir ?? undefined,
        cwd: cwdOf(exec.agent),
      })
      if (leadCheck && leadCheck.allowed === false) {
        return {
          reason: leadCheck.reason,
          info: {
            name: 'MissionLeadGuardError',
            code: leadCheck.code || 'MISSION_LEAD_TOOL_DENIED',
          },
        }
      }
      if (leadCheck && leadCheck.allowed === undefined && leadCheck.reason) {
        return leadCheck
      }
      const planningDenial = checkPlanningTool(exec.name, {
        approved: Boolean(plan?.approved),
        phase: plan?.phase ?? 'planning',
      })
      if (planningDenial) return planningDenial
      return undefined
    }
    const tracked = findReadonlyChild(exec.agent)
    if (tracked) {
      const childPlan = findPlanForTrackedChild(tracked)
      if (tracked.validatorKind === 'user_testing') {
        const integrationWorktree = tracked.integrationWorktree
          ?? (childPlan?.integration?.worktreePath && existsSync(childPlan.integration.worktreePath)
            ? childPlan.integration.worktreePath
            : null)
        return checkUserTestingTool(exec.name, exec.arguments, {
          allowedRoots: tracked.allowedRoots,
          integrationWorktree,
        })
      }
      // Fail closed for a tracked read-only child: even if tools.guard was
      // installed after spawn, the child may only use the allowlist.
      return checkReadonlyTool(exec.name, exec.arguments, { allowedRoots: tracked.allowedRoots })
    }
    return undefined
  }

  function markGuardInstalled() {
    guardInstalled = true
  }

  function isGuardInstalled() {
    return guardInstalled
  }

  function requireGuardForReadonly(roleLabel) {
    if (guardInstalled) return
    throw new Error(
      `Không thể khởi chạy ${roleLabel} ở chế độ chỉ đọc vì host chưa cài đặt tools.guard (không thể cưỡng chế read-only). `
      + 'Mission từ chối chạy không có guard bảo vệ; hãy cập nhật DSH hoặc tắt các task chỉ đọc.',
    )
  }

  function getProtectedPaths(plan) {
    const paths = new Set()
    for (const p of plan?.protectedPaths ?? []) {
      if (typeof p === 'string' && p) paths.add(p)
    }
    for (const job of plan?.jobs ?? []) {
      if (job.worktreeTop) paths.add(job.worktreeTop)
      if (job.leaseKey) paths.add(job.leaseKey)
    }
    return paths
  }

  async function reconcileSurvivingChildren(agent, plan) {
    if (!plan || !Array.isArray(plan.activeJobs) || plan.activeJobs.length === 0) return
    const agents = ctx.get('agents')
    const subagents = ctx.get('subagents')
    const runningIds = new Set()

    if (typeof subagents?.listDescendants === 'function') {
      try {
        const descendants = await subagents.listDescendants(agent.session.id)
        for (const entry of Array.isArray(descendants) ? descendants : []) {
          if (entry?.kind === 'child' && entry.activity === 'running' && entry.id) {
            runningIds.add(entry.id)
          }
        }
      } catch (error) {
        ctx.logger?.warn?.(`Mission HMR: không thể truy vấn listDescendants: ${error?.message || String(error)}`)
      }
    }

    if (!isCurrentPlan(agent, plan) || !rootIsLive(agent)) return

    const stillActive = []
    for (const entry of plan.activeJobs) {
      const cid = entry?.childId
      const isLive = Boolean(cid && (runningIds.has(cid) || agents?.get?.(cid)))
      if (!isLive) {
        if (entry?.worktreeTop) {
          releaseLock(entry.worktreeTop, { worktreeRoot: resolveWorktreeRoot(agent) }).catch(ignore)
        }
        continue
      }
      stillActive.push(entry)
      const alreadyTracked = [...plan.jobs].some(j => j.childId === cid)
      if (alreadyTracked) continue
      const task = entry.taskId ? (plan.tasks ?? []).find(t => t.id === entry.taskId) : null
      const mode = entry.role === 'validator' ? 'readonly' : (task?.mode ?? (entry.worktreeTop ? 'worktree' : 'readonly'))
      const runId = `hmr-${token().slice(0, 8)}`
      const job = {
        runId,
        name: task?.previousWorkerName || cid,
        role: entry.role || 'worker',
        mode,
        taskId: entry.taskId ?? null,
        route: null,
        cwd: task?.worktree ?? entry.worktreeTop ?? cwdOf(agent) ?? '',
        worktreeTop: entry.worktreeTop ?? null,
        leaseKey: entry.worktreeTop ?? null,
        lockAcquired: Boolean(entry.worktreeTop),
        state: entry.state === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'running',
        validatorKind: entry.validatorKind ?? null,
        integrationWorktree: entry.integrationWorktree ?? null,
        milestoneId: entry.milestoneId ?? null,
        targetHeadSha: entry.targetHeadSha ?? null,
        childId: cid,
        sessionId: agent.session.id,
        startedAt: entry.startedAt ?? now(),
        deadlineMs: 0,
        timer: null,
        ctrl: new AbortController(),
        start: null,
        activation: null,
        stopping: null,
        settled: null,
        finished: false,
        survivedHmr: true,
      }
      plan.jobs.add(job)
      if (job.leaseKey) leases.set(job.leaseKey, job)
      if (job.worktreeTop) plan.protectedPaths.add(job.worktreeTop)
      if (task && job.state === 'running') {
        task.status = 'in_progress'
        task.workerName = job.name
      }
      if (job.role === 'validator' && job.state === 'running') {
        plan.phase = 'validating'
      }
      trackReadonlyChild(job)
    }

    plan.activeJobs = stillActive
    persist(agent, plan)
  }

  function onSubagentEnd(info) {
    const childId = info?.id
    if (!childId) return undefined
    const pendingSettlements = []
    for (const [agent, plan] of plans.entries()) {
      for (const job of [...plan.jobs]) {
        if (job.childId !== childId) continue
        // Only handle surviving HMR jobs or stopping-unconfirmed jobs whose activation promise isn't tracking them.
        if (!job.survivedHmr && job.state !== 'stopping-unconfirmed') continue
        const stopReason = info.stopReason ?? 'completed'
        const okRun = stopReason === 'completed'
        const outputBlocks = Array.isArray(info.lastAssistantMessage) ? info.lastAssistantMessage : []
        const sum = requireSummarize({ stopReason, output: outputBlocks })

        if (job.worktreeTop) plan.protectedPaths.delete(job.worktreeTop)
        if (job.role === 'worker' && job.taskId) {
          const task = (plan.tasks ?? []).find(t => t.id === job.taskId)
          if (task && job.survivedHmr) {
            task.status = okRun ? 'completed' : 'failed'
            task.finishedAt = now()
            task.lastSummary = sum.text
          }
          // Force-settle even if job.finished was previously set during stopping-unconfirmed.
          job.finished = false
          job.terminalSettled = false
          finish(agent, plan, job, sum, { terminalState: 'settled' })
          if (job.survivedHmr && rootIsLive(agent)) {
            enqueueLeadWake(agent, plan, {
              role: job.role,
              name: job.name,
              taskId: job.taskId,
              mode: task?.mode ?? job.mode,
              branch: task?.gitSummary?.branch ?? task?.branch ?? null,
              reportPath: task?.lastReportPath ?? null,
              stopReason: sum.reason,
              summary: sum.text,
              verdict: null,
            }, { immediate: plan.jobs.size === 0 })
          }
          continue
        }

        if (job.role === 'validator' && job.survivedHmr) {
          // A surviving HMR child must settle with the SAME structured outcome,
          // assertion evaluator, and user-testing mutation checks as a normal
          // validator (C3 / P1.9).
          const outcome = extractValidatorOutcome({
            stopReason: sum.reason,
            output: outputBlocks,
            structured: info?.structured,
          })
          const headSha = job.targetHeadSha ?? plan.integration?.headSha ?? null
          const validatorKind = job.validatorKind ?? 'scrutiny'

          const applyAssertionCheck = (currentVerdict, currentBlockers, currentSummary, currentAssertions) => {
            if (currentVerdict === 'ERROR') {
              return {
                verdict: currentVerdict,
                blockers: currentBlockers,
                summaryText: currentSummary,
                assertionResults: currentAssertions,
              }
            }
            const verifier = validatorKind === 'user_testing' ? 'user_testing' : 'scrutiny'
            const evaluation = validateAssertionResults({
              plan,
              milestoneId: job.milestoneId ?? null,
              verifier,
              results: currentAssertions,
            })
            let nextVerdict = currentVerdict
            let nextBlockers = currentBlockers
            let nextSummary = currentSummary
            if (!evaluation.ok) {
              const detail = evaluation.errors.slice(0, 20).join('; ')
              if (isPassingValidatorVerdict(nextVerdict)) nextVerdict = 'RETRY'
              nextBlockers = [...nextBlockers, ...evaluation.errors].slice(0, 40)
              nextSummary = `${nextSummary}\n\n[ASSERTION EVIDENCE FAIL-CLOSED] ${detail}`.trim()
            }
            return {
              verdict: nextVerdict,
              blockers: nextBlockers,
              summaryText: nextSummary,
              assertionResults: evaluation.results,
            }
          }

          const finalizeValidator = ({ verdict, blockers, notes, summaryText, assertionResults }) => {
            if (verdict !== 'ERROR') {
              plan.roundsUsed = (plan.roundsUsed ?? 0) + 1
              plan.validationAttempts = plan.roundsUsed
              // Keep the durable per-bucket budget in step with the global
              // counters after an HMR survival settlement; otherwise the bucket
              // would look unspent and hand out a fresh round on the next call.
              const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
              recordValidationBudgetRound(
                plan,
                typeof job.budgetKey === 'string' && job.budgetKey
                  ? job.budgetKey
                  : validationBudgetKey({
                    scope: plan.validationBudget?.scope,
                    milestoneId: job.milestoneId ?? null,
                    cumulative: Boolean(job.cumulativeRound) || !job.milestoneId,
                  }),
                { defaultMax: maxRounds },
              )
            }
            const planHash = plan.planHash ?? null
            const side = {
              kind: validatorKind,
              verdict,
              summary: summaryText,
              assertionResults: assertionResults.map(item => ({ ...item })),
              at: now(),
              headSha,
              planHash,
              skipped: false,
            }
            if (validatorKind === 'user_testing') plan.userTestingValidation = side
            else plan.scrutinyValidation = side
            plan.lastValidation = {
              validatorName: job.name,
              validatorKind: job.validatorKind ?? null,
              milestoneId: job.milestoneId ?? null,
              stopReason: sum.reason,
              verdict,
              summary: summaryText,
              blockers: [...blockers],
              notes: [...notes],
              assertionResults: assertionResults.map(item => ({ ...item })),
              cycle: plan.validationCycle,
              round: plan.roundsUsed,
              attempt: plan.attemptsRun,
              snapshotPath: null,
              headSha,
              planHash,
              at: now(),
            }
            const recordOptions = {
              kind: validatorKind,
              verdict,
              assertionResults,
              headSha,
              planHash,
              at: now(),
              summary: summaryText,
            }
            try {
              if (job.milestoneId) recordMilestoneValidation(plan, job.milestoneId, recordOptions)
              else recordCumulativeValidation(plan, recordOptions)
              syncMilestoneStatuses(plan)
            } catch (error) {
              ctx.logger?.warn?.(`Mission: không ghi nhận kết quả validator sau HMR: ${error?.message || String(error)}`)
            }
            if (isPassingVerdict(verdict)) {
              plan.validatedCycle = plan.validationCycle
              plan.validatedHeadSha = headSha
              plan.validatedPlanHash = planHash
            } else {
              plan.validatedCycle = -1
            }
            if (plan.phase === 'validating') plan.phase = 'executing'

            // Force-settle even if job.finished was previously set during stopping-unconfirmed.
            job.finished = false
            job.terminalSettled = false
            finish(agent, plan, job, { reason: sum.reason, text: summaryText }, { terminalState: 'settled' })
            const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
            if (!isPassingVerdict(verdict)
              && isValidationBudgetExhausted(plan, { defaultMax: maxRounds })
              && plan.jobs.size === 0) {
              onBudgetExhausted(
                agent,
                plan,
                `Validator sau HMR kết thúc (${verdict}) và đã chạm trần ngân sách kiểm định (${Math.max(plan.attemptsRun ?? 0, plan.roundsUsed ?? 0)}/${maxRounds} lượt).`,
              )
            }
            if (job.survivedHmr && rootIsLive(agent)) {
              enqueueLeadWake(agent, plan, {
                role: job.role,
                name: job.name,
                taskId: job.taskId,
                stopReason: sum.reason,
                summary: summaryText,
                blockers,
                notes,
                verdict: plan.lastValidation?.verdict ?? verdict,
              }, { immediate: true })
            }
          }

          const mutationCwd = validatorKind === 'user_testing'
            ? (job.integrationWorktree
              ?? (plan.integration?.worktreePath && existsSync(plan.integration.worktreePath)
                ? plan.integration.worktreePath
                : null))
            : null

          if (mutationCwd) {
            if (job.settlingHmr) continue
            job.settlingHmr = true
            pendingSettlements.push((async () => {
              let verdict = outcome.verdict
              let blockers = [...outcome.blockers]
              const notes = [...outcome.notes]
              let summaryText = outcome.summaryText || sum.text
              let assertionResults = outcome.assertionResults.map(item => ({ ...item }))
              try {
                const mutations = await inspectUserTestingMutations(mutationCwd).catch(error => ({
                  ok: false,
                  clean: false,
                  trackedMutations: [],
                  error: error?.message || String(error),
                }))
                if (!mutations.ok) {
                  const files = (mutations.trackedMutations ?? []).map(item => `${item.status} ${item.file}`).join(', ')
                  const detail = mutations.clean === false
                    ? `User Testing đã thay đổi tệp tracked trong integration worktree: ${files || mutations.error || 'không rõ'}.`
                    : `Không xác minh được trạng thái checkout sau User Testing: ${mutations.error || 'git status lỗi'}.`
                  await restoreUserTestingWorktree(mutationCwd, headSha).catch(() => {})
                  verdict = 'RETRY'
                  blockers = [...blockers, detail, 'Integration worktree đã được khôi phục về HEAD đã kiểm định.']
                  summaryText = `${summaryText}\n\n[FAIL-CLOSED] ${detail}`.trim()
                }
                const checked = applyAssertionCheck(verdict, blockers, summaryText, assertionResults)
                finalizeValidator({
                  verdict: checked.verdict,
                  blockers: checked.blockers,
                  notes,
                  summaryText: checked.summaryText,
                  assertionResults: checked.assertionResults,
                })
              } catch (error) {
                finalizeValidator({
                  verdict: 'ERROR',
                  blockers: [error?.message || String(error)],
                  notes,
                  summaryText: error?.message || String(error),
                  assertionResults: [],
                })
              }
            })())
            continue
          }

          const checked = applyAssertionCheck(
            outcome.verdict,
            [...outcome.blockers],
            outcome.summaryText || sum.text,
            outcome.assertionResults.map(item => ({ ...item })),
          )
          finalizeValidator({
            verdict: checked.verdict,
            blockers: checked.blockers,
            notes: [...outcome.notes],
            summaryText: checked.summaryText,
            assertionResults: checked.assertionResults,
          })
          continue
        }

        // Force-settle stopping-unconfirmed jobs that did not originate from HMR.
        job.finished = false
        job.terminalSettled = false
        finish(agent, plan, job, sum, { terminalState: 'settled' })
        if (job.survivedHmr && rootIsLive(agent)) {
          enqueueLeadWake(agent, plan, {
            role: job.role,
            name: job.name,
            taskId: job.taskId,
            mode: job.mode,
            stopReason: sum.reason,
            summary: sum.text,
            verdict: job.role === 'validator' ? plan.lastValidation?.verdict : null,
          }, { immediate: job.role === 'validator' || plan.jobs.size === 0 })
        }
      }
    }
    return pendingSettlements.length > 0 ? Promise.all(pendingSettlements).then(() => undefined) : undefined
  }

  function getPlan(agent) {
    if (!agent?.session?.id) return undefined
    const existing = plans.get(agent)
    if (existing) return existing
    const sessionId = agent.session.id
    if (clearedSessions.has(sessionId) || missingSessions.has(sessionId) || !rootIsLive(agent)) return undefined
    const detailed = store.loadDetailed(sessionId)
    if (detailed.status === 'missing') {
      boundedAdd(missingSessions, sessionId, MAX_SESSION_CACHE_ENTRIES)
      return undefined
    }
    if (detailed.status === 'unsupported-version') {
      boundedAdd(unsupportedVersionSessions, sessionId, MAX_SESSION_CACHE_ENTRIES)
      ctx.logger?.warn?.(`Mission: phiên "${sessionId}" có schema mới hơn phiên bản hiện tại; từ chối nạp/ghi đè.`)
      return undefined
    }
    if (detailed.status === 'corrupt' || detailed.status === 'io-error') {
      ctx.logger?.warn?.(`Mission: không thể nạp trạng thái phiên "${sessionId}" (${detailed.status}): ${detailed.error?.message || 'lỗi đọc dữ liệu'}`)
      return undefined
    }
    const loaded = hydratePlan(detailed.plan, { now })
    if (loaded) {
      ensureRuntimeFields(loaded, sessionId)
      plans.set(agent, loaded)
      publishProjection(agent, loaded)
      if (loaded.activeJobs.length > 0) {
        void reconcileSurvivingChildren(agent, loaded)
      }
      return loaded
    }
    ctx.logger?.warn?.(`Mission: dữ liệu trạng thái của phiên "${sessionId}" không hợp lệ sau hydrate.`)
    return undefined
  }

  function persist(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId || !plan) return Promise.resolve({ ok: false })
    if (!isCurrentPlan(agent, plan)) return Promise.resolve({ ok: false })
    missingSessions.delete(sessionId)
    publishProjection(agent, plan)
    const snapshot = serializePlan(plan, { now })
    const promise = store.save(sessionId, snapshot)
    void Promise.resolve(promise).then(result => {
      if (result && result.ok === false && result.error?.code !== 'SAVE_CANCELLED') {
        ctx.logger?.warn?.(`Mission: lưu trạng thái phiên "${sessionId}" thất bại: ${result.error?.message || String(result.error)}`)
      }
    })
    // Non-blocking mission index receipt (latest 100). Never breaks orchestration.
    if (store.stateDir) {
      const write = recordMissionHistory(store.stateDir, plan, { now, sessionId })
        .catch(ignore)
        .finally(() => historyWrites.delete(write))
      historyWrites.add(write)
    }
    return promise
  }

  // Goal and Agent Teams synchronisation live in projection.js.
  const goalSync = createGoalSync({ ctx, now, persist, rootIsLive, getPlan, stopJob: (...args) => stopJob(...args), ignore })
  const {
    syncGoalStart,
    syncGoalDisarm,
    syncGoalResume,
    syncGoalOnApprove,
    syncGoalPause,
    syncGoalBlock,
    syncGoalComplete,
    syncGoalClear,
    onGoalChanged,
  } = goalSync
  const { ensureTeamsEnabled, syncTeamTaskOnStart, syncTeamTaskOnFinish } = createTeamSync({ ctx })

  function findAgentForPlan(targetPlan) {
    if (!targetPlan) return null
    for (const [candidateAgent, candidatePlan] of plans.entries()) {
      if (candidatePlan === targetPlan) return candidateAgent
    }
    return null
  }

  function onBudgetExhausted(first, second, third) {
    // Accepts (plan, reason, agent?), (plan, reason), or (agent, plan, reason).
    let agent = null
    let plan = null
    let reason = null
    if (first && typeof first === 'object' && 'tasks' in first) {
      plan = first
      reason = typeof second === 'string' ? second : null
      agent = (third && typeof third === 'object' ? third : null) ?? findAgentForPlan(plan)
    } else {
      agent = first
      plan = second
      reason = typeof third === 'string' ? third : null
    }
    if (!agent || !plan || !isCurrentPlan(agent, plan)) return
    const roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? 0
    const attemptsRun = plan.attemptsRun ?? roundsUsed
    const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
    const msg = reason
      || `Mission đã dùng hết ngân sách kiểm định (${Math.max(attemptsRun, roundsUsed)}/${maxRounds} lượt); đang chờ người dùng quyết định qua thẻ escalation hoặc /mission clear.`
    syncGoalBlock(agent, plan, 'validation-budget-exhausted', msg)
  }

  const usable = (agent, plan, signal) =>
    !signal?.aborted && rootIsLive(agent) && isCurrentPlan(agent, plan) && !plan.paused && plan.phase !== 'completed'

  function isMissionLead(agent) {
    if (!rootIsLive(agent)) return false
    const plan = getPlan(agent)
    return Boolean(plan && plan.phase !== 'completed')
  }

  function clearPendingWake(agent) {
    const buf = pendingWakes.get(agent)
    if (!buf) return
    if (buf.timer) clearTimeout(buf.timer)
    pendingWakes.delete(agent)
  }

  function flushLeadWake(agent, plan) {
    const buf = pendingWakes.get(agent)
    if (!buf) return
    if (buf.timer) clearTimeout(buf.timer)
    pendingWakes.delete(agent)
    if (buf.events.length === 0) return
    if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan)) return
    if (typeof agent.followup !== 'function') return

    const lines = ['[DSH Mission] Cập nhật kết quả từ tác vụ nền:']
    for (const ev of buf.events) {
      if (ev.role === 'validator') {
        lines.push(`- Validator @${ev.name}: verdict=${ev.verdict ?? 'ERROR'} (stopReason=${ev.stopReason})`)
        if (ev.blockers?.length) lines.push(`  Blockers: ${ev.blockers.join(' | ')}`)
        if (ev.notes?.length) lines.push(`  Notes: ${ev.notes.join(' | ')}`)
        if (ev.summary) lines.push(`  Tóm tắt: ${clipText(ev.summary, 1200)}`)
      } else {
        const gitBit = ev.branch
          ? ` [branch=${ev.branch}${ev.commits ? `, ${ev.commits} commit` : ''}${ev.dirtyCount ? `, ${ev.dirtyCount} dirty` : ''}]`
          : ''
        lines.push(`- Worker @${ev.name}${ev.taskId ? ` (task ${ev.taskId})` : ''}: ${ev.stopReason}${ev.model ? ` [model=${ev.model}]` : ''}${gitBit}`)
        const isWorktreeTask = ev.mode === 'worktree' || (ev.mode == null && Boolean(ev.branch))
        if (ev.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope) {
          lines.push(`  ⚠️ OUT_OF_SCOPE: task sửa tệp ngoài write_scopes — ${ev.violatingPaths?.join(', ') || 'không rõ tệp'}. Hãy sửa/re-run trong phạm vi hoặc re-plan; task này bị giữ ngoài integration và chặn validation.`)
        } else if (ev.integrationStatus === INTEGRATION_TASK_STATUS.conflict) {
          lines.push(`  ⚠️ INTEGRATION CONFLICT: ${ev.conflictFiles?.join(', ') || 'không rõ tệp'}. Nhánh Worker vẫn được giữ nguyên; hãy xử lý rồi chạy mission_integrate.`)
        } else if (ev.taskId && ev.stopReason === 'completed' && isWorktreeTask) {
          lines.push('  → Hãy gọi `mission_integrate` để gộp task này vào integration branch trước khi kiểm định.')
        }
        if (ev.reportPath) {
          lines.push(`  Báo cáo đầy đủ: ${ev.reportPath}`)
        }
        if (ev.summary) lines.push(`  Tóm tắt: ${clipText(ev.summary, 1000)}`)
      }
    }
    const { runningWorkers, runningValidators, stoppingUnconfirmed } = jobCountsOf(plan)
    const activeTotal = runningWorkers + runningValidators + stoppingUnconfirmed
    if (activeTotal > 0) {
      lines.push('', `Trạng thái hiện tại: còn ${activeTotal} tác vụ nền (${runningWorkers} worker, ${runningValidators} validator${stoppingUnconfirmed ? `, ${stoppingUnconfirmed} stopping-unconfirmed` : ''}).`)
    } else {
      lines.push('', 'Trạng thái hiện tại: không còn tác vụ nền đang chạy (runningJobs = 0).')
    }

    const summaryTitle = buf.events.length === 1
      ? `${buf.events[0].role === 'validator' ? 'Validator' : 'Worker'} @${buf.events[0].name} settled`
      : `${buf.events.length} Mission jobs settled`

    try {
      agent.followup(requireMissionMessage(lines.join('\n'), summaryTitle))
    } catch (error) {
      ctx.logger?.warn?.(`Mission: không thể đánh thức Lead qua followup: ${error?.message || String(error)}`)
    }
  }

  function enqueueLeadWake(agent, plan, event, { immediate = false } = {}) {
    if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan)) return
    let buf = pendingWakes.get(agent)
    if (!buf) {
      buf = { events: [], timer: null }
      pendingWakes.set(agent, buf)
    }
    buf.events.push(event)
    if (immediate || resolvedWakeBatchMs <= 0) {
      flushLeadWake(agent, plan)
      return
    }
    if (!buf.timer) {
      buf.timer = setTimeout(() => flushLeadWake(agent, plan), resolvedWakeBatchMs)
      buf.timer.unref?.()
    }
  }

  function claimTerminalSettlement(job) {
    if (job.finished || job.terminalSettled) return false
    job.terminalSettled = true
    return true
  }

  function finish(agent, plan, job, summary, { terminalState = 'settled' } = {}) {
    if (job.finished) return false
    job.terminalSettled = true
    job.finished = true
    if (job.timer) {
      clearTimeout(job.timer)
      job.timer = null
    }

    if (terminalState === 'stopping-unconfirmed') {
      job.state = 'stopping-unconfirmed'
      if (job.worktreeTop) plan.protectedPaths.add(job.worktreeTop)
      if (job.leaseKey) plan.protectedPaths.add(job.leaseKey)
      plan.history.push({
        name: job.name,
        role: job.role,
        taskId: job.taskId ?? null,
        reason: summary.reason,
        text: summary.text,
      })
      if (plan.history.length > MAX_HISTORY_ENTRIES) plan.history.shift()
      persist(agent, plan)
      return true
    }

    job.state = terminalState
    untrackReadonlyChild(job.runId)
    plan.jobs.delete(job)
    if (job.leaseKey && leases.get(job.leaseKey) === job) leases.delete(job.leaseKey)
    if (job.lockAcquired && job.worktreeTop) {
      job.lockAcquired = false
      const wtRoot = resolveWorktreeRoot(agent)
      void Promise.resolve(releaseLock(job.worktreeTop, { runId: job.runId, worktreeRoot: wtRoot })).catch(error => {
        ctx.logger?.warn?.(`Mission: không thể giải phóng lockfile cho worktree "${job.worktreeTop}": ${error?.message || String(error)}`)
      })
    }
    plan.history.push({
      name: job.name,
      role: job.role,
      taskId: job.taskId ?? null,
      reason: summary.reason,
      text: summary.text,
    })
    if (plan.history.length > MAX_HISTORY_ENTRIES) plan.history.shift()
    persist(agent, plan)
    return true
  }

  function stopJob(job, reason = 'stopped', graceMs = safeConfigSnapshot().disposeGraceMs) {
    if (job.stopping) return job.stopping
    if (job.finished) return Promise.resolve({ outcome: job.state, reason })
    // Claim the terminal slot synchronously so a late child result can never
    // overwrite a timeout/abort settlement.
    job.terminalSettled = true
    if (job.timer) {
      clearTimeout(job.timer)
      job.timer = null
    }
    job.ctrl.abort()
    return job.stopping ??= (async () => {
      let activation = job.activation
      if (!activation && job.start) {
        try {
          const waited = await withTimeout(
            Promise.resolve(job.start).then(act => ({ ok: true, act }), () => ({ ok: false, act: undefined })),
            graceMs,
          )
          if (waited.timedOut) {
            job.state = 'stopping-unconfirmed'
            if (job.childId) {
              try { ctx.get('subagents')?.interrupt?.(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
            }
            ctx.logger?.warn?.(`Mission: quá thời gian chờ (${graceMs}ms) khi dừng khởi tạo @${job.name} (${reason}); đánh dấu stopping-unconfirmed.`)
            return { outcome: 'stopping-unconfirmed', reason }
          }
          activation = waited.value.act
        } catch {
          activation = undefined
        }
      }
      if (!activation) {
        if (job.childId) {
          try { ctx.get('subagents')?.interrupt?.(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
        }
        job.state = 'stopped'
        return { outcome: 'stopped', reason }
      }
      try {
        const disposed = await withTimeout(Promise.resolve(activation.dispose()), graceMs)
        if (disposed.timedOut) {
          job.state = 'stopping-unconfirmed'
          if (job.childId) {
            try { ctx.get('subagents')?.interrupt?.(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
          }
          ctx.logger?.warn?.(`Mission: activation.dispose() của @${job.name} vượt quá ${graceMs}ms (${reason}); đánh dấu stopping-unconfirmed.`)
          return { outcome: 'stopping-unconfirmed', reason }
        }
        job.state = 'stopped'
        return { outcome: 'stopped', reason }
      } catch (error) {
        job.state = 'stopping-unconfirmed'
        if (job.childId) {
          try { ctx.get('subagents')?.interrupt?.(job.childId, { kind: 'user' }) } catch { /* best-effort */ }
        }
        ctx.logger?.warn?.(`Mission: lỗi khi dừng @${job.name} (${reason}): ${error?.message || String(error)}`)
        return { outcome: 'stopping-unconfirmed', reason, error }
      }
    })()
  }

  function armJobDeadline(agent, plan, job, timeoutMs, graceMs) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return
    job.timer = setTimeout(() => {
      job.timer = null
      if (job.finished || job.state !== 'running') return
      if (!claimTerminalSettlement(job)) return
      job.timedOut = true
      const timeoutMsg = `Tác vụ @${job.name} vượt quá giới hạn thời gian (${Math.round(timeoutMs / 1000)}s).`
      void stopJob(job, 'timeout', graceMs).then(async stopRes => {
        if (job.finished) return
        const unconfirmed = stopRes?.outcome === 'stopping-unconfirmed'
        if (job.role === 'worker' && job.taskId) {
          const task = (plan.tasks ?? []).find(t => t.id === job.taskId)
          if (task && task.status === 'in_progress') {
            task.status = 'failed'
            task.finishedAt = now()
            task.lastSummary = timeoutMsg
            await syncTeamTaskOnFinish(agent, task, false)
          }
        } else if (job.role === 'validator') {
          plan.lastValidation = {
            validatorName: job.name,
            stopReason: 'timeout',
            verdict: 'ERROR',
            summary: timeoutMsg,
            blockers: [],
            notes: [],
            cycle: plan.validationCycle,
            round: plan.roundsUsed ?? 0,
            attempt: plan.attemptsRun ?? 0,
            snapshotPath: job.snapshotPath ?? null,
            at: now(),
          }
          if (plan.phase === 'validating') plan.phase = 'executing'
        }
        finish(agent, plan, job, { reason: 'timeout', text: timeoutMsg }, {
          terminalState: unconfirmed ? 'stopping-unconfirmed' : 'stopped',
        })
        if (unconfirmed && isCurrentPlan(agent, plan)) {
          syncGoalBlock(
            agent,
            plan,
            'stopping-unconfirmed',
            `Tác vụ @${job.name} ở trạng thái stopping-unconfirmed; cần người dùng chạy /mission rescue hoặc /mission clear --force.`,
          )
        }
        if (typeof job.onTimeout === 'function') {
          try { job.onTimeout() } catch (error) {
            ctx.logger?.warn?.(`Mission: lỗi xử lý timeout Validator: ${error?.message || String(error)}`)
          }
        }
        if (job.role === 'validator' && plan.jobs.size === 0) {
          const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
          if (isValidationBudgetExhausted(plan, { defaultMax: maxRounds })) {
            onBudgetExhausted(agent, plan, timeoutMsg)
          }
        }
        enqueueLeadWake(agent, plan, {
          role: job.role,
          name: job.name,
          taskId: job.taskId,
          stopReason: 'timeout',
          verdict: job.role === 'validator' ? 'ERROR' : null,
          summary: timeoutMsg,
        }, { immediate: job.role === 'validator' || plan.jobs.size === 0 })
      })
    }, timeoutMs)
    job.timer.unref?.()
  }

  function forget(agent, { deletePersisted = false, skipStopWait = false } = {}) {
    const plan = plans.get(agent)
    const sessionId = agent?.session?.id
    clearPendingWake(agent)
    if (deletePersisted && sessionId) {
      bumpSessionGeneration(sessionId)
      boundedAdd(clearedSessions, sessionId, MAX_SESSION_CACHE_ENTRIES)
      boundedAdd(missingSessions, sessionId, MAX_SESSION_CACHE_ENTRIES)
      unsupportedVersionSessions.delete(sessionId)
      store.remove(sessionId)
      removeSessionArtifacts(sessionId)
      publishProjection(agent, null)
    }
    if (!plan) return Promise.resolve()
    plans.delete(agent)
    plan.epoch++
    const jobsToStop = [...plan.jobs]
    for (const job of jobsToStop) {
      if (job.timer) {
        clearTimeout(job.timer)
        job.timer = null
      }
      if (skipStopWait) {
        job.ctrl.abort()
        untrackReadonlyChild(job.runId)
        plan.jobs.delete(job)
        if (job.leaseKey && leases.get(job.leaseKey) === job) leases.delete(job.leaseKey)
        if (job.lockAcquired && job.worktreeTop) {
          job.lockAcquired = false
          void Promise.resolve(releaseLock(job.worktreeTop, { runId: job.runId, worktreeRoot: resolveWorktreeRoot(agent) })).catch(ignore)
        }
      }
    }
    if (skipStopWait) return Promise.resolve()

    const graceMs = safeConfigSnapshot().disposeGraceMs
    const done = Promise.allSettled(jobsToStop.map(job => stopJob(job, 'forget', graceMs))).then(out => {
      let anyUnconfirmed = false
      for (let i = 0; i < jobsToStop.length; i++) {
        const job = jobsToStop[i]
        const res = out[i]
        const outcome = res.status === 'fulfilled' ? res.value?.outcome : 'stopping-unconfirmed'
        if (outcome === 'stopping-unconfirmed') {
          anyUnconfirmed = true
          if (job.worktreeTop) plan.protectedPaths.add(job.worktreeTop)
        } else {
          untrackReadonlyChild(job.runId)
          plan.jobs.delete(job)
          if (job.leaseKey && leases.get(job.leaseKey) === job) leases.delete(job.leaseKey)
          if (job.lockAcquired && job.worktreeTop) {
            job.lockAcquired = false
            void Promise.resolve(releaseLock(job.worktreeTop, { runId: job.runId, worktreeRoot: resolveWorktreeRoot(agent) })).catch(ignore)
          }
        }
      }
      if (anyUnconfirmed) {
        ctx.logger?.warn?.('Mission: có activation chưa xác nhận dừng kịp trong thời gian disposeGraceMs (stopping-unconfirmed).')
      }
    })
    draining.add(done)
    done.then(() => draining.delete(done), () => draining.delete(done))
    return done
  }

  function onAgentDisposed(agent) {
    const sessionId = agent?.session?.id
    const res = forget(agent, { deletePersisted: false })
    if (sessionId) {
      clearedSessions.delete(sessionId)
      missingSessions.delete(sessionId)
      unsupportedVersionSessions.delete(sessionId)
      latestViews.delete(sessionId)
    }
    return res
  }

  function dispose() {
    closed = true
    for (const agent of [...pendingWakes.keys()]) clearPendingWake(agent)
    for (const agent of [...plans.keys()]) void forget(agent, { deletePersisted: false })
    return Promise.all([...draining])
      .then(() => store.flush())
      .then(() => Promise.all([...historyWrites]))
      .then(() => undefined)
  }

  function readyTasksOf(plan) {
    if (!Array.isArray(plan?.tasks)) return []
    const byId = new Map(plan.tasks.map(t => [t.id, t]))
    return plan.tasks.filter(task =>
      (task.status === 'pending' || task.status === 'failed')
      && !plan.dispatchingTasks?.has(task.id)
      && isMilestoneDispatchable(plan, task.milestoneId ?? DEFAULT_MILESTONE_ID)
      && task.blockedBy.every(depId => byId.get(depId)?.status === 'completed'))
  }

  function renderPromptContext(agent) {
    const plan = getPlan(agent)
    if (!plan || plan.phase === 'completed') return ''
    const { maxWorkers } = safeConfigSnapshot()
    const { runningWorkers, runningValidators, stoppingUnconfirmed } = jobCountsOf(plan)
    const running = [...plan.jobs].map(j => `${j.name} (${j.role}${j.taskId ? ` · ${j.taskId}` : ''}${j.state === 'stopping-unconfirmed' ? ' · stopping-unconfirmed' : ''})`)

    const milestonesProgress = milestoneProgress(plan)
    const validatedMilestoneIds = new Set(
      milestonesProgress.filter(m => m.status === 'validated').map(m => m.id),
    )
    const collapsedByMilestone = new Map()
    const visibleTasks = []
    for (const t of plan.tasks ?? []) {
      const mId = t.milestoneId ?? DEFAULT_MILESTONE_ID
      const isCleanCompleted = t.status === 'completed'
        && t.integrationStatus !== INTEGRATION_TASK_STATUS.conflict
        && t.integrationStatus !== INTEGRATION_TASK_STATUS.outOfScope
        && (t.mode !== 'worktree' || t.integrationStatus === INTEGRATION_TASK_STATUS.integrated)
      if (isCleanCompleted && validatedMilestoneIds.has(mId)) {
        let bucket = collapsedByMilestone.get(mId)
        if (!bucket) {
          bucket = []
          collapsedByMilestone.set(mId, bucket)
        }
        bucket.push(t)
      } else {
        visibleTasks.push(t)
      }
    }

    const taskLines = []
    for (const [mId, bucket] of collapsedByMilestone.entries()) {
      if (bucket.length >= 2) {
        taskLines.push(`  - [${mId} validated] completed (${bucket.length}): ${bucket.map(t => t.id).join(', ')}`)
      } else {
        visibleTasks.unshift(...bucket)
      }
    }
    for (const t of visibleTasks) {
      const model = t.route ? ` model=${modelLabel(t.route)}` : ''
      if (t.status === 'completed') {
        const integratedClean = t.integrationStatus === INTEGRATION_TASK_STATUS.integrated
          && (!Array.isArray(t.conflictFiles) || t.conflictFiles.length === 0)
          && !t.scopeViolation?.violatingPaths?.length
        const branch = !integratedClean && t.branch ? ` branch=${t.branch}` : ''
        const sha = !integratedClean && t.gitSummary?.head ? ` sha=${t.gitSummary.head.slice(0, 10)}` : ''
        const integration = t.integrationStatus
          ? ` integration=${t.integrationStatus}${Array.isArray(t.conflictFiles) && t.conflictFiles.length ? ` conflicts=[${t.conflictFiles.join(',')}]` : ''}${t.scopeViolation?.violatingPaths?.length ? ` outOfScope=[${t.scopeViolation.violatingPaths.join(',')}]` : ''}`
          : ''
        taskLines.push(`  - ${t.id}: status=completed${model}${branch}${sha}${integration}`)
      } else {
        const deps = t.blockedBy?.length ? ` blockedBy=[${t.blockedBy.join(',')}]` : ''
        const branch = t.branch ? ` branch=${t.branch}` : ''
        const worker = t.workerName ? ` worker=${t.workerName}` : ''
        taskLines.push(`  - ${t.id}: status=${t.status} mode=${t.mode}${model}${deps}${worker}${branch} — ${clipText(t.subject, 140)}`)
      }
    }

    const roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? 0
    const attemptsRun = plan.attemptsRun ?? roundsUsed
    const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
    const budgetScope = plan.validationBudget?.scope === 'mission' ? 'mission' : 'milestone'
    const milestoneLines = milestonesProgress.map(milestone =>
      `- ${milestone.id} [${milestone.status}] ${milestone.completed}/${milestone.total} — ${milestone.title}`
      + `${milestone.scrutiny?.verdict ? ` scrutiny=${milestone.scrutiny.verdict}` : ''}`
      + `${milestone.userTesting?.verdict ? ` user_testing=${milestone.userTesting.verdict}` : ''}`
      + `${Number.isInteger(milestone.attempts) || Number.isInteger(milestone.maxAttempts)
        ? ` budget=${Math.max(Number(milestone.attempts ?? 0), Number(milestone.rounds ?? 0))}/${Number(milestone.maxAttempts ?? maxRounds)}`
        : ''}`
      + `${milestone.budgetExhausted ? ' BUDGET-EXHAUSTED' : ''}`)
    const summaryById = new Map(assertionSummary(plan).map(item => [item.id, item]))
    const failedAssertions = requiredAssertionsFor(plan).filter(assertion => {
      const status = summaryById.get(assertion.id)?.status
      return status && status !== 'pending' && status !== 'pass'
    })
    const assertionLine = (plan.validationContract ?? []).length > 0
      ? `Validation contract: ${(plan.validationContract ?? []).length} assertion`
        + `${failedAssertions.length ? `; đang lỗi: ${failedAssertions.map(a => a.id).join(', ')}` : ''}`
        + `${plan.artifactsDir ? `; artifacts: ${plan.artifactsDir}` : ''}`
      : null
    const passedCurrent = plan.validatedCycle === plan.validationCycle
      && isPassingVerdict(plan.lastValidation?.verdict)
      && !plan.lastValidationDiagnostic
    const validationLine = plan.lastValidation
      ? `Validator gần nhất (${plan.lastValidation.validatorName}): verdict=${plan.lastValidation.verdict}${plan.lastValidationDiagnostic ? ' [allow_unmerged diagnostic — không thể seal thường]' : ''} (vòng ${roundsUsed}/${maxRounds}, lượt chạy ${attemptsRun}, cycle=${plan.lastValidation.cycle}/${plan.validationCycle})`
      : `Validator: chưa chạy cho chu kỳ hiện tại (vòng ${roundsUsed}/${maxRounds}, lượt chạy ${attemptsRun})`
    // Budget is per bucket: comparing the global counters against maxRounds would
    // announce exhaustion while the live milestone still has rounds left.
    const budgetTarget = currentValidationBudgetTarget(plan)
    const budgetView = validationBudgetState(plan, budgetTarget.key, { defaultMax: maxRounds })
    const limitAlert = !passedCurrent && budgetView.exhausted && plan.jobs.size === 0
      ? `⚠️ ĐÃ DÙNG HẾT NGÂN SÁCH KIỂM ĐỊNH ${budgetScope === 'mission'
        ? 'toàn Mission'
        : `của ${budgetTarget.cumulative ? 'vòng nghiệm thu cuối' : `milestone ${budgetTarget.milestoneId}`}`} `
        + `(${Math.max(budgetView.attempts, budgetView.rounds)}/${budgetView.max} lượt): hãy gọi mission_complete ngay để mở thẻ xin quyết định của người dùng (không gọi mission_validate thêm).`
      : null
    const blockedLine = plan.blockedReason
      ? `Goal đang tạm chặn (${plan.blockedReason.code}): ${clipText(plan.blockedReason.message, 160)}`
      : null
    const objectiveLine = plan.phase === 'planning' ? plan.objective : clipText(plan.objective, 200)
    const conflicts = Object.keys(plan.integration?.conflicts ?? {})
    const integrationLine = plan.integration
      ? `Integration: branch=${plan.integration.branch} head=${String(plan.integration.headSha ?? '').slice(0, 12) || '—'} (call mission_integrate before mission_validate)`
        + (conflicts.length ? `; CONFLICTS: ${conflicts.join(', ')}` : '')
        + ((plan.tasks ?? []).some(t => t.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope)
          ? `; OUT_OF_SCOPE: ${(plan.tasks ?? []).filter(t => t.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope).map(t => t.id).join(', ')}`
          : '')
      : null
    return [
      `<mission-state id="${plan.id}" phase="${plan.phase}" paused="${plan.paused}" maxWorkers="${maxWorkers}" runningJobs="${plan.jobs.size}" runningWorkers="${runningWorkers}" runningValidators="${runningValidators}" stoppingUnconfirmed="${stoppingUnconfirmed}" roundsUsed="${roundsUsed}" attemptsRun="${attemptsRun}" maxValidationRounds="${maxRounds}" validationBudgetScope="${budgetScope}" budgetUsed="${Math.max(budgetView.attempts, budgetView.rounds)}" budgetMax="${budgetView.max}" budgetExhausted="${budgetView.exhausted}">`,
      `Mục tiêu: ${objectiveLine}`,
      `Đang chạy (${runningWorkers} worker / trần ${maxWorkers}, ${runningValidators} validator${stoppingUnconfirmed ? `, ${stoppingUnconfirmed} stopping-unconfirmed` : ''}): ${running.length ? running.join(', ') : 'không có'}`,
      taskLines.length ? `Tasks (${plan.tasks.length}):\n${taskLines.join('\n')}` : 'Tasks: chưa lập kế hoạch (hãy gọi mission_propose_plan)',
      milestoneLines.length ? `Milestones (${milestoneLines.length}):\n${milestoneLines.join('\n')}` : null,
      assertionLine,
      validationLine,
      integrationLine,
      blockedLine,
      limitAlert,
      '</mission-state>',
    ].filter(Boolean).join('\n')
  }

  // -------------------------------------------------------------------------
  // Integration / lineage
  // -------------------------------------------------------------------------

  const GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
  const isSha = value => typeof value === 'string' && GIT_SHA_RE.test(value.trim())

  async function resolveTaskHead(repoRoot, task) {
    const fromSummary = task?.gitSummary?.head
    if (isSha(fromSummary)) return fromSummary.trim()
    const branch = task?.gitSummary?.branch ?? task?.branch ?? null
    if (!branch) return null
    return resolveGitRev(repoRoot, `refs/heads/${branch}`)
  }

  function completedWorktreeEntries(plan, taskIds) {
    const ids = Array.isArray(taskIds) && taskIds.length > 0 ? new Set(taskIds) : null
    return topologicalTaskOrder(plan.tasks ?? [])
      .filter(task => task.mode === 'worktree' && task.status === 'completed')
      .filter(task => !ids || ids.has(task.id))
      .map(task => {
        const wt = plan.worktrees?.[task.id] ?? null
        return {
          task,
          taskId: task.id,
          branch: task.gitSummary?.branch ?? task.branch ?? wt?.branch ?? null,
          taskHead: isSha(task.gitSummary?.head) ? task.gitSummary.head.trim() : null,
          baseHead: wt?.baseHead ?? task.gitSummary?.baseHead ?? null,
          worktreePath: wt?.worktreeTop ?? task.worktree ?? null,
          writeScopes: Array.isArray(task.writeScopes) ? task.writeScopes : [],
        }
      })
  }

  /** Provision (or reuse) the mission-owned integration branch/worktree. */
  async function ensurePlanIntegration(agent, plan, { baseHead = null, persistState = true } = {}) {
    if (plan.integration?.worktreePath && existsSync(plan.integration.worktreePath)) return plan.integration
    const rootCwd = cwdOf(agent)
    const wtRoot = resolveWorktreeRoot(agent)
    if (!wtRoot) throw new Error('Không xác định được thư mục gốc worktree của Mission để tạo integration branch.')
    const repo = await inspectGitRepo(rootCwd)
    if (!repo.isGitRepo || repo.isBare || !repo.head) {
      throw new Error(`Không thể tạo integration worktree vì "${rootCwd}" không phải Git repository đã có commit HEAD.`)
    }
    const info = await ensureIntegrationWorktree(rootCwd, {
      worktreeRoot: wtRoot,
      sessionId: agent.session.id,
      missionId: plan.id,
      baseHead: plan.integration?.baseHead ?? baseHead ?? repo.head,
    })
    plan.integration = {
      repoRoot: info.repoRoot,
      baseHead: plan.integration?.baseHead ?? info.baseHead,
      branch: info.branch,
      worktreePath: info.worktreePath,
      headSha: info.headSha,
      integratedTasks: plan.integration?.integratedTasks ?? {},
      conflicts: plan.integration?.conflicts ?? {},
      pendingMerge: plan.integration?.pendingMerge ?? null,
    }
    if (persistState) persist(agent, plan)
    return plan.integration
  }

  function markIntegrationAdvanced(plan, nextHead) {
    const previousHead = plan.integration?.headSha ?? null
    plan.integration.headSha = nextHead
    if (nextHead && previousHead && previousHead !== nextHead) {
      // Preserve `plan.milestoneValidations` as historical unlock receipts so
      // mid-milestone merges never re-lock M2+ or force O(K^2) re-validation;
      // invalidate current-cycle seal authorization instead.
      plan.validatedCycle = -1
    }
    if (plan.validatedHeadSha && plan.validatedHeadSha !== nextHead) {
      // A prior PASS no longer describes the integrated tree.
      plan.validatedCycle = -1
    }
  }

  /**
   * Serially integrate completed worktree branches (topological `blocked_by`
   * order) into the mission integration worktree. Never mutates Lead checkout.
   */
  async function integrateTaskSet(agent, plan, taskIds = null, { auto = false } = {}) {
    const rootCwd = cwdOf(agent)
    const repo = await inspectGitRepo(rootCwd)
    const result = {
      integrated: [],
      alreadyIntegrated: [],
      conflicts: [],
      outOfScope: [],
      skipped: [],
      auto,
    }
    const entries = completedWorktreeEntries(plan, taskIds)
    if (entries.length === 0) {
      return { ...result, integrationBranch: plan.integration?.branch ?? null, integrationHead: plan.integration?.headSha ?? null }
    }

    // Resolve heads first: entries without commits need no integration worktree.
    for (const entry of entries) {
      if (!entry.taskHead) entry.taskHead = await resolveTaskHead(repo.topLevel, entry.task)
    }

    let integration = plan.integration
    let lockRunId = null
    try {
      for (const entry of entries) {
        const { task } = entry
        const head = entry.taskHead
        if (!head) {
          result.skipped.push({ taskId: entry.taskId, reason: 'không có commit trên nhánh task' })
          continue
        }
        if (task.integrationStatus === INTEGRATION_TASK_STATUS.conflict) {
          result.conflicts.push({
            taskId: entry.taskId,
            branch: entry.branch,
            files: Array.isArray(task.conflictFiles) ? [...task.conflictFiles] : [],
            message: 'task đã ở trạng thái conflict; hãy sửa/xoá conflict trong worktree rồi chạy lại',
          })
          continue
        }

        const record = integration?.integratedTasks?.[entry.taskId] ?? null
        const integratedHead = integration?.headSha ?? null
        const alreadyIntegrated = (record && record.taskHead === head)
          || (integratedHead ? await isCommitAncestor(repo.topLevel, head, integratedHead) : false)
        if (alreadyIntegrated) {
          task.integrationStatus = INTEGRATION_TASK_STATUS.integrated
          task.integratedHead = integratedHead ?? head
          task.conflictFiles = []
          if (integration?.conflicts) delete integration.conflicts[entry.taskId]
          result.alreadyIntegrated.push({ taskId: entry.taskId, headSha: task.integratedHead })
          continue
        }

        // Cleanliness: no uncommitted tracked/untracked edits. Disposable ignored
        // build caches are fine; unknown ignored files are local data, not commits.
        if (entry.worktreePath && existsSync(entry.worktreePath)) {
          const state = await summarizeWorktreeState(entry.worktreePath, entry.baseHead)
          if (!state) {
            result.skipped.push({ taskId: entry.taskId, reason: 'không đọc được trạng thái Git của worktree' })
            continue
          }
          if (state.dirtyFiles.length > 0) {
            result.skipped.push({ taskId: entry.taskId, reason: `còn ${state.dirtyFiles.length} tệp chưa commit trong worktree` })
            continue
          }
        }

        // P0-7: post-task diff must stay inside declared write_scopes.
        if (entry.writeScopes.length > 0) {
          const diffCwd = entry.worktreePath && existsSync(entry.worktreePath) ? entry.worktreePath : repo.topLevel
          const baseSha = entry.baseHead ?? plan.integration?.baseHead ?? repo.head
          const scopeCheck = await checkTaskScopeDiff(diffCwd, baseSha, head, entry.writeScopes)
          if (scopeCheck.enforced && !scopeCheck.ok) {
            task.integrationStatus = INTEGRATION_TASK_STATUS.outOfScope
            task.scopeViolation = { violatingPaths: scopeCheck.violatingPaths, checkedAt: now() }
            result.outOfScope.push({
              taskId: entry.taskId,
              violatingPaths: scopeCheck.violatingPaths,
              checkedPaths: scopeCheck.checkedPaths,
            })
            continue
          }
        }

        integration = await ensurePlanIntegration(agent, plan, { persistState: false })
        if (!lockRunId) {
          lockRunId = `int-${token()}`
          await acquireLock(integration.worktreePath, {
            worktreeRoot: resolveWorktreeRoot(agent),
            runId: lockRunId,
            taskId: entry.taskId,
            missionId: plan.id,
          })
        }

        const before = integration.headSha
        // Journal the candidate before merging so an HMR/crash mid-merge leaves
        // an auditable record of exactly which refs were being combined.
        integration.pendingMerge = {
          taskId: entry.taskId,
          branch: entry.branch,
          taskHead: head,
          integrationHead: before,
          at: now(),
        }
        await persist(agent, plan)
        const merged = await mergeTaskBranch({
          repoRoot: integration.repoRoot,
          integrationWorktree: integration.worktreePath,
          integrationHead: before,
          branch: entry.branch,
          taskHead: head,
        })
        integration.pendingMerge = null

        if (merged.status === 'integrated' || merged.status === 'already') {
          markIntegrationAdvanced(plan, merged.headSha ?? before)
          task.integrationStatus = INTEGRATION_TASK_STATUS.integrated
          task.integratedHead = plan.integration.headSha
          task.conflictFiles = []
          task.scopeViolation = null
          task.changedFiles = Array.isArray(merged.files) ? merged.files : []
          integration.integratedTasks[entry.taskId] = {
            branch: entry.branch,
            taskHead: head,
            integratedHead: plan.integration.headSha,
            mergedAt: now(),
            files: task.changedFiles,
          }
          delete integration.conflicts[entry.taskId]
          if (merged.status === 'already') {
            result.alreadyIntegrated.push({ taskId: entry.taskId, headSha: plan.integration.headSha })
          } else {
            result.integrated.push({
              taskId: entry.taskId,
              branch: entry.branch,
              taskHead: head,
              integrationHead: plan.integration.headSha,
              files: task.changedFiles,
              fastForward: Boolean(merged.fastForward),
            })
          }
        } else if (merged.status === 'conflict') {
          plan.integration.headSha = merged.headSha ?? before
          task.integrationStatus = INTEGRATION_TASK_STATUS.conflict
          task.conflictFiles = merged.conflictFiles
          integration.conflicts[entry.taskId] = {
            branch: entry.branch,
            taskHead: head,
            files: merged.conflictFiles,
            message: merged.message,
            at: now(),
          }
          result.conflicts.push({
            taskId: entry.taskId,
            branch: entry.branch,
            files: merged.conflictFiles,
            message: merged.message,
            aborted: merged.aborted !== false,
          })
        } else {
          result.skipped.push({ taskId: entry.taskId, reason: merged.message || 'merge thất bại' })
        }
      }
    } finally {
      if (lockRunId && integration?.worktreePath) {
        await Promise.resolve(releaseLock(integration.worktreePath, {
          runId: lockRunId,
          worktreeRoot: resolveWorktreeRoot(agent),
        })).catch(ignore)
      }
      if (integration) persist(agent, plan)
      syncMissionArtifacts(agent, plan, 'plan')
    }

    return {
      ...result,
      integrationBranch: plan.integration?.branch ?? null,
      integrationHead: plan.integration?.headSha ?? null,
    }
  }

  /**
   * P0-1 lineage: before branching a dependent worktree task, make sure every
   * completed worktree prerequisite is integrated (or already in Lead HEAD).
   * Clean in-scope prerequisites are auto-integrated; conflict/out-of-scope
   * prerequisites block the dependent with an actionable message.
   */
  async function prepareWorktreeLineage(agent, plan, task) {
    const deps = (task.blockedBy ?? [])
      .map(id => (plan.tasks ?? []).find(candidate => candidate.id === id))
      .filter(dep => dep && dep.mode === 'worktree' && dep.status === 'completed')
    if (deps.length === 0) return null

    const rootCwd = cwdOf(agent)
    const repo = await inspectGitRepo(rootCwd)
    if (!repo.isGitRepo || repo.isBare || !repo.head) {
      return 'không xác định được Git repository/HEAD của Lead để chuẩn bị lineage cho task phụ thuộc'
    }
    const pending = []
    for (const dep of deps) {
      const head = await resolveTaskHead(repo.topLevel, dep)
      if (!head) continue
      if (dep.integrationStatus === INTEGRATION_TASK_STATUS.conflict) {
        return `task phụ thuộc "${dep.id}" đang CONFLICT (${(dep.conflictFiles ?? []).join(', ') || 'chưa rõ tệp'}); hãy xử lý conflict và chạy mission_integrate lại trước khi chạy "${task.id}"`
      }
      if (dep.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope) {
        return `task phụ thuộc "${dep.id}" vi phạm write_scopes (${(dep.scopeViolation?.violatingPaths ?? []).join(', ') || 'chưa rõ tệp'}); hãy sửa/chạy lại trong phạm vi hoặc re-plan trước khi chạy "${task.id}"`
      }
      const mergedIntoLead = await isCommitAncestor(repo.topLevel, head, repo.head)
      if (mergedIntoLead) continue
      if (plan.integration?.headSha && await isCommitAncestor(repo.topLevel, head, plan.integration.headSha)) continue
      pending.push(dep.id)
    }
    if (pending.length === 0) return null

    const integrated = await integrateTaskSet(agent, plan, pending, { auto: true })
    if (integrated.conflicts.length > 0) {
      return `tự động tích hợp task phụ thuộc thất bại do CONFLICT: ${integrated.conflicts.map(c => `${c.taskId} (${c.files.join(', ') || 'không rõ tệp'})`).join('; ')}. Hãy xử lý và chạy mission_integrate trước.`
    }
    if (integrated.outOfScope.length > 0) {
      return `tự động tích hợp task phụ thuộc thất bại vì vi phạm write_scopes: ${integrated.outOfScope.map(c => `${c.taskId} (${c.violatingPaths.join(', ')})`).join('; ')}.`
    }
    if (integrated.skipped.length > 0) {
      return `không thể tích hợp task phụ thuộc: ${integrated.skipped.map(c => `${c.taskId} (${c.reason})`).join('; ')}.`
    }
    return null
  }

  /** Effective HEAD bound to the current integrated tree. */
  async function resolveCurrentMissionHead(agent, plan) {
    if (plan.integration?.worktreePath && existsSync(plan.integration.worktreePath)) {
      const head = await resolveGitHead(plan.integration.worktreePath)
      if (head) return { headSha: head, worktreePath: plan.integration.worktreePath, source: 'integration' }
    }
    const rootCwd = cwdOf(agent)
    const repo = await inspectGitRepo(rootCwd)
    return { headSha: repo.isGitRepo && !repo.isBare ? repo.head : null, worktreePath: rootCwd, source: 'lead' }
  }

  async function integrateTasks(agent, { taskIds } = {}) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được tích hợp kết quả worktree.')
    const sessionId = agent.session.id
    let plan
    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      ensureLegacyMilestones(plan)
      if (!plan || !plan.approved) throw new Error('Kế hoạch Mission chưa được duyệt.')
      if (plan.phase === 'completed') throw new Error('Mission này đã đóng.')
      if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')
      if (plan.completing) throw new Error('Mission đang trong quá trình đóng (seal).')
      if ([...plan.jobs].some(job => job.role === 'validator')) {
        throw new Error('Validator đang chạy; không thể tích hợp. Hãy đợi Validator hoàn tất.')
      }
      const ids = Array.isArray(taskIds) ? [...new Set(taskIds.map(id => String(id ?? '').trim()).filter(Boolean))] : []
      if (ids.length > 0) {
        for (const id of ids) {
          const task = (plan.tasks ?? []).find(candidate => candidate.id === id)
          if (!task) throw new Error(`Không tìm thấy task "${id}" trong kế hoạch Mission.`)
          if (task.mode !== 'worktree') throw new Error(`Task "${id}" là readonly, không có nhánh worktree để tích hợp.`)
          if (task.status !== 'completed') throw new Error(`Task "${id}" chưa hoàn tất (status=${task.status}).`)
        }
      }
      const hasCompletedWorktree = (plan.tasks ?? []).some(task => task.mode === 'worktree' && task.status === 'completed')
      if (!hasCompletedWorktree) {
        throw new Error('Chưa có task worktree nào hoàn tất để tích hợp.')
      }
    })

    const result = await withPlanLock(sessionId, async () => {
      const current = getPlan(agent)
      if (current !== plan) throw new Error('Mission đã thay đổi; hãy thử lại.')
      return integrateTaskSet(agent, plan, taskIds)
    })

    const lines = []
    if (result.integrated.length > 0) {
      lines.push(`Đã tích hợp ${result.integrated.length} task: ${result.integrated.map(item => `${item.taskId} → ${String(item.integrationHead).slice(0, 12)}`).join(', ')}.`)
    }
    if (result.alreadyIntegrated.length > 0) {
      lines.push(`Đã có sẵn trong integration branch: ${result.alreadyIntegrated.map(item => item.taskId).join(', ')}.`)
    }
    if (result.conflicts.length > 0) {
      lines.push(`CONFLICT (giữ nguyên nhánh Worker, đã abort merge): ${result.conflicts.map(item => `${item.taskId} [${item.files.join(', ') || 'không rõ tệp'}]`).join('; ')}.`)
    }
    if (result.outOfScope.length > 0) {
      lines.push(`OUT_OF_SCOPE (giữ ngoài integration): ${result.outOfScope.map(item => `${item.taskId} [${item.violatingPaths.join(', ') || 'không rõ tệp'}]`).join('; ')}.`)
    }
    if (result.skipped.length > 0) {
      lines.push(`Bỏ qua: ${result.skipped.map(item => `${item.taskId} (${item.reason})`).join('; ')}.`)
    }
    if (lines.length === 0) lines.push('Không có thay đổi mới cần tích hợp.')

    return {
      integrated: result.integrated,
      already_integrated: result.alreadyIntegrated,
      conflicts: result.conflicts,
      out_of_scope: result.outOfScope,
      skipped: result.skipped,
      integration_branch: result.integrationBranch,
      integration_head: result.integrationHead,
      message: `${lines.join(' ')} Integration branch: ${result.integrationBranch ?? '(chưa tạo)'} @ ${String(result.integrationHead ?? '').slice(0, 12) || '—'}. Hãy gọi mission_validate khi mọi task worktree đã được tích hợp.`,
    }
  }

  function stoppingUnconfirmedError(plan, actionText) {
    const unconfirmed = [...plan.jobs].filter(job => job.state === 'stopping-unconfirmed')
    if (unconfirmed.length === 0) return null
    const names = unconfirmed.map(j => j.name).join(', ')
    return new Error(
      `Không thể ${actionText} vì còn ${unconfirmed.length} tác vụ ở trạng thái stopping-unconfirmed (${names}). `
      + 'Hãy dùng `/mission rescue` để giải cứu/giải phóng tác vụ treo hoặc `/mission clear --force` để tách phiên (giữ nguyên worktree).',
    )
  }

  async function addFixTasks(agent, { tasks } = {}) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được thêm fix task Mission.')
    const sessionId = agent.session.id
    let plan
    let added = []
    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      ensureLegacyMilestones(plan)
      if (!plan || !plan.approved) throw new Error('Kế hoạch Mission chưa được duyệt.')
      if (plan.phase === 'completed') throw new Error('Mission này đã đóng.')
      if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')
      if (plan.completing) throw new Error('Mission đang trong quá trình đóng (seal).')
      const unconfirmedErr = stoppingUnconfirmedError(plan, 'thêm fix task')
      if (unconfirmedErr) throw unconfirmedErr
      if (plan.jobs.size > 0 || plan.dispatchingTasks.size > 0 || plan.validatingStarting) {
        throw new Error('Vẫn còn Worker/Validator đang chạy; hãy đợi hoàn tất rồi mới thêm fix task.')
      }
      added = appendFixTasks(plan, tasks, { at: now() })
      syncMissionArtifacts(agent, plan, 'plan')
      await persist(agent, plan)
    })
    const readyIds = new Set(readyTasksOf(plan).map(task => task.id))
    return {
      added: added.map(task => ({
        task_id: task.id,
        milestone_id: task.milestoneId,
        assertion_ids: [...task.assertionIds],
        mode: task.mode,
      })),
      ready_task_ids: added.filter(task => readyIds.has(task.id)).map(task => task.id),
      message: `Đã thêm ${added.length} fix task (${added.map(task => task.id).join(', ')}). Milestone tương ứng đã được reset để bắt buộc validate lại sau khi fix task hoàn tất; hãy gọi mission_dispatch cho các task sẵn sàng.`,
    }
  }

  async function completeMission(agent, { summary } = {}, exec) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được đóng Mission.')
    const sessionId = agent.session.id
    let plan
    let startCycle
    let startEpoch
    let startGen
    let incompleteAtStart = []
    let taskStatusesAtStart = ''

    await withPlanLock(sessionId, async () => {
      plan = getPlan(agent)
      ensureLegacyMilestones(plan)
      if (!plan || !plan.approved) throw new Error('Chưa có Mission đã duyệt để đóng.')
      if (plan.phase === 'completed') throw new Error('Mission này đã được đóng trước đó.')
      if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause). Hãy mở lại trước khi đóng.')
      if (plan.completing) throw new Error('Mission đang trong quá trình nghiệm thu/đóng.')
      const unconfirmedErr = stoppingUnconfirmedError(plan, 'đóng Mission')
      if (unconfirmedErr) throw unconfirmedErr
      if (plan.jobs.size > 0 || plan.dispatchingTasks.size > 0 || plan.validatingStarting) {
        throw new Error('Vẫn còn Worker/Validator đang chạy; không thể đóng Mission.')
      }
      const roundsUsedAtStart = plan.roundsUsed ?? plan.validationAttempts ?? 0
      const attemptsRunAtStart = plan.attemptsRun ?? roundsUsedAtStart
      const maxRoundsAtStart = plan.maxValidationRounds ?? defaultMaxValidationRounds
      const passedAtStart = plan.validatedCycle === plan.validationCycle
        && isPassingValidatorVerdict(plan.lastValidation?.verdict)
        && !plan.lastValidationDiagnostic
      const budgetExhaustedAtStart = !passedAtStart
        && isValidationBudgetExhausted(plan, { defaultMax: maxRoundsAtStart })
      const incomplete = (plan.tasks ?? []).filter(t => t.status !== 'completed')
      if (incomplete.length > 0 && !budgetExhaustedAtStart) {
        throw new Error(`Còn ${incomplete.length} task chưa hoàn tất (${incomplete.map(t => t.id).join(', ')}).`)
      }
      incompleteAtStart = incomplete
      taskStatusesAtStart = (plan.tasks ?? []).map(t => `${t.id}:${t.status}`).join(',')
      plan.completing = true
      startCycle = plan.validationCycle
      startEpoch = plan.epoch
      startGen = plan.generation
    })

    try {
      const milestones = sortedMilestones(plan)
      const missingMilestones = milestones.filter(milestone =>
        !isMilestoneRecordUnlocked(plan.milestoneValidations?.[milestone.id]))
      const roundsUsedNow = plan.roundsUsed ?? plan.validationAttempts ?? 0
      const attemptsRunNow = plan.attemptsRun ?? roundsUsedNow
      const maxRoundsNow = plan.maxValidationRounds ?? defaultMaxValidationRounds
      const budgetExhausted = isValidationBudgetExhausted(plan, { defaultMax: maxRoundsNow })
      if (milestones.length > 0 && missingMilestones.length > 0 && !budgetExhausted) {
        throw new Error(
          `Chưa thể đóng Mission: ${missingMilestones.length} milestone chưa được cả hai validator xác nhận `
          + `(${missingMilestones.map(m => m.id).join(', ')}). Hãy chạy mission_validate cho từng milestone còn lại trước khi seal.`,
        )
      }
      const passed = incompleteAtStart.length === 0
        && plan.validatedCycle === plan.validationCycle
        && isPassingValidatorVerdict(plan.lastValidation?.verdict)
        && !plan.lastValidationDiagnostic
      let sealedWithWarning = false
      let finalVerdict = plan.lastValidation?.verdict ?? 'PASS'
      let warningNote = ''

      // P0-1: a PASS verdict is bound to the exact integrated HEAD + plan hash.
      // Any later commit (integration or Lead HEAD) invalidates an ordinary seal.
      if (passed) {
        const current = await resolveCurrentMissionHead(agent, plan)
        if (plan.validatedPlanHash && plan.planHash && plan.validatedPlanHash !== plan.planHash) {
          plan.validatedCycle = -1
          plan.validatedHeadSha = null
          persist(agent, plan)
          throw new Error(
            'Kế hoạch Mission đã thay đổi sau lần kiểm định PASS (planHash khác). Không thể đóng Mission thường; hãy chạy mission_validate lại trên kế hoạch hiện tại.',
          )
        }
        if (plan.validatedHeadSha && current.headSha && plan.validatedHeadSha !== current.headSha) {
          plan.validatedCycle = -1
          persist(agent, plan)
          throw new Error(
            `Mã nguồn đã thay đổi sau lần kiểm định PASS: validatedHeadSha=${String(plan.validatedHeadSha).slice(0, 12)} nhưng HEAD hiện tại=${String(current.headSha).slice(0, 12)} (${current.source}). `
            + 'PASS cũ không còn hiệu lực; hãy chạy mission_validate lại trên cây đã tích hợp trước khi đóng Mission.',
          )
        }
        // Cumulative final acceptance: earlier milestone receipts are NOT
        // waivers. Every required assertion must pass on the latest head.
        const finalAcceptance = evaluateFinalAcceptance(plan, {
          headSha: current.headSha ?? null,
          planHash: plan.planHash ?? null,
        })
        if (!finalAcceptance.ok) {
          plan.validatedCycle = -1
          persist(agent, plan)
          throw new Error(
            'Cumulative final acceptance thất bại; không thể seal Mission:\n'
            + finalAcceptance.errors.slice(0, 20).map(line => `- ${line}`).join('\n')
            + '\nHãy chạy mission_validate lại các milestone bị ảnh hưởng (hoặc thêm fix task) trước khi đóng.',
          )
        }
      }

      if (!passed) {
        const roundsUsed = plan.roundsUsed ?? plan.validationAttempts ?? 0
        const attemptsRun = plan.attemptsRun ?? roundsUsed
        const maxRounds = plan.maxValidationRounds ?? defaultMaxValidationRounds
        const budgetTarget = currentValidationBudgetTarget(plan)
        const budgetView = validationBudgetState(plan, budgetTarget.key, { defaultMax: maxRounds })
        const budgetLabel = budgetView.scope === 'milestone'
          ? `${budgetTarget.cumulative ? 'vòng nghiệm thu cuối' : `milestone ${budgetTarget.milestoneId}`}`
          : 'toàn Mission'
        const budgetUsed = Math.max(budgetView.attempts, budgetView.rounds)
        // Absolute next ceiling: never lower an already-granted bucket, never
        // hand out +N rounds because the plan ceiling drifted upward.
        const nextCeiling = Math.max(budgetView.max, budgetView.attempts, budgetView.rounds) + 1
        if (!isValidationBudgetExhausted(plan, { defaultMax: maxRounds })) {
          const currentVerdict = plan.lastValidation?.verdict ?? 'CHƯA KIỂM ĐỊNH'
          const diagnosticNote = plan.lastValidationDiagnostic
            ? ' Lần kiểm định gần nhất dùng allow_unmerged (chẩn đoán trên nhánh chưa gộp) nên KHÔNG thể dùng để đóng Mission; hãy tích hợp sạch vào HEAD rồi chạy mission_validate lại.'
            : ''
          throw new Error(
            `Chưa qua cổng kiểm định Validator cho chu kỳ hiện tại (trạng thái: ${currentVerdict}, `
            + `ngân sách ${budgetLabel} ${budgetUsed}/${budgetView.max}, tổng ${roundsUsed} vòng/${attemptsRun} lượt).${diagnosticNote} `
            + 'Bắt buộc gọi mission_validate và đạt PASS hoặc PASS_WITH_NOTES trước khi gọi mission_complete.',
          )
        }

        const interaction = ctx.get('userQuestions')
        if (typeof interaction?.ask !== 'function') {
          if (isCurrentPlan(agent, plan)) {
            syncGoalBlock(
              agent,
              plan,
              'validation-limit-reached',
              `Mission đã dùng hết ngân sách ${budgetLabel} ${budgetUsed}/${budgetView.max} lượt kiểm định và không có thẻ tương tác WebUI; cần /mission clear thủ công.`,
            )
          }
          throw new Error(
            `Đã dùng hết ngân sách ${budgetLabel} ${budgetUsed}/${budgetView.max} lượt kiểm định (trạng thái gần nhất: ${plan.lastValidation?.verdict ?? 'RETRY'}) `
            + 'nhưng không có thẻ tương tác WebUI (userQuestions) để xin quyết định người dùng. Dùng /mission clear nếu muốn đóng thủ công.',
          )
        }

        // Disarm/block DSH Goal while awaiting human escalation decision so
        // DSH never burns idle Goal Rounds if the user pauses or dismisses.
        if (isCurrentPlan(agent, plan)) {
          syncGoalBlock(
            agent,
            plan,
            'validation-limit-reached',
            `Mission đã dùng hết ngân sách ${budgetLabel} ${budgetUsed}/${budgetView.max} lượt kiểm định; đang chờ người dùng quyết định trên thẻ escalation.`,
          )
        }

        const incompleteDetail = incompleteAtStart.length > 0
          ? `\n\n### Task chưa hoàn tất (${incompleteAtStart.length})\n`
            + incompleteAtStart
              .map(t => `- \`${t.id}\` (${t.milestoneId ?? DEFAULT_MILESTONE_ID}, status=${t.status}) — ${t.subject}`)
              .join('\n')
          : ''
        const incompleteHint = incompleteAtStart.length > 0
          ? ` (còn ${incompleteAtStart.length} task chưa hoàn tất: ${incompleteAtStart.map(t => t.id).join(', ')})`
          : ''

        let answer
        try {
          answer = await interaction.ask({
            questions: [{
              id: ESCALATE_QUESTION_ID,
              header: 'Quyết định cổng kiểm định Mission',
              question: `Mission đã dùng hết ngân sách ${budgetLabel} ${budgetUsed}/${budgetView.max} lượt kiểm định `
                + `(tổng ${roundsUsed} vòng có verdict/${attemptsRun} lượt) mà Validator chưa trả PASS${incompleteHint}. Anh muốn xử lý thế nào?`,
              detail: `${buildEscalationMarkdown({ plan, summary })}${incompleteDetail}`,
              options: [
                {
                  label: SEAL_WITH_WARNING_LABEL,
                  description: 'Đóng (seal) Mission ngay kèm cảnh báo từ biên bản Validator gần nhất, dọn worktree sạch và hoàn tất Goal.',
                },
                {
                  label: EXTEND_VALIDATION_LABEL,
                  description: `Tăng giới hạn lên ${nextCeiling} vòng để Lead khắc phục tiếp rồi chạy Validator lại.`,
                },
                {
                  label: ABORT_MISSION_LABEL,
                  description: 'Tạm dừng Mission và khóa tự động lặp Goal để anh kiểm tra/xử lý thủ công (hoặc dùng /mission clear).',
                },
              ],
            }],
            agent,
            signal: exec?.signal,
          })
        } catch (cause) {
          const code = cause && typeof cause === 'object' ? cause.code : undefined
          if (code === 'ASK_CANCELLED') {
            exec?.concludeTurn?.()
            if (isCurrentPlan(agent, plan)) {
              syncGoalBlock(
                agent,
                plan,
                'validation-limit-reached',
                `Mission đã chạm trần ${roundsUsed}/${maxRounds} vòng kiểm định; đang chờ người dùng quyết định.`,
              )
            }
            return {
              status: 'paused_at_limit',
              validator_verdict: plan.lastValidation?.verdict ?? 'RETRY',
              removed_worktrees: 0,
              kept_worktrees: 0,
              message: `Người dùng đã đóng thẻ quyết định tại trần kiểm định (${roundsUsed}/${maxRounds}). Đã tạm dừng tự động lặp Goal để chờ chỉ dẫn trực tiếp từ người dùng.`,
            }
          }
          if (code === 'ASK_TIMED_OUT') {
            exec?.concludeTurn?.()
            if (isCurrentPlan(agent, plan)) {
              syncGoalBlock(
                agent,
                plan,
                'validation-limit-reached',
                `Thẻ quyết định tại trần kiểm định (${roundsUsed}/${maxRounds}) đã hết hạn chờ phản hồi.`,
              )
            }
            return {
              status: 'timed_out',
              validator_verdict: plan.lastValidation?.verdict ?? 'RETRY',
              removed_worktrees: 0,
              kept_worktrees: 0,
              message: `Thẻ quyết định tại trần kiểm định (${roundsUsed}/${maxRounds}) đã hết thời gian chờ (ASK_TIMED_OUT). Đã tạm dừng tự động lặp Goal.`,
            }
          }
          if (code === 'ASK_ABORTED') {
            if (isCurrentPlan(agent, plan)) {
              syncGoalBlock(
                agent,
                plan,
                'validation-limit-reached',
                `Thẻ quyết định tại trần kiểm định (${attemptsRun}/${maxRounds}) đã bị hủy giữa chừng (ASK_ABORTED).`,
              )
            }
            throw new Error('Thẻ quyết định tại trần kiểm định đã bị hủy giữa chừng (ASK_ABORTED).')
          }
          if (isCurrentPlan(agent, plan)) {
            syncGoalBlock(
              agent,
              plan,
              'validation-limit-reached',
              `Lỗi khi mở thẻ quyết định tại trần kiểm định (${attemptsRun}/${maxRounds}): ${cause?.message || String(cause)}`,
            )
          }
          throw cause
        }

        // BUG-P1-04: Re-verify ALL invariants after await ask().
        const allCompleted = (plan.tasks ?? []).every(t => t.status === 'completed')
        const taskStatusesNow = (plan.tasks ?? []).map(t => `${t.id}:${t.status}`).join(',')
        const tasksInvariantBroken = incompleteAtStart.length === 0
          ? !allCompleted
          : taskStatusesNow !== taskStatusesAtStart
        if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen
          || plan.paused || plan.phase === 'completed' || plan.jobs.size > 0 || tasksInvariantBroken
          || plan.validationCycle !== startCycle || plan.epoch !== startEpoch) {
          throw new Error('Trạng thái Mission đã thay đổi trong lúc chờ quyết định kiểm định; từ chối áp dụng câu trả lời cũ.')
        }

        const matchedItems = Array.isArray(answer?.answers)
          ? answer.answers.filter(entry => entry?.id === ESCALATE_QUESTION_ID)
          : []
        const item = matchedItems.length === 1 ? matchedItems[0] : null
        const selected = Array.isArray(item?.selected) ? item.selected : []
        const isSeal = selected.length === 1 && selected[0] === SEAL_WITH_WARNING_LABEL
        const isExtend = selected.length === 1 && selected[0] === EXTEND_VALIDATION_LABEL
        const isAbort = selected.length === 1 && selected[0] === ABORT_MISSION_LABEL

        if (!isSeal && !isExtend && !isAbort) {
          return {
            status: 'invalid_answer',
            validator_verdict: plan.lastValidation?.verdict ?? 'RETRY',
            removed_worktrees: 0,
            kept_worktrees: 0,
            message: 'Phản hồi từ thẻ quyết định kiểm định không khớp lựa chọn hợp lệ (trống hoặc sai ID); giữ nguyên trần kiểm định hiện tại.',
          }
        }

        if (isAbort) {
          exec?.concludeTurn?.()
          plan.paused = true
          plan.epoch++
          persist(agent, plan)
          syncGoalBlock(
            agent,
            plan,
            'validation-limit-aborted',
            `Người dùng chọn tạm dừng Mission tại trần kiểm định (${attemptsRun}/${maxRounds}); chờ xử lý thủ công hoặc /mission clear.`,
          )
          const customNote = String(item?.custom ?? '').trim()
          const noteSuffix = customNote ? ` Ghi chú: "${customNote}".` : ''
          return {
            status: 'paused_at_limit',
            validator_verdict: plan.lastValidation?.verdict ?? 'RETRY',
            removed_worktrees: 0,
            kept_worktrees: 0,
            message: `Người dùng đã chọn tạm dừng Mission tại trần kiểm định (${attemptsRun}/${maxRounds}). Đã khóa tự động lặp Goal và tạm dừng điều phối; dùng /mission resume hoặc /mission clear khi sẵn sàng.${noteSuffix}`,
          }
        }

        if (isExtend) {
          const target = currentValidationBudgetTarget(plan)
          const blockedKey = plan.validationBudget?.blockedBucket ?? null
          // Raise whichever bucket actually refused the last attempt, not just
          // the default target, and keep the plan ceiling monotonic so the grant
          // is exactly one more round for the bucket that ran out.
          setValidationBudgetCeiling(plan, target.key, nextCeiling, { defaultMax: maxRounds })
          if (blockedKey && blockedKey !== target.key) {
            setValidationBudgetCeiling(plan, blockedKey, nextCeiling, { defaultMax: maxRounds })
          }
          plan.maxValidationRounds = Math.max(maxRounds, nextCeiling)
          clearValidationBudgetBlocked(plan, { defaultMax: plan.maxValidationRounds })
          persist(agent, plan)
          syncGoalResume(agent, plan)
          const customNote = String(item?.custom ?? '').trim()
          const noteSuffix = customNote ? ` Góp ý thêm từ người dùng: "${customNote}".` : ''
          return {
            status: 'continue',
            validator_verdict: plan.lastValidation?.verdict ?? 'RETRY',
            removed_worktrees: 0,
            kept_worktrees: 0,
            message: `Người dùng chọn cấp thêm 1 vòng kiểm định (trần mới ${nextCeiling} lượt cho ${budgetLabel}).${noteSuffix} Hãy khắc phục đúng các blocker rồi gọi lại mission_validate.`,
          }
        }

        sealedWithWarning = true
        finalVerdict = 'PASSED_WITH_WARNING'
        const userWarning = String(item?.custom ?? '').trim()
        const incompleteWarning = incompleteAtStart.length > 0
          ? `Đóng khi còn ${incompleteAtStart.length} task chưa hoàn tất (${incompleteAtStart.map(t => t.id).join(', ')})`
          : ''
        warningNote = [userWarning, incompleteWarning].filter(Boolean).join(' — ')
      }

      const rootCwd = cwdOf(agent)
      const wtRoot = resolveWorktreeRoot(agent)
      const effectiveHead = await resolveCurrentMissionHead(agent, plan)
      const cleanup = rootCwd && Object.keys(plan.worktrees ?? {}).length > 0
        ? await cleanupMissionWorktrees(rootCwd, plan.worktrees, {
          worktreeRoot: wtRoot,
          protectedPaths: getProtectedPaths(plan),
          mergedInto: effectiveHead.headSha ?? undefined,
        })
        : { removed: [], kept: [] }

      // P0-1: remove the temporary integration checkout, preserving the branch
      // ref (and exact handoff command) whenever it is ahead of Lead HEAD.
      let integrationRetire = null
      if (plan.integration?.worktreePath || plan.integration?.branch) {
        const repoNow = await inspectGitRepo(rootCwd)
        integrationRetire = await retireIntegrationWorktree({
          repoRoot: plan.integration?.repoRoot ?? repoNow.topLevel ?? rootCwd,
          integration: plan.integration,
          worktreeRoot: wtRoot,
          leadHead: repoNow.head ?? null,
        }).catch(() => null)
      }

      if (cleanup.kept.length > 0) {
        const keptRecords = cleanup.kept.map(k => ({
          worktreePath: k.cwd,
          cwd: k.cwd,
          taskId: k.taskId,
          sessionId,
          missionId: plan.id,
          branch: k.branch,
          reason: k.reason,
          recordedAt: now(),
        }))
        plan.keptWorktrees = keptRecords
        await store.recordKeptWorktrees(keptRecords)
      }

      await withPlanLock(sessionId, async () => {
        if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen) {
          throw new Error('Phiên Mission đã đóng hoặc thay đổi trước khi hoàn tất seal.')
        }
        plan.phase = 'completed'
        plan.sealedWithWarning = sealedWithWarning
        plan.completedAt = now()
        const baseSummary = String(summary ?? '').trim()
        plan.finalSummary = warningNote
          ? `${baseSummary}${baseSummary ? '\n\n' : ''}[Ghi chú cảnh báo từ người dùng]: ${warningNote}`
          : baseSummary
        persist(agent, plan)
        syncMissionArtifacts(agent, plan, 'validation')
      })
      syncGoalComplete(agent, plan)

      const keptNote = cleanup.kept.length
        ? ` Giữ lại ${cleanup.kept.length} worktree còn thay đổi chưa gộp (${cleanup.kept.map(k => `${k.taskId}: ${k.cwd}`).join('; ')}).`
        : ''
      const integrationNote = integrationRetire?.aheadOfLead
        ? ` Integration branch ${integrationRetire.branch} giữ ${String(integrationRetire.branchHead ?? '').slice(0, 12)} và ĐANG ĐI TRƯỚC Lead HEAD; checkout của Lead không bị thay đổi. Để nhận kết quả: \`${integrationRetire.handoffCommand}\` (hoặc \`git merge ${integrationRetire.branch}\`).`
        : (integrationRetire?.branchKept
          ? ` Đã dọn integration worktree tạm; nhánh ${integrationRetire.branch} đã nằm trong Lead HEAD.`
          : '')
      const verdictDesc = sealedWithWarning
        ? `được người dùng chấp nhận đóng kèm cảnh báo kiểm định (sau ${plan.roundsUsed} vòng)`
        : `nghiệm thu đạt chuẩn (${finalVerdict} bởi @${plan.lastValidation.validatorName})`
      return {
        status: 'completed',
        validator_verdict: finalVerdict,
        removed_worktrees: cleanup.removed.length,
        kept_worktrees: cleanup.kept.length,
        message: `Mission "${plan.title || plan.objective}" đã ${verdictDesc} và đóng thành công. Đã dọn ${cleanup.removed.length} worktree tạm.${keptNote}${integrationNote} Hãy xuất báo cáo tổng hợp cuối cùng cho người dùng.`,
      }
    } finally {
      if (plan) plan.completing = false
    }
  }

  function adoptPlan(agent, source) {
    const sessionId = agent.session.id
    const plan = source
    const gen = bumpSessionGeneration(sessionId)
    clearedSessions.delete(sessionId)
    missingSessions.delete(sessionId)
    unsupportedVersionSessions.delete(sessionId)
    plan.generation = gen
    plan.jobs = new Set()
    plan.dispatchingTasks = new Set()
    plan.protectedPaths = new Set()
    plan.activeJobs = []
    plan.paused = false
    plan.blockedReason = null
    plan.goalId = null
    plan.completing = false
    plan.validatingStarting = false
    plan.inFlightReview = false
    plan.reviewStartedAt = null
    plan.phase = plan.phase === 'validating' ? 'executing' : plan.phase
    for (const task of plan.tasks ?? []) {
      if (task.status === 'in_progress') {
        task.status = 'pending'
        task.workerName = null
        task.startedAt = null
        task.finishedAt = null
      }
    }
    ensureRuntimeFields(plan, sessionId)
    plans.set(agent, plan)
    publishProjection(agent, plan)
    persist(agent, plan)
    return plan
  }

  // -------------------------------------------------------------------------
  // Module wiring
  // -------------------------------------------------------------------------

  const svc = {
    ctx,
    config,
    now,
    store,
    defaultMaxValidationRounds,
    defaultValidationBudgetScope,
    controllerDefaults: Object.freeze({
      maxValidationRounds: defaultMaxValidationRounds,
      validationBudgetScope: defaultValidationBudgetScope,
    }),
    plans,
    sessionGenerations,
    planningInFlight,
    clearedSessions,
    missingSessions,
    unsupportedVersionSessions,
    leases,
    rootIsLive,
    cwdOf,
    withPlanLock,
    getPlan,
    persist,
    safeConfigSnapshot,
    usable,
    isCurrentPlan,
    resolveWorktreeRoot,
    maybeRunLazyGc,
    artifactsFor,
    syncMissionArtifacts,
    publishProjection,
    ensureTeamsEnabled,
    syncTeamTaskOnStart,
    syncTeamTaskOnFinish,
    syncGoalStart,
    syncGoalDisarm,
    syncGoalResume,
    syncGoalOnApprove,
    syncGoalPause,
    syncGoalBlock,
    syncGoalComplete,
    syncGoalClear,
    onBudgetExhausted,
    requireGuardForReadonly,
    trackReadonlyChild,
    untrackReadonlyChild,
    armJobDeadline,
    finish,
    stopJob,
    enqueueLeadWake,
    prepareWorktreeLineage,
    readyTasksOf,
    dispatch,
    ensureWorktree,
    acquireLock,
    releaseLock,
    getProtectedPaths,
    resolveCurrentMissionHead,
    integrateTaskSet,
    forget,
    bumpSessionGeneration,
    adoptPlan,
    isClosed: () => closed,
  }

  const planReview = createPlanReview(svc)
  const workerRunner = createWorkerRunner(svc)
  const validatorRunner = createValidatorRunner(svc)
  const commands = createCommands(svc)

  const proposePlan = planReview.proposePlan
  const dispatchTasks = workerRunner.dispatchTasks
  const runValidator = validatorRunner.runValidator
  const handle = commands.handle

  return {
    handler: inv => handle(inv).catch(error => {
      ctx.logger?.warn?.(`Mission command error: ${error?.stack || error?.message || String(error)}`)
      return { kind: 'error', text: `Mission gặp lỗi: ${error?.message || 'kiểm tra cấu hình vai trò và dịch vụ.'}` }
    }),
    isMissionLead,
    checkToolGuard,
    markGuardInstalled,
    isGuardInstalled,
    renderPromptContext,
    proposePlan,
    dispatchTasks,
    integrateTasks,
    runValidator,
    addFixTasks,
    completeMission,
    onGoalChanged,
    onSubagentEnd,
    onAgentDisposed,
    getPlan,
    getMissionView: agent => (agent?.session?.id ? (latestViews.get(agent.session.id) ?? null) : null),
    controllerDefaults: Object.freeze({
      maxValidationRounds: defaultMaxValidationRounds,
      validationBudgetScope: defaultValidationBudgetScope,
    }),
    stateDir: store.stateDir,
    flushStore: sessionId => store.flush(sessionId),
    forget,
    dispose,
  }
}

// Locally imported names that are only needed by reference, kept explicit to
// avoid pulling the whole util module into hot paths.
