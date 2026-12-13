# ADR-0009: Single-Owner `host-adapter.js` Seam, Activation Budget & Real-Host Test Gate

- **Status:** Accepted (v0.6.0 Phase 1)
- **Date:** 2026-12-13
- **Builds on:** [ADR-0002](0002-capability-isolation-and-curation.md) (Capability Isolation), [ADR-0005](0005-leader-interviewer-and-plan-critic.md) (Leader Interviewer & Plan Critic), [ADR-0007](0007-adversarial-verifier-and-stall-watchdog.md) (Stall Watchdog), [ADR-0008](0008-dsh-host-contracts-and-critic-hardening.md) (DSH Host Contracts & Critic Hardening)
- **Supersedes (partially):** the scattered host-contract placement described in ADR-0008 §2–§4 (mechanics now owned by `host-adapter.js`; domain semantics unchanged)

## Context

The TASK-1 forensic audit (`F-01`–`F-19`) verified that ADR-0008's contract fixes match the installed `@deepseek-ai/dsh@0.2.2-rc.5` host, but the *mechanics* were spread across `controller.js`, `dispatch.js`, `schema.js`, `curator.js`, `tools.js`, and `index.js` — and the test suite proved them only against hand-rolled mocks (`steer()` as an array push, `canComplete` re-implemented over fake inboxes, `rootOf` returning `undefined` where the real host throws). Phase 0 (`d2dbf9a`) closed the P0 safety gaps in place (activation budget, resumed-child recovery, throw-proof guard, HMR-safe registration, volatile unwrap unification, Critic default-off). Phase 1 consolidates those mechanics behind one seam and closes the mock-vs-reality blind spots with real-host integration tests. This is Phase 1 of the approved Option-B restructuring (Proposal §3.1a, §5.2, §6); Phases 2–3 (non-blocking planning redesign, `controller.js` decomposition) are explicitly out of scope.

## Decision

### 1. `host-adapter.js` — single owner of every DSH host contract

A new leaf module (imports only `node:*` builtins) owns, exclusively:

| Surface | API | Finding |
|---|---|---|
| Activation pool budgeter | `createActivationBudget`, `withActivationBudget`, `isActivationLimitError`, `HOST_MAX_ACTIVE_SUBAGENTS = 8`, `DEFAULT_MAX_ACTIVE_CHILDREN = 6` | F-01 |
| Safe root + guard wrapper | `safeRootOf`, `isLiveRoot`, `wrapForeignSafeGuard` | F-05.4, F-12 |
| Zero-steer invariant | `canSteerChild`, `assertCanSteerChild`, `safeSteerChild` | F-03 |
| Host module anchoring | `resolveHostModule`, `resolveHostInstallModule`, `importHostModule`, `importHostAnchoredModule`, `loadSchemastery`, `schemaAnchors`, `validateSchemastery`, `resolveSchema`, `resolveDshInstallRoots`, `buildDefaultFallbackPaths` | F-09, F-16 |
| Module-identity probe | `probeHostModuleIdentity` | F-09, F-16 |
| Volatile unwrap | `unwrapVolatileValue`, `readHostConfigSnapshot` | F-02 |
| HMR/disposal safety | `registerCommandSafe`, `registerToolsSafe`, `disposeChildBounded`, `isDuplicateRegistrationError` | F-06 |
| `tools/change` refresh | `subscribeToolsChange` | F-18 |
| Projection publishing | `publishHostProjectionRecord`, `loadHostSessionModule` | F-16 (T-10) |
| Child identity | `isDuplicateChildError` (+ rotation in `dispatch.js`) | F-07 |

`schema.js` becomes a backwards-compatible shim (loaded `schemastery`/`z` singleton, `schemaAnchor`, `resolveAgentPresetScope`, plus re-exports of every locator). `activation-budget.js` becomes a thin re-export shim (Phase 0 test imports keep working). `dispatch.js` re-exports `safeRootOf`. `capabilities.js` and `curator.js` import **zero** orchestration modules and do not import `host-adapter.js` at all (Option-B seam verified by `rg "^import "` — Rule R11); the controller mediates.

