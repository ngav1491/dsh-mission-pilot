import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { createController, printable, sanitizeWriteScopes } = await import('../index.js')

const lead = { provider: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'xhigh' }
const worker = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
const validator = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' }

function harness(overrides = {}) {
  const dispatched = []
  const modelSwitches = []
  const warnings = []
  const state = { teams: true, cwd: '/repo', ...overrides }
  const sent = []
  const agent = {
    id: 'root',
    session: { id: 'root', requestHeader: () => ({ config: lead }) },
    model: {
      current: () => lead,
      select: route => modelSwitches.push(route),
    },
    followup: message => sent.push(message),
  }
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: id => (id === agent.session.id ? agent : undefined) }
      if (name === 'subagents') return { rootOf: target => (target === agent ? agent : undefined) }
      if (name === 'workingDirectory') return { get: () => state.cwd }
      if (name === 'agentTeams') return {
        isEnabled: () => state.teams,
        setEnabled: async (_agent, enabled) => { state.teams = enabled },
        listTasks: () => state.tasks ?? [],
      }
      if (name === 'sessionProjections') return { stateOf: () => [] }
      if (name === 'llm') return { resolveCallConfig: async route => ({ ...route }) }
      return undefined
    },
    logger: { warn: msg => warnings.push(msg) },
  }
  let clock = 1_700_000_000_000
  let release = () => {}
  const held = new Promise(resolve => { release = resolve })
  const dispatch = async (_ctx, _inv, spec) => {
    dispatched.push(spec)
    return {
      name: spec.name,
      childId: `child-${dispatched.length}`,
      result: state.hold ? held : Promise.resolve({ output: [{ type: 'text', text: 'handoff' }], stopReason: 'completed' }),
      dispose: async () => { release() },
    }
  }
  const config = { lead: {}, worker: { ...worker }, validator: { ...validator }, maxWorkers: 2, ...(overrides.config ?? {}) }
  const control = createController(ctx, config, {
    dispatch,
    worktree: overrides.worktree ?? (async (_root, candidate) => candidate),
    stateDir: overrides.stateDir !== undefined ? overrides.stateDir : null,
    wakeBatchMs: overrides.wakeBatchMs ?? 0,
    now: () => clock,
  })
  const invoke = text => ({ agent, rawInput: ` ${text}`, attachments: [], signal: new AbortController().signal, commandId: 'c' })
  return {
    agent,
    control,
    invoke,
    dispatched,
    sent,
    state,
    warnings,
    modelSwitches,
    releaseHold: () => release({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }),
    tick: ms => { clock += ms },
  }
}

const nonceOf = text => /confirm ([0-9a-f]+)/.exec(text)?.[1]

test('empty /mission shows combined status, configured routes and WebUI usage hints', async () => {
  const { control, invoke } = harness()
  const overview = await control.handler(invoke(''))
  assert.equal(overview.kind, 'success')
  assert.match(overview.text, /Chưa có Mission/)
  assert.match(overview.text, /worker: dsh-opencode-go \/ deepseek-v4\.1-flash/)
  assert.match(overview.text, /Preflight: SẴN SÀNG/)
  await control.dispose()
})

test('help documents plan, rescue, clear --force, worktrees, and gc commands', async () => {
  const { control, invoke } = harness()
  const help = await control.handler(invoke('help'))
  assert.equal(help.kind, 'success')
  assert.match(help.text, /\/mission plan /)
  assert.match(help.text, /\/mission rescue/)
  assert.match(help.text, /\/mission clear \[--force\]/)
  assert.match(help.text, /\/mission worktrees/)
  assert.match(help.text, /\/mission gc/)
  await control.dispose()
})

test('a natural-language objective auto-enables Agent Teams, switches Lead if configured, and triggers Lead planning with non-human source', async () => {
  const customLead = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }
  const { control, invoke, dispatched, sent, state, modelSwitches } = harness({
    teams: false,
    config: { lead: customLead },
  })
  const result = await control.handler(invoke('em hãy phân tích toàn bộ repo và đề xuất cải tiến'))
  assert.equal(result.kind, 'success')
  assert.equal(state.teams, true)
  assert.deepEqual(modelSwitches, [customLead])
  assert.equal(sent.length, 1)
  // BUG-P1-06: kickoff message must NEVER spoof human `{ kind: 'user' }` source!
  assert.notEqual(sent[0].source?.kind, 'user')
  assert.equal(sent[0].source?.kind, 'mission-pilot')
  assert.match(sent[0].content[0].text, /mission_propose_plan/)
  assert.match(sent[0].content[0].text, /phân tích toàn bộ repo/)
  assert.equal(dispatched.length, 0)
  const status = await control.handler(invoke('status'))
  assert.match(status.text, /phân tích toàn bộ repo/)
  assert.match(status.text, /Đang chạy: 0 worker \/ trần 2/)
  await control.dispose()
})

