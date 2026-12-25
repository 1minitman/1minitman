import { PRIVACY_EVIDENCE_MAX_LISTED } from '@1minitman/contracts';
import {
  adminBirthDateRectifyRoute,
  adminPrivacyRequestCompleteRoute,
  adminPrivacyRequestCreateRoute,
  adminPrivacyRequestPatchRoute,
  adminPrivacyRequestRejectRoute,
  adminPrivacyRequestRevealRoute,
  adminPrivacyRequestRoute,
  adminPrivacyRequestsRoute,
  adminPrivacyRequestWithdrawRoute,
} from '@1minitman/contracts/routes';
import { currentAdmin, type AdminGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  approvalAccepted,
  auditContextFrom,
  type ApprovalEngine,
  type AuditContext,
} from '../../admin-access';
import type { ProblemDetails } from '../../../platform/errors';
import {
  BIRTH_DATE_RECTIFY_ACTION,
  RECTIFY_PERMISSION,
  type BirthDateRectifyChange,
} from '../infrastructure/birth-date-rectify-executor';
import type { AdminPrivacyRequestStore, AdminPrivacyRequestWrite } from '../application/ports';

// A36 privacy request register (MOD-16-API-05b, P-0703; TRX-481; plan §4.1, rules 21, 22 and
// 28–30; [ADM A36]). `privacy.requests` is global only and seeded with requires_reauth: the guard
// asks for a fresh step-up. Every write takes an `Idempotency-Key` and is audited; reads are not.

const PERMISSION = 'privacy.requests';

export interface AdminPrivacyRequestRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): the routes answer 503 after their guard. */
  store?: AdminPrivacyRequestStore;
  /** P-0757: the MOD-01 engine, for birth-date rectification; absent, that route answers 503. */
  approvals?: Pick<ApprovalEngine, 'request'>;
  /** `privacy.evidence_max`, read per edit (P-1008); the contract's 10 is the ceiling. */
  evidenceMax?: () => Promise<number>;
}

/** P-1008 (TRX-784): the key's bounds; the contract's cap is its top. */
export const PRIVACY_EVIDENCE_SETTING = {
  fallback: PRIVACY_EVIDENCE_MAX_LISTED,
  min: 1,
  max: PRIVACY_EVIDENCE_MAX_LISTED,
} as const;

const answer = (result: AdminPrivacyRequestWrite) => {
  if (result.ok) return result.value;
  if (result.code === 'validation') {
    throw new ProblemError('validation', {
      errors: [
        {
          path: result.path ?? 'user_id',
          code: 'not_allowed',
          message: result.detail ?? 'Not a member',
        },
      ],
    });
  }
  throw new ProblemError(result.code, result.detail ? { detail: result.detail } : undefined);
};

