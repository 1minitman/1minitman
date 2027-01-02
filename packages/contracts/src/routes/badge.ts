import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  BadgeDecisionSchema,
  BadgeOverviewSchema,
  BadgeQaVerdictRecordedSchema,
  BadgeQaVerdictSchema,
  BadgeQueuePageSchema,
  BadgeQueueQuerySchema,
  BadgeReviewSchema,
  BadgeStatusViewSchema,
  BadgeStepResultSchema,
  BadgeSubmittedSchema,
  LivenessResultRequestSchema,
  LivenessResultSchema,
  LivenessSessionRequestSchema,
  LivenessSessionSchema,
  MyVerificationSchema,
  PhoneChallengeSchema,
  PhoneConfirmSchema,
  PhoneStartSchema,
  VibeSuggestionsSchema,
  VibesPutSchema,
  VibesSchema,
} from '../schemas/badge';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems } from './member-guard';

// Black Badge verification (MOD-06-API-01, P-0409; MOD-06 plan §4.1; TRX-220). The member routes
// are registered in the API's OpenAPI document before their handlers exist (`apps/api`
// `surfaces/docs-only.ts`, marked `x-1mm-status: not-built`): they answer 404 until the handler
// task mounts them. The admin routes are registered only by MOD-06-API-07, so the admin document
// never lists an unaudited write.

/** Marks a path in an OpenAPI document whose handler is not built yet (value `not-built`). */
export const BUILD_STATUS_EXTENSION = 'x-1mm-status';

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const member = {
  tags: ['Black Badge'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
export const badgeOverviewRoute = createRoute({
  ...member,
  method: 'get',
  path: '/badge',
  summary: 'The Black Badge application (B0)',
  description:
    'The open application (else the latest), the price and the pending action. Creates no row (TRX-220: the first step call does).',
  responses: {
    ...problemResponses(...memberGuardProblems()),
    200: { description: 'The overview.', content: json(BadgeOverviewSchema) },
  },
});

export const badgePhoneStartRoute = createRoute({
  ...member,
  // P-1049 (TRX-825): capped per member (verify_phone.ip too), and the send per number, per
  // country and in total (otp.send, sms.country, sms.global).
  [RATE_LIMIT_POLICY_EXTENSION]: 'verify_phone.account',
  method: 'post',
  path: '/verification/phone/start',
  summary: 'Send the phone code (B1)',
  description:
    'One account per number, checked at confirm once the code proved the number (P-1049: the ' +
    'start answers the same for a number another account holds). VoIP numbers are refused ' +
    '(`validation`, field code `voip_blocked`), and so are numbers of a country outside ' +
    '`sms.allowed_countries` (`validation`, field code `not_allowed`), before anything is counted.',
  request: { body: { content: json(PhoneStartSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'rate_limited',
      'locked',
      'dependency_unavailable',
    ),
    200: { description: 'The code was sent.', content: json(PhoneChallengeSchema) },
  },
});

export const badgePhoneConfirmRoute = createRoute({
  ...member,
  // Tries counted per code (otp.verify.sms); P-1446 (TRX-1221): capped per member too
  // (verify_phone.confirm.account).
  [RATE_LIMIT_POLICY_EXTENSION]: 'otp.verify.sms',
  method: 'post',
  path: '/verification/phone/confirm',
  summary: 'Confirm the phone code (B2)',
  description: 'The number is verified and the `phone` step is done.',
  request: { body: { content: json(PhoneConfirmSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'code_wrong',
      'code_expired',
      'locked',
      'rate_limited',
      'number_in_use',
      'dependency_unavailable',
    ),
    200: { description: 'The application after the step.', content: json(BadgeStepResultSchema) },
  },
});

export const badgeLivenessSessionRoute = createRoute({
  ...member,
  method: 'post',
  path: '/verification/liveness/session',
  summary: 'Start a face check (B5)',
  description:
    'Needs a current biometric consent, an accepted main photo and a try left (3, then manual review).',
  request: { body: { content: json(LivenessSessionRequestSchema), required: false } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'consent_missing',
      'main_photo_required',
      'locked',
      'provider_error',
    ),
    200: { description: 'The vendor session.', content: json(LivenessSessionSchema) },
  },
});

export const badgeLivenessResultRoute = createRoute({
  ...member,
  method: 'post',
  path: '/verification/liveness/result',
  summary: 'Record a face check result (B5)',
  description:
    'Safe to repeat: keyed on the vendor session. `manual_review: true` sends the check to a person.',
  request: { body: { content: json(LivenessResultRequestSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'not_found',
      'illegal_state',
      'provider_error',
    ),
    200: { description: 'The result and tries left.', content: json(LivenessResultSchema) },
  },
});

export const vibesPutRoute = createRoute({
  ...member,
  method: 'put',
  path: '/me/vibes',
  summary: 'Save vibe tags (B7)',
  description:
    'Replaces the member’s 3–10 vibe tags. With `badge_context` and no open application, also creates the draft (TRX-220); the `vibe` step is done when an application is open.',
  request: { body: { content: json(VibesPutSchema), required: true } },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation'),
    200: { description: 'The saved tags.', content: json(VibesSchema) },
  },
});

export const vibeSuggestionsRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/vibes/suggestions',
  summary: 'Vibe suggestions from the bio (B7)',
  description: 'TRX-070: the bio matched against `vibe_tags.aliases` on the server; no vendor.',
  responses: {
    ...problemResponses(...memberGuardProblems()),
    200: { description: 'Suggested tag ids.', content: json(VibeSuggestionsSchema) },
  },
});

export const badgeSubmitRoute = createRoute({
  ...member,
  method: 'post',
  path: '/badge/submit',
  summary: 'Submit the application (B9)',
  description:
    'Needs a paid Black Badge transaction and every step done. A replay with the same `Idempotency-Key` returns the first answer.',
  request: { headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'payment_required',
      'badge_steps_incomplete',
      'badge_already_submitted',
      'restricted',
      'suspended',
      'idempotency_key_required',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    200: { description: 'Submitted.', content: json(BadgeSubmittedSchema) },
  },
});

export const badgeStatusRoute = createRoute({
  ...member,
  method: 'get',
  path: '/badge/status',
  summary: 'The application status (B10)',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'not_found'),
    200: { description: 'The status.', content: json(BadgeStatusViewSchema) },
  },
});

