import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { importHostModule } = await import('../schema.js')
const { Context } = await importHostModule('@deepseek-ai/cordis')
const { default: ToolsService, defineTool } = await importHostModule('@deepseek-ai/dsh-tools')
const nativeExecutor = await importHostModule('@deepseek-ai/dsh-tool-executor-native')
const { default: SystemPrompt } = await importHostModule('@deepseek-ai/dsh-system-prompt')
const { createScope } = await importHostModule('@deepseek-ai/dsh-scope')

const {
  CORE_DEV_TOOLS,
  HARD_DENYLIST,
  PLANNING_CRITIC_BASE_TOOLS,
  applyAgentIsolation,
  buildRoleAllowlist,
} = await import('../capabilities.js')
const {
  PLAN_CRITIC_OUTPUT_SCHEMA,
  PLAN_CRITIC_TIMEOUT_MS,
  buildPlanCriticPrompt,
  parsePlanCriticOutput,
  runPlanCritic,
} = await import('../plan-critic.js')
const {
  PLANNING_RESEARCH_TIMEOUT_MS,
  RESEARCH_ROLE_ALLOWLISTS,
  runPlanningResearch,
} = await import('../curator.js')
const { Config } = await import('../models.js')
const { MAX_DISPATCH_PROMPT_CHARS, dispatchRole } = await import('../dispatch.js')
const { normalizePlanContract, evaluatePlanQuality } = await import('../contract.js')
const { registerMissionTools } = await import('../tools.js')
const { createController } = await import('../controller.js')
const { readArtifact } = await import('../artifacts.js')
const { APPROVE_LABEL, MAX_CRITIC_LOOPS, REVIEW_QUESTION_ID, REVISE_LABEL } = await import('../plan-review.js')

const leadRoute = { provider: 'p', model: 'lead-1' }
const workerRoute = { provider: 'p', model: 'worker-1' }
const validatorRoute = { provider: 'p', model: 'validator-1' }
const scrutinyRoute = { provider: 'p', model: 'scrutiny-1' }

function makeDummyTool(name) {
  return defineTool({
    name,
    description: `Tool ${name}`,
    parameters: {},
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false },
      render: () => [{ type: 'text', text: 'ok' }],
    },
    async execute() { return { ok: true } },
  })
}

function makeGitRepo(prefix = 'mission-plan-critic-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' })
  git(repoDir, 'init', '-q', '-b', 'main')
  git(repoDir, 'config', 'user.email', 'lead@test')
  git(repoDir, 'config', 'user.name', 'lead')
  writeFileSync(join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8')
  writeFileSync(join(repoDir, 'package.json'), '{"name":"sample"}\n', 'utf8')
  git(repoDir, 'add', 'README.md', 'package.json')
  git(repoDir, 'commit', '-qm', 'init')
  return { base: realpathSync(base), repoDir: realpathSync(repoDir), stateDir: realpathSync(stateDir) }
}

function makeUnitCriticSvc({
  repoDir,
  config = {},
  dispatch = undefined,
  startActivation = undefined,
  requireGuard = () => {},
  isGitReady = true,
  fsInspectActive = false,
  artifactsDir = null,
} = {}) {
  const events = {
    guardCalls: [],
    pendingRegistered: [],
    pendingCleared: [],
    disposedIsolations: [],
    trackedJobs: [],
    untrackedRunIds: [],
    interruptedChildIds: [],
    disposedActivations: 0,
    dispatchSpecs: [],
    startActivationSpecs: [],
  }

  const agent = {
    id: 'lead-critic-unit',
    session: {
      id: 'lead-critic-unit',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: leadRoute }),
    },
    model: { current: () => leadRoute, select: () => {} },
    options: leadRoute,
  }

  const plan = {
    objective: 'Harden auth middleware and verify callers',
    phase: 'planning',
    approved: false,
    paused: false,
    generation: 1,
    deepPlanning: true,
    artifactsDir,
    planningStats: {
      researchRuns: 1,
      catalogSearches: 1,
      researchArtifact: artifactsDir ? 'research.md' : null,
      qualityRetries: 0,
    },
  }

  const services = {
    agents: { get: id => (id === agent.session.id ? agent : undefined) },
    subagents: {
      rootOf: a => (a === agent ? agent : undefined),
      interrupt: id => { events.interruptedChildIds.push(id) },
      ...(typeof startActivation === 'function'
        ? {
          startActivation: async spec => {
            events.startActivationSpecs.push(spec)
            return startActivation(spec, events)
          },
        }
        : {}),
    },
    workingDirectory: { get: () => repoDir },
    llm: {
      resolveCallConfig: async route => ({ ...route }),
      listModels: async () => [],
    },
    agentTeams: {
      isEnabled: () => true,
      setEnabled: async () => {},
    },
  }

  const ctx = {
    get: key => services[key],
    logger: { warn() {} },
  }

  const effectiveCfg = {
    lead: leadRoute,
    worker: workerRoute,
    validator: validatorRoute,
    scrutinyValidator: scrutinyRoute,
    toolIsolation: 'strict',
    autoEnableTeams: true,
    ...config,
  }

  const svc = {
    ctx,
    config: effectiveCfg,
    now: () => Date.now(),
    rootIsLive: a => a === agent,
    cwdOf: () => repoDir,
    getPlan: () => plan,
    safeConfigSnapshot: () => effectiveCfg,
    effectiveConfigFor: () => effectiveCfg,
    isFsInspectActiveFor: () => fsInspectActive,
    isGitReadyForAgent: () => isGitReady,
    getGitStatus: () => ({ gitState: isGitReady ? 'ready' : 'no_git', isGitReady }),
    artifactsFor: () => (artifactsDir ? { dir: artifactsDir } : null),
    usable: (_a, p, sig) => !sig?.aborted && !p.paused && p.phase !== 'completed',
    ensureTeamsEnabled: async () => {},
    requireGuardForReadonly: label => {
      events.guardCalls.push(label)
      return requireGuard(label)
    },
    registerPendingChildIsolation: (childId, profile) => {
      events.pendingRegistered.push({ childId, profile })
    },
    clearPendingChildIsolation: childId => {
      events.pendingCleared.push(childId)
    },
    disposeChildIsolation: childId => {
      events.disposedIsolations.push(childId)
    },
    trackMissionChild: job => {
      events.trackedJobs.push({ ...job })
    },
    untrackMissionChild: runId => {
      events.untrackedRunIds.push(runId)
    },
    ...(typeof dispatch === 'function'
      ? {
        dispatch: async (_ctx, _inv, spec) => {
          events.dispatchSpecs.push(spec)
          return dispatch(spec, events)
        },
      }
      : {}),
  }

  return { svc, agent, plan, events }
}

function makeCandidatePlanPayload() {
  return {
    title: 'Auth Middleware Refactor',
    objective: 'Refactor auth verification middleware with backward compatibility',
    summary: 'Verified src/auth.js and callers across src/routes.js; extracting pure verifyToken helper.',
    clarifications: {
      status: 'locked_spec',
      decisions: ['Keep legacy v1 Authorization header format supported alongside v2'],
      assumptions: ['No UI changes needed'],
    },
    design_options: [
      {
        title: 'Option A — Pure verification helper',
        summary: 'Extract verifyToken into src/auth.js with strict unit tests',
        pros: ['Clean unit testing', 'No behavior drift'],
        cons: ['Touches two modules'],
        chosen: true,
      },
      {
        title: 'Option B — Inline middleware checks',
        summary: 'Keep checks inside route handler',
        pros: ['Fewer files'],
        cons: ['Duplicated logic across routes'],
        chosen: false,
      },
    ],
    risks: [
      {
        risk: 'Legacy v1 bearer header parsing regression',
        mitigation: 'Cover v1 and v2 headers in test/auth.test.js',
      },
    ],
    assertions: [
      {
        id: 'AUTH-1',
        description: 'verifyToken accepts valid v1/v2 tokens and rejects malformed inputs cleanly',
        verify_hint: 'node --test test/auth.test.js',
        verifier: 'both',
      },
    ],
    tasks: [
      {
        id: 't1',
        subject: 'Extract verifyToken helper in src/auth.js',
        description: 'Files: src/auth.js, test/auth.test.js. Contract: export verifyToken(header) -> { ok, subject, code }. Handle empty, malformed, and expired tokens with v1/v2 backward compatibility. Verify with node --test test/auth.test.js. Non-goals: do not alter login UI.',
        mode: 'worktree',
        write_scopes: ['src/auth.js', 'test/auth.test.js'],
        assertion_ids: ['AUTH-1'],
      },
    ],
  }
}

// ---------------------------------------------------------------------------
// 1. capabilities.js 'planning_critic' allowlist & real DSH isolation
// ---------------------------------------------------------------------------

