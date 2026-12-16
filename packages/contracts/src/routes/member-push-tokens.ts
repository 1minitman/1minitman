import { createRoute } from '@hono/zod-openapi';
import {
  ForgetPushTokenSchema,
  PushTokenSchema,
  RegisterPushTokenSchema,
} from '../schemas/push-tokens';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems, ONBOARDING_MEMBER_STATUSES } from './member-guard';

// A member's push tokens (MOD-11-API-02; NT1, C7; MOD-11 rules 11, 12; TRX-175;
// GAP-MOD11-57 to -61). The device is the session's, never a value of the request. The calls take
// an onboarding member's token too: C7 can ask before sign-up ends.

const pushTokens = {
  tags: ['Member push tokens'],
  security: MEMBER_TOKEN_SECURITY,
  // `push_tokens.user` is not seeded (GAP-MOD11-60, PLACEHOLDER): logged, not enforced.
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const registerPushTokenRoute = createRoute({
  ...pushTokens,
  method: 'post',
  path: '/me/push-tokens',
  summary: "Register this device's push token (C7, NT1)",
  description:
    "Records the token for the signed-in member on the session's device, with the phone's " +
    'notification permission; the app sends it again whenever that permission changes. One ' +
    'call for a new token and for a known one (GAP-MOD11-58): a token another account held ' +
    "moves to this member, an invalidated one is active again, and the member's older tokens " +
    'of the same device are deleted. A `denied` token is kept and never sent to. 422 for a token that is not an ' +
    'Expo push token, or for `web` (no web push).',
  request: {
    body: {
      content: { 'application/json': { schema: RegisterPushTokenSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(ONBOARDING_MEMBER_STATUSES),
      'dependency_unavailable',
    ),
    200: {
      description: 'The token as recorded.',
      content: { 'application/json': { schema: PushTokenSchema } },
    },
  },
});

export const forgetPushTokenRoute = createRoute({
  ...pushTokens,
  method: 'delete',
  path: '/me/push-tokens',
  summary: 'Remove a push token (sign-out, permission withdrawn)',
  description:
    "Deletes the member's own token. 204 also when the member holds no such token: nothing " +
    'tells whether another account holds it.',
  request: {
    body: {
      content: { 'application/json': { schema: ForgetPushTokenSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(ONBOARDING_MEMBER_STATUSES),
      'dependency_unavailable',
    ),
    204: { description: 'Removed, or not held.' },
  },
});
