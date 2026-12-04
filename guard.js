// Capability-based tool guard policies for Mission roles + report_path containment.
//
// DSH's `tools.guard` hook is the only monotonic enforcement point the plugin
// has: a guard can deny a call but never grant one. This module keeps the
// policies pure and synchronous so they are easy to test and safe to evaluate
// on every tool invocation.
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'

/** Tools a read-only Worker or read-only Validator may call (fail-closed). */
export const READONLY_ALLOWED_TOOLS = Object.freeze(new Set([
  // File inspection (path arguments are contained to the child's workspace).
  'read',
  'read_image',
  'glob',
  'grep',
  // Network / knowledge, read-only.
  'web_search',
  'web_fetch',
  'skill',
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
  'spawn_subagent',
  'create_agent',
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
  'mission_complete',
])

const PLANNING_MUTATING_RE = /(?:^|_)(?:write|edit|create|delete|remove|update|apply|patch|move|rename|mkdir|install|uninstall|exec|execute|shell|kill|send|interrupt|spawn|dispatch|complete)(?:_|$)/iu
const PLANNING_SHELL_RE = /(?:bash|pwsh|terminal|shell)/iu

/**
 * True when `child` is the same path as `parent` or lives underneath it.
 * Purely lexical; callers must additionally resolve symlinks when the target exists.
 */
export function isPathInside(child, parent) {
  if (typeof child !== 'string' || typeof parent !== 'string' || !child || !parent) return false
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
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
  for (const part of rel.split(sep)) {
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

/**
 * Validate path arguments of an allowlisted read-only tool against the child's
 * allowed roots. Symlinks are rejected, so a link inside the workspace cannot
 * be used to read a file outside it.
 * @returns {string|undefined} denial reason
 */
export function checkReadonlyPathArgs(toolName, args, allowedRoots) {
  const keys = READONLY_PATH_ARGS[toolName]
  if (!keys || !args || typeof args !== 'object') return undefined
  const roots = (Array.isArray(allowedRoots) ? allowedRoots : [])
    .filter(root => typeof root === 'string' && root)
    .map(root => resolve(root))
  if (roots.length === 0) return `Mission từ chối "${toolName}": không xác định được thư mục được phép của tác vụ chỉ đọc.`
  for (const key of keys) {
    const value = args[key]
    if (typeof value !== 'string' || !value.trim()) continue
    const target = isAbsolute(value) ? resolve(value) : resolve(roots[0], value)
    if (!roots.some(root => isPathInside(target, root))) {
      return `Mission từ chối "${toolName}": đường dẫn "${value}" nằm ngoài workspace được phép của tác vụ chỉ đọc.`
    }
    const root = roots.find(candidate => isPathInside(target, candidate))
    try {
      assertNoSymlinkWithin(root, target)
      let real
      try {
        real = realpathSync(target)
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
      if (!roots.some(candidate => isPathInside(real, candidate))) {
        return `Mission từ chối "${toolName}": đường dẫn "${value}" trỏ ra ngoài workspace được phép qua symlink.`
      }
    } catch (error) {
      return `Mission từ chối "${toolName}": ${error?.message || String(error)}`
    }
  }
  return undefined
}

/**
 * Policy for read-only Workers and read-only Validators: strict allowlist,
 * default-deny for unknown/MCP/delegation/shell/mutation tools.
 * @returns {{reason: string, info: {name: string, code: string}}|undefined}
 */
export function checkReadonlyTool(toolName, args, { allowedRoots = [] } = {}) {
  if (READONLY_DENIED_TOOLS.has(toolName) || !READONLY_ALLOWED_TOOLS.has(toolName)) {
    return denial(
      `Mission từ chối: tác vụ chỉ đọc không được phép sử dụng công cụ "${toolName}". `
      + 'Chỉ các công cụ đọc/khảo sát đã được allowlist mới được chạy.',
      'MissionReadonlyGuardError',
      'MISSION_READONLY_DENIED',
    )
  }
  const pathReason = checkReadonlyPathArgs(toolName, args, allowedRoots)
  if (pathReason) {
    return denial(pathReason, 'MissionReadonlyPathGuardError', 'MISSION_READONLY_PATH_DENIED')
  }
  return undefined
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
  for (const key of ['command', 'cmd', 'script', 'commandLine', 'input']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value
    if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value.join(' ')
  }
  return null
}

/**
 * Policy for the User Testing Validator (P1-2):
 *  - file-editing/writing, delegation, Goal and unknown tools are blocked;
 *  - read-only inspection is allowed with the same containment as Scrutiny;
 *  - `bash`/`pwsh` are allowed only inside an isolated integration worktree and
 *    only when the command does not mutate the checkout or cross the boundary.
 * When no integration worktree exists the strict read-only profile applies.
 * @returns {{reason: string, info: {name: string, code: string}}|undefined}
 */
export function checkUserTestingTool(toolName, args, { allowedRoots = [], integrationWorktree = null } = {}) {
  if (!integrationWorktree) {
    return checkReadonlyTool(toolName, args, { allowedRoots })
  }
  if (READONLY_DENIED_TOOLS.has(toolName) && !USER_TESTING_SHELL_TOOLS.has(toolName)) {
    return denial(
      `Mission từ chối: User Testing Validator không được sử dụng công cụ thay đổi hệ thống "${toolName}". `
      + 'Chỉ đọc, khảo sát và lệnh kiểm chứng trong integration worktree mới được phép.',
      'MissionUserTestingGuardError',
      'MISSION_USER_TESTING_DENIED',
    )
  }
  if (READONLY_ALLOWED_TOOLS.has(toolName)) {
    const pathReason = checkReadonlyPathArgs(toolName, args, allowedRoots)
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
    if (USER_TESTING_DENIED_COMMAND_RE.test(command)) {
      return denial(
        `Mission từ chối "${toolName}": lệnh "${command.slice(0, 160)}" có thể thay đổi mã nguồn, Git hoặc vượt phạm vi integration worktree. `
        + 'User Testing chỉ được chạy lệnh kiểm chứng không sửa checkout.',
        'MissionUserTestingShellGuardError',
        'MISSION_USER_TESTING_COMMAND_DENIED',
      )
    }
    return undefined
  }
  return denial(
    `Mission từ chối: User Testing Validator không được phép sử dụng công cụ "${toolName}".`,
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
export function checkPlanningTool(toolName, { approved = false, phase = 'planning' } = {}) {
  if (approved || phase !== 'planning') return undefined
  if (PLANNING_EXPLICIT_DENY.has(toolName) || PLANNING_MUTATING_RE.test(toolName) || PLANNING_SHELL_RE.test(toolName)) {
    return denial(
      `Mission đang trong giai đoạn lập kế hoạch: công cụ "${toolName}" có thể thay đổi mã nguồn/hệ thống nên bị chặn. `
      + 'Hãy hoàn tất khảo sát chỉ đọc, gọi mission_propose_plan và chờ người dùng duyệt kế hoạch.',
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
// report_path containment (P0-4)
// ---------------------------------------------------------------------------

export const REPORT_EXTENSIONS = Object.freeze(new Set(['.md', '.txt', '.json', '.log']))
export const MAX_REPORT_FILE_BYTES = 512 * 1024

const SENSITIVE_COMPONENT_RE = /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.gnupg|\.kube|.*credentials.*|.*secrets?.*|id_rsa.*|id_ed25519.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks)$/iu

function hasSensitiveComponent(path) {
  return path.split(sep).some(part => part && part !== '.' && part !== '..' && SENSITIVE_COMPONENT_RE.test(part))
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

  const roots = []
  if (typeof rootCwd === 'string' && rootCwd) {
    try {
      roots.push({ declared: resolve(rootCwd), real: realpathSync(rootCwd) })
    } catch { /* unavailable root is simply not allowed */ }
  }
  if (typeof reportsDir === 'string' && reportsDir) {
    try {
      roots.push({ declared: resolve(reportsDir), real: realpathSync(reportsDir) })
    } catch { /* reports dir may not exist yet */ }
  }
  if (roots.length === 0) {
    throw new Error('Không xác định được thư mục workspace của Lead để kiểm tra report_path.')
  }

  const match = roots.find(root => isPathInside(absolute, root.declared))
  if (!match) {
    throw new Error(
      `report_path "${rawPath}" nằm ngoài workspace của Lead và thư mục báo cáo Mission; Mission từ chối đọc tệp ngoài phạm vi.`,
    )
  }

  assertNoSymlinkWithin(match.declared, absolute)

  let real
  try {
    real = realpathSync(absolute)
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
