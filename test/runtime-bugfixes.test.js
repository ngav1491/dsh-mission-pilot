import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const { importHostModule } = await import('../schema.js')
const dshTools = await importHostModule('@deepseek-ai/dsh-tools')
const { validateJsonSchemaValue } = dshTools

const { createController } = await import('../controller.js')
const { buildRoleAllowlist } = await import('../capabilities.js')
const {
  MISSION_POLICY,
  MISSION_PROPOSE_PLAN,
  buildPlanCallMarkdown,
  coerceDesignOptionsInput,
  registerMissionTools,
} = await import('../tools.js')
const {
  TRANSIENT_RETRY_DEFAULTS,
  cancellableSleep,
  classifyTransientUpstreamError,
  computeTransientRetryDelayMs,
} = await import('../worker-runner.js')

const CLOUDFLARE_524_MESSAGE =
  '524 {"type":"https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-524/",'
  + '"title":"Error 524: A timeout occurred","status":524,'
  + '"detail":"The origin web server did not return a complete response within the 120-second Proxy Read Timeout window.",'
  + '"error_code":524,"error_name":"origin_response_timeout","cloudflare_error":true,"retryable":true,"retry_after":120}'

const leadRoute = { provider: 'p', model: 'lead-m' }
const workerRouteA = { provider: 'p', model: 'worker-a' }
const workerRouteB = { provider: 'p', model: 'worker-b' }
const validatorRoute = { provider: 'p', model: 'val-m' }

function makeTempDir(prefix = 'mission-rtfix-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# test repo\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

function spillSubdir(sessionId) {
  return `session-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`
}

function makeHarness({
  cwd,
  stateDir,
  spillRoot = null,
  configOverrides = {},
  transientRetryOptions = { maxRetries: 2, baseDelayMs: 5, maxBackoffMs: 25, inStepMaxRetries: 2 },
  onDispatch = null,
} = {}) {
  const sessionId = 'lead-sess-rtfix'
  const logs = []
  const wakes = []
  const childRestrictCalls = new Map() // childId -> allow[]
  const childEventHandlers = new Map() // childId -> Map<eventName, fn[]>
  const dispatched = []

  const agent = {
    id: sessionId,
    session: { id: sessionId },
    options: { ...leadRoute },
    ctx: {
      tools: {
        view() { return { restrictableNames: new Set(allRestrictable) } },
        restrict() { return () => {} },
      },
      systemPrompt: {
        suppressRuntimeContext() { return () => {} },
        section() { return () => {} },
      },
      on() { return () => {} },
    },
    inbox: {
      remove() {},
      push() {},
    },
    send(msg) {
      wakes.push(msg)
    },
    followup(msg) {
      wakes.push(msg)
      return `msg-${wakes.length}`
    },
  }

  const allRestrictable = new Set([
    'read', 'read_image', 'glob', 'grep', 'write', 'edit',
    'bash', 'pwsh', 'bash_persistent', 'pwsh_persistent',
    'working_directory', 'structured_output',
    'mission_git_inspect', 'mission_fs_inspect',
    'mnemon_recall', 'mnemon_document_search', 'mnemon_related',
    'web_search', 'web_fetch',
  ])

  const makeChildAgent = (childId, childName) => {
    const handlers = new Map()
    childEventHandlers.set(childId, handlers)
    return {
      id: childId,
      name: childName,
      session: { id: childId },
      ctx: {
        tools: {
          view() {
            return { restrictableNames: new Set(allRestrictable) }
          },
          restrict({ allow }) {
            childRestrictCalls.set(childId, [...allow])
            return () => {}
          },
        },
        systemPrompt: {
          suppressRuntimeContext() { return () => {} },
          section() { return () => {} },
        },
        on(event, fn) {
          if (!handlers.has(event)) handlers.set(event, [])
          handlers.get(event).push(fn)
          return () => {
            const list = handlers.get(event)
            if (!list) return
            const idx = list.indexOf(fn)
            if (idx >= 0) list.splice(idx, 1)
          }
        },
      },
    }
  }

  const services = new Map([
    ['agents', { get: id => (id === sessionId ? agent : null) }],
    ['subagents', { rootOf: a => (a === agent ? agent : null), interrupt() {} }],
    ['workingDirectory', { get: () => cwd }],
    ['agentTeams', { isEnabled: () => true, setEnabled: async () => {} }],
    ['llm', {
      resolveCallConfig: async route => ({
        provider: route?.provider || leadRoute.provider,
        model: route?.model || leadRoute.model,
        ...(route?.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      }),
    }],
    ['tools', {
      definitions: () => [...allRestrictable].map(name => ({ name, description: name, parameters: {} })),
      view: () => ({ restrictableNames: new Set(allRestrictable) }),
    }],
    ['userQuestions', {
      ask: async ({ questions }) => ({
        answers: questions.map(q => ({
          id: q.id,
          selected: [q.options[0].label],
        })),
      }),
    }],
  ])
  if (spillRoot) {
    services.set('spillStore', { root: spillRoot })
  }

  const ctx = {
    get: key => services.get(key),
    logger: {
      info: msg => logs.push({ level: 'info', msg }),
      warn: msg => logs.push({ level: 'warn', msg }),
      error: msg => logs.push({ level: 'error', msg }),
    },
  }

  const config = {
    lead: leadRoute,
    worker: workerRouteA,
    validator: validatorRoute,
    validatorMode: 'dual',
    maxWorkers: 2,
    maxValidationRounds: 3,
    validationBudgetScope: 'milestone',
    workerTimeoutMs: 60_000,
    validatorTimeoutMs: 60_000,
    toolIsolation: 'strict',
    fsInspectFallback: 'always',
    repoMirrorMode: 'off',
    ...configOverrides,
  }

  let control
  const dispatch = async (_ctx, _inv, opts) => {
    const childId = opts.childId
    const childAgent = makeChildAgent(childId, opts.name)
    dispatched.push({ ...opts, childAgent })
    await control.onAgentCreated({ agent: childAgent })
    if (typeof onDispatch === 'function') {
      return onDispatch(opts, childAgent, dispatched.length)
    }
    return {
      childId,
      name: opts.name,
      dispose: async () => {},
      result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }),
    }
  }

  control = createController(ctx, config, {
    dispatch,
    stateDir,
    wakeBatchMs: 0,
    transientRetryOptions,
  })
  control.markGuardInstalled()

  const emitChildEvent = async (childId, eventName, payload) => {
    const list = childEventHandlers.get(childId)?.get(eventName) ?? []
    let result
    for (const fn of [...list]) {
      result = await fn(payload, async () => undefined)
    }
    return result
  }

  return {
    ctx,
    agent,
    sessionId,
    control,
    logs,
    wakes,
    dispatched,
    childRestrictCalls,
    childEventHandlers,
    emitChildEvent,
  }
}

