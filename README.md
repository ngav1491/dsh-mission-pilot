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
   - Plans may declare **milestones** (`[{ id, title, description? }]`) and a **validation contract** (`assertions: [{ id, description, milestone_id?, verify_hint?, required?, verifier? }]`). Each task can bind `milestone_id` and `assertion_ids`. Omitting both keeps small missions 100% backward compatible: a single default milestone `M1` is synthesized and all tasks bind to it.
   - Milestones form a one-way DAG: a task in milestone `k+1` may depend on milestone `k`, never the reverse. Later milestones do not become dispatchable until the previous milestone is **validated**.
   - Click **Approve** to record an immutable approval binding (`planHash` SHA-256 covering milestones + contract + tasks, `approvedAt`, monotonic `planVersion`) and start execution. The **Agent Teams** Shared Tasks board is populated best-effort afterwards, so a board error cannot discard an approval you already made.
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
   - **Ignored-file policy**: `.gitignore`d build/dependency caches (`node_modules`, `coverage`, `dist`, `.next`, `__pycache__`, `.venv`, …) never block integration, validation, or cleanup. Unknown ignored local data (`.env.local`, `local.db`, custom ignored files) is still reported separately and preserved by automatic cleanup.
   - **Milestone progression gate**: tasks in a later milestone stay out of `ready`/`mission_dispatch` until every earlier milestone has `status = "validated"`. `mission_validate` can target a specific `milestone_id`, or defaults to the next unvalidated milestone whose own tasks are complete.
5. Once a milestone's Workers finish, Lead calls `mission_validate` to run the independent validation gate:
   - **Dual independent validators (`validatorMode: "dual"`, default)**: **Scrutiny** performs a strict read-only code/diff and contract audit, then **User Testing** verifies behavior black-box inside the isolated integration worktree. Both inherit the single `validator` route unless `scrutinyValidator` / `userTestingValidator` are overridden in Advanced Settings.
   - Scrutiny runs first. If it returns `RETRY`/fails, User Testing is skipped to avoid burning tokens (unless Lead explicitly requests `validator_kind: "user_testing"`). A milestone is `validated` only when **both** validators passed for that milestone in dual mode; `single` mode keeps the previous one-validator behavior.
   - Validators return structured JSON via DSH **`outputSchema`**: `verdict` (`PASS`, `PASS_WITH_NOTES`, `RETRY`), `summary`, `blockers`, `notes`, plus `assertion_results` (`[{ id, status: "pass"|"fail"|"blocked", evidence }]`) and `knowledge_notes`. The assertion evaluator is **fail-closed**: missing required assertions, duplicate/unknown IDs, invalid status or empty evidence downgrade a passing verdict to `RETRY`. Missions with no declared assertions may return `assertion_results: []`.
   - **User Testing isolation**: the validator may run bounded read-only verification commands (`bash`/`pwsh` only) in the integration worktree; all file-editing, delegation, Goal, destructive Git/remote and filesystem-boundary commands are blocked by `checkUserTestingTool`. When no integration worktree exists (readonly-only mission) it falls back to the strict read-only guard. After User Testing, the Host runs `git status --porcelain` and, if any tracked file was mutated, fails the round closed, restores the worktree to the validated HEAD, and forces `RETRY`.
   - When every completed worktree task is integrated, validators run **inside the integration worktree** so they see the merged code; otherwise they refuse (unless `allow_unmerged: true`). Each milestone PASS is bound to `validatedHeadSha` + `validatedPlanHash`; if the integrated SHA or plan hash changes afterwards, receipts are invalidated and `mission_complete` refuses an ordinary seal until re-validation.
   - `candidate_report` can be inline (bounded) or a `report_path` resolved into an immutable snapshot. `report_path` must be absolute, inside the Lead workspace or Mission reports directory, use `.md`/`.txt`/`.json`/`.log`, contain no sensitive component (`/etc/passwd`, `~/.ssh`, `.env`, credentials/keys), and contain no symlink; arbitrary host reads are rejected.
   - **Cumulative final acceptance**: earlier milestone receipts are never waivers for a regression. `mission_complete` requires every required assertion across all milestones to have passed on the latest integrated HEAD and current `planHash`.
   - **Targeted fix tasks**: after a `RETRY`/failed assertion, Lead calls `mission_add_fix_tasks` with `assertion_ids` inside the failing milestone. Fix tasks respect `write_scopes` overlap, count against the absolute 32-task cap, are recorded with `origin: "fix"` + `fixForAssertions`, and reset that milestone's validation so a re-validation is mandatory. The whole Mission does not need to restart.
   - Validation has an **attempt budget** (`maxValidationRounds`, default `3`). Each `mission_validate` call reserves and persists **one attempt** before spawn, even though a dual round runs two validators, so three full dual rounds remain possible before escalation. `ERROR`/timeout consumes the attempt but not a verdict round. With `validationBudgetScope: "milestone"` (default) the budget is tracked **per milestone** (plus a separate bucket for the cumulative final validation), so a multi-milestone Mission is never starved by earlier rounds; `"mission"` keeps one shared allowance. Hitting the cap of the *blocking* bucket triggers an interactive escalation card on `mission_complete` to either **seal with warning** or **grant 1 extra validation round** (an absolute ceiling, never a compounding one).
   - A diagnostic validation with `allow_unmerged: true` is recorded as evidence only: it **never** mints a milestone/cumulative receipt (so it cannot open the next milestone or hide the seal gate), it can never authorize an ordinary seal, and the Host still requires a clean integrated PASS — or your explicit confirmation of a warning seal at the escalation card.
