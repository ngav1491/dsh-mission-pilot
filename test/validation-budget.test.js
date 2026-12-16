import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FINAL_BUDGET_KEY,
  MISSION_BUDGET_KEY,
  clearValidationBudgetBlocked,
  currentValidationBudgetTarget,
  ensureValidationBudget,
  extendValidationBudget,
  isValidationBudgetExhausted,
  markValidationBudgetBlocked,
  recordValidationBudgetRound,
  reserveValidationAttempt,
  setValidationBudgetCeiling,
  validationBudgetKey,
  validationBudgetState,
  milestoneProgress,
} from '../contract.js'
import { SCHEMA_VERSION, hydratePlan, migrateSnapshot, serializePlan } from '../state.js'

function makePlan(overrides = {}) {
  return {
    id: 'm-budget',
    objective: 'Budget harness',
    phase: 'executing',
    paused: false,
    approved: true,
    planHash: 'hash-1',
    maxValidationRounds: 3,
    roundsUsed: 0,
    attemptsRun: 0,
    milestones: [
      { id: 'M1', title: 'One', order: 0, status: 'validated' },
      { id: 'M2', title: 'Two', order: 1, status: 'active' },
    ],
    milestoneValidations: {
      M1: {
        status: 'validated',
        unlocked: true,
        validatedAt: 1,
        validatedHeadSha: 'a'.repeat(40),
        validatedPlanHash: 'hash-1',
      },
    },
    validationContract: [],
    validationHistory: [],
    tasks: [
      {
        id: 't1', subject: 'T1', description: 'Task one', milestoneId: 'M1',
        status: 'completed', mode: 'readonly', blockedBy: [], writeScopes: [], assertionIds: [],
      },
      {
        id: 't2', subject: 'T2', description: 'Task two', milestoneId: 'M2',
        status: 'completed', mode: 'readonly', blockedBy: [], writeScopes: [], assertionIds: [],
      },
    ],
    ...overrides,
  }
}

test('validation budget buckets are keyed per milestone and per cumulative final round', () => {
  assert.equal(validationBudgetKey({ scope: 'milestone', milestoneId: 'M2' }), 'M2')
  assert.equal(validationBudgetKey({ scope: 'milestone', milestoneId: null }), FINAL_BUDGET_KEY)
  assert.equal(validationBudgetKey({ scope: 'milestone', milestoneId: 'M2', cumulative: true }), FINAL_BUDGET_KEY)
  assert.equal(validationBudgetKey({ scope: 'mission', milestoneId: 'M2' }), MISSION_BUDGET_KEY)
})

test('a validated milestone does not lend its allowance to the next milestone', () => {
  const plan = makePlan()
  ensureValidationBudget(plan, { maxRounds: 3, scope: 'milestone' })

  // M1 already validated; the live target is M2 with a fresh allowance.
  const target = currentValidationBudgetTarget(plan)
  assert.deepEqual(target, { key: 'M2', milestoneId: 'M2', cumulative: false })
  assert.equal(validationBudgetState(plan, 'M2').exhausted, false)

  for (let attempt = 1; attempt <= 3; attempt++) {
    const reserved = reserveValidationAttempt(plan, 'M2', { defaultMax: 3 })
    assert.equal(reserved.ok, true)
    assert.equal(reserved.attempts, attempt)
    recordValidationBudgetRound(plan, 'M2', { defaultMax: 3 })
  }

  const m2 = validationBudgetState(plan, 'M2')
  assert.equal(m2.attempts, 3)
  assert.equal(m2.rounds, 3)
  assert.equal(m2.exhausted, true)
  assert.equal(isValidationBudgetExhausted(plan), true)
  // Reserving again is refused and leaves the counters untouched.
  assert.equal(reserveValidationAttempt(plan, 'M2', { defaultMax: 3 }).ok, false)
  assert.equal(validationBudgetState(plan, 'M2').attempts, 3)
  // M1 keeps its own (untouched) bucket.
  assert.equal(validationBudgetState(plan, 'M1').attempts, 0)
})

