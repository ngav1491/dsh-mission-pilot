# ADR-0006: Artifact-Hydrated Warm Worker Retry, `mission_worker_escalate`, and Early `blocked` Task State

- **Status:** Accepted (0.5.0)
- **Date:** 2026-12-11
- **Builds on:** [ADR-0001](0001-validation-budget-scope.md) (Validation Budget), [ADR-0002](0002-capability-isolation-and-curation.md) (Capability Isolation & Curation), [ADR-0004](0004-cross-platform-windows-git-bootstrap-and-workspace-config.md) (Cross-Platform Foundation)

## Context

Two execution-layer gaps limited `@local/dsh-mission-pilot` (`0.4.6`) during multi-round Worker execution and Validator `RETRY` recovery:

1. **Cold retry friction & DSH `0.2.2-rc.5` subagent cold-resume limits**:
   - Direct inspection of `@deepseek-ai/dsh-subagent/src/manager.ts` proves `SubagentManager.startLocalNamed` (`manager.ts:373-381`) checks `persistence.stat(childId)` and throws `SubagentError('DUPLICATE_CHILD')` whenever `childId` already exists on disk (and `assertChildIdAvailable` rejects active or resident IDs).
   - DSH Host's only cold-resume path (`sendMessage` / `deliverPrompt` → `restoreTarget()`, `manager.ts:1166-1262`) is incompatible with `worker-runner.js`:
     - It returns `Promise<MessageId>` with no `SubagentActivation` handle (`result` / `dispose`), breaking `claimTerminalSettlement`, deadline cancellation, and Worker Pool route failover.
     - `materialize` (`manager.ts:887`) defaults `delivery` to `'parent'`, causing `notifySettlement` to wake Lead asynchronously outside Mission Pilot's `enqueueLeadWake` coalescing.
     - `restoreTarget()` ignores `outputSchema` (`manager.ts:1234-1254`) and skips dynamic `tools.guard` / `tools.restrict` / persona overlays unless `agent/created` re-binds `source === 'resume'`.
   - Meanwhile, `worker-runner.js` already reuses task worktrees (`reset_worktree: false`), yet `buildWorkerPrompt` (`plan-review.js`) forced Lead to manually copy prior commits, diffs, worker reports, and Validator blockers into `retry_notes`.
2. **No early structured escalation channel for stuck Workers**:
   - Workers are strictly forbidden from calling `send_message` (`guard.js` + `buildWorkerPrompt`), and `VALID_TASK_STATUSES` in `state.js` lacked `'blocked'` (even though WebUI components already anticipated `task.status === 'blocked'`).
   - Consequently, a Worker encountering a missing `write_scope`, missing tool group/skill, broken dependency, or ambiguous Cross-Task Interface Contract had to either burn turns until `workerTimeoutMs` (default 20 minutes) or fail generically without structured remediation metadata.

## Decision

Introduce two coordinated execution upgrades in `0.5.0` while preserving DSH `0.2.2-rc.5` determinism, Rules R1–R12, and `SCHEMA_VERSION = 4` backward compatibility:

### Decision 1: Artifact-Hydrated Warm Fresh Spawn (`worker-runner.js`, `plan-review.js`, `artifacts.js`, `tools.js`, `state.js`, `projection.js`, `index.js`)

