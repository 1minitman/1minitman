import { createRoute } from '@hono/zod-openapi';
import { AdminMeSchema } from '../schemas/admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Admin surface operations (MOD-01). Every operation needs the admin session cookie
// (`ADMIN_SESSION_SECURITY`); routes that act on data also name a permission.

/**
 * OpenAPI extension on every admin operation: the `admin_permissions.key` it requires, or `null`
 * for a session-only route. The enumeration test calls each one without it (MOD-01-API-03).
 */
export const ADMIN_PERMISSION_EXTENSION = 'x-admin-permission';

/**
 * Admin operations that run before a session exists (`METHOD /admin/v1/path`): sign-in steps and
 * invite acceptance. Every other admin operation declares the session and refuses without it.
 */
export const ADMIN_PRE_SIGN_IN_OPERATIONS: readonly string[] = [];

/** The admin session cookie (`__Host-mm_admin`), declared as `adminSession` in the document. */
export const ADMIN_SESSION_SCHEME = 'adminSession';
export const ADMIN_SESSION_SECURITY: Record<string, string[]>[] = [{ [ADMIN_SESSION_SCHEME]: [] }];

/** The refusals of the session part of the pipeline (rule 1, steps 1, 2 and 5). */
export const ADMIN_SESSION_PROBLEMS = [
  'unauthenticated',
  'session_expired',
  'suspended',
  'locked',
  'password_change_required',
  'ip_not_allowed',
] as const;

export const adminMeRoute = createRoute({
  method: 'get',
  path: '/me',
  tags: ['Admin access'],
  summary: 'The signed-in admin, roles, effective permissions and environment',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  // No seeded policy names the session read; it is behind the session and the edge.
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS),
    200: {
      description: 'The signed-in admin.',
      content: { 'application/json': { schema: AdminMeSchema } },
    },
  },
});
