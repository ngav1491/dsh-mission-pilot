# Glossary

Domain vocabulary for `@local/dsh-mission-pilot`. Use these exact terms in issues, tests, ADRs, and code comments. Each entry says what the term means *in this repo*, not in DSH generally.

## Mission lifecycle

- **Mission** — one orchestrated objective started by `/mission <objective>` (or `/mission --deep <objective>`) in a root DSH session. Identified by `plan.id` (an 8-character token) and persisted per session.
- **Phase** — `planning` → `executing` ↔ `validating` → `completed`. `paused` is an orthogonal flag, not a phase.
- **Adaptive Planning** — the evidence-first planning flow (`0.4.2` / `0.4.5`): 0-token **Repo Fingerprint** + phase-split `MISSION_PLANNING_POLICY` (6-Dimension Charter) & `lead_planning` planning-only tool isolation (`MISSION_LEAD_PLANNING_TOOLS`) + parallel read-only **Planning Research** (`mission_planning_research`, persisted to `$DSH_HOME/.../mission/research.md`) → targeted 2-way clarification (`ask_user_question` when requirements or major trade-offs are open) → structured `mission_propose_plan` (with `design_options`, `risks`, `capabilities`, per-task Agency personas/skills, 5-part `worktree` descriptions + **Cross-Task Interface Contracts**) gated by the calibrated **Plan Quality Gate**.
- **Planning Depth** — the `planningDepth` setting (`'auto'` default | `'deep'`, overridable per workspace in `ALLOWED_WORKSPACE_OVERRIDE_KEYS` / `PROJECT_OVERRIDE_KEYS`). Setting `planningDepth: 'deep'` is equivalent to `/mission --deep`: it activates deep evidence-first planning (`deepPlanning = true`), parallel `mission_planning_research`, and strict **Plan Quality Gate** thresholds.
- **Plan Quality Gate** — the pure pre-card check (`evaluatePlanQuality` in `contract.js`, invoked by `plan-review.js` before `userQuestions.ask()`) that blocks shallow `deep` or multi-worktree (`>= 2`) plans with actionable feedback before bothering the user, while keeping small `readonly`-only and single-worktree standard plans lightweight. Enforces a 1-time non-deadlocking `mission_planning_research` nudge plus `assertions`/`verifyHint`, `risks`, `>= 2` `design_options` (`chosen: true`), and `>= 120`-char `worktree` descriptions in `deep` mode (`>= 80` chars + `assertions` + `risks` in standard multi-worktree mode).
- **Cross-Task Interface Contract** — the explicit specification of function signatures, HTTP routes, JSON payload/schemas, shared types/events, and error codes locked during planning inside each `worktree` task's 5-part `description` before parallel worktrees are dispatched so Workers implement compatible boundaries.
- **Plan approval** — the immutable binding recorded when the user approves the plan-review card: `planHash` (SHA-256 over objective + milestones + validation contract + tasks), `approvedAt`, monotonic `planVersion`. Approval authorizes *that* plan only; editing the Mission objective revokes it (`pendingReapproval`).
- **Seal** — `mission_complete` closing the Mission: cleanup of temporary worktrees, Goal completion, Lead `tools.restrict` restoration, final one-way `.mission/` mirror (`summary.md`), and the final verified report.

## Capabilities, Curation & Isolation (0.4.2 · ADR-0002)

