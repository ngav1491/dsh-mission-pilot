import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { createController } = await import('../index.js')
const { checkUserTestingTool, checkReadonlyTool } = await import('../guard.js')
const { inspectUserTestingMutations, restoreUserTestingWorktree } = await import('../integration.js')
const {
  VALIDATOR_OUTPUT_SCHEMA,
  combineValidatorResults,
  extractValidatorOutcome,
  parseStructuredValidatorResult,
  resolveValidatorRoutes,
  selectValidatorKinds,
} = await import('../validation.js')

const leadRoute = { provider: 'p', model: 'lead' }
const workerRoute = { provider: 'p', model: 'worker' }
const validatorRoute = { provider: 'p', model: 'judge' }
const scrutinyRoute = { provider: 'p', model: 'scout' }
const userTestingRoute = { provider: 'q', model: 'ux' }

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' } })
}

async function setup({ config = {}, stateDir = null } = {}) {
  const dispatchedSpecs = []
  const pending = new Map()
  const agent = {
    id: 'dual-session',
    session: { id: 'dual-session', requestHeader: () => ({ config: leadRoute }) },
    model: { current: () => leadRoute, select: () => {} },
    followup: () => {},
  }
  const services = {
    agents: { get: id => (id === agent.session.id ? agent : undefined) },
    subagents: { rootOf: target => (target === agent ? agent : undefined), interrupt: () => {} },
    workingDirectory: { get: () => config.__cwd ?? process.cwd() },
    llm: { resolveCallConfig: async route => ({ ...route }), listModels: async () => [] },
    agentTeams: { isEnabled: () => true, setEnabled: async () => {} },
    sessionProjections: { stateOf: () => [] },
    userQuestions: { ask: async () => ({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] }) },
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
    ...config,
  }, { dispatch, stateDir, wakeBatchMs: 0 })
  control.markGuardInstalled()
  return { agent, control, dispatchedSpecs, pending }
}

async function settle(plan, resolver) {
  const jobs = [...plan.jobs]
  const settled = jobs.map(job => job.settled).filter(Boolean)
  resolver(jobs)
  await Promise.all(settled)
}

async function startAndPlan(h, { tasks, milestones, assertions }, objective = 'Dual validation') {
  const started = await h.control.handler({ agent: h.agent, rawInput: objective, signal: new AbortController().signal })
  assert.equal(started.kind, 'success')
  const approved = await h.control.proposePlan(h.agent, {
    title: 'Dual mission',
    summary: 'Plan summary',
    tasks,
    milestones,
    assertions,
  }, { signal: new AbortController().signal, concludeTurn: () => {} })
  assert.equal(approved.approved, true)
  return h.control.getPlan(h.agent)
}

function passing(kind, assertionIds, extra = {}) {
  return {
    stopReason: 'completed',
    structured: {
      verdict: 'PASS',
      summary: `${kind} passed`,
      blockers: [],
      notes: [],
      assertion_results: assertionIds.map(id => ({ id, status: 'pass', evidence: `${kind} observed concrete evidence for ${id}` })),
      knowledge_notes: [`${kind} learned something durable`],
    },
    ...extra,
  }
}

test('resolveValidatorRoutes inherits the single validator route and honours overrides', () => {
  const inherited = resolveValidatorRoutes({ validator: validatorRoute, validatorMode: 'dual' })
  assert.deepEqual(inherited.scrutiny, validatorRoute)
  assert.deepEqual(inherited.userTesting, validatorRoute)
  const overridden = resolveValidatorRoutes({
    validator: validatorRoute,
    validatorMode: 'dual',
    scrutinyValidator: scrutinyRoute,
    userTestingValidator: userTestingRoute,
  })
  assert.deepEqual(overridden.scrutiny, scrutinyRoute)
  assert.deepEqual(overridden.userTesting, userTestingRoute)
  assert.deepEqual(selectValidatorKinds('dual', 'both').kinds, ['scrutiny', 'user_testing'])
  assert.deepEqual(selectValidatorKinds('dual', 'user_testing').kinds, ['user_testing'])
  assert.deepEqual(selectValidatorKinds('single', 'both').kinds, ['scrutiny'])
})