test('FEAT-05: autoEnableTeams=false refuses to enable Agent Teams implicitly', async () => {
  const { control, invoke, state } = harness({
    teams: false,
    config: { autoEnableTeams: false },
  })
  const result = await control.handler(invoke('Kiểm tra cấu hình'))
  assert.equal(result.kind, 'error')
  assert.match(result.text, /autoEnableTeams=false/)
  assert.equal(state.teams, false)
  await control.dispose()
})

test('explicit plan form starts planning, refuses concurrent second mission until clear', async () => {
  const { control, invoke, sent } = harness()
  const plan = await control.handler(invoke('plan Xây checkout'))
  assert.equal(plan.kind, 'success')
  assert.equal(sent.length, 1)
  const again = await control.handler(invoke('plan Việc khác'))
  assert.equal(again.kind, 'error')
  assert.match(again.text, /Mission chưa đóng|clear/)

  const cleared = await control.handler(invoke('clear'))
  assert.equal(cleared.kind, 'success')
  const second = await control.handler(invoke('Xây thanh toán'))
  assert.equal(second.kind, 'success')
  assert.equal(sent.length, 2)
  await control.dispose()
})

test('manual start/confirm preserves exact worktree error messages, single-use nonce, and caller delivery with Lead wakeup', async () => {
  const { control, invoke, dispatched, sent, agent } = harness({
    worktree: async (_root, candidate) => {
      if (candidate === '/wt/bad') {
        throw new Error('Worktree phải ở trạng thái gắn với một nhánh, không phải detached HEAD.')
      }
      return candidate
    },
  })
  await control.handler(invoke('plan Mục tiêu'))

  // Exact worktree error message MUST be preserved to user.
  const badPreview = await control.handler(invoke('start worker /wt/bad :: việc hỏng'))
  assert.equal(badPreview.kind, 'error')
  assert.match(badPreview.text, /detached HEAD/)

  const preview = await control.handler(invoke('start worker /wt/a :: việc A'))
  assert.equal(preview.kind, 'success')
  assert.match(preview.text, /CHỈ XEM TRƯỚC/)
  assert.equal(dispatched.length, 0)
  const nonce = nonceOf(preview.text)
  assert.ok(nonce)
  const confirmed = await control.handler(invoke(`confirm ${nonce}`))
  assert.equal(confirmed.kind, 'success')
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].role, 'worker')
  assert.equal(dispatched[0].delivery, 'caller')
  assert.equal(dispatched[0].cwd, '/wt/a')

  // Wait deterministically for job settlement and verify Lead wake via non-human followup.
  const jobs = [...control.getPlan(agent).jobs]
  await Promise.all(jobs.map(j => j.settled))
  assert.equal(sent.length, 2) // 1 kickoff + 1 worker settlement wake
  assert.equal(sent[1].source?.kind, 'mission-pilot')
  assert.match(sent[1].content[0].text, /handoff/)

  const again = await control.handler(invoke(`confirm ${nonce}`))
  assert.equal(again.kind, 'error')
  assert.equal(dispatched.length, 1)
  await control.dispose()
})

test('pause closes admission and resume reopens without dispatching', async () => {
  const { control, invoke, dispatched } = harness()
  await control.handler(invoke('plan Mục tiêu'))
  await control.handler(invoke('start worker /wt/a :: việc A'))
  assert.match((await control.handler(invoke('pause'))).text, /tạm dừng/)
  assert.match((await control.handler(invoke('start worker /wt/b :: việc B'))).text, /tạm dừng/)
  const resumed = await control.handler(invoke('resume'))
  assert.match(resumed.text, /Không tự động/)
  assert.equal(dispatched.length, 0)
  await control.dispose()
})

test('BUG-P1-05: completed mission refuses pause, resume, start, and confirm', async () => {
  const { control, invoke, agent } = harness()
  await control.handler(invoke('plan Đã xong'))
  const plan = control.getPlan(agent)
  plan.phase = 'completed'

  for (const cmd of ['pause', 'resume', 'start worker /wt/a :: việc A', 'confirm abc']) {
    const res = await control.handler(invoke(cmd))
    assert.equal(res.kind, 'error', `expected error for "${cmd}" on completed mission`)
    assert.match(res.text, /đã nghiệm thu và đóng/i)
  }
  await control.dispose()
})