- **Repo Fingerprint** — the 0-token root-directory marker scan (`buildRepoFingerprint` in `capabilities.js`) that detects project markers (`package.json`, `build.gradle*`, `Dockerfile`, `pyproject.toml`, `cordis.patch.yml`, `.obsidian`, etc.) plus `platform`, `gitState`, and `fsFallbackActive` to suggest initial tool groups before Lead's first LLM turn.
- **Capability Isolation** — visibility and prompt-hygiene scoping applied via `applyAgentIsolation`: intersected `tools.restrict({ allow })`, `system-prompt/assemble` section filtering, `systemPrompt.suppressRuntimeContext()`, and scoped skill/persona injection. Controlled by `toolIsolation` (`strict` | `workers-only` | `off`); orthogonal to `guard.js` security enforcement, which always stays active.
- **Capability Curator** — the self-contained discovery and recommendation engine (`curator.js` + `capabilities.js`, structured for future Option-B extraction as `dsh-capability-curator`), configured via `capabilityCurator` (`auto` | `always` | `inline`).
- **Planning Research** — `mission_planning_research` (Lead only, `planning` phase only): spawns 1–3 parallel strictly read-only subagents (`capability_curator`, `codebase_scout` [5-section technical checklist], `web_researcher` [4-section source-cited checklist]) on Worker Pool routes (with failover), clips inline summaries at `MAX_RESEARCH_SUMMARY_CHARS = 6_000`, and persists full outputs to `$DSH_HOME/.../mission/research.md` (`MAX_RESEARCH_BYTES = 192 KB`, never written to `<repo>/.mission/` during `planning`).
- **Catalog Search** — `mission_catalog_search`: compact (~400-token) read-only search over live Tool Groups, installed Skills, and 332 Agency Personas.
- **Agency Persona Overlay** — an optional domain expert persona resolved from `@michengai/dsh-agency-agents` (`agencyAgentsLibrary` / `agencyAgentsPersona`), template-escaped (`{{` → `{ {`), capped (≤ 6,000 chars), and injected as `mission:worker-persona` *after* Mission safety and `write_scopes` rules so Mission governance always wins.
- **Hard-Denylist** — tool names unconditionally forbidden from being granted via plans or `mission_grant_capabilities`: raw subagent spawning (`subagent`, `spawn_subagent`, `create_agent`), Agency orchestration (`summon_expert`, `summon_experts`, `summon_expert_team`, `get_expert_team`, `list_expert_teams`), Agent Teams mutations (`team_task_create`, `team_task_update`), Goal mutations (`create_goal`, `update_goal`, `complete_goal`, `clear_goal`, `disarm_goal`), and `undo_*`.
- **Sensitive Groups** — high-impact host/device tool groups (`mcp:frida`, `mcp:windows`, `android`) that require explicit user confirmation via `userQuestions.ask()` during `mission_grant_capabilities` unless already approved in the Plan or `leadAutoApproveSensitive: true`.
- **Capability Grant** — a mid-mission expansion issued via `mission_grant_capabilities` (`target`: `lead` | `all_workers` | `task:<id>`), recorded as an immutable audit entry in `plan.capabilityGrants[]`.

## Cross-Platform, Diagnostics & Workspace Config (0.4.3 · ADR-0004)

- **Environment Doctor** — the 60-second cached cross-platform diagnostic probe (`runEnvironmentDoctor` in `platform.js`, surfaced via `/mission doctor`, `npm run doctor` / `scripts/doctor.mjs`, and the Right Sidebar `Models` tab) that checks Git ≥ 2.36 (+ Windows `core.longpaths`), shell (`pwsh`/`bash`), live host FS tools, `@vscode/ripgrep` + system `rg`, and workspace `gitState`, returning `ok`/`warn`/`error` status and OS-specific install hints (`winget install ...` on Windows).
- **FS Inspect Fallback** — the pure-Node (`node:fs/promises`, zero-shell) workspace inspection tool `mission_fs_inspect` (`executeFsInspect` in `platform.js`, guarded by `guard.js` path/symlink containment, supporting `list`, `glob`, `grep`, `read` with optional `rg --no-config` acceleration and 32 KB cap). Controlled by `fsInspectFallback` (`auto` | `always` | `off`, default `auto`); conditionally admitted via `when: control.shouldAdmitFsInspect(agent)` only when needed, adding zero prompt token overhead on healthy hosts.
- **Git Baseline Bootstrap** — the 1-click user-confirmed flow (`userQuestions.ask()` `mission-git-bootstrap` → `bootstrapGitBaseline` in `worktree.js`) offered when `mission_propose_plan` proposes `mode: "worktree"` tasks on a `no_git` or `unborn_head` folder: runs `git init` (if needed) and creates an empty baseline commit (`git commit --allow-empty`) without ever running `git add -A` or staging untracked files.
- **Workspace Profile** — a sparse per-project override map stored in `$DSH_HOME/storages/mission-pilot/workspace-profiles.json` (`workspace-config.js`, keyed by `normalizePathCrossPlatform(canonicalRoot)`, never stored inside `<repo>`) and edited via the Right Sidebar `Models` tab (`POST /api/mission-pilot/workspace-config`). Merged over Global Plugin Settings (`Workspace → Global`) via `controller.js` `safeConfigSnapshot(agentOrCwd)` without affecting other workspaces.

