# Mission Pilot Workflows (`0.6.1`)

End-to-end operational workflows and non-negotiable invariants for `@local/dsh-mission-pilot`. Companion to [ARCHITECTURE.md](ARCHITECTURE.md) and [FEATURE-REGISTRY.md](FEATURE-REGISTRY.md).

---

## 1. Adaptive Planning Workflow

Triggered by `/mission <objective>`, `/mission plan [--deep] <objective>`, or `/mission --deep <objective>`.

```mermaid
flowchart TD
  Start["/mission [--deep] <objective>"] --> Prep["Auto-Prep (commands.js + controller.js)\n• Merge 2-tier Workspace → Global config\n• Resolve planningDepth ('auto' | 'deep' / --deep)\n• Enable Agent Teams (if autoEnableTeams)\n• Switch Lead model (if lead route configured)\n• Attach synced Goal UI (non-destructive)\n• Build 0-token Repo Fingerprint (+ platform, gitState, fsFallback)\n• Apply lead_planning isolation + MISSION_PLANNING_POLICY"]
  Prep --> Triage{"Task Complexity /\n--deep or planningDepth='deep' /\ncapabilityCurator setting"}
  Triage -- "Trivial & inline" --> DirectScan["Lead direct read-only scan\n(read, glob, grep, mission_git_inspect,\nmission_catalog_search, mission_inspect_artifact,\nor mission_fs_inspect if admitted)"]
  Triage -- "Standard / Multi-domain / Deep" --> Research["Async mission_planning_research (1..3 readonly subagents)\n• plan.jobs ('research' + researchRole) · planningState='researching'\n• Returns status='started' immediately; Lead ends turn cleanly\n• Writes reports/research-*.md + recentJobs + research.md\n• Wakes Lead via enqueueLeadWake({ role: 'research' })"]
  Research --> Synthesize["Lead woken & synthesizes evidence\n(6-Dimension Charter + Cross-Task Interface Contracts)"]
  DirectScan --> ClarifyCheck
  Synthesize --> ClarifyCheck{"5-Axis Ambiguity Check\n(Scope, Acceptance, Trade-offs,\nUX/Edge Cases, Constraints)"}
  ClarifyCheck -- "Open trade-offs" --> AskUser["Structured Leader Interviewer (ADR-0005)\n• 1–2 batched ask_user_question calls (1–4 options)\n• Blocked if inFlightResearch or inFlightReview/inFlightCritic\n• Skip / ASK_CANCELLED → safe assumptions (no loops)"]
  ClarifyCheck -- "Locked spec" --> CriticOrPropose
  AskUser --> CriticOrPropose["Draft Plan → mission_advise_plan (compat: mission_critic_plan)\n(validatePlanContractAll + Plan Quality Gate incl. Check #7 sizing;\nwrites candidate pendingReview + candidatePlanHash)"]
  CriticOrPropose -- "Quality Gate rejected" --> RevisePlan["Revise draft & re-check\n(dry_run: true or mission_advise_plan)"]
  RevisePlan --> CriticOrPropose
  CriticOrPropose -- "deep && (worktree >= 1 || tasks >= 3)\nin blocking or 1-pass advisory mode" --> PlanCriticBlock["Async Unified Advisory Stage 1 (plan-advisor.js · pre-card)\n• plan.jobs ('planning_critic') · planningState='critiquing'/'advising'\n• 4 lenses · 5 blocks · Checks #1–#7 · 12/18 budget\n• Writes reports/critic-*.md + recentJobs + enqueueLeadWake"]
  PlanCriticBlock -- "blocking REVISE &\nloops < maxAdvisorRounds" --> RevisePlan
  PlanCriticBlock -- "blocking ERROR / timeout" --> CriticStop["Fail Closed (ADR-0012 / ADR-0013)\n• status='critic_error' · planningState='stalled'\n• Wakes Lead to report & stop · NO Review Card"]
  PlanCriticBlock -- "APPROVE / loop cap REVISE /\n1-pass advisory (fail-open)" --> Propose["mission_propose_plan({ use_verified_draft: true })\n• Verifies settled Advisory verdict for candidatePlanHash"]
  CriticOrPropose -- "auto / on_demand / off\n(ready_to_propose: true)" --> Propose
  Propose --> GitGate{"Any worktree task on\nno_git / unborn_head?"}
  GitGate -- "no_git_binary" --> GitErr["Abort with OS-specific\nGit install hint (winget / pkg)"]
  GitGate -- "no_git / unborn_head" --> BootAsk["userQuestions.ask (mission-git-bootstrap)\n1-Click Git Baseline Bootstrap?"]
  BootAsk -- "Cancel" --> BootCancel["Abort proposePlan\n(suggest readonly or manual git init)"]
  BootAsk -- "Confirm" --> BootRun["bootstrapGitBaseline(rootCwd)\ngit init (if needed) + commit --allow-empty\n(NEVER git add -A)"]
  BootRun --> ReviewCard
  GitGate -- "ready / readonly-only" --> ReviewCard["Native PlanReviewPanel\n(userQuestions intent='plan-review', reviewTimeoutMs;\nrenders Decisions/Assumptions, Critic findings & loop-cap red warning)"]
  ReviewCard -- "Request changes / Timeout" --> Revise["Stay in phase='planning'\nLead re-inspects affected files/callers/tests\n& updates plan before re-proposing"]
  Revise --> Propose
  ReviewCard -- "Approve" --> Approved["Immutable Approval Binding (Mức A)\n• planHash (SHA-256) · approvedWriteScopes · approvedAt · planVersion++\n• phase = 'executing' (switch to MISSION_EXECUTION_POLICY\n  & lead_executing tools)\n• Save immutable plan-v<N>.md + plan.md\n• Best-effort Agent Teams sync\n• Start <repo>/.mission/ mirror (if on-approve)"]
```

