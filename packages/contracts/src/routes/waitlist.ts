import { createRoute } from '@hono/zod-openapi';
import {
  WaitlistConfirmedSchema,
  WaitlistConfirmRequestSchema,
  WaitlistJoinedSchema,
  WaitlistJoinRequestSchema,
} from '../schemas/waitlist';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The website waitlist (MOD-15-API-08, P-0620; TRX-427; MOD-15 plan §4.1 rows `POST
// /public/v1/waitlist` and `/waitlist/confirm`, rule 18; TRX-021). Every route pauses in website
// maintenance, needs `Idempotency-Key`, the site's `Origin` and JSON, and counts under
// `public.forms`, as the newsletter's do.

const PIPELINE = [
  'unsupported_media_type',
  'csrf_failed',
  'rate_limited',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'maintenance',
  'dependency_unavailable',
] as const;
const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });

export const waitlistJoinRoute = createRoute({
  method: 'post',
  path: '/waitlist',
  tags: ['Website'],
  summary:
    'Join the waitlist for a city not yet live; a confirmation e-mail follows (double opt-in)',
  description:
    'Runs the public form pipeline (`form_token`, honeypot, minimum time). Stored pending until the W01 link comes back (rule 18). One entry per address and city; a second join answers the same as the first, and no answer says whether an address is listed or where it stands. A live city answers `city_live` and stores nothing. E-mail only: a phone join is 422 (GAP-MOD15-23). 503 in production while the consent text is a placeholder.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { body: json(WaitlistJoinRequestSchema) },
  responses: {
    ...problemResponses(
      ...PIPELINE,
      'validation',
      'not_found',
      'expired',
      'cooldown',
      'bad_request',
    ),
    202: {
      description: 'Accepted. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: WaitlistJoinedSchema } },
    },
  },
});

export const waitlistConfirmRoute = createRoute({
  method: 'post',
  path: '/waitlist/confirm',
  tags: ['Website'],
  summary: 'Confirm a waitlist entry with the token from the e-mail',
  description:
    'The entry is confirmed once (rule 18). Every token, confirmed now, before or never issued, gets the same answer. A token lives until unconfirmed entries are purged (7 days).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { body: json(WaitlistConfirmRequestSchema) },
  responses: {
    ...problemResponses(...PIPELINE, 'validation'),
    200: {
      description: 'Received. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: WaitlistConfirmedSchema } },
    },
  },
});
