import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  AdminLegalAcceptanceSchema,
  AdminLegalCreateSchema,
  AdminLegalDiffQuerySchema,
  AdminLegalDiffSchema,
  AdminLegalDocumentSchema,
  AdminLegalIdParamsSchema,
  AdminLegalListQuerySchema,
  AdminLegalNativeReviewSchema,
  AdminLegalPageSchema,
  AdminLegalPatchSchema,
  AdminLegalPublishSchema,
} from '../schemas/legal-admin';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// A30 legal documents (MOD-16-API-01; MOD-16 plan §4.1 admin table, rules 1–9 and 23; [ADM A30];
// TRX-360). Every write takes an `Idempotency-Key` and a reason.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;
const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'validation',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const TAG = 'Admin legal documents';
const common = {
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const manage = { ...common, [ADMIN_PERMISSION_EXTENSION]: 'content.manage' };

export const adminLegalListRoute = createRoute({
  ...manage,
  method: 'get',
  path: '/legal',
  summary: 'Legal document versions',
  description:
    'A30 versions list: every row, newest first, optionally of one kind and one locale. Each row carries its `etag` for `If-Match`.',
  request: { query: AdminLegalListQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of versions.', content: body(AdminLegalPageSchema) },
  },
});

export const adminLegalCreateRoute = createRoute({
  ...manage,
  method: 'post',
  path: '/legal',
  summary: 'Add a draft version',
  description:
    'A new draft row (rule 1: a published text never changes; a change is a new version). The kind, version and locale are unique (409 `duplicate`). Audited as `legal.version.create`.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminLegalCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'duplicate'),
    201: { description: 'The new draft.', content: body(AdminLegalDocumentSchema) },
  },
});

export const adminLegalPatchRoute = createRoute({
  ...manage,
  method: 'patch',
  path: '/legal/{id}',
  summary: 'Edit a draft version',
  description:
    "A draft only: a published row is 409 `already_published`, any other state 409 `illegal_state` (rule 1). `If-Match` is the row's `etag`; a stale one is 412. An edit voids the row's native review (`native_reviewed_by` and `native_reviewed_at` cleared), since the reviewed text changed. An edit after a publish request makes that request refuse approval (409 `approval_target_changed`). Audited as `legal.version.update`.",
  request: {
    params: AdminLegalIdParamsSchema,
    headers: IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape),
    body: json(AdminLegalPatchSchema),
  },
  responses: {
    ...problemResponses(
      ...WRITE_PROBLEMS,
      'precondition_required',
      'precondition_failed',
      'not_found',
      'duplicate',
      'already_published',
      'illegal_state',
    ),
    200: { description: 'The changed draft.', content: body(AdminLegalDocumentSchema) },
  },
});

export const adminLegalDiffRoute = createRoute({
  ...manage,
  method: 'get',
  path: '/legal/{id}/diff',
  summary: 'Compare two versions',
  description:
    "Source diff of the title, short version and body, line by line, with the other changed fields and a text summary. The console renders the Markdown with the clients' rules. `against` must be of the same kind (422).",
  request: { params: AdminLegalIdParamsSchema, query: AdminLegalDiffQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The diff.', content: body(AdminLegalDiffSchema) },
  },
});

export const adminLegalNativeReviewRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'content.review',
  method: 'post',
  path: '/legal/{id}/native-review',
  summary: 'Record the native review of a version',
  description:
    'Rule 6 (MOD-16-API-01b; GAP-MOD16-18): a native speaker under `content.review` records that the pcm or fr text of a draft was reviewed; sets `native_reviewed_by` and `native_reviewed_at`. An `en` row, or a row that is not a draft, is 409 `illegal_state` (a published row 409 `already_published`). Any later edit voids the review. Changes the `etag`, so a publish request filed before it refuses approval. Audited as `legal.version.native_review`.',
  request: {
    params: AdminLegalIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminLegalNativeReviewSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'already_published', 'illegal_state'),
    200: { description: 'The reviewed draft.', content: body(AdminLegalDocumentSchema) },
  },
});

export const adminLegalPublishRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'legal.publish',
  method: 'post',
  path: '/legal/{id}/publish',
  summary: 'Ask to publish a version',
  description:
    "Rules 3–7 and 23. An approval request (202) under `legal.publish`, which needs a fresh step-up; nothing is published until a second admin approves through `/approvals`. The requester cannot approve, nor can the last editor of the text (the database's two-person rule). Checked when asked and again when approved: a draft; `counsel_review_ref` for Terms, Privacy, Guidelines, the biometric notice and offer terms; every locale of the version present, pcm and fr either natively reviewed or marked `fallback_to_en` (such a row is never published itself); a material change re-accepted from at least 14 days after publish; offer terms only while `offers.enabled` is on. Publishing a `cookies` version sets `site_settings.consent.policy_version` in the same transaction. Audited as `legal.publish.request`, then `legal.publish`.",
  request: {
    params: AdminLegalIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminLegalPublishSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'already_published', 'illegal_state'),
    202: {
      description: 'Sent for approval; nothing is published yet.',
      content: body(AdminApprovalAcceptedSchema),
    },
  },
});

export const adminLegalAcceptanceRoute = createRoute({
  ...common,
  [ADMIN_PERMISSION_EXTENSION]: 'privacy.requests',
  method: 'get',
  path: '/legal/{id}/acceptance',
  summary: 'Acceptance of a published version',
  description:
    'A30 Acceptance, under `privacy.requests` or `analytics.read`: counts of active members who must accept, have accepted and have not, by country and by platform (approximate: read from the user agent of the accepting record), and acceptances per UTC day. Never a member row. Terms, Privacy and Guidelines only (the kinds members accept); any other kind or an unpublished version is 409 `illegal_state`.',
  request: { params: AdminLegalIdParamsSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found', 'illegal_state'),
    200: { description: 'The counts.', content: body(AdminLegalAcceptanceSchema) },
  },
});
