import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'
const { apply } = await import('../index.js')

const route = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }

function harness({ failOnSettings = false } = {}) {
  const commands = []
  const listeners = []
  const effects = []
  const injected = []
  const configured = []
  const tools = []
  const sections = []
  const contexts = []

  const ctx = {
    fiber: {},
    commands: {
      register(definition) {
        commands.push(definition)
        return () => { definition.disposed = true }
      },
    },
    effect(callback, label) {
      const disposer = callback()
      effects.push({ disposer, label })
      return disposer
    },
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
    inject(dependencies, callback) {
      if (failOnSettings && dependencies.includes('settings')) {
        throw new Error('settings absent')
      }
      injected.push(dependencies)
      if (dependencies.includes('tools') && dependencies.includes('systemPrompt')) {
        callback({
          effect(cb, label) {
            const disposer = cb()
            effects.push({ disposer, label })
            return disposer
          },
          tools: {
            register(def, opts) {
              tools.push({ def, opts })
              return () => { def.disposed = true }
            },
          },
          systemPrompt: {
            section(entry) {
              sections.push(entry)
              return () => { entry.disposed = true }
            },
            context(entry) {
              contexts.push(entry)
              return () => { entry.disposed = true }
            },
          },
        })
        return
      }
      if (dependencies.includes('settings')) {
        callback({
          effect(cb) { return cb() },
          settings: {
            configure(policy, owner) {
              configured.push({ policy, owner })
              return () => {}
            },
          },
        })
      }
    },
    get() { return undefined },
    logger: { warn() {} },
  }
  return { ctx, commands, listeners, effects, injected, configured, tools, sections, contexts }
}

const config = { lead: {}, worker: { ...route }, validator: { ...route }, maxWorkers: 2 }

test('apply registers /mission, orchestration tools, prompt bindings, opts out of auto settings, and cleans up', async () => {
  const { ctx, commands, listeners, effects, injected, configured, tools, sections, contexts } = harness()
  apply(ctx, config)

  assert.equal(commands.length, 1)
  assert.equal(commands[0].name, 'mission')
  assert.equal(typeof commands[0].handler, 'function')

  assert.ok(listeners.some(entry => entry.event === 'agent/disposed'))
  assert.ok(listeners.some(entry => entry.event === 'goal/changed'))
  assert.deepEqual(injected, [['tools', 'systemPrompt'], ['settings']])
  assert.deepEqual(tools.map(t => t.def.name), [
    'mission_propose_plan',
    'mission_dispatch',
    'mission_validate',
    'mission_complete',
  ])
  assert.deepEqual(sections.map(s => s.name), ['mission:policy'])
  assert.deepEqual(contexts.map(c => c.name), ['mission:state'])
  assert.equal(sections[0].interpolate, false)
  assert.equal(contexts[0].interpolate, false)

  assert.deepEqual(configured[0].policy, { auto: false })
  assert.equal(configured[0].owner, ctx.fiber)

  for (const { disposer } of [...effects].reverse()) await disposer?.()
  assert.equal(commands[0].disposed, true)
  assert.ok(tools.every(t => t.def.disposed === true))
  assert.equal(sections[0].disposed, true)
  assert.equal(contexts[0].disposed, true)
})

test('a missing settings service does not prevent command or tool registration', () => {
  const { ctx, commands, tools } = harness({ failOnSettings: true })
  assert.throws(() => apply(ctx, config), /settings absent/)
  assert.equal(commands.length, 1)
  assert.equal(tools.length, 4)
})
