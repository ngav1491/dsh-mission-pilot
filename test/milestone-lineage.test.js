import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { createController } = await import('../index.js')
const { evaluateFinalAcceptance, isMilestoneDispatchable, isMilestoneValidOnHead } = await import('../contract.js')
const { DEFAULT_MAX_VALIDATION_ROUNDS } = await import('../state.js')

const leadRoute = { provider: 'p', model: 'lead' }
const workerRoute = { provider: 'p', model: 'worker' }
const validatorRoute = { provider: 'p', model: 'judge' }
const scrutinyRoute = { provider: 'p', model: 'scout' }
const userTestingRoute = { provider: 'q', model: 'ux' }

function makeGitRepo() {
  const base = mkdtempSync(join(tmpdir(), 'mission-ms-lineage-'))
  const main = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(main)
  mkdirSync(stateDir)
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], {
    stdio: 'pipe',
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  git(main, 'init', '-q', '-b', 'main')
  writeFileSync(join(main, 'README.md'), '# Repo\n', 'utf8')
  git(main, 'add', 'README.md')
  git(main, 'commit', '-qm', 'init')
  return { base: realpathSync(base), main: realpathSync(main), stateDir: realpathSync(stateDir), git }
}

function commitFile(cwd, git, relPath, content, message = `update ${relPath}`) {
  writeFileSync(join(cwd, relPath), content, 'utf8')
  git(cwd, 'add', relPath)
  git(cwd, 'commit', '-qm', message)
  return git(cwd, 'rev-parse', 'HEAD').trim()
}

async function setupHarness({ repoDir, stateDir, maxValidationRounds = undefined, config = {} } = {}) {
  const dispatchedSpecs = []
  const pending = new Map()
  const agent = {
    id: 'ms-lineage-session',
    session: { id: 'ms-lineage-session', requestHeader: () => ({ config: leadRoute }) },
    model: { current: () => leadRoute, select: () => {} },
    followup: () => {},
  }
  const services = {
    agents: { get: id => (id === agent.session.id ? agent : undefined) },
    subagents: { rootOf: target => (target === agent ? agent : undefined), interrupt: () => {}, listDescendants: async () => [] },
    workingDirectory: { get: () => repoDir },
    llm: { resolveCallConfig: async route => ({ ...route }), listModels: async () => [] },
    agentTeams: { isEnabled: () => true, setEnabled: async () => {} },
    sessionProjections: { stateOf: () => [] },
    userQuestions: {
      ask: async () => ({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] }),
    },
  }
  const ctx = { get: name => services[name], logger: { warn: () => {} }, effect: () => () => {} }
  const dispatch = async (_ctx, _inv, spec) => {
    dispatchedSpecs.push(spec)
    let resolveResult, rejectResult
    const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject })
    pending.set(spec.name, { spec, resolve: resolveResult, reject: rejectResult })
    return { name: spec.name, childId: `child-${dispatchedSpecs.length}`, result, dispose: async () => {} }
  }
  const control = createController(ctx, {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    validatorMode: 'dual',
    scrutinyValidator: scrutinyRoute,
    userTestingValidator: userTestingRoute,
    maxWorkers: 4,
    maxPlanCriticRounds: 0,
    ...config,
  }, {
    dispatch,
    stateDir,
    ...(maxValidationRounds !== undefined ? { maxValidationRounds } : {}),
    wakeBatchMs: 0,
  })
  control.markGuardInstalled()
  return { agent, control, ctx, dispatchedSpecs, pending }
}

async function settle(plan, resolver) {
  const jobs = [...plan.jobs]
  const settled = jobs.map(job => job.settled).filter(Boolean)
  resolver(jobs)
  await Promise.all(settled)
}

function structuredVerdict(verdict, assertionResults, summary = `${verdict} summary`) {
  return {
    stopReason: 'completed',
    structured: {
      verdict,
      summary,
      blockers: verdict === 'RETRY' ? ['blocker'] : [],
      notes: [],
      assertion_results: assertionResults,
      knowledge_notes: [],
    },
  }
}

