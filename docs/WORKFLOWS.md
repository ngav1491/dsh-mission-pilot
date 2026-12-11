# Mission Pilot Workflows (`0.4.5`)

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
  Synthesize --> ClarifyCheck{"Open scope or major\narchitecture/UX/security trade-offs?"}
  ClarifyCheck -- "Yes (MUST ask)" --> AskUser["Clarify via ask_user_question\n(Skip ONLY for tightly scoped bugfix\nor fully locked spec)"]
  ClarifyCheck -- "No (locked spec)" --> Propose
  AskUser --> Propose["mission_propose_plan\n• milestones & assertions (with verify_hint)\n• design_options (≥2 with chosen:true in deep) & risks\n• capabilities (toolGroups, skills, hiddenGroups)\n• tasks (mode, write_scopes, blocked_by, persona_slug,\n  5-part worktree description + Interface Contracts)"]
  Propose --> ValidatePlan["Plan Validation & Calibrated Plan Quality Gate\n(plan-review.js + contract.js evaluatePlanQuality)\n• Milestone DAG, assertion refs & write_scopes overlap\n• Quality Gate (deep + multi-worktree ≥2; 1-time research nudge;\n  lightweight passthrough for small readonly / single-worktree)\n• Live model preflight & Hard-Denylist check"]
  ValidatePlan -- "Quality Gate rejected" --> RevisePlan["Return actionable issues to Lead\n(planningStats.qualityRetries++ · no Review Card yet)"]
  RevisePlan --> Propose
  ValidatePlan -- "Passed" --> GitGate{"Any worktree task on\nno_git / unborn_head?"}
  GitGate -- "no_git_binary" --> GitErr["Abort with OS-specific\nGit install hint (winget / pkg)"]
  GitGate -- "no_git / unborn_head" --> BootAsk["userQuestions.ask (mission-git-bootstrap)\n1-Click Git Baseline Bootstrap?"]
  BootAsk -- "Cancel" --> BootCancel["Abort proposePlan\n(suggest readonly or manual git init)"]
  BootAsk -- "Confirm" --> BootRun["bootstrapGitBaseline(rootCwd)\ngit init (if needed) + commit --allow-empty\n(NEVER git add -A)"]
  BootRun --> ReviewCard
  GitGate -- "ready / readonly-only" --> ReviewCard["Native PlanReviewPanel\n(userQuestions intent='plan-review', reviewTimeoutMs)"]
  ReviewCard -- "Request changes / Timeout" --> Revise["Stay in phase='planning'\nLead re-inspects affected files/callers/tests\n& updates plan before re-proposing"]
  Revise --> Propose
  ReviewCard -- "Approve" --> Approved["Immutable Approval Binding\n• planHash (SHA-256) · approvedAt · planVersion++\n• phase = 'executing' (switch to MISSION_EXECUTION_POLICY\n  & lead_executing tools)\n• Save plan.md + plan-v<N>.md\n• Best-effort Agent Teams sync\n• Start <repo>/.mission/ mirror (if on-approve)"]
