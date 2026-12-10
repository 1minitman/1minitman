import { createRoute } from '@hono/zod-openapi';
import { AdminSearchQuerySchema, AdminSearchResultSchema } from '../schemas/admin-search';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Admin global search (MOD-00 plan §4.1, stage B; [ADM A04]). Session-only: each result type
// checks its own permission, and a type the admin may not read is left out of the answer.

export const adminSearchRoute = createRoute({
  method: 'get',
  path: '/search',
  tags: ['Admin console'],
  summary: 'Global search: grouped results, at most 5 per type',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  // 60 a minute per admin, seeded by migration 0028 (GAP-MOD00-81).
  [RATE_LIMIT_POLICY_EXTENSION]: 'admin.search',
  request: { query: AdminSearchQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'validation', 'rate_limited'),
    200: {
      description: 'The groups with results, in registry order.',
      content: { 'application/json': { schema: AdminSearchResultSchema } },
    },
  },
});
