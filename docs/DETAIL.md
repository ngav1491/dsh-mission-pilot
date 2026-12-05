# Mission pilot

`Mission pilot` brings an end-to-end **Lead → Plan Review Card → Dynamic Parallel Workers → Independent Validator Gate → Seal & Cleanup** orchestration workflow directly into **DSH WebUI**. Start a mission once with `/mission <objective>`, review and approve the plan card, and let the Lead orchestrate task breakdown, Agent Teams synchronization, isolated Git worktrees, independent validation, and final acceptance.

## Workflow in DSH WebUI

1. **Start a Mission** in a root session on your workspace directory:
   ```
   /mission <any objective>
   ```
   *(If your objective begins with a subcommand keyword such as `status` or `clear`, use `/mission plan <objective>`.)*
2. **Automatic Preparation**:
   - When `autoEnableTeams` is enabled (default `true`), Mission Pilot enables **Agent Teams** on the root session.
   - If a `lead` model route is configured, the session automatically switches to that route via `agent.model.select`.
   - **Goal UI Sync**: Mission Pilot automatically attaches and synchronizes a native DSH Goal entry (pause, resume, edit, complete, and clear stay in sync without overwriting any pre-existing manual Goal on the session).
3. **Inspection & Native Plan Review Card (`PlanReviewPanel`)**:
   - Lead inspects the relevant scope using read-only tools and calls `mission_propose_plan` to present DSH's native **Plan Review Card** (`userQuestions` with `plan-review` intent) displaying the task breakdown, dependencies, modes, active `Lead / Worker / Validator` routes, and — when declared — **milestones** and the **validation contract**.
   - **Milestones & validation contract (`P1-1`)**: `milestones` (`[{ id, title, description? }]`) group tasks into validated waves; `assertions` (`[{ id, description, milestone_id?, verify_hint?, required?, verifier? }]`) define the testable contract. Tasks optionally bind `milestone_id` + `assertion_ids`. Omitting both synthesizes the default `M1` and remains fully backward compatible. Validation rejects duplicate IDs, dangling references and milestone-DAG violations (an earlier-milestone task may not `blocked_by` a later-milestone task). `planHash` binds objective + canonical milestones + contract + tasks, so changing any of them invalidates prior approval/PASS.
   - The native `PlanReviewPanel` provides two buttons:
     - **Approve** — records an immutable approval binding (`planHash` SHA-256 over the reviewed objective/tasks, `approvedAt`, monotonic `planVersion`) and unlocks execution. The Agent Teams Shared Tasks board is populated best-effort afterwards, so a board error can never discard an approval you already made.
     - **Request changes** — dismisses the review card so you can type your requested adjustments directly in the regular chat composer (there is no inline feedback text box inside the card itself). Lead then revises the plan and presents a fresh review card.
   - **Planning guard & no bypass**: while `phase=planning` and the plan is not approved, the Lead is blocked from mutating files, running shell/terminal/Execute tools, delegating, or dispatching. Legacy `/mission start` and `/mission confirm` admission is retired; Workers can only be admitted from an approved plan through `mission_dispatch`.
   - **Re-approval on scope change**: editing the Mission objective through the Goal UI after approval revokes the approval (`approved=false`, `phase=planning`, `pendingReapproval=true`, cleared `planHash`) while preserving worktrees/evidence, and notifies the Lead to re-propose. Dispatch, validation, and seal stay blocked until you approve the new revision.
   - **Reading the full plan**: the card summarises the plan (title + objective); **View full plan** opens DSH's temporary plan-review preview, rendered from the same markdown Mission sends. Mission intentionally omits `intent.callId`, because DSH only resolves a `callId` through `exit_plan_mode` submitted plans — anything else would show "This plan was not found". The complete task table is also embedded in the `mission_propose_plan` tool card in the transcript.
