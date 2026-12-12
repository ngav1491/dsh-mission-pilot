# ADR-0007: Adversarial Verifier Hardening & Zero-LLM RAM Stall Watchdog

- **Status:** Accepted (0.5.0)
- **Date:** 2026-12-12
- **Builds on:** [ADR-0001](0001-validation-budget-scope.md) (Validation Budget), [ADR-0004](0004-cross-platform-windows-git-bootstrap-and-workspace-config.md) (Cross-Platform & Non-Git Validation), [ADR-0006](0006-warm-worker-retry-and-early-escalation.md) (Warm Worker Retry & Early Escalation)

## Context

Two verification and liveness gaps remained in `@local/dsh-mission-pilot` (`0.4.6`):

1. **Verifier self-certification & zero-assertion bypass**:
   - `evaluatePlanQuality` (`contract.js`) intentionally stays lightweight for `!deepPlanning && worktreeTasks.length < 2`, allowing standard single-worktree plans to enter `mission_validate` with `validationContract = []`. When that occurred, `validateAssertionResults` (`validation.js`) passed on an empty array, allowing code-mutating plans to seal without verifiable assertion evidence.
   - Validator prompts (`plan-review.js` / `validation.js`) did not explicitly mandate auditing `git diff` for deleted, skipped, or weakened tests, loosened thresholds/timeouts, mocked production paths, or swallowed exceptions (`catch {}`), nor did User Testing require executing at least one negative/boundary probe in isolated worktrees.
   - `validatorSameAsWorker` (`models.js`) surfaced only a passive advisory warning instead of escalating falsification rigor or propagating `sameModelAsWorker` into `plan.lastValidation`.
2. **Lack of turn/progress stall detection in DSH Host**:
   - DSH `0.2.2-rc.5` provides per-chunk LLM `idleWatchdog` (`streamIdleTimeoutMs = 300s`), per-tool `timeoutMs`, and advisory `dsh-repeat-tool-reminder`, but zero turn-level or progress-level stall watchdog for subagents. A wedged Worker or Validator could stay silent until `workerTimeoutMs` (20 min) or `validatorTimeoutMs` (10 min).
   - Meanwhile, `controller.js` `lastActivityAt` previously updated only on tool start/end and `agent/request-error` — missing `agent/assistant-stream` activity, which would trigger false-positive stall alerts during long reasoning streams or long-running `bash`/`pwsh` test suites (`currentTool !== null`).

## Decision

Introduce two coordinated hardening and observability upgrades in `0.5.0` while preserving Rules R1–R12, ADR-0001 budget accounting, and `SCHEMA_VERSION = 4` backward compatibility:

### Decision 1: Adversarial Verifier Hardening (`contract.js`, `plan-review.js`, `validation.js`, `artifacts.js`, `state.js`, `projection.js`, `index.js`)

- **Synthesized baseline objective assertion (`OBJ-AUTO-01`)**:
  - Keep `evaluatePlanQuality` (`contract.js`) lightweight for `!deepPlanning && worktreeTasks.length < 2` so lightweight single-worktree standard plans and existing tests remain unaffected.
  - Inside `normalizePlanContract` / `proposePlan` (`contract.js` / `plan-review.js`), whenever `!deepPlanning && worktreeTasks.length >= 1 && validationContract.length === 0`, automatically synthesize one required baseline assertion:
    - `{ id: 'OBJ-AUTO-01', description: 'Verify deliverables satisfy the Mission objective and existing tests pass with zero regressions.', verifyHint: 'Run relevant tests and inspect net diff against objective.', verifier: 'both', required: true, synthesized: true }`
  - Code-mutating plans therefore never reach `mission_validate` with an empty `validationContract = []`. `state.js`, `projection.js`, and `index.js` (`parseMissionProjectionView`) preserve optional `validationContract[].synthesized?: boolean` additively under `SCHEMA_VERSION = 4`.
- **Mandatory Adversarial Falsification checklists (`plan-review.js` & `validation.js`)**:
  - Upgrade `buildValidatorPrompt` (`plan-review.js`) and `buildKindPrompt` (`validation.js`) with explicit falsification duties:
    - **Scrutiny**:
      1. **Diff Integrity Audit**: inspect `git diff` for deleted/skipped/weakened tests (`.skip`, `.todo`), loosened assertions/constants/timeouts, stubbed production paths, or swallowed exceptions (`catch {}`). When `!isGitReady && !integrationWorktree`, switch cleanly to **Direct File & Test Inspection** without mentioning `mission_git_inspect` (preserving ADR-0004).
      2. **Contract & Caller Cross-Check**: cross-check Cross-Task Interface Contracts and all affected callers/tests rather than trusting Worker summaries alone.
      3. **Negative / Edge Path Inspection**: audit null/empty handling, FS/network errors, concurrency/lock races, and cross-platform path containment.
      4. **Anti-Self-Certification**: record at least 1 concrete falsification hypothesis tested in `adversarial_checks[]`.
    - **User Testing**:
      - When `integrationWorktree` shell (`bash`/`pwsh`) is active, execute existing tests plus **at least 1 negative/boundary probe** (remaining strictly read-only on tracked files via `guard.js` and post-run `inspectUserTestingMutations` + `restoreUserTestingWorktree`, Rule R10).
      - When `!integrationWorktree`, document the environment limitation in `notes` and inspect workspace files directly.
