# ADR-0011: Controller Decomposition & Narrow Per-Consumer Port Contracts

- **Status:** Accepted (v0.6.0 Phase 3)
- **Date:** 2026-12-13
- **Builds on:** [ADR-0002](0002-capability-isolation-and-curation.md) (Capability Isolation), [ADR-0009](0009-host-adapter-and-activation-budget.md) (Host-Adapter Seam), [ADR-0010](0010-planning-state-machine-and-critic-modes.md) (Planning State Machine & Critic Modes)
- **Supersedes (partially):** the single-module `controller.js` god-object placement and the shared 91-line `svc` object described in earlier ADRs (behavior, exports, and state ownership semantics unchanged; only module boundaries and the wiring contract change)

## Context

After Phases 0–2, `controller.js` was still a ~305 KB / 6,840-line monolith owning session state, planning observation, the advisory Critic registry, the RAM stall watchdog, integration/seal orchestration, and a 91-line shared `svc` object passed wholesale to `plan-review.js`, `worker-runner.js`, `validation.js`, and `commands.js`. Every consumer could reach every internal helper, so renaming or removing one field silently broke unrelated modules, and the planning diagnostics added in Phase 2 (`planningState`, `planningBlockedReason`, `pendingReview`, advisory Critic) had no focused owner. This is Phase 3 of the approved Option-B restructuring (Proposal §3.2, §5.2 Phase 3, §6, §7): decompose the controller into cohesive modules, replace `svc` with narrow per-consumer ports, surface planning diagnostics in the WebUI, and enforce the seams with automated governance tests.

## Decision

### 1. Three focused modules extracted from `controller.js`

| Module | Owns |
|---|---|
| `session-lifecycle.js` (~57 KB) | Session-keyed state maps & ownership (`plans`, `leadIsolationDisposers`, `missionChildren`, `pendingChildIsolations`, session generations, `sessionKey` resolution, rehydrating isolation guards), durable `persist()`/`getPlan()` + HMR isolation rehydration, `applyLeadIsolation`, resumed-child recovery & tracking (`trackMissionChild`, `untrackMissionChild`, `recoverResumedChildProfile`), plan locking (`withPlanLock`), wake coalescing (`enqueueLeadWake`/`flushLeadWake`/`purgeQueuedMissionWakes`), projection publish/view, and bounded `dispose()` teardown (children stopped before isolation lifts, F-06). |
| `planning-orchestrator.js` (~17 KB) | Leader Interviewer observer (`pendingAskInFlight`, `clarificationsAsked`, timed-mode `{ pending: true }` handling, `[user_clarifications]` persistence to `research.md`), planning-stats accounting, stalled-turn detection (`noteLeadTurnEnded` → `stalled`/`lead_turn_ended_without_propose`, `noteLeadPlanningActivity` reset), Post-Card Advisory Critic registry (`trackAdvisoryCritic`/`hasInFlightCritic`/`cancelInFlightCritic`, `advisoryCriticControllers`), and Critic signal linking in `runPlanCritic`. Durable planning-state transitions themselves stay in `plan-review.js` (`setPlanningState`, ADR-0010); this module owns the controller-side observers that feed them. |
| `watchdog.js` (~34 KB) | Zero-LLM RAM Stall Watchdog (`runStallWatchdogTick`, `attachChildResilienceHooks`, child stream/status/error telemetry, in-step transient retries), Stage-1/Stage-2 logic via the centralized zero-steer invariant (`host-adapter.js` `safeSteerChild`, worker-only, ZERO interventions on planning children), opt-in stall abort settlement, wrap-up-notice storage, and `getLiveActivity` backing `POST /api/mission-pilot/live-activity`. |

`controller.js` (~223 KB, down from ~305 KB) becomes the factory/coordinator: it creates the single mission store **inside** `session-lifecycle.js`, wires `host-adapter.js` + the three modules + `plan-review.js` + `worker-runner.js` + `validation.js` + `commands.js`, keeps cross-cutting orchestration that legitimately spans them (integration/lineage, seal, workspace-config routes, `checkToolGuard` glue, goal/team sync wiring, `tools/change` refresh), and exposes the exact same public controller API (`createController` return surface unchanged — zero external/test breakage by construction; the full pre-existing suite is the proof).

