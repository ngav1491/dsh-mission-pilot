# ADR-0001: Validation budget is tracked per milestone by default

- **Status:** Accepted (0.4.0)
- **Date:** 2026-12-05
- **Supersedes:** the implicit "one allowance for the whole Mission" behavior of 0.3.0

## Context

Before 0.4.0, `maxValidationRounds` (default `3`) was a single counter for the entire Mission
(`plan.attemptsRun` / `plan.roundsUsed`). Two consequences showed up in real runs:

1. A Mission with three or four milestones had to spend the same three rounds across all of
   them. One `ERROR` attempt on `M1` already ate a third of the allowance, and a later
   milestone could be blocked with no rounds left — even though it had never been validated.
2. Writing the milestone model (0.3.0) made this worse rather than better: an integration-head
   advance used to reset `milestoneValidations`, so earlier milestones had to be revalidated on
   every merge (`1 + 2 + 3 = 6` rounds > `3`), which is why the "wipe" was removed. The remaining
   problem was purely accounting.

The user asked to *try* per-milestone accounting before committing to it permanently.

## Decision

Validation budget is tracked in durable **buckets** (`plan.validationBudget.buckets`), keyed by
budget unit:

- `validationBudgetScope: "milestone"` (**default**) — one bucket per milestone id, plus
  `__final__` for the cumulative final validation once every milestone is unlocked.
- `validationBudgetScope: "mission"` — a single `__mission__` bucket; the exact pre-0.4 behavior,
  kept for users who measured their cost against it.
- Attempts and rounds are counted per bucket. `reserveValidationAttempt` is write-ahead
  (persisted before spawn) and `recordValidationBudgetRound` only counts non-`ERROR` verdicts.
- The escalation card grants an **absolute** ceiling (`setValidationBudgetCeiling`, `max + 1`) to
  the blocking bucket and mirrors the same value on `plan.maxValidationRounds`. Because bucket
  ceilings take precedence over the plan value, an unbucketed milestone inherits the raised plan
  ceiling; the grant still cannot compound (a relative `+1` on top of the plan bump produced two
  extra rounds during implementation, which is why the ceiling is absolute).
- Budget state is part of state schema **v4**. A v3 snapshot has no bucket map, so migration seeds
  `__mission__` from the existing counters and sets `scope: "mission"`; an upgrade must never hand
  an in-flight Mission a fresh allowance.
- `plan.attemptsRun` / `plan.roundsUsed` remain global telemetry for the UI, `/mission status`,
  and history receipts. They are no longer the gate.

The blocking bucket is the one that decides whether `mission_complete` escalates:
`currentValidationBudgetTarget(plan)` returns the first milestone without an unlock receipt, or
`__final__` when all milestones are unlocked.

## Alternatives considered

- **Derive counters from `validationHistory`** — rejected: the history is capped (30 entries) and
  pruned, so a long Mission could silently regain allowance.
- **Keep one global allowance and raise the default** — rejected: it just moves the cliff; a
  Mission that uses `M1` heavily still starves `M4`.
- **Per-task budget** — rejected: tasks are not the unit the gate reasons about, and fix tasks
  would need their own accounting rules.

## Follow-up rules discovered during review (0.4.x)

- **Diagnostic runs never mint receipts.** `mission_validate({ allow_unmerged: true })` records
  evidence in `lastValidation`, the side states and `validationHistory`, but must not call
  `recordMilestoneValidation` / `recordCumulativeValidation`. Otherwise a diagnostic PASS opens the
  next milestone and hides the seal gate, silently doubling the effective budget.
- **A refused bucket is remembered.** When a bucket refuses an attempt, `validationBudget.blockedBucket`
  records it; `isValidationBudgetExhausted` treats that block as exhaustion so `mission_complete`
  offers the escalation card instead of throwing "budget not exhausted". The block clears on a
  successful reservation, a ceiling grant, or completion.
- **Grants are absolute and monotonic.** The escalation card sets the bucket ceiling to
  `max(current max, attempts, rounds) + 1`; it never derives `+1` from `plan.maxValidationRounds`
  (which can be higher than the bucket after a previous grant, or lower after a fix task reopens an
  old milestone).
- **Bucket ceilings are only pinned by an explicit grant.** `recordValidationBudgetRound` must not
  copy the resolved ceiling into the bucket, otherwise today's `maxValidationRounds` freezes and a
  later grant is defeated.
- **Persist the bucket with the job.** A validator job carries `budgetKey` / `cumulativeRound` so an
  HMR settlement books the round where the attempt was reserved (a single-milestone cumulative round
  reserves in `__final__` while reporting `milestoneId: M1`).

## Consequences

- Multi-milestone Missions no longer fail for accounting reasons; the worst case is a per-milestone
  escalation, which the user resolves once per stuck milestone.
- Cost can grow on Missions with many milestones (each gets `maxValidationRounds`). `1–12` bounds
  one bucket, `validationBudgetScope: "mission"` is the escape hatch, and `/mission models` prints
  the effective scope so the cost model is visible before approving a plan.
- Every place that decides "is the budget exhausted" must go through
  `isValidationBudgetExhausted(plan)` rather than comparing `attemptsRun` to `maxValidationRounds`.
- The WebUI shows per-milestone `attempts/max` and marks a milestone whose bucket is exhausted, so
  the escalation card is never a surprise.
