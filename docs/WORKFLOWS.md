# Mission Pilot Workflows (`0.6.0`)

End-to-end operational workflows and non-negotiable invariants for `@local/dsh-mission-pilot`. Companion to [ARCHITECTURE.md](ARCHITECTURE.md) and [FEATURE-REGISTRY.md](FEATURE-REGISTRY.md).

---

## 1. Adaptive Planning Workflow

Triggered by `/mission <objective>`, `/mission plan [--deep] <objective>`, or `/mission --deep <objective>`.

```mermaid
flowchart TD
  Start["/mission [--deep] <objective>"] --> Prep["Auto-Prep (commands.js + controller.js)\n• Merge 2-tier Workspace → Global config\n• Resolve planningDepth ('auto' | 'deep' / --deep)\n• Enable Agent Teams (if autoEnableTeams)\n• Switch Lead model (if lead route configured)\n• Attach synced Goal UI (non-destructive)\n• Build 0-token Repo Fingerprint (+ platform, gitState, fsFallback)\n• Apply lead_planning isolation + MISSION_PLANNING_POLICY"]
  Prep --> Triage{"Task Complexity /\n--deep or planningDepth='deep' /\ncapabilityCurator setting"}
  Triage -- "Trivial & inline" --> DirectScan["Lead direct read-only scan\n(read, glob, grep, mission_git_inspect,\nmission_catalog_search, mission_inspect_artifact,\nor mission_fs_inspect if admitted)"]
  Triage -- "Standard / Multi-domain / Deep" --> Research["Parallel mission_planning_research (1..3 readonly subagents)\n• capability_curator (tools/skills/332 Agency personas)\n• codebase_scout (5-section arch/callers/tests/risks/scopes)\n• web_researcher (4-section authoritative API/compat)\n• Persist full outputs → $DSH_HOME/.../mission/research.md"]
  Research --> Synthesize["Lead synthesizes evidence\n(6-Dimension Charter + Cross-Task Interface Contracts)"]
  DirectScan --> ClarifyCheck
  Synthesize --> ClarifyCheck{"5-Axis Ambiguity Check\n(Scope, Acceptance, Trade-offs,\nUX/Edge Cases, Constraints)"}
  ClarifyCheck -- "Open trade-offs" --> AskUser["Structured Leader Interviewer (ADR-0005)\n• 1–2 batched ask_user_question calls (1–4 options)\n• Sync pendingAskInFlight · onToolResult → research.md\n• Skip / ASK_CANCELLED → safe assumptions (no loops)\n• Blocked if inFlightReview (MISSION_PLANNING_REVIEW_LOCKED)"]
  ClarifyCheck -- "Locked spec" --> Propose
  AskUser --> Propose["mission_propose_plan\n• milestones & assertions (OBJ-AUTO-01 synthesized if\n  !deepPlanning && worktree >= 1 && assertions == 0)\n• clarifications ({ status, decisions, assumptions })\n• design_options, risks, capabilities, personas/skills\n• 5-part worktree descriptions + Interface Contracts"]
  Propose --> ValidatePlan["Plan Validation & Calibrated Plan Quality Gate\n(plan-review.js + contract.js evaluatePlanQuality)\n• Milestone DAG, assertion refs & write_scopes overlap\n• Quality Gate (deep + multi-worktree ≥2; 1-time research\n  nudge & 1-time interviewNudge; synthesized excluded)\n• Live model preflight & Hard-Denylist check"]
  ValidatePlan -- "Quality Gate rejected" --> RevisePlan["Return actionable issues to Lead\n(planningStats.qualityRetries++ · no Review Card yet)"]
  RevisePlan --> Propose
  ValidatePlan -- "Passed" --> CriticCheck{"deepPlanning &&\n(worktree >= 1 || tasks >= 3)?"}
  CriticCheck -- "Yes" --> PlanCritic["Adversarial Plan Critic (plan-critic.js · ADR-0010)\n• planCriticMode default advisory: card opens first, critic settles in background\n• Readonly planning_critic (240s unified deadline, 12/18 reads, zero steer())\n• passive mission:wrapup-notice hint; verdict → pendingReview + research.md\n• blocking mode = legacy pre-card; /mission critic [cancel]"]
  PlanCritic -- "REVISE & loops < cap" --> RevisePlan
  PlanCritic -- "APPROVE / cap / error fail-open" --> GitGate
  CriticCheck -- "No (auto mode / small readonly)" --> GitGate{"Any worktree task on\nno_git / unborn_head?"}
  GitGate -- "no_git_binary" --> GitErr["Abort with OS-specific\nGit install hint (winget / pkg)"]
  GitGate -- "no_git / unborn_head" --> BootAsk["userQuestions.ask (mission-git-bootstrap)\n1-Click Git Baseline Bootstrap?"]
  BootAsk -- "Cancel" --> BootCancel["Abort proposePlan\n(suggest readonly or manual git init)"]
  BootAsk -- "Confirm" --> BootRun["bootstrapGitBaseline(rootCwd)\ngit init (if needed) + commit --allow-empty\n(NEVER git add -A)"]
  BootRun --> ReviewCard
  GitGate -- "ready / readonly-only" --> ReviewCard["Native PlanReviewPanel\n(userQuestions intent='plan-review', reviewTimeoutMs;\nrenders Decisions/Assumptions & Critic findings)"]
  ReviewCard -- "Request changes / Timeout" --> Revise["Stay in phase='planning'\nLead re-inspects affected files/callers/tests\n& updates plan before re-proposing"]
  Revise --> Propose
  ReviewCard -- "Approve" --> Approved["Immutable Approval Binding\n• planHash (SHA-256) · approvedAt · planVersion++\n• phase = 'executing' (switch to MISSION_EXECUTION_POLICY\n  & lead_executing tools)\n• Save plan.md + plan-v<N>.md\n• Best-effort Agent Teams sync\n• Start <repo>/.mission/ mirror (if on-approve)"]
```

