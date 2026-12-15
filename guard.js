// Capability-based tool guard policies for Mission roles + report_path containment.
//
// DSH's `tools.guard` hook is the only monotonic enforcement point the plugin
// has: a guard can deny a call but never grant one. This module keeps the
// policies pure and synchronous so they are easy to test and safe to evaluate
// on every tool invocation.
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import {
  canonicalPathSync,
  canonicalPathWithMissingTailSync,
  isAbsoluteCrossPlatform,
  isPathInsideCrossPlatform,
  matchDshSpillFilePath,
  normalizePathCrossPlatform,
  stripWinExtendedPrefix,
} from './platform.js'

/** Tools a read-only Worker or read-only Validator may call (fail-closed). */
export const READONLY_ALLOWED_TOOLS = Object.freeze(new Set([
  // File inspection (path arguments are contained to the child's workspace).
  'read',
  'read_image',
  'glob',
  'grep',
  // Mission safe read-only Git & FS inspection (zero shell).
  'mission_git_inspect',
  'mission_fs_inspect',
  // Mnemon read-only memory lookups.
  'mnemon_recall',
  'mnemon_document_search',
  'mnemon_related',
  // Network / knowledge, read-only.
  'web_search',
  'web_fetch',
  'skill',
  // Structured output reporting (required by DSH outputSchema on Validators).
  'structured_output',
  // Agent-local progress checklist (writes only to own session todo/write events).
  'todo_write',
  // Presentation + ordinary read-only inspection.
  'present',
  'list_agents',
  'list_subagent_models',
  'get_goal',
  // Session/job/Cordis inspection.
  'session_search',
  'session_trace',
  'session_event_read',
  'session_event_search',
  'session_event_trace',
  'job_list',
  'job_output',
  'cordis_inspect_list',
  'cordis_inspect_query',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
]))

/** Argument names that carry a filesystem path for read-only tools. */
export const READONLY_PATH_ARGS = Object.freeze({
  read: ['file_path'],
  read_image: ['file_path'],
  glob: ['path'],
  grep: ['path'],
  mission_fs_inspect: ['path'],
})

/** Tool names that must never run on a read-only child, even if allowlisted by mistake. */
export const READONLY_DENIED_TOOLS = Object.freeze(new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'notebook_edit',
  'create_file',
  'delete_file',
  'multi_edit',
  'write_file',
  'edit_file',
  'patch_file',
  'move_file',
  'rename_file',
  'mkdir',
  'create_worktree',
  'working_directory',
  'bash',
  'bash_persistent',
  'pwsh',
  'pwsh_persistent',
  'execute',
  'shell',
  'run_command',
  'terminal',
  'terminal_open',
  'terminal_send',
  'terminal_signal',
  'terminal_close',
  'subagent',
  'subagent_fork',
  'spawn_subagent',
  'create_agent',
  'workflow',
  'plugin_manager',
  'exit_plan_mode',
  'summon_expert',
  'summon_experts',
  'summon_expert_team',
  'interrupt_agent',
  'send_message',
  'wait_agent',
  'team_task_create',
  'team_task_update',
  'job_kill',
  'schedule_create',
  'schedule_edit',
  'office_convert',
  'office_recalculate',
  'office_render',
  'load_workspace_dependencies',
]))

/** Goal tools Mission owns while a Goal is attached. */
export const GOAL_MUTATING_TOOLS = Object.freeze(new Set([
  'create_goal',
  'update_goal',
  'complete_goal',
  'clear_goal',
  'disarm_goal',
]))

const PLANNING_EXPLICIT_DENY = new Set([
  ...READONLY_DENIED_TOOLS,
  'mission_dispatch',
  'mission_integrate',
  'mission_validate',
  'mission_add_fix_tasks',
  'mission_complete',
  'mission_grant_capabilities',
  'mission_worker_escalate',
])

const PLANNING_SAFE_TOOLS = new Set([
  ...READONLY_ALLOWED_TOOLS,
  'mission_critic_plan',
  'mission_propose_plan',
  'mission_git_inspect',
  'mission_inspect_artifact',
  'mission_catalog_search',
  'mission_planning_research',
  'ask_user_question',
])

const PLANNING_MUTATING_RE = /(?:^|_)(?:write|edit|create|delete|remove|update|apply|patch|move|rename|mkdir|install|uninstall|exec|execute|shell|kill|send|interrupt|spawn|dispatch|complete)(?:_|$)/iu
const PLANNING_SHELL_RE = /(?:bash|pwsh|terminal|shell)/iu

/**
 * True when `child` is the same path as `parent` or lives underneath it.
 * Cross-platform aware (handles Windows drive casing, `\\?\` prefixes, mixed `/` and `\`).
 * Purely lexical; callers must additionally resolve symlinks when the target exists.
 */
export function isPathInside(child, parent, opts = undefined) {
  return isPathInsideCrossPlatform(child, parent, {
    allowEqual: true,
    ...(opts && typeof opts === 'object' ? opts : {}),
  })
}

function denial(reason, name, code) {
  return { reason, info: { name, code } }
}

/**
 * Reject any symlink component between `root` and `target`, and require the
 * target to stay lexically inside the root. Missing components are allowed to
 * remain missing so the underlying read tool reports its own ENOENT.
 */
