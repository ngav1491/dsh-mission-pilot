// Git workspace inspection and automatic linked-worktree management for Mission Pilot.
// Read-only tasks (`mode: 'readonly'`) and Validator runs operate directly on an
// existing canonical directory without requiring a separate Git worktree.
// Write tasks (`mode: 'worktree'`) automatically get an isolated linked Git worktree.
import { mkdir, realpath, rm, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

async function gitRaw(cwd, args, timeout = 10_000) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES']) {
    delete env[key]
  }
  const { stdout } = await run('git', ['-C', cwd, ...args], {
    env,
    timeout,
    maxBuffer: 2 * 1024 * 1024,
    encoding: 'utf8',
  })
  return stdout.replace(/\r?\n$/, '')
}

async function git(cwd, ...args) {
  try {
    return await gitRaw(cwd, args)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('Không tìm thấy lệnh git trên máy chủ DSH.')
    const stderr = typeof error?.stderr === 'string' && error.stderr.trim() ? ` (${error.stderr.trim().split('\n')[0]})` : ''
    throw new Error(`Không thực hiện được truy vấn Git tại "${cwd}"${stderr}.`)
  }
}

export async function canonicalDirectory(path, label = 'Thư mục') {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\x00-\x1f]/.test(path)) {
    throw new Error(`${label} phải là đường dẫn tuyệt đối, không chứa ký tự điều khiển.`)
  }
  let resolved
  try {
    resolved = await realpath(path)
  } catch {
    throw new Error(`${label} không tồn tại hoặc không truy cập được: ${path}`)
  }
  let info
  try {
    info = await stat(resolved)
  } catch {
    throw new Error(`${label} không truy cập được: ${resolved}`)
  }
  if (!info.isDirectory()) throw new Error(`${label} không phải là thư mục: ${resolved}`)
  return resolved
}

function safeSlug(input, maxLen = 28) {
  const clean = String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '')
  return clean || 'task'
}

/**
 * Non-throwing Git inspection for diagnostics and read-only vs worktree checks.
 * @param {string} cwd
 */
export async function inspectGitRepo(cwd) {
  try {
    const dir = await canonicalDirectory(cwd, 'Thư mục làm việc')
    const topRaw = await gitRaw(dir, ['rev-parse', '--show-toplevel'])
    const topLevel = await canonicalDirectory(topRaw, 'Gốc Git repository')
    let head = null
    try {
      head = await gitRaw(topLevel, ['rev-parse', '--verify', 'HEAD'])
    } catch {
      head = null
    }
    let branch = null
    try {
      branch = await gitRaw(topLevel, ['symbolic-ref', '--short', '-q', 'HEAD'])
    } catch {
      branch = null
    }
    const status = await gitRaw(topLevel, ['status', '--porcelain'])
    return {
      isGitRepo: true,
      cwd: dir,
      topLevel,
      subPath: relative(topLevel, dir),
      head,
      branch,
      dirty: status.trim().length > 0,
    }
  } catch {
    return { isGitRepo: false, cwd }
  }
}

/**
 * Accept a candidate only when it is the root of a linked worktree of the same
 * repository as `rootCwd` (or its enclosing repo root), on its own attached branch,
 * and not locked, prunable or checked out twice.
 * @param {string} rootCwd absolute Lead checkout root (or directory inside it)
 * @param {string} candidate absolute worker worktree root
 * @returns {Promise<string>} canonical absolute worktree root
 */
