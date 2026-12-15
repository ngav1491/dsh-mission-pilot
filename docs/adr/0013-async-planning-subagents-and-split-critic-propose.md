# ADR-0013: Asynchronous Planning Subagents & Split `mission_critic_plan` / `mission_propose_plan`

- **Status**: Accepted (0.6.0)
- **Date**: 2026-12-14
- **Supersedes / Refines**: [ADR-0005](0005-leader-interviewer-and-plan-critic.md) inline Critic/research timing, [ADR-0010](0010-planning-state-machine-and-critic-modes.md) `planningState` & `pendingReview` transitions, [ADR-0012](0012-strict-final-plan-critic-scope-freeze-and-todo.md) pre-card blocking Critic placement.

## Context

In `0.6.0` through ADR-0012, Workers and Validators ran asynchronously in the background (`plan.jobs`, `ActiveAgentsStrip`, `recentJobs`, `reports/*`, and `enqueueLeadWake`), whereas both Planning subagent waves had two remaining architectural seams:

1. `mission_propose_plan` owned too many concerns in one blocking tool call — contract/Quality Gate validation, **inline** synchronous `await runPlanCritic(...)`, Git baseline bootstrap, persona lookup, and `PlanReviewPanel` card presentation — trapping the Adversarial Plan Critic inside a tool call instead of giving it first-class subagent visibility (`plan.jobs`, live chat link, individual report file, `recentJobs`, and `enqueueLeadWake` summary delivery).
2. `mission_planning_research` (`curator.js`) likewise awaited `Promise.all(runOne)` inside the tool call rather than dispatching `capability_curator`, `codebase_scout`, and `web_researcher` into `plan.jobs` and delivering findings back to Lead via `enqueueLeadWake`.

At the same time, asynchronous planning subagents must preserve the strict sequential planning workflow:

**`Leader → mission_planning_research (async) → ask_user_question → Draft Plan → mission_critic_plan (async) → mission_propose_plan({ use_verified_draft: true }) → PlanReviewPanel → Approve (Mức A)`**

## Decision (Phương án A + 2B)

### 1. First-Class Async Lifecycle for All Planning Subagents (`plan.jobs` + `recentJobs` + Reports + `enqueueLeadWake`)

- **Shared lifecycle (`research` & `planning_critic`)**:
  - `runPlanningResearch` (`curator.js`, with `opts.sync !== true`) creates one `plan.jobs` entry per requested research subagent (`role: 'research'`, `researchRole`), registers it with `trackMissionChild`, sets `plan.planningState = 'researching'`, disarms Goal (`syncGoalDisarm`), persists, and returns `{ ok: true, status: 'started', started: [...], results: [] }`. Individual agent reports write to `reports/research-r<run>-<role>-<id>.md` via `writeResearchReport`, record into `plan.recentJobs` (with `researchRole`), persist consolidated `research.md` via `recordPlanningResearch`, reset `planningState = 'drafting'`, and wake Lead via `enqueueLeadWake(..., { role: 'research', ... }, { immediate: true })`.
  - `launchCriticJob` (`plan-review.js`, used by both `criticPlan` in `blocking` mode and post-card `advisory` mode; `/mission critic` also wires `sharedJob` into `plan.jobs`) runs `svc.runPlanCritic(..., { sharedJob: criticJob })` with `role: 'planning_critic'`, writes `reports/critic-r<round>-<id>.md` via `writeCriticReport`, records `recentJobs`, and (in `blocking` mode) wakes Lead with the structured verdict + findings + report path via `enqueueLeadWake(..., { role: 'planning_critic', ... }, { immediate: true })`.
  - `plan-critic.js` accepts `opts.sharedJob`, mutating it in place across retries/failover and skipping `untrackMissionChild` during intermediate transient retries.
  - `noteLeadTurnEnded` (`planning-orchestrator.js`) exempts `planningState` `'researching'` and `'critiquing'` (and active `research`/`planning_critic` jobs in `plan.jobs`) so Lead ending its turn to wait for background planning subagents never triggers `'stalled'`.

### 2. Split `mission_critic_plan` and Streamlined `mission_propose_plan`