### 2. Activation budget ceiling `<= 8` with bounded backpressure (F-01)

The host pool (`maxActiveSubagents`, default **8**) is shared by research ×3, critic, workers, and validators. Mission caps its own concurrent activations at **6** by default (clamped `1..8`), reserving headroom so a full worker wave can never starve validators/planning. `stopping-unconfirmed` children keep counting against the budget until disposal truly finishes (timed bound `120s`). A host `ACTIVATION_LIMIT_REACHED` rejection is detected (`isActivationLimitError`), the Mission slot is released, and the spawn retries **once** after bounded backpressure (`120s` poll wait) — never a hard mid-wave failure.

### 3. Centralized zero-`steer()` invariant (F-03)

`canSteerChild` is the single gate: any child spawned with `outputSchema` (or legacy structured roles `planning_critic`/`validator` without the flag) is **never** steerable, regardless of role string. Every steer call site (Stall Watchdog Stage 1, soft wrap-up) must go through `safeSteerChild`, which re-checks and never throws. Wrap-up guidance for structured children flows exclusively through the non-inbox `mission:wrapup-notice` (`required: true`, ADR-0008 §2). The host gate itself is proven by the real-host suite: a mid-step `steer()` makes the capture tool reject with `Process pending messages before submitting structured output.`; the compliant path captures cleanly.

### 4. Module-identity self-probe (F-09, F-16)

`@deepseek-ai/dsh-scope` tags contexts with a module-local `Symbol("dsh.scope")` (not `Symbol.for`); `@deepseek-ai/dsh-session` dispatches on a module-private `#appendRecord`. A second local copy silently breaks preset discovery and projection publishing. `probeHostModuleIdentity()` verifies, from the host-anchored imports: a `createScope`/`scopeOf`/`scopeParentOf` round-trip on a synthetic probe scope under the live Cordis ctx, `Session` + `appendPluginRecord` presence, and that both resolved entries live **outside** the plugin directory. Mismatches produce loud warnings surfaced in `/mission doctor` (in-host only — the CLI `npm run doctor` path has no live Cordis ctx, so it cannot run the identity round-trip and reports shape/location checks only; there is no startup-log probe). *Corrected in v0.6.0 hardening (P2-C4): ADR previously overclaimed startup-log surfacing.* The probe never throws.

### 5. One unwrapped config path (F-02)

Every config field is read through `unwrapVolatileValue` / `readHostConfigSnapshot`. `models.js` `unwrap()` delegates to the host-adapter implementation (one unwrap path for the whole plugin). A runtime ref-shaped parity test wraps **every** field of the `Config` schema (48 fields, incl. nested routes/`workerPool`/`planningMcpGroups`) in cosmokit-shaped refs and asserts `normalizeConfig`/`inspectConfig` return plain values.

### 6. Resumed-child isolation, HMR overlap & bounded disposal (F-05, F-06)

`controller.js` keeps the domain recovery logic (`recoverResumedChildProfile`: tracked/job/task-history match → fail-closed profile; foreign agents untouched) and delegates the mechanics: `wrapForeignSafeGuard` (throw-proof guard), `isLiveRoot`/`safeRootOf` (throw-proof root checks), `registerCommandSafe`/`registerToolsSafe` (duplicate-tolerant registration during fiber overlap), and `disposeChildBounded` (grace-bounded `activation.dispose()` with interrupt-on-timeout, used by the controller and curator cleanup paths). `controller.dispose()` still stops tracked children **before** lifting isolation.

### 7. `tools/change` live catalog refresh (F-18)

