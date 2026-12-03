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
   - Click **Approve** to record your approval durably and start execution. The **Agent Teams** Shared Tasks board is populated best-effort afterwards, so a board error cannot discard an approval you already made.
   - Click **Request changes** to dismiss the card and reply with requested edits directly in the regular chat composer *(DSH's `PlanReviewPanel` has no inline feedback box on the card itself)*.
4. Lead dispatches ready tasks via `mission_dispatch`:
   - `maxWorkers` (`1–8`, default `2`) is an **upper ceiling** — Lead dynamically scales between `1..maxWorkers` based on task complexity and can also pass `limit` (`1..maxWorkers`) on `mission_dispatch` to cap an individual wave.
   - When a **Worker Pool** is configured, each dispatched Worker is assigned to one of its prioritized model tiers (`weighted` share or `priority` quota). A tier rejected by the provider is marked degraded for the Mission and the task fails over to the next healthy tier; worktree/abort errors never trigger failover.
   - Read-only tasks (`mode: "readonly"`) run directly in the workspace without Git worktrees and are enforced read-only at runtime via DSH **`ToolsService.guard`**.
   - Code-editing tasks (`mode: "worktree"`) automatically receive isolated linked Git worktrees managed outside your checkout so `git status` stays clean.
5. Once all Workers finish, Lead calls `mission_validate` to run an independent **Validator** on the `validator` route (also guarded read-only via `ToolsService.guard`):
   - Validator returns structured JSON output via DSH **`outputSchema`** with verdict `PASS`, `PASS_WITH_NOTES`, or `RETRY`.
   - `PASS` and `PASS_WITH_NOTES` allow sealing without unnecessary retry loops; `RETRY` triggers targeted follow-up fixes.
   - Validation is capped at **3 rounds** by default; hitting the cap triggers an interactive escalation card on `mission_complete` to either **seal with warning** or **grant 1 extra validation round**.
6. `mission_complete` seals the Mission, removes clean/merged temporary worktrees (preserving any with unmerged changes), completes the synced Goal UI item, and delivers the final verified report.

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