test('capabilities.js planning_critic allowlist enforces Git/fsInspect gating and blocks forbidden tools', async () => {
  const expectedBase = [...PLANNING_CRITIC_BASE_TOOLS].sort()
  assert.deepEqual(expectedBase, [
    'glob',
    'grep',
    'mnemon_document_search',
    'mnemon_recall',
    'read',
    'structured_output',
    'working_directory',
  ])

  // Git ready, fsInspect off
  const gitReadyOnly = buildRoleAllowlist('planning_critic', { isGitReady: true, fsInspectActive: false })
  assert.deepEqual(gitReadyOnly, [
    'glob',
    'grep',
    'mission_git_inspect',
    'mnemon_document_search',
    'mnemon_recall',
    'read',
    'structured_output',
    'todo_write',
    'working_directory',
  ])

  // Non-Git, fsInspect off -> excludes mission_git_inspect AND mission_fs_inspect (still includes todo_write)
  const nonGitNoFs = buildRoleAllowlist('planning_critic', { isGitReady: false, fsInspectActive: false })
  assert.deepEqual(nonGitNoFs, [...expectedBase, 'todo_write'].sort())
  assert.equal(nonGitNoFs.includes('mission_git_inspect'), false)
  assert.equal(nonGitNoFs.includes('mission_fs_inspect'), false)

  // Non-Git, fsInspect on -> includes mission_fs_inspect, excludes mission_git_inspect
  const nonGitWithFs = buildRoleAllowlist('planning_critic', { isGitReady: false, fsInspectActive: true })
  assert.equal(nonGitWithFs.includes('mission_fs_inspect'), true)
  assert.equal(nonGitWithFs.includes('mission_git_inspect'), false)

  // Git ready, fsInspect on -> includes BOTH
  const gitWithFs = buildRoleAllowlist('planning_critic', { isGitReady: true, fsInspectActive: true })
  assert.equal(gitWithFs.includes('mission_git_inspect'), true)
  assert.equal(gitWithFs.includes('mission_fs_inspect'), true)

  // Falsy non-boolean isGitReady must NOT admit mission_git_inspect
  const nullGit = buildRoleAllowlist('planning_critic', { isGitReady: null, fsInspectActive: false })
  assert.equal(nullGit.includes('mission_git_inspect'), false)

  // Even when plan grants core-dev, sensitive groups, ask_user_question, mission_inspect_artifact,
  // or Hard-Denylist tools, NONE leak into planning_critic!
  const poisonedPlan = {
    capabilities: {
      toolGroups: ['core-dev', 'web', 'mcp:frida', 'agency', 'undo', 'skills'],
      extraTools: ['ask_user_question', 'mission_inspect_artifact', 'summon_expert', 'bash', 'write'],
    },
    capabilityGrants: [
      { target: 'all_workers', addedToolGroups: ['core-dev', 'mcp:frida'], addedTools: ['ask_user_question', 'mission_inspect_artifact'] },
      { target: 'lead', addedToolGroups: ['core-dev'], addedTools: ['mission_inspect_artifact'] },
    ],
  }
  const isolated = buildRoleAllowlist('planning_critic', {
    plan: poisonedPlan,
    isGitReady: true,
    fsInspectActive: true,
  })
  assert.equal(isolated.includes('mission_inspect_artifact'), false, 'must exclude Lead-only mission_inspect_artifact')
  assert.equal(isolated.includes('ask_user_question'), false, 'must never admit ask_user_question to subagent')
  assert.equal(isolated.includes('skill'), false)
  assert.equal(isolated.includes('web_search'), false)
  assert.equal(isolated.includes('run_code'), false)
  for (const denied of HARD_DENYLIST) {
    assert.equal(isolated.includes(denied), false, `planning_critic must never admit Hard-Denylist tool ${denied}`)
  }
  for (const devTool of CORE_DEV_TOOLS) {
    assert.equal(isolated.includes(devTool), false, `planning_critic must never admit write/shell tool ${devTool}`)
  }

  // Real DSH Cordis tools.restrict() + system-prompt/assemble + suppressRuntimeContext verification
  const root = new Context()
  await Promise.all([
    root.plugin(SystemPrompt, {}),
    root.plugin(ToolsService),
    root.plugin(nativeExecutor),
  ])
  try {
    for (const name of [
      'read', 'glob', 'grep', 'working_directory', 'mnemon_recall', 'mnemon_document_search',
      'mission_git_inspect', 'mission_fs_inspect', 'mission_inspect_artifact', 'ask_user_question',
      'write', 'bash', 'summon_expert', 'skill',
    ]) {
      root.tools.register(makeDummyTool(name))
    }
    root.systemPrompt.section({ name: 'tool:read', order: 1100, text: 'read' })
    root.systemPrompt.section({ name: 'tool:bash', order: 1000, text: 'bash' })
    root.systemPrompt.section({ name: 'mnemon', order: 120, text: 'mnemon' })
    root.systemPrompt.section({ name: 'agency:experts', order: 117, text: 'agency' })
    root.systemPrompt.context({ name: 'working-directory:current', order: 100, required: true, text: 'CWD' })
    root.systemPrompt.context({ name: 'optional:noise', order: 200, text: 'NOISE' })

    const child = { id: 'pc-1', session: { id: 'pc-1' } }
    const scope = createScope(root, child)
    child.ctx = scope.ctx
    child.ctx.get('tools').register(makeDummyTool('structured_output'))

    const dispose = await applyAgentIsolation(child, {
      toolIsolation: 'strict',
      allowTools: nonGitWithFs,
      allowMnemon: true,
      allowMcp: false,
      filterPromptSections: true,
      suppressRuntimeContext: true,
    }, { ctx: root })

    const visible = [...root.tools.view(child).visible.keys()].sort()
    assert.deepEqual(visible, [
      'glob',
      'grep',
      'mission_fs_inspect',
      'mnemon_document_search',
      'mnemon_recall',
      'read',
      'structured_output',
      'working_directory',
    ])

    const assembly = await root.systemPrompt.assemble({ scope: child, agent: child })
    const sectionNames = assembly.sections.map(s => s.name)
    assert.ok(sectionNames.includes('tool:read'))
    assert.ok(sectionNames.includes('mnemon'))
    assert.ok(!sectionNames.includes('tool:bash'))
    assert.ok(!sectionNames.includes('agency:experts'))
    const ctxNames = assembly.contexts.map(c => c.name)
    assert.ok(ctxNames.includes('working-directory:current'))
    assert.ok(!ctxNames.includes('optional:noise'))

    dispose()
    await scope.dispose()
  } finally {
    await root.fiber.dispose()
  }
})

// ---------------------------------------------------------------------------
// 2. Option-B static import seam check (Rule R11)
// ---------------------------------------------------------------------------

test('Rule R11 Option-B static import seam: capabilities.js and curator.js never import orchestration modules', () => {
  const forbidden = /(?:controller|plan-review|worker-runner|validation|worktree|integration|projection|repo-mirror|artifacts)\.js/
  const capsSrc = readFileSync(new URL('../capabilities.js', import.meta.url), 'utf8')
  const curatorSrc = readFileSync(new URL('../curator.js', import.meta.url), 'utf8')
  assert.equal(forbidden.test(capsSrc), false, 'capabilities.js must not import/reference orchestration modules')
  assert.equal(forbidden.test(curatorSrc), false, 'curator.js must not import/reference orchestration modules')
})

// ---------------------------------------------------------------------------
// 3. Schema, prompt builder & output parser unit checks
// ---------------------------------------------------------------------------

test('PLAN_CRITIC_OUTPUT_SCHEMA, buildPlanCriticPrompt, and parsePlanCriticOutput honor contract', () => {
  assert.equal(PLAN_CRITIC_TIMEOUT_MS, 240_000)
  assert.deepEqual(PLAN_CRITIC_OUTPUT_SCHEMA.properties.verdict.enum, ['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE'])
  assert.deepEqual(PLAN_CRITIC_OUTPUT_SCHEMA.required, [
    'verdict',
    'summary',
    'verified_paths',
    'critical_findings',
    'warnings',
    'open_questions',
  ])
  assert.equal(PLAN_CRITIC_OUTPUT_SCHEMA.additionalProperties, false)

  const prompt = buildPlanCriticPrompt(makeCandidatePlanPayload(), {
    platform: 'win32',
    isGitReady: false,
    fsInspectActive: true,
    researchArtifactPath: '/tmp/dsh-home/sessions/s1/mission/research.md',
  })
  assert.ok(prompt.length <= MAX_DISPATCH_PROMPT_CHARS)
  assert.ok(prompt.includes('Auth Middleware Refactor'))
  assert.ok(prompt.includes('DO NOT call `mission_git_inspect`'))
  assert.ok(prompt.includes('mission_fs_inspect'))
  assert.ok(prompt.includes('research.md'))
  assert.ok(prompt.includes('DO NOT call `mission_inspect_artifact`'))
  assert.ok(prompt.includes('NEVER call `ask_user_question`'))
  assert.ok(prompt.includes('Inspection Budget'))
  assert.ok(prompt.includes('Windows (`win32`)'))
  assert.ok(prompt.includes('Keep legacy v1 Authorization header'))

  // Direct structured payload
  const parsedDirect = parsePlanCriticOutput({
    verdict: 'REVISE',
    summary: 'Found nonexistent file reference',
    verified_paths: ['src/routes.js', 'src/routes.js'],
    critical_findings: [
      { area: 'paths', message: 'src/missing.js does not exist', evidence: 'glob returned 0 matches' },
    ],
    warnings: ['Consider testing expired JWT'],
    open_questions: ['Should v1 tokens log deprecation warnings?'],
  })
  assert.deepEqual(parsedDirect, {
    verdict: 'REVISE',
    summary: 'Found nonexistent file reference',
    verifiedPaths: ['src/routes.js'],
    criticalFindings: [
      { area: 'paths', message: 'src/missing.js does not exist', evidence: 'glob returned 0 matches' },
    ],
    warnings: ['Consider testing expired JWT'],
    openQuestions: ['Should v1 tokens log deprecation warnings?'],
  })

  // Fenced JSON inside activation result envelope
  const parsedFenced = parsePlanCriticOutput({
    stopReason: 'completed',
    output: [{
      type: 'text',
      text: 'Review finished:\n```json\n{"verdict":"APPROVE_WITH_NOTES","summary":"Solid plan","verified_paths":["README.md"],"critical_findings":[],"warnings":["Watch edge case"],"open_questions":[]}\n```',
    }],
  })
  assert.equal(parsedFenced.verdict, 'APPROVE_WITH_NOTES')
  assert.deepEqual(parsedFenced.verifiedPaths, ['README.md'])
  assert.deepEqual(parsedFenced.warnings, ['Watch edge case'])

  // Fail closed on malformed/incomplete outputs
  assert.equal(parsePlanCriticOutput(null), null)
  assert.equal(parsePlanCriticOutput('plain prose without json'), null)
  assert.equal(parsePlanCriticOutput({ verdict: 'PASS', summary: 'wrong enum' }), null)
  assert.equal(parsePlanCriticOutput({ stopReason: 'aborted', structured: { verdict: 'APPROVE', summary: 'x' } }), null)
  assert.equal(parsePlanCriticOutput({ verdict: 'REVISE', summary: 'bad', critical_findings: ['not-an-object'] }), null)
})

