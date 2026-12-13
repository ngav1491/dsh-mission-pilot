# ADR-0010: Durable Planning State Machine, Post-Card Advisory Critic & Single-Pass Validation

- **Status:** Accepted (v0.6.0 Phase 2)
- **Date:** 2026-12-13
- **Builds on:** [ADR-0005](0005-leader-interviewer-and-plan-critic.md) (Leader Interviewer & Plan Critic), [ADR-0008](0008-dsh-host-contracts-and-critic-hardening.md) (DSH Host Contracts & Critic Hardening), [ADR-0009](0009-host-adapter-and-activation-budget.md) (Host-Adapter Seam)
- **Supersedes (partially):** ADR-0005/0008's pre-card blocking Critic placement (the Critic still exists with the same threshold, schema, and fail-open semantics; only *when* it runs and *who waits* change)

## Context

Phase 0/1 hardened the host seam but left planning UX unchanged: the Adversarial Plan Critic ran **before** the Review Card and blocked it, validation failed one error at a time (blind LLM retry loops), and a dismissed/timed-out card or a Lead turn ending mid-planning left no durable trace — the in-memory candidate simply vanished. The approved v0.6.0 Option-B restructuring (Proposal Phase 2) redesigns the planning workflow only: extract `plan-critic.js`, make the Critic post-card by default, persist planning state, and validate in one pass. `controller.js` decomposition is explicitly Phase 3 and out of scope here.

## Decision

### 1. `plan-critic.js` extraction; `curator.js` returns to a lean research-only module

All Critic logic (output schema/verdicts/allowlist, prompt builder, parser, transient classifiers, bounded await, `runPlanCritic`, unified budget timer/cancel) moves from `curator.js` (77,939 bytes) to the new Mission-side module `plan-critic.js` (~44 KB). `curator.js` (~39 KB, was 77.9 KB) now owns research only, imports **zero** orchestration modules and never imports `plan-critic.js` or `host-adapter.js` (Option-B seam, Rule R11 — verified by static import scan in `test/phase2-planning-workflow.test.js`). Generic budget helpers (`awaitCriticWithBudget`, `cancellableCriticSleep`, `isTransientCriticError`) are deliberately duplicated in both modules: research in `curator.js` may not import the critic module. `plan-critic.js` reuses `disposeChildBounded` from `host-adapter.js` (Mission-side import, allowed). Package surface gains `./plan-critic` export + `plan-critic.js` in `files`.

Both research and critic now run under **one unified total deadline** (`deadlineAt` computed once; timeout + transient retries + route failover all draw from the same clock — a retry never gets a fresh full timeout). The `mission:wrapup-notice` is honestly framed as a passive, step-boundary hint refreshed via system-prompt context — never a steer, never an inbox push. Real enforcement is the pre-execution read-budget guard (12 soft / 18 hard, `guard.js`) plus the unified deadline. Zero-`steer()` for the structured-output critic child remains centralized in `host-adapter.js` (ADR-0009 invariant 4).

### 2. Durable planning state machine (additive, `SCHEMA_VERSION` stays 4)

| Field | Meaning |
|---|---|
| `plan.planningState` | `drafting \| validating \| card_open \| resumable \| stalled` while planning; `null` otherwise (invalid/absent coerces to `drafting` in planning) |
| `plan.planningBlockedReason` | Short machine reason (`contract_validation_failed`, `card_timeout`, `card_dismissed`, `critic_cancelled`, `lead_turn_ended_without_propose`, …) |
| `plan.planningDiagnostics` | `{ gate, detail, updatedAt, elapsedMs, lastCriticVerdict }` — bounded, surfaced on the wire view |
| `plan.pendingReview` | `{ candidatePlanHash, proposal:{title,summary,basePlanHash}, createdAt, updatedAt, status, advisoryCritic? }` — created **before** the card opens, survives timeout/dismiss/HMR |

