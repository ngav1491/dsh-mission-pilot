# Mission pilot (`@local/dsh-mission-pilot`)

Interactive WebUI Mission orchestration bundle for DeepSeek Harness (DSH): **Adaptive Lead Planning & Capability Curation → Native Plan Review Card → Isolated Parallel Workers (`readonly` or auto-managed Git worktrees + optional Agency Personas) → Dual Independent Validator Gate → Seal & One-Way `.mission/` Mirror**.

- **User guides**: [docs/DETAIL.md](docs/DETAIL.md) (English) · [docs/DETAIL.vi.md](docs/DETAIL.vi.md) (Tiếng Việt)
- **Engineering & governance docs** *(read before contributing)*: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/WORKFLOWS.md](docs/WORKFLOWS.md) · [docs/FEATURE-REGISTRY.md](docs/FEATURE-REGISTRY.md) · [GLOSSARY.md](GLOSSARY.md) · [docs/adr/](docs/adr/)

## How it works on DSH WebUI (`0.5.0`)

1. Open a root session on your workspace directory in DSH WebUI and run:
   ```
   /mission <any objective>
   ```
   Use `/mission plan <objective>` when the objective starts with a subcommand keyword, or `/mission --deep <objective>` (or set `planningDepth: "deep"` globally or per workspace) to trigger deep evidence-first planning (parallel research + structured Leader Interviewer + strict Plan Quality Gate + deep-mode Adversarial Plan Critic).
2. **Automatic Preparation, 2-Tier Config & Repo Fingerprint**:
   - Merges per-project **Workspace Profile** overrides (`workspace-config.js`, **19** project-overridable keys out of **26** total settings) over Global Plugin Settings (`Workspace → Global`) via `safeConfigSnapshot`, enables **Agent Teams** (when `autoEnableTeams: true`), switches the Lead route (if `lead` is configured), attaches a synchronized **Goal UI** bar (without overwriting any manual Goal), runs a 0-token **Repo Fingerprint** scan (`platform`, `gitState`, `fsFallbackActive`), injects phase-split **`MISSION_PLANNING_POLICY`** (Code-First Grounding, 5-axis Interviewer, 6-Dimension Charter), and applies strict `lead_planning` planning-only tool isolation (`MISSION_LEAD_PLANNING_TOOLS` hides execution-only tools until approval).
3. **Evidence-First Planning, Leader Interviewer, Adversarial Plan Critic & Native Plan Review Card ([ADR-0005](docs/adr/0005-leader-interviewer-and-plan-critic.md))**:
   - Lead inspects real files/callers/tests using read-only tools (`read`, `glob`, `grep`, `mission_git_inspect`, `mission_inspect_artifact`, `mission_catalog_search` — plus pure-Node `mission_fs_inspect` automatically when Environment Doctor detects degraded host FS/ripgrep tools, zero token overhead on healthy hosts) and spawns 1–3 parallel strictly read-only planning subagents via `mission_planning_research` (`capability_curator`, `codebase_scout`, `web_researcher`) on Worker Pool routes. Full research outputs persist strictly under `$DSH_HOME/.../mission/research.md` (`MAX_RESEARCH_BYTES = 192 KB`, never written to `<repo>/.mission/` during `planning`).
   - **Structured Leader Interviewer**: Grounded in real repo files, Lead triages ambiguity across 5 axes and batches 1–4 code-grounded options via `ask_user_question` (1–2 calls; skipped when spec is locked). Confirmed answers append to `$DSH_HOME/.../mission/research.md` (`[user_clarifications]`), skipped/cancelled cards never trap Lead in popup loops, and `MISSION_PLANNING_REVIEW_LOCKED` blocks overlapping `ask_user_question` calls while a review card is in flight.
   - Lead calls `mission_propose_plan` with **milestones**, **validation contract** (`assertions` with `verify_hint`; auto-synthesizing baseline `OBJ-AUTO-01` on standard code-mutating plans with empty assertions per [ADR-0007](docs/adr/0007-adversarial-verifier-and-stall-watchdog.md)), optional **`clarifications`**, **design options**, **risks**, **capabilities**, and tasks carrying optional **Agency persona** (`persona_slug`), `skills`, `tool_groups`, and 5-part `worktree` descriptions (**Cross-Task Interface Contracts**).
   - **Calibrated Plan Quality Gate (`evaluatePlanQuality`) & Deep-Mode Adversarial Plan Critic (`planning_critic` / `runPlanCritic`)**: Blocks shallow `deep` or multi-worktree (`≥ 2`) plans (with 1-time non-deadlocking research and interview nudges), then in `deep` mode spawns a strictly read-only `planning_critic` subagent (`MAX_CRITIC_LOOPS = 1`, `computePlanHash` cached, fail-open warning on cap/error/timeout) to verify cited paths, symbols, callers, `write_scopes`, and interface contracts *before* Git Bootstrap or `PlanReviewPanel`.
   - **Non-Git awareness & 1-click Git Baseline Bootstrap ([ADR-0004](docs/adr/0004-cross-platform-windows-git-bootstrap-and-workspace-config.md))**: Read-only Missions and Validators adapt cleanly on plain folders; `worktree` plans on `no_git`/`unborn_head` folders prompt for a safe 1-click baseline bootstrap (`git init` + `commit --allow-empty`, never `git add -A`).
   - Click **Approve** to record an immutable approval binding (`planHash`, `approvedAt`, monotonic `planVersion`), switch Lead to `MISSION_EXECUTION_POLICY` + `lead_executing` tools, sync Agent Teams best-effort, and start the optional one-way `<repo>/.mission/` mirror (`repoMirrorMode: "on-approve"`). Click **Request changes** to reply with edits in chat.
   - While `phase = planning` (or `pendingReapproval`), Lead is guard-blocked from mutating files, running shells, or delegating. Legacy `/mission start` and `/mission confirm` are retired.
