import { createRoute, type z } from '@hono/zod-openapi';
import {
  PhoneCodeSentSchema,
  PhoneStartRequestSchema,
  PhoneVerifyRequestSchema,
} from '../schemas/member-phone-signin';
import { ClientModeHeadersSchema } from '../schemas/member-auth';
import { SignedInResponseSchema } from '../schemas/member-signin';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Phone sign-in, P1 (MOD-03-API-07; GAP-MOD03-34 to -40; TRX-163). Public: the code is the
// credential, and it also proves the device (GAP-MOD03-38).

const json = <T extends z.ZodType>(schema: T) => ({
  content: { 'application/json': { schema } },
  required: true,
});

export const phoneStartRoute = createRoute({
  method: 'post',
  path: '/auth/phone/start',
  tags: ['Member auth'],
  summary: 'Send a sign-in code by SMS (P1)',
  description:
    'Answers 202 for every well-formed number, whether or not it signs an account in ' +
    '(GAP-MOD03-37): a code is sent by SMS only to a verified number with phone sign-in on. ' +
    'Keep `challenge_id` for `verify`. One code a minute and five an hour per number (rule 6), ' +
    '20 starts an hour per address. Send `X-Client-Platform`. 503 until SMS codes can be sent; ' +
    '404 `feature_disabled` (never retried) where phone sign-in is off: production until a ' +
    'SIM-swap signal answers (GAP-MOD03-77).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'otp.phone_start.ip',
  request: { body: json(PhoneStartRequestSchema) },
  responses: {
    ...problemResponses(
      'validation',
      'integrity_failed',
      'device_unavailable',
      'cooldown',
      'locked',
      'rate_limited',
      'dependency_unavailable',
      'feature_disabled',
    ),
    202: {
      description: 'A code was sent if the number signs in.',
      content: { 'application/json': { schema: PhoneCodeSentSchema } },
    },
  },
});

export const phoneVerifyRoute = createRoute({
  method: 'post',
  path: '/auth/phone/verify',
  tags: ['Member auth'],
  summary: 'Sign in with the SMS code (P1)',
  description:
    'The right code signs the member in on this device: the code proves it, so no second step ' +
    'follows, and the new-device alert is still sent (GAP-MOD03-38). Three wrong codes lock the ' +
    'number for 30 minutes (rule 7). A number that signs nobody in only ever answers as a wrong ' +
    'or expired code. Send `X-Client-Platform`. 404 `feature_disabled` where phone sign-in is ' +
    'off, as at `start`. The web app sends `X-Client-Mode: web` and `X-CSRF: 1`: the refresh ' +
    'token is set in the HttpOnly cookie and left out (TRX-145).',
  security: NO_AUTH,
  // P-1051 (TRX-827): code checks per caller address, besides the per-number lock.
  [RATE_LIMIT_POLICY_EXTENSION]: 'otp.verify.ip',
  request: { headers: ClientModeHeadersSchema, body: json(PhoneVerifyRequestSchema) },
  responses: {
    ...problemResponses(
      'validation',
      'integrity_failed',
      'device_unavailable',
      'code_wrong',
      'code_expired',
      'locked',
      'rate_limited',
      'csrf_failed',
      'dependency_unavailable',
      'feature_disabled',
    ),
    200: {
      description: 'Signed in.',
      content: { 'application/json': { schema: SignedInResponseSchema } },
    },
  },
});
