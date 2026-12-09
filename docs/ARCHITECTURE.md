# Mission Pilot Architecture (`0.4.2`)

Canonical architecture reference for `@local/dsh-mission-pilot`. Read this document together with [WORKFLOWS.md](WORKFLOWS.md), [FEATURE-REGISTRY.md](FEATURE-REGISTRY.md), [GLOSSARY.md](../GLOSSARY.md), and [docs/adr/](adr/) **before** proposing or implementing any change.

---

## 1. High-Level System Overview

Mission Pilot runs as a Cordis bundle on the DeepSeek Harness (DSH) Host (`node`) with a generated browser WebUI client (`client.js` built from `client-src/`).

```mermaid
flowchart TB
  subgraph WebUI["DSH WebUI (Browser — client.js ← client-src/00..80)"]
    Settings["MissionForm (plugins.row.config)"]
    Dock["MissionDock (conversation.input.dock)"]
    Header["MissionHeaderAction + MissionSessionBadge"]
    Board["MissionBoardTab (Board / Plan / ActiveAgents / Drawer)"]
    ArtifactTab["MissionArtifactTab (dsh-resource://mission-pilot/...)"]
    SubagentChat["Native Subagent Chat Tab (dsh-resource://subagentchat/...)"]
  end

  subgraph Transport["Host ↔ WebUI Boundary"]
    Proj["Durable Session Projection\nkey='mission' · plugin:mission-pilot/state\n(schema v4, low-frequency state)"]
    LiveAPI["Ephemeral Live Telemetry\nPOST /api/mission-pilot/live-activity\n(in-memory ring buffer, zero JSONL bloat)"]
    ArtAPI["Read-Only Artifact Route\nPOST /api/mission-pilot/artifact\n(allowlisted, symlink-free)"]
    PolicyAPI["Route Policy Probe\nPOST /api/mission-pilot/route-policy"]
    PlanCard["Native PlanReviewPanel\n(userQuestions intent='plan-review')"]
  end

  subgraph Host["DSH Host Plugin (@local/dsh-mission-pilot — Node)"]
    Index["index.js\nCordis entry · routes · projection"]
    Controller["controller.js\nPer-session state · locks · job lifecycle · seal"]
    Commands["commands.js\n/mission parser & handlers"]
    PlanReview["plan-review.js\nProposal validation · Plan Card · approval"]
    Tools["tools.js\n11 Lead tools · MISSION_POLICY · prompts"]
    Guard["guard.js\nMonotonic tools.guard policies & path containment"]
    Caps["capabilities.js\nCatalog · Repo Fingerprint · tools.restrict · Isolation · Grants"]
    Curator["curator.js\nCatalog search · parallel planning research (Option B seam)"]
    WorkerRunner["worker-runner.js\nWorker Pool dispatch · failover · settlement"]
    Validation["validation.js\nDual Scrutiny → User Testing · assertion gate"]
    Integration["integration.js\nHost serial merge · net-diff write_scopes"]
    Worktree["worktree.js\nLinked Git worktrees · locks · ignored-file policy"]
    Contract["contract.js\nMilestones · assertions · planHash · ADR-0001 budgets"]
    Projection["projection.js\nWire view · Goal UI sync · Agent Teams sync"]
    Artifacts["artifacts.js\nDurable Mission dir (plan.md, tasks.json, reports/)"]
    Mirror["repo-mirror.js\nOne-way <repo>/.mission/ mirror · .git/info/exclude"]
    State["state.js · history.js · models.js · pool.js · dispatch.js · schema.js · util.js"]
  end

  subgraph DshHost["DSH 0.2.2-rc.5 Host Services (Required & Optional)"]
    DshTools["tools (defineTool, guard, restrict)"]
    DshPrompt["systemPrompt (section, context, assemble, suppressRuntimeContext)"]
    DshSub["subagents (startActivation, agent/created, subagent/end)"]
    DshAgency["agencyAgentsLibrary + agencyAgentsPersona (optional, 332 personas)"]
    DshSkills["skills (list, get — optional)"]
    DshGoalTeams["goal + agentTeams + userQuestions + llm + sessions"]
  end

  subgraph Storage["Storage Layers"]
    DshHome["SOURCE OF TRUTH\n$DSH_HOME/storages/mission-pilot/\n• sessions/<key>.json (v4)\n• sessions/<key>/mission/*\n• worktrees/<mission>/*\n• missions-index.json (100)"]
    RepoMirror["ONE-WAY READ-ONLY MIRROR\n<repo>/.mission/<missionId>/*\n+ LATEST.md\n(ignored via .git/info/exclude)"]
  end

  Settings <--> PolicyAPI
  Dock & Header & Board <--> Proj
  Board --> LiveAPI
  Board --> ArtifactTab
  Board --> SubagentChat
  ArtifactTab --> ArtAPI
  PlanReview <--> PlanCard

  Index --> Controller & Tools & Projection & Artifacts
  Controller --> Commands & PlanReview & WorkerRunner & Validation & Integration & Worktree & Contract & Caps & Curator & Mirror & State
  Tools --> Guard & Caps & Curator & Controller
  Caps --> DshTools & DshPrompt & DshAgency & DshSkills
  Curator --> Caps & DshSub
  WorkerRunner & Validation --> Caps & Guard & Worktree & DshSub
  Controller & Artifacts --> DshHome
  Artifacts --> Mirror --> RepoMirror
  Host <--> DshGoalTeams
```

