# ADR-0008: DSH 0.2.2-rc.5 Host Contract Alignment & Plan Critic Hardening

- **Status:** Accepted (0.5.2)
- **Date:** 2026-12-13
- **Builds on:** [ADR-0002](0002-capability-isolation-and-curation.md) (Capability Isolation), [ADR-0004](0004-cross-platform-windows-git-bootstrap-and-workspace-config.md) (Cross-Platform & Doctor), [ADR-0005](0005-leader-interviewer-and-plan-critic.md) (Leader Interviewer & Plan Critic), [ADR-0007](0007-adversarial-verifier-and-stall-watchdog.md) (Stall Watchdog)

## Context

A forensic audit of `0.5.1` sessions against real DSH `0.2.2-rc.5` runtime packages (`@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-scope`, `@deepseek-ai/dsh-system-prompt`, `@deepseek-ai/dsh-subagent`, `@deepseek-ai/dsh-agent-preset-registry`) identified six systemic host-contract mismatches:

1. **Preset-scope tool blindness**: In DSH `0.2.2-rc.5`, core tools (`read`, `write`, `edit`, `glob`, `grep`, `bash`, `pwsh`, `web_search`, `ask_user_question`, `subagent_fork`, `workflow`, etc.) are registered on each Agent's **Preset scope** (`bindScopeParent(agent, presetKey)`), not on global layers. Calling `tools.definitions()` unscoped hid `read`/`glob`/`grep` and `core-dev`, causing `runEnvironmentDoctor` on Linux to falsely activate `mission_fs_inspect` and `tools.restrict` / `discoverCapabilitiesCatalog` to drop core tools.
2. **`steer()` collision with DSH `attachStructuredRuntime`**: `dsh-subagent` wraps every subagent using `outputSchema` (`planning_critic`, `validator_scrutiny`, `validator_user_testing`) with `canComplete = () => child.inbox.nextStep.length === 0 && child.inbox.nextTurn.length === 0`. Calling `childAgent.steer()` (from soft-wrapup timers or Watchdog Stage 1) injected an inbox turn mid-step, making `structured_output` reject with `Process pending messages before submitting structured output.`.
3. **Cordis HMR config reload isolation loss**: Updating plugin settings via DSH WebUI restarts the Cordis plugin (`controller.dispose()` lifts Lead's `tools.restrict`), leaving a newly mounted controller hydrating state in `getPlan()` without re-applying `applyLeadIsolation`.
4. **Profile-mode `DSH_PACKAGE_DEP_ROOTS` omission**: Under `/root/.dsh/profiles/web`, `schemaAnchor` resolves to `/root/.dsh/profiles/web`, omitting `/usr/lib/node_modules/@deepseek-ai` so readonly children (`planning_critic`, `worker_readonly`, `scrutiny`) and `mission_fs_inspect` hit `MISSION_READONLY_PATH_DENIED` when reading DSH install files.
5. **Plan Critic churn, false-error throws, and `auto` friction**: Running Plan Critic in `auto` mode (`maxPlanCriticRounds = 2` default), throwing on recoverable `REVISE` instead of returning structured feedback, missing runtime read-call limits (`12` soft / `18` hard), hashing only tasks/assertions (`computePlanHash` without `capabilities`, `designOptions`, `risks`, `clarifications`), and overloading `inFlightReview` (which falsely exempted `planning_critic` from Stall Watchdog checks) caused repeated Plan Critic timeouts and review-card lockups.
6. **DSH `0.2.2-rc.5` preset delegation/management tools & dead options**: `subagent_fork`, `workflow`, `interrupt_agent`, and `plugin_manager` existed outside `HARD_DENYLIST`, `exit_plan_mode` needed explicit inclusion in `READONLY_DENIED_TOOLS`, and `subagents.startActivation({ suppressRuntimeContext: true })` was a dead no-op option.

## Decision

### 1. Preset-Scope Tool Discovery (`schema.js`, `capabilities.js`, `platform.js`, `commands.js`)
- `schema.js` adds `@deepseek-ai/dsh-scope`-backed `resolveAgentPresetScope(agent)` (`scopeParentOf(scopeOf(agent.ctx))`), keeping `platform.js` strictly `node:*`-only (Rule R11) by injecting `agent` and `resolvePresetScope` at call sites (`controller.js`, `commands.js`).
- `capabilities.js` `collectGlobalToolDefinitions(ctx, scope)` unions `tools.definitions()`, `tools.definitions(presetScope)`, and `tools.definitions(scope)`. `expandToolAllowlist` unions live discovered tools with `staticGroupMap[groupId]` for static core groups so preset tools are never dropped.
- `platform.js` `collectLiveToolNames(ctx, agent, resolvePresetScope)` checks `tools.definitions()`, `tools.definitions(presetScope ?? targetAgent)`, `tools.view(targetAgent).restrictableNames`, and `ctx.get('agents')?.list?.()?.[0]` fallback.

### 2. Zero-Inbox Notice Channel & `steer()` Boundary (`controller.js`, `curator.js`, `test/dsh-host-contracts.test.js`)
- **Strict separation by `outputSchema`**:
  - **Worker** (free-form completion, no `outputSchema`): keeps `armJobDeadline` soft-wrapup `steer()` and Watchdog Stage 1 `steer()`.
  - **Validator** (`VALIDATOR_OUTPUT_SCHEMA`): removes soft-wrapup `steer()` completely (restoring clean `0.4.6` behavior bounded by `validatorTimeoutMs`) and never receives Watchdog Stage 1 `steer()` (Watchdog records RAM `warning` telemetry only).
  - **Plan Critic** (`PLAN_CRITIC_OUTPUT_SCHEMA`): removes `steer()` completely; `onAgentCreated` registers `systemPrompt.context({ name: 'mission:wrapup-notice', order: 660, required: true, text: () => childWrapUpNotices.get(childId) || '' })` on `planning_critic`, populated by `setChildWrapUpNotice(...)` on soft read-budget threshold or Watchdog Stage 1. `required: true` guarantees delivery under `suppressRuntimeContext()` via `refreshContext()` with zero `child.inbox` mutation.
  - **Planning Research** (`codebase_scout`, `web_researcher`, `capability_curator`): removes `softTimer` `steer()` (clean `0.4.2–0.5.0` behavior) and receives Watchdog telemetry only.
- Remove dead `suppressRuntimeContext: true` from `subagents.startActivation(...)` in `curator.js` (`applyAgentIsolation` owns `systemPrompt.suppressRuntimeContext()`).

### 3. Cordis HMR Lead Isolation Recovery (`controller.js`)
- `getPlan(agent)` detects hydrated non-`completed` plans whose `agent` lacks an active `leadIsolationDisposers` entry and triggers asynchronous recovery via `rehydratingIsolation` (`WeakSet`) -> `applyLeadIsolation(agent, loaded, loaded.phase === 'planning' ? 'lead_planning' : 'lead_executing')`.
- `applyLeadIsolation` guards `if (closed || !rootIsLive(agent))` after awaits so stale disposers never linger after unmount.

### 4. Profile-Aware `DSH_PACKAGE_DEP_ROOTS` (`schema.js`, `controller.js`, `platform.js`)
- `resolveDshInstallRoots(input)` in `schema.js` (and `controller.js` `resolveDshPackageDepRoots` delegate) collects `@deepseek-ai` dependency roots from both `schemaAnchor` (e.g., `/root/.dsh/profiles/web`) and the running DSH package (`@deepseek-ai/dsh`, `DSH_INSTALL_DIR`, and existing `argv1`/fallback locations).
- `controller.js` `fsInspect()` forwards `readonlyDepRoots` into `platform.js` `executeFsInspect` (`resolveContainedTarget`, preserving sensitive-segment blocking).

### 5. `deep`-Only Plan Critic, Bounded Read Budget & Non-Error `REVISE` (`models.js`, `plan-review.js`, `guard.js`, `controller.js`, `tools.js`, `client-src/00-runtime-and-i18n.js`)
- **Mode & Default**: `shouldRunCritic` runs **only** in `deep` mode (`plan.deepPlanning && (worktreeTasks.length >= 1 || tasks.length >= 3)`). `DEFAULT_MAX_PLAN_CRITIC_ROUNDS` becomes `1` (range `0..5`, still configurable globally and per workspace; mirrored in `client-src/00-runtime-and-i18n.js`).
- **Runtime Read Budget (`12` soft / `18` hard)**: `controller.js` tracks `criticReadCalls` on `planning_critic` `onToolResult` across `PLAN_CRITIC_READ_BUDGET_TOOLS`. Call `12` sets `mission:wrapup-notice`; `guard.js` `checkPlanCriticReadBudget` blocks `>= 18` read calls with `MISSION_CRITIC_READ_BUDGET_EXCEEDED` while keeping `structured_output` and `working_directory` unblocked.
- **Non-Error `REVISE` & Input Hashing**: Before loop cap, `REVISE` returns structured `{ status: 'revise', approved: false, ready_task_ids: [], feedback, message: feedback }` instead of throwing an Error. `computeCriticInputHash` hashes `planHash`, `title`, `summary`, `designOptions`, `risks`, `capabilities`, and `clarifications`.
- **Separated `inFlightCritic`**: Critic execution uses `plan.inFlightCritic` alongside `plan.inFlightReview` so Critic runs no longer exempt `planning_critic` from Stall Watchdog supervision while `guard.js` still locks concurrent `ask_user_question`.

### 6. DSH `0.2.2-rc.5` Preset Tools Security (`capabilities.js`, `guard.js`)
- Add `'subagent_fork'`, `'workflow'`, `'interrupt_agent'`, and `'plugin_manager'` to `HARD_DENYLIST` (`capabilities.js`), and `'subagent_fork'`, `'workflow'`, `'plugin_manager'`, `'exit_plan_mode'` to `READONLY_DENIED_TOOLS` (`guard.js`).

## Invariants

1. `platform.js` remains `node:*`-only with zero imports from `schema.js` or host packages (preserves `scripts/doctor.mjs` & Rule R11).
2. Subagents using `outputSchema` (`planning_critic`, `validator_scrutiny`, `validator_user_testing`) NEVER receive `childAgent.steer()` from timers or Watchdog.
3. `mission:wrapup-notice` always registers with `{ order: 660, required: true }` on `planning_critic` so it survives `suppressRuntimeContext()` with zero `inbox` perturbation.
4. `resolveDshPackageDepRoots` exposes only existing/explicit `@deepseek-ai` roots and `executeFsInspect` / `checkReadonlyTool` continue blocking `.env`/secret paths inside those roots.
5. `test/dsh-host-contracts.test.js` runs against real `@deepseek-ai/cordis`, `@deepseek-ai/dsh-scope`, `@deepseek-ai/dsh-system-prompt`, and `@deepseek-ai/dsh-tools` packages to prevent silent host-contract drift.

## Consequences

- Lead, Workers, and Validators recover native `read`/`glob`/`grep`/`core-dev` under Preset-scoped DSH `0.2.2-rc.5` without false FS fallback or blinding.
- `planning_critic` and Validators never fail `structured_output` with `Process pending messages before submitting structured output.`, `auto` mode plans skip Plan Critic cleanly, and `deep` mode defaults to 1 fast bounded Critic round (`12/18` reads, non-throwing `REVISE`). *(Superseded by ADR-0010: rounds default 0; critic is post-card advisory by default.)*
- Active Missions recover strict `tools.restrict` isolation seamlessly after WebUI config updates (`dsh-hmr`).

---

## v0.6.0 Phase 0 Amendment — Volatile Settings Lifecycle Correction & Host-Safety Hardening

> **Correction (2026-12-13, v0.6.0 Phase 0).** §3/Context item 3 above implies that a WebUI settings save restarts the Cordis plugin fiber. That is inaccurate for volatile-only updates: DSH commits volatile configuration **in place** via `_commitVolatile` (the plugin `Config` object is mutated and readers observe new values on their next `inspectConfig`/unwrap) **without disposing/re-mounting the fiber**. Fiber restarts (HMR) happen only on code/bundle changes, not on volatile setting writes. The HMR isolation-recovery mechanism in §3 remains necessary for genuine reloads; it is not the settings-save path.
>
> Phase 0 additionally: (a) unifies config reads behind the single unwrapped `safeConfigSnapshot` path (workspace overrides merge only after unwrap; the raw-merge `effectiveConfigFor` bypass is removed), (b) adds a Mission-side activation budget (ceiling `<=` host pool `8`, default `6` with validator/planning headroom) with bounded backpressure on `ACTIVATION_LIMIT_REACHED` and stopping-unconfirmed budget accounting, (c) recovers isolation for resumed Mission children fail-closed, (d) makes `rootOf()`/`checkToolGuard` throw-proof for foreign agents, (e) hardens HMR-overlap registration and bounds child cleanup on `controller.dispose()`, (f) centralizes the zero-`steer()` invariant in `canSteerChild`, and (g) disables the blocking Plan Critic by default (`DEFAULT_MAX_PLAN_CRITIC_ROUNDS = 0`) with separated `inFlightReview`/`inFlightCritic` locks.