Three flags are now strictly separated: `inFlightCritic` (a critic run is active; carries the cancel handle via the controller's advisory registry), `inFlightReview` (true only while the human card is actually open), and `pendingReview` (the persistent candidate). Re-proposing the identical candidate hash re-opens the resumable record instantly and reuses any completed non-ERROR advisory verdict — no duplicate critic spend. The planning budget is visible in `planningStats` (`planningStartedAt`, `planningStartedAtMs`, `planningBudgetMs`, `researchElapsedMs`, `criticElapsedMs`) and round-trips through `state.js` serialize/hydrate plus `projection.js` (`planningState`, `planningBlockedReason`, `planningDiagnostics`, `pendingReview`, `inFlightCritic`).

**Stalled detection:** when the Lead turn ends (`agent/status` idle/completed/stopped, wired in `index.js`) while planning, with planning work done and no card/review/critic in flight, the plan transitions to `stalled` with reason `lead_turn_ended_without_propose` and turn-end diagnostics. Any subsequent planning activity (`noteLeadPlanningActivity`, research recording, re-propose) resets `stalled → drafting`. Planning can no longer silently stall.

### 3. Single-pass multi-error validation + `dry_run`

`contract.js: validatePlanContractAll(rawPlan, opts)` collects **all** field / cross-milestone / `tool_groups` / `capabilities.reason` / `write_scopes` / scale-cap errors in one pass and never throws for plan-shape errors; on success it returns the canonical `normalizePlanContract` output (OBJ-AUTO-01 synthesis preserved). `mission_propose_plan` uses it exclusively: a normal propose now returns every error at once, and `dry_run: true` returns `{ status: "valid"|"invalid", valid, errors, warnings, candidatePlanHash }` with **zero LLM spend and zero card** (quality-gate failures also surface as structured `invalid`). `VALIDATOR_OUTPUT_SCHEMA` remains backward-compatible.

### 4. `planCriticMode`: `advisory` (default) | `on_demand` | `off` | `blocking`

New setting (49th `Config` field; 23rd workspace-overridable key; EN/VI client parity). Deep threshold unchanged for every mode: `deepPlanning && (worktree>=1 || tasks>=3)`.

- **`advisory` (default):** validate → create `pendingReview` → open the Review Card **immediately** → fire the Critic in the background, never awaited. The verdict attaches to `pendingReview.advisoryCritic`, `planningStats.lastCritic`, and `research.md` when it settles. Approve, re-propose-different, `/mission critic cancel`, or dispose abort it via the centralized `cancelInFlightCritic(agent, reason)`.
- **`on_demand`:** never automatic; `/mission critic` runs it against the current `pendingReview` (settled non-ERROR verdicts are reused, not re-spent).
- **`off`:** never runs; the critic route is not even resolved (`validateLiveConfig` skips it).
- **`blocking`:** legacy pre-card behavior, unified budget, `effectiveBlockingCriticRounds` over `maxPlanCriticRounds` (defaults to 1 in blocking mode; advisory/on_demand/off ignore the rounds setting entirely).

### 5. Light-auto / full-deep research defaults

Auto planning is now explicitly light: Lead reads directly, calls `mission_planning_research` only for unclear points, and a 0-research plan is never blocked. Deep planning keeps the full contract (1–3 research agents, interview or `locked_spec`, design options/risks/assertions) with the visible total planning budget in `planningStats`.

## Invariants

1. `curator.js` imports no orchestration module, no `plan-critic.js`, no `host-adapter.js`; `plan-critic.js` is Mission-side and may import `host-adapter.js`.
2. `inFlightCritic`, `inFlightReview`, and `pendingReview` never substitute for each other; only `pendingReview` is durable across card timeout/dismiss/HMR.
3. Advisory critic runs are never awaited by the card path and are always cancellable (`cancelInFlightCritic`); approval aborts any in-flight run so no stale verdict can attach.
4. Research and critic budgets are each a single total deadline shared by timeout, retries, and failover.
5. `mission:wrapup-notice` is a passive hint only; enforcement lives in the pre-execution read-budget guard + unified deadline. Zero `steer()` to structured children (ADR-0009).
6. `SCHEMA_VERSION` stays 4; all new state is additive and tolerant on hydrate/projection parse (invalid values coerce/drop, never throw).
7. `dry_run` has zero side effects: no card, no critic, no `pendingReview` mutation beyond diagnostics gating.
8. Same-hash re-propose reuses a completed non-ERROR verdict; ERROR verdicts are never cached as reusable.

## Consequences

- The Review Card opens as fast as validation allows; deep-plan quality feedback still arrives (background critic + `research.md` + Board) without blocking the human.
- Lead fixes all contract errors in one round-trip instead of discovering them one LLM retry at a time; `dry_run` makes pre-flight checks free.
- Dismissed/timed-out reviews and ended Lead turns become resumable, diagnosable planning states instead of silent dead ends.
- `controller.js` remains the wiring point for the advisory registry and stalled detection until Phase 3 decomposition; the extraction seam is test-enforced (`test/phase2-planning-workflow.test.js`, 15 tests) alongside the full 100% suite gate.
