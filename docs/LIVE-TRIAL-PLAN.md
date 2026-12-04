# Mission Pilot — live trial on a disposable profile

Baseline branch: `mission-pilot/webui-hardening` @ `f1bf1b1` (rollback point).
Working branch: `mission-pilot/artifact-deeplink`.
Bundle snapshot: `/tmp/mission-pilot-bundle-20261204-phase2` (sha256 manifest `/tmp/mission-pilot-bundle-20261204-phase2.sha256`, commit `a2927dd`). Rollback baseline: commit `f1bf1b1` on `mission-pilot/webui-hardening`.
Git fixture: `/tmp/mission-trial-fixture` @ `c961748` (non-sensitive).
Disposable profile: `mission-trial` at `/root/.dsh/profiles/mission-trial`, initialized from shipped `web` template; bundle layer `@local/dsh-mission-pilot` verified by `dsh --profile mission-trial --dump-config`.

## Constraints

- Never install into, restart, or edit the serving `web` profile.
- Never use the git fixture for real work; keep all trial artifacts under `/tmp`.
- Record provider/model and an explicit cost cap **before** any provider-backed mission.
- Record browser observations separately from unit/Cordis test output.
- Stop if the disposable browser, profile, or approved provider budget is unavailable.

## Boot

```sh
dsh --profile mission-trial --port 0 --no-open
```

Use the printed loopback URL. Port 0 avoids colliding with the serving profile.
The browser must be opened by the user; do not launch a separate browser from a shell or touch personal browser profiles.

## Scenarios

### S0 — cold-open smoke (no provider calls)
1. Open `Plugins` in the trial WebUI and expand the `dsh-mission-pilot` row.
2. Confirm provider/model dropdowns are populated, none of the three stored roles shows `(no longer in catalog)`, and the unsaved-changes bar appears only after an edit.
3. Open two browser tabs on the row; save a trivial change in tab A, then edit in tab B and save. Confirm the conflict notice appears and tab B's staged selection is preserved with "Apply again".
4. Collapse and reopen the row; confirm unsaved state either survives or warns (per AC-2).

### S1 — slash command and board tab (no provider calls)
1. In the chat composer type `/mis` then press `Tab`: it must insert the `/mission ` chip and allow a free-text objective (popupSelect must not intercept).
2. Open the mission board from the header action, the conversation dock, and the right-sidebar guide entry (`order: 28`). Each opens the board for the current session.
3. Repeat a click on an already-open board: only a reveal highlight is expected; a first open does not flash (by DSH design).
4. Switch between two sessions and confirm each board follows its own session.

### S2 — readonly mission (provider-backed, bounded)
1. Start a small readonly mission on the fixture objective "verify add() returns a+b". Dismiss the plan card once, revise, then approve.
2. Observe Goal/Team projections, readonly guard denials, dual Validator (Scrutiny then User Testing), and seal.
3. Confirm the board shows assertion evidence and that the artifact buttons open read-only tabs for `plan.md`, `validation-contract.md`, `tasks.json`, and `knowledge.md`. Report snapshots are supported by the server allowlist but **not exposed in the UI in this phase**; a pasted foreign-session artifact address must be rejected.

### S3 — worktree mission (provider-backed, bounded)
1. Use two bounded dependent tasks on the fixture, both `mode: worktree`, with at least one required assertion.
2. Verify emitted commit lineage, integration HEAD changes, cumulative final validation on the final HEAD, displayed assertion evidence, and that the Lead checkout stays at its original HEAD.
3. Confirm no `O(K^2)` revalidation and no `stopping-unconfirmed` wedge.

## Budget and stop conditions

- Provider/model: to be recorded in the run log from the trial profile's session route.
- Hard cap: at most 2 provider-backed missions, 3 validation rounds each, 2 workers per mission.
- Stop immediately on unexpected cost growth, a provider 400 from strict structured output, or any state that requires touching the serving profile.

## Evidence to retain

- Browser: screenshots/console for S0–S3, with timestamps.
- Provider: raw validator output and verdicts, separately from unit test output.
- Host: `git status` of the fixture before/after, `dsh --profile mission-trial --dump-config`, and the bundle sha256 manifest.
