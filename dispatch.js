import { randomBytes } from 'node:crypto'
import { validateLiveRoute } from './models.js'
import { canonicalDirectory, isPathInside, validateWorktree } from './worktree.js'

// dsh-subagent requires 1..32 lowercase letters, digits, or hyphens starting
// with a letter, and never "lead".
const VALID_NAME = /^(?!lead$)[a-z][a-z0-9-]{0,31}$/
const MAX_START_ATTEMPTS = 3
export const MAX_DISPATCH_PROMPT_CHARS = 64_000

function reject(reason) {
  return new Error(`Mission từ chối cấp việc: ${reason}`)
}

function isDuplicateAgentNameError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === 'DUPLICATE_AGENT_NAME') return true
  return /\bDUPLICATE_AGENT_NAME\b/.test(String(error.message ?? ''))
}

function deriveRetryLabel(role, originalName, label) {
  const prefix = role === 'validator' ? 'mv-' : 'mw-'
  const base = originalName.startsWith(prefix) ? originalName.slice(prefix.length) : originalName
  const parts = base.split('-').filter(Boolean)
  if (parts.length > 1) parts.pop()
  const candidate = parts.join('-')
  return candidate || label || (role === 'validator' ? 'val' : 'task')
}

export function makeSubagentName(role, labelId, nonce) {
  const suffix = String(nonce ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 10) || randomBytes(5).toString('hex')
  const isValidator = role === 'validator'
  const prefix = isValidator ? 'mv' : 'mw'
  const fallback = isValidator ? 'val' : 'task'
  const slug = String(labelId ?? fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 18)
    .replace(/-+$/g, '') || fallback
  // Budget: 2 (prefix) + 1 ('-') + 1..18 (slug) + 1 ('-') + 1..10 (suffix) <= 32 chars.
  return `${prefix}-${slug}-${suffix}`
}

/**
 * Start one Mission child (`worker` or `validator`) under the root Lead session.
 * - Uses `delivery: 'caller'` by default (OPT-01) so callers can aggregate results
 *   programmatically without waking the Lead session on every intermediate child;
 *   callers can explicitly pass `delivery: 'parent'` when parent inbox wakeup is desired.
 * - Supports optional `outputSchema` (OPT-02) for structured Validator output.
 * - Supports `autoEnableTeams` (default `true`; when `false`, throws an actionable
 *   error if Agent Teams is disabled instead of silently enabling it).
 * - Retries up to 3 times with a fresh 10-hex nonce on `DUPLICATE_AGENT_NAME`.
 * - `mode: 'worktree'` enforces a strict linked Git worktree distinct from Lead.
 * - `mode: 'readonly'` (and `role: 'validator'`) runs directly on an existing canonical
 *   directory without requiring a separate Git worktree.
 */
export async function dispatchRole(
  ctx,
  invocation,
  {
    role,
    mode,
    route,
    prompt,
    name,
    label,
    cwd,
    worktreeTop,
    delivery = 'caller',
    outputSchema,
    childId,
    autoEnableTeams = true,
    maxPromptChars = MAX_DISPATCH_PROMPT_CHARS,
    signal,
  },
) {
  signal?.throwIfAborted()
  if (role !== 'worker' && role !== 'validator') throw reject('vai trò không hợp lệ')
  const effectiveMode = role === 'validator' ? 'readonly' : (mode ?? 'worktree')
  if (effectiveMode !== 'readonly' && effectiveMode !== 'worktree') {
    throw reject('chế độ thực thi (mode) phải là readonly hoặc worktree')
  }
  if (delivery !== 'caller' && delivery !== 'parent') {
    throw reject('chế độ giao kết quả (delivery) phải là "caller" hoặc "parent"')
  }
  if (outputSchema !== undefined && (typeof outputSchema !== 'object' || outputSchema === null || Array.isArray(outputSchema))) {
    throw reject('outputSchema phải là đối tượng JSON Schema hợp lệ')
  }
  if (childId !== undefined && childId !== null && (typeof childId !== 'string' || !childId.trim())) {
    throw reject('childId phải là định danh chuỗi không rỗng')
  }
  const promptLimit = Number.isSafeInteger(maxPromptChars) && maxPromptChars >= 16_000 && maxPromptChars <= 200_000
    ? maxPromptChars
    : MAX_DISPATCH_PROMPT_CHARS
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > promptLimit) {
    throw reject(`prompt rỗng hoặc vượt quá giới hạn ${promptLimit.toLocaleString('vi-VN')} ký tự`)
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
    if (!autoEnableTeams) {
      throw reject('Agent Teams đang tắt và cấu hình autoEnableTeams=false; hãy bật Enable agent teamwork thủ công trên phiên này hoặc bật lại autoEnableTeams trong cài đặt Mission Pilot')
    }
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
    if (!isPathInside(verifiedTop, checkedCwd, { allowEqual: true })) {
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

  let currentName = name
  const retryLabel = deriveRetryLabel(role, name, label)

  for (let attempt = 0; attempt < MAX_START_ATTEMPTS; attempt++) {
    signal?.throwIfAborted()
    if (agents?.get(parent?.session?.id) !== parent) throw reject('phiên Lead không còn hoạt động')
    if (subagents.rootOf(parent) !== parent) throw reject('chỉ cấp việc từ phiên gốc (Lead)')
    if (teams?.isEnabled(parent) !== true) {
      throw reject('Agent Teams đã bị tắt trước khi khởi tạo subagent; hãy bật lại Enable agent teamwork rồi thử lại')
    }
    if (directory?.get(parent.session) !== rootCwd) throw reject('thư mục làm việc của Lead đã thay đổi')

    try {
      return await subagents.startActivation({
        provider: 'spawn',
        parent,
        name: currentName,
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
        ...(outputSchema !== undefined ? { outputSchema } : {}),
        ...(childId ? { childId } : {}),
      })
    } catch (error) {
      if (isDuplicateAgentNameError(error) && attempt < MAX_START_ATTEMPTS - 1) {
        currentName = makeSubagentName(role, retryLabel, randomBytes(5).toString('hex'))
        continue
      }
      throw error
    }
  }
}
