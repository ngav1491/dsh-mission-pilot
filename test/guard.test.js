import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const {
  READONLY_ALLOWED_TOOLS,
  assertReportPathContained,
  checkGoalTool,
  checkPlanningTool,
  checkReadonlyPathArgs,
  checkReadonlyTool,
  checkUserTestingTool,
  isPathInside,
} = await import('../guard.js')
const { createController, computePlanHash } = await import('../index.js')

test('readonly guard is a strict allowlist: read tools pass, mutation/shell/MCP/delegation and unknown tools fail closed', () => {
  for (const name of ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'session_search', 'list_mcp_resources']) {
    assert.ok(READONLY_ALLOWED_TOOLS.has(name), `${name} should be allowlisted`)
    assert.equal(checkReadonlyTool(name, {}, { allowedRoots: ['/repo'] }), undefined, `${name} should pass`)
  }
  for (const name of [
    'write', 'edit', 'apply_patch', 'str_replace_editor', 'create_worktree',
    'bash', 'pwsh', 'execute', 'shell', 'run_command', 'terminal_open', 'terminal_send',
    'subagent', 'send_message', 'interrupt_agent', 'team_task_create', 'job_kill',
    'mcp__server__mutate', 'unknown_mcp_tool', 'todo_write',
  ]) {
    const denial = checkReadonlyTool(name, {}, { allowedRoots: ['/repo'] })
    assert.ok(denial, `${name} must be denied`)
    assert.equal(denial.info.code, 'MISSION_READONLY_DENIED')
  }
})

