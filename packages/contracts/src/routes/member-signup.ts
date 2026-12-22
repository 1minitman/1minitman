import { createRoute } from '@hono/zod-openapi';
import {
  EmailStartRequestSchema,
  EmailStartResponseSchema,
  EmailVerifyRequestSchema,
  EmailVerifyResponseSchema,
  SignupHeadersSchema,
} from '../schemas/member-signup';
import { ClientModeHeadersSchema } from '../schemas/member-auth';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Email sign-up, first part (MOD-03-API-03a; MOD-03 plan §4.1). Both calls are open: the person
// has no account yet.

export const emailStartRoute = createRoute({
  method: 'post',
  path: '/auth/email/start',
  tags: ['Member auth'],
  summary: 'Send a sign-up code to an e-mail address',
  description:
    'E1, and Resend on E2. Sends a six-digit code and answers the same whether or not the address ' +
    'has an account (GAP-MOD03-47); `email/verify` tells the two apart. Every call counts ' +
    '`signup.ip`; the handler also counts `signup.device` (the device id) and `otp.send.email` ' +
    '(the address). Refused while the flag `registration.open` is off, for a device under the ' +
    'age-gate block, for a failed integrity verdict, and for a disposable address.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'signup.ip',
  request: {
    headers: SignupHeadersSchema,
    body: {
      content: { 'application/json': { schema: EmailStartRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(
      'validation',
      'registration_closed',
      'age_gate_blocked',
      'integrity_failed',
      'device_unavailable',
      'cooldown',
      'locked',
      'rate_limited',
      'dependency_unavailable',
    ),
    202: {
      description: 'The code was sent.',
      content: { 'application/json': { schema: EmailStartResponseSchema } },
    },
  },
});

export const emailVerifyRoute = createRoute({
  method: 'post',
  path: '/auth/email/verify',
  tags: ['Member auth'],
  summary: 'Check a sign-up code',
  description:
    'E2. A right code is used once. For a new address it creates the account in onboarding and ' +
    'opens an onboarding session (GAP-MOD03-01); for an account whose set-up is unfinished it ' +
    'opens a session at the saved step (rule 18); for an account past onboarding it answers ' +
    '`account_exists` and creates nothing. Wrong codes count `otp.verify.email` (5 tries, then a ' +
    '15-minute wait). A device under the age-gate block is refused before the code is used. ' +
    'The web app sends `X-Client-Mode: web` and `X-CSRF: 1`: the refresh token is set in the ' +
    'HttpOnly cookie and left out of `tokens` (TRX-145).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'otp.verify.email',
  request: {
    headers: SignupHeadersSchema.extend(ClientModeHeadersSchema.shape),
    body: {
      content: { 'application/json': { schema: EmailVerifyRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(
      'validation',
      'age_gate_blocked',
      'integrity_failed',
      'device_unavailable',
      'code_wrong',
      'code_expired',
      'locked',
      'csrf_failed',
      'dependency_unavailable',
    ),
    200: {
      description: 'The code was right; see `outcome`.',
      content: { 'application/json': { schema: EmailVerifyResponseSchema } },
    },
  },
});
