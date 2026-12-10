import type { Environment, ProblemCode } from '@1minitman/contracts';
import {
  adminBreakGlassActivateRoute,
  adminBreakGlassCloseRoute,
} from '@1minitman/contracts/routes';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { ApprovalEngine } from '../infrastructure/approval-engine';
import {
  BREAK_GLASS_ACTION,
  BREAK_GLASS_PERMISSION,
  type BreakGlass,
} from '../infrastructure/break-glass';
import { clearedSessionCookie } from '../infrastructure/session-cookie';
import { approvalAccepted } from './approval-routes';
import { auditContextFrom } from './audit-context';
import { callerFrom } from './sign-in-routes';

// Break-glass (MOD-01-API-09 (c), rule 24, [ADM A03g], TRX-123). Both routes need
// `security.break_glass` with step-up and a reason; activation becomes an approval request,
// closing is done at once.

const refuse = (refusal: { code: ProblemCode; details?: unknown }): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

export const mountBreakGlassRoutes = (
  router: Router,
  deps: {
    appEnv: Environment;
    guards: AdminGuards;
    breakGlass: BreakGlass;
    approvals: ApprovalEngine;
    idempotency: IdempotencyStore;
  },
): Router => {
  const gate = [
    deps.guards.requireAdmin(BREAK_GLASS_PERMISSION),
    idempotent(deps.idempotency),
  ] as const;
  router.on('POST', adminBreakGlassActivateRoute.path, ...gate);
  router.on('POST', adminBreakGlassCloseRoute.path, ...gate);

  router.openapi(adminBreakGlassActivateRoute, async (c) => {
    const { reason, approver_id } = c.req.valid('json');
    const accountId = await deps.breakGlass.accountId();
    if (!accountId) return refuse({ code: 'not_found' });
    const admin = currentAdmin(c);
    const result = await deps.approvals.request(
      { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId },
      {
        action: BREAK_GLASS_ACTION,
        targetId: accountId,
        change: {},
        reason,
        ...(approver_id ? { approverId: approver_id } : {}),
      },
    );
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result), 202);
  });

  router.openapi(adminBreakGlassCloseRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: BREAK_GLASS_PERMISSION, reason });
    if (context.actorKind !== 'admin') return refuse({ code: 'unauthenticated' });
    const result = await deps.breakGlass.close(context);
    if (!result.ok) return refuse(result);
    // The break-glass session closing itself has ended too: the cookie goes with it.
    if (result.adminId === context.adminId) {
      c.header('Set-Cookie', clearedSessionCookie(deps.appEnv));
    }
    return c.json(
      {
        admin_id: result.adminId,
        grant_id: result.grantId,
        incident_id: result.incidentId,
        sessions_ended: result.sessionsEnded,
      },
      200,
    );
  });

  return router;
};
