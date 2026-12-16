import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  AdminDeletionUserParamsSchema,
  AdminEraseNowSchema,
  AdminPrivacyDeletionsQuerySchema,
  AdminPrivacyDeletionsSchema,
  DeletionRequestSchema,
  DeletionScheduledSchema,
} from '../schemas/privacy-deletions';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Account deletion and Keep, and A36 Deletions with "Erase now" (MOD-16-API-04; MOD-16 plan §4.1,
// rules 13–20 and 30; [ADM A36]; TRX-407; coordinator rulings of 16 Dec 2026). Nothing here
// erases: `erasure.run` does, on the scheduled day (MOD-16-WRK-02).

const json = <T>(schema: T) => ({ 'application/json': { schema } });

/** Refusals of the member guard (GAP-MOD03-62) that the catalogue words today. */
const MEMBER_GUARD = ['unauthenticated', 'session_expired'] as const;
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

export const requestDeletionRoute = createRoute({
  ...member,
  method: 'post',
  path: '/me/deletion',
  summary: 'Delete my account (AS2–AS3)',
  description:
    'Rules 13–16. Needs a re-authentication within the window, by password or e-mail code ' +
    '(403 `reauth_required` otherwise, also for a window opened before the method was recorded), ' +
    'and an `Idempotency-Key`. In one transaction: the deletion is scheduled for the request ' +
    'time + 14 days with the method recorded, the account becomes `deletion_pending`, the ' +
    'profile is hidden, every session is revoked and put on the deny list (if the deny list ' +
    'cannot be written nothing changes: 503), and N20 is queued with the date. ' +
    '`store_cancel_warned` is set when an App Store or Google Play subscription is live. ' +
    'A resend with the same key, also after the account became `deletion_pending`, answers the ' +
    'first result. Active and restricted members only: a scheduled deletion, a suspended or a banned account ' +
    'is 409 `deletion_state`; such members ask through a privacy request instead, which respects ' +
    'legal holds (their erasure right is routed, not denied).',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(DeletionRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...MEMBER_GUARD,
      'reauth_required',
      'deletion_state',
      ...IDEMPOTENCY,
      'dependency_unavailable',
    ),
    201: { description: 'Scheduled.', content: json(DeletionScheduledSchema) },
  },
});

export const cancelDeletionRoute = createRoute({
  ...member,
  method: 'delete',
  path: '/me/deletion',
  summary: 'Keep my account (AS5)',
  description:
    'Rule 17: cancels the scheduled deletion, restores the status the account had before and ' +
    'shows the profile again unless it is hidden for another reason. 409 `deletion_state` when ' +
    'nothing is scheduled, the deletion already ran, or the console scheduled it.',
  responses: {
    ...problemResponses(...MEMBER_GUARD, 'suspended', 'deletion_state', 'dependency_unavailable'),
    204: { description: 'Kept.' },
  },
});

const admin = {
  tags: ['Admin privacy'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminPrivacyDeletionsRoute = createRoute({
  ...admin,
  [ADMIN_PERMISSION_EXTENSION]: 'privacy.requests',
  method: 'get',
  path: '/privacy/deletions',
  summary: 'A36 Deletions',
  description:
    'Deletion rows, newest request first, optionally of one status, each with the member’s ' +
    'legal-hold state (`has_legal_hold`, a pending hold included). The hold’s LH reference is ' +
    'given only to an admin who also holds `privacy.legal_holds`. No note or reason text. ' +
    '`privacy.requests` is global only and asks for a fresh step-up. Not audited.',
  request: { query: AdminPrivacyDeletionsQuerySchema },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'reauth_required',
      'validation',
      'dependency_unavailable',
    ),
    200: { description: 'One page of deletions.', content: json(AdminPrivacyDeletionsSchema) },
  },
});

export const adminEraseNowRoute = createRoute({
  ...admin,
  [ADMIN_PERMISSION_EXTENSION]: 'users.erase',
  method: 'post',
  path: '/privacy/deletions/{user_id}/erase-now',
  summary: 'Ask to erase a member now',
  description:
    'Rule 20. An approval request (202) under `users.erase` (reason, fresh step-up); nothing ' +
    'changes until a second admin approves through `/approvals`, and the requester cannot ' +
    'approve. Refused with 409 `illegal_state` while a legal hold covers the member (live or ' +
    'waiting for approval), checked when asked and again when approved, or when the account is ' +
    'onboarding or already erased. On approval the member’s deletion becomes due at once ' +
    '(`source` `admin_erase`), the account is `deletion_pending` and the profile hidden; ' +
    '`erasure.run` erases it. Audited as `privacy.erase_now.request`, then `privacy.erase_now`.',
  request: {
    params: AdminDeletionUserParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminEraseNowSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'reauth_required',
      'validation',
      ...IDEMPOTENCY,
      'not_found',
      'illegal_state',
      'dependency_unavailable',
    ),
    202: {
      description: 'Sent for approval; nothing changes yet.',
      content: json(AdminApprovalAcceptedSchema),
    },
  },
});
