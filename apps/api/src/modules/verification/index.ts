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

// MOD-06-API-05 (P-0415, TRX-224): submit, status and fix (B9, B10); the API side of the Black
// Badge payment (`BadgePayment`, read-only: refunds are the worker's `badge.refund`).
export {
  type BadgePayment,
  type BadgeRefundView,
  type PaidBadgeTransaction,
} from './application/badge-payment';
export {
  badgePaymentFor,
  readerBadgePayment,
  sandboxBadgePayment,
} from './infrastructure/badge-payment';
export {
  postgresSubmissionStore,
  type BadgeStatusView,
  type BadgeSubmitted,
  type SubmissionStore,
} from './infrastructure/submission-store';

// MOD-06-API-08 (P-0417, TRX-229): the pending-action replay after approval. MOD-07 implements
// `PendingActionReplayer`; MOD-06-API-07's decide calls `PendingReplay.replay` after its commit.
export {
  type PendingActionReplayer,
  type PendingActionToReplay,
  type ReplayOn,
  type ReplayOutcome,
} from './application/pending-replay';
export { isClientKind, SERVER_REPLAY_KINDS } from './domain/pending-replay';
export { postgresPendingReplay, type PendingReplay } from './infrastructure/pending-replay';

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

// MOD-06-API-07 (P-0412, TRX-222): the admin review (queue, claim, decide, QA).
export {
  badgeEvents,
  banRequesterFrom,
  createBadgeReviewModule,
  MEMBER_BAN_ACTION,
  registerBadgeQueue,
} from './admin-review-module';
export {
  createBadgeReview,
  type BadgeReview,
  type BadgeReviewDeps,
} from './application/review-service';
export type { BanRequester } from './application/review-ports';
export { planBadgeDecision, NEVER_A_FIX_STEP } from './domain/review-decision';
export {
  mountBadgeAdminRoutes,
  type BadgeRoutesDeps as BadgeAdminRoutesDeps,
} from './http/admin-review-routes';
export {
  BADGE_CASE_KIND,
  BADGE_PERMISSION,
  badgeQueueCounts,
  postgresBadgeReviewStore,
} from './infrastructure/review-store';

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
  LIVENESS_FACE_REF_COLUMN,
  type LivenessStep,
  type LivenessStepDeps,
} from './application/liveness-step';
export type { LivenessStore, LivenessTracking, LivenessVendor } from './application/liveness-ports';
export { placeholderLivenessVendor } from './infrastructure/liveness-vendor';
export {
  awsLivenessVendor,
  LIVENESS_PASS_CONFIDENCE_KEY,
  passConfidenceOf,
} from './infrastructure/aws-liveness-vendor';
export { postgresLivenessStore } from './infrastructure/liveness-store';
export { mountLivenessRoutes, type LivenessRoutesDeps } from './http/liveness-routes';
