import { adminEraseNowRoute, adminPrivacyDeletionsRoute } from '@1minitman/contracts/routes';
import { currentAdmin, type AdminGuards } from '../../../platform/auth';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  approvalAccepted,
  auditContextFrom,
  type ApprovalEngine,
  type AuditContext,
} from '../../admin-access';
import type { AdminDeletionReads } from '../application/ports';
import {
  ERASE_NOW_ACTION,
  ERASE_NOW_CHANGE,
  ERASE_NOW_PERMISSION,
} from '../infrastructure/erase-now-executor';

// A36 Deletions and "Erase now" (MOD-16-API-04; plan §4.1 admin table, rule 20; [ADM A36];
// TRX-407). Both permissions are global only ([SQL] `allowed_scopes` default), so neither guard
// is scoped. `privacy.requests` and `users.erase` are seeded with requires_reauth: the guard asks
// for a fresh step-up. "Erase now" is an approval request under `users.erase` with a reason and an
// `Idempotency-Key`; the executor (erase-now-executor.ts) runs on approval.

const READ = 'privacy.requests';

export interface AdminDeletionRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): the routes answer 503 after their guard. */
  reads?: AdminDeletionReads;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

export const mountAdminDeletionRoutes = (router: Router, deps: AdminDeletionRoutesDeps): Router => {
  router.on('GET', '/privacy/deletions', deps.guards.requireAdmin(READ));
  router.on(
    'POST',
    '/privacy/deletions/:user_id/erase-now',
    deps.guards.requireAdmin(ERASE_NOW_PERMISSION),
    idempotent(deps.idempotency),
  );

  router.openapi(adminPrivacyDeletionsRoute, async (c) => {
    if (!deps.reads) throw new ProblemError('dependency_unavailable');
    const { status, limit, cursor } = c.req.valid('query');
    const page = await deps.reads.list({
      adminId: currentAdmin(c).adminId,
      limit,
      ...(status ? { status } : {}),
      ...(cursor ? { cursor } : {}),
    });
    return c.json(page, 200);
  });

  router.openapi(adminEraseNowRoute, async (c) => {
    if (!deps.approvals) throw new ProblemError('dependency_unavailable');
    const userId = c.req.valid('param').user_id.toLowerCase();
    const { reason, approver_id } = c.req.valid('json');
    const admin = currentAdmin(c);
    // The route's own context is always an admin's: the guard put one in place.
    const context = auditContextFrom(c, { permissionKey: ERASE_NOW_PERMISSION }) as Extract<
      AuditContext,
      { actorKind: 'admin' }
    >;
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
        action: ERASE_NOW_ACTION,
        targetId: userId,
        change: ERASE_NOW_CHANGE,
        reason,
        ...(approver_id ? { approverId: approver_id } : {}),
      },
    );
    if (!result.ok) {
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    }
    return c.json(approvalAccepted(result), 202);
  });

  return router;
};
