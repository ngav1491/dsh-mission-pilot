import { test } from 'node:test'
import assert from 'node:assert/strict'

const { buildPlanReviewMarkdown, buildWorkerPrompt, buildEscalationMarkdown } = await import('../plan-review.js')
const { buildMissionWireView, jobCountsOf, ensureLegacyMilestones, formatGoalObjective, stripGoalPrefix } = await import('../projection.js')
const { buildMissionHistoryEntry, listMissionHistory } = await import('../history.js')
const { formatDuration } = await import('../util.js')
const { milestoneProgress } = await import('../contract.js')

const live = {
  lead: { provider: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'xhigh' },
  worker: { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
  validator: { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' },
  maxWorkers: 2,
  workerPoolConfigured: false,
  validatorMode: 'dual',
}

test('plan-review markdown includes milestones, assertions, routes and task scopes', () => {
  const text = buildPlanReviewMarkdown({
    title: 'Kế hoạch thử',
    objective: 'Mục tiêu thử',
    summary: 'Tóm tắt',
    tasks: [{
      id: 'T1', subject: 'Việc 1', description: 'Chi tiết', mode: 'worktree',
      writeScopes: ['src/a.js'], blockedBy: [], milestoneId: 'M1', assertionIds: ['A1'],
    }],
    milestones: [{ id: 'M1', title: 'Nền tảng', description: 'Mô tả' }, { id: 'M2', title: 'Tiếp', description: '' }],
    validationContract: [{
      id: 'A1', milestoneId: 'M1', verifier: 'both', required: true, description: 'Hành vi',
    }],
    live,
    displayNames: new Map(),
  })
  assert.match(text, /Kế hoạch thử/)
  assert.match(text, /Milestones/)
  assert.match(text, /Validation Contract/)
  assert.match(text, /`M1`/)
  assert.match(text, /`A1`/)
  assert.match(text, /src\/a\.js/)
  assert.match(text, /Scrutiny/)
})

test('worker prompt switches guidance by mode and clips oversized descriptions', () => {
  const plan = { objective: 'o'.repeat(10_000) }
  const readonly = buildWorkerPrompt(plan, {
    id: 'T1', subject: 'Đọc', description: 'x'.repeat(20_000), mode: 'readonly', writeScopes: [],
  }, null, null)
  assert.match(readonly, /CHẾ ĐỘ CHỈ ĐỌC/)
  assert.ok(readonly.length <= 120_000)

  const worktree = buildWorkerPrompt(plan, {
    id: 'T2', subject: 'Sửa', description: 'y', mode: 'worktree', writeScopes: ['src/x.js'],
  }, { cwd: '/tmp/wt', branch: 'mission/t2' }, 'retry note')
  assert.match(worktree, /ISOLATED GIT WORKTREE/)
  assert.match(worktree, /retry note/)
})

test('escalation markdown includes attempt accounting and last verdict', () => {
  const text = buildEscalationMarkdown({
    plan: {
      title: 'X',
      objective: 'Y',
      attemptsRun: 3,
      roundsUsed: 2,
      maxValidationRounds: 3,
      lastValidation: { verdict: 'RETRY', validatorName: 'v1', summary: 'bad' },
    },
    summary: 'đề xuất',
  })
  assert.match(text, /3\/3/)
  assert.match(text, /RETRY/)
  assert.match(text, /đề xuất/)
})

test('wire view projects task metadata, milestones, contracts and validation history', () => {
  const plan = {
    id: 'm1',
    objective: 'obj',
    phase: 'executing',
    paused: false,
    approved: true,
    tasks: [{
      id: 'T1',
      subject: 'S',
      status: 'completed',
      mode: 'worktree',
      milestoneId: 'M1',
      assertionIds: ['A1'],
      route: { provider: 'p', model: 'mod', reasoningEffort: 'high', priority: 2 },
      startedAt: 1_000,
      finishedAt: 43_000,
      integrationStatus: 'integrated',
      integratedHead: 'abcdef1234567890',
      gitSummary: { branch: 'b', head: 'abcdef1234567890', commits: ['c1', 'c2'], dirtyFiles: [] },
      usage: { totalTokens: 123 },
    }],
    milestones: [{ id: 'M1', title: 'MS', order: 0, status: 'active' }],
    milestoneValidations: { M1: { status: 'validated', scrutiny: { verdict: 'PASS' }, userTesting: { verdict: 'PASS' } } },
    validationContract: [{ id: 'A1', milestoneId: 'M1', description: 'beh', verifier: 'both', required: true }],
    validationHistory: [{ kind: 'scrutiny', verdict: 'PASS', round: 1, durationMs: 42_000, headSha: 'abcdef1234567890' }],
    scrutinyValidation: { verdict: 'PASS' },
    userTestingValidation: { verdict: 'PASS' },
    jobs: new Set([{ role: 'worker', state: 'running' }]),
  }
  const view = buildMissionWireView(plan, { maxWorkers: 4, maxValidationRounds: 3, keptWorktreesCount: 2, now: () => 43_000 })
  assert.equal(view.tasks[0].durationMs, 42_000)
  assert.equal(view.tasks[0].gitSummary.commits, 2)
  assert.equal(view.tasks[0].usage.totalTokens, 123)
  assert.equal(view.tasks[0].integrationStatus, 'integrated')
  assert.equal(view.tasks[0].integratedHead, 'abcdef1234567890')
  assert.equal(view.milestones[0].status, 'validated')
  assert.equal(view.milestones[0].scrutiny.verdict, 'PASS')
  assert.equal(view.validationContract[0].status, 'pending')
  assert.equal(view.validationHistory[0].durationMs, 42_000)
  assert.equal(view.keptWorktreesCount, 2)
  assert.equal(view.runningWorkers, 1)
  assert.equal(jobCountsOf(plan).runningWorkers, 1)
})

test('wire view never fabricates usage and legacy plans hydrate a default milestone', () => {
  const plan = {
    id: 'm2', objective: 'o', phase: 'planning', paused: false, approved: false,
    tasks: [{ id: 'T1', subject: 'S', status: 'pending', mode: 'readonly', blockedBy: [] }],
    jobs: new Set(),
  }
  ensureLegacyMilestones(plan)
  const view = buildMissionWireView(plan)
  assert.equal(view.tasks[0].usage, null)
  assert.equal(view.tasks[0].durationMs, null)
  assert.equal(view.tasks[0].milestoneId, 'M1')
  assert.equal(milestoneProgress(plan)[0].id, 'M1')
})

test('goal objective formatting strips only the Mission prefix', () => {
  assert.equal(formatGoalObjective({ title: 'T', objective: 'O' }), '[Mission] T')
  assert.equal(stripGoalPrefix('[Mission] Việc thật'), 'Việc thật')
  assert.equal(stripGoalPrefix('[Mission abc] Việc'), 'Việc')
})

test('history entry summarises counts and completed/cleared receipts preserve status', () => {
  const entry = buildMissionHistoryEntry({
    id: 'h1', sessionId: 's1', objective: 'o', phase: 'executing', createdAt: 10,
    tasks: [
      { status: 'completed', integrationStatus: 'conflict' },
      { status: 'failed', integrationStatus: 'out_of_scope' },
      { status: 'pending' },
    ],
    milestones: [{ id: 'M1' }, { id: 'M2' }],
    milestoneValidations: { M1: { status: 'validated' } },
    integration: { branch: 'b', headSha: 'deadbeef' },
    lastValidation: { verdict: 'PASS' },
    attemptsRun: 2,
    roundsUsed: 1,
    finalSummary: 'fs',
  }, { now: () => 99, clearedAt: 100 })
  assert.equal(entry.missionId, 'h1')
  assert.equal(entry.updatedAt, 99)
  assert.equal(entry.clearedAt, 100)
  assert.deepEqual(entry.taskCounts, { total: 3, completed: 1, failed: 1, conflict: 1, outOfScope: 1 })
  assert.deepEqual(entry.milestoneCounts, { total: 2, validated: 1 })
  assert.equal(entry.integrationBranch, 'b')
  assert.equal(entry.lastVerdict, 'PASS')
  assert.equal(entry.finalSummary, 'fs')
})

test('formatDuration renders compact human durations', () => {
  assert.equal(formatDuration(42_000), '42s')
  assert.equal(formatDuration(135_000), '2m 15s')
  assert.equal(formatDuration(3_600_000), '1h 0m')
  assert.equal(formatDuration(undefined), null)
})