## Execution

- **Task** — one unit of delegated work (`mode: "readonly"` or `mode: "worktree"`), with `write_scopes`, `blocked_by`, optional `milestone_id` / `assertion_ids`, and optional `personaSlug`, `skills`, and `toolGroups`.
- **Milestone** — an ordered group of tasks (`M1`, `M2`, …) that gates dispatch: milestone *k+1* does not become dispatchable until milestone *k* is `validated`. Milestones form a one-way DAG.
- **Worker** — a subagent that executes exactly one task.
- **Worker Pool** — the prioritized list of Worker model tiers (`weighted` or `priority` allocation, `weight 0` pauses a tier, a rejected tier is marked `degraded` and fails over).
- **Worktree task** — a task executed in an isolated linked Git worktree outside the Lead checkout.
- **Integration branch** — `mission/<slug>/integration`, the mission-owned ref that merges completed Worker branches serially in `blocked_by` order. The Lead checkout is never merged into, reset, or checked out.
- **`write_scopes` enforcement (net-diff)** — plan-time rejection of overlapping concurrent scopes plus post-Worker net range diff verification (`git diff --name-status -M -C -z base..head`); a violation is `out_of_scope` and is held out of integration. Retries can cleanly revert edits or use `reset_worktree: true`.
- **Superseded task** — a failed, conflicting, or `out_of_scope` task replaced in the same milestone by a fix task declaring `supersedes_task_ids` (`supersededBy` set once integrated).
- **Soft wrap-up steer** — proactive `childAgent.steer()` warning sent at `max(80%, timeout - 120s)` for Workers with `timeoutMs ≥ 300_000`; if the hard timeout still fires, Mission writes a partial timeout report capturing commits and dirty files.
- **Wake coalescing** — replacing an unread Mission wake notice in `agent.inbox` (`agent.inbox.remove`) so rapid parallel settlements produce one combined Lead wake turn, paired with `syncGoalDisarm` to prevent idle Goal re-arm loops.
- **Kept worktree** — a worktree preserved because it still holds unmerged or unknown-ignored changes.

## Validation

- **Validator gate** — the independent review of a milestone before it counts as done.
- **Scrutiny** — the read-only validator kind that audits code, diff, scope, and contract coverage.
- **User Testing** — the black-box validator kind that verifies behavior inside the isolated integration worktree; the Host re-checks `git status --porcelain` afterwards and fails the round closed if tracked files were mutated.
- **Assertion** — one verifiable claim in the validation contract (`id`, `description`, `milestone_id`, `verifier`, `required`). Validators must return `assertion_results` evidence; missing/duplicate/unknown IDs or empty evidence fail closed.
- **Verdict** — `PASS`, `PASS_WITH_NOTES`, or `RETRY` for a round; `ERROR` when the validator crashed or timed out.
- **Attempt** — one `mission_validate` call. Reserved and persisted *before* spawn, so a crash cannot refund it. A dual round still consumes one attempt.
- **Round** — one completed verdict (anything except `ERROR`). `ERROR`/timeout consumes an attempt but not a round.
- **Validation budget** — the allowance of attempts for a budget unit (see ADR-0001). Tracked per bucket in `plan.validationBudget`.
- **Budget unit / bucket** — what an allowance belongs to: one milestone (`M1`), the cumulative final validation (`__final__`), or the whole Mission (`__mission__`).
- **Escalation** — the interactive card shown by `mission_complete` when the blocking bucket is exhausted: seal with warning, grant one extra round (an absolute ceiling), or pause.
- **Cumulative final acceptance** — every required assertion across all milestones must pass on the latest integrated HEAD and current `planHash`; earlier milestone receipts are historical, never waivers.
- **Diagnostic validation** — a run with `allow_unmerged: true`; recorded, but it can never authorize an ordinary seal.

