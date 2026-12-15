# ADR-0014: Worker Settlement Durability, Dual-Validation Convergence, Unified Advisory, Milestone Sizing & Advanced Wrap-Up Controls

- **Status**: Proposed (0.6.x)
- **Date**: 2026-12-15
- **Builds on / Refines**: [ADR-0001](0001-validation-budget-scope.md) (Validation Budget Scope), [ADR-0006](0006-warm-worker-retry-and-early-escalation.md) (Warm Worker Retry & Early Escalation), [ADR-0007](0007-adversarial-verifier-and-stall-watchdog.md) (Adversarial Verifier & Stall Watchdog), [ADR-0008](0008-dsh-host-contracts-and-critic-hardening.md) (DSH Host Contracts & Critic Hardening), [ADR-0009](0009-host-adapter-and-activation-budget.md) (Host Adapter & Activation Budget), [ADR-0011](0011-controller-decomposition-and-svc-ports.md) (Controller Decomposition & Svc Ports), [ADR-0012](0012-strict-final-plan-critic-scope-freeze-and-todo.md) (Strict Final Plan Critic & Scope Freeze), [ADR-0013](0013-async-planning-subagents-and-split-critic-propose.md) (Async Planning Subagents)
- **Supersedes (partially)**: Plan Critic naming and post-card `advisory` timing from ADR-0005 / ADR-0010 / ADR-0012 / ADR-0013 (replaced by the unified Pre-Card `Advisory` role below)

## Context

Forensic analysis of production Mission session `session-5ed7bb1f-f23d-4fcb-9a98-7dcc3f289099` (Mission `eac7cf30` on `/data/opt/dsh-search`, ~9h 44m, 31 tasks, 40 worker runs, 4 Scrutiny rounds) exposed seven interacting failure modes in `0.6.0` that prevented Milestone `M1` from converging and left Milestone `M2` unrun:

1. **Silent loss of `mission_worker_escalate` (4/4 swallowed) & empty `completed` classification**:
   - `tools.js` (`mission_worker_escalate`) stores the structured payload in RAM (`pendingChildEscalations` in `session-lifecycle.js`) and calls `exec.concludeTurn()`.
   - When the child turn ends, the host emits `agent/disposed`, which triggers `controller.onAgentDisposed` → `disposeChildIsolation(childId)` (`session-lifecycle.js`) and executes `pendingChildEscalations.delete(childId)` **before** the async `activeActivation.result.then(...)` settlement microtask in `worker-runner.js` inspects `hasChildEscalation(activeJob.childId)`. `recentChildErrorsByChildId` is cleared in the exact same premature hook.
   - As a result, all 4 worker escalations settled as `completed` with `reportName: null` and empty output, causing Lead to re-dispatch blindly (`0` commits) or merge incomplete work without seeing `needs_scope`.
2. **False `OUT_OF_SCOPE` after warm-retry worktrees merge `integration`**:
   - When a worker worktree merges `integration` (e.g., after an HMR interruption and warm retry), `checkTaskScopeDiff` (`integration.js`, called by `worker-runner.js` and `controller.js`) runs `git diff baseSha..headSha` against the original `baseHead` captured at worktree creation. Every file modified by sibling tasks already integrated onto `integration` appears in `baseSha..headSha` and is flagged `OUT_OF_SCOPE`.
   - Worker worktrees also lack host-managed read-only `node_modules` reuse (unlike `User Testing`), forcing repeated `pnpm install` runs or late `ERR_MODULE_NOT_FOUND` failures.
3. **Worker 1200s timeouts & insufficient soft wrap-up window**:
   - All 5 worker timeouts hit the 1200s hard cap while `armJobDeadline` (`controller.js`) computed `softAtMs = Math.max(Math.floor(timeoutMs * 0.8), timeoutMs - 120_000)`. `Math.max` pushed the wrap-up warning down to **T - 120s** (instead of 20% = 240s). Because full assertion suites took ~75–90s, workers that had already committed clean fixes were aborted mid-verification or seconds before writing their final report, triggering full warm retries.
   - The `120_000` ms lead window is currently hardcoded rather than exposed as an Advanced configuration setting.