async function startAndApproveMission(h, { tasks, design_options } = {}) {
  const startRes = await h.control.handler({
    agent: h.agent,
    rawInput: 'Test runtime bugfixes',
    signal: new AbortController().signal,
  })
  assert.equal(startRes.kind, 'success', `start mission failed: ${JSON.stringify(startRes)}`)
  const proposal = await h.control.proposePlan(h.agent, {
    title: 'Runtime Fix Plan',
    summary: 'Verify runtime behavior cleanly',
    ...(design_options !== undefined ? { design_options } : {}),
    tasks: tasks ?? [
      { id: 'ego-browse', subject: 'Browse docs', description: 'Read and summarize', mode: 'readonly' },
    ],
  }, {})
  assert.equal(proposal.approved, true)
  return h.control.getPlan(h.agent)
}

async function waitFor(predicate, { timeoutMs = 2_000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(r => setTimeout(r, stepMs))
  }
  return false
}

// ---------------------------------------------------------------------------
// 1. Bug 2 wiring: validator_user_testing allowShell gating + guard integration
// ---------------------------------------------------------------------------

test('Bug 2: buildRoleAllowlist hides pwsh/bash for non-isolated user_testing and exposes them only when isolated', async () => {
  const withoutShell = buildRoleAllowlist('validator_user_testing', {
    isGitReady: false,
    fsInspectActive: true,
    allowShell: false,
  })
  for (const shellTool of ['bash', 'pwsh', 'bash_persistent', 'pwsh_persistent', 'mission_git_inspect']) {
    assert.equal(withoutShell.includes(shellTool), false, `${shellTool} must be hidden when allowShell=false & non-Git`)
  }
  assert.equal(withoutShell.includes('mission_fs_inspect'), true)
  assert.equal(withoutShell.includes('read'), true)

  const withShell = buildRoleAllowlist('validator_user_testing', {
    isGitReady: true,
    fsInspectActive: false,
    allowShell: true,
  })
  for (const shellTool of ['bash', 'pwsh', 'bash_persistent', 'pwsh_persistent']) {
    assert.equal(withShell.includes(shellTool), true, `${shellTool} must be exposed when allowShell=true`)
  }

  // End-to-end non-Git readonly validation: user_testing receives allowShell=false (no pwsh exposed)
  // and guard still enforces strict read-only fail-closed if pwsh is called.
  const base = makeTempDir('bug2-nongit-')
  const ws = join(base, 'workspace')
  const stateDir = join(base, 'state')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'notes.md'), '# hello\n', 'utf8')

  let utAgent = null
  const h = makeHarness({
    cwd: ws,
    stateDir,
    onDispatch: async (opts, childAgent) => {
      if (opts.label.includes('user_testing')) {
        utAgent = childAgent
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: new Promise(resolve => {
            setTimeout(() => resolve({
              stopReason: 'completed',
              structured: {
                verdict: 'PASS',
                summary: 'Verified directly via read tools',
                blockers: [],
                notes: [],
                assertion_results: [],
                knowledge_notes: [],
              },
            }), 30)
          }),
        }
      }
      if (opts.label.includes('scrutiny')) {
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'PASS',
              summary: 'Scrutiny ok',
              blockers: [],
              notes: [],
              assertion_results: [],
              knowledge_notes: [],
            },
          }),
        }
      }
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done' }] }),
      }
    },
  })

  try {
    const plan = await startAndApproveMission(h)
    await h.control.dispatchTasks(h.agent, {})
    assert.equal(await waitFor(() => plan.tasks[0].status === 'completed'), true)

    await h.control.runValidator(h.agent, { candidateReport: 'All checks done.' })
    assert.equal(await waitFor(() => utAgent !== null), true)

    const utDispatch = h.dispatched.find(d => d.label.includes('user_testing'))
    assert.ok(utDispatch, 'user_testing validator should have been dispatched')
    const restrictedAllow = h.childRestrictCalls.get(utAgent.id)
    assert.ok(Array.isArray(restrictedAllow), 'tools.restrict should have been applied to user_testing child')
    for (const shellTool of ['pwsh', 'bash', 'pwsh_persistent', 'bash_persistent', 'mission_git_inspect']) {
      assert.equal(restrictedAllow.includes(shellTool), false, `${shellTool} must NOT be visible on non-isolated user_testing`)
    }
    assert.equal(restrictedAllow.includes('mission_fs_inspect'), true)
    assert.match(utDispatch.prompt, /Shell commands .* blocked/i)

    // Guard still blocks pwsh fail-closed if invoked directly while running,
    // and hint omits mission_git_inspect on non-Git workspace while mentioning mission_fs_inspect.
    const denial = h.control.checkToolGuard({
      name: 'pwsh',
      agent: utAgent,
      arguments: { command: 'Get-ChildItem' },
    })
    assert.equal(denial?.info?.code, 'MISSION_READONLY_DENIED')
    assert.match(denial?.reason ?? '', /mission_fs_inspect/)
    assert.doesNotMatch(denial?.reason ?? '', /mission_git_inspect/)

    assert.equal(await waitFor(() => plan.phase === 'executing' && plan.lastValidation?.verdict === 'PASS'), true)
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }

  // Also verify isolated Git worktree User Testing DOES expose pwsh/bash and allows read-only pwsh while blocking mutating pwsh.
  const gitBase = makeTempDir('bug2-git-isolated-')
  const repo = join(gitBase, 'repo')
  const gitStateDir = join(gitBase, 'state')
  mkdirSync(repo, { recursive: true })
  initGitRepo(repo)
  let isoUtAgent = null
  const hGit = makeHarness({
    cwd: repo,
    stateDir: gitStateDir,
    onDispatch: async (opts, childAgent) => {
      if (opts.label.includes('user_testing')) {
        isoUtAgent = childAgent
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: new Promise(resolve => {
            setTimeout(() => resolve({
              stopReason: 'completed',
              structured: {
                verdict: 'PASS',
                summary: 'User testing isolated ok',
                blockers: [],
                notes: [],
                assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'User testing verified updated README.md inside isolated integration worktree' }],
                knowledge_notes: [],
              },
            }), 40)
          }),
        }
      }
      if (opts.label.includes('scrutiny')) {
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'PASS',
              summary: 'Scrutiny ok',
              blockers: [],
              notes: [],
              assertion_results: [{ id: 'OBJ-AUTO-01', status: 'pass', evidence: 'Scrutiny verified README.md git diff cleanly matches objective' }],
              knowledge_notes: [],
            },
          }),
        }
      }
      // Worktree worker: commit a clean change inside write_scopes
      writeFileSync(join(opts.cwd, 'README.md'), '# updated\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: opts.cwd, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'update readme'], { cwd: opts.cwd, stdio: 'ignore' })
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Updated README' }] }),
      }
    },
  })
  try {
    const plan = await startAndApproveMission(hGit, {
      tasks: [{ id: 'edit-readme', subject: 'Update README', description: 'Edit README', mode: 'worktree', write_scopes: ['README.md'] }],
    })
    await hGit.control.dispatchTasks(hGit.agent, {})
    assert.equal(await waitFor(() => plan.tasks[0].status === 'completed'), true)
    await hGit.control.integrateTasks(hGit.agent, {})

    await hGit.control.runValidator(hGit.agent, { candidateReport: 'Integrated cleanly' })
    assert.equal(await waitFor(() => isoUtAgent !== null), true)
    const allow = hGit.childRestrictCalls.get(isoUtAgent.id)
    assert.equal(allow.includes('pwsh'), true, 'isolated user_testing MUST expose pwsh')
    assert.equal(allow.includes('bash'), true, 'isolated user_testing MUST expose bash')
    assert.equal(
      hGit.control.checkToolGuard({ name: 'pwsh', agent: isoUtAgent, arguments: { command: 'npm test *>$null' } }),
      undefined,
      'isolated user_testing MUST allow read-only pwsh',
    )
    assert.equal(
      hGit.control.checkToolGuard({ name: 'pwsh', agent: isoUtAgent, arguments: { command: 'Set-Content README.md "hacked"' } })?.info?.code,
      'MISSION_USER_TESTING_COMMAND_DENIED',
      'isolated user_testing MUST block mutating pwsh',
    )
    assert.equal(await waitFor(() => plan.phase === 'executing' && plan.lastValidation?.verdict === 'PASS'), true)
  } finally {
    await hGit.control.dispose()
    rmSync(gitBase, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. Bug 1 controller wiring: spill-file read-only allowance across Mission tree
// ---------------------------------------------------------------------------

test('Bug 1 wiring: controller passes Mission-tree spill context to executeFsInspect and guard while denying foreign sessions and list op', async () => {
  const base = makeTempDir('bug1-spill-')
  const ws = join(base, 'workspace')
  const stateDir = join(base, 'state')
  const spillRoot = join(base, 'dsh-spill-xzQkeP')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'app.txt'), 'workspace content\n', 'utf8')

  let releaseWorker
  let workerChild = null
  const h = makeHarness({
    cwd: ws,
    stateDir,
    spillRoot,
    onDispatch: async (opts, childAgent) => {
      workerChild = childAgent
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: new Promise(resolve => {
          releaseWorker = () => resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
        }),
      }
    },
  })

  try {
    await startAndApproveMission(h)
    await h.control.dispatchTasks(h.agent, {})
    assert.ok(workerChild, 'worker should be active')

    const leadSpillDir = join(spillRoot, spillSubdir(h.sessionId))
    const workerSpillDir = join(spillRoot, spillSubdir(workerChild.id))
    const foreignSpillDir = join(spillRoot, 'session-deadbeefcafe')
    mkdirSync(leadSpillDir, { recursive: true })
    mkdirSync(workerSpillDir, { recursive: true })
    mkdirSync(foreignSpillDir, { recursive: true })

    const leadSpillFile = join(leadSpillDir, '0b1ac85481b6-web_fetch.txt')
    const workerSpillFile = join(workerSpillDir, 'cbf0a3275a7b-web_fetch.txt')
    const foreignSpillFile = join(foreignSpillDir, '999999999999-web_fetch.txt')
    writeFileSync(leadSpillFile, 'lead fetched body line 1\n', 'utf8')
    writeFileSync(workerSpillFile, 'worker fetched body line 1\n', 'utf8')
    writeFileSync(foreignSpillFile, 'secret foreign session body\n', 'utf8')

    // Lead can read its own spill file and its Mission child's spill file via mission_fs_inspect.
    const leadOwnRead = await h.control.fsInspect(h.agent, { op: 'read', path: leadSpillFile })
    assert.equal(leadOwnRead.ok, true)
    assert.match(leadOwnRead.output, /lead fetched body line 1/)

    const leadChildRead = await h.control.fsInspect(h.agent, { op: 'read', path: workerSpillFile })
    assert.equal(leadChildRead.ok, true)
    assert.match(leadChildRead.output, /worker fetched body line 1/)

    // Child guard + fsInspect allow reading own & Lead spill files, deny foreign session & directory listing.
    assert.equal(
      h.control.checkToolGuard({
        name: 'mission_fs_inspect',
        agent: workerChild,
        arguments: { op: 'read', path: workerSpillFile },
      }),
      undefined,
    )
    assert.equal(
      h.control.checkToolGuard({
        name: 'mission_fs_inspect',
        agent: workerChild,
        arguments: { op: 'read', path: leadSpillFile },
      }),
      undefined,
    )
    const childReadRes = await h.control.fsInspect(workerChild, { op: 'read', path: workerSpillFile })
    assert.equal(childReadRes.ok, true)
    assert.match(childReadRes.output, /worker fetched body line 1/)

    // Foreign session spill file MUST be denied in both guard and fsInspect!
    assert.equal(
      h.control.checkToolGuard({
        name: 'mission_fs_inspect',
        agent: workerChild,
        arguments: { op: 'read', path: foreignSpillFile },
      })?.info?.code,
      'MISSION_READONLY_PATH_DENIED',
    )
    await assert.rejects(
      () => h.control.fsInspect(h.agent, { op: 'read', path: foreignSpillFile }),
      /nằm ngoài|workspace|spill/i,
    )

    // Directory enumeration (`list`) inside spill root MUST be denied!
    await assert.rejects(
      () => h.control.fsInspect(h.agent, { op: 'list', path: leadSpillDir }),
      /nằm ngoài|workspace|spill/i,
    )

    releaseWorker()
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. Bug 3: design_options schema, Lead prompt, alias & missing-title normalization
// ---------------------------------------------------------------------------

test('Bug 3: MISSION_POLICY, tools.js DSH schema, buildPlanCallMarkdown, and plan-review.js handle design_options drift cleanly and fail closed on malformed entries', async () => {
  // (a) Prompt documents exact required keys & concrete example
  assert.match(MISSION_POLICY, /design_options[\s\S]*title[\s\S]*summary[\s\S]*chosen/i)
  assert.match(MISSION_POLICY, /"title"\s*:\s*"/)
  assert.match(MISSION_POLICY, /risks.*risk.*mitigation/i)

  // (b) Inspect compiled DSH tool JSON Schema for mission_propose_plan
  const registered = new Map()
  const mockToolCtx = {
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
    },
    tools: {
      register: def => {
        registered.set(def.name, def)
        return () => {}
      },
      guard: () => () => {},
    },
  }
  const disposeTools = registerMissionTools(mockToolCtx, {
    isMissionLead: () => true,
    renderPromptContext: () => '',
    checkToolGuard: () => undefined,
  })
  try {
    const proposeDef = registered.get(MISSION_PROPOSE_PLAN)
    assert.ok(proposeDef?.parameters, 'mission_propose_plan compiled JSON schema must exist')

    // Exact user-reported shape: 3 design_options omitting .title while providing .summary/.pros/.cons/.chosen
    const missingTitleArgs = {
      title: 'Refactor auth',
      summary: 'Explore 3 auth options',
      design_options: [
        { summary: 'Use JWT access tokens with rotating refresh cookies. Keeps stateless API.', pros: ['Stateless'], cons: ['Revocation complexity'], chosen: true },
        { summary: 'Server-side opaque session store in Redis.', pros: ['Instant revoke'], cons: ['Stateful'] },
        { summary: 'Delegate completely to external OIDC provider.', pros: ['Zero auth code'], cons: ['Vendor lock-in'] },
      ],
      tasks: [{ id: 't1', subject: 'Audit auth', description: 'Check current auth flow', mode: 'readonly' }],
    }
    assert.deepEqual(
      validateJsonSchemaValue(proposeDef.parameters, missingTitleArgs, ''),
      [],
      'DSH schema must accept missing design_options[].title so handler can safely normalize it',
    )

    // Common LLM alias drift: name/label/option/description/recommended/selected/id
    const aliasArgs = {
      title: 'Cache layer',
      summary: 'Evaluate caching strategies',
      design_options: [
        { id: 'opt-1', name: 'In-memory LRU', description: 'Zero-dependency bounded LRU cache', recommended: true },
        { label: 'Disk SQLite', summary: 'Persistent local cache', selected: false },
        { option: 'No cache', summary: 'Compute on demand' },
      ],
      tasks: [{ id: 't1', subject: 'Design cache', description: 'Measure latency', mode: 'readonly' }],
    }
    assert.deepEqual(
      validateJsonSchemaValue(proposeDef.parameters, aliasArgs, ''),
      [],
      'DSH schema must accept documented compatibility aliases',
    )

    // Wrong types & undeclared extra keys STILL rejected at DSH schema boundary!
    const badTypeViolations = validateJsonSchemaValue(proposeDef.parameters, {
      ...missingTitleArgs,
      design_options: [{ title: 123, summary: 'bad' }],
    }, '')
    assert.ok(badTypeViolations.length > 0, 'non-string title must fail schema validation')

    const unknownKeyViolations = validateJsonSchemaValue(proposeDef.parameters, {
      ...missingTitleArgs,
      design_options: [{ title: 'A', summary: 'B', unknown_field: true }],
    }, '')
    assert.ok(unknownKeyViolations.some(v => /additionalProperties/i.test(v)), 'unknown keys must still fail closed')

    // buildPlanCallMarkdown renders normalized titles cleanly
    const mdMissingTitle = buildPlanCallMarkdown(missingTitleArgs)
    assert.match(mdMissingTitle, /✅ \*\*Use JWT access tokens with rotating refresh cookies\*\*:/)
    const mdAlias = buildPlanCallMarkdown(aliasArgs)
    assert.match(mdAlias, /✅ \*\*In-memory LRU\*\*: Zero-dependency bounded LRU cache/)
    assert.match(mdAlias, /\*\*Disk SQLite\*\*: Persistent local cache/)
  } finally {
    disposeTools()
  }

  // (c) End-to-end plan-review.js normalization + fail-closed checks
  const base = makeTempDir('bug3-plan-')
  const ws = join(base, 'workspace')
  const stateDir = join(base, 'state')
  mkdirSync(ws, { recursive: true })
  const h = makeHarness({ cwd: ws, stateDir })
  try {
    // Missing title -> derived clean title & stored in canonical plan.designOptions
    const plan = await startAndApproveMission(h, {
      design_options: [
        { summary: 'Option A: pure-Node scanner. Fast and zero deps.', pros: ['Zero deps'], cons: ['Slower than rg'], chosen: true },
        { name: 'Option B — Ripgrep', description: 'Shell out to system rg when present', recommended: false },
      ],
    })
    assert.equal(plan.designOptions.length, 2)
    assert.equal(plan.designOptions[0].title, 'Option A: pure-Node scanner')
    assert.equal(plan.designOptions[0].summary, 'Option A: pure-Node scanner. Fast and zero deps.')
    assert.equal(plan.designOptions[0].chosen, true)
    assert.equal(plan.designOptions[1].title, 'Option B — Ripgrep')
    assert.equal(plan.designOptions[1].summary, 'Shell out to system rg when present')
    assert.equal(plan.designOptions[1].chosen, false)

    // Malformed / empty entries MUST still fail closed with actionable guidance!
    assert.throws(() => coerceDesignOptionsInput([{}], { strict: true }), /title.*summary/i)
    assert.throws(() => coerceDesignOptionsInput([{ chosen: true }], { strict: true }), /title.*summary/i)
    assert.throws(() => coerceDesignOptionsInput([{ title: 'Only title' }], { strict: true }), /summary/i)
    assert.throws(() => coerceDesignOptionsInput(['not-an-object'], { strict: true }), /object/i)
    assert.throws(() => coerceDesignOptionsInput('not-an-array', { strict: true }), /mảng/i)
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. Bug 4: Transient upstream HTTP 524 retry, caps, backoff, cancel & budget
// ---------------------------------------------------------------------------

test('Bug 4a: classifyTransientUpstreamError & computeTransientRetryDelayMs classify 524/5xx/429/network accurately and cap retry_after', () => {
  const cf524 = classifyTransientUpstreamError(CLOUDFLARE_524_MESSAGE)
  assert.ok(cf524, 'Cloudflare 524 JSON must classify as transient')
  assert.equal(cf524.status, 524)
  assert.equal(cf524.errorName, 'origin_response_timeout')
  assert.equal(cf524.cloudflare, true)
  assert.equal(cf524.retryAfterMs, 120_000)
  assert.match(cf524.summary, /HTTP 524.*origin_response_timeout/i)

  // Respects retry_after up to maxBackoffMs (15s cap — never sleeps 120s!)
  assert.equal(
    computeTransientRetryDelayMs({ attempt: 1, retryAfterMs: 120_000 }),
    TRANSIENT_RETRY_DEFAULTS.maxBackoffMs,
  )
  assert.equal(
    computeTransientRetryDelayMs({ attempt: 1, retryAfterMs: 6_000 }),
    6_000,
  )
  // Refuses to sleep past remaining deadline
  assert.equal(
    computeTransientRetryDelayMs({ attempt: 1, retryAfterMs: 6_000, remainingDeadlineMs: 2_000 }),
    null,
  )

  // Other transient upstream/network failures
  for (const sample of [
    'HTTP 502 Bad Gateway',
    'Error 503 Service Unavailable',
    '504 Gateway Timeout',
    '429 Too Many Requests',
    new Error('read ECONNRESET'),
    Object.assign(new Error('socket timeout'), { code: 'ETIMEDOUT' }),
    { message: 'upstream hiccup', retryable: true },
    { code: 'SERVER', status: 524, message: 'origin timeout' },
  ]) {
    assert.ok(classifyTransientUpstreamError(sample), `expected transient match for ${JSON.stringify(sample)}`)
  }

  // Non-transient errors MUST return null
  for (const sample of [
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
    Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }),
    '401 Unauthorized: invalid api key',
    '403 Forbidden',
    '400 Bad Request',
    '413 Payload Too Large',
    { code: 'AUTH', status: 401, message: 'bad key' },
    { code: 'QUOTA', status: 402, message: 'quota exceeded' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' },
    { code: 'MISSION_READONLY_DENIED', message: 'denied' },
    { code: 'NO_ADAPTER', message: 'missing route' },
    new TypeError('Cannot read properties of undefined'),
  ]) {
    assert.equal(classifyTransientUpstreamError(sample), null, `must NOT classify as transient: ${JSON.stringify(sample)}`)
  }
})

test('Bug 4b: Worker (ego-browse) recovers automatically from Cloudflare 524 captured via agent/error without degrading Worker Pool tier', async () => {
  const base = makeTempDir('bug4-worker-recover-')
  const ws = join(base, 'workspace')
  const stateDir = join(base, 'state')
  mkdirSync(ws, { recursive: true })

  let attempts = 0
  let h
  h = makeHarness({
    cwd: ws,
    stateDir,
    configOverrides: {
      workerPool: [
        { provider: workerRouteA.provider, model: workerRouteA.model, weight: 2 },
        { provider: workerRouteB.provider, model: workerRouteB.model, weight: 1 },
      ],
    },
    onDispatch: async (opts, childAgent) => {
      attempts++
      if (attempts === 1) {
        // Simulate real DSH local subagent failure: `agent/error` carries the 524 payload,
        // while `captureLocalResult` returns `{ stopReason: 'error', output: [] }`!
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: new Promise(resolve => {
            setTimeout(async () => {
              await h.emitChildEvent(childAgent.id, 'agent/error', {
                agent: childAgent,
                turn: 1,
                step: 1,
                error: new Error(CLOUDFLARE_524_MESSAGE),
              })
              resolve({ stopReason: 'error', output: [] })
            }, 5)
          }),
        }
      }
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: 'ego-browse succeeded on retry' }],
        }),
      }
    },
  })

  try {
    const plan = await startAndApproveMission(h)
    await h.control.dispatchTasks(h.agent, {})
    assert.equal(await waitFor(() => plan.tasks[0].status === 'completed'), true)
    assert.equal(attempts, 2, 'should retry once after 524 and succeed on attempt 2')
    assert.equal(Object.keys(plan.poolDegraded ?? {}).length, 0, 'transient 524 must NOT permanently degrade Worker Pool tier')
    assert.match(plan.tasks[0].lastSummary, /ego-browse succeeded on retry/)
    assert.ok(h.logs.some(l => /524|origin_response_timeout/i.test(l.msg) && /thử lại/i.test(l.msg)))
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Bug 4c: Worker transient 524 retries are strictly bounded (maxRetries=2 -> 3 attempts max) and report clean structured error on exhaustion', async () => {
  const base = makeTempDir('bug4-worker-cap-')
  const ws = join(base, 'workspace')
  const stateDir = join(base, 'state')
  mkdirSync(ws, { recursive: true })

  let attempts = 0
  const h = makeHarness({
    cwd: ws,
    stateDir,
    transientRetryOptions: { maxRetries: 2, baseDelayMs: 5, maxBackoffMs: 15 },
    onDispatch: async opts => {
      attempts++
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: Promise.resolve({
          stopReason: 'error',
          diagnostic: CLOUDFLARE_524_MESSAGE,
          output: [],
        }),
      }
    },
  })

  try {
    const plan = await startAndApproveMission(h)
    await h.control.dispatchTasks(h.agent, {})
    assert.equal(await waitFor(() => plan.tasks[0].status === 'failed' && plan.jobs.size === 0), true)
    assert.equal(attempts, 3, 'initial attempt + 2 bounded retries = 3 total attempts')
    assert.match(plan.tasks[0].lastError, /2\/2/)
    assert.match(plan.tasks[0].lastError, /HTTP 524.*origin_response_timeout/i)
    assert.equal(Object.keys(plan.poolDegraded ?? {}).length, 0)
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Bug 4d: /mission pause aborts Worker transient retry backoff immediately with zero dangling sleep or extra dispatch', async () => {
  const base = makeTempDir('bug4-cancel-backoff-')
  const ws = join(base, 'workspace')
  const stateDir = join(base, 'state')
  mkdirSync(ws, { recursive: true })

  let attempts = 0
  const h = makeHarness({
    cwd: ws,
    stateDir,
    transientRetryOptions: { maxRetries: 2, baseDelayMs: 10_000, maxBackoffMs: 15_000 },
    onDispatch: async opts => {
      attempts++
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: Promise.resolve({
          stopReason: 'error',
          diagnostic: CLOUDFLARE_524_MESSAGE,
          output: [],
        }),
      }
    },
  })

  try {
    const plan = await startAndApproveMission(h)
    await h.control.dispatchTasks(h.agent, {})

    // Wait until retry job enters backoff state (`state: 'retrying'`)
    assert.equal(
      await waitFor(() => [...plan.jobs].some(j => j.state === 'retrying')),
      true,
      'retry job should enter retrying state during backoff',
    )
    const live = h.control.getLiveActivity(h.sessionId)
    assert.ok(live.activeJobs.some(j => j.state === 'retrying' && j.retryAttempt === 1 && /524/.test(j.lastTransientError || '')))

    const pauseStarted = Date.now()
    await h.control.handler({ agent: h.agent, rawInput: 'pause', signal: new AbortController().signal })
    assert.equal(await waitFor(() => plan.jobs.size === 0, { timeoutMs: 1_000 }), true)
    const elapsed = Date.now() - pauseStarted
    assert.ok(elapsed < 1_000, `pause must cancel 10s backoff immediately (took ${elapsed}ms)`)
    assert.equal(attempts, 1, 'no second worker dispatch after pause')
    assert.equal(plan.tasks[0].status, 'failed')
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Bug 4e: Validator transient 524 retries within the SAME ADR-0001 attempt without burning extra validation budget', async () => {
  const base = makeTempDir('bug4-validator-budget-')
  const ws = join(base, 'workspace')
  const stateDir = join(base, 'state')
  mkdirSync(ws, { recursive: true })

  let scrutinyAttempts = 0
  let utAttempts = 0
  const h = makeHarness({
    cwd: ws,
    stateDir,
    transientRetryOptions: { maxRetries: 2, baseDelayMs: 5, maxBackoffMs: 15 },
    onDispatch: async opts => {
      if (opts.label.includes('scrutiny')) {
        scrutinyAttempts++
        if (scrutinyAttempts === 1) {
          return {
            childId: opts.childId,
            name: opts.name,
            dispose: async () => {},
            result: Promise.resolve({
              stopReason: 'error',
              diagnostic: CLOUDFLARE_524_MESSAGE,
              output: [],
            }),
          }
        }
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'PASS',
              summary: 'Scrutiny passed on transient retry',
              blockers: [],
              notes: [],
              assertion_results: [],
              knowledge_notes: [],
            },
          }),
        }
      }
      if (opts.label.includes('user_testing')) {
        utAttempts++
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'PASS',
              summary: 'User testing passed',
              blockers: [],
              notes: [],
              assertion_results: [],
              knowledge_notes: [],
            },
          }),
        }
      }
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
      }
    },
  })

  try {
    const plan = await startAndApproveMission(h)
    await h.control.dispatchTasks(h.agent, {})
    assert.equal(await waitFor(() => plan.tasks[0].status === 'completed'), true)

    await h.control.runValidator(h.agent, { candidateReport: 'Ready for validation' })
    assert.equal(await waitFor(() => plan.phase === 'executing' && plan.lastValidation?.verdict === 'PASS'), true)
    assert.equal(scrutinyAttempts, 2, 'Scrutiny should retry once on 524 and succeed')
    assert.equal(utAttempts, 1, 'User Testing should run after Scrutiny recovers')
    assert.equal(plan.attemptsRun, 1, 'ADR-0001: transient retry MUST NOT burn a second validation attempt')
    assert.equal(plan.roundsUsed, 1)
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }

  // Also test Validator 524 exhaustion: bounded at 3 attempts (initial + 2 retries), settles ERROR consuming 1 budget attempt!
  const exBase = makeTempDir('bug4-validator-exhaust-')
  const exWs = join(exBase, 'workspace')
  const exStateDir = join(exBase, 'state')
  mkdirSync(exWs, { recursive: true })
  let exScrutinyAttempts = 0
  const hEx = makeHarness({
    cwd: exWs,
    stateDir: exStateDir,
    transientRetryOptions: { maxRetries: 2, baseDelayMs: 5, maxBackoffMs: 15 },
    onDispatch: async opts => {
      if (opts.label.includes('scrutiny')) {
        exScrutinyAttempts++
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: Promise.resolve({
            stopReason: 'error',
            diagnostic: CLOUDFLARE_524_MESSAGE,
            output: [],
          }),
        }
      }
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
      }
    },
  })
  try {
    const plan = await startAndApproveMission(hEx)
    await hEx.control.dispatchTasks(hEx.agent, {})
    assert.equal(await waitFor(() => plan.tasks[0].status === 'completed'), true)
    await hEx.control.runValidator(hEx.agent, { candidateReport: 'Ready' })
    assert.equal(await waitFor(() => plan.phase === 'executing' && plan.lastValidation?.verdict === 'ERROR'), true)
    assert.equal(exScrutinyAttempts, 3, 'Validator must stop after initial + 2 retries')
    assert.equal(plan.attemptsRun, 1, 'Exhausted transient retries still consume only 1 ADR-0001 attempt')
    assert.equal(plan.roundsUsed, 0)
    assert.ok(plan.lastValidation.blockers.some(b => /2\/2/.test(b) && /HTTP 524.*origin_response_timeout/i.test(b)))
  } finally {
    await hEx.control.dispose()
    rmSync(exBase, { recursive: true, force: true })
  }
})