test('structured validator output keeps assertion results and knowledge notes without breaking legacy verdicts', () => {
  const parsed = parseStructuredValidatorResult({
    verdict: 'PASS',
    summary: 'ok',
    assertion_results: [{ id: 'A1', status: 'pass', evidence: 'shown' }],
    knowledge_notes: ['note'],
  })
  assert.equal(parsed.assertionResults.length, 1)
  assert.deepEqual(parsed.knowledgeNotes, ['note'])
  const legacy = parseStructuredValidatorResult({ verdict: 'RETRY', summary: 'no evidence' })
  assert.deepEqual(legacy.assertionResults, [])
  assert.deepEqual(legacy.knowledgeNotes, [])
  assert.equal(combineValidatorResults({
    mode: 'dual',
    kinds: ['scrutiny', 'user_testing'],
    results: {
      scrutiny: { verdict: 'PASS' },
      user_testing: { verdict: 'PASS_WITH_NOTES' },
    },
  }).verdict, 'PASS_WITH_NOTES')
})

test('User Testing guard blocks edits, allows safe shell only inside an isolated worktree, and denies destructive git', () => {
  const integrationWorktree = '/tmp/integration-worktree'
  const allowedRoots = [integrationWorktree]

  for (const tool of ['write', 'edit', 'apply_patch', 'str_replace_editor', 'subagent', 'create_goal']) {
    const denied = checkUserTestingTool(tool, {}, { allowedRoots, integrationWorktree })
    assert.ok(denied, `${tool} must be denied`)
  }
  assert.equal(checkUserTestingTool('bash', { command: 'npm test' }, { allowedRoots, integrationWorktree }), undefined)
  assert.equal(checkUserTestingTool('bash', { command: 'node scripts/check.js' }, { allowedRoots, integrationWorktree }), undefined)
  for (const command of [
    'git commit -am x',
    'git push origin main',
    'git reset --hard HEAD',
    'git checkout .',
    'rm -rf /',
    'echo hacked > src/app.js',
    'sed -i s/a/b/ src/app.js',
  ]) {
    const denied = checkUserTestingTool('bash', { command }, { allowedRoots, integrationWorktree })
    assert.ok(denied, `${command} must be denied`)
  }
  // No integration worktree -> strict read-only fallback (shell denied).
  const readonlyDenied = checkUserTestingTool('bash', { command: 'npm test' }, { allowedRoots, integrationWorktree: null })
  assert.ok(readonlyDenied)
  assert.equal(checkReadonlyTool('read', { file_path: join(integrationWorktree, 'plan.md') }, { allowedRoots }), undefined)
})

