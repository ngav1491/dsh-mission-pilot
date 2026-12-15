# ADR-0012: Strict Final-Plan Critic Gate, Mức A Post-Approval Scope Freeze, Dynamic Timeouts & Universal `todo_write`

- **Status**: Accepted (0.6.0)
- **Date**: 2026-12-14
- **Supersedes / Refines**: [ADR-0010](0010-planning-state-machine-and-critic-modes.md) defaults & blocking Critic error policy, [ADR-0006](0006-warm-worker-retry-and-early-escalation.md) post-approval scope expansion governance, [ADR-0008](0008-dsh-host-contracts-and-critic-hardening.md) read-only `planning_critic` budget exclusions.

## Context

Feedback from real WebUI Mission runs highlighted four gaps in `0.6.0` Phase 0–3:

1. **Planning Critic ran after the human Review Card (`advisory` default)**, meaning users saw the Review Card *before* the Critic verified the final plan, and Critic errors/timeouts failed open even when the candidate plan had never been audited.
2. **Post-approval plan drift**: after clicking **Approve & Run Mission**, Lead could expand tracked `write_scopes` (via `mission_dispatch({ expand_write_scopes })` or `mission_add_fix_tasks`) outside the user-approved `write_scopes` without user confirmation, and `mission_add_fix_tasks` overwrote `plan-v<N>.md` / appended unapproved entries to `plan.planVersions`.
3. **Hardcoded / missing timeout configuration**: `ACTIVATION_WAIT_TIMEOUT_MS` (`120_000` ms) and stale-grace thresholds were hardcoded instead of deriving from Plugin Advanced settings, and planner budgets did not dynamically scale from `planningResearchTimeoutMs` + `planCriticTimeoutMs * rounds`.
4. **Missing subagent & Lead checklist (`todo_write`)**: `@deepseek-ai/dsh-tool-todo`'s `todo_write` was excluded from Mission allowlists and blocked by `guard.js`, even though `todo_write` only appends session-private `todo/write` events to the calling agent's own session projection (`todos`) with zero filesystem or shell mutations.

## Decision

### 1. Tầng 1 — Strict Final-Plan Critic Gate (`blocking` Default, Deep-Only)

- **Defaults**: `DEFAULT_PLAN_CRITIC_MODE = 'blocking'`, `DEFAULT_MAX_PLAN_CRITIC_ROUNDS = 2`, `PLAN_CRITIC_MODES = ['blocking', 'advisory', 'on_demand', 'off']`.
- **Trigger gating (`deep` only)**: `plan.deepPlanning && (worktreeTasks.length >= 1 || tasks.length >= 3)`. Standard `auto` plans skip automatic Critic runs. Setting `maxPlanCriticRounds: 0` in `blocking` mode explicitly disables blocking Critic runs (`effectiveBlockingCriticRounds` returns `0`).
- **Fail-closed on Critic `ERROR` / timeout in `blocking` mode**:
  - Do **NOT** open `PlanReviewPanel` (`userQuestions.ask()` is not called).
  - Transition `planningState = 'stalled'` with `planningBlockedReason = 'critic_timeout'` or `'critic_error'`, persist state, call `exec?.concludeTurn?.()`, disarm Goal sync (`syncGoalDisarm()`), and return `{ status: 'critic_error', approved: false, ready_task_ids: [], feedback, message }` so Lead reports the failure clearly to the user and stops cleanly.
- **Loop cap (`maxPlanCriticRounds`) while still `REVISE`**:
  - While `loopsUsed < blockingLoops` and `criticalFindings.length > 0`, return `{ status: 'revise', approved: false }` (`planningState = 'drafting'`, `planningBlockedReason = 'critic_revise'`) so Lead revises and re-proposes cleanly before bothering the user.
  - Once `loopsUsed >= blockingLoops` and the verdict is still `REVISE`, open `PlanReviewPanel` **with a prominent red warning banner** (`> 🚨 **CẢNH BÁO ĐỎ — PLAN CRITIC CHƯA DUYỆT ...**`) displaying all unresolved `criticalFindings`, `warnings`, `openQuestions`, and summary so the user decides explicitly.

### 2. Tầng 2 — Mức A Post-Approval Scope Freeze & DSH Read Path Preservation

- **Capture baseline on approval (`plan-review.js`, `state.js`)**:
  - On plan approval in `proposePlan`, compute `plan.approvedWriteScopes = sanitizeWriteScopes(tasks.filter(t => t.mode === 'worktree').flatMap(t => t.writeScopes ?? []))` and persist/migrate/hydrate `approvedWriteScopes` in `state.js` (`SCHEMA_VERSION = 4` additive).
