import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { importHostModule, importHostAnchoredModule } = await import('../schema.js')
const { Context } = await importHostModule('@deepseek-ai/cordis')
const { default: ToolsService, assertSupportedJsonSchema, validateJsonSchemaValue } = await importHostAnchoredModule('@deepseek-ai/dsh-tools')
const { default: SystemPrompt } = await importHostModule('@deepseek-ai/dsh-system-prompt')
const { createScope } = await importHostAnchoredModule('@deepseek-ai/dsh-scope')

const {
  ADVISORY_OUTPUT_SCHEMA,
  ADVISOR_TIMEOUT_MS,
  PLAN_ADVISOR_TIMEOUT_MS,
  ADVISORY_LENSES,
  ADVISORY_LENS_IDS,
  selectAdvisorLenses,
  inspectPlanSizingSignals,
  buildPlanAdvisorPrompt,
  parsePlanAdvisorOutput,
  runPlanAdvisor,
} = await import('../plan-advisor.js')

const {
  PLAN_CRITIC_OUTPUT_SCHEMA,
  PLAN_CRITIC_TIMEOUT_MS,
  buildPlanCriticPrompt,
  parsePlanCriticOutput,
  runPlanCritic,
} = await import('../plan-critic.js')

const { createPlanningOrchestrator } = await import('../planning-orchestrator.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }
const validatorRoute = { provider: 'p', model: 'validator-1' }
const scrutinyRoute = { provider: 'p', model: 'scrutiny-1' }

function makeGitRepo(prefix = 'mission-adr0014-adv-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(base, 'repo')
  mkdirSync(repoDir, { recursive: true })
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' })
  git(repoDir, 'init', '-q', '-b', 'main')
  git(repoDir, 'config', 'user.email', 'adv@test')
  git(repoDir, 'config', 'user.name', 'adv')
  writeFileSync(join(repoDir, 'README.md'), '# Advisory Repo\n', 'utf8')
  writeFileSync(join(repoDir, 'package.json'), '{"name":"adv-sample"}\n', 'utf8')
  git(repoDir, 'add', 'README.md', 'package.json')
  git(repoDir, 'commit', '-qm', 'init')
  return { base: realpathSync(base), repoDir: realpathSync(repoDir) }
}

function makeFullAdvisoryPayload(overrides = {}) {
  return {
    verdict: 'APPROVE_WITH_NOTES',
    summary: 'Architecture is solid, though M1 would converge faster if split.',
    confidence: 'high',
    stance: 'SUGGEST_IMPROVEMENTS',
    lenses_applied: ['technical', 'delivery'],
    strengths: [
      'Clean separation between contract and adapter layers',
      'Disjoint write_scopes across sibling worktree tasks',
    ],
    verified_paths: ['README.md', 'package.json'],
    critical_findings: [],
    warnings: ['Add negative-case coverage for expired session tokens'],
    open_questions: ['Confirm whether legacy v1 headers should emit telemetry'],
    gaps_to_add: [
      {
        area: 'testing',
        missing_item: 'Negative-path token expiry test',
        impact: 'Silent acceptance of stale tokens in edge timezone drift',
        suggested_addition: 'Add unit test covering clock skew + expired claims',
      },
    ],
    risks: [
      {
        category: 'delivery',
        severity: 'medium',
        risk: 'Mega-milestone blast radius delays convergence',
        mitigation: 'Split docs and core migration into sequential milestones',
      },
    ],
    challenge_questions: [
      'What happens if a warm retry resumes after integration merges a sibling rename?',
    ],
    adjustments_and_tradeoffs: [
      {
        target: 'milestones',
        current_plan: 'Single 8-task milestone M1',
        proposed_alternative: 'Split into M1 (core) and M2 (docs & tests)',
        pros: ['Smaller re-audit blast radius', 'Faster milestone unlock'],
        cons: ['One extra validation transition'],
        recommendation: 'Adopt 2-milestone split for faster convergence',
      },
    ],
    recommendations: [
      {
        category: 'sizing',
        target: 'M1',
        action: 'Split M1 into M1 (core contract, 4 tasks) and M2 (docs & tests, 4 tasks)',
        rationale: 'Avoid >7 tasks in a single milestone (Check #7)',
        priority: 'should',
      },
    ],
    recommended_resources: [
      {
        kind: 'tool',
        name: 'mission_git_inspect',
        reason: 'Verify integration diffs without shell overhead',
      },
    ],
    ...overrides,
  }
}

function makeUnitAdvisorSvc({
  repoDir,
  config = {},
  dispatch = undefined,
  startActivation = undefined,
  requireGuard = () => {},
  ctxExtra = {},
  setChildWrapUpNotice = undefined,
} = {}) {
  const events = {
    guardCalls: [],
    pendingRegistered: [],
    pendingCleared: [],
    disposedIsolations: [],
    trackedJobs: [],
    untrackedRunIds: [],
    interruptedChildIds: [],
    wrapUpNotices: [],
    disposedActivations: 0,
  }

  const agent = {
    id: 'lead-advisor-unit',
    session: {
      id: 'lead-advisor-unit',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: leadRoute }),
    },
    model: { current: () => leadRoute, select: () => {} },
    options: leadRoute,
  }

  const plan = {
    objective: 'Build unified plan advisory stage 1',
    phase: 'planning',
    approved: false,
    paused: false,
    generation: 1,
    deepPlanning: true,
    planningStats: { researchRuns: 1 },
  }

  const services = {
    agents: { get: id => (id === agent.session.id ? agent : undefined) },
    subagents: {
      rootOf: a => (a === agent ? agent : undefined),
      interrupt: id => { events.interruptedChildIds.push(id) },
      ...(typeof startActivation === 'function'
        ? { startActivation: async spec => startActivation(spec, events) }
        : {}),
    },
    workingDirectory: { get: () => repoDir },
    llm: { resolveCallConfig: async route => ({ ...route }), listModels: async () => [] },
    agentTeams: { isEnabled: () => true, setEnabled: async () => {} },
    ...ctxExtra,
  }

  const ctx = {
    get: key => services[key],
    logger: { warn() {} },
  }

  const effectiveCfg = {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    scrutinyValidator: scrutinyRoute,
    toolIsolation: 'strict',
    autoEnableTeams: true,
    ...config,
  }

  const svc = {
    ctx,
    config: effectiveCfg,
    now: () => Date.now(),
    rootIsLive: a => a === agent,
    cwdOf: () => repoDir,
    getPlan: () => plan,
    safeConfigSnapshot: () => effectiveCfg,
    effectiveConfigFor: () => effectiveCfg,
    isFsInspectActiveFor: () => false,
    isGitReadyForAgent: () => true,
    getGitStatus: () => ({ gitState: 'ready', isGitReady: true }),
    usable: (_a, p, sig) => !sig?.aborted && !p.paused && p.phase !== 'completed',
    ensureTeamsEnabled: async () => {},
    requireGuardForReadonly: label => { events.guardCalls.push(label); return requireGuard(label) },
    registerPendingChildIsolation: (childId, profile) => { events.pendingRegistered.push({ childId, profile }) },
    clearPendingChildIsolation: childId => { events.pendingCleared.push(childId) },
    disposeChildIsolation: childId => { events.disposedIsolations.push(childId) },
    trackMissionChild: job => { events.trackedJobs.push({ ...job }) },
    untrackMissionChild: runId => { events.untrackedRunIds.push(runId) },
    ...(typeof setChildWrapUpNotice === 'function'
      ? {
        setChildWrapUpNotice: (childId, text) => {
          events.wrapUpNotices.push({ childId, text })
          setChildWrapUpNotice(childId, text)
        },
      }
      : {}),
    ...(typeof dispatch === 'function'
      ? { dispatch: async (_ctx, _inv, spec) => dispatch(spec, events) }
      : {}),
  }

  return { svc, agent, plan, events }
}

