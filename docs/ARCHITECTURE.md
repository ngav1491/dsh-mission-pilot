# Mission Pilot Architecture (`0.6.0`)

Canonical architecture reference for `@local/dsh-mission-pilot`. Read this document together with [WORKFLOWS.md](WORKFLOWS.md), [FEATURE-REGISTRY.md](FEATURE-REGISTRY.md), [GLOSSARY.md](../GLOSSARY.md), and [docs/adr/](adr/) **before** proposing or implementing any change.

---

## 1. High-Level System Overview

Mission Pilot runs as a Cordis bundle on the DeepSeek Harness (DSH) Host (`node`) with a generated browser WebUI client (`client.js` built from `client-src/`).

```mermaid
flowchart TB
  subgraph WebUI["DSH WebUI (Browser — client.js ← client-src/00..80)"]
    Settings["MissionForm (plugins.row.config)"]
    Dock["MissionDock (conversation.input.dock · stalled/blocked/clarify)"]
    Header["MissionHeaderAction + MissionSessionBadge"]
    Board["MissionBoardTab (Board / Plan / Models / ActiveAgents+Rescue / Drawer)"]
    ArtifactTab["MissionArtifactTab (dsh-resource://mission-pilot/...)"]
    SubagentChat["Native Subagent Chat Tab (dsh-resource://subagentchat/...)"]
  end

  subgraph Transport["Host ↔ WebUI Boundary"]
    Proj["Durable Session Projection\nkey='mission' · plugin:mission-pilot/state\n(schema v4, low-frequency state)"]
    LiveAPI["Ephemeral Live Telemetry\nPOST /api/mission-pilot/live-activity\n(RAM ring buffer + Stall Watchdog, zero JSONL bloat)"]
    ArtAPI["Read-Only Artifact Route\nPOST /api/mission-pilot/artifact\n(allowlisted, symlink-free)"]
    PolicyAPI["Route Policy Probe\nPOST /api/mission-pilot/route-policy"]
    WsAPI["Workspace Config & Doctor\nPOST /api/mission-pilot/workspace-config\n(per-project overrides + diagnostics)"]
    PlanCard["Native PlanReviewPanel\n(userQuestions intent='plan-review')"]
  end

  subgraph Host["DSH Host Plugin (@local/dsh-mission-pilot — Node)"]
    Index["index.js\nCordis entry · 4 routes · projection"]
    Controller["controller.js (factory/wiring)\n+ session-lifecycle · planning-orchestrator · watchdog\nplan-review · worker-runner · validation · commands"]
    Commands["commands.js\n/mission parser & handlers (doctor, targeted rescue)"]
    PlanReview["plan-review.js\nProposal · Quality Gate · Plan Critic · Warm Retry · Card"]
    Tools["tools.js\n13 tools (12 Lead + Worker escalate) · phase-split POLICY"]
    Guard["guard.js\nMonotonic tools.guard · review lock · escalation checks"]
    Platform["platform.js\nCross-platform Win/POSIX · Doctor · FS inspect"]
    WsConfig["workspace-config.js\nPer-project Workspace → Global profiles"]
    Caps["capabilities.js\nCatalog · Fingerprint · planning_critic · worker_escalate"]
    Curator["curator.js\nCatalog search · research (Option B seam)"]
    Critic["plan-critic.js\nAdversarial Plan Critic (Mission-side)"]
    WorkerRunner["worker-runner.js\nWorker Pool · Warm Retry · early blocked · expand_scopes"]
    Validation["validation.js\nAdversarial Scrutiny → User Testing · non-Git adaptation"]
    Integration["integration.js\nHost serial merge · junctions · write_scopes"]
    Worktree["worktree.js\nLinked Git worktrees · gitState · bootstrap"]
    Contract["contract.js\nMilestones · OBJ-AUTO-01 · isTaskResolved · budgets"]
    Projection["projection.js\nWire view · Goal UI sync · Agent Teams sync"]
    Artifacts["artifacts.js\nDurable Mission dir (plan, research, excerpts, reports/)"]
    Mirror["repo-mirror.js\nOne-way <repo>/.mission/ mirror · .git/info/exclude"]
    State["state.js · history.js · models.js · pool.js · dispatch.js · host-adapter.js · activation-budget.js · ports.js · schema.js · util.js"]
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
    DshHome["SOURCE OF TRUTH\n$DSH_HOME/storages/mission-pilot/\n• sessions/<key>.json (v4)\n• sessions/<key>/mission/*\n• worktrees/<mission>/*\n• missions-index.json (100)\n• workspace-profiles.json (2-tier overrides)"]
    RepoMirror["ONE-WAY READ-ONLY MIRROR\n<repo>/.mission/<missionId>/*\n+ LATEST.md\n(ignored via .git/info/exclude)"]
  end

  Settings <--> PolicyAPI
  Dock & Header & Board <--> Proj
  Board --> LiveAPI
  Board <--> WsAPI
  Board --> ArtifactTab
  Board --> SubagentChat
  ArtifactTab --> ArtAPI
  PlanReview <--> PlanCard

  Index --> Controller & Tools & Projection & Artifacts & WsConfig & Platform
  Controller --> Commands & PlanReview & WorkerRunner & Validation & Integration & Worktree & Contract & Caps & Curator & Mirror & Platform & WsConfig & State
  Tools --> Guard & Caps & Curator & Platform & Controller
  Guard & Worktree & Integration & Caps --> Platform
  Caps --> DshTools & DshPrompt & DshAgency & DshSkills
  Curator --> Caps & DshSub
  WorkerRunner & Validation --> Caps & Guard & Worktree & DshSub
  Controller & Artifacts & WsConfig --> DshHome
  Artifacts --> Mirror --> RepoMirror
  Host <--> DshGoalTeams
```

---

## 2. Server Module Responsibility Matrix

Every production `.js` file at the repository root is registered in `package.json` `exports` and `files`. Each module owns a single bounded responsibility—never duplicate logic across modules.

