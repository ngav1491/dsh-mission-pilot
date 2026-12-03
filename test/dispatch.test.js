import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { dispatchRole, makeSubagentName } = await import('../dispatch.js')

const leadRoute = { provider: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'xhigh' }
const workerRoute = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'mission-dispatch-'))
  const main = join(base, 'main')
  mkdirSync(main)
  const git = (...args) => execFileSync('git', ['-C', main, ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'mission@test')
  git('config', 'user.name', 'mission')
  writeFileSync(join(main, 'a.txt'), 'a')
  git('add', 'a.txt')
  git('commit', '-qm', 'init')
  const worktree = join(base, 'wt-a')
  git('worktree', 'add', '-q', '-b', 'feat-a', worktree)
  return { base, main: realpathSync(main), worktree: realpathSync(worktree) }
}

function harness(overrides = {}) {
  const calls = []
  const teamToggleCalls = []
  const parent = { session: { id: 'root', requestHeader: () => ({ config: leadRoute }) } }
  const state = {
    teams: true,
    allowSetEnabled: true,
    root: parent,
    live: parent,
    cwd: '/lead',
    route: workerRoute,
    llmOverride: undefined,
    ...overrides,
  }
  const ctx = {
    get(name) {
      if (name === 'subagents') return {
        rootOf: () => state.root,
        getProvider: () => ({ name: 'spawn', capabilities: { agentOptions: true, depthLimit: true } }),
        startActivation: async spec => {
          calls.push(spec)
          return { name: spec.name, childId: 'child', result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }
        },
      }
      if (name === 'agents') return { get: () => state.live }
      if (name === 'workingDirectory') return { get: () => state.cwd }
      if (name === 'agentTeams') return {
        isEnabled: () => state.teams,
        ...(state.allowSetEnabled ? { setEnabled: async (_agent, enabled) => { state.teams = enabled; teamToggleCalls.push(enabled) } } : {}),
      }
      if (name === 'sessionProjections') return { stateOf: () => [] }
      if (name === 'llm') return { resolveCallConfig: async route => ({ ...route, ...state.llmOverride }) }
      return undefined
    },
  }
  return { ctx, parent, calls, state, teamToggleCalls }
}

export function spec(f, overrides = {}) {
  return {
    role: 'worker',
    mode: 'worktree',
    route: workerRoute,
    prompt: 'Do one task.',
    name: 'mw-task-1-abcdef',
    cwd: f.worktree,
    signal: new AbortController().signal,
    ...overrides,
  }
}

test('makeSubagentName enforces dsh-subagent 32-char lowercase rules', () => {
  const longName = makeSubagentName('worker', 'VERY_LONG_TASK_ID_WITH_SPACES_AND_SYMBOLS_123456', 'ABC999XYZ')
  assert.ok(longName.length <= 32)
  assert.match(longName, /^[a-z][a-z0-9-]{0,31}$/)
  const valName = makeSubagentName('validator', 'audit', '1234AB')
  assert.equal(valName, 'mv-1234ab')
})

test('automatically enables Agent Teams when setEnabled exists, and rejects when unavailable', async () => {
  const f = fixture()
  try {
    const ok = harness({ teams: false, allowSetEnabled: true, cwd: f.main })
    await dispatchRole(ok.ctx, { agent: ok.parent }, spec(f))
    assert.deepEqual(ok.teamToggleCalls, [true])
    assert.equal(ok.calls.length, 1)

    const fail = harness({ teams: false, allowSetEnabled: false, cwd: f.main })
    await assert.rejects(dispatchRole(fail.ctx, { agent: fail.parent }, spec(f)), /Enable agent teamwork/)
    assert.equal(fail.calls.length, 0)
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('refuses from a non-root session', async () => {
  const f = fixture()
  try {
    const { ctx, parent, calls } = harness({ root: { session: { id: 'other' } }, cwd: f.main })
    await assert.rejects(dispatchRole(ctx, { agent: parent }, spec(f)), /phiên gốc/)
    assert.equal(calls.length, 0)
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('refuses when the route returned by preflight changed', async () => {
  const f = fixture()
  try {
    const { ctx, parent, calls } = harness({ cwd: f.main, llmOverride: { reasoningEffort: 'low' } })
    await assert.rejects(dispatchRole(ctx, { agent: parent }, spec(f)), /không nhất quán|route hoặc reasoning effort/)
    assert.equal(calls.length, 0)
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('worktree mode refuses Lead checkout, while readonly worker & validator run directly on Lead cwd', async () => {
  const f = fixture()
  try {
    const { ctx, parent, calls } = harness({ cwd: f.main })
    await assert.rejects(dispatchRole(ctx, { agent: parent }, spec(f, { mode: 'worktree', cwd: f.main })), /checkout của Lead/)
    assert.equal(calls.length, 0)

    await dispatchRole(ctx, { agent: parent }, spec(f, { mode: 'readonly', cwd: f.main, name: 'mw-ro-01' }))
    await dispatchRole(ctx, { agent: parent }, spec(f, { role: 'validator', cwd: f.main, name: 'mv-01' }))
    assert.equal(calls.length, 2)
    assert.equal(calls[0].cwd, f.main)
    assert.equal(calls[1].cwd, f.main)
    assert.equal(calls[0].delivery, 'parent')
    assert.equal(calls[1].delivery, 'parent')
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})

test('starts parent-delivery child with explicit route, cwd and depth cap', async () => {
  const f = fixture()
  try {
    const { ctx, parent, calls } = harness({ cwd: f.main })
    const activation = await dispatchRole(ctx, { agent: parent }, spec(f))
    assert.equal(activation.name, 'mw-task-1-abcdef')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].delivery, 'parent')
    assert.equal(calls[0].cwd, f.worktree)
    assert.equal(calls[0].maxDepth, 1)
    assert.deepEqual(calls[0].agentOptions, workerRoute)
    assert.ok(Object.hasOwn(calls[0].agentOptions, 'reasoningEffort'))
  } finally { rmSync(f.base, { recursive: true, force: true }) }
})