### Planning Invariants
1. **Strict planning lock, code-first grounding & phase-split policy (`0.4.5`–`0.6.1` · ADR-0013, ADR-0014)**: While `phase === 'planning'` (or `pendingReapproval === true`), `buildMissionPolicy` injects `MISSION_PLANNING_POLICY` (Code-First Grounding, async Research → 5-axis Leader Interviewer → Draft Plan with Milestone Sizing Governance → async `mission_advise_plan` [`mission_critic_plan`] → `mission_propose_plan({ use_verified_draft: true })`), durable `planningState` (`drafting|researching|validating|advising|critiquing|card_open|resumable|stalled`) and `planningBlockedReason` track planning progress (`noteLeadTurnEnded` exempts `researching`/`advising`/`critiquing` turns from being marked `stalled`; user cancel records `'advisor_cancelled'`), and `checkPlanningTool` enforces `MISSION_PLANNING_RESEARCH_IN_FLIGHT`, `MISSION_PLANNING_CRITIC_LOCKED` (blocking mode), and `MISSION_PLANNING_REVIEW_LOCKED` alongside read-only workspace containment.
2. **Structured Leader Interviewer & `$DSH_HOME` `research.md` artifact (`0.4.2` / `0.4.5` / `0.5.0`)**: Lead inspects files or waits for async `mission_planning_research` completion *before* interviewing the user in 1–2 batched `ask_user_question` calls. `planning-orchestrator.js` (ADR-0011) sets `plan.pendingAskInFlight = true` synchronously in `checkToolGuard` (Rule R6) and records answers into `planningStats` and `[user_clarifications]` in `research.md` (never mirrored to `<repo>/.mission/` during `planning`, Rule R5).
3. **Async Planning Research (`mission_planning_research`, ADR-0013)**: Admitted to Lead **only** in `phase === 'planning'`, dispatches `1..maxResearchAgents` (`1..3`, default `3`) parallel strictly read-only subagents (`capability_curator`, `codebase_scout`, `web_researcher`) asynchronously in `plan.jobs` (`role: 'research'`, `researchRole`, `planningState = 'researching'`) and returns `{ ok: true, status: 'started', started, results: [] }` (`opts.sync` preserves direct unit fallback). Each subagent writes `reports/research-r<run>-<role>-<id>.md`, records `recentJobs`, persists `research.md`, and wakes Lead via `enqueueLeadWake({ role: 'research', ... })`.
4. **Calibrated Plan Quality Gate & Milestone Sizing (`0.4.5`–`0.6.1` · ADR-0014)**: `evaluatePlanQuality` (`contract.js`) runs inside both `mission_advise_plan` (`mission_critic_plan`) and `mission_propose_plan` before Unified Advisory and `userQuestions.ask()`, gating mega-milestones (`> 6` worktrees / `> 65%` share / `> 6` required assertions when `>= 8` worktrees; `> 7` tasks / `> 7` assertions in multi-milestone plans) and warning on oversized `> 4`-scope single-worker tasks (severe note `> 25`) and `verifier: 'scrutiny'` shell mismatches.
5. **Async Unified Planning Advisory (`mission_advise_plan` → `mission_propose_plan`, ADR-0010/0012/0013/0014)**: Runs Stage 1 (`plan-advisor.js`, with `plan-critic.js` kept as compat shim) in **`deep` mode** when `plan.deepPlanning && (worktreeTasks.length >= 1 || tasks.length >= 3)` (`auto` skips automatic runs), tracked uniformly via `launchCriticJob` / `trackAdvisoryJob` in `plan.jobs` (`role: 'planning_critic'`, `ADVISORY_JOB_ROLES`), `recentJobs`, and `reports/critic-*.md`, evaluating Checks #1–#7 (incl. Check #7 `inspectPlanSizingSignals`) across 1–2 auto-selected adaptive lenses (`technical | security | domain | delivery` via `selectAdvisorLenses` / `advisorLenses`) into the 5-block `ADVISORY_OUTPUT_SCHEMA`:
   - **`blocking` (default)**: Lead submits the draft to `mission_advise_plan`, which validates contract/Quality Gate, saves `pendingReview`, dispatches Advisory asynchronously, and wakes Lead via `enqueueLeadWake`. Only codebase-verified `critical_findings` loop across `1..maxAdvisorRounds`; `mission_propose_plan({ use_verified_draft: true })` verifies `lastAdvisory ?? lastCritic`, failing closed (`critic_error` / `stalled`) on `ERROR`/timeout, returning `{ status: 'revise' }` before loop cap, or opening `PlanReviewPanel` with a red warning banner on loop cap.
   - **`advisory`**: Runs **1 pre-card async pass** via `mission_advise_plan` (no forced `REVISE` loop, fail-open `advisor_error`/`cached_advisory_error` on `ERROR`/timeout; no post-card fire-and-abort), rendering all 5 advisory blocks directly in `PlanReviewPanel`. `on_demand` runs asynchronously via `/mission advise [lens]` (or `/mission critic`); `off` never runs. Stage 2 (`0.6.2+` executing advisory) remains future roadmap.
   - Spawns strictly read-only role `planning_critic` (`read`, `glob`, `grep`, `working_directory`, `structured_output`, `todo_write` [exempt from read budget], `mnemon_recall`, `mnemon_document_search`, conditional `mission_git_inspect`/`mission_fs_inspect`) under `requireGuardForReadonly` + `checkReadonlyTool`, route priority `advisor -> planCritic -> scrutinyValidator ?? validator → workerPool[0..N] → lead`, `advisorTimeoutMs` (`240_000` ms default) + **`controller.js` `12/18` runtime read budget via non-inbox `mission:wrapup-notice` `required: true` (`14/20` standalone prompt defaults)** + zero `steer()` calls + `transientMaxRetries` (`2` default).
   - Caches by `computeCriticInputHash`, tracks execution under `plan.inFlightAdvisor` / `plan.inFlightCritic`, appends `[plan_critic]` to `$DSH_HOME/.../mission/research.md`, verifies `usable`/`generation`/`epoch` post-await, and releases `inFlightReview` / `inFlightAdvisor` in `finally`.