6. `mission_complete` seals the Mission, removes clean/merged temporary worktrees (preserving any with unmerged or unknown-ignored changes), completes the synced Goal UI item, and delivers the final verified report. The temporary integration checkout is removed while the integration branch ref is preserved; if it is ahead of your Lead HEAD, the final message includes the exact `git merge <integration-branch>` handoff. Terminal job settlement is single-shot: a late Worker/Validator result arriving after timeout or abort cannot overwrite the settled state.

## WebUI Surfaces

- **Input Dock (`MissionDock`)**: live phase badge, task progress (`done/total`), running Workers vs `maxWorkers`, validation rounds (`used/max`) with the active budget scope, live task durations while Workers run, and quick **Pause / Resume**, **Rescue** (confirm-guarded when nothing is stuck), and **Board** triggers. A completed Mission leaves a compact, dismissible summary row instead of vanishing.
- **Mission Board (Right Sidebar & Session Header)**: collapsible sections with a task filter (`All` / `Running` / `Problems`); task cards show **mode**, assigned model (full route tooltip), `@worker`, branch, integration status (`integrated` / `conflict (N files)` / `out_of_scope (N files)`), short commit SHA (`integratedHead` or Git HEAD), live duration, and a **Report** button that opens the Worker's full report; **milestone progress pills** with status, task counts, per-milestone budget (`attempts/max`) and separate Scrutiny / User Testing verdicts; last Validator verdict with its **blockers** and **notes**, a **verdict report** button, plus an expandable **validation history** (round/attempt, kind, route, verdict, short head SHA, duration, per-round report); **assertion evidence list** with `PASS` / `FAIL` / `BLOCKED` / `PENDING` badges and concise evidence; an **Integration** section that shows only the branch name, `base → head` short SHAs and conflicting / out-of-scope task ids (no diffs and no copy-command buttons); kept-worktree notices. Token usage is shown only when the host actually reports it — never fabricated.
- **Session List Indicator**: compact dot badge on left-sidebar sessions with an active or paused Mission.
- **`/mission` command chip**: typing `/mission` (Tab to accept) inserts the command and lets you type an objective or subcommand in the normal composer; the Board's empty state and quick actions surface `models`, `worktrees`, and `history` for discovery.

## Commands

