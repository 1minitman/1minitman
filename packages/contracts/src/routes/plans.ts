import { createRoute, z } from '@hono/zod-openapi';
import { ETagSchema } from '../schemas/primitives';
import { PlanListSchema, PublicPlanListSchema } from '../schemas/plans';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Plans read (MOD-10-API-01, P-0506; plan §4.1, TRX-297): no sign-in, cacheable. The max-age is
// `plans.cache_max_age_seconds` (remote config); the `ETag` changes whenever the body does.

const PlansHeadersSchema = z.object({ 'if-none-match': z.string().optional() });

const DESCRIPTION =
  'No sign-in. Prices come from `v_public_plan_prices`; a price whose store product is still a ' +
  '`TBD:` placeholder is never shown, so a plan with no chargeable price has `prices: null` ' +
  '(GAP-MOD10-30). No product id or store product id is returned. `Cache-Control: public, ' +
  'max-age=` `plans.cache_max_age_seconds`; send the `ETag` back as `If-None-Match` for a 304.';

export const memberPlansRoute = createRoute({
  method: 'get',
  path: '/plans',
  tags: ['Plans'],
  summary: 'The plans and their prices (D15)',
  description: `${DESCRIPTION} No member-specific field; a member's own billing is GET /v1/me/billing.`,
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: PlansHeadersSchema },
  responses: {
    ...problemResponses('dependency_unavailable'),
    200: {
      description: 'The active plans, by rank.',
      headers: z.object({ ETag: ETagSchema }),
      content: { 'application/json': { schema: PlanListSchema } },
    },
    304: { description: 'Unchanged since the `If-None-Match` version.' },
  },
});

export const publicPlansRoute = createRoute({
  method: 'get',
  path: '/plans',
  tags: ['Plans'],
  summary: 'The plans, their prices and the compare table (W12, W22)',
  description:
    `${DESCRIPTION} Adds the active compare rows; each cell carries the copy key the row holds ` +
    'and the value resolved from the entitlement matrix (Free from role ACTIVE, owner decision ' +
    '14 Dec 2026) or the row’s remote config key.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: PlansHeadersSchema },
  responses: {
    ...problemResponses('dependency_unavailable'),
    200: {
      description: 'The active plans and compare rows.',
      headers: z.object({ ETag: ETagSchema }),
      content: { 'application/json': { schema: PublicPlanListSchema } },
    },
    304: { description: 'Unchanged since the `If-None-Match` version.' },
  },
});
