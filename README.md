# Mission pilot (`@local/dsh-mission-pilot`)

Interactive WebUI Mission orchestration bundle for DeepSeek Harness (DSH): **Adaptive Lead Planning & Capability Curation → Native Plan Review Card → Isolated Parallel Workers (`readonly` or auto-managed Git worktrees + optional Agency Personas) → Dual Independent Validator Gate → Seal & One-Way `.mission/` Mirror**.

- **User guides**: [docs/DETAIL.md](docs/DETAIL.md) (English) · [docs/DETAIL.vi.md](docs/DETAIL.vi.md) (Tiếng Việt)
- **Engineering & governance docs** *(read before contributing)*: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/WORKFLOWS.md](docs/WORKFLOWS.md) · [docs/FEATURE-REGISTRY.md](docs/FEATURE-REGISTRY.md) · [GLOSSARY.md](GLOSSARY.md) · [docs/adr/](docs/adr/)

## How it works on DSH WebUI (`0.4.2`)

1. Open a root session on your workspace directory in DSH WebUI and run:
   ```
   /mission <any objective>
   ```
   Use `/mission plan <objective>` when the objective starts with a subcommand keyword, or `/mission --deep <objective>` to trigger deep adaptive planning (parallel research + structured clarification).
2. **Automatic Preparation & Repo Fingerprint**:
   - Enables **Agent Teams** (when `autoEnableTeams: true`), switches the Lead route (if `lead` is configured), attaches a synchronized **Goal UI** bar (without overwriting any manual Goal), runs a 0-token **Repo Fingerprint** scan (`capabilities.js`), and applies strict Lead planning isolation (`toolIsolation: "strict"`).
3. **Adaptive Planning & Native Plan Review Card (`PlanReviewPanel`)**:
   - Lead inspects scope using read-only tools (`read`, `glob`, `grep`, `mission_git_inspect`, `mission_inspect_artifact`, `mission_catalog_search`) and can spawn 1–3 parallel strictly read-only planning subagents via `mission_planning_research` (`capability_curator`, `codebase_scout`, `web_researcher`) on Worker Pool routes.
   - When requirements or trade-offs are open, Lead clarifies via `ask_user_question`, then calls `mission_propose_plan` with **milestones**, **validation contract** (`assertions`), **design options**, **risks**, **capabilities** (`toolGroups`, `skills`, hidden heavy groups + saved-token estimate), and per-task **Agency persona** (`persona_slug`), `skills`, and `tool_groups`.
   - Click **Approve** to record an immutable approval binding (`planHash`, `approvedAt`, monotonic `planVersion`), sync Agent Teams best-effort, and start the optional one-way `<repo>/.mission/` mirror (`repoMirrorMode: "on-approve"`). Click **Request changes** to reply with edits in the regular chat composer.
   - While `phase = planning` (or `pendingReapproval`), Lead is guard-blocked from mutating files, running shells, or delegating. Legacy `/mission start` and `/mission confirm` are retired.