- **Same-model independence escalation, schema extension & fail-closed evidence (`validation.js`, `artifacts.js`, `state.js`, `projection.js`, `index.js`)**:
  - Extend `VALIDATOR_OUTPUT_SCHEMA` with additive `adversarial_checks: { type: 'array', items: { type: 'string' } }`, while keeping `parseStructuredValidatorResult` backward-compatible when legacy responses or mocks omit `adversarial_checks`.
  - When `validatorSameAsWorker === true`, inject the `[INDEPENDENCE WARNING — STRICT FALSIFICATION]` banner into Validator prompts, require `adversarial_checks.length >= 2`, and record `sameModelAsWorker: true` alongside `adversarialChecks: string[]` on `plan.lastValidation` (persisted in `state.js`, projected & validated in `projection.js` / `index.js`, and rendered by `artifacts.js` as `## Adversarial Checks` plus a same-model note in `validator-r<R>-a<A>.md`).
  - Fail-closed assertion evidence gate: if `verdict` is `PASS` or `PASS_WITH_NOTES` while any required assertion is `'fail'`/`'blocked'`, OR any assertion's `evidence` is empty or tautological (merely echoing the assertion description with zero file/symbol/command/result evidence), fail closed to `'RETRY'`.

### Decision 2: Zero-LLM RAM Stall Watchdog, Global-Only `stallAutoAbortMs` & Targeted Rescue (`controller.js`, `commands.js`, `models.js`)

- **Zero-LLM RAM telemetry hooks (`attachChildResilienceHooks` & `onToolResult` in `controller.js`)**:
  - Subscribe to `childAgent.ctx.on('agent/assistant-stream', ...)` updating **only** integer RAM counters on the `missionChildren` entry (`lastStreamAt = now()`, `streamFramesCount++` — never storing chunk text, **0 bytes** written to `session.v4.jsonl`, Rule R6) and `childAgent.ctx.on('agent/status', ...)` (`agentLoopStatus`). Unconditionally remove all listeners on child finish or controller disposal.
  - Track consecutive identical failing/denied `(name, target)` tool calls per child in RAM inside `onToolResult` (`repeatErrorStreak`, `lastErrorSignature`), resetting to `0` on any successful tool call.
- **Phase-aware Stall Watchdog timer (`controller.js`)**:
  - Run a single `unref()`ed interval (`15_000` ms default, overridable via controller options for deterministic tests) active **only** while `missionChildren.size > 0`, automatically cleared when empty and inside `controller.dispose()`.
  - **Hard exemptions**: skip any job where `job.state !== 'running'` (`retrying`, `stopping`, `stopping-unconfirmed`, `settled`), `job.finished`, `job.stopping !== null`, `plan.paused === true`, `plan.inFlightReview === true`, or `plan.grantPromptInFlight === true`.
  - **Phase-aware thresholds** evaluated on `idleSinceLastPulse = now() - Math.max(entry.lastActivityAt, entry.lastStreamAt ?? 0, entry.lastAgentErrorAt ?? 0, entry.startedAt ?? 0)`:
    - Idle between steps (`currentTool === null`): `warning` at `90_000` ms, `stalled` at `180_000` ms (`stallReason: 'idle_no_stream'`).
    - Active shell tool (`bash`, `pwsh`, `bash_persistent`, `pwsh_persistent`): `warning` at `180_000` ms, `stalled` at `360_000` ms (`stallReason: 'shell_tool_hang'`).
    - Active non-shell tool (read/glob/grep/inspect/etc.): `warning` at `60_000` ms, `stalled` at `120_000` ms (`stallReason: 'tool_hang'`).
    - Consecutive identical tool failures (`repeatErrorStreak >= 5`): immediate `stalled` (`stallReason: 'repeat_tool_errors'`).
    - Fresh activity, stream chunk, or tool progress resets `stallState = 'healthy'`, `stallReason = null`, `stalledAt = null`, and `stallSteered = false`.
  - **Two-stage response & global-only opt-in `stallAutoAbortMs` (`models.js`)**:
    - **Stage 1 (`warning`)**: set RAM `stallState = 'warning'` and send at most 1 cooperative `childAgent.steer(...)` **only** when `currentTool === null || repeatErrorStreak >= 5` (never mid-shell).
    - **Stage 2 (`stalled`)**: set RAM `stallState = 'stalled'`. Add global-only opt-in setting `stallAutoAbortMs` (`0` or integer `60_000..7_200_000`, default `0`, excluded from `ALLOWED_WORKSPACE_OVERRIDE_KEYS`) to `models.js` (`26` total settings: `19` workspace-overridable + `7` global-only Advanced). Under default `stallAutoAbortMs === 0`, Watchdog never auto-kills; when opt-in `stallAutoAbortMs > 0` and `idleSinceLastPulse >= stallAutoAbortMs` (or `repeatErrorStreak >= 5`), Watchdog aborts cleanly via `stopJob` / `childAgent.cancel({ kind: 'hook', reason: 'mission-stall-watchdog' })`, preserving ADR-0001 validation budget rules (aborted Validator settles as `ERROR`).
