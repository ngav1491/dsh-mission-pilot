import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { createController } = await import('../controller.js')
const {
  APPROVE_LABEL,
  MAX_WARM_RETRY_CONTEXT_CHARS,
  REVIEW_QUESTION_ID,
  SCOPE_EXPANSION_CONFIRM_LABEL,
  SCOPE_EXPANSION_QUESTION_ID,
  buildWorkerPrompt,
  formatWarmRetryContext,
} = await import('../plan-review.js')
const { buildMissionWireView } = await import('../projection.js')
const { missionProjectionDefinition } = await import('../index.js')
const { ensureIntegrationWorktree, mergeTaskBranch, checkTaskScopeDiff } = await import('../integration.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }
const validatorRoute = { provider: 'p', model: 'validator-1' }

function makeGitRepo(prefix = 'mission-warm-retry-') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
  writeFileSync(join(repoDir, 'src', 'b.js'), 'export const b = 2\n', 'utf8')
  writeFileSync(join(repoDir, 'src', 'outside.js'), 'export const outside = 0\n', 'utf8')
  const git = (cwd, ...args) => execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    encoding: 'utf8',
  })
  git(repoDir, 'init', '-q')
  git(repoDir, 'add', '.')
  git(repoDir, 'commit', '-qm', 'init')
  return { base, repoDir, stateDir, git }
}

function createHarness({ repoDir, stateDir, config = {}, askHandler = null, onDispatch = null }) {
  const followups = []
  const dispatchedSpecs = []
  const pendingActivations = new Map()
  const leadAgent = {
    id: 'sess-warm-retry-e2e',
    session: {
      id: 'sess-warm-retry-e2e',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: leadRoute }),
      appendPluginRecord() {},
    },
    model: { current: () => leadRoute, select: () => {} },
    followup: msg => followups.push(msg),
    options: leadRoute,
  }
  const services = {
    agents: { get: id => (id === leadAgent.session.id ? leadAgent : undefined) },
    subagents: {
      rootOf: a => (a === leadAgent ? leadAgent : undefined),
      interrupt: () => {},
    },
    workingDirectory: { get: () => repoDir },
    llm: {
      resolveCallConfig: async route => ({ ...route }),
      listModels: async () => [],
    },
    agentTeams: {
      isEnabled: () => true,
      setEnabled: async () => {},
      listTasks: () => [],
      createTask: async (_a, req) => ({ id: `team-${req.subject}`, revision: 1, ...req }),
      updateTask: async () => {},
      getTask: () => ({ revision: 1 }),
    },
    userQuestions: {
      ask: async req => {
        if (typeof askHandler === 'function') return askHandler(req)
        const qId = req?.questions?.[0]?.id
        if (qId === SCOPE_EXPANSION_QUESTION_ID) {
          return { answers: [{ id: SCOPE_EXPANSION_QUESTION_ID, selected: [SCOPE_EXPANSION_CONFIRM_LABEL] }] }
        }
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    },
  }
  const ctx = {
    get: key => services[key],
    logger: { warn() {} },
    on: () => () => {},
  }
  const control = createController(ctx, {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    maxPlanCriticRounds: 0,
    ...config,
  }, {
    stateDir,
    wakeBatchMs: 0,
    dispatch: async (_ctx, _inv, spec) => {
      dispatchedSpecs.push(spec)
      if (typeof onDispatch === 'function') {
        const overridden = await onDispatch(spec)
        if (overridden !== undefined) return overridden
      }
      let resolveResult
      let rejectResult
      const result = new Promise((resolve, reject) => {
        resolveResult = resolve
        rejectResult = reject
      })
      pendingActivations.set(spec.childId, { spec, resolve: resolveResult, reject: rejectResult })
      return {
        childId: spec.childId,
        name: spec.name,
        result,
        dispose: async () => {},
      }
    },
  })
  control.markGuardInstalled()
  return { control, leadAgent, followups, dispatchedSpecs, pendingActivations }
}

// ---------------------------------------------------------------------------
// 1. Unit tests: formatWarmRetryContext & buildWorkerPrompt bounds, warnings & escalation policy
// ---------------------------------------------------------------------------

