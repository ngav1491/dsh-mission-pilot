import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const r = createRequire(import.meta.url)
const dshTools = await import(pathToFileURL(r.resolve('@deepseek-ai/dsh-tools', { paths: [process.env.DSH_INSTALL_DIR] })))
const { assertObjectJsonSchema, validateJsonSchemaValue } = dshTools

const {
  DEFAULT_GATE_OUTPUT_MAX_BYTES,
  detectProjectGateCommands,
  executeGateCommand,
  truncateOutputTail,
} = await import('../platform.js')

const {
  ARTIFACT_FILES,
  createMissionArtifacts,
  missionArtifactDir,
  readArtifact,
  resolveArtifactPath,
  writeHostGateReport,
} = await import('../artifacts.js')

const {
  BLOCKER_LEDGER_STATUSES,
  FINDING_SEVERITIES,
  VALIDATOR_OUTPUT_SCHEMA,
  buildDeltaAuditPromptSection,
  buildHostGateFailureVerdict,
  buildValidatorWrapUpContextSpec,
  buildValidatorWrapUpNotice,
  canHandoffScrutinyToUserTesting,
  classifyValidatorInfraFailure,
  combineValidatorResults,
  computeScrutinyReadBudget,
  computeValidationDeltaContext,
  createValidatorRunner,
  detectScopeDriftWarning,
  extractValidatorOutcome,
  formatHostGatePromptSection,
  mergeCombinedAssertionResults,
  normalizeValidatorFindings,
  parseStructuredValidatorResult,
  resolveHostGateCommands,
  routeFindingsToBlockersAndNotes,
  runHostPreValidationGate,
  shouldConsumeVerdictRound,
  updateBlockerLedger,
} = await import('../validation.js')

const leadRoute = { provider: 'p', model: 'lead' }
const workerRoute = { provider: 'p', model: 'worker' }
const scrutinyRoute = { provider: 'p', model: 'scrutiny' }
const userTestingRoute = { provider: 'q', model: 'ut' }

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

function makeTempGitRepo(prefix = 'adr0014-val-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(base, 'repo')
  const stateDir = join(base, 'state')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  git(repoDir, 'init', '-q', '-b', 'main')
  writeFileSync(join(repoDir, 'app.js'), 'export const val = 1\n', 'utf8')
  writeFileSync(join(repoDir, 'other.js'), 'export const other = 2\n', 'utf8')
  git(repoDir, 'add', '.')
  git(repoDir, 'commit', '-q', '-m', 'init')
  const head = git(repoDir, 'rev-parse', 'HEAD').trim()
  return { base, repoDir, stateDir, head }
}

function createRunnerHarness({
  repoDir,
  stateDir,
  planOverrides = {},
  configOverrides = {},
  onDispatch = null,
} = {}) {
  let clock = 10_000
  const now = () => (clock += 100)
  const sessionId = 'adr0014-sess'
  const agent = {
    id: sessionId,
    session: { id: sessionId, requestHeader: () => ({ config: leadRoute }) },
    model: { current: () => leadRoute },
    steer: () => { throw new Error('steer() must NEVER be called on outputSchema validators!') },
    followup: () => { throw new Error('followup() must NEVER be called on outputSchema validators!') },
  }
  const artifacts = createMissionArtifacts({ stateDir, sessionId, now })
  artifacts.ensure()

  const plan = {
    id: 'm-adr0014',
    objective: 'Verify ADR-0014 Wave 2/3',
    approved: true,
    phase: 'executing',
    paused: false,
    completing: false,
    validatingStarting: false,
    generation: 1,
    validationCycle: 1,
    validatedCycle: -1,
    roundsUsed: 0,
    attemptsRun: 0,
    maxValidationRounds: 3,
    planHash: 'a'.repeat(64),
    artifactsDir: artifacts.dir,
    jobs: new Set(),
    dispatchingTasks: new Set(),
    milestones: [{ id: 'M1', title: 'Core', description: '', order: 0, status: 'active' }],
    milestoneValidations: {},
    validationContract: [
      { id: 'REG-001', description: 'Run test suite & check runtime', milestoneId: 'M1', verifier: 'both', required: true },
    ],
    validationHistory: [],
    tasks: [
      {
        id: 't1',
        subject: 'Implement app.js',
        description: 'Update app.js',
        mode: 'readonly',
        status: 'completed',
        milestoneId: 'M1',
        blockedBy: [],
        writeScopes: ['app.js'],
        assertionIds: ['REG-001'],
      },
    ],
    ...planOverrides,
  }

  const dispatched = []
  const wakes = []
  const isolatedProfiles = new Map()
  const pendingResolvers = new Map()
  let activeValidatorCount = 0
  let maxConcurrentValidators = 0

  const services = {
    llm: { resolveCallConfig: async route => ({ ...route }), listModels: async () => [] },
    agentTeams: { isEnabled: () => true, setEnabled: async () => {} },
  }
  const ctx = { get: name => services[name], logger: { warn: () => {} } }

  const runner = createValidatorRunner({
    ctx,
    config: {
      lead: leadRoute,
      worker: workerRoute,
      validator: scrutinyRoute,
      scrutinyValidator: scrutinyRoute,
      userTestingValidator: userTestingRoute,
      validatorMode: 'dual',
      ...configOverrides,
    },
    now,
    store: {
      reportsDir: join(stateDir, 'reports'),
      writeReportSnapshot: (_sid, meta, content) => {
        const dir = join(stateDir, 'reports')
        mkdirSync(dir, { recursive: true })
        const p = join(dir, `snap-${meta.runId}.md`)
        writeFileSync(p, content, 'utf8')
        return { path: p, sha256: 'b'.repeat(64) }
      },
    },
    rootIsLive: a => a === agent,
    cwdOf: () => repoDir,
    withPlanLock: async (_sid, fn) => fn(),
    getPlan: () => plan,
    safeConfigSnapshot: () => ({
      autoEnableTeams: true,
      validatorMode: 'dual',
      ...configOverrides,
    }),
    usable: () => true,
    isCurrentPlan: () => true,
    persist: async () => ({ ok: true }),
    artifactsFor: () => artifacts,
    syncMissionArtifacts: () => {},
    ensureTeamsEnabled: async () => {},
    requireGuardForReadonly: () => {},
    trackReadonlyChild: () => {},
    untrackReadonlyChild: () => {},
    registerPendingChildIsolation: (cid, profile) => { isolatedProfiles.set(cid, profile) },
    clearPendingChildIsolation: cid => { isolatedProfiles.delete(cid) },
    disposeChildIsolation: () => {},
    armJobDeadline: () => {},
    finish: (_a, p, job) => {
      job.finished = true
      p.jobs.delete(job)
    },
    stopJob: async () => ({ outcome: 'stopped' }),
    enqueueLeadWake: (_a, _p, wake) => { wakes.push(wake) },
    dispatch: async (_ctx, _inv, spec) => {
      activeValidatorCount++
      if (activeValidatorCount > maxConcurrentValidators) maxConcurrentValidators = activeValidatorCount
      dispatched.push(spec)
      if (onDispatch) {
        const result = await onDispatch(spec, dispatched.length)
        activeValidatorCount--
        return {
          name: spec.name,
          childId: spec.childId,
          result: Promise.resolve(result),
          dispose: async () => {},
        }
      }
      let resolveResult
      const result = new Promise(resolve => { resolveResult = resolve })
      pendingResolvers.set(spec.name, {
        spec,
        resolve: val => {
          activeValidatorCount--
          resolveResult(val)
        },
      })
      return { name: spec.name, childId: spec.childId, result, dispose: async () => {} }
    },
    defaultMaxValidationRounds: 3,
    isClosed: () => false,
    transientRetryOptions: { baseDelayMs: 1, maxBackoffMs: 2, maxRetries: 2 },
  })

  return {
    agent,
    plan,
    artifacts,
    runner,
    dispatched,
    wakes,
    isolatedProfiles,
    pendingResolvers,
    getMaxConcurrentValidators: () => maxConcurrentValidators,
  }
}

