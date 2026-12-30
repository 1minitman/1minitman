import { createRoute } from '@hono/zod-openapi';
import {
  AdminSearchQuerySchema,
  AdminSearchRequestSchema,
  AdminSearchResultSchema,
} from '../schemas/admin-search';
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
  summary: 'Global search: grouped results, at most 5 per type (deprecated: use the POST)',
  description:
    'Deprecated by P-1282 (TRX-1056, GAP-MOD05-20): the console searches with ' +
    '`POST /admin/v1/search`, so the term stays out of URLs and logs. A contact-shaped `q` (any ' +
    '`@`, a leading `+`, nine digits in a row, or a full e-mail or E.164 phone; never a member id) ' +
    'is refused with 422 and never echoed. Removed in a later release.',
  deprecated: true,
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

/**
 * P-1282 (TRX-1056, GAP-MOD05-20): the search with its term in the body. A read: no
 * Idempotency-Key. The same session, the same `admin.search` policy, the same answer, never cached.
 */
export const adminSearchPostRoute = createRoute({
  method: 'post',
  path: '/search',
  tags: ['Admin console'],
  summary: 'Global search, the term in the body: grouped results, at most 5 per type',
  description:
    'The term and the types go in the body, so neither travels in a URL or reaches a log. Each ' +
    'type checks its own permission; a type the admin may not read is left out. Answered with ' +
    '`Cache-Control: no-store`.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: 'admin.search',
  request: {
    body: { content: { 'application/json': { schema: AdminSearchRequestSchema } }, required: true },
  },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'validation', 'rate_limited'),
    200: {
      description: 'The groups with results, in registry order.',
      content: { 'application/json': { schema: AdminSearchResultSchema } },
    },
  },
});
