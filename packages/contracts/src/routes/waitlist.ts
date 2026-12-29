import { createRoute, z } from '@hono/zod-openapi';
import { EmailOneClickBodySchema } from '../schemas/email-unsubscribe';
import {
  WaitlistConfirmedSchema,
  WaitlistConfirmRequestSchema,
  WaitlistJoinedSchema,
  WaitlistJoinRequestSchema,
  WaitlistUnsubscribedSchema,
  WaitlistUnsubscribeRequestSchema,
  WaitlistUnsubscribeTokenSchema,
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

/**
 * Leave the waitlist from the link in a waitlist e-mail (P-1178; TRX-952; GAP-MOD15-24; as the
 * member e-mail unsubscribe, P-0560 and P-0612). Not the form pipeline: an RFC 8058 one-click comes
 * from a mail provider, with no `Origin`. Two ways in: the website page posts JSON `{ token }`; a
 * mail client's one-click posts `List-Unsubscribe=One-Click` as a form (multipart or urlencoded)
 * to the link, which carries the token in the query. Any other media type answers 415. Every
 * well-formed token, live, used, expired or never issued, gets the same answer, so it says nothing
 * about the link or the address. Limits as the member link's: `public.unsubscribe.ip` per caller
 * address, then `public.unsubscribe.token` per link, known or not.
 */
export const waitlistUnsubscribeRoute = createRoute({
  method: 'post',
  path: '/waitlist/unsubscribe',
  tags: ['Website'],
  summary: 'Leave the waitlist from the link in a waitlist e-mail',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.unsubscribe.token',
  request: {
    query: z.object({ token: WaitlistUnsubscribeTokenSchema.optional() }),
    // Not `required`: each media type is then validated only when it is the one sent.
    body: {
      required: false,
      content: {
        'application/json': { schema: WaitlistUnsubscribeRequestSchema },
        'application/x-www-form-urlencoded': { schema: EmailOneClickBodySchema },
        'multipart/form-data': { schema: EmailOneClickBodySchema },
      },
    },
  },
  responses: {
    ...problemResponses(
      'validation',
      'unsupported_media_type',
      'rate_limited',
      'dependency_unavailable',
    ),
    200: {
      description: 'Received, the same for every token. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: WaitlistUnsubscribedSchema } },
    },
  },
});

/**
 * The link a person opens from a waitlist e-mail's `List-Unsubscribe` header (P-1178; TRX-952). A
 * GET changes nothing: it sends the person to the website's page (`/waitlist/unsubscribe`, WEB-04),
 * which posts the choice. Every token gets the same redirect; a malformed one is not passed on.
 * `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.
 */
export const waitlistUnsubscribeLinkRoute = createRoute({
  method: 'get',
  path: '/waitlist/unsubscribe',
  tags: ['Website'],
  summary: "The unsubscribe link of a waitlist e-mail: to the website's page",
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.unsubscribe.ip',
  request: { query: z.object({ token: z.string().max(200).optional() }) },
  responses: {
    ...problemResponses('validation', 'rate_limited', 'dependency_unavailable'),
    303: {
      description:
        'To `{PUBLIC_SITE_URL}/waitlist/unsubscribe`, with the token when it is well formed. Nothing changes.',
      headers: z.object({
        Location: z.string().meta({ description: "The website's waitlist unsubscribe page." }),
      }),
    },
  },
});
