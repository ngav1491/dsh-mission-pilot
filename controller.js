// Mission controller core: per-root state, session persistence, job lifecycle,
// integration/lineage, completion/seal, and wiring of the extracted modules.
import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { dispatchRole } from './dispatch.js'
import {
  ACTIVATION_WAIT_TIMEOUT_MS,
  canSteerChild,
  createActivationBudget,
  disposeChildBounded,
  isActivationLimitError,
  isLiveRoot,
  loadHostSessionModule,
  probeHostModuleIdentity,
  publishHostProjectionRecord,
  safeRootOf,
  safeSteerChild,
  subscribeToolsChange,
  wrapForeignSafeGuard,
} from './host-adapter.js'
import {
  acquireWorktreeLock,
  buildGitEnv,
  cleanupMissionWorktrees,
  ensureTaskWorktree,
  inspectGitRepo,
  inspectUnmergedWorktrees,
  releaseWorktreeLock,
  summarizeWorktreeState,
  validateWorktree,
} from './worktree.js'
import {
  importHostModule,
  resolveAgentPresetScope,
  resolveDshInstallRoots,
  resolveHostModule,
  schemaAnchor,
} from './schema.js'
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
import * as contractMod from './contract.js'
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
import { createMissionArtifacts, readArtifact } from './artifacts.js'
import {
  DEFAULT_MAX_VALIDATION_ROUNDS,
  MAX_HISTORY_ENTRIES,
  MAX_PLAN_VERSIONS,
  MAX_RECENT_JOBS,
  MAX_TASK_RUN_HISTORY,
  createMissionStore,
  defaultStorageRoot,
  hydratePlan,
  serializePlan,
} from './state.js'
import * as guardMod from './guard.js'
import {
  PLAN_CRITIC_READ_BUDGET_TOOLS,
  checkGoalTool,
  checkMissionLeadTool,
  checkPlanCriticReadBudget,
  checkPlanningTool,
  checkReadonlyTool,
  checkRuntimeProtectedTool,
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
import {
  cancellableSleep,
  classifyTransientUpstreamError,
  computeTransientRetryDelayMs,
  createWorkerRunner,
  resolveTransientRetryConfig,
} from './worker-runner.js'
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
import {
  DEFAULT_MAX_ASSERTIONS,
  DEFAULT_MAX_DISPATCH_PROMPT_CHARS,
  DEFAULT_MAX_MILESTONES,
  DEFAULT_MAX_MISSION_TASKS,
  DEFAULT_MAX_PERSONA_CHARS,
  DEFAULT_MAX_PLAN_CRITIC_ROUNDS,
  DEFAULT_PLAN_CRITIC_MODE,
  DEFAULT_MAX_RESEARCH_AGENTS,
  DEFAULT_MAX_RESEARCH_SUMMARY_CHARS,
  DEFAULT_MAX_SKILL_CHARS,
  DEFAULT_MAX_WARM_RETRY_CONTEXT_CHARS,
  DEFAULT_MISSION_GOAL_MAX_ROUNDS,
  DEFAULT_PLAN_CRITIC_TIMEOUT_MS,
  DEFAULT_PLANNING_RESEARCH_TIMEOUT_MS,
  DEFAULT_PLAN_QUALITY_MIN_DESC_DEEP,
  DEFAULT_PLAN_QUALITY_MIN_DESC_STANDARD,
  DEFAULT_STALL_REPEAT_ERROR_STREAK,
  DEFAULT_STALL_THRESHOLD_IDLE_MS,
  DEFAULT_STALL_THRESHOLD_SHELL_MS,
  DEFAULT_STALL_THRESHOLD_TOOL_MS,
  DEFAULT_TRANSIENT_MAX_RETRIES,
  inspectConfig as inspectConfigLocal,
} from './models.js'
import {
  applyAgentIsolation,
  buildRoleAllowlist,
  computeCapabilitiesSummary,
  discoverCapabilitiesCatalog,
  expandToolAllowlist,
  isHardDeniedGroup,
  isHardDeniedTool,
  isSensitiveGroup,
  isSensitiveTool,
  isWriteOrMutatingTool,
  lookupAgencyExpert,
} from './capabilities.js'
import * as planCriticModule from './plan-critic.js'
import {
  runPlanningResearch as runCuratorPlanningResearch,
  searchCapabilitiesCatalog,
} from './curator.js'
import { syncRepoMirror } from './repo-mirror.js'
import {
  execFilePlatformOptions,
  executeFsInspect,
  getCachedEnvironmentDoctor,
  gitInstallHintFor,
  gitPlatformArgs,
  quickNeedsFsFallback,
  resolveGitBinary,
  runEnvironmentDoctor,
} from './platform.js'
import {
  canonicalizeWorkspaceRoot,
  createWorkspaceConfigStore,
  mergeWorkspaceConfig,
  workspaceDisplayName,
} from './workspace-config.js'
import { buildMissionPolicy } from './tools.js'

const GRANT_QUESTION_ID = 'mission-grant-sensitive'
const GRANT_APPROVE_LABEL = 'Cho phép mở rộng năng lực nhạy cảm'
const GRANT_DENY_LABEL = 'Từ chối mở rộng'

const ESCALATE_QUESTION_ID = 'mission-validation-escalation'
const SEAL_WITH_WARNING_LABEL = 'Chấp nhận & Đóng Mission (kèm cảnh báo)'
const EXTEND_VALIDATION_LABEL = 'Chạy thêm 1 vòng kiểm định'
const ABORT_MISSION_LABEL = 'Tạm dừng Mission (chờ xử lý thủ công)'
const DEFAULT_WAKE_BATCH_MS = 150
const MAX_SESSION_CACHE_ENTRIES = 500
const LAZY_GC_INTERVAL_MS = 12 * 60 * 60 * 1000
const MAX_GIT_INSPECT_BYTES = 32 * 1024
const MAX_RECENT_GUARD_DENIALS = 20
const MAX_CHILD_RECENT_TOOLS = 10
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/@~^+-]{0,199}$/
const VALID_GIT_INSPECT_OPS = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'worktree_list', 'changed_files',
])
const VALID_ESCALATION_REASON_CODES = new Set([
  'needs_scope',
  'needs_capability',
  'missing_dependency',
  'ambiguous_contract',
  'external_blocker',
])
const DEFAULT_STALL_WATCHDOG_INTERVAL_MS = 15_000
const DEFAULT_STALL_WARN_IDLE_MS = 90_000
const DEFAULT_STALL_WARN_SHELL_MS = 180_000
const DEFAULT_STALL_WARN_TOOL_MS = 60_000
const DEFAULT_REPEAT_ERROR_STALL_STREAK = 5
const SHELL_TOOL_NAMES = Object.freeze(new Set([
  'bash',
  'pwsh',
  'bash_persistent',
  'pwsh_persistent',
]))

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

const execFileAsync = promisify(execFile)

function projectCompactRoute(route) {
  if (!isPlainObject(route) || !route.provider || !route.model) return null
  return {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    ...(route.priority === undefined ? {} : { priority: route.priority }),
    ...(route.weight === undefined ? {} : { weight: route.weight }),
  }
}

function summarizeToolTarget(toolName, args) {
  if (!args || typeof args !== 'object') return null
  let raw = null
  if (toolName === 'mission_git_inspect') {
    raw = [args.op, args.target, args.path].filter(Boolean).join(' ')
  } else if (toolName === 'mission_fs_inspect') {
    raw = [args.op, args.path, args.pattern].filter(Boolean).join(' ')
  } else if (toolName === 'mission_inspect_artifact') {
    raw = [args.kind, args.name].filter(Boolean).join(':')
  } else if (toolName === 'grep') {
    raw = typeof args.pattern === 'string'
      ? (args.path ? `${args.pattern} (${args.path})` : args.pattern)
      : (typeof args.path === 'string' ? args.path : null)
  } else if (toolName === 'working_directory') {
    raw = typeof args.cd === 'string' && args.cd.trim() ? args.cd : '(cwd)'
  } else {
    for (const key of ['file_path', 'path', 'target_file', 'pattern', 'command', 'cmd', 'script', 'url', 'query', 'task_id', 'kind']) {
      if (typeof args[key] === 'string' && args[key].trim()) {
        raw = args[key]
        break
      }
    }
  }
  if (!raw) return null
  const singleLine = String(raw).replace(/\s+/gu, ' ').trim()
  return singleLine ? clipText(singleLine, 160) : null
}

/**
 * Resolve the `@deepseek-ai` dependency roots read-only Mission children may
 * inspect. `schemaAnchor` only proves where this plugin's own dependencies
 * live; when DSH runs from a profile (`<DSH_HOME>/profiles/<profile>`) that is
 * NOT the DSH installation, so locate the real `@deepseek-ai/dsh` package too.
 * Otherwise read-only Workers/Validators cannot read their own host install.
 */
export function resolveDshPackageDepRoots(opts) {
  const input = opts && typeof opts === 'object' ? opts : {}
  const includeDefaults = Object.hasOwn(input, 'includeDefaults')
    ? Boolean(input.includeDefaults)
    : (opts === undefined)
  return resolveDshInstallRoots({
    schemaAnchor,
    ...input,
    includeDefaults,
  })
}

const DSH_PACKAGE_DEP_ROOTS = Object.freeze(resolveDshPackageDepRoots())
const CRITIC_SOFT_READ_LIMIT = 12
const CRITIC_HARD_READ_LIMIT = 18