4. **Dynamic Parallel Workers (`1..maxWorkers`) & Read-Only Guard**:
   - Lead dispatches ready tasks via `mission_dispatch`. `maxWorkers` (`1–8`, default `2`) is an **upper ceiling** — Lead dynamically chooses how many Workers (`1..maxWorkers`) to run based on task complexity and dependencies, and can also pass an explicit `limit` option (`1..maxWorkers`) on `mission_dispatch` to throttle a wave.
   - **Worker Pool (prioritized multi-model)**: when `workerPool` has entries, each dispatched Worker is assigned to a tier by array priority and the configured `weighted`/`priority` allocation (`#1 opencode/hy4-flash ×3 · #2 qwencode/deepseek ×2 · #3 gpt/gpt-6.1-terra ×2` for an 8-worker wave). A route/model/provider rejection marks that tier degraded for the Mission and retries the task on the next healthy tier; user aborts and worktree errors never fail over. Each task stores its assigned route, shown in the Board and projection.
   - **Read-only tasks (`mode: "readonly"`)** run directly in the workspace without creating a Git worktree and are enforced by a **strict capability allowlist** in DSH `ToolsService.guard`. Only explicitly allowlisted read-only tools (`read`, `read_image`, `glob`, `grep`, `web_*`, session/job/Cordis inspection, …) are permitted. Every mutating file tool, shell/terminal/Execute command, subagent/delegation tool, MCP tool, unknown tool, and `todo_write` is denied by default. Path arguments must stay inside the Worker's workspace and may not traverse symlinks. If the host does not expose `tools.guard`, Mission **fails closed** and refuses to spawn the read-only child.
   - **Code-editing tasks (`mode: "worktree"`)** automatically receive isolated linked Git worktrees managed outside your main checkout so parallel Workers never clobber each other or dirty your main `git status`.
   - **Host-side integration worktree (`mission_integrate`)**: completed branches are merged serially in `blocked_by` order into a mission-owned `mission/<mission>/integration` branch and linked worktree under `$DSH_HOME/storages/mission-pilot/worktrees/`, locked with the existing worktree lockfile. The Lead checkout is never mutated. `merge --ff-only` is used when the integration HEAD is a direct ancestor of the task HEAD, otherwise `--no-ff`; a repo without configured `user.name`/`user.email` gets a command-scoped `-c` fallback without touching any Git config. Conflicts are aborted (`git merge --abort`) before returning, preserving the Worker branch/worktree and surfacing `conflictFiles`; dependent tasks and validation stay blocked. A dependent task dispatched later branches from the advanced integration HEAD.
   - **`write_scopes` enforcement (P0-7)**: plan-time validation rejects concurrent worktree tasks whose scopes overlap (equal, parent/child, or repo-wide `.`/`*`) and tells the Lead to split scopes or serialize with `blocked_by`. Integration re-checks every commit and the full range with `git diff-tree`/`git diff -M -C` over added/modified/deleted/renamed/copied paths; violations mark the task `out_of_scope`, record `scopeViolation.violatingPaths`, exclude it from integration, and block dependents/validation.
   - **Ignored-file policy (P0-6)**: `summarizeWorktreeState` splits ignored entries into `disposableIgnored` (reproducible build/dependency/cache artifacts such as `node_modules`, `coverage`, `dist`, `.next`, `__pycache__`, `.venv`, `target`, `*.pyc`) and `unknownIgnored`. Disposable caches never block integration, validation, or cleanup; unknown ignored local data (`.env.local`, `local.db`, custom files) is reported distinctly and preserved by automatic cleanup (fail closed).
   - **Milestone progression gate**: `readyTasksOf` and explicit `mission_dispatch` reject tasks whose milestone is locked. Milestone `k+1` unlocks only after milestone `k` has `status = "validated"` (both validators in dual mode). `mission_validate` accepts `milestone_id`; by default it targets the next unvalidated milestone whose own tasks are complete.
   - **Targeted fix tasks**: after a `RETRY` or failed assertion, Lead calls `mission_add_fix_tasks` with fix tasks bound to the failing `assertion_ids` inside the same milestone. The tool enforces `write_scopes` overlap, the absolute 32-task cap, records `origin: "fix"` + `fixForAssertions`, and resets that milestone's validation so fixes cannot be sealed without re-validation. The Mission does not restart.
