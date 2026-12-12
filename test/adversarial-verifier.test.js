import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_MILESTONE_ID,
  SYNTHESIZED_BASELINE_ASSERTION_ID,
  computePlanHash,
  evaluatePlanQuality,
  isTautologicalAssertionEvidence,
  normalizePlanContract,
  synthesizeBaselineAssertion,
  validateAssertionResults,
} from '../contract.js'
import { createController } from '../controller.js'
import { buildValidatorPrompt } from '../plan-review.js'
import {
  VALIDATOR_OUTPUT_SCHEMA,
  extractValidatorOutcome,
  parseStructuredValidatorResult,
} from '../validation.js'
import {
  Config,
  DEFAULT_STALL_AUTO_ABORT_MS,
  inspectConfig,
  normalizeConfig,
  validateLiveConfig,
} from '../models.js'
import {
  ALLOWED_WORKSPACE_OVERRIDE_KEYS,
  validateWorkspaceOverrides,
} from '../workspace-config.js'
import { createMissionArtifacts } from '../artifacts.js'

const leadRoute = { provider: 'p', model: 'lead-m' }
const workerRoute = { provider: 'p', model: 'worker-m' }
const validatorRoute = { provider: 'q', model: 'judge-m' }

function makeGitRepo(prefix = 'mission-adv-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const repo = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repo, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git(repo, 'init')
  git(repo, 'config', 'user.name', 'Test User')
  git(repo, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(repo, 'app.js'), 'export const answer = 1\n', 'utf8')
  git(repo, 'add', 'app.js')
  git(repo, 'commit', '-q', '-m', 'init')
  return { base, repo, stateDir, git }
}

function makeHarness({
  repoDir,
  stateDir,
  config = { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'dual' },
} = {}) {
  const pending = new Map()
  const dispatchedSpecs = []
  const nextAnswers = []
  const agent = {
    id: 'sess-adv',
    session: { id: 'sess-adv', requestHeader: () => ({ config: leadRoute }) },
    model: { current: () => leadRoute, select: async () => {} },
    options: leadRoute,
    followup() {},
    steer() {},
  }
  const services = {
    agents: { get: id => (id === agent.session.id ? agent : undefined) },
    subagents: { rootOf: a => a, listDescendants: async () => [] },
    workingDirectory: { get: () => repoDir },
    llm: { resolveCallConfig: async route => ({ ...route }), listModels: async () => [] },
    agentTeams: { isEnabled: () => true, setEnabled: async () => {} },
    userQuestions: {
      ask: async () => {
        const next = nextAnswers.shift()
        if (typeof next === 'function') return next()
        return next ?? { answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] }
      },
    },
  }
  const ctx = { get: name => services[name], logger: { warn: () => {} } }
  const control = createController(ctx, config, {
    stateDir,
    wakeBatchMs: 0,
    dispatch: async (_ctx, _inv, spec) => {
      dispatchedSpecs.push(spec)
      let resolveFn
      const result = new Promise(resolve => { resolveFn = resolve })
      pending.set(spec.name, { spec, resolve: resolveFn })
      return {
        name: spec.name,
        childId: spec.childId ?? `child-${dispatchedSpecs.length}`,
        result,
        dispose: async () => {},
      }
    },
  })
  control.markGuardInstalled()
  return { agent, control, pending, dispatchedSpecs, nextAnswers }
}

async function settleJobs(plan, resolveJobs) {
  const jobs = [...plan.jobs]
  assert.ok(jobs.length > 0, 'expected active mission jobs')
  resolveJobs(jobs)
  await Promise.all(jobs.map(job => job.settled))
  await new Promise(resolve => setImmediate(resolve))
}

// ---------------------------------------------------------------------------
// 1. Synthesized OBJ-AUTO-01 baseline assertion (contract.js + plan-review.js)
// ---------------------------------------------------------------------------

