window.__ModuleLoader__.load({
  id: '@local/dsh-mission-pilot',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ENTRY = 'local-dsh-mission-pilot'
    const ROW_KEY = '@local/dsh-mission-pilot#local-dsh-mission-pilot'
    const NS = 'missionPilot'
    const BOARD_TAB_ID = '@local/dsh-mission-pilot/board'
    const BOARD_TAB_KIND = 'missionBoard'
    const ARTIFACT_TAB_ID = '@local/dsh-mission-pilot/artifact'
    const ARTIFACT_TAB_KIND = 'missionArtifact'
    const ARTIFACT_PROTOCOL = 'mission-pilot'
    const ARTIFACT_ROUTE = '/api/mission-pilot/artifact'
    const ARTIFACT_KINDS = ['plan', 'contract', 'tasks', 'knowledge', 'report']
    const STYLE_ATTR = 'data-mission-pilot-styles'

    const ROLES = ['lead', 'worker', 'validator']
    const DEFAULTS = Object.freeze({
      maxWorkers: 2,
      workerTimeoutMs: 1_200_000,
      validatorTimeoutMs: 600_000,
      reviewTimeoutMs: 1_800_000,
      disposeGraceMs: 15_000,
      autoEnableTeams: true,
      stateTtlDays: 14,
      validatorMode: 'dual',
      maxValidationRounds: 3,
      validationBudgetScope: 'milestone',
      enforceSessionModelPolicy: false,
    })

    const MIN_TIMEOUT_MS = 60_000
    const MAX_TIMEOUT_MS = 7_200_000
    const MIN_REVIEW_TIMEOUT_MS = 60_000
    const MAX_REVIEW_TIMEOUT_MS = 86_400_000
    const MIN_DISPOSE_GRACE_MS = 5_000
    const MAX_DISPOSE_GRACE_MS = 120_000
    const MAX_STATE_TTL_DAYS = 365
    const MIN_VALIDATION_ROUNDS = 1
    const MAX_VALIDATION_ROUNDS = 12
    const BUDGET_SCOPES = Object.freeze(['milestone', 'mission'])
    const MAX_POOL_TIERS = 16
    const MAX_POOL_WEIGHT = 32
    const POOL_MODES = Object.freeze(['weighted', 'priority'])

    const DICT_EN = Object.freeze({
      'summary': 'Configure Mission Pilot models and runtime settings',
      'form.intro': 'Configure model routing for the three Mission roles in WebUI. If Lead differs from the active session model, Mission switches the session automatically on start. Leave Worker or Validator empty to inherit from Lead.',
      'form.loading': 'Loading Mission configuration…',
      'form.unavailable': 'Mission configuration is not available from the Host. Verify the Mission Pilot plugin is enabled in this profile.',
      'form.empty': 'No configuration available to display.',
      'form.footer': 'After saving, run /mission to view status, or /mission <objective> in WebUI chat to start.',
      'catalog.loading': 'Loading model catalog from DSH…',
      'catalog.error': 'Unable to load the model catalog.',
      'catalog.errorWithCache': 'Unable to refresh the model catalog; showing last loaded providers.',
      'catalog.partial': 'Loaded catalog; {count} provider(s) failed.',
      'catalog.ready': 'Model catalog ready: {count} provider(s).',
      'catalog.reload': 'Reload',
      'role.lead.title': 'Lead',
      'role.lead.hint': 'Leave empty to keep the current session model. When selected, /mission <objective> automatically switches the session to this model.',
      'role.worker.title': 'Worker',
      'role.worker.hint': 'Model used for parallel Workers. Leave empty to inherit the Lead model.',
      'role.validator.title': 'Validator',
      'role.validator.hint': 'Model used for the independent Validator gate. Leave empty to inherit the Lead model.',
      'role.scrutinyValidator.title': 'Scrutiny Validator (optional override)',
      'role.scrutinyValidator.hint': 'Read-only code/diff audit model. Leave empty to inherit the primary Validator route.',
      'role.userTestingValidator.title': 'User Testing Validator (optional override)',
      'role.userTestingValidator.hint': 'Black-box behavioral verification model. Leave empty to inherit the primary Validator route.',
      'role.inherit.session': 'active session model',
      'role.inherit.effective': 'Effective inherited route: {route}',
      'validatorMode.title': 'Validator mode',
      'validatorMode.label': 'validatorMode',
      'validatorMode.hint': 'Dual runs Scrutiny (read-only audit) then User Testing (isolated black-box), and a milestone passes only when both pass. Single keeps one Validator.',
      'validatorMode.dual': 'Dual — Scrutiny + User Testing',
      'validatorMode.single': 'Single validator',
      'validatorMode.overrides': 'These optional routes only apply when Validator mode is Dual; empty inherits the primary Validator route.',
      'field.provider.label': 'Provider',
      'field.provider.hint': 'Populated live from active DSH LLM adapters.',
      'field.provider.inheritSession': '— Inherit active session model —',
      'field.provider.inheritLead': '— Inherit Lead model —',
      'field.provider.inheritValidator': '— Inherit primary Validator route —',
      'field.provider.missing': '{id} (no longer in catalog)',
      'field.model.label': 'Model',
      'field.model.hint': 'Model owned by the selected provider.',
      'field.model.placeholder': '— Select model —',
      'field.model.missing': '{id} (no longer in catalog)',
      'field.reasoning.label': 'Reasoning',
      'field.reasoning.hintSupported': 'Reasoning effort levels supported by this model.',
      'field.reasoning.hintUnsupported': 'This model does not advertise reasoning efforts; use default.',
      'field.reasoning.hintReset': 'Stored effort "{effort}" is no longer supported; select default to clear it.',
      'field.reasoning.defaultNamed': 'Default ({name})',
      'field.reasoning.default': 'Model default',
      'field.reasoning.missing': '{id} (no longer supported)',
      'workers.title': 'Worker concurrency ceiling',
      'workers.label': 'maxWorkers',
      'workers.hint': 'Upper ceiling (1–8, default 2). Lead dynamically chooses 1..maxWorkers based on task complexity. Validator always runs independently.',
      'pool.title': 'Worker Pool (prioritized multi-model)',
      'pool.hint': 'Configure several Worker models in priority order. An empty pool keeps the single Worker/Lead route above. weight 0 pauses a tier.',
      'pool.mode.label': 'Allocation mode',
      'pool.mode.hint': 'Weighted splits Workers proportionally by weight. Priority fills tier #1 quota first, then #2, and so on.',
      'pool.mode.weighted': 'Weighted — proportional by weight',
      'pool.mode.priority': 'Priority — fill tier quota in order',
      'pool.empty': 'No extra Worker models yet. Add one to distribute Workers across several models; the single Worker route above is used while the pool is empty.',
      'pool.add': '+ Add worker model',
      'pool.overridesWorker': 'This Worker Pool overrides the single fallback Worker route above while it has at least one entry.',
      'pool.tier.caption': 'Priority #{priority} · weight {weight}',
      'pool.tier.providerHint': 'Provider for this Worker pool tier.',
      'pool.tier.reasoningHint': 'Reasoning effort supported by this tier model.',
      'pool.tier.weightLabel': 'Weight / quota',
      'pool.tier.weightHint': '0–{max}; 0 pauses this tier.',
      'pool.moveUp': 'Move priority #{priority} up',
      'pool.moveDown': 'Move priority #{priority} down',
      'pool.remove': 'Remove priority #{priority}',
      'pool.preview': 'Allocation preview for {count} workers: {allocation}',
      'pool.previewItem': '#{priority} {model} ×{count}',
      'pool.previewEmpty': 'no Worker available',
      'error.poolRouteIncomplete': 'Worker Pool priority #{priority}: select both provider and model, or remove the tier.',
      'error.poolWeight': 'Worker Pool priority #{priority}: weight must be an integer from 0 to {max}.',
      'error.poolTooMany': 'Worker Pool supports at most {max} tiers.',
      'error.unsupportedPoolEffort': 'Worker Pool priority #{priority}: reasoning effort "{effort}" is not supported by {provider}/{model}. Reset Reasoning to default before saving.',
      'advanced.toggle': 'Advanced',
      'advanced.hint': 'Runtime timeouts, shutdown grace period, Agent Teams automation, and persisted state retention.',
      'advanced.workerTimeoutMs.label': 'Worker timeout (ms)',
      'advanced.workerTimeoutMs.hint': 'Per-Worker timeout in milliseconds (60,000–7,200,000; default 1,200,000 = 20m; 0 disables).',
      'advanced.validatorTimeoutMs.label': 'Validator timeout (ms)',
      'advanced.validatorTimeoutMs.hint': 'Per-Validator timeout in milliseconds (60,000–7,200,000; default 600,000 = 10m; 0 disables).',
      'advanced.reviewTimeoutMs.label': 'Plan review timeout (ms)',
      'advanced.reviewTimeoutMs.hint': 'How long the plan approval card may wait for the user in milliseconds (60,000–86,400,000; default 1,800,000 = 30m; 0 waits forever).',
      'advanced.disposeGraceMs.label': 'Dispose grace (ms)',
      'advanced.disposeGraceMs.hint': 'Grace period in milliseconds for stopping child activations on unload/reload (5,000–120,000; default 15,000).',
      'advanced.autoEnableTeams.label': 'Auto-enable Agent Teams',
      'advanced.autoEnableTeams.hint': 'Automatically enable Agent Teams on the Lead session when starting or dispatching (default enabled).',
      'advanced.stateTtlDays.label': 'State retention (days)',
      'advanced.stateTtlDays.hint': 'Days to retain completed Mission state files before automatic cleanup (0–365; default 14; 0 disables).',
      'budget.title': 'Validation budget',
      'budget.maxRounds.label': 'Rounds per budget unit',
      'budget.maxRounds.hint': 'Maximum validation rounds for each budget unit (1–12, default 3). A dual round still counts as one attempt.',
      'budget.scope.label': 'Budget scope',
      'budget.scope.hint': 'Per milestone gives every milestone its own allowance (default). Mission keeps one shared allowance for the whole Mission.',
      'budget.scope.milestone': 'Per milestone (recommended)',
      'budget.scope.mission': 'Whole Mission',
      'budget.scope.summary': 'Each milestone gets {max} validation rounds of its own.',
      'budget.scope.summaryMission': 'The whole Mission shares {max} validation rounds.',
      'policy.title': 'Child model allowlist (session & profile)',
      'policy.loading': 'Reading active session and profile model allowlists…',
      'policy.unavailable': 'The Host did not expose session or profile model-selection state; route checks stay advisory.',
      'policy.sessionHeading': 'Current session allowlist',
      'policy.sessionNoActive': 'No active chat session selected — open a session to inspect its recorded allowlist.',
      'policy.sessionUnavailable': 'The Host did not expose a recorded allowlist for this session; route checks stay advisory.',
      'policy.sessionAllowed': 'Recorded child routes allowed in this session:',
      'policy.sessionParentOnly': 'No allowlist recorded for this session — only the parent session route is allowed.',
      'policy.sessionParentOnlyRoute': 'No allowlist recorded for this session — only the parent session route ({route}) is allowed.',
      'policy.profileHeading': 'Profile setting (applies to new sessions only)',
      'policy.profileUnavailable': 'Profile subagent model-selection setting is not exposed by the Host.',
      'policy.enabled': 'Profile subagent model selection is enabled for new sessions.',
      'policy.disabled': 'Profile subagent model selection is disabled, so new sessions only allow their own parent route.',
      'policy.allowed': 'Profile routes configured for new sessions:',
      'policy.none': 'No profile models configured — new sessions will only allow their Lead session route.',
      'policy.enforce.label': 'Enforce the session allowlist',
      'policy.enforce.hint': 'Off by default: DSH does not apply the allowlist to Host-selected Worker/Validator routes, so enforcing it here can silently disable valid Worker Pool tiers.',
      'policy.enforce.on': 'Routes outside the allowlist are rejected before dispatch.',
      'policy.enforce.off': 'Routes outside the allowlist are accepted with a warning.',
      'policy.grantHint': 'Adding routes to @deepseek-ai/dsh-tool-subagent/model-selection-settings (enabled + allowedModels) only affects sessions created afterwards; restart DSH and open a new session.',
      'error.maxValidationRounds': 'maxValidationRounds must be an integer from 1 to 12.',
      'error.enforceSessionModelPolicy': 'enforceSessionModelPolicy must be a boolean.',
      'warn.validatorCollision': 'Validator ({validator}) uses the same model as Worker ({model}); self-review bias is possible.',
      'actions.save': 'Save configuration',
      'actions.saveAnyway': 'Save without catalog check',
      'actions.saving': 'Saving…',
      'actions.applyAgain': 'Apply again',
      'actions.reset': 'Reset',
      'status.dirty': 'Unsaved changes',
      'status.externalChanged': 'Configuration changed externally; saving will check for conflicts',
      'status.synced': 'In sync',
      'notice.saved': 'Mission configuration saved. Any open Mission state is preserved across reloads.',
      'notice.conflict': 'Host rejected the update because configuration changed elsewhere. Your staged edits are preserved — apply again or reset.',
      'notice.catalogLoading': 'Wait for the model catalog to finish loading before saving.',
      'notice.catalogErrorConfirm': 'Model catalog failed to load, so reasoning effort could not be verified. Click Reload to retry, or click Save again to proceed anyway.',
      'error.routeIncomplete': 'Role {role}: select both provider and model, or leave the role empty.',
      'error.maxWorkers': 'maxWorkers must be an integer from 1 to 8.',
      'error.workerTimeoutMs': 'workerTimeoutMs must be 0 or an integer from 60,000 to 7,200,000.',
      'error.validatorTimeoutMs': 'validatorTimeoutMs must be 0 or an integer from 60,000 to 7,200,000.',
      'error.reviewTimeoutMs': 'reviewTimeoutMs must be 0 or an integer from 60,000 to 86,400,000.',
      'error.disposeGraceMs': 'disposeGraceMs must be an integer from 5,000 to 120,000.',
      'error.autoEnableTeams': 'autoEnableTeams must be a boolean.',
      'error.stateTtlDays': 'stateTtlDays must be an integer from 0 to 365.',
      'error.unsupportedEffort': 'Role {role}: reasoning effort "{effort}" is not supported by {provider}/{model}. Reset Reasoning to default before saving.',
      'phase.planning': 'Planning',
      'phase.executing': 'Executing',
      'phase.validating': 'Validating',
      'phase.completed': 'Completed',
      'phase.paused': 'Paused',
      'phase.stopping': 'Stopping',
      'dock.aria': 'Active Mission status',
      'dock.tasks': '{done}/{total} tasks',
      'dock.workers': '{running}/{max} workers',
      'dock.validators': '{running} validator',
      'dock.validation': 'Val {used}/{max}',
      'dock.budgetScopeMilestone': 'per milestone',
      'dock.budgetScopeMission': 'whole mission',
      'dock.budgetTargetFinal': 'final',
      'dock.validationAttempts': '{attempts} tries ({failed} err)',
      'dock.validationTooltip': '{used}/{max} completed validation rounds; {attempts} total attempt(s) ({failed} errored without completing a round).',
      'dock.validationMilestoneTooltip': 'Active budget: {activeUsed}/{activeMax} ({target}); Mission totals: {used} completed round(s), {attempts} attempt(s) ({failed} errored).',
      'dock.pause': 'Pause',
      'dock.resume': 'Resume',
      'dock.rescue': 'Rescue',
      'dock.rescueConfirm': 'Confirm rescue',
      'dock.board': 'Board',
      'dock.dismiss': 'Dismiss completed Mission summary',
      'dock.expand': 'Show mission details',
      'dock.collapse': 'Hide mission details',
      'dock.objective': 'Objective',
      'dock.validationSummary': 'Last validation',
      'board.title': 'Mission Board',
      'board.tabTitle': 'Mission · {done}/{total}',
      'board.guide.title': 'Mission Board',
      'board.guide.description': 'Inspect active Mission tasks, workers, milestones, and validation results.',
      'board.empty': 'No Mission is active in this session. Run /mission <objective> to start.',
      'board.startGuide': 'Start: run /mission <objective> in chat to propose a plan, or inspect model routes, worktrees, and past runs below.',
      'board.quickModels': 'Models',
      'board.quickWorktrees': 'Worktrees',
      'board.quickHistory': 'History',
      'board.objective': 'Objective',
      'board.metrics': 'Progress',
      'board.tasksHeading': 'Tasks ({count})',
      'board.noTasks': 'Plan not yet approved — no tasks created.',
      'board.filterAll': 'All',
      'board.filterRunning': 'Running',
      'board.filterProblems': 'Problems',
      'board.noFilteredTasks': 'No tasks match this filter.',
      'board.taskWaiting': 'waiting: {ids}',
      'board.taskOriginFix': 'origin: fix',
      'board.taskOriginFixFor': 'origin: fix ({assertions})',
      'board.taskReport': 'Report',
      'board.validationHeading': 'Last Validator verdict',
      'board.noValidation': 'No validation run yet.',
      'board.validationBlockers': 'Blockers',
      'board.validationNotes': 'Notes',
      'board.openVerdictReport': 'Open verdict report',
      'board.milestonesHeading': 'Milestones ({count})',
      'board.noMilestones': 'No milestones recorded yet.',
      'board.milestoneTasks': '{done}/{total} tasks',
      'board.milestoneBudget': 'Budget {attempts}/{max}',
      'board.milestoneBudgetExhausted': 'budget exhausted',
      'board.assertionsHeading': 'Validation contract ({count})',
      'board.artifactsHeading': 'Artifacts',
      'board.artifactPlan': 'Plan',
      'board.artifactContract': 'Validation contract',
      'board.artifactTasks': 'Tasks JSON',
      'board.artifactKnowledge': 'Knowledge notes',
      'board.integrationHeading': 'Integration',
      'board.integrationBranch': 'Branch',
      'board.integrationCommits': 'Base → Head: {base} → {head}',
      'board.integrationConflicts': 'Conflicts: {count}',
      'board.integrationConflictsList': 'Conflicts: {count} ({ids})',
      'board.integrationOutOfScope': 'Out of scope: {count}',
      'board.integrationOutOfScopeList': 'Out of scope: {count} ({ids})',
      'board.integrationLeadUnchanged': 'Lead checkout and working tree remain unchanged.',
      'artifact.tabTitle': 'Mission artifact',
      'artifact.tabTitleKind': 'Mission artifact · {kind}',
      'artifact.tabTitleReport': 'Mission artifact · {kind} · {name}',
      'artifact.refresh': 'Refresh',
      'artifact.refreshUnavailable': 'Live reload is unavailable in this pane; reopen the artifact to refresh.',
      'artifact.updatedAt': 'Updated {time}',
      'artifact.loading': 'Loading artifact…',
      'artifact.failed': 'Unable to load artifact: {message}',
      'artifact.unavailable': 'Artifact is unavailable for this session.',
      'artifact.empty': 'Artifact is empty.',
      'artifact.errorInvalid': 'Invalid mission artifact address',
      'board.noAssertions': 'No contract assertions declared (Validator confirms task criteria).',
      'board.assertionRequired': 'required',
      'board.assertionEvidence': 'Evidence',
      'board.validationHistoryHeading': 'Validation history ({count})',
      'board.noValidationHistory': 'No validation rounds recorded yet.',
      'board.validationMeta': 'round {round} · attempt {attempt}',
      'board.integrated': 'integrated',
      'board.conflictFiles': 'conflict ({count} files)',
      'board.outOfScopeFiles': 'out_of_scope ({count} files)',
      'board.commit': 'commit {sha}',
      'board.duration': '{duration}',
      'board.milestoneTitle': '{id} — {title}',
      'board.milestonePending': 'pending',
      'board.milestoneActive': 'active',
      'board.milestoneValidated': 'validated',
      'board.milestoneFailed': 'failed',
      'board.validator.scrutiny': 'Scrutiny',
      'board.validator.userTesting': 'User Testing',
      'board.validator.skipped': 'skipped',
      'board.validator.pending': 'not run',
      'board.keptWorktrees': '{count} kept worktree(s) with unmerged changes',
      'board.stoppingWarning': 'Stopping unconfirmed child activation(s) — use Rescue if stuck.',
      'board.headerLabel': 'Mission {done}/{total}',
      'board.headerAria': 'Open Mission Board ({phase})',
      'board.status': 'Status',
      'badge.active': 'Mission active ({phase})',
      'badge.paused': 'Mission paused ({phase})',
      'cmd.searchPlaceholder': 'Filter Mission actions…',
      'cmd.empty': 'No Mission actions available.',
      'cmd.noResults': 'No matching Mission actions.',
      'cmd.group.inspect': 'Inspect',
      'cmd.group.control': 'Control',
      'cmd.group.danger': 'Reset',
      'cmd.status.label': 'Mission status',
      'cmd.status.detail': 'Show live phase, tasks, workers, and validation rounds (/mission status)',
      'cmd.models.label': 'Mission models',
      'cmd.models.detail': 'Inspect Lead / Worker / Validator routes and preflight status (/mission models)',
      'cmd.board.label': 'Mission board',
      'cmd.board.detail': 'Open the Mission Board sidebar or show Agent Teams tasks (/mission board)',
      'cmd.history.label': 'Mission history',
      'cmd.history.detail': 'List recent missions from the durable history index and resume one by id (/mission history)',
      'cmd.worktrees.label': 'Mission worktrees',
      'cmd.worktrees.detail': 'Inspect managed Git worktrees and unmerged changes (/mission worktrees)',
      'cmd.pause.label': 'Pause Mission',
      'cmd.pause.detail': 'Pause dispatching new Workers or Validators (/mission pause)',
      'cmd.resume.label': 'Resume Mission',
      'cmd.resume.detail': 'Resume dispatching on a paused Mission (/mission resume)',
      'cmd.rescue.label': 'Rescue Mission',
      'cmd.rescue.detail': 'Recover from stuck or unconfirmed stopping state (/mission rescue)',
      'cmd.clear.label': 'Clear Mission',
      'cmd.clear.detail': 'Clear current Mission state and remove clean temporary worktrees (/mission clear)',
      'cmd.clear.confirmTitle': 'Clear current Mission?',
      'cmd.clear.confirmDesc': 'This deletes the persisted Mission state for this session and cleans up clean temporary worktrees (worktrees with unmerged changes are preserved).',
      'cmd.clear.ack': 'I understand this clears the current Mission state',
      'cmd.clear.cancel': 'Cancel',
      'cmd.clear.confirm': 'Clear Mission',
    })

    const DICT_VI = Object.freeze({
      'summary': 'Cấu hình model và tham số vận hành cho Mission Pilot',
      'form.intro': 'Cấu hình model cho 3 vai trò của Mission trên WebUI. Nếu chọn Lead khác phiên hiện tại, Mission sẽ tự chuyển phiên sang model đó khi bắt đầu. Để trống Worker hoặc Validator sẽ kế thừa từ Lead.',
      'form.loading': 'Đang đọc cấu hình Mission…',
      'form.unavailable': 'Cấu hình Mission chưa được Host cung cấp. Kiểm tra plugin Mission Pilot đang bật trong hồ sơ này.',
      'form.empty': 'Chưa có cấu hình để hiển thị.',
      'form.footer': 'Sau khi lưu, gõ /mission để xem trạng thái, hoặc /mission <mục tiêu> trên khung chat WebUI để bắt đầu.',
      'catalog.loading': 'Đang tải danh sách model từ DSH…',
      'catalog.error': 'Không tải được danh sách model.',
      'catalog.errorWithCache': 'Không làm mới được danh sách model; đang hiển thị danh sách đã tải trước đó.',
      'catalog.partial': 'Đã tải danh sách; {count} provider lỗi.',
      'catalog.ready': 'Danh sách model đang có: {count} provider.',
      'catalog.reload': 'Tải lại',
      'role.lead.title': 'Lead',
      'role.lead.hint': 'Để trống để giữ nguyên model hiện tại của phiên chat. Nếu chọn, khi gõ /mission <mục tiêu> hệ thống sẽ tự chuyển phiên sang model này.',
      'role.worker.title': 'Worker',
      'role.worker.hint': 'Model dùng cho dàn worker chạy song song. Để trống sẽ kế thừa model của Lead.',
      'role.validator.title': 'Validator',
      'role.validator.hint': 'Model dùng cho validator kiểm định độc lập. Để trống sẽ kế thừa model của Lead.',
      'role.scrutinyValidator.title': 'Scrutiny Validator (tuỳ chọn)',
      'role.scrutinyValidator.hint': 'Model rà soát mã/diff chỉ đọc. Để trống sẽ kế thừa route Validator chính.',
      'role.userTestingValidator.title': 'User Testing Validator (tuỳ chọn)',
      'role.userTestingValidator.hint': 'Model kiểm chứng hành vi black-box. Để trống sẽ kế thừa route Validator chính.',
      'role.inherit.session': 'model hiện tại của phiên',
      'role.inherit.effective': 'Route kế thừa hiệu lực: {route}',
      'validatorMode.title': 'Chế độ kiểm định',
      'validatorMode.label': 'validatorMode',
      'validatorMode.hint': 'Dual chạy Scrutiny (rá soát chỉ đọc) rồi User Testing (black-box trong integration worktree); milestone chỉ đạt khi cả hai pass. Single chỉ dùng một Validator.',
      'validatorMode.dual': 'Dual — Scrutiny + User Testing',
      'validatorMode.single': 'Một Validator',
      'validatorMode.overrides': 'Hai route tuỳ chọn chỉ áp dụng ở chế độ Dual; để trống sẽ kế thừa route Validator chính.',
      'field.provider.label': 'Provider',
      'field.provider.hint': 'Danh sách lấy trực tiếp từ các adapter đang hoạt động trong DSH.',
      'field.provider.inheritSession': '— Kế thừa model của phiên —',
      'field.provider.inheritLead': '— Kế thừa model của Lead —',
      'field.provider.inheritValidator': '— Kế thừa route Validator chính —',
      'field.provider.missing': '{id} (không còn trong danh sách)',
      'field.model.label': 'Model',
      'field.model.hint': 'Model thuộc provider đã chọn.',
      'field.model.placeholder': '— Chọn model —',
      'field.model.missing': '{id} (không còn trong danh sách)',
      'field.reasoning.label': 'Reasoning',
      'field.reasoning.hintSupported': 'Mức suy luận model này hỗ trợ.',
      'field.reasoning.hintUnsupported': 'Model này không khai báo mức suy luận; để mặc định.',
      'field.reasoning.hintReset': 'Mức "{effort}" đã lưu không còn được hỗ trợ; hãy chọn mặc định để xóa.',
      'field.reasoning.defaultNamed': 'Mặc định ({name})',
      'field.reasoning.default': 'Mặc định của model',
      'field.reasoning.missing': '{id} (không còn hỗ trợ)',
      'workers.title': 'Trần số worker đồng thời',
      'workers.label': 'maxWorkers',
      'workers.hint': 'Giới hạn trần (1–8, mặc định 2). Lead tự động chọn từ 1 đến maxWorkers tùy độ phức tạp của tác vụ. Validator luôn chạy độc lập.',
      'pool.title': 'Worker Pool (đa model theo ưu tiên)',
      'pool.hint': 'Cấu hình nhiều model Worker theo thứ tự ưu tiên. Pool rỗng sẽ dùng đúng một route Worker/Lead ở trên. weight 0 tạm dừng bậc đó.',
      'pool.mode.label': 'Cách chia worker',
      'pool.mode.hint': 'Weighted chia theo tỉ lệ weight. Priority lấp đầy quota bậc #1 trước, rồi #2, và tiếp tục.',
      'pool.mode.weighted': 'Weighted — chia theo tỉ lệ weight',
      'pool.mode.priority': 'Priority — lấp đầy quota theo thứ tự',
      'pool.empty': 'Chưa có model Worker bổ sung. Thêm một bậc để chia Worker sang nhiều model; khi pool rỗng hệ thống dùng route Worker đơn ở trên.',
      'pool.add': '+ Thêm model Worker',
      'pool.overridesWorker': 'Worker Pool này đang ghi đè route Worker dự phòng ở trên khi có ít nhất một bậc.',
      'pool.tier.caption': 'Ưu tiên #{priority} · weight {weight}',
      'pool.tier.providerHint': 'Provider cho bậc Worker Pool này.',
      'pool.tier.reasoningHint': 'Mức suy luận model của bậc này hỗ trợ.',
      'pool.tier.weightLabel': 'Weight / quota',
      'pool.tier.weightHint': '0–{max}; 0 tạm dừng bậc này.',
      'pool.moveUp': 'Đưa ưu tiên #{priority} lên',
      'pool.moveDown': 'Đưa ưu tiên #{priority} xuống',
      'pool.remove': 'Xoá ưu tiên #{priority}',
      'pool.preview': 'Phân bổ dự kiến cho {count} worker: {allocation}',
      'pool.previewItem': '#{priority} {model} ×{count}',
      'pool.previewEmpty': 'không có Worker khả dụng',
      'error.poolRouteIncomplete': 'Worker Pool ưu tiên #{priority}: hãy chọn cả provider và model, hoặc xoá bậc này.',
      'error.poolWeight': 'Worker Pool ưu tiên #{priority}: weight phải là số nguyên từ 0 đến {max}.',
      'error.poolTooMany': 'Worker Pool tối đa {max} bậc.',
      'error.unsupportedPoolEffort': 'Worker Pool ưu tiên #{priority}: mức suy luận "{effort}" không được model {provider}/{model} hỗ trợ. Hãy đặt lại Reasoning về mặc định trước khi lưu.',
      'advanced.toggle': 'Nâng cao',
      'advanced.hint': 'Thời gian chờ tối đa, thời gian dừng êm, tự động bật Agent Teams và thời hạn lưu trạng thái.',
      'advanced.workerTimeoutMs.label': 'Timeout Worker (ms)',
      'advanced.workerTimeoutMs.hint': 'Thời gian chờ tối đa mỗi lượt Worker (60.000–7.200.000 ms; mặc định 1.200.000 = 20 phút; 0 để tắt).',
      'advanced.validatorTimeoutMs.label': 'Timeout Validator (ms)',
      'advanced.validatorTimeoutMs.hint': 'Thời gian chờ tối đa mỗi lượt Validator (60.000–7.200.000 ms; mặc định 600.000 = 10 phút; 0 để tắt).',
      'advanced.reviewTimeoutMs.label': 'Timeout duyệt kế hoạch (ms)',
      'advanced.reviewTimeoutMs.hint': 'Thời gian Thẻ Duyệt Kế Hoạch chờ người dùng (60.000–86.400.000 ms; mặc định 1.800.000 = 30 phút; 0 để chờ không giới hạn).',
      'advanced.disposeGraceMs.label': 'Thời gian dừng êm (ms)',
      'advanced.disposeGraceMs.hint': 'Thời gian chờ tối đa để dừng các subagent khi đóng/reload plugin (5.000–120.000 ms; mặc định 15.000).',
      'advanced.autoEnableTeams.label': 'Tự bật Agent Teams',
      'advanced.autoEnableTeams.hint': 'Tự động bật Agent Teams trên phiên Lead khi khởi chạy hoặc cấp việc (mặc định bật).',
      'advanced.stateTtlDays.label': 'Lưu trạng thái (ngày)',
      'advanced.stateTtlDays.hint': 'Số ngày giữ tệp trạng thái Mission đã hoàn thành trước khi tự dọn (0–365; mặc định 14; 0 để tắt).',
      'budget.title': 'Ngân sách kiểm định',
      'budget.maxRounds.label': 'Số vòng mỗi đơn vị ngân sách',
      'budget.maxRounds.hint': 'Số vòng kiểm định tối đa cho mỗi đơn vị ngân sách (1–12, mặc định 3). Một vòng dual vẫn chỉ tính một lượt.',
      'budget.scope.label': 'Phạm vi ngân sách',
      'budget.scope.hint': 'Theo từng milestone: mỗi milestone có ngân sách riêng (mặc định). Toàn Mission: dùng chung một ngân sách cho cả Mission.',
      'budget.scope.milestone': 'Theo từng milestone (khuyến nghị)',
      'budget.scope.mission': 'Toàn Mission',
      'budget.scope.summary': 'Mỗi milestone có {max} vòng kiểm định riêng.',
      'budget.scope.summaryMission': 'Cả Mission dùng chung {max} vòng kiểm định.',
      'policy.title': 'Allowlist model cho subagent (phiên & hồ sơ)',
      'policy.loading': 'Đang đọc allowlist model của phiên hiện tại và hồ sơ…',
      'policy.unavailable': 'Host không công bố allowlist của phiên hay cấu hình chọn model của hồ sơ; việc kiểm tra route chỉ mang tính cảnh báo.',
      'policy.sessionHeading': 'Allowlist ghi nhận trên phiên hiện tại',
      'policy.sessionNoActive': 'Chưa có phiên chat đang mở — hãy mở một phiên để xem allowlist đã ghi nhận của phiên đó.',
      'policy.sessionUnavailable': 'Host không công bố allowlist đã ghi nhận cho phiên này; việc kiểm tra route chỉ mang tính cảnh báo.',
      'policy.sessionAllowed': 'Các route subagent đã ghi nhận cho phiên này:',
      'policy.sessionParentOnly': 'Phiên này chưa ghi nhận allowlist — chỉ được phép dùng route của phiên cha.',
      'policy.sessionParentOnlyRoute': 'Phiên này chưa ghi nhận allowlist — chỉ được phép dùng route của phiên cha ({route}).',
      'policy.profileHeading': 'Cấu hình hồ sơ (chỉ áp dụng cho phiên mở mới)',
      'policy.profileUnavailable': 'Host không công bố cấu hình chọn model subagent của hồ sơ.',
      'policy.enabled': 'Hồ sơ đang bật chọn model subagent cho các phiên mở mới.',
      'policy.disabled': 'Hồ sơ đang tắt chọn model subagent, nên các phiên mở mới chỉ dùng được route của phiên cha.',
      'policy.allowed': 'Các route cấu hình trong hồ sơ cho phiên mới:',
      'policy.none': 'Chưa cấu hình model nào trong hồ sơ — phiên mới sẽ chỉ dùng được route của phiên Lead.',
      'policy.enforce.label': 'Bắt buộc theo allowlist của phiên',
      'policy.enforce.hint': 'Mặc định tắt: DSH không áp allowlist cho route Worker/Validator do Host chỉ định, nên bật có thể vô hiệu hoá các bậc Worker Pool hợp lệ.',
      'policy.enforce.on': 'Route ngoài allowlist bị từ chối trước khi cấp việc.',
      'policy.enforce.off': 'Route ngoài allowlist vẫn được dùng kèm cảnh báo.',
      'policy.grantHint': 'Việc thêm route vào @deepseek-ai/dsh-tool-subagent/model-selection-settings (enabled + allowedModels) chỉ áp dụng cho các phiên tạo sau đó; hãy khởi động lại DSH và mở phiên mới.',
      'error.maxValidationRounds': 'maxValidationRounds phải là số nguyên từ 1 đến 12.',
      'error.enforceSessionModelPolicy': 'enforceSessionModelPolicy phải là kiểu boolean.',
      'warn.validatorCollision': 'Validator ({validator}) đang dùng cùng model với Worker ({model}); có thể thiên lệch tự đánh giá.',
      'actions.save': 'Lưu cấu hình',
      'actions.saveAnyway': 'Lưu bỏ qua kiểm tra catalog',
      'actions.saving': 'Đang lưu…',
      'actions.applyAgain': 'Áp dụng lại',
      'actions.reset': 'Hoàn tác',
      'status.dirty': 'Có thay đổi chưa lưu',
      'status.externalChanged': 'Cấu hình đã thay đổi ở nơi khác; khi lưu sẽ kiểm tra xung đột',
      'status.synced': 'Đã đồng bộ',
      'notice.saved': 'Đã lưu cấu hình Mission. Trạng thái Mission đang mở vẫn được giữ nguyên qua reload.',
      'notice.conflict': 'Host từ chối vì cấu hình đã thay đổi ở nơi khác. Các chỉnh sửa chưa lưu vẫn được giữ nguyên — hãy áp dụng lại hoặc hoàn tác.',
      'notice.catalogLoading': 'Vui lòng chờ tải xong danh sách model trước khi lưu.',
      'notice.catalogErrorConfirm': 'Không tải được danh sách model nên chưa kiểm tra được mức suy luận. Bấm Tải lại để thử lại, hoặc bấm Lưu lần nữa để lưu không kiểm tra.',
      'error.routeIncomplete': 'Vai trò {role}: hãy chọn cả provider và model, hoặc để trống toàn bộ.',
      'error.maxWorkers': 'maxWorkers phải là số nguyên từ 1 đến 8.',
      'error.workerTimeoutMs': 'workerTimeoutMs phải là 0 hoặc số nguyên từ 60.000 đến 7.200.000.',
      'error.validatorTimeoutMs': 'validatorTimeoutMs phải là 0 hoặc số nguyên từ 60.000 đến 7.200.000.',
      'error.reviewTimeoutMs': 'reviewTimeoutMs phải là 0 hoặc số nguyên từ 60.000 đến 86.400.000.',
      'error.disposeGraceMs': 'disposeGraceMs phải là số nguyên từ 5.000 đến 120.000.',
      'error.autoEnableTeams': 'autoEnableTeams phải là kiểu boolean.',
      'error.stateTtlDays': 'stateTtlDays phải là số nguyên từ 0 đến 365.',
      'error.unsupportedEffort': 'Vai trò {role}: mức suy luận "{effort}" không được model {provider}/{model} hỗ trợ. Hãy đặt lại Reasoning về mặc định trước khi lưu.',
      'phase.planning': 'Lập kế hoạch',
      'phase.executing': 'Đang thực thi',
      'phase.validating': 'Đang kiểm định',
      'phase.completed': 'Hoàn tất',
      'phase.paused': 'Tạm dừng',
      'phase.stopping': 'Đang dừng',
      'dock.aria': 'Trạng thái Mission đang mở',
      'dock.tasks': '{done}/{total} task',
      'dock.workers': '{running}/{max} worker',
      'dock.validators': '{running} validator',
      'dock.validation': 'KĐ {used}/{max}',
      'dock.budgetScopeMilestone': 'theo milestone',
      'dock.budgetScopeMission': 'toàn mission',
      'dock.budgetTargetFinal': 'cuối',
      'dock.validationAttempts': '{attempts} lượt ({failed} lỗi)',
      'dock.validationTooltip': '{used}/{max} vòng kiểm định hoàn tất; đã chạy {attempts} lượt ({failed} lượt lỗi chưa tính vòng).',
      'dock.validationMilestoneTooltip': 'Ngân sách hiện tại: {activeUsed}/{activeMax} ({target}); tổng toàn Mission: {used} vòng hoàn tất, {attempts} lượt ({failed} lỗi).',
      'dock.pause': 'Tạm dừng',
      'dock.resume': 'Tiếp tục',
      'dock.rescue': 'Cứu hộ',
      'dock.rescueConfirm': 'Xác nhận cứu hộ',
      'dock.board': 'Bảng',
      'dock.dismiss': 'Đóng tóm tắt Mission đã hoàn tất',
      'dock.expand': 'Hiện chi tiết Mission',
      'dock.collapse': 'Ẩn chi tiết Mission',
      'dock.objective': 'Mục tiêu',
      'dock.validationSummary': 'Kiểm định gần nhất',
      'board.title': 'Bảng Mission',
      'board.tabTitle': 'Mission · {done}/{total}',
      'board.guide.title': 'Bảng Mission',
      'board.guide.description': 'Theo dõi tiến độ task, worker, milestone và kết quả kiểm định của Mission đang mở.',
      'board.empty': 'Chưa có Mission đang mở trên phiên này. Gõ /mission <mục tiêu> để bắt đầu.',
      'board.startGuide': 'Bắt đầu: gõ /mission <mục tiêu> vào khung chat để lập kế hoạch, hoặc kiểm tra model, worktree và lịch sử bên dưới.',
      'board.quickModels': 'Model',
      'board.quickWorktrees': 'Worktree',
      'board.quickHistory': 'Lịch sử',
      'board.objective': 'Mục tiêu',
      'board.metrics': 'Tiến độ',
      'board.tasksHeading': 'Danh sách Task ({count})',
      'board.noTasks': 'Chưa duyệt kế hoạch — chưa tạo task nào.',
      'board.filterAll': 'Tất cả',
      'board.filterRunning': 'Đang chạy',
      'board.filterProblems': 'Có vấn đề',
      'board.noFilteredTasks': 'Không có task nào khớp bộ lọc này.',
      'board.taskWaiting': 'chờ: {ids}',
      'board.taskOriginFix': 'nguồn: fix',
      'board.taskOriginFixFor': 'nguồn: fix ({assertions})',
      'board.taskReport': 'Báo cáo',
      'board.validationHeading': 'Kết luận Validator gần nhất',
      'board.noValidation': 'Chưa chạy vòng kiểm định nào.',
      'board.validationBlockers': 'Điểm chặn',
      'board.validationNotes': 'Ghi chú',
      'board.openVerdictReport': 'Mở báo cáo kiểm định',
      'board.milestonesHeading': 'Milestones ({count})',
      'board.noMilestones': 'Chưa ghi nhận milestone nào.',
      'board.milestoneTasks': '{done}/{total} task',
      'board.milestoneBudget': 'Ngân sách {attempts}/{max}',
      'board.milestoneBudgetExhausted': 'hết ngân sách',
      'board.assertionsHeading': 'Validation contract ({count})',
      'board.artifactsHeading': 'Artifact',
      'board.artifactPlan': 'Kế hoạch',
      'board.artifactContract': 'Hợp đồng kiểm định',
      'board.artifactTasks': 'Tasks JSON',
      'board.artifactKnowledge': 'Ghi chú tri thức',
      'board.integrationHeading': 'Nhánh tích hợp',
      'board.integrationBranch': 'Nhánh',
      'board.integrationCommits': 'Base → Head: {base} → {head}',
      'board.integrationConflicts': 'Xung đột: {count}',
      'board.integrationConflictsList': 'Xung đột: {count} ({ids})',
      'board.integrationOutOfScope': 'Ngoài phạm vi: {count}',
      'board.integrationOutOfScopeList': 'Ngoài phạm vi: {count} ({ids})',
      'board.integrationLeadUnchanged': 'Nhánh và cây thư mục hiện tại của Lead vẫn giữ nguyên.',
      'artifact.tabTitle': 'Artifact Mission',
      'artifact.tabTitleKind': 'Artifact Mission · {kind}',
      'artifact.tabTitleReport': 'Artifact Mission · {kind} · {name}',
      'artifact.refresh': 'Làm mới',
      'artifact.refreshUnavailable': 'Khung này chưa hỗ trợ tải lại trực tiếp; hãy mở lại artifact để làm mới.',
      'artifact.updatedAt': 'Cập nhật lúc {time}',
      'artifact.loading': 'Đang tải artifact…',
      'artifact.failed': 'Không tải được artifact: {message}',
      'artifact.unavailable': 'Artifact không khả dụng cho phiên này.',
      'artifact.empty': 'Artifact đang trống.',
      'artifact.errorInvalid': 'Địa chỉ artifact không hợp lệ',
      'board.noAssertions': 'Mission không khai báo assertion; Validator xác nhận tiêu chí task.',
      'board.assertionRequired': 'bắt buộc',
      'board.assertionEvidence': 'Bằng chứng',
      'board.validationHistoryHeading': 'Lịch sử kiểm định ({count})',
      'board.noValidationHistory': 'Chưa có vòng kiểm định nào.',
      'board.validationMeta': 'vòng {round} · lượt {attempt}',
      'board.integrated': 'đã tích hợp',
      'board.conflictFiles': 'conflict ({count} tệp)',
      'board.outOfScopeFiles': 'out_of_scope ({count} tệp)',
      'board.commit': 'commit {sha}',
      'board.duration': '{duration}',
      'board.milestoneTitle': '{id} — {title}',
      'board.milestonePending': 'chờ',
      'board.milestoneActive': 'đang chạy',
      'board.milestoneValidated': 'đã xác nhận',
      'board.milestoneFailed': 'lỗi',
      'board.validator.scrutiny': 'Scrutiny',
      'board.validator.userTesting': 'User Testing',
      'board.validator.skipped': 'bỏ qua',
      'board.validator.pending': 'chưa chạy',
      'board.keptWorktrees': 'Đang giữ {count} worktree còn thay đổi chưa gộp',
      'board.stoppingWarning': 'Có subagent đang dừng chưa xác nhận — dùng Cứu hộ nếu bị treo.',
      'board.headerLabel': 'Mission {done}/{total}',
      'board.headerAria': 'Mở Bảng Mission ({phase})',
      'board.status': 'Trạng thái',
      'badge.active': 'Mission đang chạy ({phase})',
      'badge.paused': 'Mission đang tạm dừng ({phase})',
      'cmd.searchPlaceholder': 'Lọc thao tác Mission…',
      'cmd.empty': 'Không có thao tác Mission khả dụng.',
      'cmd.noResults': 'Không tìm thấy thao tác phù hợp.',
      'cmd.group.inspect': 'Kiểm tra',
      'cmd.group.control': 'Điều khiển',
      'cmd.group.danger': 'Đặt lại',
      'cmd.status.label': 'Trạng thái Mission',
      'cmd.status.detail': 'Xem giai đoạn, tiến độ task, worker và số vòng kiểm định (/mission status)',
      'cmd.models.label': 'Cấu hình model Mission',
      'cmd.models.detail': 'Kiểm tra route Lead / Worker / Validator và preflight (/mission models)',
      'cmd.board.label': 'Bảng Mission',
      'cmd.board.detail': 'Mở bảng Mission ở thanh bên hoặc xem Shared Tasks (/mission board)',
      'cmd.history.label': 'Lịch sử Mission',
      'cmd.history.detail': 'Liệt kê các Mission gần đây từ chỉ mục lịch sử và mở lại theo missionId (/mission history)',
      'cmd.worktrees.label': 'Worktree Mission',
      'cmd.worktrees.detail': 'Kiểm tra các Git worktree tạm và thay đổi chưa gộp (/mission worktrees)',
      'cmd.pause.label': 'Tạm dừng Mission',
      'cmd.pause.detail': 'Tạm dừng cấp phát Worker hoặc Validator mới (/mission pause)',
      'cmd.resume.label': 'Tiếp tục Mission',
      'cmd.resume.detail': 'Mở lại cổng điều phối cho Mission đang tạm dừng (/mission resume)',
      'cmd.rescue.label': 'Cứu hộ Mission',
      'cmd.rescue.detail': 'Khôi phục khi Mission bị kẹt hoặc dừng chưa xác nhận (/mission rescue)',
      'cmd.clear.label': 'Xóa Mission',
      'cmd.clear.detail': 'Xóa trạng thái Mission hiện tại và dọn worktree tạm sạch (/mission clear)',
      'cmd.clear.confirmTitle': 'Xóa Mission hiện tại?',
      'cmd.clear.confirmDesc': 'Thao tác này xóa trạng thái Mission đã lưu của phiên và dọn các worktree tạm sạch (worktree còn thay đổi chưa gộp vẫn được giữ lại).',
      'cmd.clear.ack': 'Tôi hiểu thao tác này sẽ xóa trạng thái Mission hiện tại',
      'cmd.clear.cancel': 'Hủy',
      'cmd.clear.confirm': 'Xóa Mission',
    })

    const DICTS = Object.freeze({ en: DICT_EN, vi: DICT_VI })

    function interpolate(template, params) {
      if (!params) return template
      return String(template).replace(/\{(\w+)\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match)
    }

    function normalizeLocaleId(raw) {
      const tag = String(raw || 'en').toLowerCase()
      return tag === 'vi' || tag.startsWith('vi-') ? 'vi' : 'en'
    }

    function createLocalTranslator(localeId) {
      const dict = DICTS[normalizeLocaleId(localeId)] || DICT_EN
      return (key, params) => interpolate(dict[key] ?? DICT_EN[key] ?? key, params)
    }

    function readService(ctx, name) {
      if (!ctx) return undefined
      if (typeof ctx.get === 'function') {
        try {
          const value = ctx.get(name)
          if (value !== undefined) return value
        } catch { /* ignore */ }
      }
      try {
        return ctx[name]
      } catch {
        return undefined
      }
    }

    function activeLocaleOf(ctx) {
      const locale = readService(ctx, 'locale')
      const snap = typeof locale?.getSnapshot === 'function'
        ? locale.getSnapshot()
        : typeof locale?.getLocale === 'function'
          ? locale.getLocale()
          : null
      return snap?.active || 'en'
    }

    function translateFor(ctx, key, params) {
      const locale = readService(ctx, 'locale')
      if (typeof locale?.bind === 'function') {
        try {
          const bound = locale.bind(NS)
          const value = bound(key, params)
          if (value !== key || !(key in DICT_EN)) return value
        } catch { /* fall back to local dictionary */ }
      }
      return createLocalTranslator(activeLocaleOf(ctx))(key, params)
    }

    const NOOP_STORE = Object.freeze({
      subscribe: () => () => {},
      getSnapshot: () => undefined,
    })

    function useMissionT(ctx, propT) {
      const locale = readService(ctx, 'locale')
      const subscribe = React.useCallback(
        listener => (typeof locale?.subscribe === 'function' ? locale.subscribe(listener) : () => {}),
        [locale],
      )
      const getSnapshot = React.useCallback(() => {
        if (typeof locale?.getSnapshot === 'function') return locale.getSnapshot()
        if (typeof locale?.getLocale === 'function') return locale.getLocale()
        return null
      }, [locale])
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      const active = snapshot?.active || 'en'
      return React.useCallback((key, params) => {
        if (typeof propT === 'function') {
          const value = propT(key, params)
          if (value !== key || !(key in DICT_EN)) return value
        }
        if (typeof locale?.bind === 'function') {
          try {
            const value = locale.bind(NS)(key, params)
            if (value !== key || !(key in DICT_EN)) return value
          } catch { /* fall back to local dictionary */ }
        }
        return createLocalTranslator(active)(key, params)
      }, [propT, locale, active])
    }

    function useMissionProjection({ useProjection, missionFace, sessions, sessionId }) {
      const fromHook = typeof useProjection === 'function' ? useProjection('mission') : undefined
      const resolvedFace = missionFace
        ?? (sessionId && typeof sessions?.binding === 'function'
          ? sessions.binding(sessionId)?.session?.projections?.faceOf?.('mission')
          : null)
      const store = resolvedFace && typeof resolvedFace.subscribe === 'function' && typeof resolvedFace.getSnapshot === 'function'
        ? resolvedFace
        : NOOP_STORE
      const fromFace = React.useSyncExternalStore(
        React.useCallback(cb => store.subscribe(cb), [store]),
        React.useCallback(() => store.getSnapshot(), [store]),
        React.useCallback(() => store.getSnapshot(), [store]),
      )
      return fromHook !== undefined ? fromHook : fromFace
    }

    let fallbackPanelSeq = 0

    function sanitizeDomIdSegment(raw) {
      return String(raw ?? '').replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '')
    }

    function usePanelId(prefix, sessionId) {
      const reactId = typeof React.useId === 'function' ? React.useId() : null
      const fallbackRef = React.useRef(null)
      if (fallbackRef.current === null) {
        fallbackPanelSeq += 1
        fallbackRef.current = `p${fallbackPanelSeq}`
      }
      const instancePart = sanitizeDomIdSegment(reactId) || fallbackRef.current
      const sessionPart = sessionId ? sanitizeDomIdSegment(sessionId) : ''
      return sessionPart ? `${prefix}-${sessionPart}-${instancePart}` : `${prefix}-${instancePart}`
    }

    const FOCUS_CSS = [
      '.mp-control:focus-visible {',
      '  outline: 2px solid var(--dsw-alias-state-business-primary);',
      '  outline-offset: 2px;',
      '}',
      '.mp-sr-only {',
      '  position: absolute;',
      '  width: 1px;',
      '  height: 1px;',
      '  padding: 0;',
      '  margin: -1px;',
      '  overflow: hidden;',
      '  clip: rect(0, 0, 0, 0);',
      '  white-space: nowrap;',
      '  border: 0;',
      '}',
    ].join('\n')

    function injectStyles() {
      if (typeof document === 'undefined' || !document?.head || typeof document.createElement !== 'function') {
        return () => {}
      }
      const existing = typeof document.head.querySelector === 'function'
        ? document.head.querySelector(`style[${STYLE_ATTR}]`)
        : null
      if (existing) return () => {}
      const style = document.createElement('style')
      style.setAttribute(STYLE_ATTR, '1')
      style.textContent = FOCUS_CSS
      document.head.appendChild(style)
      return () => {
        try {
          if (typeof style.remove === 'function') style.remove()
          else if (style.parentNode && typeof style.parentNode.removeChild === 'function') {
            style.parentNode.removeChild(style)
          }
        } catch { /* late unload */ }
      }
    }

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '18px', maxWidth: '760px', color: 'var(--dsw-alias-label-primary)' },
      note: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', margin: 0 },
      section: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '14px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1)' },
      title: { fontSize: '13px', fontWeight: 600, margin: 0, color: 'var(--dsw-alias-label-primary)' },
      grid: { display: 'grid', gridTemplateColumns: '140px minmax(0, 1fr)', gap: '8px', alignItems: 'center' },
      label: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      select: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', fontSize: '12px', color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px' },
      input: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', fontSize: '12px', color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px' },
      checkboxRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      actions: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
      button: { padding: '6px 14px', fontSize: '12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' },
      buttonPrimary: { background: 'var(--dsw-alias-state-business-primary)', color: 'var(--dsw-alias-label-primary-foreground)', borderColor: 'transparent' },
      buttonCompact: { padding: '3px 8px', fontSize: '11px', borderRadius: '5px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' },
      disclosure: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', padding: '4px 0', background: 'transparent', border: 'none', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', fontWeight: 600, cursor: 'pointer', textAlign: 'left' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', margin: 0 },
      ok: { color: 'var(--dsw-alias-state-success-primary)', fontSize: '12px', margin: 0 },
      warnNotice: { color: 'var(--dsw-alias-state-warn-label)', background: 'var(--dsw-alias-state-warn-tertiary)', padding: '8px 10px', borderRadius: '6px', fontSize: '12px', margin: 0 },
      conflictNotice: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--dsw-alias-state-error-primary)', background: 'var(--dsw-alias-bg-layer-2)' },
      stickyBar: { position: 'sticky', top: '0px', zIndex: 2, display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)' },
      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      dock: {
        boxSizing: 'border-box',
        flex: 'none',
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
        width: 'calc(100% - var(--dsh-composer-side-clearance, 16px) * 2 - var(--dsh-composer-dock-inset, 8px) * 4)',
        maxWidth: 'calc(var(--dsh-composer-card-max-width, 780px) - var(--dsh-composer-dock-inset, 8px) * 4)',
        maxHeight: 'min(42vh, 280px)',
        overflow: 'hidden',
        margin: '0 auto',
        padding: '6px 10px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-specific-menu)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        lineHeight: '18px',
      },
      dockHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', minWidth: 0 },
      dockMain: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: '1 1 200px' },
      dockTitle: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12px', lineHeight: '18px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      dockActions: { display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0, flexWrap: 'wrap' },
      dockBtn: { padding: '2px 8px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0 },
      dockBtnAccent: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'transparent' },
      dockToggle: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '22px', height: '22px', padding: 0, fontSize: '11px', lineHeight: '1', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer', flexShrink: 0 },
      dockMeta: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '11px', lineHeight: '16px', fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-secondary)' },
      dockPill: { padding: '1px 6px', lineHeight: '15px', whiteSpace: 'nowrap', flexShrink: 0 },
      dockError: { margin: 0, fontSize: '11px', lineHeight: '15px', color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere', wordBreak: 'break-word', maxHeight: '46px', overflowY: 'auto' },
      dockDetails: { display: 'flex', flexDirection: 'column', gap: '5px', paddingTop: '6px', marginTop: '2px', borderTop: '1px solid var(--dsw-alias-border-l1)', maxHeight: '140px', overflowY: 'auto', fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' },
      dockDetailText: { margin: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      dockTaskList: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '3px' },
      dockTaskItem: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', minWidth: 0 },
      dockTaskSubject: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)' },
      pill: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '1px 7px', borderRadius: '999px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-secondary)', border: '1px solid var(--dsw-alias-border-l1)' },
      pillActive: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'transparent' },
      pillSuccess: { background: 'var(--dsw-alias-state-success-tertiary)', color: 'var(--dsw-alias-state-success-primary)', borderColor: 'transparent' },
      pillWarn: { background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', borderColor: 'transparent' },
      pillError: { background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-state-error-primary)', borderColor: 'var(--dsw-alias-state-error-primary)' },
      boardWrap: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '14px', color: 'var(--dsw-alias-label-primary)', fontSize: '12px' },
      taskList: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' },
      taskCard: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)' },
      headerBtn: { display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '3px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', fontSize: '12px', cursor: 'pointer' },
      dot: { display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', flexShrink: 0 },
      sessionMark: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '16px', height: '16px' },
    }

    function readRoute(value, role) {
      const source = value && typeof value === 'object' ? value[role] : undefined
      const field = key => {
        const raw = source && typeof source === 'object' ? source[key] : undefined
        return typeof raw === 'string' ? raw : ''
      }
      return { provider: field('provider'), model: field('model'), reasoningEffort: field('reasoningEffort') }
    }

    function readInt(value, key, fallback) {
      const raw = value && typeof value === 'object' ? value[key] : undefined
      return Number.isSafeInteger(raw) ? raw : fallback
    }

    function readBool(value, key, fallback) {
      const raw = value && typeof value === 'object' ? value[key] : undefined
      return typeof raw === 'boolean' ? raw : fallback
    }

    function readPoolWeight(value) {
      return Number.isSafeInteger(value) && value >= 0 && value <= MAX_POOL_WEIGHT ? value : 1
    }

    function readPool(value) {
      const raw = value && typeof value === 'object' ? value.workerPool : undefined
      if (!Array.isArray(raw)) return []
      return raw.slice(0, MAX_POOL_TIERS).map(tier => {
        const route = tier && typeof tier === 'object' ? tier : {}
        const field = key => (typeof route[key] === 'string' ? route[key] : '')
        return {
          provider: field('provider'),
          model: field('model'),
          reasoningEffort: field('reasoningEffort'),
          weight: String(readPoolWeight(route.weight)),
        }
      })
    }

    function toDraft(value) {
      const draft = {}
      for (const role of ROLES) draft[role] = readRoute(value, role)
      draft.scrutinyValidator = readRoute(value, 'scrutinyValidator')
      draft.userTestingValidator = readRoute(value, 'userTestingValidator')
      draft.validatorMode = value && value.validatorMode === 'single' ? 'single' : 'dual'
      draft.workerPool = readPool(value)
      draft.workerPoolMode = value && value.workerPoolMode === 'priority' ? 'priority' : 'weighted'
      draft.maxWorkers = String(readInt(value, 'maxWorkers', DEFAULTS.maxWorkers))
      draft.workerTimeoutMs = String(readInt(value, 'workerTimeoutMs', DEFAULTS.workerTimeoutMs))
      draft.validatorTimeoutMs = String(readInt(value, 'validatorTimeoutMs', DEFAULTS.validatorTimeoutMs))
      draft.reviewTimeoutMs = String(readInt(value, 'reviewTimeoutMs', DEFAULTS.reviewTimeoutMs))
      draft.disposeGraceMs = String(readInt(value, 'disposeGraceMs', DEFAULTS.disposeGraceMs))
      draft.autoEnableTeams = readBool(value, 'autoEnableTeams', DEFAULTS.autoEnableTeams)
      draft.stateTtlDays = String(readInt(value, 'stateTtlDays', DEFAULTS.stateTtlDays))
      draft.maxValidationRounds = String(readInt(value, 'maxValidationRounds', DEFAULTS.maxValidationRounds))
      draft.validationBudgetScope = value && value.validationBudgetScope === 'mission' ? 'mission' : 'milestone'
      draft.enforceSessionModelPolicy = readBool(value, 'enforceSessionModelPolicy', DEFAULTS.enforceSessionModelPolicy)
      return draft
    }

    function sameRouteDraft(left, right) {
      return Boolean(left && right)
        && left.provider === right.provider
        && left.model === right.model
        && left.reasoningEffort === right.reasoningEffort
    }

    function sameDraft(left, right) {
      return Boolean(left && right) && JSON.stringify(left) === JSON.stringify(right)
    }

    function groupOf(groups, provider) {
      return Array.isArray(groups) ? groups.find(group => group.id === provider) : undefined
    }

    function modelOf(group, model) {
      return group?.models?.find(entry => entry.id === model)
    }

    function effortLabel(reasoning, id) {
      const effort = reasoning?.efforts?.find(entry => entry.id === id)
      return effort ? effort.name : id
    }

    function parseStrictInt(raw) {
      if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : NaN
      const text = String(raw ?? '').trim()
      if (!/^\d+$/.test(text)) return NaN
      const num = Number(text)
      return Number.isSafeInteger(num) ? num : NaN
    }

    /** Validate reasoningEffort values against live model catalog when catalog is ready. */
    function validateDraftEfforts(draft, groups, t = createLocalTranslator('en')) {
      const check = (label, route) => {
        const provider = String(route.provider ?? '').trim()
        const modelId = String(route.model ?? '').trim()
        const effort = String(route.reasoningEffort ?? '').trim()
        if (!effort) return null
        const group = groupOf(groups, provider)
        const model = modelOf(group, modelId)
        const efforts = model?.reasoning?.efforts ?? []
        if (model && efforts.some(entry => entry.id === effort)) return null
        return { provider, model: modelId, effort, label }
      }
      for (const role of ROLES) {
        const route = draft?.[role]
        if (!route) continue
        const bad = check(role, route)
        if (bad) return t('error.unsupportedEffort', { role, effort: bad.effort, provider: bad.provider, model: bad.model })
      }
      for (const role of ['scrutinyValidator', 'userTestingValidator']) {
        const route = draft?.[role]
        if (!route) continue
        const bad = check(role, route)
        if (bad) return t('error.unsupportedEffort', { role, effort: bad.effort, provider: bad.provider, model: bad.model })
      }
      const pool = Array.isArray(draft?.workerPool) ? draft.workerPool : []
      for (let index = 0; index < pool.length; index++) {
        const bad = check(`#${index + 1}`, pool[index] ?? {})
        if (bad) {
          return t('error.unsupportedPoolEffort', {
            priority: index + 1,
            effort: bad.effort,
            provider: bad.provider,
            model: bad.model,
          })
        }
      }
      return null
    }

    // Mirror of pool.js (browser-safe, no Node imports).
    function computePoolAllocation(tiers, totalSlots, mode) {
      const list = Array.isArray(tiers) ? tiers : []
      const counts = list.map(() => 0)
      const slots = Number.isSafeInteger(totalSlots) && totalSlots > 0 ? totalSlots : 0
      const enabled = list
        .map((tier, index) => ({ tier, index }))
        .filter(({ tier }) => tier && Number.isSafeInteger(tier.weight) && tier.weight > 0 && tier.degraded !== true)
      if (enabled.length === 0 || slots === 0) return counts
      const hamilton = (weights, remainingSlots) => {
        const total = weights.reduce((sum, weight) => sum + weight, 0)
        const out = weights.map(() => 0)
        if (total <= 0 || remainingSlots <= 0) return out
        const exact = weights.map(weight => (remainingSlots * weight) / total)
        let assigned = 0
        for (let i = 0; i < exact.length; i++) {
          out[i] = Math.floor(exact[i])
          assigned += out[i]
        }
        let remainder = remainingSlots - assigned
        const order = exact
          .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
          .sort((left, right) => right.remainder - left.remainder || left.index - right.index)
        for (let i = 0; i < order.length && remainder > 0; i++) {
          out[order[i].index]++
          remainder--
        }
        return out
      }
      if (mode === 'priority') {
        let remaining = slots
        for (const { tier, index } of enabled) {
          const take = Math.min(tier.weight, remaining)
          counts[index] = take
          remaining -= take
          if (remaining <= 0) break
        }
        if (remaining > 0) {
          const extra = hamilton(enabled.map(({ tier }) => tier.weight), remaining)
          enabled.forEach(({ index }, offset) => { counts[index] += extra[offset] })
        }
        return counts
      }
      const allocated = hamilton(enabled.map(({ tier }) => tier.weight), slots)
      enabled.forEach(({ index }, offset) => { counts[index] = allocated[offset] })
      return counts
    }

    function poolTierLabel(tier) {
      return `${tier.provider || '?'}/${tier.model || '?'}${tier.reasoningEffort ? `@${tier.reasoningEffort}` : ''}`
    }

    function poolPreview(draft, slots, t) {
      const pool = Array.isArray(draft?.workerPool) ? draft.workerPool : []
      const tiers = pool.map(tier => ({
        ...tier,
        provider: String(tier.provider ?? '').trim(),
        model: String(tier.model ?? '').trim(),
        weight: parseStrictInt(tier.weight === undefined ? 1 : tier.weight),
      }))
      const counts = computePoolAllocation(tiers, slots, draft?.workerPoolMode)
      const parts = []
      tiers.forEach((tier, index) => {
        if (counts[index] <= 0) return
        parts.push(t('pool.previewItem', {
          priority: index + 1,
          model: poolTierLabel(tier),
          count: counts[index],
        }))
      })
      return parts.length ? parts.join(' · ') : t('pool.previewEmpty')
    }

    function normalizePoolDraft(draft, t = createLocalTranslator('en')) {
      const raw = Array.isArray(draft?.workerPool) ? draft.workerPool : []
      if (raw.length > MAX_POOL_TIERS) throw new Error(t('error.poolTooMany', { max: MAX_POOL_TIERS }))
      return raw.map((tier, index) => {
        const provider = String(tier?.provider ?? '').trim()
        const model = String(tier?.model ?? '').trim()
        const reasoningEffort = String(tier?.reasoningEffort ?? '').trim()
        if (!provider || !model) {
          throw new Error(t('error.poolRouteIncomplete', { priority: index + 1 }))
        }
        const weight = parseStrictInt(tier?.weight === undefined ? 1 : tier.weight)
        if (!Number.isSafeInteger(weight) || weight < 0 || weight > MAX_POOL_WEIGHT) {
          throw new Error(t('error.poolWeight', { priority: index + 1, max: MAX_POOL_WEIGHT }))
        }
        return {
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          weight,
        }
      })
    }

    /**
     * Build one atomic settings mutation from staged values.
     * When `baseDraft` is supplied, only changed roles/fields are emitted.
     */
    function operations(draft, baseDraft = null, t = createLocalTranslator('en')) {
      const ops = []
      for (const role of ROLES) {
        const route = draft[role] ?? { provider: '', model: '', reasoningEffort: '' }
        const provider = String(route.provider ?? '').trim()
        const model = String(route.model ?? '').trim()
        const effort = String(route.reasoningEffort ?? '').trim()
        if ((provider || model || effort) && (!provider || !model)) {
          throw new Error(t('error.routeIncomplete', { role }))
        }
        if (baseDraft && sameRouteDraft(route, baseDraft[role])) continue
        if (!provider && !model && !effort) {
          ops.push({ op: 'unset', path: [role] })
          continue
        }
        ops.push({ op: 'set', path: [role, 'provider'], value: provider })
        ops.push({ op: 'set', path: [role, 'model'], value: model })
        ops.push(effort
          ? { op: 'set', path: [role, 'reasoningEffort'], value: effort }
          : { op: 'unset', path: [role, 'reasoningEffort'] })
      }

      for (const role of ['scrutinyValidator', 'userTestingValidator']) {
        const route = draft[role] ?? { provider: '', model: '', reasoningEffort: '' }
        const provider = String(route.provider ?? '').trim()
        const model = String(route.model ?? '').trim()
        const effort = String(route.reasoningEffort ?? '').trim()
        if ((provider || model || effort) && (!provider || !model)) {
          throw new Error(t('error.routeIncomplete', { role }))
        }
        if (baseDraft && sameRouteDraft(route, baseDraft[role])) continue
        if (!provider && !model && !effort) {
          ops.push({ op: 'unset', path: [role] })
          continue
        }
        ops.push({ op: 'set', path: [role, 'provider'], value: provider })
        ops.push({ op: 'set', path: [role, 'model'], value: model })
        ops.push(effort
          ? { op: 'set', path: [role, 'reasoningEffort'], value: effort }
          : { op: 'unset', path: [role, 'reasoningEffort'] })
      }

      const validatorMode = draft.validatorMode === 'single' ? 'single' : 'dual'
      const baseValidatorMode = baseDraft?.validatorMode === 'single' ? 'single' : 'dual'
      if (!baseDraft || validatorMode !== baseValidatorMode) {
        ops.push({ op: 'set', path: ['validatorMode'], value: validatorMode })
      }

      const pool = normalizePoolDraft(draft, t)
      const basePool = baseDraft ? normalizePoolDraft(baseDraft, t) : null
      if (!baseDraft || JSON.stringify(pool) !== JSON.stringify(basePool)) {
        ops.push({ op: 'set', path: ['workerPool'], value: pool })
      }
      const poolMode = POOL_MODES.includes(draft.workerPoolMode) ? draft.workerPoolMode : 'weighted'
      const basePoolMode = POOL_MODES.includes(baseDraft?.workerPoolMode) ? baseDraft.workerPoolMode : 'weighted'
      if (!baseDraft || poolMode !== basePoolMode) {
        ops.push({ op: 'set', path: ['workerPoolMode'], value: poolMode })
      }

      const maxWorkers = parseStrictInt(draft.maxWorkers)
      if (!Number.isSafeInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 8) {
        throw new Error(t('error.maxWorkers'))
      }
      if (!baseDraft || String(draft.maxWorkers) !== String(baseDraft.maxWorkers)) {
        ops.push({ op: 'set', path: ['maxWorkers'], value: maxWorkers })
      }

      const workerTimeoutMs = draft.workerTimeoutMs === undefined
        ? DEFAULTS.workerTimeoutMs
        : parseStrictInt(draft.workerTimeoutMs)
      if (!Number.isSafeInteger(workerTimeoutMs)
        || (workerTimeoutMs !== 0 && (workerTimeoutMs < MIN_TIMEOUT_MS || workerTimeoutMs > MAX_TIMEOUT_MS))) {
        throw new Error(t('error.workerTimeoutMs'))
      }
      if (baseDraft ? String(draft.workerTimeoutMs) !== String(baseDraft.workerTimeoutMs) : workerTimeoutMs !== DEFAULTS.workerTimeoutMs) {
        ops.push({ op: 'set', path: ['workerTimeoutMs'], value: workerTimeoutMs })
      }

      const validatorTimeoutMs = draft.validatorTimeoutMs === undefined
        ? DEFAULTS.validatorTimeoutMs
        : parseStrictInt(draft.validatorTimeoutMs)
      if (!Number.isSafeInteger(validatorTimeoutMs)
        || (validatorTimeoutMs !== 0 && (validatorTimeoutMs < MIN_TIMEOUT_MS || validatorTimeoutMs > MAX_TIMEOUT_MS))) {
        throw new Error(t('error.validatorTimeoutMs'))
      }
      if (baseDraft ? String(draft.validatorTimeoutMs) !== String(baseDraft.validatorTimeoutMs) : validatorTimeoutMs !== DEFAULTS.validatorTimeoutMs) {
        ops.push({ op: 'set', path: ['validatorTimeoutMs'], value: validatorTimeoutMs })
      }

      const reviewTimeoutMs = draft.reviewTimeoutMs === undefined
        ? DEFAULTS.reviewTimeoutMs
        : parseStrictInt(draft.reviewTimeoutMs)
      if (!Number.isSafeInteger(reviewTimeoutMs)
        || (reviewTimeoutMs !== 0 && (reviewTimeoutMs < MIN_REVIEW_TIMEOUT_MS || reviewTimeoutMs > MAX_REVIEW_TIMEOUT_MS))) {
        throw new Error(t('error.reviewTimeoutMs'))
      }
      if (baseDraft ? String(draft.reviewTimeoutMs) !== String(baseDraft.reviewTimeoutMs) : reviewTimeoutMs !== DEFAULTS.reviewTimeoutMs) {
        ops.push({ op: 'set', path: ['reviewTimeoutMs'], value: reviewTimeoutMs })
      }

      const disposeGraceMs = draft.disposeGraceMs === undefined
        ? DEFAULTS.disposeGraceMs
        : parseStrictInt(draft.disposeGraceMs)
      if (!Number.isSafeInteger(disposeGraceMs)
        || disposeGraceMs < MIN_DISPOSE_GRACE_MS || disposeGraceMs > MAX_DISPOSE_GRACE_MS) {
        throw new Error(t('error.disposeGraceMs'))
      }
      if (baseDraft ? String(draft.disposeGraceMs) !== String(baseDraft.disposeGraceMs) : disposeGraceMs !== DEFAULTS.disposeGraceMs) {
        ops.push({ op: 'set', path: ['disposeGraceMs'], value: disposeGraceMs })
      }

      const autoEnableTeams = draft.autoEnableTeams === undefined ? DEFAULTS.autoEnableTeams : draft.autoEnableTeams
      if (typeof autoEnableTeams !== 'boolean') {
        throw new Error(t('error.autoEnableTeams'))
      }
      if (baseDraft ? autoEnableTeams !== baseDraft.autoEnableTeams : autoEnableTeams !== DEFAULTS.autoEnableTeams) {
        ops.push({ op: 'set', path: ['autoEnableTeams'], value: autoEnableTeams })
      }

      const stateTtlDays = draft.stateTtlDays === undefined
        ? DEFAULTS.stateTtlDays
        : parseStrictInt(draft.stateTtlDays)
      if (!Number.isSafeInteger(stateTtlDays) || stateTtlDays < 0 || stateTtlDays > MAX_STATE_TTL_DAYS) {
        throw new Error(t('error.stateTtlDays'))
      }
      if (baseDraft ? String(draft.stateTtlDays) !== String(baseDraft.stateTtlDays) : stateTtlDays !== DEFAULTS.stateTtlDays) {
        ops.push({ op: 'set', path: ['stateTtlDays'], value: stateTtlDays })
      }

      const maxValidationRounds = draft.maxValidationRounds === undefined
        ? DEFAULTS.maxValidationRounds
        : parseStrictInt(draft.maxValidationRounds)
      if (!Number.isSafeInteger(maxValidationRounds)
        || maxValidationRounds < MIN_VALIDATION_ROUNDS
        || maxValidationRounds > MAX_VALIDATION_ROUNDS) {
        throw new Error(t('error.maxValidationRounds'))
      }
      if (baseDraft
        ? String(draft.maxValidationRounds) !== String(baseDraft.maxValidationRounds)
        : maxValidationRounds !== DEFAULTS.maxValidationRounds) {
        ops.push({ op: 'set', path: ['maxValidationRounds'], value: maxValidationRounds })
      }

      const validationBudgetScope = BUDGET_SCOPES.includes(draft.validationBudgetScope)
        ? draft.validationBudgetScope
        : 'milestone'
      const baseBudgetScope = BUDGET_SCOPES.includes(baseDraft?.validationBudgetScope)
        ? baseDraft.validationBudgetScope
        : 'milestone'
      if (!baseDraft || validationBudgetScope !== baseBudgetScope) {
        ops.push({ op: 'set', path: ['validationBudgetScope'], value: validationBudgetScope })
      }

      const enforceSessionModelPolicy = draft.enforceSessionModelPolicy === undefined
        ? DEFAULTS.enforceSessionModelPolicy
        : draft.enforceSessionModelPolicy
      if (typeof enforceSessionModelPolicy !== 'boolean') {
        throw new Error(t('error.enforceSessionModelPolicy'))
      }
      if (baseDraft
        ? enforceSessionModelPolicy !== baseDraft.enforceSessionModelPolicy
        : enforceSessionModelPolicy !== DEFAULTS.enforceSessionModelPolicy) {
        ops.push({ op: 'set', path: ['enforceSessionModelPolicy'], value: enforceSessionModelPolicy })
      }

      return ops
    }

    function useCatalog(ctx) {
      const [catalog, setCatalog] = React.useState({ status: 'loading', groups: [], failures: [] })
      const reqIdRef = React.useRef(0)
      const mountedRef = React.useRef(true)

      React.useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])

      const load = React.useCallback(async () => {
        const reqId = ++reqIdRef.current
        setCatalog(current => ({ ...current, status: 'loading' }))
        try {
          const response = await ctx.remote.session.modelCatalog()
          if (!mountedRef.current || reqIdRef.current !== reqId) return
          if (response?.ok) {
            setCatalog({
              status: 'ready',
              groups: response.value?.groups ?? [],
              failures: response.value?.failures ?? [],
            })
          } else {
            setCatalog(current => ({
              status: 'error',
              groups: current.groups,
              failures: current.failures,
            }))
          }
        } catch {
          if (!mountedRef.current || reqIdRef.current !== reqId) return
          setCatalog(current => ({
            status: 'error',
            groups: current.groups,
            failures: current.failures,
          }))
        }
      }, [ctx])

      React.useEffect(() => { void load() }, [load])

      React.useEffect(() => {
        const disposers = []
        if (typeof ctx.remote?.$on === 'function') {
          for (const event of ['llm/adapters-updated', 'llm/models-updated']) {
            disposers.push(ctx.remote.$on(event, load))
          }
        }
        if (typeof ctx.on === 'function') {
          disposers.push(ctx.on('connection/reset', load))
        }
        return () => disposers.forEach(dispose => { try { dispose?.() } catch { /* late unload */ } })
      }, [ctx, load])

      return { ...catalog, reload: load }
    }

    const ROUTE_POLICY_ROUTE = '/api/mission-pilot/route-policy'

    /**
     * Read the active session's recorded child-route allowlist alongside the
     * profile-level subagent model-selection setting. Only used to explain
     * configuration choices: the Host still owns preflight decisions.
     */
    function useRoutePolicy(ctx) {
      const empty = {
        status: 'unavailable',
        sessionId: null,
        sessionPolicyAvailable: false,
        sessionPolicy: null,
        sessionRoute: null,
        setting: null,
      }
      const [state, setState] = React.useState({ ...empty, status: 'loading' })
      const reqIdRef = React.useRef(0)
      const mountedRef = React.useRef(true)
      React.useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])
      const load = React.useCallback(async () => {
        const reqId = ++reqIdRef.current
        const rawKey = readService(ctx, 'uiSession')?.adapter?.current?.getSnapshot?.()?.key
        const activeSessionId = typeof rawKey === 'string' && rawKey ? rawKey : null
        try {
          if (typeof fetch !== 'function') {
            if (mountedRef.current && reqIdRef.current === reqId) setState(empty)
            return
          }
          const response = await fetch(ROUTE_POLICY_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(activeSessionId ? { sessionId: activeSessionId } : {}),
          })
          const result = await response.json()
          if (!mountedRef.current || reqIdRef.current !== reqId) return
          if (!response.ok || !result?.ok) {
            setState(empty)
            return
          }
          const value = result.value ?? {}
          const resolvedSessionId = typeof value.sessionId === 'string' && value.sessionId
            ? value.sessionId
            : activeSessionId
          const sessionPolicy = Array.isArray(value.sessionPolicy) ? value.sessionPolicy : null
          const sessionRoute = value.sessionRoute && typeof value.sessionRoute === 'object'
            ? value.sessionRoute
            : null
          const sessionPolicyAvailable = typeof value.sessionPolicyAvailable === 'boolean'
            ? value.sessionPolicyAvailable
            : Boolean(sessionPolicy !== null || sessionRoute !== null)
          setState({
            status: 'ready',
            sessionId: resolvedSessionId,
            sessionPolicyAvailable,
            sessionPolicy,
            sessionRoute,
            setting: value.setting ?? null,
          })
        } catch {
          if (mountedRef.current && reqIdRef.current === reqId) setState(empty)
        }
      }, [ctx])
      React.useEffect(() => { void load() }, [load])
      React.useEffect(() => {
        const disposers = []
        if (typeof ctx?.on === 'function') {
          disposers.push(ctx.on('connection/reset', load))
        }
        const currentStore = readService(ctx, 'uiSession')?.adapter?.current
        if (typeof currentStore?.subscribe === 'function') {
          disposers.push(currentStore.subscribe(load))
        }
        return () => disposers.forEach(dispose => { try { dispose?.() } catch { /* late unload */ } })
      }, [ctx, load])
      return { ...state, reload: load }
    }

    /** Effective route of one role, following the documented inheritance chain. */
    function effectiveRoute(draft, role) {
      const own = draft?.[role]
      if (own && (own.provider || own.model)) return own
      if (role === 'lead') return null
      if (role === 'worker' || role === 'validator') return draft?.lead ?? null
      return draft?.validator ?? draft?.lead ?? null
    }

    /** Validator/Worker model collisions worth surfacing before saving. */
    function validatorCollisions(draft, t) {
      const workerRoutes = []
      const pool = Array.isArray(draft?.workerPool) ? draft.workerPool : []
      for (const tier of pool) {
        if (!tier?.provider || !tier?.model) continue
        if (parseStrictInt(tier.weight === undefined ? 1 : tier.weight) <= 0) continue
        workerRoutes.push({ provider: tier.provider, model: tier.model })
      }
      if (workerRoutes.length === 0) {
        const fallback = effectiveRoute(draft, 'worker')
        if (fallback?.provider && fallback?.model) workerRoutes.push(fallback)
      }
      // One warning per colliding *route*: dual mode inherits the primary
      // validator route for both overrides, and repeating the same message for
      // validator/scrutiny/user-testing is noise, not information.
      const collisions = new Map()
      for (const role of ['validator', 'scrutinyValidator', 'userTestingValidator']) {
        const route = effectiveRoute(draft, role)
        if (!route?.provider || !route?.model) continue
        if (role === 'scrutinyValidator' && draft?.validatorMode === 'single') continue
        if (role === 'userTestingValidator' && draft?.validatorMode === 'single') continue
        const hit = workerRoutes.find(worker => worker.provider === route.provider && worker.model === route.model)
        if (!hit) continue
        const key = `${hit.provider}/${hit.model}`
        const roles = collisions.get(key) ?? []
        roles.push(role)
        collisions.set(key, roles)
      }
      return [...collisions.entries()].map(([model, roles]) => t('warn.validatorCollision', {
        validator: roles.join(', '),
        model,
      }))
    }

    function PolicyBanner({ policy, t }) {
      if (policy.status === 'loading') return h('p', { style: S.note }, t('policy.loading'))
      const hasSession = Boolean(policy.sessionPolicyAvailable)
      const setting = policy.setting && typeof policy.setting === 'object' ? policy.setting : null
      if (policy.status !== 'ready' || (!hasSession && !setting)) {
        return h('p', { style: S.note }, t('policy.unavailable'))
      }
      const sessionRoutes = Array.isArray(policy.sessionPolicy) ? policy.sessionPolicy : null
      const parentRouteLabel = policy.sessionRoute?.provider && policy.sessionRoute?.model
        ? `${policy.sessionRoute.provider}/${policy.sessionRoute.model}`
        : null
      const profileRoutes = Array.isArray(setting?.allowedModels) ? setting.allowedModels : []

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '4px' },
          'data-mission-policy-session': '',
        },
          h('strong', { style: { fontSize: '12px' } }, t('policy.sessionHeading')),
          !hasSession
            ? h('p', { style: S.note }, policy.sessionId ? t('policy.sessionUnavailable') : t('policy.sessionNoActive'))
            : sessionRoutes && sessionRoutes.length > 0
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                h('p', { style: S.note }, t('policy.sessionAllowed')),
                h('div', { style: S.row }, ...sessionRoutes.map(route => h('span', {
                  key: `session-${route.provider}/${route.model}`,
                  style: S.pill,
                }, `${route.provider}/${route.model}`))))
              : h('p', { style: S.note }, parentRouteLabel
                ? t('policy.sessionParentOnlyRoute', { route: parentRouteLabel })
                : t('policy.sessionParentOnly'))),
        h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '4px' },
          'data-mission-policy-profile': '',
        },
          h('strong', { style: { fontSize: '12px' } }, t('policy.profileHeading')),
          !setting
            ? h('p', { style: S.note }, t('policy.profileUnavailable'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              h('p', { style: S.note }, setting.enabled ? t('policy.enabled') : t('policy.disabled')),
              h('p', { style: S.note }, t('policy.allowed')),
              profileRoutes.length > 0
                ? h('div', { style: S.row }, ...profileRoutes.map(route => h('span', {
                  key: `profile-${route.provider}/${route.model}`,
                  style: S.pill,
                }, `${route.provider}/${route.model}`)))
                : h('p', { style: S.note }, t('policy.none')))),
        h('p', { style: S.note }, t('policy.grantHint')))
    }

    function Choice({ id, label, hint, value, disabled, onChange, children }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: S.grid },
        h('label', { htmlFor: id, style: S.label }, label),
        h('select', {
          id,
          className: 'mp-control',
          style: S.select,
          value,
          disabled,
          'aria-describedby': hintId,
          onChange: event => onChange(event.target.value),
        }, children),
        hint ? h('span', { id: hintId, style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function NumberField({ id, label, hint, value, min, max, step, disabled, onChange }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: S.grid },
        h('label', { htmlFor: id, style: S.label }, label),
        h('input', {
          id,
          type: 'number',
          inputMode: 'numeric',
          className: 'mp-control',
          style: S.input,
          value,
          min,
          max,
          step,
          disabled,
          'aria-describedby': hintId,
          onChange: event => onChange(event.target.value),
        }),
        hint ? h('span', { id: hintId, style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function CheckboxField({ id, label, hint, checked, disabled, onChange }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: S.grid },
        h('label', { htmlFor: id, style: S.label }, label),
        h('div', { style: S.checkboxRow },
          h('input', {
            id,
            type: 'checkbox',
            className: 'mp-control',
            checked: Boolean(checked),
            disabled,
            'aria-describedby': hintId,
            onChange: event => onChange(Boolean(event.target.checked)),
          })),
        hint ? h('span', { id: hintId, style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function formatRouteSummary(route) {
      if (!route?.provider || !route?.model) return null
      return `${route.provider}/${route.model}${route.reasoningEffort ? `@${route.reasoningEffort}` : ''}`
    }

    function effectiveInheritedRouteText(role, draft, t) {
      if (role === 'lead') return null
      const current = draft?.[role]
      if (current?.provider || current?.model || current?.reasoningEffort) return null
      let resolved = null
      if (role === 'worker' || role === 'validator') {
        resolved = formatRouteSummary(draft?.lead)
      } else if (role === 'scrutinyValidator' || role === 'userTestingValidator') {
        resolved = formatRouteSummary(draft?.validator) ?? formatRouteSummary(draft?.lead)
      }
      const target = resolved ?? t('role.inherit.session')
      return t('role.inherit.effective', { route: target })
    }

    function resolveFormHandle(propForm, ctx) {
      const candidate = propForm ?? ctx?.configForms?.get?.(ENTRY)
      if (!candidate || typeof candidate !== 'object') return null
      return candidate
    }

    function RoleSection({ role, draft, catalog, disabled, onProvider, onModel, onEffort, note, t }) {
      const route = draft[role]
      const group = groupOf(catalog.groups, route.provider)
      const model = modelOf(group, route.model)
      const reasoning = model?.reasoning
      const efforts = reasoning?.efforts ?? []
      const providers = [...(catalog.groups ?? [])]
      const catalogReady = catalog.status === 'ready'
      const storedProviderUnlisted = route.provider !== '' && !group
      const storedModelUnlisted = route.model !== '' && !model
      const storedEffortUnlisted = route.reasoningEffort !== '' && !efforts.some(effort => effort.id === route.reasoningEffort)
      const storedProviderMissing = catalogReady && storedProviderUnlisted
      const storedModelMissing = catalogReady && storedModelUnlisted
      const effortMissing = catalogReady && storedEffortUnlisted
      const reasoningDisabled = disabled || (efforts.length === 0 && route.reasoningEffort === '')
      const reasoningHint = effortMissing
        ? t('field.reasoning.hintReset', { effort: route.reasoningEffort })
        : efforts.length > 0
          ? t('field.reasoning.hintSupported')
          : t('field.reasoning.hintUnsupported')

      return h('section', { style: S.section, key: role },
        h('p', { style: S.title }, t(`role.${role}.title`)),
        h('p', { style: S.note }, t(`role.${role}.hint`)),
        note ? h('p', { style: S.note }, note) : null,
        h(Choice, {
          id: `mp-${role}-provider`,
          label: t('field.provider.label'),
          hint: t('field.provider.hint'),
          value: route.provider,
          disabled,
          onChange: value => onProvider(role, value),
        },
          h('option', { value: '' }, role === 'lead'
            ? t('field.provider.inheritSession')
            : (role === 'scrutinyValidator' || role === 'userTestingValidator'
              ? t('field.provider.inheritValidator')
              : t('field.provider.inheritLead'))),
          ...providers.map(provider => h('option', { key: provider.id, value: provider.id }, provider.name || provider.id)),
          ...storedProviderUnlisted
            ? [h('option', { key: `missing-${route.provider}`, value: route.provider },
              storedProviderMissing ? t('field.provider.missing', { id: route.provider }) : route.provider)]
            : []),
        h(Choice, {
          id: `mp-${role}-model`,
          label: t('field.model.label'),
          hint: t('field.model.hint'),
          value: route.model,
          disabled: disabled || !route.provider,
          onChange: value => onModel(role, value),
        },
          h('option', { value: '' }, t('field.model.placeholder')),
          ...(group?.models ?? []).map(entry => h('option', { key: entry.id, value: entry.id }, `${entry.name || entry.id} (${entry.id})`)),
          ...storedModelUnlisted
            ? [h('option', { key: `missing-${route.model}`, value: route.model },
              storedModelMissing ? t('field.model.missing', { id: route.model }) : route.model)]
            : []),
        h(Choice, {
          id: `mp-${role}-reasoning`,
          label: t('field.reasoning.label'),
          hint: reasoningHint,
          value: route.reasoningEffort,
          disabled: reasoningDisabled,
          onChange: value => onEffort(role, value),
        },
          h('option', { value: '' }, reasoning?.defaultEffort
            ? t('field.reasoning.defaultNamed', { name: effortLabel(reasoning, reasoning.defaultEffort) })
            : t('field.reasoning.default')),
          ...efforts.map(effort => h('option', { key: effort.id, value: effort.id }, effort.name || effort.id)),
          ...storedEffortUnlisted
            ? [h('option', { key: `missing-${route.reasoningEffort}`, value: route.reasoningEffort },
              effortMissing ? t('field.reasoning.missing', { id: route.reasoningEffort }) : route.reasoningEffort)]
            : []))
    }

    function MissionForm({ ctx, form: propForm, t: propT }) {
      const t = useMissionT(ctx, propT)
      const form = React.useMemo(() => resolveFormHandle(propForm, ctx), [propForm, ctx])
      const subscribe = React.useCallback(
        callback => (typeof form?.subscribe === 'function' ? form.subscribe(callback) : () => {}),
        [form],
      )
      const getSnapshot = React.useCallback(() => {
        if (typeof form?.getSnapshot === 'function') return form.getSnapshot()
        if (form && 'state' in form && form.state) return form.state
        return { status: 'unavailable', value: undefined, revision: undefined, writable: false }
      }, [form])
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      const catalog = useCatalog(ctx)
      const policy = useRoutePolicy(ctx)
      const advancedPanelId = usePanelId('mp-advanced-panel')

      const [draft, setDraft] = React.useState(null)
      const [baseDraft, setBaseDraft] = React.useState(null)
      const [draftRevision, setDraftRevision] = React.useState(undefined)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [advancedOpen, setAdvancedOpen] = React.useState(false)
      const [confirmWithoutCatalog, setConfirmWithoutCatalog] = React.useState(false)

      const draftRef = React.useRef(draft)
      const baseDraftRef = React.useRef(baseDraft)
      const pendingSyncRef = React.useRef(null)
      draftRef.current = draft
      baseDraftRef.current = baseDraft

      React.useEffect(() => {
        if (snapshot.status !== 'ready') return
        const serverDraft = toDraft(snapshot.value)
        if (pendingSyncRef.current === 'conflict') {
          pendingSyncRef.current = null
          setBaseDraft(serverDraft)
          setDraftRevision(snapshot.revision)
          setConfirmWithoutCatalog(false)
          return
        }
        const currentDraft = draftRef.current
        const currentBase = baseDraftRef.current
        const isClean = currentDraft === null || currentBase === null || sameDraft(currentDraft, currentBase)
        if (isClean) {
          pendingSyncRef.current = null
          setDraft(serverDraft)
          setBaseDraft(serverDraft)
          setDraftRevision(snapshot.revision)
          setConfirmWithoutCatalog(false)
        }
      }, [snapshot.status, snapshot.value, snapshot.revision])

      React.useEffect(() => {
        if (catalog.status === 'ready') setConfirmWithoutCatalog(false)
      }, [catalog.status])

      if (snapshot.status === 'loading') return h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('form.loading'))
      if (snapshot.status === 'unavailable') {
        return h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('form.unavailable'))
      }
      if (!draft) return h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('form.empty'))

      const readonly = !snapshot.writable || busy
      const dirty = !sameDraft(draft, baseDraft ?? toDraft(snapshot.value))
      const externalChanged = dirty && draftRevision !== undefined && snapshot.revision !== draftRevision

      const stageEdit = updater => {
        setNotice(null)
        setConfirmWithoutCatalog(false)
        if (!dirty) {
          const freshBase = toDraft(snapshot.value)
          setBaseDraft(freshBase)
          setDraftRevision(snapshot.revision)
        }
        setDraft(current => updater(current))
      }

      const editRole = (role, patch) => {
        stageEdit(current => ({ ...current, [role]: { ...current[role], ...patch } }))
      }
      const onProvider = (role, provider) => editRole(role, { provider, model: '', reasoningEffort: '' })
      const onModel = (role, model) => {
        const group = groupOf(catalog.groups, draft[role].provider)
        const entry = modelOf(group, model)
        const supported = entry?.reasoning?.efforts?.some(effort => effort.id === draft[role].reasoningEffort)
        editRole(role, { model, reasoningEffort: supported ? draft[role].reasoningEffort : '' })
      }
      const onEffort = (role, reasoningEffort) => editRole(role, { reasoningEffort })

      const pool = Array.isArray(draft.workerPool) ? draft.workerPool : []
      const poolActive = pool.length > 0
      const updatePool = updater => stageEdit(current => ({
        ...current,
        workerPool: updater(Array.isArray(current.workerPool) ? current.workerPool : []),
      }))
      const editPoolTier = (index, patch) => updatePool(list =>
        list.map((tier, i) => (i === index ? { ...tier, ...patch } : tier)))
      const onPoolProvider = (index, provider) => editPoolTier(index, {
        provider,
        model: '',
        reasoningEffort: '',
      })
      const onPoolModel = (index, model) => {
        const group = groupOf(catalog.groups, draft.workerPool?.[index]?.provider)
        const entry = modelOf(group, model)
        const currentEffort = draft.workerPool?.[index]?.reasoningEffort ?? ''
        const supported = entry?.reasoning?.efforts?.some(effort => effort.id === currentEffort)
        editPoolTier(index, { model, reasoningEffort: supported ? currentEffort : '' })
      }
      const addPoolTier = () => updatePool(list => {
        if (list.length >= MAX_POOL_TIERS) return list
        const legacy = draft.worker ?? {}
        const seedFromLegacy = list.length === 0 && legacy.provider && legacy.model
        const provider = seedFromLegacy ? legacy.provider : (catalog.groups?.[0]?.id ?? '')
        const group = groupOf(catalog.groups, provider)
        const model = seedFromLegacy ? legacy.model : (group?.models?.[0]?.id ?? '')
        return [...list, {
          provider,
          model,
          reasoningEffort: seedFromLegacy ? (legacy.reasoningEffort ?? '') : '',
          weight: '1',
        }]
      })
      const movePoolTier = (index, delta) => updatePool(list => {
        const target = index + delta
        if (target < 0 || target >= list.length) return list
        const next = [...list]
        const [item] = next.splice(index, 1)
        next.splice(target, 0, item)
        return next
      })
      const removePoolTier = index => updatePool(list => list.filter((_, i) => i !== index))

      const previewWorkers = Math.min(
        8,
        Math.max(1, parseStrictInt(draft.maxWorkers) || DEFAULTS.maxWorkers),
      )
      const renderPoolTier = (tier, index) => {
        const group = groupOf(catalog.groups, tier.provider)
        const model = modelOf(group, tier.model)
        const efforts = model?.reasoning?.efforts ?? []
        const catalogReady = catalog.status === 'ready'
        const providerUnlisted = tier.provider !== '' && !group
        const modelUnlisted = tier.model !== '' && !model
        const effortUnlisted = tier.reasoningEffort !== '' && !efforts.some(effort => effort.id === tier.reasoningEffort)
        const providerMissing = catalogReady && providerUnlisted
        const modelMissing = catalogReady && modelUnlisted
        const effortMissing = catalogReady && effortUnlisted
        return h('div', { key: `pool-tier-${index}`, style: S.section },
          h('div', { style: S.row },
            h('strong', { style: { fontSize: '12px' } }, `#${index + 1}`),
            h('span', { style: S.note }, t('pool.tier.caption', {
              priority: index + 1,
              weight: String(tier.weight ?? '1'),
            })),
            h('span', { style: { flex: '1 1 auto' } }),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: readonly || index === 0,
              'aria-label': t('pool.moveUp', { priority: index + 1 }),
              onClick: () => movePoolTier(index, -1),
            }, '↑'),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: readonly || index === pool.length - 1,
              'aria-label': t('pool.moveDown', { priority: index + 1 }),
              onClick: () => movePoolTier(index, 1),
            }, '↓'),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: readonly,
              'aria-label': t('pool.remove', { priority: index + 1 }),
              onClick: () => removePoolTier(index),
            }, '×')),
          h(Choice, {
            id: `mp-worker-pool-${index}-provider`,
            label: t('field.provider.label'),
            hint: t('pool.tier.providerHint'),
            value: tier.provider,
            disabled: readonly,
            onChange: value => onPoolProvider(index, value),
          },
            h('option', { value: '' }, '—'),
            ...(catalog.groups ?? []).map(provider =>
              h('option', { key: provider.id, value: provider.id }, provider.name || provider.id)),
            ...(providerUnlisted
              ? [h('option', { key: `missing-${tier.provider}`, value: tier.provider },
                providerMissing ? t('field.provider.missing', { id: tier.provider }) : tier.provider)]
              : [])),
          h(Choice, {
            id: `mp-worker-pool-${index}-model`,
            label: t('field.model.label'),
            hint: t('field.model.hint'),
            value: tier.model,
            disabled: readonly || !tier.provider,
            onChange: value => onPoolModel(index, value),
          },
            h('option', { value: '' }, t('field.model.placeholder')),
            ...(group?.models ?? []).map(entry => h('option', { key: entry.id, value: entry.id }, `${entry.name || entry.id} (${entry.id})`)),
            ...(modelUnlisted
              ? [h('option', { key: `missing-${tier.model}`, value: tier.model },
                modelMissing ? t('field.model.missing', { id: tier.model }) : tier.model)]
              : [])),
          h(Choice, {
            id: `mp-worker-pool-${index}-reasoning`,
            label: t('field.reasoning.label'),
            hint: effortMissing ? t('field.reasoning.hintReset', { effort: tier.reasoningEffort }) : t('pool.tier.reasoningHint'),
            value: tier.reasoningEffort,
            disabled: readonly || (efforts.length === 0 && tier.reasoningEffort === ''),
            onChange: value => editPoolTier(index, { reasoningEffort: value }),
          },
            h('option', { value: '' }, model?.reasoning?.defaultEffort
              ? t('field.reasoning.defaultNamed', { name: effortLabel(model.reasoning, model.reasoning.defaultEffort) })
              : t('field.reasoning.default')),
            ...efforts.map(effort => h('option', { key: effort.id, value: effort.id }, effort.name || effort.id)),
            ...(effortUnlisted
              ? [h('option', { key: `missing-${tier.reasoningEffort}`, value: tier.reasoningEffort },
                effortMissing ? t('field.reasoning.missing', { id: tier.reasoningEffort }) : tier.reasoningEffort)]
              : [])),
          h(NumberField, {
            id: `mp-worker-pool-${index}-weight`,
            label: t('pool.tier.weightLabel'),
            hint: t('pool.tier.weightHint', { max: MAX_POOL_WEIGHT }),
            value: tier.weight,
            min: 0,
            max: MAX_POOL_WEIGHT,
            step: 1,
            disabled: readonly,
            onChange: value => editPoolTier(index, { weight: value }),
          }))
      }

      const save = async () => {
        setNotice(null)
        if (catalog.status === 'loading') {
          setNotice({ kind: 'error', text: t('notice.catalogLoading') })
          return
        }
        if (catalog.status === 'error' && !confirmWithoutCatalog) {
          setConfirmWithoutCatalog(true)
          setNotice({ kind: 'warn', text: t('notice.catalogErrorConfirm') })
          return
        }
        if (catalog.status === 'ready') {
          const effortError = validateDraftEfforts(draft, catalog.groups, t)
          if (effortError) {
            setNotice({ kind: 'error', text: effortError })
            return
          }
        }
        let ops
        try {
          ops = operations(draft, baseDraft, t)
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
          return
        }
        setBusy(true)
        setConfirmWithoutCatalog(false)
        try {
          const targetRevision = draftRevision !== undefined ? draftRevision : snapshot.revision
          const accepted = await form.mutate(ops, targetRevision)
          const next = typeof form.getSnapshot === 'function' ? form.getSnapshot() : form.state
          if (accepted) {
            setNotice({ kind: 'ok', text: t('notice.saved') })
            if (next && (typeof form.getSnapshot === 'function' || next !== snapshot)) {
              const nextDraft = toDraft(next.value)
              pendingSyncRef.current = null
              setDraft(nextDraft)
              setBaseDraft(nextDraft)
              setDraftRevision(next.revision)
            } else {
              pendingSyncRef.current = null
              setBaseDraft(draft)
            }
          } else {
            setNotice({ kind: 'conflict', text: t('notice.conflict') })
            if (next && (typeof form.getSnapshot === 'function' || next !== snapshot)) {
              const nextBase = toDraft(next.value)
              pendingSyncRef.current = null
              setBaseDraft(nextBase)
              setDraftRevision(next.revision)
            } else {
              pendingSyncRef.current = 'conflict'
            }
          }
        } catch (error) {
          setNotice({ kind: 'error', text: String(error && error.message ? error.message : error) })
        } finally {
          setBusy(false)
        }
      }

      const reset = () => {
        const fresh = toDraft(snapshot.value)
        pendingSyncRef.current = null
        setNotice(null)
        setConfirmWithoutCatalog(false)
        setDraft(fresh)
        setBaseDraft(fresh)
        setDraftRevision(snapshot.revision)
      }

      const catalogMessage = catalog.status === 'loading'
        ? t('catalog.loading')
        : catalog.status === 'error'
          ? (catalog.groups.length > 0 ? t('catalog.errorWithCache') : t('catalog.error'))
          : catalog.failures.length > 0
            ? t('catalog.partial', { count: catalog.failures.length })
            : t('catalog.ready', { count: catalog.groups.length })

      const saveDisabled = readonly || !dirty || catalog.status === 'loading'
      const saveLabel = busy
        ? t('actions.saving')
        : (catalog.status === 'error' && confirmWithoutCatalog ? t('actions.saveAnyway') : t('actions.save'))
      const statusText = externalChanged
        ? t('status.externalChanged')
        : dirty
          ? t('status.dirty')
          : t('status.synced')

      const renderNotice = () => {
        if (!notice) return null
        if (notice.kind === 'conflict') {
          return h('div', { style: S.conflictNotice, role: 'alert' },
            h('span', { style: S.error }, notice.text),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: { ...S.buttonCompact, ...(!saveDisabled ? S.buttonPrimary : {}) },
              disabled: saveDisabled,
              onClick: save,
            }, t('actions.applyAgain')))
        }
        return h('p', {
          style: notice.kind === 'ok' ? S.ok : notice.kind === 'warn' ? S.warnNotice : S.error,
          role: notice.kind === 'ok' ? 'status' : 'alert',
          'aria-live': notice.kind === 'ok' ? 'polite' : undefined,
        }, notice.text)
      }

      const showTopBar = dirty || notice?.kind === 'conflict'

      return h('div', { style: S.wrap, 'aria-busy': busy },
        h('p', { style: S.note }, t('form.intro')),
        showTopBar
          ? h('div', { style: S.stickyBar, 'data-mission-unsaved-bar': '', role: 'region', 'aria-label': t('status.dirty') },
            h('div', { style: S.actions },
              h('span', { style: S.note, role: 'status', 'aria-live': 'polite' }, statusText),
              h('span', { style: { flex: '1 1 auto' } }),
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: { ...S.button, ...(!saveDisabled ? S.buttonPrimary : {}) },
                disabled: saveDisabled,
                onClick: save,
              }, saveLabel),
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.button,
                disabled: readonly || !dirty,
                onClick: reset,
              }, t('actions.reset'))),
            renderNotice())
          : null,
        h('div', { style: S.row },
          h('span', {
            style: catalog.status === 'error' ? S.error : S.note,
            role: catalog.status === 'error' ? 'alert' : 'status',
            'aria-live': catalog.status === 'error' ? undefined : 'polite',
          }, catalogMessage),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.button,
            disabled: catalog.status === 'loading',
            onClick: catalog.reload,
          }, t('catalog.reload'))),
        ...ROLES.map(role => h(RoleSection, {
          key: role,
          role,
          draft,
          catalog,
          disabled: readonly || (role === 'worker' && poolActive),
          onProvider,
          onModel,
          onEffort,
          note: role === 'worker' && poolActive
            ? t('pool.overridesWorker')
            : effectiveInheritedRouteText(role, draft, t),
          t,
        })),
        h('section', { style: S.section, key: 'validatorMode' },
          h('p', { style: S.title }, t('validatorMode.title')),
          h(Choice, {
            id: 'mp-validator-mode',
            label: t('validatorMode.label'),
            hint: t('validatorMode.hint'),
            value: draft.validatorMode,
            disabled: readonly,
            onChange: value => stageEdit(current => ({ ...current, validatorMode: value })),
          },
            h('option', { value: 'dual' }, t('validatorMode.dual')),
            h('option', { value: 'single' }, t('validatorMode.single'))),
          draft.validatorMode === 'dual'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              h('p', { style: S.note }, t('validatorMode.overrides')),
              h(RoleSection, {
                role: 'scrutinyValidator',
                draft,
                catalog,
                disabled: readonly,
                onProvider,
                onModel,
                onEffort,
                note: effectiveInheritedRouteText('scrutinyValidator', draft, t),
                t,
              }),
              h(RoleSection, {
                role: 'userTestingValidator',
                draft,
                catalog,
                disabled: readonly,
                onProvider,
                onModel,
                onEffort,
                note: effectiveInheritedRouteText('userTestingValidator', draft, t),
                t,
              }))
            : null),
        h('section', { style: S.section, key: 'workerPool' },
          h('p', { style: S.title }, t('pool.title')),
          h('p', { style: S.note }, t('pool.hint')),
          h(Choice, {
            id: 'mp-worker-pool-mode',
            label: t('pool.mode.label'),
            hint: t('pool.mode.hint'),
            value: draft.workerPoolMode,
            disabled: readonly,
            onChange: value => stageEdit(current => ({ ...current, workerPoolMode: value })),
          },
            h('option', { value: 'weighted' }, t('pool.mode.weighted')),
            h('option', { value: 'priority' }, t('pool.mode.priority'))),
          pool.length === 0
            ? h('p', { style: S.note }, t('pool.empty'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              ...pool.map(renderPoolTier)),
          h('p', { style: S.note, 'aria-live': 'polite' }, t('pool.preview', {
            count: previewWorkers,
            allocation: poolPreview(draft, previewWorkers, t),
          })),
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              className: 'mp-control',
              id: 'mp-worker-pool-add',
              style: S.buttonCompact,
              disabled: readonly || pool.length >= MAX_POOL_TIERS,
              onClick: addPoolTier,
            }, t('pool.add')))),
        ...validatorCollisions(draft, t).map((message, index) => h('p', {
          key: `validator-collision-${index}`,
          style: S.warnNotice,
          role: 'status',
          'aria-live': 'polite',
          'data-mission-validator-collision': '',
        }, message)),
        h('section', { style: S.section, key: 'maxWorkers' },
          h('p', { style: S.title }, t('workers.title')),
          h(Choice, {
            id: 'mp-max-workers',
            label: t('workers.label'),
            hint: t('workers.hint'),
            value: draft.maxWorkers,
            disabled: readonly,
            onChange: value => stageEdit(current => ({ ...current, maxWorkers: value })),
          }, ...[1, 2, 3, 4, 5, 6, 7, 8].map(count => h('option', { key: count, value: String(count) }, String(count))))),
        h('section', { style: S.section, key: 'validationBudget' },
          h('p', { style: S.title }, t('budget.title')),
          h(NumberField, {
            id: 'mp-max-validation-rounds',
            label: t('budget.maxRounds.label'),
            hint: t('budget.maxRounds.hint'),
            value: draft.maxValidationRounds,
            min: MIN_VALIDATION_ROUNDS,
            max: MAX_VALIDATION_ROUNDS,
            step: 1,
            disabled: readonly,
            onChange: value => stageEdit(current => ({ ...current, maxValidationRounds: value })),
          }),
          h(Choice, {
            id: 'mp-validation-budget-scope',
            label: t('budget.scope.label'),
            hint: t('budget.scope.hint'),
            value: draft.validationBudgetScope,
            disabled: readonly,
            onChange: value => stageEdit(current => ({ ...current, validationBudgetScope: value })),
          },
            h('option', { value: 'milestone' }, t('budget.scope.milestone')),
            h('option', { value: 'mission' }, t('budget.scope.mission'))),
          h('p', { style: S.note, 'aria-live': 'polite' },
            draft.validationBudgetScope === 'mission'
              ? t('budget.scope.summaryMission', { max: String(parseStrictInt(draft.maxValidationRounds) || DEFAULTS.maxValidationRounds) })
              : t('budget.scope.summary', { max: String(parseStrictInt(draft.maxValidationRounds) || DEFAULTS.maxValidationRounds) })),
          h('p', { style: S.title, marginTop: '6px' }, t('policy.title')),
          h(PolicyBanner, { policy, t }),
          h(CheckboxField, {
            id: 'mp-enforce-model-policy',
            label: t('policy.enforce.label'),
            hint: `${t('policy.enforce.hint')} ${draft.enforceSessionModelPolicy ? t('policy.enforce.on') : t('policy.enforce.off')}`,
            checked: draft.enforceSessionModelPolicy,
            disabled: readonly,
            onChange: checked => stageEdit(current => ({ ...current, enforceSessionModelPolicy: checked })),
          })),
        h('section', { style: S.section, key: 'advanced' },
          h('button', {
            type: 'button',
            id: 'mp-advanced-toggle',
            className: 'mp-control',
            style: S.disclosure,
            'aria-expanded': advancedOpen,
            'aria-controls': advancedOpen ? advancedPanelId : undefined,
            onClick: () => setAdvancedOpen(open => !open),
          },
            h('span', null, t('advanced.toggle')),
            h('span', { 'aria-hidden': true }, advancedOpen ? '▾' : '▸')),
          h('p', { style: S.note }, t('advanced.hint')),
          advancedOpen ? h('div', { id: advancedPanelId, style: { display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '4px' } },
            h(NumberField, {
              id: 'mp-worker-timeout-ms',
              label: t('advanced.workerTimeoutMs.label'),
              hint: t('advanced.workerTimeoutMs.hint'),
              value: draft.workerTimeoutMs,
              min: 0,
              max: MAX_TIMEOUT_MS,
              step: 1000,
              disabled: readonly,
              onChange: value => stageEdit(current => ({ ...current, workerTimeoutMs: value })),
            }),
            h(NumberField, {
              id: 'mp-validator-timeout-ms',
              label: t('advanced.validatorTimeoutMs.label'),
              hint: t('advanced.validatorTimeoutMs.hint'),
              value: draft.validatorTimeoutMs,
              min: 0,
              max: MAX_TIMEOUT_MS,
              step: 1000,
              disabled: readonly,
              onChange: value => stageEdit(current => ({ ...current, validatorTimeoutMs: value })),
            }),
            h(NumberField, {
              id: 'mp-review-timeout-ms',
              label: t('advanced.reviewTimeoutMs.label'),
              hint: t('advanced.reviewTimeoutMs.hint'),
              value: draft.reviewTimeoutMs,
              min: 0,
              max: MAX_REVIEW_TIMEOUT_MS,
              step: 1000,
              disabled: readonly,
              onChange: value => stageEdit(current => ({ ...current, reviewTimeoutMs: value })),
            }),
            h(NumberField, {
              id: 'mp-dispose-grace-ms',
              label: t('advanced.disposeGraceMs.label'),
              hint: t('advanced.disposeGraceMs.hint'),
              value: draft.disposeGraceMs,
              min: MIN_DISPOSE_GRACE_MS,
              max: MAX_DISPOSE_GRACE_MS,
              step: 1000,
              disabled: readonly,
              onChange: value => stageEdit(current => ({ ...current, disposeGraceMs: value })),
            }),
            h(CheckboxField, {
              id: 'mp-auto-enable-teams',
              label: t('advanced.autoEnableTeams.label'),
              hint: t('advanced.autoEnableTeams.hint'),
              checked: draft.autoEnableTeams,
              disabled: readonly,
              onChange: checked => stageEdit(current => ({ ...current, autoEnableTeams: checked })),
            }),
            h(NumberField, {
              id: 'mp-state-ttl-days',
              label: t('advanced.stateTtlDays.label'),
              hint: t('advanced.stateTtlDays.hint'),
              value: draft.stateTtlDays,
              min: 0,
              max: MAX_STATE_TTL_DAYS,
              step: 1,
              disabled: readonly,
              onChange: value => stageEdit(current => ({ ...current, stateTtlDays: value })),
            })) : null),
        h('div', { style: S.actions },
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: { ...S.button, ...(!saveDisabled ? S.buttonPrimary : {}) },
            disabled: saveDisabled,
            onClick: save,
          }, saveLabel),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.button,
            disabled: readonly || !dirty,
            onClick: reset,
          }, t('actions.reset')),
          h('span', { style: S.note, role: 'status', 'aria-live': 'polite' }, statusText)),
        !showTopBar ? renderNotice() : null,
        h('p', { style: S.note }, t('form.footer')))
    }

    function Summary({ ctx, t: propT }) {
      const t = useMissionT(ctx, propT)
      return h('span', null, t('summary'))
    }

    function missionPhaseText(mission, t) {
      if (!mission) return ''
      if (mission.stoppingUnconfirmed) return t('phase.stopping')
      if (mission.paused) return t('phase.paused')
      const key = `phase.${mission.phase}`
      return DICT_EN[key] ? t(key) : String(mission.phase || '')
    }

    function missionTaskStats(mission) {
      const tasks = Array.isArray(mission?.tasks) ? mission.tasks : []
      let done = 0
      for (const task of tasks) {
        if (task?.status === 'completed') done += 1
      }
      return { done, total: tasks.length, tasks }
    }

    function phasePillStyle(mission) {
      if (!mission) return S.pill
      if (mission.stoppingUnconfirmed || mission.paused) return { ...S.pill, ...S.pillWarn }
      if (mission.phase === 'completed') return { ...S.pill, ...S.pillSuccess }
      return { ...S.pill, ...S.pillActive }
    }

    function verdictPillStyle(verdict) {
      if (verdict === 'PASS' || verdict === 'PASS_WITH_NOTES') return { ...S.pill, ...S.pillSuccess }
      if (verdict === 'RETRY') return { ...S.pill, ...S.pillWarn }
      if (verdict === 'ERROR') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function formatWireDuration(value) {
      const ms = Number(value)
      if (!Number.isFinite(ms) || ms < 0) return null
      const totalSeconds = Math.round(ms / 1000)
      if (totalSeconds < 60) return `${totalSeconds}s`
      const minutes = Math.floor(totalSeconds / 60)
      const seconds = totalSeconds % 60
      if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`
      const hours = Math.floor(minutes / 60)
      return `${hours}h ${minutes % 60}m`
    }

    function shortCommit(value) {
      const sha = String(value || '').trim()
      return sha ? sha.slice(0, 8) : null
    }

    function taskIntegrationBadge(task, t) {
      const status = task?.integrationStatus
      if (status === 'integrated') return { label: t('board.integrated'), style: { ...S.pill, ...S.pillSuccess } }
      if (status === 'conflict') {
        const count = Array.isArray(task?.conflictFiles) ? task.conflictFiles.length : 0
        return { label: t('board.conflictFiles', { count }), style: { ...S.pill, ...S.pillWarn }, title: (task.conflictFiles || []).join(', ') }
      }
      if (status === 'out_of_scope') {
        const count = Array.isArray(task?.scopeViolation?.violatingPaths) ? task.scopeViolation.violatingPaths.length : 0
        return { label: t('board.outOfScopeFiles', { count }), style: { ...S.pill, ...S.pillError }, title: (task?.scopeViolation?.violatingPaths || []).join(', ') }
      }
      return null
    }

    const setTimer = typeof setTimeout === 'function'
      ? setTimeout
      : (typeof window?.setTimeout === 'function' ? window.setTimeout.bind(window) : null)
    const clearTimer = typeof clearTimeout === 'function'
      ? clearTimeout
      : (typeof window?.clearTimeout === 'function' ? window.clearTimeout.bind(window) : null)
    const setTickInterval = typeof setInterval === 'function'
      ? setInterval
      : (typeof window?.setInterval === 'function' ? window.setInterval.bind(window) : null)
    const clearTickInterval = typeof clearInterval === 'function'
      ? clearInterval
      : (typeof window?.clearInterval === 'function' ? window.clearInterval.bind(window) : null)

    function isMissionRunning(mission) {
      if (!mission || mission.phase === 'completed') return false
      return Number(mission.runningWorkers ?? 0) > 0 || Number(mission.runningValidators ?? 0) > 0
    }

    function useLiveTick(active) {
      const [tick, setTick] = React.useState(0)
      React.useEffect(() => {
        if (!active || !setTickInterval) return undefined
        const handle = setTickInterval(() => {
          setTick(count => count + 1)
        }, 1000)
        return () => {
          if (clearTickInterval) clearTickInterval(handle)
        }
      }, [active])
      return tick
    }

    function resolveTaskDurationMs(task, nowMs = Date.now()) {
      if (!task || typeof task !== 'object') return null
      const finishedTask = task.status === 'completed' || task.status === 'failed'
      if (!finishedTask && typeof task.startedAt === 'number' && Number.isFinite(task.startedAt)) {
        if (task.finishedAt === null
          || task.finishedAt === undefined
          || (task.status === 'in_progress' && task.startedAt > 0 && task.finishedAt === 0)) {
          return Math.max(0, nowMs - task.startedAt)
        }
      }
      return task.durationMs
    }

    function taskStatusStyle(status) {
      if (status === 'in_progress') return { ...S.pill, ...S.pillActive }
      if (status === 'completed') return { ...S.pill, ...S.pillSuccess }
      if (status === 'failed') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function isProblemTask(task) {
      if (!task || typeof task !== 'object') return false
      return task.status === 'failed'
        || task.integrationStatus === 'failed'
        || task.integrationStatus === 'conflict'
        || task.integrationStatus === 'out_of_scope'
    }

    function filterMissionTasks(tasks, filter) {
      const list = Array.isArray(tasks) ? tasks : []
      if (filter === 'running') return list.filter(task => task?.status === 'in_progress')
      if (filter === 'problems') return list.filter(isProblemTask)
      return list
    }

    function taskSecondaryText(task, t) {
      if (!task || typeof task !== 'object') return null
      const parts = []
      if (Array.isArray(task.blockedBy) && task.blockedBy.length > 0) {
        const ids = task.blockedBy.map(id => String(id ?? '').trim()).filter(Boolean)
        if (ids.length > 0) parts.push(t('board.taskWaiting', { ids: ids.join(', ') }))
      }
      if (task.origin === 'fix') {
        const assertions = Array.isArray(task.fixForAssertions)
          ? task.fixForAssertions.map(id => String(id ?? '').trim()).filter(Boolean)
          : []
        parts.push(assertions.length > 0
          ? t('board.taskOriginFixFor', { assertions: assertions.join(', ') })
          : t('board.taskOriginFix'))
      }
      return parts.length > 0 ? parts.join(' · ') : null
    }

    function milestoneStatusStyle(status) {
      if (status === 'validated') return { ...S.pill, ...S.pillSuccess }
      if (status === 'failed') return { ...S.pill, ...S.pillError }
      if (status === 'active') return { ...S.pill, ...S.pillActive }
      return S.pill
    }

    function assertionStatusStyle(status) {
      if (status === 'pass') return { ...S.pill, ...S.pillSuccess }
      if (status === 'fail' || status === 'blocked') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function statusDotColor(mission) {
      if (!mission) return 'var(--dsw-alias-state-idle-primary)'
      if (mission.stoppingUnconfirmed || mission.paused) return 'var(--dsw-alias-state-warn-primary)'
      if (mission.phase === 'completed') return 'var(--dsw-alias-state-done-primary)'
      return 'var(--dsw-alias-state-business-primary)'
    }

    function resolveRemoteCommands(ctx) {
      const direct = readService(ctx, 'remote.commands')
      if (typeof direct?.execute === 'function') return direct
      try {
        const commands = ctx?.remote?.commands
        if (typeof commands?.execute === 'function') return commands
      } catch {
        // Cordis throws `cannot get property "remote.commands" without inject` on un-injected proxies.
      }
      const remote = readService(ctx, 'remote')
      if (typeof remote?.commands?.execute === 'function') return remote.commands
      return undefined
    }

    async function executeMissionCommand(ctx, sessionId, line) {
      if (typeof sessionId !== 'string' || !sessionId) {
        return { ok: false, message: 'session unavailable' }
      }
      const commands = resolveRemoteCommands(ctx)
      if (typeof commands?.execute !== 'function') {
        return { ok: false, message: 'remote.commands.execute unavailable' }
      }
      try {
        const result = await commands.execute(sessionId, line, [])
        if (result && result.ok === false) {
          return { ok: false, message: result.error?.message || result.error?.code || 'command failed' }
        }
        return { ok: true, value: result?.value }
      } catch (error) {
        return { ok: false, message: error?.message || String(error) }
      }
    }

    function missionArtifactAddress(sessionId, kind, name = '') {
      if (!sessionId || !ARTIFACT_KINDS.includes(kind)) return null
      const tail = kind === 'report'
        ? `/${encodeURIComponent(name)}`
        : ''
      return `dsh-resource://${ARTIFACT_PROTOCOL}/${encodeURIComponent(sessionId)}/${kind}${tail}`
    }

    function parseMissionArtifactAddress(address) {
      const prefix = `dsh-resource://${ARTIFACT_PROTOCOL}/`
      if (typeof address !== 'string' || !address.startsWith(prefix)) return null
      const parts = address.slice(prefix.length).split('/')
      if (parts.length < 2 || parts.length > 3 || parts.some(part => !part)) return null
      const [rawSession, kind, rawName] = parts
      if (!ARTIFACT_KINDS.includes(kind)) return null
      if (kind !== 'report' && rawName !== undefined) return null
      try {
        const sessionId = decodeURIComponent(rawSession)
        const name = rawName !== undefined ? decodeURIComponent(rawName) : null
        if (!sessionId) return null
        if (kind === 'report') {
          if (!name || name.includes('..') || !/^(?:candidate|validator|worker)-[A-Za-z0-9._-]{1,160}\.md$/.test(name)) {
            return null
          }
        }
        return { sessionId, kind, name }
      } catch {
        return null
      }
    }

    function openMissionArtifact(ctx, sessionId, kind, name, tabInfo) {
      const address = missionArtifactAddress(sessionId, kind, name)
      if (!address) return false
      try {
        const actions = typeof tabInfo?.tab?.actions?.openResource === 'function'
          ? tabInfo.tab.actions
          : null
        if (actions) {
          actions.openResource(address, { preferNewPane: true })
          return true
        }
        const sidebarRight = readService(ctx, 'sidebarRight')
        if (typeof sidebarRight?.openResource === 'function') {
          sidebarRight.openResource(address, { preferNewPane: true })
          return true
        }
      } catch {
        return false
      }
      return false
    }

    function openMissionBoard(ctx, sessionId) {
      const sidebarRight = readService(ctx, 'sidebarRight')
      if (!sidebarRight) return false
      if (sidebarRight.mounted !== undefined) {
        const mountedId = typeof sidebarRight.mounted?.getSnapshot === 'function'
          ? sidebarRight.mounted.getSnapshot()
          : sidebarRight.mounted
        if (!mountedId || (sessionId && mountedId !== sessionId)) {
          return false
        }
      }
      try {
        if (typeof sidebarRight.commandTarget === 'function' && typeof sidebarRight.openTabFromTarget === 'function') {
          const target = sidebarRight.commandTarget(null)
          if (target) {
            sidebarRight.openTabFromTarget(BOARD_TAB_KIND, target)
            return true
          }
        }
        if (typeof sidebarRight.openTab === 'function') {
          sidebarRight.openTab(BOARD_TAB_KIND)
          return true
        }
      } catch {
        return false
      }
      return false
    }

    function nonNegInt(value, fallback = 0) {
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback
    }

    function posInt(value, fallback = 1) {
      return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback
    }

    function useRescueConfirm(mission) {
      const [confirmUntil, setConfirmUntil] = React.useState(0)
      const timerRef = React.useRef(null)
      const runningWorkers = Number(mission?.runningWorkers ?? 0)
      const runningValidators = Number(mission?.runningValidators ?? 0)
      const stoppingCount = typeof mission?.stoppingUnconfirmed === 'boolean'
        ? (mission.stoppingUnconfirmed ? 1 : 0)
        : Number(mission?.stoppingUnconfirmed ?? 0)
      const needsConfirm = Boolean(mission) && stoppingCount === 0 && (runningWorkers > 0 || runningValidators > 0)

      const clear = React.useCallback(() => {
        if (timerRef.current !== null) {
          if (clearTimer) clearTimer(timerRef.current)
          timerRef.current = null
        }
        setConfirmUntil(0)
      }, [])

      React.useEffect(() => clear, [clear, mission?.id])

      const armed = needsConfirm && confirmUntil > Date.now()

      const trigger = runRescue => {
        if (!needsConfirm || confirmUntil > Date.now()) {
          clear()
          runRescue()
          return
        }
        if (timerRef.current !== null && clearTimer) clearTimer(timerRef.current)
        setConfirmUntil(Date.now() + 5_000)
        if (setTimer) {
          timerRef.current = setTimer(() => {
            timerRef.current = null
            setConfirmUntil(0)
          }, 5_000)
        }
      }

      return { needsConfirm, armed, clear, trigger }
    }

    function validationMeta(mission, t) {
      const vb = mission?.validationBudget && typeof mission.validationBudget === 'object'
        ? mission.validationBudget
        : null
      const roundsUsed = nonNegInt(mission?.roundsUsed, nonNegInt(vb?.rounds, 0))
      const attemptsRun = nonNegInt(mission?.attemptsRun, nonNegInt(vb?.used, 0))
      const maxValidationRounds = posInt(vb?.maxRounds, posInt(mission?.maxValidationRounds, DEFAULTS.maxValidationRounds))
      const budgetScope = vb?.scope === 'mission' ? 'mission' : 'milestone'
      const scopeLabel = budgetScope === 'mission' ? t('dock.budgetScopeMission') : t('dock.budgetScopeMilestone')
      const failedAttempts = Math.max(0, attemptsRun - roundsUsed)
      const hasAttemptMismatch = attemptsRun > roundsUsed

      const hasActiveBucket = budgetScope === 'milestone' && vb !== null && (
        typeof vb.activeUsed === 'number'
        || typeof vb.activeMax === 'number'
        || typeof vb.activeRounds === 'number'
        || typeof vb.activeAttempts === 'number'
        || typeof vb.activeExhausted === 'boolean'
      )

      const activeRounds = hasActiveBucket ? nonNegInt(vb.activeRounds, 0) : roundsUsed
      const activeAttempts = hasActiveBucket ? nonNegInt(vb.activeAttempts, 0) : attemptsRun
      const activeUsed = hasActiveBucket
        ? nonNegInt(vb.activeUsed, Math.max(activeAttempts, activeRounds))
        : roundsUsed
      const activeMax = hasActiveBucket
        ? posInt(vb.activeMax, maxValidationRounds)
        : maxValidationRounds
      const activeExhausted = hasActiveBucket
        ? (vb.activeExhausted === true || activeUsed >= activeMax)
        : (attemptsRun >= maxValidationRounds || roundsUsed >= maxValidationRounds)

      const displayUsed = budgetScope === 'milestone' ? activeUsed : roundsUsed
      const displayMax = budgetScope === 'milestone' ? activeMax : maxValidationRounds
      const validationLabel = `${t('dock.validation', { used: displayUsed, max: displayMax })} · ${scopeLabel}`

      const targetLabel = vb?.activeCumulative
        ? t('dock.budgetTargetFinal')
        : (typeof vb?.activeMilestoneId === 'string' && vb.activeMilestoneId
          ? vb.activeMilestoneId
          : t('dock.budgetScopeMilestone'))

      const tooltip = budgetScope === 'milestone' && hasActiveBucket
        ? t('dock.validationMilestoneTooltip', {
          activeUsed,
          activeMax,
          target: targetLabel,
          used: roundsUsed,
          attempts: attemptsRun,
          failed: failedAttempts,
        })
        : (hasAttemptMismatch
          ? t('dock.validationTooltip', {
            used: roundsUsed,
            max: maxValidationRounds,
            attempts: attemptsRun,
            failed: failedAttempts,
          })
          : undefined)

      const attemptsTone = budgetScope === 'milestone'
        ? (activeExhausted ? S.pillError : S.pillWarn)
        : (attemptsRun >= maxValidationRounds ? S.pillError : S.pillWarn)

      return {
        roundsUsed,
        attemptsRun,
        maxValidationRounds,
        budgetScope,
        scopeLabel,
        activeUsed,
        activeMax,
        activeExhausted,
        validationLabel,
        failedAttempts,
        hasAttemptMismatch,
        tooltip,
        attemptsLabel: hasAttemptMismatch
          ? t('dock.validationAttempts', { attempts: attemptsRun, failed: failedAttempts, max: maxValidationRounds })
          : null,
        attemptsTone,
      }
    }

    function MissionDock({ ctx, sessionId, useProjection, missionFace, sessions, onRunCommand, onOpenBoard, t: propT }) {
      const t = useMissionT(ctx, propT)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      const [pending, setPending] = React.useState(false)
      const [actionError, setActionError] = React.useState(null)
      const [expanded, setExpanded] = React.useState(false)
      const [dismissedMissionId, setDismissedMissionId] = React.useState(null)
      const rescue = useRescueConfirm(mission)
      const detailsPanelId = usePanelId('mp-dock-details', sessionId)
      useLiveTick(isMissionRunning(mission))

      if (!mission) return null

      const run = async line => {
        if (pending) return
        setPending(true)
        setActionError(null)
        try {
          const res = onRunCommand
            ? await onRunCommand(line)
            : await executeMissionCommand(ctx, sessionId, line)
          if (res && res.ok === false) setActionError(res.message || 'Command failed')
        } catch (error) {
          setActionError(error?.message || String(error))
        } finally {
          setPending(false)
        }
      }

      const openBoard = () => {
        rescue.clear()
        if (typeof onOpenBoard === 'function') {
          const maybe = onOpenBoard()
          if (maybe && typeof maybe.then === 'function') {
            void maybe.then(res => {
              if (res && res.ok === false) setActionError(res.message || 'Command failed')
            }).catch(error => {
              setActionError(error?.message || String(error))
            })
          }
          return
        }
        if (!openMissionBoard(ctx, sessionId)) {
          void run('/mission board')
        }
      }

      const titleText = mission.title || mission.objective || mission.id

      if (mission.phase === 'completed') {
        const hasCompletedSummary = Boolean(mission.integration?.branch || mission.finalSummary)
        if (!hasCompletedSummary || dismissedMissionId === mission.id) return null
        return h('div', {
          style: S.dock,
          'data-mission-dock': 'completed',
          role: 'region',
          'aria-label': t('dock.aria'),
          'aria-busy': pending,
        },
          h('div', { style: S.dockHeader },
            h('div', { style: S.dockMain },
              h('span', { style: { ...phasePillStyle(mission), ...S.dockPill }, role: 'status', 'aria-live': 'polite' }, missionPhaseText(mission, t)),
              h('span', { style: S.dockTitle, title: mission.finalSummary || mission.objective || mission.title || '' }, titleText),
              mission.lastValidation?.verdict
                ? h('span', { style: { ...verdictPillStyle(mission.lastValidation.verdict), ...S.dockPill } },
                  mission.lastValidation.verdict)
                : null),
            h('div', { style: S.dockActions },
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.dockBtn,
                disabled: pending,
                onClick: openBoard,
              }, t('dock.board')),
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.dockToggle,
                'aria-label': t('dock.dismiss'),
                title: t('dock.dismiss'),
                onClick: () => { setDismissedMissionId(mission.id) },
              }, '×'))),
          actionError ? h('p', { style: S.dockError, role: 'alert', 'data-mission-dock-error': '' }, actionError) : null)
      }

      const { done, total, tasks } = missionTaskStats(mission)
      const runningWorkers = Number(mission.runningWorkers ?? 0)
      const maxWorkers = Number(mission.maxWorkers ?? DEFAULTS.maxWorkers)
      const runningValidators = Number(mission.runningValidators ?? 0)
      const nowMs = Date.now()
      const val = validationMeta(mission, t)
      const keptCount = Number(mission.keptWorktreesCount ?? 0)
      const objectiveText = mission.objective && mission.objective !== titleText ? mission.objective : ''
      const previewTasks = tasks.length > 0
        ? [
            ...tasks.filter(task => task?.status !== 'completed'),
            ...tasks.filter(task => task?.status === 'completed'),
          ].slice(0, 5)
        : []
      const hasDetails = Boolean(
        titleText
        || objectiveText
        || mission.lastValidation?.summary
        || mission.stoppingUnconfirmed
        || keptCount > 0
        || previewTasks.length > 0,
      )
      const detailsOpen = expanded && hasDetails

      return h('div', {
        style: S.dock,
        'data-mission-dock': '',
        role: 'region',
        'aria-label': t('dock.aria'),
        'aria-busy': pending,
      },
        h('div', { style: S.dockHeader },
          h('div', { style: S.dockMain },
            h('span', { style: { ...phasePillStyle(mission), ...S.dockPill }, role: 'status', 'aria-live': 'polite' }, missionPhaseText(mission, t)),
            h('span', { style: S.dockTitle, title: mission.objective || mission.title || '' }, titleText),
            mission.lastValidation?.verdict
              ? h('span', { style: { ...verdictPillStyle(mission.lastValidation.verdict), ...S.dockPill } },
                mission.lastValidation.verdict)
              : null),
          h('div', { style: S.dockActions },
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: mission.paused ? { ...S.dockBtn, ...S.dockBtnAccent } : S.dockBtn,
              disabled: pending,
              onClick: () => {
                rescue.clear()
                void run(mission.paused ? '/mission resume' : '/mission pause')
              },
            }, mission.paused ? t('dock.resume') : t('dock.pause')),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.dockBtn,
              disabled: pending,
              'aria-pressed': rescue.armed,
              onClick: () => { rescue.trigger(() => { void run('/mission rescue') }) },
            }, rescue.armed ? t('dock.rescueConfirm') : t('dock.rescue')),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.dockBtn,
              disabled: pending,
              onClick: openBoard,
            }, t('dock.board')),
            hasDetails
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.dockToggle,
                'data-mission-dock-toggle': '',
                'aria-expanded': detailsOpen,
                'aria-controls': detailsOpen ? detailsPanelId : undefined,
                'aria-label': detailsOpen ? t('dock.collapse') : t('dock.expand'),
                title: detailsOpen ? t('dock.collapse') : t('dock.expand'),
                onClick: () => {
                  rescue.clear()
                  setExpanded(open => !open)
                },
              }, detailsOpen ? '▾' : '▸')
              : null)),
        h('div', { style: S.dockMeta },
          h('span', { style: { ...S.pill, ...S.dockPill } }, t('dock.tasks', { done, total })),
          h('span', { style: { ...S.pill, ...S.dockPill } }, t('dock.workers', { running: runningWorkers, max: maxWorkers })),
          runningValidators > 0
            ? h('span', { style: { ...S.pill, ...S.pillActive, ...S.dockPill } }, t('dock.validators', { running: runningValidators }))
            : null,
          h('span', { style: { ...S.pill, ...S.dockPill }, title: val.tooltip }, val.validationLabel),
          val.hasAttemptMismatch
            ? h('span', {
              style: { ...S.pill, ...val.attemptsTone, ...S.dockPill },
              'data-mission-validation-attempts': '',
              title: val.tooltip,
            }, val.attemptsLabel)
            : null,
          keptCount > 0
            ? h('span', { style: { ...S.pill, ...S.pillWarn, ...S.dockPill } }, t('board.keptWorktrees', { count: keptCount }))
            : null),
        actionError ? h('p', { style: S.dockError, role: 'alert', 'data-mission-dock-error': '' }, actionError) : null,
        detailsOpen
          ? h('div', { id: detailsPanelId, style: S.dockDetails, 'data-mission-dock-details': '' },
            titleText
              ? h('p', { style: { ...S.dockDetailText, fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, titleText)
              : null,
            objectiveText
              ? h('p', { style: S.dockDetailText }, `${t('dock.objective')}: ${objectiveText}`)
              : null,
            mission.lastValidation?.summary
              ? h('p', { style: S.dockDetailText }, `${t('dock.validationSummary')}: ${mission.lastValidation.summary}`)
              : null,
            mission.stoppingUnconfirmed
              ? h('p', { style: { ...S.warnNotice, padding: '4px 8px', fontSize: '11px' }, role: 'alert' }, t('board.stoppingWarning'))
              : null,
            previewTasks.length > 0
              ? h('ul', { style: S.dockTaskList },
                ...previewTasks.map(task => {
                  const duration = formatWireDuration(resolveTaskDurationMs(task, nowMs))
                  return h('li', { key: task.id, style: S.dockTaskItem },
                    h('span', { style: S.dockTaskSubject, title: `${task.id} — ${task.subject || ''}` },
                      `${task.id} — ${task.subject || ''}`),
                    h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 } },
                      duration ? h('span', { style: { ...S.pill, ...S.dockPill } }, duration) : null,
                      h('span', { style: { ...taskStatusStyle(task.status), ...S.dockPill } }, String(task.status || 'pending'))))
                }))
              : null)
          : null)
    }

    function formatArtifactTimestamp(value, localeId) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null
      try {
        return new Date(value).toLocaleTimeString(normalizeLocaleId(localeId) === 'vi' ? 'vi-VN' : 'en-US')
      } catch {
        return new Date(value).toLocaleTimeString()
      }
    }

    function formatArtifactText(kind, text) {
      const raw = String(text ?? '')
      if (kind !== 'tasks' || !raw) return raw
      try {
        return JSON.stringify(JSON.parse(raw), null, 2)
      } catch {
        return raw
      }
    }

    function formatArtifactTabTitleText(parsed, t) {
      if (!parsed) return t('artifact.tabTitle')
      if (parsed.name) return t('artifact.tabTitleReport', { kind: parsed.kind, name: parsed.name })
      return t('artifact.tabTitleKind', { kind: parsed.kind })
    }

    function MissionArtifactTab({ ctx, sessionId, useResource, useTabInfo, t: propT }) {
      const t = useMissionT(ctx, propT)
      const info = typeof useTabInfo === 'function' ? useTabInfo() : null
      const address = info?.tab?.navigation?.address ?? ''
      const parsed = parseMissionArtifactAddress(address)
      // Call the hook unconditionally: navigating between a valid and invalid
      // address must not change React's hook order.
      const resource = typeof useResource === 'function' ? useResource(address || '') : null
      const foreign = Boolean(parsed && sessionId && parsed.sessionId !== sessionId)
      const canReload = typeof info?.tab?.actions?.reload === 'function'
      const updatedTime = formatArtifactTimestamp(resource?.value?.updatedAt, activeLocaleOf(ctx))
      return h('div', { style: S.boardWrap, 'data-mission-artifact': foreign ? 'foreign' : (parsed?.kind ?? 'invalid') },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('p', { style: S.title }, formatArtifactTabTitleText(parsed, t)),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.buttonCompact,
            disabled: !canReload || resource?.status === 'loading',
            title: canReload ? t('artifact.refresh') : t('artifact.refreshUnavailable'),
            onClick: () => { info?.tab?.actions?.reload?.() },
          }, t('artifact.refresh'))),
        parsed
          ? h('div', { style: S.row },
            h('span', { style: S.note }, `${parsed.kind}${parsed.name ? ` · ${parsed.name}` : ''}`),
            updatedTime
              ? h('span', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('artifact.updatedAt', { time: updatedTime }))
              : null)
          : h('p', { style: S.error, role: 'alert' }, t('artifact.errorInvalid')),
        foreign
          ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
          : !resource ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
            : resource.status === 'loading'
              ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('artifact.loading'))
              : resource.status === 'none'
                ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
                : resource.status === 'failed'
                  ? h('p', { style: S.error, role: 'alert' }, t('artifact.failed', { message: resource.failure?.error?.message || '' }))
                  : !resource.value?.text
                    ? h('p', { style: S.note }, t('artifact.empty'))
                    : h('pre', {
                      role: 'region',
                      'aria-live': 'polite',
                      style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', fontFamily: 'monospace' },
                    }, formatArtifactText(parsed?.kind, resource.value.text)))
    }

    function MissionArtifactTabTitle({ ctx, useTabInfo, tab, address: propAddress, t: propT }) {
      const t = useMissionT(ctx, propT)
      const info = typeof useTabInfo === 'function' ? useTabInfo() : null
      const address = info?.tab?.navigation?.address ?? tab?.navigation?.address ?? propAddress ?? ''
      const parsed = parseMissionArtifactAddress(address)
      return h('span', null, formatArtifactTabTitleText(parsed, t))
    }

    function BoardSection({ id, sessionId, title, badge, open, onToggle, children }) {
      const panelId = usePanelId(`mp-board-section-${id}`, sessionId)
      const isOpen = Boolean(open)
      return h('section', { style: S.section, 'data-mission-board-section': id },
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.disclosure,
          'data-mission-board-toggle': id,
          'aria-expanded': isOpen,
          'aria-controls': isOpen ? panelId : undefined,
          onClick: onToggle,
        },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0, flexWrap: 'wrap' } },
            h('span', null, title),
            badge || null),
          h('span', { 'aria-hidden': true }, isOpen ? '▾' : '▸')),
        isOpen
          ? h('div', { id: panelId, style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, children)
          : null)
    }

    function MissionBoardTab({ ctx, sessionId, onOpenArtifact, useProjection, useTabInfo, missionFace, sessions, onRunCommand, t: propT }) {
      const t = useMissionT(ctx, propT)
      const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      const [pending, setPending] = React.useState(false)
      const [actionError, setActionError] = React.useState(null)
      const [taskFilter, setTaskFilter] = React.useState('all')
      const [sectionsOpen, setSectionsOpen] = React.useState(() => ({
        milestones: false,
        contract: false,
        artifacts: false,
        tasks: true,
        validation: true,
        validationHistory: false,
        integration: false,
      }))
      const rescue = useRescueConfirm(mission)
      useLiveTick(isMissionRunning(mission))

      const toggleSection = key => {
        rescue.clear()
        setSectionsOpen(current => ({ ...current, [key]: !current[key] }))
      }

      const run = async line => {
        if (pending) return
        setPending(true)
        setActionError(null)
        try {
          const res = onRunCommand
            ? await onRunCommand(line)
            : await executeMissionCommand(ctx, sessionId, line)
          if (res && res.ok === false) setActionError(res.message || 'Command failed')
        } catch (error) {
          setActionError(error?.message || String(error))
        } finally {
          setPending(false)
        }
      }

      const renderQuickActions = () => h('div', { style: S.row },
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.buttonCompact,
          disabled: pending,
          onClick: () => {
            rescue.clear()
            void run('/mission models')
          },
        }, t('board.quickModels')),
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.buttonCompact,
          disabled: pending,
          onClick: () => {
            rescue.clear()
            void run('/mission worktrees')
          },
        }, t('board.quickWorktrees')),
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.buttonCompact,
          disabled: pending,
          onClick: () => {
            rescue.clear()
            void run('/mission history')
          },
        }, t('board.quickHistory')))

      if (!mission) {
        return h('div', { style: S.boardWrap, 'data-mission-board': 'empty', 'aria-busy': pending },
          h('p', { style: S.title }, t('board.title')),
          h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('board.empty')),
          h('p', { style: S.note }, t('board.startGuide')),
          renderQuickActions(),
          actionError ? h('p', { style: S.error, role: 'alert' }, actionError) : null)
      }

      const { done, total, tasks } = missionTaskStats(mission)
      const runningWorkers = Number(mission.runningWorkers ?? 0)
      const maxWorkers = Number(mission.maxWorkers ?? DEFAULTS.maxWorkers)
      const runningValidators = Number(mission.runningValidators ?? 0)
      const val = validationMeta(mission, t)
      const keptCount = Number(mission.keptWorktreesCount ?? 0)
      const nowMs = Date.now()
      const milestones = Array.isArray(mission.milestones) ? mission.milestones : []
      const assertions = Array.isArray(mission.validationContract) ? mission.validationContract : []
      const validationHistory = Array.isArray(mission.validationHistory) ? mission.validationHistory : []
      const filteredTasks = filterMissionTasks(tasks, taskFilter)
      const blockers = Array.isArray(mission.lastValidation?.blockers)
        ? mission.lastValidation.blockers.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const notes = Array.isArray(mission.lastValidation?.notes)
        ? mission.lastValidation.notes.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const integrationBranch = typeof mission.integration?.branch === 'string' && mission.integration.branch.trim()
        ? mission.integration.branch.trim()
        : null
      const conflictIds = Array.isArray(mission.integration?.conflictTaskIds)
        ? mission.integration.conflictTaskIds.map(id => String(id ?? '').trim()).filter(Boolean)
        : []
      const outOfScopeIds = tasks
        .filter(task => task?.integrationStatus === 'out_of_scope' && task?.id)
        .map(task => String(task.id))

      return h('div', { style: S.boardWrap, 'data-mission-board': 'active', 'aria-busy': pending },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
          h('p', { style: { ...S.title, minWidth: 0, overflowWrap: 'anywhere' } }, mission.title || t('board.title')),
          h('span', { style: phasePillStyle(mission), role: 'status', 'aria-live': 'polite' }, missionPhaseText(mission, t))),
        mission.objective
          ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, `${t('board.objective')}: ${mission.objective}`)
          : null,
        h('div', { style: S.row },
          h('span', { style: S.pill }, t('dock.tasks', { done, total })),
          h('span', { style: S.pill }, t('dock.workers', { running: runningWorkers, max: maxWorkers })),
          runningValidators > 0
            ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('dock.validators', { running: runningValidators }))
            : null,
          h('span', { style: S.pill, title: val.tooltip }, val.validationLabel),
          val.hasAttemptMismatch
            ? h('span', {
              style: { ...S.pill, ...val.attemptsTone },
              'data-mission-validation-attempts': '',
              title: val.tooltip,
            }, val.attemptsLabel)
            : null),
        mission.stoppingUnconfirmed
          ? h('p', { style: S.warnNotice, role: 'alert' }, t('board.stoppingWarning'))
          : null,
        keptCount > 0
          ? h('p', { style: S.warnNotice, role: 'status', 'aria-live': 'polite' }, t('board.keptWorktrees', { count: keptCount }))
          : null,
        h('div', { style: S.row },
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.buttonCompact,
            disabled: pending,
            onClick: () => {
              rescue.clear()
              void run(mission.paused ? '/mission resume' : '/mission pause')
            },
          }, mission.paused ? t('dock.resume') : t('dock.pause')),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.buttonCompact,
            disabled: pending,
            'aria-pressed': rescue.armed || undefined,
            onClick: () => { rescue.trigger(() => { void run('/mission rescue') }) },
          }, rescue.armed ? t('dock.rescueConfirm') : t('dock.rescue')),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.buttonCompact,
            disabled: pending,
            onClick: () => {
              rescue.clear()
              void run('/mission status')
            },
          }, t('board.status'))),
        actionError ? h('p', { style: S.error, role: 'alert' }, actionError) : null,
        h(BoardSection, {
          id: 'milestones',
          sessionId,
          title: t('board.milestonesHeading', { count: milestones.length }),
          open: sectionsOpen.milestones,
          onToggle: () => toggleSection('milestones'),
        },
          milestones.length === 0
            ? h('p', { style: S.note }, t('board.noMilestones'))
            : h('ul', { style: S.taskList },
              ...milestones.map(milestone => {
                const msAttempts = typeof milestone.attempts === 'number'
                  && Number.isInteger(milestone.attempts)
                  && milestone.attempts >= 0
                  ? milestone.attempts
                  : 0
                const fallbackBudgetMax = typeof mission.validationBudget?.maxRounds === 'number'
                  && Number.isInteger(mission.validationBudget.maxRounds)
                  && mission.validationBudget.maxRounds >= 1
                  ? mission.validationBudget.maxRounds
                  : (typeof mission.maxValidationRounds === 'number'
                    && Number.isInteger(mission.maxValidationRounds)
                    && mission.maxValidationRounds >= 1
                    ? mission.maxValidationRounds
                    : null)
                const msMaxAttempts = typeof milestone.maxAttempts === 'number'
                  && Number.isInteger(milestone.maxAttempts)
                  && milestone.maxAttempts >= 1
                  ? milestone.maxAttempts
                  : fallbackBudgetMax
                return h('li', { key: milestone.id, style: S.taskCard },
                  h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                    h('strong', { style: { fontSize: '12px' }, title: milestone.title || '' },
                      t('board.milestoneTitle', { id: milestone.id, title: milestone.title || '' })),
                    h('span', { style: milestoneStatusStyle(milestone.status) },
                      t(milestone.status === 'validated' ? 'board.milestoneValidated' : milestone.status === 'failed' ? 'board.milestoneFailed' : milestone.status === 'active' ? 'board.milestoneActive' : 'board.milestonePending'))),
                  h('div', { style: S.row },
                    h('span', { style: S.pill }, t('board.milestoneTasks', { done: Number(milestone.completed ?? 0), total: Number(milestone.total ?? 0) })),
                    typeof msMaxAttempts === 'number' && Number.isInteger(msMaxAttempts) && msMaxAttempts >= 1
                      ? h('span', { style: S.pill }, t('board.milestoneBudget', { attempts: msAttempts, max: msMaxAttempts }))
                      : null,
                    milestone.budgetExhausted
                      ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('board.milestoneBudgetExhausted'))
                      : null,
                    h('span', { style: verdictPillStyle(milestone.scrutiny?.verdict) },
                      `${t('board.validator.scrutiny')}: ${milestone.scrutiny?.verdict || t('board.validator.pending')}`),
                    h('span', { style: verdictPillStyle(milestone.userTesting?.verdict) },
                      `${t('board.validator.userTesting')}: ${milestone.userTesting?.verdict || (milestone.userTesting?.skipped ? t('board.validator.skipped') : t('board.validator.pending'))}`)))
              }))),
        h(BoardSection, {
          id: 'contract',
          sessionId,
          title: t('board.assertionsHeading', { count: assertions.length }),
          open: sectionsOpen.contract,
          onToggle: () => toggleSection('contract'),
        },
          assertions.length === 0
            ? h('p', { style: S.note }, t('board.noAssertions'))
            : h('ul', { style: S.taskList },
              ...assertions.map(assertion => h('li', { key: assertion.id, style: S.taskCard },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('strong', { style: { fontSize: '12px' } }, `${assertion.id} — ${assertion.description || ''}`),
                  h('span', { style: assertionStatusStyle(assertion.status) }, String(assertion.status || 'pending').toUpperCase())),
                h('div', { style: S.row },
                  h('span', { style: S.pill }, `${assertion.milestoneId || 'M1'}`),
                  h('span', { style: S.pill }, String(assertion.verifier || 'both')),
                  assertion.required !== false ? h('span', { style: S.pill }, t('board.assertionRequired')) : null),
                assertion.evidence
                  ? h('p', { style: S.note }, `${t('board.assertionEvidence')}: ${assertion.evidence}`)
                  : null)))),
        h(BoardSection, {
          id: 'artifacts',
          sessionId,
          title: t('board.artifactsHeading'),
          open: sectionsOpen.artifacts,
          onToggle: () => toggleSection('artifacts'),
        },
          h('div', { style: S.row },
            ...[
              ['plan', t('board.artifactPlan')],
              ['contract', t('board.artifactContract')],
              ['tasks', t('board.artifactTasks')],
              ['knowledge', t('board.artifactKnowledge')],
            ].map(([kind, label]) => h('button', {
              key: kind,
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: !sessionId || typeof onOpenArtifact !== 'function',
              title: label,
              'aria-label': label,
              onClick: () => {
                rescue.clear()
                onOpenArtifact?.(kind, undefined, tabInfo)
              },
            }, label)))),
        h(BoardSection, {
          id: 'tasks',
          sessionId,
          title: t('board.tasksHeading', { count: tasks.length }),
          open: sectionsOpen.tasks,
          onToggle: () => toggleSection('tasks'),
        },
          tasks.length === 0
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h('p', { style: S.note }, t('board.noTasks')),
              renderQuickActions())
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h('div', { style: S.row },
                ...[
                  ['all', t('board.filterAll')],
                  ['running', t('board.filterRunning')],
                  ['problems', t('board.filterProblems')],
                ].map(([key, label]) => h('button', {
                  key,
                  type: 'button',
                  className: 'mp-control',
                  'aria-pressed': taskFilter === key,
                  style: taskFilter === key ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
                  onClick: () => {
                    rescue.clear()
                    setTaskFilter(key)
                  },
                }, label))),
              filteredTasks.length === 0
                ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('board.noFilteredTasks'))
                : h('ul', { style: S.taskList },
                  ...filteredTasks.map(task => {
                    const integration = taskIntegrationBadge(task, t)
                    const commit = shortCommit(task.integratedHead || task.gitSummary?.head)
                    const duration = formatWireDuration(resolveTaskDurationMs(task, nowMs))
                    const secondary = taskSecondaryText(task, t)
                    return h('li', { key: task.id, style: S.taskCard },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                        h('strong', { style: { fontSize: '12px' } }, `${task.id} — ${task.subject || ''}`),
                        h('span', { style: taskStatusStyle(task.status) }, String(task.status || 'pending'))),
                      secondary
                        ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, secondary)
                        : null,
                      h('div', { style: S.row },
                        h('span', { style: S.pill }, String(task.mode || 'readonly')),
                        task.route?.model
                          ? h('span', {
                            style: S.pill,
                            title: `${task.route.provider || '?'}/${task.route.model}${task.route.reasoningEffort ? `@${task.route.reasoningEffort}` : ''}`,
                          }, String(task.route.model))
                          : null,
                        task.workerName ? h('span', { style: S.pill }, `@${task.workerName}`) : null,
                        task.branch ? h('span', { style: S.pill }, task.branch) : null,
                        integration ? h('span', { style: integration.style, title: integration.title || '' }, integration.label) : null,
                        commit ? h('span', { style: S.pill, title: task.integratedHead || task.gitSummary?.head || '' }, t('board.commit', { sha: commit })) : null,
                        duration ? h('span', { style: S.pill }, duration) : null,
                        task.usage?.totalTokens !== undefined
                          ? h('span', { style: S.pill }, `${task.usage.totalTokens} tok`)
                          : null,
                        task.reportName
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            disabled: typeof onOpenArtifact !== 'function',
                            title: task.reportName,
                            onClick: () => {
                              rescue.clear()
                              onOpenArtifact?.('report', task.reportName, tabInfo)
                            },
                          }, t('board.taskReport'))
                          : null))
                  })))),
        h(BoardSection, {
          id: 'validation',
          sessionId,
          title: t('board.validationHeading'),
          open: sectionsOpen.validation,
          onToggle: () => toggleSection('validation'),
        },
          mission.lastValidation
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              h('div', { style: S.row },
                h('span', { style: verdictPillStyle(mission.lastValidation.verdict) },
                  String(mission.lastValidation.verdict || '')),
                mission.lastValidation.validatorName
                  ? h('span', { style: S.note }, `@${mission.lastValidation.validatorName}`)
                  : null,
                mission.lastValidation.milestoneId
                  ? h('span', { style: S.pill }, String(mission.lastValidation.milestoneId))
                  : null,
                mission.lastValidation.reportName
                  ? h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    disabled: typeof onOpenArtifact !== 'function',
                    title: mission.lastValidation.reportName,
                    onClick: () => {
                      rescue.clear()
                      onOpenArtifact?.('report', mission.lastValidation.reportName, tabInfo)
                    },
                  }, t('board.openVerdictReport'))
                  : null),
              mission.scrutinyValidation || mission.userTestingValidation
                ? h('div', { style: S.row },
                  h('span', { style: verdictPillStyle(mission.scrutinyValidation?.verdict) },
                    `${t('board.validator.scrutiny')}: ${mission.scrutinyValidation?.verdict || t('board.validator.pending')}`),
                  h('span', { style: verdictPillStyle(mission.userTestingValidation?.verdict) },
                    `${t('board.validator.userTesting')}: ${mission.userTestingValidation?.verdict || (mission.userTestingValidation?.skipped ? t('board.validator.skipped') : t('board.validator.pending'))}`))
                : null,
              mission.lastValidation.summary
                ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, mission.lastValidation.summary)
                : null,
              blockers.length > 0
                ? h('ul', {
                  style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '3px' },
                  'aria-label': t('board.validationBlockers'),
                },
                  ...blockers.map((item, idx) => h('li', {
                    key: `blocker-${idx}`,
                    style: { ...S.error, overflowWrap: 'anywhere', wordBreak: 'break-word' },
                  }, `• ${item}`)))
                : null,
              notes.length > 0
                ? h('ul', {
                  style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '3px' },
                  'aria-label': t('board.validationNotes'),
                },
                  ...notes.map((item, idx) => h('li', {
                    key: `note-${idx}`,
                    style: { ...S.note, overflowWrap: 'anywhere', wordBreak: 'break-word' },
                  }, `• ${item}`)))
                : null)
            : h('p', { style: S.note }, t('board.noValidation'))),
        h(BoardSection, {
          id: 'validationHistory',
          sessionId,
          title: t('board.validationHistoryHeading', { count: validationHistory.length }),
          open: sectionsOpen.validationHistory,
          onToggle: () => toggleSection('validationHistory'),
        },
          validationHistory.length === 0
            ? h('p', { style: S.note }, t('board.noValidationHistory'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              ...validationHistory.slice(-8).reverse().map((item, index) => {
                const duration = formatWireDuration(item.durationMs)
                const sha = shortCommit(item.headSha)
                return h('div', { key: `${item.kind}-${item.round}-${item.attempt}-${index}`, style: S.row },
                  h('span', { style: verdictPillStyle(item.verdict) }, String(item.verdict || '—')),
                  h('span', { style: S.pill }, String(item.kind || 'validator')),
                  h('span', { style: S.pill }, t('board.validationMeta', { round: item.round ?? '—', attempt: item.attempt ?? '—' })),
                  item.route ? h('span', { style: S.pill, title: String(item.route) }, String(item.route)) : null,
                  sha ? h('span', { style: S.pill }, sha) : null,
                  duration ? h('span', { style: S.pill }, duration) : null,
                  item.reportName
                    ? h('button', {
                      type: 'button',
                      className: 'mp-control',
                      style: S.buttonCompact,
                      disabled: typeof onOpenArtifact !== 'function',
                      title: item.reportName,
                      onClick: () => {
                        rescue.clear()
                        onOpenArtifact?.('report', item.reportName, tabInfo)
                      },
                    }, t('board.taskReport'))
                    : null)
              }))),
        integrationBranch
          ? h(BoardSection, {
            id: 'integration',
            sessionId,
            title: t('board.integrationHeading'),
            badge: h('code', { style: { ...S.pill, fontFamily: 'monospace' } }, integrationBranch),
            open: sectionsOpen.integration,
            onToggle: () => toggleSection('integration'),
          },
            h('div', { style: S.row },
              h('span', { style: S.label }, `${t('board.integrationBranch')}:`),
              h('code', { style: { fontFamily: 'monospace', fontSize: '12px', overflowWrap: 'anywhere' } }, integrationBranch)),
            h('p', { style: { ...S.note, fontFamily: 'monospace' } },
              t('board.integrationCommits', {
                base: shortCommit(mission.integration?.baseHead) || '—',
                head: shortCommit(mission.integration?.headSha) || '—',
              })),
            h('div', { style: S.row },
              h('span', { style: conflictIds.length > 0 ? { ...S.pill, ...S.pillWarn } : S.pill },
                conflictIds.length > 0
                  ? t('board.integrationConflictsList', { count: conflictIds.length, ids: conflictIds.join(', ') })
                  : t('board.integrationConflicts', { count: 0 })),
              h('span', { style: outOfScopeIds.length > 0 ? { ...S.pill, ...S.pillError } : S.pill },
                outOfScopeIds.length > 0
                  ? t('board.integrationOutOfScopeList', { count: outOfScopeIds.length, ids: outOfScopeIds.join(', ') })
                  : t('board.integrationOutOfScope', { count: 0 }))),
            h('p', { style: S.note }, t('board.integrationLeadUnchanged')))
          : null)
    }

    function MissionBoardTabTitle({ ctx, sessionId, useProjection, missionFace, sessions, t: propT }) {
      const t = useMissionT(ctx, propT)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      if (!mission) return h('span', null, t('board.title'))
      const { done, total } = missionTaskStats(mission)
      return h('span', null, t('board.tabTitle', { done, total }))
    }

    function MissionHeaderAction({ ctx, sessionId, useProjection, missionFace, sessions, onOpenBoard, t: propT }) {
      const t = useMissionT(ctx, propT)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      if (!mission) return null
      const { done, total } = missionTaskStats(mission)
      const phase = missionPhaseText(mission, t)
      const handleClick = () => {
        if (typeof onOpenBoard === 'function') {
          onOpenBoard()
          return
        }
        if (!openMissionBoard(ctx, sessionId)) {
          void executeMissionCommand(ctx, sessionId, '/mission board')
        }
      }
      return h('button', {
        type: 'button',
        className: 'mp-control',
        style: S.headerBtn,
        'data-mission-header-action': '',
        'aria-label': t('board.headerAria', { phase }),
        title: mission.title || mission.objective || phase,
        onClick: handleClick,
      },
        h('span', { style: { ...S.dot, background: statusDotColor(mission) }, 'aria-hidden': true }),
        h('span', null, t('board.headerLabel', { done, total })))
    }

    function extractSummaryMission(sessionsSnapshot, sessionId) {
      if (!sessionsSnapshot || !sessionId) return undefined
      const fromEntry = sessionsSnapshot.byId?.[sessionId]?.projectionValues?.mission
      if (fromEntry !== undefined) return fromEntry
      return sessionsSnapshot.projectionsBySession?.[sessionId]?.values?.mission
    }

    function MissionSessionBadge({ ctx, sessionId, sessions, missionFace, useSessions, t: propT }) {
      const t = useMissionT(ctx, propT)
      const fromBinding = useMissionProjection({ useProjection: null, missionFace, sessions, sessionId })
      const fromUseSessions = typeof useSessions === 'function'
        ? useSessions(state => extractSummaryMission(state, sessionId))
        : undefined
      const listStore = sessions?.list
        && typeof sessions.list.subscribe === 'function'
        && typeof sessions.list.getSnapshot === 'function'
        ? sessions.list
        : NOOP_STORE
      const listSnapshot = React.useSyncExternalStore(
        React.useCallback(cb => listStore.subscribe(cb), [listStore]),
        React.useCallback(() => listStore.getSnapshot(), [listStore]),
        React.useCallback(() => listStore.getSnapshot(), [listStore]),
      )
      const fromList = extractSummaryMission(listSnapshot, sessionId)
      const mission = fromBinding !== undefined
        ? fromBinding
        : fromUseSessions !== undefined
          ? fromUseSessions
          : fromList
      if (!mission || mission.phase === 'completed') return null
      const phase = missionPhaseText(mission, t)
      const label = mission.paused ? t('badge.paused', { phase }) : t('badge.active', { phase })
      return h('span', {
        style: S.sessionMark,
        'data-mission-session-badge': mission.paused ? 'paused' : 'active',
        title: label,
        onClick: event => { event?.stopPropagation?.() },
      },
        h('span', { style: { ...S.dot, background: statusDotColor(mission) }, 'aria-hidden': true }),
        h('span', { className: 'mp-sr-only' }, label))
    }

    function buildCommandOptions(ctx) {
      const t = (key, params) => translateFor(ctx, key, params)
      const inspectGroup = { name: 'inspect', label: t('cmd.group.inspect') }
      const controlGroup = { name: 'control', label: t('cmd.group.control') }
      const dangerGroup = { name: 'danger', label: t('cmd.group.danger') }
      return [
        { id: 'status', label: t('cmd.status.label'), detail: t('cmd.status.detail'), group: inspectGroup },
        { id: 'models', label: t('cmd.models.label'), detail: t('cmd.models.detail'), group: inspectGroup },
        { id: 'board', label: t('cmd.board.label'), detail: t('cmd.board.detail'), group: inspectGroup },
        { id: 'history', label: t('cmd.history.label'), detail: t('cmd.history.detail'), group: inspectGroup },
        { id: 'worktrees', label: t('cmd.worktrees.label'), detail: t('cmd.worktrees.detail'), group: inspectGroup },
        { id: 'pause', label: t('cmd.pause.label'), detail: t('cmd.pause.detail'), group: controlGroup },
        { id: 'resume', label: t('cmd.resume.label'), detail: t('cmd.resume.detail'), group: controlGroup },
        { id: 'rescue', label: t('cmd.rescue.label'), detail: t('cmd.rescue.detail'), group: controlGroup },
        {
          id: 'clear',
          label: t('cmd.clear.label'),
          detail: t('cmd.clear.detail'),
          group: dangerGroup,
          confirmation: {
            title: t('cmd.clear.confirmTitle'),
            description: t('cmd.clear.confirmDesc'),
            acknowledgeLabel: t('cmd.clear.ack'),
            cancelLabel: t('cmd.clear.cancel'),
            confirmLabel: t('cmd.clear.confirm'),
          },
        },
      ]
    }

    function addSlot(ctx, disposers, slotName, registerFn) {
      if (typeof ctx?.slots?.inject !== 'function' || typeof ctx?.slots?.register !== 'function') return
      let innerDispose = null
      const outerDispose = ctx.slots.inject(slotName, () => {
        innerDispose = registerFn()
        return innerDispose
      })
      disposers.push(() => {
        if (typeof outerDispose === 'function') {
          try { outerDispose() } catch { /* late unload */ }
          return
        }
        if (typeof innerDispose === 'function') {
          try { innerDispose() } catch { /* late unload */ }
        }
      })
    }

    function withOptionalService(ctx, disposers, serviceName, setup) {
      const registerCleanup = cleanup => {
        if (typeof cleanup === 'function') disposers.push(cleanup)
      }
      if (typeof ctx?.inject === 'function') {
        const fork = ctx.inject([serviceName], scope => {
          const svc = scope?.[serviceName] ?? scope?.get?.(serviceName)
          if (!svc) return
          const cleanup = setup(svc, scope)
          if (typeof cleanup === 'function') {
            if (typeof scope.effect === 'function') scope.effect(() => cleanup)
            else registerCleanup(cleanup)
          }
        })
        if (typeof fork?.dispose === 'function') {
          disposers.push(() => { try { fork.dispose() } catch { /* late unload */ } })
        }
        return
      }
      const svc = ctx?.[serviceName] ?? ctx?.get?.(serviceName)
      if (svc) registerCleanup(setup(svc, ctx))
    }

    return {
      inject: ['slots', 'configForms', 'remote', 'remote.commands', 'remote.session', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'commandUi', 'locale', 'resources'],
      apply(ctx) {
        const disposers = []
        disposers.push(injectStyles())

        const sessionsOf = () => readService(ctx, 'sessions')
        const missionFaceOf = sessionId => {
          const sessions = sessionsOf()
          if (!sessionId || typeof sessions?.binding !== 'function') return null
          return sessions.binding(sessionId)?.session?.projections?.faceOf?.('mission') ?? null
        }

        // Optional i18n dictionary registration (`en` + `vi`).
        withOptionalService(ctx, disposers, 'locale', locale => {
          if (typeof locale?.register !== 'function') return null
          try {
            return locale.register(NS, { en: DICT_EN, vi: DICT_VI })
          } catch {
            return null
          }
        })

        // 1. Plugin row configuration slot (core settings form).
        addSlot(ctx, disposers, 'plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          locale: NS,
        }, props => props?.view === 'summary'
          ? h(Summary, { ctx, t: props?.t })
          : h(MissionForm, { ctx, form: props?.form, t: props?.t })))

        // 2. Conversation input dock (`order: 15`).
        addSlot(ctx, disposers, 'conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'mission-pilot',
          order: 15,
          locale: NS,
          inject: sessionId => ({
            missionFace: missionFaceOf(sessionId),
            sessions: sessionsOf(),
            onRunCommand: line => executeMissionCommand(ctx, sessionId, line),
            onOpenBoard: () => {
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
          }),
        }, props => h(MissionDock, { ...props, ctx })))

        // 3. Right-sidebar Mission Board tab definition + body + title + header action.
        withOptionalService(ctx, disposers, 'sidebarRightTabs', sidebarRightTabs => {
          if (typeof sidebarRightTabs?.register !== 'function') return null
          try {
            return sidebarRightTabs.register({
              id: BOARD_TAB_ID,
              kind: BOARD_TAB_KIND,
              priority: 'extension',
              title: () => translateFor(ctx, 'board.title'),
              guide: [{
                id: 'board',
                order: 28,
                title: () => translateFor(ctx, 'board.guide.title'),
                description: () => translateFor(ctx, 'board.guide.description'),
              }],
            })
          } catch {
            return null
          }
        })

        // 3b. Read-only mission artifact resources + deep-link tab type.
        withOptionalService(ctx, disposers, 'resources', resources => {
          if (typeof resources?.register !== 'function') return null
          try {
            return resources.register({
              protocol: ARTIFACT_PROTOCOL,
              async *open(address, { signal } = {}) {
                const parsed = parseMissionArtifactAddress(address)
                if (!parsed) {
                  yield { ok: false, error: { message: translateFor(ctx, 'artifact.errorInvalid') } }
                  return
                }
                try {
                  const response = await fetch(ARTIFACT_ROUTE, {
                    method: 'POST',
                    signal,
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(parsed),
                  })
                  const result = await response.json()
                  if (!response.ok || !result?.ok) {
                    yield { ok: false, error: { message: result?.error?.message || String(response.status) } }
                    return
                  }
                  yield { ok: true, value: { ...result.value, address, kind: parsed.kind, sessionId: parsed.sessionId } }
                } catch (error) {
                  yield { ok: false, error: { message: error?.message || String(error) } }
                }
              },
            })
          } catch {
            return null
          }
        })

        withOptionalService(ctx, disposers, 'sidebarRightTabs', sidebarRightTabs => {
          if (typeof sidebarRightTabs?.register !== 'function') return null
          try {
            return sidebarRightTabs.register({
              id: ARTIFACT_TAB_ID,
              kind: ARTIFACT_TAB_KIND,
              priority: 'extension',
              multiple: true,
              patterns: [`dsh-resource://${ARTIFACT_PROTOCOL}/**`],
              canOpen: address => {
                const parsed = parseMissionArtifactAddress(address)
                if (!parsed) return false
                const current = readService(ctx, 'uiSession')?.adapter?.current?.getSnapshot?.()?.key
                return current === undefined || current === parsed.sessionId
              },
              title: address => {
                const parsed = parseMissionArtifactAddress(address)
                return formatArtifactTabTitleText(parsed, (key, params) => translateFor(ctx, key, params))
              },
            })
          } catch {
            return null
          }
        })

        addSlot(ctx, disposers, 'sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: ARTIFACT_TAB_ID,
          locale: NS,
        }, props => h(MissionArtifactTab, { ...props, ctx })))

        addSlot(ctx, disposers, 'sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: ARTIFACT_TAB_ID,
          locale: NS,
        }, props => h(MissionArtifactTabTitle, { ...props, ctx })))

        addSlot(ctx, disposers, 'sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: BOARD_TAB_ID,
          locale: NS,
          inject: sessionId => ({
            missionFace: missionFaceOf(sessionId),
            sessions: sessionsOf(),
            onRunCommand: line => executeMissionCommand(ctx, sessionId, line),
            onOpenArtifact: (kind, name, tabInfo) => openMissionArtifact(ctx, sessionId, kind, name, tabInfo),
          }),
        }, props => h(MissionBoardTab, { ...props, ctx })))

        addSlot(ctx, disposers, 'sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: BOARD_TAB_ID,
          locale: NS,
          inject: sessionId => ({
            missionFace: missionFaceOf(sessionId),
            sessions: sessionsOf(),
          }),
        }, props => h(MissionBoardTabTitle, { ...props, ctx })))

        addSlot(ctx, disposers, 'conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'mission-board',
          order: 25,
          locale: NS,
          inject: sessionId => ({
            missionFace: missionFaceOf(sessionId),
            sessions: sessionsOf(),
            onOpenBoard: () => {
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
          }),
        }, props => h(MissionHeaderAction, { ...props, ctx })))

        // 4. Left-sidebar session row leading indicator badge.
        addSlot(ctx, disposers, 'sidebar.session.row.leading', () => ctx.slots.register({
          name: 'sidebar.session.row.leading',
          id: 'mission-indicator',
          order: 15,
          locale: NS,
          inject: () => ({ sessions: sessionsOf() }),
        }, props => h(MissionSessionBadge, { ...props, ctx })))

        let disposed = false
        const disposeAll = () => {
          if (disposed) return
          disposed = true
          for (const dispose of [...disposers].reverse()) {
            try { dispose?.() } catch { /* late unload */ }
          }
          disposers.length = 0
        }

        if (typeof ctx?.effect === 'function') {
          ctx.effect(() => disposeAll, 'mission-pilot: client disposers')
        }
        return disposeAll
      },
      __internals: {
        ENTRY,
        ROW_KEY,
        NS,
        BOARD_TAB_ID,
        BOARD_TAB_KIND,
        ARTIFACT_TAB_ID,
        ARTIFACT_TAB_KIND,
        ARTIFACT_PROTOCOL,
        missionArtifactAddress,
        parseMissionArtifactAddress,
        openMissionArtifact,
        formatArtifactText,
        formatArtifactTabTitleText,
        MissionArtifactTab,
        MissionArtifactTabTitle,
        taskStatusStyle,
        isProblemTask,
        filterMissionTasks,
        taskSecondaryText,
        resolveTaskDurationMs,
        validationMeta,
        DEFAULTS,
        ROLES,
        S,
        FOCUS_CSS,
        DICT_EN,
        DICT_VI,
        toDraft,
        sameDraft,
        operations,
        validateDraftEfforts,
        computePoolAllocation,
        poolPreview,
        normalizePoolDraft,
        useCatalog,
        useRoutePolicy,
        PolicyBanner,
        RoleSection,
        MissionForm,
        Summary,
        MissionDock,
        MissionBoardTab,
        MissionBoardTabTitle,
        MissionHeaderAction,
        MissionSessionBadge,
        openMissionBoard,
        executeMissionCommand,
        resolveRemoteCommands,
        buildCommandOptions,
        createLocalTranslator,
        translateFor,
      },
    }
  },
})
