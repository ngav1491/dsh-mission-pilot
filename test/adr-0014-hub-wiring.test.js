import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const {
  apply,
  createController,
  missionProjectionDefinition,
  runPlanAdvisor,
  ADVISORY_OUTPUT_SCHEMA,
} = await import('../index.js')
const { buildMissionWireView } = await import('../projection.js')
const {
  MISSION_ADVISE_PLAN,
  MISSION_CRITIC_PLAN,
  MISSION_DISPATCH,
  MISSION_VALIDATE,
  MISSION_PLANNING_POLICY,
  registerMissionTools,
} = await import('../tools.js')
const {
  MISSION_LEAD_PLANNING_TOOLS,
  MISSION_LEAD_TOOLS,
  PLANNING_ADVISOR_BASE_TOOLS,
  PLANNING_CRITIC_BASE_TOOLS,
  buildRoleAllowlist,
} = await import('../capabilities.js')
const {
  ADVISOR_PORT_KEYS,
  CRITIC_PORT_KEYS,
  SESSION_LIFECYCLE_PORT_KEYS,
} = await import('../ports.js')
const { REVIEW_QUESTION_ID, APPROVE_LABEL } = await import('../plan-review.js')

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function makeGitRepo(prefix = 'mp-hub-wiring-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  mkdirSync(join(repoDir, 'node_modules', 'demo-dep'), { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8')
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8')
  writeFileSync(join(repoDir, 'src', 'app.js'), 'export const app = 1\n', 'utf8')
  writeFileSync(join(repoDir, 'node_modules', 'demo-dep', 'index.js'), 'module.exports = {}\n', 'utf8')
  git(repoDir, 'init', '-q', '-b', 'master')
  git(repoDir, 'config', 'user.email', 'test@example.com')
  git(repoDir, 'config', 'user.name', 'Test User')
  git(repoDir, 'add', '.gitignore', 'README.md', 'src/app.js')
  git(repoDir, 'commit', '-q', '-m', 'init baseline')
  return { base, repoDir, stateDir }
}

async function waitFor(predicate, { timeoutMs = 2_000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(r => setTimeout(r, intervalMs))
  }
  return Boolean(predicate())
}

