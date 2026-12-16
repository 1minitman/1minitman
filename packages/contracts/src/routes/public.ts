import { createRoute, z } from '@hono/zod-openapi';
import { PublicSiteConfigSchema } from '../schemas/public-config';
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
