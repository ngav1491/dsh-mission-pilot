import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const {
  DEFAULT_SCRUTINY_HARD_READ_LIMIT,
  DEFAULT_SCRUTINY_SOFT_READ_LIMIT,
  READONLY_ALLOWED_TOOLS,
  assertReportPathContained,
  checkGoalLoopDrift,
  checkGoalResumeGuard,
  checkGoalTool,
  checkLeadTurnOwnership,
  checkMissionLeadTool,
  checkNodeModulesRead,
  checkPlanningTool,
  checkReadonlyPathArgs,
  checkReadonlyTool,
  checkScrutinyReadBudget,
  checkScrutinyTool,
  checkSplitBrainLeadTool,
  checkUserTestingTool,
  computeScrutinyReadBudget,
  getScrutinyReadBudgetStatus,
  isPathInside,
} = await import('../guard.js')
const { MISSION_POLICY } = await import('../tools.js')
const { createController, computePlanHash } = await import('../index.js')

test('readonly guard is a strict allowlist: read tools pass, mutation/shell/MCP/delegation and unknown tools fail closed', () => {
  for (const name of ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'session_search', 'list_mcp_resources', 'todo_write']) {
    assert.ok(READONLY_ALLOWED_TOOLS.has(name), `${name} should be allowlisted`)
    assert.equal(checkReadonlyTool(name, {}, { allowedRoots: ['/repo'] }), undefined, `${name} should pass`)
  }
  for (const name of [
    'write', 'edit', 'apply_patch', 'str_replace_editor', 'create_worktree',
    'bash', 'pwsh', 'execute', 'shell', 'run_command', 'terminal_open', 'terminal_send',
    'subagent', 'send_message', 'interrupt_agent', 'team_task_create', 'job_kill',
    'mcp__server__mutate', 'unknown_mcp_tool',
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
  for (const name of ['write', 'edit', 'apply_patch', 'str_replace_editor', 'bash', 'pwsh', 'terminal_open', 'subagent', 'send_message', 'mission_dispatch', 'mission_complete', 'team_task_update']) {
    const denial = checkPlanningTool(name, { approved: false, phase: 'planning' })
    assert.ok(denial, `${name} must be blocked while planning`)
    assert.equal(denial.info.code, 'MISSION_PLANNING_DENIED')
  }
  for (const name of ['read', 'glob', 'grep', 'mission_propose_plan', 'ask_user_question', 'web_search', 'session_search', 'todo_write']) {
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

test('P0.1: structured_output is allowed in READONLY_ALLOWED_TOOLS, checkReadonlyTool, and checkUserTestingTool', () => {
  assert.ok(READONLY_ALLOWED_TOOLS.has('structured_output'))
  const args = { verdict: 'PASS', summary: 'ok', blockers: [], notes: [], assertion_results: [], knowledge_notes: [] }
  assert.equal(checkReadonlyTool('structured_output', args, { allowedRoots: ['/repo'] }), undefined)
  assert.equal(checkUserTestingTool('structured_output', args, { allowedRoots: ['/repo'], integrationWorktree: null }), undefined)
  assert.equal(checkUserTestingTool('structured_output', args, { allowedRoots: ['/repo'], integrationWorktree: '/tmp/wt' }), undefined)
})

test('P1.6: checkMissionLeadTool denies team_task_create/update while allowing team_task_list', () => {
  for (const name of ['team_task_create', 'team_task_update']) {
    const res = checkMissionLeadTool(name, { task_id: '1', status: 'completed' })
    assert.equal(res.allowed, false, `${name} must be denied on Mission Lead`)
    assert.equal(res.code, 'MISSION_TEAM_TASK_DENIED')
    assert.ok(typeof res.reason === 'string' && res.reason.length > 0)
  }
  assert.deepEqual(checkMissionLeadTool('team_task_list', {}), { allowed: true })
})

test('P1.6: checkMissionLeadTool blocks mutating runtime storage, installed plugin/bundle dirs, and dsh-web.service without blocking normal repos', () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-lead-guard-'))
  try {
    const dshHome = join(base, '.dsh')
    const storageDir = join(base, 'custom-storage')
    const normalRepo = join(base, 'dsh-mission-pilot')
    mkdirSync(join(dshHome, 'storages', 'mission-pilot', 'sessions'), { recursive: true })
    mkdirSync(join(dshHome, 'bundles', 'dsh-mission-pilot-0.3.0'), { recursive: true })
    mkdirSync(join(dshHome, 'profiles', 'web', 'node_modules', '@local', 'dsh-mission-pilot'), { recursive: true })
    mkdirSync(join(dshHome, 'profiles', 'web', 'node_modules', '@local', 'other-plugin'), { recursive: true })
    mkdirSync(storageDir, { recursive: true })
    mkdirSync(normalRepo, { recursive: true })

    // Symlink inside normal repo pointing into protected storage must also be blocked on write.
    const symlinkIntoStorage = join(normalRepo, 'escape-storage')
    symlinkSync(join(dshHome, 'storages', 'mission-pilot'), symlinkIntoStorage)

    const opts = { dshHome, storageDir, cwd: normalRepo }

    // File-mutating tools targeting protected zones -> DENIED
    const blockedFileCalls = [
      ['write', { file_path: join(dshHome, 'storages', 'mission-pilot', 'sessions', 's1.json') }],
      ['edit', { file_path: join(dshHome, 'bundles', 'dsh-mission-pilot-0.3.0', 'guard.js') }],
      ['edit', { file_path: join(dshHome, 'profiles', 'web', 'node_modules', '@local', 'dsh-mission-pilot', 'guard.js') }],
      ['multi_edit', { edits: [{ file_path: join(normalRepo, 'ok.js') }, { file_path: join(dshHome, 'bundles', 'dsh-mission-pilot', 'index.js') }] }],
      ['delete', { path: join(storageDir, 'sessions', 's1.json') }],
      ['notebook_edit', { notebook_path: join(dshHome, 'storages', 'mission-pilot', 'state.ipynb') }],
      ['apply_patch', { patch: `*** Begin Patch\n*** Update File: ${join(dshHome, 'bundles', 'dsh-mission-pilot-0.3.0', 'guard.js')}\n*** End Patch` }],
      ['write', { file_path: join(symlinkIntoStorage, 'sessions', 'new.json') }],
      ['edit', { file_path: '$DSH_HOME/storages/mission-pilot/sessions/s1.json' }],
      ['edit', { file_path: join(dshHome, 'bundles', 'other', '..', 'dsh-mission-pilot-0.3.0', 'guard.js') }],
    ]
    for (const [tool, input] of blockedFileCalls) {
      const res = checkMissionLeadTool(tool, input, opts)
      assert.equal(res.allowed, false, `${tool} ${JSON.stringify(input)} must be denied`)
      assert.equal(res.code, 'MISSION_RUNTIME_PROTECTED')
      assert.ok(res.reason.length > 0)
    }

    // Shell tools targeting protected zones or dsh-web.service -> DENIED
    const blockedShellCalls = [
      ['bash', { command: `node -e "require('fs').writeFileSync('${join(dshHome, 'storages', 'mission-pilot', 'sessions', 's1.json')}', '{}')"` }],
      ['bash', { command: `sed -i 's/a/b/' "${join(dshHome, 'bundles', 'dsh-mission-pilot-0.3.0', 'guard.js')}"` }],
      ['run_command', { command: `cp /tmp/x.js "${join(dshHome, 'profiles', 'web', 'node_modules', '@local', 'dsh-mission-pilot', 'guard.js')}"` }],
      ['bash', { command: `rm -rf "${join(storageDir, 'sessions')}"` }],
      ['bash', { command: `cd "${dshHome}" && rm -rf storages/mission-pilot` }],
      ['bash', { command: 'rm -rf "$DSH_HOME/bundles/dsh-mission-pilot-0.3.0"' }],
      ['bash', { command: 'systemctl restart dsh-web.service' }],
      ['bash', { command: 'systemd-run --on-active=12s systemctl restart dsh-web' }],
      ['run_command', { command: 'systemctl stop dsh-web' }],
      ['bash', { command: 'rm -f s1.json', cwd: join(dshHome, 'storages', 'mission-pilot') }],
    ]
    for (const [tool, input] of blockedShellCalls) {
      const res = checkMissionLeadTool(tool, input, opts)
      assert.equal(res.allowed, false, `${tool} ${JSON.stringify(input)} must be denied`)
      assert.equal(res.code, 'MISSION_RUNTIME_PROTECTED')
      assert.ok(res.reason.length > 0)
    }

    // Normal repository edits & shell commands in a workspace named `dsh-mission-pilot` outside dshHome -> ALLOWED
    const allowedCalls = [
      ['write', { file_path: join(normalRepo, 'guard.js') }],
      ['edit', { file_path: join(normalRepo, 'validation.js') }],
      ['edit', { file_path: 'guard.js' }],
      ['multi_edit', { edits: [{ file_path: join(normalRepo, 'tools.js') }] }],
      ['delete', { path: join(normalRepo, 'tmp.txt') }],
      ['read', { file_path: join(dshHome, 'storages', 'mission-pilot', 'sessions', 's1.json') }],
      ['read', { file_path: join(dshHome, 'bundles', 'dsh-mission-pilot-0.3.0', 'guard.js') }],
      ['edit', { file_path: join(dshHome, 'profiles', 'web', 'node_modules', '@local', 'other-plugin', 'index.js') }],
      ['bash', { command: `cd "${normalRepo}" && node --test test/guard.test.js` }],
      ['run_command', { command: 'git status && npm test' }],
      ['bash', { command: `echo ok > "${join(normalRepo, 'notes.md')}"` }],
    ]
    for (const [tool, input] of allowedCalls) {
      assert.deepEqual(checkMissionLeadTool(tool, input, opts), { allowed: true }, `${tool} ${JSON.stringify(input)} must be allowed`)
    }

    // Default dshHome resolution when opts is omitted (process.env.DSH_HOME || ~/.dsh)
    const prevDshHome = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = dshHome
      assert.equal(
        checkMissionLeadTool('edit', { file_path: join(dshHome, 'storages', 'mission-pilot', 's.json') }).code,
        'MISSION_RUNTIME_PROTECTED',
      )
      delete process.env.DSH_HOME
      assert.equal(
        checkMissionLeadTool('edit', { file_path: join(homedir(), '.dsh', 'storages', 'mission-pilot', 's.json') }).code,
        'MISSION_RUNTIME_PROTECTED',
      )
      assert.equal(
        checkMissionLeadTool('bash', { command: 'rm -rf ~/.dsh/bundles/dsh-mission-pilot-0.3.0' }).code,
        'MISSION_RUNTIME_PROTECTED',
      )
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('P2.11: MISSION_POLICY forbids sleep/job_output polling loops, manual team_task edits, and runtime storage/plugin tampering', () => {
  assert.match(MISSION_POLICY, /sleep/i)
  assert.match(MISSION_POLICY, /job_output/i)
  assert.match(MISSION_POLICY, /team_task_create/)
  assert.match(MISSION_POLICY, /team_task_update/)
  assert.match(MISSION_POLICY, /storages\/mission-pilot/)
  assert.match(MISSION_POLICY, /dsh-mission-pilot/)
  assert.match(MISSION_POLICY, /dsh-web\.service/)
})

test('guard.js: DSH spill files are read-only scoped per session tree across readonly & user-testing guards', async () => {
  const { spillSessionSubdir } = await import('../platform.js')
  const base = mkdtempSync(join(tmpdir(), 'mission-guard-spill-'))
  try {
    const repo = join(base, 'repo')
    const fakeTmp = join(base, 'tmp')
    const spillRoot = join(fakeTmp, 'dsh-spill-abc123')
    const leadSid = 'lead-sess-1'
    const utSid = 'ut-child-1'
    const ownDir = join(spillRoot, spillSessionSubdir(utSid))
    const leadDir = join(spillRoot, spillSessionSubdir(leadSid))
    const foreignDir = join(spillRoot, 'session-deadbeefcafe')
    const outsideDir = join(base, 'outside')

    mkdirSync(repo, { recursive: true })
    mkdirSync(ownDir, { recursive: true })
    mkdirSync(leadDir, { recursive: true })
    mkdirSync(foreignDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const ownFile = join(ownDir, 'cbf0a3275a7b-web_fetch.txt')
    const leadFile = join(leadDir, '0b1ac85481b6-web_fetch.txt')
    const foreignFile = join(foreignDir, '112233445566-web_fetch.txt')
    const arbitraryTempFile = join(fakeTmp, 'random.txt')
    const outsideSecret = join(outsideDir, 'secret.txt')
    writeFileSync(ownFile, 'own spill', 'utf8')
    writeFileSync(leadFile, 'lead spill', 'utf8')
    writeFileSync(foreignFile, 'foreign spill', 'utf8')
    writeFileSync(arbitraryTempFile, 'temp secret', 'utf8')
    writeFileSync(outsideSecret, 'outside secret', 'utf8')

    const escapeLink = join(ownDir, 'aabbccddeeff-link.txt')
    symlinkSync(outsideSecret, escapeLink)

    const opts = {
      allowedRoots: [repo],
      tempDir: fakeTmp,
      spillSessionIds: [utSid, leadSid],
      isGitReady: false,
      fsInspectActive: true,
    }

    // Both checkReadonlyTool and checkUserTestingTool (with and without integrationWorktree) allow reading own & Lead spill files
    for (const fn of [
      (t, a) => checkReadonlyTool(t, a, opts),
      (t, a) => checkUserTestingTool(t, a, { ...opts, integrationWorktree: null }),
      (t, a) => checkUserTestingTool(t, a, { ...opts, integrationWorktree: repo }),
    ]) {
      assert.equal(fn('read', { file_path: ownFile }), undefined)
      assert.equal(fn('read', { file_path: leadFile }), undefined)
      assert.equal(fn('mission_fs_inspect', { op: 'read', path: ownFile }), undefined)
      assert.equal(fn('mission_fs_inspect', { op: 'grep', path: leadFile, pattern: 'lead' }), undefined)

      // Foreign session, arbitrary temp file, relative/in-path `..` traversal (even resolving to a valid spill file), symlink escape, directory list/glob -> DENIED
      assert.ok(fn('read', { file_path: foreignFile }))
      assert.ok(fn('read', { file_path: arbitraryTempFile }))
      assert.ok(fn('read', { file_path: `${ownDir}/../../random.txt` }))
      assert.ok(fn('read', { file_path: `${foreignDir}/../${spillSessionSubdir(utSid)}/cbf0a3275a7b-web_fetch.txt` }))
      assert.ok(fn('mission_fs_inspect', { op: 'read', path: `../tmp/dsh-spill-abc123/${spillSessionSubdir(utSid)}/cbf0a3275a7b-web_fetch.txt` }))
      assert.match(fn('read', { file_path: escapeLink })?.reason ?? '', /symlink/)
      assert.ok(fn('mission_fs_inspect', { op: 'list', path: ownDir }))
      assert.ok(fn('mission_fs_inspect', { op: 'glob', path: ownDir, pattern: '*' }))
      assert.ok(fn('glob', { path: ownDir }))
      assert.ok(fn('working_directory', { cd: ownDir }))
      // Write/edit/delete NEVER allowed on spill files
      assert.ok(fn('write', { file_path: ownFile }))
      assert.ok(fn('edit', { file_path: ownFile }))
      assert.ok(fn('delete_file', { path: ownFile }))
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('0.5.1 checkPlanningTool allows read-only working_directory() without cd, blocks cd change, and allows read-only search MCP tools', () => {
  assert.equal(
    checkPlanningTool('working_directory', { approved: false, phase: 'planning', args: {} }),
    undefined,
  )
  assert.equal(
    checkPlanningTool('working_directory', { approved: false, phase: 'planning', args: { cd: '   ' } }),
    undefined,
  )
  const deniedCd = checkPlanningTool('working_directory', {
    approved: false,
    phase: 'planning',
    args: { cd: '/tmp/other' },
  })
  assert.equal(deniedCd?.info?.code, 'MISSION_PLANNING_DENIED')

  assert.equal(checkPlanningTool('mcp__exa__search', { approved: false, phase: 'planning' }), undefined)
  assert.equal(checkPlanningTool('tavily_search', { approved: false, phase: 'planning' }), undefined)
  const deniedMcpWrite = checkPlanningTool('mcp__exa__write_file', { approved: false, phase: 'planning' })
  assert.equal(deniedMcpWrite?.info?.code, 'MISSION_PLANNING_DENIED')
})

test('ADR-0014 checkScrutinyReadBudget & checkScrutinyTool enforce Zero-Inbox read limits while keeping structured_output, todo_write, working_directory unblocked', () => {
  assert.equal(DEFAULT_SCRUTINY_SOFT_READ_LIMIT, 50)
  assert.equal(DEFAULT_SCRUTINY_HARD_READ_LIMIT, 85)
  assert.deepEqual(computeScrutinyReadBudget({ changedFilesCount: 4 }), { softLimit: 50, hardLimit: 85, changedFilesCount: 4 })
  assert.deepEqual(getScrutinyReadBudgetStatus(50), {
    used: 50,
    softLimit: 50,
    hardLimit: 85,
    softExceeded: true,
    hardExceeded: false,
    remaining: 35,
  })
  assert.equal(checkScrutinyReadBudget('read', 84), undefined)
  for (const counted of ['read', 'read_image', 'glob', 'grep', 'mission_git_inspect', 'mission_fs_inspect']) {
    const denied = checkScrutinyReadBudget(counted, 85)
    assert.equal(denied?.info?.code, 'MISSION_SCRUTINY_READ_BUDGET_EXCEEDED', `${counted} should block at hard limit`)
  }
  for (const unblocked of ['structured_output', 'todo_write', 'working_directory']) {
    assert.equal(checkScrutinyReadBudget(unblocked, 500), undefined, `${unblocked} must stay unblocked`)
  }
  assert.equal(checkScrutinyTool('structured_output', {}, { allowedRoots: ['/repo'], readCallsCount: 100 }), undefined)
  assert.equal(checkScrutinyTool('todo_write', {}, { allowedRoots: ['/repo'], readCallsCount: 100 }), undefined)
  assert.equal(checkScrutinyTool('working_directory', {}, { allowedRoots: ['/repo'], readCallsCount: 100 }), undefined)
})

test('ADR-0014 node_modules/ restriction blocks exploratory reads across Scrutiny and Workers while permitting DSH dep roots and approved paths', () => {
  const base = mkdtempSync(join(tmpdir(), 'mp-nm-guard-'))
  try {
    const repo = join(base, 'repo')
    const depRoot = join(base, 'external-nm', 'node_modules')
    const dshDepRoot = join(base, 'usr', 'lib', 'node_modules', '@deepseek-ai')
    mkdirSync(join(repo, 'src'), { recursive: true })
    mkdirSync(join(repo, 'node_modules', 'lodash'), { recursive: true })
    mkdirSync(join(repo, 'node_modules', 'approved-pkg', 'dist'), { recursive: true })
    mkdirSync(join(depRoot, 'pkg'), { recursive: true })
    mkdirSync(join(dshDepRoot, 'dsh'), { recursive: true })
    writeFileSync(join(repo, 'src', 'app.js'), 'export const app = 1\n')
    writeFileSync(join(repo, 'node_modules', 'lodash', 'index.js'), 'module.exports = {}\n')
    writeFileSync(join(repo, 'node_modules', 'approved-pkg', 'dist', 'index.d.ts'), 'export {}\n')
    writeFileSync(join(depRoot, 'pkg', 'index.js'), 'export const x = 1\n')
    writeFileSync(join(dshDepRoot, 'dsh', 'package.json'), '{"name":"@deepseek-ai/dsh"}\n')

    // 1. Scrutiny denies workspace & unapproved external node_modules reads
    assert.equal(checkScrutinyTool('read', { file_path: join(repo, 'src', 'app.js') }, { allowedRoots: [repo] }), undefined)
    assert.equal(
      checkScrutinyTool('read', { file_path: join(repo, 'node_modules', 'lodash', 'index.js') }, { allowedRoots: [repo] })?.info?.code,
      'MISSION_READONLY_PATH_DENIED',
    )
    assert.equal(
      checkScrutinyTool('glob', { path: repo, pattern: 'node_modules/**/*.js' }, { allowedRoots: [repo] })?.info?.code,
      'MISSION_READONLY_PATH_DENIED',
    )
    assert.equal(
      checkScrutinyTool('read', { file_path: join(depRoot, 'pkg', 'index.js') }, { allowedRoots: [repo], readonlyDepRoots: [depRoot] })?.info?.code,
      'MISSION_READONLY_PATH_DENIED',
    )

    // 2. Approved DSH host dep roots & explicitly approved plan paths remain readable; parent dir glob stays blocked
    assert.equal(
      checkScrutinyTool('read', { file_path: join(dshDepRoot, 'dsh', 'package.json') }, { allowedRoots: [repo], readonlyDepRoots: [dshDepRoot] }),
      undefined,
    )
    assert.equal(
      checkScrutinyTool('read', { file_path: join(repo, 'node_modules', 'approved-pkg', 'dist', 'index.d.ts') }, {
        allowedRoots: [repo],
        allowedNodeModulesPaths: ['node_modules/approved-pkg'],
      }),
      undefined,
    )
    assert.equal(
      checkScrutinyTool('glob', { path: join(repo, 'node_modules') }, {
        allowedRoots: [repo],
        allowedNodeModulesPaths: ['node_modules/approved-pkg/dist/index.d.ts'],
      })?.info?.code,
      'MISSION_READONLY_PATH_DENIED',
    )

    // 3. Standalone checkNodeModulesRead helper protects workers too
    assert.equal(
      checkNodeModulesRead('read', { file_path: join(repo, 'node_modules', 'lodash', 'index.js') }, { allowedRoots: [repo] })?.info?.code,
      'MISSION_NODE_MODULES_READ_DENIED',
    )
    assert.equal(
      checkNodeModulesRead('mission_fs_inspect', { op: 'grep', path: repo, include: '!node_modules/**', pattern: 'foo' }, { allowedRoots: [repo] }),
      undefined,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0014 Split-Brain Lead guard & Goal-loop drift guard prevent tracked mutations, git checkout/merge/commit, stale turns, and budget loops', () => {
  const repo = '/tmp/mp-split-brain-repo'
  const executingOpts = {
    cwd: repo,
    repoRoot: repo,
    phase: 'executing',
    integrationBranch: 'mission/m1',
    trackedFiles: ['src/index.js', 'guard.js'],
    allowedUntrackedPaths: ['.mission-reports/summary.md'],
  }

  // Tracked file edits & primary-checkout git mutations denied while executing on integration branch
  const editTracked = checkMissionLeadTool('edit', { file_path: `${repo}/src/index.js` }, executingOpts)
  assert.equal(editTracked.allowed, false)
  assert.equal(editTracked.code, 'MISSION_LEAD_SPLIT_BRAIN_DENIED')

  for (const mutCmd of [
    'git commit -m "bypass"',
    'git merge mission/task-1',
    'git checkout main',
    'git reset --hard HEAD~1',
    'echo hi && git -C /tmp/mp-split-brain-repo switch other',
    'git branch -D worker-branch',
  ]) {
    const res = checkMissionLeadTool('bash', { command: mutCmd }, executingOpts)
    assert.equal(res.allowed, false, `${mutCmd} must be blocked`)
    assert.equal(res.code, 'MISSION_LEAD_SPLIT_BRAIN_DENIED')
  }

  // Read-only git commands, grep mentioning git commit, untracked reports, non-Git workspaces, and non-executing phase stay allowed
  assert.equal(checkMissionLeadTool('bash', { command: 'git status && git diff --stat' }, executingOpts).allowed, true)
  assert.equal(checkMissionLeadTool('bash', { command: 'grep "git commit" README.md' }, executingOpts).allowed, true)
  assert.equal(checkMissionLeadTool('write', { file_path: `${repo}/notes-untracked.md` }, executingOpts).allowed, true)
  assert.equal(checkMissionLeadTool('write', { file_path: `${repo}/.mission-reports/summary.md` }, executingOpts).allowed, true)
  assert.equal(checkSplitBrainLeadTool('edit', { file_path: `${repo}/src/index.js` }, { ...executingOpts, isGitRepo: false }).allowed, true)
  assert.equal(checkMissionLeadTool('edit', { file_path: 'guard.js' }, { cwd: repo }).allowed, true)

  // Lead turn ownership & Goal-loop drift checks
  assert.equal(checkLeadTurnOwnership({
    plan: { revision: 4, ownerSessionId: 's1', activeLeadTurn: { token: 't-active', startedAt: 1000 } },
    turnToken: 't-active',
    callerSessionId: 's1',
    expectedRevision: 4,
    now: 2000,
    leaseTtlMs: 30_000,
  }).allowed, true)
  assert.equal(checkLeadTurnOwnership({
    plan: { activeLeadTurn: { token: 't-active', startedAt: 1000 } },
    turnToken: 't-stale',
  }).code, 'MISSION_LEAD_STALE_TURN')
  assert.equal(checkLeadTurnOwnership({
    plan: { ownerSessionId: 's1' },
    callerSessionId: 's2',
  }).code, 'MISSION_LEAD_SESSION_MISMATCH')
  assert.equal(checkLeadTurnOwnership({
    plan: { revision: 5 },
    expectedRevision: 4,
  }).code, 'MISSION_PLAN_STALE_REVISION')

  const budgetDrift = checkGoalLoopDrift({
    plan: { phase: 'executing', blockedReason: { code: 'validation-budget-exhausted' } },
  })
  assert.equal(budgetDrift.allowed, false)
  assert.equal(budgetDrift.blockGoal, true)
  assert.equal(budgetDrift.code, 'MISSION_GOAL_BUDGET_BLOCKED')
  assert.equal(checkGoalResumeGuard({ plan: { phase: 'completed' }, action: 'resume' }).code, 'MISSION_GOAL_TERMINAL_PHASE')
  assert.equal(checkGoalLoopDrift({ plan: { phase: 'executing', goalId: 'g1' }, goal: { id: 'g2' } }).code, 'MISSION_GOAL_MISMATCH')
  assert.equal(checkGoalLoopDrift({ plan: { phase: 'executing', goalId: 'g1' }, goal: { id: 'g1' }, round: 3, maxRounds: 3 }).code, 'MISSION_GOAL_LOOP_DRIFT')
  assert.equal(checkGoalLoopDrift({ plan: { phase: 'executing', goalId: 'g1' }, goal: { id: 'g1' }, round: 2, maxRounds: 5, previousRound: 1 }).allowed, true)
})

test('ADR-0014 contract.js combineKindAssertionResults, evaluatePlanQuality sizing/verifier checks, and appendFixTasks superseded cap exclusion', async () => {
  const {
    appendFixTasks,
    combineKindAssertionResults,
    countActiveTasks,
    evaluatePlanQuality,
  } = await import('../contract.js')
  const { readFileSync } = await import('node:fs')

  // Option-B seam invariant: curator.js imports no orchestration modules
  const curatorSource = readFileSync(new URL('../curator.js', import.meta.url), 'utf8')
  assert.equal(/from\s+['"]\.\/(?:guard|controller|validation|plan-review)['"]/u.test(curatorSource), false)

  // 1. combineKindAssertionResults matrix (REG-001 deadlock convergence fix)
  const record = {
    scrutiny: {
      headSha: 'abc',
      planHash: 'h1',
      assertionResults: [
        { id: 'A1', status: 'blocked', evidence: 'cannot execute browser' },
        { id: 'A2', status: 'pass', evidence: 'code clean' },
        { id: 'A3', status: 'fail', evidence: 'missing guard' },
        { id: 'A4', status: 'weird_status', evidence: 'legacy' },
      ],
    },
    user_testing: {
      headSha: 'abc',
      planHash: 'h1',
      assertionResults: [
        { id: 'A1', status: 'pass', evidence: 'e2e passed' },
        { id: 'A2', status: 'blocked', evidence: 'server down' },
        { id: 'A3', status: 'pass', evidence: 'happy path ok' },
      ],
    },
  }
  const combined = combineKindAssertionResults(record, ['scrutiny', 'user_testing'], 'abc', 'h1', record.user_testing)
  const byId = Object.fromEntries(combined.map(item => [item.id, item.status]))
  assert.deepEqual(byId, { A1: 'pass', A2: 'blocked', A3: 'fail', A4: 'blocked' })

  // 2. evaluatePlanQuality preserves lightweight fast-path & enforces sizing + verifier warnings
  assert.deepEqual(
    evaluatePlanQuality({ tasks: [{ id: 'T1', mode: 'worktree', writeScopes: ['a.js'] }], deepPlanning: false }),
    { ok: true, issues: [], researchNudge: false },
  )

  const megaTasks = Array.from({ length: 8 }, (_, idx) => ({
    id: `T${idx + 1}`,
    mode: 'worktree',
    milestoneId: idx < 7 ? 'M1' : 'M2',
    writeScopes: idx === 0
      ? ['f1.js', 'f2.js', 'f3.js', 'f4.js', 'f5.js']
      : [`m${idx + 1}.js`],
    description: 'Detailed task description exceeding one hundred twenty chars so only sizing and verifier rules fail here in this unit test.',
  }))
  const megaQuality = evaluatePlanQuality({
    tasks: megaTasks,
    milestones: [{ id: 'M1' }, { id: 'M2' }],
    validationContract: [{ id: 'OBJ-1', milestoneId: 'M1', verifier: 'scrutiny', verifyHint: 'npm test', required: true }],
    designOptions: [{ title: 'A', summary: 'a', chosen: true }, { title: 'B', summary: 'b' }],
    risks: [{ risk: 'r', mitigation: 'm' }],
    deepPlanning: true,
    planningStats: { researchRuns: 1 },
    clarifications: { status: 'locked_spec' },
  })
  assert.equal(megaQuality.ok, false)
  assert.ok(megaQuality.issues.some(i => /Mega-milestone "M1"/.test(i)))
  assert.ok(megaQuality.warnings.some(w => /5 > 4 write_scopes/.test(w)))
  assert.ok(megaQuality.warnings.some(w => /verifier="scrutiny".*user_testing/i.test(w)))

  // Multi-milestone >7 assertions check
  const multiAssQuality = evaluatePlanQuality({
    tasks: [
      { id: 'T1', mode: 'worktree', milestoneId: 'M1', writeScopes: ['a.js'], description: 'D'.repeat(130) },
      { id: 'T2', mode: 'worktree', milestoneId: 'M2', writeScopes: ['b.js'], description: 'D'.repeat(130) },
    ],
    milestones: [{ id: 'M1' }, { id: 'M2' }],
    validationContract: Array.from({ length: 8 }, (_, i) => ({
      id: `OBJ-${i + 1}`,
      milestoneId: 'M1',
      verifier: 'user_testing',
      verifyHint: 'node --test',
    })),
    designOptions: [{ title: 'A', summary: 'a', chosen: true }, { title: 'B', summary: 'b' }],
    risks: [{ risk: 'r', mitigation: 'm' }],
    deepPlanning: true,
    planningStats: { researchRuns: 1 },
  })
  assert.equal(multiAssQuality.ok, false)
  assert.ok(multiAssQuality.issues.some(i => /8 assertions/.test(i)))

  // 3. appendFixTasks excludes superseded tasks from maxTotalTasks without mutating Shared Tasks enums or deleting blockedBy targets
  const planWithSuperseded = {
    objective: 'Fix cap exclusion',
    milestones: [{ id: 'M1', title: 'M1', order: 0, status: 'active' }],
    validationContract: [{ id: 'OBJ-1', milestoneId: 'M1', description: 'Check', verifier: 'scrutiny', required: true }],
    milestoneValidations: { M1: { status: 'pending', assertionResults: [{ id: 'OBJ-1', status: 'fail', evidence: 'broken' }] } },
    tasks: [
      ...Array.from({ length: 29 }, (_, idx) => ({
        id: `T${idx + 1}`,
        subject: `Task ${idx + 1}`,
        description: `Desc ${idx + 1}`,
        mode: 'worktree',
        status: idx === 0 ? 'failed' : 'completed',
        writeScopes: [`src/t${idx + 1}.js`],
        blockedBy: idx === 1 ? ['T_OLD_1'] : [],
        milestoneId: 'M1',
      })),
      {
        id: 'T_OLD_1',
        subject: 'Superseded 1',
        description: 'Old failed task still referenced by blockedBy',
        mode: 'worktree',
        status: 'failed',
        supersededBy: 'F0',
        writeScopes: ['src/fix-target.js'],
        blockedBy: [],
        milestoneId: 'M1',
      },
      {
        id: 'T_OLD_2',
        subject: 'Superseded 2',
        description: 'Old integrated superseded task',
        mode: 'worktree',
        status: 'completed',
        integrationStatus: 'superseded',
        writeScopes: ['src/other-old.js'],
        blockedBy: [],
        milestoneId: 'M1',
      },
    ],
  }
  assert.equal(planWithSuperseded.tasks.length, 31)
  assert.equal(countActiveTasks(planWithSuperseded.tasks), 29)
  const addedFixes = appendFixTasks(planWithSuperseded, [
    {
      id: 'FIX-1',
      subject: 'Fix T1 & supersede',
      description: 'Replace old failed work cleanly',
      mode: 'worktree',
      milestone_id: 'M1',
      assertion_ids: ['OBJ-1'],
      supersedes_task_ids: ['T1'],
      write_scopes: ['src/t1.js'],
    },
    {
      id: 'FIX-2',
      subject: 'Additional fix',
      description: 'Second fix within 32 active cap',
      mode: 'worktree',
      milestone_id: 'M1',
      assertion_ids: ['OBJ-1'],
      write_scopes: ['src/fix-extra.js'],
    },
    {
      id: 'FIX-3',
      subject: 'Third fix',
      description: 'Uses excluded T_OLD_1/T_OLD_2 + superseded T1 headroom cleanly',
      mode: 'worktree',
      milestone_id: 'M1',
      assertion_ids: ['OBJ-1'],
      write_scopes: ['src/fix-third.js'],
    },
  ])
  assert.equal(addedFixes.length, 3)
  assert.equal(planWithSuperseded.tasks.find(t => t.id === 'T_OLD_1')?.status, 'failed')
  assert.equal(planWithSuperseded.tasks.find(t => t.id === 'T1')?.supersededBy, 'FIX-1')
  assert.ok(planWithSuperseded.tasks.some(t => t.id === 'T_OLD_1'))
})

test('ADR-0014 state.js additive round-trip & 0.6.0 fallback preserves salvageable, hostGate, findings, blockerLedger, lastAdvisory, and settings safely', async () => {
  const { hydratePlan, migrateSnapshot, serializePlan, validateSnapshotTasks } = await import('../state.js')

  const plan = {
    id: 'm-adr0014',
    objective: 'Round trip ADR-0014 fields',
    phase: 'validating',
    approved: true,
    deepPlanning: true,
    planningState: 'advising',
    workerSoftWrapUpLeadMs: 180_000,
    gateCommands: ['npm test'],
    advisorMode: 'advisory',
    advisorLenses: ['Security', 'architecture'],
    approvedRoutingSnapshot: {
      lead: { provider: 'p', model: 'm-lead' },
      validator: { provider: 'p', model: 'm-val' },
      workerPool: [],
      workerSoftWrapUpLeadMs: 180_000,
      gateCommands: [{ command: 'npm test', timeoutMs: 60_000, required: true }],
      advisorMode: 'advisory',
      advisorLenses: ['security'],
    },
    planningStats: {
      researchRuns: 1,
      advisoryRuns: 2,
      advisoryLoopsUsed: 1,
      advisoryElapsedMs: 15_000,
      lastAdvisory: {
        ok: true,
        verdict: 'APPROVE_WITH_NOTES',
        summary: 'Looks good with targeted security note',
        lensesApplied: ['security', 'technical', 'unknown_ignored'],
        stance: 'approve_with_notes',
        confidence: 0.88,
        strengths: ['Clean modular boundary'],
        gaps: ['Check edge timeout'],
        gapsToAdd: ['Test concurrent lock'],
        adjustmentsAndTradeoffs: [{ title: 'Scope split', tradeoff: '2 tasks vs 1', recommendation: 'keep 2' }],
        risks: [{ risk: 'Flaky mock', mitigation: 'pin clock' }],
        recommendations: ['Pin clock in unit test'],
        challengeQuestions: ['Any Windows paths?'],
        recommendedResources: ['guard.js'],
      },
    },
    advisory: {
      ok: true,
      verdict: 'APPROVE_WITH_NOTES',
      summary: 'Top-level advisory snapshot',
      lensesApplied: ['delivery'],
    },
    pendingReview: {
      candidatePlanHash: 'a'.repeat(64),
      status: 'advisor_ready',
      proposal: { title: 'P', summary: 'S' },
      advisory: {
        verdict: 'APPROVE',
        summary: 'Advisory ready',
        lensesApplied: ['architecture'],
        stance: 'approve',
        confidence: 0.92,
      },
      advisorBypassedByLoopCap: true,
    },
    lastValidation: {
      verdict: 'FAIL',
      hostGate: {
        status: 'fail',
        passed: false,
        source: 'configured',
        ranAt: 1000,
        durationMs: 250,
        headSha: 'abc123',
        runId: 'gate-1',
        commands: [{ command: 'npm test', ok: false, exitCode: 1 }],
        failedCommands: ['npm test'],
        summary: '1 test failed',
      },
      findings: [
        { id: 'F1', assertionId: 'OBJ-1', severity: 'P0_CONTRACT', fileLine: 'guard.js:10', message: 'Missing check' },
      ],
      blockerLedger: {
        round: 2,
        entries: [{ id: 'B1', assertionId: 'OBJ-1', severity: 'P0_CONTRACT', status: 'persistent', firstSeenRound: 1, lastSeenRound: 2, fingerprint: 'missing-check', message: 'Still failing' }],
        counts: { open: 1, resolved: 0, persistent: 1, newly_introduced: 0 },
        scopeDriftWarning: true,
        scopeDriftReasons: ['Modified unplanned file'],
      },
      scopeDriftWarning: false,
      scopeDriftReasons: [],
    },
    blockerLedger: [{ id: 'B1', assertionId: 'OBJ-1', status: 'open', message: 'Persisted top-level ledger' }],
    tasks: [
      {
        id: 'T1',
        subject: 'Worktree task',
        description: 'Desc',
        status: 'in_progress',
        mode: 'worktree',
        blockedBy: [],
        worktree: '/tmp/wt-1',
        branch: 'mission/t1',
        salvageable: {
          salvageable: true,
          clean: true,
          dirtyCount: 0,
          inScope: true,
          violatingPaths: [],
          commits: ['abc111'],
          headSha: 'abc111',
          baseHead: 'base000',
          changedFiles: ['guard.js'],
        },
      },
    ],
  }

  const snap = serializePlan(plan, { now: () => 5000 })
  assert.equal(snap.workerSoftWrapUpLeadMs, 180_000)
  assert.deepEqual(snap.gateCommands, ['npm test'])
  assert.equal(snap.tasks[0].salvageable.salvageable, true)
  assert.equal(snap.tasks[0].salvageable.hasCommits, true)
  assert.equal(snap.tasks[0].salvageable.inScope, true)
  assert.deepEqual(snap.tasks[0].salvageable.changedFiles, ['guard.js'])
  assert.equal(snap.lastValidation.hostGate.status, 'fail')
  assert.equal(snap.lastValidation.hostGate.runId, 'gate-1')
  assert.equal(snap.lastValidation.findings[0].fileLine, 'guard.js:10')
  assert.equal(snap.lastValidation.blockerLedger.entries[0].fingerprint, 'missing-check')
  assert.equal(snap.lastValidation.blockerLedger.counts.persistent, 1)
  assert.equal(snap.lastValidation.blockerLedger.scopeDriftWarning, true)
  assert.equal(snap.lastValidation.scopeDriftWarning, false)
  assert.deepEqual(snap.planningStats.lastAdvisory.lensesApplied, ['security', 'technical'])
  assert.deepEqual(snap.planningStats.lastAdvisory.strengths, ['Clean modular boundary'])
  assert.deepEqual(snap.planningStats.lastCritic.lensesApplied, ['security', 'technical'])
  assert.equal(snap.advisory.lensesApplied[0], 'delivery')
  assert.equal(snap.pendingReview.advisory.stance, 'approve')
  assert.equal(snap.pendingReview.advisoryCritic.stance, 'approve')

  const hydrated = hydratePlan(snap, { now: () => 6000 })
  assert.equal(hydrated.workerSoftWrapUpLeadMs, 180_000)
  assert.deepEqual(hydrated.advisorLenses, ['security', 'architecture'])
  assert.equal(hydrated.tasks[0].salvageable.headSha, 'abc111')
  assert.equal(hydrated.lastValidation.hostGate.failedCommands[0], 'npm test')
  assert.equal(hydrated.advisory.verdict, 'APPROVE_WITH_NOTES')
  assert.equal(hydrated.blockerLedger[0].id, 'B1')

  // 0.6.0 backward compat: lastCritic / advisoryCritic / legacy snapshot reload + malformed ADR-0014 sanitization
  const legacyV4 = {
    version: 4,
    id: 'legacy-060',
    objective: 'Old mission',
    phase: 'planning',
    planningState: 'critiquing',
    approved: false,
    planningStats: {
      researchRuns: 1,
      criticRuns: 1,
      criticLoopsUsed: 1,
      criticElapsedMs: 4_000,
      lastCritic: { verdict: 'REVISE', summary: 'Old critic feedback', criticalFindings: [{ area: 'scope', message: 'Too broad' }] },
    },
    pendingReview: {
      candidatePlanHash: 'b'.repeat(64),
      status: 'critic_ready',
      proposal: { title: 'Old', summary: 'Summary' },
      advisoryCritic: { verdict: 'APPROVE', summary: 'Old advisory critic' },
    },
    lastValidation: {
      verdict: 'PASS',
      hostGate: 'corrupt',
      findings: 'not-array',
      blockerLedger: 42,
    },
    workerSoftWrapUpLeadMs: 999_999_999,
    gateCommands: 'bad',
    tasks: [
      {
        id: 'T1',
        subject: 'RO',
        description: 'Readonly task',
        status: 'pending',
        mode: 'readonly',
        blockedBy: [],
        salvageable: 'malformed',
      },
    ],
  }
  const migratedLegacy = migrateSnapshot(legacyV4, { now: () => 7000 })
  assert.equal(migratedLegacy.planningStats.lastAdvisory.verdict, 'REVISE')
  assert.equal(migratedLegacy.planningStats.lastCritic.summary, 'Old critic feedback')
  assert.equal(migratedLegacy.pendingReview.advisory.verdict, 'APPROVE')
  assert.equal(migratedLegacy.workerSoftWrapUpLeadMs, 600_000)
  assert.equal(migratedLegacy.gateCommands, undefined)
  assert.equal('hostGate' in migratedLegacy.lastValidation, false)
  assert.equal('findings' in migratedLegacy.lastValidation, false)
  assert.equal('blockerLedger' in migratedLegacy.lastValidation, false)
  assert.equal('salvageable' in migratedLegacy.tasks[0], false)

  // validateSnapshotTasks preserves valid salvageable independently
  const checkedTasks = validateSnapshotTasks([{
    id: 'T2',
    subject: 'WT',
    description: 'Worktree',
    status: 'pending',
    mode: 'worktree',
    blockedBy: [],
    salvageable: { commits: 2, clean: true },
  }])
  assert.equal(checkedTasks[0].salvageable.hasCommits, true)
  assert.equal(checkedTasks[0].salvageable.clean, true)
})
