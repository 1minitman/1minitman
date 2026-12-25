import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  AdminInvestorGrantListSchema,
  AdminInvestorGrantRequestSchema,
  AdminInvestorGrantRevokeSchema,
  AdminInvestorGrantSchema,
  InvestorDocumentDownloadSchema,
  InvestorDocumentOpenRequestSchema,
} from '../schemas/investor-grants';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// MOD-15-API-06 grants (P-0871; TRX-646; MOD-15 rule 17; [WEB §5.5] item 4; GAP-MOD15-07, TR
// `POST /cms/investors/:id/grants`): IR approves, lists and revokes a recipient's access to a
// `gated` investor document; the recipient opens it by the token in W09.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const GRANT = 'investors.grant_access';
const common = {
  tags: ['Admin CMS'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  [ADMIN_PERMISSION_EXTENSION]: GRANT,
};
const WRITE_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'not_found',
  'illegal_state',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

export const adminInvestorGrantCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/investors/{id}/grants',
  summary: 'Give one recipient access to an on-request investor document',
  description:
    'MOD-15 rule 17: only a live, `gated` document with a ready file (409 `illegal_state` otherwise). The recipient gets W09 with a link that opens the file for `investors.grant_link_days` (7); the link is never shown to staff and the address is kept only as its hash. With a reason; audited as `cms.investor_document.grant`. In production refused (503) while W09’s copy is the placeholder (GAP-MOD15-15).',
  request: {
    params: z.object({ id: z.uuid() }),
    headers: IdempotencyHeadersSchema,
    body: json(AdminInvestorGrantRequestSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    201: {
      description: 'The grant.',
      content: { 'application/json': { schema: AdminInvestorGrantSchema } },
    },
  },
});

export const adminInvestorGrantListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/investors/{id}/grants',
  summary: "An investor document's grants",
  description:
    'Newest first: who approved each, until when it opens, how often it was opened, and whether it was revoked. No address (only its hash is kept).',
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'not_found',
      'dependency_unavailable',
    ),
    200: {
      description: 'The grants.',
      content: { 'application/json': { schema: AdminInvestorGrantListSchema } },
    },
  },
});

export const adminInvestorGrantRevokeRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/investors/{id}/grants/{grantId}/revoke',
  summary: 'Revoke a grant',
  description:
    'The link stops opening the file at once (it answers as an expired one). With a reason; audited as `cms.investor_document.grant_revoke`. A grant already revoked is 409 `illegal_state`.',
  request: {
    params: z.object({ id: z.uuid(), grantId: z.uuid() }),
    headers: IdempotencyHeadersSchema,
    body: json(AdminInvestorGrantRevokeSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: {
      description: 'The grant, revoked.',
      content: { 'application/json': { schema: AdminInvestorGrantSchema } },
    },
  },
});

const TOKEN_PIPELINE = [
  'unsupported_media_type',
  'csrf_failed',
  'rate_limited',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'maintenance',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

export const publicInvestorDocumentOpenRoute = createRoute({
  method: 'post',
  path: '/investor-documents/open',
  tags: ['Website'],
  summary: 'Open an investor document with the token from W09',
  description:
    'A short-lived signed download of the document’s file (an attachment). A link may be opened until it expires; each open is counted. A token no grant holds is 404 `not_found` (`token_invalid`); a revoked or expired grant, or a document no longer live and on request, is 410 `expired` (`token_expired`), one answer for all of them.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { body: json(InvestorDocumentOpenRequestSchema) },
  responses: {
    ...problemResponses(...TOKEN_PIPELINE, 'validation', 'not_found', 'expired'),
    200: {
      description: 'The download. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: InvestorDocumentDownloadSchema } },
    },
  },
});