export const badgeFixRoute = createRoute({
  ...member,
  method: 'post',
  path: '/badge/fix',
  summary: 'Resubmit after a needed fix (B10)',
  description: 'After the one step named by `fix_step` is redone; no new charge.',
  request: { headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'illegal_state',
      'badge_steps_incomplete',
      'idempotency_key_required',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    200: { description: 'Submitted again.', content: json(BadgeSubmittedSchema) },
  },
});

export const myVerificationRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/verification',
  summary: 'My verification (PM4)',
  responses: {
    ...problemResponses(...memberGuardProblems()),
    200: { description: 'The member’s checks.', content: json(MyVerificationSchema) },
  },
});

export const withdrawFaceRoute = createRoute({
  ...member,
  method: 'delete',
  path: '/me/verification/face',
  summary: 'Withdraw biometric consent (PM4)',
  description:
    'Needs a sign-in within the last 5 minutes. Deletes the face template, withdraws the consent and removes the badge. Naturally idempotent.',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'reauth_required', 'illegal_state'),
    204: { description: 'Withdrawn.' },
  },
});

/** The member routes registered docs-only, in the order of plan §4.1. */
export const BADGE_MEMBER_ROUTES = [
  badgeOverviewRoute,
  badgePhoneStartRoute,
  badgePhoneConfirmRoute,
  badgeLivenessSessionRoute,
  badgeLivenessResultRoute,
  vibesPutRoute,
  vibeSuggestionsRoute,
  badgeSubmitRoute,
  badgeStatusRoute,
  badgeFixRoute,
  myVerificationRoute,
  withdrawFaceRoute,
] as const;

