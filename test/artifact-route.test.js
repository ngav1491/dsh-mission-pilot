import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_INSTALL_DIR ||= '/usr/lib/node_modules/@deepseek-ai/dsh'

const { ARTIFACT_ROUTE, MAX_ARTIFACT_BYTES, resolveArtifactPath, readArtifact } = await import('../index.js')
const { missionArtifactDir, ARTIFACT_FILES } = await import('../artifacts.js')

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'mission-artifact-route-'))
  const stateDir = join(base, 'state')
  const sessionId = 'sess-artifact-1'
  const dir = missionArtifactDir(stateDir, sessionId)
  mkdirSync(join(dir, ARTIFACT_FILES.reports), { recursive: true })
  writeFileSync(join(dir, ARTIFACT_FILES.plan), '# Plan\n\nBounded fixture mission.\n', 'utf8')
  writeFileSync(join(dir, ARTIFACT_FILES.reports, 'candidate-run1.md'), 'candidate report\n', 'utf8')
  writeFileSync(join(dir, ARTIFACT_FILES.reports, 'worker-task-1-a1.md'), 'worker report\n', 'utf8')
  writeFileSync(join(dir, ARTIFACT_FILES.reports, 'validator-r1-a2.md'), 'validator verdict\n', 'utf8')
  writeFileSync(join(dir, 'oversized.md'), 'x'.repeat(MAX_ARTIFACT_BYTES + 8), 'utf8')
  return { base, stateDir, sessionId }
}

test('artifact route is an exact POST path and allowlisted names only', () => {
  assert.equal(ARTIFACT_ROUTE, '/api/mission-pilot/artifact')
  const { base, stateDir, sessionId } = fixture()
  const dir = missionArtifactDir(stateDir, sessionId)
  try {
    const plan = resolveArtifactPath(stateDir, { sessionId, kind: 'plan' })
    assert.ok(plan)
    assert.equal(plan.label, 'plan.md')
    const report = resolveArtifactPath(stateDir, { sessionId, kind: 'report', name: 'candidate-run1.md' })
    assert.ok(report)
    assert.equal(report.label, join('reports', 'candidate-run1.md'))

    // Worker and Validator reports are first-class artifacts for the WebUI.
    const workerReport = readArtifact(stateDir, { sessionId, kind: 'report', name: 'worker-task-1-a1.md' })
    assert.equal(workerReport.ok, true)
    assert.match(workerReport.value.text, /worker report/)
    const verdictReport = readArtifact(stateDir, { sessionId, kind: 'report', name: 'validator-r1-a2.md' })
    assert.equal(verdictReport.ok, true)
    assert.match(verdictReport.value.text, /validator verdict/)

    for (const bad of [
      { sessionId, kind: 'arbitrary' },
      { sessionId, kind: 'report', name: '../../etc/passwd' },
      { sessionId, kind: 'report', name: 'candidate-../../passwd' },
      { sessionId, kind: 'report', name: 'candidate-run1.txt' },
      { kind: 'plan' },
      { sessionId: '', kind: 'plan' },
    ]) {
      assert.equal(resolveArtifactPath(stateDir, bad), null)
    }
    assert.equal(resolveArtifactPath(null, { sessionId, kind: 'plan' }), null)

    const ok = readArtifact(stateDir, { sessionId, kind: 'plan' })
    assert.equal(ok.ok, true)
    assert.match(ok.value.text, /Bounded fixture mission/)
    assert.match(ok.value.revision, /^[0-9a-f]{16}$/)

    const snapshot = readArtifact(stateDir, { sessionId, kind: 'report', name: 'candidate-run1.md' })
    assert.equal(snapshot.ok, true)
    assert.match(snapshot.value.text, /candidate report/)

    assert.equal(readArtifact(stateDir, { sessionId, kind: 'plan', name: '../../etc/passwd' }).ok, false)
    assert.equal(readArtifact(stateDir, { sessionId, kind: 'arbitrary' }).ok, false)
    assert.equal(readArtifact(stateDir, { sessionId: 'unknown', kind: 'plan' }).ok, false)

    // Size cap applies to an allowlisted file, not only to unknown names.
    writeFileSync(join(dir, ARTIFACT_FILES.plan), 'x'.repeat(MAX_ARTIFACT_BYTES + 8), 'utf8')
    assert.equal(readArtifact(stateDir, { sessionId, kind: 'plan' }).ok, false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('artifact route refuses symlinked reports and out-of-tree escapes', async () => {
  const { mkdtempSync, symlinkSync, writeFileSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const base = mkdtempSync(join(tmpdir(), 'mission-artifact-symlink-'))
  try {
    const stateDir = join(base, 'state')
    const sessionId = 'sess-symlink'
    const dir = missionArtifactDir(stateDir, sessionId)
    const reports = join(dir, ARTIFACT_FILES.reports)
    mkdirSync(reports, { recursive: true })
    const outside = join(base, 'outside.md')
    writeFileSync(outside, 'secret outside the mission directory\n', 'utf8')
    writeFileSync(join(reports, 'worker-real-a1.md'), 'legit\n', 'utf8')
    let linked = false
    try {
      symlinkSync(outside, join(reports, 'worker-t1-a1.md'))
      linked = true
    } catch {
      // Filesystems without symlink support: the real-path check is untested here.
    }

    // The legitimate report still reads.
    assert.equal(readArtifact(stateDir, { sessionId, kind: 'report', name: 'worker-real-a1.md' }).ok, true)
    if (linked) {
      const escaped = readArtifact(stateDir, { sessionId, kind: 'report', name: 'worker-t1-a1.md' })
      assert.equal(escaped.ok, false)
      assert.match(escaped.error, /unavailable/)
    }
    // Lexical traversal is still rejected before any filesystem access.
    for (const name of ['../outside.md', 'worker-../../outside.md', 'worker-t1-a1.md.bak']) {
      assert.equal(resolveArtifactPath(stateDir, { sessionId, kind: 'report', name }), null)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