4. **Isolated Parallel Workers, Warm Retry, Early Escalation & Stall Watchdog ([ADR-0002](docs/adr/0002-capability-isolation-and-curation.md), [ADR-0006](docs/adr/0006-warm-worker-retry-and-early-escalation.md), [ADR-0007](docs/adr/0007-adversarial-verifier-and-stall-watchdog.md))**:
   - `mission_dispatch` scales dynamically (`1..maxWorkers`, optional `limit`, `retry_notes`, `reset_worktree`, `inherit_retry_context`, `expand_write_scopes`) across the prioritized **Worker Pool** (`weighted` or `priority`, automatic failover on provider/model rejection).
   - **Artifact-Hydrated Warm Retry**: Re-dispatched tasks on reused worktrees spawn a fresh `childId` (`delivery: 'caller'`) while automatically hydrating bounded `≤ 8 KB` context (worktree commits/dirty files, `git diff --stat`, prior report excerpt from `$DSH_HOME`, Validator blockers, and failed assertions) with zero ADR-0001 validation budget cost.
   - **Early Escalation (`mission_worker_escalate`) & `'blocked'` state**: Stuck Workers (`worker_readonly` / `worker_worktree` only; Hard-Denylist enforced) call `mission_worker_escalate` → `exec.concludeTurn()` to yield in one turn instead of waiting for `workerTimeoutMs`, preserving partial commits/dirty files on disk, transitioning to `task.status = 'blocked'` with `blockInfo`, releasing worktree locks, and waking Lead immediately to grant capabilities, expand non-overlapping `write_scopes` (`expand_write_scopes`), clarify, or supersede via `mission_add_fix_tasks`.
   - **Dual-layer Capability Isolation & Runtime Grants**: `tools.restrict({ allow })`, `system-prompt/assemble` filtering, `suppressRuntimeContext()`, scoped skills, and sanitized `@michengai/dsh-agency-agents` persona overlays apply before Turn 1; `mission_grant_capabilities` provides an audited mid-mission valve (gating Sensitive Groups `mcp:frida`, `mcp:windows`, `android` via `userQuestions.ask()`).
   - **Read-only enforcement (`ToolsService.guard`) & isolated worktrees**: `mode: "readonly"` tasks run without worktrees under a fail-closed `ToolsService.guard` allowlist with workspace/symlink containment (admitting `mission_worker_escalate` strictly via `extraAllowedTools`); `mode: "worktree"` tasks receive isolated linked Git worktrees outside your checkout.
   - **Host-side serial integration (`mission_integrate`)**: Merges completed worktree branches in `blocked_by` order into `mission/<slug>/integration` without touching your Lead checkout, enforcing net-diff `write_scopes` (`git diff -M -C base..head`) and `isTaskResolved` resolution.
   - **Zero-LLM RAM Stall Watchdog & Targeted Rescue**: Tracks `agent/assistant-stream`, `agent/status`, and `repeatErrorStreak` strictly in controller RAM (zero `session.v4.jsonl` bloat), surfaces `warning`/`stalled` badges in `live-activity` with Stage 1 non-shell `steer()` and default zero false-positive kills (opt-in global `stallAutoAbortMs`), and supports targeted `/mission rescue [taskId|runId]` alongside soft `steer()` wrap-up, wake coalescing, and `syncGoalDisarm`.