4. **Architectural deadlock on runtime assertions (`REG-001` with `verifier: "both"`)**:
   - `REG-001` requires running `pnpm install`, the assertion suite, and `npm pack --dry-run`, yet was assigned `verifier: "both"`.
   - Read-only `Scrutiny` runs first with `allowShell: false`, refuses to rubber-stamp Lead summary claims, and marks `REG-001` as `blocked`.
   - Fail-closed assertion evaluation (`validation.js`) converts any required `blocked` assertion into `verdict: "RETRY"`, and fail-fast dual-validation skips `User Testing` (`"Bỏ qua User Testing vì Scrutiny trả RETRY"`) — even though `User Testing` is the only validator with `allowShell: true` capable of executing `REG-001`.
5. **Scrutiny "moving goalposts" across consecutive rounds**:
   - Unlike `plan-critic.js` (which enforces a 12/18 read budget and receives `Previous Critic Review`), `validation.js` / `plan-review.js` gives `Scrutiny` no read cap (227–298 read/grep/git calls per round), passes no prior-round blocker ledger, and defines `PASS_WITH_NOTES` too narrowly (`"chỉnh sửa diễn đạt rất nhỏ"`). Each round therefore uncovered deeper micro-edge-cases outside the original `validationContract` without closing the milestone.
6. **Workflow caps, coarse locking & split-brain divergence**:
   - `appendFixTasks` (`contract.js`) enforces `totalCap` (32) across the entire `plan.tasks` array including `superseded` tasks (`t4a`, `t4c`), hitting `31 + 3 > 32`.
   - `mission_add_fix_tasks` (`controller.js`) rejects any addition while `jobs.size > 0`, stalling independent fix tasks behind unrelated running workers.
   - In `executing`, `guard.js` allowed Lead to mutate tracked repo files and run `git merge` directly on `master`, creating split-brain divergence between `master` and `mission/.../integration` after `mission_complete` returned `invalid_answer` and Goal-bar `resume` reactivated the loop.
7. **Mega-milestone imbalance**:
   - `M1` absorbed 11/13 initial tasks (swelling to 29/31 after fixes) and 9/13 assertions, mixing core contracts/migrations with ~4,700 lines of bulk mechanical translation, docs, and 148 assertion scripts. One minor docs/edge blocker froze the entire milestone and multiplied re-audit blast radius.
8. **Obsolete post-card `advisory` mode & narrow `Plan Critic` role**:
   - Following ADR-0012 (`blocking` default) and ADR-0013 (async pre-card critic execution), the post-card `advisory` mode became contradictory: a fast user approval aborted the background Critic before completion, whereas waiting for it turned `advisory` into manual `blocking` while failing to feed `criticalFindings` back to Lead or render actionable details on `PlanReviewPanel`.
   - Meanwhile, `Plan Critic` only audited narrow factual correctness (`file:line`, `write_scopes`, `verify_hint`) without fulfilling true Advisory responsibilities: identifying missing plan components (`gaps_to_add`), strategic risks across tech/ops/security/compliance/delivery, architectural trade-offs (`adjustments_and_tradeoffs`), blind-spot challenge questions, or connecting industry standards, tools, skills, and Agency personas.
   - Running an independent Advisor alongside `Plan Critic` would duplicate read calls, tokens, and subagent pool slots. Retiring `Plan Critic` as a separate role and unifying both responsibilities into a single **`Advisory`** engine eliminates overlap while preserving 100% of factual plan-audit rigor.

## Decision

All changes below must strictly preserve DSH host core, WebUI, and Agent Teamwork compatibility invariants (see **Host Compatibility & Invariants**).

