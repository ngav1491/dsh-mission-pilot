import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { createController } = await import('../index.js')
const { registerMissionTools } = await import('../tools.js')
const { MAX_DISPATCH_PROMPT_CHARS } = await import('../dispatch.js')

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
    // Test helper to simulate round consumption by goal-round-driver
    _setRounds(agent, count) {
      const current = goals.get(agent)
      if (current) current.roundsStarted = count
    },
  }
}

async function setupHarness({ repoDir, stateDir, maxValidationRounds = 3, withGoals = true }) {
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
    subagents: { rootOf: target => (target === agent ? agent : undefined) },
    workingDirectory: { get: () => repoDir },
    llm: {
      resolveCallConfig: async route => ({ ...route }),
      listModels: async () => [],
    },
    agentTeams: {
      isEnabled: () => true,
      setEnabled: async () => {},
      listTasks: () => [],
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
    logger: { warn: () => {} },
  }

  const dispatch = async (_ctx, _inv, spec) => {
    dispatchedSpecs.push(spec)
    let resolveResult
    const result = new Promise(resolve => { resolveResult = resolve })
    pendingActivations.set(spec.name, { spec, resolve: resolveResult })
    return {
      name: spec.name,
      childId: `child-${dispatchedSpecs.length}`,
      result,
      dispose: async () => {},
    }
  }

  const config = { lead: leadRoute, worker: workerRoute, validator: validatorRoute, maxWorkers: 4 }
  const control = createController(controllerCtx, config, { dispatch, stateDir, maxValidationRounds })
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

test('P0 + P2: huge task descriptions + report_path immutable snapshot + inferred mode + single validationCycle per batch', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    const started = await h.cmd('Đánh giá toàn diện hệ thống lớn')
    assert.equal(started.kind, 'success')
    assert.match(started.text, /Goal UI/)

    // Propose 8 tasks WITHOUT explicit mode (6 readonly inferred, 0 worktree) with huge 10k descriptions each.
    const bigDesc = 'Tiêu chí kiểm tra chi tiết. '.repeat(350) // ~9,800 chars each
    const tasks = Array.from({ length: 8 }, (_, idx) => ({
      id: `task-${idx + 1}`,
      subject: `Phân tích mảng ${idx + 1}`,
      description: bigDesc,
      // mode omitted intentionally!
    }))
    h.nextAnswers.push({
      answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }],
    })
    const approved = await h.callTool('mission_propose_plan', {
      title: 'Đánh giá lớn 8 mảng',
      summary: 'Chạy 8 gói readonly song song.',
      tasks,
    })
    assert.equal(approved.entry.isError, false)
    assert.equal(approved.entry.value.approved, true)
    const plan = h.control.getPlan(h.agent)
    assert.ok(plan.tasks.every(t => t.mode === 'readonly'))

    // Dispatch first batch of 4 workers -> validationCycle must bump by 1 (not 4!).
    const cycleBefore = plan.validationCycle
    const d1 = await h.callTool('mission_dispatch', {})
    assert.equal(d1.entry.value.started.length, 4)
    assert.equal(plan.validationCycle, cycleBefore + 1)
    assert.match(h.dispatchedSpecs[0].prompt, /KHÔNG gửi tin nhắn tiến độ giữa chừng/)

    // Settle batch 1 and batch 2.
    for (const s of d1.entry.value.started) {
      h.pendingActivations.get(s.worker_name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    }
    await new Promise(r => setTimeout(r, 15))

    const d2 = await h.callTool('mission_dispatch', {})
    assert.equal(d2.entry.value.started.length, 4)
    assert.equal(plan.validationCycle, cycleBefore + 2)
    for (const s of d2.entry.value.started) {
      h.pendingActivations.get(s.worker_name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'OK' }] })
    }
    await new Promise(r => setTimeout(r, 15))

    // Write a huge 48 KB candidate report file and pass via report_path.
    const reportPath = join(base, 'candidate-v1.md')
    const originalContent = `# Báo cáo tổng hợp v1\n\n${'Dữ liệu chi tiết và bằng chứng mã nguồn.\n'.repeat(1200)}`
    writeFileSync(reportPath, originalContent, 'utf8')

    const val = await h.callTool('mission_validate', { report_path: reportPath })
    assert.equal(val.entry.isError, false)
    assert.equal(val.entry.value.validation_round, 1)
    assert.equal(val.entry.value.max_validation_rounds, 3)
    assert.ok(val.entry.value.snapshot_path)
    assert.ok(existsSync(val.entry.value.snapshot_path))

    // Mutate the original draft file immediately -> frozen snapshot MUST remain untouched!
    writeFileSync(reportPath, '# ĐÃ BỊ GHI ĐÈ GIỮA CHỪNG\n', 'utf8')
    assert.equal(readFileSync(val.entry.value.snapshot_path, 'utf8'), originalContent)

    // Validator prompt MUST stay <= MAX_DISPATCH_PROMPT_CHARS and reference the immutable snapshot.
    const valSpec = h.dispatchedSpecs.at(-1)
    assert.ok(valSpec.prompt.length <= MAX_DISPATCH_PROMPT_CHARS)
    assert.ok(valSpec.prompt.includes(val.entry.value.snapshot_path))
    assert.match(valSpec.prompt, /PASS_WITH_NOTES/)
    assert.match(valSpec.prompt, /KHÔNG gửi tin nhắn tiến độ giữa chừng/)

    // Validator omits MISSION_VERDICT line -> MUST fail-closed to RETRY!
    h.pendingActivations.get(val.entry.value.validator_name).resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Báo cáo bị cắt cụt giữa chừng không có dòng kết luận.' }],
    })
    await new Promise(r => setTimeout(r, 15))
    assert.equal(plan.lastValidation.verdict, 'RETRY')
    const badSeal = await h.callTool('mission_complete', { summary: 'Thử đóng sớm' })
    assert.equal(badSeal.entry.isError, true)

    // Round 2: Validator returns PASS_WITH_NOTES -> seals cleanly!
    const val2 = await h.callTool('mission_validate', { candidate_report: 'Bản tổng hợp inline ngắn gọn.' })
    assert.equal(val2.entry.isError, false)
    assert.equal(val2.entry.value.validation_round, 2)
    h.pendingActivations.get(val2.entry.value.validator_name).resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Đạt cốt lõi, chỉ lưu ý nhỏ về trình bày.\nMISSION_VERDICT: PASS_WITH_NOTES' }],
    })
    await new Promise(r => setTimeout(r, 15))
    assert.equal(plan.lastValidation.verdict, 'PASS_WITH_NOTES')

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

