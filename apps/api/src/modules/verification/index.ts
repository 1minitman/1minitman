// MOD-06 Black Badge verification. Each task adds its own block of exports.

// MOD-06-API-02 (P-0410, TRX-221): the application lifecycle and the step tracker, for the step
// endpoints of MOD-06-API-03, -04 and -05; B0 and B7.
export {
  capturePendingAction,
  ensureDraft,
  mainPhotoAccepted,
  markStepDone,
  readApplicationView,
  type BadgeApplicationView,
  type BadgeContext,
} from './infrastructure/application-store';
export { derivedSteps, effectiveSteps, RECORDED_STEPS, type BadgeStep } from './domain/steps';
export { suggestVibes } from './domain/vibes';
export {
  postgresBadgeStore,
  type BadgeOverview,
  type BadgeStore,
} from './infrastructure/badge-store';
export { mountBadgeRoutes, type BadgeRoutesDeps } from './http/badge-routes';

// MOD-06-API-06 (P-0416, TRX-225): PM4 and biometric consent withdrawal (rule 21).
export {
  ENTITLEMENTS_CHANGED_EVENT,
  postgresVerificationStore,
  WITHDRAW_REASON,
  WITHDRAW_SCREEN,
  type MyVerification,
  type VerificationStore,
} from './infrastructure/verification-store';
export { mountVerificationRoutes, type VerificationRoutesDeps } from './http/verification-routes';
