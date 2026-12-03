import { validateLiveRoute } from './models.js'
import { canonicalDirectory, validateWorktree } from './worktree.js'

// dsh-subagent requires 1..32 lowercase letters, digits, or hyphens starting
// with a letter, and never "lead".
const VALID_NAME = /^(?!lead$)[a-z][a-z0-9-]{0,31}$/
export const MAX_DISPATCH_PROMPT_CHARS = 64_000

function reject(reason) {
  return new Error(`Mission từ chối cấp việc: ${reason}`)
}

export function makeSubagentName(role, labelId, nonce) {
  const suffix = String(nonce ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6) || '0001'
  if (role === 'validator') {
    return `mv-${suffix}`.slice(0, 32)
  }
  const slug = String(labelId ?? 'task')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 18)
    .replace(/-+$/g, '') || 'task'
  return `mw-${slug}-${suffix}`.slice(0, 32)
}

/**
 * Start one Mission child (`worker` or `validator`) under the root Lead session.
 * - Uses `delivery: 'parent'` by default so child completion automatically
 *   delivers a settlement message to the Lead inbox and wakes the Lead session on WebUI.
 * - `mode: 'worktree'` enforces a strict linked Git worktree distinct from Lead.
 * - `mode: 'readonly'` (and `role: 'validator'`) runs directly on an existing canonical
 *   directory without requiring a separate Git worktree.
 */
export async function dispatchRole(
  ctx,
  invocation,
  { role, mode, route, prompt, name, label, cwd, worktreeTop, delivery = 'parent', signal },
) {
  signal?.throwIfAborted()
  if (role !== 'worker' && role !== 'validator') throw reject('vai trò không hợp lệ')
  const effectiveMode = role === 'validator' ? 'readonly' : (mode ?? 'worktree')
  if (effectiveMode !== 'readonly' && effectiveMode !== 'worktree') {
    throw reject('chế độ thực thi (mode) phải là readonly hoặc worktree')
  }
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_DISPATCH_PROMPT_CHARS) {
    throw reject(`prompt rỗng hoặc vượt quá giới hạn ${MAX_DISPATCH_PROMPT_CHARS.toLocaleString('vi-VN')} ký tự`)
  }
  if (typeof name !== 'string' || !VALID_NAME.test(name)) {
    throw reject(`tên activation "${name}" không hợp lệ (cần 1–32 ký tự chữ thường/số/gạch ngang)`)
  }

  const parent = invocation.agent
  const subagents = ctx.get('subagents')
  const agents = ctx.get('agents')
  const directory = ctx.get('workingDirectory')
  const teams = ctx.get('agentTeams')
  if (typeof subagents?.startActivation !== 'function') throw reject('dịch vụ subagent không khả dụng')
  if (agents?.get(parent?.session?.id) !== parent) throw reject('phiên Lead không còn hoạt động')
  if (subagents.rootOf(parent) !== parent) throw reject('chỉ cấp việc từ phiên gốc (Lead)')

  if (teams?.isEnabled(parent) !== true) {
    if (typeof teams?.setEnabled === 'function') {
      await teams.setEnabled(parent, true, signal)
    } else {
      throw reject('hãy bật Enable agent teamwork ở phiên này trước khi cấp việc')
    }
  }

  const rootCwd = directory?.get(parent.session)
  if (!rootCwd) throw reject('không xác định được thư mục làm việc của phiên Lead')

  let checkedCwd
  if (effectiveMode === 'worktree') {
    const targetTop = worktreeTop ?? cwd
    const verifiedTop = await validateWorktree(rootCwd, targetTop)
    checkedCwd = cwd && cwd !== targetTop ? await canonicalDirectory(cwd, 'Thư mục con trong worktree') : verifiedTop
    if (!checkedCwd.startsWith(verifiedTop)) {
      throw reject('thư mục thực thi nằm ngoài worktree đã xác thực')
    }
  } else {
    checkedCwd = await canonicalDirectory(cwd ?? rootCwd, 'Thư mục làm việc')
  }
  signal?.throwIfAborted()

  const resolved = await validateLiveRoute(ctx, route, parent, signal)
  if (resolved.provider !== route.provider || resolved.model !== route.model
    || (route.reasoningEffort !== undefined && resolved.reasoningEffort !== route.reasoningEffort)) {
    throw reject('route hoặc reasoning effort đã thay đổi; hãy kiểm tra lại cấu hình model')
  }
  signal?.throwIfAborted()

  const provider = subagents.getProvider('spawn')
  if (!provider) throw reject('thiếu backend subagent "spawn"')
  if (provider.capabilities?.agentOptions !== true || provider.capabilities?.depthLimit !== true) {
    throw reject('backend "spawn" không hỗ trợ chọn model riêng và giới hạn độ sâu')
  }
  if (directory?.get(parent.session) !== rootCwd) throw reject('thư mục làm việc của Lead đã thay đổi')

  return subagents.startActivation({
    provider: 'spawn',
    parent,
    name,
    label: label || `Mission · ${role}`,
    cwd: checkedCwd,
    // Depth 1 allows this child to execute (0 + 1 <= 1) while blocking grandchildren (2 > 1).
    maxDepth: 1,
    agentOptions: {
      provider: resolved.provider,
      model: resolved.model,
      reasoningEffort: resolved.reasoningEffort,
    },
    prompt: [{ type: 'text', text: prompt }],
    signal,
    delivery,
  })
}