// ---------------------------------------------------------------------------
// 1. platform.js: tail truncation, gate command runner, auto-detection
// ---------------------------------------------------------------------------

test('platform.js: truncateOutputTail preserves UTF-8 multi-byte tail and enforces byte ceiling', () => {
  const short = truncateOutputTail('hello world', 1024)
  assert.equal(short.truncated, false)
  assert.equal(short.text, 'hello world')

  // Multi-byte UTF-8 text: must stay strictly <= maxBytes and preserve the final line
  const longText = `${'Dòng kiểm tra tiếng Việt 🚀 — '.repeat(60)}\nFINAL_ERROR_LINE: exit 1\n`
  const capped = truncateOutputTail(longText, 300)
  assert.equal(capped.truncated, true)
  assert.ok(capped.keptBytes <= 300)
  assert.ok(Buffer.byteLength(capped.text, 'utf8') <= 300)
  assert.match(capped.text, /FINAL_ERROR_LINE: exit 1/)
  assert.equal(capped.text.includes('\uFFFD'), false, 'must never produce broken UTF-8 replacement chars')
})

test('platform.js: executeGateCommand handles pass, non-zero exit, timeout, abort, GIT_* stripping, and tail truncation', async () => {
  const base = mkdtempSync(join(tmpdir(), 'gate-cmd-'))
  try {
    // 1. Pass + GIT_* stripping check
    const prevGitDir = process.env.GIT_DIR
    process.env.GIT_DIR = '/nonexistent/poisoned-git-dir'
    try {
      const okRes = await executeGateCommand(
        'node -e "console.log(\'GIT_DIR=\' + (process.env.GIT_DIR || \'unset\'))"',
        { cwd: base },
      )
      assert.equal(okRes.ok, true)
      assert.equal(okRes.exitCode, 0)
      assert.match(okRes.stdout, /GIT_DIR=unset/)
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = prevGitDir
    }

    // 2. Non-zero exit
    const failRes = await executeGateCommand('node -e "console.error(\'boom stderr\'); process.exit(3)"', { cwd: base })
    assert.equal(failRes.ok, false)
    assert.equal(failRes.exitCode, 3)
    assert.equal(failRes.timedOut, false)
    assert.match(failRes.stderr, /boom stderr/)

    // 3. Bounded timeout
    const toRes = await executeGateCommand('node -e "setTimeout(() => {}, 10000)"', { cwd: base, timeoutMs: 120 })
    assert.equal(toRes.ok, false)
    assert.equal(toRes.timedOut, true)
    assert.match(toRes.error, /timed out/i)

    // 4. Pre-aborted signal
    const ac = new AbortController()
    ac.abort()
    const abortRes = await executeGateCommand('node -e "console.log(1)"', { cwd: base, signal: ac.signal })
    assert.equal(abortRes.ok, false)
    assert.equal(abortRes.aborted, true)

    // 5. Large output tail truncation (never trips maxBuffer)
    const bigRes = await executeGateCommand(
      'node -e "for (let i = 0; i < 600; i++) console.log(\'line-\' + i + \' \' + \'x\'.repeat(40)); console.log(\'TAIL_MARKER\')"',
      { cwd: base, maxOutputBytes: 512 },
    )
    assert.equal(bigRes.ok, true)
    assert.equal(bigRes.stdoutTruncated, true)
    assert.ok(Buffer.byteLength(bigRes.stdout, 'utf8') <= 512)
    assert.match(bigRes.stdout, /TAIL_MARKER/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('platform.js: detectProjectGateCommands identifies package manager scripts and ignores watch/placeholders', () => {
  const base = mkdtempSync(join(tmpdir(), 'gate-detect-'))
  try {
    writeFileSync(join(base, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')
    writeFileSync(join(base, 'package.json'), JSON.stringify({
      scripts: {
        dev: 'vite dev',
        typecheck: 'tsc --noEmit',
        test: 'node --test',
        watch: 'node --test --watch',
      },
    }), 'utf8')
    assert.deepEqual(detectProjectGateCommands(base), ['pnpm run typecheck', 'pnpm test'])

    // Placeholder npm test script is skipped
    const emptyPkgDir = join(base, 'empty-pkg')
    mkdirSync(emptyPkgDir)
    writeFileSync(join(emptyPkgDir, 'package.json'), JSON.stringify({
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    }), 'utf8')
    assert.deepEqual(detectProjectGateCommands(emptyPkgDir), [])

    // Go fallback
    const goDir = join(base, 'go-mod')
    mkdirSync(goDir)
    writeFileSync(join(goDir, 'go.mod'), 'module example.com/app\n', 'utf8')
    assert.deepEqual(detectProjectGateCommands(goDir), ['go test ./...'])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. artifacts.js: writeHostGateReport + immutable .log + readArtifact support
// ---------------------------------------------------------------------------

test('artifacts.js: writeHostGateReport writes immutable SHA-pinned .log, allows readArtifact, and returns concise hostGate', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gate-art-'))
  try {
    const sessionId = 'sess-gate-art'
    const dir = missionArtifactDir(stateDir, sessionId)
    const sha = 'abcdef1234567890abcdef1234567890abcdef12'
    const summary = writeHostGateReport(dir, {
      runId: 'val-run1',
      headSha: sha,
      milestoneId: 'M1',
      worktreePath: '/tmp/wt',
      status: 'fail',
      ranAt: 123456,
      durationMs: 420,
      results: [
        { command: 'npm run typecheck', ok: true, exitCode: 0, durationMs: 120, stdout: 'clean', stderr: '' },
        { command: 'npm test', ok: false, exitCode: 1, durationMs: 300, stdout: '1 fail', stderr: 'AssertionError' },
      ],
    })

    assert.equal(summary.status, 'fail')
    assert.equal(summary.ranAt, 123456)
    assert.equal(summary.durationMs, 420)
    assert.equal(summary.commands.length, 2)
    assert.deepEqual(summary.failedCommands, ['npm test'])
    assert.equal(summary.reportName, 'host-gate-abcdef123456-val-run1.log')
    assert.ok(summary.reportPath && existsSync(summary.reportPath))
    assert.equal(statSync(summary.reportPath).mode & 0o777, 0o600)

    const logContent = readFileSync(summary.reportPath, 'utf8')
    assert.match(logContent, /head_sha: abcdef1234567890abcdef1234567890abcdef12/)
    assert.match(logContent, /AssertionError/)

    // Immutable: second write with same headSha + runId does NOT clobber existing file
    writeHostGateReport(dir, {
      runId: 'val-run1',
      headSha: sha,
      status: 'pass',
      results: [{ command: 'overwritten', ok: true, exitCode: 0, durationMs: 1, stdout: 'tampered', stderr: '' }],
    })
    assert.doesNotMatch(readFileSync(summary.reportPath, 'utf8'), /tampered/)

    // Artifact route allows reading host-gate-*.log
    const resolved = resolveArtifactPath(stateDir, { sessionId, kind: 'report', name: summary.reportName })
    assert.ok(resolved)
    const readRes = readArtifact(stateDir, { sessionId, kind: 'report', name: summary.reportName })
    assert.equal(readRes.ok, true)
    assert.match(readRes.value.text, /AssertionError/)

    // Optional command (required: false) does not fail gate
    const optSummary = writeHostGateReport(dir, {
      runId: 'val-opt',
      headSha: sha,
      results: [
        { command: 'npm test', ok: true, exitCode: 0, durationMs: 50, stdout: 'ok', stderr: '' },
        { command: 'npm run lint', ok: false, required: false, exitCode: 1, durationMs: 10, stdout: '', stderr: 'warn' },
      ],
    })
    assert.equal(optSummary.status, 'pass')
    assert.deepEqual(optSummary.failedCommands, [])

    // writeValidationReport renders hostGate, findings, blockerLedger, scopeDriftWarning, and transitions
    const artifacts = createMissionArtifacts({ stateDir, sessionId })
    const valReportName = artifacts.writeValidationReport({
      round: 2,
      attempt: 2,
      milestoneId: 'M1',
      verdict: 'RETRY',
      summary: 'Round 2 delta audit found scope drift.',
      blockers: ['[P0_CONTRACT] app.js:1 missing export'],
      notes: ['[P2_EDGE_NOTE] minor doc tip'],
      findings: [
        { id: 'F-1', assertionId: 'REG-001', severity: 'P0_CONTRACT', fileLine: 'app.js:1', message: 'missing export' },
        { id: 'F-2', assertionId: '', severity: 'P2_EDGE_NOTE', fileLine: 'README.md:1', message: 'minor doc tip' },
      ],
      hostGate: summary,
      blockerLedger: {
        entries: [
          { id: 'R1-B1', status: 'resolved', severity: 'P0_CONTRACT', message: 'fixed prior issue' },
          { id: 'R2-B1', status: 'newly_introduced', severity: 'P0_CONTRACT', message: 'new drift issue' },
        ],
      },
      scopeDriftWarning: true,
      scopeDriftReasons: ['Blocker R2-B1 targets untouched file'],
      transitions: [
        { stage: 'host_gate', status: 'pass', verdict: 'PASS' },
        { stage: 'scrutiny', status: 'completed', verdict: 'RETRY' },
        { stage: 'combined', status: 'completed', verdict: 'RETRY' },
      ],
    })
    assert.equal(valReportName, 'validator-r2-a2.md')
    const valMd = readFileSync(join(artifacts.reportsDir, valReportName), 'utf8')
    assert.match(valMd, /## Host Pre-Validation Gate/)
    assert.match(valMd, /## Findings \(Severity\)/)
    assert.match(valMd, /## Blocker Ledger/)
    assert.match(valMd, /### Scope Drift Warning/)
    assert.match(valMd, /## Transitions/)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. Host Pre-Validation Gate execution + fast-fail short-circuit in runValidator
// ---------------------------------------------------------------------------

test('validation.js: runHostPreValidationGate executes sequentially with node_modules reuse and stops fast on failure', async () => {
  const { base, repoDir, stateDir, head } = makeTempGitRepo('adr0014-gate-')
  try {
    // Create gitignored node_modules in repoRoot and check integration worktree symlink reuse
    writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8')
    git(repoDir, 'add', '.gitignore')
    git(repoDir, 'commit', '-q', '-m', 'ignore node_modules')
    mkdirSync(join(repoDir, 'node_modules', 'demo-pkg'), { recursive: true })
    writeFileSync(join(repoDir, 'node_modules', 'demo-pkg', 'index.js'), 'export const demo = 7\n', 'utf8')

    const intWt = join(base, 'integration-wt')
    git(repoDir, 'worktree', 'add', '-q', '--detach', intWt, head)

    const artifactsDir = missionArtifactDir(stateDir, 's-gate')
    const order = []
    const passRes = await runHostPreValidationGate({
      worktreePath: intWt,
      repoRoot: repoDir,
      headSha: head,
      runId: 'run-pass',
      artifactsDir,
      gateCommands: [
        'node -e "import(\'./node_modules/demo-pkg/index.js\').then(() => console.log(\'step1-ok\'))"',
        'node -e "console.log(\'step2-ok\')"',
      ],
    })
    assert.equal(passRes.status, 'pass')
    assert.equal(passRes.commands.length, 2)
    assert.deepEqual(passRes.failedCommands, [])
    assert.ok(passRes.reportName && existsSync(passRes.reportPath))
    assert.match(readFileSync(passRes.reportPath, 'utf8'), /step2-ok/)

    // Fail-fast on first command: second command must NOT run
    const markerFile = join(base, 'second-ran.txt')
    const failRes = await runHostPreValidationGate({
      worktreePath: intWt,
      repoRoot: repoDir,
      headSha: head,
      runId: 'run-fail',
      artifactsDir,
      gateCommands: [
        'node -e "console.error(\'unit failed\'); process.exit(2)"',
        `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')"`,
      ],
    })
    assert.equal(failRes.status, 'fail')
    assert.deepEqual(failRes.failedCommands, ['node -e "console.error(\'unit failed\'); process.exit(2)"'])
    assert.equal(existsSync(markerFile), false, 'second gate command must not run after first fails')

    // Fast-fail verdict helper compatibility
    const verdict = buildHostGateFailureVerdict(failRes, { milestoneId: 'M1', headSha: head })
    assert.equal(verdict.verdict, 'RETRY')
    assert.ok(Array.isArray(verdict.blockers) && verdict.blockers.length >= 1)
    assert.match(verdict.blockers[0], /HOST GATE FAIL/)
    assert.equal(verdict.findings[0].severity, 'P0_CONTRACT')
    assert.equal(verdict.hostGate.status, 'fail')

    // Escaping cwd rejected
    const escapeRes = await runHostPreValidationGate({
      worktreePath: intWt,
      headSha: head,
      runId: 'run-esc',
      artifactsDir,
      gateCommands: [{ command: 'echo hi', cwd: '../../outside' }],
    })
    assert.equal(escapeRes.status, 'fail')
    assert.match(escapeRes.results[0].error, /thoát ra ngoài worktree/i)

    void order
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('validation.js: runValidator short-circuits on Host Gate failure (0 LLM slots, 0 rounds) and injects ground truth on pass', async () => {
  const { base, repoDir, stateDir } = makeTempGitRepo('adr0014-runner-gate-')
  try {
    const h = createRunnerHarness({ repoDir, stateDir })

    // 1. Failing Host Gate short-circuits BEFORE dispatching Scrutiny
    const failRes = await h.runner.runValidator(
      h.agent,
      {
        candidateReport: 'Candidate report',
        gateCommands: ['node -e "console.error(\'broken check\'); process.exit(1)"'],
      },
      new AbortController().signal,
    )
    assert.equal(h.dispatched.length, 0, 'Host Gate failure must use 0 LLM subagent slots')
    assert.equal(h.plan.roundsUsed, 0, 'Host Gate failure must burn 0 verdict rounds')
    assert.equal(h.plan.attemptsRun, 0, 'Host Gate failure must burn 0 validator attempts')
    assert.equal(h.plan.validatingStarting, false)
    assert.equal(h.plan.phase, 'executing')
    assert.equal(h.plan.lastValidation.verdict, 'RETRY')
    assert.equal(h.plan.lastValidation.hostGate.status, 'fail')
    assert.ok(Array.isArray(h.plan.lastValidation.blockers) && h.plan.lastValidation.blockers.length >= 1)
    assert.deepEqual(failRes.validator_kinds, ['host_gate'])
    assert.match(failRes.message, /0 LLM slots/)

    // 2. Passing Host Gate proceeds to Scrutiny and attaches host-gate transcript ground truth
    const passRes = await h.runner.runValidator(
      h.agent,
      {
        candidateReport: 'Candidate fixed',
        gateCommands: ['node -e "console.log(\'ALL_TESTS_PASS\')"'],
      },
      new AbortController().signal,
    )
    assert.deepEqual(passRes.validator_kinds, ['scrutiny', 'user_testing'])
    assert.equal(h.dispatched.length, 1, 'Only Scrutiny dispatched first (sequential)')
    assert.equal(h.plan.hostGate.status, 'pass')
    assert.match(h.dispatched[0].prompt, /HOST PRE-VALIDATION GATE \(HOST-VERIFIED GROUND TRUTH/)
    assert.match(h.dispatched[0].prompt, /host-gate-.*\.log/)

    // Cleanly resolve Scrutiny + UT
    const sName = h.dispatched[0].name
    h.pendingResolvers.get(sName).resolve({
      stopReason: 'completed',
      structured: {
        verdict: 'PASS',
        summary: 'Scrutiny ok',
        blockers: [],
        notes: [],
        findings: [],
        assertion_results: [{ id: 'REG-001', status: 'pass', evidence: 'Host gate transcript verified' }],
        adversarial_checks: ['Checked app.js'],
        knowledge_notes: [],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    const utName = h.dispatched[1].name
    h.pendingResolvers.get(utName).resolve({
      stopReason: 'completed',
      structured: {
        verdict: 'PASS',
        summary: 'UT ok',
        blockers: [],
        notes: [],
        findings: [],
        assertion_results: [{ id: 'REG-001', status: 'pass', evidence: 'Executed probe exit 0' }],
        adversarial_checks: ['Ran probe'],
        knowledge_notes: [],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(h.plan.lastValidation.verdict, 'PASS')
    assert.equal(h.getMaxConcurrentValidators(), 1, 'Scrutiny and User Testing must NEVER run concurrently')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. Sequential Scrutiny -> User Testing & non-deadlocking `both` handoff
// ---------------------------------------------------------------------------

test('validation.js: Scrutiny blocked on shell-required `both` assertion hands off sequentially to User Testing without deadlocking', async () => {
  const { base, repoDir, stateDir } = makeTempGitRepo('adr0014-handoff-')
  try {
    // Pure checks first
    const merged = mergeCombinedAssertionResults({
      scrutinyResults: [
        { id: 'A-STATIC', status: 'pass', evidence: 'ok' },
        { id: 'REG-001', status: 'blocked', evidence: 'allowShell=false in scrutiny' },
      ],
      userTestingResults: [
        { id: 'REG-001', status: 'pass', evidence: 'npm test exited 0' },
      ],
    })
    assert.equal(merged.find(r => r.id === 'REG-001')?.status, 'pass')
    assert.equal(
      mergeCombinedAssertionResults({
        scrutinyResults: [{ id: 'REG-001', status: 'fail', evidence: 'broken logic' }],
        userTestingResults: [{ id: 'REG-001', status: 'pass', evidence: 'flaked pass' }],
      }).find(r => r.id === 'REG-001')?.status,
      'fail',
      'fail must ALWAYS override pass',
    )

    // End-to-end runner test with REG-001 (verifier: 'both')
    const h = createRunnerHarness({
      repoDir,
      stateDir,
      planOverrides: {
        validationContract: [
          { id: 'STATIC-01', description: 'Static check', milestoneId: 'M1', verifier: 'scrutiny', required: true },
          { id: 'REG-001', description: 'Runtime test suite & npm pack', milestoneId: 'M1', verifier: 'both', required: true },
        ],
      },
    })

    await h.runner.runValidator(h.agent, { candidateReport: 'Ready for REG-001 check' }, new AbortController().signal)
    assert.equal(h.dispatched.length, 1)
    const scrutinySpec = h.dispatched[0]
    assert.match(scrutinySpec.prompt, /SEQUENTIAL `both` HANDOFF/)

    // Scrutiny settles with STATIC-01=pass, REG-001=blocked (shell unavailable), blockers mentioning shell only, verdict='RETRY'
    h.pendingResolvers.get(scrutinySpec.name).resolve({
      stopReason: 'completed',
      structured: {
        verdict: 'RETRY',
        summary: 'Static diff looks clean; REG-001 requires shell execution in User Testing.',
        blockers: ['REG-001 blocked: read-only scrutiny cannot run shell commands (allowShell=false)'],
        notes: [],
        findings: [],
        assertion_results: [
          { id: 'STATIC-01', status: 'pass', evidence: 'Audited app.js:1 cleanly' },
          { id: 'REG-001', status: 'blocked', evidence: 'Static code audited; requires User Testing shell execution to run test suite' },
        ],
        adversarial_checks: ['Checked app.js for swallowed exceptions'],
        knowledge_notes: [],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 25))

    // User Testing MUST now be dispatched sequentially!
    assert.equal(h.dispatched.length, 2, 'User Testing must NOT be skipped when Scrutiny blocks solely on shell-required both assertion')
    assert.equal(h.getMaxConcurrentValidators(), 1)
    const utSpec = h.dispatched[1]
    assert.match(utSpec.prompt, /SCRUTINY HANDOFF FOCUS.*REG-001/)

    h.pendingResolvers.get(utSpec.name).resolve({
      stopReason: 'completed',
      structured: {
        verdict: 'PASS',
        summary: 'Executed test suite & negative probe cleanly.',
        blockers: [],
        notes: [],
        findings: [],
        assertion_results: [
          { id: 'REG-001', status: 'pass', evidence: 'Ran node --test (exit 0) and npm pack --dry-run (exit 0)' },
        ],
        adversarial_checks: ['Executed negative probe with invalid input'],
        knowledge_notes: [],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 25))

    assert.equal(h.plan.lastValidation.verdict, 'PASS_WITH_NOTES')
    assert.deepEqual(h.plan.lastValidation.blockers, [])
    assert.equal(h.plan.milestoneValidations.M1.status, 'validated')
    assert.equal(h.plan.lastValidation.assertionResults.find(a => a.id === 'REG-001')?.status, 'pass')
    assert.deepEqual(
      h.plan.lastValidation.transitions.map(t => `${t.stage}:${t.status}`),
      ['host_gate:skipped', 'scrutiny:blocked_handoff', 'user_testing:completed', 'combined:completed'],
    )

    // Contrast: if Scrutiny has a real code-level blocker on M1, User Testing MUST still skip!
    const hCodeFail = createRunnerHarness({ repoDir, stateDir })
    await hCodeFail.runner.runValidator(hCodeFail.agent, { candidateReport: 'Bad code' }, new AbortController().signal)
    hCodeFail.pendingResolvers.get(hCodeFail.dispatched[0].name).resolve({
      stopReason: 'completed',
      structured: {
        verdict: 'RETRY',
        summary: 'Null dereference bug in app.js',
        blockers: ['app.js:12 throws TypeError on null input'],
        notes: [],
        findings: [{ id: 'F-1', assertion_id: 'REG-001', severity: 'P0_CONTRACT', file_line: 'app.js:12', message: 'Null dereference' }],
        assertion_results: [{ id: 'REG-001', status: 'blocked', evidence: 'Cannot verify runtime due to P0 defect' }],
        adversarial_checks: ['Inspected app.js:12'],
        knowledge_notes: [],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(hCodeFail.dispatched.length, 1, 'Code-level P0 blocker must skip User Testing')
    assert.equal(hCodeFail.plan.lastValidation.verdict, 'RETRY')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. Additive `findings[]` schema validation & P0/P1/P2 severity routing
// ---------------------------------------------------------------------------

test('validation.js: VALIDATOR_OUTPUT_SCHEMA satisfies DSH host schema subset and routes P0/P1 -> blockers, P2 -> notes', () => {
  assert.doesNotThrow(() => assertObjectJsonSchema(VALIDATOR_OUTPUT_SCHEMA))
  assert.deepEqual(FINDING_SEVERITIES, ['P0_CONTRACT', 'P1_REGRESSION', 'P2_EDGE_NOTE'])

  const validSample = {
    verdict: 'PASS_WITH_NOTES',
    summary: 'Core checks pass with minor note.',
    blockers: [],
    notes: [],
    findings: [
      { id: 'F-1', assertion_id: 'A1', severity: 'P2_EDGE_NOTE', file_line: 'app.js:5', message: 'Consider trimming whitespace' },
    ],
    assertion_results: [{ id: 'A1', status: 'pass', evidence: 'Verified app.js:1' }],
    adversarial_checks: ['Checked app.js edge case'],
    knowledge_notes: [],
  }
  assert.deepEqual(validateJsonSchemaValue(VALIDATOR_OUTPUT_SCHEMA, validSample), [])

  // Routing: P0/P1 -> blockers[], P2 -> notes[]
  const parsed = parseStructuredValidatorResult({
    verdict: 'PASS_WITH_NOTES',
    summary: 'Mixed findings',
    blockers: [],
    notes: ['existing note'],
    findings: [
      { id: 'F-1', assertion_id: 'A1', severity: 'P0_CONTRACT', file_line: 'app.js:10', message: 'Missing auth check' },
      { id: 'F-2', assertion_id: 'A2', severity: 'P1_REGRESSION', file_line: 'app.js:20', message: 'Breaks fallback path' },
      { id: 'F-3', assertion_id: '', severity: 'P2_EDGE_NOTE', file_line: 'README.md:3', message: 'Minor typo in comment' },
    ],
    assertion_results: [{ id: 'A1', status: 'pass', evidence: 'checked' }],
    adversarial_checks: ['checked'],
    knowledge_notes: [],
  })
  assert.equal(parsed.findings.length, 3)
  assert.equal(parsed.blockers.length, 2)
  assert.match(parsed.blockers[0], /\[P0_CONTRACT\] \(A1\) app\.js:10: Missing auth check/)
  assert.match(parsed.blockers[1], /\[P1_REGRESSION\] \(A2\) app\.js:20: Breaks fallback path/)
  assert.equal(parsed.notes.length, 2)
  assert.match(parsed.notes[1], /\[P2_EDGE_NOTE\] README\.md:3: Minor typo in comment/)

  // extractValidatorOutcome downgrades PASS when P0/P1 finding is present
  const downgraded = extractValidatorOutcome({
    stopReason: 'completed',
    structured: {
      verdict: 'PASS',
      summary: 'Contradictory pass',
      blockers: [],
      notes: [],
      findings: [
        { id: 'F-1', assertion_id: 'A1', severity: 'P0_CONTRACT', file_line: 'app.js:1', message: 'Contract broken' },
      ],
      assertion_results: [{ id: 'A1', status: 'pass', evidence: 'checked' }],
      adversarial_checks: ['checked'],
      knowledge_notes: [],
    },
  })
  assert.equal(downgraded.verdict, 'RETRY')

  // P2-only RETRY converges cleanly to PASS_WITH_NOTES
  const converged = extractValidatorOutcome({
    stopReason: 'completed',
    structured: {
      verdict: 'RETRY',
      summary: 'Only minor P2 note',
      blockers: [],
      notes: [],
      findings: [
        { id: 'F-1', assertion_id: '', severity: 'P2_EDGE_NOTE', file_line: 'app.js:2', message: 'Minor style suggestion' },
      ],
      assertion_results: [{ id: 'A1', status: 'pass', evidence: 'Verified app.js:1' }],
      adversarial_checks: ['checked'],
      knowledge_notes: [],
    },
  })
  assert.equal(converged.verdict, 'PASS_WITH_NOTES')
  assert.deepEqual(converged.blockers, [])
  assert.match(converged.notes[0], /\[P2_EDGE_NOTE\]/)

  // Invalid severity fails closed
  assert.equal(normalizeValidatorFindings([{ severity: 'CRITICAL', message: 'bad' }]).ok, false)
  assert.equal(routeFindingsToBlockersAndNotes({ findings: [{ severity: 'P2_EDGE_NOTE', message: 'polish' }] }).blockers.length, 0)
})

// ---------------------------------------------------------------------------
// 6. Round 2+ Blocker Ledger, scope_drift_warning, Delta Audit & Read Budget
// ---------------------------------------------------------------------------

test('validation.js: Blocker Ledger tracks open/persistent/resolved/newly_introduced, detects scope_drift_warning, and builds Delta prompt', async () => {
  assert.deepEqual(BLOCKER_LEDGER_STATUSES, ['open', 'resolved', 'persistent', 'newly_introduced'])

  const contractAssertions = [
    { id: 'A1', milestoneId: 'M1', description: 'Auth check', verifier: 'scrutiny', required: true },
  ]

  // Round 1: 2 open blockers
  const r1 = updateBlockerLedger(null, {
    round: 1,
    milestoneId: 'M1',
    headSha: '1111111',
    verdict: 'RETRY',
    findings: [
      { id: 'F1', assertionId: 'A1', severity: 'P0_CONTRACT', fileLine: 'src/auth.js:10', message: 'Missing token signature check' },
      { id: 'F2', assertionId: 'A1', severity: 'P1_REGRESSION', fileLine: 'src/auth.js:25', message: 'Null header throws unhandled exception' },
    ],
    contractAssertions,
    baselineScopes: ['src/auth.js'],
  })
  assert.equal(r1.counts.open, 2)
  assert.equal(r1.entries[0].id, 'R1-B1')
  assert.equal(r1.entries[0].status, 'open')
  assert.equal(r1.scopeDriftWarning, false)

  // ERROR round must NEVER corrupt or mutate R1 ledger
  const afterError = updateBlockerLedger(r1, {
    round: 2,
    milestoneId: 'M1',
    verdict: 'ERROR',
    findings: [],
    blockers: ['timeout'],
  })
  assert.deepEqual(afterError, r1)

  // Round 2a: F1 fixed -> resolved, F2 persists (even with slightly shifted line) -> persistent
  const r2Persistent = updateBlockerLedger(r1, {
    round: 2,
    milestoneId: 'M1',
    headSha: '2222222',
    verdict: 'RETRY',
    findings: [
      { id: 'F2', assertionId: 'A1', severity: 'P1_REGRESSION', fileLine: 'src/auth.js:29', message: 'Null header throws unhandled exception' },
    ],
    contractAssertions,
    touchedFiles: ['src/auth.js'],
    baselineScopes: ['src/auth.js'],
  })
  assert.equal(r2Persistent.counts.resolved, 1)
  assert.equal(r2Persistent.counts.persistent, 1)
  assert.equal(r2Persistent.counts.open, 1)
  assert.equal(r2Persistent.scopeDriftWarning, false)

  // Round 2b: All prior blockers closed, yet brand-new unrelated blocker appears outside contract/diff -> scope_drift_warning!
  const r2Drift = updateBlockerLedger(r1, {
    round: 2,
    milestoneId: 'M1',
    headSha: '2222222',
    verdict: 'RETRY',
    findings: [
      { id: 'F3', assertionId: '', severity: 'P0_CONTRACT', fileLine: 'docs/legacy.md:4', message: 'Unrelated formatting mismatch in untouched legacy doc' },
    ],
    contractAssertions,
    touchedFiles: ['src/auth.js'],
    baselineScopes: ['src/auth.js'],
  })
  assert.equal(r2Drift.counts.resolved, 2)
  assert.equal(r2Drift.counts.newly_introduced, 1)
  assert.equal(r2Drift.entries.find(e => e.status === 'newly_introduced')?.id, 'R2-B1')
  assert.equal(r2Drift.scopeDriftWarning, true)
  assert.ok(r2Drift.scopeDriftReasons.length >= 1)

  // Round 2c: Genuine regression inside touched fix diff (src/auth.js) -> NOT scope drift
  const r2Justified = updateBlockerLedger(r1, {
    round: 2,
    milestoneId: 'M1',
    headSha: '2222222',
    verdict: 'RETRY',
    findings: [
      { id: 'F4', assertionId: 'A1', severity: 'P1_REGRESSION', fileLine: 'src/auth.js:40', message: 'Fix introduced infinite loop on expired token' },
    ],
    contractAssertions,
    touchedFiles: ['src/auth.js'],
    baselineScopes: ['src/auth.js'],
  })
  assert.equal(r2Justified.scopeDriftWarning, false)
  assert.deepEqual(detectScopeDriftWarning({ round: 1, entries: r2Drift.entries }).scopeDriftWarning, false)

  // Real git repo delta context + Delta Audit prompt section
  const { base, repoDir } = makeTempGitRepo('adr0014-delta-')
  try {
    const head1 = git(repoDir, 'rev-parse', 'HEAD').trim()
    writeFileSync(join(repoDir, 'app.js'), 'export const val = 42\n', 'utf8')
    git(repoDir, 'add', 'app.js')
    git(repoDir, 'commit', '-q', '-m', 'fix app.js')
    const head2 = git(repoDir, 'rev-parse', 'HEAD').trim()

    const plan = {
      id: 'm-delta',
      milestones: [{ id: 'M1', title: 'Core', order: 0, status: 'active' }],
      validationContract: [
        { id: 'A-APP', milestoneId: 'M1', description: 'app.js check', verifier: 'scrutiny', required: true },
        { id: 'A-OTHER', milestoneId: 'M1', description: 'other.js check', verifier: 'scrutiny', required: true },
      ],
      tasks: [
        { id: 't1', milestoneId: 'M1', writeScopes: ['app.js'], assertionIds: ['A-APP'] },
        { id: 't2', milestoneId: 'M1', writeScopes: ['other.js'], assertionIds: ['A-OTHER'] },
      ],
      lastValidation: {
        assertionResults: [
          { id: 'A-APP', status: 'fail', evidence: 'val was 1' },
          { id: 'A-OTHER', status: 'pass', evidence: 'other === 2' },
        ],
      },
      blockerLedgers: {
        M1: {
          round: 1,
          milestoneId: 'M1',
          headSha: head1,
          entries: [
            { id: 'R1-B1', status: 'open', severity: 'P0_CONTRACT', assertionId: 'A-APP', message: 'app.js val !== 42' },
          ],
        },
      },
    }

    const delta = await computeValidationDeltaContext({
      plan,
      milestoneId: 'M1',
      currentHeadSha: head2,
      repoPath: repoDir,
      isGitReady: true,
      budgetKey: 'M1',
    })
    assert.equal(delta.isDeltaRound, true)
    assert.equal(delta.prevHeadSha, head1)
    assert.deepEqual(delta.changedFiles, ['app.js'])
    assert.ok(delta.impactedAssertions.includes('A-APP'))
    assert.ok(delta.untouchedPassedAssertions.includes('A-OTHER'))

    const section = buildDeltaAuditPromptSection({ round: 2, deltaContext: delta })
    assert.match(section, /DELTA AUDIT & BLOCKER-CLOSURE MODE \(ROUND 2\)/)
    assert.match(section, /R1-B1/)
    assert.match(section, /A-OTHER/)
    assert.match(section, /P2_EDGE_NOTE/)

    // Read budget & zero-steer wrapup notice helpers
    const budget = computeScrutinyReadBudget(delta.changedFiles.length)
    assert.ok(budget.softLimit >= 50 && budget.hardLimit >= 80)
    const notice = buildValidatorWrapUpNotice({ used: budget.softLimit, hardLimit: budget.hardLimit, round: 2, isDelta: true })
    assert.match(notice, /structured_output/)
    const ctxSpec = buildValidatorWrapUpContextSpec(() => notice)
    assert.equal(ctxSpec.name, 'mission:wrapup-notice')
    assert.equal(ctxSpec.order, 660)
    assert.equal(ctxSpec.required, true)
    assert.equal(ctxSpec.text(), notice)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 7. Infra-retry vs Verdict-round split (empty/invalid JSON outputSchema)
// ---------------------------------------------------------------------------

test('validation.js: empty/invalid JSON outputSchema triggers in-round infra-retry without burning roundsUsed or corrupting Blocker Ledger', async () => {
  const { base, repoDir, stateDir } = makeTempGitRepo('adr0014-infra-')
  try {
    // Pure classification unit checks
    assert.equal(
      classifyValidatorInfraFailure({ stopReason: 'completed', output: [{ type: 'text', text: '' }] }, { sum: { fullText: '', reason: 'completed' }, structured: null, stopReason: 'completed' }).category,
      'empty_output',
    )
    assert.equal(
      classifyValidatorInfraFailure({ stopReason: 'completed', output: [{ type: 'text', text: '{"verdict":"PASS",' }] }, { sum: { fullText: '{"verdict":"PASS",', reason: 'completed' }, structured: null, stopReason: 'completed' }).category,
      'invalid_structured_json',
    )
    assert.equal(
      classifyValidatorInfraFailure({ stopReason: 'completed', output: [{ type: 'text', text: 'Plain prose truncated report.' }] }, { sum: { fullText: 'Plain prose truncated report.', reason: 'completed' }, structured: null, stopReason: 'completed' }).isInfraFailure,
      false,
    )
    assert.equal(shouldConsumeVerdictRound({ verdict: 'ERROR' }), false)
    assert.equal(shouldConsumeVerdictRound({ verdict: 'PASS', infraFailure: { isInfraFailure: false } }), true)

    // Case A: Round 1 hits 1 empty_output + 1 malformed JSON, then succeeds on 3rd in-round attempt -> 1 attempt, 1 verdict round!
    let callIdx = 0
    const hRecover = createRunnerHarness({
      repoDir,
      stateDir,
      configOverrides: { validatorMode: 'single' },
      onDispatch: async () => {
        callIdx++
        if (callIdx === 1) return { stopReason: 'completed', output: [{ type: 'text', text: '' }] }
        if (callIdx === 2) return { stopReason: 'completed', output: [{ type: 'text', text: '{"verdict": "PASS", broken' }] }
        return {
          stopReason: 'completed',
          structured: {
            verdict: 'RETRY',
            summary: 'Found real P0 issue',
            blockers: ['app.js:1 missing export'],
            notes: [],
            findings: [{ id: 'F-1', assertion_id: 'REG-001', severity: 'P0_CONTRACT', file_line: 'app.js:1', message: 'Missing export' }],
            assertion_results: [{ id: 'REG-001', status: 'fail', evidence: 'app.js:1 missing export' }],
            adversarial_checks: ['Inspected app.js'],
            knowledge_notes: [],
          },
        }
      },
    })

    await hRecover.runner.runValidator(hRecover.agent, { candidateReport: 'Draft 1' }, new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 40))

    assert.equal(callIdx, 3, 'in-round infra retries must re-dispatch up to maxRetries')
    assert.equal(hRecover.plan.attemptsRun, 1)
    assert.equal(hRecover.plan.roundsUsed, 1)
    assert.equal(hRecover.plan.lastValidation.verdict, 'RETRY')
    assert.equal(hRecover.plan.lastValidation.infraRetries, 2)
    assert.equal(hRecover.plan.blockerLedger.counts.open, 1)

    // Verify isolation profile wired Zero-Inbox Scrutiny budget
    const firstProfile = [...hRecover.isolatedProfiles.values()][0]
    assert.ok(firstProfile?.scrutinyReadBudget?.softLimit >= 50)
    assert.equal(firstProfile?.wrapUpNoticeChannel, 'mission:wrapup-notice')

    // Case B: Subsequent attempt exhausts all infra retries with invalid structured JSON -> ERROR, roundsUsed stays 1, R1-B1 ledger intact!
    const hExhaust = hRecover
    callIdx = 0
    const ledgerBeforeExhaust = structuredClone(hExhaust.plan.blockerLedger)
    const hExhaust2 = createRunnerHarness({
      repoDir,
      stateDir,
      configOverrides: { validatorMode: 'single' },
      planOverrides: {
        roundsUsed: 1,
        attemptsRun: 1,
        blockerLedger: ledgerBeforeExhaust,
        blockerLedgers: { M1: ledgerBeforeExhaust },
      },
      onDispatch: async () => ({
        stopReason: 'completed',
        structured: { verdict: 'INVALID_ENUM' },
      }),
    })
    await hExhaust2.runner.runValidator(hExhaust2.agent, { candidateReport: 'Draft 2' }, new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 40))

    assert.equal(hExhaust2.dispatched.length, 3, 'initial + 2 infra retries')
    assert.equal(hExhaust2.plan.lastValidation.verdict, 'ERROR')
    assert.equal(hExhaust2.plan.lastValidation.verdictRoundConsumed, false)
    assert.equal(hExhaust2.plan.lastValidation.infraFailure.category, 'invalid_structured_json')
    assert.equal(hExhaust2.plan.roundsUsed, 1, 'exhausted infra failure must NOT burn verdict round budget')
    assert.deepEqual(hExhaust2.plan.blockerLedger, ledgerBeforeExhaust, 'exhausted infra failure must NOT corrupt prior Blocker Ledger')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('validation.js: resolveHostGateCommands precedence, canHandoffScrutinyToUserTesting edge cases, and combineValidatorResults handoff', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'adr0014-edge-'))
  try {
    writeFileSync(join(baseDir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }), 'utf8')
    // Empty plan.gateCommands inherits config.gateCommands, explicit [] disables
    assert.deepEqual(
      resolveHostGateCommands({
        plan: { gateCommands: [] },
        config: { gateCommands: ['npm test'] },
        worktreePath: baseDir,
      }).map(c => c.command),
      ['npm test'],
    )
    assert.deepEqual(
      resolveHostGateCommands({
        gateCommands: [],
        plan: { gateCommands: ['npm test'] },
        config: { gateCommands: ['npm test'] },
        worktreePath: baseDir,
      }),
      [],
    )
    assert.deepEqual(
      resolveHostGateCommands({
        gateCommands: 'auto',
        worktreePath: baseDir,
      }).map(c => c.command),
      ['npm test'],
    )

    const plan = {
      validationContract: [
        { id: 'S1', milestoneId: 'M1', verifier: 'scrutiny', required: true },
        { id: 'B1', milestoneId: 'M1', verifier: 'both', required: true },
      ],
    }
    // Rejects passing verdict with blocked assertion (ADR-0007 fail-closed)
    assert.equal(
      canHandoffScrutinyToUserTesting({
        outcome: { verdict: 'PASS', blockers: [], findings: [] },
        evaluation: { ok: true, results: [{ id: 'B1', status: 'blocked', evidence: 'no shell' }] },
        plan,
        milestoneId: 'M1',
        nextKind: 'user_testing',
      }).handoff,
      false,
    )
    // Rejects scrutiny-only blocked assertion
    assert.equal(
      canHandoffScrutinyToUserTesting({
        outcome: { verdict: 'RETRY', blockers: [], findings: [] },
        evaluation: { ok: true, results: [{ id: 'S1', status: 'blocked', evidence: 'cannot read' }] },
        plan,
        milestoneId: 'M1',
        nextKind: 'user_testing',
      }).handoff,
      false,
    )
    // Accepts deferred RETRY when only `both` assertion is blocked and UT passes
    const combined = combineValidatorResults({
      mode: 'dual',
      kinds: ['scrutiny', 'user_testing'],
      results: {
        scrutiny: {
          verdict: 'RETRY',
          deferredToUserTesting: true,
          assertionResults: [{ id: 'B1', status: 'blocked', evidence: 'no shell' }],
        },
        user_testing: {
          verdict: 'PASS',
          assertionResults: [{ id: 'B1', status: 'pass', evidence: 'exit 0' }],
        },
      },
    })
    assert.equal(combined.verdict, 'PASS_WITH_NOTES')
    assert.equal(combined.handoffResolved, true)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('ADR-0015 validation: split validator_kind does not double-bill, fail-fast scrutiny leaves user_testing at 0/3, and user_testing gets isolated Delta Audit', async () => {
  const { base, repoDir, stateDir } = makeTempGitRepo('adr0015-split-budget-')
  try {
    let mode = 'scrutiny_retry'
    const prompts = []
    const wakes = []
    const h = createRunnerHarness({
      repoDir,
      stateDir,
      configOverrides: { validatorMode: 'dual' },
      planOverrides: {
        validationMode: 'dual',
        tasks: [
          {
            id: 't1',
            subject: 'Readonly proposal',
            description: 'Proposal task',
            milestoneId: 'M1',
            status: 'completed',
            mode: 'readonly',
            blockedBy: [],
            writeScopes: [],
            assertionIds: ['S1'],
          },
        ],
        validationContract: [
          { id: 'S1', milestoneId: 'M1', description: 'Check S1', verifier: 'scrutiny', required: true },
        ],
        worktrees: {},
      },
      onDispatch: async spec => {
        prompts.push({ label: spec.label, prompt: spec.prompt })
        if (mode === 'scrutiny_retry') {
          return {
            stopReason: 'completed',
            structured: {
              verdict: 'RETRY',
              summary: 'S1 failed',
              blockers: ['S1 blocker'],
              notes: [],
              findings: [{ id: 'F-1', assertion_id: 'S1', severity: 'P0_CONTRACT', file_line: 'app.js:1', message: 'S1 broken' }],
              assertion_results: [{ id: 'S1', status: 'fail', evidence: 'app.js:1 broken' }],
              adversarial_checks: ['Checked app.js'],
              knowledge_notes: [],
            },
          }
        }
        if (mode === 'scrutiny_pass') {
          return {
            stopReason: 'completed',
            structured: {
              verdict: 'PASS_WITH_NOTES',
              summary: 'S1 fixed',
              blockers: [],
              notes: ['minor note'],
              findings: [],
              assertion_results: [{ id: 'S1', status: 'pass', evidence: 'app.js:1 fixed' }],
              adversarial_checks: ['Re-checked app.js'],
              knowledge_notes: [],
            },
          }
        }
        if (mode === 'ut_retry') {
          return {
            stopReason: 'completed',
            structured: {
              verdict: 'RETRY',
              summary: 'UT found API contract bug',
              blockers: ['Bad route pattern'],
              notes: [],
              findings: [{ id: 'F-UT1', assertion_id: '', severity: 'P0_CONTRACT', file_line: 'app.js:1', message: 'Bad route pattern' }],
              assertion_results: [],
              adversarial_checks: ['Checked route host contract'],
              knowledge_notes: [],
            },
          }
        }
        return {
          stopReason: 'completed',
          structured: {
            verdict: 'PASS',
            summary: 'UT verified fix',
            blockers: [],
            notes: [],
            findings: [],
            assertion_results: [],
            adversarial_checks: ['Verified route pattern fix'],
            knowledge_notes: [],
          },
        }
      },
    })
    // Capture wakes by wrapping enqueueLeadWake? Let's inspect blockerLedgers & budgets directly via runner.
    // Round 1: Scrutiny RETRY -> S=1/3, UT=0/3
    await h.runner.runValidator(h.agent, { candidateReport: 'v1', validatorKind: 'scrutiny' }, new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(h.plan.validationBudget.buckets.M1.kinds.scrutiny.attempts, 1)
    assert.equal(h.plan.validationBudget.buckets.M1.kinds.user_testing, undefined)

    // Round 2: Scrutiny PASS_WITH_NOTES -> S=2/3, UT=0/3 (M1 still pending)
    mode = 'scrutiny_pass'
    await h.runner.runValidator(h.agent, { candidateReport: 'v2', validatorKind: 'scrutiny' }, new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(h.plan.validationBudget.buckets.M1.kinds.scrutiny.attempts, 2)
    assert.equal(h.plan.milestoneValidations.M1.status, 'pending')

    // Round 3: First User Testing RETRY -> must NOT receive Scrutiny's Delta Audit on UT Round 1!
    mode = 'ut_retry'
    await h.runner.runValidator(h.agent, { candidateReport: 'v2', validatorKind: 'user_testing' }, new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(h.plan.validationBudget.buckets.M1.kinds.user_testing.attempts, 1)
    assert.equal(h.plan.validationBudget.buckets.M1.kinds.scrutiny.attempts, 2)
    const utR1Prompt = prompts.at(-1)
    assert.match(utR1Prompt.label, /user_testing/)
    assert.doesNotMatch(utR1Prompt.prompt, /DELTA AUDIT & BLOCKER-CLOSURE MODE/)
    assert.match(utR1Prompt.prompt, /reserve `RETRY` strictly for concrete P0_CONTRACT or P1_REGRESSION defects/)

    // Round 4: Second User Testing PASS -> UT Round 2 receives its own Delta Audit + HEAD unchanged guidance!
    mode = 'ut_pass'
    await h.runner.runValidator(h.agent, { candidateReport: 'v3', validatorKind: 'user_testing' }, new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 30))
    const utR2Prompt = prompts.at(-1)
    assert.match(utR2Prompt.prompt, /DELTA AUDIT & BLOCKER-CLOSURE MODE \(ROUND 2\)/)
    assert.match(utR2Prompt.prompt, /Read-only \/ report-only delta \(HEAD unchanged\)/)
    assert.match(utR2Prompt.prompt, /Bad route pattern/)
    assert.equal(h.plan.milestoneValidations.M1.status, 'validated')
    assert.equal(h.plan.validationBudget.buckets.M1.kinds.user_testing.attempts, 2)
    void wakes
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
