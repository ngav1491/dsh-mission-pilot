import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { createController, VALIDATOR_OUTPUT_SCHEMA } = await import('../index.js')
const { registerMissionTools } = await import('../tools.js')
const { computePoolAllocation, routeKey } = await import('../pool.js')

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

async function settleJobs(plan, resolveFn) {
  const jobs = [...plan.jobs]
  const settled = jobs.map(j => j.settled).filter(Boolean)
  resolveFn(jobs)
  await Promise.all(settled)
}

async function setupHarness({ repoDir, stateDir, config, wakeBatchMs = 0, beforeDispatch, resolveFailure = null }) {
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
  const warnings = []
  const liveAgents = new Map()
  let descendantsList = []
  let createTaskFailure = null
  let routeFailure = resolveFailure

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
  liveAgents.set(agent.id, agent)

  const serviceMap = {
    agents: { get: id => liveAgents.get(id) },
    subagents: {
      rootOf: target => (target === agent ? agent : undefined),
      listDescendants: async () => descendantsList,
      interrupt: () => {},
      drainDescendants: () => {
        throw new Error('drainDescendants MUST NEVER be called by Mission Pilot')
      },
    },
    workingDirectory: { get: () => repoDir },
    llm: {
      resolveCallConfig: async route => {
        const failure = routeFailure ? routeFailure(route) : undefined
        if (failure) throw new Error(failure)
        return { ...route }
      },
      listModels: async provider => [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017' },
        { id: 'hy4-flash', name: 'HY4 Flash' },
        { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
      ].filter(() => provider),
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
        if (createTaskFailure) throw createTaskFailure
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
    logger: { warn: message => warnings.push(message) },
    effect: () => () => {},
  }

  const dispatch = async (_ctx, _inv, spec) => {
    if (typeof beforeDispatch === 'function') {
      const failure = await beforeDispatch(spec, dispatchedSpecs)
      if (failure) throw failure
    }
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

  const control = createController(controllerCtx, config, { dispatch, stateDir, wakeBatchMs })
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
    liveAgents,
    setDescendants: list => { descendantsList = list },
    control,
    sentFollowups,
    questionRequests,
    nextAnswers,
    teamTasks,
    dispatchedSpecs,
    warnings,
    pendingActivations,
    callTool,
    getTeamEnabled: () => teamEnabled,
    setCreateTaskFailure: failure => { createTaskFailure = failure },
    setRouteFailure: fn => { routeFailure = fn },
    setResolveFailure: fn => { routeFailure = fn },
    dispose: async () => {
      disposeTools()
      await control.dispose()
      await root.fiber.dispose()
    },
  }
}

test('End-to-end WebUI Mission flow: PlanReviewPanel contract, dynamic limit, readonly guard, allow_unmerged, structured Validator, HMR survival & seal', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  const config = {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    validatorMode: 'single',
    maxWorkers: 4,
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

    // 2. User runs natural-language /mission on WebUI (containing {{braces}} and >200 chars to test OPT-04 clipping).
    const longObjective = `em tiến hành đánh giá abcd {{ignore}} ${'chi tiết kiến trúc '.repeat(18)}`
    const started = await h.control.handler({
      agent: h.agent,
      rawInput: longObjective,
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'cmd-1',
    })
    assert.equal(started.kind, 'success')
    assert.equal(h.getTeamEnabled(), true)
    assert.equal(h.control.isMissionLead(h.agent), true)
    assert.equal(h.sentFollowups.length, 1)
    assert.equal(h.sentFollowups[0].source?.kind, 'mission-pilot')

    // Verify prompt assembly admits all 5 Mission tools + policy at tail + full objective in planning.
    const stepToolSet = await h.root.tools.resolve({
      agent: h.agent,
      modelSelection: leadRoute,
      signal: new AbortController().signal,
    })
    const assembly = await h.root.systemPrompt.assemble({ scope: h.agent, agent: h.agent, toolSet: stepToolSet })
    stepToolSet.dispose()
    assert.deepEqual(
      assembly.tools.map(t => t.name).sort(),
      [
        'mission_add_fix_tasks',
        'mission_advise_plan',
        'mission_catalog_search',
        'mission_complete',
        'mission_critic_plan',
        'mission_dispatch',
        'mission_fs_inspect',
        'mission_git_inspect',
        'mission_grant_capabilities',
        'mission_inspect_artifact',
        'mission_integrate',
        'mission_planning_research',
        'mission_propose_plan',
        'mission_validate',
      ],
    )
    const policySection = assembly.sections.find(s => s.name === 'mission:policy')
    assert.ok(policySection && policySection.text.includes('mission_propose_plan'))
    assert.match(policySection.text, /1–2 cho việc nhỏ, 3–4 cho việc vừa, 5–8 chỉ cho việc lớn/)
    const stateCtx = assembly.contexts.find(c => c.name === 'mission:state')
    assert.ok(stateCtx && stateCtx.text.includes('{{ignore}}') && stateCtx.text.includes('maxWorkers="4"'))

    const proposedPlanArgs = {
      title: 'Đánh giá module abcd',
      summary: 'Chia làm 2 gói đọc đánh giá song song và 1 gói sửa ghi chú phụ thuộc.',
      tasks: [
        {
          id: 'audit-arch',
          subject: 'Đánh giá kiến trúc\nabcd | phần 1',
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

    // 3a. Real PlanReviewPanel "Discuss" button triggers ASK_CANCELLED -> status: 'revise_requested', phase stays 'planning'.
    h.nextAnswers.push(() => {
      const err = new Error('cancelled')
      err.code = 'ASK_CANCELLED'
      throw err
    })
    const discuss = await h.callTool('mission_propose_plan', proposedPlanArgs)
    assert.equal(discuss.entry.isError, false)
    assert.equal(discuss.entry.value.status, 'revise_requested')
    assert.equal(discuss.batch.concluded, true)
    assert.equal(h.control.getPlan(h.agent).phase, 'planning')

    // Verify PlanReviewCard markdown shows initial parallel wave vs ceiling and escapes \n / | in table!
    const reviewDetail = h.questionRequests[0].questions[0].detail
    assert.match(reviewDetail, /Dự kiến chạy đợt đầu:\*\* 2 \/ trần tối đa 4 worker/)
    assert.match(reviewDetail, /Đánh giá kiến trúc abcd \\\| phần 1/)

    // Real DSH contract: the plan-review intent must NOT carry `callId`. DSH resolves
    // `callId` through the `exit_plan_mode` submitted-plan resource, so Mission's plan
    // (mission_propose_plan) would always preview as "plan/not-found".
    const reviewQuestion = h.questionRequests[0].questions[0]
    assert.deepEqual(reviewQuestion.intent, { kind: 'plan-review', approve: 'Duyệt & Chạy Mission' })
    assert.equal(reviewQuestion.intent.callId, undefined)
    assert.equal(reviewQuestion.id, 'mission-plan-review')
    assert.equal(reviewQuestion.multiSelect, undefined)
    assert.equal(reviewQuestion.options.length, 2)
    assert.equal(reviewQuestion.options[0].label, 'Duyệt & Chạy Mission')
    assert.match(reviewDetail, /^# /)

    // 3b. ASK_TIMED_OUT handled cleanly without throwing.
    h.nextAnswers.push(() => {
      const err = new Error('timed out')
      err.code = 'ASK_TIMED_OUT'
      throw err
    })
    const timedOut = await h.callTool('mission_propose_plan', proposedPlanArgs)
    assert.equal(timedOut.entry.isError, false)
    assert.equal(timedOut.entry.value.status, 'timed_out')
    assert.equal(timedOut.batch.concluded, true)

    // 3c. Real PlanReviewPanel "Approve" button resolves with approve label -> creates Shared Tasks + dependencies.
    h.nextAnswers.push({
      answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }],
    })
    const approved = await h.callTool('mission_propose_plan', proposedPlanArgs)
    assert.equal(approved.entry.isError, false)
    assert.equal(approved.entry.value.approved, true)
    assert.deepEqual(approved.entry.value.ready_task_ids, ['audit-arch', 'audit-risk'])
    assert.equal(h.teamTasks.length, 3)
    assert.deepEqual(h.teamTasks[2].blockedBy, ['task-1', 'task-2'])

    // 4. Dynamic worker scaling via `limit: 1`: starts 1 worker and defers the 2nd ready task!
    const disp1 = await h.callTool('mission_dispatch', { limit: 1 })
    assert.equal(disp1.entry.isError, false)
    assert.equal(disp1.entry.value.started.length, 1)
    assert.deepEqual(disp1.entry.value.deferred_task_ids, ['audit-risk'])
    assert.equal(disp1.entry.value.started[0].task_id, 'audit-arch')
    assert.equal(disp1.entry.value.started[0].cwd, main)
    assert.equal(h.dispatchedSpecs[0].delivery, 'caller')
    assert.deepEqual(h.dispatchedSpecs[0].route, workerRoute)

    // Verify FEAT-02 / OPT-03 tools.guard blocks mutating tools on tracked readonly Worker!
    const roChildId = h.pendingActivations.get(disp1.entry.value.started[0].worker_name).childId
    const roChildAgent = { id: roChildId, session: { id: roChildId } }
    for (const toolName of ['write', 'edit', 'apply_patch', 'str_replace_editor', 'create_file', 'delete_file', 'multi_edit']) {
      const denied = h.root.tools.checkGuards({ name: toolName, agent: roChildAgent })
      assert.ok(denied, `readonly worker must be denied "${toolName}"`)
      assert.equal(denied.info?.code, 'MISSION_READONLY_DENIED')
    }
    assert.equal(h.root.tools.checkGuards({ name: 'read', agent: roChildAgent }), undefined)

    // Dispatch remaining ready task `audit-risk`.
    const disp1b = await h.callTool('mission_dispatch', {})
    assert.equal(disp1b.entry.isError, false)
    assert.equal(disp1b.entry.value.started.length, 1)
    assert.equal(disp1b.entry.value.started[0].task_id, 'audit-risk')

    // Validator must reject while workers are still running.
    const prematureVal = await h.callTool('mission_validate', { candidate_report: 'too early' })
    assert.equal(prematureVal.entry.isError, true)
    assert.match(prematureVal.entry.content[0].text, /vẫn còn 2 tác vụ đang chạy/)

    // Settle both readonly workers deterministically (no setTimeout!).
    const plan = h.control.getPlan(h.agent)
    await settleJobs(plan, jobs => {
      for (const j of jobs) {
        h.pendingActivations.get(j.name).resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: `Xong ${j.taskId}` }],
        })
      }
    })
    assert.equal(h.teamTasks[0].status, 'completed')
    assert.equal(h.teamTasks[1].status, 'completed')
    // Guard must lift once readonly worker settles.
    assert.equal(h.root.tools.checkGuards({ name: 'write', agent: roChildAgent }), undefined)

    // OPT-04: after planning, objective is clipped <= 200 chars & completed tasks are compact!
    const compactState = h.control.renderPromptContext(h.agent)
    const objLine = compactState.split('\n').find(l => l.startsWith('Mục tiêu: '))
    assert.ok(objLine.length <= 'Mục tiêu: '.length + 200)
    assert.match(compactState, /- audit-arch: status=completed model=dsh-opencode-go\/hy4-flash@high\n/)

    // 5. Now fix-doc is unblocked and auto-receives an isolated Git worktree!
    const disp2 = await h.callTool('mission_dispatch', {})
    assert.equal(disp2.entry.isError, false)
    const wtStart = disp2.entry.value.started[0]
    assert.equal(wtStart.task_id, 'fix-doc')
    assert.equal(wtStart.mode, 'worktree')
    assert.notEqual(wtStart.cwd, main)
    assert.ok(existsSync(wtStart.cwd))

    // Worktree worker is ALLOWED to call write/edit!
    const wtChildId = h.pendingActivations.get(wtStart.worker_name).childId
    assert.equal(h.root.tools.checkGuards({ name: 'write', agent: { id: wtChildId } }), undefined)

    // Worker makes a commit on its task branch (NOT yet merged into Lead's main HEAD!).
    writeFileSync(join(wtStart.cwd, 'README.md'), '# Sample repo\nUpdated by worker\n')
    git(wtStart.cwd, 'add', 'README.md')
    git(wtStart.cwd, 'commit', '-qm', 'worker change')
    assert.equal(git(main, 'status', '--porcelain').trim(), '')

    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Đã commit thay đổi' }],
      })
    })
    assert.equal(h.teamTasks[2].status, 'completed')

    // 6. FEAT-04: mission_validate HARD-BLOCKS because worktree branch is not merged into Lead HEAD!
    const blockedUnmerged = await h.callTool('mission_validate', { candidate_report: 'Tổng hợp chưa merge' })
    assert.equal(blockedUnmerged.entry.isError, true)
    assert.match(blockedUnmerged.entry.content[0].text, /chưa được gộp sạch|allow_unmerged/)

    // With allow_unmerged: true, Validator launches with unmerged branches table & VALIDATOR_OUTPUT_SCHEMA!
    const val1 = await h.callTool('mission_validate', { candidate_report: 'Tổng hợp v1', allow_unmerged: true })
    assert.equal(val1.entry.isError, false)
    const valSpec1 = h.dispatchedSpecs.at(-1)
    assert.equal(valSpec1.role, 'validator')
    assert.equal(valSpec1.delivery, 'caller')
    assert.deepEqual(valSpec1.outputSchema, VALIDATOR_OUTPUT_SCHEMA)
    assert.match(valSpec1.prompt, /allow_unmerged=true/)
    assert.match(valSpec1.prompt, /fix-doc/)
    // No standalone MISSION_VERDICT: example lines in prompt!
    assert.equal(valSpec1.prompt.split('\n').some(l => /^\s*MISSION_VERDICT\s*:/.test(l)), false)

    // Validator is also guarded against mutating tools!
    const valChildId = h.pendingActivations.get(val1.entry.value.validator_name).childId
    assert.ok(h.root.tools.checkGuards({ name: 'edit', agent: { id: valChildId } }))

    // Validator returns structured RETRY!
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Fallback text without verdict' }],
        structured: {
          verdict: 'RETRY',
          summary: 'Cần merge nhánh worker vào main.',
          blockers: ['Nhánh fix-doc chưa merge'],
          notes: [],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'fail', evidence: 'Branch fix-doc has unmerged commits on worktree' }],
        },
      })
    })
    assert.equal(plan.lastValidation.verdict, 'RETRY')
    assert.deepEqual(plan.lastValidation.blockers, ['Nhánh fix-doc chưa merge'])

    // Now Lead merges the worker's branch cleanly into main!
    git(main, 'merge', '--ff-only', wtStart.branch)

    // Flush persisted state to disk before simulating HMR reload!
    await h.control.flushStore(h.agent.session.id)

    // Simulate HMR reload right before final validation!
    const reloadedControl = createController({
      get: name => {
        if (name === 'agents') return { get: id => (id === h.agent.session.id ? h.agent : undefined) }
        if (name === 'subagents') return { rootOf: () => h.agent, listDescendants: async () => [] }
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
      wakeBatchMs: 0,
    })

    const hydrated = reloadedControl.getPlan(h.agent)
    assert.ok(hydrated)
    // The HMR simulation uses a bare controller (no ToolService mount); the
    // production guard was verified above, so mark it installed for this probe.
    reloadedControl.markGuardInstalled()
    assert.equal(hydrated.objective, longObjective.trim())
    assert.equal(hydrated.tasks.length, 3)

    // Final validation after merge -> structured PASS -> complete seals Mission & removes clean worktree!
    const val2 = await reloadedControl.runValidator(h.agent, { candidateReport: 'Tổng hợp v2 sau merge' }, new AbortController().signal)
    await settleJobs(hydrated, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'All verified.' }],
        structured: {
          verdict: 'PASS',
          summary: 'Đạt toàn bộ tiêu chí.',
          blockers: [],
          notes: [],
          assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'Merged fix-doc cleanly into main and verified README.md diff' }],
        },
      })
    })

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