```

### Planning Invariants
1. **Strict planning lock & phase-split policy (`0.4.5`)**: While `phase === 'planning'` (or `pendingReapproval === true`), `buildMissionPolicy` injects `MISSION_PLANNING_POLICY` (6-Dimension Evidence-First Charter, 2-way `ask_user_question` rules, 5-part `worktree` `task.description`), `<mission-state>` emits planning progress (`planningDepth`, `researchRuns`, `catalogSearches`, `researchArtifact`, `qualityRetries`) without rushing Turn-1 `mission_propose_plan`, `buildRoleAllowlist('lead_planning')` restricts Lead to `MISSION_LEAD_PLANNING_TOOLS` (hiding execution-only tools from the schema), and `checkPlanningTool` denies every file mutation, shell execution, raw subagent spawn, `mission_dispatch`, `mission_integrate`, `mission_validate`, `mission_add_fix_tasks`, `mission_grant_capabilities`, and `mission_complete`.
2. **Read-only research ceiling & `$DSH_HOME` `research.md` artifact (`0.4.2` / `0.4.5`)**: `mission_planning_research` is admitted to Lead **only** in `phase === 'planning'`, spawns 1–3 parallel strictly read-only subagents (`capability_curator`, `codebase_scout`, `web_researcher`) with 180s timeout, OS/`isGitReady`/`fsInspectActive`/`deep`-aware prompts (`3,500–4,500` chars standard / `3,500–6,000` chars deep; `MAX_RESEARCH_SUMMARY_CHARS = 6_000`), Worker Pool routing + failover (Lead fallback), and tight per-role `tools.restrict` allowlists:
   - `capability_curator`: `mission_catalog_search`, `read`, `glob`, `working_directory`, `structured_output`
   - `codebase_scout`: `read`, `glob`, `grep`, `mission_git_inspect` *(omitted when `!isGitReady`)*, `mnemon_recall`, `mnemon_document_search`, `working_directory` *(+ `mission_fs_inspect` when fallback active)*
   - `web_researcher`: `web_search`, `web_fetch`, `read`, `working_directory`
   Full outputs append to `$DSH_HOME/storages/mission-pilot/sessions/<key>/mission/research.md` (`MAX_RESEARCH_BYTES = 192 KB`, FIFO-trimmed by run section, readable via `mission_inspect_artifact` `kind: 'research'` and `POST /api/mission-pilot/artifact`), and are **never** mirrored to `<repo>/.mission/` during `planning` (ADR-0003).
3. **Calibrated Plan Quality Gate (`0.4.5`)**: `evaluatePlanQuality` (`contract.js`) runs before `userQuestions.ask()` in `proposePlan`:
   - Small `readonly`-only and single-worktree standard (`!deepPlanning`) plans pass with zero friction.
   - Deep plans (`--deep` or `planningDepth: 'deep'`): one-time non-deadlocking `mission_planning_research` nudge when `worktreeTasks >= 1 && researchRuns === 0 && !qualityNudged`; requires `assertions >= 1` (with `>= 1` non-empty `verifyHint`) when `worktreeTasks >= 1`, `risks >= 1`, `designOptions >= 2` (with `>= 1` `chosen: true`), and `worktree` descriptions `>= 120` chars (`PLAN_QUALITY_MIN_DESC_DEEP`).
   - Standard multi-worktree plans (`!deepPlanning && worktreeTasks >= 2`): requires `assertions >= 1`, `risks >= 1`, and `worktree` descriptions `>= 80` chars (`PLAN_QUALITY_MIN_DESC_STANDARD`).
4. **Zero repo pollution before approval**: `<repo>/.mission/` is NEVER created or written while `phase === 'planning'` (including `research.md`).
5. **Immutable approval binding**: `planHash` hashes canonical objective, milestones, validation contract assertions, and tasks. Editing the Mission objective via Goal UI after approval revokes approval (`approved = false`, `phase = 'planning'`, `pendingReapproval = true`, `planHash = null`) while preserving worktrees and evidence.
6. **No legacy bypass**: `/mission start` and `/mission confirm` are retired and always return an explanatory error.

---

## 2. Execution & Capability Provisioning Workflow

```mermaid
flowchart TD
  Dispatch["Lead calls mission_dispatch\n({ task_ids?, limit?, retry_notes?, reset_worktree? })"] --> Gate["Admission Gates\n• Approved & !pendingReapproval & !paused\n• Milestone progression gate (earlier milestones validated)\n• blocked_by satisfied · running < maxWorkers"]
  Gate --> Route["Worker Pool Scheduler (pool.js)\nweighted (Largest Remainder) or priority quota\nSkip weight=0 & degraded tiers"]
  Route --> WT{"task.mode"}
  WT -- "readonly" --> ReadonlyPrep["Workspace CWD (no Git worktree)\nFail-closed if tools.guard absent"]
  WT -- "worktree" --> WtPrep["ensureTaskWorktree (worktree.js)\nLinked worktree branched from integrated HEAD\n(or reset clean if reset_worktree=true)"]
  ReadonlyPrep & WtPrep --> PreAlloc["Pre-allocate childId & register\nisolation profile + Agency persona"]
  PreAlloc --> Spawn["subagents.startActivation"]
  Spawn --> Hook["agent/created hook (BEFORE Turn 1)\n1. tools.restrict({ allow: intersected })\n2. system-prompt/assemble filter\n3. suppressRuntimeContext()\n4. Approved skills section\n5. Agency persona section (sanitized, ≤6000 chars,\n   placed AFTER Mission safety/scope rules)"]
  Hook --> Run["Worker executes\n• tools.guard enforces path/scope/runtime safety\n• Live tool activity recorded in RAM (Tier 2)\n• Soft steer() wrap-up at max(80%, T-120s)\n• Hard deadline → partial timeout report"]
  Run --> GrantCheck{"Need extra tool/skill\nmid-execution?"}
  GrantCheck -- "Yes (Lead calls mission_grant_capabilities)" --> GrantFlow["Emergency Valve (capabilities.js + controller.js)\n1. Reject Hard-Denylist unconditionally\n2. Reject write tools on readonly/Scrutiny\n3. Sensitive Group (mcp:frida, mcp:windows, android)\n   & !planApproved & !leadAutoApproveSensitive?\n   → Gate via userQuestions.ask()\n   → Else auto-approve immediately\n4. Update active restrict() + plan.capabilityGrants[]\n   + plan.md + projection + .mission/ mirror"]
  GrantCheck -- "Settled" --> Settle["Single-Shot Settlement\n• Write worker-<taskId>-a<attempt>.md\n• Update task status/gitSummary/runHistory\n• Coalesce Lead wake via agent.inbox.remove\n• syncGoalDisarm when idle/waiting"]
