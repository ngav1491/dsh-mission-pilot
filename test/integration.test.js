import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createController, computePlanHash } from '../index.js'
import {
  checkTaskScopeDiff,
  findWriteScopeOverlaps,
  normalizeScopePath,
  scopesOverlap,
} from '../integration.js'
import {
  cleanupMissionWorktrees,
  ensureTaskWorktree,
  summarizeWorktreeState,
} from '../worktree.js'

const leadRoute = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }
const workerRoute = { provider: 'dsh-opencode-go', model: 'hy4-flash', reasoningEffort: 'high' }
const validatorRoute = { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' }

function makeGitRepo({ extraFiles = {} } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'mission-integration-'))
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
  for (const [relativePath, content] of Object.entries(extraFiles)) {
    mkdirSync(join(main, relativePath, '..'), { recursive: true })
    writeFileSync(join(main, relativePath), content)
    git(main, 'add', relativePath)
  }
  git(main, 'commit', '-qm', 'init')
  return { base: realpathSync(base), main: realpathSync(main), stateDir: realpathSync(stateDir), git }
}

async function setupController({ repoDir, stateDir, config, userQuestions }) {
  const agent = {
    id: 'session-int-1',
    session: {
      id: 'session-int-1',
      requestHeader: () => ({ config: leadRoute }),
    },
    model: { current: () => leadRoute, select: () => {} },
    followup: () => {},
  }
  const dispatchedSpecs = []
  const pendingActivations = new Map()
  const liveAgents = new Map([[agent.id, agent]])
  const questions = []

  const serviceMap = {
    agents: { get: id => liveAgents.get(id) },
    subagents: {
      rootOf: target => (target === agent ? agent : undefined),
      listDescendants: async () => [],
    },
    workingDirectory: { get: () => repoDir },
    llm: {
      resolveCallConfig: async route => ({ ...route }),
      listModels: async provider => [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'hy4-flash', name: 'HY4 Flash' },
        { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
      ].filter(() => provider),
    },
    userQuestions: userQuestions ?? {
      ask: async payload => {
        questions.push(payload)
        const error = new Error('cancelled')
        error.code = 'ASK_CANCELLED'
        throw error
      },
    },
  }

  const controllerCtx = {
    get: name => serviceMap[name],
    logger: { warn: () => {} },
    effect: () => () => {},
  }

  const dispatch = async (_ctx, _inv, spec) => {
    dispatchedSpecs.push(spec)
    let resolveFn, rejectFn
    const result = new Promise((resolve, reject) => {
      resolveFn = resolve
      rejectFn = reject
    })
    pendingActivations.set(spec.name, { spec, resolve: resolveFn, reject: rejectFn })
    return { name: spec.name, childId: `child-${dispatchedSpecs.length}`, result, dispose: async () => {} }
  }

  const control = createController(controllerCtx, { maxPlanCriticRounds: 0, ...config }, { dispatch, stateDir, wakeBatchMs: 0 })
  control.markGuardInstalled()

  await control.handler({
    agent,
    rawInput: 'Integration mission',
    attachments: [],
    signal: new AbortController().signal,
    commandId: 'mission-start',
  })
  const plan = control.getPlan(agent)
  assert.ok(plan, 'mission plan created')

  return { agent, control, plan, dispatchedSpecs, pendingActivations, questions, agentId: agent.id }
}

function installTasks(plan, tasks) {
  plan.tasks = tasks.map(task => ({
    id: task.id,
    subject: task.subject ?? `Task ${task.id}`,
    description: task.description ?? 'Do the work.',
    mode: task.mode ?? 'worktree',
    writeScopes: Array.isArray(task.writeScopes) ? [...task.writeScopes] : [],
    blockedBy: Array.isArray(task.blockedBy) ? [...task.blockedBy] : [],
    teamTaskId: null,
    status: 'pending',
    workerName: null,
    worktree: null,
    branch: null,
    attempts: 0,
    lastSummary: null,
    gitSummary: null,
  }))
  plan.approved = true
  plan.phase = 'executing'
  plan.planHash = computePlanHash(plan)
}

