import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { MAX_DISPATCH_PROMPT_CHARS, dispatchRole, makeSubagentName } = await import('../dispatch.js')
const { createMissionArtifacts } = await import('../artifacts.js')
const { createWorkerRunner } = await import('../worker-runner.js')

const leadRoute = { provider: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'xhigh' }
const workerRoute = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'mission-dispatch-'))
  const main = join(base, 'main')
  mkdirSync(main)
  const git = (...args) => execFileSync('git', ['-C', main, ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'mission@test')
  git('config', 'user.name', 'mission')
  writeFileSync(join(main, 'a.txt'), 'a')
  git('add', 'a.txt')
  git('commit', '-qm', 'init')
  const worktree = join(base, 'wt-a')
  git('worktree', 'add', '-q', '-b', 'feat-a', worktree)
  return { base, main: realpathSync(main), worktree: realpathSync(worktree) }
}

function harness(overrides = {}) {
  const calls = []
  const teamToggleCalls = []
  const parent = { session: { id: 'root', requestHeader: () => ({ config: leadRoute }) } }
  const state = {
    teams: true,
    allowSetEnabled: true,
    root: parent,
    live: parent,
    cwd: '/lead',
    route: workerRoute,
    llmOverride: undefined,
    onResolveRoute: undefined,
    onStartActivation: undefined,
    ...overrides,
  }
  const ctx = {
    get(name) {
      if (name === 'subagents') return {
        rootOf: () => state.root,
        getProvider: () => ({ name: 'spawn', capabilities: { agentOptions: true, depthLimit: true } }),
        startActivation: async spec => {
          calls.push(spec)
          if (typeof state.onStartActivation === 'function') {
            await state.onStartActivation(spec, calls.length)
          }
          return { name: spec.name, childId: 'child', result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }
        },
      }
      if (name === 'agents') return { get: () => state.live }
      if (name === 'workingDirectory') return { get: () => state.cwd }
      if (name === 'agentTeams') return {
        isEnabled: () => state.teams,
        ...(state.allowSetEnabled ? { setEnabled: async (_agent, enabled) => { state.teams = enabled; teamToggleCalls.push(enabled) } } : {}),
      }
      if (name === 'sessionProjections') return { stateOf: () => [] }
      if (name === 'llm') return {
        resolveCallConfig: async route => {
          if (typeof state.onResolveRoute === 'function') await state.onResolveRoute(state)
          return { ...route, ...state.llmOverride }
        },
      }
      return undefined
    },
  }
  return { ctx, parent, calls, state, teamToggleCalls }
}

export function spec(f, overrides = {}) {
  return {
    role: 'worker',
    mode: 'worktree',
    route: workerRoute,
    prompt: 'Do one task.',
    name: 'mw-task-1-abcdef0123',
    cwd: f.worktree,
    signal: new AbortController().signal,
    ...overrides,
  }
}

test('makeSubagentName enforces dsh-subagent 32-char lowercase rules with 10-hex nonce and validator label', () => {
  const longName = makeSubagentName('worker', 'VERY_LONG_TASK_ID_WITH_SPACES_AND_SYMBOLS_123456', 'ABC999XYZ123456')
  assert.ok(longName.length <= 32)
  assert.match(longName, /^mw-[a-z0-9-]{1,18}-abc999xyz1$/)
  assert.match(longName, /^[a-z][a-z0-9-]{0,31}$/)

  const valName = makeSubagentName('validator', 'audit', '1234AB')
  assert.equal(valName, 'mv-audit-1234ab')

  const longValName = makeSubagentName('validator', 'VERY_LONG_VALIDATOR_ROUND_LABEL_999', '0123456789ABCDEF')
  assert.ok(longValName.length <= 32)
  assert.match(longValName, /^mv-[a-z0-9-]{1,18}-0123456789$/)

  const autoNonce = makeSubagentName('validator', 'round-1')
  assert.match(autoNonce, /^mv-round-1-[0-9a-f]{10}$/)
})