### 1. Worker Settlement Durability, Worktree Lineage & Advanced Wrap-Up Configuration
- **Split runtime disposal from settlement state (`session-lifecycle.js`, `controller.js`, `worker-runner.js`)**:
  - Split `disposeChildIsolation(childId)` into:
    - `disposeChildRuntime(childId)` (called by `onAgentDisposed` and retry cleanup): tears down isolation disposers, `pendingChildIsolations`, `childWrapUpNotices`, and `liveChildAgentsById` **without** deleting `pendingChildEscalations` or `recentChildErrorsByChildId`.
    - `clearChildSettlementState(childId)` (called only after settlement consumption inside `finish()` and `forget()`): clears `pendingChildEscalations` and `recentChildErrorsByChildId`.
  - In `recordChildEscalation`, store `activeJob.pendingEscalation = escalation` directly on the live job record (keyed by `runId`) in addition to the map fallback, and have `worker-runner.js` check `activeJob.pendingEscalation ?? svc.consumeChildEscalation?.(activeJob.childId)` before normal completion classification.
- **Reject empty `noChanges` worktree completions (`worker-runner.js`, `tools.js`)**:
  - When `task.mode === 'worktree'` settles with `commits.length === 0 && dirtyFiles.length === 0` (`noChanges`) and empty assistant summary text (`sum.text.trim() === ''`), never mark `task.status = 'completed'` or prompt Lead to call `mission_integrate`; classify as `failed` (`empty_no_changes`).
  - Add required `attempted_evidence` guidance/field to `mission_worker_escalate` and forbid escalating standard LLM writing/translation work as `needs_capability`.
- **3-dot `merge-base` scope attribution & worktree `node_modules` reuse (`integration.js`, `worktree.js`, `worker-runner.js`, `controller.js`)**:
  - Compute `checkTaskScopeDiff` against `effectiveBase = git merge-base <integrationHead> <taskHead>` (`integrationHead...taskHead` semantics; fallback to `wtInfo.baseHead` only when `integrationHead` is absent; for multi-base criss-cross merges, inspect `git rev-list --no-merges <integrationHead>..<taskHead>`). Files already changed on `integration` are excluded while unauthorized sibling or conflict-resolution edits outside `write_scopes` are still caught.
  - Support host-managed clean integration sync (`sync_integration` / clean reuse) before warm retries so workers need not manually stash/merge `integration`.
  - Reuse `ensureIntegrationNodeModules` safely for worker worktrees when lockfile hashes match `repoRoot` (keeping `node_modules` ignored by worktree cleanliness checks).
- **Advanced Configuration for Worker Soft Wrap-Up (`models.js`, `client-src/30-config-form.js`, `client-src/00-runtime-and-i18n.js`, `controller.js`, `workspace-config.js`)**:
  - Do **not** hardcode the `T - 240s` wrap-up lead window. Expose **`workerSoftWrapUpLeadMs`** in the **Advanced** configuration group (alongside `workerTimeoutMs`, `validatorTimeoutMs`, and `disposeGraceMs`) with schema validation, workspace override support, and 100% EN/VI label/hint parity in `DICT_EN`/`DICT_VI`.
  - Default **`workerSoftWrapUpLeadMs = 240_000`** (`T - 240s`, valid range e.g. `0` to disable or `30_000..600_000` ms).
  - Compute `softAtMs = Math.min(Math.floor(timeoutMs * 0.8), Math.max(0, timeoutMs - workerSoftWrapUpLeadMs))` when `timeoutMs >= 300_000` and `workerSoftWrapUpLeadMs > 0` (clamped so `softAtMs > 0 && softAtMs < timeoutMs`).
  - **Zero-Steer Invariant**: Apply soft-wrap-up `steer()` strictly to free-form Workers (never to subagents carrying `outputSchema`).
- **Clean-commit timeout auto-salvage (`controller.js`, `worker-runner.js`) — zero enum break**:
  - Keep `task.status = 'failed'` (so Shared Tasks Board receives `'pending'` via `syncTeamTaskOnFinish(agent, task, false)` without introducing unsupported task statuses).
  - Attach additive internal metadata `task.salvageable = { clean: true, commits, headSha }` when a worker hits hard timeout with a clean worktree (`dirtyFiles.length === 0`), `>= 1` commit, and valid `write_scopes` diff, enabling Lead to run targeted verification / `mission_integrate` without re-running the entire worker.