test('Bug 4f: child agent/request-error hook rescues 524 with retry_after=120s when dsh-llm-retry gives up, stays bounded, and respects abort', async () => {
  const base = makeTempDir('bug4-instep-')
  const ws = join(base, 'workspace')
  const stateDir = join(base, 'state')
  mkdirSync(ws, { recursive: true })

  let releaseWorker
  let childAgentRef = null
  const h = makeHarness({
    cwd: ws,
    stateDir,
    transientRetryOptions: { maxRetries: 2, baseDelayMs: 5, maxBackoffMs: 15, inStepMaxRetries: 2, inStepMaxTotalPerChild: 4 },
    onDispatch: async (opts, childAgent) => {
      childAgentRef = childAgent
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: new Promise(resolve => {
          releaseWorker = () => resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] })
        }),
      }
    },
  })

  try {
    await startAndApproveMission(h)
    await h.control.dispatchTasks(h.agent, {})
    assert.ok(childAgentRef)

    const ctrl = new AbortController()
    const failure524 = {
      message: CLOUDFLARE_524_MESSAGE,
      code: 'SERVER',
      status: 524,
      providerRetryAfterMs: 120_000,
    }
    const r1 = await h.emitChildEvent(childAgentRef.id, 'agent/request-error', {
      agent: childAgentRef,
      turn: 1,
      step: 5,
      provider: 'p',
      failure: failure524,
      signal: ctrl.signal,
    })
    assert.deepEqual(r1, { kind: 'retry' }, 'attempt 1 should be rescued in-step')

    const r2 = await h.emitChildEvent(childAgentRef.id, 'agent/request-error', {
      agent: childAgentRef,
      turn: 1,
      step: 5,
      provider: 'p',
      failure: failure524,
      signal: ctrl.signal,
    })
    assert.deepEqual(r2, { kind: 'retry' }, 'attempt 2 should be rescued in-step')

    // Attempt 3 on same step exceeds inStepMaxRetries (2) -> stops retrying!
    const r3 = await h.emitChildEvent(childAgentRef.id, 'agent/request-error', {
      agent: childAgentRef,
      turn: 1,
      step: 5,
      provider: 'p',
      failure: failure524,
      signal: ctrl.signal,
    })
    assert.equal(r3, undefined, 'attempt 3 on same step MUST NOT retry beyond inStepMaxRetries')

    // Non-transient 401 on a fresh step -> never retried!
    const rAuth = await h.emitChildEvent(childAgentRef.id, 'agent/request-error', {
      agent: childAgentRef,
      turn: 1,
      step: 6,
      provider: 'p',
      failure: { message: '401 Unauthorized', code: 'AUTH', status: 401 },
      signal: ctrl.signal,
    })
    assert.equal(rAuth, undefined)

    // Aborted signal -> immediately stops without sleeping!
    ctrl.abort()
    const rAborted = await h.emitChildEvent(childAgentRef.id, 'agent/request-error', {
      agent: childAgentRef,
      turn: 1,
      step: 7,
      provider: 'p',
      failure: failure524,
      signal: ctrl.signal,
    })
    assert.equal(rAborted, undefined)

    // cancellableSleep aborts immediately too
    const abortCtrl = new AbortController()
    const sleepPromise = cancellableSleep(30_000, abortCtrl.signal)
    abortCtrl.abort()
    assert.equal(await sleepPromise, false)

    releaseWorker()
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Bug 4g (audit #3): /mission pause and controller.dispose() cancel 10s in-step agent/request-error backoff immediately', async () => {
  // Sub-case 1: /mission pause wakes in-step backoff on an already-activated worker (< 1s)
  const baseA = makeTempDir('bug4-instep-pause-')
  const wsA = join(baseA, 'workspace')
  const stateDirA = join(baseA, 'state')
  mkdirSync(wsA, { recursive: true })
  let releaseWorkerA
  let childRefA = null
  const hA = makeHarness({
    cwd: wsA,
    stateDir: stateDirA,
    transientRetryOptions: { maxRetries: 2, baseDelayMs: 10_000, maxBackoffMs: 15_000, inStepMaxRetries: 2 },
    onDispatch: async (opts, childAgent) => {
      childRefA = childAgent
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: new Promise(resolve => {
          releaseWorkerA = () => resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] })
        }),
      }
    },
  })
  try {
    await startAndApproveMission(hA)
    await hA.control.dispatchTasks(hA.agent, {})
    assert.ok(childRefA)

    const ctrl = new AbortController()
    const started = Date.now()
    const retryPromise = hA.emitChildEvent(childRefA.id, 'agent/request-error', {
      agent: childRefA,
      turn: 1,
      step: 2,
      provider: 'p',
      failure: { message: CLOUDFLARE_524_MESSAGE, code: 'SERVER', status: 524, providerRetryAfterMs: 120_000 },
      signal: ctrl.signal,
    })
    await new Promise(r => setTimeout(r, 25))
    await hA.control.handler({ agent: hA.agent, rawInput: 'pause', signal: new AbortController().signal })
    const res = await retryPromise
    const elapsed = Date.now() - started
    assert.equal(res, undefined, 'pause must cancel in-step retry instead of returning { kind: "retry" }')
    assert.ok(elapsed < 1_000, `/mission pause must wake 10s in-step backoff immediately (took ${elapsed}ms)`)
    releaseWorkerA()
  } finally {
    await hA.control.dispose()
    rmSync(baseA, { recursive: true, force: true })
  }

  // Sub-case 2: controller.dispose() wakes in-step backoff even for a child not in plan.jobs (e.g. planning researcher)
  const baseB = makeTempDir('bug4-instep-dispose-')
  const wsB = join(baseB, 'workspace')
  const stateDirB = join(baseB, 'state')
  mkdirSync(wsB, { recursive: true })
  let releaseWorkerB
  let childRefB = null
  const hB = makeHarness({
    cwd: wsB,
    stateDir: stateDirB,
    transientRetryOptions: { maxRetries: 2, baseDelayMs: 10_000, maxBackoffMs: 15_000, inStepMaxRetries: 2 },
    onDispatch: async (opts, childAgent) => {
      childRefB = childAgent
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: new Promise(resolve => {
          releaseWorkerB = () => resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] })
        }),
      }
    },
  })
  try {
    const planB = await startAndApproveMission(hB)
    await hB.control.dispatchTasks(hB.agent, {})
    assert.ok(childRefB)
    // Remove from plan.jobs to simulate a planning researcher not tracked in plan.jobs
    planB.jobs.clear()

    const ctrl = new AbortController()
    const started = Date.now()
    const retryPromise = hB.emitChildEvent(childRefB.id, 'agent/request-error', {
      agent: childRefB,
      turn: 1,
      step: 1,
      provider: 'p',
      failure: { message: CLOUDFLARE_524_MESSAGE, code: 'SERVER', status: 524 },
      signal: ctrl.signal,
    })
    await new Promise(r => setTimeout(r, 25))
    await hB.control.dispose()
    const res = await retryPromise
    const elapsed = Date.now() - started
    assert.equal(res, undefined, 'dispose() must cancel in-step retry immediately')
    assert.ok(elapsed < 1_000, `dispose() must wake 10s in-step backoff immediately (took ${elapsed}ms)`)
    releaseWorkerB()
  } finally {
    rmSync(baseB, { recursive: true, force: true })
  }
})

