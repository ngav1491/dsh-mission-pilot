import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { validatePlanContractAll } = await import('../contract.js')
const { effectiveBlockingCriticRounds, readPlanCriticMode, DEFAULT_PLAN_CRITIC_MODE, PLAN_CRITIC_MODES } = await import('../models.js')
const { serializePlan, hydratePlan, SCHEMA_VERSION, VALID_PLANNING_STATES } = await import('../state.js')
const { buildMissionWireView } = await import('../projection.js')
const { createController } = await import('../controller.js')
const { APPROVE_LABEL, REVISE_LABEL, REVIEW_QUESTION_ID } = await import('../plan-review.js')
const { runPlanCritic } = await import('../plan-critic.js')
const { runPlanningResearch } = await import('../curator.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }
const validatorRoute = { provider: 'p', model: 'validator-1' }
const scrutinyRoute = { provider: 'p', model: 'scrutiny-1' }

function makeGitRepo(prefix = 'mp-phase2-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' })
  git(repoDir, 'init', '-q', '-b', 'main')
  git(repoDir, 'config', 'user.email', 'lead@test')
  git(repoDir, 'config', 'user.name', 'lead')
  writeFileSync(join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8')
  writeFileSync(join(repoDir, 'package.json'), '{"name":"sample"}\n', 'utf8')
  git(repoDir, 'add', 'README.md', 'package.json')
  git(repoDir, 'commit', '-qm', 'init')
  return { base: realpathSync(base), repoDir: realpathSync(repoDir), stateDir: realpathSync(stateDir) }
}

function validPayload(overrides = {}) {
  return {
    title: 'Auth Middleware Refactor',
    summary: 'Verified src/auth.js and callers across src/routes.js; extracting pure verifyToken helper.',
    clarifications: { status: 'locked_spec', decisions: ['Keep legacy v1 Authorization header format'], assumptions: ['No UI changes'] },
    design_options: [
      { title: 'Option A', summary: 'Extract verifyToken helper', pros: ['Clean'], cons: ['Two modules'], chosen: true },
      { title: 'Option B', summary: 'Inline checks', pros: ['Fewer files'], cons: ['Harder to test'], chosen: false },
    ],
    risks: [{ risk: 'Legacy v1 regression', mitigation: 'Cover v1 and v2 in test/auth.test.js' }],
    assertions: [{ id: 'AUTH-1', description: 'verifyToken accepts valid v1/v2 tokens and rejects malformed inputs', verify_hint: 'node --test test/auth.test.js', verifier: 'both' }],
    tasks: [{
      id: 't1',
      subject: 'Extract verifyToken helper in src/auth.js',
      description: 'Files: src/auth.js, test/auth.test.js. Contract: export verifyToken(header) -> { ok, subject, code }. Handle empty, malformed, and expired tokens with v1/v2 backward compatibility. Verify with node --test test/auth.test.js. Non-goals: do not alter login UI.',
      mode: 'worktree',
      write_scopes: ['src/auth.js', 'test/auth.test.js'],
      assertion_ids: ['AUTH-1'],
    }],
    ...overrides,
  }
}

function approveVerdict(overrides = {}) {
  return {
    ok: true, verdict: 'APPROVE', summary: 'Verified plan.', verifiedPaths: ['README.md'],
    criticalFindings: [], warnings: [], openQuestions: [], childId: 'critic-1',
    modelLabel: 'p/scrutiny-1', error: null, at: new Date().toISOString(), ...overrides,
  }
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(r => setTimeout(r, intervalMs))
  }
  return predicate()
}