```

### Execution & Provisioning Invariants
1. **Dual-layer isolation**: `tools.restrict({ allow })` shrinks the tool schema visible to the LLM (eliminating ~120+ irrelevant tools and ~22 KB `<available_skills>` when `skill` is excluded), while `tools.guard` enforces hard security boundaries synchronously on every call.
2. **Role-specific isolation profiles**:
   - **Lead**: When `toolIsolation === 'strict'`, `lead_planning` restricts Lead to `MISSION_LEAD_PLANNING_TOOLS` + `core-read` + `web` + `mnemon-read` (hiding execution-only tools during `planning`), then `lead_executing` switches to `MISSION_LEAD_TOOLS` (`mission-lead`) + `core-read` + `mnemon-core` (when Mnemon enabled) + plan-approved safe groups (plus `ask_user_question`) alongside `MISSION_EXECUTION_POLICY`. Restored unconditionally on seal, clear, cancel, or dispose. When `toolIsolation === 'workers-only'`, Lead keeps its global tools while children remain isolated. When `'off'`, `tools.restrict` is skipped (security `tools.guard` STILL runs!).
   - **Worktree Worker**: `core-read` + `core-dev` + `mnemon-read` + task/plan-approved `toolGroups`/`skills` + Agency persona overlay.
   - **Readonly Worker / Scrutiny Validator**: Strict `READONLY_ALLOWED_TOOLS` subset + `mnemon-read` (never write/shell/delegation tools); `mission_git_inspect` is excluded when `!isGitReady`.
   - **User Testing Validator**: Read-only tools + bounded `bash`/`pwsh` (`checkUserTestingTool` PowerShell/POSIX quote, backtick, here-string, `$var=cmd` assignment & `$null`/`NUL`-aware scanner + `realpath.native` Windows 8.3 containment) **only** when running inside an isolated `integrationWorktree` (`allowShell: true`); on non-Git or readonly-only Missions (`allowShell: false`), shell tools are hidden from `tools.restrict` and blocked fail-closed by `guard.js` (Rule R10).
   - **Mission-scoped read-only DSH spill reads (`0.4.4`)**: `read`, `read_image`, `grep`, and `mission_fs_inspect` (`op: 'read' | 'grep'` only) permit reading single regular spill files (`<tmpdir>/dsh-spill-*/session-<12hex>/<file>` or configured `<spillRoot>`) belonging to the active Mission tree's session IDs (Lead, Workers, Validators, Planning Researchers, including `session.header.id`), while rejecting `list`/`glob`/write/shell/symlinks/raw `..` traversal/foreign sessions.
   - **Anti-blinding safety (`capabilities.js`)**: `applyAgentIsolation` never intersects an agent down to zero file-reading tools when the host exposes readable FS tools or `mission_fs_inspect` is active.
3. **Hard-Denylist (NEVER grantable via plan or `mission_grant_capabilities`)**:
   `subagent`, `spawn_subagent`, `create_agent`, `summon_expert`, `summon_experts`, `summon_expert_team`, `get_expert_team`, `list_expert_teams`, `team_task_create`, `team_task_update`, `create_goal`, `update_goal`, `complete_goal`, `clear_goal`, `disarm_goal`, `undo_*` (plus groups `agency` and `undo`).
4. **Tier failover & transient upstream retry boundary (`0.4.4`)**: Provider/model/route rejections mark the pool tier `degraded` for the current Mission and fail over to the next healthy tier. Worktree errors, guard denials, and user aborts NEVER trigger tier failover. Retryable upstream gateway/transport errors (e.g., Cloudflare HTTP `524 origin_response_timeout`, `502`/`503`/`504`/`429`, `ECONNRESET`/`ETIMEDOUT`, `retryable: true`) do **not** permanently degrade Worker Pool tiers; instead they auto-retry with strictly bounded attempts (`maxRetries: 2`, in-step `agent/request-error` fallback `inStepMaxRetries: 2`), backoff capped at `15s` (respecting `retry_after` and remaining job deadline), immediate abort on `/mission pause`, `forget()`, or `dispose()`, and Tier-2 live-activity `retrying` telemetry (re-registering child isolation on pre-activation retries).
5. **Wake coalescing & `syncGoalDisarm`**: Rapid Worker completions coalesce unread Lead wake notices via `agent.inbox.remove(oldId)` so Lead receives one combined wake turn with zero lost events; post-seal wakes are suppressed; `syncGoalDisarm` prevents Goal auto-arm loops when no jobs are pending or after review dismissal/settlement.
6. **Single-shot terminal settlement**: `claimTerminalSettlement(job)` guarantees a late subagent callback arriving after timeout or abort cannot overwrite settled task state, phase, or validation attempts.

---

## 3. Integration, Validation, Recovery & Seal Workflow

```mermaid
flowchart TD
  DoneWorkers["All milestone tasks settled\n(runningJobs == 0)"] --> IntCall["Lead calls mission_integrate"]
  IntCall --> Topo["Serial topological merge (blocked_by order)\ninto mission/<slug>/integration worktree\n(Lead checkout NEVER touched)"]
  Topo --> ScopeCheck["Net-diff write_scopes check\ngit diff --name-status -M -C base..head"]
  ScopeCheck -- "Violation" --> OOS["Mark task out_of_scope\nHold out of integration · block validation"]
  ScopeCheck -- "Clean" --> Merge{"git merge --ff-only\nelse --no-ff"}
  Merge -- "Conflict" --> Conflict["git merge --abort immediately\nPreserve Worker branch/worktree\nSurface conflictFiles"]
  Merge -- "Merged" --> Merged["Advance integrationHead\n(next dependent tasks branch from here)"]

  OOS & Conflict --> Recover["Recovery Paths (no Mission restart)\n• Retry task with reset_worktree: true\n• Or mission_add_fix_tasks with supersedes_task_ids\n  (replacing failed/out_of_scope/conflict task)"]
  Recover --> DoneWorkers

  Merged --> ValCall["Lead calls mission_validate\n(candidate_report or contained report_path)"]
  ValCall --> Reserve["Write-ahead ADR-0001 Budget Reservation\n1 attempt reserved in active bucket\n(milestoneId | __final__ | __mission__)"]
  Reserve --> Scrutiny["Stage 1: Scrutiny Validator (readonly)\non integration worktree (or workspace)"]
  Scrutiny -- "RETRY / ERROR" --> SkipUT["Skip User Testing (save tokens)\n(unless validator_kind='user_testing')"]
  Scrutiny -- "PASS / PASS_WITH_NOTES" --> UTCheck{"validatorMode == 'dual'?"}
  UTCheck -- "single" --> Receipt
  UTCheck -- "dual" --> UserTest["Stage 2: User Testing Validator (black-box)\nIsolated integration worktree\nPost-run git status --porcelain check"]
  UserTest -- "Tracked mutation" --> Restore["Restore worktree to validated HEAD\nFail closed → RETRY"]
  UserTest -- "PASS / PASS_WITH_NOTES" --> Receipt["Evaluate assertion_results (fail-closed)\nBind validatedHeadSha + validatedPlanHash\nUnlock milestone / cumulative acceptance"]

  SkipUT & Restore --> FixOrEsc{"Budget exhausted\nin blocking bucket?"}
  FixOrEsc -- "No" --> FixTasks["Lead calls mission_add_fix_tasks\n(bound to failing assertion_ids, ≤32 total)\nResets milestone receipt → dispatch → re-validate"]
  FixTasks --> DoneWorkers
  FixOrEsc -- "Yes" --> Escalate["Lead calls mission_complete → Escalation Card\n• Seal with warning\n• Grant 1 extra round (absolute ceiling)\n• Pause"]

  Receipt --> MoreM{"More milestones or\ncumulative final needed?"}
  MoreM -- "Yes" --> DoneWorkers
  MoreM -- "All required assertions PASS\non latest headSha & planHash" --> Seal["Lead calls mission_complete\n• Remove clean/merged worktrees (preserve unmerged/unknownIgnored)\n• Remove integration checkout, keep integration branch ref\n• Complete synced Goal UI & restore Lead tools.restrict\n• Write summary.md & final <repo>/.mission/ mirror\n• Emit exact git merge <integration-branch> handoff"]
