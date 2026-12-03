// Pure, dependency-free Worker Pool scheduler.
//
// The pool is an ordered list of Worker model tiers. Array order is priority
// order (#1 is the first entry). `weight` is the tier quota:
//   - weight 0 means "paused / skipped" (never receives slots)
//   - a tier flagged `degraded` is excluded for the rest of the mission
//
// This module has no Node built-in imports so it can be mirrored in the
// browser client and tested directly.

export const POOL_MODES = Object.freeze(['weighted', 'priority'])
export const MAX_POOL_TIERS = 16
export const MAX_POOL_WEIGHT = 32

/** Canonical `provider/model[@effort]` key used for in-flight/degraded tracking. */
export function routeKey(route) {
  if (!route || typeof route !== 'object') return ''
  const provider = String(route.provider ?? '').trim()
  const model = String(route.model ?? '').trim()
  if (!provider || !model) return ''
  const effort = typeof route.reasoningEffort === 'string' && route.reasoningEffort.trim()
    ? `@${route.reasoningEffort.trim()}`
    : ''
  return `${provider}/${model}${effort}`
}

function isEnabled(tier) {
  return Boolean(tier) && Number.isSafeInteger(tier.weight) && tier.weight > 0 && tier.degraded !== true
}

function normalizeMode(mode) {
  return mode === 'priority' ? 'priority' : 'weighted'
}

function toSlotCount(totalSlots) {
  return Number.isSafeInteger(totalSlots) && totalSlots > 0 ? totalSlots : 0
}

/** Largest Remainder (Hamilton) apportionment with array-order tie-break. */
function hamilton(weights, slots) {
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const counts = weights.map(() => 0)
  if (slots <= 0 || total <= 0) return counts
  const exact = weights.map(weight => (slots * weight) / total)
  let assigned = 0
  for (let i = 0; i < exact.length; i++) {
    counts[i] = Math.floor(exact[i])
    assigned += counts[i]
  }
  let remainder = slots - assigned
  if (remainder > 0) {
    // Stable: larger remainder first, then earlier priority (array order).
    const order = exact
      .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
      .sort((left, right) => right.remainder - left.remainder || left.index - right.index)
    for (let i = 0; i < order.length && remainder > 0; i++) {
      counts[order[i].index]++
      remainder--
    }
  }
  return counts
}

/**
 * Allocate `totalSlots` workers across `tiers`.
 *
 * `weighted` (default): proportional to `weight` using Largest Remainder,
 * remainder ties broken by priority order.
 * `priority`: fill tier #1 up to its weight quota, then #2, etc. Any overflow
 * beyond the sum of quotas is distributed proportionally with priority ties.
 *
 * Disabled (`weight <= 0`) and `degraded` tiers always receive 0 slots.
 * Returns an array aligned with the input `tiers` whose counts sum to
 * `totalSlots` whenever at least one tier is enabled.
 */
export function computePoolAllocation(tiers = [], totalSlots = 0, mode = 'weighted') {
  const list = Array.isArray(tiers) ? tiers : []
  const counts = list.map(() => 0)
  const slots = toSlotCount(totalSlots)
  const entries = list
    .map((tier, index) => ({ tier, index }))
    .filter(({ tier }) => isEnabled(tier))
  if (entries.length === 0 || slots === 0) return counts

  if (normalizeMode(mode) === 'priority') {
    let remaining = slots
    for (const { tier, index } of entries) {
      const take = Math.min(tier.weight, remaining)
      counts[index] = take
      remaining -= take
      if (remaining <= 0) break
    }
    if (remaining > 0) {
      const extra = hamilton(entries.map(({ tier }) => tier.weight), remaining)
      entries.forEach(({ index }, offset) => {
        counts[index] += extra[offset]
      })
    }
    return counts
  }

  const allocated = hamilton(entries.map(({ tier }) => tier.weight), slots)
  entries.forEach(({ index }, offset) => {
    counts[index] = allocated[offset]
  })
  return counts
}

function countOf(counts, key, index) {
  if (counts instanceof Map) {
    if (counts.has(key)) return Number(counts.get(key)) || 0
    return Number(counts.get(index)) || 0
  }
  if (Array.isArray(counts)) return Number(counts[index]) || 0
  if (counts && typeof counts === 'object') {
    if (Object.hasOwn(counts, key)) return Number(counts[key]) || 0
    return Number(counts[index]) || 0
  }
  return 0
}

/**
 * Pick the next tier for one Worker.
 *
 * Target counts come from {@link computePoolAllocation}. A tier is eligible
 * when enabled and healthy (not degraded). Selection order is deterministic:
 *   1. largest deficit `target[i] - inFlightCounts[i]`
 *   2. then lowest cumulative assignment count (spreads load across waves)
 *   3. then priority order (array index) — Priority #1 leads tied small waves.
 *
 * Returns the tier object, or `null` when no enabled healthy tier exists.
 */
export function pickNextPoolTier({
  tiers = [],
  totalSlots = 0,
  mode = 'weighted',
  inFlightCounts = {},
  cumulativeCounts = {},
} = {}) {
  const list = Array.isArray(tiers) ? tiers : []
  const targets = computePoolAllocation(list, totalSlots, mode)
  let best = null
  let bestDeficit = -Infinity
  let bestCumulative = Infinity

  for (let index = 0; index < list.length; index++) {
    const tier = list[index]
    if (!isEnabled(tier)) continue
    const key = routeKey(tier)
    const deficit = targets[index] - countOf(inFlightCounts, key, index)
    const cumulative = countOf(cumulativeCounts, key, index)
    if (deficit > bestDeficit
      || (deficit === bestDeficit && cumulative < bestCumulative)) {
      best = tier
      bestDeficit = deficit
      bestCumulative = cumulative
    }
  }

  // If every healthy tier is at/over target (e.g. totalSlots shrank after a
  // settings change), the deterministic best-deficit tier still wins rather
  // than stalling the mission. `null` is reserved for "no enabled healthy
  // tier at all".
  return best
}

/** Compact `#1 provider/model x3 · #2 ...` label for plan/status surfaces. */
export function formatPoolAllocation(tiers = [], totalSlots = 0, mode = 'weighted') {
  const list = Array.isArray(tiers) ? tiers : []
  const counts = computePoolAllocation(list, totalSlots, mode)
  const parts = []
  list.forEach((tier, index) => {
    if (!isEnabled(tier) || counts[index] <= 0) return
    const label = routeKey(tier) || `${tier?.provider ?? '?'}/${tier?.model ?? '?'}`
    parts.push(`#${tier.priority ?? index + 1} ${label} ×${counts[index]}`)
  })
  return parts.join(' · ')
}
