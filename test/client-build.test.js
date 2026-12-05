import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HEADER, FOOTER, buildClientSource, clientParts } from '../scripts/build-client.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

test('client.js is generated from client-src/ and never drifts', () => {
  // Assemble independently of the committed bundle: any hand edit to client.js
  // that is not mirrored in client-src/ fails here instead of shipping.
  const expected = buildClientSource()
  const actual = readFileSync(join(ROOT, 'client.js'), 'utf8')
  assert.equal(actual, expected, 'client.js is stale: run `npm run build:client`')
  assert.ok(expected.startsWith(HEADER), 'bundle must start with the module loader header')
  assert.ok(expected.endsWith(`${FOOTER}\n`), 'bundle must end with the module loader footer')
})

test('client parts stay ordered, non-empty, and cover the whole factory body', () => {
  const parts = clientParts()
  assert.ok(parts.length >= 8, `expected the UI split into cohesive parts, found ${parts.length}`)
  assert.deepEqual([...parts].sort(), parts, 'parts are assembled in filename (numeric prefix) order')
  for (const name of parts) {
    assert.match(name, /^\d{2}-[a-z0-9-]+\.js$/u, `unexpected part name: ${name}`)
    const text = readFileSync(join(ROOT, 'client-src', name), 'utf8')
    assert.ok(text.trim().length > 0, `part ${name} must not be empty`)
  }

  const bundle = readFileSync(join(ROOT, 'client.js'), 'utf8')
  for (const name of parts) {
    const text = readFileSync(join(ROOT, 'client-src', name), 'utf8').replace(/\s+$/u, '')
    assert.ok(bundle.includes(text), `client.js does not contain the body of ${name}`)
  }
  // The bundle exports exactly one module id and no second loader call.
  assert.equal(bundle.match(/__ModuleLoader__\.load\(/gu)?.length, 1)
})
