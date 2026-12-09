import { createRoute } from '@hono/zod-openapi';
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
