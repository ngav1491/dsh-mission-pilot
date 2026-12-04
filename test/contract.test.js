import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_MILESTONE_ID,
  appendFixTasks,
  computePlanHash,
  defaultValidationMilestoneId,
  evaluateFinalAcceptance,
  isMilestoneDispatchable,
  isMilestoneRecordUnlocked,
  isMilestoneValidOnHead,
  normalizePlanContract,
  recordCumulativeValidation,
  recordMilestoneValidation,
  validateAssertionResults,
} from '../contract.js'

function planWith(overrides = {}) {
  return {
    objective: 'Ship feature',
    tasks: [
      {
        id: 't1', subject: 'T1', description: 'D1', mode: 'readonly',
        writeScopes: [], blockedBy: [], milestoneId: 'M1', assertionIds: ['A1'], status: 'pending',
      },
    ],
    milestones: [{ id: 'M1', title: 'M1', description: '', order: 0, status: 'active' }],
    validationContract: [{ id: 'A1', description: 'A1', milestoneId: 'M1', verifyHint: '', required: true, verifier: 'both' }],
    milestoneValidations: {},
    ...overrides,
  }
}

test('omitting milestones and assertions synthesizes a single default M1 binding every task', () => {
  const normalized = normalizePlanContract({
    tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
  })
  assert.equal(normalized.milestones.length, 1)
  assert.equal(normalized.milestones[0].id, DEFAULT_MILESTONE_ID)
  assert.equal(normalized.milestones[0].status, 'active')
  assert.equal(normalized.tasks[0].milestoneId, DEFAULT_MILESTONE_ID)
  assert.deepEqual(normalized.tasks[0].assertionIds, [])
  assert.deepEqual(normalized.validationContract, [])
})

test('multi-milestone plans gate later milestones until earlier ones are validated', () => {
  const plan = planWith({
    milestones: [
      { id: 'M1', title: 'First', description: '', order: 0, status: 'active' },
      { id: 'M2', title: 'Second', description: '', order: 1, status: 'pending' },
    ],
    tasks: [
      { id: 't1', subject: 'T1', description: 'D1', mode: 'readonly', writeScopes: [], blockedBy: [], milestoneId: 'M1', assertionIds: [], status: 'completed' },
      { id: 't2', subject: 'T2', description: 'D2', mode: 'readonly', writeScopes: [], blockedBy: [], milestoneId: 'M2', assertionIds: [], status: 'pending' },
    ],
  })
  assert.equal(isMilestoneDispatchable(plan, 'M1'), true)
  assert.equal(isMilestoneDispatchable(plan, 'M2'), false)
  assert.equal(defaultValidationMilestoneId(plan), 'M1')

  recordMilestoneValidation(plan, 'M1', {
    kind: 'scrutiny',
    verdict: 'PASS',
    headSha: 'a'.repeat(40),
    planHash: 'h',
    at: 1,
  })
  assert.equal(isMilestoneDispatchable(plan, 'M2'), false, 'single validator is not enough in dual mode')
  plan.validationMode = 'dual'
  recordMilestoneValidation(plan, 'M1', {
    kind: 'user_testing',
    verdict: 'PASS',
    headSha: 'a'.repeat(40),
    planHash: 'h',
    at: 2,
  })
  assert.equal(isMilestoneDispatchable(plan, 'M2'), true)
  assert.equal(defaultValidationMilestoneId(plan), null, 'M2 tasks are not complete yet')
  plan.tasks.find(task => task.id === 't2').status = 'completed'
  assert.equal(defaultValidationMilestoneId(plan), 'M2')
})

test('a milestone-DAG violation (earlier task depending on a later milestone) is rejected', () => {
  assert.throws(() => normalizePlanContract({
    milestones: [
      { id: 'M1', title: 'First' },
      { id: 'M2', title: 'Second' },
    ],
    tasks: [
      { id: 't1', subject: 'T1', description: 'D1', mode: 'readonly', milestone_id: 'M1', blocked_by: ['t2'] },
      { id: 't2', subject: 'T2', description: 'D2', mode: 'readonly', milestone_id: 'M2' },
    ],
  }), /milestone sau|milestone M2/i)
})