## Model routing

- **Route** — an exact `provider/model[@effort]` triple.
- **Role route** — the configured route for `lead`, `worker`, `validator`, `scrutinyValidator`, or `userTestingValidator`.
- **Session model allowlist** — the per-session `subagent/model-selection-policy`: the exact child routes the *model* may select explicitly through the `subagent` tool. Absent allowlist means "parent route only".
- **`enforceSessionModelPolicy`** — the opt-in switch that makes Mission treat that allowlist as authoritative for its own Host-selected routes. Default `false`, because DSH does not enforce it on the `startActivation` path.
- **Policy advisory** — a `policyWarnings[]` entry with `advisory: true`: the route is outside the allowlist but still used.

## Persistence & Telemetry

- **State schema (v4)** — the per-session snapshot format: `$DSH_HOME/storages/mission-pilot/sessions/<key>.json`, atomic `0o600`, including `validationBudget` and additive `0.4.2`/`0.4.5` fields (`capabilities`, `capabilityGrants`, `designOptions`, `risks`, `repoMirror`, `planningStats`).
- **Mission directory** — `$DSH_HOME/storages/mission-pilot/sessions/<key>/mission/` with `plan.md`, `plan-v<N>.md`, `validation-contract.md`, `tasks.json`, `knowledge.md`, `research.md` (192 KB FIFO cap, strictly under `$DSH_HOME`, never mirrored during `planning`), and `reports/` (candidate snapshots, `worker-<taskId>-a<attempt>.md`, `validator-r<round>-a<attempt>.md`). Sole Source of Truth for artifacts.
- **One-Way Repo Mirror** — optional best-effort export (`repo-mirror.js`, ADR-0003) to `<repo>/.mission/<missionId>/` + `LATEST.md`, hidden via `<git-common-dir>/info/exclude` (never touching `.gitignore`), gated by `repoMirrorMode` (`on-approve` | `on-seal` | `off`, never written in `planning`) and bounded by `repoMirrorMaxKeep`.
- **History index** — `missions-index.json`, the bounded (100) receipt list behind `/mission history` and `/mission resume <id>`.
- **Workspace config route** — `POST /api/mission-pilot/workspace-config` (`knownSessions()` gated with Host-verified opaque `workspaceId` blank-session support, `cache-control: no-store`, browser `credentials: 'same-origin'`); handles `get` | `set` | `reset` | `doctor` for the Host-derived canonical workspace root (`async resolveSessionWorkspaceRoot`, never trusting client paths), backed by `$DSH_HOME/storages/mission-pilot/workspace-profiles.json`.
- **Artifact route** — the read-only `POST /api/mission-pilot/artifact` endpoint; serves allowlisted files exclusively from `$DSH_HOME` (`plan`, `plan_version`, `contract`, `tasks`, `knowledge`, `research`, plus `worker-*` / `candidate-*` / `validator-*` `.md` reports).
- **Tier-2 Live Telemetry** — the in-memory activity ring buffer served via `POST /api/mission-pilot/live-activity` (`activeJobs[]`, `recentGuardDenials[]`), polled only while jobs run and never persisted to `session.v4.jsonl`.