test('formatWarmRetryContext & buildWorkerPrompt enforce <= 8 KB warm cap, <= 64 KB total cap, OUT_OF_SCOPE/CONFLICT warnings, and escalation guidance', () => {
  const hugeDiff = ' src/a.js | 100 +++++\n'.repeat(2_000)
  const hugeReport = `PRIOR_REPORT_HEAD ${'R'.repeat(20_000)} PRIOR_REPORT_TAIL_SHOULD_BE_CLIPPED`
  const hugeBlockers = Array.from({ length: 40 }, (_, i) => `Blocker #${i}: ${'B'.repeat(200)}`)
  const manyDirty = Array.from({ length: 60 }, (_, i) => `M src/file-${i}.js`)

  const warmText = formatWarmRetryContext({
    reusedWorktree: true,
    branch: 'mission/abc/t1',
    head: 'deadbeef1234',
    baseHead: '000011112222',
    commits: ['deadbeef feat: partial work', 'cafebabe fix: helper'],
    dirtyFiles: manyDirty,
    diffStat: hugeDiff,
    priorReportName: 'worker-t1-a1.md',
    priorReportExcerpt: hugeReport,
    validationBlockers: hugeBlockers,
    failedAssertions: [{ id: 'A1', status: 'failed', evidence: 'export mismatch' }],
    scopeViolationPaths: ['src/outside.js', 'README.md'],
    conflictFiles: ['src/shared.js'],
    priorBlockInfo: {
      reasonCode: 'needs_scope',
      summary: 'Needed src/extra.js',
      requestedWriteScopes: ['src/extra.js'],
      partialProgress: 'Finished src/a.js',
    },
    expandedWriteScopes: ['src/extra.js'],
  })

  assert.ok(warmText.length > 0)
  assert.ok(
    warmText.length <= MAX_WARM_RETRY_CONTEXT_CHARS,
    `warmText length ${warmText.length} must stay <= ${MAX_WARM_RETRY_CONTEXT_CHARS}`,
  )
  assert.match(warmText, /WARM RETRY CONTEXT/i)
  assert.match(warmText, /OUT_OF_SCOPE/i)
  assert.match(warmText, /src\/outside\.js/)
  assert.match(warmText, /CONFLICT/i)
  assert.match(warmText, /src\/shared\.js/)
  assert.match(warmText, /src\/extra\.js/)
  assert.match(warmText, /needs_scope/)
  assert.match(warmText, /deadbeef feat: partial work/)
  assert.match(warmText, /src\/file-0\.js/)
  assert.ok(!warmText.includes('src/file-45.js'), 'dirtyFiles must be capped to <= 30 entries')
  assert.ok(!warmText.includes('PRIOR_REPORT_TAIL_SHOULD_BE_CLIPPED'), 'oversized priorReportExcerpt must be clipped')

  const plan = {
    title: 'Big Warm Retry Test',
    objective: 'Verify prompt clipping and escalation instructions.',
    milestones: [{ id: 'M1', title: 'Core' }],
    assertions: [{ id: 'A1', description: 'Exports work', verifyHint: 'node -e "1"', status: 'failed' }],
    tasks: [],
  }
  const hugeWorktreeTask = {
    id: 't1',
    subject: 'Implement core module',
    description: 'D'.repeat(80_000),
    mode: 'worktree',
    milestoneId: 'M1',
    writeScopes: ['src/a.js'],
    assertionIds: ['A1'],
  }
  const wtPrompt = buildWorkerPrompt(
    plan,
    hugeWorktreeTask,
    { branch: 'mission/abc/t1', cwd: '/tmp/wt' },
    'Retry with warm context.',
    {
      retryContext: {
        reusedWorktree: true,
        branch: 'mission/abc/t1',
        commits: ['deadbeef wip'],
        dirtyFiles: ['M src/a.js'],
        diffStat: hugeDiff,
        priorReportName: 'worker-t1-a1.md',
        priorReportExcerpt: hugeReport,
        validationBlockers: hugeBlockers,
        failedAssertions: [{ id: 'A1', status: 'failed', evidence: 'mismatch' }],
        scopeViolationPaths: ['src/outside.js'],
      },
    },
  )
  assert.ok(wtPrompt.length <= 64_000, `buildWorkerPrompt length ${wtPrompt.length} must stay <= 64000`)
  assert.match(wtPrompt, /WARM RETRY CONTEXT/i)
  assert.match(wtPrompt, /send_message/i, 'send_message prohibition must remain in worker prompt')
  assert.match(wtPrompt, /mission_worker_escalate/, 'worker prompt must teach mission_worker_escalate')
  assert.match(wtPrompt, /reason_code/)

  const roPrompt = buildWorkerPrompt(
    plan,
    {
      id: 't-ro',
      subject: 'Audit exports',
      description: 'Read src/a.js and verify contract.',
      mode: 'readonly',
      milestoneId: 'M1',
      assertionIds: ['A1'],
    },
    null,
    '',
    {},
  )
  assert.match(roPrompt, /mission_worker_escalate/, 'readonly worker prompt must also teach mission_worker_escalate')
  assert.match(roPrompt, /send_message/i)
})

// ---------------------------------------------------------------------------
// 2. E2E Warm Retry: fresh childId + delivery:'caller' on reused worktree,
//    automatic bounded hydration (gitSummary, diff --stat, prior report excerpt,
//    lastValidation.blockers, failed assertions, OUT_OF_SCOPE warning),
//    reusedWorktree:true in runHistory, zero ADR-0001 validationBudget consumption
// ---------------------------------------------------------------------------