test('mission-wide scope keeps the legacy single allowance', () => {
  const plan = makePlan({
    validationBudget: { scope: 'mission', maxRounds: 2, buckets: {} },
    maxValidationRounds: 2,
    attemptsRun: 2,
  })
  assert.equal(isValidationBudgetExhausted(plan, { defaultMax: 2 }), true)
  const fresh = makePlan({
    validationBudget: { scope: 'mission', maxRounds: 2, buckets: {} },
    maxValidationRounds: 2,
    attemptsRun: 1,
    roundsUsed: 1,
  })
  assert.equal(isValidationBudgetExhausted(fresh, { defaultMax: 2 }), false)
})

test('legacy plans without a budget block seed from the global counters instead of resetting', () => {
  const plan = makePlan({
    validationBudget: undefined,
    attemptsRun: 3,
    roundsUsed: 2,
  })
  const state = validationBudgetState(plan, 'M2', { defaultMax: 3 })
  assert.equal(state.attempts, 3)
  assert.equal(state.rounds, 2)
  assert.equal(state.exhausted, true)
  // Recording a reservation materializes the bucket and keeps the seeded counts.
  const plan2 = makePlan({ validationBudget: undefined, attemptsRun: 1, roundsUsed: 0 })
  const reserved = reserveValidationAttempt(plan2, 'M2', { defaultMax: 3 })
  assert.equal(reserved.attempts, 2)
  assert.equal(plan2.validationBudget.buckets.M2.attempts, 2)
})

test('escalation grants exactly one extra round to the blocking bucket', () => {
  const plan = makePlan({ maxValidationRounds: 2 })
  ensureValidationBudget(plan, { maxRounds: 2, scope: 'milestone' })
  reserveValidationAttempt(plan, 'M2', { defaultMax: 2 })
  reserveValidationAttempt(plan, 'M2', { defaultMax: 2 })
  assert.equal(isValidationBudgetExhausted(plan, { defaultMax: 2 }), true)

  // The controller bumps the plan ceiling and pins the bucket to the same value;
  // the grant must not compound into two extra rounds.
  plan.maxValidationRounds = 3
  setValidationBudgetCeiling(plan, 'M2', 3, { defaultMax: 2 })
  const state = validationBudgetState(plan, 'M2', { defaultMax: 2 })
  assert.equal(state.max, 3)
  assert.equal(state.exhausted, false)
  assert.equal(isValidationBudgetExhausted(plan, { defaultMax: 2 }), false)

  assert.equal(reserveValidationAttempt(plan, 'M2', { defaultMax: 2 }).ok, true)
  assert.equal(validationBudgetState(plan, 'M2').exhausted, true)

  // Relative extension still works for callers that prefer it.
  extendValidationBudget(plan, 'M2', { defaultMax: 2 })
  assert.equal(validationBudgetState(plan, 'M2').max, 4)
})

test('milestone progress exposes per-bucket budget usage for the WebUI', () => {
  const plan = makePlan({ maxValidationRounds: 4 })
  ensureValidationBudget(plan, { maxRounds: 4, scope: 'milestone' })
  reserveValidationAttempt(plan, 'M2', { defaultMax: 4 })
  recordValidationBudgetRound(plan, 'M2', { defaultMax: 4 })
  const progress = milestoneProgress(plan)
  const m2 = progress.find(entry => entry.id === 'M2')
  assert.equal(m2.attempts, 1)
  assert.equal(m2.rounds, 1)
  assert.equal(m2.maxAttempts, 4)
  assert.equal(m2.budgetExhausted, false)
})

