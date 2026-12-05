// Capability-based tool guard policies for Mission roles + report_path containment.
//
// DSH's `tools.guard` hook is the only monotonic enforcement point the plugin
// has: a guard can deny a call but never grant one. This module keeps the
// policies pure and synchronous so they are easy to test and safe to evaluate
// on every tool invocation.
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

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
  // Structured output reporting (required by DSH outputSchema on Validators).
  'structured_output',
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
  for (const key of ['command', 'cmd', 'script', 'commandLine', 'CommandLine', 'input']) {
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
  if (toolName === 'structured_output') {
    return undefined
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
// Mission Lead runtime protection & Shared Tasks guard (P1.6)
// ---------------------------------------------------------------------------

/** Shared Tasks tools Mission owns via one-way projection from `plan.tasks`. */
export const MISSION_TEAM_TASK_TOOLS = Object.freeze(new Set([
  'team_task_create',
  'team_task_update',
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

function tryRealpath(target) {
  try {
    return realpathSync(target)
  } catch {
    return null
  }
}

/**
 * Resolve symlinks on the nearest existing ancestor so symlink escapes to a
 * not-yet-created file inside a protected directory are still detected.
 */
function resolveRealpathWithMissingTail(target) {
  let cursor = resolve(target)
  const tail = []
  for (let i = 0; i < 64; i++) {
    const real = tryRealpath(cursor)
    if (real) return tail.length > 0 ? resolve(real, ...tail.reverse()) : real
    const parent = dirname(cursor)
    if (parent === cursor) return null
    tail.push(relative(parent, cursor))
    cursor = parent
  }
  return null
}

function expandPathVars(raw, dshHome) {
  let value = String(raw ?? '').trim()
  if (!value) return ''
  const home = homedir()
  value = value.replace(/\$\{DSH_HOME\}|\$DSH_HOME\b|%DSH_HOME%/g, dshHome)
  value = value.replace(/\$\{HOME\}|\$HOME\b/g, home)
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(home, value.slice(2))
  }
  return value
}

function uniqueResolvedRoots(paths) {
  const seen = new Set()
  for (const item of paths) {
    if (typeof item !== 'string' || !item.trim()) continue
    const resolved = resolve(item.trim())
    seen.add(resolved)
    const real = tryRealpath(resolved)
    if (real) seen.add(real)
  }
  return [...seen]
}

function matchProtectedZone(candidate, { dshHomes, storageDirs }) {
  for (const sDir of storageDirs) {
    if (isPathInside(candidate, sDir)) return 'Mission Pilot runtime storage'
  }
  for (const home of dshHomes) {
    if (isPathInside(candidate, join(home, 'storages', 'mission-pilot'))) {
      return 'Mission Pilot runtime storage'
    }
    const bundlesDir = join(home, 'bundles')
    if (isPathInside(candidate, bundlesDir)) {
      const rel = relative(bundlesDir, candidate)
      if (rel) {
        const first = rel.split(sep)[0]
        if (first && first.startsWith('dsh-mission-pilot')) {
          return 'DSH Mission Pilot bundle'
        }
      }
    }
    const profilesDir = join(home, 'profiles')
    if (isPathInside(candidate, profilesDir)) {
      const rel = relative(profilesDir, candidate)
      if (rel) {
        const parts = rel.split(sep)
        if (parts.length >= 4 && parts[0] && parts[1] === 'node_modules' && parts[2] === '@local'
          && parts[3].startsWith('dsh-mission-pilot')) {
          return 'DSH Mission Pilot installed plugin'
        }
        if (parts.length >= 3 && parts[0] && parts[1] === 'node_modules'
          && parts[2].startsWith('dsh-mission-pilot')) {
          return 'DSH Mission Pilot installed plugin'
        }
      }
    }
  }
  return null
}

function checkProtectedCandidate(rawPath, { dshHome, dshHomes, storageDirs, baseDirs }) {
  const expanded = expandPathVars(rawPath, dshHome)
  if (!expanded || expanded.includes('\0')) return null
  const candidates = isAbsolute(expanded)
    ? [resolve(expanded)]
    : baseDirs.map(base => resolve(base, expanded))
  for (const candidate of candidates) {
    const lexicalHit = matchProtectedZone(candidate, { dshHomes, storageDirs })
    if (lexicalHit) return { zone: lexicalHit, target: candidate }
    const real = resolveRealpathWithMissingTail(candidate)
    if (real && real !== candidate) {
      const realHit = matchProtectedZone(real, { dshHomes, storageDirs })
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

function extractShellCdDirs(command, dshHome, initialBaseDirs) {
  const dirs = []
  for (const match of command.matchAll(/(?:^|[;&|(\n])\s*cd\s+(?:--?\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/g)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (!raw || raw === '-') continue
    const expanded = expandPathVars(raw, dshHome)
    if (!expanded) continue
    if (isAbsolute(expanded)) {
      dirs.push(resolve(expanded))
    } else {
      for (const base of initialBaseDirs) dirs.push(resolve(base, expanded))
    }
  }
  return dirs
}

function mentionsProgrammaticProtectedRuntime(command, dshHome) {
  const escapedHome = dshHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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
 * Policy for the Mission Lead session (P1.6):
 *  - Denies manual `team_task_create` / `team_task_update` so Shared Tasks
 *    cannot drift from `plan.tasks` (`MISSION_TEAM_TASK_DENIED`).
 *  - Denies file-mutating tools and shell commands targeting Mission Pilot's
 *    runtime storage (`<dshHome>/storages/mission-pilot`, `opts.storageDir`),
 *    installed DSH bundles/plugins under `dshHome`, or `dsh-web.service`
 *    (`MISSION_RUNTIME_PROTECTED`).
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

  const isMutating = LEAD_FILE_MUTATING_TOOLS.has(toolName)
  const isShell = LEAD_SHELL_TOOLS.has(toolName)
  if (!isMutating && !isShell) return { allowed: true }

  const rawDshHome = typeof opts?.dshHome === 'string' && opts.dshHome.trim()
    ? opts.dshHome.trim()
    : (process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
  const dshHome = resolve(expandPathVars(rawDshHome, homedir()))
  const dshHomes = uniqueResolvedRoots([dshHome])
  const storageDirs = uniqueResolvedRoots([
    typeof opts?.storageDir === 'string' && opts.storageDir.trim()
      ? expandPathVars(opts.storageDir.trim(), dshHome)
      : null,
  ])
  const baseCwd = typeof opts?.cwd === 'string' && opts.cwd.trim()
    ? resolve(expandPathVars(opts.cwd.trim(), dshHome))
    : process.cwd()
  const baseDirs = [baseCwd]

  if (isMutating) {
    const paths = collectMutatingPaths(toolName, input)
    for (const rawPath of paths) {
      const hit = checkProtectedCandidate(rawPath, { dshHome, dshHomes, storageDirs, baseDirs })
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
        const hit = checkProtectedCandidate(input[cwdKey], { dshHome, dshHomes, storageDirs, baseDirs })
        if (hit) {
          return {
            allowed: false,
            code: 'MISSION_RUNTIME_PROTECTED',
            reason: `Mission từ chối "${toolName}": thư mục chạy lệnh trỏ vào ${hit.zone} ("${hit.target}").`,
          }
        }
        const expandedCwd = expandPathVars(input[cwdKey], dshHome)
        if (expandedCwd) {
          baseDirs.push(isAbsolute(expandedCwd) ? resolve(expandedCwd) : resolve(baseCwd, expandedCwd))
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

  const cdDirs = extractShellCdDirs(command, dshHome, baseDirs)
  for (const dir of cdDirs) {
    const hit = checkProtectedCandidate(dir, { dshHome, dshHomes, storageDirs, baseDirs })
    if (hit) {
      return {
        allowed: false,
        code: 'MISSION_RUNTIME_PROTECTED',
        reason: `Mission từ chối "${toolName}": lệnh shell truy cập ${hit.zone} ("${hit.target}").`,
      }
    }
  }
  const allBaseDirs = [...new Set([...baseDirs, ...cdDirs])]

  const checkBareNames = allBaseDirs.some(dir =>
    dshHomes.some(h => isPathInside(dir, h) || isPathInside(h, dir))
    || storageDirs.some(s => isPathInside(dir, s) || isPathInside(s, dir)))

  for (const token of extractShellPathTokens(command)) {
    if (!/[\\/~$]/.test(token) && !checkBareNames) {
      continue
    }
    const hit = checkProtectedCandidate(token, { dshHome, dshHomes, storageDirs, baseDirs: allBaseDirs })
    if (hit) {
      return {
        allowed: false,
        code: 'MISSION_RUNTIME_PROTECTED',
        reason: `Mission từ chối "${toolName}": lệnh shell tác động vào ${hit.zone} ("${hit.target}").`,
      }
    }
  }

  const programmaticHit = mentionsProgrammaticProtectedRuntime(command, dshHome)
  if (programmaticHit) {
    return {
      allowed: false,
      code: 'MISSION_RUNTIME_PROTECTED',
      reason: `Mission từ chối "${toolName}": lệnh shell có dấu hiệu truy cập trực tiếp ${programmaticHit} dưới DSH_HOME.`,
    }
  }

  return { allowed: true }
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
