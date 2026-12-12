import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const REPO_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

const {
  stripWinExtendedPrefix,
  normalizePathCrossPlatform,
  samePathCrossPlatform,
  isPathInsideCrossPlatform,
  hasWindowsShortPathSegment,
  canonicalPathSync,
  canonicalPathWithMissingTailSync,
  spillSessionSubdir,
  matchDshSpillFilePath,
  resolveGitBinary,
  gitPlatformArgs,
  execFilePlatformOptions,
  atomicWriteSyncSafe,
  runEnvironmentDoctor,
  clearEnvironmentDoctorCache,
  executeFsInspect,
  formatEnvironmentDoctorText,
} = await import('../platform.js')

const {
  READONLY_ALLOWED_TOOLS,
  READONLY_PATH_ARGS,
  isPathInside,
  inspectUserTestingShellCommand,
  checkUserTestingTool,
  checkReadonlyTool,
  checkPlanningTool,
  checkRuntimeProtectedTool,
} = await import('../guard.js')

const {
  CORE_READ_TOOLS,
  buildRoleAllowlist,
  buildRepoFingerprint,
  shouldKeepPromptSection,
  applyAgentIsolation,
} = await import('../capabilities.js')

const {
  inspectGitRepo,
  bootstrapGitBaseline,
} = await import('../worktree.js')

const {
  ensureIntegrationNodeModules,
  removeIntegrationNodeModules,
} = await import('../integration.js')

const { buildDefaultFallbackPaths } = await import('../schema.js')
const { createController } = await import('../controller.js')
const {
  buildValidatorPrompt,
  buildWorkerPrompt,
  GIT_BOOTSTRAP_QUESTION_ID,
  GIT_BOOTSTRAP_CONFIRM_LABEL,
  GIT_BOOTSTRAP_CANCEL_LABEL,
  REVIEW_QUESTION_ID,
  APPROVE_LABEL,
} = await import('../plan-review.js')
const { MISSION_FS_INSPECT, MISSION_GIT_INSPECT, registerMissionTools } = await import('../tools.js')

function initGitRepo(dir, { commit = true } = {}) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' })
  if (commit) {
    writeFileSync(join(dir, 'README.md'), '# hello\n')
    execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' })
  }
}

test('platform.js: stripWinExtendedPrefix, normalizePathCrossPlatform, samePathCrossPlatform, and isPathInsideCrossPlatform handle Windows paths on Linux', () => {
  assert.equal(stripWinExtendedPrefix('\\\\?\\C:\\Users\\Alice\\proj'), 'C:\\Users\\Alice\\proj')
  assert.equal(stripWinExtendedPrefix('\\\\?\\UNC\\srv\\share\\dir'), '\\\\srv\\share\\dir')
  assert.equal(stripWinExtendedPrefix('//?/C:/Users/Alice'), 'C:/Users/Alice')
  assert.equal(stripWinExtendedPrefix('/tmp/foo'), '/tmp/foo')

  assert.equal(normalizePathCrossPlatform('C:\\Users\\Alice\\Proj\\', 'win32'), 'c:/users/alice/proj')
  assert.equal(normalizePathCrossPlatform('c:/users//alice/./proj/', 'win32'), 'c:/users/alice/proj')
  assert.equal(normalizePathCrossPlatform('C:\\', 'win32'), 'c:/')
  assert.equal(normalizePathCrossPlatform('\\\\?\\UNC\\SRV\\Share\\Sub\\', 'win32'), '//srv/share/sub')
  assert.equal(normalizePathCrossPlatform('/Var//Tmp/Dir/', 'linux'), '/Var/Tmp/Dir')

  assert.equal(samePathCrossPlatform('C:\\Users\\Dev\\App', 'c:/users/dev/app/', 'win32'), true)
  assert.equal(samePathCrossPlatform('\\\\?\\C:\\Users\\Dev\\App', 'c:\\users\\dev\\app', 'win32'), true)
  assert.equal(samePathCrossPlatform('/Tmp/App', '/tmp/app', 'linux'), false)

  // Containment: drive casing, mixed slashes, extended prefix, UNC, cross-drive, sibling & traversal bypasses
  assert.equal(isPathInsideCrossPlatform('C:\\Users\\Dev\\Proj\\src\\a.js', 'c:/users/dev/proj', { platform: 'win32' }), true)
  assert.equal(isPathInsideCrossPlatform('\\\\?\\C:\\Users\\Dev\\Proj\\src\\a.js', 'C:\\Users\\Dev\\Proj', { platform: 'win32' }), true)
  assert.equal(isPathInsideCrossPlatform('C:\\Users\\Dev\\Proj', 'c:/users/dev/proj', { allowEqual: true, platform: 'win32' }), true)
  assert.equal(isPathInsideCrossPlatform('C:\\Users\\Dev\\Proj', 'c:/users/dev/proj', { allowEqual: false, platform: 'win32' }), false)
  assert.equal(isPathInsideCrossPlatform('C:\\Users\\Dev\\Proj2\\a.js', 'C:\\Users\\Dev\\Proj', { platform: 'win32' }), false)
  assert.equal(isPathInsideCrossPlatform('C:\\Users\\Dev\\Proj\\..\\secret\\a.js', 'C:\\Users\\Dev\\Proj', { platform: 'win32' }), false)
  assert.equal(isPathInsideCrossPlatform('D:\\Users\\Dev\\Proj\\a.js', 'C:\\Users\\Dev\\Proj', { platform: 'win32' }), false)
  assert.equal(isPathInsideCrossPlatform('\\\\?\\UNC\\srv\\share\\sub\\a.txt', '//SRV/share', { platform: 'win32' }), true)
  assert.equal(isPathInsideCrossPlatform('//srv/share2/a.txt', '//srv/share', { platform: 'win32' }), false)
  assert.equal(isPathInsideCrossPlatform('C:\\foo', 'C:\\', { platform: 'win32' }), true)

  // guard.isPathInside delegates cleanly with platform option
  assert.equal(isPathInside('\\\\?\\C:\\Work\\repo\\a.js', 'c:/work/repo', { platform: 'win32' }), true)
  assert.equal(isPathInside('D:\\Work\\repo\\a.js', 'C:\\Work\\repo', { platform: 'win32' }), false)
})

