import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { schemaAnchors, resolveSchema } from '../schema.js'

function fakeInstall() {
  const root = mkdtempSync(join(tmpdir(), 'mission-schema-'))
  const pkg = join(root, 'node_modules', '@deepseek-ai', 'schemastery')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/schemastery', version: '0.0.0', main: 'index.js',
  }))
  writeFileSync(join(pkg, 'index.js'), 'module.exports = { marker: true }\n')
  return root
}

test('resolves the schema runtime from the CLI entry ancestry', () => {
  const root = fakeInstall()
  try {
    const found = resolveSchema({
      argv1: join(root, 'bin', 'dsh.js'),
      cwd: join(root, 'unrelated'),
      moduleDir: join(root, 'bundle'),
      env: {},
    })
    assert.equal(found.anchor, root)
    assert.match(found.entry, /schemastery[\\/]index\.js$/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('honours an explicit anchor and de-duplicates the search list', () => {
  const root = fakeInstall()
  try {
    const found = resolveSchema({ argv1: '', cwd: tmpdir(), moduleDir: tmpdir(), env: { MISSION_SCHEMA_ANCHOR: root } })
    assert.equal(found.anchor, root)
    const anchors = schemaAnchors({ argv1: join(root, 'bin', 'dsh.js'), cwd: tmpdir(), moduleDir: tmpdir(), env: {} })
    assert.equal(new Set(anchors).size, anchors.length)
    assert.ok(anchors.includes(root))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('lists an explicit anchor first even when it cannot supply the runtime', () => {
  const root = mkdtempSync(join(tmpdir(), 'mission-empty-'))
  try {
    const missing = join(root, 'missing')
    const anchors = schemaAnchors({ argv1: join(root, 'bin', 'dsh.js'), cwd: root, moduleDir: root, env: { MISSION_SCHEMA_ANCHOR: missing } })
    assert.equal(anchors[0], missing)
    // A machine with a real installation still resolves through the later
    // global candidates; one without must report every tried anchor.
    try {
      resolveSchema({ argv1: join(root, 'bin', 'dsh.js'), cwd: root, moduleDir: root, env: { MISSION_SCHEMA_ANCHOR: missing } })
    } catch (error) {
      assert.match(error.message, /MISSION_SCHEMA_ANCHOR|Đã thử/)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
