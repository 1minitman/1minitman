import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import { AdminPrivacyRequestIdParamsSchema } from '../schemas/privacy-exports';
import {
  AdminPrivacyRequestCompleteSchema,
  AdminPrivacyRequestCreateSchema,
  AdminPrivacyRequestPatchSchema,
  AdminBirthDateRectifySchema,
  AdminPrivacyRequestRejectSchema,
  AdminPrivacyRequestWithdrawSchema,
  AdminPrivacyRequestRevealRequestSchema,
  AdminPrivacyRequestRevealSchema,
  AdminPrivacyRequestSchema,
  AdminPrivacyRequestsQuerySchema,
  AdminPrivacyRequestsSchema,
} from '../schemas/privacy-requests';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// A36 privacy request register (MOD-16-API-05b; MOD-16 plan §4.1, rules 21, 22 and 28–30;
// [ADM A36]; TRX-481; GAP-MOD16-31, -39, -53, -54; coordinator rulings of 20 Dec 2026).
// `privacy.requests` is global only and asks for a fresh step-up. The requester's address is
// always masked (coordinator, 20 Dec 2026).

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const IDEMPOTENCY = [
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];

const admin = {
  tags: ['Admin privacy'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  [ADMIN_PERMISSION_EXTENSION]: 'privacy.requests',
};

const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

const WRITE_PROBLEMS = [...READ_PROBLEMS, ...IDEMPOTENCY] as const;

export const adminPrivacyRequestsRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/privacy/requests',
  summary: 'A36 privacy requests',
  description:
    'The register, newest first, filtered by status, kind, source, member or `overdue` (open or ' +
    'in progress past `due_at`). The requester’s address is always masked (a full address is ' +
    'an audited reveal, GAP-MOD16-55). Not audited.',
  request: { query: AdminPrivacyRequestsQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'One page of requests.', content: json(AdminPrivacyRequestsSchema) },
  },
});

export const adminPrivacyRequestRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/privacy/requests/{id}',
  summary: 'One privacy request',
  description: 'One request, as the register shows it. Not audited.',
  request: { params: AdminPrivacyRequestIdParamsSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found'),
    200: { description: 'The request.', content: json(AdminPrivacyRequestSchema) },
  },
});

export const adminPrivacyRequestCreateRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/requests',
  summary: 'Log a privacy request',
  description:
    'Rule 29: the DPO logs a request received at the privacy mailbox (`email`) or raised by ' +
    'staff (`admin`), naming a member, an address or both. Rule 21: `due_at` is now plus ' +
    '`privacy.sla_days.<kind>`, and the PR-n reference is assigned. 422 when the member does ' +
    'not exist. Audited as `privacy.request.create`.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminPrivacyRequestCreateSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    201: { description: 'Logged.', content: json(AdminPrivacyRequestSchema) },
  },
});

export const adminPrivacyRequestPatchRoute = createRoute({
  ...admin,
  method: 'patch',
  path: '/privacy/requests/{id}',
  summary: 'Work a privacy request',
  description:
    'Moves an open request to `in_progress`, replaces the notes, and records that the ' +
    'requester’s identity is confirmed (rule 22). Recording identity sets ' +
    '`identity_verified_at` once and, in the same transaction, turns the request’s `held` ' +
    'exports into `requested` for `export.build` (GAP-MOD16-39). The admin becomes ' +
    '`handled_by`. `evidence_media_ids` replaces the evidence list (P-0759): each id must be a ' +
    'processed file of this request, listed once (422 `validation`, `not_allowed`), though an id ' +
    'already listed may stay after its file was purged. 409 `illegal_state` on a completed or ' +
    'rejected request. Audited as `privacy.request.update`, with the list’s ids only.',
  request: {
    params: AdminPrivacyRequestIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminPrivacyRequestPatchSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'illegal_state'),
    200: { description: 'Updated.', content: json(AdminPrivacyRequestSchema) },
  },
});

export const adminPrivacyRequestCompleteRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/requests/{id}/complete',
  summary: 'Complete a privacy request',
  description:
    'Rule 21: a note is required. Rule 22: a request not made in the app is refused (409 ' +
    '`illegal_state`) until its identity is recorded. `erase_sensitive` requests are completed ' +
    'by `sensitive.erase` and refused here. For `erase_account` naming a member (rule 30), the ' +
    'member’s deletion is scheduled in the same transaction (source `privacy_request`, 14 days; ' +
    'the account is `deletion_pending`, the profile hidden, sessions ended, N20 queued), unless ' +
    'one is already scheduled, which the request is linked to; legal holds are checked when the ' +
    'deletion runs. Audited as `privacy.request.complete`.',
  request: {
    params: AdminPrivacyRequestIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminPrivacyRequestCompleteSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'illegal_state'),
    200: { description: 'Completed.', content: json(AdminPrivacyRequestSchema) },
  },
});

export const adminPrivacyRequestRejectRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/requests/{id}/reject',
  summary: 'Reject a privacy request',
  description:
    'Rule 21: a reason is required; it is stored as `rejection_reason`. Sending it to the ' +
    'requester has no template yet (GAP-MOD16-53). `erase_sensitive` requests are refused (409). ' +
    'Audited as `privacy.request.reject`.',
  request: {
    params: AdminPrivacyRequestIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminPrivacyRequestRejectSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'illegal_state'),
    200: { description: 'Rejected.', content: json(AdminPrivacyRequestSchema) },
  },
});

export const adminPrivacyRequestWithdrawRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/requests/{id}/withdraw',
  summary: 'Record that the requester withdrew a privacy request',
  description:
    'GAP-MOD16-45 (P-0758, migration 0220): an open or in-progress request becomes `withdrawn`, ' +
    'closed like a completed one, with the requester’s reason added to `notes`. Its exports not ' +
    'yet built (`requested`, `held`) are deleted in the same transaction; one being built refuses ' +
    '(409, try once the build ends). An `erase_sensitive` request opened in the app by a consent ' +
    'withdrawal is refused (409): rule 10 erases those answers, and granting the consent again is ' +
    'the member’s way back. Audited as `privacy.request.withdraw`.',
  request: {
    params: AdminPrivacyRequestIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminPrivacyRequestWithdrawSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'illegal_state'),
    200: { description: 'Withdrawn.', content: json(AdminPrivacyRequestSchema) },
  },
});

export const adminBirthDateRectifyRoute = createRoute({
  ...admin,
  [ADMIN_PERMISSION_EXTENSION]: 'privacy.rectify',
  method: 'post',
  path: '/privacy/requests/{id}/rectify-birth-date',
  summary: 'Ask to rectify a member’s birth date from a privacy request',
  description:
    'MOD-16 rule 28 (P-0757, migration 0221): an approval request (202) under ' +
    '`privacy.rectify` (reason, step-up, a second holder approves; the requester cannot). The ' +
    'request must be of kind `rectify` for the field `birth_date`, open or in progress, name a ' +
    'member, have the requester’s identity recorded when not made in the app (rule 22) and carry ' +
    'evidence (GAP-MOD16-58). Refused with 409 `illegal_state` while a legal hold (live or ' +
    'pending) covers the member or an age check of the member is open, for the same date, or ' +
    'for a date not after 1900 or in the future; 409 `minor_at_sign_up` when the date makes the ' +
    'member under 18 on the day the birth date was locked (use the age check). Checked when ' +
    'asked and again when approved; the approval also completes the request. Both dates are ' +
    'masked in the audit rows. Audited as `privacy.request.birth_date_rectify.request`, then ' +
    '`privacy.request.birth_date_rectify`.',
  request: {
    params: AdminPrivacyRequestIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminBirthDateRectifySchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'illegal_state', 'minor_at_sign_up'),
    202: {
      description: 'Sent for approval.',
      content: json(AdminApprovalAcceptedSchema),
    },
  },
});

export const adminPrivacyRequestRevealRoute = createRoute({
  tags: ['Admin privacy'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  [ADMIN_PERMISSION_EXTENSION]: 'users.pii.read',
  method: 'post',
  path: '/privacy/requests/{id}/reveal',
  summary: "Reveal a privacy request's address",
  description:
    'GAP-MOD16-55 (P-0713), as MOD-05’s reveal: the requester’s address unmasked, to an admin ' +
    'who holds both `users.pii.read` (this route’s guard: a reason and step-up) and ' +
    '`privacy.requests` (403 `permission` otherwise). One `privacy.request.reveal` audit row ' +
    'names the field, never its value. An unknown request writes one ' +
    '`privacy.request.reveal.denied` row instead, in its own transaction, and answers 404. ' +
    '`reveal_until` is now + `admin.pii_reveal_seconds`. Answered with `Cache-Control: ' +
    'no-store`; no `Idempotency-Key`, so a value is never kept for a replay.',
  request: {
    params: AdminPrivacyRequestIdParamsSchema,
    body: { content: json(AdminPrivacyRequestRevealRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found'),
    200: {
      description: 'The address, unmasked.',
      headers: z.object({ 'Cache-Control': z.literal('no-store') }),
      content: json(AdminPrivacyRequestRevealSchema),
    },
  },
});