| Module | Single Responsibility | Pure / Side-Effecting | Key Consumers |
|---|---|---|---|
| `index.js` | Cordis plugin entry (`apply`, `inject`, `Config`, `missionProjectionDefinition`, re-exports), registers `/mission` command, session projection, and 4 HTTP routes (`/artifact`, `/live-activity`, `/route-policy`, `/workspace-config`). | Side-effecting (wiring) | DSH Host loader |
| `controller.js` | Per-session Mission controller wiring & cross-cutting glue: 2-tier Workspace → Global `safeConfigSnapshot(agentOrCwd)` / `effectiveConfigFor(agentOrCwd)`, async `resolveSessionWorkspaceRoot` (Host-derived), profile-aware `resolveDshPackageDepRoots` forwarding `readonlyDepRoots` to `fsInspect`, frozen narrow port builders (`build*Port`, ADR-0011), `svc.runPlanCritic` wiring & fail-closed `planning_critic` `onAgentCreated` + `mission:wrapup-notice` `required: true` context + `criticReadCalls` 12/18 budget tracking, Worker escalation RAM map (`pendingChildEscalations`, `isMissionWorkerChild`, `recordChildEscalation`, `consumeChildEscalation`, `worker_readonly` `extraAllowedTools`, `job.lockReleasePromise`, `isTaskResolved`, ADR-0006), Worker-only hard deadlines (`validator` zero-`steer()` timeout), `claimTerminalSettlement`, conditional `shouldAdmitFsInspect(agent)`, non-Git-safe `gitInspect`, integration orchestration, seal & cleanup. (Lifecycle/persistence owned by `session-lifecycle.js`, planning coordination by `planning-orchestrator.js`, watchdog/telemetry by `watchdog.js`). | Side-effecting (orchestrator) | `index.js`, `tools.js`, `commands.js` |
| `session-lifecycle.js` *(0.6.0 Phase 3 · ADR-0011)* | **Per-session state ownership & lifecycle**: session-keyed maps (`plans`, `leadIsolationDisposers`, `missionChildren`, `pendingChildIsolations`, generations), the single mission store, durable `persist()`/`getPlan()` + HMR isolation rehydration, `applyLeadIsolation`, resumed-child recovery/tracking, `withPlanLock`, wake coalescing, projection publish, bounded `dispose()` (children stopped before isolation lifts). | Side-effecting (wiring) | `controller.js`, `worker-runner.js`, `validation.js`, `commands.js` (via narrow ports) |
| `planning-orchestrator.js` *(0.6.0 Phase 3 · ADR-0011)* | **Planning-phase coordination**: Leader Interviewer observer (`pendingAskInFlight`, timed-mode, `[user_clarifications]` → `research.md`), planning-stats accounting, stalled-turn detection, Post-Card Advisory Critic registry (`trackAdvisoryCritic`/`cancelInFlightCritic`). Durable transitions stay in `plan-review.js` `setPlanningState` (ADR-0010). | Side-effecting | `controller.js`, `plan-review.js`, `commands.js` |
| `watchdog.js` *(0.6.0 Phase 3 · ADR-0011)* | **Zero-LLM RAM Stall Watchdog & resilience telemetry**: tick/Stage-1/Stage-2, `attachChildResilienceHooks`, opt-in stall abort, wrap-up notices, `getLiveActivity` for `/api/mission-pilot/live-activity`. Zero-steer via `host-adapter.js` only (worker-only Stage-1; ZERO planning-child intervention). | Side-effecting (RAM telemetry) | `controller.js`, `index.js` (live-activity route) |
| `ports.js` *(0.6.0 Phase 3 · ADR-0011)* | **Narrow port key manifests** for `curator`/`plan-critic`/`planning-orchestrator`/`watchdog` (main consumers export their own `*_PORT_KEYS`); frozen per-consumer ports built by `build*Port` in `controller.js` replace the shared `svc` god-object. | Pure constants | `controller.js`, `test/phase3-decomposition.test.js` |
| `platform.js` *(0.4.3 / 0.5.2)* | **Cross-platform OS foundation, Environment Doctor & pure-Node FS inspect** *(strictly `node:*`-only leaf module for `scripts/doctor.mjs` & Rule R11)*: parameterized by `platform = process.platform` (`stripWinExtendedPrefix`, `normalizePathCrossPlatform`, `samePathCrossPlatform`, `isPathInsideCrossPlatform`, `resolveGitBinary`, `gitPlatformArgs`, `execFilePlatformOptions`, `atomicWriteSyncSafe`, `renameAsyncSafe`), preset-scope-aware `collectLiveToolNames` & 60s-cached `runEnvironmentDoctor(ctx, { cwd, platform, force, agent, resolvePresetScope })` (also exposed via `scripts/doctor.mjs` / `npm run doctor`), and zero-shell `executeFsInspect` (`list`, `glob`, `grep`, `read`, `readonlyDepRoots` DSH install support with sensitive-segment blocking, optional `rg --no-config` acceleration, 32 KB cap). | Pure helpers + OS/fs probes | `guard.js`, `capabilities.js`, `worktree.js`, `integration.js`, `artifacts.js`, `state.js`, `repo-mirror.js`, `workspace-config.js`, `controller.js`, `tools.js`, `commands.js`, `index.js` |
| `workspace-config.js` *(0.4.3 / 0.4.5 / 0.5.1)* | **Per-project Workspace Model & Settings profile store**: persists sparse per-workspace overrides atomically under `$DSH_HOME/storages/mission-pilot/workspace-profiles.json` (`createWorkspaceConfigStore`, keyed by `normalizePathCrossPlatform(canonicalWorkspaceRoot)`), validates `ALLOWED_WORKSPACE_OVERRIDE_KEYS` (**23** keys incl. `planningDepth`, `planCritic`, `planCriticMode`, `maxPlanCriticRounds`, `planningMcpGroups`; excludes all **27** global-only Advanced keys) via `models.js`, and exports `mergeWorkspaceConfig(globalConfig, overrides)` for 2-tier inheritance (ADR-0004). | Pure merge + atomic `$DSH_HOME` fs | `controller.js`, `index.js` |
| `guard.js` | **Runtime security & containment boundary** (monotonic `tools.guard` hooks): cross-platform `isPathInsideCrossPlatform` containment, PowerShell (`pwsh`) + POSIX (`bash`) `inspectUserTestingShellCommand`, `checkReadonlyTool` (admits `todo_write` across readonly/planning without consuming `PLAN_CRITIC_READ_BUDGET_TOOLS`, ADR-0012; blocks `READONLY_DENIED_TOOLS`: `subagent_fork`, `workflow`, `plugin_manager`, `exit_plan_mode`), `checkPlanCriticReadBudget` (`MISSION_CRITIC_READ_BUDGET_EXCEEDED` at 18 reads while permitting `structured_output` & `todo_write`), `checkUserTestingTool`, `checkPlanningTool` (enforcing `MISSION_PLANNING_RESEARCH_IN_FLIGHT`, `MISSION_PLANNING_CRITIC_LOCKED`, and `MISSION_PLANNING_REVIEW_LOCKED` sequence locks + admitting `mission_critic_plan`, ADR-0005/0008/0013), `checkGoalTool`, `checkMissionLeadTool` (`MISSION_LEAD_TOOL_DENIED` blocking `mission_worker_escalate` on Lead), `checkEscalationCapabilities` (Hard-Denylist screening for escalation requests; keeps `mission_worker_escalate` outside shared `READONLY_ALLOWED_TOOLS` so only `worker_readonly` admits it via `extraAllowedTools`, ADR-0006), `checkRuntimeProtectedTool`, `assertReportPathContained`, `mission_fs_inspect` path containment & DSH read paths (`artifactsDir`, `store.reportsDir`, `spillRoot`, `readonlyDepRoots`), `.mission/` write protection. | Pure / sync fs `lstat`/`realpath` | `tools.js`, `controller.js`, `worker-runner.js`, `validation.js` |
| `capabilities.js` | **Visibility, curation & provisioning layer (0.4.2 / 0.4.3 / 0.4.5 / 0.5.0 / 0.5.2 / 0.6.0)**: Preset-scope tool discovery (`collectGlobalToolDefinitions` unioning unscoped + `resolveAgentPresetScope(agent)` + agent scope; `expandToolAllowlist` unioning static core groups + discovered tools, ADR-0008), `buildRepoFingerprint`, `discoverCapabilitiesCatalog`, `MISSION_LEAD_PLANNING_TOOLS` (`lead_planning` isolation incl. `mission_critic_plan`), universal `todo_write` admission (`classifyToolGroup = 'todo'`, `isWriteOrMutatingTool = false`, admitted in `buildRoleAllowlist` for Lead and all Mission subagents, ADR-0012), strictly read-only `'planning_critic'` role (`buildRoleAllowlist`, excluding `mission_inspect_artifact`/`ask_user_question`/Hard-Denylist, conditional `mission_git_inspect`/`mission_fs_inspect`, ADR-0005), `mission_worker_escalate` admitted strictly to `worker_readonly` & `worker_worktree` (ADR-0006), Hard-Denylist (incl. DSH `0.2.2-rc.5` `subagent_fork`, `workflow`, `interrupt_agent`, `plugin_manager`), Sensitive Groups, `tools.restrict` intersection + `system-prompt/assemble` filter + scoped skill & Agency persona injection. | Host-service adapter + pure helpers | `controller.js`, `curator.js`, `worker-runner.js`, `validation.js`, `plan-review.js` |
| `curator.js` | **Self-contained planning curation engine (0.4.2 / 0.4.5 / 0.5.0 / 0.5.1 / 0.5.2 / 0.6.0 Phase 2 + ADR-0013, Option B seam)**: `mission_catalog_search`; asynchronous `mission_planning_research` orchestration (`plan.jobs` + `trackMissionChild` + `planningState='researching'` + individual `reports/research-*.md` + `recordRecentJob` + `enqueueLeadWake`, plus `opts.sync` unit fallback, `PLANNING_RESEARCH_TIMEOUT_MS = 300_000` configurable via `planningResearchTimeoutMs`, `maxResearchAgents`, `maxResearchSummaryChars = 6_000`, zero `steer()`, ONE unified total deadline, ADR-0010/0013). Imports zero orchestration modules and never `plan-critic.js`/`host-adapter.js` (narrow `CURATOR_PORT_KEYS`, ADR-0009/0010/0013). | Host-service adapter (`subagents`) | `controller.js`, `tools.js` |
| `plan-critic.js` *(v0.6.0 Phase 2 · ADR-0010/0013)* | **Adversarial Plan Critic engine (Mission-side, outside the Option-B seam)**: `PLAN_CRITIC_OUTPUT_SCHEMA`, `PLAN_CRITIC_TIMEOUT_MS = 240_000` (via `planCriticTimeoutMs`), explicit **12/18 Inspection Budget**, passive `mission:wrapup-notice` hint (enforcement = read-budget guard + unified deadline), zero `steer()`, `buildPlanCriticPrompt`, `parsePlanCriticOutput`, `runPlanCritic(..., opts.sharedJob)` (reusing caller `plan.jobs` job across retries/failover, `route failover`, `svc.dispatch` + `subagents.startActivation` fallback, ONE unified total deadline, `disposeChildBounded` from `host-adapter.js`, fail-open `ERROR`, ADR-0005/0008/0010/0013). Wired via `controller.js` `svc.runPlanCritic` + advisory/async tracker/`cancelInFlightCritic`. | Host-service adapter (`subagents`) | `controller.js`, `plan-review.js`, `commands.js`, `tools.js` (via `index.js` re-exports) |
| `repo-mirror.js` | **One-way `<repo>/.mission/` mirror (0.4.2)**: best-effort non-blocking mirroring via `atomicWriteSyncSafe`, `resolveGitBinary`, `gitPlatformArgs`, and `execFilePlatformOptions`; idempotent `<git-common-dir>/info/exclude` registration; oldest-dir pruning (`repoMirrorMaxKeep`). | Side-effecting (best-effort fs) | `controller.js`, `artifacts.js` |
| `tools.js` | Defines all **14** model-facing Mission tools via `defineTool` (13 Lead tools incl. `mission_critic_plan`, `mission_propose_plan` [`use_verified_draft`], conditional `mission_fs_inspect`, `research_report`/`critic_report` on `mission_inspect_artifact`, `expand_write_scopes` & `inherit_retry_context` on `mission_dispatch`, plus Worker-only `mission_worker_escalate` gated by `when: !isMissionLead && isMissionWorkerChild` calling `exec.concludeTurn()`, ADR-0005/0006/0013), exports phase-split `MISSION_PLANNING_POLICY` (async research → interview → `mission_critic_plan` → `mission_propose_plan({ use_verified_draft: true })`, 6-Dimension Charter, 5-part `worktree` `task.description`) & `MISSION_EXECUTION_POLICY`, registers `mission:policy` (`order: 9800`) and `mission:state` (`order: 650`, `required: true`), and attaches monotonic `tools.guard` delegates. | Host-service adapter (`tools`, `systemPrompt`) | `index.js` |
| `worker-runner.js` | Worker Pool tier assignment (Workspace → Global merged config), route failover, isolated Git worktree provisioning, integration-HEAD lineage, pre-allocated `childId` isolation hook wiring (`isGitReady`), **Artifact-Hydrated Warm Fresh Spawn** (fresh `childId` + `delivery: 'caller'` on reused worktrees, `≤ 8 KB` bounded context, `reusedWorktree` on `runHistory`, zero validation budget cost), `expand_write_scopes` (`needs_scope` blocked task, `findOverlaps` sibling guard, Mức A user confirmation via `confirmApprovedScopeExpansion` port key in `WORKER_RUNNER_PORT_KEYS` outside `withPlanLock` when exceeding `approvedWriteScopes`, staged commit with atomic rollback incl. `approvedWriteScopes` on spawn/persist failure, ADR-0012), race-safe early `'blocked'` escalation settlement (`consumeChildEscalation` before `okRun`/`checkTaskScopeDiff`/`noChanges`, preserving commits/dirty files, awaiting `lockReleasePromise` before immediate Lead wake), `isTaskResolved` `blocked_by` checks (ADR-0006), deadlines, and single-shot result settlement. | Side-effecting | `controller.js` |
| `validation.js` | Validator mode (`dual` / `single`), Scrutiny → User Testing sequential chain (`validatingStarting` lock held across handoff), **Adversarial Verifier** falsification checklists (Scrutiny Diff Integrity / non-Git Direct File Inspection without `mission_git_inspect`; User Testing negative/boundary probe; `[INDEPENDENCE WARNING — STRICT FALSIFICATION]` + `sameModelAsWorker` requiring `>= 2` `adversarial_checks`), additive `adversarial_checks[]` in `VALIDATOR_OUTPUT_SCHEMA` (backward-compatible parser), fail-closed empty/tautological assertion evidence downgrade to `'RETRY'`, `isTaskResolved` milestone/cumulative gates (ADR-0006), `job.onTimeout(override)` for accurate Stall Watchdog / Rescue `lastValidation` attribution (ADR-0007), User Testing post-run `git status --porcelain` check & restore, ADR-0001 budget booking. | Side-effecting | `controller.js` |
| `integration.js` | Host-side serial merge into `mission/<slug>/integration` linked worktree (`--ff-only` / `--no-ff`, `-c core.longpaths=true`, `windowsHide`, command-scoped `-c user.*` fallback, conflict abort), plan-time & post-worker **net-diff** `write_scopes` checks, `ensureIntegrationNodeModules` (`'junction'` on `win32`, `'dir'` on POSIX, cleaned via `samePathCrossPlatform` + `stripWinExtendedPrefix`), `inspectUserTestingMutations`. | Side-effecting (`execFile(gitBin)`) | `controller.js`, `validation.js`, `worktree.js` |
| `worktree.js` | Git ≥ 2.36 version check (`resolveGitBinary`, `gitPlatformArgs`, `execFilePlatformOptions`), `inspectGitRepo` explicit `gitState` (`ready\|unborn_head\|no_git\|bare\|no_git_binary`), safe `bootstrapGitBaseline` (`git init` + `--allow-empty` commit, never `git add -A`), linked worktree create/reset/inspect/cleanup, PID-aware lockfiles, `DISPOSABLE_IGNORED_DIRS` vs `unknownIgnored`, canonical path containment. | Side-effecting (`execFile(gitBin)`) | `worker-runner.js`, `integration.js`, `plan-review.js`, `commands.js`, `controller.js`, `platform.js` |
| `contract.js` | Pure domain model for milestones, validation contract assertions (incl. `SYNTHESIZED_BASELINE_ASSERTION_ID = 'OBJ-AUTO-01'` / `synthesizeBaselineAssertion` for `!deepPlanning && worktreeTasks >= 1 && assertions == 0`, ADR-0007), canonical `planHash` (SHA-256), milestone DAG validation, `CLARIFICATION_STATUSES` / `normalizePlanClarifications`, calibrated Plan Quality Gate (`evaluatePlanQuality` incl. 1-time `interviewNudge` and excluding `synthesized: true` from declared-assertion checks, ADR-0005/0007), `isTautologicalAssertionEvidence` (ADR-0007), exported `findOverlaps`, `isScopeCoveredByApproved`/`findScopesOutsideApproved`/`collectApprovedWriteScopes` (ADR-0012 Mức A), cycle-safe `isTaskResolved`, `appendFixTasks` (`supersedesSet` exclusion before overlap check, 32-task cap, ADR-0006), cumulative final acceptance, and ADR-0001 per-bucket validation budgets. | **100% pure** | `plan-review.js`, `projection.js`, `validation.js`, `artifacts.js`, `controller.js`, `worker-runner.js` |
| `plan-review.js` | Split pre-card validation/Critic dispatch (`criticPlan`) & Review Card approval (`proposePlan` + `use_verified_draft` hydration, ADR-0013): shared `validateProposalCandidate`, async `launchCriticJob` (`plan.jobs` + `recentJobs` + `reports/critic-*.md` + `enqueueLeadWake`), `deep`-only **Adversarial Plan Critic** (`computeCriticInputHash` cache, `planCriticMode` [`blocking` default, fail-closed `critic_error` without card on ERROR/timeout, red warning banner on loop cap; `advisory` post-card async via `launchCriticJob`, `on_demand`, `off`]), durable `pendingReview` & `setPlanningState` (`drafting\|researching\|validating\|critiquing\|card_open\|resumable\|stalled`), separated `inFlightCritic`, 1-click confirmed Git Baseline Bootstrap, `formatWarmRetryContext`, plan-review markdown rendering, `approvedWriteScopes` baseline freeze & durable approval binding, Teams sync, Goal re-approval revocation. | Side-effecting | `controller.js` |
| `artifacts.js` | Durable Mission directory under `$DSH_HOME/storages/mission-pilot/sessions/<key>/mission/` (`0o700` dir, `atomicWriteSyncSafe` `0o600` files): `plan.md`, `plan-v<N>.md`, `validation-contract.md`, `tasks.json`, `knowledge.md` (64 KB FIFO cap), `research.md` (`MAX_RESEARCH_BYTES = 192 KB` FIFO cap storing planning research, `[user_clarifications]`, and `[plan_critic]` strictly under `$DSH_HOME`, never mirrored in `planning`, ADR-0005), `reports/*` (`worker-*`, `validator-*`, `candidate-*`, plus ADR-0013 `writeResearchReport` -> `research-r<run>-<role>-<id>.md` & `writeCriticReport` -> `critic-r<R>-<id>.md`); allowlisted `resolveArtifactPath` / `readArtifact` (256 KB cap). | Side-effecting (fs) | `controller.js`, `index.js`, `validation.js`, `worker-runner.js`, `plan-review.js`, `curator.js`, `commands.js` |
| `projection.js` | Builds the WebUI wire view (`buildMissionWireView`) for `plugin:mission-pilot/state` (incl. `runningResearch`, `runningCritics`, `researchRole`, `criticBypassedByLoopCap`, `planningState`, `pendingReview`, `blockedTasksCount`, etc.), manages native Goal UI synchronization (`createGoalSync`, `syncGoalDisarm`) and Agent Teams Shared Tasks synchronization (`createTeamSync`). | Pure projection + Host sync | `index.js`, `controller.js`, `plan-review.js` |
| `state.js` | Per-session durable JSON store (`SCHEMA_VERSION = 4`), v3 → v4 migration, `VALID_TASK_STATUSES` (`pending`, `in_progress`, `blocked`, `completed`, `failed`), additive `0.5.0`/`0.6.0` persistence/hydration (`deepPlanning`, `clarifications`, `planningStats`, `approvedWriteScopes`, `task.blockInfo`, `task.scopeExpansions`, `runHistory[].reusedWorktree`, `validationContract[].synthesized`, `lastValidation.adversarialChecks`/`sameModelAsWorker`), `atomicWriteSyncSafe` + PID lockfile fallback, immutable candidate report snapshots, TTL GC, `kept-worktrees.json` tracking. | Side-effecting (fs) | `controller.js`, `commands.js`, `history.js`, `artifacts.js` |
| `commands.js` | `/mission` command parser and subcommand handlers (`plan [--deep]`, `--deep` / `planningDepth: 'deep'`, `critic [cancel]`, `status`, `models`, `doctor`, `board`, `history`, `pause`, `resume [<id>]`, `worktrees`, targeted `rescue [taskId|runId]` matching `runId`/`taskId`/`childId` with accurate `onTimeout` override while preserving no-arg rescue-all [ADR-0007], `gc [--prune-kept]`, `clear [--force]` / `cancel [--force]`, retired `start`/`confirm` rejections). | Side-effecting | `controller.js` |
| `dispatch.js` | Low-level child activation name validation (`VALID_NAME`), directory/worktree validation, live route preflight, and `subagents.startActivation` retry wrapper (`MAX_DISPATCH_PROMPT_CHARS = 64_000`). | Side-effecting | `worker-runner.js`, `validation.js`, `curator.js` |
| `models.js` | Schemastery `Config` schema (all **50** settings: **23** per-project + **27** global-only Advanced incl. Group A timeouts/`activationWaitTimeoutMs`/Watchdog/`transientMaxRetries`, Group B scale/quality/prompt/goal caps, and `planCriticMode`/`maxPlanCriticRounds`, ADR-0005/0007/0010/0012), `computePlanningBudgetMs`, `inspectConfig`, `normalizeConfig`, live `llm.resolveCallConfig` preflight, session `subagent/model-selection-policy` reading & remediation hints, validator self-review collision warnings. | Pure + Host LLM/policy query | `index.js`, `controller.js`, `workspace-config.js`, `commands.js`, `plan-review.js`, `dispatch.js` |
| `pool.js` | Dependency-free Worker Pool scheduler (`weighted` Largest Remainder + priority tie-break, `priority` quota fill, `weight: 0` pause, `degraded` failover). Mirrors cleanly in `client-src/`. | **100% pure** | `models.js`, `worker-runner.js`, `util.js` |
| `history.js` | Bounded (100 entries) atomic `missions-index.json` receipt store for `/mission history` and `/mission resume <missionId>`. | Side-effecting (fs) | `controller.js`, `commands.js` |
| `host-adapter.js` *(0.6.0 Phase 1 · ADR-0009)* | **Single-owner DSH host seam** (`node:*`-only leaf): activation pool budgeter + `ACTIVATION_LIMIT_REACHED` backpressure (ceiling `<= 8`, default `6`), safe `rootOf()`/`isLiveRoot` + `wrapForeignSafeGuard`, centralized zero-`steer()` invariant (`canSteerChild`/`assertCanSteerChild`/`safeSteerChild`), host-anchored module loading (`resolveHostInstallModule`/`importHostAnchoredModule`/`loadSchemastery`/`resolveDshInstallRoots`) + `probeHostModuleIdentity()` dual-copy self-probe, unified volatile unwrap (`unwrapVolatileValue`/`readHostConfigSnapshot`), HMR-safe `registerCommandSafe`/`registerToolsSafe`/`registerPromptEntrySafe` + `disposeChildBounded`, `subscribeToolsChange`, and host-anchored projection publishing (`publishHostProjectionRecord`). `capabilities.js`/`curator.js` never import it (Option-B seam). | Host-contract adapter (leaf) | `controller.js`, `dispatch.js`, `index.js`, `tools.js`, `plan-critic.js`, `models.js`, `schema.js` (shim), `activation-budget.js` (shim) |
| `activation-budget.js` *(0.6.0 Phase 1 · ADR-0009)* | Thin compatibility shim re-exporting `host-adapter.js` activation budgeter helpers (`createActivationBudget`, `withActivationBudget`, `isActivationLimitError`). | Pure shim / re-export | `controller.js`, `dispatch.js`, tests |
| `schema.js` | Backwards-compatible shim (ADR-0009): loaded `schemastery`/`z` singleton, `schemaAnchor`, `resolveAgentPresetScope(agent)` (`scopeParentOf(scopeOf(agent.ctx))`), and re-exports of every `host-adapter.js` locator (`resolveDshInstallRoots` uniting `schemaAnchor` profile dir with the real installed `@deepseek-ai/dsh` package roots for `DSH_PACKAGE_DEP_ROOTS`, ADR-0008) without installing anything. | Host module resolver (shim) | `capabilities.js`, `controller.js`, `models.js`, `tools.js`, `state.js`, `util.js` |
| `util.js` | Shared pure helpers: `token`, `clipText`, `printable`, `formatDuration`, `phaseLabel`, `kickoffMessageText` (code-first grounding before structured interviewing, ADR-0005), `createMissionMessage`, pool label formatting. | **100% pure** | All server modules |