- **Fresh `SubagentActivation` with automatic worktree & artifact hydration**:
  - Continue spawning fresh `childId` activations via `subagents.startActivation({ provider: 'spawn', delivery: 'caller' })` so `SubagentActivation`, Worker Pool failover, `claimTerminalSettlement`, and PID-aware worktree locks remain 100% deterministic under DSH `0.2.2-rc.5`.
  - Add optional `inherit_retry_context?: boolean` (default `true`, mapped to `inheritRetryContext`) on `mission_dispatch` (`tools.js`).
  - When `(task.runHistory?.length > 0 || task.supersedesTaskIds?.length > 0)` and the task worktree is reused (`wtInfo?.reused === true && wtInfo?.reset !== true`) and `inheritRetryContext !== false`, `worker-runner.js` automatically collects a bounded `warmRetryContext` (`≤ 8 KB` total, honoring `MAX_DISPATCH_PROMPT_CHARS = 64_000`):
    - Current worktree state via `summarizeWorktreeState` (commits & up to 30 dirty files) plus `git diff --stat <baseHead>..HEAD` (`≤ 2_500` chars).
    - Bounded tail/excerpt of `task.lastReportPath` via `artifacts.readWorkerReportExcerpt(artifactsDir, reportPathOrName, 2500)` (`isPathInsideCrossPlatform` containment strictly inside `$DSH_HOME` `artifactsDir`, `≤ 2_500` chars).
    - `plan.lastValidation.blockers` (`≤ 2_500` chars) and failing/blocked assertions for the task (`collectFailedAssertionsForTask` via `assertionSummary` and `lastValidation.assertionResults`).
    - Explicit remediation warning if the prior attempt recorded `out_of_scope` (`scopeViolation.violatingPaths`) or `conflict` (`conflictFiles`), instructing the Worker to revert offending paths or let Lead re-dispatch with `reset_worktree: true`.
  - Inject this section (`WARM RETRY CONTEXT`, rendered by `formatWarmRetryContext` and capped at `MAX_WARM_RETRY_CONTEXT_CHARS = 8_000`) into `buildWorkerPrompt` (`plan-review.js`), record `reusedWorktree: Boolean(wtInfo?.reused && !wtInfo?.reset)` on the `task.runHistory[]` entry (`state.js` / `projection.js`), and remind Lead in `renderPromptContext` (`controller.js`) on Validator `RETRY` that `completed` milestone tasks can be re-dispatched via `task_ids` or replaced via `mission_add_fix_tasks`.
- **Future Host evolution hook**:
  - If a future DSH Host release provides `resumeActivation({ childId, delivery: 'caller', outputSchema })` returning a `SubagentActivation` handle and firing `agent/created`, `dispatch.js` can adopt it behind a capability check without changing `buildWorkerPrompt`, `artifacts.readWorkerReportExcerpt`, or worktree semantics.

### Decision 2: Scoped `mission_worker_escalate`, Early `blocked` State, `expand_write_scopes`, and `isTaskResolved` (`tools.js`, `capabilities.js`, `guard.js`, `controller.js`, `worker-runner.js`, `state.js`, `contract.js`, `artifacts.js`, `projection.js`, `index.js`)

- **Worker-only `mission_worker_escalate` tool (13th tool in `tools.js`)**:
  - Registered in `tools.js` with `when: ({ agent }) => !control.isMissionLead(agent) && control.isMissionWorkerChild(agent)` (`isMissionWorkerChild` returns `true` strictly for tracked children with `role === 'worker'`).
  - Admitted in `capabilities.js` strictly to `worker_readonly` and `worker_worktree` (`isWriteOrMutatingTool = false`; excluded from `MISSION_LEAD_SET`, `validator_*`, `planning_research`, and `planning_critic`; Option-B seam Rule R11 preserved).
  - Kept **outside** shared `READONLY_ALLOWED_TOOLS` in `guard.js` so Validators, Planning Researchers, and `planning_critic` can never call it; `controller.js` `onAgentCreated` passes `extraAllowedTools: ['mission_worker_escalate']` to `checkReadonlyTool` strictly for `worker_readonly` (Rule R1). `guard.js` also lists it in `PLANNING_EXPLICIT_DENY`, denies it for Lead via `checkMissionLeadTool` (`MISSION_LEAD_TOOL_DENIED`), and exports `checkEscalationCapabilities({ requestedToolGroups, requestedTools }) → { ok, denied }` for Hard-Denylist screening. `send_message`, `subagent`, and all Hard-Denylist tools remain strictly forbidden (Rule R2).
  - Parameters:
    - `reason_code`: `'needs_scope' | 'needs_capability' | 'missing_dependency' | 'ambiguous_contract' | 'external_blocker'`
    - `summary`: string (`10..2000` chars)
    - Optional: `requested_write_scopes?: string[]` (max 20), `requested_tool_groups?: string[]`, `requested_skills?: string[]`, `blocking_dep?: string`, `partial_progress?: string` (max 2000 chars).
  - Inside `execute(args, exec)`: immediately rejects any Hard-Denylist tool or group request, calls `control.recordChildEscalation(exec.agent, payload)` (verifying an active Worker job that is neither `finished` nor `terminalSettled` and storing the validated payload in controller RAM `pendingChildEscalations` keyed by `childId`), invokes DSH Host's **`exec.concludeTurn?.()`** (`@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-agent-loop`) so the Worker turn ends immediately after the current tool batch with zero extra LLM turns, and returns a concise confirmation.