---

## 2. Server Module Responsibility Matrix

Every production `.js` file at the repository root is registered in `package.json` `exports` and `files`. Each module owns a single bounded responsibility—never duplicate logic across modules.

| Module | Single Responsibility | Pure / Side-Effecting | Key Consumers |
|---|---|---|---|
| `index.js` | Cordis plugin entry (`apply`, `inject`, `Config`, `missionProjectionDefinition`, re-exports), registers `/mission` command, session projection, and HTTP routes (`/artifact`, `/live-activity`, `/route-policy`). | Side-effecting (wiring) | DSH Host loader |
| `controller.js` | Per-session Mission controller factory: state map, per-session locks, atomic persistence, job lifecycle, soft `steer()` + hard deadlines, single-shot terminal settlement, wake coalescing (`agent.inbox.remove`), live in-memory activity ring buffer, integration orchestration, seal & cleanup. | Side-effecting (orchestrator) | `index.js`, `tools.js`, `commands.js` |
| `guard.js` | **Runtime security & containment boundary** (monotonic `tools.guard` hooks): `checkReadonlyTool`, `checkUserTestingTool` (`inspectUserTestingShellCommand`), `checkPlanningTool`, `checkGoalTool`, `checkMissionLeadTool`, `checkRuntimeProtectedTool`, `assertReportPathContained`, `.mission/` write protection. | Pure / sync fs `lstat`/`realpath` | `tools.js`, `controller.js`, `worker-runner.js`, `validation.js` |
| `capabilities.js` | **Visibility, curation & provisioning layer (0.4.2)**: `buildRepoFingerprint` (0-token root scan), `discoverCapabilitiesCatalog` (live tools + skills + 332 Agency personas with token estimates), tool-group classification (`mnemon-core` vs `mnemon-read`, dynamic MCP/plugin groups), Hard-Denylist, Sensitive Groups, `applyAgentIsolation` (`tools.restrict` intersection + `system-prompt/assemble` filter + `suppressRuntimeContext` + sanitized/capped skill & Agency persona injection), runtime grant resolution & audit records. | Host-service adapter + pure helpers | `controller.js`, `curator.js`, `worker-runner.js`, `validation.js`, `plan-review.js` |
| `curator.js` | **Self-contained planning curation engine (0.4.2, Option B seam)**: `mission_catalog_search` ranking/filtering across Agency personas, skills, and tool groups (~400-token compact results); `mission_planning_research` parallel read-only subagent orchestration (`capability_curator`, `codebase_scout`, `web_researcher`) with role-isolated profiles and Worker Pool failover. | Host-service adapter (`subagents`) | `controller.js`, `tools.js` |
| `repo-mirror.js` | **One-way `<repo>/.mission/` mirror (0.4.2)**: best-effort non-blocking mirroring of `plan.md`, `plan-v<N>.md`, `tasks.json`, `validation-contract.md`, `knowledge.md`, `summary.md`, `reports/*.md`, and `LATEST.md`; idempotent `<git-common-dir>/info/exclude` registration; oldest-dir pruning (`repoMirrorMaxKeep`). | Side-effecting (best-effort fs) | `controller.js`, `artifacts.js` |
| `tools.js` | Defines all 11 model-facing Mission tools via `defineTool`, registers `mission:policy` (`order: 9800`) and `mission:state` (`order: 650`, `required: true`) prompt hooks, and attaches monotonic `tools.guard` delegates. | Host-service adapter (`tools`, `systemPrompt`) | `index.js` |
| `worker-runner.js` | Worker Pool tier assignment, route failover (provider/model errors only), isolated Git worktree provisioning, integration-HEAD lineage, pre-allocated `childId` isolation hook wiring, `reset_worktree`, deadlines, and single-shot result settlement. | Side-effecting | `controller.js` |
| `validation.js` | Validator mode (`dual` / `single`), Scrutiny → User Testing sequential chain (`validatingStarting` lock held across handoff), `VALIDATOR_OUTPUT_SCHEMA`, strict verdict + assertion parsing, User Testing post-run `git status --porcelain` integrity check & worktree restore, ADR-0001 budget booking. | Side-effecting | `controller.js` |
| `integration.js` | Host-side serial merge into `mission/<slug>/integration` linked worktree (`--ff-only` / `--no-ff`, command-scoped `-c user.*` fallback, conflict abort), plan-time `write_scopes` overlap check, post-worker **net-diff** `write_scopes` check (`git diff -M -C base..head`), `ensureIntegrationNodeModules` symlink (read-only integration worktree only), `inspectUserTestingMutations`. | Side-effecting (`execFile('git')`) | `controller.js`, `validation.js`, `worktree.js` |
| `worktree.js` | Git ≥ 2.36 version check, `buildGitEnv`, linked worktree create/reset/inspect/cleanup, PID-aware lockfiles, `DISPOSABLE_IGNORED_DIRS` (incl. `.mission`) vs `unknownIgnored` classification, canonical path containment. | Side-effecting (`execFile('git')`) | `worker-runner.js`, `integration.js`, `commands.js`, `controller.js` |
| `contract.js` | Pure domain model for milestones, validation contract assertions, canonical `planHash` (SHA-256), milestone DAG validation, `appendFixTasks` (`supersedes_task_ids`, 32-task cap), cumulative final acceptance, and ADR-0001 per-bucket validation budgets (`__final__`, `__mission__`, `<milestoneId>`). | **100% pure** | `plan-review.js`, `projection.js`, `validation.js`, `artifacts.js`, `controller.js` |
| `plan-review.js` | Plan proposal validation (milestones, contract, write scopes, design options, risks, capabilities, personas), plan-review markdown rendering, bounded `userQuestions.ask()` + `reviewTimeoutMs` + orphaned `inFlightReview` self-heal, durable approval binding, best-effort Teams sync, Goal re-approval revocation. | Side-effecting | `controller.js` |
| `artifacts.js` | Durable Mission directory under `$DSH_HOME/storages/mission-pilot/sessions/<key>/mission/` (`0o700` dir, atomic `0o600` files): `plan.md`, `plan-v<N>.md`, `validation-contract.md`, `tasks.json`, `knowledge.md` (64 KB FIFO cap), `reports/*`; allowlisted `resolveArtifactPath` / `readArtifact` (`lstat` + `realpath`, 256 KB cap). | Side-effecting (fs) | `controller.js`, `index.js`, `validation.js`, `worker-runner.js` |
| `projection.js` | Builds the WebUI wire view (`buildMissionWireView`) for `plugin:mission-pilot/state`, manages native Goal UI synchronization (`createGoalSync`, `syncGoalDisarm`) and Agent Teams Shared Tasks synchronization (`createTeamSync`). | Pure projection + Host sync | `index.js`, `controller.js`, `plan-review.js` |
| `state.js` | Per-session durable JSON store (`SCHEMA_VERSION = 4`), v3 → v4 migration, atomic write + PID lockfile fallback, immutable candidate report snapshots, TTL GC, `kept-worktrees.json` tracking. | Side-effecting (fs) | `controller.js`, `commands.js`, `history.js`, `artifacts.js` |
| `commands.js` | `/mission` command parser and subcommand handlers (`plan [--deep]`, `--deep`, `status`, `models`, `board`, `history`, `pause`, `resume [<id>]`, `worktrees`, `rescue`, `gc [--prune-kept]`, `clear [--force]` / `cancel [--force]`, retired `start`/`confirm` rejections). | Side-effecting | `controller.js` |
| `dispatch.js` | Low-level child activation name validation (`VALID_NAME`), directory/worktree validation, live route preflight, and `subagents.startActivation` retry wrapper (`MAX_DISPATCH_PROMPT_CHARS = 64_000`). | Side-effecting | `worker-runner.js`, `validation.js`, `curator.js` |
| `models.js` | Schemastery `Config` schema (all settings), `inspectConfig`, `normalizeConfig`, live `llm.resolveCallConfig` preflight, session `subagent/model-selection-policy` reading & remediation hints, validator self-review collision warnings. | Pure + Host LLM/policy query | `index.js`, `controller.js`, `commands.js`, `plan-review.js`, `dispatch.js` |
| `pool.js` | Dependency-free Worker Pool scheduler (`weighted` Largest Remainder + priority tie-break, `priority` quota fill, `weight: 0` pause, `degraded` failover). Mirrors cleanly in `client-src/`. | **100% pure** | `models.js`, `worker-runner.js`, `util.js` |
| `history.js` | Bounded (100 entries) atomic `missions-index.json` receipt store for `/mission history` and `/mission resume <missionId>`. | Side-effecting (fs) | `controller.js`, `commands.js` |
| `schema.js` | Locates Schemastery and DSH host packages (`@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-atomic-write`, etc.) from the running DSH installation without installing anything. | Host module resolver | `models.js`, `tools.js`, `state.js`, `util.js` |
| `util.js` | Shared pure helpers: `token`, `clipText`, `printable`, `formatDuration`, `phaseLabel`, `createMissionMessage`, pool label formatting. | **100% pure** | All server modules |