6. **Zero repo pollution before approval & immutable Mức A binding (`ADR-0012`)**: `<repo>/.mission/` is NEVER created or written while `phase === 'planning'` (including `research.md`). On approval, `planHash`, `approvedWriteScopes`, `approvedAt`, and `plan-v<N>.md` are frozen; editing the Mission objective via Goal UI revokes approval (`pendingReapproval = true`). Legacy `/mission start` and `/mission confirm` remain retired.

---

## 2. Execution, Early Escalation, Warm Retry & Capability Provisioning Workflow (`0.5.0`)

```mermaid
flowchart TD
  Dispatch["Lead calls mission_dispatch\n({ task_ids?, limit?, retry_notes?, reset_worktree?,\n  inherit_retry_context?, sync_integration?, expand_write_scopes? })"] --> Gate["Admission Gates\n• Approved & !pendingReapproval & !paused\n• Milestone progression & isTaskResolved(blocked_by)\n• expand_write_scopes: blocked needs_scope + findOverlaps\n• running < maxWorkers"]
  Gate --> Route["Worker Pool Scheduler (pool.js)\nweighted (Largest Remainder) or priority quota\nSkip weight=0 & degraded tiers"]
  Route --> WT{"task.mode"}
  WT -- "readonly" --> ReadonlyPrep["Workspace CWD (no Git worktree)\nFail-closed if tools.guard absent\nextraAllowedTools: ['mission_worker_escalate']"]
  WT -- "worktree" --> WtPrep["ensureTaskWorktree + ensureWorktreeNodeModules\nLinked worktree branched from integrated HEAD\n(syncWorktreeWithIntegration if sync_integration=true)"]
  WtPrep --> WarmCheck{"Reused worktree &\ninherit_retry_context !== false?"}
  WarmCheck -- "Yes" --> WarmCtx["Artifact-Hydrated Warm Retry (ADR-0006)\nHydrate ≤8 KB: gitSummary + git diff --stat +\nreadWorkerReportExcerpt + lastValidation.blockers +\nfailed assertions (fresh childId, 0 budget cost)"]
  WarmCheck -- "No" --> PreAlloc
  ReadonlyPrep & WarmCtx --> PreAlloc["Pre-allocate fresh childId & register\nisolation profile + Agency persona"]
  PreAlloc --> Spawn["subagents.startActivation (delivery: 'caller')"]
  Spawn --> Hook["agent/created hook (BEFORE Turn 1)\n1. tools.restrict({ allow: intersected })\n2. system-prompt/assemble filter + suppressRuntimeContext\n3. Approved skills + Agency persona (≤6000 chars)\n4. Attach RAM Stall Watchdog hooks (assistant-stream, status)"]
  Hook --> Run["Worker executes\n• tools.guard enforces path/scope/runtime/node_modules safety\n• RAM Tier-2 telemetry + Stall Watchdog (15s unref interval)\n• Stage 1 non-shell steer / Stage 2 stalled + targeted rescue\n• Soft wrap-up at workerSoftWrapUpLeadMs (240s / T-240s default)"]
  Run --> Outcome{"Outcome"}
  Outcome -- "Blocked (mission_worker_escalate)" --> EscalateBlk["Early Blocked Settlement (ADR-0006 / ADR-0014)\n• activeJob.pendingEscalation + disposeChildRuntime safe\n• Preserve commits/dirty files · [BLOCKED — ESCALATED] report\n• task.status='blocked' + blockInfo\n• Await lockReleasePromise → immediate Lead wake"]
  EscalateBlk --> Unblock["Lead Remediation\n• needs_capability → mission_grant_capabilities\n• needs_scope → expand_write_scopes or supersedes_task_ids\n• ambiguous_contract → clarify & re-dispatch Warm Retry"]
  Unblock --> Dispatch
  Outcome -- "Need mid-run capability" --> GrantFlow["Emergency Valve (mission_grant_capabilities)\n1. Reject Hard-Denylist & readonly write-ban\n2. Sensitive Groups gate via userQuestions.ask()\n3. Update restrict() + capabilityGrants[] + .mission/"]
  Outcome -- "Settled / Timeout" --> Settle["Single-Shot Settlement (claimTerminalSettlement + clearChildSettlementState)\n• Reject empty worktrees as failed (empty_no_changes)\n• Hard timeout + clean commits → task.salvageable (status='failed')\n• Write worker-<taskId>-a<attempt>.md · coalesce Lead wake · syncGoalDisarm"]
```