async function runDualPass(h, plan, assertionIds, reportText) {
  const started = await h.control.runValidator(h.agent, { candidateReport: reportText }, new AbortController().signal)
  assert.deepEqual(started.validator_kinds, ['scrutiny', 'user_testing'])
  await settle(plan, jobs => {
    h.pending.get(jobs[0].name).resolve(
      structuredVerdict('PASS', assertionIds.map(id => ({ id, status: 'pass', evidence: `scrutiny verified ${id}` }))),
    )
  })
  await settle(plan, jobs => {
    h.pending.get(jobs[0].name).resolve(
      structuredVerdict('PASS', assertionIds.map(id => ({ id, status: 'pass', evidence: `user_testing verified ${id}` }))),
    )
  })
  return started
}

test('M1(t1 worktree) -> PASS -> M2(t2 -> t3 -> t4 worktree) integrates mid-milestone without dispatch lock, and M3 chain completes', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    const leadHead = git(main, 'rev-parse', 'HEAD').trim()
    await h.control.handler({ agent: h.agent, rawInput: 'Multi-milestone chain', signal: new AbortController().signal })
    const approved = await h.control.proposePlan(h.agent, {
      title: 'Three-milestone worktree lineage',
      summary: 'M1 -> M2(t2->t3->t4) -> M3(t5->t6)',
      milestones: [
        { id: 'M1', title: 'Foundation' },
        { id: 'M2', title: 'Mid-chain pipeline' },
        { id: 'M3', title: 'Finalization' },
      ],
      assertions: [
        { id: 'A1', description: 'Foundation file present', milestone_id: 'M1', verifier: 'both', required: true },
        { id: 'A2', description: 'Mid-chain files present', milestone_id: 'M2', verifier: 'both', required: true },
        { id: 'A3', description: 'Final chain files present', milestone_id: 'M3', verifier: 'both', required: true },
      ],
      risks: [
        { risk: 'Mid-milestone lineage drift across M1->M2->M3', mitigation: 'Integrate each prerequisite worktree before dispatching dependent tasks' },
      ],
      tasks: [
        { id: 't1', subject: 'Build M1', description: 'Files: m1.txt. Create foundation file m1.txt for M1 baseline lineage and verify file presence before M2 dispatch.', mode: 'worktree', write_scopes: ['m1.txt'], milestone_id: 'M1', assertion_ids: ['A1'] },
        { id: 't2', subject: 'M2 step 1', description: 'Files: m2-t2.txt. Create m2-t2.txt building on m1.txt lineage and verify committed output for t3 handoff.', mode: 'worktree', write_scopes: ['m2-t2.txt'], blocked_by: ['t1'], milestone_id: 'M2' },
        { id: 't3', subject: 'M2 step 2', description: 'Files: m2-t3.txt. Create m2-t3.txt building on m2-t2.txt lineage and verify committed output for t4 handoff.', mode: 'worktree', write_scopes: ['m2-t3.txt'], blocked_by: ['t2'], milestone_id: 'M2' },
        { id: 't4', subject: 'M2 step 3', description: 'Files: m2-t4.txt. Create m2-t4.txt completing M2 chain and verify all M2 files integrate cleanly for A2.', mode: 'worktree', write_scopes: ['m2-t4.txt'], blocked_by: ['t3'], milestone_id: 'M2', assertion_ids: ['A2'] },
        { id: 't5', subject: 'M3 step 1', description: 'Files: m3-t5.txt. Create m3-t5.txt building on validated M2 head and verify committed output for t6 handoff.', mode: 'worktree', write_scopes: ['m3-t5.txt'], blocked_by: ['t4'], milestone_id: 'M3' },
        { id: 't6', subject: 'M3 step 2', description: 'Files: m3-t6.txt. Create m3-t6.txt completing final M3 chain and verify cumulative A1/A2/A3 acceptance.', mode: 'worktree', write_scopes: ['m3-t6.txt'], blocked_by: ['t5'], milestone_id: 'M3', assertion_ids: ['A3'] },
      ],
    }, { signal: new AbortController().signal, concludeTurn: () => {} })
    assert.equal(approved.approved, true)
    const plan = h.control.getPlan(h.agent)

    // M1: dispatch t1, commit, integrate, validate PASS.
    const d1 = await h.control.dispatchTasks(h.agent, {})
    assert.deepEqual(d1.started.map(s => s.task_id), ['t1'])
    commitFile(d1.started[0].cwd, git, 'm1.txt', 'from-t1\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 't1 ok' }] }))
    await h.control.integrateTasks(h.agent, { taskIds: ['t1'] })
    const headAfterM1 = plan.integration.headSha
    await runDualPass(h, plan, ['A1'], 'M1 candidate')
    assert.equal(plan.milestoneValidations.M1.unlocked, true)
    assert.equal(isMilestoneDispatchable(plan, 'M2'), true)
    assert.equal(isMilestoneDispatchable(plan, 'M3'), false)

    // M2: t2 -> integrate mid-milestone -> t3 -> integrate mid-milestone -> t4 (MUST NOT deadlock!).
    const d2 = await h.control.dispatchTasks(h.agent, {})
    assert.deepEqual(d2.started.map(s => s.task_id), ['t2'])
    assert.equal(existsSync(join(d2.started[0].cwd, 'm1.txt')), true)
    commitFile(d2.started[0].cwd, git, 'm2-t2.txt', 'from-t2\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 't2 ok' }] }))

    // Explicit mid-milestone integration of t2 advances integration HEAD past headAfterM1.
    const intT2 = await h.control.integrateTasks(h.agent, { taskIds: ['t2'] })
    assert.equal(intT2.integrated.length, 1)
    assert.notEqual(plan.integration.headSha, headAfterM1)
    assert.equal(plan.validatedCycle, -1, 'stale PASS invalidated when integration head advances')
    assert.equal(plan.milestoneValidations.M1.unlocked, true, 'M1 historical unlock receipt preserved')
    assert.equal(isMilestoneValidOnHead(plan, 'M1', { headSha: plan.integration.headSha, planHash: plan.planHash }), false)
    assert.equal(isMilestoneDispatchable(plan, 'M2'), true, 'M2 remains dispatchable after t2 merge')

    // Dispatch t3, commit, integrate mid-milestone, then dispatch t4 explicitly and verify lineage.
    const d3 = await h.control.dispatchTasks(h.agent, {})
    assert.deepEqual(d3.started.map(s => s.task_id), ['t3'])
    assert.equal(existsSync(join(d3.started[0].cwd, 'm2-t2.txt')), true)
    commitFile(d3.started[0].cwd, git, 'm2-t3.txt', 'from-t3\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 't3 ok' }] }))

    await h.control.integrateTasks(h.agent, { taskIds: ['t3'] })
    assert.equal(isMilestoneDispatchable(plan, 'M2'), true, 'M2 still dispatchable for t4')

    const d4 = await h.control.dispatchTasks(h.agent, { taskIds: ['t4'] })
    assert.deepEqual(d4.started.map(s => s.task_id), ['t4'])
    assert.equal(existsSync(join(d4.started[0].cwd, 'm1.txt')), true)
    assert.equal(existsSync(join(d4.started[0].cwd, 'm2-t2.txt')), true)
    assert.equal(existsSync(join(d4.started[0].cwd, 'm2-t3.txt')), true)
    commitFile(d4.started[0].cwd, git, 'm2-t4.txt', 'from-t4\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 't4 ok' }] }))

    await h.control.integrateTasks(h.agent, { taskIds: ['t4'] })
    await runDualPass(h, plan, ['A2'], 'M2 candidate')
    assert.equal(plan.milestoneValidations.M2.unlocked, true)
    assert.equal(isMilestoneDispatchable(plan, 'M3'), true)

    // M3 chain: t5 -> t6 reaches completion and seals.
    const d5 = await h.control.dispatchTasks(h.agent, {})
    assert.deepEqual(d5.started.map(s => s.task_id), ['t5'])
    assert.equal(existsSync(join(d5.started[0].cwd, 'm2-t4.txt')), true)
    commitFile(d5.started[0].cwd, git, 'm3-t5.txt', 'from-t5\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 't5 ok' }] }))

    // Auto-lineage integration on dependent t6 mid-M3 also preserves M1 & M2 unlock receipts.
    const d6 = await h.control.dispatchTasks(h.agent, { taskIds: ['t6'] })
    assert.deepEqual(d6.started.map(s => s.task_id), ['t6'])
    assert.equal(existsSync(join(d6.started[0].cwd, 'm3-t5.txt')), true)
    commitFile(d6.started[0].cwd, git, 'm3-t6.txt', 'from-t6\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 't6 ok' }] }))

    await h.control.integrateTasks(h.agent, { taskIds: ['t6'] })
    // Final validation round checks ALL required assertions cumulatively (A1, A2, A3) on final HEAD.
    await runDualPass(h, plan, ['A1', 'A2', 'A3'], 'Final cumulative candidate')
    assert.match(h.dispatchedSpecs.at(-1).prompt, /cumulative final validation across M1, M2, M3/)

    const sealed = await h.control.completeMission(h.agent, { summary: 'All 3 milestones shipped' })
    assert.equal(sealed.status, 'completed')
    assert.equal(sealed.validator_verdict, 'PASS')
    assert.equal(plan.phase, 'completed')
    assert.equal(plan.sealedWithWarning, false)
    assert.equal(git(main, 'rev-parse', 'HEAD').trim(), leadHead, 'Lead checkout remains untouched')
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('3 milestones all PASS on first attempt complete within the default 3-round budget (no O(K^2) revalidation)', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    assert.equal(DEFAULT_MAX_VALIDATION_ROUNDS, 3)
    await h.control.handler({ agent: h.agent, rawInput: 'Budget O(K) test', signal: new AbortController().signal })
    await h.control.proposePlan(h.agent, {
      title: '3-milestone budget test',
      summary: 'Verify 3 milestones finish in exactly 3 rounds',
      milestones: [
        { id: 'M1', title: 'Phase 1' },
        { id: 'M2', title: 'Phase 2' },
        { id: 'M3', title: 'Phase 3' },
      ],
      assertions: [
        { id: 'A1', description: 'Phase 1 behavior', milestone_id: 'M1', verifier: 'both', required: true },
        { id: 'A2', description: 'Phase 2 behavior', milestone_id: 'M2', verifier: 'both', required: true },
        { id: 'A3', description: 'Phase 3 behavior', milestone_id: 'M3', verifier: 'both', required: true },
      ],
      risks: [
        { risk: 'Validation round budget exhaustion across milestones', mitigation: 'Validate each milestone cleanly on first pass' },
      ],
      tasks: [
        { id: 't1', subject: 'P1', description: 'Files: p1.js. Export p1 constant for M1 contract and verify module syntax and integration cleanly for A1.', mode: 'worktree', write_scopes: ['p1.js'], milestone_id: 'M1', assertion_ids: ['A1'] },
        { id: 't2', subject: 'P2', description: 'Files: p2.js. Export p2 constant for M2 contract on top of M1 head and verify integration cleanly for A2.', mode: 'worktree', write_scopes: ['p2.js'], blocked_by: ['t1'], milestone_id: 'M2', assertion_ids: ['A2'] },
        { id: 't3', subject: 'P3', description: 'Files: p3.js. Export p3 constant for M3 contract on top of M2 head and verify cumulative acceptance for A3.', mode: 'worktree', write_scopes: ['p3.js'], blocked_by: ['t2'], milestone_id: 'M3', assertion_ids: ['A3'] },
      ],
    }, { signal: new AbortController().signal, concludeTurn: () => {} })
    const plan = h.control.getPlan(h.agent)
    assert.equal(plan.maxValidationRounds, 3)

    // Milestone 1 -> Round 1/3
    let d = await h.control.dispatchTasks(h.agent, {})
    commitFile(d.started[0].cwd, git, 'p1.js', 'export const p1 = 1\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }))
    await h.control.integrateTasks(h.agent, {})
    await runDualPass(h, plan, ['A1'], 'M1 pass')
    assert.equal(plan.roundsUsed, 1)
    assert.equal(plan.attemptsRun, 1)

    // Milestone 2 -> Round 2/3
    d = await h.control.dispatchTasks(h.agent, {})
    commitFile(d.started[0].cwd, git, 'p2.js', 'export const p2 = 2\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }))
    await h.control.integrateTasks(h.agent, {})
    await runDualPass(h, plan, ['A2'], 'M2 pass')
    assert.equal(plan.roundsUsed, 2)
    assert.equal(plan.attemptsRun, 2)

    // Milestone 3 + cumulative final check -> Round 3/3 (fits inside default 3-round budget!)
    d = await h.control.dispatchTasks(h.agent, {})
    commitFile(d.started[0].cwd, git, 'p3.js', 'export const p3 = 3\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }))
    await h.control.integrateTasks(h.agent, {})
    await runDualPass(h, plan, ['A1', 'A2', 'A3'], 'M3 + cumulative pass')
    assert.equal(plan.roundsUsed, 3)
    assert.equal(plan.attemptsRun, 3)
    assert.equal(plan.maxValidationRounds, 3)

    const sealed = await h.control.completeMission(h.agent, { summary: 'Completed within 3 rounds' })
    assert.equal(sealed.status, 'completed')
    assert.equal(sealed.validator_verdict, 'PASS')
    assert.equal(plan.sealedWithWarning, false)
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('changed head or planHash invalidates a stale PASS at final acceptance, while allowing cumulative re-validation on the new head', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir, maxValidationRounds: 6 })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'Integrity & revalidation', signal: new AbortController().signal })
    await h.control.proposePlan(h.agent, {
      title: 'Stale head/hash integrity',
      summary: '2 milestones with strict cumulative integrity',
      milestones: [
        { id: 'M1', title: 'First' },
        { id: 'M2', title: 'Second' },
      ],
      assertions: [
        { id: 'A1', description: 'M1 contract', milestone_id: 'M1', verifier: 'both', required: true },
        { id: 'A2', description: 'M2 contract', milestone_id: 'M2', verifier: 'both', required: true },
      ],
      risks: [
        { risk: 'Stale validation receipt after integration head moves', mitigation: 'Re-validate cumulatively on updated headSha and planHash' },
      ],
      tasks: [
        { id: 't1', subject: 'T1', description: 'Files: f1.txt. Write v1 content to f1.txt for M1 contract and verify head integration cleanly for A1.', mode: 'worktree', write_scopes: ['f1.txt'], milestone_id: 'M1', assertion_ids: ['A1'] },
        { id: 't2', subject: 'T2', description: 'Files: f2.txt. Write v2 content to f2.txt for M2 contract on top of M1 and verify cumulative A1/A2 integrity.', mode: 'worktree', write_scopes: ['f2.txt'], blocked_by: ['t1'], milestone_id: 'M2', assertion_ids: ['A2'] },
      ],
    }, { signal: new AbortController().signal, concludeTurn: () => {} })
    const plan = h.control.getPlan(h.agent)

    // Complete M1 + validate PASS (round 1)
    let d = await h.control.dispatchTasks(h.agent, {})
    commitFile(d.started[0].cwd, git, 'f1.txt', 'v1\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }))
    await h.control.integrateTasks(h.agent, {})
    await runDualPass(h, plan, ['A1'], 'M1 pass')

    // Re-running M1 on the exact same HEAD is still rejected without burning an attempt.
    const attemptsBeforeRedundant = plan.attemptsRun
    await assert.rejects(
      h.control.runValidator(h.agent, { candidateReport: 'duplicate M1', milestoneId: 'M1' }, new AbortController().signal),
      /đã được cả hai validator xác nhận/i,
    )
    assert.equal(plan.attemptsRun, attemptsBeforeRedundant)

    // Complete M2 + cumulative PASS (round 2)
    d = await h.control.dispatchTasks(h.agent, {})
    commitFile(d.started[0].cwd, git, 'f2.txt', 'v2\n')
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }))
    await h.control.integrateTasks(h.agent, {})
    await runDualPass(h, plan, ['A1', 'A2'], 'M2 cumulative pass')
    assert.equal(evaluateFinalAcceptance(plan, { headSha: plan.integration.headSha, planHash: plan.planHash }).ok, true)

    // Redundant plain runValidator on the same validated final HEAD is also rejected without burning an attempt.
    const attemptsAfterM2 = plan.attemptsRun
    await assert.rejects(
      h.control.runValidator(h.agent, { candidateReport: 'duplicate cumulative' }, new AbortController().signal),
      /đã được cả hai validator xác nhận/i,
    )
    assert.equal(plan.attemptsRun, attemptsAfterM2)

    // 1. Advancing the integration worktree HEAD invalidates the prior cumulative PASS!
    const head4 = commitFile(plan.integration.worktreePath, git, 'late.txt', 'post-pass commit\n', 'late change')
    assert.equal(evaluateFinalAcceptance(plan, { headSha: head4, planHash: plan.planHash }).ok, false)
    await assert.rejects(
      h.control.completeMission(h.agent, { summary: 'try seal on stale head' }),
      /HEAD|thay đổi|kiểm định lại/i,
    )

    // 2. Omitting an earlier milestone's required assertion (A1), duplicating an ID, or citing an unknown ID fails closed!
    const inFlightVal = await h.control.runValidator(h.agent, { candidateReport: 'incomplete cumulative' }, new AbortController().signal)
    assert.ok(inFlightVal.validator_name)
    // Concurrent duplicate runValidator must still be rejected while a round is active.
    await assert.rejects(
      h.control.runValidator(h.agent, { candidateReport: 'concurrent call' }, new AbortController().signal),
      /Validator đang được khởi tạo\/chạy/i,
    )
    await settle(plan, jobs => {
      h.pending.get(jobs[0].name).resolve(
        structuredVerdict('PASS', [
          { id: 'A2', status: 'pass', evidence: 'only A2 checked' },
          { id: 'UNKNOWN-99', status: 'pass', evidence: 'outside approved contract' },
        ]),
      )
    })
    assert.equal(plan.lastValidation.verdict, 'RETRY', 'missing A1 / unknown ID in cumulative revalidation must fail closed')
    assert.match(plan.lastValidation.blockers.join(' '), /A1/)
    assert.match(plan.lastValidation.blockers.join(' '), /UNKNOWN-99/)

    // 3. Full cumulative re-validation on head4 succeeds, and persisted state survives HMR hydration!
    await runDualPass(h, plan, ['A1', 'A2'], 'full cumulative on head4')
    await h.control.flushStore(h.agent.session.id)
    assert.equal(evaluateFinalAcceptance(plan, { headSha: head4, planHash: plan.planHash }).ok, true)

    const hReloaded = await setupHarness({ repoDir: main, stateDir, maxValidationRounds: 6 })
    try {
      const reloadedPlan = hReloaded.control.getPlan(hReloaded.agent)
      assert.equal(reloadedPlan.milestoneValidations.M1.unlocked, true)
      assert.equal(reloadedPlan.milestoneValidations.M2.unlocked, true)
      assert.equal(reloadedPlan.cumulativeValidation?.status, 'validated')
      assert.equal(reloadedPlan.cumulativeValidation?.validatedHeadSha, head4)
      assert.equal(evaluateFinalAcceptance(reloadedPlan, { headSha: head4, planHash: reloadedPlan.planHash }).ok, true)
    } finally {
      await hReloaded.control.dispose()
    }

    // 4. Changing planHash invalidates the cumulative PASS at final acceptance as well!
    const realPlanHash = plan.planHash
    plan.planHash = 'f'.repeat(64)
    assert.equal(evaluateFinalAcceptance(plan, { headSha: head4, planHash: plan.planHash }).ok, false)
    await assert.rejects(
      h.control.completeMission(h.agent, { summary: 'try seal with mismatched planHash' }),
      /planHash|thay đổi/i,
    )

    // Restore authentic planHash, re-validate once on head4 + realPlanHash, and confirm clean seal.
    plan.planHash = realPlanHash
    await runDualPass(h, plan, ['A1', 'A2'], 're-confirm authentic planHash')
    const sealed = await h.control.completeMission(h.agent, { summary: 'Verified on head4' })
    assert.equal(sealed.status, 'completed')
    assert.equal(sealed.validator_verdict, 'PASS')
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})
