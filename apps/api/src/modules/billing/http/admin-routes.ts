import {
  adminDisputeAcceptRoute,
  adminDisputeEvidenceRoute,
  adminDisputeGetRoute,
  adminDisputeListRoute,
  adminDisputeSubmitRoute,
  adminRefundCreateRoute,
  adminRefundGetRoute,
  adminRefundListRoute,
  adminRefundRetryRoute,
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
    ['/billing/refunds', '/billing/refunds/:id/retry'],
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
          // P-1301 (TRX-1075): the executor refuses a `renewal_unmatched` payment without it.
          ...(body.confirm_unmatched_renewal ? { confirm_unmatched_renewal: true } : {}),
        },
        reason: body.reason,
        ...(body.approver_id ? { approverId: body.approver_id } : {}),
      },
    );
    if (!result.ok)
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    return c.json(approvalAccepted(result), 202);
  });
  // P-0939 (TRX-714): the retry of a failed refund, approved as a new refund is (rule 14).
  router.openapi(adminRefundRetryRoute, async (c) => {
    const body = c.req.valid('json');
    const refund = await need(deps.reads).get(c.req.valid('param').id);
    if (!refund) throw new ProblemError('not_found');
    const admin = currentAdmin(c);
    const result = await need(deps.approvals).request(
      {
        caller: callerFrom(c as unknown as Context<AppEnv>),
        adminId: admin.adminId,
        sessionId: admin.sessionId,
      },
      {
        action: 'billing.refund.retry',
        targetId: refund.transaction_id,
        change: { refund_id: refund.id },
        reason: body.reason,
        ...(body.approver_id ? { approverId: body.approver_id } : {}),
      },
    );
    if (!result.ok)
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    return c.json(approvalAccepted(result), 202);
  });
  router.openapi(adminRefundListRoute, async (c) => {
    const q = c.req.valid('query');
    const page = await need(deps.reads).list(
      {
        ...(q.transaction_id ? { transactionId: q.transaction_id } : {}),
        ...(q.status ? { status: q.status } : {}),
        ...(q.reason ? { reason: q.reason } : {}),
        ...(q.provider ? { provider: q.provider } : {}),
        ...(q.initiated_by ? { initiatedBy: q.initiated_by } : {}),
        ...(q.created_from ? { createdFrom: q.created_from } : {}),
        ...(q.created_to ? { createdTo: q.created_to } : {}),
        ...(q.amount_min_usd_cents !== undefined ? { amountMin: q.amount_min_usd_cents } : {}),
        ...(q.amount_max_usd_cents !== undefined ? { amountMax: q.amount_max_usd_cents } : {}),
      },
      { limit: q.limit, ...(q.cursor ? { cursor: q.cursor } : {}) },
    );
    return c.json(page as never, 200);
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
  // P-1042 (TRX-818): opening a dispute shows its evidence pack, so it writes `member.view`.
  router.openapi(adminDisputeGetRoute, async (c) => {
    const context = auditContextFrom(c as unknown as Context<AppEnv>, {
      permissionKey: 'billing.read',
    });
    const dispute = await need(deps.disputes).view(context, c.req.valid('param').id);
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
