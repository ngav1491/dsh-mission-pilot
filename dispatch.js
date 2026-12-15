import { randomBytes, randomUUID } from 'node:crypto'
import { isActivationLimitError, isDuplicateChildError, safeRootOf } from './host-adapter.js'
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

// `safeRootOf` now lives in `host-adapter.js` (ADR-0009 single-owner seam);
// re-exported here for backwards compatibility with existing importers.
export { safeRootOf } from './host-adapter.js'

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
    activationBudget = undefined,
    activationWaitTimeoutMs = undefined,
    onAttemptChildId = undefined,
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
  if (safeRootOf(subagents, parent) !== parent) throw reject('chỉ cấp việc từ phiên gốc (Lead)')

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
  const budgetKey = childId ?? currentName
  let budgetToken = null
  let limitRetriesUsed = 0
  // Defensive `childId` rotation (F-07, ADR-0009): ANY `startActivation`
  // retry after a partial reservation (activation-limit / duplicate-child /
  // transient spawn error) rotates to a fresh childId so the host's
  // `DUPLICATE_CHILD` persisted-identity check can never wedge the retry.
  // The rotated id is exposed as `activation.missionChildId` (and
  // `activation.childId` when the host echoes it) so callers that
  // pre-registered isolation under the original id can adopt the new one.
  let currentChildId = childId ?? null
  let childIdRotated = false
  const rotateChildId = () => {
    const prevChildId = currentChildId
    currentChildId = randomUUID()
    childIdRotated = true
    notifyAttemptChildId(prevChildId)
  }

  // P1-2 (ADR-0011 hardening): notify the caller BEFORE each attempt with
  // the exact childId about to be used, so pre-registered isolation /
  // tracking / spill hooks follow rotations (DUPLICATE_CHILD /
  // ACTIVATION_LIMIT_REACHED retries). A throwing callback must never
  // break the spawn path.
  const notifyAttemptChildId = prevChildId => {
    if (typeof onAttemptChildId !== 'function' || !currentChildId) return
    try { onAttemptChildId(currentChildId, prevChildId ?? null) } catch { /* best-effort */ }
  }
  notifyAttemptChildId(null)

  const tryStartOnce = () => subagents.startActivation({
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
    ...(currentChildId ? { childId: currentChildId } : {}),
  })

  try {
    // Mission-side activation budget with bounded backpressure (F-01): wait
    // for a free slot instead of failing the wave, then retry once on a host
    // ACTIVATION_LIMIT_REACHED rejection (foreign activations may hold the
    // host pool). Without a budget (legacy direct callers/tests) this is a
    // transparent pass-through.
    if (activationBudget && typeof activationBudget.acquireWithWait === 'function') {
      budgetToken = await activationBudget.acquireWithWait({
        key: budgetKey,
        signal,
        waitTimeoutMs: activationWaitTimeoutMs,
      })
      if (!budgetToken) {
        const error = new Error(
          'Mission: hết ngân sách kích hoạt subagent (activation budget) trong khi chờ slot trống; '
          + 'hãy giảm số Worker đồng thời (maxWorkers) hoặc chờ các child hiện tại kết thúc.',
        )
        error.code = 'MISSION_ACTIVATION_BUDGET_EXHAUSTED'
        throw error
      }
    }

    for (let attempt = 0; attempt < MAX_START_ATTEMPTS; attempt++) {
      signal?.throwIfAborted()
      if (agents?.get(parent?.session?.id) !== parent) throw reject('phiên Lead không còn hoạt động')
      if (safeRootOf(subagents, parent) !== parent) throw reject('chỉ cấp việc từ phiên gốc (Lead)')
      if (teams?.isEnabled(parent) !== true) {
        throw reject('Agent Teams đã bị tắt trước khi khởi tạo subagent; hãy bật lại Enable agent teamwork rồi thử lại')
      }
      if (directory?.get(parent.session) !== rootCwd) throw reject('thư mục làm việc của Lead đã thay đổi')

      try {
        const activation = await tryStartOnce()
        // Hand slot ownership to the caller-visible activation: the budget
        // token rides on the activation so dispose paths can release it (or
        // keep counting stopping-unconfirmed children, F-01).
        if (budgetToken && activation && typeof activation === 'object') {
          // Capture the handed-off token NOW: `budgetToken` is nulled below
          // (and may be re-acquired on a limit retry), so the dispose wrapper
          // must close over this exact token, never the mutable variable.
          const handedOffToken = budgetToken
          try {
            activation.missionActivationToken = handedOffToken
            if (typeof activationBudget?.markStopping === 'function'
              && typeof activation.dispose === 'function') {
              const originalDispose = activation.dispose.bind(activation)
              activation.dispose = async (...disposeArgs) => {
                activationBudget.markStopping(handedOffToken)
                try {
                  return await originalDispose(...disposeArgs)
                } finally {
                  activationBudget.release(handedOffToken)
                }
              }
            }
          } catch { /* budget bookkeeping must never break a live spawn */ }
          budgetToken = null
        }
        // Expose the (possibly rotated) identity so callers that
        // pre-registered isolation under the original `childId` can adopt
        // the live one (F-07). Never overwrite a host-provided childId.
        try {
          if (childIdRotated) {
            activation.missionChildId = currentChildId
            if (activation.childId === undefined && currentChildId) {
              activation.childId = currentChildId
            }
          }
        } catch { /* identity annotation must never break a live spawn */ }
        return activation
      } catch (error) {
        if (isActivationLimitError(error)) {
          // Host pool is full (possibly foreign activations): release our
          // Mission slot, wait bounded for room, and retry the spawn once.
          // Rotate `childId` first (F-07): the failed attempt may already
          // have partially reserved the persisted identity.
          rotateChildId()
          if (activationBudget && typeof activationBudget.release === 'function' && budgetToken) {
            activationBudget.release(budgetToken)
            budgetToken = null
          }
          if (limitRetriesUsed < 1 && attempt < MAX_START_ATTEMPTS - 1 && !signal?.aborted) {
            limitRetriesUsed++
            if (activationBudget && typeof activationBudget.acquireWithWait === 'function') {
              const waitStarted = Date.now()
              budgetToken = await activationBudget.acquireWithWait({
                key: budgetKey,
                signal,
                waitTimeoutMs: activationWaitTimeoutMs,
              })
              if (budgetToken) {
                // If foreign non-Mission subagents saturate the host pool while
                // Mission holds < ceiling, acquireWithWait resolves immediately in
                // 0ms; pause briefly so a foreign activation can finish instead of
                // burning the retry immediately.
                if (Date.now() - waitStarted < 100 && !signal?.aborted) {
                  await new Promise(resolve => {
                    const t = setTimeout(resolve, 250)
                    t.unref?.()
                    if (signal) {
                      const onAbort = () => { clearTimeout(t); resolve() }
                      signal.addEventListener('abort', onAbort, { once: true })
                    }
                  })
                  if (signal?.aborted) {
                    activationBudget.release?.(budgetToken)
                    budgetToken = null
                    throw error
                  }
                }
                continue
              }
            }
          }
          throw error
        }
        if (isDuplicateChildError(error) && attempt < MAX_START_ATTEMPTS - 1) {
          // Host `DUPLICATE_CHILD`: the id is taken (resident/persisted).
          // Rotate defensively and retry with a fresh identity.
          rotateChildId()
          continue
        }
        if (isDuplicateAgentNameError(error) && attempt < MAX_START_ATTEMPTS - 1) {
          currentName = makeSubagentName(role, retryLabel, randomBytes(5).toString('hex'))
          // Name reservation happens before materialize on this host, but
          // rotate anyway: never let a retry reuse any reserved identity.
          rotateChildId()
          continue
        }
        throw error
      }
    }
  } catch (error) {
    if (budgetToken && activationBudget && typeof activationBudget.release === 'function') {
      activationBudget.release(budgetToken)
    }
    throw error
  }
}