5. **Adversarial Dual Validator Gate & Per-Milestone Budget ([ADR-0001](docs/adr/0001-validation-budget-scope.md), [ADR-0007](docs/adr/0007-adversarial-verifier-and-stall-watchdog.md))**:
   - `mission_validate` runs **Adversarial Scrutiny** (diff-integrity audit for deleted/skipped/weakened tests & swallowed exceptions, or direct file inspection when non-Git) → **Adversarial User Testing** (existing tests + `≥ 1` negative/boundary probe in the isolated integration worktree with post-run `git status --porcelain` mutation rollback).
   - Validators return structured JSON via DSH **`outputSchema`** (`verdict`, `assertion_results`, `adversarial_checks`, `blockers`, `notes`, `knowledge_notes`); fail-closed checks reject missing, failing, empty, or tautological assertion evidence, and `validatorSameAsWorker === true` activates `[INDEPENDENCE WARNING — STRICT FALSIFICATION]` (`≥ 2` checks, `sameModelAsWorker: true`).
   - Validation budgets are tracked per milestone (`validationBudgetScope: "milestone"`, plus `__final__` cumulative acceptance) in state schema **v4**. Targeted fixes use `mission_add_fix_tasks` (`assertion_ids` / `supersedes_task_ids`) without restarting the Mission. Diagnostic runs (`allow_unmerged: true`) never mint receipts or authorize an ordinary seal.
6. **Seal, Cleanup & One-Way `.mission/` Mirror ([ADR-0003](docs/adr/0003-repo-mission-mirror.md))**:
   - `mission_complete` verifies all tasks are resolved (`isTaskResolved`) and cumulative final acceptance passed (or opens an escalation card if the blocking budget bucket is exhausted), removes clean/merged temporary worktrees, completes the synced Goal UI, restores Lead's full `tools.restrict`, writes `summary.md` to `<repo>/.mission/<missionId>/`, and outputs the exact `git merge <integration-branch>` handoff when ahead of Lead HEAD.

## WebUI Surfaces