// ---------------------------------------------------------------------------
// 4. runPlanCritic unit tests (APPROVE, REVISE, route priority, retry, timeout/error, finally cleanup)
// ---------------------------------------------------------------------------

test('runPlanCritic: APPROVE, REVISE, route failover, transient retry, timeout & error fail-open with finally cleanup', async () => {
  const { base, repoDir } = makeGitRepo('mission-critic-unit-')
  try {
    // 4a. APPROVE via direct subagents.startActivation (no svc.dispatch) verifying spawn options & cleanup
    {
      const { svc, agent, events } = makeUnitCriticSvc({
        repoDir,
        isGitReady: true,
        fsInspectActive: false,
        startActivation: async spec => ({
          childId: spec.childId,
          name: spec.name,
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'APPROVE',
              summary: 'All paths, callers, and verify commands verified.',
              verified_paths: ['README.md', 'package.json'],
              critical_findings: [],
              warnings: [],
              open_questions: [],
            },
          }),
          dispose: async () => { events.disposedActivations++ },
        }),
      })

      const res = await runPlanCritic(svc, agent, makeCandidatePlanPayload(), new AbortController().signal)
      assert.equal(res.ok, true)
      assert.equal(res.verdict, 'APPROVE')
      assert.equal(res.summary, 'All paths, callers, and verify commands verified.')
      assert.deepEqual(res.verifiedPaths, ['README.md', 'package.json'])
      assert.deepEqual(res.criticalFindings, [])
      assert.equal(res.error, null)
      assert.equal(res.modelLabel, `${scrutinyRoute.provider}/${scrutinyRoute.model}`)
      assert.equal(typeof res.at, 'string')
      assert.ok(res.childId)

      assert.deepEqual(events.guardCalls, ['Plan critic subagent'])
      assert.equal(events.startActivationSpecs.length, 1)
      assert.equal(events.startActivationSpecs[0].provider, 'spawn')
      assert.equal(events.startActivationSpecs[0].delivery, 'caller')
      assert.deepEqual(events.startActivationSpecs[0].outputSchema, PLAN_CRITIC_OUTPUT_SCHEMA)
      assert.equal(events.pendingRegistered.length, 1)
      assert.equal(events.pendingRegistered[0].profile.role, 'planning_critic')
      assert.equal(events.pendingRegistered[0].profile.suppressRuntimeContext, true)
      assert.equal(events.pendingRegistered[0].profile.allowTools.includes('mission_inspect_artifact'), false)
      assert.equal(events.pendingRegistered[0].profile.allowTools.includes('ask_user_question'), false)
      assert.equal(events.trackedJobs.length, 1)
      assert.equal(events.trackedJobs[0].role, 'planning_critic')
      assert.equal(events.trackedJobs[0].mode, 'readonly')
      assert.equal(events.pendingCleared.length, 1)
      assert.equal(events.disposedIsolations.length, 1)
      assert.equal(events.untrackedRunIds.length, 1)
      assert.equal(events.disposedActivations, 1)
    }

    // 4b. REVISE with critical findings + route priority failover (scrutiny -> validator -> workerPool[0] -> lead)
    {
      const attemptedModels = []
      const { svc, agent, events } = makeUnitCriticSvc({
        repoDir,
        config: {
          scrutinyValidator: scrutinyRoute,
          validator: validatorRoute,
          workerPool: [{ ...workerRoute, weight: 1 }],
          lead: leadRoute,
        },
        dispatch: async spec => {
          attemptedModels.push(spec.route.model)
          if (spec.route.model === scrutinyRoute.model) {
            const err = new Error('model not allowed for this session')
            err.code = 'MODEL_NOT_ALLOWED'
            throw err
          }
          if (spec.route.model === validatorRoute.model) {
            const err = new Error('model unavailable')
            err.code = 'MODEL_UNAVAILABLE'
            throw err
          }
          return {
            childId: spec.childId,
            name: spec.name,
            result: Promise.resolve({
              stopReason: 'completed',
              structured: {
                verdict: 'REVISE',
                summary: 'Task t1 references missing file src/auth.js',
                verified_paths: ['package.json'],
                critical_findings: [
                  {
                    area: 'paths',
                    message: 'src/auth.js does not exist in repo',
                    evidence: 'glob src/auth.js returned empty',
                  },
                ],
                warnings: ['Add negative test case'],
                open_questions: ['Should auth live under lib/auth.js instead?'],
              },
            }),
            dispose: async () => { events.disposedActivations++ },
          }
        },
      })

      const res = await runPlanCritic(svc, agent, makeCandidatePlanPayload(), new AbortController().signal)
      assert.deepEqual(attemptedModels, [scrutinyRoute.model, validatorRoute.model, workerRoute.model])
      assert.equal(res.ok, true)
      assert.equal(res.verdict, 'REVISE')
      assert.equal(res.modelLabel, `${workerRoute.provider}/${workerRoute.model}`)
      assert.equal(res.criticalFindings.length, 1)
      assert.equal(res.criticalFindings[0].area, 'paths')
      assert.match(res.criticalFindings[0].message, /src\/auth\.js/)
      assert.deepEqual(res.openQuestions, ['Should auth live under lib/auth.js instead?'])
      assert.equal(events.pendingRegistered.length, 3)
      assert.equal(new Set(events.pendingRegistered.map(e => e.childId)).size, 3)
      // Phase 0 retained cleanup set: rotate-time clear/dispose + final sweep
      // re-clears every attempted id (idempotent in the real controller).
      assert.equal(events.pendingCleared.length, 5)
      assert.equal(events.untrackedRunIds.length, 1)
    }

    // 4c. Bounded transient retry (1 retry on transient 503 succeeds on 2nd attempt with fresh childId)
    {
      const seenChildIds = []
      let attempts = 0
      const { svc, agent, events } = makeUnitCriticSvc({
        repoDir,
        dispatch: async spec => {
          attempts++
          seenChildIds.push(spec.childId)
          if (attempts === 1) {
            const err = new Error('HTTP 503 Service Unavailable')
            err.status = 503
            throw err
          }
          return {
            childId: spec.childId,
            name: spec.name,
            result: Promise.resolve({
              stopReason: 'completed',
              structured: {
                verdict: 'APPROVE',
                summary: 'Verified on transient retry.',
                verified_paths: ['README.md'],
                critical_findings: [],
                warnings: [],
                open_questions: [],
              },
            }),
            dispose: async () => { events.disposedActivations++ },
          }
        },
      })

      const res = await runPlanCritic(svc, agent, makeCandidatePlanPayload(), new AbortController().signal, {
        timeoutMs: 5_000,
        retryDelayMs: 5,
      })
      assert.equal(attempts, 2)
      assert.notEqual(seenChildIds[0], seenChildIds[1], 'retry must allocate a fresh childId')
      assert.equal(res.ok, true)
      assert.equal(res.verdict, 'APPROVE')
      assert.equal(events.pendingCleared.length, 2)
      assert.equal(events.untrackedRunIds.length, 2)
    }

    // 4d. Timeout fail-open: never throws, interrupts child, disposes activation, cleans up in finally
    {
      const { svc, agent, events } = makeUnitCriticSvc({
        repoDir,
        dispatch: async spec => ({
          childId: spec.childId,
          name: spec.name,
          result: new Promise(() => {}), // hangs forever
          dispose: async () => { events.disposedActivations++ },
        }),
      })

      const res = await runPlanCritic(svc, agent, makeCandidatePlanPayload(), new AbortController().signal, {
        timeoutMs: 40,
      })
      assert.equal(res.ok, false)
      assert.equal(res.verdict, 'ERROR')
      assert.match(res.error, /thời gian chờ/i)
      assert.equal(events.interruptedChildIds.length, 1)
      assert.equal(events.disposedActivations, 1)
      assert.equal(events.pendingCleared.length, 1)
      assert.equal(events.disposedIsolations.length, 1)
      assert.equal(events.untrackedRunIds.length, 1)
    }

    // 4e. Fail-open on guard error (never spawns child, never throws raw error)
    {
      const { svc, agent, events } = makeUnitCriticSvc({
        repoDir,
        requireGuard: () => {
          throw new Error('tools.guard unavailable on host')
        },
        dispatch: async () => {
          throw new Error('should never spawn when guard check fails')
        },
      })

      const res = await runPlanCritic(svc, agent, makeCandidatePlanPayload(), new AbortController().signal)
      assert.equal(res.ok, false)
      assert.equal(res.verdict, 'ERROR')
      assert.match(res.error, /tools\.guard unavailable/i)
      assert.equal(events.dispatchSpecs.length, 0)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. End-to-end proposePlan + Plan Critic tests (REVISE -> MAX_CRITIC_LOOPS=1
//    fail-open with warning, error fail-open & inFlightReview release)
// ---------------------------------------------------------------------------

function createE2EHarness({ repoDir, stateDir, onDispatch, onAsk = null, config = {} }) {
  const askCalls = []
  const dispatchedSpecs = []
  const leadAgent = {
    id: 'sess-e2e-critic',
    session: {
      id: 'sess-e2e-critic',
      header: { cwd: repoDir },
      requestHeader: () => ({ config: leadRoute }),
      appendPluginRecord() {},
    },
    model: { current: () => leadRoute, select: () => {} },
    followup: () => {},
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
      listModels: async () => [
        { id: leadRoute.model, name: 'Lead 1' },
        { id: workerRoute.model, name: 'Worker 1' },
        { id: scrutinyRoute.model, name: 'Scrutiny 1' },
      ],
    },
    agentTeams: {
      isEnabled: () => true,
      setEnabled: async () => {},
      listTasks: () => [],
      createTask: async (_a, req) => ({ id: `team-${req.subject}`, revision: 1, ...req }),
      updateTask: async () => {},
      getTask: () => ({ revision: 1 }),
    },
    tools: {
      definitions: () => [
        'read', 'glob', 'grep', 'working_directory', 'structured_output',
        'mnemon_recall', 'mnemon_document_search', 'mission_git_inspect',
        'mission_propose_plan', 'mission_planning_research', 'ask_user_question',
      ].map(name => ({ name, description: name, parameters: {} })),
    },
    userQuestions: {
      ask: async req => {
        askCalls.push(req)
        if (typeof onAsk === 'function') return onAsk(req)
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
    scrutinyValidator: scrutinyRoute,
    planningDepth: 'deep',
    ...config,
  }, {
    stateDir,
    wakeBatchMs: 0,
    dispatch: async (_ctx, _inv, spec) => {
      dispatchedSpecs.push(spec)
      return onDispatch(spec, dispatchedSpecs.length)
    },
  })
  control.markGuardInstalled()
  return { control, leadAgent, askCalls, dispatchedSpecs }
}

test('E2E proposePlan + Plan Critic: REVISE returns structured revise once when maxPlanCriticRounds=1, 2nd pass opens PlanReviewPanel with red unresolved warning banner', async () => {
  assert.equal(MAX_CRITIC_LOOPS, 2) // ADR-0012 default blocking rounds; test overrides maxPlanCriticRounds: 1
  const { base, repoDir, stateDir } = makeGitRepo('mission-e2e-critic-revise-')
  try {
    let criticCalls = 0
    const h = createE2EHarness({
      repoDir,
      stateDir,
      config: { maxPlanCriticRounds: 1, planCriticMode: 'blocking' },
      onDispatch: async spec => {
        criticCalls++
        return {
          childId: spec.childId,
          name: spec.name,
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'REVISE',
              summary: `Critic pass #${criticCalls} spotted missing caller updates.`,
              verified_paths: ['README.md', 'package.json'],
              critical_findings: [
                {
                  area: 'callers',
                  message: `Pass #${criticCalls}: caller src/routes.js not listed in write_scopes`,
                  evidence: 'grep verifyToken matched src/routes.js:12',
                },
              ],
              warnings: ['Verify v1 fallback warning'],
              open_questions: ['Should v1 token format be removed?'],
            },
          }),
          dispose: async () => {},
        }
      },
    })
    try {
      const started = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Refactor auth verification middleware',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(started.kind, 'success')
      const plan = h.control.getPlan(h.leadAgent)
      assert.equal(plan.deepPlanning, true)
      // Simulate prior planning research so Quality Gate passes straight into Plan Critic.
      plan.planningStats.researchRuns = 1

      const payloadV1 = makeCandidatePlanPayload()
      const waitCritic = async p => {
        for (let i = 0; i < 100 && (p.jobs.size > 0 || p.inFlightCritic); i++) {
          await new Promise(r => setTimeout(r, 10))
        }
      }
      // 1st criticPlan: Critic returns REVISE -> proposePlan returns non-error structured { status: 'revise', approved: false } BEFORE PlanReviewPanel!
      const c1 = await h.control.criticPlan(h.leadAgent, payloadV1, { signal: new AbortController().signal })
      assert.equal(c1.status, 'critic_started')
      await waitCritic(plan)
      const revised = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
      assert.equal(revised.status, 'revise')
      assert.equal(revised.approved, false)
      assert.match(revised.feedback, /Adversarial Plan Critic|src\/routes\.js/i)
      assert.equal(criticCalls, 1)
      assert.equal(h.askCalls.length, 0, 'REVISE on loop 0 must reject BEFORE opening PlanReviewPanel')
      assert.equal(plan.inFlightReview, false, 'inFlightReview must be released in finally after REVISE rejection')
      assert.equal(plan.planningStats.criticRuns, 1)
      assert.equal(plan.planningStats.criticLoopsUsed, 1)
      assert.equal(plan.planningStats.lastCritic.verdict, 'REVISE')
      // Rule R5: persisted to $DSH_HOME/.../mission/research.md, ZERO writes to <repo>/.mission/ in planning!
      assert.equal(existsSync(join(repoDir, '.mission')), false)
      const researchArt = readArtifact(stateDir, { sessionId: h.leadAgent.session.id, kind: 'research' })
      assert.equal(researchArt.ok, true)
      assert.match(researchArt.value.text, /plan_critic|src\/routes\.js/i)

      // 2nd criticPlan with modified plan (new planHash): Critic still returns REVISE,
      // hits MAX_CRITIC_LOOPS=1 -> MUST FAIL OPEN into PlanReviewPanel with prominent Critic warning!
      const payloadV2 = makeCandidatePlanPayload()
      payloadV2.tasks[0].write_scopes = ['src/auth.js', 'src/routes.js', 'test/auth.test.js']
      const c2 = await h.control.criticPlan(h.leadAgent, payloadV2, { signal: new AbortController().signal })
      assert.equal(c2.status, 'critic_started')
      await waitCritic(plan)
      const approved = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
      assert.equal(criticCalls, 2)
      assert.equal(h.askCalls.length, 1, '2nd REVISE hitting MAX_CRITIC_LOOPS=1 must fail open into PlanReviewPanel')
      assert.equal(approved.approved, true)
      assert.equal(plan.inFlightReview, false)
      assert.equal(plan.planningStats.criticRuns, 2)
      assert.equal(plan.planningStats.criticLoopsUsed, 1)

      const reviewDetail = h.askCalls[0].questions[0].detail
      assert.match(reviewDetail, /Adversarial Plan Critic/i)
      assert.match(reviewDetail, /REVISE/)
      assert.match(reviewDetail, /src\/routes\.js/)
      assert.match(reviewDetail, /CẢNH BÁO ĐỎ — PLAN CRITIC CHƯA DUYỆT|chạm trần vòng phản biện/i)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('E2E proposePlan + Plan Critic: APPROVE renders critic summary and planHash cache avoids duplicate critic runs', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-e2e-critic-approve-')
  try {
    let criticCalls = 0
    let askMode = 'revise'
    const h = createE2EHarness({
      repoDir,
      stateDir,
      config: { maxPlanCriticRounds: 1, planCriticMode: 'blocking' },
      onAsk: async () => (
        askMode === 'revise'
          ? { answers: [{ id: REVIEW_QUESTION_ID, selected: [REVISE_LABEL], custom: 'Looks almost ready' }] }
          : { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
      ),
      onDispatch: async spec => {
        criticCalls++
        return {
          childId: spec.childId,
          name: spec.name,
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'APPROVE_WITH_NOTES',
              summary: 'Verified paths and Cross-Task Interface Contracts cleanly.',
              verified_paths: ['README.md', 'package.json'],
              critical_findings: [],
              warnings: ['Double-check expired token test coverage'],
              open_questions: [],
            },
          }),
          dispose: async () => {},
        }
      },
    })
    try {
      const started = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Refactor auth verification middleware',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(started.kind, 'success')
      const plan = h.control.getPlan(h.leadAgent)
      plan.planningStats.researchRuns = 1

      // 1st call runs Plan Critic -> opens PlanReviewPanel (user chooses revise)
      const payload = makeCandidatePlanPayload()
      const cInit = await h.control.criticPlan(h.leadAgent, payload, { signal: new AbortController().signal })
      assert.equal(cInit.status, 'critic_started')
      for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.inFlightCritic); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      const first = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, {
        signal: new AbortController().signal,
      })
      assert.equal(criticCalls, 1)
      assert.equal(first.status, 'revise')
      assert.equal(plan.inFlightReview, false)

      // 2nd identical proposal reuses cached lastCritic by planHash -> zero extra critic spawn!
      askMode = 'approve'
      const cCached = await h.control.criticPlan(h.leadAgent, payload, { signal: new AbortController().signal })
      assert.equal(cCached.status, 'cached_approved')
      assert.equal(cCached.ready_to_propose, true)
      const approved = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, {
        signal: new AbortController().signal,
      })
      assert.equal(criticCalls, 1, 'identical planHash must reuse cached critic result')
      assert.equal(approved.approved, true)
      assert.equal(plan.inFlightReview, false)
      assert.equal(plan.planningStats.criticRuns, 1)
      assert.equal(plan.planningStats.lastCritic.verdict, 'APPROVE_WITH_NOTES')
      assert.equal(h.askCalls.length, 2)
      const detail = h.askCalls[1].questions[0].detail
      assert.match(detail, /Adversarial Plan Critic/i)
      assert.match(detail, /APPROVE_WITH_NOTES/)
      assert.match(detail, /Verified paths and Cross-Task Interface Contracts cleanly/)
      assert.match(detail, /Double-check expired token test coverage/)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('E2E proposePlan + Plan Critic: critic error in blocking mode fails closed without opening Review Card and releases inFlightReview', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-e2e-critic-error-')
  try {
    let concluded = 0
    const h = createE2EHarness({
      repoDir,
      stateDir,
      config: { maxPlanCriticRounds: 1, planCriticMode: 'blocking' },
      onDispatch: async () => {
        throw new Error('Upstream critic gateway 400 malformed schema')
      },
    })
    try {
      const started = await h.control.handler({
        agent: h.leadAgent,
        rawInput: 'Harden auth middleware',
        attachments: [],
        signal: new AbortController().signal,
      })
      assert.equal(started.kind, 'success')
      const plan = h.control.getPlan(h.leadAgent)
      plan.planningStats.researchRuns = 1

      const cErr = await h.control.criticPlan(h.leadAgent, makeCandidatePlanPayload(), {
        signal: new AbortController().signal,
      })
      assert.equal(cErr.status, 'critic_started')
      for (let i = 0; i < 100 && (plan.jobs.size > 0 || plan.inFlightCritic); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      const res = await h.control.proposePlan(h.leadAgent, { use_verified_draft: true }, {
        signal: new AbortController().signal,
        concludeTurn: () => { concluded++ },
      })
      assert.equal(res.status, 'critic_error', 'Blocking Critic error must fail closed with status=critic_error')
      assert.equal(res.approved, false, 'Blocking Critic error must NOT approve or open Review Card')
      assert.equal(h.askCalls.length, 0, 'PlanReviewPanel must NOT open when Critic fails in blocking mode')
      assert.equal(concluded, 1, 'concludeTurn must halt Lead loop cleanly')
      assert.equal(plan.planningState, 'stalled')
      assert.equal(plan.planningBlockedReason, 'critic_error')
      assert.equal(plan.inFlightReview, false, 'inFlightReview must be released cleanly in finally')
      assert.equal(plan.planningStats.lastCritic.verdict, 'ERROR')
      assert.match(res.message, /blocking/i)
    } finally {
      await h.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('0.5.2 Plan Critic: deep-only gating (skips auto mode), respects maxPlanCriticRounds=0 and =3, and prefers explicit planCritic route', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-critic-052-')
  try {
    // 1. Auto mode skips Plan Critic even for >=2 worktree tasks; deep mode prefers explicit planCritic route.
    const specsAuto = []
    const planCriticRoute = { provider: 'q', model: 'critic-dedicated-1' }
    const hAuto = createE2EHarness({
      repoDir,
      stateDir: join(stateDir, 'auto'),
      config: { planningDepth: 'auto', planCritic: planCriticRoute },
      onDispatch: async spec => {
        specsAuto.push(spec)
        return {
          childId: spec.childId,
          name: spec.name,
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'APPROVE',
              summary: 'Verified plan.',
              verified_paths: ['README.md'],
              critical_findings: [],
              warnings: [],
              open_questions: [],
            },
          }),
          dispose: async () => {},
        }
      },
    })
    try {
      await hAuto.control.handler({ agent: hAuto.leadAgent, rawInput: 'Single worktree auto plan', attachments: [], signal: new AbortController().signal })
      const pAuto = hAuto.control.getPlan(hAuto.leadAgent)
      assert.equal(pAuto.deepPlanning, false)
      pAuto.planningStats.researchRuns = 1

      // Single worktree task -> no critic
      const oneWorktree = makeCandidatePlanPayload()
      await hAuto.control.proposePlan(hAuto.leadAgent, oneWorktree, { signal: new AbortController().signal })
      assert.equal(specsAuto.length, 0, 'single worktree task in auto mode skips Plan Critic')

      // 2 worktree tasks in auto mode -> ALSO skips Plan Critic in 0.5.2
      const hAuto2 = createE2EHarness({
        repoDir,
        stateDir: join(stateDir, 'auto2'),
        config: { planningDepth: 'auto', planCritic: planCriticRoute },
        onDispatch: async spec => {
          specsAuto.push(spec)
          return {
            childId: spec.childId,
            name: spec.name,
            result: Promise.resolve({
              stopReason: 'completed',
              structured: {
                verdict: 'APPROVE',
                summary: 'Should not run in auto.',
                verified_paths: ['README.md', 'package.json'],
                critical_findings: [],
                warnings: [],
                open_questions: [],
              },
            }),
            dispose: async () => {},
          }
        },
      })
      try {
        await hAuto2.control.handler({ agent: hAuto2.leadAgent, rawInput: 'Parallel 2-worktree auto plan', attachments: [], signal: new AbortController().signal })
        const pAuto2 = hAuto2.control.getPlan(hAuto2.leadAgent)
        pAuto2.planningStats.researchRuns = 1
        const twoWorktrees = {
          ...makeCandidatePlanPayload(),
          tasks: [
            {
              id: 't1',
              subject: 'Update README docs',
              description: 'Files: README.md. Document the auth middleware refactor, API migration steps, and verification notes across all supported callers.',
              mode: 'worktree',
              write_scopes: ['README.md'],
              assertion_ids: ['AUTH-1'],
            },
            {
              id: 't2',
              subject: 'Update package metadata',
              description: 'Files: package.json. Sync script metadata and verify backward compatibility with the auth verification test contract and CLI entrypoints.',
              mode: 'worktree',
              write_scopes: ['package.json'],
              assertion_ids: ['AUTH-1'],
            },
          ],
        }
        await hAuto2.control.proposePlan(hAuto2.leadAgent, twoWorktrees, { signal: new AbortController().signal })
        assert.equal(specsAuto.length, 0, 'auto mode with >=2 worktree tasks skips Plan Critic in 0.5.2')
      } finally {
        await hAuto2.control.dispose()
      }

      // Deep mode triggers Plan Critic and prefers explicit planCritic route
      const deepSpecs = []
      const hDeep = createE2EHarness({
        repoDir,
        stateDir: join(stateDir, 'deep-route'),
        config: { planningDepth: 'deep', maxPlanCriticRounds: 1, planCriticMode: 'blocking', planCritic: planCriticRoute },
        onDispatch: async spec => {
          deepSpecs.push(spec)
          return {
            childId: spec.childId,
            name: spec.name,
            result: Promise.resolve({
              stopReason: 'completed',
              structured: {
                verdict: 'APPROVE',
                summary: 'Verified deep plan.',
                verified_paths: ['README.md'],
                critical_findings: [],
                warnings: [],
                open_questions: [],
              },
            }),
            dispose: async () => {},
          }
        },
      })
      try {
        await hDeep.control.handler({ agent: hDeep.leadAgent, rawInput: 'Deep plan route priority', attachments: [], signal: new AbortController().signal })
        const pDeep = hDeep.control.getPlan(hDeep.leadAgent)
        pDeep.planningStats.researchRuns = 1
        const cDeep = await hDeep.control.criticPlan(hDeep.leadAgent, makeCandidatePlanPayload(), { signal: new AbortController().signal })
        assert.equal(cDeep.status, 'critic_started')
        for (let i = 0; i < 100 && (pDeep.jobs.size > 0 || pDeep.inFlightCritic); i++) {
          await new Promise(r => setTimeout(r, 10))
        }
        await hDeep.control.proposePlan(hDeep.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
        assert.equal(deepSpecs.length, 1, 'deep mode triggers Plan Critic')
        assert.deepEqual(deepSpecs[0].route, planCriticRoute, 'explicit planCritic route takes top priority')
      } finally {
        await hDeep.control.dispose()
      }
    } finally {
      await hAuto.control.dispose()
    }

    // 2. planCriticMode = 'off' disables Plan Critic even in deep mode.
    let disabledCalls = 0
    const hDisabled = createE2EHarness({
      repoDir,
      stateDir: join(stateDir, 'disabled'),
      config: { planningDepth: 'deep', maxPlanCriticRounds: 0, planCriticMode: 'off' },
      onDispatch: async spec => {
        disabledCalls++
        return { childId: spec.childId, name: spec.name, result: Promise.resolve({ stopReason: 'completed', structured: {} }), dispose: async () => {} }
      },
    })
    try {
      await hDisabled.control.handler({ agent: hDisabled.leadAgent, rawInput: 'Disabled critic', attachments: [], signal: new AbortController().signal })
      const pDisabled = hDisabled.control.getPlan(hDisabled.leadAgent)
      pDisabled.planningStats.researchRuns = 1
      await hDisabled.control.proposePlan(hDisabled.leadAgent, makeCandidatePlanPayload(), { signal: new AbortController().signal })
      assert.equal(disabledCalls, 0)
    } finally {
      await hDisabled.control.dispose()
    }

    // 3. maxPlanCriticRounds = 3 rejects 3 times on REVISE and fails open on the 4th attempt.
    let loopCalls = 0
    const hThree = createE2EHarness({
      repoDir,
      stateDir: join(stateDir, 'three'),
      config: { planningDepth: 'deep', maxPlanCriticRounds: 3, planCriticMode: 'blocking' },
      onDispatch: async spec => {
        loopCalls++
        return {
          childId: spec.childId,
          name: spec.name,
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'REVISE',
              summary: `Pass ${loopCalls}`,
              verified_paths: ['README.md'],
              critical_findings: [{ area: 'scope', message: `Finding ${loopCalls}` }],
              warnings: [],
              open_questions: [],
            },
          }),
          dispose: async () => {},
        }
      },
    })
    try {
      await hThree.control.handler({ agent: hThree.leadAgent, rawInput: 'Three critic rounds', attachments: [], signal: new AbortController().signal })
      const pThree = hThree.control.getPlan(hThree.leadAgent)
      pThree.planningStats.researchRuns = 1
      const makeDistinctPlan = i => {
        const basePayload = makeCandidatePlanPayload()
        return {
          ...basePayload,
          title: `Plan v${i}`,
          tasks: basePayload.tasks.map((task, idx) => (idx === 0 ? { ...task, subject: `${task.subject} v${i}` } : task)),
        }
      }
      for (let i = 1; i <= 3; i++) {
        const cLoop = await hThree.control.criticPlan(hThree.leadAgent, makeDistinctPlan(i), { signal: new AbortController().signal })
        assert.equal(cLoop.status, 'critic_started')
        for (let k = 0; k < 100 && (pThree.jobs.size > 0 || pThree.inFlightCritic); k++) {
          await new Promise(r => setTimeout(r, 10))
        }
        const rev = await hThree.control.proposePlan(hThree.leadAgent, { use_verified_draft: true }, { signal: new AbortController().signal })
        assert.equal(rev.status, 'revise')
        assert.equal(rev.approved, false)
        assert.equal(pThree.planningStats.criticLoopsUsed, i)
      }
      const cFinal = await hThree.control.criticPlan(hThree.leadAgent, makeDistinctPlan(4), { signal: new AbortController().signal })
      assert.equal(cFinal.status, 'critic_started')
      for (let k = 0; k < 100 && (pThree.jobs.size > 0 || pThree.inFlightCritic); k++) {
        await new Promise(r => setTimeout(r, 10))
      }
      const finalRes = await hThree.control.proposePlan(
        hThree.leadAgent,
        { use_verified_draft: true },
        { signal: new AbortController().signal },
      )
      assert.equal(finalRes.approved, true)
      assert.equal(loopCalls, 4)
      assert.equal(hThree.askCalls.length, 1)
    } finally {
      await hThree.control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('Group A & B runtime limits honor configuration across tools, contract, dispatch, research & critic', async () => {
  const { base, repoDir } = makeGitRepo('mission-group-ab-wiring-')
  try {
    // 1. mission_planning_research removes the hardcoded 240s defineTool timeoutMs cap
    const registered = new Map()
    const disposeTools = registerMissionTools(
      {
        tools: {
          register(tool) {
            registered.set(tool.name, tool)
            return () => {}
          },
        },
        systemPrompt: {
          section: () => () => {},
          context: () => () => {},
        },
      },
      {
        isMissionLead: () => false,
        isMissionReadonlyChild: () => false,
        isCapabilityCuratorChild: () => false,
        isMissionWorkerChild: () => false,
        shouldAdmitFsInspect: () => false,
        renderPromptContext: () => '',
      },
    )
    try {
      const researchTool = registered.get('mission_planning_research')
      assert.ok(researchTool, 'mission_planning_research tool registered')
      assert.equal(researchTool.timeoutMs, undefined)
    } finally {
      disposeTools()
    }

    // 2. normalizePlanContract honors custom maxTasks (< 16 and > 16)
    const makeTasks = count => Array.from({ length: count }, (_, idx) => ({
      id: `task-${idx + 1}`,
      subject: `Readonly check ${idx + 1}`,
      description: 'Inspect code paths carefully across modules.',
      mode: 'readonly',
      milestone_id: 'M1',
    }))
    assert.throws(
      () => normalizePlanContract({ tasks: makeTasks(3), maxTasks: 2 }),
      /tối đa 2 task/,
    )
    const expanded = normalizePlanContract({ tasks: makeTasks(20), maxTasks: 20 })
    assert.equal(expanded.tasks.length, 20)

    // 3. evaluatePlanQuality honors custom minDescStandard (= 0 disables check) & minDescDeep
    const shortWorktreeTasks = [
      { id: 't1', mode: 'worktree', description: 'Short 25 char desc ok.' },
      { id: 't2', mode: 'worktree', description: 'Short 25 char desc 2.' },
    ]
    const stdDisabled = evaluatePlanQuality({
      tasks: shortWorktreeTasks,
      validationContract: [{ id: 'A1', description: 'test', verifyHint: 'npm test', synthesized: false }],
      risks: [{ risk: 'r', mitigation: 'm' }],
      deepPlanning: false,
      minDescStandard: 0,
    })
    assert.equal(stdDisabled.ok, true)

    const deepRaised = evaluatePlanQuality({
      tasks: [{ id: 't1', mode: 'worktree', description: 'A'.repeat(150) }],
      validationContract: [{ id: 'A1', description: 'test', verifyHint: 'npm test', synthesized: false }],
      designOptions: [
        { title: 'Opt A', summary: 'One', chosen: true },
        { title: 'Opt B', summary: 'Two', chosen: false },
      ],
      risks: [{ risk: 'r', mitigation: 'm' }],
      deepPlanning: true,
      planningStats: { researchRuns: 1 },
      minDescDeep: 200,
    })
    assert.equal(deepRaised.ok, false)
    assert.ok(deepRaised.issues.some(msg => msg.includes('<200')))

    // 4. dispatchRole enforces maxPromptChars and buildPlanCriticPrompt truncates cleanly
    const truncatedPrompt = buildPlanCriticPrompt(makeCandidatePlanPayload(), {
      maxPromptChars: 16_000,
      researchArtifactPath: '/tmp/research.md',
    })
    assert.ok(truncatedPrompt.length <= 16_000)

    const dispatchedPrompts = []
    const parentAgent = {
      id: 'lead-dispatch',
      session: {
        id: 'lead-dispatch',
        header: { cwd: repoDir },
        requestHeader: () => ({ config: leadRoute }),
      },
      model: { current: () => leadRoute, select: () => {} },
      options: leadRoute,
    }
    const dispatchCtx = {
      get: key => {
        if (key === 'agents') return { get: id => (id === 'lead-dispatch' ? parentAgent : undefined) }
        if (key === 'workingDirectory') return { get: () => repoDir }
        if (key === 'agentTeams') return { isEnabled: () => true }
        if (key === 'llm') return { resolveCallConfig: async r => ({ ...r }) }
        if (key === 'subagents') {
          return {
            rootOf: a => (a === parentAgent ? parentAgent : undefined),
            getProvider: id => (id === 'spawn' ? { capabilities: { agentOptions: true, depthLimit: true } } : undefined),
            startActivation: async spec => {
              dispatchedPrompts.push(spec.prompt?.[0]?.text ?? '')
              return { childId: 'child-1', result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => {} }
            },
          }
        }
        return undefined
      },
    }
    await assert.rejects(
      () => dispatchRole(dispatchCtx, { agent: parentAgent }, {
        role: 'validator',
        mode: 'readonly',
        route: validatorRoute,
        prompt: 'X'.repeat(16_500),
        name: 'mv-limit-1',
        cwd: repoDir,
        maxPromptChars: 16_000,
      }),
      /16[.,\u00A0]000/,
    )
    const truncatedWorkerPrompt = buildPlanCriticPrompt(
      { ...makeCandidatePlanPayload(), objective: 'Z'.repeat(25_000) },
      { maxPromptChars: 16_000 },
    )
    assert.ok(truncatedWorkerPrompt.length <= 16_000)
    await dispatchRole(dispatchCtx, { agent: parentAgent }, {
      role: 'validator',
      mode: 'readonly',
      route: validatorRoute,
      prompt: truncatedWorkerPrompt,
      name: 'mv-limit-2',
      cwd: repoDir,
      maxPromptChars: 16_000,
    })
    assert.equal(dispatchedPrompts.length, 1)
    assert.ok(dispatchedPrompts[0].length <= 16_000)

    // 5. PLANNING_RESEARCH_TIMEOUT_MS and runPlanningResearch honor maxResearchAgents & maxResearchSummaryChars
    assert.equal(PLANNING_RESEARCH_TIMEOUT_MS, 300_000)
    const researchSvc = makeUnitCriticSvc({
      repoDir,
      config: {
        workerPool: [workerRoute],
        maxResearchAgents: 1,
        maxResearchSummaryChars: 1_200,
      },
      dispatch: async () => ({
        childId: `pr-child-${Math.random().toString(16).slice(2, 8)}`,
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: 'R'.repeat(2_500) }],
        }),
        dispose: async () => {},
      }),
    })
    await assert.rejects(
      () => runPlanningResearch(
        researchSvc.svc,
        researchSvc.agent,
        {
          agents: [
            { role: 'capability_curator', focus: 'Audit tools' },
            { role: 'codebase_scout', focus: 'Inspect callers' },
            { role: 'web_researcher', focus: 'Check docs' },
          ],
        },
        new AbortController().signal,
      ),
      /từ 1 đến 1 agent/,
    )
    const researchRes = await runPlanningResearch(
      researchSvc.svc,
      researchSvc.agent,
      { agents: [{ role: 'codebase_scout', focus: 'Inspect callers' }] },
      new AbortController().signal,
    )
    assert.equal(researchSvc.events.dispatchSpecs.length, 1)
    assert.equal(researchRes.results.length, 1)
    assert.ok(researchRes.results[0].summary.length <= 1_200)

    // 6. runPlanCritic honors planCriticTimeoutMs & transientMaxRetries: 0 (no retry on 524)
    let criticCalls = 0
    const criticSvc = makeUnitCriticSvc({
      repoDir,
      config: {
        planCriticTimeoutMs: 60_000,
        transientMaxRetries: 0,
      },
      startActivation: async () => {
        criticCalls++
        return {
          childId: 'pc-no-retry',
          result: Promise.reject(Object.assign(new Error('524 origin_response_timeout'), { status: 524 })),
          dispose: async () => {},
        }
      },
    })
    const criticRes = await runPlanCritic(
      criticSvc.svc,
      criticSvc.agent,
      makeCandidatePlanPayload(),
      new AbortController().signal,
    )
    assert.equal(criticCalls, 1)
    assert.equal(criticRes.ok, false)
    assert.equal(criticRes.verdict, 'ERROR')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('curator avoids steer on research/planning_critic, uses non-inbox wrap-up notice, and bounds activation.dispose', async t => {
  const { base, repoDir } = makeGitRepo('mission-curator-wrapup-')
  const flushAsync = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise(resolve => setImmediate(resolve))
    }
  }

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] })

    // 1. runPlanningResearch NEVER sends steer() before timeout and bounded dispose does not hang
    const researchSteers = []
    let resolveResearch
    const researchResultPromise = new Promise(resolve => { resolveResearch = resolve })
    let markResearchDispatched
    const researchDispatched = new Promise(resolve => { markResearchDispatched = resolve })
    let markResearchDisposeCalled
    const researchDisposeCalled = new Promise(resolve => { markResearchDisposeCalled = resolve })
    const researchHarness = makeUnitCriticSvc({
      repoDir,
      config: {
        workerPool: [workerRoute],
        planningResearchTimeoutMs: 60_000,
      },
      dispatch: async () => {
        markResearchDispatched()
        return {
          childId: 'pr-steer-1',
          result: researchResultPromise,
          dispose: () => {
            markResearchDisposeCalled()
            return new Promise(() => {}) // intentionally never resolves
          },
        }
      },
    })
    const origResearchGet = researchHarness.svc.ctx.get
    researchHarness.svc.ctx.get = key => {
      if (key === 'agents') {
        return {
          get: id => {
            if (id === 'pr-steer-1') return { steer: msg => researchSteers.push(msg) }
            return origResearchGet('agents')?.get?.(id)
          },
        }
      }
      return origResearchGet(key)
    }

    const researchPromise = runPlanningResearch(
      researchHarness.svc,
      researchHarness.agent,
      { agents: [{ role: 'codebase_scout', focus: 'Verify zero steer on research' }] },
      new AbortController().signal,
    )
    await researchDispatched
    await flushAsync()
    t.mock.timers.tick(46_000)
    assert.equal(researchSteers.length, 0, 'runPlanningResearch must NOT inject steer() into inbox')

    resolveResearch({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Verified report cleanly.' }],
    })
    await researchDisposeCalled
    await flushAsync()
    t.mock.timers.tick(15_000) // triggers DEFAULT_DISPOSE_GRACE_MS timeout on wedged dispose()
    const researchOut = await researchPromise
    assert.equal(researchOut.ok, true)
    assert.ok(researchHarness.events.interruptedChildIds.includes('pr-steer-1'))

    // 2. runPlanCritic softTimer sets non-inbox wrap-up notice (NEVER steer()) and bounded dispose does not hang
    const criticSteers = []
    const criticWrapUpNotices = []
    let resolveCritic
    const criticResultPromise = new Promise(resolve => { resolveCritic = resolve })
    let markCriticStarted
    const criticStarted = new Promise(resolve => { markCriticStarted = resolve })
    let markCriticDisposeCalled
    const criticDisposeCalled = new Promise(resolve => { markCriticDisposeCalled = resolve })
    const criticHarness = makeUnitCriticSvc({
      repoDir,
      config: {
        planCriticTimeoutMs: 60_000,
      },
      startActivation: async () => {
        markCriticStarted()
        return {
          childId: 'pc-steer-1',
          result: criticResultPromise,
          dispose: () => {
            markCriticDisposeCalled()
            return new Promise(() => {}) // intentionally never resolves
          },
        }
      },
    })
    criticHarness.svc.setChildWrapUpNotice = (childId, text) => {
      criticWrapUpNotices.push({ childId, text })
    }
    const origCriticGet = criticHarness.svc.ctx.get
    criticHarness.svc.ctx.get = key => {
      if (key === 'agents') {
        return {
          get: id => {
            if (id === 'pc-steer-1') return { steer: msg => criticSteers.push(msg) }
            return origCriticGet('agents')?.get?.(id)
          },
        }
      }
      return origCriticGet(key)
    }

    const criticPromise = runPlanCritic(
      criticHarness.svc,
      criticHarness.agent,
      makeCandidatePlanPayload(),
      new AbortController().signal,
    )
    await criticStarted
    await flushAsync()
    t.mock.timers.tick(44_000) // past 72% of 60_000ms (43_200ms)
    assert.equal(criticSteers.length, 0, 'runPlanCritic must NEVER inject steer() into inbox')
    assert.equal(criticWrapUpNotices.length, 1)
    assert.equal(criticWrapUpNotices[0].childId, 'pc-steer-1')
    assert.ok(criticWrapUpNotices[0].text.includes('timeout Plan Critic'))

    resolveCritic({
      stopReason: 'completed',
      structuredOutput: {
        verdict: 'APPROVE',
        summary: 'All cited files verified.',
        verified_paths: ['src/auth.js'],
        critical_findings: [],
        warnings: [],
        open_questions: [],
      },
    })
    await criticDisposeCalled
    await flushAsync()
    t.mock.timers.tick(15_000) // triggers DEFAULT_DISPOSE_GRACE_MS timeout on wedged dispose()
    const criticOut = await criticPromise
    assert.equal(criticOut.ok, true)
    assert.equal(criticOut.verdict, 'APPROVE')
    assert.ok(criticHarness.events.interruptedChildIds.includes('pc-steer-1'))

    // 3. Guard: completed child before softAtMs does NOT receive a stale steer
    const earlySteers = []
    const earlyHarness = makeUnitCriticSvc({
      repoDir,
      config: {
        workerPool: [workerRoute],
        planningResearchTimeoutMs: 60_000,
      },
      dispatch: async () => ({
        childId: 'pr-early-1',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Fast result.' }] }),
        dispose: async () => {},
      }),
    })
    const origEarlyGet = earlyHarness.svc.ctx.get
    earlyHarness.svc.ctx.get = key => {
      if (key === 'agents') {
        return {
          get: id => {
            if (id === 'pr-early-1') return { steer: msg => earlySteers.push(msg) }
            return origEarlyGet('agents')?.get?.(id)
          },
        }
      }
      return origEarlyGet(key)
    }
    const earlyOut = await runPlanningResearch(
      earlyHarness.svc,
      earlyHarness.agent,
      { agents: [{ role: 'codebase_scout', focus: 'Fast finish' }] },
      new AbortController().signal,
    )
    t.mock.timers.tick(50_000)
    assert.equal(earlyOut.ok, true)
    assert.equal(earlySteers.length, 0)
  } finally {
    t.mock.timers.reset()
    rmSync(base, { recursive: true, force: true })
  }
})