test('E2E Warm Retry hydrates bounded git/report/validation/scope context onto fresh childId with delivery:caller and zero validationBudget cost', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-warm-e2e-')
  try {
    const h = createHarness({ repoDir, stateDir })
    try {
      const started = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Refactor src/a.js cleanly',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(started.kind, 'success')

      const approved = await h.control.proposePlan(h.leadAgent, {
        title: 'Refactor src/a.js',
        summary: 'Update src/a.js within write_scopes.',
        risks: [{ risk: 'Accidental out-of-scope edit', mitigation: 'Check git status before commit' }],
        assertions: [
          { id: 'A1', description: 'src/a.js exports a = 42', verify_hint: 'node -e "import(\'./src/a.js\')"', verifier: 'both' },
        ],
        tasks: [
          {
            id: 't1',
            subject: 'Update src/a.js export',
            description: 'Change export a in src/a.js to 42 and keep src/outside.js untouched.',
            mode: 'worktree',
            write_scopes: ['src/a.js'],
            assertion_ids: ['A1'],
          },
        ],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      assert.equal(approved.approved, true)
      const plan = h.control.getPlan(h.leadAgent)
      const t1 = plan.tasks.find(t => t.id === 't1')

      // Attempt 1: cold start
      const disp1 = await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      assert.deepEqual(disp1.started.map(s => s.task_id), ['t1'])
      const spec1 = h.dispatchedSpecs[0]
      assert.equal(spec1.delivery, 'caller')
      assert.ok(!spec1.prompt.includes('WARM RETRY CONTEXT'), 'first cold attempt must not inject warm retry context')

      const job1 = [...plan.jobs][0]
      const wtPath = job1.worktreeTop
      assert.ok(wtPath && existsSync(wtPath))

      // Worker commits BOTH src/a.js and src/outside.js (causing OUT_OF_SCOPE) + leaves dirty edit
      writeFileSync(join(wtPath, 'src', 'a.js'), 'export const a = 10\n', 'utf8')
      writeFileSync(join(wtPath, 'src', 'outside.js'), 'export const outside = 999\n', 'utf8')
      git(wtPath, 'add', 'src/a.js', 'src/outside.js')
      git(wtPath, 'commit', '-qm', 'wip: touched a and outside')
      writeFileSync(join(wtPath, 'src', 'a.js'), 'export const a = 21 // dirty wip\n', 'utf8')

      const longReport = `REPORT_ATTEMPT_1_MARKER: drafted a=10 and accidentally modified outside.js.\n${'X'.repeat(3_000)}\nMIDDLE_MARKER_ELIDED\n${'Y'.repeat(3_000)}\nREPORT_ATTEMPT_1_TAIL`
      h.pendingActivations.get(job1.childId).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: longReport }],
      })
      await job1.settled

      assert.equal(t1.status, 'completed')
      assert.equal(t1.integrationStatus, 'out_of_scope')
      assert.deepEqual(t1.scopeViolation?.violatingPaths, ['src/outside.js'])
      assert.equal(t1.runHistory.length, 1)
      assert.equal(t1.runHistory[0].reusedWorktree, false)

      // Simulate Validator RETRY with blockers & failed assertion A1
      plan.lastValidation = {
        verdict: 'RETRY',
        summary: 'Assertion A1 failed and src/outside.js violated write_scopes.',
        blockers: ['Set export a = 42 in src/a.js', 'Revert changes to src/outside.js'],
        assertionResults: [
          { id: 'A1', status: 'fail', evidence: 'Observed a=10 instead of 42' },
        ],
        notes: [],
        cycle: plan.validationCycle,
        round: 1,
        attempt: 1,
        at: Date.now(),
      }
      plan.roundsUsed = 1
      plan.attemptsRun = 1
      plan.validationBudget = { scope: 'per_milestone', byMilestone: { M1: { attempts: 1, maxAttempts: 3 } } }
      const budgetSnapshotBefore = JSON.stringify(plan.validationBudget)

      // Attempt 2: Artifact-Hydrated Warm Fresh Spawn (reset_worktree: false, default inherit_retry_context: true)
      const disp2 = await h.control.dispatchTasks(h.leadAgent, {
        taskIds: ['t1'],
        retryNotes: 'Fix A1 and revert src/outside.js cleanly.',
      }, new AbortController().signal)
      assert.deepEqual(disp2.started.map(s => s.task_id), ['t1'])
      const spec2 = h.dispatchedSpecs[1]
      assert.notEqual(spec2.childId, spec1.childId, 'Warm Retry must spawn a fresh childId (never DUPLICATE_CHILD)')
      assert.equal(spec2.delivery, 'caller', 'Warm Retry must preserve delivery: caller')
      assert.equal(spec2.worktreeTop, spec1.worktreeTop, 'Warm Retry must reuse the existing task worktree')
      assert.ok(readFileSync(join(wtPath, 'src', 'a.js'), 'utf8').includes('dirty wip'), 'reused worktree dirty WIP preserved on disk')

      // Verify automatic warm hydration contents & caps
      assert.match(spec2.prompt, /WARM RETRY CONTEXT/i)
      assert.match(spec2.prompt, /wip: touched a and outside/, 'commits must be hydrated')
      assert.match(spec2.prompt, /src\/a\.js/, 'dirty files & diff --stat must be hydrated')
      assert.match(spec2.prompt, /OUT_OF_SCOPE/i, 'prior scopeViolation must inject OUT_OF_SCOPE warning')
      assert.match(spec2.prompt, /src\/outside\.js/, 'violating path must be surfaced in OUT_OF_SCOPE warning')
      assert.match(spec2.prompt, /REPORT_ATTEMPT_1_MARKER/, 'prior worker report head must be hydrated')
      assert.match(spec2.prompt, /REPORT_ATTEMPT_1_TAIL/, 'prior worker report tail must be hydrated')
      assert.ok(!spec2.prompt.includes('MIDDLE_MARKER_ELIDED'), 'oversized prior worker report middle must be elided within <= 2500 char cap')
      assert.match(spec2.prompt, /Set export a = 42 in src\/a\.js/, 'lastValidation.blockers must be hydrated')
      assert.match(spec2.prompt, /A1/, 'failed assertion ID must be hydrated')
      assert.ok(spec2.prompt.length <= 64_000)

      // Complete attempt 2 cleanly — first verify live activeJobs[] projects reusedWorktree:true
      const liveAttempt2 = h.control.getLiveActivity(h.leadAgent.session.id)
      assert.equal(liveAttempt2.activeJobs.length, 1)
      assert.equal(liveAttempt2.activeJobs[0].reusedWorktree, true, 'live-activity activeJobs[] must expose reusedWorktree:true during Warm Retry')
      const wireAttempt2 = buildMissionWireView(plan, { maxWorkers: 2, maxValidationRounds: 3 })
      assert.equal(wireAttempt2.activeJobs.length, 1)
      assert.equal(wireAttempt2.activeJobs[0].reusedWorktree, true, 'projection activeJobs[] must expose reusedWorktree:true during Warm Retry')

      const job2 = [...plan.jobs][0]
      writeFileSync(join(wtPath, 'src', 'a.js'), 'export const a = 42\n', 'utf8')
      writeFileSync(join(wtPath, 'src', 'outside.js'), 'export const outside = 0\n', 'utf8')
      git(wtPath, 'add', 'src/a.js', 'src/outside.js')
      git(wtPath, 'commit', '-qm', 'fix: export a=42 and restore outside.js')
      h.pendingActivations.get(job2.childId).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Updated a=42 and restored outside.js.' }],
      })
      await job2.settled

      assert.equal(t1.status, 'completed')
      assert.equal(t1.runHistory.length, 2)
      assert.equal(t1.runHistory[1].reusedWorktree, true)
      const wireAfterAttempt2 = buildMissionWireView(plan, { maxWorkers: 2, maxValidationRounds: 3 })
      assert.equal(wireAfterAttempt2.recentJobs.at(-1)?.reusedWorktree, true, 'projection recentJobs[] must preserve reusedWorktree:true')

      // ADR-0001 invariant: Warm Retry consumes ZERO validationBudget
      assert.equal(JSON.stringify(plan.validationBudget), budgetSnapshotBefore, 'Warm Retry must never mutate validationBudget')
      assert.equal(plan.roundsUsed, 1)
      assert.equal(plan.attemptsRun, 1)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. E2E inherit_retry_context:false vs reset_worktree:true
// ---------------------------------------------------------------------------