### Execution, Escalation & Watchdog Invariants
1. **Dual-layer isolation**: `tools.restrict({ allow })` shrinks the tool schema visible to the LLM (eliminating ~120+ irrelevant tools and ~22 KB `<available_skills>` when `skill` is excluded), while `tools.guard` enforces hard security boundaries synchronously on every call.
2. **Role-specific isolation profiles**:
   - **Lead**: When `toolIsolation === 'strict'`, `lead_planning` restricts Lead to `MISSION_LEAD_PLANNING_TOOLS` + `core-read` + `web` + `mnemon-read` (hiding execution-only tools during `planning`), then `lead_executing` switches to `MISSION_LEAD_TOOLS` (`mission-lead`) + `core-read` + `mnemon-core` (when Mnemon enabled) + plan-approved safe groups (plus `ask_user_question`) alongside `MISSION_EXECUTION_POLICY`. Restored unconditionally on seal, clear, cancel, or dispose.
   - **Worktree Worker**: `core-read` + `core-dev` + `mnemon-read` + `mission_worker_escalate` + task/plan-approved `toolGroups`/`skills` + Agency persona overlay.
   - **Readonly Worker**: Strict `READONLY_ALLOWED_TOOLS` subset + `mnemon-read` + `mission_worker_escalate` (admitted strictly via `extraAllowedTools`, never in shared `READONLY_ALLOWED_TOOLS`).
   - **Scrutiny Validator / `planning_critic`**: Strict `READONLY_ALLOWED_TOOLS` subset + `mnemon-read` (never `mission_worker_escalate`, write, shell, or delegation tools); `mission_git_inspect` excluded when `!isGitReady`.
   - **User Testing Validator**: Read-only tools + bounded `bash`/`pwsh` (`checkUserTestingTool` PowerShell/POSIX scanner + `realpath.native` Windows 8.3 containment) **only** when running inside an isolated `integrationWorktree` (`allowShell: true`); on non-Git or readonly-only Missions (`allowShell: false`), shell tools are hidden and blocked fail-closed (Rule R10).
   - **Universal `todo_write` checklist (`ADR-0012`)**: `@deepseek-ai/dsh-tool-todo`'s `todo_write` is admitted across Lead and ALL Mission subagents (`worker_*`, `validator_*`, `research_*`, `planning_critic`) and whitelisted in `guard.js` `READONLY_ALLOWED_TOOLS` (zero filesystem/shell side effects, 0 cost to Advisor / Plan Critic read budget).
   - **Mission-scoped read-only DSH spill reads (`0.4.4`)**, **`artifactsDir` / `store.reportsDir` / `readonlyDepRoots` access**, & **anti-blinding safety (`capabilities.js`)** remain intact.