export function assertNoSymlinkWithin(root, target) {
  const resolvedRoot = resolve(root)
  const resolvedTarget = resolve(target)
  if (!isPathInside(resolvedTarget, resolvedRoot)) {
    throw new Error(`Đường dẫn "${target}" nằm ngoài thư mục được phép "${resolvedRoot}".`)
  }
  const rel = relative(resolvedRoot, resolvedTarget)
  if (!rel) return
  let cursor = resolvedRoot
  for (const part of rel.split(/[\\/]/)) {
    if (!part) continue
    cursor = resolve(cursor, part)
    let st
    try {
      st = lstatSync(cursor)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Đường dẫn "${target}" chứa symlink "${cursor}"; Mission từ chối đi theo symlink.`)
    }
  }
}

const RAW_TRAVERSAL_SEG_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/

function isSpillReadEligible(toolName, args) {
  if (toolName === 'read' || toolName === 'read_image' || toolName === 'grep') return true
  if (toolName === 'mission_fs_inspect') {
    const op = typeof args?.op === 'string' ? args.op.trim() : ''
    return op === 'read' || op === 'grep'
  }
  return false
}

function resolveGuardTargetPath(value, baseRoot, platform = process.platform) {
  const clean = stripWinExtendedPrefix(String(value ?? '').trim())
  if (platform === process.platform) {
    return isAbsolute(clean) ? resolve(clean) : resolve(baseRoot, clean)
  }
  const pathMod = platform === 'win32' ? win32 : posix
  const normVal = platform === 'win32' ? clean.replaceAll('/', '\\') : clean.replaceAll('\\', '/')
  if (isAbsoluteCrossPlatform(clean, platform)) {
    return pathMod.normalize(normVal)
  }
  const normBase = platform === 'win32'
    ? stripWinExtendedPrefix(String(baseRoot ?? '')).replaceAll('/', '\\')
    : stripWinExtendedPrefix(String(baseRoot ?? '')).replaceAll('\\', '/')
  return pathMod.resolve(normBase, normVal)
}

function hasAnySpillOption({ spillRoot, spillRoots, spillSessionIds, allowDshSpillRead }) {
  if (Boolean(allowDshSpillRead)) return true
  if (typeof spillRoot === 'string' && spillRoot.trim()) return true
  if (Array.isArray(spillRoots) && spillRoots.some(s => typeof s === 'string' && s.trim())) return true
  if (spillSessionIds) {
    for (const id of spillSessionIds) {
      if (typeof id === 'string' && id.trim()) return true
    }
  }
  return false
}

/**
 * Validate path arguments of an allowlisted read-only tool against the child's
 * allowed roots, optional read-only dependency roots (`node_modules`), and
 * strictly-scoped read-only DSH spill files (`<tmpdir>/dsh-spill-<rand>/session-<hash>/<file>`).
 * Symlinks whose canonical target stays strictly inside an allowed root are
 * permitted; any symlink escaping outside allowed roots (or any symlink inside
 * spill directories) is rejected. Handles Windows 8.3 short paths (`HUNGPV~1`)
 * via native realpath canonicalization.
 * @returns {string|undefined} denial reason
 */
const NODE_MODULES_SEG_RE = /(?:^|[\\/])node_modules(?:$|[\\/])/iu
const DSH_DEP_PKG_RE = /(?:^|[\\/])node_modules[\\/]@deepseek-ai(?:$|[\\/])/iu

export function hasNodeModulesSegment(targetPath) {
  return typeof targetPath === 'string' && NODE_MODULES_SEG_RE.test(targetPath)
}

export function isApprovedDshDepRoot(rootPath) {
  return typeof rootPath === 'string' && DSH_DEP_PKG_RE.test(rootPath)
}

function resolveAllowedNmList(entries, baseRoots, { realpathFn = null, platform = process.platform } = {}) {
  const out = []
  if (!Array.isArray(entries)) return out
  const bases = Array.isArray(baseRoots) && baseRoots.length > 0 ? baseRoots : [process.cwd()]
  for (const rawEntry of entries) {
    if (typeof rawEntry !== 'string' || !rawEntry.trim()) continue
    const clean = rawEntry.trim()
    if (isAbsoluteCrossPlatform(clean, platform)) {
      out.push(...uniqueResolvedRoots([clean], { realpathFn, platform }))
    } else {
      for (const b of bases) {
        out.push(...uniqueResolvedRoots([resolveGuardTargetPath(clean, b, platform)], { realpathFn, platform }))
      }
    }
  }
  return [...new Set(out)]
}

function isApprovedNodeModulesTarget(target, {
  allowedNodeModulesPaths = [],
  approvedDepRoots = [],
  baseRoot = null,
  platform = process.platform,
} = {}) {
  if (isApprovedDshDepRoot(target)) return true
  const pathOpts = { platform }
  const anchor = typeof baseRoot === 'string' && baseRoot ? baseRoot : target
  for (const rawAllowed of [...(Array.isArray(allowedNodeModulesPaths) ? allowedNodeModulesPaths : []), ...(Array.isArray(approvedDepRoots) ? approvedDepRoots : [])]) {
    if (typeof rawAllowed !== 'string' || !rawAllowed.trim()) continue
    const clean = isAbsoluteCrossPlatform(rawAllowed.trim(), platform)
      ? rawAllowed.trim()
      : resolveGuardTargetPath(rawAllowed.trim(), anchor, platform)
    if (isPathInside(target, clean, pathOpts)) {
      return true
    }
  }
  return false
}

function checkNodeModulesPatternArg(toolName, args, {
  allowedNodeModulesPaths = [],
  allowNodeModulesReads = false,
} = {}) {
  if (allowNodeModulesReads) return undefined
  if (toolName !== 'glob' && toolName !== 'grep' && toolName !== 'mission_fs_inspect') return undefined
  if (!args || typeof args !== 'object') return undefined
  const allowedList = Array.isArray(allowedNodeModulesPaths) ? allowedNodeModulesPaths : []
  for (const key of ['pattern', 'include']) {
    const raw = args[key]
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('!')) continue
    if (!NODE_MODULES_SEG_RE.test(trimmed)) continue
    if (isApprovedDshDepRoot(trimmed)) continue
    const explicitlyAllowed = allowedList.some(entry => typeof entry === 'string' && entry.trim() && trimmed.includes(entry.trim()))
    if (!explicitlyAllowed) {
      return `Mission từ chối "${toolName}": không được thăm dò bên trong node_modules/ qua "${key}" khi không có trong danh sách đường dẫn được duyệt của kế hoạch.`
    }
  }
  return undefined
}

/**
 * Standalone guard blocking exploratory `node_modules/` reads across Scrutiny
 * and Worker read tools unless targeting approved DSH host dependency roots or
 * paths explicitly declared in `allowedNodeModulesPaths`.
 * @returns {{reason: string, info: {name: string, code: string}}|undefined}
 */
export function checkNodeModulesRead(toolName, args, {
  allowedRoots = [],
  allowedNodeModulesPaths = [],
  approvedDepRoots = [],
  allowNodeModulesReads = false,
  platform = process.platform,
} = {}) {
  if (allowNodeModulesReads) return undefined
  const patternReason = checkNodeModulesPatternArg(toolName, args, { allowedNodeModulesPaths, allowNodeModulesReads })
  if (patternReason) {
    return denial(patternReason, 'MissionNodeModulesReadError', 'MISSION_NODE_MODULES_READ_DENIED')
  }
  const keys = READONLY_PATH_ARGS[toolName]
  if (!keys || !args || typeof args !== 'object') return undefined
  const baseRoot = Array.isArray(allowedRoots) && typeof allowedRoots[0] === 'string' && allowedRoots[0].trim()
    ? allowedRoots[0].trim()
    : process.cwd()
  const resolvedAllowed = resolveAllowedNmList(allowedNodeModulesPaths, [baseRoot], { platform })
  const resolvedApprovedDeps = uniqueResolvedRoots(Array.isArray(approvedDepRoots) ? approvedDepRoots : [], { platform })
  for (const key of keys) {
    const rawVal = args[key]
    if (typeof rawVal !== 'string' || !rawVal.trim()) continue
    const target = resolveGuardTargetPath(rawVal, baseRoot, platform)
    if (!hasNodeModulesSegment(target) && !hasNodeModulesSegment(rawVal)) continue
    if (isApprovedNodeModulesTarget(target, { allowedNodeModulesPaths: resolvedAllowed, approvedDepRoots: resolvedApprovedDeps, baseRoot, platform })) continue
    return denial(
      `Mission từ chối "${toolName}": không được đọc thăm dò bên trong node_modules/ ("${rawVal}") nếu đường dẫn không nằm trong danh sách phụ thuộc được duyệt.`,
      'MissionNodeModulesReadError',
      'MISSION_NODE_MODULES_READ_DENIED',
    )
  }
  return undefined
}

export function checkReadonlyPathArgs(toolName, args, allowedRoots, {
  readonlyDepRoots = [],
  allowedNodeModulesPaths = [],
  approvedDepRoots = [],
  restrictNodeModules = false,
  blockWorkspaceNodeModules = true,
  allowNodeModulesReads = false,
  spillRoot = null,
  spillRoots = [],
  spillSessionIds = null,
  allowDshSpillRead = false,
  platform = process.platform,
  tempDir = undefined,
  realpathFn = null,
  lstatFn = null,
} = {}) {
  const nmPatternReason = checkNodeModulesPatternArg(toolName, args, { allowedNodeModulesPaths, allowNodeModulesReads })
  if (nmPatternReason) return nmPatternReason
  const keys = toolName === 'working_directory' ? ['cd'] : READONLY_PATH_ARGS[toolName]
  if (!keys || !args || typeof args !== 'object') return undefined
  const pathOpts = { platform }
  const roots = uniqueResolvedRoots(Array.isArray(allowedRoots) ? allowedRoots : [], { realpathFn, platform })
  const depRoots = uniqueResolvedRoots(Array.isArray(readonlyDepRoots) ? readonlyDepRoots : [], { realpathFn, platform })
  const resolvedApprovedDeps = uniqueResolvedRoots(Array.isArray(approvedDepRoots) ? approvedDepRoots : [], { realpathFn, platform })
  const resolvedAllowedNm = resolveAllowedNmList(allowedNodeModulesPaths, roots, { realpathFn, platform })
  const allRoots = [...new Set([...roots, ...depRoots])]
  if (roots.length === 0) return `Mission từ chối "${toolName}": không xác định được thư mục được phép của tác vụ chỉ đọc.`
  const spillEnabled = isSpillReadEligible(toolName, args)
    && hasAnySpillOption({ spillRoot, spillRoots, spillSessionIds, allowDshSpillRead })
  const canInspectReal = typeof realpathFn === 'function' || platform === process.platform
  const doLstat = typeof lstatFn === 'function' ? lstatFn : (platform === process.platform ? lstatSync : null)

  const checkNmAccess = (candidatePath, { isWorkspace }) => {
    if (allowNodeModulesReads || !hasNodeModulesSegment(candidatePath)) return undefined
    if (isApprovedNodeModulesTarget(candidatePath, {
      allowedNodeModulesPaths: resolvedAllowedNm,
      approvedDepRoots: resolvedApprovedDeps,
      platform,
    })) {
      return undefined
    }
    if (isWorkspace ? blockWorkspaceNodeModules : restrictNodeModules) {
      return `Mission từ chối "${toolName}": không được đọc thăm dò bên trong node_modules/ ("${candidatePath}"). Chỉ đọc mã nguồn dự án hoặc đường dẫn phụ thuộc được duyệt.`
    }
    return undefined
  }

  for (const key of keys) {
    const value = args[key]
    if (typeof value !== 'string' || !value.trim()) continue
    if (value.includes('\0')) {
      return `Mission từ chối "${toolName}": đường dẫn chứa ký tự null không hợp lệ.`
    }
    const target = resolveGuardTargetPath(value, roots[0], platform)
    const inWorkspaceRoot = roots.some(root => isPathInside(target, root, pathOpts))
    const inDepRoot = !inWorkspaceRoot && depRoots.some(root => isPathInside(target, root, pathOpts))
    if (!inWorkspaceRoot && !inDepRoot) {
      if (spillEnabled) {
        const spillCheck = matchDshSpillFilePath(value, {
          platform,
          tempDir,
          spillRoot,
          spillRoots,
          allowedSessionIds: spillSessionIds,
          allowAnySession: Boolean(allowDshSpillRead),
          realpathFn,
          lstatFn,
        })
        if (spillCheck.matched) continue
        if (spillCheck.reason === 'symlink' || spillCheck.reason === 'symlink_escape' || spillCheck.reason === 'symlink_or_not_dir') {
          return `Mission từ chối "${toolName}": đường dẫn "${value}" trỏ ra ngoài thư mục spill được phép qua symlink.`
        }
      }
      // Handle Windows 8.3 short-path aliases (e.g. `HUNGPV~1`) or canonical OS root aliases
      // pointing strictly into an allowed workspace/dep root (never external symlinks or `..` traversal).
      if (canInspectReal && !RAW_TRAVERSAL_SEG_RE.test(stripWinExtendedPrefix(value))) {
        const canonTarget = resolveRealpathWithMissingTail(target, { realpathFn, platform })
        if (canonTarget) {
          const canonInWorkspace = roots.some(candidate => isPathInside(canonTarget, candidate, pathOpts))
          const canonInDep = !canonInWorkspace && depRoots.some(candidate => isPathInside(canonTarget, candidate, pathOpts))
          if (canonInWorkspace || canonInDep) {
            let isExternalSymlink = false
            if (doLstat) {
              try {
                isExternalSymlink = doLstat(target).isSymbolicLink()
              } catch { /* ENOENT ok */ }
            }
            if (!isExternalSymlink) {
              if (canonInDep && hasSensitiveComponent(canonTarget)) {
                return `Mission từ chối "${toolName}": đường dẫn "${value}" trỏ tới tệp nhạy cảm trong thư mục phụ thuộc.`
              }
              continue
            }
          }
        }
      }
      return `Mission từ chối "${toolName}": đường dẫn "${value}" nằm ngoài workspace được phép của tác vụ chỉ đọc.`
    }
    if (inDepRoot && hasSensitiveComponent(target)) {
      return `Mission từ chối "${toolName}": đường dẫn "${value}" trỏ tới tệp nhạy cảm trong thư mục phụ thuộc.`
    }
    const nmDirectReason = checkNmAccess(target, { isWorkspace: inWorkspaceRoot })
    if (nmDirectReason) return nmDirectReason
    if (!canInspectReal) continue
    try {
      let real = null
      const realFn = typeof realpathFn === 'function'
        ? realpathFn
        : (typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync)
      try {
        const rawReal = realFn(target)
        real = typeof rawReal === 'string' && rawReal ? stripWinExtendedPrefix(rawReal) : null
      } catch (error) {
        if (error?.code === 'ENOENT') {
          real = resolveRealpathWithMissingTail(target, { realpathFn, platform })
        } else {
          throw error
        }
      }
      if (real) {
        const realInWorkspace = roots.some(candidate => isPathInside(real, candidate, pathOpts))
        const realInDep = !realInWorkspace && depRoots.some(candidate => isPathInside(real, candidate, pathOpts))
        if (!realInWorkspace && !realInDep) {
          return `Mission từ chối "${toolName}": đường dẫn "${value}" trỏ ra ngoài workspace được phép qua symlink.`
        }
        if (realInDep && hasSensitiveComponent(real)) {
          return `Mission từ chối "${toolName}": đường dẫn "${value}" trỏ tới tệp nhạy cảm qua symlink.`
        }
        const nmRealReason = checkNmAccess(real, { isWorkspace: realInWorkspace })
        if (nmRealReason) return nmRealReason
        if (allRoots.length === 0) {
          return `Mission từ chối "${toolName}": không xác định được thư mục được phép của tác vụ chỉ đọc.`
        }
      }
    } catch (error) {
      return `Mission từ chối "${toolName}": ${error?.message || String(error)}`
    }
  }
  return undefined
}

function buildReadonlyHint({ isShell = false, isGitReady = true, fsInspectActive = false } = {}) {
  const fsLead = fsInspectActive ? '`mission_fs_inspect`, ' : ''
  const gitPart = isGitReady !== false ? ', `mission_git_inspect` (status/log/diff/show/branch)' : ''
  const gitListPart = isGitReady !== false ? ', `mission_git_inspect`' : ''
  if (isShell) {
    return `Hãy dùng ${fsLead}\`read\`, \`glob\`, \`grep\` (chỉ nhận \`{ pattern, path?, include? }\`)${gitPart} hoặc \`working_directory\` (không đối số) thay vì shell.`
  }
  return `Các công cụ được phép: ${fsLead}\`read\`, \`read_image\`, \`glob\`, \`grep\`${gitListPart}, \`working_directory\` (đọc cwd), \`structured_output\`, \`web_search\`, \`web_fetch\`.`
}

/** Tools counted against the Plan Critic hard read-call cap (`18`). */
export const PLAN_CRITIC_READ_BUDGET_TOOLS = Object.freeze(new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'mission_git_inspect',
  'mission_fs_inspect',
  'mnemon_recall',
  'mnemon_document_search',
  'mnemon_related',
]))

/**
 * Enforce the runtime read-call ceiling on `planning_critic` while always
 * permitting `structured_output` and `working_directory`.
 * @returns {{reason: string, info: {name: string, code: string}}|undefined}
 */
export function checkPlanCriticReadBudget(toolName, readCallsCount = 0, maxReadCalls = 18) {
  if (!PLAN_CRITIC_READ_BUDGET_TOOLS.has(toolName)) return undefined
  const limit = Number.isSafeInteger(maxReadCalls) && maxReadCalls > 0 ? maxReadCalls : 18
  const used = Number.isFinite(readCallsCount) && readCallsCount >= 0 ? readCallsCount : 0
  if (used >= limit) {
    return denial(
      `Plan Critic đã đạt hạn mức đọc kiểm tra (${limit} lượt). `
      + 'Hãy DỪNG đọc thêm tệp và gọi ngay `structured_output` dựa trên các bằng chứng đã xác minh.',
      'MissionCriticReadBudgetError',
      'MISSION_CRITIC_READ_BUDGET_EXCEEDED',
    )
  }
  return undefined
}

/** Tools counted against the Scrutiny Validator Zero-Inbox read-call budget. */
export const SCRUTINY_READ_BUDGET_TOOLS = PLAN_CRITIC_READ_BUDGET_TOOLS
export const DEFAULT_SCRUTINY_SOFT_READ_LIMIT = 50
export const DEFAULT_SCRUTINY_HARD_READ_LIMIT = 85

/**
 * Compute Scrutiny Validator soft warning & hard read ceilings (Zero-Inbox read budget).
 */
export function computeScrutinyReadBudget({
  changedFilesCount = 0,
  softLimit = DEFAULT_SCRUTINY_SOFT_READ_LIMIT,
  hardLimit = DEFAULT_SCRUTINY_HARD_READ_LIMIT,
} = {}) {
  const safeSoft = Number.isSafeInteger(softLimit) && softLimit > 0 ? softLimit : DEFAULT_SCRUTINY_SOFT_READ_LIMIT
  const safeHardBase = Number.isSafeInteger(hardLimit) && hardLimit > 0 ? hardLimit : DEFAULT_SCRUTINY_HARD_READ_LIMIT
  const changed = Number.isFinite(changedFilesCount) && changedFilesCount > 0 ? Math.trunc(changedFilesCount) : 0
  const effectiveHard = Math.max(safeSoft, safeHardBase)
  return {
    softLimit: Math.min(safeSoft, effectiveHard),
    hardLimit: effectiveHard,
    changedFilesCount: changed,
  }
}

export function getScrutinyReadBudgetStatus(readCallsCount = 0, opts = {}) {
  const { softLimit, hardLimit } = computeScrutinyReadBudget(opts)
  const used = Number.isFinite(readCallsCount) && readCallsCount >= 0 ? Math.trunc(readCallsCount) : 0
  return {
    used,
    softLimit,
    hardLimit,
    softExceeded: used >= softLimit,
    hardExceeded: used >= hardLimit,
    remaining: Math.max(0, hardLimit - used),
  }
}

/**
 * Enforce the Zero-Inbox read-call ceiling on `validator_scrutiny` while ALWAYS
 * permitting `structured_output`, `todo_write`, and `working_directory`.
 * @returns {{reason: string, info: {name: string, code: string}}|undefined}
 */
export function checkScrutinyReadBudget(
  toolName,
  readCallsCount = 0,
  maxReadCallsOrOpts = DEFAULT_SCRUTINY_HARD_READ_LIMIT,
) {
  if (!SCRUTINY_READ_BUDGET_TOOLS.has(toolName)) return undefined
  const rawMax = typeof maxReadCallsOrOpts === 'object' && maxReadCallsOrOpts !== null
    ? (maxReadCallsOrOpts.hardLimit ?? maxReadCallsOrOpts.maxReadCalls)
    : maxReadCallsOrOpts
  const limit = Number.isSafeInteger(rawMax) && rawMax > 0 ? rawMax : DEFAULT_SCRUTINY_HARD_READ_LIMIT
  const used = Number.isFinite(readCallsCount) && readCallsCount >= 0 ? readCallsCount : 0
  if (used >= limit) {
    return denial(
      `Scrutiny Validator đã đạt giới hạn đọc kiểm tra (${limit} lượt, Zero-Inbox enforcement). `
      + 'Hãy DỪNG đọc thêm tệp và gọi ngay `structured_output` dựa trên git diff và các assertion đã kiểm chứng.',
      'MissionScrutinyReadBudgetError',
      'MISSION_SCRUTINY_READ_BUDGET_EXCEEDED',
    )
  }
  return undefined
}

