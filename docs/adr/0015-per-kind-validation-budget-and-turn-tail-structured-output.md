# ADR-0015: Per-Kind Validation Budget & `conversation.chat.turnTail` Structured Output UI

- **Status:** Accepted (`0.6.1+`)
- **Date:** 2026-12-16
- **Refines / Builds on:** [ADR-0001](0001-validation-budget-scope.md) (Validation Budget Scope), [ADR-0008](0008-dsh-host-contracts-and-critic-hardening.md) (DSH Host Contracts & `outputSchema`), [ADR-0014](0014-worker-settlement-convergence-and-milestone-sizing.md) (Dual-Validation Convergence & Unified Advisory)

## Context

Forensic analysis of production session `session-2710ae22-465f-449b-adaa-459d2431af20` (Mission `9920d546`) uncovered two compounding UX and workflow defects:

1. **Split `validator_kind` double-billing & hidden `user_testing` state (`validation-budget-exhausted`):**
   - When Lead invoked `mission_validate({ validator_kind: "scrutiny" })` on Round 1 (`RETRY`) and Round 2 (`PASS_WITH_NOTES`, 7/7 assertions passing), the shared bucket `validationBudget.buckets.M1` booked 2 rounds while `M1` remained `unlocked: false` because `dual` mode also requires `user_testing`.
   - Meanwhile, `milestoneProgress()` (`contract.js:1090`) read camelCase `record?.userTesting` instead of snake_case `record?.user_testing`, hiding `user_testing` status from both `<mission-state>` and the Mission Board Milestone card; and `enqueueLeadWake` omitted `pendingValidatorKinds` on passing `scrutiny` results.
   - Calling `mission_validate({ validator_kind: "user_testing" })` on Round 3 burned the third and final bucket round (`3/3`) on `user_testing`'s very first pass, exhausting the entire milestone budget before Lead could address `user_testing`'s genuine P0 findings.
   - Additionally, `blockerLedgers` and Round 2+ Delta Audit did not isolate per-kind ledgers (`scrutiny` vs `user_testing`), and `capabilities.js` stripped DSH's `tool:structured_output` system-prompt section because `CORE_KEPT_SECTION_PREFIXES` matched `'structured'` instead of `'tool:structured_output'`.

2. **Plan Advisor & Mission Validator output nested inside `"Completed in ..."`:**
   - Plan Advisor/Critic (`ADVISORY_OUTPUT_SCHEMA` / `PLAN_CRITIC_OUTPUT_SCHEMA`) and Mission Validators (`VALIDATOR_OUTPUT_SCHEMA`) are the only Mission subagents dispatched with host `outputSchema`.
   - DSH Host's `structured_output` runtime calls `exec.concludeTurn()`, ending the turn with zero plain-text assistant blocks (`turnOutline.response === ""`). `@deepseek-ai/dsh-client-ui-chat` therefore sets `latestAnswer = null` and collapses the entire turn (including `structured_output`) inside `"Completed in <duration> ⌄"`.
   - Dropping `outputSchema` would sacrifice DSH Host's in-turn `ToolArgsError` self-correction, inbox-drain gate, fail-closed `captureLocalResult`, and token efficiency. Instead, DSH provides the sanctioned `conversation.chat.turnTail` slot (`kind: 'list'`, `replaceRisk: 'none'`), which `TurnTailNodeView` (`groupTree: 'turn'`) renders outside `"Completed in ..."` even when `closing === null`.

## Decision

1. **Per-Kind Validation Budget (`3 scrutiny` + `3 user_testing` independently under `dual`):**
   - Extend `validationBudget.buckets[key]` additively inside `SCHEMA_VERSION = 4` with `kinds: { scrutiny?: { attempts, rounds, max? }, user_testing?: { attempts, rounds, max? } }` and root `blockedKind: 'scrutiny' | 'user_testing' | null`.
   - Preserve bucket keys (`M1`, `__final__`, `__mission__`) and `MAX_VALIDATION_BUDGET_BUCKETS = 66`. Legacy buckets lacking `.kinds` inherit `{ attempts, rounds, max }` for both kinds (zero free rounds on upgrade); modern buckets reserve attempts in `startKind(kind)` (only at `retryIndex === 0`, after Host Pre-Validation Gate passes) and book rounds per non-`ERROR` kind in `settleKind(kind, outcome)`.
   - When `scrutiny` fails fast, `user_testing` remains at `0/3`. Splitting `scrutiny` and `user_testing` across calls never double-bills. `isValidationBudgetExhausted()` evaluates still-needed kinds (`neededValidationKindsForKey`) plus any refused `blockedBucket`/`blockedKind`. Escalation raises only the exhausted kind's ceiling without bumping `plan.maxValidationRounds` in `dual` mode so sibling kinds and later milestones stay at `defaultMax`.
   - Project additive `validationBudget.activeKinds.{scrutiny, user_testing}` alongside `scrutinyBudget`/`userTestingBudget` on milestones, fixing `record?.user_testing ?? record?.userTesting ?? null`.

2. **Wake, Policy, Per-Kind Delta Audit & `capabilities.js` Retention:**
   - Surface `validationMode`, per-kind counts `S:x/M,UT:y/M`, `user_testing` status, and explicit `pendingDualHint` in `<mission-state>`; include `pendingValidatorKinds` in validator `enqueueLeadWake` notices; update `MISSION_EXECUTION_POLICY` and `validator_kind` descriptions.
   - Isolate `blockerLedgers` per kind (`${baseKey}:${kind}` with fallback to `${baseKey}`), enable Round 2+ Delta Audit for both `scrutiny` and `user_testing`, add explicit read-only `HEAD unchanged` delta guidance and 0-assertion `user_testing` falsification framing, and record `snapshotSha256` additively on side receipts.
   - Keep `'tool:structured_output'` / `'tool:structured-output'` in `capabilities.js` `CORE_KEPT_SECTION_PREFIXES` and `'structured_output'` in validator `extraTools`.

3. **Option A: Keep `outputSchema` & Render via `conversation.chat.turnTail` (`client-src/65-structured-output-tail.js`):**
   - Add `'@deepseek-ai/dsh-client-ui-chat'` to `package.json` `dsh.client.inject` (keeping `@deepseek-ai/dsh-client-ui-primitives` prohibited per Rule R7 and `mod.inject` unchanged).
   - Register `MissionStructuredOutputTail` in `conversation.chat.turnTail` (`id: 'mission-structured-output'`, `order: 20`). It subscribes via `useChat(s => s?.nodes).turnDataSource(turnNo, 'tool-call')` (with snapshot fallback), enforces strict two-factor scoping (both Mission Pilot subagent label `Mission · validator|planning_critic|planning_advisor|...` AND matching Validator/Advisor/Critic schema shape), and renders formatted Verdict/Summary/Assertions/Findings/Recommendations cards with Copy + collapsible Raw JSON outside the `"Completed in ..."` fold without touching DSH Host core files.

## Consequences

- **Positive:** Dual-mode milestones reliably preserve independent `maxValidationRounds` attempts for both Scrutiny and User Testing without double-billing or false exhaustion; Lead always sees `user_testing` status and pending dual steps; Plan Advisor and Validator reports become immediately readable below `"Completed in ..."` while keeping 100% of host `outputSchema` enforcement.
- **Trade-offs:** `TurnTailNodeView`'s host `MessageIconActions` and `turnOutline` text preview remain suppressed by DSH core when `closing === null` (mitigated by the card's own Copy button and formatted summary). State schema `v4` remains strictly backward-compatible and additive.
