import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { createController } = await import('../index.js')
const {
  MAX_MISSION_HISTORY,
  listMissionHistory,
  getMissionHistoryEntry,
  resolveMissionHistoryEntry,
  recordMissionHistory,
  missionIndexPath,
} = await import('../history.js')

const lead = { provider: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'xhigh' }
const worker = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
const validator = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' }

function makeAgent(id = 'root') {
  return {
    id,
    session: { id, requestHeader: () => ({ config: lead }) },
    model: { current: () => lead, select: () => {} },
    followup: () => {},
  }
}

function makeController({ agent, stateDir, clock = { value: 1_700_000_000_000 } }) {
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: id => (id === agent.session.id ? agent : undefined) }
      if (name === 'subagents') return { rootOf: target => (target === agent ? agent : undefined) }
      if (name === 'workingDirectory') return { get: () => '/repo' }
      if (name === 'agentTeams') return { isEnabled: () => true, setEnabled: async () => {} }
      if (name === 'sessionProjections') return { stateOf: () => [] }
      if (name === 'llm') return { resolveCallConfig: async route => ({ ...route }) }
      return undefined
    },
    logger: { warn: () => {} },
  }
  const dispatch = async (_ctx, _inv, spec) => ({
    name: spec.name,
    childId: `child-${spec.name}`,
    result: Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }),
    dispose: async () => {},
  })
  const control = createController(ctx, {
    lead: {},
    worker: { ...worker },
    validator: { ...validator },
    maxWorkers: 2,
  }, {
    dispatch,
    worktree: async (_root, candidate) => candidate,
    stateDir,
    wakeBatchMs: 0,
    now: () => clock.value,
  })
  const invoke = text => ({
    agent,
    rawInput: ` ${text}`,
    attachments: [],
    signal: new AbortController().signal,
    commandId: 'c',
  })
  return { control, invoke, agent, clock }
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'mission-history-'))
}

async function seedMission({ id = 'seed', stateDir, objective = 'Seed mission' } = {}) {
  const agent = makeAgent(id)
  const harness = makeController({ agent, stateDir })
  await harness.control.handler(harness.invoke(objective))
  const plan = harness.control.getPlan(agent)
  assert.ok(plan)
  return { ...harness, plan }
}

