# 0.4.0 — Observation, Git handoff visibility, and UI/UX pass

Companion to `docs/UI-FIX-NOTES.md` (0.3.0). This file records the 0.4.0 changes to `client.js`
(now generated from `client-src/`), and the Host surfaces they consume.

## Build pipeline (new)

- `client.js` is generated: `client-src/00-…` … `80-apply-and-internals.js` are concatenated by
  `scripts/build-client.mjs` into the single `window.__ModuleLoader__.load({ id, factory(require) })`
  module. No bundler, no dependencies, byte-stable output.
- `npm run build:client` regenerates; `npm run check:client` (and `test/client-build.test.js`) fails
  when the committed bundle drifts from the sources. The parts are plain factory-body fragments:
  only the assembled output needs to be valid JavaScript.

## WebUI behaviour

1. **Validator detail** — `lastValidation.blockers` and `.notes` render as separate lists (blockers in
   `warnNotice`/error tone, notes neutral). A **verdict report** button opens
   `reports/validator-r<round>-a<attempt>.md` through the read-only artifact route.
2. **Worker reports** — task cards expose a **Report** button when the Host projected a report
   basename; the client now accepts `worker-*`, `candidate-*` and `validator-*` `.md` addresses,
   matching the Host allowlist exactly.
3. **Integration section** — branch name, `base → head` short SHAs, conflict/out-of-scope counts and
   task ids, plus the "Lead checkout unchanged" note. Deliberately **no diff output, no changed-file
   list, and no copy-git-command button** (owner decision).
4. **Live durations** — a client-only one-second ticker runs while Workers/Validators are active;
   running tasks use `now - startedAt`, finished tasks keep the Host `durationMs`.
5. **Dock** — completed Missions leave a compact, dismissible summary (keyed by `mission.id`) instead
   of vanishing; `Rescue` requires a second click within 5 s when nothing is stuck; the validation
   pill shows the active budget scope; preview task rows show live durations.
6. **Board** — every section is a disclosure (Tasks and Validation open by default); task filters
   (`All` / `Running` / `Problems`); semantic status pills; task secondary line with `waiting: …`
   (from the new `blockedBy` projection) and `origin: fix`; milestone budget pills
   (`attempts/maxAttempts` + "budget exhausted"); quick actions (`Models`, `Worktrees`, `History`)
   in both empty states.
7. **Artifact tab** — tab title reflects the artifact kind and report file name, `Refresh` reloads
   when the pane exposes a reload action (disabled with an explanation otherwise), `updatedAt` is
   shown, and `tasks.json` is pretty-printed.

## Security notes

- The artifact route rejects symlinks (`lstat` + `realpath` containment) and only accepts
  `plan|contract|tasks|knowledge` plus `worker-*` / `candidate-*` / `validator-*` `.md` reports.
- `enforceSessionModelPolicy: true` now fails closed when the session has **no recorded allowlist**
  (DSH's "parent route only" state) and also checks routes inherited from a configured `lead`.
- A diagnostic validation (`allow_unmerged`) no longer mints milestone/cumulative receipts.

## Host data these surfaces rely on

- `projection.js`: `tasks[].blockedBy`, `tasks[].reportName`, `lastValidation.blockers/notes/reportName`,
  `validationHistory[].reportName`, `milestones[].attempts/rounds/maxAttempts/budgetExhausted`, and
  `validationBudget { scope, maxRounds, used, rounds }`. `finishedAt` is `null` (never `0`) for a
  running task.
- Dashboard endpoint: `POST /api/mission-pilot/route-policy` returns the profile
  `subagentModelSelection` setting and, optionally, one session's allowlist.

## Configuration form

- New **Validation budget** section: `maxValidationRounds` (`1–12`), `validationBudgetScope`
  (`milestone` | `mission`) with a live summary line, and the session allowlist banner with
  `enforceSessionModelPolicy`.
- The banner lists the routes authorized for child agents and explains how to grant more
  (`@deepseek-ai/dsh-tool-subagent/model-selection-settings` → `enabled` + `allowedModels`).
- A non-blocking warning appears when an effective Validator route collides with an enabled Worker
  Pool model (self-review bias), including inherited routes.
- Advanced timeout fields keep their millisecond inputs (schema range) but now sit next to the
  human-readable hint text for each value.