test('automatically enables Agent Teams when setEnabled exists, respects autoEnableTeams: false, and rejects when unavailable', async () => {
  const f = fixture()
  try {
    const ok = harness({ teams: false, allowSetEnabled: true, cwd: f.main })
    await dispatchRole(ok.ctx, { agent: ok.parent }, spec(f))
    assert.deepEqual(ok.teamToggleCalls, [true])
    assert.equal(ok.calls.length, 1)

    const noAuto = harness({ teams: false, allowSetEnabled: true, cwd: f.main })
    await assert.rejects(
      dispatchRole(noAuto.ctx, { agent: noAuto.parent }, spec(f, { autoEnableTeams: false })),
      /autoEnableTeams=false.*Enable agent teamwork/,
    )
    assert.deepEqual(noAuto.teamToggleCalls, [])
    assert.equal(noAuto.calls.length, 0)

    const noAutoAlreadyOn = harness({ teams: true, allowSetEnabled: true, cwd: f.main })
    await dispatchRole(noAutoAlreadyOn.ctx, { agent: noAutoAlreadyOn.parent }, spec(f, { autoEnableTeams: false }))
    assert.deepEqual(noAutoAlreadyOn.teamToggleCalls, [])
    assert.equal(noAutoAlreadyOn.calls.length, 1)

    const fail = harness({ teams: false, allowSetEnabled: false, cwd: f.main })
    await assert.rejects(dispatchRole(fail.ctx, { agent: fail.parent }, spec(f)), /Enable agent teamwork/)
    assert.equal(fail.calls.length, 0)
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('refuses from a non-root session', async () => {
  const f = fixture()
  try {
    const { ctx, parent, calls } = harness({ root: { session: { id: 'other' } }, cwd: f.main })
    await assert.rejects(dispatchRole(ctx, { agent: parent }, spec(f)), /phiên gốc/)
    assert.equal(calls.length, 0)
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('refuses when the route returned by preflight changed', async () => {
  const f = fixture()
  try {
    const { ctx, parent, calls } = harness({ cwd: f.main, llmOverride: { reasoningEffort: 'low' } })
    await assert.rejects(dispatchRole(ctx, { agent: parent }, spec(f)), /không nhất quán|route hoặc reasoning effort/)
    assert.equal(calls.length, 0)
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('worktree mode refuses Lead checkout and sibling-path prefix bypass, while allowing valid subdirs', async () => {
  const f = fixture()
  try {
    const siblingEvil = `${f.worktree}-evil`
    mkdirSync(siblingEvil)
    const nestedSub = join(f.worktree, 'nested')
    mkdirSync(nestedSub)

    const { ctx, parent, calls } = harness({ cwd: f.main })
    await assert.rejects(dispatchRole(ctx, { agent: parent }, spec(f, { mode: 'worktree', cwd: f.main })), /checkout của Lead/)
    await assert.rejects(
      dispatchRole(ctx, { agent: parent }, spec(f, { mode: 'worktree', worktreeTop: f.worktree, cwd: siblingEvil })),
      /nằm ngoài worktree đã xác thực/,
    )
    assert.equal(calls.length, 0)

    // Valid subdirectory inside verified worktree succeeds.
    await dispatchRole(ctx, { agent: parent }, spec(f, { mode: 'worktree', worktreeTop: f.worktree, cwd: nestedSub, name: 'mw-sub-01' }))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].cwd, nestedSub)

    await dispatchRole(ctx, { agent: parent }, spec(f, { mode: 'readonly', cwd: f.main, name: 'mw-ro-01' }))
    await dispatchRole(ctx, { agent: parent }, spec(f, { role: 'validator', cwd: f.main, name: 'mv-audit-01' }))
    assert.equal(calls.length, 3)
    assert.equal(calls[1].cwd, f.main)
    assert.equal(calls[2].cwd, f.main)
    assert.equal(calls[1].delivery, 'caller')
    assert.equal(calls[2].delivery, 'caller')
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('defaults delivery to caller, supports parent override, and forwards outputSchema', async () => {
  const f = fixture()
  try {
    const { ctx, parent, calls } = harness({ cwd: f.main })
    const activation = await dispatchRole(ctx, { agent: parent }, spec(f))
    assert.equal(activation.name, 'mw-task-1-abcdef0123')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].delivery, 'caller')
    assert.equal(calls[0].cwd, f.worktree)
    assert.equal(calls[0].maxDepth, 1)
    assert.deepEqual(calls[0].agentOptions, workerRoute)
    assert.ok(Object.hasOwn(calls[0].agentOptions, 'reasoningEffort'))
    assert.equal(Object.hasOwn(calls[0], 'outputSchema'), false)

    const validatorSchema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        verdict: { type: 'string', enum: ['PASS', 'PASS_WITH_NOTES', 'RETRY'] },
        summary: { type: 'string' },
      },
      required: ['verdict', 'summary'],
    }
    await dispatchRole(ctx, { agent: parent }, spec(f, {
      role: 'validator',
      cwd: f.main,
      name: 'mv-audit-0123456789',
      delivery: 'parent',
      outputSchema: validatorSchema,
    }))
    assert.equal(calls.length, 2)
    assert.equal(calls[1].delivery, 'parent')
    assert.deepEqual(calls[1].outputSchema, validatorSchema)

    await assert.rejects(
      dispatchRole(ctx, { agent: parent }, spec(f, { delivery: 'invalid' })),
      /delivery/,
    )
    await assert.rejects(
      dispatchRole(ctx, { agent: parent }, spec(f, { outputSchema: ['bad'] })),
      /outputSchema/,
    )
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('retries up to 3 attempts with fresh nonce on DUPLICATE_AGENT_NAME and does not retry unrelated errors', async () => {
  const f = fixture()
  try {
    const h = harness({
      cwd: f.main,
      onStartActivation: async (_spec, attempt) => {
        if (attempt < 3) {
          const err = new Error('Agent name already in use')
          err.code = 'DUPLICATE_AGENT_NAME'
          throw err
        }
      },
    })
    const activation = await dispatchRole(h.ctx, { agent: h.parent }, spec(f, { name: 'mw-task-1-aaaaaaaaaa' }))
    assert.equal(h.calls.length, 3)
    const names = h.calls.map(c => c.name)
    assert.equal(new Set(names).size, 3)
    assert.equal(activation.name, names[2])
    assert.match(names[1], /^mw-task-1-[0-9a-f]{10}$/)
    assert.match(names[2], /^mw-task-1-[0-9a-f]{10}$/)

    // Fails after 3 consecutive DUPLICATE_AGENT_NAME errors.
    const alwaysDup = harness({
      cwd: f.main,
      onStartActivation: async () => {
        const err = new Error('DUPLICATE_AGENT_NAME')
        err.code = 'DUPLICATE_AGENT_NAME'
        throw err
      },
    })
    await assert.rejects(
      dispatchRole(alwaysDup.ctx, { agent: alwaysDup.parent }, spec(f)),
      err => err?.code === 'DUPLICATE_AGENT_NAME',
    )
    assert.equal(alwaysDup.calls.length, 3)

    // Non-duplicate error is NOT retried.
    const otherErr = harness({
      cwd: f.main,
      onStartActivation: async () => {
        const err = new Error('BACKEND_DOWN')
        err.code = 'BACKEND_DOWN'
        throw err
      },
    })
    await assert.rejects(
      dispatchRole(otherErr.ctx, { agent: otherErr.parent }, spec(f)),
      err => err?.code === 'BACKEND_DOWN',
    )
    assert.equal(otherErr.calls.length, 1)
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('re-checks live parent and teams enabled right before startActivation after awaits', async () => {
  const f = fixture()
  try {
    const staleParent = harness({
      cwd: f.main,
      onResolveRoute: state => { state.live = null },
    })
    await assert.rejects(
      dispatchRole(staleParent.ctx, { agent: staleParent.parent }, spec(f)),
      /không còn hoạt động/,
    )
    assert.equal(staleParent.calls.length, 0)

    const teamsTurnedOff = harness({
      cwd: f.main,
      onResolveRoute: state => { state.teams = false },
    })
    await assert.rejects(
      dispatchRole(teamsTurnedOff.ctx, { agent: teamsTurnedOff.parent }, spec(f)),
      /Agent Teams đã bị tắt/,
    )
    assert.equal(teamsTurnedOff.calls.length, 0)
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('forwards a caller-reserved childId to startActivation and rejects malformed ids (C4)', async () => {
  const f = fixture()
  try {
    const h = harness({ cwd: f.main })
    await dispatchRole(h.ctx, { agent: h.parent }, spec(f, {
      mode: 'readonly',
      cwd: f.main,
      childId: 'reserved-child-42',
    }))
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0].childId, 'reserved-child-42')

    const bad = harness({ cwd: f.main })
    await assert.rejects(
      dispatchRole(bad.ctx, { agent: bad.parent }, spec(f, { mode: 'readonly', cwd: f.main, childId: ' ' })),
      /childId/,
    )
    assert.equal(bad.calls.length, 0)
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('worker-runner persists full worker report, passes mode + reportPath in wake payload, and includes anti-polling prompt guidance', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-worker-report-'))
  try {
    const stateDir = join(base, 'state')
    const sessionId = 'sess-report-dispatch'
    const artifacts = createMissionArtifacts({ stateDir, sessionId })
    const agent = {
      session: { id: sessionId, requestHeader: () => ({ config: leadRoute }) },
      model: { current: () => leadRoute },
    }
    const wakes = []
    const dispatched = []
    const fullReport = `# Detailed Audit\n\n${'Finding detail line 1234567890.\n'.repeat(120)}`
    assert.ok(fullReport.length > 2500)

    let resolveWorker
    const config = {
      worker: workerRoute,
      workerPool: [],
      workerPoolMode: 'weighted',
      maxWorkers: 2,
      workerTimeoutMs: 60_000,
      disposeGraceMs: 5_000,
      autoEnableTeams: true,
    }
    const plan = {
      id: 'm-report',
      objective: 'Verify full worker report persistence and prompt guidance',
      phase: 'executing',
      approved: true,
      paused: false,
      completing: false,
      validatingStarting: false,
      generation: 1,
      validationCycle: 0,
      jobs: new Set(),
      dispatchingTasks: new Set(),
      protectedPaths: new Set(),
      worktrees: {},
      poolDegraded: {},
      history: [],
      milestones: [{ id: 'M1', title: 'M1', order: 0, status: 'active' }],
      milestoneValidations: {},
      tasks: [{
        id: 'audit/docs',
        subject: 'Audit documentation',
        description: 'Inspect docs thoroughly.',
        mode: 'readonly',
        status: 'pending',
        blockedBy: [],
        writeScopes: [],
        milestoneId: 'M1',
        assertionIds: [],
        attempts: 0,
      }],
    }
    const ctx = {
      get: key => (key === 'llm' ? { resolveCallConfig: async route => ({ ...route }) } : undefined),
    }
    const runner = createWorkerRunner({
      ctx,
      config,
      now: () => 1_000,
      rootIsLive: a => a === agent,
      cwdOf: () => base,
      withPlanLock: async (_id, fn) => fn(),
      getPlan: () => plan,
      safeConfigSnapshot: () => ({ ...config }),
      usable: () => true,
      persist: () => {},
      resolveWorktreeRoot: () => join(base, 'wt'),
      ensureTeamsEnabled: async () => {},
      syncTeamTaskOnStart: async () => {},
      syncTeamTaskOnFinish: async () => {},
      requireGuardForReadonly: () => {},
      trackReadonlyChild: () => {},
      untrackReadonlyChild: () => {},
      armJobDeadline: () => {},
      finish: (_a, p, job) => {
        if (job.finished) return false
        job.terminalSettled = true
        job.finished = true
        p.jobs.delete(job)
        return true
      },
      enqueueLeadWake: (_a, _p, event) => wakes.push(event),
      prepareWorktreeLineage: async () => null,
      artifactsFor: id => (id === sessionId ? artifacts : null),
      syncMissionArtifacts: () => {},
      readyTasksOf: p => p.tasks.filter(t => t.status === 'pending'),
      dispatch: async (_ctx, _inv, spec) => {
        dispatched.push(spec)
        return {
          name: spec.name,
          childId: spec.childId,
          dispose: async () => {},
          result: new Promise(resolve => { resolveWorker = resolve }),
        }
      },
      ensureWorktree: async () => { throw new Error('not expected') },
      acquireLock: async () => {},
      releaseLock: async () => {},
      leases: new Map(),
      isClosed: () => false,
    })

    const out = await runner.dispatchTasks(agent, {})
    assert.equal(out.started.length, 1)
    assert.match(out.message, /sleep|polling/i)
    assert.equal(dispatched.length, 1)
    assert.ok(dispatched[0].prompt.length <= MAX_DISPATCH_PROMPT_CHARS)
    assert.match(dispatched[0].prompt, /sleep/i)
    assert.match(dispatched[0].prompt, /cấu trúc/i)

    const job = [...plan.jobs][0]
    resolveWorker({ stopReason: 'completed', output: [{ type: 'text', text: fullReport }] })
    await job.settled

    const expectedPath = join(artifacts.reportsDir, 'worker-audit_docs-a1.md')
    assert.equal(plan.tasks[0].lastReportPath, expectedPath)
    assert.equal(readFileSync(expectedPath, 'utf8'), fullReport)
    assert.equal(wakes.length, 1)
    assert.equal(wakes[0].mode, 'readonly')
    assert.equal(wakes[0].reportPath, expectedPath)
    assert.ok(wakes[0].summary.length <= 2001)

    // Gracefully skips report persistence when artifacts dir is unavailable.
    plan.tasks[0].status = 'pending'
    plan.tasks[0].lastReportPath = undefined
    plan.artifactsDir = null
    const wakesNoDir = []
    let resolveNoDir
    const runnerNoDir = createWorkerRunner({
      ctx,
      config,
      now: () => 2_000,
      rootIsLive: a => a === agent,
      cwdOf: () => base,
      withPlanLock: async (_id, fn) => fn(),
      getPlan: () => plan,
      safeConfigSnapshot: () => ({ ...config }),
      usable: () => true,
      persist: () => {},
      resolveWorktreeRoot: () => join(base, 'wt'),
      ensureTeamsEnabled: async () => {},
      syncTeamTaskOnStart: async () => {},
      syncTeamTaskOnFinish: async () => {},
      requireGuardForReadonly: () => {},
      trackReadonlyChild: () => {},
      untrackReadonlyChild: () => {},
      armJobDeadline: () => {},
      finish: (_a, p, j) => {
        if (j.finished) return false
        j.terminalSettled = true
        j.finished = true
        p.jobs.delete(j)
        return true
      },
      enqueueLeadWake: (_a, _p, event) => wakesNoDir.push(event),
      prepareWorktreeLineage: async () => null,
      artifactsFor: () => null,
      syncMissionArtifacts: () => {},
      readyTasksOf: p => p.tasks.filter(t => t.status === 'pending'),
      dispatch: async (_ctx, _inv, spec) => ({
        name: spec.name,
        childId: spec.childId,
        dispose: async () => {},
        result: new Promise(resolve => { resolveNoDir = resolve }),
      }),
      ensureWorktree: async () => { throw new Error('not expected') },
      acquireLock: async () => {},
      releaseLock: async () => {},
      leases: new Map(),
      isClosed: () => false,
    })
    await runnerNoDir.dispatchTasks(agent, {})
    const job2 = [...plan.jobs][0]
    resolveNoDir({ stopReason: 'completed', output: [{ type: 'text', text: 'Short report' }] })
    await job2.settled
    assert.equal(plan.tasks[0].lastReportPath, undefined)
    assert.equal(wakesNoDir.length, 1)
    assert.equal(wakesNoDir[0].mode, 'readonly')
    assert.equal('reportPath' in wakesNoDir[0], false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