---

## 3. Client Bundle Architecture (`client-src/` → `client.js`)

`client.js` is **generated** by `scripts/build-client.mjs` (concatenating `client-src/*.js` in lexicographic order inside `window.__ModuleLoader__.load({ id: '@local/dsh-mission-pilot', factory(require) { … } })`, zero bundler, zero dependencies, byte-stable). Always edit `client-src/` and run `npm run build:client && npm run check:client`; `test/client-build.test.js` fails on drift.

| Fragment | Responsibility |
|---|---|
| `client-src/00-runtime-and-i18n.js` | Lazy `require('@deepseek-ai/dsh-client-ui-primitives')`, plugin constants, `DEFAULTS`, limits, and full `DICT_EN` / `DICT_VI` localization dictionaries (100% key parity enforced by `test/client.test.js`). |
| `client-src/10-i18n-helpers-and-styles.js` | Locale normalization/interpolation, projection subscription hook (`useMissionProjection`), unique DOM ID helper, injected `FOCUS_CSS` (`.mp-control`, `.mp-drawer`, container queries `@container (min-width: 720px)`, `.mp-markdown`), and shared style dictionary `S` using validated DSH `design-platform.css` tokens (`--dsw-*`, `--dsh-*`). |
| `client-src/20-shared-helpers.js` | Config form draft normalization (`toDraft`, `sameDraft`, `operations`, `validateDraftEfforts`), mirrored `computePoolAllocation` / `poolPreview`, `useCatalog` (live `remote.session.modelCatalog()`), `useRoutePolicy` (`POST /api/mission-pilot/route-policy`), command execution (`executeMissionCommand`), board/artifact/subagent navigation helpers. |
| `client-src/30-config-form.js` | `MissionForm`, `RoleSection`, `PolicyBanner`, Worker Pool editor, Validation Budget section, and collapsible **Advanced** pane (timeouts, retention, teams, and 0.4.2 capability isolation / curator / repo mirror controls). |
| `client-src/35-summary-and-badges.js` | Plugin row `Summary`, phase/status badges, `ElapsedTime` 1s ticker, `MarkdownText` wrapper (with raw fallback), artifact address encoding/fetching, `subagentChatAddress` / `openSubagentChat`, task filtering/duration/secondary-line helpers, token usage formatting (host-reported only). |
| `client-src/40-mission-dock.js` | `MissionDock` (`conversation.input.dock`, `order: 15`): live phase/progress/workers/budget strip, live durations, confirm-guarded Rescue, Pause/Resume, Plan/Board shortcuts, dismissible completed-mission summary. |
| `client-src/50-artifact-tab.js` | `MissionArtifactTab` & `MissionArtifactTabTitle` (`dsh-resource://mission-pilot/...`): read-only viewer for `plan`, `plan_version`, `contract`, `tasks` (pretty-printed JSON), `knowledge`, and `report` with Refresh, Raw/Rendered toggle, Copy, and `updatedAt`. |
| `client-src/55-plan-and-agents.js` | `useLiveActivity` (polls `POST /api/mission-pilot/live-activity` only while jobs are active), `useChildSessionUsage`, `mergeActiveJobs`, `FinalizedPlanView` (Structured + Markdown views, Plan Version switcher, Capabilities & Isolation card, Design Options, Risks, Task Personas/Skills), `ActiveAgentsStrip` (live tool badge, guard denials, subagent chat deep-link), and `TaskDetailDrawer` (persona, skills, tool groups, run history, write scopes, reports). |
| `client-src/60-mission-board.js` | `MissionBoardTab` & `MissionBoardTabTitle`: right-sidebar shell (`Board` / `Plan` segmented toggle), search (incl. persona slug/name), milestone & status filters, collapsible sections (Active Agents, Milestones, Validation Contract, Tasks, Validation & History, Capability Grants Audit, Artifacts, Integration, Kept Worktrees), and responsive `TaskDetailDrawer`. |
| `client-src/70-header-and-session.js` | `MissionHeaderAction` (`conversation.session.header.actions`, `order: 25`) and `MissionSessionBadge` (`sidebar.session.row.leading`, `order: 15` dot indicator). |
| `client-src/80-apply-and-internals.js` | Client `inject` declaration, `apply(ctx)` slot/tab/resource/locale registrations with reverse-order disposal, and `__internals` export table for `test/client.test.js`. |