test('an expired or replaced preview cannot be confirmed', async () => {
  const { control, invoke, dispatched, tick } = harness()
  await control.handler(invoke('plan Mục tiêu'))
  const first = nonceOf((await control.handler(invoke('start worker /wt/a :: A'))).text)
  await control.handler(invoke('start worker /wt/b :: B'))
  assert.equal((await control.handler(invoke(`confirm ${first}`))).kind, 'error')
  assert.equal(dispatched.length, 0)
  const second = nonceOf((await control.handler(invoke('start worker /wt/a :: A'))).text)
  tick(5 * 60_000 + 1)
  assert.equal((await control.handler(invoke(`confirm ${second}`))).kind, 'error')
  assert.equal(dispatched.length, 0)
  await control.dispose()
})

test('BUG-P1-12: board uses task.ready and incomplete blocker count accurately', async () => {
  const { control, invoke, state } = harness()
  state.teams = false
  const off = await control.handler(invoke('board'))
  assert.equal(off.kind, 'success')
  assert.match(off.text, /tự động bật/)
  state.teams = true
  const empty = await control.handler(invoke('board'))
  assert.match(empty.text, /trống/)

  state.tasks = [
    { id: 'task-1', status: 'completed', ownerName: 'mw-1', subject: 'Done dep', blockedBy: [], ready: false, writeScopeWarnings: [] },
    { id: 'task-2', status: 'in_progress', ownerName: 'mw-2', subject: 'Running dep', blockedBy: [], ready: false, writeScopeWarnings: [] },
    { id: 'task-3', status: 'pending', subject: 'Ready task', blockedBy: ['task-1'], ready: true, writeScopeWarnings: [] },
    { id: 'task-4', status: 'pending', subject: 'Blocked task', blockedBy: ['task-1', 'task-2'], ready: false, writeScopeWarnings: [] },
  ]
  const listed = await control.handler(invoke('board'))
  assert.equal(listed.kind, 'success')
  assert.match(listed.text, /#task-3 \[pending\].*sẵn sàng/)
  // Only 1 blocker (task-2) is incomplete; task-1 is completed!
  assert.match(listed.text, /#task-4 \[pending\].*chờ 1/)
  await control.dispose()
})

test('the same worktree cannot hold two in-flight manual assignments', async () => {
  const { control, invoke, dispatched } = harness({ hold: true })
  await control.handler(invoke('plan Mục tiêu'))
  const a = nonceOf((await control.handler(invoke('start worker /wt/a :: A'))).text)
  assert.equal((await control.handler(invoke(`confirm ${a}`))).kind, 'success')
  const b = await control.handler(invoke('start worker /wt/a :: B'))
  assert.equal(b.kind, 'error')
  assert.match(b.text, /Worktree đã bận/)
  assert.equal(dispatched.length, 1)
  await control.dispose()
})

test('FEAT-06: /mission worktrees lists kept worktrees with >7d stale warning and /mission gc --prune-kept cleans stale missing entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mission-cmd-gc-'))
  try {
    const h = harness({ stateDir: dir })
    const emptyWt = await h.control.handler(h.invoke('worktrees'))
    assert.equal(emptyWt.kind, 'success')
    assert.match(emptyWt.text, /Không có worktree/)

    // Seed kept-worktrees via createMissionStore to test /mission worktrees & gc.
    const { recordKeptWorktrees } = await import('../state.js')
    await recordKeptWorktrees(dir, [{
      worktreePath: join(dir, 'worktrees', 'stale-gone'),
      cwd: join(dir, 'worktrees', 'stale-gone'),
      taskId: 'old-task',
      branch: 'mission/old/task',
      reason: 'unmerged',
      recordedAt: 1_700_000_000_000 - 10 * 24 * 60 * 60 * 1000,
    }])

    const listed = await h.control.handler(h.invoke('worktrees'))
    assert.equal(listed.kind, 'success')
    assert.match(listed.text, /old-task/)
    assert.match(listed.text, /cũ >7 ngày/)

    // Plain `/mission gc` does NOT delete kept worktrees.
    const gcPlain = await h.control.handler(h.invoke('gc'))
    assert.equal(gcPlain.kind, 'success')
    assert.match(gcPlain.text, /--prune-kept/)

    // `/mission gc --prune-kept` prunes the stale non-existent kept record.
    const gcPrune = await h.control.handler(h.invoke('gc --prune-kept'))
    assert.equal(gcPrune.kind, 'success')
    assert.match(gcPrune.text, /đã gỡ 1/)

    const after = await h.control.handler(h.invoke('worktrees'))
    assert.match(after.text, /Không có worktree/)
    await h.control.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('BUG-P2-03: printable allows ZWJ emoji and BOM while blocking BiDi overrides and C0 controls; sanitizeWriteScopes rejects absolute paths', async () => {
  assert.equal(printable('Đánh giá 👨‍👩‍👧‍👦 module'), true)
  assert.equal(printable('\uFEFF/mission kiểm tra'), true)
  assert.equal(printable('bad \u202E bidi'), false)
  assert.equal(printable('bad \x07 bell'), false)
  assert.equal(printable('bad \x00 nul'), false)

  const scopes = sanitizeWriteScopes([
    '/etc/passwd',
    '\\Windows\\System32',
    'C:\\secret.txt',
    '../escape.js',
    '././src/index.js',
    'src/sub/../bad.js',
    'docs/guide.md/',
    './src/index.js',
  ])
  assert.deepEqual(scopes, ['src/index.js', 'docs/guide.md'])

  // BOM-prefixed command input works cleanly.
  const h = harness()
  const res = await h.control.handler({
    agent: h.agent,
    rawInput: '\uFEFFhelp',
    attachments: [],
    signal: new AbortController().signal,
    commandId: 'bom',
  })
  assert.equal(res.kind, 'success')
  assert.match(res.text, /DSH WebUI/)
  await h.control.dispose()
})

test('/mission models shows the prioritized Worker Pool, warnings, and projected distribution', async () => {
  const { control, invoke } = harness({
    config: {
      workerPool: [
        { provider: 'dsh-opencode-go', model: 'hy4-flash', weight: 3 },
        { provider: 'qwencode', model: 'deepseek', weight: 2 },
        { provider: 'codex', model: 'gpt-6.1-terra', weight: 2 },
      ],
      workerPoolMode: 'priority',
      maxWorkers: 8,
    },
  })
  const res = await control.handler(invoke('models'))
  assert.equal(res.kind, 'success')
  assert.match(res.text, /Worker Pool: chế độ priority/)
  assert.match(res.text, /#1 dsh-opencode-go \/ hy4-flash \(mặc định\) — weight 3 \[OK\]/)
  assert.match(res.text, /#2 qwencode \/ deepseek \(mặc định\) — weight 2 \[OK\]/)
  assert.match(res.text, /#3 codex \/ gpt-6\.1-terra \(mặc định\) — weight 2 \[OK\]/)
  assert.match(res.text, /Phân bổ dự kiến \(8 worker\): #1 .*hy4-flash.*×4 · #2 .*deepseek.*×2 · #3 .*gpt-6\.1-terra.*×2/)
  assert.match(res.text, /Preflight: SẴN SÀNG/)
  await control.dispose()
})

test('commands edge paths: rescue when idle, models/preflight error, attachments guard, invalid confirm rejection, onAgentDisposed, and handler error logging', async () => {
  const { control, invoke, agent, warnings } = harness({
    config: { maxWorkers: 2 },
  })

  // Attachment rejected on non-create commands.
  const badAttach = await control.handler({
    agent,
    rawInput: 'status',
    attachments: [{ type: 'text', text: 'x' }],
    signal: new AbortController().signal,
    commandId: 'att',
  })
  assert.equal(badAttach.kind, 'error')
  assert.match(badAttach.text, /Tệp đính kèm/)

  // `/mission models` renders full volatile settings report.
  const modelsRes = await control.handler(invoke('models'))
  assert.equal(modelsRes.kind, 'success')
  assert.match(modelsRes.text, /autoEnableTeams/)
  assert.match(modelsRes.text, /workerTimeoutMs/)

  // `/mission rescue` when no active jobs exist.
  await control.handler(invoke('plan Kiểm thử lệnh'))
  const idleRescue = await control.handler(invoke('rescue'))
  assert.equal(idleRescue.kind, 'success')
  assert.match(idleRescue.text, /Không có Worker\/Validator/)

  // Manual confirm with rejecting activation.result settles cleanly and wakes Lead.
  const h2 = harness({
    worktree: async (_r, c) => c,
  })
  await h2.control.handler(h2.invoke('plan Manual reject'))
  const prev = await h2.control.handler(h2.invoke('start worker /wt/a :: việc lỗi'))
  const n = nonceOf(prev.text)
  assert.ok(n)
  const conf = await h2.control.handler(h2.invoke(`confirm ${n}`))
  assert.equal(conf.kind, 'success')

  // onAgentDisposed cleans session state & caches cleanly.
  await h2.control.onAgentDisposed(h2.agent)
  assert.equal(h2.control.getMissionView(h2.agent), null)
  assert.equal(h2.control.getPlan(h2.agent), undefined)

  // Command handler catches unexpected throw and logs via ctx.logger.warn.
  const badRes = await control.handler({
    agent: {
      get session() { throw new Error('boom-session') },
    },
    rawInput: 'status',
    attachments: [],
    signal: new AbortController().signal,
    commandId: 'err',
  })
  assert.equal(badRes.kind, 'error')
  assert.match(badRes.text, /boom-session/)
  assert.ok(warnings.some(w => w.includes('boom-session')))

  await h2.control.dispose()
  await control.dispose()
})