---

## 3. Client Bundle Architecture (`client-src/` → `client.js`)

`client.js` is **generated** by `scripts/build-client.mjs` (concatenating `client-src/*.js` in lexicographic order inside `window.__ModuleLoader__.load({ id: '@local/dsh-mission-pilot', factory(require) { … } })`, zero bundler, zero dependencies, byte-stable). Always edit `client-src/` and run `npm run build:client && npm run check:client`; `test/client-build.test.js` fails on drift.

| Fragment | Responsibility |
|---|---|
| `client-src/00-runtime-and-i18n.js` | Lazy `require('@deepseek-ai/dsh-client-ui-primitives')`, plugin constants, `DEFAULTS` (**50** keys), `GLOBAL_ADVANCED_INT_FIELDS` (**20** Group A & B descriptors across `timeouts`, `watchdog`, and `scaleAndLimits`, incl. `activationWaitTimeoutMs`), `PLANNING_DEPTH_MODES`, `PLAN_CRITIC_MODES`, `PROJECT_OVERRIDE_KEYS` (exact **23**-key mirror of `ALLOWED_WORKSPACE_OVERRIDE_KEYS`), limits, and full `DICT_EN` / `DICT_VI` localization dictionaries (100% key parity enforced by `test/client.test.js`). |
| `client-src/10-i18n-helpers-and-styles.js` | Locale normalization/interpolation, `resolveMissionApiUrl` (document-relative `<base href>` / Electron URL helper), projection subscription hook (`useMissionProjection`), unique DOM ID helper, injected `FOCUS_CSS` (`.mp-control`, `.mp-drawer`, container queries `@container (min-width: 720px)`, `.mp-markdown`), and shared style dictionary `S` using validated DSH `design-platform.css` tokens (`--dsw-*`, `--dsh-*`). |
| `client-src/20-shared-helpers.js` | Config form draft normalization (`toDraft`, `sameDraft`, `operations`, `buildWorkspaceOverrides` [automatically omitting non-project keys], `validateDraftEfforts`), mirrored `computePoolAllocation` / `poolPreview`, `useCatalog` (live `remote.session.modelCatalog()`), `useRoutePolicy` (`POST /api/mission-pilot/route-policy` with `credentials: 'same-origin'`), command execution (`executeMissionCommand`), board/artifact/subagent navigation helpers (`requestMissionBoardView` supporting `'board'`, `'plan'`, `'models'`). |
| `client-src/30-config-form.js` | `MissionForm` (Global Defaults with pointer to Right Sidebar `Models` tab), shared `MissionConfigFields` (reused by both `MissionForm` and Sidebar `MissionModelsPanel` with zero duplicated form logic), `RoleSection`, `PolicyBanner`, Worker Pool editor, Validation Budget section, and collapsible **Advanced** pane (shared core settings + grouped Global-only sections via `renderGlobalIntGroup` hidden in Project scope). |
| `client-src/35-summary-and-badges.js` | Plugin row `Summary`, phase/status badges (incl. `taskStatusStyle('blocked')` warning pill and `'blocked'` in `isProblemTask`), v0.5.0 badge/formatter helpers (`stallState`, `stallReason`, `idleMs`, `sameModelAsWorker`, `reusedWorktree` Warm Retry), `ElapsedTime` 1s ticker, `MarkdownText` wrapper (with raw fallback), artifact address encoding/fetching, `subagentChatAddress` / `openSubagentChat`, task filtering/duration/secondary-line helpers, token usage formatting (host-reported only). |
| `client-src/40-mission-dock.js` | `MissionDock` (`conversation.input.dock`, `order: 15`): live phase/progress/workers/budget strip, compact badges for `stalledCount > 0`, `blockedTasksCount > 0`, and `planning` `pendingAskInFlight` (`Awaiting clarification`), live durations, 2-click confirm-guarded global Rescue, Pause/Resume, Plan/Board/`⚙ Models` shortcuts, dismissible completed-mission summary. |
| `client-src/50-artifact-tab.js` | `MissionArtifactTab` & `MissionArtifactTabTitle` (`dsh-resource://mission-pilot/...`): read-only viewer for `plan`, `plan_version`, `contract`, `tasks` (pretty-printed JSON), `knowledge`, and `report` with Refresh, Raw/Rendered toggle, Copy, and `updatedAt`. |
| `client-src/55-plan-and-agents.js` | `useLiveActivity` (polls `POST /api/mission-pilot/live-activity` only while jobs are active), `useChildSessionUsage`, `mergeActiveJobs`, `PlanningDiagnosticsPanel` (`planningState`, blocked reason + resume prompt copy, live `inFlightCritic` + Cancel Critic button, settled `advisoryCritic` verdict, shared by both `Board` in `planning` and `Plan`), `FinalizedPlanView` (incl. Interview & Plan Critic badges + `synthesized` assertion tag), `ActiveAgentsStrip` (live idle age, `stallState`/`stallReason` badge, `Warm Retry` indicator, single-click per-agent `Rescue(targetId)` on warning/stalled/stopping cards), and `TaskDetailDrawer` (`task.blockInfo`, `task.scopeExpansions`, `runHistory[].reusedWorktree` Warm Retry vs Clean Reset, active `stallReason` + per-agent `Rescue`). |
| `client-src/58-models-and-doctor.js` *(0.4.3 / 0.4.5)* | `sanitizeWorkspaceId`, `useActiveSessionId` (`uiSession.adapter.current` fallback), `useActiveWorkspaceId` (`workspaces.list`/`sessions`/`uiWorkspace`), `fetchWorkspaceConfig`, `useWorkspaceConfig` (`POST /api/mission-pilot/workspace-config` via `resolveMissionApiUrl` + `credentials: 'same-origin'`, JSON-first error parsing distinguishing `mission-workspace-config/no-workspace` from missing-route 404, bounded hydration auto-reprobe), `MissionModelsPanel` (`This Project (<workspaceName>)` vs `Global Default` scope switcher, Retry + Open Global Default on structured errors, minimal-diff save, Reset to Global Defaults, active-mission wave notice), `EnvironmentDoctorCard` (OS/arch, `gitState`, `shellTool`, `fsFallbackActive`, Copy `installHint`, Re-check with `force: true`), and dismissible `EnvironmentAlertBanner`. |
| `client-src/60-mission-board.js` | `MissionBoardTab` & `MissionBoardTabTitle`: right-sidebar shell with 3-way segmented toggle (`[ Board \| Plan \| Models ]` when a plan exists; `[ Board \| Models ]` during `planning` & empty pre-mission state preserving `data-mission-board="empty"`), `EnvironmentAlertBanner` on `Board` (only on `warn`/`error`), always-visible Planning Governance summary bar + `PlanningDiagnosticsPanel` during `phase === 'planning'`, targeted `onRescue(targetId)` dispatching `/mission rescue <targetId>` (no-arg keeps `/mission rescue`), Validation section rendering `lastValidation.adversarialChecks` & `sameModelAsWorker` independence warning badge, search (incl. persona slug/name), milestone & status filters (incl. `'blocked'`), collapsible sections, responsive `TaskDetailDrawer`, and bounded `boardShell` + `boardScroll` across all views. |
| `client-src/70-header-and-session.js` | `MissionHeaderAction` (`conversation.session.header.actions`, `order: 25`, incl. quick `⚙` Models shortcut) and `MissionSessionBadge` (`sidebar.session.row.leading`, `order: 15` dot indicator). |
| `client-src/80-apply-and-internals.js` | Client `inject` declaration, `apply(ctx)` slot/tab/resource/locale registrations (incl. `doctor` in `buildCommandOptions`) with reverse-order disposal, and `__internals` export table for `test/client.test.js`. |

