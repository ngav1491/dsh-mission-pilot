// Mission-side DSH host activation budget + centralized zero-steer guard
// (Phase 0, F-01 / F-03).
//
// The DSH host (`@deepseek-ai/dsh-subagent`) caps concurrent subagent
// activations per root session (`maxActiveSubagents`, default 8) and rejects
// excess spawns with `ACTIVATION_LIMIT_REACHED`. Mission spawns four child
// kinds (research, plan critic, workers, validators) from that one pool, so
// it must budget below the host ceiling — reserving headroom for
// validators/planning so a full worker wave can never starve them — and turn
// a host limit rejection into bounded backpressure instead of a hard spawn
// failure. Children stuck in `stopping-unconfirmed` keep holding a host slot
// until disposal truly finishes, so they stay counted against the budget
// (with a timed release bound so a wedged dispose cannot wedge the pool).
//
// The zero-steer invariant lives here too: the host forbids
// `structured_output` while a child's inbox is non-empty (`canComplete`), so
// NO `steer()`/`followup()` may ever reach a child spawned with
// `outputSchema` — regardless of role string. `canSteerChild` is the single
// gate every steer call site must pass.
import { randomUUID } from 'node:crypto'

/** Host per-root activation ceiling (`maxActiveSubagents` default). */
export const HOST_MAX_ACTIVE_SUBAGENTS = 8
/**
 * Mission-side concurrent activation ceiling. Defaults to the host ceiling
 * minus reserved headroom so validators/planning always have slots; callers
 * may configure `<= HOST_MAX_ACTIVE_SUBAGENTS`.
 */
export const DEFAULT_MAX_ACTIVE_CHILDREN = 6
export const MIN_MAX_ACTIVE_CHILDREN = 1
export const MAX_MAX_ACTIVE_CHILDREN = HOST_MAX_ACTIVE_SUBAGENTS
/** Bounded backpressure: total wait for a free activation slot. */
export const ACTIVATION_WAIT_TIMEOUT_MS = 120_000
/** Poll cadence while waiting for a free slot. */
export const ACTIVATION_WAIT_POLL_MS = 250
/** Timed bound after which a stopping-unconfirmed child stops counting. */
export const STOPPING_UNCONFIRMED_BUDGET_MS = 120_000

const ACTIVATION_LIMIT_RE = /activation.*limit|limit reached|ACTIVATION_LIMIT_REACHED/i

export function isActivationLimitError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === 'ACTIVATION_LIMIT_REACHED') return true
  return ACTIVATION_LIMIT_RE.test(String(error.message ?? ''))
}

/**
 * Whether a Mission child may receive `steer()`/`followup()` nudges.
 * Any child spawned with `outputSchema` (Plan Critic, Validators, or any
 * future structured child) is NEVER steerable, whatever its role string.
 * @param {{hasOutputSchema?: boolean, outputSchema?: any, role?: string}} [child]
 */
export function canSteerChild(child) {
  if (!child || typeof child !== 'object') return false
  if (child.hasOutputSchema === true) return false
  if (child.outputSchema !== undefined && child.outputSchema !== null) return false
  // Defensive role fallback for legacy tracked entries without an explicit
  // outputSchema flag: structured roles are never steerable. Plain workers
  // and free-form research children remain steerable by the caller.
  if (child.role === 'planning_critic' || child.role === 'validator') return false
  return true
}

/**
 * Create a bounded activation budget with FIFO backpressure.
 * `now`/`sleep` are injectable for deterministic tests.
 */
