# ADR-0004: Cross-Platform Windows Foundation, Environment Doctor & FS Fallback, Non-Git / 1-Click Git Baseline Bootstrap, and Per-Project Workspace Model Config

- **Status:** Accepted (0.4.3)
- **Date:** 2026-12-10
- **Builds on:** `guard.js` capability guards (0.3.0 / 0.4.1), [ADR-0002](0002-capability-isolation-and-curation.md) (Capability Isolation & Curation), [ADR-0003](0003-repo-mission-mirror.md) (One-Way `.mission/` Mirror)

## Context

Live Windows usage of `@local/dsh-mission-pilot` (`0.4.2`) exposed four structural gaps that did not surface on healthy POSIX/Linux Git repositories:

1. **POSIX-only assumptions in path handling, shell scanning, symlinks, Git invocation, and atomic writes**:
   - Case-sensitive lexical path comparison (`isPathInside`) failed on Windows drive casing (`C:\` vs `c:\`), mixed `/` and `\` separators, and `\\?\` extended-length prefixes.
   - `inspectUserTestingShellCommand` in `guard.js` assumed POSIX `bash` syntax—treating backslashes as escapes (corrupting `.\test\app.test.js`), treating PowerShell backtick `` ` `` escapes as POSIX command substitution, missing PowerShell here-strings (`@'...'@` / `@"..."@`), rejecting `$null` / `NUL` redirections, and failing to strip `.exe`/`.cmd`/`.bat`/`.ps1` extensions or catch Windows/PowerShell mutating cmdlets (`Set-Content`, `Remove-Item`, `Move-Item`, `robocopy`, etc.).
   - `ensureIntegrationNodeModules` created `'dir'` symlinks, which require Administrator privileges or Windows Developer Mode, and `removeIntegrationNodeModules` compared targets case-sensitively without stripping `\\?\`.
   - `git` spawns omitted `-c core.longpaths=true` and `windowsHide: true`, failed when `git.exe` was installed in standard Windows paths outside `PATH`, and `fs.renameSync` could hit transient `EPERM`/`EBUSY`/`EACCES` errors under Windows antivirus/indexer locks.
   - `schema.js` only searched POSIX fallback paths when locating DSH host packages.
2. **Silent environment degradation on broken Windows hosts (e.g., missing/blocked `@vscode/ripgrep` or host FS tools)**:
   - When host search/read tools were missing or `@vscode/ripgrep` failed to execute, users had no self-diagnostic command and isolated agents could be blinded with zero working file inspection tools. Adding a permanent fallback tool unconditionally would waste prompt schema tokens on every turn for healthy Linux/macOS/Windows hosts.
3. **Non-Git and unborn-HEAD workspaces causing Validator spam and abrupt `proposePlan` failure**:
   - Workspaces without `.git` (`no_git`) or with zero commits (`unborn_head`) still exposed `mission_git_inspect` and included Git/integration instructions in Validator prompts, triggering repeated `fatal: not a git repository` failures during read-only validation.
   - Proposing a plan with `mode: "worktree"` tasks on a `no_git` or `unborn_head` folder threw immediately instead of offering a safe, user-confirmed Git baseline bootstrap. Auto-staging existing files (`git add -A`) would be dangerous because untracked folders often contain secrets, build outputs, or unrelated files.
4. **Global-only model routing across heterogeneous workspaces**:
   - Plugin Settings (`Plugins → Mission pilot → Configure`) stored a single global configuration for all projects. Switching between a lightweight docs repo and a heavy polyglot codebase required leaving the workspace, editing global plugin settings, and mutating routes for every other open session.

## Decision

Introduce four coordinated capabilities in `0.4.3` across two new cohesive server modules (`platform.js`, `workspace-config.js`), one CLI diagnostic script (`scripts/doctor.mjs`), one conditional tool (`mission_fs_inspect`), one HTTP route (`POST /api/mission-pilot/workspace-config`), one slash subcommand (`/mission doctor`), one setting (`fsInspectFallback`), and a Right Sidebar `Models` view:

### Decision 1: Cross-Platform Windows Foundation (`platform.js`, `guard.js`, `integration.js`, `worktree.js`, `artifacts.js`, `state.js`, `repo-mirror.js`, `schema.js`)

- **`platform.js`** centralizes pure and OS-aware primitives parameterized by `platform = process.platform` so every Windows path and policy rule is unit-tested deterministically on Linux CI:
  - `stripWinExtendedPrefix(p)`: converts `\\?\UNC\` → `\\` and strips `\\?\`.
  - `normalizePathCrossPlatform(p, platform)`: normalizes `\` → `/`, collapses duplicate slashes (preserving UNC `//server/share`), strips trailing `/` (preserving `/` and `C:/`), and lowercases on `win32`.
  - `samePathCrossPlatform(a, b, platform)` and `isPathInsideCrossPlatform(child, parent, { allowEqual, platform })`: case-insensitive containment on `win32`, rejects cross-drive (`C:` vs `D:`), `..`, and sibling-prefix bypasses.
  - `resolveGitBinary({ env, platform, existsFn })`: checks `git` on `PATH` and on `win32` falls back to `%ProgramFiles%\Git\cmd\git.exe`, `%ProgramFiles(x86)%\Git\cmd\git.exe`, and `%LocalAppData%\Programs\Git\cmd\git.exe`.
  - `gitPlatformArgs(platform)`: prepends `['-c', 'core.longpaths=true']` on `win32` (`[]` on POSIX).
  - `execFilePlatformOptions(opts, platform)`: sets `windowsHide: true` on `win32` to prevent console window flashes.
  - `atomicWriteSyncSafe(filePath, content, { mode, dirMode, platform })`: atomic `wx` temp write + bounded `renameSync` retry (up to 4 retries on `EPERM`/`EBUSY`/`EACCES` on `win32`) + best-effort `chmodSync` (ignoring `EPERM`/`ENOSYS` on `win32`), adopted by `artifacts.js`, `state.js`, and `repo-mirror.js`.
- **PowerShell (`pwsh`) scanner & containment in `guard.js`** (preserving Rule R1 — all security enforcement stays in `guard.js`):
  - `isPathInside` delegates to `isPathInsideCrossPlatform`; path containment and `executeFsInspect` canonicalize Windows 8.3 short paths (`HUNGPV~1`) via `realpathSync.native` / `realpath.native` + `stripWinExtendedPrefix` (`canonicalPathSync`/`Async` in `platform.js`) before enforcing workspace/spill boundaries.
  - **Mission-scoped read-only DSH spill allowance (`0.4.4`)**: `matchDshSpillFilePath` (`platform.js`) + `guard.js` permit strictly **read-only** access (`read`, `read_image`, `grep`, and `mission_fs_inspect` `op: 'read' | 'grep'` only; never `list`, `glob`, `working_directory` `cd`, write/edit/delete, or shell) to single regular files inside `<tmpdir>/dsh-spill-*/session-<12hex>/<file>` or configured `<spillRoot>/session-<12hex>/<file>`, scoped to the owning Mission tree's session IDs (Lead, Workers, Validators, Planning Researchers, including `session.header.id`). Rejects raw `..` / relative traversal, symlinks, directories, sensitive filenames, foreign sessions, and arbitrary temp-dir files.
  - `inspectUserTestingShellCommand(command, depth, { shell, platform })` switches to PowerShell-aware lexing when `shell === 'pwsh'` (or `platform === 'win32'`): preserves `\` inside Windows paths, handles backtick `` ` `` escapes (instead of POSIX subshells) and PowerShell here-strings (`@'...'@` / `@"..."@`), permits `/dev/null`, `NUL`, and `$null` (case-insensitive) output redirections (`>$null`, `2>$null`, `> NUL`, `*>$null`), strips `.exe`/`.cmd`/`.bat`/`.ps1`/`.com` extensions in `cmdBasename`, peels PowerShell `$var = cmd` / `$var=cmd` assignment prefixes before checking commands, and blocks Windows/PowerShell mutating cmdlets & aliases (`set-content`, `sc`, `add-content`, `ac`, `out-file`, `new-item`, `ni`, `remove-item`, `ri`, `del`, `erase`, `rd`, `copy-item`, `cpi`, `copy`, `move-item`, `mi`, `move`, `rename-item`, `ren`, `rni`, `clear-content`, `clc`, `tee-object`, `icacls`, `attrib`, `robocopy`, `xcopy`, `mklink`, `restart-service`, `stop-service`, `start-service`, `stop-process`).
  - **Non-isolated User Testing `allowShell` gating (`0.4.4`)**: when no isolated `integrationWorktree` is active (non-Git or readonly-only Missions), `validation.js` passes `allowShell: false` to `buildRoleAllowlist('validator_user_testing')` so `pwsh`/`bash` are hidden from tool schemas in alignment with `guard.js`'s strict read-only fallback (Rule R10), and denial hints omit `mission_git_inspect` when non-Git while mentioning `mission_fs_inspect` when active.
  - `expandPathVars` expands `$env:DSH_HOME`, `$env:USERPROFILE`, `%USERPROFILE%`, and `$env:HOME`; `extractShellCdDirs` catches `Set-Location`, `sl`, `chdir`, and `cd /d`; `checkRuntimeProtectedTool` uses case-insensitive, slash-agnostic matching on `win32`.
- **Unprivileged Windows junctions (`integration.js`)**:
  - `ensureIntegrationNodeModules` creates `'junction'` links on `win32` (works for standard unprivileged Windows accounts without Administrator/Developer Mode) and `'dir'` symlinks on POSIX.
  - `removeIntegrationNodeModules` validates targets via `samePathCrossPlatform(stripWinExtendedPrefix(linkDest), expected)` before unlinking.
- **Windows DSH fallback paths (`schema.js`)**:
  - `DEFAULT_FALLBACK_PATHS` appends `%APPDATA%\npm\node_modules\@deepseek-ai\dsh`, `%LOCALAPPDATA%\pnpm\global\5\node_modules\@deepseek-ai\dsh`, and the sibling `node_modules` directory of `process.execPath`.

### Decision 2: Environment Doctor & Auto-Admitted Pure-Node `mission_fs_inspect` Fallback (`platform.js`, `capabilities.js`, `tools.js`, `commands.js`, `models.js`, `scripts/doctor.mjs`)

- **Environment Doctor (`runEnvironmentDoctor(ctx, { cwd, platform, force })`)**:
  - Cached for 60 seconds per `(cwd, platform)` unless `force: true`.
  - Probes: (a) `git` binary + version ≥ 2.36 (+ `core.longpaths` on `win32`), (b) `shell` (`pwsh` tool + `pwsh.exe` vs `powershell.exe` on `win32`; `bash` on POSIX), (c) `fs_tools` (live `read`, `write`, `edit`, `glob`, `grep` in `ctx.tools.definitions()`), (d) `ripgrep` (`@vscode/ripgrep` `rgPath` existence + `--version` check plus system `rg`/`rg.exe` on `PATH`), (e) `workspace_git` (`inspectGitRepo` `gitState`), and (f) `longpaths` (on `win32`).
  - Returns `{ platform, arch, checkedAt, overall: 'ok'|'warn'|'error', gitState, shellTool, needsFsFallback, systemRgPath, checks: [{ id, label, status, detail, installHint }] }` with copy-ready OS-appropriate commands (e.g., `winget install ...` on Windows).
  - Surfaced in three places: `/mission doctor` slash command (`commands.js`), standalone CLI `npm run doctor` (`scripts/doctor.mjs`), and the WebUI Right Sidebar (`Models` tab Environment Doctor card + dismissible `Board` warning banner when `overall !== 'ok'`).
- **Conditional pure-Node `mission_fs_inspect` fallback (12th tool in `tools.js`, 24th setting `fsInspectFallback` in `models.js`)**:
  - Configured via `fsInspectFallback: 'auto' | 'always' | 'off'` (default `'auto'`).
  - Registered with `{ when: ({ agent }) => control.shouldAdmitFsInspect(agent) }`: admitted ONLY when `fsInspectFallback === 'always'` OR (`fsInspectFallback === 'auto'` && `doctor.needsFsFallback === true`). On healthy hosts where host FS and ripgrep tools work, `mission_fs_inspect` is completely omitted — **zero prompt token overhead**.
  - Implemented via `executeFsInspect` in `platform.js` using pure `node:fs/promises` (zero shell) supporting `list`, `glob`, `grep`, and `read` (with optional `execFile(systemRgPath, ['--no-config', ...])` acceleration for `grep`/`glob`, automatic pure-Node fallback, `.git`/`node_modules` and binary skipping, and 32 KB output cap).
  - Guarded by `guard.js` (`READONLY_ALLOWED_TOOLS`, `PLANNING_SAFE_TOOLS`, `READONLY_PATH_ARGS: { ..., mission_fs_inspect: ['path'] }`) so workspace path containment and symlink refusal always apply.
- **Anti-blinding isolation safety (`capabilities.js`)**:
  - `CORE_READ_TOOLS` recognizes common host FS/search aliases (`read_file`, `view_file`, `list_dir`, `search_files`, `find_by_name`, `grep_search`) and the shell/pty capability check accepts `pwsh` alongside `bash`.
  - If `applyAgentIsolation` would intersect a role's allowlist down to zero file-reading tools when the host exposes read tools, it logs a warning and preserves safe read tools (or includes `mission_fs_inspect`) so no agent is ever blinded.
  - `capabilities.js` imports only pure/fs helpers from `platform.js`, strictly preserving the Rule R11 Option-B extraction seam.

### Decision 3: Non-Git Awareness & 1-Click Confirmed Git Baseline Bootstrap (`worktree.js`, `capabilities.js`, `controller.js`, `plan-review.js`, `validation.js`, `tools.js`)

- **Explicit `gitState` classification (`worktree.js`)**:
  - `inspectGitRepo(cwd)` classifies every workspace into `gitState`: `'ready' | 'unborn_head' | 'no_git' | 'bare' | 'no_git_binary'` alongside `hasCommits` and `gitBinary`.
  - `platform`, `gitState`, and `fsFallbackActive` are surfaced in `buildRepoFingerprint` and `<mission-state>` from Turn 1; `MISSION_POLICY` (`tools.js`), Worker prompts, and Validator prompts adapt dynamically to OS (`pwsh` vs `bash`), `isGitReady`, and active FS tools (`read`/`glob`/`grep` vs `mission_fs_inspect`).
- **Clean non-Git validation & inspection**:
  - When `!isGitReady` (`gitState !== 'ready'`), `buildRoleAllowlist` / child isolation excludes `mission_git_inspect` from Workers and Validators so models never spam failing Git calls.
  - If `mission_git_inspect` is invoked on a non-ready directory (`no_git`, `unborn_head`, `no_git_binary`), `controller.js` returns a clean structured non-error JSON `{ ok: false, gitAvailable: false, gitState, hint }` instead of throwing raw `fatal: not a git repository`.
  - When `!integration && !isGitReady`, `buildValidatorPrompt` (`plan-review.js`) and `buildKindPrompt` (`validation.js`) omit all mentions of `git diff`/`git log`, `mission_git_inspect`, `integration worktree`, and `git status --porcelain`, replacing them with direct workspace file inspection guidance.
- **1-Click Confirmed Git Baseline Bootstrap (`bootstrapGitBaseline` + `proposePlan`)**:
  - When `proposePlan` receives any `mode: "worktree"` task on a `no_git` or `unborn_head` workspace (with `git` installed), Mission pauses before rejecting and prompts the user via `userQuestions.ask()` (question id `mission-git-bootstrap`) with two explicit choices:
    1. Initialize a clean Git baseline (`git init` if `no_git` + `git -c user.name="DSH Mission" -c user.email="mission@local" commit --allow-empty -m "chore: initial baseline before mission"`) and continue directly to the Plan Review Card.
    2. Cancel without initializing Git (instructing Lead/user to switch to `mode: "readonly"` or initialize Git manually).
  - **Safety rule**: `bootstrapGitBaseline` **NEVER** executes `git add -A` or stages any existing workspace files — untracked files, secrets, and local artifacts remain completely untouched.
  - When `gitState === 'no_git_binary'`, `proposePlan` fails immediately with an OS-specific Git installation hint (`winget install --id Git.Git -e --source winget` on Windows).

### Decision 4: Per-Project Workspace Model Config & Right Sidebar `Models` Tab (`workspace-config.js`, `index.js`, `controller.js`, `client-src/*`)

- **2-Tier Inheritance (`Workspace Profile → Global Default`)**:
  - `workspace-config.js` stores sparse per-project override maps in `$DSH_HOME/storages/mission-pilot/workspace-profiles.json` (`{ version: 1, profiles: { [canonicalKey]: { workspaceRoot, updatedAt, overrides } } }`), keyed by `normalizePathCrossPlatform(canonicalRoot)` and written via `atomicWriteSyncSafe`.
  - Project-overridable keys (validated through `models.js` `inspectConfig`/`normalizeConfig`): `lead`, `worker`, `workerPool`, `workerPoolMode`, `validator`, `validatorMode`, `scrutinyValidator`, `userTestingValidator`, `maxWorkers`, `maxValidationRounds`, `validationBudgetScope`, `enforceSessionModelPolicy`, `toolIsolation`, `leadAutoApproveSensitive`, `capabilityCurator`, `repoMirrorMode`, `repoMirrorMaxKeep`, and `fsInspectFallback`.
  - `controller.js` `safeConfigSnapshot(agentOrCwd)` computes `mergeWorkspaceConfig(globalConfig, workspaceOverrides)` so per-project overrides take effect immediately across `plan-review.js`, `worker-runner.js`, `validation.js`, `commands.js`, and `capabilities.js` without mutating Global Plugin Settings or affecting other open workspaces.
  - `$DSH_HOME` remains the sole Source of Truth (Rule R5): workspace profiles are NEVER written into `<repo>`.
- **Host HTTP Route (`POST /api/mission-pilot/workspace-config` in `index.js`)**:
  - 4th HTTP route; `POST` buffered JSON, `cache-control: no-store`, gated by `knownSessions()`.
  - Supports `action: 'get' | 'set' | 'reset' | 'doctor'`.
  - Derives the canonical workspace root **strictly from `sessionId`** on the Host (never accepts arbitrary filesystem paths from the browser).
  - Returns `{ ok, sessionId, workspaceRoot, workspaceName, hasWorkspaceProfile, updatedAt, globalConfig, workspaceOverrides, effectiveConfig, environment }`.
- **Right Sidebar `[ Board | Plan | Models ]` Tab (`MissionBoardTab` + `MissionModelsPanel`)**:
  - Available both during active/approved Missions (`[ Board | Plan v{N} | Models ]`) and during `planning` / pre-mission empty state (`[ Board | Models ]`), inside the same bounded `boardShell` + `boardScroll` scrollport (Rule R8).
  - Scope switcher defaults to **`This Project (<workspaceName>)`** (showing *"Custom project config"* vs *"Inheriting global defaults"*, effective route strip, minimal-diff `buildWorkspaceOverrides` save, active-mission wave notice, and **Reset to Global Defaults**), and includes a **`Global Default`** toggle hosting the existing `MissionForm` directly in the sidebar. `MissionModelsPanel` (`client-src/58-models-and-doctor.js`) reuses the shared `MissionConfigFields` (`client-src/30-config-form.js`) with zero duplicated form logic, paired with `EnvironmentDoctorCard` and dismissible `EnvironmentAlertBanner`.
  - Plugin Settings (`Plugins → Mission pilot → Configure`) continues to own **Global Defaults** with a subtle pointer to the Right Sidebar `Models` tab for per-project overrides. `MissionDock` (`40-mission-dock.js`) and `MissionHeaderAction` (`70-header-and-session.js`) add compact `Models` (`⚙`) quick-jump shortcuts.

## Alternatives Considered

- **Auto-run `git init && git add -A && git commit` silently on non-Git workspaces** — rejected: mutating a directory without consent violates user trust, and `git add -A` risks committing `.env` secrets, large binaries, or unrelated local data. An explicit `userQuestions.ask()` confirmation plus `--allow-empty` baseline commit keeps existing files untouched while unblocking linked worktrees cleanly.
- **Always expose `mission_fs_inspect` to every agent** — rejected: adds redundant tool schema tokens on every turn for healthy hosts whose native `read`/`glob`/`grep` tools already work. Conditional `when` admission controlled by `fsInspectFallback: 'auto'` delivers zero token overhead on healthy hosts and automatic resilience on degraded hosts.
- **Store per-project model overrides inside `<repo>/.mission/config.json`** — rejected: violates Rule R5 (`$DSH_HOME` is the sole Source of Truth), pollutes repos even before a Mission starts, and risks leaking machine-specific provider/model names into version control or read-only checkouts.
- **Add a separate 4th top-level sidebar tab solely for Models** — rejected: crowds the DSH right-sidebar tab strip; integrating `Models` as a third segment inside `MissionBoardTab` (accessible even before `/mission`) keeps all Mission workflows unified under one tab and one scrollport.

## Invariants

1. **Deterministic cross-platform security**: Every path containment check (`guard.js`, `artifacts.js`, `integration.js`, `workspace-config.js`) uses `isPathInsideCrossPlatform` / `samePathCrossPlatform` / `normalizePathCrossPlatform` so Windows drive casing, mixed slashes, and `\\?\` prefixes cannot cause false denials or containment bypasses.
2. **PowerShell scanner fail-closed parity**: `inspectUserTestingShellCommand` catches `.exe`/`.cmd`/`.bat`/`.ps1`/`.com` variants, Windows/PowerShell mutating cmdlets, `Set-Location`/`sl`/`chdir`, and `$env:DSH_HOME` references while allowing benign Windows relative paths and `$null`/`NUL` redirections.
3. **Zero token overhead on healthy hosts**: When `fsInspectFallback === 'auto'` and `runEnvironmentDoctor` reports `needsFsFallback === false`, `mission_fs_inspect` is NOT admitted into agent tool schemas.
4. **Symlink, Windows 8.3 & spill containment on `mission_fs_inspect`**: `mission_fs_inspect` is constrained to allowed workspace roots via `guard.js` `READONLY_PATH_ARGS` (`path`) and `executeFsInspect` (`realpath.native` 8.3 resolution, zero shell, symlink refusal); `op: 'read' | 'grep'` additionally allows strictly Mission-tree-scoped regular DSH spill files (`dsh-spill-*/session-<12hex>/<file>`) while `list`/`glob` remain strictly workspace-only and raw `..`/relative traversal is always rejected.
5. **No silent repo mutation on Git bootstrap**: `bootstrapGitBaseline` runs ONLY after explicit user confirmation via `userQuestions.ask()` (`mission-git-bootstrap`) and NEVER executes `git add -A`.
6. **Zero raw Git failures in non-Git validation**: When `!isGitReady`, `mission_git_inspect` is excluded from Worker/Validator allowlists, Validator prompts contain no Git/integration instructions, and direct `mission_git_inspect` calls return clean non-error JSON.
7. **Server-derived workspace root & zero repo pollution**: `POST /api/mission-pilot/workspace-config` is gated by `knownSessions()`, derives `workspaceRoot` exclusively from the Host's session record for `sessionId` (never from client payload), validates overrides via `models.js`, and persists atomically under `$DSH_HOME/storages/mission-pilot/workspace-profiles.json`.
8. **Option-B seam preserved (Rule R11)**: `capabilities.js` and `curator.js` may import `platform.js`, and MUST NOT import `controller.js`, `plan-review.js`, `worktree.js`, `integration.js`, `repo-mirror.js`, or `projection.js`.
9. **Transient upstream resilience & `design_options` normalization (`0.4.4`)**: Workers, Validators, and Mission children recover from retryable upstream gateway/transport errors (e.g., Cloudflare HTTP `524 origin_response_timeout`, `502`/`503`/`504`/`429`, `ECONNRESET`/`ETIMEDOUT`) via bounded retries (`maxRetries: 2`, in-step `inStepMaxRetries: 2`, `15s` capped backoff respecting `retry_after` and remaining deadline, immediate abort on `/mission pause`/`forget`/`dispose`, preserving Worker Pool health and ADR-0001 validation budget within the same reserved attempt); `mission_propose_plan` safely normalizes `design_options` aliases and missing `title` into canonical `{ title, summary, pros, cons, chosen }` while failing closed on malformed/empty entries.

## Consequences

- **First-class Windows reliability**: Unprivileged Windows users can run full worktree Missions (`'junction'` `node_modules`, `-c core.longpaths=true`, `windowsHide`, atomic rename retry, `pwsh` User Testing validation) without Administrator privileges or Developer Mode.
- **Self-healing diagnostics & resilience**: `/mission doctor`, `npm run doctor`, and the WebUI Environment Doctor card surface exact remediation commands (`winget install ...`), while `mission_fs_inspect` automatically prevents agent blindness on degraded hosts at zero token cost on healthy hosts.
- **Zero-friction non-Git onboarding**: Read-only Missions and Validators run cleanly on plain folders without Git errors, and write-mode Missions offer a 1-click confirmed empty-baseline Git bootstrap without touching untracked files.
- **Instant per-project model customization**: Users can tailor Lead/Worker Pool/Validator routes and execution/isolation settings per workspace directly from the Right Sidebar `Models` tab before or during a Mission while keeping Global Plugin Settings clean for every other workspace.
