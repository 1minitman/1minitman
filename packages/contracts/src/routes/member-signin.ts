import { createRoute, z } from '@hono/zod-openapi';
import {
  CodeSentSchema,
  DeviceStartRequestSchema,
  DeviceVerifyRequestSchema,
  PasswordLoginRequestSchema,
  PasswordLoginResponseSchema,
  ReauthRequestSchema,
  DeviceVerifyResponseSchema,
  SignInAnswerRequestSchema,
} from '../schemas/member-signin';
import { ClientModeHeadersSchema } from '../schemas/member-auth';
import {
  MEMBER_TOKEN_SECURITY,
  NO_AUTH,
  problemResponses,
  RATE_LIMIT_POLICY_EXTENSION,
} from './operation';
import {
  memberGuardProblems,
  REAUTH_MEMBER_STATUSES,
  SIGNED_IN_MEMBER_STATUSES,
} from './member-guard';

// Member sign-in (MOD-03-API-04). L1 is public; L2 and L3 carry the pending sign-in token of L1
// in the body, so they declare no bearer scheme (GAP-MOD03-41). Re-auth and PM6 need the member.

const json = <T extends z.ZodType>(schema: T) => ({
  content: { 'application/json': { schema } },
  required: true,
});

export const passwordLoginRoute = createRoute({
  method: 'post',
  path: '/auth/password/login',
  tags: ['Member auth'],
  summary: 'Sign in with e-mail and password (L1)',
  description:
    'Never says whether the e-mail has an account: an unknown e-mail, a wrong password and a ' +
    'password that must be reset give the same 401 in comparable time (rule 4). Five wrong ' +
    'passwords pause the account for 15 minutes (423, rule 8). On a trusted device the answer ' +
    'is `signed_in`; on an unseen one, `device_confirmation_required` with a pending token for ' +
    '`device/start` and `device/verify` (rule 11). Send `X-Client-Platform`. The web app sends ' +
    '`X-Client-Mode: web` and `X-CSRF: 1`: the refresh token is then set in its cookie and left ' +
    'out of the answer (MOD-03-API-09).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'login.ip',
  request: { headers: ClientModeHeadersSchema, body: json(PasswordLoginRequestSchema) },
  responses: {
    ...problemResponses(
      'validation',
      'csrf_failed',
      'invalid_credentials',
      'locked',
      'integrity_failed',
      'device_unavailable',
      'rate_limited',
      'dependency_unavailable',
    ),
    200: {
      description: 'Signed in, or the device must be confirmed first.',
      content: { 'application/json': { schema: PasswordLoginResponseSchema } },
    },
  },
});

export const deviceStartRoute = createRoute({
  method: 'post',
  path: '/auth/device/start',
  tags: ['Member auth'],
  summary: 'Send the new-device code (L2)',
  description:
    'Sends a code by one of the channels L1 listed. One code per destination a minute and five ' +
    'an hour (rule 6). A pending token that is unknown or expired answers 401: sign in again.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { body: json(DeviceStartRequestSchema) },
  responses: {
    ...problemResponses(
      'validation',
      'unauthenticated',
      'channel_unavailable',
      'cooldown',
      'locked',
      'rate_limited',
      'dependency_unavailable',
    ),
    202: {
      description: 'The code is on its way.',
      content: { 'application/json': { schema: CodeSentSchema } },
    },
  },
});

export const deviceVerifyRoute = createRoute({
  method: 'post',
  path: '/auth/device/verify',
  tags: ['Member auth'],
  summary: 'Confirm the new device with its code (L3)',
  description:
    'The right code trusts the device, opens the session and sends the member the "New sign-in" ' +
    'alert (N18, rule 11). The pending token is then spent. In cookie mode (`X-Client-Mode: ' +
    'web`) the refresh token is set in the web app cookie and left out (MOD-03-API-09).',
  security: NO_AUTH,
  // P-1051 (TRX-827): code checks per caller address, besides the per-destination lock.
  [RATE_LIMIT_POLICY_EXTENSION]: 'otp.verify.ip',
  request: { headers: ClientModeHeadersSchema, body: json(DeviceVerifyRequestSchema) },
  responses: {
    ...problemResponses(
      'validation',
      'csrf_failed',
      'unauthenticated',
      'code_wrong',
      'code_expired',
      'locked',
      'rate_limited',
      'dependency_unavailable',
    ),
    200: {
      description: 'Signed in on the confirmed device.',
      content: { 'application/json': { schema: DeviceVerifyResponseSchema } },
    },
  },
});

export const reauthStartRoute = createRoute({
  method: 'post',
  path: '/auth/reauth/start',
  tags: ['Member auth'],
  summary: 'E-mail a re-authentication code',
  description:
    'For members who re-authenticate with a code instead of a password (GAP-MOD03-44). A ' +
    'suspended or banned member may too, for the data export (GAP-MOD03-113, TRX-005).',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(
      ...memberGuardProblems(REAUTH_MEMBER_STATUSES),
      'cooldown',
      'locked',
      'rate_limited',
      'dependency_unavailable',
    ),
    202: {
      description: 'The code is on its way.',
      content: { 'application/json': { schema: CodeSentSchema } },
    },
  },
});

export const reauthRoute = createRoute({
  method: 'post',
  path: '/auth/reauth',
  tags: ['Member auth'],
  summary: 'Re-authenticate this session',
  description:
    'The password, or the code from `reauth/start`, opens a 5-minute window in which sensitive ' +
    'endpoints accept this session (rule 25). A wrong password counts toward the sign-in pause. ' +
    'A suspended or banned member may re-authenticate, for the data export (GAP-MOD03-113, ' +
    'TRX-005); their other routes still refuse them.',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { body: json(ReauthRequestSchema) },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(REAUTH_MEMBER_STATUSES),
      'invalid_credentials',
      'code_wrong',
      'code_expired',
      'locked',
      'dependency_unavailable',
    ),
    204: { description: 'Re-authenticated for 5 minutes.' },
  },
});

export const signInAnswerRoute = createRoute({
  method: 'post',
  path: '/me/security/sign-ins/{id}/answer',
  tags: ['Member auth'],
  summary: 'Answer "Was this you?" for a new sign-in (PM6)',
  description:
    '`not_me` signs out every session, this one too, and the password stops working until it is ' +
    'reset (rule 12, GAP-MOD03-48). Answered once.',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: z.object({ id: z.uuid() }), body: json(SignInAnswerRequestSchema) },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(SIGNED_IN_MEMBER_STATUSES),
      'not_found',
      'already_answered',
      'dependency_unavailable',
    ),
    204: { description: 'Answered.' },
  },
});