test('assertion evidence evaluator fails closed on missing, duplicate, unknown and empty evidence', () => {
  const plan = planWith()
  const base = { plan, milestoneId: 'M1', verifier: 'scrutiny' }
  assert.deepEqual(validateAssertionResults({ ...base, results: [{ id: 'A1', status: 'pass', evidence: 'observed 200' }] }).ok, true)

  const missing = validateAssertionResults({ ...base, results: [] })
  assert.equal(missing.ok, false)
  assert.match(missing.errors.join(' '), /A1/)

  const duplicate = validateAssertionResults({
    ...base,
    results: [
      { id: 'A1', status: 'pass', evidence: 'one' },
      { id: 'A1', status: 'fail', evidence: 'two' },
    ],
  })
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.errors.join(' '), /trùng/i)

  const unknown = validateAssertionResults({ ...base, results: [{ id: 'NOPE', status: 'pass', evidence: 'x' }] })
  assert.equal(unknown.ok, false)
  assert.match(unknown.errors.join(' '), /không thuộc hợp đồng/i)

  const empty = validateAssertionResults({ ...base, results: [{ id: 'A1', status: 'pass', evidence: '   ' }] })
  assert.equal(empty.ok, false)
  assert.match(empty.errors.join(' '), /evidence/i)

  // Verifier scoping: a user_testing run does not need a scrutiny-only assertion.
  const scrutinyOnly = planWith({
    validationContract: [{ id: 'A1', description: 'A1', milestoneId: 'M1', verifyHint: '', required: true, verifier: 'scrutiny' }],
    tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly', writeScopes: [], blockedBy: [], milestoneId: 'M1', assertionIds: [], status: 'pending' }],
  })
  assert.equal(validateAssertionResults({ plan: scrutinyOnly, milestoneId: 'M1', verifier: 'user_testing', results: [] }).ok, true)
  assert.equal(validateAssertionResults({ plan: scrutinyOnly, milestoneId: 'M1', verifier: 'scrutiny', results: [] }).ok, false)
})

test('dual validators must pass on the same headSha and planHash for a milestone to validate', () => {
  const plan = planWith()
  plan.validationMode = 'dual'
  recordMilestoneValidation(plan, 'M1', { kind: 'scrutiny', verdict: 'PASS', headSha: 'a'.repeat(40), planHash: 'h1', at: 1 })
  recordMilestoneValidation(plan, 'M1', { kind: 'user_testing', verdict: 'PASS', headSha: 'b'.repeat(40), planHash: 'h1', at: 2 })
  assert.notEqual(plan.milestoneValidations.M1.status, 'validated', 'head mismatch must not validate')
  recordMilestoneValidation(plan, 'M1', { kind: 'user_testing', verdict: 'PASS', headSha: 'a'.repeat(40), planHash: 'h2', at: 3 })
  assert.notEqual(plan.milestoneValidations.M1.status, 'validated', 'plan hash mismatch must not validate')
  recordMilestoneValidation(plan, 'M1', { kind: 'user_testing', verdict: 'PASS', headSha: 'a'.repeat(40), planHash: 'h1', at: 4 })
  assert.equal(plan.milestoneValidations.M1.status, 'validated')
})