test('ADR-0007: synthesizes OBJ-AUTO-01 for standard worktree plans without assertions, preserving readonly/deep/multi-worktree rules', async () => {
  // 1a. Pure normalizePlanContract: 1 worktree task without assertions -> OBJ-AUTO-01 synthesized
  const singleWt = normalizePlanContract({
    tasks: [{ id: 'wt1', subject: 'Edit app', description: 'Update app.js', mode: 'worktree', write_scopes: ['app.js'] }],
    deepPlanning: false,
  })
  assert.equal(singleWt.validationContract.length, 1)
  assert.deepEqual(singleWt.validationContract[0], {
    id: SYNTHESIZED_BASELINE_ASSERTION_ID,
    description: 'Verify deliverables satisfy the Mission objective and existing tests pass with zero regressions.',
    milestoneId: DEFAULT_MILESTONE_ID,
    verifyHint: 'Run relevant tests and inspect net diff against objective.',
    required: true,
    verifier: 'both',
    synthesized: true,
  })

  // 1b. Multi-milestone plan with readonly M1 and worktree M2 binds OBJ-AUTO-01 to M2
  const multiMs = normalizePlanContract({
    milestones: [
      { id: 'M1', title: 'Audit' },
      { id: 'M2', title: 'Apply' },
    ],
    tasks: [
      { id: 'ro1', subject: 'Audit', description: 'Read code', mode: 'readonly', milestone_id: 'M1' },
      { id: 'wt1', subject: 'Patch', description: 'Edit app.js', mode: 'worktree', write_scopes: ['app.js'], milestone_id: 'M2' },
    ],
    deepPlanning: false,
  })
  assert.equal(multiMs.validationContract.length, 1)
  assert.equal(multiMs.validationContract[0].id, 'OBJ-AUTO-01')
  assert.equal(multiMs.validationContract[0].milestoneId, 'M2')
  assert.equal(multiMs.validationContract[0].synthesized, true)

  // 1c. Readonly-only plans stay lightweight with validationContract = []
  const roOnly = normalizePlanContract({
    tasks: [{ id: 'ro1', subject: 'Audit', description: 'Inspect codebase', mode: 'readonly' }],
    deepPlanning: false,
  })
  assert.deepEqual(roOnly.validationContract, [])

  // 1d. Explicit assertions are never duplicated with OBJ-AUTO-01 and do not carry `synthesized`
  const explicit = normalizePlanContract({
    assertions: [{ id: 'A1', description: 'app.js exports answer = 42', verify_hint: 'node -e "..."' }],
    tasks: [{ id: 'wt1', subject: 'Edit', description: 'Update app.js', mode: 'worktree', write_scopes: ['app.js'], assertion_ids: ['A1'] }],
    deepPlanning: false,
  })
  assert.equal(explicit.validationContract.length, 1)
  assert.equal(explicit.validationContract[0].id, 'A1')
  assert.equal(Object.hasOwn(explicit.validationContract[0], 'synthesized'), false)

  // 1e. deepPlanning: true does NOT synthesize OBJ-AUTO-01, and evaluatePlanQuality never lets
  //     a synthesized baseline bypass explicit assertion requirements for deep or multi-worktree plans.
  const deepNoAssert = normalizePlanContract({
    tasks: [{ id: 'wt1', subject: 'Edit', description: 'Update app.js', mode: 'worktree', write_scopes: ['app.js'] }],
    deepPlanning: true,
  })
  assert.deepEqual(deepNoAssert.validationContract, [])

  const synthOnly = [synthesizeBaselineAssertion('M1')]
  const multiWtQuality = evaluatePlanQuality({
    tasks: [
      { id: 'w1', mode: 'worktree', description: 'A'.repeat(100) },
      { id: 'w2', mode: 'worktree', description: 'B'.repeat(100) },
    ],
    validationContract: synthOnly,
    risks: [{ risk: 'Merge risk', mitigation: 'Separate scopes' }],
    deepPlanning: false,
  })
  assert.equal(multiWtQuality.ok, false)
  assert.match(multiWtQuality.issues.join(' '), /assertions/i)

  const deepQuality = evaluatePlanQuality({
    tasks: [{ id: 'w1', mode: 'worktree', description: 'A'.repeat(140) }],
    validationContract: synthOnly,
    designOptions: [
      { title: 'Opt 1', summary: 'One', chosen: true },
      { title: 'Opt 2', summary: 'Two', chosen: false },
    ],
    risks: [{ risk: 'Regression', mitigation: 'Add tests' }],
    deepPlanning: true,
    planningStats: { researchRuns: 1, clarificationsAsked: 1 },
  })
  assert.equal(deepQuality.ok, false)
  assert.match(deepQuality.issues.join(' '), /assertions/i)

  // 1f. End-to-end proposePlan in auto mode keeps single-worktree lightweight and binds OBJ-AUTO-01 into planHash
  const { base, repo, stateDir } = makeGitRepo('mission-adv-synth-')
  const h = makeHarness({ repoDir: repo, stateDir })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'Update answer in app.js', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
    const approved = await h.control.proposePlan(h.agent, {
      title: 'Update answer',
      summary: 'Single worktree edit without explicit assertions',
      tasks: [{ id: 'wt1', subject: 'Edit app', description: 'Set answer = 42 in app.js', mode: 'worktree', write_scopes: ['app.js'] }],
    })
    assert.equal(approved.approved, true)
    const plan = h.control.getPlan(h.agent)
    assert.equal(plan.validationContract.length, 1)
    assert.equal(plan.validationContract[0].id, 'OBJ-AUTO-01')
    assert.equal(plan.validationContract[0].synthesized, true)
    assert.equal(plan.validationContract[0].required, true)
    assert.equal(plan.planHash, computePlanHash(plan))
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. VALIDATOR_OUTPUT_SCHEMA & parseStructuredValidatorResult backward compat
// ---------------------------------------------------------------------------

test('ADR-0007: VALIDATOR_OUTPUT_SCHEMA includes adversarial_checks and parser stays backward-compatible with legacy payloads', () => {
  assert.ok(VALIDATOR_OUTPUT_SCHEMA.properties.adversarial_checks)
  assert.deepEqual(VALIDATOR_OUTPUT_SCHEMA.properties.adversarial_checks, { type: 'array', items: { type: 'string' } })
  assert.ok(VALIDATOR_OUTPUT_SCHEMA.required.includes('adversarial_checks'))
  assert.deepEqual(
    [...VALIDATOR_OUTPUT_SCHEMA.required].sort(),
    Object.keys(VALIDATOR_OUTPUT_SCHEMA.properties).sort(),
  )

  // Payload WITH adversarial_checks
  const withChecks = parseStructuredValidatorResult({
    verdict: 'PASS',
    summary: 'Verified with falsification.',
    blockers: [],
    notes: ['note 1'],
    assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'Ran node --test (10/10 passed) and audited git diff' }],
    adversarial_checks: [
      'Checked git diff for skipped or weakened tests — none found',
      'Probed null/empty input path in app.js:12 — throws clean TypeError',
    ],
    knowledge_notes: ['keep diff small'],
  })
  assert.ok(withChecks)
  assert.deepEqual(withChecks.adversarialChecks, [
    'Checked git diff for skipped or weakened tests — none found',
    'Probed null/empty input path in app.js:12 — throws clean TypeError',
  ])

  // Legacy payload WITHOUT adversarial_checks still parses cleanly
  const legacy = parseStructuredValidatorResult({
    verdict: 'PASS_WITH_NOTES',
    summary: 'Legacy validator response',
    blockers: [],
    notes: ['minor wording note'],
    assertion_results: [{ id: 'A1', status: 'pass', evidence: 'Observed 200 OK from /health' }],
    knowledge_notes: [],
  })
  assert.ok(legacy)
  assert.deepEqual(legacy.adversarialChecks, [])

  // Malformed adversarial_checks fails closed (null)
  assert.equal(parseStructuredValidatorResult({
    verdict: 'PASS',
    summary: 'Bad checks type',
    adversarial_checks: 'not-an-array',
  }), null)
  assert.equal(parseStructuredValidatorResult({
    verdict: 'PASS',
    summary: 'Non-string item',
    adversarial_checks: [123],
  }), null)

  // extractValidatorOutcome propagates adversarialChecks from raw JSON output
  const extracted = extractValidatorOutcome({
    stopReason: 'completed',
    output: [{
      type: 'text',
      text: JSON.stringify({
        verdict: 'PASS',
        summary: 'Raw JSON with checks',
        blockers: [],
        notes: [],
        assertion_results: [],
        adversarial_checks: ['Checked catch blocks in controller.js — none swallowed'],
        knowledge_notes: [],
      }),
    }],
  })
  assert.equal(extracted.verdict, 'PASS')
  assert.deepEqual(extracted.adversarialChecks, ['Checked catch blocks in controller.js — none swallowed'])
})