### 2. Host Pre-Validation Gate & Non-Deadlocking Dual Verification
- **Host Pre-Validation Gate (`validation.js`, `platform.js`, `tools.js`, `artifacts.js`)**:
  - Allow plans/validation calls to declare deterministic `gate_commands` (bounded list of verification commands such as full assertion suites or `npm pack --dry-run`).
  - Before dispatching `Scrutiny`, Host executes `gate_commands` inside `integrationWorktree` (with `ensureIntegrationNodeModules` active) and writes an immutable SHA-pinned transcript artifact under `$DSH_HOME/storages/mission-pilot/.../reports/host-gate-<headSha>-<runId>.log` (command, `headSha`, `exitCode`, duration, bounded stdout/stderr).
  - Consumes **0** subagent activation slots. On non-zero exit, `mission_validate` fails fast and wakes/returns to Lead with the transcript path without burning validator rounds or tokens. On pass, `buildValidatorPrompt` attaches the host-verified transcript to `Scrutiny` so runtime-command assertions are backed by Host ground truth rather than Lead claims.
- **Sequential `Scrutiny → User Testing` preserved (`validation.js`)**:
  - Retain sequential `Scrutiny → User Testing` execution on the shared `integrationWorktree` (never run both simultaneously against the same worktree) so file reads, shell commands, and `inspectUserTestingMutations` / `restoreUserTestingWorktree` never contend and activation pool usage remains minimal.
- **Non-deadlocking `both` handoff (`validation.js`, `contract.js`) — zero enum break**:
  - Keep `assertion.status ∈ { "pass", "fail", "blocked" }`.
  - When `kind === 'scrutiny'`, `user_testing` is scheduled in `roundState.kinds`, and a `verifier === 'both'` assertion is marked `blocked` solely due to lacking shell execution (with no code-level `fail` or `P0`/`P1` blockers), do not convert that `blocked` assertion into `RETRY` at the Scrutiny step; advance to `user_testing` and allow `user_testing = pass` to resolve it cleanly during `combineKindAssertionResults`.

### 3. Scrutiny Convergence State Machine & Zero-Inbox Read Budget
- **Additive Severity Findings (`validation.js`, `plan-review.js`, `index.js`) — zero WebUI break**:
  - Keep `lastValidation.blockers: string[]` and `notes: string[]` unchanged in projection payloads and `client.js`.
  - Add optional additive `findings?: Array<{ id, assertion_id, severity: 'P0_CONTRACT' | 'P1_REGRESSION' | 'P2_EDGE_NOTE', file_line, message }>` to `VALIDATOR_OUTPUT_SCHEMA`.
  - Server normalizes outputs before building summaries/projections: `P0_CONTRACT` (direct contract violation, missing deliverable, security defect, failing test) and `P1_REGRESSION` (crash, data loss, broken existing flow) map into `blockers[]`; `P2_EDGE_NOTE` (out-of-contract micro-edge-cases, minor polish) automatically routes into `notes[]` without blocking `PASS_WITH_NOTES`.
  - Update `PASS_WITH_NOTES` guidance in `plan-review.js` so meeting all core `validationContract` criteria with zero `P0`/`P1` defects yields `PASS_WITH_NOTES` rather than forcing `RETRY` over `P2` edge notes.
- **Round 1 Full Audit → Round 2+ Delta & Blocker-Closure Mode (`plan-review.js`, `validation.js`)**:
  - Persist a stable Blocker Ledger per round (`R<n>-B<k>`). On Round 2+, pass the prior Blocker Ledger, prior `headSha`, and `prevHeadSha..currentHeadSha` diff context into `buildValidatorPrompt`.
  - Scope Round 2+ Scrutiny to (a) verifying closure of prior blockers, (b) re-checking previously passed assertions only when touched by the new diff (impact-based invalidation), and (c) checking for `P0`/`P1` regressions introduced by the fix diff. Disallow raising unrelated `P2` blockers on untouched code; surface a `scope_drift_warning` when all prior blockers close yet new unrelated blockers appear.
