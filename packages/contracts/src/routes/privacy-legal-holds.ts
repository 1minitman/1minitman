import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  AdminLegalHoldParamsSchema,
  AdminLegalHoldPatchSchema,
  AdminLegalHoldPlaceSchema,
  AdminLegalHoldReviewDateSchema,
  AdminLegalHoldSchema,
  AdminLegalHoldsQuerySchema,
  AdminLegalHoldsSchema,
} from '../schemas/privacy-legal-holds';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// A36 legal holds (MOD-16-API-05a; MOD-16 plan §4.1, rules 19, 20 and 27; [ADM A36]; 1MM-DB-06 §7;
// TRX-480; coordinator rulings of 20 Dec 2026). `privacy.legal_holds` is seeded sensitive, with a
// reason and approval, and no step-up.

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
  [ADMIN_PERMISSION_EXTENSION]: 'privacy.legal_holds',
};

export const adminLegalHoldsRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/privacy/legal-holds',
  summary: 'A36 legal holds',
  description:
    'Holds, newest first, filtered by status, subject kind, subject id, or `review_due` (still ' +
    'protecting and past `review_at`). A hold whose placement request expired undecided is ' +
    '`pending_approval` with `approval_expired`: it still protects. The subject’s own data is ' +
    'never returned. Not audited.',
  request: { query: AdminLegalHoldsQuerySchema },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'validation',
      'dependency_unavailable',
    ),
    200: { description: 'One page of holds.', content: json(AdminLegalHoldsSchema) },
  },
});

export const adminLegalHoldRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/privacy/legal-holds/{id}',
  summary: 'One legal hold',
  description: 'One hold, as the list shows it. Not audited.',
  request: { params: AdminLegalHoldParamsSchema },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'validation',
      'not_found',
      'dependency_unavailable',
    ),
    200: { description: 'The hold.', content: json(AdminLegalHoldSchema) },
  },
});

export const adminLegalHoldPlaceRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/legal-holds',
  summary: 'Place a legal hold',
  description:
    'Rule 27. An approval request (202) under `privacy.legal_holds` with a reason and an ' +
    '`Idempotency-Key`. The hold is written at once as `pending_approval`, and protects its ' +
    'subject from then on: `has_legal_hold()` counts it, so erasure, purges and "Erase now" keep ' +
    'the data (rules 19, 20). A second admin’s approval makes it `live`; a rejection or a ' +
    'cancellation makes it `rejected`. Refused with 409 `illegal_state` when the subject does not ' +
    'exist or a hold already protects it (one per subject), checked when asked and again when ' +
    'approved; 422 when `review_at` is not in the future. The requester cannot approve. Audited ' +
    'as `privacy.legal_hold.place.request`, then `privacy.legal_hold.place`.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminLegalHoldPlaceSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'validation',
      ...IDEMPOTENCY,
      'illegal_state',
      'dependency_unavailable',
    ),
    202: {
      description: 'Sent for approval; the hold already protects its subject.',
      content: json(AdminApprovalAcceptedSchema),
    },
  },
});

export const adminLegalHoldPatchRoute = createRoute({
  ...admin,
  method: 'patch',
  path: '/privacy/legal-holds/{id}',
  summary: 'Release a legal hold',
  description:
    'Rule 27. An approval request (202) under `privacy.legal_holds` to release a `live` hold, or ' +
    'a `pending_approval` hold whose placement request expired undecided (an abandoned request ' +
    'must not keep a member’s data forever; coordinator, 20 Dec 2026). The hold protects until ' +
    'a second admin approves; then it is `released`, with the requester as `released_by` and the ' +
    'note as `release_note`. 404 when there is no such hold; 409 `illegal_state` when it cannot ' +
    'be released (already released or rejected, or its placement still waits for a decision). ' +
    'A new review date is `POST /privacy/legal-holds/{id}/review-date`. Audited as ' +
    '`privacy.legal_hold.release.request`, then `privacy.legal_hold.release`.',
  request: {
    params: AdminLegalHoldParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminLegalHoldPatchSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'validation',
      ...IDEMPOTENCY,
      'not_found',
      'illegal_state',
      'dependency_unavailable',
    ),
    202: {
      description: 'Sent for approval; the hold still protects.',
      content: json(AdminApprovalAcceptedSchema),
    },
  },
});

export const adminLegalHoldReviewDateRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/legal-holds/{id}/review-date',
  summary: 'Change a legal hold’s review date',
  description:
    'Rule 27 (P-1322, GAP-MOD16-52). An approval request (202) under `privacy.legal_holds`, the ' +
    'same path as placing, for a new `review_at` on a `live` hold; it must be in the future when ' +
    'asked (422) and again when the approved change runs. The hold keeps its placing approval. ' +
    '404 when there is no such hold; 409 `illegal_state` when it is not live (released, rejected, ' +
    'or its placement still waits for a decision). Audited as ' +
    '`privacy.legal_hold.review_update.request`, then `privacy.legal_hold.review_update` with the ' +
    'old and new date.',
  request: {
    params: AdminLegalHoldParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminLegalHoldReviewDateSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'validation',
      ...IDEMPOTENCY,
      'not_found',
      'illegal_state',
      'dependency_unavailable',
    ),
    202: {
      description: 'Sent for approval; the hold keeps its review date until then.',
      content: json(AdminApprovalAcceptedSchema),
    },
  },
});
