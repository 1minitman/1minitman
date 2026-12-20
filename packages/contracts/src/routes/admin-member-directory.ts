import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  MemberDirectoryPageSchema,
  MemberDirectoryQuerySchema,
  MemberExportRequestSchema,
  MemberSearchQuerySchema,
  MemberSearchRequestSchema,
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
    'A09: members newest first (or oldest), 25, 50 or 100 a page, within the admin’s country or city scope (rule 2: rows outside it are never listed). Every filter is "any of". `q` matches the last 8 characters of a member id, else the start of a nickname; an e-mail or phone in `q` (anything with an "@" or a leading "+", or nine digits in a row) is refused with 422 and searched with `POST /admin/v1/members/search` instead, so it never sits in a URL (GAP-MOD05-18). Rows carry no contact details and no birth date (rule 3; TRX-211).',
  request: { query: MemberDirectoryQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'One page of members.',
      content: { 'application/json': { schema: MemberDirectoryPageSchema } },
    },
  },
});

export const adminMemberSearchRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'users.read',
  method: 'post',
  path: '/members/search',
  summary: 'Search the member directory by e-mail or phone',
  description:
    'A09\'s identifier search (GAP-MOD05-18): an e-mail or E.164 phone in the body, never in a URL; a full one is matched exactly, part of one matches no member. The answer is the directory\'s, with the same filters, sort and page in the query string and the same scope (rule 2). Each search is written to the audit log masked, as `member.search.identifier` (rule 4). A read: no `Idempotency-Key`; a repeated search is audited again. The answer is `Cache-Control: no-store`. Anything else (no "@", no leading "+", fewer than nine digits) is 422, and no 422 repeats the query.',
  request: {
    query: MemberSearchQuerySchema,
    body: {
      content: { 'application/json': { schema: MemberSearchRequestSchema } },
      required: true,
    },
  },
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