---

## 4. DSH Host Integration Contract (`dsh ^0.2.2-rc.5`)

Every host API integration follows strict defensive rules so Mission Pilot degrades gracefully when optional plugins are uninstalled and never violates DSH host invariants.

### 4.1 Tool Visibility Isolation (`tools.restrict`)
- **API**: `agent.ctx.tools.restrict({ allow })` returns a `disposer()` (`@deepseek-ai/dsh-tools`).
- **Critical intersection & Preset-Scope rule (ADR-0008)**: In DSH `0.2.2-rc.5`, core tools (`read`, `write`, `edit`, `glob`, `grep`, `bash`, `pwsh`, `web_search`, `ask_user_question`, `subagent_fork`, `workflow`, etc.) are mounted on the Agent's **Preset scope** (`bindScopeParent(agent, presetKey)`), not on unscoped global layers. `ToolsService` exposes `tools.view(agent).restrictableNames` (`Set<string>`) and scoped `tools.definitions(scope)` — it has **no** `.list()` method. `capabilities.js` uses `resolveAgentPresetScope(agent)` (`scopeParentOf(scopeOf(agent.ctx))`) so `collectGlobalToolDefinitions(ctx, scope)` discovers global + Preset + agent tools, intersects target allowlists against `restrictableNames` (while unioning static core groups in `expandToolAllowlist` and stripping `'run_code'` plus `HARD_DENYLIST` including `'subagent_fork'`, `'workflow'`, `'interrupt_agent'`, `'plugin_manager'`), so a restricted Lead still sees hidden groups cleanly and never drops core `read`/`glob`/`grep`.
- **Automatic `<available_skills>` suppression**: Omitting `'skill'` from `allow` automatically suppresses `@deepseek-ai/dsh-tool-skill`'s ~22 KB `<available_skills>` system-prompt injection.
- **Stacked-restrict intersection, lifecycle restore & HMR recovery (ADR-0008)**: Stacked `tools.restrict()` calls intersect, so expanding Lead's allowlist in `mission_grant_capabilities` MUST invoke the previous disposer **before** re-calling `tools.restrict({ allow: expanded })`. When a WebUI config update triggers Cordis HMR plugin reload (`controller.dispose()` lifts Lead's restriction), `controller.js` `getPlan(agent)` automatically triggers async re-hydration of `applyLeadIsolation` via `rehydratingIsolation`. Lead's disposer runs unconditionally on `mission_complete`, `/mission clear`, `/mission cancel`, and `dispose()`.

