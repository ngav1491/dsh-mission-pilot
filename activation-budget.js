// Backwards-compatible re-export shim (ADR-0009, v0.6.0 Phase 1).
//
// The Mission-side activation budgeter + centralized zero-steer guard moved
// into `host-adapter.js` (the single owner of every DSH host contract).
// This module is kept ONLY so existing importers
// (`test/phase0-host-safety.test.js`, `dispatch.js`, `controller.js`
// history) keep working unchanged. New code must import from
// `./host-adapter.js` directly.
export {
  ACTIVATION_WAIT_POLL_MS,
  ACTIVATION_WAIT_TIMEOUT_MS,
  DEFAULT_MAX_ACTIVE_CHILDREN,
  HOST_MAX_ACTIVE_SUBAGENTS,
  MAX_MAX_ACTIVE_CHILDREN,
  MIN_MAX_ACTIVE_CHILDREN,
  STOPPING_UNCONFIRMED_BUDGET_MS,
  canSteerChild,
  createActivationBudget,
  isActivationLimitError,
  withActivationBudget,
} from './host-adapter.js'
