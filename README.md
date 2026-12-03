# Mission pilot (`@local/dsh-mission-pilot`)

Interactive WebUI Mission orchestration bundle for DeepSeek Harness (DSH): **Lead → Interactive Plan Review Card → Parallel Workers (`readonly` or auto-managed Git worktrees) → Independent Validator Gate → Seal & Cleanup**.

## How it works on DSH WebUI

1. Open a root session on your project directory in DSH WebUI and run:
   ```
   /mission <any objective>
   ```
2. Mission Pilot automatically enables **Agent Teams** for the root session, switches the Lead session to the configured `lead` route (if set), and starts Lead analysis.
3. Lead inspects the codebase/scope and calls `mission_propose_plan`, presenting a native **Plan Review Card** (`userQuestions` with `plan-review` intent) directly inside the WebUI chat.
4. Click **`Duyệt & Chạy Mission`** on the card:
   - Shared tasks and dependencies are automatically created on the **Agent Teams** board.
   - Read-only/evaluation tasks (`mode: "readonly"`) run directly in the workspace without creating unnecessary Git worktrees.
   - Code-editing tasks (`mode: "worktree"`) automatically receive isolated linked Git worktrees managed outside your checkout so `git status` stays clean.
   - Workers run in parallel up to `maxWorkers` (`1..8`) using `delivery: 'parent'` so completed results automatically wake the Lead turn on WebUI.
5. Once all Workers finish, Lead calls `mission_validate` to run an independent **Validator** subagent on the configured `validator` route.
   - On `MISSION_VERDICT: RETRY`, Lead dispatches targeted follow-up fixes and re-validates.
   - On `MISSION_VERDICT: PASS`, Lead calls `mission_complete` to seal the Mission, safely remove clean/merged temporary worktrees (preserving any with unmerged changes), and deliver the final verified report.

## Commands

| Command | Behavior |
|---|---|
| `/mission <objective>` | Starts a new WebUI Mission with interactive plan review, Worker orchestration, and Validator gate. |
| `/mission` | Shows the combined status overview, task progress, and live `lead` / `worker` / `validator` routes. |
| `/mission models` | Shows configured role routes, `maxWorkers`, and live LLM preflight diagnostics. |
| `/mission board` | Shows the current session's Agent Teams Shared Tasks board. |
| `/mission pause` / `resume` | Pauses or resumes dispatching new Workers/Validators. |
| `/mission clear` | Clears the current Mission state (when no child jobs are running) and cleans up clean temporary worktrees. |

## Configuration (`Plugins → Mission pilot → Configure`)

Provider, model, and reasoning effort dropdowns are populated live from `remote.session.modelCatalog()`:
- `lead` — optional; when set, `/mission <objective>` automatically switches the root session via `agent.model.select(...)`. Leave empty to keep the active session route.
- `worker` — optional; model & reasoning effort for Workers (inherits from `lead` if omitted).
- `validator` — optional; model & reasoning effort for the independent Validator (inherits from `lead` if omitted).
- `maxWorkers` — integer `1..8` (default `2`).

## Persistence across HMR reloads

Mission plans, task progress, and validation results are persisted per session under `~/.dsh/storages/mission-pilot/sessions/`, surviving plugin HMR reloads when updating model configuration mid-mission.