| Command | Behavior |
|---|---|
| `/mission <objective>` | Start a new WebUI Mission |
| `/mission plan <objective>` | Explicitly start a new Mission (when objective starts with a subcommand keyword) |
| `/mission` / `/mission status` | Show live phase, task progress, running Workers/Validators, validation rounds, and role routes |
| `/mission models` | Show configured role routes, runtime settings, validation budget scope, the session model allowlist, and live LLM preflight diagnostics (with actionable remediation for policy-denied routes) |
| `/mission board` | Show the current session's Agent Teams Shared Tasks board |
| `/mission history [limit]` | List recent missions from the durable `missions-index.json` (default 20, max 100) with phase, milestone/task counts, last verdict, integration branch and update time |
| `/mission resume` | Resume dispatching on a paused Mission in the current session |
| `/mission resume <missionId>` | Restore a paused/executing/planning/validating mission from history into this session (in-progress tasks reset to pending, stale worker names cleared, worktrees/integration/artifacts preserved); a completed mission prints its full summary instead of being mutated. Refuses if this session already has an open Mission |
| `/mission worktrees` | Inspect managed Git worktrees, branches, and unmerged changes |
| `/mission rescue` | Recover a Mission stuck in an unconfirmed stopping or orphaned state |
| `/mission gc --prune-kept` | Garbage-collect stale managed worktrees (`--prune-kept` also removes preserved unmerged worktrees) |
| `/mission clear` | Clear current Mission state and remove clean temporary worktrees |
| `/mission clear --force` | Force-clear current Mission state even when active or stopping jobs must be aborted |

> `/mission start` and `/mission confirm` are **retired**. They no longer dispatch anything; Workers/Validators can only be admitted from an approved plan through `mission_dispatch` / `mission_validate`.

## Module architecture

`index.js` is a small Cordis entry (`apply`, `inject`, `Config`, projection definition, re-exports). The implementation is decomposed into cohesive modules that are independently unit-tested:

| Module | Responsibility |
|---|---|
| `controller.js` | Controller factory: per-session state, atomic persistence, job lifecycle/deadlines, integration & lineage, completion/seal, module wiring |
| `plan-review.js` | Plan proposal validation, plan-review markdown/card, bounded `ask()` + `reviewTimeoutMs` + orphaned `inFlightReview` self-heal, durable approval, Teams sync, Goal re-approval |
| `projection.js` | `buildMissionWireView` (WebUI projection incl. task timing/commit/integration metadata), milestone pills, Goal UI and Agent Teams sync helpers |
| `commands.js` | `/mission` parser and handlers, status/models/board/history/rescue/gc/clear/resume |
| `worker-runner.js` | Prioritized Worker Pool dispatch, tier failover, isolated worktrees, lineage, deadlines, result settlement |
| `validation.js` | Validator mode/kind resolution, structured assertion contract, strict verdict parsing, and the Scrutiny → User Testing run chain (`validatingStarting` held across the handoff) |
| `history.js` | Atomic bounded `missions-index.json` receipts + history/resume lookup helpers |
| `contract.js` / `artifacts.js` / `guard.js` / `integration.js` / `worktree.js` / `state.js` / `models.js` / `pool.js` / `dispatch.js` / `tools.js` / `util.js` | Milestones/assertions, durable artifacts, tool guards, Git integration, state store, routing, pool allocation, tool schemas, shared helpers |

All production modules are listed in `package.json` `files` and exposed through `exports`, so an installed bundle never misses a runtime module.

The WebUI client is generated: `client-src/` holds the factory body split into ordered parts, and `npm run build:client` assembles them into the single `client.js` module that DSH WebUI loads (no bundler, no dependencies). `npm run check:client` — and `test/client-build.test.js` — fail when the committed bundle drifts from its sources.

## Configuration (`Plugins → Mission pilot → Configure`)

Provider, model, and reasoning effort dropdowns are populated live from `remote.session.modelCatalog()` with English & Vietnamese localization:

- `lead` — optional; when set, `/mission <objective>` automatically switches the root session via `agent.model.select(...)`. Leave empty to keep the active session route.
- `worker` — optional; fallback model & reasoning effort for Workers when `workerPool` is empty (inherits from `lead` if omitted).
- `workerPool` — optional ordered list of Worker model tiers (`#1`, `#2`, …), each with `provider`, `model`, optional `reasoningEffort`, and `weight` (`0–32`; `0` pauses a tier). Empty `[]` keeps the legacy single `worker`/`lead` route.
- `workerPoolMode` — `weighted` (default, proportional Largest Remainder allocation with priority tie-break) or `priority` (fill tier #1 quota first, then #2, …; overflow distributed proportionally).
- `validator` — optional; model & reasoning effort for the independent Validator gate (inherits from `lead` if omitted).
- `validatorMode` — `dual` (default; Scrutiny **and** User Testing, milestone passes only when both pass) or `single` (one validator, previous behavior).
- `scrutinyValidator` / `userTestingValidator` — optional overrides for the two dual validators; empty inherits the primary `validator` route. Advanced Settings shows a non-blocking warning when a validator route matches a Worker Pool model.
- `maxWorkers` — upper concurrency ceiling (`1–8`, default `2`); Lead dynamically chooses `1..maxWorkers`.
- `maxValidationRounds` — validation budget per budget unit (`1–12`, default `3`). One `mission_validate` call reserves exactly one attempt even when dual mode runs two validators, and `ERROR`/timeout consumes an attempt without producing a verdict round.
- `validationBudgetScope` — `milestone` (default: every milestone carries its own allowance, so validating `M1` never spends `M2`'s rounds) or `mission` (one shared allowance for the whole Mission, the pre-0.4 behavior).
- `enforceSessionModelPolicy` — default `false`. DSH only applies `subagent/model-selection-policy` to the model-facing `subagent` tool, not to the explicit routes Mission passes to `subagents.startActivation`, so enforcing a (possibly stale) session allowlist here would silently disable valid Worker Pool tiers. Leave it off to keep configured routes usable (the plan card still lists them as advisories); turn it on to hard-fail any route outside the session allowlist before dispatch — including the DSH state where **no allowlist is recorded** (parent route only) and routes inherited from a configured `lead`.
- **Advanced (collapsible)**:
  - `workerTimeoutMs` — per-Worker timeout in ms (`60,000–7,200,000`, default `1,200,000`; `0` disables).
  - `validatorTimeoutMs` — per-Validator timeout in ms (`60,000–7,200,000`, default `600,000`; `0` disables).
  - `reviewTimeoutMs` — how long the plan approval card waits for you (`60,000–86,400,000`, default `1,800,000` = 30 min; `0` waits forever). When it elapses the plan stays in planning and can be proposed again.
  - `disposeGraceMs` — shutdown grace period in ms (`5,000–120,000`, default `15,000`).
  - `autoEnableTeams` — auto-enable Agent Teams on start/dispatch (default `true`).
  - `stateTtlDays` — retention days for completed Mission state files (`0–365`, default `14`; `0` disables).

  The Advanced pane also shows the profile's **session model allowlist** (read from `@deepseek-ai/dsh-tool-subagent/model-selection-settings`) with the exact routes authorized for child agents, plus a warning when a Validator route collides with an enabled Worker Pool model (self-review bias).

## Storage, Persistence & Requirements

- **Storage (`DSH_HOME`)**: Persisted per session under `$DSH_HOME/storages/mission-pilot/sessions/` (default `~/.dsh/storages/mission-pilot/sessions/`) and managed worktrees under `$DSH_HOME/storages/mission-pilot/worktrees/`. Open Mission state survives plugin HMR reloads.
- **Mission history index (`P1-6`)**: `$DSH_HOME/storages/mission-pilot/missions-index.json` keeps the latest **100** lightweight receipts, updated non-blocking on creation/approval/pause/resume/validation/complete/clear. The file is written atomically (`temp + rename`, `0o600`) and completed/cleared entries are preserved as history receipts for `/mission history` and `/mission resume <id>`.
- **Mission directory (`P1-3`)**: each session also keeps `sessions/<sessionKey>/mission/` (`plan.md`, `validation-contract.md`, `tasks.json`, `knowledge.md`, `reports/`), created `0o700` with atomic `0o600` files. `reports/` holds immutable candidate snapshots, the full Worker output (`worker-<taskId>-a<attempt>.md`) and one readable Validator verdict per round (`validator-r<round>-a<attempt>.md`); the WebUI opens them through the read-only artifact route (`worker-*`, `candidate-*`, `validator-*` `.md` only). Workers and both validators may read it directly (their guard allowlists this directory), so prompts point at durable artifacts instead of repeating everything inline. Scrutiny/User Testing `knowledge_notes` are appended to `knowledge.md` (capped at 64 KB, oldest entries dropped first). The directory is removed on `/mission clear` and TTL garbage collection.
- **Git ≥ 2.36**: Required for `mode: "worktree"` tasks (along with at least one HEAD commit). `mode: "readonly"` tasks do not require Git.
- **Host-side `git` execution**: Managed worktree creation, inspection, and cleanup run `git` on the DSH Host process outside child subagent sandboxes.
