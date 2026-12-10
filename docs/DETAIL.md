# Mission pilot (`0.4.3`)

`Mission pilot` brings an end-to-end **Adaptive Lead Planning & Capability Curation → Native Plan Review Card → Isolated Parallel Workers → Dual Independent Validator Gate → Seal & Cleanup** orchestration workflow directly into **DSH WebUI** across Linux, macOS, and Windows. Start a mission with `/mission <objective>` (or `/mission --deep <objective>`), optionally customize per-project models in the Right Sidebar **`Models`** tab, review and approve the structured plan card, and let Lead coordinate isolated Workers, independent validation, and final acceptance.

> **Deep references:** [Architecture](ARCHITECTURE.md) · [Workflows](WORKFLOWS.md) · [Feature Registry & Governance](FEATURE-REGISTRY.md) · [Glossary](../GLOSSARY.md) · [ADR-0001 (Validation Budget)](adr/0001-validation-budget-scope.md) · [ADR-0002 (Capability Isolation & Curation)](adr/0002-capability-isolation-and-curation.md) · [ADR-0003 (One-Way `.mission/` Mirror)](adr/0003-repo-mission-mirror.md) · [ADR-0004 (Windows, Doctor, Git Bootstrap & Workspace Config)](adr/0004-cross-platform-windows-git-bootstrap-and-workspace-config.md)

## Workflow in DSH WebUI

1. **Start a Mission** in a root session on your workspace directory:
   ```
   /mission <any objective>
   ```
   *(Use `/mission plan <objective>` when the objective starts with a subcommand keyword, or `/mission --deep <objective>` for deep research + clarification.)*
2. **Automatic Preparation, 2-Tier Config & 0-Token Repo Fingerprint**:
   - Resolves 2-tier **Workspace Profile → Global Default** routes and settings (`workspace-config.js`), enables **Agent Teams** (`autoEnableTeams: true`), switches the Lead model if `lead` is configured (`agent.model.select`), and attaches a synchronized native **Goal UI** entry (without overwriting any manual Goal).
   - Runs `buildRepoFingerprint` (0-token root marker scan + `platform`, `gitState`, and `fsFallbackActive`) to suggest initial tool groups and applies strict planning isolation (`toolIsolation: "strict"`).
3. **Adaptive Planning, 1-Click Git Bootstrap & Native Plan Review Card (`PlanReviewPanel`)**:
   - Lead inspects scope using read-only tools (`read`, `glob`, `grep`, `mission_git_inspect`, `mission_inspect_artifact`, `mission_catalog_search` — plus pure-Node `mission_fs_inspect` automatically when Environment Doctor detects degraded host FS/ripgrep tools, zero tokens on healthy hosts) and can spawn 1–3 parallel strictly read-only planning subagents via `mission_planning_research` (`capability_curator`, `codebase_scout`, `web_researcher`) on Worker Pool routes with failover.
   - For open requirements or architectural trade-offs, Lead clarifies via `ask_user_question`, then calls `mission_propose_plan` to present DSH's native **Plan Review Card** (`userQuestions` with `plan-review` intent) showing **milestones**, **validation contract** (`assertions`), **design options**, **risks**, **capabilities** (`toolGroups`, `skills`, hidden heavy groups + estimated saved tokens), active model routes, and tasks (with optional `persona_slug`, `skills`, and `tool_groups`).
   - **Non-Git workspaces & 1-click Git Baseline Bootstrap ([ADR-0004](adr/0004-cross-platform-windows-git-bootstrap-and-workspace-config.md))**: If `mode: "worktree"` tasks target a `no_git` or `unborn_head` directory, Mission prompts via `userQuestions.ask()` (`mission-git-bootstrap`) to run a safe 1-click empty-baseline bootstrap (`git init` + `commit --allow-empty`, never `git add -A`) before opening the Plan Review Card. Read-only Missions and Validators run cleanly on non-Git folders with `mission_git_inspect` hidden from children and direct workspace verification prompts.
   - **Approve** records an immutable approval binding (`planHash` SHA-256, `approvedAt`, monotonic `planVersion`), unlocks execution, syncs Agent Teams best-effort, and begins the one-way `<repo>/.mission/` mirror (when `repoMirrorMode: "on-approve"`). **Request changes** dismisses the card so you can reply in the regular chat composer.
   - **Planning lock & re-approval**: While `phase = planning`, Lead is guard-blocked from mutations, shells, delegation, and dispatch; legacy `/mission start` and `/mission confirm` are retired. Editing the Mission objective in Goal UI after approval revokes approval (`pendingReapproval = true`) while preserving worktrees and evidence.