### Planning Invariants
1. **Strict planning lock, code-first grounding & phase-split policy (`0.4.5` / `0.5.0` / `0.5.1`)**: While `phase === 'planning'` (or `pendingReapproval === true`), `buildMissionPolicy` injects `MISSION_PLANNING_POLICY` (Code-First Grounding, 5-axis Leader Interviewer protocol, 6-Dimension Charter, 5-part `worktree` `task.description`), `<mission-state>` emits planning progress (`planningDepth`, `researchRuns`, `catalogSearches`, `researchArtifact`, `qualityRetries`, `clarificationsAsked`, `interviewDismissed`, `pendingAskInFlight`, `criticRuns`, `lastCritic`) without rushing Turn-1 `mission_propose_plan`, `buildRoleAllowlist('lead_planning')` restricts Lead to `MISSION_LEAD_PLANNING_TOOLS` + `core-read` + `web` + `mnemon-read` + vetted search/docs MCP tools (`READONLY_RESEARCH_MCP_GROUPS` + `planningMcpGroups`), and `checkPlanningTool` allows read-only `working_directory()` (empty/no `cd`) and read-only search MCP tools while denying every file mutation, shell execution, `working_directory({ cd })`, raw subagent spawn, execution tool, and concurrent `ask_user_question` when `inFlightReview === true` (`MISSION_PLANNING_REVIEW_LOCKED`, ADR-0005).
2. **Structured Leader Interviewer & `$DSH_HOME` `research.md` artifact (`0.4.2` / `0.4.5` / `0.5.0`)**: Lead grounds itself in repo code (or runs `mission_planning_research` in `deep` mode) *before* interviewing the user in 1–2 batched `ask_user_question` calls. `planning-orchestrator.js` (wired by `controller.js`, ADR-0011) sets `plan.pendingAskInFlight = true` synchronously in `checkToolGuard` (zero async `tools/pre-execute` waterfall, Rule R6) and intercepts Lead `ask_user_question` in `onToolResult` before the child-only branch (ignoring `MISSION_*` denials and `timed`-mode `{ pending: true }`), recording `clarificationsAsked`, `interviewDismissed` (`ASK_CANCELLED`), and structured `lastClarifications` while appending `[user_clarifications]` to `$DSH_HOME/.../mission/research.md` (`MAX_RESEARCH_BYTES = 192 KB`, never written to `<repo>/.mission/` during `planning`, Rule R5). Skipped items (`{ selected: [] }`) adopt safe defaults recorded in `clarifications.assumptions[]` and never loop.
3. **Read-only research ceiling (`mission_planning_research`)**: Admitted to Lead **only** in `phase === 'planning'`, spawns `1..maxResearchAgents` (`1..3`, default `3`) parallel strictly read-only subagents (`capability_curator` [auditing installed `mcp:*` groups, skills & personas], `codebase_scout`, `web_researcher` [with vetted search/docs MCP tools via `resolvePlanningResearchMcpTools`]; `300s` default configurable via `planningResearchTimeoutMs` with **no** `softTimer` `steer()`, **no** `defineTool.timeoutMs` cap, `maxResearchSummaryChars` default `6_000`, Worker Pool routing + failover) with tight per-role `tools.restrict` allowlists (`capability_curator`, `codebase_scout` [omitting `mission_git_inspect` when `!isGitReady`], `web_researcher`).
4. **Calibrated Plan Quality Gate & baseline assertion synthesis (`0.4.5` / `0.5.0`)**: `evaluatePlanQuality` (`contract.js`) runs before Plan Critic and `userQuestions.ask()`:
   - Small `readonly`-only and single-worktree standard (`!deepPlanning`) plans pass with zero friction, while `normalizePlanContract` automatically synthesizes required baseline assertion `OBJ-AUTO-01` (`synthesized: true`) whenever `!deepPlanning && worktreeTasks.length >= 1 && validationContract.length === 0` so code-mutating plans never validate with an empty contract (ADR-0007).
   - Deep plans (`--deep` or `planningDepth: 'deep'`): one-time non-deadlocking `mission_planning_research` nudge (`worktreeTasks >= 1 && researchRuns === 0 && !qualityNudged`) and one-time non-deadlocking `interviewNudge` (`(worktreeTasks >= 1 || tasks >= 3) && hasUserQuestions && clarificationsAsked === 0 && !clarifications?.status && !interviewNudged && !interviewDismissed`); requires Lead-declared `assertions >= 1` (excluding `synthesized: true`, with `>= 1` non-empty `verifyHint`) when `worktreeTasks >= 1`, `risks >= 1`, `designOptions >= 2` (with `>= 1` `chosen: true`), and `worktree` descriptions `>= 120` chars (`PLAN_QUALITY_MIN_DESC_DEEP`).
   - Standard multi-worktree plans (`!deepPlanning && worktreeTasks >= 2`): requires Lead-declared `assertions >= 1`, `risks >= 1`, and `worktree` descriptions `>= 80` chars (`PLAN_QUALITY_MIN_DESC_STANDARD`).