test('E2E Warm Retry respects inherit_retry_context:false (reuses worktree without warm section) and reset_worktree:true (clean reset)', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-warm-flags-')
  try {
    const h = createHarness({ repoDir, stateDir })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Update src/a.js with retry flags',
        attachments: [],
        signal: new AbortController().signal,
      })
      await h.control.proposePlan(h.leadAgent, {
        title: 'Retry flag checks',
        summary: 'Check inherit_retry_context and reset_worktree flags.',
        risks: [{ risk: 'Stale state', mitigation: 'Allow explicit opt-out or reset' }],
        assertions: [{ id: 'A1', description: 'a updated', verify_hint: 'node -e "1"', verifier: 'both' }],
        tasks: [
          {
            id: 't1',
            subject: 'Update a',
            description: 'Modify src/a.js safely and commit.',
            mode: 'worktree',
            write_scopes: ['src/a.js'],
            assertion_ids: ['A1'],
          },
        ],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      const plan = h.control.getPlan(h.leadAgent)
      const t1 = plan.tasks.find(t => t.id === 't1')

      // Attempt 1
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const job1 = [...plan.jobs][0]
      const wtPath = job1.worktreeTop
      writeFileSync(join(wtPath, 'src', 'a.js'), 'export const a = 7\n', 'utf8')
      git(wtPath, 'add', 'src/a.js')
      git(wtPath, 'commit', '-qm', 'wip: a=7')
      writeFileSync(join(wtPath, 'src', 'a.js'), 'export const a = 8 // keep me\n', 'utf8')
      h.pendingActivations.get(job1.childId).resolve({ stopReason: 'error', error: { message: 'failed run 1' } })
      await job1.settled
      assert.equal(t1.status, 'failed')

      // Attempt 2: inheritRetryContext: false -> reuses worktree, suppresses WARM RETRY CONTEXT
      await h.control.dispatchTasks(h.leadAgent, {
        taskIds: ['t1'],
        inheritRetryContext: false,
      }, new AbortController().signal)
      const spec2 = h.dispatchedSpecs[1]
      assert.ok(!spec2.prompt.includes('WARM RETRY CONTEXT'), 'inheritRetryContext:false must suppress warm context')
      assert.ok(readFileSync(join(wtPath, 'src', 'a.js'), 'utf8').includes('keep me'), 'worktree remains reused')
      const job2 = [...plan.jobs][0]
      h.pendingActivations.get(job2.childId).resolve({ stopReason: 'error', error: { message: 'failed run 2' } })
      await job2.settled
      assert.equal(t1.runHistory.at(-1)?.reusedWorktree, true)

      // Attempt 3: resetWorktree: true -> cleans worktree, suppresses WARM RETRY CONTEXT, records reusedWorktree: false
      await h.control.dispatchTasks(h.leadAgent, {
        taskIds: ['t1'],
        resetWorktree: true,
      }, new AbortController().signal)
      const spec3 = h.dispatchedSpecs[2]
      assert.ok(!spec3.prompt.includes('WARM RETRY CONTEXT'), 'resetWorktree:true must suppress warm context')
      assert.equal(readFileSync(join(wtPath, 'src', 'a.js'), 'utf8'), 'export const a = 1\n', 'resetWorktree:true must reset files to baseHead')
      const job3 = [...plan.jobs][0]
      h.pendingActivations.get(job3.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'clean' }] })
      await job3.settled
      assert.equal(t1.runHistory.at(-1)?.reusedWorktree, false)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. E2E blocked projection, completeMission gate, integrateTaskSet superseding
//    zero-commit blocked task, readyTasksOf unlock, and renderPromptContext
// ---------------------------------------------------------------------------

