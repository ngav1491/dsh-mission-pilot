import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { importHostModule } = await import('../schema.js')
const { Context } = await importHostModule('@deepseek-ai/cordis')
const { default: ToolsService } = await importHostModule('@deepseek-ai/dsh-tools')
const nativeExecutor = await importHostModule('@deepseek-ai/dsh-tool-executor-native')
const { default: SystemPrompt } = await importHostModule('@deepseek-ai/dsh-system-prompt')

const {
  MISSION_LEAD_TOOLS,
  buildRoleAllowlist,
  classifyToolGroup,
  isWriteOrMutatingTool,
} = await import('../capabilities.js')
const {
  READONLY_ALLOWED_TOOLS,
  checkEscalationCapabilities,
  checkMissionLeadTool,
  checkPlanningTool,
  checkReadonlyTool,
  checkUserTestingTool,
} = await import('../guard.js')
const {
  MISSION_DISPATCH,
  MISSION_EXECUTION_POLICY,
  MISSION_WORKER_ESCALATE,
  WORKER_ESCALATE_REASON_CODES,
  registerMissionTools,
} = await import('../tools.js')
const {
  SCHEMA_VERSION,
  VALID_TASK_STATUSES,
  hydratePlan,
  migrateSnapshot,
  serializePlan,
} = await import('../state.js')
const {
  appendFixTasks,
  defaultValidationMilestoneId,
  findOverlaps,
  isTaskResolved,
  milestoneProgress,
} = await import('../contract.js')
const {
  createMissionArtifacts,
  formatBlockedWorkerReport,
  readWorkerReportExcerpt,
  writeWorkerReport,
} = await import('../artifacts.js')
const { createController } = await import('../controller.js')
const {
  APPROVE_LABEL,
  REVIEW_QUESTION_ID,
  SCOPE_EXPANSION_CONFIRM_LABEL,
  SCOPE_EXPANSION_QUESTION_ID,
} = await import('../plan-review.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }
const validatorRoute = { provider: 'p', model: 'validator-1' }

function makeGitRepo(prefix = 'mission-escalate-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], {
    stdio: 'pipe',
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  git(repoDir, 'init', '-q', '-b', 'main')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
  writeFileSync(join(repoDir, 'src', 'b.js'), 'export const b = 2\n', 'utf8')
  writeFileSync(join(repoDir, 'src', 'extra.js'), 'export const extra = 3\n', 'utf8')
  git(repoDir, 'add', '.')
  git(repoDir, 'commit', '-qm', 'init')
  return { base: realpathSync(base), repoDir: realpathSync(repoDir), stateDir: realpathSync(stateDir), git }
}

// ---------------------------------------------------------------------------
// 1. capabilities.js & Option-B seam (Rule R1, R2, R11)
// ---------------------------------------------------------------------------

test('capabilities.js admits mission_worker_escalate strictly to workers and keeps R11 Option-B seam clean', () => {
  assert.equal(MISSION_LEAD_TOOLS.includes('mission_worker_escalate'), false)
  assert.equal(isWriteOrMutatingTool('mission_worker_escalate'), false)
  assert.equal(classifyToolGroup('mission_worker_escalate'), 'mission-worker')

  const workerReadonly = buildRoleAllowlist('worker_readonly')
  const workerWorktree = buildRoleAllowlist('worker_worktree')
  assert.equal(workerReadonly.includes('mission_worker_escalate'), true)
  assert.equal(workerWorktree.includes('mission_worker_escalate'), true)

  const poisonedPlan = {
    capabilities: { toolGroups: ['core-read'], extraTools: ['mission_worker_escalate'] },
    capabilityGrants: [{ target: 'lead', addedTools: ['mission_worker_escalate'] }],
  }
  for (const forbiddenRole of [
    'lead_planning',
    'lead_executing',
    'validator_scrutiny',
    'validator_user_testing',
    'research_capability_curator',
    'research_codebase_scout',
    'research_web_researcher',
    'planning_critic',
    'unknown_role',
  ]) {
    const allow = buildRoleAllowlist(forbiddenRole, { plan: poisonedPlan })
    assert.equal(
      allow.includes('mission_worker_escalate'),
      false,
      `role "${forbiddenRole}" must NEVER admit mission_worker_escalate`,
    )
  }

  // Rule R11 Option-B static seam check
  const forbidden = /(?:controller|plan-review|worker-runner|validation|worktree|integration|projection|repo-mirror|artifacts)\.js/
  assert.equal(forbidden.test(readFileSync(new URL('../capabilities.js', import.meta.url), 'utf8')), false)
})

// ---------------------------------------------------------------------------
// 2. guard.js: outside READONLY_ALLOWED_TOOLS, extraAllowedTools opt-in, Hard-Denylist
// ---------------------------------------------------------------------------

test('guard.js keeps mission_worker_escalate outside READONLY_ALLOWED_TOOLS and enforces Hard-Denylist', () => {
  assert.equal(READONLY_ALLOWED_TOOLS.has('mission_worker_escalate'), false)

  // Denied by default on readonly children (validators / research / critic)
  const deniedDefault = checkReadonlyTool('mission_worker_escalate', { reason_code: 'needs_scope', summary: 'x'.repeat(20) }, {
    allowedRoots: ['/tmp'],
  })
  assert.equal(deniedDefault?.info?.code, 'MISSION_READONLY_DENIED')

  // Allowed ONLY for worker_readonly via explicit extraAllowedTools
  const allowedWorkerReadonly = checkReadonlyTool('mission_worker_escalate', { reason_code: 'needs_scope', summary: 'x'.repeat(20) }, {
    allowedRoots: ['/tmp'],
    extraAllowedTools: ['mission_worker_escalate'],
  })
  assert.equal(allowedWorkerReadonly, undefined)

  // Denied for User Testing Validator even with integrationWorktree
  const deniedUt = checkUserTestingTool('mission_worker_escalate', {}, {
    allowedRoots: ['/tmp'],
    integrationWorktree: '/tmp',
  })
  assert.equal(deniedUt?.info?.code, 'MISSION_USER_TESTING_DENIED')

  // Denied for Lead in both planning and executing
  assert.equal(checkPlanningTool('mission_worker_escalate', { approved: false, phase: 'planning' })?.info?.code, 'MISSION_PLANNING_DENIED')
  assert.equal(checkMissionLeadTool('mission_worker_escalate', {})?.allowed, false)
  assert.equal(checkMissionLeadTool('mission_worker_escalate', {})?.code, 'MISSION_LEAD_TOOL_DENIED')

  // send_message / subagent / summon_expert remain strictly denied on readonly children
  for (const denied of ['send_message', 'subagent', 'spawn_subagent', 'summon_expert']) {
    assert.equal(
      checkReadonlyTool(denied, {}, { allowedRoots: ['/tmp'], extraAllowedTools: ['mission_worker_escalate'] })?.info?.code,
      'MISSION_READONLY_DENIED',
    )
  }

  // Hard-Denylist check on escalation requested groups/tools
  const okCheck = checkEscalationCapabilities({ requestedToolGroups: ['web', 'mcp:notion'] })
  assert.deepEqual(okCheck, { ok: true, denied: [] })

  const badCheck = checkEscalationCapabilities({
    requestedToolGroups: ['agency', 'undo', 'web', 'summon_expert', 'send_message'],
    requestedTools: ['subagent', 'undo_restore'],
  })
  assert.equal(badCheck.ok, false)
  assert.ok(badCheck.denied.includes('group:agency'))
  assert.ok(badCheck.denied.includes('group:undo'))
  assert.ok(badCheck.denied.includes('summon_expert'))
  assert.ok(badCheck.denied.includes('send_message'))
  assert.ok(badCheck.denied.includes('subagent'))
  assert.ok(badCheck.denied.includes('undo_restore'))
})

// ---------------------------------------------------------------------------
// 3. tools.js: whenMissionWorker, exec.concludeTurn(), Hard-Denylist rejection, mission_dispatch params
// ---------------------------------------------------------------------------

test('tools.js registers mission_worker_escalate for workers only, calls exec.concludeTurn(), rejects Hard-Denylist, and wires dispatch params', async () => {
  assert.deepEqual(WORKER_ESCALATE_REASON_CODES, [
    'needs_scope',
    'needs_capability',
    'missing_dependency',
    'ambiguous_contract',
    'external_blocker',
  ])
  assert.match(MISSION_EXECUTION_POLICY, /task\.status === "blocked"/)
  assert.match(MISSION_EXECUTION_POLICY, /expand_write_scopes/)
  assert.match(MISSION_EXECUTION_POLICY, /mission_grant_capabilities/)

  const root = new Context()
  await Promise.all([
    root.plugin(SystemPrompt, {}),
    root.plugin(ToolsService),
    root.plugin(nativeExecutor),
  ])
  try {
    const leadAgent = { id: 'lead-1', session: { id: 'lead-1' } }
    const workerAgent = { id: 'worker-1', session: { id: 'worker-1' } }
    const validatorAgent = { id: 'val-1', session: { id: 'val-1' } }

    const recordedEscalations = []
    const dispatchCalls = []

    const mockControl = {
      isMissionLead: a => a === leadAgent,
      isMissionWorkerChild: a => a === workerAgent,
      isMissionReadonlyChild: a => a === validatorAgent,
      isCapabilityCuratorChild: () => false,
      shouldAdmitFsInspect: () => false,
      renderPromptContext: () => '',
      renderMissionPolicy: () => MISSION_EXECUTION_POLICY,
      recordChildEscalation: (agent, payload) => {
        recordedEscalations.push({ agent, payload })
        return { ok: true, childId: agent.id, taskId: 't1', escalation: payload }
      },
      dispatchTasks: async (_agent, opts) => {
        dispatchCalls.push(opts)
        return { started: [], failed: [], deferred_task_ids: [], running_count: 0, message: 'ok' }
      },
    }

    const dispose = registerMissionTools(root, mockControl)
    try {
      // Visibility (`when` via real DSH ToolsService.resolve): ONLY Worker sees mission_worker_escalate
      const sig = new AbortController().signal
      const leadResolved = await root.tools.resolve({ agent: leadAgent, signal: sig })
      const validatorResolved = await root.tools.resolve({ agent: validatorAgent, signal: sig })
      const workerResolved = await root.tools.resolve({ agent: workerAgent, signal: sig })
      try {
        assert.equal(leadResolved.view(leadAgent).has(MISSION_WORKER_ESCALATE), false, 'Lead must not see mission_worker_escalate')
        assert.equal(validatorResolved.view(validatorAgent).has(MISSION_WORKER_ESCALATE), false, 'Validator must not see mission_worker_escalate')
        assert.equal(workerResolved.view(workerAgent).has(MISSION_WORKER_ESCALATE), true, 'Worker must see mission_worker_escalate')
      } finally {
        leadResolved.dispose()
        validatorResolved.dispose()
        workerResolved.dispose()
      }
      const escalateTool = root.tools.get(MISSION_WORKER_ESCALATE, workerAgent)
      assert.ok(escalateTool, 'Worker must resolve mission_worker_escalate')

      // Valid escalation records payload and calls exec.concludeTurn()
      let concludeCount = 0
      const res = await escalateTool.execute({
        reason_code: 'needs_scope',
        summary: 'Need to update shared helper src/extra.js to keep types aligned.',
        requested_write_scopes: ['src/extra.js'],
        partial_progress: 'Finished core edits in src/a.js',
      }, {
        agent: workerAgent,
        concludeTurn: () => { concludeCount++ },
      })
      assert.equal(res.ok, true)
      assert.equal(res.status, 'escalated')
      assert.equal(res.reason_code, 'needs_scope')
      assert.equal(res.task_id, 't1')
      assert.equal(concludeCount, 1, 'exec.concludeTurn() must be invoked on successful escalation')
      assert.equal(recordedEscalations.length, 1)
      assert.deepEqual(recordedEscalations[0].payload.requestedWriteScopes, ['src/extra.js'])

      // Hard-Denylist request throws immediately WITHOUT calling recordChildEscalation or concludeTurn
      for (const badGroups of [['agency'], ['undo'], ['summon_expert'], ['subagent']]) {
        let badConclude = 0
        await assert.rejects(
          () => escalateTool.execute({
            reason_code: 'needs_capability',
            summary: 'Trying to escalate for a forbidden hard-denied capability.',
            requested_tool_groups: badGroups,
          }, {
            agent: workerAgent,
            concludeTurn: () => { badConclude++ },
          }),
          /Hard-Denylist/i,
        )
        assert.equal(badConclude, 0, 'failed Hard-Denylist escalation must NOT call concludeTurn()')
      }
      assert.equal(recordedEscalations.length, 1)

      // Non-worker caller (Lead or Validator) rejected even if execute() invoked directly
      let leadConclude = 0
      await assert.rejects(
        () => escalateTool.execute({
          reason_code: 'external_blocker',
          summary: 'Lead should never be allowed to call worker escalate.',
        }, {
          agent: leadAgent,
          concludeTurn: () => { leadConclude++ },
        }),
        /Chỉ Worker subagent/i,
      )
      assert.equal(leadConclude, 0)

      // Invalid summary (<10 chars) and >20 requested_write_scopes rejected
      await assert.rejects(
        () => escalateTool.execute({ reason_code: 'needs_scope', summary: 'too short' }, { agent: workerAgent }),
        /10 đến 2\.000/i,
      )
      await assert.rejects(
        () => escalateTool.execute({
          reason_code: 'needs_scope',
          summary: 'Requesting too many write scopes in one call.',
          requested_write_scopes: Array.from({ length: 21 }, (_, i) => `src/f${i}.js`),
        }, { agent: workerAgent }),
        /tối đa 20/i,
      )

      // mission_dispatch forwards expand_write_scopes & inherit_retry_context
      const dispatchTool = root.tools.get(MISSION_DISPATCH, leadAgent)
      assert.ok(dispatchTool)
      await dispatchTool.execute({
        task_ids: ['t1'],
        expand_write_scopes: ['src/extra.js'],
        inherit_retry_context: false,
      }, { agent: leadAgent, signal: new AbortController().signal })
      assert.equal(dispatchCalls.length, 1)
      assert.deepEqual(dispatchCalls[0].expandWriteScopes, ['src/extra.js'])
      assert.equal(dispatchCalls[0].inheritRetryContext, false)
    } finally {
      dispose()
    }
  } finally {
    await root.fiber.dispose()
  }
})

// ---------------------------------------------------------------------------
// 4. state.js: 'blocked' status, blockInfo, scopeExpansions, reusedWorktree round-trip (v4)
// ---------------------------------------------------------------------------

test('state.js round-trips blocked status, blockInfo, scopeExpansions, and runHistory.reusedWorktree while keeping schema v4 backward-compatible', () => {
  assert.ok(VALID_TASK_STATUSES.includes('blocked'))
  assert.equal(SCHEMA_VERSION, 4)

  const plan = {
    id: 'm-blocked-rt',
    objective: 'Round-trip blocked task state',
    title: 'Blocked RT',
    summary: 'Summary',
    phase: 'executing',
    approved: true,
    paused: false,
    tasks: [
      {
        id: 't1',
        subject: 'Blocked worker task',
        description: 'Needs extra scope',
        status: 'blocked',
        mode: 'worktree',
        blockedBy: [],
        writeScopes: ['src/a.js'],
        blockInfo: {
          reasonCode: 'needs_scope',
          summary: 'Need src/extra.js for shared interface',
          requestedWriteScopes: ['src/extra.js'],
          requestedToolGroups: [],
          requestedSkills: ['tdd-workflow'],
          blockingDep: null,
          partialProgress: 'Committed helper stub in src/a.js',
          at: '2026-12-11T20:00:00.000Z',
        },
        scopeExpansions: [
          { addedScopes: ['src/extra.js'], at: 1700000000000, reason: 'Expanded for needs_scope' },
        ],
        runHistory: [
          {
            attempt: 1,
            workerName: 'mw-t1-abc',
            childId: 'child-1',
            route: workerRoute,
            status: 'blocked',
            startedAt: 1000,
            finishedAt: 2000,
            reportName: 'worker-t1-a1.md',
            reusedWorktree: false,
          },
          {
            attempt: 2,
            workerName: 'mw-t1-def',
            childId: 'child-2',
            route: workerRoute,
            status: 'completed',
            startedAt: 3000,
            finishedAt: 4000,
            reportName: 'worker-t1-a2.md',
            reusedWorktree: true,
          },
        ],
      },
    ],
    milestones: [{ id: 'M1', title: 'Core', order: 0, status: 'active' }],
    validationContract: [],
  }

  const snap = serializePlan(plan, { now: () => 5000 })
  assert.equal(snap.version, 4)
  const migrated = migrateSnapshot(snap, { now: () => 5000 })
  const hydrated = hydratePlan(migrated, { now: () => 5000 })
  assert.ok(hydrated)
  // 'blocked' must remain 'blocked' across HMR/reload (unlike 'in_progress' -> 'pending')
  assert.equal(hydrated.tasks[0].status, 'blocked')
  assert.equal(hydrated.tasks[0].blockInfo.reasonCode, 'needs_scope')
  assert.deepEqual(hydrated.tasks[0].blockInfo.requestedWriteScopes, ['src/extra.js'])
  assert.deepEqual(hydrated.tasks[0].blockInfo.requestedSkills, ['tdd-workflow'])
  assert.equal(hydrated.tasks[0].blockInfo.partialProgress, 'Committed helper stub in src/a.js')
  assert.equal(hydrated.tasks[0].scopeExpansions.length, 1)
  assert.deepEqual(hydrated.tasks[0].scopeExpansions[0].addedScopes, ['src/extra.js'])
  assert.equal(hydrated.tasks[0].runHistory[0].reusedWorktree, false)
  assert.equal(hydrated.tasks[0].runHistory[1].reusedWorktree, true)

  // Legacy v4 snapshot without blockInfo/scopeExpansions still hydrates cleanly
  const legacySnap = {
    version: 4,
    id: 'legacy-4',
    objective: 'Old snapshot',
    phase: 'executing',
    approved: true,
    tasks: [{ id: 't1', subject: 'S', description: 'D', status: 'pending', mode: 'readonly', blockedBy: [] }],
  }
  const hydratedLegacy = hydratePlan(legacySnap)
  assert.equal(hydratedLegacy.tasks[0].blockInfo, null)
  assert.deepEqual(hydratedLegacy.tasks[0].scopeExpansions, [])
})

// ---------------------------------------------------------------------------
// 5. contract.js: isTaskResolved (cycle-safe), milestoneProgress, defaultValidationMilestoneId, appendFixTasks
// ---------------------------------------------------------------------------

test('contract.js: isTaskResolved, milestoneProgress/defaultValidationMilestoneId, and appendFixTasks superseding blocked task without self-overlap', () => {
  const tCompleted = { id: 't1', status: 'completed' }
  const tBlocked = { id: 't2', status: 'blocked', supersededBy: null }
  const tSupersededPending = { id: 't3', status: 'blocked', supersededBy: 'fix-3' }
  const tFix3Pending = { id: 'fix-3', status: 'pending' }
  const tSupersededChain = { id: 't4', status: 'blocked', supersededBy: 'fix-4a' }
  const tFix4a = { id: 'fix-4a', status: 'blocked', supersededBy: 'fix-4b' }
  const tFix4b = { id: 'fix-4b', status: 'completed' }
  const tCycleA = { id: 'ca', status: 'blocked', supersededBy: 'cb' }
  const tCycleB = { id: 'cb', status: 'blocked', supersededBy: 'ca' }

  const byId = new Map([
    tCompleted, tBlocked, tSupersededPending, tFix3Pending,
    tSupersededChain, tFix4a, tFix4b, tCycleA, tCycleB,
  ].map(t => [t.id, t]))

  assert.equal(isTaskResolved(tCompleted, byId), true)
  assert.equal(isTaskResolved(tBlocked, byId), false)
  assert.equal(isTaskResolved(tSupersededPending, byId), false)
  assert.equal(isTaskResolved(tSupersededChain, byId), true, 'multi-hop supersededBy chain ending in completed must resolve')
  assert.equal(isTaskResolved(tCycleA, byId), false, 'cyclic supersededBy chain must terminate safely as false')

  // Milestone progress & defaultValidationMilestoneId with unresolved blocked task
  const plan = {
    objective: 'Fix blocked task',
    milestones: [{ id: 'M1', title: 'Core', order: 0, status: 'active' }],
    validationContract: [{ id: 'A1', description: 'Works', milestoneId: 'M1', verifier: 'both', required: true }],
    tasks: [
      { id: 't1', subject: 'A', description: 'Edit a', status: 'blocked', mode: 'worktree', milestoneId: 'M1', blockedBy: [], writeScopes: ['src/a.js'], assertionIds: ['A1'] },
      { id: 't2', subject: 'B', description: 'Edit b', status: 'pending', mode: 'worktree', milestoneId: 'M1', blockedBy: [], writeScopes: ['src/b.js'], assertionIds: ['A1'] },
    ],
  }
  const progBefore = milestoneProgress(plan)[0]
  assert.equal(progBefore.blocked, 1)
  assert.equal(progBefore.allTasksCompleted, false)
  assert.equal(defaultValidationMilestoneId(plan), null)

  // appendFixTasks superseding blocked t1 with overlapping/expanded scopes must NOT self-conflict with t1!
  const added = appendFixTasks(plan, [{
    id: 'fix-t1',
    subject: 'Replace blocked t1 with expanded scope',
    description: 'Covers src/a.js and src/extra.js cleanly.',
    mode: 'worktree',
    milestone_id: 'M1',
    supersedes_task_ids: ['t1'],
    write_scopes: ['src/a.js', 'src/extra.js'],
  }])
  assert.equal(added.length, 1)
  assert.equal(plan.tasks.find(t => t.id === 't1').supersededBy, 'fix-t1')

  // Overlapping with NON-superseded sibling t2 (`src/b.js`) MUST still throw!
  assert.throws(
    () => appendFixTasks(plan, [{
      id: 'fix-overlap',
      subject: 'Bad overlap',
      description: 'Touches src/b.js while t2 is still active',
      mode: 'worktree',
      milestone_id: 'M1',
      supersedes_task_ids: ['t1'],
      write_scopes: ['src/b.js'],
    }]),
    /chồng lấn/i,
  )

  // Once t2 and fix-t1 complete, t1 is resolved via supersededBy -> milestone becomes ready for validation!
  plan.tasks.find(t => t.id === 't2').status = 'completed'
  plan.tasks.find(t => t.id === 'fix-t1').status = 'completed'
  const progAfter = milestoneProgress(plan)[0]
  assert.equal(progAfter.blocked, 0)
  assert.equal(progAfter.allTasksCompleted, true)
  assert.equal(defaultValidationMilestoneId(plan), 'M1')

  // findOverlaps is exported and usable directly
  assert.equal(findOverlaps([
    { id: 'x', mode: 'worktree', writeScopes: ['src/a.js'], blockedBy: [] },
    { id: 'y', mode: 'worktree', writeScopes: ['src/a.js'], blockedBy: [] },
  ]).length, 1)
})

// ---------------------------------------------------------------------------
// 6. artifacts.js: readWorkerReportExcerpt containment/truncation & formatBlockedWorkerReport
// ---------------------------------------------------------------------------

test('artifacts.js: readWorkerReportExcerpt enforces containment/symlink refusal/cap and formatBlockedWorkerReport formats blocked reports', () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-art-excerpt-'))
  try {
    const stateDir = join(base, 'state')
    const outsideFile = join(base, 'secret.md')
    writeFileSync(outsideFile, 'TOP_SECRET_DATA', 'utf8')

    const arts = createMissionArtifacts({ stateDir, sessionId: 'sess-excerpt' })
    arts.ensure()

    const longBody = `HEAD_MARKER\n${'Line of detailed evidence.\n'.repeat(200)}TAIL_MARKER`
    const writtenPath = writeWorkerReport(arts.dir, { taskId: 't1', attempt: 1, content: longBody })
    assert.ok(writtenPath)

    // Bounded read via both filename and full path
    const byName = readWorkerReportExcerpt(arts.dir, 'worker-t1-a1.md', 600)
    assert.ok(byName)
    assert.ok(byName.length <= 600)
    assert.ok(byName.includes('HEAD_MARKER'))
    assert.ok(byName.includes('TAIL_MARKER'))

    const byFullPath = arts.readWorkerReportExcerpt(writtenPath, 400)
    assert.ok(byFullPath)
    assert.ok(byFullPath.length <= 400)

    // Containment & symlink refusal
    assert.equal(readWorkerReportExcerpt(arts.dir, outsideFile, 500), null)
    assert.equal(readWorkerReportExcerpt(arts.dir, '../../secret.md', 500), null)
    const symPath = join(arts.reportsDir, 'worker-sym-a1.md')
    symlinkSync(outsideFile, symPath)
    assert.equal(readWorkerReportExcerpt(arts.dir, 'worker-sym-a1.md', 500), null)

    // Blocked report formatter
    const blockedMd = formatBlockedWorkerReport({
      task: { id: 't1', subject: 'Refactor auth', mode: 'worktree', attempts: 1 },
      job: { name: 'mw-t1-abc', route: workerRoute },
      escalation: {
        reasonCode: 'needs_scope',
        summary: 'Need src/extra.js to update shared type export.',
        requestedWriteScopes: ['src/extra.js'],
        requestedToolGroups: ['web'],
        requestedSkills: ['tdd-workflow'],
        partialProgress: 'Updated src/a.js locally',
        at: '2026-12-11T20:10:00.000Z',
      },
      gitSummary: {
        branch: 'mission/test/t1',
        baseHead: '1111111111111111',
        head: '2222222222222222',
        commits: ['2222222 feat: wip'],
        dirtyFiles: ['M src/a.js'],
      },
    })
    assert.match(blockedMd, /^# \[BLOCKED — ESCALATED\] Worker report/)
    assert.match(blockedMd, /`needs_scope`/)
    assert.match(blockedMd, /src\/extra\.js/)
    assert.match(blockedMd, /Preserved Worktree State/)
    assert.match(blockedMd, /M src\/a\.js/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 7. Full worker-runner + controller E2E: escalation settlement, preserved worktree/commits,
//    lock release, immediate Lead wake, expand_write_scopes overlap vs success,
//    and claimTerminalSettlement timeout vs escalation race guard
// ---------------------------------------------------------------------------

function createFullWorkerHarness({ repoDir, stateDir, onDispatch, config = {} }) {
  const followups = []
  const dispatchedSpecs = []
  const pendingActivations = new Map()
  const leadAgent = {
    id: 'sess-escalate-e2e',
    session: {
      id: 'sess-escalate-e2e',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: leadRoute }),
      appendPluginRecord() {},
    },
    model: { current: () => leadRoute, select: () => {} },
    followup: msg => followups.push(msg),
    options: leadRoute,
  }
  const services = {
    agents: { get: id => (id === leadAgent.session.id ? leadAgent : undefined) },
    subagents: {
      rootOf: a => (a === leadAgent ? leadAgent : undefined),
      interrupt: () => {},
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
      createTask: async (_a, req) => ({ id: `team-${req.subject}`, revision: 1, ...req }),
      updateTask: async () => {},
      getTask: () => ({ revision: 1 }),
    },
    userQuestions: {
      ask: async req => {
        const qId = req?.questions?.[0]?.id
        if (qId === SCOPE_EXPANSION_QUESTION_ID) {
          return { answers: [{ id: SCOPE_EXPANSION_QUESTION_ID, selected: [SCOPE_EXPANSION_CONFIRM_LABEL] }] }
        }
        return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      },
    },
  }
  const ctx = {
    get: key => services[key],
    logger: { warn() {} },
    on: () => () => {},
  }
  const control = createController(ctx, {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    maxPlanCriticRounds: 0,
    ...config,
  }, {
    stateDir,
    wakeBatchMs: 0,
    dispatch: async (_ctx, _inv, spec) => {
      dispatchedSpecs.push(spec)
      if (typeof onDispatch === 'function') return onDispatch(spec)
      let resolveResult, rejectResult
      const result = new Promise((resolve, reject) => {
        resolveResult = resolve
        rejectResult = reject
      })
      const entry = { spec, resolve: resolveResult, reject: rejectResult }
      pendingActivations.set(spec.childId, entry)
      return {
        childId: spec.childId,
        name: spec.name,
        result,
        dispose: async () => {},
      }
    },
  })
  control.markGuardInstalled()
  return { control, leadAgent, followups, dispatchedSpecs, pendingActivations }
}

test('E2E worker-runner + controller: escalation settles task as blocked preserving worktree/commits, releases lock, wakes Lead immediately, and supports expand_write_scopes', async () => {
  const { base, repoDir, stateDir, git } = makeGitRepo('mission-escalate-e2e-')
  try {
    const h = createFullWorkerHarness({ repoDir, stateDir })
    try {
      const started = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Update src/a.js and src/b.js independently',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(started.kind, 'success')

      const approved = await h.control.proposePlan(h.leadAgent, {
        title: 'Two-file update',
        summary: 'Verified src/a.js and src/b.js.',
        risks: [{ risk: 'Scope drift', mitigation: 'Escalate early via mission_worker_escalate' }],
        assertions: [{ id: 'A1', description: 'Modules export updated values', verify_hint: 'node -e "console.log(1)"', verifier: 'both' }],
        tasks: [
          {
            id: 't1',
            subject: 'Update src/a.js',
            description: 'Update export a in src/a.js to 10, keeping backward compatibility and verifying export cleanly.',
            mode: 'worktree',
            write_scopes: ['src/a.js'],
            assertion_ids: ['A1'],
          },
          {
            id: 't2',
            subject: 'Update src/b.js',
            description: 'Update export b in src/b.js to 20, keeping backward compatibility and verifying export cleanly.',
            mode: 'worktree',
            write_scopes: ['src/b.js'],
            assertion_ids: ['A1'],
          },
          {
            id: 't3',
            subject: 'Follow-up readonly audit',
            description: 'Audit t1 output once t1 resolves.',
            mode: 'readonly',
            blocked_by: ['t1'],
            assertion_ids: ['A1'],
          },
        ],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      assert.equal(approved.approved, true)
      const plan = h.control.getPlan(h.leadAgent)

      // Dispatch t1 only (limit: 1)
      const disp1 = await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      assert.deepEqual(disp1.started.map(s => s.task_id), ['t1'])
      const job1 = [...plan.jobs][0]
      assert.ok(job1?.childId)
      const wtPath = job1.worktreeTop
      assert.ok(wtPath && existsSync(wtPath))

      // Simulate partial committed + dirty work inside t1's worktree
      writeFileSync(join(wtPath, 'src', 'a.js'), 'export const a = 10\n', 'utf8')
      git(wtPath, 'add', 'src/a.js')
      git(wtPath, 'commit', '-qm', 'wip: update a.js')
      writeFileSync(join(wtPath, 'src', 'a.js'), 'export const a = 11 // dirty wip\n', 'utf8')

      // Worker child calls recordChildEscalation (as mission_worker_escalate does)
      const childAgentStub = { id: job1.childId, name: job1.name, session: { id: job1.childId } }
      assert.equal(h.control.isMissionWorkerChild(childAgentStub), true)
      const rec = h.control.recordChildEscalation(childAgentStub, {
        reasonCode: 'needs_scope',
        summary: 'Need src/extra.js added to write_scopes to update shared constant.',
        requestedWriteScopes: ['src/extra.js'],
        partialProgress: 'Committed a=10 and drafted a=11 locally',
      })
      assert.equal(rec.ok, true)

      const wakeCountBefore = h.followups.length
      // Settle activation as completed (emulating exec.concludeTurn())
      const settledPromise = job1.settled
      h.pendingActivations.get(job1.childId).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Escalated cleanly.' }],
      })
      await settledPromise

      const t1 = plan.tasks.find(t => t.id === 't1')
      assert.equal(t1.status, 'blocked')
      assert.equal(t1.blockInfo?.reasonCode, 'needs_scope')
      assert.deepEqual(t1.blockInfo?.requestedWriteScopes, ['src/extra.js'])
      assert.equal(t1.lastError, null, 'blocked escalation should keep lastError null')
      // Worktree commits & dirty files are preserved on disk (never reset/deleted!)
      assert.ok(t1.gitSummary?.commits?.length >= 1)
      assert.ok(t1.gitSummary?.dirtyFiles?.length >= 1)
      assert.ok(readFileSync(join(wtPath, 'src', 'a.js'), 'utf8').includes('dirty wip'))
      // Report written with [BLOCKED — ESCALATED] header
      assert.ok(t1.lastReportPath && existsSync(t1.lastReportPath))
      assert.match(readFileSync(t1.lastReportPath, 'utf8'), /# \[BLOCKED — ESCALATED\] Worker report/)
      // Worktree lock released cleanly
      const locksDir = join(stateDir, 'worktrees', '.locks')
      if (existsSync(locksDir)) {
        assert.equal(readdirSync(locksDir).filter(f => f.endsWith('.lock')).length, 0, 'worktree lockfile must be released on blocked settlement')
      }
      // Lead woke up immediately!
      assert.ok(h.followups.length > wakeCountBefore, 'Lead must be woken immediately on blocked escalation')

      // expand_write_scopes overlapping active sibling t2 (`src/b.js`) MUST fail!
      await assert.rejects(
        () => h.control.dispatchTasks(h.leadAgent, {
          taskIds: ['t1'],
          expandWriteScopes: ['src/b.js'],
        }, new AbortController().signal),
        /chồng lấn|t2/i,
      )

      // expand_write_scopes with disjoint `src/extra.js` SUCCEEDS, records scopeExpansions, clears blockInfo, and reuses worktree!
      const disp2 = await h.control.dispatchTasks(h.leadAgent, {
        taskIds: ['t1'],
        expandWriteScopes: ['src/extra.js'],
        retryNotes: 'Expanded scope to include src/extra.js; finish up.',
      }, new AbortController().signal)
      assert.deepEqual(disp2.started.map(s => s.task_id), ['t1'])
      assert.ok(t1.writeScopes.includes('src/extra.js'))
      assert.equal(t1.scopeExpansions.length, 1)
      assert.deepEqual(t1.scopeExpansions[0].addedScopes, ['src/extra.js'])
      assert.equal(t1.blockInfo, null)

      // Finish t1 on 2nd attempt -> unblocks dependent t3!
      const job2 = [...plan.jobs][0]
      assert.notEqual(job2.childId, job1.childId, 'Warm Retry must spawn fresh childId')
      h.pendingActivations.get(job2.childId).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Finished both src/a.js and src/extra.js.' }],
      })
      await job2.settled
      assert.equal(t1.status, 'completed')
      assert.equal(t1.runHistory.at(-1)?.reusedWorktree, true)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('E2E race guard: claimTerminalSettlement prevents timeout and escalation from overwriting each other', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-escalate-race-')
  try {
    const h = createFullWorkerHarness({ repoDir, stateDir })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Test escalation vs timeout race',
        attachments: [],
        signal: new AbortController().signal,
      })
      await h.control.proposePlan(h.leadAgent, {
        title: 'Race test',
        summary: 'Readonly task race check.',
        tasks: [{ id: 'r1', subject: 'Audit', description: 'Inspect repo', mode: 'readonly' }],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      const plan = h.control.getPlan(h.leadAgent)

      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['r1'] }, new AbortController().signal)
      const job = [...plan.jobs][0]
      const task = plan.tasks[0]

      // Simulate timeout winning claimTerminalSettlement first
      job.timedOut = true
      job.terminalSettled = true
      job.finished = true
      task.status = 'failed'
      task.lastError = 'timed out'

      // Late escalation attempt on already-settled job MUST fail cleanly (not stash or overwrite task.status)
      const childAgentStub = { id: job.childId, name: job.name, session: { id: job.childId } }
      assert.throws(
        () => h.control.recordChildEscalation(childAgentStub, {
          reasonCode: 'external_blocker',
          summary: 'Late escalation after timeout already settled the job.',
        }),
        /đã kết thúc|không còn chạy|settled|hoạt động/i,
      )
      h.pendingActivations.get(job.childId).resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'late resolve' }],
      })
      await job.settled
      assert.equal(task.status, 'failed', 'late resolution must never overwrite terminal timeout status')
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('E2E ADR-0014: recordChildEscalation sets activeJob.pendingEscalation synchronously and survives pre-settlement disposeChildIsolation + rejection', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-escalate-disposed-')
  try {
    const h = createFullWorkerHarness({ repoDir, stateDir })
    try {
      await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Test escalation surviving onAgentDisposed and promise rejection',
        attachments: [],
        signal: new AbortController().signal,
      })
      await h.control.proposePlan(h.leadAgent, {
        title: 'Escalation durability test',
        summary: 'Ensure disposeChildIsolation prior to result settlement cannot swallow blocked escalation.',
        risks: [{ risk: 'Early dispose wipes escalation', mitigation: 'Split runtime disposal from settlement state + set activeJob.pendingEscalation' }],
        assertions: [{ id: 'A1', description: 'Escalation handled', verify_hint: 'node -e "1"', verifier: 'both' }],
        tasks: [
          {
            id: 't1',
            subject: 'Update a',
            description: 'Escalate for src/extra.js',
            mode: 'worktree',
            write_scopes: ['src/a.js'],
            assertion_ids: ['A1'],
          },
        ],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      const plan = h.control.getPlan(h.leadAgent)
      await h.control.dispatchTasks(h.leadAgent, { taskIds: ['t1'] }, new AbortController().signal)
      const job = [...plan.jobs][0]
      const t1 = plan.tasks.find(t => t.id === 't1')

      const childStub = { id: job.childId, name: job.name, session: { id: job.childId } }
      h.control.recordChildEscalation(childStub, {
        reasonCode: 'needs_scope',
        summary: 'Worker concluded turn to expand write_scopes for src/extra.js',
        requestedWriteScopes: ['src/extra.js'],
      })
      assert.equal(job.pendingEscalation?.reasonCode, 'needs_scope', 'activeJob.pendingEscalation must be populated synchronously')

      // Simulate host firing agent/disposed -> onAgentDisposed -> disposeChildIsolation BEFORE result promise settles.
      await h.control.onAgentDisposed(childStub)

      // Even if child shutdown turns into an Error rejection, escalation MUST win over failure!
      h.pendingActivations.get(job.childId).reject(new Error('Agent disposed during concludeTurn'))
      await job.settled

      assert.equal(t1.status, 'blocked')
      assert.equal(t1.blockInfo?.reasonCode, 'needs_scope')
      assert.deepEqual(t1.blockInfo?.requestedWriteScopes, ['src/extra.js'])
      assert.equal(job.pendingEscalation, null, 'pendingEscalation must clear once settled')
      const wakeText = h.followups.at(-1)?.content?.[0]?.text ?? ''
      assert.match(wakeText, /BLOCKED — ESCALATED/)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