5. **Independent Dual Validator Gate (`P1-2`)**:
   - Once a milestone's Workers complete, Lead calls `mission_validate` (inline `candidate_report` or immutable snapshot from `report_path`).
   - **`validatorMode: "dual"` (default)** runs two independent validators that both inherit the single `validator` route unless optional `scrutinyValidator` / `userTestingValidator` overrides are configured:
     - **Scrutiny** (`validatorKind: "scrutiny"`) is a strict read-only code/diff, scope, contract-coverage and regression audit. It appends optional `knowledge_notes` to `knowledge.md`.
     - **User Testing** (`validatorKind: "user_testing"`) performs black-box behavioral verification inside the isolated integration worktree. `checkUserTestingTool` blocks all file-editing/writing, delegation and Goal tools, and permits only read-only tools plus bounded `bash`/`pwsh` verification commands that do not mutate Git/files or cross the worktree boundary. With no integration worktree (readonly-only mission) it falls back to the strict `checkReadonlyTool` profile. After completion the Host runs `git status --porcelain`; tracked mutations fail the round closed (`RETRY`), restore the worktree to the validated HEAD, and are reported with evidence.
   - Scrutiny runs first; if it fails or returns `RETRY`, User Testing is skipped to save tokens unless Lead explicitly requests `validator_kind: "user_testing"`. A milestone becomes `validated` only when both required validators passed for that milestone in dual mode. `single` mode preserves the previous one-validator behavior.
   - **Assertion-level evidence**: validators return `assertion_results` (`[{ id, status: "pass"|"fail"|"blocked", evidence }]`) and `knowledge_notes`. The evaluator is fail-closed: missing required assertions, duplicate/unknown IDs or empty evidence downgrades a pass to `RETRY`. Missions with zero contract assertions may return `[]`.
   - **Integration-bound validation**: when every completed worktree task is integrated, validators run with `cwd` = mission integration worktree and the prompt names the integration branch/HEAD; otherwise validation is refused unless `allow_unmerged: true` (diagnostic only). Each milestone PASS persists `validatedHeadSha` + `validatedPlanHash`; changes invalidate receipts.
   - **`report_path` containment**: the path must be absolute, inside the Lead workspace or Mission reports directory, use `.md`/`.txt`/`.json`/`.log`, contain no sensitive component (`/etc/passwd`, `~/.ssh`, `.env`, `credentials`, keys), and contain no symlink. Arbitrary host reads are rejected before any snapshot or child spawn.
   - Verdicts remain `PASS`, `PASS_WITH_NOTES`, `RETRY` via structured `outputSchema` or the strict trailing `MISSION_VERDICT:` fallback.
   - **Diagnostic runs mint no receipts**: `allow_unmerged: true` records evidence in the last validation, side states and history only. It cannot unlock the next milestone, and it can never authorize an ordinary seal.
   - **Cumulative final acceptance**: earlier milestone receipts never waive regressions. `mission_complete` requires every required assertion across all milestones to pass on the latest integrated HEAD and current `planHash`; otherwise it refuses and asks for re-validation.
   - **Attempt budget & escalation**: `maxValidationRounds` (default `3`, range `1–12`) counts `mission_validate` rounds. Each call reserves and persists **one attempt** before spawn even though dual runs two validators, so three full dual rounds remain possible. `ERROR`/timeout consumes the attempt but not a verdict round.
   - **Budget scope (`validationBudgetScope`)**: default `milestone` — every milestone carries its own allowance plus a separate bucket for the cumulative final validation, so a multi-milestone Mission is never starved by earlier rounds. `mission` keeps one shared allowance for the whole Mission. Budgets are persisted per bucket (state schema v4), so HMR/reload cannot refund spent rounds; legacy v3 snapshots seed the mission-wide bucket instead of gaining a fresh allowance.
   - At the cap of the *blocking* bucket, `mission_complete` opens an interactive escalation prompt to **accept & seal with warning** or **grant 1 extra validation round**; the grant is an absolute ceiling, never a compounding one.
   - **Diagnostic validation cannot seal**: `allow_unmerged: true` is recorded as diagnostic and never authorizes an ordinary seal.
   - **Single-shot settlement**: once a Worker/Validator settles by completion, timeout, or abort, a late result callback is ignored and cannot overwrite the settled state or reset `phase`/`attemptsRun`.
