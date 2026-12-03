import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import defaultSchema, {
  importHostModule,
  loadSchemastery,
  resolveHostModule,
  resolveSchema,
  schemaAnchors,
  schemastery,
  validateSchemastery,
  z,
} from '../schema.js'

function fakeInstall(moduleSource = 'module.exports = { object() {}, string() {}, natural() {} }\n') {
  const root = mkdtempSync(join(tmpdir(), 'mission-schema-'))
  const pkg = join(root, 'node_modules', '@deepseek-ai', 'schemastery')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/schemastery', version: '3.19.0', main: 'index.js',
  }))
  writeFileSync(join(pkg, 'index.js'), moduleSource)
  return root
}

test('exports validated schemastery runtime via z, schemastery, and default', () => {
  assert.equal(z, schemastery)
  assert.equal(defaultSchema, schemastery)
  assert.equal(typeof z.object, 'function')
  assert.equal(typeof z.string, 'function')
  assert.equal(typeof z.natural, 'function')
})

test('tries standard Host resolution first when enabled, skipping anchor walk', () => {
  const fakeEntry = '/host/dsh/node_modules/@deepseek-ai/schemastery/index.js'
  let calledWith = null
  const found = resolveSchema({
    tryStandard: true,
    standardResolver: {
      resolve(specifier) {
        calledWith = specifier
        return fakeEntry
      },
    },
    argv1: '',
    cwd: tmpdir(),
    moduleDir: tmpdir(),
    env: {},
    fallbackPaths: [],
  })
  assert.equal(calledWith, '@deepseek-ai/schemastery')
  assert.equal(found.entry, fakeEntry)
  assert.equal(found.anchor, '/host/dsh')
})

test('prioritizes running Host (argv1) ahead of explicit env overrides and fallback paths', () => {
  const hostRoot = fakeInstall()
  const envRoot = fakeInstall()
  try {
    const anchors = schemaAnchors({
      argv1: join(hostRoot, 'bin', 'dsh.js'),
      cwd: tmpdir(),
      moduleDir: tmpdir(),
      env: { MISSION_SCHEMA_ANCHOR: envRoot, DSH_INSTALL_DIR: envRoot },
      fallbackPaths: [],
    })
    assert.equal(new Set(anchors).size, anchors.length)
    assert.ok(anchors.indexOf(hostRoot) < anchors.indexOf(envRoot))

    const found = resolveSchema({
      argv1: join(hostRoot, 'bin', 'dsh.js'),
      cwd: tmpdir(),
      moduleDir: tmpdir(),
      env: { MISSION_SCHEMA_ANCHOR: envRoot },
      fallbackPaths: [],
    })
    assert.equal(found.anchor, hostRoot)
    assert.match(found.entry, /schemastery[\\/]index\.js$/)
  } finally {
    rmSync(hostRoot, { recursive: true, force: true })
    rmSync(envRoot, { recursive: true, force: true })
  }
})

test('resolves relative argv1 against injected cwd rather than process.cwd()', () => {
  const root = fakeInstall()
  try {
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'dsh.js'), '')

    const anchors = schemaAnchors({
      argv1: join('bin', 'dsh.js'),
      cwd: root,
      moduleDir: tmpdir(),
      env: {},
      fallbackPaths: [],
    })
    assert.equal(anchors[0], join(root, 'bin', 'dsh.js'))
    assert.ok(anchors.includes(root))

    const found = resolveSchema({
      argv1: join('bin', 'dsh.js'),
      cwd: root,
      moduleDir: tmpdir(),
      env: {},
      fallbackPaths: [],
    })
    assert.equal(found.anchor, root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('honours explicit env overrides when argv1 does not supply the runtime', () => {
  const root = fakeInstall()
  try {
    const found = resolveSchema({
      argv1: '',
      cwd: tmpdir(),
      moduleDir: tmpdir(),
      env: { MISSION_SCHEMA_ANCHOR: root },
      fallbackPaths: [],
    })
    assert.equal(found.anchor, root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('throws structured not-found errors when no candidate supplies the runtime (T-02)', () => {
  const root = mkdtempSync(join(tmpdir(), 'mission-empty-'))
  try {
    const missing = join(root, 'missing')
    assert.throws(
      () => resolveSchema({
        argv1: join(root, 'bin', 'dsh.js'),
        cwd: root,
        moduleDir: root,
        env: { MISSION_SCHEMA_ANCHOR: missing },
        fallbackPaths: [],
      }),
      error => {
        assert.equal(error.code, 'MISSION_SCHEMA_NOT_FOUND')
        assert.match(error.message, /MISSION_SCHEMA_ANCHOR/)
        assert.match(error.message, /Đã thử/)
        assert.ok(Array.isArray(error.anchors) && error.anchors.includes(missing))
        return true
      },
    )

    assert.throws(
      () => resolveHostModule('@deepseek-ai/nonexistent-mission-test-pkg', {
        argv1: '',
        cwd: root,
        moduleDir: root,
        env: {},
        fallbackPaths: [],
      }),
      error => {
        assert.equal(error.code, 'MISSION_HOST_MODULE_NOT_FOUND')
        assert.equal(error.specifier, '@deepseek-ai/nonexistent-mission-test-pkg')
        return true
      },
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rejects invalid schemastery export shapes with a structured error instead of TypeError', () => {
  for (const invalid of [null, undefined, {}, { marker: true }, { object() {}, string() {} }]) {
    assert.throws(
      () => validateSchemastery(invalid, '/fake/schemastery/index.js'),
      error => {
        assert.equal(error.code, 'MISSION_INVALID_SCHEMASTERY')
        assert.match(error.message, /object\/string\/natural/)
        return true
      },
    )
  }

  const valid = { object() {}, string() {}, natural() {} }
  assert.equal(validateSchemastery(valid, '/ok'), valid)
  assert.equal(validateSchemastery({ default: valid }, '/ok-default'), valid)

  const brokenRoot = fakeInstall('module.exports = { marker: true }\n')
  try {
    assert.throws(
      () => loadSchemastery({
        argv1: join(brokenRoot, 'bin', 'dsh.js'),
        cwd: brokenRoot,
        moduleDir: brokenRoot,
        env: {},
        fallbackPaths: [],
      }),
      error => {
        assert.equal(error.code, 'MISSION_INVALID_SCHEMASTERY')
        assert.match(error.message, /MISSION_SCHEMA_ANCHOR/)
        return true
      },
    )
  } finally {
    rmSync(brokenRoot, { recursive: true, force: true })
  }
})

test('schemaAnchors handles malformed inputs defensively without throwing raw TypeError', () => {
  assert.ok(Array.isArray(schemaAnchors(null)))
  assert.ok(Array.isArray(schemaAnchors({ argv1: null, cwd: '', moduleDir: null, env: null, fallbackPaths: null })))
})

test('importHostModule tries bare import first and falls back to Host anchors', async () => {
  const pathMod = await importHostModule('node:path')
  assert.equal(typeof pathMod.join, 'function')

  const llmMod = await importHostModule('@deepseek-ai/dsh-llm')
  assert.equal(typeof llmMod.LlmRuntime, 'function')
})
