import { createRoute, z } from '@hono/zod-openapi';
import {
  LegalParamsSchema,
  LegalVersionsQuerySchema,
  LegalVersionsSchema,
} from '../schemas/member-setup';
import { PublicSiteConfigSchema } from '../schemas/public-config';
import {
  EmailOneClickBodySchema,
  EmailUnsubscribeRequestSchema,
  EmailUnsubscribeStateSchema,
  EmailUnsubscribeTokenSchema,
} from '../schemas/email-unsubscribe';
import { PublicFormKeySchema, PublicFormTokenSchema } from '../schemas/public-forms';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The public website surface (/public/v1): no credential.

/**
 * The website's config (MOD-02-API-03; TRX-021). Served from the edge for 60 s, so no rate-limit
 * policy applies (plan §4.2).
 */
export const publicConfigRoute = createRoute({
  method: 'get',
  path: '/config',
  tags: ['Website'],
  summary: 'Banner, maintenance state, app availability, languages and contacts for the website',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses('dependency_unavailable'),
    200: {
      description: 'The website config. `Cache-Control: public, max-age=60`.',
      content: { 'application/json': { schema: PublicSiteConfigSchema } },
    },
  },
});

/**
 * W35 "Previous versions" (MOD-16-API-01; GAP-MOD16-03, GAP-MOD16-19): on the public surface as
 * TRX-021 lists it ("legal versions"), which outranks the module plan's `/v1` path. Served for
 * 60 s from the edge, so no rate-limit policy applies, as `/config` and `/i18n`.
 */
export const publicLegalVersionsRoute = createRoute({
  method: 'get',
  path: '/legal/{kind}/versions',
  tags: ['Website'],
  summary: 'List the published versions of a legal document',
  description:
    'Every published version in the locale asked, else in English, newest publication first, ' +
    'including one published but not yet in effect. No drafts. Nothing published in either is ' +
    '404. One version is read with `GET /v1/legal/{kind}?version=`. `Cache-Control: public, ' +
    'max-age=60`.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: LegalParamsSchema, query: LegalVersionsQuerySchema },
  responses: {
    ...problemResponses('validation', 'not_found', 'dependency_unavailable'),
    200: {
      description: 'The versions.',
      content: { 'application/json': { schema: LegalVersionsSchema } },
    },
  },
});

/**
 * A per-form token (MOD-14-API-05, P-0554; TRX-339; GAP-MOD14-27). A website form asks for one when
 * it is shown and sends it back as `form_token`. Stateless and cheap, so no rate-limit policy
 * applies; the form post itself counts under `public.forms`. Paused with its form in maintenance
 * (503 with Retry-After), except an exempt form (the safety report).
 */
export const publicFormTokenRoute = createRoute({
  method: 'get',
  path: '/forms/{form_key}/token',
  tags: ['Website'],
  summary: 'A token to send with a website form',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: z.object({ form_key: PublicFormKeySchema }) },
  responses: {
    ...problemResponses('validation', 'maintenance', 'dependency_unavailable'),
    200: {
      description: 'The token. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: PublicFormTokenSchema } },
    },
  },
});

const EMAIL_UNSUBSCRIBE_STATE = {
  'application/json': { schema: EmailUnsubscribeStateSchema },
} as const;

/**
 * The member e-mail unsubscribe (P-0560; TRX-386; GAP-MOD11-06). The link of a member e-mail names
 * one category; posting its token switches that category's e-mail off and, for marketing, adds the
 * address to the suppression list. Idempotent: posting again answers the same. Only marketing and
 * optional categories: transactional, billing, security and safety mail is never switched off.
 * Two ways in: the website page posts JSON `{ token }`; a mail client's RFC 8058 one-click posts
 * `List-Unsubscribe=One-Click` as a form (multipart or urlencoded) to the link, which carries the
 * token in the query. Any other media type answers 415.
 * An unknown or expired token answers 404 `not_found`, the same for both. Limits (P-0610, TRX-395):
 * `public.unsubscribe.ip` per caller address, then `public.unsubscribe.token` per link, known or
 * not; over either, the generic 429 `rate_limited`. A category whose e-mail
 * became required after the link was sent answers 409 `category_locked` and changes nothing.
 */
export const emailUnsubscribeRoute = createRoute({
  method: 'post',
  path: '/email/unsubscribe',
  tags: ['Website'],
  summary: "Switch off one category's e-mail from the link in a member e-mail",
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.unsubscribe.token',
  request: {
    query: z.object({ token: EmailUnsubscribeTokenSchema.optional() }),
    // Not `required`: each media type is then validated only when it is the one sent (a required
    // body runs every media type's validator). The route refuses any other media type.
    body: {
      required: false,
      content: {
        'application/json': { schema: EmailUnsubscribeRequestSchema },
        'application/x-www-form-urlencoded': { schema: EmailOneClickBodySchema },
        'multipart/form-data': { schema: EmailOneClickBodySchema },
      },
    },
  },
  responses: {
    ...problemResponses(
      'validation',
      'unsupported_media_type',
      'not_found',
      'category_locked',
      'rate_limited',
      'dependency_unavailable',
    ),
    200: {
      description: 'Unsubscribed: the category and its e-mail switch. `Cache-Control: no-store`.',
      content: EMAIL_UNSUBSCRIBE_STATE,
    },
  },
});

/**
 * What a link would switch off, without changing anything: the website page shows it before the
 * member confirms. Same token rules and answers as `POST /email/unsubscribe`.
 */
export const emailUnsubscribeStatusRoute = createRoute({
  method: 'post',
  path: '/email/unsubscribe/status',
  tags: ['Website'],
  summary: 'The category of an unsubscribe link and its e-mail switch, unchanged',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.unsubscribe.token',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: EmailUnsubscribeRequestSchema } },
    },
  },
  responses: {
    ...problemResponses('validation', 'not_found', 'rate_limited', 'dependency_unavailable'),
    200: {
      description: 'The category and its e-mail switch. `Cache-Control: no-store`.',
      content: EMAIL_UNSUBSCRIBE_STATE,
    },
  },
});

/**
 * The link a person opens from a member e-mail's `List-Unsubscribe` header or footer (P-0612;
 * TRX-397; GAP-MOD11-07). RFC 8058 posts the one-click to this same address; a GET changes nothing
 * and sends the person to the website's unsubscribe page (W36), which reads `/status` and posts the
 * choice. Every token, well-formed or not, known or not, gets the same redirect, so the redirect
 * says nothing about the link. `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.
 */
export const emailUnsubscribeLinkRoute = createRoute({
  method: 'get',
  path: '/email/unsubscribe',
  tags: ['Website'],
  summary: "The unsubscribe link of a member e-mail: to the website's unsubscribe page",
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.unsubscribe.ip',
  request: { query: z.object({ token: z.string().max(200).optional() }) },
  responses: {
    ...problemResponses('validation', 'rate_limited', 'dependency_unavailable'),
    303: {
      description:
        'To `{PUBLIC_SITE_URL}/unsubscribe`, with the token when it is well formed. Nothing changes.',
      headers: z.object({
        Location: z.string().meta({ description: "The website's unsubscribe page." }),
      }),
    },
  },
});
