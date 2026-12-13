# ADR-0005: Structured Pre-Plan Leader Interviewer & Deep-Mode Adversarial Plan Critic

- **Status:** Accepted (0.5.0)
- **Date:** 2026-12-11
- **Builds on:** [ADR-0002](0002-capability-isolation-and-curation.md) (Capability Isolation & Curation), [ADR-0003](0003-repo-mission-mirror.md) (One-Way `.mission/` Mirror), [ADR-0004](0004-cross-platform-windows-git-bootstrap-and-workspace-config.md) (Cross-Platform Foundation & Non-Git Adaptation)

## Context

Live planning runs in `@local/dsh-mission-pilot` (`0.4.6`) exposed two structural gaps in the pre-approval phase:

1. **Unstructured, unobservable pre-plan clarification**:
   - `MISSION_PLANNING_POLICY` (`tools.js`) referenced `ask_user_question` only as prose guidance, and `kickoffMessageText` (`util.js`) did not enforce code-first grounding before interviewing the user.
   - `controller.js` (`renderPromptContext`) tracked `researchRuns`, `catalogSearches`, `researchArtifact`, and `qualityRetries`, but had zero observability of whether Lead clarified open requirements, zero durable persistence of user decisions into `$DSH_HOME/.../mission/research.md`, and no deterministic handling of skipped or cancelled question cards (`{ selected: [] }` without `custom`, or `ASK_CANCELLED` under DSH's default `legacy` `dsh-tool-ask-user` mode).
   - Because `uiSession.registerPendingInteraction` renders only one interactive card per session by precedence (`PlanReviewPanel` = `2` > `QuestionFlow` = `1`), allowing Lead to invoke `ask_user_question` while a plan review is in flight (`inFlightReview === true`) risked hiding or colliding with pending user interactions.
2. **Syntactic-only Plan Quality Gate**:
   - `evaluatePlanQuality` (`contract.js`) validated structural completeness (array counts, `80`/`120`-character `worktree` descriptions, `design_options`, `risks`, `assertions`) before opening `PlanReviewPanel`, but never independently checked against live repository files whether cited paths, symbols, and callers exist, whether parallel `worktree` tasks agree on Cross-Task Interface Contracts, or whether `verify_hint` commands are real.
   - Additionally, `PlanReviewPanel` (`@deepseek-ai/dsh-client-ui-user-questions`) only renders **Discuss** and **Approve** actions, and DSH Host (`@deepseek-ai/dsh-user-questions` `assertLiveRoot`) rejects subagent calls to `ask_user_question` (`DELEGATED_CALLER`).

## Decision

Introduce two coordinated planning-phase upgrades in `0.5.0` while preserving all existing module ownership boundaries, Rule R1–R12 invariants, and `SCHEMA_VERSION = 4` backward compatibility:

### Decision 1: Structured Pre-Plan Leader Interviewer (`tools.js`, `util.js`, `guard.js`, `controller.js`, `contract.js`, `artifacts.js`, `state.js`, `plan-review.js`, `projection.js`, `index.js`)

- **Code-first grounding & 5-axis interview protocol**:
  - `MISSION_PLANNING_POLICY` (`tools.js`) and `kickoffMessageText` (`util.js`) require Lead to inspect relevant entrypoints/conventions (or run `mission_planning_research` in `deep` mode) *before* interviewing the user so every question offers code-grounded recommendations rather than generic prompts.
  - Lead triages ambiguity across 5 axes — **(a) Scope & Non-goals**, **(b) Acceptance Criteria & Verification**, **(c) Architecture / Data / API Trade-offs**, **(d) UX / Edge Cases / Cross-Platform**, and **(e) Constraints / Sensitive Permissions** — and batches 1–4 concise questions per `ask_user_question` call (1–2 batches total; skipped cleanly when the specification is already locked).
  - Skipped answers (`{ selected: [] }` without `custom`) fall back to the safest default recorded in `clarifications.assumptions[]` and are never re-asked; dismissed cards (`ASK_CANCELLED`) do not trigger repeat popup loops.
- **Synchronous guard & `onToolResult` observation (zero async `tools/pre-execute`, Rule R6)**:
  - In `controller.js` `checkToolGuard` (strictly synchronous), when Lead invokes `ask_user_question` during `phase === 'planning'`, the controller marks `plan.pendingAskInFlight = true` in RAM and passes `inFlightReview: !!plan.inFlightReview` to `checkPlanningTool`.
  - In `guard.js` `checkPlanningTool` (preserving Rule R1), calling `ask_user_question` while `inFlightReview === true` is denied with code `MISSION_PLANNING_REVIEW_LOCKED` so clarification always completes before `PlanReviewPanel` opens.
  - In `controller.js` `onToolResult`, Lead `ask_user_question` handling runs **before** the child-only `const tracked = findMissionChild(exec.agent); if (!tracked) return` branch (ignoring `MISSION_*` guard denials and `dsh-tool-ask-user` `timed`-mode `{ pending: true }` responses): it clears `plan.pendingAskInFlight = false`, increments `plan.planningStats.clarificationsAsked`, parses JSON `{ answers }` (distinguishing answered vs. skipped items), sets `plan.planningStats.interviewDismissed = true` on `result?.isError` (`ASK_CANCELLED`), stores a structured `lastClarifications` object (`{ status?, summary, answeredCount, skippedCount, cancelled?, decisions?, assumptions?, at }` with bounded `≤ 4 KB` summary) in `plan.planningStats.lastClarifications`, and appends a `[user_clarifications]` section to `$DSH_HOME/.../mission/research.md` via `artifacts.js` (NEVER `<repo>/.mission/`, Rule R5).
- **Structured plan handoff & non-deadlocking 1-time nudge**:
  - `mission_propose_plan` (`tools.js`) accepts optional `clarifications?: { status: 'clarified' | 'locked_spec' | 'skipped_by_user', decisions?: string[], assumptions?: string[] }`, rendered in `PlanReviewPanel` markdown (`buildPlanReviewMarkdown` in `plan-review.js`).
  - `evaluatePlanQuality` (`contract.js`) issues a 1-time, non-deadlocking `interviewNudge` when `deepPlanning === true && (worktreeTasks >= 1 || tasks >= 3) && hasUserQuestions && clarificationsAsked === 0 && !clarifications?.status && !interviewNudged && !interviewDismissed`, setting `plan.planningStats.interviewNudged = true` so subsequent retries never deadlock and standard/headless runs remain unaffected.
- **Additive state, prompt context & projection (schema v4)**:
  - `state.js`, `projection.js`, and `index.js` (`parseMissionProjectionView`) persist and project additive mission-level `deepPlanning`, `clarifications`, and `planningStats` fields (`clarificationsAsked`, `interviewDismissed`, `interviewNudged`, `lastClarifications` [object], `pendingAskInFlight`, `criticRuns`, `criticLoopsUsed`, `lastCritic` [incl. `ok`]) with full backward compatibility (`qualityNudged` stays persisted in `state.js` only); `renderPromptContext` surfaces interview and critic progress in `<mission-state>`.

### Decision 2: Deep-Mode Adversarial Plan Critic (`capabilities.js`, `curator.js`, `controller.js`, `plan-review.js`, `artifacts.js`, `state.js`, `projection.js`)

- **Strictly read-only `planning_critic` role (`capabilities.js` + `guard.js`)**:
  - `capabilities.js` adds role `'planning_critic'` to `buildRoleAllowlist`: admits `read`, `glob`, `grep`, `working_directory`, `structured_output`, `mnemon_recall`, `mnemon_document_search`, plus `mission_git_inspect` **only** when `isGitReady === true` and `mission_fs_inspect` **only** when `fsInspectActive === true`.
  - Explicitly excludes `mission_inspect_artifact` (which is Lead-only in `controller.js`; the Critic reads `research.md` directly via `read` because `trackMissionChild` includes `artifactsDir` in `allowedRoots`).
  - Never admits `ask_user_question`, write/shell tools, or any Hard-Denylist delegation tool (Rule R2). `controller.js` `onAgentCreated` enforces `requireGuardForReadonly('Plan critic subagent')` and `checkReadonlyTool` fail-closed (Rule R1).
- **Option-B-clean Critic runner (`curator.js` — Rule R11)**:
  - `curator.js` exports `PLAN_CRITIC_OUTPUT_SCHEMA` (`verdict: 'APPROVE' | 'APPROVE_WITH_NOTES' | 'REVISE'`, `summary`, `verified_paths`, `critical_findings: Array<{ area, message, evidence }>`, `warnings`, `open_questions`), `PLAN_CRITIC_TIMEOUT_MS = 120_000`, `buildPlanCriticPrompt(candidatePlan, opts)`, `parsePlanCriticOutput(raw)`, and `runPlanCritic(svc, agent, candidatePlan, signal, opts)`.
  - Preserves Rule R11 Option-B seam strictly: zero imports from `controller.js`, `plan-review.js`, `worker-runner.js`, `validation.js`, `worktree.js`, `integration.js`, `projection.js`, or `repo-mirror.js`.
  - Calls `validateLiveConfig(ctx, effectiveCfg, agent, signal)` and fails over across candidate routes in priority order: `live.scrutinyValidator ?? live.validator`, then `workerPool[0..N]` (all non-degraded pool tiers), then `live.lead` (preferring an independent model over Lead when configured).
  - Spawns the Critic via `svc.dispatch` + `onAgentCreated` `applyAgentIsolation` (`suppressRuntimeContext: true`), with direct `subagents.startActivation({ provider: 'spawn', delivery: 'caller', outputSchema: PLAN_CRITIC_OUTPUT_SCHEMA, suppressRuntimeContext: true, ... })` fallback when `svc.dispatch` is absent, under a bounded `120_000` ms `AbortController` linked to `signal` and up to 1 bounded transient retry if deadline remains.
  - Returns normalized `{ ok, verdict: 'APPROVE' | 'APPROVE_WITH_NOTES' | 'REVISE' | 'ERROR' | 'SKIPPED', summary, verifiedPaths, criticalFindings, warnings, openQuestions, childId, modelLabel, error, at }`, cleaning up pending isolation and child tracking in `finally` and failing open (`verdict: 'ERROR'`) rather than throwing uncaught errors.
- **Execution gating, loop cap & fail-open semantics (`plan-review.js`, `controller.js`, `artifacts.js`)**:
  - `controller.js` wires `svc.runPlanCritic` to `curator.runPlanCritic`.
  - Inside `proposePlan` (`plan-review.js`), `svc.runPlanCritic` runs **only when `deepPlanning === true && (worktreeTasks.length >= 1 || tasks.length >= 3)`**, strictly **after** `evaluatePlanQuality` passes and **before** Git Baseline Bootstrap and `PlanReviewPanel` (`userQuestions.ask`). It never consumes ADR-0001 validation budget.
  - Results are cached by `computePlanHash` (`plan.planningStats.lastCritic?.planHash`) so identical re-submissions do not waste LLM calls.
  - Critic findings append to `$DSH_HOME/.../mission/research.md` (`plan_critic` section, never `<repo>/.mission/` in `planning`, Rule R5) and update `plan.planningStats.criticRuns`, `criticLoopsUsed`, and `lastCritic`.
  - Blocking `REVISE` rejections (when `criticalFindings.length > 0`) are capped at `MAX_CRITIC_LOOPS = 1`. When the cap is reached or the Critic errors/times out, `proposePlan` fails open and renders prominent Critic findings/warnings inside `PlanReviewPanel` markdown (`buildPlanReviewMarkdown`) so planning never deadlocks and the user makes the final **Approve** / **Discuss** call.
  - After awaiting `runPlanCritic`, `proposePlan` re-verifies `usable(agent, plan, exec?.signal) && plan.generation === startGen && plan.epoch === startEpoch`, and `plan.inFlightReview = false` is unconditionally restored in `finally`.

## Alternatives Considered

- **Let Plan Critic invoke `ask_user_question` directly** — rejected (impossible under DSH `0.2.2-rc.5`): `assertLiveRoot` rejects `origin === 'subagent'` with `DELEGATED_CALLER`. Instead, the Critic returns `open_questions[]` to Lead so Lead can clarify with the user before re-proposing.
- **Replace `evaluatePlanQuality` with Plan Critic** — rejected: deterministic structural validation catches malformed or underspecified plans in `< 1 ms` with zero LLM cost before spawning a subagent.
- **Run Plan Critic on every standard single-worktree or small `readonly` plan** — rejected: adds unnecessary latency and token cost to lightweight tasks; scoping the Critic to deep plans with code mutations or `>= 3` tasks keeps standard planning fast.
- **Add custom review buttons or inline feedback inputs inside `PlanReviewPanel`** — rejected: `PlanReviewPanel.tsx` in `@deepseek-ai/dsh-client-ui-user-questions` only renders **Discuss** and **Approve** buttons; surfacing Interview Decisions and Critic findings in `PlanReviewPanel` `detail` markdown works natively on DSH `0.2.2-rc.5`.
- **Track `ask_user_question` via an async `tools/pre-execute` hook or persist per-call telemetry into `session.v4.jsonl`** — rejected: violates Rule R6 (zero async `tools/pre-execute` waterfalls and zero high-frequency `session.v4.jsonl` bloat). Synchronous RAM tracking in `checkToolGuard` plus single-completion capture in `onToolResult` avoids overhead completely.

## Invariants

1. **Zero writes to `<repo>/.mission/` during `planning` (Rule R5)**: Both `[user_clarifications]` and `[plan_critic]` records persist strictly to `$DSH_HOME/storages/mission-pilot/sessions/<key>/mission/research.md`.
2. **Option-B seam preserved (Rule R11)**: `capabilities.js` and `curator.js` MUST remain free of imports from `controller.js`, `plan-review.js`, `worker-runner.js`, `validation.js`, `worktree.js`, `integration.js`, `projection.js`, and `repo-mirror.js`.
3. **Deadlock-free planning**: `interviewNudge` fires at most once (`interviewNudged`), `MAX_CRITIC_LOOPS = 1` caps blocking Critic rejections, and Critic timeout/errors fail open with visible warnings in `PlanReviewPanel`.
4. **Strict read-only `planning_critic` containment (Rules R1 & R2)**: `planning_critic` is fail-closed via `requireGuardForReadonly` + `checkReadonlyTool`, excludes `mission_inspect_artifact`, `ask_user_question`, write/shell tools, and Hard-Denylist delegation tools, and respects `!isGitReady` and `fsInspectActive`.
5. **Review-lock & lifecycle safety**: `checkPlanningTool` denies `ask_user_question` with `MISSION_PLANNING_REVIEW_LOCKED` whenever `inFlightReview === true`; `proposePlan` checks `usable(...)`, `generation`, and `epoch` after async awaits and always resets `inFlightReview = false` in `finally`.
6. **Zero `tools/pre-execute` waterfalls (Rule R6) & zero validation budget drain (Rule R9)**: `pendingAskInFlight` updates synchronously in `checkToolGuard` / `onToolResult`, and `runPlanCritic` never touches `plan.validationBudget`.

## Consequences

- **Higher deep-plan fidelity**: Hallucinated file paths, missing callers, scope gaps, and inconsistent Cross-Task Interface Contracts are caught *before* Git Baseline Bootstrap or `PlanReviewPanel` interrupts the user.
- **Deterministic, grounded interviews**: Batched code-grounded questions improve first-pass plan alignment, skipped or cancelled cards no longer trap Lead in popup loops, and confirmed decisions carry cleanly into `research.md` and `PlanReviewPanel`.
- **Zero regression on lightweight flows**: Standard (`planningDepth: 'auto'`) single-worktree and small `readonly` plans skip the Critic with zero added latency, and all additive `planningStats` fields remain backward-compatible under state schema `v4`.

---

## 0.5.1 Addendum — Configurable Critic Loops, `planCritic` Route, Auto-Mode Trigger & Search MCPs

Based on operational feedback from `0.5.0`, `@local/dsh-mission-pilot@0.5.1` extends ADR-0005 without modifying schema v4 persistence or breaking Rule R1–R11 boundaries:

1. **Dedicated `planCritic` route & configurable `maxPlanCriticRounds`**:
   - Adds optional `planCritic` model route (`models.js`, `workspace-config.js`, Sidebar `Models` tab) with fallback priority `live.planCritic ?? live.scrutinyValidator ?? live.validator ?? workerPool[0..N] -> live.lead`.
   - Replaces fixed `MAX_CRITIC_LOOPS = 1` gating in `plan-review.js` with `resolveMaxPlanCriticRounds(cfg)` backed by `maxPlanCriticRounds` (`0..5`, default `2`, per-project overridable; exported `MAX_CRITIC_LOOPS = 2` for backward compatibility). Setting `maxPlanCriticRounds: 0` disables Plan Critic across both modes.
2. **Automatic Plan Critic in `auto` mode for multi-worktree plans**:
   - `proposePlan` now activates `runPlanCritic` automatically whenever `maxPlanCriticRounds > 0` and either:
     - `plan.deepPlanning && (worktreeTasks.length >= 1 || tasks.length >= 3)`, OR
     - `!plan.deepPlanning && worktreeTasks.length >= 2` (parallel `worktree` plans always get path/scope/contract cross-verification before `PlanReviewPanel`).
   - Single-worktree and small `readonly` standard plans continue to skip Plan Critic with zero added latency.
3. **Vetted Read-Only Planning/Research MCP Auto-Admission (`capabilities.js`, `curator.js`, `models.js`)**:
   - Exports `READONLY_RESEARCH_MCP_GROUPS` (`mcp:exa`, `mcp:tavily`, `mcp:context7`, `mcp:brave`, `mcp:brave-search`, `mcp:perplexity`, `mcp:firecrawl`, `mcp:fetch`, `mcp:deepwiki`, `mcp:ref`, `mcp:searxng`, `mcp:kagi`, `mcp:duckduckgo`, `mcp:serper`) and `resolvePlanningResearchMcpTools(catalog, extraGroups)`.
   - Automatically admits non-mutating search/docs MCP tools from vetted groups + per-project `planningMcpGroups` (max `16`, rejecting Hard-Denylist & `SENSITIVE_GROUPS` such as `mcp:frida`, `mcp:windows`, `android`, `agency`, `undo`, `restricted`) into `lead_planning` and `research_web_researcher`.
   - `capability_curator` prompt explicitly audits all installed `mcp:*` groups from `mission_catalog_search` while keeping heavy/unneeded MCPs hidden during execution.
4. **Clean `hiddenGroups`, `working_directory()` Allowance, `mission_fs_inspect` Hints & Live UI Observability**:
   - `computeCapabilitiesSummary` omits `mission-worker`, `mission-lead`, and environment-disabled `mission_fs_inspect`/`mission_git_inspect` from `hiddenGroups` so plans never report misleading `core-read (1)` or `mission-worker (1)` counts.
   - `guard.js` `checkPlanningTool` permits read-only `working_directory()` (empty/omitted `cd`) during `planning` while blocking `working_directory({ cd })` (`MISSION_PLANNING_DENIED`).
   - `controller.js` `getLiveActivity` exposes RAM-only `pendingAskInFlight`, `60-mission-board.js` always renders the compact planning governance summary strip (`Planning: Auto/Deep`, `Interview`, `Plan Critic`) during `phase === 'planning'`, and `platform.js`/`tools.js` harden `mission_fs_inspect` schema descriptions and self-correcting JSON error hints.
5. **Configurable Group A & B Global Advanced Runtime Controls, Raised Critic/Research Defaults, Inspection Budget & Soft Wrap-Up `steer()` (`0.5.1` refresh)**:
   - Raises `PLAN_CRITIC_TIMEOUT_MS` from `120_000` (2m) to `240_000` (4m) and `PLANNING_RESEARCH_TIMEOUT_MS` from `180_000` (3m) to `300_000` (5m), both now configurable via Global Advanced (`planCriticTimeoutMs`, `planningResearchTimeoutMs` `60_000..7_200_000` ms).
   - Removes the hardcoded `240_000` ms `defineTool.timeoutMs` cap on `mission_planning_research` (`tools.js`) so `@deepseek-ai/dsh-tool-call-timeout-policy` never cuts off long research runs before user-configured `planningResearchTimeoutMs`.
   - Adds an explicit **Inspection Budget** (`2–3` parallel read/glob/grep waves, `<= 10–12` calls, targeted `research.md` reads) to `buildPlanCriticPrompt`, plus `unref()`'d cooperative soft wrap-up `steer()` timers in `runPlanCritic` (`~72%` / `-45s`), `runPlanningResearch` (`~75%` / `-45s`), and `controller.js` `armJobDeadline` for `validator` (`~80%` / `-90s`).
   - Exposes **19** new Global-only Advanced settings across **Group A (Timeouts, Watchdog & Retries)** (`planCriticTimeoutMs`, `planningResearchTimeoutMs`, `stallThresholdIdleMs`, `stallThresholdShellMs`, `stallThresholdToolMs`, `stallRepeatErrorStreak`, `transientMaxRetries`) and **Group B (Scale Caps, Quality Floors & Context/Prompt Limits)** (`maxMissionTasks`, `maxMilestones`, `maxAssertions`, `planQualityMinDescStandard`, `planQualityMinDescDeep`, `maxResearchAgents`, `maxResearchSummaryChars`, `maxPersonaChars`, `maxSkillChars`, `maxDispatchPromptChars`, `maxWarmRetryContextChars`, `missionGoalMaxRounds`), bringing total settings to **48** (**22** per-project + **26** global-only).

---

## v0.6.0 Phase 0 Amendment — Soft-`steer()` Addendum Superseded; Blocking Critic Default-Off

> **Supersession notice (2026-12-13, v0.6.0 Phase 0).** The `0.5.1` addendum above (item 5) describes cooperative soft wrap-up `steer()` timers in `runPlanCritic`, `runPlanningResearch`, and `controller.js` `armJobDeadline` for `validator`. **That soft-`steer()` design is explicitly superseded** first by [ADR-0008](0008-dsh-host-contracts-and-critic-hardening.md) §2 (zero-inbox notice channel for `outputSchema` children) and now by the v0.6.0 Phase 0 centralized zero-steer invariant: a single `canSteerChild` guard (`activation-budget.js`) guarantees NO `steer()`/`followup()` ever reaches a child spawned with `outputSchema` (Critic, Validators), regardless of role string; the Stall Watchdog Stage-1 intervention no longer applies to planning children (`research`/`planning_critic`) at all. Nothing in the superseded addendum should be re-implemented.
>
> Phase 0 also changes the Critic default: `DEFAULT_MAX_PLAN_CRITIC_ROUNDS` is now `0` (blocking Critic disabled by default; `>= 1` explicitly opts back into the hardened deep-mode path until Phase 2 replaces it with Post-Card Advisory), `inFlightReview` is set only when the human Review Card actually opens (`inFlightCritic` covers the machine-only pre-card phase with its own Critic-budget-derived stale threshold), the Critic read budget is accounted pre-execution in `checkToolGuard`, and resubmitting an identical plan after a `REVISE` with unresolved critical findings returns the same structured revise instead of silently bypassing the Critic.

> **Closure note (v0.6.0):** ADR-0010 has landed — the Critic placement described here (pre-card blocking) is superseded by the post-card advisory default; this ADR remains the historical record for the Interviewer protocol, which is unchanged.