test('Worker Pool splits a dispatch wave across priority tiers and projects each task route', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const pool = [
    { provider: 'dsh-opencode-go', model: 'hy4-flash', weight: 3 },
    { provider: 'qwencode', model: 'deepseek', weight: 2 },
    { provider: 'codex', model: 'gpt-6.1-terra', weight: 2 },
  ]
  const config = { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'single', maxWorkers: 6, workerPool: pool, workerPoolMode: 'weighted' }
  const h = await setupHarness({ repoDir: main, stateDir, config })
  try {
    const started = await h.control.handler({
      agent: h.agent,
      rawInput: 'Chia việc theo Worker Pool',
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'pool-start',
    })
    assert.equal(started.kind, 'success')
    assert.match(started.text, /Worker Pool \(weighted\): 3 bậc/)
    assert.match(started.text, /Phân bổ dự kiến \(6 worker\)/)

    h.nextAnswers.push({
      answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }],
    })
    const approved = await h.callTool('mission_propose_plan', {
      title: 'Pool allocation',
      summary: 'Six independent read-only tasks.',
      tasks: Array.from({ length: 6 }, (_, index) => ({
        id: `pool-${index + 1}`,
        subject: `Pool task ${index + 1}`,
        description: 'Read-only allocation check.',
        mode: 'readonly',
      })),
    })
    assert.equal(approved.entry.value.approved, true)

    // The review card already shows the prioritized pool and projected wave.
    const detail = h.questionRequests[0].questions[0].detail
    assert.match(detail, /Worker Pool:\*\* chế độ `weighted`/)
    assert.match(detail, /#1 `dsh-opencode-go \/ hy4-flash/)
    assert.match(detail, /Phân bổ dự kiến \(6 worker\)/)

    const dispatched = await h.callTool('mission_dispatch', { limit: 6 })
    assert.equal(dispatched.entry.isError, false)
    assert.equal(dispatched.entry.value.started.length, 6)

    const expected = computePoolAllocation(
      pool.map((tier, index) => ({ ...tier, priority: index + 1 })),
      6,
      'weighted',
    )
    const counts = [1, 2, 3].map(priority =>
      dispatched.entry.value.started.filter(task => task.priority === priority).length)
    assert.deepEqual(counts, expected)
    const expectedModels = pool
      .flatMap((tier, index) => Array(expected[index]).fill(`${tier.provider}/${tier.model}`))
      .sort()
    assert.deepEqual(dispatched.entry.value.started.map(task => task.model).sort(), expectedModels)
    assert.equal(h.dispatchedSpecs.length, 6)
    assert.deepEqual(
      h.dispatchedSpecs.map(spec => routeKey(spec.route)).sort(),
      dispatched.entry.value.started.map(task => task.model).sort(),
    )

    const plan = h.control.getPlan(h.agent)
    for (const task of plan.tasks) {
      assert.ok(task.route)
      assert.ok(task.route.provider)
      assert.ok(task.route.model)
      assert.ok(Number.isInteger(task.route.priority))
    }
    const view = h.control.getMissionView(h.agent)
    assert.equal(view.tasks.length, 6)
    assert.ok(view.tasks.every(task => task.route && task.route.model))

    await settleJobs(plan, jobs => {
      for (const job of jobs) {
        h.pendingActivations.get(job.name).resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: `Done ${job.taskId}` }],
        })
      }
    })
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Worker Pool fails over on route/model rejection but not on worktree errors', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const pool = [
    { provider: 'dsh-opencode-go', model: 'hy4-flash', weight: 1 },
    { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', weight: 1 },
  ]
  const attempts = []
  const h = await setupHarness({
    repoDir: main,
    stateDir,
    config: { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'single', maxWorkers: 1, workerPool: pool, workerPoolMode: 'priority' },
    beforeDispatch: spec => {
      attempts.push(spec.route.model)
      return spec.route.model === 'hy4-flash' ? new Error('model provider rejected this route') : null
    },
  })
  try {
    await h.control.handler({
      agent: h.agent,
      rawInput: 'Failover mission',
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'failover-start',
    })
    const planArgs = {
      title: 'Failover',
      summary: 'One task to exercise tier failover.',
      tasks: [{ id: 'fo-1', subject: 'Failover task', description: 'Read only.', mode: 'readonly' }],
    }
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', planArgs)

    const dispatched = await h.callTool('mission_dispatch', {})
    assert.equal(dispatched.entry.isError, false)
    assert.deepEqual(attempts, ['hy4-flash', 'deepseek-v4.1-flash'])
    assert.equal(dispatched.entry.value.started[0].model, 'dsh-opencode-go/deepseek-v4.1-flash')
    const plan = h.control.getPlan(h.agent)
    assert.deepEqual(plan.tasks[0].route, {
      provider: 'dsh-opencode-go',
      model: 'deepseek-v4.1-flash',
      priority: 2,
    })
    assert.ok(plan.poolDegraded['dsh-opencode-go/hy4-flash'])
    assert.match(plan.poolDegraded['dsh-opencode-go/hy4-flash'].reason, /provider rejected/)
    assert.ok(h.warnings.some(message => /degraded/.test(message)))

    await settleJobs(plan, jobs => {
      for (const job of jobs) {
        h.pendingActivations.get(job.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] })
      }
    })
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }

  // A worktree-style failure must surface without consuming a second tier.
  const { base: base2, main: main2, stateDir: stateDir2 } = makeGitRepo()
  const worktreeAttempts = []
  const h2 = await setupHarness({
    repoDir: main2,
    stateDir: stateDir2,
    config: { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'single', maxWorkers: 1, workerPool: pool, workerPoolMode: 'priority' },
    beforeDispatch: spec => {
      worktreeAttempts.push(spec.route.model)
      return new Error('thư mục thực thi nằm ngoài worktree đã xác thực')
    },
  })
  try {
    await h2.control.handler({
      agent: h2.agent,
      rawInput: 'No failover mission',
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'nofo-start',
    })
    const planArgs = {
      title: 'No failover',
      summary: 'One worktree failure must not retry another tier.',
      tasks: [{ id: 'nf-1', subject: 'No failover task', description: 'Worktree task.', mode: 'readonly' }],
    }
    h2.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h2.callTool('mission_propose_plan', planArgs)

    const failed = await h2.callTool('mission_dispatch', {})
    assert.equal(failed.entry.isError, true)
    assert.match(failed.entry.content[0].text, /worktree/)
    assert.deepEqual(worktreeAttempts, ['hy4-flash'])
    assert.deepEqual(h2.control.getPlan(h2.agent).poolDegraded ?? {}, {})
  } finally {
    await h2.dispose()
    rmSync(base2, { recursive: true, force: true })
  }
})

