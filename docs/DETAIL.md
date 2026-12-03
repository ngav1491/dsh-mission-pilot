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
   - Lead inspects the relevant scope using read-only tools and calls `mission_propose_plan` to present DSH's native **Plan Review Card** (`userQuestions` with `plan-review` intent) displaying the task breakdown, dependencies, modes, and active `Lead / Worker / Validator` routes.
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
5. **Independent Validator Gate (`outputSchema`, `PASS_WITH_NOTES`, Attempt Budget)**:
   - Once all Workers complete, Lead calls `mission_validate` (inline `candidate_report` or immutable snapshot from `report_path`) to run an independent **Validator** on the `validator` model route (also protected by `ToolsService.guard` as read-only).
   - **Integration-bound validation**: when every completed worktree task is integrated, the Validator `cwd` is the mission integration worktree and its prompt carries the integration branch/HEAD; otherwise validation is refused unless `allow_unmerged: true` (diagnostic only). The PASS verdict persists `validatedHeadSha` and `validatedPlanHash`; once the integration HEAD or plan hash changes, the prior PASS is invalidated and an ordinary `mission_complete` refuses until re-validation.
   - **`report_path` containment**: the path must be absolute, inside the Lead workspace or Mission reports directory, use `.md`/`.txt`/`.json`/`.log`, contain no sensitive component (`/etc/passwd`, `~/.ssh`, `.env`, `credentials`, keys), and contain no symlink. Arbitrary host reads are rejected before any snapshot or child spawn.
   - Validator emits structured verification output via DSH **`outputSchema`** with verdict:
     - **`PASS`** — all acceptance criteria verified with evidence; ready to seal.
     - **`PASS_WITH_NOTES`** — core criteria verified with only minor non-blocking notes; Lead incorporates notes and seals without opening an unnecessary retry loop.
     - **`RETRY`** — concrete blockers remain; Lead dispatches targeted fixes and re-validates.
   - **Attempt budget & escalation**: `maxValidationRounds` (default `3`) bounds validation **attempts**, not just completed rounds. Each attempt is reserved and persisted before the Validator spawns, so `ERROR`, timeout, abort, and crash/HMR attempts all consume the budget and cannot loop forever. At the cap, `mission_complete` opens an interactive escalation prompt to **accept & seal with warning** or **grant 1 extra validation round**.
   - **Diagnostic validation cannot seal**: `allow_unmerged: true` is recorded as a diagnostic run and never authorizes an ordinary seal. Integrate cleanly and pass a normal validation, or explicitly confirm the warning seal at the escalation prompt.
   - **Single-shot settlement**: once a Worker/Validator settles by completion, timeout, or abort, a late result callback is ignored and cannot overwrite the settled state or reset `phase`/`attemptsRun`.
6. **Seal & Worktree Cleanup**:
   - `mission_complete` seals the Mission, removes clean/merged temporary worktrees (whose HEAD is an ancestor of the integration HEAD or Lead HEAD; preserving any worktree with uncommitted or unknown-ignored changes), completes the synced Goal UI item, and outputs the final report.
   - The temporary integration worktree checkout is removed at seal; the integration branch ref is preserved. If it is ahead of the Lead HEAD, the final message includes the exact `git merge <integration-branch>` handoff so you can fast-forward your checkout yourself.

## WebUI Surfaces

- **Composer Dock (`MissionDock`)**: compact live strip above the input box showing current phase, task progress (`done/total`), running Workers vs `maxWorkers`, validation rounds (`used/max`), and one-click **Pause / Resume**, **Rescue**, and **Board** actions.
- **Mission Board (Right Sidebar & Session Header)**: live task list (ID, status, mode, assigned `@worker`, Git branch), last Validator verdict & summary, and kept-worktree notices.
- **Session Sidebar Badge**: compact status dot on left-sidebar sessions with an active or paused Mission.
- **`/mission` Command Palette**: typing bare `/mission` opens a searchable action menu (`status`, `models`, `board`, `worktrees`, `pause`, `resume`, `rescue`, and `clear` with built-in confirmation).

## `/mission` Commands

| Command | Behavior |
|---|---|
| `/mission <objective>` | Start a new Mission in WebUI |
| `/mission plan <objective>` | Explicitly start a new Mission (useful when the objective begins with a subcommand word) |
| `/mission` / `/mission status` | Show live phase, task progress, active Workers/Validators, validation rounds, and role routes |
| `/mission models` | Inspect `lead`, `worker`, `validator` routes, runtime settings, and live LLM preflight checks |
| `/mission board` | Show the Agent Teams Shared Tasks board |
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
| `maxWorkers` | Upper concurrency ceiling (`1–8`, default `2`). Lead dynamically chooses `1..maxWorkers` per Mission. |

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
- **Git ≥ 2.36 requirement**: Tasks using `mode: "worktree"` require **Git ≥ 2.36** and a Git repository with at least one HEAD commit. Pure analysis/review tasks using `mode: "readonly"` do not require Git.
- **Host-side `git` execution**: Worktree provisioning, inspection, and cleanup invoke `git` directly on the **DSH Host** process (outside child subagent sandboxes) using strict path containment checks.