// ---------------------------------------------------------------------------
// 3. Fail-closed assertion evidence: tautological evidence & fail/blocked under PASS
// ---------------------------------------------------------------------------

test('ADR-0007: fail-closed rejects empty/tautological evidence and downgrades PASS when required assertions fail/blocked', async () => {
  const baseline = synthesizeBaselineAssertion('M1')

  // Direct unit checks on isTautologicalAssertionEvidence
  for (const bad of [
    '',
    '   ',
    'ok',
    'PASS',
    'verified',
    'LGTM',
    'looks good',
    'đạt',
    'OBJ-AUTO-01',
    'OBJ-AUTO-01 pass',
    'Verify deliverables satisfy the Mission objective and existing tests pass with zero regressions.',
    'Verified: Verify deliverables satisfy the Mission objective and existing tests pass with zero regressions - passed',
    'existing tests pass with zero regressions',
  ]) {
    assert.equal(isTautologicalAssertionEvidence(bad, baseline), true, `expected tautological: ${JSON.stringify(bad)}`)
  }

  for (const good of [
    'Ran node --test test/app.test.js (12/12 pass) and inspected git diff on app.js:1-14',
    'Inspected app.js:1 showing answer = 42; no skipped tests in git diff',
    'scrutiny observed concrete evidence for OBJ-AUTO-01',
  ]) {
    assert.equal(isTautologicalAssertionEvidence(good, baseline), false, `expected valid evidence: ${JSON.stringify(good)}`)
  }

  const fakePlan = {
    milestones: [{ id: 'M1', title: 'M1', order: 0, status: 'active' }],
    validationContract: [baseline],
  }
  const tautResult = validateAssertionResults({
    plan: fakePlan,
    milestoneId: 'M1',
    verifier: 'scrutiny',
    results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: baseline.description }],
  })
  assert.equal(tautResult.ok, false)
  assert.match(tautResult.errors.join(' '), /tautological|lặp lại/i)

  // End-to-end runValidator fail-closed tests on 1-worktree plan (auto-synthesizes OBJ-AUTO-01)
  const { base, repo, stateDir, git } = makeGitRepo('mission-adv-fc-')
  const h = makeHarness({
    repoDir: repo,
    stateDir,
    config: { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'dual', maxValidationRounds: 5 },
  })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'Set answer = 42', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
    await h.control.proposePlan(h.agent, {
      title: 'Update answer',
      summary: 'Edit app.js',
      tasks: [{ id: 'wt1', subject: 'Edit app.js', description: 'Set answer = 42', mode: 'worktree', write_scopes: ['app.js'] }],
    })
    const plan = h.control.getPlan(h.agent)
    await h.control.dispatchTasks(h.agent, {})
    const wtPath = plan.worktrees.wt1.worktreeTop
    writeFileSync(join(wtPath, 'app.js'), 'export const answer = 42\n', 'utf8')
    git(wtPath, 'add', 'app.js')
    git(wtPath, 'commit', '-q', '-m', 'set answer 42')
    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Updated app.js' }] })
    })
    await h.control.integrateTasks(h.agent, {})

    // Round 1: Validator claims PASS with tautological evidence ("OK") -> fails closed to RETRY, skips User Testing!
    const dispatchesBeforeR1 = h.dispatchedSpecs.length
    await h.control.runValidator(h.agent, { candidateReport: 'Updated app.js to 42' }, new AbortController().signal)
    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({
        stopReason: 'completed',
        structured: {
          verdict: 'PASS',
          summary: 'Looks good',
          blockers: [],
          notes: [],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'OK' }],
          adversarial_checks: [],
          knowledge_notes: [],
        },
      })
    })
    assert.equal(plan.lastValidation.verdict, 'RETRY')
    assert.equal(plan.userTestingValidation?.skipped, true, 'User Testing must be skipped when Scrutiny fails closed')
    assert.equal(h.dispatchedSpecs.length, dispatchesBeforeR1 + 1)
    assert.match(plan.lastValidation.blockers.join(' '), /tautological|lặp lại/i)

    // Round 2: Validator claims PASS_WITH_NOTES while required OBJ-AUTO-01 is status='fail' -> fails closed to RETRY!
    const dispatchesBeforeR2 = h.dispatchedSpecs.length
    await h.control.runValidator(h.agent, { candidateReport: 'Retry with fail assertion' }, new AbortController().signal)
    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({
        stopReason: 'completed',
        structured: {
          verdict: 'PASS_WITH_NOTES',
          summary: 'Almost done',
          blockers: [],
          notes: ['minor note'],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'fail', evidence: 'node --test exited 1 on app.js:1' }],
          adversarial_checks: ['Ran negative probe on app.js'],
          knowledge_notes: [],
        },
      })
    })
    assert.equal(plan.lastValidation.verdict, 'RETRY')
    assert.equal(plan.userTestingValidation?.skipped, true)
    assert.equal(h.dispatchedSpecs.length, dispatchesBeforeR2 + 1)
    assert.match(plan.lastValidation.blockers.join(' '), /OBJ-AUTO-01.*fail/i)

    // Round 3: Validator claims PASS while required OBJ-AUTO-01 is status='blocked' -> fails closed to RETRY!
    await h.control.runValidator(h.agent, { candidateReport: 'Retry with blocked assertion' }, new AbortController().signal)
    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({
        stopReason: 'completed',
        structured: {
          verdict: 'PASS',
          summary: 'Could not verify',
          blockers: [],
          notes: [],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'blocked', evidence: 'Test runner unavailable in sandbox' }],
          adversarial_checks: ['Checked test harness availability'],
          knowledge_notes: [],
        },
      })
    })
    assert.equal(plan.lastValidation.verdict, 'RETRY')
    assert.match(plan.lastValidation.blockers.join(' '), /OBJ-AUTO-01.*blocked/i)

    // Round 4: Concrete evidence on both Scrutiny and User Testing -> PASS & seals cleanly!
    await h.control.runValidator(h.agent, { candidateReport: 'Verified app.js=42' }, new AbortController().signal)
    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({
        stopReason: 'completed',
        structured: {
          verdict: 'PASS',
          summary: 'Scrutiny verified diff',
          blockers: [],
          notes: [],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'git diff shows app.js:1 updated answer=42 with zero skipped tests' }],
          adversarial_checks: ['Audited git diff for weakened tests or swallowed catch blocks — clean'],
          knowledge_notes: [],
        },
      })
    })
    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({
        stopReason: 'completed',
        structured: {
          verdict: 'PASS',
          summary: 'User testing verified runtime',
          blockers: [],
          notes: [],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'node -e import app.js returned answer=42, exit 0' }],
          adversarial_checks: ['Executed negative probe importing missing export -> undefined as expected'],
          knowledge_notes: [],
        },
      })
    })
    assert.equal(plan.lastValidation.verdict, 'PASS')
    assert.equal(plan.lastValidation.sameModelAsWorker, false)
    assert.equal(plan.lastValidation.adversarialChecks.length, 2)
    const reportPath = join(plan.artifactsDir, 'reports', plan.lastValidation.reportName)
    const reportMd = readFileSync(reportPath, 'utf8')
    assert.match(reportMd, /## Adversarial Checks/)
    assert.match(reportMd, /Audited git diff for weakened tests/)
    assert.match(reportMd, /Executed negative probe/)
    assert.doesNotMatch(reportMd, /Same model as worker/i)
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. Same-model independence warning banner, lastValidation flags & artifact report
// ---------------------------------------------------------------------------

test('ADR-0007: validatorSameAsWorker injects [INDEPENDENCE WARNING — STRICT FALSIFICATION], requires >=2 checks, sets lastValidation flags and report section', async () => {
  const { base, repo, stateDir, git } = makeGitRepo('mission-adv-same-')
  // Configure Validator to use the EXACT same route as Worker!
  const h = makeHarness({
    repoDir: repo,
    stateDir,
    config: { lead: leadRoute, worker: workerRoute, validator: workerRoute, validatorMode: 'dual' },
  })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'Update answer', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
    await h.control.proposePlan(h.agent, {
      title: 'Same-model check',
      summary: 'Update app.js',
      tasks: [{ id: 'wt1', subject: 'Edit app.js', description: 'Set answer = 99', mode: 'worktree', write_scopes: ['app.js'] }],
    })
    const plan = h.control.getPlan(h.agent)
    await h.control.dispatchTasks(h.agent, {})
    const wtPath = plan.worktrees.wt1.worktreeTop
    writeFileSync(join(wtPath, 'app.js'), 'export const answer = 99\n', 'utf8')
    git(wtPath, 'add', 'app.js')
    git(wtPath, 'commit', '-q', '-m', 'set answer 99')
    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done' }] })
    })
    await h.control.integrateTasks(h.agent, {})

    await h.control.runValidator(h.agent, { candidateReport: 'answer=99' }, new AbortController().signal)
    const scrutinySpec = h.dispatchedSpecs.at(-1)
    assert.match(scrutinySpec.prompt, /\[INDEPENDENCE WARNING — STRICT FALSIFICATION\]/)
    assert.match(scrutinySpec.prompt, /Diff Integrity Audit/)
    assert.match(scrutinySpec.prompt, /Contract & Caller Cross-Check/)
    assert.match(scrutinySpec.prompt, /Negative & Edge Path Inspection/)
    assert.match(scrutinySpec.prompt, /Anti-Self-Certification/)
    assert.match(scrutinySpec.prompt, /at least 2/)

    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({
        stopReason: 'completed',
        structured: {
          verdict: 'PASS',
          summary: 'Scrutiny passed under strict falsification',
          blockers: [],
          notes: [],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'git diff verified app.js:1 exports answer = 99' }],
          adversarial_checks: [
            'Diff Integrity: confirmed zero deleted/skipped tests or catch {} blocks',
            'Caller check: grepped all imports of answer across repo',
          ],
          knowledge_notes: [],
        },
      })
    })

    const utSpec = h.dispatchedSpecs.at(-1)
    assert.match(utSpec.prompt, /\[INDEPENDENCE WARNING — STRICT FALSIFICATION\]/)
    assert.match(utSpec.prompt, /negative\/boundary probe/i)
    assert.match(utSpec.prompt, /at least 2/)

    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({
        stopReason: 'completed',
        structured: {
          verdict: 'PASS',
          summary: 'User testing passed under strict falsification',
          blockers: [],
          notes: [],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'Ran node probe on integration worktree: answer === 99' }],
          adversarial_checks: [
            'Caller check: grepped all imports of answer across repo',
            'Boundary probe: verified immutable export assignment throws TypeError',
          ],
          knowledge_notes: [],
        },
      })
    })

    assert.equal(plan.lastValidation.verdict, 'PASS')
    assert.equal(plan.lastValidation.sameModelAsWorker, true)
    // Deduplicated across Scrutiny and User Testing (3 unique checks)
    assert.deepEqual(plan.lastValidation.adversarialChecks, [
      'Diff Integrity: confirmed zero deleted/skipped tests or catch {} blocks',
      'Caller check: grepped all imports of answer across repo',
      'Boundary probe: verified immutable export assignment throws TypeError',
    ])
    const reportMd = readFileSync(join(plan.artifactsDir, 'reports', plan.lastValidation.reportName), 'utf8')
    assert.match(reportMd, /\*\*Same model as worker:\*\* yes \(strict falsification\)/)
    assert.match(reportMd, /## Adversarial Checks/)
    assert.match(reportMd, /Boundary probe: verified immutable export assignment/)
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. Non-Git Scrutiny & User Testing prompts omit mission_git_inspect (ADR-0004)
// ---------------------------------------------------------------------------

test('ADR-0007 + ADR-0004: non-Git Scrutiny and User Testing prompts use Direct File & Test Inspection and never mention git commands/tools', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-adv-nogit-'))
  const plainDir = join(base, 'plain')
  const stateDir = join(base, 'state')
  mkdirSync(plainDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(plainDir, 'notes.md'), '# Notes\nAll details verified.\n', 'utf8')

  const h = makeHarness({
    repoDir: plainDir,
    stateDir,
    config: { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'dual', fsInspectFallback: 'always' },
  })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'Audit non-git workspace', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
    await h.control.proposePlan(h.agent, {
      title: 'Non-git audit',
      summary: 'Readonly audit of notes.md',
      tasks: [{ id: 'ro1', subject: 'Inspect notes', description: 'Verify notes.md content', mode: 'readonly' }],
    })
    const plan = h.control.getPlan(h.agent)
    await h.control.dispatchTasks(h.agent, {})
    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Verified notes.md' }] })
    })

    await h.control.runValidator(h.agent, { candidateReport: 'notes.md verified' }, new AbortController().signal)
    const scrutinySpec = h.dispatchedSpecs.at(-1)
    assert.match(scrutinySpec.prompt, /Direct File & Test Inspection/)
    assert.match(scrutinySpec.prompt, /adversarial_checks/)
    assert.doesNotMatch(scrutinySpec.prompt, /mission_git_inspect/i)
    assert.doesNotMatch(scrutinySpec.prompt, /git diff\/log/i)
    assert.doesNotMatch(scrutinySpec.prompt, /integration worktree/i)
    assert.doesNotMatch(scrutinySpec.prompt, /git status --porcelain/i)

    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({
        stopReason: 'completed',
        structured: {
          verdict: 'PASS',
          summary: 'Direct file audit passed',
          blockers: [],
          notes: [],
          assertion_results: [],
          adversarial_checks: ['Read notes.md directly via mission_fs_inspect'],
          knowledge_notes: [],
        },
      })
    })

    const utSpec = h.dispatchedSpecs.at(-1)
    assert.match(utSpec.prompt, /notes\[\]/)
    assert.match(utSpec.prompt, /adversarial_checks/)
    assert.doesNotMatch(utSpec.prompt, /mission_git_inspect/i)
    assert.doesNotMatch(utSpec.prompt, /git diff\/log/i)
    assert.doesNotMatch(utSpec.prompt, /integration worktree/i)
    assert.doesNotMatch(utSpec.prompt, /git status --porcelain/i)

    // Standalone buildValidatorPrompt non-Git check with validatorSameAsWorker=true
    const directPrompt = buildValidatorPrompt(plan, {
      inlineReport: 'Summary',
      integration: null,
      isGitReady: false,
      fsInspectActive: true,
      validatorSameAsWorker: true,
    }, [])
    assert.match(directPrompt, /\[INDEPENDENCE WARNING — STRICT FALSIFICATION\]/)
    assert.doesNotMatch(directPrompt, /mission_git_inspect/i)
    assert.doesNotMatch(directPrompt, /git diff\/log/i)
    assert.doesNotMatch(directPrompt, /integration worktree/i)
    assert.doesNotMatch(directPrompt, /git status --porcelain/i)
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6. Global-only opt-in stallAutoAbortMs validation (models.js + workspace-config.js)
// ---------------------------------------------------------------------------