- **RAM-only `live-activity` & targeted `/mission rescue [taskId|runId]` (`controller.js`, `commands.js`)**:
  - `getLiveActivity(sessionId)` (`POST /api/mission-pilot/live-activity`) exposes per-job `stallState`, `stallReason`, `stalledAt`, `lastStreamAt`, `idleMs`, `repeatErrorStreak`, plus top-level `stalledCount` strictly from controller RAM (zero `session.v4.jsonl` persistence).
  - Extend `/mission rescue [taskId|runId]` in `commands.js` (`line === 'rescue' || line.startsWith('rescue ')` → `handleRescue(agent, plan, targetId)`) to match a single active job by `runId`, `taskId`, or `childId` and interrupt only that target while leaving healthy sibling jobs running (preserving no-arg `/mission rescue` to rescue all active jobs).

## Alternatives Considered

- **Auto-kill every child after 120s of `lastActivityAt` silence** — rejected: produces frequent false positives during long legitimate `npm test`/`build` shell commands (`currentTool !== null`) and slow LLM reasoning streams (`agent/assistant-stream`).
- **Use a periodic LLM supervisor to judge whether a Worker is stuck** — rejected: introduces extra token cost, latency, and nested timeout risk; deterministic RAM telemetry detects stalls with zero LLM calls.
- **Persist stream heartbeats or watchdog transitions via `plugin:mission-pilot/state`** — rejected: directly violates Rule R6 (`session.v4.jsonl` telemetry bloat).
- **Require manually authored assertions on every 1-worktree standard plan inside `evaluatePlanQuality`** — rejected: adds planning friction on small fixes and breaks existing lightweight single-worktree tests; synthesizing `OBJ-AUTO-01` closes the empty-contract validation gap cleanly.

## Invariants

1. **Zero `session.v4.jsonl` telemetry bloat (Rule R6)**: Stream chunks (`agent/assistant-stream`), `agent/status` state, repeat-error counters, and watchdog transitions live strictly in controller RAM served via `POST /api/mission-pilot/live-activity`; child listeners clean up on finish/dispose, and the `unref()`ed timer stops when `missionChildren.size === 0` or on `dispose()`.
2. **Zero false-positive kills by default**: `stallAutoAbortMs` defaults to `0` (global-only, non-project-overridable); Stage 1 never calls `steer()` while a shell tool is running; non-`running`, `paused`, `inFlightReview`, and `grantPromptInFlight` states are strictly exempt.
3. **ADR-0001 validation budget integrity (Rule R9)**: Watchdog never alters validation bucket accounting; an opt-in auto-aborted Validator settles as `ERROR` (consuming the reserved attempt but not a verdict round).
4. **User Testing immutability & non-Git parity (Rule R10 & ADR-0004)**: User Testing negative/boundary probes stay constrained by `guard.js` and post-run `inspectUserTestingMutations` + `restoreUserTestingWorktree`; non-Git Scrutiny prompts never mention `mission_git_inspect`.
5. **No zero-assertion validation on code-mutating plans**: Every plan with `>= 1` `worktree` task enters `mission_validate` with at least one required assertion (authored or synthesized `OBJ-AUTO-01`), and `parseStructuredValidatorResult` remains backward-compatible with legacy payloads omitting `adversarial_checks`.
6. **Targeted rescue isolation**: `/mission rescue <taskId|runId>` aborts only the matched active job without disturbing healthy parallel sibling jobs.

## Consequences

- **Stronger validation integrity**: Single-worktree standard Missions can no longer pass `mission_validate` with an empty assertion contract, and Validators systematically check for test tampering, weakened assertions, edge-case bugs, and same-model confirmation bias.
- **Fast, zero-LLM stall visibility**: Wedged subagents (silent hangs, stuck tools, or `>= 5` consecutive failing/denied tool loops) surface within 60–360s in Tier-2 RAM `live-activity` with zero LLM overhead and can be rescued per-agent via `/mission rescue <taskId|runId>`.
- **Additive schema v4 compatibility**: `validationContract[].synthesized`, `lastValidation.adversarialChecks`, and `lastValidation.sameModelAsWorker` remain strictly optional/nullable under `SCHEMA_VERSION = 4`.
