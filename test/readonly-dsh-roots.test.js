import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { resolveDshPackageDepRoots } = await import('../controller.js')
const { checkReadonlyTool } = await import('../guard.js')

test('resolveDshPackageDepRoots includes the real DSH install when running from a profile anchor', () => {
  const base = join(tmpdir(), 'mp-dsh-roots-profile')
  const profile = join(base, 'profiles', 'web')
  const installPkg = join(base, 'global', 'node_modules', '@deepseek-ai', 'dsh')
  const profileNested = join(profile, 'node_modules', '@deepseek-ai')
  const installNested = join(base, 'global', 'node_modules', '@deepseek-ai')

  const roots = resolveDshPackageDepRoots({
    anchor: profile,
    installDir: null,
    locateDshPackage: () => installPkg,
    exists: candidate => candidate === profileNested,
    realpath: candidate => candidate,
  })

  // Profile-local plugin deps stay available, and the separately installed
  // DSH package root is added even though it is not below the profile anchor.
  assert.deepEqual(roots, [profileNested, installNested])
})

test('resolveDshPackageDepRoots accepts a dsh package dir, DSH_INSTALL_DIR, and missing locators safely', () => {
  const base = join(tmpdir(), 'mp-dsh-roots-install')
  const installPkg = join(base, 'node_modules', '@deepseek-ai', 'dsh')
  const installNested = join(base, 'node_modules', '@deepseek-ai')

  assert.deepEqual(
    resolveDshPackageDepRoots({
      anchor: installPkg,
      installDir: null,
      locateDshPackage: () => null,
      exists: () => false,
      realpath: candidate => candidate,
    }),
    [installNested],
  )

  assert.deepEqual(
    resolveDshPackageDepRoots({
      anchor: '',
      installDir: base,
      locateDshPackage: () => null,
      exists: candidate => candidate === installNested,
      realpath: candidate => candidate,
    }),
    [installNested],
  )

  assert.deepEqual(
    resolveDshPackageDepRoots({
      anchor: '',
      installDir: null,
      locateDshPackage: () => null,
      exists: () => false,
      realpath: candidate => candidate,
    }),
    [],
  )
})

test('readonly guard allows reading installed DSH files via the resolved roots and still denies secrets', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mp-dsh-roots-guard-')))
  try {
    const repoDir = join(base, 'repo')
    const profile = join(base, 'profiles', 'web')
    const installPkg = join(base, 'usr', 'lib', 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(join(profile, 'node_modules', '@deepseek-ai'), { recursive: true })
    mkdirSync(installPkg, { recursive: true })
    writeFileSync(join(installPkg, 'package.json'), '{"name":"@deepseek-ai/dsh"}\n', 'utf8')

    const roots = resolveDshPackageDepRoots({
      anchor: profile,
      installDir: null,
      locateDshPackage: () => installPkg,
    })
    assert.ok(roots.includes(join(base, 'usr', 'lib', 'node_modules', '@deepseek-ai')))

    const allowed = checkReadonlyTool('read', { file_path: join(installPkg, 'package.json') }, {
      allowedRoots: [repoDir],
      readonlyDepRoots: roots,
    })
    assert.equal(allowed, undefined)

    const secret = join(base, 'root', '.ssh', 'id_ed25519')
    const denied = checkReadonlyTool('read', { file_path: secret }, {
      allowedRoots: [repoDir],
      readonlyDepRoots: roots,
    })
    assert.equal(denied?.info?.code, 'MISSION_READONLY_PATH_DENIED')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