// ---- Admin: registered by MOD-06-API-07, not before. ----

const admin = {
  tags: ['Admin badges'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'badges.review',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const ADMIN_READ = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
] as const satisfies readonly ProblemCode[];
const ADMIN_WRITE = [
  ...ADMIN_READ,
  'validation',
  'not_found',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const idParams = z.object({ id: z.uuid() });

export const adminBadgeQueueRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/badges/queue',
  summary: 'The Black Badge review queue (A12)',
  request: { query: BadgeQueueQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_READ, 'validation'),
    200: { description: 'One page.', content: json(BadgeQueuePageSchema) },
  },
});

export const adminBadgeDetailRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/badges/{id}',
  summary: 'A Black Badge application to review (A12; GAP-MOD06-07, TRX-026)',
  request: { params: idParams },
  responses: {
    ...problemResponses(...ADMIN_READ, 'not_found'),
    200: { description: 'The application and its checks.', content: json(BadgeReviewSchema) },
  },
});

export const adminBadgeClaimRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/badges/{id}/claim',
  summary: 'Claim an application',
  request: { params: idParams, headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(...ADMIN_WRITE, 'already_claimed', 'illegal_state'),
    200: { description: 'Claimed.', content: json(BadgeReviewSchema) },
  },
});

/** MOD-06-API-07: [ADM A12] "Claim next", the oldest unclaimed application in the admin's scope. */
export const adminBadgeClaimNextRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/badges/claim-next',
  summary: 'Claim the oldest unclaimed application in scope ("Claim next")',
  description: "Oldest by `sla_due_at`; 404 `not_found` when none waits in the admin's scope.",
  request: { headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(...ADMIN_WRITE),
    200: { description: 'Claimed.', content: json(BadgeReviewSchema) },
  },
});

export const adminBadgeReleaseRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/badges/{id}/release',
  summary: 'Release a claim',
  request: { params: idParams, headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(...ADMIN_WRITE, 'already_claimed', 'illegal_state'),
    200: { description: 'Released.', content: json(BadgeReviewSchema) },
  },
});

export const adminBadgeDecideRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/badges/{id}/decide',
  summary: 'Decide an application',
  request: {
    params: idParams,
    headers: IdempotencyHeadersSchema,
    body: { content: json(BadgeDecisionSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...ADMIN_WRITE,
      'vendor_result_pending',
      'payment_required',
      'already_claimed',
      'illegal_state',
    ),
    200: { description: 'Decided.', content: json(BadgeReviewSchema) },
  },
});

export const adminBadgeQaRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/badges/qa',
  summary: 'Auto-decided applications sampled for QA',
  request: { query: BadgeQueueQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_READ, 'validation'),
    200: { description: 'One page.', content: json(BadgeQueuePageSchema) },
  },
});

export const adminBadgeQaVerdictRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/badges/qa/{case_id}/verdict',
  summary: 'Record a QA verdict (GAP-MOD06-07, TRX-026)',
  request: {
    params: z.object({ case_id: z.uuid() }),
    headers: IdempotencyHeadersSchema,
    body: { content: json(BadgeQaVerdictSchema), required: true },
  },
  responses: {
    ...problemResponses(...ADMIN_WRITE, 'illegal_state'),
    200: { description: 'Recorded.', content: json(BadgeQaVerdictRecordedSchema) },
  },
});

/** The admin routes MOD-06-API-07 registers. */
export const BADGE_ADMIN_ROUTES = [
  adminBadgeQueueRoute,
  adminBadgeDetailRoute,
  adminBadgeClaimRoute,
  adminBadgeClaimNextRoute,
  adminBadgeReleaseRoute,
  adminBadgeDecideRoute,
  adminBadgeQaRoute,
  adminBadgeQaVerdictRoute,
] as const;