### 4.2 Monotonic Security Guard (`tools.guard`)
- **API**: `toolCtx.tools.guard(fn)` — synchronous, monotonic (may deny a call with `{ reason }`, can **never** grant a tool that was restricted or unregistered).
- **Separation from `tools.restrict`**:
  - `capabilities.js` (`tools.restrict`) governs **visibility, token budget, and domain provisioning** (which tools the model sees in its schema).
  - `guard.js` (`tools.guard`) governs **runtime security invariants** (path containment, symlink refusal, shell command scanning, runtime/bundle protection, planning mutation lock, `.mission/` write protection, Hard-Denylist enforcement).
  - Both layers run together (defense in depth). If a host lacks `tools.guard`, Mission **fails closed** and refuses to spawn read-only or User Testing children.

### 4.3 System Prompt Filtering & Runtime Context Suppression
- **`agent.ctx.on('system-prompt/assemble', async (assembly, context, next) => ..., { prepend: true })`**: In DSH's Cordis waterfall, `next()` takes no arguments; registering with `{ prepend: true }` and filtering `const out = await next()` ensures filtering runs **after** inner hooks (`dsh-mnemon`, `dsh-working-directory`). Always preserves `harness:identity`, `mission:*`, `deployment:*`, core filesystem/sandbox/working-directory sections, and `'mnemon'` / `'mnemon:snapshot-history'` when Mnemon is approved for that role. Strips unapproved foreign plugin sections (e.g., `rea`, `mcp-resources`, `undo`, `agency:experts`, `agency:teams`).
- **`agent.ctx.systemPrompt.suppressRuntimeContext()` & Required Non-Inbox `mission:wrapup-notice` (ADR-0008)**: Called on isolated child subagents to drop non-required runtime contexts while preserving `required: true` contexts (`working-directory:current`, `subagent:identity`, `mission:wrapup-notice` at `order: 660` for `planning_critic`). Because `@deepseek-ai/dsh-subagent` (`attachStructuredRuntime`) forbids calling `structured_output` while `child.inbox.nextStep` or `nextTurn` is non-empty, Mission **NEVER** calls `childAgent.steer()` on `outputSchema` subagents (`planning_critic`, `validator`) or `research` children — wrap-up guidance on `planning_critic` flows strictly through `mission:wrapup-notice` (`required: true`, refreshed by `SystemPrompt.refreshContext()` with zero inbox mutation).
- **Prompt prefix cache friendliness**: `mission:policy` registers at `order: 9800` (`interpolate: false`) near the tail of the system prompt so DSH's leading static prefix cache stays warm across non-Mission turns.