---

## 4. DSH Host Integration Contract (`dsh ^0.2.2-rc.5`)

Every host API integration follows strict defensive rules so Mission Pilot degrades gracefully when optional plugins are uninstalled and never violates DSH host invariants.

### 4.1 Tool Visibility Isolation (`tools.restrict`)
- **API**: `agent.ctx.tools.restrict({ allow })` returns a `disposer()` (`@deepseek-ai/dsh-tools`).
- **Critical intersection rule**: `ToolsService` exposes `tools.view(agent).restrictableNames` (`Set<string>`) and `tools.definitions()` (global catalog across all tools, unaffected by active scope restrictions) — it has **no** `.list()` method. `tools.restrict()` **throws** if `allow` contains any name outside `restrictableNames`, so `capabilities.js` ALWAYS intersects the target allowlist against `tools.view(agent).restrictableNames` (and strips `'run_code'` plus `HARD_DENYLIST`) before calling `restrict`, while using `tools.definitions()` for catalog discovery and token estimation so a restricted Lead still sees hidden groups in `mission_catalog_search`.
- **Automatic `<available_skills>` suppression**: Omitting `'skill'` from `allow` automatically suppresses `@deepseek-ai/dsh-tool-skill`'s ~22 KB `<available_skills>` system-prompt injection.
- **Stacked-restrict intersection & lifecycle restore**: Stacked `tools.restrict()` calls intersect, so expanding Lead's allowlist in `mission_grant_capabilities` MUST invoke the previous disposer **before** re-calling `tools.restrict({ allow: expanded })`. Spawned children receive independent scopes, so Lead's restriction never leaks onto Workers. When `toolIsolation === 'strict'`, Lead's disposer MUST run unconditionally on `mission_complete`, `/mission clear`, `/mission cancel`, and controller `dispose()` to restore the full session toolset.