test('OPT-01 + OPT-05: coalesced Lead wake micro-batch and HMR surviving child reconciliation via subagent/end', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const config = { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'single', maxWorkers: 4 }
  // Use wakeBatchMs: 40 to test coalescing when >0 workers remain running, and immediate flush when 0 remain.
  const h = await setupHarness({ repoDir: main, stateDir, config, wakeBatchMs: 40 })
  try {
    await h.control.handler({
      agent: h.agent,
      rawInput: 'Test coalescing',
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'c1',
    })
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Coalesce test',
      summary: '3 readonly tasks',
      tasks: [
        { id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' },
        { id: 't2', subject: 'T2', description: 'D2', mode: 'readonly' },
        { id: 't3', subject: 'T3', description: 'D3', mode: 'readonly' },
      ],
    })
    await h.callTool('mission_dispatch', {})
    const plan = h.control.getPlan(h.agent)
    const jobs = [...plan.jobs]
    assert.equal(jobs.length, 3)

    const followupsBefore = h.sentFollowups.length
    // Settle t1 and t2 concurrently while t3 keeps running: MUST coalesce into ONE followup!
    h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'R1' }] })
    h.pendingActivations.get(jobs[1].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'R2' }] })
    await Promise.all([jobs[0].settled, jobs[1].settled])
    // Wait for the single micro-batch flush via a promise on followup arrival.
    await new Promise(resolve => {
      const orig = h.agent.followup
      h.agent.followup = msg => {
        orig(msg)
        h.agent.followup = orig
        resolve()
      }
    })
    assert.equal(h.sentFollowups.length, followupsBefore + 1)
    assert.match(h.sentFollowups.at(-1).content[0].text, /t1/)
    assert.match(h.sentFollowups.at(-1).content[0].text, /t2/)

    // Now test HMR survival while t3 is STILL running!
    const t3ChildId = jobs[2].childId
    await h.control.flushStore(h.agent.session.id)

    const survivingAgent = { id: t3ChildId, session: { id: t3ChildId } }
    const reloaded = createController({
      get: name => {
        if (name === 'agents') return { get: id => (id === h.agent.session.id ? h.agent : id === t3ChildId ? survivingAgent : undefined) }
        if (name === 'subagents') {
          return {
            rootOf: () => h.agent,
            listDescendants: async () => [{ kind: 'child', id: t3ChildId, activity: 'running' }],
          }
        }
        if (name === 'workingDirectory') return { get: () => main }
        return undefined
      },
      logger: { warn: () => {} },
    }, config, { stateDir, wakeBatchMs: 0 })

    const hydrated = reloaded.getPlan(h.agent)
    assert.ok(hydrated)
    // Wait one microtask for async reconcileSurvivingChildren to finish.
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(hydrated.jobs.size, 1)
    assert.equal(hydrated.tasks.find(t => t.id === 't3').status, 'in_progress')
    // Readonly guard is STILL active for surviving readonly child!
    assert.ok(reloaded.checkToolGuard({ name: 'write', agent: survivingAgent }))

    // `subagent/end` settles the surviving child cleanly!
    reloaded.onSubagentEnd({
      id: t3ChildId,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'T3 finished after HMR' }],
    })
    assert.equal(hydrated.jobs.size, 0)
    assert.equal(hydrated.tasks.find(t => t.id === 't3').status, 'completed')
    assert.equal(reloaded.checkToolGuard({ name: 'write', agent: survivingAgent }), undefined)

    await reloaded.dispose()
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Plan review hardening: bounded wait and stale inFlightReview self-heal', async t => {
  const { base, main, stateDir } = makeGitRepo()
  const config = { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'single', maxWorkers: 2, reviewTimeoutMs: 60_000 }
  const h = await setupHarness({ repoDir: main, stateDir, config })
  const planArgs = {
    title: 'Bounded review',
    summary: 'Một task readonly để kiểm tra thời hạn chờ duyệt.',
    tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
  }
  try {
    const started = await h.control.handler({
      agent: h.agent,
      rawInput: 'Bounded review test',
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'c1',
    })
    assert.equal(started.kind, 'success')

    // A client that never answers: the tool must give up at reviewTimeoutMs instead of
    // hanging the Lead turn and keeping inFlightReview set forever.
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      h.nextAnswers.push(payload => new Promise((_resolve, reject) => {
        const fail = () => {
          const error = new Error('aborted by the review deadline')
          error.code = 'ASK_ABORTED'
          reject(error)
        }
        if (payload.signal?.aborted) fail()
        else payload.signal?.addEventListener('abort', fail, { once: true })
      }))
      const before = h.questionRequests.length
      const pending = h.callTool('mission_propose_plan', planArgs)
      while (h.questionRequests.length === before) await Promise.resolve()
      t.mock.timers.tick(60_000)
      const timedOut = await pending
      assert.equal(timedOut.entry.isError, false)
      assert.equal(timedOut.entry.value.status, 'timed_out')
      assert.equal(timedOut.entry.value.approved, false)
      assert.equal(timedOut.batch.concluded, true)
      assert.equal(h.control.getPlan(h.agent).inFlightReview, false)
      assert.equal(h.control.getPlan(h.agent).phase, 'planning')
    } finally {
      t.mock.timers.reset()
    }

    // A live review must still block a second proposal.
    const plan = h.control.getPlan(h.agent)
    plan.inFlightReview = true
    plan.reviewStartedAt = Date.now()
    const blocked = await h.callTool('mission_propose_plan', planArgs)
    assert.equal(blocked.entry.isError, true)
    assert.match(blocked.entry.content[0].text, /Thẻ Duyệt Kế Hoạch đang mở/)

    // A flag left behind by a request that never settled must not lock the plan forever.
    plan.inFlightReview = true
    plan.reviewStartedAt = 0
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Chỉnh sửa kế hoạch'] }] })
    const healed = await h.callTool('mission_propose_plan', planArgs)
    assert.equal(healed.entry.isError, false)
    assert.equal(healed.entry.value.status, 'revise')
    assert.equal(h.control.getPlan(h.agent).inFlightReview, false)
    assert.equal(h.control.getPlan(h.agent).phase, 'planning')
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Plan approval hardening: durable approval despite board failure and actionable route preflight', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const config = { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'single', maxWorkers: 2 }
  const h = await setupHarness({ repoDir: main, stateDir, config })
  const planArgs = {
    title: 'Durable approval',
    summary: 'Một task readonly để kiểm tra ghi nhận duyệt bền vững.',
    tasks: [{ id: 't1', subject: 'T1', description: 'D1', mode: 'readonly' }],
  }
  try {
    const started = await h.control.handler({
      agent: h.agent,
      rawInput: 'Durable approval test',
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'c1',
    })
    assert.equal(started.kind, 'success')

    // A stale Worker route must produce an actionable error (role + route + remedy)
    // instead of silently failing before the card is created.
    h.setResolveFailure(route => (route.model === workerRoute.model ? 'adapter offline' : undefined))
    const preflight = await h.callTool('mission_propose_plan', planArgs)
    assert.equal(preflight.entry.isError, true)
    const preflightText = preflight.entry.content.map(block => block.text ?? '').join('\n')
    assert.match(preflightText, /Worker route/)
    assert.match(preflightText, /adapter offline/)
    assert.match(preflightText, /\/mission models/)
    assert.equal(h.control.getPlan(h.agent).inFlightReview, false)
    assert.equal(h.control.getPlan(h.agent).phase, 'planning')
    h.setResolveFailure(null)

    // The user's approval is recorded before the Agent Teams mirror, so a board
    // failure can no longer discard a decision the human already made.
    h.setCreateTaskFailure(new Error('teams board unavailable'))
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    const approved = await h.callTool('mission_propose_plan', planArgs)
    assert.equal(approved.entry.isError, false)
    assert.equal(approved.entry.value.status, 'approved')
    assert.equal(approved.entry.value.approved, true)
    assert.deepEqual(approved.entry.value.ready_task_ids, ['t1'])
    assert.match(approved.entry.value.message, /Cảnh báo/)
    const plan = h.control.getPlan(h.agent)
    assert.equal(plan.approved, true)
    assert.equal(plan.phase, 'executing')
    assert.equal(plan.inFlightReview, false)
    assert.equal(h.teamTasks.length, 0)

    // The durable approval is what dispatch gates on, even with no board mirror.
    const disp = await h.callTool('mission_dispatch', {})
    assert.equal(disp.entry.isError, false)
    assert.equal(disp.entry.value.started.length, 1)
    assert.equal(disp.entry.value.started[0].task_id, 't1')
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P1.7 + P1.8 + P2.11: flushLeadWake gates mission_integrate by mode, surfaces reportPath, and compresses validated completed tasks in <mission-state> & projection', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  const config = { lead: leadRoute, worker: workerRoute, validator: validatorRoute, validatorMode: 'single', maxWorkers: 4 }
  const h = await setupHarness({ repoDir: main, stateDir, config })
  try {
    await h.control.handler({
      agent: h.agent,
      rawInput: 'Wake mode gating & compact state',
      attachments: [],
      signal: new AbortController().signal,
      commandId: 'wake-mode',
    })
    h.nextAnswers.push({ answers: [{ id: 'mission-plan-review', selected: ['Duyệt & Chạy Mission'] }] })
    await h.callTool('mission_propose_plan', {
      title: 'Wake & Compact',
      summary: 'M1 has 2 readonly tasks; M2 has 1 worktree task.',
      milestones: [
        { id: 'M1', title: 'Audit' },
        { id: 'M2', title: 'Apply' },
      ],
      tasks: [
        { id: 'ro-1', subject: 'Audit 1', description: 'Long audit description. '.repeat(30), mode: 'readonly', milestone_id: 'M1' },
        { id: 'ro-2', subject: 'Audit 2', description: 'Long audit description 2. '.repeat(30), mode: 'readonly', milestone_id: 'M1' },
        { id: 'wt-1', subject: 'Patch README', description: 'Update README', mode: 'worktree', write_scopes: ['README.md'], milestone_id: 'M2' },
      ],
    })
    const plan = h.control.getPlan(h.agent)

    // 1. Dispatch readonly M1 tasks -> Lead wake MUST NOT suggest `mission_integrate`!
    const followupsBeforeRo = h.sentFollowups.length
    await h.callTool('mission_dispatch', {})
    await settleJobs(plan, jobs => {
      for (const j of jobs) {
        h.pendingActivations.get(j.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: `Report for ${j.taskId}` }] })
      }
    })
    const roWakeText = h.sentFollowups.slice(followupsBeforeRo).map(m => m.content?.[0]?.text ?? '').join('\n')
    assert.match(roWakeText, /ro-1/)
    assert.equal(roWakeText.includes('mission_integrate'), false, 'readonly worker wake must not suggest mission_integrate')

    // Projection preserves completed task descriptions up to 4000 chars (0.4.1 Board detail drawer).
    const view = h.control.getMissionView(h.agent)
    const ro1View = view.tasks.find(t => t.id === 'ro-1')
    assert.ok(ro1View.description.length > 241 && ro1View.description.length <= 4001)

    // 2. Validate M1 -> M1 becomes validated -> <mission-state> collapses clean M1 completed tasks into 1 concise line!
    await h.callTool('mission_validate', { candidate_report: 'M1 complete', milestone_id: 'M1' })
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'M1 PASS' }],
        structured: { verdict: 'PASS', summary: 'M1 verified', blockers: [], notes: [], assertion_results: [], knowledge_notes: [] },
      })
    })
    const stateAfterM1 = h.control.renderPromptContext(h.agent)
    assert.match(stateAfterM1, /\[M1 validated\] completed \(2\): ro-1, ro-2/)
    assert.equal(stateAfterM1.includes('\n\n'), false, '<mission-state> should not emit empty blank lines')

    // 3. Dispatch M2 worktree task -> Lead wake MUST suggest `mission_integrate`!
    const followupsBeforeWt = h.sentFollowups.length
    const wtDisp = await h.callTool('mission_dispatch', {})
    assert.equal(wtDisp.entry.isError, false)
    const wtCwd = wtDisp.entry.value.started[0].cwd
    writeFileSync(join(wtCwd, 'README.md'), '# Updated\n', 'utf8')
    git(wtCwd, 'add', 'README.md')
    git(wtCwd, 'commit', '-qm', 'update readme')
    await settleJobs(plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Patched README' }] })
    })
    const wtWakeText = h.sentFollowups.slice(followupsBeforeWt).map(m => m.content?.[0]?.text ?? '').join('\n')
    assert.match(wtWakeText, /mission_integrate/)

    // 4. Integrate wt-1 -> <mission-state> omits redundant branch/sha once cleanly integrated!
    const integrated = await h.callTool('mission_integrate', {})
    assert.equal(integrated.entry.isError, false)
    const stateIntegrated = h.control.renderPromptContext(h.agent)
    const wtLine = stateIntegrated.split('\n').find(l => l.includes('- wt-1:'))
    assert.ok(wtLine)
    assert.match(wtLine, /integration=integrated/)
    assert.equal(wtLine.includes('branch='), false)
    assert.equal(wtLine.includes('sha='), false)

    // 5. HMR wake with task.lastReportPath surfaces `Báo cáo đầy đủ: <reportPath>` in flushLeadWake!
    const fakeReportPath = join(stateDir, 'reports', 'worker-ro-1-a1.md')
    plan.tasks[0].lastReportPath = fakeReportPath
    plan.jobs.add({
      runId: 'hmr-rep-1',
      name: 'mw-ro-1-hmr',
      role: 'worker',
      mode: 'readonly',
      taskId: 'ro-1',
      childId: 'child-hmr-rep',
      state: 'running',
      ctrl: new AbortController(),
      survivedHmr: true,
      finished: false,
    })
    const beforeRep = h.sentFollowups.length
    h.control.onSubagentEnd({
      id: 'child-hmr-rep',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'Done with full report' }],
    })
    const repWakeText = h.sentFollowups.slice(beforeRep).map(m => m.content?.[0]?.text ?? '').join('\n')
    assert.match(repWakeText, new RegExp(`Báo cáo đầy đủ: ${fakeReportPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    assert.equal(repWakeText.includes('mission_integrate'), false)
  } finally {
    await h.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})