test('ADR-0007: stallAutoAbortMs validates bounds in models.js and stays strictly global-only', async () => {
  assert.equal(DEFAULT_STALL_AUTO_ABORT_MS, 0)
  assert.equal(Config.dict.stallAutoAbortMs.meta.volatile, true)
  assert.equal(Config({}).stallAutoAbortMs.get(), 0)
  assert.equal(inspectConfig({}).stallAutoAbortMs, 0)
  assert.equal(normalizeConfig({}).stallAutoAbortMs, 0)

  for (const valid of [0, 60_000, 300_000, 7_200_000]) {
    assert.equal(normalizeConfig(Config({ stallAutoAbortMs: valid })).stallAutoAbortMs, valid)
    assert.equal(inspectConfig({ stallAutoAbortMs: valid }).stallAutoAbortMs, valid)
  }

  for (const bad of [-1, 1, 59_999, 7_200_001, 60_000.5, '60000', NaN, Infinity]) {
    assert.throws(() => Config({ stallAutoAbortMs: bad }))
    assert.throws(() => inspectConfig({ stallAutoAbortMs: bad }), /stallAutoAbortMs/)
    assert.throws(() => normalizeConfig({ stallAutoAbortMs: bad }), /stallAutoAbortMs/)
  }
  assert.throws(() => normalizeConfig({ stallAutoAbortMs: null }), /stallAutoAbortMs/)

  // Propagated through validateLiveConfig
  const agent = { options: {}, session: { requestHeader: () => ({ config: leadRoute }) } }
  const ctx = {
    get: name => (name === 'llm' ? { resolveCallConfig: async route => route } : undefined),
  }
  const live = await validateLiveConfig(ctx, Config({ stallAutoAbortMs: 240_000 }), agent)
  assert.equal(live.stallAutoAbortMs, 240_000)

  // Strictly global-only (NEVER in ALLOWED_WORKSPACE_OVERRIDE_KEYS)
  assert.equal(ALLOWED_WORKSPACE_OVERRIDE_KEYS.includes('stallAutoAbortMs'), false)
  assert.throws(() => validateWorkspaceOverrides({ stallAutoAbortMs: 240_000 }), /not allowed/)

  // Artifacts writeValidationReport renders sameModelAsWorker & Adversarial Checks cleanly
  const stateDir = mkdtempSync(join(tmpdir(), 'mission-adv-art-'))
  try {
    const artifacts = createMissionArtifacts({ stateDir, sessionId: 's-adv-art' })
    const name = artifacts.writeValidationReport({
      round: 2,
      attempt: 3,
      milestoneId: 'M1',
      verdict: 'PASS',
      summary: 'All adversarial checks passed.',
      adversarialChecks: ['Checked skipped tests', 'Tested error path'],
      sameModelAsWorker: true,
      kinds: ['scrutiny', 'user_testing'],
    })
    assert.equal(name, 'validator-r2-a3.md')
    const content = readFileSync(join(artifacts.reportsDir, name), 'utf8')
    assert.match(content, /\*\*Same model as worker:\*\* yes \(strict falsification\)/)
    assert.match(content, /## Adversarial Checks/)
    assert.match(content, /- Checked skipped tests/)
    assert.match(content, /- Tested error path/)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('ADR-0007: validator job.onTimeout accepts override metadata for stall auto-abort and /mission rescue', async () => {
  const { base, repo, stateDir, git } = makeGitRepo('mission-adv-ontimeout-')
  const h = makeHarness({
    repoDir: repo,
    stateDir,
    config: { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'single', maxValidationRounds: 3 },
  })
  try {
    await h.control.handler({ agent: h.agent, rawInput: 'Test validator override', attachments: [], signal: new AbortController().signal, commandId: 'c1' })
    await h.control.proposePlan(h.agent, {
      title: 'Validator override check',
      summary: 'Single readonly task',
      tasks: [{ id: 'ro1', subject: 'Inspect', description: 'Inspect app.js', mode: 'readonly' }],
    })
    const plan = h.control.getPlan(h.agent)
    await h.control.dispatchTasks(h.agent, {})
    await settleJobs(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done' }] })
    })

    // 1. Stall override replaces default timeout wording and records stopReason='stalled' in history
    await h.control.runValidator(h.agent, { candidateReport: 'Ready 1' }, new AbortController().signal)
    const valJob1 = [...plan.jobs].find(j => j.role === 'validator')
    assert.ok(valJob1 && typeof valJob1.onTimeout === 'function')
    valJob1.onTimeout({
      stopReason: 'stalled',
      summaryText: 'Stall Watchdog aborted scrutiny (idle_no_stream)',
      blocker: 'scrutiny stalled (idle_no_stream)',
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(plan.lastValidation.verdict, 'ERROR')
    assert.equal(plan.lastValidation.summary, 'Stall Watchdog aborted scrutiny (idle_no_stream)')
    assert.doesNotMatch(plan.lastValidation.summary, /vượt quá giới hạn thời gian/)
    assert.deepEqual(plan.lastValidation.blockers, ['scrutiny stalled (idle_no_stream)'])
    assert.equal(plan.validationHistory.at(-1)?.stopReason, 'stalled')

    // 2. Omitting override preserves default timeout wording
    await h.control.runValidator(h.agent, { candidateReport: 'Ready 2' }, new AbortController().signal)
    const valJob2 = [...plan.jobs].find(j => j.role === 'validator')
    assert.ok(valJob2)
    valJob2.onTimeout()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(plan.lastValidation.verdict, 'ERROR')
    assert.match(plan.lastValidation.summary, /vượt quá giới hạn thời gian/)
    assert.deepEqual(plan.lastValidation.blockers, ['scrutiny timeout'])
    assert.equal(plan.validationHistory.at(-1)?.stopReason, 'timeout')
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})
