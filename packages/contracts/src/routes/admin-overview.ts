import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminOverviewQuerySchema, AdminOverviewSchema } from '../schemas/admin-overview';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1/overview` (MOD-18-API-03, P-0970, TRX-745; [ADM A33]; MOD-18 plan §4.1).

export const adminOverviewRoute = createRoute({
  tags: ['Admin analytics'],
  security: ADMIN_SESSION_SECURITY,
  // Any one of the tiles' permissions (`requireAnyAdmin`); `analytics.read` is documented.
  [ADMIN_PERMISSION_EXTENSION]: 'analytics.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'get',
  path: '/overview',
  summary: 'The A33 overview',
  description:
    'The tiles and charts the admin may see, each naming its registered metric (`definition_id`, rule 17); a tile whose permission the admin lacks is absent, never zeroed (rule 13). Growth tiles and the sign-ups chart: `analytics.read`, in the admin’s country scope (by member country; a city, queue or own grant covers no country, so those tiles show "All markets only"). Queue tiles, live, in the scope of their own read permission: verifications (`badges.review`), reports (`reports.read`), moderation SLA (`cases.read`, global only: it is read from `mv_moderation_sla`), safety escalations (`safety.escalations`). Revenue tiles and chart: `analytics.read` held globally, as A23 reads it. Role drift: `roles.read` held globally. Approvals waiting for you: `approvals.decide`. A period tile carries the previous period of the same length (`comparison`; null when it falls outside the view’s 90 days), a series per `interval`, and its view’s last refresh (`as_of`, rule 16). A range longer than 90 days, backwards or not a real date is 422 (rule 15); a country outside the admin’s `analytics.read` scope is 404.',
  request: { query: AdminOverviewQuerySchema },
  responses: {
    ...problemResponses(
      ...([
        ...ADMIN_SESSION_PROBLEMS,
        'permission',
        'reauth_required',
        'validation',
        'not_found',
      ] as const satisfies readonly ProblemCode[]),
    ),
    200: {
      description: 'The overview.',
      content: { 'application/json': { schema: AdminOverviewSchema } },
    },
  },
});