- **New Lead planning tool `mission_critic_plan`** (`tools.js`, `capabilities.js`, `guard.js`, `plan-review.js`):
  - Validates single-pass plan contract (`validatePlanContractAll`), capability Hard-Denylist/readonly checks, and calibrated Plan Quality Gate via shared `validateProposalCandidate`, persisting `plan.pendingReview` (`candidatePlanHash` + normalized `proposal`).
  - If `deep` + `blocking` applies (`effectiveBlockingCriticRounds > 0 && meetsCriticThreshold`) and no valid cached verdict exists for `candidatePlanHash`, starts `planning_critic` asynchronously (`planningState = 'critiquing'`, `pendingReview.status = 'critiquing'`) and returns `{ status: 'critic_started', ready_to_propose: false, candidatePlanHash, started }`.
  - If non-blocking or already cached (`APPROVE`/`APPROVE_WITH_NOTES` or loop-capped `REVISE`), returns `{ status: 'not_required'|'cached_approved'|'cached_loop_cap', ready_to_propose: true, candidatePlanHash }`.
- **Streamlined `mission_propose_plan`**:
  - Supports `use_verified_draft: true` via `hydrateProposalInput(plan, args)` so Lead opens the Review Card without re-emitting the entire JSON payload while computing the exact same `candidatePlanHash`.
  - Never calls `await svc.runPlanCritic(...)` synchronously inline. In `deep` + `blocking` mode, verifies `stats.lastCritic` matches `candidatePlanHash`:
    - Missing/skipped verdict throws an actionable error requiring `mission_critic_plan` first.
    - `ERROR` fails closed (`status: 'critic_error'`, `planningState = 'stalled'`, `concludeTurn()`, `syncGoalDisarm`).
    - Unresolved `REVISE` before `maxPlanCriticRounds` returns `{ status: 'revise', approved: false }` instructing Lead to revise and call `mission_critic_plan`.
    - `APPROVE`/`APPROVE_WITH_NOTES` or loop-capped `REVISE` (`criticBypassedByLoopCap = true`) opens `PlanReviewPanel` (with the red warning banner on loop cap) and freezes `approvedWriteScopes` / immutable `plan-v<N>.md` on approval (ADR-0012 Mức A).

### 3. Strict Phase-Transition Guards & Rescue / UI Parity

- **Guard (`guard.js` + `controller.js`)**:
  - `checkPlanningTool` adds `inFlightResearch`, denying `ask_user_question`, `mission_critic_plan`, `mission_propose_plan`, and duplicate `mission_planning_research` with `MISSION_PLANNING_RESEARCH_IN_FLIGHT` while research subagents are running.
  - `inFlightCritic` (`blocking` mode) continues denying `ask_user_question`, `mission_propose_plan`, and `mission_critic_plan` with `MISSION_PLANNING_CRITIC_LOCKED`.
- **Artifacts, Projection, Commands & UI**:
  - `inspectArtifact` / `inspectArtifactTool` add `research_report` (`research-*.md`) and `critic_report` (`critic-*.md`).
  - `projection.js` (`jobCountsOf`, `buildMissionWireView`), `index.js` (`parseMissionProjectionView`), and `commands.js` (`renderStatus`, `handleRescue`, `/mission clear`) track `runningResearch` and `runningCritics` alongside `runningWorkers` and `runningValidators`.
  - `client-src/` (`00-runtime-and-i18n.js`, `35-summary-and-badges.js`, `40-mission-dock.js`, `55-plan-and-agents.js`, `60-mission-board.js`) renders explicit badges for `planning_critic` and `research` sub-roles (`codebase_scout`, `capability_curator`, `web_researcher`), `'researching'`/`'critiquing'` states, live timers, and Dock/Board pills with 100% EN/VI key parity.

### 4. Option-B Seam Preservation

`curator.js` continues to import zero orchestration modules (`controller.js`, `session-lifecycle.js`, `planning-orchestrator.js`, `plan-critic.js`, `plan-review.js`, `host-adapter.js`). Async persistence/wakeup/recent-job recording in `curator.js` travels exclusively through narrow frozen `CURATOR_PORT_KEYS` declared in `ports.js`.

## Consequences

- Every Mission subagent type (Worker, Scrutiny, User Testing, Planning Research, Plan Critic) shares one uniform operational model: background execution inside `plan.jobs`, live streaming card on WebUI, inspectable `reports/*.md` + `recentJobs` history, `/mission rescue` support, and concise summary wakeup via `enqueueLeadWake`.
- No subagent is trapped inside a synchronous tool call awaiting hundreds of seconds inside another subagent's tool execution.
