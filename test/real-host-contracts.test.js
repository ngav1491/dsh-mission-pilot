// Real-host integration suite (v0.6.0 Phase 1, ADR-0009, Proposal §6).
//
// Boots the REAL installed `@deepseek-ai/dsh@0.2.2-rc.5` services in-process
// (Cordis + dsh-agent-loop + dsh-subagent spawn provider + dsh-tools +
// dsh-system-prompt + dsh-session/JSONL persistence + dsh-working-directory)
// with a scripted fake `LlmAdapter` — ZERO network calls. These tests prove
// the five host seams that mocks structurally cannot see (audit F-08):
//   1. Structured-output inbox gate (`attachStructuredRuntime` canComplete)
//   2. Activation pool cap = 8 (`ACTIVATION_LIMIT_REACHED`) + MP backpressure
//   3. `DUPLICATE_CHILD` + defensive `childId` rotation in `dispatchRole`
//   4. Resumed-child isolation recovery (fail-closed, never unrestricted)
//   5. HMR mount-overlap survival (duplicate registration tolerated)
// Plus: module-identity probe, `tools/change` live refresh, tolerant
// projection parsing, and full-schema volatile unwrap parity.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
delete process.env.DSH_PROFILE_DIR
delete process.env.MISSION_SCHEMA_ANCHOR

const HOST_INSTALL = process.env.DSH_INSTALL_DIR
const r = createRequire(import.meta.url)
const hostImport = name => import(pathToFileURL(r.resolve(name, { paths: [HOST_INSTALL] })))
const tryHostImport = async name => {
  try {
    return await hostImport(name)
  } catch {
    return null
  }
}

const { Context } = await hostImport('@deepseek-ai/cordis')
const { SystemPrompt } = await hostImport('@deepseek-ai/dsh-system-prompt')
const { ToolsService } = await hostImport('@deepseek-ai/dsh-tools')
const unwrapPlugin = mod => (mod && (typeof mod.apply === 'function' || typeof mod === 'function') ? mod : (mod?.default ?? mod))
const nativeExecutor = unwrapPlugin((await tryHostImport('@deepseek-ai/dsh-tool-registry-native'))
  ?? (await hostImport('@deepseek-ai/dsh-tool-executor-native')))
const sessionStoreMod = (await tryHostImport('@deepseek-ai/dsh-session-store'))
  ?? (await hostImport('@deepseek-ai/dsh-session'))
const SessionStore = sessionStoreMod.SessionStore ?? sessionStoreMod.default
const sessionDataPersistedPlugin = unwrapPlugin(await tryHostImport('@deepseek-ai/dsh-session-data-persisted'))
const { SessionProjectionRegistry } = await hostImport('@deepseek-ai/dsh-session-projection')
const { WorkingDirectoryService } = await hostImport('@deepseek-ai/dsh-working-directory')
const { LocalFileSystem } = await hostImport('@deepseek-ai/dsh-fs-local')
const { LlmRuntime, LlmAdapter, createUserMessage } = await hostImport('@deepseek-ai/dsh-llm')
const { AgentRegistry } = await hostImport('@deepseek-ai/dsh-agent')
const { AgentLoop } = await hostImport('@deepseek-ai/dsh-agent-loop')
const { SubagentRuntime } = await hostImport('@deepseek-ai/dsh-subagent')
const spawnProvider = unwrapPlugin(await hostImport('@deepseek-ai/dsh-subagent-spawn-in-process'))
const persistencePlugin = unwrapPlugin(await hostImport('@deepseek-ai/dsh-session-persistence-jsonl'))

const missionPilot = await import('../index.js')
const {
  MISSION_PROPOSE_PLAN,
  MISSION_DISPATCH,
  MISSION_INTEGRATE,
  MISSION_VALIDATE,
  MISSION_COMPLETE,
  MISSION_ADD_FIX_TASKS,
  MISSION_GIT_INSPECT,
  MISSION_FS_INSPECT,
  MISSION_INSPECT_ARTIFACT,
  MISSION_CATALOG_SEARCH,
  MISSION_PLANNING_RESEARCH,
  MISSION_GRANT_CAPABILITIES,
  MISSION_WORKER_ESCALATE,
} = await import('../tools.js')
const { dispatchRole } = await import('../dispatch.js')
const { createMissionMessage } = await import('../util.js')
const hostAdapter = await import('../host-adapter.js')
const { createController } = await import('../controller.js')
const { Config, CONFIG_FIELDS, normalizeConfig, inspectConfig } = await import('../models.js')

const ROUTE = { provider: 'fake', model: 'fake-1' }
const STRUCTURED_SCHEMA = Object.freeze({
  type: 'object',
  properties: { verdict: { type: 'string' }, summary: { type: 'string' } },
  required: ['verdict', 'summary'],
  additionalProperties: false,
})

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const sig = () => new AbortController().signal
const userMsg = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

/**
 * Scripted fake LLM. Behavior is keyed by markers in the admitted prompt:
 *  - `HANG:` prefix  → streams forever until aborted (pool/steer tests)
 *  - `GATE:` prefix  → two-step structured run: step 1 calls `read`,
 *    step 2 pauses mid-stream (test steers), then calls `structured_output`
 *  - `STRUCTURED`    → single-step `structured_output` capture
 *  - otherwise       → plain text completion
 * Tools actually registered on the host (`read` etc.) are NOT mounted in
 * this harness beyond the native executor; `read` calls resolve as
 * unknown-tool errors, which is fine — the gate test only needs step
 * boundaries, and the capture assertions read the durable session events.
 */