/**
 * Policy for read-only Workers and read-only Validators: strict allowlist,
 * default-deny for unknown/MCP/delegation/shell/mutation tools.
 * Read-only `working_directory()` (no `cd`, or `cd` inside `allowedRoots`) is permitted.
 * @returns {{reason: string, info: {name: string, code: string}}|undefined}
 */
export function checkReadonlyTool(toolName, args, {
  allowedRoots = [],
  readonlyDepRoots = [],
  allowedNodeModulesPaths = [],
  approvedDepRoots = [],
  restrictNodeModules = false,
  blockWorkspaceNodeModules = true,
  allowNodeModulesReads = false,
  extraAllowedTools = null,
  spillRoot = null,
  spillRoots = [],
  spillSessionIds = null,
  allowDshSpillRead = false,
  isGitReady = true,
  fsInspectActive = false,
  platform = process.platform,
  tempDir = undefined,
  realpathFn = null,
  lstatFn = null,
} = {}) {
  if (toolName === 'working_directory') {
    const cd = args && typeof args === 'object' ? args.cd : undefined
    if (cd === undefined || cd === null || cd === '') return undefined
    const pathReason = checkReadonlyPathArgs('working_directory', args, allowedRoots, { platform, realpathFn, lstatFn })
    if (pathReason) {
      return denial(pathReason, 'MissionReadonlyPathGuardError', 'MISSION_READONLY_PATH_DENIED')
    }
    return undefined
  }
  const extraAllowed = extraAllowedTools instanceof Set
    ? extraAllowedTools.has(toolName)
    : (Array.isArray(extraAllowedTools) ? extraAllowedTools.includes(toolName) : false)
  if (READONLY_DENIED_TOOLS.has(toolName) || (!READONLY_ALLOWED_TOOLS.has(toolName) && !extraAllowed)) {
    const isShell = toolName === 'bash' || toolName === 'bash_persistent'
      || toolName === 'pwsh' || toolName === 'pwsh_persistent' || toolName === 'shell'
    const hint = buildReadonlyHint({ isShell, isGitReady, fsInspectActive })
    return denial(
      `Mission từ chối: tác vụ chỉ đọc không được phép sử dụng công cụ "${toolName}". `
      + `Chỉ các công cụ đọc/khảo sát đã được allowlist mới được chạy. ${hint}`,
      'MissionReadonlyGuardError',
      'MISSION_READONLY_DENIED',
    )
  }
  const pathReason = checkReadonlyPathArgs(toolName, args, allowedRoots, {
    readonlyDepRoots,
    allowedNodeModulesPaths,
    approvedDepRoots,
    restrictNodeModules,
    blockWorkspaceNodeModules,
    allowNodeModulesReads,
    spillRoot,
    spillRoots,
    spillSessionIds,
    allowDshSpillRead,
    platform,
    tempDir,
    realpathFn,
    lstatFn,
  })
  if (pathReason) {
    return denial(pathReason, 'MissionReadonlyPathGuardError', 'MISSION_READONLY_PATH_DENIED')
  }
  return undefined
}

/**
 * Combined Scrutiny Validator guard: enforces Zero-Inbox read budget AND
 * blocks exploratory `node_modules/` reads (except DSH host package roots and
 * explicitly approved `allowedNodeModulesPaths`), while keeping `structured_output`,
 * `todo_write`, and `working_directory` unblocked.
 */
export function checkScrutinyTool(toolName, args, opts = {}) {
  const budgetDenial = checkScrutinyReadBudget(
    toolName,
    opts?.readCallsCount ?? 0,
    opts?.maxReadCalls ?? DEFAULT_SCRUTINY_HARD_READ_LIMIT,
  )
  if (budgetDenial) return budgetDenial
  return checkReadonlyTool(toolName, args, {
    ...opts,
    restrictNodeModules: opts?.restrictNodeModules ?? true,
    blockWorkspaceNodeModules: opts?.blockWorkspaceNodeModules ?? true,
  })
}

/**
 * Shell tools permitted for the User Testing Validator when it runs inside the
 * mission integration worktree.
 */
export const USER_TESTING_SHELL_TOOLS = Object.freeze(new Set(['bash', 'pwsh', 'bash_persistent', 'pwsh_persistent']))

/**
 * Commands that would mutate the checkout or cross the isolation boundary are
 * rejected even though the validator runs in a writable worktree. The list
 * stays deliberately conservative: only verification commands are in scope.
 */
export const USER_TESTING_DENIED_COMMAND_RE = new RegExp([
  String.raw`\bgit\s+(?:push|commit|reset|checkout|switch|clean|merge|rebase|cherry-pick|revert|stash|add|tag|remote|worktree|update-ref|config|filter-branch|branch\s+-[dD])\b`,
  String.raw`\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*f?`,
  String.raw`\b(?:sudo|su|chmod|chown|chgrp|mount|umount)\b`,
  String.raw`\b(?:cp|mv|mkdir|rmdir|touch|truncate|dd|ln|tee)\b`,
  String.raw`\bsed\s+-i`,
  String.raw`\bperl\s+-[a-zA-Z]*i`,
  String.raw`\b(?:npm|yarn|pnpm)\s+(?:install|i|add|remove|uninstall)\b`,
  String.raw`\bpip3?\s+install\b`,
  String.raw`\b(?:curl|wget)\b[^\n]*(?:-o|-O)\b`,
  String.raw`(?<![=>])>{1,2}\s*(?!\/dev\/null(?=$|[\s;&|)]))(?!=)(?!-?\d+(?=$|[\s)"';,\]\}&|]))[^\s&|]`,
].join('|'), 'iu')

function shellCommandOf(args) {
  if (!args || typeof args !== 'object') return null
  for (const key of ['command', 'cmd', 'script', 'commandLine', 'CommandLine', 'input']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value
    if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value.join(' ')
  }
  return null
}

const UT_DENIED_COMMANDS = new Set([
  'sudo', 'su', 'chmod', 'chown', 'chgrp', 'mount', 'umount',
  'cp', 'mv', 'mkdir', 'rmdir', 'touch', 'truncate', 'dd', 'ln', 'tee',
  // Windows & PowerShell mutating cmdlets, aliases, and utilities
  'md',
  'set-content', 'sc', 'add-content', 'ac', 'out-file',
  'new-item', 'ni', 'remove-item', 'ri', 'del', 'erase', 'rd',
  'copy-item', 'cpi', 'copy', 'move-item', 'mi', 'move',
  'rename-item', 'ren', 'rni', 'clear-content', 'clc', 'tee-object',
  'set-item', 'si', 'set-itemproperty', 'sp',
  'clear-item', 'cli', 'clear-itemproperty', 'clp',
  'remove-itemproperty', 'rp', 'new-itemproperty',
  'rename-itemproperty', 'rnp',
  'set-acl', 'icacls', 'takeown', 'attrib', 'robocopy', 'xcopy', 'mklink',
  'export-csv', 'epcsv', 'export-clixml', 'compress-archive', 'expand-archive',
  'restart-service', 'stop-service', 'start-service', 'sasv', 'spsv',
  'stop-process', 'spps', 'kill', 'taskkill',
])

const UT_DENIED_GIT_SUBCMDS = new Set([
  'push', 'commit', 'reset', 'checkout', 'switch', 'clean', 'merge', 'rebase',
  'cherry-pick', 'revert', 'stash', 'add', 'tag', 'remote', 'worktree',
  'update-ref', 'config', 'filter-branch',
])

const UT_DENIED_PKG_SUBCMDS = new Set([
  'install', 'i', 'add', 'remove', 'uninstall', 'rm', 'up', 'update', 'upgrade', 'link', 'unlink', 'ci',
])

const UT_WRAPPER_COMMANDS = new Set(['env', 'command', 'time', 'nice', 'nohup', 'timeout', 'stdbuf'])

function isNullRedirSink(target) {
  return /^(?:\/dev\/null|nul|\$null)$/i.test(String(target ?? '').trim())
}

function isFdOrNullRedirSink(target) {
  return /^(?:\d+|-|\/dev\/null|nul|\$null)$/i.test(String(target ?? '').trim())
}

function unquoteShellWord(word, { isPwsh = false } = {}) {
  let out = ''
  let quote = null
  for (let i = 0; i < word.length; i++) {
    const ch = word[i]
    if (quote === "'") {
      if (isPwsh && ch === "'" && word[i + 1] === "'") {
        out += "'"
        i++
      } else if (ch === "'") {
        quote = null
      } else {
        out += ch
      }
    } else if (quote === '"') {
      if (isPwsh) {
        if (ch === '`' && i + 1 < word.length) {
          out += word[++i]
        } else if (ch === '"') {
          quote = null
        } else {
          out += ch
        }
      } else if (ch === '\\' && i + 1 < word.length) {
        out += word[++i]
      } else if (ch === '"') {
        quote = null
      } else {
        out += ch
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (isPwsh && ch === '`' && i + 1 < word.length) {
      out += word[++i]
    } else if (!isPwsh && ch === '\\' && i + 1 < word.length) {
      out += word[++i]
    } else {
      out += ch
    }
  }
  return out
}

function cmdBasename(word, { isPwsh = false } = {}) {
  const clean = unquoteShellWord(word, { isPwsh })
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const base = (slash >= 0 ? clean.slice(slash + 1) : clean).toLowerCase()
  return base.replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '')
}

function findPwshHereStringEnd(command, startAfterOpenLine, quoteChar) {
  let pos = startAfterOpenLine
  const n = command.length
  while (pos < n) {
    const nl = command.indexOf('\n', pos)
    const end = nl === -1 ? n : nl
    const line = command.slice(pos, end).replace(/\r$/, '')
    if (line === `${quoteChar}@`) {
      return nl === -1 ? n : nl + 1
    }
    pos = nl === -1 ? n : nl + 1
  }
  return n
}

function matchPwshHereStringStart(command, idx) {
  if (command[idx] !== '@') return null
  const q = command[idx + 1]
  if (q !== "'" && q !== '"') return null
  let j = idx + 2
  while (j < command.length && (command[j] === ' ' || command[j] === '\t')) j++
  if (command[j] === '\r') j++
  if (command[j] !== '\n') return null
  return { quoteChar: q, bodyStart: j + 1 }
}

function extractSubshells(command, { isPwsh = false } = {}) {
  const nested = []
  let quote = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (isPwsh && !quote) {
      const hs = matchPwshHereStringStart(command, i)
      if (hs) {
        const endPos = findPwshHereStringEnd(command, hs.bodyStart, hs.quoteChar)
        if (hs.quoteChar === '"') {
          // Double-quoted PowerShell here-strings can interpolate `$(...)` subexpressions.
          const body = command.slice(hs.bodyStart, endPos)
          nested.push(...extractSubshells(body, { isPwsh: true }))
        }
        i = endPos - 1
        continue
      }
    }
    if (quote === "'") {
      if (isPwsh && ch === "'" && command[i + 1] === "'") {
        i++
        continue
      }
      if (ch === "'") quote = null
      continue
    }
    if (isPwsh) {
      if (ch === '`') {
        i++
        continue
      }
    } else if (ch === '\\') {
      i++
      continue
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"'
      continue
    }
    if (ch === "'" && !quote) {
      quote = "'"
      continue
    }
    if (ch === '$' && command[i + 1] === '(' && command[i + 2] !== '(') {
      let depth = 1
      let j = i + 2
      let innerQ = null
      while (j < command.length && depth > 0) {
        const c = command[j]
        if (innerQ === "'") {
          if (isPwsh && c === "'" && command[j + 1] === "'") j++
          else if (c === "'") innerQ = null
        } else if (isPwsh && c === '`') {
          j++
        } else if (!isPwsh && c === '\\') {
          j++
        } else if (c === '"') {
          innerQ = innerQ === '"' ? null : '"'
        } else if (c === "'" && !innerQ) {
          innerQ = "'"
        } else if (!innerQ) {
          if (c === '(') depth++
          else if (c === ')') depth--
        }
        j++
      }
      if (depth === 0) {
        nested.push(command.slice(i + 2, j - 1))
        i = j - 1
      }
      continue
    }
    if (!isPwsh && ch === '`') {
      let j = i + 1
      while (j < command.length && command[j] !== '`') {
        if (command[j] === '\\') j++
        j++
      }
      if (j < command.length) {
        nested.push(command.slice(i + 1, j))
        i = j
      }
    }
  }
  return nested
}

/**
 * Quote-, heredoc-, and PowerShell-aware shell command inspector for User Testing Validator.
 * Ignores `>` comparisons, `->` annotations, and command-like words inside
 * quoted strings (`node -e "..."`), POSIX heredocs (`python3 - <<'EOF'`), or
 * PowerShell here-strings (`@'...'@` / `@"..."@`), while catching shell-level
 * file redirections and mutating commands on both POSIX (`bash`) and Windows (`pwsh`).
 * @returns {string|null} denial detail when denied, or `null` when allowed
 */
