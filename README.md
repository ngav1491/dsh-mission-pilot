# Mission pilot (`@local/dsh-mission-pilot`)

Interactive WebUI Mission orchestration bundle for DeepSeek Harness (DSH): **Lead → Native Plan Review Card → Dynamic Parallel Workers (`readonly` or auto-managed Git worktrees) → Independent Validator Gate → Seal & Cleanup**.

For full localized guides, see [docs/DETAIL.md](docs/DETAIL.md) (English) and [docs/DETAIL.vi.md](docs/DETAIL.vi.md) (Tiếng Việt).

## How it works on DSH WebUI

1. Open a root session on your workspace directory in DSH WebUI and run:
   ```
   /mission <any objective>
   ```
   *(Or `/mission plan <objective>` when the objective starts with a reserved subcommand name.)*
2. Mission Pilot automatically enables **Agent Teams** (when `autoEnableTeams` is `true`), switches the Lead session to the configured `lead` route (if set), attaches a synchronized **Goal UI** bar (without overwriting any existing user Goal), and starts Lead inspection.
3. Lead inspects the scope and calls `mission_propose_plan`, presenting DSH's native **Plan Review Card** (`PlanReviewPanel` via `userQuestions` `plan-review` intent):
   - Click **Approve** to record an immutable approval binding (`planHash` SHA-256, `approvedAt`, monotonic `planVersion`) and start execution. The **Agent Teams** Shared Tasks board is populated best-effort afterwards, so a board error cannot discard an approval you already made.
   - Click **Request changes** to dismiss the card and reply with requested edits directly in the regular chat composer *(DSH's `PlanReviewPanel` has no inline feedback box on the card itself)*.
   - While the plan is still in `planning`, the Lead is guard-blocked from mutating files, running shell commands, or delegating. Legacy `/mission start` and `/mission confirm` admission is retired: Workers can only start from an approved plan via `mission_dispatch`.
   - Editing the Mission objective through the **Goal UI** after approval revokes that approval (`approved=false`, `phase=planning`, `pendingReapproval=true`) while preserving worktrees/evidence; the Lead must re-propose and you must approve again before any dispatch or seal.
4. Lead dispatches ready tasks via `mission_dispatch`:
   - `maxWorkers` (`1–8`, default `2`) is an **upper ceiling** — Lead dynamically scales between `1..maxWorkers` based on task complexity and can also pass `limit` (`1..maxWorkers`) on `mission_dispatch` to cap an individual wave.
   - When a **Worker Pool** is configured, each dispatched Worker is assigned to one of its prioritized model tiers (`weighted` share or `priority` quota). A tier rejected by the provider is marked degraded for the Mission and the task fails over to the next healthy tier; worktree/abort errors never trigger failover.
   - Read-only tasks (`mode: "readonly"`) run directly in the workspace without Git worktrees and are enforced with a strict **`ToolsService.guard`** allowlist: only read-only inspection tools are permitted; every mutation, shell/terminal/Execute, delegation, MCP, and unknown tool is denied by default, and path arguments must stay inside the workspace without symlinks. If the host lacks `tools.guard`, Mission **fails closed** and refuses to spawn the read-only child.
   - Code-editing tasks (`mode: "worktree"`) automatically receive isolated linked Git worktrees managed outside your checkout so `git status` stays clean.
   - **Host-side integration (`mission_integrate`)**: completed worktree branches are merged serially in `blocked_by` order into a mission-owned integration branch (`mission/<mission>/integration`) and linked worktree under `$DSH_HOME/storages/mission-pilot/worktrees/`. Your Lead checkout is never merged into, reset, or checked out. A conflicting merge is aborted immediately, the Worker branch/worktree is preserved, conflicting files are surfaced, and dependent tasks stay blocked until the conflict is fixed. A dependent task dispatched after integration has advanced branches from the integrated HEAD (not a stale Lead HEAD).
   - **`write_scopes` enforcement**: at plan time, two concurrent worktree tasks whose scopes overlap (same path, parent/child directory, or repo-wide `.`/`*`) are rejected; serialize them with `blocked_by` instead. After each Worker, every added/modified/deleted/renamed/copied path across its commits is checked against the declared scopes. A violation is marked `out_of_scope`, surfaced with the exact paths, held out of integration, and blocks validation until fixed or re-planned.
   - **Ignored-file policy**: `.gitignore`d build/dependency caches (`node_modules`, `coverage`, `dist`, `.next`, `__pycache__`, `.venv`, …) never block integration, validation, or cleanup. Unknown ignored local data (`.env.local`, `local.db`, custom ignored files) is reported separately and preserved by automatic cleanup.
5. Once all Workers finish, Lead calls `mission_validate` to run an independent **Validator** on the `validator` route (also guarded read-only via `ToolsService.guard`):
   - When every completed worktree task is integrated, the Validator runs **inside the integration worktree** so it sees the merged code; otherwise it refuses (unless `allow_unmerged: true`). Each PASS is bound to `validatedHeadSha` + `validatedPlanHash`; if the integrated SHA or plan hash changes afterwards, the PASS is invalidated and `mission_complete` refuses an ordinary seal until re-validation.
   - `candidate_report` can be inline (bounded) or a `report_path` resolved into an immutable snapshot. `report_path` must be absolute, inside the Lead workspace or Mission reports directory, use `.md`/`.txt`/`.json`/`.log`, contain no sensitive component (`/etc/passwd`, `~/.ssh`, `.env`, credentials/keys), and contain no symlink; arbitrary host reads are rejected.
   - Validator returns structured JSON output via DSH **`outputSchema`** with verdict `PASS`, `PASS_WITH_NOTES`, or `RETRY`.
   - `PASS` and `PASS_WITH_NOTES` allow sealing without unnecessary retry loops; `RETRY` triggers targeted follow-up fixes.
   - Validation has an **attempt budget** (`maxValidationRounds`, default `3`). Each attempt is reserved and persisted **before** spawn, so `ERROR` and timeout verdicts consume the same budget as completed rounds and cannot loop forever. Hitting the cap triggers an interactive escalation card on `mission_complete` to either **seal with warning** or **grant 1 extra validation round**.
   - A diagnostic validation with `allow_unmerged: true` is recorded and can never authorize an ordinary seal; integrate cleanly and pass a normal validation first, or explicitly confirm the warning seal at the escalation card.
6. `mission_complete` seals the Mission, removes clean/merged temporary worktrees (preserving any with unmerged or unknown-ignored changes), completes the synced Goal UI item, and delivers the final verified report. The temporary integration checkout is removed while the integration branch ref is preserved; if it is ahead of your Lead HEAD, the final message includes the exact `git merge <integration-branch>` handoff. Terminal job settlement is single-shot: a late Worker/Validator result arriving after timeout or abort cannot overwrite the settled state.

## WebUI Surfaces

- **Input Dock (`MissionDock`)**: live phase badge, task progress (`done/total`), running Workers vs `maxWorkers`, validation rounds (`used/max`), and quick **Pause / Resume**, **Rescue**, and **Board** triggers.
- **Mission Board (Right Sidebar & Session Header)**: live task list (status, mode, `@worker`, branch), last Validator verdict & summary, and kept-worktree notices.
- **Session List Indicator**: compact dot badge on left-sidebar sessions with an active or paused Mission.
- **`/mission` Command Menu**: searchable popup for `status`, `models`, `board`, `worktrees`, `pause`, `resume`, `rescue`, and `clear` (with built-in confirmation).

## Commands

| Command | Behavior |
|---|---|
| `/mission <objective>` | Start a new WebUI Mission |
| `/mission plan <objective>` | Explicitly start a new Mission (when objective starts with a subcommand keyword) |
| `/mission` / `/mission status` | Show live phase, task progress, running Workers/Validators, validation rounds, and role routes |
| `/mission models` | Show configured role routes, runtime settings, and live LLM preflight diagnostics |
| `/mission board` | Show the current session's Agent Teams Shared Tasks board |
| `/mission worktrees` | Inspect managed Git worktrees, branches, and unmerged changes |
| `/mission pause` / `resume` | Pause or resume dispatching new Workers/Validators |
| `/mission rescue` | Recover a Mission stuck in an unconfirmed stopping or orphaned state |
| `/mission gc --prune-kept` | Garbage-collect stale managed worktrees (`--prune-kept` also removes preserved unmerged worktrees) |
| `/mission clear` | Clear current Mission state and remove clean temporary worktrees |
| `/mission clear --force` | Force-clear current Mission state even when active or stopping jobs must be aborted |

> `/mission start` and `/mission confirm` are **retired**. They no longer dispatch anything; Workers/Validators can only be admitted from an approved plan through `mission_dispatch` / `mission_validate`.

## Configuration (`Plugins → Mission pilot → Configure`)

Provider, model, and reasoning effort dropdowns are populated live from `remote.session.modelCatalog()` with English & Vietnamese localization:

- `lead` — optional; when set, `/mission <objective>` automatically switches the root session via `agent.model.select(...)`. Leave empty to keep the active session route.
- `worker` — optional; fallback model & reasoning effort for Workers when `workerPool` is empty (inherits from `lead` if omitted).
- `workerPool` — optional ordered list of Worker model tiers (`#1`, `#2`, …), each with `provider`, `model`, optional `reasoningEffort`, and `weight` (`0–32`; `0` pauses a tier). Empty `[]` keeps the legacy single `worker`/`lead` route.
- `workerPoolMode` — `weighted` (default, proportional Largest Remainder allocation with priority tie-break) or `priority` (fill tier #1 quota first, then #2, …; overflow distributed proportionally).
- `validator` — optional; model & reasoning effort for the independent Validator (inherits from `lead` if omitted).
- `maxWorkers` — upper concurrency ceiling (`1–8`, default `2`); Lead dynamically chooses `1..maxWorkers`.
- **Advanced (collapsible)**:
  - `workerTimeoutMs` — per-Worker timeout in ms (`60,000–7,200,000`, default `1,200,000`; `0` disables).
  - `validatorTimeoutMs` — per-Validator timeout in ms (`60,000–7,200,000`, default `600,000`; `0` disables).
  - `reviewTimeoutMs` — how long the plan approval card waits for you (`60,000–86,400,000`, default `1,800,000` = 30 min; `0` waits forever). When it elapses the plan stays in planning and can be proposed again.
  - `disposeGraceMs` — shutdown grace period in ms (`5,000–120,000`, default `15,000`).
  - `autoEnableTeams` — auto-enable Agent Teams on start/dispatch (default `true`).
  - `stateTtlDays` — retention days for completed Mission state files (`0–365`, default `14`; `0` disables).

## Storage, Persistence & Requirements

- **Storage (`DSH_HOME`)**: Persisted per session under `$DSH_HOME/storages/mission-pilot/sessions/` (default `~/.dsh/storages/mission-pilot/sessions/`) and managed worktrees under `$DSH_HOME/storages/mission-pilot/worktrees/`. Open Mission state survives plugin HMR reloads.
- **Git ≥ 2.36**: Required for `mode: "worktree"` tasks (along with at least one HEAD commit). `mode: "readonly"` tasks do not require Git.
- **Host-side `git` execution**: Managed worktree creation, inspection, and cleanup run `git` on the DSH Host process outside child subagent sandboxes.