export async function validateWorktree(rootCwd, candidate) {
  for (const [value, label] of [[rootCwd, 'Thư mục của Lead'], [candidate, 'Worktree được giao']]) {
    if (typeof value !== 'string' || !isAbsolute(value) || /[\x00-\x1f]/.test(value)) {
      throw new Error(`${label} phải là đường dẫn tuyệt đối, không chứa ký tự điều khiển.`)
    }
  }
  const [rootDir, child] = await Promise.all([
    canonicalDirectory(rootCwd, 'Thư mục của Lead'),
    canonicalDirectory(candidate, 'Worktree được giao'),
  ])

  let rootTopRaw, childTopRaw
  try {
    ;[rootTopRaw, childTopRaw] = await Promise.all([
      gitRaw(rootDir, ['rev-parse', '--show-toplevel']),
      gitRaw(child, ['rev-parse', '--show-toplevel']),
    ])
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('Không tìm thấy lệnh git trên máy chủ DSH.')
    throw new Error('Lead và worktree được giao phải nằm trong một repository Git hợp lệ.')
  }

  const [root, childTop] = await Promise.all([
    canonicalDirectory(rootTopRaw, 'Gốc worktree của Lead'),
    canonicalDirectory(childTopRaw, 'Gốc worktree được giao'),
  ])

  if (root === child || rootDir === child) {
    throw new Error('Không giao task sửa file (worktree) trực tiếp trên chính checkout của Lead. Hãy dùng worktree cô lập.')
  }
  if (childTop !== child) {
    throw new Error('Worktree được giao phải là thư mục gốc của worktree, không phải thư mục con.')
  }

  const [rootCommon, childCommon, listed] = await Promise.all([
    git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    git(child, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    git(root, 'worktree', 'list', '--porcelain', '-z'),
  ])
  if (await canonicalDirectory(rootCommon, 'Git chung của Lead') !== await canonicalDirectory(childCommon, 'Git chung của worktree')) {
    throw new Error('Lead và worker phải thuộc cùng một repository Git.')
  }

  const records = listed.split('\0\0').map(record => record.split('\0'))
  const entry = records.find(record => record[0] === `worktree ${child}`)
  if (!entry) throw new Error('Worktree này không có trong danh sách worktree của repository.')
  if (records[0] === entry) throw new Error('Đây là checkout chính của repository, không phải worktree phụ.')
  if (entry.some(field => /^(locked|prunable)( |$)/.test(field))) {
    throw new Error('Worktree đang bị khóa hoặc có thể bị dọn; hãy xử lý trước khi giao việc.')
  }
  const branch = entry.find(field => field.startsWith('branch '))
  if (!branch) throw new Error('Worktree phải ở trạng thái gắn với một nhánh, không phải detached HEAD.')
  if (records.some(record => record !== entry && record.includes(branch))) {
    throw new Error('Nhánh này đang được checkout tại một worktree khác.')
  }
  return child
}

/**
 * Automatically create (or reuse on task retry) a clean linked Git worktree
 * outside the user's checkout so `git status` in the main repo stays untouched.
 * @param {string} rootCwd Lead working directory
 * @param {{ worktreeRoot: string, missionId: string, taskId: string }} options
 */
export async function ensureTaskWorktree(rootCwd, { worktreeRoot, missionId, taskId }) {
  const repo = await inspectGitRepo(rootCwd)
  if (!repo.isGitRepo || !repo.topLevel) {
    throw new Error(`Thư mục "${rootCwd}" không nằm trong repository Git nên không thể tạo worktree cô lập cho task "${taskId}". Nếu đây là tác vụ chỉ đọc/đánh giá, hãy đặt mode="readonly".`)
  }
  if (!repo.head) {
    throw new Error(`Repository Git tại "${repo.topLevel}" chưa có commit khởi tạo (HEAD) nên chưa thể tách worktree.`)
  }
  if (typeof worktreeRoot !== 'string' || !isAbsolute(worktreeRoot)) {
    throw new Error('Thiếu thư mục gốc lưu trữ worktree của Mission.')
  }

  const mSlug = safeSlug(missionId, 16)
  const tSlug = safeSlug(taskId, 24)
  const parentDir = join(worktreeRoot, mSlug)
  await mkdir(parentDir, { recursive: true })
  const parentReal = await canonicalDirectory(parentDir, 'Thư mục chứa worktree Mission')
  const candidateDir = join(parentReal, tSlug)
  const baseBranch = `mission/${mSlug}/${tSlug}`

  // Reuse an already-provisioned valid worktree on task retry.
  try {
    const existing = await validateWorktree(repo.topLevel, candidateDir)
    const branch = await gitRaw(existing, ['symbolic-ref', '--short', 'HEAD'])
    const cwd = repo.subPath ? join(existing, repo.subPath) : existing
    return { worktreeTop: existing, cwd, branch, baseHead: repo.head, reused: true }
  } catch {
    /* Not yet created; proceed to provision a fresh linked worktree. */
  }

  // Prune any stale git worktree metadata before creating.
  await gitRaw(repo.topLevel, ['worktree', 'prune']).catch(() => {})

  let branch = baseBranch
  let branchExists = false
  try {
    await gitRaw(repo.topLevel, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
    branchExists = true
  } catch {
    branchExists = false
  }

  if (branchExists) {
    branch = `${baseBranch}-${Date.now().toString(36).slice(-4)}`
  }

  await git(repo.topLevel, 'worktree', 'add', '-q', '-b', branch, candidateDir, repo.head)
  const verifiedTop = await validateWorktree(repo.topLevel, candidateDir)
  const cwd = repo.subPath ? join(verifiedTop, repo.subPath) : verifiedTop
  return { worktreeTop: verifiedTop, cwd, branch, baseHead: repo.head, reused: false }
}

/**
 * Inspect commits and uncommitted edits inside a task's worktree after a worker finishes.
 */
export async function summarizeWorktreeState(worktreeTop, baseHead) {
  try {
    const head = await gitRaw(worktreeTop, ['rev-parse', 'HEAD'])
    const branch = await gitRaw(worktreeTop, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => null)
    const statusRaw = await gitRaw(worktreeTop, ['status', '--porcelain'])
    const dirtyFiles = statusRaw.split('\n').map(line => line.trim()).filter(Boolean)
    let commits = []
    if (baseHead && head && baseHead !== head) {
      const logRaw = await gitRaw(worktreeTop, ['log', '--oneline', `${baseHead}..HEAD`]).catch(() => '')
      commits = logRaw.split('\n').map(line => line.trim()).filter(Boolean)
    }
    return {
      branch,
      head,
      baseHead: baseHead ?? null,
      commits,
      dirtyFiles,
      hasChanges: commits.length > 0 || dirtyFiles.length > 0,
    }
  } catch {
    return null
  }
}

/**
 * Safely remove temporary Mission worktrees that have NO uncommitted files and
 * NO unmerged commits relative to the Lead repository `HEAD`. Worktrees carrying
 * unintegrated work are preserved so zero code is ever lost.
 */
export async function cleanupMissionWorktrees(rootCwd, worktrees = {}) {
  const removed = []
  const kept = []
  const entries = Object.entries(worktrees ?? {})
  if (entries.length === 0) return { removed, kept }

  const repo = await inspectGitRepo(rootCwd)
  if (!repo.isGitRepo || !repo.topLevel) return { removed, kept }

  for (const [taskId, info] of entries) {
    const wtPath = info?.worktreeTop || info?.cwd
    if (!wtPath) continue
    try {
      await stat(wtPath)
    } catch {
      removed.push(wtPath)
      continue
    }
    const state = await summarizeWorktreeState(wtPath, info?.baseHead)
    if (!state) {
      kept.push({ taskId, cwd: wtPath, branch: info?.branch ?? null, reason: 'không đọc được trạng thái Git' })
      continue
    }
    if (state.dirtyFiles.length > 0) {
      kept.push({ taskId, cwd: wtPath, branch: state.branch, reason: `còn ${state.dirtyFiles.length} tệp chưa commit` })
      continue
    }
    let mergedIntoLead = true
    if (state.head && repo.head && state.head !== repo.head) {
      try {
        await gitRaw(repo.topLevel, ['merge-base', '--is-ancestor', state.head, repo.head])
        mergedIntoLead = true
      } catch {
        mergedIntoLead = false
      }
    }
    if (!mergedIntoLead) {
      kept.push({ taskId, cwd: wtPath, branch: state.branch, reason: 'còn commit trên nhánh task chưa gộp vào nhánh chính' })
      continue
    }
    try {
      await gitRaw(repo.topLevel, ['worktree', 'remove', wtPath])
      if (state.branch && state.branch.startsWith('mission/')) {
        await gitRaw(repo.topLevel, ['branch', '-d', state.branch]).catch(() => {})
      }
      await rm(wtPath, { recursive: true, force: true }).catch(() => {})
      removed.push(wtPath)
    } catch {
      kept.push({ taskId, cwd: wtPath, branch: state.branch, reason: 'git worktree remove từ chối xóa' })
    }
  }
  await gitRaw(repo.topLevel, ['worktree', 'prune']).catch(() => {})
  return { removed, kept }
}
