# Glossary

Domain vocabulary for `@local/dsh-mission-pilot`. Use these exact terms in issues, tests, ADRs, and code comments. Each entry says what the term means *in this repo*, not in DSH generally.

## Mission lifecycle

- **Mission** — one orchestrated objective started by `/mission <objective>` in a root DSH session. Identified by `plan.id` (an 8-character token) and persisted per session.
- **Phase** — `planning` → `executing` ↔ `validating` → `completed`. `paused` is an orthogonal flag, not a phase.
- **Plan approval** — the immutable binding recorded when the user approves the plan-review card: `planHash` (SHA-256 over objective + milestones + validation contract + tasks), `approvedAt`, monotonic `planVersion`. Approval authorizes *that* plan only; editing the Mission objective revokes it (`pendingReapproval`).
- **Seal** — `mission_complete` closing the Mission: cleanup of temporary worktrees, Goal completion, and the final verified report.

## Execution

- **Task** — one unit of delegated work (`mode: "readonly"` or `mode: "worktree"`), with `write_scopes`, `blocked_by`, and optional `milestone_id` / `assertion_ids`.
- **Milestone** — an ordered group of tasks (`M1`, `M2`, …) that gates dispatch: milestone *k+1* does not become dispatchable until milestone *k* is `validated`. Milestones form a one-way DAG.
- **Worker** — a subagent that executes exactly one task.
- **Worker Pool** — the prioritized list of Worker model tiers (`weighted` or `priority` allocation, `weight 0` pauses a tier, a rejected tier is marked `degraded` and fails over).
- **Worktree task** — a task executed in an isolated linked Git worktree outside the Lead checkout.
- **Integration branch** — `mission/<slug>/integration`, the mission-owned ref that merges completed Worker branches serially in `blocked_by` order. The Lead checkout is never merged into, reset, or checked out.
- **`write_scopes` enforcement** — plan-time rejection of overlapping concurrent scopes plus post-Worker diff verification; a violation is `out_of_scope` and is held out of integration.
- **Kept worktree** — a worktree preserved because it still holds unmerged or unknown-ignored changes.

## Validation

- **Validator gate** — the independent review of a milestone before it counts as done.
- **Scrutiny** — the read-only validator kind that audits code, diff, scope, and contract coverage.
- **User Testing** — the black-box validator kind that verifies behavior inside the isolated integration worktree; the Host re-checks `git status --porcelain` afterwards and fails the round closed if tracked files were mutated.
- **Assertion** — one verifiable claim in the validation contract (`id`, `description`, `milestone_id`, `verifier`, `required`). Validators must return `assertion_results` evidence; missing/duplicate/unknown IDs or empty evidence fail closed.
- **Verdict** — `PASS`, `PASS_WITH_NOTES`, or `RETRY` for a round; `ERROR` when the validator crashed or timed out.
- **Attempt** — one `mission_validate` call. Reserved and persisted *before* spawn, so a crash cannot refund it. A dual round still consumes one attempt.
- **Round** — one completed verdict (anything except `ERROR`). `ERROR`/timeout consumes an attempt but not a round.
- **Validation budget** — the allowance of attempts for a budget unit (see ADR-0001). Tracked per bucket in `plan.validationBudget`.
- **Budget unit / bucket** — what an allowance belongs to: one milestone (`M1`), the cumulative final validation (`__final__`), or the whole Mission (`__mission__`).
- **Escalation** — the interactive card shown by `mission_complete` when the blocking bucket is exhausted: seal with warning, grant one extra round (an absolute ceiling), or pause.
- **Cumulative final acceptance** — every required assertion across all milestones must pass on the latest integrated HEAD and current `planHash`; earlier milestone receipts are historical, never waivers.
- **Diagnostic validation** — a run with `allow_unmerged: true`; recorded, but it can never authorize an ordinary seal.

## Model routing

- **Route** — an exact `provider/model[@effort]` triple.
- **Role route** — the configured route for `lead`, `worker`, `validator`, `scrutinyValidator`, or `userTestingValidator`.
- **Session model allowlist** — the per-session `subagent/model-selection-policy`: the exact child routes the *model* may select explicitly through the `subagent` tool. Absent allowlist means "parent route only".
- **`enforceSessionModelPolicy`** — the opt-in switch that makes Mission treat that allowlist as authoritative for its own Host-selected routes. Default `false`, because DSH does not enforce it on the `startActivation` path.
- **Policy advisory** — a `policyWarnings[]` entry with `advisory: true`: the route is outside the allowlist but still used.

## Persistence

- **State schema (v4)** — the per-session snapshot format: `$DSH_HOME/storages/mission-pilot/sessions/<key>.json`, atomic `0o600`, including `validationBudget`.
- **Mission directory** — `sessions/<key>/mission/` with `plan.md`, `validation-contract.md`, `tasks.json`, `knowledge.md`, and `reports/` (candidate snapshots, `worker-<taskId>-a<attempt>.md`, `validator-r<round>-a<attempt>.md`).
- **History index** — `missions-index.json`, the bounded (100) receipt list behind `/mission history` and `/mission resume <id>`.
- **Artifact route** — the read-only `POST /api/mission-pilot/artifact` endpoint; accepts only fixed artifact names plus `worker-*` / `candidate-*` / `validator-*` `.md` reports.