4. **Isolated Parallel Workers (`1..maxWorkers`), Personas & Runtime Grants**:
   - `mission_dispatch` scales dynamically (`1..maxWorkers`, optional `limit`, `retry_notes`, `reset_worktree: true`) across the prioritized **Worker Pool** (`weighted` or `priority`, automatic failover on provider/model rejection).
   - **Dual-layer Capability Isolation ([ADR-0002](docs/adr/0002-capability-isolation-and-curation.md))**: Before each child's first LLM turn (`agent/created`), Mission applies intersected `tools.restrict({ allow })`, `system-prompt/assemble` filtering, `suppressRuntimeContext()`, approved skill content injection (avoiding the ~22 KB global `<available_skills>` dump), and sanitized/capped `@michengai/dsh-agency-agents` persona overlays (placed *after* Mission safety/`write_scopes` rules; Agency `summon_expert*` stays on the Hard-Denylist).
   - **Read-only enforcement (`ToolsService.guard`)**: `mode: "readonly"` tasks run without worktrees under a fail-closed `ToolsService.guard` allowlist with workspace/symlink containment. `mode: "worktree"` tasks receive isolated linked Git worktrees outside your checkout.
   - **Mid-mission emergency valve (`mission_grant_capabilities`)**: During `executing`/`validating`, Lead can unlock missing safe tool groups, skills, or personas (`lead` / `all_workers` / `task:<id>`) with an immutable `capabilityGrants[]` audit trail. Hard-Denylist tools are unconditionally rejected; Sensitive Groups (`mcp:frida`, `mcp:windows`, `android`) require user confirmation via `userQuestions.ask()` unless already plan-approved or `leadAutoApproveSensitive: true`.
   - **Host-side serial integration (`mission_integrate`)**: Merges completed worktree branches in `blocked_by` order into `mission/<slug>/integration` without ever touching your Lead checkout, enforcing net-diff `write_scopes` (`git diff -M -C base..head`) and disposable-vs-unknown ignored-file classification.
   - **Resilience**: Proactive soft `steer()` wrap-up warnings + partial timeout reports, wake coalescing via `agent.inbox.remove`, and `syncGoalDisarm`.
5. **Dual Independent Validator Gate & Per-Milestone Budget ([ADR-0001](docs/adr/0001-validation-budget-scope.md))**:
   - `mission_validate` runs **Scrutiny** (strict read-only code/diff/contract audit) → **User Testing** (black-box verification in the isolated integration worktree, with post-run `git status --porcelain` mutation rollback).
   - Validators return structured JSON via DSH **`outputSchema`** (`verdict`: `PASS` | `PASS_WITH_NOTES` | `RETRY`, `assertion_results`, `blockers`, `notes`, `knowledge_notes`); the assertion evaluator fails closed on missing required assertions or empty evidence.
   - Validation budgets are tracked per milestone (`validationBudgetScope: "milestone"`, plus `__final__` cumulative acceptance) in state schema **v4**. Targeted fixes use `mission_add_fix_tasks` (supporting `assertion_ids` and `supersedes_task_ids`) without restarting the Mission. Diagnostic runs (`allow_unmerged: true`) never mint receipts or authorize an ordinary seal.
6. **Seal, Cleanup & One-Way `.mission/` Mirror ([ADR-0003](docs/adr/0003-repo-mission-mirror.md))**:
   - `mission_complete` verifies cumulative final acceptance (or opens an escalation card if the blocking budget bucket is exhausted), removes clean/merged temporary worktrees, completes the synced Goal UI, restores Lead's full `tools.restrict`, writes `summary.md` to `<repo>/.mission/<missionId>/`, and outputs the exact `git merge <integration-branch>` handoff when ahead of Lead HEAD.

## WebUI Surfaces

- **Composer Dock (`MissionDock`)**: live phase, task progress, active Workers vs `maxWorkers`, validation budget with active scope, 1s elapsed ticker, Pause/Resume, confirm-guarded Rescue, Plan/Board shortcuts, dismissible completed summary.
- **Mission Board & Plan View (Right Sidebar)**: segmented **Board** / **Plan** views inside a bounded scrollport; **Plan** shows Capabilities & Isolation card (active/hidden groups, projection-reported token savings, repo mirror status), Design Options, Risks, Plan Version switcher, and Task Personas/Skills; **Board** adds **Active Agents Strip** (live Tier-2 tool badge via `POST /api/mission-pilot/live-activity`, persona badge, guard denials, native `subagentchat` deep-link), Milestone pills, Assertion evidence, searchable Tasks (matching persona slug/name), `TaskDetailDrawer`, **Capability Grants Audit**, Validation History, Artifact viewer tabs, and a compact **Integration** summary (branch + SHAs + conflict/out-of-scope IDs only — no diffs or copy-git buttons).
- **Session Header & Left-Sidebar Badge**: quick Board button and active/paused status dot.

