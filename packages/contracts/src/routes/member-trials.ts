import { createRoute } from '@hono/zod-openapi';
import { MemberTrialSchema } from '../schemas/member-billing';
import { TrialEligibilitySchema, TrialStartedSchema } from '../schemas/member-trials';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { BILLING_READ_STATUSES, memberGuardProblems } from './member-guard';

// MOD-10-API-06 (P-0513; TRX-300; BL7, B11; rule 12). The trial is once per verified person: the
// identity is the member's face dedupe fingerprint, hashed (never the account). Store trials are
// sold only to members this route says are eligible (GAP-MOD10-07, resolved).

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const member = { tags: ['Member billing'], security: MEMBER_TOKEN_SECURITY };

export const trialEligibilityRoute = createRoute({
  ...member,
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.reads',
  method: 'get',
  path: '/billing/trial',
  summary: 'Whether the member may start the Premium trial (B11, BL7)',
  description:
    'Eligible needs a Black Badge, no live Premium or Gold plan, a verified identity and no trial ' +
    'used by that identity on any account (rule 12); `reason` names the first that fails. The app ' +
    'offers the store trial (Play: the developer-determined offer; App Store: the trial product) ' +
    'only when this says eligible.',
  responses: {
    ...problemResponses(...memberGuardProblems(BILLING_READ_STATUSES), 'dependency_unavailable'),
    200: { description: 'Eligibility and the live trial.', content: json(TrialEligibilitySchema) },
  },
});

export const trialStartRoute = createRoute({
  ...member,
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.trial',
  method: 'post',
  path: '/billing/trial/start',
  summary: 'Start the Premium trial on the web (BL7)',
  description:
    'No card: Premium until `ends_at` (`trial_days` from the Premium price), then the member ' +
    'subscribes to keep it. Answers 202 `starting`: billing.sync grants Premium moments later and ' +
    'the app hears `entitlements.changed` (rule 4). 403 `verification_required` without a Black Badge; 409 ' +
    '`illegal_state` with a live Premium or Gold plan; 409 `trial_already_used` when this person ' +
    'had it (on any account); 503 while the identity or the trial price is not available. ' +
    'Asked again while it runs, it answers the same trial (idempotent).',
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'verification_required',
      'illegal_state',
      'trial_already_used',
      'dependency_unavailable',
    ),
    202: { description: 'The trial, starting or active.', content: json(TrialStartedSchema) },
  },
});

export const trialCancelRoute = createRoute({
  ...member,
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.trial',
  method: 'post',
  path: '/billing/trial/cancel',
  summary: 'Cancel the Premium trial (BL7)',
  description:
    'Premium stays until `ends_at`; cancelling stops the reminder to subscribe. 404 `not_found` ' +
    'without a live trial. Asked again, it answers the same cancelled trial.',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'not_found'),
    200: { description: 'The cancelled trial.', content: json(MemberTrialSchema) },
  },
});

/** Every route of this file. */
export const MEMBER_TRIAL_ROUTES = [
  trialEligibilityRoute,
  trialStartRoute,
  trialCancelRoute,
] as const;