6. **Seal & Worktree Cleanup**:
   - `mission_complete` seals the Mission, removes clean/merged temporary worktrees (whose HEAD is an ancestor of the integration HEAD or Lead HEAD; preserving any worktree with uncommitted or unknown-ignored changes), completes the synced Goal UI item, and outputs the final report.
   - The temporary integration worktree checkout is removed at seal; the integration branch ref is preserved. If it is ahead of the Lead HEAD, the final message includes the exact `git merge <integration-branch>` handoff so you can fast-forward your checkout yourself.

## WebUI Surfaces

- **Composer Dock (`MissionDock`)**: compact live strip above the input box showing current phase, task progress (`done/total`), running Workers vs `maxWorkers`, validation rounds (`used/max`) with the active budget scope, client-ticked live durations while Workers or Validators run, and one-click **Pause / Resume**, **Rescue** (confirm-guarded when nothing is stuck), and **Board** actions. A completed Mission leaves a compact dismissible summary row instead of disappearing.
- **Mission Board (Right Sidebar & Session Header)**: collapsible sections with an `All` / `Running` / `Problems` task filter; task cards show mode, assigned model (full route tooltip), `@worker`, branch, integration status (`integrated` / `conflict (N files)` / `out_of_scope (N files)`), short commit SHA, live duration and a **Report** button for the Worker's full report; milestone pills with status, task counts, per-milestone budget (`attempts/max`) and dual Scrutiny/User Testing verdicts; last Validator verdict with its **blockers** and **notes** and a **verdict report** button, plus **validation history** rows (round/attempt, kind, route, verdict, short head SHA, duration, per-round report); **assertion evidence** with `PASS`/`FAIL`/`BLOCKED`/`PENDING` badges and evidence text; an **Integration** section limited to the branch name, `base → head` short SHAs and conflicting / out-of-scope task ids (no diffs, no copy-command buttons); kept-worktree notices. Host-reported usage is shown only when present.
- **Session Sidebar Badge**: compact status dot on left-sidebar sessions with an active or paused Mission.
- **`/mission` Command Palette**: typing bare `/mission` opens a searchable action menu (`status`, `models`, `board`, `history`, `worktrees`, `pause`, `resume`, `rescue`, and `clear` with built-in confirmation).

## Module architecture (`P1-5`)

`index.js` is a clean Cordis entry (`apply`, `inject`, `Config`, session projection definition, re-exports) and stays well under 800 lines. Implementation modules:

| Module | Responsibility |
|---|---|
| `controller.js` | Controller factory, per-session state maps, atomic persistence, job lifecycle/deadlines, integration/lineage, seal, module wiring |
| `plan-review.js` | Plan validation, plan-review markdown/card, bounded `ask()` + `reviewTimeoutMs` + `inFlightReview` self-heal, durable approval, Teams sync, Goal re-approval |
| `projection.js` | WebUI wire view (task timing/commit/integration metadata, milestones, contracts, validation history), Goal UI and Agent Teams sync |
| `commands.js` | `/mission` parse/handlers including history and resume-by-id |
| `worker-runner.js` | Worker Pool dispatch/failover, isolated worktrees, lineage, deadlines, settlement |
| `validation.js` | Validator modes/kinds, strict verdict parsing, assertion contract, Scrutiny → User Testing chain with `validatingStarting` held across the handoff |
| `history.js` | Atomic bounded `missions-index.json` receipts and lookup helpers |
| `contract.js`, `artifacts.js`, `guard.js`, `integration.js`, `worktree.js`, `state.js`, `models.js`, `pool.js`, `dispatch.js`, `tools.js`, `util.js` | Milestones/assertions, artifacts, guards, Git integration, state, routing/pool, schemas, shared helpers |