3. **Artifact-Hydrated Warm Retry (`0.5.0` · ADR-0006)**: Always allocates a fresh `childId` (`delivery: 'caller'`, avoiding DSH `DUPLICATE_CHILD` / `restoreTarget()` limits) while reusing the task worktree (`reset_worktree: false`, `inherit_retry_context !== false`), automatically hydrating bounded `≤ 8 KB` context (`summarizeWorktreeState`, `git diff --stat`, path-contained `$DSH_HOME` `readWorkerReportExcerpt`, `lastValidation.blockers`, failed assertions, and prior `out_of_scope`/`conflict` warnings) within `MAX_DISPATCH_PROMPT_CHARS = 64_000`, recording `runHistory[].reusedWorktree`, and consuming **zero** ADR-0001 validation budget (Rule R9).
4. **Early Escalation (`mission_worker_escalate`), Settlement Durability, `empty_no_changes`, `'blocked'` State & Mức A Scope Freeze (`0.5.0`–`0.6.1` · ADR-0006, ADR-0012, ADR-0014)**:
   - `mission_worker_escalate` is strictly Worker-only (`when: !isMissionLead && isMissionWorkerChild`), enforces Hard-Denylist (`checkEscalationCapabilities`, Rule R2), stores payload synchronously on `activeJob.pendingEscalation` and `pendingChildEscalations`, and invokes `exec.concludeTurn()` to end the Worker turn in one step.
   - `disposeChildRuntime` (called on `agent/disposed`) tears down runtime disposers/notices without deleting `pendingChildEscalations` or `recentChildErrorsByChildId`, while `clearChildSettlementState` runs only after terminal consumption in `finish()`/`forget()`/`settleChildTerminal`. Settlement checks `activeJob.pendingEscalation ?? consumeChildEscalation(childId)` **before** `okRun`/`checkTaskScopeDiff`/`noChanges`, writes `# [BLOCKED — ESCALATED] Worker report`, preserves commits/dirty files on disk, awaits `job.lockReleasePromise`, and wakes Lead immediately (`immediate: true`). Empty `worktree` runs (`0` commits, `0` dirty files, empty output without `allowNoChanges`) reject as `failed` (`empty_no_changes`).
   - Hard-timed-out `worktree` runs with clean commits (`evaluateTimedOutWorkerSalvage`) keep `task.status = 'failed'` (zero Shared Tasks enum change) and populate `task.salvageable` so Lead can verify and `mission_integrate` instead of re-running; soft wrap-up uses Advanced `workerSoftWrapUpLeadMs` (`240_000` ms / `T - 240s` default via zero-steer `deliverSoftWrapUpNotice`).
   - While `phase === 'executing'` on an active `integration.branch`, `checkSplitBrainLeadTool` blocks Lead tracked-file mutations and primary-checkout `git merge|commit|checkout|reset` (`MISSION_LEAD_SPLIT_BRAIN_DENIED`); Lead may expand scopes via `mission_dispatch({ task_ids: [id], expand_write_scopes })` strictly for `'blocked'` `needs_scope` tasks or add scope-disjoint fix tasks via `mission_add_fix_tasks` (using `scopesOverlap` against active worktree workers and Mức A `SCOPE_EXPANSION_QUESTION_ID` outside `withPlanLock` when exceeding `approvedWriteScopes`, keeping `plan-v<N>.md` immutable).
5. **Zero-LLM RAM Stall Watchdog & Targeted Rescue (`0.5.0` · ADR-0007)**:
   - Pure-RAM (`watchdog.js`, ADR-0011) `agent/assistant-stream` (`lastStreamAt`, `streamFramesCount`, zero chunk text), `agent/status`, and `repeatErrorStreak` tracking writes **0 bytes** to `session.v4.jsonl` (Rule R6) and runs one `unref()`ed `15_000` ms interval only while `missionChildren.size > 0`.
   - Configurable phase-aware thresholds (defaults `90s`/`180s` `stallThresholdIdleMs`, `180s`/`360s` `stallThresholdShellMs`, `60s`/`120s` `stallThresholdToolMs`, `>= 5` `stallRepeatErrorStreak` consecutive failing/denied identical tool calls) exempt non-`running`, `paused`, `inFlightReview`, and `grantPromptInFlight` states. Stage 1 sends at most 1 non-shell cooperative `steer()` **strictly for `worker` children** (since v0.6.0 Phase 0 planning children (`planning_critic`/`research`) receive NO Stage-1 intervention at all and `validator` logs telemetry only (centralized `canSteerChild` zero-steer guard, ADR-0008)); Stage 2 flags `stalled` in `live-activity` and never auto-kills under default `stallAutoAbortMs = 0` (opt-in global-only `stallAutoAbortMs > 0` aborts cleanly). `/mission rescue [taskId|runId]` interrupts only the targeted job while leaving healthy parallel siblings running.