export const mountAdminPrivacyRequestRoutes = (
  router: Router,
  deps: AdminPrivacyRequestRoutesDeps,
): Router => {
  const guard = deps.guards.requireAdmin(PERMISSION);
  router.on('GET', '/privacy/requests', guard);
  router.on('GET', '/privacy/requests/:id', guard);
  router.on('POST', '/privacy/requests', guard, idempotent(deps.idempotency));
  router.on('PATCH', '/privacy/requests/:id', guard, idempotent(deps.idempotency));
  router.on('POST', '/privacy/requests/:id/complete', guard, idempotent(deps.idempotency));
  router.on('POST', '/privacy/requests/:id/reject', guard, idempotent(deps.idempotency));
  router.on('POST', '/privacy/requests/:id/withdraw', guard, idempotent(deps.idempotency));
  // P-0757 (rule 28): its own permission, with a reason, approval and step-up (migration 0221).
  router.on(
    'POST',
    '/privacy/requests/:id/rectify-birth-date',
    deps.guards.requireAdmin(RECTIFY_PERMISSION),
    idempotent(deps.idempotency),
  );
  // P-0713: the reveal's guard is `users.pii.read` (its reason and step-up flags); the handler
  // asks for `privacy.requests` too. No Idempotency-Key: a value is never kept for a replay.
  router.on('POST', '/privacy/requests/:id/reveal', deps.guards.requireAdmin('users.pii.read'));

  const store = () => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    return deps.store;
  };

  router.openapi(adminPrivacyRequestsRoute, async (c) => {
    const q = c.req.valid('query');
    const page = await store().list({
      adminId: currentAdmin(c).adminId,
      limit: q.limit,
      ...(q.cursor ? { cursor: q.cursor } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.kind ? { kind: q.kind } : {}),
      ...(q.source ? { source: q.source } : {}),
      ...(q.user_id ? { userId: q.user_id.toLowerCase() } : {}),
      ...(q.overdue ? { overdue: q.overdue === 'true' } : {}),
    });
    return c.json(page, 200);
  });

  router.openapi(adminPrivacyRequestRoute, async (c) => {
    const found = await store().get(currentAdmin(c).adminId, c.req.valid('param').id.toLowerCase());
    if (!found) throw new ProblemError('not_found');
    return c.json(found, 200);
  });

  router.openapi(adminPrivacyRequestCreateRoute, async (c) => {
    const body = c.req.valid('json');
    const result = await store().create(
      auditContextFrom(c, { permissionKey: PERMISSION, reason: body.reason }),
      {
        kind: body.kind,
        source: body.source,
        ...(body.user_id ? { userId: body.user_id.toLowerCase() } : {}),
        ...(body.contact_email ? { contactEmail: body.contact_email.toLowerCase() } : {}),
        ...(body.field ? { field: body.field } : {}),
        ...(body.notes ? { notes: body.notes } : {}),
      },
    );
    return c.json(answer(result), 201);
  });

  router.openapi(adminPrivacyRequestPatchRoute, async (c) => {
    const body = c.req.valid('json');
    if (body.evidence_media_ids && deps.evidenceMax) {
      const most = await deps.evidenceMax();
      if (body.evidence_media_ids.length > most) {
        throw new ProblemError('validation', {
          errors: [
            {
              path: 'evidence_media_ids',
              code: 'too_long',
              message: `Too many files (at most ${most})`,
            },
          ],
        });
      }
    }
    const result = await store().update(
      auditContextFrom(c, { permissionKey: PERMISSION, reason: body.reason }),
      c.req.valid('param').id.toLowerCase(),
      {
        ...(body.status ? { status: body.status } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
        ...(body.identity_verified ? { identityVerified: true } : {}),
        ...(body.evidence_media_ids ? { evidenceIds: body.evidence_media_ids } : {}),
      },
    );
    return c.json(answer(result), 200);
  });

  router.openapi(adminPrivacyRequestCompleteRoute, async (c) => {
    const { note } = c.req.valid('json');
    const result = await store().complete(
      auditContextFrom(c, { permissionKey: PERMISSION, reason: note }),
      c.req.valid('param').id.toLowerCase(),
      note,
    );
    return c.json(answer(result), 200);
  });

  router.openapi(adminPrivacyRequestRejectRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const result = await store().reject(
      auditContextFrom(c, { permissionKey: PERMISSION, reason }),
      c.req.valid('param').id.toLowerCase(),
      reason,
    );
    return c.json(answer(result), 200);
  });

  // P-0758 (GAP-MOD16-45): the requester withdrew; the DPO records it with their reason.
  router.openapi(adminPrivacyRequestWithdrawRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const result = await store().withdraw(
      auditContextFrom(c, { permissionKey: PERMISSION, reason }),
      c.req.valid('param').id.toLowerCase(),
      reason,
    );
    return c.json(answer(result), 200);
  });

  router.openapi(adminBirthDateRectifyRoute, async (c) => {
    if (!deps.approvals) throw new ProblemError('dependency_unavailable');
    const body = c.req.valid('json');
    const admin = currentAdmin(c);
    const context = auditContextFrom(c, { permissionKey: RECTIFY_PERMISSION }) as Extract<
      AuditContext,
      { actorKind: 'admin' }
    >;
    const change: BirthDateRectifyChange = { birth_date: body.birth_date };
    const result = await deps.approvals.request(
      {
        caller: {
          ip: context.ip ?? null,
          userAgent: context.userAgent ?? null,
          requestId: context.requestId,
        },
        adminId: admin.adminId,
        sessionId: admin.sessionId,
      },
      {
        action: BIRTH_DATE_RECTIFY_ACTION,
        targetId: c.req.valid('param').id.toLowerCase(),
        change,
        reason: body.reason,
        ...(body.approver_id ? { approverId: body.approver_id } : {}),
      },
    );
    if (!result.ok) {
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    }
    return c.json(approvalAccepted(result), 202);
  });

  router.openapi(adminPrivacyRequestRevealRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const admin = currentAdmin(c);
    if (!(await store().holdsRequests(admin.adminId))) throw new ProblemError('permission');
    const context = auditContextFrom(c, { permissionKey: 'users.pii.read', reason }) as Extract<
      AuditContext,
      { actorKind: 'admin' }
    >;
    const revealed = await store().reveal(context, c.req.valid('param').id.toLowerCase());
    if (!revealed) throw new ProblemError('not_found');
    c.header('Cache-Control', 'no-store');
    return c.json(revealed, 200);
  });

  return router;
};