5. **Adversarial Plan Critic (`0.5.0` / `0.5.1` / `0.5.2` · ADR-0005, ADR-0008; v0.6.0 Phase 2 · ADR-0010)**: Runs in **`deep` mode** when `plan.deepPlanning && (worktreeTasks.length >= 1 || tasks.length >= 3)` (`auto` mode skips the automatic critic), *after* `evaluatePlanQuality` passes. Placement follows `planCriticMode` (default `advisory`): a durable `pendingReview` is created and `PlanReviewPanel` opens **immediately**; the critic then runs in the background (never awaited, cancelable via `/mission critic cancel` / `cancelInFlightCritic`) and attaches its verdict to `pendingReview.advisoryCritic`, `planningStats.lastCritic`, and `research.md`. `blocking` keeps the legacy pre-card placement with `effectiveBlockingCriticRounds`; `on_demand` runs only via `/mission critic`; `off` never runs:
   - Spawns strictly read-only role `planning_critic` (`read`, `glob`, `grep`, `working_directory`, `structured_output`, `mnemon_recall`, `mnemon_document_search`, conditional `mission_git_inspect`/`mission_fs_inspect`; excludes `mission_inspect_artifact`, `ask_user_question`, write/shell, and Hard-Denylist tools) under `requireGuardForReadonly` + `checkReadonlyTool` (including profile + real `@deepseek-ai/dsh` `readonlyDepRoots`), route failover `planCritic ?? scrutinyValidator ?? validator → workerPool[0..N] → lead`, `planCriticTimeoutMs` (`240s` default) + **runtime read-budget (`12` soft via non-inbox `mission:wrapup-notice` `required: true` / `18` hard guard `MISSION_CRITIC_READ_BUDGET_EXCEEDED`)** + zero `steer()` calls + `transientMaxRetries` (`2` default).
   - Caches by `computeCriticInputHash` (planHash, title, summary, designOptions, risks, capabilities, clarifications), tracks execution under `plan.inFlightCritic`, returns non-error structured `{ status: 'revise', approved: false }` up to configurable `maxPlanCriticRounds` (`0..5`, default `0` since v0.6.0 Phase 0), fails open with visible warnings in `PlanReviewPanel` on loop cap or transient error/timeout, appends `[plan_critic]` to `$DSH_HOME/.../mission/research.md`, verifies `usable`/`generation`/`epoch` post-await, and releases `inFlightReview` / `inFlightCritic` in `finally`.
6. **Zero repo pollution before approval & immutable approval binding**: `<repo>/.mission/` is NEVER created or written while `phase === 'planning'` (including `research.md`). `planHash` hashes canonical objective, milestones, validation contract assertions, and tasks; editing the Mission objective via Goal UI revokes approval (`pendingReapproval = true`). Legacy `/mission start` and `/mission confirm` remain retired.

---

## 2. Execution, Early Escalation, Warm Retry & Capability Provisioning Workflow (`0.5.0`)

