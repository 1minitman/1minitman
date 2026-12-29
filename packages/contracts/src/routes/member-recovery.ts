import { createRoute, z } from '@hono/zod-openapi';
import {
  ClientModeHeadersSchema,
  TokenPairSchema,
  WebAccessTokenSchema,
} from '../schemas/member-auth';
import {
  PasswordResetCompleteSchema,
  PasswordResetStartedSchema,
  PasswordResetStartSchema,
  PasswordResetTokenSchema,
  PasswordResetVerifySchema,
} from '../schemas/member-recovery';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Password reset, R1-R4 (MOD-03-API-05; GAP-MOD03-23, TRX-143). Public routes: sends are counted
// by `otp.send.email` and wrong codes by `otp.verify.email` inside the code service, per address;
// complete is guarded by its single-use token, with no policy (TRX-143 F).

const common = {
  tags: ['Member recovery'],
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const body = <T>(schema: T) => ({
  body: { content: { 'application/json': { schema } }, required: true },
});
const json = <T>(schema: T) => ({ 'application/json': { schema } });

export const passwordResetStartRoute = createRoute({
  ...common,
  method: 'post',
  path: '/auth/password/reset/start',
  // P-1049 (TRX-825): capped per address and in total (reset.start.global too).
  [RATE_LIMIT_POLICY_EXTENSION]: 'reset.start.ip',
  summary: 'Send a reset code',
  description:
    'Emails a 6-digit code when the address has an account that may reset. The answer and its ' +
    'timing are the same for every address (rule 4). 503 while the code email is not set up ' +
    '(GAP-MOD03-24), for every address alike.',
  request: body(PasswordResetStartSchema),
  responses: {
    ...problemResponses(
      'validation',
      'cooldown',
      'rate_limited',
      'locked',
      'dependency_unavailable',
    ),
    202: {
      description: 'A code is on its way if the address has an account.',
      content: json(PasswordResetStartedSchema),
    },
  },
});

export const passwordResetVerifyRoute = createRoute({
  ...common,
  method: 'post',
  path: '/auth/password/reset/verify',
  // P-1051 (TRX-827): code checks per caller address, besides the wrong codes per address.
  [RATE_LIMIT_POLICY_EXTENSION]: 'otp.verify.ip',
  summary: 'Check a reset code',
  description: 'Spends the code and answers a single-use reset token.',
  request: body(PasswordResetVerifySchema),
  responses: {
    ...problemResponses(
      'validation',
      'code_wrong',
      'code_expired',
      'locked',
      'rate_limited',
      'dependency_unavailable',
    ),
    200: { description: 'The reset token.', content: json(PasswordResetTokenSchema) },
  },
});

export const passwordResetCompleteRoute = createRoute({
  ...common,
  method: 'post',
  path: '/auth/password/reset/complete',
  summary: 'Set the new password',
  description:
    'Sets the password, ends every session of the account and signs this device in ' +
    '(`auth_method = reset`). A refused password leaves the token usable. The web app sends ' +
    '`X-Client-Mode: web` and `X-CSRF: 1`: the refresh token is set in the HttpOnly cookie ' +
    'and left out of the answer (TRX-145).',
  request: { headers: ClientModeHeadersSchema, ...body(PasswordResetCompleteSchema) },
  responses: {
    ...problemResponses('validation', 'unauthenticated', 'csrf_failed', 'dependency_unavailable'),
    200: {
      description: 'Signed in: the token pair; in cookie mode, the access token only.',
      content: json(z.union([TokenPairSchema, WebAccessTokenSchema])),
    },
  },
});