function makeHubHarness({
  repoDir,
  stateDir,
  config = {},
  planCritic = undefined,
  onAsk = undefined,
  onGoalBlock = undefined,
} = {}) {
  const events = {
    promptContexts: new Map(),
    steers: [],
    followups: [],
    dispatched: [],
    goalOps: [],
  }
  const leadAgent = {
    id: 'lead-hub-1',
    name: 'lead-hub',
    session: { id: 'sess-hub-1', header: { id: 'sess-hub-hdr-1' } },
    model: { current: () => ({ provider: 'p', model: 'lead-1' }) },
    followup: msg => { events.followups.push(msg) },
  }
  const childAgents = new Map()
  const liveIds = new Set([leadAgent.id])
  let controlRef = null

  const ctx = {
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
    get(name) {
      if (name === 'workingDirectory') {
        return {
          get(session) {
            if (session?.id === leadAgent.session.id) return repoDir
            for (const c of childAgents.values()) {
              if (c.session?.id === session?.id) return c.cwd || repoDir
            }
            return repoDir
          },
        }
      }
      if (name === 'agents') {
        return {
          get(id) {
            if (id === leadAgent.id || id === leadAgent.session.id) return leadAgent
            return childAgents.get(id) ?? null
          },
        }
      }
      if (name === 'subagents') {
        return {
          rootOf: a => (a === leadAgent ? leadAgent : (childAgents.has(a?.id) ? leadAgent : a)),
          isLive: a => liveIds.has(a?.id),
          interrupt: () => {},
        }
      }
      if (name === 'agentTeams') {
        return { isEnabled: () => true, setEnabled: async () => {}, listTasks: () => [] }
      }
      if (name === 'modelSelector') {
        return { get: async () => ({ provider: 'p', model: 'lead-1' }) }
      }
      if (name === 'llm') {
        return { resolveCallConfig: async route => ({ ...route }) }
      }
      if (name === 'sessionProjections') {
        return { publish: async () => {} }
      }
      if (name === 'userQuestions') {
        return {
          ask: async req => (typeof onAsk === 'function'
            ? onAsk(req)
            : { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }),
        }
      }
      if (name === 'goals') {
        return {
          get: () => ({ id: 'goal-hub-1', revision: 1, phase: 'active' }),
          start: (_a, p) => {
            events.goalOps.push({ op: 'start', ...p })
            return { id: 'goal-hub-1', revision: 1, phase: 'active', activation: 'armed' }
          },
          disarm: (_a, g) => { events.goalOps.push({ op: 'disarm', ...g }); return { ...g, activation: 'disarmed' } },
          block: (_a, g) => {
            events.goalOps.push({ op: 'block', ...g })
            onGoalBlock?.(g)
            return { ...g, phase: 'blocked' }
          },
          resume: (_a, g) => { events.goalOps.push({ op: 'resume', ...g }); return { ...g, phase: 'active' } },
          pause: (_a, g) => { events.goalOps.push({ op: 'pause', ...g }); return { ...g, phase: 'paused' } },
          complete: (_a, g) => { events.goalOps.push({ op: 'complete', ...g }); return { ...g, phase: 'completed' } },
          clear: () => {},
        }
      }
      return undefined
    },
  }

  const control = createController(ctx, {
    lead: { provider: 'p', model: 'lead-1' },
    worker: { provider: 'p', model: 'worker-1' },
    validator: { provider: 'p', model: 'validator-1' },
    ...config,
  }, {
    stateDir,
    planCritic,
    dispatch: async (_ctx, _invocation, opts = {}) => {
      events.dispatched.push(opts)
      const childId = opts.childId ?? `child-${events.dispatched.length}`
      const childPromptContexts = new Map()
      const childAgent = {
        id: childId,
        name: opts.name ?? 'child',
        cwd: opts.cwd ?? repoDir,
        session: { id: childId },
        steer: msg => { events.steers.push({ childId, msg }) },
        ctx: {
          systemPrompt: {
            context(spec) {
              childPromptContexts.set(spec.name, spec)
              events.promptContexts.set(childId, childPromptContexts)
              return () => { childPromptContexts.delete(spec.name) }
            },
          },
        },
      }
      childAgents.set(childId, childAgent)
      liveIds.add(childId)
      await controlRef.onAgentCreated({ agent: childAgent })
      return {
        childId,
        agent: childAgent,
        result: new Promise(() => {}),
        dispose: async () => { liveIds.delete(childId) },
      }
    },
  })
  controlRef = control
  return { control, leadAgent, childAgents, events }
}

function validProposal(overrides = {}) {
  return {
    title: 'Hub Wiring Sample Mission',
    summary: 'Verified src/app.js entrypoint and isolated test layout cleanly.',
    design_options: [
      { title: 'Option A', summary: 'Isolated module helper', pros: ['Clean'], cons: ['None'], chosen: true },
      { title: 'Option B', summary: 'Inline edit', pros: ['Fast'], cons: ['Coupled'], chosen: false },
    ],
    risks: [{ risk: 'Scope drift', mitigation: 'Check write_scopes strictly' }],
    clarifications: { status: 'locked_spec', decisions: ['Keep baseline API'], assumptions: [] },
    assertions: [
      {
        id: 'A1',
        description: 'App exports expected baseline constant without syntax error',
        verify_hint: 'node -e "import(\'./src/app.js\')"',
        verifier: 'user_testing',
        required: true,
      },
    ],
    tasks: [
      {
        id: 't1',
        subject: 'Update src/app.js baseline',
        description: 'Files: src/app.js. Export updated app value and verify clean imports without breaking existing consumers. Run node -e test.',
        mode: 'worktree',
        write_scopes: ['src/app.js'],
        assertion_ids: ['A1'],
      },
      {
        id: 't2',
        subject: 'Update README docs',
        description: 'Files: README.md. Document updated module export baseline cleanly, check formatting, and verify examples. Non-goals: do not edit source modules.',
        mode: 'worktree',
        write_scopes: ['README.md'],
        assertion_ids: ['A1'],
      },
    ],
    ...overrides,
  }
}