test('P1.2: validation round cap triggers interactive escalation card (dismiss -> extend -> seal with warning)', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir, maxValidationRounds: 2 })
  try {
    await h.cmd('Kiểm tra trần kiểm định')
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Test escalation',
      summary: '1 task',
      tasks: [{ id: 't1', subject: 'Task 1', description: 'Check' }],
    })
    const d = await h.callTool('mission_dispatch', {})
    h.pendingActivations.get(d.entry.value.started[0].worker_name).resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Done' }],
    })
    await new Promise(r => setTimeout(r, 15))

    // Run 2 RETRY rounds (reaches maxValidationRounds = 2).
    for (let i = 1; i <= 2; i++) {
      const v = await h.callTool('mission_validate', { candidate_report: `Draft v${i}` })
      assert.equal(v.entry.isError, false)
      h.pendingActivations.get(v.entry.value.validator_name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: `Chưa đạt v${i}.\nMISSION_VERDICT: RETRY` }],
      })
      await new Promise(r => setTimeout(r, 15))
    }

    // 3rd mission_validate MUST be refused with guidance to call mission_complete.
    const blockedVal = await h.callTool('mission_validate', { candidate_report: 'Draft v3' })
    assert.equal(blockedVal.entry.isError, true)
    assert.match(blockedVal.entry.content[0].text, /Đã chạm trần 2\/2/)
    assert.match(blockedVal.entry.content[0].text, /mission_complete/)

    // Case A: User dismisses escalation card -> concludes turn & blocks Goal so driver doesn't loop.
    h.nextAnswers.push(() => {
      const err = new Error('cancelled')
      err.code = 'ASK_CANCELLED'
      throw err
    })
    const dismissed = await h.callTool('mission_complete', { summary: 'Xin quyết định' })
    assert.equal(dismissed.entry.isError, false)
    assert.equal(dismissed.entry.value.status, 'paused_at_limit')
    assert.equal(dismissed.batch.concluded, true)
    assert.equal(h.goals.get(h.agent).phase, 'blocked')
    assert.equal(h.goals.get(h.agent).blockedReason.code, 'validation-limit-reached')

    // Case B: User clicks "Chạy thêm 1 vòng kiểm định" -> cap rises to 3, Goal resumes!
    h.nextAnswers.push({
      answers: [{ id: 'mission-validation-escalation', selected: ['Chạy thêm 1 vòng kiểm định'] }],
    })
    const extended = await h.callTool('mission_complete', { summary: 'Xin thêm vòng' })
    assert.equal(extended.entry.isError, false)
    assert.equal(extended.entry.value.status, 'continue')
    assert.equal(h.control.getPlan(h.agent).maxValidationRounds, 3)
    assert.equal(h.goals.get(h.agent).phase, 'active')
    assert.equal(h.goals.get(h.agent).activation, 'armed')

    // Run round 3 -> still RETRY -> hits new cap 3/3.
    const v3 = await h.callTool('mission_validate', { candidate_report: 'Draft v3' })
    assert.equal(v3.entry.isError, false)
    assert.equal(v3.entry.value.validation_round, 3)
    h.pendingActivations.get(v3.entry.value.validator_name).resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Vẫn còn lưu ý.\nMISSION_VERDICT: RETRY' }],
    })
    await new Promise(r => setTimeout(r, 15))

    // Case C: User clicks "Chấp nhận & Đóng Mission (kèm cảnh báo)" -> seals & completes Goal!
    h.nextAnswers.push({
      answers: [{ id: 'mission-validation-escalation', selected: ['Chấp nhận & Đóng Mission (kèm cảnh báo)'] }],
    })
    const sealed = await h.callTool('mission_complete', { summary: 'Đóng kèm cảnh báo' })
    assert.equal(sealed.entry.isError, false)
    assert.equal(sealed.entry.value.status, 'completed')
    assert.equal(sealed.entry.value.validator_verdict, 'PASSED_WITH_WARNING')
    assert.equal(h.control.getPlan(h.agent).sealedWithWarning, true)
    assert.equal(h.goals.get(h.agent).phase, 'complete')
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Goal UI bidirectional sync: create, disarm on card dismiss, re-arm on approve, GoalBar pause/resume/edit/clear, and non-overwrite of manual goal', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupHarness({ repoDir: main, stateDir })
  try {
    // 1. Start mission -> auto-creates DSH Goal with [Mission] prefix.
    await h.cmd('Tối ưu hiệu năng truy vấn SQL')
    const g1 = h.goals.get(h.agent)
    assert.ok(g1)
    assert.equal(g1.phase, 'active')
    assert.equal(g1.activation, 'armed')
    assert.equal(g1.objective, '[Mission] Tối ưu hiệu năng truy vấn SQL')
    assert.equal(h.control.getPlan(h.agent).goalId, g1.id)

    // 2. User dismisses plan review card -> Goal disarms (no runaway goal-round-driver!), Mission stays unpaused.
    h.nextAnswers.push(() => {
      const err = new Error('cancelled')
      err.code = 'ASK_CANCELLED'
      throw err
    })
    await h.callTool('mission_propose_plan', {
      title: 'Tối ưu SQL',
      summary: 'Kế hoạch 1 bước',
      tasks: [{ id: 'sql-1', subject: 'Audit index', description: 'Đọc query plan' }],
    })
    assert.equal(h.goals.get(h.agent).phase, 'active')
    assert.equal(h.goals.get(h.agent).activation, 'disarmed')
    assert.equal(h.control.getPlan(h.agent).paused, false)

    // 3. User approves plan -> Goal objective updates to [Mission] <title> and re-arms!
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Tối ưu SQL toàn diện',
      summary: 'Kế hoạch 1 bước',
      tasks: [{ id: 'sql-1', subject: 'Audit index', description: 'Đọc query plan' }],
    })
    const gApproved = h.goals.get(h.agent)
    assert.equal(gApproved.objective, '[Mission] Tối ưu SQL toàn diện')
    assert.equal(gApproved.phase, 'active')
    assert.equal(gApproved.activation, 'armed')

    // 4. User clicks Pause on GoalBar UI -> Mission pauses automatically!
    h.goals.pause(h.agent, { id: gApproved.id, revision: gApproved.revision })
    assert.equal(h.control.getPlan(h.agent).paused, true)

    // 5. User clicks Resume on GoalBar UI -> Mission resumes automatically!
    const gPaused = h.goals.get(h.agent)
    h.goals.resume(h.agent, { id: gPaused.id, revision: gPaused.revision })
    assert.equal(h.control.getPlan(h.agent).paused, false)

    // 6. User edits objective on GoalBar UI -> Mission objective/title sync!
    const gResumed = h.goals.get(h.agent)
    h.goals.edit(h.agent, { id: gResumed.id, revision: gResumed.revision }, { objective: '[Mission] Tối ưu SQL + cache' })
    assert.equal(h.control.getPlan(h.agent).objective, 'Tối ưu SQL + cache')
    assert.equal(h.control.getPlan(h.agent).title, 'Tối ưu SQL + cache')

    // 7. /mission pause & /mission resume (even when rounds are exhausted) sync cleanly to Goal!
    await h.cmd('pause')
    assert.equal(h.goals.get(h.agent).phase, 'paused')
    h.goals._setRounds(h.agent, h.goals.get(h.agent).maxGoalRounds)
    await h.cmd('resume')
    assert.equal(h.goals.get(h.agent).phase, 'active')
    assert.equal(h.goals.get(h.agent).activation, 'armed')
    assert.ok(h.goals.get(h.agent).maxGoalRounds > h.goals.get(h.agent).roundsStarted)

    // 8. /mission clear clears the owned Goal too!
    await h.cmd('clear')
    assert.equal(h.goals.get(h.agent), undefined)

    // 9. Pre-existing manual Goal MUST NOT be overwritten when starting a Mission!
    const manual = h.goals.create(h.agent, { objective: 'Goal thủ công của người dùng' })
    const started2 = await h.cmd('Mission mới không đè Goal thủ công')
    assert.equal(started2.kind, 'success')
    assert.match(started2.text, /không ghi đè/)
    assert.equal(h.goals.get(h.agent).id, manual.id)
    assert.equal(h.goals.get(h.agent).objective, 'Goal thủ công của người dùng')
    assert.equal(h.control.getPlan(h.agent).goalId, null)

    // Clearing this Mission must NOT clear the user's manual Goal!
    await h.cmd('clear')
    assert.equal(h.goals.get(h.agent).id, manual.id)
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})