Every production `.js` module is registered in `package.json` `files`/`exports`.

## `/mission` Commands

| Command | Behavior |
|---|---|
| `/mission <objective>` | Start a new Mission in WebUI |
| `/mission plan <objective>` | Explicitly start a new Mission (useful when the objective begins with a subcommand word) |
| `/mission` / `/mission status` | Show live phase, task progress, active Workers/Validators, validation rounds, and role routes |
| `/mission models` | Inspect `lead`, `worker`, `validator` routes, runtime settings, and live LLM preflight checks |
| `/mission board` | Show the Agent Teams Shared Tasks board |
| `/mission history [limit]` | List recent missions from `missions-index.json` (default 20, max 100): short id, title/objective, phase, milestone/task counts, last verdict, integration branch, update time |
| `/mission resume` | Resume dispatching on a paused Mission in the current session |
| `/mission resume <missionId>` | Restore a paused/executing/planning/validating mission from history into this session: in-progress tasks reset to pending, stale worker names cleared, worktrees/integration/artifacts preserved. A completed mission prints its historical summary without mutation. Refuses if the current session already has an open Mission (clear it or resume in its original session) |
| `/mission worktrees` | Inspect managed Git worktrees, branches, and any worktrees preserved with unmerged changes |
| `/mission pause` / `/mission resume` | Pause or resume dispatching new Workers/Validators |
| `/mission rescue` | Recover a Mission stuck in an unconfirmed stopping or orphaned state |
| `/mission gc --prune-kept` | Garbage-collect stale managed worktrees (`--prune-kept` also removes preserved worktrees with unmerged changes) |
| `/mission clear` | Clear the current Mission state and remove clean temporary worktrees |
| `/mission clear --force` | Force-clear the current Mission even if active or unconfirmed stopping jobs must be aborted |

> `/mission start` and `/mission confirm` are retired and always return an explanatory error. Workers/Validators can only be admitted from an approved plan via `mission_dispatch` / `mission_validate`.

## Configuration (`Plugins → Mission pilot → Configure`)

Model dropdowns are populated live from `remote.session.modelCatalog()` and stay synchronized across adapter/model updates and connection resets:

| Field | Description |
|---|---|
| `lead` | Optional. Leave empty to keep the current session model; when set, `/mission <objective>` switches the Lead session automatically. |
| `worker` | Optional fallback. Model & reasoning effort for parallel Workers when `workerPool` is empty (inherits from `lead` if empty). |
| `workerPool` | Optional ordered Worker model tiers (`provider`, `model`, optional `reasoningEffort`, `weight` `0–32`). Array order is priority; `0` pauses a tier. Empty `[]` preserves the single `worker`/`lead` behavior. |
| `workerPoolMode` | `weighted` (default) distributes slots proportionally to weight with Largest Remainder + priority tie-break; `priority` fills each tier quota in order and distributes overflow proportionally. |
| `validator` | Optional. Model & reasoning effort for the independent Validator (inherits from `lead` if empty). |
| `validatorMode` | `dual` (default) runs Scrutiny + User Testing and validates a milestone only when both pass; `single` keeps one validator. |
| `scrutinyValidator` | Optional override for the Scrutiny validator (inherits the primary `validator` route when empty). |
| `userTestingValidator` | Optional override for the User Testing validator (inherits the primary `validator` route when empty). |
| `maxWorkers` | Upper concurrency ceiling (`1–8`, default `2`). Lead dynamically chooses `1..maxWorkers` per Mission. |
| `maxValidationRounds` | Validation rounds per budget unit (`1–12`, default `3`). A dual round still counts as one attempt; `ERROR`/timeout consumes an attempt without a verdict round. |
| `validationBudgetScope` | `milestone` (default) gives every milestone its own allowance; `mission` keeps one shared allowance for the whole Mission. |
| `enforceSessionModelPolicy` | Default `false`. DSH does not apply `subagent/model-selection-policy` to Host-selected `startActivation` routes, so enforcing a stale allowlist here can silently disable valid Worker Pool tiers. Enable it to fail closed on any route outside the session allowlist. |