## Commands

| Command | Behavior |
|---|---|
| `/mission <objective>` / `/mission plan [--deep] <objective>` | Start a new WebUI Mission |
| `/mission --deep <objective>` | Start a Mission with deep adaptive planning (parallel research + clarification) |
| `/mission` / `/mission status` | Show live phase, task progress, running jobs, validation budget, and routes |
| `/mission models` | Show role routes, runtime settings, budget scope, session model allowlist, and live LLM preflight |
| `/mission board` | Show the Agent Teams Shared Tasks board |
| `/mission history [limit]` | List recent receipts from `missions-index.json` (default 20, max 100) |
| `/mission pause` / `/mission resume [<missionId>]` | Pause, resume current Mission, or restore an open Mission from history |
| `/mission worktrees` | Inspect managed Git worktrees, branches, and preserved unmerged changes |
| `/mission rescue` | Recover stuck or `stopping-unconfirmed` jobs (worktrees preserved) |
| `/mission gc [--prune-kept]` | Garbage-collect expired state files and stale managed worktrees |
| `/mission clear [--force]` / `/mission cancel [--force]` | Clear/cancel current Mission state, restore Lead tools, and clean merged worktrees |

> `/mission start` and `/mission confirm` are **retired**.

## Configuration (`Plugins → Mission pilot → Configure`)

Core controls: `lead`, `worker`, `workerPool`, `workerPoolMode` (`weighted` | `priority`), `validator`, `validatorMode` (`dual` | `single`), `scrutinyValidator`, `userTestingValidator`, `maxWorkers` (`1–8`, default `2`), `maxValidationRounds` (`1–12`, default `3`), `validationBudgetScope` (`milestone` | `mission`), `enforceSessionModelPolicy` (default `false`).

**Advanced (collapsible)**: `workerTimeoutMs`, `validatorTimeoutMs`, `reviewTimeoutMs`, `disposeGraceMs`, `autoEnableTeams`, `stateTtlDays`, plus **`0.4.2` capability & mirror controls**:
- `toolIsolation` (`strict` | `workers-only` | `off`, default `strict`)
- `leadAutoApproveSensitive` (boolean, default `false` → `all-except-sensitive`)
- `capabilityCurator` (`auto` | `always` | `inline`, default `auto`)
- `repoMirrorMode` (`on-approve` | `on-seal` | `off`, default `on-approve`)
- `repoMirrorMaxKeep` (`1–50`, default `10`)

See [docs/FEATURE-REGISTRY.md](docs/FEATURE-REGISTRY.md) for the complete parameter, tool, route, and projection reference.

## Storage, Architecture & Requirements

- **Source of Truth (`$DSH_HOME`)**: `$DSH_HOME/storages/mission-pilot/` holds `sessions/<key>.json` (schema **v4**, atomic `0o600`), `sessions/<key>/mission/` (durable artifacts & reports), `worktrees/`, and `missions-index.json`. Active Missions survive HMR reloads.
- **One-Way Repo Mirror (`<repo>/.mission/`)**: Optional, best-effort, non-blocking mirror (`on-approve` / `on-seal` / `off`, never written in `planning`), auto-ignored via `<git-common-dir>/info/exclude` (never modifies tracked `.gitignore`).
- **Module & Client Build**: 23 cohesive server modules (`index.js`, `controller.js`, `capabilities.js`, `curator.js`, `repo-mirror.js`, `guard.js`, `tools.js`, …) and generated `client.js` built from `client-src/00-`..`80-` (`npm run build:client && npm run check:client && npm test`). Full architecture diagram in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Git ≥ 2.36**: Required for `mode: "worktree"` tasks (with at least one HEAD commit); `mode: "readonly"` tasks do not require Git. Host `git` operations run outside child subagent sandboxes.
