import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { createController, parseValidatorVerdict, MISSION_GOAL_MAX_ROUNDS } = await import('../index.js')
const { registerMissionTools } = await import('../tools.js')
const { MAX_DISPATCH_PROMPT_CHARS } = await import('../dispatch.js')
const { sanitizeFileKey } = await import('../state.js')

const r = createRequire(import.meta.url)
const hostImport = name => import(pathToFileURL(r.resolve(name, { paths: [process.env.DSH_INSTALL_DIR] })))
const { Context } = await hostImport('@deepseek-ai/cordis')
const { SystemPrompt } = await hostImport('@deepseek-ai/dsh-system-prompt')
const { ToolsService } = await hostImport('@deepseek-ai/dsh-tools')
const nativeExecutor = await hostImport('@deepseek-ai/dsh-tool-executor-native')

const leadRoute = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }
const workerRoute = { provider: 'dsh-opencode-go', model: 'hy4-flash', reasoningEffort: 'high' }
const validatorRoute = { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' }

function makeGitRepo() {
  const base = mkdtempSync(join(tmpdir(), 'mission-resilience-'))
  const main = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(main)
  mkdirSync(stateDir)
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' })
  git(main, 'init', '-q', '-b', 'main')
  git(main, 'config', 'user.email', 'lead@test')
  git(main, 'config', 'user.name', 'lead')
  writeFileSync(join(main, 'README.md'), '# Sample repo\n')
  git(main, 'add', 'README.md')
  git(main, 'commit', '-qm', 'init')
  return { base: realpathSync(base), main: realpathSync(main), stateDir: realpathSync(stateDir), git }
}

async function settleJobs(plan, resolveFn) {
  const jobs = [...plan.jobs]
  const settled = jobs.map(j => j.settled).filter(Boolean)
  resolveFn(jobs)
  await Promise.all(settled)
}

/**
 * Faithful in-memory model of @deepseek-ai/dsh-goal GoalService CAS semantics
 * plus `goal/changed` event notifications.
 */
function createMockGoalService(onChanged) {
  const goals = new Map()
  let seq = 1
  const view = state => (state ? { ...state } : undefined)
  const expect = (agent, ref) => {
    const current = goals.get(agent)
    if (!current) throw new Error('GOAL_NOT_FOUND')
    if (current.id !== ref.id || current.revision !== ref.revision) throw new Error('GOAL_STALE_REVISION')
    return current
  }
  const emit = (agent, operation, ref, goal) => {
    onChanged?.({ agent, change: { operation, ref, ...(goal ? { goal: view(goal) } : {}) } })
  }
  return {
    get: agent => view(goals.get(agent)),
    disarm(agent) {
      const current = goals.get(agent)
      if (!current) return undefined
      current.activation = 'disarmed'
      return view(current)
    },
    create(agent, { objective, maxGoalRounds = 256 }) {
      const existing = goals.get(agent)
      if (existing && existing.phase !== 'complete') throw new Error('GOAL_ALREADY_EXISTS')
      const created = {
        id: `goal-${seq++}`,
        revision: 1,
        objective: objective.trim(),
        phase: 'active',
        maxGoalRounds,
        roundsStarted: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        activation: 'armed',
      }
      goals.set(agent, created)
      emit(agent, 'create', { id: created.id, revision: created.revision }, created)
      return view(created)
    },
    edit(agent, ref, { objective, maxGoalRounds }) {
      const current = expect(agent, ref)
      current.revision++
      if (objective !== undefined) current.objective = objective.trim()
      if (maxGoalRounds !== undefined) current.maxGoalRounds = maxGoalRounds
      current.updatedAt = Date.now()
      emit(agent, 'edit', { id: current.id, revision: current.revision }, current)
      return view(current)
    },
    pause(agent, ref) {
      const current = expect(agent, ref)
      if (current.phase !== 'active') throw new Error('GOAL_INVALID_TRANSITION')
      current.revision++
      current.phase = 'paused'
      current.activation = 'disarmed'
      emit(agent, 'pause', { id: current.id, revision: current.revision }, current)
      return view(current)
    },
    resume(agent, ref) {
      const current = expect(agent, ref)
      if (!['active', 'paused', 'blocked'].includes(current.phase)) throw new Error('GOAL_INVALID_TRANSITION')
      if (current.phase === 'active' && current.activation === 'armed') throw new Error('GOAL_INVALID_TRANSITION')
      if (current.roundsStarted >= current.maxGoalRounds) throw new Error('GOAL_INVALID_TRANSITION')
      current.revision++
      current.phase = 'active'
      delete current.blockedReason
      current.activation = 'armed'
      emit(agent, 'resume', { id: current.id, revision: current.revision }, current)
      return view(current)
    },
    block(agent, ref, reason) {
      const current = expect(agent, ref)
      if (current.phase !== 'active') throw new Error('GOAL_INVALID_TRANSITION')
      current.revision++
      current.phase = 'blocked'
      current.blockedReason = { ...reason }
      current.activation = 'disarmed'
      emit(agent, 'block', { id: current.id, revision: current.revision }, current)
      return view(current)
    },
    complete(agent, ref) {
      const current = expect(agent, ref)
      if (current.phase === 'complete') throw new Error('GOAL_INVALID_TRANSITION')
      current.revision++
      current.phase = 'complete'
      delete current.blockedReason
      current.activation = 'disarmed'
      emit(agent, 'complete', { id: current.id, revision: current.revision }, current)
      return view(current)
    },
    clear(agent, ref) {
      const current = expect(agent, ref)
      const tombstone = { id: current.id, revision: current.revision + 1 }
      goals.delete(agent)
      emit(agent, 'clear', tombstone, undefined)
      return tombstone
    },
    _setRounds(agent, count) {
      const current = goals.get(agent)
      if (current) current.roundsStarted = count
    },
  }
}

async function setupHarness({
  repoDir,
  stateDir,
  maxValidationRounds = 3,
  withGoals = true,
  configOverrides = {},
  customDispatch = null,
  customEnsureWorktree = undefined,
  teamTaskHooks = null,
}) {
  const root = new Context()
  await Promise.all([
    root.plugin(SystemPrompt, {}),
    root.plugin(ToolsService),
    root.plugin(nativeExecutor),
  ])

  const sentFollowups = []
  const questionRequests = []
  const nextAnswers = []
  const dispatchedSpecs = []
  const pendingActivations = new Map()
  const warnings = []
  const interruptedIds = []
  let controlRef = null
  const goals = withGoals ? createMockGoalService(payload => controlRef?.onGoalChanged(payload)) : undefined

  const agent = {
    id: 'session-res-1',
    session: {
      id: 'session-res-1',
      requestHeader: () => ({ config: leadRoute }),
    },
    model: {
      current: () => leadRoute,
      select: () => {},
    },
    followup: message => sentFollowups.push(message),
  }

  const serviceMap = {
    agents: { get: id => (id === agent.session.id ? agent : undefined) },
    subagents: {
      rootOf: target => (target === agent ? agent : undefined),
      interrupt: id => { interruptedIds.push(id) },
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
      ...(teamTaskHooks ?? {}),
    },
    sessionProjections: { stateOf: () => [] },
    userQuestions: {
      ask: async req => {
        questionRequests.push(req)
        const next = nextAnswers.shift()
        if (typeof next === 'function') return next(req)
        return next
      },
    },
    ...(goals ? { goals } : {}),
  }

  const controllerCtx = {
    get: key => serviceMap[key],
    logger: { warn: msg => warnings.push(msg) },
  }

  const defaultDispatch = async (_ctx, _inv, spec) => {
    dispatchedSpecs.push(spec)
    let resolveResult, rejectResult
    const result = new Promise((resolve, reject) => {
      resolveResult = resolve
      rejectResult = reject
    })
    const childId = `child-${dispatchedSpecs.length}`
    pendingActivations.set(spec.name, { spec, childId, resolve: resolveResult, reject: rejectResult })
    return {
      name: spec.name,
      childId,
      result,
      dispose: async () => {},
    }
  }

  const config = {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    validatorMode: 'single',
    maxWorkers: 4,
    ...configOverrides,
  }
  const control = createController(controllerCtx, config, {
    dispatch: customDispatch ?? defaultDispatch,
    ...(customEnsureWorktree ? { ensureWorktree: customEnsureWorktree } : {}),
    stateDir,
    maxValidationRounds,
    wakeBatchMs: 0,
  })
  controlRef = control
  const disposeTools = registerMissionTools(root, control)

  async function callTool(name, args) {
    const toolSet = await root.tools.resolve({
      agent,
      modelSelection: leadRoute,
      signal: new AbortController().signal,
    })
    try {
      const batch = await root.tools.execute({
        agent,
        toolSet,
        signal: new AbortController().signal,
        calls: [{
          type: 'toolCall',
          id: `call-${Math.random().toString(36).slice(2, 8)}`,
          name,
          arguments: args,
        }],
      })
      return { batch, entry: batch.results[0].result }
    } finally {
      toolSet.dispose()
    }
  }

  const cmd = rawInput => control.handler({
    agent,
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
    commandId: 'cmd',
  })

  return {
    root,
    agent,
    control,
    goals,
    warnings,
    interruptedIds,
    sentFollowups,
    questionRequests,
    nextAnswers,
    dispatchedSpecs,
    pendingActivations,
    callTool,
    cmd,
    dispose: async () => {
      disposeTools()
      await control.dispose()
      await root.fiber.dispose()
    },
  }
}

test('T-04: strict parseValidatorVerdict handles all edge cases (fail-closed, markdown wrappers, trailing blanks, duplicates, mid-body, newline after colon)', () => {
  // Non-completed stopReason ALWAYS fails closed to ERROR, even with PASS text.
  assert.equal(parseValidatorVerdict('MISSION_VERDICT: PASS', 'max-tokens'), 'ERROR')
  assert.equal(parseValidatorVerdict('MISSION_VERDICT: PASS', 'aborted'), 'ERROR')
  assert.equal(parseValidatorVerdict('MISSION_VERDICT: PASS', 'error'), 'ERROR')
  assert.equal(parseValidatorVerdict('MISSION_VERDICT: PASS', 'timeout'), 'ERROR')

  // Valid last-line formats + trailing blank lines + light markdown wrappers.
  assert.equal(parseValidatorVerdict('All good.\nMISSION_VERDICT: PASS\n\n\n', 'completed'), 'PASS')
  assert.equal(parseValidatorVerdict('Minor note.\n**MISSION_VERDICT: PASS_WITH_NOTES**\n', 'completed'), 'PASS_WITH_NOTES')
  assert.equal(parseValidatorVerdict('Needs fix.\n__MISSION_VERDICT: RETRY__', 'completed'), 'RETRY')
  assert.equal(parseValidatorVerdict('Checked.\n`MISSION_VERDICT: PASS`', 'completed'), 'PASS')
  assert.equal(parseValidatorVerdict('Checked.\n> MISSION_VERDICT: PASS_WITH_NOTES', 'completed'), 'PASS_WITH_NOTES')
  assert.equal(parseValidatorVerdict('Checked.\n- **MISSION_VERDICT: RETRY**', 'completed'), 'RETRY')

  // 0 verdict lines -> RETRY.
  assert.equal(parseValidatorVerdict('Truncated report with no verdict', 'completed'), 'RETRY')
  assert.equal(parseValidatorVerdict('', 'completed'), 'RETRY')

  // >= 2 verdict lines -> ERROR.
  assert.equal(parseValidatorVerdict('MISSION_VERDICT: RETRY\nActually fine.\nMISSION_VERDICT: PASS', 'completed'), 'ERROR')
  assert.equal(parseValidatorVerdict('MISSION_VERDICT: PASS\nMISSION_VERDICT: PASS', 'completed'), 'ERROR')

  // Mid-body only (not last non-empty line) -> ERROR.
  assert.equal(parseValidatorVerdict('MISSION_VERDICT: PASS\nPS: wait actually broken', 'completed'), 'ERROR')

  // Newline after `:` -> ERROR.
  assert.equal(parseValidatorVerdict('Summary\nMISSION_VERDICT:\nPASS', 'completed'), 'ERROR')

  // Malformed / unknown token / lowercase -> ERROR.
  assert.equal(parseValidatorVerdict('MISSION_VERDICT: pass', 'completed'), 'ERROR')
  assert.equal(parseValidatorVerdict('MISSION_VERDICT: MAYBE', 'completed'), 'ERROR')
  assert.equal(parseValidatorVerdict('MISSION_VERDICT: PASS (almost)', 'completed'), 'ERROR')
})

test('P0 + P2 + FEAT-03: huge task descriptions, report_path immutable snapshot, fail-closed snapshot error, and attemptsRun vs roundsUsed', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    const started = await h.cmd('Đánh giá toàn diện hệ thống lớn')
    assert.equal(started.kind, 'success')
    assert.equal(h.goals.get(h.agent).maxGoalRounds, MISSION_GOAL_MAX_ROUNDS)
    assert.equal(MISSION_GOAL_MAX_ROUNDS, 48)

    const bigDesc = 'Tiêu chí kiểm tra chi tiết. '.repeat(350)
    const tasks = Array.from({ length: 8 }, (_, idx) => ({
      id: `task-${idx + 1}`,
      subject: `Phân tích mảng ${idx + 1}`,
      description: bigDesc,
    }))
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    const approved = await h.callTool('mission_propose_plan', {
      title: 'Đánh giá lớn 8 mảng',
      summary: 'Chạy 8 gói readonly song song.',
      tasks,
    })
    assert.equal(approved.entry.isError, false)
    const plan = h.control.getPlan(h.agent)
    assert.ok(plan.tasks.every(t => t.mode === 'readonly'))

    const cycleBefore = plan.validationCycle
    const d1 = await h.callTool('mission_dispatch', {})
    assert.equal(d1.entry.value.started.length, 4)
    assert.equal(plan.validationCycle, cycleBefore + 1)
    await settleJobs(plan, jobs => {
      for (const j of jobs) h.pendingActivations.get(j.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })

    const d2 = await h.callTool('mission_dispatch', {})
    assert.equal(d2.entry.value.started.length, 4)
    assert.equal(plan.validationCycle, cycleBefore + 2)
    await settleJobs(plan, jobs => {
      for (const j of jobs) h.pendingActivations.get(j.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })

    // Write 48 KB report file inside the Lead workspace and pass via report_path.
    const reportPath = join(main, 'candidate-v1.md')
    const originalContent = `# Báo cáo tổng hợp v1\n\n${'Dữ liệu chi tiết và bằng chứng mã nguồn.\n'.repeat(1200)}`
    writeFileSync(reportPath, originalContent, 'utf8')

    // Attempt 1 crashes with stopReason: 'error' -> attemptsRun=1, roundsUsed=0 (does NOT burn round budget!).
    const valErr = await h.callTool('mission_validate', { report_path: reportPath })
    assert.equal(valErr.entry.isError, false)
    assert.equal(valErr.entry.value.validation_round, 1)
    assert.ok(valErr.entry.value.snapshot_path && existsSync(valErr.entry.value.snapshot_path))
    // Mutate source immediately -> snapshot MUST remain immutable!
    writeFileSync(reportPath, '# ĐÃ BỊ GHI ĐÈ GIỮA CHỪNG\n', 'utf8')
    assert.equal(readFileSync(valErr.entry.value.snapshot_path, 'utf8'), originalContent)
    assert.ok(h.dispatchedSpecs.at(-1).prompt.length <= MAX_DISPATCH_PROMPT_CHARS)
    assert.ok(h.dispatchedSpecs.at(-1).prompt.includes(valErr.entry.value.snapshot_path))

    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'error', output: [{ type: 'text', text: 'boom' }] })
    })
    assert.equal(plan.lastValidation.verdict, 'ERROR')
    assert.equal(plan.attemptsRun, 1)
    assert.equal(plan.roundsUsed, 0)

    // Attempt 2 omits MISSION_VERDICT -> fail-closed RETRY -> attemptsRun=2, roundsUsed=1!
    const valRetry = await h.callTool('mission_validate', { candidate_report: 'Báo cáo inline v1' })
    assert.equal(valRetry.entry.value.validation_round, 1)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Báo cáo bị cắt cụt giữa chừng không có dòng kết luận.' }],
      })
    })
    assert.equal(plan.lastValidation.verdict, 'RETRY')
    assert.equal(plan.attemptsRun, 2)
    assert.equal(plan.roundsUsed, 1)

    // Attempt 3 returns PASS_WITH_NOTES -> seals cleanly!
    const valPass = await h.callTool('mission_validate', { candidate_report: 'Bản tổng hợp inline ngắn gọn.' })
    assert.equal(valPass.entry.value.validation_round, 2)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Đạt cốt lõi.\nMISSION_VERDICT: PASS_WITH_NOTES' }],
      })
    })
    assert.equal(plan.lastValidation.verdict, 'PASS_WITH_NOTES')
    assert.equal(plan.attemptsRun, 3)
    assert.equal(plan.roundsUsed, 2)

    const sealed = await h.callTool('mission_complete', { summary: 'Hoàn tất kèm lưu ý nhỏ' })
    assert.equal(sealed.entry.isError, false)
    assert.equal(sealed.entry.value.status, 'completed')
    assert.equal(sealed.entry.value.validator_verdict, 'PASS_WITH_NOTES')
    assert.equal(h.goals.get(h.agent).phase, 'complete')
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('BUG-P0-02: snapshot write failure (stateDir=null) throws & aborts runValidator instead of falling back to mutable report_path', async () => {
  const { base, main } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir: null })
  try {
    await h.cmd('Test snapshot fail-closed')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Snap test',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1' }],
    })
    await h.callTool('mission_dispatch', {})
    const plan = h.control.getPlan(h.agent)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })

    const reportPath = join(main, 'mutable-report.md')
    writeFileSync(reportPath, '# Mutable draft\n', 'utf8')
    const res = await h.callTool('mission_validate', { report_path: reportPath })
    assert.equal(res.entry.isError, true)
    assert.match(res.entry.content[0].text, /snapshot|stateDir/i)
    assert.equal(plan.jobs.size, 0)
    assert.equal(plan.phase, 'executing')
    // Must NEVER dispatch Validator without snapshot!
    assert.equal(h.dispatchedSpecs.filter(s => s.role === 'validator').length, 0)
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('BUG-P1-04 + BUG-P1-10: escalation rejects invalid/empty/wrong-id answers, allows custom note on seal, handles ASK_TIMED_OUT & ASK_ABORTED', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir, maxValidationRounds: 1 })
  try {
    await h.cmd('Kiểm tra escalation')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Escalation test',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'Task 1', description: 'Check' }],
    })
    await h.callTool('mission_dispatch', {})
    const plan = h.control.getPlan(h.agent)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done' }] })
    })

    // 1 RETRY round hits cap 1/1.
    await h.callTool('mission_validate', { candidate_report: 'Draft v1' })
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Bad\nMISSION_VERDICT: RETRY' }] })
    })

    // Unknown / wrong-id / empty answer MUST NOT increment maxValidationRounds!
    h.nextAnswers.push({ answers: [{ id: 'wrong-id', selected: ['Anything'] }] })
    const badAns1 = await h.callTool('mission_complete', { summary: 'S' })
    assert.equal(badAns1.entry.isError, false)
    assert.equal(badAns1.entry.value.status, 'invalid_answer')
    assert.equal(plan.maxValidationRounds, 1)

    h.nextAnswers.push({ answers: [{ id: 'mission-validation-escalation', selected: [] }] })
    const badAns2 = await h.callTool('mission_complete', { summary: 'S' })
    assert.equal(badAns2.entry.value.status, 'invalid_answer')
    assert.equal(plan.maxValidationRounds, 1)

    // ASK_TIMED_OUT pauses cleanly & blocks Goal.
    h.nextAnswers.push(() => { const e = new Error('timeout'); e.code = 'ASK_TIMED_OUT'; throw e })
    const timed = await h.callTool('mission_complete', { summary: 'S' })
    assert.equal(timed.entry.isError, false)
    assert.equal(timed.entry.value.status, 'timed_out')
    assert.equal(timed.batch.concluded, true)
    assert.equal(h.goals.get(h.agent).phase, 'blocked')

    // Resume Goal & test ASK_ABORTED -> returns error cleanly without mutating cap.
    const gBlocked = h.goals.get(h.agent)
    h.goals.resume(h.agent, { id: gBlocked.id, revision: gBlocked.revision })
    h.nextAnswers.push(() => { const e = new Error('aborted'); e.code = 'ASK_ABORTED'; throw e })
    const aborted = await h.callTool('mission_complete', { summary: 'S' })
    assert.equal(aborted.entry.isError, true)
    assert.match(aborted.entry.content[0].text, /ASK_ABORTED/)
    assert.equal(plan.maxValidationRounds, 1)

    // Seal with warning ALLOWS optional custom warning note!
    h.nextAnswers.push({
      answers: [{
        id: 'mission-validation-escalation',
        selected: ['Chấp nhận & Đóng Mission (kèm cảnh báo)'],
        custom: 'Sẽ xử lý nợ kỹ thuật ở sprint sau',
      }],
    })
    const sealed = await h.callTool('mission_complete', { summary: 'Đóng kèm cảnh báo' })
    assert.equal(sealed.entry.isError, false)
    assert.equal(sealed.entry.value.status, 'completed')
    assert.equal(sealed.entry.value.validator_verdict, 'PASSED_WITH_WARNING')
    assert.match(plan.finalSummary, /sprint sau/)
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Goal UI sync + BUG-P1-05 + BUG-P1-06: Goal guard, edit invalidates PASS without overwriting title, block syncs paused, completed ignores Goal events', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    await h.cmd('Tối ưu hiệu năng truy vấn SQL')
    const g1 = h.goals.get(h.agent)
    assert.ok(g1)
    const plan = h.control.getPlan(h.agent)

    // BUG-P1-06: tools.guard MUST deny create_goal & update_goal on Lead while plan.goalId !== null!
    assert.equal(h.root.tools.checkGuards({ name: 'create_goal', agent: h.agent })?.info?.code, 'MISSION_GOAL_MANAGED')
    assert.equal(h.root.tools.checkGuards({ name: 'update_goal', agent: h.agent })?.info?.code, 'MISSION_GOAL_MANAGED')

    // Approve plan, finish task, pass Validator.
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Tối ưu SQL toàn diện',
      summary: '1 bước',
      tasks: [{ id: 'sql-1', subject: 'Audit index', description: 'Đọc query plan' }],
    })
    // Immutable approval binding: canonical SHA-256 + timestamp + monotonic version.
    const { computePlanHash } = await import('../index.js')
    assert.match(plan.planHash, /^[a-f0-9]{64}$/)
    assert.equal(plan.planHash, computePlanHash(plan))
    assert.ok(Date.parse(plan.approvedAt))
    assert.equal(plan.planVersion, 1)
    assert.equal(plan.pendingReapproval, false)
    await h.callTool('mission_dispatch', {})
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })
    await h.callTool('mission_validate', { candidate_report: 'Pass report' })
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'OK\nMISSION_VERDICT: PASS' }],
      })
    })
    assert.equal(plan.validatedCycle, plan.validationCycle)

    // P0-3: Goal edit revokes the previous approval and requires re-approval while
    // preserving worktrees/evidence (BUG-P1-05 title preservation still holds).
    const cycleBeforeEdit = plan.validationCycle
    const versionBeforeEdit = plan.planVersion
    const gCurr = h.goals.get(h.agent)
    h.goals.edit(h.agent, { id: gCurr.id, revision: gCurr.revision }, { objective: '[Mission] Tối ưu SQL + Redis cache' })
    assert.equal(plan.objective, 'Tối ưu SQL + Redis cache')
    assert.equal(plan.title, 'Tối ưu SQL toàn diện') // NOT overwritten!
    assert.equal(plan.approved, false)
    assert.equal(plan.phase, 'planning')
    assert.equal(plan.pendingReapproval, true)
    assert.equal(plan.planHash, null)
    assert.equal(plan.planVersion, versionBeforeEdit)
    assert.equal(plan.validationCycle, cycleBeforeEdit + 1)
    assert.equal(plan.validatedCycle, -1)
    assert.equal(plan.lastValidation, null)
    // Lead is notified to re-propose rather than continuing with a stale approval.
    assert.ok(h.sentFollowups.some(m => /duyệt lại kế hoạch|mission_propose_plan/i.test(m.content?.[0]?.text ?? '')))

    // Dispatching or validating under the revoked approval must fail.
    const blockedDispatch = await h.callTool('mission_dispatch', {})
    assert.equal(blockedDispatch.entry.isError, true)
    assert.match(blockedDispatch.entry.content[0].text, /chưa được duyệt|mission_propose_plan/i)
    const blockedValidate = await h.callTool('mission_validate', { candidate_report: 'stale approval' })
    assert.equal(blockedValidate.entry.isError, true)

    // Re-propose (new objective) and approve a new immutable revision.
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    const reapproved = await h.callTool('mission_propose_plan', {
      title: 'Tối ưu SQL toàn diện',
      summary: 'Kế hoạch chỉnh theo phạm vi Redis',
      tasks: [{ id: 'sql-1', subject: 'Audit index + Redis', description: 'Đọc query plan' }],
    })
    assert.equal(reapproved.entry.value.approved, true)
    assert.equal(plan.pendingReapproval, false)
    assert.equal(plan.planVersion, versionBeforeEdit + 1)
    assert.match(plan.planHash, /^[a-f0-9]{64}$/)
    assert.ok(Date.parse(plan.approvedAt))
    // Freshly proposed task is pending again after re-approval.
    await h.callTool('mission_dispatch', {})
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })

    // BUG-P1-05: Goal block syncs paused=true + blockedReason!
    const gAfterEdit = h.goals.get(h.agent)
    h.goals.block(h.agent, { id: gAfterEdit.id, revision: gAfterEdit.revision }, { code: 'need-input', message: 'Chờ cấu hình Redis' })
    assert.equal(plan.paused, true)
    assert.deepEqual(plan.blockedReason, { code: 'need-input', message: 'Chờ cấu hình Redis' })

    // Goal resume unpauses & clears blockedReason.
    const gBlocked = h.goals.get(h.agent)
    h.goals.resume(h.agent, { id: gBlocked.id, revision: gBlocked.revision })
    assert.equal(plan.paused, false)
    assert.equal(plan.blockedReason, null)

    // Re-validate and seal.
    await h.callTool('mission_validate', { candidate_report: 'Pass after edit' })
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'OK\nMISSION_VERDICT: PASS' }],
      })
    })
    await h.callTool('mission_complete', { summary: 'Done' })
    assert.equal(plan.phase, 'completed')

    // After completion, Goal guard lifts & onGoalChanged ignores events!
    assert.equal(h.root.tools.checkGuards({ name: 'create_goal', agent: h.agent }), undefined)
    h.control.onGoalChanged({ agent: h.agent, change: { operation: 'pause', ref: { id: plan.goalId } } })
    assert.equal(plan.paused, false)

    // Pre-existing manual Goal is NOT overwritten and goalId === null so create_goal/update_goal are NOT denied!
    await h.cmd('clear')
    const manual = h.goals.create(h.agent, { objective: 'Goal thủ công' })
    await h.cmd('Mission mới không đè Goal thủ công')
    assert.equal(h.control.getPlan(h.agent).goalId, null)
    assert.equal(h.goals.get(h.agent).id, manual.id)
    // The Goal guard itself does NOT apply (goalId is null); only the planning
    // guard blocks mutation while the new plan is still being drafted.
    const manualGoalDenial = h.root.tools.checkGuards({ name: 'update_goal', agent: h.agent })
    assert.notEqual(manualGoalDenial?.info?.code, 'MISSION_GOAL_MANAGED')
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('T-05 + BUG-P0-03 + FEAT-01: stuck dispose -> stopping-unconfirmed protects worktree, blocks plain clear, /mission rescue & clear --force work cleanly', async () => {
  const { base, main, stateDir } = makeGitRepo()
  let neverResolveDispose = new Promise(() => {})
  const h = await setupHarness({
    repoDir: main,
    stateDir,
    configOverrides: { disposeGraceMs: 5_000, workerTimeoutMs: 60_000 },
    customDispatch: async (_ctx, _inv, spec) => {
      return {
        name: spec.name,
        childId: 'hung-child-1',
        result: new Promise(() => {}), // Never settles!
        dispose: () => neverResolveDispose, // Stuck dispose!
      }
    },
  })
  try {
    await h.cmd('Test hung job')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Hung job',
      summary: '1 worktree task',
      tasks: [{ id: 'wt-1', subject: 'Edit', description: 'Modify', mode: 'worktree', write_scopes: ['README.md'] }],
    })
    const disp = await h.callTool('mission_dispatch', {})
    const wtCwd = disp.entry.value.started[0].cwd
    assert.ok(existsSync(wtCwd))

    const plan = h.control.getPlan(h.agent)
    const job = [...plan.jobs][0]
    // Simulate a stopping-unconfirmed state (e.g. after timeout + dispose exceeded grace window).
    job.state = 'stopping-unconfirmed'
    plan.protectedPaths.add(job.worktreeTop)

    // Plain `/mission clear` MUST refuse when stopping-unconfirmed jobs exist!
    const refused = await h.cmd('clear')
    assert.equal(refused.kind, 'error')
    assert.match(refused.text, /stopping-unconfirmed/)
    assert.match(refused.text, /rescue|clear --force/)

    // `/mission rescue` interrupts child, releases job, preserves worktree on disk & records kept!
    const rescued = await h.cmd('rescue')
    assert.equal(rescued.kind, 'success')
    assert.match(rescued.text, /giải cứu/)
    assert.deepEqual(h.interruptedIds, ['hung-child-1'])
    assert.equal(plan.jobs.size, 0)
    assert.equal(plan.tasks[0].status, 'failed')
    assert.ok(existsSync(wtCwd))

    // Start again and test `/mission clear --force` directly with hung job!
    await h.callTool('mission_dispatch', {})
    assert.equal(plan.jobs.size, 1)
    const forced = await h.cmd('clear --force')
    assert.equal(forced.kind, 'success')
    assert.match(forced.text, /--force/)
    assert.equal(h.control.getPlan(h.agent), undefined)
    assert.equal(h.goals.get(h.agent), undefined)
    // Worktree preserved on disk and recorded in `/mission worktrees`!
    assert.ok(existsSync(wtCwd))
    const wtList = await h.cmd('worktrees')
    assert.match(wtList.text, /wt-1/)
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('BUG-P1-01 + BUG-P1-02 + BUG-P1-03: concurrent dispatch mutex, clear mid-ensureWorktree cleans up & blocks resurrection, exact rollback & partial multi-task failure', async () => {
  const { base, main, stateDir } = makeGitRepo()
  let wtGateResolve
  let wtCallCount = 0
  let failSecondTask = false
  const { ensureTaskWorktree } = await import('../worktree.js')

  const h = await setupHarness({
    repoDir: main,
    stateDir,
    configOverrides: { maxWorkers: 2 },
    customEnsureWorktree: async (rootCwd, opts) => {
      wtCallCount++
      const created = await ensureTaskWorktree(rootCwd, opts)
      if (wtGateResolve) {
        const wait = wtGateResolve
        wtGateResolve = null
        await wait
      }
      return created
    },
    customDispatch: async (_ctx, _inv, spec) => {
      if (failSecondTask && spec.label.includes('t2')) {
        throw new Error('simulated second worker startup failure')
      }
      let resFn
      const result = new Promise(resolve => { resFn = resolve })
      h.pendingActivations.set(spec.name, { spec, resolve: resFn })
      return { name: spec.name, childId: `c-${spec.name}`, result, dispose: async () => {} }
    },
  })
  try {
    await h.cmd('Concurrency & rollback tests')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Concurrency',
      summary: '3 tasks',
      tasks: [
        { id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' },
        { id: 't2', subject: 'T2', description: 'D2', mode: 'readonly' },
        { id: 't3', subject: 'T3', description: 'D3', mode: 'worktree', write_scopes: ['README.md'] },
      ],
    })
    const plan = h.control.getPlan(h.agent)

    // BUG-P1-03: mark t2 previously 'failed' and make t2 fail on start while t1 starts -> returns { started: [t1], failed: [t2] } and preserves t2='failed'!
    plan.tasks[1].status = 'failed'
    failSecondTask = true
    const partial = await h.callTool('mission_dispatch', { task_ids: ['t1', 't2'] })
    assert.equal(partial.entry.isError, false)
    assert.equal(partial.entry.value.started.length, 1)
    assert.equal(partial.entry.value.started[0].task_id, 't1')
    assert.equal(partial.entry.value.failed.length, 1)
    assert.equal(partial.entry.value.failed[0].task_id, 't2')
    assert.equal(plan.tasks[1].status, 'failed') // Rolled back to exact previous status, NOT blindly 'pending'!
    failSecondTask = false

    // Concurrent dispatch while t1 is running: maxWorkers=2, so only 1 slot left; two simultaneous calls MUST NOT double-dispatch t2!
    const [r1, r2] = await Promise.all([
      h.callTool('mission_dispatch', { task_ids: ['t2'] }),
      h.callTool('mission_dispatch', { task_ids: ['t2'] }),
    ])
    const successes = [r1, r2].filter(r => !r.entry.isError)
    const errors = [r1, r2].filter(r => r.entry.isError)
    assert.equal(successes.length, 1)
    assert.equal(errors.length, 1)
    assert.equal(plan.jobs.size, 2)

    await settleJobs(plan, jobs => {
      for (const j of jobs) h.pendingActivations.get(j.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })

    // BUG-P1-02: /mission clear mid-ensureWorktree cleans up newly created worktree and refuses state resurrection!
    let releaseWtGate
    wtGateResolve = new Promise(resolve => { releaseWtGate = resolve })
    const dispPromise = h.callTool('mission_dispatch', { task_ids: ['t3'] })
    // Wait a tick for ensureWorktree to enter and pause at wtGateResolve.
    await new Promise(resolve => setImmediate(resolve))
    const cleared = await h.cmd('clear --force')
    assert.equal(cleared.kind, 'success')
    releaseWtGate()
    const dispAfterClear = await dispPromise
    assert.equal(dispAfterClear.entry.isError, true)
    assert.equal(wtCallCount, 1)
    // State MUST NOT resurrect on disk!
    await h.control.flushStore(h.agent.session.id)
    assert.equal(h.control.getPlan(h.agent), undefined)
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('BUG-P1-05 + BUG-P1-12 + BUG-P0-05: pause during plan-review rejects approval, CAS retry/reopen on team task sync, unsupported-version refuses overwrite', async () => {
  const { base, main, stateDir } = makeGitRepo()
  let casFailedOnce = false
  const actions = []
  let mockTeamTask = { id: 'tt-1', revision: 1, status: 'completed' }

  const h = await setupHarness({
    repoDir: main,
    stateDir,
    teamTaskHooks: {
      createTask: async () => ({ ...mockTeamTask, status: 'pending' }),
      getTask: () => ({ ...mockTeamTask }),
      updateTask: async (_agent, req) => {
        actions.push(req.action)
        if (!casFailedOnce && req.action === 'reopen') {
          casFailedOnce = true
          mockTeamTask.revision = 2
          const err = new Error('TASK_STALE_REVISION')
          err.code = 'TASK_STALE_REVISION'
          throw err
        }
        mockTeamTask.revision++
        if (req.action === 'reopen') mockTeamTask.status = 'pending'
        else if (req.action === 'reassign') mockTeamTask.status = 'in_progress'
        else if (req.action === 'complete') mockTeamTask.status = 'completed'
        return { ...mockTeamTask }
      },
    },
  })
  try {
    await h.cmd('Test pause during plan review')
    // Pause while interaction.ask() is awaiting user response -> approval MUST be rejected!
    let resolveAsk
    h.nextAnswers.push(() => new Promise(resolve => { resolveAsk = resolve }))
    const proposePromise = h.callTool('mission_propose_plan', {
      title: 'Race review',
      summary: 'S',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1' }],
    })
    await new Promise(resolve => setImmediate(resolve))
    await h.cmd('pause')
    resolveAsk({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    const proposeRes = await proposePromise
    assert.equal(proposeRes.entry.isError, true)
    assert.match(proposeRes.entry.content[0].text, /tạm dừng|thay đổi/)
    assert.equal(h.control.getPlan(h.agent).approved, false)

    // Resume, approve, dispatch & fail worker on a completed team task -> triggers CAS retry + reopen!
    await h.cmd('resume')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'CAS test',
      summary: 'S',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1' }],
    })
    await h.callTool('mission_dispatch', {})
    const plan = h.control.getPlan(h.agent)
    // Simulate team task somehow marked completed externally before worker finishes with failure.
    mockTeamTask.status = 'completed'
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'error', output: [{ type: 'text', text: 'fail' }] })
    })
    assert.ok(actions.filter(a => a === 'reopen').length >= 2) // 1 CAS failure + 1 successful retry
    assert.equal(mockTeamTask.status, 'pending')
  } finally {
    await h.dispose()
  }

  // BUG-P0-05: unsupported-version (v99) on disk refuses load & overwrite, warns via logger.warn!
  const v99Dir = join(base, 'v99-state')
  const sessionsDir = join(v99Dir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const v99File = join(sessionsDir, `${sanitizeFileKey('session-res-1')}.json`)
  const v99Raw = JSON.stringify({ version: 99, sessionId: 'session-res-1', id: 'future', objective: 'Future', phase: 'executing', tasks: [] })
  writeFileSync(v99File, v99Raw, 'utf8')

  const h2 = await setupHarness({ repoDir: main, stateDir: v99Dir })
  try {
    assert.equal(h2.control.getPlan(h2.agent), undefined)
    assert.ok(h2.warnings.some(w => /schema|unsupported|mới hơn/i.test(w)))
    // Starting a new mission on this session MUST be blocked rather than overwriting v99!
    const blocked = await h2.cmd('Thử ghi đè v99')
    assert.equal(blocked.kind, 'error')
    assert.match(blocked.text, /schema mới hơn/)
    assert.equal(readFileSync(v99File, 'utf8'), v99Raw)
  } finally {
    await h2.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('T-05b: deterministic timer test for workerTimeoutMs deadline and bounded disposeGraceMs -> stopping-unconfirmed', async t => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({
    repoDir: main,
    stateDir,
    configOverrides: { workerTimeoutMs: 60_000, disposeGraceMs: 5_000 },
    customDispatch: async (_ctx, _inv, spec) => ({
      name: spec.name,
      childId: 'timeout-child-1',
      result: new Promise(() => {}), // hangs forever
      dispose: () => new Promise(() => {}), // dispose also hangs forever!
    }),
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await h.cmd('Test timer deadline')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Timeout test',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
    })
    await h.callTool('mission_dispatch', {})
    const plan = h.control.getPlan(h.agent)
    const job = [...plan.jobs][0]
    assert.equal(job.state, 'running')

    // Advance virtual clock past workerTimeoutMs (60_000ms) -> triggers stopJob!
    t.mock.timers.tick(60_000)
    await Promise.resolve()
    // Advance virtual clock past disposeGraceMs (5_000ms) -> bounds stuck dispose() and transitions to stopping-unconfirmed!
    t.mock.timers.tick(5_000)
    await job.stopping
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(job.state, 'stopping-unconfirmed')
    assert.equal(plan.tasks[0].status, 'failed')
    assert.ok(h.interruptedIds.includes('timeout-child-1'))
  } finally {
    t.mock.timers.reset()
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Validator timeout, HMR validator survival + stopJob interrupt, worker/validator promise rejection, dispatch early-returns, and kept-worktree seal + gc --prune-kept', async t => {
  const { base, main, stateDir, git } = makeGitRepo()
  let rejectNextWorker = false
  let rejectNextValidator = false
  let hangValidator = false
  let throwDispose = false

  const h = await setupHarness({
    repoDir: main,
    stateDir,
    configOverrides: {
      maxWorkers: 1,
      workerTimeoutMs: 60_000,
      validatorTimeoutMs: 60_000,
      disposeGraceMs: 5_000,
      // This scenario exercises the mission-wide escalation mechanics; the
      // default scope is now per-milestone.
      validationBudgetScope: 'mission',
    },
    customDispatch: async (_ctx, _inv, spec) => {
      h.dispatchedSpecs.push(spec)
      if (spec.role === 'worker' && rejectNextWorker) {
        rejectNextWorker = false
        return {
          name: spec.name,
          childId: 'wk-rej-1',
          result: Promise.reject(new Error('worker-transport-crash')),
          dispose: async () => {},
        }
      }
      if (spec.role === 'validator' && rejectNextValidator) {
        rejectNextValidator = false
        return {
          name: spec.name,
          childId: 'val-rej-1',
          result: Promise.reject(new Error('validator-transport-crash')),
          dispose: async () => {},
        }
      }
      if (spec.role === 'validator' && hangValidator) {
        hangValidator = false
        return {
          name: spec.name,
          childId: 'val-hang-1',
          result: new Promise(() => {}),
          dispose: async () => {
            if (throwDispose) throw new Error('dispose-boom')
          },
        }
      }
      let resFn
      const result = new Promise(resolve => { resFn = resolve })
      h.pendingActivations.set(spec.name, { spec, resolve: resFn })
      return { name: spec.name, childId: `c-${h.dispatchedSpecs.length}`, result, dispose: async () => {} }
    },
  })
  try {
    await h.cmd('Deep edge coverage')

    // Propose with ASK_ABORTED then revise with feedback then approve.
    h.nextAnswers.push(() => { const e = new Error('aborted'); e.code = 'ASK_ABORTED'; throw e })
    const planArgs = {
      title: 'Edge Plan',
      summary: '2 tasks',
      tasks: [
        { id: 't1', subject: 'Worktree task', description: 'Edit README', mode: 'worktree', write_scopes: ['README.md'] },
        { id: 't2', subject: 'Readonly task', description: 'Inspect', mode: 'readonly' },
      ],
    }
    const abortedProp = await h.callTool('mission_propose_plan', planArgs)
    assert.equal(abortedProp.entry.isError, true)
    assert.match(abortedProp.entry.content[0].text, /ASK_ABORTED/)

    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Chỉnh sửa kế hoạch'], custom: 'Thêm chi tiết' }] })
    const revProp = await h.callTool('mission_propose_plan', planArgs)
    assert.equal(revProp.entry.value.status, 'revise')
    assert.equal(revProp.entry.value.feedback, 'Thêm chi tiết')

    // Exercise Goal pause + exhausted rounds + approve resume path.
    await h.cmd('pause')
    h.goals._setRounds(h.agent, h.goals.get(h.agent).maxGoalRounds)
    await h.cmd('resume')

    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', planArgs)
    const plan = h.control.getPlan(h.agent)

    // Worker promise rejection path -> task fails cleanly and releases slot.
    rejectNextWorker = true
    const rejDisp = await h.callTool('mission_dispatch', { task_ids: ['t2'] })
    assert.equal(rejDisp.entry.isError, false)
    await settleJobs(plan, () => {})
    assert.equal(plan.tasks.find(x => x.id === 't2').status, 'failed')

    // Dispatch t1 (maxWorkers=1) -> second dispatch hits availableSlots === 0 early return!
    const d1 = await h.callTool('mission_dispatch', { task_ids: ['t1'] })
    const wtCwd = d1.entry.value.started[0].cwd
    const atCap = await h.callTool('mission_dispatch', {})
    assert.equal(atCap.entry.value.started.length, 0)
    assert.deepEqual(atCap.entry.value.deferred_task_ids, ['t2'])

    // Make an unmerged commit in t1's worktree so completeMission keeps it!
    writeFileSync(join(wtCwd, 'README.md'), '# Unmerged change\n')
    git(wtCwd, 'add', 'README.md')
    git(wtCwd, 'commit', '-qm', 'unmerged commit')

    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })

    // Finish t2 cleanly, then call mission_dispatch with no ready tasks left -> candidates.length === 0 early return!
    await h.callTool('mission_dispatch', { task_ids: ['t2'] })
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })
    const noReady = await h.callTool('mission_dispatch', {})
    assert.equal(noReady.entry.value.started.length, 0)

    // Validator rejection path -> verdict ERROR, roundsUsed stays 0!
    rejectNextValidator = true
    await h.callTool('mission_validate', { candidate_report: 'R1', allow_unmerged: true })
    await settleJobs(plan, () => {})
    assert.equal(plan.lastValidation.verdict, 'ERROR')
    assert.equal(plan.roundsUsed, 0)

    // Validator timeout + throwing activation.dispose() -> stopping-unconfirmed + interrupt!
    t.mock.timers.enable({ apis: ['setTimeout'] })
    hangValidator = true
    throwDispose = true
    await h.callTool('mission_validate', { candidate_report: 'R2', allow_unmerged: true })
    const vJob = [...plan.jobs][0]
    t.mock.timers.tick(60_000)
    await vJob.stopping
    await Promise.resolve()
    await Promise.resolve()
    t.mock.timers.reset()
    assert.equal(vJob.state, 'stopping-unconfirmed')
    assert.equal(plan.lastValidation.verdict, 'ERROR')
    assert.ok(h.interruptedIds.includes('val-hang-1'))

    // Rescue the stopping-unconfirmed validator, then pass validation & check projection wire view includes `lastValidation.summary` (Issue #4)!
    await h.cmd('rescue')
    await h.callTool('mission_validate', { candidate_report: 'R3', allow_unmerged: true })
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'All good' }],
        structured: {
          verdict: 'PASS',
          summary: 'Kiểm định hoàn hảo',
          blockers: [],
          notes: [],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'Verified README.md diff and readonly audit report' }],
        },
      })
    })
    const wireView = h.control.getMissionView(h.agent)
    assert.equal(wireView.lastValidation.verdict, 'PASS')
    assert.equal(wireView.lastValidation.summary, 'Kiểm định hoàn hảo')

    // Complete mission with unmerged worktree -> kept_worktrees === 1 & recorded to store!
    // Diagnostic PASS with allow_unmerged consumes the last attempt and cannot
    // authorize an ordinary seal; the user must explicitly confirm a warning seal.
    h.nextAnswers.push({
      answers: [{ id: 'mission-validation-escalation', selected: ['Chấp nhận & Đóng Mission (kèm cảnh báo)'] }],
    })
    const sealed = await h.callTool('mission_complete', { summary: 'Done with kept wt' })
    assert.equal(sealed.entry.isError, false)
    assert.equal(sealed.entry.value.status, 'completed')
    assert.equal(sealed.entry.value.kept_worktrees, 1)

    // Test Issue #5: HMR-surviving Validator child interrupted on forget()/clear AND settled via onSubagentEnd!
    const hmrChildId = 'hmr-val-99'
    const hmrInterrupted = []
    const hmrPlan = {
      version: 3,
      sessionId: 'session-res-1',
      id: 'hmr-m1',
      objective: 'HMR validator test',
      phase: 'validating',
      approved: true,
      paused: false,
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', status: 'completed', mode: 'readonly', blockedBy: [] }],
      activeJobs: [{ childId: hmrChildId, taskId: null, role: 'validator', worktreeTop: null, state: 'running', startedAt: Date.now() }],
    }
    const hmrStateDir = join(base, 'hmr-val-state')
    mkdirSync(join(hmrStateDir, 'sessions'), { recursive: true })
    writeFileSync(join(hmrStateDir, 'sessions', `${sanitizeFileKey('session-res-1')}.json`), JSON.stringify(hmrPlan), 'utf8')

    const makeHmrControl = () => createController({
      get: k => {
        if (k === 'agents') return { get: id => (id === 'session-res-1' ? h.agent : id === hmrChildId ? { id: hmrChildId } : undefined) }
        if (k === 'subagents') return { rootOf: () => h.agent, listDescendants: async () => [{ kind: 'child', id: hmrChildId, activity: 'running' }], interrupt: id => hmrInterrupted.push(id) }
        if (k === 'workingDirectory') return { get: () => main }
        return undefined
      },
      logger: { warn: () => {} },
    }, { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'single', maxWorkers: 2 }, { stateDir: hmrStateDir, wakeBatchMs: 0 })

    // Sub-case A: onSubagentEnd settles HMR-surviving validator cleanly with PASS!
    const cA = makeHmrControl()
    const pA = cA.getPlan(h.agent)
    await Promise.resolve(); await Promise.resolve()
    assert.equal(pA.jobs.size, 1)
    assert.equal(pA.phase, 'validating')
    cA.onSubagentEnd({ id: hmrChildId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Verified\nMISSION_VERDICT: PASS' }] })
    assert.equal(pA.jobs.size, 0)
    assert.equal(pA.lastValidation.verdict, 'PASS')
    assert.equal(pA.phase, 'executing')
    await cA.dispose()

    // Sub-case B: forget()/dispose() on HMR-surviving child (no activation handle) MUST call subagents.interrupt(childId, { kind: 'user' })!
    writeFileSync(join(hmrStateDir, 'sessions', `${sanitizeFileKey('session-res-1')}.json`), JSON.stringify(hmrPlan), 'utf8')
    const cB = makeHmrControl()
    cB.getPlan(h.agent)
    await Promise.resolve(); await Promise.resolve()
    await cB.onAgentDisposed(h.agent)
    assert.ok(hmrInterrupted.includes(hmrChildId))
    await cB.dispose()
  } finally {
    t.mock.timers.reset()
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('readReportFileSingleFd validation errors, stopJob hanging start timeout, and gc --prune-kept on real disk worktree', async t => {
  const { base, main, stateDir, git } = makeGitRepo()
  let hangStart = false
  let onHangStartEntered = null
  let rejectManual = false
  const h = await setupHarness({
    repoDir: main,
    stateDir,
    configOverrides: { disposeGraceMs: 5_000 },
    customDispatch: async (_ctx, _inv, spec) => {
      if (hangStart) {
        onHangStartEntered?.()
        return new Promise(() => {})
      }
      if (rejectManual) {
        return {
          name: spec.name,
          childId: 'mn-rej',
          result: Promise.reject(new Error('manual-crash')),
          dispose: async () => {},
        }
      }
      return {
        name: spec.name,
        childId: 'ok-child',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] }),
        dispose: async () => {},
      }
    },
  })
  try {
    await h.cmd('Report & GC edge cases')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'FD & GC',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
    })
    await h.callTool('mission_dispatch', {})
    const plan = h.control.getPlan(h.agent)
    await settleJobs(plan, () => {})

    // 1. report_path error branches inside the workspace: missing, directory, empty, whitespace-only, >512KB.
    const missing = await h.callTool('mission_validate', { report_path: join(main, 'nope.md') })
    assert.equal(missing.entry.isError, true)
    assert.match(missing.entry.content[0].text, /Không tìm thấy/)

    const dirPath = join(main, 'dir.md')
    mkdirSync(dirPath)
    const isDir = await h.callTool('mission_validate', { report_path: dirPath })
    assert.equal(isDir.entry.isError, true)
    assert.match(isDir.entry.content[0].text, /không phải tệp thường/)

    const emptyPath = join(main, 'empty.md')
    writeFileSync(emptyPath, '', 'utf8')
    const emptyRes = await h.callTool('mission_validate', { report_path: emptyPath })
    assert.equal(emptyRes.entry.isError, true)
    assert.match(emptyRes.entry.content[0].text, /đang rỗng/)

    const wsPath = join(main, 'ws.md')
    writeFileSync(wsPath, '   \n\t  ', 'utf8')
    const wsRes = await h.callTool('mission_validate', { report_path: wsPath })
    assert.equal(wsRes.entry.isError, true)
    assert.match(wsRes.entry.content[0].text, /khoảng trắng/)

    const bigPath = join(main, 'big.md')
    writeFileSync(bigPath, 'x'.repeat(513 * 1024), 'utf8')
    const bigRes = await h.callTool('mission_validate', { report_path: bigPath })
    assert.equal(bigRes.entry.isError, true)
    assert.match(bigRes.entry.content[0].text, /vượt quá giới hạn/)

    // 2. Retirement: manual start/confirm are rejected without dispatching.
    rejectManual = true
    const retiredStart = await h.cmd(`start validator ${main} :: check`)
    assert.equal(retiredStart.kind, 'error')
    assert.match(retiredStart.text, /đã bị gỡ bỏ/)
    const retiredConfirm = await h.cmd('confirm abcdef')
    assert.equal(retiredConfirm.kind, 'error')
    rejectManual = false

    // 3. `/mission gc --prune-kept` with a stale real worktree on disk (clean -> removed; dirty -> kept).
    const { ensureTaskWorktree } = await import('../worktree.js')
    const { recordKeptWorktrees } = await import('../state.js')
    const wtRoot = join(stateDir, 'worktrees')
    const cleanWt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, sessionId: 's', missionId: 'old-m', taskId: 'clean-t' })
    const dirtyWt = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, sessionId: 's', missionId: 'old-m', taskId: 'dirty-t' })
    writeFileSync(join(dirtyWt.cwd, 'uncommitted.txt'), 'keep me\n', 'utf8')
    const oldTs = Date.now() - 10 * 24 * 60 * 60 * 1000
    await recordKeptWorktrees(stateDir, [
      { worktreePath: cleanWt.worktreeTop, cwd: cleanWt.cwd, taskId: 'clean-t', branch: cleanWt.branch, reason: 'old', recordedAt: oldTs },
      { worktreePath: dirtyWt.worktreeTop, cwd: dirtyWt.cwd, taskId: 'dirty-t', branch: dirtyWt.branch, reason: 'dirty', recordedAt: oldTs },
    ])
    const gcRes = await h.cmd('gc --prune-kept')
    assert.equal(gcRes.kind, 'success')
    assert.match(gcRes.text, /đã gỡ 1, giữ lại 1/)
    assert.equal(existsSync(cleanWt.worktreeTop), false)
    assert.equal(existsSync(dirtyWt.worktreeTop), true)

    // 4. stopJob bounds hanging job.start via disposeGraceMs -> stopping-unconfirmed!
    t.mock.timers.enable({ apis: ['setTimeout'] })
    hangStart = true
    const enteredHang = new Promise(resolve => { onHangStartEntered = resolve })
    const hangPromise = h.callTool('mission_dispatch', { task_ids: ['t1'] })
    await enteredHang
    const forgetPromise = h.control.forget(h.agent, { deletePersisted: false })
    t.mock.timers.tick(5_000)
    await forgetPromise
    t.mock.timers.reset()
    await Promise.race([hangPromise, Promise.resolve()])
    // Verify warning was logged for hanging start stopJob timeout.
    assert.ok(h.warnings.some(w => /stopping-unconfirmed|quá thời gian/.test(w)))
    void git
  } finally {
    t.mock.timers.reset()
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0-4: mission_validate report_path containment blocks host files, traversal, dotfiles and symlink escapes before spawning', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    await h.cmd('Report containment')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Containment',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
    })
    await h.callTool('mission_dispatch', {})
    const plan = h.control.getPlan(h.agent)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })

    const outside = join(base, 'outside.md')
    writeFileSync(outside, '# outside secret\n', 'utf8')
    const link = join(main, 'leak.md')
    symlinkSync(outside, link)

    const cases = [
      ['/etc/passwd', /tệp văn bản/],
      ['/root/.ssh/id_rsa', /tệp văn bản/],
      [join(main, '..', 'outside.md'), /ngoài workspace/],
      [link, /symlink/],
      [join(main, '.env.md'), /nhạy cảm/],
    ]
    for (const [path, pattern] of cases) {
      if (path.endsWith('.env.md')) writeFileSync(path, 'TOKEN=x\n', 'utf8')
      const res = await h.callTool('mission_validate', { report_path: path })
      assert.equal(res.entry.isError, true, `expected "${path}" to be rejected`)
      assert.match(res.entry.content[0].text, pattern)
    }
    // Containment failures happen before attempt reservation or spawn.
    assert.equal(plan.attemptsRun, 0)
    assert.equal(h.dispatchedSpecs.filter(spec => spec.role === 'validator').length, 0)
    assert.equal(plan.jobs.size, 0)
    assert.equal(plan.phase, 'executing')

    // A valid in-workspace markdown report is accepted and snapshotted.
    const valid = join(main, 'candidate.md')
    writeFileSync(valid, '# Báo cáo\n\nMISSION_VERDICT: PASS\n', 'utf8')
    const ok = await h.callTool('mission_validate', { report_path: valid })
    assert.equal(ok.entry.isError, false)
    assert.ok(ok.entry.value.snapshot_path)
    assert.equal(plan.attemptsRun, 1)
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0-5: three ERROR attempts consume the validator budget, cap further runs, trigger escalation, and +1 extends it', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir, maxValidationRounds: 3 })
  try {
    await h.cmd('Attempt budget')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Budget',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
    })
    await h.callTool('mission_dispatch', {})
    const plan = h.control.getPlan(h.agent)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })

    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await h.callTool('mission_validate', { candidate_report: `R${attempt}` })
      assert.equal(res.entry.isError, false, `attempt ${attempt} should start`)
      await settleJobs(plan, jobs => {
        h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'error', output: [{ type: 'text', text: 'boom' }] })
      })
      assert.equal(plan.attemptsRun, attempt)
      assert.equal(plan.roundsUsed, 0)
      assert.equal(plan.lastValidation.verdict, 'ERROR')
    }

    const capped = await h.callTool('mission_validate', { candidate_report: 'R4' })
    assert.equal(capped.entry.isError, true)
    assert.match(capped.entry.content[0].text, /ngân sách|trần|lượt/)
    assert.equal(plan.attemptsRun, 3)

    // Escalation card opens instead of looping; invalid answers do not extend the cap.
    h.nextAnswers.push({ answers: [{ id: 'mission-validation-escalation', selected: [] }] })
    const escalate = await h.callTool('mission_complete', { summary: 'S' })
    assert.equal(escalate.entry.isError, false)
    assert.equal(escalate.entry.value.status, 'invalid_answer')
    assert.equal(plan.maxValidationRounds, 3)

    // Explicit +1 grant allows exactly one more attempt.
    h.nextAnswers.push({
      answers: [{ id: 'mission-validation-escalation', selected: ['Chạy thêm 1 vòng kiểm định'] }],
    })
    const extended = await h.callTool('mission_complete', { summary: 'S' })
    assert.equal(extended.entry.value.status, 'continue')
    assert.equal(plan.maxValidationRounds, 4)
    const fourth = await h.callTool('mission_validate', { candidate_report: 'R5' })
    assert.equal(fourth.entry.isError, false)
    assert.equal(plan.attemptsRun, 4)
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0-5: attempt is persisted before spawn (HMR cannot refund) and a late result cannot overwrite a timeout settlement', async t => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({
    repoDir: main,
    stateDir,
    configOverrides: { validatorTimeoutMs: 60_000, disposeGraceMs: 5_000 },
  })
  try {
    const startedCmd = await h.cmd('Reservation and settlement')
    assert.equal(startedCmd.kind, 'success', startedCmd.text)
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    const proposed = await h.callTool('mission_propose_plan', {
      title: 'Settlement',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
    })
    assert.equal(proposed.entry.isError, false, JSON.stringify(proposed.entry.content))
    const disp = await h.callTool('mission_dispatch', {})
    assert.equal(disp.entry.isError, false, JSON.stringify(disp.entry.content))
    const plan = h.control.getPlan(h.agent)
    assert.ok(plan)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })

    t.mock.timers.enable({ apis: ['setTimeout'] })
    const started = await h.callTool('mission_validate', { candidate_report: 'R1' })
    assert.equal(started.entry.isError, false)
    assert.equal(plan.attemptsRun, 1)

    // Durability: the reserved attempt is already on disk before the child settles.
    await h.control.flushStore(h.agent.session.id)
    const persistedPath = join(stateDir, 'sessions', `${sanitizeFileKey('session-res-1')}.json`)
    const persisted = JSON.parse(readFileSync(persistedPath, 'utf8'))
    assert.equal(persisted.attemptsRun, 1)
    assert.equal(persisted.phase, 'validating')

    const job = [...plan.jobs][0]
    const pending = h.pendingActivations.get(job.name)
    t.mock.timers.tick(60_000)
    await job.stopping
    await Promise.resolve()
    await Promise.resolve()
    t.mock.timers.reset()
    assert.equal(plan.lastValidation.verdict, 'ERROR')
    assert.match(plan.lastValidation.summary, /vượt quá giới hạn thời gian/)
    assert.equal(plan.attemptsRun, 1)
    assert.equal(plan.phase, 'executing')

    // Late PASS from the timed-out child must be ignored entirely.
    pending.resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Too late\nMISSION_VERDICT: PASS' }],
    })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(plan.lastValidation.verdict, 'ERROR')
    assert.match(plan.lastValidation.summary, /vượt quá giới hạn thời gian/)
    assert.equal(plan.attemptsRun, 1)
    assert.equal(plan.validatedCycle, -1)
    assert.equal(plan.phase, 'executing')
  } finally {
    t.mock.timers.reset()
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('C5: stopping-unconfirmed jobs produce explicit /mission rescue guidance for mission_validate, mission_add_fix_tasks, and mission_complete', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    await h.cmd('Test stopping-unconfirmed Lead tool errors')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'C5 error test',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
    })
    await h.callTool('mission_dispatch', {})
    const plan = h.control.getPlan(h.agent)
    const workerJob = [...plan.jobs][0]
    workerJob.state = 'stopping-unconfirmed'

    for (const [toolName, args] of [
      ['mission_validate', { candidate_report: 'report' }],
      ['mission_add_fix_tasks', { tasks: [{ id: 'fix-1', subject: 'Fix', description: 'Fix it', assertion_ids: ['A1'], mode: 'readonly' }] }],
      ['mission_complete', { summary: 'done' }],
    ]) {
      const res = await h.callTool(toolName, args)
      assert.equal(res.entry.isError, true, `${toolName} must fail`)
      const text = res.entry.content[0].text
      assert.match(text, /stopping-unconfirmed/, `${toolName} must name stopping-unconfirmed`)
      assert.match(text, /\/mission rescue/, `${toolName} must instruct /mission rescue`)
      assert.match(text, /\/mission clear --force/, `${toolName} must mention /mission clear --force`)
    }

    // Validator job in stopping-unconfirmed must also trigger the C5 message (not generic "already running").
    workerJob.role = 'validator'
    const valRes = await h.callTool('mission_validate', { candidate_report: 'report' })
    assert.equal(valRes.entry.isError, true)
    assert.match(valRes.entry.content[0].text, /stopping-unconfirmed/)
    assert.match(valRes.entry.content[0].text, /\/mission rescue/)

    // Plain `/mission clear` still blocks when stopping-unconfirmed exists.
    const plainClear = await h.cmd('clear')
    assert.equal(plainClear.kind, 'error')
    assert.match(plainClear.text, /stopping-unconfirmed/)
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('C6: >140-char clipped goal edit event does not false-revoke approval, while real goal edit still revokes', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    const longObjective = `${'X'.repeat(160)} long mission objective`
    const longTitle = `${'T'.repeat(160)} long mission title`
    await h.cmd(longObjective)
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: longTitle,
      summary: 'Long title plan',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
    })
    const plan = h.control.getPlan(h.agent)
    assert.equal(plan.approved, true)
    assert.equal(plan.phase, 'executing')

    // Re-emitting the >140-char clipped goal objective (e.g. from Goal UI round-trip) must NOT revoke approval.
    const gCurr = h.goals.get(h.agent)
    assert.ok(gCurr.objective.endsWith('…'))
    h.goals.edit(h.agent, { id: gCurr.id, revision: gCurr.revision }, { objective: gCurr.objective })
    assert.equal(plan.approved, true)
    assert.equal(plan.phase, 'executing')
    assert.equal(plan.pendingReapproval, false)

    // Real goal edit must still revoke approval (P0-3 intact).
    const g2 = h.goals.get(h.agent)
    h.goals.edit(h.agent, { id: g2.id, revision: g2.revision }, { objective: '[Mission] Real changed scope' })
    assert.equal(plan.approved, false)
    assert.equal(plan.phase, 'planning')
    assert.equal(plan.pendingReapproval, true)
    assert.equal(plan.objective, 'Real changed scope')
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0.7: a diagnostic validation (allow_unmerged) never unlocks the next milestone', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir, checkpointEvery: 0 })
  try {
    await h.cmd('Diagnostic must not unlock M2')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Diagnostic gate',
      summary: 'M1 validated only by a diagnostic pass.',
      milestones: [
        { id: 'M1', title: 'Audit' },
        { id: 'M2', title: 'Ship' },
      ],
      tasks: [
        { id: 'm1-audit', subject: 'Audit M1', description: 'Check', mode: 'readonly', milestone_id: 'M1' },
        { id: 'm2-ship', subject: 'Ship M2', description: 'Ship it', mode: 'readonly', milestone_id: 'M2', blocked_by: ['m1-audit'] },
      ],
    })
    const plan = h.control.getPlan(h.agent)
    await h.callTool('mission_dispatch', {})
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'M1 ok' }] })
    })

    // Diagnostic PASS on unmerged work: recorded as evidence, NOT as a receipt.
    const diag = await h.callTool('mission_validate', { candidate_report: 'M1 diag', milestone_id: 'M1', allow_unmerged: true })
    assert.equal(diag.entry.isError, false)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'looks fine\nMISSION_VERDICT: PASS' }],
      })
    })
    assert.equal(plan.lastValidation.verdict, 'PASS')
    assert.equal(plan.lastValidationDiagnostic, true)
    assert.notEqual(plan.milestoneValidations.M1?.status, 'validated')
    assert.equal(plan.milestoneValidations.M1?.unlocked, undefined)

    // The milestone gate therefore still blocks M2 dispatch.
    const dispatch = await h.callTool('mission_dispatch', { task_ids: ['m2-ship'] })
    assert.equal(dispatch.entry.isError, true)
    assert.match(dispatch.entry.content[0].text, /chưa được mở|milestone/i)
    assert.equal(plan.tasks.find(t => t.id === 'm2-ship').status, 'pending')

    // And no seal can happen: M2 is incomplete and M1 has no receipt.
    const seal = await h.callTool('mission_complete', { summary: 'Diag only' })
    assert.equal(seal.entry.isError, true)
    assert.match(JSON.stringify(seal.entry), /Còn 1 task chưa hoàn tất|Chưa qua cổng kiểm định|chưa được cả hai validator/i)
    assert.notEqual(plan.phase, 'completed')
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0.4: exhausted validation budget breaks incomplete-milestone deadlock via escalation (ABORT / EXTEND / SEAL_WITH_WARNING) and blocks DSH Goal', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir, maxValidationRounds: 1 })
  try {
    await h.cmd('Multi-milestone deadlock & goal block test')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Two-milestone plan',
      summary: 'M1 blocks M2.',
      milestones: [
        { id: 'M1', title: 'Audit' },
        { id: 'M2', title: 'Write docs' },
      ],
      tasks: [
        { id: 'm1-audit', subject: 'Audit M1', description: 'Check repo', mode: 'readonly', milestone_id: 'M1' },
        { id: 'm2-docs', subject: 'Docs M2', description: 'Write guide', mode: 'readonly', milestone_id: 'M2', blocked_by: ['m1-audit'] },
      ],
    })
    const plan = h.control.getPlan(h.agent)

    // Finish M1 only; M2 task remains pending and locked behind M1 validation.
    await h.callTool('mission_dispatch', {})
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'M1 ok' }] })
    })
    assert.equal(plan.tasks.find(t => t.id === 'm2-docs').status, 'pending')

    // Before validation budget is exhausted, mission_complete MUST preserve the normal incomplete-tasks error.
    const prematureComplete = await h.callTool('mission_complete', { summary: 'Too early' })
    assert.equal(prematureComplete.entry.isError, true)
    assert.match(prematureComplete.entry.content[0].text, /Còn 1 task chưa hoàn tất \(m2-docs\)/)
    assert.equal(h.goals.get(h.agent).phase, 'active')

    // Exhaust validation budget (1/1) with an ERROR attempt on M1 -> Goal MUST auto-block via onBudgetExhausted.
    const v1 = await h.callTool('mission_validate', { candidate_report: 'M1 report', milestone_id: 'M1' })
    assert.equal(v1.entry.isError, false)
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'error', output: [{ type: 'text', text: 'validator crashed' }] })
    })
    assert.equal(plan.attemptsRun, 1)
    assert.equal(plan.roundsUsed, 0)
    assert.equal(h.goals.get(h.agent).phase, 'blocked')
    assert.equal(h.goals.get(h.agent).activation, 'disarmed')

    // Calling mission_complete while m2-docs is still pending MUST enter escalation instead of throwing incomplete!
    // 1. User chooses ABORT -> pauses Mission, keeps Goal blocked, concludes turn.
    h.nextAnswers.push({
      answers: [{ id: 'mission-validation-escalation', selected: ['Tạm dừng Mission (chờ xử lý thủ công)'] }],
    })
    const abortedChoice = await h.callTool('mission_complete', { summary: 'Escalate on M1 budget' })
    assert.equal(abortedChoice.entry.isError, false)
    assert.equal(abortedChoice.entry.value.status, 'paused_at_limit')
    assert.equal(abortedChoice.batch.concluded, true)
    assert.equal(plan.paused, true)
    assert.equal(h.goals.get(h.agent).phase, 'blocked')
    const escalationQ = h.questionRequests.at(-1).questions[0]
    assert.equal(escalationQ.options.length, 3)
    assert.match(escalationQ.question, /m2-docs/)
    assert.match(escalationQ.detail, /m2-docs/)

    // 2. Resume Mission, re-enter escalation, choose EXTEND -> cap increases to 2 and Goal resumes.
    await h.cmd('resume')
    assert.equal(plan.paused, false)
    assert.equal(h.goals.get(h.agent).phase, 'active')
    h.nextAnswers.push({
      answers: [{ id: 'mission-validation-escalation', selected: ['Chạy thêm 1 vòng kiểm định'] }],
    })
    const extended = await h.callTool('mission_complete', { summary: 'Need 1 more try' })
    assert.equal(extended.entry.isError, false)
    assert.equal(extended.entry.value.status, 'continue')
    assert.equal(plan.maxValidationRounds, 2)
    assert.equal(h.goals.get(h.agent).phase, 'active')
    assert.equal(h.goals.get(h.agent).activation, 'armed')

    // 3. Second ERROR attempt exhausts budget again (2/2) -> SEAL_WITH_WARNING closes Mission cleanly even with pending m2-docs.
    await h.callTool('mission_validate', { candidate_report: 'M1 report retry', milestone_id: 'M1' })
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'error', output: [{ type: 'text', text: 'still failing' }] })
    })
    assert.equal(h.goals.get(h.agent).phase, 'blocked')

    h.nextAnswers.push({
      answers: [{
        id: 'mission-validation-escalation',
        selected: ['Chấp nhận & Đóng Mission (kèm cảnh báo)'],
        custom: 'Đóng sớm do lỗi validator',
      }],
    })
    const sealed = await h.callTool('mission_complete', { summary: 'Partial completion summary' })
    assert.equal(sealed.entry.isError, false)
    assert.equal(sealed.entry.value.status, 'completed')
    assert.equal(sealed.entry.value.validator_verdict, 'PASSED_WITH_WARNING')
    assert.equal(plan.phase, 'completed')
    assert.match(plan.finalSummary, /m2-docs/)
    assert.match(plan.finalSummary, /Đóng sớm do lỗi validator/)
    assert.equal(h.goals.get(h.agent).phase, 'complete')
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P1.5: /mission rescue on an active validator triggers job.onTimeout() and settles the validation round as ERROR', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir, maxValidationRounds: 2 })
  try {
    await h.cmd('Rescue live validator')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Live rescue',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
    })
    const plan = h.control.getPlan(h.agent)
    await h.callTool('mission_dispatch', {})
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    })

    const vStarted = await h.callTool('mission_validate', { candidate_report: 'Draft' })
    assert.equal(vStarted.entry.isError, false)
    assert.equal(plan.phase, 'validating')
    assert.equal(plan.jobs.size, 1)

    const followupsBefore = h.sentFollowups.length
    const rescued = await h.cmd('rescue')
    assert.equal(rescued.kind, 'success')
    assert.equal(plan.jobs.size, 0)
    assert.equal(plan.validatingStarting, false)
    assert.equal(plan.phase, 'executing')
    // Crucially, job.onTimeout() executed and settled the round into lastValidation!
    assert.equal(plan.lastValidation?.verdict, 'ERROR')
    assert.equal(plan.lastValidation?.stopReason, 'error')
    assert.ok(h.sentFollowups.length > followupsBefore)
    assert.match(h.sentFollowups.at(-1).content[0].text, /verdict=ERROR/)
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P1.6: checkToolGuard applies checkMissionLeadTool both before and after plan approval and lifts after completion', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const fakeDshHome = join(base, 'fake-dsh-home')
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = fakeDshHome
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    await h.cmd('Lead guard enforcement')

    // Before approval (planning phase): team_task_* and runtime storage tampering are denied by checkMissionLeadTool.
    const teamPre = h.root.tools.checkGuards({ name: 'team_task_update', agent: h.agent, arguments: { task_id: '1' } })
    assert.equal(teamPre?.info?.code, 'MISSION_TEAM_TASK_DENIED')
    const teamCreatePre = h.root.tools.checkGuards({ name: 'team_task_create', agent: h.agent, arguments: { subject: 'x' } })
    assert.equal(teamCreatePre?.info?.code, 'MISSION_TEAM_TASK_DENIED')
    const storagePre = h.root.tools.checkGuards({
      name: 'write',
      agent: h.agent,
      arguments: { file_path: join(stateDir, 'sessions', 'session-res-1.json') },
    })
    assert.equal(storagePre?.info?.code, 'MISSION_RUNTIME_PROTECTED')

    // Approve plan (executing phase): team_task_* and runtime/plugin/service tampering stay blocked!
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Lead guard executing',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
    })
    const plan = h.control.getPlan(h.agent)
    assert.equal(plan.approved, true)

    assert.equal(h.root.tools.checkGuards({ name: 'team_task_create', agent: h.agent, arguments: {} })?.info?.code, 'MISSION_TEAM_TASK_DENIED')
    assert.equal(h.root.tools.checkGuards({ name: 'team_task_update', agent: h.agent, arguments: {} })?.info?.code, 'MISSION_TEAM_TASK_DENIED')
    assert.equal(
      h.root.tools.checkGuards({
        name: 'edit',
        agent: h.agent,
        arguments: { file_path: join(fakeDshHome, 'bundles', 'dsh-mission-pilot-0.3.0', 'guard.js') },
      })?.info?.code,
      'MISSION_RUNTIME_PROTECTED',
    )
    assert.equal(
      h.root.tools.checkGuards({
        name: 'bash',
        agent: h.agent,
        arguments: { command: 'systemctl restart dsh-web.service' },
      })?.info?.code,
      'MISSION_RUNTIME_PROTECTED',
    )

    // Normal repo edits AFTER plan approval are NOT blocked by checkMissionLeadTool.
    assert.equal(
      h.root.tools.checkGuards({
        name: 'edit',
        agent: h.agent,
        arguments: { file_path: join(main, 'README.md') },
      }),
      undefined,
    )

    // Complete mission -> Lead guards lift cleanly.
    plan.phase = 'completed'
    assert.equal(h.root.tools.checkGuards({ name: 'team_task_update', agent: h.agent, arguments: {} }), undefined)
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P1.9: findReadonlyChild resolves plan via tracked session and onSubagentEnd runs validateAssertionResults + inspectUserTestingMutations on survivedHmr validators', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  const headSha = git(main, 'rev-parse', 'HEAD').trim()
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    // 1. Sub-case A: HMR-surviving scrutiny validator missing required assertion A1 -> downgraded to RETRY;
    //    and ERROR stopReason skips validateAssertionResults (no fake A1 blocker).
    const hmrScrutinyId = 'hmr-scrutiny-1'
    const hmrStateDirA = join(base, 'hmr-p19-a')
    mkdirSync(join(hmrStateDirA, 'sessions'), { recursive: true })
    const makeScrutinySnapshot = () => ({
      version: 3,
      sessionId: 'session-res-1',
      id: 'hmr-p19a',
      objective: 'HMR assertion parity',
      phase: 'validating',
      approved: true,
      paused: false,
      milestones: [{ id: 'M1', title: 'M1', order: 0, status: 'active' }],
      validationContract: [{ id: 'A1', milestoneId: 'M1', description: 'Must verify A1', verifier: 'both', required: true }],
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', status: 'completed', mode: 'readonly', milestoneId: 'M1', blockedBy: [] }],
      activeJobs: [{
        childId: hmrScrutinyId,
        taskId: null,
        role: 'validator',
        validatorKind: 'scrutiny',
        milestoneId: 'M1',
        targetHeadSha: headSha,
        worktreeTop: null,
        state: 'running',
        startedAt: Date.now(),
      }],
    })

    const makeReloaded = (dir, childId) => createController({
      get: k => {
        if (k === 'agents') return { get: id => (id === 'session-res-1' ? h.agent : id === childId ? { id: childId } : undefined) }
        if (k === 'subagents') return { rootOf: target => (target === h.agent ? h.agent : undefined), listDescendants: async () => [{ kind: 'child', id: childId, activity: 'running' }] }
        if (k === 'workingDirectory') return { get: () => main }
        return undefined
      },
      logger: { warn: () => {} },
    }, { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'dual', maxWorkers: 2 }, { stateDir: dir, wakeBatchMs: 0 })

    writeFileSync(join(hmrStateDirA, 'sessions', `${sanitizeFileKey('session-res-1')}.json`), JSON.stringify(makeScrutinySnapshot()), 'utf8')
    const c1 = makeReloaded(hmrStateDirA, hmrScrutinyId)
    const p1 = c1.getPlan(h.agent)
    await Promise.resolve(); await Promise.resolve()
    c1.onSubagentEnd({
      id: hmrScrutinyId,
      stopReason: 'completed',
      structured: { verdict: 'PASS', summary: 'Claimed pass', blockers: [], notes: [], assertion_results: [], knowledge_notes: [] },
    })
    assert.equal(p1.lastValidation.verdict, 'RETRY')
    assert.ok(p1.lastValidation.blockers.some(b => b.includes('A1')))
    await c1.dispose()

    // ERROR stopReason must NOT run validateAssertionResults (no fake A1 blocker).
    writeFileSync(join(hmrStateDirA, 'sessions', `${sanitizeFileKey('session-res-1')}.json`), JSON.stringify(makeScrutinySnapshot()), 'utf8')
    const c2 = makeReloaded(hmrStateDirA, hmrScrutinyId)
    const p2 = c2.getPlan(h.agent)
    await Promise.resolve(); await Promise.resolve()
    c2.onSubagentEnd({
      id: hmrScrutinyId,
      stopReason: 'error',
      lastAssistantMessage: [{ type: 'text', text: 'transport crash' }],
    })
    assert.equal(p2.lastValidation.verdict, 'ERROR')
    assert.equal(p2.lastValidation.blockers.some(b => b.includes('A1')), false)
    await c2.dispose()

    // 2. Sub-case B: HMR-surviving user_testing validator with integrationWorktree=null on activeJob:
    //    - checkToolGuard resolves plan.integration.worktreePath via tracked session lookup (allowing safe bash, blocking git commit);
    //    - onSubagentEnd runs inspectUserTestingMutations, catches tracked mutation, downgrades PASS -> RETRY, and restores file!
    const hmrUtId = 'hmr-ut-1'
    const hmrStateDirB = join(base, 'hmr-p19-b')
    mkdirSync(join(hmrStateDirB, 'sessions'), { recursive: true })
    const utSnapshot = {
      version: 3,
      sessionId: 'session-res-1',
      id: 'hmr-p19b',
      objective: 'HMR user_testing parity',
      phase: 'validating',
      approved: true,
      paused: false,
      integration: {
        repoRoot: main,
        baseHead: headSha,
        branch: 'mission/hmr-p19b/integration',
        worktreePath: main,
        headSha,
        integratedTasks: {},
        conflicts: {},
      },
      milestones: [{ id: 'M1', title: 'M1', order: 0, status: 'active' }],
      validationContract: [],
      tasks: [{ id: 't1', subject: 'T1', description: 'D1', status: 'completed', mode: 'worktree', milestoneId: 'M1', blockedBy: [] }],
      activeJobs: [{
        childId: hmrUtId,
        taskId: null,
        role: 'validator',
        validatorKind: 'user_testing',
        integrationWorktree: null, // Forces fallback lookup via plans by sessionId!
        milestoneId: 'M1',
        targetHeadSha: headSha,
        worktreeTop: null,
        state: 'running',
        startedAt: Date.now(),
      }],
    }
    writeFileSync(join(hmrStateDirB, 'sessions', `${sanitizeFileKey('session-res-1')}.json`), JSON.stringify(utSnapshot), 'utf8')
    const c3 = makeReloaded(hmrStateDirB, hmrUtId)
    const p3 = c3.getPlan(h.agent)
    await Promise.resolve(); await Promise.resolve()

    const childAgent = { id: hmrUtId, session: { id: hmrUtId } }
    // Fallback resolved plan.integration.worktreePath -> safe verification bash is ALLOWED, mutating bash is DENIED!
    assert.equal(c3.checkToolGuard({ name: 'bash', agent: childAgent, arguments: { command: 'git status' } }), undefined)
    assert.equal(
      c3.checkToolGuard({ name: 'bash', agent: childAgent, arguments: { command: 'git commit -m bad' } })?.info?.code,
      'MISSION_USER_TESTING_COMMAND_DENIED',
    )

    // Mutate a tracked file in the integration worktree before user_testing finishes -> must fail-closed & restore!
    writeFileSync(join(main, 'README.md'), '# Tampered by user testing\n', 'utf8')
    await c3.onSubagentEnd({
      id: hmrUtId,
      stopReason: 'completed',
      structured: { verdict: 'PASS', summary: 'Looks fine', blockers: [], notes: [], assertion_results: [], knowledge_notes: [] },
    })
    assert.equal(p3.lastValidation.verdict, 'RETRY')
    assert.ok(p3.lastValidation.blockers.some(b => /README\.md|tracked/i.test(b)))
    assert.equal(readFileSync(join(main, 'README.md'), 'utf8'), '# Sample repo\n')
    await c3.dispose()
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})