export function createActivationBudget({
  maxActive = DEFAULT_MAX_ACTIVE_CHILDREN,
  waitTimeoutMs = ACTIVATION_WAIT_TIMEOUT_MS,
  pollMs = ACTIVATION_WAIT_POLL_MS,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const ceiling = Number.isSafeInteger(maxActive)
    ? Math.min(MAX_MAX_ACTIVE_CHILDREN, Math.max(MIN_MAX_ACTIVE_CHILDREN, maxActive))
    : DEFAULT_MAX_ACTIVE_CHILDREN
  const safeWaitTimeoutMs = Number.isSafeInteger(waitTimeoutMs) && waitTimeoutMs > 0
    ? waitTimeoutMs
    : ACTIVATION_WAIT_TIMEOUT_MS
  const safePollMs = Number.isSafeInteger(pollMs) && pollMs > 0 ? pollMs : ACTIVATION_WAIT_POLL_MS
  const held = new Map() // token -> { key, stoppingSince }

  function pruneStopping(nowMs) {
    for (const [token, entry] of held) {
      if (entry.stoppingSince !== null && nowMs - entry.stoppingSince >= STOPPING_UNCONFIRMED_BUDGET_MS) {
        held.delete(token)
      }
    }
  }

  function activeCount() {
    pruneStopping(now())
    return held.size
  }

  function hasCapacity() {
    return activeCount() < ceiling
  }

  function acquire(key = null) {
    pruneStopping(now())
    if (held.size >= ceiling) return null
    const token = randomUUID()
    held.set(token, { key: typeof key === 'string' && key ? key : null, stoppingSince: null })
    return token
  }

  function tryAcquire(key = null) {
    return acquire(key)
  }

  /**
   * Acquire a slot, waiting (bounded) for one to free. Resolves `null` when
   * the wait budget expires or the caller's signal aborts.
   */
  async function acquireWithWait({ key = null, signal = undefined, waitTimeoutMs: waitOverride } = {}) {
    const deadline = now() + (Number.isSafeInteger(waitOverride) && waitOverride >= 0 ? waitOverride : safeWaitTimeoutMs)
    for (;;) {
      if (signal?.aborted) return null
      const token = acquire(key)
      if (token) return token
      if (now() >= deadline) return null
      const remainingMs = deadline - now()
      try {
        await sleep(Math.min(safePollMs, Math.max(1, remainingMs)))
      } catch {
        return null
      }
    }
  }

  function release(token) {
    if (!token) return false
    return held.delete(token)
  }

  /** Keep counting a stopping-unconfirmed child until disposal finishes. */
  function markStopping(token) {
    const entry = held.get(token)
    if (entry && entry.stoppingSince === null) entry.stoppingSince = now()
  }

  function unmarkStopping(token) {
    const entry = held.get(token)
    if (entry) entry.stoppingSince = null
  }

  return {
    ceiling,
    activeCount,
    hasCapacity,
    acquire,
    tryAcquire,
    acquireWithWait,
    release,
    markStopping,
    unmarkStopping,
    get size() { return activeCount() },
  }
}

/**
 * Run `fn` under the activation budget: acquire a slot (bounded wait), call
 * `fn`, and on a host `ACTIVATION_LIMIT_REACHED` rejection release + wait +
 * retry within the same bounded budget instead of failing the spawn.
 */
export async function withActivationBudget(budget, fn, {
  key = null,
  signal = undefined,
  waitTimeoutMs = ACTIVATION_WAIT_TIMEOUT_MS,
  now = Date.now,
  sleep = undefined,
} = {}) {
  if (!budget || typeof budget.acquireWithWait !== 'function') {
    return fn()
  }
  const token = await budget.acquireWithWait({ key, signal, waitTimeoutMs })
  if (!token) {
    const error = new Error(
      'Mission activation budget exhausted: chờ tối đa '
      + `${Math.round((Number.isSafeInteger(waitTimeoutMs) ? waitTimeoutMs : ACTIVATION_WAIT_TIMEOUT_MS) / 1000)}s `
      + 'vẫn không còn slot kích hoạt subagent nào (đã gồm các child stopping-unconfirmed).',
    )
    error.code = 'MISSION_ACTIVATION_BUDGET_EXHAUSTED'
    throw error
  }
  let activeToken = token
  try {
    return await fn(activeToken)
  } catch (error) {
    if (isActivationLimitError(error)) {
      budget.release(activeToken)
      activeToken = null
      const retryToken = await budget.acquireWithWait({ key, signal, waitTimeoutMs })
      if (!retryToken) throw error
      activeToken = retryToken
      return await fn(activeToken)
    }
    throw error
  } finally {
    if (activeToken) budget.release(activeToken)
  }
}
