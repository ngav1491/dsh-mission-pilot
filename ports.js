// ports.js — narrow per-consumer port key manifests (v0.6.0 Phase 3 ·
// ADR-0011).
//
// Canonical key lists for the consumers whose modules do not export their
// own manifest (curator / plan-critic read a legacy `svc` object; the
// planning-orchestrator and watchdog ports are internal wiring). The
// four main consumers (plan-review, worker-runner, validation, commands)
// export their manifests from their own modules; controller.js
// re-exports/reuses all of them so `test/phase3-decomposition.test.js`
// can assert frozen/narrow contracts in one place.
//
// Every list below is the EXACT union of (a) keys destructured at the
// consumer factory and (b) `svc.<key>` reads in that module — computed
// from the pre-decomposition code, not aspirational. Consumers remain
// backward-compatible with minimal fake ports in unit tests because
// every read is guarded (`svc.x?.()` / `typeof` checks / destructured
// names that may be undefined).
export const CURATOR_PORT_KEYS = Object.freeze([
  'config', 'now', 'rootIsLive', 'cwdOf', 'getPlan', 'safeConfigSnapshot',
  'usable', 'ensureTeamsEnabled', 'requireGuardForReadonly',
  'trackMissionChild', 'untrackMissionChild',
  'registerPendingChildIsolation', 'clearPendingChildIsolation',
  'disposeChildIsolation', 'dispatch', 'planningResearchTimeoutMs',
  'getTrackedChildError', 'transientRetryOptions', 'effectiveConfigFor',
  'isFsInspectActiveFor', 'recordPlanningResearch', 'persist',
  'syncGoalDisarm', 'recordRecentJob', 'enqueueLeadWake', 'artifactsFor',
  'isCurrentPlan', 'ctx',
])

export const CRITIC_PORT_KEYS = Object.freeze([
  'config', 'rootIsLive', 'cwdOf', 'getPlan', 'safeConfigSnapshot',
  'effectiveConfigFor', 'usable', 'ensureTeamsEnabled',
  'requireGuardForReadonly', 'trackMissionChild', 'untrackMissionChild',
  'registerPendingChildIsolation', 'clearPendingChildIsolation',
  'disposeChildIsolation', 'dispatch', 'isFsInspectActiveFor',
  'isGitReadyForAgent', 'artifactsFor', 'getTrackedChildError',
  'planCriticTimeoutMs', 'advisorTimeoutMs', 'transientRetryOptions', 'now',
  'setChildWrapUpNotice', 'ctx',
  // Guarded optional reads in plan-critic.js (fallbacks are production
  // paths; the host never supplies them — declared for manifest honesty).
  'getEffectiveConfig', 'getGitStatus', 'getArtifactsDir',
])

export const ADVISOR_PORT_KEYS = CRITIC_PORT_KEYS

export const SESSION_LIFECYCLE_PORT_KEYS = Object.freeze([
  'disposeChildRuntime',
  'clearChildSettlementState',
  'setChildWrapUpNotice',
  'clearChildWrapUpNotice',
  'settleChildTerminal',
  'recordMissionEvent',
])

export const PLANNING_ORCHESTRATOR_PORT_KEYS = Object.freeze([
  'now', 'ctx', 'getPlan', 'persist', 'isCurrentPlan', 'isMissionLead',
  'findMissionChild', 'findPlanForTrackedChild', 'findAgentForPlan',
  'artifactsFor', 'safeConfigSnapshot', 'cwdOf',
  'resolveRootCwdForSession',
])

export const WATCHDOG_PORT_KEYS = Object.freeze([
  'isClosed', 'now', 'ctx', 'disposeCtrl', 'transientRetryOptions',
  'currentWatchdogCfg', 'resolveStallAutoAbortMs', 'watchdogIntervalMs',
  'safeConfigSnapshot', 'claimTerminalSettlement', 'stopJob', 'finish',
  'enqueueLeadWake', 'recordRecentJob', 'onBudgetExhausted',
  'syncGoalBlock', 'syncTeamTaskOnFinish', 'artifactsFor',
  'syncMissionArtifacts', 'findPlanForTrackedChild',
  'findLiveJobByChildId', 'defaultMaxValidationRounds',
  'globalConfigSnapshot', 'isCurrentPlan',
  'recordMissionEvent', 'getActivationPoolSnapshot',
])