4. **Isolated Parallel Workers (`1..maxWorkers`), Agency Personas & Runtime Grants**:
   - `mission_dispatch` scales dynamically (`1..maxWorkers`, optional `limit`, `retry_notes`, `reset_worktree: true`) across the prioritized **Worker Pool** (`weighted` or `priority`, automatic failover on provider/model rejections only).
   - **Dual-layer Capability Isolation ([ADR-0002](adr/0002-capability-isolation-and-curation.md))**: Before each child's first LLM turn (`agent/created`), Mission applies intersected `tools.restrict({ allow })`, `system-prompt/assemble` filtering, `suppressRuntimeContext()`, approved skill content injection (suppressing the ~22 KB global `<available_skills>` list), and optional `@michengai/dsh-agency-agents` persona overlays (sanitized, capped ≤ 6,000 chars, placed *after* Mission safety/`write_scopes` rules). Agency `summon_expert*`, raw subagent, Goal, Teams mutation, and `undo_*` tools stay unconditionally on the **Hard-Denylist**.
   - **Read-only & Worktree guards (`ToolsService.guard`)**: `mode: "readonly"` tasks run without Git worktrees under a fail-closed `ToolsService.guard` allowlist with workspace/symlink containment. `mode: "worktree"` tasks receive isolated linked Git worktrees outside your main checkout.
   - **Mid-mission emergency valve (`mission_grant_capabilities`)**: During `executing`/`validating`, Lead can unlock missing safe tool groups, skills, or personas (`lead` / `all_workers` / `task:<id>`) with an immutable `capabilityGrants[]` audit trail. Sensitive Groups (`mcp:frida`, `mcp:windows`, `android`) require user confirmation via `userQuestions.ask()` unless already plan-approved or `leadAutoApproveSensitive: true`.
   - **Host-side integration (`mission_integrate`)**: Serially merges completed branches in `blocked_by` order into `mission/<slug>/integration` without ever modifying your Lead checkout. Enforces plan-time concurrent `write_scopes` separation, post-worker **net-diff** `write_scopes` verification (`git diff -M -C base..head`), disposable vs unknown ignored-file classification, and milestone progression gates.
   - **Resilience**: Proactive soft `steer()` wrap-up at `max(80%, timeout - 120s)` + partial timeout reports, wake coalescing (`agent.inbox.remove`) + `syncGoalDisarm`, and targeted recovery via `mission_add_fix_tasks` (supporting `assertion_ids` and `supersedes_task_ids`, 32-task total cap).
5. **Dual Independent Validator Gate & Per-Milestone Budget ([ADR-0001](adr/0001-validation-budget-scope.md))**:
   - **`validatorMode: "dual"` (default)** runs **Scrutiny** (strict read-only audit) followed by **User Testing** (black-box verification in the isolated integration worktree with cross-platform `bash` / PowerShell `pwsh` `checkUserTestingTool` scanning, unprivileged Windows `'junction'` `node_modules`, and post-run `git status --porcelain` mutation rollback). If Scrutiny returns `RETRY`/fails, User Testing is skipped to save tokens. Outside ready Git repos (`!integration && !isGitReady`), Validators verify workspace files directly without Git/integration prompts or `mission_git_inspect`.
   - Validators return structured JSON via **`outputSchema`** (`PASS`, `PASS_WITH_NOTES`, `RETRY`, `assertion_results`, `blockers`, `notes`, `knowledge_notes`); missing required assertions or empty evidence fail closed.
   - Budgets are tracked per bucket (`validationBudgetScope: "milestone"` default, plus `__final__` cumulative acceptance; `"mission"` for one shared allowance) in state schema **v4**. Diagnostic runs (`allow_unmerged: true`) never mint receipts or authorize an ordinary seal. Exhausting the blocking bucket opens an interactive escalation card on `mission_complete` (**seal with warning**, **grant 1 absolute extra round**, or **pause**).