The **Advanced** pane also shows the profile's **session model allowlist** (read from `@deepseek-ai/dsh-tool-subagent/model-selection-settings`) with the routes authorized for child agents, and warns when a Validator route collides with an enabled Worker Pool model (self-review bias).

### Advanced settings (collapsible section)

| Field | Default | Range / Behavior |
|---|---|---|
| `workerTimeoutMs` | `1,200,000` (20 min) | `60,000–7,200,000` ms, or `0` to disable |
| `validatorTimeoutMs` | `600,000` (10 min) | `60,000–7,200,000` ms, or `0` to disable |
| `reviewTimeoutMs` | `1,800,000` (30 min) | `60,000–86,400,000` ms; how long the plan approval card waits (`0` = wait forever). On expiry the plan stays in planning and can be proposed again |
| `disposeGraceMs` | `15,000` (15 s) | `5,000–120,000` ms graceful shutdown window on unload/reload |
| `autoEnableTeams` | `true` | Automatically enable Agent Teams on the Lead session |
| `stateTtlDays` | `14` | `0–365` days to retain completed Mission state files (`0` disables auto-cleanup) |

## Storage, Persistence & Requirements

- **Storage path (`DSH_HOME`)**: Session state is persisted under `$DSH_HOME/storages/mission-pilot/sessions/` (default `~/.dsh/storages/mission-pilot/sessions/`) and managed Git worktrees under `$DSH_HOME/storages/mission-pilot/worktrees/`. Active Mission state survives plugin HMR reloads when editing settings mid-mission.
- **Mission history index (`P1-6`)**: `$DSH_HOME/storages/mission-pilot/missions-index.json` stores the latest 100 lightweight receipts (`missionId`, `sessionId`, title/objective, phase, timestamps, milestone/task counts, integration branch/head, last verdict, attempts/rounds, final summary). Updates are non-blocking on create/approve/pause/resume/validation/complete/clear; writes are atomic (`temp + rename`, `0o600`), and completed/cleared entries remain as receipts. `/mission history` and `/mission resume <id>` read this index, then hydrate the original session snapshot.
- **Mission directory (`P1-3`)**: each session keeps `sessions/<sanitized-session>/mission/` with `plan.md` (approved plan, milestones, tasks, dependencies, scopes, `planHash`, `approvedAt`), `validation-contract.md` (assertions, verifiers, hints, latest status/evidence), `tasks.json` (live task/milestone/route/commit/integration summary), `knowledge.md` (durable Lead/Scrutiny notes, 64 KB cap, oldest dropped) and `reports/` (mirrored immutable candidate snapshots, full Worker output `worker-<taskId>-a<attempt>.md`, and one readable Validator verdict per round `validator-r<round>-a<attempt>.md`). The WebUI opens those files through the read-only artifact route, which accepts only `worker-*`, `candidate-*` and `validator-*` `.md` names. The directory is `0o700`; files are written atomically with `0o600`. Worker/Scrutiny/User Testing guard allowlists include this directory so prompts can point at artifacts instead of duplicating the plan inline. It is removed by `/mission clear` and TTL GC together with session state.
- **Git ≥ 2.36 requirement**: Tasks using `mode: "worktree"` require **Git ≥ 2.36** and a Git repository with at least one HEAD commit. Pure analysis/review tasks using `mode: "readonly"` do not require Git.
- **Host-side `git` execution**: Worktree provisioning, inspection, and cleanup invoke `git` directly on the **DSH Host** process (outside child subagent sandboxes) using strict path containment checks.
