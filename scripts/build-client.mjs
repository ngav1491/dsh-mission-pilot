#!/usr/bin/env node
// Build the WebUI client bundle for @local/dsh-mission-pilot.
//
// `client-src/*.js` holds the browser-side factory body split into ordered,
// cohesive parts. This script wraps them back into the single
// `window.__ModuleLoader__.load({ id, factory(require) { … } })` module that DSH
// WebUI loads directly — no bundler, no dependencies, byte-stable output.
//
// Usage:
//   node scripts/build-client.mjs           # write client.js
//   node scripts/build-client.mjs --check   # verify client.js is up to date
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_DIR = join(ROOT, 'client-src')
const TARGET = join(ROOT, 'client.js')

export const HEADER = [
  'window.__ModuleLoader__.load({',
  "  id: '@local/dsh-mission-pilot',",
  '  factory(require) {',
].join('\n')

export const FOOTER = ['  },', '})'].join('\n')

/** Ordered part files (numeric prefix defines assembly order). */
export function clientParts(dir = SOURCE_DIR) {
  return readdirSync(dir)
    .filter(name => name.endsWith('.js'))
    .sort()
}

/** Assemble the module source from its parts. Pure; used by the build and its test. */
export function buildClientSource(dir = SOURCE_DIR) {
  const parts = clientParts(dir)
  if (parts.length === 0) throw new Error(`no client parts found in ${dir}`)
  const bodies = parts.map(name => {
    const text = readFileSync(join(dir, name), 'utf8').replace(/\s+$/u, '')
    if (!text.trim()) throw new Error(`client part ${name} is empty`)
    return text
  })
  return `${HEADER}\n${bodies.join('\n\n')}\n${FOOTER}\n`
}

function main(argv) {
  const check = argv.includes('--check')
  const next = buildClientSource()
  const current = readFileSync(TARGET, 'utf8')
  if (check) {
    if (next === current) {
      process.stdout.write('client.js is up to date with client-src/\n')
      return 0
    }
    process.stderr.write('client.js is stale: run `npm run build:client`\n')
    return 1
  }
  if (next === current) {
    process.stdout.write('client.js already up to date\n')
    return 0
  }
  writeFileSync(TARGET, next, 'utf8')
  process.stdout.write(`wrote ${TARGET}\n`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
