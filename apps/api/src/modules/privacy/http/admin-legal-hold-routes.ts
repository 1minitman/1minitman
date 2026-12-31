import {
  adminLegalHoldPatchRoute,
  adminLegalHoldPlaceRoute,
  adminLegalHoldReviewDateRoute,
  adminLegalHoldRoute,
  adminLegalHoldsRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  approvalAccepted,
  auditContextFrom,
  type ApprovalEngine,
  type AuditContext,
} from '../../admin-access';
import type { AdminLegalHoldReads } from '../application/ports';
import { LEGAL_HOLDS_PERMISSION } from '../domain/deletions';
import {
  LEGAL_HOLD_PLACE_ACTION,
  LEGAL_HOLD_RELEASE_ACTION,
  LEGAL_HOLD_REVIEW_UPDATE_ACTION,
  type LegalHoldPlaceChange,
  type LegalHoldReleaseChange,
  type LegalHoldReviewUpdateChange,
} from '../infrastructure/legal-holds';

// A36 legal holds (MOD-16-API-05a, P-0702; TRX-480; MOD-16 plan §4.1, rules 19, 20 and 27;
// [ADM A36]; coordinator rulings of 20 Dec 2026). `privacy.legal_holds` is global only ([SQL]
// `allowed_scopes` default), seeded with a reason and approval and no step-up. Placing and
// releasing are approval requests with an `Idempotency-Key`; legal-holds.ts executes them.

export interface AdminLegalHoldRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): the routes answer 503 after their guard. */
  reads?: AdminLegalHoldReads;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

type Request = Parameters<Pick<ApprovalEngine, 'request'>['request']>;

const requestFor = (
  c: Context<AppEnv>,
  deps: AdminLegalHoldRoutesDeps,
  body: Request[1],
): ReturnType<ApprovalEngine['request']> => {
  if (!deps.approvals) throw new ProblemError('dependency_unavailable');
  const admin = currentAdmin(c);
  // The route's own context is always an admin's: the guard put one in place.
  const context = auditContextFrom(c, { permissionKey: LEGAL_HOLDS_PERMISSION }) as Extract<
    AuditContext,
    { actorKind: 'admin' }
  >;
  return deps.approvals.request(
    {
      caller: {
        ip: context.ip ?? null,
        userAgent: context.userAgent ?? null,
        requestId: context.requestId,
      },
      adminId: admin.adminId,
      sessionId: admin.sessionId,
    },
    body,
  );
};

export const mountAdminLegalHoldRoutes = (
  router: Router,
  deps: AdminLegalHoldRoutesDeps,
): Router => {
  router.on('GET', '/privacy/legal-holds', deps.guards.requireAdmin(LEGAL_HOLDS_PERMISSION));
  router.on('GET', '/privacy/legal-holds/:id', deps.guards.requireAdmin(LEGAL_HOLDS_PERMISSION));
  router.on(
    'POST',
    '/privacy/legal-holds',
    deps.guards.requireAdmin(LEGAL_HOLDS_PERMISSION),
    idempotent(deps.idempotency),
  );
  router.on(
    'PATCH',
    '/privacy/legal-holds/:id',
    deps.guards.requireAdmin(LEGAL_HOLDS_PERMISSION),
    idempotent(deps.idempotency),
  );
  // P-1322 (GAP-MOD16-52): a new review date, through the same approval path as placing.
  router.on(
    'POST',
    '/privacy/legal-holds/:id/review-date',
    deps.guards.requireAdmin(LEGAL_HOLDS_PERMISSION),
    idempotent(deps.idempotency),
  );

  router.openapi(adminLegalHoldsRoute, async (c) => {
    if (!deps.reads) throw new ProblemError('dependency_unavailable');
    const { status, scope_kind, scope_id, review_due, limit, cursor } = c.req.valid('query');
    const page = await deps.reads.list({
      limit,
      ...(status ? { status } : {}),
      ...(scope_kind ? { scopeKind: scope_kind } : {}),
      ...(scope_id ? { scopeId: scope_id.toLowerCase() } : {}),
      ...(review_due ? { reviewDue: review_due === 'true' } : {}),
      ...(cursor ? { cursor } : {}),
    });
    return c.json(page, 200);
  });

  router.openapi(adminLegalHoldRoute, async (c) => {
    if (!deps.reads) throw new ProblemError('dependency_unavailable');
    const hold = await deps.reads.get(c.req.valid('param').id.toLowerCase());
    if (!hold) throw new ProblemError('not_found');
    return c.json(hold, 200);
  });

  router.openapi(adminLegalHoldPlaceRoute, async (c) => {
    if (!deps.approvals) throw new ProblemError('dependency_unavailable');
    const body = c.req.valid('json');
    // Rule 27 ([SQL] CHECK review_at > placed_at): checked here so the answer is a field error.
    if (!(new Date(body.review_at).getTime() > Date.now())) {
      throw new ProblemError('validation', {
        errors: [{ path: 'review_at', code: 'out_of_range', message: 'Must be in the future' }],
      });
    }
    const change: LegalHoldPlaceChange = {
      scope_kind: body.scope_kind,
      scope_id: body.scope_id.toLowerCase(),
      reason: body.reason,
      reference: body.reference ?? null,
      review_at: new Date(body.review_at).toISOString(),
    };
    const result = await requestFor(c, deps, {
      action: LEGAL_HOLD_PLACE_ACTION,
      // The hold's own id: written pending with the request (legal-holds.ts, afterRequest).
      targetId: crypto.randomUUID(),
      change,
      reason: body.reason,
      ...(body.approver_id ? { approverId: body.approver_id } : {}),
    });
    if (!result.ok) {
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    }
    return c.json(approvalAccepted(result), 202);
  });

  router.openapi(adminLegalHoldPatchRoute, async (c) => {
    if (!deps.approvals || !deps.reads) throw new ProblemError('dependency_unavailable');
    const id = c.req.valid('param').id.toLowerCase();
    const body = c.req.valid('json');
    if (!(await deps.reads.get(id))) throw new ProblemError('not_found');
    const change: LegalHoldReleaseChange = { status: 'released', release_note: body.release.note };
    const result = await requestFor(c, deps, {
      action: LEGAL_HOLD_RELEASE_ACTION,
      targetId: id,
      change,
      reason: body.release.note,
      ...(body.approver_id ? { approverId: body.approver_id } : {}),
    });
    if (!result.ok) {
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    }
    return c.json(approvalAccepted(result), 202);
  });

  router.openapi(adminLegalHoldReviewDateRoute, async (c) => {
    if (!deps.approvals || !deps.reads) throw new ProblemError('dependency_unavailable');
    const id = c.req.valid('param').id.toLowerCase();
    const body = c.req.valid('json');
    // Rule 27: the new date is in the future, said here as a field error (checked again on run).
    if (!(new Date(body.review_at).getTime() > Date.now())) {
      throw new ProblemError('validation', {
        errors: [{ path: 'review_at', code: 'out_of_range', message: 'Must be in the future' }],
      });
    }
    if (!(await deps.reads.get(id))) throw new ProblemError('not_found');
    const change: LegalHoldReviewUpdateChange = {
      review_at: new Date(body.review_at).toISOString(),
    };
    const result = await requestFor(c, deps, {
      action: LEGAL_HOLD_REVIEW_UPDATE_ACTION,
      targetId: id,
      change,
      reason: body.reason,
      ...(body.approver_id ? { approverId: body.approver_id } : {}),
    });
    if (!result.ok) {
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    }
    return c.json(approvalAccepted(result), 202);
  });

  return router;
};