6. **Seal, Cleanup & One-Way `.mission/` Mirror ([ADR-0003](adr/0003-repo-mission-mirror.md))**:
   - `mission_complete` verifies cumulative final acceptance on the latest `integrationHead` and `planHash`, removes clean/merged temporary worktrees (preserving unmerged or unknown-ignored worktrees), completes the synced Goal UI, restores Lead's full `tools.restrict`, writes `summary.md` to `<repo>/.mission/<missionId>/`, and outputs the exact `git merge <integration-branch>` handoff.

## WebUI Surfaces

- **Composer Dock (`MissionDock`)**: live phase, progress, running Workers vs `maxWorkers`, validation budget + scope, live 1s durations, Pause/Resume, confirm-guarded Rescue, Plan/Board/**Models (`⚙`)** shortcuts, dismissible completed summary.
- **Mission Board, Plan & Models View (Right Sidebar)**:
  - **Models View** *(available pre-mission & active — `[ Board | Models ]` or `[ Board | Plan v{N} | Models ]`)*: Scope switcher between **`This Project (<workspaceName>)`** (default; per-project overrides via `POST /api/mission-pilot/workspace-config`, custom/inheriting pill, effective route strip, **Reset to Global Defaults**) and **`Global Default`** (inline `MissionForm`), plus the **Environment Doctor Card** (OS/arch, `gitState`, `fsFallbackActive`, check rows with Copy `installHint` & **Re-check**).
  - **Plan View**: Structured + Markdown toggle, Plan Version switcher, **Capabilities & Isolation** card (mode, active groups/skills, hidden groups, projection-reported token savings, repo mirror status), **Design Options**, **Risks**, and per-task Agency persona/skill pills.
  - **Board View**: Dismissible Environment Doctor alert banner (only when `warn`/`error`, linking to `Models`), **Active Agents Strip** (live Tier-2 tool badge via `POST /api/mission-pilot/live-activity`, persona badge, guard denials, `subagentchat` deep-link), Milestones, Contract Assertions, searchable Tasks (including persona slug/name) + `TaskDetailDrawer`, **Capability Grants Audit**, Validation History, Artifact tabs (`dsh-resource://mission-pilot/...`), Kept Worktrees, and a compact **Integration** summary (branch + `base → head` short SHAs + conflict/out-of-scope task IDs only — no diffs or copy-git buttons).
- **Session Header & Left-Sidebar Badge**: quick Board button and active/paused indicator dot.

## `/mission` Commands

| Command | Behavior |
|---|---|
| `/mission <objective>` / `/mission plan [--deep] <objective>` | Start a new Mission in WebUI |
| `/mission --deep <objective>` | Start a Mission with deep adaptive planning (parallel research + clarification) |
| `/mission` / `/mission status` | Show live phase, task progress, active jobs, validation budget, and routes |
| `/mission models` | Inspect effective role routes (Workspace → Global), runtime settings, budget scope, session allowlist, and live LLM preflight |
| `/mission doctor` | Run Environment Doctor diagnostics (Git ≥ 2.36, `pwsh`/`bash`, FS tools, ripgrep, workspace Git state, Windows longpaths + install hints); also `npm run doctor` |
| `/mission board` | Show the Agent Teams Shared Tasks board |
| `/mission history [limit]` | List recent receipts from `missions-index.json` (default 20, max 100) |
| `/mission pause` / `/mission resume [<missionId>]` | Pause, resume current Mission, or restore an open Mission from history |
| `/mission worktrees` | Inspect managed Git worktrees, branches, and preserved unmerged changes |
| `/mission rescue` | Recover a Mission stuck in `stopping-unconfirmed` or orphaned state |
| `/mission gc --prune-kept` | Garbage-collect expired state and stale managed worktrees (`--prune-kept` includes stale kept worktrees) |
| `/mission clear` / `/mission clear --force` / `/mission cancel [--force]` | Clear/cancel Mission state, restore Lead tools, and remove clean worktrees (`--force` aborts active/stopping jobs) |

> `/mission start` and `/mission confirm` are retired and always return an explanatory error.

## Configuration (`Plugins → Mission pilot → Configure` & Right Sidebar `Models` Tab)

Model dropdowns populate live from `remote.session.modelCatalog()`. Plugin Settings define **Global Defaults**; open the Right Sidebar **`Models`** tab on any workspace to override routes and settings solely for **This Project** (`Workspace → Global` inheritance persisted under `$DSH_HOME/storages/mission-pilot/workspace-profiles.json`).

| Field | Default | Description |
|---|---|---|
| `lead` / `worker` / `validator` | `{}` | Optional role routes (empty inherits session or Lead route). |
| `workerPool` / `workerPoolMode` | `[]` / `weighted` | Ordered Worker tiers (`weight: 0–32`, `0` pauses) and `weighted` \| `priority` allocation. |
| `validatorMode` | `dual` | `dual` (Scrutiny + User Testing) or `single`. |
| `scrutinyValidator` / `userTestingValidator` | `{}` | Optional dual-mode overrides (inherit `validator` when empty). |
| `maxWorkers` | `2` | Upper concurrency ceiling (`1–8`). |
| `maxValidationRounds` / `validationBudgetScope` | `3` / `milestone` | Rounds per budget unit (`1–12`) and `milestone` \| `mission` scope. |
| `enforceSessionModelPolicy` | `false` | Opt-in fail-closed enforcement of `subagent/model-selection-policy`. |

### Advanced settings (collapsible)

| Field | Default | Range / Behavior |
|---|---|---|
| `workerTimeoutMs` | `1,200,000` (20m) | `60,000–7,200,000` ms, or `0` to disable |
| `validatorTimeoutMs` | `600,000` (10m) | `60,000–7,200,000` ms, or `0` to disable |
| `reviewTimeoutMs` | `1,800,000` (30m) | `60,000–86,400,000` ms (`0` = wait forever) |
| `disposeGraceMs` | `15,000` (15s) | `5,000–120,000` ms shutdown grace on reload |
| `autoEnableTeams` | `true` | Auto-enable Agent Teams on Lead session |
| `stateTtlDays` | `14` | `0–365` days to retain completed state (`0` disables) |
| `toolIsolation` *(0.4.2)* | `strict` | `strict` (Lead + children) \| `workers-only` \| `off` (`ToolsService.guard` stays active) |
| `leadAutoApproveSensitive` *(0.4.2)* | `false` | When `false`, mid-mission grants of `mcp:frida`/`mcp:windows`/`android` ask the user |
| `capabilityCurator` *(0.4.2)* | `auto` | `auto` \| `always` \| `inline` planning curator mode |
| `repoMirrorMode` *(0.4.2)* | `on-approve` | `on-approve` \| `on-seal` \| `off` one-way `<repo>/.mission/` mirror (never in `planning`) |
| `repoMirrorMaxKeep` *(0.4.2)* | `10` | `1–50` historical mirrored Missions kept inside `<repo>/.mission/` |
| `fsInspectFallback` *(0.4.3)* | `auto` | `auto` (admit `mission_fs_inspect` only when Doctor flags missing FS/ripgrep — 0 tokens on healthy hosts) \| `always` \| `off` |

## Storage, Persistence & Requirements

- **Source of Truth (`DSH_HOME`)**: Session snapshots (`SCHEMA_VERSION = 4`, atomic `0o600` via `atomicWriteSyncSafe`), externalized Mission directories (`plan.md`, `plan-v<N>.md`, `validation-contract.md`, `tasks.json`, `knowledge.md`, `reports/`), managed Git worktrees, the bounded 100-entry `missions-index.json`, and per-project `workspace-profiles.json` live under `$DSH_HOME/storages/mission-pilot/`. Active Missions survive HMR reloads; live tool activity uses in-memory Tier-2 telemetry (`/api/mission-pilot/live-activity`, zero `session.v4.jsonl` bloat).
- **One-Way Repo Mirror (`<repo>/.mission/`)**: Strictly one-way, best-effort, non-blocking export auto-ignored via `<git-common-dir>/info/exclude` (never modifies tracked `.gitignore`) and write-protected from Workers/Validators.
- **Cross-Platform & Git ≥ 2.36 requirement**: Runs natively on Linux, macOS, and Windows (case-insensitive path normalization, PowerShell `pwsh` guard scanner, unprivileged `'junction'` links, `-c core.longpaths=true` + `windowsHide`). Tasks using `mode: "worktree"` require **Git ≥ 2.36** and a Git repository with at least one HEAD commit (1-click confirmed empty-baseline bootstrap is offered on `no_git`/`unborn_head` folders); `mode: "readonly"` tasks and non-Git Validators do not require Git. All managed `git` commands execute on the DSH Host outside child sandboxes.
