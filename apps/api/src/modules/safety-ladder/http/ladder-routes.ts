import {
  adminSanctionsLadderGetRoute,
  adminSanctionsLadderPutRoute,
} from '@1minitman/contracts/routes';
import type { Database } from '@1minitman/db';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { approvalAccepted, auditContextFrom, type ApprovalEngine } from '../../admin-access';
import { LADDER_KEY } from '../domain/ladder';
import {
  LADDER_ACTION,
  LADDER_PERMISSION,
  pendingLadderChange,
  readLadder,
} from '../infrastructure/ladder-store';

// `/admin/v1/sanctions/ladder` (MOD-09-API-08, P-0494; rules 26–27; [ADM A16]; TRX-284). The read
// sends the ladder `version` as its ETag; a change names it in If-Match and is always an approval
// request (`sanctions.ladder.update.request`): there is no direct write.

export interface LadderRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent: both routes answer 503. */
  database?: Database;
  /** The MOD-01 approval engine; absent, the change answers 503. */
  approvals?: Pick<ApprovalEngine, 'request'>;
}

export const mountLadderRoutes = (router: Router, deps: LadderRoutesDeps): Router => {
  const guard = deps.guards.requireAdmin(LADDER_PERMISSION);
  router.on('GET', '/sanctions/ladder', guard);
  router.on('PUT', '/sanctions/ladder', guard, requireIfMatch(), idempotent(deps.idempotency));

  const database = (): Database => {
    if (!deps.database) throw new ProblemError('dependency_unavailable');
    return deps.database;
  };

  router.openapi(adminSanctionsLadderGetRoute, async (c) => {
    const { db } = database();
    const ladder = await readLadder(db);
    // P-1204 (GAP-MOD09-93): with the change already waiting, if any, so A16 sends no second one.
    const pending_approval_id = await pendingLadderChange(db);
    setETag(c, String(ladder.version));
    return c.json({ ...ladder, pending_approval_id } as never, 200);
  });

  router.openapi(adminSanctionsLadderPutRoute, async (c) => {
    const current = await readLadder(database().db);
    const approvals = deps.approvals;
    if (!approvals) throw new ProblemError('dependency_unavailable');
    // Rule 27's checks ran in the body schema (SanctionsLadderWriteSchema); the version is ours.
    if (expectedVersion(c) !== String(current.version)) {
      throw new ProblemError('precondition_failed', {
        detail: 'The ladder changed since it was read.',
      });
    }
    const { ladder, reason } = c.req.valid('json');
    const admin = currentAdmin(c);
    const context = auditContextFrom(c, { permissionKey: 'approvals.request' });
    const caller =
      context.actorKind === 'admin'
        ? {
            ip: context.ip ?? null,
            userAgent: context.userAgent ?? null,
            requestId: context.requestId,
          }
        : { ip: null, userAgent: null };
    const result = await approvals.request(
      { caller, adminId: admin.adminId, sessionId: admin.sessionId },
      { action: LADDER_ACTION, targetId: LADDER_KEY, change: { ladder }, reason },
    );
    if (!result.ok) {
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    }
    return c.json(approvalAccepted(result) as never, 202);
  });

  return router;
};
