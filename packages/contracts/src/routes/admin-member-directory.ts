import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  MemberDirectoryPageSchema,
  MemberDirectoryQuerySchema,
  MemberExportRequestSchema,
} from '../schemas/admin-member-directory';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The member directory on `/admin/v1` (MOD-05-API-02, P-0396; MOD-05 plan §3.1 A09, §4.1;
// TRX-026, TRX-211; GAP-MOD05-08).

const TAG = 'Admin members';
const common = {
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'validation',
] as const satisfies readonly ProblemCode[];

const EXPORT_PROBLEMS = [
  ...READ_PROBLEMS,
  'reauth_required',
  'not_found',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];

export const adminMemberDirectoryRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'users.read',
  method: 'get',
  path: '/members',
  summary: 'The member directory',
  description:
    'A09: members newest first (or oldest), 25, 50 or 100 a page, within the admin’s country or city scope (rule 2: rows outside it are never listed). Every filter is "any of". `q` matches a full e-mail or E.164 phone exactly (written to the audit log masked, as `member.search.identifier`, rule 4), else the last 8 characters of a member id, else the start of a nickname. Rows carry no contact details and no birth date (rule 3; TRX-211).',
  request: { query: MemberDirectoryQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'One page of members.',
      content: { 'application/json': { schema: MemberDirectoryPageSchema } },
    },
  },
});

export const adminMemberExportRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'users.export',
  method: 'post',
  path: '/members/exports',
  summary: 'Ask for approval to export selected members',
  description:
    'A09 "export selected": a request for a second admin’s approval (`member.export.request`; the permission’s flags ask for a reason and a step-up). Once approved, an `admin_exports` row (A09, `members`, CSV) is built by `exports.admin.build` with the directory’s columns only, never contact details (GAP-MOD05-08), and appears in the requester’s exports. At most `admin.bulk_action_max` members; a member outside the requester’s scope, unknown or erased is 404 for the whole request.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: {
      content: { 'application/json': { schema: MemberExportRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(...EXPORT_PROBLEMS),
    202: {
      description: 'Sent for approval; nothing is exported yet.',
      content: { 'application/json': { schema: AdminApprovalAcceptedSchema } },
    },
  },
});