test('ADR-0014 Wave 1+3 hub wiring: Split-Brain Lead guard, Scrutiny wrapup-notice & read-budget, node_modules restriction, and Goal budget-resume warning', async () => {
  const { base, repoDir, stateDir } = makeGitRepo()
  const h = makeHubHarness({
    repoDir,
    stateDir,
    config: { planningDepth: 'auto', advisorMode: 'off' },
  })
  try {
    await h.control.handler({ agent: h.leadAgent, rawInput: 'Test Wave 1+3 hub guards', attachments: [], signal: new AbortController().signal })
    await h.control.proposePlan(h.leadAgent, validProposal(), { signal: new AbortController().signal })
    const plan = h.control.getPlan(h.leadAgent)
    assert.equal(plan.approved, true)
    assert.equal(plan.phase, 'executing')

    // 1. Split-Brain Lead guard: when phase==='executing' + integration.branch active,
    // tracked file edits & git commit/merge are denied while untracked report files stay allowed.
    plan.integration = { branch: 'mission/hub-test', baseHead: git(repoDir, 'rev-parse', 'HEAD').trim(), headSha: null, worktreePath: null, conflicts: {} }
    const trackedEdit = h.control.checkToolGuard({ agent: h.leadAgent, name: 'edit', arguments: { file_path: join(repoDir, 'src', 'app.js') } })
    assert.equal(trackedEdit?.info?.code, 'MISSION_LEAD_SPLIT_BRAIN_DENIED')
    const gitCommitDenial = h.control.checkToolGuard({ agent: h.leadAgent, name: 'bash', arguments: { command: 'git commit -m "bypass"' } })
    assert.equal(gitCommitDenial?.info?.code, 'MISSION_LEAD_SPLIT_BRAIN_DENIED')
    const untrackedReportOk = h.control.checkToolGuard({ agent: h.leadAgent, name: 'write', arguments: { file_path: join(repoDir, 'untracked-candidate.md') } })
    assert.equal(untrackedReportOk, undefined)

    // 2. Scrutiny Validator: mount mission:wrapup-notice (order 660, required: true),
    // block exploratory node_modules/, trigger wrapup-notice at softLimit, hard-block at hardLimit
    // while keeping structured_output, todo_write, working_directory unblocked!
    const scrutinyId = 'scrutiny-hub-1'
    const scrutinyAgent = {
      id: scrutinyId,
      name: 'scrutiny-1',
      cwd: repoDir,
      session: { id: scrutinyId },
      ctx: {
        systemPrompt: {
          context(spec) {
            const map = h.events.promptContexts.get(scrutinyId) ?? new Map()
            map.set(spec.name, spec)
            h.events.promptContexts.set(scrutinyId, map)
            return () => map.delete(spec.name)
          },
        },
      },
    }
    const scrRunId = 'val-scr-1'
    h.control.trackMissionChild({
      runId: scrRunId,
      childId: scrutinyId,
      sessionId: h.leadAgent.session.id,
      name: 'scrutiny-1',
      role: 'validator',
      mode: 'readonly',
      validatorKind: 'scrutiny',
      cwd: repoDir,
      hasOutputSchema: true,
    }, plan)
    await h.control.onAgentCreated({
      agent: scrutinyAgent,
    })

    // Also verify exploratory node_modules/ denied on worktree workers while normal repo files pass!
    const wtChildId = 'wt-child-nm-1'
    const wtChildAgent = {
      id: wtChildId,
      name: 'worker-nm-1',
      cwd: repoDir,
      session: { id: wtChildId },
    }
    h.control.trackMissionChild({
      runId: 'run-nm-wt-1',
      childId: wtChildId,
      sessionId: h.leadAgent.session.id,
      name: 'worker-nm-1',
      role: 'worker',
      mode: 'worktree',
      cwd: repoDir,
      worktreeTop: repoDir,
    }, plan)
    const wtNmDenied = h.control.checkToolGuard({
      agent: wtChildAgent,
      name: 'read',
      arguments: { file_path: join(repoDir, 'node_modules', 'demo-dep', 'index.js') },
    })
    assert.equal(wtNmDenied?.info?.code, 'MISSION_NODE_MODULES_READ_DENIED')
    const wtNormalOk = h.control.checkToolGuard({
      agent: wtChildAgent,
      name: 'read',
      arguments: { file_path: join(repoDir, 'src', 'app.js') },
    })
    assert.equal(wtNormalOk, undefined)

    // Verify Scrutiny read budget + node_modules denial in checkToolGuard
    const scrNmDenied = h.control.checkToolGuard({
      agent: scrutinyAgent,
      name: 'read',
      arguments: { file_path: join(repoDir, 'node_modules', 'demo-dep', 'index.js') },
    })
    assert.equal(scrNmDenied?.info?.code, 'MISSION_READONLY_PATH_DENIED')

    // Call 50 allowed reads to hit softLimit=50 and up to 85 to trigger hardLimit
    for (let i = 0; i < 85; i++) {
      const r = h.control.checkToolGuard({
        agent: scrutinyAgent,
        name: 'read',
        arguments: { file_path: join(repoDir, 'src', 'app.js') },
      })
      assert.equal(r, undefined, `read #${i + 1} should pass before hard limit 85`)
    }
    const overBudget = h.control.checkToolGuard({
      agent: scrutinyAgent,
      name: 'read',
      arguments: { file_path: join(repoDir, 'src', 'app.js') },
    })
    assert.equal(overBudget?.info?.code, 'MISSION_SCRUTINY_READ_BUDGET_EXCEEDED')
    // structured_output, todo_write, working_directory stay unblocked!
    assert.equal(h.control.checkToolGuard({ agent: scrutinyAgent, name: 'structured_output', arguments: {} }), undefined)
    assert.equal(h.control.checkToolGuard({ agent: scrutinyAgent, name: 'todo_write', arguments: {} }), undefined)
    assert.equal(h.control.checkToolGuard({ agent: scrutinyAgent, name: 'working_directory', arguments: {} }), undefined)
    h.control.untrackMissionChild(scrRunId)
    h.control.untrackMissionChild('run-nm-wt-1')

    // 3. Goal budget-exhausted resume warning: external goal/changed resume must NOT lock user resume,
    //    and MUST surface drift warning in mission:state (renderPromptContext).
    plan.goalId ||= 'goal-hub-1'
    plan.validationBudget.buckets[plan.milestones[0].id] = { attempts: 3, rounds: 3, max: 3 }
    plan.blockedReason = { code: 'validation-budget-exhausted', message: 'Budget exhausted' }
    plan.paused = true
    h.control.onGoalChanged({
      agent: h.leadAgent,
      change: { operation: 'resume', ref: { id: plan.goalId, revision: 2 }, goal: { id: plan.goalId, phase: 'active' } },
    })
    assert.equal(plan.paused, false, 'Host Invariant #5: external user resume is honored')
    assert.ok(plan.goalDriftWarning, 'goalDriftWarning recorded on budget-exhausted resume')
    const promptState = h.control.renderPromptContext(h.leadAgent)
    assert.match(promptState, /GOAL LOOP DRIFT GUARD/)
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0014 Wave 1+2 hub wiring: onAgentCreated mounts wrapup-notice for Scrutiny, armJobDeadline timeout salvageable + zero-steer + projection, and scope-disjoint addFixTasks', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mp-hub-salvage-')
  const h = makeHubHarness({
    repoDir,
    stateDir,
    config: { planningDepth: 'auto', advisorMode: 'off' },
  })
  try {
    await h.control.handler({ agent: h.leadAgent, rawInput: 'Test salvage & disjoint fix', attachments: [], signal: new AbortController().signal })
    await h.control.proposePlan(h.leadAgent, validProposal(), { signal: new AbortController().signal })
    const plan = h.control.getPlan(h.leadAgent)
    await h.control.dispatchTasks(h.leadAgent, {})
    assert.equal(h.events.dispatched.length, 2)

    // Verify wrapup-notice spec was mounted on child agents via onAgentCreated!
    const firstChildId = h.events.dispatched[0].childId
    const childCtxMap = h.events.promptContexts.get(firstChildId)
    assert.ok(childCtxMap?.get('mission:wrapup-notice'), 'mission:wrapup-notice registered on child')
    assert.equal(childCtxMap.get('mission:wrapup-notice').order, 660)
    assert.equal(childCtxMap.get('mission:wrapup-notice').required, true)

    // Disjoint fix tasks: t1 (src/app.js) and t2 (README.md) are currently running in plan.jobs.
    // Adding an overlapping worktree fix task on src/app.js must fail; adding disjoint docs/extra.md or readonly must succeed!
    await assert.rejects(
      () => h.control.addFixTasks(h.leadAgent, {
        tasks: [{
          id: 'fix-overlap',
          subject: 'Overlap fix',
          description: 'Touches src/app.js while t1 runs',
          mode: 'worktree',
          write_scopes: ['src/app.js'],
          assertion_ids: ['A1'],
        }],
      }),
      /chồng lấn/,
    )

    // Disjoint scope fix task OUTSIDE running workers (approved first or disjoint from active jobs) ->
    // extend approvedWriteScopes cleanly so we test the active worker disjoint lock specifically:
    plan.approvedWriteScopes = ['src/app.js', 'README.md', 'docs/extra.md']
    const disjointRes = await h.control.addFixTasks(h.leadAgent, {
      tasks: [{
        id: 'fix-disjoint',
        subject: 'Disjoint doc fix',
        description: 'Touches docs/extra.md independently of running workers',
        mode: 'worktree',
        write_scopes: ['docs/extra.md'],
        assertion_ids: ['A1'],
      }],
    })
    assert.equal(disjointRes.added.length, 1)
    assert.equal(disjointRes.added[0].task_id, 'fix-disjoint')

    // Simulate worker t1 commit in its worktree, then verify timeout salvageable evaluation + zero-steer wrapup!
    const t1Job = [...plan.jobs].find(j => j.taskId === 't1')
    assert.ok(t1Job)
    writeFileSync(join(t1Job.worktreeTop, 'src', 'app.js'), 'export const app = 42\n', 'utf8')
    git(t1Job.worktreeTop, 'add', 'src/app.js')
    git(t1Job.worktreeTop, 'commit', '-q', '-m', 'partial work on t1')
    const baseHead = plan.worktrees.t1.baseHead

    const { evaluateTimedOutWorkerSalvage } = await import('../worker-runner.js')
    const salvage = await evaluateTimedOutWorkerSalvage({
      task: plan.tasks.find(t => t.id === 't1'),
      worktreeTop: t1Job.worktreeTop,
      baseHead,
    })
    assert.equal(salvage.hasCommits, true)
    assert.equal(salvage.salvageable, true)
    const t1Task = plan.tasks.find(t => t.id === 't1')
    t1Task.salvageable = salvage

    // Verify validator job blocks addFixTasks
    const valJob = { runId: 'val-run-1', childId: 'val-1', role: 'validator', name: 'scrutiny-x', state: 'running' }
    plan.jobs.add(valJob)
    await assert.rejects(
      () => h.control.addFixTasks(h.leadAgent, {
        tasks: [{ id: 'fix-ro', subject: 'RO', description: 'Read only investigation task', mode: 'readonly', assertion_ids: ['A1'] }],
      }),
      /Validator/,
    )
    plan.jobs.delete(valJob)

    // Verify projection.js & parseMissionProjectionView round-trip all new Wave 1-4 fields
    plan.blockerLedger = {
      round: 1,
      entries: [{ id: 'B1', severity: 'blocker', status: 'open', message: 'Missing test' }],
      unresolvedCount: 1,
    }
    plan.lastValidation = {
      validatorName: 'scrutiny-1',
      validatorKind: 'scrutiny',
      verdict: 'RETRY',
      summary: 'Need fix',
      blockers: ['Missing test'],
      notes: ['Check A1'],
      assertionResults: [{ id: 'A1', status: 'fail', evidence: 'exit 1' }],
      hostGate: { status: 'fail', passed: false, source: 'configured', commands: ['npm test'], failedCommands: ['npm test'], summary: '1 failed' },
      findings: [{ id: 'F1', severity: 'blocker', file: 'src/app.js', line: 1, message: 'Broken export' }],
      blockerLedger: plan.blockerLedger,
      scopeDriftWarning: true,
      scopeDriftReasons: ['Repeated failure across 2 rounds'],
    }
    const wire = buildMissionWireView(plan, { maxWorkers: 2, maxValidationRounds: 3 })
    const parsed = missionProjectionDefinition.wire.viewSchema.parse(wire)
    assert.equal(parsed.tasks.find(t => t.id === 't1')?.salvageable?.salvageable, true)
    assert.equal(parsed.lastValidation.hostGate.status, 'fail')
    assert.equal(parsed.lastValidation.findings.length, 1)
    assert.equal(parsed.lastValidation.scopeDriftWarning, true)
    assert.deepEqual(parsed.lastValidation.scopeDriftReasons, ['Repeated failure across 2 rounds'])
    assert.equal(parsed.blockerLedger.unresolvedCount, 1)
    assert.deepEqual(parsed.lastValidation.blockers, ['Missing test'])
    assert.equal(parsed.lastValidation.assertionResults[0].status, 'fail')
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0014 Wave 4 hub wiring: ports, tools forwarding (gate_commands, sync_integration), pre-card advisory fail-open, /mission advise [lens|cancel], and capabilities', async () => {
  assert.ok(SESSION_LIFECYCLE_PORT_KEYS.includes('disposeChildRuntime'))
  assert.ok(SESSION_LIFECYCLE_PORT_KEYS.includes('clearChildSettlementState'))
  assert.ok(SESSION_LIFECYCLE_PORT_KEYS.includes('setChildWrapUpNotice'))
  assert.ok(SESSION_LIFECYCLE_PORT_KEYS.includes('clearChildWrapUpNotice'))
  assert.ok(SESSION_LIFECYCLE_PORT_KEYS.includes('settleChildTerminal'))
  assert.equal(ADVISOR_PORT_KEYS, CRITIC_PORT_KEYS)
  assert.ok(CRITIC_PORT_KEYS.includes('advisorTimeoutMs'))
  assert.equal(typeof runPlanAdvisor, 'function')
  assert.ok(ADVISORY_OUTPUT_SCHEMA?.properties?.lenses_applied)

  assert.ok(MISSION_LEAD_PLANNING_TOOLS.includes(MISSION_ADVISE_PLAN))
  assert.ok(MISSION_LEAD_TOOLS.includes(MISSION_ADVISE_PLAN))
  assert.deepEqual(PLANNING_ADVISOR_BASE_TOOLS, PLANNING_CRITIC_BASE_TOOLS)
  assert.deepEqual(
    buildRoleAllowlist('planning_advisor', { isGitReady: true }).sort(),
    buildRoleAllowlist('planning_critic', { isGitReady: true }).sort(),
  )
  assert.match(MISSION_PLANNING_POLICY, /Quantitative Milestone Sizing/)
  assert.match(MISSION_PLANNING_POLICY, /Verifier Alignment/)

  // Verify tools.js forwards gate_commands + workspace resolveWorkspaceGateCommands + sync_integration
  const recorded = { validateCalls: [], dispatchCalls: [] }
  const registeredTools = new Map()
  const mockControl = {
    isMissionLead: () => true,
    isMissionReadonlyChild: () => false,
    isMissionWorkerChild: () => false,
    isCapabilityCuratorChild: () => false,
    shouldAdmitFsInspect: () => false,
    renderMissionPolicy: () => '',
    renderPromptContext: () => '',
    safeConfigSnapshot: () => ({ gateCommands: ['npm run check:ws'] }),
    cwdOf: () => '/tmp/ws-mock',
    runValidator: async (_a, opts) => { recorded.validateCalls.push(opts); return { validator_name: 'v1', model: 'm1', cwd: '/tmp', validation_round: 1, max_validation_rounds: 2, message: 'ok' } },
    dispatchTasks: async (_a, opts) => { recorded.dispatchCalls.push(opts); return { started: [], deferred_task_ids: [], running_count: 0, message: 'ok' } },
  }
  const toolDispose = registerMissionTools({
    get: name => (name === 'workingDirectory' ? { get: () => '/tmp/ws-mock' } : undefined),
    tools: {
      register(def) { registeredTools.set(def.name, def); return () => {} },
    },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    on: () => () => {},
  }, mockControl)
  try {
    assert.ok(registeredTools.has(MISSION_ADVISE_PLAN))
    assert.ok(registeredTools.has(MISSION_CRITIC_PLAN))
    const execCtx = { agent: { id: 'lead', session: { id: 's1' } }, signal: new AbortController().signal }
    await registeredTools.get(MISSION_VALIDATE).execute({ candidate_report: 'ok' }, execCtx)
    assert.equal(recorded.validateCalls[0].gateCommands[0].command, 'npm run check:ws')
    await registeredTools.get(MISSION_VALIDATE).execute({ candidate_report: 'ok', gate_commands: ['node --test'], auto_detect_gate_commands: true }, execCtx)
    assert.deepEqual(recorded.validateCalls[1].gateCommands, ['node --test'])
    assert.equal(recorded.validateCalls[1].autoDetectGateCommands, true)
    await registeredTools.get(MISSION_DISPATCH).execute({ sync_integration: true }, execCtx)
    assert.equal(recorded.dispatchCalls[0].syncIntegration, true)
  } finally {
    toolDispose()
  }

  // Verify pre-card `advisory` mode fails open on ERROR + `/mission advise [lens|cancel]`
  const { base, repoDir, stateDir } = makeGitRepo('mp-hub-adv-')
  let advisorModeCalls = []
  let suspendResolve = null
  const h = makeHubHarness({
    repoDir,
    stateDir,
    config: { planningDepth: 'deep', advisorMode: 'advisory', gateCommands: ['npm run lint'] },
    planCritic: async (_svc, _agent, candidate, _signal, opts) => {
      advisorModeCalls.push({ candidate, opts })
      if (candidate.lenses?.includes('security')) {
        return new Promise(resolve => { suspendResolve = resolve })
      }
      return {
        ok: false,
        verdict: 'ERROR',
        summary: '',
        error: 'Simulated timeout in advisory 1-pass',
      }
    },
  })
  try {
    await h.control.handler({ agent: h.leadAgent, rawInput: '--deep Test pre-card advisory fail-open', attachments: [], signal: new AbortController().signal })
    const plan = h.control.getPlan(h.leadAgent)
    plan.planningStats.researchRuns = 1

    // Dry-run sizing check:
    //  a) 9 worktree tasks in 1 milestone triggers blocking milestone sizing error
    const bigTasks = Array.from({ length: 9 }, (_, i) => ({
      id: `wt-${i + 1}`,
      subject: `Task ${i + 1}`,
      description: 'Files: src/app.js. Add cohesive change with explicit contract, edge cases, verification command, and clear non-goals boundary.',
      mode: 'worktree',
      write_scopes: [`src/f${i + 1}.js`],
      assertion_ids: ['A1'],
    }))
    const dryBig = await h.control.advisePlan(h.leadAgent, validProposal({ tasks: bigTasks, dry_run: true }), { signal: new AbortController().signal })
    assert.equal(dryBig.valid, false, '9 worktree tasks in 1 milestone fails milestone sizing error')
    assert.ok(dryBig.errors.some(e => e.field === 'quality'), 'errors include quality sizing failure')

    //  b) <=7 tasks with >25 write_scopes yields valid=true + non-empty sizing warnings
    const wideTasks = [
      {
        id: 't1',
        subject: 'Wide scope baseline',
        description: 'Files: src/app.js. Add cohesive change with explicit contract, edge cases, verification command, and clear non-goals boundary.',
        mode: 'worktree',
        write_scopes: Array.from({ length: 26 }, (_, i) => `src/m${i + 1}.js`),
        assertion_ids: ['A1'],
      },
      {
        id: 't2',
        subject: 'Readonly docs check',
        description: 'Files: README.md. Inspect baseline docs contract cleanly.',
        mode: 'readonly',
        assertion_ids: ['A1'],
      },
    ]
    const dryWarn = await h.control.advisePlan(h.leadAgent, validProposal({ tasks: wideTasks, dry_run: true }), { signal: new AbortController().signal })
    assert.equal(dryWarn.valid, true)
    assert.ok(Array.isArray(dryWarn.warnings) && dryWarn.warnings.length > 0, 'dry_run must surface milestone sizing warnings')

    // Pre-card 1-pass advisory: ERROR verdict fails OPEN so proposePlan still opens card!
    const startedAdv = await h.control.advisePlan(h.leadAgent, validProposal(), { signal: new AbortController().signal })
    assert.equal(startedAdv.status, 'critic_started')
    assert.equal(startedAdv.started.mode, 'advisory')
    assert.equal(await waitFor(() => plan.planningStats?.lastAdvisory?.verdict === 'ERROR'), true)
    assert.equal(plan.planningState, 'drafting', 'advisory 1-pass fail-open stays drafting (not stalled)')
    const propOpen = await h.control.proposePlan(h.leadAgent, validProposal({ use_verified_draft: true }), { signal: new AbortController().signal })
    assert.equal(propOpen.approved, true, 'proposePlan opens & approves cleanly after advisory fail-open ERROR')

    // `/mission models` surfaces new ADR-0014 config fields
    const modelsRes = await h.control.handler({ agent: h.leadAgent, rawInput: 'models', attachments: [], signal: new AbortController().signal })
    assert.equal(modelsRes.kind, 'success')
    assert.match(modelsRes.text, /advisorMode: advisory/)
    assert.match(modelsRes.text, /workerSoftWrapUpLeadMs:/)
    assert.match(modelsRes.text, /gateCommands: npm run lint/)

    // `/mission advise [lens|cancel]` on a fresh planning session
    await h.control.handler({ agent: h.leadAgent, rawInput: 'clear --force', attachments: [], signal: new AbortController().signal })
    await h.control.handler({ agent: h.leadAgent, rawInput: '--deep Advise slash test', attachments: [], signal: new AbortController().signal })
    const p2 = h.control.getPlan(h.leadAgent)
    p2.planningStats.researchRuns = 1
    const badLens = await h.control.handler({ agent: h.leadAgent, rawInput: 'advise boguslens', attachments: [], signal: new AbortController().signal })
    assert.equal(badLens.kind, 'error')
    await h.control.advisePlan(h.leadAgent, validProposal(), { signal: new AbortController().signal })
    await waitFor(() => !h.control.hasInFlightAdvisor(h.leadAgent))
    const advSec = await h.control.handler({ agent: h.leadAgent, rawInput: 'advise security', attachments: [], signal: new AbortController().signal })
    assert.equal(advSec.kind, 'success')
    assert.match(advSec.text, /lens: security/)
    assert.equal(await waitFor(() => Boolean(suspendResolve)), true)
    assert.equal(p2.inFlightAdvisor, true)
    const cancelRes = await h.control.handler({ agent: h.leadAgent, rawInput: 'advise cancel', attachments: [], signal: new AbortController().signal })
    assert.equal(cancelRes.kind, 'success')
    assert.equal(h.control.hasInFlightAdvisor(h.leadAgent), false)
    suspendResolve({ ok: true, verdict: 'APPROVE', summary: 'cancelled late' })
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})
