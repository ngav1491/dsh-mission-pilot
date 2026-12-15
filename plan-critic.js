// Backward-compatible Plan Critic adapter shim (v0.6.1 · ADR-0014).
//
// Unified Advisory Stage 1 now lives in `./plan-advisor.js`. This shim
// preserves all legacy `plan-critic.js` exports and exact signatures for
// transitional callers and existing tests (`test/plan-critic.test.js`,
// `test/phase2-planning-workflow.test.js`, etc.) by delegating cleanly to
// `plan-advisor.js`.
import {
  ADVISOR_ALLOWLIST,
  ADVISOR_TIMEOUT_MS,
  ADVISORY_VERDICTS,
  buildPlanAdvisorPrompt,
  parsePlanAdvisorOutput,
  runPlanAdvisor,
} from './plan-advisor.js'

export const PLAN_CRITIC_TIMEOUT_MS = ADVISOR_TIMEOUT_MS
export const PLAN_CRITIC_VERDICTS = ADVISORY_VERDICTS
export const PLAN_CRITIC_ALLOWLIST = ADVISOR_ALLOWLIST

export const PLAN_CRITIC_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE'] },
    summary: { type: 'string' },
    verified_paths: { type: 'array', items: { type: 'string' } },
    critical_findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          area: { type: 'string' },
          message: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['area', 'message', 'evidence'],
        additionalProperties: false,
      },
    },
    warnings: { type: 'array', items: { type: 'string' } },
    open_questions: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'summary', 'verified_paths', 'critical_findings', 'warnings', 'open_questions'],
  additionalProperties: false,
})

/**
 * Legacy projection of `parsePlanAdvisorOutput(raw)` preserving the exact
 * 6-field shape (`verdict`, `summary`, `verifiedPaths`, `criticalFindings`,
 * `warnings`, `openQuestions`).
 */
export function parsePlanCriticOutput(raw) {
  const parsed = parsePlanAdvisorOutput(raw)
  if (!parsed) return null
  return {
    verdict: parsed.verdict,
    summary: parsed.summary,
    verifiedPaths: parsed.verifiedPaths,
    criticalFindings: parsed.criticalFindings.map(item => ({
      area: item.area,
      message: item.message,
      ...(item.evidence !== undefined ? { evidence: item.evidence } : {}),
    })),
    warnings: parsed.warnings,
    openQuestions: parsed.openQuestions,
  }
}

/**
 * Legacy Plan Critic prompt builder delegating to `buildPlanAdvisorPrompt`.
 */
export function buildPlanCriticPrompt(candidatePlan = {}, opts = {}) {
  return buildPlanAdvisorPrompt(candidatePlan, {
    schemaMode: 'critic',
    ...opts,
  })
}

/**
 * Legacy Plan Critic runner delegating cleanly to `runPlanAdvisor` while
 * preserving `PLAN_CRITIC_OUTPUT_SCHEMA` and legacy labels/profiles.
 */
export async function runPlanCritic(svc, agent, candidatePlan = {}, signal = undefined, opts = {}) {
  return runPlanAdvisor(svc, agent, candidatePlan, signal, {
    role: 'planning_critic',
    roleLabel: 'Plan Critic',
    guardLabel: 'Plan critic subagent',
    subagentSlug: 'plan-critic',
    schemaMode: 'critic',
    outputSchema: PLAN_CRITIC_OUTPUT_SCHEMA,
    ...opts,
  })
}
