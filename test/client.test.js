import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const React = { createElement: (type, props, ...children) => ({ type, props, children }) }

function load() {
  let registration
  const window = { __ModuleLoader__: { load(entry) { registration = entry } } }
  vm.runInNewContext(source, {
    window,
    require: id => {
      if (id === 'react') return React
      throw new Error(`unexpected module ${id}`)
    },
    console,
  })
  return registration
}

test('the client bundle registers the row configuration slot for this exact bundle', () => {
  const registration = load()
  assert.equal(registration.id, '@local/dsh-mission-pilot')

  const module = registration.factory(id => {
    if (id === 'react') return React
    throw new Error(`unexpected factory module ${id}`)
  })
  assert.deepEqual([...module.inject], ['slots', 'configForms', 'remote', 'remote.session'])

  const registrations = []
  let slotName
  module.apply({
    slots: {
      inject(name, callback) {
        slotName = name
        callback()
      },
      register(entry, render) {
        registrations.push({ entry, render })
        return () => {}
      },
    },
    configForms: { get: id => ({ id }) },
  })

  assert.equal(slotName, 'plugins.row.config')
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].entry.name, 'plugins.row.config')
  assert.equal(registrations[0].entry.key, '@local/dsh-mission-pilot#local-dsh-mission-pilot')
  const summary = registrations[0].render({ view: 'summary' })
  assert.equal(typeof summary.type, 'function')
})