test('readonly path arguments are contained to the workspace and never follow symlinks', () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-guard-paths-'))
  try {
    const root = join(base, 'repo')
    mkdirSync(root)
    const inside = join(root, 'notes.md')
    writeFileSync(inside, '# notes\n', 'utf8')
    const outside = join(base, 'outside.md')
    writeFileSync(outside, '# secret\n', 'utf8')
    const link = join(root, 'escape.md')
    symlinkSync(outside, link)

    assert.equal(checkReadonlyPathArgs('read', { file_path: inside }, [root]), undefined)
    assert.equal(checkReadonlyPathArgs('glob', { path: root }, [root]), undefined)

    assert.match(checkReadonlyPathArgs('read', { file_path: '/etc/passwd' }, [root]), /ngoài workspace/)
    assert.match(checkReadonlyPathArgs('read', { file_path: '../outside.md' }, [root]), /ngoài workspace/)
    assert.match(checkReadonlyPathArgs('read', { file_path: link }, [root]), /symlink/)

    const denial = checkReadonlyTool('read', { file_path: link }, { allowedRoots: [root] })
    assert.equal(denial.info.code, 'MISSION_READONLY_PATH_DENIED')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('planning Lead cannot mutate files, run shell, or delegate until the plan is approved', () => {
  for (const name of ['write', 'edit', 'apply_patch', 'str_replace_editor', 'bash', 'pwsh', 'terminal_open', 'subagent', 'send_message', 'mission_dispatch', 'mission_complete', 'team_task_update', 'todo_write']) {
    const denial = checkPlanningTool(name, { approved: false, phase: 'planning' })
    assert.ok(denial, `${name} must be blocked while planning`)
    assert.equal(denial.info.code, 'MISSION_PLANNING_DENIED')
  }
  for (const name of ['read', 'glob', 'grep', 'mission_propose_plan', 'ask_user_question', 'web_search', 'session_search']) {
    assert.equal(checkPlanningTool(name, { approved: false, phase: 'planning' }), undefined, `${name} should be allowed while planning`)
  }
  // After approval, the planning guard lifts (normal Lead tools return).
  assert.equal(checkPlanningTool('write', { approved: true, phase: 'executing' }), undefined)
  assert.equal(checkPlanningTool('write', { approved: false, phase: 'executing' }), undefined)
})

test('Goal guard only denies mutation when Mission owns the Goal', () => {
  const plan = { goalId: 'goal-1', phase: 'executing' }
  assert.equal(checkGoalTool('create_goal', { isMissionLead: true, plan }).info.code, 'MISSION_GOAL_MANAGED')
  assert.equal(checkGoalTool('update_goal', { isMissionLead: true, plan }).info.code, 'MISSION_GOAL_MANAGED')
  assert.equal(checkGoalTool('get_goal', { isMissionLead: true, plan }), undefined)
  assert.equal(checkGoalTool('create_goal', { isMissionLead: false, plan }), undefined)
  assert.equal(checkGoalTool('create_goal', { isMissionLead: true, plan: { goalId: null } }), undefined)
})

test('report_path containment rejects /etc/passwd, SSH keys, dotfiles, traversal, symlinks and accepts an in-workspace markdown file', () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-report-path-'))
  try {
    const root = join(base, 'repo')
    const reports = join(base, 'reports')
    mkdirSync(root)
    mkdirSync(reports)
    const valid = join(root, 'candidate.md')
    writeFileSync(valid, '# report\n', 'utf8')
    assert.equal(assertReportPathContained(valid, { rootCwd: root, reportsDir: reports }), valid)

    const outside = join(base, 'outside.md')
    writeFileSync(outside, '# outside\n', 'utf8')
    assert.throws(() => assertReportPathContained(outside, { rootCwd: root, reportsDir: reports }), /ngoài workspace/)
    assert.throws(() => assertReportPathContained(join(root, '..', 'outside.md'), { rootCwd: root, reportsDir: reports }), /ngoài workspace/)

    assert.throws(() => assertReportPathContained('/etc/passwd', { rootCwd: root }), /chỉ chấp nhận tệp văn bản/)
    assert.throws(() => assertReportPathContained('/root/.ssh/id_rsa', { rootCwd: root }), /chỉ chấp nhận tệp văn bản/)

    const dotEnv = join(root, '.env.md')
    writeFileSync(dotEnv, 'TOKEN=x\n', 'utf8')
    assert.throws(() => assertReportPathContained(dotEnv, { rootCwd: root }), /nhạy cảm/)

    const secret = join(root, 'credentials.json')
    writeFileSync(secret, '{}\n', 'utf8')
    assert.throws(() => assertReportPathContained(secret, { rootCwd: root }), /nhạy cảm/)

    const link = join(root, 'link.md')
    symlinkSync(outside, link)
    assert.throws(() => assertReportPathContained(link, { rootCwd: root }), /symlink/)

    // The Mission reports directory itself is an allowed read root.
    const snapshot = join(reports, 'snapshot.md')
    writeFileSync(snapshot, '# snapshot\n', 'utf8')
    assert.equal(assertReportPathContained(snapshot, { rootCwd: root, reportsDir: reports }), snapshot)

    assert.equal(isPathInside(join(root, 'a'), root), true)
    assert.equal(isPathInside('/etc/passwd', root), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

function failClosedHarness() {
  const agent = {
    id: 'root',
    session: { id: 'root', requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) },
    model: { current: () => ({ provider: 'p', model: 'm' }), select: () => {} },
    followup: () => {},
  }
  const dispatched = []
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: id => (id === agent.session.id ? agent : undefined) }
      if (name === 'subagents') return { rootOf: target => (target === agent ? agent : undefined) }
      if (name === 'workingDirectory') return { get: () => '/repo' }
      if (name === 'agentTeams') return { isEnabled: () => true, setEnabled: async () => {} }
      if (name === 'llm') return { resolveCallConfig: async route => ({ ...route }) }
      return undefined
    },
    logger: { warn: () => {} },
  }
  const control = createController(ctx, {
    lead: { provider: 'p', model: 'm' },
    worker: { provider: 'p', model: 'm' },
    validator: { provider: 'p', model: 'm' },
    maxWorkers: 2,
  }, {
    dispatch: async (_ctx, _inv, spec) => {
      dispatched.push(spec)
      return {
        name: spec.name,
        childId: `child-${dispatched.length}`,
        result: Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: async () => {},
      }
    },
    stateDir: null,
    wakeBatchMs: 0,
  })
  return { agent, control, dispatched }
}

test('planHash is a deterministic SHA-256 over the reviewed objective and task definitions', () => {
  const planA = {
    objective: 'Audit',
    tasks: [
      { id: 'b', subject: 'B', description: 'd', mode: 'worktree', writeScopes: ['z.js', 'a.js'], blockedBy: ['a'] },
      { id: 'a', subject: 'A', description: 'd', mode: 'readonly', writeScopes: [], blockedBy: [] },
    ],
  }
  const planB = {
    objective: 'Audit',
    tasks: [
      { id: 'b', subject: 'B', description: 'd', mode: 'worktree', writeScopes: ['a.js', 'z.js'], blockedBy: ['a'] },
      { id: 'a', subject: 'A', description: 'd', mode: 'readonly', writeScopes: [], blockedBy: [] },
    ],
  }
  const hash = computePlanHash(planA)
  assert.match(hash, /^[a-f0-9]{64}$/)
  assert.equal(hash, computePlanHash(planB))
  assert.notEqual(hash, computePlanHash({ ...planA, objective: 'Audit v2' }))
  assert.notEqual(hash, computePlanHash({ ...planA, tasks: [{ ...planA.tasks[0], description: 'changed' }, planA.tasks[1]] }))
})

test('fail closed: readonly spawn is refused when tools.guard is not installed, and allowed after the guard registers', async () => {
  const { agent, control, dispatched } = failClosedHarness()
  try {
    await control.handler({ agent, rawInput: 'plan Guard test', attachments: [], signal: new AbortController().signal, commandId: 'c' })
    const plan = control.getPlan(agent)
    plan.approved = true
    plan.phase = 'executing'
    plan.tasks = [{
      id: 't1', subject: 'T1', description: 'read-only', mode: 'readonly',
      writeScopes: [], blockedBy: [], status: 'pending', attempts: 0,
    }]

    await assert.rejects(
      control.dispatchTasks(agent, {}),
      /tools\.guard|read-only|chỉ đọc/i,
    )
    assert.equal(dispatched.length, 0)

    // Re-add the task (failed dispatch rolls back status) and register the guard.
    plan.tasks[0].status = 'pending'
    control.markGuardInstalled()
    const started = await control.dispatchTasks(agent, {})
    assert.equal(started.started.length, 1)
    assert.equal(dispatched.length, 1)
  } finally {
    await control.dispose()
  }
})

test('fail closed: Validator is refused when tools.guard is not installed', async () => {
  const { agent, control } = failClosedHarness()
  try {
    await control.handler({ agent, rawInput: 'plan Validator guard', attachments: [], signal: new AbortController().signal, commandId: 'c' })
    const plan = control.getPlan(agent)
    plan.approved = true
    plan.phase = 'executing'
    plan.tasks = [{
      id: 't1', subject: 'T1', description: 'done', mode: 'readonly',
      writeScopes: [], blockedBy: [], status: 'completed', attempts: 1,
    }]
    await assert.rejects(
      control.runValidator(agent, { candidateReport: 'report' }),
      /tools\.guard|read-only|chỉ đọc/i,
    )
    assert.equal(plan.attemptsRun, 0)
    assert.equal(plan.jobs.size, 0)
  } finally {
    await control.dispose()
  }
})

test('C3-guard: User Testing allows bash_persistent/pwsh_persistent, JS arrow/numeric comparisons and /dev/null redirections while denying real writes', () => {
  const integrationWorktree = '/tmp/integration-wt'
  const allowedRoots = [integrationWorktree]

  for (const tool of ['bash', 'pwsh', 'bash_persistent', 'pwsh_persistent']) {
    assert.equal(checkUserTestingTool(tool, { command: 'node -e "x => x > 0"' }, { allowedRoots, integrationWorktree }), undefined)
    assert.equal(checkUserTestingTool(tool, { command: 'npm test 2>/dev/null' }, { allowedRoots, integrationWorktree }), undefined)
    assert.equal(checkUserTestingTool(tool, { command: 'npm test >/dev/null 2>&1' }, { allowedRoots, integrationWorktree }), undefined)
  }

  for (const command of [
    'echo x > file.js',
    'echo x >> file.js',
    'echo x >/dev/null.bak',
    'git reset --hard HEAD',
    'sed -i s/a/b/ file.js',
  ]) {
    assert.ok(checkUserTestingTool('bash', { command }, { allowedRoots, integrationWorktree }), `${command} must be denied on bash`)
    assert.ok(checkUserTestingTool('bash_persistent', { command }, { allowedRoots, integrationWorktree }), `${command} must be denied on bash_persistent`)
  }

  // Strictly read-only worker/scrutiny still denies bash_persistent & pwsh_persistent
  assert.equal(checkReadonlyTool('bash_persistent', { command: 'npm test' }, { allowedRoots })?.info?.code, 'MISSION_READONLY_DENIED')
  assert.equal(checkReadonlyTool('pwsh_persistent', { command: 'npm test' }, { allowedRoots })?.info?.code, 'MISSION_READONLY_DENIED')
})