// The running Host's own `@deepseek-ai/dsh-session` copy is loaded lazily
// through `host-adapter.js` (`loadHostSessionModule`, anchor-first) at first
// projection publish — see `publishProjection` below (ADR-0009). Loading it
// eagerly at module scope blocked controller import whenever the host tree
// was unavailable (offline tests); the lazy path degrades to the
// session-method fallback instead.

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
    planningResearchTimeoutMs = undefined,
    planCriticTimeoutMs = undefined,
    planCritic = undefined,
    transientRetryOptions = undefined,
    stallWatchdogIntervalMs = undefined,
    stallWatchdogOptions = undefined,
    now = Date.now,
  } = {},
) {
  let closed = false
  const disposeCtrl = new AbortController()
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
  const explicitMaxValidationRounds = Number.isInteger(maxValidationRounds) && maxValidationRounds >= 1
    ? maxValidationRounds
    : null
  const defaultMaxValidationRounds = explicitMaxValidationRounds
    ?? configuredMaxRounds
    ?? DEFAULT_MAX_VALIDATION_ROUNDS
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
  const rawWatchdog = isPlainObject(stallWatchdogOptions) ? stallWatchdogOptions : {}
  const pickPosInt = (v, fallback, allowZero = false) => (
    Number.isSafeInteger(v) && (allowZero ? v >= 0 : v > 0) ? v : fallback
  )
  const explicitWatchdogKeys = {
    warnIdleMs: rawWatchdog.warnIdleMs !== undefined,
    thresholdIdleMs: rawWatchdog.thresholdIdleMs !== undefined,
    warnShellMs: rawWatchdog.warnShellMs !== undefined,
    thresholdShellMs: rawWatchdog.thresholdShellMs !== undefined,
    warnToolMs: rawWatchdog.warnToolMs !== undefined,
    thresholdToolMs: rawWatchdog.thresholdToolMs !== undefined,
    repeatErrorStreakThreshold: rawWatchdog.repeatErrorStreakThreshold !== undefined,
  }
  const watchdogCfg = (() => {
    const intervalSource = stallWatchdogIntervalMs !== undefined ? stallWatchdogIntervalMs : rawWatchdog.intervalMs
    return {
      intervalMs: pickPosInt(intervalSource, DEFAULT_STALL_WATCHDOG_INTERVAL_MS, true),
      warnIdleMs: pickPosInt(rawWatchdog.warnIdleMs, DEFAULT_STALL_WARN_IDLE_MS),
      thresholdIdleMs: pickPosInt(rawWatchdog.thresholdIdleMs, DEFAULT_STALL_THRESHOLD_IDLE_MS),
      warnShellMs: pickPosInt(rawWatchdog.warnShellMs, DEFAULT_STALL_WARN_SHELL_MS),
      thresholdShellMs: pickPosInt(rawWatchdog.thresholdShellMs, DEFAULT_STALL_THRESHOLD_SHELL_MS),
      warnToolMs: pickPosInt(rawWatchdog.warnToolMs, DEFAULT_STALL_WARN_TOOL_MS),
      thresholdToolMs: pickPosInt(rawWatchdog.thresholdToolMs, DEFAULT_STALL_THRESHOLD_TOOL_MS),
      repeatErrorStreakThreshold: pickPosInt(rawWatchdog.repeatErrorStreakThreshold, DEFAULT_REPEAT_ERROR_STALL_STREAK),
    }
  })()
  const resolvedStateDir = stateDir !== undefined
    ? stateDir
    : (typeof ctx?.effect === 'function' ? defaultStorageRoot(ctx) : null)
  const store = createMissionStore(resolvedStateDir, { logger: ctx?.logger, now })
  const workspaceConfigStore = createWorkspaceConfigStore(store.stateDir, { now, logger: ctx?.logger })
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
  // Mission-side activation budget (F-01): ceiling <= host pool (8) with
  // headroom reserved for validators/planning; every spawn through
  // `dispatchWithBudget` acquires a slot and turns host
  // ACTIVATION_LIMIT_REACHED into bounded backpressure.
  const activationBudget = createActivationBudget({ now })
  const activationBudgetTokensByRunId = new Map() // runId -> budget token
  async function dispatchWithBudget(ctxArg, invocation, spec) {
    const budget = (spec && typeof spec === 'object' && spec.activationBudget)
      ? spec
      : { ...(spec ?? {}), activationBudget, activationWaitTimeoutMs: ACTIVATION_WAIT_TIMEOUT_MS }
    try {
      return await dispatch(ctxArg, invocation, budget)
    } catch (error) {
      if (isActivationLimitError(error)) {
        ctx.logger?.warn?.(
          `Mission: host activation pool đã đầy (ACTIVATION_LIMIT_REACHED) khi khởi chạy ${(spec?.label ?? spec?.role ?? 'child')}; `
          + 'spawn sẽ được thử lại ở lần dispatch tiếp theo sau backpressure.',
        )
      }
      throw error
    }
  }
  const clearedSessions = new Set()
  const missingSessions = new Set() // Negative cache ONLY for status === 'missing'.
  const unsupportedVersionSessions = new Set() // Refuses overwrite when newer schema on disk.
  const leases = new Map() // Exclusive worktree path -> running job.
  const draining = new Set()
  const missionChildren = new Map() // runId -> unified child tracking + live telemetry entry
  const missionSessionSpillIds = new Map() // rootSessionId -> Set<string> of Mission-tree session/child IDs
  const recentChildErrorsByChildId = new Map() // childId -> latest agent/error payload (RAM-only)
  const activeInStepRetriesBySession = new Map() // sessionId -> Set<AbortController>
  const recentGuardDenialsBySession = new Map() // sessionId -> bounded last 20 guard denials
  const denialStreaksByKey = new Map() // agentKey -> { key, count }
  const denialStreaksByRef = new WeakMap() // fallback for anonymous agent mocks
  let guardInstalled = false
  const pendingWakes = new Map() // agent -> { events: [], timer }
  const latestViews = new Map() // sessionId -> MissionWireView | null
  const leadIsolationDisposers = new Map() // agent -> () => void
  const rehydratingIsolation = new WeakSet() // agent -> async recovery in flight
  const pendingChildIsolations = new Map() // childId -> isolation profile
  const childIsolationDisposers = new Map() // childId -> () => void
  const childWrapUpNotices = new Map() // childId -> required non-inbox wrap-up notice
  const liveChildAgentsById = new Map() // childId -> live childAgent ref (RAM-only, cleared on finish/dispose)
  const pendingChildEscalations = new Map() // childId -> structured Worker escalation payload (RAM-only)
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

  // Throw-proof `rootOf` (F-05/F-12, ADR-0009): the real host throws
  // UNAUTHORIZED for foreign/unattached agents; `isLiveRoot` in
  // `host-adapter.js` treats a throw as "not the live root", never a crash
  // for every session sharing this global guard.
  const rootIsLive = agent => !closed && isLiveRoot(ctx.get('subagents'), ctx.get('agents'), agent)
  const cwdOf = agent => ctx.get('workingDirectory')?.get(agent.session)

  const getSessionGeneration = sessionId => sessionGenerations.get(sessionId) ?? 0
  const bumpSessionGeneration = sessionId => {
    const next = getSessionGeneration(sessionId) + 1
    sessionGenerations.set(sessionId, next)
    return next
  }

  let invalidGlobalConfigWarned = false

  function globalConfigSnapshot() {
    try {
      return inspectConfigLocal(config)
    } catch (error) {
      if (!invalidGlobalConfigWarned) {
        invalidGlobalConfigWarned = true
        ctx.logger?.warn?.(
          `Mission: cấu hình Global không hợp lệ (${error?.message || String(error)}); thử giữ nguyên các trường hợp lệ còn lại.`,
        )
      }
      if (config && typeof config === 'object' && config.planningMcpGroups !== undefined) {
        try {
          return inspectConfigLocal({ ...config, planningMcpGroups: [] })
        } catch {
          // fall through to hardcoded safe defaults
        }
      }
      return {
        lead: {},
        worker: {},
        validator: {},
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
        planCritic: {},
        scrutinyValidator: {},
        userTestingValidator: {},
        maxValidationRounds: defaultMaxValidationRounds,
        validationBudgetScope: defaultValidationBudgetScope,
        enforceSessionModelPolicy: false,
        toolIsolation: 'strict',
        leadAutoApproveSensitive: false,
        capabilityCurator: 'auto',
        repoMirrorMode: 'on-approve',
        repoMirrorMaxKeep: 10,
        fsInspectFallback: 'auto',
        planningDepth: 'auto',
        planCriticMode: DEFAULT_PLAN_CRITIC_MODE,
        maxPlanCriticRounds: DEFAULT_MAX_PLAN_CRITIC_ROUNDS,
        planningMcpGroups: [],
        planCriticTimeoutMs: DEFAULT_PLAN_CRITIC_TIMEOUT_MS,
        planningResearchTimeoutMs: DEFAULT_PLANNING_RESEARCH_TIMEOUT_MS,
        stallAutoAbortMs: 0,
        stallThresholdIdleMs: DEFAULT_STALL_THRESHOLD_IDLE_MS,
        stallThresholdShellMs: DEFAULT_STALL_THRESHOLD_SHELL_MS,
        stallThresholdToolMs: DEFAULT_STALL_THRESHOLD_TOOL_MS,
        stallRepeatErrorStreak: DEFAULT_STALL_REPEAT_ERROR_STREAK,
        transientMaxRetries: DEFAULT_TRANSIENT_MAX_RETRIES,
        maxMissionTasks: DEFAULT_MAX_MISSION_TASKS,
        maxMilestones: DEFAULT_MAX_MILESTONES,
        maxAssertions: DEFAULT_MAX_ASSERTIONS,
        planQualityMinDescStandard: DEFAULT_PLAN_QUALITY_MIN_DESC_STANDARD,
        planQualityMinDescDeep: DEFAULT_PLAN_QUALITY_MIN_DESC_DEEP,
        maxResearchAgents: DEFAULT_MAX_RESEARCH_AGENTS,
        maxResearchSummaryChars: DEFAULT_MAX_RESEARCH_SUMMARY_CHARS,
        maxPersonaChars: DEFAULT_MAX_PERSONA_CHARS,
        maxSkillChars: DEFAULT_MAX_SKILL_CHARS,
        maxDispatchPromptChars: DEFAULT_MAX_DISPATCH_PROMPT_CHARS,
        maxWarmRetryContextChars: DEFAULT_MAX_WARM_RETRY_CONTEXT_CHARS,
        missionGoalMaxRounds: DEFAULT_MISSION_GOAL_MAX_ROUNDS,
      }
    }
  }

  function currentWatchdogCfg() {
    const g = globalConfigSnapshot()
    const pick = (explicitFlag, explicitVal, snapVal, fallback) => (
      explicitFlag
        ? explicitVal
        : (Number.isSafeInteger(snapVal) && snapVal > 0 ? snapVal : fallback)
    )
    const thresholdIdleMs = pick(explicitWatchdogKeys.thresholdIdleMs, watchdogCfg.thresholdIdleMs, g?.stallThresholdIdleMs, watchdogCfg.thresholdIdleMs)
    const thresholdShellMs = pick(explicitWatchdogKeys.thresholdShellMs, watchdogCfg.thresholdShellMs, g?.stallThresholdShellMs, watchdogCfg.thresholdShellMs)
    const thresholdToolMs = pick(explicitWatchdogKeys.thresholdToolMs, watchdogCfg.thresholdToolMs, g?.stallThresholdToolMs, watchdogCfg.thresholdToolMs)
    const repeatErrorStreakThreshold = pick(explicitWatchdogKeys.repeatErrorStreakThreshold, watchdogCfg.repeatErrorStreakThreshold, g?.stallRepeatErrorStreak, watchdogCfg.repeatErrorStreakThreshold)
    return {
      intervalMs: watchdogCfg.intervalMs,
      thresholdIdleMs,
      warnIdleMs: explicitWatchdogKeys.warnIdleMs ? watchdogCfg.warnIdleMs : Math.max(1_000, Math.floor(thresholdIdleMs / 2)),
      thresholdShellMs,
      warnShellMs: explicitWatchdogKeys.warnShellMs ? watchdogCfg.warnShellMs : Math.max(1_000, Math.floor(thresholdShellMs / 2)),
      thresholdToolMs,
      warnToolMs: explicitWatchdogKeys.warnToolMs ? watchdogCfg.warnToolMs : Math.max(1_000, Math.floor(thresholdToolMs / 2)),
      repeatErrorStreakThreshold,
    }
  }

  function resolveStallAutoAbortMs() {
    // Global-only opt-in setting (ADR-0007): never overridden per workspace.
    const snapVal = globalConfigSnapshot()?.stallAutoAbortMs
    if (Number.isSafeInteger(snapVal) && snapVal >= 60_000) return snapVal
    if (snapVal === 0) return 0
    const rawVal = config?.stallAutoAbortMs
    if (Number.isSafeInteger(rawVal) && rawVal >= 60_000) return rawVal
    return 0
  }

  function resolveCwdForTarget(agentOrCwd) {
    if (typeof agentOrCwd === 'string' && agentOrCwd.trim()) {
      return agentOrCwd.trim()
    }
    if (!agentOrCwd || typeof agentOrCwd !== 'object') return null
    const tracked = findMissionChild(agentOrCwd)
    if (tracked) {
      const childPlan = findPlanForTrackedChild(tracked)
      const rootFromSession = resolveRootCwdForSession(tracked.sessionId, childPlan)
      if (rootFromSession) return rootFromSession
      const rootFromHost = resolveSessionWorkspaceRootSync(tracked.sessionId)
      if (rootFromHost) return rootFromHost
      if (typeof tracked.cwd === 'string' && tracked.cwd.trim()) return tracked.cwd.trim()
    }
    const direct = cwdOf(agentOrCwd)
    if (typeof direct === 'string' && direct.trim()) return direct.trim()
    const sid = agentOrCwd.session?.id ?? null
    if (sid) return resolveRootCwdForSession(sid)
    return null
  }

  function getWorkspaceProfileFor(agentOrCwd) {
    const cwd = resolveCwdForTarget(agentOrCwd)
    if (!cwd) return null
    return workspaceConfigStore.getProfile(cwd)
  }

  function safeConfigSnapshot(agentOrCwd = null) {
    const base = globalConfigSnapshot()
    if (!agentOrCwd) return base
    const cwd = resolveCwdForTarget(agentOrCwd)
    if (!cwd) return base
    const profile = workspaceConfigStore.getProfile(cwd)
    if (!profile.hasWorkspaceProfile) return base
    try {
      return mergeWorkspaceConfig(base, profile.overrides)
    } catch {
      return base
    }
  }

  // Single unwrapped config path (F-02): workspace overrides merge ONLY over
  // the unwrapped `safeConfigSnapshot` result. The previous raw-merge over
  // `config` leaked volatile refs (`.volatile()` getters) to every consumer
  // that read `effectiveConfigFor`, re-introducing the 0.5.1 "settings come
  // alive / silently broken" class of bugs whenever one unwrap was missed.
  function effectiveConfigFor(agentOrCwd = null) {
    return safeConfigSnapshot(agentOrCwd)
  }

  function isFsInspectActiveFor(agentOrCwd = null) {
    const cfg = safeConfigSnapshot(agentOrCwd)
    if (cfg.fsInspectFallback === 'off') return false
    if (cfg.fsInspectFallback === 'always') return true
    const cwd = resolveCwdForTarget(agentOrCwd) || ''
    const targetAgent = agentOrCwd && typeof agentOrCwd === 'object' && agentOrCwd.session
      ? agentOrCwd
      : null
    return quickNeedsFsFallback(ctx, {
      cwd,
      agent: targetAgent,
      resolvePresetScope: resolveAgentPresetScope,
    })
  }

  function shouldAdmitFsInspect(agent) {
    if (!agent) return false
    const isLead = isMissionLead(agent)
    const isChild = !isLead && Boolean(findMissionChild(agent))
    if (!isLead && !isChild) return false
    return isFsInspectActiveFor(agent)
  }

  function isGitReadyForAgent(agent) {
    if (!agent) return true
    if (isMissionLead(agent)) {
      const plan = getPlan(agent)
      if (typeof plan?.repoFingerprint?.gitState === 'string') {
        return plan.repoFingerprint.gitState === 'ready'
      }
      const cached = getCachedEnvironmentDoctor({ cwd: cwdOf(agent) || '' })
      if (cached?.gitState) return cached.gitState === 'ready'
      return true
    }
    const tracked = findMissionChild(agent)
    if (tracked && typeof tracked.isGitReady === 'boolean') return tracked.isGitReady
    const childPlan = findPlanForTrackedChild(tracked)
    if (childPlan?.integration?.worktreePath) return true
    if (typeof childPlan?.repoFingerprint?.gitState === 'string') {
      return childPlan.repoFingerprint.gitState === 'ready'
    }
    return true
  }

  function renderMissionPolicy(agent) {
    const plan = getPlan(agent)
    const cfg = safeConfigSnapshot(agent)
    const cwd = cwdOf(agent) || ''
    const cachedDoctor = getCachedEnvironmentDoctor({ cwd })
    const gitState = plan?.repoFingerprint?.gitState ?? cachedDoctor?.gitState ?? 'ready'
    const shellTool = cachedDoctor?.shellTool ?? (process.platform === 'win32' ? 'pwsh' : 'bash')
    const fsFallbackActive = isFsInspectActiveFor(agent)
    const planningDepth = plan?.deepPlanning || cfg.planningDepth === 'deep' ? 'deep' : 'auto'
    const hasUserQuestions = typeof ctx.get('userQuestions')?.ask === 'function'
    return buildMissionPolicy({
      phase: plan?.phase ?? null,
      platform: process.platform,
      shellTool,
      gitState,
      fsFallbackActive,
      planningDepth,
      hasUserQuestions,
    })
  }

  function disposeLeadIsolation(agent) {
    if (!agent) return
    const dispose = leadIsolationDisposers.get(agent)
    if (dispose) {
      leadIsolationDisposers.delete(agent)
      try { dispose() } catch { /* ignore late disposal */ }
    }
  }

  async function applyLeadIsolation(agent, plan, role = 'lead_planning') {
    if (!agent) return
    // Always lift any prior restriction before re-applying (DSH tools.restrict calls intersect).
    disposeLeadIsolation(agent)
    const cfg = safeConfigSnapshot(agent)
    if (cfg.toolIsolation !== 'strict') return
    const rootCwd = cwdOf(agent)
    const catalog = await discoverCapabilitiesCatalog(ctx, rootCwd, undefined, { scope: agent }).catch(() => null)
    const allowTools = buildRoleAllowlist(role, {
      plan,
      catalog,
      isGitReady: isGitReadyForAgent(agent),
      fsInspectActive: isFsInspectActiveFor(agent),
      planningMcpGroups: cfg.planningMcpGroups,
    })
    const dispose = await applyAgentIsolation(agent, {
      toolIsolation: cfg.toolIsolation,
      allowTools,
      filterPromptSections: true,
      suppressRuntimeContext: false,
      skills: [],
      personaSlug: null,
    }, { ctx, cwd: rootCwd, logger: ctx?.logger })
    if (closed || !rootIsLive(agent)) {
      try { dispose?.() } catch { /* ignore late disposal */ }
      return
    }
    leadIsolationDisposers.set(agent, dispose)
  }

  function registerPendingChildIsolation(childId, profile) {
    if (typeof childId !== 'string' || !childId || !profile) return
    pendingChildIsolations.set(childId, profile)
  }

  function clearPendingChildIsolation(childId) {
    if (typeof childId !== 'string' || !childId) return
    pendingChildIsolations.delete(childId)
  }

  function disposeChildIsolation(childId) {
    if (typeof childId !== 'string' || !childId) return
    pendingChildIsolations.delete(childId)
    pendingChildEscalations.delete(childId)
    recentChildErrorsByChildId.delete(childId)
    childWrapUpNotices.delete(childId)
    liveChildAgentsById.delete(childId)
    const dispose = childIsolationDisposers.get(childId)
    if (dispose) {
      childIsolationDisposers.delete(childId)
      try { dispose() } catch { /* ignore late disposal */ }
    }
  }

  function recordMissionSpillId(rootSessionId, id) {
    if (typeof rootSessionId !== 'string' || !rootSessionId.trim()) return
    if (typeof id !== 'string' || !id.trim()) return
    let set = missionSessionSpillIds.get(rootSessionId)
    if (!set) {
      if (missionSessionSpillIds.size >= MAX_SESSION_CACHE_ENTRIES) {
        const oldest = missionSessionSpillIds.keys().next().value
        if (oldest !== undefined) missionSessionSpillIds.delete(oldest)
      }
      set = new Set()
      missionSessionSpillIds.set(rootSessionId, set)
    }
    boundedAdd(set, id.trim(), 256)
  }

  function abortInStepRetries(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return
    const set = activeInStepRetriesBySession.get(sessionId)
    if (!set) return
    activeInStepRetriesBySession.delete(sessionId)
    for (const ctrl of [...set]) {
      try { ctrl.abort() } catch { /* ignore */ }
    }
  }

  function findLiveJobByChildId(childId) {
    if (!childId) return null
    for (const plan of plans.values()) {
      for (const job of plan.jobs ?? []) {
        if (job.childId === childId) return { plan, job }
      }
    }
    return null
  }

  function getTrackedChildError(runId, childId = null) {
    const entry = runId ? missionChildren.get(runId) : null
    if (entry?.lastAgentError) return entry.lastAgentError
    const cid = childId ?? entry?.childId ?? null
    if (cid && recentChildErrorsByChildId.has(cid)) return recentChildErrorsByChildId.get(cid)
    return null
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
    if (closed || !entry) return true
    const ownerPlan = findPlanForTrackedChild(entry)
    const liveJob = ownerPlan
      ? [...(ownerPlan.jobs ?? [])].find(j => j.runId === entry.runId) ?? null
      : null
    const effectiveState = liveJob?.state ?? entry.state ?? 'running'
    if (effectiveState !== 'running') return true
    if (liveJob && (liveJob.finished || liveJob.terminalSettled || liveJob.stopping !== null || liveJob.timedOut)) {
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
    if (closed) {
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

      entry.stallState = nextState
      entry.stallReason = nextReason
      if (!entry.stalledAt) entry.stalledAt = ts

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
    if (closed || stallWatchdogTimer !== null || missionChildren.size === 0 || watchdogCfg.intervalMs <= 0) return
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
          if (closed || reqPayload?.signal?.aborted) return upstream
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
            [reqPayload?.signal, live?.job?.ctrl?.signal, retryCtrl.signal, disposeCtrl.signal].filter(Boolean),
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
          if (!slept || closed || fusedSignal.aborted || activePlan.paused || activePlan.phase === 'completed') {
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

  /**
   * Recover isolation for a resumed Mission child (F-05): a child reopened
   * from the subagent chat (`source === 'resume'` or a historical Mission
   * child with no pending isolation entry) must never run unrestricted.
   * Rebuilds the profile from the persisted plan/task role and re-applies
   * `tools.restrict` fail-closed for worker/validator/research/critic roles.
   * Returns true when a resumed profile was recovered and is being applied.
   */
  function recoverResumedChildProfile(childAgent, childId, payload) {
    const source = payload?.source ?? childAgent?.source ?? childAgent?.session?.source ?? null
    const tracked = [...missionChildren.values()].find(e => e.childId === childId) ?? null
    let ownerPlan = tracked ? findPlanForTrackedChild(tracked) : undefined
    let ownerAgent = null
    if (!ownerPlan) {
      for (const [rootAgent, candidate] of plans.entries()) {
        const rootId = rootAgent?.session?.id
        if (rootId && tracked?.sessionId && rootId === tracked.sessionId) {
          ownerPlan = candidate
          ownerAgent = rootAgent
          break
        }
        if (candidate && [...(candidate.jobs ?? [])].some(j => j.childId === childId)) {
          ownerPlan = candidate
          ownerAgent = rootAgent
          break
        }
        if (candidate?.tasks?.some(t => t.childId === childId)) {
          ownerPlan = candidate
          ownerAgent = rootAgent
          break
        }
        const historyIds = new Set()
        for (const t of candidate?.tasks ?? []) {
          if (t.childId) historyIds.add(t.childId)
          for (const run of t.runHistory ?? []) {
            if (run?.childId) historyIds.add(run.childId)
          }
        }
        for (const recent of candidate?.recentJobs ?? []) {
          if (recent?.childId) historyIds.add(recent.childId)
        }
        if (historyIds.has(childId)) {
          ownerPlan = candidate
          ownerAgent = rootAgent
          break
        }
      }
    }
    if (!ownerPlan && !tracked) return null
    const isResume = source === 'resume'
    if (!isResume && !tracked && !ownerPlan) return null
    // Only recover when this really is a Mission child (tracked, in a live
    // job, or in persisted history) — foreign agents stay untouched.
    const inLiveJob = ownerPlan
      ? [...(ownerPlan.jobs ?? [])].some(j => j.childId === childId)
      : false
    const inTaskHistory = ownerPlan
      ? (ownerPlan.tasks ?? []).some(t => t.childId === childId
        || (t.runHistory ?? []).some(r => r?.childId === childId))
      : false
    if (!tracked && !inLiveJob && !inTaskHistory) return null

    const task = ownerPlan?.tasks?.find(t => t.childId === childId) ?? null
    let role = tracked?.role ?? null
    if (!role && tracked?.validatorKind) role = 'validator'
    if (!role && task) role = 'worker'
    if (!role) role = 'worker'
    const mode = tracked?.mode ?? task?.mode ?? null
    const profileRole = role === 'validator'
      ? (tracked?.validatorKind === 'user_testing' ? 'validator_user_testing' : 'validator_scrutiny')
      : role === 'planning_critic'
        ? 'planning_critic'
        : role === 'research'
          ? 'research'
          : (mode === 'readonly' ? 'worker_readonly' : 'worker_worktree')
    const rootAgentForPlan = ownerAgent ?? [...plans.entries()].find(([, c]) => c === ownerPlan)?.[0] ?? null
    const cwd = tracked?.cwd
      ?? tracked?.worktreeTop
      ?? task?.worktree
      ?? (ownerAgent ? cwdOf(ownerAgent) : null)
      ?? (rootAgentForPlan ? cwdOf(rootAgentForPlan) : null)
      ?? undefined
    return {
      role: profileRole,
      plan: ownerPlan ?? null,
      task,
      isGitReady: tracked?.isGitReady ?? true,
      fsInspectActive: Boolean(tracked?.fsInspectActive ?? false),
      toolIsolation: 'strict',
      allowShell: tracked?.validatorKind === 'user_testing',
      skills: [],
      personaSlug: tracked?.personaSlug ?? task?.personaSlug ?? null,
      cwd,
      suppressRuntimeContext: true,
      filterPromptSections: true,
      resumed: true,
    }
  }

  async function onAgentCreated(payload) {
    const childAgent = payload?.agent ?? payload
    const childId = childAgent?.id ?? childAgent?.session?.id ?? null
    if (!childId) return
    let profile = pendingChildIsolations.get(childId)
    let recoveredResumed = false
    if (!profile) {
      // Resumed-child isolation recovery (F-05): never leave a reopened
      // Mission child unrestricted.
      profile = recoverResumedChildProfile(childAgent, childId, payload)
      if (!profile) return
      recoveredResumed = true
    } else {
      pendingChildIsolations.delete(childId)
    }
    if (recoveredResumed) {
      // Fail-closed tracking (F-05.3): the recovered profile alone is not
      // enough — `checkToolGuard` only contains TRACKED children
      // (`findMissionChild` scans the RAM map), so a resumed child with
      // no live job would run guard-uncovered. Register a resumed-child
      // tracking entry (deterministic runId) BEFORE applying isolation so
      // tools.restrict AND the monotonic guard both cover it. Foreign
      // agents never reach here (`recoverResumedChildProfile` returns
      // null for them).
      const alreadyTracked = [...missionChildren.values()].some(e => e.childId === childId)
      if (!alreadyTracked) {
        const resumedTask = profile.task ?? null
        const resumedRole = profile.role === 'validator_scrutiny' || profile.role === 'validator_user_testing'
          ? 'validator'
          : profile.role === 'planning_critic'
            ? 'planning_critic'
            : profile.role === 'research'
              ? 'research'
              : 'worker'
        trackMissionChild({
          runId: `resume:${childId}`,
          childId,
          sessionId: profile.plan
            ? ([...plans.entries()].find(([, c]) => c === profile.plan)?.[0]?.session?.id ?? null)
            : null,
          name: childAgent?.name ?? null,
          role: resumedRole,
          mode: resumedTask?.mode ?? (profile.role === 'worker_readonly' ? 'readonly' : null),
          validatorKind: profile.role === 'validator_user_testing' ? 'user_testing' : profile.role === 'validator_scrutiny' ? 'scrutiny' : null,
          taskId: resumedTask?.id ?? null,
          milestoneId: resumedTask?.milestoneId ?? null,
          cwd: typeof profile.cwd === 'string' ? profile.cwd : null,
          personaSlug: profile.personaSlug ?? resumedTask?.personaSlug ?? null,
          hasOutputSchema: resumedRole === 'validator' || resumedRole === 'planning_critic',
          state: 'running',
        }, profile.plan ?? null)
        liveChildAgentsById.set(childId, childAgent)
      }
    }
    // Defensively record the child's canonical session IDs (including
    // `session.header.id` hashed by `@deepseek-ai/dsh-spill-policy`) into the
    // owning Mission's spill-ID set before Turn 1 executes.
    const trackedForSpill = [...missionChildren.values()].find(e => e.childId === childId) ?? null
    let rootSpillSessionId = trackedForSpill?.sessionId ?? null
    if (!rootSpillSessionId && profile.plan) {
      for (const [rootAgent, candidate] of plans.entries()) {
        if (candidate === profile.plan) {
          rootSpillSessionId = rootAgent?.session?.id ?? null
          break
        }
      }
    }
    if (rootSpillSessionId) {
      recordMissionSpillId(rootSpillSessionId, childId)
      recordMissionSpillId(rootSpillSessionId, childAgent?.session?.id)
      recordMissionSpillId(rootSpillSessionId, childAgent?.session?.header?.id)
    }
    const disposeResilience = attachChildResilienceHooks(childAgent, childId)
    childIsolationDisposers.set(childId, disposeResilience)
    try {
      let effectiveProfile = profile
      if (profile.role === 'planning_critic') {
        requireGuardForReadonly('Plan critic subagent')
        effectiveProfile = {
          ...profile,
          allowMnemon: profile.allowMnemon ?? true,
          allowMcp: false,
          filterPromptSections: true,
          suppressRuntimeContext: true,
          skills: [],
          personaSlug: null,
        }
      }
      if (!Array.isArray(effectiveProfile.allowTools) && typeof effectiveProfile.role === 'string') {
        const catalog = await discoverCapabilitiesCatalog(ctx, effectiveProfile.cwd, undefined, { scope: childAgent }).catch(() => null)
        const allowTools = buildRoleAllowlist(effectiveProfile.role, {
          plan: effectiveProfile.plan ?? null,
          task: effectiveProfile.task ?? null,
          catalog,
          isGitReady: effectiveProfile.isGitReady ?? true,
          fsInspectActive: effectiveProfile.fsInspectActive ?? false,
          allowShell: effectiveProfile.allowShell,
        })
        effectiveProfile = { ...effectiveProfile, allowTools }
      }
      if (effectiveProfile.role === 'worker_readonly') {
        const trackedWorker = [...missionChildren.values()].find(e => e.childId === childId) ?? null
        if (trackedWorker && trackedWorker.role === 'worker') {
          const extras = new Set(Array.isArray(trackedWorker.extraAllowedTools) ? trackedWorker.extraAllowedTools : [])
          extras.add('mission_worker_escalate')
          trackedWorker.extraAllowedTools = [...extras]
        }
      }
      const disposeIso = await applyAgentIsolation(childAgent, effectiveProfile, {
        ctx,
        cwd: effectiveProfile.cwd,
        logger: ctx?.logger,
      })
      let disposeWrapUpCtx = null
      const childSystemPrompt = childAgent?.ctx?.systemPrompt ?? childAgent?.ctx?.get?.('systemPrompt')
      if (effectiveProfile.role === 'planning_critic' && typeof childSystemPrompt?.context === 'function') {
        try {
          disposeWrapUpCtx = childSystemPrompt.context({
            name: 'mission:wrapup-notice',
            order: 660,
            required: true,
            text: () => childWrapUpNotices.get(childId) || '',
          })
        } catch {
          disposeWrapUpCtx = null
        }
      }
      if (closed || !childIsolationDisposers.has(childId)) {
        try { disposeWrapUpCtx?.() } catch { /* ignore */ }
        try { disposeIso?.() } catch { /* ignore */ }
        try { disposeResilience() } catch { /* ignore */ }
        return
      }
      childIsolationDisposers.set(childId, () => {
        try { disposeWrapUpCtx?.() } catch { /* ignore */ }
        try { disposeIso?.() } catch { /* ignore */ }
        try { disposeResilience() } catch { /* ignore */ }
      })
    } catch (error) {
      if (closed || !childIsolationDisposers.has(childId)) {
        try { disposeResilience() } catch { /* ignore */ }
      } else {
        childIsolationDisposers.set(childId, disposeResilience)
      }
      ctx.logger?.warn?.(`Mission: không áp dụng được isolation cho child "${childId}": ${error?.message || String(error)}`)
    }
  }

  async function syncRepoMirrorForPlan(agent, plan) {
    if (!agent || !plan) return null
    const cfg = safeConfigSnapshot(agent)
    const repoRoot = cwdOf(agent)
    const artifactsDir = plan.artifactsDir ?? artifactsFor(agent?.session?.id)?.dir ?? null
    const res = await syncRepoMirror({
      repoRoot,
      plan,
      artifactsDir,
      mode: cfg.repoMirrorMode,
      maxKeep: cfg.repoMirrorMaxKeep,
      now,
      logger: ctx?.logger,
    })
    if (res.synced || res.error || cfg.repoMirrorMode === 'off') {
      plan.repoMirror = res.state
      if (isCurrentPlan(agent, plan)) {
        persist(agent, plan)
      }
    }
    return res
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
    if (!(plan.queuedWakeIds instanceof Set)) plan.queuedWakeIds = new Set()
    if (!(plan.queuedWakeEvents instanceof Map)) plan.queuedWakeEvents = new Map()
    if (!Array.isArray(plan.activeJobs)) plan.activeJobs = []
    if (!Array.isArray(plan.recentJobs)) plan.recentJobs = []
    if (!Array.isArray(plan.keptWorktrees)) plan.keptWorktrees = []
    if (!Array.isArray(plan.history)) plan.history = []
    if (!Array.isArray(plan.planVersions)) plan.planVersions = []
    if (plan.approvedRoutingSnapshot === undefined) plan.approvedRoutingSnapshot = null
    if (!isPlainObject(plan.worktrees)) plan.worktrees = {}
    if (!isPlainObject(plan.poolDegraded)) plan.poolDegraded = {}
    if (!Number.isInteger(plan.roundsUsed)) plan.roundsUsed = Number.isInteger(plan.validationAttempts) ? plan.validationAttempts : 0
    if (!Number.isInteger(plan.attemptsRun)) plan.attemptsRun = Number.isInteger(plan.validationAttempts) ? plan.validationAttempts : 0
    if (!Number.isInteger(plan.validationAttempts)) plan.validationAttempts = plan.roundsUsed
    if (plan.generation === undefined) plan.generation = getSessionGeneration(sessionId)
    if (plan.inFlightReview === undefined) plan.inFlightReview = false
    if (plan.inFlightCritic === undefined) plan.inFlightCritic = false
    if (plan.criticStartedAt === undefined) plan.criticStartedAt = null
    if (plan.planningState === undefined) plan.planningState = plan.phase === 'planning' ? 'drafting' : null
    if (plan.planningBlockedReason === undefined) plan.planningBlockedReason = null
    if (plan.planningDiagnostics === undefined) plan.planningDiagnostics = null
    if (plan.pendingReview === undefined) plan.pendingReview = null
    if (plan.pendingAskInFlight === undefined) plan.pendingAskInFlight = false
    if (plan.clarifications === undefined) plan.clarifications = null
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
    if (plan.grantPromptInFlight === undefined) plan.grantPromptInFlight = false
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
    if (!Array.isArray(plan.designOptions)) plan.designOptions = []
    if (!Array.isArray(plan.risks)) plan.risks = []
    if (plan.capabilities === undefined) plan.capabilities = null
    if (!Array.isArray(plan.capabilityGrants)) plan.capabilityGrants = []
    if (plan.repoMirror === undefined) plan.repoMirror = null
    // Backward compatibility: pre-Wave-C snapshots have tasks but no milestones.
    if (plan.milestones.length === 0 && plan.tasks.length > 0) {
      plan.milestones = [{ id: DEFAULT_MILESTONE_ID, title: 'Default Milestone', description: '', order: 0, status: 'active' }]
    }
    for (const task of plan.tasks) {
      if (!task.milestoneId) task.milestoneId = DEFAULT_MILESTONE_ID
      if (!Array.isArray(task.assertionIds)) task.assertionIds = []
      if (!task.origin) task.origin = 'plan'
      if (!Array.isArray(task.fixForAssertions)) task.fixForAssertions = []
      if (task.childId === undefined) task.childId = null
      if (task.lastError === undefined) task.lastError = null
      if (!Array.isArray(task.runHistory)) task.runHistory = []
      if (!Array.isArray(task.supersedesTaskIds)) task.supersedesTaskIds = []
      if (task.supersededBy === undefined) task.supersededBy = null
      if (task.personaSlug === undefined) task.personaSlug = null
      if (task.personaName === undefined) task.personaName = null
      if (task.personaEmoji === undefined) task.personaEmoji = null
      if (!Array.isArray(task.skills)) task.skills = []
      if (!Array.isArray(task.toolGroups)) task.toolGroups = []
      if (task.blockInfo === undefined) task.blockInfo = null
      if (!Array.isArray(task.scopeExpansions)) task.scopeExpansions = []
    }
    if (plan.milestones.length > 0) syncMilestoneStatuses(plan)
    return plan
  }

  function viewFor(plan, agent = null) {
    if (!plan) return null
    return buildMissionWireView(plan, {
      maxWorkers: safeConfigSnapshot(agent).maxWorkers,
      maxValidationRounds: plan.maxValidationRounds ?? defaultMaxValidationRounds,
      keptWorktreesCount: store.listKeptWorktrees().length,
      now,
    })
  }

  let sessionHostModule = null
  let sessionHostLoadStarted = false
  function publishProjection(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId) return
    const view = plan ? viewFor(plan, agent) : null
    latestViews.set(sessionId, view)
    // Host-anchored publishing (ADR-0009, T-10 root cause): the Host
    // `appendPluginRecord` dispatches on a module-private `#appendRecord`,
    // so a second plugin-local `dsh-session` copy rejects every real
    // Session. `publishHostProjectionRecord` tries the anchored copy
    // directly (never gated on `instanceof`) and falls back to the
    // session-method path for mocks. The anchored module loads lazily on
    // first publish so controller import never blocks on the host tree.
    if (!sessionHostLoadStarted) {
      sessionHostLoadStarted = true
      void loadHostSessionModule().then(mod => {
        sessionHostModule = mod
        // Republish the latest view once the anchored copy is ready so the
        // very first projection of a fresh mount is not lost.
        try {
          if (!closed && sessionId) {
            const current = plans.get(agent)
            if (current) publishProjection(agent, current)
          }
        } catch { /* ignore late republish */ }
      }).catch(() => { sessionHostModule = null })
    }
    publishHostProjectionRecord({ sessionHost: sessionHostModule }, agent.session, MISSION_RECORD_TYPE, view)
  }

  function isCurrentPlan(agent, plan) {
    const sessionId = agent?.session?.id
    if (!sessionId || !plan) return false
    return plans.get(agent) === plan
      && !clearedSessions.has(sessionId)
      && !unsupportedVersionSessions.has(sessionId)
      && plan.generation === getSessionGeneration(sessionId)
  }

  function recordRecentJob(plan, job, { state = 'settled', finishedAt = now(), reportName = null, error = null } = {}) {
    if (!plan || !job) return
    if (!Array.isArray(plan.recentJobs)) plan.recentJobs = []
    const safeReport = typeof reportName === 'string' && reportName.trim()
      ? basename(reportName.trim())
      : null
    const entry = {
      runId: job.runId ?? null,
      childId: job.childId ?? job.activation?.childId ?? null,
      name: job.name ?? null,
      role: job.role ?? 'worker',
      mode: job.mode ?? null,
      validatorKind: job.validatorKind ?? null,
      taskId: job.taskId ?? null,
      milestoneId: job.milestoneId ?? null,
      state,
      route: projectCompactRoute(job.route),
      startedAt: typeof job.startedAt === 'number' && Number.isFinite(job.startedAt) ? job.startedAt : null,
      finishedAt: typeof finishedAt === 'number' && Number.isFinite(finishedAt) ? finishedAt : now(),
      reportName: safeReport,
      error: typeof error === 'string' && error.trim() ? clipText(error.trim(), 400) : null,
      personaSlug: job.personaSlug ?? null,
      personaName: job.personaName ?? null,
      ...(job.reusedWorktree === true ? { reusedWorktree: true } : {}),
    }
    plan.recentJobs = [
      ...plan.recentJobs.filter(item => !entry.runId || item?.runId !== entry.runId),
      entry,
    ].slice(-MAX_RECENT_JOBS)
  }

  function resolveRootCwdForSession(sessionId, plan = null) {
    if (sessionId) {
      for (const [rootAgent] of plans.entries()) {
        if (rootAgent?.session?.id === sessionId) {
          const dir = cwdOf(rootAgent)
          if (typeof dir === 'string' && dir) return dir
        }
      }
    }
    if (plan) {
      const rootAgent = findAgentForPlan(plan)
      if (rootAgent) {
        const dir = cwdOf(rootAgent)
        if (typeof dir === 'string' && dir) return dir
      }
      if (typeof plan.integration?.repoRoot === 'string' && plan.integration.repoRoot) {
        return plan.integration.repoRoot
      }
    }
    return null
  }

  function buildReadonlyDepRoots(dirs) {
    const depRoots = new Set(DSH_PACKAGE_DEP_ROOTS)
    for (const dir of dirs) {
      if (typeof dir !== 'string' || !dir) continue
      const nm = join(dir, 'node_modules')
      if (existsSync(nm)) depRoots.add(nm)
    }
    return [...depRoots]
  }

  function trackMissionChild(job, plan = null) {
    if (!job?.runId) return
    const sessionId = job.sessionId ?? job.agentSessionId ?? null
    const isReadonly = job.role === 'validator'
      || job.role === 'planning_critic'
      || job.mode === 'readonly'
      || job.validatorKind === 'user_testing'
    const allowedRoots = []
    if (typeof job.cwd === 'string' && job.cwd) allowedRoots.push(job.cwd)
    if (typeof job.integrationWorktree === 'string' && job.integrationWorktree) {
      allowedRoots.push(job.integrationWorktree)
    }
    if (typeof store.reportsDir === 'string' && store.reportsDir) allowedRoots.push(store.reportsDir)
    const artifacts = artifactsFor(sessionId)
    if (artifacts?.dir) allowedRoots.push(artifacts.dir)
    const rootCwd = resolveRootCwdForSession(sessionId, plan)
    const readonlyDepRoots = buildReadonlyDepRoots([job.cwd, job.integrationWorktree, rootCwd])

    const existing = missionChildren.get(job.runId)
    const resolvedChildId = job.childId ?? job.activation?.childId ?? existing?.childId ?? null
    const resolvedSessionId = sessionId ?? existing?.sessionId ?? null
    if (resolvedSessionId) {
      recordMissionSpillId(resolvedSessionId, resolvedSessionId)
      if (resolvedChildId) recordMissionSpillId(resolvedSessionId, resolvedChildId)
    }
    const resolvedRole = job.role ?? existing?.role ?? 'worker'
    const resolvedMode = job.mode ?? existing?.mode ?? null
    const baseExtras = Array.isArray(job.extraAllowedTools)
      ? [...job.extraAllowedTools]
      : (Array.isArray(existing?.extraAllowedTools) ? [...existing.extraAllowedTools] : [])
    const normalizedExtras = resolvedRole === 'worker'
      ? (resolvedMode === 'readonly' ? [...new Set([...baseExtras, 'mission_worker_escalate'])] : baseExtras)
      : baseExtras.filter(name => name !== 'mission_worker_escalate')
    missionChildren.set(job.runId, {
      runId: job.runId,
      childId: resolvedChildId,
      sessionId: resolvedSessionId,
      name: job.name ?? existing?.name ?? null,
      role: resolvedRole,
      mode: resolvedMode,
      validatorKind: job.validatorKind ?? existing?.validatorKind ?? null,
      taskId: job.taskId ?? existing?.taskId ?? null,
      milestoneId: job.milestoneId ?? existing?.milestoneId ?? null,
      personaSlug: job.personaSlug ?? existing?.personaSlug ?? null,
      personaName: job.personaName ?? existing?.personaName ?? null,
      isGitReady: typeof job.isGitReady === 'boolean' ? job.isGitReady : (existing?.isGitReady ?? true),
      isCapabilityCurator: Boolean(job.isCapabilityCurator ?? existing?.isCapabilityCurator),
      extraAllowedTools: normalizedExtras,
      state: job.state ?? existing?.state ?? 'running',
      route: job.route ?? existing?.route ?? null,
      cwd: job.cwd ?? existing?.cwd ?? null,
      worktreeTop: job.worktreeTop ?? existing?.worktreeTop ?? null,
      reusedWorktree: Boolean(job.reusedWorktree ?? existing?.reusedWorktree),
      integrationWorktree: job.integrationWorktree ?? existing?.integrationWorktree ?? null,
      targetHeadSource: job.targetHeadSource ?? existing?.targetHeadSource ?? null,
      startedAt: job.startedAt ?? existing?.startedAt ?? now(),
      deadlineMs: Number.isFinite(job.deadlineMs) ? job.deadlineMs : (existing?.deadlineMs ?? 0),
      isReadonly,
      allowedRoots: [...new Set(allowedRoots)],
      readonlyDepRoots,
      currentTool: existing?.currentTool ?? null,
      toolCallsCount: existing?.toolCallsCount ?? 0,
      toolErrorsCount: existing?.toolErrorsCount ?? 0,
      guardDenialsCount: existing?.guardDenialsCount ?? 0,
      lastActivityAt: existing?.lastActivityAt ?? (job.startedAt ?? now()),
      lastStreamAt: existing?.lastStreamAt ?? null,
      streamFramesCount: existing?.streamFramesCount ?? 0,
      agentLoopStatus: existing?.agentLoopStatus ?? null,
      repeatErrorStreak: existing?.repeatErrorStreak ?? 0,
      lastErrorSignature: existing?.lastErrorSignature ?? null,
      stallState: existing?.stallState ?? 'healthy',
      stallReason: existing?.stallReason ?? null,
      stalledAt: existing?.stalledAt ?? null,
      stallSteered: Boolean(existing?.stallSteered),
      stallAborting: Boolean(existing?.stallAborting),
      recentTools: Array.isArray(existing?.recentTools) ? existing.recentTools : [],
      lastAgentError: existing?.lastAgentError ?? null,
      lastAgentErrorAt: existing?.lastAgentErrorAt ?? null,
      retryAttempt: Number.isInteger(job.retryAttempt) ? job.retryAttempt : (existing?.retryAttempt ?? 0),
      maxRetryAttempts: Number.isInteger(job.maxRetryAttempts) ? job.maxRetryAttempts : (existing?.maxRetryAttempts ?? 0),
      lastTransientError: job.lastTransientError ?? existing?.lastTransientError ?? null,
      // Centralized zero-steer invariant (F-03): structured children are
      // flagged at tracking time so `canSteerChild` never depends on callers
      // remembering their role string.
      hasOutputSchema: Boolean(
        job.hasOutputSchema === true
        || job.outputSchema !== undefined && job.outputSchema !== null
        || resolvedRole === 'planning_critic'
        || resolvedRole === 'validator'
        || existing?.hasOutputSchema === true,
      ),
    })
    // Bind the activation-budget token carried on the activation (if any) so
    // terminal paths release exactly one slot per runId. Re-tracking with a
    // fresh activation (worker/validator childId refresh) rebinds cleanly.
    const activationToken = job.activation?.missionActivationToken
      ?? job.missionActivationToken
      ?? null
    if (activationToken) {
      const previousToken = activationBudgetTokensByRunId.get(job.runId)
      if (previousToken && previousToken !== activationToken) {
        activationBudget.release(previousToken)
      }
      activationBudgetTokensByRunId.set(job.runId, activationToken)
    }
    ensureStallWatchdogRunning()
  }

  function untrackMissionChild(runId) {
    const existing = missionChildren.get(runId)
    missionChildren.delete(runId)
    if (existing?.childId) {
      const stillReferenced = [...missionChildren.values()].some(e => e.childId === existing.childId)
      if (!stillReferenced) liveChildAgentsById.delete(existing.childId)
    }
    if (missionChildren.size === 0) {
      stopStallWatchdog()
    }
  }

  function trackReadonlyChild(job, plan = null) {
    if (job.role === 'validator' || job.mode === 'readonly' || job.validatorKind === 'user_testing') {
      trackMissionChild(job, plan)
    }
  }

  function untrackReadonlyChild(runId) {
    untrackMissionChild(runId)
  }

  function findMissionChild(targetAgent) {
    if (!targetAgent) return null
    const id = targetAgent.id ?? targetAgent.session?.id ?? null
    const agentName = targetAgent.name ?? null
    for (const entry of missionChildren.values()) {
      if (id && entry.childId && entry.childId === id) return entry
      if (agentName && entry.name && entry.name === agentName) return entry
    }
    return null
  }

  function isMissionReadonlyChild(targetAgent) {
    const tracked = findMissionChild(targetAgent)
    return Boolean(tracked?.isReadonly)
  }

  function isMissionWorkerChild(targetAgent) {
    const tracked = findMissionChild(targetAgent)
    return Boolean(tracked && tracked.role === 'worker')
  }

  function hasChildEscalation(childId) {
    return Boolean(typeof childId === 'string' && childId && pendingChildEscalations.has(childId))
  }

  function consumeChildEscalation(childId) {
    if (typeof childId !== 'string' || !childId || !pendingChildEscalations.has(childId)) return null
    const entry = pendingChildEscalations.get(childId)
    pendingChildEscalations.delete(childId)
    return entry
  }

  function recordChildEscalation(targetAgent, payload = {}) {
    if (!targetAgent || isMissionLead(targetAgent)) {
      throw new Error('mission_worker_escalate chỉ dành cho Worker subagent đang thực thi task.')
    }
    const tracked = findMissionChild(targetAgent)
    if (!tracked || tracked.role !== 'worker') {
      throw new Error('mission_worker_escalate chỉ được gọi bởi Worker subagent (cấm Lead, Validator và Planning Research).')
    }
    const ownerPlan = findPlanForTrackedChild(tracked)
    const activeJob = ownerPlan
      ? [...(ownerPlan.jobs ?? [])].find(j => j.runId === tracked.runId || (tracked.childId && j.childId === tracked.childId))
      : null
    if (activeJob && (activeJob.finished || activeJob.terminalSettled)) {
      throw new Error('Tác vụ Worker đã kết thúc; không thể gửi escalation nữa.')
    }

    const reasonCode = String(payload?.reason_code ?? payload?.reasonCode ?? '').trim()
    if (!VALID_ESCALATION_REASON_CODES.has(reasonCode)) {
      throw new Error(
        `reason_code "${reasonCode}" không hợp lệ (chỉ nhận: ${[...VALID_ESCALATION_REASON_CODES].join(', ')}).`,
      )
    }
    const summary = String(payload?.summary ?? '').trim()
    if (summary.length < 10 || summary.length > 2_000) {
      throw new Error('summary của mission_worker_escalate phải dài từ 10 đến 2.000 ký tự.')
    }
    const cleanList = (raw, max, maxLen) => (Array.isArray(raw)
      ? [...new Set(raw.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim().slice(0, maxLen)))].slice(0, max)
      : [])
    const requestedWriteScopes = cleanList(payload?.requested_write_scopes ?? payload?.requestedWriteScopes, 20, 260)
    const requestedToolGroups = cleanList(payload?.requested_tool_groups ?? payload?.requestedToolGroups, 20, 80)
    const requestedTools = cleanList(payload?.requested_tools ?? payload?.requestedTools, 32, 120)
    const requestedSkills = cleanList(payload?.requested_skills ?? payload?.requestedSkills, 20, 120)
    const blockingDepRaw = String(payload?.blocking_dep ?? payload?.blockingDep ?? '').trim()
    const blockingDep = blockingDepRaw ? blockingDepRaw.slice(0, 120) : null
    const partialProgressRaw = String(payload?.partial_progress ?? payload?.partialProgress ?? '').trim()
    const partialProgress = partialProgressRaw ? partialProgressRaw.slice(0, 2_000) : null

    // Enforce Hard-Denylist unconditionally on Worker escalations (Rule R2).
    if (typeof guardMod.checkEscalationCapabilities === 'function') {
      const capCheck = guardMod.checkEscalationCapabilities({ requestedToolGroups, requestedTools })
      if (capCheck && capCheck.ok === false) {
        const deniedList = Array.isArray(capCheck.denied) && capCheck.denied.length > 0
          ? capCheck.denied.join(', ')
          : [...requestedToolGroups, ...requestedTools].join(', ')
        throw new Error(
          `Từ chối escalation: yêu cầu công cụ/nhóm thuộc Hard-Denylist không bao giờ được cấp trong Mission: ${deniedList}.`,
        )
      }
    } else {
      const deniedHard = [
        ...requestedToolGroups.filter(g => isHardDeniedGroup(g) || isHardDeniedTool(g)),
        ...requestedTools.filter(isHardDeniedTool),
      ]
      if (deniedHard.length > 0) {
        throw new Error(
          `Từ chối escalation: yêu cầu công cụ/nhóm thuộc Hard-Denylist không bao giờ được cấp trong Mission: ${[...new Set(deniedHard)].join(', ')}.`,
        )
      }
    }

    const childId = tracked.childId ?? targetAgent.id ?? targetAgent.session?.id ?? null
    if (!childId) {
      throw new Error('Không xác định được childId của Worker để ghi nhận escalation.')
    }
    const escalation = {
      reasonCode,
      summary,
      requestedWriteScopes,
      requestedToolGroups,
      requestedSkills,
      blockingDep,
      partialProgress,
      at: new Date(now()).toISOString(),
    }
    pendingChildEscalations.set(childId, escalation)
    return {
      ok: true,
      childId,
      taskId: tracked.taskId ?? null,
      escalation,
    }
  }

  function isCapabilityCuratorChild(targetAgent) {
    const tracked = findMissionChild(targetAgent)
    return Boolean(tracked?.isCapabilityCurator)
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

  /**
   * Release the activation-budget slot bound to a runId (F-01). Safe to call
   * repeatedly; stopping-unconfirmed children keep their slot (marked
   * stopping) until `releaseActivationBudgetTokenNow` runs at real disposal.
   */
  function releaseActivationBudgetToken(runId, { stopping = false } = {}) {
    if (!runId) return
    const token = activationBudgetTokensByRunId.get(runId)
    if (!token) return
    activationBudgetTokensByRunId.delete(runId)
    if (stopping) {
      activationBudget.markStopping(token)
      // Keep a pending release so a late real disposal still frees the slot;
      // the budget's timed bound prunes it regardless after the grace window.
      stoppingBudgetReleases.set(token, runId)
    } else {
      activationBudget.release(token)
    }
  }

  const stoppingBudgetReleases = new Map() // budget token -> runId (stopping-unconfirmed)
  function releaseActivationBudgetTokenNow(runId) {
    if (!runId) return
    const token = activationBudgetTokensByRunId.get(runId)
    if (token) {
      activationBudgetTokensByRunId.delete(runId)
      activationBudget.release(token)
      return
    }
    for (const [pendingToken, pendingRunId] of stoppingBudgetReleases) {
      if (pendingRunId === runId) {
        stoppingBudgetReleases.delete(pendingToken)
        activationBudget.release(pendingToken)
      }
    }
  }

  function collectSpillContext(agent, tracked = null, plan = null) {
    const rawSpillRoot = ctx?.get?.('spillStore')?.root
    const spillRoot = typeof rawSpillRoot === 'string' && rawSpillRoot.trim() ? rawSpillRoot.trim() : null
    const ids = new Set()
    const addId = value => {
      if (typeof value === 'string' && value.trim()) ids.add(value.trim())
    }
    addId(agent?.session?.id)
    addId(agent?.session?.header?.id)
    addId(agent?.id)
    addId(tracked?.childId)
    addId(tracked?.sessionId)

    const rootSessionId = tracked?.sessionId ?? agent?.session?.id ?? null
    if (rootSessionId) {
      addId(rootSessionId)
      const recorded = missionSessionSpillIds.get(rootSessionId)
      if (recorded) {
        for (const id of recorded) addId(id)
      }
    }
    if (plan && typeof plan === 'object') {
      for (const job of plan.jobs ?? []) {
        addId(job?.childId)
        addId(job?.sessionId)
      }
      for (const task of plan.tasks ?? []) {
        addId(task?.childId)
        for (const run of task?.runHistory ?? []) addId(run?.childId)
      }
      for (const entry of plan.activeJobs ?? []) addId(entry?.childId)
      for (const entry of plan.recentJobs ?? []) addId(entry?.childId)
      addId(plan.lastValidation?.childId)
      addId(plan.lastValidation?.childIds?.scrutiny)
      addId(plan.lastValidation?.childIds?.userTesting)
      addId(plan.scrutinyValidation?.childId)
      addId(plan.userTestingValidation?.childId)
      for (const hist of plan.validationHistory ?? []) {
        addId(hist?.childId)
        addId(hist?.childIds?.scrutiny)
        addId(hist?.childIds?.userTesting)
      }
    }
    return {
      spillRoot,
      spillSessionIds: [...ids],
      allowDshSpillRead: false,
    }
  }

  function streakKeyForAgent(agent) {
    if (!agent || typeof agent !== 'object') return null
    return agent.id ?? agent.session?.id ?? agent.name ?? null
  }

  function getDenialStreak(agent) {
    const id = streakKeyForAgent(agent)
    if (id) return denialStreaksByKey.get(id) ?? null
    return agent && typeof agent === 'object' ? (denialStreaksByRef.get(agent) ?? null) : null
  }

  function setDenialStreak(agent, value) {
    const id = streakKeyForAgent(agent)
    if (id) {
      if (value === null) {
        denialStreaksByKey.delete(id)
      } else {
        if (!denialStreaksByKey.has(id) && denialStreaksByKey.size >= MAX_SESSION_CACHE_ENTRIES) {
          const oldest = denialStreaksByKey.keys().next().value
          if (oldest !== undefined) denialStreaksByKey.delete(oldest)
        }
        denialStreaksByKey.set(id, value)
      }
      return
    }
    if (agent && typeof agent === 'object') {
      if (value === null) denialStreaksByRef.delete(agent)
      else denialStreaksByRef.set(agent, value)
    }
  }

  function applyDenialCircuitBreaker(agent, toolName, denialObj) {
    if (!denialObj) return denialObj
    const code = denialObj.info?.code || 'MISSION_GUARD_DENIED'
    const compositeKey = `${toolName}::${code}`
    const prev = getDenialStreak(agent)
    const count = prev?.key === compositeKey ? prev.count + 1 : 1
    setDenialStreak(agent, { key: compositeKey, count })
    if (count < 2) return denialObj
    return {
      ...denialObj,
      reason: `${denialObj.reason}\n[LẶP LẠI LẦN ${count} — KHÔNG THỬ LẠI] Công cụ "${toolName}" đã bị từ chối liên tiếp (${code}). Hãy chuyển ngay sang công cụ thay thế đã nêu ở trên thay vì gọi lặp lại.`,
    }
  }

  function recordGuardDenial(sessionId, { agentLabel, role, tool, code, at }) {
    if (!sessionId) return
    let list = recentGuardDenialsBySession.get(sessionId)
    if (!list) {
      list = []
      recentGuardDenialsBySession.set(sessionId, list)
    }
    list.push({ agent: agentLabel, role, tool, code, at })
    if (list.length > MAX_RECENT_GUARD_DENIALS) {
      list.splice(0, list.length - MAX_RECENT_GUARD_DENIALS)
    }
  }

  /**
   * Throw-proof guard entry (F-12): `tools.guard` is global, so any throw
   * here becomes a tool error for EVERY session. Foreign agents (neither
   * Mission Lead nor a tracked Mission child) always fail open
   * (`undefined`); Mission Lead & tracked children keep strict fail-closed
   * containment, with unexpected internal errors contained per-branch below.
   */
  // Throw-proof wrapper lives in `host-adapter.js` (ADR-0009): foreign
  // agents fail open, Mission Lead/tracked children stay fail-closed.
  const checkToolGuard = wrapForeignSafeGuard(exec => checkToolGuardInner(exec), {
    isOurs: agent => Boolean(isMissionLead(agent) || findMissionChild(agent)),
    logger: ctx?.logger,
  })

  function checkToolGuardInner(exec) {
    const at = now()
    const toolArgs = exec.arguments ?? exec.input
    const plan = getPlan(exec.agent)
    if (isMissionLead(exec.agent)) {
      const sessionId = exec.agent?.session?.id ?? null
      const finishLeadDenial = denialObj => {
        if (!denialObj) return undefined
        const code = denialObj.info?.code || 'MISSION_LEAD_TOOL_DENIED'
        recordGuardDenial(sessionId, {
          agentLabel: 'lead',
          role: 'lead',
          tool: exec.name,
          code,
          at,
        })
        return applyDenialCircuitBreaker(exec.agent, exec.name, denialObj)
      }
      const goalDenial = checkGoalTool(exec.name, { isMissionLead: true, plan })
      if (goalDenial) return finishLeadDenial(goalDenial)
      const leadCheck = checkMissionLeadTool(exec.name, toolArgs, {
        dshHome: resolveDshHome(),
        storageDir: store.stateDir ?? undefined,
        cwd: cwdOf(exec.agent),
      })
      if (leadCheck && leadCheck.allowed === false) {
        return finishLeadDenial({
          reason: leadCheck.reason,
          info: {
            name: 'MissionLeadGuardError',
            code: leadCheck.code || 'MISSION_LEAD_TOOL_DENIED',
          },
        })
      }
      if (leadCheck && leadCheck.allowed === undefined && leadCheck.reason) {
        return finishLeadDenial(leadCheck)
      }
      const planningDenial = checkPlanningTool(exec.name, {
        approved: Boolean(plan?.approved),
        phase: plan?.phase ?? 'planning',
        isGitReady: isGitReadyForAgent(exec.agent),
        fsInspectActive: isFsInspectActiveFor(exec.agent),
        // Separated locks (Phase 0): the review lock blocks concurrent
        // `ask_user_question` only while the human Review Card is actually
        // open (`inFlightReview`); Critic execution (`inFlightCritic`) never
        // sets it, so stale recovery for the machine phase stays bounded by
        // the Critic budget instead of `reviewTimeoutMs + 60s` (~31 min).
        inFlightReview: Boolean(plan?.inFlightReview),
        inFlightCritic: Boolean(plan?.inFlightCritic),
        args: toolArgs,
      })
      if (planningDenial) return finishLeadDenial(planningDenial)
      // Synchronous RAM-only tracking for Lead `ask_user_question` during planning
      // (zero async `tools/pre-execute` waterfall, zero `session.v4.jsonl` bloat — Rule R6).
      if (plan && plan.phase === 'planning' && !plan.approved) {
        noteLeadPlanningActivity(exec.agent, exec.name)
      }
      if (exec.name === 'ask_user_question' && plan && plan.phase === 'planning' && !plan.approved) {
        plan.pendingAskInFlight = true
      }
      return undefined
    }

    const tracked = findMissionChild(exec.agent)
    if (!tracked) return undefined

    const target = summarizeToolTarget(exec.name, toolArgs)
    const childPlan = findPlanForTrackedChild(tracked)
    const spillContext = collectSpillContext(exec.agent, tracked, childPlan)
    const childFsInspectActive = isFsInspectActiveFor(exec.agent)
    let denialObj = undefined

    if (tracked.validatorKind === 'user_testing') {
      const integrationWorktree = tracked.targetHeadSource === 'lead'
        ? null
        : (tracked.integrationWorktree
          ?? (childPlan?.integration?.worktreePath && existsSync(childPlan.integration.worktreePath)
            ? childPlan.integration.worktreePath
            : null))
      denialObj = checkUserTestingTool(exec.name, toolArgs, {
        allowedRoots: tracked.allowedRoots,
        readonlyDepRoots: tracked.readonlyDepRoots,
        extraAllowedTools: tracked.extraAllowedTools,
        integrationWorktree,
        dshHome: resolveDshHome(),
        storageDir: store.stateDir ?? undefined,
        repoRoot: resolveRootCwdForSession(tracked.sessionId, childPlan) ?? undefined,
        ...spillContext,
        isGitReady: tracked.isGitReady,
        fsInspectActive: childFsInspectActive,
      })
    } else if (tracked.isReadonly) {
      // Fail closed for a tracked read-only child: enforce Plan Critic hard
      // read-call budget first, then strict readonly allowlist + containment.
      // Pre-execution accounting (Phase 0): increment BEFORE the tool runs so
      // a parallel read batch in one turn cannot slip past the hard cap;
      // `onToolResult` no longer increments (avoiding double-count).
      if (tracked.role === 'planning_critic' && PLAN_CRITIC_READ_BUDGET_TOOLS.has(exec.name)) {
        tracked.criticReadCalls = (tracked.criticReadCalls ?? 0) + 1
        if (tracked.criticReadCalls >= CRITIC_SOFT_READ_LIMIT && tracked.childId && !childWrapUpNotices.has(tracked.childId)) {
          setChildWrapUpNotice(
            tracked.childId,
            `[DSH Mission] Bạn đã dùng ${tracked.criticReadCalls}/${CRITIC_HARD_READ_LIMIT} lượt đọc kiểm tra. `
            + 'Hãy DỪNG mở rộng khảo sát và gọi ngay `structured_output` dựa trên các bằng chứng đã xác minh.',
          )
        }
        denialObj = checkPlanCriticReadBudget(exec.name, tracked.criticReadCalls, CRITIC_HARD_READ_LIMIT)
      }
      if (!denialObj) {
        denialObj = checkReadonlyTool(exec.name, toolArgs, {
          allowedRoots: tracked.allowedRoots,
          readonlyDepRoots: tracked.readonlyDepRoots,
          extraAllowedTools: tracked.extraAllowedTools,
          ...spillContext,
          isGitReady: tracked.isGitReady,
          fsInspectActive: childFsInspectActive,
        })
      }
    } else {
      // Writable worktree worker: allow normal coding tools inside its own
      // worktree, while still protecting Mission Pilot runtime storage,
      // repo `.mission` mirror, installed bundles/plugins, and dsh-web.service.
      const runtimeCheck = checkRuntimeProtectedTool(exec.name, toolArgs, {
        dshHome: resolveDshHome(),
        storageDir: store.stateDir ?? undefined,
        cwd: tracked.worktreeTop || tracked.cwd || undefined,
        allowWorktreePath: tracked.worktreeTop || tracked.cwd || undefined,
        repoRoot: resolveRootCwdForSession(tracked.sessionId, childPlan) ?? undefined,
        protectRepoMirror: true,
      })
      if (runtimeCheck && runtimeCheck.allowed === false) {
        denialObj = {
          reason: runtimeCheck.reason,
          info: {
            name: 'MissionRuntimeGuardError',
            code: runtimeCheck.code || 'MISSION_RUNTIME_PROTECTED',
          },
        }
      }
    }

    if (denialObj) {
      const code = denialObj.info?.code || 'MISSION_CHILD_GUARD_DENIED'
      tracked.currentTool = null
      tracked.guardDenialsCount = (tracked.guardDenialsCount ?? 0) + 1
      tracked.toolCallsCount = (tracked.toolCallsCount ?? 0) + 1
      tracked.toolErrorsCount = (tracked.toolErrorsCount ?? 0) + 1
      tracked.lastActivityAt = at
      const denialSig = `${exec.name}::${target || ''}`
      tracked.repeatErrorStreak = tracked.lastErrorSignature === denialSig
        ? (tracked.repeatErrorStreak ?? 0) + 1
        : 1
      tracked.lastErrorSignature = denialSig
      if (tracked.repeatErrorStreak >= currentWatchdogCfg().repeatErrorStreakThreshold && !isChildExemptFromStall(tracked)) {
        tracked.stallState = 'stalled'
        tracked.stallReason = 'repeat_tool_errors'
        if (!tracked.stalledAt) tracked.stalledAt = at
      }
      tracked.recentTools.push({
        name: exec.name,
        target,
        ok: false,
        denied: true,
        at,
        durationMs: 0,
      })
      if (tracked.recentTools.length > MAX_CHILD_RECENT_TOOLS) {
        tracked.recentTools.splice(0, tracked.recentTools.length - MAX_CHILD_RECENT_TOOLS)
      }
      recordGuardDenial(tracked.sessionId, {
        agentLabel: tracked.name || tracked.childId || 'child',
        role: tracked.validatorKind || tracked.role || 'worker',
        tool: exec.name,
        code,
        at,
      })
      return applyDenialCircuitBreaker(exec.agent, exec.name, denialObj)
    }

    // Record live child tool invocation synchronously (Tier-2 in-memory only;
    // never written to session.v4.jsonl).
    tracked.currentTool = { name: exec.name, target, startedAt: at }
    tracked.lastActivityAt = at
    resetChildStallState(tracked, { preserveRepeatErrors: true })
    return undefined
  }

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

  function onToolResult(exec, result) {
    if (!exec?.agent || !exec?.name) return
    if (!result?.isError) {
      setDenialStreak(exec.agent, null)
    }
    // Observe Lead `ask_user_question` in `phase === 'planning'` BEFORE child-only lookup (ADR-0005).
    if (isMissionLead(exec.agent) && exec.name === 'ask_user_question') {
      const leadPlan = getPlan(exec.agent)
      if (leadPlan && leadPlan.phase === 'planning' && !leadPlan.approved) {
        const leadErrCode = result?.error?.info?.code ?? result?.error?.code ?? result?.info?.code ?? ''
        if (typeof leadErrCode === 'string' && leadErrCode.startsWith('MISSION_')) {
          return
        }
        // Timed-mode observability (Phase 0): a `{ pending: true }` result
        // means the question card is STILL open awaiting a late answer —
        // keep `pendingAskInFlight` set (and record the pending question
        // identity) instead of clearing it and misreporting the interview
        // as finished. The flag clears only on a terminal result.
        if (!result?.isError && isPendingAskResult(result)) {
          leadPlan.pendingAskInFlight = true
          leadPlan.pendingAskCallId = result?.value?.callId
            ?? result?.callId
            ?? exec?.callId
            ?? exec?.arguments?.callId
            ?? null
          leadPlan.pendingAskStartedAt = leadPlan.pendingAskStartedAt ?? now()
          return
        }
        leadPlan.pendingAskInFlight = false
        leadPlan.pendingAskCallId = null
        leadPlan.pendingAskStartedAt = null
        recordLeadClarificationResult(exec.agent, leadPlan, exec, result)
      }
      return
    }
    const tracked = findMissionChild(exec.agent)
    if (!tracked) return
    const at = now()
    // Guard denials were already counted synchronously in checkToolGuard.
    const errCode = result?.error?.info?.code ?? result?.error?.code ?? result?.info?.code ?? ''
    if (typeof errCode === 'string' && errCode.startsWith('MISSION_')) {
      tracked.currentTool = null
      return
    }
    const lastRecent = tracked.recentTools.length > 0 ? tracked.recentTools[tracked.recentTools.length - 1] : null
    if (result?.isError && tracked.currentTool === null
      && lastRecent?.denied === true && lastRecent.name === exec.name && Math.abs(at - lastRecent.at) < 2_000) {
      return
    }
    const started = tracked.currentTool?.name === exec.name ? tracked.currentTool.startedAt : at
    const target = tracked.currentTool?.name === exec.name
      ? tracked.currentTool.target
      : summarizeToolTarget(exec.name, exec.arguments ?? exec.input)
    tracked.currentTool = null
    tracked.toolCallsCount = (tracked.toolCallsCount ?? 0) + 1
    tracked.lastActivityAt = at
    // Critic read budget is accounted pre-execution in `checkToolGuard`
    // (Phase 0) so parallel read batches cannot bypass the hard cap;
    // `onToolResult` intentionally does NOT increment again.
    if (result?.isError) {
      tracked.toolErrorsCount = (tracked.toolErrorsCount ?? 0) + 1
      const errSig = `${exec.name}::${target || ''}`
      tracked.repeatErrorStreak = tracked.lastErrorSignature === errSig
        ? (tracked.repeatErrorStreak ?? 0) + 1
        : 1
      tracked.lastErrorSignature = errSig
      if (tracked.repeatErrorStreak >= currentWatchdogCfg().repeatErrorStreakThreshold && !isChildExemptFromStall(tracked)) {
        tracked.stallState = 'stalled'
        tracked.stallReason = 'repeat_tool_errors'
        if (!tracked.stalledAt) tracked.stalledAt = at
      }
    } else {
      tracked.repeatErrorStreak = 0
      tracked.lastErrorSignature = null
      resetChildStallState(tracked)
    }
    tracked.recentTools.push({
      name: exec.name,
      target,
      ok: !result?.isError,
      denied: false,
      at,
      durationMs: Math.max(0, at - started),
    })
    if (tracked.recentTools.length > MAX_CHILD_RECENT_TOOLS) {
      tracked.recentTools.splice(0, tracked.recentTools.length - MAX_CHILD_RECENT_TOOLS)
    }
  }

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
    const recentGuardDenials = (recentGuardDenialsBySession.get(sid) ?? []).map(item => ({ ...item }))
    const pendingAskInFlight = Boolean(livePlan?.phase === 'planning' && !livePlan?.approved && livePlan?.pendingAskInFlight)
    return {
      ok: true,
      sessionId: sid,
      timestamp: ts,
      stalledCount,
      pendingAskInFlight,
      activeJobs,
      recentGuardDenials,
    }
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
      const runId = entry.runId || `hmr-${token().slice(0, 8)}`
      const job = {
        runId,
        name: entry.name || task?.previousWorkerName || cid,
        role: entry.role || 'worker',
        mode,
        taskId: entry.taskId ?? null,
        route: entry.route ?? null,
        branch: entry.branch ?? task?.branch ?? null,
        cwd: task?.worktree ?? entry.worktreeTop ?? cwdOf(agent) ?? '',
        worktreeTop: entry.worktreeTop ?? null,
        leaseKey: entry.worktreeTop ?? null,
        lockAcquired: Boolean(entry.worktreeTop),
        state: entry.state === 'stopping-unconfirmed' ? 'stopping-unconfirmed' : 'running',
        validatorKind: entry.validatorKind ?? null,
        integrationWorktree: entry.integrationWorktree ?? null,
        milestoneId: entry.milestoneId ?? null,
        targetHeadSha: entry.targetHeadSha ?? null,
        budgetKey: typeof entry.budgetKey === 'string' && entry.budgetKey ? entry.budgetKey : null,
        cumulativeRound: entry.cumulativeRound === true,
        childId: cid,
        sessionId: agent.session.id,
        startedAt: entry.startedAt ?? now(),
        deadlineMs: Number.isFinite(entry.deadlineMs) ? entry.deadlineMs : 0,
        timer: null,
        softTimer: null,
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
        task.childId = cid
      }
      if (job.role === 'validator' && job.state === 'running') {
        plan.phase = 'validating'
      }
      trackMissionChild(job, plan)
    }

    plan.activeJobs = stillActive
    persist(agent, plan)
  }

  function maybeClearStoppingUnconfirmedBlock(agent, plan) {
    if (!plan || plan.blockedReason?.code !== 'stopping-unconfirmed') return
    if (jobCountsOf(plan).stoppingUnconfirmed > 0) return
    plan.blockedReason = null
    persist(agent, plan)
    if (!plan.paused && rootIsLive(agent) && isCurrentPlan(agent, plan)) {
      syncGoalResume(agent, plan)
    }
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
          const finishedAt = now()
          if (task && job.survivedHmr) {
            task.status = okRun ? 'completed' : 'failed'
            task.finishedAt = finishedAt
            task.lastSummary = sum.text
            task.lastError = okRun ? null : clipText(sum.text || `stopReason=${sum.reason}`, 400)
            if (!Array.isArray(task.runHistory)) task.runHistory = []
            task.runHistory = [
              ...task.runHistory,
              {
                attempt: Number.isInteger(task.attempts) && task.attempts > 0 ? task.attempts : 1,
                workerName: job.name ?? task.workerName ?? null,
                childId: job.childId ?? task.childId ?? null,
                route: projectCompactRoute(job.route ?? task.route),
                status: okRun ? 'completed' : 'failed',
                startedAt: job.startedAt ?? task.startedAt ?? null,
                finishedAt,
                reportName: task.lastReportPath ? basename(task.lastReportPath) : null,
              },
            ].slice(-MAX_TASK_RUN_HISTORY)
          }
          recordRecentJob(plan, job, {
            state: okRun ? 'completed' : 'failed',
            finishedAt,
            reportName: task?.lastReportPath ? basename(task.lastReportPath) : null,
            error: okRun ? null : (sum.text || sum.reason),
          })
          // Force-settle even if job.finished was previously set during stopping-unconfirmed.
          job.finished = false
          job.terminalSettled = false
          finish(agent, plan, job, sum, { terminalState: 'settled' })
          maybeClearStoppingUnconfirmedBlock(agent, plan)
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
            const finishedAt = now()
            const side = {
              kind: validatorKind,
              verdict,
              summary: summaryText,
              assertionResults: assertionResults.map(item => ({ ...item })),
              at: finishedAt,
              startedAt: job.startedAt ?? null,
              durationMs: typeof job.startedAt === 'number' ? Math.max(0, finishedAt - job.startedAt) : null,
              route: projectCompactRoute(job.route),
              childId: job.childId ?? null,
              validatorName: job.name ?? null,
              headSha,
              planHash,
              skipped: false,
            }
            if (validatorKind === 'user_testing') plan.userTestingValidation = side
            else plan.scrutinyValidation = side
            plan.lastValidation = {
              validatorName: job.name,
              validatorKind: job.validatorKind ?? null,
              childId: job.childId ?? null,
              childIds: {
                scrutiny: validatorKind === 'scrutiny' ? (job.childId ?? null) : (plan.scrutinyValidation?.childId ?? null),
                userTesting: validatorKind === 'user_testing' ? (job.childId ?? null) : (plan.userTestingValidation?.childId ?? null),
              },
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
              at: finishedAt,
            }
            recordRecentJob(plan, job, {
              state: verdict === 'ERROR' ? 'failed' : 'settled',
              finishedAt,
              reportName: null,
              error: verdict === 'ERROR' ? (summaryText || sum.reason) : null,
            })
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
            maybeClearStoppingUnconfirmedBlock(agent, plan)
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
        maybeClearStoppingUnconfirmedBlock(agent, plan)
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
    if (existing) {
      if (existing.pendingAskInFlight === undefined) existing.pendingAskInFlight = false
      return existing
    }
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
      if (!closed && loaded.phase !== 'completed' && !leadIsolationDisposers.has(agent) && !rehydratingIsolation.has(agent)) {
        rehydratingIsolation.add(agent)
        const targetRole = loaded.phase === 'planning' ? 'lead_planning' : 'lead_executing'
        void applyLeadIsolation(agent, loaded, targetRole)
          .catch(ignore)
          .finally(() => rehydratingIsolation.delete(agent))
      }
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
    if (plan.paused) abortInStepRetries(sessionId)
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
  const goalSync = createGoalSync({
    ctx,
    now,
    persist,
    rootIsLive,
    getPlan,
    stopJob: (...args) => stopJob(...args),
    ignore,
    getGoalMaxRounds: () => globalConfigSnapshot()?.missionGoalMaxRounds,
  })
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

  function purgeQueuedMissionWakes(agent, plan) {
    const inbox = agent?.inbox
    const canRemove = typeof inbox?.remove === 'function'
    const idsToRemove = new Set()
    if (plan?.queuedWakeIds instanceof Set) {
      for (const id of plan.queuedWakeIds) {
        if (typeof id === 'string' && id) idsToRemove.add(id)
      }
      plan.queuedWakeIds.clear()
    }
    if (plan?.queuedWakeEvents instanceof Map) {
      plan.queuedWakeEvents.clear()
    }
    const nextTurn = Array.isArray(inbox?.nextTurn) ? inbox.nextTurn : []
    for (const item of nextTurn) {
      if (item?.source?.kind === 'mission-pilot' && typeof item.id === 'string' && item.id) {
        idsToRemove.add(item.id)
      }
    }
    let removed = 0
    if (canRemove) {
      for (const id of idsToRemove) {
        try {
          if (inbox.remove(id)) removed++
        } catch { /* already claimed or absent */ }
      }
    }
    return removed
  }

  function flushLeadWake(agent, plan) {
    const buf = pendingWakes.get(agent)
    if (!buf) return
    if (buf.timer) clearTimeout(buf.timer)
    pendingWakes.delete(agent)
    if (buf.events.length === 0) return
    if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.phase === 'completed') return
    if (typeof agent.followup !== 'function') return

    // Coalesce any still-unread mission-pilot wake notice in `agent.inbox.nextTurn`
    // so rapid completions produce ONE combined wakeup turn with zero lost events.
    let events = [...buf.events]
    const inbox = agent?.inbox
    if (typeof inbox?.remove === 'function') {
      const priorEvents = []
      const idsToCheck = new Set()
      if (plan.queuedWakeIds instanceof Set) {
        for (const id of plan.queuedWakeIds) {
          if (typeof id === 'string' && id) idsToCheck.add(id)
        }
        plan.queuedWakeIds.clear()
      }
      const nextTurn = Array.isArray(inbox.nextTurn) ? inbox.nextTurn : []
      for (const item of nextTurn) {
        if (item?.source?.kind === 'mission-pilot' && typeof item.id === 'string' && item.id) {
          idsToCheck.add(item.id)
        }
      }
      for (const oldId of idsToCheck) {
        let removed = false
        try {
          removed = Boolean(inbox.remove(oldId))
        } catch { /* ignore */ }
        if (removed && plan.queuedWakeEvents instanceof Map && plan.queuedWakeEvents.has(oldId)) {
          priorEvents.push(...plan.queuedWakeEvents.get(oldId))
        }
      }
      if (plan.queuedWakeEvents instanceof Map) plan.queuedWakeEvents.clear()
      if (priorEvents.length > 0) {
        events = [...priorEvents, ...events].slice(-24)
      }
    }

    const lines = ['[DSH Mission] Cập nhật kết quả từ tác vụ nền:']
    for (const ev of events) {
      if (ev.role === 'validator') {
        lines.push(`- Validator @${ev.name}: verdict=${ev.verdict ?? 'ERROR'} (stopReason=${ev.stopReason})`)
        if (ev.blockers?.length) lines.push(`  Blockers: ${ev.blockers.join(' | ')}`)
        if (ev.notes?.length) lines.push(`  Notes: ${ev.notes.join(' | ')}`)
        if (ev.reportPath) {
          lines.push(`  Biên bản đầy đủ: ${ev.reportPath}`)
        } else if (ev.reportName) {
          lines.push(`  Biên bản đầy đủ: reports/${ev.reportName}`)
        }
        if (ev.verdict === 'RETRY') {
          lines.push('  → Gợi ý Warm Retry: các task đã completed thuộc milestone bị RETRY có thể chạy lại trực tiếp bằng `mission_dispatch({ task_ids: [...], retry_notes })` (tự nạp ngữ cảnh worktree/diff/blockers), hoặc dùng `mission_add_fix_tasks` để thêm fix task.')
        }
        if (ev.summary) lines.push(`  Tóm tắt: ${clipText(ev.summary, 1200)}`)
      } else {
        const gitBit = ev.branch
          ? ` [branch=${ev.branch}${ev.commits ? `, ${ev.commits} commit` : ''}${ev.dirtyCount ? `, ${ev.dirtyCount} dirty` : ''}]`
          : ''
        lines.push(`- Worker @${ev.name}${ev.taskId ? ` (task ${ev.taskId})` : ''}: ${ev.stopReason}${ev.model ? ` [model=${ev.model}]` : ''}${gitBit}`)
        const isWorktreeTask = ev.mode === 'worktree' || (ev.mode == null && Boolean(ev.branch))
        if (ev.status === 'blocked' || ev.stopReason === 'blocked') {
          const esc = ev.escalation ?? {}
          lines.push(`  ⚠️ BLOCKED — ESCALATED (${esc.reasonCode ?? 'blocked'}): ${clipText(esc.summary ?? ev.summary ?? '', 500)}`)
          if (Array.isArray(esc.requestedWriteScopes) && esc.requestedWriteScopes.length > 0) {
            lines.push(`  Requested write_scopes: ${esc.requestedWriteScopes.join(', ')} → xử lý bằng mission_dispatch({ task_ids: ["${ev.taskId}"], expand_write_scopes: [...] }) (nếu không trùng sibling) hoặc mission_add_fix_tasks({ supersedes_task_ids: ["${ev.taskId}"] }).`)
          }
          if ((Array.isArray(esc.requestedToolGroups) && esc.requestedToolGroups.length > 0)
            || (Array.isArray(esc.requestedSkills) && esc.requestedSkills.length > 0)) {
            lines.push(`  Requested capabilities: groups=[${(esc.requestedToolGroups ?? []).join(', ')}], skills=[${(esc.requestedSkills ?? []).join(', ')}] → gọi mission_grant_capabilities({ target: "task:${ev.taskId}", ... }) rồi mission_dispatch({ task_ids: ["${ev.taskId}"] }).`)
          }
          if (esc.blockingDep) {
            lines.push(`  Blocking dependency: ${esc.blockingDep}`)
          }
        } else if (ev.integrationStatus === INTEGRATION_TASK_STATUS.outOfScope) {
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

    const summaryTitle = events.length === 1
      ? `${events[0].role === 'validator' ? 'Validator' : 'Worker'} @${events[0].name} settled`
      : `${events.length} Mission jobs settled`

    try {
      const msg = requireMissionMessage(lines.join('\n'), summaryTitle)
      agent.followup(msg)
      if (typeof msg?.id === 'string' && msg.id) {
        if (!(plan.queuedWakeIds instanceof Set)) plan.queuedWakeIds = new Set()
        if (!(plan.queuedWakeEvents instanceof Map)) plan.queuedWakeEvents = new Map()
        plan.queuedWakeIds.add(msg.id)
        plan.queuedWakeEvents.set(msg.id, events)
      }
    } catch (error) {
      ctx.logger?.warn?.(`Mission: không thể đánh thức Lead qua followup: ${error?.message || String(error)}`)
    }
  }

  function enqueueLeadWake(agent, plan, event, { immediate = false } = {}) {
    if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.phase === 'completed') return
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
    if (job.softTimer) {
      clearTimeout(job.softTimer)
      job.softTimer = null
    }

    if (terminalState === 'stopping-unconfirmed') {
      job.state = 'stopping-unconfirmed'
      // F-01: a stopping-unconfirmed child still holds its host activation
      // slot, so it keeps counting against the Mission budget until real
      // disposal finishes (timed bound inside the budget).
      releaseActivationBudgetToken(job.runId, { stopping: true })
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
    if (job.childId) pendingChildEscalations.delete(job.childId)
    disposeChildIsolation(job.childId)
    releaseActivationBudgetTokenNow(job.runId)
    untrackMissionChild(job.runId)
    plan.jobs.delete(job)
    if (job.leaseKey && leases.get(job.leaseKey) === job) leases.delete(job.leaseKey)
    if (job.lockAcquired && job.worktreeTop) {
      job.lockAcquired = false
      const wtRoot = resolveWorktreeRoot(agent)
      job.lockReleasePromise = Promise.resolve(releaseLock(job.worktreeTop, { runId: job.runId, worktreeRoot: wtRoot })).catch(error => {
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
    if (job.softTimer) {
      clearTimeout(job.softTimer)
      job.softTimer = null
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
            releaseActivationBudgetToken(job.runId, { stopping: true })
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
        releaseActivationBudgetTokenNow(job.runId)
        return { outcome: 'stopped', reason }
      }
      try {
        const disposed = await withTimeout(Promise.resolve(activation.dispose()), graceMs)
        releaseActivationBudgetTokenNow(job.runId)
        if (disposed.timedOut) {
          job.state = 'stopping-unconfirmed'
          releaseActivationBudgetToken(job.runId, { stopping: true })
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
        releaseActivationBudgetToken(job.runId, { stopping: true })
        return { outcome: 'stopping-unconfirmed', reason, error }
      }
    })()
  }

  function armJobDeadline(agent, plan, job, timeoutMs, graceMs) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return
    if (job.timer) {
      clearTimeout(job.timer)
      job.timer = null
    }
    if (job.softTimer) {
      clearTimeout(job.softTimer)
      job.softTimer = null
    }
    if (job.role === 'worker' && timeoutMs >= 300_000) {
      const softAtMs = Math.max(Math.floor(timeoutMs * 0.8), timeoutMs - 120_000)
      if (softAtMs > 0 && softAtMs < timeoutMs) {
        job.softTimer = setTimeout(() => {
          job.softTimer = null
          if (job.finished || job.state !== 'running' || !job.childId) return
          const remainingSec = Math.max(1, Math.round((timeoutMs - softAtMs) / 1000))
          // Centralized zero-steer invariant (F-03, ADR-0009): never steer
          // a structured child, whatever role string it carries. The
          // single enforcement point is `safeSteerChild`.
          const structuredChild = { ...job, hasOutputSchema: job.hasOutputSchema === true }
          if (!canSteerChild(structuredChild)) return
          try {
            const childAgent = ctx.get('agents')?.get?.(job.childId)
            const steered = safeSteerChild(childAgent, structuredChild, requireMissionMessage(
              `[DSH Mission] Cảnh báo thời gian: bạn còn khoảng ${remainingSec}s trước khi hết hạn cho task "${job.taskId ?? job.name}". `
              + 'Hãy dừng mở rộng phạm vi, commit ngay các thay đổi sạch trong write_scopes (nếu là worktree), và xuất báo cáo ngắn gọn nêu rõ phần đã hoàn tất và phần còn lại.',
              `Wrap-up warning (${remainingSec}s left)`,
            ))
            if (!steered) {
              ctx.logger?.warn?.(`Mission: không thể gửi soft wrap-up steer tới @${job.name}`)
            }
          } catch (error) {
            ctx.logger?.warn?.(`Mission: không thể gửi soft wrap-up steer tới @${job.name}: ${error?.message || String(error)}`)
          }
        }, softAtMs)
        job.softTimer.unref?.()
      }
    }
    job.timer = setTimeout(() => {
      job.timer = null
      if (job.softTimer) {
        clearTimeout(job.softTimer)
        job.softTimer = null
      }
      if (job.finished || job.state !== 'running') return
      if (!claimTerminalSettlement(job)) return
      job.timedOut = true
      const timeoutMsg = `Tác vụ @${job.name} vượt quá giới hạn thời gian (${Math.round(timeoutMs / 1000)}s).`
      void stopJob(job, 'timeout', graceMs).then(async stopRes => {
        if (job.finished) return
        const unconfirmed = stopRes?.outcome === 'stopping-unconfirmed'
        const finishedAt = now()
        let wakeBranch = job.branch ?? null
        let wakeCommits = 0
        let wakeDirtyCount = 0
        let wakeReportPath = null
        let wakeSummary = timeoutMsg
        if (job.role === 'worker' && job.taskId) {
          const task = (plan.tasks ?? []).find(t => t.id === job.taskId)
          if (task && task.status === 'in_progress') {
            const baseHead = plan.worktrees?.[job.taskId]?.baseHead ?? task.gitSummary?.baseHead ?? null
            const partialGit = job.worktreeTop && existsSync(job.worktreeTop)
              ? await summarizeWorktreeState(job.worktreeTop, baseHead).catch(() => null)
              : null
            if (partialGit) {
              task.gitSummary = {
                branch: partialGit.branch ?? task.branch ?? job.branch ?? null,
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
              ? `${timeoutMsg} Tiến độ từng phần trong worktree: ${progressParts.join(', ')}.`
              : timeoutMsg
            const artifacts = artifactsFor(agent?.session?.id)
            if (artifacts) {
              const partialLines = [
                `# [TIMED OUT — PARTIAL] Worker report: \`${task.id}\``,
                '',
                `- **Worker:** @${job.name}`,
                `- **Timeout:** ${Math.round(timeoutMs / 1000)}s`,
                `- **Mode:** ${task.mode}`,
                `- **Branch:** ${wakeBranch ?? '—'}`,
                `- **Commits ahead:** ${wakeCommits}`,
                `- **Dirty files:** ${wakeDirtyCount}`,
                '',
                '## Trạng thái khi hết thời gian',
                '',
                wakeSummary,
              ]
              if (partialGit?.commits?.length) {
                partialLines.push('', '### Commits đã tạo', '')
                for (const c of partialGit.commits.slice(0, 20)) {
                  partialLines.push(`- ${typeof c === 'string' ? c : `${c.sha?.slice(0, 10) ?? ''} ${c.subject ?? ''}`.trim()}`)
                }
              }
              if (partialGit?.dirtyFiles?.length) {
                partialLines.push('', '### Tệp chưa commit', '')
                for (const f of partialGit.dirtyFiles.slice(0, 30)) {
                  partialLines.push(`- \`${typeof f === 'string' ? f : (f.path ?? String(f))}\``)
                }
              }
              partialLines.push('', '## Gợi ý tiếp theo', '', '- Có thể gọi `mission_dispatch` để tiếp tục trên worktree hiện tại, hoặc truyền `reset_worktree: true` để bắt đầu lại từ gốc sạch.')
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
                workerName: job.name ?? task.workerName ?? null,
                childId: job.childId ?? task.childId ?? null,
                route: projectCompactRoute(job.route ?? task.route),
                status: 'timeout',
                startedAt: job.startedAt ?? task.startedAt ?? null,
                finishedAt,
                reportName: wakeReportPath ? basename(wakeReportPath) : null,
                reusedWorktree: Boolean(job.reusedWorktree),
              },
            ].slice(-MAX_TASK_RUN_HISTORY)
            recordRecentJob(plan, job, {
              state: 'timeout',
              finishedAt,
              reportName: wakeReportPath ? basename(wakeReportPath) : null,
              error: wakeSummary,
            })
            await syncTeamTaskOnFinish(agent, task, false)
            syncMissionArtifacts(agent, plan, 'plan')
          }
        } else if (job.role === 'validator') {
          plan.lastValidation = {
            validatorName: job.name,
            validatorKind: job.validatorKind ?? null,
            childId: job.childId ?? null,
            stopReason: 'timeout',
            verdict: 'ERROR',
            summary: timeoutMsg,
            blockers: [],
            notes: [],
            cycle: plan.validationCycle,
            round: plan.roundsUsed ?? 0,
            attempt: plan.attemptsRun ?? 0,
            snapshotPath: job.snapshotPath ?? null,
            at: finishedAt,
          }
          recordRecentJob(plan, job, {
            state: 'timeout',
            finishedAt,
            reportName: null,
            error: timeoutMsg,
          })
          if (plan.phase === 'validating') plan.phase = 'executing'
        }
        finish(agent, plan, job, { reason: 'timeout', text: wakeSummary }, {
          terminalState: unconfirmed ? 'stopping-unconfirmed' : 'stopped',
        })
        if (job.lockReleasePromise) {
          await job.lockReleasePromise.catch(ignore)
        }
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
          mode: job.mode,
          branch: wakeBranch,
          commits: wakeCommits,
          dirtyCount: wakeDirtyCount,
          ...(wakeReportPath ? { reportPath: wakeReportPath } : {}),
          stopReason: 'timeout',
          verdict: job.role === 'validator' ? 'ERROR' : null,
          summary: wakeSummary,
        }, { immediate: job.role === 'validator' || plan.jobs.size === 0 })
      })
    }, timeoutMs)
    job.timer.unref?.()
  }

  function forget(agent, { deletePersisted = false, skipStopWait = false } = {}) {
    const plan = plans.get(agent)
    const sessionId = agent?.session?.id
    disposeLeadIsolation(agent)
    clearPendingWake(agent)
    purgeQueuedMissionWakes(agent, plan)
    if (sessionId) abortInStepRetries(sessionId)
    if (deletePersisted && sessionId) {
      bumpSessionGeneration(sessionId)
      boundedAdd(clearedSessions, sessionId, MAX_SESSION_CACHE_ENTRIES)
      boundedAdd(missingSessions, sessionId, MAX_SESSION_CACHE_ENTRIES)
      unsupportedVersionSessions.delete(sessionId)
      recentGuardDenialsBySession.delete(sessionId)
      missionSessionSpillIds.delete(sessionId)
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
      if (job.softTimer) {
        clearTimeout(job.softTimer)
        job.softTimer = null
      }
      if (skipStopWait) {
        job.ctrl.abort()
        if (job.childId) pendingChildEscalations.delete(job.childId)
        releaseActivationBudgetTokenNow(job.runId)
        untrackMissionChild(job.runId)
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
          releaseActivationBudgetToken(job.runId, { stopping: true })
          if (job.worktreeTop) plan.protectedPaths.add(job.worktreeTop)
        } else {
          releaseActivationBudgetTokenNow(job.runId)
          untrackMissionChild(job.runId)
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
    disposeChildIsolation(agent?.id ?? sessionId)
    const res = forget(agent, { deletePersisted: false })
    setDenialStreak(agent, null)
    if (sessionId) {
      clearedSessions.delete(sessionId)
      missingSessions.delete(sessionId)
      unsupportedVersionSessions.delete(sessionId)
      latestViews.delete(sessionId)
      recentGuardDenialsBySession.delete(sessionId)
      missionSessionSpillIds.delete(sessionId)
    }
    return res
  }

  function dispose() {
    closed = true
    for (const entry of [...advisoryCriticControllers.values()]) {
      try { entry.controller.abort() } catch { /* best-effort */ }
    }
    advisoryCriticControllers.clear()
    try { toolsChangeUnsubscribe?.() } catch { /* ignore late disposal */ }
    toolsChangeUnsubscribe = null
    stopStallWatchdog()
    try { disposeCtrl.abort() } catch { /* ignore */ }
    for (const sid of [...activeInStepRetriesBySession.keys()]) abortInStepRetries(sid)
    activeInStepRetriesBySession.clear()
    // Bounded child cleanup BEFORE lifting isolation/guard (F-06): running
    // tracked children must be stopped (bounded grace) while their
    // restriction/guard is still in force, never orphaned unrestricted.
    // HMR overlap fiber cleanup rides the same path via `forget()` below.
    const graceMs = (() => {
      try { return safeConfigSnapshot().disposeGraceMs } catch { return 15_000 }
    })()
    const cleanupJobs = []
    for (const plan of plans.values()) {
      for (const job of [...(plan.jobs ?? [])]) {
        cleanupJobs.push(stopJob(job, 'dispose', graceMs).catch(() => ({ outcome: 'stopping-unconfirmed' })))
      }
    }
    // Tracked children without a live plan job (planning research/critic,
    // resumed children): cancel + interrupt their live agents directly so
    // nothing is orphaned unrestricted after isolation lifts. Their owning
    // curator flows dispose activations in `finally` under the same abort.
    const liveJobRunIds = new Set()
    for (const plan of plans.values()) {
      for (const job of plan.jobs ?? []) liveJobRunIds.add(job.runId)
    }
    for (const entry of [...missionChildren.values()]) {
      if (liveJobRunIds.has(entry.runId)) continue
      const childAgent = entry.childId ? resolveChildAgent(entry.childId) : null
      if (childAgent) {
        try { childAgent.cancel?.({ kind: 'hook', reason: 'mission-dispose' }) } catch { /* best-effort */ }
      }
      if (entry.childId) {
        try { ctx.get('subagents')?.interrupt?.(entry.childId, { kind: 'user' }) } catch { /* best-effort */ }
      }
    }
    for (const runId of [...activationBudgetTokensByRunId.keys()]) {
      releaseActivationBudgetTokenNow(runId)
    }
    const cleanupDone = Promise.race([
      Promise.allSettled(cleanupJobs),
      new Promise(resolve => {
        const timer = setTimeout(resolve, Math.min(120_000, Math.max(5_000, graceMs)))
        timer.unref?.()
      }),
    ])
    for (const agent of [...leadIsolationDisposers.keys()]) disposeLeadIsolation(agent)
    for (const childId of [...childIsolationDisposers.keys()]) disposeChildIsolation(childId)
    pendingChildIsolations.clear()
    childWrapUpNotices.clear()
    liveChildAgentsById.clear()
    pendingChildEscalations.clear()
    missionChildren.clear()
    activationBudgetTokensByRunId.clear()
    stoppingBudgetReleases.clear()
    missionSessionSpillIds.clear()
    recentChildErrorsByChildId.clear()
    for (const agent of [...pendingWakes.keys()]) clearPendingWake(agent)
    for (const agent of [...plans.keys()]) void forget(agent, { deletePersisted: false })
    return cleanupDone
      .then(() => Promise.all([...draining]))
      .then(() => store.flush())
      .then(() => Promise.all([...historyWrites]))
      .then(() => undefined)
  }

  function readyTasksOf(plan) {
    if (!Array.isArray(plan?.tasks)) return []
    const byId = new Map(plan.tasks.map(t => [t.id, t]))
    return plan.tasks.filter(task =>
      (task.status === 'pending' || task.status === 'failed')
      && !task.supersededBy
      && !plan.dispatchingTasks?.has(task.id)
      && isMilestoneDispatchable(plan, task.milestoneId ?? DEFAULT_MILESTONE_ID)
      && task.blockedBy.every(depId => isTaskResolvedHelper(byId.get(depId), byId)))
  }

  function renderPromptContext(agent) {
    const plan = getPlan(agent)
    if (!plan || plan.phase === 'completed') return ''
    const cfg = safeConfigSnapshot(agent)
    const { maxWorkers } = cfg
    const planningDepth = plan.deepPlanning || cfg.planningDepth === 'deep' ? 'deep' : 'auto'
    const cwd = cwdOf(agent) || ''
    const cachedDoctor = getCachedEnvironmentDoctor({ cwd })
    const platform = process.platform
    const gitState = plan.repoFingerprint?.gitState ?? cachedDoctor?.gitState ?? 'ready'
    const fsFallbackActive = isFsInspectActiveFor(agent)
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
        && (t.mode !== 'worktree'
          || t.integrationStatus === INTEGRATION_TASK_STATUS.integrated
          || t.integrationStatus === INTEGRATION_TASK_STATUS.noChanges
          || t.integrationStatus === INTEGRATION_TASK_STATUS.superseded)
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
        const blockedBit = t.status === 'blocked' && t.blockInfo?.reasonCode
          ? ` reason=${t.blockInfo.reasonCode}`
          : ''
        const supBit = t.supersededBy ? ` supersededBy=${t.supersededBy}` : ''
        taskLines.push(`  - ${t.id}: status=${t.status}${blockedBit}${supBit} mode=${t.mode}${model}${deps}${worker}${branch} — ${clipText(t.subject, 140)}`)
      }
    }

    const taskByIdForPrompt = new Map((plan.tasks ?? []).map(t => [t.id, t]))
    const unresolvedBlockedTasks = (plan.tasks ?? []).filter(
      t => t.status === 'blocked' && !isTaskResolvedHelper(t, taskByIdForPrompt),
    )
    const blockedTasksAlert = unresolvedBlockedTasks.length > 0
      ? [
        `⚠️ CÓ ${unresolvedBlockedTasks.length} TASK ĐANG BLOCKED CẦN LEAD GỠ TẮC:`,
        ...unresolvedBlockedTasks.map(t => {
          const bi = t.blockInfo ?? {}
          const reqParts = [
            ...(Array.isArray(bi.requestedWriteScopes) && bi.requestedWriteScopes.length ? [`requested_write_scopes=[${bi.requestedWriteScopes.join(', ')}]`] : []),
            ...(Array.isArray(bi.requestedToolGroups) && bi.requestedToolGroups.length ? [`requested_tool_groups=[${bi.requestedToolGroups.join(', ')}]`] : []),
            ...(Array.isArray(bi.requestedSkills) && bi.requestedSkills.length ? [`requested_skills=[${bi.requestedSkills.join(', ')}]`] : []),
            ...(bi.blockingDep ? [`blocking_dep=${bi.blockingDep}`] : []),
          ].join('; ')
          return `  - ${t.id} [${bi.reasonCode ?? 'blocked'}]: ${clipText(bi.summary ?? t.lastSummary ?? '', 260)}${reqParts ? ` (${reqParts})` : ''}`
        }),
        '  Gỡ tắc: needs_capability → mission_grant_capabilities + mission_dispatch; needs_scope → mission_dispatch({ task_ids, expand_write_scopes }) hoặc mission_add_fix_tasks({ supersedes_task_ids }); ambiguous_contract → làm rõ/re-dispatch.',
      ].join('\n')
      : null
    const retryWarmHint = plan.phase !== 'planning' && plan.lastValidation?.verdict === 'RETRY' && plan.jobs.size === 0
      ? 'Lưu ý Warm Retry sau Validator RETRY: các task đã completed thuộc milestone bị lỗi có thể chạy lại trực tiếp bằng mission_dispatch({ task_ids: [...], retry_notes }) (worktree & ngữ cảnh lỗi sẽ tự động nạp lại), hoặc tạo fix task bằng mission_add_fix_tasks.'
      : null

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
    // Budget is per bucket: comparing the global counters against maxRounds would
    // announce exhaustion while the live milestone still has rounds left.
    const budgetTarget = currentValidationBudgetTarget(plan)
    const budgetView = validationBudgetState(plan, budgetTarget.key, { defaultMax: maxRounds })
    const budgetUsed = Math.max(budgetView.attempts, budgetView.rounds)
    const budgetLabel = budgetScope === 'mission'
      ? 'toàn Mission'
      : (budgetTarget.cumulative ? 'vòng nghiệm thu cuối' : `milestone ${budgetTarget.milestoneId}`)
    const reportBit = plan.lastValidation?.reportName ? ` · biên bản: reports/${plan.lastValidation.reportName}` : ''
    const validationLine = plan.lastValidation
      ? `Validator gần nhất (${plan.lastValidation.validatorName}): verdict=${plan.lastValidation.verdict}${plan.lastValidationDiagnostic ? ' [allow_unmerged diagnostic — không thể seal thường]' : ''}${reportBit} (ngân sách ${budgetLabel}: ${budgetUsed}/${budgetView.max} · tổng toàn Mission: ${roundsUsed} vòng/${attemptsRun} lượt, cycle=${plan.lastValidation.cycle}/${plan.validationCycle})`
      : `Validator: chưa chạy cho chu kỳ hiện tại (ngân sách ${budgetLabel}: ${budgetUsed}/${budgetView.max} · tổng toàn Mission: ${roundsUsed} vòng/${attemptsRun} lượt)`
    const limitAlert = !passedCurrent && budgetView.exhausted && plan.jobs.size === 0
      ? `⚠️ ĐÃ DÙNG HẾT NGÂN SÁCH KIỂM ĐỊNH ${budgetScope === 'mission'
        ? 'toàn Mission'
        : `của ${budgetTarget.cumulative ? 'vòng nghiệm thu cuối' : `milestone ${budgetTarget.milestoneId}`}`} `
        + `(${budgetUsed}/${budgetView.max} lượt): hãy gọi mission_complete ngay để mở thẻ xin quyết định của người dùng (không gọi mission_validate thêm).`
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
    const fingerprintLine = plan.phase === 'planning' && plan.repoFingerprint?.markers?.length
      ? `Repo fingerprint (0-token): markers=[${plan.repoFingerprint.markers.join(', ')}]; suggested_groups=[${(plan.repoFingerprint.suggestedToolGroups ?? []).join(', ')}]${plan.deepPlanning ? ' [DEEP PLANNING]' : ''}`
      : (plan.phase === 'planning' && plan.deepPlanning ? 'Chế độ lập kế hoạch: DEEP PLANNING' : null)
    const capabilitiesLine = plan.capabilities
      ? `Capabilities (${plan.capabilities.mode ?? 'strict'}): groups=[${(plan.capabilities.toolGroups ?? []).join(', ')}]`
        + `${plan.capabilities.skills?.length ? `; skills=[${plan.capabilities.skills.join(', ')}]` : ''}`
        + `${plan.capabilityGrants?.length ? `; grants=${plan.capabilityGrants.length}` : ''}`
      : null
    const envLine = (platform === 'win32' || gitState !== 'ready' || fsFallbackActive)
      ? `Môi trường: platform=${platform}, shell=${cachedDoctor?.shellTool ?? (platform === 'win32' ? 'pwsh' : 'bash')}, gitState=${gitState}${fsFallbackActive ? ', fsFallback=mission_fs_inspect' : ''}`
      : null
    const isPlanningPhase = plan.phase === 'planning'
    const planningStats = {
      researchRuns: Number.isInteger(plan.planningStats?.researchRuns) ? plan.planningStats.researchRuns : 0,
      catalogSearches: Number.isInteger(plan.planningStats?.catalogSearches) ? plan.planningStats.catalogSearches : 0,
      researchArtifact: typeof plan.planningStats?.researchArtifact === 'string' && plan.planningStats.researchArtifact
        ? plan.planningStats.researchArtifact
        : null,
      qualityRetries: Number.isInteger(plan.planningStats?.qualityRetries) ? plan.planningStats.qualityRetries : 0,
      clarificationsAsked: Number.isInteger(plan.planningStats?.clarificationsAsked) ? plan.planningStats.clarificationsAsked : 0,
      interviewDismissed: Boolean(plan.planningStats?.interviewDismissed),
      pendingAskInFlight: Boolean(isPlanningPhase && !plan.approved && plan.pendingAskInFlight),
      criticRuns: Number.isInteger(plan.planningStats?.criticRuns) ? plan.planningStats.criticRuns : 0,
      criticLoopsUsed: Number.isInteger(plan.planningStats?.criticLoopsUsed) ? plan.planningStats.criticLoopsUsed : 0,
      lastCritic: isPlainObject(plan.planningStats?.lastCritic) ? plan.planningStats.lastCritic : null,
    }
    const planningProgressLine = isPlanningPhase
      ? `Tiến độ lập kế hoạch: planningState=${plan.planningState ?? 'drafting'}${plan.planningBlockedReason ? ` · blockedReason=${plan.planningBlockedReason}` : ''} · planningDepth=${planningDepth} · researchRuns=${planningStats.researchRuns} · catalogSearches=${planningStats.catalogSearches}`
        + ` · clarificationsAsked=${planningStats.clarificationsAsked}`
        + `${planningStats.interviewDismissed ? ' · interviewDismissed=true' : ''}`
        + `${planningStats.pendingAskInFlight ? ' · pendingAskInFlight=true (awaiting_clarification)' : ''}`
        + `${planningStats.criticRuns > 0 ? ` · criticRuns=${planningStats.criticRuns}` : ''}`
        + `${planningStats.lastCritic?.verdict ? ` · lastCritic=${planningStats.lastCritic.verdict}` : ''}`
        + `${planningStats.researchArtifact ? ` · researchArtifact=${planningStats.researchArtifact}` : ''}`
        + `${planningStats.qualityRetries > 0 ? ` · qualityRetries=${planningStats.qualityRetries}` : ''}`
      : null
    const interviewAlertLine = isPlanningPhase && planningStats.interviewDismissed
      ? 'Lưu ý Interview (interviewDismissed=true): người dùng đã đóng/hủy thẻ hỏi làm rõ — KHÔNG mở lại popup ask_user_question ngay; hãy trao đổi qua văn bản hoặc chốt giả định an toàn trong clarifications (status="skipped_by_user") khi trình kế hoạch.'
      : null
    const criticStateLine = isPlanningPhase && planningStats.lastCritic?.verdict
      ? `Plan Critic gần nhất: verdict=${planningStats.lastCritic.verdict}`
        + `${Array.isArray(planningStats.lastCritic.criticalFindings) && planningStats.lastCritic.criticalFindings.length > 0
          ? ` (${planningStats.lastCritic.criticalFindings.length} critical finding)`
          : ''}`
        + `${planningStats.lastCritic.summary ? ` — ${clipText(planningStats.lastCritic.summary, 200)}` : ''}`
      : null
    const planningStageLine = isPlanningPhase
      ? (planningStats.researchRuns === 0 && planningDepth === 'deep'
        ? 'Giai đoạn: Khảo sát chuyên sâu (chưa chạy mission_planning_research — hãy đọc mã nguồn thực tế, chạy khảo sát song song & kiểm chứng bằng chứng trước khi phỏng vấn và đề xuất kế hoạch)'
        : (planningStats.researchRuns === 0
          ? 'Giai đoạn: Khảo sát & Phân tích kiến trúc (đọc tệp/symbol/caller/test thực tế trước khi hỏi làm rõ, đánh giá 6 chiều & hỏi làm rõ nếu có đánh đổi trước khi đề xuất kế hoạch)'
          : `Giai đoạn: Tổng hợp & Hoàn thiện kế hoạch (đã có bằng chứng khảo sát tại ${planningStats.researchArtifact || 'research.md'}; hãy đọc lại bằng \`mission_inspect_artifact({ kind: "research" })\` thay vì chạy lại \`mission_planning_research\` trừ khi phát hiện khoảng trống lớn, khóa Cross-Task Interface Contracts, design_options, risks & assertions có verify_hint trước khi đề xuất kế hoạch)`))
      : null
    const runningLine = (!isPlanningPhase || running.length > 0)
      ? `Đang chạy (${runningWorkers} worker / trần ${maxWorkers}, ${runningValidators} validator${stoppingUnconfirmed ? `, ${stoppingUnconfirmed} stopping-unconfirmed` : ''}): ${running.length ? running.join(', ') : 'không có'}`
      : null
    const tasksBlock = taskLines.length
      ? `Tasks (${plan.tasks.length}):\n${taskLines.join('\n')}`
      : (isPlanningPhase ? null : 'Tasks: chưa có task nào')
    return [
      `<mission-state id="${plan.id}" phase="${plan.phase}" planningDepth="${planningDepth}" paused="${plan.paused}" platform="${platform}" gitState="${gitState}" fsFallbackActive="${fsFallbackActive}" maxWorkers="${maxWorkers}" runningJobs="${plan.jobs.size}" runningWorkers="${runningWorkers}" runningValidators="${runningValidators}" stoppingUnconfirmed="${stoppingUnconfirmed}" roundsUsed="${roundsUsed}" attemptsRun="${attemptsRun}" maxValidationRounds="${maxRounds}" validationBudgetScope="${budgetScope}" budgetUsed="${Math.max(budgetView.attempts, budgetView.rounds)}" budgetMax="${budgetView.max}" budgetExhausted="${budgetView.exhausted}">`,
      `Mục tiêu: ${objectiveLine}`,
      envLine,
      fingerprintLine,
      planningProgressLine,
      interviewAlertLine,
      criticStateLine,
      planningStageLine,
      capabilitiesLine,
      runningLine,
      tasksBlock,
      milestoneLines.length ? `Milestones (${milestoneLines.length}):\n${milestoneLines.join('\n')}` : null,
      assertionLine,
      isPlanningPhase ? null : validationLine,
      retryWarmHint,
      integrationLine,
      blockedTasksAlert,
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
    const branch = task?.gitSummary?.branch ?? task?.branch ?? null
    if (branch) {
      const liveHead = await resolveGitRev(repoRoot, `refs/heads/${branch}`)
      if (isSha(liveHead)) return liveHead.trim()
    }
    const fromSummary = task?.gitSummary?.head
    if (isSha(fromSummary)) return fromSummary.trim()
    return null
  }

  function completedWorktreeEntries(plan, taskIds) {
    const ids = Array.isArray(taskIds) && taskIds.length > 0 ? new Set(taskIds) : null
    return topologicalTaskOrder(plan.tasks ?? [])
      .filter(task => task.mode === 'worktree' && task.status === 'completed')
      .filter(task => (ids ? ids.has(task.id) : (task.integrationStatus !== INTEGRATION_TASK_STATUS.superseded && !task.supersededBy)))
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
    // Mark any superseded tasks (including `'blocked'` tasks with zero commits)
    // as `superseded` cleanly so they never wedge integration or validation.
    for (const candidate of plan.tasks ?? []) {
      if (typeof candidate.supersededBy === 'string' && candidate.supersededBy) {
        candidate.integrationStatus = INTEGRATION_TASK_STATUS.superseded
        candidate.conflictFiles = []
        candidate.scopeViolation = null
        if (plan.integration?.conflicts) delete plan.integration.conflicts[candidate.id]
      }
    }
    const entries = completedWorktreeEntries(plan, taskIds)
    if (entries.length === 0) {
      return { ...result, integrationBranch: plan.integration?.branch ?? null, integrationHead: plan.integration?.headSha ?? null }
    }

    // Resolve live branch tips first so conflict/out-of-scope fixes committed on
    // a task branch are picked up cleanly on retry.
    for (const entry of entries) {
      const liveHead = await resolveTaskHead(repo.topLevel, entry.task)
      if (liveHead) {
        entry.taskHead = liveHead
        if (entry.task.gitSummary) entry.task.gitSummary.head = liveHead
      }
    }

    const markSupersededByTask = (winnerTask, targetIntegration) => {
      if (!Array.isArray(winnerTask?.supersedesTaskIds) || winnerTask.supersedesTaskIds.length === 0) return
      for (const supId of winnerTask.supersedesTaskIds) {
        const supTask = (plan.tasks ?? []).find(t => t.id === supId)
        if (supTask) {
          supTask.integrationStatus = INTEGRATION_TASK_STATUS.superseded
          supTask.supersededBy = winnerTask.id
          supTask.conflictFiles = []
          supTask.scopeViolation = null
        }
        if (targetIntegration?.conflicts) delete targetIntegration.conflicts[supId]
      }
    }

    let integration = plan.integration
    let lockRunId = null
    try {
      for (const entry of entries) {
        const { task } = entry
        const head = entry.taskHead
        if (task.integrationStatus === INTEGRATION_TASK_STATUS.superseded || task.supersededBy) {
          task.integrationStatus = INTEGRATION_TASK_STATUS.superseded
          result.skipped.push({ taskId: entry.taskId, reason: `task đã được thay thế bởi ${task.supersededBy || 'fix task mới'}` })
          continue
        }
        if (!head) {
          result.skipped.push({ taskId: entry.taskId, reason: 'không có commit trên nhánh task' })
          continue
        }
        const recordedConflictHead = integration?.conflicts?.[entry.taskId]?.taskHead ?? null
        if (task.integrationStatus === INTEGRATION_TASK_STATUS.conflict
          && (!recordedConflictHead || head === recordedConflictHead)) {
          result.conflicts.push({
            taskId: entry.taskId,
            branch: entry.branch,
            files: Array.isArray(task.conflictFiles) ? [...task.conflictFiles] : [],
            message: 'task đã ở trạng thái conflict với cùng commit; hãy sửa/commit trên nhánh task hoặc thay thế bằng fix task rồi chạy mission_integrate lại',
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
          task.scopeViolation = null
          if (integration?.conflicts) delete integration.conflicts[entry.taskId]
          markSupersededByTask(task, integration)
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
          markSupersededByTask(task, integration)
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
    const blockedByIds = Array.isArray(task.blockedBy) ? task.blockedBy : []
    if (blockedByIds.length === 0) return null
    const byIdForDeps = new Map((plan.tasks ?? []).map(candidate => [candidate.id, candidate]))
    const deps = []
    const seenDeps = new Set()
    for (const depId of blockedByIds) {
      const chainSeen = new Set()
      let cur = byIdForDeps.get(depId)
      while (cur && !chainSeen.has(cur.id)) {
        chainSeen.add(cur.id)
        if (cur.status === 'completed') {
          if (cur.mode === 'worktree' && !seenDeps.has(cur.id)) {
            seenDeps.add(cur.id)
            deps.push(cur)
          }
          break
        }
        if (typeof cur.supersededBy === 'string' && cur.supersededBy) {
          cur = byIdForDeps.get(cur.supersededBy)
        } else {
          break
        }
      }
    }
    if (deps.length === 0) return null

    const rootCwd = cwdOf(agent)
    const repo = await inspectGitRepo(rootCwd)
    if (!repo.isGitRepo || repo.isBare || !repo.head) {
      return 'không xác định được Git repository/HEAD của Lead để chuẩn bị lineage cho task phụ thuộc'
    }
    const pending = []
    for (const dep of deps) {
      if (dep.integrationStatus === INTEGRATION_TASK_STATUS.superseded) continue
      if (dep.integrationStatus === INTEGRATION_TASK_STATUS.noChanges) continue
      if (dep.supersededBy) {
        const replacement = (plan.tasks ?? []).find(candidate => candidate.id === dep.supersededBy)
        if (replacement && replacement.status === 'completed'
          && (replacement.mode !== 'worktree'
            || replacement.integrationStatus === INTEGRATION_TASK_STATUS.integrated
            || replacement.integrationStatus === INTEGRATION_TASK_STATUS.noChanges)) {
          continue
        }
      }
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
    const result = await withPlanLock(sessionId, async () => {
      const plan = getPlan(agent)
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
      purgeQueuedMissionWakes(agent, plan)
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
    let startGen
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
      startGen = plan.generation
      // Validate fix-task `tool_groups` BEFORE mutating plan.tasks: block
      // Hard-Denylist, `core-dev` on readonly tasks, and unapproved Sensitive Groups.
      const fixCfg = safeConfigSnapshot(agent)
      const approvedMissionGroups = new Set([
        ...(Array.isArray(plan.capabilities?.toolGroups) ? plan.capabilities.toolGroups : []),
        ...(Array.isArray(plan.capabilityGrants)
          ? plan.capabilityGrants.filter(g => g?.target === 'all_workers').flatMap(g => g.addedToolGroups ?? [])
          : []),
      ])
      for (const rawItem of Array.isArray(tasks) ? tasks : []) {
        if (!rawItem || typeof rawItem !== 'object') continue
        const rawGroups = Array.isArray(rawItem.tool_groups ?? rawItem.toolGroups)
          ? (rawItem.tool_groups ?? rawItem.toolGroups).map(g => String(g ?? '').trim()).filter(Boolean)
          : []
        if (rawGroups.length === 0) continue
        const deniedHard = rawGroups.filter(isHardDeniedGroup)
        if (deniedHard.length > 0) {
          throw new Error(
            `Fix task "${rawItem.id ?? '?'}" yêu cầu nhóm tool thuộc Hard-Denylist: ${deniedHard.join(', ')}.`,
          )
        }
        const inferredMode = rawItem.mode
          || (Array.isArray(rawItem.write_scopes) && rawItem.write_scopes.length > 0 ? 'worktree' : 'readonly')
        if (inferredMode === 'readonly' && rawGroups.includes('core-dev')) {
          throw new Error(
            `Fix task readonly "${rawItem.id ?? '?'}" không được khai báo tool_groups "core-dev".`,
          )
        }
        const unapprovedSensitive = rawGroups.filter(g => isSensitiveGroup(g) && !approvedMissionGroups.has(g))
        if (unapprovedSensitive.length > 0 && fixCfg.leadAutoApproveSensitive !== true) {
          throw new Error(
            `Fix task "${rawItem.id ?? '?'}" yêu cầu nhóm nhạy cảm chưa được duyệt (${unapprovedSensitive.join(', ')}) khi leadAutoApproveSensitive=false. `
            + 'Hãy tạo fix task trước rồi gọi `mission_grant_capabilities` để xin xác nhận người dùng.',
          )
        }
      }
      added = appendFixTasks(plan, tasks, {
        at: now(),
        maxTotalTasks: Math.max(32, (fixCfg.maxMissionTasks ?? DEFAULT_MAX_MISSION_TASKS) * 2),
      })
      for (const t of added) {
        if (t.personaSlug && !t.personaName) {
          const expert = await lookupAgencyExpert(ctx, t.personaSlug).catch(() => null)
          if (expert) {
            t.personaName = expert.nameEn || expert.name || t.personaSlug
            t.personaEmoji = expert.emoji || '🧩'
          }
        }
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
      if (!Array.isArray(plan.planVersions)) plan.planVersions = []
      const versionEntry = {
        version: plan.planVersion,
        planHash: plan.planHash,
        approvedAt: plan.approvedAt,
        artifactName: `plan-v${plan.planVersion}.md`,
      }
      plan.planVersions = [
        ...plan.planVersions.filter(entry => entry?.version !== versionEntry.version),
        versionEntry,
      ].slice(-MAX_PLAN_VERSIONS)
      await persist(agent, plan)
    })
    // Best-effort Agent Teams Shared Task Board sync for newly appended fix tasks.
    try {
      const teams = await ensureTeamsEnabled(agent, undefined, { autoEnableTeams: safeConfigSnapshot(agent).autoEnableTeams })
      if (typeof teams?.createTask === 'function') {
        const idMap = new Map((plan.tasks ?? []).filter(t => t.teamTaskId).map(t => [t.id, t.teamTaskId]))
        for (const t of added) {
          if (!rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.generation !== startGen) break
          const created = await teams.createTask(agent, {
            subject: `[${t.id}] ${t.subject}`.slice(0, 200),
            description: String(t.description ?? '').slice(0, 16_000),
            writeScopes: t.writeScopes,
          })
          t.teamTaskId = created.id
          idMap.set(t.id, created.id)
        }
        if (typeof teams.updateTask === 'function') {
          for (const t of added) {
            if (!t.blockedBy?.length || !t.teamTaskId) continue
            const mappedBlockers = t.blockedBy.map(dep => idMap.get(dep)).filter(Boolean)
            if (!mappedBlockers.length) continue
            const latest = teams.getTask ? teams.getTask(agent, t.teamTaskId) : { revision: 1 }
            await teams.updateTask(agent, {
              taskId: t.teamTaskId,
              expectedRevision: latest.revision,
              action: 'set_dependencies',
              blockedBy: mappedBlockers,
            })
          }
        }
        await withPlanLock(sessionId, async () => {
          if (isCurrentPlan(agent, plan) && plan.generation === startGen) persist(agent, plan)
        })
      }
    } catch (error) {
      ctx.logger?.warn?.(`Mission: không đồng bộ được Shared Tasks cho fix task mới: ${error?.message || String(error)}`)
    }
    await Promise.resolve(syncRepoMirrorForPlan(agent, plan)).catch(() => {})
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
      const taskByIdAtStart = new Map((plan.tasks ?? []).map(t => [t.id, t]))
      const incomplete = (plan.tasks ?? []).filter(t => !isTaskResolvedHelper(t, taskByIdAtStart))
      const unresolvedBlocked = incomplete.filter(t => t.status === 'blocked')
      if (unresolvedBlocked.length > 0 && !budgetExhaustedAtStart) {
        throw new Error(
          `Còn ${unresolvedBlocked.length} task đang ở trạng thái blocked chưa được gỡ tắc hoặc supersede `
          + `(${unresolvedBlocked.map(t => `${t.id}[${t.blockInfo?.reasonCode ?? 'blocked'}]`).join(', ')}). `
          + 'Hãy xử lý task blocked (mission_grant_capabilities / expand_write_scopes / mission_add_fix_tasks với supersedes_task_ids) trước khi seal.',
        )
      }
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
        const taskByIdNow = new Map((plan.tasks ?? []).map(t => [t.id, t]))
        const allCompleted = (plan.tasks ?? []).every(t => isTaskResolvedHelper(t, taskByIdNow))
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

      if (cleanup.removed.length > 0 && isPlainObject(plan.worktrees)) {
        const removedSet = new Set(cleanup.removed)
        for (const [taskId, info] of Object.entries(plan.worktrees)) {
          const wtPath = info?.worktreeTop || info?.cwd
          if (wtPath && removedSet.has(wtPath)) delete plan.worktrees[taskId]
        }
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
        clearPendingWake(agent)
        purgeQueuedMissionWakes(agent, plan)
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
      // Restore Lead's full toolset & sync one-way `.mission/` seal mirror.
      disposeLeadIsolation(agent)
      await Promise.resolve(syncRepoMirrorForPlan(agent, plan)).catch(() => {})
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
    plan.pendingAskInFlight = false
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
  // Safe read-only inspection tools (`mission_git_inspect`, `mission_inspect_artifact`)
  // -------------------------------------------------------------------------

  function validateSafeGitRef(raw, label) {
    if (raw === undefined || raw === null || raw === '') return null
    const value = String(raw).trim()
    if (!value) return null
    if (value.startsWith('-') || value.includes('..') || !SAFE_GIT_REF_RE.test(value)) {
      throw new Error(`Tham số ${label} ("${value}") không phải git ref hợp lệ (không được bắt đầu bằng "-", chứa khoảng trắng hoặc "..").`)
    }
    return value
  }

  function validateSafeRelPath(raw) {
    if (raw === undefined || raw === null || raw === '') return null
    const value = String(raw).trim()
    if (!value) return null
    if (value.includes('\0') || isAbsolute(value) || value.startsWith('-')) {
      throw new Error(`Tham số path ("${value}") phải là đường dẫn tương đối hợp lệ trong repository.`)
    }
    const segments = value.split(/[\\/]/u)
    if (segments.includes('..')) {
      throw new Error(`Tham số path ("${value}") không được chứa "..".`)
    }
    return value
  }

  async function gitInspect(agent, args = {}) {
    const isLead = isMissionLead(agent)
    const tracked = isLead ? null : findMissionChild(agent)
    if (!isLead && !tracked?.isReadonly) {
      throw new Error('Chỉ phiên Lead hoặc tác vụ chỉ đọc (Scrutiny/Readonly/User Testing) trong Mission mới được dùng mission_git_inspect.')
    }
    const op = String(args?.op ?? '').trim()
    if (!VALID_GIT_INSPECT_OPS.has(op)) {
      throw new Error(`Thao tác git op "${op}" không hợp lệ; hỗ trợ: ${[...VALID_GIT_INSPECT_OPS].join(', ')}.`)
    }
    const ref = validateSafeGitRef(args?.ref, 'ref')
    const baseRef = validateSafeGitRef(args?.base_ref, 'base_ref')
    const safePath = validateSafeRelPath(args?.path)
    const limitRaw = args?.limit
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 ? Math.min(limitRaw, 100) : 20

    const plan = isLead ? getPlan(agent) : findPlanForTrackedChild(tracked)
    const target = String(args?.target ?? 'workspace').trim() || 'workspace'
    let targetCwd = null
    if (target === 'workspace') {
      targetCwd = isLead ? cwdOf(agent) : (tracked?.cwd || tracked?.integrationWorktree || plan?.integration?.worktreePath)
    } else if (target === 'integration') {
      targetCwd = tracked?.integrationWorktree ?? plan?.integration?.worktreePath ?? null
      if (!targetCwd || !existsSync(targetCwd)) {
        throw new Error('Integration worktree chưa tồn tại hoặc đã bị dọn; dùng target="workspace" để xem repo chính.')
      }
    } else {
      const wt = plan?.worktrees?.[target]
      const task = (plan?.tasks ?? []).find(t => t.id === target)
      targetCwd = wt?.worktreeTop ?? task?.worktree ?? null
      if (!targetCwd || !existsSync(targetCwd)) {
        throw new Error(`Không tìm thấy worktree đang tồn tại cho task "${target}".`)
      }
    }
    if (!targetCwd || !existsSync(targetCwd)) {
      throw new Error(`Không xác định được thư mục Git hợp lệ cho target "${target}".`)
    }

    // Non-Git / unborn-HEAD / missing-Git awareness: return clean structured JSON
    // instead of throwing raw `fatal: not a git repository` errors.
    const repoCheck = await inspectGitRepo(targetCwd)
    if (repoCheck.gitState !== 'ready') {
      const hint = repoCheck.gitState === 'no_git_binary'
        ? `Chưa cài đặt Git trên hệ thống (${gitInstallHintFor()}). Dùng công cụ đọc tệp trực tiếp thay vì mission_git_inspect.`
        : (repoCheck.gitState === 'unborn_head'
          ? 'Repository Git chưa có commit gốc (HEAD chưa tồn tại). Không gọi lại mission_git_inspect; hãy đọc tệp trực tiếp bằng read/glob/grep (hoặc mission_fs_inspect).'
          : (repoCheck.gitState === 'bare'
            ? 'Thư mục này là Git bare repository không có working tree.'
            : 'Thư mục này không phải Git repository. Không gọi lại mission_git_inspect; hãy dùng read, glob, grep (hoặc mission_fs_inspect nếu được bật) để kiểm tra tệp trực tiếp.'))
      return {
        ok: false,
        gitAvailable: false,
        gitState: repoCheck.gitState,
        hint,
        op,
        target,
        cwd: targetCwd,
        output: '',
        truncated: false,
      }
    }

    let argv
    if (op === 'status') {
      argv = ['status', '--short', '--branch', ...(safePath ? ['--', safePath] : [])]
    } else if (op === 'log') {
      const range = baseRef && ref ? `${baseRef}..${ref}` : (baseRef ? `${baseRef}..HEAD` : (ref || null))
      argv = ['log', `--max-count=${limit}`, '--oneline', '--decorate', ...(range ? [range] : []), ...(safePath ? ['--', safePath] : [])]
    } else if (op === 'diff') {
      const range = baseRef && ref ? `${baseRef}..${ref}` : (baseRef ? `${baseRef}..HEAD` : (ref || null))
      argv = ['diff', '--no-color', ...(range ? [range] : []), ...(safePath ? ['--', safePath] : [])]
    } else if (op === 'show') {
      argv = ['show', '--no-color', '--stat', '--patch', ref || 'HEAD', ...(safePath ? ['--', safePath] : [])]
    } else if (op === 'branch') {
      argv = ['branch', '-a', '-v', '--no-color']
    } else if (op === 'worktree_list') {
      argv = ['worktree', 'list', '--porcelain']
    } else {
      // changed_files
      if (baseRef || ref) {
        const range = baseRef && ref ? `${baseRef}..${ref}` : (baseRef ? `${baseRef}..HEAD` : `${ref}^..${ref}`)
        argv = ['diff', '--name-status', '-M', '-C', range, ...(safePath ? ['--', safePath] : [])]
      } else {
        argv = ['status', '--porcelain=v1', ...(safePath ? ['--', safePath] : [])]
      }
    }

    try {
      const gitBin = repoCheck.gitBinary || resolveGitBinary() || 'git'
      const pArgs = gitPlatformArgs()
      const { stdout, stderr } = await execFileAsync(gitBin, [...pArgs, '-C', targetCwd, ...argv], execFilePlatformOptions({
        env: buildGitEnv(),
        timeout: 15_000,
        maxBuffer: 512 * 1024,
      }))
      let output = String(stdout ?? '')
      if (!output.trim() && typeof stderr === 'string' && stderr.trim()) {
        output = stderr.trim()
      }
      let truncated = false
      if (Buffer.byteLength(output, 'utf8') > MAX_GIT_INSPECT_BYTES) {
        output = `${Buffer.from(output, 'utf8').subarray(0, MAX_GIT_INSPECT_BYTES).toString('utf8')}\n... [đã cắt bớt ở giới hạn 32KB]`
        truncated = true
      }
      return {
        ok: true,
        gitAvailable: true,
        gitState: 'ready',
        op,
        target,
        cwd: targetCwd,
        output,
        truncated,
      }
    } catch (error) {
      const detail = String(error?.stderr || error?.message || error).trim()
      throw new Error(`mission_git_inspect (${op}, target=${target}) thất bại: ${clipText(detail, 400)}`)
    }
  }

  async function fsInspect(agent, args = {}) {
    const isLead = isMissionLead(agent)
    const tracked = isLead ? null : findMissionChild(agent)
    if (!isLead && !tracked) {
      throw new Error('Chỉ phiên Lead hoặc tác vụ con đang hoạt động trong Mission mới được dùng mission_fs_inspect.')
    }
    const plan = isLead ? getPlan(agent) : findPlanForTrackedChild(tracked)
    const rootDir = isLead
      ? cwdOf(agent)
      : (tracked.cwd || tracked.integrationWorktree || tracked.worktreeTop || resolveRootCwdForSession(tracked.sessionId, plan))
    if (!rootDir || !existsSync(rootDir)) {
      throw new Error('Không xác định được thư mục workspace hợp lệ cho mission_fs_inspect.')
    }
    const allowedRoots = isLead
      ? [
        rootDir,
        plan?.artifactsDir,
        plan?.integration?.worktreePath,
        store.reportsDir,
      ].filter(p => typeof p === 'string' && p.trim())
      : [...tracked.allowedRoots]
    const spillContext = collectSpillContext(agent, tracked, plan)
    const readonlyDepRoots = isLead
      ? buildReadonlyDepRoots([rootDir])
      : (Array.isArray(tracked?.readonlyDepRoots) && tracked.readonlyDepRoots.length > 0
        ? tracked.readonlyDepRoots
        : DSH_PACKAGE_DEP_ROOTS)
    const doctorCwd = resolveCwdForTarget(agent) || rootDir
    const cachedDoctor = getCachedEnvironmentDoctor({ cwd: doctorCwd }) || getCachedEnvironmentDoctor({ cwd: rootDir })
    const res = await executeFsInspect({
      op: args?.op,
      targetPath: args?.path,
      rootDir,
      allowedRoots,
      readonlyDepRoots,
      ...spillContext,
      pattern: args?.pattern,
      include: args?.include,
      caseInsensitive: Boolean(args?.case_insensitive),
      offset: args?.offset,
      limit: args?.limit,
      maxResults: args?.max_results,
      systemRgPath: cachedDoctor?.systemRgPath ?? null,
    })
    return {
      ok: true,
      op: res.op,
      path: res.path,
      output: res.output,
      matches_count: res.matchesCount,
      truncated: res.truncated,
      engine: res.engine,
      ...(res.totalLines !== undefined ? { total_lines: res.totalLines } : {}),
    }
  }

  const firstCleanPath = (...candidates) => {
    for (const val of candidates) {
      if (typeof val === 'string' && val.trim()) return val.trim()
    }
    return null
  }

  const safeWdGet = (wdSvc, session) => {
    if (!session || typeof wdSvc?.get !== 'function') return null
    try {
      const val = wdSvc.get(session)
      return typeof val === 'string' && val.trim() ? val.trim() : null
    } catch {
      return null
    }
  }

  const extractWorkspaceEntityPath = entity => firstCleanPath(entity?.path, entity?.record?.path)

  const workspaceOwnsSession = (entity, sid) => {
    if (!entity || typeof entity !== 'object' || !sid) return false
    const ids = Array.isArray(entity.sessionIds)
      ? entity.sessionIds
      : (Array.isArray(entity.sessions) ? entity.sessions : null)
    if (!ids) return false
    return ids.some(entry => (typeof entry === 'string' ? entry === sid : entry?.id === sid))
  }

  function safeResolveService(routeCtx, name) {
    if (routeCtx && typeof routeCtx === 'object') {
      if (typeof routeCtx.get === 'function') {
        try {
          const val = routeCtx.get(name)
          if (val !== undefined) return val
        } catch { /* ignore uninjected Cordis lookup */ }
      } else if (routeCtx[name] !== undefined) {
        return routeCtx[name]
      }
    }
    try {
      return ctx.get(name)
    } catch {
      return undefined
    }
  }

  function resolveSessionWorkspaceRootSync(sessionId, routeCtx = null, { workspaceId = null } = {}) {
    const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
    const wsId = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null
    if (!sid && !wsId) return null
    const agentsSvc = safeResolveService(routeCtx, 'agents')
    const sessionsSvc = safeResolveService(routeCtx, 'sessions')
    const wdSvc = safeResolveService(routeCtx, 'workingDirectory')
    const wsReg = safeResolveService(routeCtx, 'workspaceRegistry')

    if (sid) {
      const liveAgent = typeof agentsSvc?.get === 'function' ? agentsSvc.get(sid) : null
      if (liveAgent) {
        const fromAgent = firstCleanPath(
          safeWdGet(wdSvc, liveAgent.session),
          liveAgent.session?.header?.cwd,
          liveAgent.session?.cwd,
          cwdOf(liveAgent),
        )
        if (fromAgent) return fromAgent
      }
      const liveSession = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sid) : null
      if (liveSession) {
        const fromSession = firstCleanPath(
          safeWdGet(wdSvc, liveSession),
          liveSession.header?.cwd,
          liveSession.cwd,
          liveSession.workingDirectory,
        )
        if (fromSession) return fromSession
      }
      const snapById = sessionsSvc?.list?.getSnapshot?.()?.byId
      const entry = snapById && Object.hasOwn(snapById, sid) ? snapById[sid] : null
      if (entry && typeof entry === 'object') {
        const fromSnap = firstCleanPath(
          entry.header?.cwd,
          entry.cwd,
          entry.workingDirectory,
          entry.workspaceRoot,
          entry.directory,
        )
        if (fromSnap) return fromSnap
      }
      if (typeof sessionsSvc?.list === 'function') {
        try {
          const listed = sessionsSvc.list()
          const found = Array.isArray(listed) ? listed.find(s => s?.id === sid) : null
          if (found) {
            const fromListed = firstCleanPath(
              safeWdGet(wdSvc, found),
              found.header?.cwd,
              found.cwd,
              found.workingDirectory,
            )
            if (fromListed) return fromListed
          }
        } catch { /* ignore */ }
      }
    }
    if (wsReg && wsId) {
      let wsEntity = null
      if (typeof wsReg.get === 'function') {
        try { wsEntity = wsReg.get(wsId) } catch { wsEntity = null }
      }
      if (!wsEntity && typeof wsReg.list === 'function') {
        try {
          const all = wsReg.list()
          wsEntity = Array.isArray(all) ? (all.find(w => w?.id === wsId) ?? null) : null
        } catch { /* ignore */ }
      }
      const fromWsId = extractWorkspaceEntityPath(wsEntity)
      if (fromWsId) return fromWsId
    }
    if (wsReg && sid && typeof wsReg.list === 'function') {
      try {
        const allWs = wsReg.list()
        const owner = Array.isArray(allWs) ? allWs.find(w => workspaceOwnsSession(w, sid)) : null
        const fromOwner = extractWorkspaceEntityPath(owner)
        if (fromOwner) return fromOwner
      } catch { /* ignore */ }
    }
    return sid ? resolveRootCwdForSession(sid) : null
  }

  async function resolveSessionWorkspaceRoot(sessionId, routeCtx = null, { workspaceId = null } = {}) {
    const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
    const wsId = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null
    if (!sid && !wsId) return null

    const agentsSvc = safeResolveService(routeCtx, 'agents')
    const sessionsSvc = safeResolveService(routeCtx, 'sessions')
    const wdSvc = safeResolveService(routeCtx, 'workingDirectory')
    const persistenceSvc = safeResolveService(routeCtx, 'sessionPersistence')
    const wsReg = safeResolveService(routeCtx, 'workspaceRegistry')

    let sessionKnownToHost = false

    // (a) Live agent
    if (sid) {
      const liveAgent = typeof agentsSvc?.get === 'function' ? agentsSvc.get(sid) : null
      if (liveAgent) {
        sessionKnownToHost = true
        const fromWd = safeWdGet(wdSvc, liveAgent.session)
        const wdIsOnlyDefault = Boolean(
          fromWd && wsId && !liveAgent.session?.header?.cwd && !liveAgent.session?.cwd
          && wdSvc?.defaultDirectory && fromWd === wdSvc.defaultDirectory,
        )
        const fromAgent = firstCleanPath(
          wdIsOnlyDefault ? null : fromWd,
          liveAgent.session?.header?.cwd,
          liveAgent.session?.cwd,
          wdIsOnlyDefault ? null : cwdOf(liveAgent),
        )
        if (fromAgent) return fromAgent
      }

      // (b) Live session
      const liveSession = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sid) : null
      if (liveSession) {
        sessionKnownToHost = true
        const fromWd = safeWdGet(wdSvc, liveSession)
        const wdIsOnlyDefault = Boolean(
          fromWd && wsId && !liveSession.header?.cwd && !liveSession.cwd && !liveSession.workingDirectory
          && wdSvc?.defaultDirectory && fromWd === wdSvc.defaultDirectory,
        )
        const fromSession = firstCleanPath(
          wdIsOnlyDefault ? null : fromWd,
          liveSession.header?.cwd,
          liveSession.cwd,
          liveSession.workingDirectory,
        )
        if (fromSession) return fromSession
      }

      // (c) Mock/store snapshot OR live `sessions.list()` array
      const snapById = sessionsSvc?.list?.getSnapshot?.()?.byId
      const entry = snapById && Object.hasOwn(snapById, sid) ? snapById[sid] : null
      if (entry && typeof entry === 'object') {
        sessionKnownToHost = true
        const fromSnap = firstCleanPath(
          entry.header?.cwd,
          entry.cwd,
          entry.workingDirectory,
          entry.workspaceRoot,
          entry.directory,
        )
        if (fromSnap) return fromSnap
      }
      if (typeof sessionsSvc?.list === 'function') {
        try {
          const listed = sessionsSvc.list()
          const found = Array.isArray(listed) ? listed.find(s => s?.id === sid) : null
          if (found) {
            sessionKnownToHost = true
            const fromWd = safeWdGet(wdSvc, found)
            const wdIsOnlyDefault = Boolean(
              fromWd && wsId && !found.header?.cwd && !found.cwd && !found.workingDirectory
              && wdSvc?.defaultDirectory && fromWd === wdSvc.defaultDirectory,
            )
            const fromListed = firstCleanPath(
              wdIsOnlyDefault ? null : fromWd,
              found.header?.cwd,
              found.cwd,
              found.workingDirectory,
            )
            if (fromListed) return fromListed
          }
        } catch { /* ignore */ }
      }

      // (d) Persisted session header (`sessionPersistence.stat(sessionId)`)
      if (typeof persistenceSvc?.stat === 'function') {
        try {
          const stored = await persistenceSvc.stat(sid)
          if (stored && typeof stored === 'object') {
            sessionKnownToHost = true
            const fromStored = firstCleanPath(stored.header?.cwd, stored.meta?.cwd, stored.cwd)
            if (fromStored) return fromStored
          }
        } catch { /* best-effort persistence lookup */ }
      }
    }

    // (e) Host WorkspaceRegistry (strictly server-side lookup by DSH WorkspaceId or session ownership)
    let cachedWorkspaces = null
    const listWorkspaces = () => {
      if (cachedWorkspaces !== null) return cachedWorkspaces
      if (typeof wsReg?.list === 'function') {
        try {
          const listed = wsReg.list()
          cachedWorkspaces = Array.isArray(listed) ? listed : []
        } catch {
          cachedWorkspaces = []
        }
      } else {
        cachedWorkspaces = []
      }
      return cachedWorkspaces
    }
    if (wsReg) {
      if (wsId) {
        let wsEntity = null
        if (typeof wsReg.get === 'function') {
          try { wsEntity = wsReg.get(wsId) } catch { wsEntity = null }
        }
        if (!wsEntity) {
          wsEntity = listWorkspaces().find(w => w?.id === wsId) ?? null
        }
        const fromWsId = extractWorkspaceEntityPath(wsEntity)
        if (fromWsId) return fromWsId
      }
      if (sid) {
        const owner = listWorkspaces().find(w => workspaceOwnsSession(w, sid)) ?? null
        if (owner) {
          sessionKnownToHost = true
          const fromOwner = extractWorkspaceEntityPath(owner)
          if (fromOwner) return fromOwner
        }
      }
    }

    // (f) In-memory active / hydrated Mission plan cwd
    if (sid) {
      const fromPlan = resolveRootCwdForSession(sid)
      if (fromPlan) return fromPlan
    }

    // (g) Safe server-configured fallback:
    //     - brand-new blank session with no workspaceId on a single-workspace Host
    //     - known Host session that still has no recorded cwd
    const singleWorkspace = !wsId && wsReg && listWorkspaces().length === 1 ? listWorkspaces()[0] : null
    if (singleWorkspace) {
      const fromSingle = firstCleanPath(extractWorkspaceEntityPath(singleWorkspace), wdSvc?.defaultDirectory)
      if (fromSingle) return fromSingle
    }
    if (sessionKnownToHost) {
      const fromDefault = firstCleanPath(wdSvc?.defaultDirectory)
      if (fromDefault) return fromDefault
    }
    return null
  }

  async function handleWorkspaceConfig(body, routeCtx = null) {
    if (!isPlainObject(body)) {
      return {
        status: 400,
        body: { ok: false, error: { code: 'mission-workspace-config/bad-request', message: 'body must be a JSON object' } },
      }
    }
    const action = typeof body.action === 'string' ? body.action.trim() : ''
    if (!['get', 'set', 'reset', 'doctor'].includes(action)) {
      return {
        status: 400,
        body: {
          ok: false,
          error: { code: 'mission-workspace-config/bad-request', message: 'action must be one of: get, set, reset, doctor' },
        },
      }
    }
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null
    const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : null
    if (!sessionId && !workspaceId) {
      return {
        status: 400,
        body: { ok: false, error: { code: 'mission-workspace-config/bad-request', message: 'sessionId is required' } },
      }
    }
    // Security boundary: NEVER accept a client-supplied host path; derive strictly server-side
    // from sessionId and/or a verified Host WorkspaceRegistry ID.
    const rawRoot = await resolveSessionWorkspaceRoot(sessionId, routeCtx, { workspaceId })
    const workspaceRoot = rawRoot ? canonicalizeWorkspaceRoot(rawRoot) : null
    if (!workspaceRoot) {
      return {
        status: 404,
        body: {
          ok: false,
          error: { code: 'mission-workspace-config/no-workspace', message: 'workspace root is unavailable for this session' },
        },
      }
    }

    let profile
    try {
      if (action === 'set') {
        if (!isPlainObject(body.overrides)) {
          return {
            status: 400,
            body: {
              ok: false,
              error: { code: 'mission-workspace-config/invalid', message: 'overrides must be a plain object' },
            },
          }
        }
        profile = workspaceConfigStore.setProfile(workspaceRoot, body.overrides)
      } else if (action === 'reset') {
        profile = workspaceConfigStore.resetProfile(workspaceRoot)
      } else {
        profile = workspaceConfigStore.getProfile(workspaceRoot)
      }
    } catch (error) {
      return {
        status: 400,
        body: {
          ok: false,
          error: { code: 'mission-workspace-config/invalid', message: error?.message || String(error) },
        },
      }
    }

    const globalConfig = globalConfigSnapshot()
    const workspaceOverrides = profile.overrides ?? {}
    const effectiveConfig = profile.hasWorkspaceProfile
      ? mergeWorkspaceConfig(globalConfig, workspaceOverrides)
      : globalConfig
    const forceDoctor = action === 'doctor' ? body.force !== false : Boolean(body.force)
    const targetAgent = sessionId ? (ctx.get('agents')?.get?.(sessionId) ?? null) : null
    const doctor = await runEnvironmentDoctor(ctx, {
      cwd: workspaceRoot,
      force: forceDoctor,
      agent: targetAgent,
      resolvePresetScope: resolveAgentPresetScope,
    })
    const fsFallbackActive = effectiveConfig.fsInspectFallback === 'always'
      ? true
      : (effectiveConfig.fsInspectFallback === 'off' ? false : Boolean(doctor.needsFsFallback))

    return {
      status: 200,
      body: {
        ok: true,
        sessionId,
        workspaceRoot,
        workspaceName: workspaceDisplayName(workspaceRoot),
        hasWorkspaceProfile: Boolean(profile.hasWorkspaceProfile),
        updatedAt: profile.updatedAt ?? null,
        globalConfig,
        workspaceOverrides,
        effectiveConfig,
        environment: {
          platform: doctor.platform,
          arch: doctor.arch,
          checkedAt: doctor.checkedAt,
          overall: doctor.overall,
          gitState: doctor.gitState,
          shellTool: doctor.shellTool,
          fsFallbackActive,
          needsFsFallback: doctor.needsFsFallback,
          systemRgPath: doctor.systemRgPath,
          checks: doctor.checks,
        },
      },
    }
  }

  async function inspectArtifact(agent, args = {}) {
    if (!isMissionLead(agent)) {
      throw new Error('Chỉ phiên Lead gốc trong Mission mới được dùng mission_inspect_artifact.')
    }
    const sessionId = agent.session.id
    if (!store.stateDir) {
      throw new Error('Mission storage chưa được cấu hình nên không có artifact để đọc.')
    }
    const plan = getPlan(agent)
    const kind = String(args?.kind ?? '').trim()
    let resolvedKind = kind
    let resolvedName = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : undefined

    if (kind === 'worker_report') {
      if (!resolvedName || !resolvedName.startsWith('worker-')) {
        throw new Error('kind="worker_report" yêu cầu name bắt đầu bằng "worker-" (ví dụ "worker-t1-a1.md").')
      }
      resolvedKind = 'report'
    } else if (kind === 'validator_report') {
      if (!resolvedName || (!resolvedName.startsWith('validator-') && !resolvedName.startsWith('candidate-'))) {
        throw new Error('kind="validator_report" yêu cầu name bắt đầu bằng "validator-" hoặc "candidate-" (ví dụ "validator-r1-a1.md").')
      }
      resolvedKind = 'report'
    } else if (kind === 'plan_version') {
      if (!resolvedName && Number.isInteger(plan?.planVersion) && plan.planVersion >= 1) {
        resolvedName = `plan-v${plan.planVersion}.md`
      }
      if (!resolvedName) {
        throw new Error('kind="plan_version" yêu cầu name dạng "plan-v1.md" (kế hoạch chưa có phiên bản đã duyệt).')
      }
    } else if (kind === 'plan' || kind === 'contract' || kind === 'tasks' || kind === 'knowledge' || kind === 'research') {
      resolvedName = undefined
    } else {
      throw new Error(`Loại artifact "${kind}" không hợp lệ; hỗ trợ: plan, plan_version, contract, tasks, knowledge, research, worker_report, validator_report.`)
    }

    const res = readArtifact(store.stateDir, {
      sessionId,
      kind: resolvedKind,
      name: resolvedName,
    })
    if (!res.ok) {
      const versionHint = kind === 'plan_version' && Array.isArray(plan?.planVersions) && plan.planVersions.length > 0
        ? ` Các phiên bản hiện có: ${plan.planVersions.map(v => v.artifactName).join(', ')}.`
        : ''
      throw new Error(`Không đọc được artifact "${kind}"${resolvedName ? ` (${resolvedName})` : ''}: ${res.error}.${versionHint}`)
    }
    const allLines = res.value.text.split(/\r?\n/)
    const totalLines = allLines.length
    const startLine = Number.isInteger(args?.offset) && args.offset >= 1 ? args.offset : 1
    const maxLines = Number.isInteger(args?.limit) && args.limit >= 1 ? Math.min(args.limit, 1000) : 200
    const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines)
    const truncated = (startLine - 1 + slice.length) < totalLines
    return {
      ok: true,
      kind,
      name: res.value.name,
      text: slice.join('\n'),
      total_lines: totalLines,
      truncated,
      ...(typeof res.value.updatedAt === 'number' ? { updated_at: res.value.updatedAt } : {}),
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
    if (plan.phase === 'planning' && plan.planningState === 'stalled') {
      plan.planningState = 'drafting'
      plan.planningBlockedReason = null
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

  async function runPlanningResearch(agent, args = {}, signal = undefined) {
    return runCuratorPlanningResearch(svc, agent, args, signal)
  }

  async function runPlanCritic(agent, candidatePlan, signal = undefined, opts = undefined) {
    // Link an advisory cancel (trackAdvisoryCritic) into this run's signal:
    // trackAdvisoryCritic registers AFTER runPlanCritic starts (plan-review
    // fires the promise), so combine lazily via the live registry entry.
    const sessionId = agent?.session?.id
    let effectiveSignal = signal
    const entry = sessionId ? advisoryCriticControllers.get(sessionId) : null
    if (entry?.controller?.signal) {
      effectiveSignal = signal ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal
    } else if (sessionId) {
      // Advisory path registers its controller synchronously right after the
      // promise is created; poll-free approach: create a linked controller
      // now and adopt it in trackAdvisoryCritic via this map entry.
      const controller = new AbortController()
      advisoryCriticControllers.set(sessionId, { controller, candidatePlanHash: candidatePlan?.planHash ?? null, promise: null })
      effectiveSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    }
    if (typeof planCritic === 'function') {
      return planCritic(svc, agent, candidatePlan, effectiveSignal, opts)
    }
    if (typeof planCriticModule.runPlanCritic === 'function') {
      return planCriticModule.runPlanCritic(svc, agent, candidatePlan, effectiveSignal, opts)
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
  }

  // Post-card advisory Critic tracking (ADR-0010): one AbortController per
  // session; cancel via /mission critic cancel or supersede/approve.
  const advisoryCriticControllers = new Map() // sessionId -> { controller, candidatePlanHash, promise }

  function trackAdvisoryCritic(agent, plan, promise, candidatePlanHash) {
    const sessionId = agent?.session?.id
    if (!sessionId || !promise) return
    const previous = advisoryCriticControllers.get(sessionId)
    if (previous && previous.promise) {
      try { previous.controller.abort() } catch { /* best-effort */ }
    }
    const controller = previous?.controller && !previous.signal?.aborted ? previous.controller : new AbortController()
    advisoryCriticControllers.set(sessionId, { controller, candidatePlanHash: candidatePlanHash ?? null, promise })
    if (plan) {
      plan.inFlightCritic = true
      plan.criticStartedAt = now()
    }
    Promise.resolve(promise).finally(() => {
      const current = advisoryCriticControllers.get(sessionId)
      if (current && current.controller === controller) {
        advisoryCriticControllers.delete(sessionId)
        if (plan) { plan.inFlightCritic = false; plan.criticStartedAt = null }
      }
    }).catch(() => {})
  }

  function hasInFlightCritic(agent) {
    const sessionId = agent?.session?.id
    return Boolean(sessionId && advisoryCriticControllers.has(sessionId))
  }

  function cancelInFlightCritic(agent, reason = 'cancelled') {
    const sessionId = agent?.session?.id
    if (!sessionId) return false
    const entry = advisoryCriticControllers.get(sessionId)
    const plan = getPlan(agent)
    if (!entry && !plan?.inFlightCritic) return false
    if (entry) {
      try { entry.controller.abort(new Error(`critic-cancelled:${reason}`)) } catch { try { entry.controller.abort() } catch { /* ignore */ } }
      advisoryCriticControllers.delete(sessionId)
    }
    if (plan) {
      plan.inFlightCritic = false
      plan.criticStartedAt = null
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
      try { persist(agent, plan) } catch { /* best-effort */ }
    }
  }

  function noteLeadTurnEnded(agent) {
    const plan = agent ? getPlan(agent) : undefined
    if (!plan || plan.phase !== 'planning' || plan.approved || plan.paused) return
    if (plan.inFlightReview || plan.inFlightCritic || plan.pendingAskInFlight) return
    if (plan.planningState === 'card_open' || plan.planningState === 'resumable') return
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

  async function grantCapabilities(agent, args = {}, exec = undefined) {
    if (!rootIsLive(agent)) throw new Error('Chỉ phiên Lead gốc mới được gọi mission_grant_capabilities.')
    const sessionId = agent.session.id
    const plan = getPlan(agent)
    if (!plan || !plan.approved || plan.phase === 'planning') {
      throw new Error('mission_grant_capabilities chỉ được dùng sau khi kế hoạch đã duyệt (phase executing/validating).')
    }
    if (plan.phase === 'completed') throw new Error('Mission này đã đóng; không thể cấp thêm năng lực.')
    if (plan.paused) throw new Error('Mission đang tạm dừng (/mission pause).')

    const target = typeof args?.target === 'string' ? args.target.trim() : ''
    const isLeadTarget = target === 'lead'
    const isAllWorkers = target === 'all_workers'
    const isTaskTarget = target.startsWith('task:') && target.length > 5
    if (!isLeadTarget && !isAllWorkers && !isTaskTarget) {
      throw new Error('target phải là "lead", "all_workers", hoặc "task:<taskId>".')
    }
    const targetTaskId = isTaskTarget ? target.slice(5) : null
    const targetTask = targetTaskId ? (plan.tasks ?? []).find(t => t.id === targetTaskId) : null
    if (isTaskTarget && !targetTask) {
      throw new Error(`Không tìm thấy task "${targetTaskId}" trong kế hoạch Mission.`)
    }

    const reason = typeof args?.reason === 'string' ? args.reason.trim() : ''
    if (!reason || reason.length > 1_000) {
      throw new Error('reason không được rỗng và tối đa 1.000 ký tự.')
    }

    const addToolGroups = [...new Set(
      (Array.isArray(args?.add_tool_groups) ? args.add_tool_groups : [])
        .filter(s => typeof s === 'string').map(s => s.trim()).filter(Boolean),
    )].slice(0, 32)
    const addTools = [...new Set(
      (Array.isArray(args?.add_tools) ? args.add_tools : [])
        .filter(s => typeof s === 'string').map(s => s.trim()).filter(Boolean),
    )].slice(0, 64)
    const addSkills = [...new Set(
      (Array.isArray(args?.add_skills) ? args.add_skills : [])
        .filter(s => typeof s === 'string').map(s => s.trim()).filter(Boolean),
    )].slice(0, 24)
    const setPersonaSlug = typeof args?.set_persona_slug === 'string' && args.set_persona_slug.trim()
      ? args.set_persona_slug.trim().slice(0, 120)
      : null

    if (addToolGroups.length === 0 && addTools.length === 0 && addSkills.length === 0 && !setPersonaSlug) {
      throw new Error('mission_grant_capabilities cần ít nhất một thay đổi (add_tool_groups, add_tools, add_skills, hoặc set_persona_slug).')
    }

    // 1. Unconditional Hard-Denylist check (never bypassable).
    const deniedGroups = addToolGroups.filter(isHardDeniedGroup)
    const deniedTools = addTools.filter(isHardDeniedTool)
    if (deniedGroups.length > 0 || deniedTools.length > 0) {
      const list = [...deniedGroups.map(g => `group:${g}`), ...deniedTools]
      throw new Error(
        `Từ chối cấp năng lực thuộc Hard-Denylist (cấm tuyệt đối trong Mission): ${list.join(', ')}.`,
      )
    }

    // 2. Prevent granting write/shell/mutating tools to readonly tasks.
    if (targetTask && targetTask.mode === 'readonly') {
      const badWriteGroups = addToolGroups.filter(g => g === 'core-dev')
      const badWriteTools = addTools.filter(isWriteOrMutatingTool)
      if (badWriteGroups.length > 0 || badWriteTools.length > 0) {
        const list = [...badWriteGroups.map(g => `group:${g}`), ...badWriteTools]
        throw new Error(
          `Task "${targetTask.id}" ở chế độ readonly; từ chối cấp công cụ ghi/shell: ${list.join(', ')}.`,
        )
      }
    }

    // 3. Sensitive Group Gate (`mcp:frida`, `mcp:windows`, `android`), strictly target-scoped!
    // Prior user grants for `task:t1` must NEVER bypass the Sensitive Gate for `lead`, `task:t2`, or `all_workers`.
    const matchingPriorGrants = (Array.isArray(plan.capabilityGrants) ? plan.capabilityGrants : []).filter(g =>
      g?.target === target || (isTaskTarget && g?.target === 'all_workers'))
    const alreadyApprovedGroups = new Set([
      ...(Array.isArray(plan.capabilities?.toolGroups) ? plan.capabilities.toolGroups : []),
      ...matchingPriorGrants.flatMap(g => g.addedToolGroups ?? []),
    ])
    const alreadyApprovedTools = new Set([
      ...(Array.isArray(plan.capabilities?.extraTools) ? plan.capabilities.extraTools : []),
      ...matchingPriorGrants.flatMap(g => g.addedTools ?? []),
    ])
    const newlySensitiveGroups = addToolGroups.filter(g => isSensitiveGroup(g) && !alreadyApprovedGroups.has(g))
    const newlySensitiveTools = addTools.filter(t => isSensitiveTool(t) && !alreadyApprovedTools.has(t))
    const needsUserApproval = (newlySensitiveGroups.length > 0 || newlySensitiveTools.length > 0)
      && safeConfigSnapshot(agent).leadAutoApproveSensitive !== true

    let grantedBy = 'lead'
    if (needsUserApproval) {
      const interaction = ctx.get('userQuestions')
      if (typeof interaction?.ask !== 'function') {
        throw new Error(
          `Yêu cầu cấp nhóm/công cụ nhạy cảm (${[...newlySensitiveGroups, ...newlySensitiveTools].join(', ')}) `
          + 'nhưng dịch vụ xác nhận người dùng (userQuestions) không khả dụng và leadAutoApproveSensitive=false.',
        )
      }
      const sensitiveDesc = [
        ...(newlySensitiveGroups.length ? [`Nhóm nhạy cảm: ${newlySensitiveGroups.map(g => `\`${g}\``).join(', ')}`] : []),
        ...(newlySensitiveTools.length ? [`Công cụ nhạy cảm: ${newlySensitiveTools.map(t => `\`${t}\``).join(', ')}`] : []),
        `Đối tượng: \`${target}\``,
        `Lý do từ Lead: ${reason}`,
      ].join('\n')

      let answer
      plan.grantPromptInFlight = true
      try {
        answer = await interaction.ask({
          questions: [{
            id: GRANT_QUESTION_ID,
            header: 'Xác nhận mở rộng năng lực nhạy cảm',
            question: `Lead yêu cầu mở khóa năng lực nhạy cảm cho \`${target}\`. Anh có đồng ý cấp quyền này?`,
            detail: sensitiveDesc,
            options: [
              { label: GRANT_APPROVE_LABEL, description: 'Cấp quyền và ghi nhận vào nhật ký kiểm toán Mission.' },
              { label: GRANT_DENY_LABEL, description: 'Giữ nguyên bộ năng lực hiện tại.' },
            ],
          }],
          agent,
          signal: exec?.signal,
        })
      } catch (cause) {
        const code = cause && typeof cause === 'object' ? cause.code : undefined
        if (code === 'ASK_TIMED_OUT') {
          return {
            status: 'timed_out',
            granted: false,
            target,
            message: 'Yêu cầu xác nhận cấp năng lực nhạy cảm đã hết thời gian chờ; giữ nguyên quyền hiện tại.',
          }
        }
        if (code === 'ASK_CANCELLED') {
          return {
            status: 'denied',
            granted: false,
            target,
            message: 'Người dùng đã đóng thẻ xác nhận cấp năng lực nhạy cảm; từ chối mở rộng.',
          }
        }
        throw cause
      } finally {
        plan.grantPromptInFlight = false
      }

      const item = answer?.answers?.find(entry => entry?.id === GRANT_QUESTION_ID)
      const approved = item?.selected?.length === 1 && item.selected[0] === GRANT_APPROVE_LABEL && item.custom === undefined
      if (!approved) {
        return {
          status: 'denied',
          granted: false,
          target,
          message: 'Người dùng từ chối cấp năng lực nhạy cảm; giữ nguyên quyền hiện tại.',
        }
      }
      grantedBy = 'user'
    }

    // 4. Resolve optional Agency persona metadata.
    let expertMeta = null
    if (setPersonaSlug) {
      expertMeta = await lookupAgencyExpert(ctx, setPersonaSlug).catch(() => null)
    }

    // 5. Apply mutation, audit log, catalog recomputation, Lead restriction refresh, artifacts & repo mirror.
    const rootCwd = cwdOf(agent)
    const catalog = await discoverCapabilitiesCatalog(ctx, rootCwd, exec?.signal, { scope: agent }).catch(() => null)
    const grantId = `grant-${token().slice(0, 8)}`
    const grantRecord = {
      id: grantId,
      at: new Date(now()).toISOString(),
      target,
      grantedBy,
      addedToolGroups: [...addToolGroups],
      addedTools: [...addTools],
      addedSkills: [...addSkills],
      personaSlug: setPersonaSlug,
      reason,
    }

    await withPlanLock(sessionId, async () => {
      if (closed || !rootIsLive(agent) || !isCurrentPlan(agent, plan) || plan.phase === 'completed') {
        throw new Error('Trạng thái Mission đã thay đổi trước khi áp dụng cấp năng lực.')
      }
      const cfg = safeConfigSnapshot(agent)
      if (!isPlainObject(plan.capabilities)) {
        plan.capabilities = {
          mode: cfg.toolIsolation ?? 'strict',
          toolGroups: [],
          extraTools: [],
          skills: [],
          hiddenGroups: [],
          reason: null,
        }
      }
      // Keep `plan.capabilities.{toolGroups,extraTools,skills}` strictly as the
      // plan-approved Mission baseline so target-scoped grants (`lead` or `task:<id>`)
      // NEVER leak onto sibling tasks or Lead. Target-specific grants live in
      // `plan.capabilityGrants[]` (and on `targetTask` for task-scoped grants).
      if (targetTask) {
        targetTask.toolGroups = [...new Set([...(targetTask.toolGroups ?? []), ...addToolGroups])]
        targetTask.skills = [...new Set([...(targetTask.skills ?? []), ...addSkills])]
        if (setPersonaSlug) {
          targetTask.personaSlug = setPersonaSlug
          targetTask.personaName = expertMeta?.nameEn || expertMeta?.name || setPersonaSlug
          targetTask.personaEmoji = expertMeta?.emoji || '🧩'
        }
      } else if (isAllWorkers) {
        for (const t of plan.tasks ?? []) {
          if (t.mode === 'readonly') {
            t.toolGroups = [...new Set([...(t.toolGroups ?? []), ...addToolGroups.filter(g => g !== 'core-dev')])]
          } else {
            t.toolGroups = [...new Set([...(t.toolGroups ?? []), ...addToolGroups])]
          }
          t.skills = [...new Set([...(t.skills ?? []), ...addSkills])]
          if (setPersonaSlug && t.status !== 'completed') {
            t.personaSlug = setPersonaSlug
            t.personaName = expertMeta?.nameEn || expertMeta?.name || setPersonaSlug
            t.personaEmoji = expertMeta?.emoji || '🧩'
          }
        }
      }

      if (!Array.isArray(plan.capabilityGrants)) plan.capabilityGrants = []
      plan.capabilityGrants.push(grantRecord)

      const grantIsGitReady = isGitReadyForAgent(agent)
      const grantFsInspectActive = isFsInspectActiveFor(agent)
      const activeLeadTools = buildRoleAllowlist('lead_executing', {
        plan,
        catalog,
        isGitReady: grantIsGitReady,
        fsInspectActive: grantFsInspectActive,
      })
      const taskToolsUnion = expandToolAllowlist({
        groups: [
          ...(plan.tasks ?? []).flatMap(t => t.toolGroups ?? []),
          ...plan.capabilityGrants.flatMap(g => g.addedToolGroups ?? []),
        ],
        extraTools: plan.capabilityGrants.flatMap(g => g.addedTools ?? []),
        catalog,
        readonly: false,
      }).allow
      plan.capabilities = computeCapabilitiesSummary({
        mode: plan.capabilities.mode ?? cfg.toolIsolation ?? 'strict',
        activeToolNames: [...new Set([...activeLeadTools, ...taskToolsUnion])],
        toolGroups: plan.capabilities.toolGroups,
        extraTools: plan.capabilities.extraTools,
        skills: plan.capabilities.skills,
        catalog,
        isGitReady: grantIsGitReady,
        fsInspectActive: grantFsInspectActive,
        reason: plan.capabilities.reason ?? null,
      })

      persist(agent, plan)
      syncMissionArtifacts(agent, plan, 'plan')
    })

    if (isLeadTarget) {
      await applyLeadIsolation(agent, plan, 'lead_executing')
    }
    await Promise.resolve(syncRepoMirrorForPlan(agent, plan)).catch(() => {})

    const parts = [
      ...(addToolGroups.length ? [`tool_groups=[${addToolGroups.join(', ')}]`] : []),
      ...(addTools.length ? [`tools=[${addTools.join(', ')}]`] : []),
      ...(addSkills.length ? [`skills=[${addSkills.join(', ')}]`] : []),
      ...(setPersonaSlug ? [`persona=${setPersonaSlug}`] : []),
    ]
    return {
      status: 'granted',
      granted: true,
      granted_by: grantedBy,
      grant_id: grantId,
      target,
      added_tool_groups: addToolGroups,
      added_tools: addTools,
      added_skills: addSkills,
      ...(setPersonaSlug ? { persona_slug: setPersonaSlug } : {}),
      message: `Đã cấp năng lực (${parts.join('; ')}) cho \`${target}\` (duyệt bởi ${grantedBy}, id=${grantId}). Lý do: ${reason}`,
    }
  }

  // -------------------------------------------------------------------------
  // Module wiring
  // -------------------------------------------------------------------------

  // Dynamic `tools/change` refresh (F-18, ADR-0009): when an MCP server
  // connects/disconnects or any tool layer mutates mid-mission, refresh the
  // capability catalog and re-apply Lead restriction so late-connecting MCP
  // groups become visible and disconnected names never throw
  // unknown-tool on the next `tools.restrict`. Debounced + error-contained
  // by `subscribeToolsChange` (`host-adapter.js`); torn down on dispose().
  let toolsChangeUnsubscribe = null
  let toolsChangeRefreshInFlight = false
  async function refreshCatalogOnToolsChange() {
    if (closed || toolsChangeRefreshInFlight) return
    toolsChangeRefreshInFlight = true
    try {
      for (const [agent, plan] of [...plans.entries()]) {
        if (closed || !rootIsLive(agent)) continue
        if (!plan || plan.phase === 'completed') continue
        const role = plan.phase === 'planning' ? 'lead_planning' : 'lead_executing'
        await applyLeadIsolation(agent, plan, role).catch(() => {})
        if (closed) break
      }
    } catch (error) {
      ctx.logger?.warn?.(`Mission: tools/change catalog refresh lỗi: ${error?.message || String(error)}`)
    } finally {
      toolsChangeRefreshInFlight = false
    }
  }
  try {
    toolsChangeUnsubscribe = subscribeToolsChange(ctx, () => refreshCatalogOnToolsChange(), {
      logger: ctx?.logger,
    })
  } catch {
    toolsChangeUnsubscribe = null
  }

  const svc = {
    ctx,
    config,
    now,
    probeHostModuleIdentity: (probeCtx = null) => probeHostModuleIdentity({
      ctx: probeCtx ?? ctx,
      logger: ctx?.logger,
    }),
    store,
    workspaceConfigStore,
    explicitMaxValidationRounds,
    defaultMaxValidationRounds,
    defaultValidationBudgetScope,
    planningResearchTimeoutMs,
    planCriticTimeoutMs,
    transientRetryOptions,
    getTrackedChildError,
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
    effectiveConfigFor,
    getWorkspaceProfileFor,
    isFsInspectActiveFor,
    shouldAdmitFsInspect,
    isGitReadyForAgent,
    usable,
    isCurrentPlan,
    resolveWorktreeRoot,
    maybeRunLazyGc,
    artifactsFor,
    recordPlanningResearch,
    runPlanCritic,
    trackAdvisoryCritic,
    cancelInFlightCritic,
    hasInFlightCritic,
    noteLeadTurnEnded,
    noteLeadPlanningActivity,
    syncMissionArtifacts,
    syncRepoMirrorForPlan,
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
    trackMissionChild,
    untrackMissionChild,
    applyLeadIsolation,
    disposeLeadIsolation,
    registerPendingChildIsolation,
    clearPendingChildIsolation,
    disposeChildIsolation,
    setChildWrapUpNotice,
    purgeQueuedMissionWakes,
    recordRecentJob,
    claimTerminalSettlement,
    hasChildEscalation,
    consumeChildEscalation,
    armJobDeadline,
    finish,
    stopJob,
    enqueueLeadWake,
    prepareWorktreeLineage,
    readyTasksOf,
    // Budgeted dispatch (F-01): every worker/validator/research/critic spawn
    // goes through the Mission activation budget with bounded backpressure.
    // Tests that inject a custom `dispatch` keep their fake untouched.
    dispatch: dispatchWithBudget,
    activationBudget,
    canSteerChild,
    releaseActivationBudgetToken,
    releaseActivationBudgetTokenNow,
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
    isMissionReadonlyChild,
    isMissionWorkerChild,
    isCapabilityCuratorChild,
    recordChildEscalation,
    isGitReadyForAgent,
    shouldAdmitFsInspect,
    isFsInspectActiveFor,
    renderMissionPolicy,
    checkToolGuard,
    onToolResult,
    onAgentCreated,
    trackMissionChild,
    untrackMissionChild,
    markGuardInstalled,
    isGuardInstalled,
    renderPromptContext,
    proposePlan,
    dispatchTasks,
    integrateTasks,
    runValidator,
    addFixTasks,
    completeMission,
    gitInspect,
    fsInspect,
    inspectArtifact,
    searchCatalog,
    runPlanningResearch,
    runPlanCritic,
    cancelInFlightCritic,
    hasInFlightCritic,
    noteLeadTurnEnded,
    noteLeadPlanningActivity,
    grantCapabilities,
    getLiveActivity,
    runStallWatchdogTick,
    isStallWatchdogActive: () => stallWatchdogTimer !== null,
    resolveSessionWorkspaceRoot,
    handleWorkspaceConfig,
    workspaceConfigStore,
    safeConfigSnapshot,
    effectiveConfigFor,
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
    // Host module-identity self-probe (ADR-0009): verifies the imported
    // `@deepseek-ai/dsh-scope` / `@deepseek-ai/dsh-session` copies resolve
    // to the host install tree (dual-copy guard, F-09/F-16). Surfaced via
    // `/mission doctor` so a mismatch is loud instead of silent blindness.
    probeHostModuleIdentity: (probeCtx = null) => probeHostModuleIdentity({
      ctx: probeCtx ?? ctx,
      logger: ctx?.logger,
    }),
    refreshCatalogOnToolsChange,
    disposeChildBounded,
  }
}

// Locally imported names that are only needed by reference, kept explicit to
// avoid pulling the whole util module into hot paths.
