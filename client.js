window.__ModuleLoader__.load({
  id: '@local/dsh-mission-pilot',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    let uiPrimitives = null
    try {
      uiPrimitives = require('@deepseek-ai/dsh-client-ui-primitives')
    } catch {
      uiPrimitives = null
    }

    const ENTRY = 'local-dsh-mission-pilot'
    const ROW_KEY = '@local/dsh-mission-pilot#local-dsh-mission-pilot'
    const NS = 'missionPilot'
    const BOARD_TAB_ID = '@local/dsh-mission-pilot/board'
    const BOARD_TAB_KIND = 'missionBoard'
    const COCKPIT_VIEW_ID = 'mission-control'
    const ARTIFACT_TAB_ID = '@local/dsh-mission-pilot/artifact'
    const ARTIFACT_TAB_KIND = 'missionArtifact'
    const ARTIFACT_PROTOCOL = 'mission-pilot'
    const ARTIFACT_ROUTE = '/api/mission-pilot/artifact'
    const LIVE_ACTIVITY_ROUTE = '/api/mission-pilot/live-activity'
    const WORKSPACE_CONFIG_ROUTE = '/api/mission-pilot/workspace-config'
    const ARTIFACT_KINDS = ['plan', 'plan_version', 'contract', 'tasks', 'knowledge', 'report']
    const PLAN_VERSION_NAME_RE = /^plan-v\d{1,4}\.md$/
    const SUBAGENT_CHAT_PREFIX = 'dsh-resource://subagentchat/session/'
    const SUBAGENT_CHAT_MODES = Object.freeze(['one-shot', 'continuable', 'unknown'])
    const STYLE_ATTR = 'data-mission-pilot-styles'

    const ROLES = ['lead', 'worker', 'validator']
    const DEFAULTS = Object.freeze({
      maxWorkers: 2,
      workerTimeoutMs: 1_200_000,
      workerSoftWrapUpLeadMs: 240_000,
      validatorTimeoutMs: 600_000,
      reviewTimeoutMs: 1_800_000,
      disposeGraceMs: 15_000,
      autoEnableTeams: true,
      stateTtlDays: 14,
      validatorMode: 'dual',
      maxValidationRounds: 3,
      validationBudgetScope: 'milestone',
      enforceSessionModelPolicy: false,
      toolIsolation: 'strict',
      leadAutoApproveSensitive: false,
      capabilityCurator: 'auto',
      repoMirrorMode: 'on-approve',
      repoMirrorMaxKeep: 10,
      fsInspectFallback: 'auto',
      planningDepth: 'auto',
      advisorMode: 'blocking',
      // ADR-0012 / ADR-0014: blocking Advisory (formerly Plan Critic) defaults to 2 rounds in deep planning;
      // set 0 to explicitly disable blocking runs.
      maxAdvisorRounds: 2,
      advisorLenses: 'auto',
      planningMcpGroups: [],
      gateCommands: [],
      advisorTimeoutMs: 240_000,
      planningResearchTimeoutMs: 300_000,
      activationWaitTimeoutMs: 120_000,
      stallAutoAbortMs: 0,
      stallThresholdIdleMs: 180_000,
      stallThresholdShellMs: 360_000,
      stallThresholdToolMs: 120_000,
      stallRepeatErrorStreak: 5,
      transientMaxRetries: 2,
      maxMissionTasks: 16,
      maxMilestones: 32,
      maxAssertions: 256,
      planQualityMinDescStandard: 80,
      planQualityMinDescDeep: 120,
      maxResearchAgents: 3,
      maxResearchSummaryChars: 6_000,
      maxPersonaChars: 6_000,
      maxSkillChars: 6_000,
      maxDispatchPromptChars: 64_000,
      maxWarmRetryContextChars: 8_000,
      missionGoalMaxRounds: 48,
    })

    const MIN_TIMEOUT_MS = 60_000
    const MAX_TIMEOUT_MS = 7_200_000
    const MIN_WORKER_SOFT_WRAP_UP_LEAD_MS = 30_000
    const MAX_WORKER_SOFT_WRAP_UP_LEAD_MS = 600_000
    const MIN_REVIEW_TIMEOUT_MS = 60_000
    const MAX_REVIEW_TIMEOUT_MS = 86_400_000
    const MIN_DISPOSE_GRACE_MS = 5_000
    const MAX_DISPOSE_GRACE_MS = 120_000
    const MAX_STATE_TTL_DAYS = 365
    const MIN_VALIDATION_ROUNDS = 1
    const MAX_VALIDATION_ROUNDS = 12
    const MIN_ADVISOR_ROUNDS = 0
    const MAX_ADVISOR_ROUNDS = 5
    const MIN_PLAN_CRITIC_ROUNDS = MIN_ADVISOR_ROUNDS
    const MAX_PLAN_CRITIC_ROUNDS = MAX_ADVISOR_ROUNDS
    const MAX_PLANNING_MCP_GROUPS = 16
    const MAX_GATE_COMMANDS = 16
    const MAX_GATE_COMMAND_CHARS = 512
    const ADVISOR_LENS_OPTIONS = Object.freeze([
      'technical',
      'delivery',
      'security',
      'domain',
    ])
    const ADVISOR_LENS_ALIASES = Object.freeze({
      technical: 'technical',
      delivery: 'delivery',
      security: 'security',
      domain: 'domain',
      architecture: 'technical',
      feasibility: 'technical',
      performance: 'technical',
      scope: 'delivery',
      testability: 'delivery',
    })
    const ADVISORY_OUTPUT_LENS_IDS = Object.freeze(['technical', 'security', 'domain', 'delivery'])
    const GLOBAL_ADVANCED_INT_FIELDS = Object.freeze([
      Object.freeze({ key: 'advisorTimeoutMs', legacyKey: 'planCriticTimeoutMs', id: 'advisor-timeout-ms', group: 'timeouts', min: 60_000, max: 7_200_000, step: 1_000 }),
      Object.freeze({ key: 'planningResearchTimeoutMs', id: 'planning-research-timeout-ms', group: 'timeouts', min: 60_000, max: 7_200_000, step: 1_000 }),
      Object.freeze({ key: 'activationWaitTimeoutMs', id: 'activation-wait-timeout-ms', group: 'timeouts', min: 10_000, max: 600_000, step: 1_000 }),
      Object.freeze({ key: 'transientMaxRetries', id: 'transient-max-retries', group: 'timeouts', min: 0, max: 5, step: 1 }),
      Object.freeze({ key: 'stallThresholdIdleMs', id: 'stall-threshold-idle-ms', group: 'watchdog', min: 30_000, max: 3_600_000, step: 1_000 }),
      Object.freeze({ key: 'stallThresholdShellMs', id: 'stall-threshold-shell-ms', group: 'watchdog', min: 60_000, max: 3_600_000, step: 1_000 }),
      Object.freeze({ key: 'stallThresholdToolMs', id: 'stall-threshold-tool-ms', group: 'watchdog', min: 30_000, max: 3_600_000, step: 1_000 }),
      Object.freeze({ key: 'stallRepeatErrorStreak', id: 'stall-repeat-error-streak', group: 'watchdog', min: 2, max: 20, step: 1 }),
      Object.freeze({ key: 'maxMissionTasks', id: 'max-mission-tasks', group: 'scale', min: 1, max: 64, step: 1 }),
      Object.freeze({ key: 'maxMilestones', id: 'max-milestones', group: 'scale', min: 1, max: 64, step: 1 }),
      Object.freeze({ key: 'maxAssertions', id: 'max-assertions', group: 'scale', min: 1, max: 512, step: 1 }),
      Object.freeze({ key: 'planQualityMinDescStandard', id: 'plan-quality-min-desc-standard', group: 'scale', min: 0, max: 500, step: 10 }),
      Object.freeze({ key: 'planQualityMinDescDeep', id: 'plan-quality-min-desc-deep', group: 'scale', min: 0, max: 500, step: 10 }),
      Object.freeze({ key: 'maxResearchAgents', id: 'max-research-agents', group: 'scale', min: 1, max: 3, step: 1 }),
      Object.freeze({ key: 'maxResearchSummaryChars', id: 'max-research-summary-chars', group: 'scale', min: 1_000, max: 24_000, step: 500 }),
      Object.freeze({ key: 'maxPersonaChars', id: 'max-persona-chars', group: 'scale', min: 1_000, max: 24_000, step: 500 }),
      Object.freeze({ key: 'maxSkillChars', id: 'max-skill-chars', group: 'scale', min: 1_000, max: 24_000, step: 500 }),
      Object.freeze({ key: 'maxDispatchPromptChars', id: 'max-dispatch-prompt-chars', group: 'scale', min: 16_000, max: 200_000, step: 1_000 }),
      Object.freeze({ key: 'maxWarmRetryContextChars', id: 'max-warm-retry-context-chars', group: 'scale', min: 1_000, max: 32_000, step: 500 }),
      Object.freeze({ key: 'missionGoalMaxRounds', id: 'mission-goal-max-rounds', group: 'scale', min: 5, max: 200, step: 1 }),
    ])
    const BUDGET_SCOPES = Object.freeze(['milestone', 'mission'])
    const TOOL_ISOLATION_MODES = Object.freeze(['strict', 'workers-only', 'off'])
    const CAPABILITY_CURATOR_MODES = Object.freeze(['auto', 'always', 'inline'])
    const REPO_MIRROR_MODES = Object.freeze(['on-approve', 'on-seal', 'off'])
    const FS_INSPECT_FALLBACK_MODES = Object.freeze(['auto', 'always', 'off'])
    const PLANNING_DEPTH_MODES = Object.freeze(['auto', 'deep'])
    const ADVISOR_MODES = Object.freeze(['blocking', 'advisory', 'on_demand', 'off'])
    const PLAN_CRITIC_MODES = ADVISOR_MODES
    const PROJECT_OVERRIDE_KEYS = Object.freeze([
      'lead',
      'worker',
      'workerPool',
      'workerPoolMode',
      'validator',
      'validatorMode',
      'advisor',
      'planCritic',
      'scrutinyValidator',
      'userTestingValidator',
      'maxWorkers',
      'workerSoftWrapUpLeadMs',
      'maxValidationRounds',
      'validationBudgetScope',
      'enforceSessionModelPolicy',
      'toolIsolation',
      'leadAutoApproveSensitive',
      'capabilityCurator',
      'repoMirrorMode',
      'repoMirrorMaxKeep',
      'fsInspectFallback',
      'planningDepth',
      'advisorMode',
      'planCriticMode',
      'maxAdvisorRounds',
      'maxPlanCriticRounds',
      'advisorLenses',
      'planningMcpGroups',
      'gateCommands',
    ])
    const MIN_REPO_MIRROR_MAX_KEEP = 1
    const MAX_REPO_MIRROR_MAX_KEEP = 50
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
      'form.projectHint': 'These settings are Global Defaults across all workspaces. To configure per-project model overrides or inspect Environment Doctor, open the Models tab in the Right Sidebar Mission Board.',
      'catalog.loading': 'Loading model catalog from DSH…',
      'catalog.error': 'Unable to load the model catalog.',
      'catalog.errorWithCache': 'Unable to refresh the model catalog; showing last loaded providers.',
      'catalog.partial': 'Loaded catalog; {count} provider(s) failed.',
      'catalog.ready': 'Model catalog ready: {count} provider(s).',
      'catalog.reload': 'Reload',
      'role.lead.title': 'Lead',
      'role.lead.hint': 'Leave empty to keep the current session model. When selected, /mission <objective> automatically switches the session to this model. Clarifying Interviewer questions also run directly on Lead.',
      'role.worker.title': 'Worker',
      'role.worker.hint': 'Model used for parallel Workers. Leave empty to inherit the Lead model.',
      'role.validator.title': 'Validator',
      'role.validator.hint': 'Model used for the independent Validator gate. Leave empty to inherit the Lead model.',
      'role.scrutinyValidator.title': 'Scrutiny Validator (optional override)',
      'role.scrutinyValidator.hint': 'Read-only code/diff audit model. Leave empty to inherit the primary Validator route.',
      'role.userTestingValidator.title': 'User Testing Validator (optional override)',
      'role.userTestingValidator.hint': 'Black-box behavioral verification model. Leave empty to inherit the primary Validator route.',
      'role.advisor.title': 'Planning Advisor (optional override)',
      'role.advisor.hint': 'Independent read-only Advisor combining factual plan verification with strategic review before approval. Leave empty to inherit Scrutiny -> Validator -> Lead.',
      'role.planCritic.title': 'Plan Critic (optional override)',
      'role.planCritic.hint': 'Independent adversarial plan reviewer before approval. Leave empty to inherit Scrutiny -> Validator -> Lead.',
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
      'field.provider.inheritAdvisor': '— Inherit Scrutiny / Validator / Lead —',
      'field.provider.inheritPlanCritic': '— Inherit Scrutiny / Validator / Lead —',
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
      'advanced.hint': 'Worker soft wrap-up lead, Planning Advisor, Host Gate commands, runtime timeouts, shutdown grace period, Agent Teams automation, capability isolation, repo mirror, and persisted state retention.',
      'advanced.projectHint': 'Worker soft wrap-up lead, planning depth, Planning Advisor (mode, rounds, lenses), Host Gate commands, planning MCPs, capability isolation, curator, repo mirror, and FS inspect fallback overrides for this project (timeouts and state retention live in Global Default).',
      'advanced.workerTimeoutMs.label': 'Worker timeout (ms)',
      'advanced.workerTimeoutMs.hint': 'Per-Worker timeout in milliseconds (60,000–7,200,000; default 1,200,000 = 20m; 0 disables).',
      'advanced.workerSoftWrapUpLeadMs.label': 'Worker soft wrap-up lead (ms)',
      'advanced.workerSoftWrapUpLeadMs.hint': 'Lead time before workerTimeoutMs when Workers receive a wrap-up steer to commit and finish cleanly (30,000–600,000; default 240,000 = T - 240s; 0 disables fixed lead).',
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
      'advanced.toolIsolation.label': 'Tool isolation',
      'advanced.toolIsolation.hint': 'Restricts visible tools and system prompt sections to approved capability groups (default strict).',
      'advanced.toolIsolation.strict': 'Strict — isolate Lead & Workers',
      'advanced.toolIsolation.workersOnly': 'Workers only — Lead keeps all tools',
      'advanced.toolIsolation.off': 'Off — no tool isolation',
      'advanced.leadAutoApproveSensitive.label': 'Auto-approve sensitive grants',
      'advanced.leadAutoApproveSensitive.hint': 'Allow Lead to unlock sensitive groups (e.g. Frida, Windows, Android) mid-mission without asking the user (default off).',
      'advanced.capabilityCurator.label': 'Capability curator',
      'advanced.capabilityCurator.hint': 'How Lead selects tools, skills, and personas during planning (default auto).',
      'advanced.capabilityCurator.auto': 'Auto — delegate when catalog is large',
      'advanced.capabilityCurator.always': 'Always — run dedicated curator subagent',
      'advanced.capabilityCurator.inline': 'Inline — Lead curates directly',
      'advanced.repoMirrorMode.label': 'Repo .mission/ mirror',
      'advanced.repoMirrorMode.hint': 'One-way mirror of Mission artifacts into <repo>/.mission/ (excluded locally from Git; $DSH_HOME remains source of truth).',
      'advanced.repoMirrorMode.onApprove': 'On approve (default)',
      'advanced.repoMirrorMode.onSeal': 'On seal only',
      'advanced.repoMirrorMode.off': 'Off — do not mirror into repo',
      'advanced.repoMirrorMaxKeep.label': 'Repo mirror retention',
      'advanced.repoMirrorMaxKeep.hint': 'Maximum mirrored Mission folders kept under <repo>/.mission/ before pruning oldest (1–50; default 10).',
      'advanced.fsInspectFallback.label': 'FS inspect fallback',
      'advanced.fsInspectFallback.hint': 'Controls admission of the pure-Node mission_fs_inspect fallback tool when bash/pwsh or Git is unavailable (default auto).',
      'advanced.fsInspectFallback.auto': 'Auto — admit only when shell/Git needs fallback (default)',
      'advanced.fsInspectFallback.always': 'Always — always admit mission_fs_inspect',
      'advanced.fsInspectFallback.off': 'Off — never admit mission_fs_inspect',
      'advanced.planningDepth.label': 'Planning depth',
      'advanced.planningDepth.hint': 'Controls how deeply Lead researches the codebase and audits trade-offs before proposing a plan (default auto).',
      'advanced.planningDepth.auto': 'Adaptive (standard)',
      'advanced.planningDepth.deep': 'Deep planning (research + trade-offs + strict gate)',
      'advanced.advisorMode.label': 'Planning Advisor mode',
      'advanced.advisorMode.hint': 'Blocking (default): pre-card 7-check + advisory gate (fails closed on error/timeout; opens card with warning on loop cap); Advisory: 1-pass pre-card fail-open review; On-demand: via /mission advise; Off: disabled.',
      'advanced.advisorMode.blocking': 'Blocking — strict pre-card advisory gate (default)',
      'advanced.advisorMode.advisory': 'Advisory — 1-pass pre-card review (fail-open)',
      'advanced.advisorMode.on_demand': 'On-demand — only via /mission advise',
      'advanced.advisorMode.off': 'Off — never run',
      'advanced.planCriticMode.label': 'Plan Critic mode',
      'advanced.planCriticMode.hint': 'Blocking (default): criticises final deep plan pre-card (fails closed on error/timeout; opens card with red warning on loop cap); Advisory: card first, Critic in background; On-demand: only via /mission critic; Off: never.',
      'advanced.planCriticMode.blocking': 'Blocking — strict final-plan gate pre-card (default)',
      'advanced.planCriticMode.advisory': 'Advisory — card first, Critic in background',
      'advanced.planCriticMode.on_demand': 'On-demand — only via /mission critic',
      'advanced.planCriticMode.off': 'Off — never run',
      'planning.state.drafting': 'Drafting',
      'planning.state.researching': 'Researching',
      'planning.state.validating': 'Validating',
      'planning.state.advising': 'Advising on plan',
      'planning.state.critiquing': 'Critiquing plan',
      'planning.state.card_open': 'Review card open',
      'planning.state.resumable': 'Resumable',
      'planning.state.stalled': 'Stalled (Lead turn ended)',
      'planning.advisoryVerdict': 'Advisor: {verdict}',
      'planning.advisoryCritic': 'Advisory Critic: {verdict}',
      'planning.advisorRunning': 'Planning Advisor running in background',
      'planning.criticRunning': 'Plan Critic running in background',
      'planning.blockedTitle': 'Planning needs attention',
      'planning.blockedReason.lead_turn_ended_without_propose': 'Lead turn ended without proposing a plan — planning is stalled.',
      'planning.blockedReason.card_timeout': 'Review card timed out; the candidate plan is saved and can be re-proposed.',
      'planning.blockedReason.card_dismissed': 'Review card was dismissed; the candidate plan is saved and can be re-proposed.',
      'planning.blockedReason.card_aborted': 'Review card was aborted before completion; the candidate plan is saved and can be re-proposed.',
      'planning.blockedReason.review_card_timeout': 'Review card timed out; the candidate plan is saved and can be re-proposed.',
      'planning.blockedReason.contract_validation_failed': 'Plan contract validation failed — revise and re-propose.',
      'planning.blockedReason.advisor_cancelled': 'Planning Advisor was cancelled.',
      'planning.blockedReason.advisor_timeout': 'Planning Advisor timed out in blocking mode — planning stopped without opening the Review Card.',
      'planning.blockedReason.advisor_error': 'Planning Advisor failed in blocking mode — planning stopped without opening the Review Card.',
      'planning.blockedReason.advisor_revise': 'Planning Advisor requested revisions before opening the Review Card.',
      'planning.blockedReason.advisor_required': 'Pre-card Planning Advisor review must settle before opening the Review Card.',
      'planning.blockedReason.critic_cancelled': 'Planning Advisor was cancelled.',
      'planning.blockedReason.critic_timeout': 'Planning Advisor timed out in blocking mode — planning stopped without opening the Review Card.',
      'planning.blockedReason.critic_error': 'Planning Advisor failed in blocking mode — planning stopped without opening the Review Card.',
      'planning.blockedReason.critic_revise': 'Planning Advisor requested revisions before opening the Review Card.',
      'planning.blockedReason.rescued': 'Planning was rescued manually; resume or re-propose when ready.',
      'planning.blockedReason.unknown': 'Planning is blocked: {reason}',
      'planning.resumeHint': 'Resume planning by asking Lead to continue and re-propose the plan.',
      'planning.resumePrompt': 'Continue planning for mission "{title}" and call mission_propose_plan.',
      'planning.resumeAction': 'Copy resume prompt',
      'planning.resumeCopied': 'Resume prompt copied',
      'planning.cancelAdvisor': 'Cancel Advisor',
      'planning.cancelAdvisorDone': 'Advisor cancelled',
      'planning.cancelCritic': 'Cancel Critic',
      'planning.cancelCriticDone': 'Critic cancelled',
      'planning.runAdvise': 'Run Advisor',
      'planning.runAdviseDone': 'Advisor started',
      'planning.adviseLensLabel': 'Lens',
      'planning.adviseLensAuto': 'Auto',
      'planning.qualityWarningsHeading': 'Check #7 sizing & quality warnings ({count})',
      'planning.budget': 'Planning budget used: {elapsed} / {budget}',
      'planning.diagnosticsGate': 'Gate: {gate}',
      'dock.planningState.stalled': 'Planning stalled',
      'dock.planningState.resumable': 'Planning resumable',
      'advanced.maxAdvisorRounds.label': 'Max Advisor rounds',
      'advanced.maxAdvisorRounds.hint': 'Blocking-mode Advisor->Lead revision cycles before opening card with warning (0–5; default 2; 0 disables blocking Advisor). Advisory/on-demand ignore this.',
      'advanced.advisorLenses.label': 'Advisor lenses',
      'advanced.advisorLenses.hint': 'Select "Auto" (recommended: 1–2 adaptive lenses from repo & plan signals) or choose explicit perspective lenses.',
      'advanced.advisorLenses.auto': 'Auto — adaptive lenses from repo & plan (default)',
      'advanced.advisorLenses.custom': 'Custom — select specific lenses',
      'advanced.advisorLenses.technical': 'technical — Architecture & Trade-offs',
      'advanced.advisorLenses.delivery': 'delivery — Execution & Process',
      'advanced.advisorLenses.security': 'security — Risk & Edge-cases',
      'advanced.advisorLenses.domain': 'domain — Domain & UX',
      'advanced.gateCommands.label': 'Host Pre-Validation Gate commands',
      'advanced.gateCommands.hint': 'Optional shell commands run deterministically by Host in integrationWorktree before Scrutiny (newline or comma-separated, max 16; leave empty to auto-detect).',
      'advanced.gateCommands.placeholder': 'npm run typecheck\nnpm test',
      'advanced.maxPlanCriticRounds.label': 'Max Plan Critic rounds',
      'advanced.maxPlanCriticRounds.hint': 'Blocking-mode Critic->Lead revision cycles before opening card with red warning (0–5; default 2; 0 disables blocking Critic). Advisory/on-demand ignore this.',
      'advanced.planningMcpGroups.label': 'Additional planning MCP groups',
      'advanced.planningMcpGroups.hint': 'Comma-separated extra MCP groups (e.g. mcp:my-docs, mcp:search) admitted during planning & web research alongside vetted search MCPs (exa, tavily, context7, brave, perplexity, firecrawl, fetch, deepwiki).',
      'advanced.stallAutoAbortMs.label': 'Stall watchdog auto-abort (ms)',
      'advanced.stallAutoAbortMs.hint': 'Optional auto-abort threshold for stalled Workers/Validators in milliseconds (60,000–7,200,000; default 0 = alert & Rescue button only, never auto-kill).',
      'advanced.group.timeouts': 'Timeouts, retries & lifecycle (Global-only)',
      'advanced.group.watchdog': 'Stall Watchdog thresholds (Global-only)',
      'advanced.group.scaleAndLimits': 'Mission scale, quality & prompt caps (Global-only)',
      'advanced.advisorTimeoutMs.label': 'Planning Advisor timeout (ms)',
      'advanced.advisorTimeoutMs.hint': 'Max time for Unified Planning Advisor (60,000–7,200,000 ms; default 240,000 = 4m; fails closed in blocking mode).',
      'advanced.planCriticTimeoutMs.label': 'Plan Critic timeout (ms)',
      'advanced.planCriticTimeoutMs.hint': 'Max time for Adversarial Plan Critic (60,000–7,200,000 ms; default 240,000 = 4m; fails closed in blocking mode).',
      'advanced.planningResearchTimeoutMs.label': 'Planning research timeout (ms)',
      'advanced.planningResearchTimeoutMs.hint': 'Max time per read-only subagent in mission_planning_research (60,000–7,200,000 ms; default 300,000 = 5m).',
      'advanced.activationWaitTimeoutMs.label': 'Subagent activation wait timeout (ms)',
      'advanced.activationWaitTimeoutMs.hint': 'Max wait for a Mission subagent activation to become ready/settled per dispatch call (10,000–600,000 ms; default 120,000 = 2m).',
      'advanced.transientMaxRetries.label': 'Upstream transient max retries',
      'advanced.transientMaxRetries.hint': 'Auto-retries on transient upstream/network errors (0–5; default 2).',
      'advanced.stallThresholdIdleMs.label': 'Watchdog idle stall threshold (ms)',
      'advanced.stallThresholdIdleMs.hint': 'Idle time without stream/activity before marking stalled (30,000–3,600,000; default 180,000).',
      'advanced.stallThresholdShellMs.label': 'Watchdog shell hang threshold (ms)',
      'advanced.stallThresholdShellMs.hint': 'Shell tool wait before marking stalled (60,000–3,600,000; default 360,000).',
      'advanced.stallThresholdToolMs.label': 'Watchdog tool hang threshold (ms)',
      'advanced.stallThresholdToolMs.hint': 'Non-shell tool wait before marking stalled (30,000–3,600,000; default 120,000).',
      'advanced.stallRepeatErrorStreak.label': 'Watchdog repeat error streak',
      'advanced.stallRepeatErrorStreak.hint': 'Consecutive identical tool errors before marking stalled (2–20; default 5).',
      'advanced.maxMissionTasks.label': 'Max proposed Mission tasks',
      'advanced.maxMissionTasks.hint': 'Maximum tasks allowed in a single mission_propose_plan call (1–64; default 16).',
      'advanced.maxMilestones.label': 'Max milestones per Mission',
      'advanced.maxMilestones.hint': 'Maximum milestones in one Mission plan (1–64; default 32).',
      'advanced.maxAssertions.label': 'Max contract assertions',
      'advanced.maxAssertions.hint': 'Maximum validation contract assertions in one Mission (1–512; default 256).',
      'advanced.planQualityMinDescStandard.label': 'Min worktree description (auto, chars)',
      'advanced.planQualityMinDescStandard.hint': 'Min task description length for auto multi-worktree plans (0–500; default 80; 0 disables).',
      'advanced.planQualityMinDescDeep.label': 'Min worktree description (deep, chars)',
      'advanced.planQualityMinDescDeep.hint': 'Min task description length for deep planning plans (0–500; default 120; 0 disables).',
      'advanced.maxResearchAgents.label': 'Max parallel research subagents',
      'advanced.maxResearchAgents.hint': 'Maximum concurrent read-only agents in mission_planning_research (1–3; default 3).',
      'advanced.maxResearchSummaryChars.label': 'Max research summary (chars)',
      'advanced.maxResearchSummaryChars.hint': 'Inline summary character cap returned per research subagent (1,000–24,000; default 6,000).',
      'advanced.maxPersonaChars.label': 'Max Agency persona overlay (chars)',
      'advanced.maxPersonaChars.hint': 'Character cap for Worker Agency persona prompt section (1,000–24,000; default 6,000).',
      'advanced.maxSkillChars.label': 'Max skill snippet (chars)',
      'advanced.maxSkillChars.hint': 'Character cap per approved skill injected into Worker prompts (1,000–24,000; default 6,000).',
      'advanced.maxDispatchPromptChars.label': 'Max subagent prompt (chars)',
      'advanced.maxDispatchPromptChars.hint': 'Prompt length ceiling for Worker, Validator, and Advisor subagents (16,000–200,000; default 64,000).',
      'advanced.maxWarmRetryContextChars.label': 'Max Warm Retry context (chars)',
      'advanced.maxWarmRetryContextChars.hint': 'Bounded Warm Retry context injected on reused worktrees (1,000–32,000; default 8,000).',
      'advanced.missionGoalMaxRounds.label': 'Goal UI max rounds',
      'advanced.missionGoalMaxRounds.hint': 'maxGoalRounds assigned to the synchronized DSH Goal bar (5–200; default 48).',
      'budget.title': 'Validation budget',
      'budget.maxRounds.label': 'Rounds per budget unit',
      'budget.maxRounds.hint': 'Maximum validation rounds for each budget unit (1–12, default 3). In dual mode, Scrutiny and User Testing each get this independent allowance.',
      'budget.scope.label': 'Budget scope',
      'budget.scope.hint': 'Per milestone gives every milestone its own allowance (default). Mission keeps one shared allowance for the whole Mission.',
      'budget.scope.milestone': 'Per milestone (recommended)',
      'budget.scope.mission': 'Whole Mission',
      'budget.scope.summary': 'Each milestone gets {max} Scrutiny + {max} User Testing rounds in dual mode ({max} total in single mode).',
      'budget.scope.summaryMission': 'The whole Mission shares {max} Scrutiny + {max} User Testing rounds in dual mode ({max} total in single mode).',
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
      'error.leadAutoApproveSensitive': 'leadAutoApproveSensitive must be a boolean.',
      'error.repoMirrorMaxKeep': 'repoMirrorMaxKeep must be an integer from 1 to 50.',
      'warn.validatorCollision': 'Validator ({validator}) uses the same model as Worker ({model}); self-review bias is possible.',
      'actions.save': 'Save configuration',
      'actions.saveAnyway': 'Save without catalog check',
      'actions.saving': 'Saving…',
      'actions.applyAgain': 'Apply again',
      'actions.reset': 'Reset',
      'actions.retry': 'Retry',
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
      'error.workerSoftWrapUpLeadMs': 'workerSoftWrapUpLeadMs must be 0 or an integer from 30,000 to 600,000.',
      'error.validatorTimeoutMs': 'validatorTimeoutMs must be 0 or an integer from 60,000 to 7,200,000.',
      'error.reviewTimeoutMs': 'reviewTimeoutMs must be 0 or an integer from 60,000 to 86,400,000.',
      'error.disposeGraceMs': 'disposeGraceMs must be an integer from 5,000 to 120,000.',
      'error.autoEnableTeams': 'autoEnableTeams must be a boolean.',
      'error.stateTtlDays': 'stateTtlDays must be an integer from 0 to 365.',
      'error.stallAutoAbortMs': 'stallAutoAbortMs must be 0 or an integer from 60,000 to 7,200,000.',
      'error.maxAdvisorRounds': 'maxAdvisorRounds must be an integer from 0 to 5.',
      'error.advisorMode': 'advisorMode must be blocking, advisory, on_demand, or off.',
      'error.advisorLenses': 'advisorLenses must be "auto" or valid lenses from technical, delivery, security, domain.',
      'error.gateCommands': 'gateCommands supports at most 16 single-line commands (<= 512 chars each).',
      'error.maxPlanCriticRounds': 'maxPlanCriticRounds must be an integer from 0 to 5.',
      'error.planCriticMode': 'planCriticMode must be blocking, advisory, on_demand, or off.',
      'error.planningMcpGroups': 'planningMcpGroups supports at most 16 valid mcp:* or comma-separated group names.',
      'error.advisorTimeoutMs': 'advisorTimeoutMs must be an integer from 60,000 to 7,200,000.',
      'error.planCriticTimeoutMs': 'planCriticTimeoutMs must be an integer from 60,000 to 7,200,000.',
      'error.planningResearchTimeoutMs': 'planningResearchTimeoutMs must be an integer from 60,000 to 7,200,000.',
      'error.activationWaitTimeoutMs': 'activationWaitTimeoutMs must be an integer from 10,000 to 600,000.',
      'error.transientMaxRetries': 'transientMaxRetries must be an integer from 0 to 5.',
      'error.stallThresholdIdleMs': 'stallThresholdIdleMs must be an integer from 30,000 to 3,600,000.',
      'error.stallThresholdShellMs': 'stallThresholdShellMs must be an integer from 60,000 to 3,600,000.',
      'error.stallThresholdToolMs': 'stallThresholdToolMs must be an integer from 30,000 to 3,600,000.',
      'error.stallRepeatErrorStreak': 'stallRepeatErrorStreak must be an integer from 2 to 20.',
      'error.maxMissionTasks': 'maxMissionTasks must be an integer from 1 to 64.',
      'error.maxMilestones': 'maxMilestones must be an integer from 1 to 64.',
      'error.maxAssertions': 'maxAssertions must be an integer from 1 to 512.',
      'error.planQualityMinDescStandard': 'planQualityMinDescStandard must be an integer from 0 to 500.',
      'error.planQualityMinDescDeep': 'planQualityMinDescDeep must be an integer from 0 to 500.',
      'error.maxResearchAgents': 'maxResearchAgents must be an integer from 1 to 3.',
      'error.maxResearchSummaryChars': 'maxResearchSummaryChars must be an integer from 1,000 to 24,000.',
      'error.maxPersonaChars': 'maxPersonaChars must be an integer from 1,000 to 24,000.',
      'error.maxSkillChars': 'maxSkillChars must be an integer from 1,000 to 24,000.',
      'error.maxDispatchPromptChars': 'maxDispatchPromptChars must be an integer from 16,000 to 200,000.',
      'error.maxWarmRetryContextChars': 'maxWarmRetryContextChars must be an integer from 1,000 to 32,000.',
      'error.missionGoalMaxRounds': 'missionGoalMaxRounds must be an integer from 5 to 200.',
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
      'dock.research': '{running} research',
      'dock.critics': '{running} advisor',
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
      'dock.plan': 'Plan',
      'dock.models': 'Models',
      'dock.modelsAria': 'Configure Mission models & environment',
      'dock.blocked': 'Blocked: {reason}',
      'dock.stalledCount': '{count} stalled',
      'dock.blockedTasks': '{count} blocked',
      'dock.awaitingClarification': 'Awaiting clarification',
      'dock.pendingReapproval': 'Plan re-approval required',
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
      'board.viewBoard': 'Board',
      'board.viewPlan': 'Plan',
      'board.viewPlanVersion': 'Plan v{version}',
      'board.viewModels': 'Models',
      'board.openPlanSplit': 'Open plan in split pane',
      'board.finalSummaryHeading': 'Final summary',
      'board.blockedBanner': 'Mission blocked: {reason}',
      'board.awaitingClarificationBanner': 'Planning is awaiting your clarification response.',
      'board.pendingReapprovalBanner': 'Mission objective changed — plan re-approval is required before continuing.',
      'board.artifactOpenFailed': 'Unable to open artifact pane in this session.',
      'board.subagentOpenFailed': 'Unable to open subagent chat in this session.',
      'board.tasksHeading': 'Tasks ({count})',
      'board.noTasks': 'Plan not yet approved — no tasks created.',
      'board.filterAll': 'All',
      'board.filterRunning': 'Running',
      'board.filterPending': 'Pending',
      'board.filterDone': 'Done',
      'board.filterProblems': 'Problems',
      'board.filterMilestoneAll': 'All milestones',
      'board.groupByMilestone': 'Group by milestone',
      'board.searchPlaceholder': 'Search tasks, workers, personas, models…',
      'board.clearFilters': 'Clear filters',
      'board.milestoneFiltered': 'Filtered by {id}',
      'board.noFilteredTasks': 'No tasks match this filter.',
      'board.taskWaiting': 'waiting: {ids}',
      'board.taskOriginFix': 'origin: fix',
      'board.taskOriginFixFor': 'origin: fix ({assertions})',
      'board.taskSalvageable': 'Salvageable · {commits} commit(s)',
      'board.taskPartialCommits': 'Partial · {commits} commit(s)',
      'board.taskReport': 'Report',
      'board.validationHeading': 'Last Validator verdict',
      'board.noValidation': 'No validation run yet.',
      'board.validationBlockers': 'Blockers',
      'board.validationNotes': 'Notes',
      'board.validationFindings': 'Findings ({count})',
      'board.findingSeverity.P0_CONTRACT': 'P0_CONTRACT',
      'board.findingSeverity.P1_REGRESSION': 'P1_REGRESSION',
      'board.findingSeverity.P2_EDGE_NOTE': 'P2_EDGE_NOTE',
      'board.hostGateHeading': 'Host Pre-Validation Gate',
      'board.hostGateStatus.pass': 'PASS',
      'board.hostGateStatus.fail': 'FAIL',
      'board.hostGateStatus.skipped': 'SKIPPED',
      'board.hostGateStatus.error': 'ERROR',
      'board.hostGateFailedCommands': 'Failed commands',
      'board.hostGateCommands': 'Commands',
      'board.hostGateOpenLog': 'Open Host Gate log',
      'board.validationBlockerLedger': 'Blocker Ledger ({count})',
      'board.ledgerCounts': '{resolved} resolved · {unresolved} open',
      'board.ledgerStatus.open': 'open',
      'board.ledgerStatus.resolved': 'resolved',
      'board.ledgerStatus.persistent': 'persistent',
      'board.ledgerStatus.newly_introduced': 'new',
      'board.validationScopeDrift': 'Scope drift warning — prior blockers closed, new unrelated blockers raised',
      'board.validationAssertionResults': 'Assertion results',
      'board.validationAdversarialChecks': 'Adversarial checks',
      'board.validationSameModelWarn': 'Same model as Worker — independence warning',
      'board.validationSameModelTooltip': 'Validator ran on the same model route as Workers; strict falsification mode was enabled, but an independent Validator model is recommended.',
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
      'board.repoMirrorTooltip': 'One-way repo mirror ({mode}): {dir}',
      'board.repoMirrorError': 'Mirror error',
      'board.repoMirrorErrorTooltip': 'Repo mirror failed ({mode}): {error}',
      'board.grantsHeading': 'Capability grants ({count})',
      'board.grantByLead': '+unlocked by Lead',
      'board.grantByUser': '+unlocked by User',
      'board.grantTarget': 'Target: {target}',
      'board.grantGroups': 'Groups',
      'board.grantTools': 'Tools',
      'board.grantSkills': 'Skills',
      'board.grantPersona': 'Persona',
      'artifact.tabTitle': 'Mission artifact',
      'artifact.tabTitleKind': 'Mission artifact · {kind}',
      'artifact.tabTitleReport': 'Mission artifact · {kind} · {name}',
      'artifact.tabTitlePlanVersion': 'Mission plan · {name}',
      'artifact.refresh': 'Refresh',
      'artifact.refreshing': 'Refreshing…',
      'artifact.refreshUnavailable': 'Live reload is unavailable in this pane; reopen the artifact to refresh.',
      'artifact.viewRendered': 'Rendered',
      'artifact.viewRaw': 'Raw',
      'artifact.copy': 'Copy',
      'artifact.copied': 'Copied',
      'artifact.copyFailed': 'Copy failed',
      'artifact.updatedAt': 'Updated {time}',
      'artifact.loading': 'Loading artifact…',
      'artifact.failed': 'Unable to load artifact: {message}',
      'artifact.unavailable': 'Artifact is unavailable for this session.',
      'artifact.empty': 'Artifact is empty.',
      'artifact.errorInvalid': 'Invalid mission artifact address',
      'markdown.copy': 'Copy',
      'markdown.copied': 'Copied',
      'markdown.codeTitle': 'Code',
      'markdown.wrap': 'Wrap lines',
      'markdown.unwrap': 'Unwrap lines',
      'markdown.footnotes': 'Footnotes',
      'planView.locked': 'Approved · Locked',
      'planView.reapprovalRequired': 'Re-approval required',
      'planView.draft': 'Unapproved',
      'planView.version': 'Version',
      'planView.versionOption': 'v{version}',
      'planView.versionLatest': 'v{version} (current)',
      'planView.planHash': 'Hash {hash}',
      'planView.approvedAt': 'Approved {time}',
      'planView.validationMode': 'Validation: {mode}',
      'planView.viewStructured': 'Structured',
      'planView.viewMarkdown': 'Markdown',
      'planView.copyMarkdown': 'Copy Markdown',
      'planView.copyHash': 'Copy plan hash',
      'planView.copied': 'Copied',
      'planView.objectiveHeading': 'Objective',
      'planView.strategyHeading': 'Survey & strategy',
      'planView.noStrategy': 'No survey summary recorded.',
      'planView.routingHeading': 'Approved routing snapshot',
      'planView.routingLead': 'Lead',
      'planView.routingWorker': 'Worker',
      'planView.routingWorkerPool': 'Worker Pool',
      'planView.routingValidator': 'Validator',
      'planView.routingAdvisor': 'Advisor',
      'planView.routingPlanCritic': 'Plan Critic',
      'planView.routingBudget': 'Validation budget: {max} rounds',
      'planView.milestonesHeading': 'Milestones ({count})',
      'planView.tasksHeading': 'Tasks & acceptance criteria ({count})',
      'planView.assertionsHeading': 'Validation contract ({count})',
      'planView.noPlanYet': 'No approved plan is available for this Mission yet.',
      'planView.loadingVersion': 'Loading plan snapshot…',
      'planView.versionLoadError': 'Unable to load plan snapshot: {message}',
      'planView.inspectOnBoard': 'Inspect on Board',
      'planView.writeScopes': 'Write scopes',
      'planView.dependsOn': 'Depends on',
      'planView.assertions': 'Assertions',
      'planView.verifyHint': 'Verify hint',
      'planView.capabilitiesHeading': 'Capabilities & isolation',
      'planView.capabilitiesMode': 'Isolation: {mode}',
      'planView.capabilitiesActiveTokens': 'Active ~{tokens}',
      'planView.capabilitiesSavedTokens': 'Saved ~{tokens}',
      'planView.capabilitiesToolGroups': 'Tool groups',
      'planView.capabilitiesExtraTools': 'Extra tools',
      'planView.capabilitiesSkills': 'Skills',
      'planView.capabilitiesHiddenGroups': 'Hidden groups',
      'planView.capabilitiesReason': 'Rationale',
      'planView.repoMirrorChip': 'Mirror: {dir}',
      'planView.repoMirrorModeOnly': 'Mirror: {mode}',
      'planView.repoMirrorError': 'Mirror error: {error}',
      'planView.designOptionsHeading': 'Design options & trade-offs ({count})',
      'planView.optionChosen': 'Chosen',
      'planView.optionPros': 'Pros',
      'planView.optionCons': 'Cons',
      'planView.risksHeading': 'Risks & mitigations ({count})',
      'planView.riskMitigation': 'Mitigation',
      'planView.taskSkills': 'Skills',
      'planView.taskToolGroups': 'Tool groups',
      'planView.planningGovernanceHeading': 'Interview & Planning Advisory',
      'planView.deepPlanningBadge': 'Deep planning',
      'planView.interviewAsked': 'Interview: {count} asked',
      'planView.interviewStatus.clarified': 'Clarified',
      'planView.interviewStatus.locked_spec': 'Locked spec',
      'planView.interviewStatus.skipped_by_user': 'Skipped by user',
      'planView.interviewDismissed': 'Interview dismissed',
      'planView.interviewDecisions': 'Confirmed decisions',
      'planView.interviewAssumptions': 'Assumptions',
      'planView.advisorBadge': 'Advisor: {verdict}',
      'planView.advisorRuns': '{count} advisor run(s)',
      'planView.advisorLoops': '{count} loop(s)',
      'planView.advisorFindings': '{count} finding(s)',
      'planView.advisorWarnings': '{count} warning(s)',
      'planView.advisorStandby': 'Advisor: Standby',
      'planView.advisorDisabled': 'Advisor: Disabled (0)',
      'planView.criticBadge': 'Advisor: {verdict}',
      'planView.criticRuns': '{count} advisor run(s)',
      'planView.criticFindings': '{count} finding(s)',
      'planView.criticWarnings': '{count} warning(s)',
      'planView.planningModeAuto': 'Planning: Auto',
      'planView.planningModeDeep': 'Planning: Deep',
      'planView.interviewReady': 'Interview: Ready',
      'planView.interviewAwaiting': 'Interview: Awaiting reply',
      'planView.criticStandby': 'Advisor: Standby',
      'planView.criticDisabled': 'Advisor: Disabled (0)',
      'planView.assertionSynthesized': 'synthesized',
      'advisory.confidence': 'Confidence: {level}',
      'advisory.confidence.high': 'high',
      'advisory.confidence.medium': 'medium',
      'advisory.confidence.low': 'low',
      'advisory.stance': 'Stance: {stance}',
      'advisory.stance.ENDORSE': 'ENDORSE',
      'advisory.stance.SUGGEST_IMPROVEMENTS': 'SUGGEST_IMPROVEMENTS',
      'advisory.stance.CAUTION': 'CAUTION',
      'advisory.lensesHeading': 'Lenses',
      'advisory.lens.technical': 'Architecture & Trade-offs',
      'advisory.lens.security': 'Risk & Edge-cases',
      'advisory.lens.domain': 'Domain & UX',
      'advisory.lens.delivery': 'Execution & Process',
      'advisory.strengthsHeading': 'Strengths ({count})',
      'advisory.criticalFindingsHeading': 'Critical findings ({count})',
      'advisory.gapsHeading': 'Gaps to add ({count})',
      'advisory.risksHeading': 'Identified risks ({count})',
      'advisory.challengeQuestionsHeading': 'Challenge questions ({count})',
      'advisory.openQuestionsHeading': 'Open questions ({count})',
      'advisory.tradeoffsHeading': 'Trade-offs & alternatives ({count})',
      'advisory.recommendationsHeading': 'Recommendations ({count})',
      'advisory.resourcesHeading': 'Recommended resources ({count})',
      'advisory.openReport': 'Advisor report',
      'advisory.prosLabel': 'Pros',
      'advisory.consLabel': 'Cons',
      'advisory.mitigationLabel': 'Mitigation',
      'advisory.currentPlanLabel': 'Current',
      'advisory.alternativeLabel': 'Alternative',
      'advisory.recommendationLabel': 'Recommendation',
      'advisory.impactLabel': 'Impact',
      'advisory.additionLabel': 'Suggested addition',
      'task.status.blocked': 'blocked',
      'task.blockReason.needs_scope': 'Needs write scope',
      'task.blockReason.needs_capability': 'Needs capability',
      'task.blockReason.missing_dependency': 'Missing dependency',
      'task.blockReason.ambiguous_contract': 'Ambiguous contract',
      'task.blockReason.external_blocker': 'External blocker',
      'agents.heading': 'Active agents ({count})',
      'agents.headingIdle': 'Agents ({count} recent)',
      'agents.runningCount': '{count} running',
      'agents.showRecent': 'Show recent ({count})',
      'agents.hideRecent': 'Hide recent',
      'agents.recentHeading': 'Recent agents',
      'agents.empty': 'No Workers or Validators are currently running.',
      'agents.role.worker': 'Worker',
      'agents.role.validator': 'Validator',
      'agents.role.scrutiny': 'Scrutiny',
      'agents.role.userTesting': 'User Testing',
      'agents.role.planningAdvisor': 'Planning Advisor',
      'agents.role.planningCritic': 'Plan Critic',
      'agents.role.research': 'Research',
      'agents.role.codebaseScout': 'Codebase Scout',
      'agents.role.capabilityCurator': 'Capability Curator',
      'agents.role.webResearcher': 'Web Researcher',
      'agents.state.running': 'running',
      'agents.state.retrying': 'Retrying',
      'agents.state.stopping': 'stopping',
      'agents.state.completed': 'completed',
      'agents.state.failed': 'failed',
      'agents.state.timeout': 'timeout',
      'agents.state.stopped': 'stopped',
      'agents.inspectChat': 'Inspect Live Chat',
      'agents.openReport': 'Report',
      'agents.currentTool': 'Tool: {name}',
      'agents.idle': 'Waiting / thinking…',
      'agents.toolStats': '{calls} calls · {errors} err',
      'agents.guardDenials': '{count} guard denied',
      'agents.retryBadge': 'Retry {attempt}/{max}',
      'agents.retryNotice': 'Retry {attempt}/{max}: {reason}',
      'agents.recentTools': 'Recent tools',
      'agents.recentGuardDenials': 'Recent guard denials ({count})',
      'agents.survivedHmr': 'resumed',
      'agents.rescueStuck': 'Rescue',
      'agents.rescueAgentAria': 'Rescue agent {target}',
      'agents.stall.warning': 'Slow · warning',
      'agents.stall.stalled': 'Stalled',
      'agents.stallReason.idle_no_stream': 'No stream/activity',
      'agents.stallReason.shell_tool_hang': 'Long shell command',
      'agents.stallReason.tool_hang': 'Tool call hung',
      'agents.stallReason.repeat_tool_errors': 'Repeated tool errors',
      'agents.idleDuration': 'Idle {duration}',
      'agents.repeatErrors': '{count} repeat err',
      'agents.warmRetry': 'Warm Retry',
      'agents.targetTask': 'Task {id}',
      'agents.targetMilestone': 'Milestone {id}',
      'drawer.back': 'Back',
      'drawer.close': 'Close task details',
      'drawer.aria': 'Task details: {id}',
      'drawer.assignedWorker': 'Assigned Worker',
      'drawer.unassigned': 'Unassigned',
      'drawer.attempt': 'attempt #{count}',
      'drawer.descriptionHeading': 'Description & acceptance criteria',
      'drawer.noDescription': 'No description recorded.',
      'drawer.dependenciesHeading': 'Dependencies',
      'drawer.blockedBy': 'Blocked by',
      'drawer.blocks': 'Blocks',
      'drawer.writeScopesHeading': 'Write scopes',
      'drawer.capabilitiesHeading': 'Task capabilities',
      'drawer.taskSkills': 'Skills',
      'drawer.taskToolGroups': 'Tool groups',
      'drawer.diagnosticsHeading': 'Status & diagnostics',
      'drawer.conflictFiles': 'Conflict files',
      'drawer.scopeViolations': 'Out-of-scope paths',
      'drawer.lastError': 'Last error',
      'drawer.lastSummary': 'Last summary',
      'drawer.gitBranch': 'Branch',
      'drawer.gitCommit': 'Commit',
      'drawer.commitsCount': '{count} commit(s)',
      'drawer.dirtyFilesCount': '{count} dirty',
      'drawer.assertionsHeading': 'Linked assertions ({count})',
      'drawer.noAssertions': 'No linked assertions.',
      'drawer.runHistoryHeading': 'Run history ({count})',
      'drawer.reportsHeading': 'Reports',
      'drawer.inspectWorkerChat': 'Inspect Live Chat',
      'drawer.openWorkerReport': 'Worker report',
      'drawer.openValidatorReport': 'Validator report',
      'drawer.blockInfoHeading': 'Escalation & blocker details',
      'drawer.blockReasonCode': 'Reason',
      'drawer.blockRequestedScopes': 'Requested write scopes',
      'drawer.blockRequestedGroups': 'Requested tool groups',
      'drawer.blockRequestedSkills': 'Requested skills',
      'drawer.blockBlockingDep': 'Blocking dependency',
      'drawer.blockPartialProgress': 'Partial progress',
      'drawer.scopeExpansionsHeading': 'Scope expansions ({count})',
      'drawer.salvageableHeading': 'Timed-out partial commits',
      'drawer.salvageableReady': 'Clean & in-scope (salvageable)',
      'drawer.salvageablePartial': 'Partial commits (needs review)',
      'drawer.salvageableDirty': '{count} uncommitted file(s)',
      'drawer.salvageableOutOfScope': 'Out-of-scope paths in timed-out diff',
      'drawer.salvageableChangedFiles': 'Changed files',
      'drawer.warmRetry': 'Warm Retry',
      'drawer.cleanReset': 'Clean Reset',
      'drawer.stallAlertHeading': 'Stall watchdog alert',
      'board.noAssertions': 'No contract assertions declared (Validator confirms task criteria).',
      'board.assertionRequired': 'required',
      'board.assertionEvidence': 'Evidence',
      'board.assertionVerifyHint': 'Verify hint',
      'board.validationHistoryHeading': 'Validation history ({count})',
      'board.validationHistoryShowing': 'Showing latest {shown} of {total}',
      'board.validationHistoryShowAll': 'Show all ({total})',
      'board.validationHistoryShowLess': 'Show fewer',
      'board.noValidationHistory': 'No validation rounds recorded yet.',
      'board.validationMeta': 'round {round} · attempt {attempt}',
      'board.integrated': 'integrated',
      'board.conflictFiles': 'conflict ({count} files)',
      'board.outOfScopeFiles': 'out_of_scope ({count} files)',
      'board.commit': 'commit {sha}',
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
      'cmd.doctor.label': 'Environment doctor',
      'cmd.doctor.detail': 'Check Git, shell, platform, and FS fallback readiness (/mission doctor)',
      'cmd.board.label': 'Mission board',
      'cmd.board.detail': 'Open the Mission Board sidebar or show Agent Teams tasks (/mission board)',
      'cmd.history.label': 'Mission history',
      'cmd.history.detail': 'List recent missions from the durable history index and resume one by id (/mission history)',
      'cmd.worktrees.label': 'Mission worktrees',
      'cmd.worktrees.detail': 'Inspect managed Git worktrees and unmerged changes (/mission worktrees)',
      'cmd.advise.label': 'Advise candidate plan',
      'cmd.advise.detail': 'Run on-demand Unified Planning Advisory on the candidate plan (/mission advise)',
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
      'models.scopeAria': 'Configuration scope',
      'models.scopeProject': 'This Project ({name})',
      'models.scopeProjectGeneric': 'This Project',
      'models.scopeGlobal': 'Global Default',
      'models.loading': 'Loading project configuration…',
      'models.projectUnavailableFallback': 'Per-project configuration is unavailable in this environment; showing Global Default settings.',
      'models.errorNoWorkspace': 'No workspace directory is bound to this session yet. Open or start a chat inside a project workspace, then click Retry — or configure Global Default.',
      'models.errorSessionInactive': 'This session is not active on the Host yet. Send a message or click Retry — or configure Global Default.',
      'models.switchGlobal': 'Open Global Default',
      'models.statusCustom': 'Custom project config',
      'models.statusInheriting': 'Inheriting global defaults',
      'models.effectiveStripHeading': 'Effective routes',
      'models.activeMissionNote': 'A Mission is currently active — updated routes will apply to subsequent dispatch and validation waves.',
      'models.saveProject': 'Save for This Project',
      'models.resetGlobal': 'Reset to Global Defaults',
      'models.savedProject': 'Saved per-project configuration for this workspace.',
      'models.resetProjectDone': 'Reset complete — this project now inherits Global Defaults.',
      'models.updatedAt': 'Updated {time}',
      'doctor.title': 'Environment Doctor',
      'doctor.recheck': 'Re-check',
      'doctor.rechecking': 'Checking…',
      'doctor.overall.ok': 'Healthy',
      'doctor.overall.warn': 'Warnings',
      'doctor.overall.error': 'Action required',
      'doctor.gitState': 'Git: {state}',
      'doctor.shellTool': 'Shell: {tool}',
      'doctor.shellNone': 'none',
      'doctor.fsFallbackActive': 'FS fallback active',
      'doctor.fsFallbackStandby': 'FS fallback standby',
      'doctor.checkedAt': 'Checked {time}',
      'doctor.installHint': 'Fix command',
      'doctor.noChecks': 'No environment checks reported.',
      'doctor.bannerError': 'Environment issue detected — check Git/shell setup before running write tasks.',
      'doctor.bannerWarn': 'Environment warning — review Git/shell status or enable FS fallback in Models.',
      'doctor.bannerAction': 'Open Models',
      'doctor.bannerDismiss': 'Dismiss environment alert',
      'turnTail.role.advisor': 'Plan Advisor',
      'turnTail.role.critic': 'Plan Critic',
      'turnTail.role.validator': 'Mission Validator',
      'turnTail.role.validatorScrutiny': 'Validator · Scrutiny',
      'turnTail.role.validatorUserTesting': 'Validator · User Testing',
      'turnTail.copy': 'Copy JSON',
      'turnTail.copied': 'Copied',
      'turnTail.showRawJson': 'Raw JSON',
      'turnTail.hideRawJson': 'Hide JSON',
      'turnTail.blockersHeading': 'Blockers ({count})',
      'turnTail.findingsHeading': 'Findings ({count})',
      'turnTail.assertionsHeading': 'Assertions ({count})',
      'turnTail.notesHeading': 'Notes ({count})',
      'turnTail.warningsHeading': 'Warnings ({count})',
      'turnTail.adversarialHeading': 'Adversarial checks ({count})',
      'turnTail.knowledgeHeading': 'Knowledge notes ({count})',
      'turnTail.showExtras': 'Show checks & notes ({count})',
      'turnTail.hideExtras': 'Hide checks & notes',
      'turnTail.showVerifiedPaths': 'Show verified paths ({count})',
      'turnTail.hideVerifiedPaths': 'Hide verified paths',
      'dock.validationDual': 'S {sUsed}/{sMax} · UT {utUsed}/{utMax}',
      'dock.validationDualTooltip': 'Active budget ({target}): Scrutiny {sUsed}/{sMax}, User Testing {utUsed}/{utMax}; Mission totals: {used} round(s), {attempts} attempt(s) ({failed} errored).',
      'board.milestoneBudgetDual': 'S {sUsed}/{sMax} · UT {utUsed}/{utMax}',
      'board.viewKanban': 'Kanban',
      'board.viewKanbanAria': 'Toggle Kanban board view for tasks',
      'board.kanbanCol.pending': 'Pending',
      'board.kanbanCol.running': 'Running',
      'board.kanbanCol.problems': 'Problems',
      'board.kanbanCol.done': 'Done',
      'board.kanbanEmptyCol': 'Empty',
      'board.kanbanChat': 'Chat',
      'board.progressSummary': '{done}/{total} done ({pct}%)',
      'board.progressAria': 'Mission task progress: {pct}% complete',
      'board.stepperAria': 'Mission workflow stage',
      'board.milestoneStripAria': 'Milestone progress overview',
      'board.milestoneChipTooltip': '{id} — {title} ({done}/{total} tasks) · Click to filter tasks',
      'board.dualValPending': 'Awaiting run',
      'board.dualValSkipped': 'Skipped',
      'board.floatBtn': 'Pop out',
      'board.dockBtn': 'Dock',
      'board.floatPanel': 'Pop out Mission Board into a floating panel',
      'board.dockPanel': 'Dock Mission Board back into the right sidebar',
      'board.openCockpit': 'Cockpit',
      'board.openCockpitAria': 'Open full-width Mission Control cockpit view',
      'cockpit.viewTab': 'Mission Control',
      'cockpit.title': 'Mission Control',
      'cockpit.emptyBadge': 'Standby',
      'cockpit.emptyTitle': 'No Mission is active in this session',
      'cockpit.emptyDesc': 'Start an orchestrated Mission from Chat to unlock live agent topology, task dependency DAG, execution timeline, and validation convergence analytics.',
      'cockpit.emptyHintPrefix': 'Run',
      'cockpit.emptyHintOr': 'or',
      'cockpit.backToChat': 'Back to Chat',
      'cockpit.openSidebarBoard': 'Sidebar Board',
      'cockpit.openModelsDoctor': 'Models & Doctor',
      'cockpit.subviewAria': 'Mission Control sections',
      'cockpit.subview.overview': 'Overview',
      'cockpit.subview.topology': 'Topology',
      'cockpit.subview.timeline': 'DAG & Timeline',
      'cockpit.subview.quality': 'Quality & Matrix',
      'cockpit.subview.kanban': 'Kanban',
      'cockpit.section.topology': 'Live Agent Topology',
      'cockpit.section.quality': 'Validation Matrix & Blocker Convergence',
      'cockpit.section.dag': 'Task Dependency DAG & Critical Path',
      'cockpit.section.gantt': 'Execution Timeline & Deadlines',
      'cockpit.kpi.hudAria': 'Mission executive metrics',
      'cockpit.kpi.completionTitle': 'Completion & Throughput',
      'cockpit.kpi.tasksDone': '{done}/{total} done',
      'cockpit.kpi.running': '{count} running',
      'cockpit.kpi.problems': '{count} issues',
      'cockpit.kpi.pending': '{count} pending',
      'cockpit.kpi.activeMilestone': 'Active: {id}',
      'cockpit.kpi.noTasks': 'No tasks yet',
      'cockpit.kpi.validationTitle': 'Validation Budget',
      'cockpit.kpi.scrutiny': 'Scrutiny',
      'cockpit.kpi.userTesting': 'User Testing',
      'cockpit.kpi.singleValidation': 'Validation',
      'cockpit.kpi.exhausted': 'Exhausted',
      'cockpit.kpi.poolTitle': 'Worker Pool & Host Quota',
      'cockpit.kpi.slotsUsed': '{active}/{max} slots',
      'cockpit.kpi.slotsAria': 'Host active subagent slots: {active} of {max}',
      'cockpit.kpi.modelsLabel': 'Model distribution',
      'cockpit.kpi.noModels': 'No routed tasks yet',
      'cockpit.kpi.shieldTitle': 'Context Shield & Security',
      'cockpit.kpi.groupsActive': '{active} active',
      'cockpit.kpi.groupsHidden': '{hidden} hidden ({tools} tools)',
      'cockpit.kpi.savedTokens': '~{tokens} saved',
      'cockpit.kpi.hostTokensLabel': 'Host tokens',
      'cockpit.kpi.hostTokensUnavailable': '— (unreported)',
      'cockpit.kpi.guardClean': '0 denials',
      'cockpit.kpi.guardDenials': '{count} guard denial(s)',
      'cockpit.quality.panelAria': 'Mission quality and validation analytics',
      'cockpit.quality.matrixTitle': 'Assertion × Verifier Matrix',
      'cockpit.quality.matrixEmpty': 'No validation contract assertions defined yet.',
      'cockpit.quality.colAssertion': 'Assertion',
      'cockpit.quality.colWorker': 'Worker',
      'cockpit.quality.colHostGate': 'Host Gate',
      'cockpit.quality.colScrutiny': 'Scrutiny',
      'cockpit.quality.colUserTesting': 'User Test',
      'cockpit.quality.statusPass': 'Pass',
      'cockpit.quality.statusFail': 'Fail',
      'cockpit.quality.statusBlocked': 'Blocked',
      'cockpit.quality.statusPending': 'Pending',
      'cockpit.quality.statusSkipped': 'Skipped',
      'cockpit.quality.statusNa': 'N/A',
      'cockpit.quality.evidenceLabel': 'Evidence',
      'cockpit.quality.noEvidence': 'No verification evidence recorded yet.',
      'cockpit.quality.findingsLabel': 'Findings ({count})',
      'cockpit.quality.linkedTasksLabel': 'Linked tasks',
      'cockpit.quality.synthesizedTag': 'synthesized',
      'cockpit.quality.chartTitle': 'Blocker Convergence',
      'cockpit.quality.chartEmpty': 'No validation rounds recorded yet. Run validation to track blocker burn-down.',
      'cockpit.quality.chartAria': 'Blocker convergence burn-down across {count} validation rounds',
      'cockpit.quality.legendResolved': 'Resolved',
      'cockpit.quality.legendOpenPersistent': 'Open / Persistent',
      'cockpit.quality.legendNewBlockers': 'New / Blockers',
      'cockpit.quality.resolvedTotal': '{count} resolved',
      'cockpit.quality.openTotal': '{count} open',
      'cockpit.quality.scopeDriftBadge': 'Scope Drift',
      'cockpit.topology.heading': 'Live Agent Topology',
      'cockpit.topology.svgAria': 'Mission live agent orchestration topology',
      'cockpit.topology.colLead': 'Lead Architect',
      'cockpit.topology.colPlanningAgents': 'Planning Agents',
      'cockpit.topology.colWorkers': 'Workers & Tasks',
      'cockpit.topology.colWorkersCount': 'Workers & Tasks ({shown}/{total})',
      'cockpit.topology.colPlanReview': 'Plan Review',
      'cockpit.topology.colIntegration': 'Integration Hub',
      'cockpit.topology.colValidation': 'Validation Pipeline',
      'cockpit.topology.leadTitle': 'Lead Architect',
      'cockpit.topology.leadPaused': 'Paused',
      'cockpit.topology.leadBlocked': 'Blocked',
      'cockpit.topology.leadClarification': 'Awaiting clarification',
      'cockpit.topology.leadReapproval': 'Re-approval needed',
      'cockpit.topology.leadStandby': 'Standby',
      'cockpit.topology.scoutCodebase': 'Codebase Scout',
      'cockpit.topology.scoutWeb': 'Web Researcher',
      'cockpit.topology.scoutCapabilities': 'Capability Curator',
      'cockpit.topology.planAdvisor': 'Plan Advisor',
      'cockpit.topology.workerStandby': 'Worker Pool',
      'cockpit.topology.workerStandbySub': 'Ready for next wave',
      'cockpit.topology.planReviewTitle': 'Plan Review Card',
      'cockpit.topology.planReviewPending': 'Awaiting approval',
      'cockpit.topology.planReviewApproved': 'Approved · v{version}',
      'cockpit.topology.planReviewDrafting': 'Drafting · {count} tasks',
      'cockpit.topology.integrationTitle': 'Integration Hub',
      'cockpit.topology.integrationCount': '{count} integrated',
      'cockpit.topology.integrationConflicts': '{count} conflicts',
      'cockpit.topology.integrationOutOfScope': '{count} out-of-scope',
      'cockpit.topology.integrationPending': 'Awaiting commits',
      'cockpit.topology.hostGate': 'Host Gate',
      'cockpit.topology.scrutiny': 'Scrutiny',
      'cockpit.topology.userTesting': 'User Testing',
      'cockpit.topology.handoffBoth': 'both',
      'cockpit.topology.feedbackLoop': 'verdict → lead',
      'cockpit.topology.planningFeedback': 'review → lead',
      'cockpit.topology.activeCount': '{count} active',
      'cockpit.topology.stalledCount': '{count} stalled',
      'cockpit.topology.legendActive': 'Active',
      'cockpit.topology.legendWrapup': 'Wrap-up',
      'cockpit.topology.legendWarn': 'Warn / Stall',
      'cockpit.topology.legendDone': 'Done',
      'cockpit.topology.wrapUpLeft': 'Wrap-up · {time}',
      'cockpit.topology.idleAge': 'idle {time}',
      'cockpit.topology.statusIdle': 'Standby',
      'cockpit.topology.statusSkipped': 'Skipped',
      'cockpit.topology.statusSingle': 'Single mode',
      'cockpit.topology.statusRunning': 'Running',
      'cockpit.topology.statusStalled': 'Stalled',
      'cockpit.topology.statusSlow': 'Slow',
      'cockpit.topology.feedAgentsHeading': 'Live & Stalled Agents',
      'cockpit.topology.feedEventsHeading': 'Live Pulse Feed',
      'cockpit.topology.actionChat': 'Chat',
      'cockpit.topology.actionInspect': 'Inspect',
      'cockpit.topology.actionRescue': 'Rescue',
      'cockpit.topology.actionRescueAria': 'Rescue {target}',
      'cockpit.topology.eventJustNow': 'just now',
      'cockpit.topology.eventAgo': '{time} ago',
      'cockpit.topology.eventKind.dispatch': 'Dispatch',
      'cockpit.topology.eventKind.worker_complete': 'Worker Done',
      'cockpit.topology.eventKind.integration': 'Integration',
      'cockpit.topology.eventKind.validation_start': 'Validate',
      'cockpit.topology.eventKind.validation_handoff': 'Handoff',
      'cockpit.topology.eventKind.validation_verdict': 'Verdict',
      'cockpit.topology.eventKind.wake': 'Wake',
      'cockpit.topology.eventKind.wrapup': 'Wrap-up',
      'cockpit.topology.eventKind.stall': 'Stall',
      'cockpit.topology.eventKind.escalation': 'Escalate',
      'cockpit.topology.eventKind.guard_denial': 'Guard',
      'cockpit.topology.eventKind.advisory': 'Advisor',
      'cockpit.dag.title': 'Task Dependency DAG & Critical Path',
      'cockpit.dag.empty': 'No mission tasks yet. Once the plan defines tasks and milestones, their dependency DAG and critical path appear here.',
      'cockpit.dag.svgAria': 'Mission task dependency graph grouped by milestone',
      'cockpit.dag.criticalSummary': 'Critical path: {count} task(s)',
      'cockpit.dag.criticalSummaryWithTime': 'Critical path: {count} task(s) · {duration}',
      'cockpit.dag.taskCount': '{count} task(s)',
      'cockpit.dag.legend.critical': 'Critical Path',
      'cockpit.dag.legend.waiting': 'Waiting / blockedBy',
      'cockpit.dag.legend.superseded': 'Superseded / Fix',
      'cockpit.dag.legend.warmRetry': 'Warm Retry',
      'cockpit.dag.badge.fix': 'FIX',
      'cockpit.dag.badge.readonly': 'RO',
      'cockpit.dag.badge.worktree': 'WT',
      'cockpit.dag.badge.superseded': 'Superseded',
      'cockpit.dag.badge.warmRetry': 'Warm Retry',
      'cockpit.dag.nodeAria': 'Task {id}: {subject} ({status})',
      'cockpit.dag.nodeAriaCritical': 'Task {id}: {subject} ({status}, on critical path)',
      'cockpit.gantt.title': 'Execution & Validation Timeline',
      'cockpit.gantt.empty': 'No timestamped agent runs yet. Live planning scouts, workers, and validators will populate this timeline as they run.',
      'cockpit.gantt.span': 'Span: {duration}',
      'cockpit.gantt.activeCount': '{count} live',
      'cockpit.gantt.now': 'Now',
      'cockpit.gantt.lane.planning': 'Planning',
      'cockpit.gantt.lane.worker': 'Worker {index}',
      'cockpit.gantt.lane.validation': 'Validation',
      'cockpit.gantt.legend.running': 'Running',
      'cockpit.gantt.legend.done': 'Done / Pass',
      'cockpit.gantt.legend.wrapUp': 'Wrap-up (T-{lead})',
      'cockpit.gantt.legend.deadline': 'Deadline',
      'cockpit.gantt.legend.warmRetry': 'Warm Retry',
      'cockpit.gantt.marker.wrapUp': 'Soft wrap-up marker (T-{lead})',
      'cockpit.gantt.marker.deadline': 'Hard deadline ({duration})',
      'cockpit.gantt.retryBadge': '↻×{count}',
      'cockpit.gantt.hostGate': 'Host Gate',
      'cockpit.gantt.scrutiny': 'Scrutiny',
      'cockpit.gantt.userTesting': 'User Testing',
      'cockpit.gantt.validator': 'Validator',
      'cockpit.gantt.scout': 'Scout',
      'cockpit.gantt.advisor': 'Advisor',
      'cockpit.gantt.inspectBar': 'Inspect {label}',
    })

    const DICT_VI = Object.freeze({
      'summary': 'Cấu hình model và tham số vận hành cho Mission Pilot',
      'form.intro': 'Cấu hình model cho 3 vai trò của Mission trên WebUI. Nếu chọn Lead khác phiên hiện tại, Mission sẽ tự chuyển phiên sang model đó khi bắt đầu. Để trống Worker hoặc Validator sẽ kế thừa từ Lead.',
      'form.loading': 'Đang đọc cấu hình Mission…',
      'form.unavailable': 'Cấu hình Mission chưa được Host cung cấp. Kiểm tra plugin Mission Pilot đang bật trong hồ sơ này.',
      'form.empty': 'Chưa có cấu hình để hiển thị.',
      'form.footer': 'Sau khi lưu, gõ /mission để xem trạng thái, hoặc /mission <mục tiêu> trên khung chat WebUI để bắt đầu.',
      'form.projectHint': 'Các thiết lập này là Mặc định toàn cục cho mọi workspace. Để cấu hình ghi đè model riêng theo từng dự án hoặc xem Chẩn đoán môi trường, hãy mở tab Model trong Bảng Mission ở thanh bên phải.',
      'catalog.loading': 'Đang tải danh sách model từ DSH…',
      'catalog.error': 'Không tải được danh sách model.',
      'catalog.errorWithCache': 'Không làm mới được danh sách model; đang hiển thị danh sách đã tải trước đó.',
      'catalog.partial': 'Đã tải danh sách; {count} provider lỗi.',
      'catalog.ready': 'Danh sách model đang có: {count} provider.',
      'catalog.reload': 'Tải lại',
      'role.lead.title': 'Lead',
      'role.lead.hint': 'Để trống để giữ nguyên model hiện tại của phiên chat. Nếu chọn, khi gõ /mission <mục tiêu> hệ thống sẽ tự chuyển phiên sang model này. Phỏng vấn làm rõ yêu cầu cũng chạy trực tiếp trên Lead.',
      'role.worker.title': 'Worker',
      'role.worker.hint': 'Model dùng cho dàn worker chạy song song. Để trống sẽ kế thừa model của Lead.',
      'role.validator.title': 'Validator',
      'role.validator.hint': 'Model dùng cho validator kiểm định độc lập. Để trống sẽ kế thừa model của Lead.',
      'role.scrutinyValidator.title': 'Scrutiny Validator (tuỳ chọn)',
      'role.scrutinyValidator.hint': 'Model rà soát mã/diff chỉ đọc. Để trống sẽ kế thừa route Validator chính.',
      'role.userTestingValidator.title': 'User Testing Validator (tuỳ chọn)',
      'role.userTestingValidator.hint': 'Model kiểm chứng hành vi black-box. Để trống sẽ kế thừa route Validator chính.',
      'role.advisor.title': 'Planning Advisor (tuỳ chọn)',
      'role.advisor.hint': 'Model Advisor chỉ đọc độc lập kết hợp kiểm chứng kỹ thuật 7 bước và tư vấn chiến lược trước khi duyệt. Để trống sẽ kế thừa Scrutiny -> Validator -> Lead.',
      'role.planCritic.title': 'Plan Critic (tuỳ chọn)',
      'role.planCritic.hint': 'Model phản biện kế hoạch độc lập trước khi duyệt. Để trống sẽ kế thừa Scrutiny -> Validator -> Lead.',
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
      'field.provider.inheritAdvisor': '— Kế thừa Scrutiny / Validator / Lead —',
      'field.provider.inheritPlanCritic': '— Kế thừa Scrutiny / Validator / Lead —',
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
      'advanced.hint': 'Thời gian báo kết thúc sớm của Worker, Planning Advisor, lệnh Host Gate, timeout, dừng êm, tự động bật Agent Teams, cô lập năng lực, bản sao .mission/ và thời hạn lưu trạng thái.',
      'advanced.projectHint': 'Ghi đè thời gian báo kết thúc sớm Worker, độ sâu lập kế hoạch, Planning Advisor (chế độ, số vòng, góc nhìn), lệnh Host Gate, nhóm MCP lập kế hoạch, cô lập công cụ, curator, bản sao .mission/ và dự phòng FS cho dự án này (timeout và thời hạn lưu trạng thái nằm ở Mặc định toàn cục).',
      'advanced.workerTimeoutMs.label': 'Timeout Worker (ms)',
      'advanced.workerTimeoutMs.hint': 'Thời gian chờ tối đa mỗi lượt Worker (60.000–7.200.000 ms; mặc định 1.200.000 = 20 phút; 0 để tắt).',
      'advanced.workerSoftWrapUpLeadMs.label': 'Báo trước kết thúc sớm Worker (ms)',
      'advanced.workerSoftWrapUpLeadMs.hint': 'Khoảng thời gian báo trước workerTimeoutMs để Worker tự chốt commit và kết thúc gọn (30.000–600.000 ms; mặc định 240.000 = T - 240s; 0 để tắt mốc báo cố định).',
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
      'advanced.toolIsolation.label': 'Cô lập công cụ',
      'advanced.toolIsolation.hint': 'Giới hạn công cụ hiển thị và khối system prompt theo các nhóm năng lực đã duyệt (mặc định strict).',
      'advanced.toolIsolation.strict': 'Strict — cô lập cả Lead & Worker',
      'advanced.toolIsolation.workersOnly': 'Workers only — Lead giữ toàn bộ công cụ',
      'advanced.toolIsolation.off': 'Tắt — không giới hạn công cụ',
      'advanced.leadAutoApproveSensitive.label': 'Tự duyệt mở khóa nhóm nhạy cảm',
      'advanced.leadAutoApproveSensitive.hint': 'Cho phép Lead tự mở khóa nhóm công cụ nhạy cảm (như Frida, Windows, Android) giữa Mission mà không hỏi người dùng (mặc định tắt).',
      'advanced.capabilityCurator.label': 'Tuyển chọn năng lực (Curator)',
      'advanced.capabilityCurator.hint': 'Cách Lead tuyển chọn công cụ, kỹ năng và persona trong giai đoạn lập kế hoạch (mặc định auto).',
      'advanced.capabilityCurator.auto': 'Tự động — ủy thác khi danh mục lớn',
      'advanced.capabilityCurator.always': 'Luôn chạy — dùng subagent curator riêng',
      'advanced.capabilityCurator.inline': 'Trực tiếp — Lead tự tuyển chọn',
      'advanced.repoMirrorMode.label': 'Bản sao .mission/ trong repo',
      'advanced.repoMirrorMode.hint': 'Sao chép một chiều artifact Mission vào <repo>/.mission/ (tự loại trừ cục bộ khỏi Git; $DSH_HOME vẫn là nguồn chuẩn).',
      'advanced.repoMirrorMode.onApprove': 'Khi duyệt kế hoạch (mặc định)',
      'advanced.repoMirrorMode.onSeal': 'Chỉ khi chốt Mission',
      'advanced.repoMirrorMode.off': 'Tắt — không ghi vào repo',
      'advanced.repoMirrorMaxKeep.label': 'Số Mission giữ trong .mission/',
      'advanced.repoMirrorMaxKeep.hint': 'Số thư mục Mission tối đa giữ lại trong <repo>/.mission/ trước khi tự dọn cũ nhất (1–50; mặc định 10).',
      'advanced.fsInspectFallback.label': 'Dự phòng kiểm tra tệp (FS)',
      'advanced.fsInspectFallback.hint': 'Điều khiển việc nạp công cụ dự phòng thuần Node mission_fs_inspect khi thiếu bash/pwsh hoặc Git (mặc định auto).',
      'advanced.fsInspectFallback.auto': 'Tự động — chỉ nạp khi thiếu shell/Git (mặc định)',
      'advanced.fsInspectFallback.always': 'Luôn bật — luôn nạp mission_fs_inspect',
      'advanced.fsInspectFallback.off': 'Tắt — không nạp mission_fs_inspect',
      'advanced.planningDepth.label': 'Độ sâu lập kế hoạch',
      'advanced.planningDepth.hint': 'Điều khiển mức độ Lead khảo sát mã nguồn và phân tích đánh đổi trước khi đề xuất kế hoạch (mặc định auto).',
      'advanced.planningDepth.auto': 'Thích ứng (mặc định)',
      'advanced.planningDepth.deep': 'Lập kế hoạch chuyên sâu (khảo sát + đánh đổi + cổng kiểm soát chặt)',
      'advanced.advisorMode.label': 'Chế độ Planning Advisor',
      'advanced.advisorMode.hint': 'Blocking (mặc định): thẩm định 7 bước + tư vấn trước thẻ (lỗi/timeout thì dừng không mở thẻ; chạm trần vòng sẽ mở thẻ kèm cảnh báo); Advisory: chạy 1 lượt trước thẻ (fail-open); On-demand: chỉ qua /mission advise; Off: tắt hoàn toàn.',
      'advanced.advisorMode.blocking': 'Blocking — cổng thẩm định chặt trước thẻ (mặc định)',
      'advanced.advisorMode.advisory': 'Advisory — chạy 1 lượt trước thẻ (fail-open)',
      'advanced.advisorMode.on_demand': 'On-demand — chỉ qua /mission advise',
      'advanced.advisorMode.off': 'Off — không bao giờ chạy',
      'advanced.planCriticMode.label': 'Chế độ Plan Critic',
      'advanced.planCriticMode.hint': 'Blocking (mặc định): phản biện deep plan trước thẻ (lỗi/timeout thì dừng không mở thẻ; chạm trần vòng sẽ mở thẻ kèm cảnh báo đỏ); Advisory: mở thẻ trước, Critic chạy nền; On-demand: chỉ qua /mission critic; Off: không bao giờ chạy.',
      'advanced.planCriticMode.blocking': 'Blocking — cổng thẩm định chặt trước thẻ (mặc định)',
      'advanced.planCriticMode.advisory': 'Advisory — mở thẻ trước, Critic chạy nền',
      'advanced.planCriticMode.on_demand': 'On-demand — chỉ qua /mission critic',
      'advanced.planCriticMode.off': 'Off — không bao giờ chạy',
      'planning.state.drafting': 'Đang soạn',
      'planning.state.researching': 'Đang khảo sát',
      'planning.state.validating': 'Đang validate',
      'planning.state.advising': 'Đang tư vấn kế hoạch',
      'planning.state.critiquing': 'Đang phản biện kế hoạch',
      'planning.state.card_open': 'Thẻ duyệt đang mở',
      'planning.state.resumable': 'Có thể mở lại',
      'planning.state.stalled': 'Stalled (lượt Lead kết thúc)',
      'planning.advisoryVerdict': 'Advisor: {verdict}',
      'planning.advisoryCritic': 'Critic tư vấn (advisory): {verdict}',
      'planning.advisorRunning': 'Planning Advisor đang chạy nền',
      'planning.criticRunning': 'Plan Critic đang chạy nền',
      'planning.blockedTitle': 'Lập kế hoạch cần chú ý',
      'planning.blockedReason.lead_turn_ended_without_propose': 'Lượt Lead kết thúc mà chưa đề xuất kế hoạch — lập kế hoạch bị dừng.',
      'planning.blockedReason.card_timeout': 'Thẻ duyệt hết hạn; bản kế hoạch ứng viên đã lưu và có thể đề xuất lại.',
      'planning.blockedReason.card_dismissed': 'Thẻ duyệt đã bị đóng; bản kế hoạch ứng viên đã lưu và có thể đề xuất lại.',
      'planning.blockedReason.card_aborted': 'Thẻ duyệt bị hủy trước khi hoàn tất; bản kế hoạch ứng viên đã lưu và có thể đề xuất lại.',
      'planning.blockedReason.review_card_timeout': 'Thẻ duyệt hết hạn; bản kế hoạch ứng viên đã lưu và có thể đề xuất lại.',
      'planning.blockedReason.contract_validation_failed': 'Validate hợp đồng kế hoạch thất bại — sửa và đề xuất lại.',
      'planning.blockedReason.advisor_cancelled': 'Planning Advisor đã bị hủy.',
      'planning.blockedReason.advisor_timeout': 'Planning Advisor bị timeout ở chế độ blocking — tạm dừng và không mở Thẻ Duyệt.',
      'planning.blockedReason.advisor_error': 'Planning Advisor gặp lỗi ở chế độ blocking — tạm dừng và không mở Thẻ Duyệt.',
      'planning.blockedReason.advisor_revise': 'Planning Advisor yêu cầu chỉnh sửa kế hoạch trước khi mở Thẻ Duyệt.',
      'planning.blockedReason.advisor_required': 'Lượt Planning Advisor trước thẻ cần hoàn tất trước khi mở Thẻ Duyệt.',
      'planning.blockedReason.critic_cancelled': 'Planning Advisor đã bị hủy.',
      'planning.blockedReason.critic_timeout': 'Planning Advisor bị timeout ở chế độ blocking — tạm dừng và không mở Thẻ Duyệt.',
      'planning.blockedReason.critic_error': 'Planning Advisor gặp lỗi ở chế độ blocking — tạm dừng và không mở Thẻ Duyệt.',
      'planning.blockedReason.critic_revise': 'Planning Advisor yêu cầu chỉnh sửa kế hoạch trước khi mở Thẻ Duyệt.',
      'planning.blockedReason.rescued': 'Giai đoạn lập kế hoạch đã được cứu hộ thủ công; hãy tiếp tục hoặc đề xuất lại khi sẵn sàng.',
      'planning.blockedReason.unknown': 'Lập kế hoạch bị chặn: {reason}',
      'planning.resumeHint': 'Tiếp tục lập kế hoạch bằng cách yêu cầu Lead tiếp tục và đề xuất lại kế hoạch.',
      'planning.resumePrompt': 'Tiếp tục lập kế hoạch cho mission "{title}" và gọi mission_propose_plan.',
      'planning.resumeAction': 'Sao chép lệnh tiếp tục',
      'planning.resumeCopied': 'Đã sao chép lệnh tiếp tục',
      'planning.cancelAdvisor': 'Hủy Advisor',
      'planning.cancelAdvisorDone': 'Đã hủy Advisor',
      'planning.cancelCritic': 'Hủy Critic',
      'planning.cancelCriticDone': 'Đã hủy Critic',
      'planning.runAdvise': 'Chạy Advisor',
      'planning.runAdviseDone': 'Đã chạy Advisor',
      'planning.adviseLensLabel': 'Góc nhìn',
      'planning.adviseLensAuto': 'Tự động',
      'planning.qualityWarningsHeading': 'Cảnh báo Check #7 về quy mô & chất lượng ({count})',
      'planning.budget': 'Ngân sách lập kế hoạch đã dùng: {elapsed} / {budget}',
      'planning.diagnosticsGate': 'Cổng: {gate}',
      'dock.planningState.stalled': 'Lập kế hoạch bị dừng',
      'dock.planningState.resumable': 'Lập kế hoạch có thể tiếp tục',
      'advanced.maxAdvisorRounds.label': 'Số vòng Advisor tối đa',
      'advanced.maxAdvisorRounds.hint': 'Số vòng sửa đổi ở chế độ blocking trước khi mở thẻ kèm cảnh báo (0–5; mặc định 2; đặt 0 để tắt chặn Advisor). Advisory/on-demand bỏ qua.',
      'advanced.advisorLenses.label': 'Góc nhìn Advisor (lenses)',
      'advanced.advisorLenses.hint': 'Chọn "Tự động" (khuyến nghị: 1–2 góc nhìn thích ứng theo repo & kế hoạch) hoặc chọn các góc nhìn cụ thể.',
      'advanced.advisorLenses.auto': 'Tự động — thích ứng theo repo & kế hoạch (mặc định)',
      'advanced.advisorLenses.custom': 'Tuỳ chỉnh — chọn góc nhìn cụ thể',
      'advanced.advisorLenses.technical': 'technical — Kiến trúc & Đánh đổi',
      'advanced.advisorLenses.delivery': 'delivery — Thực thi & Quy trình',
      'advanced.advisorLenses.security': 'security — Rủi ro & Biên',
      'advanced.advisorLenses.domain': 'domain — Nghiệp vụ & UX',
      'advanced.gateCommands.label': 'Lệnh Host Pre-Validation Gate',
      'advanced.gateCommands.hint': 'Các lệnh shell tùy chọn để Host chạy xác thực trong integrationWorktree trước Scrutiny (mỗi dòng hoặc cách nhau bởi dấu phẩy, tối đa 16; để trống để tự nhận diện).',
      'advanced.gateCommands.placeholder': 'npm run typecheck\nnpm test',
      'advanced.maxPlanCriticRounds.label': 'Số vòng Plan Critic tối đa',
      'advanced.maxPlanCriticRounds.hint': 'Số vòng phản biện ở chế độ blocking trước khi mở thẻ kèm cảnh báo đỏ (0–5; mặc định 2; đặt 0 để tắt Plan Critic ở blocking). Advisory/on-demand bỏ qua.',
      'advanced.planningMcpGroups.label': 'Nhóm MCP bổ sung khi lập kế hoạch',
      'advanced.planningMcpGroups.hint': 'Danh sách nhóm MCP cách nhau bởi dấu phẩy (vd: mcp:my-docs, mcp:search) được nạp khi lập kế hoạch & nghiên cứu ngoài các MCP tìm kiếm mặc định (exa, tavily, context7, brave, perplexity, firecrawl, fetch, deepwiki).',
      'advanced.stallAutoAbortMs.label': 'Tự ngắt agent treo (ms)',
      'advanced.stallAutoAbortMs.hint': 'Ngưỡng tự động ngắt Worker/Validator bị đánh dấu treo theo mili-giây (60.000–7.200.000; mặc định 0 = chỉ cảnh báo & nút Cứu hộ, không tự ngắt).',
      'advanced.group.timeouts': 'Timeout, thử lại & vòng đời (Chỉ mặc định toàn cục)',
      'advanced.group.watchdog': 'Ngưỡng Stall Watchdog (Chỉ mặc định toàn cục)',
      'advanced.group.scaleAndLimits': 'Quy mô Mission, chất lượng & giới hạn prompt (Chỉ mặc định toàn cục)',
      'advanced.advisorTimeoutMs.label': 'Timeout Planning Advisor (ms)',
      'advanced.advisorTimeoutMs.hint': 'Thời gian chờ tối đa cho Planning Advisor hợp nhất (60.000–7.200.000 ms; mặc định 240.000 = 4 phút; fail-closed ở chế độ blocking).',
      'advanced.planCriticTimeoutMs.label': 'Timeout Plan Critic (ms)',
      'advanced.planCriticTimeoutMs.hint': 'Thời gian chờ tối đa cho Adversarial Plan Critic (60.000–7.200.000 ms; mặc định 240.000 = 4 phút; fail-closed ở chế độ blocking).',
      'advanced.planningResearchTimeoutMs.label': 'Timeout khảo sát planning (ms)',
      'advanced.planningResearchTimeoutMs.hint': 'Thời gian chờ tối đa mỗi subagent trong mission_planning_research (60.000–7.200.000 ms; mặc định 300.000 = 5 phút).',
      'advanced.activationWaitTimeoutMs.label': 'Timeout chờ kích hoạt subagent (ms)',
      'advanced.activationWaitTimeoutMs.hint': 'Thời gian chờ tối đa để subagent sẵn sàng/ổn định khi dispatch (10.000–600.000 ms; mặc định 120.000 = 2 phút).',
      'advanced.transientMaxRetries.label': 'Số lần thử lại lỗi tạm thời',
      'advanced.transientMaxRetries.hint': 'Số lần tự thử lại khi gặp lỗi mạng/upstream tạm thời (0–5; mặc định 2).',
      'advanced.stallThresholdIdleMs.label': 'Ngưỡng watchdog im lặng (ms)',
      'advanced.stallThresholdIdleMs.hint': 'Thời gian không có stream/hoạt động trước khi đánh dấu stalled (30.000–3.600.000; mặc định 180.000).',
      'advanced.stallThresholdShellMs.label': 'Ngưỡng watchdog treo shell (ms)',
      'advanced.stallThresholdShellMs.hint': 'Thời gian chờ lệnh shell trước khi đánh dấu stalled (60.000–3.600.000; mặc định 360.000).',
      'advanced.stallThresholdToolMs.label': 'Ngưỡng watchdog treo tool khác (ms)',
      'advanced.stallThresholdToolMs.hint': 'Thời gian chờ tool non-shell trước khi đánh dấu stalled (30.000–3.600.000; mặc định 120.000).',
      'advanced.stallRepeatErrorStreak.label': 'Số lần lặp lỗi liên tiếp (watchdog)',
      'advanced.stallRepeatErrorStreak.hint': 'Số lần gọi cùng một tool lỗi liên tiếp trước khi gắn nhãn stalled (2–20; mặc định 5).',
      'advanced.maxMissionTasks.label': 'Số task đề xuất tối đa',
      'advanced.maxMissionTasks.hint': 'Số task tối đa trong một lần mission_propose_plan (1–64; mặc định 16).',
      'advanced.maxMilestones.label': 'Số milestone tối đa',
      'advanced.maxMilestones.hint': 'Số milestone tối đa trong một Mission (1–64; mặc định 32).',
      'advanced.maxAssertions.label': 'Số assertion tối đa',
      'advanced.maxAssertions.hint': 'Số assertion kiểm định tối đa trong Validation Contract (1–512; mặc định 256).',
      'advanced.planQualityMinDescStandard.label': 'Độ dài tối thiểu mô tả worktree (auto)',
      'advanced.planQualityMinDescStandard.hint': 'Số ký tự mô tả tối thiểu cho task worktree ở chế độ auto đa worktree (0–500; mặc định 80; 0 để tắt).',
      'advanced.planQualityMinDescDeep.label': 'Độ dài tối thiểu mô tả worktree (deep)',
      'advanced.planQualityMinDescDeep.hint': 'Số ký tự mô tả tối thiểu cho task worktree ở chế độ deep planning (0–500; mặc định 120; 0 để tắt).',
      'advanced.maxResearchAgents.label': 'Số subagent khảo sát tối đa',
      'advanced.maxResearchAgents.hint': 'Số subagent chỉ đọc chạy song song trong mission_planning_research (1–3; mặc định 3).',
      'advanced.maxResearchSummaryChars.label': 'Giới hạn tóm tắt khảo sát (ký tự)',
      'advanced.maxResearchSummaryChars.hint': 'Giới hạn ký tự tóm tắt inline trả về từ mỗi research subagent (1.000–24.000; mặc định 6.000).',
      'advanced.maxPersonaChars.label': 'Giới hạn Agency persona (ký tự)',
      'advanced.maxPersonaChars.hint': 'Giới hạn ký tự phần chuyên môn Agency persona chèn vào Worker (1.000–24.000; mặc định 6.000).',
      'advanced.maxSkillChars.label': 'Giới hạn mỗi Skill (ký tự)',
      'advanced.maxSkillChars.hint': 'Giới hạn ký tự cho mỗi Skill nạp vào prompt Worker (1.000–24.000; mặc định 6.000).',
      'advanced.maxDispatchPromptChars.label': 'Giới hạn prompt subagent (ký tự)',
      'advanced.maxDispatchPromptChars.hint': 'Tổng độ dài tối đa cho prompt Worker, Validator và Advisor (16.000–200.000; mặc định 64.000).',
      'advanced.maxWarmRetryContextChars.label': 'Giới hạn ngữ cảnh Warm Retry (ký tự)',
      'advanced.maxWarmRetryContextChars.hint': 'Dung lượng ngữ cảnh tiếp nối khi chạy lại worktree cũ (1.000–32.000; mặc định 8.000).',
      'advanced.missionGoalMaxRounds.label': 'Số lượt tối đa trên thanh Goal',
      'advanced.missionGoalMaxRounds.hint': 'Giá trị maxGoalRounds gán cho thanh Goal UI của Mission (5–200; mặc định 48).',
      'budget.title': 'Ngân sách kiểm định',
      'budget.maxRounds.label': 'Số vòng mỗi đơn vị ngân sách',
      'budget.maxRounds.hint': 'Số vòng kiểm định tối đa cho mỗi đơn vị ngân sách (1–12, mặc định 3). Ở chế độ dual, Scrutiny và User Testing mỗi loại có riêng hạn mức này.',
      'budget.scope.label': 'Phạm vi ngân sách',
      'budget.scope.hint': 'Theo từng milestone: mỗi milestone có ngân sách riêng (mặc định). Toàn Mission: dùng chung một ngân sách cho cả Mission.',
      'budget.scope.milestone': 'Theo từng milestone (khuyến nghị)',
      'budget.scope.mission': 'Toàn Mission',
      'budget.scope.summary': 'Mỗi milestone có {max} lượt Scrutiny + {max} lượt User Testing ở chế độ dual ({max} lượt ở chế độ single).',
      'budget.scope.summaryMission': 'Cả Mission dùng chung {max} lượt Scrutiny + {max} lượt User Testing ở chế độ dual ({max} lượt ở chế độ single).',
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
      'error.leadAutoApproveSensitive': 'leadAutoApproveSensitive phải là kiểu boolean.',
      'error.repoMirrorMaxKeep': 'repoMirrorMaxKeep phải là số nguyên từ 1 đến 50.',
      'warn.validatorCollision': 'Validator ({validator}) đang dùng cùng model với Worker ({model}); có thể thiên lệch tự đánh giá.',
      'actions.save': 'Lưu cấu hình',
      'actions.saveAnyway': 'Lưu bỏ qua kiểm tra catalog',
      'actions.saving': 'Đang lưu…',
      'actions.applyAgain': 'Áp dụng lại',
      'actions.reset': 'Hoàn tác',
      'actions.retry': 'Thử lại',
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
      'error.workerSoftWrapUpLeadMs': 'workerSoftWrapUpLeadMs phải là 0 hoặc số nguyên từ 30.000 đến 600.000.',
      'error.validatorTimeoutMs': 'validatorTimeoutMs phải là 0 hoặc số nguyên từ 60.000 đến 7.200.000.',
      'error.reviewTimeoutMs': 'reviewTimeoutMs phải là 0 hoặc số nguyên từ 60.000 đến 86.400.000.',
      'error.disposeGraceMs': 'disposeGraceMs phải là số nguyên từ 5.000 đến 120.000.',
      'error.autoEnableTeams': 'autoEnableTeams phải là kiểu boolean.',
      'error.stateTtlDays': 'stateTtlDays phải là số nguyên từ 0 đến 365.',
      'error.stallAutoAbortMs': 'stallAutoAbortMs phải là 0 hoặc số nguyên từ 60.000 đến 7.200.000.',
      'error.maxAdvisorRounds': 'maxAdvisorRounds phải là số nguyên từ 0 đến 5.',
      'error.advisorMode': 'advisorMode phải là blocking, advisory, on_demand hoặc off.',
      'error.advisorLenses': 'advisorLenses phải là "auto" hoặc các góc nhìn hợp lệ (technical, delivery, security, domain).',
      'error.gateCommands': 'gateCommands hỗ trợ tối đa 16 lệnh đơn dòng (<= 512 ký tự mỗi lệnh).',
      'error.maxPlanCriticRounds': 'maxPlanCriticRounds phải là số nguyên từ 0 đến 5.',
      'error.planCriticMode': 'planCriticMode phải là blocking, advisory, on_demand hoặc off.',
      'error.planningMcpGroups': 'planningMcpGroups tối đa 16 nhóm MCP hợp lệ (dạng mcp:* cách nhau bởi dấu phẩy).',
      'error.advisorTimeoutMs': 'advisorTimeoutMs phải là số nguyên từ 60.000 đến 7.200.000.',
      'error.planCriticTimeoutMs': 'planCriticTimeoutMs phải là số nguyên từ 60.000 đến 7.200.000.',
      'error.planningResearchTimeoutMs': 'planningResearchTimeoutMs phải là số nguyên từ 60.000 đến 7.200.000.',
      'error.activationWaitTimeoutMs': 'activationWaitTimeoutMs phải là số nguyên từ 10.000 đến 600.000.',
      'error.transientMaxRetries': 'transientMaxRetries phải là số nguyên từ 0 đến 5.',
      'error.stallThresholdIdleMs': 'stallThresholdIdleMs phải là số nguyên từ 30.000 đến 3.600.000.',
      'error.stallThresholdShellMs': 'stallThresholdShellMs phải là số nguyên từ 60.000 đến 3.600.000.',
      'error.stallThresholdToolMs': 'stallThresholdToolMs phải là số nguyên từ 30.000 đến 3.600.000.',
      'error.stallRepeatErrorStreak': 'stallRepeatErrorStreak phải là số nguyên từ 2 đến 20.',
      'error.maxMissionTasks': 'maxMissionTasks phải là số nguyên từ 1 đến 64.',
      'error.maxMilestones': 'maxMilestones phải là số nguyên từ 1 đến 64.',
      'error.maxAssertions': 'maxAssertions phải là số nguyên từ 1 đến 512.',
      'error.planQualityMinDescStandard': 'planQualityMinDescStandard phải là số nguyên từ 0 đến 500.',
      'error.planQualityMinDescDeep': 'planQualityMinDescDeep phải là số nguyên từ 0 đến 500.',
      'error.maxResearchAgents': 'maxResearchAgents phải là số nguyên từ 1 đến 3.',
      'error.maxResearchSummaryChars': 'maxResearchSummaryChars phải là số nguyên từ 1.000 đến 24.000.',
      'error.maxPersonaChars': 'maxPersonaChars phải là số nguyên từ 1.000 đến 24.000.',
      'error.maxSkillChars': 'maxSkillChars phải là số nguyên từ 1.000 đến 24.000.',
      'error.maxDispatchPromptChars': 'maxDispatchPromptChars phải là số nguyên từ 16.000 đến 200.000.',
      'error.maxWarmRetryContextChars': 'maxWarmRetryContextChars phải là số nguyên từ 1.000 đến 32.000.',
      'error.missionGoalMaxRounds': 'missionGoalMaxRounds phải là số nguyên từ 5 đến 200.',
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
      'dock.research': '{running} khảo sát',
      'dock.critics': '{running} tư vấn',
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
      'dock.plan': 'Kế hoạch',
      'dock.models': 'Model',
      'dock.modelsAria': 'Cấu hình model Mission & môi trường',
      'dock.blocked': 'Đang bị chặn: {reason}',
      'dock.stalledCount': '{count} treo',
      'dock.blockedTasks': '{count} bị chặn',
      'dock.awaitingClarification': 'Chờ làm rõ',
      'dock.pendingReapproval': 'Cần duyệt lại kế hoạch',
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
      'board.viewBoard': 'Bảng',
      'board.viewPlan': 'Kế hoạch',
      'board.viewPlanVersion': 'Kế hoạch v{version}',
      'board.viewModels': 'Model',
      'board.openPlanSplit': 'Mở kế hoạch ở khung riêng',
      'board.finalSummaryHeading': 'Tổng kết Mission',
      'board.blockedBanner': 'Mission đang bị chặn: {reason}',
      'board.awaitingClarificationBanner': 'Giai đoạn lập kế hoạch đang chờ bạn trả lời làm rõ.',
      'board.pendingReapprovalBanner': 'Mục tiêu Mission đã thay đổi — cần duyệt lại kế hoạch trước khi tiếp tục.',
      'board.artifactOpenFailed': 'Không mở được khung artifact trên phiên này.',
      'board.subagentOpenFailed': 'Không mở được khung chat subagent trên phiên này.',
      'board.tasksHeading': 'Danh sách Task ({count})',
      'board.noTasks': 'Chưa duyệt kế hoạch — chưa tạo task nào.',
      'board.filterAll': 'Tất cả',
      'board.filterRunning': 'Đang chạy',
      'board.filterPending': 'Đang chờ',
      'board.filterDone': 'Hoàn tất',
      'board.filterProblems': 'Có vấn đề',
      'board.filterMilestoneAll': 'Mọi milestone',
      'board.groupByMilestone': 'Nhóm theo milestone',
      'board.searchPlaceholder': 'Tìm task, worker, persona, model…',
      'board.clearFilters': 'Xóa bộ lọc',
      'board.milestoneFiltered': 'Đang lọc theo {id}',
      'board.noFilteredTasks': 'Không có task nào khớp bộ lọc này.',
      'board.taskWaiting': 'chờ: {ids}',
      'board.taskOriginFix': 'nguồn: fix',
      'board.taskOriginFixFor': 'nguồn: fix ({assertions})',
      'board.taskSalvageable': 'Giữ lại · {commits} commit',
      'board.taskPartialCommits': 'Một phần · {commits} commit',
      'board.taskReport': 'Báo cáo',
      'board.validationHeading': 'Kết luận Validator gần nhất',
      'board.noValidation': 'Chưa chạy vòng kiểm định nào.',
      'board.validationBlockers': 'Điểm chặn',
      'board.validationNotes': 'Ghi chú',
      'board.validationFindings': 'Phát hiện chi tiết ({count})',
      'board.findingSeverity.P0_CONTRACT': 'P0_CONTRACT',
      'board.findingSeverity.P1_REGRESSION': 'P1_REGRESSION',
      'board.findingSeverity.P2_EDGE_NOTE': 'P2_EDGE_NOTE',
      'board.hostGateHeading': 'Cổng Host Pre-Validation Gate',
      'board.hostGateStatus.pass': 'ĐẠT',
      'board.hostGateStatus.fail': 'LỖI',
      'board.hostGateStatus.skipped': 'BỎ QUA',
      'board.hostGateStatus.error': 'LỖI',
      'board.hostGateFailedCommands': 'Lệnh thất bại',
      'board.hostGateCommands': 'Các lệnh',
      'board.hostGateOpenLog': 'Mở log Host Gate',
      'board.validationBlockerLedger': 'Sổ theo dõi Blocker ({count})',
      'board.ledgerCounts': '{resolved} đã đóng · {unresolved} còn mở',
      'board.ledgerStatus.open': 'đang mở',
      'board.ledgerStatus.resolved': 'đã đóng',
      'board.ledgerStatus.persistent': 'kéo dài',
      'board.ledgerStatus.newly_introduced': 'mới phát sinh',
      'board.validationScopeDrift': 'Cảnh báo trôi phạm vi — điểm chặn cũ đã đóng, phát sinh điểm chặn mới không liên quan',
      'board.validationAssertionResults': 'Kết quả assertion',
      'board.validationAdversarialChecks': 'Kiểm chứng phản biện',
      'board.validationSameModelWarn': 'Cùng model với Worker — cảnh báo độc lập',
      'board.validationSameModelTooltip': 'Validator chạy trên cùng route model với Worker; chế độ phản biện nghiêm ngặt đã bật, nhưng vẫn khuyến nghị chọn model Validator độc lập.',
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
      'board.repoMirrorTooltip': 'Bản sao một chiều ({mode}): {dir}',
      'board.repoMirrorError': 'Lỗi bản sao',
      'board.repoMirrorErrorTooltip': 'Lỗi sao chép vào repo ({mode}): {error}',
      'board.grantsHeading': 'Cấp quyền năng lực ({count})',
      'board.grantByLead': '+mở khóa bởi Lead',
      'board.grantByUser': '+mở khóa bởi người dùng',
      'board.grantTarget': 'Đích: {target}',
      'board.grantGroups': 'Nhóm',
      'board.grantTools': 'Công cụ',
      'board.grantSkills': 'Kỹ năng',
      'board.grantPersona': 'Persona',
      'artifact.tabTitle': 'Artifact Mission',
      'artifact.tabTitleKind': 'Artifact Mission · {kind}',
      'artifact.tabTitleReport': 'Artifact Mission · {kind} · {name}',
      'artifact.tabTitlePlanVersion': 'Kế hoạch Mission · {name}',
      'artifact.refresh': 'Làm mới',
      'artifact.refreshing': 'Đang làm mới…',
      'artifact.refreshUnavailable': 'Khung này chưa hỗ trợ tải lại trực tiếp; hãy mở lại artifact để làm mới.',
      'artifact.viewRendered': 'Định dạng',
      'artifact.viewRaw': 'Mã gốc',
      'artifact.copy': 'Sao chép',
      'artifact.copied': 'Đã chép',
      'artifact.copyFailed': 'Chép thất bại',
      'artifact.updatedAt': 'Cập nhật lúc {time}',
      'artifact.loading': 'Đang tải artifact…',
      'artifact.failed': 'Không tải được artifact: {message}',
      'artifact.unavailable': 'Artifact không khả dụng cho phiên này.',
      'artifact.empty': 'Artifact đang trống.',
      'artifact.errorInvalid': 'Địa chỉ artifact không hợp lệ',
      'markdown.copy': 'Sao chép',
      'markdown.copied': 'Đã chép',
      'markdown.codeTitle': 'Mã',
      'markdown.wrap': 'Ngắt dòng',
      'markdown.unwrap': 'Không ngắt dòng',
      'markdown.footnotes': 'Chú thích',
      'planView.locked': 'Đã duyệt · Đã khóa',
      'planView.reapprovalRequired': 'Cần duyệt lại',
      'planView.draft': 'Chưa duyệt',
      'planView.version': 'Phiên bản',
      'planView.versionOption': 'v{version}',
      'planView.versionLatest': 'v{version} (hiện tại)',
      'planView.planHash': 'Hash {hash}',
      'planView.approvedAt': 'Duyệt lúc {time}',
      'planView.validationMode': 'Kiểm định: {mode}',
      'planView.viewStructured': 'Cấu trúc',
      'planView.viewMarkdown': 'Markdown',
      'planView.copyMarkdown': 'Sao chép Markdown',
      'planView.copyHash': 'Sao chép hash kế hoạch',
      'planView.copied': 'Đã chép',
      'planView.objectiveHeading': 'Mục tiêu',
      'planView.strategyHeading': 'Khảo sát & chiến lược',
      'planView.noStrategy': 'Chưa có tóm tắt khảo sát.',
      'planView.routingHeading': 'Cấu hình route đã duyệt',
      'planView.routingLead': 'Lead',
      'planView.routingWorker': 'Worker',
      'planView.routingWorkerPool': 'Worker Pool',
      'planView.routingValidator': 'Validator',
      'planView.routingAdvisor': 'Advisor',
      'planView.routingPlanCritic': 'Plan Critic',
      'planView.routingBudget': 'Ngân sách kiểm định: {max} vòng',
      'planView.milestonesHeading': 'Milestones ({count})',
      'planView.tasksHeading': 'Task & tiêu chí nghiệm thu ({count})',
      'planView.assertionsHeading': 'Validation contract ({count})',
      'planView.noPlanYet': 'Mission này chưa có kế hoạch đã duyệt.',
      'planView.loadingVersion': 'Đang tải bản chụp kế hoạch…',
      'planView.versionLoadError': 'Không tải được bản chụp kế hoạch: {message}',
      'planView.inspectOnBoard': 'Xem trên Bảng',
      'planView.writeScopes': 'Phạm vi sửa tệp',
      'planView.dependsOn': 'Phụ thuộc',
      'planView.assertions': 'Assertion',
      'planView.verifyHint': 'Gợi ý kiểm chứng',
      'planView.capabilitiesHeading': 'Năng lực & cô lập',
      'planView.capabilitiesMode': 'Cô lập: {mode}',
      'planView.capabilitiesActiveTokens': 'Đang nạp ~{tokens}',
      'planView.capabilitiesSavedTokens': 'Tiết kiệm ~{tokens}',
      'planView.capabilitiesToolGroups': 'Nhóm công cụ',
      'planView.capabilitiesExtraTools': 'Công cụ bổ sung',
      'planView.capabilitiesSkills': 'Kỹ năng',
      'planView.capabilitiesHiddenGroups': 'Nhóm đã ẩn',
      'planView.capabilitiesReason': 'Lý do',
      'planView.repoMirrorChip': 'Bản sao: {dir}',
      'planView.repoMirrorModeOnly': 'Bản sao: {mode}',
      'planView.repoMirrorError': 'Lỗi bản sao: {error}',
      'planView.designOptionsHeading': 'Phương án thiết kế & đánh đổi ({count})',
      'planView.optionChosen': 'Đã chọn',
      'planView.optionPros': 'Ưu điểm',
      'planView.optionCons': 'Nhược điểm',
      'planView.risksHeading': 'Rủi ro & giảm thiểu ({count})',
      'planView.riskMitigation': 'Giảm thiểu',
      'planView.taskSkills': 'Kỹ năng',
      'planView.taskToolGroups': 'Nhóm công cụ',
      'planView.planningGovernanceHeading': 'Phỏng vấn & Tư vấn kế hoạch',
      'planView.deepPlanningBadge': 'Lập kế hoạch chuyên sâu',
      'planView.interviewAsked': 'Phỏng vấn: {count} lượt',
      'planView.interviewStatus.clarified': 'Đã làm rõ',
      'planView.interviewStatus.locked_spec': 'Đặc tả đã khóa',
      'planView.interviewStatus.skipped_by_user': 'Người dùng bỏ qua',
      'planView.interviewDismissed': 'Đã đóng bảng hỏi',
      'planView.interviewDecisions': 'Quyết định đã chốt',
      'planView.interviewAssumptions': 'Giả định áp dụng',
      'planView.advisorBadge': 'Advisor: {verdict}',
      'planView.advisorRuns': '{count} lượt Advisor',
      'planView.advisorLoops': '{count} vòng sửa',
      'planView.advisorFindings': '{count} phát hiện',
      'planView.advisorWarnings': '{count} cảnh báo',
      'planView.advisorStandby': 'Advisor: Chờ kích hoạt',
      'planView.advisorDisabled': 'Advisor: Tắt (0)',
      'planView.criticBadge': 'Advisor: {verdict}',
      'planView.criticRuns': '{count} lượt Advisor',
      'planView.criticFindings': '{count} phát hiện',
      'planView.criticWarnings': '{count} cảnh báo',
      'planView.planningModeAuto': 'Lập kế hoạch: Tự động',
      'planView.planningModeDeep': 'Lập kế hoạch: Chuyên sâu',
      'planView.interviewReady': 'Phỏng vấn: Sẵn sàng',
      'planView.interviewAwaiting': 'Phỏng vấn: Chờ trả lời',
      'planView.criticStandby': 'Advisor: Chờ kích hoạt',
      'planView.criticDisabled': 'Advisor: Tắt (0)',
      'planView.assertionSynthesized': 'tự tổng hợp',
      'advisory.confidence': 'Độ tin cậy: {level}',
      'advisory.confidence.high': 'cao',
      'advisory.confidence.medium': 'trung bình',
      'advisory.confidence.low': 'thấp',
      'advisory.stance': 'Quan điểm: {stance}',
      'advisory.stance.ENDORSE': 'ENDORSE',
      'advisory.stance.SUGGEST_IMPROVEMENTS': 'SUGGEST_IMPROVEMENTS',
      'advisory.stance.CAUTION': 'CAUTION',
      'advisory.lensesHeading': 'Góc nhìn',
      'advisory.lens.technical': 'Kiến trúc & Đánh đổi',
      'advisory.lens.security': 'Rủi ro & Biên',
      'advisory.lens.domain': 'Nghiệp vụ & UX',
      'advisory.lens.delivery': 'Thực thi & Quy trình',
      'advisory.strengthsHeading': 'Điểm mạnh ({count})',
      'advisory.criticalFindingsHeading': 'Phát hiện nghiêm trọng ({count})',
      'advisory.gapsHeading': 'Khoảng trống cần bổ sung ({count})',
      'advisory.risksHeading': 'Rủi ro nhận diện ({count})',
      'advisory.challengeQuestionsHeading': 'Câu hỏi phản biện ({count})',
      'advisory.openQuestionsHeading': 'Câu hỏi mở ({count})',
      'advisory.tradeoffsHeading': 'Đánh đổi & Phương án thay thế ({count})',
      'advisory.recommendationsHeading': 'Khuyến nghị cụ thể ({count})',
      'advisory.resourcesHeading': 'Tài nguyên & công cụ gợi ý ({count})',
      'advisory.openReport': 'Báo cáo Advisor',
      'advisory.prosLabel': 'Ưu điểm',
      'advisory.consLabel': 'Nhược điểm',
      'advisory.mitigationLabel': 'Giảm thiểu',
      'advisory.currentPlanLabel': 'Hiện tại',
      'advisory.alternativeLabel': 'Đề xuất thay thế',
      'advisory.recommendationLabel': 'Khuyến nghị',
      'advisory.impactLabel': 'Tác động',
      'advisory.additionLabel': 'Đề xuất bổ sung',
      'task.status.blocked': 'bị chặn',
      'task.blockReason.needs_scope': 'Cần mở rộng phạm vi tệp',
      'task.blockReason.needs_capability': 'Cần cấp thêm năng lực',
      'task.blockReason.missing_dependency': 'Thiếu phụ thuộc',
      'task.blockReason.ambiguous_contract': 'Hợp đồng chưa rõ ràng',
      'task.blockReason.external_blocker': 'Trở ngại bên ngoài',
      'agents.heading': 'Agent đang chạy ({count})',
      'agents.headingIdle': 'Agent ({count} gần đây)',
      'agents.runningCount': '{count} đang chạy',
      'agents.showRecent': 'Hiện gần đây ({count})',
      'agents.hideRecent': 'Ẩn gần đây',
      'agents.recentHeading': 'Agent gần đây',
      'agents.empty': 'Hiện không có Worker hoặc Validator nào đang chạy.',
      'agents.role.worker': 'Worker',
      'agents.role.validator': 'Validator',
      'agents.role.scrutiny': 'Scrutiny',
      'agents.role.userTesting': 'User Testing',
      'agents.role.planningAdvisor': 'Tư vấn kế hoạch',
      'agents.role.planningCritic': 'Phản biện kế hoạch',
      'agents.role.research': 'Khảo sát',
      'agents.role.codebaseScout': 'Khảo sát mã nguồn',
      'agents.role.capabilityCurator': 'Tuyển chọn năng lực',
      'agents.role.webResearcher': 'Tra cứu web',
      'agents.state.running': 'đang chạy',
      'agents.state.retrying': 'Đang thử lại',
      'agents.state.stopping': 'đang dừng',
      'agents.state.completed': 'hoàn tất',
      'agents.state.failed': 'lỗi',
      'agents.state.timeout': 'quá hạn',
      'agents.state.stopped': 'đã dừng',
      'agents.inspectChat': 'Xem Chat trực tiếp',
      'agents.openReport': 'Báo cáo',
      'agents.currentTool': 'Công cụ: {name}',
      'agents.idle': 'Đang chờ / suy luận…',
      'agents.toolStats': '{calls} lượt · {errors} lỗi',
      'agents.guardDenials': '{count} bị chặn guard',
      'agents.retryBadge': 'Thử lại {attempt}/{max}',
      'agents.retryNotice': 'Thử lại {attempt}/{max}: {reason}',
      'agents.recentTools': 'Công cụ gần đây',
      'agents.recentGuardDenials': 'Chặn guard gần đây ({count})',
      'agents.survivedHmr': 'phục hồi',
      'agents.rescueStuck': 'Cứu hộ',
      'agents.rescueAgentAria': 'Cứu hộ agent {target}',
      'agents.stall.warning': 'Chậm · cảnh báo',
      'agents.stall.stalled': 'Bị treo',
      'agents.stallReason.idle_no_stream': 'Không có luồng phản hồi',
      'agents.stallReason.shell_tool_hang': 'Lệnh shell chạy quá lâu',
      'agents.stallReason.tool_hang': 'Công cụ bị treo',
      'agents.stallReason.repeat_tool_errors': 'Lặp lỗi công cụ liên tiếp',
      'agents.idleDuration': 'Im lặng {duration}',
      'agents.repeatErrors': '{count} lỗi lặp',
      'agents.warmRetry': 'Thử lại ấm',
      'agents.targetTask': 'Task {id}',
      'agents.targetMilestone': 'Milestone {id}',
      'drawer.back': 'Quay lại',
      'drawer.close': 'Đóng chi tiết task',
      'drawer.aria': 'Chi tiết task: {id}',
      'drawer.assignedWorker': 'Worker phụ trách',
      'drawer.unassigned': 'Chưa phân công',
      'drawer.attempt': 'lượt #{count}',
      'drawer.descriptionHeading': 'Mô tả & tiêu chí nghiệm thu',
      'drawer.noDescription': 'Chưa có mô tả.',
      'drawer.dependenciesHeading': 'Phụ thuộc',
      'drawer.blockedBy': 'Bị chặn bởi',
      'drawer.blocks': 'Chặn các task',
      'drawer.writeScopesHeading': 'Phạm vi sửa tệp',
      'drawer.capabilitiesHeading': 'Năng lực của task',
      'drawer.taskSkills': 'Kỹ năng',
      'drawer.taskToolGroups': 'Nhóm công cụ',
      'drawer.diagnosticsHeading': 'Trạng thái & chẩn đoán',
      'drawer.conflictFiles': 'Tệp xung đột',
      'drawer.scopeViolations': 'Đường dẫn ngoài phạm vi',
      'drawer.lastError': 'Lỗi gần nhất',
      'drawer.lastSummary': 'Tóm tắt gần nhất',
      'drawer.gitBranch': 'Nhánh',
      'drawer.gitCommit': 'Commit',
      'drawer.commitsCount': '{count} commit',
      'drawer.dirtyFilesCount': '{count} tệp chưa commit',
      'drawer.assertionsHeading': 'Assertion liên kết ({count})',
      'drawer.noAssertions': 'Không có assertion liên kết.',
      'drawer.runHistoryHeading': 'Lịch sử chạy ({count})',
      'drawer.reportsHeading': 'Báo cáo',
      'drawer.inspectWorkerChat': 'Xem Chat trực tiếp',
      'drawer.openWorkerReport': 'Báo cáo Worker',
      'drawer.openValidatorReport': 'Báo cáo Validator',
      'drawer.blockInfoHeading': 'Chi tiết báo kẹt & điểm chặn',
      'drawer.blockReasonCode': 'Lý do',
      'drawer.blockRequestedScopes': 'Phạm vi tệp đề xuất',
      'drawer.blockRequestedGroups': 'Nhóm công cụ đề xuất',
      'drawer.blockRequestedSkills': 'Kỹ năng đề xuất',
      'drawer.blockBlockingDep': 'Phụ thuộc đang chặn',
      'drawer.blockPartialProgress': 'Tiến độ đã làm',
      'drawer.scopeExpansionsHeading': 'Mở rộng phạm vi tệp ({count})',
      'drawer.salvageableHeading': 'Commit giữ lại sau timeout',
      'drawer.salvageableReady': 'Sạch & đúng phạm vi (giữ lại được)',
      'drawer.salvageablePartial': 'Commit một phần (cần rà soát)',
      'drawer.salvageableDirty': '{count} tệp chưa commit',
      'drawer.salvageableOutOfScope': 'Đường dẫn ngoài phạm vi trong diff',
      'drawer.salvageableChangedFiles': 'Tệp đã sửa',
      'drawer.warmRetry': 'Thử lại ấm',
      'drawer.cleanReset': 'Đặt lại sạch',
      'drawer.stallAlertHeading': 'Cảnh báo treo (Stall Watchdog)',
      'board.noAssertions': 'Mission không khai báo assertion; Validator xác nhận tiêu chí task.',
      'board.assertionRequired': 'bắt buộc',
      'board.assertionEvidence': 'Bằng chứng',
      'board.assertionVerifyHint': 'Gợi ý kiểm chứng',
      'board.validationHistoryHeading': 'Lịch sử kiểm định ({count})',
      'board.validationHistoryShowing': 'Hiển thị {shown} / {total} lượt gần nhất',
      'board.validationHistoryShowAll': 'Hiện tất cả ({total})',
      'board.validationHistoryShowLess': 'Thu gọn',
      'board.noValidationHistory': 'Chưa có vòng kiểm định nào.',
      'board.validationMeta': 'vòng {round} · lượt {attempt}',
      'board.integrated': 'đã tích hợp',
      'board.conflictFiles': 'conflict ({count} tệp)',
      'board.outOfScopeFiles': 'out_of_scope ({count} tệp)',
      'board.commit': 'commit {sha}',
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
      'cmd.doctor.label': 'Chẩn đoán môi trường',
      'cmd.doctor.detail': 'Kiểm tra trạng thái Git, shell, nền tảng và dự phòng FS (/mission doctor)',
      'cmd.board.label': 'Bảng Mission',
      'cmd.board.detail': 'Mở bảng Mission ở thanh bên hoặc xem Shared Tasks (/mission board)',
      'cmd.history.label': 'Lịch sử Mission',
      'cmd.history.detail': 'Liệt kê các Mission gần đây từ chỉ mục lịch sử và mở lại theo missionId (/mission history)',
      'cmd.worktrees.label': 'Worktree Mission',
      'cmd.worktrees.detail': 'Kiểm tra các Git worktree tạm và thay đổi chưa gộp (/mission worktrees)',
      'cmd.advise.label': 'Tư vấn kế hoạch ứng viên',
      'cmd.advise.detail': 'Chạy Planning Advisory hợp nhất theo yêu cầu cho kế hoạch ứng viên (/mission advise)',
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
      'models.scopeAria': 'Phạm vi cấu hình',
      'models.scopeProject': 'Dự án này ({name})',
      'models.scopeProjectGeneric': 'Dự án này',
      'models.scopeGlobal': 'Mặc định toàn cục',
      'models.loading': 'Đang tải cấu hình dự án…',
      'models.projectUnavailableFallback': 'Cấu hình riêng theo dự án không khả dụng trong môi trường này; đang hiển thị Mặc định toàn cục.',
      'models.errorNoWorkspace': 'Phiên này chưa gắn với thư mục dự án nào. Hãy mở hoặc bắt đầu hội thoại trong một workspace dự án rồi nhấn Thử lại — hoặc chỉnh Mặc định toàn cục.',
      'models.errorSessionInactive': 'Phiên này chưa hoạt động trên Host. Hãy gửi một tin nhắn hoặc nhấn Thử lại — hoặc chỉnh Mặc định toàn cục.',
      'models.switchGlobal': 'Mở Mặc định toàn cục',
      'models.statusCustom': 'Cấu hình riêng của dự án',
      'models.statusInheriting': 'Đang kế thừa mặc định toàn cục',
      'models.effectiveStripHeading': 'Route đang có hiệu lực',
      'models.activeMissionNote': 'Mission đang hoạt động — các route mới lưu sẽ áp dụng cho những lượt cấp việc và kiểm định tiếp theo.',
      'models.saveProject': 'Lưu cho dự án này',
      'models.resetGlobal': 'Đặt lại về mặc định toàn cục',
      'models.savedProject': 'Đã lưu cấu hình riêng cho dự án này.',
      'models.resetProjectDone': 'Đã đặt lại — dự án này hiện kế thừa Mặc định toàn cục.',
      'models.updatedAt': 'Cập nhật {time}',
      'doctor.title': 'Chẩn đoán môi trường',
      'doctor.recheck': 'Kiểm tra lại',
      'doctor.rechecking': 'Đang kiểm tra…',
      'doctor.overall.ok': 'Ổn định',
      'doctor.overall.warn': 'Có cảnh báo',
      'doctor.overall.error': 'Cần xử lý',
      'doctor.gitState': 'Git: {state}',
      'doctor.shellTool': 'Shell: {tool}',
      'doctor.shellNone': 'không có',
      'doctor.fsFallbackActive': 'Dự phòng FS đang bật',
      'doctor.fsFallbackStandby': 'Dự phòng FS chờ sẵn',
      'doctor.checkedAt': 'Kiểm tra lúc {time}',
      'doctor.installHint': 'Lệnh cài đặt / sửa',
      'doctor.noChecks': 'Chưa có mục kiểm tra môi trường nào.',
      'doctor.bannerError': 'Phát hiện lỗi môi trường — kiểm tra cấu hình Git/shell trước khi chạy task ghi tệp.',
      'doctor.bannerWarn': 'Cảnh báo môi trường — xem trạng thái Git/shell hoặc dự phòng FS trong tab Model.',
      'doctor.bannerAction': 'Mở tab Model',
      'doctor.bannerDismiss': 'Đóng cảnh báo môi trường',
      'turnTail.role.advisor': 'Plan Advisor',
      'turnTail.role.critic': 'Plan Critic',
      'turnTail.role.validator': 'Mission Validator',
      'turnTail.role.validatorScrutiny': 'Validator · Scrutiny',
      'turnTail.role.validatorUserTesting': 'Validator · User Testing',
      'turnTail.copy': 'Sao chép JSON',
      'turnTail.copied': 'Đã sao chép',
      'turnTail.showRawJson': 'JSON thô',
      'turnTail.hideRawJson': 'Ẩn JSON',
      'turnTail.blockersHeading': 'Lỗi chặn ({count})',
      'turnTail.findingsHeading': 'Phát hiện ({count})',
      'turnTail.assertionsHeading': 'Assertions ({count})',
      'turnTail.notesHeading': 'Ghi chú ({count})',
      'turnTail.warningsHeading': 'Cảnh báo ({count})',
      'turnTail.adversarialHeading': 'Kiểm tra phản biện ({count})',
      'turnTail.knowledgeHeading': 'Ghi chú kiến thức ({count})',
      'turnTail.showExtras': 'Hiện kiểm tra & ghi chú ({count})',
      'turnTail.hideExtras': 'Ẩn kiểm tra & ghi chú',
      'turnTail.showVerifiedPaths': 'Hiện đường dẫn đã kiểm chứng ({count})',
      'turnTail.hideVerifiedPaths': 'Ẩn đường dẫn đã kiểm chứng',
      'dock.validationDual': 'S {sUsed}/{sMax} · UT {utUsed}/{utMax}',
      'dock.validationDualTooltip': 'Ngân sách hiện tại ({target}): Scrutiny {sUsed}/{sMax}, User Testing {utUsed}/{utMax}; Tổng mission: {used} lượt, {attempts} lần chạy ({failed} lỗi).',
      'board.milestoneBudgetDual': 'S {sUsed}/{sMax} · UT {utUsed}/{utMax}',
      'board.viewKanban': 'Kanban',
      'board.viewKanbanAria': 'Bật/tắt chế độ xem Kanban cho các task',
      'board.kanbanCol.pending': 'Chờ xử lý',
      'board.kanbanCol.running': 'Đang chạy',
      'board.kanbanCol.problems': 'Sự cố',
      'board.kanbanCol.done': 'Hoàn tất',
      'board.kanbanEmptyCol': 'Trống',
      'board.kanbanChat': 'Chat',
      'board.progressSummary': '{done}/{total} xong ({pct}%)',
      'board.progressAria': 'Tiến độ task của Mission: hoàn thành {pct}%',
      'board.stepperAria': 'Giai đoạn quy trình Mission',
      'board.milestoneStripAria': 'Tổng quan tiến độ Milestone',
      'board.milestoneChipTooltip': '{id} — {title} ({done}/{total} task) · Nhấn để lọc task',
      'board.dualValPending': 'Chờ chạy',
      'board.dualValSkipped': 'Bỏ qua',
      'board.floatBtn': 'Tách cửa sổ',
      'board.dockBtn': 'Gắn lại',
      'board.floatPanel': 'Tách Bảng Mission thành khung nổi',
      'board.dockPanel': 'Gắn Bảng Mission trở lại thanh bên phải',
      'board.openCockpit': 'Cockpit',
      'board.openCockpitAria': 'Mở giao diện toàn màn hình Mission Control',
      'cockpit.viewTab': 'Mission Control',
      'cockpit.title': 'Mission Control',
      'cockpit.emptyBadge': 'Sẵn sàng',
      'cockpit.emptyTitle': 'Chưa có Mission nào đang chạy trong phiên này',
      'cockpit.emptyDesc': 'Hãy bắt đầu một Mission từ khung Chat để mở sơ đồ agent trực tiếp, đồ thị phụ thuộc DAG, dòng thời gian thực thi và phân tích kiểm định.',
      'cockpit.emptyHintPrefix': 'Chạy',
      'cockpit.emptyHintOr': 'hoặc',
      'cockpit.backToChat': 'Quay lại Chat',
      'cockpit.openSidebarBoard': 'Bảng thanh bên',
      'cockpit.openModelsDoctor': 'Models & Doctor',
      'cockpit.subviewAria': 'Các mục của Mission Control',
      'cockpit.subview.overview': 'Tổng quan',
      'cockpit.subview.topology': 'Sơ đồ Agent',
      'cockpit.subview.timeline': 'DAG & Dòng thời gian',
      'cockpit.subview.quality': 'Chất lượng & Ma trận',
      'cockpit.subview.kanban': 'Kanban',
      'cockpit.section.topology': 'Sơ đồ điều phối Agent trực tiếp',
      'cockpit.section.quality': 'Ma trận kiểm định & Hội tụ lỗi chặn',
      'cockpit.section.dag': 'Đồ thị phụ thuộc Task & Đường găng',
      'cockpit.section.gantt': 'Dòng thời gian thực thi & Hạn mức',
      'cockpit.kpi.hudAria': 'Chỉ số tổng quan Mission',
      'cockpit.kpi.completionTitle': 'Tiến độ & thông lượng',
      'cockpit.kpi.tasksDone': '{done}/{total} xong',
      'cockpit.kpi.running': '{count} đang chạy',
      'cockpit.kpi.problems': '{count} sự cố',
      'cockpit.kpi.pending': '{count} chờ',
      'cockpit.kpi.activeMilestone': 'Hiện tại: {id}',
      'cockpit.kpi.noTasks': 'Chưa có task',
      'cockpit.kpi.validationTitle': 'Ngân sách kiểm định',
      'cockpit.kpi.scrutiny': 'Scrutiny',
      'cockpit.kpi.userTesting': 'User Testing',
      'cockpit.kpi.singleValidation': 'Kiểm định',
      'cockpit.kpi.exhausted': 'Hết lượt',
      'cockpit.kpi.poolTitle': 'Nhóm Worker & hạn mức Host',
      'cockpit.kpi.slotsUsed': '{active}/{max} slot',
      'cockpit.kpi.slotsAria': 'Slot subagent đang chạy trên Host: {active}/{max}',
      'cockpit.kpi.modelsLabel': 'Phân bổ model',
      'cockpit.kpi.noModels': 'Chưa có task được gán model',
      'cockpit.kpi.shieldTitle': 'Lá chắn ngữ cảnh & bảo mật',
      'cockpit.kpi.groupsActive': '{active} đang mở',
      'cockpit.kpi.groupsHidden': '{hidden} đã ẩn ({tools} tool)',
      'cockpit.kpi.savedTokens': 'Tiết kiệm ~{tokens}',
      'cockpit.kpi.hostTokensLabel': 'Token từ Host',
      'cockpit.kpi.hostTokensUnavailable': '— (chưa có)',
      'cockpit.kpi.guardClean': '0 lần chặn',
      'cockpit.kpi.guardDenials': '{count} lần chặn bảo mật',
      'cockpit.quality.panelAria': 'Phân tích chất lượng và kiểm định Mission',
      'cockpit.quality.matrixTitle': 'Ma trận Assertion × Verifier',
      'cockpit.quality.matrixEmpty': 'Chưa có assertion nào trong hợp đồng kiểm định.',
      'cockpit.quality.colAssertion': 'Assertion',
      'cockpit.quality.colWorker': 'Worker',
      'cockpit.quality.colHostGate': 'Host Gate',
      'cockpit.quality.colScrutiny': 'Scrutiny',
      'cockpit.quality.colUserTesting': 'User Test',
      'cockpit.quality.statusPass': 'Đạt',
      'cockpit.quality.statusFail': 'Lỗi',
      'cockpit.quality.statusBlocked': 'Bị chặn',
      'cockpit.quality.statusPending': 'Chờ',
      'cockpit.quality.statusSkipped': 'Bỏ qua',
      'cockpit.quality.statusNa': 'K/A',
      'cockpit.quality.evidenceLabel': 'Bằng chứng',
      'cockpit.quality.noEvidence': 'Chưa ghi nhận bằng chứng kiểm chứng.',
      'cockpit.quality.findingsLabel': 'Phát hiện ({count})',
      'cockpit.quality.linkedTasksLabel': 'Task liên kết',
      'cockpit.quality.synthesizedTag': 'tổng hợp',
      'cockpit.quality.chartTitle': 'Hội tụ lỗi chặn',
      'cockpit.quality.chartEmpty': 'Chưa có vòng kiểm định nào. Hãy chạy kiểm định để theo dõi xu hướng xử lý lỗi chặn.',
      'cockpit.quality.chartAria': 'Biểu đồ hội tụ lỗi chặn qua {count} vòng kiểm định',
      'cockpit.quality.legendResolved': 'Đã xử lý',
      'cockpit.quality.legendOpenPersistent': 'Mở / Tồn đọng',
      'cockpit.quality.legendNewBlockers': 'Mới phát sinh',
      'cockpit.quality.resolvedTotal': '{count} đã xử lý',
      'cockpit.quality.openTotal': '{count} còn mở',
      'cockpit.quality.scopeDriftBadge': 'Lệch phạm vi',
      'cockpit.topology.heading': 'Sơ đồ tác tử trực tiếp',
      'cockpit.topology.svgAria': 'Sơ đồ điều phối tác tử trực tiếp của Mission',
      'cockpit.topology.colLead': 'Lead Architect',
      'cockpit.topology.colPlanningAgents': 'Tác tử lập kế hoạch',
      'cockpit.topology.colWorkers': 'Worker & Tác vụ',
      'cockpit.topology.colWorkersCount': 'Worker & Tác vụ ({shown}/{total})',
      'cockpit.topology.colPlanReview': 'Duyệt kế hoạch',
      'cockpit.topology.colIntegration': 'Nhánh tích hợp',
      'cockpit.topology.colValidation': 'Chuỗi kiểm định',
      'cockpit.topology.leadTitle': 'Lead Architect',
      'cockpit.topology.leadPaused': 'Tạm dừng',
      'cockpit.topology.leadBlocked': 'Bị chặn',
      'cockpit.topology.leadClarification': 'Chờ làm rõ',
      'cockpit.topology.leadReapproval': 'Cần duyệt lại',
      'cockpit.topology.leadStandby': 'Chờ lệnh',
      'cockpit.topology.scoutCodebase': 'Trinh sát mã nguồn',
      'cockpit.topology.scoutWeb': 'Nghiên cứu web',
      'cockpit.topology.scoutCapabilities': 'Tuyển chọn năng lực',
      'cockpit.topology.planAdvisor': 'Cố vấn kế hoạch',
      'cockpit.topology.workerStandby': 'Nhóm Worker',
      'cockpit.topology.workerStandbySub': 'Sẵn sàng đợt tiếp theo',
      'cockpit.topology.planReviewTitle': 'Thẻ duyệt kế hoạch',
      'cockpit.topology.planReviewPending': 'Chờ phê duyệt',
      'cockpit.topology.planReviewApproved': 'Đã duyệt · v{version}',
      'cockpit.topology.planReviewDrafting': 'Đang soạn · {count} tác vụ',
      'cockpit.topology.integrationTitle': 'Nhánh tích hợp',
      'cockpit.topology.integrationCount': 'Đã gộp {count}',
      'cockpit.topology.integrationConflicts': '{count} xung đột',
      'cockpit.topology.integrationOutOfScope': '{count} ngoài phạm vi',
      'cockpit.topology.integrationPending': 'Chờ commit',
      'cockpit.topology.hostGate': 'Cổng Host Gate',
      'cockpit.topology.scrutiny': 'Thẩm định mã',
      'cockpit.topology.userTesting': 'Kiểm thử người dùng',
      'cockpit.topology.handoffBoth': 'tuần tự',
      'cockpit.topology.feedbackLoop': 'phán quyết → lead',
      'cockpit.topology.planningFeedback': 'duyệt → lead',
      'cockpit.topology.activeCount': '{count} đang chạy',
      'cockpit.topology.stalledCount': '{count} bị treo',
      'cockpit.topology.legendActive': 'Đang chạy',
      'cockpit.topology.legendWrapup': 'Sắp hết hạn',
      'cockpit.topology.legendWarn': 'Cảnh báo / Treo',
      'cockpit.topology.legendDone': 'Hoàn tất',
      'cockpit.topology.wrapUpLeft': 'Thu dọn · {time}',
      'cockpit.topology.idleAge': 'chờ {time}',
      'cockpit.topology.statusIdle': 'Chờ',
      'cockpit.topology.statusSkipped': 'Bỏ qua',
      'cockpit.topology.statusSingle': 'Chế độ đơn',
      'cockpit.topology.statusRunning': 'Đang chạy',
      'cockpit.topology.statusStalled': 'Bị treo',
      'cockpit.topology.statusSlow': 'Chậm',
      'cockpit.topology.feedAgentsHeading': 'Tác tử đang chạy & bị treo',
      'cockpit.topology.feedEventsHeading': 'Nhật ký xung trực tiếp',
      'cockpit.topology.actionChat': 'Chat',
      'cockpit.topology.actionInspect': 'Chi tiết',
      'cockpit.topology.actionRescue': 'Giải cứu',
      'cockpit.topology.actionRescueAria': 'Giải cứu {target}',
      'cockpit.topology.eventJustNow': 'vừa xong',
      'cockpit.topology.eventAgo': '{time} trước',
      'cockpit.topology.eventKind.dispatch': 'Điều phối',
      'cockpit.topology.eventKind.worker_complete': 'Worker xong',
      'cockpit.topology.eventKind.integration': 'Tích hợp',
      'cockpit.topology.eventKind.validation_start': 'Kiểm định',
      'cockpit.topology.eventKind.validation_handoff': 'Chuyển giao',
      'cockpit.topology.eventKind.validation_verdict': 'Phán quyết',
      'cockpit.topology.eventKind.wake': 'Đánh thức',
      'cockpit.topology.eventKind.wrapup': 'Thu dọn',
      'cockpit.topology.eventKind.stall': 'Treo',
      'cockpit.topology.eventKind.escalation': 'Leo thang',
      'cockpit.topology.eventKind.guard_denial': 'Chặn bảo vệ',
      'cockpit.topology.eventKind.advisory': 'Cố vấn',
      'cockpit.dag.title': 'Đồ thị phụ thuộc DAG & Đường găng',
      'cockpit.dag.empty': 'Chưa có tác vụ nào. Khi kế hoạch định nghĩa tác vụ và cột mốc, đồ thị DAG và đường găng sẽ hiển thị tại đây.',
      'cockpit.dag.svgAria': 'Đồ thị phụ thuộc tác vụ theo cột mốc',
      'cockpit.dag.criticalSummary': 'Đường găng: {count} tác vụ',
      'cockpit.dag.criticalSummaryWithTime': 'Đường găng: {count} tác vụ · {duration}',
      'cockpit.dag.taskCount': '{count} tác vụ',
      'cockpit.dag.legend.critical': 'Đường găng',
      'cockpit.dag.legend.waiting': 'Chờ / phụ thuộc',
      'cockpit.dag.legend.superseded': 'Thay thế / Sửa lỗi',
      'cockpit.dag.legend.warmRetry': 'Thử lại ấm',
      'cockpit.dag.badge.fix': 'SỬA',
      'cockpit.dag.badge.readonly': 'ĐỌC',
      'cockpit.dag.badge.worktree': 'WT',
      'cockpit.dag.badge.superseded': 'Đã thay thế',
      'cockpit.dag.badge.warmRetry': 'Thử lại ấm',
      'cockpit.dag.nodeAria': 'Tác vụ {id}: {subject} ({status})',
      'cockpit.dag.nodeAriaCritical': 'Tác vụ {id}: {subject} ({status}, thuộc đường găng)',
      'cockpit.gantt.title': 'Dòng thời gian thực thi & xác thực',
      'cockpit.gantt.empty': 'Chưa có lượt chạy nào có mốc thời gian. Các tác tử lập kế hoạch, worker và validator sẽ hiển thị tại đây khi chạy.',
      'cockpit.gantt.span': 'Tổng thời lượng: {duration}',
      'cockpit.gantt.activeCount': '{count} đang chạy',
      'cockpit.gantt.now': 'Hiện tại',
      'cockpit.gantt.lane.planning': 'Lập kế hoạch',
      'cockpit.gantt.lane.worker': 'Worker {index}',
      'cockpit.gantt.lane.validation': 'Xác thực',
      'cockpit.gantt.legend.running': 'Đang chạy',
      'cockpit.gantt.legend.done': 'Hoàn tất / Đạt',
      'cockpit.gantt.legend.wrapUp': 'Thu dọn (T-{lead})',
      'cockpit.gantt.legend.deadline': 'Hạn chót',
      'cockpit.gantt.legend.warmRetry': 'Thử lại ấm',
      'cockpit.gantt.marker.wrapUp': 'Mốc thu dọn mềm (T-{lead})',
      'cockpit.gantt.marker.deadline': 'Hạn chót cứng ({duration})',
      'cockpit.gantt.retryBadge': '↻×{count}',
      'cockpit.gantt.hostGate': 'Host Gate',
      'cockpit.gantt.scrutiny': 'Thẩm định mã',
      'cockpit.gantt.userTesting': 'Kiểm thử người dùng',
      'cockpit.gantt.validator': 'Kiểm định',
      'cockpit.gantt.scout': 'Trinh sát',
      'cockpit.gantt.advisor': 'Cố vấn',
      'cockpit.gantt.inspectBar': 'Xem {label}',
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

    /**
     * Resolve a Mission API route against `document.baseURI` only when an explicit
     * `<base href>` element exists for a non-root subpath or when running from a
     * cross-origin Electron host, while keeping canonical `/api/mission-pilot/...`
     * on same-origin SPA routes (e.g. `/sessions/<id>`) and Node tests.
     */
    function resolveMissionApiUrl(route) {
      const normalized = typeof route === 'string' ? route : ''
      if (!normalized) return normalized
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        const rel = normalized.replace(/^\/+/, '')
        const hasBaseTag = typeof document.querySelector === 'function' && Boolean(document.querySelector('base[href]'))
        if (typeof URL === 'function') {
          try {
            const base = new URL(document.baseURI)
            const nonRootBase = Boolean(base.pathname && base.pathname !== '/' && base.pathname !== '/index.html')
            const differentOrigin = typeof location !== 'undefined'
              && typeof location?.origin === 'string'
              && base.origin !== location.origin
            if ((hasBaseTag && nonRootBase) || differentOrigin) {
              return new URL(rel, base).toString()
            }
          } catch { /* keep canonical root-relative route */ }
        } else if (hasBaseTag) {
          const match = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)(\/[^?#]*)?/i.exec(document.baseURI)
          if (match) {
            const origin = match[1]
            const pathname = match[2] || '/'
            if (pathname !== '/' && pathname !== '/index.html') {
              const dir = pathname.endsWith('/') ? pathname : pathname.slice(0, pathname.lastIndexOf('/') + 1)
              return `${origin}${dir}${rel}`
            }
          }
        }
      }
      return normalized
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
      // Snapshot-primary projection reading (Audit F-11): the face store's
      // `getSnapshot()` is the reliable primary path; `useProjection` hook
      // value and `faceOf` are fallbacks. `faceOf` may be absent on some
      // hosts — never throw, just fall through to the hook/snapshot.
      const fromHook = typeof useProjection === 'function' ? useProjection('mission') : undefined
      let resolvedFace = missionFace ?? null
      if (!resolvedFace && sessionId && typeof sessions?.binding === 'function') {
        try {
          const projections = sessions.binding(sessionId)?.session?.projections
          resolvedFace = typeof projections?.faceOf === 'function' ? projections.faceOf('mission') : null
        } catch { resolvedFace = null }
      }
      const store = resolvedFace && typeof resolvedFace.subscribe === 'function' && typeof resolvedFace.getSnapshot === 'function'
        ? resolvedFace
        : NOOP_STORE
      const fromFace = React.useSyncExternalStore(
        React.useCallback(cb => store.subscribe(cb), [store]),
        React.useCallback(() => store.getSnapshot(), [store]),
        React.useCallback(() => store.getSnapshot(), [store]),
      )
      // Primary: live snapshot value from the face store — including an
      // explicit cleared (`null`) snapshot, which must win over stale
      // hook/list fallbacks. Only when NO live face store exists (absent
      // `faceOf`) does the hook value serve as fallback.
      if (store !== NOOP_STORE) return fromFace ?? null
      return fromHook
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
      '.mp-interactive-card {',
      '  transition: background-color 120ms ease, border-color 120ms ease;',
      '}',
      '@media (hover: hover) {',
      '  .mp-interactive-card:hover {',
      '    background: var(--dsw-alias-interactive-bg-hover);',
      '    border-color: var(--dsw-alias-border-l3);',
      '  }',
      '}',
      '.mp-interactive-card[data-highlighted="true"] {',
      '  border-color: var(--dsw-alias-state-business-primary);',
      '  background: var(--dsw-alias-state-business-tertiary);',
      '}',
      '.mp-interactive-card[data-selected="true"] {',
      '  border-color: var(--dsw-alias-state-business-primary);',
      '  box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary);',
      '}',
      '.mp-board-body {',
      '  container-type: inline-size;',
      '}',
      '.mp-drawer {',
      '  position: absolute;',
      '  inset: 0;',
      '  z-index: 6;',
      '  display: flex;',
      '  flex-direction: column;',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  border-left: 1px solid var(--dsw-alias-border-l2);',
      '  min-width: 0;',
      '  min-height: 0;',
      '  overflow: hidden;',
      '}',
      '@container (min-width: 720px) {',
      '  .mp-drawer {',
      '    position: static;',
      '    flex: 0 0 min(420px, 44%);',
      '    max-width: 480px;',
      '    height: 100%;',
      '  }',
      '}',
      '.mp-markdown {',
      '  color: var(--dsw-alias-label-primary);',
      '  font-size: 13px;',
      '  line-height: 1.65;',
      '  overflow-wrap: anywhere;',
      '}',
      '.mp-tail-card {',
      '  margin-top: 8px;',
      '}',
      '.mp-kanban-board {',
      '  display: flex;',
      '  gap: 8px;',
      '  overflow-x: auto;',
      '  overflow-y: hidden;',
      '  padding-bottom: 4px;',
      '  overscroll-behavior-x: contain;',
      '  min-width: 0;',
      '}',
      '.mp-kanban-col {',
      '  flex: 0 0 212px;',
      '  min-width: 192px;',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  padding: 8px;',
      '  border-radius: 8px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  min-height: 88px;',
      '  max-height: 440px;',
      '}',
      '.mp-kanban-col-list {',
      '  list-style: none;',
      '  margin: 0;',
      '  padding: 0;',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  overflow-y: auto;',
      '  overscroll-behavior: contain;',
      '  min-height: 0;',
      '  flex: 1 1 auto;',
      '}',
      '@container (min-width: 780px) {',
      '  .mp-kanban-board {',
      '    display: grid;',
      '    grid-template-columns: repeat(4, minmax(0, 1fr));',
      '    overflow-x: hidden;',
      '  }',
      '  .mp-kanban-col {',
      '    flex: initial;',
      '    min-width: 0;',
      '  }',
      '}',
      '.mp-progress-track {',
      '  display: flex;',
      '  width: 100%;',
      '  height: 5px;',
      '  border-radius: 999px;',
      '  overflow: hidden;',
      '  background: var(--dsw-alias-bg-layer-3);',
      '}',
      '.mp-progress-track-thin {',
      '  height: 3px;',
      '}',
      '.mp-stepper {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  flex-wrap: wrap;',
      '}',
      '.mp-milestone-strip {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '  overflow-x: auto;',
      '  padding-bottom: 2px;',
      '  min-width: 0;',
      '}',
      '.mp-dual-val-grid {',
      '  display: grid;',
      '  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));',
      '  gap: 6px;',
      '  min-width: 0;',
      '}',
      '@keyframes mp-dash-flow {',
      '  from { stroke-dashoffset: 28; }',
      '  to { stroke-dashoffset: 0; }',
      '}',
      '@keyframes mp-pulse-ring {',
      '  0%, 100% { stroke-opacity: 0.22; stroke-width: 1.5; opacity: 0.78; }',
      '  50% { stroke-opacity: 0.85; stroke-width: 2.8; opacity: 0.35; }',
      '}',
      '@media (prefers-reduced-motion: reduce) {',
      '  .mp-topo-edge-flow, .mp-topo-halo-active, .mp-topo-halo-warn, .mp-topo-halo-error, .mp-gantt-bar-active {',
      '    animation: none !important;',
      '  }',
      '}',
      '.mp-cockpit-root {',
      '  position: relative;',
      '  isolation: isolate;',
      '  display: flex;',
      '  flex-direction: column;',
      '  flex: 1 1 auto;',
      '  width: 100%;',
      '  height: 100%;',
      '  min-height: 0;',
      '  min-width: 0;',
      '  box-sizing: border-box;',
      '  overflow: hidden;',
      '  color: var(--dsw-alias-label-primary);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  font-size: 12px;',
      '}',
      '.mp-cockpit-header {',
      '  flex: 0 0 auto;',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  padding: 12px 20px 10px;',
      '  border-bottom: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-header-top {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 10px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-header-bottom {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 10px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-title-block {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 8px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-title {',
      '  margin: 0;',
      '  font-size: 15px;',
      '  line-height: 22px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-primary);',
      '  overflow-wrap: anywhere;',
      '}',
      '.mp-cockpit-actions {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '  flex-wrap: wrap;',
      '  flex-shrink: 0;',
      '}',
      '.mp-cockpit-body-row {',
      '  position: relative;',
      '  display: flex;',
      '  flex: 1 1 auto;',
      '  min-height: 0;',
      '  min-width: 0;',
      '  overflow: hidden;',
      '  container-type: inline-size;',
      '}',
      '.mp-cockpit-scroll {',
      '  flex: 1 1 auto;',
      '  min-height: 0;',
      '  min-width: 0;',
      '  overflow-y: auto;',
      '  overflow-x: hidden;',
      '  overscroll-behavior: contain;',
      '  box-sizing: border-box;',
      '  padding: 16px 20px;',
      '}',
      '.mp-cockpit-stack {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 14px;',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-grid {',
      '  display: grid;',
      '  grid-template-columns: minmax(0, 1fr);',
      '  gap: 14px;',
      '  min-width: 0;',
      '}',
      '@container (min-width: 980px) {',
      '  .mp-cockpit-grid {',
      '    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);',
      '    align-items: start;',
      '  }',
      '}',
      '.mp-cockpit-hud-wrap {',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-panel {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 10px;',
      '  padding: 14px;',
      '  border-radius: 10px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-panel-head {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 8px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-panel-title {',
      '  margin: 0;',
      '  font-size: 13px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-primary);',
      '}',
      '.mp-cockpit-empty-card {',
      '  max-width: 560px;',
      '  margin: 48px auto 0;',
      '  padding: 24px;',
      '  border-radius: 12px;',
      '  border: 1px solid var(--dsw-alias-border-l2);',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 10px;',
      '  text-align: center;',
      '  align-items: center;',
      '}',
      '.mp-cockpit-empty-title {',
      '  margin: 0;',
      '  font-size: 15px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-primary);',
      '}',
      '.mp-topo-wrap, .mp-topology-wrap, .mp-topo-shell {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 10px;',
      '  min-width: 0;',
      '}',
      '.mp-topo-header {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 8px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-topo-svg-scroll, .mp-topology-svg-wrap, .mp-topo-canvas-wrap {',
      '  width: 100%;',
      '  overflow-x: auto;',
      '  overflow-y: hidden;',
      '  border-radius: 8px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '}',
      '.mp-topo-svg {',
      '  display: block;',
      '  width: 100%;',
      '  height: auto;',
      '}',
      '.mp-topo-edge-flow {',
      '  stroke-dasharray: 6 6;',
      '  animation: mp-dash-flow 1.1s linear infinite;',
      '}',
      '.mp-topo-halo-active {',
      '  animation: mp-pulse-ring 2.2s ease-in-out infinite;',
      '}',
      '.mp-topo-halo-warn {',
      '  animation: mp-pulse-ring 1.7s ease-in-out infinite;',
      '}',
      '.mp-topo-halo-error {',
      '  animation: mp-pulse-ring 1.15s ease-in-out infinite;',
      '}',
      '.mp-topo-node {',
      '  transition: opacity 120ms ease;',
      '}',
      '.mp-topo-node-clickable {',
      '  cursor: pointer;',
      '}',
      '.mp-topo-node-clickable:focus-visible {',
      '  outline: 2px solid var(--dsw-alias-state-business-primary);',
      '  outline-offset: 2px;',
      '}',
      '@media (hover: hover) {',
      '  .mp-topo-node-clickable:hover > rect:nth-of-type(2) {',
      '    stroke: var(--dsw-alias-state-business-primary);',
      '  }',
      '}',
      '.mp-topo-feed {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  padding: 8px 10px;',
      '  border-radius: 8px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  min-width: 0;',
      '}',
      '.mp-topo-feed-agents, .mp-topo-feed-events {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 4px;',
      '  min-width: 0;',
      '}',
      '.mp-topo-feed-agent, .mp-topo-feed-event {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 8px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-dag-wrap, .mp-dag-card {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  min-width: 0;',
      '}',
      '.mp-dag-legend {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 10px;',
      '  flex-wrap: wrap;',
      '  font-size: 11px;',
      '  color: var(--dsw-alias-label-secondary);',
      '}',
      '.mp-dag-scroll {',
      '  width: 100%;',
      '  overflow-x: auto;',
      '  overflow-y: hidden;',
      '  border-radius: 8px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '}',
      '.mp-dag-edge {',
      '  transition: opacity 120ms ease, stroke-width 120ms ease;',
      '}',
      '.mp-dag-node {',
      '  cursor: pointer;',
      '  transition: opacity 120ms ease;',
      '}',
      '.mp-dag-node-rect {',
      '  transition: fill 120ms ease, stroke 120ms ease;',
      '}',
      '.mp-dag-node:focus-visible .mp-dag-node-rect {',
      '  stroke: var(--dsw-alias-state-business-primary);',
      '  stroke-width: 2;',
      '}',
      '@media (hover: hover) {',
      '  .mp-dag-node:hover .mp-dag-node-rect {',
      '    fill: var(--dsw-alias-interactive-bg-hover);',
      '  }',
      '  .mp-gantt-bar:not(:disabled):hover {',
      '    filter: brightness(1.06);',
      '  }',
      '}',
      '.mp-gantt-wrap, .mp-gantt-card {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  min-width: 0;',
      '}',
      '.mp-gantt-axis {',
      '  position: relative;',
      '  height: 20px;',
      '  border-bottom: 1px solid var(--dsw-alias-border-l1);',
      '  font-size: 10px;',
      '  color: var(--dsw-alias-label-tertiary);',
      '  font-variant-numeric: tabular-nums;',
      '}',
      '.mp-gantt-lane {',
      '  display: grid;',
      '  grid-template-columns: 110px minmax(0, 1fr);',
      '  align-items: center;',
      '  gap: 8px;',
      '  min-width: 0;',
      '}',
      '.mp-gantt-track {',
      '  position: relative;',
      '  height: 24px;',
      '  border-radius: 6px;',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  overflow: hidden;',
      '}',
      '.mp-gantt-bar {',
      '  position: absolute;',
      '  top: 2px;',
      '  bottom: 2px;',
      '  border-radius: 4px;',
      '  padding: 0 6px;',
      '  font-size: 10px;',
      '  line-height: 18px;',
      '  white-space: nowrap;',
      '  overflow: hidden;',
      '  text-overflow: ellipsis;',
      '  cursor: pointer;',
      '  transition: width 250ms linear, filter 120ms ease;',
      '}',
      '.mp-gantt-bar-live {',
      '  box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l3);',
      '}',
      '.mp-gantt-bar-active {',
      '  animation: mp-pulse-ring 2.2s ease-in-out infinite;',
      '}',
      '@media (prefers-reduced-motion: reduce) {',
      '  .mp-gantt-bar { transition: none; }',
      '}',
      '.mp-kpi-grid {',
      '  display: grid;',
      '  grid-template-columns: repeat(auto-fit, minmax(215px, 1fr));',
      '  gap: 10px;',
      '  min-width: 0;',
      '}',
      '.mp-kpi-card {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  padding: 12px 14px;',
      '  border-radius: 10px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  min-width: 0;',
      '  transition: border-color 120ms ease;',
      '}',
      '.mp-kpi-title {',
      '  margin: 0;',
      '  font-size: 11px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-secondary);',
      '  text-transform: uppercase;',
      '  letter-spacing: 0.03em;',
      '}',
      '.mp-quality-grid {',
      '  display: grid;',
      '  grid-template-columns: repeat(auto-fit, minmax(310px, 1fr));',
      '  gap: 12px;',
      '  min-width: 0;',
      '}',
      '.mp-matrix-wrap, .mp-matrix-table-wrap {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  min-width: 0;',
      '  overflow-x: auto;',
      '}',
      '.mp-matrix-table {',
      '  width: 100%;',
      '  border-collapse: collapse;',
      '  font-size: 11px;',
      '}',
      '.mp-matrix-table th, .mp-matrix-table td {',
      '  padding: 6px 8px;',
      '  border-bottom: 1px solid var(--dsw-alias-border-l1);',
      '  text-align: left;',
      '}',
      '.mp-matrix-row {',
      '  transition: border-color 120ms ease, background-color 120ms ease;',
      '}',
      '.mp-matrix-cell {',
      '  display: inline-flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  min-width: 52px;',
      '  padding: 2px 6px;',
      '  border-radius: 999px;',
      '  font-size: 10px;',
      '  font-weight: 600;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  color: var(--dsw-alias-label-secondary);',
      '  cursor: pointer;',
      '  transition: background-color 120ms ease, border-color 120ms ease;',
      '}',
      '@media (hover: hover) {',
      '  .mp-kpi-card:hover { border-color: var(--dsw-alias-border-l2); }',
      '  .mp-matrix-row:hover { border-color: var(--dsw-alias-border-l3); }',
      '  .mp-matrix-cell:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '}',
      '.mp-chart-wrap, .mp-chart-panel {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  min-width: 0;',
      '}',
      '.mp-chart-scroll {',
      '  width: 100%;',
      '  overflow-x: auto;',
      '}',
      '.mp-chart-svg {',
      '  width: 100%;',
      '  height: auto;',
      '  display: block;',
      '}',
    ].join('\n')

    function injectStyles() {
      if (typeof document === 'undefined' || !document?.head || typeof document.createElement !== 'function') {
        return () => {}
      }
      const existing = typeof document.head.querySelector === 'function'
        ? document.head.querySelector(`style[${STYLE_ATTR}]`)
        : null
      if (existing) {
        existing.textContent = FOCUS_CSS
        return () => {}
      }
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
      wrapCompact: { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0, color: 'var(--dsw-alias-label-primary)' },
      note: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', margin: 0 },
      section: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '14px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1)' },
      title: { fontSize: '13px', fontWeight: 600, margin: 0, color: 'var(--dsw-alias-label-primary)' },
      grid: { display: 'grid', gridTemplateColumns: '140px minmax(0, 1fr)', gap: '8px', alignItems: 'center' },
      gridCompact: { display: 'grid', gridTemplateColumns: '112px minmax(0, 1fr)', gap: '6px', alignItems: 'center' },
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
      envAlertWarn: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', padding: '8px 10px', borderRadius: '8px', background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', fontSize: '12px' },
      envAlertError: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-state-error-primary)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' },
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
      dockHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', minWidth: 0, flexShrink: 0 },
      dockMain: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: '1 1 200px' },
      dockTitle: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12px', lineHeight: '18px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      dockActions: { display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0, flexWrap: 'wrap' },
      dockBtn: { padding: '2px 8px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0 },
      dockBtnAccent: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'transparent' },
      dockToggle: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '22px', height: '22px', padding: 0, fontSize: '11px', lineHeight: '1', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer', flexShrink: 0 },
      dockMeta: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', flexShrink: 0, fontSize: '11px', lineHeight: '16px', fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-secondary)' },
      dockPill: { padding: '1px 6px', lineHeight: '15px', whiteSpace: 'nowrap', flexShrink: 0 },
      dockError: { margin: 0, flexShrink: 0, fontSize: '11px', lineHeight: '15px', color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere', wordBreak: 'break-word', maxHeight: '46px', overflowY: 'auto' },
      dockDetails: { display: 'flex', flexDirection: 'column', flex: '0 1 auto', minHeight: 0, gap: '5px', paddingTop: '6px', marginTop: '2px', borderTop: '1px solid var(--dsw-alias-border-l1)', maxHeight: '140px', overflowY: 'auto', overscrollBehavior: 'contain', fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' },
      dockDetailText: { margin: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      dockTaskList: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '3px' },
      dockTaskItem: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', minWidth: 0 },
      dockTaskSubject: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)' },
      pill: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '1px 7px', borderRadius: '999px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-secondary)', border: '1px solid var(--dsw-alias-border-l1)' },
      pillActive: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'transparent' },
      pillSuccess: { background: 'var(--dsw-alias-state-success-tertiary)', color: 'var(--dsw-alias-state-success-primary)', borderColor: 'transparent' },
      pillWarn: { background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', borderColor: 'transparent' },
      pillError: { background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-state-error-primary)', borderColor: 'var(--dsw-alias-state-error-primary)' },
      boardShell: { position: 'relative', display: 'flex', flexDirection: 'column', flex: '1 1 auto', height: '100%', minHeight: 0, minWidth: 0, boxSizing: 'border-box', overflow: 'hidden', color: 'var(--dsw-alias-label-primary)', fontSize: '12px' },
      boardHeader: { flex: '0 0 auto', display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px 14px 10px', borderBottom: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)', minWidth: 0 },
      boardBodyRow: { position: 'relative', display: 'flex', flex: '1 1 auto', minHeight: 0, minWidth: 0, overflow: 'hidden' },
      boardScroll: { flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', boxSizing: 'border-box', padding: '12px 14px 20px' },
      boardInner: { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 },
      boardWrap: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', height: '100%', minHeight: 0, minWidth: 0, boxSizing: 'border-box', overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', gap: '12px', padding: '14px', color: 'var(--dsw-alias-label-primary)', fontSize: '12px' },
      segmented: { display: 'inline-flex', alignItems: 'center', gap: '2px', padding: '2px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', flexShrink: 0 },
      segBtn: { padding: '2px 8px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, borderRadius: '5px', border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', whiteSpace: 'nowrap' },
      segBtnActive: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)' },
      searchInput: { flex: '1 1 140px', minWidth: '120px', boxSizing: 'border-box', padding: '4px 8px', fontSize: '11px', color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px' },
      taskList: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' },
      taskCard: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0 },
      taskCardInteractive: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0, cursor: 'pointer' },
      drawerHeader: { flex: '0 0 auto', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '10px 14px', borderBottom: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0 },
      drawerScroll: { flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', boxSizing: 'border-box', padding: '12px 14px 20px' },
      chipBtn: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '1px 7px', borderRadius: '999px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l2)', cursor: 'pointer' },
      codeChip: { display: 'inline-flex', alignItems: 'center', padding: '1px 6px', borderRadius: '5px', fontSize: '11px', lineHeight: '16px', fontFamily: 'monospace', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l1)', overflowWrap: 'anywhere' },
      headerBtn: { display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '3px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', fontSize: '12px', cursor: 'pointer' },
      dot: { display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', flexShrink: 0 },
      sessionMark: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '16px', height: '16px' },
      tailCard: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 14px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', minWidth: 0 },
      tailHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' },
      tailSection: { display: 'flex', flexDirection: 'column', gap: '4px', paddingTop: '6px', borderTop: '1px solid var(--dsw-alias-border-l1)' },
      tailHeading: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      tailList: { margin: 0, paddingLeft: '16px', display: 'flex', flexDirection: 'column', gap: '4px' },
      tailItem: { display: 'flex', flexDirection: 'column', gap: '3px', padding: '4px 0' },
      tailPre: { margin: 0, padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', fontSize: '11px', lineHeight: '16px', fontFamily: 'monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '340px', overflowY: 'auto' },
      kanbanColHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', paddingBottom: '4px', borderBottom: '1px solid var(--dsw-alias-border-l1)', flexShrink: 0 },
      kanbanCard: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '8px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0, cursor: 'pointer' },
      kanbanEmpty: { margin: 0, padding: '10px 4px', textAlign: 'center', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
      progressSegDone: { background: 'var(--dsw-alias-state-success-primary)', height: '100%', transition: 'width 160ms ease' },
      progressSegRunning: { background: 'var(--dsw-alias-state-business-primary)', height: '100%', transition: 'width 160ms ease' },
      progressSegProblem: { background: 'var(--dsw-alias-state-error-primary)', height: '100%', transition: 'width 160ms ease' },
      stepPill: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '1px 7px', borderRadius: '999px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-tertiary)', border: '1px solid var(--dsw-alias-border-l1)' },
      stepPillDone: { background: 'var(--dsw-alias-state-success-tertiary)', color: 'var(--dsw-alias-state-success-primary)', borderColor: 'transparent' },
      stepPillActive: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'var(--dsw-alias-state-business-primary)' },
      stepPillWarn: { background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', borderColor: 'transparent' },
      stepPillError: { background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-state-error-primary)', borderColor: 'var(--dsw-alias-state-error-primary)' },
      stepConnector: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '10px', userSelect: 'none' },
      milestoneChip: { display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '2px 8px', borderRadius: '999px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap', flexShrink: 0, cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)' },
      milestoneChipActive: { borderColor: 'var(--dsw-alias-state-business-primary)', background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)' },
      dualValCard: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '7px 9px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0 },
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

    function readPairRoute(value) {
      const canonical = readRoute(value, 'advisor')
      if (canonical.provider || canonical.model || canonical.reasoningEffort) return canonical
      return readRoute(value, 'planCritic')
    }

    function readPairInt(value, canonicalKey, legacyKey, fallback) {
      const rawCanonical = value && typeof value === 'object' ? value[canonicalKey] : undefined
      const hasCanonical = Number.isSafeInteger(rawCanonical)
      const rawLegacy = legacyKey && value && typeof value === 'object' ? value[legacyKey] : undefined
      const hasLegacy = Number.isSafeInteger(rawLegacy)
      if (hasLegacy && rawLegacy !== fallback && (!hasCanonical || rawCanonical === fallback)) {
        return rawLegacy
      }
      if (hasCanonical) return rawCanonical
      if (hasLegacy) return rawLegacy
      return fallback
    }

    function readPairEnum(value, canonicalKey, legacyKey, allowed, fallback) {
      const rawCanonical = value && typeof value === 'object' ? value[canonicalKey] : undefined
      const hasCanonical = typeof rawCanonical === 'string' && allowed.includes(rawCanonical)
      const rawLegacy = legacyKey && value && typeof value === 'object' ? value[legacyKey] : undefined
      const hasLegacy = typeof rawLegacy === 'string' && allowed.includes(rawLegacy)
      if (hasLegacy && rawLegacy !== fallback && (!hasCanonical || rawCanonical === fallback)) {
        return rawLegacy
      }
      if (hasCanonical) return rawCanonical
      if (hasLegacy) return rawLegacy
      return fallback
    }

    function normalizeAdvisorLensesValue(raw) {
      if (raw === undefined || raw === null) return DEFAULTS.advisorLenses
      if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!trimmed || trimmed.toLowerCase() === 'auto') return 'auto'
        const parts = trimmed.split(/[\s,]+/).map(s => ADVISOR_LENS_ALIASES[s.trim().toLowerCase()] ?? null).filter(Boolean)
        const dedup = [...new Set(parts)].filter(lens => ADVISOR_LENS_OPTIONS.includes(lens))
        return dedup.length > 0 ? dedup : DEFAULTS.advisorLenses
      }
      if (Array.isArray(raw)) {
        const dedup = []
        const seen = new Set()
        for (const item of raw) {
          const rawKey = String(item ?? '').trim().toLowerCase()
          const lens = ADVISOR_LENS_ALIASES[rawKey] ?? null
          if (!lens || seen.has(lens) || !ADVISOR_LENS_OPTIONS.includes(lens)) continue
          seen.add(lens)
          dedup.push(lens)
        }
        return dedup.length > 0 ? dedup : DEFAULTS.advisorLenses
      }
      return DEFAULTS.advisorLenses
    }

    function formatGateCommandsValue(value) {
      const raw = value && typeof value === 'object' ? (value.gateCommands ?? value.gate_commands) : undefined
      if (Array.isArray(raw)) {
        return raw.map(item => String(item ?? '').trim()).filter(Boolean).join('\n')
      }
      return typeof raw === 'string' ? raw.trim() : ''
    }

    function toDraft(value) {
      const draft = {}
      for (const role of ROLES) draft[role] = readRoute(value, role)
      draft.advisor = readPairRoute(value)
      draft.scrutinyValidator = readRoute(value, 'scrutinyValidator')
      draft.userTestingValidator = readRoute(value, 'userTestingValidator')
      draft.validatorMode = value && value.validatorMode === 'single' ? 'single' : 'dual'
      draft.workerPool = readPool(value)
      draft.workerPoolMode = value && value.workerPoolMode === 'priority' ? 'priority' : 'weighted'
      draft.maxWorkers = String(readInt(value, 'maxWorkers', DEFAULTS.maxWorkers))
      draft.workerTimeoutMs = String(readInt(value, 'workerTimeoutMs', DEFAULTS.workerTimeoutMs))
      draft.workerSoftWrapUpLeadMs = String(readInt(value, 'workerSoftWrapUpLeadMs', DEFAULTS.workerSoftWrapUpLeadMs))
      draft.validatorTimeoutMs = String(readInt(value, 'validatorTimeoutMs', DEFAULTS.validatorTimeoutMs))
      draft.reviewTimeoutMs = String(readInt(value, 'reviewTimeoutMs', DEFAULTS.reviewTimeoutMs))
      draft.disposeGraceMs = String(readInt(value, 'disposeGraceMs', DEFAULTS.disposeGraceMs))
      draft.autoEnableTeams = readBool(value, 'autoEnableTeams', DEFAULTS.autoEnableTeams)
      draft.stateTtlDays = String(readInt(value, 'stateTtlDays', DEFAULTS.stateTtlDays))
      draft.maxValidationRounds = String(readInt(value, 'maxValidationRounds', DEFAULTS.maxValidationRounds))
      draft.validationBudgetScope = value && value.validationBudgetScope === 'mission' ? 'mission' : 'milestone'
      draft.enforceSessionModelPolicy = readBool(value, 'enforceSessionModelPolicy', DEFAULTS.enforceSessionModelPolicy)
      draft.toolIsolation = value && TOOL_ISOLATION_MODES.includes(value.toolIsolation)
        ? value.toolIsolation
        : DEFAULTS.toolIsolation
      draft.leadAutoApproveSensitive = readBool(value, 'leadAutoApproveSensitive', DEFAULTS.leadAutoApproveSensitive)
      draft.capabilityCurator = value && CAPABILITY_CURATOR_MODES.includes(value.capabilityCurator)
        ? value.capabilityCurator
        : DEFAULTS.capabilityCurator
      draft.repoMirrorMode = value && REPO_MIRROR_MODES.includes(value.repoMirrorMode)
        ? value.repoMirrorMode
        : DEFAULTS.repoMirrorMode
      draft.repoMirrorMaxKeep = String(readInt(value, 'repoMirrorMaxKeep', DEFAULTS.repoMirrorMaxKeep))
      draft.fsInspectFallback = value && FS_INSPECT_FALLBACK_MODES.includes(value.fsInspectFallback)
        ? value.fsInspectFallback
        : DEFAULTS.fsInspectFallback
      draft.planningDepth = value && PLANNING_DEPTH_MODES.includes(value.planningDepth)
        ? value.planningDepth
        : DEFAULTS.planningDepth
      draft.advisorMode = readPairEnum(value, 'advisorMode', 'planCriticMode', ADVISOR_MODES, DEFAULTS.advisorMode)
      draft.maxAdvisorRounds = String(readPairInt(value, 'maxAdvisorRounds', 'maxPlanCriticRounds', DEFAULTS.maxAdvisorRounds))
      draft.advisorLenses = normalizeAdvisorLensesValue(value?.advisorLenses)
      draft.planningMcpGroups = Array.isArray(value?.planningMcpGroups)
        ? value.planningMcpGroups.map(item => String(item ?? '').trim()).filter(Boolean).join(', ')
        : (typeof value?.planningMcpGroups === 'string' ? value.planningMcpGroups.trim() : '')
      draft.gateCommands = formatGateCommandsValue(value)
      draft.stallAutoAbortMs = String(readInt(value, 'stallAutoAbortMs', DEFAULTS.stallAutoAbortMs))
      for (const spec of GLOBAL_ADVANCED_INT_FIELDS) {
        draft[spec.key] = String(readPairInt(value, spec.key, spec.legacyKey, DEFAULTS[spec.key]))
      }
      return draft
    }

    const PLANNING_MCP_GROUP_RE = /^(?:mcp:[a-z0-9_-]+|[a-z0-9][a-z0-9:_-]{1,47})$/
    const DISALLOWED_PLANNING_MCP_GROUPS = new Set([
      'mcp:frida',
      'mcp:windows',
      'android',
      'agency',
      'undo',
      'restricted',
    ])

    function parsePlanningMcpGroupsDraft(raw, t = createLocalTranslator('en')) {
      const items = Array.isArray(raw)
        ? raw.map(item => String(item ?? ''))
        : String(raw ?? '').split(/[\s,]+/)
      const seen = new Set()
      const out = []
      for (const part of items) {
        const normalized = part.trim().toLowerCase()
        if (!normalized) continue
        if (!PLANNING_MCP_GROUP_RE.test(normalized) || DISALLOWED_PLANNING_MCP_GROUPS.has(normalized)) {
          throw new Error(t('error.planningMcpGroups'))
        }
        if (seen.has(normalized)) continue
        seen.add(normalized)
        out.push(normalized)
        if (out.length > MAX_PLANNING_MCP_GROUPS) {
          throw new Error(t('error.planningMcpGroups'))
        }
      }
      return out
    }

    function parseAdvisorLensesDraft(raw, t = createLocalTranslator('en')) {
      if (raw === undefined || raw === null) return DEFAULTS.advisorLenses
      if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!trimmed || trimmed.toLowerCase() === 'auto') return 'auto'
        const parts = trimmed.split(/[\s,]+/)
        const out = []
        const seen = new Set()
        for (const part of parts) {
          const rawKey = part.trim().toLowerCase()
          if (!rawKey) continue
          const lens = ADVISOR_LENS_ALIASES[rawKey] ?? null
          if (!lens || !ADVISOR_LENS_OPTIONS.includes(lens)) {
            throw new Error(t('error.advisorLenses'))
          }
          if (seen.has(lens)) continue
          seen.add(lens)
          out.push(lens)
        }
        if (out.length === 0) throw new Error(t('error.advisorLenses'))
        return out
      }
      if (Array.isArray(raw)) {
        const out = []
        const seen = new Set()
        for (const item of raw) {
          const rawKey = String(item ?? '').trim().toLowerCase()
          if (!rawKey) continue
          const lens = ADVISOR_LENS_ALIASES[rawKey] ?? null
          if (!lens || !ADVISOR_LENS_OPTIONS.includes(lens)) {
            throw new Error(t('error.advisorLenses'))
          }
          if (seen.has(lens)) continue
          seen.add(lens)
          out.push(lens)
        }
        if (out.length === 0) throw new Error(t('error.advisorLenses'))
        return out
      }
      throw new Error(t('error.advisorLenses'))
    }

    function splitUnquotedCommas(line) {
      const parts = []
      let current = ''
      let quote = null
      let escaped = false
      for (let index = 0; index < line.length; index++) {
        const ch = line[index]
        if (escaped) {
          current += ch
          escaped = false
          continue
        }
        if (ch === '\\') {
          current += ch
          escaped = true
          continue
        }
        if (quote) {
          if (ch === quote) quote = null
          current += ch
          continue
        }
        if (ch === '\'' || ch === '"') {
          quote = ch
          current += ch
          continue
        }
        if (ch === ',') {
          parts.push(current)
          current = ''
          continue
        }
        current += ch
      }
      parts.push(current)
      return parts
    }

    function parseGateCommandsDraft(raw, t = createLocalTranslator('en')) {
      if (raw === undefined || raw === null) return []
      const candidates = []
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (typeof item !== 'string' || /[\r\n\0]/.test(item)) {
            throw new Error(t('error.gateCommands'))
          }
          const trimmed = item.trim()
          if (trimmed) candidates.push(trimmed)
        }
      } else if (typeof raw === 'string') {
        if (raw.includes('\0')) throw new Error(t('error.gateCommands'))
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue
          for (const segment of splitUnquotedCommas(line)) {
            const trimmed = segment.trim()
            if (trimmed) candidates.push(trimmed)
          }
        }
      } else {
        throw new Error(t('error.gateCommands'))
      }
      const seen = new Set()
      const out = []
      for (const cmd of candidates) {
        if (cmd.length > MAX_GATE_COMMAND_CHARS || /[\r\n\0]/.test(cmd)) {
          throw new Error(t('error.gateCommands'))
        }
        if (seen.has(cmd)) continue
        seen.add(cmd)
        out.push(cmd)
        if (out.length > MAX_GATE_COMMANDS) {
          throw new Error(t('error.gateCommands'))
        }
      }
      return out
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
      for (const role of ['advisor', 'planCritic', 'scrutinyValidator', 'userTestingValidator']) {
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

      for (const role of ['advisor', 'scrutinyValidator', 'userTestingValidator']) {
        const ownRoute = draft[role]
        const route = role === 'advisor'
          && (!ownRoute || (!ownRoute.provider && !ownRoute.model && !ownRoute.reasoningEffort))
          && draft.planCritic
          && (draft.planCritic.provider || draft.planCritic.model || draft.planCritic.reasoningEffort)
          ? draft.planCritic
          : (ownRoute ?? { provider: '', model: '', reasoningEffort: '' })
        const provider = String(route.provider ?? '').trim()
        const model = String(route.model ?? '').trim()
        const effort = String(route.reasoningEffort ?? '').trim()
        if ((provider || model || effort) && (!provider || !model)) {
          throw new Error(t('error.routeIncomplete', { role }))
        }
        const baseRoute = role === 'advisor'
          ? (baseDraft?.advisor ?? baseDraft?.planCritic)
          : baseDraft?.[role]
        if (baseDraft && sameRouteDraft(route, baseRoute)) continue
        if (!provider && !model && !effort) {
          ops.push({ op: 'unset', path: [role] })
          if (role === 'advisor' && baseDraft) {
            ops.push({ op: 'unset', path: ['planCritic'] })
          }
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

      const workerSoftWrapUpLeadMs = draft.workerSoftWrapUpLeadMs === undefined
        ? DEFAULTS.workerSoftWrapUpLeadMs
        : parseStrictInt(draft.workerSoftWrapUpLeadMs)
      if (!Number.isSafeInteger(workerSoftWrapUpLeadMs)
        || (workerSoftWrapUpLeadMs !== 0
          && (workerSoftWrapUpLeadMs < MIN_WORKER_SOFT_WRAP_UP_LEAD_MS || workerSoftWrapUpLeadMs > MAX_WORKER_SOFT_WRAP_UP_LEAD_MS))) {
        throw new Error(t('error.workerSoftWrapUpLeadMs'))
      }
      if (baseDraft
        ? String(draft.workerSoftWrapUpLeadMs ?? DEFAULTS.workerSoftWrapUpLeadMs) !== String(baseDraft.workerSoftWrapUpLeadMs ?? DEFAULTS.workerSoftWrapUpLeadMs)
        : workerSoftWrapUpLeadMs !== DEFAULTS.workerSoftWrapUpLeadMs) {
        ops.push({ op: 'set', path: ['workerSoftWrapUpLeadMs'], value: workerSoftWrapUpLeadMs })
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

      const toolIsolation = TOOL_ISOLATION_MODES.includes(draft.toolIsolation)
        ? draft.toolIsolation
        : DEFAULTS.toolIsolation
      const baseToolIsolation = TOOL_ISOLATION_MODES.includes(baseDraft?.toolIsolation)
        ? baseDraft.toolIsolation
        : DEFAULTS.toolIsolation
      if (baseDraft ? toolIsolation !== baseToolIsolation : toolIsolation !== DEFAULTS.toolIsolation) {
        ops.push({ op: 'set', path: ['toolIsolation'], value: toolIsolation })
      }

      const leadAutoApproveSensitive = draft.leadAutoApproveSensitive === undefined
        ? DEFAULTS.leadAutoApproveSensitive
        : draft.leadAutoApproveSensitive
      if (typeof leadAutoApproveSensitive !== 'boolean') {
        throw new Error(t('error.leadAutoApproveSensitive'))
      }
      if (baseDraft
        ? leadAutoApproveSensitive !== baseDraft.leadAutoApproveSensitive
        : leadAutoApproveSensitive !== DEFAULTS.leadAutoApproveSensitive) {
        ops.push({ op: 'set', path: ['leadAutoApproveSensitive'], value: leadAutoApproveSensitive })
      }

      const capabilityCurator = CAPABILITY_CURATOR_MODES.includes(draft.capabilityCurator)
        ? draft.capabilityCurator
        : DEFAULTS.capabilityCurator
      const baseCapabilityCurator = CAPABILITY_CURATOR_MODES.includes(baseDraft?.capabilityCurator)
        ? baseDraft.capabilityCurator
        : DEFAULTS.capabilityCurator
      if (baseDraft ? capabilityCurator !== baseCapabilityCurator : capabilityCurator !== DEFAULTS.capabilityCurator) {
        ops.push({ op: 'set', path: ['capabilityCurator'], value: capabilityCurator })
      }

      const repoMirrorMode = REPO_MIRROR_MODES.includes(draft.repoMirrorMode)
        ? draft.repoMirrorMode
        : DEFAULTS.repoMirrorMode
      const baseRepoMirrorMode = REPO_MIRROR_MODES.includes(baseDraft?.repoMirrorMode)
        ? baseDraft.repoMirrorMode
        : DEFAULTS.repoMirrorMode
      if (baseDraft ? repoMirrorMode !== baseRepoMirrorMode : repoMirrorMode !== DEFAULTS.repoMirrorMode) {
        ops.push({ op: 'set', path: ['repoMirrorMode'], value: repoMirrorMode })
      }

      const repoMirrorMaxKeep = draft.repoMirrorMaxKeep === undefined
        ? DEFAULTS.repoMirrorMaxKeep
        : parseStrictInt(draft.repoMirrorMaxKeep)
      if (!Number.isSafeInteger(repoMirrorMaxKeep)
        || repoMirrorMaxKeep < MIN_REPO_MIRROR_MAX_KEEP
        || repoMirrorMaxKeep > MAX_REPO_MIRROR_MAX_KEEP) {
        throw new Error(t('error.repoMirrorMaxKeep'))
      }
      if (baseDraft
        ? String(draft.repoMirrorMaxKeep) !== String(baseDraft.repoMirrorMaxKeep)
        : repoMirrorMaxKeep !== DEFAULTS.repoMirrorMaxKeep) {
        ops.push({ op: 'set', path: ['repoMirrorMaxKeep'], value: repoMirrorMaxKeep })
      }

      const fsInspectFallback = FS_INSPECT_FALLBACK_MODES.includes(draft.fsInspectFallback)
        ? draft.fsInspectFallback
        : DEFAULTS.fsInspectFallback
      const baseFsInspectFallback = FS_INSPECT_FALLBACK_MODES.includes(baseDraft?.fsInspectFallback)
        ? baseDraft.fsInspectFallback
        : DEFAULTS.fsInspectFallback
      if (baseDraft
        ? fsInspectFallback !== baseFsInspectFallback
        : fsInspectFallback !== DEFAULTS.fsInspectFallback) {
        ops.push({ op: 'set', path: ['fsInspectFallback'], value: fsInspectFallback })
      }

      const planningDepth = PLANNING_DEPTH_MODES.includes(draft.planningDepth)
        ? draft.planningDepth
        : DEFAULTS.planningDepth
      const basePlanningDepth = PLANNING_DEPTH_MODES.includes(baseDraft?.planningDepth)
        ? baseDraft.planningDepth
        : DEFAULTS.planningDepth
      if (baseDraft
        ? planningDepth !== basePlanningDepth
        : planningDepth !== DEFAULTS.planningDepth) {
        ops.push({ op: 'set', path: ['planningDepth'], value: planningDepth })
      }

      const rawAdvisorMode = draft.advisorMode !== undefined ? draft.advisorMode : draft.planCriticMode
      const advisorMode = rawAdvisorMode ?? DEFAULTS.advisorMode
      if (!ADVISOR_MODES.includes(advisorMode)) {
        throw new Error(t('error.advisorMode'))
      }
      const baseRawAdvisorMode = baseDraft?.advisorMode !== undefined ? baseDraft.advisorMode : baseDraft?.planCriticMode
      const baseAdvisorMode = ADVISOR_MODES.includes(baseRawAdvisorMode) ? baseRawAdvisorMode : DEFAULTS.advisorMode
      if (baseDraft ? advisorMode !== baseAdvisorMode : advisorMode !== DEFAULTS.advisorMode) {
        ops.push({ op: 'set', path: ['advisorMode'], value: advisorMode })
        if (baseDraft && advisorMode === DEFAULTS.advisorMode) {
          ops.push({ op: 'unset', path: ['planCriticMode'] })
        }
      }

      const rawMaxAdvisorRounds = draft.maxAdvisorRounds !== undefined ? draft.maxAdvisorRounds : draft.maxPlanCriticRounds
      const maxAdvisorRounds = rawMaxAdvisorRounds === undefined
        ? DEFAULTS.maxAdvisorRounds
        : parseStrictInt(rawMaxAdvisorRounds)
      if (!Number.isSafeInteger(maxAdvisorRounds)
        || maxAdvisorRounds < MIN_ADVISOR_ROUNDS
        || maxAdvisorRounds > MAX_ADVISOR_ROUNDS) {
        throw new Error(t('error.maxAdvisorRounds'))
      }
      const rawBaseMaxAdvisorRounds = baseDraft?.maxAdvisorRounds !== undefined ? baseDraft.maxAdvisorRounds : baseDraft?.maxPlanCriticRounds
      if (baseDraft
        ? String(rawMaxAdvisorRounds ?? DEFAULTS.maxAdvisorRounds) !== String(rawBaseMaxAdvisorRounds ?? DEFAULTS.maxAdvisorRounds)
        : maxAdvisorRounds !== DEFAULTS.maxAdvisorRounds) {
        ops.push({ op: 'set', path: ['maxAdvisorRounds'], value: maxAdvisorRounds })
        if (baseDraft && maxAdvisorRounds === DEFAULTS.maxAdvisorRounds) {
          ops.push({ op: 'unset', path: ['maxPlanCriticRounds'] })
        }
      }

      const advisorLenses = parseAdvisorLensesDraft(draft.advisorLenses, t)
      let baseAdvisorLenses = DEFAULTS.advisorLenses
      if (baseDraft) {
        try {
          baseAdvisorLenses = parseAdvisorLensesDraft(baseDraft.advisorLenses, t)
        } catch {
          baseAdvisorLenses = null
        }
      }
      if (JSON.stringify(advisorLenses) !== JSON.stringify(baseAdvisorLenses)) {
        ops.push({ op: 'set', path: ['advisorLenses'], value: advisorLenses })
      }

      const planningMcpGroups = parsePlanningMcpGroupsDraft(draft.planningMcpGroups, t)
      let basePlanningMcpGroups = DEFAULTS.planningMcpGroups
      if (baseDraft) {
        try {
          basePlanningMcpGroups = parsePlanningMcpGroupsDraft(baseDraft.planningMcpGroups, t)
        } catch {
          basePlanningMcpGroups = null
        }
      }
      if (JSON.stringify(planningMcpGroups) !== JSON.stringify(basePlanningMcpGroups)) {
        ops.push({ op: 'set', path: ['planningMcpGroups'], value: planningMcpGroups })
      }

      const gateCommands = parseGateCommandsDraft(draft.gateCommands, t)
      let baseGateCommands = DEFAULTS.gateCommands
      if (baseDraft) {
        try {
          baseGateCommands = parseGateCommandsDraft(baseDraft.gateCommands, t)
        } catch {
          baseGateCommands = null
        }
      }
      if (JSON.stringify(gateCommands) !== JSON.stringify(baseGateCommands)) {
        ops.push({ op: 'set', path: ['gateCommands'], value: gateCommands })
      }

      const stallAutoAbortMs = draft.stallAutoAbortMs === undefined
        ? DEFAULTS.stallAutoAbortMs
        : parseStrictInt(draft.stallAutoAbortMs)
      if (!Number.isSafeInteger(stallAutoAbortMs)
        || (stallAutoAbortMs !== 0 && (stallAutoAbortMs < MIN_TIMEOUT_MS || stallAutoAbortMs > MAX_TIMEOUT_MS))) {
        throw new Error(t('error.stallAutoAbortMs'))
      }
      if (baseDraft
        ? String(draft.stallAutoAbortMs) !== String(baseDraft.stallAutoAbortMs)
        : stallAutoAbortMs !== DEFAULTS.stallAutoAbortMs) {
        ops.push({ op: 'set', path: ['stallAutoAbortMs'], value: stallAutoAbortMs })
      }

      for (const spec of GLOBAL_ADVANCED_INT_FIELDS) {
        const rawSpecVal = draft[spec.key] !== undefined
          ? draft[spec.key]
          : (spec.legacyKey ? draft[spec.legacyKey] : undefined)
        const val = rawSpecVal === undefined
          ? DEFAULTS[spec.key]
          : parseStrictInt(rawSpecVal)
        if (!Number.isSafeInteger(val) || val < spec.min || val > spec.max) {
          throw new Error(t(`error.${spec.key}`))
        }
        const rawBaseSpecVal = baseDraft
          ? (baseDraft[spec.key] !== undefined ? baseDraft[spec.key] : (spec.legacyKey ? baseDraft[spec.legacyKey] : undefined))
          : undefined
        if (baseDraft
          ? String(rawSpecVal ?? DEFAULTS[spec.key]) !== String(rawBaseSpecVal ?? DEFAULTS[spec.key])
          : val !== DEFAULTS[spec.key]) {
          ops.push({ op: 'set', path: [spec.key], value: val })
          if (baseDraft && spec.legacyKey && val === DEFAULTS[spec.key]) {
            ops.push({ op: 'unset', path: [spec.legacyKey] })
          }
        }
      }

      return ops
    }

    const PROJECT_OVERRIDE_SET = new Set(PROJECT_OVERRIDE_KEYS)

    /**
     * Build minimal per-project overrides object relative to Global Default draft.
     * Reuses `operations()` so route, pool, range, and boolean validation stay single-sourced,
     * while restricting output strictly to `PROJECT_OVERRIDE_KEYS` (29 allowed project fields).
     */
    function buildWorkspaceOverrides(draft, globalDraft = null, t = createLocalTranslator('en')) {
      const reference = globalDraft ?? toDraft({})
      const scopedDraft = { ...draft }
      for (const key of Object.keys(DEFAULTS)) {
        if (!PROJECT_OVERRIDE_SET.has(key)) scopedDraft[key] = reference[key]
      }
      const ops = operations(scopedDraft, reference, t)
      const overrides = {}
      const roleKeys = new Set([...ROLES, 'advisor', 'scrutinyValidator', 'userTestingValidator'])
      const touchedRoles = new Set()
      for (const op of ops) {
        if (!Array.isArray(op?.path) || op.path.length === 0) continue
        const key = op.path[0]
        if (!PROJECT_OVERRIDE_SET.has(key)) continue
        if (roleKeys.has(key)) {
          touchedRoles.add(key)
          continue
        }
        if (op.op === 'set' && op.path.length === 1) {
          overrides[key] = op.value
        }
      }
      // Backend `validateWorkspaceOverrides` -> `normalizeConfig` requires complete
      // `{ provider, model, reasoningEffort? }` (or `{}` to inherit Lead/session),
      // so emit the full route object whenever any field of a role changed.
      for (const key of touchedRoles) {
        const route = scopedDraft[key]
        const provider = typeof route?.provider === 'string' ? route.provider.trim() : ''
        const model = typeof route?.model === 'string' ? route.model.trim() : ''
        const reasoningEffort = typeof route?.reasoningEffort === 'string' ? route.reasoningEffort.trim() : ''
        overrides[key] = provider && model
          ? { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
          : {}
      }
      return overrides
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
      const abortRef = React.useRef(null)
      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          try { abortRef.current?.abort?.() } catch { /* ignore */ }
          abortRef.current = null
        }
      }, [])
      const load = React.useCallback(async () => {
        const reqId = ++reqIdRef.current
        try { abortRef.current?.abort?.() } catch { /* ignore */ }
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller
        const rawKey = readService(ctx, 'uiSession')?.adapter?.current?.getSnapshot?.()?.key
        const activeSessionId = typeof rawKey === 'string' && rawKey ? rawKey : null
        try {
          if (typeof fetch !== 'function') {
            if (mountedRef.current && reqIdRef.current === reqId) setState(empty)
            return
          }
          const response = await fetch(resolveMissionApiUrl(ROUTE_POLICY_ROUTE), {
            method: 'POST',
            credentials: 'same-origin',
            ...(controller ? { signal: controller.signal } : {}),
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

    function hasConfiguredRoute(route) {
      return Boolean(route && (route.provider || route.model))
    }

    /** Effective route of one role, following the documented inheritance chain. */
    function effectiveRoute(draft, role) {
      const own = role === 'advisor' || role === 'planCritic'
        ? (hasConfiguredRoute(draft?.advisor) ? draft.advisor : draft?.planCritic)
        : draft?.[role]
      if (hasConfiguredRoute(own)) return own
      if (role === 'lead') return null
      if (role === 'worker' || role === 'validator') {
        return hasConfiguredRoute(draft?.lead) ? draft.lead : null
      }
      if (role === 'advisor' || role === 'planCritic') {
        if (hasConfiguredRoute(draft?.scrutinyValidator)) return draft.scrutinyValidator
        if (hasConfiguredRoute(draft?.validator)) return draft.validator
        return hasConfiguredRoute(draft?.lead) ? draft.lead : null
      }
      if (hasConfiguredRoute(draft?.validator)) return draft.validator
      return hasConfiguredRoute(draft?.lead) ? draft.lead : null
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

    function Choice({ id, label, hint, value, disabled, onChange, gridStyle, children }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: gridStyle || S.grid },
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

    function NumberField({ id, label, hint, value, min, max, step, disabled, onChange, gridStyle }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: gridStyle || S.grid },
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

    function TextField({ id, label, hint, value, placeholder, disabled, onChange, gridStyle }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: gridStyle || S.grid },
        h('label', { htmlFor: id, style: S.label }, label),
        h('input', {
          id,
          type: 'text',
          className: 'mp-control',
          style: S.input,
          value,
          placeholder,
          disabled,
          'aria-describedby': hintId,
          onChange: event => onChange(event.target.value),
        }),
        hint ? h('span', { id: hintId, style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function TextareaField({ id, label, hint, value, placeholder, rows = 3, disabled, onChange, gridStyle }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: gridStyle || S.grid },
        h('label', { htmlFor: id, style: S.label }, label),
        h('textarea', {
          id,
          className: 'mp-control',
          style: { ...S.input, minHeight: `${Math.max(2, rows) * 20}px`, resize: 'vertical', fontFamily: 'inherit' },
          rows,
          value,
          placeholder,
          disabled,
          'aria-describedby': hintId,
          onChange: event => onChange(event.target.value),
        }),
        hint ? h('span', { id: hintId, style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function CheckboxField({ id, label, hint, checked, disabled, onChange, gridStyle }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: gridStyle || S.grid },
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
      const current = role === 'advisor' || role === 'planCritic'
        ? (hasConfiguredRoute(draft?.advisor) ? draft.advisor : draft?.planCritic)
        : draft?.[role]
      if (current?.provider || current?.model || current?.reasoningEffort) return null
      let resolved = null
      if (role === 'worker' || role === 'validator') {
        resolved = formatRouteSummary(draft?.lead)
      } else if (role === 'advisor' || role === 'planCritic') {
        resolved = formatRouteSummary(draft?.scrutinyValidator)
          ?? formatRouteSummary(draft?.validator)
          ?? formatRouteSummary(draft?.lead)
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

    function RoleSection({ role, draft, catalog, disabled, onProvider, onModel, onEffort, note, idPrefix = 'mp', gridStyle, t }) {
      const route = draft?.[role] ?? { provider: '', model: '', reasoningEffort: '' }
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
          id: `${idPrefix}-${role}-provider`,
          label: t('field.provider.label'),
          hint: t('field.provider.hint'),
          value: route.provider,
          disabled,
          gridStyle,
          onChange: value => onProvider(role, value),
        },
          h('option', { value: '' }, role === 'lead'
            ? t('field.provider.inheritSession')
            : (role === 'advisor'
              ? t('field.provider.inheritAdvisor')
              : (role === 'planCritic'
                ? t('field.provider.inheritPlanCritic')
                : (role === 'scrutinyValidator' || role === 'userTestingValidator'
                  ? t('field.provider.inheritValidator')
                  : t('field.provider.inheritLead'))))),
          ...providers.map(provider => h('option', { key: provider.id, value: provider.id }, provider.name || provider.id)),
          ...storedProviderUnlisted
            ? [h('option', { key: `missing-${route.provider}`, value: route.provider },
              storedProviderMissing ? t('field.provider.missing', { id: route.provider }) : route.provider)]
            : []),
        h(Choice, {
          id: `${idPrefix}-${role}-model`,
          label: t('field.model.label'),
          hint: t('field.model.hint'),
          value: route.model,
          disabled: disabled || !route.provider,
          gridStyle,
          onChange: value => onModel(role, value),
        },
          h('option', { value: '' }, t('field.model.placeholder')),
          ...(group?.models ?? []).map(entry => h('option', { key: entry.id, value: entry.id }, `${entry.name || entry.id} (${entry.id})`)),
          ...storedModelUnlisted
            ? [h('option', { key: `missing-${route.model}`, value: route.model },
              storedModelMissing ? t('field.model.missing', { id: route.model }) : route.model)]
            : []),
        h(Choice, {
          id: `${idPrefix}-${role}-reasoning`,
          label: t('field.reasoning.label'),
          hint: reasoningHint,
          value: route.reasoningEffort,
          disabled: reasoningDisabled,
          gridStyle,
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

    function MissionConfigFields({
      draft,
      catalog,
      policy = null,
      readonly,
      onStageEdit,
      advancedOpen,
      onToggleAdvanced,
      advancedPanelId,
      idPrefix = 'mp',
      compact = false,
      projectScope = false,
      showPolicy = true,
      t,
    }) {
      const gridStyle = compact ? S.gridCompact : S.grid
      const editRole = (role, patch) => {
        onStageEdit(current => ({ ...current, [role]: { ...current[role], ...patch } }))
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
      const updatePool = updater => onStageEdit(current => ({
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

      const catalogMessage = catalog.status === 'loading'
        ? t('catalog.loading')
        : catalog.status === 'error'
          ? (catalog.groups.length > 0 ? t('catalog.errorWithCache') : t('catalog.error'))
          : catalog.failures.length > 0
            ? t('catalog.partial', { count: catalog.failures.length })
            : t('catalog.ready', { count: catalog.groups.length })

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
            id: `${idPrefix}-worker-pool-${index}-provider`,
            label: t('field.provider.label'),
            hint: t('pool.tier.providerHint'),
            value: tier.provider,
            disabled: readonly,
            gridStyle,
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
            id: `${idPrefix}-worker-pool-${index}-model`,
            label: t('field.model.label'),
            hint: t('field.model.hint'),
            value: tier.model,
            disabled: readonly || !tier.provider,
            gridStyle,
            onChange: value => onPoolModel(index, value),
          },
            h('option', { value: '' }, t('field.model.placeholder')),
            ...(group?.models ?? []).map(entry => h('option', { key: entry.id, value: entry.id }, `${entry.name || entry.id} (${entry.id})`)),
            ...(modelUnlisted
              ? [h('option', { key: `missing-${tier.model}`, value: tier.model },
                modelMissing ? t('field.model.missing', { id: tier.model }) : tier.model)]
              : [])),
          h(Choice, {
            id: `${idPrefix}-worker-pool-${index}-reasoning`,
            label: t('field.reasoning.label'),
            hint: effortMissing ? t('field.reasoning.hintReset', { effort: tier.reasoningEffort }) : t('pool.tier.reasoningHint'),
            value: tier.reasoningEffort,
            disabled: readonly || (efforts.length === 0 && tier.reasoningEffort === ''),
            gridStyle,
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
            id: `${idPrefix}-worker-pool-${index}-weight`,
            label: t('pool.tier.weightLabel'),
            hint: t('pool.tier.weightHint', { max: MAX_POOL_WEIGHT }),
            value: tier.weight,
            min: 0,
            max: MAX_POOL_WEIGHT,
            step: 1,
            disabled: readonly,
            gridStyle,
            onChange: value => editPoolTier(index, { weight: value }),
          }))
      }

      const renderGlobalIntGroup = groupName => (
        projectScope
          ? null
          : GLOBAL_ADVANCED_INT_FIELDS.filter(spec => spec.group === groupName).map(spec => h(NumberField, {
            key: spec.key,
            id: `${idPrefix}-${spec.id}`,
            label: t(`advanced.${spec.key}.label`),
            hint: t(`advanced.${spec.key}.hint`),
            value: draft[spec.key],
            min: spec.min,
            max: spec.max,
            step: spec.step,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, [spec.key]: value })),
          }))
      )

      return h('div', { style: compact ? S.wrapCompact : { display: 'flex', flexDirection: 'column', gap: '18px' } },
        h('div', { style: S.row },
          h('span', {
            style: catalog.status === 'error' ? S.error : S.note,
            role: catalog.status === 'error' ? 'alert' : 'status',
            'aria-live': catalog.status === 'error' ? undefined : 'polite',
          }, catalogMessage),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: compact ? S.buttonCompact : S.button,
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
          idPrefix,
          gridStyle,
          note: role === 'worker' && poolActive
            ? t('pool.overridesWorker')
            : effectiveInheritedRouteText(role, draft, t),
          t,
        })),
        h('section', { style: S.section, key: 'validatorMode' },
          h('p', { style: S.title }, t('validatorMode.title')),
          h(Choice, {
            id: `${idPrefix}-validator-mode`,
            label: t('validatorMode.label'),
            hint: t('validatorMode.hint'),
            value: draft.validatorMode,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, validatorMode: value })),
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
                idPrefix,
                gridStyle,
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
                idPrefix,
                gridStyle,
                note: effectiveInheritedRouteText('userTestingValidator', draft, t),
                t,
              }))
            : null),
        h(RoleSection, {
          role: 'advisor',
          draft,
          catalog,
          disabled: readonly,
          onProvider,
          onModel,
          onEffort,
          idPrefix,
          gridStyle,
          note: effectiveInheritedRouteText('advisor', draft, t),
          t,
        }),
        h('section', { style: S.section, key: 'workerPool' },
          h('p', { style: S.title }, t('pool.title')),
          h('p', { style: S.note }, t('pool.hint')),
          h(Choice, {
            id: `${idPrefix}-worker-pool-mode`,
            label: t('pool.mode.label'),
            hint: t('pool.mode.hint'),
            value: draft.workerPoolMode,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, workerPoolMode: value })),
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
              id: `${idPrefix}-worker-pool-add`,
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
            id: `${idPrefix}-max-workers`,
            label: t('workers.label'),
            hint: t('workers.hint'),
            value: draft.maxWorkers,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, maxWorkers: value })),
          }, ...[1, 2, 3, 4, 5, 6, 7, 8].map(count => h('option', { key: count, value: String(count) }, String(count))))),
        h('section', { style: S.section, key: 'validationBudget' },
          h('p', { style: S.title }, t('budget.title')),
          h(NumberField, {
            id: `${idPrefix}-max-validation-rounds`,
            label: t('budget.maxRounds.label'),
            hint: t('budget.maxRounds.hint'),
            value: draft.maxValidationRounds,
            min: MIN_VALIDATION_ROUNDS,
            max: MAX_VALIDATION_ROUNDS,
            step: 1,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, maxValidationRounds: value })),
          }),
          h(Choice, {
            id: `${idPrefix}-validation-budget-scope`,
            label: t('budget.scope.label'),
            hint: t('budget.scope.hint'),
            value: draft.validationBudgetScope,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, validationBudgetScope: value })),
          },
            h('option', { value: 'milestone' }, t('budget.scope.milestone')),
            h('option', { value: 'mission' }, t('budget.scope.mission'))),
          h('p', { style: S.note, 'aria-live': 'polite' },
            draft.validationBudgetScope === 'mission'
              ? t('budget.scope.summaryMission', { max: String(parseStrictInt(draft.maxValidationRounds) || DEFAULTS.maxValidationRounds) })
              : t('budget.scope.summary', { max: String(parseStrictInt(draft.maxValidationRounds) || DEFAULTS.maxValidationRounds) })),
          showPolicy && policy
            ? [
                h('p', { key: 'policy-title', style: { ...S.title, marginTop: '6px' } }, t('policy.title')),
                h(PolicyBanner, { key: 'policy-banner', policy, t }),
              ]
            : null,
          h(CheckboxField, {
            id: `${idPrefix}-enforce-model-policy`,
            label: t('policy.enforce.label'),
            hint: `${t('policy.enforce.hint')} ${draft.enforceSessionModelPolicy ? t('policy.enforce.on') : t('policy.enforce.off')}`,
            checked: draft.enforceSessionModelPolicy,
            disabled: readonly,
            gridStyle,
            onChange: checked => onStageEdit(current => ({ ...current, enforceSessionModelPolicy: checked })),
          })),
        h('section', { style: S.section, key: 'advanced' },
          h('button', {
            type: 'button',
            id: `${idPrefix}-advanced-toggle`,
            className: 'mp-control',
            style: S.disclosure,
            'aria-expanded': advancedOpen,
            'aria-controls': advancedOpen ? advancedPanelId : undefined,
            onClick: onToggleAdvanced,
          },
            h('span', null, t('advanced.toggle')),
            h('span', { 'aria-hidden': true }, advancedOpen ? '▾' : '▸')),
          h('p', { style: S.note }, projectScope ? t('advanced.projectHint') : t('advanced.hint')),
          advancedOpen ? h('div', { id: advancedPanelId, style: { display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '4px' } },
            !projectScope
              ? h('p', { style: { ...S.title, marginTop: '2px' } }, t('advanced.group.timeouts'))
              : null,
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-worker-timeout-ms`,
                label: t('advanced.workerTimeoutMs.label'),
                hint: t('advanced.workerTimeoutMs.hint'),
                value: draft.workerTimeoutMs,
                min: 0,
                max: MAX_TIMEOUT_MS,
                step: 1000,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, workerTimeoutMs: value })),
              })
              : null,
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-validator-timeout-ms`,
                label: t('advanced.validatorTimeoutMs.label'),
                hint: t('advanced.validatorTimeoutMs.hint'),
                value: draft.validatorTimeoutMs,
                min: 0,
                max: MAX_TIMEOUT_MS,
                step: 1000,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, validatorTimeoutMs: value })),
              })
              : null,
            renderGlobalIntGroup('timeouts'),
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-review-timeout-ms`,
                label: t('advanced.reviewTimeoutMs.label'),
                hint: t('advanced.reviewTimeoutMs.hint'),
                value: draft.reviewTimeoutMs,
                min: 0,
                max: MAX_REVIEW_TIMEOUT_MS,
                step: 1000,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, reviewTimeoutMs: value })),
              })
              : null,
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-dispose-grace-ms`,
                label: t('advanced.disposeGraceMs.label'),
                hint: t('advanced.disposeGraceMs.hint'),
                value: draft.disposeGraceMs,
                min: MIN_DISPOSE_GRACE_MS,
                max: MAX_DISPOSE_GRACE_MS,
                step: 1000,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, disposeGraceMs: value })),
              })
              : null,
            !projectScope
              ? h(CheckboxField, {
                id: `${idPrefix}-auto-enable-teams`,
                label: t('advanced.autoEnableTeams.label'),
                hint: t('advanced.autoEnableTeams.hint'),
                checked: draft.autoEnableTeams,
                disabled: readonly,
                gridStyle,
                onChange: checked => onStageEdit(current => ({ ...current, autoEnableTeams: checked })),
              })
              : null,
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-state-ttl-days`,
                label: t('advanced.stateTtlDays.label'),
                hint: t('advanced.stateTtlDays.hint'),
                value: draft.stateTtlDays,
                min: 0,
                max: MAX_STATE_TTL_DAYS,
                step: 1,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, stateTtlDays: value })),
              })
              : null,
            !projectScope
              ? h('p', { style: { ...S.title, marginTop: '6px' } }, t('advanced.group.watchdog'))
              : null,
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-stall-auto-abort-ms`,
                label: t('advanced.stallAutoAbortMs.label'),
                hint: t('advanced.stallAutoAbortMs.hint'),
                value: draft.stallAutoAbortMs,
                min: 0,
                max: MAX_TIMEOUT_MS,
                step: 1000,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, stallAutoAbortMs: value })),
              })
              : null,
            renderGlobalIntGroup('watchdog'),
            !projectScope
              ? h('p', { style: { ...S.title, marginTop: '6px' } }, t('advanced.group.scaleAndLimits'))
              : null,
            renderGlobalIntGroup('scale'),
            h(NumberField, {
              id: `${idPrefix}-worker-soft-wrap-up-lead-ms`,
              label: t('advanced.workerSoftWrapUpLeadMs.label'),
              hint: t('advanced.workerSoftWrapUpLeadMs.hint'),
              value: draft.workerSoftWrapUpLeadMs,
              min: 0,
              max: MAX_WORKER_SOFT_WRAP_UP_LEAD_MS,
              step: 1000,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, workerSoftWrapUpLeadMs: value })),
            }),
            h(Choice, {
              id: `${idPrefix}-tool-isolation`,
              label: t('advanced.toolIsolation.label'),
              hint: t('advanced.toolIsolation.hint'),
              value: draft.toolIsolation,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, toolIsolation: value })),
            },
              h('option', { value: 'strict' }, t('advanced.toolIsolation.strict')),
              h('option', { value: 'workers-only' }, t('advanced.toolIsolation.workersOnly')),
              h('option', { value: 'off' }, t('advanced.toolIsolation.off'))),
            h(CheckboxField, {
              id: `${idPrefix}-lead-auto-approve-sensitive`,
              label: t('advanced.leadAutoApproveSensitive.label'),
              hint: t('advanced.leadAutoApproveSensitive.hint'),
              checked: draft.leadAutoApproveSensitive,
              disabled: readonly,
              gridStyle,
              onChange: checked => onStageEdit(current => ({ ...current, leadAutoApproveSensitive: checked })),
            }),
            h(Choice, {
              id: `${idPrefix}-capability-curator`,
              label: t('advanced.capabilityCurator.label'),
              hint: t('advanced.capabilityCurator.hint'),
              value: draft.capabilityCurator,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, capabilityCurator: value })),
            },
              h('option', { value: 'auto' }, t('advanced.capabilityCurator.auto')),
              h('option', { value: 'always' }, t('advanced.capabilityCurator.always')),
              h('option', { value: 'inline' }, t('advanced.capabilityCurator.inline'))),
            h(Choice, {
              id: `${idPrefix}-repo-mirror-mode`,
              label: t('advanced.repoMirrorMode.label'),
              hint: t('advanced.repoMirrorMode.hint'),
              value: draft.repoMirrorMode,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, repoMirrorMode: value })),
            },
              h('option', { value: 'on-approve' }, t('advanced.repoMirrorMode.onApprove')),
              h('option', { value: 'on-seal' }, t('advanced.repoMirrorMode.onSeal')),
              h('option', { value: 'off' }, t('advanced.repoMirrorMode.off'))),
            h(NumberField, {
              id: `${idPrefix}-repo-mirror-max-keep`,
              label: t('advanced.repoMirrorMaxKeep.label'),
              hint: t('advanced.repoMirrorMaxKeep.hint'),
              value: draft.repoMirrorMaxKeep,
              min: MIN_REPO_MIRROR_MAX_KEEP,
              max: MAX_REPO_MIRROR_MAX_KEEP,
              step: 1,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, repoMirrorMaxKeep: value })),
            }),
            h(Choice, {
              id: `${idPrefix}-fs-inspect-fallback`,
              label: t('advanced.fsInspectFallback.label'),
              hint: t('advanced.fsInspectFallback.hint'),
              value: draft.fsInspectFallback,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, fsInspectFallback: value })),
            },
              h('option', { value: 'auto' }, t('advanced.fsInspectFallback.auto')),
              h('option', { value: 'always' }, t('advanced.fsInspectFallback.always')),
              h('option', { value: 'off' }, t('advanced.fsInspectFallback.off'))),
            h(Choice, {
              id: `${idPrefix}-planning-depth`,
              label: t('advanced.planningDepth.label'),
              hint: t('advanced.planningDepth.hint'),
              value: draft.planningDepth,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, planningDepth: value })),
            },
              h('option', { value: 'auto' }, t('advanced.planningDepth.auto')),
              h('option', { value: 'deep' }, t('advanced.planningDepth.deep'))),
            h(Choice, {
              id: `${idPrefix}-advisor-mode`,
              label: t('advanced.advisorMode.label'),
              hint: t('advanced.advisorMode.hint'),
              value: draft.advisorMode,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, advisorMode: value })),
            },
              h('option', { value: 'blocking' }, t('advanced.advisorMode.blocking')),
              h('option', { value: 'advisory' }, t('advanced.advisorMode.advisory')),
              h('option', { value: 'on_demand' }, t('advanced.advisorMode.on_demand')),
              h('option', { value: 'off' }, t('advanced.advisorMode.off'))),
            h(NumberField, {
              id: `${idPrefix}-max-advisor-rounds`,
              label: t('advanced.maxAdvisorRounds.label'),
              hint: t('advanced.maxAdvisorRounds.hint'),
              value: draft.maxAdvisorRounds,
              min: MIN_ADVISOR_ROUNDS,
              max: MAX_ADVISOR_ROUNDS,
              step: 1,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, maxAdvisorRounds: value })),
            }),
            h(Choice, {
              id: `${idPrefix}-advisor-lenses`,
              label: t('advanced.advisorLenses.label'),
              hint: t('advanced.advisorLenses.hint'),
              value: Array.isArray(draft.advisorLenses) ? 'custom' : 'auto',
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({
                ...current,
                advisorLenses: value === 'custom'
                  ? (Array.isArray(current.advisorLenses) && current.advisorLenses.length > 0
                    ? current.advisorLenses
                    : ['technical', 'security'])
                  : 'auto',
              })),
            },
              h('option', { value: 'auto' }, t('advanced.advisorLenses.auto')),
              h('option', { value: 'custom' }, t('advanced.advisorLenses.custom'))),
            Array.isArray(draft.advisorLenses)
              ? h('div', { style: gridStyle || S.grid },
                h('span', { style: S.label }, ''),
                h('div', {
                  role: 'group',
                  'aria-label': t('advanced.advisorLenses.label'),
                  style: { gridColumn: '2', display: 'flex', flexWrap: 'wrap', gap: '8px 14px' },
                },
                  ...ADVISOR_LENS_OPTIONS.map(lens => h('label', {
                    key: lens,
                    htmlFor: `${idPrefix}-advisor-lens-${lens}`,
                    style: {
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      fontSize: '12px',
                      color: 'var(--dsw-alias-label-secondary)',
                      cursor: readonly ? 'default' : 'pointer',
                    },
                  },
                    h('input', {
                      id: `${idPrefix}-advisor-lens-${lens}`,
                      type: 'checkbox',
                      className: 'mp-control',
                      checked: draft.advisorLenses.includes(lens),
                      disabled: readonly,
                      onChange: event => {
                        const checked = Boolean(event.target.checked)
                        onStageEdit(current => {
                          const prev = Array.isArray(current.advisorLenses) ? current.advisorLenses : []
                          const next = checked
                            ? [...prev.filter(item => item !== lens), lens]
                            : prev.filter(item => item !== lens)
                          return { ...current, advisorLenses: next }
                        })
                      },
                    }),
                    h('span', null, t(`advanced.advisorLenses.${lens}`))))))
              : null,
            h(TextField, {
              id: `${idPrefix}-planning-mcp-groups`,
              label: t('advanced.planningMcpGroups.label'),
              hint: t('advanced.planningMcpGroups.hint'),
              value: draft.planningMcpGroups,
              placeholder: 'mcp:my-docs, mcp:search',
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, planningMcpGroups: value })),
            }),
            h(TextareaField, {
              id: `${idPrefix}-gate-commands`,
              label: t('advanced.gateCommands.label'),
              hint: t('advanced.gateCommands.hint'),
              value: draft.gateCommands,
              placeholder: t('advanced.gateCommands.placeholder'),
              rows: 3,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, gateCommands: value })),
            })) : null))
    }

    function MissionForm({ ctx, form: propForm, t: propT, embedded = false }) {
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
      const idPrefix = embedded ? 'mp-global' : 'mp'
      const advancedPanelId = usePanelId(`${idPrefix}-advanced-panel`)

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

      return h('div', { style: embedded ? S.wrapCompact : S.wrap, 'aria-busy': busy, 'data-mission-global-form': '' },
        h('p', { style: S.note }, t('form.intro')),
        !embedded
          ? h('p', { style: { ...S.note, padding: '8px 10px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1)' }, 'data-mission-project-hint': '' }, t('form.projectHint'))
          : null,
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
        h(MissionConfigFields, {
          draft,
          catalog,
          policy,
          readonly,
          onStageEdit: stageEdit,
          advancedOpen,
          onToggleAdvanced: () => setAdvancedOpen(open => !open),
          advancedPanelId,
          idPrefix,
          compact: embedded,
          showPolicy: true,
          t,
        }),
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
        !embedded ? h('p', { style: S.note }, t('form.footer')) : null)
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
      if (value === null || value === undefined || value === '') return null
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
      const activeJobsCount = Array.isArray(mission.activeJobs) ? mission.activeJobs.length : 0
      return Number(mission.runningWorkers ?? 0) > 0
        || Number(mission.runningValidators ?? 0) > 0
        || Number(mission.runningResearch ?? 0) > 0
        || Number(mission.runningCritics ?? 0) > 0
        || activeJobsCount > 0
    }

    function shouldPollLiveActivity(mission) {
      if (!mission || mission.phase === 'completed' || mission.paused) return false
      if (isMissionRunning(mission)) return true
      return mission.phase === 'planning' || mission.phase === 'validating'
    }

    // Shared 1Hz clock ref-counted across all mounted <ElapsedTime /> leaf nodes,
    // so live timers never trigger full-tree re-renders of MissionBoardTab or MissionDock.
    const liveClockListeners = new Set()
    let liveClockTick = 0
    let liveClockHandle = null

    function subscribeLiveClock(listener) {
      liveClockListeners.add(listener)
      if (liveClockHandle === null && setTickInterval) {
        liveClockHandle = setTickInterval(() => {
          liveClockTick += 1
          for (const cb of [...liveClockListeners]) cb()
        }, 1000)
      }
      return () => {
        liveClockListeners.delete(listener)
        if (liveClockListeners.size === 0 && liveClockHandle !== null) {
          if (clearTickInterval) clearTickInterval(liveClockHandle)
          liveClockHandle = null
        }
      }
    }

    function getLiveClockTick() {
      return liveClockTick
    }

    function useLiveTick(active) {
      const subscribe = React.useCallback(
        cb => (active ? subscribeLiveClock(cb) : () => {}),
        [active],
      )
      return React.useSyncExternalStore(subscribe, getLiveClockTick, getLiveClockTick)
    }

    function resolveTaskDurationMs(task, nowMs = Date.now()) {
      if (!task || typeof task !== 'object') return null
      if (task.status === 'in_progress' && typeof task.startedAt === 'number' && Number.isFinite(task.startedAt)) {
        if (task.finishedAt === null
          || task.finishedAt === undefined
          || (task.startedAt > 0 && task.finishedAt === 0)) {
          return Math.max(0, nowMs - task.startedAt)
        }
      }
      return task.durationMs ?? null
    }

    function ElapsedTime({ task, startedAt, finishedAt, durationMs, active, style, title }) {
      const taskRunning = Boolean(task && task.status === 'in_progress' && typeof task.startedAt === 'number' && Number.isFinite(task.startedAt) && (task.finishedAt === null || task.finishedAt === undefined || (task.startedAt > 0 && task.finishedAt === 0)))
      const isRunning = task ? (active !== false && taskRunning) : Boolean(active)
      useLiveTick(isRunning)
      const nowMs = Date.now()
      let ms = null
      if (task) {
        ms = resolveTaskDurationMs(task, nowMs)
      } else if (isRunning && typeof startedAt === 'number' && Number.isFinite(startedAt)) {
        ms = Math.max(0, nowMs - startedAt)
      } else if (typeof durationMs === 'number' && Number.isFinite(durationMs)) {
        ms = durationMs
      } else if (typeof startedAt === 'number' && Number.isFinite(startedAt) && typeof finishedAt === 'number' && Number.isFinite(finishedAt)) {
        ms = Math.max(0, finishedAt - startedAt)
      }
      const label = formatWireDuration(ms)
      if (!label) return null
      return h('span', { style: style || S.pill, title, 'data-mission-elapsed': isRunning ? 'live' : 'final' }, label)
    }

    function sumTokenUsage(usage) {
      if (!usage || typeof usage !== 'object') return null
      if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) {
        return usage.totalTokens
      }
      const parts = [usage.uncachedInputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens]
      if (parts.some(value => typeof value === 'number' && Number.isFinite(value))) {
        return parts.reduce((sum, value) => sum + (typeof value === 'number' && Number.isFinite(value) ? value : 0), 0)
      }
      return null
    }

    function formatCompactTokens(value) {
      if (value === null || value === undefined || value === '') return null
      const num = Number(value)
      if (!Number.isFinite(num) || num < 0) return null
      const scale = n => (n >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10))
      if (num < 1_000) return `${Math.round(num)} tok`
      if (num < 1_000_000) return `${scale(num / 1_000)}K tok`
      return `${scale(num / 1_000_000)}M tok`
    }

    function blockedReasonText(mission) {
      const raw = mission?.blockedReason
      if (!raw) return null
      if (typeof raw === 'string') return raw.trim() || null
      if (typeof raw === 'object') {
        const msg = String(raw.message ?? '').trim()
        const code = String(raw.code ?? '').trim()
        if (msg && code) return `${msg} (${code})`
        return msg || code || null
      }
      return null
    }

    function markdownLabels(t) {
      return {
        code: {
          copyLabel: t('markdown.copy'),
          copiedLabel: t('markdown.copied'),
          toolbarLabels: {
            codeLabel: t('markdown.codeTitle'),
            wrapLabel: t('markdown.wrap'),
            unwrapLabel: t('markdown.unwrap'),
          },
        },
        footnotes: t('markdown.footnotes'),
      }
    }

    function isReactComponent(comp) {
      if (typeof comp === 'function') return true
      return typeof comp === 'object' && comp !== null && ('$$typeof' in comp || typeof comp.type === 'function')
    }

    function renderMarkdownBlock({ text, raw = false, t, preStyle, 'data-markdown-view': dataAttr } = {}) {
      const content = String(text ?? '')
      if (!raw && isReactComponent(uiPrimitives?.MarkdownText)) {
        return h('div', { className: 'mp-markdown', 'data-markdown-view': dataAttr || 'rendered' },
          h(uiPrimitives.MarkdownText, { text: content, labels: markdownLabels(t) }))
      }
      return h('pre', {
        role: 'region',
        'data-markdown-view': dataAttr || 'raw',
        style: preStyle || { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', fontFamily: 'monospace' },
      }, content)
    }

    async function copyToClipboard(text) {
      try {
        if (typeof navigator !== 'undefined' && typeof navigator?.clipboard?.writeText === 'function') {
          await navigator.clipboard.writeText(String(text ?? ''))
          return true
        }
      } catch { /* fall through */ }
      return false
    }

    // Cross-surface navigation intent so MissionDock's Plan / Models buttons can open
    // MissionBoardTab directly onto the target view ('board' | 'plan' | 'models')
    // without relying on DSH tab params.
    let boardViewIntent = { sessionId: null, view: null, seq: 0 }
    const boardViewListeners = new Set()

    function requestMissionBoardView(sessionId, view) {
      boardViewIntent = { sessionId: sessionId || null, view: view || null, seq: boardViewIntent.seq + 1 }
      for (const listener of [...boardViewListeners]) listener()
    }

    function consumeMissionBoardView(sessionId) {
      if (!sessionId || boardViewIntent.sessionId !== sessionId || !boardViewIntent.view) return null
      const hit = { sessionId: boardViewIntent.sessionId, view: boardViewIntent.view, seq: boardViewIntent.seq }
      boardViewIntent = { sessionId: null, view: null, seq: boardViewIntent.seq }
      return hit
    }

    function subscribeBoardViewIntent(listener) {
      boardViewListeners.add(listener)
      return () => { boardViewListeners.delete(listener) }
    }

    function getBoardViewIntent() {
      return boardViewIntent
    }

    function taskStatusStyle(status) {
      if (status === 'in_progress') return { ...S.pill, ...S.pillActive }
      if (status === 'blocked') return { ...S.pill, ...S.pillWarn }
      if (status === 'completed') return { ...S.pill, ...S.pillSuccess }
      if (status === 'failed' || status === 'stalled') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function taskStatusLabel(status, t) {
      if (status === 'blocked') return typeof t === 'function' ? t('task.status.blocked') : 'blocked'
      if (status === 'stalled') return typeof t === 'function' ? t('agents.stall.stalled') : 'Stalled'
      return String(status || 'pending')
    }

    function blockReasonLabel(reasonCode, t) {
      const code = String(reasonCode ?? '').trim()
      if (!code) return ''
      const key = `task.blockReason.${code}`
      if (typeof t === 'function' && Object.prototype.hasOwnProperty.call(DICT_EN, key)) {
        return t(key)
      }
      return code
    }

    function stallStateStyle(stallState) {
      if (stallState === 'stalled') return { ...S.pill, ...S.pillError }
      if (stallState === 'warning') return { ...S.pill, ...S.pillWarn }
      return S.pill
    }

    function stallStateLabel(stallState, t) {
      if (stallState === 'stalled') return typeof t === 'function' ? t('agents.stall.stalled') : 'Stalled'
      if (stallState === 'warning') return typeof t === 'function' ? t('agents.stall.warning') : 'Slow · warning'
      return null
    }

    function stallReasonLabel(stallReason, t) {
      const code = String(stallReason ?? '').trim()
      if (!code) return ''
      const key = `agents.stallReason.${code}`
      if (typeof t === 'function' && Object.prototype.hasOwnProperty.call(DICT_EN, key)) {
        return t(key)
      }
      return code
    }

    function resolveIdleMs(job, nowMs = Date.now()) {
      if (!job || typeof job !== 'object') return null
      if (typeof job.idleMs === 'number' && Number.isFinite(job.idleMs) && job.idleMs >= 0) {
        return job.idleMs
      }
      const streamTs = typeof job.lastStreamAt === 'number' && Number.isFinite(job.lastStreamAt) ? job.lastStreamAt : 0
      const actTs = typeof job.lastActivityAt === 'number' && Number.isFinite(job.lastActivityAt) ? job.lastActivityAt : 0
      const lastPulse = Math.max(streamTs, actTs)
      if (lastPulse > 0) {
        return Math.max(0, nowMs - lastPulse)
      }
      return null
    }

    function formatIdleAge(job, nowMs = Date.now()) {
      const ms = resolveIdleMs(job, nowMs)
      if (ms === null) return null
      return formatWireDuration(ms)
    }

    function warmRetryBadgeInfo(reusedWorktree, t) {
      if (reusedWorktree === true) {
        return {
          kind: 'warm',
          label: typeof t === 'function' ? t('drawer.warmRetry') : 'Warm Retry',
          style: { ...S.pill, ...S.pillActive },
        }
      }
      if (reusedWorktree === false) {
        return {
          kind: 'clean',
          label: typeof t === 'function' ? t('drawer.cleanReset') : 'Clean Reset',
          style: S.pill,
        }
      }
      return null
    }

    function sameModelWarningBadge(sameModelAsWorker, t) {
      if (sameModelAsWorker !== true) return null
      return {
        label: typeof t === 'function' ? t('board.validationSameModelWarn') : 'Same model as Worker — independence warning',
        title: typeof t === 'function' ? t('board.validationSameModelTooltip') : '',
        style: { ...S.pill, ...S.pillWarn },
      }
    }

    function advisorVerdictStyle(verdict) {
      if (verdict === 'APPROVE' || verdict === 'APPROVE_WITH_NOTES') return { ...S.pill, ...S.pillSuccess }
      if (verdict === 'REVISE') return { ...S.pill, ...S.pillWarn }
      if (verdict === 'ERROR') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function criticVerdictStyle(verdict) {
      return advisorVerdictStyle(verdict)
    }

    function advisoryStanceStyle(stance) {
      if (stance === 'ENDORSE') return { ...S.pill, ...S.pillSuccess }
      if (stance === 'SUGGEST_IMPROVEMENTS') return { ...S.pill, ...S.pillWarn }
      if (stance === 'CAUTION') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function advisoryLensLabel(lens, t) {
      const key = typeof lens === 'string' ? lens.trim().toLowerCase() : ''
      if (ADVISORY_OUTPUT_LENS_IDS.includes(key)) {
        return typeof t === 'function' ? t(`advisory.lens.${key}`) : key
      }
      return String(lens ?? '')
    }

    function findingSeverityStyle(severity) {
      if (severity === 'P0_CONTRACT' || severity === 'blocker' || severity === 'error') {
        return { ...S.pill, ...S.pillError }
      }
      if (severity === 'P1_REGRESSION' || severity === 'warning' || severity === 'warn') {
        return { ...S.pill, ...S.pillWarn }
      }
      return S.pill
    }

    function ledgerStatusStyle(status) {
      if (status === 'resolved') return { ...S.pill, ...S.pillSuccess }
      if (status === 'persistent' || status === 'newly_introduced') return { ...S.pill, ...S.pillWarn }
      if (status === 'open') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function taskSalvageInfo(task, t) {
      const raw = task?.salvageable
      if (!raw) return null
      if (raw === true) {
        return {
          salvageable: true,
          clean: true,
          inScope: true,
          dirtyCount: 0,
          commits: 1,
          hasCommits: true,
          violatingPaths: [],
          changedFiles: [],
          headSha: null,
          label: typeof t === 'function' ? t('board.taskSalvageable', { commits: 1 }) : 'Salvageable · 1 commit(s)',
        }
      }
      if (typeof raw !== 'object') return null
      const commitCount = Array.isArray(raw.commits)
        ? raw.commits.length
        : (Number.isSafeInteger(raw.commits) && raw.commits >= 0
          ? raw.commits
          : (raw.hasCommits ? 1 : 0))
      const hasCommits = Boolean(raw.hasCommits || commitCount > 0 || raw.headSha)
      if (!raw.salvageable && !hasCommits) return null
      const isCleanSalvage = Boolean(raw.salvageable && (raw.clean !== false) && (raw.inScope !== false))
      const labelKey = isCleanSalvage ? 'board.taskSalvageable' : 'board.taskPartialCommits'
      return {
        salvageable: Boolean(raw.salvageable),
        isCleanSalvage,
        clean: raw.clean !== false,
        inScope: raw.inScope !== false,
        dirtyCount: Number.isSafeInteger(raw.dirtyCount) ? raw.dirtyCount : 0,
        commits: commitCount,
        hasCommits,
        violatingPaths: Array.isArray(raw.violatingPaths) ? raw.violatingPaths : [],
        changedFiles: Array.isArray(raw.changedFiles) ? raw.changedFiles : [],
        headSha: typeof raw.headSha === 'string' && raw.headSha ? raw.headSha : null,
        label: typeof t === 'function' ? t(labelKey, { commits: commitCount }) : `${isCleanSalvage ? 'Salvageable' : 'Partial'} · ${commitCount} commit(s)`,
      }
    }

    function resolveAdvisoryView(mission) {
      if (!mission || typeof mission !== 'object') return null
      const prAdv = mission.pendingReview?.advisory && typeof mission.pendingReview.advisory === 'object'
        ? mission.pendingReview.advisory
        : null
      const prCrit = mission.pendingReview?.advisoryCritic && typeof mission.pendingReview.advisoryCritic === 'object'
        ? mission.pendingReview.advisoryCritic
        : null
      const statsAdv = mission.planningStats?.lastAdvisory && typeof mission.planningStats.lastAdvisory === 'object'
        ? mission.planningStats.lastAdvisory
        : null
      const statsCrit = mission.planningStats?.lastCritic && typeof mission.planningStats.lastCritic === 'object'
        ? mission.planningStats.lastCritic
        : null
      const topAdv = mission.advisory && typeof mission.advisory === 'object'
        ? mission.advisory
        : null
      const primary = prAdv ?? statsAdv ?? topAdv ?? prCrit ?? statsCrit
      if (!primary) return null
      const detailed = statsAdv ?? topAdv ?? prAdv ?? statsCrit ?? prCrit
      const pickArr = (...lists) => {
        for (const list of lists) {
          if (Array.isArray(list) && list.length > 0) return list
        }
        return []
      }
      return {
        verdict: primary.verdict ?? detailed?.verdict ?? null,
        summary: typeof primary.summary === 'string' && primary.summary ? primary.summary : (detailed?.summary ?? ''),
        confidence: primary.confidence ?? detailed?.confidence ?? null,
        stance: primary.stance ?? detailed?.stance ?? null,
        lensesApplied: pickArr(primary.lensesApplied, detailed?.lensesApplied),
        strengths: pickArr(primary.strengths, detailed?.strengths),
        criticalFindings: pickArr(primary.criticalFindings, detailed?.criticalFindings, primary.topFindings, detailed?.topFindings),
        gaps: pickArr(primary.gaps, detailed?.gaps, primary.gapsToAdd, detailed?.gapsToAdd, primary.topGaps, detailed?.topGaps),
        risks: pickArr(primary.risks, detailed?.risks, primary.topRisks, detailed?.topRisks),
        challengeQuestions: pickArr(primary.challengeQuestions, detailed?.challengeQuestions),
        openQuestions: pickArr(primary.openQuestions, detailed?.openQuestions),
        warnings: pickArr(primary.warnings, detailed?.warnings),
        tradeoffs: pickArr(primary.tradeoffs, detailed?.tradeoffs, primary.adjustmentsAndTradeoffs, detailed?.adjustmentsAndTradeoffs, primary.topTradeoffs, detailed?.topTradeoffs),
        recommendations: pickArr(primary.recommendations, detailed?.recommendations),
        recommendedResources: pickArr(primary.recommendedResources, detailed?.recommendedResources),
        verifiedPaths: pickArr(primary.verifiedPaths, detailed?.verifiedPaths),
        reportName: primary.reportName ?? detailed?.reportName ?? null,
        mode: primary.mode ?? detailed?.mode ?? null,
        round: Number.isSafeInteger(primary.round) ? primary.round : (Number.isSafeInteger(detailed?.round) ? detailed.round : null),
        status: primary.status ?? detailed?.status ?? null,
      }
    }

    function missionBlockedTasksCount(mission) {
      if (!mission || typeof mission !== 'object') return 0
      if (Number.isInteger(mission.blockedTasksCount) && mission.blockedTasksCount >= 0) {
        return mission.blockedTasksCount
      }
      const tasks = Array.isArray(mission.tasks) ? mission.tasks : []
      return tasks.filter(task => task?.status === 'blocked' && !task?.supersededBy).length
    }

    function missionStalledCount(liveActivity) {
      if (!liveActivity || typeof liveActivity !== 'object') return 0
      if (Number.isInteger(liveActivity.stalledCount) && liveActivity.stalledCount >= 0) {
        return liveActivity.stalledCount
      }
      const jobs = Array.isArray(liveActivity.activeJobs) ? liveActivity.activeJobs : []
      return jobs.filter(job => job?.stallState === 'stalled').length
    }

    function isAwaitingClarification(mission, liveActivity = null) {
      return Boolean(
        mission
        && mission.phase === 'planning'
        && !mission.approved
        && (liveActivity?.pendingAskInFlight === true || mission.planningStats?.pendingAskInFlight === true),
      )
    }

    function isProblemTask(task) {
      if (!task || typeof task !== 'object') return false
      return task.status === 'failed'
        || task.status === 'blocked'
        || task.integrationStatus === 'failed'
        || task.integrationStatus === 'conflict'
        || task.integrationStatus === 'out_of_scope'
    }

    function formatPersonaBadge(entity, fallbackEmoji = null) {
      if (!entity || typeof entity !== 'object') return null
      const label = String(entity.personaName || entity.personaSlug || '').trim()
      if (!label) return null
      const emoji = String(entity.personaEmoji || fallbackEmoji || '').trim() || '🧩'
      const slug = String(entity.personaSlug || '').trim() || null
      return {
        emoji,
        label,
        slug,
        text: `${emoji} ${label}`,
        title: slug && slug !== label ? `${label} (${slug})` : label,
      }
    }

    function formatRepoMirrorDir(rawDir) {
      const text = String(rawDir ?? '').trim()
      if (!text) return null
      const normalized = text.replace(/\\/g, '/')
      const idx = normalized.lastIndexOf('/.mission/')
      if (idx >= 0) return normalized.slice(idx + 1)
      if (normalized.endsWith('/.mission')) return '.mission'
      return normalized
    }

    function filterMissionTasks(tasks, filter, opts = null) {
      let list = Array.isArray(tasks) ? tasks : []
      if (filter === 'running') list = list.filter(task => task?.status === 'in_progress')
      else if (filter === 'pending') list = list.filter(task => !task?.status || task.status === 'pending' || task.status === 'blocked')
      else if (filter === 'done') list = list.filter(task => task?.status === 'completed')
      else if (filter === 'problems') list = list.filter(isProblemTask)
      if (opts && typeof opts === 'object') {
        if (opts.milestoneId && opts.milestoneId !== 'all') {
          list = list.filter(task => (task?.milestoneId || 'M1') === opts.milestoneId)
        }
        const query = String(opts.query ?? '').trim().toLowerCase()
        if (query) {
          list = list.filter(task => {
            const haystack = [
              task?.id,
              task?.subject,
              task?.workerName,
              task?.milestoneId,
              task?.personaSlug,
              task?.personaName,
              task?.route?.model,
              task?.route?.provider,
            ].filter(Boolean).join(' ').toLowerCase()
            return haystack.includes(query)
          })
        }
      }
      return list
    }

    function partitionKanbanTasks(tasks) {
      const list = Array.isArray(tasks) ? tasks : []
      const columns = { pending: [], running: [], problems: [], done: [] }
      for (const task of list) {
        if (!task || typeof task !== 'object') continue
        if (isProblemTask(task)) columns.problems.push(task)
        else if (task.status === 'in_progress') columns.running.push(task)
        else if (task.status === 'completed') columns.done.push(task)
        else columns.pending.push(task)
      }
      return columns
    }

    function computeTaskProgressSegments(tasks) {
      const cols = partitionKanbanTasks(tasks)
      const done = cols.done.length
      const running = cols.running.length
      const problems = cols.problems.length
      const pending = cols.pending.length
      const total = done + running + problems + pending
      if (total <= 0) {
        return { total: 0, done: 0, running: 0, problems: 0, pending: 0, pct: 0, donePct: 0, runningPct: 0, problemsPct: 0 }
      }
      const round2 = value => Math.round(value * 100) / 100
      const pct = Math.round((done / total) * 100)
      const donePct = Math.min(100, round2((done / total) * 100))
      const runningPct = Math.max(0, Math.min(round2(100 - donePct), round2((running / total) * 100)))
      const problemsPct = Math.max(0, Math.min(round2(100 - donePct - runningPct), round2((problems / total) * 100)))
      return { total, done, running, problems, pending, pct, donePct, runningPct, problemsPct }
    }

    function computeMissionPhaseSteps(mission) {
      const stageIds = ['planning', 'executing', 'validating', 'completed']
      const rawPhase = typeof mission?.phase === 'string' ? mission.phase : 'planning'
      const currentIdx = stageIds.indexOf(rawPhase) >= 0 ? stageIds.indexOf(rawPhase) : 0
      const hasBlocked = Boolean(mission?.blockedReason || mission?.stoppingUnconfirmed)
      const isPaused = Boolean(mission?.paused)
      return stageIds.map((id, idx) => {
        if (idx < currentIdx) return { id, state: 'done' }
        if (idx === currentIdx) {
          if (hasBlocked) return { id, state: 'blocked' }
          if (isPaused) return { id, state: 'paused' }
          return { id, state: id === 'completed' ? 'done' : 'active' }
        }
        return { id, state: 'pending' }
      })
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
      const needsName = kind === 'report' || kind === 'plan_version'
      if (needsName && !name) return null
      const tail = needsName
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
      const needsName = kind === 'report' || kind === 'plan_version'
      if (!needsName && rawName !== undefined) return null
      try {
        const sessionId = decodeURIComponent(rawSession)
        const name = rawName !== undefined ? decodeURIComponent(rawName) : null
        if (!sessionId) return null
        if (kind === 'report') {
          if (!name || name.includes('..') || !/^(?:(?:candidate|validator|worker|critic|research)-[A-Za-z0-9._-]{1,160}\.md|host-gate-[A-Za-z0-9._-]{1,160}\.(?:log|md))$/.test(name)) {
            return null
          }
        }
        if (kind === 'plan_version') {
          if (!name || name.includes('..') || !PLAN_VERSION_NAME_RE.test(name)) {
            return null
          }
        }
        return { sessionId, kind, name }
      } catch {
        return null
      }
    }

    function buildArtifactFetchBody(parsed) {
      if (!parsed || typeof parsed !== 'object') return null
      const body = { sessionId: parsed.sessionId, kind: parsed.kind }
      if (typeof parsed.name === 'string' && parsed.name) {
        body.name = parsed.name
      }
      return body
    }

    function extractApiError(result, status) {
      if (typeof result?.error === 'string' && result.error.trim()) return result.error.trim()
      if (typeof result?.error?.message === 'string' && result.error.message.trim()) return result.error.message.trim()
      if (typeof result?.message === 'string' && result.message.trim()) return result.message.trim()
      return String(status ?? 'error')
    }

    async function fetchMissionArtifact(parsed, { signal } = {}) {
      const body = buildArtifactFetchBody(parsed)
      if (!body || typeof fetch !== 'function') {
        return { ok: false, error: { message: 'artifact unavailable' } }
      }
      try {
        const response = await fetch(resolveMissionApiUrl(ARTIFACT_ROUTE), {
          method: 'POST',
          credentials: 'same-origin',
          ...(signal ? { signal } : {}),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        const result = await response.json()
        if (!response.ok || !result?.ok) {
          return { ok: false, error: { message: extractApiError(result, response.status) } }
        }
        return { ok: true, value: result.value }
      } catch (error) {
        return { ok: false, error: { message: error?.message || String(error) } }
      }
    }

    function subagentChatAddress(sessionId, childId, mode = 'one-shot') {
      if (typeof sessionId !== 'string' || !sessionId || typeof childId !== 'string' || !childId) return null
      const safeMode = SUBAGENT_CHAT_MODES.includes(mode) ? mode : 'one-shot'
      return `${SUBAGENT_CHAT_PREFIX}${encodeURIComponent(childId)}?parent=${encodeURIComponent(sessionId)}&mode=${encodeURIComponent(safeMode)}`
    }

    function openSubagentChat(ctx, sessionId, childId, tabInfo, mode = 'one-shot') {
      const address = subagentChatAddress(sessionId, childId, mode)
      if (!address) return false
      try {
        const actions = typeof tabInfo?.tab?.actions?.openResource === 'function'
          ? tabInfo.tab.actions
          : null
        if (actions) {
          actions.openResource(address, { kind: 'subagentchat', preferNewPane: true })
          return true
        }
        const sidebarRight = readService(ctx, 'sidebarRight')
        if (typeof sidebarRight?.openResource === 'function') {
          sidebarRight.openResource(address, { kind: 'subagentchat', preferNewPane: true })
          return true
        }
      } catch {
        return false
      }
      return false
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
      const runningResearch = Number(mission?.runningResearch ?? 0)
      const runningCritics = Number(mission?.runningCritics ?? 0)
      const stoppingCount = typeof mission?.stoppingUnconfirmed === 'boolean'
        ? (mission.stoppingUnconfirmed ? 1 : 0)
        : Number(mission?.stoppingUnconfirmed ?? 0)
      const needsConfirm = Boolean(mission) && stoppingCount === 0
        && (runningWorkers > 0 || runningValidators > 0 || runningResearch > 0 || runningCritics > 0)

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

      const normalizeKindBucket = raw => {
        if (!raw || typeof raw !== 'object') return null
        const kMax = posInt(raw.max, activeMax)
        const kAttempts = nonNegInt(raw.attempts, 0)
        const kRounds = nonNegInt(raw.rounds, 0)
        const kRemaining = typeof raw.remaining === 'number' && Number.isFinite(raw.remaining)
          ? Math.max(0, Math.trunc(raw.remaining))
          : Math.max(0, kMax - Math.max(kAttempts, kRounds))
        return {
          attempts: kAttempts,
          rounds: kRounds,
          max: kMax,
          remaining: kRemaining,
          exhausted: raw.exhausted === true || kAttempts >= kMax || kRounds >= kMax,
        }
      }
      const isDualMode = mission?.validationMode !== 'single'
      const rawKinds = vb?.activeKinds && typeof vb.activeKinds === 'object' ? vb.activeKinds : null
      const scrutinyBudget = isDualMode ? normalizeKindBucket(rawKinds?.scrutiny) : null
      const userTestingBudget = isDualMode ? normalizeKindBucket(rawKinds?.user_testing) : null
      const dualLabel = scrutinyBudget && userTestingBudget
        ? t('dock.validationDual', {
          sUsed: Math.max(scrutinyBudget.attempts, scrutinyBudget.rounds),
          sMax: scrutinyBudget.max,
          utUsed: Math.max(userTestingBudget.attempts, userTestingBudget.rounds),
          utMax: userTestingBudget.max,
        })
        : null

      const validationLabel = dualLabel
        ? `${dualLabel} · ${scopeLabel}`
        : `${t('dock.validation', { used: displayUsed, max: displayMax })} · ${scopeLabel}`

      const targetLabel = vb?.activeCumulative
        ? t('dock.budgetTargetFinal')
        : (typeof vb?.activeMilestoneId === 'string' && vb.activeMilestoneId
          ? vb.activeMilestoneId
          : t('dock.budgetScopeMilestone'))

      const tooltip = dualLabel
        ? t('dock.validationDualTooltip', {
          target: targetLabel,
          sUsed: Math.max(scrutinyBudget.attempts, scrutinyBudget.rounds),
          sMax: scrutinyBudget.max,
          utUsed: Math.max(userTestingBudget.attempts, userTestingBudget.rounds),
          utMax: userTestingBudget.max,
          used: roundsUsed,
          attempts: attemptsRun,
          failed: failedAttempts,
        })
        : (budgetScope === 'milestone' && hasActiveBucket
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
            : undefined))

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
        dualLabel,
        scrutinyBudget,
        userTestingBudget,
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

    function MissionDock({ ctx, sessionId, useProjection, missionFace, sessions, liveActivity: propLiveActivity, onRunCommand, onOpenBoard, onOpenPlan, onOpenModels, onOpenCockpit, t: propT }) {
      const t = useMissionT(ctx, propT)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      const pollLive = shouldPollLiveActivity(mission)
      const polledLiveActivity = useLiveActivity(sessionId, !propLiveActivity && pollLive)
      const liveActivity = propLiveActivity ?? polledLiveActivity
      const [pending, setPending] = React.useState(false)
      const [actionError, setActionError] = React.useState(null)
      const [expanded, setExpanded] = React.useState(false)
      const [dismissedMissionId, setDismissedMissionId] = React.useState(null)
      const rescue = useRescueConfirm(mission)
      const detailsPanelId = usePanelId('mp-dock-details', sessionId)
      const missionId = mission?.id ?? null

      React.useEffect(() => {
        setActionError(null)
        setExpanded(false)
      }, [missionId, sessionId])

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

      const openBoardPane = fallbackCommand => {
        if (typeof onOpenBoard === 'function') {
          try {
            const maybe = onOpenBoard()
            if (maybe && typeof maybe.then === 'function') {
              void maybe.then(res => {
                if (res && res.ok === false) setActionError(res.message || 'Command failed')
              }).catch(error => {
                setActionError(error?.message || String(error))
              })
            } else if (maybe && maybe.ok === false) {
              setActionError(maybe.message || 'Command failed')
            }
          } catch (error) {
            setActionError(error?.message || String(error))
          }
          return
        }
        if (!openMissionBoard(ctx, sessionId)) {
          void run(fallbackCommand)
        }
      }

      const openBoard = () => {
        rescue.clear()
        requestMissionBoardView(sessionId, 'board')
        openBoardPane('/mission board')
      }

      const openCockpit = () => {
        rescue.clear()
        if (typeof onOpenCockpit === 'function') {
          try {
            const maybe = onOpenCockpit()
            if (maybe && typeof maybe.then === 'function') {
              void maybe.then(res => {
                if (res && res.ok === false) setActionError(res.message || 'Command failed')
              }).catch(error => {
                setActionError(error?.message || String(error))
              })
            } else if (maybe && maybe.ok === false) {
              setActionError(maybe.message || 'Command failed')
            }
          } catch (error) {
            setActionError(error?.message || String(error))
          }
          return
        }
        if (openMissionCockpit(ctx, t('cockpit.viewTab'))) return
        requestMissionBoardView(sessionId, 'cockpit')
        openBoardPane('/mission board')
      }

      const openPlan = () => {
        rescue.clear()
        if (typeof onOpenPlan === 'function') {
          try {
            const maybe = onOpenPlan()
            if (maybe && typeof maybe.then === 'function') {
              void maybe.then(res => {
                if (res && res.ok === false) setActionError(res.message || 'Command failed')
              }).catch(error => {
                setActionError(error?.message || String(error))
              })
            } else if (maybe && maybe.ok === false) {
              setActionError(maybe.message || 'Command failed')
            }
          } catch (error) {
            setActionError(error?.message || String(error))
          }
          return
        }
        requestMissionBoardView(sessionId, 'plan')
        openBoardPane('/mission board')
      }

      const openModels = () => {
        rescue.clear()
        if (typeof onOpenModels === 'function') {
          try {
            const maybe = onOpenModels()
            if (maybe && typeof maybe.then === 'function') {
              void maybe.then(res => {
                if (res && res.ok === false) setActionError(res.message || 'Command failed')
              }).catch(error => {
                setActionError(error?.message || String(error))
              })
            } else if (maybe && maybe.ok === false) {
              setActionError(maybe.message || 'Command failed')
            }
          } catch (error) {
            setActionError(error?.message || String(error))
          }
          return
        }
        requestMissionBoardView(sessionId, 'models')
        openBoardPane('/mission models')
      }

      const titleText = mission.title || mission.objective || mission.id
      const hasApprovedPlan = Boolean(mission.approved || Number(mission.planVersion ?? 0) > 0)
      const blockedText = blockedReasonText(mission)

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
              hasApprovedPlan
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.dockBtn,
                  disabled: pending,
                  'data-mission-dock-plan': '',
                  onClick: openPlan,
                }, t('dock.plan'))
                : null,
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.dockBtn,
                disabled: pending,
                'data-mission-dock-models': '',
                'aria-label': t('dock.modelsAria'),
                title: t('dock.modelsAria'),
                onClick: openModels,
              }, `⚙ ${t('dock.models')}`),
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
      const runningResearch = Number(mission.runningResearch ?? 0)
      const runningCritics = Number(mission.runningCritics ?? 0)
      const val = validationMeta(mission, t)
      const progress = computeTaskProgressSegments(tasks)
      const keptCount = Number(mission.keptWorktreesCount ?? 0)
      const stalledCount = missionStalledCount(liveActivity)
      const blockedTasksCount = missionBlockedTasksCount(mission)
      const awaitingClarification = isAwaitingClarification(mission, liveActivity)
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
        || blockedText
        || mission.pendingReapproval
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
            awaitingClarification
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn, ...S.dockPill },
                role: 'status',
                'data-mission-dock-clarification': '',
              }, t('dock.awaitingClarification'))
              : null,
            (mission.planningState === 'stalled' || mission.planningState === 'resumable')
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn, ...S.dockPill },
                role: 'alert',
                'data-mission-dock-planning-state': String(mission.planningState),
                'data-mission-planning-blocked-reason': mission.planningBlockedReason || '',
              }, t(`dock.planningState.${mission.planningState}`))
              : null,
            (mission.inFlightAdvisor || mission.inFlightCritic)
              ? h('span', {
                style: { ...S.pill, ...S.dockPill },
                role: 'status',
                'data-mission-dock-advisor-running': '',
                'data-mission-dock-critic-running': '',
              }, t('planning.advisorRunning'))
              : null,
            h('span', { style: S.dockTitle, title: mission.objective || mission.title || '' }, titleText),
            mission.lastValidation?.verdict
              ? h('span', { style: { ...verdictPillStyle(mission.lastValidation.verdict), ...S.dockPill } },
                mission.lastValidation.verdict)
              : null,
            stalledCount > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillError, ...S.dockPill },
                role: 'alert',
                'data-mission-dock-stalled': String(stalledCount),
              }, t('dock.stalledCount', { count: stalledCount }))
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
            hasApprovedPlan
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.dockBtn,
                disabled: pending,
                'data-mission-dock-plan': '',
                onClick: openPlan,
              }, t('dock.plan'))
              : null,
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.dockBtn,
              disabled: pending,
              'data-mission-dock-models': '',
              'aria-label': t('dock.modelsAria'),
              title: t('dock.modelsAria'),
              onClick: openModels,
            }, `⚙ ${t('dock.models')}`),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.dockBtn,
              disabled: pending,
              'data-mission-dock-cockpit': '',
              'aria-label': t('board.openCockpitAria'),
              title: t('board.openCockpitAria'),
              onClick: openCockpit,
            }, t('board.openCockpit')),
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
          blockedTasksCount > 0
            ? h('span', {
              style: { ...S.pill, ...S.pillWarn, ...S.dockPill },
              'data-mission-dock-blocked-tasks': String(blockedTasksCount),
            }, t('dock.blockedTasks', { count: blockedTasksCount }))
            : null,
          h('span', { style: { ...S.pill, ...S.dockPill } }, t('dock.workers', { running: runningWorkers, max: maxWorkers })),
          runningValidators > 0
            ? h('span', { style: { ...S.pill, ...S.pillActive, ...S.dockPill } }, t('dock.validators', { running: runningValidators }))
            : null,
          runningResearch > 0
            ? h('span', { style: { ...S.pill, ...S.pillActive, ...S.dockPill }, 'data-mission-dock-research': String(runningResearch) }, t('dock.research', { running: runningResearch }))
            : null,
          runningCritics > 0
            ? h('span', { style: { ...S.pill, ...S.pillActive, ...S.dockPill }, 'data-mission-dock-critics': String(runningCritics) }, t('dock.critics', { running: runningCritics }))
            : null,
          h('span', {
            style: { ...S.pill, ...S.dockPill },
            'data-mission-dock-budget-mode': val.dualLabel ? 'dual' : 'legacy',
            title: val.tooltip,
          }, val.validationLabel),
          val.hasAttemptMismatch
            ? h('span', {
              style: { ...S.pill, ...val.attemptsTone, ...S.dockPill },
              'data-mission-validation-attempts': '',
              title: val.tooltip,
            }, val.attemptsLabel)
            : null,
          mission.pendingReapproval
            ? h('span', { style: { ...S.pill, ...S.pillWarn, ...S.dockPill }, 'data-mission-dock-reapproval': '' }, t('dock.pendingReapproval'))
            : null,
          keptCount > 0
            ? h('span', { style: { ...S.pill, ...S.pillWarn, ...S.dockPill } }, t('board.keptWorktrees', { count: keptCount }))
            : null),
        total > 0
          ? h('div', {
            className: 'mp-progress-track mp-progress-track-thin',
            style: { flexShrink: 0 },
            'data-mission-dock-progress': '',
            role: 'progressbar',
            'aria-valuenow': progress.pct,
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-label': t('board.progressAria', { pct: progress.pct }),
            title: t('board.progressSummary', { done: progress.done, total: progress.total, pct: progress.pct }),
          },
            progress.donePct > 0
              ? h('div', { 'data-mission-progress-seg': 'done', style: { ...S.progressSegDone, width: `${progress.donePct}%` } })
              : null,
            progress.runningPct > 0
              ? h('div', { 'data-mission-progress-seg': 'running', style: { ...S.progressSegRunning, width: `${progress.runningPct}%` } })
              : null,
            progress.problemsPct > 0
              ? h('div', { 'data-mission-progress-seg': 'problems', style: { ...S.progressSegProblem, width: `${progress.problemsPct}%` } })
              : null)
          : null,
        blockedText
          ? h('p', { style: { ...S.warnNotice, padding: '4px 8px', fontSize: '11px', flexShrink: 0 }, role: 'alert', 'data-mission-dock-blocked': '' }, t('dock.blocked', { reason: blockedText }))
          : null,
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
                ...previewTasks.map(task => h('li', { key: task.id, style: S.dockTaskItem },
                  h('span', { style: S.dockTaskSubject, title: `${task.id} — ${task.subject || ''}` },
                    `${task.id} — ${task.subject || ''}`),
                  h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 } },
                    h(ElapsedTime, { task, active: isMissionRunning(mission), style: { ...S.pill, ...S.dockPill } }),
                    h('span', { style: { ...taskStatusStyle(task.status), ...S.dockPill } }, taskStatusLabel(task.status, t))))))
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
      if (parsed.kind === 'plan_version' && parsed.name) {
        return t('artifact.tabTitlePlanVersion', { name: parsed.name })
      }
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
      const baseResource = typeof useResource === 'function' ? useResource(address || '') : null
      const foreign = Boolean(parsed && sessionId && parsed.sessionId !== sessionId)
      const [override, setOverride] = React.useState(null)
      const [refreshing, setRefreshing] = React.useState(false)
      const [rawMode, setRawMode] = React.useState(false)
      const [copyStatus, setCopyStatus] = React.useState(null)
      const mountedRef = React.useRef(true)
      const abortRef = React.useRef(null)
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          try { abortRef.current?.abort?.() } catch { /* ignore */ }
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        }
      }, [])

      React.useEffect(() => {
        setOverride(null)
        setRefreshing(false)
        setCopyStatus(null)
        try { abortRef.current?.abort?.() } catch { /* ignore */ }
        abortRef.current = null
      }, [address])

      const canFetchRefresh = Boolean(parsed && !foreign && typeof fetch === 'function')
      const canHostReload = typeof info?.tab?.actions?.reload === 'function'
      const canRefresh = Boolean(parsed && !foreign && (canFetchRefresh || canHostReload))

      const doRefresh = React.useCallback(async () => {
        if (!parsed || foreign) return
        if (typeof info?.tab?.actions?.reload === 'function') {
          try { info.tab.actions.reload() } catch { /* ignore */ }
        }
        if (typeof fetch !== 'function') return
        try { abortRef.current?.abort?.() } catch { /* ignore */ }
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller
        setRefreshing(true)
        const res = await fetchMissionArtifact(parsed, { signal: controller?.signal })
        if (!mountedRef.current || controller?.signal?.aborted) return
        setRefreshing(false)
        if (res.ok) {
          setOverride({
            address,
            status: 'live',
            value: { ...res.value, address, kind: parsed.kind, sessionId: parsed.sessionId },
            failure: null,
          })
        } else {
          setOverride({
            address,
            status: 'failed',
            value: null,
            failure: { error: { message: res.error?.message || '' } },
          })
        }
      }, [address, foreign, info, parsed?.sessionId, parsed?.kind, parsed?.name])

      React.useEffect(() => {
        const bind = info?.tab?.actions?.bindCommands
        if (typeof bind !== 'function' || !canRefresh) return undefined
        const release = bind({ refresh: () => { void doRefresh() } })
        return () => { try { release?.() } catch { /* ignore */ } }
      }, [info, canRefresh, doRefresh])

      const resource = override && override.address === address ? override : baseResource
      const isMarkdown = Boolean(parsed && parsed.kind !== 'tasks' && !(parsed.kind === 'report' && typeof parsed.name === 'string' && parsed.name.endsWith('.log')))
      const formattedText = resource?.value?.text ? formatArtifactText(parsed?.kind, resource.value.text) : ''
      const updatedTime = formatArtifactTimestamp(resource?.value?.updatedAt, activeLocaleOf(ctx))

      const handleCopy = async () => {
        if (!formattedText) return
        const ok = await copyToClipboard(formattedText)
        if (!mountedRef.current) return
        setCopyStatus(ok ? 'ok' : 'fail')
        if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        if (setTimer) {
          copyTimerRef.current = setTimer(() => {
            copyTimerRef.current = null
            if (mountedRef.current) setCopyStatus(null)
          }, 2000)
        }
      }

      return h('div', { style: S.boardShell, 'data-mission-artifact': foreign ? 'foreign' : (parsed?.kind ?? 'invalid') },
        h('div', { style: S.boardHeader },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
            h('p', { style: { ...S.title, minWidth: 0, overflowWrap: 'anywhere' } }, formatArtifactTabTitleText(parsed, t)),
            h('div', { style: S.row },
              isMarkdown && formattedText
                ? h('div', { style: S.segmented, role: 'group', 'aria-label': t('artifact.viewRendered') },
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    'aria-pressed': !rawMode,
                    style: !rawMode ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                    onClick: () => setRawMode(false),
                  }, t('artifact.viewRendered')),
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    'aria-pressed': rawMode,
                    style: rawMode ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                    onClick: () => setRawMode(true),
                  }, t('artifact.viewRaw')))
                : null,
              formattedText
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  'data-mission-artifact-copy': '',
                  onClick: () => { void handleCopy() },
                }, copyStatus === 'ok' ? t('artifact.copied') : copyStatus === 'fail' ? t('artifact.copyFailed') : t('artifact.copy'))
                : null,
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: !canRefresh || refreshing || resource?.status === 'loading',
                title: canRefresh ? t('artifact.refresh') : t('artifact.refreshUnavailable'),
                onClick: () => { void doRefresh() },
              }, refreshing ? t('artifact.refreshing') : t('artifact.refresh')))),
          parsed
            ? h('div', { style: S.row },
              h('span', { style: S.note }, `${parsed.kind}${parsed.name ? ` · ${parsed.name}` : ''}`),
              updatedTime
                ? h('span', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('artifact.updatedAt', { time: updatedTime }))
                : null)
            : h('p', { style: S.error, role: 'alert' }, t('artifact.errorInvalid'))),
        h('div', { style: S.boardScroll, 'data-mission-artifact-scroll': '' },
          h('div', { style: S.boardInner },
            foreign
              ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
              : !resource ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
                : resource.status === 'loading'
                  ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('artifact.loading'))
                  : resource.status === 'none'
                    ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
                    : resource.status === 'failed'
                      ? h('p', { style: S.error, role: 'alert' }, t('artifact.failed', { message: resource.failure?.error?.message || '' }))
                      : !formattedText
                        ? h('p', { style: S.note }, t('artifact.empty'))
                        : isMarkdown
                          ? renderMarkdownBlock({ text: formattedText, raw: rawMode, t })
                          : h('pre', {
                            role: 'region',
                            'aria-live': 'polite',
                            style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', fontFamily: 'monospace' },
                          }, formattedText))))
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

    function formatRouteLabel(route) {
      if (!route) return null
      if (typeof route === 'string') return route.trim() || null
      if (typeof route === 'object') {
        const provider = String(route.provider ?? '').trim()
        const model = String(route.model ?? '').trim()
        if (!provider && !model) return null
        const base = provider && model ? `${provider}/${model}` : (model || provider)
        const effort = route.reasoningEffort ? `@${route.reasoningEffort}` : ''
        const priority = Number.isInteger(route.priority) ? ` (#${route.priority})` : ''
        return `${base}${effort}${priority}`
      }
      return null
    }

    function formatDateTime(value, localeId) {
      if (value === null || value === undefined || value === '') return null
      try {
        const d = new Date(value)
        if (Number.isNaN(d.getTime())) return String(value)
        return d.toLocaleString(normalizeLocaleId(localeId) === 'vi' ? 'vi-VN' : 'en-US')
      } catch {
        return String(value)
      }
    }

    // Shared ref-counted live-activity polling channels per sessionId so MissionDock and
    // MissionBoardTab never duplicate HTTP polls or intervals when both are mounted.
    const liveActivityChannels = new Map()

    function useLiveActivity(sessionId, active) {
      const [activity, setActivity] = React.useState(null)

      React.useEffect(() => {
        if (!active || !sessionId || typeof fetch !== 'function') {
          setActivity(null)
          return undefined
        }
        let channel = liveActivityChannels.get(sessionId)
        if (!channel) {
          channel = {
            sessionId,
            listeners: new Set(),
            data: null,
            timer: null,
            controller: null,
            disposed: false,
          }
          liveActivityChannels.set(sessionId, channel)
          const poll = async () => {
            if (channel.disposed) return
            try { channel.controller?.abort?.() } catch { /* ignore */ }
            const controller = typeof AbortController === 'function' ? new AbortController() : null
            channel.controller = controller
            try {
              const response = await fetch(resolveMissionApiUrl(LIVE_ACTIVITY_ROUTE), {
                method: 'POST',
                credentials: 'same-origin',
                ...(controller ? { signal: controller.signal } : {}),
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionId }),
              })
              if (channel.disposed || controller?.signal?.aborted) return
              if (!response.ok) return
              const result = await response.json()
              if (channel.disposed || controller?.signal?.aborted) return
              if (result && result.ok) {
                channel.data = result
                for (const notify of [...channel.listeners]) notify(result)
              }
            } catch {
              // Graceful degradation on 404/network/abort.
            }
          }
          void poll()
          channel.timer = setTickInterval ? setTickInterval(() => { void poll() }, 2000) : null
        }

        const listener = next => { setActivity(next) }
        channel.listeners.add(listener)
        if (channel.data) setActivity(channel.data)

        return () => {
          channel.listeners.delete(listener)
          if (channel.listeners.size === 0) {
            channel.disposed = true
            if (channel.timer !== null && clearTickInterval) clearTickInterval(channel.timer)
            channel.timer = null
            try { channel.controller?.abort?.() } catch { /* ignore */ }
            channel.controller = null
            if (liveActivityChannels.get(sessionId) === channel) {
              liveActivityChannels.delete(sessionId)
            }
          }
        }
      }, [sessionId, active])

      return activity
    }

    function useChildSessionUsage(sessions, childIds, refreshTick = 0) {
      const listStore = sessions?.list
        && typeof sessions.list.subscribe === 'function'
        && typeof sessions.list.getSnapshot === 'function'
        ? sessions.list
        : NOOP_STORE
      const snapshot = React.useSyncExternalStore(
        React.useCallback(cb => listStore.subscribe(cb), [listStore]),
        React.useCallback(() => listStore.getSnapshot(), [listStore]),
        React.useCallback(() => listStore.getSnapshot(), [listStore]),
      )
      const lastRefreshRef = React.useRef(new Map())
      const idsKey = Array.isArray(childIds) ? childIds.filter(Boolean).sort().join(',') : ''

      React.useEffect(() => {
        if (!idsKey || typeof sessions?.refreshProjections !== 'function') return
        const nowMs = Date.now()
        for (const id of idsKey.split(',')) {
          if (!id) continue
          const prev = lastRefreshRef.current.get(id) ?? 0
          if (nowMs - prev < 4000) continue
          lastRefreshRef.current.set(id, nowMs)
          try {
            const maybe = sessions.refreshProjections(id)
            if (maybe && typeof maybe.catch === 'function') maybe.catch(() => {})
          } catch { /* ignore */ }
        }
      }, [sessions, idsKey, refreshTick])

      return React.useCallback(childId => {
        if (!childId || !snapshot) return null
        const full = snapshot.projectionsBySession?.[childId]?.values?.tokenUsage
        const summary = snapshot.byId?.[childId]?.projectionValues?.tokenUsage
        return sumTokenUsage(full) ?? sumTokenUsage(summary)
      }, [snapshot])
    }

    function mergeActiveJobs(mission, liveActivity) {
      const base = Array.isArray(mission?.activeJobs) ? mission.activeJobs : []
      const live = Array.isArray(liveActivity?.activeJobs) ? liveActivity.activeJobs : []
      const merged = []
      const byKey = new Map()
      const keyOf = job => job?.runId || job?.childId || job?.name || null

      for (const job of base) {
        if (!job || typeof job !== 'object') continue
        const entry = { ...job }
        const k = keyOf(entry)
        if (k) byKey.set(k, entry)
        if (entry.childId) byKey.set(`c:${entry.childId}`, entry)
        if (entry.name) byKey.set(`n:${entry.name}`, entry)
        merged.push(entry)
      }

      for (const item of live) {
        if (!item || typeof item !== 'object') continue
        const existing = (item.runId && byKey.get(item.runId))
          || (item.childId && byKey.get(`c:${item.childId}`))
          || (item.name && byKey.get(`n:${item.name}`))
          || null
        if (existing) {
          Object.assign(existing, {
            ...item,
            route: item.route ?? existing.route,
            branch: item.branch ?? existing.branch,
            mode: item.mode ?? existing.mode,
            personaSlug: item.personaSlug ?? existing.personaSlug,
            personaName: item.personaName ?? existing.personaName,
            personaEmoji: item.personaEmoji ?? existing.personaEmoji,
            survivedHmr: existing.survivedHmr ?? item.survivedHmr,
            reusedWorktree: item.reusedWorktree ?? existing.reusedWorktree,
          })
        } else {
          merged.push({ ...item })
        }
      }
      return merged
    }

    function agentRoleLabel(job, t) {
      if (job?.role === 'validator') {
        if (job.validatorKind === 'scrutiny') return t('agents.role.scrutiny')
        if (job.validatorKind === 'user_testing' || job.validatorKind === 'userTesting') return t('agents.role.userTesting')
        return t('agents.role.validator')
      }
      if (job?.role === 'planning_advisor' || job?.role === 'plan_advisor' || job?.role === 'advise') {
        return t('agents.role.planningAdvisor')
      }
      if (job?.role === 'planning_critic') {
        return job.kind === 'advisor' ? t('agents.role.planningAdvisor') : t('agents.role.planningCritic')
      }
      if (job?.role === 'research') {
        if (job.researchRole === 'codebase_scout') return t('agents.role.codebaseScout')
        if (job.researchRole === 'capability_curator') return t('agents.role.capabilityCurator')
        if (job.researchRole === 'web_researcher') return t('agents.role.webResearcher')
        return t('agents.role.research')
      }
      return t('agents.role.worker')
    }

    function agentStateStyle(state) {
      if (state === 'running') return { ...S.pill, ...S.pillActive }
      if (state === 'retrying' || state === 'blocked' || state === 'stopping-unconfirmed' || state === 'stopping') return { ...S.pill, ...S.pillWarn }
      if (state === 'completed') return { ...S.pill, ...S.pillSuccess }
      if (state === 'failed' || state === 'timeout' || state === 'stalled' || state === 'error') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function agentStateDotColor(state) {
      if (state === 'running') return 'var(--dsw-alias-state-business-primary)'
      if (state === 'retrying' || state === 'blocked' || state === 'stopping-unconfirmed' || state === 'stopping') return 'var(--dsw-alias-state-warn-primary)'
      if (state === 'completed') return 'var(--dsw-alias-state-done-primary)'
      if (state === 'failed' || state === 'timeout' || state === 'stalled' || state === 'error') return 'var(--dsw-alias-state-error-primary)'
      return 'var(--dsw-alias-state-idle-primary)'
    }

    function agentStateText(state, t) {
      if (state === 'running') return t('agents.state.running')
      if (state === 'retrying') return t('agents.state.retrying')
      if (state === 'blocked') return t('task.status.blocked')
      if (state === 'stopping-unconfirmed' || state === 'stopping') return t('agents.state.stopping')
      if (state === 'completed') return t('agents.state.completed')
      if (state === 'failed' || state === 'error') return t('agents.state.failed')
      if (state === 'timeout') return t('agents.state.timeout')
      if (state === 'stalled') return t('agents.stall.stalled')
      if (state === 'stopped') return t('agents.state.stopped')
      return String(state || 'running')
    }

    function buildClientPlanMarkdownFallback(mission) {
      const lines = [
        `# ${mission.title || mission.objective || 'Mission Plan'}`,
        '',
        mission.planVersion ? `- **Plan version:** v${mission.planVersion}` : null,
        mission.planHash ? `- **Plan hash:** \`${mission.planHash}\`` : null,
        mission.approvedAt ? `- **Approved at:** ${mission.approvedAt}` : null,
        '',
        '## Objective',
        '',
        String(mission.objective || ''),
      ].filter(line => line !== null)
      if (mission.summary) {
        lines.push('', '## Survey & strategy', '', String(mission.summary))
      }
      const caps = mission.capabilities && typeof mission.capabilities === 'object' ? mission.capabilities : null
      const repoMirror = mission.repoMirror && typeof mission.repoMirror === 'object' ? mission.repoMirror : null
      if (caps || repoMirror?.dir || repoMirror?.error) {
        lines.push('', '## Capabilities & Isolation', '')
        if (caps?.mode) lines.push(`- Mode: \`${caps.mode}\``)
        if (Array.isArray(caps?.toolGroups) && caps.toolGroups.length > 0) {
          lines.push(`- Tool groups: ${caps.toolGroups.map(g => `\`${g}\``).join(', ')}`)
        }
        if (Array.isArray(caps?.extraTools) && caps.extraTools.length > 0) {
          lines.push(`- Extra tools: ${caps.extraTools.map(tool => `\`${tool}\``).join(', ')}`)
        }
        if (Array.isArray(caps?.skills) && caps.skills.length > 0) {
          lines.push(`- Skills: ${caps.skills.map(s => `\`${s}\``).join(', ')}`)
        }
        if (Array.isArray(caps?.hiddenGroups) && caps.hiddenGroups.length > 0) {
          lines.push(`- Hidden groups: ${caps.hiddenGroups.map(g => `\`${g.id}\`${typeof g.toolCount === 'number' ? ` (${g.toolCount})` : ''}`).join(', ')}`)
        }
        const activeTok = typeof caps?.estimatedActiveTokens === 'number' && Number.isFinite(caps.estimatedActiveTokens) && caps.estimatedActiveTokens > 0
          ? formatCompactTokens(caps.estimatedActiveTokens)
          : null
        const savedTok = typeof caps?.estimatedSavedTokens === 'number' && Number.isFinite(caps.estimatedSavedTokens) && caps.estimatedSavedTokens > 0
          ? formatCompactTokens(caps.estimatedSavedTokens)
          : null
        if (activeTok || savedTok) {
          const tokParts = [activeTok ? `active ~${activeTok}` : null, savedTok ? `saved ~${savedTok}` : null].filter(Boolean)
          lines.push(`- Estimated tokens: ${tokParts.join(', ')}`)
        }
        if (caps?.reason) lines.push(`- Rationale: ${caps.reason}`)
        if (repoMirror?.error) {
          lines.push(`- Repo mirror (${repoMirror.mode || 'on-approve'}): error — ${repoMirror.error}`)
        } else if (repoMirror?.dir) {
          lines.push(`- Repo mirror (${repoMirror.mode || 'on-approve'}): \`${formatRepoMirrorDir(repoMirror.dir)}\``)
        }
      }
      const designOptions = Array.isArray(mission.designOptions) ? mission.designOptions.filter(o => o && typeof o === 'object') : []
      if (designOptions.length > 0) {
        lines.push('', '## Design Options & Trade-offs', '')
        for (const opt of designOptions) {
          lines.push(`### ${opt.title || 'Option'}${opt.chosen ? ' (chosen)' : ''}`, '')
          if (opt.summary) lines.push(String(opt.summary), '')
          if (Array.isArray(opt.pros) && opt.pros.length > 0) {
            for (const pro of opt.pros) lines.push(`- Pro: ${pro}`)
          }
          if (Array.isArray(opt.cons) && opt.cons.length > 0) {
            for (const con of opt.cons) lines.push(`- Con: ${con}`)
          }
          lines.push('')
        }
      }
      const risks = Array.isArray(mission.risks) ? mission.risks.filter(r => r && typeof r === 'object') : []
      if (risks.length > 0) {
        lines.push('', '## Risks & Mitigations', '')
        for (const item of risks) {
          lines.push(`- **${item.risk || ''}**${item.mitigation ? ` — ${item.mitigation}` : ''}`)
        }
      }
      const milestones = Array.isArray(mission.milestones) ? mission.milestones : []
      if (milestones.length > 0) {
        lines.push('', '## Milestones', '')
        for (const ms of milestones) {
          lines.push(`- **${ms.id} — ${ms.title || ''}** (${ms.status || 'pending'}, ${ms.completed ?? 0}/${ms.total ?? 0})${ms.description ? `: ${ms.description}` : ''}`)
        }
      }
      const tasks = Array.isArray(mission.tasks) ? mission.tasks : []
      if (tasks.length > 0) {
        lines.push('', '## Tasks', '')
        for (const task of tasks) {
          lines.push(`### ${task.id} — ${task.subject || ''}`, '')
          lines.push(`- Mode: \`${task.mode || 'readonly'}\` · Milestone: \`${task.milestoneId || 'M1'}\` · Status: \`${task.status || 'pending'}\``)
          const persona = formatPersonaBadge(task)
          if (persona) {
            lines.push(`- Persona: ${persona.text}${persona.slug && persona.slug !== persona.label ? ` (\`${persona.slug}\`)` : ''}`)
          }
          if (Array.isArray(task.skills) && task.skills.length > 0) {
            lines.push(`- Skills: ${task.skills.map(s => `\`${s}\``).join(', ')}`)
          }
          if (Array.isArray(task.toolGroups) && task.toolGroups.length > 0) {
            lines.push(`- Tool groups: ${task.toolGroups.map(g => `\`${g}\``).join(', ')}`)
          }
          if (Array.isArray(task.blockedBy) && task.blockedBy.length > 0) {
            lines.push(`- Depends on: ${task.blockedBy.map(id => `\`${id}\``).join(', ')}`)
          }
          if (Array.isArray(task.writeScopes) && task.writeScopes.length > 0) {
            lines.push(`- Write scopes: ${task.writeScopes.map(p => `\`${p}\``).join(', ')}`)
          }
          if (task.description) lines.push('', String(task.description))
          lines.push('')
        }
      }
      const assertions = Array.isArray(mission.validationContract) ? mission.validationContract : []
      if (assertions.length > 0) {
        lines.push('## Validation Contract', '')
        for (const a of assertions) {
          const synthTag = a.synthesized === true ? ', synthesized' : ''
          lines.push(`- **${a.id}** (\`${a.milestoneId || 'M1'}\`, ${a.verifier || 'both'}, ${a.status || 'pending'}${synthTag}): ${a.description || ''}`)
        }
      }
      return `${lines.join('\n').trim()}\n`
    }

    function formatAdvisoryItemText(item, t) {
      if (typeof item === 'string') return item
      if (!item || typeof item !== 'object') return ''
      const badgeParts = [item.severity, item.priority, item.category, item.kind, item.impact]
        .filter(v => typeof v === 'string' && v.trim())
        .map(v => v.trim())
      const badgePrefix = badgeParts.length > 0 ? `[${badgeParts.join('/')}] ` : ''
      const primary = item.title
        || item.target
        || item.area
        || item.risk
        || item.name
        || item.tool
        || item.action
        || item.recommendation
        || item.summary
        || item.detail
        || item.description
      const missingText = item.missingItem ?? item.missing_item ?? ''
      const body = (missingText && missingText !== primary ? missingText : '')
        || (item.description && item.description !== primary ? item.description : '')
        || (item.detail && item.detail !== primary ? item.detail : '')
        || (item.summary && item.summary !== primary ? item.summary : '')
        || (item.action && item.action !== primary ? item.action : '')
      const parts = []
      if (primary && body) parts.push(`${badgePrefix}${primary}: ${body}`)
      else if (primary) parts.push(`${badgePrefix}${String(primary)}`)
      else if (body) parts.push(`${badgePrefix}${String(body)}`)
      const addition = item.suggestedAddition ?? item.suggested_addition ?? ''
      if (addition && addition !== primary && addition !== body) {
        parts.push(`${t('advisory.additionLabel')}: ${addition}`)
      }
      const curPlan = item.currentPlan ?? item.current_plan ?? item.current ?? ''
      if (curPlan) parts.push(`${t('advisory.currentPlanLabel')}: ${curPlan}`)
      const altPlan = item.proposedAlternative ?? item.proposed_alternative ?? item.alternative ?? ''
      if (altPlan) parts.push(`${t('advisory.alternativeLabel')}: ${altPlan}`)
      if (item.pros && (!Array.isArray(item.pros) || item.pros.length > 0)) {
        parts.push(`${t('advisory.prosLabel')}: ${Array.isArray(item.pros) ? item.pros.join('; ') : item.pros}`)
      }
      if (item.cons && (!Array.isArray(item.cons) || item.cons.length > 0)) {
        parts.push(`${t('advisory.consLabel')}: ${Array.isArray(item.cons) ? item.cons.join('; ') : item.cons}`)
      }
      if (item.mitigation) parts.push(`${t('advisory.mitigationLabel')}: ${item.mitigation}`)
      if (item.recommendation && item.recommendation !== primary && item.recommendation !== altPlan) {
        parts.push(`${t('advisory.recommendationLabel')}: ${item.recommendation}`)
      }
      if (item.reason && item.reason !== primary) parts.push(String(item.reason))
      if (item.rationale) parts.push(String(item.rationale))
      if (item.purpose) parts.push(String(item.purpose))
      if (item.note) parts.push(String(item.note))
      if (item.url) parts.push(String(item.url))
      return parts.filter(Boolean).join(' · ')
    }

    function AdvisoryBlocksView({ advisory, sessionId, ctx, onOpenArtifact, t }) {
      if (!advisory || typeof advisory !== 'object') return null
      const blocks = [
        { key: 'strengths', attr: 'data-mission-advisory-strengths', heading: t('advisory.strengthsHeading', { count: advisory.strengths.length }), items: advisory.strengths },
        { key: 'criticalFindings', attr: 'data-mission-advisory-critical', heading: t('advisory.criticalFindingsHeading', { count: advisory.criticalFindings.length }), items: advisory.criticalFindings },
        { key: 'gaps', attr: 'data-mission-advisory-gaps', heading: t('advisory.gapsHeading', { count: advisory.gaps.length }), items: advisory.gaps },
        { key: 'risks', attr: 'data-mission-advisory-risks', heading: t('advisory.risksHeading', { count: advisory.risks.length }), items: advisory.risks },
        { key: 'challengeQuestions', attr: 'data-mission-advisory-questions', heading: t('advisory.challengeQuestionsHeading', { count: advisory.challengeQuestions.length }), items: advisory.challengeQuestions },
        { key: 'openQuestions', attr: 'data-mission-advisory-open-questions', heading: t('advisory.openQuestionsHeading', { count: advisory.openQuestions.length }), items: advisory.openQuestions },
        { key: 'tradeoffs', attr: 'data-mission-advisory-tradeoffs', heading: t('advisory.tradeoffsHeading', { count: advisory.tradeoffs.length }), items: advisory.tradeoffs },
        { key: 'recommendations', attr: 'data-mission-advisory-recommendations', heading: t('advisory.recommendationsHeading', { count: advisory.recommendations.length }), items: advisory.recommendations },
        { key: 'recommendedResources', attr: 'data-mission-advisory-resources', heading: t('advisory.resourcesHeading', { count: advisory.recommendedResources.length }), items: advisory.recommendedResources },
      ].filter(block => Array.isArray(block.items) && block.items.length > 0)

      const hasMeta = Boolean(advisory.verdict || advisory.stance || advisory.confidence || advisory.lensesApplied.length > 0 || advisory.summary || advisory.reportName)
      if (!hasMeta && blocks.length === 0) return null

      const confidenceKey = advisory.confidence ? `advisory.confidence.${String(advisory.confidence).toLowerCase()}` : null
      const confidenceText = confidenceKey && Object.prototype.hasOwnProperty.call(DICT_EN, confidenceKey)
        ? t(confidenceKey)
        : (advisory.confidence ? String(advisory.confidence) : null)

      const openReport = () => {
        if (!advisory.reportName) return
        if (typeof onOpenArtifact === 'function') {
          onOpenArtifact({ sessionId, kind: 'report', name: advisory.reportName })
        } else if (ctx && sessionId) {
          void openMissionArtifact(ctx, { sessionId, kind: 'report', name: advisory.reportName })
        }
      }

      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' },
        'data-mission-advisory-blocks': '',
      },
      hasMeta
        ? h('div', { style: S.row },
          advisory.stance
            ? h('span', {
              style: advisoryStanceStyle(String(advisory.stance).toUpperCase()),
              'data-mission-advisory-stance': String(advisory.stance),
            }, t('advisory.stance', { stance: String(advisory.stance) }))
            : null,
          confidenceText
            ? h('span', {
              style: S.pill,
              'data-mission-advisory-confidence': String(advisory.confidence),
            }, t('advisory.confidence', { level: confidenceText }))
            : null,
          ...advisory.lensesApplied.map((lens, idx) => h('span', {
            key: `adv-lens-${idx}`,
            style: { ...S.pill, ...S.pillActive },
            'data-mission-advisory-lens': String(lens),
          }, advisoryLensLabel(lens, t))),
          advisory.reportName
            ? h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-advisory-report': advisory.reportName,
              onClick: openReport,
            }, t('advisory.openReport'))
            : null)
        : null,
      advisory.summary
        ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' }, 'data-mission-advisory-summary': '' }, String(advisory.summary))
        : null,
      ...blocks.map(block => h('div', {
        key: block.key,
        style: { display: 'flex', flexDirection: 'column', gap: '2px' },
        [block.attr]: String(block.items.length),
      },
        h('span', { style: { ...S.label, fontWeight: 600 } }, block.heading),
        ...block.items.map((item, idx) => {
          const text = formatAdvisoryItemText(item, t)
          return text
            ? h('span', { key: `${block.key}-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, `• ${text}`)
            : null
        }))))
    }

    function PlanningDiagnosticsPanel({
      ctx,
      sessionId,
      mission,
      copyFeedback: propCopyFeedback = null,
      flashCopy: propFlashCopy = null,
      onOpenArtifact = null,
      onRunCommand = null,
      showAdvisoryDetails = true,
      t: propT,
    }) {
      const t = useMissionT(ctx, propT)
      const [localCopyFeedback, setLocalCopyFeedback] = React.useState(null)
      const [adviseLens, setAdviseLens] = React.useState('auto')
      const [adviseBusy, setAdviseBusy] = React.useState(false)
      const mountedRef = React.useRef(true)
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        }
      }, [])

      const triggerCopyNotice = (kind, ok) => {
        if (!mountedRef.current || !ok) return
        setLocalCopyFeedback(kind)
        if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        if (setTimer) {
          copyTimerRef.current = setTimer(() => {
            copyTimerRef.current = null
            if (mountedRef.current) setLocalCopyFeedback(null)
          }, 2000)
        }
      }

      const activeCopyFeedback = propFlashCopy ? propCopyFeedback : localCopyFeedback
      const notifyCopy = (kind, ok) => {
        if (propFlashCopy) propFlashCopy(kind, ok)
        else triggerCopyNotice(kind, ok)
      }

      const pState = typeof mission?.planningState === 'string' && mission.planningState ? mission.planningState : null
      const blockedReason = typeof mission?.planningBlockedReason === 'string' && mission.planningBlockedReason
        ? mission.planningBlockedReason : null
      const diagnostics = mission?.planningDiagnostics && typeof mission.planningDiagnostics === 'object'
        ? mission.planningDiagnostics : null
      const stats = mission?.planningStats && typeof mission.planningStats === 'object' ? mission.planningStats : null
      const budgetMs = Number.isInteger(stats?.planningBudgetMs) && stats.planningBudgetMs > 0 ? stats.planningBudgetMs : null
      const elapsedMs = Number.isInteger(diagnostics?.elapsedMs) && diagnostics.elapsedMs >= 0
        ? diagnostics.elapsedMs
        : (Number.isInteger(stats?.researchElapsedMs) ? stats.researchElapsedMs : null)
      const running = Boolean(
        mission?.inFlightAdvisor
        || mission?.inFlightCritic
        || mission?.pendingReview?.inFlightAdvisor
        || mission?.pendingReview?.inFlightCritic,
      )
      const advisoryView = resolveAdvisoryView(mission)
      const qualityWarnings = Array.isArray(diagnostics?.qualityWarnings)
        ? diagnostics.qualityWarnings.filter(Boolean)
        : (Array.isArray(stats?.qualityWarnings) ? stats.qualityWarnings.filter(Boolean) : [])
      const canTriggerAdvise = Boolean(mission?.pendingReview && !running)
      const showBanner = Boolean(pState === 'stalled' || pState === 'resumable' || blockedReason)
      const hasBudgetChip = budgetMs !== null && elapsedMs !== null
      const hasAdvisoryChip = Boolean(advisoryView?.verdict)
      const hasBottomRow = running || hasBudgetChip || hasAdvisoryChip || canTriggerAdvise
      const hasStandaloneGate = !showBanner && Boolean(diagnostics?.gate)
      const hasQualityWarnings = qualityWarnings.length > 0
      const hasAdvisoryBlocks = showAdvisoryDetails && Boolean(advisoryView)
      if (!showBanner && !hasBottomRow && !hasStandaloneGate && !hasQualityWarnings && !hasAdvisoryBlocks) return null

      const reasonKey = blockedReason ? `planning.blockedReason.${blockedReason}` : null
      const reasonText = reasonKey && Object.prototype.hasOwnProperty.call(DICT_EN, reasonKey)
        ? t(reasonKey)
        : (blockedReason ? t('planning.blockedReason.unknown', { reason: blockedReason }) : null)
      const dispatchCommand = cmd => {
        if (typeof onRunCommand === 'function') return Promise.resolve(onRunCommand(cmd))
        return executeMissionCommand(ctx, sessionId, cmd)
      }
      const handleResumeCopy = () => {
        const prompt = `${t('planning.resumePrompt', { title: mission?.title || mission?.objective || '' })} ${t('planning.resumeHint')}`.trim()
        void copyToClipboard(prompt).then(ok => { if (ok) notifyCopy('resume', true) })
      }
      const handleCancelAdvisor = () => {
        const cancelCmd = mission?.inFlightAdvisor === undefined && mission?.inFlightCritic
          ? '/mission critic cancel'
          : '/mission advise cancel'
        void dispatchCommand(cancelCmd)
          .then(res => { if (!res || res.ok !== false) notifyCopy('advisor-cancel', true) })
          .catch(() => {})
      }
      const handleTriggerAdvise = () => {
        if (adviseBusy) return
        setAdviseBusy(true)
        const cmd = adviseLens === 'auto' ? '/mission advise' : `/mission advise ${adviseLens}`
        void dispatchCommand(cmd)
          .then(res => { if (!res || res.ok !== false) notifyCopy('advise-run', true) })
          .catch(() => {})
          .finally(() => { if (mountedRef.current) setAdviseBusy(false) })
      }

      return h('section', {
        style: S.section,
        'data-mission-planning-diagnostics': '',
        'data-mission-planning-state-banner': pState || '',
      },
      showBanner
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' }, role: 'alert' },
          h('span', { style: { ...S.pill, ...S.pillWarn }, 'data-mission-planning-blocked': blockedReason || pState || '' },
            t('planning.blockedTitle')),
          reasonText ? h('p', { style: S.note, 'data-mission-planning-blocked-reason': blockedReason || '' }, reasonText) : null,
          diagnostics?.gate
            ? h('p', { style: S.note, 'data-mission-planning-gate': String(diagnostics.gate) },
              t('planning.diagnosticsGate', { gate: String(diagnostics.gate) })
              + (diagnostics.detail ? ` — ${diagnostics.detail}` : ''))
            : null,
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-planning-resume': '',
              onClick: handleResumeCopy,
            }, activeCopyFeedback === 'resume' ? t('planning.resumeCopied') : t('planning.resumeAction'))))
        : null,
      hasStandaloneGate
        ? h('p', { style: S.note, 'data-mission-planning-gate': String(diagnostics.gate) },
          t('planning.diagnosticsGate', { gate: String(diagnostics.gate) })
          + (diagnostics.detail ? ` — ${diagnostics.detail}` : ''))
        : null,
      hasQualityWarnings
        ? h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '2px' },
          'data-mission-planning-quality-warnings': String(qualityWarnings.length),
        },
          h('span', { style: { ...S.pill, ...S.pillWarn, alignSelf: 'flex-start' } },
            t('planning.qualityWarningsHeading', { count: qualityWarnings.length })),
          ...qualityWarnings.map((warning, idx) => h('span', {
            key: `qw-${idx}`,
            style: { ...S.note, overflowWrap: 'anywhere' },
          }, `• ${String(warning)}`)))
        : null,
      hasBottomRow
        ? h('div', { style: S.row },
          running
            ? h('span', {
              style: S.pill,
              'data-mission-advisor-running-banner': '',
              'data-mission-critic-running-banner': '',
            }, t('planning.advisorRunning'))
            : null,
          running
            ? h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-advisor-cancel': '',
              'data-mission-critic-cancel': '',
              onClick: handleCancelAdvisor,
            }, activeCopyFeedback === 'advisor-cancel' ? t('planning.cancelAdvisorDone') : t('planning.cancelAdvisor'))
            : null,
          canTriggerAdvise
            ? h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              h('select', {
                className: 'mp-control',
                style: { ...S.select, width: 'auto', fontSize: '11px', padding: '2px 6px' },
                value: adviseLens,
                disabled: adviseBusy,
                'aria-label': t('planning.adviseLensLabel'),
                'data-mission-advise-lens': '',
                onChange: event => setAdviseLens(event.target.value),
              },
                h('option', { value: 'auto' }, `${t('planning.adviseLensLabel')}: ${t('planning.adviseLensAuto')}`),
                ...ADVISORY_OUTPUT_LENS_IDS.map(lens => h('option', { key: lens, value: lens }, advisoryLensLabel(lens, t)))),
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: adviseBusy,
                'data-mission-advise-trigger': '',
                onClick: handleTriggerAdvise,
              }, activeCopyFeedback === 'advise-run' ? t('planning.runAdviseDone') : t('planning.runAdvise')))
            : null,
          hasAdvisoryChip
            ? h('span', {
              style: advisorVerdictStyle(String(advisoryView.verdict)),
              'data-mission-advisory-verdict': String(advisoryView.verdict),
              'data-mission-advisory-critic': String(advisoryView.verdict),
            }, t('planning.advisoryVerdict', { verdict: String(advisoryView.verdict) }))
            : null,
          hasBudgetChip
            ? h('span', { style: S.pill, 'data-mission-planning-budget': '' },
              t('planning.budget', { elapsed: formatWireDuration(elapsedMs), budget: formatWireDuration(budgetMs) }))
            : null)
        : null,
      showAdvisoryDetails && advisoryView
        ? h(AdvisoryBlocksView, { advisory: advisoryView, sessionId, ctx, onOpenArtifact, t })
        : null)
    }

    function FinalizedPlanView({ ctx, sessionId, mission, tabInfo, onOpenArtifact, onInspectTask, t }) {
      const currentVersion = Number.isInteger(mission?.planVersion) && mission.planVersion > 0 ? mission.planVersion : 1
      const rawVersions = Array.isArray(mission?.planVersions) && mission.planVersions.length > 0
        ? [...mission.planVersions].sort((a, b) => Number(b?.version ?? 0) - Number(a?.version ?? 0))
        : (mission?.approved || Number(mission?.planVersion ?? 0) > 0
          ? [{ version: currentVersion, planHash: mission.planHash ?? null, approvedAt: mission.approvedAt ?? null, artifactName: null }]
          : [])

      const [selectedVersion, setSelectedVersion] = React.useState(currentVersion)
      const [viewMode, setViewMode] = React.useState('structured')
      const [markdownState, setMarkdownState] = React.useState({ key: null, status: 'idle', text: '', error: null })
      const [copyFeedback, setCopyFeedback] = React.useState(null)
      const mountedRef = React.useRef(true)
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        }
      }, [])

      React.useEffect(() => {
        setSelectedVersion(currentVersion)
        setViewMode('structured')
        setMarkdownState({ key: null, status: 'idle', text: '', error: null })
      }, [mission?.id, currentVersion])

      const selectedEntry = rawVersions.find(v => Number(v?.version) === Number(selectedVersion)) ?? rawVersions[0] ?? null
      const isHistorical = Boolean(selectedEntry && Number(selectedEntry.version) !== currentVersion && selectedEntry.artifactName)
      const effectiveMode = isHistorical ? 'markdown' : viewMode
      const fetchKey = selectedEntry
        ? `${sessionId || ''}:${selectedEntry.version}:${selectedEntry.artifactName || 'plan'}`
        : null

      React.useEffect(() => {
        if (effectiveMode !== 'markdown' || !sessionId || !fetchKey) return undefined
        if (markdownState.key === fetchKey && (markdownState.status === 'ready' || markdownState.status === 'loading')) {
          return undefined
        }
        let cancelled = false
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        setMarkdownState({ key: fetchKey, status: 'loading', text: '', error: null })
        const loadMarkdown = async () => {
          const signal = controller?.signal
          if (selectedEntry?.artifactName) {
            const versionRes = await fetchMissionArtifact(
              { sessionId, kind: 'plan_version', name: selectedEntry.artifactName },
              { signal },
            )
            if (cancelled || !mountedRef.current) return
            if (versionRes.ok && versionRes.value?.text) {
              setMarkdownState({ key: fetchKey, status: 'ready', text: String(versionRes.value.text), error: null })
              return
            }
            if (isHistorical) {
              setMarkdownState({ key: fetchKey, status: 'error', text: '', error: versionRes.error?.message || 'unavailable' })
              return
            }
          }
          const planRes = await fetchMissionArtifact({ sessionId, kind: 'plan', name: null }, { signal })
          if (cancelled || !mountedRef.current) return
          if (planRes.ok && planRes.value?.text) {
            setMarkdownState({ key: fetchKey, status: 'ready', text: String(planRes.value.text), error: null })
          } else {
            setMarkdownState({ key: fetchKey, status: 'ready', text: buildClientPlanMarkdownFallback(mission), error: null })
          }
        }
        void loadMarkdown()
        return () => {
          cancelled = true
          try { controller?.abort?.() } catch { /* ignore */ }
        }
      }, [effectiveMode, sessionId, fetchKey, isHistorical, selectedEntry?.artifactName])

      const flashCopy = (kind, ok) => {
        if (!mountedRef.current || !ok) return
        setCopyFeedback(kind)
        if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        if (setTimer) {
          copyTimerRef.current = setTimer(() => {
            copyTimerRef.current = null
            if (mountedRef.current) setCopyFeedback(null)
          }, 2000)
        }
      }

      const renderPlanningDiagnostics = (showAdvisoryDetails = true) => h(PlanningDiagnosticsPanel, {
        ctx,
        sessionId,
        mission,
        copyFeedback,
        flashCopy,
        onOpenArtifact,
        showAdvisoryDetails,
        t,
      })

      if (!mission?.approved && !(Number(mission?.planVersion ?? 0) > 0)) {
        return h('div', { style: S.boardInner, 'data-mission-plan-view': 'empty' },
          renderPlanningDiagnostics(true),
          h('p', { style: S.note }, t('planView.noPlanYet')))
      }

      const activeHash = selectedEntry?.planHash ?? mission.planHash ?? null
      const activeApprovedAt = formatDateTime(selectedEntry?.approvedAt ?? mission.approvedAt, activeLocaleOf(ctx))
      const milestones = Array.isArray(mission.milestones) ? mission.milestones : []
      const tasks = Array.isArray(mission.tasks) ? mission.tasks : []
      const assertions = Array.isArray(mission.validationContract) ? mission.validationContract : []
      const routing = mission.approvedRoutingSnapshot && typeof mission.approvedRoutingSnapshot === 'object'
        ? mission.approvedRoutingSnapshot
        : null
      const capabilities = mission.capabilities && typeof mission.capabilities === 'object'
        ? mission.capabilities
        : null
      const repoMirror = mission.repoMirror && typeof mission.repoMirror === 'object'
        ? mission.repoMirror
        : null
      const designOptions = Array.isArray(mission.designOptions)
        ? mission.designOptions.filter(opt => opt && typeof opt === 'object')
        : []
      const risks = Array.isArray(mission.risks)
        ? mission.risks.filter(item => item && typeof item === 'object')
        : []
      const planningStats = mission.planningStats && typeof mission.planningStats === 'object' ? mission.planningStats : null
      const clarifications = mission.clarifications && typeof mission.clarifications === 'object' ? mission.clarifications : null
      const advisoryView = resolveAdvisoryView(mission)
      const clarificationsAsked = Number.isInteger(planningStats?.clarificationsAsked) && planningStats.clarificationsAsked > 0
        ? planningStats.clarificationsAsked
        : 0
      const clarificationStatus = typeof clarifications?.status === 'string' && clarifications.status.trim()
        ? clarifications.status.trim()
        : (typeof planningStats?.lastClarifications?.status === 'string' && planningStats.lastClarifications.status.trim()
          ? planningStats.lastClarifications.status.trim()
          : null)
      const clarificationDecisions = Array.isArray(clarifications?.decisions) && clarifications.decisions.length > 0
        ? clarifications.decisions.filter(Boolean)
        : (Array.isArray(planningStats?.lastClarifications?.decisions) ? planningStats.lastClarifications.decisions.filter(Boolean) : [])
      const clarificationAssumptions = Array.isArray(clarifications?.assumptions) && clarifications.assumptions.length > 0
        ? clarifications.assumptions.filter(Boolean)
        : (Array.isArray(planningStats?.lastClarifications?.assumptions) ? planningStats.lastClarifications.assumptions.filter(Boolean) : [])
      const advisoryRuns = Number.isInteger(planningStats?.advisoryRuns) && planningStats.advisoryRuns > 0
        ? planningStats.advisoryRuns
        : (Number.isInteger(planningStats?.criticRuns) && planningStats.criticRuns > 0 ? planningStats.criticRuns : 0)
      const advisoryLoopsUsed = Number.isInteger(planningStats?.advisoryLoopsUsed) && planningStats.advisoryLoopsUsed > 0
        ? planningStats.advisoryLoopsUsed
        : 0
      const advisoryFindingsCount = advisoryView ? advisoryView.criticalFindings.length : 0
      const advisoryWarningsCount = advisoryView ? advisoryView.warnings.length : 0
      const planningState = typeof mission.planningState === 'string' && mission.planningState ? mission.planningState : null
      const advisorRunning = Boolean(
        mission.inFlightAdvisor
        || mission.inFlightCritic
        || mission.pendingReview?.inFlightAdvisor
        || mission.pendingReview?.inFlightCritic,
      )
      const showPlanningGovernance = Boolean(
        planningState
        || advisoryView
        || advisorRunning
        || mission.deepPlanning
        || clarificationsAsked > 0
        || clarificationStatus
        || planningStats?.interviewDismissed
        || advisoryRuns > 0
        || advisoryLoopsUsed > 0
        || clarificationDecisions.length > 0
        || clarificationAssumptions.length > 0,
      )
      const clarificationStatusLabel = clarificationStatus
        ? (Object.prototype.hasOwnProperty.call(DICT_EN, `planView.interviewStatus.${clarificationStatus}`)
          ? t(`planView.interviewStatus.${clarificationStatus}`)
          : clarificationStatus)
        : null
      const clarificationStatusStyle = clarificationStatus === 'clarified'
        ? { ...S.pill, ...S.pillSuccess }
        : clarificationStatus === 'skipped_by_user'
          ? { ...S.pill, ...S.pillWarn }
          : S.pill
      const capToolGroups = Array.isArray(capabilities?.toolGroups) ? capabilities.toolGroups.filter(Boolean) : []
      const capExtraTools = Array.isArray(capabilities?.extraTools) ? capabilities.extraTools.filter(Boolean) : []
      const capSkills = Array.isArray(capabilities?.skills) ? capabilities.skills.filter(Boolean) : []
      const capHiddenGroups = Array.isArray(capabilities?.hiddenGroups)
        ? capabilities.hiddenGroups.filter(g => g && typeof g === 'object' && g.id)
        : []
      const capActiveTokensText = typeof capabilities?.estimatedActiveTokens === 'number'
        && Number.isFinite(capabilities.estimatedActiveTokens)
        && capabilities.estimatedActiveTokens > 0
        ? formatCompactTokens(capabilities.estimatedActiveTokens)
        : null
      const capSavedTokensText = typeof capabilities?.estimatedSavedTokens === 'number'
        && Number.isFinite(capabilities.estimatedSavedTokens)
        && capabilities.estimatedSavedTokens > 0
        ? formatCompactTokens(capabilities.estimatedSavedTokens)
        : null
      const repoMirrorShortDir = formatRepoMirrorDir(repoMirror?.dir)
      const showCapabilitiesCard = Boolean(capabilities || repoMirrorShortDir || repoMirror?.error)
      const capModePillStyle = capabilities?.mode === 'strict'
        ? { ...S.pill, ...S.pillActive }
        : capabilities?.mode === 'workers-only'
          ? { ...S.pill, ...S.pillWarn }
          : S.pill

      const handleCopyMarkdown = async () => {
        const textToCopy = markdownState.key === fetchKey && markdownState.text
          ? markdownState.text
          : buildClientPlanMarkdownFallback(mission)
        const ok = await copyToClipboard(textToCopy)
        flashCopy('md', ok)
      }

      const handleCopyHash = async () => {
        if (!activeHash) return
        const ok = await copyToClipboard(String(activeHash))
        flashCopy('hash', ok)
      }

      const groupedTasks = (() => {
        if (milestones.length === 0) return [{ milestone: null, tasks }]
        const groups = milestones.map(ms => ({
          milestone: ms,
          tasks: tasks.filter(task => (task?.milestoneId || 'M1') === ms.id),
        }))
        const known = new Set(milestones.map(ms => ms.id))
        const extras = tasks.filter(task => !known.has(task?.milestoneId || 'M1'))
        if (extras.length > 0) groups.push({ milestone: null, tasks: extras })
        return groups.filter(g => g.tasks.length > 0 || g.milestone)
      })()

      return h('div', { style: S.boardInner, 'data-mission-plan-view': effectiveMode },
        h('section', { style: S.section, 'data-mission-plan-lock-header': '' },
          h('div', { style: S.row },
            h('span', {
              style: mission.pendingReapproval
                ? { ...S.pill, ...S.pillWarn }
                : mission.approved
                  ? { ...S.pill, ...S.pillSuccess }
                  : S.pill,
            }, mission.pendingReapproval
              ? t('planView.reapprovalRequired')
              : mission.approved
                ? t('planView.locked')
                : t('planView.draft')),
            h('span', { style: S.pill }, `v${selectedEntry?.version ?? currentVersion}`),
            activeHash
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.chipBtn,
                title: `${t('planView.copyHash')}: ${activeHash}`,
                onClick: () => { void handleCopyHash() },
              }, copyFeedback === 'hash' ? t('planView.copied') : t('planView.planHash', { hash: shortCommit(activeHash) }))
              : null,
            mission.validationMode
              ? h('span', { style: S.pill }, t('planView.validationMode', { mode: mission.validationMode }))
              : null,
            mission.deepPlanning
              ? h('span', { style: { ...S.pill, ...S.pillActive }, 'data-mission-plan-deep': '' }, t('planView.deepPlanningBadge'))
              : null,
            activeApprovedAt
              ? h('span', { style: S.note }, t('planView.approvedAt', { time: activeApprovedAt }))
              : null),
          h('div', { style: S.row },
            rawVersions.length > 1
              ? h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
                h('span', null, t('planView.version')),
                h('select', {
                  className: 'mp-control',
                  'data-mission-plan-version-select': '',
                  style: { ...S.select, width: 'auto', padding: '2px 6px', fontSize: '11px' },
                  value: String(selectedVersion),
                  onChange: event => {
                    const next = Number(event.target.value)
                    if (Number.isInteger(next)) setSelectedVersion(next)
                  },
                }, ...rawVersions.map(v => h('option', { key: v.version, value: String(v.version) },
                  Number(v.version) === currentVersion
                    ? t('planView.versionLatest', { version: v.version })
                    : t('planView.versionOption', { version: v.version })))))
              : null,
            !isHistorical
              ? h('div', { style: S.segmented, role: 'group', 'aria-label': t('board.viewPlan') },
                h('button', {
                  type: 'button',
                  className: 'mp-control',
                  'aria-pressed': effectiveMode === 'structured',
                  style: effectiveMode === 'structured' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                  onClick: () => setViewMode('structured'),
                }, t('planView.viewStructured')),
                h('button', {
                  type: 'button',
                  className: 'mp-control',
                  'aria-pressed': effectiveMode === 'markdown',
                  style: effectiveMode === 'markdown' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                  onClick: () => setViewMode('markdown'),
                }, t('planView.viewMarkdown')))
              : null,
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-plan-copy': '',
              onClick: () => { void handleCopyMarkdown() },
            }, copyFeedback === 'md' ? t('planView.copied') : t('planView.copyMarkdown')),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: !sessionId || typeof onOpenArtifact !== 'function',
              title: t('board.openPlanSplit'),
              onClick: () => {
                if (selectedEntry?.artifactName) {
                  onOpenArtifact?.('plan_version', selectedEntry.artifactName, tabInfo)
                } else {
                  onOpenArtifact?.('plan', undefined, tabInfo)
                }
              },
            }, t('board.openPlanSplit')))),
        effectiveMode === 'markdown'
          ? h('section', { style: S.section, 'data-mission-plan-markdown': '' },
            markdownState.status === 'loading'
              ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('planView.loadingVersion'))
              : markdownState.status === 'error'
                ? h('p', { style: S.error, role: 'alert' }, t('planView.versionLoadError', { message: markdownState.error || '' }))
                : renderMarkdownBlock({ text: markdownState.text || buildClientPlanMarkdownFallback(mission), raw: false, t }))
          : h('div', { style: S.boardInner },
            h('section', { style: S.section },
              h('p', { style: S.title }, t('planView.objectiveHeading')),
              h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, mission.objective || mission.title || ''),
              h('p', { style: { ...S.title, marginTop: '6px' } }, t('planView.strategyHeading')),
              mission.summary
                ? renderMarkdownBlock({ text: mission.summary, raw: false, t })
                : h('p', { style: S.note }, t('planView.noStrategy'))),
            renderPlanningDiagnostics(false),
            showPlanningGovernance
              ? h('section', { style: S.section, 'data-mission-plan-governance': '' },
                h('p', { style: S.title }, t('planView.planningGovernanceHeading')),
                h('div', { style: S.row },
                  mission.deepPlanning
                    ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('planView.deepPlanningBadge'))
                    : null,
                  planningState
                    ? h('span', {
                      style: planningState === 'stalled' ? { ...S.pill, ...S.pillWarn } : { ...S.pill, ...S.pillActive },
                      'data-mission-planning-state': String(planningState),
                    }, Object.prototype.hasOwnProperty.call(DICT_EN, `planning.state.${planningState}`)
                      ? t(`planning.state.${planningState}`)
                      : String(planningState))
                    : null,
                  advisorRunning
                    ? h('span', {
                      style: S.pill,
                      'data-mission-advisor-running': '',
                      'data-mission-critic-running': '',
                    }, t('planning.advisorRunning'))
                    : null,
                  clarificationsAsked > 0
                    ? h('span', {
                      style: { ...S.pill, ...S.pillActive },
                      'data-mission-interview-asked': String(clarificationsAsked),
                    }, t('planView.interviewAsked', { count: clarificationsAsked }))
                    : null,
                  clarificationStatusLabel
                    ? h('span', {
                      style: clarificationStatusStyle,
                      'data-mission-clarification-status': clarificationStatus,
                    }, clarificationStatusLabel)
                    : null,
                  planningStats?.interviewDismissed
                    ? h('span', { style: { ...S.pill, ...S.pillWarn }, 'data-mission-interview-dismissed': '' }, t('planView.interviewDismissed'))
                    : null,
                  advisoryRuns > 0
                    ? h('span', {
                      style: S.pill,
                      'data-mission-advisor-runs': String(advisoryRuns),
                      'data-mission-critic-runs': String(advisoryRuns),
                    }, t('planView.advisorRuns', { count: advisoryRuns }))
                    : null,
                  advisoryLoopsUsed > 0
                    ? h('span', {
                      style: S.pill,
                      'data-mission-advisor-loops': String(advisoryLoopsUsed),
                    }, t('planView.advisorLoops', { count: advisoryLoopsUsed }))
                    : null,
                  advisoryView?.verdict
                    ? h('span', {
                      style: advisorVerdictStyle(advisoryView.verdict),
                      'data-mission-advisory-verdict': String(advisoryView.verdict),
                      'data-mission-critic-verdict': String(advisoryView.verdict),
                    }, t('planView.advisorBadge', { verdict: String(advisoryView.verdict) }))
                    : null,
                  advisoryFindingsCount > 0
                    ? h('span', {
                      style: { ...S.pill, ...S.pillError },
                      'data-mission-advisor-findings': String(advisoryFindingsCount),
                      'data-mission-critic-findings': String(advisoryFindingsCount),
                    }, t('planView.advisorFindings', { count: advisoryFindingsCount }))
                    : null,
                  advisoryWarningsCount > 0
                    ? h('span', {
                      style: { ...S.pill, ...S.pillWarn },
                      'data-mission-advisor-warnings': String(advisoryWarningsCount),
                      'data-mission-critic-warnings': String(advisoryWarningsCount),
                    }, t('planView.advisorWarnings', { count: advisoryWarningsCount }))
                    : null),
                advisoryView
                  ? h(AdvisoryBlocksView, { advisory: advisoryView, sessionId, ctx, onOpenArtifact, t })
                  : null,
                clarificationDecisions.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', { style: { ...S.label, fontWeight: 600 } }, t('planView.interviewDecisions')),
                    ...clarificationDecisions.map((item, idx) => h('span', {
                      key: `clar-dec-${idx}`,
                      style: { ...S.note, overflowWrap: 'anywhere' },
                    }, `• ${item}`)))
                  : null,
                clarificationAssumptions.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', { style: { ...S.label, fontWeight: 600 } }, t('planView.interviewAssumptions')),
                    ...clarificationAssumptions.map((item, idx) => h('span', {
                      key: `clar-asm-${idx}`,
                      style: { ...S.note, overflowWrap: 'anywhere' },
                    }, `• ${item}`)))
                  : null)
              : null,
            routing
              ? h('section', { style: S.section, 'data-mission-plan-routing': '' },
                h('p', { style: S.title }, t('planView.routingHeading')),
                h('div', { style: S.row },
                  routing.lead ? h('span', { style: S.pill }, `${t('planView.routingLead')}: ${formatRouteLabel(routing.lead)}`) : null,
                  Array.isArray(routing.workerPool) && routing.workerPool.length > 0
                    ? h('span', { style: S.pill }, `${t('planView.routingWorkerPool')}: ${routing.workerPool.map(formatRouteLabel).filter(Boolean).join(', ')}`)
                    : (routing.worker ? h('span', { style: S.pill }, `${t('planView.routingWorker')}: ${formatRouteLabel(routing.worker)}`) : null),
                  routing.validator ? h('span', { style: S.pill }, `${t('planView.routingValidator')}: ${formatRouteLabel(routing.validator)}`) : null,
                  routing.maxValidationRounds ? h('span', { style: S.pill }, t('planView.routingBudget', { max: routing.maxValidationRounds })) : null))
              : null,
            showCapabilitiesCard
              ? h('section', { style: S.section, 'data-mission-plan-capabilities': '' },
                h('p', { style: S.title }, t('planView.capabilitiesHeading')),
                h('div', { style: S.row },
                  capabilities?.mode
                    ? h('span', { style: capModePillStyle, 'data-mission-cap-mode': capabilities.mode }, t('planView.capabilitiesMode', { mode: capabilities.mode }))
                    : null,
                  capActiveTokensText
                    ? h('span', { style: S.pill, 'data-mission-cap-active-tokens': '' }, t('planView.capabilitiesActiveTokens', { tokens: capActiveTokensText }))
                    : null,
                  capSavedTokensText
                    ? h('span', { style: { ...S.pill, ...S.pillSuccess }, 'data-mission-cap-saved-tokens': '' }, t('planView.capabilitiesSavedTokens', { tokens: capSavedTokensText }))
                    : null,
                  repoMirror?.error
                    ? h('span', {
                      style: { ...S.pill, ...S.pillError },
                      'data-mission-plan-repo-mirror': 'error',
                      title: t('board.repoMirrorErrorTooltip', { mode: repoMirror.mode || 'on-approve', error: repoMirror.error }),
                    }, t('planView.repoMirrorError', { error: repoMirror.error }))
                    : repoMirrorShortDir
                      ? h('span', {
                        style: { ...S.pill, ...S.pillSuccess },
                        'data-mission-plan-repo-mirror': 'active',
                        title: t('board.repoMirrorTooltip', { mode: repoMirror.mode || 'on-approve', dir: repoMirror.dir }),
                      }, t('planView.repoMirrorChip', { dir: repoMirrorShortDir }))
                      : repoMirror?.mode
                        ? h('span', { style: S.pill, 'data-mission-plan-repo-mirror': repoMirror.mode }, t('planView.repoMirrorModeOnly', { mode: repoMirror.mode }))
                        : null),
                capToolGroups.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('planView.capabilitiesToolGroups')}:`),
                    ...capToolGroups.map((group, gIdx) => h('code', { key: `cap-tg-${gIdx}`, style: S.codeChip }, String(group))))
                  : null,
                capExtraTools.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('planView.capabilitiesExtraTools')}:`),
                    ...capExtraTools.map((tool, tIdx) => h('code', { key: `cap-et-${tIdx}`, style: S.codeChip }, String(tool))))
                  : null,
                capSkills.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('planView.capabilitiesSkills')}:`),
                    ...capSkills.map((skill, sIdx) => h('span', { key: `cap-sk-${sIdx}`, style: { ...S.pill, ...S.pillActive } }, String(skill))))
                  : null,
                capHiddenGroups.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('planView.capabilitiesHiddenGroups')}:`),
                    ...capHiddenGroups.map((group, hIdx) => {
                      const estTok = typeof group.estimatedTokens === 'number' && Number.isFinite(group.estimatedTokens) && group.estimatedTokens > 0
                        ? formatCompactTokens(group.estimatedTokens)
                        : null
                      const chipText = typeof group.toolCount === 'number' ? `${group.id} (${group.toolCount})` : String(group.id)
                      return h('span', {
                        key: `cap-hg-${hIdx}`,
                        style: S.pill,
                        title: estTok ? `${chipText} · ~${estTok}` : chipText,
                      }, chipText)
                    }))
                  : null,
                capabilities?.reason
                  ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, `${t('planView.capabilitiesReason')}: ${capabilities.reason}`)
                  : null)
              : null,
            designOptions.length > 0
              ? h('section', { style: S.section, 'data-mission-plan-design-options': '' },
                h('p', { style: S.title }, t('planView.designOptionsHeading', { count: designOptions.length })),
                h('ul', { style: S.taskList },
                  ...designOptions.map((opt, optIdx) => {
                    const pros = Array.isArray(opt.pros) ? opt.pros.filter(Boolean) : []
                    const cons = Array.isArray(opt.cons) ? opt.cons.filter(Boolean) : []
                    const chosen = opt.chosen === true
                    return h('li', {
                      key: `opt-${optIdx}`,
                      'data-mission-design-option': String(optIdx),
                      'data-chosen': chosen ? 'true' : undefined,
                      style: chosen
                        ? { ...S.taskCard, borderColor: 'var(--dsw-alias-state-business-primary)' }
                        : S.taskCard,
                    },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                        h('strong', { style: { fontSize: '12px' } }, String(opt.title || '')),
                        chosen ? h('span', { style: { ...S.pill, ...S.pillSuccess } }, t('planView.optionChosen')) : null),
                      opt.summary
                        ? h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, String(opt.summary))
                        : null,
                      pros.length > 0
                        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                          h('span', { style: { ...S.label, color: 'var(--dsw-alias-state-success-primary)' } }, t('planView.optionPros')),
                          ...pros.map((pro, pIdx) => h('span', { key: `pro-${pIdx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, `+ ${pro}`)))
                        : null,
                      cons.length > 0
                        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                          h('span', { style: { ...S.label, color: 'var(--dsw-alias-state-warn-label)' } }, t('planView.optionCons')),
                          ...cons.map((con, cIdx) => h('span', { key: `con-${cIdx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, `− ${con}`)))
                        : null)
                  })))
              : null,
            risks.length > 0
              ? h('section', { style: S.section, 'data-mission-plan-risks': '' },
                h('p', { style: S.title }, t('planView.risksHeading', { count: risks.length })),
                h('ul', { style: S.taskList },
                  ...risks.map((item, rIdx) => h('li', { key: `risk-${rIdx}`, style: S.taskCard },
                    h('strong', { style: { fontSize: '12px', overflowWrap: 'anywhere' } }, String(item.risk || '')),
                    item.mitigation
                      ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, `${t('planView.riskMitigation')}: ${item.mitigation}`)
                      : null))))
              : null,
            milestones.length > 0
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('planView.milestonesHeading', { count: milestones.length })),
                h('ul', { style: S.taskList },
                  ...milestones.map(ms => h('li', { key: ms.id, style: S.taskCard },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12px' } }, t('board.milestoneTitle', { id: ms.id, title: ms.title || '' })),
                      h('div', { style: S.row },
                        h('span', { style: S.pill }, t('board.milestoneTasks', { done: Number(ms.completed ?? 0), total: Number(ms.total ?? 0) })),
                        h('span', { style: milestoneStatusStyle(ms.status) },
                          t(ms.status === 'validated' ? 'board.milestoneValidated' : ms.status === 'failed' ? 'board.milestoneFailed' : ms.status === 'active' ? 'board.milestoneActive' : 'board.milestonePending')))),
                    ms.description ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, ms.description) : null))))
              : null,
            h('section', { style: S.section },
              h('p', { style: S.title }, t('planView.tasksHeading', { count: tasks.length })),
              ...groupedTasks.map((group, idx) => h('div', { key: group.milestone?.id || `group-${idx}`, style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                group.milestone
                  ? h('p', { style: { ...S.label, fontWeight: 600, margin: '4px 0 0' } }, t('board.milestoneTitle', { id: group.milestone.id, title: group.milestone.title || '' }))
                  : null,
                h('ul', { style: S.taskList },
                  ...group.tasks.map(task => {
                    const persona = formatPersonaBadge(task)
                    const taskSkills = Array.isArray(task.skills) ? task.skills.filter(Boolean) : []
                    const taskToolGroups = Array.isArray(task.toolGroups) ? task.toolGroups.filter(Boolean) : []
                    return h('li', { key: task.id, style: S.taskCard },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                        h('strong', { style: { fontSize: '12px' } }, `${task.id} — ${task.subject || ''}`),
                        h('div', { style: S.row },
                          h('span', { style: taskStatusStyle(task.status) }, taskStatusLabel(task.status, t)),
                          typeof onInspectTask === 'function'
                            ? h('button', {
                              type: 'button',
                              className: 'mp-control',
                              style: S.buttonCompact,
                              'data-mission-plan-inspect-task': task.id,
                              onClick: () => onInspectTask(task.id),
                            }, t('planView.inspectOnBoard'))
                            : null)),
                      h('div', { style: S.row },
                        h('span', { style: S.pill }, String(task.mode || 'readonly')),
                        persona
                          ? h('span', {
                            style: { ...S.pill, ...S.pillActive },
                            title: persona.title,
                            'data-mission-persona-badge': persona.slug || persona.label,
                          }, persona.text)
                          : null,
                        Array.isArray(task.blockedBy) && task.blockedBy.length > 0
                          ? h('span', { style: S.pill }, `${t('planView.dependsOn')}: ${task.blockedBy.join(', ')}`)
                          : null,
                        Array.isArray(task.assertionIds) && task.assertionIds.length > 0
                          ? h('span', { style: S.pill }, `${t('planView.assertions')}: ${task.assertionIds.join(', ')}`)
                          : null),
                      taskSkills.length > 0
                        ? h('div', { style: S.row, 'data-mission-task-skills': task.id },
                          h('span', { style: S.label }, `${t('planView.taskSkills')}:`),
                          ...taskSkills.map((skill, sIdx) => h('code', { key: `${task.id}-sk-${sIdx}`, style: S.codeChip }, String(skill))))
                        : null,
                      taskToolGroups.length > 0
                        ? h('div', { style: S.row, 'data-mission-task-tool-groups': task.id },
                          h('span', { style: S.label }, `${t('planView.taskToolGroups')}:`),
                          ...taskToolGroups.map((tg, gIdx) => h('code', { key: `${task.id}-tg-${gIdx}`, style: S.codeChip }, String(tg))))
                        : null,
                      Array.isArray(task.writeScopes) && task.writeScopes.length > 0
                        ? h('div', { style: S.row },
                          h('span', { style: S.label }, `${t('planView.writeScopes')}:`),
                          ...task.writeScopes.map((scope, sIdx) => h('code', { key: `${task.id}-ws-${sIdx}`, style: S.codeChip }, scope)))
                        : null,
                      task.description
                        ? h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, task.description)
                        : null)
                  }))))),
            assertions.length > 0
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('planView.assertionsHeading', { count: assertions.length })),
                h('ul', { style: S.taskList },
                  ...assertions.map(a => h('li', { key: a.id, style: S.taskCard },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12px' } }, `${a.id} — ${a.description || ''}`),
                      h('span', { style: assertionStatusStyle(a.status) }, String(a.status || 'pending').toUpperCase())),
                    h('div', { style: S.row },
                      h('span', { style: S.pill }, String(a.milestoneId || 'M1')),
                      h('span', { style: S.pill }, String(a.verifier || 'both')),
                      a.required !== false ? h('span', { style: S.pill }, t('board.assertionRequired')) : null,
                      a.synthesized === true
                        ? h('span', {
                          style: { ...S.pill, ...S.pillWarn },
                          'data-mission-assertion-synthesized': a.id,
                        }, t('planView.assertionSynthesized'))
                        : null),
                    a.verifyHint ? h('p', { style: S.note }, `${t('planView.verifyHint')}: ${a.verifyHint}`) : null,
                    a.evidence ? h('p', { style: S.note }, `${t('board.assertionEvidence')}: ${a.evidence}`) : null))))
              : null))
    }

    function ActiveAgentsStrip({
      sessionId,
      mission,
      liveActivity,
      tokenTotalFor,
      tabInfo,
      open,
      onToggle,
      hoveredTaskId,
      selectedTaskId,
      onHoverTask,
      onSelectTask,
      onFilterMilestone,
      onOpenArtifact,
      onOpenSubagent,
      onRescue,
      pending,
      t,
    }) {
      const [showRecent, setShowRecent] = React.useState(false)
      const [expandedToolsFor, setExpandedToolsFor] = React.useState(null)
      const activeJobs = mergeActiveJobs(mission, liveActivity)
      const recentJobs = Array.isArray(mission?.recentJobs) ? mission.recentJobs : []
      const denials = Array.isArray(liveActivity?.recentGuardDenials) ? liveActivity.recentGuardDenials : []
      const stalledCount = missionStalledCount(liveActivity)
      const taskById = new Map((Array.isArray(mission?.tasks) ? mission.tasks : []).map(item => [item.id, item]))

      if (activeJobs.length === 0 && recentJobs.length === 0 && Number(mission?.runningWorkers ?? 0) === 0 && Number(mission?.runningValidators ?? 0) === 0 && Number(mission?.runningResearch ?? 0) === 0 && Number(mission?.runningCritics ?? 0) === 0) {
        return null
      }

      const heading = activeJobs.length > 0
        ? t('agents.heading', { count: activeJobs.length })
        : t('agents.headingIdle', { count: recentJobs.length })

      const renderJobCard = (job, isActiveJob, idx) => {
        const key = job.runId || job.childId || `${job.name || 'agent'}-${idx}`
        const highlighted = Boolean(job.taskId && (job.taskId === hoveredTaskId || job.taskId === selectedTaskId))
        const isRunning = isActiveJob && (job.state === 'running' || !job.state)
        const isRetrying = isActiveJob && job.state === 'retrying'
        const isStopping = job.state === 'stopping-unconfirmed' || job.state === 'stopping'
        const retryAttempt = Number.isInteger(job.retryAttempt) && job.retryAttempt > 0 ? job.retryAttempt : 0
        const maxRetryAttempts = Number.isInteger(job.maxRetryAttempts) && job.maxRetryAttempts > 0 ? job.maxRetryAttempts : retryAttempt
        const lastTransientError = typeof job.lastTransientError === 'string' && job.lastTransientError.trim() ? job.lastTransientError.trim() : null
        const routeText = formatRouteLabel(job.route)
        const liveTokens = job.childId && typeof tokenTotalFor === 'function' ? formatCompactTokens(tokenTotalFor(job.childId)) : null
        const toolName = job.currentTool?.name ? String(job.currentTool.name) : null
        const toolTarget = job.currentTool?.target ? String(job.currentTool.target) : null
        const recentTools = Array.isArray(job.recentTools) ? job.recentTools : []
        const toolsOpen = expandedToolsFor === key
        const taskObj = job.taskId ? taskById.get(job.taskId) : null
        const jobPersona = formatPersonaBadge(job, taskObj?.personaEmoji ?? null)
        const matchingRun = taskObj && Array.isArray(taskObj.runHistory) && job.childId
          ? taskObj.runHistory.find(entry => entry?.childId === job.childId) ?? null
          : null
        const isWarmRetry = job.reusedWorktree === true || matchingRun?.reusedWorktree === true
        const stallState = isActiveJob && (job.stallState === 'warning' || job.stallState === 'stalled') ? job.stallState : null
        const stallReasonText = stallState && job.stallReason ? stallReasonLabel(job.stallReason, t) : null
        const idleMsVal = isActiveJob ? resolveIdleMs(job) : null
        const idleDuration = idleMsVal !== null ? formatWireDuration(idleMsVal) : null
        const showIdleAge = Boolean(idleDuration && (stallState || (idleMsVal !== null && idleMsVal >= 1_000)))
        const repeatErrors = isActiveJob && Number.isInteger(job.repeatErrorStreak) && job.repeatErrorStreak > 0
          ? job.repeatErrorStreak
          : 0
        const rescueTarget = job.runId || job.taskId || job.childId || null
        const showRescueBtn = Boolean((isStopping || stallState === 'warning' || stallState === 'stalled') && typeof onRescue === 'function')
        const cardStyle = stallState === 'stalled'
          ? { ...S.taskCard, borderColor: 'var(--dsw-alias-state-error-primary)' }
          : stallState === 'warning'
            ? { ...S.taskCard, borderColor: 'var(--dsw-alias-state-warn-primary)' }
            : S.taskCard

        return h('li', {
          key,
          className: 'mp-interactive-card',
          'data-mission-agent-card': key,
          'data-highlighted': highlighted ? 'true' : undefined,
          'data-stall-state': stallState || undefined,
          style: cardStyle,
          onMouseEnter: () => { if (job.taskId) onHoverTask?.(job.taskId) },
          onMouseLeave: () => { if (job.taskId) onHoverTask?.(null) },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0, flexWrap: 'wrap' } },
              h('span', { style: { ...S.dot, background: agentStateDotColor(job.state || (isActiveJob ? 'running' : 'completed')) }, 'aria-hidden': true }),
              h('span', { style: { ...S.pill, ...(job.role === 'validator' ? S.pillWarn : S.pillActive) } }, agentRoleLabel(job, t)),
              h('strong', { style: { fontSize: '12px' } }, job.name ? `@${job.name}` : (job.childId || key)),
              jobPersona
                ? h('span', {
                  style: { ...S.pill, ...S.pillActive },
                  title: jobPersona.title,
                  'data-mission-persona-badge': jobPersona.slug || jobPersona.label,
                }, jobPersona.text)
                : null,
              isWarmRetry
                ? h('span', {
                  style: { ...S.pill, ...S.pillActive },
                  'data-mission-agent-warm-retry': '',
                }, t('agents.warmRetry'))
                : null,
              job.survivedHmr ? h('span', { style: S.pill }, t('agents.survivedHmr')) : null),
            h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
              stallState
                ? h('span', {
                  style: stallStateStyle(stallState),
                  'data-mission-agent-stall': stallState,
                  title: stallReasonText || undefined,
                }, stallStateLabel(stallState, t))
                : null,
              h('span', { style: agentStateStyle(job.state || (isActiveJob ? 'running' : 'completed')) }, agentStateText(job.state || (isActiveJob ? 'running' : 'completed'), t)))),
          h('div', { style: S.row },
            job.taskId
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.chipBtn,
                'data-mission-agent-target-task': job.taskId,
                onClick: () => onSelectTask?.(job.taskId),
              }, t('agents.targetTask', { id: job.taskId }))
              : null,
            job.milestoneId
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.chipBtn,
                onClick: () => onFilterMilestone?.(job.milestoneId),
              }, t('agents.targetMilestone', { id: job.milestoneId }))
              : null,
            routeText ? h('span', { style: S.pill, title: routeText }, routeText) : null,
            h(ElapsedTime, {
              startedAt: job.startedAt,
              finishedAt: job.finishedAt,
              durationMs: job.durationMs,
              active: isRunning || isRetrying,
              style: S.pill,
            }),
            showIdleAge
              ? h('span', {
                style: stallState ? stallStateStyle(stallState) : S.pill,
                'data-mission-agent-idle': '',
              }, t('agents.idleDuration', { duration: idleDuration }))
              : null,
            liveTokens ? h('span', { style: S.pill, 'data-mission-agent-tokens': '' }, liveTokens) : null,
            typeof job.toolCallsCount === 'number'
              ? h('span', { style: S.pill }, t('agents.toolStats', { calls: job.toolCallsCount, errors: Number(job.toolErrorsCount ?? 0) }))
              : null,
            repeatErrors >= 2
              ? h('span', {
                style: { ...S.pill, ...S.pillError },
                'data-mission-agent-repeat-errors': String(repeatErrors),
              }, t('agents.repeatErrors', { count: repeatErrors }))
              : null,
            retryAttempt > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn },
                title: lastTransientError || undefined,
                'data-mission-agent-retry': `${retryAttempt}/${maxRetryAttempts}`,
              }, t('agents.retryBadge', { attempt: retryAttempt, max: maxRetryAttempts }))
              : null,
            Number(job.guardDenialsCount ?? 0) > 0
              ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('agents.guardDenials', { count: job.guardDenialsCount }))
              : null),
          stallState && stallReasonText
            ? h('p', {
              style: stallState === 'stalled'
                ? { ...S.error, overflowWrap: 'anywhere' }
                : { ...S.warnNotice, padding: '4px 8px', fontSize: '11px', overflowWrap: 'anywhere' },
              role: stallState === 'stalled' ? 'alert' : 'status',
              'data-mission-agent-stall-reason': job.stallReason || '',
            }, `${stallStateLabel(stallState, t)}: ${stallReasonText}${idleDuration ? ` (${t('agents.idleDuration', { duration: idleDuration })})` : ''}`)
            : null,
          isRetrying && lastTransientError
            ? h('p', {
              style: { ...S.note, overflowWrap: 'anywhere' },
              'data-mission-agent-retry-note': '',
            }, t('agents.retryNotice', { attempt: retryAttempt || 1, max: maxRetryAttempts || 1, reason: lastTransientError }))
            : null,
          isRunning
            ? h('p', { style: { ...S.note, fontFamily: toolName ? 'monospace' : undefined, overflowWrap: 'anywhere' }, 'data-mission-agent-activity': '' },
              toolName ? `${t('agents.currentTool', { name: toolName })}${toolTarget ? ` · ${toolTarget}` : ''}` : t('agents.idle'))
            : null,
          job.error
            ? h('p', { style: { ...S.error, overflowWrap: 'anywhere' }, role: 'alert' }, String(job.error))
            : null,
          h('div', { style: S.row },
            job.childId
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: { ...S.buttonCompact, ...S.dockBtnAccent },
                'data-mission-agent-chat': job.childId,
                onClick: () => onOpenSubagent?.(job.childId, job.subagentMode || 'one-shot'),
              }, t('agents.inspectChat'))
              : null,
            job.reportName
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: typeof onOpenArtifact !== 'function',
                title: job.reportName,
                onClick: () => onOpenArtifact?.('report', job.reportName, tabInfo),
              }, t('agents.openReport'))
              : null,
            recentTools.length > 0
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                'aria-expanded': toolsOpen,
                onClick: () => setExpandedToolsFor(cur => (cur === key ? null : key)),
              }, `${t('agents.recentTools')} (${recentTools.length})`)
              : null,
            showRescueBtn
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: stallState === 'stalled' ? { ...S.buttonCompact, ...S.pillError } : { ...S.buttonCompact, ...S.pillWarn },
                disabled: pending,
                'data-mission-agent-rescue': rescueTarget || '',
                'aria-label': rescueTarget ? t('agents.rescueAgentAria', { target: rescueTarget }) : t('agents.rescueStuck'),
                onClick: () => onRescue(rescueTarget || undefined),
              }, t('agents.rescueStuck'))
              : null),
          toolsOpen && recentTools.length > 0
            ? h('ul', { style: { listStyle: 'none', margin: '4px 0 0', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-1)', display: 'flex', flexDirection: 'column', gap: '3px', fontFamily: 'monospace', fontSize: '11px' } },
              ...recentTools.slice(-6).reverse().map((tool, tIdx) => h('li', { key: `${key}-t-${tIdx}`, style: { display: 'flex', justifyContent: 'space-between', gap: '6px', color: tool.denied || tool.ok === false ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)' } },
                h('span', { style: { overflowWrap: 'anywhere' } }, `${tool.name || '?'}${tool.target ? ` ${tool.target}` : ''}`),
                tool.durationMs !== undefined ? h('span', { style: { flexShrink: 0 } }, formatWireDuration(tool.durationMs) || `${tool.durationMs}ms`) : null)))
            : null)
      }

      return h(BoardSection, {
        id: 'agents',
        sessionId,
        title: heading,
        badge: activeJobs.length > 0
          ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
            h('span', { style: { ...S.pill, ...S.pillActive } }, t('agents.runningCount', { count: activeJobs.length })),
            stalledCount > 0
              ? h('span', { style: { ...S.pill, ...S.pillError }, 'data-mission-agents-stalled-count': String(stalledCount) }, t('dock.stalledCount', { count: stalledCount }))
              : null)
          : null,
        open,
        onToggle,
      },
        activeJobs.length === 0
          ? h('p', { style: S.note }, t('agents.empty'))
          : h('ul', { style: S.taskList }, ...activeJobs.map((job, idx) => renderJobCard(job, true, idx))),
        denials.length > 0
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', fontSize: '11px' } },
            h('strong', null, t('agents.recentGuardDenials', { count: denials.length })),
            ...denials.slice(-3).reverse().map((d, idx) => h('span', { key: `gd-${idx}`, style: { overflowWrap: 'anywhere' } },
              `${d.agent || d.role || 'agent'} · ${d.tool || '?'} (${d.code || 'denied'})`)))
          : null,
        recentJobs.length > 0
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: S.row },
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                'data-mission-agents-recent-toggle': '',
                'aria-expanded': showRecent,
                onClick: () => setShowRecent(v => !v),
              }, showRecent ? t('agents.hideRecent') : t('agents.showRecent', { count: recentJobs.length }))),
            showRecent
              ? h('ul', { style: S.taskList }, ...recentJobs.map((job, idx) => renderJobCard(job, false, idx)))
              : null)
          : null)
    }

    function TaskDetailDrawer({
      sessionId,
      mission,
      task,
      liveJob,
      tokenTotalFor,
      tabInfo,
      onClose,
      onSelectTask,
      onFilterMilestone,
      onOpenArtifact,
      onOpenSubagent,
      onRescue,
      pending = false,
      t,
    }) {
      React.useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onKeyDown = event => {
          if (event?.key === 'Escape') {
            event.preventDefault?.()
            onClose?.()
          }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => { document.removeEventListener('keydown', onKeyDown) }
      }, [onClose])

      if (!task) return null

      const allTasks = Array.isArray(mission?.tasks) ? mission.tasks : []
      const taskById = new Map(allTasks.map(item => [item.id, item]))
      const blockedBy = Array.isArray(task.blockedBy) ? task.blockedBy.filter(Boolean) : []
      const blocks = allTasks
        .filter(other => other.id !== task.id && Array.isArray(other.blockedBy) && other.blockedBy.includes(task.id))
        .map(other => other.id)
      const writeScopes = Array.isArray(task.writeScopes) ? task.writeScopes.filter(Boolean) : []
      const taskSkills = Array.isArray(task.skills) ? task.skills.filter(Boolean) : []
      const taskToolGroups = Array.isArray(task.toolGroups) ? task.toolGroups.filter(Boolean) : []
      const taskPersona = formatPersonaBadge(task) || formatPersonaBadge(liveJob, task.personaEmoji)
      const conflictFiles = Array.isArray(task.conflictFiles) ? task.conflictFiles.filter(Boolean) : []
      const violatingPaths = Array.isArray(task.scopeViolation?.violatingPaths) ? task.scopeViolation.violatingPaths.filter(Boolean) : []
      const runHistory = Array.isArray(task.runHistory) ? task.runHistory : []
      const blockInfo = task.blockInfo && typeof task.blockInfo === 'object' ? task.blockInfo : null
      const blockRequestedScopes = Array.isArray(blockInfo?.requestedWriteScopes) ? blockInfo.requestedWriteScopes.filter(Boolean) : []
      const blockRequestedGroups = Array.isArray(blockInfo?.requestedToolGroups) ? blockInfo.requestedToolGroups.filter(Boolean) : []
      const blockRequestedSkills = Array.isArray(blockInfo?.requestedSkills) ? blockInfo.requestedSkills.filter(Boolean) : []
      const scopeExpansions = Array.isArray(task.scopeExpansions) ? task.scopeExpansions.filter(item => item && typeof item === 'object') : []
      const liveStallState = liveJob && (liveJob.stallState === 'warning' || liveJob.stallState === 'stalled') ? liveJob.stallState : null
      const liveStallReasonText = liveStallState && liveJob?.stallReason ? stallReasonLabel(liveJob.stallReason, t) : null
      const liveIdleAge = liveJob ? formatIdleAge(liveJob) : null
      const drawerRescueTarget = liveJob?.runId || task.id || liveJob?.childId || null

      const linkedAssertionIds = new Set([
        ...(Array.isArray(task.assertionIds) ? task.assertionIds : []),
        ...(Array.isArray(task.fixForAssertions) ? task.fixForAssertions : []),
      ])
      const assertions = (Array.isArray(mission?.validationContract) ? mission.validationContract : [])
        .filter(a => linkedAssertionIds.has(a.id))

      const childId = task.childId || liveJob?.childId || null
      const routeText = formatRouteLabel(task.route || liveJob?.route)
      const tokenCount = sumTokenUsage(task.usage) ?? (childId && typeof tokenTotalFor === 'function' ? tokenTotalFor(childId) : null)
      const tokenText = formatCompactTokens(tokenCount)
      const commitSha = shortCommit(task.integratedHead || task.gitSummary?.head)
      const baseSha = shortCommit(task.gitSummary?.baseHead)
      const integration = taskIntegrationBadge(task, t)
      const salvageInfo = taskSalvageInfo(task, t)

      const milestoneValidationReport = (() => {
        const hist = Array.isArray(mission?.validationHistory) ? mission.validationHistory : []
        const match = [...hist].reverse().find(hItem => hItem?.reportName && (!task.milestoneId || !hItem.milestoneId || hItem.milestoneId === task.milestoneId))
        return match?.reportName ?? mission?.lastValidation?.reportName ?? null
      })()

      const hasDiagnostics = Boolean(
        integration
        || salvageInfo
        || task.branch
        || commitSha
        || conflictFiles.length > 0
        || violatingPaths.length > 0
        || task.lastError
        || task.lastSummary,
      )

      return h('aside', {
        className: 'mp-drawer',
        role: 'region',
        'aria-label': t('drawer.aria', { id: task.id }),
        'data-mission-task-drawer': task.id,
      },
        h('div', { style: S.drawerHeader },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-drawer-close': '',
              'aria-label': t('drawer.close'),
              onClick: onClose,
            }, `← ${t('drawer.back')}`),
            h('strong', { style: { fontSize: '12px', fontFamily: 'monospace' } }, task.id),
            h('span', { style: taskStatusStyle(task.status) }, taskStatusLabel(task.status, t)),
            h('span', { style: S.pill }, String(task.mode || 'readonly')),
            task.milestoneId
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.chipBtn,
                onClick: () => {
                  onFilterMilestone?.(task.milestoneId)
                  onClose?.()
                },
              }, task.milestoneId)
              : null,
            task.origin === 'fix' ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('board.taskOriginFix')) : null,
            Number(task.attempts ?? 0) > 0 ? h('span', { style: S.pill }, t('drawer.attempt', { count: task.attempts })) : null),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.dockToggle,
            'aria-label': t('drawer.close'),
            title: t('drawer.close'),
            onClick: onClose,
          }, '×')),
        h('div', { style: S.drawerScroll, 'data-mission-drawer-scroll': '' },
          h('div', { style: S.boardInner },
            h('p', { style: { ...S.title, fontSize: '14px', overflowWrap: 'anywhere' } }, task.subject || task.id),
            h('section', { style: S.section },
              h('p', { style: S.title }, t('drawer.assignedWorker')),
              h('div', { style: S.row },
                h('span', { style: S.pill }, task.workerName ? `@${task.workerName}` : t('drawer.unassigned')),
                taskPersona
                  ? h('span', {
                    style: { ...S.pill, ...S.pillActive },
                    title: taskPersona.title,
                    'data-mission-persona-badge': taskPersona.slug || taskPersona.label,
                  }, taskPersona.text)
                  : null,
                routeText ? h('span', { style: S.pill, title: routeText }, routeText) : null,
                h(ElapsedTime, { task, active: isMissionRunning(mission), style: S.pill }),
                tokenText ? h('span', { style: S.pill }, tokenText) : null),
              liveJob?.currentTool?.name
                ? h('p', { style: { ...S.note, fontFamily: 'monospace' } },
                  `${t('agents.currentTool', { name: liveJob.currentTool.name })}${liveJob.currentTool.target ? ` · ${liveJob.currentTool.target}` : ''}`)
                : null,
              liveStallState
                ? h('div', {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: `1px solid ${liveStallState === 'stalled' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-warn-primary)'}`,
                    background: liveStallState === 'stalled' ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-state-warn-tertiary)',
                  },
                  role: liveStallState === 'stalled' ? 'alert' : 'status',
                  'data-mission-drawer-stall': liveStallState,
                },
                  h('div', { style: S.row },
                    h('strong', { style: { fontSize: '11px' } }, t('drawer.stallAlertHeading')),
                    h('span', { style: stallStateStyle(liveStallState) }, stallStateLabel(liveStallState, t)),
                    liveIdleAge ? h('span', { style: S.pill }, t('agents.idleDuration', { duration: liveIdleAge })) : null),
                  liveStallReasonText
                    ? h('p', { style: { ...(liveStallState === 'stalled' ? S.error : S.note), overflowWrap: 'anywhere' } }, liveStallReasonText)
                    : null,
                  typeof onRescue === 'function' && drawerRescueTarget
                    ? h('div', { style: S.row },
                      h('button', {
                        type: 'button',
                        className: 'mp-control',
                        style: liveStallState === 'stalled' ? { ...S.buttonCompact, ...S.pillError } : { ...S.buttonCompact, ...S.pillWarn },
                        disabled: pending,
                        'data-mission-drawer-rescue': drawerRescueTarget,
                        'aria-label': t('agents.rescueAgentAria', { target: drawerRescueTarget }),
                        onClick: () => onRescue(drawerRescueTarget),
                      }, t('agents.rescueStuck')))
                    : null)
                : null,
              h('div', { style: S.row },
                childId
                  ? h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: { ...S.buttonCompact, ...S.dockBtnAccent },
                    'data-mission-drawer-chat': childId,
                    onClick: () => onOpenSubagent?.(childId, liveJob?.subagentMode || 'one-shot'),
                  }, t('drawer.inspectWorkerChat'))
                  : null,
                task.reportName
                  ? h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    disabled: typeof onOpenArtifact !== 'function',
                    title: task.reportName,
                    onClick: () => onOpenArtifact?.('report', task.reportName, tabInfo),
                  }, t('drawer.openWorkerReport'))
                  : null,
                milestoneValidationReport
                  ? h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    disabled: typeof onOpenArtifact !== 'function',
                    title: milestoneValidationReport,
                    onClick: () => onOpenArtifact?.('report', milestoneValidationReport, tabInfo),
                  }, t('drawer.openValidatorReport'))
                  : null)),
            blockInfo
              ? h('section', {
                style: { ...S.section, borderColor: 'var(--dsw-alias-state-warn-primary)' },
                'data-mission-drawer-block-info': blockInfo.reasonCode || 'blocked',
              },
                h('p', { style: S.title }, t('drawer.blockInfoHeading')),
                h('div', { style: S.row },
                  h('span', { style: { ...S.pill, ...S.pillWarn }, 'data-mission-block-reason-code': blockInfo.reasonCode || '' },
                    blockReasonLabel(blockInfo.reasonCode || 'external_blocker', t)),
                  blockInfo.reasonCode
                    ? h('code', { style: S.codeChip }, String(blockInfo.reasonCode))
                    : null,
                  blockInfo.at ? h('span', { style: S.note }, String(blockInfo.at)) : null),
                blockInfo.summary
                  ? h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, String(blockInfo.summary))
                  : null,
                blockInfo.blockingDep
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('drawer.blockBlockingDep')}:`),
                    taskById.has(blockInfo.blockingDep)
                      ? h('button', {
                        type: 'button',
                        className: 'mp-control',
                        style: S.chipBtn,
                        'data-mission-block-jump-dep': blockInfo.blockingDep,
                        onClick: () => onSelectTask?.(blockInfo.blockingDep),
                      }, blockInfo.blockingDep)
                      : h('code', { style: S.codeChip }, String(blockInfo.blockingDep)))
                  : null,
                blockRequestedScopes.length > 0
                  ? h('div', { style: S.row, 'data-mission-block-requested-scopes': '' },
                    h('span', { style: S.label }, `${t('drawer.blockRequestedScopes')}:`),
                    ...blockRequestedScopes.map((scope, idx) => h('code', { key: `brs-${idx}`, style: S.codeChip }, scope)))
                  : null,
                blockRequestedGroups.length > 0
                  ? h('div', { style: S.row, 'data-mission-block-requested-groups': '' },
                    h('span', { style: S.label }, `${t('drawer.blockRequestedGroups')}:`),
                    ...blockRequestedGroups.map((group, idx) => h('code', { key: `brg-${idx}`, style: S.codeChip }, group)))
                  : null,
                blockRequestedSkills.length > 0
                  ? h('div', { style: S.row, 'data-mission-block-requested-skills': '' },
                    h('span', { style: S.label }, `${t('drawer.blockRequestedSkills')}:`),
                    ...blockRequestedSkills.map((skill, idx) => h('span', { key: `brsk-${idx}`, style: { ...S.pill, ...S.pillActive } }, skill)))
                  : null,
                blockInfo.partialProgress
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', { style: S.label }, t('drawer.blockPartialProgress')),
                    h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(blockInfo.partialProgress)))
                  : null)
              : null,
            h('section', { style: S.section },
              h('p', { style: S.title }, t('drawer.descriptionHeading')),
              task.description
                ? renderMarkdownBlock({ text: task.description, raw: false, t, preStyle: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', fontFamily: 'inherit', lineHeight: '1.6' } })
                : h('p', { style: S.note }, t('drawer.noDescription'))),
            (blockedBy.length > 0 || blocks.length > 0)
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('drawer.dependenciesHeading')),
                blockedBy.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('drawer.blockedBy')}:`),
                    ...blockedBy.map(depId => {
                      const dep = taskById.get(depId)
                      return h('button', {
                        key: `dep-${depId}`,
                        type: 'button',
                        className: 'mp-control',
                        style: S.chipBtn,
                        'data-mission-drawer-jump-task': depId,
                        onClick: () => { if (dep) onSelectTask?.(depId) },
                      },
                        h('span', { style: { ...S.dot, background: agentStateDotColor(dep?.status || 'pending') }, 'aria-hidden': true }),
                        depId)
                    }))
                  : null,
                blocks.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('drawer.blocks')}:`),
                    ...blocks.map(childTaskId => {
                      const dep = taskById.get(childTaskId)
                      return h('button', {
                        key: `blk-${childTaskId}`,
                        type: 'button',
                        className: 'mp-control',
                        style: S.chipBtn,
                        'data-mission-drawer-jump-task': childTaskId,
                        onClick: () => { if (dep) onSelectTask?.(childTaskId) },
                      },
                        h('span', { style: { ...S.dot, background: agentStateDotColor(dep?.status || 'pending') }, 'aria-hidden': true }),
                        childTaskId)
                    }))
                  : null)
              : null,
            (taskSkills.length > 0 || taskToolGroups.length > 0)
              ? h('section', { style: S.section, 'data-mission-drawer-capabilities': '' },
                h('p', { style: S.title }, t('drawer.capabilitiesHeading')),
                taskSkills.length > 0
                  ? h('div', { style: S.row, 'data-mission-drawer-skills': '' },
                    h('span', { style: S.label }, `${t('drawer.taskSkills')}:`),
                    ...taskSkills.map((skill, idx) => h('span', { key: `dsk-${idx}`, style: { ...S.pill, ...S.pillActive } }, String(skill))))
                  : null,
                taskToolGroups.length > 0
                  ? h('div', { style: S.row, 'data-mission-drawer-tool-groups': '' },
                    h('span', { style: S.label }, `${t('drawer.taskToolGroups')}:`),
                    ...taskToolGroups.map((tg, idx) => h('code', { key: `dtg-${idx}`, style: S.codeChip }, String(tg))))
                  : null)
              : null,
            (writeScopes.length > 0 || scopeExpansions.length > 0)
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('drawer.writeScopesHeading')),
                writeScopes.length > 0
                  ? h('div', { style: S.row },
                    ...writeScopes.map((scope, idx) => h('code', { key: `ws-${idx}`, style: S.codeChip }, scope)))
                  : null,
                scopeExpansions.length > 0
                  ? h('div', {
                    style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: writeScopes.length > 0 ? '4px' : 0 },
                    'data-mission-drawer-scope-expansions': String(scopeExpansions.length),
                  },
                    h('span', { style: { ...S.label, fontWeight: 600 } }, t('drawer.scopeExpansionsHeading', { count: scopeExpansions.length })),
                    ...scopeExpansions.map((exp, idx) => {
                      const added = Array.isArray(exp.addedScopes) ? exp.addedScopes.filter(Boolean) : []
                      return h('div', { key: `se-${idx}`, style: { display: 'flex', flexDirection: 'column', gap: '2px', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2)' } },
                        added.length > 0
                          ? h('div', { style: S.row },
                            ...added.map((sc, sIdx) => h('code', { key: `se-${idx}-${sIdx}`, style: S.codeChip }, `+ ${sc}`)))
                          : null,
                        (exp.reason || exp.at)
                          ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } },
                            [exp.reason ? String(exp.reason) : null, exp.at ? String(exp.at) : null].filter(Boolean).join(' · '))
                          : null)
                    }))
                  : null)
              : null,
            hasDiagnostics
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('drawer.diagnosticsHeading')),
                h('div', { style: S.row },
                  integration ? h('span', { style: integration.style, title: integration.title || '' }, integration.label) : null,
                  task.branch ? h('code', { style: S.codeChip }, `${t('drawer.gitBranch')}: ${task.branch}`) : null,
                  commitSha ? h('code', { style: S.codeChip }, baseSha ? `${baseSha} → ${commitSha}` : `${t('drawer.gitCommit')}: ${commitSha}`) : null,
                  typeof task.gitSummary?.commits === 'number' && task.gitSummary.commits > 0
                    ? h('span', { style: S.pill }, t('drawer.commitsCount', { count: task.gitSummary.commits }))
                    : null,
                  typeof task.gitSummary?.dirtyFiles === 'number' && task.gitSummary.dirtyFiles > 0
                    ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('drawer.dirtyFilesCount', { count: task.gitSummary.dirtyFiles }))
                    : null),
                task.lastError
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', { style: S.label }, t('drawer.lastError')),
                    h('p', { style: { ...S.error, overflowWrap: 'anywhere' }, role: 'alert' }, String(task.lastError)))
                  : null,
                task.lastSummary
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', { style: S.label }, t('drawer.lastSummary')),
                    h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(task.lastSummary)))
                  : null,
                conflictFiles.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                    h('span', { style: S.label }, t('drawer.conflictFiles')),
                    h('div', { style: S.row }, ...conflictFiles.map((file, idx) => h('code', { key: `cf-${idx}`, style: S.codeChip }, file))))
                  : null,
                violatingPaths.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                    h('span', { style: S.label }, t('drawer.scopeViolations')),
                    h('div', { style: S.row }, ...violatingPaths.map((file, idx) => h('code', { key: `vp-${idx}`, style: { ...S.codeChip, borderColor: 'var(--dsw-alias-state-error-primary)' } }, file))))
                  : null,
                salvageInfo
                  ? h('div', {
                    style: { display: 'flex', flexDirection: 'column', gap: '4px' },
                    'data-mission-drawer-salvageable': salvageInfo.isCleanSalvage ? 'clean' : 'partial',
                  },
                    h('span', { style: S.label }, t('drawer.salvageableHeading')),
                    h('div', { style: S.row },
                      h('span', {
                        style: salvageInfo.isCleanSalvage ? { ...S.pill, ...S.pillSuccess } : { ...S.pill, ...S.pillWarn },
                      }, salvageInfo.isCleanSalvage ? t('drawer.salvageableReady') : t('drawer.salvageablePartial')),
                      salvageInfo.headSha
                        ? h('code', { style: S.codeChip }, `${t('drawer.gitCommit')}: ${shortCommit(salvageInfo.headSha)}`)
                        : null,
                      !salvageInfo.clean && salvageInfo.dirtyCount > 0
                        ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('drawer.salvageableDirty', { count: salvageInfo.dirtyCount }))
                        : null,
                      !salvageInfo.inScope
                        ? h('span', { style: { ...S.pill, ...S.pillError } }, t('drawer.salvageableOutOfScope'))
                        : null),
                    salvageInfo.changedFiles.length > 0
                      ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                        h('span', { style: S.note }, t('drawer.salvageableChangedFiles')),
                        h('div', { style: S.row }, ...salvageInfo.changedFiles.map((file, idx) => h('code', { key: `sf-${idx}`, style: S.codeChip }, String(file)))))
                      : null)
                  : null)
              : null,
            h('section', { style: S.section },
              h('p', { style: S.title }, t('drawer.assertionsHeading', { count: assertions.length })),
              assertions.length === 0
                ? h('p', { style: S.note }, t('drawer.noAssertions'))
                : h('ul', { style: S.taskList },
                  ...assertions.map(a => h('li', { key: a.id, style: S.taskCard },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12px' } }, `${a.id} — ${a.description || ''}`),
                      h('span', { style: assertionStatusStyle(a.status) }, String(a.status || 'pending').toUpperCase())),
                    h('div', { style: S.row },
                      h('span', { style: S.pill }, String(a.verifier || 'both')),
                      a.required !== false ? h('span', { style: S.pill }, t('board.assertionRequired')) : null,
                      a.synthesized === true
                        ? h('span', {
                          style: { ...S.pill, ...S.pillWarn },
                          'data-mission-assertion-synthesized': a.id,
                        }, t('planView.assertionSynthesized'))
                        : null),
                    a.verifyHint ? h('p', { style: S.note }, `${t('board.assertionVerifyHint')}: ${a.verifyHint}`) : null,
                    a.evidence ? h('p', { style: S.note }, `${t('board.assertionEvidence')}: ${a.evidence}`) : null)))),
            runHistory.length > 0
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('drawer.runHistoryHeading', { count: runHistory.length })),
                h('ul', { style: S.taskList },
                  ...runHistory.slice().reverse().map((run, idx) => {
                    const retryBadge = warmRetryBadgeInfo(run.reusedWorktree, t)
                    return h('li', { key: `rh-${run.attempt ?? idx}-${idx}`, style: S.taskCard },
                      h('div', { style: S.row },
                        h('span', { style: S.pill }, t('drawer.attempt', { count: run.attempt ?? idx + 1 })),
                        run.workerName ? h('span', { style: S.pill }, `@${run.workerName}`) : null,
                        h('span', { style: taskStatusStyle(run.status) }, taskStatusLabel(run.status, t)),
                        retryBadge
                          ? h('span', {
                            style: retryBadge.style,
                            'data-mission-run-retry-mode': retryBadge.kind,
                          }, retryBadge.label)
                          : null,
                        run.route ? h('span', { style: S.pill }, formatRouteLabel(run.route)) : null,
                        h(ElapsedTime, { startedAt: run.startedAt, finishedAt: run.finishedAt, active: false, style: S.pill }),
                        run.childId
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            onClick: () => onOpenSubagent?.(run.childId, 'one-shot'),
                          }, t('agents.inspectChat'))
                          : null,
                        run.reportName
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            disabled: typeof onOpenArtifact !== 'function',
                            title: run.reportName,
                            onClick: () => onOpenArtifact?.('report', run.reportName, tabInfo),
                          }, t('board.taskReport'))
                          : null))
                  })))
              : null)))
    }

    const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

    /**
     * Validate a DSH WorkspaceId (UUID / opaque identifier).
     * Rejects filesystem paths (POSIX/Windows slashes, drive colons, dots, whitespace)
     * so the client NEVER sends a host path over the wire.
     */
    function sanitizeWorkspaceId(raw) {
      if (typeof raw !== 'string') return null
      const trimmed = raw.trim()
      if (!trimmed || !WORKSPACE_ID_RE.test(trimmed)) return null
      return trimmed
    }

    function readCurrentUiSessionId(ctx) {
      const uiSession = readService(ctx, 'uiSession')
      const raw = uiSession?.adapter?.current?.getSnapshot?.()?.key
      return typeof raw === 'string' && raw.trim() ? raw.trim() : null
    }

    function useActiveSessionId(ctx, propSessionId) {
      const normalizedProp = typeof propSessionId === 'string' && propSessionId.trim()
        ? propSessionId.trim()
        : null
      const currentStore = readService(ctx, 'uiSession')?.adapter?.current
      const subscribe = React.useCallback(listener => {
        if (typeof currentStore?.subscribe === 'function') {
          try {
            const unsub = currentStore.subscribe(listener)
            if (typeof unsub === 'function') return unsub
          } catch { /* ignore */ }
        }
        return () => {}
      }, [currentStore])
      const getSnapshot = React.useCallback(() => {
        if (normalizedProp) return normalizedProp
        const raw = typeof currentStore?.getSnapshot === 'function'
          ? currentStore.getSnapshot()?.key
          : undefined
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null
      }, [normalizedProp, currentStore])
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    function extractWorkspaceIdFromStores(ctx, sessionId) {
      const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
      if (!ctx || !sid) return null

      const workspacesSvc = readService(ctx, 'workspaces')
      const uiWorkspaceSvc = readService(ctx, 'uiWorkspace')
      const sessionsSvc = readService(ctx, 'sessions')

      const readSnapshotSafe = store => {
        if (typeof store?.getSnapshot !== 'function') return null
        try { return store.getSnapshot() } catch { return null }
      }

      const wsItems = [
        readSnapshotSafe(workspacesSvc?.list)?.items,
        readSnapshotSafe(uiWorkspaceSvc?.workspaces?.list)?.items,
        readSnapshotSafe(uiWorkspaceSvc?.list)?.items,
      ].find(arr => Array.isArray(arr) && arr.length > 0) || null

      // 1. Authoritative DSH WorkspaceView membership (`workspaces.list.getSnapshot().items`).
      if (wsItems) {
        for (const item of wsItems) {
          if (item && Array.isArray(item.sessionIds) && item.sessionIds.includes(sid)) {
            const valid = sanitizeWorkspaceId(item.workspaceId ?? item.id)
            if (valid) return valid
          }
        }
      }

      // 2. Session entry direct workspaceId or matching `cwd` against known WorkspaceView.path
      //    (strictly returning the workspace UUID, NEVER the path itself).
      const sessionsSnap = readSnapshotSafe(sessionsSvc?.list)
      const sessionEntry = sessionsSnap?.byId?.[sid]
      if (sessionEntry && typeof sessionEntry === 'object') {
        const direct = sanitizeWorkspaceId(sessionEntry.workspaceId ?? sessionEntry.header?.workspaceId)
        if (direct) return direct
        if (wsItems && typeof sessionEntry.cwd === 'string' && sessionEntry.cwd.trim()) {
          for (const item of wsItems) {
            if (item && typeof item.path === 'string' && item.path === sessionEntry.cwd) {
              const matched = sanitizeWorkspaceId(item.workspaceId ?? item.id)
              if (matched) return matched
            }
          }
        }
      }

      // 3. Active session binding if it exposes a workspaceId.
      if (typeof sessionsSvc?.binding === 'function') {
        try {
          const binding = sessionsSvc.binding(sid)
          const fromBinding = sanitizeWorkspaceId(binding?.workspaceId ?? binding?.session?.workspaceId)
          if (fromBinding) return fromBinding
        } catch { /* ignore */ }
      }

      // 4. Optional `uiWorkspace` selection / helper lookup (only when scoped to this session).
      if (uiWorkspaceSvc) {
        if (typeof uiWorkspaceSvc.workspaceIdForSession === 'function') {
          try {
            const found = sanitizeWorkspaceId(uiWorkspaceSvc.workspaceIdForSession(sid))
            if (found) return found
          } catch { /* ignore */ }
        }
        for (const store of [uiWorkspaceSvc.selection, uiWorkspaceSvc.current, uiWorkspaceSvc]) {
          const snap = readSnapshotSafe(store)
          if (!snap || typeof snap !== 'object') continue
          if (snap.sessionId && snap.sessionId !== sid) continue
          const found = sanitizeWorkspaceId(snap.workspaceId)
          if (found) return found
        }
      }

      return null
    }

    function useActiveWorkspaceId(ctx, sessionId) {
      const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
      const workspacesSvc = readService(ctx, 'workspaces')
      const sessionsSvc = readService(ctx, 'sessions')
      const uiWorkspaceSvc = readService(ctx, 'uiWorkspace')

      const subscribe = React.useCallback(listener => {
        const unsubs = []
        const add = store => {
          if (typeof store?.subscribe === 'function') {
            try {
              const unsub = store.subscribe(listener)
              if (typeof unsub === 'function') unsubs.push(unsub)
            } catch { /* ignore */ }
          }
        }
        add(workspacesSvc?.list)
        add(sessionsSvc?.list)
        add(uiWorkspaceSvc?.selection)
        add(uiWorkspaceSvc?.current)
        add(uiWorkspaceSvc?.list)
        add(uiWorkspaceSvc?.workspaces?.list)
        return () => {
          for (const unsub of unsubs) {
            try { unsub() } catch { /* ignore */ }
          }
        }
      }, [workspacesSvc, sessionsSvc, uiWorkspaceSvc])

      const getSnapshot = React.useCallback(() => {
        if (!sid) return null
        return extractWorkspaceIdFromStores(ctx, sid)
      }, [ctx, sid])

      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    async function fetchWorkspaceConfig(payload, { signal } = {}) {
      if (!payload || typeof payload !== 'object' || !payload.sessionId || typeof fetch !== 'function') {
        return {
          ok: false,
          unavailable: true,
          error: { code: 'mission-workspace-config/client-unavailable', message: 'workspace config unavailable' },
        }
      }
      const sanitizedWorkspaceId = sanitizeWorkspaceId(payload.workspaceId)
      const wirePayload = { ...payload }
      if (sanitizedWorkspaceId) {
        wirePayload.workspaceId = sanitizedWorkspaceId
      } else {
        delete wirePayload.workspaceId
      }
      try {
        const response = await fetch(resolveMissionApiUrl(WORKSPACE_CONFIG_ROUTE), {
          method: 'POST',
          credentials: 'same-origin',
          ...(signal ? { signal } : {}),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(wirePayload),
        })
        let result = null
        try {
          result = await response.json()
        } catch {
          result = null
        }
        const isRouteMissingStatus = response.status === 404 || response.status === 405 || response.status === 501
        if (!result || typeof result !== 'object') {
          return {
            ok: false,
            unavailable: isRouteMissingStatus,
            status: response.status,
            error: { code: null, message: String(response.status || 'invalid response') },
          }
        }
        const errorCode = typeof result?.error?.code === 'string' && result.error.code.trim()
          ? result.error.code.trim()
          : null
        const isMissionWorkspaceError = Boolean(errorCode && errorCode.startsWith('mission-workspace-config/'))
        if (!response.ok || !result.ok) {
          return {
            ok: false,
            unavailable: isRouteMissingStatus && !isMissionWorkspaceError,
            status: response.status,
            error: {
              code: errorCode,
              message: extractApiError(result, response.status),
            },
          }
        }
        const data = (result.value && typeof result.value === 'object'
          && !('effectiveConfig' in result)
          && !('globalConfig' in result)
          && !('environment' in result))
          ? result.value
          : result
        const hasContractFields = Boolean(data && typeof data === 'object' && (
          'effectiveConfig' in data
          || 'globalConfig' in data
          || 'environment' in data
          || typeof data.workspaceRoot === 'string'
        ))
        if (!hasContractFields) {
          return {
            ok: false,
            unavailable: true,
            status: response.status,
            error: { code: null, message: 'workspace config unavailable' },
          }
        }
        return { ok: true, data }
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
          return { ok: false, aborted: true, error: { code: null, message: 'aborted' } }
        }
        return { ok: false, unavailable: true, error: { code: null, message: error?.message || String(error) } }
      }
    }

    function useWorkspaceConfig(sessionId, workspaceIdOrOpts = null) {
      const normalizedWorkspaceId = sanitizeWorkspaceId(
        typeof workspaceIdOrOpts === 'string' ? workspaceIdOrOpts : workspaceIdOrOpts?.workspaceId,
      )
      const [state, setState] = React.useState(() => ({
        status: sessionId && typeof fetch === 'function' ? 'loading' : 'unavailable',
        data: null,
        error: null,
        errorCode: null,
        doctorError: null,
        busyAction: null,
      }))
      const reqIdRef = React.useRef(0)
      const mountedRef = React.useRef(true)
      const activeSessionRef = React.useRef(sessionId)
      const activeWorkspaceRef = React.useRef(normalizedWorkspaceId)
      const lastFetchedWorkspaceRef = React.useRef(null)
      const controllersRef = React.useRef(new Set())
      activeSessionRef.current = sessionId
      activeWorkspaceRef.current = normalizedWorkspaceId

      const abortAll = React.useCallback(() => {
        for (const controller of [...controllersRef.current]) {
          try { controller?.abort?.() } catch { /* ignore */ }
        }
        controllersRef.current.clear()
      }, [])

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          abortAll()
        }
      }, [abortAll])

      const request = React.useCallback(async (action, extra = {}) => {
        const targetSession = sessionId
        if (!targetSession || typeof fetch !== 'function') {
          if (mountedRef.current && activeSessionRef.current === targetSession) {
            setState({ status: 'unavailable', data: null, error: null, errorCode: null, doctorError: null, busyAction: null })
          }
          return { ok: false, unavailable: true, error: { code: null, message: 'workspace config unavailable' } }
        }
        const targetWorkspace = sanitizeWorkspaceId(extra?.workspaceId) || activeWorkspaceRef.current
        if (action === 'get') lastFetchedWorkspaceRef.current = targetWorkspace
        const reqId = ++reqIdRef.current
        if (action === 'get') abortAll()
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        if (controller) controllersRef.current.add(controller)
        setState(current => {
          const sameSessionData = current.data && (!current.data.sessionId || current.data.sessionId === targetSession)
            ? current.data
            : null
          return {
            ...current,
            status: sameSessionData ? current.status : 'loading',
            data: sameSessionData,
            error: action === 'doctor' ? current.error : null,
            errorCode: action === 'doctor' ? current.errorCode : null,
            doctorError: action === 'doctor' ? null : current.doctorError,
            busyAction: action,
          }
        })
        const { workspaceId: _ignoredExtraWs, ...restExtra } = extra && typeof extra === 'object' ? extra : {}
        const payload = {
          action,
          sessionId: targetSession,
          ...(targetWorkspace ? { workspaceId: targetWorkspace } : {}),
          ...restExtra,
        }
        const res = await fetchWorkspaceConfig(payload, { signal: controller?.signal })
        if (controller) controllersRef.current.delete(controller)
        if (!mountedRef.current || res.aborted || activeSessionRef.current !== targetSession) return res
        if (reqIdRef.current !== reqId) return res
        if (res.ok) {
          setState(current => {
            const prevSame = current.data && (!current.data.sessionId || current.data.sessionId === targetSession)
              ? current.data
              : null
            const rawMerged = action === 'doctor' && prevSame && !res.data.effectiveConfig
              ? { ...prevSame, ...res.data }
              : res.data
            const merged = { ...rawMerged, sessionId: rawMerged.sessionId || targetSession }
            return {
              status: 'ready',
              data: merged,
              error: action === 'doctor' ? current.error : null,
              errorCode: action === 'doctor' ? current.errorCode : null,
              doctorError: action === 'doctor' ? null : current.doctorError,
              busyAction: null,
            }
          })
          return res
        }
        if (res.unavailable && action === 'get') {
          setState({
            status: 'unavailable',
            data: null,
            error: null,
            errorCode: res.error?.code || null,
            doctorError: null,
            busyAction: null,
          })
          return res
        }
        setState(current => {
          const prevSame = current.data && (!current.data.sessionId || current.data.sessionId === targetSession)
            ? current.data
            : null
          const errMsg = res.error?.message || 'error'
          const errCode = res.error?.code || null
          if (action === 'doctor') {
            return {
              ...current,
              status: prevSame ? 'ready' : (res.unavailable ? 'unavailable' : 'error'),
              data: prevSame,
              doctorError: errMsg,
              busyAction: null,
            }
          }
          return {
            ...current,
            status: prevSame ? 'ready' : (res.unavailable ? 'unavailable' : 'error'),
            data: prevSame,
            error: errMsg,
            errorCode: errCode,
            busyAction: null,
          }
        })
        return res
      }, [sessionId, abortAll])

      React.useEffect(() => {
        abortAll()
        reqIdRef.current += 1
        lastFetchedWorkspaceRef.current = null
        if (!sessionId || typeof fetch !== 'function') {
          setState({ status: 'unavailable', data: null, error: null, errorCode: null, doctorError: null, busyAction: null })
          return
        }
        setState({ status: 'loading', data: null, error: null, errorCode: null, doctorError: null, busyAction: 'get' })
        void request('get')
      }, [sessionId, request, abortAll])

      // If `workspaceId` resolves before or after an initial workspace-less probe settles to
      // error/unavailable (e.g. blank session whose workspace list finished hydrating while
      // the first GET was in-flight or after it failed), automatically re-probe once per workspaceId.
      React.useEffect(() => {
        if (!sessionId || !normalizedWorkspaceId) return
        if (lastFetchedWorkspaceRef.current === normalizedWorkspaceId) return
        if (state.status === 'error' || state.status === 'unavailable') {
          void request('get')
        }
      }, [sessionId, normalizedWorkspaceId, state.status, request])

      const refresh = React.useCallback(() => request('get'), [request])
      const saveOverrides = React.useCallback(overrides => request('set', { overrides }), [request])
      const resetOverrides = React.useCallback(() => request('reset'), [request])
      const runDoctor = React.useCallback((force = true) => request('doctor', { force: Boolean(force) }), [request])

      return {
        ...state,
        refresh,
        saveOverrides,
        resetOverrides,
        runDoctor,
      }
    }

    function doctorStatusIcon(status) {
      if (status === 'ok') return '✅'
      if (status === 'warn') return '⚠️'
      return '❌'
    }

    function doctorStatusPillStyle(status) {
      if (status === 'ok') return { ...S.pill, ...S.pillSuccess }
      if (status === 'warn') return { ...S.pill, ...S.pillWarn }
      return { ...S.pill, ...S.pillError }
    }

    function doctorGitStatePillStyle(gitState) {
      if (gitState === 'ready') return { ...S.pill, ...S.pillSuccess }
      if (gitState === 'no_git_binary') return { ...S.pill, ...S.pillError }
      return { ...S.pill, ...S.pillWarn }
    }

    function EnvironmentAlertBanner({ environment, onOpenModels, onDismiss, t }) {
      if (!environment || typeof environment !== 'object') return null
      if (environment.overall !== 'error' && environment.overall !== 'warn') return null
      const isError = environment.overall === 'error'
      const checks = Array.isArray(environment.checks) ? environment.checks : []
      const flagged = checks
        .filter(c => c && (c.status === 'error' || c.status === 'warn'))
        .map(c => c.label || c.id)
        .filter(Boolean)
      const headline = isError ? t('doctor.bannerError') : t('doctor.bannerWarn')

      return h('div', {
        style: isError ? S.envAlertError : S.envAlertWarn,
        role: 'alert',
        'data-mission-env-alert': environment.overall,
      },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', flex: '1 1 180px', minWidth: 0 } },
          h('span', { style: { fontWeight: 500, overflowWrap: 'anywhere' } }, `${doctorStatusIcon(environment.overall)} ${headline}`),
          flagged.length > 0
            ? h('span', { style: { fontSize: '11px', opacity: 0.9, overflowWrap: 'anywhere' } }, flagged.join(' · '))
            : null),
        h('div', { style: S.row },
          typeof onOpenModels === 'function'
            ? h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-env-alert-open': '',
              onClick: onOpenModels,
            }, t('doctor.bannerAction'))
            : null,
          typeof onDismiss === 'function'
            ? h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.dockToggle,
              'data-mission-env-alert-dismiss': '',
              'aria-label': t('doctor.bannerDismiss'),
              title: t('doctor.bannerDismiss'),
              onClick: onDismiss,
            }, '×')
            : null))
    }

    function EnvironmentDoctorCard({ environment, busy = false, error = null, onRecheck, localeId = 'en', t }) {
      const [copiedKey, setCopiedKey] = React.useState(null)
      const mountedRef = React.useRef(true)
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        }
      }, [])

      if (!environment || typeof environment !== 'object') return null

      const overall = environment.overall === 'ok' || environment.overall === 'warn' || environment.overall === 'error'
        ? environment.overall
        : 'warn'
      const checks = Array.isArray(environment.checks) ? environment.checks.filter(c => c && typeof c === 'object') : []
      const platformText = environment.platform
        ? `${environment.platform}${environment.arch ? `/${environment.arch}` : ''}`
        : null
      const checkedAtText = formatDateTime(environment.checkedAt, localeId)
      const fsActive = typeof environment.fsFallbackActive === 'boolean'
        ? environment.fsFallbackActive
        : environment.needsFsFallback === true

      const handleCopyHint = async (key, hintText) => {
        if (!hintText) return
        const ok = await copyToClipboard(hintText)
        if (!mountedRef.current) return
        setCopiedKey({ key, status: ok ? 'ok' : 'fail' })
        if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        if (setTimer) {
          copyTimerRef.current = setTimer(() => {
            copyTimerRef.current = null
            if (mountedRef.current) setCopiedKey(null)
          }, 2000)
        }
      }

      return h('section', { style: S.section, 'data-mission-env-doctor': overall },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('div', { style: S.row },
            h('p', { style: S.title }, t('doctor.title')),
            h('span', { style: doctorStatusPillStyle(overall), 'data-mission-doctor-overall': overall },
              `${doctorStatusIcon(overall)} ${t(`doctor.overall.${overall}`)}`)),
          typeof onRecheck === 'function'
            ? h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: busy,
              'data-mission-doctor-recheck': '',
              onClick: onRecheck,
            }, busy ? t('doctor.rechecking') : t('doctor.recheck'))
            : null),
        h('div', { style: S.row },
          platformText
            ? h('span', { style: S.pill, 'data-mission-doctor-platform': platformText }, platformText)
            : null,
          environment.gitState
            ? h('span', {
              style: doctorGitStatePillStyle(environment.gitState),
              'data-mission-doctor-git-state': environment.gitState,
            }, t('doctor.gitState', { state: environment.gitState }))
            : null,
          'shellTool' in environment
            ? h('span', {
              style: environment.shellTool ? S.pill : { ...S.pill, ...S.pillWarn },
              'data-mission-doctor-shell': environment.shellTool || 'none',
            }, t('doctor.shellTool', { tool: environment.shellTool || t('doctor.shellNone') }))
            : null,
          h('span', {
            style: fsActive ? { ...S.pill, ...S.pillActive } : S.pill,
            'data-mission-doctor-fs-fallback': fsActive ? 'active' : 'standby',
          }, fsActive ? t('doctor.fsFallbackActive') : t('doctor.fsFallbackStandby')),
          checkedAtText
            ? h('span', { style: S.note }, t('doctor.checkedAt', { time: checkedAtText }))
            : null),
        error ? h('p', { style: S.error, role: 'alert', 'data-mission-doctor-error': '' }, String(error)) : null,
        checks.length === 0
          ? h('p', { style: S.note }, t('doctor.noChecks'))
          : h('ul', { style: S.taskList, 'data-mission-doctor-checks': '' },
            ...checks.map((check, idx) => {
              const checkKey = check.id || String(idx)
              const checkStatus = check.status === 'ok' || check.status === 'warn' || check.status === 'error'
                ? check.status
                : 'warn'
              const hint = typeof check.installHint === 'string' && check.installHint.trim()
                ? check.installHint.trim()
                : null
              const copyState = copiedKey && copiedKey.key === checkKey ? copiedKey.status : null
              return h('li', {
                key: checkKey,
                style: S.taskCard,
                'data-mission-doctor-check': checkKey,
                'data-status': checkStatus,
              },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('strong', { style: { fontSize: '12px' } }, `${doctorStatusIcon(checkStatus)} ${check.label || checkKey}`),
                  h('span', { style: doctorStatusPillStyle(checkStatus) }, checkStatus)),
                check.detail
                  ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(check.detail))
                  : null,
                hint
                  ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '2px' } },
                    h('code', { style: S.codeChip, 'data-mission-doctor-hint': checkKey }, hint),
                    h('button', {
                      type: 'button',
                      className: 'mp-control',
                      style: S.buttonCompact,
                      'data-mission-doctor-copy': checkKey,
                      'aria-label': `${t('artifact.copy')} ${check.label || checkKey}`,
                      onClick: () => { void handleCopyHint(checkKey, hint) },
                    }, copyState === 'ok' ? t('artifact.copied') : copyState === 'fail' ? t('artifact.copyFailed') : t('artifact.copy')))
                  : null)
            })))
    }

    function MissionModelsPanel({ ctx, sessionId: propSessionId, mission = null, form: propForm, workspaceState = null, t: propT }) {
      const t = useMissionT(ctx, propT)
      const sessionId = useActiveSessionId(ctx, propSessionId)
      const workspaceId = useActiveWorkspaceId(ctx, sessionId)
      const catalog = useCatalog(ctx)
      const policy = useRoutePolicy(ctx)
      const internalWs = useWorkspaceConfig(workspaceState ? null : sessionId, workspaceState ? null : workspaceId)
      const ws = workspaceState ?? internalWs
      const advancedPanelId = usePanelId('mp-ws-advanced-panel', sessionId)

      const [scope, setScope] = React.useState('project')
      const [draftState, setDraftState] = React.useState(() => ({ sessionId: null, draft: null, baseDraft: null }))
      const [notice, setNotice] = React.useState(null)
      const [advancedOpen, setAdvancedOpen] = React.useState(false)
      const [confirmWithoutCatalog, setConfirmWithoutCatalog] = React.useState(false)

      const draftStateRef = React.useRef(draftState)
      draftStateRef.current = draftState

      // Ignore any stale workspace payload belonging to a different sessionId.
      const sessionData = ws.data && (!ws.data.sessionId || ws.data.sessionId === sessionId)
        ? ws.data
        : null

      // Reset transient form state when switching sessions.
      React.useEffect(() => {
        draftStateRef.current = { sessionId: null, draft: null, baseDraft: null }
        setDraftState({ sessionId: null, draft: null, baseDraft: null })
        setNotice(null)
        setConfirmWithoutCatalog(false)
      }, [sessionId])

      // Hydrate project draft from current session's effectiveConfig when clean or first loaded.
      const effectiveConfigJson = sessionData?.effectiveConfig ? JSON.stringify(sessionData.effectiveConfig) : null
      React.useEffect(() => {
        if (!sessionData?.effectiveConfig) return
        const serverDraft = toDraft(sessionData.effectiveConfig)
        const cur = draftStateRef.current
        const sameSess = cur.sessionId === sessionId
        const isClean = !sameSess
          || cur.draft === null
          || cur.baseDraft === null
          || sameDraft(cur.draft, cur.baseDraft)
        if (isClean) {
          const next = { sessionId, draft: serverDraft, baseDraft: serverDraft }
          draftStateRef.current = next
          setDraftState(next)
          setConfirmWithoutCatalog(false)
        }
      }, [effectiveConfigJson, sessionId, Boolean(sessionData)])

      React.useEffect(() => {
        if (catalog.status === 'ready') setConfirmWithoutCatalog(false)
      }, [catalog.status])

      const draft = draftState.sessionId === sessionId ? draftState.draft : null
      const baseDraft = draftState.sessionId === sessionId ? draftState.baseDraft : null
      const projectUnavailable = ws.status === 'unavailable'
      const effectiveScope = projectUnavailable ? 'global' : scope
      const workspaceName = typeof sessionData?.workspaceName === 'string' && sessionData.workspaceName.trim()
        ? sessionData.workspaceName.trim()
        : null
      const projectTabLabel = workspaceName
        ? t('models.scopeProject', { name: workspaceName })
        : t('models.scopeProjectGeneric')
      const environment = sessionData?.environment && typeof sessionData.environment === 'object'
        ? sessionData.environment
        : null
      const envAlertFirst = Boolean(environment && (environment.overall === 'error' || environment.overall === 'warn'))
      const doctorBusy = ws.busyAction === 'doctor'
      const projectBusy = ws.busyAction === 'set' || ws.busyAction === 'reset'
      const localeId = activeLocaleOf(ctx)

      const globalDraft = React.useMemo(
        () => toDraft(sessionData?.globalConfig ?? {}),
        [sessionData?.globalConfig],
      )

      const dirty = Boolean(draft && baseDraft && !sameDraft(draft, baseDraft))
      const readonly = projectBusy

      const stageEdit = updater => {
        setNotice(null)
        setConfirmWithoutCatalog(false)
        setDraftState(cur => {
          if (cur.sessionId !== sessionId || !cur.draft) return cur
          return { ...cur, draft: updater(cur.draft) }
        })
      }

      const handleSaveProject = async () => {
        if (!draft) return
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
        let overrides
        try {
          overrides = buildWorkspaceOverrides(draft, globalDraft, t)
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
          return
        }
        setConfirmWithoutCatalog(false)
        const targetSession = sessionId
        const res = await ws.saveOverrides(overrides)
        if (res.ok) {
          if (res.data?.sessionId && res.data.sessionId !== targetSession) return
          const nextDraft = res.data?.effectiveConfig ? toDraft(res.data.effectiveConfig) : draft
          const next = { sessionId: targetSession, draft: nextDraft, baseDraft: nextDraft }
          draftStateRef.current = next
          setDraftState(next)
          setNotice({ kind: 'ok', text: t('models.savedProject') })
        } else if (!res.aborted) {
          setNotice({ kind: 'error', text: res.error?.message || 'Failed to save project config' })
        }
      }

      const handleResetLocal = () => {
        if (!baseDraft) return
        setNotice(null)
        setConfirmWithoutCatalog(false)
        setDraftState({ sessionId, draft: baseDraft, baseDraft })
      }

      const handleResetToGlobal = async () => {
        setNotice(null)
        setConfirmWithoutCatalog(false)
        const targetSession = sessionId
        const res = await ws.resetOverrides()
        if (res.ok) {
          if (res.data?.sessionId && res.data.sessionId !== targetSession) return
          const nextDraft = res.data?.effectiveConfig
            ? toDraft(res.data.effectiveConfig)
            : toDraft(sessionData?.globalConfig ?? {})
          const next = { sessionId: targetSession, draft: nextDraft, baseDraft: nextDraft }
          draftStateRef.current = next
          setDraftState(next)
          setNotice({ kind: 'ok', text: t('models.resetProjectDone') })
        } else if (!res.aborted) {
          setNotice({ kind: 'error', text: res.error?.message || 'Failed to reset project config' })
        }
      }

      const handleRecheckDoctor = () => {
        void ws.runDoctor(true)
      }

      const doctorCard = environment
        ? h(EnvironmentDoctorCard, {
          environment,
          busy: doctorBusy,
          error: ws.doctorError || null,
          onRecheck: handleRecheckDoctor,
          localeId,
          t,
        })
        : null

      const renderProjectNotice = () => {
        if (!notice) return null
        return h('p', {
          style: notice.kind === 'ok' ? S.ok : notice.kind === 'warn' ? S.warnNotice : S.error,
          role: notice.kind === 'ok' ? 'status' : 'alert',
          'aria-live': notice.kind === 'ok' ? 'polite' : undefined,
          'data-mission-models-notice': notice.kind,
        }, notice.text)
      }

      const saveDisabled = readonly || !dirty || catalog.status === 'loading'
      const saveLabel = projectBusy
        ? t('actions.saving')
        : (catalog.status === 'error' && confirmWithoutCatalog ? t('actions.saveAnyway') : t('models.saveProject'))
      const hasWorkspaceProfile = sessionData?.hasWorkspaceProfile === true
      const activeMission = Boolean(mission && mission.phase !== 'completed')
      const updatedTimeText = formatDateTime(sessionData?.updatedAt, localeId)

      const renderEffectiveRouteStrip = currentDraft => {
        const leadText = formatRouteSummary(currentDraft.lead) || t('role.inherit.session')
        const poolList = Array.isArray(currentDraft.workerPool) ? currentDraft.workerPool : []
        const previewWorkers = Math.min(8, Math.max(1, parseStrictInt(currentDraft.maxWorkers) || DEFAULTS.maxWorkers))
        const workerText = poolList.length > 0
          ? poolPreview(currentDraft, previewWorkers, t)
          : (formatRouteSummary(effectiveRoute(currentDraft, 'worker')) || t('role.inherit.session'))
        const validatorText = formatRouteSummary(effectiveRoute(currentDraft, 'validator')) || t('role.inherit.session')
        const advisorText = formatRouteSummary(effectiveRoute(currentDraft, 'advisor')) || t('role.inherit.session')
        return h('div', { style: S.row, 'data-mission-models-effective-strip': '' },
          h('span', { style: S.pill }, `${t('planView.routingLead')}: ${leadText}`),
          h('span', { style: S.pill }, `${poolList.length > 0 ? t('planView.routingWorkerPool') : t('planView.routingWorker')}: ${workerText}`),
          h('span', { style: S.pill }, `${t('planView.routingValidator')}: ${validatorText} (${currentDraft.validatorMode})`),
          h('span', { style: S.pill }, `${t('planView.routingAdvisor')}: ${advisorText}`))
      }

      const projectErrorText = ws.errorCode === 'mission-workspace-config/no-workspace'
        ? t('models.errorNoWorkspace')
        : ws.errorCode === 'mission-workspace-config/session'
          ? t('models.errorSessionInactive')
          : (ws.error || t('form.unavailable'))

      return h('div', { style: S.boardInner, 'data-mission-models-panel': effectiveScope, 'aria-busy': projectBusy || doctorBusy },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('div', {
            style: S.segmented,
            role: 'tablist',
            'aria-label': t('models.scopeAria'),
            'data-mission-models-scope-tabs': '',
          },
            h('button', {
              type: 'button',
              role: 'tab',
              className: 'mp-control',
              'aria-selected': effectiveScope === 'project',
              'data-mission-models-scope': 'project',
              style: effectiveScope === 'project' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
              onClick: () => {
                const shouldRefresh = scope !== 'project' || projectUnavailable || ws.status === 'error'
                setScope('project')
                if (shouldRefresh) void ws.refresh()
              },
            }, projectTabLabel),
            h('button', {
              type: 'button',
              role: 'tab',
              className: 'mp-control',
              'aria-selected': effectiveScope === 'global',
              'data-mission-models-scope': 'global',
              style: effectiveScope === 'global' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
              onClick: () => setScope('global'),
            }, t('models.scopeGlobal')))),
        projectUnavailable
          ? h('div', { style: S.row, role: 'status', 'aria-live': 'polite', 'data-mission-models-fallback': '' },
            h('span', { style: S.note }, t('models.projectUnavailableFallback')),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-models-retry': '',
              onClick: () => {
                setScope('project')
                void ws.refresh()
              },
            }, t('actions.retry')))
          : null,
        envAlertFirst ? doctorCard : null,
        effectiveScope === 'global'
          ? h('div', { 'data-mission-models-global': '' },
            h(MissionForm, { ctx, form: propForm, t, embedded: true }))
          : (ws.status === 'loading' && !draft
            ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('models.loading'))
            : ws.status === 'error' && !draft
              ? h('div', { style: S.wrapCompact, 'data-mission-models-error': ws.errorCode || 'error' },
                h('p', { style: S.error, role: 'alert' }, projectErrorText),
                h('div', { style: S.row },
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    'data-mission-models-retry': '',
                    onClick: () => { void ws.refresh() },
                  }, t('actions.retry')),
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    'data-mission-models-open-global': '',
                    onClick: () => setScope('global'),
                  }, t('models.switchGlobal'))))
              : !draft
                ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('form.empty'))
                : h('div', { style: S.wrapCompact, 'data-mission-models-project': '' },
                  h('section', { style: S.section, 'data-mission-models-project-header': '' },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12px' }, title: sessionData?.workspaceRoot || '' }, workspaceName || t('models.scopeProjectGeneric')),
                      h('span', {
                        style: hasWorkspaceProfile ? { ...S.pill, ...S.pillActive } : S.pill,
                        'data-mission-models-profile-status': hasWorkspaceProfile ? 'custom' : 'inheriting',
                      }, hasWorkspaceProfile ? t('models.statusCustom') : t('models.statusInheriting'))),
                    updatedTimeText
                      ? h('span', { style: S.note }, t('models.updatedAt', { time: updatedTimeText }))
                      : null,
                    renderEffectiveRouteStrip(draft),
                    activeMission
                      ? h('p', { style: S.note, 'data-mission-models-active-mission-note': '' }, t('models.activeMissionNote'))
                      : null),
                  dirty
                    ? h('div', { style: S.stickyBar, 'data-mission-models-unsaved-bar': '', role: 'region', 'aria-label': t('status.dirty') },
                      h('div', { style: S.actions },
                        h('span', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('status.dirty')),
                        h('span', { style: { flex: '1 1 auto' } }),
                        h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: { ...S.buttonCompact, ...(!saveDisabled ? S.buttonPrimary : {}) },
                          disabled: saveDisabled,
                          onClick: () => { void handleSaveProject() },
                        }, saveLabel),
                        h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: S.buttonCompact,
                          disabled: readonly || !dirty,
                          onClick: handleResetLocal,
                        }, t('actions.reset'))),
                      renderProjectNotice())
                    : null,
                  h(MissionConfigFields, {
                    draft,
                    catalog,
                    policy,
                    readonly,
                    onStageEdit: stageEdit,
                    advancedOpen,
                    onToggleAdvanced: () => setAdvancedOpen(open => !open),
                    advancedPanelId,
                    idPrefix: 'mp-ws',
                    compact: true,
                    projectScope: true,
                    showPolicy: true,
                    t,
                  }),
                  h('div', { style: S.actions },
                    h('button', {
                      type: 'button',
                      className: 'mp-control',
                      'data-mission-models-save': '',
                      style: { ...S.button, ...(!saveDisabled ? S.buttonPrimary : {}) },
                      disabled: saveDisabled,
                      onClick: () => { void handleSaveProject() },
                    }, saveLabel),
                    h('button', {
                      type: 'button',
                      className: 'mp-control',
                      style: S.button,
                      disabled: readonly || !dirty,
                      onClick: handleResetLocal,
                    }, t('actions.reset')),
                    h('button', {
                      type: 'button',
                      className: 'mp-control',
                      'data-mission-models-reset-global': '',
                      style: S.button,
                      disabled: readonly || !hasWorkspaceProfile,
                      onClick: () => { void handleResetToGlobal() },
                    }, t('models.resetGlobal'))),
                  !dirty ? renderProjectNotice() : null)),
        !envAlertFirst ? doctorCard : null)
    }

    function MissionBoardTab({ ctx, sessionId: propSessionId, onOpenArtifact, onOpenSubagent, onOpenCockpit, useProjection, useTabInfo, missionFace, sessions, onRunCommand, t: propT }) {
      const t = useMissionT(ctx, propT)
      const sessionId = useActiveSessionId(ctx, propSessionId)
      const workspaceId = useActiveWorkspaceId(ctx, sessionId)
      const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      const resolvedSessions = sessions ?? readService(ctx, 'sessions')
      const viewIntent = React.useSyncExternalStore(subscribeBoardViewIntent, getBoardViewIntent, getBoardViewIntent)
      const workspaceState = useWorkspaceConfig(sessionId, workspaceId)
      const [pending, setPending] = React.useState(false)
      const [actionError, setActionError] = React.useState(null)
      const [activeView, setActiveView] = React.useState(() => {
        const hit = consumeMissionBoardView(sessionId)
        return hit?.view === 'plan' || hit?.view === 'models' || hit?.view === 'cockpit' ? hit.view : 'board'
      })
      const [taskFilter, setTaskFilter] = React.useState('all')
      const [taskViewMode, setTaskViewMode] = React.useState('list')
      const [milestoneFilter, setMilestoneFilter] = React.useState('all')
      const [groupByMilestone, setGroupByMilestone] = React.useState(null)
      const [searchQuery, setSearchQuery] = React.useState('')
      const [selectedTaskId, setSelectedTaskId] = React.useState(null)
      const [hoveredTaskId, setHoveredTaskId] = React.useState(null)
      const [hoveredAssertionId, setHoveredAssertionId] = React.useState(null)
      const [showAllHistory, setShowAllHistory] = React.useState(false)
      const [dismissedEnvKey, setDismissedEnvKey] = React.useState(null)
      const [sectionsOpen, setSectionsOpen] = React.useState(() => ({
        agents: true,
        capabilityGrants: true,
        milestones: false,
        contract: false,
        artifacts: false,
        tasks: true,
        validation: true,
        validationHistory: false,
        integration: false,
      }))
      const rescue = useRescueConfirm(mission)
      const missionId = mission?.id ?? null
      const lastResetKeyRef = React.useRef(`${sessionId ?? ''}:${missionId ?? ''}`)

      // Reset transient board state when switching missions or sessions.
      React.useEffect(() => {
        const resetKey = `${sessionId ?? ''}:${missionId ?? ''}`
        if (lastResetKeyRef.current === resetKey) return
        lastResetKeyRef.current = resetKey
        setActionError(null)
        setTaskFilter('all')
        setTaskViewMode('list')
        setMilestoneFilter('all')
        setGroupByMilestone(null)
        setSearchQuery('')
        setSelectedTaskId(null)
        setHoveredTaskId(null)
        setHoveredAssertionId(null)
        setShowAllHistory(false)
        setDismissedEnvKey(null)
        const hit = consumeMissionBoardView(sessionId)
        setActiveView(hit?.view === 'plan' || hit?.view === 'models' || hit?.view === 'cockpit' ? hit.view : 'board')
      }, [missionId, sessionId])

      // Honor cross-surface navigation intents (e.g. clicking Plan, Cockpit, or Models on MissionDock) and consume once.
      React.useEffect(() => {
        if (!sessionId || viewIntent.sessionId !== sessionId || !viewIntent.view) return
        const hit = consumeMissionBoardView(sessionId)
        if (!hit) return
        if (hit.view === 'plan') {
          setSelectedTaskId(null)
          setActiveView('plan')
        } else if (hit.view === 'models') {
          setSelectedTaskId(null)
          setActiveView('models')
        } else if (hit.view === 'cockpit') {
          setSelectedTaskId(null)
          setActiveView('cockpit')
        } else if (hit.view === 'board') {
          setActiveView('board')
        }
      }, [viewIntent, sessionId])

      const runningActive = isMissionRunning(mission)
      const liveActivity = useLiveActivity(sessionId, shouldPollLiveActivity(mission))
      const mergedActiveJobs = mergeActiveJobs(mission, liveActivity)
      const selectedTaskObj = Array.isArray(mission?.tasks) && selectedTaskId
        ? mission.tasks.find(item => item?.id === selectedTaskId) ?? null
        : null

      const trackedChildIds = React.useMemo(() => {
        const ids = []
        for (const job of mergedActiveJobs) {
          if (job?.childId) ids.push(job.childId)
        }
        if (selectedTaskObj?.childId) ids.push(selectedTaskObj.childId)
        return ids
      }, [mergedActiveJobs.map(j => j?.childId || '').join(','), selectedTaskObj?.childId])

      const tokenTotalFor = useChildSessionUsage(resolvedSessions, trackedChildIds, liveActivity?.timestamp ?? 0)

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

      const handleRescue = targetId => {
        const id = typeof targetId === 'string' ? targetId.trim() : ''
        if (id) {
          rescue.clear()
          void run(`/mission rescue ${id}`)
          return
        }
        rescue.trigger(() => { void run('/mission rescue') })
      }

      const handleOpenArtifact = (kind, name, info = tabInfo) => {
        rescue.clear()
        setActionError(null)
        const ok = typeof onOpenArtifact === 'function'
          ? onOpenArtifact(kind, name, info)
          : openMissionArtifact(ctx, sessionId, kind, name, info)
        if (ok === false) {
          setActionError(t('board.artifactOpenFailed'))
        }
        return ok
      }

      const handleOpenSubagent = (childId, mode = 'one-shot') => {
        rescue.clear()
        setActionError(null)
        const ok = typeof onOpenSubagent === 'function'
          ? onOpenSubagent(childId, tabInfo, mode)
          : openSubagentChat(ctx, sessionId, childId, tabInfo, mode)
        if (ok === false) {
          setActionError(t('board.subagentOpenFailed'))
        }
        return ok
      }

      const sidebarRight = readService(ctx, 'sidebarRight')
      const isFloatingPane = Boolean(tabInfo?.panel?.isFloating)
      const canFloatPane = !isFloatingPane && Boolean(tabInfo?.tab?.id) && typeof sidebarRight?.float === 'function'
      const canDockPane = isFloatingPane && Boolean(tabInfo?.panel?.id) && typeof sidebarRight?.dock === 'function'

      const handleToggleFloat = () => {
        rescue.clear()
        setActionError(null)
        try {
          if (canDockPane) {
            sidebarRight.dock(tabInfo.panel.id)
          } else if (canFloatPane) {
            sidebarRight.float(tabInfo.tab.id)
          }
        } catch (error) {
          setActionError(error?.message || String(error))
        }
      }

      const handleOpenCockpit = () => {
        rescue.clear()
        setActionError(null)
        if (typeof onOpenCockpit === 'function') {
          const handled = onOpenCockpit()
          if (handled !== false) return
        }
        if (activeView === 'cockpit') {
          setActiveView('board')
          return
        }
        if (openMissionCockpit(ctx, t('cockpit.viewTab'))) {
          return
        }
        // Fallback when the center conversation.view tab strip is hidden (blank session)
        // or folded into DSH's ViewsMoreMenu on narrower web viewports: render Cockpit inline.
        setSelectedTaskId(null)
        setActiveView('cockpit')
      }

      const renderWindowControls = () => [
        h('button', {
          key: 'mp-open-cockpit',
          type: 'button',
          className: 'mp-control',
          style: activeView === 'cockpit' ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
          'aria-pressed': activeView === 'cockpit',
          title: t('board.openCockpitAria'),
          'aria-label': t('board.openCockpitAria'),
          'data-mission-open-cockpit': '',
          onClick: handleOpenCockpit,
        }, t('board.openCockpit')),
        (canFloatPane || canDockPane)
          ? h('button', {
            key: 'mp-float-dock',
            type: 'button',
            className: 'mp-control',
            style: S.buttonCompact,
            title: isFloatingPane ? t('board.dockPanel') : t('board.floatPanel'),
            'aria-label': isFloatingPane ? t('board.dockPanel') : t('board.floatPanel'),
            'data-mission-board-float-toggle': isFloatingPane ? 'dock' : 'float',
            ...(isFloatingPane ? { 'data-mission-board-dock': '' } : { 'data-mission-board-float': '' }),
            onClick: handleToggleFloat,
          }, isFloatingPane ? t('board.dockBtn') : t('board.floatBtn'))
          : null,
      ]

      const wsSessionData = workspaceState.data && (!workspaceState.data.sessionId || workspaceState.data.sessionId === sessionId)
        ? workspaceState.data
        : null
      const environment = wsSessionData?.environment && typeof wsSessionData.environment === 'object'
        ? wsSessionData.environment
        : null
      const envAlertKey = environment
        ? `${sessionId ?? ''}:${environment.checkedAt ?? ''}:${environment.overall ?? ''}`
        : null
      const showEnvAlert = Boolean(
        environment
        && (environment.overall === 'error' || environment.overall === 'warn')
        && dismissedEnvKey !== envAlertKey,
      )

      const renderEnvAlertBanner = () => (showEnvAlert
        ? h(EnvironmentAlertBanner, {
          environment,
          onOpenModels: () => {
            setSelectedTaskId(null)
            setActiveView('models')
          },
          onDismiss: () => setDismissedEnvKey(envAlertKey),
          t,
        })
        : null)

      const renderQuickActions = () => h('div', { style: S.row },
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.buttonCompact,
          disabled: pending,
          'data-mission-quick-action': 'models',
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
          'data-mission-quick-action': 'worktrees',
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
          'data-mission-quick-action': 'history',
          onClick: () => {
            rescue.clear()
            void run('/mission history')
          },
        }, t('board.quickHistory')))

      if (!mission) {
        const emptyView = activeView === 'models'
          ? 'models'
          : (activeView === 'cockpit' ? 'cockpit' : 'board')
        return h('div', { style: S.boardShell, 'data-mission-board': 'empty', 'data-mission-board-view': emptyView, 'aria-busy': pending },
          h('div', { style: S.boardHeader },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
              h('p', { style: S.title }, t('board.title')),
              h('div', { style: S.row },
                h('div', { style: S.segmented, role: 'tablist', 'aria-label': t('board.title') },
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    className: 'mp-control',
                    'aria-selected': emptyView === 'board',
                    'data-mission-board-view-tab': 'board',
                    style: emptyView === 'board' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                    onClick: () => setActiveView('board'),
                  }, t('board.viewBoard')),
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    className: 'mp-control',
                    'aria-selected': emptyView === 'models',
                    'data-mission-board-view-tab': 'models',
                    style: emptyView === 'models' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                    onClick: () => setActiveView('models'),
                  }, t('board.viewModels'))),
                ...renderWindowControls()))),
          emptyView === 'cockpit'
            ? h('div', { className: 'mp-board-body', style: S.boardBodyRow },
              h(MissionControlView, {
                ctx,
                sessionId,
                useProjection,
                missionFace,
                sessions: resolvedSessions,
                liveActivity,
                embeddedInBoard: true,
                onRunCommand,
                onOpenArtifact: handleOpenArtifact,
                onOpenSubagent: handleOpenSubagent,
                onOpenBoard: () => setActiveView('board'),
                onOpenModels: () => setActiveView('models'),
                t,
              }))
            : h('div', { style: S.boardScroll, 'data-mission-board-scroll': '' },
              emptyView === 'models'
                ? h(MissionModelsPanel, { ctx, sessionId, mission: null, workspaceState, t })
                : h('div', { style: S.boardInner },
                  renderEnvAlertBanner(),
                  h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('board.empty')),
                  h('p', { style: S.note }, t('board.startGuide')),
                  renderQuickActions(),
                  actionError ? h('p', { style: S.error, role: 'alert' }, actionError) : null)))
      }

      const { done, total, tasks } = missionTaskStats(mission)
      const runningWorkers = Number(mission.runningWorkers ?? 0)
      const maxWorkers = Number(mission.maxWorkers ?? DEFAULTS.maxWorkers)
      const runningValidators = Number(mission.runningValidators ?? 0)
      const runningResearch = Number(mission.runningResearch ?? 0)
      const runningCritics = Number(mission.runningCritics ?? 0)
      const val = validationMeta(mission, t)
      const keptCount = Number(mission.keptWorktreesCount ?? 0)
      const stalledCount = missionStalledCount(liveActivity)
      const blockedTasksCount = missionBlockedTasksCount(mission)
      const awaitingClarification = isAwaitingClarification(mission, liveActivity)
      const boardPlanningStats = mission.planningStats && typeof mission.planningStats === 'object' ? mission.planningStats : null
      const boardAdvisory = resolveAdvisoryView(mission)
      const boardAdvisoryRuns = Number.isInteger(boardPlanningStats?.advisoryRuns)
        ? boardPlanningStats.advisoryRuns
        : Number(boardPlanningStats?.criticRuns ?? 0)
      const boardAdvisoryLoops = Number.isInteger(boardPlanningStats?.advisoryLoopsUsed)
        ? boardPlanningStats.advisoryLoopsUsed
        : 0
      const boardClarificationStatus = typeof mission.clarifications?.status === 'string' && mission.clarifications.status.trim()
        ? mission.clarifications.status.trim()
        : (typeof boardPlanningStats?.lastClarifications?.status === 'string' && boardPlanningStats.lastClarifications.status.trim()
          ? boardPlanningStats.lastClarifications.status.trim()
          : null)
      const showBoardPlanningSummary = Boolean(mission.phase === 'planning')
      const milestones = Array.isArray(mission.milestones) ? mission.milestones : []
      const assertions = Array.isArray(mission.validationContract) ? mission.validationContract : []
      const validationHistory = Array.isArray(mission.validationHistory) ? mission.validationHistory : []
      const capabilityGrants = Array.isArray(mission.capabilityGrants)
        ? mission.capabilityGrants.filter(g => g && typeof g === 'object')
        : []
      const repoMirror = mission.repoMirror && typeof mission.repoMirror === 'object' ? mission.repoMirror : null
      const repoMirrorShortDir = formatRepoMirrorDir(repoMirror?.dir)
      const repoMirrorSyncedAt = formatDateTime(repoMirror?.lastSyncedAt, activeLocaleOf(ctx))
      const isCompleted = mission.phase === 'completed'
      const hasApprovedPlan = Boolean(mission.approved || Number(mission.planVersion ?? 0) > 0)
      const effectiveView = activeView === 'models'
        ? 'models'
        : activeView === 'cockpit'
          ? 'cockpit'
          : (activeView === 'plan' && hasApprovedPlan ? 'plan' : 'board')
      const blockedText = blockedReasonText(mission)

      const counts = {
        all: tasks.length,
        running: tasks.filter(task => task?.status === 'in_progress').length,
        pending: tasks.filter(task => !task?.status || task.status === 'pending' || task.status === 'blocked').length,
        done: tasks.filter(task => task?.status === 'completed').length,
        problems: tasks.filter(isProblemTask).length,
      }
      const filteredTasks = filterMissionTasks(tasks, taskFilter, {
        milestoneId: milestoneFilter,
        query: searchQuery,
      })
      const shouldGroupByMilestone = groupByMilestone !== null
        ? groupByMilestone
        : (milestones.length > 1 && milestoneFilter === 'all')
      const phaseSteps = computeMissionPhaseSteps(mission)
      const taskProgress = computeTaskProgressSegments(tasks)

      const blockers = Array.isArray(mission.lastValidation?.blockers)
        ? mission.lastValidation.blockers.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const notes = Array.isArray(mission.lastValidation?.notes)
        ? mission.lastValidation.notes.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const lastAssertionResults = Array.isArray(mission.lastValidation?.assertionResults)
        ? mission.lastValidation.assertionResults
        : []
      const adversarialChecks = Array.isArray(mission.lastValidation?.adversarialChecks)
        ? mission.lastValidation.adversarialChecks.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const sameModelWarn = sameModelWarningBadge(mission.lastValidation?.sameModelAsWorker, t)
      const hostGate = mission.lastValidation?.hostGate && typeof mission.lastValidation.hostGate === 'object'
        ? mission.lastValidation.hostGate
        : null
      const validationFindings = Array.isArray(mission.lastValidation?.findings)
        ? mission.lastValidation.findings.filter(item => item && typeof item === 'object')
        : []
      const ledgerInfo = (() => {
        const raw = mission.lastValidation?.blockerLedger ?? mission.blockerLedger
        if (!raw) return null
        if (Array.isArray(raw)) {
          const entries = raw.filter(item => item && typeof item === 'object')
          if (entries.length === 0) return null
          const resolved = entries.filter(item => item.status === 'resolved').length
          return {
            round: null,
            entries,
            resolved,
            unresolved: entries.length - resolved,
            scopeDriftWarning: false,
            scopeDriftReasons: [],
          }
        }
        if (typeof raw !== 'object') return null
        const entries = Array.isArray(raw.entries) ? raw.entries.filter(item => item && typeof item === 'object') : []
        const counts = raw.counts && typeof raw.counts === 'object' ? raw.counts : null
        const resolved = Number.isSafeInteger(counts?.resolved)
          ? counts.resolved
          : entries.filter(item => item.status === 'resolved').length
        const unresolved = Number.isSafeInteger(raw.unresolvedCount)
          ? raw.unresolvedCount
          : (counts
            ? (Number(counts.open ?? 0) + Number(counts.persistent ?? 0) + Number(counts.newly_introduced ?? 0))
            : entries.filter(item => item.status !== 'resolved').length)
        if (entries.length === 0 && resolved === 0 && unresolved === 0 && !raw.scopeDriftWarning) return null
        return {
          round: Number.isSafeInteger(raw.round) ? raw.round : null,
          entries,
          resolved,
          unresolved,
          scopeDriftWarning: Boolean(raw.scopeDriftWarning),
          scopeDriftReasons: Array.isArray(raw.scopeDriftReasons) ? raw.scopeDriftReasons.map(r => String(r ?? '').trim()).filter(Boolean) : [],
        }
      })()
      const scopeDriftWarning = Boolean(mission.lastValidation?.scopeDriftWarning || ledgerInfo?.scopeDriftWarning)
      const scopeDriftReasons = (() => {
        const direct = Array.isArray(mission.lastValidation?.scopeDriftReasons)
          ? mission.lastValidation.scopeDriftReasons.map(r => String(r ?? '').trim()).filter(Boolean)
          : []
        if (direct.length > 0) return direct
        return ledgerInfo?.scopeDriftReasons ?? []
      })()
      const renderBlockerLedger = keyPrefix => (ledgerInfo
        ? h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '4px' },
          'data-mission-validation-blocker-ledger': String(ledgerInfo.entries.length),
        },
          h('div', { style: S.row },
            h('span', { style: { ...S.label, fontWeight: 600 } },
              t('board.validationBlockerLedger', { count: ledgerInfo.entries.length })),
            h('span', { style: S.pill },
              t('board.ledgerCounts', { resolved: ledgerInfo.resolved, unresolved: ledgerInfo.unresolved }))),
          ...ledgerInfo.entries.map((entry, idx) => {
            const st = String(entry.status || 'open')
            const stText = Object.prototype.hasOwnProperty.call(DICT_EN, `board.ledgerStatus.${st}`)
              ? t(`board.ledgerStatus.${st}`)
              : st
            return h('div', {
              key: `${keyPrefix}-${entry.id || idx}`,
              style: { display: 'flex', alignItems: 'flex-start', gap: '6px', flexWrap: 'wrap' },
            },
              h('span', { style: ledgerStatusStyle(st), 'data-mission-ledger-status': st }, stText),
              entry.severity ? h('span', { style: findingSeverityStyle(String(entry.severity)) }, String(entry.severity)) : null,
              entry.assertionId ? h('span', { style: S.pill }, String(entry.assertionId)) : null,
              h('span', { style: { ...S.note, overflowWrap: 'anywhere' } },
                String(entry.message || entry.fingerprint || entry.id || '')))
          }))
        : null)
      const integrationBranch = typeof mission.integration?.branch === 'string' && mission.integration.branch.trim()
        ? mission.integration.branch.trim()
        : null
      const conflictIds = Array.isArray(mission.integration?.conflictTaskIds)
        ? mission.integration.conflictTaskIds.map(id => String(id ?? '').trim()).filter(Boolean)
        : []
      const outOfScopeIds = tasks
        .filter(task => task?.integrationStatus === 'out_of_scope' && task?.id)
        .map(task => String(task.id))

      const hoveredAssertionTaskIds = hoveredAssertionId
        ? new Set(tasks
          .filter(task => (Array.isArray(task?.assertionIds) && task.assertionIds.includes(hoveredAssertionId))
            || (Array.isArray(task?.fixForAssertions) && task.fixForAssertions.includes(hoveredAssertionId)))
          .map(task => task.id))
        : null

      const selectedTaskLiveJob = selectedTaskObj
        ? mergedActiveJobs.find(j => j.taskId === selectedTaskObj.id || (selectedTaskObj.childId && j.childId === selectedTaskObj.childId)) ?? null
        : null

      const visibleHistory = showAllHistory ? [...validationHistory].reverse() : validationHistory.slice(-8).reverse()
      const hasActiveFilters = taskFilter !== 'all' || milestoneFilter !== 'all' || Boolean(searchQuery.trim())

      const renderTaskCard = task => {
        const integration = taskIntegrationBadge(task, t)
        const salvageInfo = taskSalvageInfo(task, t)
        const commit = shortCommit(task.integratedHead || task.gitSummary?.head)
        const secondary = taskSecondaryText(task, t)
        const tokenText = formatCompactTokens(sumTokenUsage(task.usage))
        const persona = formatPersonaBadge(task)
        const isSelected = selectedTaskId === task.id
        const isHighlighted = hoveredTaskId === task.id || Boolean(hoveredAssertionTaskIds?.has(task.id))
        const openDetail = () => {
          rescue.clear()
          setSelectedTaskId(cur => (cur === task.id ? null : task.id))
        }

        return h('li', {
          key: task.id,
          role: 'button',
          tabIndex: 0,
          className: 'mp-control mp-interactive-card',
          'data-mission-task-card': task.id,
          'data-selected': isSelected ? 'true' : undefined,
          'data-highlighted': isHighlighted ? 'true' : undefined,
          'aria-expanded': isSelected,
          style: S.taskCardInteractive,
          onClick: openDetail,
          onMouseEnter: () => setHoveredTaskId(task.id),
          onMouseLeave: () => setHoveredTaskId(cur => (cur === task.id ? null : cur)),
          onKeyDown: event => {
            if (event?.key === 'Enter' || event?.key === ' ') {
              event.preventDefault?.()
              openDetail()
            }
          },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: '12px' } }, `${task.id} — ${task.subject || ''}`),
            h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
              task.status === 'blocked' && task.blockInfo?.reasonCode
                ? h('span', {
                  style: { ...S.pill, ...S.pillWarn },
                  'data-mission-task-block-reason': String(task.blockInfo.reasonCode),
                }, blockReasonLabel(task.blockInfo.reasonCode, t))
                : null,
              h('span', { style: taskStatusStyle(task.status) }, taskStatusLabel(task.status, t)))),
          secondary
            ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, secondary)
            : null,
          h('div', { style: S.row },
            !shouldGroupByMilestone && task.milestoneId
              ? h('span', { style: S.pill }, String(task.milestoneId))
              : null,
            h('span', { style: S.pill }, String(task.mode || 'readonly')),
            persona
              ? h('span', {
                style: { ...S.pill, ...S.pillActive },
                title: persona.title,
                'data-mission-persona-badge': persona.slug || persona.label,
              }, persona.text)
              : null,
            task.route?.model
              ? h('span', {
                style: S.pill,
                title: `${task.route.provider || '?'}/${task.route.model}${task.route.reasoningEffort ? `@${task.route.reasoningEffort}` : ''}`,
              }, String(task.route.model))
              : null,
            task.workerName ? h('span', { style: S.pill }, `@${task.workerName}`) : null,
            task.branch ? h('span', { style: S.pill }, task.branch) : null,
            integration ? h('span', { style: integration.style, title: integration.title || '' }, integration.label) : null,
            salvageInfo
              ? h('span', {
                style: salvageInfo.isCleanSalvage ? { ...S.pill, ...S.pillSuccess } : { ...S.pill, ...S.pillWarn },
                'data-mission-task-salvageable': salvageInfo.isCleanSalvage ? 'clean' : 'partial',
                title: salvageInfo.changedFiles.length > 0 ? salvageInfo.changedFiles.join(', ') : salvageInfo.label,
              }, salvageInfo.label)
              : null,
            commit ? h('span', { style: S.pill, title: task.integratedHead || task.gitSummary?.head || '' }, t('board.commit', { sha: commit })) : null,
            h(ElapsedTime, { task, active: runningActive, style: S.pill }),
            tokenText ? h('span', { style: S.pill }, tokenText) : null,
            task.reportName
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                title: task.reportName,
                onClick: event => {
                  event?.stopPropagation?.()
                  handleOpenArtifact('report', task.reportName, tabInfo)
                },
              }, t('board.taskReport'))
              : null))
      }

      const renderTaskList = () => {
        if (filteredTasks.length === 0) {
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('board.noFilteredTasks')),
            hasActiveFilters
              ? h('div', { style: S.row },
                h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  onClick: () => {
                    setTaskFilter('all')
                    setMilestoneFilter('all')
                    setSearchQuery('')
                  },
                }, t('board.clearFilters')))
              : null)
        }
        if (!shouldGroupByMilestone) {
          return h('ul', { style: S.taskList }, ...filteredTasks.map(renderTaskCard))
        }
        const groups = milestones.map(ms => ({
          id: ms.id,
          label: t('board.milestoneTitle', { id: ms.id, title: ms.title || '' }),
          tasks: filteredTasks.filter(task => (task?.milestoneId || 'M1') === ms.id),
        }))
        const known = new Set(milestones.map(ms => ms.id))
        const extras = filteredTasks.filter(task => !known.has(task?.milestoneId || 'M1'))
        if (extras.length > 0) groups.push({ id: '_other', label: 'Other', tasks: extras })
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          ...groups.filter(g => g.tasks.length > 0).map(group => h('div', {
            key: `ms-grp-${group.id}`,
            'data-mission-milestone-group': group.id,
            style: { display: 'flex', flexDirection: 'column', gap: '6px' },
          },
            h('p', { style: { ...S.label, fontWeight: 600, margin: 0 } }, `${group.label} (${group.tasks.length})`),
            h('ul', { style: S.taskList }, ...group.tasks.map(renderTaskCard)))))
      }

      const KANBAN_COLUMNS = [
        { key: 'pending', dotColor: 'var(--dsw-alias-label-tertiary)' },
        { key: 'running', dotColor: 'var(--dsw-alias-state-business-primary)' },
        { key: 'problems', dotColor: 'var(--dsw-alias-state-error-primary)' },
        { key: 'done', dotColor: 'var(--dsw-alias-state-success-primary)' },
      ]

      const renderKanbanCard = (task, colKey) => {
        const persona = formatPersonaBadge(task)
        const integration = taskIntegrationBadge(task, t)
        const isSelected = selectedTaskId === task.id
        const isHighlighted = hoveredTaskId === task.id || Boolean(hoveredAssertionTaskIds?.has(task.id))
        const openDetail = () => {
          rescue.clear()
          setSelectedTaskId(cur => (cur === task.id ? null : task.id))
        }
        return h('li', {
          key: `kb-${task.id}`,
          role: 'button',
          tabIndex: 0,
          className: 'mp-control mp-interactive-card',
          'data-mission-kanban-card': task.id,
          'data-mission-task-card': task.id,
          'data-selected': isSelected ? 'true' : undefined,
          'data-highlighted': isHighlighted ? 'true' : undefined,
          'aria-expanded': isSelected,
          style: S.kanbanCard,
          onClick: openDetail,
          onMouseEnter: () => setHoveredTaskId(task.id),
          onMouseLeave: () => setHoveredTaskId(cur => (cur === task.id ? null : cur)),
          onKeyDown: event => {
            if (event?.key === 'Enter' || event?.key === ' ') {
              event.preventDefault?.()
              openDetail()
            }
          },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '4px', minWidth: 0 } },
            h('strong', { style: { fontSize: '11px', lineHeight: '15px', overflowWrap: 'anywhere' } }, `${task.id} — ${task.subject || ''}`),
            colKey === 'problems'
              ? h('span', { style: { ...taskStatusStyle(task.status), flexShrink: 0 } },
                task.status === 'blocked' && task.blockInfo?.reasonCode
                  ? blockReasonLabel(task.blockInfo.reasonCode, t)
                  : taskStatusLabel(task.status, t))
              : null),
          h('div', { style: { ...S.row, gap: '4px' } },
            task.milestoneId ? h('span', { style: S.pill }, String(task.milestoneId)) : null,
            h('span', { style: S.pill }, String(task.mode || 'readonly')),
            persona
              ? h('span', {
                style: { ...S.pill, ...S.pillActive },
                title: persona.title,
                'data-mission-persona-badge': persona.slug || persona.label,
              }, persona.text)
              : null,
            integration ? h('span', { style: integration.style, title: integration.title || '' }, integration.label) : null,
            task.workerName ? h('span', { style: S.pill }, `@${task.workerName}`) : null,
            h(ElapsedTime, { task, active: runningActive, style: S.pill })),
          (task.childId || task.reportName)
            ? h('div', { style: { ...S.row, gap: '4px' } },
              task.childId
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  'data-mission-kanban-chat': task.id,
                  onClick: event => {
                    event?.stopPropagation?.()
                    handleOpenSubagent(task.childId, 'one-shot')
                  },
                }, t('board.kanbanChat'))
                : null,
              task.reportName
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                  title: task.reportName,
                  onClick: event => {
                    event?.stopPropagation?.()
                    handleOpenArtifact('report', task.reportName, tabInfo)
                  },
                }, t('board.taskReport'))
                : null)
            : null)
      }

      const renderTaskKanban = () => {
        if (filteredTasks.length === 0) {
          return renderTaskList()
        }
        const cols = partitionKanbanTasks(filteredTasks)
        return h('div', { className: 'mp-kanban-board', 'data-mission-task-kanban': '' },
          ...KANBAN_COLUMNS.map(col => {
            const items = cols[col.key] || []
            return h('div', {
              key: col.key,
              className: 'mp-kanban-col',
              'data-mission-kanban-col': col.key,
            },
              h('div', { style: S.kanbanColHeader },
                h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0 } },
                  h('span', { style: { ...S.dot, background: col.dotColor } }),
                  h('span', { style: { fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t(`board.kanbanCol.${col.key}`))),
                h('span', { style: S.pill }, String(items.length))),
              items.length === 0
                ? h('p', { style: S.kanbanEmpty }, t('board.kanbanEmptyCol'))
                : h('ul', { className: 'mp-kanban-col-list' }, ...items.map(task => renderKanbanCard(task, col.key))))
          }))
      }

      const planTabLabel = Number.isInteger(mission.planVersion) && mission.planVersion > 0
        ? t('board.viewPlanVersion', { version: mission.planVersion })
        : t('board.viewPlan')

      return h('div', { style: S.boardShell, 'data-mission-board': 'active', 'data-mission-board-view': effectiveView, 'aria-busy': pending },
        h('div', { style: S.boardHeader },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
            h('p', { style: { ...S.title, minWidth: 0, overflowWrap: 'anywhere' } }, mission.title || t('board.title')),
            h('div', { style: S.row },
              h('div', { style: S.segmented, role: 'tablist', 'aria-label': t('board.title') },
                h('button', {
                  type: 'button',
                  role: 'tab',
                  className: 'mp-control',
                  'aria-selected': effectiveView === 'board',
                  'data-mission-board-view-tab': 'board',
                  style: effectiveView === 'board' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                  onClick: () => setActiveView('board'),
                }, t('board.viewBoard')),
                hasApprovedPlan
                  ? h('button', {
                    type: 'button',
                    role: 'tab',
                    className: 'mp-control',
                    'aria-selected': effectiveView === 'plan',
                    'data-mission-board-view-tab': 'plan',
                    style: effectiveView === 'plan' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                    onClick: () => {
                      setSelectedTaskId(null)
                      setActiveView('plan')
                    },
                  }, planTabLabel)
                  : null,
                h('button', {
                  type: 'button',
                  role: 'tab',
                  className: 'mp-control',
                  'aria-selected': effectiveView === 'models',
                  'data-mission-board-view-tab': 'models',
                  style: effectiveView === 'models' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                  onClick: () => {
                    setSelectedTaskId(null)
                    setActiveView('models')
                  },
                }, t('board.viewModels'))),
              ...renderWindowControls(),
              hasApprovedPlan
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  disabled: !sessionId && typeof onOpenArtifact !== 'function',
                  title: t('board.openPlanSplit'),
                  'aria-label': t('board.openPlanSplit'),
                  'data-mission-open-plan-split': '',
                  onClick: () => {
                    const versions = Array.isArray(mission.planVersions) ? mission.planVersions : []
                    const latestVersion = [...versions].sort((a, b) => Number(b?.version ?? 0) - Number(a?.version ?? 0))[0]
                    if (latestVersion?.artifactName) {
                      handleOpenArtifact('plan_version', latestVersion.artifactName, tabInfo)
                    } else {
                      handleOpenArtifact('plan', undefined, tabInfo)
                    }
                  },
                }, '↗')
                : null,
              h('span', { style: phasePillStyle(mission), role: 'status', 'aria-live': 'polite' }, missionPhaseText(mission, t)))),
          ...(effectiveView === 'cockpit' ? [] : [
          mission.objective
            ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, `${t('board.objective')}: ${mission.objective}`)
            : null,
          h('div', {
            className: 'mp-stepper',
            'data-mission-phase-stepper': '',
            role: 'list',
            'aria-label': t('board.stepperAria'),
          },
            ...phaseSteps.flatMap((step, idx) => {
              const stepStyle = step.state === 'done'
                ? { ...S.stepPill, ...S.stepPillDone }
                : step.state === 'active'
                  ? { ...S.stepPill, ...S.stepPillActive }
                  : step.state === 'paused'
                    ? { ...S.stepPill, ...S.stepPillWarn }
                    : step.state === 'blocked'
                      ? { ...S.stepPill, ...S.stepPillError }
                      : S.stepPill
              const stepLabel = step.state === 'done' ? `✓ ${t(`phase.${step.id}`)}` : t(`phase.${step.id}`)
              const node = h('span', {
                key: `step-${step.id}`,
                role: 'listitem',
                style: stepStyle,
                'data-mission-phase-step': step.id,
                'data-mission-phase-state': step.state,
                'aria-current': (step.state === 'active' || step.state === 'paused' || step.state === 'blocked') ? 'step' : undefined,
              }, stepLabel)
              return idx > 0
                ? [h('span', { key: `sep-${step.id}`, style: S.stepConnector, 'aria-hidden': 'true' }, '›'), node]
                : [node]
            })),
          taskProgress.total > 0
            ? h('div', {
              style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 },
              'data-mission-board-progress': '',
            },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
                h('span', null, t('board.progressSummary', { done: taskProgress.done, total: taskProgress.total, pct: taskProgress.pct })),
                (taskProgress.running > 0 || taskProgress.problems > 0)
                  ? h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                    taskProgress.running > 0
                      ? h('span', { style: { color: 'var(--dsw-alias-state-business-primary)', fontWeight: 500 } },
                        `${t('board.kanbanCol.running')}: ${taskProgress.running}`)
                      : null,
                    taskProgress.problems > 0
                      ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)', fontWeight: 500 } },
                        `${t('board.kanbanCol.problems')}: ${taskProgress.problems}`)
                      : null)
                  : null),
              h('div', {
                className: 'mp-progress-track',
                role: 'progressbar',
                'aria-valuenow': taskProgress.pct,
                'aria-valuemin': 0,
                'aria-valuemax': 100,
                'aria-label': t('board.progressAria', { pct: taskProgress.pct }),
              },
                taskProgress.donePct > 0
                  ? h('div', { 'data-mission-progress-seg': 'done', style: { ...S.progressSegDone, width: `${taskProgress.donePct}%` } })
                  : null,
                taskProgress.runningPct > 0
                  ? h('div', { 'data-mission-progress-seg': 'running', style: { ...S.progressSegRunning, width: `${taskProgress.runningPct}%` } })
                  : null,
                taskProgress.problemsPct > 0
                  ? h('div', { 'data-mission-progress-seg': 'problems', style: { ...S.progressSegProblem, width: `${taskProgress.problemsPct}%` } })
                  : null))
            : null,
          milestones.length > 0
            ? h('div', {
              className: 'mp-milestone-strip',
              'data-mission-milestone-strip': '',
              'aria-label': t('board.milestoneStripAria'),
            },
              ...milestones.map(ms => {
                const isSelected = milestoneFilter === ms.id
                const msDone = Number(ms.completed ?? 0)
                const msTotal = Number(ms.total ?? 0)
                const msDotColor = ms.status === 'validated'
                  ? 'var(--dsw-alias-state-success-primary)'
                  : ms.status === 'failed'
                    ? 'var(--dsw-alias-state-error-primary)'
                    : ms.status === 'active'
                      ? 'var(--dsw-alias-state-business-primary)'
                      : 'var(--dsw-alias-label-tertiary)'
                return h('button', {
                  key: `ms-chip-${ms.id}`,
                  type: 'button',
                  className: 'mp-control',
                  'data-mission-milestone-chip': ms.id,
                  'aria-pressed': isSelected,
                  title: t('board.milestoneChipTooltip', { id: ms.id, title: ms.title || '', done: msDone, total: msTotal }),
                  style: isSelected ? { ...S.milestoneChip, ...S.milestoneChipActive } : S.milestoneChip,
                  onClick: () => {
                    rescue.clear()
                    setMilestoneFilter(cur => (cur === ms.id ? 'all' : ms.id))
                  },
                },
                  h('span', { style: { ...S.dot, background: msDotColor } }),
                  h('span', null, `${ms.id} (${msDone}/${msTotal})`))
              }))
            : null,
          h('div', { style: S.row },
            h('span', { style: S.pill }, t('dock.tasks', { done, total })),
            blockedTasksCount > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn },
                'data-mission-board-blocked-tasks': String(blockedTasksCount),
              }, t('dock.blockedTasks', { count: blockedTasksCount }))
              : null,
            h('span', { style: S.pill }, t('dock.workers', { running: runningWorkers, max: maxWorkers })),
            runningValidators > 0
              ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('dock.validators', { running: runningValidators }))
              : null,
            runningResearch > 0
              ? h('span', { style: { ...S.pill, ...S.pillActive }, 'data-mission-board-research': String(runningResearch) }, t('dock.research', { running: runningResearch }))
              : null,
            runningCritics > 0
              ? h('span', { style: { ...S.pill, ...S.pillActive }, 'data-mission-board-critics': String(runningCritics) }, t('dock.critics', { running: runningCritics }))
              : null,
            stalledCount > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillError },
                role: 'alert',
                'data-mission-board-stalled': String(stalledCount),
              }, t('dock.stalledCount', { count: stalledCount }))
              : null,
            awaitingClarification
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn },
                role: 'status',
                'data-mission-board-clarification': '',
              }, t('dock.awaitingClarification'))
              : null,
            h('span', { style: S.pill, 'data-mission-board-budget-mode': val.dualLabel ? 'dual' : 'legacy', title: val.tooltip }, val.validationLabel),
            val.hasAttemptMismatch
              ? h('span', {
                style: { ...S.pill, ...val.attemptsTone },
                'data-mission-validation-attempts': '',
                title: val.tooltip,
              }, val.attemptsLabel)
              : null,
            repoMirror && (repoMirrorShortDir || repoMirror.error)
              ? (repoMirror.error
                ? h('span', {
                  style: { ...S.pill, ...S.pillError },
                  'data-mission-repo-mirror': 'error',
                  title: t('board.repoMirrorErrorTooltip', { mode: repoMirror.mode || 'on-approve', error: repoMirror.error }),
                }, repoMirrorShortDir ? `${repoMirrorShortDir} · ${t('board.repoMirrorError')}` : t('board.repoMirrorError'))
                : h('span', {
                  style: S.pill,
                  'data-mission-repo-mirror': 'active',
                  title: `${t('board.repoMirrorTooltip', { mode: repoMirror.mode || 'on-approve', dir: repoMirror.dir })}${repoMirrorSyncedAt ? ` · ${repoMirrorSyncedAt}` : ''}`,
                }, repoMirrorShortDir))
              : null),
          showBoardPlanningSummary
            ? h('div', { style: S.row, 'data-mission-board-planning-summary': '' },
              mission.deepPlanning
                ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('planView.planningModeDeep'))
                : h('span', { style: S.pill }, t('planView.planningModeAuto')),
              awaitingClarification
                ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('planView.interviewAwaiting'))
                : null,
              Number(boardPlanningStats?.clarificationsAsked ?? 0) > 0
                ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('planView.interviewAsked', { count: boardPlanningStats.clarificationsAsked }))
                : (!awaitingClarification && !boardClarificationStatus
                  ? h('span', { style: S.pill }, t('planView.interviewReady'))
                  : null),
              boardClarificationStatus
                ? h('span', { style: boardClarificationStatus === 'clarified' ? { ...S.pill, ...S.pillSuccess } : S.pill },
                  Object.prototype.hasOwnProperty.call(DICT_EN, `planView.interviewStatus.${boardClarificationStatus}`)
                    ? t(`planView.interviewStatus.${boardClarificationStatus}`)
                    : boardClarificationStatus)
                : null,
              boardAdvisoryRuns > 0
                ? h('span', {
                  style: S.pill,
                  'data-mission-advisor-runs': String(boardAdvisoryRuns),
                  'data-mission-critic-runs': String(boardAdvisoryRuns),
                }, t('planView.advisorRuns', { count: boardAdvisoryRuns }))
                : null,
              boardAdvisoryLoops > 0
                ? h('span', {
                  style: S.pill,
                  'data-mission-advisor-loops': String(boardAdvisoryLoops),
                }, t('planView.advisorLoops', { count: boardAdvisoryLoops }))
                : null,
              boardAdvisory?.verdict
                ? h('span', {
                  style: advisorVerdictStyle(boardAdvisory.verdict),
                  'data-mission-advisory-verdict': String(boardAdvisory.verdict),
                }, t('planView.advisorBadge', { verdict: String(boardAdvisory.verdict) }))
                : (boardAdvisoryRuns === 0
                  ? h('span', { style: S.pill }, t('planView.advisorStandby'))
                  : null),
              boardAdvisory && boardAdvisory.criticalFindings.length > 0
                ? h('span', { style: { ...S.pill, ...S.pillError } }, t('planView.advisorFindings', { count: boardAdvisory.criticalFindings.length }))
                : null,
              boardAdvisory && boardAdvisory.warnings.length > 0
                ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('planView.advisorWarnings', { count: boardAdvisory.warnings.length }))
                : null)
            : null,
          showBoardPlanningSummary
            ? h(PlanningDiagnosticsPanel, {
              ctx,
              sessionId,
              mission,
              onOpenArtifact: spec => handleOpenArtifact(spec.kind, spec.name, tabInfo),
              t,
            })
            : null,
          awaitingClarification
            ? h('p', { style: S.warnNotice, role: 'status', 'data-mission-board-clarification-banner': '' }, t('board.awaitingClarificationBanner'))
            : null,
          mission.stoppingUnconfirmed
            ? h('p', { style: S.warnNotice, role: 'alert' }, t('board.stoppingWarning'))
            : null,
          blockedText
            ? h('p', { style: S.warnNotice, role: 'alert', 'data-mission-board-blocked': '' }, t('board.blockedBanner', { reason: blockedText }))
            : null,
          mission.pendingReapproval
            ? h('p', { style: S.warnNotice, role: 'alert', 'data-mission-board-reapproval': '' }, t('board.pendingReapprovalBanner'))
            : null,
          keptCount > 0
            ? h('p', { style: S.warnNotice, role: 'status', 'aria-live': 'polite' }, t('board.keptWorktrees', { count: keptCount }))
            : null,
          h('div', { style: S.row },
            !isCompleted
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: pending,
                onClick: () => {
                  rescue.clear()
                  void run(mission.paused ? '/mission resume' : '/mission pause')
                },
              }, mission.paused ? t('dock.resume') : t('dock.pause'))
              : null,
            !isCompleted
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: pending,
                'aria-pressed': rescue.armed || undefined,
                onClick: () => { rescue.trigger(() => { void run('/mission rescue') }) },
              }, rescue.armed ? t('dock.rescueConfirm') : t('dock.rescue'))
              : null,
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
          ]),
          actionError ? h('p', { style: S.error, role: 'alert', 'data-mission-board-error': '' }, actionError) : null),
        h('div', { className: 'mp-board-body', style: S.boardBodyRow },
          effectiveView === 'cockpit'
            ? h(MissionControlView, {
              ctx,
              sessionId,
              useProjection,
              missionFace,
              sessions: resolvedSessions,
              liveActivity,
              embeddedInBoard: true,
              onRunCommand,
              onOpenArtifact: handleOpenArtifact,
              onOpenSubagent: handleOpenSubagent,
              onOpenBoard: () => setActiveView('board'),
              onOpenModels: () => setActiveView('models'),
              t,
            })
            : h('div', { style: S.boardScroll, 'data-mission-board-scroll': '' },
              effectiveView === 'models'
                ? h(MissionModelsPanel, { ctx, sessionId, mission, workspaceState, t })
                : effectiveView === 'plan'
                  ? h(FinalizedPlanView, {
                    ctx,
                    sessionId,
                    mission,
                    tabInfo,
                    onOpenArtifact: handleOpenArtifact,
                    onInspectTask: id => {
                      setActiveView('board')
                      setSelectedTaskId(id)
                    },
                    t,
                  })
                  : h('div', { style: S.boardInner },
                  renderEnvAlertBanner(),
                  isCompleted && mission.finalSummary
                  ? h('section', { style: S.section, 'data-mission-final-summary': '' },
                    h('p', { style: S.title }, t('board.finalSummaryHeading')),
                    renderMarkdownBlock({ text: mission.finalSummary, raw: false, t, preStyle: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', fontFamily: 'inherit', lineHeight: '1.6' } }))
                  : null,
                h(ActiveAgentsStrip, {
                  sessionId,
                  mission,
                  liveActivity,
                  tokenTotalFor,
                  tabInfo,
                  open: sectionsOpen.agents,
                  onToggle: () => toggleSection('agents'),
                  hoveredTaskId,
                  selectedTaskId,
                  onHoverTask: setHoveredTaskId,
                  onSelectTask: id => setSelectedTaskId(id),
                  onFilterMilestone: id => {
                    setMilestoneFilter(cur => (cur === id ? 'all' : id))
                    setSectionsOpen(cur => ({ ...cur, tasks: true }))
                  },
                  onOpenArtifact: handleOpenArtifact,
                  onOpenSubagent: handleOpenSubagent,
                  onRescue: handleRescue,
                  pending,
                  t,
                }),
                capabilityGrants.length > 0
                  ? h(BoardSection, {
                    id: 'capabilityGrants',
                    sessionId,
                    title: t('board.grantsHeading', { count: capabilityGrants.length }),
                    badge: h('span', { style: { ...S.pill, ...S.pillWarn } }, String(capabilityGrants.length)),
                    open: sectionsOpen.capabilityGrants,
                    onToggle: () => toggleSection('capabilityGrants'),
                  },
                    h('ul', { style: S.taskList, 'data-mission-capability-grants': '' },
                      ...[...capabilityGrants].reverse().map((grant, gIdx) => {
                        const addedGroups = Array.isArray(grant.addedToolGroups) ? grant.addedToolGroups.filter(Boolean) : []
                        const addedTools = Array.isArray(grant.addedTools) ? grant.addedTools.filter(Boolean) : []
                        const addedSkills = Array.isArray(grant.addedSkills) ? grant.addedSkills.filter(Boolean) : []
                        const grantTime = formatDateTime(grant.at, activeLocaleOf(ctx))
                        const isUser = grant.grantedBy === 'user'
                        return h('li', {
                          key: grant.id || `grant-${gIdx}`,
                          'data-mission-capability-grant': grant.id || String(gIdx),
                          style: S.taskCard,
                        },
                          h('div', { style: S.row },
                            h('span', {
                              style: isUser ? { ...S.pill, ...S.pillSuccess } : { ...S.pill, ...S.pillWarn },
                            }, isUser ? t('board.grantByUser') : t('board.grantByLead')),
                            grant.target
                              ? h('span', { style: S.pill }, t('board.grantTarget', { target: grant.target }))
                              : null,
                            grantTime ? h('span', { style: S.note }, grantTime) : null),
                          (addedGroups.length > 0 || addedTools.length > 0 || addedSkills.length > 0 || grant.personaSlug)
                            ? h('div', { style: S.row },
                              addedGroups.length > 0
                                ? [
                                    h('span', { key: 'gl', style: S.label }, `${t('board.grantGroups')}:`),
                                    ...addedGroups.map((g, i) => h('code', { key: `gg-${i}`, style: S.codeChip }, String(g))),
                                  ]
                                : null,
                              addedTools.length > 0
                                ? [
                                    h('span', { key: 'tl', style: S.label }, `${t('board.grantTools')}:`),
                                    ...addedTools.map((tool, i) => h('code', { key: `gt-${i}`, style: S.codeChip }, String(tool))),
                                  ]
                                : null,
                              addedSkills.length > 0
                                ? [
                                    h('span', { key: 'sl', style: S.label }, `${t('board.grantSkills')}:`),
                                    ...addedSkills.map((skill, i) => h('span', { key: `gs-${i}`, style: { ...S.pill, ...S.pillActive } }, String(skill))),
                                  ]
                                : null,
                              grant.personaSlug
                                ? [
                                    h('span', { key: 'pl', style: S.label }, `${t('board.grantPersona')}:`),
                                    h('span', { key: 'pv', style: { ...S.pill, ...S.pillActive } }, `🧩 ${grant.personaSlug}`),
                                  ]
                                : null)
                            : null,
                          grant.reason
                            ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(grant.reason))
                            : null)
                      })))
                  : null,
                h(BoardSection, {
                  id: 'milestones',
                  sessionId,
                  title: t('board.milestonesHeading', { count: milestones.length }),
                  badge: milestoneFilter !== 'all'
                    ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('board.milestoneFiltered', { id: milestoneFilter }))
                    : null,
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
                        const isFiltered = milestoneFilter === milestone.id
                        const toggleMsFilter = () => {
                          setMilestoneFilter(cur => (cur === milestone.id ? 'all' : milestone.id))
                        }
                        const msDone = Number(milestone.completed ?? 0)
                        const msTotal = Number(milestone.total ?? 0)
                        const msPct = msTotal > 0 ? Math.min(100, Math.round((msDone / msTotal) * 100)) : 0
                        const msScrutiny = milestone.scrutinyBudget && typeof milestone.scrutinyBudget === 'object' ? milestone.scrutinyBudget : null
                        const msUserTesting = milestone.userTestingBudget && typeof milestone.userTestingBudget === 'object' ? milestone.userTestingBudget : null
                        const msDualBudgetText = msScrutiny && msUserTesting && mission.validationMode !== 'single'
                          ? t('board.milestoneBudgetDual', {
                            sUsed: Math.max(Number(msScrutiny.attempts ?? 0), Number(msScrutiny.rounds ?? 0)),
                            sMax: Number(msScrutiny.max ?? msMaxAttempts ?? 3),
                            utUsed: Math.max(Number(msUserTesting.attempts ?? 0), Number(msUserTesting.rounds ?? 0)),
                            utMax: Number(msUserTesting.max ?? msMaxAttempts ?? 3),
                          })
                          : null
                        return h('li', {
                          key: milestone.id,
                          role: 'button',
                          tabIndex: 0,
                          className: 'mp-control mp-interactive-card',
                          'data-mission-milestone-card': milestone.id,
                          'data-selected': isFiltered ? 'true' : undefined,
                          style: S.taskCardInteractive,
                          onClick: toggleMsFilter,
                          onKeyDown: event => {
                            if (event?.key === 'Enter' || event?.key === ' ') {
                              event.preventDefault?.()
                              toggleMsFilter()
                            }
                          },
                        },
                          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                            h('strong', { style: { fontSize: '12px' }, title: milestone.title || '' },
                              t('board.milestoneTitle', { id: milestone.id, title: milestone.title || '' })),
                            h('span', { style: milestoneStatusStyle(milestone.status) },
                              t(milestone.status === 'validated' ? 'board.milestoneValidated' : milestone.status === 'failed' ? 'board.milestoneFailed' : milestone.status === 'active' ? 'board.milestoneActive' : 'board.milestonePending'))),
                          milestone.description
                            ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, milestone.description)
                            : null,
                          msTotal > 0
                            ? h('div', {
                              className: 'mp-progress-track mp-progress-track-thin',
                              'data-mission-milestone-progress': milestone.id,
                            },
                              msPct > 0
                                ? h('div', { style: { ...S.progressSegDone, width: `${msPct}%` } })
                                : null)
                            : null,
                          h('div', { style: S.row },
                            h('span', { style: S.pill }, t('board.milestoneTasks', { done: msDone, total: msTotal })),
                            msDualBudgetText
                              ? h('span', { style: S.pill, 'data-mission-milestone-budget': 'dual' }, msDualBudgetText)
                              : (typeof msMaxAttempts === 'number' && Number.isInteger(msMaxAttempts) && msMaxAttempts >= 1
                                ? h('span', { style: S.pill }, t('board.milestoneBudget', { attempts: msAttempts, max: msMaxAttempts }))
                                : null),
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
                      ...assertions.map(assertion => {
                        const highlighted = Boolean(
                          hoveredAssertionId === assertion.id
                          || (hoveredTaskId && tasks.some(tk => tk.id === hoveredTaskId && ((tk.assertionIds || []).includes(assertion.id) || (tk.fixForAssertions || []).includes(assertion.id)))),
                        )
                        return h('li', {
                          key: assertion.id,
                          className: 'mp-interactive-card',
                          'data-mission-assertion-card': assertion.id,
                          'data-highlighted': highlighted ? 'true' : undefined,
                          style: S.taskCard,
                          onMouseEnter: () => setHoveredAssertionId(assertion.id),
                          onMouseLeave: () => setHoveredAssertionId(cur => (cur === assertion.id ? null : cur)),
                        },
                          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                            h('strong', { style: { fontSize: '12px' } }, `${assertion.id} — ${assertion.description || ''}`),
                            h('span', { style: assertionStatusStyle(assertion.status) }, String(assertion.status || 'pending').toUpperCase())),
                          h('div', { style: S.row },
                            h('span', { style: S.pill }, `${assertion.milestoneId || 'M1'}`),
                            h('span', { style: S.pill }, String(assertion.verifier || 'both')),
                            assertion.required !== false ? h('span', { style: S.pill }, t('board.assertionRequired')) : null,
                            assertion.synthesized === true
                              ? h('span', {
                                style: { ...S.pill, ...S.pillWarn },
                                'data-mission-assertion-synthesized': assertion.id,
                              }, t('planView.assertionSynthesized'))
                              : null),
                          assertion.verifyHint
                            ? h('p', { style: S.note }, `${t('board.assertionVerifyHint')}: ${assertion.verifyHint}`)
                            : null,
                          assertion.evidence
                            ? h('p', { style: S.note }, `${t('board.assertionEvidence')}: ${assertion.evidence}`)
                            : null)
                      }))),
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
                      disabled: !sessionId && typeof onOpenArtifact !== 'function',
                      title: label,
                      'aria-label': label,
                      onClick: () => { handleOpenArtifact(kind, undefined, tabInfo) },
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
                          ['all', t('board.filterAll'), counts.all],
                          ['running', t('board.filterRunning'), counts.running],
                          ['pending', t('board.filterPending'), counts.pending],
                          ['done', t('board.filterDone'), counts.done],
                          ['problems', t('board.filterProblems'), counts.problems],
                        ].map(([key, label, count]) => h('button', {
                          key,
                          type: 'button',
                          className: 'mp-control',
                          'data-mission-task-filter': key,
                          'aria-pressed': taskFilter === key,
                          style: taskFilter === key ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
                          onClick: () => {
                            rescue.clear()
                            setTaskFilter(key)
                          },
                        }, `${label} (${count})`)),
                        h('button', {
                          type: 'button',
                          className: 'mp-control',
                          'data-mission-task-view-toggle': 'kanban',
                          'aria-pressed': taskViewMode === 'kanban',
                          'aria-label': t('board.viewKanbanAria'),
                          style: taskViewMode === 'kanban'
                            ? { ...S.buttonCompact, ...S.dockBtnAccent, marginLeft: 'auto' }
                            : { ...S.buttonCompact, marginLeft: 'auto' },
                          onClick: () => {
                            rescue.clear()
                            setTaskViewMode(cur => (cur === 'kanban' ? 'list' : 'kanban'))
                          },
                        }, t('board.viewKanban'))),
                      h('div', { style: S.row },
                        h('input', {
                          type: 'search',
                          className: 'mp-control',
                          'data-mission-task-search': '',
                          'aria-label': t('board.searchPlaceholder'),
                          placeholder: t('board.searchPlaceholder'),
                          style: S.searchInput,
                          value: searchQuery,
                          onChange: event => setSearchQuery(event?.target?.value ?? ''),
                        }),
                        milestones.length > 0 && taskViewMode === 'list'
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            'data-mission-group-milestone': '',
                            'aria-pressed': shouldGroupByMilestone,
                            style: shouldGroupByMilestone ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
                            onClick: () => setGroupByMilestone(!shouldGroupByMilestone),
                          }, t('board.groupByMilestone'))
                          : null),
                      milestones.length > 1
                        ? h('div', { style: S.row },
                          h('button', {
                            type: 'button',
                            className: 'mp-control',
                            'data-mission-milestone-filter': 'all',
                            'aria-pressed': milestoneFilter === 'all',
                            style: milestoneFilter === 'all' ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
                            onClick: () => setMilestoneFilter('all'),
                          }, t('board.filterMilestoneAll')),
                          ...milestones.map(ms => h('button', {
                            key: `msf-${ms.id}`,
                            type: 'button',
                            className: 'mp-control',
                            'data-mission-milestone-filter': ms.id,
                            'aria-pressed': milestoneFilter === ms.id,
                            style: milestoneFilter === ms.id ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
                            onClick: () => setMilestoneFilter(cur => (cur === ms.id ? 'all' : ms.id)),
                          }, ms.id)))
                        : null,
                      taskViewMode === 'kanban' ? renderTaskKanban() : renderTaskList())),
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
                            disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                            title: mission.lastValidation.reportName,
                            onClick: () => { handleOpenArtifact('report', mission.lastValidation.reportName, tabInfo) },
                          }, t('board.openVerdictReport'))
                          : null,
                        mission.lastValidation.childId
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            onClick: () => { handleOpenSubagent(mission.lastValidation.childId, 'one-shot') },
                          }, t('agents.inspectChat'))
                          : null,
                        mission.lastValidation.childIds?.scrutiny
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            onClick: () => { handleOpenSubagent(mission.lastValidation.childIds.scrutiny, 'one-shot') },
                          }, `${t('board.validator.scrutiny')} · ${t('agents.inspectChat')}`)
                          : null,
                        mission.lastValidation.childIds?.userTesting
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            onClick: () => { handleOpenSubagent(mission.lastValidation.childIds.userTesting, 'one-shot') },
                          }, `${t('board.validator.userTesting')} · ${t('agents.inspectChat')}`)
                          : null),
                      mission.scrutinyValidation || mission.userTestingValidation
                        ? (() => {
                          const sv = mission.scrutinyValidation && typeof mission.scrutinyValidation === 'object'
                            ? mission.scrutinyValidation
                            : null
                          const ut = mission.userTestingValidation && typeof mission.userTestingValidation === 'object'
                            ? mission.userTestingValidation
                            : null
                          const sChildId = sv?.childId || mission.lastValidation.childIds?.scrutiny || null
                          const utChildId = ut?.childId || mission.lastValidation.childIds?.userTesting || null
                          const sDur = formatWireDuration(sv?.durationMs)
                          const utDur = formatWireDuration(ut?.durationMs)
                          return h('div', { className: 'mp-dual-val-grid', 'data-mission-dual-validator-strip': '' },
                            h('div', { style: S.dualValCard, 'data-mission-dual-val-card': 'scrutiny' },
                              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                                h('span', { style: verdictPillStyle(sv?.verdict) },
                                  `${t('board.validator.scrutiny')}: ${sv?.verdict || t('board.validator.pending')}`),
                                sChildId
                                  ? h('button', {
                                    type: 'button',
                                    className: 'mp-control',
                                    style: S.buttonCompact,
                                    'data-mission-dual-val-chat': 'scrutiny',
                                    onClick: () => { handleOpenSubagent(sChildId, 'one-shot') },
                                  }, t('agents.inspectChat'))
                                  : null),
                              sv?.summary || sDur || sv?.validatorName
                                ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } },
                                  [sv?.validatorName ? `@${sv.validatorName}` : null, sDur, sv?.summary || null].filter(Boolean).join(' · '))
                                : h('p', { style: S.note }, t('board.dualValPending'))),
                            h('div', { style: S.dualValCard, 'data-mission-dual-val-card': 'user_testing' },
                              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                                h('span', { style: verdictPillStyle(ut?.verdict) },
                                  `${t('board.validator.userTesting')}: ${ut?.verdict || (ut?.skipped ? t('board.validator.skipped') : t('board.validator.pending'))}`),
                                utChildId
                                  ? h('button', {
                                    type: 'button',
                                    className: 'mp-control',
                                    style: S.buttonCompact,
                                    'data-mission-dual-val-chat': 'user_testing',
                                    onClick: () => { handleOpenSubagent(utChildId, 'one-shot') },
                                  }, t('agents.inspectChat'))
                                  : null),
                              ut?.skipped
                                ? h('p', { style: S.note }, t('board.dualValSkipped'))
                                : (ut?.summary || utDur || ut?.validatorName
                                  ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } },
                                    [ut?.validatorName ? `@${ut.validatorName}` : null, utDur, ut?.summary || null].filter(Boolean).join(' · '))
                                  : h('p', { style: S.note }, t('board.dualValPending')))))
                        })()
                        : null,
                      sameModelWarn
                        ? h('p', {
                          style: { ...S.warnNotice, padding: '6px 8px', fontSize: '11px' },
                          role: 'alert',
                          title: sameModelWarn.title,
                          'data-mission-validation-same-model': 'true',
                        }, `⚠ ${sameModelWarn.label}`)
                        : null,
                      mission.lastValidation.summary
                        ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, mission.lastValidation.summary)
                        : null,
                      hostGate
                        ? h('div', {
                          style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2)' },
                          'data-mission-validation-host-gate': String(hostGate.status || ''),
                        },
                          h('div', { style: S.row },
                            h('span', { style: { ...S.label, fontWeight: 600 } }, t('board.hostGateHeading')),
                            hostGate.status
                              ? h('span', {
                                style: hostGate.status === 'pass'
                                  ? { ...S.pill, ...S.pillSuccess }
                                  : (hostGate.status === 'fail' || hostGate.status === 'error'
                                    ? { ...S.pill, ...S.pillError }
                                    : S.pill),
                              }, Object.prototype.hasOwnProperty.call(DICT_EN, `board.hostGateStatus.${hostGate.status}`)
                                ? t(`board.hostGateStatus.${hostGate.status}`)
                                : String(hostGate.status).toUpperCase())
                              : null,
                            hostGate.source ? h('span', { style: S.pill }, String(hostGate.source)) : null,
                            Number.isFinite(hostGate.durationMs)
                              ? h('span', { style: S.pill }, formatWireDuration(hostGate.durationMs))
                              : null,
                            hostGate.reportName
                              ? h('button', {
                                type: 'button',
                                className: 'mp-control',
                                style: S.buttonCompact,
                                disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                                'data-mission-host-gate-log': hostGate.reportName,
                                onClick: () => { handleOpenArtifact('report', hostGate.reportName, tabInfo) },
                              }, t('board.hostGateOpenLog'))
                              : null),
                          hostGate.summary
                            ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(hostGate.summary))
                            : null,
                          Array.isArray(hostGate.failedCommands) && hostGate.failedCommands.length > 0
                            ? h('div', { style: S.row },
                              h('span', { style: S.error }, `${t('board.hostGateFailedCommands')}:`),
                              ...hostGate.failedCommands.map((cmd, idx) => h('code', {
                                key: `hg-fail-${idx}`,
                                style: { ...S.codeChip, borderColor: 'var(--dsw-alias-state-error-primary)' },
                              }, String(cmd))))
                            : null,
                          Array.isArray(hostGate.commands) && hostGate.commands.length > 0
                            ? h('div', { style: S.row },
                              h('span', { style: S.note }, `${t('board.hostGateCommands')}:`),
                              ...hostGate.commands.map((cmd, idx) => {
                                const cmdLabel = typeof cmd === 'string'
                                  ? cmd
                                  : `${cmd?.command || ''}${Number.isInteger(cmd?.exitCode) ? ` (exit ${cmd.exitCode})` : ''}`
                                return cmdLabel
                                  ? h('code', { key: `hg-cmd-${idx}`, style: S.codeChip }, cmdLabel)
                                  : null
                              }))
                            : null)
                        : null,
                      scopeDriftWarning
                        ? h('div', {
                          role: 'alert',
                          style: { ...S.warnNotice, padding: '6px 8px', fontSize: '11px', display: 'flex', flexDirection: 'column', gap: '2px' },
                          'data-mission-validation-scope-drift': 'true',
                        },
                          h('span', null, `⚠ ${t('board.validationScopeDrift')}`),
                          ...scopeDriftReasons.map((reason, idx) => h('span', {
                            key: `sdr-${idx}`,
                            style: { ...S.note, overflowWrap: 'anywhere' },
                          }, `• ${reason}`)))
                        : null,
                      validationFindings.length > 0
                        ? h('div', {
                          style: { display: 'flex', flexDirection: 'column', gap: '4px' },
                          'data-mission-validation-findings': String(validationFindings.length),
                        },
                          h('span', { style: { ...S.label, fontWeight: 600 } }, t('board.validationFindings', { count: validationFindings.length })),
                          ...validationFindings.map((finding, idx) => {
                            const sev = String(finding.severity || 'P2_EDGE_NOTE')
                            const sevText = Object.prototype.hasOwnProperty.call(DICT_EN, `board.findingSeverity.${sev}`)
                              ? t(`board.findingSeverity.${sev}`)
                              : sev
                            const fileLoc = finding.fileLine
                              || (finding.file ? (finding.line ? `${finding.file}:${finding.line}` : String(finding.file)) : '')
                            const msg = finding.message || finding.summary || finding.detail || ''
                            return h('div', {
                              key: `vf-${finding.id || idx}`,
                              style: { display: 'flex', alignItems: 'flex-start', gap: '6px', flexWrap: 'wrap' },
                            },
                              h('span', { style: findingSeverityStyle(sev), 'data-mission-finding-severity': sev }, sevText),
                              finding.assertionId ? h('span', { style: S.pill }, String(finding.assertionId)) : null,
                              fileLoc ? h('code', { style: S.codeChip }, String(fileLoc)) : null,
                              msg ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(msg)) : null)
                          }))
                        : null,
                      renderBlockerLedger('bl'),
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
                        : null,
                      lastAssertionResults.length > 0
                        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' }, 'aria-label': t('board.validationAssertionResults') },
                          ...lastAssertionResults.map((ar, idx) => h('div', { key: `lar-${ar.id || idx}`, style: S.row },
                            h('span', { style: assertionStatusStyle(ar.status) }, `${ar.id || '?'} · ${String(ar.status || 'pending').toUpperCase()}`),
                            ar.evidence ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } }, ar.evidence) : null)))
                        : null,
                      adversarialChecks.length > 0
                        ? h('div', {
                          style: { display: 'flex', flexDirection: 'column', gap: '3px' },
                          'data-mission-validation-adversarial-checks': String(adversarialChecks.length),
                        },
                          h('span', { style: { ...S.label, fontWeight: 600 } }, `${t('board.validationAdversarialChecks')} (${adversarialChecks.length})`),
                          h('ul', {
                            style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '3px' },
                            'aria-label': t('board.validationAdversarialChecks'),
                          },
                            ...adversarialChecks.map((item, idx) => h('li', {
                              key: `adv-${idx}`,
                              style: { ...S.note, overflowWrap: 'anywhere', wordBreak: 'break-word' },
                            }, `• ${item}`))))
                        : null)
                    : (renderBlockerLedger('bl-top') || h('p', { style: S.note }, t('board.noValidation')))),
                h(BoardSection, {
                  id: 'validationHistory',
                  sessionId,
                  title: t('board.validationHistoryHeading', { count: validationHistory.length }),
                  open: sectionsOpen.validationHistory,
                  onToggle: () => toggleSection('validationHistory'),
                },
                  validationHistory.length === 0
                    ? h('p', { style: S.note }, t('board.noValidationHistory'))
                    : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                      validationHistory.length > 8
                        ? h('div', { style: S.row },
                          h('span', { style: S.note }, t('board.validationHistoryShowing', { shown: visibleHistory.length, total: validationHistory.length })),
                          h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            'data-mission-history-expand': '',
                            onClick: () => setShowAllHistory(v => !v),
                          }, showAllHistory ? t('board.validationHistoryShowLess') : t('board.validationHistoryShowAll', { total: validationHistory.length })))
                        : null,
                      ...visibleHistory.map((item, index) => {
                        const duration = formatWireDuration(item.durationMs)
                        const sha = shortCommit(item.headSha)
                        const routeLabel = formatRouteLabel(item.route)
                        return h('div', { key: `${item.kind}-${item.round}-${item.attempt}-${index}`, style: S.row, title: item.summary || '' },
                          h('span', { style: verdictPillStyle(item.verdict) }, String(item.verdict || '—')),
                          h('span', { style: S.pill }, String(item.kind || 'validator')),
                          item.milestoneId ? h('span', { style: S.pill }, String(item.milestoneId)) : null,
                          h('span', { style: S.pill }, t('board.validationMeta', { round: item.round ?? '—', attempt: item.attempt ?? '—' })),
                          routeLabel ? h('span', { style: S.pill, title: routeLabel }, routeLabel) : null,
                          sha ? h('span', { style: S.pill }, sha) : null,
                          duration ? h('span', { style: S.pill }, duration) : null,
                          item.childId
                            ? h('button', {
                              type: 'button',
                              className: 'mp-control',
                              style: S.buttonCompact,
                              onClick: () => { handleOpenSubagent(item.childId, 'one-shot') },
                            }, t('agents.inspectChat'))
                            : null,
                          item.reportName
                            ? h('button', {
                              type: 'button',
                              className: 'mp-control',
                              style: S.buttonCompact,
                              disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                              title: item.reportName,
                              onClick: () => { handleOpenArtifact('report', item.reportName, tabInfo) },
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
                  : null)),
          effectiveView === 'board' && selectedTaskObj
            ? h(TaskDetailDrawer, {
              sessionId,
              mission,
              task: selectedTaskObj,
              liveJob: selectedTaskLiveJob,
              tokenTotalFor,
              tabInfo,
              onClose: () => setSelectedTaskId(null),
              onSelectTask: id => setSelectedTaskId(id),
              onFilterMilestone: id => setMilestoneFilter(id),
              onOpenArtifact: handleOpenArtifact,
              onOpenSubagent: handleOpenSubagent,
              onRescue: handleRescue,
              pending,
              t,
            })
            : null))
    }

    function MissionBoardTabTitle({ ctx, sessionId: propSessionId, useProjection, missionFace, sessions, t: propT }) {
      const t = useMissionT(ctx, propT)
      const sessionId = useActiveSessionId(ctx, propSessionId)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      if (!mission) return h('span', null, t('board.title'))
      const { done, total } = missionTaskStats(mission)
      return h('span', null, t('board.tabTitle', { done, total }))
    }

    const TOPO_WIDTH = 920
    const TOPO_CONTENT_TOP = 42
    const TOPO_COL1_X = 20
    const TOPO_COL1_W = 184
    const TOPO_COL2_X = 256
    const TOPO_COL2_W = 232
    const TOPO_COL3_X = 538
    const TOPO_COL3_W = 160
    const TOPO_COL4_X = 746
    const TOPO_COL4_W = 154
    const TOPO_AGENT_H = 62
    const TOPO_AGENT_GAP = 12
    const TOPO_HUB_H = 124
    const TOPO_VAL_H = 74
    const TOPO_VAL_GAP = 24
    const TOPO_RECENT_EVENT_PULSE_MS = 15_000
    const TOPO_MAX_EXEC_NODES = 6
    const TOPO_WRAPUP_RING_R = 9
    const TOPO_WRAPUP_RING_C = 2 * Math.PI * TOPO_WRAPUP_RING_R

    const TOPO_ADVISOR_ROLES = new Set(['planning_advisor', 'plan_advisor', 'advise', 'planning_critic'])
    const TOPO_PLANNING_SCOUTS = Object.freeze([
      Object.freeze({ role: 'codebase_scout', titleKey: 'cockpit.topology.scoutCodebase', fallback: 'Codebase Scout' }),
      Object.freeze({ role: 'web_researcher', titleKey: 'cockpit.topology.scoutWeb', fallback: 'Web Researcher' }),
      Object.freeze({ role: 'capability_curator', titleKey: 'cockpit.topology.scoutCapabilities', fallback: 'Capability Curator' }),
    ])

    function topoT(t, key, params, fallback) {
      if (typeof t === 'function') {
        const value = t(key, params)
        if (typeof value === 'string' && value && value !== key) return value
      }
      return interpolate(fallback, params)
    }

    function clipTopoText(raw, maxLen) {
      const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
      if (!text) return ''
      if (text.length <= maxLen) return text
      return `${text.slice(0, Math.max(1, maxLen - 1))}…`
    }

    function formatTopoBranch(rawBranch, maxLen = 22) {
      const text = String(rawBranch ?? '').trim()
      if (!text) return ''
      if (text.length <= maxLen) return text
      const parts = text.split('/').filter(Boolean)
      if (parts.length >= 2) {
        const tail = parts[parts.length - 1]
        const head = parts[0]
        const compact = `${head}/…/${tail}`
        if (compact.length <= maxLen) return compact
        return clipTopoText(`…/${tail}`, maxLen)
      }
      return clipTopoText(text, maxLen)
    }

    function formatTopoModel(route) {
      if (!route) return null
      if (typeof route === 'string') return clipTopoText(route, 24) || null
      if (typeof route === 'object') {
        const model = String(route.model ?? '').trim()
        const provider = String(route.provider ?? '').trim()
        if (model) return clipTopoText(model, 24)
        if (provider) return clipTopoText(provider, 24)
      }
      return null
    }

    function formatTopoToolBadge(currentTool) {
      const name = typeof currentTool === 'string'
        ? currentTool.trim()
        : (typeof currentTool?.name === 'string' ? currentTool.name.trim() : '')
      if (!name) return null
      const lower = name.toLowerCase()
      let icon = '⚙️'
      if (lower === 'bash' || lower === 'pwsh' || lower.includes('shell') || lower.includes('bash') || lower.includes('pwsh')) {
        icon = '💻'
      } else if (lower.includes('edit') || lower.includes('write') || lower.includes('patch') || lower.includes('apply')) {
        icon = '🛠️'
      } else if (lower.includes('read') || lower.includes('grep') || lower.includes('glob') || lower.includes('find') || lower.includes('search') || lower === 'ls' || lower === 'view') {
        icon = '🔍'
      } else if (lower.includes('web') || lower.includes('fetch') || lower.includes('http')) {
        icon = '🌐'
      } else if (lower === 'structured_output') {
        icon = '📋'
      }
      return `${icon} ${clipTopoText(name, 14)}`
    }

    function computeTopoWrapUp(job, mission, nowMs) {
      if (!job || typeof job !== 'object') return { progress: null, remainingMs: null }
      const state = job.state || 'running'
      if (state !== 'running') return { progress: null, remainingMs: null }
      const deadlineMs = Number(job.deadlineMs)
      const startedAt = Number(job.startedAt)
      if (!Number.isFinite(deadlineMs) || deadlineMs <= 0 || !Number.isFinite(startedAt) || startedAt <= 0) {
        return { progress: null, remainingMs: null }
      }
      const deadlineAt = startedAt + deadlineMs
      const remainingMs = Math.max(0, deadlineAt - nowMs)
      const defaultLead = Number(DEFAULTS?.workerSoftWrapUpLeadMs) || 240_000
      const rawLead = Number(mission?.workerSoftWrapUpLeadMs)
      const configuredLead = Number.isFinite(rawLead) && rawLead > 0 ? rawLead : defaultLead
      const windowMs = deadlineMs > configuredLead
        ? configuredLead
        : Math.max(30_000, Math.round(deadlineMs * 0.35))
      if (remainingMs > windowMs) {
        return { progress: null, remainingMs }
      }
      const elapsedInWindow = Math.max(0, windowMs - remainingMs)
      const progress = Math.min(1, Math.max(0.02, Math.round((elapsedInWindow / windowMs) * 1000) / 1000))
      return { progress, remainingMs }
    }

    function deriveJobHealth(job, wrapUpProgress, hasWrapUpEvent = false) {
      if (!job || typeof job !== 'object') return 'idle'
      const state = String(job.state || 'running')
      if (job.stallState === 'stalled' || state === 'stalled') return 'stalled'
      if (state === 'failed' || state === 'error' || state === 'timeout') return 'error'
      if (job.stallState === 'warning' || state === 'stopping-unconfirmed' || state === 'stopping' || state === 'retrying' || state === 'blocked') {
        return 'warn'
      }
      if (state === 'running') {
        if (wrapUpProgress !== null || hasWrapUpEvent) return 'wrapup'
        return 'active'
      }
      if (state === 'completed' || state === 'settled') return 'done'
      return 'idle'
    }

    function deriveVerdictHealth(verdict) {
      if (verdict === 'PASS' || verdict === 'PASS_WITH_NOTES' || verdict === 'APPROVE' || verdict === 'APPROVE_WITH_NOTES') {
        return 'done'
      }
      if (verdict === 'RETRY' || verdict === 'REVISE') return 'warn'
      if (verdict === 'ERROR' || verdict === 'FAIL') return 'error'
      return 'idle'
    }

    function deriveTaskHealth(task) {
      if (!task || typeof task !== 'object') return 'idle'
      if (task.status === 'in_progress') return 'active'
      if (task.status === 'failed' || task.integrationStatus === 'failed' || task.integrationStatus === 'out_of_scope') return 'error'
      if (task.status === 'blocked' || task.integrationStatus === 'conflict') return 'warn'
      if (task.status === 'completed') return 'done'
      return 'idle'
    }

    function healthToTone(health) {
      if (health === 'stalled' || health === 'error') return 'error'
      if (health === 'wrapup' || health === 'warn') return 'warn'
      if (health === 'active') return 'active'
      if (health === 'done') return 'done'
      return 'idle'
    }

    function topoToneColors(tone) {
      if (tone === 'error') {
        return {
          stroke: 'var(--dsw-alias-state-error-primary)',
          fill: 'var(--dsw-alias-state-error-primary)',
          fillOpacity: 0.1,
          pillBg: 'var(--dsw-alias-state-error-primary)',
          pillBgOpacity: 0.14,
          pillText: 'var(--dsw-alias-state-error-primary)',
          dot: 'var(--dsw-alias-state-error-primary)',
        }
      }
      if (tone === 'warn') {
        return {
          stroke: 'var(--dsw-alias-state-warn-label)',
          fill: 'var(--dsw-alias-state-warn-tertiary)',
          fillOpacity: 0.65,
          pillBg: 'var(--dsw-alias-state-warn-tertiary)',
          pillBgOpacity: 1,
          pillText: 'var(--dsw-alias-state-warn-label)',
          dot: 'var(--dsw-alias-state-warn-label)',
        }
      }
      if (tone === 'active') {
        return {
          stroke: 'var(--dsw-alias-state-business-primary)',
          fill: 'var(--dsw-alias-state-business-tertiary)',
          fillOpacity: 0.45,
          pillBg: 'var(--dsw-alias-state-business-tertiary)',
          pillBgOpacity: 1,
          pillText: 'var(--dsw-alias-state-business-primary)',
          dot: 'var(--dsw-alias-state-business-primary)',
        }
      }
      if (tone === 'done') {
        return {
          stroke: 'var(--dsw-alias-state-success-primary)',
          fill: 'var(--dsw-alias-state-success-tertiary)',
          fillOpacity: 0.4,
          pillBg: 'var(--dsw-alias-state-success-tertiary)',
          pillBgOpacity: 1,
          pillText: 'var(--dsw-alias-state-success-primary)',
          dot: 'var(--dsw-alias-state-success-primary)',
        }
      }
      return {
        stroke: 'var(--dsw-alias-border-l2)',
        fill: 'var(--dsw-alias-bg-layer-2)',
        fillOpacity: 1,
        pillBg: 'var(--dsw-alias-bg-layer-3)',
        pillBgOpacity: 1,
        pillText: 'var(--dsw-alias-label-secondary)',
        dot: 'var(--dsw-alias-label-tertiary)',
      }
    }

    function topoCubicHorizontalPath(x1, y1, x2, y2) {
      const dx = Math.max(24, Math.round(Math.abs(x2 - x1) * 0.5))
      return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
    }

    function topoVerticalPath(x1, y1, x2, y2) {
      return `M ${x1} ${y1} L ${x2} ${y2}`
    }

    function topoReturnBusPath(fromX, fromY, toX, toY, channelY) {
      const r = 12
      const yMid = Math.max(channelY, fromY + 18, toY + 18)
      return [
        `M ${fromX} ${fromY}`,
        `L ${fromX} ${yMid - r}`,
        `Q ${fromX} ${yMid}, ${fromX - r} ${yMid}`,
        `L ${toX + r} ${yMid}`,
        `Q ${toX} ${yMid}, ${toX} ${yMid - r}`,
        `L ${toX} ${toY}`,
      ].join(' ')
    }

    function normalizeRecentEvents(liveActivity) {
      const raw = Array.isArray(liveActivity?.recentEvents) ? liveActivity.recentEvents : []
      return raw
        .filter(item => item && typeof item === 'object')
        .map((item, idx) => ({
          id: item.id || `evt-${idx}-${item.at ?? 0}`,
          at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
          kind: String(item.kind || 'event'),
          from: item.from ? String(item.from) : null,
          to: item.to ? String(item.to) : null,
          label: typeof item.label === 'string' ? item.label : '',
          status: item.status ? String(item.status) : null,
          taskId: item.taskId ? String(item.taskId) : null,
          milestoneId: item.milestoneId ? String(item.milestoneId) : null,
          childId: item.childId ? String(item.childId) : null,
        }))
    }

    function matchesEventEndpoint(rawEndpoint, node) {
      if (!rawEndpoint || !node) return false
      const norm = String(rawEndpoint).toLowerCase().replace(/[^a-z0-9_-]/g, '')
      if (!norm) return false
      const idNorm = String(node.id || '').toLowerCase().replace(/[^a-z0-9_-]/g, '')
      if (norm === idNorm) return true
      if (node.taskId && norm === String(node.taskId).toLowerCase().replace(/[^a-z0-9_-]/g, '')) return true
      if (node.childId && norm === String(node.childId).toLowerCase().replace(/[^a-z0-9_-]/g, '')) return true
      if (node.kind === 'lead' && (norm === 'lead' || norm.includes('lead') || norm.includes('architect'))) return true
      if (node.kind === 'integration' && (norm === 'integration' || norm.includes('integrat'))) return true
      if (node.kind === 'plan_review' && (norm.includes('review') || norm.includes('plan'))) return true
      if (node.kind === 'host_gate' && (norm.includes('host_gate') || norm.includes('hostgate') || norm === 'gate')) return true
      if (node.kind === 'scrutiny' && (norm.includes('scrutiny') || norm === 'validator')) return true
      if (node.kind === 'user_testing' && (norm.includes('user_testing') || norm.includes('usertesting'))) return true
      if (node.kind === 'advisor' && (norm.includes('advisor') || norm.includes('critic') || norm === 'advise')) return true
      if (node.kind === 'research' && node.researchRole && norm.includes(node.researchRole.toLowerCase())) return true
      if (node.kind === 'research' && norm === 'research') return true
      if ((node.kind === 'worker' || node.kind === 'task') && node.workerName) {
        const wNorm = String(node.workerName).toLowerCase().replace(/[^a-z0-9_-]/g, '')
        if (wNorm && (norm === wNorm || norm.includes(wNorm))) return true
      }
      return false
    }

    function isEdgeMatchedByFreshEvent(edge, fromNode, toNode, freshEvents) {
      if (!Array.isArray(freshEvents) || freshEvents.length === 0) return false
      for (const ev of freshEvents) {
        const kind = ev.kind
        const entityMatch = Boolean(
          (edge.taskId && ev.taskId && edge.taskId === ev.taskId)
          || (edge.childId && ev.childId && edge.childId === ev.childId),
        )
        const endpointMatch = matchesEventEndpoint(ev.from, fromNode) && matchesEventEndpoint(ev.to, toNode)
        if (endpointMatch) return true

        if (edge.kind === 'dispatch') {
          if ((kind === 'dispatch' || kind === 'wrapup' || kind === 'stall' || kind === 'escalation' || kind === 'guard_denial')
            && (entityMatch || matchesEventEndpoint(ev.to, toNode) || matchesEventEndpoint(ev.from, toNode))) {
            return true
          }
          if (kind === 'advisory' && toNode?.kind === 'advisor') return true
        } else if (edge.kind === 'integrate') {
          if ((kind === 'worker_complete' || kind === 'integration')
            && (entityMatch || matchesEventEndpoint(ev.from, fromNode))) {
            return true
          }
          if (kind === 'integration' && !ev.taskId && !ev.childId && fromNode?.isRunning) {
            return true
          }
        } else if (edge.kind === 'review') {
          if (kind === 'advisory' && fromNode?.kind === 'advisor') return true
          if (kind === 'worker_complete' && (entityMatch || matchesEventEndpoint(ev.from, fromNode))) return true
        } else if (edge.kind === 'validate_entry') {
          if (kind === 'validation_start' || kind === 'integration') return true
        } else if (edge.kind === 'validation_chain') {
          if (kind === 'validation_start' && (!ev.to || String(ev.to).toLowerCase().includes('scrutiny') || String(ev.to).toLowerCase().includes('validator'))) {
            return true
          }
          if (kind === 'validation_handoff' && matchesEventEndpoint(ev.from, fromNode)) return true
        } else if (edge.kind === 'validation_handoff') {
          if (kind === 'validation_handoff') return true
          if (kind === 'validation_start' && String(ev.to || '').toLowerCase().includes('user')) return true
        } else if (edge.kind === 'feedback') {
          if (kind === 'validation_verdict' || kind === 'wake' || kind === 'escalation') return true
          if (kind === 'advisory' && fromNode?.kind === 'plan_review') return true
        }
      }
      return false
    }

    function prioritizeExecutionNodes(activeJobs, tasks) {
      const workerJobs = activeJobs.filter(job => {
        const role = String(job?.role || 'worker')
        return role !== 'validator' && role !== 'research' && !TOPO_ADVISOR_ROLES.has(role)
      })
      const taskById = new Map()
      for (const task of tasks) {
        if (task?.id) taskById.set(task.id, task)
      }

      const representedTaskIds = new Set()
      const entries = []
      for (let i = 0; i < workerJobs.length; i++) {
        const job = workerJobs[i]
        const task = job.taskId ? taskById.get(job.taskId) ?? null : null
        if (task?.id) representedTaskIds.add(task.id)
        entries.push({ job, task, priority: 0, idx: i })
      }

      const remainingTasks = tasks
        .filter(task => task && task.id && !representedTaskIds.has(task.id))
        .map((task, idx) => {
          let priority = 4
          if (task.status === 'in_progress') priority = 1
          else if (isProblemTask(task)) priority = 2
          else if (task.status === 'completed') priority = 3
          const recency = Math.max(
            Number.isFinite(Number(task.finishedAt)) ? Number(task.finishedAt) : 0,
            Number.isFinite(Number(task.startedAt)) ? Number(task.startedAt) : 0,
          )
          return { job: null, task, priority, recency, idx }
        })

      remainingTasks.sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority
        if (a.priority === 3) {
          if (b.recency !== a.recency) return b.recency - a.recency
          return b.idx - a.idx
        }
        return a.idx - b.idx
      })

      const targetCount = Math.max(entries.length, TOPO_MAX_EXEC_NODES)
      for (const item of remainingTasks) {
        if (entries.length >= targetCount) break
        entries.push(item)
      }
      return entries
    }

    function buildMissionTopologyModel(mission, liveActivity, nowMs = Date.now()) {
      const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
      const phase = typeof mission?.phase === 'string' && mission.phase ? mission.phase : 'planning'
      const isPlanning = phase === 'planning'
      const activeJobs = mergeActiveJobs(mission, liveActivity)
      const recentJobs = Array.isArray(mission?.recentJobs) ? mission.recentJobs : []
      const tasks = Array.isArray(mission?.tasks) ? mission.tasks : []
      const recentEvents = normalizeRecentEvents(liveActivity)
      const freshEvents = recentEvents.filter(ev => ev.at > 0 && (ts - ev.at) <= TOPO_RECENT_EVENT_PULSE_MS && (ts - ev.at) >= -5_000)
      const awaitingClarification = isAwaitingClarification(mission, liveActivity)
      const blockedText = blockedReasonText(mission)
      const advisoryView = resolveAdvisoryView(mission)
      const validationHistory = Array.isArray(mission?.validationHistory) ? mission.validationHistory : []
      const isSingleMode = mission?.validationMode === 'single'

      const hasWrapUpEventFor = (job, task) => freshEvents.some(ev => (
        ev.kind === 'wrapup'
        && ((job?.childId && ev.childId === job.childId) || (task?.id && ev.taskId === task.id) || (job?.taskId && ev.taskId === job.taskId))
      ))

      // 1. Build Column 2 entries (phase-adaptive).
      const col2Raw = []
      if (isPlanning) {
        const usedJobKeys = new Set()
        const keyOf = j => j?.runId || j?.childId || j?.name || null
        for (const scout of TOPO_PLANNING_SCOUTS) {
          const active = activeJobs.find(j => j.role === 'research' && j.researchRole === scout.role) ?? null
          const recent = !active
            ? [...recentJobs].reverse().find(j => j.role === 'research' && j.researchRole === scout.role) ?? null
            : null
          if (active && keyOf(active)) usedJobKeys.add(keyOf(active))
          const job = active || recent
          const wrap = active ? computeTopoWrapUp(active, mission, ts) : { progress: null, remainingMs: null }
          const health = active
            ? deriveJobHealth(active, wrap.progress, hasWrapUpEventFor(active, null))
            : (recent ? deriveJobHealth(recent, null, false) : (mission?.approved ? 'done' : 'idle'))
          const idleMs = active ? resolveIdleMs(active, ts) : null
          const idleText = active && idleMs !== null && (idleMs >= 1_000 || active.stallState === 'warning' || active.stallState === 'stalled')
            ? formatIdleAge(active, ts)
            : null
          col2Raw.push({
            id: `scout-${scout.role}`,
            column: 2,
            kind: 'research',
            researchRole: scout.role,
            titleKey: scout.titleKey,
            titleFallback: scout.fallback,
            title: job?.name ? `@${job.name}` : scout.fallback,
            subtitle: active
              ? (formatTopoModel(active.route) || scout.fallback)
              : (recent ? (recent.error ? clipTopoText(recent.error, 30) : (formatTopoModel(recent.route) || scout.fallback)) : null),
            badge: active?.stallState === 'stalled' ? 'STALLED' : (active?.stallState === 'warning' ? 'SLOW' : null),
            health,
            isRunning: Boolean(active && (active.state === 'running' || !active.state)),
            currentTool: active ? formatTopoToolBadge(active.currentTool) : null,
            currentToolTarget: active?.currentTool?.target ? String(active.currentTool.target) : null,
            wrapUpProgress: wrap.progress,
            wrapUpRemainingMs: wrap.remainingMs,
            idleText,
            childId: job?.childId ?? null,
            subagentMode: job?.subagentMode || 'one-shot',
            taskId: null,
            runId: active?.runId ?? recent?.runId ?? null,
            routeModel: formatTopoModel(job?.route),
            personaText: formatPersonaBadge(job)?.text ?? null,
            workerName: job?.name ?? null,
            startedAt: job?.startedAt ?? null,
            deadlineMs: Number(active?.deadlineMs ?? 0) || 0,
            stallState: active?.stallState ?? null,
            stallReason: active?.stallReason ?? null,
            canRescue: Boolean(active),
            rescueTarget: active?.runId || active?.childId || active?.name || null,
          })
        }

        // Extra custom research jobs if any
        for (const extra of activeJobs) {
          if (extra.role !== 'research') continue
          const k = keyOf(extra)
          if (k && usedJobKeys.has(k)) continue
          const wrap = computeTopoWrapUp(extra, mission, ts)
          const health = deriveJobHealth(extra, wrap.progress, hasWrapUpEventFor(extra, null))
          const idleMs = resolveIdleMs(extra, ts)
          col2Raw.push({
            id: `research-${k || col2Raw.length}`,
            column: 2,
            kind: 'research',
            researchRole: extra.researchRole || 'research',
            title: extra.name ? `@${extra.name}` : 'Research Scout',
            subtitle: formatTopoModel(extra.route) || extra.researchRole || 'research',
            badge: null,
            health,
            isRunning: extra.state === 'running' || !extra.state,
            currentTool: formatTopoToolBadge(extra.currentTool),
            currentToolTarget: extra.currentTool?.target ? String(extra.currentTool.target) : null,
            wrapUpProgress: wrap.progress,
            wrapUpRemainingMs: wrap.remainingMs,
            idleText: idleMs !== null && idleMs >= 1_000 ? formatIdleAge(extra, ts) : null,
            childId: extra.childId ?? null,
            subagentMode: extra.subagentMode || 'one-shot',
            taskId: null,
            runId: extra.runId ?? null,
            routeModel: formatTopoModel(extra.route),
            personaText: formatPersonaBadge(extra)?.text ?? null,
            workerName: extra.name ?? null,
            startedAt: extra.startedAt ?? null,
            deadlineMs: Number(extra.deadlineMs ?? 0) || 0,
            stallState: extra.stallState ?? null,
            stallReason: extra.stallReason ?? null,
            canRescue: true,
            rescueTarget: extra.runId || extra.childId || extra.name || null,
          })
        }

        // Plan Advisor / Critic node
        const activeAdvisor = activeJobs.find(j => TOPO_ADVISOR_ROLES.has(String(j?.role || ''))) ?? null
        const recentAdvisor = !activeAdvisor
          ? [...recentJobs].reverse().find(j => TOPO_ADVISOR_ROLES.has(String(j?.role || ''))) ?? null
          : null
        const advJob = activeAdvisor || recentAdvisor
        const advRunning = Boolean(activeAdvisor || mission?.inFlightAdvisor || mission?.inFlightCritic)
        const advWrap = activeAdvisor ? computeTopoWrapUp(activeAdvisor, mission, ts) : { progress: null, remainingMs: null }
        const advHealth = activeAdvisor
          ? deriveJobHealth(activeAdvisor, advWrap.progress, hasWrapUpEventFor(activeAdvisor, null))
          : (advRunning
            ? 'active'
            : (advisoryView?.verdict
              ? deriveVerdictHealth(advisoryView.verdict)
              : (recentAdvisor ? deriveJobHealth(recentAdvisor, null, false) : 'idle')))
        const advIdleMs = activeAdvisor ? resolveIdleMs(activeAdvisor, ts) : null
        col2Raw.push({
          id: 'advisor',
          column: 2,
          kind: 'advisor',
          titleKey: 'cockpit.topology.planAdvisor',
          titleFallback: 'Plan Advisor',
          title: activeAdvisor?.name ? `@${activeAdvisor.name}` : 'Plan Advisor',
          subtitle: advisoryView?.summary
            ? clipTopoText(advisoryView.summary, 30)
            : (formatTopoModel(advJob?.route) || (advisoryView?.stance ? String(advisoryView.stance) : null)),
          badge: advisoryView?.verdict ? String(advisoryView.verdict) : null,
          health: advHealth,
          isRunning: advRunning,
          currentTool: activeAdvisor ? formatTopoToolBadge(activeAdvisor.currentTool) : null,
          currentToolTarget: activeAdvisor?.currentTool?.target ? String(activeAdvisor.currentTool.target) : null,
          wrapUpProgress: advWrap.progress,
          wrapUpRemainingMs: advWrap.remainingMs,
          idleText: activeAdvisor && advIdleMs !== null && advIdleMs >= 1_000 ? formatIdleAge(activeAdvisor, ts) : null,
          childId: advJob?.childId ?? null,
          subagentMode: advJob?.subagentMode || 'one-shot',
          taskId: null,
          runId: advJob?.runId ?? null,
          routeModel: formatTopoModel(advJob?.route),
          personaText: formatPersonaBadge(advJob)?.text ?? null,
          workerName: advJob?.name ?? null,
          startedAt: advJob?.startedAt ?? null,
          deadlineMs: Number(activeAdvisor?.deadlineMs ?? 0) || 0,
          stallState: activeAdvisor?.stallState ?? null,
          stallReason: activeAdvisor?.stallReason ?? null,
          canRescue: Boolean(activeAdvisor),
          rescueTarget: activeAdvisor?.runId || activeAdvisor?.childId || activeAdvisor?.name || null,
        })
      } else {
        const execItems = prioritizeExecutionNodes(activeJobs, tasks)
        if (execItems.length === 0) {
          col2Raw.push({
            id: 'worker-standby',
            column: 2,
            kind: 'worker',
            titleKey: 'cockpit.topology.workerStandby',
            titleFallback: 'Worker Pool',
            subtitleKey: 'cockpit.topology.workerStandbySub',
            subtitleFallback: 'Ready for next wave',
            title: 'Worker Pool',
            subtitle: 'Ready for next wave',
            badge: null,
            health: phase === 'completed' ? 'done' : 'idle',
            isRunning: false,
            currentTool: null,
            currentToolTarget: null,
            wrapUpProgress: null,
            wrapUpRemainingMs: null,
            idleText: null,
            childId: null,
            subagentMode: 'one-shot',
            taskId: null,
            runId: null,
            routeModel: null,
            personaText: null,
            workerName: null,
            startedAt: null,
            deadlineMs: 0,
            stallState: null,
            stallReason: null,
            canRescue: false,
            rescueTarget: null,
          })
        } else {
          for (let idx = 0; idx < execItems.length; idx++) {
            const { job, task } = execItems[idx]
            const isActiveJob = Boolean(job)
            const wrap = isActiveJob ? computeTopoWrapUp(job, mission, ts) : { progress: null, remainingMs: null }
            const health = isActiveJob
              ? deriveJobHealth(job, wrap.progress, hasWrapUpEventFor(job, task))
              : deriveTaskHealth(task)
            const idleMs = isActiveJob ? resolveIdleMs(job, ts) : null
            const idleText = isActiveJob && idleMs !== null && (idleMs >= 1_000 || job.stallState === 'warning' || job.stallState === 'stalled')
              ? formatIdleAge(job, ts)
              : null
            const persona = formatPersonaBadge(job, task?.personaEmoji ?? null) || formatPersonaBadge(task)
            const workerName = job?.name || task?.workerName || null
            const routeModel = formatTopoModel(job?.route || task?.route)
            const nodeId = task?.id
              ? `task-${task.id}`
              : `worker-${job?.runId || job?.name || idx}`
            const titleText = workerName && task?.id
              ? `@${workerName} · ${task.id}`
              : (workerName ? `@${workerName}` : (task?.id || `Worker ${idx + 1}`))
            const subParts = [
              task?.subject ? clipTopoText(task.subject, 28) : null,
              !task?.subject && persona ? persona.text : null,
              !task?.subject && routeModel ? routeModel : null,
            ].filter(Boolean)
            let badge = null
            if (task?.integrationStatus === 'conflict') badge = 'CONFLICT'
            else if (task?.integrationStatus === 'out_of_scope') badge = 'OUT OF SCOPE'
            else if (task?.status === 'blocked') badge = 'BLOCKED'
            else if (task?.status === 'failed') badge = 'FAILED'
            else if (job?.reusedWorktree) badge = 'Warm Retry'
            else if (task?.milestoneId) badge = String(task.milestoneId)
            col2Raw.push({
              id: nodeId,
              column: 2,
              kind: isActiveJob ? 'worker' : 'task',
              title: titleText,
              subtitle: subParts[0] || (routeModel || ''),
              badge,
              health,
              isRunning: Boolean(isActiveJob && (job.state === 'running' || !job.state)) || (!isActiveJob && task?.status === 'in_progress'),
              currentTool: isActiveJob ? formatTopoToolBadge(job.currentTool) : null,
              currentToolTarget: job?.currentTool?.target ? String(job.currentTool.target) : null,
              wrapUpProgress: wrap.progress,
              wrapUpRemainingMs: wrap.remainingMs,
              idleText,
              childId: job?.childId ?? task?.childId ?? null,
              subagentMode: job?.subagentMode || 'one-shot',
              taskId: task?.id ?? job?.taskId ?? null,
              runId: job?.runId ?? null,
              routeModel,
              personaText: persona?.text ?? null,
              workerName,
              integrationStatus: task?.integrationStatus ?? null,
              taskStatus: task?.status ?? null,
              startedAt: job?.startedAt ?? task?.startedAt ?? null,
              deadlineMs: Number(job?.deadlineMs ?? 0) || 0,
              stallState: job?.stallState ?? null,
              stallReason: job?.stallReason ?? null,
              retryAttempt: Number.isInteger(job?.retryAttempt) ? job.retryAttempt : 0,
              reusedWorktree: Boolean(job?.reusedWorktree),
              canRescue: Boolean(isActiveJob),
              rescueTarget: job?.runId || task?.id || job?.childId || null,
            })
          }
        }
      }

      // 2. Vertical geometry
      const col2TotalH = col2Raw.length * TOPO_AGENT_H + Math.max(0, col2Raw.length - 1) * TOPO_AGENT_GAP
      const col4TotalH = 3 * TOPO_VAL_H + 2 * TOPO_VAL_GAP
      const innerHeight = Math.max(col2TotalH, col4TotalH, 270)
      const contentBottom = TOPO_CONTENT_TOP + innerHeight
      const feedbackChannelY = contentBottom + 28
      const height = feedbackChannelY + 24

      // Position Column 2 nodes centered vertically inside innerHeight
      const col2StartY = TOPO_CONTENT_TOP + Math.round((innerHeight - col2TotalH) / 2)
      const col2Nodes = col2Raw.map((item, idx) => {
        const y = col2StartY + idx * (TOPO_AGENT_H + TOPO_AGENT_GAP)
        return {
          ...item,
          x: TOPO_COL2_X,
          y,
          w: TOPO_COL2_W,
          h: TOPO_AGENT_H,
          cx: TOPO_COL2_X + Math.round(TOPO_COL2_W / 2),
          cy: y + Math.round(TOPO_AGENT_H / 2),
        }
      })

      // 3. Column 1: Lead Architect node
      const leadY = TOPO_CONTENT_TOP + Math.round((innerHeight - TOPO_HUB_H) / 2)
      let leadHealth = 'idle'
      if (blockedText || mission?.stoppingUnconfirmed || mission?.planningBlockedReason) leadHealth = 'error'
      else if (mission?.paused || awaitingClarification || mission?.pendingReapproval || mission?.planningState === 'stalled') leadHealth = 'warn'
      else if (phase === 'completed') leadHealth = 'done'
      else if (mission) leadHealth = 'active'

      const stats = missionTaskStats(mission)
      const leadNode = {
        id: 'lead',
        column: 1,
        kind: 'lead',
        x: TOPO_COL1_X,
        y: leadY,
        w: TOPO_COL1_W,
        h: TOPO_HUB_H,
        cx: TOPO_COL1_X + Math.round(TOPO_COL1_W / 2),
        cy: leadY + Math.round(TOPO_HUB_H / 2),
        titleKey: 'cockpit.topology.leadTitle',
        titleFallback: 'Lead Architect',
        title: 'Lead Architect',
        subtitle: mission?.title ? clipTopoText(mission.title, 22) : (mission?.objective ? clipTopoText(mission.objective, 22) : ''),
        badge: phase,
        paused: Boolean(mission?.paused),
        blocked: Boolean(blockedText || mission?.stoppingUnconfirmed),
        blockedText: blockedText || null,
        awaitingClarification,
        pendingReapproval: Boolean(mission?.pendingReapproval),
        health: leadHealth,
        isRunning: leadHealth === 'active',
        currentTool: null,
        currentToolTarget: null,
        wrapUpProgress: null,
        wrapUpRemainingMs: null,
        idleText: null,
        childId: null,
        subagentMode: 'one-shot',
        taskId: null,
        runId: null,
        routeModel: formatTopoModel(mission?.approvedRoutingSnapshot?.lead),
        personaText: null,
        doneTasks: stats.done,
        totalTasks: stats.total,
        canRescue: false,
        rescueTarget: null,
      }

      // 4. Column 3: Integration Hub OR Plan Review Card
      const col3Y = TOPO_CONTENT_TOP + Math.round((innerHeight - TOPO_HUB_H) / 2)
      let col3Node
      if (isPlanning) {
        const hasPendingReview = Boolean(mission?.pendingReview)
        const planReviewHealth = (mission?.planningBlockedReason || mission?.planningState === 'stalled')
          ? 'error'
          : (hasPendingReview || mission?.pendingReapproval || awaitingClarification
            ? 'warn'
            : (mission?.approved
              ? 'done'
              : (col2Nodes.some(n => n.isRunning) ? 'active' : 'idle')))
        col3Node = {
          id: 'plan-review',
          column: 3,
          kind: 'plan_review',
          x: TOPO_COL3_X,
          y: col3Y,
          w: TOPO_COL3_W,
          h: TOPO_HUB_H,
          cx: TOPO_COL3_X + Math.round(TOPO_COL3_W / 2),
          cy: col3Y + Math.round(TOPO_HUB_H / 2),
          titleKey: 'cockpit.topology.planReviewTitle',
          titleFallback: 'Plan Review Card',
          title: 'Plan Review Card',
          subtitle: mission?.planHash ? shortCommit(mission.planHash) : (mission?.planVersion ? `v${mission.planVersion}` : ''),
          badge: hasPendingReview ? 'PENDING' : (mission?.approved ? 'APPROVED' : null),
          hasPendingReview,
          approved: Boolean(mission?.approved),
          planVersion: Number(mission?.planVersion ?? 0) || 0,
          taskCount: tasks.length,
          health: planReviewHealth,
          isRunning: col2Nodes.some(n => n.isRunning),
          currentTool: null,
          currentToolTarget: null,
          wrapUpProgress: null,
          wrapUpRemainingMs: null,
          idleText: null,
          childId: null,
          subagentMode: 'one-shot',
          taskId: null,
          runId: null,
          routeModel: null,
          personaText: null,
          canRescue: false,
          rescueTarget: null,
        }
      } else {
        const intObj = mission?.integration && typeof mission.integration === 'object' ? mission.integration : null
        const integratedCount = tasks.filter(item => item?.integrationStatus === 'integrated' || (item?.status === 'completed' && item?.integratedHead)).length
        const conflictTaskIds = Array.isArray(intObj?.conflictTaskIds) ? intObj.conflictTaskIds.filter(Boolean) : []
        const taskConflicts = tasks.filter(item => item?.integrationStatus === 'conflict').length
        const conflictCount = Math.max(conflictTaskIds.length, taskConflicts)
        const outOfScopeCount = tasks.filter(item => item?.integrationStatus === 'out_of_scope').length
        const headSha = shortCommit(intObj?.headSha)
        const branchLabel = formatTopoBranch(intObj?.branch, 20)
        const hasFreshIntegrationEvent = freshEvents.some(ev => ev.kind === 'integration' || ev.kind === 'worker_complete')
        let intHealth = 'idle'
        if (outOfScopeCount > 0) intHealth = 'error'
        else if (conflictCount > 0) intHealth = 'warn'
        else if (hasFreshIntegrationEvent) intHealth = 'active'
        else if (integratedCount > 0 || headSha) intHealth = 'done'

        col3Node = {
          id: 'integration',
          column: 3,
          kind: 'integration',
          x: TOPO_COL3_X,
          y: col3Y,
          w: TOPO_COL3_W,
          h: TOPO_HUB_H,
          cx: TOPO_COL3_X + Math.round(TOPO_COL3_W / 2),
          cy: col3Y + Math.round(TOPO_HUB_H / 2),
          titleKey: 'cockpit.topology.integrationTitle',
          titleFallback: 'Integration Hub',
          title: 'Integration Hub',
          subtitle: branchLabel || 'integration',
          headSha,
          integratedCount,
          conflictCount,
          outOfScopeCount,
          badge: headSha || null,
          health: intHealth,
          isRunning: hasFreshIntegrationEvent,
          currentTool: null,
          currentToolTarget: null,
          wrapUpProgress: null,
          wrapUpRemainingMs: null,
          idleText: null,
          childId: null,
          subagentMode: 'one-shot',
          taskId: null,
          runId: null,
          routeModel: null,
          personaText: null,
          canRescue: false,
          rescueTarget: null,
        }
      }

      // 5. Column 4: Validation Pipeline (Host Gate -> Scrutiny -> User Testing)
      const valStartY = TOPO_CONTENT_TOP + Math.round((innerHeight - col4TotalH) / 2)
      const activeValidators = activeJobs.filter(j => j?.role === 'validator')
      const activeScrutiny = activeValidators.find(j => j.validatorKind === 'scrutiny' || !j.validatorKind) ?? null
      const activeUserTesting = activeValidators.find(j => j.validatorKind === 'user_testing' || j.validatorKind === 'userTesting') ?? null

      const hostGate = mission?.lastValidation?.hostGate && typeof mission.lastValidation.hostGate === 'object'
        ? mission.lastValidation.hostGate
        : null
      const hostGateRunning = Boolean(
        !isPlanning
        && (freshEvents.some(ev => ev.kind === 'validation_start' && String(ev.to || '').toLowerCase().includes('host'))
          || (phase === 'validating' && activeValidators.length === 0 && !hostGate)),
      )
      let hostGateHealth = 'idle'
      if (hostGateRunning) hostGateHealth = 'active'
      else if (hostGate?.status === 'pass') hostGateHealth = 'done'
      else if (hostGate?.status === 'fail' || hostGate?.status === 'error') hostGateHealth = 'error'
      else if (hostGate?.status === 'running') hostGateHealth = 'active'
      const hostGateDur = hostGate && Number.isFinite(Number(hostGate.durationMs)) ? formatWireDuration(hostGate.durationMs) : null

      const hostGateNode = {
        id: 'val-host-gate',
        column: 4,
        kind: 'host_gate',
        x: TOPO_COL4_X,
        y: valStartY,
        w: TOPO_COL4_W,
        h: TOPO_VAL_H,
        cx: TOPO_COL4_X + Math.round(TOPO_COL4_W / 2),
        cy: valStartY + Math.round(TOPO_VAL_H / 2),
        titleKey: 'cockpit.topology.hostGate',
        titleFallback: 'Host Gate',
        title: 'Host Gate',
        subtitle: hostGate?.source
          ? [String(hostGate.source), hostGateDur].filter(Boolean).join(' · ')
          : (hostGateDur || (hostGate?.summary ? clipTopoText(hostGate.summary, 20) : '')),
        badge: hostGateRunning ? 'RUNNING' : (hostGate?.status ? String(hostGate.status).toUpperCase() : null),
        health: hostGateHealth,
        isRunning: hostGateHealth === 'active',
        currentTool: null,
        currentToolTarget: null,
        wrapUpProgress: null,
        wrapUpRemainingMs: null,
        idleText: null,
        childId: null,
        subagentMode: 'one-shot',
        taskId: null,
        runId: null,
        routeModel: null,
        personaText: null,
        canRescue: false,
        rescueTarget: null,
      }

      const lastScrutinyHistory = [...validationHistory].reverse().find(hItem => (hItem?.validatorKind || hItem?.kind) === 'scrutiny') ?? null
      const scrutinyRecord = mission?.scrutinyValidation
        || lastScrutinyHistory
        || ((mission?.lastValidation && (mission.lastValidation.validatorKind === 'scrutiny' || isSingleMode)) ? mission.lastValidation : null)
      const scrutinyWrap = activeScrutiny ? computeTopoWrapUp(activeScrutiny, mission, ts) : { progress: null, remainingMs: null }
      const scrutinyHealth = activeScrutiny
        ? deriveJobHealth(activeScrutiny, scrutinyWrap.progress, hasWrapUpEventFor(activeScrutiny, null))
        : deriveVerdictHealth(scrutinyRecord?.verdict)
      const scrutinyIdleMs = activeScrutiny ? resolveIdleMs(activeScrutiny, ts) : null
      const scrutinyBudget = mission?.validationBudget?.activeKinds?.scrutiny ?? null
      const scrutinyBudgetText = scrutinyBudget
        ? `${Math.max(Number(scrutinyBudget.attempts ?? 0), Number(scrutinyBudget.rounds ?? 0))}/${Number(scrutinyBudget.max ?? mission?.maxValidationRounds ?? 3)}`
        : null
      const scrutinyChildId = activeScrutiny?.childId
        ?? scrutinyRecord?.childId
        ?? mission?.lastValidation?.childIds?.scrutiny
        ?? (isSingleMode ? mission?.lastValidation?.childId : null)
        ?? null

      const scrutinyNode = {
        id: 'val-scrutiny',
        column: 4,
        kind: 'scrutiny',
        x: TOPO_COL4_X,
        y: valStartY + TOPO_VAL_H + TOPO_VAL_GAP,
        w: TOPO_COL4_W,
        h: TOPO_VAL_H,
        cx: TOPO_COL4_X + Math.round(TOPO_COL4_W / 2),
        cy: valStartY + TOPO_VAL_H + TOPO_VAL_GAP + Math.round(TOPO_VAL_H / 2),
        titleKey: 'cockpit.topology.scrutiny',
        titleFallback: 'Scrutiny',
        title: 'Scrutiny',
        subtitle: formatTopoModel(activeScrutiny?.route || scrutinyRecord?.route)
          || (activeScrutiny?.name ? `@${activeScrutiny.name}` : (scrutinyRecord?.validatorName ? `@${scrutinyRecord.validatorName}` : '')),
        badge: activeScrutiny ? 'RUNNING' : (scrutinyRecord?.verdict ? String(scrutinyRecord.verdict) : null),
        budgetText: scrutinyBudgetText,
        verdict: scrutinyRecord?.verdict ?? null,
        health: scrutinyHealth,
        isRunning: Boolean(activeScrutiny && (activeScrutiny.state === 'running' || !activeScrutiny.state)),
        currentTool: activeScrutiny ? formatTopoToolBadge(activeScrutiny.currentTool) : null,
        currentToolTarget: activeScrutiny?.currentTool?.target ? String(activeScrutiny.currentTool.target) : null,
        wrapUpProgress: scrutinyWrap.progress,
        wrapUpRemainingMs: scrutinyWrap.remainingMs,
        idleText: activeScrutiny && scrutinyIdleMs !== null && scrutinyIdleMs >= 1_000 ? formatIdleAge(activeScrutiny, ts) : null,
        childId: scrutinyChildId,
        subagentMode: activeScrutiny?.subagentMode || 'one-shot',
        taskId: null,
        runId: activeScrutiny?.runId ?? null,
        routeModel: formatTopoModel(activeScrutiny?.route || scrutinyRecord?.route),
        personaText: formatPersonaBadge(activeScrutiny)?.text ?? null,
        workerName: activeScrutiny?.name ?? scrutinyRecord?.validatorName ?? null,
        startedAt: activeScrutiny?.startedAt ?? null,
        deadlineMs: Number(activeScrutiny?.deadlineMs ?? 0) || 0,
        stallState: activeScrutiny?.stallState ?? null,
        stallReason: activeScrutiny?.stallReason ?? null,
        canRescue: Boolean(activeScrutiny),
        rescueTarget: activeScrutiny?.runId || activeScrutiny?.childId || activeScrutiny?.name || null,
      }

      const lastUtHistory = [...validationHistory].reverse().find(hItem => {
        const k = hItem?.validatorKind || hItem?.kind
        return k === 'user_testing' || k === 'userTesting'
      }) ?? null
      const utRecord = mission?.userTestingValidation || lastUtHistory || null
      const utSkipped = Boolean(isSingleMode || utRecord?.skipped)
      const utWrap = activeUserTesting ? computeTopoWrapUp(activeUserTesting, mission, ts) : { progress: null, remainingMs: null }
      const utHealth = activeUserTesting
        ? deriveJobHealth(activeUserTesting, utWrap.progress, hasWrapUpEventFor(activeUserTesting, null))
        : (utSkipped ? 'idle' : deriveVerdictHealth(utRecord?.verdict))
      const utIdleMs = activeUserTesting ? resolveIdleMs(activeUserTesting, ts) : null
      const utBudget = mission?.validationBudget?.activeKinds?.user_testing ?? null
      const utBudgetText = !isSingleMode && utBudget
        ? `${Math.max(Number(utBudget.attempts ?? 0), Number(utBudget.rounds ?? 0))}/${Number(utBudget.max ?? mission?.maxValidationRounds ?? 3)}`
        : null
      const utChildId = activeUserTesting?.childId
        ?? utRecord?.childId
        ?? mission?.lastValidation?.childIds?.userTesting
        ?? null

      const userTestingNode = {
        id: 'val-user-testing',
        column: 4,
        kind: 'user_testing',
        x: TOPO_COL4_X,
        y: valStartY + 2 * (TOPO_VAL_H + TOPO_VAL_GAP),
        w: TOPO_COL4_W,
        h: TOPO_VAL_H,
        cx: TOPO_COL4_X + Math.round(TOPO_COL4_W / 2),
        cy: valStartY + 2 * (TOPO_VAL_H + TOPO_VAL_GAP) + Math.round(TOPO_VAL_H / 2),
        titleKey: 'cockpit.topology.userTesting',
        titleFallback: 'User Testing',
        title: 'User Testing',
        subtitle: formatTopoModel(activeUserTesting?.route || utRecord?.route)
          || (activeUserTesting?.name ? `@${activeUserTesting.name}` : (utRecord?.validatorName ? `@${utRecord.validatorName}` : '')),
        badge: activeUserTesting
          ? 'RUNNING'
          : (utRecord?.verdict ? String(utRecord.verdict) : (isSingleMode ? 'SINGLE' : (utRecord?.skipped ? 'SKIPPED' : null))),
        budgetText: utBudgetText,
        verdict: utRecord?.verdict ?? null,
        skipped: utSkipped,
        singleMode: isSingleMode,
        health: utHealth,
        isRunning: Boolean(activeUserTesting && (activeUserTesting.state === 'running' || !activeUserTesting.state)),
        currentTool: activeUserTesting ? formatTopoToolBadge(activeUserTesting.currentTool) : null,
        currentToolTarget: activeUserTesting?.currentTool?.target ? String(activeUserTesting.currentTool.target) : null,
        wrapUpProgress: utWrap.progress,
        wrapUpRemainingMs: utWrap.remainingMs,
        idleText: activeUserTesting && utIdleMs !== null && utIdleMs >= 1_000 ? formatIdleAge(activeUserTesting, ts) : null,
        childId: utChildId,
        subagentMode: activeUserTesting?.subagentMode || 'one-shot',
        taskId: null,
        runId: activeUserTesting?.runId ?? null,
        routeModel: formatTopoModel(activeUserTesting?.route || utRecord?.route),
        personaText: formatPersonaBadge(activeUserTesting)?.text ?? null,
        workerName: activeUserTesting?.name ?? utRecord?.validatorName ?? null,
        startedAt: activeUserTesting?.startedAt ?? null,
        deadlineMs: Number(activeUserTesting?.deadlineMs ?? 0) || 0,
        stallState: activeUserTesting?.stallState ?? null,
        stallReason: activeUserTesting?.stallReason ?? null,
        canRescue: Boolean(activeUserTesting),
        rescueTarget: activeUserTesting?.runId || activeUserTesting?.childId || activeUserTesting?.name || null,
      }

      const nodes = [leadNode, ...col2Nodes, col3Node, hostGateNode, scrutinyNode, userTestingNode]
      const nodeById = new Map(nodes.map(n => [n.id, n]))

      // 6. Edges
      const edges = []
      const pushEdge = edge => {
        const fromNode = nodeById.get(edge.from)
        const toNode = nodeById.get(edge.to)
        const eventPulse = isEdgeMatchedByFreshEvent(edge, fromNode, toNode, freshEvents)
        const pulsing = Boolean(edge.pulsing || eventPulse)
        const active = Boolean(edge.active || pulsing)
        const tone = edge.tone || (pulsing ? 'active' : (active ? 'active' : 'idle'))
        edges.push({
          ...edge,
          active,
          pulsing,
          tone: pulsing && tone === 'idle' ? 'active' : tone,
        })
      }

      // Col 1 (Lead) -> Col 2 (Agents/Workers)
      for (const target of col2Nodes) {
        const targetRunning = Boolean(target.isRunning)
        const active = targetRunning || target.health === 'warn' || target.health === 'stalled' || target.health === 'wrapup' || target.health === 'done'
        const tone = healthToTone(target.health)
        pushEdge({
          id: `e-lead-${target.id}`,
          from: leadNode.id,
          to: target.id,
          path: topoCubicHorizontalPath(leadNode.x + leadNode.w, leadNode.cy, target.x - 3, target.cy),
          kind: 'dispatch',
          active,
          pulsing: targetRunning,
          tone,
          taskId: target.taskId,
          childId: target.childId,
        })
      }

      // Col 2 (Agents/Workers) -> Col 3 (Integration Hub / Plan Review)
      for (const source of col2Nodes) {
        const isDoneOrIntegrated = source.health === 'done' || source.integrationStatus === 'integrated'
        const isProblem = source.integrationStatus === 'conflict' || source.integrationStatus === 'out_of_scope' || source.health === 'error'
        const active = Boolean(source.isRunning || isDoneOrIntegrated || isProblem)
        const tone = isProblem
          ? (source.integrationStatus === 'conflict' ? 'warn' : 'error')
          : (source.isRunning ? 'active' : (isDoneOrIntegrated ? 'done' : 'idle'))
        pushEdge({
          id: `e-${source.id}-${col3Node.id}`,
          from: source.id,
          to: col3Node.id,
          path: topoCubicHorizontalPath(source.x + source.w, source.cy, col3Node.x - 3, col3Node.cy),
          kind: isPlanning ? 'review' : 'integrate',
          active,
          pulsing: Boolean(source.isRunning),
          tone,
          taskId: source.taskId,
          childId: source.childId,
        })
      }

      // Col 3 -> Col 4 (Host Gate)
      const anyValidatorRunning = Boolean(hostGateNode.isRunning || scrutinyNode.isRunning || userTestingNode.isRunning)
      const valEntryActive = !isPlanning && (phase === 'validating' || anyValidatorRunning || Boolean(mission?.lastValidation) || col3Node.health === 'done')
      pushEdge({
        id: `e-${col3Node.id}-${hostGateNode.id}`,
        from: col3Node.id,
        to: hostGateNode.id,
        path: topoCubicHorizontalPath(col3Node.x + col3Node.w, col3Node.cy, hostGateNode.x - 3, hostGateNode.cy),
        kind: 'validate_entry',
        active: valEntryActive,
        pulsing: !isPlanning && (hostGateNode.isRunning || scrutinyNode.isRunning || userTestingNode.isRunning),
        tone: hostGateNode.health !== 'idle' ? healthToTone(hostGateNode.health) : (valEntryActive ? 'active' : 'idle'),
      })

      // Col 4: Host Gate -> Scrutiny
      const chainActive = !isPlanning && (hostGateNode.health === 'done' || scrutinyNode.health !== 'idle')
      pushEdge({
        id: 'e-val-host-gate-scrutiny',
        from: hostGateNode.id,
        to: scrutinyNode.id,
        path: topoVerticalPath(hostGateNode.cx, hostGateNode.y + hostGateNode.h, scrutinyNode.cx, scrutinyNode.y - 3),
        kind: 'validation_chain',
        active: chainActive,
        pulsing: Boolean(scrutinyNode.isRunning),
        tone: scrutinyNode.health !== 'idle'
          ? healthToTone(scrutinyNode.health)
          : (hostGateNode.health === 'error' ? 'error' : (chainActive ? 'done' : 'idle')),
      })

      // Col 4: Scrutiny -> User Testing (sequential `both` handoff arrow)
      const handoffActive = !isPlanning && !isSingleMode && (scrutinyNode.health === 'done' || userTestingNode.health !== 'idle')
      pushEdge({
        id: 'e-val-scrutiny-user-testing',
        from: scrutinyNode.id,
        to: userTestingNode.id,
        path: topoVerticalPath(scrutinyNode.cx, scrutinyNode.y + scrutinyNode.h, userTestingNode.cx, userTestingNode.y - 3),
        kind: 'validation_handoff',
        active: handoffActive,
        pulsing: Boolean(userTestingNode.isRunning),
        tone: userTestingNode.health !== 'idle'
          ? healthToTone(userTestingNode.health)
          : (handoffActive ? 'done' : 'idle'),
        labelKey: !isSingleMode ? 'cockpit.topology.handoffBoth' : null,
        labelFallback: !isSingleMode ? 'both' : null,
        labelX: scrutinyNode.cx + 26,
        labelY: scrutinyNode.y + scrutinyNode.h + Math.round(TOPO_VAL_GAP / 2) + 3,
      })

      // Feedback loop: Validators (or Plan Review in planning) -> Lead Architect
      const feedbackSource = isPlanning ? col3Node : userTestingNode
      const lastVerdict = mission?.lastValidation?.verdict ?? null
      const feedbackActive = isPlanning
        ? Boolean(mission?.pendingReview || mission?.approved || advisoryView?.verdict)
        : Boolean(lastVerdict || anyValidatorRunning || phase === 'completed')
      const feedbackTone = isPlanning
        ? healthToTone(col3Node.health)
        : (lastVerdict ? healthToTone(deriveVerdictHealth(lastVerdict)) : (anyValidatorRunning ? 'active' : 'idle'))
      pushEdge({
        id: `e-${feedbackSource.id}-lead-feedback`,
        from: feedbackSource.id,
        to: leadNode.id,
        path: topoReturnBusPath(
          feedbackSource.cx,
          feedbackSource.y + feedbackSource.h,
          leadNode.cx,
          leadNode.y + leadNode.h + 3,
          feedbackChannelY,
        ),
        kind: 'feedback',
        active: feedbackActive,
        pulsing: isPlanning
          ? Boolean(col2Nodes.some(n => n.kind === 'advisor' && n.isRunning))
          : Boolean(anyValidatorRunning),
        tone: feedbackTone,
        labelKey: isPlanning ? 'cockpit.topology.planningFeedback' : 'cockpit.topology.feedbackLoop',
        labelFallback: isPlanning ? 'review → lead' : 'verdict → lead',
        labelX: Math.round((leadNode.cx + feedbackSource.cx) / 2),
        labelY: feedbackChannelY - 6,
      })

      const stalledFromNodes = nodes.filter(n => n.health === 'stalled').length
      const stalledCount = Math.max(missionStalledCount(liveActivity), stalledFromNodes)
      const activeCount = activeJobs.length > 0
        ? activeJobs.length
        : col2Nodes.filter(n => n.isRunning).length + (scrutinyNode.isRunning ? 1 : 0) + (userTestingNode.isRunning ? 1 : 0)

      return {
        phase,
        width: TOPO_WIDTH,
        height,
        nodes,
        edges,
        recentEvents,
        activeCount,
        stalledCount,
      }
    }

    function topoEventToneStyle(ev) {
      const status = String(ev?.status || '').toLowerCase()
      const kind = String(ev?.kind || '').toLowerCase()
      if (status === 'error' || status === 'failed' || status === 'stalled' || kind === 'stall' || kind === 'guard_denial') {
        return { ...S.pill, ...S.pillError }
      }
      if (status === 'warn' || status === 'warning' || status === 'retry' || status === 'conflict' || kind === 'wrapup' || kind === 'escalation') {
        return { ...S.pill, ...S.pillWarn }
      }
      if (status === 'pass' || status === 'ok' || status === 'done' || status === 'completed' || kind === 'worker_complete' || kind === 'integration') {
        return { ...S.pill, ...S.pillSuccess }
      }
      return { ...S.pill, ...S.pillActive }
    }

    function MissionTopologyGraph({
      mission,
      liveActivity,
      hoveredTaskId,
      selectedTaskId,
      onSelectTask,
      onHoverTask,
      onOpenSubagent,
      onRescue,
      pending = false,
      t,
    }) {
      const idPrefix = usePanelId('mp-topo', mission?.id)
      const hasLiveJobs = isMissionRunning(mission)
        || (Array.isArray(liveActivity?.activeJobs) && liveActivity.activeJobs.length > 0)
      useLiveTick(hasLiveJobs)

      const nowMs = Date.now()
      const model = buildMissionTopologyModel(mission, liveActivity, nowMs)
      const isPlanning = model.phase === 'planning'
      const totalTasksCount = Array.isArray(mission?.tasks) ? mission.tasks.length : 0
      const shownCol2Count = model.nodes.filter(n => n.column === 2 && n.taskId).length

      const col2Header = isPlanning
        ? topoT(t, 'cockpit.topology.colPlanningAgents', null, 'Planning Agents')
        : (totalTasksCount > shownCol2Count && shownCol2Count > 0
          ? topoT(t, 'cockpit.topology.colWorkersCount', { shown: shownCol2Count, total: totalTasksCount }, 'Workers & Tasks ({shown}/{total})')
          : topoT(t, 'cockpit.topology.colWorkers', null, 'Workers & Tasks'))

      const columnHeaders = [
        { x: TOPO_COL1_X + 2, text: topoT(t, 'cockpit.topology.colLead', null, 'Lead Architect') },
        { x: TOPO_COL2_X + 2, text: col2Header },
        {
          x: TOPO_COL3_X + 2,
          text: isPlanning
            ? topoT(t, 'cockpit.topology.colPlanReview', null, 'Plan Review')
            : topoT(t, 'cockpit.topology.colIntegration', null, 'Integration Hub'),
        },
        { x: TOPO_COL4_X + 2, text: topoT(t, 'cockpit.topology.colValidation', null, 'Validation Pipeline') },
      ]

      const renderSvgPill = (x, y, maxW, text, tone, extraProps = null) => {
        if (!text) return null
        const clipped = clipTopoText(text, Math.max(4, Math.floor((maxW - 10) / 5.8)))
        const pillW = Math.min(maxW, Math.max(30, Math.round(clipped.length * 5.8 + 12)))
        const colors = topoToneColors(tone)
        return {
          width: pillW,
          element: h('g', { ...(extraProps || {}) },
            h('rect', {
              x,
              y,
              width: pillW,
              height: 16,
              rx: 8,
              fill: colors.pillBg,
              fillOpacity: colors.pillBgOpacity,
              stroke: tone === 'error' ? colors.stroke : 'none',
              strokeOpacity: tone === 'error' ? 0.55 : 0,
              strokeWidth: tone === 'error' ? 0.9 : 0,
            }),
            h('text', {
              x: x + 6,
              y: y + 11.2,
              fontSize: 9.5,
              fontWeight: 600,
              fill: colors.pillText,
            }, clipped)),
        }
      }

      const renderStatusIndicator = (node, colors) => {
        const cx = node.x + node.w - 15
        const cy = node.y + 16
        if (typeof node.wrapUpProgress === 'number' && Number.isFinite(node.wrapUpProgress)) {
          const ringColor = node.wrapUpProgress >= 0.8
            ? 'var(--dsw-alias-state-error-primary)'
            : 'var(--dsw-alias-state-warn-label)'
          const dashOffset = Math.round(TOPO_WRAPUP_RING_C * Math.min(1, Math.max(0, node.wrapUpProgress)) * 100) / 100
          const remText = node.wrapUpRemainingMs !== null ? formatWireDuration(node.wrapUpRemainingMs) : null
          return h('g', {
            'data-mission-topo-wrapup-ring': node.id,
            'aria-label': remText ? topoT(t, 'cockpit.topology.wrapUpLeft', { time: remText }, 'Wrap-up · {time}') : undefined,
          },
            h('circle', {
              cx,
              cy,
              r: TOPO_WRAPUP_RING_R,
              fill: 'var(--dsw-alias-bg-layer-1)',
              stroke: 'var(--dsw-alias-border-l2)',
              strokeWidth: 2.2,
            }),
            h('circle', {
              cx,
              cy,
              r: TOPO_WRAPUP_RING_R,
              fill: 'none',
              stroke: ringColor,
              strokeWidth: 2.4,
              strokeLinecap: 'round',
              strokeDasharray: `${TOPO_WRAPUP_RING_C.toFixed(2)}`,
              strokeDashoffset: `${dashOffset}`,
              transform: `rotate(-90 ${cx} ${cy})`,
            }),
            h('circle', {
              cx,
              cy,
              r: 2.5,
              fill: ringColor,
            }))
        }
        return h('g', { 'aria-hidden': 'true' },
          (node.health === 'active' || node.health === 'stalled')
            ? h('circle', {
              cx,
              cy,
              r: 7.5,
              fill: colors.dot,
              fillOpacity: 0.2,
            })
            : null,
          h('circle', {
            cx,
            cy,
            r: 4,
            fill: colors.dot,
          }))
      }

      const handleNodeActivate = node => {
        if (!node) return
        if (node.taskId && typeof onSelectTask === 'function') {
          onSelectTask(node.taskId)
          return
        }
        if (node.childId && typeof onOpenSubagent === 'function') {
          onOpenSubagent(node.childId, node.subagentMode || 'one-shot')
        }
      }

      const resolveNodeTitle = node => {
        if (!node) return ''
        if (node.titleKey && (node.column !== 2 || !node.workerName)) {
          return topoT(t, node.titleKey, null, node.titleFallback || node.title)
        }
        return node.title || ''
      }

      const renderNode = node => {
        const tone = healthToTone(node.health)
        const colors = topoToneColors(tone)
        const isSelected = Boolean(node.taskId && selectedTaskId && node.taskId === selectedTaskId)
        const isHovered = Boolean(node.taskId && hoveredTaskId && node.taskId === hoveredTaskId)
        const isInteractive = Boolean(
          (node.taskId && typeof onSelectTask === 'function')
          || (node.childId && typeof onOpenSubagent === 'function'),
        )
        const haloClass = node.health === 'active'
          ? 'mp-topo-halo-active'
          : (node.health === 'wrapup' || node.health === 'warn'
            ? 'mp-topo-halo-warn'
            : (node.health === 'stalled' || node.health === 'error' ? 'mp-topo-halo-error' : null))

        const resolvedTitle = resolveNodeTitle(node)

        const tooltipParts = [
          resolvedTitle,
          node.subtitle || null,
          node.personaText || null,
          node.routeModel || null,
          node.currentTool ? `${node.currentTool}${node.currentToolTarget ? ` · ${node.currentToolTarget}` : ''}` : null,
          node.idleText ? topoT(t, 'cockpit.topology.idleAge', { time: node.idleText }, 'idle {time}') : null,
          node.wrapUpRemainingMs !== null && node.wrapUpProgress !== null
            ? topoT(t, 'cockpit.topology.wrapUpLeft', { time: formatWireDuration(node.wrapUpRemainingMs) || '0s' }, 'Wrap-up · {time}')
            : null,
        ].filter(Boolean)

        const nodeClasses = [
          'mp-topo-node',
          isInteractive ? 'mp-topo-node-clickable' : null,
          isSelected ? 'mp-topo-node-selected' : null,
          isHovered ? 'mp-topo-node-hovered' : null,
        ].filter(Boolean).join(' ')

        const cardStroke = isSelected || isHovered
          ? 'var(--dsw-alias-state-business-primary)'
          : colors.stroke

        const contentChildren = []

        if (node.kind === 'lead') {
          const phaseLabel = mission ? missionPhaseText(mission, t) : topoT(t, 'cockpit.topology.leadStandby', null, 'Standby')
          const phasePill = renderSvgPill(node.x + 12, node.y + 34, node.w - 24, phaseLabel, tone)
          let alertPill = null
          if (node.blocked) {
            alertPill = renderSvgPill(node.x + 12, node.y + 56, node.w - 24, topoT(t, 'cockpit.topology.leadBlocked', null, 'Blocked'), 'error')
          } else if (node.paused) {
            alertPill = renderSvgPill(node.x + 12, node.y + 56, node.w - 24, topoT(t, 'cockpit.topology.leadPaused', null, 'Paused'), 'warn')
          } else if (node.awaitingClarification) {
            alertPill = renderSvgPill(node.x + 12, node.y + 56, node.w - 24, topoT(t, 'cockpit.topology.leadClarification', null, 'Awaiting clarification'), 'warn')
          } else if (node.pendingReapproval) {
            alertPill = renderSvgPill(node.x + 12, node.y + 56, node.w - 24, topoT(t, 'cockpit.topology.leadReapproval', null, 'Re-approval needed'), 'warn')
          } else if (node.totalTasks > 0) {
            alertPill = renderSvgPill(node.x + 12, node.y + 56, node.w - 24, `${node.doneTasks}/${node.totalTasks} tasks`, node.doneTasks === node.totalTasks ? 'done' : 'idle')
          }
          contentChildren.push(
            h('text', {
              key: 'title',
              x: node.x + 12,
              y: node.y + 21,
              fontSize: 12,
              fontWeight: 700,
              fill: 'var(--dsw-alias-label-primary)',
            }, clipTopoText(resolvedTitle, 19)),
            phasePill?.element || null,
            alertPill?.element || null,
            node.subtitle
              ? h('text', {
                key: 'sub',
                x: node.x + 12,
                y: node.y + 92,
                fontSize: 10,
                fill: 'var(--dsw-alias-label-secondary)',
              }, clipTopoText(node.subtitle, 24))
              : null,
            h('text', {
              key: 'meta',
              x: node.x + 12,
              y: node.y + 109,
              fontSize: 9.5,
              fill: 'var(--dsw-alias-label-tertiary)',
            }, clipTopoText(
              node.routeModel || topoT(t, 'cockpit.topology.activeCount', { count: model.activeCount }, '{count} active'),
              25,
            )),
          )
        } else if (node.kind === 'integration') {
          const intCountPill = renderSvgPill(
            node.x + 12,
            node.y + 72,
            node.w - 24,
            node.integratedCount > 0
              ? topoT(t, 'cockpit.topology.integrationCount', { count: node.integratedCount }, '{count} integrated')
              : topoT(t, 'cockpit.topology.integrationPending', null, 'Awaiting commits'),
            node.integratedCount > 0 ? 'done' : 'idle',
          )
          const issuePill = node.outOfScopeCount > 0
            ? renderSvgPill(
              node.x + 12,
              node.y + 94,
              node.w - 24,
              topoT(t, 'cockpit.topology.integrationOutOfScope', { count: node.outOfScopeCount }, '{count} out-of-scope'),
              'error',
            )
            : (node.conflictCount > 0
              ? renderSvgPill(
                node.x + 12,
                node.y + 94,
                node.w - 24,
                topoT(t, 'cockpit.topology.integrationConflicts', { count: node.conflictCount }, '{count} conflicts'),
                'warn',
              )
              : null)
          contentChildren.push(
            h('text', {
              key: 'title',
              x: node.x + 12,
              y: node.y + 21,
              fontSize: 11.5,
              fontWeight: 700,
              fill: 'var(--dsw-alias-label-primary)',
            }, clipTopoText(resolvedTitle, 17)),
            h('text', {
              key: 'branch',
              x: node.x + 12,
              y: node.y + 41,
              fontSize: 9.5,
              fontFamily: 'monospace',
              fill: 'var(--dsw-alias-label-secondary)',
            }, clipTopoText(node.subtitle || 'integration', 20)),
            h('text', {
              key: 'sha',
              x: node.x + 12,
              y: node.y + 57,
              fontSize: 9.5,
              fontFamily: 'monospace',
              fill: 'var(--dsw-alias-label-tertiary)',
            }, node.headSha ? `HEAD ${node.headSha}` : 'HEAD —'),
            intCountPill?.element || null,
            issuePill?.element || null,
          )
        } else if (node.kind === 'plan_review') {
          const statusLabel = node.hasPendingReview
            ? topoT(t, 'cockpit.topology.planReviewPending', null, 'Awaiting approval')
            : (node.approved
              ? topoT(t, 'cockpit.topology.planReviewApproved', { version: node.planVersion || 1 }, 'Approved · v{version}')
              : topoT(t, 'cockpit.topology.planReviewDrafting', { count: node.taskCount }, 'Drafting · {count} tasks'))
          const statusPill = renderSvgPill(node.x + 12, node.y + 50, node.w - 24, statusLabel, tone)
          const hashPill = node.subtitle
            ? renderSvgPill(node.x + 12, node.y + 74, node.w - 24, node.subtitle, 'idle')
            : null
          contentChildren.push(
            h('text', {
              key: 'title',
              x: node.x + 12,
              y: node.y + 21,
              fontSize: 11.5,
              fontWeight: 700,
              fill: 'var(--dsw-alias-label-primary)',
            }, clipTopoText(resolvedTitle, 17)),
            statusPill?.element || null,
            hashPill?.element || null,
          )
        } else if (node.column === 4) {
          let pillText = node.currentTool || node.badge
          let pillTone = node.currentTool ? 'active' : tone
          if (!node.currentTool) {
            if (node.badge === 'RUNNING') pillText = topoT(t, 'cockpit.topology.statusRunning', null, 'Running')
            else if (node.badge === 'SINGLE') {
              pillText = topoT(t, 'cockpit.topology.statusSingle', null, 'Single mode')
              pillTone = 'idle'
            } else if (node.badge === 'SKIPPED') {
              pillText = topoT(t, 'cockpit.topology.statusSkipped', null, 'Skipped')
              pillTone = 'idle'
            } else if (!pillText) {
              if (node.singleMode) pillText = topoT(t, 'cockpit.topology.statusSingle', null, 'Single mode')
              else if (node.skipped) pillText = topoT(t, 'cockpit.topology.statusSkipped', null, 'Skipped')
              else pillText = topoT(t, 'cockpit.topology.statusIdle', null, 'Standby')
              pillTone = 'idle'
            }
          }
          const primaryPill = renderSvgPill(
            node.x + 11,
            node.y + 49,
            node.budgetText ? node.w - 60 : node.w - 22,
            pillText,
            pillTone,
            node.currentTool ? { 'data-mission-topo-tool': node.id } : null,
          )
          const budgetPill = node.budgetText
            ? renderSvgPill(node.x + node.w - 44, node.y + 49, 36, node.budgetText, 'idle')
            : null
          contentChildren.push(
            h('text', {
              key: 'title',
              x: node.x + 11,
              y: node.y + 20,
              fontSize: 11.5,
              fontWeight: 700,
              fill: 'var(--dsw-alias-label-primary)',
            }, clipTopoText(resolvedTitle, 16)),
            node.subtitle
              ? h('text', {
                key: 'sub',
                x: node.x + 11,
                y: node.y + 37,
                fontSize: 9.5,
                fill: 'var(--dsw-alias-label-secondary)',
              }, clipTopoText(node.subtitle, 20))
              : null,
            primaryPill?.element || null,
            budgetPill?.element || null,
          )
        } else {
          // Column 2: Active & Recent Agents / Workers / Scouts / Advisor
          const showMiniChat = Boolean(node.taskId && node.childId && typeof onOpenSubagent === 'function')
          const titleMax = showMiniChat ? 21 : 25
          const subtitleText = node.subtitleKey && !node.subtitle
            ? topoT(t, node.subtitleKey, null, node.subtitleFallback || '')
            : (node.subtitle || node.personaText || node.routeModel || '')

          let leftPill = null
          let rightPill = null
          let cursorX = node.x + 11
          const maxPillRowW = node.w - 22

          if (node.currentTool) {
            leftPill = renderSvgPill(cursorX, node.y + 41, Math.min(118, maxPillRowW), node.currentTool, 'active', {
              'data-mission-topo-tool': node.id,
            })
            if (leftPill) cursorX += leftPill.width + 6
          }

          let secondaryText = null
          let secondaryTone = tone
          if (node.health === 'stalled') {
            secondaryText = node.idleText
              ? `${topoT(t, 'cockpit.topology.statusStalled', null, 'Stalled')} · ${node.idleText}`
              : topoT(t, 'cockpit.topology.statusStalled', null, 'Stalled')
            secondaryTone = 'error'
          } else if (node.health === 'wrapup' && node.wrapUpRemainingMs !== null) {
            secondaryText = topoT(t, 'cockpit.topology.wrapUpLeft', { time: formatWireDuration(node.wrapUpRemainingMs) || '0s' }, 'Wrap-up · {time}')
            secondaryTone = 'warn'
          } else if (node.health === 'warn' && node.idleText) {
            secondaryText = `${topoT(t, 'cockpit.topology.statusSlow', null, 'Slow')} · ${node.idleText}`
            secondaryTone = 'warn'
          } else if (node.badge) {
            secondaryText = node.badge
            secondaryTone = node.badge === 'CONFLICT' || node.badge === 'BLOCKED'
              ? 'warn'
              : (node.badge === 'OUT OF SCOPE' || node.badge === 'FAILED' ? 'error' : tone)
          } else if (node.personaText && !leftPill) {
            secondaryText = node.personaText
            secondaryTone = 'active'
          } else if (node.routeModel && !leftPill) {
            secondaryText = node.routeModel
            secondaryTone = 'idle'
          } else if (!leftPill) {
            secondaryText = node.isRunning
              ? topoT(t, 'cockpit.topology.statusRunning', null, 'Running')
              : (node.health === 'done'
                ? topoT(t, 'cockpit.topology.legendDone', null, 'Done')
                : topoT(t, 'cockpit.topology.statusIdle', null, 'Standby'))
          }

          const remW = (node.x + node.w - 11) - cursorX
          if (secondaryText && remW >= 34) {
            rightPill = renderSvgPill(cursorX, node.y + 41, remW, secondaryText, secondaryTone)
          }

          contentChildren.push(
            h('text', {
              key: 'title',
              x: node.x + 11,
              y: node.y + 18,
              fontSize: 11.5,
              fontWeight: 700,
              fill: 'var(--dsw-alias-label-primary)',
            }, clipTopoText(resolvedTitle, titleMax)),
            subtitleText
              ? h('text', {
                key: 'sub',
                x: node.x + 11,
                y: node.y + 33,
                fontSize: 9.8,
                fill: 'var(--dsw-alias-label-secondary)',
              }, clipTopoText(subtitleText, 31))
              : null,
            leftPill?.element || null,
            rightPill?.element || null,
            showMiniChat
              ? h('g', {
                key: 'mini-chat',
                className: 'mp-topo-node-clickable',
                role: 'button',
                tabIndex: 0,
                'aria-label': topoT(t, 'cockpit.topology.actionChat', null, 'Chat'),
                'data-mission-topo-chat': node.childId,
                onClick: event => {
                  event?.stopPropagation?.()
                  onOpenSubagent(node.childId, node.subagentMode || 'one-shot')
                },
                onKeyDown: event => {
                  if (event?.key === 'Enter' || event?.key === ' ') {
                    event.preventDefault?.()
                    event.stopPropagation?.()
                    onOpenSubagent(node.childId, node.subagentMode || 'one-shot')
                  }
                },
              },
                h('rect', {
                  x: node.x + node.w - 46,
                  y: node.y + 7,
                  width: 18,
                  height: 16,
                  rx: 4,
                  fill: 'var(--dsw-alias-bg-layer-3)',
                  stroke: 'var(--dsw-alias-border-l2)',
                  strokeWidth: 0.8,
                }),
                h('text', {
                  x: node.x + node.w - 37,
                  y: node.y + 18.5,
                  textAnchor: 'middle',
                  fontSize: 9.5,
                  fill: 'var(--dsw-alias-label-primary)',
                }, '💬'))
              : null,
          )
        }

        return h('g', {
          key: node.id,
          className: nodeClasses,
          'data-mission-topo-node': node.id,
          'data-mission-topo-kind': node.kind,
          'data-mission-topo-health': node.health,
          'data-highlighted': (isSelected || isHovered) ? 'true' : undefined,
          role: isInteractive ? 'button' : undefined,
          tabIndex: isInteractive ? 0 : undefined,
          'aria-label': tooltipParts.join(' · '),
          onMouseEnter: node.taskId && typeof onHoverTask === 'function' ? () => onHoverTask(node.taskId) : undefined,
          onMouseLeave: node.taskId && typeof onHoverTask === 'function' ? () => onHoverTask(null) : undefined,
          onClick: isInteractive ? () => handleNodeActivate(node) : undefined,
          onKeyDown: isInteractive
            ? event => {
              if (event?.key === 'Enter' || event?.key === ' ') {
                event.preventDefault?.()
                handleNodeActivate(node)
              }
            }
            : undefined,
        },
          h('title', null, tooltipParts.join(' · ')),
          haloClass
            ? h('rect', {
              className: haloClass,
              x: node.x - 3,
              y: node.y - 3,
              width: node.w + 6,
              height: node.h + 6,
              rx: 12,
              fill: 'none',
              stroke: colors.stroke,
              strokeWidth: 1.8,
              strokeOpacity: 0.45,
            })
            : null,
          h('rect', {
            x: node.x,
            y: node.y,
            width: node.w,
            height: node.h,
            rx: 10,
            fill: 'var(--dsw-alias-bg-layer-2)',
            stroke: cardStroke,
            strokeWidth: isSelected ? 2 : (isHovered ? 1.8 : 1.25),
          }),
          tone !== 'idle'
            ? h('rect', {
              x: node.x,
              y: node.y,
              width: node.w,
              height: node.h,
              rx: 10,
              fill: colors.fill,
              fillOpacity: colors.fillOpacity * 0.35,
              pointerEvents: 'none',
            })
            : null,
          h('rect', {
            x: node.x + 2.5,
            y: node.y + 6,
            width: 3.5,
            height: node.h - 12,
            rx: 1.8,
            fill: colors.dot,
          }),
          renderStatusIndicator(node, colors),
          ...contentChildren)
      }

      const feedAgents = model.nodes.filter(n => (
        n.column !== 1
        && n.column !== 3
        && n.kind !== 'host_gate'
        && (n.isRunning || n.health === 'stalled' || n.health === 'warn' || n.health === 'wrapup')
      ))
      const latestEvents = model.recentEvents.slice(-5).reverse()
      const showFeed = feedAgents.length > 0 || latestEvents.length > 0

      return h('section', {
        className: 'mp-topo-shell',
        'data-mission-topology': '',
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
          padding: '12px',
          borderRadius: '10px',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
          minWidth: 0,
        },
      },
        h('div', {
          className: 'mp-topo-header',
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            flexWrap: 'wrap',
          },
        },
          h('div', { style: S.row },
            h('p', { style: S.title }, topoT(t, 'cockpit.topology.heading', null, 'Live Agent Topology')),
            h('span', {
              style: model.activeCount > 0 ? { ...S.pill, ...S.pillActive } : S.pill,
              'data-mission-topo-active-count': String(model.activeCount),
            }, topoT(t, 'cockpit.topology.activeCount', { count: model.activeCount }, '{count} active')),
            model.stalledCount > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillError },
                'data-mission-topo-stalled-count': String(model.stalledCount),
              }, topoT(t, 'cockpit.topology.stalledCount', { count: model.stalledCount }, '{count} stalled'))
              : null),
          h('div', { style: { ...S.row, gap: '10px', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
              h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-business-primary)' } }),
              topoT(t, 'cockpit.topology.legendActive', null, 'Active')),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
              h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-warn-label)' } }),
              topoT(t, 'cockpit.topology.legendWrapup', null, 'Wrap-up')),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
              h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-error-primary)' } }),
              topoT(t, 'cockpit.topology.legendWarn', null, 'Warn / Stall')),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
              h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-success-primary)' } }),
              topoT(t, 'cockpit.topology.legendDone', null, 'Done')))),
        h('div', {
          className: 'mp-topo-canvas-wrap',
          style: {
            width: '100%',
            overflowX: 'auto',
            borderRadius: '8px',
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)',
          },
        },
          h('svg', {
            className: 'mp-topo-svg',
            width: '100%',
            viewBox: `0 0 ${model.width} ${model.height}`,
            role: 'img',
            'aria-label': topoT(t, 'cockpit.topology.svgAria', null, 'Mission live agent orchestration topology'),
            'data-mission-topology-svg': '',
            style: { display: 'block', width: '100%', minWidth: '680px', height: 'auto' },
          },
            h('defs', null,
              h('pattern', {
                id: `${idPrefix}-grid`,
                width: 20,
                height: 20,
                patternUnits: 'userSpaceOnUse',
              },
                h('circle', {
                  cx: 2,
                  cy: 2,
                  r: 1,
                  fill: 'var(--dsw-alias-border-l2)',
                  fillOpacity: 0.45,
                })),
              h('filter', {
                id: `${idPrefix}-glow`,
                x: '-20%',
                y: '-20%',
                width: '140%',
                height: '140%',
              },
                h('feGaussianBlur', { stdDeviation: '2.2', result: 'blur' }),
                h('feMerge', null,
                  h('feMergeNode', { in: 'blur' }),
                  h('feMergeNode', { in: 'SourceGraphic' }))),
              ...['idle', 'active', 'done', 'warn', 'error'].map(toneKey => {
                const c = topoToneColors(toneKey)
                return h('marker', {
                  key: `mk-${toneKey}`,
                  id: `${idPrefix}-arrow-${toneKey}`,
                  viewBox: '0 0 8 7',
                  refX: 7,
                  refY: 3.5,
                  markerWidth: 7,
                  markerHeight: 6,
                  orient: 'auto',
                },
                  h('path', {
                    d: 'M 0 0.6 L 7.4 3.5 L 0 6.4 Z',
                    fill: toneKey === 'idle' ? 'var(--dsw-alias-border-l3)' : c.stroke,
                  }))
              })),
            h('rect', {
              x: 0,
              y: 0,
              width: model.width,
              height: model.height,
              fill: `url(#${idPrefix}-grid)`,
            }),
            ...columnHeaders.map((col, idx) => h('text', {
              key: `col-hdr-${idx}`,
              x: col.x,
              y: 22,
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: '0.04em',
              fill: 'var(--dsw-alias-label-tertiary)',
            }, String(col.text || '').toUpperCase())),
            h('g', { 'data-mission-topo-edges': '' },
              ...model.edges.map(edge => {
                const c = topoToneColors(edge.tone)
                const isTaskHighlight = Boolean(
                  edge.taskId && ((hoveredTaskId && edge.taskId === hoveredTaskId) || (selectedTaskId && edge.taskId === selectedTaskId)),
                )
                const baseStroke = isTaskHighlight
                  ? 'var(--dsw-alias-state-business-primary)'
                  : (edge.tone === 'idle' ? 'var(--dsw-alias-border-l3)' : c.stroke)
                const baseMarker = `url(#${idPrefix}-arrow-${isTaskHighlight ? 'active' : edge.tone})`
                const labelText = edge.labelKey
                  ? topoT(t, edge.labelKey, null, edge.labelFallback || '')
                  : null
                return h('g', {
                  key: edge.id,
                  'data-mission-topo-edge': edge.id,
                  'data-pulsing': edge.pulsing ? 'true' : undefined,
                },
                  h('path', {
                    d: edge.path,
                    fill: 'none',
                    stroke: baseStroke,
                    strokeWidth: isTaskHighlight ? 2.2 : (edge.active ? 1.7 : 1.25),
                    strokeOpacity: isTaskHighlight ? 0.95 : (edge.active ? 0.68 : 0.42),
                    strokeDasharray: (edge.kind === 'validation_handoff' && !edge.active) ? '4 4' : undefined,
                    markerEnd: baseMarker,
                  }),
                  edge.pulsing
                    ? h('path', {
                      className: 'mp-topo-edge-flow',
                      d: edge.path,
                      fill: 'none',
                      stroke: baseStroke,
                      strokeWidth: 2.4,
                      strokeDasharray: '6 8',
                      strokeLinecap: 'round',
                      filter: `url(#${idPrefix}-glow)`,
                    })
                    : null,
                  labelText && Number.isFinite(edge.labelX) && Number.isFinite(edge.labelY)
                    ? h('text', {
                      x: edge.labelX,
                      y: edge.labelY,
                      textAnchor: 'middle',
                      fontSize: 9,
                      fontWeight: 600,
                      fill: edge.active ? baseStroke : 'var(--dsw-alias-label-tertiary)',
                    }, labelText)
                    : null)
              })),
            h('g', { 'data-mission-topo-nodes': '' },
              ...model.nodes.map(renderNode)))),
        showFeed
          ? h('div', {
            className: 'mp-topo-feed',
            'data-mission-topo-feed': '',
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              padding: '8px 10px',
              borderRadius: '8px',
              border: '1px solid var(--dsw-alias-border-l1)',
              background: 'var(--dsw-alias-bg-layer-2)',
              minWidth: 0,
            },
          },
            feedAgents.length > 0
              ? h('div', {
                className: 'mp-topo-feed-agents',
                style: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0 },
              },
                h('span', { style: { ...S.label, fontWeight: 600 } },
                  topoT(t, 'cockpit.topology.feedAgentsHeading', null, 'Live & Stalled Agents')),
                ...feedAgents.map(agent => {
                  const tone = healthToTone(agent.health)
                  const colors = topoToneColors(tone)
                  const targetId = agent.rescueTarget || agent.runId || agent.taskId || agent.childId || agent.id
                  const rescueStyle = agent.health === 'stalled'
                    ? { ...S.buttonCompact, ...S.pillError }
                    : (agent.health === 'warn' || agent.health === 'wrapup'
                      ? { ...S.buttonCompact, ...S.pillWarn }
                      : S.buttonCompact)
                  return h('div', {
                    key: `feed-agent-${agent.id}`,
                    className: 'mp-topo-feed-agent',
                    'data-mission-topo-feed-agent': agent.id,
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      flexWrap: 'wrap',
                      padding: '4px 8px',
                      borderRadius: '6px',
                      border: '1px solid var(--dsw-alias-border-l1)',
                      background: 'var(--dsw-alias-bg-layer-1)',
                    },
                  },
                    h('div', { style: { ...S.row, gap: '6px', minWidth: 0 } },
                      h('span', { style: { ...S.dot, background: colors.dot }, 'aria-hidden': 'true' }),
                      h('strong', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-primary)' } }, resolveNodeTitle(agent)),
                      agent.currentTool
                        ? h('span', { style: { ...S.pill, ...S.pillActive, fontFamily: 'monospace' } }, agent.currentTool)
                        : null,
                      agent.health === 'stalled'
                        ? h('span', { style: stallStateStyle('stalled') }, topoT(t, 'cockpit.topology.statusStalled', null, 'Stalled'))
                        : (agent.health === 'wrapup' && agent.wrapUpRemainingMs !== null
                          ? h('span', { style: { ...S.pill, ...S.pillWarn } },
                            topoT(t, 'cockpit.topology.wrapUpLeft', { time: formatWireDuration(agent.wrapUpRemainingMs) || '0s' }, 'Wrap-up · {time}'))
                          : (agent.health === 'warn'
                            ? h('span', { style: stallStateStyle('warning') }, topoT(t, 'cockpit.topology.statusSlow', null, 'Slow'))
                            : null)),
                      agent.idleText
                        ? h('span', { style: S.pill }, topoT(t, 'cockpit.topology.idleAge', { time: agent.idleText }, 'idle {time}'))
                        : null,
                      agent.startedAt
                        ? h(ElapsedTime, { startedAt: agent.startedAt, active: agent.isRunning, style: S.pill })
                        : null),
                    h('div', { style: { ...S.row, gap: '5px' } },
                      agent.taskId && typeof onSelectTask === 'function'
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: S.buttonCompact,
                          'data-mission-topo-feed-inspect': agent.taskId,
                          onClick: () => onSelectTask(agent.taskId),
                        }, topoT(t, 'cockpit.topology.actionInspect', null, 'Inspect'))
                        : null,
                      agent.childId && typeof onOpenSubagent === 'function'
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: { ...S.buttonCompact, ...S.dockBtnAccent },
                          'data-mission-topo-feed-chat': agent.childId,
                          onClick: () => onOpenSubagent(agent.childId, agent.subagentMode || 'one-shot'),
                        }, topoT(t, 'cockpit.topology.actionChat', null, 'Chat'))
                        : null,
                      typeof onRescue === 'function' && targetId
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: rescueStyle,
                          disabled: Boolean(pending),
                          'data-mission-topo-rescue': targetId,
                          'aria-label': topoT(t, 'cockpit.topology.actionRescueAria', { target: targetId }, 'Rescue {target}'),
                          onClick: () => onRescue(targetId),
                        }, topoT(t, 'cockpit.topology.actionRescue', null, 'Rescue'))
                        : null))
                }))
              : null,
            latestEvents.length > 0
              ? h('div', {
                className: 'mp-topo-feed-events',
                style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
              },
                h('span', { style: { ...S.label, fontWeight: 600 } },
                  topoT(t, 'cockpit.topology.feedEventsHeading', null, 'Live Pulse Feed')),
                ...latestEvents.map((ev, idx) => {
                  const ageMs = ev.at > 0 ? Math.max(0, nowMs - ev.at) : null
                  const ageText = ageMs === null
                    ? null
                    : (ageMs < 2_000
                      ? topoT(t, 'cockpit.topology.eventJustNow', null, 'just now')
                      : topoT(t, 'cockpit.topology.eventAgo', { time: formatWireDuration(ageMs) || '1s' }, '{time} ago'))
                  const kindLabel = topoT(t, `cockpit.topology.eventKind.${ev.kind}`, null, ev.kind.replace(/_/g, ' '))
                  return h('div', {
                    key: ev.id || `ev-${idx}`,
                    className: 'mp-topo-feed-event',
                    'data-mission-topo-event': ev.id || String(idx),
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      flexWrap: 'wrap',
                      fontSize: '11px',
                      color: 'var(--dsw-alias-label-secondary)',
                    },
                  },
                    h('div', { style: { ...S.row, gap: '6px', minWidth: 0 } },
                      h('span', { style: topoEventToneStyle(ev) }, kindLabel),
                      ev.from && ev.to
                        ? h('span', { style: { fontFamily: 'monospace', fontSize: '10.5px', color: 'var(--dsw-alias-label-primary)' } }, `${ev.from} → ${ev.to}`)
                        : null,
                      ev.label
                        ? h('span', { style: { overflowWrap: 'anywhere' } }, clipTopoText(ev.label, 96))
                        : null,
                      ev.taskId && typeof onSelectTask === 'function'
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: S.chipBtn,
                          onClick: () => onSelectTask(ev.taskId),
                        }, ev.taskId)
                        : null,
                      ev.childId && !ev.taskId && typeof onOpenSubagent === 'function'
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: S.chipBtn,
                          onClick: () => onOpenSubagent(ev.childId, 'one-shot'),
                        }, topoT(t, 'cockpit.topology.actionChat', null, 'Chat'))
                        : null),
                    ageText
                      ? h('span', { style: { fontSize: '10.5px', color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap' } }, ageText)
                      : null)
                }))
              : null)
          : null)
    }

    // 63-mission-dag-gantt.js — Task Dependency DAG + Critical Path & Live Gantt Timeline
    // Pure React h(...) + inline <svg> components (zero external libraries).

    const DAG_NODE_W = 192
    const DAG_NODE_H = 64
    const DAG_COL_GAP = 56
    const DAG_ROW_GAP = 16
    const DAG_LANE_LABEL_W = 118
    const DAG_PAD_X = 16
    const DAG_PAD_Y = 16
    const DAG_LANE_PAD_Y = 14
    const DAG_LANE_GAP = 12
    const DEFAULT_TIMELINE_WRAP_UP_LEAD_MS = 240_000
    const MIN_WRAP_UP_DEADLINE_MS = 300_000
    const GANTT_ROW_HEIGHT = 28
    const GANTT_ROW_PAD = 6

    const PLANNING_JOB_ROLES = Object.freeze(new Set([
      'research',
      'planning_critic',
      'planning_advisor',
      'plan_advisor',
      'advise',
    ]))

    function dagGanttT(t, key, fallback, params) {
      if (typeof t === 'function') {
        const res = t(key, params)
        if (res && res !== key) return res
      }
      return interpolate(fallback, params)
    }

    function clipDagText(value, maxChars) {
      const text = String(value ?? '').replace(/\s+/g, ' ').trim()
      if (!text) return ''
      if (text.length <= maxChars) return text
      return `${text.slice(0, Math.max(1, maxChars - 1))}…`
    }

    function roundPct2(value) {
      if (!Number.isFinite(value)) return 0
      return Math.round(Math.max(0, Math.min(100, value)) * 100) / 100
    }

    function parseTimelineTs(value) {
      if (typeof value === 'number') {
        return Number.isFinite(value) && value > 0 ? value : null
      }
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (!trimmed) return null
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
          const num = Number(trimmed)
          return Number.isFinite(num) && num > 0 ? num : null
        }
        const parsed = Date.parse(trimmed)
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null
      }
      return null
    }

    function taskMeasuredDurationMs(task) {
      if (!task || typeof task !== 'object') return 0
      const direct = Number(task.durationMs)
      if (Number.isFinite(direct) && direct > 0) return direct
      const start = parseTimelineTs(task.startedAt)
      const end = parseTimelineTs(task.finishedAt)
      if (start !== null && end !== null && end > start) return end - start
      if (Array.isArray(task.runHistory) && task.runHistory.length > 0) {
        let total = 0
        for (const run of task.runHistory) {
          const rs = parseTimelineTs(run?.startedAt)
          const re = parseTimelineTs(run?.finishedAt)
          if (rs !== null && re !== null && re > rs) total += (re - rs)
        }
        if (total > 0) return total
      }
      return 0
    }

    function taskHasWarmRetry(task) {
      if (!task || typeof task !== 'object') return false
      if (task.reusedWorktree === true) return true
      return Array.isArray(task.runHistory) && task.runHistory.some(run => run?.reusedWorktree === true)
    }

    function taskRetryCount(task) {
      if (!task || typeof task !== 'object') return 0
      const attempts = Number.isInteger(task.attempts) && task.attempts > 0 ? task.attempts : 0
      const histLen = Array.isArray(task.runHistory) ? task.runHistory.length : 0
      return Math.max(attempts, histLen)
    }

    function dagTaskStatusColor(task) {
      if (!task || typeof task !== 'object') return 'var(--dsw-alias-label-tertiary)'
      if (task.status === 'in_progress') return 'var(--dsw-alias-state-business-primary)'
      if (task.status === 'completed') return 'var(--dsw-alias-state-success-primary)'
      if (task.status === 'failed' || task.status === 'stalled' || task.integrationStatus === 'failed' || task.integrationStatus === 'out_of_scope') {
        return 'var(--dsw-alias-state-error-primary)'
      }
      if (task.status === 'blocked' || task.integrationStatus === 'conflict' || isProblemTask(task)) {
        return 'var(--dsw-alias-state-warn-label)'
      }
      return 'var(--dsw-alias-label-tertiary)'
    }

    function dagMilestoneStatusColor(status) {
      if (status === 'validated') return 'var(--dsw-alias-state-success-primary)'
      if (status === 'failed') return 'var(--dsw-alias-state-error-primary)'
      if (status === 'active') return 'var(--dsw-alias-state-business-primary)'
      return 'var(--dsw-alias-label-tertiary)'
    }

    function dagTaskSortRank(node) {
      if (node.critical) return 0
      const task = node.task
      if (task.status === 'in_progress') return 1
      if (isProblemTask(task)) return 2
      if (task.status === 'pending' || !task.status) return 3
      if (task.status === 'completed') return 4
      return 5
    }

    /**
     * Pure cycle-safe Task Dependency DAG + Critical Path layout analyzer.
     * Groups nodes into horizontal Milestone swimlanes with smooth cubic Bezier edges.
     */
    function computeTaskDagLayout(tasks, milestones) {
      const rawTasks = Array.isArray(tasks) ? tasks : []
      const rawMilestones = Array.isArray(milestones) ? milestones : []
      const validTasks = []
      const taskById = new Map()
      const taskOrder = new Map()

      for (const task of rawTasks) {
        if (!task || typeof task !== 'object') continue
        const id = typeof task.id === 'string' ? task.id.trim() : ''
        if (!id || taskById.has(id)) continue
        taskById.set(id, task)
        taskOrder.set(id, validTasks.length)
        validTasks.push(task)
      }

      if (validTasks.length === 0) {
        return {
          lanes: [],
          nodes: [],
          edges: [],
          criticalTaskIds: [],
          criticalTaskSet: new Set(),
          criticalPathLength: 0,
          criticalWeightMs: 0,
          width: 640,
          height: 140,
        }
      }

      // Collect directed dependency edges (blockedBy) and supersedes lineage edges.
      const rawEdges = []
      const edgeSeen = new Set()
      const allParents = new Map()
      const depChildren = new Map()
      const depParents = new Map()
      for (const task of validTasks) {
        allParents.set(task.id, [])
        depChildren.set(task.id, [])
        depParents.set(task.id, [])
      }

      const addEdge = (from, to, kind) => {
        if (!from || !to || from === to) return
        if (!taskById.has(from) || !taskById.has(to)) return
        const key = `${kind}:${from}->${to}`
        if (edgeSeen.has(key)) return
        edgeSeen.add(key)
        rawEdges.push({ id: key, from, to, kind })
        allParents.get(to).push(from)
        if (kind === 'dependency') {
          depChildren.get(from).push(to)
          depParents.get(to).push(from)
        }
      }

      for (const task of validTasks) {
        if (Array.isArray(task.blockedBy)) {
          for (const rawDep of task.blockedBy) {
            const depId = typeof rawDep === 'string' ? rawDep.trim() : ''
            if (depId) addEdge(depId, task.id, 'dependency')
          }
        }
        const supBy = typeof task.supersededBy === 'string' ? task.supersededBy.trim() : ''
        if (supBy) addEdge(task.id, supBy, 'supersedes')
        if (Array.isArray(task.supersedesTaskIds)) {
          for (const rawOld of task.supersedesTaskIds) {
            const oldId = typeof rawOld === 'string' ? rawOld.trim() : ''
            if (oldId) addEdge(oldId, task.id, 'supersedes')
          }
        }
      }

      // 1. Cycle-safe topological depth computation with explicit visited/visiting guards.
      const depthMemo = new Map()
      const depthVisiting = new Set()

      function computeDepth(id) {
        if (depthMemo.has(id)) return depthMemo.get(id)
        if (depthVisiting.has(id)) return 0
        depthVisiting.add(id)
        let maxParent = -1
        for (const parentId of allParents.get(id) || []) {
          if (depthVisiting.has(parentId)) continue
          const d = computeDepth(parentId)
          if (d > maxParent) maxParent = d
        }
        depthVisiting.delete(id)
        const depth = maxParent + 1
        depthMemo.set(id, depth)
        return depth
      }

      for (const task of validTasks) {
        computeDepth(task.id)
      }

      // 2. Break any dependency back-edges via 3-color DFS so longest-path DP is strictly acyclic.
      const dfsColor = new Map() // 0/undefined: unvisited, 1: visiting, 2: visited
      const cyclicEdgeKeys = new Set()
      const acyclicDepChildren = new Map()
      for (const task of validTasks) acyclicDepChildren.set(task.id, [])

      function visitDeps(id) {
        dfsColor.set(id, 1)
        for (const nextId of depChildren.get(id) || []) {
          const state = dfsColor.get(nextId) || 0
          if (state === 1) {
            cyclicEdgeKeys.add(`dependency:${id}->${nextId}`)
          } else {
            acyclicDepChildren.get(id).push(nextId)
            if (state === 0) visitDeps(nextId)
          }
        }
        dfsColor.set(id, 2)
      }

      for (const task of validTasks) {
        if (!dfsColor.has(task.id)) visitDeps(task.id)
      }

      // 3. Longest dependency chain (weighted by duration when started, else task count).
      const durationById = new Map()
      let hasAnyDuration = false
      for (const task of validTasks) {
        const dur = taskMeasuredDurationMs(task)
        durationById.set(task.id, dur)
        if (dur > 0) hasAnyDuration = true
      }

      const nodeWeight = id => {
        if (!hasAnyDuration) return 1
        const dur = durationById.get(id) || 0
        return dur > 0 ? dur : 1
      }

      const cpMemo = new Map()
      const cpVisiting = new Set()

      function longestChainFrom(id) {
        if (cpMemo.has(id)) return cpMemo.get(id)
        if (cpVisiting.has(id)) return { weight: 0, count: 0, path: [] }
        cpVisiting.add(id)
        let bestChild = null
        for (const nextId of acyclicDepChildren.get(id) || []) {
          if (cpVisiting.has(nextId)) continue
          const candidate = longestChainFrom(nextId)
          if (
            !bestChild
            || candidate.weight > bestChild.weight
            || (candidate.weight === bestChild.weight && candidate.count > bestChild.count)
          ) {
            bestChild = candidate
          }
        }
        cpVisiting.delete(id)
        const ownWeight = nodeWeight(id)
        const result = bestChild
          ? { weight: ownWeight + bestChild.weight, count: 1 + bestChild.count, path: [id, ...bestChild.path] }
          : { weight: ownWeight, count: 1, path: [id] }
        cpMemo.set(id, result)
        return result
      }

      let bestChain = { weight: 0, count: 0, path: [] }
      for (const task of validTasks) {
        const candidate = longestChainFrom(task.id)
        if (
          candidate.weight > bestChain.weight
          || (candidate.weight === bestChain.weight && candidate.count > bestChain.count)
        ) {
          bestChain = candidate
        }
      }

      const criticalTaskIds = bestChain.path
      const criticalTaskSet = new Set(criticalTaskIds)
      const criticalPathLength = criticalTaskIds.length
      const criticalWeightMs = criticalTaskIds.reduce((sum, id) => sum + (durationById.get(id) || 0), 0)
      const criticalEdgeKeys = new Set()
      for (let i = 0; i < criticalTaskIds.length - 1; i++) {
        criticalEdgeKeys.add(`${criticalTaskIds[i]}->${criticalTaskIds[i + 1]}`)
      }

      // 4. Organize horizontal Milestone swimlanes.
      const laneDefs = []
      const laneDefById = new Map()
      const sortedMilestones = [...rawMilestones]
        .filter(ms => ms && typeof ms === 'object' && typeof ms.id === 'string' && ms.id.trim())
        .sort((a, b) => {
          const ao = Number.isFinite(Number(a.order)) ? Number(a.order) : Number.MAX_SAFE_INTEGER
          const bo = Number.isFinite(Number(b.order)) ? Number(b.order) : Number.MAX_SAFE_INTEGER
          return ao - bo
        })

      for (const ms of sortedMilestones) {
        const id = ms.id.trim()
        if (laneDefById.has(id)) continue
        const def = {
          id,
          title: typeof ms.title === 'string' && ms.title.trim() ? ms.title.trim() : id,
          status: typeof ms.status === 'string' && ms.status ? ms.status : 'active',
          tasks: [],
        }
        laneDefById.set(id, def)
        laneDefs.push(def)
      }

      for (const task of validTasks) {
        const msId = typeof task.milestoneId === 'string' && task.milestoneId.trim() ? task.milestoneId.trim() : 'M1'
        let def = laneDefById.get(msId)
        if (!def) {
          def = { id: msId, title: msId, status: 'active', tasks: [] }
          laneDefById.set(msId, def)
          laneDefs.push(def)
        }
        def.tasks.push(task)
      }

      // Compute max column across the entire DAG so every lane spans the same clean width.
      let maxCol = 0
      for (const task of validTasks) {
        const col = depthMemo.get(task.id) ?? 0
        if (col > maxCol) maxCol = col
      }

      const contentRight = DAG_PAD_X + DAG_LANE_LABEL_W + (maxCol + 1) * DAG_NODE_W + maxCol * DAG_COL_GAP
      const width = Math.max(640, contentRight + DAG_PAD_X)
      const laneWidth = width - DAG_PAD_X * 2

      const lanes = []
      const nodes = []
      const nodeById = new Map()
      let cursorY = DAG_PAD_Y

      for (const def of laneDefs) {
        const colsMap = new Map()
        for (const task of def.tasks) {
          const col = depthMemo.get(task.id) ?? 0
          if (!colsMap.has(col)) colsMap.set(col, [])
          colsMap.get(col).push({
            id: task.id,
            task,
            milestoneId: def.id,
            col,
            critical: criticalTaskSet.has(task.id),
            isFix: task.origin === 'fix',
            isSuperseded: Boolean(task.supersededBy),
            hasWarmRetry: taskHasWarmRetry(task),
            retryCount: taskRetryCount(task),
            blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy.filter(Boolean) : [],
            supersededBy: task.supersededBy || null,
            durationMs: durationById.get(task.id) || 0,
          })
        }

        let laneRowCount = 1
        for (const colItems of colsMap.values()) {
          colItems.sort((a, b) => {
            const rankDiff = dagTaskSortRank(a) - dagTaskSortRank(b)
            if (rankDiff !== 0) return rankDiff
            return (taskOrder.get(a.id) ?? 0) - (taskOrder.get(b.id) ?? 0)
          })
          if (colItems.length > laneRowCount) laneRowCount = colItems.length
        }

        const laneHeight = DAG_LANE_PAD_Y * 2 + laneRowCount * DAG_NODE_H + Math.max(0, laneRowCount - 1) * DAG_ROW_GAP
        let done = 0
        let running = 0
        let problems = 0
        for (const task of def.tasks) {
          if (task.status === 'completed') done += 1
          else if (task.status === 'in_progress') running += 1
          else if (isProblemTask(task)) problems += 1
        }

        lanes.push({
          id: def.id,
          title: def.title,
          status: def.status,
          x: DAG_PAD_X,
          y: cursorY,
          width: laneWidth,
          height: laneHeight,
          total: def.tasks.length,
          done,
          running,
          problems,
          rowCount: laneRowCount,
        })

        const sortedCols = [...colsMap.keys()].sort((a, b) => a - b)
        for (const col of sortedCols) {
          const colItems = colsMap.get(col)
          for (let row = 0; row < colItems.length; row++) {
            const item = colItems[row]
            const x = DAG_PAD_X + DAG_LANE_LABEL_W + col * (DAG_NODE_W + DAG_COL_GAP)
            const y = cursorY + DAG_LANE_PAD_Y + row * (DAG_NODE_H + DAG_ROW_GAP)
            const placed = {
              ...item,
              row,
              x,
              y,
              w: DAG_NODE_W,
              h: DAG_NODE_H,
            }
            nodes.push(placed)
            nodeById.set(placed.id, placed)
          }
        }

        cursorY += laneHeight + DAG_LANE_GAP
      }

      const height = Math.max(140, cursorY - DAG_LANE_GAP + DAG_PAD_Y)

      // 5. Build smooth cubic Bezier edges.
      const edges = []
      for (const rawEdge of rawEdges) {
        const src = nodeById.get(rawEdge.from)
        const dst = nodeById.get(rawEdge.to)
        if (!src || !dst) continue
        const isCritical = rawEdge.kind === 'dependency' && criticalEdgeKeys.has(`${rawEdge.from}->${rawEdge.to}`)
        const isCyclic = cyclicEdgeKeys.has(rawEdge.id)
        let x1
        let y1
        let x2
        let y2
        let path

        if (dst.x >= src.x + src.w - 8) {
          x1 = src.x + src.w
          y1 = src.y + src.h / 2
          x2 = dst.x
          y2 = dst.y + dst.h / 2
          const dx = Math.max(28, Math.min(110, (x2 - x1) * 0.5))
          path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
        } else {
          x1 = src.x + src.w / 2
          y1 = src.y + src.h
          x2 = dst.x + dst.w / 2
          y2 = dst.y + dst.h
          const archY = Math.max(y1, y2) + 26
          path = `M ${x1} ${y1} C ${x1} ${archY}, ${x2} ${archY}, ${x2} ${y2}`
        }

        edges.push({
          id: rawEdge.id,
          from: rawEdge.from,
          to: rawEdge.to,
          kind: rawEdge.kind,
          critical: isCritical,
          cyclic: isCyclic,
          x1,
          y1,
          x2,
          y2,
          path,
        })
      }

      return {
        lanes,
        nodes,
        edges,
        criticalTaskIds,
        criticalTaskSet,
        criticalPathLength,
        criticalWeightMs,
        width,
        height,
      }
    }

    /**
     * Interactive Task Dependency DAG + Critical Path SVG visualization.
     */
    function MissionDagGraph({ tasks, milestones, selectedTaskId, hoveredTaskId, onSelectTask, onHoverTask, t }) {
      const markerPrefix = usePanelId('mp-dag')
      const layout = React.useMemo(
        () => computeTaskDagLayout(tasks, milestones),
        [tasks, milestones],
      )

      const title = dagGanttT(t, 'cockpit.dag.title', 'Task Dependency DAG & Critical Path')

      if (layout.nodes.length === 0) {
        return h('section', {
          className: 'mp-dag-card',
          'data-mission-dag': 'empty',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            padding: '12px 14px',
            borderRadius: '10px',
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)',
            minWidth: 0,
          },
        },
          h('p', { style: S.title }, title),
          h('p', { style: S.note }, dagGanttT(
            t,
            'cockpit.dag.empty',
            'No mission tasks yet. Once the plan defines tasks and milestones, their dependency DAG and critical path appear here.',
          )))
      }

      const activeFocusId = hoveredTaskId || selectedTaskId || null
      const connectedNodeIds = new Set()
      if (activeFocusId) {
        connectedNodeIds.add(activeFocusId)
        for (const edge of layout.edges) {
          if (edge.from === activeFocusId) connectedNodeIds.add(edge.to)
          if (edge.to === activeFocusId) connectedNodeIds.add(edge.from)
        }
      }

      const criticalDurText = layout.criticalWeightMs > 0 ? formatWireDuration(layout.criticalWeightMs) : null
      const criticalBadgeText = criticalDurText
        ? dagGanttT(t, 'cockpit.dag.criticalSummaryWithTime', 'Critical path: {count} task(s) · {duration}', {
          count: layout.criticalPathLength,
          duration: criticalDurText,
        })
        : dagGanttT(t, 'cockpit.dag.criticalSummary', 'Critical path: {count} task(s)', {
          count: layout.criticalPathLength,
        })

      const arrowDefaultId = `${markerPrefix}-arrow`
      const arrowCriticalId = `${markerPrefix}-arrow-critical`
      const arrowSupersedesId = `${markerPrefix}-arrow-supersedes`

      const nonCriticalEdges = layout.edges.filter(edge => !edge.critical)
      const criticalEdges = layout.edges.filter(edge => edge.critical)
      const orderedEdges = [...nonCriticalEdges, ...criticalEdges]

      const renderLegendSwatch = (kind, label) => {
        let swatch
        if (kind === 'critical') {
          swatch = h('span', {
            'aria-hidden': 'true',
            style: {
              display: 'inline-block',
              width: '16px',
              height: '3px',
              borderRadius: '2px',
              background: 'var(--dsw-alias-state-warn-label)',
            },
          })
        } else if (kind === 'waiting') {
          swatch = h('span', {
            'aria-hidden': 'true',
            style: {
              display: 'inline-block',
              width: '16px',
              height: '2px',
              background: 'var(--dsw-alias-border-l3)',
            },
          })
        } else if (kind === 'superseded') {
          swatch = h('span', {
            'aria-hidden': 'true',
            style: {
              display: 'inline-block',
              width: '16px',
              height: '0px',
              borderTop: '2px dashed var(--dsw-alias-label-tertiary)',
            },
          })
        } else {
          swatch = h('span', {
            'aria-hidden': 'true',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '10px',
              lineHeight: '12px',
              padding: '0 4px',
              borderRadius: '999px',
              background: 'var(--dsw-alias-state-business-tertiary)',
              color: 'var(--dsw-alias-state-business-primary)',
              fontWeight: 600,
            },
          }, '↻')
        }
        return h('span', {
          key: kind,
          className: 'mp-dag-legend-item',
          style: { display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap' },
        }, swatch, h('span', null, label))
      }

      return h('section', {
        className: 'mp-dag-card',
        'data-mission-dag': 'ready',
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          padding: '12px 14px',
          borderRadius: '10px',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
          minWidth: 0,
        },
      },
        h('div', {
          className: 'mp-dag-header',
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            flexWrap: 'wrap',
            minWidth: 0,
          },
        },
          h('div', { style: S.row },
            h('p', { style: S.title }, title),
            h('span', { style: S.pill }, dagGanttT(t, 'cockpit.dag.taskCount', '{count} task(s)', { count: layout.nodes.length })),
            layout.criticalPathLength > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn },
                'data-mission-dag-critical-count': String(layout.criticalPathLength),
              }, criticalBadgeText)
              : null),
          h('div', {
            className: 'mp-dag-legend',
            'data-mission-dag-legend': '',
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              flexWrap: 'wrap',
              fontSize: '11px',
              color: 'var(--dsw-alias-label-secondary)',
            },
          },
            renderLegendSwatch('critical', dagGanttT(t, 'cockpit.dag.legend.critical', 'Critical Path')),
            renderLegendSwatch('waiting', dagGanttT(t, 'cockpit.dag.legend.waiting', 'Waiting / blockedBy')),
            renderLegendSwatch('superseded', dagGanttT(t, 'cockpit.dag.legend.superseded', 'Superseded / Fix')),
            renderLegendSwatch('warm', dagGanttT(t, 'cockpit.dag.legend.warmRetry', 'Warm Retry')))),
        h('div', {
          className: 'mp-dag-scroll',
          style: {
            width: '100%',
            overflowX: 'auto',
            overflowY: 'hidden',
            borderRadius: '8px',
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-2)',
            minWidth: 0,
          },
        },
          h('svg', {
            className: 'mp-dag-svg',
            'data-mission-dag-svg': '',
            viewBox: `0 0 ${layout.width} ${layout.height}`,
            width: layout.width,
            height: layout.height,
            role: 'img',
            'aria-label': dagGanttT(t, 'cockpit.dag.svgAria', 'Mission task dependency graph grouped by milestone'),
            style: { display: 'block', minWidth: `${layout.width}px`, height: `${layout.height}px` },
          },
            h('defs', null,
              h('marker', {
                id: arrowDefaultId,
                viewBox: '0 0 10 10',
                refX: '8.5',
                refY: '5',
                markerWidth: '6',
                markerHeight: '6',
                orient: 'auto-start-reverse',
              },
                h('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: 'var(--dsw-alias-border-l3)' })),
              h('marker', {
                id: arrowCriticalId,
                viewBox: '0 0 10 10',
                refX: '8.5',
                refY: '5',
                markerWidth: '6.5',
                markerHeight: '6.5',
                orient: 'auto-start-reverse',
              },
                h('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: 'var(--dsw-alias-state-warn-label)' })),
              h('marker', {
                id: arrowSupersedesId,
                viewBox: '0 0 10 10',
                refX: '8.5',
                refY: '5',
                markerWidth: '6',
                markerHeight: '6',
                orient: 'auto-start-reverse',
              },
                h('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: 'var(--dsw-alias-label-tertiary)' }))),
            // Horizontal Milestone swimlane backgrounds
            ...layout.lanes.map((lane, idx) => h('g', {
              key: `lane-${lane.id}`,
              className: 'mp-dag-lane',
              'data-mission-dag-lane': lane.id,
            },
              h('rect', {
                x: lane.x,
                y: lane.y,
                width: lane.width,
                height: lane.height,
                rx: 8,
                ry: 8,
                fill: idx % 2 === 0 ? 'var(--dsw-alias-bg-layer-1)' : 'var(--dsw-alias-bg-layer-2)',
                stroke: 'var(--dsw-alias-border-l1)',
                strokeWidth: 1,
              }),
              h('line', {
                x1: lane.x + DAG_LANE_LABEL_W - 10,
                y1: lane.y + 8,
                x2: lane.x + DAG_LANE_LABEL_W - 10,
                y2: lane.y + lane.height - 8,
                stroke: 'var(--dsw-alias-border-l1)',
                strokeWidth: 1,
                strokeDasharray: '3 3',
              }),
              h('circle', {
                cx: lane.x + 16,
                cy: lane.y + 22,
                r: 4,
                fill: dagMilestoneStatusColor(lane.status),
              }),
              h('text', {
                x: lane.x + 26,
                y: lane.y + 26,
                fontSize: 12,
                fontWeight: 700,
                fill: 'var(--dsw-alias-label-primary)',
              }, clipDagText(lane.id, 10)),
              h('text', {
                x: lane.x + 12,
                y: lane.y + 44,
                fontSize: 10,
                fill: 'var(--dsw-alias-label-secondary)',
              }, clipDagText(lane.title !== lane.id ? lane.title : '', 14)),
              h('text', {
                x: lane.x + 12,
                y: lane.y + 60,
                fontSize: 10,
                fill: 'var(--dsw-alias-label-tertiary)',
              }, `${lane.done}/${lane.total}`))),
            // Smooth cubic Bezier edges
            ...orderedEdges.map(edge => {
              const isConnected = activeFocusId ? (edge.from === activeFocusId || edge.to === activeFocusId) : false
              const isDimmed = Boolean(activeFocusId && !isConnected && !edge.critical)
              const stroke = edge.critical
                ? 'var(--dsw-alias-state-warn-label)'
                : isConnected
                  ? 'var(--dsw-alias-state-business-primary)'
                  : edge.kind === 'supersedes'
                    ? 'var(--dsw-alias-label-tertiary)'
                    : 'var(--dsw-alias-border-l3)'
              const markerEnd = edge.critical
                ? `url(#${arrowCriticalId})`
                : edge.kind === 'supersedes'
                  ? `url(#${arrowSupersedesId})`
                  : `url(#${arrowDefaultId})`
              const edgeClass = [
                'mp-dag-edge',
                edge.critical ? 'mp-dag-edge-critical' : '',
                edge.kind === 'supersedes' ? 'mp-dag-edge-supersedes' : '',
                isDimmed ? 'mp-dag-edge-dim' : '',
              ].filter(Boolean).join(' ')
              return h('path', {
                key: `edge-${edge.id}`,
                className: edgeClass,
                'data-mission-dag-edge': edge.id,
                'data-edge-kind': edge.kind,
                'data-critical': edge.critical ? 'true' : undefined,
                d: edge.path,
                fill: 'none',
                stroke,
                strokeWidth: edge.critical ? 2.25 : (isConnected ? 1.8 : 1.35),
                strokeDasharray: edge.kind === 'supersedes' ? '5 4' : undefined,
                strokeOpacity: isDimmed ? 0.25 : (edge.critical ? 0.95 : 0.85),
                markerEnd,
              })
            }),
            // Clickable task nodes
            ...layout.nodes.map(node => {
              const task = node.task
              const isSelected = selectedTaskId === node.id
              const isHovered = hoveredTaskId === node.id
              const isDimmed = Boolean(hoveredTaskId && !connectedNodeIds.has(node.id))
              const statusColor = dagTaskStatusColor(task)
              const statusText = taskStatusLabel(task.status, t)
              const durationText = node.durationMs > 0 ? formatWireDuration(node.durationMs) : null
              const modeBadge = node.isFix
                ? dagGanttT(t, 'cockpit.dag.badge.fix', 'FIX')
                : task.mode === 'readonly'
                  ? dagGanttT(t, 'cockpit.dag.badge.readonly', 'RO')
                  : task.mode === 'worktree'
                    ? dagGanttT(t, 'cockpit.dag.badge.worktree', 'WT')
                    : ''

              const fill = isSelected
                ? 'var(--dsw-alias-state-business-tertiary)'
                : isHovered
                  ? 'var(--dsw-alias-interactive-bg-hover)'
                  : 'var(--dsw-alias-bg-layer-2)'
              const stroke = isSelected
                ? 'var(--dsw-alias-state-business-primary)'
                : node.critical
                  ? 'var(--dsw-alias-state-warn-label)'
                  : isProblemTask(task)
                    ? 'var(--dsw-alias-state-error-primary)'
                    : task.status === 'in_progress'
                      ? 'var(--dsw-alias-state-business-primary)'
                      : 'var(--dsw-alias-border-l2)'
              const strokeWidth = isSelected ? 2 : (node.critical ? 1.8 : 1)

              const ariaLabel = node.critical
                ? dagGanttT(t, 'cockpit.dag.nodeAriaCritical', 'Task {id}: {subject} ({status}, on critical path)', {
                  id: node.id,
                  subject: task.subject || node.id,
                  status: statusText,
                })
                : dagGanttT(t, 'cockpit.dag.nodeAria', 'Task {id}: {subject} ({status})', {
                  id: node.id,
                  subject: task.subject || node.id,
                  status: statusText,
                })

              const tooltipParts = [
                `${node.id} · ${task.subject || ''}`,
                `${statusText}${durationText ? ` · ${durationText}` : ''}`,
                node.critical ? dagGanttT(t, 'cockpit.dag.legend.critical', 'Critical Path') : null,
                node.hasWarmRetry ? dagGanttT(t, 'cockpit.dag.badge.warmRetry', 'Warm Retry') : null,
                node.isSuperseded ? `${dagGanttT(t, 'cockpit.dag.badge.superseded', 'Superseded')} → ${node.supersededBy}` : null,
              ].filter(Boolean)

              const nodeClass = [
                'mp-dag-node',
                'mp-control',
                node.critical ? 'mp-dag-node-critical' : '',
                isSelected ? 'mp-dag-node-selected' : '',
                node.isSuperseded ? 'mp-dag-node-superseded' : '',
              ].filter(Boolean).join(' ')

              const metaParts = [
                statusText,
                durationText,
                node.blockedBy.length > 0 ? `←${node.blockedBy.length}` : null,
              ].filter(Boolean).join(' · ')

              // Right-aligned markers: compact non-overlapping layout from right edge
              let rightCursor = node.x + node.w - 8
              const modeBadgeEl = modeBadge
                ? (() => {
                  const rx = rightCursor - 22
                  rightCursor = rx - 4
                  return h('g', null,
                    h('rect', {
                      x: rx,
                      y: node.y + 9,
                      width: 22,
                      height: 14,
                      rx: 4,
                      fill: node.isFix ? 'var(--dsw-alias-state-warn-tertiary)' : 'var(--dsw-alias-bg-layer-3)',
                    }),
                    h('text', {
                      x: rx + 11,
                      y: node.y + 19,
                      textAnchor: 'middle',
                      fontSize: 8.5,
                      fontWeight: 600,
                      fill: node.isFix ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-label-secondary)',
                    }, clipDagText(modeBadge, 4)))
                })()
                : null
              const criticalStarEl = node.critical
                ? (() => {
                  const tx = rightCursor
                  rightCursor -= 13
                  return h('text', {
                    x: tx,
                    y: node.y + 20,
                    textAnchor: 'end',
                    fontSize: 11,
                    fontWeight: 700,
                    fill: 'var(--dsw-alias-state-warn-label)',
                  }, '★')
                })()
                : null
              const retryMarkerEl = node.hasWarmRetry
                ? h('text', {
                  x: rightCursor,
                  y: node.y + 20,
                  textAnchor: 'end',
                  fontSize: 10,
                  fontWeight: 700,
                  fill: 'var(--dsw-alias-state-business-primary)',
                }, node.retryCount > 1 ? `↻${node.retryCount}` : '↻')
                : (node.retryCount > 1
                  ? h('text', {
                    x: rightCursor,
                    y: node.y + 20,
                    textAnchor: 'end',
                    fontSize: 10,
                    fill: 'var(--dsw-alias-state-warn-label)',
                  }, `×${node.retryCount}`)
                  : null)

              return h('g', {
                key: `node-${node.id}`,
                className: nodeClass,
                role: 'button',
                tabIndex: 0,
                'aria-label': ariaLabel,
                'aria-pressed': isSelected,
                'data-mission-dag-node': node.id,
                'data-critical': node.critical ? 'true' : undefined,
                'data-status': task.status || 'pending',
                'data-selected': isSelected ? 'true' : undefined,
                'data-superseded': node.isSuperseded ? 'true' : undefined,
                'data-warm-retry': node.hasWarmRetry ? 'true' : undefined,
                opacity: isDimmed ? 0.45 : (node.isSuperseded ? 0.72 : 1),
                style: { cursor: 'pointer' },
                onClick: () => { if (typeof onSelectTask === 'function') onSelectTask(node.id) },
                onKeyDown: event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    if (typeof event.preventDefault === 'function') event.preventDefault()
                    if (typeof onSelectTask === 'function') onSelectTask(node.id)
                  }
                },
                onMouseEnter: () => { if (typeof onHoverTask === 'function') onHoverTask(node.id) },
                onMouseLeave: () => { if (typeof onHoverTask === 'function') onHoverTask(null) },
                onFocus: () => { if (typeof onHoverTask === 'function') onHoverTask(node.id) },
                onBlur: () => { if (typeof onHoverTask === 'function') onHoverTask(null) },
              },
                h('title', null, tooltipParts.join('\n')),
                h('rect', {
                  className: 'mp-dag-node-rect',
                  x: node.x,
                  y: node.y,
                  width: node.w,
                  height: node.h,
                  rx: 8,
                  ry: 8,
                  fill,
                  stroke,
                  strokeWidth,
                  strokeDasharray: node.isSuperseded ? '4 3' : undefined,
                }),
                // Left status stripe
                h('rect', {
                  x: node.x + 1,
                  y: node.y + 8,
                  width: 3,
                  height: node.h - 16,
                  rx: 1.5,
                  fill: statusColor,
                }),
                // Top row: status dot + task id + markers
                h('circle', {
                  cx: node.x + 14,
                  cy: node.y + 16,
                  r: 3.5,
                  fill: statusColor,
                }),
                h('text', {
                  x: node.x + 23,
                  y: node.y + 20,
                  fontSize: 11,
                  fontWeight: 700,
                  fontFamily: 'monospace',
                  fill: 'var(--dsw-alias-label-primary)',
                }, clipDagText(node.id, 12)),
                // Right-aligned markers: critical star, warm retry, mode/fix badge
                retryMarkerEl,
                criticalStarEl,
                modeBadgeEl,
                // Middle row: truncated subject
                h('text', {
                  x: node.x + 12,
                  y: node.y + 38,
                  fontSize: 11,
                  fontWeight: 500,
                  fill: 'var(--dsw-alias-label-primary)',
                }, clipDagText(task.subject || node.id, 25)),
                // Bottom row: status · duration · deps
                h('text', {
                  x: node.x + 12,
                  y: node.y + 54,
                  fontSize: 9.5,
                  fill: 'var(--dsw-alias-label-secondary)',
                }, clipDagText(metaParts, 28)))
            }))))
    }

    function timelinePlanningLabel(job) {
      if (job?.role === 'research') {
        if (job.researchRole === 'codebase_scout') return 'Codebase Scout'
        if (job.researchRole === 'web_researcher') return 'Web Researcher'
        if (job.researchRole === 'capability_curator') return 'Capability Curator'
        return 'Research'
      }
      if (job?.role === 'planning_advisor' || job?.role === 'plan_advisor' || job?.role === 'advise') {
        return 'Plan Advisor'
      }
      if (job?.role === 'planning_critic') {
        return job.kind === 'advisor' ? 'Plan Advisor' : 'Plan Critic'
      }
      return job?.name ? `@${job.name}` : 'Planning'
    }

    function timelineValidationLabel(subKind, milestoneId, round) {
      let base = 'Validator'
      if (subKind === 'host_gate' || subKind === 'hostGate') base = 'Host Gate'
      else if (subKind === 'scrutiny') base = 'Scrutiny'
      else if (subKind === 'user_testing' || subKind === 'userTesting') base = 'User Testing'
      else if (subKind === 'both') base = 'Dual Validation'
      const suffix = [
        milestoneId ? String(milestoneId) : null,
        Number.isInteger(round) && round > 0 ? `R${round}` : null,
      ].filter(Boolean).join(' ')
      return suffix ? `${base} ${suffix}` : base
    }

    function packSubRows(segments) {
      const sorted = [...segments].sort((a, b) => (a.startedAt - b.startedAt) || (a.finishedAt - b.finishedAt))
      const rowEnds = []
      for (const seg of sorted) {
        let placedRow = -1
        for (let i = 0; i < rowEnds.length; i++) {
          if (rowEnds[i] <= seg.startedAt) {
            placedRow = i
            rowEnds[i] = seg.finishedAt
            break
          }
        }
        if (placedRow < 0) {
          placedRow = rowEnds.length
          rowEnds.push(seg.finishedAt)
        }
        seg.row = placedRow
      }
      return { segments: sorted, rowCount: Math.max(1, rowEnds.length) }
    }

    function computeTimelineTicks(minTs, maxTs, totalDurationMs, nowMs, hasActive, nowPct) {
      const candidates = [
        10_000,
        15_000,
        30_000,
        60_000,
        120_000,
        300_000,
        600_000,
        900_000,
        1_800_000,
        3_600_000,
        7_200_000,
      ]
      let step = candidates[candidates.length - 1]
      for (const c of candidates) {
        if (totalDurationMs / c <= 6) {
          step = c
          break
        }
      }
      if (totalDurationMs / step > 6) {
        step = Math.ceil(totalDurationMs / 5 / 60_000) * 60_000
      }

      const pctOf = ts => roundPct2(((ts - minTs) / totalDurationMs) * 100)
      const ticks = [{
        ts: minTs,
        offsetMs: 0,
        pct: 0,
        label: '0s',
        isNow: false,
      }]

      for (let offset = step; offset < totalDurationMs * 0.92; offset += step) {
        const ts = minTs + offset
        const pct = pctOf(ts)
        if (hasActive && nowPct !== null && Math.abs(pct - nowPct) < 7) continue
        ticks.push({
          ts,
          offsetMs: offset,
          pct,
          label: formatWireDuration(offset) || `${Math.round(offset / 1000)}s`,
          isNow: false,
        })
      }

      if (hasActive && nowPct !== null) {
        if (nowPct >= 93) {
          ticks.push({
            ts: nowMs,
            offsetMs: Math.max(0, nowMs - minTs),
            pct: nowPct,
            label: 'Now',
            isNow: true,
          })
        } else {
          ticks.push({
            ts: nowMs,
            offsetMs: Math.max(0, nowMs - minTs),
            pct: nowPct,
            label: 'Now',
            isNow: true,
          })
          ticks.push({
            ts: maxTs,
            offsetMs: totalDurationMs,
            pct: 100,
            label: formatWireDuration(totalDurationMs) || 'End',
            isNow: false,
          })
        }
      } else {
        ticks.push({
          ts: maxTs,
          offsetMs: totalDurationMs,
          pct: 100,
          label: formatWireDuration(totalDurationMs) || 'End',
          isNow: false,
        })
      }

      ticks.sort((a, b) => a.pct - b.pct)
      return ticks
    }

    /**
     * Pure timeline builder synthesizing horizontal swimlanes for Planning, Worker 1..N, and Validation.
     */
    function buildMissionTimelineLanes(mission, liveActivity, nowMs = Date.now()) {
      const safeNow = typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now()
      const rawLead = Number(mission?.workerSoftWrapUpLeadMs)
      const wrapUpLeadMs = Number.isFinite(rawLead) && rawLead > 0
        ? rawLead
        : DEFAULT_TIMELINE_WRAP_UP_LEAD_MS

      const activeJobs = mergeActiveJobs(mission, liveActivity)
      const recentJobs = Array.isArray(mission?.recentJobs) ? mission.recentJobs : []
      const tasks = Array.isArray(mission?.tasks) ? mission.tasks : []
      const validationHistory = Array.isArray(mission?.validationHistory) ? mission.validationHistory : []

      // 1. Planning lane segments (research / planning_critic / planning_advisor)
      const planningSegments = []
      const planningActiveKeys = new Set()

      for (let i = 0; i < activeJobs.length; i++) {
        const job = activeJobs[i]
        if (!job || !PLANNING_JOB_ROLES.has(job.role)) continue
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        if (job.runId) planningActiveKeys.add(`r:${job.runId}`)
        if (job.childId) planningActiveKeys.add(`c:${job.childId}`)
        const deadlineMs = Number.isFinite(Number(job.deadlineMs)) && Number(job.deadlineMs) > 0
          ? Number(job.deadlineMs)
          : 0
        planningSegments.push({
          id: `plan-active-${job.runId || job.childId || i}`,
          laneKind: 'planning',
          subKind: job.researchRole || job.role,
          label: timelinePlanningLabel(job),
          status: job.stallState === 'stalled' ? 'stalled' : (job.state || 'running'),
          verdict: null,
          active: true,
          startedAt,
          finishedAt: Math.max(startedAt, safeNow),
          durationMs: Math.max(0, safeNow - startedAt),
          deadlineMs,
          taskId: null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: Number.isInteger(job.retryAttempt) && job.retryAttempt > 0 ? job.retryAttempt : 0,
          reusedWorktree: false,
          stallState: job.stallState || 'healthy',
          currentTool: job.currentTool || null,
        })
      }

      for (let i = 0; i < recentJobs.length; i++) {
        const job = recentJobs[i]
        if (!job || !PLANNING_JOB_ROLES.has(job.role)) continue
        if ((job.runId && planningActiveKeys.has(`r:${job.runId}`)) || (job.childId && planningActiveKeys.has(`c:${job.childId}`))) {
          continue
        }
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        const rawEnd = parseTimelineTs(job.finishedAt)
        const finishedAt = rawEnd !== null && rawEnd >= startedAt ? rawEnd : startedAt + 1000
        planningSegments.push({
          id: `plan-recent-${job.runId || job.childId || i}`,
          laneKind: 'planning',
          subKind: job.researchRole || job.role,
          label: timelinePlanningLabel(job),
          status: job.error ? 'failed' : (job.state || 'completed'),
          verdict: null,
          active: false,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          deadlineMs: 0,
          taskId: null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: 0,
          reusedWorktree: false,
          stallState: 'healthy',
          currentTool: null,
        })
      }

      // 2. Worker segments from tasks[].runHistory, tasks[], activeJobs, and recentJobs
      const workerSegments = []
      const activeWorkerJobs = activeJobs.filter(job => job && !PLANNING_JOB_ROLES.has(job.role) && job.role !== 'validator')
      const activeWorkerByTaskId = new Map()
      const activeWorkerByChildId = new Map()
      const consumedActiveWorkerJobs = new Set()
      const coveredWorkerKeys = new Set()

      for (const job of activeWorkerJobs) {
        if (job.taskId && !activeWorkerByTaskId.has(job.taskId)) activeWorkerByTaskId.set(job.taskId, job)
        if (job.childId && !activeWorkerByChildId.has(job.childId)) activeWorkerByChildId.set(job.childId, job)
      }

      for (const task of tasks) {
        if (!task || typeof task !== 'object' || !task.id) continue
        const activeJob = activeWorkerByTaskId.get(task.id)
          || (task.childId ? activeWorkerByChildId.get(task.childId) : null)
          || null
        const history = Array.isArray(task.runHistory) ? task.runHistory : []
        const recordedRunSpans = []

        for (let idx = 0; idx < history.length; idx++) {
          const run = history[idx]
          if (!run || typeof run !== 'object') continue
          const rs = parseTimelineTs(run.startedAt)
          if (rs === null) continue
          const rawRe = parseTimelineTs(run.finishedAt)
          const re = rawRe !== null && rawRe >= rs ? rawRe : rs + 1000
          const attempt = Number.isInteger(run.attempt) && run.attempt > 0 ? run.attempt : idx + 1
          recordedRunSpans.push({ start: rs, end: re, childId: run.childId || null })
          if (run.childId) coveredWorkerKeys.add(`c:${run.childId}`)
          coveredWorkerKeys.add(`t:${task.id}:${Math.round(rs / 1000)}`)

          workerSegments.push({
            id: `worker-${task.id}-a${attempt}-${idx}`,
            laneKind: 'worker',
            subKind: task.mode || 'worker',
            label: `${task.id}${task.subject ? ` · ${clipDagText(task.subject, 20)}` : ''}`,
            shortLabel: task.id,
            status: run.status || 'failed',
            verdict: null,
            active: false,
            startedAt: rs,
            finishedAt: re,
            durationMs: Math.max(0, re - rs),
            deadlineMs: 0,
            taskId: task.id,
            milestoneId: task.milestoneId || 'M1',
            childId: run.childId || null,
            runId: null,
            route: run.route || task.route || null,
            retryAttempt: attempt > 1 ? attempt : 0,
            reusedWorktree: Boolean(run.reusedWorktree),
            stallState: 'healthy',
            currentTool: null,
          })
        }

        const isRunningTask = task.status === 'in_progress' || Boolean(activeJob)
        if (isRunningTask) {
          if (activeJob) consumedActiveWorkerJobs.add(activeJob)
          const startFromJob = parseTimelineTs(activeJob?.startedAt)
          const startFromTask = parseTimelineTs(task.startedAt)
          const taskDur = Number.isFinite(Number(task.durationMs)) && Number(task.durationMs) > 0
            ? Number(task.durationMs)
            : null
          const startedAt = startFromJob ?? startFromTask ?? (taskDur !== null ? Math.max(1, safeNow - taskDur) : null)
          if (startedAt !== null) {
            const deadlineMs = Number.isFinite(Number(activeJob?.deadlineMs)) && Number(activeJob.deadlineMs) > 0
              ? Number(activeJob.deadlineMs)
              : 0
            const attemptNum = Math.max(
              Number.isInteger(task.attempts) ? task.attempts : 0,
              history.length + 1,
              1,
            )
            const retryAttempt = Math.max(
              Number.isInteger(activeJob?.retryAttempt) && activeJob.retryAttempt > 0 ? activeJob.retryAttempt : 0,
              attemptNum > 1 ? attemptNum : 0,
            )
            const reusedWorktree = Boolean(activeJob?.reusedWorktree ?? task.reusedWorktree)
            const childId = activeJob?.childId || task.childId || null
            if (childId) coveredWorkerKeys.add(`c:${childId}`)
            if (activeJob?.runId) coveredWorkerKeys.add(`r:${activeJob.runId}`)
            coveredWorkerKeys.add(`t:${task.id}:${Math.round(startedAt / 1000)}`)

            workerSegments.push({
              id: `worker-${task.id}-live`,
              laneKind: 'worker',
              subKind: task.mode || activeJob?.mode || 'worker',
              label: `${task.id}${task.subject ? ` · ${clipDagText(task.subject, 20)}` : ''}`,
              shortLabel: task.id,
              status: activeJob?.stallState === 'stalled' ? 'stalled' : 'in_progress',
              verdict: null,
              active: true,
              startedAt,
              finishedAt: Math.max(startedAt, safeNow),
              durationMs: Math.max(0, safeNow - startedAt),
              deadlineMs,
              taskId: task.id,
              milestoneId: task.milestoneId || 'M1',
              childId,
              runId: activeJob?.runId || null,
              route: activeJob?.route || task.route || null,
              retryAttempt,
              reusedWorktree,
              stallState: activeJob?.stallState || 'healthy',
              currentTool: activeJob?.currentTool || null,
            })
          }
        } else {
          // Settled task — add its primary run if not already represented in runHistory
          const rawStart = parseTimelineTs(task.startedAt)
          const rawEnd = parseTimelineTs(task.finishedAt)
          const dur = Number.isFinite(Number(task.durationMs)) && Number(task.durationMs) >= 0
            ? Number(task.durationMs)
            : null
          let startedAt = rawStart
          let finishedAt = rawEnd
          if (startedAt !== null && (finishedAt === null || finishedAt < startedAt)) {
            finishedAt = dur !== null ? startedAt + dur : startedAt + 1000
          } else if (startedAt === null && finishedAt !== null && dur !== null) {
            startedAt = Math.max(1, finishedAt - dur)
          }

          if (startedAt !== null && finishedAt !== null) {
            const alreadyRecorded = recordedRunSpans.some(span =>
              (task.childId && span.childId && span.childId === task.childId)
              || Math.abs(span.start - startedAt) <= 1000)
            if (!alreadyRecorded) {
              const attemptNum = Number.isInteger(task.attempts) && task.attempts > 0 ? task.attempts : 1
              if (task.childId) coveredWorkerKeys.add(`c:${task.childId}`)
              coveredWorkerKeys.add(`t:${task.id}:${Math.round(startedAt / 1000)}`)
              workerSegments.push({
                id: `worker-${task.id}-final`,
                laneKind: 'worker',
                subKind: task.mode || 'worker',
                label: `${task.id}${task.subject ? ` · ${clipDagText(task.subject, 20)}` : ''}`,
                shortLabel: task.id,
                status: isProblemTask(task) ? (task.status || 'failed') : (task.status || 'completed'),
                verdict: null,
                active: false,
                startedAt,
                finishedAt,
                durationMs: Math.max(0, finishedAt - startedAt),
                deadlineMs: 0,
                taskId: task.id,
                milestoneId: task.milestoneId || 'M1',
                childId: task.childId || null,
                runId: null,
                route: task.route || null,
                retryAttempt: attemptNum > 1 ? attemptNum : 0,
                reusedWorktree: Boolean(task.reusedWorktree),
                stallState: 'healthy',
                currentTool: null,
              })
            }
          }
        }
      }

      // Any unconsumed active worker jobs (e.g., task not yet in projection)
      for (let i = 0; i < activeWorkerJobs.length; i++) {
        const job = activeWorkerJobs[i]
        if (consumedActiveWorkerJobs.has(job)) continue
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        const deadlineMs = Number.isFinite(Number(job.deadlineMs)) && Number(job.deadlineMs) > 0
          ? Number(job.deadlineMs)
          : 0
        if (job.childId) coveredWorkerKeys.add(`c:${job.childId}`)
        if (job.runId) coveredWorkerKeys.add(`r:${job.runId}`)
        workerSegments.push({
          id: `worker-job-${job.runId || job.childId || i}`,
          laneKind: 'worker',
          subKind: job.mode || 'worker',
          label: job.taskId || (job.name ? `@${job.name}` : 'Worker'),
          shortLabel: job.taskId || job.name || 'Worker',
          status: job.stallState === 'stalled' ? 'stalled' : 'in_progress',
          verdict: null,
          active: true,
          startedAt,
          finishedAt: Math.max(startedAt, safeNow),
          durationMs: Math.max(0, safeNow - startedAt),
          deadlineMs,
          taskId: job.taskId || null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: Number.isInteger(job.retryAttempt) && job.retryAttempt > 0 ? job.retryAttempt : 0,
          reusedWorktree: Boolean(job.reusedWorktree),
          stallState: job.stallState || 'healthy',
          currentTool: job.currentTool || null,
        })
      }

      // Any recent settled worker jobs not already covered by tasks[]
      for (let i = 0; i < recentJobs.length; i++) {
        const job = recentJobs[i]
        if (!job || PLANNING_JOB_ROLES.has(job.role) || job.role === 'validator') continue
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        if (
          (job.runId && coveredWorkerKeys.has(`r:${job.runId}`))
          || (job.childId && coveredWorkerKeys.has(`c:${job.childId}`))
          || (job.taskId && coveredWorkerKeys.has(`t:${job.taskId}:${Math.round(startedAt / 1000)}`))
        ) {
          continue
        }
        const rawEnd = parseTimelineTs(job.finishedAt)
        const finishedAt = rawEnd !== null && rawEnd >= startedAt ? rawEnd : startedAt + 1000
        workerSegments.push({
          id: `worker-recent-${job.runId || job.childId || i}`,
          laneKind: 'worker',
          subKind: job.mode || 'worker',
          label: job.taskId || (job.name ? `@${job.name}` : 'Worker'),
          shortLabel: job.taskId || job.name || 'Worker',
          status: job.error ? 'failed' : (job.state || 'completed'),
          verdict: null,
          active: false,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          deadlineMs: 0,
          taskId: job.taskId || null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: 0,
          reusedWorktree: Boolean(job.reusedWorktree),
          stallState: 'healthy',
          currentTool: null,
        })
      }

      // 3. Validation lane segments (validationHistory, lastValidation.hostGate, active/recent validator jobs)
      const validationSegments = []
      const validationCoveredKeys = new Set()

      for (let i = 0; i < validationHistory.length; i++) {
        const entry = validationHistory[i]
        if (!entry || typeof entry !== 'object') continue
        const dur = Number.isFinite(Number(entry.durationMs)) && Number(entry.durationMs) >= 0
          ? Number(entry.durationMs)
          : null
        const rawEnd = parseTimelineTs(entry.finishedAt) ?? parseTimelineTs(entry.at)
        const rawStart = parseTimelineTs(entry.startedAt)
        let startedAt = rawStart
        let finishedAt = rawEnd
        if (startedAt !== null && (finishedAt === null || finishedAt < startedAt)) {
          finishedAt = dur !== null ? startedAt + dur : startedAt + 5000
        } else if (startedAt === null && finishedAt !== null) {
          startedAt = dur !== null ? Math.max(1, finishedAt - dur) : Math.max(1, finishedAt - 5000)
        }
        if (startedAt === null || finishedAt === null) continue
        const subKind = entry.validatorKind || entry.kind || 'validator'
        const childId = entry.childId || entry.childIds?.scrutiny || entry.childIds?.userTesting || null
        if (childId) validationCoveredKeys.add(`c:${childId}`)
        validationCoveredKeys.add(`v:${subKind}:${Math.round(finishedAt / 1000)}`)

        const verdict = entry.verdict || null
        const status = verdict === 'PASS' || verdict === 'PASS_WITH_NOTES'
          ? 'completed'
          : verdict === 'RETRY'
            ? 'warn'
            : verdict === 'ERROR'
              ? 'failed'
              : 'completed'

        validationSegments.push({
          id: `val-hist-${subKind}-${entry.round ?? i}-${entry.attempt ?? 0}-${i}`,
          laneKind: 'validation',
          subKind,
          label: timelineValidationLabel(subKind, entry.milestoneId, entry.round),
          status,
          verdict,
          active: false,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          deadlineMs: 0,
          taskId: null,
          milestoneId: entry.milestoneId || null,
          round: Number.isInteger(entry.round) && entry.round > 0 ? entry.round : null,
          childId,
          runId: null,
          route: entry.route || null,
          retryAttempt: Number.isInteger(entry.attempt) && entry.attempt > 1 ? entry.attempt : 0,
          reusedWorktree: false,
          stallState: 'healthy',
          currentTool: null,
        })
      }

      const hostGate = mission?.lastValidation?.hostGate && typeof mission.lastValidation.hostGate === 'object'
        ? mission.lastValidation.hostGate
        : null
      if (hostGate) {
        const hgEnd = parseTimelineTs(hostGate.ranAt)
        if (hgEnd !== null && !validationCoveredKeys.has(`v:host_gate:${Math.round(hgEnd / 1000)}`)) {
          const hgDur = Number.isFinite(Number(hostGate.durationMs)) && Number(hostGate.durationMs) >= 0
            ? Number(hostGate.durationMs)
            : 2000
          const hgStart = Math.max(1, hgEnd - hgDur)
          const hgPass = hostGate.passed === true || hostGate.status === 'pass'
          const hgFail = hostGate.passed === false || hostGate.status === 'fail' || hostGate.status === 'error'
          validationSegments.push({
            id: `val-host-gate-${hostGate.runId || hgEnd}`,
            laneKind: 'validation',
            subKind: 'host_gate',
            label: timelineValidationLabel('host_gate', mission?.lastValidation?.milestoneId, mission?.lastValidation?.round),
            status: hgPass ? 'completed' : (hgFail ? 'failed' : 'pending'),
            verdict: hgPass ? 'PASS' : (hgFail ? 'ERROR' : null),
            active: false,
            startedAt: hgStart,
            finishedAt: hgEnd,
            durationMs: Math.max(0, hgEnd - hgStart),
            deadlineMs: 0,
            taskId: null,
            milestoneId: mission?.lastValidation?.milestoneId || null,
            round: Number.isInteger(mission?.lastValidation?.round) && mission.lastValidation.round > 0 ? mission.lastValidation.round : null,
            childId: null,
            runId: hostGate.runId || null,
            route: null,
            retryAttempt: 0,
            reusedWorktree: false,
            stallState: 'healthy',
            currentTool: null,
          })
        }
      }

      for (let i = 0; i < activeJobs.length; i++) {
        const job = activeJobs[i]
        if (!job || job.role !== 'validator') continue
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        if (job.childId) validationCoveredKeys.add(`c:${job.childId}`)
        if (job.runId) validationCoveredKeys.add(`r:${job.runId}`)
        const deadlineMs = Number.isFinite(Number(job.deadlineMs)) && Number(job.deadlineMs) > 0
          ? Number(job.deadlineMs)
          : 0
        const subKind = job.validatorKind || 'validator'
        validationSegments.push({
          id: `val-active-${job.runId || job.childId || i}`,
          laneKind: 'validation',
          subKind,
          label: timelineValidationLabel(subKind, job.milestoneId, null),
          status: job.stallState === 'stalled' ? 'stalled' : 'in_progress',
          verdict: null,
          active: true,
          startedAt,
          finishedAt: Math.max(startedAt, safeNow),
          durationMs: Math.max(0, safeNow - startedAt),
          deadlineMs,
          taskId: null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: Number.isInteger(job.retryAttempt) && job.retryAttempt > 0 ? job.retryAttempt : 0,
          reusedWorktree: false,
          stallState: job.stallState || 'healthy',
          currentTool: job.currentTool || null,
        })
      }

      for (let i = 0; i < recentJobs.length; i++) {
        const job = recentJobs[i]
        if (!job || job.role !== 'validator') continue
        if ((job.runId && validationCoveredKeys.has(`r:${job.runId}`)) || (job.childId && validationCoveredKeys.has(`c:${job.childId}`))) {
          continue
        }
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        const rawEnd = parseTimelineTs(job.finishedAt)
        const finishedAt = rawEnd !== null && rawEnd >= startedAt ? rawEnd : startedAt + 1000
        const subKind = job.validatorKind || 'validator'
        validationSegments.push({
          id: `val-recent-${job.runId || job.childId || i}`,
          laneKind: 'validation',
          subKind,
          label: timelineValidationLabel(subKind, job.milestoneId, null),
          status: job.error ? 'failed' : (job.state || 'completed'),
          verdict: null,
          active: false,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          deadlineMs: 0,
          taskId: null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: 0,
          reusedWorktree: false,
          stallState: 'healthy',
          currentTool: null,
        })
      }

      // 4. Assemble swimlanes: Planning -> Worker 1..N (interval packed) -> Validation
      const lanes = []

      if (planningSegments.length > 0) {
        const packed = packSubRows(planningSegments)
        lanes.push({
          id: 'planning',
          kind: 'planning',
          index: 0,
          label: 'Planning',
          rowCount: packed.rowCount,
          segments: packed.segments,
        })
      }

      if (workerSegments.length > 0) {
        const sortedWorkers = [...workerSegments].sort((a, b) =>
          (a.startedAt - b.startedAt)
          || (a.finishedAt - b.finishedAt)
          || String(a.taskId || '').localeCompare(String(b.taskId || '')))
        const workerSlots = []
        const slotEnds = []

        for (const seg of sortedWorkers) {
          let chosen = -1
          for (let i = 0; i < slotEnds.length; i++) {
            if (slotEnds[i] <= seg.startedAt) {
              chosen = i
              slotEnds[i] = seg.finishedAt
              break
            }
          }
          if (chosen < 0) {
            chosen = workerSlots.length
            workerSlots.push([])
            slotEnds.push(seg.finishedAt)
          }
          seg.row = 0
          workerSlots[chosen].push(seg)
        }

        for (let i = 0; i < workerSlots.length; i++) {
          lanes.push({
            id: `worker-${i + 1}`,
            kind: 'worker',
            index: i + 1,
            label: `Worker ${i + 1}`,
            rowCount: 1,
            segments: workerSlots[i],
          })
        }
      }

      if (validationSegments.length > 0) {
        const packed = packSubRows(validationSegments)
        lanes.push({
          id: 'validation',
          kind: 'validation',
          index: 0,
          label: 'Validation',
          rowCount: packed.rowCount,
          segments: packed.segments,
        })
      }

      if (lanes.length === 0) {
        return {
          minTs: null,
          maxTs: null,
          totalDurationMs: 0,
          nowPct: null,
          wrapUpLeadMs,
          lanes: [],
          ticks: [],
        }
      }

      // 5. Compute deadlineAt, softWrapUpAt, global [minTs, maxTs], and normalized percentages.
      let minTs = Number.POSITIVE_INFINITY
      let maxTs = Number.NEGATIVE_INFINITY
      let hasActive = false

      for (const lane of lanes) {
        for (const seg of lane.segments) {
          if (seg.startedAt < minTs) minTs = seg.startedAt
          if (seg.finishedAt > maxTs) maxTs = seg.finishedAt
          if (seg.active) {
            hasActive = true
            if (safeNow > maxTs) maxTs = safeNow
          }
          if (seg.active && seg.deadlineMs > 0) {
            seg.deadlineAt = seg.startedAt + seg.deadlineMs
            if (seg.laneKind === 'worker' && seg.deadlineMs >= MIN_WRAP_UP_DEADLINE_MS) {
              seg.softWrapUpAt = Math.max(seg.startedAt, seg.deadlineAt - wrapUpLeadMs)
              seg.wrapUpLeadMs = wrapUpLeadMs
            } else {
              seg.softWrapUpAt = null
              seg.wrapUpLeadMs = 0
            }
            seg.inWrapUpWindow = Boolean(seg.softWrapUpAt !== null && safeNow >= seg.softWrapUpAt && safeNow < seg.deadlineAt)
            seg.pastDeadline = Boolean(safeNow >= seg.deadlineAt)
            if (seg.deadlineAt > maxTs) maxTs = seg.deadlineAt
          } else {
            seg.deadlineAt = null
            seg.softWrapUpAt = null
            seg.wrapUpLeadMs = 0
            seg.inWrapUpWindow = false
            seg.pastDeadline = false
          }
        }
      }

      const totalDurationMs = Math.max(1000, maxTs - minTs)
      maxTs = minTs + totalDurationMs
      const pctOf = ts => roundPct2(((ts - minTs) / totalDurationMs) * 100)

      for (const lane of lanes) {
        for (const seg of lane.segments) {
          seg.startPct = pctOf(seg.startedAt)
          const endPct = pctOf(seg.finishedAt)
          seg.widthPct = roundPct2(Math.max(0.8, Math.min(100 - seg.startPct, endPct - seg.startPct)))
          seg.wrapUpPct = seg.softWrapUpAt !== null ? pctOf(seg.softWrapUpAt) : null
          seg.deadlinePct = seg.deadlineAt !== null ? pctOf(seg.deadlineAt) : null
        }
      }

      const nowPct = hasActive && safeNow >= minTs && safeNow <= maxTs ? pctOf(safeNow) : null
      const ticks = computeTimelineTicks(minTs, maxTs, totalDurationMs, safeNow, hasActive, nowPct)

      return {
        minTs,
        maxTs,
        totalDurationMs,
        nowPct,
        wrapUpLeadMs,
        lanes,
        ticks,
      }
    }

    function ganttBarTone(seg) {
      if (seg.status === 'failed' || seg.status === 'stalled' || seg.status === 'error' || seg.status === 'timeout' || seg.verdict === 'ERROR' || seg.pastDeadline) {
        return {
          className: 'mp-gantt-bar-error',
          background: 'var(--dsw-alias-bg-layer-1)',
          color: 'var(--dsw-alias-state-error-primary)',
          borderColor: 'var(--dsw-alias-state-error-primary)',
        }
      }
      if (seg.status === 'warn' || seg.status === 'blocked' || seg.status === 'retrying' || seg.verdict === 'RETRY' || seg.inWrapUpWindow || seg.stallState === 'warning') {
        return {
          className: 'mp-gantt-bar-warn',
          background: 'var(--dsw-alias-state-warn-tertiary)',
          color: 'var(--dsw-alias-state-warn-label)',
          borderColor: 'var(--dsw-alias-state-warn-label)',
        }
      }
      if (seg.active) {
        return {
          className: 'mp-gantt-bar-running',
          background: 'var(--dsw-alias-state-business-primary)',
          color: 'var(--dsw-alias-label-primary-foreground)',
          borderColor: 'var(--dsw-alias-state-business-primary)',
        }
      }
      if (seg.laneKind === 'planning') {
        return {
          className: 'mp-gantt-bar-planning',
          background: 'var(--dsw-alias-state-business-tertiary)',
          color: 'var(--dsw-alias-state-business-primary)',
          borderColor: 'var(--dsw-alias-state-business-primary)',
        }
      }
      return {
        className: 'mp-gantt-bar-done',
        background: 'var(--dsw-alias-state-success-tertiary)',
        color: 'var(--dsw-alias-state-success-primary)',
        borderColor: 'var(--dsw-alias-state-success-primary)',
      }
    }

    function localizedGanttLaneLabel(lane, t) {
      if (lane.kind === 'planning') return dagGanttT(t, 'cockpit.gantt.lane.planning', 'Planning')
      if (lane.kind === 'validation') return dagGanttT(t, 'cockpit.gantt.lane.validation', 'Validation')
      return dagGanttT(t, 'cockpit.gantt.lane.worker', 'Worker {index}', { index: lane.index })
    }

    function localizedGanttSegmentLabel(seg, t) {
      if (seg.laneKind === 'worker') return seg.shortLabel || seg.label
      if (seg.laneKind === 'validation') {
        let base = dagGanttT(t, 'cockpit.gantt.validator', 'Validator')
        if (seg.subKind === 'host_gate' || seg.subKind === 'hostGate') {
          base = dagGanttT(t, 'cockpit.gantt.hostGate', 'Host Gate')
        } else if (seg.subKind === 'scrutiny') {
          base = dagGanttT(t, 'cockpit.gantt.scrutiny', 'Scrutiny')
        } else if (seg.subKind === 'user_testing' || seg.subKind === 'userTesting') {
          base = dagGanttT(t, 'cockpit.gantt.userTesting', 'User Testing')
        }
        const suffix = [
          seg.milestoneId ? String(seg.milestoneId) : null,
          Number.isInteger(seg.round) && seg.round > 0 ? `R${seg.round}` : null,
        ].filter(Boolean).join(' ')
        return suffix ? `${base} ${suffix}` : base
      }
      if (seg.subKind === 'planning_advisor' || seg.subKind === 'plan_advisor' || seg.subKind === 'planning_critic' || seg.subKind === 'advise') {
        return dagGanttT(t, 'cockpit.gantt.advisor', 'Advisor')
      }
      return seg.label || dagGanttT(t, 'cockpit.gantt.scout', 'Scout')
    }

    /**
     * Live Swimlane Gantt Timeline for Planning, Workers, and Validation with Wrap-up & Deadline markers.
     */
    function MissionGanttTimeline({ mission, liveActivity, onSelectTask, onOpenSubagent, t, nowMs: propNowMs }) {
      const mergedLive = mergeActiveJobs(mission, liveActivity)
      const hasLiveRun = mergedLive.length > 0 || isMissionRunning(mission)
      useLiveTick(hasLiveRun && propNowMs === undefined)

      const nowMs = typeof propNowMs === 'number' && Number.isFinite(propNowMs) && propNowMs > 0
        ? propNowMs
        : Date.now()
      const timeline = buildMissionTimelineLanes(mission, liveActivity, nowMs)
      const title = dagGanttT(t, 'cockpit.gantt.title', 'Execution & Validation Timeline')

      if (timeline.lanes.length === 0) {
        return h('section', {
          className: 'mp-gantt-card',
          'data-mission-gantt': 'empty',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            padding: '12px 14px',
            borderRadius: '10px',
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)',
            minWidth: 0,
          },
        },
          h('p', { style: S.title }, title),
          h('p', { style: S.note }, dagGanttT(
            t,
            'cockpit.gantt.empty',
            'No timestamped agent runs yet. Live planning scouts, workers, and validators will populate this timeline as they run.',
          )))
      }

      let activeCount = 0
      for (const lane of timeline.lanes) {
        for (const seg of lane.segments) {
          if (seg.active) activeCount += 1
        }
      }

      const leadText = formatWireDuration(timeline.wrapUpLeadMs) || '240s'
      const spanText = formatWireDuration(timeline.totalDurationMs) || '0s'

      return h('section', {
        className: 'mp-gantt-card',
        'data-mission-gantt': 'ready',
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          padding: '12px 14px',
          borderRadius: '10px',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
          minWidth: 0,
        },
      },
        h('div', {
          className: 'mp-gantt-header',
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            flexWrap: 'wrap',
            minWidth: 0,
          },
        },
          h('div', { style: S.row },
            h('p', { style: S.title }, title),
            h('span', { style: S.pill }, dagGanttT(t, 'cockpit.gantt.span', 'Span: {duration}', { duration: spanText })),
            activeCount > 0
              ? h('span', { style: { ...S.pill, ...S.pillActive } }, dagGanttT(t, 'cockpit.gantt.activeCount', '{count} live', { count: activeCount }))
              : null),
          h('div', {
            className: 'mp-gantt-legend',
            'data-mission-gantt-legend': '',
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              flexWrap: 'wrap',
              fontSize: '11px',
              color: 'var(--dsw-alias-label-secondary)',
            },
          },
            h('span', { className: 'mp-gantt-legend-item', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' } },
              h('span', { 'aria-hidden': 'true', style: { display: 'inline-block', width: '10px', height: '8px', borderRadius: '2px', background: 'var(--dsw-alias-state-business-primary)' } }),
              dagGanttT(t, 'cockpit.gantt.legend.running', 'Running')),
            h('span', { className: 'mp-gantt-legend-item', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' } },
              h('span', { 'aria-hidden': 'true', style: { display: 'inline-block', width: '10px', height: '8px', borderRadius: '2px', background: 'var(--dsw-alias-state-success-primary)' } }),
              dagGanttT(t, 'cockpit.gantt.legend.done', 'Done / Pass')),
            h('span', { className: 'mp-gantt-legend-item', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' } },
              h('span', { 'aria-hidden': 'true', style: { display: 'inline-block', width: '2px', height: '10px', background: 'var(--dsw-alias-state-warn-label)' } }),
              dagGanttT(t, 'cockpit.gantt.legend.wrapUp', 'Wrap-up (T-{lead})', { lead: leadText })),
            h('span', { className: 'mp-gantt-legend-item', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' } },
              h('span', { 'aria-hidden': 'true', style: { display: 'inline-block', width: '2px', height: '10px', background: 'var(--dsw-alias-state-error-primary)' } }),
              dagGanttT(t, 'cockpit.gantt.legend.deadline', 'Deadline')),
            h('span', { className: 'mp-gantt-legend-item', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' } },
              h('span', { 'aria-hidden': 'true', style: { fontWeight: 700, color: 'var(--dsw-alias-state-business-primary)' } }, '♨'),
              dagGanttT(t, 'cockpit.gantt.legend.warmRetry', 'Warm Retry')))),
        h('div', {
          className: 'mp-gantt-scroll',
          style: { width: '100%', overflowX: 'auto', minWidth: 0 },
        },
          h('div', {
            className: 'mp-gantt-board',
            style: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: '520px' },
          },
            // Time-axis header ticks
            h('div', {
              className: 'mp-gantt-axis',
              'data-mission-gantt-axis': '',
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                paddingBottom: '4px',
                borderBottom: '1px solid var(--dsw-alias-border-l1)',
              },
            },
              h('div', { style: { flex: '0 0 112px', fontSize: '10px', color: 'var(--dsw-alias-label-tertiary)' } }),
              h('div', {
                className: 'mp-gantt-axis-track',
                style: { position: 'relative', flex: '1 1 auto', height: '18px', minWidth: 0 },
              },
                ...timeline.ticks.map((tick, idx) => {
                  const transform = tick.pct <= 2
                    ? 'translateX(0)'
                    : tick.pct >= 98
                      ? 'translateX(-100%)'
                      : 'translateX(-50%)'
                  const label = tick.isNow
                    ? dagGanttT(t, 'cockpit.gantt.now', 'Now')
                    : tick.label
                  return h('span', {
                    key: `tick-${idx}-${tick.pct}`,
                    className: tick.isNow ? 'mp-gantt-tick mp-gantt-tick-now' : 'mp-gantt-tick',
                    'data-mission-gantt-tick': label,
                    style: {
                      position: 'absolute',
                      top: 0,
                      left: `${tick.pct}%`,
                      marginLeft: tick.isNow && tick.pct < 5 ? '22px' : undefined,
                      transform,
                      fontSize: '10px',
                      lineHeight: '16px',
                      fontWeight: tick.isNow ? 600 : 400,
                      color: tick.isNow ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-tertiary)',
                      fontVariantNumeric: 'tabular-nums',
                      whiteSpace: 'nowrap',
                    },
                  }, label)
                }))),
            // Swimlane rows
            ...timeline.lanes.map(lane => {
              const trackHeight = GANTT_ROW_PAD * 2 + lane.rowCount * GANTT_ROW_HEIGHT
              const laneLabel = localizedGanttLaneLabel(lane, t)
              return h('div', {
                key: lane.id,
                className: 'mp-gantt-lane',
                'data-mission-gantt-lane': lane.id,
                style: { display: 'flex', alignItems: 'stretch', gap: '8px', minHeight: `${trackHeight}px` },
              },
                h('div', {
                  className: 'mp-gantt-lane-label',
                  style: {
                    flex: '0 0 112px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '4px',
                    padding: '4px 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--dsw-alias-border-l1)',
                    background: 'var(--dsw-alias-bg-layer-2)',
                    fontSize: '11px',
                    fontWeight: 600,
                    color: 'var(--dsw-alias-label-secondary)',
                    boxSizing: 'border-box',
                  },
                },
                  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, laneLabel),
                  h('span', { style: { fontSize: '10px', color: 'var(--dsw-alias-label-tertiary)' } }, String(lane.segments.length))),
                h('div', {
                  className: 'mp-gantt-track',
                  style: {
                    position: 'relative',
                    flex: '1 1 auto',
                    minWidth: 0,
                    height: `${trackHeight}px`,
                    borderRadius: '6px',
                    border: '1px solid var(--dsw-alias-border-l1)',
                    background: 'var(--dsw-alias-bg-layer-2)',
                    overflow: 'hidden',
                  },
                },
                  // Subtle vertical tick gridlines
                  ...timeline.ticks
                    .filter(tick => tick.pct > 0 && tick.pct < 100 && !tick.isNow)
                    .map((tick, idx) => h('span', {
                      key: `grid-${idx}`,
                      className: 'mp-gantt-gridline',
                      'aria-hidden': 'true',
                      style: {
                        position: 'absolute',
                        top: 0,
                        bottom: 0,
                        left: `${tick.pct}%`,
                        width: '1px',
                        background: 'var(--dsw-alias-border-l1)',
                        opacity: 0.55,
                        pointerEvents: 'none',
                      },
                    })),
                  // Live "Now" vertical cursor
                  timeline.nowPct !== null
                    ? h('span', {
                      className: 'mp-gantt-now-line',
                      'aria-hidden': 'true',
                      style: {
                        position: 'absolute',
                        top: 0,
                        bottom: 0,
                        left: `${timeline.nowPct}%`,
                        width: '1.5px',
                        background: 'var(--dsw-alias-state-business-primary)',
                        opacity: 0.7,
                        pointerEvents: 'none',
                        zIndex: 2,
                      },
                    })
                    : null,
                  // Segment runways, bars, wrap-up & deadline markers
                  ...lane.segments.flatMap(seg => {
                    const rowTop = GANTT_ROW_PAD + (seg.row || 0) * GANTT_ROW_HEIGHT + 3
                    const tone = ganttBarTone(seg)
                    const barLabel = localizedGanttSegmentLabel(seg, t)
                    const durText = formatWireDuration(seg.durationMs)
                    const routeText = formatRouteLabel(seg.route)
                    const canClickTask = Boolean(seg.taskId && typeof onSelectTask === 'function')
                    const canClickSubagent = Boolean(seg.childId && typeof onOpenSubagent === 'function')
                    const interactive = canClickTask || canClickSubagent

                    const segWrapLead = formatWireDuration(seg.wrapUpLeadMs) || leadText
                    const segDeadlineText = seg.deadlineMs > 0 ? formatWireDuration(seg.deadlineMs) : null
                    const tooltipLines = [
                      `${seg.label}${seg.verdict ? ` · ${seg.verdict}` : ''}`,
                      [durText, routeText].filter(Boolean).join(' · ') || null,
                      seg.retryAttempt > 0 ? dagGanttT(t, 'cockpit.gantt.retryBadge', '↻×{count}', { count: seg.retryAttempt }) : null,
                      seg.reusedWorktree ? dagGanttT(t, 'cockpit.gantt.legend.warmRetry', 'Warm Retry') : null,
                      seg.wrapUpPct !== null ? dagGanttT(t, 'cockpit.gantt.marker.wrapUp', 'Soft wrap-up marker (T-{lead})', { lead: segWrapLead }) : null,
                      seg.deadlinePct !== null && segDeadlineText
                        ? dagGanttT(t, 'cockpit.gantt.marker.deadline', 'Hard deadline ({duration})', { duration: segDeadlineText })
                        : null,
                    ].filter(Boolean)

                    const elements = []

                    if (seg.active && seg.deadlinePct !== null && seg.deadlinePct > seg.startPct) {
                      const runwayWidth = roundPct2(Math.max(seg.widthPct, seg.deadlinePct - seg.startPct))
                      elements.push(h('span', {
                        key: `${seg.id}-runway`,
                        className: 'mp-gantt-runway',
                        'aria-hidden': 'true',
                        style: {
                          position: 'absolute',
                          top: `${rowTop}px`,
                          left: `${seg.startPct}%`,
                          width: `${runwayWidth}%`,
                          height: '22px',
                          borderRadius: '5px',
                          background: 'var(--dsw-alias-bg-layer-3)',
                          opacity: 0.55,
                          border: '1px dashed var(--dsw-alias-border-l2)',
                          boxSizing: 'border-box',
                          pointerEvents: 'none',
                        },
                      }))
                    }

                    elements.push(h('button', {
                      key: seg.id,
                      type: 'button',
                      className: ['mp-gantt-bar', 'mp-control', tone.className, seg.active ? 'mp-gantt-bar-live' : ''].filter(Boolean).join(' '),
                      'data-mission-gantt-bar': seg.id,
                      'data-mission-gantt-active': seg.active ? 'true' : undefined,
                      'data-mission-gantt-task': seg.taskId || undefined,
                      'data-mission-gantt-child': seg.childId || undefined,
                      disabled: !interactive,
                      title: tooltipLines.join('\n'),
                      'aria-label': dagGanttT(t, 'cockpit.gantt.inspectBar', 'Inspect {label}', { label: seg.label }),
                      style: {
                        position: 'absolute',
                        top: `${rowTop}px`,
                        left: `${seg.startPct}%`,
                        width: `${seg.widthPct}%`,
                        height: '22px',
                        padding: '0 6px',
                        borderRadius: '5px',
                        border: `1px solid ${tone.borderColor}`,
                        background: tone.background,
                        color: tone.color,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '10px',
                        lineHeight: '1',
                        fontWeight: 600,
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        cursor: interactive ? 'pointer' : 'default',
                        boxSizing: 'border-box',
                        zIndex: 3,
                      },
                      onClick: () => {
                        if (canClickTask) onSelectTask(seg.taskId)
                        else if (canClickSubagent) onOpenSubagent(seg.childId, 'one-shot')
                      },
                    },
                      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, barLabel),
                      durText
                        ? h('span', { style: { opacity: 0.85, fontWeight: 500, flexShrink: 0 } }, durText)
                        : null,
                      seg.retryAttempt > 0
                        ? h('span', {
                          className: 'mp-gantt-badge',
                          'data-mission-gantt-retry': String(seg.retryAttempt),
                          style: {
                            display: 'inline-flex',
                            alignItems: 'center',
                            padding: '0 4px',
                            borderRadius: '999px',
                            fontSize: '9px',
                            lineHeight: '14px',
                            background: 'var(--dsw-alias-bg-layer-1)',
                            color: 'var(--dsw-alias-label-primary)',
                            flexShrink: 0,
                          },
                        }, dagGanttT(t, 'cockpit.gantt.retryBadge', '↻×{count}', { count: seg.retryAttempt }))
                        : null,
                      seg.reusedWorktree
                        ? h('span', {
                          className: 'mp-gantt-badge',
                          'data-mission-gantt-warm-retry': 'true',
                          title: dagGanttT(t, 'cockpit.gantt.legend.warmRetry', 'Warm Retry'),
                          style: {
                            display: 'inline-flex',
                            alignItems: 'center',
                            padding: '0 3px',
                            borderRadius: '999px',
                            fontSize: '9px',
                            lineHeight: '14px',
                            background: 'var(--dsw-alias-state-business-tertiary)',
                            color: 'var(--dsw-alias-state-business-primary)',
                            flexShrink: 0,
                          },
                        }, '♨')
                        : null))

                    if (seg.active && seg.wrapUpPct !== null) {
                      const wrapLeft = seg.wrapUpPct >= 99.5 ? 'calc(100% - 2px)' : `${seg.wrapUpPct}%`
                      elements.push(h('span', {
                        key: `${seg.id}-wrapup`,
                        className: 'mp-gantt-marker-wrapup',
                        'data-mission-gantt-wrapup': seg.id,
                        title: dagGanttT(t, 'cockpit.gantt.marker.wrapUp', 'Soft wrap-up marker (T-{lead})', { lead: segWrapLead }),
                        style: {
                          position: 'absolute',
                          top: `${rowTop - 2}px`,
                          left: wrapLeft,
                          width: '2px',
                          height: '26px',
                          background: 'var(--dsw-alias-state-warn-label)',
                          zIndex: 4,
                        },
                      }))
                    }

                    if (seg.active && seg.deadlinePct !== null) {
                      const deadlineLeft = seg.deadlinePct >= 99.5 ? 'calc(100% - 2px)' : `${seg.deadlinePct}%`
                      elements.push(h('span', {
                        key: `${seg.id}-deadline`,
                        className: 'mp-gantt-marker-deadline',
                        'data-mission-gantt-deadline': seg.id,
                        title: dagGanttT(t, 'cockpit.gantt.marker.deadline', 'Hard deadline ({duration})', { duration: segDeadlineText || '' }),
                        style: {
                          position: 'absolute',
                          top: `${rowTop - 2}px`,
                          left: deadlineLeft,
                          width: '2px',
                          height: '26px',
                          background: 'var(--dsw-alias-state-error-primary)',
                          zIndex: 4,
                        },
                      }))
                    }

                    return elements
                  })))
            }))))
    }

    const ANALYTICS_MODEL_PALETTE = Object.freeze([
      'var(--dsw-alias-state-business-primary)',
      'var(--dsw-alias-state-success-primary)',
      'var(--dsw-alias-state-warn-label)',
      'var(--dsw-alias-label-secondary)',
      'var(--dsw-alias-state-error-primary)',
    ])

    function analyticsText(t, key, fallback, params) {
      if (typeof t === 'function') {
        const translated = t(key, params)
        if (typeof translated === 'string' && translated && translated !== key) {
          return translated
        }
      }
      return interpolate(fallback, params)
    }

    function normalizeMatrixCellStatus(raw) {
      const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
      if (value === 'pass' || value === 'passed') return 'pass'
      if (value === 'fail' || value === 'failed' || value === 'error') return 'fail'
      if (value === 'blocked') return 'blocked'
      if (value === 'skipped' || value === 'skip') return 'skipped'
      if (value === 'na' || value === 'n/a') return 'na'
      if (value === 'pending') return 'pending'
      return null
    }

    function isPassingVerdictText(verdict) {
      const value = typeof verdict === 'string' ? verdict.trim().toUpperCase() : ''
      return value === 'PASS' || value === 'PASS_WITH_NOTES'
    }

    function isTaskSupersededResolved(task, taskById) {
      if (!task || typeof task !== 'object') return false
      if (task.status === 'completed') return true
      const visited = new Set([task.id])
      let cursor = task
      while (cursor && typeof cursor.supersededBy === 'string' && cursor.supersededBy) {
        const nextId = cursor.supersededBy
        if (visited.has(nextId)) return false
        visited.add(nextId)
        const replacement = taskById.get(nextId)
        if (!replacement) return false
        if (replacement.status === 'completed') return true
        cursor = replacement
      }
      return false
    }

    function normalizeValidationFindingItem(item, source) {
      if (!item || typeof item !== 'object') return null
      const assertionId = typeof (item.assertionId ?? item.assertion_id) === 'string'
        ? String(item.assertionId ?? item.assertion_id).trim() || null
        : null
      const fileLine = typeof (item.fileLine ?? item.file_line) === 'string' && String(item.fileLine ?? item.file_line).trim()
        ? String(item.fileLine ?? item.file_line).trim()
        : (typeof item.file === 'string' && item.file.trim()
          ? (Number.isInteger(item.line) ? `${item.file.trim()}:${item.line}` : item.file.trim())
          : '')
      const severity = typeof item.severity === 'string' && item.severity.trim()
        ? item.severity.trim()
        : 'P2_EDGE_NOTE'
      const message = String(item.message ?? item.summary ?? item.detail ?? '').trim()
      if (!message && !fileLine && !assertionId) return null
      return {
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : null,
        assertionId,
        severity,
        fileLine,
        message,
        source: source || null,
      }
    }

    function isBlockingFindingSeverity(severity) {
      const sev = String(severity || '').trim().toUpperCase()
      return sev === 'P0_CONTRACT' || sev === 'P1_REGRESSION' || sev === 'BLOCKER' || sev === 'ERROR'
    }

    function buildAssertionMatrixModel(mission) {
      const empty = { rows: [], summary: { total: 0, pass: 0, fail: 0, blocked: 0, pending: 0 } }
      if (!mission || typeof mission !== 'object') return empty
      const assertions = Array.isArray(mission.validationContract)
        ? mission.validationContract.filter(item => item && typeof item === 'object' && item.id)
        : []
      if (assertions.length === 0) return empty

      const tasks = Array.isArray(mission.tasks)
        ? mission.tasks.filter(item => item && typeof item === 'object')
        : []
      const taskById = new Map(tasks.map(item => [item.id, item]))
      const milestones = Array.isArray(mission.milestones)
        ? mission.milestones.filter(item => item && typeof item === 'object')
        : []
      const milestoneById = new Map(milestones.map(item => [item.id, item]))

      const lastVal = mission.lastValidation && typeof mission.lastValidation === 'object'
        ? mission.lastValidation
        : null
      const hostGate = lastVal?.hostGate && typeof lastVal.hostGate === 'object'
        ? lastVal.hostGate
        : null
      const scrutinyVal = mission.scrutinyValidation && typeof mission.scrutinyValidation === 'object'
        ? mission.scrutinyValidation
        : null
      const utVal = mission.userTestingValidation && typeof mission.userTestingValidation === 'object'
        ? mission.userTestingValidation
        : null
      const isSingleMode = mission.validationMode === 'single'

      const indexAssertionResults = list => {
        const map = new Map()
        if (!Array.isArray(list)) return map
        for (const entry of list) {
          if (!entry || typeof entry !== 'object' || !entry.id) continue
          map.set(String(entry.id), {
            status: normalizeMatrixCellStatus(entry.status),
            evidence: typeof entry.evidence === 'string' ? entry.evidence.trim() : '',
          })
        }
        return map
      }

      const lastArById = indexAssertionResults(lastVal?.assertionResults)
      const scrutinyArById = indexAssertionResults(scrutinyVal?.assertionResults)
      const utArById = indexAssertionResults(utVal?.assertionResults)

      const findingsByAssertion = new Map()
      const seenFindingKeys = new Set()
      const collectFindings = (list, source) => {
        if (!Array.isArray(list)) return
        for (const raw of list) {
          const norm = normalizeValidationFindingItem(raw, source)
          if (!norm || !norm.assertionId) continue
          const dedupKey = `${norm.assertionId}|${norm.severity}|${norm.fileLine}|${norm.message}`
          if (seenFindingKeys.has(dedupKey)) continue
          seenFindingKeys.add(dedupKey)
          const bucket = findingsByAssertion.get(norm.assertionId) || []
          bucket.push(norm)
          findingsByAssertion.set(norm.assertionId, bucket)
        }
      }
      collectFindings(lastVal?.findings, lastVal?.validatorKind || 'validation')
      collectFindings(scrutinyVal?.findings, 'scrutiny')
      collectFindings(utVal?.findings, 'user_testing')

      const scrutinyFindingsByAssertion = new Map()
      const utFindingsByAssertion = new Map()
      for (const raw of Array.isArray(scrutinyVal?.findings) ? scrutinyVal.findings : []) {
        const norm = normalizeValidationFindingItem(raw, 'scrutiny')
        if (norm?.assertionId) {
          const list = scrutinyFindingsByAssertion.get(norm.assertionId) || []
          list.push(norm)
          scrutinyFindingsByAssertion.set(norm.assertionId, list)
        }
      }
      for (const raw of Array.isArray(utVal?.findings) ? utVal.findings : []) {
        const norm = normalizeValidationFindingItem(raw, 'user_testing')
        if (norm?.assertionId) {
          const list = utFindingsByAssertion.get(norm.assertionId) || []
          list.push(norm)
          utFindingsByAssertion.set(norm.assertionId, list)
        }
      }

      const summary = { total: 0, pass: 0, fail: 0, blocked: 0, pending: 0 }
      const rows = assertions.map(assertion => {
        const id = String(assertion.id)
        const milestoneId = String(assertion.milestoneId || 'M1')
        const rawVerifier = String(assertion.verifier || 'both').trim().toLowerCase()
        const verifier = rawVerifier === 'scrutiny'
          ? 'scrutiny'
          : (rawVerifier === 'user_testing' || rawVerifier === 'usertesting' ? 'user_testing' : 'both')
        const milestone = milestoneById.get(milestoneId) || null
        const matchesLastValScope = Boolean(lastVal)
          && (!lastVal.milestoneId || String(lastVal.milestoneId) === milestoneId)

        const linkedTasks = tasks.filter(task =>
          (Array.isArray(task.assertionIds) && task.assertionIds.includes(id))
          || (Array.isArray(task.fixForAssertions) && task.fixForAssertions.includes(id)))
        const linkedTaskIds = linkedTasks.map(task => String(task.id)).filter(Boolean)

        let workerCell = 'na'
        if (linkedTasks.length > 0) {
          const activeLinked = linkedTasks.filter(task =>
            !(task.supersededBy && isTaskSupersededResolved(task, taskById)))
          if (activeLinked.length === 0) {
            workerCell = 'pass'
          } else if (activeLinked.some(task =>
            task.status === 'failed'
            || task.status === 'stalled'
            || task.integrationStatus === 'failed'
            || task.integrationStatus === 'out_of_scope')) {
            workerCell = 'fail'
          } else if (activeLinked.some(task =>
            task.status === 'blocked'
            || task.integrationStatus === 'conflict')) {
            workerCell = 'blocked'
          } else if (activeLinked.every(task => task.status === 'completed')) {
            workerCell = 'pass'
          } else {
            workerCell = 'pending'
          }
        }

        let hostGateCell = 'pending'
        if (hostGate && matchesLastValScope) {
          const hgStatus = normalizeMatrixCellStatus(hostGate.status)
          if (hgStatus === 'skipped') hostGateCell = 'skipped'
          else if (hgStatus === 'pass' || (hgStatus === null && hostGate.passed === true)) hostGateCell = 'pass'
          else if (hgStatus === 'fail' || hostGate.passed === false) hostGateCell = 'fail'
          else hostGateCell = 'pending'
        } else if (milestone?.status === 'validated') {
          hostGateCell = 'na'
        }

        const lastAr = lastArById.get(id) || null
        const scrutinyAr = scrutinyArById.get(id) || null
        const utAr = utArById.get(id) || null
        const msAssertion = Array.isArray(milestone?.assertionResults)
          ? milestone.assertionResults.find(item => item && String(item.id) === id) || null
          : null

        const baseOverall = normalizeMatrixCellStatus(assertion.status)
        const lastValKind = typeof lastVal?.validatorKind === 'string'
          ? lastVal.validatorKind.trim().toLowerCase()
          : ''

        let scrutinyCell = 'pending'
        if (scrutinyAr?.status) {
          scrutinyCell = scrutinyAr.status
        } else if (verifier === 'user_testing') {
          scrutinyCell = 'na'
        } else if (matchesLastValScope && scrutinyVal?.skipped === true) {
          scrutinyCell = 'skipped'
        } else if (matchesLastValScope && lastAr?.status && (lastValKind === 'scrutiny' || lastValKind === 'single' || (lastValKind === 'both' && !scrutinyVal))) {
          scrutinyCell = lastAr.status
        } else if (matchesLastValScope && (scrutinyFindingsByAssertion.get(id) || []).some(f => isBlockingFindingSeverity(f.severity))) {
          scrutinyCell = 'fail'
        } else if (milestone?.scrutiny?.skipped === true) {
          scrutinyCell = 'skipped'
        } else if (isPassingVerdictText(milestone?.scrutiny?.verdict) && (baseOverall === 'pass' || !matchesLastValScope)) {
          scrutinyCell = 'pass'
        } else if (milestone?.scrutiny?.verdict === 'ERROR') {
          scrutinyCell = 'blocked'
        } else if (matchesLastValScope && scrutinyVal && isPassingVerdictText(scrutinyVal.verdict) && scrutinyArById.size === 0) {
          scrutinyCell = 'pass'
        } else if (matchesLastValScope && scrutinyVal?.verdict === 'ERROR') {
          scrutinyCell = 'blocked'
        }

        let userTestingCell = 'pending'
        if (utAr?.status) {
          userTestingCell = utAr.status
        } else if (isSingleMode || verifier === 'scrutiny') {
          userTestingCell = 'na'
        } else if (matchesLastValScope && utVal?.skipped === true) {
          userTestingCell = 'skipped'
        } else if (matchesLastValScope && lastAr?.status && (lastValKind === 'user_testing' || lastValKind === 'usertesting' || (lastValKind === 'both' && !utVal))) {
          userTestingCell = lastAr.status
        } else if (matchesLastValScope && (utFindingsByAssertion.get(id) || []).some(f => isBlockingFindingSeverity(f.severity))) {
          userTestingCell = 'fail'
        } else if (milestone?.userTesting?.skipped === true) {
          userTestingCell = 'skipped'
        } else if (isPassingVerdictText(milestone?.userTesting?.verdict) && (baseOverall === 'pass' || !matchesLastValScope)) {
          userTestingCell = 'pass'
        } else if (milestone?.userTesting?.verdict === 'ERROR') {
          userTestingCell = 'blocked'
        } else if (matchesLastValScope && utVal && isPassingVerdictText(utVal.verdict) && utArById.size === 0) {
          userTestingCell = 'pass'
        } else if (matchesLastValScope && utVal?.verdict === 'ERROR') {
          userTestingCell = 'blocked'
        }

        let overallStatus = baseOverall && baseOverall !== 'pending' && baseOverall !== 'na' && baseOverall !== 'skipped'
          ? baseOverall
          : null
        if (!overallStatus && lastAr?.status && lastAr.status !== 'pending' && lastAr.status !== 'na' && lastAr.status !== 'skipped') {
          overallStatus = lastAr.status
        }
        if (!overallStatus) {
          const msStatus = normalizeMatrixCellStatus(msAssertion?.status)
          if (msStatus && msStatus !== 'pending' && msStatus !== 'na' && msStatus !== 'skipped') {
            overallStatus = msStatus
          }
        }
        if (!overallStatus) {
          if (scrutinyCell === 'fail' || userTestingCell === 'fail') {
            overallStatus = 'fail'
          } else if (verifier === 'scrutiny') {
            overallStatus = (scrutinyCell === 'pass' || scrutinyCell === 'blocked') ? scrutinyCell : 'pending'
          } else if (verifier === 'user_testing') {
            overallStatus = (userTestingCell === 'pass' || userTestingCell === 'blocked') ? userTestingCell : 'pending'
          } else if (isSingleMode) {
            overallStatus = (scrutinyCell === 'pass' || scrutinyCell === 'blocked') ? scrutinyCell : 'pending'
          } else if (userTestingCell === 'pass' && (scrutinyCell === 'pass' || scrutinyCell === 'blocked')) {
            overallStatus = 'pass'
          } else if (scrutinyCell === 'blocked' || userTestingCell === 'blocked') {
            overallStatus = 'blocked'
          } else {
            overallStatus = 'pending'
          }
        }

        const evidence = (typeof assertion.evidence === 'string' && assertion.evidence.trim())
          || lastAr?.evidence
          || utAr?.evidence
          || scrutinyAr?.evidence
          || (typeof msAssertion?.evidence === 'string' ? msAssertion.evidence.trim() : '')
          || ''

        const findings = findingsByAssertion.get(id) || []

        summary.total += 1
        if (overallStatus === 'pass') summary.pass += 1
        else if (overallStatus === 'fail') summary.fail += 1
        else if (overallStatus === 'blocked') summary.blocked += 1
        else summary.pending += 1

        return {
          id,
          description: String(assertion.description || ''),
          milestoneId,
          verifier,
          required: assertion.required !== false,
          synthesized: assertion.synthesized === true,
          verifyHint: typeof assertion.verifyHint === 'string' ? assertion.verifyHint.trim() : '',
          overallStatus,
          cells: {
            worker: workerCell,
            hostGate: hostGateCell,
            scrutiny: scrutinyCell,
            userTesting: userTestingCell,
          },
          evidence,
          findings,
          linkedTaskIds,
        }
      })

      return { rows, summary }
    }

    function parseLedgerRoundNumber(entry) {
      if (!entry || typeof entry !== 'object') return null
      const candidates = [entry.roundIntroduced, entry.firstSeenRound, entry.firstRound, entry.round]
      for (const value of candidates) {
        if (typeof value === 'number' && Number.isInteger(value) && value >= 1) return value
      }
      if (typeof entry.id === 'string') {
        const match = /^R(\d+)-/i.exec(entry.id.trim())
        if (match) {
          const parsed = Number(match[1])
          if (Number.isInteger(parsed) && parsed >= 1) return parsed
        }
      }
      return null
    }

    function extractBlockerLedgerSnapshot(mission) {
      const raw = mission?.lastValidation?.blockerLedger ?? mission?.blockerLedger ?? null
      if (!raw) return null
      if (Array.isArray(raw)) {
        const entries = raw.filter(item => item && typeof item === 'object')
        return {
          round: null,
          entries,
          counts: null,
          resolvedCount: null,
          unresolvedCount: null,
          scopeDriftWarning: Boolean(mission?.lastValidation?.scopeDriftWarning),
          scopeDriftReasons: Array.isArray(mission?.lastValidation?.scopeDriftReasons)
            ? mission.lastValidation.scopeDriftReasons.map(r => String(r ?? '').trim()).filter(Boolean)
            : [],
        }
      }
      if (typeof raw !== 'object') return null
      const entries = Array.isArray(raw.entries)
        ? raw.entries.filter(item => item && typeof item === 'object')
        : (Array.isArray(raw.items) ? raw.items.filter(item => item && typeof item === 'object') : [])
      const reasons = Array.isArray(mission?.lastValidation?.scopeDriftReasons) && mission.lastValidation.scopeDriftReasons.length > 0
        ? mission.lastValidation.scopeDriftReasons
        : (Array.isArray(raw.scopeDriftReasons) ? raw.scopeDriftReasons : [])
      return {
        round: typeof raw.round === 'number' && Number.isInteger(raw.round) && raw.round >= 0 ? raw.round : null,
        entries,
        counts: raw.counts && typeof raw.counts === 'object' ? raw.counts : null,
        resolvedCount: typeof raw.resolvedCount === 'number' && Number.isInteger(raw.resolvedCount) && raw.resolvedCount >= 0 ? raw.resolvedCount : null,
        unresolvedCount: typeof raw.unresolvedCount === 'number' && Number.isInteger(raw.unresolvedCount) && raw.unresolvedCount >= 0 ? raw.unresolvedCount : null,
        scopeDriftWarning: Boolean(mission?.lastValidation?.scopeDriftWarning || raw.scopeDriftWarning),
        scopeDriftReasons: reasons.map(r => String(r ?? '').trim()).filter(Boolean),
      }
    }

    function shortValidatorKindTag(kind) {
      const k = String(kind || '').trim().toLowerCase()
      if (k === 'scrutiny') return 'S'
      if (k === 'user_testing' || k === 'usertesting') return 'UT'
      if (k === 'both') return 'S+UT'
      if (k === 'single') return 'V'
      return ''
    }

    function buildBlockerConvergenceSeries(mission) {
      const empty = { rounds: [], scopeDriftWarning: false, scopeDriftReasons: [], totalResolved: 0, totalOpen: 0 }
      if (!mission || typeof mission !== 'object') return empty

      const history = Array.isArray(mission.validationHistory)
        ? mission.validationHistory.filter(item => item && typeof item === 'object')
        : []
      const ledger = extractBlockerLedgerSnapshot(mission)
      const ledgerEntries = ledger?.entries || []
      const scopeDriftWarning = Boolean(mission.lastValidation?.scopeDriftWarning || ledger?.scopeDriftWarning)
      const scopeDriftReasons = ledger?.scopeDriftReasons?.length > 0
        ? ledger.scopeDriftReasons
        : (Array.isArray(mission.lastValidation?.scopeDriftReasons)
          ? mission.lastValidation.scopeDriftReasons.map(r => String(r ?? '').trim()).filter(Boolean)
          : [])

      const countFromLedgerAtRound = (roundNum, isLatestRound) => {
        if (ledgerEntries.length > 0) {
          if (isLatestRound && (ledger?.round === null || ledger.round === roundNum)) {
            let resolved = 0
            let open = 0
            let persistent = 0
            let newlyIntroduced = 0
            for (const entry of ledgerEntries) {
              const st = String(entry.status || 'open').trim().toLowerCase()
              if (st === 'resolved') resolved += 1
              else if (st === 'persistent') persistent += 1
              else if (st === 'newly_introduced' || st === 'newlyintroduced') newlyIntroduced += 1
              else open += 1
            }
            return {
              resolved,
              open,
              persistent,
              newlyIntroduced,
              blockersCount: open + persistent + newlyIntroduced,
            }
          }
          let resolved = 0
          let open = 0
          let persistent = 0
          let newlyIntroduced = 0
          for (const entry of ledgerEntries) {
            const introRound = parseLedgerRoundNumber(entry) ?? 1
            if (introRound > roundNum) continue
            const resolvedIn = typeof entry.resolvedInRound === 'number' && Number.isInteger(entry.resolvedInRound)
              ? entry.resolvedInRound
              : null
            if (entry.status === 'resolved' && resolvedIn !== null && resolvedIn <= roundNum) {
              resolved += 1
            } else if (resolvedIn !== null && resolvedIn <= roundNum) {
              resolved += 1
            } else if (roundNum === introRound) {
              if (introRound >= 2 || entry.status === 'newly_introduced') newlyIntroduced += 1
              else open += 1
            } else {
              persistent += 1
            }
          }
          return {
            resolved,
            open,
            persistent,
            newlyIntroduced,
            blockersCount: open + persistent + newlyIntroduced,
          }
        }
        if (isLatestRound && ledger?.counts) {
          const resolved = nonNegInt(ledger.counts.resolved, nonNegInt(ledger.resolvedCount, 0))
          const persistent = nonNegInt(ledger.counts.persistent, 0)
          const newlyIntroduced = nonNegInt(ledger.counts.newly_introduced ?? ledger.counts.newlyIntroduced, 0)
          const totalUnresolved = nonNegInt(ledger.counts.open, nonNegInt(ledger.unresolvedCount, persistent + newlyIntroduced))
          const open = Math.max(0, totalUnresolved - persistent - newlyIntroduced)
          return {
            resolved,
            open,
            persistent,
            newlyIntroduced,
            blockersCount: open + persistent + newlyIntroduced,
          }
        }
        return null
      }

      const distinctMilestones = new Set(history.map(h => h.milestoneId).filter(Boolean))
      const includeMilestonePrefix = distinctMilestones.size > 1
      const rounds = []

      if (history.length > 0) {
        const lastIndex = history.length - 1
        for (let idx = 0; idx < history.length; idx++) {
          const item = history[idx]
          const isLatest = idx === lastIndex
          const kind = String(item.validatorKind || item.kind || 'validator')
          const verdict = item.verdict ? String(item.verdict) : null
          const roundNum = typeof item.round === 'number' && Number.isInteger(item.round) && item.round >= 1
            ? item.round
            : (idx + 1)
          const attemptNum = typeof item.attempt === 'number' && Number.isInteger(item.attempt) && item.attempt >= 1
            ? item.attempt
            : null
          const kindTag = shortValidatorKindTag(kind)
          const baseTag = typeof item.round === 'number' && Number.isInteger(item.round) && item.round >= 1
            ? `R${item.round}`
            : (attemptNum !== null ? `A${attemptNum}` : `R${idx + 1}`)
          const msPrefix = includeMilestonePrefix && item.milestoneId ? `${item.milestoneId} ` : ''
          const label = `${msPrefix}${baseTag}${kindTag ? ` · ${kindTag}` : ''}`

          let stats = null
          if (item.blockerLedger && typeof item.blockerLedger === 'object') {
            const c = item.blockerLedger.counts
            if (c && typeof c === 'object') {
              const resolved = nonNegInt(c.resolved, 0)
              const persistent = nonNegInt(c.persistent, 0)
              const newlyIntroduced = nonNegInt(c.newly_introduced ?? c.newlyIntroduced, 0)
              const rawOpen = nonNegInt(c.open, persistent + newlyIntroduced)
              const open = Math.max(0, rawOpen - persistent - newlyIntroduced)
              stats = { resolved, open, persistent, newlyIntroduced, blockersCount: open + persistent + newlyIntroduced }
            }
          } else if (
            typeof item.resolved === 'number'
            || typeof item.open === 'number'
            || typeof item.persistent === 'number'
            || typeof item.newlyIntroduced === 'number'
          ) {
            const resolved = nonNegInt(item.resolved, 0)
            const open = nonNegInt(item.open, 0)
            const persistent = nonNegInt(item.persistent, 0)
            const newlyIntroduced = nonNegInt(item.newlyIntroduced, 0)
            const explicitBlockers = typeof item.blockersCount === 'number' && Number.isInteger(item.blockersCount) && item.blockersCount >= 0
              ? item.blockersCount
              : (open + persistent + newlyIntroduced)
            stats = { resolved, open, persistent, newlyIntroduced, blockersCount: explicitBlockers }
          } else {
            stats = countFromLedgerAtRound(roundNum, isLatest)
          }

          if (!stats) {
            const directBlockers = Array.isArray(item.blockers)
              ? item.blockers.filter(Boolean).length
              : (isLatest && Array.isArray(mission.lastValidation?.blockers)
                ? mission.lastValidation.blockers.filter(Boolean).length
                : (isLatest && Array.isArray(mission.lastValidation?.findings)
                  ? mission.lastValidation.findings.filter(f => isBlockingFindingSeverity(f?.severity)).length
                  : 0))
            stats = {
              resolved: 0,
              open: directBlockers,
              persistent: 0,
              newlyIntroduced: 0,
              blockersCount: directBlockers,
            }
          }

          rounds.push({
            label,
            kind,
            verdict,
            resolved: stats.resolved,
            open: stats.open,
            persistent: stats.persistent,
            newlyIntroduced: stats.newlyIntroduced,
            blockersCount: stats.blockersCount,
          })
        }
      } else if (ledger && (ledgerEntries.length > 0 || ledger.counts || ledger.resolvedCount !== null || ledger.unresolvedCount !== null)) {
        let maxRound = ledger.round && ledger.round >= 1 ? ledger.round : 1
        for (const entry of ledgerEntries) {
          const intro = parseLedgerRoundNumber(entry) ?? 1
          const lastSeen = typeof entry.lastSeenRound === 'number' && Number.isInteger(entry.lastSeenRound) ? entry.lastSeenRound : intro
          const resolvedIn = typeof entry.resolvedInRound === 'number' && Number.isInteger(entry.resolvedInRound) ? entry.resolvedInRound : 0
          maxRound = Math.max(maxRound, intro, lastSeen, resolvedIn)
        }
        for (let r = 1; r <= maxRound; r++) {
          const isLatest = r === maxRound
          const stats = countFromLedgerAtRound(r, isLatest) || {
            resolved: 0,
            open: 0,
            persistent: 0,
            newlyIntroduced: 0,
            blockersCount: 0,
          }
          const kind = isLatest ? String(mission.lastValidation?.validatorKind || 'validator') : 'validator'
          const verdict = isLatest
            ? (mission.lastValidation?.verdict ? String(mission.lastValidation.verdict) : null)
            : (stats.blockersCount > 0 ? 'RETRY' : 'PASS')
          rounds.push({
            label: `R${r}`,
            kind,
            verdict,
            resolved: stats.resolved,
            open: stats.open,
            persistent: stats.persistent,
            newlyIntroduced: stats.newlyIntroduced,
            blockersCount: stats.blockersCount,
          })
        }
      } else if (mission.lastValidation) {
        const directBlockers = Array.isArray(mission.lastValidation.blockers)
          ? mission.lastValidation.blockers.filter(Boolean).length
          : 0
        const kind = String(mission.lastValidation.validatorKind || 'validator')
        const kindTag = shortValidatorKindTag(kind)
        const roundNum = nonNegInt(mission.lastValidation.round, 1) || 1
        rounds.push({
          label: `R${roundNum}${kindTag ? ` · ${kindTag}` : ''}`,
          kind,
          verdict: mission.lastValidation.verdict ? String(mission.lastValidation.verdict) : null,
          resolved: 0,
          open: directBlockers,
          persistent: 0,
          newlyIntroduced: 0,
          blockersCount: directBlockers,
        })
      }

      let totalResolved = 0
      let totalOpen = 0
      if (ledgerEntries.length > 0) {
        for (const entry of ledgerEntries) {
          if (String(entry.status || '').trim().toLowerCase() === 'resolved') totalResolved += 1
          else totalOpen += 1
        }
      } else if (ledger && (ledger.counts || ledger.resolvedCount !== null || ledger.unresolvedCount !== null)) {
        totalResolved = nonNegInt(ledger.resolvedCount, nonNegInt(ledger.counts?.resolved, 0))
        totalOpen = nonNegInt(ledger.unresolvedCount, nonNegInt(ledger.counts?.open, 0))
      } else if (rounds.length > 0) {
        const latest = rounds[rounds.length - 1]
        totalResolved = latest.resolved
        totalOpen = latest.blockersCount
      }

      return {
        rounds,
        scopeDriftWarning,
        scopeDriftReasons,
        totalResolved,
        totalOpen,
      }
    }

    function classifyJobTokenBucket(job) {
      const role = String(job?.role || '').trim().toLowerCase()
      if (role === 'validator') return 'validators'
      if (role === 'research' || role === 'planning_critic' || role === 'planning_advisor' || role === 'plan_advisor' || role === 'advise') {
        return 'planning'
      }
      return 'workers'
    }

    function buildExecutiveKpiModel(mission, liveActivity, tokenTotalFor) {
      const tasks = Array.isArray(mission?.tasks) ? mission.tasks.filter(item => item && typeof item === 'object') : []
      const taskProgress = computeTaskProgressSegments(tasks)
      const activeJobs = mergeActiveJobs(mission, liveActivity)

      const rawPool = liveActivity?.activationPool && typeof liveActivity.activationPool === 'object'
        ? liveActivity.activationPool
        : null
      const poolActive = rawPool ? nonNegInt(rawPool.active, activeJobs.length) : activeJobs.length
      const poolMax = rawPool ? posInt(rawPool.max, 6) : 6
      const activationPool = {
        active: poolActive,
        max: poolMax,
        utilizationPct: poolMax > 0 ? Math.min(100, Math.round((poolActive / poolMax) * 100)) : 0,
      }

      const activeJobsByTaskId = new Map()
      for (const job of activeJobs) {
        if (job?.taskId) activeJobsByTaskId.set(String(job.taskId), job)
      }

      const modelMap = new Map()
      const countedTaskIds = new Set()
      const recordModelRoute = (route, { running = false, failed = false, completed = false } = {}) => {
        const model = typeof route?.model === 'string' ? route.model.trim() : ''
        if (!model) return
        const provider = typeof route?.provider === 'string' && route.provider.trim() ? route.provider.trim() : null
        let entry = modelMap.get(model)
        if (!entry) {
          entry = { model, provider, count: 0, runningCount: 0, failedCount: 0, completedCount: 0 }
          modelMap.set(model, entry)
        }
        if (!entry.provider && provider) entry.provider = provider
        entry.count += 1
        if (running) entry.runningCount += 1
        if (failed) entry.failedCount += 1
        if (completed) entry.completedCount += 1
      }

      for (const task of tasks) {
        const liveJob = task.id ? activeJobsByTaskId.get(String(task.id)) : null
        const route = liveJob?.route || task.route || null
        if (route?.model) {
          const running = task.status === 'in_progress'
            || Boolean(liveJob && (liveJob.state === 'running' || liveJob.state === 'retrying'))
          recordModelRoute(route, {
            running,
            failed: isProblemTask(task),
            completed: task.status === 'completed',
          })
          if (task.id) countedTaskIds.add(String(task.id))
        }
      }
      for (const job of activeJobs) {
        if (job?.taskId && countedTaskIds.has(String(job.taskId))) continue
        if (job?.route?.model) {
          const st = String(job.state || 'running').toLowerCase()
          recordModelRoute(job.route, {
            running: st === 'running' || st === 'retrying',
            failed: st === 'failed' || st === 'stalled' || st === 'timeout' || st === 'error',
            completed: st === 'completed',
          })
        }
      }
      const totalModelAssignments = [...modelMap.values()].reduce((sum, item) => sum + item.count, 0)
      const poolModels = [...modelMap.values()]
        .sort((a, b) => (b.count - a.count) || (b.runningCount - a.runningCount) || a.model.localeCompare(b.model))
        .map(item => ({
          ...item,
          pct: totalModelAssignments > 0 ? Math.round((item.count / totalModelAssignments) * 100) : 0,
        }))

      const caps = mission?.capabilities && typeof mission.capabilities === 'object' ? mission.capabilities : null
      const activeGroups = Array.isArray(caps?.toolGroups)
        ? caps.toolGroups.map(g => String(g ?? '').trim()).filter(Boolean)
        : []
      const hiddenGroups = Array.isArray(caps?.hiddenGroups)
        ? caps.hiddenGroups.filter(g => g && typeof g === 'object')
        : []
      const hiddenGroupsCount = hiddenGroups.length
      const hiddenToolsCount = hiddenGroups.reduce((sum, group) => sum + nonNegInt(group.toolCount, 0), 0)
      const estimatedSavedTokens = typeof caps?.estimatedSavedTokens === 'number'
        && Number.isFinite(caps.estimatedSavedTokens)
        && caps.estimatedSavedTokens >= 0
        ? Math.round(caps.estimatedSavedTokens)
        : null
      const estimatedActiveTokens = typeof caps?.estimatedActiveTokens === 'number'
        && Number.isFinite(caps.estimatedActiveTokens)
        && caps.estimatedActiveTokens >= 0
        ? Math.round(caps.estimatedActiveTokens)
        : null
      const recentDenialsCount = Array.isArray(liveActivity?.recentGuardDenials)
        ? liveActivity.recentGuardDenials.length
        : 0
      const jobDenialsCount = activeJobs.reduce((sum, job) => sum + nonNegInt(job?.guardDenialsCount, 0), 0)
      const contextShield = {
        mode: typeof caps?.mode === 'string' && caps.mode.trim() ? caps.mode.trim() : null,
        activeGroups,
        activeGroupsCount: activeGroups.length,
        hiddenGroupsCount,
        hiddenToolsCount,
        estimatedSavedTokens,
        estimatedActiveTokens,
        guardDenialsCount: Math.max(recentDenialsCount, jobDenialsCount),
      }

      // Rule R4: strictly real Host-reported usage only; null when absent.
      const readChildTokens = childId => {
        if (!childId || typeof tokenTotalFor !== 'function') return null
        const value = tokenTotalFor(childId)
        return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
      }
      const seenChildIds = new Set()
      const buckets = { workers: 0, validators: 0, planning: 0 }
      const hasBucket = { workers: false, validators: false, planning: false }
      let reportedSources = 0

      for (const task of tasks) {
        const cid = typeof task.childId === 'string' && task.childId.trim() ? task.childId.trim() : null
        const taskUsageTokens = sumTokenUsage(task.usage)
        if (taskUsageTokens !== null) {
          buckets.workers += taskUsageTokens
          hasBucket.workers = true
          reportedSources += 1
          if (cid) seenChildIds.add(cid)
        } else if (cid && !seenChildIds.has(cid)) {
          const liveTokens = readChildTokens(cid)
          if (liveTokens !== null) {
            buckets.workers += liveTokens
            hasBucket.workers = true
            reportedSources += 1
            seenChildIds.add(cid)
          }
        }
      }

      for (const job of activeJobs) {
        const cid = typeof job?.childId === 'string' && job.childId.trim() ? job.childId.trim() : null
        if (!cid || seenChildIds.has(cid)) continue
        const liveTokens = readChildTokens(cid)
        if (liveTokens !== null) {
          const bucket = classifyJobTokenBucket(job)
          buckets[bucket] += liveTokens
          hasBucket[bucket] = true
          reportedSources += 1
          seenChildIds.add(cid)
        }
      }

      const validatorChildIds = [
        mission?.lastValidation?.childId,
        mission?.lastValidation?.childIds?.scrutiny,
        mission?.lastValidation?.childIds?.userTesting,
        mission?.scrutinyValidation?.childId,
        mission?.userTestingValidation?.childId,
      ]
      for (const rawCid of validatorChildIds) {
        const cid = typeof rawCid === 'string' && rawCid.trim() ? rawCid.trim() : null
        if (!cid || seenChildIds.has(cid)) continue
        const liveTokens = readChildTokens(cid)
        if (liveTokens !== null) {
          buckets.validators += liveTokens
          hasBucket.validators = true
          reportedSources += 1
          seenChildIds.add(cid)
        }
      }

      const recentJobs = Array.isArray(mission?.recentJobs) ? mission.recentJobs : []
      for (const job of recentJobs) {
        const cid = typeof job?.childId === 'string' && job.childId.trim() ? job.childId.trim() : null
        if (!cid || seenChildIds.has(cid)) continue
        const liveTokens = readChildTokens(cid)
        if (liveTokens !== null) {
          const bucket = classifyJobTokenBucket(job)
          buckets[bucket] += liveTokens
          hasBucket[bucket] = true
          reportedSources += 1
          seenChildIds.add(cid)
        }
      }

      const hasAnyTokens = reportedSources > 0
      const roleTokens = {
        total: hasAnyTokens ? (buckets.workers + buckets.validators + buckets.planning) : null,
        workers: hasBucket.workers ? buckets.workers : null,
        validators: hasBucket.validators ? buckets.validators : null,
        planning: hasBucket.planning ? buckets.planning : null,
        reportedSources,
      }

      const milestones = Array.isArray(mission?.milestones)
        ? mission.milestones.filter(item => item && typeof item === 'object')
        : []
      const activeMilestone = milestones.find(m => m.status === 'active')
        || (mission?.validationBudget?.activeMilestoneId
          ? milestones.find(m => m.id === mission.validationBudget.activeMilestoneId)
          : null)
        || milestones.find(m => m.status !== 'validated')
        || milestones[milestones.length - 1]
        || null

      return {
        taskProgress,
        activationPool,
        poolModels,
        contextShield,
        roleTokens,
        activeMilestone: activeMilestone
          ? {
            id: String(activeMilestone.id || 'M1'),
            title: String(activeMilestone.title || ''),
            status: String(activeMilestone.status || 'pending'),
            completed: nonNegInt(activeMilestone.completed, 0),
            total: nonNegInt(activeMilestone.total, 0),
          }
          : null,
      }
    }

    function renderKpiRadialRing({
      ratio,
      centerText,
      strokeColor,
      size = 56,
      strokeWidth = 5.5,
      ariaLabel,
      dataAttr,
    }) {
      const safeRatio = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0))
      const radius = (size - strokeWidth) / 2
      const circumference = 2 * Math.PI * radius
      const offset = circumference * (1 - safeRatio)
      const center = size / 2
      return h('svg', {
        className: 'mp-kpi-ring',
        width: size,
        height: size,
        viewBox: `0 0 ${size} ${size}`,
        role: 'img',
        'aria-label': ariaLabel || centerText,
        ...(dataAttr || {}),
        style: { flexShrink: 0, display: 'block' },
      },
        h('circle', {
          cx: center,
          cy: center,
          r: radius,
          fill: 'none',
          stroke: 'var(--dsw-alias-bg-layer-3)',
          strokeWidth,
        }),
        safeRatio > 0
          ? h('circle', {
            cx: center,
            cy: center,
            r: radius,
            fill: 'none',
            stroke: strokeColor || 'var(--dsw-alias-state-business-primary)',
            strokeWidth,
            strokeLinecap: 'round',
            strokeDasharray: `${circumference.toFixed(2)}`,
            strokeDashoffset: `${offset.toFixed(2)}`,
            transform: `rotate(-90 ${center} ${center})`,
          })
          : null,
        h('text', {
          x: center,
          y: center + 4,
          textAnchor: 'middle',
          fill: 'var(--dsw-alias-label-primary)',
          fontSize: size >= 56 ? '12' : '11',
          fontWeight: '600',
          style: { fontVariantNumeric: 'tabular-nums' },
        }, centerText))
    }

    function budgetGaugeStroke(used, max, exhausted, verdict) {
      if (isPassingVerdictText(verdict)) return 'var(--dsw-alias-state-success-primary)'
      if (exhausted || (max > 0 && used >= max)) return 'var(--dsw-alias-state-error-primary)'
      if (max > 0 && used / max >= 0.67) return 'var(--dsw-alias-state-warn-label)'
      return 'var(--dsw-alias-state-business-primary)'
    }

    function MissionExecutiveHud({ mission, liveActivity, tokenTotalFor, t }) {
      if (!mission || typeof mission !== 'object') return null

      const kpi = buildExecutiveKpiModel(mission, liveActivity, tokenTotalFor)
      const val = validationMeta(mission, t)
      const { taskProgress, activationPool, poolModels, contextShield, roleTokens, activeMilestone } = kpi

      const completionStroke = taskProgress.total > 0 && taskProgress.done === taskProgress.total
        ? 'var(--dsw-alias-state-success-primary)'
        : (taskProgress.problems > 0
          ? 'var(--dsw-alias-state-warn-label)'
          : 'var(--dsw-alias-state-business-primary)')

      const hasDualGauges = Boolean(
        mission.validationMode !== 'single'
        && val.scrutinyBudget
        && val.userTestingBudget,
      )
      const sUsed = val.scrutinyBudget ? Math.max(val.scrutinyBudget.attempts, val.scrutinyBudget.rounds) : 0
      const sMax = val.scrutinyBudget ? val.scrutinyBudget.max : val.maxValidationRounds
      const utUsed = val.userTestingBudget ? Math.max(val.userTestingBudget.attempts, val.userTestingBudget.rounds) : 0
      const utMax = val.userTestingBudget ? val.userTestingBudget.max : val.maxValidationRounds
      const singleUsed = val.budgetScope === 'milestone' ? val.activeUsed : val.roundsUsed
      const singleMax = val.budgetScope === 'milestone' ? val.activeMax : val.maxValidationRounds

      const slotBarColor = activationPool.active >= activationPool.max
        ? 'var(--dsw-alias-state-error-primary)'
        : (activationPool.utilizationPct >= 75
          ? 'var(--dsw-alias-state-warn-label)'
          : 'var(--dsw-alias-state-business-primary)')

      const totalGroups = contextShield.activeGroupsCount + contextShield.hiddenGroupsCount
      const activeGroupPct = totalGroups > 0
        ? Math.round((contextShield.activeGroupsCount / totalGroups) * 100)
        : 0
      const savedTokensText = contextShield.estimatedSavedTokens !== null && contextShield.estimatedSavedTokens > 0
        ? formatCompactTokens(contextShield.estimatedSavedTokens)
        : null
      const realHostTokensText = roleTokens.total !== null
        ? formatCompactTokens(roleTokens.total)
        : null
      const roleTokensTooltip = roleTokens.total !== null
        ? [
          roleTokens.workers !== null ? `Workers: ${formatCompactTokens(roleTokens.workers)}` : null,
          roleTokens.validators !== null ? `Validators: ${formatCompactTokens(roleTokens.validators)}` : null,
          roleTokens.planning !== null ? `Planning: ${formatCompactTokens(roleTokens.planning)}` : null,
        ].filter(Boolean).join(' · ')
        : undefined

      const cardStyle = {
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        padding: '10px 12px',
        borderRadius: '9px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        minWidth: 0,
      }
      const cardHeadingStyle = {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '6px',
        fontSize: '11px',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary)',
      }

      return h('section', {
        className: 'mp-kpi-grid',
        'data-mission-kpi-hud': '',
        'aria-label': analyticsText(t, 'cockpit.kpi.hudAria', 'Mission executive metrics'),
        style: {
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(215px, 1fr))',
          gap: '10px',
          minWidth: 0,
        },
      },
        // Card 1: Completion & Throughput
        h('div', { className: 'mp-kpi-card', 'data-mission-kpi-card': 'completion', style: cardStyle },
          h('div', { style: cardHeadingStyle },
            h('span', null, analyticsText(t, 'cockpit.kpi.completionTitle', 'Completion & Throughput')),
            activeMilestone
              ? h('span', {
                style: S.pill,
                title: activeMilestone.title || activeMilestone.id,
                'data-mission-kpi-milestone': activeMilestone.id,
              }, analyticsText(t, 'cockpit.kpi.activeMilestone', 'Active: {id}', { id: activeMilestone.id }))
              : null),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 } },
            renderKpiRadialRing({
              ratio: taskProgress.total > 0 ? (taskProgress.done / taskProgress.total) : 0,
              centerText: `${taskProgress.pct}%`,
              strokeColor: completionStroke,
              size: 56,
              ariaLabel: analyticsText(t, 'cockpit.kpi.tasksDone', '{done}/{total} done', { done: taskProgress.done, total: taskProgress.total }),
              dataAttr: { 'data-mission-kpi-completion-ring': String(taskProgress.pct) },
            }),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0, flex: '1 1 auto' } },
              h('strong', {
                style: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)', fontVariantNumeric: 'tabular-nums' },
              }, taskProgress.total > 0
                ? analyticsText(t, 'cockpit.kpi.tasksDone', '{done}/{total} done', { done: taskProgress.done, total: taskProgress.total })
                : analyticsText(t, 'cockpit.kpi.noTasks', 'No tasks yet')),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
                taskProgress.running > 0
                  ? h('span', { style: { ...S.pill, ...S.pillActive } },
                    analyticsText(t, 'cockpit.kpi.running', '{count} running', { count: taskProgress.running }))
                  : null,
                taskProgress.problems > 0
                  ? h('span', { style: { ...S.pill, ...S.pillError } },
                    analyticsText(t, 'cockpit.kpi.problems', '{count} issues', { count: taskProgress.problems }))
                  : null,
                taskProgress.pending > 0
                  ? h('span', { style: S.pill },
                    analyticsText(t, 'cockpit.kpi.pending', '{count} pending', { count: taskProgress.pending }))
                  : null)))),

        // Card 2: Dual Validation Budget Gauges
        h('div', {
          className: 'mp-kpi-card',
          'data-mission-kpi-card': 'validation',
          'data-mission-budget-gauges': hasDualGauges ? 'dual' : 'single',
          title: val.tooltip || undefined,
          style: cardStyle,
        },
          h('div', { style: cardHeadingStyle },
            h('span', null, analyticsText(t, 'cockpit.kpi.validationTitle', 'Validation Budget')),
            h('span', { style: S.pill }, val.scopeLabel)),
          hasDualGauges
            ? h('div', {
              className: 'mp-kpi-gauges',
              style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px', alignItems: 'center' },
            },
              h('div', {
                'data-mission-budget-gauge': 'scrutiny',
                style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 },
              },
                renderKpiRadialRing({
                  ratio: sMax > 0 ? Math.min(1, sUsed / sMax) : 0,
                  centerText: `${sUsed}/${sMax}`,
                  strokeColor: budgetGaugeStroke(sUsed, sMax, val.scrutinyBudget.exhausted, mission.scrutinyValidation?.verdict),
                  size: 48,
                  strokeWidth: 5,
                  ariaLabel: `Scrutiny ${sUsed}/${sMax}`,
                }),
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                  h('span', { style: { fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
                    analyticsText(t, 'cockpit.kpi.scrutiny', 'Scrutiny')),
                  mission.scrutinyValidation?.verdict
                    ? h('span', { style: verdictPillStyle(mission.scrutinyValidation.verdict) }, String(mission.scrutinyValidation.verdict))
                    : (val.scrutinyBudget.exhausted
                      ? h('span', { style: { ...S.pill, ...S.pillError } }, analyticsText(t, 'cockpit.kpi.exhausted', 'Exhausted'))
                      : null))),
              h('div', {
                'data-mission-budget-gauge': 'user_testing',
                style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 },
              },
                renderKpiRadialRing({
                  ratio: utMax > 0 ? Math.min(1, utUsed / utMax) : 0,
                  centerText: `${utUsed}/${utMax}`,
                  strokeColor: budgetGaugeStroke(utUsed, utMax, val.userTestingBudget.exhausted, mission.userTestingValidation?.verdict),
                  size: 48,
                  strokeWidth: 5,
                  ariaLabel: `User Testing ${utUsed}/${utMax}`,
                }),
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                  h('span', { style: { fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
                    analyticsText(t, 'cockpit.kpi.userTesting', 'User Testing')),
                  mission.userTestingValidation?.verdict
                    ? h('span', { style: verdictPillStyle(mission.userTestingValidation.verdict) }, String(mission.userTestingValidation.verdict))
                    : (mission.userTestingValidation?.skipped
                      ? h('span', { style: S.pill }, analyticsText(t, 'cockpit.quality.statusSkipped', 'Skipped'))
                      : (val.userTestingBudget.exhausted
                        ? h('span', { style: { ...S.pill, ...S.pillError } }, analyticsText(t, 'cockpit.kpi.exhausted', 'Exhausted'))
                        : null)))))
            : h('div', {
              className: 'mp-kpi-gauges',
              'data-mission-budget-gauge': 'single',
              style: { display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 },
            },
              renderKpiRadialRing({
                ratio: singleMax > 0 ? Math.min(1, singleUsed / singleMax) : 0,
                centerText: `${singleUsed}/${singleMax}`,
                strokeColor: budgetGaugeStroke(singleUsed, singleMax, val.activeExhausted, mission.lastValidation?.verdict),
                size: 56,
                ariaLabel: `Validation ${singleUsed}/${singleMax}`,
              }),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
                h('span', { style: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
                  analyticsText(t, 'cockpit.kpi.singleValidation', 'Validation')),
                mission.lastValidation?.verdict
                  ? h('span', { style: verdictPillStyle(mission.lastValidation.verdict) }, String(mission.lastValidation.verdict))
                  : null,
                val.activeExhausted
                  ? h('span', { style: { ...S.pill, ...S.pillError } }, analyticsText(t, 'cockpit.kpi.exhausted', 'Exhausted'))
                  : null))),

        // Card 3: Worker Pool & Host Quota
        h('div', { className: 'mp-kpi-card', 'data-mission-kpi-card': 'pool', style: cardStyle },
          h('div', { style: cardHeadingStyle },
            h('span', null, analyticsText(t, 'cockpit.kpi.poolTitle', 'Worker Pool & Host Quota')),
            h('span', {
              style: activationPool.active >= activationPool.max ? { ...S.pill, ...S.pillError } : S.pill,
              'data-mission-kpi-slots': `${activationPool.active}/${activationPool.max}`,
            }, analyticsText(t, 'cockpit.kpi.slotsUsed', '{active}/{max} slots', { active: activationPool.active, max: activationPool.max }))),
          h('div', {
            className: 'mp-kpi-bar',
            role: 'progressbar',
            'aria-valuenow': activationPool.active,
            'aria-valuemin': 0,
            'aria-valuemax': activationPool.max,
            'aria-label': analyticsText(t, 'cockpit.kpi.slotsAria', 'Host active subagent slots: {active} of {max}', {
              active: activationPool.active,
              max: activationPool.max,
            }),
            style: {
              width: '100%',
              height: '6px',
              borderRadius: '999px',
              overflow: 'hidden',
              background: 'var(--dsw-alias-bg-layer-3)',
            },
          },
            activationPool.utilizationPct > 0
              ? h('div', {
                style: {
                  width: `${activationPool.utilizationPct}%`,
                  height: '100%',
                  background: slotBarColor,
                  transition: 'width 160ms ease',
                },
              })
              : null),
          poolModels.length > 0
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0 } },
              h('div', {
                className: 'mp-kpi-model-bar',
                'data-mission-kpi-models': String(poolModels.length),
                title: analyticsText(t, 'cockpit.kpi.modelsLabel', 'Model distribution'),
                style: {
                  display: 'flex',
                  width: '100%',
                  height: '6px',
                  borderRadius: '999px',
                  overflow: 'hidden',
                  background: 'var(--dsw-alias-bg-layer-3)',
                  gap: '1px',
                },
              },
                ...poolModels.map((entry, idx) => h('div', {
                  key: `mbar-${entry.model}`,
                  title: `${entry.provider ? `${entry.provider}/` : ''}${entry.model}: ${entry.count} (${entry.pct}%)`,
                  style: {
                    width: `${Math.max(entry.pct, 4)}%`,
                    height: '100%',
                    background: ANALYTICS_MODEL_PALETTE[idx % ANALYTICS_MODEL_PALETTE.length],
                  },
                }))),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
                ...poolModels.slice(0, 4).map((entry, idx) => h('span', {
                  key: `mchip-${entry.model}`,
                  style: { ...S.pill, gap: '4px' },
                  title: `${entry.provider ? `${entry.provider}/` : ''}${entry.model} · total ${entry.count}, running ${entry.runningCount}, failed ${entry.failedCount}`,
                },
                  h('span', {
                    style: {
                      ...S.dot,
                      background: ANALYTICS_MODEL_PALETTE[idx % ANALYTICS_MODEL_PALETTE.length],
                    },
                  }),
                  h('span', null, `${entry.model} ×${entry.count}`)))))
            : h('p', { style: { ...S.note, fontSize: '11px' } },
              analyticsText(t, 'cockpit.kpi.noModels', 'No routed tasks yet'))),

        // Card 4: Context Shield & Security
        h('div', { className: 'mp-kpi-card', 'data-mission-kpi-card': 'shield', style: cardStyle },
          h('div', { style: cardHeadingStyle },
            h('span', null, analyticsText(t, 'cockpit.kpi.shieldTitle', 'Context Shield & Security')),
            h('span', { style: S.pill }, contextShield.mode || '—')),
          totalGroups > 0
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
              h('div', {
                className: 'mp-kpi-bar',
                style: {
                  display: 'flex',
                  width: '100%',
                  height: '6px',
                  borderRadius: '999px',
                  overflow: 'hidden',
                  background: 'var(--dsw-alias-bg-layer-3)',
                },
              },
                activeGroupPct > 0
                  ? h('div', {
                    style: {
                      width: `${activeGroupPct}%`,
                      height: '100%',
                      background: 'var(--dsw-alias-state-business-primary)',
                    },
                  })
                  : null,
                contextShield.hiddenGroupsCount > 0
                  ? h('div', {
                    style: {
                      width: `${100 - activeGroupPct}%`,
                      height: '100%',
                      background: 'var(--dsw-alias-state-success-primary)',
                      opacity: 0.75,
                    },
                  })
                  : null),
              h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
                h('span', null, analyticsText(t, 'cockpit.kpi.groupsActive', '{active} active', { active: contextShield.activeGroupsCount })),
                h('span', null, analyticsText(t, 'cockpit.kpi.groupsHidden', '{hidden} hidden ({tools} tools)', {
                  hidden: contextShield.hiddenGroupsCount,
                  tools: contextShield.hiddenToolsCount,
                }))))
            : null,
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
            savedTokensText
              ? h('span', {
                style: { ...S.pill, ...S.pillSuccess },
                'data-mission-kpi-saved-tokens': String(contextShield.estimatedSavedTokens),
              }, analyticsText(t, 'cockpit.kpi.savedTokens', '~{tokens} saved', { tokens: savedTokensText }))
              : null,
            h('span', {
              style: S.pill,
              'data-mission-kpi-host-tokens': roleTokens.total !== null ? String(roleTokens.total) : 'unavailable',
              title: roleTokensTooltip,
            }, `${analyticsText(t, 'cockpit.kpi.hostTokensLabel', 'Host tokens')}: ${realHostTokensText || analyticsText(t, 'cockpit.kpi.hostTokensUnavailable', '— (unreported)')}`),
            h('span', {
              style: contextShield.guardDenialsCount > 0
                ? { ...S.pill, ...S.pillError }
                : { ...S.pill, ...S.pillSuccess },
              'data-mission-kpi-guard-denials': String(contextShield.guardDenialsCount),
            }, contextShield.guardDenialsCount > 0
              ? analyticsText(t, 'cockpit.kpi.guardDenials', '{count} guard denial(s)', { count: contextShield.guardDenialsCount })
              : analyticsText(t, 'cockpit.kpi.guardClean', '0 denials')))))
    }

    function matrixCellVisual(status, t) {
      if (status === 'pass') {
        return {
          glyph: '✓',
          label: analyticsText(t, 'cockpit.quality.statusPass', 'Pass'),
          style: {
            background: 'var(--dsw-alias-state-success-tertiary)',
            color: 'var(--dsw-alias-state-success-primary)',
            borderColor: 'transparent',
          },
        }
      }
      if (status === 'fail') {
        return {
          glyph: '✕',
          label: analyticsText(t, 'cockpit.quality.statusFail', 'Fail'),
          style: {
            background: 'var(--dsw-alias-bg-layer-2)',
            color: 'var(--dsw-alias-state-error-primary)',
            borderColor: 'var(--dsw-alias-state-error-primary)',
          },
        }
      }
      if (status === 'blocked') {
        return {
          glyph: '!',
          label: analyticsText(t, 'cockpit.quality.statusBlocked', 'Blocked'),
          style: {
            background: 'var(--dsw-alias-state-warn-tertiary)',
            color: 'var(--dsw-alias-state-warn-label)',
            borderColor: 'transparent',
          },
        }
      }
      if (status === 'skipped') {
        return {
          glyph: '–',
          label: analyticsText(t, 'cockpit.quality.statusSkipped', 'Skipped'),
          style: {
            background: 'var(--dsw-alias-bg-layer-2)',
            color: 'var(--dsw-alias-label-tertiary)',
            borderColor: 'var(--dsw-alias-border-l1)',
            borderStyle: 'dashed',
          },
        }
      }
      if (status === 'na') {
        return {
          glyph: '·',
          label: analyticsText(t, 'cockpit.quality.statusNa', 'N/A'),
          style: {
            background: 'transparent',
            color: 'var(--dsw-alias-label-tertiary)',
            borderColor: 'var(--dsw-alias-border-l1)',
          },
        }
      }
      return {
        glyph: '○',
        label: analyticsText(t, 'cockpit.quality.statusPending', 'Pending'),
        style: {
          background: 'var(--dsw-alias-bg-layer-2)',
          color: 'var(--dsw-alias-label-secondary)',
          borderColor: 'var(--dsw-alias-border-l1)',
        },
      }
    }

    function MissionQualityPanel({ mission, onSelectTask, t }) {
      const [expanded, setExpanded] = React.useState(null)

      if (!mission || typeof mission !== 'object') return null

      const matrix = buildAssertionMatrixModel(mission)
      const series = buildBlockerConvergenceSeries(mission)

      const toggleExpand = (rowId, colKey = null) => {
        setExpanded(cur => {
          if (cur && cur.rowId === rowId && (colKey === null || cur.colKey === colKey)) return null
          return { rowId, colKey }
        })
      }

      const matrixColumns = [
        { key: 'worker', label: analyticsText(t, 'cockpit.quality.colWorker', 'Worker') },
        { key: 'hostGate', label: analyticsText(t, 'cockpit.quality.colHostGate', 'Host Gate') },
        { key: 'scrutiny', label: analyticsText(t, 'cockpit.quality.colScrutiny', 'Scrutiny') },
        { key: 'userTesting', label: analyticsText(t, 'cockpit.quality.colUserTesting', 'User Test') },
      ]

      const renderBlockerChart = () => {
        if (series.rounds.length === 0) {
          return h('p', {
            style: S.note,
            'data-mission-blocker-empty': '',
          }, analyticsText(t, 'cockpit.quality.chartEmpty', 'No validation rounds recorded yet. Run validation to track blocker burn-down.'))
        }

        const count = series.rounds.length
        const padLeft = 30
        const padRight = 14
        const padTop = 20
        const padBottom = 34
        const slotWidth = Math.max(44, Math.min(72, Math.floor(380 / Math.max(1, count))))
        const plotWidth = Math.max(220, count * slotWidth)
        const svgWidth = padLeft + plotWidth + padRight
        const svgHeight = 180
        const plotHeight = svgHeight - padTop - padBottom

        const barTotals = series.rounds.map(r => r.resolved + r.open + r.persistent + r.newlyIntroduced)
        const maxVal = Math.max(1, ...barTotals)
        const midVal = maxVal > 1 ? Math.ceil(maxVal / 2) : null
        const yFor = val => padTop + plotHeight - (val / maxVal) * plotHeight
        const barWidth = Math.max(16, Math.min(34, Math.floor(slotWidth * 0.56)))

        const trendPoints = series.rounds.map((r, idx) => {
          const cx = padLeft + idx * slotWidth + slotWidth / 2
          const openTotal = r.open + r.persistent + r.newlyIntroduced
          return { x: cx, y: yFor(openTotal), value: openTotal }
        })

        return h('div', { className: 'mp-chart-scroll', style: { overflowX: 'auto', minWidth: 0 } },
          h('svg', {
            className: 'mp-chart-svg',
            'data-mission-blocker-svg': '',
            width: '100%',
            viewBox: `0 0 ${svgWidth} ${svgHeight}`,
            role: 'img',
            'aria-label': analyticsText(t, 'cockpit.quality.chartAria', 'Blocker convergence burn-down across {count} validation rounds', { count }),
            style: { display: 'block', minWidth: `${Math.min(svgWidth, 280)}px`, maxHeight: '210px' },
          },
            // Horizontal gridlines
            ...[0, ...(midVal !== null && midVal !== maxVal ? [midVal] : []), maxVal].map(tick => {
              const y = yFor(tick)
              return h('g', { key: `grid-${tick}` },
                h('line', {
                  x1: padLeft,
                  y1: y,
                  x2: svgWidth - padRight,
                  y2: y,
                  stroke: 'var(--dsw-alias-border-l1)',
                  strokeWidth: 1,
                  strokeDasharray: tick === 0 ? undefined : '3 3',
                }),
                h('text', {
                  x: padLeft - 6,
                  y: y + 3,
                  textAnchor: 'end',
                  fontSize: '10',
                  fill: 'var(--dsw-alias-label-tertiary)',
                  style: { fontVariantNumeric: 'tabular-nums' },
                }, String(tick)))
            }),
            // Stacked bars per round
            ...series.rounds.map((round, idx) => {
              const cx = padLeft + idx * slotWidth + slotWidth / 2
              const x = cx - barWidth / 2
              const openPersistent = round.open + round.persistent
              const newBlockers = round.newlyIntroduced
              const total = round.resolved + openPersistent + newBlockers
              const baselineY = padTop + plotHeight

              const segs = []
              let cursorY = baselineY
              if (round.resolved > 0) {
                const segH = (round.resolved / maxVal) * plotHeight
                cursorY -= segH
                segs.push({ key: 'resolved', y: cursorY, h: segH, fill: 'var(--dsw-alias-state-success-primary)' })
              }
              if (openPersistent > 0) {
                const segH = (openPersistent / maxVal) * plotHeight
                cursorY -= segH
                segs.push({ key: 'open', y: cursorY, h: segH, fill: 'var(--dsw-alias-state-warn-label)' })
              }
              if (newBlockers > 0) {
                const segH = (newBlockers / maxVal) * plotHeight
                cursorY -= segH
                segs.push({ key: 'new', y: cursorY, h: segH, fill: 'var(--dsw-alias-state-error-primary)' })
              }

              const verdictDotColor = isPassingVerdictText(round.verdict)
                ? 'var(--dsw-alias-state-success-primary)'
                : (round.verdict === 'ERROR'
                  ? 'var(--dsw-alias-state-error-primary)'
                  : (round.verdict === 'RETRY'
                    ? 'var(--dsw-alias-state-warn-label)'
                    : 'var(--dsw-alias-label-tertiary)'))

              const tooltip = `${round.label}${round.verdict ? ` (${round.verdict})` : ''} · `
                + `${analyticsText(t, 'cockpit.quality.legendResolved', 'Resolved')}: ${round.resolved}, `
                + `${analyticsText(t, 'cockpit.quality.legendOpenPersistent', 'Open / Persistent')}: ${openPersistent}, `
                + `${analyticsText(t, 'cockpit.quality.legendNewBlockers', 'New / Blockers')}: ${newBlockers}`

              return h('g', { key: `bar-${idx}`, 'data-mission-blocker-bar': String(idx) },
                h('title', null, tooltip),
                total > 0
                  ? segs.map(seg => h('rect', {
                    key: seg.key,
                    x,
                    y: seg.y,
                    width: barWidth,
                    height: Math.max(2, seg.h),
                    rx: 2,
                    fill: seg.fill,
                    fillOpacity: 0.88,
                  }))
                  : h('rect', {
                    x,
                    y: baselineY - 3,
                    width: barWidth,
                    height: 3,
                    rx: 1.5,
                    fill: verdictDotColor,
                    fillOpacity: 0.75,
                  }),
                h('circle', {
                  cx,
                  cy: Math.max(8, (total > 0 ? cursorY : baselineY - 3) - 7),
                  r: 3,
                  fill: verdictDotColor,
                }),
                h('text', {
                  x: cx,
                  y: svgHeight - 12,
                  textAnchor: 'middle',
                  fontSize: '10',
                  fill: 'var(--dsw-alias-label-secondary)',
                }, round.label.length > 10 ? `${round.label.slice(0, 9)}…` : round.label))
            }),
            // Burn-down trendline over unresolved blockers when >= 2 rounds
            trendPoints.length >= 2
              ? h('g', { 'data-mission-blocker-trend': '' },
                h('polyline', {
                  fill: 'none',
                  stroke: 'var(--dsw-alias-state-error-primary)',
                  strokeWidth: 1.5,
                  strokeDasharray: '4 2',
                  strokeOpacity: 0.75,
                  points: trendPoints.map(pt => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' '),
                }),
                ...trendPoints.map((pt, idx) => h('circle', {
                  key: `tp-${idx}`,
                  cx: pt.x,
                  cy: pt.y,
                  r: 2.5,
                  fill: 'var(--dsw-alias-bg-layer-1)',
                  stroke: 'var(--dsw-alias-state-error-primary)',
                  strokeWidth: 1.5,
                })))
              : null))
      }

      return h('section', {
        className: 'mp-quality-grid',
        'aria-label': analyticsText(t, 'cockpit.quality.panelAria', 'Mission quality and validation analytics'),
        style: {
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))',
          gap: '12px',
          minWidth: 0,
        },
      },
        // Left/Top: Contract Assertion x Verifier Heatmap Matrix
        h('div', {
          className: 'mp-matrix-panel',
          'data-mission-assertion-matrix': String(matrix.rows.length),
          style: {
            ...S.section,
            gap: '8px',
            minWidth: 0,
          },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('h3', { style: S.title }, analyticsText(t, 'cockpit.quality.matrixTitle', 'Assertion × Verifier Matrix')),
            matrix.summary.total > 0
              ? h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
                matrix.summary.pass > 0
                  ? h('span', { style: { ...S.pill, ...S.pillSuccess } }, `✓ ${matrix.summary.pass}`)
                  : null,
                matrix.summary.fail > 0
                  ? h('span', { style: { ...S.pill, ...S.pillError } }, `✕ ${matrix.summary.fail}`)
                  : null,
                matrix.summary.blocked > 0
                  ? h('span', { style: { ...S.pill, ...S.pillWarn } }, `! ${matrix.summary.blocked}`)
                  : null,
                matrix.summary.pending > 0
                  ? h('span', { style: S.pill }, `○ ${matrix.summary.pending}`)
                  : null)
              : null),
          matrix.rows.length === 0
            ? h('p', { style: S.note, 'data-mission-matrix-empty': '' },
              analyticsText(t, 'cockpit.quality.matrixEmpty', 'No validation contract assertions defined yet.'))
            : h('div', { className: 'mp-matrix-table-wrap', style: { overflowX: 'auto', minWidth: 0 } },
              h('div', {
                className: 'mp-matrix-table',
                role: 'table',
                style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '340px' },
              },
                h('div', {
                  className: 'mp-matrix-header',
                  role: 'row',
                  style: {
                    display: 'grid',
                    gridTemplateColumns: 'minmax(140px, 1fr) repeat(4, 58px)',
                    gap: '4px',
                    alignItems: 'center',
                    padding: '4px 6px',
                    fontSize: '10px',
                    fontWeight: 600,
                    color: 'var(--dsw-alias-label-tertiary)',
                    borderBottom: '1px solid var(--dsw-alias-border-l1)',
                  },
                },
                  h('span', { role: 'columnheader' }, analyticsText(t, 'cockpit.quality.colAssertion', 'Assertion')),
                  ...matrixColumns.map(col => h('span', {
                    key: `hdr-${col.key}`,
                    role: 'columnheader',
                    style: { textAlign: 'center' },
                  }, col.label))),
                ...matrix.rows.map(row => {
                  const isExpanded = expanded?.rowId === row.id
                  const focusedCol = isExpanded ? expanded.colKey : null
                  return h('div', {
                    key: `mrow-${row.id}`,
                    className: 'mp-matrix-row-group',
                    'data-mission-matrix-row': row.id,
                    style: { display: 'flex', flexDirection: 'column', gap: '4px' },
                  },
                    h('div', {
                      className: 'mp-matrix-row',
                      role: 'row',
                      style: {
                        display: 'grid',
                        gridTemplateColumns: 'minmax(140px, 1fr) repeat(4, 58px)',
                        gap: '4px',
                        alignItems: 'center',
                        padding: '4px 6px',
                        borderRadius: '6px',
                        border: isExpanded
                          ? '1px solid var(--dsw-alias-state-business-primary)'
                          : '1px solid var(--dsw-alias-border-l1)',
                        background: isExpanded
                          ? 'var(--dsw-alias-bg-layer-2)'
                          : 'var(--dsw-alias-bg-layer-1)',
                      },
                    },
                      h('button', {
                        type: 'button',
                        className: 'mp-control mp-matrix-row-btn',
                        'aria-expanded': isExpanded,
                        'data-mission-matrix-toggle': row.id,
                        onClick: () => toggleExpand(row.id, null),
                        style: {
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'flex-start',
                          gap: '2px',
                          padding: '2px 4px',
                          border: 'none',
                          background: 'transparent',
                          color: 'var(--dsw-alias-label-primary)',
                          cursor: 'pointer',
                          textAlign: 'left',
                          minWidth: 0,
                          width: '100%',
                        },
                      },
                        h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap', maxWidth: '100%' } },
                          h('strong', { style: { fontSize: '11px', fontFamily: 'monospace' } }, row.id),
                          h('span', { style: { ...S.pill, fontSize: '10px', padding: '0 5px' } }, row.milestoneId),
                          row.synthesized
                            ? h('span', { style: { ...S.pill, ...S.pillWarn, fontSize: '10px', padding: '0 5px' } },
                              analyticsText(t, 'cockpit.quality.synthesizedTag', 'synthesized'))
                            : null),
                        row.description
                          ? h('span', {
                            style: {
                              fontSize: '11px',
                              color: 'var(--dsw-alias-label-secondary)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              maxWidth: '100%',
                              display: 'block',
                            },
                            title: row.description,
                          }, row.description)
                          : null),
                      ...matrixColumns.map(col => {
                        const cellStatus = row.cells[col.key] || 'pending'
                        const vis = matrixCellVisual(cellStatus, t)
                        const isCellFocused = focusedCol === col.key
                        return h('button', {
                          key: `cell-${row.id}-${col.key}`,
                          type: 'button',
                          className: 'mp-control mp-matrix-cell',
                          'data-mission-matrix-cell': `${row.id}:${col.key}`,
                          'data-cell-status': cellStatus,
                          'aria-pressed': isCellFocused,
                          title: `${row.id} · ${col.label}: ${vis.label}`,
                          onClick: () => toggleExpand(row.id, col.key),
                          style: {
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            height: '26px',
                            width: '100%',
                            padding: '0 4px',
                            borderRadius: '5px',
                            border: '1px solid var(--dsw-alias-border-l1)',
                            fontSize: '12px',
                            fontWeight: 600,
                            cursor: 'pointer',
                            ...vis.style,
                            ...(isCellFocused
                              ? { boxShadow: '0 0 0 1px var(--dsw-alias-state-business-primary)' }
                              : {}),
                          },
                        }, vis.glyph)
                      })),
                    isExpanded
                      ? h('div', {
                        className: 'mp-matrix-detail',
                        'data-mission-matrix-detail': row.id,
                        style: {
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '6px',
                          padding: '8px 10px',
                          borderRadius: '6px',
                          border: '1px solid var(--dsw-alias-border-l2)',
                          background: 'var(--dsw-alias-bg-layer-2)',
                          fontSize: '11px',
                        },
                      },
                        h('div', { style: S.row },
                          h('span', { style: assertionStatusStyle(row.overallStatus) }, String(row.overallStatus).toUpperCase()),
                          h('span', { style: S.pill }, `${row.milestoneId} · ${row.verifier}`),
                          focusedCol
                            ? h('span', { style: { ...S.pill, ...S.pillActive } },
                              `${matrixColumns.find(c => c.key === focusedCol)?.label || focusedCol}: ${matrixCellVisual(row.cells[focusedCol], t).label}`)
                            : null),
                        row.description
                          ? h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, row.description)
                          : null,
                        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                          h('span', { style: { ...S.label, fontWeight: 600, fontSize: '11px' } },
                            analyticsText(t, 'cockpit.quality.evidenceLabel', 'Evidence')),
                          h('p', { style: { ...S.note, overflowWrap: 'anywhere' } },
                            row.evidence || analyticsText(t, 'cockpit.quality.noEvidence', 'No verification evidence recorded yet.'))),
                        row.findings.length > 0
                          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                            h('span', { style: { ...S.label, fontWeight: 600, fontSize: '11px' } },
                              analyticsText(t, 'cockpit.quality.findingsLabel', 'Findings ({count})', { count: row.findings.length })),
                            ...row.findings.map((finding, fIdx) => h('div', {
                              key: `mf-${row.id}-${finding.id || fIdx}`,
                              style: { display: 'flex', alignItems: 'flex-start', gap: '5px', flexWrap: 'wrap' },
                            },
                              h('span', { style: findingSeverityStyle(finding.severity) }, finding.severity),
                              finding.fileLine ? h('code', { style: S.codeChip }, finding.fileLine) : null,
                              finding.message ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } }, finding.message) : null)))
                          : null,
                        row.linkedTaskIds.length > 0
                          ? h('div', { style: S.row },
                            h('span', { style: { ...S.label, fontWeight: 600, fontSize: '11px' } },
                              `${analyticsText(t, 'cockpit.quality.linkedTasksLabel', 'Linked tasks')}:`),
                            ...row.linkedTaskIds.map(taskId => h('button', {
                              key: `jump-${row.id}-${taskId}`,
                              type: 'button',
                              className: 'mp-control',
                              style: S.chipBtn,
                              'data-mission-matrix-task-jump': taskId,
                              onClick: () => {
                                if (typeof onSelectTask === 'function') onSelectTask(taskId)
                              },
                            }, taskId)))
                          : null)
                      : null)
                })))),

        // Right/Bottom: Blocker Convergence Burn-down Chart
        h('div', {
          className: 'mp-chart-panel',
          'data-mission-blocker-chart': String(series.rounds.length),
          style: {
            ...S.section,
            gap: '8px',
            minWidth: 0,
          },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('h3', { style: S.title }, analyticsText(t, 'cockpit.quality.chartTitle', 'Blocker Convergence')),
            h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
              series.rounds.length > 0
                ? [
                  h('span', { key: 'res', style: { ...S.pill, ...S.pillSuccess } },
                    analyticsText(t, 'cockpit.quality.resolvedTotal', '{count} resolved', { count: series.totalResolved })),
                  h('span', { key: 'opn', style: series.totalOpen > 0 ? { ...S.pill, ...S.pillError } : S.pill },
                    analyticsText(t, 'cockpit.quality.openTotal', '{count} open', { count: series.totalOpen })),
                ]
                : null,
              series.scopeDriftWarning
                ? h('span', {
                  style: { ...S.pill, ...S.pillWarn },
                  role: 'alert',
                  'data-mission-scope-drift-badge': 'true',
                  title: series.scopeDriftReasons.join(' · ') || undefined,
                }, `⚠ ${analyticsText(t, 'cockpit.quality.scopeDriftBadge', 'Scope Drift')}`)
                : null)),
          series.rounds.length > 0
            ? h('div', {
              className: 'mp-chart-legend',
              style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
            },
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-success-primary)' } }),
                analyticsText(t, 'cockpit.quality.legendResolved', 'Resolved')),
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-warn-label)' } }),
                analyticsText(t, 'cockpit.quality.legendOpenPersistent', 'Open / Persistent')),
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-error-primary)' } }),
                analyticsText(t, 'cockpit.quality.legendNewBlockers', 'New / Blockers')))
            : null,
          renderBlockerChart(),
          series.scopeDriftWarning && series.scopeDriftReasons.length > 0
            ? h('div', {
              style: { ...S.warnNotice, padding: '6px 8px', fontSize: '11px', display: 'flex', flexDirection: 'column', gap: '2px' },
            },
              ...series.scopeDriftReasons.slice(0, 4).map((reason, idx) => h('span', {
                key: `drift-${idx}`,
                style: { overflowWrap: 'anywhere' },
              }, `• ${reason}`)))
            : null))
    }

    const EMPTY_TOOL_NODES = Object.freeze([])
    const NOOP_TOOL_SOURCE = Object.freeze({
      subscribe: () => () => {},
      getSnapshot: () => EMPTY_TOOL_NODES,
    })

    const VALIDATOR_VERDICT_SET = new Set(['PASS', 'PASS_WITH_NOTES', 'RETRY'])
    const ADVISOR_VERDICT_SET = new Set(['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE'])

    function extractStructuredOutputFromToolBlocks(toolNodes) {
      if (!Array.isArray(toolNodes) || toolNodes.length === 0) return null
      let lastRaw = null
      const visitBlock = block => {
        if (!block || typeof block !== 'object') return
        const toolName = block.name || block.call?.name || ''
        if (
          block.kind === 'tool-result'
          && block.isError === false
          && toolName === 'structured_output'
          && typeof block.call?.argsRaw === 'string'
        ) {
          lastRaw = block.call.argsRaw
        }
        if (Array.isArray(block.subCalls)) {
          for (const child of block.subCalls) visitBlock(child)
        }
      }
      for (const entry of toolNodes) {
        if (!entry || typeof entry !== 'object') continue
        visitBlock(entry.root && typeof entry.root === 'object' ? entry.root : entry)
      }
      return lastRaw
    }

    function extractTurnStructuredOutput(snapshot, turnProp) {
      const turnNo = typeof turnProp === 'number' ? turnProp : turnProp?.turn
      if (!snapshot || !Number.isInteger(turnNo)) return null
      const keys = typeof snapshot.locations?.getTurn === 'function'
        ? snapshot.locations.getTurn(turnNo)
        : null
      if (!Array.isArray(keys) || keys.length === 0 || typeof snapshot.nodes?.get !== 'function') return null
      const toolPayloads = []
      for (const key of keys) {
        const node = snapshot.nodes.get(key)
        if (!node || node.kind !== 'tool-call' || !node.data) continue
        toolPayloads.push(node.data)
      }
      return extractStructuredOutputFromToolBlocks(toolPayloads)
    }

    function parseMissionSubagentRoleFromLabel(subagentLabel) {
      if (typeof subagentLabel !== 'string') return null
      const label = subagentLabel.trim()
      if (!label.startsWith('Mission · ')) return null
      const lower = label.toLowerCase()
      if (lower.startsWith('mission · validator')) {
        if (lower.includes('user_testing')) return { role: 'validator', validatorKind: 'user_testing' }
        if (lower.includes('scrutiny')) return { role: 'validator', validatorKind: 'scrutiny' }
        return { role: 'validator', validatorKind: null }
      }
      if (/^mission\s*·\s*(?:planning_critic|planning_advisor|plan_advisor|plan_critic|advise)\b/u.test(lower)) {
        const isLegacyCritic = lower.includes('plan_critic') || lower.includes('planning_critic')
        return { role: isLegacyCritic ? 'critic' : 'advisor', validatorKind: null }
      }
      return null
    }

    function classifyMissionStructuredOutput(rawJson, subagentLabel) {
      if (typeof rawJson !== 'string' || !rawJson.trim()) return null
      const labelInfo = parseMissionSubagentRoleFromLabel(subagentLabel)
      if (!labelInfo) return null
      let parsed
      try {
        parsed = JSON.parse(rawJson)
      } catch {
        return null
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      if (typeof parsed.summary !== 'string') return null

      if (labelInfo.role === 'validator') {
        if (!VALIDATOR_VERDICT_SET.has(parsed.verdict)) return null
        const hasValidatorFields = Array.isArray(parsed.assertion_results)
          || Array.isArray(parsed.blockers)
          || Array.isArray(parsed.findings)
        if (!hasValidatorFields) return null
        return {
          kind: 'validator',
          validatorKind: labelInfo.validatorKind,
          data: parsed,
          rawJson,
        }
      }

      if (!ADVISOR_VERDICT_SET.has(parsed.verdict)) return null
      const hasAdvisorFields = Array.isArray(parsed.critical_findings)
        || Array.isArray(parsed.verified_paths)
        || Array.isArray(parsed.recommendations)
        || Array.isArray(parsed.gaps_to_add)
        || Array.isArray(parsed.risks)
        || typeof parsed.stance === 'string'
      if (!hasAdvisorFields) return null
      const isRichAdvisor = Array.isArray(parsed.gaps_to_add)
        || Array.isArray(parsed.recommendations)
        || Array.isArray(parsed.risks)
        || Array.isArray(parsed.strengths)
        || typeof parsed.stance === 'string'
      return {
        kind: isRichAdvisor ? 'advisor' : 'critic',
        validatorKind: null,
        data: parsed,
        rawJson,
      }
    }

    function parseFileLineTarget(raw) {
      const text = String(raw ?? '').trim()
      if (!text) return null
      const lineMatch = /^(.+?):(\d+)(?:-\d+)?$/u.exec(text)
      if (lineMatch) {
        return { path: lineMatch[1], line: Number(lineMatch[2]), display: text }
      }
      return { path: text, line: null, display: text }
    }

    function openTailFileTarget(openFile, rawTarget) {
      if (typeof openFile !== 'function') return
      const target = parseFileLineTarget(rawTarget)
      if (!target || !target.path) return
      try {
        if (Number.isInteger(target.line) && target.line > 0) {
          openFile(target.path, { line: target.line })
        } else {
          openFile(target.path)
        }
      } catch {
        try { openFile(target.path) } catch { /* ignore */ }
      }
    }

    function readSubagentLabel({ useProjection, useSessions, sessions, sessionId }) {
      const fromHook = typeof useProjection === 'function' ? useProjection('subagent')?.label : null
      const fromSessionsHook = typeof useSessions === 'function'
        ? useSessions(s => s?.byId?.[sessionId]?.projectionValues?.subagent?.label ?? null)
        : null
      if (typeof fromHook === 'string' && fromHook.trim()) return fromHook.trim()
      if (typeof fromSessionsHook === 'string' && fromSessionsHook.trim()) return fromSessionsHook.trim()
      if (sessionId && typeof sessions?.binding === 'function') {
        try {
          const snap = sessions.binding(sessionId)?.session?.projections?.faceOf?.('subagent')?.getSnapshot?.()
          if (typeof snap?.label === 'string' && snap.label.trim()) return snap.label.trim()
        } catch { /* ignore */ }
      }
      return null
    }

    function MissionStructuredOutputTail({
      ctx,
      turn,
      sessionId,
      openFile,
      useChat,
      useProjection,
      useSessions,
      sessions,
      t: propT,
    }) {
      const t = useMissionT(ctx, propT)
      const [showRaw, setShowRaw] = React.useState(false)
      const [showExtra, setShowExtra] = React.useState(false)
      const [copied, setCopied] = React.useState(false)
      const mountedRef = React.useRef(true)
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        }
      }, [])

      const turnNo = typeof turn === 'number' ? turn : turn?.turn
      const nodeStore = typeof useChat === 'function' ? useChat(s => s?.nodes) : null
      const source = React.useMemo(
        () => (nodeStore && typeof nodeStore.turnDataSource === 'function' && Number.isInteger(turnNo)
          ? nodeStore.turnDataSource(turnNo, 'tool-call')
          : NOOP_TOOL_SOURCE),
        [nodeStore, turnNo],
      )
      const toolNodes = React.useSyncExternalStore(
        React.useCallback(cb => source.subscribe(cb), [source]),
        React.useCallback(() => source.getSnapshot(), [source]),
        React.useCallback(() => source.getSnapshot(), [source]),
      )
      const fallbackRaw = typeof useChat === 'function'
        ? useChat(s => (!s?.nodes?.turnDataSource ? extractTurnStructuredOutput(s, turnNo) : null))
        : null
      const subagentLabel = readSubagentLabel({ useProjection, useSessions, sessions, sessionId })

      const rawFromSource = React.useMemo(
        () => extractStructuredOutputFromToolBlocks(toolNodes),
        [toolNodes],
      )
      const rawJson = rawFromSource ?? fallbackRaw
      const parsed = React.useMemo(
        () => classifyMissionStructuredOutput(rawJson, subagentLabel),
        [rawJson, subagentLabel],
      )

      if (!parsed) return null

      const data = parsed.data
      const isValidator = parsed.kind === 'validator'
      const roleLabel = isValidator
        ? (parsed.validatorKind === 'user_testing'
          ? t('turnTail.role.validatorUserTesting')
          : parsed.validatorKind === 'scrutiny'
            ? t('turnTail.role.validatorScrutiny')
            : t('turnTail.role.validator'))
        : (parsed.kind === 'advisor' ? t('turnTail.role.advisor') : t('turnTail.role.critic'))

      const prettyJson = (() => {
        try { return JSON.stringify(data, null, 2) } catch { return parsed.rawJson }
      })()

      const handleCopy = () => {
        void copyToClipboard(prettyJson).then(ok => {
          if (!mountedRef.current || !ok) return
          setCopied(true)
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
          if (setTimer) {
            copyTimerRef.current = setTimer(() => {
              copyTimerRef.current = null
              if (mountedRef.current) setCopied(false)
            }, 2000)
          }
        })
      }

      const renderSectionList = (heading, items, renderItem, attrName) => {
        if (!Array.isArray(items) || items.length === 0) return null
        return h('div', {
          style: S.tailSection,
          ...(attrName ? { [attrName]: String(items.length) } : {}),
        },
          h('span', { style: S.tailHeading }, heading),
          h('ul', { style: S.tailList },
            ...items.map((item, idx) => renderItem(item, idx))))
      }

      const renderValidatorBody = () => {
        const blockers = Array.isArray(data.blockers) ? data.blockers.filter(Boolean) : []
        const findings = Array.isArray(data.findings) ? data.findings.filter(f => f && typeof f === 'object') : []
        const assertions = Array.isArray(data.assertion_results)
          ? data.assertion_results.filter(a => a && typeof a === 'object')
          : []
        const notes = Array.isArray(data.notes) ? data.notes.filter(Boolean) : []
        const checks = Array.isArray(data.adversarial_checks) ? data.adversarial_checks.filter(Boolean) : []
        const knowledge = Array.isArray(data.knowledge_notes) ? data.knowledge_notes.filter(Boolean) : []
        const hasExtras = checks.length > 0 || knowledge.length > 0

        return [
          data.summary
            ? h('div', { key: 'summary', 'data-mission-turn-tail-summary': '' },
              renderMarkdownBlock({ text: String(data.summary), t }))
            : null,
          renderSectionList(
            t('turnTail.blockersHeading', { count: blockers.length }),
            blockers,
            (item, idx) => h('li', { key: `blk-${idx}`, style: { ...S.note, color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere' } }, String(item)),
            'data-mission-turn-tail-blockers',
          ),
          renderSectionList(
            t('turnTail.findingsHeading', { count: findings.length }),
            findings,
            (f, idx) => {
              const sev = String(f.severity || 'P2_EDGE_NOTE')
              const fileLine = typeof f.file_line === 'string' ? f.file_line.trim() : ''
              return h('li', { key: `f-${idx}`, style: S.tailItem },
                h('div', { style: S.row },
                  h('span', { style: findingSeverityStyle(sev) }, sev),
                  f.assertion_id ? h('span', { style: S.codeChip }, String(f.assertion_id)) : null,
                  fileLine
                    ? (typeof openFile === 'function'
                      ? h('button', {
                        type: 'button',
                        className: 'mp-control',
                        style: S.chipBtn,
                        onClick: () => openTailFileTarget(openFile, fileLine),
                      }, fileLine)
                      : h('span', { style: S.codeChip }, fileLine))
                    : null),
                f.message ? h('span', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, String(f.message)) : null)
            },
            'data-mission-turn-tail-findings',
          ),
          renderSectionList(
            t('turnTail.assertionsHeading', { count: assertions.length }),
            assertions,
            (a, idx) => h('li', { key: `a-${idx}`, style: S.tailItem },
              h('div', { style: S.row },
                h('span', { style: S.codeChip }, String(a.id || '')),
                h('span', { style: assertionStatusStyle(a.status) }, String(a.status || 'pending').toUpperCase())),
              a.evidence ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(a.evidence)) : null),
            'data-mission-turn-tail-assertions',
          ),
          renderSectionList(
            t('turnTail.notesHeading', { count: notes.length }),
            notes,
            (item, idx) => h('li', { key: `n-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
            'data-mission-turn-tail-notes',
          ),
          hasExtras
            ? h('div', { key: 'extras', style: S.tailSection },
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: { ...S.buttonCompact, alignSelf: 'flex-start' },
                'aria-expanded': showExtra,
                'data-mission-turn-tail-extra-toggle': '',
                onClick: () => setShowExtra(v => !v),
              }, showExtra
                ? t('turnTail.hideExtras')
                : t('turnTail.showExtras', { count: checks.length + knowledge.length })),
              showExtra
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                  renderSectionList(
                    t('turnTail.adversarialHeading', { count: checks.length }),
                    checks,
                    (item, idx) => h('li', { key: `adv-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
                  ),
                  renderSectionList(
                    t('turnTail.knowledgeHeading', { count: knowledge.length }),
                    knowledge,
                    (item, idx) => h('li', { key: `kn-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
                  ))
                : null)
            : null,
        ]
      }

      const renderAdvisorBody = () => {
        const strengths = Array.isArray(data.strengths) ? data.strengths.filter(Boolean) : []
        const criticalFindings = Array.isArray(data.critical_findings) ? data.critical_findings.filter(f => f && typeof f === 'object') : []
        const gaps = Array.isArray(data.gaps_to_add) ? data.gaps_to_add.filter(Boolean) : []
        const risks = Array.isArray(data.risks) ? data.risks.filter(Boolean) : []
        const tradeoffs = Array.isArray(data.adjustments_and_tradeoffs) ? data.adjustments_and_tradeoffs.filter(Boolean) : []
        const recs = Array.isArray(data.recommendations) ? data.recommendations.filter(Boolean) : []
        const resources = Array.isArray(data.recommended_resources) ? data.recommended_resources.filter(Boolean) : []
        const challengeQs = Array.isArray(data.challenge_questions) ? data.challenge_questions.filter(Boolean) : []
        const warnings = Array.isArray(data.warnings) ? data.warnings.filter(Boolean) : []
        const openQs = Array.isArray(data.open_questions) ? data.open_questions.filter(Boolean) : []
        const verifiedPaths = Array.isArray(data.verified_paths) ? data.verified_paths.filter(Boolean) : []

        return [
          data.summary
            ? h('div', { key: 'summary', 'data-mission-turn-tail-summary': '' },
              renderMarkdownBlock({ text: String(data.summary), t }))
            : null,
          renderSectionList(
            t('advisory.strengthsHeading', { count: strengths.length }),
            strengths,
            (item, idx) => h('li', { key: `str-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
          ),
          renderSectionList(
            t('advisory.criticalFindingsHeading', { count: criticalFindings.length }),
            criticalFindings,
            (item, idx) => h('li', { key: `cf-${idx}`, style: S.tailItem },
              h('div', { style: S.row },
                h('span', { style: { ...S.pill, ...S.pillError } }, String(item.area || 'general')),
                item.lens ? h('span', { style: { ...S.pill, ...S.pillActive } }, advisoryLensLabel(item.lens, t)) : null),
              item.message ? h('span', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, String(item.message)) : null,
              item.evidence ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(item.evidence)) : null),
            'data-mission-turn-tail-critical',
          ),
          renderSectionList(
            t('advisory.gapsHeading', { count: gaps.length }),
            gaps,
            (item, idx) => h('li', { key: `gap-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, formatAdvisoryItemText(item, t)),
          ),
          renderSectionList(
            t('advisory.risksHeading', { count: risks.length }),
            risks,
            (item, idx) => h('li', { key: `risk-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, formatAdvisoryItemText(item, t)),
          ),
          renderSectionList(
            t('advisory.tradeoffsHeading', { count: tradeoffs.length }),
            tradeoffs,
            (item, idx) => h('li', { key: `tr-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, formatAdvisoryItemText(item, t)),
          ),
          renderSectionList(
            t('advisory.recommendationsHeading', { count: recs.length }),
            recs,
            (item, idx) => h('li', { key: `rec-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, formatAdvisoryItemText(item, t)),
          ),
          renderSectionList(
            t('advisory.resourcesHeading', { count: resources.length }),
            resources,
            (item, idx) => h('li', { key: `res-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, formatAdvisoryItemText(item, t)),
          ),
          renderSectionList(
            t('advisory.challengeQuestionsHeading', { count: challengeQs.length }),
            challengeQs,
            (item, idx) => h('li', { key: `cq-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
          ),
          renderSectionList(
            t('turnTail.warningsHeading', { count: warnings.length }),
            warnings,
            (item, idx) => h('li', { key: `warn-${idx}`, style: { ...S.note, color: 'var(--dsw-alias-state-warn-label)', overflowWrap: 'anywhere' } }, String(item)),
          ),
          renderSectionList(
            t('advisory.openQuestionsHeading', { count: openQs.length }),
            openQs,
            (item, idx) => h('li', { key: `oq-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
          ),
          verifiedPaths.length > 0
            ? h('div', { key: 'paths', style: S.tailSection },
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: { ...S.buttonCompact, alignSelf: 'flex-start' },
                'aria-expanded': showExtra,
                'data-mission-turn-tail-extra-toggle': '',
                onClick: () => setShowExtra(v => !v),
              }, showExtra
                ? t('turnTail.hideVerifiedPaths')
                : t('turnTail.showVerifiedPaths', { count: verifiedPaths.length })),
              showExtra
                ? h('div', { style: S.row },
                  ...verifiedPaths.map((p, idx) => (typeof openFile === 'function'
                    ? h('button', {
                      key: `vp-${idx}`,
                      type: 'button',
                      className: 'mp-control',
                      style: S.chipBtn,
                      onClick: () => openTailFileTarget(openFile, p),
                    }, String(p))
                    : h('span', { key: `vp-${idx}`, style: S.codeChip }, String(p)))))
                : null)
            : null,
        ]
      }

      const lenses = Array.isArray(data.lenses_applied) ? data.lenses_applied.filter(Boolean) : []
      const confidenceKey = data.confidence ? `advisory.confidence.${String(data.confidence).toLowerCase()}` : null
      const confidenceText = confidenceKey && Object.prototype.hasOwnProperty.call(DICT_EN, confidenceKey)
        ? t(confidenceKey)
        : (data.confidence ? String(data.confidence) : null)

      return h('section', {
        className: 'mp-tail-card',
        style: S.tailCard,
        'data-mission-turn-tail': parsed.kind,
        'data-mission-turn-tail-verdict': String(data.verdict || ''),
      },
        h('div', { style: S.tailHeader },
          h('div', { style: S.row },
            h('span', { style: { ...S.pill, ...S.pillActive } }, roleLabel),
            h('span', {
              style: isValidator ? verdictPillStyle(data.verdict) : advisorVerdictStyle(data.verdict),
            }, String(data.verdict || '')),
            !isValidator && data.stance
              ? h('span', { style: advisoryStanceStyle(String(data.stance).toUpperCase()) },
                t('advisory.stance', { stance: String(data.stance) }))
              : null,
            !isValidator && confidenceText
              ? h('span', { style: S.pill }, t('advisory.confidence', { level: confidenceText }))
              : null,
            ...lenses.map((lens, idx) => h('span', {
              key: `tail-lens-${idx}`,
              style: S.pill,
            }, advisoryLensLabel(lens, t)))),
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-turn-tail-copy': '',
              onClick: handleCopy,
            }, copied ? t('turnTail.copied') : t('turnTail.copy')),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'aria-expanded': showRaw,
              'data-mission-turn-tail-raw-toggle': '',
              onClick: () => setShowRaw(v => !v),
            }, showRaw ? t('turnTail.hideRawJson') : t('turnTail.showRawJson')))),
        ...(isValidator ? renderValidatorBody() : renderAdvisorBody()),
        showRaw
          ? h('pre', {
            role: 'region',
            style: S.tailPre,
            'data-mission-turn-tail-raw': '',
          }, prettyJson)
          : null)
    }

    const COCKPIT_SUBVIEWS = Object.freeze(['overview', 'topology', 'timeline', 'quality', 'kanban'])

    function openMissionCockpit(ctx, viewLabel) {
      const conv = readService(ctx, 'conversation')
      if (typeof conv?.selectView === 'function') {
        try {
          conv.selectView(COCKPIT_VIEW_ID)
          return true
        } catch { /* fall through to tab strip lookup */ }
      }
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        try {
          const candidates = new Set([
            typeof viewLabel === 'string' ? viewLabel.trim().toLowerCase() : '',
            String(DICT_EN['cockpit.viewTab'] || '').trim().toLowerCase(),
            String(DICT_VI['cockpit.viewTab'] || '').trim().toLowerCase(),
            COCKPIT_VIEW_ID.toLowerCase(),
          ].filter(Boolean))
          const tabs = document.querySelectorAll('[data-conversation-tabs] button[role="tab"]')
          for (const btn of tabs) {
            const label = String(btn?.textContent ?? '').trim().toLowerCase()
            const aria = String(btn?.getAttribute?.('aria-label') ?? '').trim().toLowerCase()
            if ((label && candidates.has(label)) || (aria && candidates.has(aria))) {
              btn.click?.()
              return true
            }
          }
        } catch { /* ignore */ }
      }
      return false
    }

    function normalizeCockpitSubview(raw) {
      const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
      return COCKPIT_SUBVIEWS.includes(value) ? value : 'overview'
    }

    function MissionControlView({
      ctx,
      sessionId: propSessionId,
      useProjection,
      missionFace,
      sessions,
      liveActivity: propLiveActivity,
      embeddedInBoard = false,
      openView,
      viewRequest,
      completeViewRequest,
      onRunCommand,
      onOpenArtifact,
      onOpenSubagent,
      onOpenBoard,
      onOpenModels,
      t: propT,
    }) {
      const t = useMissionT(ctx, propT)
      const sessionId = useActiveSessionId(ctx, propSessionId)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      const resolvedSessions = sessions ?? readService(ctx, 'sessions')
      const [activeSubView, setActiveSubView] = React.useState('overview')
      const [selectedTaskId, setSelectedTaskId] = React.useState(null)
      const [hoveredTaskId, setHoveredTaskId] = React.useState(null)
      const [milestoneFilter, setMilestoneFilter] = React.useState('all')
      const [searchQuery, setSearchQuery] = React.useState('')
      const [pending, setPending] = React.useState(false)
      const [actionError, setActionError] = React.useState(null)
      const rescue = useRescueConfirm(mission)
      const missionId = mission?.id ?? null
      const lastResetKeyRef = React.useRef(`${sessionId ?? ''}:${missionId ?? ''}`)

      // Reset transient cockpit selection when switching session or mission.
      React.useEffect(() => {
        const resetKey = `${sessionId ?? ''}:${missionId ?? ''}`
        if (lastResetKeyRef.current === resetKey) return
        lastResetKeyRef.current = resetKey
        setActionError(null)
        setSelectedTaskId(null)
        setHoveredTaskId(null)
        setMilestoneFilter('all')
        setSearchQuery('')
        setActiveSubView('overview')
      }, [missionId, sessionId])

      // Honor one-shot DSH conversation.view focus requests (e.g. subview or task:<id>).
      React.useEffect(() => {
        if (!viewRequest || viewRequest.view !== COCKPIT_VIEW_ID) return
        const focus = typeof viewRequest.focus === 'string' ? viewRequest.focus.trim() : ''
        if (focus.startsWith('task:')) {
          const id = focus.slice(5).trim()
          if (id) setSelectedTaskId(id)
        } else if (COCKPIT_SUBVIEWS.includes(focus)) {
          setActiveSubView(focus)
        }
        if (typeof completeViewRequest === 'function') {
          completeViewRequest()
        }
      }, [viewRequest, completeViewRequest])

      const runningActive = isMissionRunning(mission)
      const polledLiveActivity = useLiveActivity(sessionId, !propLiveActivity && shouldPollLiveActivity(mission))
      const liveActivity = propLiveActivity ?? polledLiveActivity
      const mergedActiveJobs = mergeActiveJobs(mission, liveActivity)
      const tasks = Array.isArray(mission?.tasks) ? mission.tasks : []
      const milestones = Array.isArray(mission?.milestones) ? mission.milestones : []
      const selectedTaskObj = selectedTaskId
        ? tasks.find(item => item?.id === selectedTaskId) ?? null
        : null

      const trackedChildIds = React.useMemo(() => {
        const ids = []
        for (const job of mergedActiveJobs) {
          if (job?.childId) ids.push(job.childId)
        }
        if (selectedTaskObj?.childId) ids.push(selectedTaskObj.childId)
        for (const task of tasks) {
          if (task?.childId && !ids.includes(task.childId)) ids.push(task.childId)
        }
        return ids
      }, [
        mergedActiveJobs.map(j => j?.childId || '').join(','),
        selectedTaskObj?.childId,
        tasks.map(item => item?.childId || '').join(','),
      ])

      const tokenTotalFor = useChildSessionUsage(resolvedSessions, trackedChildIds, liveActivity?.timestamp ?? 0)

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

      const handleRescue = targetId => {
        const id = typeof targetId === 'string' ? targetId.trim() : ''
        if (id) {
          rescue.clear()
          void run(`/mission rescue ${id}`)
          return
        }
        rescue.trigger(() => { void run('/mission rescue') })
      }

      const handleOpenArtifact = (kind, name) => {
        rescue.clear()
        setActionError(null)
        const ok = typeof onOpenArtifact === 'function'
          ? onOpenArtifact(kind, name, null)
          : openMissionArtifact(ctx, sessionId, kind, name, null)
        if (ok === false) {
          setActionError(t('board.artifactOpenFailed'))
        }
        return ok
      }

      const handleOpenSubagent = (childId, mode = 'one-shot') => {
        rescue.clear()
        setActionError(null)
        const ok = typeof onOpenSubagent === 'function'
          ? onOpenSubagent(childId, null, mode)
          : openSubagentChat(ctx, sessionId, childId, null, mode)
        if (ok === false) {
          setActionError(t('board.subagentOpenFailed'))
        }
        return ok
      }

      const handleOpenSidebarBoard = () => {
        rescue.clear()
        setActionError(null)
        if (typeof onOpenBoard === 'function') {
          onOpenBoard()
          return
        }
        requestMissionBoardView(sessionId, 'board')
        if (!openMissionBoard(ctx, sessionId)) {
          const sidebarRight = readService(ctx, 'sidebarRight')
          if (typeof sidebarRight?.openTab === 'function') {
            try { sidebarRight.openTab(BOARD_TAB_KIND) } catch { /* ignore */ }
          }
        }
      }

      const handleOpenSidebarModels = () => {
        rescue.clear()
        setActionError(null)
        if (typeof onOpenModels === 'function') {
          onOpenModels()
          return
        }
        requestMissionBoardView(sessionId, 'models')
        if (!openMissionBoard(ctx, sessionId)) {
          const sidebarRight = readService(ctx, 'sidebarRight')
          if (typeof sidebarRight?.openTab === 'function') {
            try { sidebarRight.openTab(BOARD_TAB_KIND) } catch { /* ignore */ }
          }
        }
      }

      const handleBackToChat = () => {
        rescue.clear()
        if (typeof openView === 'function') {
          openView('chat', '')
        }
      }

      const handleSelectTask = taskId => {
        rescue.clear()
        if (!taskId) {
          setSelectedTaskId(null)
          return
        }
        setSelectedTaskId(cur => (cur === taskId ? null : taskId))
      }

      // Bounded scrollport padding keeps bottom cards clear of DSH's sticky composer card (Rule R8).
      const cockpitScrollStyle = embeddedInBoard
        ? { paddingBottom: '20px' }
        : { paddingBottom: 'calc(var(--dsh-composer-height, 152px) + 28px)' }
      const composerOverlayProp = embeddedInBoard ? {} : { 'data-conversation-composer-overlay': '' }

      if (!mission) {
        return h('div', {
          className: 'mp-cockpit-root',
          ...composerOverlayProp,
          'data-mission-cockpit': 'empty',
          'aria-busy': pending,
        },
          h('div', { className: 'mp-cockpit-header' },
            h('div', { className: 'mp-cockpit-header-top' },
              h('div', { className: 'mp-cockpit-title-block' },
                h('h2', { className: 'mp-cockpit-title' }, t('cockpit.title')),
                h('span', { style: S.pill }, t('cockpit.emptyBadge'))),
              h('div', { className: 'mp-cockpit-actions' },
                !embeddedInBoard && typeof openView === 'function'
                  ? h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    'data-mission-cockpit-back-chat': '',
                    onClick: handleBackToChat,
                  }, t('cockpit.backToChat'))
                  : null,
                h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  'data-mission-cockpit-open-board': '',
                  onClick: handleOpenSidebarBoard,
                }, t('cockpit.openSidebarBoard'))))),
          h('div', { className: 'mp-cockpit-body-row' },
            h('div', {
              className: 'mp-cockpit-scroll',
              style: cockpitScrollStyle,
              'data-mission-cockpit-scroll': '',
            },
              h('div', { className: 'mp-cockpit-empty-card' },
                h('h3', { className: 'mp-cockpit-empty-title' }, t('cockpit.emptyTitle')),
                h('p', { style: S.note }, t('cockpit.emptyDesc')),
                h('p', { style: S.note },
                  t('cockpit.emptyHintPrefix'),
                  ' ',
                  h('code', { style: S.codeChip }, '/mission <objective>'),
                  ' ',
                  t('cockpit.emptyHintOr'),
                  ' ',
                  h('code', { style: S.codeChip }, '/mission --deep <objective>')),
                h('div', { style: { ...S.row, marginTop: '8px', justifyContent: 'center' } },
                  typeof openView === 'function'
                    ? h('button', {
                      type: 'button',
                      className: 'mp-control',
                      style: { ...S.button, ...S.buttonPrimary },
                      'data-mission-cockpit-empty-chat': '',
                      onClick: handleBackToChat,
                    }, t('cockpit.backToChat'))
                    : null,
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.button,
                    'data-mission-cockpit-open-models': '',
                    onClick: handleOpenSidebarModels,
                  }, t('cockpit.openModelsDoctor')),
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.button,
                    'data-mission-cockpit-empty-board': '',
                    onClick: handleOpenSidebarBoard,
                  }, t('cockpit.openSidebarBoard')))))))
      }

      const isCompleted = mission.phase === 'completed'
      const phaseSteps = computeMissionPhaseSteps(mission)
      const taskProgress = computeTaskProgressSegments(tasks)
      const blockedText = blockedReasonText(mission)
      const stalledCount = missionStalledCount(liveActivity)
      const val = validationMeta(mission, t)
      const selectedTaskLiveJob = selectedTaskObj
        ? mergedActiveJobs.find(j => j.taskId === selectedTaskObj.id || (selectedTaskObj.childId && j.childId === selectedTaskObj.childId)) ?? null
        : null

      const filteredKanbanTasks = filterMissionTasks(tasks, 'all', {
        milestoneId: milestoneFilter,
        query: searchQuery,
      })

      const KANBAN_COLS = [
        { key: 'pending', dotColor: 'var(--dsw-alias-label-tertiary)' },
        { key: 'running', dotColor: 'var(--dsw-alias-state-business-primary)' },
        { key: 'problems', dotColor: 'var(--dsw-alias-state-error-primary)' },
        { key: 'done', dotColor: 'var(--dsw-alias-state-success-primary)' },
      ]

      const renderCockpitKanban = () => {
        const cols = partitionKanbanTasks(filteredKanbanTasks)
        return h('section', {
          className: 'mp-cockpit-panel',
          'data-mission-cockpit-kanban': '',
        },
          h('div', { className: 'mp-cockpit-panel-head' },
            h('div', { style: S.row },
              h('h3', { className: 'mp-cockpit-panel-title' }, t('cockpit.subview.kanban')),
              h('span', { style: S.pill }, `${filteredKanbanTasks.length}/${tasks.length}`)),
            h('div', { style: { ...S.row, flex: '0 1 auto' } },
              milestones.length > 1
                ? h('select', {
                  className: 'mp-control',
                  style: { ...S.select, width: 'auto', padding: '3px 8px', fontSize: '11px' },
                  'aria-label': t('board.filterMilestoneAll'),
                  value: milestoneFilter,
                  onChange: event => setMilestoneFilter(event.target.value),
                },
                  h('option', { value: 'all' }, t('board.filterMilestoneAll')),
                  ...milestones.map(ms => h('option', { key: ms.id, value: ms.id }, `${ms.id} — ${ms.title || ''}`)))
                : null,
              h('input', {
                type: 'search',
                className: 'mp-control',
                style: S.searchInput,
                'aria-label': t('board.searchPlaceholder'),
                placeholder: t('board.searchPlaceholder'),
                value: searchQuery,
                onChange: event => setSearchQuery(event.target.value),
              }))),
          filteredKanbanTasks.length === 0
            ? h('p', { style: S.note }, t('board.noFilteredTasks'))
            : h('div', { className: 'mp-kanban-board', 'data-mission-task-kanban': '' },
              ...KANBAN_COLS.map(col => {
                const items = cols[col.key] || []
                return h('div', {
                  key: col.key,
                  className: 'mp-kanban-col',
                  'data-mission-kanban-col': col.key,
                },
                  h('div', { style: S.kanbanColHeader },
                    h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0 } },
                      h('span', { style: { ...S.dot, background: col.dotColor } }),
                      h('span', { style: { fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t(`board.kanbanCol.${col.key}`))),
                    h('span', { style: S.pill }, String(items.length))),
                  items.length === 0
                    ? h('p', { style: S.kanbanEmpty }, t('board.kanbanEmptyCol'))
                    : h('ul', { className: 'mp-kanban-col-list' },
                      ...items.map(task => {
                        const persona = formatPersonaBadge(task)
                        const integration = taskIntegrationBadge(task, t)
                        const isSelected = selectedTaskId === task.id
                        const isHighlighted = hoveredTaskId === task.id
                        return h('li', {
                          key: `ck-kb-${task.id}`,
                          role: 'button',
                          tabIndex: 0,
                          className: 'mp-control mp-interactive-card',
                          'data-mission-kanban-card': task.id,
                          'data-mission-task-card': task.id,
                          'data-selected': isSelected ? 'true' : undefined,
                          'data-highlighted': isHighlighted ? 'true' : undefined,
                          'aria-expanded': isSelected,
                          style: S.kanbanCard,
                          onClick: () => handleSelectTask(task.id),
                          onMouseEnter: () => setHoveredTaskId(task.id),
                          onMouseLeave: () => setHoveredTaskId(cur => (cur === task.id ? null : cur)),
                          onKeyDown: event => {
                            if (event?.key === 'Enter' || event?.key === ' ') {
                              event.preventDefault?.()
                              handleSelectTask(task.id)
                            }
                          },
                        },
                          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '4px', minWidth: 0 } },
                            h('strong', { style: { fontSize: '11px', lineHeight: '15px', overflowWrap: 'anywhere' } }, `${task.id} — ${task.subject || ''}`),
                            col.key === 'problems'
                              ? h('span', { style: { ...taskStatusStyle(task.status), flexShrink: 0 } },
                                task.status === 'blocked' && task.blockInfo?.reasonCode
                                  ? blockReasonLabel(task.blockInfo.reasonCode, t)
                                  : taskStatusLabel(task.status, t))
                              : null),
                          h('div', { style: { ...S.row, gap: '4px' } },
                            task.milestoneId ? h('span', { style: S.pill }, String(task.milestoneId)) : null,
                            h('span', { style: S.pill }, String(task.mode || 'readonly')),
                            persona ? h('span', { style: { ...S.pill, ...S.pillActive }, title: persona.title }, persona.text) : null,
                            integration ? h('span', { style: integration.style, title: integration.title || '' }, integration.label) : null,
                            task.workerName ? h('span', { style: S.pill }, `@${task.workerName}`) : null,
                            h(ElapsedTime, { task, active: runningActive, style: S.pill })),
                          (task.childId || task.reportName)
                            ? h('div', { style: { ...S.row, gap: '4px' } },
                              task.childId
                                ? h('button', {
                                  type: 'button',
                                  className: 'mp-control',
                                  style: S.buttonCompact,
                                  'data-mission-kanban-chat': task.id,
                                  onClick: event => {
                                    event?.stopPropagation?.()
                                    handleOpenSubagent(task.childId, 'one-shot')
                                  },
                                }, t('board.kanbanChat'))
                                : null,
                              task.reportName
                                ? h('button', {
                                  type: 'button',
                                  className: 'mp-control',
                                  style: S.buttonCompact,
                                  disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                                  title: task.reportName,
                                  onClick: event => {
                                    event?.stopPropagation?.()
                                    handleOpenArtifact('report', task.reportName)
                                  },
                                }, t('board.taskReport'))
                                : null)
                            : null)
                      })))
              })))
      }

      const renderTopologySection = () => (typeof MissionTopologyGraph === 'function'
        ? h('div', { className: 'mp-cockpit-section', 'data-mission-cockpit-section': 'topology' },
          h(MissionTopologyGraph, {
            mission,
            liveActivity,
            hoveredTaskId,
            selectedTaskId,
            onSelectTask: handleSelectTask,
            onHoverTask: setHoveredTaskId,
            onOpenSubagent: handleOpenSubagent,
            onRescue: handleRescue,
            pending,
            t,
          }))
        : null)

      const renderHudSection = () => (typeof MissionExecutiveHud === 'function'
        ? h('div', { className: 'mp-cockpit-hud-wrap', 'data-mission-cockpit-section': 'hud' },
          h(MissionExecutiveHud, {
            mission,
            liveActivity,
            tokenTotalFor,
            t,
          }))
        : null)

      const renderQualitySection = () => (typeof MissionQualityPanel === 'function'
        ? h('div', { className: 'mp-cockpit-section', 'data-mission-cockpit-section': 'quality' },
          h(MissionQualityPanel, {
            mission,
            onSelectTask: handleSelectTask,
            t,
          }))
        : null)

      const renderDagSection = () => (typeof MissionDagGraph === 'function'
        ? h('div', { className: 'mp-cockpit-section', 'data-mission-cockpit-section': 'dag' },
          h(MissionDagGraph, {
            tasks,
            milestones,
            selectedTaskId,
            hoveredTaskId,
            onSelectTask: handleSelectTask,
            onHoverTask: setHoveredTaskId,
            t,
          }))
        : null)

      const renderGanttSection = () => (typeof MissionGanttTimeline === 'function'
        ? h('div', { className: 'mp-cockpit-section', 'data-mission-cockpit-section': 'gantt' },
          h(MissionGanttTimeline, {
            mission,
            liveActivity,
            onSelectTask: handleSelectTask,
            onOpenSubagent: handleOpenSubagent,
            t,
          }))
        : null)

      const renderSubViewContent = () => {
        if (activeSubView === 'topology') {
          return h('div', { className: 'mp-cockpit-stack' },
            renderTopologySection(),
            typeof ActiveAgentsStrip === 'function'
              ? h('section', { className: 'mp-cockpit-panel', 'data-mission-cockpit-section': 'active-agents' },
                h('div', { className: 'mp-cockpit-panel-head' },
                  h('h3', { className: 'mp-cockpit-panel-title' }, t('agents.heading', { count: mergedActiveJobs.length }))),
                h(ActiveAgentsStrip, {
                  sessionId,
                  mission,
                  liveActivity,
                  tokenTotalFor,
                  tabInfo: null,
                  open: true,
                  onToggle: () => {},
                  hoveredTaskId,
                  selectedTaskId,
                  onHoverTask: setHoveredTaskId,
                  onSelectTask: handleSelectTask,
                  onFilterMilestone: id => {
                    setMilestoneFilter(id)
                    setActiveSubView('kanban')
                  },
                  onOpenArtifact: handleOpenArtifact,
                  onOpenSubagent: handleOpenSubagent,
                  onRescue: handleRescue,
                  pending,
                  t,
                }))
              : null)
        }
        if (activeSubView === 'timeline') {
          return h('div', { className: 'mp-cockpit-stack' },
            renderDagSection(),
            renderGanttSection())
        }
        if (activeSubView === 'quality') {
          return h('div', { className: 'mp-cockpit-stack' },
            renderQualitySection())
        }
        if (activeSubView === 'kanban') {
          return h('div', { className: 'mp-cockpit-stack' },
            renderCockpitKanban())
        }
        // Default: 'overview'
        return h('div', { className: 'mp-cockpit-stack' },
          renderHudSection(),
          renderTopologySection(),
          renderQualitySection(),
          h('div', { className: 'mp-cockpit-grid' },
            renderDagSection(),
            renderGanttSection()))
      }

      return h('div', {
        className: 'mp-cockpit-root',
        ...composerOverlayProp,
        'data-mission-cockpit': 'active',
        'data-mission-cockpit-subview': activeSubView,
        'aria-busy': pending,
      },
        h('div', { className: 'mp-cockpit-header' },
          h('div', { className: 'mp-cockpit-header-top' },
            h('div', { className: 'mp-cockpit-title-block' },
              h('h2', { className: 'mp-cockpit-title' }, mission.title || t('cockpit.title')),
              h('span', { style: phasePillStyle(mission), role: 'status', 'aria-live': 'polite' }, missionPhaseText(mission, t)),
              stalledCount > 0
                ? h('span', { style: { ...S.pill, ...S.pillError }, 'data-mission-cockpit-stalled': String(stalledCount) },
                  t('dock.stalledCount', { count: stalledCount }))
                : null,
              taskProgress.total > 0
                ? h('span', { style: S.pill }, t('board.progressSummary', { done: taskProgress.done, total: taskProgress.total, pct: taskProgress.pct }))
                : null),
            h('div', { className: 'mp-cockpit-actions' },
              !isCompleted
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  disabled: pending,
                  'data-mission-cockpit-pause-resume': mission.paused ? 'resume' : 'pause',
                  onClick: () => {
                    rescue.clear()
                    void run(mission.paused ? '/mission resume' : '/mission pause')
                  },
                }, mission.paused ? t('dock.resume') : t('dock.pause'))
                : null,
              !isCompleted
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: rescue.armed
                    ? { ...S.buttonCompact, borderColor: 'var(--dsw-alias-state-error-primary)', color: 'var(--dsw-alias-state-error-primary)' }
                    : S.buttonCompact,
                  disabled: pending,
                  'aria-pressed': rescue.armed ? true : undefined,
                  'data-mission-cockpit-rescue': rescue.armed ? 'armed' : 'idle',
                  onClick: () => handleRescue(),
                }, rescue.armed ? t('dock.rescueConfirm') : t('dock.rescue'))
                : null,
              !embeddedInBoard && typeof openView === 'function'
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  'data-mission-cockpit-back-chat': '',
                  onClick: handleBackToChat,
                }, t('cockpit.backToChat'))
                : null,
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                'data-mission-cockpit-open-board': '',
                onClick: handleOpenSidebarBoard,
              }, t('cockpit.openSidebarBoard')))),
          mission.objective
            ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, `${t('board.objective')}: ${mission.objective}`)
            : null,
          h('div', { className: 'mp-cockpit-header-bottom' },
            h('div', {
              className: 'mp-stepper',
              'data-mission-cockpit-stepper': '',
              role: 'list',
              'aria-label': t('board.stepperAria'),
            },
              ...phaseSteps.flatMap((step, idx) => {
                const stepStyle = step.state === 'done'
                  ? { ...S.stepPill, ...S.stepPillDone }
                  : step.state === 'active'
                    ? { ...S.stepPill, ...S.stepPillActive }
                    : step.state === 'paused'
                      ? { ...S.stepPill, ...S.stepPillWarn }
                      : step.state === 'blocked'
                        ? { ...S.stepPill, ...S.stepPillError }
                        : S.stepPill
                const stepLabel = step.state === 'done' ? `✓ ${t(`phase.${step.id}`)}` : t(`phase.${step.id}`)
                const node = h('span', {
                  key: `ck-step-${step.id}`,
                  role: 'listitem',
                  style: stepStyle,
                  'data-mission-phase-step': step.id,
                  'data-mission-phase-state': step.state,
                  'aria-current': (step.state === 'active' || step.state === 'paused' || step.state === 'blocked') ? 'step' : undefined,
                }, stepLabel)
                return idx > 0
                  ? [h('span', { key: `ck-sep-${step.id}`, style: S.stepConnector, 'aria-hidden': 'true' }, '›'), node]
                  : [node]
              })),
            h('div', {
              style: S.segmented,
              role: 'tablist',
              'aria-label': t('cockpit.subviewAria'),
              'data-mission-cockpit-subtabs': '',
            },
              ...COCKPIT_SUBVIEWS.map(subId => h('button', {
                key: subId,
                type: 'button',
                role: 'tab',
                className: 'mp-control',
                'aria-selected': activeSubView === subId,
                'data-mission-cockpit-tab': subId,
                style: activeSubView === subId ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                onClick: () => setActiveSubView(subId),
              }, t(`cockpit.subview.${subId}`))))),
          blockedText
            ? h('p', { style: S.error, role: 'alert' }, t('dock.blocked', { reason: blockedText }))
            : null,
          actionError
            ? h('p', { style: S.error, role: 'alert' }, actionError)
            : null),
        h('div', { className: 'mp-cockpit-body-row' },
          h('div', {
            className: 'mp-cockpit-scroll',
            style: cockpitScrollStyle,
            'data-mission-cockpit-scroll': '',
          }, renderSubViewContent()),
          selectedTaskObj
            ? h(TaskDetailDrawer, {
              sessionId,
              mission,
              task: selectedTaskObj,
              liveJob: selectedTaskLiveJob,
              tokenTotalFor,
              tabInfo: null,
              onClose: () => setSelectedTaskId(null),
              onSelectTask: id => setSelectedTaskId(id),
              onFilterMilestone: id => {
                setMilestoneFilter(id)
                setActiveSubView('kanban')
              },
              onOpenArtifact: handleOpenArtifact,
              onOpenSubagent: handleOpenSubagent,
              onRescue: handleRescue,
              pending,
              t,
            })
            : null))
    }

    function MissionHeaderAction({ ctx, sessionId, useProjection, missionFace, sessions, onOpenBoard, onOpenModels, t: propT }) {
      const t = useMissionT(ctx, propT)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      if (!mission) return null
      const { done, total } = missionTaskStats(mission)
      const phase = missionPhaseText(mission, t)
      const handleClick = () => {
        if (typeof onOpenBoard === 'function') {
          requestMissionBoardView(sessionId, 'board')
          onOpenBoard()
          return
        }
        requestMissionBoardView(sessionId, 'board')
        if (!openMissionBoard(ctx, sessionId)) {
          void executeMissionCommand(ctx, sessionId, '/mission board')
        }
      }
      const handleModelsClick = () => {
        if (typeof onOpenModels === 'function') {
          onOpenModels()
          return
        }
        requestMissionBoardView(sessionId, 'models')
        if (!openMissionBoard(ctx, sessionId)) {
          void executeMissionCommand(ctx, sessionId, '/mission models')
        }
      }
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.headerBtn,
          'data-mission-header-action': '',
          'aria-label': t('board.headerAria', { phase }),
          title: mission.title || mission.objective || phase,
          onClick: handleClick,
        },
          h('span', { style: { ...S.dot, background: statusDotColor(mission) }, 'aria-hidden': true }),
          h('span', null, t('board.headerLabel', { done, total }))),
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.headerBtn,
          'data-mission-header-models': '',
          'aria-label': t('dock.modelsAria'),
          title: t('dock.modelsAria'),
          onClick: handleModelsClick,
        }, '⚙'))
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
        { id: 'doctor', label: t('cmd.doctor.label'), detail: t('cmd.doctor.detail'), group: inspectGroup },
        { id: 'board', label: t('cmd.board.label'), detail: t('cmd.board.detail'), group: inspectGroup },
        { id: 'history', label: t('cmd.history.label'), detail: t('cmd.history.detail'), group: inspectGroup },
        { id: 'worktrees', label: t('cmd.worktrees.label'), detail: t('cmd.worktrees.detail'), group: inspectGroup },
        { id: 'advise', label: t('cmd.advise.label'), detail: t('cmd.advise.detail'), group: inspectGroup },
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
        const resolveSessionIdOf = sessionId => (
          typeof sessionId === 'string' && sessionId.trim()
            ? sessionId.trim()
            : (readCurrentUiSessionId(ctx) || undefined)
        )
        const missionFaceOf = sessionId => {
          const sid = resolveSessionIdOf(sessionId)
          const sessions = sessionsOf()
          if (!sid || typeof sessions?.binding !== 'function') return null
          return sessions.binding(sid)?.session?.projections?.faceOf?.('mission') ?? null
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
              requestMissionBoardView(sessionId, 'board')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
            onOpenPlan: () => {
              requestMissionBoardView(sessionId, 'plan')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
            onOpenModels: () => {
              requestMissionBoardView(sessionId, 'models')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission models')
              }
              return { ok: true }
            },
            onOpenCockpit: () => {
              if (openMissionCockpit(ctx, translateFor(ctx, 'cockpit.viewTab'))) {
                return { ok: true }
              }
              requestMissionBoardView(sessionId, 'cockpit')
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
                const res = await fetchMissionArtifact(parsed, { signal })
                if (!res.ok) {
                  yield { ok: false, error: { message: res.error?.message || '' } }
                  return
                }
                yield { ok: true, value: { ...res.value, address, kind: parsed.kind, sessionId: parsed.sessionId } }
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
          inject: sessionId => {
            const sidOf = () => resolveSessionIdOf(sessionId)
            return {
              missionFace: missionFaceOf(sessionId),
              sessions: sessionsOf(),
              onRunCommand: line => executeMissionCommand(ctx, sidOf(), line),
              onOpenArtifact: (kind, name, tabInfo) => openMissionArtifact(ctx, sidOf(), kind, name, tabInfo),
              onOpenSubagent: (childId, tabInfo, mode) => openSubagentChat(ctx, sidOf(), childId, tabInfo, mode),
            }
          },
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
              requestMissionBoardView(sessionId, 'board')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
            onOpenPlan: () => {
              requestMissionBoardView(sessionId, 'plan')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
            onOpenModels: () => {
              requestMissionBoardView(sessionId, 'models')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission models')
              }
              return { ok: true }
            },
            onOpenCockpit: () => {
              if (openMissionCockpit(ctx, translateFor(ctx, 'cockpit.viewTab'))) {
                return { ok: true }
              }
              requestMissionBoardView(sessionId, 'cockpit')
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

        // 5. Render Plan Advisor / Critic / Validator `structured_output` outside "Completed in" fold.
        addSlot(ctx, disposers, 'conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'mission-structured-output',
          order: 20,
          locale: NS,
          inject: () => ({ sessions: sessionsOf() }),
        }, props => h(MissionStructuredOutputTail, { ...props, ctx })))

        // 6. Full-width Mission Control visual cockpit (`conversation.view`, order: 20).
        addSlot(ctx, disposers, 'conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: COCKPIT_VIEW_ID,
          order: 20,
          locale: NS,
          label: () => translateFor(ctx, 'cockpit.viewTab'),
          inject: sessionId => {
            const sidOf = () => resolveSessionIdOf(sessionId)
            return {
              missionFace: missionFaceOf(sessionId),
              sessions: sessionsOf(),
              onRunCommand: line => executeMissionCommand(ctx, sidOf(), line),
              onOpenArtifact: (kind, name, tabInfo) => openMissionArtifact(ctx, sidOf(), kind, name, tabInfo),
              onOpenSubagent: (childId, tabInfo, mode) => openSubagentChat(ctx, sidOf(), childId, tabInfo, mode),
              onOpenBoard: () => {
                requestMissionBoardView(sidOf(), 'board')
                if (!openMissionBoard(ctx, sidOf())) {
                  return executeMissionCommand(ctx, sidOf(), '/mission board')
                }
                return { ok: true }
              },
              onOpenModels: () => {
                requestMissionBoardView(sidOf(), 'models')
                if (!openMissionBoard(ctx, sidOf())) {
                  return executeMissionCommand(ctx, sidOf(), '/mission models')
                }
                return { ok: true }
              },
            }
          },
        }, props => h(MissionControlView, { ...props, ctx })))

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
        COCKPIT_VIEW_ID,
        COCKPIT_SUBVIEWS,
        ARTIFACT_TAB_ID,
        ARTIFACT_TAB_KIND,
        ARTIFACT_PROTOCOL,
        ARTIFACT_ROUTE,
        LIVE_ACTIVITY_ROUTE,
        WORKSPACE_CONFIG_ROUTE,
        ROUTE_POLICY_ROUTE,
        resolveMissionApiUrl,
        sanitizeWorkspaceId,
        useActiveSessionId,
        useActiveWorkspaceId,
        extractWorkspaceIdFromStores,
        missionArtifactAddress,
        parseMissionArtifactAddress,
        buildArtifactFetchBody,
        extractApiError,
        fetchMissionArtifact,
        openMissionArtifact,
        subagentChatAddress,
        openSubagentChat,
        formatArtifactText,
        formatArtifactTabTitleText,
        MissionArtifactTab,
        MissionArtifactTabTitle,
        FinalizedPlanView,
        buildClientPlanMarkdownFallback,
        ActiveAgentsStrip,
        agentStateStyle,
        agentStateDotColor,
        agentStateText,
        TaskDetailDrawer,
        fetchWorkspaceConfig,
        useWorkspaceConfig,
        EnvironmentAlertBanner,
        EnvironmentDoctorCard,
        MissionModelsPanel,
        useLiveActivity,
        shouldPollLiveActivity,
        useChildSessionUsage,
        mergeActiveJobs,
        ElapsedTime,
        formatCompactTokens,
        sumTokenUsage,
        blockedReasonText,
        formatPersonaBadge,
        formatRepoMirrorDir,
        requestMissionBoardView,
        consumeMissionBoardView,
        isReactComponent,
        taskStatusStyle,
        taskStatusLabel,
        blockReasonLabel,
        stallStateStyle,
        stallStateLabel,
        stallReasonLabel,
        resolveIdleMs,
        formatIdleAge,
        warmRetryBadgeInfo,
        sameModelWarningBadge,
        advisorVerdictStyle,
        criticVerdictStyle,
        advisoryStanceStyle,
        advisoryLensLabel,
        findingSeverityStyle,
        ledgerStatusStyle,
        taskSalvageInfo,
        resolveAdvisoryView,
        missionBlockedTasksCount,
        missionStalledCount,
        isAwaitingClarification,
        isProblemTask,
        filterMissionTasks,
        partitionKanbanTasks,
        computeTaskProgressSegments,
        computeMissionPhaseSteps,
        taskSecondaryText,
        resolveTaskDurationMs,
        validationMeta,
        DEFAULTS,
        MIN_WORKER_SOFT_WRAP_UP_LEAD_MS,
        MAX_WORKER_SOFT_WRAP_UP_LEAD_MS,
        TOOL_ISOLATION_MODES,
        CAPABILITY_CURATOR_MODES,
        REPO_MIRROR_MODES,
        FS_INSPECT_FALLBACK_MODES,
        PLANNING_DEPTH_MODES,
        ADVISOR_MODES,
        PLAN_CRITIC_MODES,
        ADVISOR_LENS_OPTIONS,
        ADVISOR_LENS_ALIASES,
        ADVISORY_OUTPUT_LENS_IDS,
        MAX_GATE_COMMANDS,
        MAX_GATE_COMMAND_CHARS,
        PROJECT_OVERRIDE_KEYS,
        GLOBAL_ADVANCED_INT_FIELDS,
        ROLES,
        MIN_ADVISOR_ROUNDS,
        MAX_ADVISOR_ROUNDS,
        MIN_PLAN_CRITIC_ROUNDS,
        MAX_PLAN_CRITIC_ROUNDS,
        MAX_PLANNING_MCP_GROUPS,
        S,
        FOCUS_CSS,
        DICT_EN,
        DICT_VI,
        toDraft,
        sameDraft,
        effectiveRoute,
        parsePlanningMcpGroupsDraft,
        parseAdvisorLensesDraft,
        parseGateCommandsDraft,
        operations,
        buildWorkspaceOverrides,
        validateDraftEfforts,
        computePoolAllocation,
        poolPreview,
        normalizePoolDraft,
        useCatalog,
        useRoutePolicy,
        PolicyBanner,
        TextareaField,
        RoleSection,
        MissionConfigFields,
        MissionForm,
        AdvisoryBlocksView,
        PlanningDiagnosticsPanel,
        FinalizedPlanView,
        TaskDetailDrawer,
        Summary,
        MissionDock,
        MissionBoardTab,
        MissionBoardTabTitle,
        buildMissionTopologyModel,
        MissionTopologyGraph,
        computeTaskDagLayout,
        MissionDagGraph,
        buildMissionTimelineLanes,
        MissionGanttTimeline,
        buildAssertionMatrixModel,
        buildBlockerConvergenceSeries,
        buildExecutiveKpiModel,
        MissionExecutiveHud,
        MissionQualityPanel,
        MissionControlView,
        openMissionCockpit,
        normalizeCockpitSubview,
        MissionHeaderAction,
        MissionSessionBadge,
        MissionStructuredOutputTail,
        extractStructuredOutputFromToolBlocks,
        extractTurnStructuredOutput,
        classifyMissionStructuredOutput,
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