// ---------------------------------------------------------------------------
// 1. Canonical exports, DSH schema compatibility, and 4 adaptive lenses
// ---------------------------------------------------------------------------

test('ADR-0014 advisory: canonical exports and ADVISORY_OUTPUT_SCHEMA pass DSH schema validation', () => {
  assert.equal(ADVISOR_TIMEOUT_MS, 240_000)
  assert.equal(PLAN_ADVISOR_TIMEOUT_MS, 240_000)
  assert.deepEqual(ADVISORY_LENS_IDS, ['technical', 'security', 'domain', 'delivery'])
  assert.equal(ADVISORY_LENSES.technical.title, 'Architecture & Trade-offs')
  assert.equal(ADVISORY_LENSES.security.title, 'Risk & Edge-cases')
  assert.equal(ADVISORY_LENSES.domain.title, 'Domain & UX')
  assert.equal(ADVISORY_LENSES.delivery.title, 'Execution & Process')

  // Host schema compatibility (must not throw in DSH ToolsService).
  assertSupportedJsonSchema(ADVISORY_OUTPUT_SCHEMA)
  const sample = makeFullAdvisoryPayload()
  assert.deepEqual(validateJsonSchemaValue(ADVISORY_OUTPUT_SCHEMA, sample), [])
})

test('ADR-0014 advisory: selectAdvisorLenses adapts to project/plan signals and explicit focus across all 4 lenses', () => {
  // Small focused code plan -> technical (1 lens)
  const smallCode = selectAdvisorLenses({
    title: 'Fix util helper',
    objective: 'Fix string helper edge case',
    tasks: [{ id: 't1', mode: 'worktree', write_scopes: ['src/util.js'], subject: 'Update util.js' }],
  })
  assert.deepEqual(smallCode.lenses, ['technical'])
  assert.equal(smallCode.mode, 'auto')
  assert.equal(smallCode.weights.technical, 1)

  // Large multi-milestone plan (>=6 tasks or >=2 milestones) -> activates delivery
  const deliveryPlan = selectAdvisorLenses({
    title: 'Multi-milestone rollout',
    objective: 'Migrate worker settlement in 2 milestones',
    milestones: [{ id: 'M1', title: 'Core' }, { id: 'M2', title: 'Wiring' }],
    tasks: Array.from({ length: 6 }, (_, i) => ({
      id: `t${i + 1}`,
      milestone_id: i < 3 ? 'M1' : 'M2',
      mode: 'worktree',
      write_scopes: [`src/f${i}.js`],
      subject: `Task ${i + 1}`,
    })),
  })
  assert.ok(deliveryPlan.lenses.includes('delivery'), `expected delivery lens in ${deliveryPlan.lenses}`)
  assert.ok(deliveryPlan.lenses.length <= 2)

  // Security / auth / containment signals -> activates security
  const securityPlan = selectAdvisorLenses({
    title: 'Harden OAuth token guard',
    objective: 'Enforce strict containment and credential checks in guard.js',
    tasks: [{ id: 't1', mode: 'worktree', write_scopes: ['guard.js'], subject: 'Block credential leaks' }],
    capabilities: { tool_groups: ['mcp:frida'] },
  })
  assert.ok(securityPlan.lenses.includes('security'), `expected security lens in ${securityPlan.lenses}`)

  // Domain / UI / i18n signals -> activates domain
  const domainPlan = selectAdvisorLenses(
    {
      title: 'WebUI panel i18n update',
      objective: 'Improve user workflow and EN/VI parity on PlanReviewPanel',
      tasks: [{ id: 't1', mode: 'worktree', write_scopes: ['client-src/55-plan-and-agents.js'], subject: 'Update WebUI panel UX' }],
    },
    { repoFingerprint: { ecosystems: ['vite'], topEntries: ['client-src', 'locale'] } },
  )
  assert.ok(domainPlan.lenses.includes('domain'), `expected domain lens in ${domainPlan.lenses}`)

  // Explicit user/lead lens focus using human labels & canonical IDs
  const explicit = selectAdvisorLenses(
    { tasks: [{ id: 't1', mode: 'worktree', write_scopes: ['a.js'] }] },
    { lenses: ['Risk & Edge-cases', 'Domain & UX'] },
  )
  assert.equal(explicit.mode, 'explicit')
  assert.deepEqual(explicit.lenses, ['security', 'domain'])
  assert.equal(explicit.weights.security, 1)
  assert.equal(explicit.weights.domain, 1)

  // 'all' activates all 4 lenses
  const allLenses = selectAdvisorLenses({}, { lenses: 'all' })
  assert.equal(allLenses.mode, 'all')
  assert.deepEqual(allLenses.lenses, ['technical', 'security', 'domain', 'delivery'])
})

