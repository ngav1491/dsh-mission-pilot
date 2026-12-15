# AGENTS.md

Guidance for AI agents working in `@local/dsh-mission-pilot`.

## Mandatory Pre-Work Reading (Anti-Overlap Governance)

**Before** proposing, designing, or implementing any new feature, tool, HTTP route, UI surface, or configuration key, you **MUST** read:

1. [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — system boundaries, server module ownership, `client-src/` bundle layout, DSH host contracts, and Option-B extraction seam.
2. [`docs/WORKFLOWS.md`](docs/WORKFLOWS.md) — adaptive planning, capability provisioning, integration/validation/recovery, and release/rollback workflows.
3. [`docs/FEATURE-REGISTRY.md`](docs/FEATURE-REGISTRY.md) — canonical single-owner index of all tools, routes, commands, UI surfaces, settings, projection fields, and mandatory **Do-Not-Duplicate** rules.
4. [`GLOSSARY.md`](GLOSSARY.md) — canonical repository vocabulary.
5. [`docs/adr/`](docs/adr/) — architecture decision records (`0001`–`0014`, covering validation budget scope, capability isolation & curation, repo mirror, cross-platform workspace config, interviewer/critic, warm retry & escalation, adversarial verifier & watchdog, host contracts & critic hardening, host adapter & activation budget, planning state machine, controller decomposition & svc ports, strict plan critic & scope freeze, async planning subagents, and `0014` worker settlement durability, dual-validation convergence, unified Advisory replacing Plan Critic, milestone sizing, & Advanced wrap-up controls).

### Non-Negotiable Engineering Guardrails

- **Check the registry first:** Never duplicate an existing tool, route, setting, or guard policy. If a genuine architectural addition is needed, record an ADR in `docs/adr/` and update `docs/FEATURE-REGISTRY.md` + `GLOSSARY.md` in the same change.
- **Guard vs. Capabilities boundary:** `guard.js` owns monotonic runtime security/containment; `capabilities.js` + `curator.js` own visibility (`tools.restrict`), prompt filtering, catalog curation, and Agency persona overlays. Never cross-contaminate them or import orchestration modules into `capabilities.js` / `curator.js`.
- **Generated client bundle:** Edit `client-src/*.js`, NEVER edit `client.js` by hand. Run `npm run build:client && npm run check:client && npm test` before finishing, keep 100% EN/VI key parity in `DICT_EN`/`DICT_VI`, and NEVER add `@deepseek-ai/dsh-client-ui-primitives` to `package.json` `dsh.client.inject`.
- **Storage boundaries:** `$DSH_HOME/storages/mission-pilot/` is the sole Source of Truth; `<repo>/.mission/` is a strictly one-way mirror (never written in `planning`); high-frequency telemetry lives only in RAM via `/api/mission-pilot/live-activity` (zero `session.v4.jsonl` bloat).
- **Host core & service compatibility (mandatory for new workflows / structural changes):** Before designing or implementing any new workflow, lifecycle state machine, subagent dispatch/disposal path, task-board synchronization, automated goal-loop hook, prompt/tool policy guard, or WebUI projection change, you **MUST** inspect and cross-check the installed host runtime's live core services and contracts—specifically event ordering (e.g., disposal vs. completion settlement), strict persistence/projection schemas and enum sets, active-subagent concurrency ceilings, and structured-output/inbox delivery invariants. Never alter or bypass host-owned enums, payload shapes, or lifecycle invariants; isolate host seams behind `host-adapter.js`, keep plugin extensions additive and internal, and verify compatibility against `test/real-host-contracts.test.js`.
- **Advanced configuration for operational timing & tuning:** Expose operational timing, convergence, and wrap-up thresholds (such as Worker soft wrap-up lead time — e.g., `T - 240s` default via `workerSoftWrapUpLeadMs` — alongside timeouts, grace periods, and watchdog thresholds) under the **Advanced** configuration section (`models.js` schema, workspace overrides, `client-src/30-config-form.js` Advanced panel, and 100% EN/VI parity in `DICT_EN`/`DICT_VI`), rather than hardcoding magic numbers in orchestration logic.

## Agent skills

### Issue tracker

GitHub Issues in `ngav1491/dsh-mission-pilot`, driven with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles with their default strings: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` at the repo root, architecture decisions in `docs/adr/`. See `docs/agents/domain.md`.