test('snapshot schema v4 persists the budget per bucket and migrates v3 plans mission-wide', () => {
  assert.equal(SCHEMA_VERSION, 4)
  const plan = makePlan()
  ensureValidationBudget(plan, { maxRounds: 3, scope: 'milestone' })
  reserveValidationAttempt(plan, 'M2', { defaultMax: 3 })

  const snapshot = serializePlan(plan, { now: () => 1 })
  assert.equal(snapshot.version, 4)
  assert.equal(snapshot.validationBudget.scope, 'milestone')
  assert.deepEqual(snapshot.validationBudget.buckets.M2, { attempts: 1, rounds: 0 })

  const migratedBack = migrateSnapshot(snapshot, { now: () => 1 })
  assert.equal(migratedBack.version, 4)
  assert.deepEqual(migratedBack.validationBudget.buckets.M2, { attempts: 1, rounds: 0 })

  // Hydration (HMR / restart / /mission resume) must keep the durable buckets.
  const hydrated = hydratePlan(snapshot, { now: () => 1 })
  assert.ok(hydrated)
  assert.equal(hydrated.validationBudget.scope, 'milestone')
  assert.equal(hydrated.validationBudget.maxRounds, 3)
  assert.deepEqual(hydrated.validationBudget.buckets.M2, { attempts: 1, rounds: 0 })

  // A v3 snapshot has no budget block: seed it mission-wide from the counters so
  // an in-flight Mission cannot gain a fresh allowance after the upgrade.
  const legacy = { ...snapshot, version: 3, attemptsRun: 2, roundsUsed: 2 }
  delete legacy.validationBudget
  const migrated = migrateSnapshot(legacy, { now: () => 1 })
  assert.equal(migrated.version, 4)
  assert.equal(migrated.validationBudget.scope, 'mission')
  assert.deepEqual(migrated.validationBudget.buckets[MISSION_BUDGET_KEY], { attempts: 2, rounds: 2 })

  // Zero-spend v3 snapshots still migrate to mission scope (no free milestones).
  const freshV3 = { ...legacy, attemptsRun: 0, roundsUsed: 0, validationAttempts: 0 }
  const migratedFresh = hydratePlan(freshV3, { now: () => 1 })
  assert.equal(migratedFresh.validationBudget.scope, 'mission')
  assert.deepEqual(migratedFresh.validationBudget.buckets, {})
})

test('an explicit re-validation of an exhausted earlier milestone cannot wedge the Mission', () => {
  const plan = makePlan({ maxValidationRounds: 2 })
  ensureValidationBudget(plan, { maxRounds: 2, scope: 'milestone' })
  // M1 consumed and validated; M2 is the live target with a fresh allowance.
  reserveValidationAttempt(plan, 'M1', { defaultMax: 2 })
  recordValidationBudgetRound(plan, 'M1', { defaultMax: 2 })
  reserveValidationAttempt(plan, 'M1', { defaultMax: 2 })
  recordValidationBudgetRound(plan, 'M1', { defaultMax: 2 })
  assert.equal(validationBudgetState(plan, 'M1').exhausted, true)
  assert.equal(isValidationBudgetExhausted(plan, { defaultMax: 2 }), false)

  // A retry against the exhausted M1 is refused; the refusal is remembered so
  // mission_complete can escalate instead of throwing "budget not exhausted".
  assert.equal(reserveValidationAttempt(plan, 'M1', { defaultMax: 2 }).ok, false)
  markValidationBudgetBlocked(plan, 'M1', { defaultMax: 2 })
  assert.equal(isValidationBudgetExhausted(plan, { defaultMax: 2 }), true)

  // Granting a round to the blocked bucket unwedges it.
  plan.maxValidationRounds = 3
  setValidationBudgetCeiling(plan, 'M1', 3, { defaultMax: 2 })
  clearValidationBudgetBlocked(plan, { defaultMax: 2 })
  assert.equal(isValidationBudgetExhausted(plan, { defaultMax: 2 }), false)
  assert.equal(reserveValidationAttempt(plan, 'M1', { defaultMax: 2 }).ok, true)

  // A block that is no longer spent must not report exhaustion.
  const freed = makePlan()
  ensureValidationBudget(freed, { maxRounds: 2, scope: 'milestone' })
  markValidationBudgetBlocked(freed, 'M1', { defaultMax: 2 })
  assert.equal(isValidationBudgetExhausted(freed, { defaultMax: 2 }), false)
})