```

### Integration, Validation & Recovery Invariants
1. **Net-diff `write_scopes` enforcement**: Checked against the net range diff (`git diff --name-status -M -C -z base..head`)—what actually merges into integration—so a Worker retry that cleanly reverts an accidental out-of-scope edit passes without destructive history rewrites.
2. **Clean recovery without Mission restart**:
   - `mission_dispatch({ task_ids, reset_worktree: true })` resets a failed or `out_of_scope` task's branch back to a clean base before re-running.
   - `mission_add_fix_tasks` supports `supersedes_task_ids` so a fix task in the same milestone can cleanly replace a broken/conflicting/`out_of_scope` task once integrated.
3. **Soft `steer()` wrap-up & partial timeout reports**: For Workers with `timeoutMs >= 300_000`, Mission sends a soft `childAgent.steer(...)` warning at `max(80% of timeout, timeout - 120s)` instructing the Worker to wrap up and commit cleanly. If the hard timeout still fires, Mission inspects partial commits/dirty files, writes a partial `worker-<taskId>-a<attempt>.md` report, and wakes Lead with actionable progress evidence.
4. **Dual validation lock, Windows junctions & non-Git adaptation**: `validatingStarting` stays held across the Scrutiny → User Testing handoff so concurrent dispatches cannot slip in. `ensureIntegrationNodeModules` links `node_modules` ONLY into the read-only integration worktree (using unprivileged `'junction'` on `win32` and `'dir'` on POSIX, unlinked cleanly via `samePathCrossPlatform` + `stripWinExtendedPrefix`). After User Testing in Git mode, any tracked file mutation fails closed (`RETRY`) and resets the integration worktree. When `!integration && !isGitReady`, `mission_git_inspect` is omitted from Validator allowlists and Validator prompts drop all Git/integration instructions in favor of direct workspace verification (`read`/`glob`/`grep` or `mission_fs_inspect`).
5. **Per-milestone validation budget (ADR-0001)**: Each `mission_validate` reserves 1 write-ahead attempt in the active bucket (`<milestoneId>`, `__final__`, or `__mission__`). Bounded transient upstream retries (e.g., Cloudflare 524) inside `startKind` reuse that same reserved attempt without burning extra validation budget. Terminal `ERROR`/timeout consumes the reserved attempt but not a verdict round. Diagnostic runs (`allow_unmerged: true`) NEVER mint milestone or cumulative receipts and NEVER authorize an ordinary seal.
6. **Cumulative final acceptance**: Earlier milestone receipts are historical, never waivers for regressions. `mission_complete` verifies every required assertion across all milestones passed on the latest `integrationHead` and current `planHash`.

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
    Route --> Store["$DSH_HOME/storages/mission-pilot/\nworkspace-profiles.json\n(atomicWriteSyncSafe · 19 override keys · zero repo files)"]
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
   - Because state schema v4 is strictly additive, active sessions created under `0.4.5` remain loadable on earlier `0.4.x` releases without manual migration.
