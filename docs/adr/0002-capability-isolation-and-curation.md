# ADR-0002: Dual-Layer Capability Isolation, Adaptive Curation, and Scoped Agency Personas

- **Status:** Accepted (0.4.2)
- **Date:** 2026-12-09
- **Builds on:** `guard.js` capability guards (0.3.0 / 0.4.1)

## Context

By 0.4.1, a typical DSH WebUI profile mounts many powerful plugins simultaneously (`dsh-mnemon`, `dsh-android`, `dsh-windows-mcp`, `dsh-ego-browser`, `dsh-undo-savepoint`, `dsh-tool-skill`, `@michengai/dsh-agency-agents`, `agy-staff`, and MCP servers such as Frida/REA/Notion). Three problems surfaced in live Mission runs:

1. **Severe context & schema bloat on every turn**: Every Worker, Validator, and Lead session inherited 120–150+ global tool schemas plus `dsh-tool-skill`'s ~22 KB `<available_skills>` prompt block and foreign plugin prompt sections (`rea`, `mcp-resources`, `undo`, `agency`). That consumed ~25,000–40,000 prompt tokens per child activation before the agent read a single project file, slowing turns, inflating cost, and distracting models with irrelevant tools.
2. **Defense-in-depth gap between visibility and enforcement**: `guard.js` (`tools.guard`) denied disallowed calls *after* the model tried them, which still wasted tool-call turns and exposed full schemas of forbidden tools (including `summon_expert`, `subagent`, `undo_*`, and destructive MCP servers).
3. **Unused domain expertise without shadow orchestration**: `@michengai/dsh-agency-agents` installs 332 curated domain expert personas, yet Mission Workers had no safe way to leverage them. Allowing Agency's own `summon_expert` / `summon_expert_team` tools inside a Mission would spawn unmanaged subagents outside Mission's worktrees, `write_scopes`, Worker Pool failover, and Validator gate.

At the same time, locking capabilities purely at plan approval is too rigid: real coding tasks occasionally discover mid-execution that they need an additional tool group (e.g., `web` or `ego-browser`) or skill, without justifying a full plan re-approval loop.

## Decision

Introduce a dedicated **visibility, curation, and provisioning layer** (`capabilities.js` + `curator.js`) that composes cleanly with `guard.js` and DSH `0.2.2-rc.5` host APIs:

1. **Clear separation between `capabilities.js` and `guard.js`**:
   - `capabilities.js` owns **what an agent sees and receives** (`tools.restrict({ allow })`, `system-prompt/assemble` section filtering, `systemPrompt.suppressRuntimeContext()`, approved skill content injection, and Agency persona overlays).
   - `guard.js` remains the **monotonic runtime security layer** (`tools.guard` path containment, symlink refusal, User Testing shell scanner, planning mutation lock, runtime storage/bundle protection, and `.mission/` write protection). Even if `toolIsolation` is set to `'off'`, `guard.js` stays fully active.