- **Early `'blocked'` task status & race-safe settlement (`state.js`, `worker-runner.js`, `artifacts.js`, `controller.js`)**:
  - Extend `VALID_TASK_STATUSES` in `state.js` to `['pending', 'in_progress', 'blocked', 'completed', 'failed']` with optional additive `task.blockInfo` (`{ reasonCode, summary, requestedWriteScopes, requestedToolGroups, requestedSkills, blockingDep, partialProgress, at }`), `task.scopeExpansions` (`Array<{ addedScopes, at, reason }>`), and `runHistory[].reusedWorktree` while keeping `SCHEMA_VERSION = 4` backward compatible.
  - Inside `worker-runner.js` settlement (protected by `claimTerminalSettlement`), check `const escalation = svc.consumeChildEscalation?.(activeJob.childId)` **before** `okRun` / `checkTaskScopeDiff` / `noChanges` classification (still running `summarizeWorktreeState` in worktree mode to preserve partial commits and dirty files on disk, without marking `noChanges` or `out_of_scope`).
  - Write `# [BLOCKED — ESCALATED] Worker report` (including `gitSummary` and structured escalation details) via `artifacts.js` `formatBlockedWorkerReport`, set `task.status = 'blocked'`, `task.blockInfo = { ...escalation }`, `task.lastSummary = escalation.summary`, `task.lastError = null`, release worktree locks cleanly via `finish(..., { terminalState: 'settled' })` (awaiting `job.lockReleasePromise` so lockfiles are released on disk before Lead wakes) while preserving the worktree on disk for subsequent Warm Retry, handle `'blocked'` safely in `syncTeamTaskOnFinish`, and wake Lead immediately via `enqueueLeadWake(..., { immediate: true })` (`pendingChildEscalations` is also cleared on `finish`/`dispose`/`forget`).
- **Safe Lead remediation (`expand_write_scopes`, `appendFixTasks`, `isTaskResolved`)**:
  - `buildWorkerPrompt` (`plan-review.js`) keeps `send_message` forbidden and instructs Workers to call `mission_worker_escalate` when blocked; `MISSION_EXECUTION_POLICY` (`tools.js`) and `renderPromptContext` (`controller.js`) surface `'blocked'` tasks with remediation paths (`needs_capability` → `mission_grant_capabilities` + `mission_dispatch`; `needs_scope` → `mission_dispatch({ task_ids: [id], expand_write_scopes })` or `mission_add_fix_tasks({ supersedes_task_ids })`; `ambiguous_contract` → clarify/re-dispatch).
  - `mission_dispatch` accepts optional `expand_write_scopes?: string[]` (`expandWriteScopes` in `worker-runner.js`), valid **only** when targeting a `'blocked'` task with `blockInfo.reasonCode === 'needs_scope'`. Normalizes scopes via `validateRawWriteScopes` and checks `findOverlaps` against all other non-superseded sibling tasks in the milestone without a `blocked_by` relation:
    - If overlapping: rejects with conflicting task IDs, guiding Lead to wait for the running wave to settle and use `mission_add_fix_tasks({ supersedes_task_ids })`.
    - If clean: expands `task.writeScopes`, appends `{ addedScopes, at, reason }` to `task.scopeExpansions`, updates `planHash` and invalidates the milestone's validation receipt, clears `task.blockInfo`, dispatches Warm Retry, and persists updated `plan.md` + state (`persist`) once spawn succeeds (rolling back all task/plan/validation fields on spawn or persistence failure).
  - Pure cycle-safe `isTaskResolved(task, taskById)` (`contract.js`: `task.status === 'completed'` OR `supersededBy` chain reaches a `'completed'` replacement task) is used uniformly across `milestoneProgress`, `defaultValidationMilestoneId`, `readyTasksOf`, `dispatchTasks`, `integrateTaskSet`, `validateMission` (`validation.js`), and `completeMission`.
  - `appendFixTasks` (`contract.js`) computes `supersedesSet` **before** `findOverlaps` and excludes superseded tasks (including `'blocked'` tasks being superseded) so replacement tasks never self-conflict on `write_scopes`. `integrateTaskSet` skips tasks with `task.supersededBy` (marking `integrationStatus = 'superseded'` even when `'blocked'` with zero commits), and `completeMission` blocks sealing while any unresolved `'blocked'` task remains.