6. **Hard-Denylist, Tier Failover, Wake Coalescing & Single-Shot Settlement**: Hard-Denylist tools (`subagent`, `subagent_fork`, `workflow`, `interrupt_agent`, `plugin_manager`, `summon_expert*`, `team_task_*`, `*_goal`, `undo_*`) are never grantable; transient upstream retries (`524`/`502`/`503`/`504`/`429`, configurable via `transientMaxRetries` default `2`) stay bounded without degrading pool tiers; `claimTerminalSettlement` arbitrates timeout vs. escalation vs. settlement; `agent.inbox.remove` coalesces unread Lead wakes; `syncGoalDisarm` prevents idle Goal loops; Validators use clean `0.4.6` hard timeouts (`validatorTimeoutMs`) with **zero** soft wrap-up `steer()` so `outputSchema` `structured_output` never collides with pending inbox messages (ADR-0008).

---

## 3. Integration, Host Pre-Validation Gate, Convergence & Seal Workflow (`0.5.0`–`0.6.1`)

```mermaid
flowchart TD
  DoneWorkers["All milestone tasks resolved via isTaskResolved\n(runningJobs == 0 · zero unresolved 'blocked' tasks)"] --> IntCall["Lead calls mission_integrate"]
  IntCall --> Topo["Serial topological merge (blocked_by order)\ninto mission/<slug>/integration worktree\n(skip superseded tasks · Lead checkout NEVER touched)"]
  Topo --> ScopeCheck["3-dot merge-base write_scopes check\nintegrationHead...taskHead (checkTaskScopeDiff)"]
  ScopeCheck -- "Violation" --> OOS["Mark task out_of_scope\nHold out of integration · block validation"]
  ScopeCheck -- "Clean" --> Merge{"git merge --ff-only\nelse --no-ff"}
  Merge -- "Conflict" --> Conflict["git merge --abort immediately\nPreserve Worker branch/worktree\nSurface conflictFiles"]
  Merge -- "Merged" --> Merged["Advance integrationHead\n(next dependent tasks branch from here)"]

  OOS & Conflict --> Recover["Recovery Paths (no Mission restart)\n• Warm Retry (sync_integration: true or reset_worktree: true)\n• Or mission_add_fix_tasks with supersedes_task_ids\n  (superseded excluded from maxTotalTasks)"]
  Recover --> DoneWorkers

  Merged --> ValCall["Lead calls mission_validate\n(gate_commands?, candidate_report or report_path;\nOBJ-AUTO-01 guarantees ≥1 assertion on worktree plans)"]
  ValCall --> HostGate["Stage 0: Host Pre-Validation Gate (0 LLM slots)\nrunHostPreValidationGate inside integrationWorktree\nWrites reports/host-gate-<headSha>-<runId>.log"]
  HostGate -- "Fail" --> HostFail["Fast-Fail RETRY (host_gate_failed)\n0 verdict rounds burned · return transcript to Lead"]
  HostGate -- "Pass / Skipped" --> Reserve["Write-ahead ADR-0001 Attempt Reservation\n1 attempt reserved in active bucket\n(milestoneId | __final__ | __mission__)"]
  Reserve --> Scrutiny["Stage 1: Adversarial Scrutiny (readonly · Zero-Inbox 50/85)\nHost-gate transcript + Round 2+ Blocker Ledger & Delta Audit\nfindings[] (P0/P1 → blockers, P2 → notes) · adversarial_checks[]"]
  Scrutiny -- "Fail / P0-P1 RETRY / ERROR" --> SkipUT["Skip User Testing (save tokens)\n(unless validator_kind='user_testing')"]
  Scrutiny -- "PASS / PASS_WITH_NOTES\nor shell-only blocked 'both' handoff" --> UTCheck{"validatorMode == 'dual'?"}
  UTCheck -- "single" --> Receipt
  UTCheck -- "dual" --> UserTest["Stage 2: Adversarial User Testing (black-box)\nIsolated integration worktree: tests + ≥1 negative/boundary probe\nResolves deferred 'both' assertions · post-run git status check"]
  UserTest -- "Tracked mutation" --> Restore["Restore worktree to validated HEAD\nFail closed → RETRY"]
  UserTest -- "PASS / PASS_WITH_NOTES" --> Receipt["Fail-Closed Evaluator (contract.js + validation.js)\ncombineKindAssertionResults · updateBlockerLedger · scopeDriftWarning\nBind validatedHeadSha + validatedPlanHash"]

  HostFail & SkipUT & Restore --> FixOrEsc{"Budget exhausted\nin blocking bucket?"}
  FixOrEsc -- "No" --> FixTasks["Lead calls mission_add_fix_tasks (scope-disjoint OK)\nor Warm Retry dispatch (≤active cap, superseded excluded)\nResets milestone receipt → dispatch → re-validate"]
  FixTasks --> DoneWorkers
  FixOrEsc -- "Yes" --> Escalate["Lead calls mission_complete → Escalation Card\n• Seal with warning · Grant 1 extra round · Pause\n(syncGoalBlock + onGoalChanged('resume') goalDriftWarning)"]

  Receipt --> MoreM{"More milestones or\ncumulative final needed?"}
  MoreM -- "Yes" --> DoneWorkers
  MoreM -- "All tasks isTaskResolved &\nall required assertions PASS" --> Seal["Lead calls mission_complete\n• Remove clean/merged worktrees (preserve unmerged/unknownIgnored)\n• Remove integration checkout, keep integration branch ref\n• Complete synced Goal UI & restore Lead tools.restrict\n• Write summary.md & final <repo>/.mission/ mirror\n• Emit exact git merge <integration-branch> handoff"]
```

