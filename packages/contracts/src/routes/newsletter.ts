import { createRoute } from '@hono/zod-openapi';
import {
  NewsletterConfirmedSchema,
  NewsletterConfirmRequestSchema,
  NewsletterPreferencesRequestSchema,
  NewsletterSignupRequestSchema,
  NewsletterStateSchema,
  NewsletterSubmittedSchema,
  NewsletterUnsubscribeRequestSchema,
} from '../schemas/newsletter';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The website newsletter (MOD-11-API-07, P-0559; TRX-344; [WEB W36]; MOD-11 plan §4.1 lines
// 230-231; GAP-MOD11-06). Every route pauses in website maintenance (503 with Retry-After), needs
// `Idempotency-Key`, the site's `Origin` and JSON, and counts under `public.forms`.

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

export const newsletterSignupRoute = createRoute({
  method: 'post',
  path: '/newsletter',
  tags: ['Website'],
  summary: 'Join the newsletter; a confirmation e-mail follows (double opt-in)',
  description:
    'Runs the public form pipeline (`form_token`, honeypot, minimum time). The answer is the same ' +
    'for every address, subscribed or not (rule 21). 503 in production while the consent text is ' +
    'a placeholder (GAP-MOD11-78).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { body: json(NewsletterSignupRequestSchema) },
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
      content: { 'application/json': { schema: NewsletterSubmittedSchema } },
    },
  },
});

export const newsletterConfirmRoute = createRoute({
  method: 'post',
  path: '/newsletter/confirm',
  tags: ['Website'],
  summary: 'Confirm a newsletter sign-up with the token from the e-mail',
  description:
    'A token used once, or never issued, answers 404; one older than ' +
    '`newsletter.unconfirmed_purge_days` answers 410 (STD-13, [WEB §5.10]).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { body: json(NewsletterConfirmRequestSchema) },
  responses: {
    ...problemResponses(...PIPELINE, 'validation', 'not_found', 'expired'),
    200: {
      description: 'Confirmed. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: NewsletterConfirmedSchema } },
    },
  },
});

export const newsletterPreferencesRoute = createRoute({
  method: 'post',
  path: '/newsletter/preferences',
  tags: ['Website'],
  summary: 'Read or change newsletter topics and language with the manage token',
  description:
    'With no change, answers the state as it stands. Changing topics of an unsubscribed address ' +
    'subscribes it again, with `consent_text_version` (422 without it); in production 503 while ' +
    'the consent text is a placeholder.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { body: json(NewsletterPreferencesRequestSchema) },
  responses: {
    ...problemResponses(...PIPELINE, 'validation', 'not_found'),
    200: {
      description: 'The state. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: NewsletterStateSchema } },
    },
  },
});

export const newsletterUnsubscribeRoute = createRoute({
  method: 'post',
  path: '/newsletter/unsubscribe',
  tags: ['Website'],
  summary: 'Leave the newsletter with the manage token, with no account',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { body: json(NewsletterUnsubscribeRequestSchema) },
  responses: {
    ...problemResponses(...PIPELINE, 'validation', 'not_found'),
    200: {
      description: 'Unsubscribed (again, if it was). `Cache-Control: no-store`.',
      content: { 'application/json': { schema: NewsletterStateSchema } },
    },
  },
});