- **Additive projection (`projection.js`, `index.js`)**:
  - Project `task.blockInfo`, `task.scopeExpansions`, `runHistory[].reusedWorktree`, and top-level `blockedTasksCount` (unresolved `'blocked'` tasks per `isTaskResolved`) cleanly through `parseMissionProjectionView` with full v3/v4 backward compatibility.

## Alternatives Considered

- **Use `ctx.subagents.sendMessage()` to cold-resume `childId` in `worker-runner.js`** — rejected: under DSH `0.2.2-rc.5`, `restoreTarget()` lacks a `SubagentActivation` handle, hardcodes `delivery: 'parent'`, drops `outputSchema`, and risks bypassing dynamic `tools.guard` / `tools.restrict` isolation.
- **Allow Workers to call `send_message` directly to Lead mid-turn** — rejected: introduces concurrent turn interleaving, lacks structured blocker metadata, and leaves the Worker mutating its worktree while Lead acts (risking `write_scopes` and lockfile races).
- **Allow Workers to self-expand `write_scopes` inside `mission_worker_escalate`** — rejected: breaks plan-time scope isolation and invites concurrent merge conflicts with sibling worktrees; only Lead may authorize `expand_write_scopes` (validated by `findOverlaps`) or supersede the task via `mission_add_fix_tasks`.

## Invariants

1. **Hard-Denylist enforcement (Rule R2)**: `mission_worker_escalate` rejects any `requested_tool_groups` / `requested_tools` matching the Hard-Denylist immediately at runtime, matching `mission_grant_capabilities`.
2. **Role & Guard containment (Rules R1 & R11)**: `mission_worker_escalate` is never admitted to Lead, Validators, Planning Researchers, or `planning_critic`; stays outside shared `guard.js` `READONLY_ALLOWED_TOOLS` (`worker_readonly` admits it strictly via `extraAllowedTools`); and preserves zero orchestration imports in `capabilities.js` / `curator.js`.
3. **Race-safe worktree preservation**: `claimTerminalSettlement` arbitrates hard timeout vs. escalation; `'blocked'` settlement always releases worktree locks (`leases` + `.locks/*.lock`) while preserving partial commits and dirty files on disk for Warm Retry.
4. **No Worker self-expansion of `write_scopes`**: Only Lead may expand scopes via `mission_dispatch({ expand_write_scopes })` (checked by `findOverlaps` against non-superseded siblings) or replace a `'blocked'` task via `mission_add_fix_tasks({ supersedes_task_ids })`.
5. **Zero validation budget drain (Rule R9) & bounded prompt hydration**: Warm Retry never reserves or consumes ADR-0001 validation budget attempts; hydrated `warmRetryContext` stays bounded (`≤ 8 KB`, `readWorkerReportExcerpt` path-contained under `$DSH_HOME`) within `MAX_DISPATCH_PROMPT_CHARS = 64_000`.
6. **No unresolved `'blocked'` seal bypass**: `isTaskResolved` prevents unresolved `'blocked'` tasks from unlocking dependent tasks, marking milestones ready, or passing `mission_complete`, while superseded `'blocked'` tasks resolve cleanly once their replacement completes.

## Consequences

- **Low-friction Validator `RETRY` recovery**: Retried Workers automatically receive bounded worktree git state, prior attempt excerpts, and Validator blockers/failed assertions without Lead manually copying kilobytes of context into `retry_notes`.
- **Fast, structured unblocking**: Stuck Workers yield in one turn via `exec.concludeTurn()` instead of burning up to 20 minutes to `workerTimeoutMs`, waking Lead immediately with actionable remediation metadata (`blockInfo`) while preserving partial work on disk.
- **Backward-compatible durability**: State schema `v4` accepts `'blocked'`, `blockInfo`, `scopeExpansions`, and `runHistory[].reusedWorktree` additively without breaking existing session snapshots.