### 4.2 Monotonic Security Guard (`tools.guard`)
- **API**: `toolCtx.tools.guard(fn)` — synchronous, monotonic (may deny a call with `{ reason }`, can **never** grant a tool that was restricted or unregistered).
- **Separation from `tools.restrict`**:
  - `capabilities.js` (`tools.restrict`) governs **visibility, token budget, and domain provisioning** (which tools the model sees in its schema).
  - `guard.js` (`tools.guard`) governs **runtime security invariants** (path containment, symlink refusal, shell command scanning, runtime/bundle protection, planning mutation lock, `.mission/` write protection, Hard-Denylist enforcement).
  - Both layers run together (defense in depth). If a host lacks `tools.guard`, Mission **fails closed** and refuses to spawn read-only or User Testing children.

### 4.3 System Prompt Filtering & Runtime Context Suppression
- **`agent.ctx.on('system-prompt/assemble', async (assembly, context, next) => ..., { prepend: true })`**: In DSH's Cordis waterfall, `next()` takes no arguments; registering with `{ prepend: true }` and filtering `const out = await next()` ensures filtering runs **after** inner hooks (`dsh-mnemon`, `dsh-working-directory`). Always preserves `harness:identity`, `mission:*`, `deployment:*`, core filesystem/sandbox/working-directory sections, and `'mnemon'` / `'mnemon:snapshot-history'` when Mnemon is approved for that role. Strips unapproved foreign plugin sections (e.g., `rea`, `mcp-resources`, `undo`, `agency:experts`, `agency:teams`).
- **`agent.ctx.systemPrompt.suppressRuntimeContext()`**: Called on isolated child subagents to drop non-required runtime contexts while preserving `required: true` contexts (`working-directory:current`, `subagent:identity`; Mission's own worker/validator prompt sections supply delegation, scope, and safety rules).
- **Prompt prefix cache friendliness**: `mission:policy` registers at `order: 9800` (`interpolate: false`) near the tail of the system prompt so DSH's leading static prefix cache stays warm across non-Mission turns.

### 4.4 Subagent Lifecycle & Pre-First-Turn Hook
- **API**: `subagents.startActivation(...)`, `ctx.on('agent/created', childAgent => ...)`, `ctx.on('subagent/end', info => ...)`.
- **Pre-allocated `childId` binding**: Because `subagents.startActivation` does not accept `toolFilter` or `persona` options directly, Mission pre-reserves `childId` and registers the child's target isolation profile before calling `startActivation`. When `agent/created` fires synchronously during child setup, `applyAgentIsolation(childAgent, profile)` attaches `tools.restrict`, `system-prompt/assemble`, `suppressRuntimeContext`, approved skills, and Agency persona **before** the child's first LLM turn executes.

### 4.5 332 Agency Personas (`@michengai/dsh-agency-agents` — Optional)
- **Services**: `ctx.get('agencyAgentsLibrary')` (`await lib.catalog()` → `{ experts: [{ slug, name, nameEn, description, descriptionEn, emoji, division, divisionZh, custom, conflict }], enabled, revision }`) and `ctx.get('agencyAgentsPersona')` (`await src.getPrompt(slug, division, locale)` → `Promise<{ prompt: string }>` object; unwrap `typeof res === 'string' ? res : res?.prompt` and normalize `locale` to `'en' | 'zh'`).
- **Safe overlay rules**:
  1. Never required: if either service is absent or throws, Mission degrades cleanly without persona overlays. Always look up `expert` from `catalog()` first, skip entries with `expert.conflict === true`, and pass the exact `expert.division` (including `custom-*`).
  2. Escape template braces (`{{` → `{ {` or equivalent) and cap persona text (max 6,000 chars) before registering `childCtx.systemPrompt.section({ name: 'mission:worker-persona', order: 9850, interpolate: false, ... })`.
  3. Order persona **after** Mission Worker safety, scope (`write_scopes`), and reporting rules so Mission governance always overrides persona style instructions.
  4. **No shadow delegation**: Agency orchestration tools (`summon_expert`, `summon_experts`, `summon_expert_team`, `get_expert_team`, `list_expert_teams`) are unconditionally on the **Hard-Denylist**—Agency provides *domain expertise*, while Mission owns *execution, worktrees, validation, and concurrency*.

### 4.6 Scoped Skills Injection (`skills` — Optional)
- **Service**: `ctx.get('skills')` (`await skills.list({ cwd, signal, scope: agent })`, `await skills.get(name, { cwd, signal, scope: agent })` → `SkillDefinition | undefined`). Pass `scope: agent` (not `agent.ctx`), and filter `s.invocation?.modelInvocable !== false` when listing.
- Instead of exposing the ~22 KB global `<available_skills>` list via the `skill` tool, `capabilities.js` loads only plan-approved / task-approved skill contents (capped at `DEFAULT_MAX_SKILL_CHARS = 6,000` per skill and `DEFAULT_MAX_TOTAL_SKILL_CHARS = 16,000` total, `interpolate: false`, registered as `mission:approved-skills` at `order: 9840`) and injects them directly into the scoped agent's system prompt.

### 4.7 WebUI Integration Invariants
- **`.P3OORG_tabBody` scrollport rule (`sidebarRight`)**: DSH's right sidebar tab body (`.P3OORG_tabBody`) hosts plugin tab roots inside a flex column. Every Mission tab root MUST establish a bounded flex shell (`boardShell`: `display: flex; flex-direction: column; flex: 1 1 auto; height: 100%; min-height: 0; overflow: hidden`) with dedicated inner scrollports (`boardScroll`, `drawerScroll`: `flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain`). Never rely on the outer `.P3OORG_tabBody` to scroll, or sticky headers, responsive drawers (`@container (min-width: 720px)`), and bottom content will clip or double-scroll.
- **`subagentchat` URI contract**: Worker and Validator chat deep-links use `dsh-resource://subagentchat/session/<childId>` opened via `actions.openResource(address, { kind: 'subagentchat', preferNewPane: true })` (falling back to `sidebarRight.openResource(...)`). Valid chat modes are `'one-shot' | 'continuable' | 'unknown'`.
- **`@deepseek-ai/dsh-client-ui-primitives` platform-module rule**: `dsh-client-ui-primitives` is a DSH WebUI platform module (providing `MarkdownText`), **NOT** a Cordis plugin service. Load it strictly via lazy `try { require('@deepseek-ai/dsh-client-ui-primitives') } catch { null }` inside `client-src/00-runtime-and-i18n.js` and **NEVER** add it to `package.json` `dsh.client.inject` (doing so prevents the client plugin from mounting).

---

## 5. Storage & Data Flow Architecture

Mission Pilot strictly separates **durable state**, **ephemeral live telemetry**, and **human-readable repository exports**.

```mermaid
flowchart LR
  subgraph Durable["Tier 1: Durable State (Low-Frequency, Atomic)"]
    Snap["$DSH_HOME/storages/mission-pilot/\nsessions/<key>.json (Schema v4, 0o600)"]
    Dir["$DSH_HOME/storages/mission-pilot/\nsessions/<key>/mission/\nplan.md · plan-vN.md · tasks.json\nvalidation-contract.md · knowledge.md · reports/*"]
    Idx["missions-index.json\n(bounded 100 receipts)"]
    ProjEv["session.v4.jsonl\nplugin:mission-pilot/state\n(published on phase/task/grant transitions ONLY)"]
  end

  subgraph Ephemeral["Tier 2: Ephemeral Telemetry (High-Frequency, RAM-Only)"]
    Ring["Controller in-memory Map\nactiveJobs[].currentTool · toolCallsCount\nrecentGuardDenials[]"]
    LiveRoute["POST /api/mission-pilot/live-activity\n(cache-control: no-store, knownSessions gate)"]
  end

  subgraph MirrorLayer["Tier 3: One-Way Repo Mirror (Human/IDE Visibility)"]
    DotMission["<repo>/.mission/<missionId>/*\n+ <repo>/.mission/LATEST.md\n(ignored via <git-common-dir>/info/exclude)"]
  end

  Controller["controller.js"] --> Snap & Dir & Idx & ProjEv
  Controller -- "sync in checkToolGuard\n+ tools/result" --> Ring --> LiveRoute
  Dir -- "one-way best-effort copy\n(on-approve / on-seal only)" --> DotMission
```

### 5.1 Durable Projection vs. Ephemeral Live Telemetry
- **Tier 1 (Durable Projection)**: Published via `plugin:mission-pilot/state` (`key: 'mission'`, `stateVersion: 1`, persisted plan schema `SCHEMA_VERSION = 4` with backward-compatible v3→v4 migration and all 0.4.2 fields optional/nullable). Written ONLY on meaningful state transitions (plan proposed/approved, dispatch, task settled, integration, validation verdict, capability grant, pause/resume, seal).
- **Tier 2 (Ephemeral Live Telemetry)**: High-frequency tool activity (`currentTool`, `toolCallsCount`, `recentGuardDenials[]`) is recorded synchronously inside `checkToolGuard` and `ctx.on('tools/result', ...)` into an in-memory map and polled by the WebUI via `POST /api/mission-pilot/live-activity` **only while jobs are actively running**. It adds **zero** records to `session.v4.jsonl` and **zero** async waterfall hooks on `tools/pre-execute`.

### 5.2 `$DSH_HOME` Source of Truth vs. `<repo>/.mission/` One-Way Mirror
- **`$DSH_HOME/storages/mission-pilot/` is the sole Source of Truth** for state, approvals, validation budgets, lockfiles, worktrees, and artifact serving (`POST /api/mission-pilot/artifact` reads ONLY from `$DSH_HOME`, never from `<repo>/.mission/`).
- **`<repo>/.mission/` is a strict one-way, best-effort, non-blocking mirror** (see [ADR-0003](adr/0003-repo-mission-mirror.md)):
  - Never written during `planning` (unapproved drafts never pollute the repo).
  - Controlled by `repoMirrorMode` (`on-approve` default | `on-seal` | `off`) and bounded by `repoMirrorMaxKeep` (default `10`, clamped `1..50`).
  - Hidden from `git status` via `<git-common-dir>/info/exclude` (never mutates tracked `.gitignore`), listed in `DISPOSABLE_IGNORED_DIRS`, and write-protected against Workers/Validators by `guard.js`.
  - If `<repo>` is read-only or unavailable, mirror errors are logged and surfaced in `mission.repoMirror.error` without ever blocking execution, validation, or seal.

---

## 6. Clean Extraction Boundary for Future Option B (`dsh-capability-curator`)

`0.4.2` ships capability isolation and curation inside Mission Pilot (**Option A**), while preserving a clean architectural boundary for future extraction into a standalone DSH plugin (`dsh-capability-curator`, **Option B**) that could serve non-Mission chat sessions as well:

```mermaid
flowchart LR
  subgraph FuturePlugin["Future Option B: dsh-capability-curator"]
    CapsMod["capabilities.js\n• buildRepoFingerprint\n• discoverCapabilitiesCatalog\n• Hard-Denylist & Sensitive Groups\n• applyAgentIsolation"]
    CurMod["curator.js\n• catalog search/ranking\n• capability_curator prompt & schema"]
  end

  subgraph MissionCore["dsh-mission-pilot Core"]
    Ctrl["controller.js / worker-runner.js / validation.js"]
    Tools["tools.js (mission_* schemas)"]
    Guard["guard.js (Mission security invariants)"]
  end

  MissionCore -- "consumes pure APIs or optional\nctx.get('capabilityCurator')" --> FuturePlugin
```

**Seam invariants (MUST be preserved by all future PRs):**
1. Neither `capabilities.js` nor `curator.js` may import `controller.js`, `plan-review.js`, `worktree.js`, `integration.js`, `repo-mirror.js`, or `projection.js`.
2. All Mission-specific state mutations (recording `plan.capabilities`, appending `plan.capabilityGrants[]`, triggering `userQuestions.ask()` on Sensitive Groups, publishing projections) stay in `controller.js` / `plan-review.js`; `capabilities.js` and `curator.js` return pure descriptors/recommendations and composable `disposer()` functions.
3. Extraction to Option B will only require moving `capabilities.js` + `curator.js` into `@local/dsh-capability-curator`, registering a `capabilityCurator` Cordis service, and making Mission Pilot delegate to `ctx.get('capabilityCurator')` with its built-in fallback.
