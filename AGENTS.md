# AGENTS.md

Guidance for AI agents working in `@local/dsh-mission-pilot`.

## Mandatory Pre-Work Reading (Anti-Overlap Governance)

**Before** proposing, designing, or implementing any new feature, tool, HTTP route, UI surface, or configuration key, you **MUST** read:

1. [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — system boundaries, server module ownership, `client-src/` bundle layout, DSH host contracts, and Option-B extraction seam.
2. [`docs/WORKFLOWS.md`](docs/WORKFLOWS.md) — adaptive planning, capability provisioning, integration/validation/recovery, and release/rollback workflows.
3. [`docs/FEATURE-REGISTRY.md`](docs/FEATURE-REGISTRY.md) — canonical single-owner index of all tools, routes, commands, UI surfaces, settings, projection fields, and mandatory **Do-Not-Duplicate** rules.
4. [`GLOSSARY.md`](GLOSSARY.md) — canonical repository vocabulary.
5. [`docs/adr/`](docs/adr/) — accepted architecture decision records (`0001` validation budget scope, `0002` capability isolation & curation, `0003` one-way repo mission mirror).

### Non-Negotiable Engineering Guardrails

- **Check the registry first:** Never duplicate an existing tool, route, setting, or guard policy. If a genuine architectural addition is needed, record an ADR in `docs/adr/` and update `docs/FEATURE-REGISTRY.md` + `GLOSSARY.md` in the same change.
- **Guard vs. Capabilities boundary:** `guard.js` owns monotonic runtime security/containment; `capabilities.js` + `curator.js` own visibility (`tools.restrict`), prompt filtering, catalog curation, and Agency persona overlays. Never cross-contaminate them or import orchestration modules into `capabilities.js` / `curator.js`.
- **Generated client bundle:** Edit `client-src/*.js`, NEVER edit `client.js` by hand. Run `npm run build:client && npm run check:client && npm test` before finishing, keep 100% EN/VI key parity in `DICT_EN`/`DICT_VI`, and NEVER add `@deepseek-ai/dsh-client-ui-primitives` to `package.json` `dsh.client.inject`.
- **Storage boundaries:** `$DSH_HOME/storages/mission-pilot/` is the sole Source of Truth; `<repo>/.mission/` is a strictly one-way mirror (never written in `planning`); high-frequency telemetry lives only in RAM via `/api/mission-pilot/live-activity` (zero `session.v4.jsonl` bloat).

## Agent skills

### Issue tracker

GitHub Issues in `ngav1491/dsh-mission-pilot`, driven with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles with their default strings: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` at the repo root, architecture decisions in `docs/adr/`. See `docs/agents/domain.md`.