- **Immutable `plan-v<N>.md` & `plan.planVersions` (`controller.js`)**:
  - `mission_add_fix_tasks` only updates mutable execution state (`tasks.json`, `plan.md`, `planHash`, `validationCycle`); it never calls `writePlanVersionSnapshot` and never modifies `plan.planVersions`. `mission_inspect_artifact({ kind: 'plan_version' })` without explicit `name` resolves the latest approved entry in `plan.planVersions`.
- **Single-source boundary check (`contract.js`)**:
  - Export `isScopeCoveredByApproved`, `findScopesOutsideApproved`, and `collectApprovedWriteScopes` (using `approvedWriteScopes` when present, falling back to non-fix worktree tasks for pre-ADR-0012 snapshots).
- **Lock-free user confirmation for outside scopes (`controller.js`, `worker-runner.js`, `plan-review.js`)**:
  - Export `SCOPE_EXPANSION_QUESTION_ID = 'mission-scope-expansion'`, `SCOPE_EXPANSION_CONFIRM_LABEL`, `SCOPE_EXPANSION_DENY_LABEL`.
  - Both `addFixTasks` (`controller.js`) and `dispatchTasks({ expand_write_scopes })` (`worker-runner.js`) validate inside `withPlanLock` first; if any requested worktree path falls outside `collectApprovedWriteScopes(plan)`, they exit `withPlanLock` cleanly before invoking `confirmApprovedScopeExpansion` (`plan.grantPromptInFlight = true` around `userQuestions.ask`), re-acquire `withPlanLock` after approval checking `generation` parity, merge confirmed additions into `plan.approvedWriteScopes`, and roll back `plan.approvedWriteScopes` atomically in `rollbackTaskFields` if spawn fails.
  - Fix tasks and `expand_write_scopes` whose normalized paths lie **inside** `approvedWriteScopes` proceed immediately without extra user prompts.
- **DSH read paths & spill preservation (`controller.js`, `guard.js`)**:
  - Guard read containment (`artifactsDir`, `store.reportsDir`, `spillRoot`, `readonlyDepRoots`, `dsh-spill-*`) remains strictly unaffected by repo `write_scopes`.
  - `collectSpillContext` includes `plan.planningStats?.lastCritic?.childId` so DSH spill files from `planning_critic` remain inspectable.

### 3. Advanced Config Timeouts (`models.js`, `controller.js`, `plan-review.js`, `client-src/`)

- Add **`activationWaitTimeoutMs`** (`10_000..600_000` ms, default `120_000`) to `CONFIG_FIELDS` (50 settings total: 23 workspace-overridable + 27 global-only Advanced), `ADVANCED_INT_SPECS`, and `GLOBAL_ADVANCED_INT_FIELDS` (20 fields in UI).
- `dispatchWithBudget` reads live `safeConfigSnapshot(agent).activationWaitTimeoutMs` dynamically.
- Export `computePlanningBudgetMs(cfg, { deepPlanning })` (`researchMs + (deep && blocking ? criticMs * rounds : 0)`) used by `beginPlanning` and `proposePlan`.
- Derive in-flight Critic/Review stale thresholds from `planCriticTimeoutMs` and `disposeGraceMs` rather than fixed magic constants, and strip hardcoded seconds from `buildMissionPolicy`.

### 4. Universal `todo_write` Unlock (`guard.js`, `capabilities.js`)

- Add `'todo_write'` to `guard.js` `READONLY_ALLOWED_TOOLS` (automatically admitting it for readonly workers, Scrutiny/User Testing validators, `planning_research`, `planning_critic`, and `lead_planning` via `checkReadonlyTool`/`checkUserTestingTool`/`checkPlanningTool`) while keeping `'todo_write'` **outside** `PLAN_CRITIC_READ_BUDGET_TOOLS` (0 cost to the 12/18 read budget).
- Update `capabilities.js`: `isWriteOrMutatingTool('todo_write') === false`, `classifyToolGroup('todo_write') === 'todo'`, and `buildRoleAllowlist` includes `'todo_write'` across all roles (`lead_planning`, `lead_executing`, `worker_*`, `validator_*`, `research_*`, `planning_critic`).

## Consequences

- Deep planning always enforces an audited final-plan Critic gate *before* opening `PlanReviewPanel`, never silently rubber-stamping broken Critic runs while still handing explicit unresolved-REVISE arbitration to the human on loop cap.
- Post-approval `write_scopes` stay locked unless inside the approved tree or explicitly confirmed by the user (Mức A), without blocking inside-scope bugfix tasks or DSH diagnostics/spill reads.
- Every Lead and Mission subagent can organize multi-step work using native `todo_write` checklists without violating readonly/planning isolation.