export function inspectUserTestingShellCommand(command, depth = 0, { shell = null, platform = process.platform } = {}) {
  if (typeof command !== 'string' || !command.trim()) return 'lệnh rỗng'
  if (depth > 4) return null

  const isPwsh = shell === 'pwsh' || (shell !== 'bash' && platform === 'win32')

  const clauses = []
  let current = []
  const pendingHeredocs = []
  let i = 0
  const n = command.length

  const pushClause = () => {
    if (current.length > 0) {
      clauses.push(current)
      current = []
    }
  }

  const skipHeredocBodies = () => {
    while (pendingHeredocs.length > 0 && i < n) {
      const { delim, stripTabs } = pendingHeredocs.shift()
      while (i < n) {
        const lineEnd = command.indexOf('\n', i)
        const end = lineEnd === -1 ? n : lineEnd
        const line = command.slice(i, end).replace(/\r$/, '')
        i = lineEnd === -1 ? n : lineEnd + 1
        const compared = stripTabs ? line.replace(/^\t+/, '') : line
        if (compared === delim) break
      }
    }
  }

  const readWord = () => {
    let start = i
    let quote = null
    while (i < n) {
      const ch = command[i]
      if (quote === "'") {
        if (isPwsh && ch === "'" && command[i + 1] === "'") {
          i += 2
          continue
        }
        if (ch === "'") quote = null
        i++
      } else if (quote === '"') {
        if (isPwsh) {
          if (ch === '`' && i + 1 < n) i += 2
          else {
            if (ch === '"') quote = null
            i++
          }
        } else if (ch === '\\' && i + 1 < n) {
          i += 2
        } else {
          if (ch === '"') quote = null
          i++
        }
      } else {
        if (ch === "'" || ch === '"') {
          quote = ch
          i++
        } else if (isPwsh && ch === '`' && i + 1 < n) {
          i += 2
        } else if (!isPwsh && ch === '\\' && i + 1 < n) {
          i += 2
        } else if (/[\s;|&<>()]/.test(ch)) {
          break
        } else {
          i++
        }
      }
    }
    return command.slice(start, i)
  }

  while (i < n) {
    const ch = command[i]
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++
      continue
    }
    if (ch === '\n') {
      pushClause()
      i++
      if (pendingHeredocs.length > 0) skipHeredocBodies()
      continue
    }
    if (ch === '#' && (i === 0 || /[\s;|&(]/.test(command[i - 1]))) {
      const nl = command.indexOf('\n', i)
      i = nl === -1 ? n : nl
      continue
    }
    if (isPwsh && ch === '@') {
      const hs = matchPwshHereStringStart(command, i)
      if (hs) {
        const endPos = findPwshHereStringEnd(command, hs.bodyStart, hs.quoteChar)
        current.push("''")
        i = endPos
        continue
      }
    }
    if (ch === ';' || ch === '(' || ch === ')') {
      pushClause()
      i++
      continue
    }
    if (ch === '|' || ch === '&') {
      if (ch === '&' && command[i + 1] === '>') {
        // `&> target` or `&>> target`
        i += command[i + 2] === '>' ? 3 : 2
        while (i < n && (command[i] === ' ' || command[i] === '\t')) i++
        const target = unquoteShellWord(readWord(), { isPwsh })
        if (!isNullRedirSink(target)) return `chuyển hướng ghi tệp (&> ${target || '?'})`
        continue
      }
      pushClause()
      if (command[i + 1] === ch) i += 2
      else i++
      continue
    }
    if (ch === '<') {
      if (command[i + 1] === '<') {
        if (command[i + 2] === '<') {
          // Here-string `<<< word` (read-only)
          i += 3
          while (i < n && (command[i] === ' ' || command[i] === '\t')) i++
          readWord()
          continue
        }
        // Heredoc `<<[-]?DELIM`
        i += 2
        let stripTabs = false
        if (command[i] === '-') {
          stripTabs = true
          i++
        }
        while (i < n && (command[i] === ' ' || command[i] === '\t')) i++
        const rawDelim = readWord()
        const delim = unquoteShellWord(rawDelim, { isPwsh })
        if (delim) pendingHeredocs.push({ delim, stripTabs })
        continue
      }
      i++
      continue
    }
    if (ch === '>') {
      // Output redirection (`>`, `>>`, `>|`, `>&2`, `>/dev/null`, `>$null`, `> NUL`)
      if (command[i + 1] === '>') i += 2
      else if (command[i + 1] === '|') i += 2
      else if (command[i + 1] === '&') {
        i += 2
        while (i < n && (command[i] === ' ' || command[i] === '\t')) i++
        const target = unquoteShellWord(readWord(), { isPwsh })
        if (!isFdOrNullRedirSink(target)) {
          return `chuyển hướng ghi tệp (>&${target || '?'})`
        }
        continue
      } else {
        i++
      }
      while (i < n && (command[i] === ' ' || command[i] === '\t')) i++
      const target = unquoteShellWord(readWord(), { isPwsh })
      if (!isNullRedirSink(target)) return `chuyển hướng ghi tệp (> ${target || '?'})`
      continue
    }

    // Check fd-prefixed or PowerShell stream-prefixed output redirection like
    // `2>/dev/null`, `2>$null`, `*>$null`, `1>file.txt`, `2>&1`, `*>&1`
    const fdRedir = /^(\d+|\*)>(>|&|\|)?/.exec(command.slice(i))
    if (fdRedir) {
      i += fdRedir[0].length
      while (i < n && (command[i] === ' ' || command[i] === '\t')) i++
      const target = unquoteShellWord(readWord(), { isPwsh })
      if (fdRedir[2] === '&') {
        if (!isFdOrNullRedirSink(target)) return `chuyển hướng ghi tệp (${fdRedir[0]}${target})`
      } else if (!isNullRedirSink(target)) {
        return `chuyển hướng ghi tệp (${fdRedir[0]} ${target || '?'})`
      }
      continue
    }

    const word = readWord()
    if (word) current.push(word)
  }
  pushClause()

  for (const rawTokens of clauses) {
    const tokens = [...rawTokens]
    let idx = 0
    // Skip leading VAR=val assignments, PowerShell `$var =` / `$var=` assignments, and transparent wrappers.
    while (idx < tokens.length) {
      const w = unquoteShellWord(tokens[idx], { isPwsh })
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
        idx++
        continue
      }
      if (isPwsh) {
        const pwshEq = /^\$[A-Za-z0-9_:]+=(.*)$/.exec(w)
        if (pwshEq) {
          const rhs = pwshEq[1]
          if (rhs) {
            tokens[idx] = rhs
          } else {
            idx++
          }
          continue
        }
        if (/^\$[A-Za-z0-9_:]+$/.test(w) && idx + 1 < tokens.length) {
          const nextW = unquoteShellWord(tokens[idx + 1], { isPwsh })
          if (nextW === '=') {
            idx += 2
            continue
          }
          if (nextW.startsWith('=')) {
            const rhs = nextW.slice(1)
            idx++
            if (rhs) {
              tokens[idx] = rhs
            } else {
              idx++
            }
            continue
          }
        }
      }
      const base = cmdBasename(tokens[idx], { isPwsh })
      if (UT_WRAPPER_COMMANDS.has(base)) {
        idx++
        while (idx < tokens.length && unquoteShellWord(tokens[idx], { isPwsh }).startsWith('-')) {
          const flag = unquoteShellWord(tokens[idx], { isPwsh })
          idx++
          if ((base === 'timeout' || base === 'nice' || base === 'stdbuf') && /^-(?:k|s|n|i|o|e)$/.test(flag)) idx++
        }
        if (base === 'timeout' && idx < tokens.length && /^\d/.test(unquoteShellWord(tokens[idx], { isPwsh }))) idx++
        continue
      }
      break
    }
    if (idx >= tokens.length) continue
    const cmd = cmdBasename(tokens[idx], { isPwsh })
    const args = tokens.slice(idx + 1).map(w => unquoteShellWord(w, { isPwsh }))

    if (UT_DENIED_COMMANDS.has(cmd)) {
      return `lệnh "${cmd}" có thể sửa đổi hệ thống tệp`
    }
    if (cmd === 'rm') {
      if (isPwsh) return 'lệnh "rm" (Remove-Item) có thể xóa tệp'
      const hasRecursiveOrForce = args.some(a => /^-[a-zA-Z]*[rR]/.test(a) || a === '--recursive')
      if (hasRecursiveOrForce) return 'lệnh "rm -r" bị cấm'
    }
    if (cmd === 'git') {
      let g = 0
      while (g < args.length) {
        const a = args[g]
        if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') {
          g += 2
          continue
        }
        if (a.startsWith('-')) {
          g++
          continue
        }
        break
      }
      const sub = (args[g] ?? '').toLowerCase()
      if (UT_DENIED_GIT_SUBCMDS.has(sub)) {
        return `lệnh "git ${sub}" thay đổi kho Git`
      }
      if (sub === 'branch' && args.slice(g + 1).some(a => /^-[a-zA-Z]*[dDmMcCf]/.test(a) || /^--(?:delete|move|copy|force)$/.test(a))) {
        return 'lệnh "git branch" sửa/xóa nhánh'
      }
    }
    if (cmd === 'sed' && args.some(a => a === '--in-place' || a.startsWith('--in-place=') || /^-[a-zA-Z]*i/.test(a))) {
      return 'lệnh "sed -i" sửa tệp tại chỗ'
    }
    if (cmd === 'perl' && args.some(a => /^-[a-zA-Z]*i/.test(a))) {
      return 'lệnh "perl -i" sửa tệp tại chỗ'
    }
    if ((cmd === 'npm' || cmd === 'yarn' || cmd === 'pnpm') && args.some((a, k) => !a.startsWith('-') && k <= 2 && UT_DENIED_PKG_SUBCMDS.has(a.toLowerCase()))) {
      return `lệnh "${cmd}" cài đặt/gỡ gói`
    }
    if ((cmd === 'pip' || cmd === 'pip3') && args.some(a => a.toLowerCase() === 'install' || a.toLowerCase() === 'uninstall')) {
      return `lệnh "${cmd}" cài đặt/gỡ gói`
    }
    if ((cmd === 'curl' || cmd === 'wget') && args.some(a =>
      a === '-o' || a === '-O' || a === '--output' || a === '--output-document'
      || a === '--remote-name' || a.startsWith('-o') || a.startsWith('--output=')
      || /^-outf(?:i(?:l(?:e)?)?)?(?:$|:|=)/i.test(a)
    )) {
      return `lệnh "${cmd}" ghi tệp ra đĩa`
    }
    if ((cmd === 'invoke-webrequest' || cmd === 'iwr' || cmd === 'invoke-restmethod' || cmd === 'irm')
      && args.some(a => /^-outf(?:i(?:l(?:e)?)?)?(?:$|:|=)/i.test(a))) {
      return `lệnh "${cmd}" ghi tệp ra đĩa`
    }
  }

  for (const sub of extractSubshells(command, { isPwsh })) {
    const subHit = inspectUserTestingShellCommand(sub, depth + 1, { shell, platform })
    if (subHit) return subHit
  }
  return null
}

/**
 * Policy for the User Testing Validator (P1-2):
 *  - file-editing/writing, delegation, Goal and unknown tools are blocked;
 *  - read-only inspection is allowed with the same containment as Scrutiny;
 *  - `bash`/`pwsh` are allowed only inside an isolated integration worktree and
 *    only when the command does not mutate the checkout or touch protected runtime zones.
 * When no integration worktree exists the strict read-only profile applies.
 * @returns {{reason: string, info: {name: string, code: string}}|undefined}
 */