### 4.4 Subagent Lifecycle, Turn Control & Pre-First-Turn Hook
- **API**: `subagents.startActivation(...)`, `ctx.on('agent/created', childAgent => ...)`, `ctx.on('subagent/end', info => ...)`, `exec.concludeTurn()` (`@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-agent-loop`), and child-scoped `agent/assistant-stream` / `agent/status` events.
- **Pre-allocated `childId` binding**: Because `subagents.startActivation` does not accept `toolFilter` or `persona` options directly, Mission pre-reserves `childId` and registers the child's target isolation profile before calling `startActivation`. When `agent/created` fires synchronously during child setup, `applyAgentIsolation(childAgent, profile)` attaches `tools.restrict`, `system-prompt/assemble`, `suppressRuntimeContext`, approved skills, and Agency persona **before** the child's first LLM turn executes.
- **Fresh spawn on Warm Retry (ADR-0006)**: Because DSH `0.2.2-rc.5` `startActivation({ childId })` throws `DUPLICATE_CHILD` for existing session IDs and `sendMessage` / `restoreTarget()` lacks a `SubagentActivation` handle, hardcodes `delivery: 'parent'`, and drops `outputSchema`, `worker-runner.js` always allocates a fresh `childId` (`delivery: 'caller'`) while auto-hydrating bounded (`≤ 8 KB`) worktree/artifact/validation context into `buildWorkerPrompt`.
- **Single-step escalation halt (`exec.concludeTurn()`, ADR-0006)**: `mission_worker_escalate` stores validated blocker metadata in controller RAM (`pendingChildEscalations`) and calls `exec.concludeTurn?.()` so the Worker loop ends immediately after the current tool batch with zero wasted LLM turns, allowing `worker-runner.js` to settle `task.status = 'blocked'` cleanly.
- **RAM-only Stall Watchdog hooks (ADR-0007)**: `attachChildResilienceHooks` subscribes to `childAgent.ctx.on('agent/assistant-stream', ...)` (updating integer `lastStreamAt` / `streamFramesCount` only, zero chunk text stored) and `agent/status`, cleaning up all listeners on finish/dispose.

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
    Dir["$DSH_HOME/storages/mission-pilot/\nsessions/<key>/mission/\nplan.md · plan-vN.md · tasks.json\nvalidation-contract.md · knowledge.md · research.md · reports/*"]
    Idx["missions-index.json\n(bounded 100 receipts)"]
    WsProf["workspace-profiles.json\n(per-project config overrides)"]
    ProjEv["session.v4.jsonl\nplugin:mission-pilot/state\n(published on phase/task/grant transitions ONLY)"]
  end

  subgraph Ephemeral["Tier 2: Ephemeral Telemetry (High-Frequency, RAM-Only)"]
    Ring["Controller in-memory Map\nactiveJobs[].currentTool · toolCallsCount · lastStreamAt\nstallState · stallReason · idleMs · repeatErrorStreak\nstalledCount · recentGuardDenials[]"]
    LiveRoute["POST /api/mission-pilot/live-activity\n(cache-control: no-store, knownSessions gate)"]
  end

  subgraph MirrorLayer["Tier 3: One-Way Repo Mirror (Human/IDE Visibility)"]
    DotMission["<repo>/.mission/<missionId>/*\n+ <repo>/.mission/LATEST.md\n(ignored via <git-common-dir>/info/exclude)"]
  end

  Controller["controller.js"] --> Snap & Dir & Idx & ProjEv
  WsCfg["workspace-config.js"] --> WsProf
  Controller -- "safeConfigSnapshot(agentOrCwd)" --> WsCfg
  Controller -- "sync checkToolGuard + tools/result\n+ agent/assistant-stream + Stall Watchdog" --> Ring --> LiveRoute
  Dir -- "one-way best-effort copy\n(on-approve / on-seal only)" --> DotMission