test('cumulative final acceptance requires every required assertion on the latest head', () => {
  const headA = 'a'.repeat(40)
  const headB = 'b'.repeat(40)
  const plan = planWith()
  plan.validationMode = 'dual'
  const passAll = (headSha) => {
    recordMilestoneValidation(plan, 'M1', {
      kind: 'scrutiny',
      verdict: 'PASS',
      assertionResults: [{ id: 'A1', status: 'pass', evidence: 'runtime ok' }],
      headSha,
      planHash: 'hash-1',
      at: 1,
    })
    recordMilestoneValidation(plan, 'M1', {
      kind: 'user_testing',
      verdict: 'PASS',
      assertionResults: [{ id: 'A1', status: 'pass', evidence: 'clicked through flow' }],
      headSha,
      planHash: 'hash-1',
      at: 2,
    })
  }
  passAll(headA)
  assert.equal(evaluateFinalAcceptance(plan, { headSha: headA, planHash: 'hash-1' }).ok, true)

  // A later commit invalidates the historical receipt: rerun required.
  const later = evaluateFinalAcceptance(plan, { headSha: headB, planHash: 'hash-1' })
  assert.equal(later.ok, false)
  assert.match(later.errors.join(' '), /kiểm định lại/i)

  // A regression in a required assertion also blocks the final seal.
  const plan2 = planWith()
  plan2.validationMode = 'dual'
  recordMilestoneValidation(plan2, 'M1', { kind: 'scrutiny', verdict: 'PASS', assertionResults: [{ id: 'A1', status: 'pass', evidence: 'x' }], headSha: headA, planHash: 'h', at: 1 })
  recordMilestoneValidation(plan2, 'M1', { kind: 'user_testing', verdict: 'PASS', assertionResults: [{ id: 'A1', status: 'fail', evidence: 'regressed' }], headSha: headA, planHash: 'h', at: 2 })
  const regression = evaluateFinalAcceptance(plan2, { headSha: headA, planHash: 'h' })
  assert.equal(regression.ok, false)
})

test('targeted fix tasks link failed assertions, reset validation, and respect the absolute cap', () => {
  const head = 'c'.repeat(40)
  const plan = planWith()
  plan.validationMode = 'dual'
  plan.approved = true
  plan.validatedCycle = 1
  plan.validationCycle = 1
  plan.lastValidation = { assertionResults: [{ id: 'A1', status: 'fail', evidence: 'boom' }] }
  recordMilestoneValidation(plan, 'M1', { kind: 'scrutiny', verdict: 'RETRY', assertionResults: [{ id: 'A1', status: 'fail', evidence: 'boom' }], headSha: head, planHash: 'h', at: 1 })

  const added = appendFixTasks(plan, [{
    id: 'fix-1',
    subject: 'Fix A1',
    description: 'Repair the observed failure',
    assertion_ids: ['A1'],
    mode: 'readonly',
  }])
  assert.equal(added.length, 1)
  assert.equal(added[0].origin, 'fix')
  assert.deepEqual(added[0].fixForAssertions, ['A1'])
  assert.equal(plan.milestoneValidations.M1, undefined, 'milestone validation must be reset')
  assert.equal(plan.validatedCycle, -1)
  assert.ok(plan.planHash)
  assert.equal(plan.planVersion, 1)

  assert.throws(() => appendFixTasks(plan, [{
    id: 'fix-1', subject: 'S', description: 'D', assertion_ids: ['A1'],
  }]), /tồn tại/i)

  // Absolute cap: 32 total tasks including fixes.
  const existing = Array.from({ length: 31 }, (_, index) => ({
    id: `x-${index}`, subject: 'S', description: 'D', mode: 'readonly',
    writeScopes: [], blockedBy: [], milestoneId: 'M1', assertionIds: [], status: 'pending',
  }))
  plan.tasks = existing
  assert.throws(() => appendFixTasks(plan, [{
    id: 'fix-a', subject: 'S', description: 'D', assertion_ids: ['A1'],
  }, {
    id: 'fix-b', subject: 'S', description: 'D', assertion_ids: ['A1'],
  }]), /vượt trần 32/i)
})

test('plan hash binds milestones and the validation contract', () => {
  const base = planWith()
  const hash = computePlanHash(base)
  assert.notEqual(hash, computePlanHash({ ...base, milestones: [{ id: 'M1', title: 'Renamed', description: '', order: 0 }] }))
  assert.notEqual(hash, computePlanHash({
    ...base,
    validationContract: [{ id: 'A1', description: 'Changed behavior', milestoneId: 'M1', verifyHint: '', required: true, verifier: 'both' }],
  }))
})

