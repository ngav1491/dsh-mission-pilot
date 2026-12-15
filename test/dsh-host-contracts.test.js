import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { importHostModule, importHostAnchoredModule, resolveAgentPresetScope } from '../schema.js'
import { discoverCapabilitiesCatalog, applyAgentIsolation, isHardDeniedTool } from '../capabilities.js'
import { runEnvironmentDoctor, executeFsInspect } from '../platform.js'
import { checkReadonlyTool, checkPlanCriticReadBudget } from '../guard.js'
import { computeCriticInputHash, APPROVE_LABEL, REVIEW_QUESTION_ID } from '../plan-review.js'
import { createController, resolveDshPackageDepRoots } from '../controller.js'

const cordis = await importHostModule('@deepseek-ai/cordis')
const dshScope = await importHostAnchoredModule('@deepseek-ai/dsh-scope')
const spMod = await importHostModule('@deepseek-ai/dsh-system-prompt')
const toolsMod = await importHostAnchoredModule('@deepseek-ai/dsh-tools')

function makeTempGitRepo(prefix = 'mp-contracts-') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), '# test\n', 'utf8')
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }
  execFileSync('git', ['init', '-q'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repoDir, env: gitEnv })
  return { base, repoDir, stateDir }
}

function makeDummyTool(name) {
  return toolsMod.defineTool({
    name,
    description: `Dummy ${name} tool`,
    parameters: { path: { type: 'string' }, file_path: { type: 'string' } },
    output: { schema: { type: 'string' }, render: () => 'ok' },
    execute: async () => 'ok',
  })
}