```mermaid
flowchart TD
  Dispatch["Lead calls mission_dispatch\n({ task_ids?, limit?, retry_notes?, reset_worktree?,\n  inherit_retry_context?, expand_write_scopes? })"] --> Gate["Admission Gates\n• Approved & !pendingReapproval & !paused\n• Milestone progression & isTaskResolved(blocked_by)\n• expand_write_scopes: blocked needs_scope + findOverlaps\n• running < maxWorkers"]
  Gate --> Route["Worker Pool Scheduler (pool.js)\nweighted (Largest Remainder) or priority quota\nSkip weight=0 & degraded tiers"]
  Route --> WT{"task.mode"}
  WT -- "readonly" --> ReadonlyPrep["Workspace CWD (no Git worktree)\nFail-closed if tools.guard absent\nextraAllowedTools: ['mission_worker_escalate']"]
  WT -- "worktree" --> WtPrep["ensureTaskWorktree (worktree.js)\nLinked worktree branched from integrated HEAD\n(reused for Warm Retry unless reset_worktree=true)"]
  WtPrep --> WarmCheck{"Reused worktree &\ninherit_retry_context !== false?"}
  WarmCheck -- "Yes" --> WarmCtx["Artifact-Hydrated Warm Retry (ADR-0006)\nHydrate ≤8 KB: gitSummary + git diff --stat +\nreadWorkerReportExcerpt + lastValidation.blockers +\nfailed assertions (fresh childId, 0 budget cost)"]
  WarmCheck -- "No" --> PreAlloc
  ReadonlyPrep & WarmCtx --> PreAlloc["Pre-allocate fresh childId & register\nisolation profile + Agency persona"]
  PreAlloc --> Spawn["subagents.startActivation (delivery: 'caller')"]
  Spawn --> Hook["agent/created hook (BEFORE Turn 1)\n1. tools.restrict({ allow: intersected })\n2. system-prompt/assemble filter + suppressRuntimeContext\n3. Approved skills + Agency persona (≤6000 chars)\n4. Attach RAM Stall Watchdog hooks (assistant-stream, status)"]
  Hook --> Run["Worker executes\n• tools.guard enforces path/scope/runtime safety\n• RAM Tier-2 telemetry + Stall Watchdog (15s unref interval)\n• Stage 1 non-shell steer / Stage 2 stalled + targeted rescue\n• Soft steer() wrap-up at max(80%, T-120s)"]
  Run --> Outcome{"Outcome"}
  Outcome -- "Blocked (mission_worker_escalate)" --> EscalateBlk["Early Blocked Settlement (ADR-0006)\n• Reject Hard-Denylist · stash RAM · exec.concludeTurn()\n• Preserve commits/dirty files · [BLOCKED — ESCALATED] report\n• task.status='blocked' + blockInfo\n• Await lockReleasePromise → immediate Lead wake"]
  EscalateBlk --> Unblock["Lead Remediation\n• needs_capability → mission_grant_capabilities\n• needs_scope → expand_write_scopes or supersedes_task_ids\n• ambiguous_contract → clarify & re-dispatch Warm Retry"]
  Unblock --> Dispatch
  Outcome -- "Need mid-run capability" --> GrantFlow["Emergency Valve (mission_grant_capabilities)\n1. Reject Hard-Denylist & readonly write-ban\n2. Sensitive Groups gate via userQuestions.ask()\n3. Update restrict() + capabilityGrants[] + .mission/"]
  Outcome -- "Settled" --> Settle["Single-Shot Settlement (claimTerminalSettlement)\n• Write worker-<taskId>-a<attempt>.md\n• Update task status/gitSummary/runHistory (reusedWorktree)\n• Await lockReleasePromise · coalesce Lead wake · syncGoalDisarm"]
```

### Execution, Escalation & Watchdog Invariants
1. **Dual-layer isolation**: `tools.restrict({ allow })` shrinks the tool schema visible to the LLM (eliminating ~120+ irrelevant tools and ~22 KB `<available_skills>` when `skill` is excluded), while `tools.guard` enforces hard security boundaries synchronously on every call.
2. **Role-specific isolation profiles**:
   - **Lead**: When `toolIsolation === 'strict'`, `lead_planning` restricts Lead to `MISSION_LEAD_PLANNING_TOOLS` + `core-read` + `web` + `mnemon-read` (hiding execution-only tools during `planning`), then `lead_executing` switches to `MISSION_LEAD_TOOLS` (`mission-lead`) + `core-read` + `mnemon-core` (when Mnemon enabled) + plan-approved safe groups (plus `ask_user_question`) alongside `MISSION_EXECUTION_POLICY`. Restored unconditionally on seal, clear, cancel, or dispose.
   - **Worktree Worker**: `core-read` + `core-dev` + `mnemon-read` + `mission_worker_escalate` + task/plan-approved `toolGroups`/`skills` + Agency persona overlay.
   - **Readonly Worker**: Strict `READONLY_ALLOWED_TOOLS` subset + `mnemon-read` + `mission_worker_escalate` (admitted strictly via `extraAllowedTools`, never in shared `READONLY_ALLOWED_TOOLS`).
   - **Scrutiny Validator / `planning_critic`**: Strict `READONLY_ALLOWED_TOOLS` subset + `mnemon-read` (never `mission_worker_escalate`, write, shell, or delegation tools); `mission_git_inspect` excluded when `!isGitReady`.
   - **User Testing Validator**: Read-only tools + bounded `bash`/`pwsh` (`checkUserTestingTool` PowerShell/POSIX scanner + `realpath.native` Windows 8.3 containment) **only** when running inside an isolated `integrationWorktree` (`allowShell: true`); on non-Git or readonly-only Missions (`allowShell: false`), shell tools are hidden and blocked fail-closed (Rule R10).
   - **Mission-scoped read-only DSH spill reads (`0.4.4`)** & **anti-blinding safety (`capabilities.js`)** remain intact.