test('platform.js: resolveGitBinary, gitPlatformArgs, execFilePlatformOptions, and schema.js Windows fallback paths', () => {
  // Windows PATH hit
  const hitPath = resolveGitBinary({
    platform: 'win32',
    env: { Path: 'C:\\Windows\\System32;C:\\Tools\\Git\\cmd' },
    existsFn: p => p === 'C:\\Tools\\Git\\cmd\\git.exe',
  })
  assert.equal(hitPath, 'C:\\Tools\\Git\\cmd\\git.exe')

  // Windows ProgramFiles fallback
  const hitPf = resolveGitBinary({
    platform: 'win32',
    env: { Path: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' },
    existsFn: p => p === 'C:\\Program Files\\Git\\cmd\\git.exe',
  })
  assert.equal(hitPf, 'C:\\Program Files\\Git\\cmd\\git.exe')

  // Windows LocalAppData fallback
  const hitLocal = resolveGitBinary({
    platform: 'win32',
    env: { Path: '', LocalAppData: 'C:\\Users\\Dev\\AppData\\Local' },
    existsFn: p => p === 'C:\\Users\\Dev\\AppData\\Local\\Programs\\Git\\cmd\\git.exe',
  })
  assert.equal(hitLocal, 'C:\\Users\\Dev\\AppData\\Local\\Programs\\Git\\cmd\\git.exe')

  // Missing git binary
  assert.equal(resolveGitBinary({ platform: 'win32', env: { Path: '' }, existsFn: () => false }), null)
  assert.equal(resolveGitBinary({ platform: 'linux', env: { PATH: '' }, existsFn: () => false }), null)

  assert.deepEqual(gitPlatformArgs('win32'), ['-c', 'core.longpaths=true'])
  assert.deepEqual(gitPlatformArgs('linux'), [])
  assert.deepEqual(execFilePlatformOptions({ timeout: 5000 }, 'win32'), { timeout: 5000, windowsHide: true })
  assert.deepEqual(execFilePlatformOptions({ timeout: 5000 }, 'linux'), { timeout: 5000 })

  const winFallbacks = buildDefaultFallbackPaths({
    platform: 'win32',
    env: {
      APPDATA: 'C:\\Users\\Dev\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local',
    },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
  })
  assert.ok(winFallbacks.includes('C:\\Users\\Dev\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh'))
  assert.ok(winFallbacks.includes('C:\\Users\\Dev\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@deepseek-ai\\dsh'))
  assert.ok(winFallbacks.includes('C:\\Program Files\\nodejs\\node_modules\\@deepseek-ai\\dsh'))
})

test('platform.js: atomicWriteSyncSafe retries EPERM/EBUSY rename on win32 and tolerates win32 chmod errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mission-atomic-win-'))
  try {
    const target = join(dir, 'state.json')
    let renameCalls = 0
    let chmodCalls = 0
    const writtenTemps = []
    atomicWriteSyncSafe(target, '{"ok":true}\n', {
      platform: 'win32',
      maxRetries: 4,
      retryDelayMs: 1,
      fsOps: {
        mkdirSync,
        writeFileSync(p, c, opts) {
          writtenTemps.push(p)
          return writeFileSync(p, c, opts)
        },
        renameSync(src, dest) {
          renameCalls++
          if (renameCalls < 3) {
            const err = new Error('transient antivirus lock')
            err.code = renameCalls === 1 ? 'EPERM' : 'EBUSY'
            throw err
          }
          writeFileSync(dest, readFileSync(src, 'utf8'))
          rmSync(src, { force: true })
        },
        chmodSync() {
          chmodCalls++
          const err = new Error('not supported on win32')
          err.code = 'ENOSYS'
          throw err
        },
        rmSync,
      },
    })
    assert.equal(renameCalls, 3)
    assert.equal(chmodCalls, 1)
    assert.equal(readFileSync(target, 'utf8'), '{"ok":true}\n')
    assert.equal(existsSync(writtenTemps[0]), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('guard.js: PowerShell (pwsh) scanner handles $null/NUL, backtick escapes, here-strings, .exe/.cmd, and Windows mutating cmdlets', () => {
  // Allowed PowerShell verification commands
  for (const cmd of [
    'node .\\test\\app.test.js',
    'npm test >$null',
    'npm test 2>$null',
    'npm test *>$null',
    'npm test > NUL',
    'npm test 2>&1',
    'npm test *>&1',
    'node -e "console.log(`"hello > world`")"',
    "node -e @'\nconst x = 1 > 0;\nSet-Content foo bar\n'@",
    'node -e @"\nconst x = 1 > 0;\n"@',
    'git.exe status --short',
    'npm.cmd test',
    'iwr http://127.0.0.1:3000/health',
    'irm http://127.0.0.1:3000/api/status',
  ]) {
    assert.equal(
      inspectUserTestingShellCommand(cmd, 0, { shell: 'pwsh', platform: 'win32' }),
      null,
      `pwsh command should be allowed: ${cmd}`,
    )
  }

  // Denied PowerShell / Windows mutating commands & bypasses
  for (const cmd of [
    'Set-Content -Path a.txt -Value "x"',
    'sc a.txt "x"',
    'Add-Content a.txt "x"',
    'ac a.txt "x"',
    'echo hi | Out-File a.txt',
    'New-Item -ItemType File a.txt',
    'ni a.txt',
    'md newdir',
    'Remove-Item a.txt',
    'ri a.txt',
    'del a.txt',
    'erase a.txt',
    'rd /s /q build',
    'rm a.txt',
    'Copy-Item a.txt b.txt',
    'cpi a.txt b.txt',
    'copy a.txt b.txt',
    'Move-Item a.txt b.txt',
    'mi a.txt b.txt',
    'move a.txt b.txt',
    'Rename-Item a.txt b.txt',
    'ren a.txt b.txt',
    'rni a.txt b.txt',
    'Clear-Content a.txt',
    'clc a.txt',
    'Set-Item Env:FOO bar',
    'si Env:FOO bar',
    'Set-ItemProperty -Path a.txt -Name IsReadOnly -Value $false',
    'sp -Path a.txt -Name IsReadOnly -Value $false',
    'Clear-Item Env:FOO',
    'cli Env:FOO',
    'Clear-ItemProperty -Path a.txt -Name X',
    'clp -Path a.txt -Name X',
    'Remove-ItemProperty -Path a.txt -Name X',
    'rp -Path a.txt -Name X',
    'New-ItemProperty -Path a.txt -Name X -Value 1',
    'Rename-ItemProperty -Path a.txt -Name X -NewName Y',
    'rnp -Path a.txt -Name X -NewName Y',
    'Set-Acl a.txt $acl',
    'kill -Name node',
    'Export-Csv out.csv',
    'epcsv out.csv',
    'Invoke-WebRequest https://example.com -OutFile a.txt',
    'iwr https://example.com -OutFile:a.txt',
    'Invoke-RestMethod https://example.com -OutFile=a.txt',
    'irm https://example.com -outf a.txt',
    'curl https://example.com -OutFile a.txt',
    'wget https://example.com -OutFile:a.txt',
    'echo hi | Tee-Object a.txt',
    'icacls a.txt /grant Everyone:F',
    'attrib +r a.txt',
    'robocopy src dst',
    'xcopy src dst',
    'mklink a b',
    'Restart-Service dsh-web',
    'Stop-Service dsh-web',
    'Start-Service dsh-web',
    'Stop-Process -Name node',
    'git.exe commit -m "hack"',
    '& "C:\\Program Files\\Git\\cmd\\git.exe" push origin main',
    'C:\\Git\\cmd\\git.exe push origin main',
    'npm.cmd install evil-pkg',
    'pnpm.cmd add evil-pkg',
    'rm.exe -rf .',
    'echo hi > out.txt',
    'echo hi *> out.txt',
    'echo $(Remove-Item secret.txt)',
    'node -e @"\n$(Set-Content a.txt x)\n"@',
  ]) {
    const violation = inspectUserTestingShellCommand(cmd, 0, { shell: 'pwsh', platform: 'win32' })
    assert.ok(violation, `pwsh command MUST be denied: ${cmd}`)
  }

  // checkUserTestingTool passes shell='pwsh' for pwsh/pwsh_persistent
  const wt = '/tmp/int-wt'
  assert.equal(checkUserTestingTool('pwsh', { command: 'npm test *>$null' }, { allowedRoots: [wt], integrationWorktree: wt }), undefined)
  assert.equal(checkUserTestingTool('pwsh', { command: 'Set-Content a.txt 1' }, { allowedRoots: [wt], integrationWorktree: wt })?.info?.code, 'MISSION_USER_TESTING_COMMAND_DENIED')
  assert.equal(checkUserTestingTool('pwsh_persistent', { command: 'git.exe reset --hard' }, { allowedRoots: [wt], integrationWorktree: wt })?.info?.code, 'MISSION_USER_TESTING_COMMAND_DENIED')

  // Runtime protected guard: $env:DSH_HOME, Set-Location/sl/cd /d, and case-insensitive allowWorktreePath
  const winOpts = {
    platform: 'win32',
    dshHome: 'C:\\Users\\Alice\\.dsh',
    storageDir: 'C:\\Users\\Alice\\.dsh\\storages\\mission-pilot',
    cwd: 'C:\\Users\\Alice\\repo',
  }
  assert.equal(checkRuntimeProtectedTool('pwsh', { command: 'Set-Location $env:DSH_HOME\\storages\\mission-pilot' }, winOpts).allowed, false)
  assert.equal(checkRuntimeProtectedTool('pwsh', { command: 'sl "C:\\Users\\Alice\\.dsh\\bundles\\dsh-mission-pilot-0.4.3"' }, winOpts).allowed, false)
  assert.equal(checkRuntimeProtectedTool('pwsh', { command: 'cd /d c:/users/alice/.dsh/storages/mission-pilot' }, winOpts).allowed, false)
  assert.equal(checkRuntimeProtectedTool('write', { file_path: '$env:DSH_HOME\\storages\\mission-pilot\\workspace-profiles.json' }, winOpts).allowed, false)

  // Allowed inside worker's own worktree even with mixed case/slashes on win32
  const wtWinOpts = {
    ...winOpts,
    cwd: 'C:\\Users\\Alice\\.dsh\\storages\\mission-pilot\\worktrees\\m1\\t1',
    allowWorktreePath: 'C:\\Users\\Alice\\.dsh\\storages\\mission-pilot\\worktrees\\m1\\t1',
  }
  assert.equal(
    checkRuntimeProtectedTool('pwsh', { command: 'node c:/users/alice/.dsh/storages/mission-pilot/worktrees/m1/t1/test/app.test.js' }, wtWinOpts).allowed,
    true,
  )
})

test('guard.js: mission_fs_inspect is allowlisted for readonly & planning with strict path containment and symlink refusal', () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-fs-guard-'))
  try {
    const ws = join(base, 'ws')
    const outside = join(base, 'outside')
    mkdirSync(ws, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(ws, 'ok.txt'), 'hello\n')
    writeFileSync(join(outside, 'secret.txt'), 'secret\n')
    symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape.txt'))

    assert.ok(READONLY_ALLOWED_TOOLS.has('mission_fs_inspect'))
    assert.deepEqual(READONLY_PATH_ARGS.mission_fs_inspect, ['path'])
    assert.equal(checkPlanningTool('mission_fs_inspect', { approved: false, phase: 'planning' }), undefined)
    assert.equal(checkReadonlyTool('mission_fs_inspect', { op: 'read', path: 'ok.txt' }, { allowedRoots: [ws] }), undefined)
    assert.equal(
      checkReadonlyTool('mission_fs_inspect', { op: 'read', path: '../outside/secret.txt' }, { allowedRoots: [ws] })?.info?.code,
      'MISSION_READONLY_PATH_DENIED',
    )
    assert.equal(
      checkReadonlyTool('mission_fs_inspect', { op: 'read', path: join(ws, 'escape.txt') }, { allowedRoots: [ws] })?.info?.code,
      'MISSION_READONLY_PATH_DENIED',
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('integration.js: ensureIntegrationNodeModules uses junction on win32 and removeIntegrationNodeModules cleans via samePathCrossPlatform', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-junction-'))
  try {
    const repo = join(base, 'repo')
    const intWt = join(base, 'int-wt')
    mkdirSync(join(repo, 'node_modules'), { recursive: true })
    mkdirSync(intWt, { recursive: true })
    initGitRepo(repo)
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n')

    const calls = []
    const winRes = await ensureIntegrationNodeModules(repo, intWt, {
      platform: 'win32',
      symlinkFn: async (src, dst, type) => {
        calls.push({ src, dst, type })
      },
    })
    assert.equal(winRes.linked, true)
    assert.equal(winRes.type, 'junction')
    assert.equal(calls[0].type, 'junction')

    // Real POSIX symlink create + remove round-trip
    const posixRes = await ensureIntegrationNodeModules(repo, intWt, { platform: 'linux' })
    assert.equal(posixRes.linked, true)
    assert.equal(posixRes.type, 'dir')
    const removed = await removeIntegrationNodeModules(repo, intWt, { platform: 'linux' })
    assert.equal(removed, true)
    assert.equal(existsSync(join(intWt, 'node_modules')), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('platform.js: executeFsInspect pure-Node list/glob/grep/read, rg fallback, binary/ignore skip, 32KB cap, and symlink containment', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-fs-inspect-'))
  try {
    const ws = join(base, 'ws')
    const outside = join(base, 'outside')
    mkdirSync(join(ws, 'src'), { recursive: true })
    mkdirSync(join(ws, '.git'), { recursive: true })
    mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(outside, { recursive: true })

    writeFileSync(join(ws, 'src', 'app.js'), 'export function greet() {\n  return "HelloWorld"\n}\n')
    writeFileSync(join(ws, 'src', 'notes.md'), 'lowercase helloworld note\n')
    writeFileSync(join(ws, '-dash-file.js'), 'export const dash = "HelloWorld"\n')
    writeFileSync(join(ws, 'src', 'bin.dat'), Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6f]))
    writeFileSync(join(ws, '.git', 'HEAD'), 'ref: refs/heads/HelloWorld\n')
    writeFileSync(join(ws, '.git', 'config'), '[core]\n  bare = false\n')
    writeFileSync(join(ws, 'node_modules', 'pkg', 'index.js'), 'HelloWorld\n')
    mkdirSync(join(ws, 'src', 'node_modules', 'nested'), { recursive: true })
    writeFileSync(join(ws, 'src', 'node_modules', 'nested', 'x.js'), 'HelloWorld\n')
    writeFileSync(join(ws, 'big.txt'), 'A'.repeat(40_000) + '\n')
    writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET\n')
    symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape.txt'))

    const listed = await executeFsInspect({ op: 'list', rootDir: ws })
    assert.equal(listed.ok, true)
    assert.match(listed.output, /src\//)
    assert.match(listed.output, /big\.txt/)

    const globbed = await executeFsInspect({ op: 'glob', rootDir: ws, pattern: 'src/**/*.js' })
    assert.equal(globbed.engine, 'node')
    assert.equal(globbed.output.trim(), 'src/app.js')

    // Regression: system `rg` acceleration for glob & grep MUST NEVER leak .git/** or node_modules/**
    // and MUST handle leading-dash patterns safely without flag injection.
    const liveRg = ['/usr/bin/rg', '/usr/local/bin/rg'].find(p => existsSync(p))
    if (liveRg) {
      const rgGlobAll = await executeFsInspect({ op: 'glob', rootDir: ws, pattern: '**/*', systemRgPath: liveRg })
      assert.equal(rgGlobAll.engine, 'rg')
      assert.match(rgGlobAll.output, /src\/app\.js/)
      assert.doesNotMatch(rgGlobAll.output, /(?:^|\/)\.git(?:\/|$)|(?:^|\/)node_modules(?:\/|$)/)

      const rgGlobGit = await executeFsInspect({ op: 'glob', rootDir: ws, pattern: '.git/**', systemRgPath: liveRg })
      assert.equal(rgGlobGit.matchesCount, 0)
      assert.equal(rgGlobGit.output, '')

      const rgGlobDash = await executeFsInspect({ op: 'glob', rootDir: ws, pattern: '-dash*', systemRgPath: liveRg })
      assert.equal(rgGlobDash.engine, 'rg')
      assert.equal(rgGlobDash.output.trim(), '-dash-file.js')

      const rgGrepAll = await executeFsInspect({
        op: 'grep',
        rootDir: ws,
        pattern: 'HelloWorld',
        include: '**/*',
        systemRgPath: liveRg,
      })
      assert.equal(rgGrepAll.engine, 'rg')
      assert.match(rgGrepAll.output, /src\/app\.js:2:/)
      assert.doesNotMatch(rgGrepAll.output, /(?:^|\/)\.git(?:\/|$)|(?:^|\/)node_modules(?:\/|$)/)
    }

    // Pure-Node grep (skips .git, node_modules, binary files; honors include & caseInsensitive)
    const grepped = await executeFsInspect({
      op: 'grep',
      rootDir: ws,
      pattern: 'HelloWorld',
      caseInsensitive: true,
    })
    assert.equal(grepped.engine, 'node')
    assert.match(grepped.output, /src\/app\.js:2:/)
    assert.match(grepped.output, /src\/notes\.md:1:/)
    assert.doesNotMatch(grepped.output, /node_modules|\.git|bin\.dat/)

    const greppedInclude = await executeFsInspect({
      op: 'grep',
      rootDir: ws,
      pattern: 'helloworld',
      include: '*.js',
      caseInsensitive: true,
    })
    assert.match(greppedInclude.output, /src\/app\.js:2:/)
    assert.doesNotMatch(greppedInclude.output, /notes\.md/)

    // Broken systemRgPath automatically falls back to pure-Node without error
    const greppedFallback = await executeFsInspect({
      op: 'grep',
      rootDir: ws,
      pattern: 'HelloWorld',
      systemRgPath: '/nonexistent/broken-rg-bin',
    })
    assert.equal(greppedFallback.ok, true)
    assert.equal(greppedFallback.engine, 'node')
    assert.match(greppedFallback.output, /src\/app\.js:2:/)

    // Read with offset/limit + 32 KB cap
    const readSlice = await executeFsInspect({ op: 'read', rootDir: ws, targetPath: 'src/app.js', offset: 2, limit: 1 })
    assert.equal(readSlice.output, '2:   return "HelloWorld"')
    assert.equal(readSlice.totalLines, 4)
    assert.equal(readSlice.truncated, true)

    const readBig = await executeFsInspect({ op: 'read', rootDir: ws, targetPath: 'big.txt' })
    assert.equal(readBig.truncated, true)
    assert.ok(Buffer.byteLength(readBig.output, 'utf8') < 34 * 1024)

    // Containment & symlink escape rejection
    await assert.rejects(
      () => executeFsInspect({ op: 'read', rootDir: ws, targetPath: '../outside/secret.txt' }),
      /ngoài thư mục/,
    )
    await assert.rejects(
      () => executeFsInspect({ op: 'read', rootDir: ws, targetPath: 'escape.txt' }),
      /symlink/,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('platform.js: runEnvironmentDoctor checks healthy Linux vs simulated degraded Windows + caching', async () => {
  clearEnvironmentDoctorCache()
  // Healthy Linux on this repo
  const healthyCtx = {
    get(name) {
      if (name === 'tools') {
        return { definitions: () => ['read', 'write', 'edit', 'glob', 'grep', 'bash'].map(n => ({ name: n })) }
      }
      return undefined
    },
  }
  const linuxReport = await runEnvironmentDoctor(healthyCtx, { cwd: REPO_DIR, force: true })
  assert.equal(linuxReport.overall, 'ok')
  assert.equal(linuxReport.gitState, 'ready')
  assert.equal(linuxReport.shellTool, 'bash')
  assert.equal(linuxReport.needsFsFallback, false)
  assert.ok(linuxReport.checks.every(c => c.status === 'ok'))

  // Simulated broken Windows (no @vscode/ripgrep, no system rg, powershell 5.1 only, longpaths off, no_git)
  const winReport = await runEnvironmentDoctor(null, {
    cwd: 'C:\\Users\\Dev\\PlainFolder',
    platform: 'win32',
    arch: 'x64',
    probes: {
      liveToolNames: new Set(['pwsh', 'read', 'write', 'edit']),
      gitBinary: 'C:\\Program Files\\Git\\cmd\\git.exe',
      pwshBin: null,
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      vscodeRg: { ok: false, rgPath: null, error: 'optionalDependency missing' },
      systemRg: { ok: false, path: null },
      workspaceGit: { gitState: 'no_git', topLevel: null, head: null, gitBinary: 'C:\\Program Files\\Git\\cmd\\git.exe' },
      longPathsEnabled: false,
      execFn: async (_bin, args) => {
        if (args.includes('--version')) return { stdout: 'git version 2.45.2.windows.1\n', stderr: '' }
        return { stdout: '', stderr: '' }
      },
    },
  })
  assert.equal(winReport.platform, 'win32')
  assert.equal(winReport.overall, 'warn')
  assert.equal(winReport.gitState, 'no_git')
  assert.equal(winReport.shellTool, 'pwsh')
  assert.equal(winReport.needsFsFallback, true)
  const rgCheck = winReport.checks.find(c => c.id === 'ripgrep')
  assert.equal(rgCheck.status, 'warn')
  assert.match(rgCheck.installHint, /winget install --id BurntSushi\.ripgrep\.MSVC/)
  const longCheck = winReport.checks.find(c => c.id === 'longpaths')
  assert.equal(longCheck.status, 'warn')
  assert.match(longCheck.installHint, /git config --global core\.longpaths true/)

  const formatted = formatEnvironmentDoctorText(winReport, { fsInspectFallback: 'auto' })
  assert.match(formatted, /mission_fs_inspect fallback: ACTIVE/)
  assert.match(formatted, /winget install/)
})

test('capabilities.js: host FS aliases, pwsh pty section, anti-blindness safety guard, and R11 Option-B clean seam', async () => {
  for (const alias of ['mission_fs_inspect', 'read_file', 'view_file', 'list_dir', 'search_files', 'find_by_name', 'grep_search']) {
    assert.ok(CORE_READ_TOOLS.includes(alias), `CORE_READ_TOOLS missing ${alias}`)
  }
  assert.equal(shouldKeepPromptSection('tool:pty', { allowToolSet: new Set(['pwsh']) }), true)
  assert.equal(shouldKeepPromptSection('tool:pty-panel', { allowToolSet: new Set(['pwsh']) }), true)

  // Non-Git excludes mission_git_inspect from Workers & Validators
  const nonGitScrutiny = buildRoleAllowlist('validator_scrutiny', { isGitReady: false, fsInspectActive: false })
  assert.equal(nonGitScrutiny.includes('mission_git_inspect'), false)
  assert.equal(nonGitScrutiny.includes('mission_fs_inspect'), false)

  const nonGitWithFallback = buildRoleAllowlist('validator_scrutiny', { isGitReady: false, fsInspectActive: true })
  assert.equal(nonGitWithFallback.includes('mission_git_inspect'), false)
  assert.equal(nonGitWithFallback.includes('mission_fs_inspect'), true)

  // Anti-blindness safety guard: host only exposes custom read tool names -> never blinds agent to 0 file tools
  let restrictedAllow = null
  const warnings = []
  const fakeAgent = {
    ctx: {
      tools: {
        view: () => ({ restrictableNames: new Set(['custom_read_file', 'custom_search_tree', 'bash', 'write']) }),
        restrict: ({ allow }) => {
          restrictedAllow = allow
          return () => {}
        },
      },
    },
  }
  const dispose = await applyAgentIsolation(fakeAgent, {
    toolIsolation: 'strict',
    allowTools: ['read', 'glob', 'grep'],
    filterPromptSections: false,
  }, {
    logger: { warn: msg => warnings.push(msg) },
  })
  dispose()
  assert.ok(Array.isArray(restrictedAllow))
  assert.ok(restrictedAllow.includes('custom_read_file'))
  assert.ok(restrictedAllow.includes('custom_search_tree'))
  assert.equal(restrictedAllow.includes('bash'), false)
  assert.equal(restrictedAllow.includes('write'), false)
  assert.ok(warnings.some(w => /0 công cụ đọc tệp/.test(w)))

  // R11 Option-B seam invariant: capabilities.js, curator.js, platform.js must NEVER import orchestration modules
  const forbiddenImportRe = /from\s+['"]\.\/(?:controller|plan-review|worktree|integration|repo-mirror|projection)\.js['"]/
  for (const modFile of ['capabilities.js', 'curator.js', 'platform.js']) {
    const src = readFileSync(join(REPO_DIR, modFile), 'utf8')
    assert.equal(forbiddenImportRe.test(src), false, `R11 violation in ${modFile}`)
  }
})

test('worktree.js: inspectGitRepo gitState variants and bootstrapGitBaseline (--allow-empty without staging untracked files)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-git-bootstrap-'))
  try {
    const plain = join(base, 'plain')
    const unborn = join(base, 'unborn')
    const bare = join(base, 'bare.git')
    mkdirSync(plain, { recursive: true })
    mkdirSync(unborn, { recursive: true })
    mkdirSync(bare, { recursive: true })

    writeFileSync(join(plain, '.env'), 'SECRET=123\n')
    writeFileSync(join(plain, 'notes.txt'), 'untracked note\n')
    initGitRepo(unborn, { commit: false })
    writeFileSync(join(unborn, '.env'), 'SECRET=456\n')
    execFileSync('git', ['init', '--bare'], { cwd: bare, stdio: 'pipe' })

    const plainInfo = await inspectGitRepo(plain)
    assert.equal(plainInfo.gitState, 'no_git')
    assert.equal(plainInfo.hasCommits, false)
    assert.ok(plainInfo.gitBinary)

    const unbornInfo = await inspectGitRepo(unborn)
    assert.equal(unbornInfo.gitState, 'unborn_head')
    assert.equal(unbornInfo.hasCommits, false)

    const bareInfo = await inspectGitRepo(bare)
    assert.equal(bareInfo.gitState, 'bare')

    const noBinInfo = await inspectGitRepo(plain, { gitBinary: null })
    assert.equal(noBinInfo.gitState, 'no_git_binary')
    assert.equal(noBinInfo.gitBinary, null)

    // Bootstrap plain dir: runs git init + --allow-empty commit, NEVER stages .env/notes.txt
    const bootPlain = await bootstrapGitBaseline(plain)
    assert.equal(bootPlain.gitState, 'ready')
    assert.equal(bootPlain.hasCommits, true)
    assert.ok(bootPlain.head)
    const trackedPlain = execFileSync('git', ['ls-files'], { cwd: plain, encoding: 'utf8' }).trim()
    assert.equal(trackedPlain, '', 'bootstrapGitBaseline MUST NEVER run git add on untracked/sensitive files')

    // Bootstrap unborn repo: keeps .env untracked
    const bootUnborn = await bootstrapGitBaseline(unborn, { allowInit: false })
    assert.equal(bootUnborn.gitState, 'ready')
    assert.equal(execFileSync('git', ['ls-files'], { cwd: unborn, encoding: 'utf8' }).trim(), '')

    // Bare repo refuses bootstrap
    await assert.rejects(() => bootstrapGitBaseline(bare), /bare repository/i)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('Non-Git Validator hides mission_git_inspect, cleans prompts, gitInspect returns structured JSON, and proposePlan offers 1-click Git Bootstrap', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-nongit-flow-'))
  try {
    const plainDir = join(base, 'plain-project')
    mkdirSync(plainDir, { recursive: true })
    writeFileSync(join(plainDir, 'notes.md'), '# Project notes\n')
    writeFileSync(join(plainDir, '.env'), 'API_KEY=secret\n')

    const leadRoute = { provider: 'p', model: 'm' }
    const leadAgent = {
      session: { id: 's-nongit' },
      options: leadRoute,
      followup() {},
    }
    const registeredTools = new Map()
    const dispatchedPrompts = []
    const askLog = []
    let bootstrapChoice = GIT_BOOTSTRAP_CONFIRM_LABEL

    const services = {
      agents: { get: id => (id === leadAgent.session.id ? leadAgent : undefined) },
      subagents: { rootOf: a => a },
      workingDirectory: { get: () => plainDir },
      llm: { resolveCallConfig: async r => ({ ...r }) },
      tools: {
        definitions: () => ['read', 'write', 'edit', 'glob', 'grep', 'bash'].map(name => ({ name })),
        register(def, opts) {
          registeredTools.set(def.name, { def, opts })
          return () => {}
        },
        guard() { return () => {} },
      },
      systemPrompt: {
        section() { return () => {} },
        context() { return () => {} },
      },
      userQuestions: {
        async ask({ questions }) {
          askLog.push(questions[0].id)
          if (questions[0].id === GIT_BOOTSTRAP_QUESTION_ID) {
            return { answers: [{ id: GIT_BOOTSTRAP_QUESTION_ID, selected: [bootstrapChoice] }] }
          }
          return { answers: [{ id: REVIEW_QUESTION_ID, selected: [APPROVE_LABEL] }] }
        },
      },
    }
    const ctx = {
      get: k => services[k],
      tools: services.tools,
      systemPrompt: services.systemPrompt,
      logger: { warn() {} },
    }

    clearEnvironmentDoctorCache()
    const control = createController(ctx, { lead: leadRoute, worker: leadRoute, validator: leadRoute }, {
      stateDir: join(base, 'state'),
      wakeBatchMs: 0,
      dispatch: async (_ctx, _inv, spec) => {
        dispatchedPrompts.push({ name: spec.name, label: spec.label, prompt: spec.prompt, childId: spec.childId })
        return {
          name: spec.name,
          childId: spec.childId,
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              verdict: 'PASS',
              summary: 'Verified workspace files directly.',
              blockers: [],
              notes: [],
              assertion_results: [],
              knowledge_notes: [],
            },
            output: [],
          }),
          dispose: async () => {},
        }
      },
    })
    registerMissionTools(ctx, control)

    try {
      // 1. Start mission on plain non-Git folder
      const start = await control.handler({
        agent: leadAgent,
        rawInput: 'Audit non-git workspace',
        attachments: [],
        signal: new AbortController().signal,
        commandId: 'c1',
      })
      assert.equal(start.kind, 'success')
      const plan = control.getPlan(leadAgent)
      assert.equal(plan.repoFingerprint.gitState, 'no_git')

      // Healthy Linux host with read/glob/grep -> mission_fs_inspect `when` MUST be false (0 tokens!)
      const fsEntry = registeredTools.get(MISSION_FS_INSPECT)
      assert.equal(fsEntry.opts.when({ agent: leadAgent }), false)

      // 2. gitInspect on non-Git returns structured non-error JSON instead of throwing fatal error
      const gitRes = await control.gitInspect(leadAgent, { op: 'status' })
      assert.equal(gitRes.ok, false)
      assert.equal(gitRes.gitAvailable, false)
      assert.equal(gitRes.gitState, 'no_git')
      assert.match(gitRes.hint, /không phải Git repository/i)

      // 3. /mission doctor works cleanly and reports no_git
      const docRes = await control.handler({
        agent: leadAgent,
        rawInput: 'doctor',
        attachments: [],
        signal: new AbortController().signal,
        commandId: 'c-doc',
      })
      assert.equal(docRes.kind, 'success')
      assert.match(docRes.text, /Environment Doctor/)
      assert.match(docRes.text, /Git state: no_git/)

      // 4. Non-Git Validator prompts MUST NOT mention git diff/log, mission_git_inspect, integration worktree, or git status --porcelain
      plan.approved = true
      plan.phase = 'executing'
      plan.tasks = [{
        id: 't1', subject: 'Inspect notes', description: 'Check notes.md',
        mode: 'readonly', writeScopes: [], blockedBy: [], status: 'completed', attempts: 1,
        milestoneId: 'M1', assertionIds: [],
      }]
      await control.runValidator(leadAgent, { candidateReport: 'Reviewed notes.md' })
      // Wait briefly for both Scrutiny and User Testing to settle
      await new Promise(r => setTimeout(r, 80))

      const valPrompts = dispatchedPrompts.filter(p => p.label.includes('validator'))
      assert.equal(valPrompts.length, 2, 'dual validators should both run on non-git workspace')
      for (const vp of valPrompts) {
        assert.doesNotMatch(vp.prompt, /git diff\/log/i)
        assert.doesNotMatch(vp.prompt, /mission_git_inspect/i)
        assert.doesNotMatch(vp.prompt, /integration worktree/i)
        assert.doesNotMatch(vp.prompt, /git status --porcelain/i)
        // Check `when` for mission_git_inspect hides it for non-Git validator
        const gitWhen = registeredTools.get(MISSION_GIT_INSPECT).opts.when
        assert.equal(gitWhen({ agent: { id: vp.childId } }), false)
      }

      // 5. Standalone non-Git buildValidatorPrompt check
      const directPrompt = buildValidatorPrompt(plan, { inlineReport: 'ok', integration: null, isGitReady: false, fsInspectActive: true }, [])
      assert.doesNotMatch(directPrompt, /git diff\/log/i)
      assert.match(directPrompt, /mission_fs_inspect/)

      // Worker prompt adapts to Windows + non-Git + fsInspectActive
      const winWorkerPrompt = buildWorkerPrompt(plan, plan.tasks[0], null, null, {
        platform: 'win32',
        isGitReady: false,
        fsInspectActive: true,
      })
      assert.match(winWorkerPrompt, /pwsh/i)
      assert.match(winWorkerPrompt, /mission_fs_inspect/)
      assert.doesNotMatch(winWorkerPrompt, /mission_git_inspect/)

      // 6. 1-Click Git Baseline Bootstrap in proposePlan: cancel path keeps plainDir non-Git
      plan.approved = false
      plan.phase = 'planning'
      bootstrapChoice = GIT_BOOTSTRAP_CANCEL_LABEL
      await assert.rejects(
        () => control.proposePlan(leadAgent, {
          title: 'Write test',
          summary: 'Need git',
          tasks: [{ id: 'w1', subject: 'Edit', description: 'Edit notes', mode: 'worktree', write_scopes: ['notes.md'] }],
        }),
        /không khởi tạo Git baseline/i,
      )
      assert.equal(existsSync(join(plainDir, '.git')), false)

      // 7. 1-Click Git Baseline Bootstrap: confirm path runs git init + --allow-empty and opens Plan Review Card!
      bootstrapChoice = GIT_BOOTSTRAP_CONFIRM_LABEL
      askLog.length = 0
      const approved = await control.proposePlan(leadAgent, {
        title: 'Write test',
        summary: 'Need git',
        tasks: [{ id: 'w1', subject: 'Edit', description: 'Edit notes', mode: 'worktree', write_scopes: ['notes.md'] }],
      })
      assert.equal(approved.approved, true)
      assert.deepEqual(askLog, [GIT_BOOTSTRAP_QUESTION_ID, REVIEW_QUESTION_ID])
      const postRepo = await inspectGitRepo(plainDir)
      assert.equal(postRepo.gitState, 'ready')
      // .env must NEVER have been staged/committed
      assert.equal(execFileSync('git', ['ls-files'], { cwd: plainDir, encoding: 'utf8' }).trim(), '')
    } finally {
      await control.dispose()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('mission_fs_inspect auto-admission respects fsInspectFallback modes (auto/always/off)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-fs-when-'))
  try {
    const dir = join(base, 'repo')
    mkdirSync(dir, { recursive: true })
    initGitRepo(dir)
    const leadRoute = { provider: 'p', model: 'm' }
    const leadAgent = { session: { id: 's-fs' }, options: leadRoute, followup() {} }

    const makeControl = (fsInspectFallback, hostTools) => {
      const registered = new Map()
      const services = {
        agents: { get: id => (id === leadAgent.session.id ? leadAgent : undefined) },
        subagents: { rootOf: a => a },
        workingDirectory: { get: () => dir },
        llm: { resolveCallConfig: async r => ({ ...r }) },
        tools: {
          definitions: () => hostTools.map(name => ({ name })),
          register(def, opts) {
            registered.set(def.name, { def, opts })
            return () => {}
          },
          guard() { return () => {} },
        },
        systemPrompt: { section() { return () => {} }, context() { return () => {} } },
      }
      const ctx = { get: k => services[k], tools: services.tools, systemPrompt: services.systemPrompt, logger: { warn() {} } }
      const control = createController(ctx, { lead: leadRoute, fsInspectFallback }, { stateDir: null, wakeBatchMs: 0 })
      registerMissionTools(ctx, control)
      return { control, registered }
    }

    // Mode 'auto' + healthy tools -> hidden (0 tokens)
    clearEnvironmentDoctorCache()
    const healthy = makeControl('auto', ['read', 'write', 'edit', 'glob', 'grep', 'bash'])
    await healthy.control.handler({ agent: leadAgent, rawInput: 'Test healthy', attachments: [], signal: new AbortController().signal, commandId: '1' })
    assert.equal(healthy.registered.get(MISSION_FS_INSPECT).opts.when({ agent: leadAgent }), false)
    await healthy.control.dispose()

    // Mode 'auto' + missing host FS tools -> auto-admitted!
    clearEnvironmentDoctorCache()
    const missingTools = makeControl('auto', ['bash'])
    await missingTools.control.handler({ agent: leadAgent, rawInput: 'Test missing fs', attachments: [], signal: new AbortController().signal, commandId: '2' })
    assert.equal(missingTools.registered.get(MISSION_FS_INSPECT).opts.when({ agent: leadAgent }), true)
    await missingTools.control.dispose()

    // Mode 'always' -> admitted even on healthy host
    clearEnvironmentDoctorCache()
    const alwaysOn = makeControl('always', ['read', 'write', 'edit', 'glob', 'grep', 'bash'])
    await alwaysOn.control.handler({ agent: leadAgent, rawInput: 'Test always', attachments: [], signal: new AbortController().signal, commandId: '3' })
    assert.equal(alwaysOn.registered.get(MISSION_FS_INSPECT).opts.when({ agent: leadAgent }), true)
    await alwaysOn.control.dispose()

    // Mode 'off' -> hidden even if host tools missing
    clearEnvironmentDoctorCache()
    const alwaysOff = makeControl('off', ['bash'])
    await alwaysOff.control.handler({ agent: leadAgent, rawInput: 'Test off', attachments: [], signal: new AbortController().signal, commandId: '4' })
    assert.equal(alwaysOff.registered.get(MISSION_FS_INSPECT).opts.when({ agent: leadAgent }), false)
    await alwaysOff.control.dispose()
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('platform.js & guard.js: DSH spill files allow strictly scoped read-only access with Windows 8.3 short paths and reject writes/escapes/temp reads', async () => {
  // 1. Simulated Windows 8.3 short path (`HUNGPV~1`) vs long path (`HungPhamVan`)
  assert.equal(hasWindowsShortPathSegment('C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP'), true)
  assert.equal(hasWindowsShortPathSegment('C:\\Users\\HungPhamVan\\AppData\\Local\\Temp'), false)

  const winLongTemp = 'C:\\Users\\HungPhamVan\\AppData\\Local\\Temp'
  const winShortSpillLead = 'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-db7c358a773e\\0b1ac85481b6-web_fetch.txt'
  const winShortSpillChild = 'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3\\cbf0a3275a7b-web_fetch.txt'
  const winRepoLong = 'C:\\Users\\HungPhamVan\\Projects\\demo'
  const winRepoShortFile = 'C:\\Users\\HUNGPV~1\\Projects\\demo\\src\\index.js'
  const expandWin83 = p => String(p).replace(/HUNGPV~1/gi, 'HungPhamVan')

  assert.equal(
    canonicalPathSync(winShortSpillLead, { platform: 'win32', realpathFn: expandWin83 }),
    'C:\\Users\\HungPhamVan\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-db7c358a773e\\0b1ac85481b6-web_fetch.txt',
  )
  assert.equal(
    canonicalPathWithMissingTailSync(winShortSpillChild, {
      platform: 'win32',
      realpathFn: p => {
        if (p.endsWith('.txt')) {
          const err = new Error('ENOENT')
          err.code = 'ENOENT'
          throw err
        }
        return expandWin83(p)
      },
    }),
    'C:\\Users\\HungPhamVan\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3\\cbf0a3275a7b-web_fetch.txt',
  )

  // Session-scoped spill match on Windows 8.3 short path -> ALLOWED for matching session IDs
  const leadMatch = matchDshSpillFilePath(winShortSpillLead, {
    platform: 'win32',
    tempDir: winLongTemp,
    allowedSessionIds: ['session-db7c358a773e', 'session-1ea0addde9f3'],
    realpathFn: expandWin83,
  })
  assert.equal(leadMatch.matched, true)
  assert.equal(leadMatch.sessionDir, 'session-db7c358a773e')

  // Foreign session denied when allowedSessionIds is non-empty
  const foreignMatch = matchDshSpillFilePath(
    'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-deadbeefcafe\\0b1ac85481b6-web_fetch.txt',
    {
      platform: 'win32',
      tempDir: winLongTemp,
      allowedSessionIds: ['session-db7c358a773e'],
      realpathFn: expandWin83,
    },
  )
  assert.equal(foreignMatch.matched, false)
  assert.equal(foreignMatch.reason, 'session_mismatch')

  // Fallback allowAnySession matches DSH `<12hex>-<name>` convention, rejects arbitrary filenames/temp paths/traversal
  assert.equal(
    matchDshSpillFilePath(winShortSpillChild, {
      platform: 'win32',
      tempDir: winLongTemp,
      allowAnySession: true,
      realpathFn: expandWin83,
    }).matched,
    true,
  )
  assert.equal(
    matchDshSpillFilePath(
      'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3\\not-a-spill-name.txt',
      { platform: 'win32', tempDir: winLongTemp, allowAnySession: true, realpathFn: expandWin83 },
    ).matched,
    false,
  )
  for (const badPath of [
    'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\unrelated.txt',
    'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\other-app\\secret.txt',
    'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3\\..\\..\\secret.txt',
    'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3',
    'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP',
    'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3\\nested\\0b1ac85481b6-web_fetch.txt',
    'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3\\.env',
  ]) {
    assert.equal(
      matchDshSpillFilePath(badPath, {
        platform: 'win32',
        tempDir: winLongTemp,
        allowedSessionIds: ['session-1ea0addde9f3'],
        allowAnySession: true,
        realpathFn: expandWin83,
      }).matched,
      false,
      `Must reject non-spill/escaped path: ${badPath}`,
    )
  }

  // guard.js checkReadonlyTool: allows read / grep / mission_fs_inspect(read|grep) on Windows 8.3 spill & workspace files
  const winGuardOpts = {
    allowedRoots: [winRepoLong],
    spillSessionIds: ['session-db7c358a773e', 'session-1ea0addde9f3'],
    platform: 'win32',
    tempDir: winLongTemp,
    realpathFn: expandWin83,
    isGitReady: false,
    fsInspectActive: true,
  }
  assert.equal(checkReadonlyTool('read', { file_path: winShortSpillChild }, winGuardOpts), undefined)
  assert.equal(checkReadonlyTool('grep', { path: winShortSpillChild, pattern: 'hello' }, winGuardOpts), undefined)
  assert.equal(checkReadonlyTool('mission_fs_inspect', { op: 'read', path: winShortSpillChild }, winGuardOpts), undefined)
  assert.equal(checkReadonlyTool('mission_fs_inspect', { op: 'grep', path: winShortSpillLead, pattern: 'hello' }, winGuardOpts), undefined)
  // Workspace file accessed via Windows 8.3 short path -> ALLOWED
  assert.equal(checkReadonlyTool('read', { file_path: winRepoShortFile }, winGuardOpts), undefined)
  assert.equal(checkReadonlyTool('mission_fs_inspect', { op: 'read', path: winRepoShortFile }, winGuardOpts), undefined)
  // list/glob/working_directory MUST NEVER accept spill dirs/files
  assert.equal(
    checkReadonlyTool('mission_fs_inspect', { op: 'list', path: 'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3' }, winGuardOpts)?.info?.code,
    'MISSION_READONLY_PATH_DENIED',
  )
  assert.equal(
    checkReadonlyTool('mission_fs_inspect', { op: 'glob', path: 'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3', pattern: '*' }, winGuardOpts)?.info?.code,
    'MISSION_READONLY_PATH_DENIED',
  )
  assert.equal(
    checkReadonlyTool('glob', { path: 'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3' }, winGuardOpts)?.info?.code,
    'MISSION_READONLY_PATH_DENIED',
  )
  assert.equal(
    checkReadonlyTool('working_directory', { cd: 'C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3' }, winGuardOpts)?.info?.code,
    'MISSION_READONLY_PATH_DENIED',
  )
  // Write/edit/delete targeting spill file MUST ALWAYS BE DENIED
  for (const mutTool of ['write', 'edit', 'delete_file', 'apply_patch']) {
    assert.equal(
      checkReadonlyTool(mutTool, { file_path: winShortSpillChild }, winGuardOpts)?.info?.code,
      'MISSION_READONLY_DENIED',
    )
  }

  // 2. Real filesystem end-to-end tests for executeFsInspect & guard.js (including symlink escapes & simulated 8.3 alias on disk)
  const base = mkdtempSync(join(tmpdir(), 'mission-spill-e2e-'))
  try {
    const ws = join(base, 'HungPhamVan', 'workspace')
    const fakeTempLong = join(base, 'HungPhamVan', 'Temp')
    const spillDir = join(fakeTempLong, 'dsh-spill-xzQkeP')
    const leadSid = 'lead-win-session-001'
    const childSid = 'child-win-session-002'
    const leadSubdir = spillSessionSubdir(leadSid)
    const childSubdir = spillSessionSubdir(childSid)
    const otherSubdir = 'session-deadbeefcafe'
    const leadSpillDir = join(spillDir, leadSubdir)
    const childSpillDir = join(spillDir, childSubdir)
    const otherSpillDir = join(spillDir, otherSubdir)
    const outsideDir = join(base, 'outside')

    mkdirSync(ws, { recursive: true })
    mkdirSync(leadSpillDir, { recursive: true })
    mkdirSync(childSpillDir, { recursive: true })
    mkdirSync(otherSpillDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    writeFileSync(join(ws, 'app.js'), 'export const ok = true\n', 'utf8')
    const leadSpillFile = join(leadSpillDir, '0b1ac85481b6-web_fetch.txt')
    const childSpillFile = join(childSpillDir, 'cbf0a3275a7b-web_fetch.txt')
    const otherSpillFile = join(otherSpillDir, '112233445566-web_fetch.txt')
    const nonSpillTempFile = join(fakeTempLong, 'other-secret.txt')
    const outsideSecret = join(outsideDir, 'secret.txt')
    const outsidePayload = join(outsideDir, 'aabbccddeeff-payload.txt')
    writeFileSync(leadSpillFile, 'line one\nMATCH_TOKEN_LEAD\nline three\n', 'utf8')
    writeFileSync(childSpillFile, 'child payload\nMATCH_TOKEN_CHILD\n', 'utf8')
    writeFileSync(otherSpillFile, 'other session secret\n', 'utf8')
    writeFileSync(nonSpillTempFile, 'unrelated temp secret\n', 'utf8')
    writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE\n', 'utf8')
    writeFileSync(outsidePayload, 'OUTSIDE_PAYLOAD\n', 'utf8')

    // Planted symlink inside spill dir escaping to outsideSecret
    const spillSymlinkEscape = join(leadSpillDir, 'aabbccddeeff-escape.txt')
    symlinkSync(outsideSecret, spillSymlinkEscape)
    // Planted symlink session dir pointing to outsideDir
    const symSessDir = join(spillDir, 'session-001122334455')
    symlinkSync(outsideDir, symSessDir)
    // Planted symlink dsh-spill-* root pointing to outsideDir
    const symSpillRoot = join(fakeTempLong, 'dsh-spill-sym001')
    symlinkSync(outsideDir, symSpillRoot)

    // Simulated 8.3 short alias for real Linux paths on disk (`HUNGPV~1` -> `HungPhamVan`)
    const { lstatSync, realpathSync } = await import('node:fs')
    const mapAlias = p => String(p).replaceAll('HUNGPV~1', 'HungPhamVan')
    const aliasRealpath = p => realpathSync(mapAlias(p))
    const aliasLstat = p => lstatSync(mapAlias(p))
    const aliasedLeadSpill = leadSpillFile.replace('HungPhamVan', 'HUNGPV~1')
    const aliasedWsFile = join(ws, 'app.js').replace('HungPhamVan', 'HUNGPV~1')

    // executeFsInspect `read` & `grep` on spill file (via 8.3 alias & direct) -> ALLOWED
    const readSpill = await executeFsInspect({
      op: 'read',
      targetPath: aliasedLeadSpill,
      rootDir: ws,
      tempDir: fakeTempLong,
      spillSessionIds: [leadSid, childSid],
      realpathFn: aliasRealpath,
      lstatFn: aliasLstat,
    })
    assert.equal(readSpill.ok, true)
    assert.match(readSpill.output, /MATCH_TOKEN_LEAD/)

    const grepSpill = await executeFsInspect({
      op: 'grep',
      targetPath: childSpillFile,
      rootDir: ws,
      tempDir: fakeTempLong,
      spillSessionIds: [leadSid, childSid],
      pattern: 'MATCH_TOKEN_CHILD',
    })
    assert.equal(grepSpill.ok, true)
    assert.match(grepSpill.output, /^cbf0a3275a7b-web_fetch\.txt:2:MATCH_TOKEN_CHILD/)

    // executeFsInspect `read` on workspace file via 8.3 alias -> ALLOWED
    const readWsAlias = await executeFsInspect({
      op: 'read',
      targetPath: aliasedWsFile,
      rootDir: ws,
      realpathFn: aliasRealpath,
      lstatFn: aliasLstat,
    })
    assert.equal(readWsAlias.ok, true)
    assert.match(readWsAlias.output, /export const ok = true/)

    // executeFsInspect `list` & `glob` on spill dir -> REJECTED (workspace-only!)
    await assert.rejects(
      () => executeFsInspect({ op: 'list', targetPath: leadSpillDir, rootDir: ws, tempDir: fakeTempLong, spillSessionIds: [leadSid] }),
      /ngoài thư mục workspace/,
    )
    await assert.rejects(
      () => executeFsInspect({ op: 'glob', targetPath: leadSpillDir, rootDir: ws, tempDir: fakeTempLong, spillSessionIds: [leadSid], pattern: '*' }),
      /ngoài thư mục workspace/,
    )
    // executeFsInspect `grep` on spill DIR (not single file) -> REJECTED
    await assert.rejects(
      () => executeFsInspect({ op: 'grep', targetPath: leadSpillDir, rootDir: ws, tempDir: fakeTempLong, spillSessionIds: [leadSid], pattern: 'MATCH' }),
      /ngoài thư mục workspace/,
    )
    // Foreign session, non-spill temp file, traversal (both escaping & in-path `../` / relative `..` into valid spill), and all symlink escapes -> REJECTED!
    const { relative: relPath } = await import('node:path')
    const relToLeadSpill = relPath(ws, leadSpillFile)
    const inPathTraversalToLead = `${otherSpillDir}/../${leadSubdir}/0b1ac85481b6-web_fetch.txt`
    await assert.rejects(
      () => executeFsInspect({ op: 'read', targetPath: relToLeadSpill, rootDir: ws, tempDir: fakeTempLong, spillSessionIds: [leadSid] }),
      /ngoài thư mục workspace/,
    )
    await assert.rejects(
      () => executeFsInspect({ op: 'read', targetPath: inPathTraversalToLead, rootDir: ws, tempDir: fakeTempLong, spillSessionIds: [leadSid] }),
      /ngoài thư mục workspace/,
    )
    assert.equal(
      checkReadonlyTool('read', { file_path: relToLeadSpill }, { allowedRoots: [ws], tempDir: fakeTempLong, spillSessionIds: [leadSid] })?.info?.code,
      'MISSION_READONLY_PATH_DENIED',
    )
    assert.equal(
      checkReadonlyTool('mission_fs_inspect', { op: 'read', path: inPathTraversalToLead }, { allowedRoots: [ws], tempDir: fakeTempLong, spillSessionIds: [leadSid] })?.info?.code,
      'MISSION_READONLY_PATH_DENIED',
    )
    await assert.rejects(
      () => executeFsInspect({ op: 'read', targetPath: otherSpillFile, rootDir: ws, tempDir: fakeTempLong, spillSessionIds: [leadSid] }),
      /ngoài thư mục workspace/,
    )
    await assert.rejects(
      () => executeFsInspect({ op: 'read', targetPath: nonSpillTempFile, rootDir: ws, tempDir: fakeTempLong, spillSessionIds: [leadSid], allowDshSpillRead: true }),
      /ngoài thư mục workspace/,
    )
    await assert.rejects(
      () => executeFsInspect({ op: 'read', targetPath: `${leadSpillDir}/../../other-secret.txt`, rootDir: ws, tempDir: fakeTempLong, spillSessionIds: [leadSid], allowDshSpillRead: true }),
      /ngoài thư mục workspace/,
    )
    await assert.rejects(
      () => executeFsInspect({ op: 'read', targetPath: spillSymlinkEscape, rootDir: ws, tempDir: fakeTempLong, spillSessionIds: [leadSid] }),
      /symlink/,
    )
    await assert.rejects(
      () => executeFsInspect({ op: 'read', targetPath: join(symSessDir, 'aabbccddeeff-payload.txt'), rootDir: ws, tempDir: fakeTempLong, spillSessionIds: ['session-001122334455'] }),
      /symlink/,
    )
    await assert.rejects(
      () => executeFsInspect({ op: 'read', targetPath: join(symSpillRoot, leadSubdir, 'aabbccddeeff-payload.txt'), rootDir: ws, tempDir: fakeTempLong, spillSessionIds: [leadSid] }),
      /symlink/,
    )

    // guard.js real-disk symlink escape in spill dir -> DENIED with MISSION_READONLY_PATH_DENIED
    const guardEscape = checkReadonlyTool('mission_fs_inspect', { op: 'read', path: spillSymlinkEscape }, {
      allowedRoots: [ws],
      tempDir: fakeTempLong,
      spillSessionIds: [leadSid],
    })
    assert.equal(guardEscape?.info?.code, 'MISSION_READONLY_PATH_DENIED')
    assert.match(guardEscape?.reason ?? '', /symlink/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('guard.js: mv-user-testing pwsh verification, PowerShell variable-assignment bypass hardening, 8.3 workdir, and context-aware non-Git/fsInspect hints', () => {
  const expandWin83 = p => String(p).replace(/HUNGPV~1/gi, 'HungPhamVan')
  const wtLong = 'C:\\Users\\HungPhamVan\\.dsh\\storages\\mission-pilot\\worktrees\\m1\\integration'
  const wtShort = 'C:\\Users\\HUNGPV~1\\.dsh\\storages\\mission-pilot\\worktrees\\m1\\integration'
  const winOpts = {
    allowedRoots: [wtLong],
    integrationWorktree: wtLong,
    dshHome: 'C:\\Users\\HungPhamVan\\.dsh',
    storageDir: 'C:\\Users\\HungPhamVan\\.dsh\\storages\\mission-pilot',
    platform: 'win32',
    realpathFn: expandWin83,
  }

  // User Testing WITH integration worktree: read-only pwsh commands ALLOWED (including 8.3 workdir & no-space env/var assignments)
  for (const cmd of [
    'node .\\test\\app.test.js',
    'npm.cmd test',
    'Get-Content README.md',
    'Select-String -Pattern "hello" src\\app.js',
    '$out = node -v',
    '$out=node -v',
    '$env:NODE_ENV="test"; npm.cmd test',
    '$env:NODE_ENV = "test"; npm.cmd test',
  ]) {
    assert.equal(
      checkUserTestingTool('pwsh', { command: cmd, workdir: wtShort }, winOpts),
      undefined,
      `User Testing pwsh should allow read-only command: ${cmd}`,
    )
  }

  // User Testing WITH integration worktree: mutating pwsh commands (incl. `$var =`, `$var=`, `$var =cmd`, `$var= cmd`, chained) DENIED
  for (const cmd of [
    '$x = Remove-Item secret.txt',
    '$x=Remove-Item secret.txt',
    '$x= Remove-Item secret.txt',
    '$x =Remove-Item secret.txt',
    '$script:x=Set-Content a.txt "hack"',
    '$a=$b=Remove-Item secret.txt',
    '$null = Set-Content a.txt "hack"',
    '$null=del a.txt',
    'Set-Content C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3\\a.txt "x"',
    'Remove-Item C:\\Users\\HUNGPV~1\\AppData\\Local\\Temp\\dsh-spill-xzQkeP\\session-1ea0addde9f3\\a.txt',
    'git.exe commit -m "bad"',
  ]) {
    const denied = checkUserTestingTool('pwsh', { command: cmd, workdir: wtShort }, winOpts)
    assert.equal(denied?.info?.code, 'MISSION_USER_TESTING_COMMAND_DENIED', `Must deny mutating pwsh: ${cmd}`)
  }

  // User Testing pwsh with workdir outside integrationWorktree -> DENIED
  const badCwd = checkUserTestingTool('pwsh', { command: 'npm.cmd test', workdir: 'C:\\Users\\HungPhamVan\\AppData\\Local\\Temp' }, winOpts)
  assert.equal(badCwd?.info?.code, 'MISSION_USER_TESTING_PATH_DENIED')

  // User Testing WITHOUT integration worktree (e.g. non-Git / readonly-only): pwsh & pwsh_persistent fail closed
  // with accurate non-Git + mission_fs_inspect hint (never falsely suggesting mission_git_inspect!)
  for (const tool of ['pwsh', 'pwsh_persistent', 'bash']) {
    const denied = checkUserTestingTool(tool, { command: 'npm test' }, {
      allowedRoots: ['C:\\Users\\HungPhamVan\\PlainFolder'],
      integrationWorktree: null,
      isGitReady: false,
      fsInspectActive: true,
      platform: 'win32',
    })
    assert.equal(denied?.info?.code, 'MISSION_READONLY_DENIED')
    assert.match(denied.reason, /mission_fs_inspect/)
    assert.doesNotMatch(denied.reason, /mission_git_inspect/)
  }

  // Plain readonly worker still blocks pwsh / pwsh_persistent, adapting hints to isGitReady & fsInspectActive
  const roNonGit = checkReadonlyTool('pwsh_persistent', { command: 'Get-ChildItem' }, {
    allowedRoots: ['C:\\Users\\HungPhamVan\\PlainFolder'],
    isGitReady: false,
    fsInspectActive: true,
  })
  assert.equal(roNonGit?.info?.code, 'MISSION_READONLY_DENIED')
  assert.match(roNonGit.reason, /mission_fs_inspect/)
  assert.doesNotMatch(roNonGit.reason, /mission_git_inspect/)

  const roGit = checkReadonlyTool('pwsh', { command: 'Get-ChildItem' }, {
    allowedRoots: ['C:\\Users\\HungPhamVan\\Repo'],
    isGitReady: true,
    fsInspectActive: false,
  })
  assert.equal(roGit?.info?.code, 'MISSION_READONLY_DENIED')
  assert.match(roGit.reason, /mission_git_inspect/)
  assert.doesNotMatch(roGit.reason, /mission_fs_inspect/)

  // Planning guard hints also adapt to isGitReady & fsInspectActive
  const planNonGit = checkPlanningTool('pwsh', { approved: false, phase: 'planning', isGitReady: false, fsInspectActive: true })
  assert.equal(planNonGit?.info?.code, 'MISSION_PLANNING_DENIED')
  assert.match(planNonGit.reason, /mission_fs_inspect/)
  assert.doesNotMatch(planNonGit.reason, /mission_git_inspect/)
})

test('0.5.1 executeFsInspect returns self-correcting JSON hints on invalid parameters', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mission-fs-hints-'))
  try {
    const filePath = join(base, 'sample.txt')
    writeFileSync(filePath, 'hello world\n', 'utf8')

    await assert.rejects(
      () => executeFsInspect({ rootDir: base, op: 'read' }),
      err => /op="read".*path/i.test(err.message) && /"op":"read","path"/.test(err.message),
    )
    await assert.rejects(
      () => executeFsInspect({ rootDir: base, op: 'glob', targetPath: filePath }),
      err => /op="glob".*thư mục/i.test(err.message) && /"op":"read","path"/.test(err.message),
    )
    await assert.rejects(
      () => executeFsInspect({ rootDir: base, op: 'grep' }),
      err => /op="grep".*pattern/i.test(err.message) && /"op":"grep","pattern"/.test(err.message),
    )
    await assert.rejects(
      () => executeFsInspect({ rootDir: base, op: 'grep', pattern: 'hello', include: '*.ts,*.js' }),
      err => /MỘT mẫu glob dương duy nhất/i.test(err.message),
    )
    await assert.rejects(
      () => executeFsInspect({ rootDir: base, op: 'grep', pattern: 'hello', include: '!node_modules' }),
      err => /phủ định "!"/i.test(err.message),
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