async function settleJobs(plan, resolveFn) {
  const jobs = [...plan.jobs]
  const pending = jobs.map(job => job.settled).filter(Boolean)
  resolveFn(jobs)
  await Promise.all(pending)
}

function commitAll(cwd, git, message = 'worker change') {
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-qm', message)
}

const baseConfig = {
  lead: leadRoute,
  worker: workerRoute,
  validator: validatorRoute,
  validatorMode: 'single',
  maxWorkers: 4,
}

test('P0-7 scope helpers normalize paths, detect overlaps, and enforce renames/deletes/copies', async () => {
  assert.equal(normalizeScopePath('./src/'), 'src')
  assert.equal(normalizeScopePath('.'), '')
  assert.equal(normalizeScopePath('*'), '')
  assert.equal(normalizeScopePath('/abs'), null)
  assert.equal(normalizeScopePath('../escape'), null)
  assert.equal(scopesOverlap('src', 'src/auth.js'), true)
  assert.equal(scopesOverlap('src/a', 'src/b'), false)
  assert.equal(scopesOverlap('.', 'anything'), true)

  const concurrent = findWriteScopeOverlaps([
    { id: 'a', mode: 'worktree', writeScopes: ['src'], blockedBy: [] },
    { id: 'b', mode: 'worktree', writeScopes: ['src/auth.js'], blockedBy: [] },
  ])
  assert.equal(concurrent.length, 1)
  assert.deepEqual(concurrent[0].taskIds, ['a', 'b'])

  const serialized = findWriteScopeOverlaps([
    { id: 'a', mode: 'worktree', writeScopes: ['src'], blockedBy: [] },
    { id: 'b', mode: 'worktree', writeScopes: ['src/auth.js'], blockedBy: ['a'] },
  ])
  assert.deepEqual(serialized, [])

  const missingScopes = findWriteScopeOverlaps([
    { id: 'a', mode: 'worktree', writeScopes: [], blockedBy: [] },
    { id: 'b', mode: 'worktree', writeScopes: ['src/auth.js'], blockedBy: [] },
  ])
  assert.deepEqual(missingScopes, [])

  const { base, main, git } = makeGitRepo({ extraFiles: { 'docs/keep.txt': 'keep\n', 'legacy/old.txt': 'old\n' } })
  try {
    const wt = await ensureTaskWorktree(main, { worktreeRoot: join(base, 'wts'), missionId: 'scope', taskId: 't1' })
    writeFileSync(join(wt.cwd, 'src-file.js'), 'ok\n')
    writeFileSync(join(wt.cwd, 'README.md'), '# changed\n')
    rmSync(join(wt.cwd, 'docs/keep.txt'))
    git(wt.cwd, 'mv', 'legacy/old.txt', 'legacy/new.txt')
    commitAll(wt.cwd, git)
    const head = git(wt.cwd, 'rev-parse', 'HEAD').trim()
    const check = await checkTaskScopeDiff(wt.cwd, wt.baseHead, head, ['src-file.js'])
    assert.equal(check.enforced, true)
    assert.equal(check.ok, false)
    assert.ok(check.violatingPaths.includes('README.md'))
    assert.ok(check.violatingPaths.includes('docs/keep.txt'))
    assert.ok(check.violatingPaths.includes('legacy/old.txt'))
    assert.ok(check.violatingPaths.includes('legacy/new.txt'))
    assert.equal(check.violatingPaths.includes('src-file.js'), false)

    const inside = await checkTaskScopeDiff(wt.cwd, wt.baseHead, head, ['README.md', 'docs', 'legacy', 'src-file.js'])
    assert.equal(inside.ok, true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0-1 independent tasks integrate into the mission worktree, Validator sees it, and a later HEAD change invalidates PASS', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  const h = await setupController({ repoDir: main, stateDir, config: baseConfig })
  try {
    installTasks(h.plan, [
      { id: 'a', writeScopes: ['a.txt'] },
      { id: 'b', writeScopes: ['b.txt'] },
    ])
    const leadHead = git(main, 'rev-parse', 'HEAD').trim()

    const dispatched = await h.control.dispatchTasks(h.agent, {})
    assert.equal(dispatched.started.length, 2)
    for (const started of dispatched.started) {
      const file = started.task_id === 'a' ? 'a.txt' : 'b.txt'
      writeFileSync(join(started.cwd, file), `${started.task_id}\n`)
      commitAll(started.cwd, git, `${started.task_id} change`)
    }
    await settleJobs(h.plan, jobs => {
      for (const job of jobs) h.pendingActivations.get(job.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
    })

    // Lead checkout is untouched by Worker commits.
    assert.equal(git(main, 'rev-parse', 'HEAD').trim(), leadHead)
    assert.equal(git(main, 'status', '--porcelain').trim(), '')

    const integration = await h.control.integrateTasks(h.agent, {})
    assert.equal(integration.integrated.length, 2)
    assert.equal(integration.conflicts.length, 0)
    assert.ok(h.plan.integration?.worktreePath)
    assert.equal(h.plan.integration.headSha, h.plan.integration.integratedTasks.b.integratedHead)
    assert.notEqual(h.plan.integration.headSha, leadHead)
    assert.equal(git(main, 'rev-parse', 'HEAD').trim(), leadHead)
    assert.equal(git(main, 'status', '--porcelain').trim(), '')
    // Integration worktree really contains both merged files.
    assert.ok(existsSync(join(h.plan.integration.worktreePath, 'a.txt')))
    assert.ok(existsSync(join(h.plan.integration.worktreePath, 'b.txt')))

    const validation = await h.control.runValidator(h.agent, { candidateReport: 'integrated tree' }, new AbortController().signal)
    assert.equal(validation.cwd, h.plan.integration.worktreePath)
    assert.equal(h.dispatchedSpecs.at(-1).cwd, h.plan.integration.worktreePath)
    assert.match(h.dispatchedSpecs.at(-1).prompt, /MISSION INTEGRATION WORKTREE/)
    await settleJobs(h.plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'PASS' }],
        structured: { verdict: 'PASS', summary: 'Integrated code verified.', blockers: [], notes: [] },
      })
    })
    assert.equal(h.plan.validatedHeadSha, h.plan.integration.headSha)
    assert.equal(h.plan.validatedPlanHash, h.plan.planHash)

    // Advancing the integrated tree after PASS must invalidate the ordinary seal.
    writeFileSync(join(h.plan.integration.worktreePath, 'late.txt'), 'late\n')
    commitAll(h.plan.integration.worktreePath, git, 'late integration commit')
    await assert.rejects(
      h.control.completeMission(h.agent, { summary: 'seal now' }),
      /HEAD|thay đổi|PASS/i,
    )
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0-1 dependent task branches from the integrated prerequisite commit and reads its file', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  const h = await setupController({ repoDir: main, stateDir, config: baseConfig })
  try {
    installTasks(h.plan, [
      { id: 'a', writeScopes: ['shared.txt'] },
      { id: 'b', writeScopes: ['b.txt'], blockedBy: ['a'] },
    ])
    const first = await h.control.dispatchTasks(h.agent, { taskIds: ['a'] })
    writeFileSync(join(first.started[0].cwd, 'shared.txt'), 'from A\n')
    commitAll(first.started[0].cwd, git, 'A adds shared')
    await settleJobs(h.plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'A done' }] })
    })

    // Dispatching B auto-integrates A first, then bases B on the integrated HEAD.
    const second = await h.control.dispatchTasks(h.agent, { taskIds: ['b'] })
    assert.equal(second.started.length, 1)
    assert.equal(h.plan.tasks.find(task => task.id === 'a').integrationStatus, 'integrated')
    assert.ok(h.plan.integration?.headSha)
    assert.equal(h.plan.integration.baseHead, git(main, 'rev-parse', 'HEAD').trim())
    assert.equal(existsSync(join(second.started[0].cwd, 'shared.txt')), true)
    assert.match(git(second.started[0].cwd, 'log', '--oneline'), /A adds shared/)

    writeFileSync(join(second.started[0].cwd, 'b.txt'), 'from B\n')
    commitAll(second.started[0].cwd, git, 'B adds b')
    await settleJobs(h.plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'B done' }] })
    })

    const integration = await h.control.integrateTasks(h.agent, {})
    assert.equal(integration.conflicts.length, 0)
    assert.ok(integration.integrated.length + integration.already_integrated.length >= 1)
    assert.ok(existsSync(join(h.plan.integration.worktreePath, 'shared.txt')))
    assert.ok(existsSync(join(h.plan.integration.worktreePath, 'b.txt')))
    assert.equal(git(main, 'status', '--porcelain').trim(), '')
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0-1 conflicting merges abort cleanly, preserve the Worker branch, and block dependents', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  const h = await setupController({ repoDir: main, stateDir, config: baseConfig })
  try {
    installTasks(h.plan, [
      { id: 'a' },
      { id: 'b' },
    ])
    const leadHead = git(main, 'rev-parse', 'HEAD').trim()
    const dispatched = await h.control.dispatchTasks(h.agent, {})
    const byTask = new Map(dispatched.started.map(item => [item.task_id, item]))
    writeFileSync(join(byTask.get('a').cwd, 'README.md'), '# from A\n')
    commitAll(byTask.get('a').cwd, git, 'A edits README')
    writeFileSync(join(byTask.get('b').cwd, 'README.md'), '# from B\n')
    commitAll(byTask.get('b').cwd, git, 'B edits README')
    await settleJobs(h.plan, jobs => {
      for (const job of jobs) h.pendingActivations.get(job.name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
    })

    const resolved = await h.control.integrateTasks(h.agent, {})
    assert.equal(resolved.integrated.length, 1)
    assert.equal(resolved.conflicts.length, 1)
    assert.equal(resolved.conflicts[0].taskId, 'b')
    assert.deepEqual(resolved.conflicts[0].files, ['README.md'])
    assert.equal(h.plan.integration.headSha, h.plan.integration.integratedTasks.a.integratedHead)
    assert.equal(git(main, 'rev-parse', 'HEAD').trim(), leadHead)
    assert.equal(git(main, 'status', '--porcelain').trim(), '')
    // Worker branch + worktree are preserved for manual conflict resolution.
    assert.equal(existsSync(byTask.get('b').cwd), true)
    git(main, 'show-ref', '--verify', '--quiet', `refs/heads/${h.plan.tasks[1].branch}`)
    assert.deepEqual(h.plan.tasks[1].conflictFiles, ['README.md'])
    assert.ok(h.plan.integration.conflicts.b)

    // Dependent task now refuses to start with an actionable conflict message.
    h.plan.tasks.push({
      id: 'c',
      subject: 'Dependent on B',
      description: 'Must wait for B.',
      mode: 'worktree',
      writeScopes: ['c.txt'],
      blockedBy: ['b'],
      teamTaskId: null,
      status: 'pending',
      workerName: null,
      worktree: null,
      branch: null,
      attempts: 0,
      lastSummary: null,
      gitSummary: null,
    })
    await assert.rejects(
      h.control.dispatchTasks(h.agent, { taskIds: ['c'] }),
      /CONFLICT|conflict/i,
    )
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0-7 plan-time overlap is rejected for concurrent scopes and allowed when serialized', async () => {
  const { base, main, stateDir } = makeGitRepo()
  const h = await setupController({ repoDir: main, stateDir, config: baseConfig })
  try {
    const overlapping = {
      title: 'Overlap',
      summary: 'Two concurrent writers',
      assertions: [
        { id: 'A1', description: 'src and src/auth.js changes integrate cleanly', verify_hint: 'check files' },
      ],
      risks: [
        { risk: 'Concurrent edits in src/', mitigation: 'Serialize dependent worktrees via blocked_by' },
      ],
      tasks: [
        {
          id: 'a',
          subject: 'A',
          description: 'Files: src/index.js. Implement base module export contract and verify imports pass cleanly without side effects.',
          mode: 'worktree',
          write_scopes: ['src'],
        },
        {
          id: 'b',
          subject: 'B',
          description: 'Files: src/auth.js. Implement auth helper adhering to src/index.js contract and verify unit behavior cleanly.',
          mode: 'worktree',
          write_scopes: ['src/auth.js'],
        },
      ],
    }
    await assert.rejects(h.control.proposePlan(h.agent, overlapping), /write_scopes|chồng lấn/i)

    const serialized = {
      ...overlapping,
      tasks: [
        overlapping.tasks[0],
        { ...overlapping.tasks[1], blocked_by: ['a'] },
      ],
    }
    const answer = await h.control.proposePlan(h.agent, serialized)
    assert.equal(answer.status, 'revise_requested')
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0-7 edits, deletes, and renames outside write_scopes become out_of_scope and are held out of integration', async () => {
  const { base, main, stateDir, git } = makeGitRepo({
    extraFiles: { 'docs/keep.txt': 'keep\n', 'legacy/old.txt': 'old\n' },
  })
  const h = await setupController({ repoDir: main, stateDir, config: baseConfig })
  try {
    installTasks(h.plan, [
      { id: 'a', writeScopes: ['src'] },
      { id: 'b', writeScopes: ['b.txt'], blockedBy: ['a'] },
    ])
    const dispatched = await h.control.dispatchTasks(h.agent, { taskIds: ['a'] })
    const cwd = dispatched.started[0].cwd
    mkdirSync(join(cwd, 'src'), { recursive: true })
    writeFileSync(join(cwd, 'src/ok.js'), 'ok\n')
    writeFileSync(join(cwd, 'README.md'), '# out of scope edit\n')
    rmSync(join(cwd, 'docs/keep.txt'))
    git(cwd, 'mv', 'legacy/old.txt', 'legacy/new.txt')
    commitAll(cwd, git, 'change outside scope')
    await settleJobs(h.plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
    })

    const task = h.plan.tasks.find(candidate => candidate.id === 'a')
    assert.equal(task.integrationStatus, 'out_of_scope')
    assert.ok(task.scopeViolation.violatingPaths.includes('README.md'))
    assert.ok(task.scopeViolation.violatingPaths.includes('docs/keep.txt'))
    assert.ok(task.scopeViolation.violatingPaths.includes('legacy/old.txt'))
    assert.ok(task.scopeViolation.violatingPaths.includes('legacy/new.txt'))
    assert.equal(task.scopeViolation.violatingPaths.includes('src/ok.js'), false)

    const resolved = await h.control.integrateTasks(h.agent, {})
    assert.equal(resolved.integrated.length, 0)
    assert.equal(resolved.out_of_scope.length, 1)
    assert.equal(resolved.out_of_scope[0].taskId, 'a')
    assert.deepEqual(resolved.out_of_scope[0].violatingPaths.sort(), ['README.md', 'docs/keep.txt', 'legacy/new.txt', 'legacy/old.txt'])
    assert.equal(git(main, 'status', '--porcelain').trim(), '')
    assert.equal(existsSync(join(main, 'src/ok.js')), false)

    await assert.rejects(
      h.control.dispatchTasks(h.agent, { taskIds: ['b'] }),
      /write_scopes|out_of_scope|vi phạm/i,
    )
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('P0-6 disposable ignored caches do not block integration/validation/cleanup while unknown ignored files are preserved', async () => {
  const { base, main, stateDir, git } = makeGitRepo()
  writeFileSync(join(main, '.gitignore'), 'node_modules/\ncoverage/\nlocal.db\n.env.local\n')
  git(main, 'add', '.gitignore')
  git(main, 'commit', '-qm', 'ignore build and local data')
  const h = await setupController({ repoDir: main, stateDir, config: baseConfig })
  try {
    installTasks(h.plan, [{ id: 'a', writeScopes: ['src'] }])
    const dispatched = await h.control.dispatchTasks(h.agent, { taskIds: ['a'] })
    const cwd = dispatched.started[0].cwd
    mkdirSync(join(cwd, 'src'), { recursive: true })
    mkdirSync(join(cwd, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(cwd, 'coverage'), { recursive: true })
    writeFileSync(join(cwd, 'src/app.js'), 'app\n')
    writeFileSync(join(cwd, 'node_modules/pkg/index.js'), 'module\n')
    writeFileSync(join(cwd, 'coverage/lcov.info'), 'coverage\n')
    commitAll(cwd, git, 'app change')

    const summary = await summarizeWorktreeState(cwd, h.plan.worktrees.a.baseHead)
    assert.equal(summary.dirtyFiles.length, 0)
    assert.ok(summary.disposableIgnored.includes('node_modules/'))
    assert.ok(summary.disposableIgnored.includes('coverage/'))
    assert.deepEqual(summary.unknownIgnored, [])

    await settleJobs(h.plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
    })
    const resolved = await h.control.integrateTasks(h.agent, {})
    assert.equal(resolved.integrated.length, 1)

    // Validation launches on the integration worktree despite disposable ignored caches.
    const validation = await h.control.runValidator(h.agent, { candidateReport: 'cached build' }, new AbortController().signal)
    assert.equal(validation.cwd, h.plan.integration.worktreePath)
    await settleJobs(h.plan, jobs => {
      h.pendingActivations.get(jobs[0].name).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'PASS' }],
        structured: { verdict: 'PASS', summary: 'ok', blockers: [], notes: [] },
      })
    })

    const sealed = await h.control.completeMission(h.agent, { summary: 'done' })
    assert.equal(sealed.status, 'completed')
    assert.equal(sealed.removed_worktrees, 1)
    assert.equal(existsSync(cwd), false)
    assert.equal(existsSync(h.plan.integration.worktreePath), false)
  } finally {
    await h.control.dispose()
  }

  // Unknown ignored local data is preserved by cleanup; disposable caches are removed.
  const wtRoot = join(base, 'cleanup-wts')
  try {
    const disposable = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'ign', taskId: 'cache' })
    mkdirSync(join(disposable.cwd, 'node_modules'), { recursive: true })
    writeFileSync(join(disposable.cwd, 'node_modules/x.js'), 'x\n')
    const unknown = await ensureTaskWorktree(main, { worktreeRoot: wtRoot, missionId: 'ign', taskId: 'local' })
    writeFileSync(join(unknown.cwd, 'local.db'), 'private\n')
    writeFileSync(join(unknown.cwd, '.env.local'), 'SECRET=1\n')

    const cleanup = await cleanupMissionWorktrees(main, {
      cache: disposable,
      local: unknown,
    }, { worktreeRoot: wtRoot })
    assert.equal(cleanup.removed.length, 1)
    assert.equal(existsSync(disposable.cwd), false)
    assert.equal(cleanup.kept.length, 1)
    assert.equal(existsSync(unknown.cwd), true)
    assert.match(cleanup.kept[0].reason, /\.gitignore/)
    assert.match(cleanup.kept[0].reason, /không xác định/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