3. **Artifact-Hydrated Warm Retry (`0.5.0` · ADR-0006)**: Always allocates a fresh `childId` (`delivery: 'caller'`, avoiding DSH `DUPLICATE_CHILD` / `restoreTarget()` limits) while reusing the task worktree (`reset_worktree: false`, `inherit_retry_context !== false`), automatically hydrating bounded `≤ 8 KB` context (`summarizeWorktreeState`, `git diff --stat`, path-contained `$DSH_HOME` `readWorkerReportExcerpt`, `lastValidation.blockers`, failed assertions, and prior `out_of_scope`/`conflict` warnings) within `MAX_DISPATCH_PROMPT_CHARS = 64_000`, recording `runHistory[].reusedWorktree`, and consuming **zero** ADR-0001 validation budget (Rule R9).
4. **Early Escalation (`mission_worker_escalate`), `'blocked'` State & `expand_write_scopes` (`0.5.0` · ADR-0006)**:
   - `mission_worker_escalate` is strictly Worker-only (`when: !isMissionLead && isMissionWorkerChild`), enforces Hard-Denylist (`checkEscalationCapabilities`, Rule R2), stores payload in RAM (`pendingChildEscalations`), and invokes `exec.concludeTurn()` to end the Worker turn in one step.
   - Settlement checks `consumeChildEscalation(childId)` inside `claimTerminalSettlement` **before** `okRun`/`checkTaskScopeDiff`/`noChanges`, writes `# [BLOCKED — ESCALATED] Worker report`, preserves commits/dirty files on disk, awaits `job.lockReleasePromise`, and wakes Lead immediately (`immediate: true`).
   - Lead may expand scopes via `mission_dispatch({ task_ids: [id], expand_write_scopes })` strictly for a `'blocked'` `needs_scope` task when `findOverlaps` against all non-superseded siblings is clean (deferring `scopeExpansions`/`planHash`/milestone invalidation/`plan.md`/`persist` until spawn succeeds, with full atomic rollback on spawn or persist failure), or supersede via `mission_add_fix_tasks({ supersedes_task_ids })`.
5. **Zero-LLM RAM Stall Watchdog & Targeted Rescue (`0.5.0` · ADR-0007)**:
   - Pure-RAM (`watchdog.js`, ADR-0011) `agent/assistant-stream` (`lastStreamAt`, `streamFramesCount`, zero chunk text), `agent/status`, and `repeatErrorStreak` tracking writes **0 bytes** to `session.v4.jsonl` (Rule R6) and runs one `unref()`ed `15_000` ms interval only while `missionChildren.size > 0`.
   - Configurable phase-aware thresholds (defaults `90s`/`180s` `stallThresholdIdleMs`, `180s`/`360s` `stallThresholdShellMs`, `60s`/`120s` `stallThresholdToolMs`, `>= 5` `stallRepeatErrorStreak` consecutive failing/denied identical tool calls) exempt non-`running`, `paused`, `inFlightReview`, and `grantPromptInFlight` states. Stage 1 sends at most 1 non-shell cooperative `steer()` **strictly for `worker` children** (since v0.6.0 Phase 0 planning children (`planning_critic`/`research`) receive NO Stage-1 intervention at all and `validator` logs telemetry only (centralized `canSteerChild` zero-steer guard, ADR-0008)); Stage 2 flags `stalled` in `live-activity` and never auto-kills under default `stallAutoAbortMs = 0` (opt-in global-only `stallAutoAbortMs > 0` aborts cleanly). `/mission rescue [taskId|runId]` interrupts only the targeted job while leaving healthy parallel siblings running.
6. **Hard-Denylist, Tier Failover, Wake Coalescing & Single-Shot Settlement**: Hard-Denylist tools (`subagent`, `subagent_fork`, `workflow`, `interrupt_agent`, `plugin_manager`, `summon_expert*`, `team_task_*`, `*_goal`, `undo_*`) are never grantable; transient upstream retries (`524`/`502`/`503`/`504`/`429`, configurable via `transientMaxRetries` default `2`) stay bounded without degrading pool tiers; `claimTerminalSettlement` arbitrates timeout vs. escalation vs. settlement; `agent.inbox.remove` coalesces unread Lead wakes; `syncGoalDisarm` prevents idle Goal loops; Validators use clean `0.4.6` hard timeouts (`validatorTimeoutMs`) with **zero** soft wrap-up `steer()` so `outputSchema` `structured_output` never collides with pending inbox messages (ADR-0008).

---

## 3. Integration, Adversarial Validation, Recovery & Seal Workflow (`0.5.0`)