test('E2E blocked task projects cleanly, blocks completeMission, renders in prompt context, and unblocks dependents + integration when superseded', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-blocked-sup-')
  try {
    const h = createHarness({ repoDir, stateDir })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Update a and b, then audit a',
        attachments: [],
        signal: new AbortController().signal,
      })
      await h.control.proposePlan(h.leadAgent, {
        title: 'Blocked supersede flow',
        summary: 'Verify blocked projection, seal gate, and superseding.',
        risks: [{ risk: 'Blocked task stalls completion', mitigation: 'Supersede with fix task or expand scope' }],
        assertions: [{ id: 'A1', description: 'a and b updated', verify_hint: 'node -e "1"', verifier: 'both' }],
        tasks: [
          {
            id: 't1',
            subject: 'Update src/a.js',
            description: 'Update exported constant a in src/a.js while preserving module contract for downstream consumers and verifying with node import check.',
            mode: 'worktree',
            write_scopes: ['src/a.js'],
            assertion_ids: ['A1'],
          },
          {
            id: 't2',
            subject: 'Update src/b.js',
            description: 'Update exported constant b in src/b.js independently without touching src/a.js and verify clean export via node.',
            mode: 'worktree',
            write_scopes: ['src/b.js'],
            assertion_ids: ['A1'],
          },
          {
            id: 't3',
            subject: 'Audit t1 output',
            description: 'Readonly verification depending on t1.',
            mode: 'readonly',
            blocked_by: ['t1'],
            assertion_ids: ['A1'],
          },
        ],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      const plan = h.control.getPlan(h.leadAgent)

      // Dispatch t1 -> worker escalates with 0 commits (needs_scope)
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const job1 = [...plan.jobs][0]
      const childStub = { id: job1.childId, name: job1.name, session: { id: job1.childId } }
      assert.equal(
        h.control.recordChildEscalation(childStub, {
          reasonCode: 'needs_scope',
          summary: 'Need src/extra.js alongside src/a.js',
          requestedWriteScopes: ['src/extra.js'],
          partialProgress: 'Analyzed exports, zero commits yet',
        }).ok,
        true,
      )
      h.pendingActivations.get(job1.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Escalated' }] })
      await job1.settled

      const t1 = plan.tasks.find(t => t.id === 't1')
      assert.equal(t1.status, 'blocked')
      assert.equal(t1.gitSummary?.commits?.length ?? 0, 0)

      // Projection + parseMissionProjectionView round-trip
      const wireBlocked = buildMissionWireView(plan, { maxWorkers: 2, maxValidationRounds: 3 })
      const parsedBlocked = missionProjectionDefinition.wire.viewSchema.parse(wireBlocked)
      assert.equal(parsedBlocked.blockedTasksCount, 1)
      const projT1 = parsedBlocked.tasks.find(t => t.id === 't1')
      assert.equal(projT1.status, 'blocked')
      assert.equal(projT1.blockInfo?.reasonCode, 'needs_scope')
      assert.deepEqual(projT1.blockInfo?.requestedWriteScopes, ['src/extra.js'])
      assert.deepEqual(projT1.scopeExpansions, [])
      assert.equal(projT1.runHistory[0]?.reusedWorktree, false)

      // renderPromptContext surfaces blocked task AND RETRY Warm Retry reminder
      plan.lastValidation = {
        verdict: 'RETRY',
        summary: 'Needs fix',
        blockers: ['Fix export'],
        notes: [],
        cycle: plan.validationCycle,
        round: 1,
        attempt: 1,
        at: Date.now(),
      }
      const promptCtx = h.control.renderPromptContext(h.leadAgent)
      assert.match(promptCtx, /blocked/i)
      assert.match(promptCtx, /needs_scope/)
      assert.match(promptCtx, /src\/extra\.js/)
      assert.match(promptCtx, /mission_dispatch/)
      assert.match(promptCtx, /mission_add_fix_tasks/)

      // expand_write_scopes rejects targeting non-blocked task t2
      await assert.rejects(
        () => h.control.dispatchTasks(h.leadAgent, { taskIds: ['t2'], expandWriteScopes: ['src/extra.js'] }, new AbortController().signal),
        /blocked/i,
      )

      // completeMission refuses to seal while unresolved blocked task t1 exists
      await assert.rejects(
        () => h.control.completeMission(h.leadAgent, { finalSummary: 'Trying to seal with blocked task' }),
        /blocked|chưa hoàn thành|t1/i,
      )

      // Supersede zero-commit blocked task t1 via addFixTasks({ supersedes_task_ids: ['t1'] })
      const added = await h.control.addFixTasks(h.leadAgent, {
        tasks: [
          {
            id: 't1-fix',
            subject: 'Replacement for blocked t1',
            description: 'Update src/a.js and src/extra.js in one scoped task.',
            mode: 'worktree',
            write_scopes: ['src/a.js', 'src/extra.js'],
            supersedes_task_ids: ['t1'],
            assertion_ids: ['A1'],
          },
        ],
      })
      assert.ok(added.added_task_ids?.includes('t1-fix') || plan.tasks.some(t => t.id === 't1-fix'))
      assert.equal(t1.supersededBy, 't1-fix')

      // Complete t1-fix with a real commit
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1-fix'] }, new AbortController().signal)
      const jobFix = [...plan.jobs][0]
      writeFileSync(join(jobFix.worktreeTop, 'src', 'a.js'), 'export const a = 100\n', 'utf8')
      writeFileSync(join(jobFix.worktreeTop, 'src', 'extra.js'), 'export const extra = 1\n', 'utf8')
      git(jobFix.worktreeTop, 'add', 'src/a.js', 'src/extra.js')
      git(jobFix.worktreeTop, 'commit', '-qm', 'feat: t1-fix completes a and extra')
      h.pendingActivations.get(jobFix.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done t1-fix' }] })
      await jobFix.settled

      // integrateTasks cleanly marks zero-commit blocked t1 as superseded & integrates t1-fix
      const integrated = await h.control.integrateTasks(h.leadAgent, {})
      assert.equal(t1.integrationStatus, 'superseded')
      assert.ok(integrated.integrated.some(e => e.taskId === 't1-fix') || integrated.alreadyIntegrated.some(e => e.taskId === 't1-fix'))

      // Dependent t3 (`blocked_by: ['t1']`) is now dispatchable because t1 is resolved via t1-fix!
      const dispT3 = await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t3'] }, new AbortController().signal)
      assert.deepEqual(dispT3.started.map(s => s.task_id), ['t3'])
      const jobT3 = [...plan.jobs][0]
      h.pendingActivations.get(jobT3.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Audit OK' }] })
      await jobT3.settled

      // Wire view now reports blockedTasksCount === 0 (superseded blocked task is resolved)
      const wireAfter = buildMissionWireView(plan, { maxWorkers: 2, maxValidationRounds: 3 })
      const parsedAfter = missionProjectionDefinition.wire.viewSchema.parse(wireAfter)
      assert.equal(parsedAfter.blockedTasksCount, 0)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. E2E expand_write_scopes updates planHash, invalidates milestone validation,
//    hydrates expandedWriteScopes + priorBlockInfo into Warm Retry prompt, and
//    projects cleanly through parseMissionProjectionView
// ---------------------------------------------------------------------------

test('E2E expand_write_scopes updates planHash, invalidates milestone validation, hydrates expanded scopes in warm prompt, and validates in projection', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-expand-scope-')
  try {
    const h = createHarness({ repoDir, stateDir })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Update src/a.js and expand scope cleanly on escalation',
        attachments: [],
        signal: new AbortController().signal,
      })
      await h.control.proposePlan(h.leadAgent, {
        title: 'Expand scope warm retry',
        summary: 'Verify planHash update, milestone validation invalidation, and projection.',
        risks: [{ risk: 'Hidden shared file', mitigation: 'Escalate with needs_scope' }],
        assertions: [{ id: 'A1', description: 'a and extra updated', verify_hint: 'node -e "1"', verifier: 'both' }],
        tasks: [
          {
            id: 't1',
            subject: 'Update src/a.js',
            description: 'Update src/a.js and escalate if extra file is required.',
            mode: 'worktree',
            write_scopes: ['src/a.js'],
            assertion_ids: ['A1'],
          },
        ],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      const plan = h.control.getPlan(h.leadAgent)
      const t1 = plan.tasks.find(t => t.id === 't1')

      // Attempt 1 escalates with needs_scope
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const job1 = [...plan.jobs][0]
      writeFileSync(join(job1.worktreeTop, 'src', 'a.js'), 'export const a = 5\n', 'utf8')
      git(job1.worktreeTop, 'add', 'src/a.js')
      git(job1.worktreeTop, 'commit', '-qm', 'wip: a=5')
      const childStub = { id: job1.childId, name: job1.name, session: { id: job1.childId } }
      h.control.recordChildEscalation(childStub, {
        reasonCode: 'needs_scope',
        summary: 'Need src/extra.js to export constant.',
        requestedWriteScopes: ['src/extra.js'],
        partialProgress: 'Committed a=5',
      })
      h.pendingActivations.get(job1.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Escalated' }] })
      await job1.settled
      assert.equal(t1.status, 'blocked')

      const planHashBefore = plan.planHash
      plan.milestoneValidations = { M1: { verdict: 'PASS', at: Date.now(), cycle: plan.validationCycle } }
      plan.validatedCycle = plan.validationCycle

      // Attempt 2 with expandWriteScopes
      await h.control.dispatchTasks(h.leadAgent, {
        taskIds: ['t1'],
        expandWriteScopes: ['src/extra.js'],
        retryNotes: 'Scope expanded to include src/extra.js.',
      }, new AbortController().signal)

      assert.notEqual(plan.planHash, planHashBefore, 'expand_write_scopes must recompute planHash')
      assert.equal(plan.milestoneValidations.M1, undefined, 'expand_write_scopes must invalidate milestone validation')
      assert.equal(plan.validatedCycle, -1, 'expand_write_scopes must reset validatedCycle')
      assert.equal(t1.scopeExpansions.length, 1)
      assert.deepEqual(t1.scopeExpansions[0].addedScopes, ['src/extra.js'])

      const spec2 = h.dispatchedSpecs[1]
      assert.match(spec2.prompt, /WARM RETRY CONTEXT/i)
      assert.match(spec2.prompt, /src\/extra\.js/)
      assert.match(spec2.prompt, /needs_scope/)
      assert.match(spec2.prompt, /wip: a=5/)

      const job2 = [...plan.jobs][0]
      h.pendingActivations.get(job2.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done' }] })
      await job2.settled

      const wire = buildMissionWireView(plan, { maxWorkers: 2, maxValidationRounds: 3 })
      const parsed = missionProjectionDefinition.wire.viewSchema.parse(wire)
      const pt1 = parsed.tasks.find(t => t.id === 't1')
      assert.equal(pt1.scopeExpansions.length, 1)
      assert.deepEqual(pt1.scopeExpansions[0].addedScopes, ['src/extra.js'])
      assert.equal(pt1.runHistory.at(-1)?.reusedWorktree, true)
      assert.equal(parsed.blockedTasksCount, 0)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6. E2E regression: blocked -> supersedes_task_ids -> replacement completed
//    passes mission_validate milestone gate AND completeMission escalation seal
// ---------------------------------------------------------------------------

test('E2E regression: superseded blocked task passes validateMission gate and completeMission budget-escalation seal invariant', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-validate-sup-')
  try {
    let escalationCardAsked = false
    const h = createHarness({
      repoDir,
      stateDir,
      config: { maxValidationRounds: 1 },
      askHandler: async req => {
        const qId = req?.questions?.[0]?.id
        if (qId === 'mission-validation-escalation') {
          escalationCardAsked = true
          return {
            answers: [{ id: 'mission-validation-escalation', selected: ['Chấp nhận & Đóng Mission (kèm cảnh báo)'] }],
          }
        }
        if (qId === SCOPE_EXPANSION_QUESTION_ID) {
          return { answers: [{ id: SCOPE_EXPANSION_QUESTION_ID, selected: [SCOPE_EXPANSION_CONFIRM_LABEL] }] }
        }
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    })
    try {
      const started = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Update src/a.js and verify validation + seal after superseding blocked task',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(started.kind, 'success')
      await h.control.proposePlan(h.leadAgent, {
        title: 'Superseded blocked validation regression',
        summary: 'Ensure validateMission and completeMission resolve superseded blocked tasks cleanly.',
        risks: [{ risk: 'Blocked task wedges validate/seal', mitigation: 'Use isTaskResolved everywhere' }],
        assertions: [
          { id: 'A1', description: 'src/a.js exports updated value', verify_hint: 'node -e "1"', verifier: 'both' },
        ],
        tasks: [
          {
            id: 't1',
            subject: 'Update src/a.js',
            description: 'Update export a in src/a.js and escalate if extra file is required.',
            mode: 'worktree',
            write_scopes: ['src/a.js'],
            assertion_ids: ['A1'],
          },
        ],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      const plan = h.control.getPlan(h.leadAgent)
      const t1 = plan.tasks.find(t => t.id === 't1')

      // Attempt 1 escalates to blocked
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const job1 = [...plan.jobs][0]
      const childStub = { id: job1.childId, name: job1.name, session: { id: job1.childId } }
      assert.equal(
        h.control.recordChildEscalation(childStub, {
          reasonCode: 'needs_scope',
          summary: 'Need src/extra.js alongside src/a.js',
          requestedWriteScopes: ['src/extra.js'],
        }).ok,
        true,
      )
      h.pendingActivations.get(job1.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Escalated' }] })
      await job1.settled
      assert.equal(t1.status, 'blocked')

      // Supersede t1 with t1-fix and complete + integrate t1-fix
      await h.control.addFixTasks(h.leadAgent, {
        tasks: [
          {
            id: 't1-fix',
            subject: 'Replacement fix for blocked t1',
            description: 'Update src/a.js and src/extra.js together cleanly and verify exports.',
            mode: 'worktree',
            write_scopes: ['src/a.js', 'src/extra.js'],
            supersedes_task_ids: ['t1'],
            assertion_ids: ['A1'],
          },
        ],
      })
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1-fix'] }, new AbortController().signal)
      const jobFix = [...plan.jobs][0]
      writeFileSync(join(jobFix.worktreeTop, 'src', 'a.js'), 'export const a = 77\n', 'utf8')
      writeFileSync(join(jobFix.worktreeTop, 'src', 'extra.js'), 'export const extra = 7\n', 'utf8')
      git(jobFix.worktreeTop, 'add', 'src/a.js', 'src/extra.js')
      git(jobFix.worktreeTop, 'commit', '-qm', 'feat: t1-fix updates a and extra')
      h.pendingActivations.get(jobFix.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done t1-fix' }] })
      await jobFix.settled

      await h.control.integrateTasks(h.leadAgent, {})
      assert.equal(t1.integrationStatus, 'superseded')

      // runValidator MUST pass milestone task-completion gate (no "còn 1 task chưa hoàn tất (t1:blocked)")
      const valStarted = await h.control.runValidator(
        h.leadAgent,
        { candidateReport: 'Superseded t1 via t1-fix; all code integrated cleanly.' },
        new AbortController().signal,
      )
      assert.ok(valStarted.validator_name || valStarted.status, 'validateMission must launch Validator')
      const valJob = [...plan.jobs].find(j => j.role === 'validator')
      assert.ok(valJob, 'validator job must be active')

      // Resolve validator with RETRY to exhaust maxValidationRounds=1
      h.pendingActivations.get(valJob.childId).resolve({
        stopReason: 'completed',
        output: [{
          type: 'text',
          text: JSON.stringify({
            verdict: 'RETRY',
            summary: 'Need minor test coverage follow-up.',
            blockers: ['Add extra assertion coverage'],
            notes: [],
            assertion_results: [{ id: 'A1', status: 'fail', evidence: 'Missing unit test' }],
          }),
        }],
      })
      await valJob.settled

      // completeMission opens budget-escalation card and accepts SEAL_WITH_WARNING_LABEL
      // WITHOUT falsely tripping tasksInvariantBroken on superseded blocked t1!
      const sealed = await h.control.completeMission(
        h.leadAgent,
        { finalSummary: 'Sealing with warning after superseded blocked task.' },
        new AbortController().signal,
      )
      assert.equal(escalationCardAsked, true, 'completeMission must open budget-escalation card')
      assert.equal(sealed.status, 'completed')
      assert.equal(sealed.validator_verdict, 'PASSED_WITH_WARNING')
      assert.equal(plan.phase, 'completed')
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 7. E2E regression: expand_write_scopes rollback on spawn failure
// ---------------------------------------------------------------------------

test('E2E regression: expand_write_scopes rolls back memory, milestone receipt, validated flags, and disk artifacts on spawn failure', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-expand-rollback-')
  try {
    let failNextDispatch = false
    const h = createHarness({
      repoDir,
      stateDir,
      onDispatch: async () => {
        if (failNextDispatch) {
          failNextDispatch = false
          throw new Error('simulated spawn failure')
        }
        return undefined
      },
    })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Verify expand_write_scopes atomic rollback on spawn error',
        attachments: [],
        signal: new AbortController().signal,
      })
      await h.control.proposePlan(h.leadAgent, {
        title: 'Expand scope rollback test',
        summary: 'Ensure failed spawn after expand_write_scopes leaves zero memory/disk drift.',
        risks: [{ risk: 'Partial mutation on dispatch error', mitigation: 'Defer persist/sync until after job.start + gate check' }],
        assertions: [{ id: 'A1', description: 'a updated', verify_hint: 'node -e "1"', verifier: 'both' }],
        tasks: [
          {
            id: 't1',
            subject: 'Update src/a.js',
            description: 'Update src/a.js and escalate if extra file is needed.',
            mode: 'worktree',
            write_scopes: ['src/a.js'],
            assertion_ids: ['A1'],
          },
        ],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      const plan = h.control.getPlan(h.leadAgent)
      const t1 = plan.tasks.find(t => t.id === 't1')

      // Attempt 1 escalates to blocked (needs_scope)
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const job1 = [...plan.jobs][0]
      writeFileSync(join(job1.worktreeTop, 'src', 'a.js'), 'export const a = 9\n', 'utf8')
      git(job1.worktreeTop, 'add', 'src/a.js')
      git(job1.worktreeTop, 'commit', '-qm', 'wip: a=9')
      const childStub = { id: job1.childId, name: job1.name, session: { id: job1.childId } }
      h.control.recordChildEscalation(childStub, {
        reasonCode: 'needs_scope',
        summary: 'Need src/extra.js',
        requestedWriteScopes: ['src/extra.js'],
      })
      h.pendingActivations.get(job1.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Escalated' }] })
      await job1.settled
      assert.equal(t1.status, 'blocked')

      // Seed milestone validation receipt & validated flags before attempting expand_write_scopes
      const receiptBefore = { verdict: 'PASS', at: Date.now(), cycle: plan.validationCycle, headSha: 'abc1234', planHash: plan.planHash }
      plan.milestoneValidations = { M1: structuredClone(receiptBefore) }
      plan.validatedCycle = plan.validationCycle
      plan.validatedPlanHash = plan.planHash
      const planHashBefore = plan.planHash
      const validatedCycleBefore = plan.validatedCycle
      const validatedPlanHashBefore = plan.validatedPlanHash

      const planMdPath = join(plan.artifactsDir, 'plan.md')
      const stateFilePath = join(stateDir, `${h.leadAgent.session.id}.json`)

      // Fail spawn during expand_write_scopes dispatch
      failNextDispatch = true
      await assert.rejects(
        () => h.control.dispatchTasks(h.leadAgent, {
          taskIds: ['t1'],
          expandWriteScopes: ['src/extra.js'],
          retryNotes: 'Expand to src/extra.js',
        }, new AbortController().signal),
        /simulated spawn failure/,
      )

      // Memory invariants 100% restored
      assert.deepEqual(t1.writeScopes, ['src/a.js'])
      assert.deepEqual(t1.scopeExpansions, [])
      assert.equal(t1.status, 'blocked')
      assert.equal(t1.blockInfo?.reasonCode, 'needs_scope')
      assert.equal(plan.planHash, planHashBefore)
      assert.equal(plan.validatedCycle, validatedCycleBefore)
      assert.equal(plan.validatedPlanHash, validatedPlanHashBefore)
      assert.deepEqual(plan.milestoneValidations?.M1, receiptBefore)

      // Disk artifacts MUST NOT contain stale expanded scope on write_scopes
      if (existsSync(planMdPath)) {
        assert.ok(!readFileSync(planMdPath, 'utf8').includes('src/extra.js'), 'plan.md must not leak rolled-back expanded write_scopes')
      }
      if (existsSync(stateFilePath)) {
        const persisted = JSON.parse(readFileSync(stateFilePath, 'utf8'))
        const persistedT1 = persisted?.tasks?.find(t => t.id === 't1')
        if (persistedT1) {
          assert.deepEqual(persistedT1.writeScopes, ['src/a.js'], 'persisted snapshot must not leak rolled-back expanded write_scopes')
          assert.deepEqual(persistedT1.scopeExpansions ?? [], [])
        }
      }
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('E2E ADR-0014: 3-dot merge-base scope attribution excludes integrated sibling commits when task merges integrationHead, and empty noChanges rejects without integration prompt', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-warm-3dot-')
  try {
    const h = createHarness({ repoDir, stateDir })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Test 3-dot merge-base after integration merge and empty noChanges rejection',
        attachments: [],
        signal: new AbortController().signal,
      })
      await h.control.proposePlan(h.leadAgent, {
        title: 'Warm merge-base and noChanges gate',
        summary: 'Verify 3-dot scope attribution and empty worktree rejection.',
        risks: [{ risk: 'Sibling commits trigger false out_of_scope', mitigation: 'Evaluate checkTaskScopeDiff against merge-base(integrationHead, taskHead)' }],
        assertions: [{ id: 'A1', description: 't0 and t1 converge cleanly', verify_hint: 'node -e "1"', verifier: 'both' }],
        tasks: [
          {
            id: 't0',
            subject: 'Sibling task',
            description: 'Modify src/b.js export constant b to 200 inside isolated worktree, commit cleanly, and verify via node --check src/b.js before integration.',
            mode: 'worktree',
            write_scopes: ['src/b.js'],
            assertion_ids: ['A1'],
          },
          {
            id: 't1',
            subject: 'Main task',
            description: 'Merge upstream integration changes and update src/a.js export constant a to 42 inside write_scopes without violating sibling edits; check node --check src/a.js.',
            mode: 'worktree',
            write_scopes: ['src/a.js'],
            assertion_ids: ['A1'],
          },
          {
            id: 't2',
            subject: 'Empty vs exempted check',
            description: 'Verify src/outside.js contract compliance; only emit empty or substantive no-change summary when checking worker empty_no_changes enforcement via node --check.',
            mode: 'worktree',
            write_scopes: ['src/outside.js'],
            assertion_ids: ['A1'],
          },
        ],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      const plan = h.control.getPlan(h.leadAgent)
      const wtRoot = join(base, 'int-wts')
      const intInfo = await ensureIntegrationWorktree(repoDir, {
        worktreeRoot: wtRoot,
        sessionId: h.leadAgent.session.id,
        missionId: plan.id,
      })
      plan.integration = { ...intInfo }

      // Dispatch t0 and t1 from initial HEAD.
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t0', 't1'] }, new AbortController().signal)
      const job0 = [...plan.jobs].find(j => j.taskId === 't0')
      const job1 = [...plan.jobs].find(j => j.taskId === 't1')

      // t0 commits src/b.js and merges onto integration branch!
      writeFileSync(join(job0.worktreeTop, 'src', 'b.js'), 'export const b = 200\n', 'utf8')
      git(job0.worktreeTop, 'add', 'src/b.js')
      git(job0.worktreeTop, 'commit', '-qm', 'feat(t0): update b.js')
      h.pendingActivations.get(job0.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Updated src/b.js' }] })
      await job0.settled
      const t0 = plan.tasks.find(t => t.id === 't0')
      assert.equal(t0.status, 'completed')
      const mergeRes = await mergeTaskBranch({
        repoRoot: repoDir,
        integrationWorktree: plan.integration.worktreePath,
        integrationHead: plan.integration.headSha,
        branch: job0.branch,
        taskHead: t0.gitSummary.head,
      })
      assert.equal(mergeRes.status, 'integrated')
      plan.integration.headSha = mergeRes.headSha

      // t1 merges integration (picking up src/b.js) AND commits its own scoped src/a.js!
      git(job1.worktreeTop, 'merge', '--no-ff', '--no-edit', plan.integration.headSha)
      writeFileSync(join(job1.worktreeTop, 'src', 'a.js'), 'export const a = 42\n', 'utf8')
      git(job1.worktreeTop, 'add', 'src/a.js')
      git(job1.worktreeTop, 'commit', '-qm', 'feat(t1): update a.js')

      // Even though raw baseHead..HEAD touches src/b.js, checkTaskScopeDiff against integrationHead passes cleanly!
      const t1Head = git(job1.worktreeTop, 'rev-parse', 'HEAD').trim()
      const naiveScope = await checkTaskScopeDiff(job1.worktreeTop, plan.worktrees.t1.baseHead, t1Head, ['src/a.js'])
      assert.equal(naiveScope.ok, false)
      assert.deepEqual(naiveScope.violatingPaths, ['src/b.js'])

      h.pendingActivations.get(job1.childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Updated src/a.js cleanly after merge' }] })
      await job1.settled
      const t1 = plan.tasks.find(t => t.id === 't1')
      assert.equal(t1.status, 'completed')
      assert.equal(t1.integrationStatus, null, 'must NOT trigger false out_of_scope when sibling commit came from integrationHead')

      // t2 empty output + 0 commits + 0 dirty -> MUST reject as failed (empty_no_changes) without prompting mission_integrate.
      h.followups.length = 0
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t2'] }, new AbortController().signal)
      const job2Empty = [...plan.jobs].find(j => j.taskId === 't2')
      h.pendingActivations.get(job2Empty.childId).resolve({ stopReason: 'completed', output: [] })
      await job2Empty.settled
      const t2 = plan.tasks.find(t => t.id === 't2')
      assert.equal(t2.status, 'failed')
      assert.equal(t2.runHistory.at(-1)?.status, 'failed')
      const emptyWake = h.followups.at(-1)?.content?.[0]?.text ?? ''
      assert.match(emptyWake, /EMPTY NO-CHANGES|empty_no_changes/)
      assert.doesNotMatch(emptyWake, /Hãy gọi `mission_integrate`/)

      // Re-dispatch t2 with substantive no-change summary -> exempted no_changes completion succeeds.
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t2'] }, new AbortController().signal)
      const job2NonEmpty = [...plan.jobs].find(j => j.taskId === 't2')
      h.pendingActivations.get(job2NonEmpty.childId).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Verified src/outside.js already matches target requirements; no changes needed.' }],
      })
      await job2NonEmpty.settled
      assert.equal(t2.status, 'completed')
      assert.equal(t2.integrationStatus, 'no_changes')
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