export function checkUserTestingTool(toolName, args, {
  allowedRoots = [],
  readonlyDepRoots = [],
  extraAllowedTools = null,
  integrationWorktree = null,
  dshHome = undefined,
  storageDir = undefined,
  repoRoot = undefined,
  spillRoot = null,
  spillRoots = [],
  spillSessionIds = null,
  allowDshSpillRead = false,
  isGitReady = true,
  fsInspectActive = false,
  platform = process.platform,
  tempDir = undefined,
  realpathFn = null,
  lstatFn = null,
} = {}) {
  const readonlyOpts = {
    allowedRoots,
    readonlyDepRoots,
    extraAllowedTools,
    spillRoot,
    spillRoots,
    spillSessionIds,
    allowDshSpillRead,
    isGitReady,
    fsInspectActive,
    platform,
    tempDir,
    realpathFn,
    lstatFn,
  }
  if (!integrationWorktree) {
    return checkReadonlyTool(toolName, args, readonlyOpts)
  }
  if (toolName === 'working_directory') {
    return checkReadonlyTool(toolName, args, readonlyOpts)
  }
  const fsLead = fsInspectActive ? '`mission_fs_inspect`, ' : ''
  const gitListPart = isGitReady !== false ? ', `mission_git_inspect`' : ''
  const shellHint = platform === 'win32' ? '`pwsh`' : '`bash`'
  if (READONLY_DENIED_TOOLS.has(toolName) && !USER_TESTING_SHELL_TOOLS.has(toolName)) {
    return denial(
      `Mission từ chối: User Testing Validator không được sử dụng công cụ thay đổi hệ thống "${toolName}". `
      + `Chỉ đọc, khảo sát (${fsLead}\`read\`, \`glob\`, \`grep\`${gitListPart}) và lệnh kiểm chứng không sửa checkout trong integration worktree mới được phép.`,
      'MissionUserTestingGuardError',
      'MISSION_USER_TESTING_DENIED',
    )
  }
  if (toolName === 'structured_output') {
    return undefined
  }
  if (READONLY_ALLOWED_TOOLS.has(toolName)) {
    const pathReason = checkReadonlyPathArgs(toolName, args, allowedRoots, {
      readonlyDepRoots,
      spillRoot,
      spillRoots,
      spillSessionIds,
      allowDshSpillRead,
      platform,
      tempDir,
      realpathFn,
      lstatFn,
    })
    if (pathReason) {
      return denial(pathReason, 'MissionUserTestingPathGuardError', 'MISSION_USER_TESTING_PATH_DENIED')
    }
    return undefined
  }
  if (USER_TESTING_SHELL_TOOLS.has(toolName)) {
    const command = shellCommandOf(args)
    if (!command) {
      return denial(
        `Mission từ chối "${toolName}": User Testing Validator chỉ được chạy lệnh kiểm chứng có thể kiểm tra được nội dung.`,
        'MissionUserTestingShellGuardError',
        'MISSION_USER_TESTING_SHELL_UNVERIFIABLE',
      )
    }
    // Enforce cwd containment inside integrationWorktree if explicitly provided
    // (handles Windows 8.3 short paths via native realpath canonicalization).
    if (args && typeof args === 'object') {
      const wtRoots = uniqueResolvedRoots([integrationWorktree], { realpathFn, platform })
      const pathOpts = { platform }
      const canInspectReal = typeof realpathFn === 'function' || platform === process.platform
      const doLstat = typeof lstatFn === 'function' ? lstatFn : (platform === process.platform ? lstatSync : null)
      for (const cwdKey of ['cwd', 'workdir', 'working_directory']) {
        const rawCwd = args[cwdKey]
        if (typeof rawCwd === 'string' && rawCwd.trim()) {
          const resolvedCwd = resolveGuardTargetPath(rawCwd, integrationWorktree, platform)
          let cwdAllowed = wtRoots.some(wt => isPathInside(resolvedCwd, wt, pathOpts))
          if (!cwdAllowed && canInspectReal && !RAW_TRAVERSAL_SEG_RE.test(stripWinExtendedPrefix(rawCwd))) {
            const canonCwd = resolveRealpathWithMissingTail(resolvedCwd, { realpathFn, platform })
            if (canonCwd && wtRoots.some(wt => isPathInside(canonCwd, wt, pathOpts))) {
              let isExtSymlink = false
              if (doLstat) {
                try { isExtSymlink = doLstat(resolvedCwd).isSymbolicLink() } catch { /* ENOENT ok */ }
              }
              cwdAllowed = !isExtSymlink
            }
          }
          if (!cwdAllowed) {
            return denial(
              `Mission từ chối "${toolName}": thư mục chạy lệnh "${rawCwd}" nằm ngoài integration worktree "${integrationWorktree}".`,
              'MissionUserTestingPathGuardError',
              'MISSION_USER_TESTING_PATH_DENIED',
            )
          }
          if (canInspectReal) {
            const canonCwd = resolveRealpathWithMissingTail(resolvedCwd, { realpathFn, platform })
            if (canonCwd && !wtRoots.some(wt => isPathInside(canonCwd, wt, pathOpts))) {
              return denial(
                `Mission từ chối "${toolName}": thư mục chạy lệnh "${rawCwd}" trỏ ra ngoài integration worktree "${integrationWorktree}" qua symlink.`,
                'MissionUserTestingPathGuardError',
                'MISSION_USER_TESTING_PATH_DENIED',
              )
            }
          }
        }
      }
    }
    // Protect Mission Pilot runtime storage / installed bundles / dsh-web.service / repo `.mission` mirror.
    const runtimeCheck = checkRuntimeProtectedTool(toolName, args, {
      dshHome,
      storageDir,
      cwd: integrationWorktree,
      allowWorktreePath: integrationWorktree,
      repoRoot,
      protectRepoMirror: true,
      platform,
    })
    if (runtimeCheck && runtimeCheck.allowed === false) {
      return denial(runtimeCheck.reason, 'MissionUserTestingGuardError', runtimeCheck.code || 'MISSION_RUNTIME_PROTECTED')
    }
    const shell = toolName.startsWith('pwsh') ? 'pwsh' : 'bash'
    const shellViolation = inspectUserTestingShellCommand(command, 0, { shell, platform })
    if (shellViolation) {
      return denial(
        `Mission từ chối "${toolName}": lệnh "${command.slice(0, 160)}" bị chặn (${shellViolation}) vì có thể thay đổi mã nguồn, Git hoặc vượt phạm vi integration worktree. `
        + 'User Testing chỉ được chạy lệnh kiểm chứng không sửa checkout.',
        'MissionUserTestingShellGuardError',
        'MISSION_USER_TESTING_COMMAND_DENIED',
      )
    }
    return undefined
  }
  return denial(
    `Mission từ chối: User Testing Validator không được phép sử dụng công cụ "${toolName}". `
    + `Các công cụ được phép: ${fsLead}\`read\`, \`glob\`, \`grep\`${gitListPart}, ${shellHint} (chỉ kiểm chứng không sửa checkout), \`structured_output\`.`,
    'MissionUserTestingGuardError',
    'MISSION_USER_TESTING_DENIED',
  )
}

/**
 * Policy for the Lead while a plan is still being drafted (phase=planning and
 * not approved): mutating file/shell/delegation tools are blocked so the Lead
 * cannot silently change code before the human approves the plan.
 * @returns {{reason: string, info: {name: string, code: string}}|undefined}
 */
export function checkPlanningTool(toolName, {
  approved = false,
  phase = 'planning',
  isGitReady = true,
  fsInspectActive = false,
  inFlightReview = false,
  inFlightCritic = false,
  inFlightResearch = false,
  args = undefined,
} = {}) {
  if (approved || phase !== 'planning') return undefined
  if (toolName === 'working_directory') {
    const cd = args && typeof args === 'object' ? args.cd : undefined
    if (cd === undefined || cd === null || (typeof cd === 'string' && !cd.trim())) {
      return undefined
    }
    return denial(
      'Mission đang trong giai đoạn lập kế hoạch: không được đổi thư mục làm việc (`working_directory({ cd })`). '
      + 'Hãy gọi `working_directory()` không đối số để xem thư mục hiện tại.',
      'MissionPlanningGuardError',
      'MISSION_PLANNING_DENIED',
    )
  }
  if (inFlightResearch && (
    toolName === 'ask_user_question'
    || toolName === 'mission_critic_plan'
    || toolName === 'mission_propose_plan'
    || toolName === 'mission_planning_research'
  )) {
    return denial(
      'Các subagent Planning Research đang chạy nền (`inFlightResearch=true`); '
      + 'hãy kết thúc lượt để chờ kết quả khảo sát (hệ thống tự đánh thức khi xong) trước khi phỏng vấn người dùng hoặc gửi bản kế hoạch.',
      'MissionPlanningResearchLockError',
      'MISSION_PLANNING_RESEARCH_IN_FLIGHT',
    )
  }
  // Separated locks (Phase 0): `inFlightReview` (card actually open) blocks
  // concurrent questions with MISSION_PLANNING_REVIEW_LOCKED; a running
  // Critic (`inFlightCritic`, machine-only pre-card phase) blocks them with
  // its own code so telemetry/UI can tell "waiting for you" from "machine
  // is checking" — never conflating the two flags.
  if (inFlightReview && toolName === 'ask_user_question') {
    return denial(
      'Thẻ Duyệt Kế Hoạch (PlanReviewPanel) đang mở (`inFlightReview=true`); '
      + 'không được gọi `ask_user_question` chồng lên Thẻ Duyệt Kế Hoạch. '
      + 'Hãy hoàn tất phỏng vấn làm rõ trước khi gọi `mission_propose_plan` hoặc chờ người dùng phản hồi trên Thẻ Duyệt.',
      'MissionPlanningReviewLockError',
      'MISSION_PLANNING_REVIEW_LOCKED',
    )
  }
  if (inFlightCritic && (
    toolName === 'ask_user_question'
    || toolName === 'mission_propose_plan'
    || toolName === 'mission_critic_plan'
  )) {
    return denial(
      'Adversarial Plan Critic đang chạy nền (`inFlightCritic=true`); '
      + 'hãy kết thúc lượt để chờ Critic thẩm định xong (hoặc hủy bằng `/mission critic cancel`) trước khi phỏng vấn tiếp hoặc trình Thẻ Duyệt.',
      'MissionPlanningCriticLockError',
      'MISSION_PLANNING_CRITIC_LOCKED',
    )
  }
  if (PLANNING_SAFE_TOOLS.has(toolName)) return undefined
  if (PLANNING_EXPLICIT_DENY.has(toolName) || PLANNING_MUTATING_RE.test(toolName) || PLANNING_SHELL_RE.test(toolName)) {
    const fsLead = fsInspectActive ? '`mission_fs_inspect`, ' : ''
    const gitShellPart = isGitReady !== false ? ', `mission_git_inspect` (git status/log/diff/show/branch/worktree_list)' : ''
    const gitListPart = isGitReady !== false ? ', `mission_git_inspect`' : ''
    const alternatives = (PLANNING_SHELL_RE.test(toolName) || toolName === 'execute' || toolName === 'run_command')
      ? `Thay vì dùng shell, hãy dùng các công cụ chỉ đọc: ${fsLead}\`glob\`, \`grep\` (chỉ nhận \`{ pattern, path?, include? }\`, dùng \`(?i)\` để không phân biệt hoa/thường), \`read\`${gitShellPart}, và \`mission_inspect_artifact\`.`
      : `Hãy hoàn tất khảo sát chỉ đọc bằng ${fsLead}\`glob\`, \`grep\`, \`read\`${gitListPart}, sau đó gọi \`mission_propose_plan\` và chờ người dùng duyệt kế hoạch.`
    return denial(
      `Mission đang trong giai đoạn lập kế hoạch: công cụ "${toolName}" có thể thay đổi mã nguồn/hệ thống nên bị chặn. ${alternatives}`,
      'MissionPlanningGuardError',
      'MISSION_PLANNING_DENIED',
    )
  }
  return undefined
}

/**
 * Goal authority guard: while Mission owns the Goal bar, the Lead may not
 * mutate it manually.
 */
export function checkGoalTool(toolName, { isMissionLead = false, plan = null } = {}) {
  if (!isMissionLead || !plan || plan.goalId === null || plan.goalId === undefined) return undefined
  if (!GOAL_MUTATING_TOOLS.has(toolName)) return undefined
  return denial(
    'Mission Pilot đang tự động quản lý thanh Goal trên phiên này; không được gọi create_goal hoặc update_goal thủ công.',
    'MissionGoalGuardError',
    'MISSION_GOAL_MANAGED',
  )
}

// ---------------------------------------------------------------------------
// Mission Lead runtime protection & Shared Tasks guard (P1.6)
// ---------------------------------------------------------------------------

/** Shared Tasks tools Mission owns via one-way projection from `plan.tasks`. */
export const MISSION_TEAM_TASK_TOOLS = Object.freeze(new Set([
  'team_task_create',
  'team_task_update',
]))

/** Raw subagent delegation tools blocked on active Mission Lead (use mission_dispatch / mission_validate). */
export const MISSION_RAW_DELEGATION_TOOLS = Object.freeze(new Set([
  'subagent',
  'subagent_fork',
  'spawn_subagent',
  'create_agent',
  'workflow',
  'plugin_manager',
  'exit_plan_mode',
  'summon_expert',
  'summon_experts',
  'summon_expert_team',
]))

/** File-mutating tools checked against Mission runtime/plugin directories on Lead. */
export const LEAD_FILE_MUTATING_TOOLS = Object.freeze(new Set([
  'write',
  'write_file',
  'create_file',
  'edit',
  'edit_file',
  'multi_edit',
  'str_replace_editor',
  'apply_patch',
  'patch_file',
  'delete',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'mkdir',
  'notebook_edit',
]))

/** Shell tools checked against Mission runtime/plugin directories and dsh-web.service on Lead. */
export const LEAD_SHELL_TOOLS = Object.freeze(new Set([
  'bash',
  'bash_persistent',
  'pwsh',
  'pwsh_persistent',
  'execute',
  'shell',
  'run_command',
  'terminal',
  'terminal_open',
  'terminal_send',
]))

const LEAD_MUTATING_PATH_KEYS = [
  'file_path', 'path', 'filepath', 'file', 'filename',
  'target_path', 'target', 'target_file', 'TargetFile', 'Path',
  'source', 'source_path', 'src', 'destination', 'destination_path', 'dest', 'dst',
  'from', 'to', 'old_path', 'new_path', 'old_file', 'new_file',
  'notebook_path',
]

const DSH_WEB_SERVICE_RE = /(?:\bdsh-web\.service\b|\bsystemctl\b[^\n]*\bdsh-web\b|\bservice\s+dsh-web\b)/iu

function tryRealpath(target, { realpathFn = null, platform = process.platform } = {}) {
  return canonicalPathSync(target, { realpathFn, platform })
}

/**
 * Resolve symlinks and Windows 8.3 short paths on the nearest existing ancestor
 * so symlink escapes to a not-yet-created file (or Windows short-path aliases)
 * are resolved consistently.
 */
function resolveRealpathWithMissingTail(target, { realpathFn = null, platform = process.platform } = {}) {
  return canonicalPathWithMissingTailSync(target, { realpathFn, platform })
}

function expandPathVars(raw, dshHome) {
  let value = String(raw ?? '').trim()
  if (!value) return ''
  const home = homedir()
  value = value.replace(/\$\{env:DSH_HOME\}|\$env:DSH_HOME\b|\$\{DSH_HOME\}|\$DSH_HOME\b|%DSH_HOME%/gi, dshHome)
  value = value.replace(/\$\{env:USERPROFILE\}|\$env:USERPROFILE\b|%USERPROFILE%|\$\{env:HOME\}|\$env:HOME\b|\$\{HOME\}|\$HOME\b/gi, home)
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(home, value.slice(2))
  }
  return value
}

