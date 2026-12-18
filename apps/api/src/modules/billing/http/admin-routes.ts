import {
  adminDisputeAcceptRoute,
  adminDisputeEvidenceRoute,
  adminDisputeGetRoute,
  adminDisputeListRoute,
  adminDisputeSubmitRoute,
  adminRefundCreateRoute,
  adminRefundGetRoute,
  adminRefundListRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  approvalAccepted,
  auditContextFrom,
  callerFrom,
  type ApprovalEngine,
} from '../../admin-access';
import type { DisputeStore } from '../infrastructure/disputes';
import type { RefundReads } from '../infrastructure/refunds';

// `/admin/v1/billing/refunds` (MOD-10-API-08a, P-0519; plan §4.3 A20; rules 13–15; TRX-308). A
// refund request goes to the MOD-01 approval engine (rule 14); its executor writes the request
// once a second admin approves, and `billing.sync` does the rest.
// `/admin/v1/billing/disputes` (MOD-10-API-08b, P-0520; ADM A20): Flutterwave's chargebacks; an
// admin accepts or declines one with a reason (`billing.disputes`), once, and `billing.sync` sends
// it to Flutterwave.

export interface AdminBillingRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, other modules' tests): every route answers 503. */
  approvals?: Pick<ApprovalEngine, 'request'>;
  reads?: RefundReads;
  disputes?: DisputeStore;
}

export const mountAdminBillingRoutes = (router: Router, deps: AdminBillingRoutesDeps): Router => {
  const { guards } = deps;
  const need = <T>(dep: T | undefined): T => {
    if (!dep) throw new ProblemError('dependency_unavailable');
    return dep;
  };
  router.on(
    'POST',
    '/billing/refunds',
    guards.requireAdmin('billing.refund'),
    idempotent(deps.idempotency),
  );
  router.on(
    'GET',
    ['/billing/refunds', '/billing/refunds/:id'],
    guards.requireAdmin('billing.read'),
  );

  router.on(
    'POST',
    [
      '/billing/disputes/:id/accept',
      '/billing/disputes/:id/submit',
      '/billing/disputes/:id/evidence-pack',
    ],
    guards.requireAdmin('billing.disputes'),
    idempotent(deps.idempotency),
  );
  router.on(
    'GET',
    ['/billing/disputes', '/billing/disputes/:id'],
    guards.requireAdmin('billing.read'),
  );

  router.openapi(adminRefundCreateRoute, async (c) => {
    const body = c.req.valid('json');
    const admin = currentAdmin(c);
    const result = await need(deps.approvals).request(
      {
        caller: callerFrom(c as unknown as Context<AppEnv>),
        adminId: admin.adminId,
        sessionId: admin.sessionId,
      },
      {
        action: 'billing.refund.create',
        targetId: body.transaction_id,
        change: {
          amount_usd_cents: body.amount_usd_cents,
          refund_reason: body.refund_reason,
          ...(body.access_action ? { access_action: body.access_action } : {}),
        },
        reason: body.reason,
        ...(body.approver_id ? { approverId: body.approver_id } : {}),
      },
    );
    if (!result.ok)
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    return c.json(approvalAccepted(result), 202);
  });
  router.openapi(adminRefundListRoute, async (c) => {
    const query = c.req.valid('query');
    const items = await need(deps.reads).list({
      ...(query.transaction_id ? { transactionId: query.transaction_id } : {}),
      ...(query.status ? { status: query.status } : {}),
    });
    return c.json({ items } as never, 200);
  });
  router.openapi(adminRefundGetRoute, async (c) => {
    const refund = await need(deps.reads).get(c.req.valid('param').id);
    if (!refund) throw new ProblemError('not_found');
    return c.json(refund as never, 200);
  });
  router.openapi(adminDisputeListRoute, async (c) => {
    const query = c.req.valid('query');
    const items = await need(deps.disputes).list({
      ...(query.status ? { status: query.status } : {}),
      ...(query.transaction_id ? { transactionId: query.transaction_id } : {}),
    });
    return c.json({ items } as never, 200);
  });
  router.openapi(adminDisputeGetRoute, async (c) => {
    const dispute = await need(deps.disputes).get(c.req.valid('param').id);
    if (!dispute) throw new ProblemError('not_found');
    return c.json(dispute as never, 200);
  });
  router.openapi(adminDisputeAcceptRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c as unknown as Context<AppEnv>, {
      permissionKey: 'billing.disputes',
      reason,
    });
    const dispute = await need(deps.disputes).decide(context, c.req.valid('param').id, {
      action: 'accept',
    });
    return c.json(dispute as never, 202);
  });
  router.openapi(adminDisputeSubmitRoute, async (c) => {
    const { reason, comment, sections } = c.req.valid('json');
    const context = auditContextFrom(c as unknown as Context<AppEnv>, {
      permissionKey: 'billing.disputes',
      reason,
    });
    const dispute = await need(deps.disputes).decide(context, c.req.valid('param').id, {
      action: 'decline',
      comment,
      ...(sections ? { sections } : {}),
    });
    return c.json(dispute as never, 202);
  });
  router.openapi(adminDisputeEvidenceRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c as unknown as Context<AppEnv>, {
      permissionKey: 'billing.disputes',
      reason,
    });
    const dispute = await need(deps.disputes).buildEvidence(context, c.req.valid('param').id);
    return c.json(dispute as never, 200);
  });
  return router;
};