async function bootRealToolContext() {
  const root = new cordis.Context()
  root.plugin(spMod.SystemPrompt)
  root.plugin(toolsMod.ToolsService)
  let appCtx = null
  root.plugin({
    inject: ['systemPrompt', 'tools'],
    apply(injected) { appCtx = injected },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  appCtx.tools.setExecutor({
    sections: [],
    describe: defs => ({
      schemas: defs.map(d => ({ name: d.name, description: d.description, parameters: d.parameters })),
    }),
    execute: async () => [],
  })
  return appCtx
}

// ---------------------------------------------------------------------------
// 1. Real DSH Preset-Scope Tool Discovery, Doctor & applyAgentIsolation
// ---------------------------------------------------------------------------

test('Contract 1: real @deepseek-ai/dsh-tools + @deepseek-ai/dsh-scope preset tools are discovered and preserved', async () => {
  const { base, repoDir } = makeTempGitRepo('mp-contract1-')
  const ctx = await bootRealToolContext()
  try {
    // Global tools (no preset scope)
    ctx.tools.register(makeDummyTool('mission_git_inspect'))
    ctx.tools.register(makeDummyTool('mission_fs_inspect'))
    ctx.tools.register(makeDummyTool('droid_shell'))

    // Preset scope mounts core tools (like DSH standard/ptc presets)
    const presetKey = { preset: 'standard' }
    const presetScope = dshScope.createScope(ctx, presetKey)
    for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'bash']) {
      presetScope.ctx.tools.register(makeDummyTool(name))
    }

    // Agent scope inherits Preset scope as parent
    const agent = { id: 'lead-1', session: { id: 'lead-1' } }
    const agentScope = dshScope.createScope(ctx, agent, { parent: presetKey })
    agent.ctx = agentScope.ctx

    // Preset-scoped core tools ARE visible through the agent surface with
    // host-anchored scope identity (P2-C1 hardening): definitions(agent)
    // walks the preset parent chain. (Pre-hardening bare-scope identity
    // made this surface miss them — the dual-copy accident.)
    const scopedNames = new Set(ctx.tools.definitions(agent).map(d => d.name))
    assert.equal(scopedNames.has('read'), true)
    assert.equal(scopedNames.has('glob'), true)
    assert.equal(scopedNames.has('grep'), true)

    // resolveAgentPresetScope resolves back to presetKey
    assert.equal(resolveAgentPresetScope(agent), presetKey)

    // discoverCapabilitiesCatalog with { scope: agent } sees both preset and global tools
    const catalog = await discoverCapabilitiesCatalog(ctx, repoDir, undefined, { scope: agent })
    for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'bash', 'mission_git_inspect', 'mission_fs_inspect']) {
      assert.ok(catalog.toolsByName.has(name), `catalog must discover ${name}`)
    }
    const coreReadGroup = catalog.toolGroups.find(g => g.id === 'core-read')
    assert.ok(coreReadGroup && coreReadGroup.tools.includes('read') && coreReadGroup.tools.includes('glob') && coreReadGroup.tools.includes('grep'))

    // runEnvironmentDoctor with preset resolution reports needsFsFallback === false
    const doctor = await runEnvironmentDoctor(ctx, {
      cwd: repoDir,
      force: true,
      agent,
      resolvePresetScope: resolveAgentPresetScope,
    })
    assert.equal(doctor.needsFsFallback, false, 'preset-scoped read/glob/grep must avoid false FS fallback')

    // applyAgentIsolation restricts to allowed tools while keeping preset read/glob/grep visible
    const disposeIso = await applyAgentIsolation(
      agent,
      {
        toolIsolation: 'strict',
        allowTools: ['read', 'glob', 'grep', 'mission_git_inspect'],
      },
      { ctx, cwd: repoDir },
    )
    try {
      const visibleNames = new Set(ctx.tools.definitions(agent).map(d => d.name))
      assert.ok(visibleNames.has('read'))
      assert.ok(visibleNames.has('glob'))
      assert.ok(visibleNames.has('grep'))
      assert.ok(visibleNames.has('mission_git_inspect'))
      assert.equal(visibleNames.has('droid_shell'), false)
      assert.equal(visibleNames.has('bash'), false)
    } finally {
      disposeIso()
    }
  } finally {
    await ctx.fiber?.dispose?.()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. Real SystemPrompt suppressRuntimeContext() + mission:wrapup-notice
// ---------------------------------------------------------------------------

test('Contract 2: real SystemPrompt suppressRuntimeContext() preserves required mission:wrapup-notice with zero inbox pollution', async () => {
  const ctx = await bootRealToolContext()
  try {
    const childKey = { id: 'critic-1' }
    const childScope = dshScope.createScope(ctx, childKey)
    let notice = ''
    const childInbox = { nextStep: [], nextTurn: [] }

    childScope.ctx.systemPrompt.suppressRuntimeContext()
    childScope.ctx.systemPrompt.context({
      name: 'optional:noise',
      order: 100,
      text: () => 'noise',
    })
    childScope.ctx.systemPrompt.context({
      name: 'mission:wrapup-notice',
      order: 660,
      required: true,
      text: () => notice,
    })

    const initialAssembly = await childScope.ctx.systemPrompt.assemble({ scope: childKey })
    assert.equal(initialAssembly.contexts.some(c => c.name === 'optional:noise'), false)
    const initialWrap = initialAssembly.contexts.find(c => c.name === 'mission:wrapup-notice')
    assert.ok(initialWrap, 'required mission:wrapup-notice must survive suppressRuntimeContext()')
    assert.equal(initialWrap.text, '')

    // Simulate soft read budget or Stall Watchdog Stage 1 setting the non-inbox notice
    notice = '[DSH Mission] Hãy DỪNG mở rộng khảo sát và gọi ngay `structured_output`.'
    const refreshed = childScope.ctx.systemPrompt.refreshContext(initialAssembly, { scope: childKey })
    assert.equal(refreshed.contexts.some(c => c.name === 'optional:noise'), false)
    const refreshedWrap = refreshed.contexts.find(c => c.name === 'mission:wrapup-notice')
    assert.ok(refreshedWrap && refreshedWrap.text.includes('structured_output'))

    // Inbox remains empty so dsh-subagent attachStructuredRuntime canComplete() returns true
    const canComplete = () => childInbox.nextStep.length === 0 && childInbox.nextTurn.length === 0
    assert.equal(canComplete(), true)
  } finally {
    await ctx.fiber?.dispose?.()
  }
})

// ---------------------------------------------------------------------------
// 3. Cordis HMR / Config Reload Lead Isolation Recovery in getPlan()
// ---------------------------------------------------------------------------

test('Contract 3: getPlan() automatically re-hydrates Lead tools.restrict after Cordis reload/dispose', async () => {
  const { base, repoDir, stateDir } = makeTempGitRepo('mp-contract3-')
  const ctx = await bootRealToolContext()
  try {
    for (const name of ['read', 'glob', 'grep', 'mission_propose_plan', 'droid_shell']) {
      ctx.tools.register(makeDummyTool(name))
    }
    const leadRoute = { provider: 'mock', model: 'mock-model' }
    const leadAgent = {
      id: 'sess-hmr-recovery',
      ctx: null,
      session: {
        id: 'sess-hmr-recovery',
        header: { cwd: repoDir },
        requestHeader: () => ({ config: leadRoute }),
        appendPluginRecord() {},
      },
      model: { current: () => leadRoute, select: () => {} },
      followup() {},
      options: leadRoute,
    }
    const leadScope = dshScope.createScope(ctx, leadAgent)
    leadAgent.ctx = leadScope.ctx
    // Bind real root & agents/subagents/workingDirectory/llm/agentTeams/userQuestions
    const services = {
      tools: ctx.tools,
      systemPrompt: ctx.systemPrompt,
      agents: { get: id => (id === leadAgent.id ? leadAgent : undefined) },
      subagents: { rootOf: a => (a === leadAgent ? leadAgent : undefined) },
      workingDirectory: { get: () => repoDir },
      llm: { resolveCallConfig: async r => ({ ...r }), listModels: async () => [] },
      agentTeams: {
        isEnabled: () => true,
        setEnabled: async () => {},
        listTasks: () => [],
        createTask: async (_a, r) => ({ id: `t-${r.subject}`, revision: 1, ...r }),
        updateTask: async () => {},
        getTask: () => ({ revision: 1 }),
      },
      userQuestions: {
        ask: async () => ({ answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }),
      },
    }
    const mockCtx = {
      get: key => services[key],
      logger: { warn() {} },
      on: () => () => {},
    }

    // 1. Start mission in planning phase; verify tools.restrict hides droid_shell
    const control1 = createController(mockCtx, { lead: leadRoute, maxPlanCriticRounds: 0 }, { stateDir })
    control1.markGuardInstalled()
    const res = await control1.handler({
      agent: leadAgent,
      rawInput: 'HMR recovery test',
      attachments: [],
      signal: new AbortController().signal,
    })
    assert.equal(res.kind, 'success')
    assert.equal(ctx.tools.view(leadAgent).visible.has('droid_shell'), false, 'control1 must hide droid_shell on Lead')

    // 2. Simulate Cordis HMR/config reload: old plugin disposes -> tools.restrict lifted!
    await control1.dispose()
    assert.equal(ctx.tools.view(leadAgent).visible.has('droid_shell'), true, 'dispose() lifts tools.restrict')

    // 3. New controller mounts and getPlan(leadAgent) hydrates -> must auto re-apply Lead isolation
    const control2 = createController(mockCtx, { lead: leadRoute, maxPlanCriticRounds: 0 }, { stateDir })
    control2.markGuardInstalled()
    try {
      const hydrated = control2.getPlan(leadAgent)
      assert.ok(hydrated && hydrated.phase === 'planning')
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(ctx.tools.view(leadAgent).visible.has('droid_shell'), false, 'getPlan() must restore Lead tools.restrict after HMR')
    } finally {
      await control2.dispose()
    }
  } finally {
    await ctx.fiber?.dispose?.()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. Profile-mode resolveDshPackageDepRoots + checkReadonlyTool + executeFsInspect
// ---------------------------------------------------------------------------

test('Contract 4: profile-mode resolveDshPackageDepRoots allows DSH install reads in both guard and fsInspect while blocking secrets', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mp-contract4-')))
  try {
    const repoDir = join(base, 'repo')
    const profileDir = join(base, 'profiles', 'web')
    const installPkg = join(base, 'usr', 'lib', 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(join(profileDir, 'node_modules', '@deepseek-ai'), { recursive: true })
    mkdirSync(installPkg, { recursive: true })
    const pkgJson = join(installPkg, 'package.json')
    const secretFile = join(installPkg, '.env')
    writeFileSync(pkgJson, '{"name":"@deepseek-ai/dsh"}\n', 'utf8')
    writeFileSync(secretFile, 'API_KEY=secret\n', 'utf8')

    const roots = resolveDshPackageDepRoots({
      anchor: profileDir,
      installDir: null,
      locateDshPackage: () => installPkg,
    })
    assert.ok(roots.includes(join(base, 'usr', 'lib', 'node_modules', '@deepseek-ai')))

    // guard checkReadonlyTool allows package.json, blocks .env inside dep root
    assert.equal(checkReadonlyTool('read', { file_path: pkgJson }, { allowedRoots: [repoDir], readonlyDepRoots: roots }), undefined)
    const guardSecret = checkReadonlyTool('read', { file_path: secretFile }, { allowedRoots: [repoDir], readonlyDepRoots: roots })
    assert.equal(guardSecret?.info?.code, 'MISSION_READONLY_PATH_DENIED')

    // executeFsInspect allows package.json, rejects .env inside dep root
    const readRes = await executeFsInspect({
      op: 'read',
      targetPath: pkgJson,
      rootDir: repoDir,
      allowedRoots: [repoDir],
      readonlyDepRoots: roots,
    })
    assert.ok(readRes.output.includes('@deepseek-ai/dsh'))

    await assert.rejects(
      () => executeFsInspect({
        op: 'read',
        targetPath: secretFile,
        rootDir: repoDir,
        allowedRoots: [repoDir],
        readonlyDepRoots: roots,
      }),
      /nhạy cảm|không nằm trong/,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. DSH 0.2.2-rc.5 Preset Tool HARD_DENYLIST & READONLY_DENIED_TOOLS
// ---------------------------------------------------------------------------

test('Contract 5: DSH 0.2.2-rc.5 preset delegation & management tools are hard-denied and readonly-denied', () => {
  for (const name of ['subagent_fork', 'workflow', 'interrupt_agent', 'plugin_manager']) {
    assert.equal(isHardDeniedTool(name), true, `${name} must be in HARD_DENYLIST`)
  }
  for (const name of ['subagent_fork', 'workflow', 'plugin_manager', 'exit_plan_mode']) {
    const denied = checkReadonlyTool(name, {}, { allowedRoots: ['/tmp'] })
    assert.equal(denied?.info?.code, 'MISSION_READONLY_DENIED', `${name} must be denied in readonly children`)
  }
})

// ---------------------------------------------------------------------------
// 6. Plan Critic computeCriticInputHash + Read Budget (12 soft / 18 hard) + deep-only gate
// ---------------------------------------------------------------------------

test('Contract 6: computeCriticInputHash sensitivity, Critic 12/18 read budget, deep-only gate, and non-throwing REVISE', async () => {
  // Hash sensitivity even with identical planHash/tasks
  const baseHash = computeCriticInputHash({
    planHash: 'abc123',
    title: 'Plan',
    summary: 'Summary',
    designOptions: [{ id: 'A', title: 'Opt A' }],
    risks: [{ risk: 'R', mitigation: 'M' }],
    capabilities: { workers: { toolGroups: ['core-read'] } },
    clarifications: [],
  })
  const diffCapsHash = computeCriticInputHash({
    planHash: 'abc123',
    title: 'Plan',
    summary: 'Summary',
    designOptions: [{ id: 'A', title: 'Opt A' }],
    risks: [{ risk: 'R', mitigation: 'M' }],
    capabilities: { workers: { toolGroups: ['core-read', 'core-dev'] } },
    clarifications: [],
  })
  assert.notEqual(baseHash, diffCapsHash, 'computeCriticInputHash must invalidate cache when capabilities change')

  // Guard read budget unit check
  assert.equal(checkPlanCriticReadBudget('read', 17, 18), undefined)
  const budgetDeny = checkPlanCriticReadBudget('read', 18, 18)
  assert.equal(budgetDeny?.info?.code, 'MISSION_CRITIC_READ_BUDGET_EXCEEDED')
  assert.equal(checkPlanCriticReadBudget('structured_output', 99, 18), undefined)

  // Controller runtime test: auto skips critic; deep runs critic, enforces 12/18 read budget, returns non-error REVISE
  const { base, repoDir, stateDir } = makeTempGitRepo('mp-contract6-')
  try {
    const promptContexts = new Map()
    let pendingCritic = null
    let criticDispatches = 0
    const leadRoute = { provider: 'mock', model: 'mock-model' }
    const leadAgent = {
      id: 'sess-critic-contract6',
      session: {
        id: 'sess-critic-contract6',
        header: { cwd: repoDir },
        requestHeader: () => ({ config: leadRoute }),
        appendPluginRecord() {},
      },
      model: { current: () => leadRoute, select: () => {} },
      followup() {},
      options: leadRoute,
    }
    const childAgents = new Map()
    const services = {
      agents: { get: id => (id === leadAgent.id ? leadAgent : childAgents.get(id)) },
      subagents: { rootOf: a => (a === leadAgent ? leadAgent : undefined) },
      workingDirectory: { get: () => repoDir },
      llm: { resolveCallConfig: async r => ({ ...r }), listModels: async () => [] },
      agentTeams: {
        isEnabled: () => true,
        setEnabled: async () => {},
        listTasks: () => [],
        createTask: async (_a, r) => ({ id: `t-${r.subject}`, revision: 1, ...r }),
        updateTask: async () => {},
        getTask: () => ({ revision: 1 }),
      },
      userQuestions: {
        ask: async () => ({ answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }),
      },
    }
    const ctx = {
      get: key => services[key],
      logger: { warn() {} },
      on: () => () => {},
    }

    const control = createController(ctx, { lead: leadRoute, maxPlanCriticRounds: 2, planCriticMode: 'blocking' }, {
      stateDir,
      dispatch: async (_c, _i, spec) => {
        criticDispatches++
        const childId = spec.childId
        const child = {
          id: childId,
          name: spec.name,
          session: { id: childId, header: { id: childId } },
          ctx: {
            on: () => () => {},
            systemPrompt: {
              context(entry) {
                promptContexts.set(entry.name, entry)
                return () => promptContexts.delete(entry.name)
              },
            },
          },
          steer() {},
          cancel() {},
        }
        childAgents.set(childId, child)
        await control.onAgentCreated({ agent: child })
        let resolveResult
        const result = new Promise(resolve => { resolveResult = resolve })
        pendingCritic = { childId, child, resolve: resolveResult }
        return { childId, name: spec.name, result, dispose: async () => {} }
      },
    })
    control.markGuardInstalled()

    try {
      // Phase A: auto mode skips critic completely even with maxPlanCriticRounds: 2
      await control.handler({
        agent: leadAgent,
        rawInput: 'Auto mode skips critic',
        attachments: [],
        signal: new AbortController().signal,
      })
      const plan = control.getPlan(leadAgent)
      plan.deepPlanning = false
      const autoRes = await control.proposePlan(leadAgent, {
        title: 'Auto Plan',
        summary: 'Auto mode check with worktree task.',
        risks: [{ risk: 'R', mitigation: 'M' }],
        assertions: [{ id: 'A1', description: 'README updated cleanly', verify_hint: 'Check README.md', verifier: 'scrutiny' }],
        tasks: [{
          id: 't1',
          subject: 'Update README',
          description: 'Read and update README.md with verified contract details.',
          mode: 'worktree',
          write_scopes: ['README.md'],
          assertion_ids: ['A1'],
        }],
      }, { signal: new AbortController().signal, concludeTurn: () => {} })
      assert.equal(autoRes.approved, true)
      assert.equal(criticDispatches, 0, 'auto mode must skip Plan Critic')

      // Reset phase to planning and enable deepPlanning for Critic read-budget + non-error REVISE check
      plan.phase = 'planning'
      plan.approved = false
      plan.deepPlanning = true
      plan.planCritic = null
      plan.planningStats = { researchRuns: 1, qualityNudged: true, interviewNudged: true }

      const criticStart = await control.criticPlan(leadAgent, {
        title: 'Deep Plan',
        summary: 'Deep mode critic check with worktree task and design options.',
        design_options: [
          { title: 'Option A', summary: 'Primary verified approach', pros: ['Clean'], cons: ['None'], chosen: true },
          { title: 'Option B', summary: 'Fallback approach', pros: ['Simple'], cons: ['Slower'], chosen: false },
        ],
        clarifications: { status: 'clarified', decisions: ['Scope: README only'] },
        risks: [{ risk: 'R', mitigation: 'M' }],
        assertions: [{ id: 'A1', description: 'README updated cleanly', verify_hint: 'Check README.md', verifier: 'scrutiny' }],
        tasks: [{
          id: 't1',
          subject: 'Update README',
          description: 'Verified README.md exists at repo root; update README.md documentation section cleanly while preserving existing headings, run check command, non-goals: no code changes.',
          mode: 'worktree',
          write_scopes: ['README.md'],
          assertion_ids: ['A1'],
        }],
      }, { signal: new AbortController().signal })
      assert.equal(criticStart.status, 'critic_started')
      assert.equal(plan.planningState, 'critiquing')

      for (let i = 0; i < 30 && !pendingCritic; i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      assert.ok(pendingCritic, 'deep mode must dispatch Plan Critic')
      assert.equal(criticDispatches, 1)

      // Simulate 18 read tool calls; 12th triggers mission:wrapup-notice; 18th triggers MISSION_CRITIC_READ_BUDGET_EXCEEDED
      const readmePath = join(repoDir, 'README.md')
      for (let n = 1; n <= 17; n++) {
        const g = control.checkToolGuard({ agent: pendingCritic.child, name: 'read', arguments: { file_path: readmePath } })
        assert.equal(g, undefined, `read #${n} should be permitted`)
        control.onToolResult({ agent: pendingCritic.child, name: 'read', arguments: { file_path: readmePath } }, { isError: false })
        if (n === 11) {
          assert.equal(promptContexts.get('mission:wrapup-notice')?.text(), '')
        }
        if (n === 12) {
          const softText = promptContexts.get('mission:wrapup-notice')?.text() ?? ''
          assert.ok(softText.includes('12/18'), `12th read must activate soft wrap-up notice, got: ${softText}`)
        }
      }

      // Phase 0 pre-execution accounting: the 18th read attempt itself is
      // hard-blocked (count increments in checkToolGuard before execution,
      // so a parallel batch can never slip past the cap).
      const blocked = control.checkToolGuard({ agent: pendingCritic.child, name: 'read', arguments: { file_path: readmePath } })
      assert.equal(blocked?.info?.code, 'MISSION_CRITIC_READ_BUDGET_EXCEEDED')
      assert.equal(
        control.checkToolGuard({ agent: pendingCritic.child, name: 'structured_output', arguments: {} }),
        undefined,
        'structured_output must stay allowed even after read budget is exhausted',
      )

      // Critic returns REVISE before cap -> proposePlan returns non-error structured object (does NOT throw)
      pendingCritic.resolve({
        stopReason: 'completed',
        structured: {
          verdict: 'REVISE',
          summary: 'Missing verification detail.',
          verified_paths: ['README.md'],
          critical_findings: [{ area: 't1', message: 'Missing verify check', evidence: 'README.md line 1' }],
          warnings: [],
          open_questions: [],
        },
      })
      for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.inFlightCritic); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      const reviseRes = await control.proposePlan(leadAgent, { use_verified_draft: true }, {
        signal: new AbortController().signal,
        concludeTurn: () => {},
      })
      assert.equal(reviseRes.status, 'revise')
      assert.equal(reviseRes.approved, false)
      assert.ok(String(reviseRes.feedback ?? '').includes('Missing verify check'))
    } finally {
      await control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