// ---------------------------------------------------------------------------
// 2. Check #7: Milestone & Task Sizing + Verifier Alignment
// ---------------------------------------------------------------------------

test('ADR-0014 Check #7: detects mega-milestones (>7 tasks/assertions or >35-40% share), >4-file tasks, and verifier mismatches', () => {
  const megaPlan = {
    title: 'Mega-Milestone & Mismatch Plan',
    objective: 'Catch Check #7 sizing and verifier alignment hazards',
    milestones: [
      { id: 'M1', title: 'Everything' },
      { id: 'M2', title: 'Tiny Tail' },
      { id: 'M3', title: 'Pack' },
    ],
    tasks: [
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `t${i + 1}`,
        milestone_id: 'M1',
        mode: 'worktree',
        write_scopes: i === 0 ? ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'] : [`f${i}.js`],
        subject: `Work ${i + 1}`,
      })),
      { id: 't9', milestone_id: 'M2', mode: 'worktree', write_scopes: ['m2.js'], subject: 'Tail' },
      { id: 't10', milestone_id: 'M3', mode: 'worktree', write_scopes: ['m3.js'], subject: 'Pack' },
    ],
    assertions: [
      {
        id: 'REG-001',
        milestone_id: 'M1',
        verifier: 'scrutiny',
        verify_hint: 'pnpm install && node --test test/all.test.js && npm pack --dry-run',
        description: 'Run full package verification suite',
      },
      {
        id: 'DOC-001',
        milestone_id: 'M2',
        verifier: 'user_testing',
        verify_hint: 'Inspect README.md diff only (read-only audit)',
        description: 'Verify docs comments',
      },
    ],
  }

  const sizing = inspectPlanSizingSignals(megaPlan)
  assert.equal(sizing.hasSignals, true)
  assert.equal(sizing.megaMilestones.length, 1)
  assert.equal(sizing.megaMilestones[0].milestoneId, 'M1')
  assert.ok(sizing.megaMilestones[0].reasons.some(r => r.includes('>7')))
  assert.equal(sizing.oversizedTasks.length, 1)
  assert.equal(sizing.oversizedTasks[0].taskId, 't1')
  assert.equal(sizing.oversizedTasks[0].fileCount, 5)
  assert.ok(sizing.verifierMismatches.some(m => m.assertionId === 'REG-001' && m.kind === 'scrutiny_shell_mismatch'))
  assert.ok(sizing.verifierMismatches.some(m => m.assertionId === 'DOC-001' && m.kind === 'user_testing_static_mismatch'))

  // Prompt surfaces Check #1-#7, all 4 lens titles/names, 5 output blocks, and Check #7 telemetry
  const prompt = buildPlanAdvisorPrompt(megaPlan, {
    catalog: {
      toolGroups: [{ id: 'core-read', hardDenied: false }],
      skills: [{ name: 'tdd-workflow' }],
      experts: [{ slug: 'backend-architect', division: 'engineering', conflict: false }],
    },
  })
  assert.match(prompt, /7\. \*\*Milestone & Task Sizing \+ Verifier Alignment\*\*/)
  assert.match(prompt, /Check #7 Pre-Computed Sizing & Verifier Telemetry/)
  assert.match(prompt, /Mega-milestone "M1"/)
  assert.match(prompt, /Oversized task "t1" touches 5 write_scopes \(>4\)/)
  assert.match(prompt, /REG-001/)
  assert.match(prompt, /backend-architect/)
  assert.match(prompt, /Executive Assessment/)
  assert.match(prompt, /Strengths & Sound Choices/)
  assert.match(prompt, /Gaps, Risks & Blind Spots/)
  assert.match(prompt, /Trade-offs & Alternatives/)
  assert.match(prompt, /Concrete Revisions & Additions/)

  // Also test >35-40% concentration when task count <= 7 in a 3-milestone plan
  const concentrated3Ms = inspectPlanSizingSignals({
    milestones: [
      { id: 'M1', title: 'M1' },
      { id: 'M2', title: 'M2' },
      { id: 'M3', title: 'M3' },
    ],
    tasks: [
      { id: 't1', milestone_id: 'M1', mode: 'worktree', write_scopes: ['a.js'] },
      { id: 't2', milestone_id: 'M1', mode: 'worktree', write_scopes: ['b.js'] },
      { id: 't3', milestone_id: 'M1', mode: 'worktree', write_scopes: ['c.js'] },
      { id: 't4', milestone_id: 'M1', mode: 'worktree', write_scopes: ['d.js'] },
      { id: 't5', milestone_id: 'M2', mode: 'worktree', write_scopes: ['e.js'] },
      { id: 't6', milestone_id: 'M3', mode: 'worktree', write_scopes: ['f.js'] },
    ],
  })
  assert.equal(concentrated3Ms.megaMilestones.length, 1)
  assert.equal(concentrated3Ms.megaMilestones[0].milestoneId, 'M1')
  assert.equal(concentrated3Ms.megaMilestones[0].taskSharePct, 67)
})