function createHarness({ repoDir, stateDir, config = {}, planCritic = undefined, onAsk = undefined, dispatch = undefined, planningResearchTimeoutMs = undefined }) {
  const askCalls = []
  const leadAgent = {
    id: 'sess-phase2',
    session: { id: 'sess-phase2', header: { cwd: repoDir }, requestHeader: () => ({ config: leadRoute }), appendPluginRecord() {} },
    model: { current: () => leadRoute, select: () => {} },
    followup() {},
    options: leadRoute,
  }
  const services = {
    agents: { get: id => (id === leadAgent.session.id ? leadAgent : undefined) },
    subagents: { rootOf: a => (a === leadAgent ? leadAgent : undefined), interrupt: () => {} },
    workingDirectory: { get: () => repoDir },
    llm: {
      resolveCallConfig: async route => ({ ...route }),
      listModels: async () => [
        { id: leadRoute.model }, { id: workerRoute.model }, { id: validatorRoute.model }, { id: scrutinyRoute.model },
      ],
    },
    agentTeams: {
      isEnabled: () => true, setEnabled: async () => {}, listTasks: () => [],
      createTask: async (_a, req) => ({ id: `team-${req.subject}`, revision: 1, ...req }),
      updateTask: async () => {}, getTask: () => ({ revision: 1 }),
    },
    tools: {
      definitions: () => ['read', 'glob', 'grep', 'working_directory', 'structured_output', 'mnemon_recall', 'mnemon_document_search', 'mission_git_inspect', 'mission_propose_plan', 'mission_planning_research', 'ask_user_question'].map(name => ({ name, description: name, parameters: {} })),
    },
    userQuestions: {
      ask: async req => {
        askCalls.push(req)
        if (typeof onAsk === 'function') return onAsk(req)
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    },
  }
  const ctx = { get: key => services[key], logger: { warn() {} }, on: () => () => {} }
  const control = createController(ctx, {
    lead: leadRoute, worker: workerRoute, validator: validatorRoute, scrutinyValidator: scrutinyRoute,
    planningDepth: 'deep', ...config,
  }, {
    stateDir, wakeBatchMs: 0,
    ...(typeof planCritic === 'function' ? { planCritic } : {}),
    ...(typeof dispatch === 'function' ? { dispatch } : {}),
    ...(Number.isInteger(planningResearchTimeoutMs) ? { planningResearchTimeoutMs } : {}),
  })
  control.markGuardInstalled()
  return { control, leadAgent, askCalls, ctx }
}

async function startPlanning(control, leadAgent, rawInput = 'Phase 2 test mission') {
  await control.handler({ agent: leadAgent, rawInput, attachments: [], signal: new AbortController().signal })
  const plan = control.getPlan(leadAgent)
  assert.ok(plan, 'plan must exist after handler')
  plan.planningStats.researchRuns = 1
  return plan
}

// ---------------------------------------------------------------------------
// 1. Advisory non-blocking + cancel
// ---------------------------------------------------------------------------

test('phase2 advisory: pre-card 1-pass advisory eliminates post-card fire-and-abort and cancel aborts cleanly', async () => {
  const { repoDir, stateDir } = makeGitRepo('mp-p2-advisory-')
  let criticResolver = null
  let criticSignalSeen = null
  const criticCalls = []
  try {
    const h = createHarness({
      repoDir, stateDir,
      config: { planCriticMode: 'advisory' },
      planCritic: async (_svc, _agent, candidate, signal) => {
        criticCalls.push(candidate)
        criticSignalSeen = signal
        return new Promise(resolve => { criticResolver = resolve })
      },
    })
    try {
      const plan = await startPlanning(h.control, h.leadAgent)
      // Pre-card advisory must run mission_advise_plan / criticPlan before opening card.
      await assert.rejects(
        () => h.control.proposePlan(h.leadAgent, validPayload(), { signal: new AbortController().signal }),
        /mission_advise_plan/i,
      )
      assert.equal(h.askCalls.length, 0)

      const started = await h.control.advisePlan(h.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(started.status, 'critic_started')
      assert.equal(started.ready_to_propose, false)
      assert.equal(started.started?.mode, 'advisory')
      assert.equal(criticCalls.length, 1, 'pre-card advisory must start in background')
      assert.equal(plan.inFlightAdvisor, true)

      // Resolve pre-card advisory pass (even REVISE is non-blocking 1-pass) -> proposePlan opens card with zero post-card runs.
      criticResolver?.(approveVerdict({ verdict: 'REVISE', summary: 'Non-blocking pre-card note.' }))
      await waitFor(() => !h.control.hasInFlightAdvisor(h.leadAgent))
      assert.equal(criticSignalSeen?.aborted, false)

      const res = await h.control.proposePlan(h.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(res.approved, true, 'pre-card advisory opens card cleanly once settled')
      assert.equal(h.askCalls.length, 1, 'Review Card must open')
      assert.equal(criticCalls.length, 1, 'must NOT fire post-card critic after approval')
      assert.equal(typeof plan.pendingReview?.candidatePlanHash, 'string')
      assert.equal(plan.pendingReview.status, 'approved')
      assert.equal(plan.planningState, null, 'approved plan clears planningState')
      assert.equal(h.control.hasInFlightCritic(h.leadAgent), false)
      assert.equal(h.control.cancelInFlightCritic(h.leadAgent, 'user'), false, 'no dangling advisor after approve')
    } finally { await h.control.dispose() }
  } finally { rmSync(join(repoDir, '..'), { recursive: true, force: true }) }
})

test('phase2 advisory: cancelInFlightAdvisor / cancelInFlightCritic aborts the running advisor and clears flags', async () => {
  const { repoDir, stateDir } = makeGitRepo('mp-p2-cancel-')
  let criticSignalSeen = null
  try {
    const h = createHarness({
      repoDir, stateDir,
      config: { planCriticMode: 'advisory' },
      planCritic: async (_svc, _agent, _candidate, signal) => {
        criticSignalSeen = signal
        return new Promise(() => {})
      },
    })
    try {
      const plan = await startPlanning(h.control, h.leadAgent)
      const started = await h.control.advisePlan(h.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(started.status, 'critic_started')
      assert.equal(await waitFor(() => h.control.hasInFlightAdvisor(h.leadAgent)), true, 'advisor in flight')
      assert.equal(plan.planningState, 'critiquing')
      assert.equal(plan.pendingReview?.status, 'critiquing')
      assert.equal(plan.inFlightCritic, true)
      assert.equal(plan.inFlightAdvisor, true)
      const cancelled = h.control.cancelInFlightAdvisor(h.leadAgent, 'user')
      assert.equal(cancelled, true)
      assert.equal(criticSignalSeen?.aborted, true, 'cancel must abort the advisor signal')
      assert.equal(plan.inFlightCritic, false)
      assert.equal(plan.inFlightAdvisor, false)
      assert.equal(h.control.hasInFlightAdvisor(h.leadAgent), false)
      assert.equal(plan.planningState, 'drafting')
      assert.equal(plan.planningBlockedReason, 'advisor_cancelled')
    } finally { await h.control.dispose() }
  } finally { rmSync(join(repoDir, '..'), { recursive: true, force: true }) }
})

test('phase2 advisory: settled pre-card advisory attaches to pendingReview, lastAdvisory/lastCritic and planningStats, and opens card', async () => {
  const { repoDir, stateDir } = makeGitRepo('mp-p2-attach-')
  try {
    const h = createHarness({
      repoDir, stateDir,
      config: { planCriticMode: 'advisory' },
      planCritic: async () => approveVerdict({ summary: 'Advisory verified.' }),
      onAsk: async () => ({ answers: [{ id: REVIEW_QUESTION_ID, selected: [REVISE_LABEL], custom: 'hold' }] }),
    })
    try {
      const plan = await startPlanning(h.control, h.leadAgent)
      const started = await h.control.advisePlan(h.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(started.status, 'critic_started')
      assert.equal(await waitFor(() => plan.pendingReview?.advisory?.verdict === 'APPROVE'), true, 'advisory verdict must attach to pendingReview')
      assert.equal(plan.pendingReview?.advisoryCritic?.verdict, 'APPROVE')
      assert.equal(plan.planningStats.lastAdvisory?.verdict, 'APPROVE')
      assert.equal(plan.planningStats.lastCritic?.verdict, 'APPROVE')
      assert.equal(plan.planningStats.lastCritic?.planHash, plan.pendingReview.candidatePlanHash)
      assert.ok(plan.planningStats.criticRuns >= 1)
      assert.ok(plan.planningStats.advisorRuns >= 1)
      assert.equal(typeof plan.planningStats.criticElapsedMs, 'number')
      const res = await h.control.proposePlan(h.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(res.status, 'revise')
      assert.equal(h.askCalls.length, 1)
    } finally { await h.control.dispose() }
  } finally { rmSync(join(repoDir, '..'), { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// 2. Modes + unified budget
// ---------------------------------------------------------------------------

test('phase2 modes: off never runs, on_demand is command-only, blocking returns REVISE pre-card', async () => {
  const { repoDir, stateDir } = makeGitRepo('mp-p2-modes-')
  try {
    // off
    let offCalls = 0
    const hOff = createHarness({
      repoDir, stateDir: join(stateDir, 'off'), config: { planCriticMode: 'off' },
      planCritic: async () => { offCalls++; return approveVerdict() },
    })
    try {
      await startPlanning(hOff.control, hOff.leadAgent)
      const res = await hOff.control.proposePlan(hOff.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(res.approved, true)
      assert.equal(offCalls, 0, 'off mode must never run the critic')
    } finally { await hOff.control.dispose() }

    // on_demand: no automatic run at propose time
    let demandCalls = 0
    const hDemand = createHarness({
      repoDir, stateDir: join(stateDir, 'demand'), config: { planCriticMode: 'on_demand' },
      planCritic: async () => { demandCalls++; return approveVerdict({ summary: 'On demand verdict.' }) },
      onAsk: async () => ({ answers: [{ id: REVIEW_QUESTION_ID, selected: [REVISE_LABEL], custom: 'hold for critic' }] }),
    })
    try {
      const plan = await startPlanning(hDemand.control, hDemand.leadAgent)
      const res = await hDemand.control.proposePlan(hDemand.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(res.status, 'revise')
      assert.equal(demandCalls, 0, 'on_demand must not auto-run at propose')
      assert.ok(plan.pendingReview?.candidatePlanHash)
      // Command path launches asynchronously and settles verdict cleanly onto pendingReview.
      const out = await hDemand.control.handler({ agent: hDemand.leadAgent, rawInput: 'critic', attachments: [], signal: new AbortController().signal })
      assert.equal(out.kind, 'success')
      assert.match(String(out?.text ?? ''), /Đã khởi chạy Planning Advisory/)
      assert.equal(await waitFor(() => plan.pendingReview.advisoryCritic?.verdict === 'APPROVE'), true)
      assert.equal(demandCalls, 1, '/mission critic must run the advisor on demand')
      // Second call reuses the settled verdict synchronously (no extra run).
      const cachedOut = await hDemand.control.handler({ agent: hDemand.leadAgent, rawInput: 'advise', attachments: [], signal: new AbortController().signal })
      assert.match(String(cachedOut?.text ?? ''), /APPROVE/)
      assert.equal(demandCalls, 1)
    } finally { await hDemand.control.dispose() }

    // blocking: mission_critic_plan runs async REVISE; proposePlan returns revise before card
    let blockCalls = 0
    const hBlock = createHarness({
      repoDir, stateDir: join(stateDir, 'block'), config: { planCriticMode: 'blocking', maxPlanCriticRounds: 1 },
      planCritic: async () => {
        blockCalls++
        return approveVerdict({
          verdict: 'REVISE', summary: 'Needs work.',
          criticalFindings: [{ area: 't1', message: 'Missing verification detail', evidence: 'README.md' }],
        })
      },
    })
    try {
      const pBlock = await startPlanning(hBlock.control, hBlock.leadAgent)
      const startedCritic = await hBlock.control.criticPlan(hBlock.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(startedCritic.status, 'critic_started')
      assert.equal(startedCritic.ready_to_propose, false)
      for (let i = 0; i < 100 && (pBlock.jobs.size > 0 || pBlock.inFlightCritic); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      assert.equal(blockCalls, 1)
      assert.equal(pBlock.planningStats.lastCritic.verdict, 'REVISE')
      const res = await hBlock.control.proposePlan(hBlock.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(res.status, 'revise')
      assert.equal(hBlock.askCalls.length, 0, 'blocking REVISE must return before the card opens')
    } finally { await hBlock.control.dispose() }
  } finally { rmSync(join(repoDir, '..'), { recursive: true, force: true }) }
})

test('phase2 modes: effectiveBlockingCriticRounds + readPlanCriticMode semantics', () => {
  assert.equal(DEFAULT_PLAN_CRITIC_MODE, 'blocking')
  assert.deepEqual([...PLAN_CRITIC_MODES], ['blocking', 'advisory', 'on_demand', 'off'])
  assert.equal(readPlanCriticMode(undefined), 'blocking')
  assert.equal(readPlanCriticMode(''), 'blocking')
  assert.equal(readPlanCriticMode('advisory'), 'advisory')
  assert.equal(readPlanCriticMode('blocking'), 'blocking')
  assert.throws(() => readPlanCriticMode('sometimes'), /planCriticMode must be one of/)
  assert.equal(effectiveBlockingCriticRounds({ planCriticMode: 'advisory', maxPlanCriticRounds: 3 }), 0)
  assert.equal(effectiveBlockingCriticRounds({ planCriticMode: 'off', maxPlanCriticRounds: 3 }), 0)
  assert.equal(effectiveBlockingCriticRounds({ planCriticMode: 'blocking', maxPlanCriticRounds: 0 }), 0, 'explicit 0 disables blocking Critic')
  assert.equal(effectiveBlockingCriticRounds({ planCriticMode: 'blocking', maxPlanCriticRounds: 2 }), 2)
  assert.equal(effectiveBlockingCriticRounds({ planCriticMode: 'blocking' }), 2, 'blocking defaults to 2 rounds')
})

test('phase2 unified budget: plan-critic retries and failover share one deadline', async () => {
  const { repoDir } = makeGitRepo('mp-p2-budget-critic-')
  try {
    const agent = {
      id: 'lead-budget',
      session: { id: 'lead-budget', header: { cwd: repoDir }, requestHeader: () => ({ config: leadRoute }) },
      model: { current: () => leadRoute, select: () => {} }, options: leadRoute,
    }
    const plan = { objective: 'Budget check', phase: 'planning', approved: false, paused: false, generation: 1, deepPlanning: true, artifactsDir: null, planningStats: { researchRuns: 1 } }
    let attempts = 0
    const services = {
      agents: { get: id => (id === agent.session.id ? agent : undefined) },
      subagents: { rootOf: a => (a === agent ? agent : undefined), interrupt: () => {} },
      workingDirectory: { get: () => repoDir },
      llm: { resolveCallConfig: async route => ({ ...route }), listModels: async () => [] },
      agentTeams: { isEnabled: () => true, setEnabled: async () => {} },
    }
    const svc = {
      ctx: { get: key => services[key], logger: { warn() {} } },
      config: { lead: leadRoute, worker: workerRoute, validator: validatorRoute, scrutinyValidator: scrutinyRoute, toolIsolation: 'strict', autoEnableTeams: true, transientMaxRetries: 5 },
      now: () => Date.now(),
      rootIsLive: a => a === agent, cwdOf: () => repoDir, getPlan: () => plan,
      safeConfigSnapshot: () => svc.config, effectiveConfigFor: () => svc.config,
      isGitReadyForAgent: () => true, isFsInspectActiveFor: () => false,
      artifactsFor: () => null,
      usable: (_a, p, sig) => !sig?.aborted && !p.paused && p.phase !== 'completed',
      ensureTeamsEnabled: async () => {}, requireGuardForReadonly: () => {},
      registerPendingChildIsolation: () => {}, clearPendingChildIsolation: () => {}, disposeChildIsolation: () => {},
      trackMissionChild: () => {}, untrackMissionChild: () => {},
      dispatch: async (_ctx, _inv, spec) => {
        attempts++
        const err = new Error('HTTP 503 Service Unavailable')
        err.status = 503
        throw err
      },
    }
    const started = Date.now()
    const res = await runPlanCritic(svc, agent, validPayload(), new AbortController().signal, { timeoutMs: 150, retryDelayMs: 30 })
    const elapsed = Date.now() - started
    assert.equal(res.ok, false, 'exhausted budget fails open as ERROR')
    assert.equal(res.verdict, 'ERROR')
    assert.ok(attempts >= 1, 'at least one attempt must happen')
    assert.ok(elapsed < 900, `unified deadline must bound retries+failover (elapsed=${elapsed}ms, attempts=${attempts})`)
  } finally { rmSync(join(repoDir, '..'), { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// 3. Extraction / Option-B seam
// ---------------------------------------------------------------------------

test('phase2 extraction: plan-advisor.js owns advisory logic, plan-critic.js shims cleanly; curator.js stays lean and seam-clean', () => {
  const advisorSrc = readFileSync(new URL('../plan-advisor.js', import.meta.url), 'utf8')
  const criticSrc = readFileSync(new URL('../plan-critic.js', import.meta.url), 'utf8')
  const curatorSrc = readFileSync(new URL('../curator.js', import.meta.url), 'utf8')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  // Advisory logic lives in plan-advisor.js (re-exported via plan-critic.js shim).
  for (const token of ['ADVISORY_OUTPUT_SCHEMA', 'PLAN_ADVISOR_TIMEOUT_MS', 'buildPlanAdvisorPrompt', 'parsePlanAdvisorOutput', 'runPlanAdvisor']) {
    assert.ok(advisorSrc.includes(token), `plan-advisor.js must own ${token}`)
    assert.equal(curatorSrc.includes(`function ${token}`) || curatorSrc.includes(`const ${token} =`) || curatorSrc.includes(`export const ${token}`), false, `curator.js must not re-define ${token}`)
  }
  for (const token of ['PLAN_CRITIC_TIMEOUT_MS', 'PLAN_CRITIC_VERDICTS', 'PLAN_CRITIC_OUTPUT_SCHEMA', 'buildPlanCriticPrompt', 'parsePlanCriticOutput', 'runPlanCritic']) {
    assert.ok(criticSrc.includes(token), `plan-critic.js shim must expose ${token}`)
    assert.equal(curatorSrc.includes(`function ${token}`) || curatorSrc.includes(`const ${token} =`) || curatorSrc.includes(`export const ${token}`), false, `curator.js must not re-define ${token}`)
  }
  assert.ok(advisorSrc.includes('awaitAdvisorWithBudget'), 'plan-advisor.js must own awaitAdvisorWithBudget')
  assert.equal(advisorSrc.includes('export async function runPlanAdvisor'), true)
  assert.equal(advisorSrc.includes('export function buildPlanAdvisorPrompt'), true)
  // Curator never imports plan-advisor, plan-critic, or host-adapter (Option-B seam).
  assert.doesNotMatch(curatorSrc, /from\s+['"]\.\/plan-advisor\.js['"]/)
  assert.doesNotMatch(curatorSrc, /from\s+['"]\.\/plan-critic\.js['"]/)
  assert.doesNotMatch(curatorSrc, /from\s+['"]\.\/host-adapter\.js['"]/)
  assert.doesNotMatch(curatorSrc, /from\s+['"]\.\/(controller|plan-review|projection)\.js['"]/)
  // Curator keeps research ownership.
  assert.equal(curatorSrc.includes('export async function runPlanningResearch'), true)
  assert.ok(curatorSrc.length < 60_000, `curator.js must stay lean (was ${curatorSrc.length} bytes)`)
  // plan-advisor is Mission-side, so host-adapter import is allowed and expected.
  assert.match(advisorSrc, /from\s+['"]\.\/host-adapter\.js['"]/)
  // Package surface.
  assert.equal(pkg.exports['./plan-advisor'], './plan-advisor.js')
  assert.equal(pkg.exports['./plan-critic'], './plan-critic.js')
  assert.ok(pkg.files.includes('plan-advisor.js'))
  assert.ok(pkg.files.includes('plan-critic.js'))
  // Honest wrap-up framing: passive hint, real enforcement elsewhere.
  assert.match(advisorSrc, /mission:wrapup-notice/)
})

// ---------------------------------------------------------------------------
// 4. Multi-error + dry_run
// ---------------------------------------------------------------------------

test('phase2 validatePlanContractAll: collects every error class in one pass', () => {
  const bad = {
    title: '', summary: '',
    tasks: [
      { id: 't1', subject: 'One', description: 'Short one.', mode: 'readonly', tool_groups: ['core-dev'] },
      { id: 't1', subject: 'Dup', description: 'Duplicate id task with long enough description text here.' },
      { id: 't2', subject: 'Bad dep', description: 'x', blocked_by: ['nope'] },
    ],
    capabilities: { reason: 'x'.repeat(701) },
  }
  const res = validatePlanContractAll(bad, { requireTitleSummary: true })
  assert.equal(res.ok, false)
  const fields = res.errors.map(e => e.field)
  assert.ok(fields.some(f => f.includes('tool_groups')), `tool_groups error expected in ${fields}`)
  assert.ok(fields.some(f => f.includes('id')), `duplicate id error expected in ${fields}`)
  assert.ok(fields.includes('capabilities') || fields.some(f => f.includes('capabilities.reason')), `capabilities.reason error expected in ${fields}`)
  assert.ok(fields.includes('title') && fields.includes('summary'), 'title/summary errors expected')
  assert.ok(res.errors.length >= 4, `expected >=4 collected errors, got ${res.errors.length}: ${JSON.stringify(res.errors)}`)
  for (const e of res.errors) assert.equal(typeof e.message, 'string')

  const good = validatePlanContractAll(validPayload(), { requireTitleSummary: true, deepPlanning: true })
  assert.equal(good.ok, true, JSON.stringify(good.errors))
  assert.ok(Array.isArray(good.plan.tasks) && good.plan.tasks.length === 1)
  assert.ok(Array.isArray(good.plan.designOptions))
})

test('phase2 dry_run: invalid returns all errors with zero LLM/card; valid returns hash with zero side effects', async () => {
  const { repoDir, stateDir } = makeGitRepo('mp-p2-dryrun-')
  let criticCalls = 0
  try {
    const h = createHarness({
      repoDir, stateDir,
      config: { planCriticMode: 'advisory' },
      planCritic: async () => { criticCalls++; return approveVerdict() },
    })
    try {
      const plan = await startPlanning(h.control, h.leadAgent)
      const invalid = await h.control.proposePlan(h.leadAgent, {
        title: '', summary: '', dry_run: true,
        tasks: [{ id: 't1', subject: 'X', description: 'short', mode: 'readonly', tool_groups: ['core-dev'] }],
      }, { signal: new AbortController().signal })
      assert.equal(invalid.status, 'invalid')
      assert.equal(invalid.valid, false)
      assert.ok(Array.isArray(invalid.errors) && invalid.errors.length >= 2, 'dry-run invalid must list all errors at once')
      assert.equal(invalid.candidatePlanHash, undefined)
      // Normal (non-dry) propose throws with ALL errors in one message.
      await assert.rejects(
        h.control.proposePlan(h.leadAgent, {
          title: '', summary: '',
          tasks: [{ id: 't1', subject: 'X', description: 'short', mode: 'readonly', tool_groups: ['core-dev'] }],
        }, { signal: new AbortController().signal }),
        err => err.message.includes('lỗi trong một lượt'),
      )

      const valid = await h.control.proposePlan(h.leadAgent, validPayload({ dry_run: true }), { signal: new AbortController().signal })
      assert.equal(valid.status, 'valid')
      assert.equal(valid.valid, true)
      assert.match(valid.candidatePlanHash, /^[a-f0-9]{64}$/)
      assert.deepEqual(valid.errors, [])
      assert.equal(h.askCalls.length, 0, 'dry_run must never open the Review Card')
      assert.equal(criticCalls, 0, 'dry_run must never run the Critic')
      assert.equal(plan.approved, false)
      assert.equal(plan.pendingReview, null, 'dry_run must not create pendingReview')
    } finally { await h.control.dispose() }
  } finally { rmSync(join(repoDir, '..'), { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// 5. Resumable pendingReview
// ---------------------------------------------------------------------------

test('phase2 pendingReview: card timeout/dismiss keeps durable resumable record; same-hash re-propose reopens', async () => {
  const { repoDir, stateDir } = makeGitRepo('mp-p2-resume-')
  try {
    let askMode = 'cancel'
    const h = createHarness({
      repoDir, stateDir,
      config: { planCriticMode: 'off' },
      onAsk: async () => {
        if (askMode === 'cancel') {
          const err = new Error('dismissed')
          err.code = 'ASK_CANCELLED'
          throw err
        }
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    })
    try {
      const plan = await startPlanning(h.control, h.leadAgent)
      const res1 = await h.control.proposePlan(h.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(res1.status, 'revise_requested')
      assert.equal(plan.planningState, 'resumable')
      assert.equal(plan.planningBlockedReason, 'card_dismissed')
      assert.equal(plan.pendingReview?.status, 'resumable')
      assert.equal(plan.inFlightReview, false, 'inFlightReview must clear after dismiss')
      const hash = plan.pendingReview.candidatePlanHash
      assert.match(hash, /^[a-f0-9]{64}$/)

      askMode = 'approve'
      const res2 = await h.control.proposePlan(h.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(res2.approved, true, 'identical re-propose must reopen and approve')
      assert.equal(plan.pendingReview.candidatePlanHash, hash, 'same candidate hash must be reused')
      assert.equal(plan.pendingReview.status, 'approved')
    } finally { await h.control.dispose() }
  } finally { rmSync(join(repoDir, '..'), { recursive: true, force: true }) }
})

test('phase2 pendingReview: durable across serialize/hydrate and projected on the wire view', () => {
  assert.equal(SCHEMA_VERSION, 4, 'planning state stays additive inside schema v4')
  const hash = 'a'.repeat(64)
  const plan = {
    id: 'p-phase2', objective: 'Durable pending review', phase: 'planning', approved: false, paused: false,
    planningState: 'resumable', planningBlockedReason: 'card_timeout',
    planningDiagnostics: { gate: 'card', detail: 'timed out', updatedAt: new Date().toISOString(), elapsedMs: 42, lastCriticVerdict: 'APPROVE' },
    pendingReview: {
      candidatePlanHash: hash, proposal: { title: 'T', summary: 'S', basePlanHash: 'b'.repeat(64) },
      status: 'resumable', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      advisoryCritic: { ok: true, verdict: 'APPROVE', planHash: hash, summary: 'ok', verifiedPaths: [], criticalFindings: [], warnings: [], openQuestions: [], childId: null, modelLabel: null, error: null, at: new Date().toISOString() },
    },
    planningStats: { researchRuns: 1, planningStartedAtMs: 1000, planningBudgetMs: 300_000, researchElapsedMs: 1234, criticElapsedMs: 56 },
    planningStateLegacy: undefined,
    tasks: [], milestones: [{ id: 'M1', title: 'M1', description: '', order: 0, status: 'active' }],
  }
  delete plan.planningStateLegacy
  const snap = serializePlan(plan, { sessionId: 's-phase2' })
  assert.equal(snap.planningState, 'resumable')
  assert.equal(snap.pendingReview?.candidatePlanHash, hash)
  assert.equal(snap.pendingReview?.advisoryCritic?.verdict, 'APPROVE')
  assert.equal(snap.planningStats.planningBudgetMs, 300_000)
  assert.equal(snap.planningStats.researchElapsedMs, 1234)
  const hydrated = hydratePlan(snap, { sessionId: 's-phase2' })
  assert.equal(hydrated.planningState, 'resumable')
  assert.equal(hydrated.planningBlockedReason, 'card_timeout')
  assert.equal(hydrated.pendingReview?.advisoryCritic?.verdict, 'APPROVE')
  assert.equal(hydrated.planningDiagnostics?.gate, 'card')

  const view = buildMissionWireView(hydrated, {})
  assert.equal(view.planningState, 'resumable')
  assert.equal(view.pendingReview?.candidatePlanHash, hash)
  assert.equal(view.pendingReview?.advisoryCritic?.verdict, 'APPROVE')
  assert.equal(view.planningDiagnostics?.gate, 'card')
})

// ---------------------------------------------------------------------------
// 6. State transitions incl. stalled
// ---------------------------------------------------------------------------

test('phase2 state machine: drafting -> validating -> card_open -> approved; stalled on turn end; resume resets', async () => {
  const { repoDir, stateDir } = makeGitRepo('mp-p2-states-')
  try {
    let askResolve = null
    const h = createHarness({
      repoDir, stateDir,
      config: { planCriticMode: 'off' },
      onAsk: () => new Promise(resolve => { askResolve = resolve }),
    })
    try {
      const plan = await startPlanning(h.control, h.leadAgent)
      assert.ok(VALID_PLANNING_STATES.includes(plan.planningState), `initial state must be valid, got ${plan.planningState}`)

      // Stalled: Lead turn ends in drafting after planning work.
      h.control.noteLeadTurnEnded(h.leadAgent)
      assert.equal(plan.planningState, 'stalled')
      assert.equal(plan.planningBlockedReason, 'lead_turn_ended_without_propose')
      assert.equal(plan.planningDiagnostics?.gate, 'turn_end')

      // Resume: next planning activity resets stalled -> drafting.
      h.control.noteLeadPlanningActivity(h.leadAgent, 'read')
      assert.equal(plan.planningState, 'drafting')
      assert.equal(plan.planningBlockedReason, null)

      const proposePromise = h.control.proposePlan(h.leadAgent, validPayload(), { signal: new AbortController().signal })
      assert.equal(await waitFor(() => h.askCalls.length === 1), true, 'card must open')
      assert.equal(plan.planningState, 'card_open', 'validating must advance to card_open while the card is up')
      assert.equal(plan.pendingReview?.status, 'card_open')
      assert.ok(plan.planningDiagnostics, 'diagnostics must record the card gate')
      askResolve({ answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] })
      const res = await proposePromise
      assert.equal(res.approved, true)
      assert.equal(plan.planningState, null, 'approved plan has no planning state')
      assert.equal(plan.pendingReview?.status, 'approved')
    } finally { await h.control.dispose() }
  } finally { rmSync(join(repoDir, '..'), { recursive: true, force: true }) }
})

test('phase2 state machine: invalid contract returns to drafting with contract_validation_failed', async () => {
  const { repoDir, stateDir } = makeGitRepo('mp-p2-drafting-')
  try {
    const h = createHarness({ repoDir, stateDir, config: { planCriticMode: 'off' } })
    try {
      const plan = await startPlanning(h.control, h.leadAgent)
      await assert.rejects(h.control.proposePlan(h.leadAgent, {
        title: '', summary: '', tasks: [{ id: 't1', subject: 'X', description: 'short' }],
      }, { signal: new AbortController().signal }))
      assert.equal(plan.planningState, 'drafting')
      assert.equal(plan.planningBlockedReason, 'contract_validation_failed')
      assert.equal(plan.planningDiagnostics?.gate, 'contract')
    } finally { await h.control.dispose() }
  } finally { rmSync(join(repoDir, '..'), { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// 7. Light-auto / full-deep + unified research budget
// ---------------------------------------------------------------------------

test('phase2 research: unified deadline bounds failover+retries; budget fields recorded', async () => {
  const { repoDir, stateDir } = makeGitRepo('mp-p2-research-budget-')
  const triedModels = []
  let mode = 'timeout'
  try {
    const h = createHarness({
      repoDir, stateDir,
      planningResearchTimeoutMs: 80,
      dispatch: async (_ctx, _inv, spec) => {
        triedModels.push(spec.route?.model)
        if (mode === 'timeout') {
          return { childId: spec.childId, name: spec.name, result: new Promise(() => {}), dispose: async () => {} }
        }
        return {
          childId: spec.childId, name: spec.name,
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Research summary: verified README.md and package.json callers.' }] }),
          dispose: async () => {},
        }
      },
    })
    try {
      const plan = await startPlanning(h.control, h.leadAgent)
      plan.planningStats.researchRuns = 0
      const started = Date.now()
      const timed = await h.control.runPlanningResearch(h.leadAgent, {
        agents: [{ role: 'codebase_scout', focus: 'Slow scan' }],
      }, new AbortController().signal)
      assert.equal(timed.ok, true)
      assert.equal(timed.status, 'started')
      for (let i = 0; i < 200 && (plan.jobs.size > 0 || plan.planningState === 'researching'); i++) {
        await new Promise(r => setTimeout(r, 15))
      }
      const elapsed = Date.now() - started
      assert.equal(plan.recentJobs[plan.recentJobs.length - 1].state, 'timeout')
      assert.ok(elapsed < 3000, `research unified deadline must bound the run (elapsed=${elapsed}ms)`)
      assert.ok(Number.isInteger(plan.planningStats.planningBudgetMs) && plan.planningStats.planningBudgetMs > 0, 'deep planning budget must be visible in planningStats')
      assert.ok(Number.isInteger(plan.planningStats.planningStartedAtMs))

      mode = 'ok'
      const okRes = await h.control.runPlanningResearch(h.leadAgent, {
        agents: [{ role: 'codebase_scout', focus: 'Fast scan' }],
      }, new AbortController().signal)
      assert.equal(okRes.ok, true)
      assert.equal(okRes.status, 'started')
      for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.planningState === 'researching'); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      assert.equal(plan.recentJobs[plan.recentJobs.length - 1].state, 'completed')
      assert.ok(plan.planningStats.researchRuns >= 1)
      assert.ok(typeof plan.planningStats.researchElapsedMs === 'number' && plan.planningStats.researchElapsedMs >= 0)
    } finally { await h.control.dispose() }
  } finally { rmSync(join(repoDir, '..'), { recursive: true, force: true }) }
})

test('phase2 research policy: light-auto vs full-deep defaults are surfaced distinctly', async () => {
  const { buildMissionPolicy } = await import('../tools.js')
  assert.equal(typeof buildMissionPolicy, 'function')
  const policyDeep = buildMissionPolicy({ phase: 'planning', planningDepth: 'deep' })
  const policyAuto = buildMissionPolicy({ phase: 'planning', planningDepth: 'auto' })
  assert.match(policyDeep, /DEEP PLANNING/)
  assert.match(policyDeep, /Chế độ \*\*DEEP PLANNING\*\*[\s\S]*BẮT BUỘC gọi `mission_planning_research`/)
  assert.match(policyDeep, /Adversarial Plan Critic/)
  assert.match(policyAuto, /AUTO PLANNING/)
  assert.doesNotMatch(policyAuto, /Chế độ \*\*DEEP PLANNING\*\*[\s\S]*BẮT BUỘC gọi `mission_planning_research`/)
  assert.match(policyAuto, /0 research không bị chặn|không bị chặn/)
  assert.equal(typeof runPlanningResearch, 'function', 'curator research entry stays exported')
})