function uniqueResolvedRoots(paths, { realpathFn = null, platform = process.platform } = {}) {
  const seen = new Set()
  for (const item of paths) {
    if (typeof item !== 'string' || !item.trim()) continue
    const clean = stripWinExtendedPrefix(item.trim())
    const resolved = platform === process.platform ? resolve(clean) : clean
    seen.add(resolved)
    const real = resolveRealpathWithMissingTail(resolved, { realpathFn, platform })
    if (real) seen.add(real)
  }
  return [...seen]
}

function relativeSegmentsCrossPlatform(parent, child, platform = process.platform) {
  const np = normalizePathCrossPlatform(parent, platform)
  const nc = normalizePathCrossPlatform(child, platform)
  if (!np || !nc) return []
  const prefix = np.endsWith('/') ? np : `${np}/`
  if (!nc.startsWith(prefix)) return []
  return nc.slice(prefix.length).split('/').filter(Boolean)
}

function matchProtectedZone(candidate, { dshHomes, storageDirs, allowedWorktreeRoots = [], repoMirrorDirs = [], platform = process.platform }) {
  const pathOpts = { platform }
  // Never allow Workers or Validators to mutate the one-way `<repo>/.mission/` mirror.
  for (const mDir of repoMirrorDirs) {
    if (isPathInside(candidate, mDir, pathOpts)) return 'Mission Pilot repository mirror (.mission)'
  }
  // A Mission worker or User Testing validator legitimately operates inside its
  // own assigned worktree even when `worktreeRoot` lives under `storages/mission-pilot/worktrees`.
  for (const wt of allowedWorktreeRoots) {
    if (isPathInside(candidate, wt, pathOpts)) return null
  }
  for (const sDir of storageDirs) {
    if (isPathInside(candidate, sDir, pathOpts)) return 'Mission Pilot runtime storage'
  }
  for (const home of dshHomes) {
    if (isPathInside(candidate, join(home, 'storages', 'mission-pilot'), pathOpts)) {
      return 'Mission Pilot runtime storage'
    }
    const bundlesDir = join(home, 'bundles')
    if (isPathInside(candidate, bundlesDir, pathOpts)) {
      const parts = relativeSegmentsCrossPlatform(bundlesDir, candidate, platform)
      const first = (parts[0] ?? '').toLowerCase()
      if (first && first.startsWith('dsh-mission-pilot')) {
        return 'DSH Mission Pilot bundle'
      }
    }
    const profilesDir = join(home, 'profiles')
    if (isPathInside(candidate, profilesDir, pathOpts)) {
      const parts = relativeSegmentsCrossPlatform(profilesDir, candidate, platform)
      if (parts.length >= 4 && parts[0] && parts[1].toLowerCase() === 'node_modules' && parts[2].toLowerCase() === '@local'
        && parts[3].toLowerCase().startsWith('dsh-mission-pilot')) {
        return 'DSH Mission Pilot installed plugin'
      }
      if (parts.length >= 3 && parts[0] && parts[1].toLowerCase() === 'node_modules'
        && parts[2].toLowerCase().startsWith('dsh-mission-pilot')) {
        return 'DSH Mission Pilot installed plugin'
      }
    }
  }
  return null
}

function checkProtectedCandidate(rawPath, { dshHome, dshHomes, storageDirs, baseDirs, allowedWorktreeRoots = [], repoMirrorDirs = [], platform = process.platform }) {
  const expanded = expandPathVars(rawPath, dshHome)
  if (!expanded || expanded.includes('\0')) return null
  const isAbs = isAbsoluteCrossPlatform(expanded, platform)
  const candidates = isAbs
    ? [platform === process.platform ? resolve(expanded) : expanded]
    : baseDirs.map(base => resolve(base, expanded))
  for (const candidate of candidates) {
    const real = platform === process.platform ? resolveRealpathWithMissingTail(candidate, { platform }) : null
    const lexicalHit = matchProtectedZone(candidate, { dshHomes, storageDirs, allowedWorktreeRoots, repoMirrorDirs, platform })
    if (lexicalHit) {
      // On Windows, an 8.3 short-path alias of the child's own worktree can match
      // `dshHomes` lexically while its canonical native realpath sits inside `allowedWorktreeRoots`.
      if (real && allowedWorktreeRoots.length > 0
        && matchProtectedZone(real, { dshHomes, storageDirs, allowedWorktreeRoots, repoMirrorDirs, platform }) === null
        && allowedWorktreeRoots.some(wt => isPathInside(real, wt, { platform }))) {
        continue
      }
      return { zone: lexicalHit, target: candidate }
    }
    if (real && real !== candidate) {
      const realHit = matchProtectedZone(real, { dshHomes, storageDirs, allowedWorktreeRoots, repoMirrorDirs, platform })
      if (realHit) return { zone: realHit, target: real }
    }
  }
  return null
}

function collectMutatingPaths(toolName, input) {
  const paths = []
  if (!input || typeof input !== 'object') return paths
  const readObj = obj => {
    if (!obj || typeof obj !== 'object') return
    for (const key of LEAD_MUTATING_PATH_KEYS) {
      if (typeof obj[key] === 'string' && obj[key].trim()) {
        paths.push(obj[key].trim())
      }
    }
  }
  readObj(input)
  for (const listKey of ['edits', 'files', 'paths', 'targets', 'operations', 'changes']) {
    const list = input[listKey]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) paths.push(item.trim())
      else if (item && typeof item === 'object') readObj(item)
    }
  }
  if (toolName === 'apply_patch' || toolName === 'patch_file') {
    for (const key of ['patch', 'diff', 'input', 'patchText', 'content']) {
      const text = input[key]
      if (typeof text !== 'string') continue
      for (const line of text.split(/\r?\n/)) {
        const starMatch = /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s*(.+)$/i.exec(line.trim())
        if (starMatch && starMatch[1]?.trim()) {
          paths.push(starMatch[1].trim())
          continue
        }
        const diffMatch = /^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)/.exec(line.trim())
        if (diffMatch && diffMatch[1] && diffMatch[1] !== '/dev/null') {
          paths.push(diffMatch[1].trim())
        }
      }
    }
  }
  return paths
}

