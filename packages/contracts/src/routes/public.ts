import { createRoute } from '@hono/zod-openapi';
import {
  LegalParamsSchema,
  LegalVersionsQuerySchema,
  LegalVersionsSchema,
} from '../schemas/member-setup';
import { PublicSiteConfigSchema } from '../schemas/public-config';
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