test('mission index is atomic, 0o600, newest-first, and capped at 100 entries', async () => {
  const dir = tempDir()
  try {
    for (let i = 0; i < MAX_MISSION_HISTORY + 5; i++) {
      const plan = {
        id: `m${String(i).padStart(4, '0')}`,
        sessionId: `s${i}`,
        objective: `Objective ${i}`,
        phase: 'planning',
        createdAt: 1_700_000_000_000 + i,
        tasks: [],
        milestones: [],
      }
      await recordMissionHistory(dir, plan, { now: () => 1_700_000_000_000 + i })
    }

    const entries = listMissionHistory(dir, { limit: 200 })
    assert.equal(entries.length, MAX_MISSION_HISTORY)
    assert.equal(entries[0].missionId, 'm0104')
    assert.equal(entries.at(-1).missionId, 'm0005')

    const file = missionIndexPath(dir)
    assert.ok(existsSync(file))
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(parsed.version, 1)
    assert.equal(parsed.missions.length, MAX_MISSION_HISTORY)
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('history lookup resolves exact and unique prefixes and reports ambiguity', async () => {
  const dir = tempDir()
  try {
    await recordMissionHistory(dir, { id: 'abc12345', sessionId: 's1', objective: 'A', phase: 'planning', tasks: [], milestones: [] }, { now: () => 1 })
    await recordMissionHistory(dir, { id: 'abc99999', sessionId: 's2', objective: 'B', phase: 'planning', tasks: [], milestones: [] }, { now: () => 2 })
    await recordMissionHistory(dir, { id: 'zzz00000', sessionId: 's3', objective: 'C', phase: 'planning', tasks: [], milestones: [] }, { now: () => 3 })

    assert.equal(getMissionHistoryEntry(dir, 'zzz0')?.sessionId, 's3')
    const ambiguous = resolveMissionHistoryEntry(dir, 'abc')
    assert.equal(ambiguous.entry, null)
    assert.equal(ambiguous.matches.length, 2)
    assert.equal(getMissionHistoryEntry(dir, 'missing'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('/mission history lists entries and validates the limit', async () => {
  const dir = tempDir()
  try {
    const seeded = await seedMission({ id: 'hist', stateDir: dir, objective: 'Khảo sát lịch sử' })
    await seeded.control.dispose()

    const target = makeController({ agent: makeAgent('hist2'), stateDir: dir })
    const listed = await target.control.handler(target.invoke('history'))
    assert.equal(listed.kind, 'success')
    assert.match(listed.text, /Lịch sử Mission/)
    assert.match(listed.text, new RegExp(seeded.plan.id))
    assert.match(listed.text, /resume/)
    const bad = await target.control.handler(target.invoke('history 0'))
    assert.equal(bad.kind, 'error')
    await target.control.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('/mission resume <id> hydrates a paused mission into a fresh session and resets in-progress tasks', async () => {
  const dir = tempDir()
  try {
    const source = await seedMission({ id: 'source', stateDir: dir, objective: 'Khôi phục nhiệm vụ' })
    const plan = source.plan
    plan.approved = true
    plan.phase = 'executing'
    plan.tasks = [{
      id: 't1',
      subject: 'Việc dở',
      description: 'd',
      mode: 'readonly',
      writeScopes: [],
      blockedBy: [],
      status: 'in_progress',
      workerName: 'worker-old',
      startedAt: 1,
      attempts: 1,
    }]
    plan.paused = false
    await source.control.handler(source.invoke('pause'))
    await source.control.dispose()

    const target = makeController({ agent: makeAgent('target'), stateDir: dir })
    const result = await target.control.handler(target.invoke(`resume ${plan.id}`))
    assert.equal(result.kind, 'success', result.text)
    const adopted = target.control.getPlan(target.agent)
    assert.ok(adopted, 'adopted plan is loaded into the new session')
    assert.equal(adopted.id, plan.id)
    assert.equal(adopted.tasks[0].status, 'pending')
    assert.equal(adopted.tasks[0].workerName, null)
    assert.equal(adopted.paused, false)
    await target.control.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('/mission resume refuses when the current session already has an open mission', async () => {
  const dir = tempDir()
  try {
    const source = await seedMission({ id: 'src2', stateDir: dir, objective: 'Mission nguồn' })
    await source.control.dispose()

    const busy = makeController({ agent: makeAgent('busy'), stateDir: dir })
    await busy.control.handler(busy.invoke('Mission đang mở'))
    const result = await busy.control.handler(busy.invoke(`resume ${source.plan.id}`))
    assert.equal(result.kind, 'error')
    assert.match(result.text, /clear|đang có Mission/i)
    await busy.control.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('/mission resume prints a completed mission summary without adopting it', async () => {
  const dir = tempDir()
  try {
    const source = await seedMission({ id: 'done-src', stateDir: dir, objective: 'Mission đã xong' })
    const plan = source.plan
    plan.approved = true
    plan.phase = 'executing'
    plan.tasks = [{ id: 't1', subject: 'Xong', description: 'd', mode: 'readonly', writeScopes: [], blockedBy: [], status: 'completed' }]
    plan.paused = false
    await source.control.handler(source.invoke('pause'))
    plan.phase = 'completed'
    plan.completedAt = 1_700_000_500_000
    plan.finalSummary = 'Đã hoàn tất toàn bộ hạng mục.'
    await recordMissionHistory(dir, plan, { now: () => 1_700_000_500_000 })
    await source.control.dispose()

    const target = makeController({ agent: makeAgent('done-target'), stateDir: dir })
    const result = await target.control.handler(target.invoke(`resume ${plan.id}`))
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /Đã hoàn tất toàn bộ hạng mục|Tổng kết cuối/)
    assert.equal(target.control.getPlan(target.agent), undefined, 'completed mission is not adopted')
    await target.control.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