test('historical milestone unlock is distinct from current-head validity and cumulative final acceptance', () => {
  const head1 = '1'.repeat(40)
  const head2 = '2'.repeat(40)
  const head3 = '3'.repeat(40)
  const plan = planWith({
    validationMode: 'dual',
    milestones: [
      { id: 'M1', title: 'First', description: '', order: 0, status: 'active' },
      { id: 'M2', title: 'Second', description: '', order: 1, status: 'pending' },
    ],
    validationContract: [
      { id: 'A1', description: 'M1 assertion', milestoneId: 'M1', verifyHint: '', required: true, verifier: 'both' },
      { id: 'A2', description: 'M2 assertion', milestoneId: 'M2', verifyHint: '', required: true, verifier: 'both' },
    ],
    tasks: [
      { id: 't1', subject: 'T1', description: 'D1', mode: 'worktree', writeScopes: ['a.js'], blockedBy: [], milestoneId: 'M1', assertionIds: ['A1'], status: 'completed' },
      { id: 't2', subject: 'T2', description: 'D2', mode: 'worktree', writeScopes: ['b.js'], blockedBy: ['t1'], milestoneId: 'M2', assertionIds: ['A2'], status: 'completed' },
    ],
  })
  const planHash = computePlanHash(plan)

  for (const kind of ['scrutiny', 'user_testing']) {
    recordMilestoneValidation(plan, 'M1', {
      kind,
      verdict: 'PASS',
      assertionResults: [{ id: 'A1', status: 'pass', evidence: `${kind} verified A1 on head1` }],
      headSha: head1,
      planHash,
      at: 10,
    })
  }

  // M1 is historically unlocked (so M2 stays dispatchable even when head advances to head2),
  // but M1 is NOT valid on head2 without cumulative verification.
  assert.equal(isMilestoneRecordUnlocked(plan.milestoneValidations.M1), true)
  assert.equal(isMilestoneDispatchable(plan, 'M2'), true)
  assert.equal(isMilestoneValidOnHead(plan, 'M1', { headSha: head1, planHash }), true)
  assert.equal(isMilestoneValidOnHead(plan, 'M1', { headSha: head2, planHash }), false)

  // Validate M2 alone on head2 (without cumulative A1 on head2) -> final acceptance must still reject.
  for (const kind of ['scrutiny', 'user_testing']) {
    recordMilestoneValidation(plan, 'M2', {
      kind,
      verdict: 'PASS',
      assertionResults: [{ id: 'A2', status: 'pass', evidence: `${kind} verified A2 on head2` }],
      headSha: head2,
      planHash,
      at: 20,
    })
  }
  const missingCumulative = evaluateFinalAcceptance(plan, { headSha: head2, planHash })
  assert.equal(missingCumulative.ok, false)
  assert.match(missingCumulative.errors.join(' '), /M1|A1/)

  // One cumulative final validation on head2 checking ALL required assertions (A1 + A2) satisfies final acceptance.
  for (const kind of ['scrutiny', 'user_testing']) {
    recordCumulativeValidation(plan, {
      kind,
      verdict: 'PASS',
      assertionResults: [
        { id: 'A1', status: 'pass', evidence: `${kind} verified A1 on head2` },
        { id: 'A2', status: 'pass', evidence: `${kind} verified A2 on head2` },
      ],
      headSha: head2,
      planHash,
      at: 30,
    })
  }
  assert.equal(evaluateFinalAcceptance(plan, { headSha: head2, planHash }).ok, true)

  // Advancing head to head3 or changing planHash invalidates the cumulative PASS immediately.
  assert.equal(evaluateFinalAcceptance(plan, { headSha: head3, planHash }).ok, false)
  assert.equal(evaluateFinalAcceptance(plan, { headSha: head2, planHash: 'f'.repeat(64) }).ok, false)
})