test('User Testing host verification detects tracked mutations and restores a clean checkout', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-ut-'))
  try {
    const repo = join(base, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-q')
    writeFileSync(join(repo, 'tracked.txt'), 'original\n', 'utf8')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    const head = git(repo, 'rev-parse', 'HEAD').trim()
    writeFileSync(join(repo, 'tracked.txt'), 'mutated by validator\n', 'utf8')
    writeFileSync(join(repo, 'cache.tmp'), 'untracked\n', 'utf8')

    const checked = await inspectUserTestingMutations(repo)
    assert.equal(checked.ok, false)
    assert.deepEqual(checked.trackedMutations.map(item => item.file), ['tracked.txt'])
    const restored = await restoreUserTestingWorktree(repo, head)
    assert.equal(restored.ok, true, JSON.stringify(restored))
    assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'original\n')
    const after = await inspectUserTestingMutations(repo)
    assert.equal(after.ok, true)
    assert.equal(existsSync(join(repo, 'cache.tmp')), false, 'untracked output is cleaned by host restore')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('dual mode runs Scrutiny then User Testing, gates the milestone on both, and records assertion evidence + knowledge', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mission-dual-'))
  try {
    const h = await setup({
      stateDir,
      config: {
        validatorMode: 'dual',
        scrutinyValidator: scrutinyRoute,
        userTestingValidator: userTestingRoute,
      },
    })
    const plan = await startAndPlan(h, {
      milestones: [
        { id: 'M1', title: 'Core', description: 'first' },
        { id: 'M2', title: 'Polish', description: 'second' },
      ],
      assertions: [
        { id: 'A1', description: 'Core behavior', milestone_id: 'M1', verifier: 'both', required: true },
        { id: 'A2', description: 'Polish behavior', milestone_id: 'M2', verifier: 'both', required: true },
      ],
      tasks: [
        { id: 't1', subject: 'Core task', description: 'Do core', mode: 'readonly', milestone_id: 'M1', assertion_ids: ['A1'] },
        { id: 't2', subject: 'Polish task', description: 'Do polish', mode: 'readonly', milestone_id: 'M2', assertion_ids: ['A2'] },
      ],
    })

    // Milestone gate: only M1 is dispatchable first.
    const first = await h.control.dispatchTasks(h.agent, {})
    assert.deepEqual(first.started.map(item => item.task_id), ['t1'])
    await settle(plan, jobs => {
      for (const job of jobs) h.pending.get(job.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
    })

    const validation = await h.control.runValidator(h.agent, { candidateReport: 'candidate' }, new AbortController().signal)
    assert.deepEqual(validation.validator_kinds, ['scrutiny', 'user_testing'])
    assert.equal(h.dispatchedSpecs.at(-1).route.model, 'scout')
    await settle(plan, jobs => {
      h.pending.get(jobs[0].name).resolve(passing('scrutiny', ['A1']))
    })
    assert.equal(plan.milestoneValidations.M1.scrutiny.verdict, 'PASS')
    assert.notEqual(plan.milestoneValidations.M1.status, 'validated', 'Scrutiny alone must not validate a dual milestone')
    assert.equal(plan.validatedCycle, -1)

    // User Testing runs second with its own override route.
    assert.equal(h.dispatchedSpecs.at(-1).route.model, 'ux')
    assert.equal(plan.jobs.size, 1)
    await settle(plan, jobs => {
      h.pending.get(jobs[0].name).resolve(passing('user_testing', ['A1']))
    })
    assert.equal(plan.milestoneValidations.M1.status, 'validated')
    assert.equal(plan.scrutinyValidation.verdict, 'PASS')
    assert.equal(plan.userTestingValidation.verdict, 'PASS')
    assert.equal(plan.attemptsRun, 1)
    assert.equal(plan.roundsUsed, 1)
    assert.equal(plan.lastValidation.verdict, 'PASS')
    assert.equal(plan.validatedHeadSha, plan.lastValidation.validatedHeadSha)

    // Both validators wrote durable knowledge into the mission directory.
    const knowledge = readFileSync(join(plan.artifactsDir, 'knowledge.md'), 'utf8')
    assert.match(knowledge, /scrutiny learned something durable/)
    assert.match(knowledge, /user_testing learned something durable/)
    const contract = readFileSync(join(plan.artifactsDir, 'validation-contract.md'), 'utf8')
    assert.match(contract, /A1/)
    assert.match(contract, /concrete evidence/)

    // M2 unlocks only after M1 was validated, and must pass both validators too.
    const second = await h.control.dispatchTasks(h.agent, {})
    assert.deepEqual(second.started.map(item => item.task_id), ['t2'])
    await settle(plan, jobs => {
      for (const job of jobs) h.pending.get(job.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
    })
    await h.control.runValidator(h.agent, { candidateReport: 'candidate 2' }, new AbortController().signal)
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve(passing('scrutiny', ['A2'])))
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve(passing('user_testing', ['A2'])))
    assert.equal(plan.milestoneValidations.M2.status, 'validated')

    const sealed = await h.control.completeMission(h.agent, { summary: 'done' })
    assert.equal(sealed.status, 'completed')
    assert.equal(plan.phase, 'completed')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('fail-closed assertion evidence downgrades Scrutiny and skips User Testing to save tokens', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mission-dual-fail-'))
  try {
    const h = await setup({
      stateDir,
      config: { validatorMode: 'dual', scrutinyValidator: scrutinyRoute, userTestingValidator: userTestingRoute },
    })
    const plan = await startAndPlan(h, {
      milestones: [{ id: 'M1', title: 'Core' }],
      assertions: [{ id: 'A1', description: 'Core behavior', milestone_id: 'M1', verifier: 'both', required: true }],
      tasks: [{ id: 't1', subject: 'Core', description: 'D', mode: 'readonly', milestone_id: 'M1', assertion_ids: ['A1'] }],
    })
    await h.control.dispatchTasks(h.agent, {})
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }))

    const validationCount = h.dispatchedSpecs.filter(spec => spec.role === 'validator').length
    await h.control.runValidator(h.agent, { candidateReport: 'candidate' }, new AbortController().signal)
    await settle(plan, jobs => {
      h.pending.get(jobs[0].name).resolve({
        stopReason: 'completed',
        structured: { verdict: 'PASS', summary: 'claims pass', assertion_results: [] },
      })
    })
    assert.equal(h.dispatchedSpecs.filter(spec => spec.role === 'validator').length, validationCount + 1, 'User Testing is skipped after failed Scrutiny')
    assert.equal(plan.lastValidation.verdict, 'RETRY')
    assert.equal(plan.userTestingValidation.skipped, true)
    assert.match(plan.lastValidation.blockers.join(' '), /A1/)
    assert.notEqual(plan.milestoneValidations.M1.status, 'validated')
    assert.equal(plan.attemptsRun, 1)
    assert.equal(plan.roundsUsed, 1)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('single validator mode remains backward compatible and seals after one PASS', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mission-single-'))
  try {
    const h = await setup({ stateDir, config: { validatorMode: 'single' } })
    const plan = await startAndPlan(h, {
      tasks: [{ id: 't1', subject: 'Only', description: 'D', mode: 'readonly' }],
    })
    await h.control.dispatchTasks(h.agent, {})
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }))
    const validation = await h.control.runValidator(h.agent, { candidateReport: 'candidate' }, new AbortController().signal)
    assert.deepEqual(validation.validator_kinds, ['scrutiny'])
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'MISSION_VERDICT: PASS' }] }))
    assert.equal(plan.lastValidation.verdict, 'PASS')
    assert.equal(plan.milestoneValidations.M1.status, 'validated')
    const sealed = await h.control.completeMission(h.agent, { summary: 'done' })
    assert.equal(sealed.status, 'completed')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('mission_add_fix_tasks appends a targeted fix inside the failing milestone and forces re-validation', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mission-fix-'))
  try {
    const h = await setup({
      stateDir,
      config: { validatorMode: 'dual', scrutinyValidator: scrutinyRoute, userTestingValidator: userTestingRoute },
    })
    const plan = await startAndPlan(h, {
      milestones: [{ id: 'M1', title: 'Core' }],
      assertions: [{ id: 'A1', description: 'Core behavior', milestone_id: 'M1', verifier: 'both', required: true }],
      tasks: [{ id: 't1', subject: 'Core', description: 'D', mode: 'readonly', milestone_id: 'M1', assertion_ids: ['A1'] }],
    })
    await h.control.dispatchTasks(h.agent, {})
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }))
    await h.control.runValidator(h.agent, { candidateReport: 'candidate' }, new AbortController().signal)
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve(passing('scrutiny', [])))
    // Scrutiny claimed PASS but omitted the required assertion -> fail-closed RETRY, user testing skipped.
    assert.equal(plan.lastValidation.verdict, 'RETRY')
    const hashBefore = plan.planHash
    const versionBefore = plan.planVersion

    const fixed = await h.control.addFixTasks(h.agent, {
      tasks: [{
        id: 'fix-a1',
        subject: 'Fix A1',
        description: 'Repair the failed assertion',
        assertion_ids: ['A1'],
        mode: 'readonly',
      }],
    })
    assert.deepEqual(fixed.added.map(item => item.task_id), ['fix-a1'])
    assert.deepEqual(fixed.ready_task_ids, ['fix-a1'])
    assert.equal(plan.tasks.find(task => task.id === 'fix-a1').origin, 'fix')
    assert.equal(plan.milestoneValidations.M1, undefined)
    assert.equal(plan.validatedCycle, -1)
    assert.notEqual(plan.planHash, hashBefore)
    assert.equal(plan.planVersion, versionBefore + 1)

    const dispatched = await h.control.dispatchTasks(h.agent, {})
    assert.deepEqual(dispatched.started.map(item => item.task_id), ['fix-a1'])
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('dual ERROR consumes one attempt but no verdict round and never loops forever', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mission-dual-error-'))
  try {
    const h = await setup({
      stateDir,
      config: { validatorMode: 'dual', scrutinyValidator: scrutinyRoute, userTestingValidator: userTestingRoute },
    })
    const plan = await startAndPlan(h, {
      tasks: [{ id: 't1', subject: 'Only', description: 'D', mode: 'readonly' }],
    })
    await h.control.dispatchTasks(h.agent, {})
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }))
    await h.control.runValidator(h.agent, { candidateReport: 'candidate' }, new AbortController().signal)
    await settle(plan, jobs => h.pending.get(jobs[0].name).resolve({ stopReason: 'error', output: [{ type: 'text', text: 'boom' }] }))
    assert.equal(plan.lastValidation.verdict, 'ERROR')
    assert.equal(plan.attemptsRun, 1)
    assert.equal(plan.roundsUsed, 0)
    assert.equal(plan.validatingStarting, false)
    assert.equal(plan.phase, 'executing')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('C2: VALIDATOR_OUTPUT_SCHEMA requires all 6 properties and extractValidatorOutcome parses raw/fenced JSON from output[].text', () => {
  assert.deepEqual(
    [...VALIDATOR_OUTPUT_SCHEMA.required].sort(),
    Object.keys(VALIDATOR_OUTPUT_SCHEMA.properties).sort(),
  )
  assert.equal(VALIDATOR_OUTPUT_SCHEMA.additionalProperties, false)

  // Raw JSON in output[].text when res.structured is absent
  const rawPayload = {
    verdict: 'PASS_WITH_NOTES',
    summary: 'Raw JSON verified',
    blockers: [],
    notes: ['minor note'],
    assertion_results: [{ id: 'A1', status: 'pass', evidence: 'observed raw output' }],
    knowledge_notes: ['durable tip'],
  }
  const rawOutcome = extractValidatorOutcome({
    stopReason: 'completed',
    output: [{ type: 'text', text: JSON.stringify(rawPayload) }],
  })
  assert.equal(rawOutcome.verdict, 'PASS_WITH_NOTES')
  assert.deepEqual(rawOutcome.assertionResults, [{ id: 'A1', status: 'pass', evidence: 'observed raw output' }])
  assert.deepEqual(rawOutcome.notes, ['minor note'])
  assert.deepEqual(rawOutcome.knowledgeNotes, ['durable tip'])

  // Fenced ```json in output[].text when res.structured is absent
  const fencedPayload = {
    verdict: 'RETRY',
    summary: 'Fenced JSON failed',
    blockers: ['assertion A1 failed'],
    notes: ['recheck'],
    assertion_results: [{ id: 'A1', status: 'fail', evidence: 'status 500' }],
    knowledge_notes: ['avoid X'],
  }
  const fencedOutcome = extractValidatorOutcome({
    stopReason: 'completed',
    output: [{ type: 'text', text: `Verification report:\n\`\`\`json\n${JSON.stringify(fencedPayload, null, 2)}\n\`\`\`` }],
  })
  assert.equal(fencedOutcome.verdict, 'RETRY')
  assert.deepEqual(fencedOutcome.blockers, ['assertion A1 failed'])
  assert.deepEqual(fencedOutcome.notes, ['recheck'])
  assert.deepEqual(fencedOutcome.assertionResults, [{ id: 'A1', status: 'fail', evidence: 'status 500' }])
  assert.deepEqual(fencedOutcome.knowledgeNotes, ['avoid X'])

  // Non-completed stopReason still fails closed to ERROR even with valid JSON
  const errOutcome = extractValidatorOutcome({
    stopReason: 'max-tokens',
    output: [{ type: 'text', text: JSON.stringify(rawPayload) }],
  })
  assert.equal(errOutcome.verdict, 'ERROR')

  // Plain-text MISSION_VERDICT fallback still works when no valid structured JSON exists
  const textOutcome = extractValidatorOutcome({
    stopReason: 'completed',
    output: [{ type: 'text', text: 'All checks good\nMISSION_VERDICT: PASS' }],
  })
  assert.equal(textOutcome.verdict, 'PASS')
})