- **Zero-Inbox Read Budget for `validator_scrutiny` (`controller.js`, `guard.js`, `validation.js`)**:
  - Extend ADR-0008's `systemPrompt.context({ name: 'mission:wrapup-notice', order: 660, required: true })` zero-steer channel and `guard.js` read-call accounting to `validator_scrutiny` (scaled by changed files, e.g. soft wrap-up notice around 50 reads and hard read cap around 80–90 reads while keeping `structured_output`, `todo_write`, and `working_directory` unblocked; **never call `steer()`** on `validator_scrutiny`). Restrict deep reads into `node_modules/` except packages/paths explicitly referenced in the approved plan.

### 4. Budget Separation, Task Cap, Disjoint Fix-Task Lock & Split-Brain Prevention
- **Infra retries vs. Verdict rounds (`validation.js`, `contract.js`)**:
  - Separate bounded transient infrastructure retries (429/5xx/TRANSPORT/timeout) from verdict rounds so transient failures do not exhaust the milestone's `maxValidationRounds` verdict budget; allow targeted re-verification on small fix diffs.
- **Task cap excluding `superseded` (`contract.js`, `controller.js`) — zero team-graph break**:
  - Exclude tasks with `supersededBy` (or `integrationStatus === 'superseded'`) from `maxTotalTasks` enforcement in `contract.js`, and add a per-milestone active fix-task allowance alongside the plan cap.
  - **Never** set `superseded` tasks to status `"deleted"` on the host Shared Tasks Board so existing `blockedBy` references remain structurally valid.
- **Scope-disjoint `mission_add_fix_tasks` lock (`controller.js`)**:
  - Replace the global `jobs.size > 0` check on `mission_add_fix_tasks` with a scope-overlap check against active worker `write_scopes` (while still blocking if a validator is running on the same milestone).
- **Split-brain Lead guard & Goal-loop synchronization (`guard.js`, `controller.js`, `projection.js`)**:
  - When `phase === 'executing'` and `plan.integration?.branch` is active, deny Lead mutations to tracked repository files and direct `git merge|commit|checkout|reset` on the primary checkout in `guard.js` (while still permitting untracked Mission report files and non-Git workspaces).
  - On `mission_complete` `invalid_answer` (`controller.js`), call `syncGoalBlock` consistently with `ASK_CANCELLED`. Subscribe to host `goal/changed` so if Goal is resumed externally while `plan.blockedReason?.code === 'validation-budget-exhausted'`, `mission:state` immediately instructs Lead to reopen/resolve via `mission_complete` or `/mission` rather than bypassing into `master`.

### 5. Milestone Sizing Governance & Automated Planning Gates
- **Lead Planning Guidelines (`tools.js`)**:
  - **Quantitative Milestone Sizing**: 1–4 tasks → 1 milestone; 5–8 tasks → 2 milestones; ≥9 tasks or multi-layer changes → **3–5 milestones**, targeting **3–5 tasks** and **2–4 atomic assertions** per milestone.
  - **Risk-Layered Slicing**: Never combine core contracts/migrations, bulk file sweeps, and documentation updates into one mega-milestone. Order milestones as: (1) Core Contracts & Backend/Data → (2) Client/UI Wiring → (3) Bulk Sweeps, Docs & Existing Suite Sync → (4) Packaging, Gates & Live Acceptance.
  - **Worker Task Granularity**: Cap worktree tasks at ~15–20 files where feasible; instruct workers to run targeted scope tests during execution and leave full-suite gates to Host Pre-Validation Gate / User Testing.
  - **Verifier Alignment**: Assign static/diff/doc checks to `scrutiny`, runtime shell/suite/pack/smoke checks to `user_testing`, and use `both` only with explicit split `verify_hint` directives.
