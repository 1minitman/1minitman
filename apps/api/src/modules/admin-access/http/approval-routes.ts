import type { ProblemCode } from '@1minitman/contracts';
import {
  adminApprovalApproveRoute,
  adminApprovalCancelRoute,
  adminApprovalRejectRoute,
  adminApprovalRoute,
  adminApprovalsCountRoute,
  adminApprovalsListRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { ApprovalEngine, ApprovalRow } from '../infrastructure/approval-engine';
import { callerFrom } from './sign-in-routes';

// Approvals (MOD-01-API-06, [ADM A06]; rules 32–36). Each approval-gated route makes its own
// request through `ApprovalEngine.request` and answers 202 (rule 7).

const refuse = (refusal: { code: ProblemCode; details?: unknown }): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

const iso = (date: Date | null) => (date ? date.toISOString() : null);

export const approvalItem = (row: ApprovalRow) => ({
  id: row.id,
  permission_key: row.permissionKey,
  action: row.action,
  target_type: row.targetType,
  target_id: row.targetId,
  payload: row.payload,
  reason: row.reason,
  requested_by: row.requestedBy,
  requested_at: row.requestedAt.toISOString(),
  status: row.status,
  decided_by: row.decidedBy,
  decided_at: iso(row.decidedAt),
  decision_note: row.decisionNote,
  executed_at: iso(row.executedAt),
  execution_error: row.executionError,
  expires_at: row.expiresAt.toISOString(),
  approver_id: row.approverId,
});

const actorOf = (c: Context<AppEnv>) => {
  const admin = currentAdmin(c);
  return { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId };
};

export const mountApprovalRoutes = (
  router: Router,
  deps: { guards: AdminGuards; approvals: ApprovalEngine; idempotency: IdempotencyStore },
): Router => {
  const { approvals } = deps;

  // Reads: any admin; the engine narrows what each one sees.
  router.use(adminApprovalsListRoute.path, deps.guards.requireAdminSession());
  router.openapi(adminApprovalsListRoute, async (c) => {
    const {
      tab,
      status,
      permission_key: permissionKey,
      requester_id: requesterId,
      target_type: targetType,
      from,
      to,
      ...query
    } = c.req.valid('query');
    const page = await approvals.list(currentAdmin(c).adminId, query, {
      tab,
      ...(status ? { status } : {}),
      ...(permissionKey ? { permissionKey } : {}),
      ...(requesterId ? { requesterId } : {}),
      ...(targetType ? { targetType } : {}),
      ...(from ? { from: new Date(from) } : {}),
      ...(to ? { to: new Date(to) } : {}),
    });
    if ('ok' in page) return refuse(page);
    return c.json({ ...page, items: page.items.map(approvalItem) }, 200);
  });

  // Decisions: the guard first, then the key, so a step-up refusal never spends it (rule 6).
  for (const verb of ['approve', 'reject']) {
    router.on(
      'POST',
      `/approvals/:approval_id/${verb}`,
      deps.guards.requireAdmin('approvals.decide'),
      idempotent(deps.idempotency),
    );
  }
  router.on(
    'POST',
    '/approvals/:approval_id/cancel',
    deps.guards.requireAdminSession(),
    idempotent(deps.idempotency),
  );
  // Before `/approvals/:approval_id`, which would read `count` as an id.
  router.on('GET', adminApprovalsCountRoute.path, deps.guards.requireAdminSession());
  router.openapi(adminApprovalsCountRoute, async (c) => {
    const { tab } = c.req.valid('query');
    return c.json({ count: await approvals.count(currentAdmin(c).adminId, tab) }, 200);
  });

  // GET only: the decisions above are POSTs with their own guards.
  router.on('GET', '/approvals/:approval_id', deps.guards.requireAdminSession());

  router.openapi(adminApprovalRoute, async (c) => {
    const found = await approvals.get(currentAdmin(c).adminId, c.req.valid('param').approval_id);
    if ('ok' in found) return refuse(found);
    const { current, audit, refusal, ...row } = found;
    return c.json(
      {
        ...approvalItem(row),
        current,
        can_decide: refusal === null,
        refusal,
        audit: audit.map((entry) => ({
          id: entry.id,
          action: entry.action,
          admin_id: entry.adminId,
          created_at: entry.createdAt.toISOString(),
        })),
      },
      200,
    );
  });

  router.openapi(adminApprovalApproveRoute, async (c) => {
    const result = await approvals.approve(
      actorOf(c),
      c.req.valid('param').approval_id,
      c.req.valid('json').note ?? null,
    );
    if (!result.ok) return refuse(result);
    return c.json(approvalItem(result.approval), 200);
  });

  router.openapi(adminApprovalRejectRoute, async (c) => {
    const result = await approvals.reject(
      actorOf(c),
      c.req.valid('param').approval_id,
      c.req.valid('json').note,
    );
    if (!result.ok) return refuse(result);
    return c.json(approvalItem(result.approval), 200);
  });

  router.openapi(adminApprovalCancelRoute, async (c) => {
    const result = await approvals.cancel(actorOf(c), c.req.valid('param').approval_id);
    if (!result.ok) return refuse(result);
    return c.json(approvalItem(result.approval), 200);
  });

  return router;
};

/**
 * Rule 7: the body of the 202 every approval-gated route answers with
 * (`AdminApprovalAccepted`, GAP-MOD01-11): `return c.json(approvalAccepted(result), 202)`.
 */
export const approvalAccepted = (result: { approvalId: string; expiresAt: Date }) => ({
  approval_id: result.approvalId,
  status: 'pending' as const,
  expires_at: result.expiresAt.toISOString(),
});