```mermaid
flowchart TD
  DoneWorkers["All milestone tasks resolved via isTaskResolved\n(runningJobs == 0 · zero unresolved 'blocked' tasks)"] --> IntCall["Lead calls mission_integrate"]
  IntCall --> Topo["Serial topological merge (blocked_by order)\ninto mission/<slug>/integration worktree\n(skip superseded tasks · Lead checkout NEVER touched)"]
  Topo --> ScopeCheck["Net-diff write_scopes check\ngit diff --name-status -M -C base..head"]
  ScopeCheck -- "Violation" --> OOS["Mark task out_of_scope\nHold out of integration · block validation"]
  ScopeCheck -- "Clean" --> Merge{"git merge --ff-only\nelse --no-ff"}
  Merge -- "Conflict" --> Conflict["git merge --abort immediately\nPreserve Worker branch/worktree\nSurface conflictFiles"]
  Merge -- "Merged" --> Merged["Advance integrationHead\n(next dependent tasks branch from here)"]

  OOS & Conflict --> Recover["Recovery Paths (no Mission restart)\n• Warm Retry (or reset_worktree: true)\n• Or mission_add_fix_tasks with supersedes_task_ids\n  (replacing failed/blocked/out_of_scope/conflict task)"]
  Recover --> DoneWorkers

  Merged --> ValCall["Lead calls mission_validate\n(candidate_report or contained report_path;\nOBJ-AUTO-01 guarantees ≥1 assertion on worktree plans)"]
  ValCall --> Reserve["Write-ahead ADR-0001 Budget Reservation\n1 attempt reserved in active bucket\n(milestoneId | __final__ | __mission__)"]
  Reserve --> Scrutiny["Stage 1: Adversarial Scrutiny (readonly · ADR-0007)\nDiff Integrity Audit (or non-Git direct inspection),\nContract/Callers, Edge Paths, adversarial_checks[]\n(+ INDEPENDENCE WARNING if validatorSameAsWorker)"]
  Scrutiny -- "RETRY / ERROR" --> SkipUT["Skip User Testing (save tokens)\n(unless validator_kind='user_testing')"]
  Scrutiny -- "PASS / PASS_WITH_NOTES" --> UTCheck{"validatorMode == 'dual'?"}
  UTCheck -- "single" --> Receipt
  UTCheck -- "dual" --> UserTest["Stage 2: Adversarial User Testing (black-box · ADR-0007)\nIsolated integration worktree: tests + ≥1 negative/boundary probe\nPost-run git status --porcelain check"]
  UserTest -- "Tracked mutation" --> Restore["Restore worktree to validated HEAD\nFail closed → RETRY"]
  UserTest -- "PASS / PASS_WITH_NOTES" --> Receipt["Fail-Closed Evaluator (contract.js + validation.js)\nReject missing/failing/empty/tautological evidence → RETRY\nRecord adversarialChecks & sameModelAsWorker\nBind validatedHeadSha + validatedPlanHash"]

  SkipUT & Restore --> FixOrEsc{"Budget exhausted\nin blocking bucket?"}
  FixOrEsc -- "No" --> FixTasks["Lead calls mission_add_fix_tasks (or Warm Retry dispatch)\n(bound to failing assertion_ids, ≤32 total)\nResets milestone receipt → dispatch → re-validate"]
  FixTasks --> DoneWorkers
  FixOrEsc -- "Yes" --> Escalate["Lead calls mission_complete → Escalation Card\n• Seal with warning\n• Grant 1 extra round (absolute ceiling)\n• Pause"]

  Receipt --> MoreM{"More milestones or\ncumulative final needed?"}
  MoreM -- "Yes" --> DoneWorkers
  MoreM -- "All tasks isTaskResolved &\nall required assertions PASS" --> Seal["Lead calls mission_complete\n• Remove clean/merged worktrees (preserve unmerged/unknownIgnored)\n• Remove integration checkout, keep integration branch ref\n• Complete synced Goal UI & restore Lead tools.restrict\n• Write summary.md & final <repo>/.mission/ mirror\n• Emit exact git merge <integration-branch> handoff"]
```

### Integration, Validation & Recovery Invariants
1. **Net-diff `write_scopes` enforcement & `isTaskResolved` consistency (ADR-0006)**: Scope enforcement checks the net range diff (`git diff --name-status -M -C -z base..head`). Pure cycle-safe `isTaskResolved` governs `milestoneProgress`, `defaultValidationMilestoneId`, `readyTasksOf`, `dispatchTasks`, `integrateTaskSet` (marking superseded `'blocked'` tasks `superseded`), `validateMission`, and `completeMission` (blocking seal while any unresolved `'blocked'` task remains).
2. **Clean recovery without Mission restart**:
   - `mission_dispatch({ task_ids })` runs Artifact-Hydrated Warm Retry on reused worktrees (or `reset_worktree: true` to wipe clean), and accepts `expand_write_scopes` for conflict-free `'blocked'` `needs_scope` tasks.
   - `mission_add_fix_tasks` excludes `supersedes_task_ids` (including `'blocked'` tasks) before `findOverlaps` so fix tasks never self-conflict on `write_scopes`.