### Integration, Validation & Recovery Invariants
1. **3-dot `merge-base` `write_scopes` enforcement & `isTaskResolved` consistency (ADR-0006, ADR-0014)**: `checkTaskScopeDiff` computes scope diffs against `git merge-base --all <integrationHead> <taskHead>` (`integrationHead...taskHead` + criss-cross `rev-list --no-merges` / `diff-tree --cc` checks, falling back to `baseSha` when `integrationHead` is absent) so sibling commits merged via `syncWorktreeWithIntegration` (`sync_integration`) never trigger false `out_of_scope`. Pure cycle-safe `isTaskResolved` governs milestones, dispatch, integration, validation, and seal; `isSupersededTask` / `countActiveTasks` exclude superseded tasks from `maxTotalTasks` (`max(32, maxMissionTasks * 2)`) without setting Shared Tasks to `'deleted'`.
2. **Clean recovery without Mission restart**:
   - `mission_dispatch({ task_ids })` runs Artifact-Hydrated Warm Retry on reused worktrees (with optional `sync_integration: true` or `reset_worktree: true`), and accepts `expand_write_scopes` for conflict-free `'blocked'` `needs_scope` tasks.
   - `mission_add_fix_tasks` excludes `supersedes_task_ids` before `findOverlaps` and permits scope-disjoint additions (`scopesOverlap`) while unrelated Workers run (blocking while Validators run).
3. **Host Pre-Validation Gate, Sequential `both` Handoff & Scrutiny Convergence (`0.5.0`–`0.6.1` · ADR-0007, ADR-0014)**:
   - `runHostPreValidationGate` (`platform.js` + `validation.js` + `artifacts.js`) runs deterministic `gateCommands` / `gate_commands` / auto-detected commands on `integrationWorktree` (`0` LLM slots, SHA-pinned `reports/host-gate-<headSha>-<runId>.log`), short-circuiting with `0` verdict rounds burned on `host_gate_failed` and injecting the verified transcript into `Scrutiny` on pass.
   - Sequential `Host Gate → Scrutiny → User Testing` prevents worktree contention; when read-only Scrutiny marks `verifier: 'both'` assertions `blocked` solely for lacking shell execution with zero code defects, `canHandoffScrutinyToUserTesting` advances to `User Testing` and `combineKindAssertionResults` resolves them cleanly.
   - `VALIDATOR_OUTPUT_SCHEMA` includes `findings[]` (`P0_CONTRACT` / `P1_REGRESSION` routed to `blockers[]`, `P2_EDGE_NOTE` routed to `notes[]` without blocking `PASS_WITH_NOTES`) alongside `adversarial_checks[]` and `[INDEPENDENCE WARNING — STRICT FALSIFICATION]` (`sameModelAsWorker: true`). Round 2+ Scrutiny receives `updateBlockerLedger` + `computeValidationDeltaContext` + `buildDeltaAuditPromptSection` and surfaces `scopeDriftWarning` / `scope_drift_warning` on unrelated blocker drift; reads are bounded via Zero-Inbox `mission:wrapup-notice` (`50/85`, `MISSION_SCRUTINY_READ_BUDGET_EXCEEDED`, `checkNodeModulesRead` `MISSION_NODE_MODULES_READ_DENIED`, zero `steer()`).
