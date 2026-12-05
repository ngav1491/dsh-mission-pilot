import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ARTIFACT_FILES,
  MAX_KNOWLEDGE_BYTES,
  appendKnowledgeEntries,
  createMissionArtifacts,
  missionArtifactDir,
  renderKnowledgeMarkdown,
  sanitizeReportTaskId,
  writeWorkerReport,
} from '../artifacts.js'
import { checkReadonlyTool, checkUserTestingTool } from '../guard.js'

function tempState() {
  return mkdtempSync(join(tmpdir(), 'mission-artifacts-'))
}

function samplePlan() {
  return {
    id: 'm-1',
    objective: 'Ship the feature',
    title: 'Feature',
    phase: 'executing',
    approved: true,
    approvedAt: '2026-12-03T10:00:00.000Z',
    planVersion: 2,
    planHash: 'f'.repeat(64),
    summary: 'Survey summary',
    milestones: [
      { id: 'M1', title: 'Core', description: 'Core work', order: 0, status: 'validated' },
      { id: 'M2', title: 'Polish', description: 'Polish work', order: 1, status: 'active' },
    ],
    tasks: [
      {
        id: 't1', subject: 'Core task', description: 'Do core', mode: 'worktree',
        writeScopes: ['src/core.js'], blockedBy: [], milestoneId: 'M1', assertionIds: ['A1'],
        status: 'completed', origin: 'plan', fixForAssertions: [], gitSummary: { head: 'a'.repeat(40) },
      },
      {
        id: 't2', subject: 'Polish task', description: 'Do polish', mode: 'readonly',
        writeScopes: [], blockedBy: ['t1'], milestoneId: 'M2', assertionIds: [],
        status: 'pending', origin: 'fix', fixForAssertions: ['A1'],
      },
    ],
    validationContract: [
      { id: 'A1', description: 'Behavior works', milestoneId: 'M1', verifyHint: 'run npm test', required: true, verifier: 'both' },
    ],
    milestoneValidations: {
      M1: {
        status: 'validated',
        validatedAt: 1,
        validatedHeadSha: 'a'.repeat(40),
        validatedPlanHash: 'f'.repeat(64),
        assertionResults: [{ id: 'A1', status: 'pass', evidence: 'tests pass' }],
        scrutiny: { verdict: 'PASS', passed: true },
        user_testing: { verdict: 'PASS', passed: true },
      },
    },
    roundsUsed: 1,
    attemptsRun: 1,
    maxValidationRounds: 3,
    lastValidation: { verdict: 'PASS' },
    integration: null,
  }
}