3. **Adversarial Verifier Hardening (`0.5.0` · ADR-0007)**:
   - Code-mutating standard plans without explicit assertions automatically receive synthesized baseline assertion `OBJ-AUTO-01` (`synthesized: true`), closing the zero-assertion validation bypass.
   - Scrutiny audits `git diff` for deleted/skipped/weakened tests, loosened constants/timeouts, stubbed paths, or swallowed `catch {}` (or performs Direct File & Test Inspection without `mission_git_inspect` when non-Git); User Testing runs existing tests plus `≥ 1` negative/boundary probe in isolated worktrees while tracked files remain immutable (Rule R10).
   - `VALIDATOR_OUTPUT_SCHEMA` adds `adversarial_checks[]` (backward-compatible parser), `validatorSameAsWorker === true` triggers `[INDEPENDENCE WARNING — STRICT FALSIFICATION]` (`≥ 2` checks, `sameModelAsWorker: true`), `isTautologicalAssertionEvidence` fails closed to `'RETRY'` on empty/rubber-stamp/description-echoing evidence, and `validator-r<R>-a<A>.md` renders `## Adversarial Checks`.
4. **Dual validation lock, Windows junctions, non-Git adaptation & accurate abort attribution**: `validatingStarting` stays held across the Scrutiny → User Testing handoff; `ensureIntegrationNodeModules` uses unprivileged `'junction'` on `win32`; Stall Watchdog auto-abort (`stallAutoAbortMs > 0`) and `/mission rescue` pass explicit `{ stopReason, summaryText, blocker }` via `job.onTimeout(override)` so `lastValidation` records the exact cause instead of a false timeout message while still booking `ERROR` per ADR-0001.
5. **Per-milestone validation budget (ADR-0001) & cumulative final acceptance**: Each `mission_validate` reserves 1 write-ahead attempt in the active bucket (`<milestoneId>`, `__final__`, or `__mission__`). Bounded transient upstream retries reuse that reserved attempt; Warm Retry never touches validation budget; terminal `ERROR`/timeout/watchdog-abort consumes the attempt but not a verdict round; diagnostic runs (`allow_unmerged: true`) never mint receipts; `mission_complete` verifies every required assertion passed on the latest `integrationHead` and current `planHash`.

---

## 4. Environment Doctor, Non-Git Bootstrap & Per-Project Config Workflows (`0.4.3` / `0.4.5`)

```mermaid
flowchart TD
  subgraph DoctorFlow["Environment Doctor & FS Inspect Fallback (platform.js + tools.js)"]
    Trigger["/mission doctor · npm run doctor\nSidebar Models Re-check · Auto-probe (60s cache)"] --> Probe["runEnvironmentDoctor(ctx, { cwd, platform, force })\n• git ≥ 2.36 + core.longpaths (win32)\n• shell (pwsh / bash)\n• live fs_tools (read/write/edit/glob/grep)\n• @vscode/ripgrep + system rg\n• workspace_git (gitState)"]
    Probe --> Health{"overall / needsFsFallback"}
    Health -- "Healthy (needsFsFallback=false)\n& fsInspectFallback='auto'" --> ZeroTok["mission_fs_inspect HIDDEN\n(0 prompt token overhead)"]
    Health -- "Degraded (needsFsFallback=true)\nor fsInspectFallback='always'" --> AdmitFS["Admit mission_fs_inspect via when()\nPure-Node list/glob/grep/read (≤32 KB)\nOptional rg --no-config · guard.js containment"]
    Health -- "warn / error" --> Banner["Surface OS installHint (e.g. winget)\nin /mission doctor, Models card & Board banner"]
  end

  subgraph WsCfgFlow["2-Tier Workspace → Global Config (workspace-config.js + index.js)"]
    Sidebar["Right Sidebar [ Board | Plan | Models ]\n(available pre-mission & active)\nuiSession fallback + sanitized workspaceId\nScope: This Project vs Global Default"] --> Route["POST /api/mission-pilot/workspace-config\n(credentials: same-origin · resolveMissionApiUrl)\nknownSessions OR Host-verified workspaceId\nasync resolveSessionWorkspaceRoot (never client path)"]
    Route --> Store["$DSH_HOME/storages/mission-pilot/\nworkspace-profiles.json\n(atomicWriteSyncSafe · 23 override keys · zero repo files)"]
    Store --> Merge["controller.js safeConfigSnapshot(agentOrCwd)\nmergeWorkspaceConfig(globalConfig, workspaceOverrides)"]
    Merge --> Runtime["Applies immediately to plan-review,\nworker-runner, validation, commands & capabilities\n(Global Plugin Settings untouched)"]
  end
```

