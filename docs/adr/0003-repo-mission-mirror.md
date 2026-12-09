# ADR-0003: One-Way Best-Effort `<repo>/.mission/` Mirror (`$DSH_HOME` Remains Source of Truth)

- **Status:** Accepted (0.4.2)
- **Date:** 2026-12-09
- **Builds on:** Externalized Mission directory (`artifacts.js`, P1-3) and ignored-file policy (`worktree.js`, P0-6)

## Context

Mission Pilot already maintains a durable Mission directory under `$DSH_HOME/storages/mission-pilot/sessions/<sanitized-session>/mission/` containing `plan.md`, `plan-v<N>.md`, `validation-contract.md`, `tasks.json`, `knowledge.md`, and `reports/*.md`. While ideal for Host durability, permissions (`0o700`/`0o600`), and session isolation, storing artifacts exclusively under `$DSH_HOME` creates friction for developers working in their IDE or terminal:

1. Opening the approved plan, validation contract, knowledge notes, or final seal summary alongside project source code requires locating an opaque session key under `~/.dsh/storages/mission-pilot/sessions/...`.
2. Reviewing historical Missions completed in a repository is difficult from the repo root without running `/mission history` inside DSH WebUI.

However, moving Mission's canonical storage into `<repo>/.mission/` would introduce severe correctness and security regressions:
- Workers running in linked worktrees or the Lead workspace could tamper with canonical state, approval hashes, or validation contracts.
- Unapproved planning drafts would dirty a repository before the user ever clicked **Approve**.
- Editing tracked `.gitignore` would pollute the user's Git diff and risk committing tool-local config.
- Read-only repositories or non-Git workspaces could crash Mission orchestration if repo writes were on the critical path.

## Decision

Add `repo-mirror.js` as a **strictly one-way, best-effort, non-blocking mirror** from `$DSH_HOME` to `<repo>/.mission/`:

1. **`$DSH_HOME` remains the sole Source of Truth**:
   - All state snapshots (`sessions/<key>.json`), approval bindings, ADR-0001 budgets, lockfiles, worktrees, and WebUI artifact serving (`POST /api/mission-pilot/artifact`) read and write **exclusively** under `$DSH_HOME/storages/mission-pilot/`.
   - Mission Pilot **never reads** `<repo>/.mission/` back as authoritative state, contract, or report input.
2. **Lifecycle gating & settings (`models.js`)**:
   - `repoMirrorMode`: `'on-approve' | 'on-seal' | 'off'` (default `'on-approve'`).
   - `repoMirrorMaxKeep`: `integer (1..50)` (default `10`).
   - **Never writes during `planning`**: unapproved proposals, abandoned plans, or pre-approval revisions never create `<repo>/.mission/`.
   - Under `'on-approve'`, mirroring starts immediately on Plan Approval and refreshes best-effort on plan revisions, task updates, capability grants, validation verdicts, and seal.
   - Under `'on-seal'`, mirroring writes once at `mission_complete`.
   - Under `'off'`, `<repo>/.mission/` is never touched.
3. **Mirrored directory layout**:
   - `<repo>/.mission/<missionId>/`: `plan.md`, `plan-v<N>.md`, `tasks.json`, `validation-contract.md`, `knowledge.md`, `summary.md` (written on seal), and `reports/*.md`.
   - `<repo>/.mission/LATEST.md`: lightweight pointer/summary of the most recently synced Mission in that repository.
   - Pruning deletes only the oldest `<missionId>` directories inside `<repo>/.mission/` beyond `repoMirrorMaxKeep`; it **never** deletes anything in `$DSH_HOME`.
4. **Zero Git noise (`info/exclude` + `DISPOSABLE_IGNORED_DIRS`)**:
   - On first sync inside a Git repository, `repo-mirror.js` resolves `<git-common-dir>` via `git rev-parse --git-common-dir` and idempotently appends `# dsh-mission-pilot\n.mission/\n` to `<git-common-dir>/info/exclude`.
   - Mission Pilot **never modifies tracked `.gitignore`**.
   - `.mission` is added to `DISPOSABLE_IGNORED_DIRS` in `worktree.js` so ignored `.mission/` entries never block integration, validation, or worktree cleanup.
5. **Write protection & non-blocking failure semantics**:
   - `guard.js` protects `<repo>/.mission` from Worker and Validator writes so child agents cannot corrupt or abuse the mirror.
   - Any filesystem error (read-only mount, permission error, missing directory) is caught, logged, and surfaced in `mission.repoMirror.error` without ever failing approval, dispatch, integration, validation, or seal.

## Alternatives Considered

- **Make `<repo>/.mission/` the primary Source of Truth** — rejected: breaks session isolation, creates tampering vectors from Workers, couples Mission durability to repo writability, and breaks non-writable workspaces.
- **Add `.mission/` to tracked `.gitignore`** — rejected: mutates user-tracked files without asking, causing unwanted diffs in commits and PRs.
- **Bidirectional sync (let users edit `.mission/plan.md` to alter the Mission)** — rejected: breaks `planHash` immutability, Plan Review Card approval binding, and single-writer durability.
- **Write drafts during `planning`** — rejected: creates junk directories in repos for cancelled or exploratory `/mission` runs.

## Invariants

1. Zero files are created under `<repo>/.mission/` while `plan.phase === 'planning'` (or before first approval).
2. `<git-common-dir>/info/exclude` is updated idempotently (no duplicate `.mission/` blocks); tracked `.gitignore` is NEVER modified.
3. Mirror failures NEVER throw out of `plan-review.js`, `controller.js`, `validation.js`, or `mission_complete`; errors are isolated to `plan.repoMirror.error`.
4. Pruning under `<repo>/.mission/` respects `repoMirrorMaxKeep` (1..50) and NEVER touches `$DSH_HOME/storages/mission-pilot/`.
5. Workers and Validators cannot write to `<repo>/.mission/` (`guard.js`), and `.mission` is classified as disposable ignored (`worktree.js`).
6. `POST /api/mission-pilot/artifact` continues serving strictly from `$DSH_HOME`, never from `<repo>/.mission/`.

## Consequences

- Developers immediately see readable Mission plans, contracts, knowledge notes, worker/validator reports, and seal summaries right inside `<repo>/.mission/` in their IDE, with clean `git status`.
- `$DSH_HOME` security, atomic writes, and tamper resistance remain completely intact.
- Multi-worktree setups share `<git-common-dir>/info/exclude`, so `.mission/` stays ignored across both the main checkout and linked worktrees automatically.
- Users who prefer zero files inside their repository can set `repoMirrorMode: 'off'` (or `'on-seal'` for final-summary-only exports) in **Plugins → Mission pilot → Configure → Advanced**.