4. **Dual validation lock, Windows junctions, non-Git adaptation & Goal-loop safety**: `validatingStarting` stays held across the Scrutiny → User Testing handoff; `ensureIntegrationNodeModules` / `ensureWorktreeNodeModules` use unprivileged `'junction'` on `win32`; Stall Watchdog auto-abort (`stallAutoAbortMs > 0`) and `/mission rescue` pass explicit `job.onTimeout(override)`; `mission_complete` calls `syncGoalBlock` on `invalid_answer`/`ASK_CANCELLED`/`ASK_TIMED_OUT`, and `onGoalChanged('resume')` checks `checkGoalResumeGuard` to surface `plan.goalDriftWarning` while preserving `plan.paused = false`.
5. **Per-milestone, per-kind validation budget (ADR-0001 / ADR-0015), infra-retry split & cumulative final acceptance**: Under `dual` mode, `Scrutiny` and `User Testing` each get independent `maxValidationRounds` allowances (`buckets[key].kinds.{scrutiny, user_testing}`): `startKind(kind)` reserves per kind (so Scrutiny fast-fails leave User Testing at `0/3` and split `validator_kind` calls never double-bill), and `settleKind(kind)` books verdict rounds per non-`ERROR` kind; Host Gate fast-failures burn `0` attempts and `0` rounds; bounded transient infra retries (`classifyValidatorInfraFailure`, `DEFAULT_VALIDATOR_INFRA_MAX_RETRIES = 2` alongside `transientMaxRetries`) reuse the reserved attempt without exhausting `maxValidationRounds`; Warm Retry never touches validation budget; terminal `ERROR`/timeout consumes the attempt but not a verdict round (`shouldConsumeVerdictRound`); diagnostic runs (`allow_unmerged: true`) never mint receipts; `blockerLedgers` isolate per kind (`${key}:${kind}`) so both Scrutiny and User Testing get Round 2+ Delta Audit; `mission_complete` verifies every required assertion passed on the latest `integrationHead` and current `planHash`.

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
    Route --> Store["$DSH_HOME/storages/mission-pilot/\nworkspace-profiles.json\n(atomicWriteSyncSafe · 29 override keys · zero repo files)"]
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
   - Confirm `package.json` `version` (`0.6.1`) matches the target release, every runtime `.js` module (all **33** server modules incl. `plan-advisor.js`) is listed in both `exports` and `files`, and `test/real-host-contracts.test.js` + `test/smoke-cordis.test.js` pass 100%.
   - Confirm `@deepseek-ai/dsh-client-ui-primitives` is **NOT** in `package.json` `dsh.client.inject`.
   - Confirm `SCHEMA_VERSION = 4` remains backward-compatible with existing `$DSH_HOME/storages/mission-pilot/sessions/*.json` snapshots, `advisor*` fields sync with legacy `planCritic*` (`advisorMode: 'blocking'`, `maxAdvisorRounds: 2`, `workerSoftWrapUpLeadMs: 240_000`), and `gateCommands` / `salvageable` / `findings` / `blockerLedger` stay strictly additive.
3. **Smoke trial (`mission-trial`)**: Run an end-to-end trial Mission on a scratch repo verifying: Repo Fingerprint, `mission_planning_research`, `mission_advise_plan` + Plan Review Card (5-block Advisory / Check #7 sizing / Capabilities / Design Options / Risks / Personas), `tools.restrict` isolation, `mission_grant_capabilities`, Host Pre-Validation Gate + dual validation (`Scrutiny → User Testing`), `<repo>/.mission/` mirror + `.git/info/exclude`, and seal + Lead tool restore.
4. **Versioned bundle deployment**:
   - Copy clean bundle files (excluding `.git`, `test`, scratch outputs) into `/root/.dsh/bundles/dsh-mission-pilot-<ver>` without deleting `/root/.dsh/bundles/dsh-mission-pilot-<prev>`.
   - Update `/root/.dsh/profiles/web/package.json` (`"@local/dsh-mission-pilot": "file:/root/.dsh/bundles/dsh-mission-pilot-<ver>"`), reinstall/refresh the profile, and run `systemctl restart dsh-web.service`.
   - Verify `journalctl -u dsh-web.service -n 50 --no-pager` shows clean mount with no schema/projection/client errors.
5. **Instant rollback path**:
   - Repoint `@local/dsh-mission-pilot` in `/root/.dsh/profiles/web/package.json` back to `file:/root/.dsh/bundles/dsh-mission-pilot-<prev>`, reinstall the profile dependency, and run `systemctl restart dsh-web.service`.
   - Because state schema v4 is strictly additive, active sessions created under `0.6.1` remain loadable on earlier `0.6.0` / `0.5.x` releases without manual migration (`parseMissionProjectionView` and v4 hydration safely tolerate additive `advisor*`, `workerSoftWrapUpLeadMs`, `gateCommands`, `salvageable`, `hostGate`, `findings`, and `blockerLedger` fields).