test('syncPlan writes the canonical mission directory atomically with 0600/0700 permissions', () => {
  const stateDir = tempState()
  try {
    const artifacts = createMissionArtifacts({ stateDir, sessionId: 'session/../x', now: () => 5 })
    assert.ok(artifacts.ensure())
    assert.ok(artifacts.syncPlan(samplePlan()))

    const dir = missionArtifactDir(stateDir, 'session/../x')
    assert.equal(artifacts.dir, dir)
    for (const name of [ARTIFACT_FILES.plan, ARTIFACT_FILES.contract, ARTIFACT_FILES.tasks, ARTIFACT_FILES.knowledge]) {
      assert.ok(existsSync(join(dir, name)), `${name} exists`)
      assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600, `${name} is 0600`)
    }
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.ok(existsSync(join(dir, ARTIFACT_FILES.reports)))

    const planMd = readFileSync(join(dir, ARTIFACT_FILES.plan), 'utf8')
    assert.match(planMd, /# Kế hoạch Mission: Feature/)
    assert.match(planMd, /M1/)
    assert.match(planMd, /M2/)
    assert.match(planMd, /src\/core\.js/)
    const contract = readFileSync(join(dir, ARTIFACT_FILES.contract), 'utf8')
    assert.match(contract, /A1/)
    assert.match(contract, /run npm test/)
    assert.match(contract, /pass/)
    const tasks = JSON.parse(readFileSync(join(dir, ARTIFACT_FILES.tasks), 'utf8'))
    assert.equal(tasks.version, 1)
    assert.equal(tasks.tasks.find(t => t.id === 't2').origin, 'fix')
    assert.deepEqual(tasks.tasks.find(t => t.id === 't2').fixForAssertions, ['A1'])
    assert.equal(tasks.validation.roundsUsed, 1)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('knowledge.md is append-only with a clean 64 KB cap that drops the oldest entries', () => {
  const stateDir = tempState()
  try {
    const artifacts = createMissionArtifacts({ stateDir, sessionId: 's1', now: () => 1 })
    artifacts.ensure()
    artifacts.appendKnowledge(['first note'], { source: 'lead', at: 1 })
    artifacts.appendKnowledge(['second note'], { source: 'validator:scrutiny', at: 2 })
    const text = artifacts.read(ARTIFACT_FILES.knowledge)
    assert.match(text, /first note/)
    assert.match(text, /second note/)
    assert.match(text, /validator:scrutiny/)

    // Force the cap with large notes; newest must survive, file stays <= 64 KB.
    for (let index = 0; index < 30; index++) {
      artifacts.appendKnowledge([`BIG-${index} ${'x'.repeat(8_000)}`], { source: 'test', at: 100 + index })
    }
    const capped = artifacts.read(ARTIFACT_FILES.knowledge)
    assert.ok(Buffer.byteLength(capped, 'utf8') <= MAX_KNOWLEDGE_BYTES)
    assert.match(capped, /BIG-29/)
    assert.doesNotMatch(capped, /first note/)

    // Pure helper keeps the header and caps even with a single oversized entry.
    const single = appendKnowledgeEntries(renderKnowledgeMarkdown([]), ['y'.repeat(MAX_KNOWLEDGE_BYTES * 2)], { source: 'x', at: 1 })
    assert.ok(Buffer.byteLength(single, 'utf8') <= MAX_KNOWLEDGE_BYTES)

    assert.equal(artifacts.remove(), true)
    assert.equal(existsSync(artifacts.dir), false)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('readonly guard can read the mission artifact directory but remains contained elsewhere', () => {
  const stateDir = tempState()
  const other = tempState()
  try {
    const artifacts = createMissionArtifacts({ stateDir, sessionId: 's2' })
    artifacts.ensure()
    artifacts.syncPlan(samplePlan())
    writeFileSync(join(artifacts.dir, 'inside.md'), 'ok', 'utf8')
    writeFileSync(join(other, 'outside.md'), 'secret', 'utf8')

    const allowedRoots = [stateDir + '/sessions', artifacts.dir]
    assert.equal(checkReadonlyTool('read', { file_path: join(artifacts.dir, ARTIFACT_FILES.plan) }, { allowedRoots }), undefined)
    assert.equal(checkReadonlyTool('read', { file_path: join(artifacts.dir, 'inside.md') }, { allowedRoots }), undefined)
    const denied = checkReadonlyTool('read', { file_path: join(other, 'outside.md') }, { allowedRoots })
    assert.ok(denied)
    assert.match(denied.reason, /ngoài workspace/i)

    // Artifact files are readable by both validator profiles.
    assert.equal(checkUserTestingTool('read', { file_path: join(artifacts.dir, 'inside.md') }, {
      allowedRoots,
      integrationWorktree: artifacts.dir,
    }), undefined)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
})

test('writeWorkerReport persists full untruncated worker output safely with 0600 permissions and skips empty/unavailable targets', () => {
  const stateDir = tempState()
  try {
    const artifacts = createMissionArtifacts({ stateDir, sessionId: 's-report' })
    const longBody = `# Worker Report\n\n${'Evidence line\n'.repeat(300)}`
    assert.ok(longBody.length > 2000)

    const writtenPath = artifacts.writeWorkerReport({
      taskId: '../arch/map:v1',
      attempt: 2,
      content: longBody,
    })
    assert.ok(writtenPath)
    assert.equal(sanitizeReportTaskId('../arch/map:v1'), 'arch_map_v1')
    assert.equal(writtenPath, join(artifacts.reportsDir, 'worker-arch_map_v1-a2.md'))
    assert.equal(readFileSync(writtenPath, 'utf8'), longBody)
    assert.equal(statSync(writtenPath).mode & 0o777, 0o600)
    assert.equal(statSync(artifacts.reportsDir).mode & 0o777, 0o700)

    // Empty/whitespace content or unavailable artifactsDir gracefully no-op.
    assert.equal(artifacts.writeWorkerReport({ taskId: 't1', attempt: 1, content: '' }), null)
    assert.equal(artifacts.writeWorkerReport({ taskId: 't1', attempt: 1, content: '   \n\t ' }), null)
    assert.equal(writeWorkerReport(null, { taskId: 't1', attempt: 1, content: 'hello' }), null)
    assert.equal(writeWorkerReport('', { taskId: 't1', attempt: 1, content: 'hello' }), null)

    // Standalone helper also writes cleanly when given artifactsDir directly.
    const directPath = writeWorkerReport(artifacts.dir, {
      taskId: 'build-verify',
      attempt: 1,
      content: 'All checks passed.',
    })
    assert.equal(directPath, join(artifacts.reportsDir, 'worker-build-verify-a1.md'))
    assert.equal(readFileSync(directPath, 'utf8'), 'All checks passed.')

    // syncPlan records task.lastReportPath in tasks.json.
    const plan = samplePlan()
    plan.tasks[0].lastReportPath = directPath
    artifacts.syncPlan(plan)
    const tasks = JSON.parse(readFileSync(join(artifacts.dir, ARTIFACT_FILES.tasks), 'utf8'))
    assert.equal(tasks.tasks.find(t => t.id === 't1').lastReportPath, directPath)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})
