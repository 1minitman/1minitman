// MOD-10-API-06 (P-0513, TRX-300): the Premium trial. `createTrials(database, settings)` also serves MOD-06's
// B11 as its `TrialEligibilityPort` (plan §4.2 item 6).
export {
  createTrials,
  refusalOf,
  TRIAL_REASONS,
  type MemberTrial,
  type TrialEligibility,
  type TrialEligibilityPort,
  type TrialReason,
  type TrialStarted,
  type Trials,
} from './trials';
export { mountTrialRoutes, type TrialRoutesDeps } from './trial-routes';