test('diagnostic validation must not mint a milestone unlock receipt', async () => {
  // Guarded by validation.js: `allow_unmerged` runs record only lastValidation /
  // validationHistory. Asserted here at the contract level so the invariant is
  // documented next to the budget rules it protects.
  const plan = makePlan()
  ensureValidationBudget(plan, { maxRounds: 2, scope: 'milestone' })
  const before = JSON.stringify(plan.milestoneValidations.M1)
  // A diagnostic run reserves an attempt but leaves M1/M2 receipts untouched.
  reserveValidationAttempt(plan, 'M2', { defaultMax: 2 })
  assert.equal(JSON.stringify(plan.milestoneValidations.M1), before)
  assert.equal(plan.milestoneValidations.M2, undefined)
  assert.equal(currentValidationBudgetTarget(plan).key, 'M2')
})

test('an in-flight validator keeps its budget bucket across persistence (HMR settlement)', () => {
  const plan = makePlan({ phase: 'validating' })
  ensureValidationBudget(plan, { maxRounds: 3, scope: 'milestone' })
  reserveValidationAttempt(plan, FINAL_BUDGET_KEY, { defaultMax: 3 })
  plan.jobs = new Set([{
    childId: 'val-1',
    role: 'validator',
    validatorKind: 'scrutiny',
    milestoneId: 'M1',
    budgetKey: FINAL_BUDGET_KEY,
    cumulativeRound: true,
    state: 'running',
    startedAt: 1,
    worktreeTop: null,
  }])

  const snapshot = serializePlan(plan, { now: () => 1 })
  assert.equal(snapshot.activeJobs.length, 1)
  assert.equal(snapshot.activeJobs[0].budgetKey, FINAL_BUDGET_KEY)
  assert.equal(snapshot.activeJobs[0].cumulativeRound, true)

  const hydrated = hydratePlan(snapshot, { now: () => 1 })
  assert.equal(hydrated.activeJobs[0].budgetKey, FINAL_BUDGET_KEY)
  assert.equal(hydrated.activeJobs[0].cumulativeRound, true)
  // The reservation survived, so a settlement books __final__ and not M1.
  assert.equal(validationBudgetState(hydrated, FINAL_BUDGET_KEY).attempts, 1)
  assert.equal(validationBudgetState(hydrated, 'M1').attempts, 0)
})

