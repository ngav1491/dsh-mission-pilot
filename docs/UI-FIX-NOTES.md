# WebUI Display, Navigation & Config Form Fix Notes

Summary of choices implemented in `client.js` and `package.json` for DSH WebUI compatibility:

1. **Client load-order `inject` declarations (`package.json`, `client.js`)**
   - `package.json` (`dsh.client.inject`) now declares `@deepseek-ai/dsh-client-ui-sidebar-right`, `@deepseek-ai/dsh-client-ui-conversation`, `@deepseek-ai/dsh-client-ui-commands`, `@deepseek-ai/dsh-api-session-controller`, `@deepseek-ai/dsh-client-resources`, and `@deepseek-ai/dsh-client-ui-session` alongside `@deepseek-ai/dsh-client-ui-plugin-manager` and `@deepseek-ai/dsh-client-ui-settings`.
   - `client.js` returned `inject` declares `'sessions'`, `'sidebarRight'`, `'sidebarRightTabs'`, `'commandUi'`, `'locale'` alongside `'slots'`, `'configForms'`, `'remote'`, `'remote.session'`, while retaining `withOptionalService` and optional property guards so partial/test contexts still degrade gracefully.

2. **Right-sidebar board opening & guide entry (`client.js`)**
   - `sidebarRightTabs.register` includes a `guide` capsule (`id: 'board'`, `order: 28`) with localized `en`/`vi` title and description (`board.guide.title`, `board.guide.description`).
   - `openMissionBoard(ctx, sessionId)` checks `sidebarRight.mounted` (returning `false` when unmounted or mounted on a different session), prefers `commandTarget(null)` -> `openTabFromTarget('missionBoard', target)`, falls back to `openTab('missionBoard')` without the dead `{ params: { sessionId } }` option, and wraps calls in `try/catch` so callers cleanly fall back to `/mission board`.
   - Kept per-session `entry.inject(sessionId)` on `sidebar.right.pane.tab` and `sidebar.right.pane.tab.title` (RightbarRoot already mounts one surface per session).

3. **Slash command `/mission` input UX tradeoff (`client.js`)**
   - Removed the `commandUi.decorate({ name: 'mission', ui: { kind: 'popupSelect' } })` registration so picking `/mission` or pressing `Tab` inserts the `/mission ` command chip (using `input.hint` from `index.js`) and lets users type an objective or subcommand directly with attachments.
   - Tradeoff: the interactive popupSelect subcommand menu (including the popup confirmation prompt for `/mission clear`) is no longer shown on bare `/mission`; `buildCommandOptions` and `cmd.*` locale keys remain intact in `client.js` if a secondary menu is needed later.

4. **Plugin config form fixes (`client.js`)**
   - `plugins.row.config` forwards `props?.form` to `MissionForm`, which uses `props?.form ?? ctx.configForms.get(ENTRY)` and supports both `ConfigForm` (`subscribe`/`getSnapshot`) and DSH `PluginManagerPage`'s `ConfigPageForm` (`{ state, mutate }`).
   - Added an unsaved-changes sticky bar near the top (`stickyBar`, `data-mission-unsaved-bar`) with status, Save, and Reset controls.
   - On `mutate` returning `false` (conflict), `MissionForm` preserves the user's staged `draft`, updates only `baseDraft` and `draftRevision` from the latest Host snapshot, and renders a conflict notice with an actionable **Apply again** (`actions.applyAgain`) button.
   - Gated `" (no longer in catalog)"` / `" (no longer supported)"` labels on `catalog.status === 'ready'` in both `RoleSection` and `workerPool` tier selectors, while keeping raw stored option values selectable while loading/error.
   - Removed `'settings/document-updated'` from `useCatalog` reload events to avoid redundant catalog reloads on settings mutations.
   - Added derived effective inherited route text (`role.inherit.effective`, `role.inherit.session`) for empty inherit roles (`worker`, `validator`, `scrutinyValidator`, `userTestingValidator`).