test('Bug 4h (audit #4): pre-activation transient 524 retry re-registers child isolation after onAgentCreated already fired (Worker & Validator)', async () => {
  const base = makeTempDir('bug4-preact-iso-')
  const ws = join(base, 'workspace')
  const stateDir = join(base, 'state')
  mkdirSync(ws, { recursive: true })

  let workerDispatchCalls = 0
  let scrutinyDispatchCalls = 0
  let workerRestrictInvocations = 0
  let scrutinyRestrictInvocations = 0
  const h = makeHarness({
    cwd: ws,
    stateDir,
    transientRetryOptions: { maxRetries: 2, baseDelayMs: 5, maxBackoffMs: 15 },
    onDispatch: async (opts, childAgent) => {
      if (opts.label.includes('scrutiny')) {
        scrutinyDispatchCalls++
        if (h.childRestrictCalls.has(childAgent.id)) scrutinyRestrictInvocations++
        h.childRestrictCalls.delete(childAgent.id)
        if (scrutinyDispatchCalls === 1) {
          throw new Error(CLOUDFLARE_524_MESSAGE)
        }
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'PASS',
              summary: 'Scrutiny ok after pre-activation retry',
              blockers: [],
              notes: [],
              assertion_results: [],
              knowledge_notes: [],
            },
          }),
        }
      }
      if (opts.label.includes('user_testing')) {
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'PASS',
              summary: 'UT ok',
              blockers: [],
              notes: [],
              assertion_results: [],
              knowledge_notes: [],
            },
          }),
        }
      }
      workerDispatchCalls++
      if (h.childRestrictCalls.has(childAgent.id)) workerRestrictInvocations++
      h.childRestrictCalls.delete(childAgent.id)
      if (workerDispatchCalls === 1) {
        throw new Error(CLOUDFLARE_524_MESSAGE)
      }
      return {
        childId: opts.childId,
        name: opts.name,
        dispose: async () => {},
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Worker ok after pre-activation retry' }] }),
      }
    },
  })

  try {
    const plan = await startAndApproveMission(h)
    await h.control.dispatchTasks(h.agent, {})
    assert.equal(await waitFor(() => plan.tasks[0].status === 'completed'), true)
    assert.equal(workerDispatchCalls, 2)
    assert.equal(workerRestrictInvocations, 2, 'Worker isolation MUST be re-applied on pre-activation transient retry')

    await h.control.runValidator(h.agent, { candidateReport: 'Ready' })
    assert.equal(await waitFor(() => plan.phase === 'executing' && plan.lastValidation?.verdict === 'PASS'), true)
    assert.equal(scrutinyDispatchCalls, 2)
    assert.equal(scrutinyRestrictInvocations, 2, 'Validator isolation MUST be re-applied on pre-activation transient retry')
  } finally {
    await h.control.dispose()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Bug 1 wiring (audit #5): onAgentCreated records child session.header.id so spill files hashed from header.id are readable across Mission tree', async () => {
  const headerSessionId = 'canonical-header-session-id-999'
  const base2 = makeTempDir('bug1-header-id2-')
  const ws2 = join(base2, 'workspace')
  const stateDir2 = join(base2, 'state')
  const spillRoot2 = join(base2, 'dsh-spill-hdr002')
  mkdirSync(ws2, { recursive: true })
  let release2
  let childRef2 = null
  const sessionId2 = 'lead-sess-hdr2'
  const allRestrictable2 = new Set(['read', 'glob', 'grep', 'mission_fs_inspect', 'working_directory'])
  const agent2 = {
    id: sessionId2,
    session: { id: sessionId2 },
    options: { ...leadRoute },
    ctx: {
      tools: { view: () => ({ restrictableNames: new Set(allRestrictable2) }), restrict: () => () => {} },
      systemPrompt: { suppressRuntimeContext: () => () => {}, section: () => () => {} },
      on: () => () => {},
    },
    inbox: { remove() {}, push() {} },
    send() {},
    followup() { return 'm1' },
  }
  const services2 = new Map([
    ['agents', { get: id => (id === sessionId2 ? agent2 : null) }],
    ['subagents', { rootOf: a => (a === agent2 ? agent2 : null), interrupt() {} }],
    ['workingDirectory', { get: () => ws2 }],
    ['agentTeams', { isEnabled: () => true, setEnabled: async () => {} }],
    ['llm', { resolveCallConfig: async r => ({ provider: r?.provider || leadRoute.provider, model: r?.model || leadRoute.model }) }],
    ['tools', { definitions: () => [...allRestrictable2].map(n => ({ name: n, description: n, parameters: {} })), view: () => ({ restrictableNames: new Set(allRestrictable2) }) }],
    ['userQuestions', { ask: async ({ questions }) => ({ answers: questions.map(q => ({ id: q.id, selected: [q.options[0].label] })) }) }],
    ['spillStore', { root: spillRoot2 }],
  ])
  let ctrl2
  ctrl2 = createController(
    { get: k => services2.get(k), logger: { info() {}, warn() {}, error() {} } },
    { lead: leadRoute, worker: workerRouteA, validator: validatorRoute, fsInspectFallback: 'always', repoMirrorMode: 'off' },
    {
      stateDir: stateDir2,
      wakeBatchMs: 0,
      dispatch: async (_ctx, _inv, opts) => {
        const childAgent = {
          id: opts.childId,
          name: opts.name,
          session: { id: opts.childId, header: { id: headerSessionId } },
          ctx: {
            tools: { view: () => ({ restrictableNames: new Set(allRestrictable2) }), restrict: () => () => {} },
            systemPrompt: { suppressRuntimeContext: () => () => {}, section: () => () => {} },
            on: () => () => {},
          },
        }
        childRef2 = childAgent
        await ctrl2.onAgentCreated({ agent: childAgent })
        return {
          childId: opts.childId,
          name: opts.name,
          dispose: async () => {},
          result: new Promise(resolve => {
            release2 = () => resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] })
          }),
        }
      },
    },
  )
  ctrl2.markGuardInstalled()
  try {
    const startRes = await ctrl2.handler({ agent: agent2, rawInput: 'Test header.id spill', signal: new AbortController().signal })
    assert.equal(startRes.kind, 'success')
    const prop = await ctrl2.proposePlan(agent2, {
      title: 'Header ID Spill',
      summary: 'Verify session.header.id recording',
      tasks: [{ id: 't1', subject: 'Read', description: 'Read', mode: 'readonly' }],
    }, {})
    assert.equal(prop.approved, true)
    await ctrl2.dispatchTasks(agent2, {})
    assert.ok(childRef2)

    const hdrSpillDir = join(spillRoot2, spillSubdir(headerSessionId))
    mkdirSync(hdrSpillDir, { recursive: true })
    const hdrSpillFile = join(hdrSpillDir, 'a1b2c3d4e5f6-web_fetch.txt')
    writeFileSync(hdrSpillFile, 'header-id spill content\n', 'utf8')

    // Lead (which does NOT have childAgent in hand) can read spill file hashed from child's session.header.id!
    const leadRead = await ctrl2.fsInspect(agent2, { op: 'read', path: hdrSpillFile })
    assert.equal(leadRead.ok, true)
    assert.match(leadRead.output, /header-id spill content/)

    // Guard also allows child reading its own header.id spill file
    assert.equal(
      ctrl2.checkToolGuard({ name: 'mission_fs_inspect', agent: childRef2, arguments: { op: 'read', path: hdrSpillFile } }),
      undefined,
    )

    release2()
  } finally {
    await ctrl2.dispose()
    rmSync(base2, { recursive: true, force: true })
  }
})
