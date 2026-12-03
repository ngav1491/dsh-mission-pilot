// Contract tests against the DSH plan-review UI (installed runtime 0.2.2-rc.5).
//
// The predicates below are copied verbatim from the shipped browser bundles so the
// Mission payload is checked against what the real WebUI does, not against our own
// assumptions:
//   - `planReviewOf`  @deepseek-ai/dsh-client-ui-user-questions/lib/client.js
//   - `submittedPlan` @deepseek-ai/dsh-client-ui-plan/lib/client.js
//
// `submittedPlan` only recognises `exit_plan_mode` calls carrying `args.plan`. That is
// why a `plan-review` intent must not carry `callId` for a plugin-owned plan tool: DSH
// would resolve `callId` through the `submitted-plan` resource and always render
// "This plan was not found".
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildPlanCallMarkdown } from '../tools.js'

const DSH_INSTALL_DIR = process.env.DSH_INSTALL_DIR || '/usr/lib/node_modules/@deepseek-ai/dsh'
const CLIENT_UI_USER_QUESTIONS = join(DSH_INSTALL_DIR, 'node_modules/@deepseek-ai/dsh-client-ui-user-questions/lib/client.js')
const CLIENT_UI_PLAN = join(DSH_INSTALL_DIR, 'node_modules/@deepseek-ai/dsh-client-ui-plan/lib/client.js')

const APPROVE_LABEL = 'Duyệt & Chạy Mission'
const REVISE_LABEL = 'Chỉnh sửa kế hoạch'

/** Mirrors `planReviewOf()` from dsh-client-ui-user-questions. */
function planReviewOf(questions) {
  if (questions.length !== 1) return undefined
  const question = questions[0]
  const intent = question.intent
  if (intent?.kind !== 'plan-review' || question.detail === undefined) return undefined
  if (question.multiSelect === true) return undefined
  const options = question.options ?? []
  if (options.length > 2) return undefined
  const approve = options.find(option => option.label === intent.approve)
  if (approve === undefined) return undefined
  const decline = options.find(option => option.label !== intent.approve)
  return {
    id: question.id,
    question: question.question,
    plan: question.detail,
    ...intent.callId === undefined ? {} : { callId: intent.callId },
    approve,
    ...decline === undefined ? {} : { decline },
  }
}

/** Mirrors `submittedPlan()` from dsh-client-ui-plan. */
function submittedPlan(event) {
  if (event.type !== 'tool/call' && event.type !== 'tool/ptc-dispatch-start' && event.type !== 'tool/ptc-dispatch') {
    return undefined
  }
  const data = event.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  if (data.name !== 'exit_plan_mode') return undefined
  const callId = event.type === 'tool/call' ? data.callId : data.subCallId
  if (typeof callId !== 'string' || callId === '') return undefined
  let args = data.arguments
  if (event.type === 'tool/call') {
    if (typeof args !== 'string') return undefined
    try { args = JSON.parse(args) } catch { return undefined }
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  if (typeof args.plan !== 'string') return undefined
  const title = /^#\s+(\S[^\r\n]*)/.exec(args.plan.trim())?.[1]
  if (title === undefined) return undefined
  return { callId, markdown: args.plan, title }
}

function missionPlanArgs() {
  return {
    title: 'Đánh giá module abcd',
    summary: 'Chia hai gói đọc song song và một gói sửa tài liệu.',
    tasks: [
      { id: 'audit-core', subject: 'Đánh giá lõi', description: 'Đọc luồng xử lý.', mode: 'readonly' },
      { id: 'fix-doc', subject: 'Bổ sung tài liệu', description: 'Ghi chú kết quả.', write_scopes: ['README.md'], blocked_by: ['audit-core'] },
    ],
  }
}

function missionReviewQuestion() {
  return {
    id: 'mission-plan-review',
    header: 'Duyệt kế hoạch Mission',
    question: 'Anh xác nhận duyệt kế hoạch này để bắt đầu điều phối dàn Worker & Validator?',
    detail: buildPlanCallMarkdown(missionPlanArgs()),
    options: [
      { label: APPROVE_LABEL, description: 'Tạo bảng Shared Tasks và chạy dàn Worker.' },
      { label: REVISE_LABEL, description: 'Giữ ở bước lập kế hoạch.' },
    ],
    intent: { kind: 'plan-review', approve: APPROVE_LABEL },
  }
}

test('mission plan-review payload renders as a PlanReviewPanel with the temporary preview path', () => {
  const review = planReviewOf([missionReviewQuestion()])
  assert.ok(review, 'DSH must classify the request as a plan-review card')
  assert.equal(review.id, 'mission-plan-review')
  assert.equal(review.approve.label, APPROVE_LABEL)
  assert.equal(review.decline.label, REVISE_LABEL)
  assert.match(review.plan, /^# Kế hoạch Mission: /)
  // No callId => DSH opens `dsh-resource://plan-review/...` with the markdown it already
  // has, instead of looking up an `exit_plan_mode` submitted plan that never existed.
  assert.equal(review.callId, undefined)

  // And with a callId (the old payload), DSH would take the broken path.
  const legacy = planReviewOf([{ ...missionReviewQuestion(), intent: { kind: 'plan-review', approve: APPROVE_LABEL, callId: 'call_123' } }])
  assert.equal(legacy.callId, 'call_123')
})

test('submitted-plan lookup rejects Mission plan calls, so intent.callId can never resolve', () => {
  const args = missionPlanArgs()
  assert.equal(submittedPlan({
    type: 'tool/call',
    data: { name: 'mission_propose_plan', callId: 'call_123', arguments: JSON.stringify(args) },
  }), undefined)
  // Sanity: the same event shape for `exit_plan_mode` does resolve, which is the only
  // tool the shipped UI treats as a submitted plan.
  assert.deepEqual(submittedPlan({
    type: 'tool/call',
    data: { name: 'exit_plan_mode', callId: 'call_123', arguments: JSON.stringify({ plan: '# Plan\n\nbody' }) },
  }), { callId: 'call_123', markdown: '# Plan\n\nbody', title: 'Plan' })
})

test('installed DSH UI still gates submitted plans on exit_plan_mode', t => {
  let source
  try {
    source = readFileSync(CLIENT_UI_PLAN, 'utf8')
  } catch {
    t.skip(`DSH client bundle not found at ${CLIENT_UI_PLAN}`)
    return
  }
  // Contract sentinel: if DSH ever accepts arbitrary plan calls by callId, revisit the
  // `intent.callId` decision. Tolerant of minifier spacing/quote style on purpose.
  assert.ok(
    /data\.name\s*[!=]==\s*[`'"]exit_plan_mode[`'"]/u.test(source),
    'DSH submittedPlan() must still gate on data.name === exit_plan_mode',
  )
  assert.ok(/plan\/not-found/u.test(source), 'DSH plan resource must still report plan/not-found')
})

test('installed DSH UI still classifies plan-review by intent kind + detail + approve label', t => {
  let source
  try {
    source = readFileSync(CLIENT_UI_USER_QUESTIONS, 'utf8')
  } catch {
    t.skip(`DSH client bundle not found at ${CLIENT_UI_USER_QUESTIONS}`)
    return
  }
  assert.ok(
    /kind\s*[!=]==\s*[`'"]plan-review[`'"]/u.test(source),
    'DSH planReviewOf() must still classify by intent.kind === plan-review',
  )
  assert.ok(/data-plan-review-key/u.test(source), 'DSH PlanReviewPanel must still render')
})