### Cross-Platform, Non-Git & Workspace Config Invariants
1. **Zero token tax on healthy hosts**: Under default `fsInspectFallback: 'auto'`, `mission_fs_inspect` is gated by `when: ({ agent }) => control.shouldAdmitFsInspect(agent)` and omitted from tool schemas whenever Environment Doctor reports `needsFsFallback === false`.
2. **Confirmed empty-baseline Git bootstrap**: `bootstrapGitBaseline(cwd)` runs ONLY after user approval on `userQuestions.ask()` (`mission-git-bootstrap`) and executes `git init` (when `no_git`) followed by `git -c user.name="DSH Mission" -c user.email="mission@local" commit --allow-empty -m "chore: initial baseline before mission"`. It **never** calls `git add -A`.
3. **Clean non-Git degradation**: Outside a ready Git repository (`no_git`, `unborn_head`, `no_git_binary`), `mission_git_inspect` is hidden from Workers/Validators, Validator prompts instruct direct workspace inspection, and direct calls to `mission_git_inspect` return structured non-error JSON `{ ok: false, gitAvailable: false, gitState, hint }`.
4. **Workspace isolation without repo pollution (`0.4.3` / `0.4.5`)**: `POST /api/mission-pilot/workspace-config` never trusts a client-supplied filesystem path; it derives `workspaceRoot` strictly server-side via async `resolveSessionWorkspaceRoot` (`session.header.cwd`, `sessionPersistence.stat`, `workspaceRegistry.get(workspaceId)` / `list()` session ownership, plan cwd, or server `defaultDirectory`), keys profiles via `normalizePathCrossPlatform(canonicalRoot)`, and persists exclusively under `$DSH_HOME/storages/mission-pilot/workspace-profiles.json`. The WebUI sends `credentials: 'same-origin'` and parses JSON error codes before marking `unavailable: true`, so structured `mission-workspace-config/no-workspace` responses show Retry without locking out **`This Project`**.

---

## 5. Release, Verification & Rollback Workflow

Standard deployment procedure on the DSH host (`/mnt/data/dsh-mission-pilot` → `/root/.dsh/bundles/` → `dsh-web.service`):

```mermaid
flowchart LR
  Code["1. Implement on branch\nfeat/mission-pilot-<ver>\n(baseline tag v<prev>-baseline)"] --> Build["2. Build & Verify Client\nnpm run build:client\nnpm run check:client"]
  Build --> Test["3. Full Automated Suite & Doctor\nnpm test (100% PASS)\nnpm run doctor"]
  Test --> Trial["4. Live Smoke Check\nmission-trial session\n(plan → isolate → dispatch → validate → seal)"]
  Trial --> Bundle["5. Package Versioned Bundle\n/root/.dsh/bundles/dsh-mission-pilot-<ver>\n(keep previous version directory intact!)"]
  Bundle --> Profile["6. Update web Profile\n/root/.dsh/profiles/web/package.json\n→ file:/root/.dsh/bundles/dsh-mission-pilot-<ver>\nnpm install / link check"]
  Profile --> Restart["7. Restart Service\nsystemctl restart dsh-web.service\nVerify health & zero startup errors"]
  Restart -- "Regression detected" --> Rollback["Instant Rollback\n1. Repoint web profile → dsh-mission-pilot-<prev>\n2. systemctl restart dsh-web.service\n3. git checkout v<prev>-baseline (if needed)"]
```

### Release & Rollback Checklist
1. **Client sync, tests & environment diagnostics**:
   ```bash
   cd /mnt/data/dsh-mission-pilot
   npm run build:client && npm run check:client && npm test && npm run doctor
   ```
2. **Pre-packaging sanity checks**:
   - Confirm `package.json` `version` matches the target release and every runtime `.js` module is listed in both `exports` and `files`.
   - Confirm `@deepseek-ai/dsh-client-ui-primitives` is **NOT** in `package.json` `dsh.client.inject`.
   - Confirm `SCHEMA_VERSION = 4` remains backward-compatible with existing `$DSH_HOME/storages/mission-pilot/sessions/*.json` snapshots.
3. **Smoke trial (`mission-trial`)**: Run an end-to-end trial Mission on a scratch repo verifying: Repo Fingerprint, `mission_planning_research`, Plan Review Card (Capabilities/Design Options/Risks/Personas), `tools.restrict` isolation, `mission_grant_capabilities`, dual validation, `<repo>/.mission/` mirror + `.git/info/exclude`, and seal + Lead tool restore.
4. **Versioned bundle deployment**:
   - Copy clean bundle files (excluding `.git`, `test`, scratch outputs) into `/root/.dsh/bundles/dsh-mission-pilot-<ver>` without deleting `/root/.dsh/bundles/dsh-mission-pilot-<prev>`.
   - Update `/root/.dsh/profiles/web/package.json` (`"@local/dsh-mission-pilot": "file:/root/.dsh/bundles/dsh-mission-pilot-<ver>"`), reinstall/refresh the profile, and run `systemctl restart dsh-web.service`.
   - Verify `journalctl -u dsh-web.service -n 50 --no-pager` shows clean mount with no schema/projection/client errors.
5. **Instant rollback path**:
   - Repoint `@local/dsh-mission-pilot` in `/root/.dsh/profiles/web/package.json` back to `file:/root/.dsh/bundles/dsh-mission-pilot-<prev>`, reinstall the profile dependency, and run `systemctl restart dsh-web.service`.
   - Because state schema v4 is strictly additive, active sessions created under `0.5.0` remain loadable on earlier `0.4.x` releases without manual migration.
