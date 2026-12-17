# ADR-0016: Mission Control Visual Cockpit (`conversation.view`), Live Transition Telemetry & Floating Board Pop-out

- **Status:** Accepted (`0.6.1+`)
- **Date:** 2026-12-17
- **Refines / Builds on:** [ADR-0007](0007-adversarial-verifier-and-stall-watchdog.md) (Zero-LLM RAM Stall Watchdog & Live Activity), [ADR-0008](0008-dsh-host-contracts-and-critic-hardening.md) (DSH Host Contracts), [ADR-0014](0014-worker-settlement-convergence-and-milestone-sizing.md) (Dual-Validation Convergence & Soft Wrap-Up), [ADR-0015](0015-per-kind-validation-budget-and-turn-tail-structured-output.md) (Per-Kind Validation Budget & Structured Output Tail)

## Context

Prior to this change, all Mission Pilot visual observability lived inside the narrow right-sidebar `MissionBoardTab` (`sidebar.right.pane.tab`) and the compact `MissionDock` (`conversation.input.dock`). While adequate for inspecting lists and collapsible sections, narrow sidebar columns cannot comfortably host spatial orchestration visualizations:

1. **Animated Multi-Agent Topology:** Operators managing parallel Workers, Planning Research scouts, Unified Advisory, Integration Hub, and sequential `Host Gate → Scrutiny → User Testing` validation pipelines need a live spatial graph showing active handoffs, tool activity, stall alerts, and wrap-up countdowns.
2. **Task Dependency DAG & Execution Timeline (Gantt):** `blockedBy` chains, critical paths, `supersedes_task_ids` fix lineage, Warm Retry attempts, and Worker soft wrap-up (`T - 240s`) vs. hard deadline markers require wide horizontal space.
3. **Executive Telemetry & Quality Convergence Analytics:** At-a-glance KPI cards (Completion ring, dual Scrutiny / User Testing radial budget gauges, Host activation pool utilization, Context Shield tool-group savings) plus an interactive Contract Assertion × Verifier heatmap matrix and Blocker Convergence burn-down chart belong on a full-width canvas.
4. **Sidebar Flexibility:** Users who want to keep `MissionBoardTab` visible beside Chat or floating over another pane had no one-click Pop-out Float / Dock toggle using DSH's native `sidebarRight.float` / `sidebarRight.dock` APIs.

## Decision

1. **Full-Width `conversation.view` Slot (`id: 'mission-control'`, `order: 20`):**
   - Register `MissionControlView` (`client-src/66-mission-cockpit-view.js`) into DSH's sanctioned `conversation.view` slot without modifying `mod.inject` (`slots`, `sidebarRight`, `sessions`, `remote`, `locale`, `resources` are already injected and `@deepseek-ai/dsh-client-ui-conversation` is already declared in `package.json`).
   - Verified against DSH `0.2.2-rc.5` (`DefaultConversationViews.tsx`, `ConversationRoot.module.css`, `ConversationSession.tsx`, `assembler.ts`):
     - `ConversationNodeAssembler.activateTarget('mission-control')` safely returns without throwing when a view relies on session projections (`faceOf('mission')`) instead of a conversation event target.
     - Opt into DSH's `data-conversation-composer-overlay=""` layout contract so `.viewArea` establishes a bounded viewport (`flex: 1 1 0; min-height: 0; overflow: hidden`) and hides transcript width-resize handles.
     - Enforce Rule R8 bounded scrollports (`mp-cockpit-scroll`) with generous `paddingBottom: 'calc(var(--dsh-composer-height, 152px) + 28px)'` so bottom content never clips behind DSH's sticky composer card.
   - Provide five sub-view tabs (`Overview`, `Topology`, `DAG & Timeline`, `Quality & Matrix`, `Kanban` reusing `partitionKanbanTasks`), live Pause/Resume, 2-click confirmed Rescue (`useRescueConfirm`), Back to Chat (`openView('chat')`), Open Sidebar Board (`openMissionBoard`), inline responsive `TaskDetailDrawer` on task click, subagent chat deep-link (`openSubagentChat`), and a graceful empty state (`data-mission-cockpit="empty"`).

2. **Zero-Dependency Visual Modules (`client-src/62..64`):**
   - `client-src/62-mission-topology.js`: `buildMissionTopologyModel` + `MissionTopologyGraph` (phase-adaptive 4-column SVG graph with animated `mp-topo-edge-flow` Bezier edges, health halos, wrap-up countdown rings, live tool pills, and live pulse feed with targeted Rescue/Chat actions).
   - `client-src/63-mission-dag-gantt.js`: `computeTaskDagLayout` (cycle-safe topological depth + critical path + milestone swimlanes), `MissionDagGraph`, `buildMissionTimelineLanes`, and `MissionGanttTimeline` (swimlanes with `T - 240s` amber wrap-up & red deadline markers, retry/Warm Retry markers).
   - `client-src/64-mission-analytics.js`: `buildAssertionMatrixModel`, `buildBlockerConvergenceSeries`, `buildExecutiveKpiModel`, `MissionExecutiveHud` (4-card KPI grid with dual Scrutiny/User Testing radial gauges, activation pool bar, Context Shield), and `MissionQualityPanel` (Assertion × Verifier heatmap matrix + Blocker Convergence SVG burn-down chart).
   - All visual modules strictly adhere to **Rule R3** (never rendering inline git diffs/changed-file lists for Integration), **Rule R4** (real Host-reported tokens & backend `estimatedSavedTokens` only; explicit dash when absent), and verified `design-platform.css` `--dsw-alias-*` CSS tokens only.

3. **RAM-Only Transition Telemetry (`recentEvents` & `activationPool`):**
   - Extend `session-lifecycle.js` / `watchdog.js` / `controller.js` / `worker-runner.js` / `validation.js` with an in-memory per-session ring buffer (`recentEventsBySession`, capped at `32`, cleared on mission clear/dispose) emitted strictly via `POST /api/mission-pilot/live-activity` alongside `activationPool: { active, max }`.
   - Zero prompt text, zero stream chunks, and **zero bytes** written to `session.v4.jsonl` (strictly upholding **Rule R6** and the Option-B seam **Rule R11**).

4. **Sidebar Pop-out Float / Dock & Quick Cockpit Switch (`client-src/60-mission-board.js`):**
   - Add Pop-out Float / Dock button to `MissionBoardTab` header backed directly by DSH's `ctx.sidebarRight.float(tabInfo.tab.id)` and `ctx.sidebarRight.dock(tabInfo.panel.id)` (verified against `dsh-client-ui-sidebar-right/src/client/service.ts` and `tab-info.ts`).
   - Add a quick **Mission Control** open-view button (`openMissionCockpit`) in `boardHeader` without altering existing section defaults (`sectionsOpen.milestones === false`) or existing header button selectors.

## Consequences

- **Positive:** Operators gain a full-width, live-animated visual Mission Control center directly inside DSH's native Conversation View strip while keeping Chat one click away and keeping the Right Sidebar Mission Board floatable/dockable on demand. Zero external chart/graph dependencies, zero JSONL bloat, and 100% EN/VI i18n parity.
- **Trade-offs:** The `client.js` generated bundle grows by four additive visual fragments (`62`, `63`, `64`, `66`), all assembled deterministically by `scripts/build-client.mjs` with zero runtime third-party packages. When a session has no active Mission, the `Mission Control` view tab still renders a lightweight guidance card pointing users to `/mission <objective>` and Models/Doctor.