Extraction is **verbatim** (moved bodies keep their original logic and comments); cross-module calls go through late-bound callback adapters captured in a shared `lifecycleCallbacks` object, because `forget`/`stopJob`/`finish` legitimately reference each other across the old closure. State maps are shared by reference (destructured from the lifecycle return), never copied.

### 2. Narrow frozen per-consumer ports replace the `svc` god-object

Each consumer now exports a frozen `*_PORT_KEYS` manifest computed as the exact union of its destructured factory keys and its `svc.<key>` reads:

| Port | Keys | Builder (in `controller.js`) |
|---|---|---|
| `planReview` | 27 (`PLAN_REVIEW_PORT_KEYS` in `plan-review.js`) | `buildPlanReviewPort(host)` |
| `workerRunner` | 46 (`WORKER_RUNNER_PORT_KEYS` in `worker-runner.js`) | `buildWorkerRunnerPort(host)` |
| `validatorRunner` | 39 (`VALIDATOR_RUNNER_PORT_KEYS` in `validation.js`) | `buildValidatorRunnerPort(host)` |
| `commands` | 46 (`COMMANDS_PORT_KEYS` in `commands.js`) | `buildCommandsPort(host)` |
| `critic` / `curator` | `CRITIC_PORT_KEYS` / `CURATOR_PORT_KEYS` in `ports.js` | `buildCriticPort` / `buildCuratorPort` |
| `planningOrchestrator` / `watchdog` | `PLANNING_ORCHESTRATOR_PORT_KEYS` / `WATCHDOG_PORT_KEYS` in `ports.js` | `buildPlanningOrchestratorPort` / `buildWatchdogPort` |

`pickPort` copies **only** declared keys present on the internal host object and `Object.freeze`s the result. The internal `host` object itself is never handed to a consumer. Backward compatibility: consumers read their port defensively, so unit tests passing minimal fake ports to `createPlanReview(...)` / `createWorkerRunner(...)` / etc. keep working unchanged (verified by the untouched pre-existing suite).

### 3. WebUI planning diagnostics

`client-src/` surfaces the durable Phase-2 planning state that was previously invisible:

- `planningState` badge with distinct styling (`drafting`/`validating`/`card_open`/`resumable`/`stalled`) in the Plan governance section and a Dock pill for `stalled`/`resumable`.
- `planningBlockedReason` + `planningDiagnostics` banner (gate/detail) when `stalled`/`resumable`/blocked, rendered even before first approval (the Plan view previously showed only "no plan yet"), plus a one-click **Copy resume prompt** helper.
- Post-Card Advisory Critic panel: live "Critic running…" indicator when `inFlightCritic` is active, a **Cancel Critic** action dispatched through the existing `/mission critic cancel` command (no new route — FEATURE-REGISTRY anti-overlap), and the settled `advisoryCritic` verdict badge/summary.
- Deep-planning elapsed/budget indicator from `planningStats` (`planningBudgetMs` vs elapsed).
- Snapshot-primary projection reading (Audit F-11): `useMissionProjection` treats the face store's `getSnapshot()` (including an explicit cleared `null`) as primary; `useProjection` hook is the fallback when `faceOf` is absent — never throws.

100% EN/VI key parity is preserved (new keys added to both `DICT_EN` and `DICT_VI`); `@deepseek-ai/dsh-client-ui-primitives` remains absent from `dsh.client.inject`.

### 4. Automated governance / seam / docs-drift enforcement

`test/phase3-decomposition.test.js` enforces, in CI on every `npm test`:

1. **Option-B import seam gate:** static scan of `capabilities.js` + `curator.js` imports asserting ZERO imports from orchestration modules (`controller`, `session-lifecycle`, `planning-orchestrator`, `watchdog`, `plan-review`, `plan-critic`, `worker-runner`, `validation`, `worktree`, `integration`, `projection`, `repo-mirror`, `host-adapter`).
2. **Narrow port contracts:** each builder's output is frozen, contains ONLY declared keys, is strictly smaller than the old god-object, and does not leak unrelated subsystems (e.g. `commands` port carries no worker-settlement internals; `workerRunner` port carries no Review Card internals).
3. **Docs-match-code gate** (Proposal §6 item 3): `tools.js` policy text and `docs/FEATURE-REGISTRY.md` reflect default `planCriticMode: "advisory"`, zero-steer for `outputSchema`, and contain no stale claims ("AUTO mode runs Critic", "research soft wrap-up steer").
4. **Unit tests** for `session-lifecycle.js` (state ownership, `withPlanLock` serialization, wake coalescing), `planning-orchestrator.js` (stalled detection, advisory cancel), and `watchdog.js` (telemetry without planning Stage-1 steers).
5. **WebUI i18n parity + diagnostics rendering:** EN/VI key parity and `planningState`/`planningBlockedReason`/`advisoryCritic` rendering incl. snapshot-primary fallback without `faceOf`.

### 5. `tools/change` self-loop & isolation race hardening

To prevent DSH's `ScopedLayers.restrict()` emission of `tools/change` from triggering an unbounded refresh loop or clobbering concurrent isolation transitions:

- `subscribeToolsChange` (`host-adapter.js`) coalesces bursts arriving while a refresh is in flight into at most one trailing run, and bounds `inFlight` via `inFlightTimeoutMs` (default `30_000` ms) with monotonic run IDs so a hung refresh never permanently wedges future refreshes.
- `applyLeadIsolation` (`session-lifecycle.js`) serializes per agent (`leadIsolationLocks`) with monotonic sequence checks (`leadIsolationSeq`) across awaits, hashes post-intersection `effectiveAllowTools` alongside raw tools + role + `toolIsolation` (`computeEffectiveAllowTools` in `capabilities.js`), skips caching when `dispose.restrictApplied === false` (so failed/skipped restricts retry), and reserves `{ force: true }` for intentional state transitions (grant/approve/resume/begin/goal change).

## Invariants

1. `capabilities.js` + `curator.js` import zero orchestration modules and never import `host-adapter.js`/`plan-critic.js` (Option-B seam, Rule R11) — now test-enforced (§4.1), not just grep-reviewed.
2. Every consumer receives ONLY its declared frozen port keys; the internal host object is never exposed. Renaming a port field breaks exactly its owner, loudly, in tests.
3. Public controller API surface is byte-for-byte the pre-decomposition contract (`createController` return keys unchanged); `SCHEMA_VERSION` stays 4.
4. Storage boundaries unchanged: `$DSH_HOME/storages/mission-pilot/` sole Source of Truth; `<repo>/.mission/` one-way mirror, never written in `planning`; live telemetry RAM-only via `/api/mission-pilot/live-activity` (Rules R5/R6).
5. Zero-steer invariant unchanged and centralized in `host-adapter.js` (ADR-0009): watchdog Stage-1 steers workers only; planning/validator children are never steered.
6. Planning diagnostics in the WebUI are read-only projections of durable state; the only mutating action (Cancel Critic) goes through the pre-existing `/mission critic cancel` command owner.
7. Docs-match-code is a test gate (§4.3): policy/registry drift fails CI instead of silently misleading the Lead model.

## Consequences

- `controller.js` shrinks from ~305 KB to ~223 KB with the three cohesive modules owning lifecycle/planning/watchdog; remaining controller bulk is cross-cutting wiring (integration, seal, routes, guard glue) whose decomposition would need its own ADR.
- A port-field rename now fails exactly one consumer's contract test instead of corrupting a shared bag at runtime.
- Stuck-in-planning states are visible and actionable in the WebUI instead of invisible forever.
- Phase 3 closes the v0.6.0 Option-B restructuring: host seam (ADR-0009), non-blocking planning (ADR-0010), and controller decomposition (this ADR) are each test-enforced release gates alongside T-10 and the real-host suite.