test('ADR-0015 per-kind validation budget: dual gives independent 3+3, fixes user_testing projection, and keeps legacy inheritance safe', () => {
  const plan = makePlan({
    validationMode: 'dual',
    milestones: [{ id: 'M1', title: 'One', order: 0, status: 'active' }],
    milestoneValidations: {},
    tasks: [
      { id: 't1', subject: 'T1', description: 'Task one', milestoneId: 'M1', status: 'completed', mode: 'readonly', blockedBy: [], writeScopes: [], assertionIds: [] },
    ],
  })
  ensureValidationBudget(plan, { maxRounds: 3, scope: 'milestone' })

  // Replay session-2710ae22: R1 scrutiny RETRY, R2 scrutiny PASS_WITH_NOTES, R3 user_testing RETRY.
  assert.equal(reserveValidationAttempt(plan, 'M1', { defaultMax: 3, kind: 'scrutiny' }).ok, true)
  recordValidationBudgetRound(plan, 'M1', { defaultMax: 3, kind: 'scrutiny' })
  assert.equal(reserveValidationAttempt(plan, 'M1', { defaultMax: 3, kind: 'scrutiny' }).ok, true)
  recordValidationBudgetRound(plan, 'M1', { defaultMax: 3, kind: 'scrutiny' })
  plan.milestoneValidations.M1 = {
    status: 'pending',
    unlocked: false,
    scrutiny: { verdict: 'PASS_WITH_NOTES', passed: true, headSha: null, planHash: 'hash-1' },
    user_testing: null,
    assertionResults: [],
  }
  assert.equal(validationBudgetState(plan, 'M1', { kind: 'user_testing' }).attempts, 0)
  assert.equal(reserveValidationAttempt(plan, 'M1', { defaultMax: 3, kind: 'user_testing' }).ok, true)
  recordValidationBudgetRound(plan, 'M1', { defaultMax: 3, kind: 'user_testing' })
  plan.milestoneValidations.M1.user_testing = { verdict: 'RETRY', passed: false, headSha: null, planHash: 'hash-1' }

  const sState = validationBudgetState(plan, 'M1', { defaultMax: 3, kind: 'scrutiny' })
  const utState = validationBudgetState(plan, 'M1', { defaultMax: 3, kind: 'user_testing' })
  assert.equal(sState.attempts, 2)
  assert.equal(utState.attempts, 1)
  assert.equal(utState.remaining, 2)
  assert.equal(isValidationBudgetExhausted(plan, { defaultMax: 3 }), false)

  // milestoneProgress fixes snake_case user_testing lookup and projects per-kind budgets.
  const prog = milestoneProgress(plan)[0]
  assert.equal(prog.userTesting?.verdict, 'RETRY')
  assert.equal(prog.scrutinyBudget.attempts, 2)
  assert.equal(prog.userTestingBudget.attempts, 1)
  assert.equal(prog.budgetExhausted, false)

  // If scrutiny hits 3/3 and passes while user_testing is 1/3, milestone is NOT exhausted;
  // if user_testing then hits 3/3, escalating user_testing raises ONLY user_testing to 4 (scrutiny stays 3).
  assert.equal(reserveValidationAttempt(plan, 'M1', { defaultMax: 3, kind: 'scrutiny' }).ok, true)
  recordValidationBudgetRound(plan, 'M1', { defaultMax: 3, kind: 'scrutiny' })
  assert.equal(isValidationBudgetExhausted(plan, { defaultMax: 3 }), false)

  assert.equal(reserveValidationAttempt(plan, 'M1', { defaultMax: 3, kind: 'user_testing' }).ok, true)
  recordValidationBudgetRound(plan, 'M1', { defaultMax: 3, kind: 'user_testing' })
  assert.equal(reserveValidationAttempt(plan, 'M1', { defaultMax: 3, kind: 'user_testing' }).ok, true)
  recordValidationBudgetRound(plan, 'M1', { defaultMax: 3, kind: 'user_testing' })
  assert.equal(isValidationBudgetExhausted(plan, { defaultMax: 3 }), true)

  setValidationBudgetCeiling(plan, 'M1', 4, { defaultMax: 3, kind: 'user_testing' })
  assert.equal(validationBudgetState(plan, 'M1', { defaultMax: 3, kind: 'user_testing' }).max, 4)
  assert.equal(validationBudgetState(plan, 'M1', { defaultMax: 3, kind: 'scrutiny' }).max, 3)
  assert.equal(isValidationBudgetExhausted(plan, { defaultMax: 3 }), false)

  // Legacy flat bucket without .kinds inherits spent counts on upgrade (zero free rounds).
  const legacyPlan = makePlan({
    validationMode: 'dual',
    milestones: [{ id: 'M1', title: 'One', order: 0, status: 'active' }],
    milestoneValidations: {},
    validationBudget: {
      scope: 'milestone',
      maxRounds: 3,
      buckets: { M1: { attempts: 3, rounds: 3 } },
      blockedBucket: null,
    },
  })
  assert.equal(validationBudgetState(legacyPlan, 'M1', { defaultMax: 3, kind: 'user_testing' }).exhausted, true)
  assert.equal(isValidationBudgetExhausted(legacyPlan, { defaultMax: 3 }), true)

  // State serialize/hydrate round-trips per-kind buckets and blockedKind cleanly.
  markValidationBudgetBlocked(plan, 'M1', { defaultMax: 3, kind: 'scrutiny' })
  const snap = serializePlan(plan, { now: () => 1 })
  assert.equal(snap.validationBudget.blockedKind, 'scrutiny')
  assert.equal(snap.validationBudget.buckets.M1.kinds.scrutiny.attempts, 3)
  assert.equal(snap.validationBudget.buckets.M1.kinds.user_testing.max, 4)
  const hydrated = hydratePlan(snap, { now: () => 1 })
  assert.equal(hydrated.validationBudget.blockedKind, 'scrutiny')
  assert.equal(hydrated.validationBudget.buckets.M1.kinds.user_testing.max, 4)
})