2. **Dynamic Catalog, Repo Fingerprint & Mnemon Split (`capabilities.js`)**:
   - `buildRepoFingerprint(repoRoot)` performs a 0-token root marker scan (`package.json`, `manifest.json`, `build.gradle*`, `*.apk`, `Dockerfile`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `cordis.patch.yml`, `.obsidian`, etc.) to suggest initial tool groups before any LLM turn.
   - `discoverCapabilitiesCatalog(ctx, cwd, signal)` inspects live registered global tools, `ctx.get('skills')`, and `ctx.get('agencyAgentsLibrary')`, grouping tools into canonical groups (`core-read`, `core-dev`, `web`, `mnemon-core` [5 tools including write], `mnemon-read` [3 read-only tools], `mission-lead`, plus dynamic plugin/MCP groups such as `android`, `mcp:frida`, `mcp:rea`, `mcp:windows`, `mcp:notion`, `ego-browser`, `skills`, `agency`, `undo`, `agy-staff`) with exact `toolCount` and schema-size `estimatedTokens`.
   - `applyAgentIsolation(agent, profile)` **always intersects** the target allowlist against `tools.view(agent).restrictableNames` (and strips `'run_code'` plus `HARD_DENYLIST`) before calling `agent.ctx.tools.restrict({ allow })` (preventing DSH throws on unknown/non-restrictable names, while `tools.definitions()` serves catalog discovery even when Lead is restricted), omits `'skill'` when scoped skills are injected as `mission:approved-skills` (`order: 9840`, automatically suppressing `dsh-tool-skill`'s 22 KB `<available_skills>`), filters `system-prompt/assemble` (`{ prepend: true }` waterfall after inner hooks, keeping `'mnemon'`/`'mnemon:snapshot-history'` when approved and stripping unapproved foreign sections such as `agency:experts`/`agency:teams`), and returns a composite `disposer()`. Because stacked `tools.restrict()` calls intersect, runtime expansion in `mission_grant_capabilities` always invokes the previous disposer before re-applying the expanded allowlist.
   - Child isolation binds via `ctx.on('agent/created', ...)` keyed by pre-allocated `childId`, guaranteeing isolation and persona overlays (`mission:worker-persona`, `order: 9850`) apply **before** the child's first LLM turn.
   - Lead isolation (`toolIsolation: 'strict'`, default) is **unconditionally disposed** on `mission_complete`, `/mission clear`, `/mission cancel`, and controller disposal so the user's normal session toolset is always restored.
3. **Adaptive Planning Curation (`curator.js`)**:
   - `mission_catalog_search` provides compact (~400-token) search across all 332 Agency personas, installed Skills, and Tool Groups (admitted to Lead in all phases + `capability_curator`).
   - `mission_planning_research` (Lead ONLY, `planning` phase ONLY) spawns 1–3 parallel strictly read-only subagents (`capability_curator`, `codebase_scout`, `web_researcher`; 180s timeout; Worker Pool routing with failover) to gather capability recommendations, codebase context, and external docs before Lead proposes a plan with `design_options`, `risks`, `capabilities`, and per-task `persona_slug`/`skills`/`tool_groups`.
4. **Safe Agency Persona Overlay (Zero Shadow Orchestration)**:
   - Optional Cordis services `agencyAgentsLibrary` and `agencyAgentsPersona` are queried gracefully (no-op if absent).
   - Persona markdown is template-escaped (`{{` → `{ {`), capped (max 6,000 chars), registered as `mission:worker-persona` (`interpolate: false`), and ordered **after** Mission worker safety, `write_scopes`, and reporting rules so Mission governance always wins.
   - All Agency delegation tools (`summon_expert`, `summon_experts`, `summon_expert_team`, `get_expert_team`, `list_expert_teams`) plus raw subagent, Goal, Agent Teams mutation, and `undo_*` tools remain unconditionally on the **Hard-Denylist** (never grantable by plan or runtime grant).
5. **Mid-Mission Emergency Valve (`mission_grant_capabilities`)**:
   - Admitted to Lead in `executing`/`validating` (denied in `planning`) targeting `lead`, `all_workers`, or `task:<id>`.
   - Unconditionally rejects Hard-Denylist tools and rejects write tools on `readonly` tasks or Scrutiny validators.
   - Default policy (`leadAutoApproveSensitive: false`, i.e. **`all-except-sensitive`**): safe groups/skills/personas auto-approve immediately without interrupting the user; **Sensitive Groups** (`mcp:frida`, `mcp:windows`, `android`) that were not already approved in the Plan gate through `userQuestions.ask()` unless `leadAutoApproveSensitive: true`.
   - Every grant updates active Lead `tools.restrict()` immediately (when targeting Lead), appends an immutable audit record to `plan.capabilityGrants[]`, and syncs `plan.md`, WebUI projection, and `<repo>/.mission/` mirror.
6. **Three additive configuration keys (`models.js`)**:
   - `toolIsolation`: `'strict' | 'workers-only' | 'off'` (default `'strict'`)
   - `leadAutoApproveSensitive`: `boolean` (default `false`)
   - `capabilityCurator`: `'auto' | 'always' | 'inline'` (default `'auto'`)

## Alternatives Considered

- **Build standalone `dsh-capability-curator` (Option B) immediately** — rejected for 0.4.2: adds cross-plugin packaging, versioning, and deployment coordination risk before Mission's own isolation profile has been battle-tested in production. Instead, Option A ships inside Mission Pilot with a strict module seam ready for Option B extraction.
- **Rely exclusively on `tools.guard` without `tools.restrict`** — rejected: `tools.guard` blocks execution *after* the model pays for 30K+ tokens of unused tool schemas and wastes turns calling blocked tools.
- **Allow Agency `summon_expert` to run Workers** — rejected: bypasses Mission's linked worktrees, net-diff `write_scopes`, Worker Pool failover, ADR-0001 budgets, and dual Validator gate.
- **Require full Plan Re-Approval for every mid-mission tool addition** — rejected: creates unnecessary friction when a Worker merely needs `web` or one skill; the `'all-except-sensitive'` grant valve preserves safety on high-impact host/device tools while keeping safe grants zero-friction and audited.

## Invariants

1. `tools.restrict({ allow })` MUST ONLY receive names present in the live registered global tool list (intersected immediately before calling `restrict`).
2. Hard-Denylist tools (`subagent`, `spawn_subagent`, `create_agent`, `summon_expert`, `summon_experts`, `summon_expert_team`, `get_expert_team`, `list_expert_teams`, `team_task_create`, `team_task_update`, `create_goal`, `update_goal`, `complete_goal`, `clear_goal`, `disarm_goal`, `undo_*`) can NEVER be granted through plan approval, task specs, or `mission_grant_capabilities`.
3. Write/shell tools can NEVER be granted to `mode: "readonly"` tasks or Scrutiny validators.
4. Lead's `tools.restrict` disposer MUST execute on `mission_complete`, `/mission clear`, `/mission cancel`, and controller disposal so no session is left permanently restricted.
5. `agencyAgentsLibrary`, `agencyAgentsPersona`, and `skills` are optional services; their absence MUST degrade silently without failing Mission start, planning, or dispatch.
6. All new projection fields (`capabilities`, `capabilityGrants`, `designOptions`, `risks`, task `persona*`/`skills`/`toolGroups`) are optional/nullable under `SCHEMA_VERSION = 4`.

## Consequences

- **Major token & latency reduction**: Child subagents and strict-mode Leads stop loading irrelevant plugin schemas and the 22 KB `<available_skills>` block on every turn.
- **Higher specialization quality**: Tasks receive focused domain guidance from 332 Agency personas while strictly obeying Mission's worktree, scope, and validation guarantees.
- **Observable & auditable grants**: Both Plan Review and Mission Board expose active/hidden tool groups, projection-reported token savings, task personas, and every mid-mission capability grant.
- **Operational fallback**: Setting `toolIsolation: 'off'` immediately disables `tools.restrict` and prompt filtering without disabling `guard.js` security invariants.

## Migration / Option-B Extraction Path (`dsh-capability-curator`)

`capabilities.js` and `curator.js` are intentionally isolated from Mission orchestration internals (no imports from `controller.js`, `plan-review.js`, `worktree.js`, `integration.js`, `projection.js`, or `repo-mirror.js`). When DSH users want capability curation in general non-Mission chats, `capabilities.js` + `curator.js` can be extracted verbatim into a standalone `@local/dsh-capability-curator` bundle exposing a `capabilityCurator` Cordis service, and Mission Pilot can delegate to `ctx.get('capabilityCurator')` with zero changes to Mission's wire contract or workflows.
