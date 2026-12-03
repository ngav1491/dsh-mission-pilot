import test from 'node:test'
import assert from 'node:assert/strict'
import {
  POOL_MODES,
  computePoolAllocation,
  formatPoolAllocation,
  pickNextPoolTier,
  routeKey,
} from '../pool.js'

function tiers(weights, extra = {}) {
  return weights.map((weight, index) => ({
    provider: `p${index + 1}`,
    model: `m${index + 1}`,
    weight,
    priority: index + 1,
    ...extra,
  }))
}

test('routeKey canonicalizes provider/model/effort and rejects incomplete routes', () => {
  assert.equal(routeKey({ provider: 'p', model: 'm' }), 'p/m')
  assert.equal(routeKey({ provider: ' p ', model: ' m ', reasoningEffort: ' high ' }), 'p/m@high')
  assert.equal(routeKey({ provider: 'p' }), '')
  assert.equal(routeKey(null), '')
})

test('weighted allocation follows Largest Remainder with priority tie-break', () => {
  assert.deepEqual(computePoolAllocation(tiers([1, 1, 1]), 8, 'weighted'), [3, 3, 2])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 7, 'weighted'), [3, 2, 2])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 8, 'weighted'), [4, 2, 2])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 1, 'weighted'), [1, 0, 0])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 2, 'weighted'), [1, 1, 0])
  // Default mode is weighted.
  assert.deepEqual(computePoolAllocation(tiers([1, 1, 1]), 8), [3, 3, 2])
})

test('priority allocation fills quotas in order, then distributes overflow proportionally', () => {
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 5, 'priority'), [3, 2, 0])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 7, 'priority'), [3, 2, 2])
  assert.deepEqual(computePoolAllocation(tiers([3, 2, 2]), 8, 'priority'), [4, 2, 2])
  assert.deepEqual(computePoolAllocation(tiers([1, 1, 1]), 8, 'priority'), [3, 3, 2])
  assert.deepEqual(computePoolAllocation(tiers([1, 1, 1]), 2, 'priority'), [1, 1, 0])
})

test('disabled and degraded tiers receive zero slots without disturbing enabled tiers', () => {
  const list = tiers([3, 0, 2])
  assert.deepEqual(computePoolAllocation(list, 5, 'weighted'), [3, 0, 2])
  const degraded = [{ ...tiers([1])[0] }, { ...tiers([1])[1], degraded: true }]
  assert.deepEqual(computePoolAllocation(degraded, 2, 'weighted'), [2, 0])
  assert.deepEqual(computePoolAllocation([], 8, 'weighted'), [])
  assert.deepEqual(computePoolAllocation(tiers([1]), 0, 'weighted'), [0])
  assert.deepEqual(computePoolAllocation(tiers([0, 0]), 3, 'priority'), [0, 0])
})

test('pickNextPoolTier spreads sequential picks across target quotas deterministically', () => {
  const list = tiers([3, 2, 2])
  const inFlight = new Map()
  const cumulative = new Map()
  const picks = []
  for (let i = 0; i < 8; i++) {
    const tier = pickNextPoolTier({
      tiers: list,
      totalSlots: 8,
      mode: 'weighted',
      inFlightCounts: inFlight,
      cumulativeCounts: cumulative,
    })
    assert.ok(tier)
    picks.push(tier.priority)
    const key = routeKey(tier)
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1)
    cumulative.set(key, (cumulative.get(key) ?? 0) + 1)
  }
  const counts = [1, 2, 3].map(priority => picks.filter(value => value === priority).length)
  assert.deepEqual(counts, computePoolAllocation(list, 8, 'weighted'))
  // Priority #1 must lead the first tied wave.
  assert.equal(picks[0], 1)
})

test('pickNextPoolTier honors lowest cumulative count on equal deficits and skips degraded/disabled tiers', () => {
  const list = [
    { ...tiers([1])[0], priority: 1 },
    { ...tiers([1])[0], provider: 'p2', model: 'm2', priority: 2, degraded: true },
    { ...tiers([1])[0], provider: 'p3', model: 'm3', weight: 0, priority: 3 },
  ]
  const first = pickNextPoolTier({
    tiers: list,
    totalSlots: 2,
    mode: 'weighted',
    inFlightCounts: {},
    cumulativeCounts: {},
  })
  assert.equal(first.priority, 1)
  assert.equal(pickNextPoolTier({
    tiers: [{ ...list[0], degraded: true }, list[1], list[2]],
    totalSlots: 2,
    mode: 'weighted',
    inFlightCounts: {},
    cumulativeCounts: {},
  }), null)

  const tie = [
    { provider: 'a', model: 'a', weight: 1, priority: 1 },
    { provider: 'b', model: 'b', weight: 1, priority: 2 },
  ]
  const chosen = pickNextPoolTier({
    tiers: tie,
    totalSlots: 2,
    mode: 'weighted',
    inFlightCounts: { 'a/a': 1, 'b/b': 1 },
    cumulativeCounts: { 'a/a': 5, 'b/b': 1 },
  })
  assert.equal(chosen.provider, 'b')
})

test('formatPoolAllocation renders readable previews and mode constants stay stable', () => {
  assert.deepEqual([...POOL_MODES], ['weighted', 'priority'])
  assert.equal(
    formatPoolAllocation(tiers([3, 2, 2]), 8, 'weighted'),
    '#1 p1/m1 ×4 · #2 p2/m2 ×2 · #3 p3/m3 ×2',
  )
  assert.equal(formatPoolAllocation(tiers([1]), 2, 'weighted'), '#1 p1/m1 ×2')
})