- **Plan Quality Gate (`contract.js` `evaluatePlanQuality`)**:
  - When `worktreeTasks.length >= 8`, trigger quality checks/nudges if any milestone contains **`> 6` worktree tasks**, **`> 65%` of total worktree tasks**, or **`> 6` required assertions**; warn if a single task lists `> 25` `write_scopes`, or if an assertion whose `verify_hint` requires executing test/build/pack commands sets `verifier: "scrutiny"`.
- **Unified Advisory Check #7 (`plan-advisor.js`, replacing `plan-critic.js`)**:
  - Add Check `#7: Milestone Granularity, Blast Radius & Verifier Fit` so Unified Advisory flags mega-milestones, oversized worker tasks, and shell-vs-readonly `verifier` mismatches during planning review.

### 6. Unified Advisory Role Replacing Plan Critic (Stage 1 Immediate + Stage 2 Roadmap)

- **Consolidation & Backward-Compatible Surface (`plan-advisor.js` replacing `plan-critic.js`, `tools.js`, `commands.js`, `models.js`, `workspace-config.js`, `plan-review.js`, `planning-orchestrator.js`, `client-src/`)**:
  - Retire `Plan Critic` as a standalone concept and elevate it into **`Advisory`**, combining (a) all 7 factual codebase-grounded plan-audit checks (paths/symbols, callers, `write_scopes`, cross-task contracts, `verify_hint`, clarifications/governance, and Check #7 Milestone Sizing & Verifier Fit) with (b) the 5 strategic advisory missions (Review & Challenge, Risk Identification & Mitigation, Complex Trade-off Analysis, Lead/Process Mentoring, and Resource/Best-Practice/Persona Connection).
  - Canonical interfaces: Lead planning tool **`mission_advise_plan`** (replacing `mission_critic_plan`, with a deprecated alias if required during transition), slash command **`/mission advise [lens|cancel]`** (retaining `/mission critic` as a backward-compatible alias redirecting to `/mission advise` and unified onto async `launchAdvisorJob`), and configuration keys **`advisor`**, **`advisorMode`**, **`maxAdvisorRounds`**, **`advisorTimeoutMs`**, **`advisorLenses`** in `models.js` / `workspace-config.js` (supporting transparent fallback reads from legacy `planCritic`, `planCriticMode`, `maxPlanCriticRounds`, `planCriticTimeoutMs` so existing `cordis.patch.yml` and workspace settings continue working seamlessly).
- **4 Adaptive Advisory Lenses (`technical | delivery | security | domain`)**:
  - **`technical`**: Architecture, scalability, technical debt, build-vs-buy / refactor-vs-patch trade-offs, and host/core compatibility (default lens for code tasks).
  - **`delivery`**: Scope control, milestone/task sizing, cross-task dependency bottlenecks, rollout/rollback, and validation convergence strategy (auto-enabled when plan has `>= 6` tasks or `>= 2` milestones).
  - **`security`**: Threat boundaries, authentication/authorization, secrets/credentials handling, containment, supply-chain safety, and compliance standards (auto-enabled when touching auth, credentials, network/proxy, guard/containment, sensitive user data, or compliance).
  - **`domain`**: End-user workflow, UX/i18n consistency, business edge cases, and acceptance-criteria value alignment (auto-enabled for UI/UX, i18n, or domain-heavy workflows).
  - Default `advisorLenses: "auto"` selects 1–2 relevant lenses from repo fingerprint and plan signals (never spawning 4 parallel subagents for small plans); Lead or the user may also request explicit lenses.
- **Unified Output Schema (`ADVISORY_OUTPUT_SCHEMA`, strict superset of legacy critic output)**:
  - Preserves factual audit fields: `verdict` (`APPROVE | APPROVE_WITH_NOTES | REVISE`), `summary`, `verified_paths[]`, `critical_findings[{ area, lens, message, evidence }]`, `warnings[]`, `open_questions[]`.
  - Adds 5 constructive advisory blocks + metadata:
    - `lenses_applied`: `('technical' | 'delivery' | 'security' | 'domain')[]`
    - `stance`: `'ENDORSE' | 'SUGGEST_IMPROVEMENTS' | 'CAUTION'`
    - `gaps_to_add`: `[{ area, missing_item, impact, suggested_addition }]`
    - `adjustments_and_tradeoffs`: `[{ target, current_plan, proposed_alternative, pros, cons, recommendation }]`
    - `risks`: `[{ category: 'tech' | 'ops' | 'security' | 'compliance' | 'delivery', severity: 'high' | 'medium' | 'low', risk, mitigation }]`
    - `challenge_questions`: `string[]`
    - `recommended_resources`: `[{ kind: 'standard' | 'tool' | 'skill' | 'persona' | 'pattern', name, reason }]`
  - **Gating vs. Consulting Rule**: Only codebase-verified factual/structural `critical_findings` may force `REVISE` in `blocking` mode. Constructive recommendations (`gaps_to_add`, `adjustments_and_tradeoffs`, `risks`, `challenge_questions`, `recommended_resources`) inform Lead and `PlanReviewPanel` without triggering infinite revision loops.
- **Stage 1 (Mức 1 — Immediate `0.6.x` Rollout: Unified Planning Advisory)**:
  - **Eliminate post-card fire-and-abort**: `advisory` no longer opens the Review Card first only to get aborted on quick user Approval.
  - **Unified `advisorMode` semantics**:
    - `blocking` (default for `--deep`): Pre-card async `mission_advise_plan` enforcing `critical_findings` closure across `1..maxAdvisorRounds` (fail-closed on `ERROR`/timeout; opens `PlanReviewPanel` with red warning banner + full advisory blocks on loop cap).
    - `advisory`: Pre-card 1-pass async `mission_advise_plan` (non-blocking, no forced revision loop, fail-open on `ERROR`/timeout), rendering the advisory summary, `gaps_to_add`, `adjustments_and_tradeoffs`, `risks`, `challenge_questions`, and `recommended_resources` directly inside `PlanReviewPanel` and `research.md` so the human decides with full visibility.
    - `on_demand`: Runs asynchronously via `/mission advise` (never blocking synchronously inside the slash command).
    - `off`: Disabled (deterministic static `evaluatePlanQuality` in `contract.js` still runs `<1ms` pre-card).
  - **Zero-steer Read Budget & Catalog Grounding**: Enforce read limits via ADR-0008's `systemPrompt.context({ name: 'mission:wrapup-notice', order: 660, required: true })` and `guard.js` (`14` soft / `20` hard read calls, keeping `structured_output` & `todo_write` unblocked; zero `steer()`). Provide read-only capability catalog / curator summary to ground `recommended_resources` on exact tool/skill/Agency persona slugs.
  - **Clean cancellation & projection**: Account cancelling advisor slots in `activationBudget`; record `planningBlockedReason = 'advisor_cancelled'` (preserving `'critic_cancelled'` hydration compatibility) **only** on explicit user cancellation (`reason === 'user'`), never on `'superseded'` or `'approved'`. Expose additive `pendingReview.advisory` (with backward-compatible mirror on `pendingReview.advisoryCritic` / `planningStats.lastCritic`) containing `reportName`, `lensesApplied`, `stance`, `topFindings`, `topGaps`, `topRisks`, `topTradeoffs`.
- **Stage 2 (Mức 2 — Follow-On Roadmap after Stage 1 Production Validation)**:
  - **Execution-Phase Advisory (`executing`)**: Add `/mission advise [lens] [topic]` (user-initiated) and **`mission_consult_advisor`** (Lead-initiated) for mid-flight architectural trade-offs, repeated validation `RETRY` / `scope_drift_warning` triage, or worker `ambiguous_contract` escalations.
  - **Strict Pool & Freeze Discipline**: Executing advisor stays strictly `readonly` (`0` file/shell mutations), capped at **max 1 concurrent executing advisor** in `plan.jobs` via `activationBudget` so Worker capacity is never starved, persists `reports/advisory-exec-<lens>-<id>.md`, and distills confirmed guidance into `knowledge.md` without bypassing ADR-0012 Mức A `approvedWriteScopes` freeze.
  - **Optional Multi-Lens Panel**: Allow up to 2 parallel specialist lenses on explicit user invocation or `--deep` high-risk plans, strictly bounded by `activationBudget`.

## Host Compatibility & Invariants

Every design choice in this ADR preserves the runtime contracts of the installed DSH host (`0.2.2-rc.5+`) and ADR-0008/0009/0011 invariants:

1. **Subagent Activation Pool Ceiling**: Host Pre-Validation Gate runs in-process on `integrationWorktree` (`0` subagent slots); `Scrutiny` and `User Testing` remain sequential (`1` slot at a time); Unified `Advisory` Stage 1 (`1` slot pre-card) and Stage 2 (`<= 1` executing slot, or `<= 2` bounded panel) are accounted through `activationBudget`, strictly honoring the host 8-slot ceiling.
2. **Zero-Steer for `outputSchema` Children**: `workerSoftWrapUpLeadMs` (`safeSteerChild`) applies strictly to free-form Workers; both `validator_scrutiny` and unified `Advisory` (`ADVISORY_OUTPUT_SCHEMA`) use only the `systemPrompt.context` (`mission:wrapup-notice`, `required: true`) channel without mutating `child.inbox`.
3. **Strict Team Task Board Integrity**: Shared Tasks keep exclusively the 4 strict host statuses (`pending | in_progress | completed | deleted`); `salvageable` metadata stays internal to `plan.tasks`, and `superseded` tasks are never deleted while referenced by `blockedBy`.
4. **Backward-Compatible WebUI Projection & Schema Hydration**: `lastValidation.blockers` and `notes` remain `string[]`, `assertion.status` remains `pass | fail | blocked`, `advisor*` config/projection fields fall back cleanly to legacy `planCritic*` / `advisoryCritic` / `lastCritic` across v4 session snapshots, and new `findings` / `salvageable` / `hostGate` / `advisory` fields remain strictly additive under `parseMissionProjectionView`.
5. **Public Goal API & User Authority**: Goal lifecycle synchronization uses only `ctx.goals` public transitions (`block`, `pause`, `disarm`, `resume`, `complete`) without blocking or overriding user-initiated Goal controls.
6. **Module & Storage Boundaries**: Host interactions stay isolated behind `host-adapter.js`; `capabilities.js` and `curator.js` preserve the Option-B seam (`plan-advisor.js` stays Mission-side, never imported by `curator.js`); host-gate and advisory reports live under `$DSH_HOME/storages/mission-pilot/.../reports/` (never inside `<repo>/.mission/`); all implementation changes must pass `npm run build:client && npm run check:client && npm test` including `test/real-host-contracts.test.js`.

## Consequences

- **Positive**: Eliminates swallowed worker escalations, false `OUT_OF_SCOPE` after integration sync, `REG-001` readonly-vs-shell deadlocks, late wrap-up aborts (`T - 240s` configurable in Advanced settings), and unbounded Scrutiny goal-post drift; splits mega-milestones into bounded, fast-converging stages; and consolidates `Plan Critic` + `Advisory` into one strategic + factual role with a clear Stage 1 → Stage 2 rollout path.
- **Trade-off / Migration**: Requires adding `workerSoftWrapUpLeadMs` and `advisor*` (with legacy `planCritic*` fallback) to `models.js`, `workspace-config.js`, and `client-src/` (EN/VI parity + rebuilt `client.js`), updating `docs/FEATURE-REGISTRY.md` and `GLOSSARY.md` upon implementation, migrating `plan-critic.js` callers/tests to `plan-advisor.js` (Stage 1), and proving Stage 1 stability in production + `test/real-host-contracts.test.js` before enabling Stage 2 (`executing` advisory).