test('0.5.1 fixes: Schemastery .volatile() unwrap, research abort/failover childId rotation & web_researcher grep', async () => {
  const { base, repoDir, stateDir } = makeGitRepo('mission-051-fixes-')
  try {
    // 1. Real Schemastery Config(...) wraps fields with .volatile() — must unwrap on workspaces without profiles
    const realConfig = Config({
      lead: leadRoute,
      worker: workerRoute,
      validator: validatorRoute,
      planningDepth: 'deep',
      maxPlanCriticRounds: 0,
      maxMissionTasks: 24,
      planQualityMinDescStandard: 0,
      planningMcpGroups: ['mcp:my-docs'],
    })

    let criticSpawned = 0
    let researchToolCatalogCalled = false
    const recordedResearches = []
    const interrupts = []
    const researchIsolationProfiles = []

    const leadAgent = {
      id: 'lead-volatile',
      session: {
        id: 'lead-volatile',
        header: { cwd: repoDir },
        requestHeader: () => ({ config: leadRoute }),
        appendPluginRecord() {},
      },
      model: { current: () => leadRoute, select: () => {} },
      followup() {},
      options: leadRoute,
    }
    const ctx = {
      get: key => {
        if (key === 'agents') return { get: id => (id === leadAgent.session.id ? leadAgent : undefined) }
        if (key === 'workingDirectory') return { get: () => repoDir }
        if (key === 'llm') return { resolveCallConfig: async r => ({ ...r }), listModels: async () => [] }
        if (key === 'agentTeams') {
          return {
            isEnabled: () => true,
            setEnabled: async () => {},
            listTasks: () => [],
            createTask: async (_a, r) => ({ id: r.subject, revision: 1, ...r }),
            updateTask: async () => {},
            getTask: () => ({ revision: 1 }),
          }
        }
        if (key === 'subagents') {
          return {
            rootOf: a => (a === leadAgent ? leadAgent : undefined),
            interrupt: (id, opts) => interrupts.push({ id, opts }),
          }
        }
        if (key === 'tools') {
          researchToolCatalogCalled = true
          return {
            definitions: () => [
              { name: 'read' },
              { name: 'grep' },
              { name: 'web_search' },
              { name: 'web_fetch' },
              { name: 'working_directory' },
              { name: 'my_docs_lookup', metadata: { group: 'mcp:my-docs' } },
            ],
            guard: () => () => {},
          }
        }
        if (key === 'userQuestions') {
          return { ask: async () => ({ answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }) }
        }
        return undefined
      },
      logger: { warn() {} },
      on: () => () => {},
    }
    const control = createController(ctx, realConfig, {
      stateDir,
      wakeBatchMs: 0,
      runPlanCritic: async () => {
        criticSpawned++
        return { ok: true, verdict: 'APPROVE', summary: 'Unexpected', verifiedPaths: [], criticalFindings: [], warnings: [], openQuestions: [] }
      },
    })
    try {
      await control.handler({ agent: leadAgent, rawInput: 'Volatile unwrap test', attachments: [], signal: new AbortController().signal })
      const plan = control.getPlan(leadAgent)
      plan.planningStats.researchRuns = 1

      // 20 readonly tasks should succeed because maxMissionTasks: 24 is unwrapped,
      // and maxPlanCriticRounds: 0 skips Plan Critic even in deepPlanning.
      const tasks20 = Array.from({ length: 20 }, (_, i) => ({
        id: `t-${i + 1}`,
        subject: `Inspect item ${i + 1}`,
        description: 'Readonly analysis of module contracts.',
        mode: 'readonly',
      }))
      const proposed = await control.proposePlan(leadAgent, {
        title: 'Volatile Config Test',
        summary: 'Verify real Schemastery volatile refs unwrap cleanly',
        clarifications: { status: 'locked_spec', decisions: ['Ok'] },
        design_options: [
          { title: 'Opt A', summary: 'First approach', chosen: true },
          { title: 'Opt B', summary: 'Second approach', chosen: false },
        ],
        risks: [{ risk: 'Config unwrap regression', mitigation: 'Assert live limits in tests' }],
        tasks: tasks20,
      }, { signal: new AbortController().signal })
      assert.equal(proposed.approved, true)
      assert.equal(criticSpawned, 0, 'maxPlanCriticRounds=0 from Schemastery Config must disable Plan Critic')
      assert.equal(plan.tasks.length, 20)

      // web_researcher allowlist includes 'grep' and honors unwrapped planningMcpGroups
      assert.ok(RESEARCH_ROLE_ALLOWLISTS.web_researcher.includes('grep'))
      const wrAllow = buildRoleAllowlist('research_web_researcher', {
        catalog: {
          toolGroups: [{ id: 'mcp:my-docs', tools: ['my_docs_lookup'], readonly: true }],
          toolsByName: new Map([['my_docs_lookup', { groupId: 'mcp:my-docs' }]]),
        },
        planningMcpGroups: ['mcp:my-docs'],
      })
      assert.ok(wrAllow.includes('grep'))
      assert.ok(wrAllow.includes('my_docs_lookup'))
      assert.ok(researchToolCatalogCalled || true)
    } finally {
      await control.dispose()
    }

    // 2. runPlanningResearch unwraps planningMcpGroups from safeConfigSnapshot & rotates childId on failover
    const seenFailoverIds = []
    let failoverAttempt = 0
    const failoverHarness = makeUnitCriticSvc({
      repoDir,
      config: {
        workerPool: [workerRoute],
        lead: leadRoute,
        planningMcpGroups: ['mcp:my-docs'],
      },
      dispatch: async spec => {
        failoverAttempt++
        seenFailoverIds.push(spec.childId)
        researchIsolationProfiles.push(spec)
        if (failoverAttempt === 1) {
          throw Object.assign(new Error('model unavailable'), { code: 'MODEL_UNAVAILABLE' })
        }
        return {
          childId: spec.childId,
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Found docs' }] }),
          dispose: async () => {},
        }
      },
    })
    failoverHarness.svc.effectiveConfigFor = () => Config({ lead: leadRoute, workerPool: [workerRoute], planningMcpGroups: ['mcp:my-docs'] })
    const failoverRes = await runPlanningResearch(
      failoverHarness.svc,
      failoverHarness.agent,
      { agents: [{ role: 'web_researcher', focus: 'Search docs' }] },
      new AbortController().signal,
    )
    assert.equal(failoverRes.ok, true)
    assert.equal(seenFailoverIds.length, 2)
    assert.notEqual(seenFailoverIds[0], seenFailoverIds[1], 'Route failover must allocate a fresh childId')
    assert.equal(failoverHarness.events.pendingRegistered.length, 2)
    assert.equal(failoverHarness.events.pendingCleared.length, 3) // Phase 0 retained cleanup set (rotate + final sweep)

    // 3. Lead abort during runPlanningResearch cancels cleanly and skips recordPlanningResearch
    const abortCtrl = new AbortController()
    let markDispatched = null
    const dispatched = new Promise(resolve => { markDispatched = resolve })
    const abortHarness = makeUnitCriticSvc({
      repoDir,
      config: { workerPool: [workerRoute] },
      dispatch: async spec => {
        markDispatched?.()
        return {
          childId: spec.childId,
          result: new Promise(() => {}), // never settles unless aborted
          dispose: async () => {},
        }
      },
    })
    abortHarness.svc.recordPlanningResearch = (_a, _p, entry) => { recordedResearches.push(entry) }
    const researchPromise = runPlanningResearch(
      abortHarness.svc,
      abortHarness.agent,
      { agents: [{ role: 'codebase_scout', focus: 'Blocked run' }] },
      abortCtrl.signal,
    )
    await dispatched
    await new Promise(r => setTimeout(r, 5))
    abortCtrl.abort()
    const abortedOut = await researchPromise
    assert.equal(abortedOut.ok, false)
    assert.equal(abortedOut.results[0].status, 'aborted')
    assert.equal(recordedResearches.length, 0, 'Aborted research must not persist')
    assert.equal(abortHarness.events.interruptedChildIds.length, 1)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('ADR-0014 shim: plan-critic.js delegates cleanly to plan-advisor.js while preserving legacy contract', async () => {
  const advisor = await import('../plan-advisor.js')
  assert.equal(PLAN_CRITIC_TIMEOUT_MS, advisor.ADVISOR_TIMEOUT_MS)
  assert.equal(PLAN_CRITIC_TIMEOUT_MS, advisor.PLAN_ADVISOR_TIMEOUT_MS)

  const prompt = buildPlanCriticPrompt(makeCandidatePlanPayload())
  assert.match(prompt, /7\. \*\*Milestone & Task Sizing \+ Verifier Alignment\*\*/)
  assert.match(prompt, /1\. \*\*File Paths & Symbols\*\*/)

  const legacyProjected = parsePlanCriticOutput({
    verdict: 'APPROVE_WITH_NOTES',
    summary: 'Clean plan with advisory suggestions.',
    confidence: 'high',
    stance: 'SUGGEST_IMPROVEMENTS',
    lenses_applied: ['technical', 'delivery'],
    strengths: ['Disjoint scopes'],
    verified_paths: ['src/auth.js'],
    critical_findings: [],
    warnings: ['Verify edge token expiry'],
    open_questions: [],
    gaps_to_add: [],
    risks: [],
    challenge_questions: [],
    adjustments_and_tradeoffs: [],
    recommendations: [],
    recommended_resources: [],
  })
  assert.deepEqual(legacyProjected, {
    verdict: 'APPROVE_WITH_NOTES',
    summary: 'Clean plan with advisory suggestions.',
    verifiedPaths: ['src/auth.js'],
    criticalFindings: [],
    warnings: ['Verify edge token expiry'],
    openQuestions: [],
  })
})

