# Mission Pilot Architecture (`0.6.1`)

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
    Board["MissionBoardTab (Board / Plan / Models / Float-Dock / Drawer)"]
    Cockpit["MissionControlView (conversation.view · Topology / DAG-Gantt / HUD / Quality / Kanban)"]
    ArtifactTab["MissionArtifactTab (dsh-resource://mission-pilot/...)"]
    SubagentChat["Native Subagent Chat Tab (dsh-resource://subagentchat/...)\n+ MissionStructuredOutputTail (conversation.chat.turnTail)"]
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
    PlanReview["plan-review.js\nProposal · Quality Gate · Unified Advisory · Warm Retry · Card"]
    Tools["tools.js\n15 tools (14 Lead incl. advise/critic + Worker escalate) · POLICY"]
    Guard["guard.js\nMonotonic tools.guard · Scrutiny budget · Split-Brain · escalation"]
    Platform["platform.js\nCross-platform Win/POSIX · Doctor · FS inspect · Gate exec"]
    WsConfig["workspace-config.js\nPer-project Workspace → Global profiles (29 keys)"]
    Caps["capabilities.js\nCatalog · Fingerprint · planning_critic · worker_escalate"]
    Curator["curator.js\nCatalog search · research (Option B seam)"]
    Critic["plan-advisor.js (+ plan-critic.js shim)\nUnified Advisory Stage 1 (Checks #1–#7 · 4 lenses · 5 blocks)"]
    WorkerRunner["worker-runner.js\nWorker Pool · Warm Retry · early blocked · soft wrap-up · salvage"]
    Validation["validation.js\nHost Gate → Scrutiny (50/85 · Ledger) → User Testing"]
    Integration["integration.js\nHost serial merge · 3-dot merge-base · worktree node_modules"]
    Worktree["worktree.js\nLinked Git worktrees · node_modules reuse · salvage · bootstrap"]
    Contract["contract.js\nMilestones · Quality Gate · both merge · active caps · budgets"]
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
  Dock & Header & Board & Cockpit <--> Proj
  Board & Cockpit --> LiveAPI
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
| `controller.js` | Per-session Mission controller wiring & cross-cutting glue: 2-tier Workspace → Global `safeConfigSnapshot(agentOrCwd)` / `effectiveConfigFor(agentOrCwd)`, async `resolveSessionWorkspaceRoot` (Host-derived), profile-aware `resolveDshPackageDepRoots` forwarding `readonlyDepRoots` to `fsInspect`, frozen narrow port builders (`build*Port`, ADR-0011), `svc.runPlanAdvisor` (`runPlanCritic` compat) wiring & fail-closed `planning_critic`/`planning_advisor` `onAgentCreated` + `mission:wrapup-notice` `required: true` context + `criticReadCalls` `12/18` and `scrutinyReadCalls` `50/85` budget tracking, Worker escalation RAM map (`pendingChildEscalations`, `recordChildEscalation` setting `activeJob.pendingEscalation`, `clearChildSettlementState`, `disposeChildRuntime`), `armJobDeadline` (`workerSoftWrapUpLeadMs` zero-steer `deliverSoftWrapUpNotice` + `evaluateTimedOutWorkerSalvage`), scope-disjoint `addFixTasks` (`scopesOverlap`), Split-Brain Lead & Goal-loop guards (`checkSplitBrainLeadTool`, `checkLeadTurnOwnership`, `syncGoalBlock` on `invalid_answer`), integration orchestration, seal & cleanup. | Side-effecting (orchestrator) | `index.js`, `tools.js`, `commands.js` |
| `session-lifecycle.js` *(0.6.0 Phase 3 / 0.6.1 · ADR-0011, ADR-0014)* | **Per-session state ownership & settlement lifecycle**: session-keyed maps, single mission store, durable `persist()`/`getPlan()` + HMR isolation rehydration, `applyLeadIsolation`, `disposeChildRuntime` (tears down runtime disposers/notices without deleting escalations) vs `clearChildSettlementState` (consumed only in `finish()`/`forget()`/`settleChildTerminal`), `setChildWrapUpNotice`/`clearChildWrapUpNotice`, `withPlanLock`, wake coalescing (`empty_no_changes` & `salvageable` notices), and bounded `dispose()`. | Side-effecting (wiring) | `controller.js`, `worker-runner.js`, `validation.js`, `commands.js` (via narrow ports) |
| `planning-orchestrator.js` *(0.6.0 Phase 3 / 0.6.1 · ADR-0011, ADR-0014)* | **Planning-phase coordination**: Leader Interviewer observer (`pendingAskInFlight`, timed-mode, `[user_clarifications]` → `research.md`), planning-stats accounting, stalled-turn detection, and Unified Advisory background registry (`ADVISORY_JOB_ROLES`, `isAdvisorJobRole`, `trackAdvisoryJob`, `hasInFlightAdvisor`, `cancelInFlightAdvisor`, `recordAdvisoryOutcome` + `*Critic` aliases). Durable `planningState` transitions stay in `plan-review.js` (ADR-0010). | Side-effecting | `controller.js`, `plan-review.js`, `commands.js` |
| `watchdog.js` *(0.6.0 Phase 3 · ADR-0011)* | **Zero-LLM RAM Stall Watchdog & resilience telemetry**: tick/Stage-1/Stage-2, `attachChildResilienceHooks`, opt-in stall abort, wrap-up notices, `getLiveActivity` for `/api/mission-pilot/live-activity`. Zero-steer via `host-adapter.js` only (worker-only Stage-1; ZERO intervention on planning children). | Side-effecting (RAM telemetry) | `controller.js`, `index.js` (live-activity route) |
| `ports.js` *(0.6.0 Phase 3 / 0.6.1 · ADR-0011)* | **Narrow port key manifests** (`CURATOR_PORT_KEYS`, `ADVISOR_PORT_KEYS = CRITIC_PORT_KEYS` incl. `advisorTimeoutMs`, `SESSION_LIFECYCLE_PORT_KEYS`, `PLANNING_ORCHESTRATOR_PORT_KEYS`, `WATCHDOG_PORT_KEYS`); frozen per-consumer ports built by `build*Port` in `controller.js` replace the shared `svc` god-object. | Pure constants | `controller.js`, `test/phase3-decomposition.test.js` |
| `platform.js` *(0.4.3 / 0.5.2 / 0.6.1)* | **Cross-platform OS foundation, Environment Doctor, Gate executor & pure-Node FS inspect** *(strictly `node:*`-only leaf module for `scripts/doctor.mjs` & Rule R11)*: parameterized by `platform = process.platform`, preset-scope-aware `collectLiveToolNames` & 60s-cached `runEnvironmentDoctor`, zero-shell `executeFsInspect`, and Wave 2 Host Gate helpers (`detectProjectGateCommands`, `executeGateCommand`, `buildCleanGateEnv`, `truncateOutputTail`, `MAX_GATE_COMMANDS = 16`, `DEFAULT_GATE_COMMAND_TIMEOUT_MS = 120_000`). | Pure helpers + OS/fs/gate probes | `guard.js`, `capabilities.js`, `worktree.js`, `integration.js`, `artifacts.js`, `state.js`, `repo-mirror.js`, `workspace-config.js`, `controller.js`, `tools.js`, `validation.js`, `commands.js`, `index.js` |
| `workspace-config.js` *(0.4.3 / 0.4.5 / 0.5.1 / 0.6.1)* | **Per-project Workspace Model & Settings profile store**: persists sparse per-workspace overrides atomically under `$DSH_HOME/storages/mission-pilot/workspace-profiles.json`, validates `ALLOWED_WORKSPACE_OVERRIDE_KEYS` (**29** keys incl. `advisor`, `advisorMode`, `maxAdvisorRounds`, `advisorLenses`, `workerSoftWrapUpLeadMs`, `gateCommands`, plus legacy `planCritic*` sync; excludes all **28** global-only Advanced keys), exports `detectWorkspaceGateCommands` / `resolveWorkspaceGateCommands` and `mergeWorkspaceConfig` (ADR-0004, ADR-0014). | Pure merge + atomic `$DSH_HOME` fs | `controller.js`, `index.js`, `tools.js` |
| `guard.js` | **Runtime security & containment boundary** (monotonic `tools.guard` hooks): cross-platform containment, `pwsh`/`bash` shell scanner, `checkReadonlyTool` (admits `todo_write` exempt from read budgets; blocks `READONLY_DENIED_TOOLS`), `checkPlanCriticReadBudget` (`18` hard cap), `checkScrutinyReadBudget` / `checkScrutinyTool` (`DEFAULT_SCRUTINY_SOFT_READ_LIMIT = 50`, `DEFAULT_SCRUTINY_HARD_READ_LIMIT = 85`, `MISSION_SCRUTINY_READ_BUDGET_EXCEEDED`), `checkNodeModulesRead` (`MISSION_NODE_MODULES_READ_DENIED`, preserving `DSH_PACKAGE_DEP_ROOTS` & `allowedNodeModulesPaths`), `checkUserTestingTool`, `checkPlanningTool` (enforcing `MISSION_PLANNING_RESEARCH_IN_FLIGHT`, `MISSION_PLANNING_CRITIC_LOCKED`, `MISSION_PLANNING_REVIEW_LOCKED` + admitting `mission_advise_plan`/`mission_critic_plan`), `checkGoalTool` / `checkGoalLoopDrift` / `checkGoalResumeGuard` (`MISSION_GOAL_BUDGET_BLOCKED`, etc.), `checkMissionLeadTool` (`checkSplitBrainLeadTool` → `MISSION_LEAD_SPLIT_BRAIN_DENIED`, `MISSION_LEAD_TOOL_DENIED`), `checkLeadTurnOwnership`, `checkEscalationCapabilities`, `checkRuntimeProtectedTool`, `assertReportPathContained`, `.mission/` write protection. | Pure / sync fs `lstat`/`realpath` | `tools.js`, `controller.js`, `worker-runner.js`, `validation.js`, `projection.js` |
| `capabilities.js` | **Visibility, curation & provisioning layer (0.4.2–0.6.1)**: Preset-scope tool discovery (`resolveAgentPresetScope`), `buildRepoFingerprint`, `discoverCapabilitiesCatalog`, `MISSION_LEAD_PLANNING_TOOLS` & `MISSION_LEAD_TOOLS` (`mission_advise_plan` + `mission_critic_plan`), universal `todo_write` admission, strictly read-only `'planning_critic'` role (`PLANNING_ADVISOR_BASE_TOOLS = PLANNING_CRITIC_BASE_TOOLS`), `mission_worker_escalate` admitted strictly to `worker_readonly` & `worker_worktree`, Hard-Denylist, Sensitive Groups, `tools.restrict` + `system-prompt/assemble` filter + scoped skill & Agency persona injection. | Host-service adapter + pure helpers | `controller.js`, `curator.js`, `worker-runner.js`, `validation.js`, `plan-review.js`, `plan-advisor.js` |
| `curator.js` | **Self-contained planning curation engine (Option B seam)**: `mission_catalog_search`; asynchronous `mission_planning_research` orchestration (`plan.jobs` + `trackMissionChild` + `planningState='researching'` + `reports/research-*.md` + `enqueueLeadWake`, `PLANNING_RESEARCH_TIMEOUT_MS = 300_000`, zero `steer()`, ONE unified total deadline, ADR-0010/0013). Imports zero orchestration modules and never `plan-advisor.js`/`plan-critic.js`/`host-adapter.js` (Rule R11). | Host-service adapter (`subagents`) | `controller.js`, `tools.js`, `planning-orchestrator.js` |
| `plan-advisor.js` *(0.6.1 · ADR-0014)* | **Unified Planning Advisory Stage 1 engine (Mission-side, outside Option-B seam)**: replaces standalone `Plan Critic`; defines `ADVISORY_OUTPUT_SCHEMA` (5 blocks), `ADVISORY_LENS_IDS` (`technical`, `security`, `domain`, `delivery`) & `ADVISORY_LENSES`, `normalizeAdvisoryLens`, `inspectPlanSizingSignals` (Check #7), `selectAdvisorLenses`, `buildPlanAdvisorPrompt` (Checks #1–#7, catalog grounding, passive `14/20` standalone read hints), `parsePlanAdvisorOutput` (accepts both schemas & projects legacy `issues`/`suggestions`), and `runPlanAdvisor` (zero-steer `mission:wrapup-notice`, route priority `advisor -> planCritic -> scrutinyValidator ?? validator -> workerPool -> lead`, ONE unified `advisorTimeoutMs ?? planCriticTimeoutMs` deadline, `disposeChildBounded`). | Host-service adapter (`subagents`) | `controller.js`, `plan-review.js`, `plan-critic.js` (shim), `commands.js`, `index.js` |
| `plan-critic.js` *(0.6.1 compat shim)* | **Backward-compatible Plan Critic adapter shim (Mission-side, outside Option-B seam)**: preserves `PLAN_CRITIC_OUTPUT_SCHEMA`, `PLAN_CRITIC_TIMEOUT_MS`, `buildPlanCriticPrompt`, `parsePlanCriticOutput`, and `runPlanCritic` by delegating cleanly to `plan-advisor.js` (ADR-0014). | Thin adapter shim | `index.js`, transitional tests (`test/plan-critic.test.js`) |
| `repo-mirror.js` | **One-way `<repo>/.mission/` mirror (0.4.2)**: best-effort non-blocking mirroring via `atomicWriteSyncSafe`, `resolveGitBinary`, `gitPlatformArgs`, and `execFilePlatformOptions`; idempotent `<git-common-dir>/info/exclude` registration; oldest-dir pruning (`repoMirrorMaxKeep`). | Side-effecting (best-effort fs) | `controller.js`, `artifacts.js` |
| `tools.js` | Defines all **15** model-facing Mission tools via `defineTool` (14 Lead tools incl. `mission_advise_plan` + `mission_critic_plan` alias, `advisor_report` on `mission_inspect_artifact`, `gate_commands`/`auto_detect_gate_commands` on `mission_validate`, `sync_integration` on `mission_dispatch`, plus Worker-only `mission_worker_escalate` calling `exec.concludeTurn()`), exports phase-split `MISSION_PLANNING_POLICY` (incl. Milestone & Task Sizing Governance) & `MISSION_EXECUTION_POLICY`, registers `mission:policy` (`order: 9800`) and `mission:state` (`order: 650`, `required: true`), and attaches monotonic `tools.guard` delegates. | Host-service adapter (`tools`, `systemPrompt`) | `index.js` |
| `worker-runner.js` | Worker Pool tier assignment, route failover, isolated Git worktree provisioning + `ensureWorktreeNodeModules` + `syncWorktreeWithIntegration`, integration-HEAD lineage, pre-allocated `childId` isolation hooks, Warm Fresh Spawn (`≤ 8 KB`), `expand_write_scopes` (Mức A), `activeJob.pendingEscalation` early `'blocked'` settlement + `empty_no_changes` reject, `workerSoftWrapUpLeadMs` (`computeWorkerSoftWrapUpAtMs` + zero-steer `deliverSoftWrapUpNotice`), `evaluateTimedOutWorkerSalvage` (`task.salvageable`), 3-dot `merge-base` `checkTaskScopeDiff`, `isTaskResolved`, deadlines, and single-shot settlement. | Side-effecting | `controller.js` |
| `validation.js` | Sequential **Host Gate** (`runHostPreValidationGate`, `buildHostGateFailureVerdict`, `formatHostGatePromptSection`, `0` LLM slots) → **Scrutiny** (Zero-Inbox `50/85` read budget via `buildValidatorWrapUpContextSpec`, `node_modules/` guard, Round 2+ `updateBlockerLedger` + `computeValidationDeltaContext` + `detectScopeDriftWarning`, non-deadlocking `both` handoff via `canHandoffScrutinyToUserTesting` → `combineValidatorResults`) → **User Testing** (`restoreUserTestingWorktree`), additive `findings[]` (`FINDING_SEVERITIES`, `routeFindingsToBlockersAndNotes`), `adversarial_checks[]`, `sameModelAsWorker`, bounded infra retries (`classifyValidatorInfraFailure`, `shouldConsumeVerdictRound`), and ADR-0001 budget booking. | Side-effecting | `controller.js` |
| `integration.js` | Host-side serial merge into `mission/<slug>/integration` linked worktree (`--ff-only` / `--no-ff`), 3-dot `merge-base --all` (`integrationHead...taskHead`) + criss-cross `checkTaskScopeDiff`, `syncWorktreeWithIntegration`, `ensureIntegrationNodeModules` (delegated to `worktree.js`), `inspectUserTestingMutations`. | Side-effecting (`execFile(gitBin)`) | `controller.js`, `validation.js`, `worktree.js`, `worker-runner.js` |
| `worktree.js` | Git ≥ 2.36 version check, `inspectGitRepo` (`gitState`), safe `bootstrapGitBaseline` (never `git add -A`), linked worktree create/reset/inspect/cleanup, `ensureWorktreeNodeModules` / `removeWorktreeNodeModules` (lockfile-verified junction/symlink + `.git/info/exclude`), `evaluateSalvageableWorktree`, PID-aware lockfiles, `DISPOSABLE_IGNORED_DIRS` vs `unknownIgnored`. | Side-effecting (`execFile(gitBin)`) | `worker-runner.js`, `integration.js`, `plan-review.js`, `commands.js`, `controller.js`, `platform.js` |
| `contract.js` | Pure domain model: milestones, `OBJ-AUTO-01`, canonical `planHash`, `combineKindAssertionResults` (`both` handoff resolution), calibrated `evaluatePlanQuality` (mega-milestone `> 6` worktrees/`> 65%`/`> 6` assertions or `> 7` tasks/assertions + `> 4` `write_scopes` & `verifier: "scrutiny"` shell warnings), `findOverlaps`, Mức A approved-scope helpers, cycle-safe `isTaskResolved`, `isSupersededTask` / `countActiveTasks` excluding superseded tasks from `appendFixTasks` `maxTotalTasks`, cumulative final acceptance, and ADR-0001 per-bucket validation budgets. | **100% pure** | `plan-review.js`, `projection.js`, `validation.js`, `artifacts.js`, `controller.js`, `worker-runner.js` |
| `plan-review.js` | Split pre-card validation/Advisory dispatch (`advisePlan` / `criticPlan`) & Review Card approval (`proposePlan` + `use_verified_draft`): `validateProposalCandidate`, async `launchCriticJob` (`plan.jobs` + `recentJobs` + `reports/critic-*.md` + `enqueueLeadWake`), `deep`-only Unified Planning Advisory (`advisorMode` [`blocking` default, fail-closed `critic_error` on ERROR/timeout, red banner on loop cap; `advisory` 1-pass pre-card fail-open; `on_demand`; `off`]), durable `pendingReview` & `setPlanningState`, 1-click Git Bootstrap, `formatWarmRetryContext`, 5-block advisory + Check #7 markdown rendering, `approvedWriteScopes` freeze, Teams sync, Goal revocation. | Side-effecting | `controller.js` |
| `artifacts.js` | Durable Mission directory under `$DSH_HOME/storages/mission-pilot/sessions/<key>/mission/`: `plan.md`, `plan-v<N>.md`, `validation-contract.md`, `tasks.json` (incl. `hostGate` & `blockerLedger`), `knowledge.md`, `research.md`, and `reports/` (`worker-*`, `validator-*`, `candidate-*`, `research-*`, `critic-*`, plus `writeHostGateReport` → `host-gate-<headSha>-<runId>.log`); allowlisted `resolveArtifactPath` / `readArtifact` (256 KB cap). | Side-effecting (fs) | `controller.js`, `index.js`, `validation.js`, `worker-runner.js`, `plan-review.js`, `curator.js`, `commands.js` |
| `projection.js` | Builds WebUI wire view (`buildMissionWireView`) incl. `tasks[].salvageable`, `blockerLedger`, `lastValidation.{hostGate, findings, blockerLedger, scopeDriftWarning, scopeDriftReasons}`, `planningState` (`'advising'`), `inFlightAdvisor`, `planningStats.lastAdvisory`, `pendingReview.advisory`, `planningDiagnostics.{lastAdvisorVerdict, qualityWarnings}`, `blockedTasksCount`, plus `createGoalSync` (`onGoalChanged('resume')` `goalDriftWarning` while keeping `plan.paused = false`) and `createTeamSync`. | Pure projection + Host sync | `index.js`, `controller.js`, `plan-review.js` |
| `state.js` | Per-session durable JSON store (`SCHEMA_VERSION = 4`), `VALID_TASK_STATUSES`, `VALID_PLANNING_STATES` (incl. `'advising'`), `VALID_PENDING_REVIEW_STATUSES` (incl. `'advising'`, `'advisor_*'`), `normalizeLastAdvisoryState`, additive `0.5.0`–`0.6.1` persistence/hydration (`task.salvageable`, `blockerLedger`, `hostGate`, `findings`, `advisory`, `workerSoftWrapUpLeadMs`, `gateCommands`, `advisor*`), atomic write + lockfile fallback, TTL GC, `kept-worktrees.json`. | Side-effecting (fs) | `controller.js`, `commands.js`, `history.js`, `artifacts.js` |
| `commands.js` | `/mission` parser & handlers (`plan [--deep]`, `--deep` / `planningDepth: 'deep'`, `advise [lens\|cancel]` + `critic [cancel]` compat, `status` incl. `salvageable`, `models` incl. `advisor*`/`workerSoftWrapUpLeadMs`/`gateCommands`, `doctor`, `board`, `history`, `pause`, `resume [<id>]`, `worktrees`, targeted `rescue [taskId\|runId]`, `gc [--prune-kept]`, `clear [--force]` / `cancel [--force]`). | Side-effecting | `controller.js` |
| `dispatch.js` | Low-level child activation name validation (`VALID_NAME`), directory/worktree validation, live route preflight, and `subagents.startActivation` retry wrapper (`MAX_DISPATCH_PROMPT_CHARS = 64_000`). | Side-effecting | `worker-runner.js`, `validation.js`, `curator.js`, `plan-advisor.js` |
| `models.js` | Schemastery `Config` schema (all **57** settings: **29** per-project + **28** global-only Advanced incl. `workerSoftWrapUpLeadMs`, `gateCommands`, canonical `advisor*` with `planCritic*` sync), `computeWorkerSoftWrapUpAtMs`, `effectiveBlockingAdvisorRounds`, `computePlanningBudgetMs`, `inspectConfig`, `normalizeConfig`, `validateLiveConfig`, session model policy, validator independence warnings. | Pure + Host LLM/policy query | `index.js`, `controller.js`, `workspace-config.js`, `commands.js`, `plan-review.js`, `plan-advisor.js`, `dispatch.js` |
| `pool.js` | Dependency-free Worker Pool scheduler (`weighted` Largest Remainder + priority tie-break, `priority` quota fill, `weight: 0` pause, `degraded` failover). Mirrors cleanly in `client-src/`. | **100% pure** | `models.js`, `worker-runner.js`, `util.js`, `plan-advisor.js` |
| `history.js` | Bounded (100 entries) atomic `missions-index.json` receipt store for `/mission history` and `/mission resume <missionId>`. | Side-effecting (fs) | `controller.js`, `commands.js` |
| `host-adapter.js` *(0.6.0 Phase 1 · ADR-0009)* | **Single-owner DSH host seam** (`node:*`-only leaf): activation pool budgeter + `ACTIVATION_LIMIT_REACHED` backpressure (ceiling `<=` host pool `8`, default `6`), safe `rootOf()`/`isLiveRoot` + `wrapForeignSafeGuard`, centralized zero-`steer()` invariant (`canSteerChild`/`assertCanSteerChild`/`safeSteerChild`), host-anchored module loading + `probeHostModuleIdentity()`, unified volatile unwrap for all **57** fields, HMR-safe registration + `disposeChildBounded`, `subscribeToolsChange`, and host-anchored projection publishing. `capabilities.js`/`curator.js` never import it (Option-B seam). | Host-contract adapter (leaf) | `controller.js`, `dispatch.js`, `index.js`, `tools.js`, `plan-advisor.js`, `models.js`, `schema.js` (shim), `activation-budget.js` (shim) |
| `activation-budget.js` *(0.6.0 Phase 1 · ADR-0009)* | Thin compatibility shim re-exporting `host-adapter.js` activation budgeter helpers (`createActivationBudget`, `withActivationBudget`, `isActivationLimitError`). | Pure shim / re-export | `controller.js`, `dispatch.js`, tests |
| `schema.js` | Backwards-compatible shim (ADR-0009): loaded `schemastery`/`z` singleton, `schemaAnchor`, `resolveAgentPresetScope(agent)` (`scopeParentOf(scopeOf(agent.ctx))`), and re-exports of every `host-adapter.js` locator (`resolveDshInstallRoots` uniting `schemaAnchor` profile dir with the real installed `@deepseek-ai/dsh` package roots for `DSH_PACKAGE_DEP_ROOTS`, ADR-0008) without installing anything. | Host module resolver (shim) | `capabilities.js`, `controller.js`, `models.js`, `tools.js`, `state.js`, `util.js` |
| `util.js` | Shared pure helpers: `token`, `clipText`, `printable`, `formatDuration`, `phaseLabel`, `kickoffMessageText` (code-first grounding before structured interviewing, ADR-0005), `createMissionMessage`, pool label formatting. | **100% pure** | All server modules |

---

## 3. Client Bundle Architecture (`client-src/` → `client.js`)

`client.js` is **generated** by `scripts/build-client.mjs` (concatenating `client-src/*.js` in lexicographic order inside `window.__ModuleLoader__.load({ id: '@local/dsh-mission-pilot', factory(require) { … } })`, zero bundler, zero dependencies, byte-stable). Always edit `client-src/` and run `npm run build:client && npm run check:client`; `test/client-build.test.js` fails on drift.

| Fragment | Responsibility |
|---|---|
| `client-src/00-runtime-and-i18n.js` | Lazy `require('@deepseek-ai/dsh-client-ui-primitives')`, plugin constants, `DEFAULTS` (**57** keys incl. `workerSoftWrapUpLeadMs`, `gateCommands`, `advisor*`), `GLOBAL_ADVANCED_INT_FIELDS` (incl. `advisorTimeoutMs` / `planCriticTimeoutMs`, `activationWaitTimeoutMs`), `PLANNING_DEPTH_MODES`, `ADVISOR_MODES` / `PLAN_CRITIC_MODES`, `PROJECT_OVERRIDE_KEYS` (exact **29**-key mirror of `ALLOWED_WORKSPACE_OVERRIDE_KEYS`), limits, and full `DICT_EN` / `DICT_VI` localization dictionaries (100% key parity enforced by `test/client.test.js`). |
| `client-src/10-i18n-helpers-and-styles.js` | Locale normalization/interpolation, `resolveMissionApiUrl` (document-relative `<base href>` / Electron URL helper), projection subscription hook (`useMissionProjection`), unique DOM ID helper, injected `FOCUS_CSS` (`.mp-control`, `.mp-drawer`, container queries `@container (min-width: 720px)` / `980px`, `.mp-markdown`, `@keyframes mp-dash-flow` / `mp-pulse-ring`, `.mp-cockpit-*`, `.mp-topo-*`, `.mp-dag-*`, `.mp-gantt-*`, `.mp-kpi-*`, `.mp-matrix-*`, `.mp-chart-*`), and shared style dictionary `S` using validated DSH `design-platform.css` tokens (`--dsw-*`, `--dsh-*`). |
| `client-src/20-shared-helpers.js` | Config form draft normalization (`toDraft`, `sameDraft`, `operations`, `buildWorkspaceOverrides` [automatically omitting non-project keys], `validateDraftEfforts`), mirrored `computePoolAllocation` / `poolPreview`, `useCatalog` (live `remote.session.modelCatalog()`), `useRoutePolicy` (`POST /api/mission-pilot/route-policy` with `credentials: 'same-origin'`), command execution (`executeMissionCommand`), board/artifact/subagent navigation helpers (`requestMissionBoardView` supporting `'board'`, `'plan'`, `'models'`). |
| `client-src/30-config-form.js` | `MissionForm` (Global Defaults with pointer to Right Sidebar `Models` tab), shared `MissionConfigFields` (reused by both `MissionForm` and Sidebar `MissionModelsPanel` with zero duplicated form logic), `RoleSection` (incl. `advisor` with `planCritic` compat), `PolicyBanner`, Worker Pool editor, Validation Budget section, and collapsible **Advanced** pane (shared core settings incl. `workerSoftWrapUpLeadMs` [`240_000` default], `gateCommands`, `advisorMode`, `maxAdvisorRounds`, `advisorLenses` + grouped Global-only sections via `renderGlobalIntGroup` hidden in Project scope). |
| `client-src/35-summary-and-badges.js` | Plugin row `Summary`, phase/status badges (incl. `taskStatusStyle('blocked')` warning pill and `'blocked'` in `isProblemTask`), v0.5.0–0.6.1 badge/formatter helpers (`stallState`, `stallReason`, `idleMs`, `sameModelAsWorker`, `reusedWorktree` Warm Retry, `salvageable`, finding severity badges), per-kind dual budget formatting in `validationMeta` (`S x/M · UT y/M` with legacy `Val used/max` fallback), pure progress helpers (`partitionKanbanTasks`, `computeTaskProgressSegments`, `computeMissionPhaseSteps`), `ElapsedTime` 1s ticker, `MarkdownText` wrapper (with raw fallback), artifact address encoding/fetching, `subagentChatAddress` / `openSubagentChat`, task filtering/duration/secondary-line helpers, token usage formatting (host-reported only). |
| `client-src/40-mission-dock.js` | `MissionDock` (`conversation.input.dock`, `order: 15`): live phase/progress/workers/budget strip (dual `S x/M · UT y/M` or legacy `Val used/max`), slim 3px segmented task progress bar (`done` / `running` / `problems`), compact badges for `stalledCount > 0`, `blockedTasksCount > 0`, and `planning` `pendingAskInFlight` (`Awaiting clarification`), live durations, 2-click confirm-guarded global Rescue, Pause/Resume, Plan/Board/`⚙ Models` shortcuts, dismissible completed-mission summary. |
| `client-src/50-artifact-tab.js` | `MissionArtifactTab` & `MissionArtifactTabTitle` (`dsh-resource://mission-pilot/...`): read-only viewer for `plan`, `plan_version`, `contract`, `tasks` (pretty-printed JSON), `knowledge`, and `report` with Refresh, Raw/Rendered toggle, Copy, and `updatedAt`. |
| `client-src/55-plan-and-agents.js` | `useLiveActivity` (polls `POST /api/mission-pilot/live-activity` only while jobs are active), `useChildSessionUsage`, `mergeActiveJobs`, `PlanningDiagnosticsPanel` (`planningState` incl. `'advising'`, `qualityWarnings`, blocked reason + resume copy, live `inFlightAdvisor`/`inFlightCritic` + Cancel button, settled `advisory`/`advisoryCritic` 5-block summary, shared by both `Board` in `planning` and `Plan`), `FinalizedPlanView` (incl. Interview & Advisory badges/blocks + `synthesized` assertion tag), `ActiveAgentsStrip` (live idle age, `stallState`/`stallReason` badge, `Warm Retry` indicator, single-click per-agent `Rescue(targetId)`), and `TaskDetailDrawer` (`task.blockInfo`, `task.scopeExpansions`, `task.salvageable`, `runHistory[].reusedWorktree`, active `stallReason` + per-agent `Rescue`). |
| `client-src/58-models-and-doctor.js` *(0.4.3 / 0.4.5)* | `sanitizeWorkspaceId`, `useActiveSessionId` (`uiSession.adapter.current` fallback), `useActiveWorkspaceId` (`workspaces.list`/`sessions`/`uiWorkspace`), `fetchWorkspaceConfig`, `useWorkspaceConfig` (`POST /api/mission-pilot/workspace-config` via `resolveMissionApiUrl` + `credentials: 'same-origin'`, JSON-first error parsing distinguishing `mission-workspace-config/no-workspace` from missing-route 404, bounded hydration auto-reprobe), `MissionModelsPanel` (`This Project (<workspaceName>)` vs `Global Default` scope switcher, Retry + Open Global Default on structured errors, minimal-diff save, Reset to Global Defaults, active-mission wave notice), `EnvironmentDoctorCard` (OS/arch, `gitState`, `shellTool`, `fsFallbackActive`, Copy `installHint`, Re-check with `force: true`), and dismissible `EnvironmentAlertBanner`. |
| `client-src/60-mission-board.js` | `MissionBoardTab` & `MissionBoardTabTitle`: right-sidebar shell with 3-way segmented toggle (`[ Board \| Plan \| Models ]` when a plan exists; `[ Board \| Models ]` during `planning` & empty pre-mission state preserving `data-mission-board="empty"`), quick **Cockpit** (`openMissionCockpit`) and native **Pop out / Dock** (`sidebarRight.float` / `sidebarRight.dock`, ADR-0016) header controls, header 4-stage Phase Stepper, segmented task progress bar, clickable Milestone Progress Strip, `EnvironmentAlertBanner` on `Board` (only on `warn`/`error`), always-visible Planning Governance summary bar + `PlanningDiagnosticsPanel` during `phase === 'planning'`, targeted `onRescue(targetId)` dispatching `/mission rescue <targetId>`, Milestone cards with progress bars & per-kind budget badges, Validation section rendering side-by-side Dual-Validator cards (`Scrutiny` + `User Testing` with direct chat links), `lastValidation.hostGate`, `findings[]` (`P0_CONTRACT`/`P1_REGRESSION`/`P2_EDGE_NOTE`), `blockerLedger` + `scopeDriftWarning`/`scopeDriftReasons`, `adversarialChecks` & `sameModelAsWorker`, search (incl. persona slug/name), milestone & 5 status filters + additive `Kanban` toggle & 4-column board (`Pending` \| `Running` \| `Problems` \| `Done`), collapsible sections, responsive `TaskDetailDrawer` (`salvageable`), and bounded `boardShell` + `boardScroll` across all views. |
| `client-src/62-mission-topology.js` *(0.6.1+ · ADR-0016)* | `buildMissionTopologyModel` + `MissionTopologyGraph`: zero-dependency phase-adaptive 4-column SVG orchestration graph (Lead Architect → Planning Scouts/Advisor or Active Workers → Integration Hub / Plan Review → Host Gate / Scrutiny / User Testing) with animated `mp-topo-edge-flow` Bezier links driven by RAM `recentEvents`, health halos, wrap-up countdown ring, live tool pills, and live pulse feed with targeted `Chat`/`Rescue` buttons. |
| `client-src/63-mission-dag-gantt.js` *(0.6.1+ · ADR-0016)* | `computeTaskDagLayout` (cycle-safe topological depth, critical path analyzer, milestone swimlanes), `MissionDagGraph`, `buildMissionTimelineLanes`, and `MissionGanttTimeline`: dependency DAG + critical path visualization and execution Gantt timeline with amber `T - 240s` wrap-up and red deadline markers, retry/Warm Retry indicators, and click-to-inspect. |
| `client-src/64-mission-analytics.js` *(0.6.1+ · ADR-0016)* | `buildAssertionMatrixModel`, `buildBlockerConvergenceSeries`, `buildExecutiveKpiModel`, `MissionExecutiveHud` (4-card KPI grid: completion ring, dual Scrutiny/User Testing radial budget gauges, activation pool bar + route mix, Context Shield using Rule R4 Host-reported tokens only), and `MissionQualityPanel` (interactive Contract Assertion × Verifier heatmap matrix + Blocker Convergence SVG burn-down chart). |
| `client-src/65-structured-output-tail.js` | `MissionStructuredOutputTail` (`conversation.chat.turnTail` slot): extracts `structured_output` tool results via `useChat().nodes.turnDataSource(turn, 'tool-call')` (with snapshot fallback), strictly scopes to Mission Pilot Plan Advisor / Plan Critic / Validator subagents, and renders formatted Verdict/Summary/Assertions/Findings/Advisor blocks + Copy & Raw JSON toggle outside DSH's `"Completed in ..."` fold. |
| `client-src/66-mission-cockpit-view.js` *(0.6.1+ · ADR-0016)* | `MissionControlView` (`conversation.view` slot, `id: 'mission-control'`, `order: 20`) + `openMissionCockpit` / `normalizeCockpitSubview`: full-width visual cockpit (`data-conversation-composer-overlay=""`, bounded scrollport with composer clearance padding) combining 5 sub-views (`Overview`, `Topology`, `DAG & Timeline`, `Quality & Matrix`, `Kanban`), live Pause/Resume + 2-click Rescue, Back to Chat, Open Sidebar Board, inline `TaskDetailDrawer`, and graceful empty state (`data-mission-cockpit="empty"`). |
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
- **`agent.ctx.systemPrompt.suppressRuntimeContext()` & Required Non-Inbox `mission:wrapup-notice` (ADR-0008 / ADR-0014)**: Called on isolated child subagents to drop non-required runtime contexts while preserving `required: true` contexts (`working-directory:current`, `subagent:identity`, `mission:wrapup-notice` at `order: 660` for `planning_critic`/`planning_advisor` and `validator_scrutiny`). Because `@deepseek-ai/dsh-subagent` (`attachStructuredRuntime`) forbids calling `structured_output` while `child.inbox.nextStep` or `nextTurn` is non-empty, Mission **NEVER** calls `childAgent.steer()` on `outputSchema` subagents (`planning_critic`/`planning_advisor`, `validator`) or `research` children — wrap-up guidance on both `planning_critic` (`12/18`) and `validator_scrutiny` (`50/85`) flows strictly through `mission:wrapup-notice` (`required: true`, refreshed by `SystemPrompt.refreshContext()` with zero inbox mutation).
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
- **`$DSH_HOME/storages/mission-pilot/` is the sole Source of Truth** for state, approvals, validation budgets, lockfiles, worktrees, planning research / clarifications / Advisory (`Plan Critic`) records (`mission/research.md`, capped at 192 KB), and artifact serving (`POST /api/mission-pilot/artifact` reads ONLY from `$DSH_HOME`, never from `<repo>/.mission/`).
- **`<repo>/.mission/` is a strict one-way, best-effort, non-blocking mirror** (see [ADR-0003](adr/0003-repo-mission-mirror.md)):
  - Never written during `planning` (unapproved drafts and `mission/research.md`, including `[user_clarifications]` and `[plan_critic]`, never pollute the repo — Rule R5).
  - Controlled by `repoMirrorMode` (`on-approve` default | `on-seal` | `off`) and bounded by `repoMirrorMaxKeep` (default `10`, clamped `1..50`).
  - Hidden from `git status` via `<git-common-dir>/info/exclude` (never mutates tracked `.gitignore`), listed in `DISPOSABLE_IGNORED_DIRS`, and write-protected against Workers/Validators by `guard.js`.
  - If `<repo>` is read-only or unavailable, mirror errors are logged and surfaced in `mission.repoMirror.error` without ever blocking execution, validation, or seal.

### 5.3 2-Tier Workspace → Global Configuration Resolution (`0.4.3`–`0.6.1` · ADR-0004, ADR-0005, ADR-0007, ADR-0014)
- **Global Defaults**: Stored in DSH Plugin Settings (`Plugins → Mission pilot → Configure`) and normalized via `models.js` (`Config`, `inspectConfig`, `normalizeConfig`, **57** total settings incl. `advisor`, `advisorMode`, `maxAdvisorRounds`, `advisorLenses`, `workerSoftWrapUpLeadMs`, `gateCommands`, `planningMcpGroups`, legacy `planCritic*` compat sync, and all **28** global-only Advanced settings incl. `advisorTimeoutMs` and `activationWaitTimeoutMs`).
- **Workspace Profiles**: Stored sparsely in `$DSH_HOME/storages/mission-pilot/workspace-profiles.json` (`{ version: 1, profiles: { [canonicalKey]: { workspaceRoot, updatedAt, overrides } } }`) via `workspace-config.js` (**29** override keys; all **28** global-only Advanced keys remain global-only) using `atomicWriteSyncSafe`, keyed by `normalizePathCrossPlatform(canonicalRoot)`. Never written inside `<repo>` (Rule R5).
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
    CritMod["plan-advisor.js + plan-critic.js\n• Unified Planning Advisory Stage 1"]
    Tools["tools.js (mission_* schemas)"]
    Guard["guard.js (Mission security invariants)"]
  end

  MissionCore -- "consumes pure APIs or optional\nctx.get('capabilityCurator')" --> FuturePlugin
```

**Seam invariants (MUST be preserved by all future PRs — Rule R11):**
1. Neither `capabilities.js` nor `curator.js` may import `controller.js`, `session-lifecycle.js`, `planning-orchestrator.js`, `watchdog.js`, `ports.js`, `plan-review.js`, `worker-runner.js`, `validation.js`, `worktree.js`, `integration.js`, `repo-mirror.js`, `projection.js`, `plan-advisor.js`, `plan-critic.js`, or `host-adapter.js` *(test-enforced in `test/phase3-decomposition.test.js`, ADR-0011)* *(importing pure/fs `platform.js` is clean and allowed; `host-adapter.js`/`plan-advisor.js`/`plan-critic.js` sit on the Mission side of the seam per ADR-0009/0010/0014 and are consumed only via `controller.js`)*.
2. All Mission-specific state mutations (recording `plan.capabilities`, appending `plan.capabilityGrants[]`, triggering `userQuestions.ask()` on Sensitive Groups, publishing projections) stay in `controller.js` / `plan-review.js`; `capabilities.js` and `curator.js` return pure descriptors/recommendations and composable `disposer()` functions.
3. Extraction to Option B will require moving `capabilities.js` + `curator.js` into `@local/dsh-capability-curator`, providing thin interface adapters for the remaining transitive leaf/utility dependencies (`dispatch.js`, `models.js`, `schema.js`, `util.js`), registering a `capabilityCurator` Cordis service, and making Mission Pilot delegate to `ctx.get('capabilityCurator')` with its built-in fallback.
