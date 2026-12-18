import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  AdminDataExportIdParamsSchema,
  AdminDataExportPageSchema,
  AdminDataExportReasonSchema,
  AdminDataExportSchema,
  AdminDataExportsQuerySchema,
  AdminPrivacyRequestIdParamsSchema,
  MemberDataExportLinkSchema,
  MemberDataExportSchema,
} from '../schemas/privacy-exports';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { LIVE_MEMBER_STATUSES, memberGuardProblems } from './member-guard';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The member data export and A36 Exports (MOD-16-API-03; MOD-16 plan §4.1, rules 11 and 12;
// [ADM A36]; TRX-063; TRX-411; coordinator rulings of 16 Dec 2026, Q1–Q7). The file is built, sent
// by N27 and purged by the worker (MOD-16-WRK-01); no answer here carries its storage key.

const json = <T>(schema: T) => ({ 'application/json': { schema } });

/**
 * Refusals of the member guard: every account state but deleted may export (TRX-005: a suspended
 * or banned member's limited session keeps the data export), so only a missing or ended session is
 * refused, and the guard's 503 when a store cannot answer. The guard's own list (P-0604).
 */
const MEMBER_GUARD = memberGuardProblems(LIVE_MEMBER_STATUSES);
const IDEMPOTENCY = [
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const member = {
  tags: ['Member privacy'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const myExportRequestRoute = createRoute({
  ...member,
  [RATE_LIMIT_POLICY_EXTENSION]: 'export.user',
  method: 'post',
  path: '/me/export',
  summary: 'Request a copy of my data (LG6)',
  description:
    'Rule 11: needs a re-authentication within the last 5 minutes (403 `reauth_required`) and an ' +
    '`Idempotency-Key`. Once a day: a second request the same day (`UNIQUE (user_id, ' +
    'requested_on)`) or past `export.user` is 429 `rate_limited` with `retry_after_seconds` until ' +
    'the next day starts. Answers 202 with the new row (`requested`); `export.build` ' +
    '(MOD-16-WRK-01) builds the file and N27 tells the member. Every account state but deleted ' +
    'may export (TRX-005).',
  request: { headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(
      'validation',
      ...MEMBER_GUARD,
      'reauth_required',
      'rate_limited',
      ...IDEMPOTENCY,
    ),
    202: { description: 'Requested.', content: json(MemberDataExportSchema) },
  },
});

export const myExportRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/export',
  summary: 'My latest data export (LG6)',
  description:
    'The member’s latest export request: its state and dates (requested, building, held, ready ' +
    'until `link_expires_at`, expired, failed). 404 when the member has never asked.',
  responses: {
    ...problemResponses(...MEMBER_GUARD, 'not_found'),
    200: { description: 'The latest request.', content: json(MemberDataExportSchema) },
  },
});

export const myExportDownloadLinkRoute = createRoute({
  ...member,
  method: 'post',
  path: '/me/export/download-link',
  summary: 'A download link for my latest data export (LG6)',
  description:
    'Ruling Q1: needs a re-authentication within the last 5 minutes (403 `reauth_required`). On ' +
    'the latest export, while ready: a signed link that lives at most 5 ' +
    'minutes and never past `link_expires_at`. Not ready yet: 409 `illegal_state`; past its ' +
    'link: 410 `expired`; none: 404; no object storage: 503 `dependency_unavailable`. The first ' +
    'link sets `downloaded_at`; later links are allowed until the link ends. No ' +
    '`Idempotency-Key` (coordinator ruling, 16 Dec 2026): the route mints a short-lived bearer ' +
    'link and changes no state beyond the set-once `downloaded_at`, so each call answers a fresh ' +
    'link and none is kept for replay.',
  responses: {
    ...problemResponses(
      ...MEMBER_GUARD,
      'reauth_required',
      'not_found',
      'illegal_state',
      'expired',
    ),
    200: { description: 'The signed link.', content: json(MemberDataExportLinkSchema) },
  },
});

// ---- A36 Exports (admin) --------------------------------------------------------------------

const READ_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;
const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'validation',
  ...IDEMPOTENCY,
  'not_found',
  'illegal_state',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const admin = {
  tags: ['Admin privacy'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  [ADMIN_PERMISSION_EXTENSION]: 'privacy.requests',
};
const body = <T>(schema: T) => ({ content: json(schema), required: true });

export const adminPrivacyExportsRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/privacy/exports',
  summary: 'A36 Exports',
  description:
    'Every member data export, newest request first, optionally of one `status`: state, size, ' +
    'link expiry, first download, error and the linked privacy request. Never the storage key. ' +
    '`privacy.requests` is global only and asks for a fresh step-up. A read: not audited.',
  request: { query: AdminDataExportsQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'dependency_unavailable'),
    200: { description: 'One page of exports.', content: json(AdminDataExportPageSchema) },
  },
});

export const adminPrivacyRequestExportRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/requests/{id}/export',
  summary: 'Create the export for a privacy request',
  description:
    'Rulings Q2–Q4, TRX-063: for an open or in-progress request of kind `access` or `export` ' +
    'naming a member (no member, another kind, or a `completed` or `rejected` request: 409 ' +
    '`illegal_state`; unknown: 404). No approval. The export is ' +
    '`held` while a request from the web form or e-mail has no `identity_verified_at`, else ' +
    '`requested`. If the member already has an export today, that row is linked to the request ' +
    '(200) instead of a new one (201); one already linked to another request is 409 ' +
    '`illegal_state`. A legal hold never stops an export. Reason and `Idempotency-Key` required; ' +
    'audited as `privacy.export.create`.',
  request: {
    headers: IdempotencyHeadersSchema,
    params: AdminPrivacyRequestIdParamsSchema,
    body: body(AdminDataExportReasonSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: { description: 'Today’s export, linked.', content: json(AdminDataExportSchema) },
    201: { description: 'Created.', content: json(AdminDataExportSchema) },
  },
});

export const adminPrivacyExportRetryRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/exports/{id}/retry',
  summary: 'Retry a failed export build',
  description:
    'Only a `failed` export goes back to `requested`, its error cleared, for `export.build` to ' +
    'take again; any other state is 409 `illegal_state`. Reason and `Idempotency-Key` required; ' +
    'audited as `privacy.export.retry`.',
  request: {
    headers: IdempotencyHeadersSchema,
    params: AdminDataExportIdParamsSchema,
    body: body(AdminDataExportReasonSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: { description: 'Requested again.', content: json(AdminDataExportSchema) },
  },
});