- **Composer Dock (`MissionDock`)**: live phase, task progress, active Workers vs `maxWorkers`, validation budget with active scope, compact badges for `stalledCount > 0`, `blockedTasksCount > 0`, and `planning` `Awaiting clarification` (`pendingAskInFlight`), 1s elapsed ticker, Pause/Resume, confirm-guarded global Rescue, Plan/Board/**Models (`⚙`)** shortcuts, dismissible completed summary.
- **Mission Board, Plan & Models View (Right Sidebar)**: segmented **`[ Board | Plan | Models ]`** (`[ Board | Models ]` during `planning` and pre-mission empty state) inside a bounded scrollport; **Models** configures per-project routes/settings (**`This Project`** vs **`Global Default`**) and inspects the **Environment Doctor** card; **Plan** shows Capabilities & Isolation, Design Options, Risks, Interview & Plan Critic badges, `synthesized` baseline assertion tag, Plan Version switcher, and Task Personas/Skills; **Board** adds Environment Doctor alert banner, **Active Agents Strip** (live Tier-2 tool badge, idle age, `warning`/`stalled` watchdog badge, `Warm Retry` indicator, single-click per-agent **Rescue**, persona badge, guard denials, `subagentchat` deep-link), Milestones, Contract Assertions, searchable Tasks (incl. `'blocked'` warning pill), `TaskDetailDrawer` (`blockInfo`, `scopeExpansions`, `Warm Retry` vs `Clean Reset` history, per-agent Rescue), **Capability Grants Audit**, Validation History (with `adversarialChecks` & `sameModelAsWorker` warning badge), Artifact viewer tabs, and a compact **Integration** summary (branch + SHAs + conflict/out-of-scope IDs only — no diffs or copy-git buttons).
- **Session Header & Left-Sidebar Badge**: quick Board button, `⚙` Models shortcut, and active/paused status dot.

## Commands

| Command | Behavior |
|---|---|
| `/mission <objective>` / `/mission plan [--deep] <objective>` | Start a new WebUI Mission |
| `/mission --deep <objective>` | Start a Mission with deep evidence-first planning (parallel research → `mission/research.md`, Leader Interviewer, strict Plan Quality Gate, and Adversarial Plan Critic; also enabled via `planningDepth: "deep"`) |
| `/mission` / `/mission status` | Show live phase, task progress, running jobs, validation budget, and routes |
| `/mission models` | Show effective role routes (Workspace → Global), runtime settings, budget scope, session model allowlist, and live LLM preflight |
| `/mission doctor` | Run Environment Doctor diagnostics (Git ≥ 2.36, `pwsh`/`bash`, FS tools, ripgrep, workspace Git state, Windows longpaths + install hints); also `npm run doctor` |
| `/mission board` | Show the Agent Teams Shared Tasks board |
| `/mission history [limit]` | List recent receipts from `missions-index.json` (default 20, max 100) |
| `/mission pause` / `/mission resume [<missionId>]` | Pause, resume current Mission, or restore an open Mission from history |
| `/mission worktrees` | Inspect managed Git worktrees, branches, and preserved unmerged changes |
| `/mission rescue [taskId\|runId]` | Recover all stuck/`stopping-unconfirmed` jobs (no args) or isolate & rescue one job by `taskId`/`runId`/`childId` while keeping healthy sibling jobs running (worktrees preserved) |
| `/mission gc [--prune-kept]` | Garbage-collect expired state files and stale managed worktrees |
| `/mission clear [--force]` / `/mission cancel [--force]` | Clear/cancel current Mission state, restore Lead tools, and clean merged worktrees |

> `/mission start` and `/mission confirm` are **retired**.

## Configuration (Global Defaults & Per-Project Workspace Profiles)

Configure **Global Defaults** in `Plugins → Mission pilot → Configure`, or override routes and settings **per workspace** directly from the Right Sidebar **`Models`** tab (available before and during a Mission; persisted under `$DSH_HOME/storages/mission-pilot/workspace-profiles.json`, zero repo files).

Core controls: `lead`, `worker`, `workerPool`, `workerPoolMode` (`weighted` | `priority`), `validator`, `validatorMode` (`dual` | `single`), `scrutinyValidator`, `userTestingValidator`, `maxWorkers` (`1–8`, default `2`), `maxValidationRounds` (`1–12`, default `3`), `validationBudgetScope` (`milestone` | `mission`), `enforceSessionModelPolicy` (default `false`).

**Advanced (collapsible)**: `workerTimeoutMs`, `validatorTimeoutMs`, `reviewTimeoutMs`, `disposeGraceMs`, `autoEnableTeams`, `stateTtlDays`, `stallAutoAbortMs` *(0.5.0 global-only opt-in, `0` disables auto-kill or `60_000..7_200_000` ms)*, plus **`0.4.2`–`0.4.5` planning, capability, mirror & fallback controls** (**26** total settings; **19** overridable per workspace, **7** global-only Advanced):
- `planningDepth` *(0.4.5)* (`auto` | `deep`, default `auto` — `deep` activates parallel research, 6-dimension review, strict Plan Quality Gate, and Adversarial Plan Critic without needing `--deep`)
- `toolIsolation` (`strict` | `workers-only` | `off`, default `strict`)
- `leadAutoApproveSensitive` (boolean, default `false` → `all-except-sensitive`)
- `capabilityCurator` (`auto` | `always` | `inline`, default `auto`)
- `repoMirrorMode` (`on-approve` | `on-seal` | `off`, default `on-approve`)
- `repoMirrorMaxKeep` (`1–50`, default `10`)
- `fsInspectFallback` (`auto` | `always` | `off`, default `auto` — zero token overhead on healthy hosts)
- `stallAutoAbortMs` *(0.5.0 · global-only)* (`0` | `60_000..7_200_000`, default `0` — opt-in Zero-LLM Stall Watchdog auto-abort; `0` keeps Watchdog alert-only)

See [docs/FEATURE-REGISTRY.md](docs/FEATURE-REGISTRY.md) for the complete parameter, tool, route, and projection reference.

## Storage, Architecture & Requirements

- **Source of Truth (`$DSH_HOME`)**: `$DSH_HOME/storages/mission-pilot/` holds `sessions/<key>.json` (schema **v4**, atomic `0o600`), `sessions/<key>/mission/` (durable artifacts & reports, incl. `research.md`), `worktrees/`, `missions-index.json`, and `workspace-profiles.json` (per-project config overrides resolved strictly server-side from `sessionId` / Host-verified `workspaceId`). Active Missions survive HMR reloads.
- **One-Way Repo Mirror (`<repo>/.mission/`)**: Optional, best-effort, non-blocking mirror (`on-approve` / `on-seal` / `off`, never written in `planning`), auto-ignored via `<git-common-dir>/info/exclude` (never modifies tracked `.gitignore`).
- **Cross-Platform (Linux, macOS & Windows)**: Full Windows support (`platform.js`: case-insensitive path containment, `pwsh` PowerShell guard scanner, unprivileged `'junction'` `node_modules`, `-c core.longpaths=true` + `windowsHide`, atomic rename retry, Environment Doctor + conditional `mission_fs_inspect` fallback).
- **Module & Client Build**: 25 cohesive server modules (`index.js`, `controller.js`, `platform.js`, `workspace-config.js`, `capabilities.js`, `curator.js`, `repo-mirror.js`, `guard.js`, `tools.js`, …) + `scripts/doctor.mjs` and generated `client.js` built from 12 `client-src/` fragments (`00-`..`80-`, incl. `58-models-and-doctor.js`) via `npm run build:client && npm run check:client && npm test && npm run doctor`. Full architecture diagram in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Git ≥ 2.36**: Required for `mode: "worktree"` tasks (1-click confirmed empty-baseline bootstrap is offered on `no_git`/`unborn_head` folders); `mode: "readonly"` tasks and non-Git Validators work cleanly without Git. Host `git` operations run outside child subagent sandboxes.