// ---------------------------------------------------------------------------
// 3. 5 Advisory Output Blocks + Backward-Compatible `issues`/`suggestions`
// ---------------------------------------------------------------------------

test('ADR-0014 advisory: parsePlanAdvisorOutput normalizes all 5 output blocks and projects legacy issues/suggestions', () => {
  const full = parsePlanAdvisorOutput({
    stopReason: 'completed',
    structured: makeFullAdvisoryPayload({
      verdict: 'REVISE',
      critical_findings: [
        {
          area: 'verifier',
          lens: 'Execution & Process',
          message: 'REG-001 uses scrutiny for pnpm test',
          evidence: 'assertions[0].verifier === "scrutiny"',
        },
      ],
    }),
  })
  assert.ok(full)
  assert.equal(full.verdict, 'REVISE')
  assert.equal(full.confidence, 'high')
  assert.equal(full.stance, 'SUGGEST_IMPROVEMENTS')
  assert.deepEqual(full.lensesApplied, ['technical', 'delivery'])
  assert.equal(full.strengths.length, 2)
  assert.equal(full.gaps.length, 1)
  assert.equal(full.gaps[0].missingItem, 'Negative-path token expiry test')
  assert.deepEqual(full.gapsToAdd, full.gaps)
  assert.equal(full.risks.length, 1)
  assert.equal(full.risks[0].category, 'delivery')
  assert.equal(full.tradeoffs.length, 1)
  assert.deepEqual(full.adjustmentsAndTradeoffs, full.tradeoffs)
  assert.equal(full.recommendations.length, 1)
  assert.equal(full.recommendations[0].category, 'sizing')
  assert.equal(full.recommendedResources.length, 1)
  assert.equal(full.challengeQuestions.length, 1)
  assert.equal(full.criticalFindings[0].lens, 'delivery')
  assert.ok(full.issues.some(i => i.includes('REG-001 uses scrutiny')))
  assert.ok(full.issues.some(i => i.includes('expired session tokens')))
  assert.ok(full.suggestions.some(s => s.includes('Split M1')))
  assert.ok(full.suggestions.some(s => s.includes('mission_git_inspect')))

  // Backward-compatible parse of legacy 6-field payload
  const legacyParsed = parsePlanAdvisorOutput({
    verdict: 'APPROVE',
    summary: 'All verified',
    verified_paths: ['README.md'],
    critical_findings: [],
    warnings: [],
    open_questions: [],
  })
  assert.equal(legacyParsed.verdict, 'APPROVE')
  assert.equal(legacyParsed.confidence, 'high')
  assert.equal(legacyParsed.stance, 'ENDORSE')
  assert.deepEqual(legacyParsed.issues, [])
  assert.deepEqual(legacyParsed.suggestions, [])
})

// ---------------------------------------------------------------------------
// 4. Host Invariants: Zero-Steer + mission:wrapup-notice (order: 660, required: true)
// ---------------------------------------------------------------------------