function createFakeAdapter(state) {
  return new (class FakeAdapter extends LlmAdapter {
    async *stream(options) {
      const text = (options.messages ?? []).map(m => (m.content ?? []).map(b => b.text ?? '').join(' ')).join('\n')
      const isGate = text.includes('GATE:')
      if (isGate) {
        state.gateSteps++
        if (state.gateSteps === 1) {
          yield { type: 'tool-call-delta', index: 0, id: 'call-gate-read', name: 'read', argumentsDelta: JSON.stringify({ path: 'a.txt' }) }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        // Step 2: emit a text chunk, signal the test, pause mid-stream so
        // the test can `steer()` DURING this step (inbox already claimed),
        // then emit the capture call.
        yield { type: 'text-delta', index: 0, text: 'thinking...' }
        state.atGateResolve?.()
        await state.gateReleasePromise
        yield { type: 'tool-call-delta', index: 1, id: 'call-gate-capture', name: 'structured_output', argumentsDelta: JSON.stringify({ verdict: 'APPROVE', summary: 'gate ok' }) }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (text.includes('HANG:')) {
        while (!options.signal?.aborted) {
          yield { type: 'text-delta', index: 0, text: 'working...' }
          await wait(20)
        }
        yield { type: 'finish', reason: { kind: 'aborted' } }
        return
      }
      if (text.includes('STRUCTURED')) {
        yield { type: 'tool-call-delta', index: 0, id: 'call-structured-1', name: 'structured_output', argumentsDelta: JSON.stringify({ verdict: 'APPROVE', summary: 'ok' }) }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: 'done' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })()
}

async function bootRealHost({ maxActiveSubagents = 2 } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mp-realhost-')))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(repoDir, 'a.txt'), 'hello\n', 'utf8')
  writeFileSync(join(repoDir, 'README.md'), '# real-host fixture\n', 'utf8')
  const git = (...args) => execFileSync('git', args, {
    cwd: repoDir,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
    encoding: 'utf8',
  })
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'init')

  const root = new Context()
  const state = { gateSteps: 0, atGateResolve: null, gateReleasePromise: null, gateRelease: null }
  state.gateReleasePromise = new Promise(res => { state.gateRelease = res })
  await Promise.all([
    root.plugin(SystemPrompt, {}),
    root.plugin(persistencePlugin, { root: join(base, 'sessions'), compression: 'none' }),
    ...(sessionDataPersistedPlugin ? [root.plugin(sessionDataPersistedPlugin, {})] : []),
    root.plugin(SessionStore),
    root.plugin(SessionProjectionRegistry),
    root.plugin(ToolsService),
    root.plugin(LocalFileSystem),
    root.plugin(WorkingDirectoryService, { defaultDirectory: repoDir }),
    root.plugin(LlmRuntime),
    root.plugin(AgentRegistry),
    root.plugin(AgentLoop, sessionDataPersistedPlugin ? {} : { agents: [] }),
    root.plugin(SubagentRuntime, { maxActiveSubagents }),
    root.plugin(spawnProvider, {}),
    root.plugin(nativeExecutor),
  ])
  await wait(200)
  const releaseAdapter = root.llm.registerAdapter(['fake'], createFakeAdapter(state))
  const created = []
  root.on('agent/created', ({ agent, source }) => created.push({ id: agent.id, source }))

  await root.agents.create({ sessionId: 'lead-real-1', agentOptions: ROUTE })
  const lead = root.agents.get('lead-real-1')

  // Minimal MP-facing stubs (dispatchRole preconditions).
  root.provide('agentTeams')
  root.agentTeams = { isEnabled: () => true, setEnabled: async () => {}, listTasks: () => [] }

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    try { releaseAdapter?.() } catch { /* ignore */ }
    try { await root.fiber.dispose() } catch { /* ignore */ }
    rmSync(base, { recursive: true, force: true })
  }
  return { root, lead, repoDir, stateDir, base, state, created, dispose }
}

function sessionEvents(agent) {
  try { return agent?.session?.snapshotEvents(0) ?? [] } catch { return [] }
}

function toolResultsFor(events, name) {
  return events.filter(e => e.type === 'tool/result' && e.data?.message?.toolCallId)
    .filter(e => {
      const call = events.find(c => c.type === 'tool/call' && c.data?.callId === e.data.message.toolCallId)
      return call?.data?.name === name
    })
}

// ---------------------------------------------------------------------------
// Seam 1 — Structured-output inbox gate (real attachStructuredRuntime)
// ---------------------------------------------------------------------------

test('real-host seam 1: mid-step steer() trips the host structured-output gate; zero-steer path captures cleanly', async () => {
  const h = await bootRealHost({ maxActiveSubagents: 2 })
  try {
    const { root, lead, repoDir, state } = h

    // Hostile: steer DURING the capture step -> host gate rejects the
    // first capture attempt with the exact pending-messages error; the
    // steered message is claimed next step and the retry captures.
    const hostile = await root.subagents.startActivation({
      provider: 'spawn', parent: lead, name: 'mp-gate-hostile', label: 'hostile',
      cwd: repoDir, maxDepth: 1, agentOptions: ROUTE,
      prompt: [{ type: 'text', text: 'GATE: hostile structured task' }],
      signal: sig(), delivery: 'caller', outputSchema: STRUCTURED_SCHEMA, childId: 'child-gate-hostile',
    })
    const hostileAgent = root.agents.get('child-gate-hostile')
    assert.ok(hostileAgent, 'hostile child is live in the registry')
    await new Promise(res => { state.atGateResolve = res })
    // The step is streaming and its inbox was already claimed: a steer now
    // sits in nextStep when structured_output executes.
    hostileAgent.steer(userMsg('hurry up'))
    assert.equal(hostileAgent.inbox.nextStep.length, 1, 'steered message pending in nextStep')
    state.gateRelease()
    const hostileResult = await hostile.result
    assert.equal(hostileResult.stopReason, 'completed')
    const hostileEvents = sessionEvents(hostileAgent)
    const gateErrors = toolResultsFor(hostileEvents, 'structured_output')
      .filter(e => e.data.message.isError && String(e.data.message.content?.[0]?.text ?? '').includes('Process pending messages before submitting structured output.'))
    assert.ok(gateErrors.length >= 1, 'host inbox gate rejected the mid-step-steered capture')
    await hostile.dispose()

    // Compliant (Mission zero-steer invariant): the SAME child shape with
    // `safeSteerChild` never steers (structured children are blocked), and
    // the non-inbox wrapup-notice path leaves the inbox untouched — the
    // capture succeeds on the first attempt with no gate errors.
    assert.equal(hostAdapter.canSteerChild({ role: 'worker', hasOutputSchema: true }), false)
    assert.equal(hostAdapter.canSteerChild({ role: 'planning_critic' }), false)
    const compliant = await root.subagents.startActivation({
      provider: 'spawn', parent: lead, name: 'mp-gate-ok', label: 'compliant',
      cwd: repoDir, maxDepth: 1, agentOptions: ROUTE,
      prompt: [{ type: 'text', text: 'STRUCTURED compliant task' }],
      signal: sig(), delivery: 'caller', outputSchema: STRUCTURED_SCHEMA, childId: 'child-gate-ok',
    })
    const compliantAgent = root.agents.get('child-gate-ok')
    const steered = hostAdapter.safeSteerChild(compliantAgent, { role: 'worker', hasOutputSchema: true }, userMsg('must not land'))
    assert.equal(steered, false, 'safeSteerChild blocks structured children')
    assert.equal(compliantAgent.inbox.nextStep.length, 0, 'blocked steer left the inbox untouched')
    const compliantResult = await compliant.result
    assert.equal(compliantResult.stopReason, 'completed')
    assert.deepEqual(compliantResult.structured, { verdict: 'APPROVE', summary: 'ok' })
    const okEvents = sessionEvents(compliantAgent)
    const okResults = toolResultsFor(okEvents, 'structured_output')
    assert.equal(okResults.length, 1)
    assert.notEqual(okResults[0].data.message.isError, true, 'compliant capture recorded without gate errors')
    await compliant.dispose()
  } finally {
    await h.dispose()
  }
})

// ---------------------------------------------------------------------------
// Seam 2 — Activation pool cap = 8 (here: configured 2) + MP backpressure
// ---------------------------------------------------------------------------

test('real-host seam 2: exceeding the host pool rejects ACTIVATION_LIMIT_REACHED; Mission budget serializes cleanly', async () => {
  const h = await bootRealHost({ maxActiveSubagents: 2 })
  try {
    const { root, lead, repoDir } = h
    const hang1 = await root.subagents.startActivation({
      provider: 'spawn', parent: lead, name: 'mw-pool-1', label: 'pool1',
      cwd: repoDir, maxDepth: 1, agentOptions: ROUTE,
      prompt: [{ type: 'text', text: 'HANG: pool one' }],
      signal: sig(), delivery: 'caller', childId: 'child-pool-1',
    })
    const hang2 = await root.subagents.startActivation({
      provider: 'spawn', parent: lead, name: 'mw-pool-2', label: 'pool2',
      cwd: repoDir, maxDepth: 1, agentOptions: ROUTE,
      prompt: [{ type: 'text', text: 'HANG: pool two' }],
      signal: sig(), delivery: 'caller', childId: 'child-pool-2',
    })
    await assert.rejects(
      root.subagents.startActivation({
        provider: 'spawn', parent: lead, name: 'mw-pool-3', label: 'pool3',
        cwd: repoDir, maxDepth: 1, agentOptions: ROUTE,
        prompt: [{ type: 'text', text: 'HANG: pool three' }],
        signal: sig(), delivery: 'caller', childId: 'child-pool-3',
      }),
      error => {
        assert.equal(error.code, 'ACTIVATION_LIMIT_REACHED')
        assert.equal(hostAdapter.isActivationLimitError(error), true)
        return true
      },
    )

    // Mission-side backpressure through the REAL dispatchRole: budget
    // ceiling 1, slot held by a hanging dispatch, second dispatch waits
    // (bounded) and succeeds once the first completes — no hard failure.
    await hang1.dispose()
    await hang2.dispose()
    const budget = hostAdapter.createActivationBudget({ maxActive: 1, pollMs: 10, waitTimeoutMs: 5_000 })
    const first = await dispatchRole(root, { agent: lead }, {
      role: 'worker', mode: 'readonly', route: ROUTE,
      prompt: 'Say done please', name: 'mw-budget-1', cwd: repoDir,
      childId: 'child-budget-1', signal: sig(),
      activationBudget: budget, activationWaitTimeoutMs: 5_000,
    })
    assert.ok(first.missionActivationToken, 'budget token rides the activation')
    assert.equal(budget.activeCount(), 1)
    let secondSettled = false
    const secondPromise = dispatchRole(root, { agent: lead }, {
      role: 'worker', mode: 'readonly', route: ROUTE,
      prompt: 'Say done too', name: 'mw-budget-2', cwd: repoDir,
      childId: 'child-budget-2', signal: sig(),
      activationBudget: budget, activationWaitTimeoutMs: 5_000,
    }).then(act => { secondSettled = true; return act })
    await wait(250)
    assert.equal(secondSettled, false, 'second dispatch waits on the Mission budget (backpressure, not failure)')
    await first.dispose()
    assert.equal(budget.activeCount(), 0, 'dispose releases the budget slot')
    const second = await secondPromise
    assert.equal(secondSettled, true)
    assert.equal((await second.result).stopReason, 'completed')
    await second.dispose()
    assert.equal(budget.activeCount(), 0)
  } finally {
    await h.dispose()
  }
})

// ---------------------------------------------------------------------------
// Seam 3 — DUPLICATE_CHILD + defensive childId rotation
// ---------------------------------------------------------------------------

test('real-host seam 3: reusing a persisted childId throws DUPLICATE_CHILD; dispatchRole rotates and succeeds', async () => {
  const h = await bootRealHost({ maxActiveSubagents: 4 })
  try {
    const { root, lead, repoDir } = h
    const first = await root.subagents.startActivation({
      provider: 'spawn', parent: lead, name: 'mw-dup-first', label: 'dup-first',
      cwd: repoDir, maxDepth: 1, agentOptions: ROUTE,
      prompt: [{ type: 'text', text: 'Say done' }],
      signal: sig(), delivery: 'caller', childId: 'child-dup-fixed',
    })
    assert.equal((await first.result).stopReason, 'completed')
    await first.dispose()

    // The child session is durable: the same id is now taken forever.
    await assert.rejects(
      root.subagents.startActivation({
        provider: 'spawn', parent: lead, name: 'mw-dup-second', label: 'dup-second',
        cwd: repoDir, maxDepth: 1, agentOptions: ROUTE,
        prompt: [{ type: 'text', text: 'Say done again' }],
        signal: sig(), delivery: 'caller', childId: 'child-dup-fixed',
      }),
      error => {
        assert.equal(error.code, 'DUPLICATE_CHILD')
        assert.equal(hostAdapter.isDuplicateChildError(error), true)
        return true
      },
    )

    // Mission dispatchRole with the SAME pre-registered childId must
    // rotate defensively and succeed, exposing the live identity.
    const rotated = await dispatchRole(root, { agent: lead }, {
      role: 'worker', mode: 'readonly', route: ROUTE,
      prompt: 'Say done please', name: 'mw-dup-rot', cwd: repoDir,
      childId: 'child-dup-fixed', signal: sig(),
    })
    assert.notEqual(rotated.childId, 'child-dup-fixed', 'dispatchRole rotated away from the taken id')
    assert.equal(rotated.missionChildId, rotated.childId)
    assert.equal((await rotated.result).stopReason, 'completed')
    await rotated.dispose()
  } finally {
    await h.dispose()
  }
})

// ---------------------------------------------------------------------------
// Seam 4 — Resumed-child isolation (real resume + controller recovery)
// ---------------------------------------------------------------------------

test('real-host seam 4: child resumed via agents.resume (source:"resume") is re-isolated fail-closed by the controller', async () => {
  const h = await bootRealHost({ maxActiveSubagents: 4 })
  try {
    const { root, lead, repoDir, stateDir, created } = h

    // Spawn a real worker child to completion (durable session persists).
    const spawned = await dispatchRole(root, { agent: lead }, {
      role: 'worker', mode: 'readonly', route: ROUTE,
      prompt: 'Say done please', name: 'mw-resume-src', cwd: repoDir,
      childId: 'child-resume-src', signal: sig(),
    })
    assert.equal((await spawned.result).stopReason, 'completed')
    await spawned.dispose()
    assert.equal(root.agents.get('child-resume-src'), undefined, 'settled child left the live registry')

    // Build a controller over the SAME real root, seed it with a Mission
    // whose task history references the settled child (as a prior mount
    // would have persisted), then resume the child through the host.
    const services = {
      agents: root.agents,
      subagents: root.subagents,
      workingDirectory: root.workingDirectory,
      agentTeams: root.agentTeams,
      llm: root.llm,
      tools: root.tools,
      systemPrompt: root.systemPrompt,
      sessions: root.sessions,
      sessionProjections: root.sessionProjections,
    }
    const ctx = {
      get: key => services[key],
      logger: { warn: () => {} },
      on: () => () => {},
      effect: fn => { fn(); return () => {} },
    }
    const control = createController(ctx, { lead: ROUTE, maxPlanCriticRounds: 0 }, { stateDir })
    try {
      // Start a mission so a durable planning plan exists for the Lead
      // (getPlan returns undefined before any mission is started).
      const started = await control.handler({
        agent: lead, rawInput: 'Real-host resumed-child seam mission',
        attachments: [], signal: sig(),
      })
      assert.equal(started.kind, 'success')
      const plan = control.getPlan(lead)
      assert.ok(plan, 'controller hydrated a planning plan for the Lead')
      // Fabricate the persisted history the recovery path scans: the task
      // ran as child-resume-src and settled completed.
      plan.tasks.push({
        id: 'task-resume-1', milestoneId: null, subject: 'resume fixture',
        mode: 'readonly', status: 'completed', childId: 'child-resume-src',
        runHistory: [{ childId: 'child-resume-src', attempt: 1 }], assertionIds: [],
        blockedBy: [], writeScopes: [], toolGroups: [], skills: [], personaSlug: null,
      })

      const createdBefore = created.length
      await root.agents.resume({ resumeSessionId: 'child-resume-src', agentOptions: ROUTE, signal: sig() })
      const resumeEvents = created.slice(createdBefore)
      assert.ok(
        resumeEvents.some(e => e.id === 'child-resume-src' && e.source === 'resume'),
        `host announced the resumed child with source:"resume" (got ${JSON.stringify(resumeEvents)})`,
      )
      const resumed = root.agents.get('child-resume-src')
      assert.ok(resumed, 'resumed child is live')

      await control.onAgentCreated({ agent: resumed, source: 'resume' })

      // Fail-closed: a resumed readonly worker must be guard-contained.
      const denial = control.checkToolGuard({
        agent: resumed,
        name: 'bash',
        arguments: { command: 'echo pwned' },
      })
      assert.ok(denial?.info?.code, `resumed readonly worker must be guard-contained (got ${JSON.stringify(denial)})`)

      // Foreign agents stay untouched (fail-open).
      const foreign = { id: 'foreign-real-1', session: { id: 'foreign-real-1', header: { id: 'foreign-real-1' } } }
      assert.equal(control.checkToolGuard({ agent: foreign, name: 'bash', arguments: { command: 'echo x' } }), undefined)
    } finally {
      await control.dispose()
    }
  } finally {
    await h.dispose()
  }
})

// ---------------------------------------------------------------------------
// Seam 5 — HMR mount-overlap survival
// ---------------------------------------------------------------------------

test('real-host seam 5: mounting a second Mission Pilot fiber before disposing the first does not throw; projection folds', async () => {
  const h = await bootRealHost({ maxActiveSubagents: 4 })
  try {
    const { root, lead } = h
    root.provide('commands')
    const registeredCommands = []
    root.commands = {
      register(def) {
        registeredCommands.push(def)
        return () => { def.__disposed = true }
      },
    }
    root.provide('settings')
    root.settings = { configure: () => () => {} }
    root.provide('profileContext')
    root.profileContext = { home: h.base }

    const fiberA = root.plugin(missionPilot, { lead: {}, worker: { ...ROUTE }, maxWorkers: 1 })
    await fiberA
    await wait(250)
    const afterA = root.sessionProjections.snapshot(lead.session, ['mission']).values.mission
    assert.equal(afterA, null, 'fresh mount starts with a null mission projection')

    let fiberB = null
    let overlapError = null
    try {
      try {
        fiberB = root.plugin(missionPilot, { lead: {}, worker: { ...ROUTE }, maxWorkers: 1 })
        await fiberB
        await wait(250)
      } catch (error) {
        overlapError = error
      }
      assert.equal(overlapError, null, `second mount during overlap must not throw: ${overlapError?.stack || overlapError}`)

      // Both fibers attempted registration; duplicates were tolerated.
      assert.ok(registeredCommands.length >= 2, 'both mounts attempted /mission registration')

      // Dispose the OLD fiber FIRST (real HMR unwind order): fiberB must keep/reclaim
      // all Mission tools via registerToolsSafe / registerToolRegistrySafe + tools/change/retry.
      await fiberA.dispose()
      await wait(150)

      const ALL_MISSION_TOOLS = [
        MISSION_PROPOSE_PLAN,
        MISSION_DISPATCH,
        MISSION_INTEGRATE,
        MISSION_VALIDATE,
        MISSION_COMPLETE,
        MISSION_ADD_FIX_TASKS,
        MISSION_GIT_INSPECT,
        MISSION_FS_INSPECT,
        MISSION_INSPECT_ARTIFACT,
        MISSION_CATALOG_SEARCH,
        MISSION_PLANNING_RESEARCH,
        MISSION_GRANT_CAPABILITIES,
        MISSION_WORKER_ESCALATE,
      ]
      for (const toolName of ALL_MISSION_TOOLS) {
        assert.ok(root.tools.get(toolName), `surviving fiber retains/reclaims tool ${toolName}`)
      }
      // On DSH >= 0.3.0 (`tools.getAll`), an ordinary non-Mission agent must NOT see any `mission_*` tools.
      if (typeof root.tools.getAll === 'function') {
        await root.agents.create({ sessionId: 'ordinary-chat-1', agentOptions: ROUTE })
        const ordinary = root.agents.get('ordinary-chat-1')
        assert.deepEqual(
          root.tools.getAll(ordinary).filter(t => t.name.startsWith('mission_')).map(t => t.name),
          [],
          'ordinary non-Mission session sees zero mission_* tools',
        )
      }

      // Projection, prompt sections/contexts, and /mission handler still work after fiberA unwind:
      // start a mission through fiberB's registration and read the durable projection + prompt back.
      const handler = registeredCommands.at(-1).handler
      const res = await handler({
        agent: lead, rawInput: 'Real-host HMR overlap mission',
        attachments: [], signal: sig(), commandId: 'realhost-hmr-1',
      })
      assert.equal(res.kind, 'success')
      const snap = root.sessionProjections.snapshot(lead.session, ['mission']).values.mission
      assert.ok(snap, 'projection folded after overlap')
      assert.equal(snap.phase, 'planning')
      assert.equal(snap.objective, 'Real-host HMR overlap mission')

      const assembled = typeof root.tools.resolve === 'function'
        ? await (async () => {
          const ts = await root.tools.resolve({ agent: lead, modelSelection: ROUTE, signal: sig() })
          try { return await root.systemPrompt.assemble({ scope: lead, agent: lead, toolSet: ts }) } finally { ts.dispose() }
        })()
        : await root.systemPrompt.assemble({ scope: lead, agent: lead })
      assert.ok(assembled.sections.some(s => s.name === 'mission:policy'), 'surviving fiber reclaimed mission:policy section')
      assert.ok(assembled.contexts.some(c => c.name === 'mission:state'), 'surviving fiber reclaimed mission:state context')
    } finally {
      if (fiberB) await fiberB.dispose().catch(() => {})
    }
  } finally {
    await h.dispose()
  }
})

// ---------------------------------------------------------------------------
// Probe — module-identity self-probe against the real host tree
// ---------------------------------------------------------------------------

test('real-host: probeHostModuleIdentity passes on the real installed host tree', async () => {
  const probe = await hostAdapter.probeHostModuleIdentity({ ctx: new Context() })
  assert.equal(probe.ok, true, `probe warnings: ${probe.warnings.join(' | ')}`)
  assert.equal(probe.scope.roundTrip, true, 'createScope/scopeOf/scopeParentOf round-trip on the host copy')
  assert.equal(probe.scope.foreignSymbol, false)
  assert.equal(probe.session.hasAppendPluginRecord, true)
  assert.ok(probe.scope.entry?.includes(HOST_INSTALL), `scope entry inside host tree: ${probe.scope.entry}`)
  assert.ok(probe.session.entry?.includes(HOST_INSTALL), `session entry inside host tree: ${probe.session.entry}`)
})

test('real-host: probeHostModuleIdentity reports a mismatched import loudly (never throws)', async () => {
  const foreignScopeModule = {
    createScope: () => { throw new Error('foreign createScope') },
    scopeOf: () => undefined,
    scopeParentOf: () => undefined,
  }
  const probe = await hostAdapter.probeHostModuleIdentity({
    importAnchored: async specifier => (specifier.includes('dsh-scope') ? foreignScopeModule : {}),
    resolveInstall: specifier => ({ entry: '/nonexistent-host/node_modules/@deepseek-ai/dsh-scope/lib/index.js', anchor: '/nonexistent-host' }),
  })
  assert.equal(probe.ok, false)
  assert.ok(probe.warnings.length >= 1, 'mismatch surfaced as loud warnings')
  assert.match(probe.warnings.join(' '), /dsh-scope/)
})

// ---------------------------------------------------------------------------
// tools/change — live registry mutation reaches the subscriber (debounced)
// ---------------------------------------------------------------------------

test('real-host: tools/change fires on live tool registration and subscription receives it', async () => {
  const h = await bootRealHost({ maxActiveSubagents: 2 })
  try {
    const { root } = h
    let changes = 0
    const unsubscribe = hostAdapter.subscribeToolsChange(root, () => { changes++ }, { debounceMs: 20 })
    const { defineTool, ToolsService } = await hostImport('@deepseek-ai/dsh-tools')
    assert.equal(typeof ToolsService, 'function')
    const tool = defineTool({
      name: 'realhost_probe_tool',
      description: 'probe',
      parameters: { path: { type: 'string' } },
      output: { schema: { type: 'string' }, render: () => 'ok' },
      execute: async () => 'ok',
    })
    root.tools.register(tool)
    await wait(150)
    assert.ok(changes >= 1, 'tools/change delivered after live registration')
    unsubscribe()
    const afterUnsub = changes
    root.tools.register(defineTool({
      name: 'realhost_probe_tool_2',
      description: 'probe 2',
      parameters: { path: { type: 'string' } },
      output: { schema: { type: 'string' }, render: () => 'ok' },
      execute: async () => 'ok',
    }))
    await wait(120)
    assert.equal(changes, afterUnsub, 'unsubscribed listener receives nothing further')
  } finally {
    await h.dispose()
  }
})

test('real-host: controller tools/change wiring re-applies Lead isolation without throwing (MCP-style churn)', async () => {
  const h = await bootRealHost({ maxActiveSubagents: 2 })
  try {
    const { root, lead, repoDir, stateDir } = h
    const services = {
      agents: root.agents,
      subagents: root.subagents,
      workingDirectory: root.workingDirectory,
      agentTeams: root.agentTeams,
      llm: root.llm,
      tools: root.tools,
      systemPrompt: root.systemPrompt,
      sessions: root.sessions,
      sessionProjections: root.sessionProjections,
    }
    const ctx = {
      get: key => services[key],
      logger: { warn: () => {} },
      on: (event, fn) => root.on(event, fn),
      effect: fn => { fn(); return () => {} },
    }
    const control = createController(ctx, { lead: ROUTE, maxPlanCriticRounds: 0 }, { stateDir })
    try {
      const started = await control.handler({
        agent: lead, rawInput: 'Real-host tools/change seam mission',
        attachments: [], signal: sig(),
      })
      assert.equal(started.kind, 'success')
      const plan = control.getPlan(lead)
      assert.ok(plan)
      await control.refreshCatalogOnToolsChange()
      // Simulate a late-connecting MCP-style tool group and refresh again:
      // the Lead restriction re-intersects against the live registry.
      const { defineTool } = await hostImport('@deepseek-ai/dsh-tools')
      root.tools.register(defineTool({
        name: 'mcp_probe_search',
        description: 'probe mcp',
        parameters: { query: { type: 'string' } },
        output: { schema: { type: 'string' }, render: () => 'ok' },
        execute: async () => 'ok',
      }))
      await control.refreshCatalogOnToolsChange()
      assert.equal(control.getPlan(lead)?.phase, 'planning')
    } finally {
      await control.dispose()
    }
    assert.equal(repoDir.length > 0, true)
  } finally {
    await h.dispose()
  }
})

// ---------------------------------------------------------------------------
// Tolerant projection parsing (drifted/corrupt fields coerce/drop)
// ---------------------------------------------------------------------------

test('real-host: parseMissionProjectionView coerces drifted fields instead of poisoning the fold', async () => {
  const { missionProjectionDefinition } = missionPilot
  const base = {
    id: 'mission-1', phase: 'executing', paused: false, approved: true,
    maxWorkers: 2, runningWorkers: 0, runningValidators: 0,
    stoppingUnconfirmed: 0, roundsUsed: 0, attemptsRun: 0, maxValidationRounds: 3,
    tasks: [], keptWorktreesCount: 0, updatedAt: 1700000000000,
  }
  // Well-formed views round-trip unchanged.
  assert.deepEqual(missionProjectionDefinition.stateSchema.parse(base), base)

  // Drifted additive fields coerce/drop; fundamentals still enforced.
  const drifted = {
    ...base,
    paused: 'yes',
    maxWorkers: 'two',
    tasks: [{ id: 't1', blockInfo: { requestedWriteScopes: 'src/**', summary: 42 }, scopeExpansions: 'nope', runHistory: [{ reusedWorktree: 'true' }] }],
    blockedTasksCount: -3,
    updatedAt: 'now',
    validationBudget: { scope: 'bogus', maxRounds: '3', activeExhausted: 'yes' },
    lastValidation: { sameModelAsWorker: 'yes', adversarialChecks: 'not-an-array', blockers: [] },
    validationContract: [{ id: 'A1', synthesized: 'true' }],
    activeJobs: 'nope',
    capabilities: 'nope',
    deepPlanning: 'yes',
    planningStats: { researchRuns: '3', interviewDismissed: 'no', lastCritic: { warnings: 'nope' } },
    clarifications: { decisions: 'nope', assumptions: [] },
  }
  const parsed = missionProjectionDefinition.stateSchema.parse(drifted)
  assert.equal(parsed.paused, false)
  assert.equal(parsed.maxWorkers, 0)
  assert.equal(parsed.blockedTasksCount, 0)
  assert.equal(parsed.updatedAt, 0)
  assert.equal(parsed.tasks[0].blockInfo.requestedWriteScopes, undefined)
  assert.equal(parsed.tasks[0].scopeExpansions, undefined)
  assert.equal(parsed.tasks[0].runHistory[0].reusedWorktree, undefined)
  assert.equal(parsed.validationBudget.scope, 'milestone')
  assert.equal(parsed.validationBudget.maxRounds, 0)
  assert.equal(parsed.validationBudget.activeExhausted, false)
  assert.equal(parsed.lastValidation.sameModelAsWorker, undefined)
  assert.equal(parsed.lastValidation.adversarialChecks, undefined)
  assert.equal(parsed.validationContract[0].synthesized, undefined)
  assert.deepEqual(parsed.activeJobs, [])
  assert.equal(parsed.capabilities, undefined)
  assert.equal(parsed.deepPlanning, undefined)
  assert.equal(parsed.planningStats.researchRuns, undefined)
  assert.equal(parsed.planningStats.lastCritic.warnings, undefined)
  assert.equal(parsed.clarifications.decisions, undefined)
  // Input never mutated.
  assert.equal(drifted.paused, 'yes')
  assert.equal(drifted.tasks[0].blockInfo.requestedWriteScopes, 'src/**')

  // Fundamentals stay strict.
  assert.throws(() => missionProjectionDefinition.stateSchema.parse({ ...base, id: '' }), /id/)
  assert.throws(() => missionProjectionDefinition.stateSchema.parse({ ...base, phase: 42 }), /phase/)
  assert.throws(() => missionProjectionDefinition.stateSchema.parse('nope'), /null or an object/)
  assert.equal(missionProjectionDefinition.stateSchema.parse(null), null)
})

// ---------------------------------------------------------------------------
// Full-schema volatile unwrap parity (every Config field, ref-shaped)
// ---------------------------------------------------------------------------

test('real-host: every Config field unwraps cleanly through the single volatile path', () => {
  assert.equal(CONFIG_FIELDS.length, 57, '57 settings registered')
  const ref = value => ({ get: () => value })

  // A ref-shaped value for EVERY field (routes, pool, scalars, MCP groups).
  const refShaped = {}
  for (const field of CONFIG_FIELDS) {
    if (field === 'lead' || field === 'worker' || field === 'validator' || field === 'advisor' || field === 'planCritic' || field === 'scrutinyValidator' || field === 'userTestingValidator') {
      refShaped[field] = ref({ provider: 'fake', model: 'fake-1' })
    } else if (field === 'workerPool') {
      refShaped[field] = ref([{ provider: 'fake', model: 'fake-1', weight: 2 }])
    } else if (field === 'planningMcpGroups') {
      refShaped[field] = ref(['mcp:exa'])
    } else if (field === 'advisorLenses') {
      refShaped[field] = ref(['architecture', 'security'])
    } else if (field === 'gateCommands') {
      refShaped[field] = ref(['npm test'])
    } else if (field === 'workerPoolMode') {
      refShaped[field] = ref('priority')
    } else if (field === 'validatorMode') {
      refShaped[field] = ref('dual')
    } else if (field === 'validationBudgetScope') {
      refShaped[field] = ref('mission')
    } else if (field === 'toolIsolation') {
      refShaped[field] = ref('strict')
    } else if (field === 'capabilityCurator') {
      refShaped[field] = ref('auto')
    } else if (field === 'repoMirrorMode') {
      refShaped[field] = ref('on-approve')
    } else if (field === 'fsInspectFallback') {
      refShaped[field] = ref('auto')
    } else if (field === 'planningDepth') {
      refShaped[field] = ref('auto')
    } else if (field === 'advisorMode' || field === 'planCriticMode') {
      refShaped[field] = ref('advisory')
    } else if (field === 'autoEnableTeams' || field === 'enforceSessionModelPolicy' || field === 'leadAutoApproveSensitive') {
      refShaped[field] = ref(true)
    } else {
      refShaped[field] = ref(2)
    }
  }
  // Integer-range fields need in-range values; patch the ref outputs.
  const inRange = {
    maxWorkers: 2, workerTimeoutMs: 1_200_000, workerSoftWrapUpLeadMs: 240_000,
    validatorTimeoutMs: 600_000,
    reviewTimeoutMs: 1_800_000, disposeGraceMs: 15_000, stateTtlDays: 14,
    maxValidationRounds: 3, maxAdvisorRounds: 2, maxPlanCriticRounds: 2,
    advisorTimeoutMs: 240_000, planCriticTimeoutMs: 240_000,
    planningResearchTimeoutMs: 300_000, activationWaitTimeoutMs: 120_000, stallAutoAbortMs: 0,
    stallThresholdIdleMs: 180_000, stallThresholdShellMs: 360_000,
    stallThresholdToolMs: 120_000, stallRepeatErrorStreak: 5,
    transientMaxRetries: 2, maxMissionTasks: 16, maxMilestones: 32,
    maxAssertions: 256, planQualityMinDescStandard: 80,
    planQualityMinDescDeep: 120, maxResearchAgents: 3,
    maxResearchSummaryChars: 6_000, maxPersonaChars: 6_000,
    maxSkillChars: 6_000, maxDispatchPromptChars: 64_000,
    maxWarmRetryContextChars: 8_000, missionGoalMaxRounds: 48,
    repoMirrorMaxKeep: 10,
  }
  for (const [k, v] of Object.entries(inRange)) refShaped[k] = ref(v)

  const normalized = normalizeConfig(refShaped)
  for (const field of CONFIG_FIELDS) {
    const value = normalized[field]
    assert.notEqual(typeof value?.get, 'function', `${field} must be unwrapped to a plain value`)
  }
  assert.equal(normalized.maxWorkers, 2)
  assert.equal(normalized.workerPoolMode, 'priority')
  assert.deepEqual(normalized.planningMcpGroups, ['mcp:exa'])
  assert.equal(normalized.workerPool[0].weight, 2)
  assert.equal(normalized.lead.model, 'fake-1')

  // The host-adapter snapshot path agrees field-by-field.
  const snapshot = hostAdapter.readHostConfigSnapshot(refShaped, inspectConfig)
  assert.deepEqual(snapshot, normalized)

  // And a real Schemastery Config (volatile refs from the loader) parity-
  // checks through the same readers.
  const fromSchema = normalizeConfig(Config({ maxWorkers: 5, planningMcpGroups: ['mcp:exa'] }))
  assert.equal(fromSchema.maxWorkers, 5)
  assert.deepEqual(fromSchema.planningMcpGroups, ['mcp:exa'])
  assert.equal(typeof fromSchema.maxWorkers, 'number')
})
