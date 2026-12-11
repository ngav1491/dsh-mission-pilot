# Mission Pilot Feature Registry & Anti-Overlap Governance (`0.4.5`)

Canonical ownership index of every tool, HTTP endpoint, slash command, WebUI surface, configuration key, and projection contract in `@local/dsh-mission-pilot`.

> **Governance Rule:** Before adding ANY new tool, HTTP route, slash subcommand, UI tab/section, setting key, or storage file, check this registry first. Every capability has **one** canonical owner. Extend the existing owner cleanly or write a new ADR under [docs/adr/](adr/) explaining why a new primitive is strictly necessary.

---

## 1. Model-Facing Tools (`tools.js`)

All 12 tools are defined via `defineTool` in `tools.js` and gated by `guard.js` + `capabilities.js` (`mission_fs_inspect` is conditionally admitted via `when`; during `planning`, `lead_planning` uses `MISSION_LEAD_PLANNING_TOOLS` to hide execution-only tools from Lead's tool schema while `lead_executing` admits `MISSION_LEAD_TOOLS`).

| Tool Name | Admitted Role & Phase | Single Owner Module(s) | Purpose |
|---|---|---|---|
| `mission_propose_plan` | Lead (`planning` / `pendingReapproval`) | `tools.js`, `plan-review.js`, `contract.js` | Validate plan (milestones, assertions, `write_scopes`, `design_options` [with safe alias & missing-`title` normalization to canonical `{ title, summary, pros, cons, chosen }`, failing closed on malformed/empty items], `risks`, `capabilities`, per-task `persona_slug`/`skills`/`tool_groups`, 5-part `worktree` `task.description` + Cross-Task Interface Contracts), run calibrated **Plan Quality Gate** (`evaluatePlanQuality` in `contract.js` — blocks shallow `deep`/multi-worktree plans with actionable feedback and 1-time non-deadlocking research nudge while keeping small `readonly`/single-worktree standard plans lightweight), and present native `PlanReviewPanel` (with codebase re-inspection guidance on `revise`). |
| `mission_dispatch` | Lead (`executing`, approved & `!paused`; hidden from `lead_planning`) | `tools.js`, `worker-runner.js`, `pool.js`, `worktree.js` | Dispatch ready tasks (`1..maxWorkers`, optional `limit`, `retry_notes`, `reset_worktree`) with Worker Pool routing, worktree isolation, and capability/persona provisioning. |
| `mission_integrate` | Lead (`executing`, approved; hidden from `lead_planning`) | `tools.js`, `integration.js`, `controller.js` | Host-side serial topological merge of completed worktree branches into `mission/<slug>/integration`, with net-diff `write_scopes` enforcement and safe conflict abort. |
| `mission_validate` | Lead (`executing` / `validating`, approved; hidden from `lead_planning`) | `tools.js`, `validation.js`, `contract.js` | Reserve 1 ADR-0001 budget attempt and run independent Scrutiny → User Testing validators with structured `outputSchema` assertion evidence (`candidate_report` or contained `report_path`). |
| `mission_add_fix_tasks` | Lead (`executing` / `validating`, approved; hidden from `lead_planning` & denied in `planning`) | `tools.js`, `contract.js`, `controller.js` | Append targeted fix tasks bound to failing `assertion_ids` and/or `supersedes_task_ids` (plus optional `persona_slug`/`skills`/`tool_groups`) inside the failing milestone (total 32-task cap) without restarting the Mission. |
| `mission_complete` | Lead (`executing` / `validating`, approved; hidden from `lead_planning`) | `tools.js`, `controller.js`, `contract.js`, `repo-mirror.js` | Verify cumulative final acceptance (or open ADR-0001 escalation card when blocking bucket is exhausted), seal Mission, clean merged worktrees, restore Lead `tools.restrict`, finalize `.mission/` mirror, emit `git merge` handoff. |
| `mission_git_inspect` | Lead (all phases) + read-only Workers / Scrutiny / `codebase_scout` *(hidden from Workers/Validators when `!isGitReady`)* | `tools.js`, `controller.js`, `worktree.js`, `platform.js` | Zero-shell read-only `execFile(gitBin, ...)` inspection (`status`, `log`, `diff`, `show`, `branch`, `worktree_list`, `changed_files`) with fixed op enum, `--` separator, `-c core.longpaths=true` / `windowsHide` on `win32`, 32 KB cap, and clean structured non-error JSON `{ ok: false, gitAvailable: false, gitState, hint }` outside ready Git repos. |
| `mission_inspect_artifact` | Lead (all phases) | `tools.js`, `artifacts.js`, `controller.js` | Read-only logical lookup of Mission artifacts (`plan`, `plan_version`, `contract`, `tasks`, `knowledge`, `research`, `worker_report`, `validator_report`) without shell access to `$DSH_HOME`. |
| `mission_catalog_search` | Lead (all phases) + `capability_curator` planning agent | `tools.js`, `curator.js`, `capabilities.js` | Compact (~400-token) search across installed 332 Agency personas, Skills, and dynamic Tool Groups (`type`: `all\|agency\|skill\|tool_group`, `query`, `division`, `limit` ≤ 20). |
| `mission_planning_research` *(0.4.2 / 0.4.5)* | Lead (`planning` ONLY) | `tools.js`, `curator.js`, `capabilities.js`, `artifacts.js`, `dispatch.js` | Spawn 1–3 parallel strictly read-only planning research subagents (`capability_curator`, `codebase_scout` [5-section technical checklist], `web_researcher` [4-section source-cited checklist]; OS/`isGitReady`/`fsInspectActive`/`deep`-aware; 180s timeout; Worker Pool failover), return synthesized summaries (`MAX_RESEARCH_SUMMARY_CHARS = 6_000`) plus `research_artifact`, and persist full outputs to `$DSH_HOME/.../mission/research.md` (`MAX_RESEARCH_BYTES = 192 KB`, never written to `<repo>/.mission/` in `planning`). |
| `mission_grant_capabilities` | Lead (`executing` / `validating`; hidden from `lead_planning` & denied in `planning`) | `tools.js`, `capabilities.js`, `controller.js` | Emergency mid-mission capability valve (`target`: `lead\|all_workers\|task:<id>`). Enforces Hard-Denylist & readonly write-ban; gates Sensitive Groups (`mcp:frida`, `mcp:windows`, `android`) via `userQuestions.ask()` unless plan-approved or `leadAutoApproveSensitive`; records `plan.capabilityGrants[]` audit trail. |
| `mission_fs_inspect` *(0.4.3 / 0.4.4)* | Conditional (`when: control.shouldAdmitFsInspect(agent)`): admitted when `fsInspectFallback === 'always'` OR (`'auto'` & `doctor.needsFsFallback`); zero tokens on healthy hosts | `tools.js`, `platform.js`, `guard.js`, `controller.js` | Pure-Node (`node:fs/promises`, zero shell) workspace inspection fallback (`list`, `glob`, `grep`, `read`, optional `rg --no-config` acceleration, `.git`/`node_modules` & binary skip, 32 KB cap, `realpath.native` Windows 8.3 resolution) constrained to workspace roots via `guard.js` `READONLY_PATH_ARGS` and symlink refusal, plus strictly Mission-tree-scoped read-only DSH spill file reads (`op: 'read'\|'grep'` only; `list`/`glob` workspace-only; raw `..` rejected) (ADR-0004). |

---

## 2. Host HTTP Routes (`index.js`)

All routes use `POST`, buffered JSON body, `cache-control: no-store`, browser `credentials: 'same-origin'` (with `resolveMissionApiUrl` supporting subpath/Electron `<base href>`), and never accept arbitrary host filesystem paths.

| Route | Single Owner Module(s) | Purpose & Security Boundary |
|---|---|---|
| `POST /api/mission-pilot/artifact` | `index.js`, `artifacts.js` | Read-only serving of allowlisted Mission artifacts (`plan`, `plan_version`, `contract`, `tasks`, `knowledge`, `research`, `report`) strictly from `$DSH_HOME`. Enforces `knownSessions()`, `lstat` + `realpath` containment, regex filename allowlist, and `MAX_ARTIFACT_BYTES` (256 KB; `research.md` capped at `MAX_RESEARCH_BYTES = 192 KB`). |
| `POST /api/mission-pilot/live-activity` | `index.js`, `controller.js` | Ephemeral Tier-2 live telemetry (`{ ok, sessionId, timestamp, activeJobs[], recentGuardDenials[] }`) served purely from controller RAM. Gated by `knownSessions()`; writes zero records to `session.v4.jsonl`. |
| `POST /api/mission-pilot/route-policy` | `index.js`, `models.js` | Read-only settings probe returning the profile `subagentModelSelection` setting, active session route, and `sessionPolicy` allowlist so `MissionForm` can show remediation hints. |
| `POST /api/mission-pilot/workspace-config` *(0.4.3 / 0.4.5)* | `index.js`, `workspace-config.js`, `platform.js`, `controller.js` | Per-project workspace config CRUD & Environment Doctor probe (`action: 'get'\|'set'\|'reset'\|'doctor'`, body `{ action, sessionId?, workspaceId?, overrides?, force? }`). Enforces `knownSessions()` while allowing brand-new blank sessions carrying a Host-verified opaque DSH `workspaceId` (`workspaceRegistry.get`/`list`); derives canonical workspace root strictly server-side via async `resolveSessionWorkspaceRoot` (`agents.get` / `sessions.get` `workingDirectory.get` & `session.header.cwd` → `sessions.list` → `await sessionPersistence.stat(sessionId)` → `workspaceRegistry.get(workspaceId)` & `workspaceRegistry.list()` session ownership → in-memory plan cwd → single-workspace / `workingDirectory.defaultDirectory` fallback; NEVER accepts client paths). Validates overrides via `models.js`, persists atomically to `$DSH_HOME/storages/mission-pilot/workspace-profiles.json`, and returns `{ ok, sessionId, workspaceRoot, workspaceName, hasWorkspaceProfile, updatedAt, globalConfig, workspaceOverrides, effectiveConfig, environment }` (or structured `mission-workspace-config/no-workspace` / `session` JSON errors distinguished from route-404 by the UI) (ADR-0004). |

---

## 3. Slash Commands (`commands.js`)

Registered as a single `/mission` command in `index.js` and dispatched by `commands.js`.

| Subcommand | Behavior |
|---|---|
| `/mission <objective>` / `/mission plan [--deep] <objective>` | Start a new Mission (triggers auto-prep, Repo Fingerprint, strict `lead_planning` isolation, phase-split `MISSION_PLANNING_POLICY`, and evidence-first Lead inspection; activates `deepPlanning` automatically when `--deep` is passed OR merged `planningDepth === 'deep'`). |
| `/mission --deep <objective>` | Start a new Mission with deep adaptive planning (parallel `mission_planning_research` persisted to `mission/research.md`, 6-dimension charter, `ask_user_question` trade-off clarification, and strict Plan Quality Gate). |
| `/mission` / `/mission status` | Live status: phase, milestones/tasks, active jobs, validation budget, configured routes. |
| `/mission models` | Effective role routes (Workspace → Global merged), runtime settings (incl. `planningDepth`), validation budget scope, session model allowlist, and live LLM preflight diagnostics. |
| `/mission doctor` *(0.4.3)* | Run Environment Doctor (`runEnvironmentDoctor` with `force: true`) checking Git ≥ 2.36 & `core.longpaths`, shell (`pwsh`/`bash`), live FS tools, `@vscode/ripgrep` + system `rg`, and workspace Git state (`✅`/`⚠️`/`❌` + OS-specific install hints). Also runnable via `npm run doctor` (`scripts/doctor.mjs`). |
| `/mission board` | Display Agent Teams Shared Tasks board in chat. |
| `/mission history [limit]` | List recent receipts from durable `missions-index.json` (default 20, max 100). |
| `/mission pause` / `/mission resume` | Pause or resume dispatching for the active Mission. |
| `/mission resume <missionId>` | Hydrate a non-completed Mission from `missions-index.json` into the current session (or print historical summary for completed Missions). |
| `/mission worktrees` | Inspect managed Git worktrees, branches, and unmerged / `unknownIgnored` preserved worktrees. |
| `/mission rescue` | Interrupt and release stuck or `stopping-unconfirmed` jobs while preserving worktrees. |
| `/mission gc [--prune-kept]` | Garbage-collect expired Mission state files and stale worktrees (`--prune-kept` also removes stale preserved worktrees). |
| `/mission clear [--force]` / `/mission cancel [--force]` | Clear/cancel current Mission state, restore Lead `tools.restrict`, and clean merged/clean temporary worktrees. |
| `/mission start` / `/mission confirm` | **RETIRED** — always return an explanatory error; execution requires an approved plan via `mission_propose_plan` → `mission_dispatch`. |

---

## 4. WebUI Surfaces (`client-src/` → `client.js`)

| UI Surface | Host Slot / Tab / Protocol | Single Owner Fragment | Key Content & Intentional Constraints |
|---|---|---|---|
| Plugin Settings Row & Form | `plugins.row.config` (`@local/dsh-mission-pilot#local-dsh-mission-pilot`) | `30-config-form.js`, `20-shared-helpers.js`, `35-summary-and-badges.js` | **Global Defaults**: Role routes, Worker Pool editor + allocation preview, Validation Budget, Policy Banner, collapsible Advanced pane (timeouts, teams, TTL, capability isolation, curator, repo mirror, `fsInspectFallback`, `planningDepth`), plus pointer to Right Sidebar `Models` tab for per-project overrides. |
| Composer Input Dock | `conversation.input.dock` (`order: 15`) | `40-mission-dock.js` | Compact live phase/progress/workers/budget strip, 1s elapsed ticker, Pause/Resume, confirm-guarded Rescue, Board/Plan/`Models` (`⚙`) shortcuts, dismissible completed summary. |
| Session Header Action | `conversation.session.header.actions` (`order: 25`) | `70-header-and-session.js` | Quick Mission status pill (`done/total`) opening the Mission Board tab plus compact `⚙` Models shortcut. |
| Left-Sidebar Session Indicator | `sidebar.session.row.leading` (`order: 15`) | `70-header-and-session.js` | Compact status dot on sessions with an active or paused Mission. |
| Right-Sidebar Mission Board | `sidebar.right.pane.tab` (`@local/dsh-mission-pilot/board`, kind `missionBoard`) | `60-mission-board.js`, `55-plan-and-agents.js`, `58-models-and-doctor.js` | Segmented `[ Board \| Plan \| Models ]` (`[ Board \| Models ]` during `planning` & empty pre-mission state preserving `data-mission-board="empty"`) inside bounded `boardShell` + `boardScroll`: dismissible `EnvironmentAlertBanner` (only when `overall` is `warn` or `error`), Active Agents Strip (live tool badge, persona, guard denials, subagentchat deep-link), Milestones, Contract Assertions, Tasks (filter + search incl. persona), Validation & History, Capability Grants Audit, Repo Mirror status chip, Artifacts, Integration (branch + SHAs + conflict/OOS IDs ONLY), Kept Worktrees, and `TaskDetailDrawer`. |
| Finalized Plan View | Inside `MissionBoardTab` (`Plan` segment) | `55-plan-and-agents.js` | Structured + Markdown views, Plan Version switcher, Capabilities & Isolation card (mode, toolGroups, skills, hidden groups, projection-reported saved-token estimate), Design Options, Risks, Task Personas/Skills. |
| Models & Environment View *(0.4.3 / 0.4.5)* | Inside `MissionBoardTab` (`Models` segment — available pre-mission & active) | `58-models-and-doctor.js`, `30-config-form.js`, `60-mission-board.js` | `MissionModelsPanel` reusing shared `MissionConfigFields` (zero duplicate form logic). Discovers `sessionId` (with `uiSession.adapter.current` fallback) and optional sanitized opaque `workspaceId` (`workspaces.list` / `sessions` / `uiWorkspace`, bounded auto-reprobe on hydration), calls `POST /api/mission-pilot/workspace-config` via `resolveMissionApiUrl` + `credentials: 'same-origin'`, and distinguishes structured `mission-workspace-config/no-workspace` / `session` errors (keeping **`This Project`** clickable with Retry + Open Global Default) from missing-route 404. Scope switcher: **`This Project (<workspaceName>)`** (default; custom vs inheriting badge, effective route strip, minimal-diff `buildWorkspaceOverrides` save, Reset to Global Defaults, active-mission wave notice) vs **`Global Default`** (inline `MissionForm`), plus `EnvironmentDoctorCard` (OS/arch, `gitState`, `shellTool`, `fsFallbackActive`, checks with Copy `installHint` and **Re-check**). |
| Mission Artifact Viewer Tab | `sidebar.right.pane.tab` (`@local/dsh-mission-pilot/artifact`, `dsh-resource://mission-pilot/**`) | `50-artifact-tab.js` | Read-only viewer for `plan`, `plan_version`, `contract`, `tasks` (pretty JSON), `knowledge`, `report` with Refresh, Raw/Markdown toggle (`MarkdownText`), Copy, `updatedAt`. |

---

## 5. Configuration Settings (`models.js` ↔ `30-config-form.js`)

Single source of truth for schema validation: `models.js` (`Config`, `CONFIG_FIELDS`, `inspectConfig`, `normalizeConfig`). Mirrored UI defaults/validation: `client-src/00-runtime-and-i18n.js` & `20-shared-helpers.js` & `30-config-form.js`.

| Setting Key | Type / Allowed Values | Default | UI Section | Purpose |
|---|---|---|---|---|
| `lead` | `{ provider?, model?, reasoningEffort? }` | `{}` | Roles | Auto-switch Lead session model on `/mission <objective>` (empty = current session route). |
| `worker` | `{ provider?, model?, reasoningEffort? }` | `{}` | Roles | Fallback Worker route when `workerPool` is empty (empty = inherit Lead). |
| `workerPool` | `Array<{ provider, model, reasoningEffort?, weight: 0..32 }>` (max 16) | `[]` | Worker Pool | Prioritized multi-model Worker tiers (`0` pauses a tier). |
| `workerPoolMode` | `'weighted' \| 'priority'` | `'weighted'` | Worker Pool | Slot allocation algorithm across pool tiers. |
| `validator` | `{ provider?, model?, reasoningEffort? }` | `{}` | Roles | Primary Validator route (empty = inherit Lead). |
| `validatorMode` | `'dual' \| 'single'` | `'dual'` | Validator | `dual` runs Scrutiny → User Testing; `single` runs one Validator. |
| `scrutinyValidator` | `{ provider?, model?, reasoningEffort? }` | `{}` | Validator (Dual) | Optional Scrutiny override (empty = inherit `validator`). |
| `userTestingValidator` | `{ provider?, model?, reasoningEffort? }` | `{}` | Validator (Dual) | Optional User Testing override (empty = inherit `validator`). |
| `maxWorkers` | `integer (1..8)` | `2` | Execution | Upper concurrency ceiling for parallel Workers. |
| `maxValidationRounds` | `integer (1..12)` | `3` | Validation Budget | Attempts allowed per budget unit (ADR-0001). |
| `validationBudgetScope` | `'milestone' \| 'mission'` | `'milestone'` | Validation Budget | Per-milestone (+ `__final__`) vs shared mission-wide allowance. |
| `enforceSessionModelPolicy` | `boolean` | `false` | Validation Budget / Policy | Opt-in fail-closed enforcement of session `subagent/model-selection-policy`. |
| `workerTimeoutMs` | `0 \| integer (60_000..7_200_000)` | `1_200_000` | Advanced | Per-Worker hard timeout (triggers soft `steer()` wrap-up when ≥ 300s). |
| `validatorTimeoutMs` | `0 \| integer (60_000..7_200_000)` | `600_000` | Advanced | Per-Validator hard timeout. |
| `reviewTimeoutMs` | `0 \| integer (60_000..86_400_000)` | `1_800_000` | Advanced | Plan Review Card wait timeout (`0` = wait forever). |
| `disposeGraceMs` | `integer (5_000..120_000)` | `15_000` | Advanced | Graceful child-stop window on plugin unload/HMR reload. |
| `autoEnableTeams` | `boolean` | `true` | Advanced | Auto-enable Agent Teams on Lead session at Mission start/dispatch. |
| `stateTtlDays` | `integer (0..365)` | `14` | Advanced | Retention days for completed Mission state files (`0` disables GC). |
| `toolIsolation` *(0.4.2)* | `'strict' \| 'workers-only' \| 'off'` | `'strict'` | Advanced | Scope of `tools.restrict` + `system-prompt/assemble` isolation (Lead+children, children only, or off; security `tools.guard` always active). |
| `leadAutoApproveSensitive` *(0.4.2)* | `boolean` | `false` | Advanced | When `false` (`all-except-sensitive`), runtime grants of Sensitive Groups (`mcp:frida`, `mcp:windows`, `android`) require user confirmation via `userQuestions.ask()`. |
| `capabilityCurator` *(0.4.2)* | `'auto' \| 'always' \| 'inline'` | `'auto'` | Advanced | Controls when `capability_curator` planning research runs automatically vs always vs inline Lead search only. |
| `repoMirrorMode` *(0.4.2)* | `'on-approve' \| 'on-seal' \| 'off'` | `'on-approve'` | Advanced | Controls when the one-way `<repo>/.mission/` mirror writes artifacts (never in `planning`). |
| `repoMirrorMaxKeep` *(0.4.2)* | `integer (1..50)` | `10` | Advanced | Maximum historical Mission directories kept in `<repo>/.mission/` before pruning oldest entries. |
| `fsInspectFallback` *(0.4.3)* | `'auto' \| 'always' \| 'off'` | `'auto'` | Advanced | Controls conditional admission of pure-Node `mission_fs_inspect` (`auto` admits only when Environment Doctor sets `needsFsFallback: true` — zero token overhead on healthy hosts; `always` forces admission; `off` disables it). |
| `planningDepth` *(0.4.5)* | `'auto' \| 'deep'` | `'auto'` | Advanced | Controls Lead planning thoroughness (`auto` = adaptive standard with calibrated multi-worktree quality gate; `deep` = equivalent to `/mission --deep`, enabling parallel `mission_planning_research`, 6-dimension review, and strict Plan Quality Gate). |

> **2-Tier Config Resolution (0.4.3 / 0.4.5 · ADR-0004):** All **25** settings have Global Defaults stored in DSH Plugin Settings (`Plugins → Mission pilot → Configure`). **19** project-tunable keys (`ALLOWED_WORKSPACE_OVERRIDE_KEYS` in `workspace-config.js`, mirrored 1:1 as `PROJECT_OVERRIDE_KEYS` in `client-src/00-runtime-and-i18n.js`: `lead`, `worker`, `workerPool`, `workerPoolMode`, `validator`, `validatorMode`, `scrutinyValidator`, `userTestingValidator`, `maxWorkers`, `maxValidationRounds`, `validationBudgetScope`, `enforceSessionModelPolicy`, `toolIsolation`, `leadAutoApproveSensitive`, `capabilityCurator`, `repoMirrorMode`, `repoMirrorMaxKeep`, `fsInspectFallback`, `planningDepth`) may be overridden per workspace in `$DSH_HOME/storages/mission-pilot/workspace-profiles.json` and merged at runtime via `controller.js` `safeConfigSnapshot(agentOrCwd)` / `effectiveConfigFor(agentOrCwd)`. The 6 remaining global-only Advanced keys (`workerTimeoutMs`, `validatorTimeoutMs`, `reviewTimeoutMs`, `disposeGraceMs`, `autoEnableTeams`, `stateTtlDays`) are hidden in Project scope (`projectScope: true`) and edited only in Global Defaults.

---

## 6. Durable Projection Wire Contract (`projection.js` & `index.js`)

Projection key: `mission` · Record type: `plugin:mission-pilot/state` · State schema: `SCHEMA_VERSION = 4`. All `0.4.2` fields are strictly optional/nullable for full v3/v4 backward compatibility:

- **Mission-level (`0.4.2` additive)**:
  - `designOptions?: Array<{ title: string, summary: string, pros?: string[], cons?: string[], chosen?: boolean }>`
  - `risks?: Array<{ risk: string, mitigation: string }>`
  - `capabilities?: { mode: 'strict'|'workers-only'|'off', toolGroups: string[], extraTools?: string[], skills?: string[], hiddenGroups?: Array<{ id: string, toolCount: number, estimatedTokens: number }>, estimatedActiveTokens?: number, estimatedSavedTokens?: number, reason?: string | null } | null`
  - `capabilityGrants?: Array<{ id: string, at: string, target: string, grantedBy: 'lead'|'user', addedToolGroups?: string[], addedTools?: string[], addedSkills?: string[], personaSlug?: string | null, reason: string }>`
  - `repoMirror?: { mode: 'on-approve'|'on-seal'|'off', dir?: string | null, lastSyncedAt?: string | null, error?: string | null } | null`
- **Task-level (`tasks[]` `0.4.2` additive)**:
  - `personaSlug?: string | null`, `personaName?: string | null`, `personaEmoji?: string | null`, `skills?: string[]`, `toolGroups?: string[]`
- **Job-level (`activeJobs[]` / `recentJobs[]` `0.4.2` additive)**:
  - `personaSlug?: string | null`, `personaName?: string | null`

---

## 7. Mandatory Pre-Feature Checklist & Do-Not-Duplicate Rules

### Pre-Feature Checklist (Required Before Any PR / Proposal)
1. **Read canonical docs first**: [ARCHITECTURE.md](ARCHITECTURE.md), [WORKFLOWS.md](WORKFLOWS.md), this registry, [GLOSSARY.md](../GLOSSARY.md), and relevant [docs/adr/](adr/) files.
2. **Search this registry for existing owners**: Verify no existing tool, HTTP route, slash subcommand, UI surface, or setting already covers the user need.
3. **Avoid creating a new tool/tab/setting by default**: Prefer extending an existing owner cleanly (e.g., an additive parameter on an existing tool or an optional projection field rendered inside an existing section).
4. **Write an ADR for architectural changes**: Any new tool, storage mechanism, host-hook pattern, schema bump, or cross-cutting security policy requires a numbered ADR in `docs/adr/` BEFORE implementation.
5. **Update this registry & `GLOSSARY.md` in the same change**: No new tool, route, setting, or domain term may ship unregistered.
6. **Verify invariants**: `npm run build:client && npm run check:client && npm test`, 100% `DICT_EN`/`DICT_VI` key parity, validated CSS tokens, and backward-compatible state schema.

### Explicit Do-Not-Duplicate & Regression-Prevention Rules

| Rule | Prohibition | Why / Canonical Owner |
|---|---|---|
| **R1. Guard vs. Capabilities Split** | NEVER duplicate path containment, PowerShell/POSIX shell scanning, or runtime file protection inside `capabilities.js`, and NEVER move catalog discovery, Environment Doctor/fallback admission, token estimation, or `tools.restrict` visibility logic into `guard.js`. | `guard.js` = monotonic runtime security (using `platform.js` path primitives); `capabilities.js` + `platform.js` = visibility, curation, diagnostics, and provisioning (ADR-0002, ADR-0004). |
| **R2. Single Orchestration Authority (No Shadow Agency Spawns)** | NEVER remove `summon_expert`, `summon_experts`, `summon_expert_team`, `get_expert_team`, `list_expert_teams`, `subagent`, `spawn_subagent`, or `create_agent` from the Hard-Denylist or let Agency spawn its own Workers inside a Mission. | Agency supplies **personas** (domain knowledge); Mission owns **execution, worktrees, concurrency, and validation** (ADR-0002). |
| **R3. Integration Panel Scope Lock** | NEVER add inline diff output, changed-file lists, or copy-git-command buttons to the Mission Board's Integration section. | Explicit product owner decision recorded in [UI-FIX-NOTES-0.4.0.md](UI-FIX-NOTES-0.4.0.md). Show only branch name, `base → head` short SHAs, conflict/out-of-scope task IDs, and the "Lead checkout unchanged" note. |
| **R4. Never Fabricate Token Numbers** | NEVER invent or approximate token usage in `client-src/` when the Host does not report it. | Display real Host-reported usage or explicit backend-projected `capabilities.estimatedSavedTokens` only. |
| **R5. `$DSH_HOME` Is the Sole Source of Truth** | NEVER read `<repo>/.mission/` back as Mission state, approval evidence, or artifact route input, NEVER write to `<repo>/.mission/` during `planning` (including `mission/research.md`), and NEVER write per-project workspace config (`workspace-profiles.json`) inside `<repo>`. | `<repo>/.mission/` is a strictly one-way, best-effort human/IDE mirror (ADR-0003); `mission/research.md` and `workspace-profiles.json` live strictly under `$DSH_HOME/storages/mission-pilot/` (ADR-0004). |
| **R6. Zero `session.v4.jsonl` Telemetry Bloat** | NEVER persist high-frequency tool-start/tool-end telemetry via `plugin:mission-pilot/state` or hook async `tools/pre-execute` waterfalls. | Tier-2 ephemeral telemetry belongs strictly in controller RAM served via `POST /api/mission-pilot/live-activity`. |
| **R7. Platform Module Inject Prohibition** | NEVER add `@deepseek-ai/dsh-client-ui-primitives` to `package.json` `dsh.client.inject`. | It is a WebUI platform module loaded lazily via `require()` inside `client-src/00-runtime-and-i18n.js`, not a Cordis plugin service. |
| **R8. Scrollport Discipline** | NEVER render a right-sidebar tab or view (including `Board`, `Plan`, `Models`, and empty pre-mission state) without a bounded flex shell (`height: 100%; min-height: 0; overflow: hidden`) and dedicated inner scrollport (`overflow-y: auto; overscroll-behavior: contain`). | Required by DSH `.P3OORG_tabBody` layout contract. |
| **R9. Validation Budget Single Source** | NEVER check `plan.attemptsRun >= plan.maxValidationRounds` directly to decide exhaustion or escalation. | Always go through `isValidationBudgetExhausted(plan)` and bucket helpers in `contract.js` (ADR-0001). |
| **R10. Lead Checkout Immutability** | NEVER merge into, reset, or checkout the user's Lead working tree from Host code or allow User Testing to mutate tracked files. | All merges happen in `$DSH_HOME/storages/mission-pilot/worktrees/` on `mission/<slug>/integration`; Lead receives an explicit `git merge` handoff on seal. |
| **R11. Option B Clean Seam** | NEVER introduce imports from `controller.js`, `plan-review.js`, `worktree.js`, `integration.js`, `projection.js`, or `repo-mirror.js` into `capabilities.js` or `curator.js` *(importing pure/fs `platform.js` IS clean and allowed)*. | Preserves clean extraction into a standalone `dsh-capability-curator` plugin (ADR-0002, ADR-0004). |
| **R12. Safe Git Bootstrap & Server-Derived Workspace Root** | NEVER run `git add -A` inside `bootstrapGitBaseline` or bootstrap Git without explicit `userQuestions.ask()` confirmation; NEVER accept a client-supplied filesystem path in `POST /api/mission-pilot/workspace-config`. | Prevents committing untracked/sensitive files and blocks path-traversal writes; workspace root is always derived on the Host from `sessionId` and/or a Host-verified opaque DSH `workspaceId` via `workspaceRegistry` (ADR-0004). |