test('ADR-0014 host invariants: runPlanAdvisor NEVER calls steer()/followup() and injects mission:wrapup-notice (order 660, required: true)', async t => {
  const { base, repoDir } = makeGitRepo()
  const root = new Context()
  root.plugin(SystemPrompt, {})
  root.plugin(ToolsService)
  let appCtx = null
  root.plugin({
    inject: ['systemPrompt', 'tools'],
    apply(injected) { appCtx = injected },
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.ok(appCtx, 'Cordis systemPrompt/tools context must initialize')
  appCtx.tools.setExecutor({
    sections: [],
    describe: defs => ({
      schemas: defs.map(d => ({ name: d.name, description: d.description, parameters: d.parameters })),
    }),
    execute: async () => [],
  })

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const childSteers = []
    const childFollowups = []
    let resolveChild = null
    const childPromise = new Promise(resolve => { resolveChild = resolve })

    const childKey = { id: 'advisor-wrapup-1' }
    const childScope = createScope(appCtx, childKey)
    childScope.ctx.systemPrompt.suppressRuntimeContext()
    childScope.ctx.systemPrompt.context({ name: 'optional:noise', order: 100, text: () => 'noise' })

    const childAgent = {
      id: 'advisor-wrapup-1',
      ctx: childScope.ctx,
      steer: msg => childSteers.push(msg),
      followup: msg => childFollowups.push(msg),
    }

    let dispatchedSpec = null
    const { svc, agent, events } = makeUnitAdvisorSvc({
      repoDir,
      config: { workerPool: [workerRoute] },
      ctxExtra: {
        agents: {
          get: id => (id === 'advisor-wrapup-1' ? childAgent : (id === agent.session.id ? agent : undefined)),
        },
      },
      startActivation: async spec => {
        dispatchedSpec = spec
        return {
          childId: 'advisor-wrapup-1',
          name: spec.name,
          agent: childAgent,
          result: childPromise,
          dispose: async () => { events.disposedActivations++ },
        }
      },
    })

    const runPromise = runPlanAdvisor(
      svc,
      agent,
      {
        title: 'Wrap-up invariant check',
        objective: 'Verify passive mission:wrapup-notice without steer',
        tasks: [{ id: 't1', mode: 'worktree', write_scopes: ['README.md'], subject: 'Update README' }],
      },
      new AbortController().signal,
      { timeoutMs: 60_000 },
    )

    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r))
    assert.ok(dispatchedSpec)
    assert.deepEqual(dispatchedSpec.outputSchema, ADVISORY_OUTPUT_SCHEMA)
    assert.equal(events.trackedJobs[0].hasOutputSchema, true)

    // Verify mission:wrapup-notice registered with order 660 and required: true, surviving suppressRuntimeContext()
    const initialAsm = await childScope.ctx.systemPrompt.assemble({ scope: childKey })
    assert.equal(initialAsm.contexts.some(c => c.name === 'optional:noise'), false)
    const noticeCtx = initialAsm.contexts.find(c => c.name === 'mission:wrapup-notice')
    assert.ok(noticeCtx, 'mission:wrapup-notice must be registered')
    assert.equal(noticeCtx.text, '')

    // Advance past soft wrap-up threshold (72% of 60_000 = 43_200) -> NO steer/followup, context updates!
    t.mock.timers.tick(44_000)
    assert.equal(childSteers.length, 0, 'outputSchema advisor MUST NEVER call steer()')
    assert.equal(childFollowups.length, 0, 'outputSchema advisor MUST NEVER call followup()')
    const refreshedAsm = childScope.ctx.systemPrompt.refreshContext(initialAsm, { scope: childKey })
    const refreshedNotice = refreshedAsm.contexts.find(c => c.name === 'mission:wrapup-notice')
    assert.ok(refreshedNotice && refreshedNotice.text.includes('structured_output'))

    resolveChild({
      stopReason: 'completed',
      structured: makeFullAdvisoryPayload({ verdict: 'APPROVE', stance: 'ENDORSE', critical_findings: [] }),
    })
    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r))
    const result = await runPromise
    assert.equal(result.ok, true)
    assert.equal(result.verdict, 'APPROVE')
    assert.equal(result.stance, 'ENDORSE')
    assert.equal(childSteers.length, 0)
    assert.equal(childFollowups.length, 0)

    await childScope.dispose()
  } finally {
    t.mock.timers.reset()
    await root.fiber.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. planning-orchestrator.js: advisory persistence & cancelInFlightAdvisor fix
// ---------------------------------------------------------------------------

test('ADR-0014 orchestrator: supports advisory jobs, additive advisory/lastAdvisory persistence, and cancels ONLY user reason as advisor_cancelled', async () => {
  let plan = null
  const persisted = []
  const lead = { session: { id: 'sess-adv-orch' } }
  const ports = {
    now: () => 1_700_000_000_000,
    ctx: { get: () => undefined },
    getPlan: () => plan,
    persist: (_a, p) => persisted.push(p),
    isCurrentPlan: () => true,
    isMissionLead: () => true,
    findMissionChild: () => null,
    findPlanForTrackedChild: () => plan,
    findAgentForPlan: () => lead,
    artifactsFor: () => null,
    safeConfigSnapshot: () => ({ planningResearchTimeoutMs: 300_000 }),
    cwdOf: () => '/repo',
    resolveRootCwdForSession: () => '/repo',
  }

  const advisorCalls = []
  const criticCalls = []
  const orch = createPlanningOrchestrator({
    ports,
    runAdvisor: async (_agent, _candidate, _sig, opts) => {
      advisorCalls.push(opts)
      return makeFullAdvisoryPayload({ verdict: 'APPROVE' })
    },
    runCritic: async (_agent, _candidate, _sig, opts) => {
      criticCalls.push(opts)
      return { ok: true, verdict: 'APPROVE_WITH_NOTES', summary: 'legacy critic fallback' }
    },
  })

  plan = {
    phase: 'planning',
    approved: false,
    paused: false,
    planningState: 'advising',
    planningBlockedReason: null,
    inFlightReview: false,
    inFlightCritic: false,
    inFlightAdvisor: false,
    pendingAskInFlight: false,
    jobs: new Set(),
    pendingReview: {
      candidatePlanHash: 'a'.repeat(64),
      proposal: { title: 'Test' },
      status: 'resumable',
    },
    planningStats: { researchRuns: 1 },
  }

  // runPlanAdvisor routes to runAdvisor, and mode='critic' falls back to runCritic
  const advOut = await orch.runPlanAdvisor(lead, { planHash: 'a'.repeat(64) }, undefined, { mode: 'advise' })
  assert.equal(advOut.verdict, 'APPROVE')
  assert.equal(advisorCalls.length, 1)

  const legacyOut = await orch.runPlanAdvisor(lead, { planHash: 'a'.repeat(64) }, undefined, { mode: 'critic' })
  assert.equal(legacyOut.verdict, 'APPROVE_WITH_NOTES')
  assert.equal(criticCalls.length, 1)

  // Additive advisory / lastAdvisory alongside legacy lastCritic / advisoryCritic
  const parsed = parsePlanAdvisorOutput(makeFullAdvisoryPayload())
  const recorded = orch.recordAdvisoryOutcome(lead, plan, parsed, {
    candidatePlanHash: 'a'.repeat(64),
    reportName: 'advisory-r1-pa1.md',
    elapsedMs: 1200,
    incrementLoop: false,
  })
  assert.equal(recorded.verdict, 'APPROVE_WITH_NOTES')
  assert.equal(plan.advisory.reportName, 'advisory-r1-pa1.md')
  assert.equal(plan.planningStats.lastAdvisory.stance, 'SUGGEST_IMPROVEMENTS')
  assert.equal(plan.planningStats.lastCritic.verdict, 'APPROVE_WITH_NOTES')
  assert.equal(plan.pendingReview.advisory.reportName, 'advisory-r1-pa1.md')
  assert.deepEqual(plan.pendingReview.advisory.lensesApplied, ['technical', 'delivery'])
  assert.equal(plan.pendingReview.advisoryCritic.verdict, 'APPROVE_WITH_NOTES')
  assert.equal(plan.planningStats.advisorRuns, 1)
  assert.equal(plan.planningStats.criticRuns, 1)

  // noteLeadTurnEnded exempts advising & planning_advisor jobs
  plan.jobs.add({ role: 'planning_advisor', ctrl: new AbortController() })
  orch.noteLeadTurnEnded(lead)
  assert.equal(plan.planningState, 'advising')

  // Internal/superseded/approved/cleanup cancellations MUST NOT mark advisor_cancelled or critic_cancelled!
  for (const internalReason of ['superseded', 'repropose', 'approved', 'cleared', 'disposed', 'goal_edited', 'stale', 'cancelled']) {
    const jobCtrl = new AbortController()
    plan.planningState = 'advising'
    plan.planningBlockedReason = null
    plan.jobs = new Set([{ role: 'planning_advisor', ctrl: jobCtrl }])
    const p = new Promise(() => {})
    orch.trackAdvisoryJob(lead, plan, p, 'a'.repeat(64))
    assert.equal(orch.hasInFlightAdvisor(lead), true)
    assert.equal(orch.hasInFlightCritic(lead), true)

    const didCancel = orch.cancelInFlightAdvisor(lead, internalReason)
    assert.equal(didCancel, true)
    assert.equal(jobCtrl.signal.aborted, true)
    assert.equal(plan.planningState, 'drafting')
    assert.equal(plan.inFlightAdvisor, false)
    assert.equal(plan.inFlightCritic, false)
    assert.equal(plan.planningBlockedReason, null, `reason="${internalReason}" must NOT taint planningBlockedReason`)
  }

  // Explicit reason === 'user' MUST set planningBlockedReason = 'advisor_cancelled' (and cancelInFlightCritic alias also honors it!)
  plan.planningState = 'critiquing'
  plan.planningBlockedReason = null
  plan.jobs = new Set([{ role: 'planning_critic', ctrl: new AbortController() }])
  orch.trackAdvisoryCritic(lead, plan, new Promise(() => {}), 'a'.repeat(64))
  const userCancelled = orch.cancelInFlightCritic(lead, 'user')
  assert.equal(userCancelled, true)
  assert.equal(plan.planningState, 'drafting')
  assert.equal(plan.planningBlockedReason, 'advisor_cancelled')
})

// ---------------------------------------------------------------------------
// 6. Legacy shim re-exports sanity check
// ---------------------------------------------------------------------------

test('ADR-0014 shim: plan-critic.js re-exports work alongside plan-advisor.js', () => {
  assert.equal(typeof runPlanCritic, 'function')
  assert.equal(typeof buildPlanCriticPrompt, 'function')
  assert.equal(typeof parsePlanCriticOutput, 'function')
  assert.equal(PLAN_CRITIC_TIMEOUT_MS, ADVISOR_TIMEOUT_MS)
  assert.equal(PLAN_CRITIC_OUTPUT_SCHEMA.additionalProperties, false)
})

test('ADR-0014 integration: honors models.js advisor route, advisorTimeoutMs, and advisorLenses config aliases', async () => {
  const { base, repoDir } = makeGitRepo('mission-adr0014-cfg-')
  try {
    const modelsMod = await import('../models.js')
    const lensRes = selectAdvisorLenses(
      { tasks: [{ id: 't1', mode: 'worktree', write_scopes: ['a.js'] }] },
      { lenses: ['architecture', 'scope', 'testability', 'security'] },
    )
    assert.deepEqual(lensRes.lenses, ['technical', 'delivery', 'security'])

    const advisorRoute = { provider: 'q', model: 'advisor-dedicated-1' }
    const seenRoutes = []
    const { svc, agent } = makeUnitAdvisorSvc({
      repoDir,
      config: {
        advisor: advisorRoute,
        advisorTimeoutMs: 75_000,
        advisorLenses: ['architecture', 'scope'],
      },
      dispatch: async spec => {
        seenRoutes.push(spec.route)
        assert.match(spec.prompt, /selectedLenses=\[technical, delivery\]/)
        return {
          childId: spec.childId,
          name: spec.name,
          result: Promise.resolve({
            stopReason: 'completed',
            structured: makeFullAdvisoryPayload({
              verdict: 'APPROVE',
              stance: 'ENDORSE',
              lenses_applied: ['technical', 'delivery'],
            }),
          }),
          dispose: async () => {},
        }
      },
    })
    assert.equal(modelsMod.DEFAULT_ADVISOR_TIMEOUT_MS, 240_000)
    const out = await runPlanAdvisor(svc, agent, {
      title: 'Config parity check',
      objective: 'Verify advisor route and lenses config',
      tasks: [{ id: 't1', mode: 'worktree', write_scopes: ['README.md'], subject: 'Update docs' }],
    }, new AbortController().signal)
    assert.equal(out.ok, true)
    assert.equal(out.verdict, 'APPROVE')
    assert.deepEqual(seenRoutes, [advisorRoute])
    assert.equal(out.modelLabel, `${advisorRoute.provider}/${advisorRoute.model}`)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0014 cross-layer seam regression: full 5-block Advisory round-trip, validator PASS_WITH_NOTES + findings, 4-lens parity, and single wrap-up calculator', async () => {
  const modelsMod = await import('../models.js')
  const workerMod = await import('../worker-runner.js')
  const stateMod = await import('../state.js')
  const projectionMod = await import('../projection.js')
  const planReviewMod = await import('../plan-review.js')
  const orchMod = await import('../planning-orchestrator.js')

  // 1. Canonical 4 lenses & single wrap-up calculator across models.js <-> worker-runner.js
  assert.deepEqual([...modelsMod.ADVISOR_LENSES].sort(), [...ADVISORY_LENS_IDS].sort())
  assert.deepEqual(modelsMod.readAdvisorLenses(['technical', 'delivery', 'architecture', 'scope']), ['technical', 'delivery'])
  assert.equal(workerMod.computeWorkerSoftWrapUpAtMs, modelsMod.computeWorkerSoftWrapUpAtMs)
  for (const [timeout, lead] of [[1_200_000, 240_000], [1_200_000, 0], [200_000, 240_000], [600_000, 240_000]]) {
    assert.equal(workerMod.computeWorkerSoftWrapUpAtMs(timeout, lead), modelsMod.computeWorkerSoftWrapUpAtMs(timeout, lead))
  }

  // 2. End-to-end 5-block Advisory payload survives orchestrator -> state serialize/hydrate -> projection -> PlanReviewMarkdown -> client UI formatters
  const rawParsed = parsePlanAdvisorOutput({
    verdict: 'APPROVE_WITH_NOTES',
    summary: 'Plan addresses core seam cleanly.',
    confidence: 'high',
    stance: 'SUGGEST_IMPROVEMENTS',
    lenses_applied: ['technical', 'delivery'],
    verified_paths: ['models.js', 'state.js'],
    critical_findings: [],
    warnings: ['Verify reload path'],
    open_questions: ['Rotate token window?'],
    strengths: ['Deterministic gate execution', 'Clean additive v4 persistence'],
    gaps_to_add: [{
      area: 'rollback',
      missing_item: 'No corrupted snapshot fallback check',
      impact: 'high',
      suggested_addition: 'Add malformed snapshot test case',
    }],
    risks: [{
      category: 'delivery',
      severity: 'medium',
      risk: 'Parallel lock contention during fix batch',
      mitigation: 'Enforce disjoint write_scopes lock',
    }],
    challenge_questions: ['What happens if pendingReview reloads after restart?'],
    adjustments_and_tradeoffs: [{
      target: 'M1',
      current_plan: 'Truncate nested advisory fields',
      proposed_alternative: 'Preserve structured objects end-to-end',
      pros: ['Full WebUI visibility'],
      cons: ['Slightly larger wire payload'],
      recommendation: 'Preserve bounded structured objects',
    }],
    recommendations: [{
      category: 'sizing',
      target: 'M1',
      action: 'Split UI changes into M2',
      rationale: 'Keeps milestone <= 4 tasks',
      priority: 'should',
    }],
    recommended_resources: [{
      kind: 'pattern',
      name: 'Additive Schema Projection',
      reason: 'Preserves v4 backward compatibility',
    }],
  })
  const planHash = 'b'.repeat(64)
  const plan = {
    id: 'm-cross-layer',
    sessionId: 'sess-cross',
    objective: 'End-to-end regression',
    phase: 'planning',
    approved: false,
    generation: 1,
    epoch: 1,
    jobs: new Set(),
    pendingReview: { candidatePlanHash: planHash, status: 'resumable', proposal: { title: 'P', summary: 'S' } },
  }
  const orch = orchMod.createPlanningOrchestrator({
    ports: {
      now: () => Date.UTC(2026, 11, 15, 12, 0, 0),
      persist: () => {},
      isCurrentPlan: () => true,
      getPlan: () => plan,
      safeConfigSnapshot: () => ({}),
      cwdOf: () => '/tmp',
    },
  })
  orch.recordAdvisoryOutcome({ session: { id: 'sess-cross' } }, plan, rawParsed, {
    candidatePlanHash: planHash,
    reportName: 'critic-r1-demo.md',
    elapsedMs: 1200,
    incrementLoop: true,
    persistResult: false,
  })

  const snap = stateMod.serializePlan(plan, { now: () => 5000 })
  const hydrated = stateMod.hydratePlan(snap, { now: () => 6000 })
  const lastAdv = hydrated.planningStats.lastAdvisory
  assert.equal(lastAdv.reportName, 'critic-r1-demo.md')
  assert.deepEqual(lastAdv.strengths, ['Deterministic gate execution', 'Clean additive v4 persistence'])
  assert.equal(lastAdv.gapsToAdd[0].missingItem, 'No corrupted snapshot fallback check')
  assert.equal(lastAdv.gapsToAdd[0].suggestedAddition, 'Add malformed snapshot test case')
  assert.equal(lastAdv.adjustmentsAndTradeoffs[0].target, 'M1')
  assert.equal(lastAdv.adjustmentsAndTradeoffs[0].proposedAlternative, 'Preserve structured objects end-to-end')
  assert.equal(lastAdv.risks[0].category, 'delivery')
  assert.equal(lastAdv.risks[0].severity, 'medium')

  const wire = projectionMod.buildMissionWireView(hydrated)
  const wireAdv = wire.planningStats.lastAdvisory
  assert.equal(JSON.stringify(wire).includes('[object Object]'), false, 'wire projection must never stringify objects into [object Object]')
  assert.equal(wireAdv.reportName, 'critic-r1-demo.md')
  assert.equal(wireAdv.gapsToAdd[0].missingItem, 'No corrupted snapshot fallback check')
  assert.equal(wire.pendingReview.advisory.topGaps[0].suggestedAddition, 'Add malformed snapshot test case')
  assert.equal(wire.pendingReview.advisory.topTradeoffs[0].proposedAlternative, 'Preserve structured objects end-to-end')
  assert.equal(wire.pendingReview.advisory.topRisks[0].severity, 'medium')

  const md = planReviewMod.buildPlanReviewMarkdown({
    title: 'Cross-Layer Plan',
    objective: plan.objective,
    summary: 'Summary',
    tasks: [{ id: 't1', subject: 's', description: 'd', milestoneId: 'M1', mode: 'readonly', blockedBy: [], writeScopes: [] }],
    lastAdvisory: lastAdv,
    live: {
      lead: { provider: 'p', model: 'lead' },
      worker: { provider: 'p', model: 'worker' },
      validator: { provider: 'p', model: 'val' },
      workerPoolConfigured: false,
      maxWorkers: 2,
      maxValidationRounds: 3,
      advisorMode: 'advisory',
    },
    displayNames: {},
  })
  assert.match(md, /Điểm mạnh \/ Lựa chọn tốt \(Strengths\)/)
  assert.match(md, /Deterministic gate execution/)
  assert.match(md, /No corrupted snapshot fallback check/)
  assert.match(md, /Preserve structured objects end-to-end/)
  assert.match(md, /Split UI changes into M2/)

  // 3. buildValidatorPrompt lists `findings` and ADR-0014 P2_EDGE_NOTE PASS_WITH_NOTES rule
  const vPrompt = planReviewMod.buildValidatorPrompt({
    objective: 'Check findings guidance',
    tasks: [{ id: 't1', subject: 's', mode: 'readonly', status: 'completed', blockedBy: [] }],
    validationContract: [{ id: 'A1', description: 'pass', verifier: 'scrutiny', required: true }],
  }, { inlineReport: 'All good.' })
  assert.match(vPrompt, /findings/)
  assert.match(vPrompt, /P0_CONTRACT/)
  assert.match(vPrompt, /P2_EDGE_NOTE/)
})
