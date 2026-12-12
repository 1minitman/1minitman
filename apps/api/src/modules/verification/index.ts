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

// MOD-06-API-03: the phone step (B1, B2).
export { createPhoneStep, type PhoneStep, type PhoneStepDeps } from './application/phone-step';
export type {
  BadgeCodeSender,
  BadgeTracking,
  NumberTypeLookup,
  PendingPhones,
  PhoneStepStore,
} from './application/phone-step-ports';
export { placeholderNumberLookup } from './infrastructure/number-lookup';
export { redisPendingPhones } from './infrastructure/pending-phones';
export { postgresPhoneStepStore } from './infrastructure/phone-step-store';
export { mountPhoneStepRoutes, type PhoneStepRoutesDeps } from './http/phone-step-routes';

// MOD-06-API-04: the face check (B5).
export {
  createLivenessStep,
  type LivenessStep,
  type LivenessStepDeps,
} from './application/liveness-step';
export type { LivenessStore, LivenessTracking, LivenessVendor } from './application/liveness-ports';
export { placeholderLivenessVendor } from './infrastructure/liveness-vendor';
export { postgresLivenessStore } from './infrastructure/liveness-store';
export { mountLivenessRoutes, type LivenessRoutesDeps } from './http/liveness-routes';
