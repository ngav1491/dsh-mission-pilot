import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const {
  READONLY_ALLOWED_TOOLS,
  assertReportPathContained,
  checkGoalTool,
  checkMissionLeadTool,
  checkPlanningTool,
  checkReadonlyPathArgs,
  checkReadonlyTool,
  checkUserTestingTool,
  isPathInside,
} = await import('../guard.js')
const { MISSION_POLICY } = await import('../tools.js')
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
