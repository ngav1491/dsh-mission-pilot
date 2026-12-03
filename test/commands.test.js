import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { createController } = await import('../index.js')

const lead = { provider: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'xhigh' }
const worker = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
const validator = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' }

function harness(overrides = {}) {
  const dispatched = []
  const modelSwitches = []
  const state = { teams: true, cwd: '/repo', ...overrides }
  const sent = []
  const agent = {
    session: { id: 'root', requestHeader: () => ({ config: lead }) },
    model: {
      current: () => lead,
      select: route => modelSwitches.push(route),
    },
    followup: message => sent.push(message),
  }
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: () => agent }
      if (name === 'subagents') return { rootOf: () => agent }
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
    logger: { warn: () => {} },
  }
  let clock = 0
  let release = () => {}
  const held = new Promise(resolve => { release = resolve })
  const dispatch = async (_ctx, _inv, spec) => {
    dispatched.push(spec)
    return {
      name: spec.name,
      childId: 'child',
      result: state.hold ? held : Promise.resolve({ output: [{ type: 'text', text: 'handoff' }], stopReason: 'completed' }),
      dispose: async () => { release() },
    }
  }
  const config = { lead: {}, worker: { ...worker }, validator: { ...validator }, maxWorkers: 2, ...(overrides.config ?? {}) }
  const control = createController(ctx, config, {
    dispatch,
    worktree: async (_root, candidate) => candidate,
    stateDir: null,
    now: () => clock,
  })
  const invoke = text => ({ agent, rawInput: ` ${text}`, attachments: [], signal: new AbortController().signal, commandId: 'c' })
  return { control, invoke, dispatched, sent, state, modelSwitches, tick: ms => { clock += ms } }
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

test('a natural-language objective auto-enables Agent Teams, switches Lead if configured, and triggers Lead planning', async () => {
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
  assert.match(sent[0].content[0].text, /mission_propose_plan/)
  assert.match(sent[0].content[0].text, /phân tích toàn bộ repo/)
  assert.equal(dispatched.length, 0)
  const status = await control.handler(invoke('status'))
  assert.match(status.text, /phân tích toàn bộ repo/)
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

test('manual start/confirm preserves exact worktree error messages, single-use nonce, and parent delivery', async () => {
  const { control, invoke, dispatched } = harness()
  await control.handler(invoke('plan Mục tiêu'))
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
  assert.equal(dispatched[0].delivery, 'parent')
  assert.equal(dispatched[0].cwd, '/wt/a')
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

test('board lists tasks or explains disabled/empty state cleanly', async () => {
  const { control, invoke, state } = harness()
  state.teams = false
  const off = await control.handler(invoke('board'))
  assert.equal(off.kind, 'success')
  assert.match(off.text, /tự động bật/)
  state.teams = true
  const empty = await control.handler(invoke('board'))
  assert.match(empty.text, /trống/)
  state.tasks = [{
    id: 'task-1', status: 'in_progress', ownerName: 'mw-task-1-abcdef',
    subject: 'Đánh giá module abcd', blockedBy: [], writeScopeWarnings: [],
  }]
  const listed = await control.handler(invoke('board'))
  assert.match(listed.text, /#task-1/)
  assert.match(listed.text, /@mw-task-1-abcdef/)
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