```

### 5.1 Durable Projection vs. Ephemeral Live Telemetry
- **Tier 1 (Durable Projection)**: Published via `plugin:mission-pilot/state` (`key: 'mission'`, `stateVersion: 1`, persisted plan schema `SCHEMA_VERSION = 4` with backward-compatible v3→v4 migration and all `0.4.2`/`0.4.5`/`0.5.0` fields optional/nullable). Written ONLY on meaningful state transitions (plan proposed/approved, dispatch, task settled/blocked, scope expansion, integration, validation verdict, capability grant, pause/resume, seal).
- **Tier 2 (Ephemeral Live Telemetry & Zero-LLM Stall Watchdog, ADR-0007)**: High-frequency tool activity (`currentTool`, `toolCallsCount`, `recentGuardDenials[]`), `agent/assistant-stream` counters (`lastStreamAt`, `streamFramesCount` — never storing chunk text), `agent/status`, `repeatErrorStreak`, and Watchdog state (`stallState`, `stallReason`, `stalledAt`, `idleMs`, `stalledCount`) live strictly in controller RAM (`missionChildren`), polled by the WebUI via `POST /api/mission-pilot/live-activity` **only while jobs are actively running**. It adds **zero** records to `session.v4.jsonl` and **zero** async waterfall hooks on `tools/pre-execute` (Rule R6).

### 5.2 `$DSH_HOME` Source of Truth vs. `<repo>/.mission/` One-Way Mirror
- **`$DSH_HOME/storages/mission-pilot/` is the sole Source of Truth** for state, approvals, validation budgets, lockfiles, worktrees, planning research / clarifications / Plan Critic records (`mission/research.md`, capped at 192 KB), and artifact serving (`POST /api/mission-pilot/artifact` reads ONLY from `$DSH_HOME`, never from `<repo>/.mission/`).
- **`<repo>/.mission/` is a strict one-way, best-effort, non-blocking mirror** (see [ADR-0003](adr/0003-repo-mission-mirror.md)):
  - Never written during `planning` (unapproved drafts and `mission/research.md`, including `[user_clarifications]` and `[plan_critic]`, never pollute the repo — Rule R5).
  - Controlled by `repoMirrorMode` (`on-approve` default | `on-seal` | `off`) and bounded by `repoMirrorMaxKeep` (default `10`, clamped `1..50`).
  - Hidden from `git status` via `<git-common-dir>/info/exclude` (never mutates tracked `.gitignore`), listed in `DISPOSABLE_IGNORED_DIRS`, and write-protected against Workers/Validators by `guard.js`.
  - If `<repo>` is read-only or unavailable, mirror errors are logged and surfaced in `mission.repoMirror.error` without ever blocking execution, validation, or seal.

### 5.3 2-Tier Workspace → Global Configuration Resolution (`0.4.3` / `0.4.5` / `0.5.0` / `0.5.1` · ADR-0004, ADR-0005, ADR-0007)
- **Global Defaults**: Stored in DSH Plugin Settings (`Plugins → Mission pilot → Configure`) and normalized via `models.js` (`Config`, `inspectConfig`, `normalizeConfig`, **50** total settings incl. `planCritic`, `planCriticMode`, `maxPlanCriticRounds`, `planningMcpGroups`, and all **27** global-only Advanced settings incl. `activationWaitTimeoutMs`).
- **Workspace Profiles**: Stored sparsely in `$DSH_HOME/storages/mission-pilot/workspace-profiles.json` (`{ version: 1, profiles: { [canonicalKey]: { workspaceRoot, updatedAt, overrides } } }`) via `workspace-config.js` (**23** override keys; all **26** global-only Advanced keys — original 7 + 7 Group A + 12 Group B — remain global-only) using `atomicWriteSyncSafe`, keyed by `normalizePathCrossPlatform(canonicalRoot)`. Never written inside `<repo>` (Rule R5).
- **Runtime resolution**: `controller.js` `safeConfigSnapshot(agentOrCwd)` / `effectiveConfigFor(agentOrCwd)` merges `mergeWorkspaceConfig(globalConfig, workspaceOverrides)` for the active session's workspace root so project-specific Lead/Worker Pool/Validator routes and settings (including `planningDepth`) apply immediately to `plan-review.js`, `worker-runner.js`, `validation.js`, `commands.js`, and `capabilities.js` without mutating Global Defaults or leaking across projects.
- **Route security & DSH Host root resolution**: `POST /api/mission-pilot/workspace-config` (`action: 'get' | 'set' | 'reset' | 'doctor'`) enforces `knownSessions()` (also permitting brand-new blank sessions carrying a Host-verified opaque DSH `workspaceId` in `workspaceRegistry`), derives `workspaceRoot` exclusively server-side via async `resolveSessionWorkspaceRoot` (`session.header.cwd` on live agent/session → `sessions.list` → `await sessionPersistence.stat(sessionId)` → `workspaceRegistry.get(workspaceId)` & `workspaceRegistry.list()` session ownership → in-memory plan cwd → single-workspace / `workingDirectory.defaultDirectory` fallback; NEVER accepts client paths), validates overrides via `models.js`, and pairs with browser `credentials: 'same-origin'`, `resolveMissionApiUrl`, and JSON-first error handling (`no-workspace` vs missing-route 404).

### 5.4 Cross-Platform Foundation, Environment Doctor & Zero-Overhead Fallback (`0.4.3` · ADR-0004)
- **Windows / POSIX parity (`platform.js`)**: All path containment (`guard.js`, `artifacts.js`, `integration.js`, `workspace-config.js`) uses `isPathInsideCrossPlatform` / `samePathCrossPlatform` / `stripWinExtendedPrefix`; Git calls use `resolveGitBinary()`, `gitPlatformArgs()` (`-c core.longpaths=true` on `win32`), and `execFilePlatformOptions()` (`windowsHide: true` on `win32`); integration `node_modules` links use unprivileged `'junction'` on `win32`; durable files use `atomicWriteSyncSafe` with bounded Windows rename retry.
- **Environment Doctor & `mission_fs_inspect`**: `runEnvironmentDoctor(ctx, { cwd, platform, force })` (60s cache; also runnable via `/mission doctor` and `npm run doctor`) probes Git ≥ 2.36, shell (`pwsh`/`bash`), live FS tools, `@vscode/ripgrep` + system `rg`, workspace `gitState`, and Windows `longpaths`. When `fsInspectFallback === 'auto'` (default), `mission_fs_inspect` is conditionally admitted (`when: control.shouldAdmitFsInspect(agent)`) **only** when `needsFsFallback === true` — adding zero prompt token overhead on healthy hosts.

---

## 6. Clean Extraction Boundary for Future Option B (`dsh-capability-curator`)

`0.4.2` ships capability isolation and curation inside Mission Pilot (**Option A**), while preserving a clean architectural boundary for future extraction into a standalone DSH plugin (`dsh-capability-curator`, **Option B**) that could serve non-Mission chat sessions as well:

```mermaid
flowchart LR
  subgraph FuturePlugin["Future Option B: dsh-capability-curator"]
    CapsMod["capabilities.js\n• buildRepoFingerprint\n• discoverCapabilitiesCatalog\n• Hard-Denylist & Sensitive Groups\n• applyAgentIsolation · planning_critic"]
    CurMod["curator.js\n• catalog search/ranking\n• planning research subagents"]
  end

  subgraph MissionCore["dsh-mission-pilot Core"]
    Ctrl["controller.js / worker-runner.js / validation.js"]
    CritMod["plan-critic.js\n• Adversarial Plan Critic (unified budget)"]
    Tools["tools.js (mission_* schemas)"]
    Guard["guard.js (Mission security invariants)"]
  end

  MissionCore -- "consumes pure APIs or optional\nctx.get('capabilityCurator')" --> FuturePlugin