function extractShellPathTokens(command) {
  const tokens = new Set()
  const add = raw => {
    const trimmed = String(raw ?? '').trim()
    if (!trimmed) return
    tokens.add(trimmed)
    const stripped = trimmed.replace(/[.,;:!?]+$/u, '')
    if (stripped && stripped !== trimmed) tokens.add(stripped)
  }
  // Preserve quoted paths (including spaces inside nested single/double quotes).
  for (const match of command.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    add((match[1] ?? '').replace(/\\(["\\ ])/g, '$1'))
  }
  for (const match of command.matchAll(/'((?:[^'\\]|\\.)*)'/g)) {
    add((match[1] ?? '').replace(/\\(['\\ ])/g, '$1'))
  }
  // Split unquoted / code-embedded tokens on shell and JS/Python delimiters.
  for (const part of command.split(/[\s"'`<>|;&(),={}\[\]]+/)) {
    if (!part) continue
    add(part)
    if (part.includes(':')) {
      for (const sub of part.split(':')) add(sub)
    }
  }
  return [...tokens]
}

function extractShellCdDirs(command, dshHome, initialBaseDirs, platform = process.platform) {
  const dirs = []
  const cdRe = /(?:^|[;&|(\n])\s*(?:cd|chdir|set-location|sl|push-location|pushd)\s+(?:(?:\/d|--?|-(?:literal)?path)\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/gi
  for (const match of command.matchAll(cdRe)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (!raw || raw === '-') continue
    const expanded = expandPathVars(raw, dshHome)
    if (!expanded) continue
    if (isAbsoluteCrossPlatform(expanded, platform)) {
      dirs.push(platform === process.platform ? resolve(expanded) : expanded)
    } else {
      for (const base of initialBaseDirs) dirs.push(resolve(base, expanded))
    }
  }
  return dirs
}

function escapeSlashAgnostic(str) {
  return String(str ?? '')
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/(?:\\\\|\/)/g, '[\\\\/]')
}

function mentionsProgrammaticProtectedRuntime(command, dshHome) {
  const escapedHome = escapeSlashAgnostic(dshHome)
  const hasHomeMarker = new RegExp(`(?:\\bDSH_HOME\\b|\\.dsh\\b|${escapedHome})`, 'i').test(command)
  if (!hasHomeMarker) return false
  if (/\bstorages\b/i.test(command) && /\bmission-pilot\b/i.test(command)) {
    return 'Mission Pilot runtime storage'
  }
  if (/\bbundles\b/i.test(command) && /\bdsh-mission-pilot\b/i.test(command)) {
    return 'DSH Mission Pilot bundle'
  }
  if (/@local\b/i.test(command) && /\bdsh-mission-pilot\b/i.test(command)) {
    return 'DSH Mission Pilot installed plugin'
  }
  return null
}

/**
 * Shared runtime-protection guard (Lead, worktree Workers, User Testing Validators):
 * blocks mutating file/shell operations targeting Mission Pilot runtime storage
 * (outside `allowWorktreePath` when a child owns its own worktree), installed
 * DSH Mission Pilot bundles/plugins, or `dsh-web.service`.
 *
 * @returns {{ allowed: true } | { allowed: false, code: string, reason: string }}
 */
export function checkRuntimeProtectedTool(toolName, input, opts = {}) {
  if (typeof toolName !== 'string' || !toolName) return { allowed: true }
  const isMutating = LEAD_FILE_MUTATING_TOOLS.has(toolName)
  const isShell = LEAD_SHELL_TOOLS.has(toolName)
  if (!isMutating && !isShell) return { allowed: true }

  const effectivePlatform = opts?.platform ?? process.platform
  const normalizeRoot = p => (effectivePlatform === process.platform ? resolve(p) : p)
  const rawDshHome = typeof opts?.dshHome === 'string' && opts.dshHome.trim()
    ? opts.dshHome.trim()
    : (process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
  const dshHome = normalizeRoot(expandPathVars(rawDshHome, homedir()))
  const dshHomes = effectivePlatform === process.platform ? uniqueResolvedRoots([dshHome]) : [dshHome]
  const rawStorage = typeof opts?.storageDir === 'string' && opts.storageDir.trim()
    ? expandPathVars(opts.storageDir.trim(), dshHome)
    : null
  const storageDirs = effectivePlatform === process.platform
    ? uniqueResolvedRoots([rawStorage])
    : (rawStorage ? [rawStorage] : [])
  const rawAllowedWt = typeof opts?.allowWorktreePath === 'string' && opts.allowWorktreePath.trim()
    ? expandPathVars(opts.allowWorktreePath.trim(), dshHome)
    : null
  const allowedWorktreeRoots = effectivePlatform === process.platform
    ? uniqueResolvedRoots([rawAllowedWt])
    : (rawAllowedWt ? [rawAllowedWt] : [])
  const baseCwd = typeof opts?.cwd === 'string' && opts.cwd.trim()
    ? normalizeRoot(expandPathVars(opts.cwd.trim(), dshHome))
    : process.cwd()
  const baseDirs = [baseCwd]
  const rawMirrorDirs = []
  if (typeof opts?.repoMirrorDir === 'string' && opts.repoMirrorDir.trim()) {
    rawMirrorDirs.push(expandPathVars(opts.repoMirrorDir.trim(), dshHome))
  }
  if (typeof opts?.repoRoot === 'string' && opts.repoRoot.trim()) {
    rawMirrorDirs.push(join(expandPathVars(opts.repoRoot.trim(), dshHome), '.mission'))
  }
  if (opts?.protectRepoMirror === true) {
    rawMirrorDirs.push(join(baseCwd, '.mission'))
    for (const wt of allowedWorktreeRoots) rawMirrorDirs.push(join(wt, '.mission'))
  }
  const repoMirrorDirs = effectivePlatform === process.platform
    ? uniqueResolvedRoots(rawMirrorDirs)
    : [...new Set(rawMirrorDirs.filter(Boolean))]

  if (isMutating) {
    const paths = collectMutatingPaths(toolName, input)
    for (const rawPath of paths) {
      const hit = checkProtectedCandidate(rawPath, { dshHome, dshHomes, storageDirs, baseDirs, allowedWorktreeRoots, repoMirrorDirs, platform: effectivePlatform })
      if (hit) {
        return {
          allowed: false,
          code: 'MISSION_RUNTIME_PROTECTED',
          reason: `Mission từ chối "${toolName}": không được sửa/xóa ${hit.zone} ("${hit.target}") trong khi Mission đang hoạt động.`,
        }
      }
    }
    return { allowed: true }
  }

  // Shell tool check
  if (input && typeof input === 'object') {
    for (const cwdKey of ['cwd', 'workdir', 'working_directory']) {
      if (typeof input[cwdKey] === 'string' && input[cwdKey].trim()) {
        const hit = checkProtectedCandidate(input[cwdKey], { dshHome, dshHomes, storageDirs, baseDirs, allowedWorktreeRoots, repoMirrorDirs, platform: effectivePlatform })
        if (hit) {
          return {
            allowed: false,
            code: 'MISSION_RUNTIME_PROTECTED',
            reason: `Mission từ chối "${toolName}": thư mục chạy lệnh trỏ vào ${hit.zone} ("${hit.target}"). `
              + 'Để xem worktree hoặc báo cáo Mission, hãy dùng `mission_git_inspect` hoặc `mission_inspect_artifact` / `read`.',
          }
        }
        const expandedCwd = expandPathVars(input[cwdKey], dshHome)
        if (expandedCwd) {
          baseDirs.push(isAbsoluteCrossPlatform(expandedCwd, effectivePlatform) ? normalizeRoot(expandedCwd) : resolve(baseCwd, expandedCwd))
        }
      }
    }
  }

  const command = shellCommandOf(input)
  if (!command) return { allowed: true }

  if (DSH_WEB_SERVICE_RE.test(command)) {
    return {
      allowed: false,
      code: 'MISSION_RUNTIME_PROTECTED',
      reason: `Mission từ chối "${toolName}": không được tác động/khởi động lại dịch vụ dsh-web.service trong phiên Mission.`,
    }
  }

  const cdDirs = extractShellCdDirs(command, dshHome, baseDirs, effectivePlatform)
  for (const dir of cdDirs) {
    const hit = checkProtectedCandidate(dir, { dshHome, dshHomes, storageDirs, baseDirs, allowedWorktreeRoots, repoMirrorDirs, platform: effectivePlatform })
    if (hit) {
      return {
        allowed: false,
        code: 'MISSION_RUNTIME_PROTECTED',
        reason: `Mission từ chối "${toolName}": lệnh shell truy cập ${hit.zone} ("${hit.target}"). `
          + 'Để xem worktree hoặc báo cáo Mission, hãy dùng `mission_git_inspect` hoặc `mission_inspect_artifact` / `read`.',
      }
    }
  }
  const allBaseDirs = [...new Set([...baseDirs, ...cdDirs])]

  const checkBareNames = repoMirrorDirs.length > 0 || allBaseDirs.some(dir =>
    !allowedWorktreeRoots.some(wt => isPathInside(dir, wt, { platform: effectivePlatform }))
    && (dshHomes.some(h => isPathInside(dir, h, { platform: effectivePlatform }) || isPathInside(h, dir, { platform: effectivePlatform }))
      || storageDirs.some(s => isPathInside(dir, s, { platform: effectivePlatform }) || isPathInside(s, dir, { platform: effectivePlatform }))))

  for (const token of extractShellPathTokens(command)) {
    if (!/[\\/~$]/.test(token) && !checkBareNames) {
      continue
    }
    const hit = checkProtectedCandidate(token, { dshHome, dshHomes, storageDirs, baseDirs: allBaseDirs, allowedWorktreeRoots, repoMirrorDirs, platform: effectivePlatform })
    if (hit) {
      return {
        allowed: false,
        code: 'MISSION_RUNTIME_PROTECTED',
        reason: `Mission từ chối "${toolName}": lệnh shell tác động vào ${hit.zone} ("${hit.target}"). `
          + 'Hãy dùng `read`, `mission_inspect_artifact` hoặc `mission_git_inspect` (chỉ đọc) thay vì `bash`.',
      }
    }
  }

  // Strip exact references to this child's own allowed worktree root(s) before
  // checking programmatic DSH_HOME runtime access so legitimate commands inside
  // the worktree (e.g. `<wt>/test/sessions.test.js`) are never false-positived
  // while programmatic access to other worktrees/sessions/bundles stays blocked.
  let programmaticCommand = command
  if (allowedWorktreeRoots.length > 0) {
    const sortedRoots = [...allowedWorktreeRoots].sort((a, b) => b.length - a.length)
    for (const wtRoot of sortedRoots) {
      const escapedRoot = effectivePlatform === 'win32'
        ? escapeSlashAgnostic(wtRoot)
        : wtRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const flags = effectivePlatform === 'win32' ? 'gi' : 'g'
      const rootRe = new RegExp(`${escapedRoot}(?![\\/\\\\]\\.\\.(?:$|[\\/\\\\\\s"'` + '`' + `<>|;&(),]))(?=$|[\\s"'` + '`' + `<>|;&(),\\/\\\\])`, flags)
      programmaticCommand = programmaticCommand.replace(rootRe, '')
    }
  }
  const programmaticHit = mentionsProgrammaticProtectedRuntime(programmaticCommand, dshHome)
  if (programmaticHit) {
    return {
      allowed: false,
      code: 'MISSION_RUNTIME_PROTECTED',
      reason: `Mission từ chối "${toolName}": lệnh shell có dấu hiệu truy cập trực tiếp ${programmaticHit} dưới DSH_HOME. `
        + 'Hãy dùng `read` hoặc `mission_inspect_artifact` / `mission_git_inspect` thay vì `bash`.',
    }
  }

  return { allowed: true }
}

/** Hard-denied tools/groups that a Worker escalation request may NEVER ask for (Rule R2, ADR-0006). */
const ESCALATION_HARD_DENIED_TOOLS = Object.freeze(new Set([
  ...MISSION_RAW_DELEGATION_TOOLS,
  ...MISSION_TEAM_TASK_TOOLS,
  ...GOAL_MUTATING_TOOLS,
  'get_expert_team',
  'list_expert_teams',
  'open_custom_expert_editor',
  'open_expert_team_editor',
  'send_message',
  'interrupt_agent',
  'wait_agent',
]))

const ESCALATION_HARD_DENIED_GROUPS = Object.freeze(new Set([
  'agency',
  'undo',
  'restricted',
]))

const ESCALATION_UNDO_RE = /^undo(?:_|$)/iu

/**
 * Validate requested capability groups/tools inside `mission_worker_escalate`
 * against the Hard-Denylist (Rule R2). Pure and synchronous.
 * @returns {{ ok: boolean, denied: string[] }}
 */
export function checkEscalationCapabilities({ requestedToolGroups = [], requestedTools = [] } = {}) {
  const denied = []
  const seen = new Set()
  const addDenied = label => {
    if (!seen.has(label)) {
      seen.add(label)
      denied.push(label)
    }
  }
  for (const raw of Array.isArray(requestedToolGroups) ? requestedToolGroups : []) {
    const clean = typeof raw === 'string' ? raw.trim() : ''
    if (!clean) continue
    const lower = clean.toLowerCase()
    if (ESCALATION_HARD_DENIED_GROUPS.has(lower) || ESCALATION_UNDO_RE.test(lower)) {
      addDenied(`group:${clean}`)
    } else if (ESCALATION_HARD_DENIED_TOOLS.has(clean)) {
      addDenied(clean)
    }
  }
  for (const raw of Array.isArray(requestedTools) ? requestedTools : []) {
    const clean = typeof raw === 'string' ? raw.trim() : ''
    if (!clean) continue
    if (ESCALATION_HARD_DENIED_TOOLS.has(clean) || ESCALATION_UNDO_RE.test(clean)) {
      addDenied(clean)
    }
  }
  return { ok: denied.length === 0, denied }
}

const SPLIT_BRAIN_MUTATING_GIT_SUBCOMMANDS = Object.freeze(new Set([
  'merge',
  'commit',
  'checkout',
  'switch',
  'reset',
  'rebase',
  'cherry-pick',
  'revert',
  'am',
  'apply',
  'pull',
  'push',
  'restore',
  'clean',
]))
const GIT_GLOBAL_FLAG_WITH_ARG = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'])
const ENV_ASSIGN_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u

function splitShellClauseWords(command, { isPwsh = false } = {}) {
  const clauses = []
  let current = []
  let i = 0
  const n = command.length
  const pushClause = () => {
    if (current.length > 0) {
      clauses.push(current)
      current = []
    }
  }
  while (i < n) {
    const ch = command[i]
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++
      continue
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')') {
      pushClause()
      i++
      continue
    }
    if ((ch === '|' || ch === '&')) {
      pushClause()
      i += command[i + 1] === ch ? 2 : 1
      continue
    }
    if (ch === '<' || ch === '>') {
      i += command[i + 1] === ch ? 2 : 1
      continue
    }
    const start = i
    let quote = null
    while (i < n) {
      const c = command[i]
      if (quote === "'") {
        if (isPwsh && c === "'" && command[i + 1] === "'") { i += 2; continue }
        if (c === "'") quote = null
        i++
      } else if (quote === '"') {
        if (isPwsh && c === '`' && i + 1 < n) { i += 2; continue }
        if (!isPwsh && c === '\\' && i + 1 < n) { i += 2; continue }
        if (c === '"') quote = null
        i++
      } else if (c === "'" || c === '"') {
        quote = c
        i++
      } else if (isPwsh && c === '`' && i + 1 < n) {
        i += 2
      } else if (!isPwsh && c === '\\' && i + 1 < n) {
        i += 2
      } else if (/[\s;|&<>()]/.test(c)) {
        break
      } else {
        i++
      }
    }
    if (i > start) current.push(command.slice(start, i))
  }
  pushClause()
  return clauses
}

function findPrimaryCheckoutGitMutation(command, depth = 0, { isPwsh = false } = {}) {
  if (typeof command !== 'string' || !command.trim() || depth > 4) return null
  for (const rawClause of splitShellClauseWords(command, { isPwsh })) {
    const words = rawClause.map(w => unquoteShellWord(w, { isPwsh }))
    let idx = 0
    while (idx < words.length && ENV_ASSIGN_TOKEN_RE.test(words[idx])) idx++
    if (idx >= words.length) continue
    const head = cmdBasename(words[idx], { isPwsh })
    if (head === 'sudo' || head === 'env' || head === 'command') {
      idx++
      while (idx < words.length && (words[idx].startsWith('-') || ENV_ASSIGN_TOKEN_RE.test(words[idx]))) idx++
    }
    if (idx >= words.length || cmdBasename(words[idx], { isPwsh }) !== 'git') continue
    let j = idx + 1
    while (j < words.length) {
      const tok = words[j]
      if (!tok.startsWith('-')) break
      const eq = tok.indexOf('=')
      if (eq === -1 && GIT_GLOBAL_FLAG_WITH_ARG.has(tok)) {
        j += 2
      } else {
        j += 1
      }
    }
    if (j >= words.length) continue
    const sub = words[j].toLowerCase()
    if (SPLIT_BRAIN_MUTATING_GIT_SUBCOMMANDS.has(sub)) {
      return `git ${sub}`
    }
    if (sub === 'branch' && words.slice(j + 1).some(arg => /^-(?:[dDmMcCf]|-delete|-move|-copy|-force)\b/u.test(arg))) {
      return 'git branch (mutating)'
    }
    if (sub === 'stash' && words.slice(j + 1).some(arg => /^(?:push|pop|apply|drop|clear|save)$/iu.test(arg))) {
      return 'git stash'
    }
    if (sub === 'worktree' && words.slice(j + 1).some(arg => /^(?:remove|prune|repair)$/iu.test(arg))) {
      return 'git worktree (mutating)'
    }
  }
  for (const nested of extractSubshells(command, { isPwsh })) {
    const hit = findPrimaryCheckoutGitMutation(nested, depth + 1, { isPwsh })
    if (hit) return hit
  }
  return null
}

function resolveSplitBrainTargetSet(entries, baseDir, platform) {
  const out = new Set()
  if (!entries) return out
  for (const item of entries) {
    if (typeof item !== 'string' || !item.trim()) continue
    out.add(normalizePathCrossPlatform(resolveGuardTargetPath(item.trim(), baseDir, platform), platform))
  }
  return out
}

/**
 * Split-Brain Lead Execution Guard (ADR-0014 §4):
 * When `phase === 'executing'` and `integrationBranch` (`plan.integration.branch`) is active
 * in a Git repository, prevents Lead from directly editing tracked repository files or running
 * mutating `git merge|commit|checkout|reset|...` on the primary checkout, while permitting
 * untracked Mission report files and non-Git workspaces.
 *
 * @returns {{ allowed: true } | { allowed: false, code: string, reason: string }}
 */
export function checkSplitBrainLeadTool(toolName, input, opts = {}) {
  if (typeof toolName !== 'string' || !toolName) return { allowed: true }
  const phase = opts?.phase ?? opts?.plan?.phase ?? null
  const integrationBranch = opts?.integrationBranch ?? opts?.plan?.integration?.branch ?? null
  if (phase !== 'executing' || typeof integrationBranch !== 'string' || !integrationBranch.trim()) {
    return { allowed: true }
  }
  if (opts?.isGitRepo === false) {
    return { allowed: true }
  }

  const effectivePlatform = opts?.platform ?? process.platform
  const baseCwd = typeof opts?.cwd === 'string' && opts.cwd.trim()
    ? opts.cwd.trim()
    : (typeof opts?.repoRoot === 'string' && opts.repoRoot.trim() ? opts.repoRoot.trim() : process.cwd())
  const repoRoot = typeof opts?.repoRoot === 'string' && opts.repoRoot.trim()
    ? resolveGuardTargetPath(opts.repoRoot.trim(), baseCwd, effectivePlatform)
    : resolveGuardTargetPath('.', baseCwd, effectivePlatform)

  if (LEAD_FILE_MUTATING_TOOLS.has(toolName)) {
    const paths = collectMutatingPaths(toolName, input)
    const allowedUntracked = resolveSplitBrainTargetSet(
      opts?.allowedUntrackedPaths ?? opts?.untrackedPaths,
      repoRoot,
      effectivePlatform,
    )
    const hasTrackedSet = opts?.trackedFiles !== undefined && opts?.trackedFiles !== null
    const trackedSet = hasTrackedSet
      ? resolveSplitBrainTargetSet(opts.trackedFiles, repoRoot, effectivePlatform)
      : null

    for (const rawPath of paths) {
      const target = resolveGuardTargetPath(rawPath, baseCwd, effectivePlatform)
      if (!isPathInside(target, repoRoot, { platform: effectivePlatform })) continue
      const normTarget = normalizePathCrossPlatform(target, effectivePlatform)
      if (allowedUntracked.has(normTarget)) continue
      if (typeof opts?.isTrackedFile === 'function') {
        if (!opts.isTrackedFile(target)) continue
      } else if (trackedSet) {
        if (!trackedSet.has(normTarget) && !/(?:^|[\\/])\.git(?:[\\/]|$)/u.test(target)) continue
      }
      return {
        allowed: false,
        code: 'MISSION_LEAD_SPLIT_BRAIN_DENIED',
        reason: `Mission từ chối "${toolName}" ("${rawPath}"): trong khi phase="executing" trên nhánh tích hợp "${integrationBranch}", Lead không được sửa tệp theo dõi trong repository chính; hãy giao qua \`mission_dispatch\` hoặc \`mission_add_fix_tasks\`.`,
      }
    }
    return { allowed: true }
  }

  if (LEAD_SHELL_TOOLS.has(toolName)) {
    const command = shellCommandOf(input)
    if (!command) return { allowed: true }
    const isPwsh = toolName.startsWith('pwsh') || effectivePlatform === 'win32'
    const gitHit = findPrimaryCheckoutGitMutation(command, 0, { isPwsh })
    if (gitHit) {
      return {
        allowed: false,
        code: 'MISSION_LEAD_SPLIT_BRAIN_DENIED',
        reason: `Mission từ chối "${toolName}": không được chạy \`${gitHit}\` trực tiếp trên checkout chính trong khi Mission đang thực thi trên nhánh tích hợp "${integrationBranch}". Hãy để Mission Pilot điều phối merge/integration.`,
      }
    }
  }

  return { allowed: true }
}

/**
 * Guard against concurrent or stale duplicate Lead orchestration turns.
 * Pure check usable by controller/hook seams without mutating DSH internals.
 * @returns {{ allowed: true } | { allowed: false, code: string, reason: string }}
 */
export function checkLeadTurnOwnership({
  plan = null,
  turnToken = null,
  activeTurnToken = null,
  ownerSessionId = null,
  callerSessionId = null,
  expectedRevision = null,
  now = Date.now(),
  leaseTtlMs = 0,
} = {}) {
  const effectiveOwner = ownerSessionId ?? plan?.ownerSessionId ?? null
  if (effectiveOwner && callerSessionId && effectiveOwner !== callerSessionId) {
    return {
      allowed: false,
      code: 'MISSION_LEAD_SESSION_MISMATCH',
      reason: `Lượt điều phối Lead từ phiên "${callerSessionId}" không khớp chủ sở hữu hiện tại "${effectiveOwner}".`,
    }
  }
  const effectiveActiveToken = activeTurnToken ?? plan?.activeLeadTurn?.token ?? null
  const activeStartedAt = plan?.activeLeadTurn?.startedAt
  const activeExpired = leaseTtlMs > 0
    && Number.isFinite(activeStartedAt)
    && now - activeStartedAt > leaseTtlMs
  if (effectiveActiveToken && !activeExpired) {
    if (!turnToken) {
      return {
        allowed: false,
        code: 'MISSION_LEAD_CONCURRENT_TURN',
        reason: 'Đã có một lượt điều phối Lead khác đang chạy đồng thời trên Mission này; từ chối thực thi song song (split-brain).',
      }
    }
    if (effectiveActiveToken !== turnToken) {
      return {
        allowed: false,
        code: 'MISSION_LEAD_STALE_TURN',
        reason: `Turn token "${turnToken}" đã cũ hoặc bị thay thế bởi lượt đang hoạt động "${effectiveActiveToken}".`,
      }
    }
  }
  if (Number.isInteger(expectedRevision) && Number.isInteger(plan?.revision) && expectedRevision !== plan.revision) {
    return {
      allowed: false,
      code: 'MISSION_PLAN_STALE_REVISION',
      reason: `Kế hoạch đã chuyển sang revision ${plan.revision} (expected ${expectedRevision}); hủy thao tác trên snapshot cũ.`,
    }
  }
  return { allowed: true }
}

/**
 * Guard against Goal-loop drift and invalid Goal resume after validation budget
 * exhaustion or terminal Mission state (ADR-0014 §4).
 * @returns {{ allowed: boolean, blockGoal: boolean, code?: string, reason?: string }}
 */
export function checkGoalLoopDrift({
  plan = null,
  goal = null,
  round = null,
  maxRounds = null,
  previousRound = null,
  action = null,
} = {}) {
  const blockedCode = plan?.blockedReason?.code ?? null
  if (blockedCode === 'validation-budget-exhausted' || plan?.phase === 'blocked' || plan?.validationBudget?.exhausted === true) {
    return {
      allowed: false,
      blockGoal: true,
      code: 'MISSION_GOAL_BUDGET_BLOCKED',
      reason: 'Mission đã cạn ngân sách kiểm định (validation-budget-exhausted / blocked). Hãy dừng vòng lặp Goal và hướng dẫn người dùng chốt qua `mission_complete` hoặc `/mission`.',
    }
  }
  if (plan?.phase === 'completed' || plan?.phase === 'aborted' || plan?.phase === 'failed') {
    return {
      allowed: false,
      blockGoal: true,
      code: 'MISSION_GOAL_TERMINAL_PHASE',
      reason: `Mission đã ở trạng thái kết thúc ("${plan.phase}"); không tiếp tục vòng lặp Goal (${action ?? 'resume'}).`,
    }
  }
  if (goal?.id && plan?.goalId && goal.id !== plan.goalId) {
    return {
      allowed: false,
      blockGoal: true,
      code: 'MISSION_GOAL_MISMATCH',
      reason: `Goal ID "${goal.id}" không khớp Goal do Mission sở hữu ("${plan.goalId}").`,
    }
  }
  if (Number.isInteger(round) && Number.isInteger(previousRound) && round < previousRound) {
    return {
      allowed: false,
      blockGoal: true,
      code: 'MISSION_GOAL_LOOP_DRIFT',
      reason: `Phát hiện trôi/lùi vòng Goal (round ${round} < previous ${previousRound}); chặn lượt lặp cũ.`,
    }
  }
  if (Number.isInteger(round) && Number.isInteger(maxRounds) && maxRounds > 0 && round >= maxRounds) {
    return {
      allowed: false,
      blockGoal: true,
      code: 'MISSION_GOAL_LOOP_DRIFT',
      reason: `Vòng Goal đã chạm trần (${round}/${maxRounds}); dừng tự động lặp lại.`,
    }
  }
  return { allowed: true, blockGoal: false }
}

export function checkGoalResumeGuard(opts = {}) {
  return checkGoalLoopDrift(opts)
}

/**
 * Policy for the Mission Lead session (P1.6):
 *  - Denies manual `team_task_create` / `team_task_update` so Shared Tasks
 *    cannot drift from `plan.tasks` (`MISSION_TEAM_TASK_DENIED`).
 *  - Denies raw `subagent` / `spawn_subagent` / `create_agent` so Lead delegates
 *    through `mission_dispatch` / `mission_validate` (`MISSION_DELEGATION_MANAGED`).
 *  - Denies file-mutating tools and shell commands targeting Mission Pilot's
 *    runtime storage (`<dshHome>/storages/mission-pilot`, `opts.storageDir`),
 *    installed DSH bundles/plugins under `dshHome`, or `dsh-web.service`
 *    (`MISSION_RUNTIME_PROTECTED`).
 *  - Enforces ADR-0014 Split-Brain Lead guard when `phase === 'executing'`
 *    with an active `integrationBranch`.
 *  - Allows normal repository edits outside `dshHome` (even when the workspace
 *    is named `dsh-mission-pilot`) and allows read-only tools.
 *
 * @returns {{ allowed: true } | { allowed: false, code: string, reason: string }}
 */
export function checkMissionLeadTool(toolName, input, opts = {}) {
  if (typeof toolName !== 'string' || !toolName) return { allowed: true }

  if (MISSION_TEAM_TASK_TOOLS.has(toolName)) {
    return {
      allowed: false,
      code: 'MISSION_TEAM_TASK_DENIED',
      reason: `Mission Pilot tự quản lý đồng bộ Shared Tasks từ plan.tasks; Lead không được gọi "${toolName}" thủ công. Hãy dùng mission_propose_plan, mission_dispatch hoặc mission_add_fix_tasks.`,
    }
  }

  if (MISSION_RAW_DELEGATION_TOOLS.has(toolName)) {
    return {
      allowed: false,
      code: 'MISSION_DELEGATION_MANAGED',
      reason: `Mission Pilot quản lý điều phối subagent; Lead không được gọi "${toolName}" trực tiếp. Hãy dùng \`mission_dispatch\` (cho Worker) hoặc \`mission_validate\` (cho Validator).`,
    }
  }

  if (toolName === 'mission_worker_escalate') {
    return {
      allowed: false,
      code: 'MISSION_LEAD_TOOL_DENIED',
      reason: 'Công cụ "mission_worker_escalate" chỉ dành cho Worker subagent báo tắc nghẽn về Lead; Lead không được gọi công cụ này.',
    }
  }

  const runtimeCheck = checkRuntimeProtectedTool(toolName, input, opts)
  if (!runtimeCheck.allowed) return runtimeCheck

  return checkSplitBrainLeadTool(toolName, input, opts)
}

// ---------------------------------------------------------------------------
// report_path containment (P0-4)
// ---------------------------------------------------------------------------

export const REPORT_EXTENSIONS = Object.freeze(new Set(['.md', '.txt', '.json', '.log']))
export const MAX_REPORT_FILE_BYTES = 512 * 1024

const SENSITIVE_COMPONENT_RE = /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.gnupg|\.kube|.*credentials.*|.*secrets?.*|id_rsa.*|id_ed25519.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks)$/iu

function hasSensitiveComponent(path) {
  return String(path ?? '').split(/[\\/]/).some(part => part && part !== '.' && part !== '..' && SENSITIVE_COMPONENT_RE.test(part))
}

/**
 * Resolve a `report_path` to a real, containment-checked path.
 *
 * Accepted only when the path is absolute, uses an allowlisted text extension,
 * contains no sensitive/credential component, is lexically inside `rootCwd` or
 * the Mission reports directory, has no symlink component below that root, and
 * its realpath is still inside the root. Never follows a symlink.
 *
 * @returns {string} canonical real path safe to open
 */
export function assertReportPathContained(rawPath, {
  rootCwd,
  reportsDir = null,
  reportsDirs = [],
  maxBytes = MAX_REPORT_FILE_BYTES,
} = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('report_path không được rỗng.')
  }
  if (rawPath.includes('\0')) throw new Error('report_path chứa ký tự không hợp lệ.')
  if (!isAbsolute(rawPath)) {
    throw new Error('report_path phải là đường dẫn tuyệt đối tới tệp báo cáo ứng viên.')
  }
  const absolute = resolve(rawPath)
  const extension = extname(absolute).toLowerCase()
  if (!REPORT_EXTENSIONS.has(extension)) {
    throw new Error(
      `report_path chỉ chấp nhận tệp văn bản ${[...REPORT_EXTENSIONS].join(', ')}; nhận được "${extension || '(không có phần mở rộng)'}".`,
    )
  }
  if (hasSensitiveComponent(absolute)) {
    throw new Error('report_path trỏ tới tệp nhạy cảm (credentials/secrets/.env/.ssh/khóa bí mật); Mission từ chối đọc.')
  }

  const nativeRealpath = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync
  const roots = []
  const addRoot = candidate => {
    if (typeof candidate !== 'string' || !candidate.trim()) return
    try {
      roots.push({ declared: resolve(candidate), real: stripWinExtendedPrefix(nativeRealpath(candidate)) })
    } catch { /* unavailable root is simply not allowed */ }
  }
  addRoot(rootCwd)
  addRoot(reportsDir)
  for (const extra of Array.isArray(reportsDirs) ? reportsDirs : []) addRoot(extra)
  if (roots.length === 0) {
    throw new Error('Không xác định được thư mục workspace của Lead để kiểm tra report_path.')
  }

  const match = roots.find(root => isPathInside(absolute, root.declared) || isPathInside(absolute, root.real))
  if (!match) {
    throw new Error(
      `report_path "${rawPath}" nằm ngoài workspace của Lead và thư mục báo cáo Mission; Mission từ chối đọc tệp ngoài phạm vi.`,
    )
  }

  assertNoSymlinkWithin(isPathInside(absolute, match.declared) ? match.declared : match.real, absolute)

  let real
  try {
    real = stripWinExtendedPrefix(nativeRealpath(absolute))
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`Không tìm thấy tệp báo cáo tại report_path "${rawPath}".`)
    throw error
  }
  if (!roots.some(root => isPathInside(real, root.real))) {
    throw new Error(`report_path "${rawPath}" trỏ ra ngoài phạm vi cho phép qua symlink; Mission từ chối.`)
  }
  if (hasSensitiveComponent(real)) {
    throw new Error('report_path trỏ tới tệp nhạy cảm; Mission từ chối đọc.')
  }

  const st = statSync(real)
  if (!st.isFile()) throw new Error(`report_path "${rawPath}" không phải tệp thường.`)
  if (st.size === 0) throw new Error(`Tệp báo cáo tại "${rawPath}" đang rỗng.`)
  if (st.size > maxBytes) {
    throw new Error(`Tệp báo cáo tại "${rawPath}" vượt quá giới hạn ${Math.round(maxBytes / 1024)} KB.`)
  }
  return real
}