`subscribeToolsChange(ctx, onToolsChanged)` (debounced, error-contained) is wired in `controller.js`: on any host tool-layer mutation (MCP connect/disconnect, plugin load/unload), the capability catalog refreshes and Lead restriction re-applies (`applyLeadIsolation` re-intersects against live `restrictableNames`), so late-connecting MCP groups become visible and disconnected names never throw unknown-tool. Unsubscribed on `dispose()`.

### 8. Tolerant projection parsing & hardened route gate (F-16, F-17)

`parseMissionProjectionView` (`index.js`) no longer throws on drifted fields: fundamentals (`id`, `phase`) stay strict, everything else is coerced (`false`/`0`/`[]`) or dropped on a shallow copy — a version-skewed record can no longer poison a session's projection cell permanently. Well-formed views round-trip unchanged. HTTP route gates deliberately use ONLY `sessions.list.getSnapshot().byId` existence (`sessions.get(id)` lists only sessions already entered, which false-403s fresh sessions), then skip-with-fallback-validation (presence + server-side workspace derivation still apply). *Corrected in v0.6.0 hardening (P2-D5): ADR text previously described a sessions.get preference that the code intentionally never implemented.*

### 9. Defensive `childId` rotation (F-07)

`dispatchRole` rotates `childId` on **every** retry path (activation-limit, `DUPLICATE_CHILD`, duplicate-name): the failed attempt may have partially reserved the persisted identity (`delivery: 'caller'` children are durable/resumable sessions on this host), and reusing it would wedge the retry with `DUPLICATE_CHILD`. The rotated id is exposed as `activation.missionChildId` (and `activation.childId` when the host does not echo one) for caller adoption.

### 10. Real-host integration gate (Proposal §6)

`test/real-host-contracts.test.js` boots the **real** installed `@deepseek-ai/dsh@0.2.2-rc.5` services in-process (Cordis, `dsh-agent-loop`, `dsh-subagent` + spawn provider, `dsh-tools`, `dsh-system-prompt`, `dsh-session` + JSONL persistence, `dsh-working-directory`, fake `LlmAdapter` — zero network) and proves the five seams mocks cannot see: (1) structured-output inbox gate + zero-steer compliance, (2) activation pool cap + Mission budget backpressure, (3) `DUPLICATE_CHILD` + rotation, (4) resumed-child isolation recovery, (5) HMR mount-overlap survival — plus probe, `tools/change`, tolerant parsing, and full-schema unwrap parity. This suite is a release gate alongside T-10 (`test/smoke-cordis.test.js`).

## Invariants

1. `host-adapter.js` imports only `node:*` builtins (leaf module); `platform.js` remains `node:*`-only (Rule R11).
2. `capabilities.js` + `curator.js` import zero orchestration modules and never import `host-adapter.js` (Option-B seam, Rule R11).
3. Mission activation ceiling is always `<=` host pool `8`; `stopping-unconfirmed` children count until disposal finishes or the timed bound expires.
4. No `steer()`/`followup()` ever reaches an `outputSchema` child — enforced at the single `safeSteerChild`/`canSteerChild` point, proven against the real host gate.
5. Every `Config` field reads through the one unwrapped path (`unwrapVolatileValue`); ref-shaped parity is test-enforced for all 48 fields.
6. Module-identity mismatches are loud (Doctor/startup warnings), never silent preset/projection loss.
7. Projection parsing coerces/drops drifted fields; only missing identity/phase throws.
8. Real-host tests run offline against the installed host tree and must stay green across host bumps (with T-10).

## Consequences

- Host-contract mechanics have exactly one owner; a host bump touches `host-adapter.js` (and the real-host suite proves it).
- Spawn storms degrade into bounded waits instead of hard `ACTIVATION_LIMIT_REACHED` failures; wedged disposals cannot leak pool slots forever.
- Dual-copy module hazards and stale MCP catalogs surface immediately (Doctor probe, `tools/change` refresh) instead of presenting as random planning breakage.
- Phase 2 (`plan-critic.js` extraction, non-blocking planning) and Phase 3 (`controller.js` decomposition) build on this seam without re-litigating host mechanics.