```

**Seam invariants (MUST be preserved by all future PRs — Rule R11):**
1. Neither `capabilities.js` nor `curator.js` may import `controller.js`, `session-lifecycle.js`, `planning-orchestrator.js`, `watchdog.js`, `ports.js`, `plan-review.js`, `worker-runner.js`, `validation.js`, `worktree.js`, `integration.js`, `repo-mirror.js`, `projection.js`, `plan-critic.js`, or `host-adapter.js` *(test-enforced in `test/phase3-decomposition.test.js`, ADR-0011)* *(importing pure/fs `platform.js` is clean and allowed; `host-adapter.js`/`plan-critic.js` sit on the Mission side of the seam per ADR-0009/0010 and are consumed only via `controller.js`)*.
2. All Mission-specific state mutations (recording `plan.capabilities`, appending `plan.capabilityGrants[]`, triggering `userQuestions.ask()` on Sensitive Groups, publishing projections) stay in `controller.js` / `plan-review.js`; `capabilities.js` and `curator.js` return pure descriptors/recommendations and composable `disposer()` functions.
3. Extraction to Option B will require moving `capabilities.js` + `curator.js` into `@local/dsh-capability-curator`, providing thin interface adapters for the remaining transitive leaf/utility dependencies (`dispatch.js`, `models.js`, `schema.js`, `util.js`), registering a `capabilityCurator` Cordis service, and making Mission Pilot delegate to `ctx.get('capabilityCurator')` with its built-in fallback.
