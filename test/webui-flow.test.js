import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { createController } = await import('../index.js')
const { registerMissionTools } = await import('../tools.js')

const r = createRequire(import.meta.url)
const hostImport = name => import(pathToFileURL(r.resolve(name, { paths: [process.env.DSH_INSTALL_DIR] })))
const { Context } = await hostImport('@deepseek-ai/cordis')
const { SystemPrompt } = await hostImport('@deepseek-ai/dsh-system-prompt')
const { ToolsService } = await hostImport('@deepseek-ai/dsh-tools')
const nativeExecutor = await hostImport('@deepseek-ai/dsh-tool-executor-native')

function makeGitRepo() {
  const base = mkdtempSync(join(tmpdir(), 'mission-e2e-'))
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

const leadRoute = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }
const workerRoute = { provider: 'dsh-opencode-go', model: 'hy4-flash', reasoningEffort: 'high' }
const validatorRoute = { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' }

async function setupHarness({ repoDir, stateDir, config }) {
  const root = new Context()
  await Promise.all([
    root.plugin(SystemPrompt, {}),
    root.plugin(ToolsService),
    root.plugin(nativeExecutor),
  ])

  const sentFollowups = []
  const questionRequests = []
  const nextAnswers = []
  const teamTasks = []
  let teamEnabled = false
  let nextTaskSeq = 1
  const pendingActivations = new Map()
  const dispatchedSpecs = []

  const agent = {
    id: 'session-e2e-1',
    session: {
      id: 'session-e2e-1',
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
      listModels: async provider => [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017' }, { id: 'hy4-flash', name: 'HY4 Flash' }, { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }].filter(() => provider),
    },
    agentTeams: {
      isEnabled: () => teamEnabled,
      setEnabled: async (_agent, value) => { teamEnabled = value },
      listTasks: () => teamTasks.map(t => ({ ...t })),
      getTask: (_agent, id) => {
        const found = teamTasks.find(t => t.id === id)
        if (!found) throw new Error(`missing task ${id}`)
        return { ...found }
      },
      createTask: async (_agent, req) => {
        const created = {
          id: `task-${nextTaskSeq++}`,
          revision: 1,
          subject: req.subject,
          description: req.description,
          status: 'pending',
          blockedBy: req.blockedBy ?? [],
          writeScopes: req.writeScopes ?? [],
        }
        teamTasks.push(created)
        return { ...created }
      },
      updateTask: async (_agent, req) => {
        const found = teamTasks.find(t => t.id === req.taskId)
        assert.ok(found, `team task ${req.taskId} exists`)
        assert.equal(found.revision, req.expectedRevision)
        found.revision++
        if (req.action === 'set_dependencies') found.blockedBy = req.blockedBy
        else if (req.action === 'reassign') { found.status = 'in_progress'; found.ownerName = req.owner }
        else if (req.action === 'reopen') { found.status = 'pending'; delete found.ownerName }
        else if (req.action === 'claim') { found.status = 'in_progress' }
        else if (req.action === 'complete') { found.status = 'completed' }
        else if (req.action === 'release') { found.status = 'pending'; delete found.ownerName }
        return { ...found }
      },
    },
    userQuestions: {
      ask: async payload => {
        questionRequests.push(payload)
        const next = nextAnswers.shift()
        assert.ok(next, 'expected queued userQuestions outcome')
        if (typeof next === 'function') return next(payload)
        return next
      },
    },
  }

  const controllerCtx = {
    get: name => serviceMap[name] ?? root.get(name),
    logger: { warn: () => {} },
    effect: () => () => {},
  }

  const dispatch = async (_ctx, _inv, spec) => {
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

  const control = createController(controllerCtx, config, { dispatch, stateDir })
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
      assert.equal(batch.results.length, 1)
      return { batch, entry: batch.results[0].result }
    } finally {
      toolSet.dispose()
    }
  }

  return {
    root,
    agent,
    control,
    sentFollowups,
    questionRequests,
    nextAnswers,
    teamTasks,
    dispatchedSpecs,
    pendingActivations,
    callTool,
    getTeamEnabled: () => teamEnabled,
    dispose: async () => {
      disposeTools()
      await control.dispose()
      await root.fiber.dispose()
    },
  }
}

test('End-to-end WebUI Mission flow: /mission -> plan-review card -> readonly + worktree workers -> Validator RETRY/PASS -> seal & HMR recovery', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  const config = {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    maxWorkers: 2,
  }
  const h = await setupHarness({ repoDir: main, stateDir, config })
  try {
    // 1. Before /mission, Mission tools and sections must stay hidden from ordinary sessions.
    const preToolSet = await h.root.tools.resolve({
      agent: h.agent,
      modelSelection: leadRoute,
      signal: new AbortController().signal,
    })
    assert.equal(preToolSet.view(h.agent).has('mission_propose_plan'), false)
    preToolSet.dispose()

    // 2. User runs natural-language /mission on WebUI (even containing {{braces}} to verify interpolate: false).
    const started = await h.control.handler({
      agent: h.agent,
      rawInput: 'em tiến hành đánh giá abcd {{ignore}} ..',
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'cmd-1',
    })
    assert.equal(started.kind, 'success')
    assert.equal(h.getTeamEnabled(), true)
    assert.equal(h.control.isMissionLead(h.agent), true)
    assert.equal(h.sentFollowups.length, 1)

    // Verify prompt assembly admits all 4 Mission tools + sections without {{braces}} interpolation error.
    const stepToolSet = await h.root.tools.resolve({
      agent: h.agent,
      modelSelection: leadRoute,
      signal: new AbortController().signal,
    })
    const assembly = await h.root.systemPrompt.assemble({ scope: h.agent, agent: h.agent, toolSet: stepToolSet })
    stepToolSet.dispose()
    assert.deepEqual(
      assembly.tools.map(t => t.name).sort(),
      ['mission_complete', 'mission_dispatch', 'mission_propose_plan', 'mission_validate'],
    )
    assert.ok(assembly.sections.some(s => s.name === 'mission:policy' && s.text.includes('mission_propose_plan')))
    assert.ok(assembly.contexts.some(c => c.name === 'mission:state' && c.text.includes('{{ignore}}')))

    const proposedPlanArgs = {
      title: 'Đánh giá module abcd',
      summary: 'Chia làm 2 gói đọc đánh giá song song và 1 gói sửa ghi chú phụ thuộc.',
      tasks: [
        {
          id: 'audit-arch',
          subject: 'Đánh giá kiến trúc abcd',
          description: 'Đọc cấu trúc và luồng xử lý của abcd.',
          mode: 'readonly',
        },
        {
          id: 'audit-risk',
          subject: 'Đánh giá rủi ro & test',
          description: 'Kiểm tra điểm nghẽn và độ phủ kiểm thử.',
          mode: 'readonly',
        },
        {
          id: 'fix-doc',
          subject: 'Bổ sung tài liệu kết quả',
          description: 'Ghi chú tổng kết vào README.',
          mode: 'worktree',
          write_scopes: ['README.md'],
          blocked_by: ['audit-arch', 'audit-risk'],
        },
      ],
    }

    // 3a. User dismisses the review card -> concludes turn cleanly.
    h.nextAnswers.push(() => {
      const err = new Error('cancelled')
      err.code = 'ASK_CANCELLED'
      throw err
    })
    const dismissed = await h.callTool('mission_propose_plan', proposedPlanArgs)
    assert.equal(dismissed.entry.isError, false)
    assert.equal(dismissed.entry.value.status, 'dismissed')
    assert.equal(dismissed.batch.concluded, true)

    // 3b. User asks for revision with feedback -> revise status returned.
    h.nextAnswers.push({
      answers: [{ id: 'mission-plan-review', selected: ['Chỉnh sửa kế hoạch'], custom: 'Đào sâu phần hiệu năng' }],
    })
    const revised = await h.callTool('mission_propose_plan', proposedPlanArgs)
    assert.equal(revised.entry.isError, false)
    assert.equal(revised.entry.value.status, 'revise')
    assert.equal(revised.entry.value.feedback, 'Đào sâu phần hiệu năng')
    assert.equal(h.teamTasks.length, 0)

    // 3c. User clicks "Duyệt & Chạy Mission" -> creates Shared Tasks + dependencies automatically.
    h.nextAnswers.push({
      answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }],
    })
    const approved = await h.callTool('mission_propose_plan', proposedPlanArgs)
    assert.equal(approved.entry.isError, false)
    assert.equal(approved.entry.value.approved, true)
    assert.deepEqual(approved.entry.value.ready_task_ids, ['audit-arch', 'audit-risk'])
    assert.equal(h.teamTasks.length, 3)
    assert.deepEqual(h.teamTasks[2].blockedBy, ['task-1', 'task-2'])

    // 4. Dispatch ready tasks (both readonly workers run in parallel directly on main repo; fix-doc stays blocked).
    const disp1 = await h.callTool('mission_dispatch', {})
    assert.equal(disp1.entry.isError, false)
    assert.equal(disp1.entry.value.started.length, 2)
    assert.equal(disp1.entry.value.running_count, 2)
    assert.deepEqual(disp1.entry.value.started.map(s => s.task_id), ['audit-arch', 'audit-risk'])
    assert.equal(disp1.entry.value.started[0].cwd, main)
    assert.equal(h.dispatchedSpecs[0].delivery, 'parent')
    assert.deepEqual(h.dispatchedSpecs[0].route, workerRoute)

    // Validator must reject while workers are still running.
    const prematureVal = await h.callTool('mission_validate', { candidate_report: 'too early' })
    assert.equal(prematureVal.entry.isError, true)
    assert.match(prematureVal.entry.content[0].text, /vẫn còn 2 tác vụ đang chạy/)

    // Settle both readonly workers.
    for (const s of disp1.entry.value.started) {
      h.pendingActivations.get(s.worker_name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: `Xong ${s.task_id}` }],
      })
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(h.teamTasks[0].status, 'completed')
    assert.equal(h.teamTasks[1].status, 'completed')

    // 5. Now fix-doc is unblocked and auto-receives an isolated Git worktree!
    const disp2 = await h.callTool('mission_dispatch', {})
    assert.equal(disp2.entry.isError, false)
    assert.equal(disp2.entry.value.started.length, 1)
    const wtStart = disp2.entry.value.started[0]
    assert.equal(wtStart.task_id, 'fix-doc')
    assert.equal(wtStart.mode, 'worktree')
    assert.notEqual(wtStart.cwd, main)
    assert.ok(existsSync(wtStart.cwd))
    assert.equal(git(main, 'status', '--porcelain').trim(), '')

    // Simulate worker settling cleanly (no leftover uncommitted edits so cleanup can remove it later).
    h.pendingActivations.get(wtStart.worker_name).resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Đã cập nhật' }],
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(h.teamTasks[2].status, 'completed')

    // 6. mission_complete must refuse before Validator PASS.
    const prematureComplete = await h.callTool('mission_complete', { summary: 'done' })
    assert.equal(prematureComplete.entry.isError, true)
    assert.match(prematureComplete.entry.content[0].text, /Validator/)

    // 7. Validator runs on validatorRoute, returns RETRY first -> Lead retries task -> Validator returns PASS.
    const val1 = await h.callTool('mission_validate', { candidate_report: 'Tổng hợp v1' })
    assert.equal(val1.entry.isError, false)
    const valSpec1 = h.dispatchedSpecs.at(-1)
    assert.equal(valSpec1.role, 'validator')
    assert.equal(valSpec1.delivery, 'parent')
    assert.deepEqual(valSpec1.route, validatorRoute)
    h.pendingActivations.get(val1.entry.value.validator_name).resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Thiếu số liệu hiệu năng.\nMISSION_VERDICT: RETRY' }],
    })
    await new Promise(resolve => setTimeout(resolve, 20))

    // Cannot complete after RETRY.
    const afterRetryComplete = await h.callTool('mission_complete', { summary: 'done' })
    assert.equal(afterRetryComplete.entry.isError, true)

    // Retry audit-risk with retry_notes.
    const retryDisp = await h.callTool('mission_dispatch', {
      task_ids: ['audit-risk'],
      retry_notes: 'Bổ sung benchmark thực tế',
    })
    assert.equal(retryDisp.entry.isError, false)
    assert.match(h.dispatchedSpecs.at(-1).prompt, /Bổ sung benchmark thực tế/)
    h.pendingActivations.get(retryDisp.entry.value.started[0].worker_name).resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Đã bổ sung benchmark' }],
    })
    await new Promise(resolve => setTimeout(resolve, 20))

    // Simulate HMR reload right before final validation: create a brand new controller pointing to same stateDir!
    const reloadedControl = createController({
      get: name => {
        if (name === 'agents') return { get: () => h.agent }
        if (name === 'subagents') return { rootOf: () => h.agent }
        if (name === 'workingDirectory') return { get: () => main }
        if (name === 'agentTeams') return { isEnabled: () => true, setEnabled: async () => {} }
        if (name === 'llm') return { resolveCallConfig: async route => ({ ...route }) }
        return undefined
      },
      logger: { warn: () => {} },
    }, config, {
      dispatch: async (_ctx, _inv, spec) => {
        h.dispatchedSpecs.push(spec)
        let resFn
        const result = new Promise(resolve => { resFn = resolve })
        h.pendingActivations.set(spec.name, { spec, resolve: resFn })
        return { name: spec.name, childId: 'child-reloaded', result, dispose: async () => {} }
      },
      stateDir,
    })

    const hydrated = reloadedControl.getPlan(h.agent)
    assert.ok(hydrated)
    assert.equal(hydrated.objective, 'em tiến hành đánh giá abcd {{ignore}} ..')
    assert.equal(hydrated.tasks.length, 3)

    // Final validation after HMR reload -> PASS -> complete seals Mission & removes clean temporary worktree.
    const val2 = await reloadedControl.runValidator(h.agent, { candidateReport: 'Tổng hợp v2 đã bổ sung' }, new AbortController().signal)
    h.pendingActivations.get(val2.validator_name).resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Đạt toàn bộ tiêu chí.\nMISSION_VERDICT: PASS' }],
    })
    await new Promise(resolve => setTimeout(resolve, 20))

    const sealed = await reloadedControl.completeMission(h.agent, { summary: 'Hoàn tất đánh giá abcd' })
    assert.equal(sealed.status, 'completed')
    assert.equal(sealed.validator_verdict, 'PASS')
    assert.equal(sealed.removed_worktrees, 1)
    assert.equal(sealed.kept_worktrees, 0)
    assert.equal(existsSync(wtStart.cwd), false)
    assert.equal(reloadedControl.isMissionLead(h.agent), false)

    await reloadedControl.dispose()
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})
