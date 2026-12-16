import { createRoute } from '@hono/zod-openapi';
import {
  OnboardingCompleteResponseSchema,
  OnboardingStepRequestSchema,
  OnboardingStepResponseSchema,
} from '../schemas/member-onboarding';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems, ONBOARDING_MEMBER_STATUSES } from './member-guard';

// Onboarding (MOD-03-API-03b; MOD-03 plan §4.1). The member token of the onboarding session
// (GAP-MOD03-49); both calls refuse an account that is not in onboarding.

export const onboardingStepRoute = createRoute({
  method: 'patch',
  path: '/me/onboarding',
  tags: ['Member onboarding'],
  summary: 'Save one onboarding step',
  description:
    'E3, E5, C1–C4. Saves at once and answers the next step. A step already done may be sent ' +
    'again; a later one is 409 `illegal_state`, as is a changed birth date. Steps 5–7 wait in ' +
    'the onboarding draft; C4 creates the profile (TRX-067, TRX-159).',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    body: {
      content: { 'application/json': { schema: OnboardingStepRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(ONBOARDING_MEMBER_STATUSES),
      'validation',
      'age_gate_blocked',
      'illegal_state',
      'dependency_unavailable',
    ),
    200: {
      description: 'Saved.',
      content: { 'application/json': { schema: OnboardingStepResponseSchema } },
    },
  },
});

export const onboardingCompleteRoute = createRoute({
  method: 'post',
  path: '/me/onboarding/complete',
  tags: ['Member onboarding'],
  summary: 'Finish sign-up',
  description:
    'C8. Needs all ten steps: the profile, the four C5 consents and the C6 location. The account ' +
    'becomes active with role BASIC and N11 is queued. Sending it again answers the same.',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(
      ...memberGuardProblems(ONBOARDING_MEMBER_STATUSES),
      'onboarding_incomplete',
      'illegal_state',
      'dependency_unavailable',
    ),
    200: {
      description: 'Sign-up is complete.',
      content: { 'application/json': { schema: OnboardingCompleteResponseSchema } },
    },
  },
});
