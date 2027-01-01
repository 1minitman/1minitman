import {
  adminMatrixUpdateRoute,
  adminBillingExportRoute,
  adminPriceCloseRoute,
  adminRevenueExportRoute,
  adminPriceCreateRoute,
  adminBillingDriftResyncRoute,
  adminBillingDriftRoute,
  adminBillingReconciliationExplainRoute,
  adminBillingWebhookReplayRoute,
  adminBillingInvoicePdfRoute,
  adminBillingInvoicesRoute,
  adminBillingPendingFulfilmentRoute,
  adminBillingReconciliationRoute,
  adminBillingReconciliationRunRoute,
  adminBillingSubscriptionRoute,
  adminBillingSubscriptionsRoute,
  adminBillingTransactionRoute,
  adminBillingTransactionsRoute,
  adminBillingWebhookRoute,
  adminBillingWebhooksRoute,
  adminEntitlementMatrixRoute,
  adminOfferPublishRoute,
  adminOffersRoute,
  adminPlansRoute,
  adminPricesRoute,
  adminRevenueReportRoute,
  adminSubscriptionCancelRoute,
  adminSubscriptionChangeRoute,
  adminSubscriptionPauseRoute,
  adminSubscriptionResumeRoute,
  adminSubscriptionUnpauseRoute,
  adminTrialsRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { Bucket, ObjectStorage } from '../../../platform/storage';
import { auditContextFrom, exportItem } from '../../admin-access';
import { requestApproval, type ApprovalRequester } from '../../platform-config';
import {
  MATRIX_UPDATE_ACTION,
  PRICE_CLOSE_ACTION,
  PRICE_CREATE_ACTION,
  priceTarget,
} from '../infrastructure/billing-executors';
import { BILLING_EXPORT_ACTION } from '../infrastructure/billing-exports';
import type { AdminBillingStore } from '../infrastructure/admin-billing-store';
import type { AdminBillingWrites } from '../infrastructure/admin-billing-writes';

// `/admin/v1` billing reads (MOD-10-API-10a, P-0523; [ADM A19], [ADM A21], [ADM A22], [ADM A23];
// TRX-311). Each route's guard holds its permission (A19 and A21 `billing.read`, A23
// `analytics.read`, A22 `offers.read` / `offers.publish`); answers are `no-store`. The reads are
// global (GAP-MOD10-76). Nothing here writes billing data.

export interface AdminBillingReadRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): every route answers 503 after its guard. */
  billing?: AdminBillingStore;
  /** The receipts bucket (P-0510); absent, a rendered receipt's link answers 503. */
  /** `linkSeconds` reads `storage.download_url_seconds` (P-0993); the port's 300 s without it. */
  invoices?: { storage: ObjectStorage; bucket: Bucket; linkSeconds?: () => Promise<number> };
  /** MOD-10-API-10b (P-0524): the A19 writes. Absent, they answer 503 after their guard. */
  writes?: AdminBillingWrites;
  idempotency?: IdempotencyStore;
  /** MOD-10-API-10c (P-0528): the approval engine for A21 changes. Absent, they answer 503. */
  approvals?: ApprovalRequester;
}

export const mountAdminBillingReadRoutes = (
  router: Router,
  deps: AdminBillingReadRoutesDeps,
): Router => {
  const billingRead = deps.guards.requireAdmin('billing.read');
  router.on(
    'GET',
    [
      '/billing/subscriptions',
      '/billing/subscriptions/:id',
      '/billing/transactions',
      '/billing/transactions/:id',
      '/billing/pending-fulfilment',
      '/billing/invoices',
      '/billing/invoices/:id/pdf',
      '/billing/drift',
      '/billing/webhooks',
      '/billing/webhooks/:id',
      '/billing/reconciliation',
      '/billing/reconciliation/:id',
      '/plans',
      '/prices',
      '/entitlements/matrix',
      '/trials',
    ],
    billingRead,
  );
  router.on('GET', '/reports/revenue', deps.guards.requireAdmin('analytics.read'));
  router.on('GET', '/offers', deps.guards.requireAdmin('offers.read'));
  const once = deps.idempotency ? [idempotent(deps.idempotency)] : [];
  router.on('POST', '/offers/:id/publish', deps.guards.requireAdmin('offers.publish'), ...once);
  const replay = deps.guards.requireAdmin('billing.webhooks_replay');
  router.on(
    'POST',
    ['/billing/webhooks/:id/replay', '/billing/drift/:user_id/resync'],
    replay,
    ...once,
  );
  router.on(
    'POST',
    '/billing/reconciliation/items/:id/explain',
    deps.guards.requireAdmin('billing.reconcile'),
    ...once,
  );
  // P-0875: A19's actions on a web subscription (reason, re-auth).
  router.on(
    'POST',
    ['cancel', 'resume', 'pause', 'unpause', 'change'].map(
      (action) => `/billing/subscriptions/:id/${action}`,
    ),
    deps.guards.requireAdmin('billing.subscriptions'),
    ...once,
  );
  const manage = deps.guards.requireAdmin('plans.manage');
  router.on('POST', ['/prices', '/prices/:id/close'], manage, ...once);
  router.on('PUT', '/entitlements/matrix', manage, ...once);
  // P-0529: exports. Global scope only (no `scoped`): a country-scoped admin is refused.
  router.on('POST', '/billing/exports', deps.guards.requireAdmin('billing.export'), ...once);
  router.on(
    'POST',
    '/reports/revenue/exports',
    deps.guards.requireAdmin('analytics.export'),
    ...once,
  );
  const approvals = (): ApprovalRequester => {
    if (!deps.approvals || !deps.idempotency) throw new ProblemError('dependency_unavailable');
    return deps.approvals;
  };
  const writes = (): AdminBillingWrites => {
    if (!deps.writes || !deps.idempotency) throw new ProblemError('dependency_unavailable');
    return deps.writes;
  };

  const store = (): AdminBillingStore => {
    if (!deps.billing) throw new ProblemError('dependency_unavailable');
    return deps.billing;
  };
  const audit = (c: Context<AppEnv>) => auditContextFrom(c, { permissionKey: 'billing.read' });
  const send = <T>(c: Context<AppEnv>, body: T) => {
    c.header('Cache-Control', 'no-store');
    return c.json(body as never, 200);
  };
  const found = <T>(value: T | null): T => {
    if (value === null) throw new ProblemError('not_found');
    return value;
  };

  router.openapi(adminBillingSubscriptionsRoute, async (c) =>
    send(c, await store().subscriptions(audit(c), c.req.valid('query'))),
  );
  router.openapi(adminBillingSubscriptionRoute, async (c) =>
    send(c, found(await store().subscription(audit(c), c.req.valid('param').id))),
  );
  router.openapi(adminBillingTransactionsRoute, async (c) =>
    send(c, await store().transactions(audit(c), c.req.valid('query'))),
  );
  router.openapi(adminBillingTransactionRoute, async (c) =>
    send(c, found(await store().transaction(audit(c), c.req.valid('param').id))),
  );
  router.openapi(adminBillingPendingFulfilmentRoute, async (c) =>
    send(c, await store().pendingFulfilment(c.req.valid('query'))),
  );
  router.openapi(adminBillingInvoicesRoute, async (c) =>
    send(c, await store().invoices(audit(c), c.req.valid('query'))),
  );
  // P-1043 (TRX-819): the link is audited `billing.invoice.download` (the invoice, the member in
  // `after`), in the transaction that reads the invoice; a refusal writes nothing.
  router.openapi(adminBillingInvoicePdfRoute, async (c) => {
    // P-1411 (TRX-1186): the link's lifetime is read before the audited transaction opens; a
    // cache miss reads the pool, never while the transaction holds a connection of it.
    const linkSeconds = deps.invoices?.linkSeconds;
    const expiresInSeconds = linkSeconds ? await linkSeconds() : undefined;
    const link = await store().invoiceDownload(audit(c), c.req.valid('param').id, async (key) => {
      if (!deps.invoices) throw new ProblemError('dependency_unavailable');
      return deps.invoices.storage.presignDownload(
        { bucket: deps.invoices.bucket, key },
        {
          responseContentType: 'application/pdf',
          ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
        },
      );
    });
    if (link === null) throw new ProblemError('not_found');
    return send(c, { url: link.url, expires_at: link.expiresAt.toISOString() });
  });
  router.openapi(adminBillingDriftRoute, async (c) => send(c, await store().drift()));
  router.openapi(adminBillingWebhooksRoute, async (c) =>
    send(c, await store().webhooks(c.req.valid('query'))),
  );
  router.openapi(adminBillingWebhookRoute, async (c) =>
    send(c, found(await store().webhook(audit(c), c.req.valid('param').id))),
  );
  router.openapi(adminBillingReconciliationRoute, async (c) =>
    send(c, await store().reconciliation(c.req.valid('query'))),
  );
  router.openapi(adminBillingReconciliationRunRoute, async (c) =>
    send(c, found(await store().reconciliationRun(c.req.valid('param').id))),
  );
  router.openapi(adminPlansRoute, async (c) => send(c, await store().plans()));
  router.openapi(adminPricesRoute, async (c) =>
    send(c, await store().prices(c.req.valid('query').history)),
  );
  router.openapi(adminEntitlementMatrixRoute, async (c) => send(c, await store().matrix()));
  router.openapi(adminTrialsRoute, async (c) =>
    send(c, await store().trials(audit(c), c.req.valid('query'))),
  );
  router.openapi(adminRevenueReportRoute, async (c) =>
    send(c, await store().revenue(c.req.valid('query'))),
  );
  router.openapi(adminOffersRoute, async (c) => send(c, await store().offers()));
  // A22 is deferred (OD-01): publishing is refused while `offers.enabled` is false, and it is.
  router.openapi(adminOfferPublishRoute, () => {
    throw new ProblemError('offers_disabled');
  });

  // P-0524: the A19 writes, each audited with the admin's reason.
  router.openapi(adminBillingWebhookReplayRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'billing.webhooks_replay', reason });
    return send(c, await writes().replayWebhook(context, c.req.valid('param').id));
  });
  router.openapi(adminBillingDriftResyncRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'billing.webhooks_replay', reason });
    const key = c.req.valid('header')['idempotency-key'];
    return send(c, await writes().resyncMember(context, c.req.valid('param').user_id, key));
  });
  router.openapi(adminBillingReconciliationExplainRoute, async (c) => {
    const { reason, note } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'billing.reconcile', reason });
    return send(c, await writes().explainReconciliation(context, c.req.valid('param').id, note));
  });

  // P-0875: A19's actions on a web subscription, handed to `billing.sync` (202).
  for (const [route, action] of [
    [adminSubscriptionCancelRoute, 'cancel'],
    [adminSubscriptionResumeRoute, 'resume'],
    [adminSubscriptionPauseRoute, 'pause'],
    [adminSubscriptionUnpauseRoute, 'unpause'],
  ] as const) {
    router.openapi(route, async (c) => {
      const { reason } = c.req.valid('json');
      const context = auditContextFrom(c, { permissionKey: 'billing.subscriptions', reason });
      const key = c.req.valid('header')['idempotency-key'];
      return c.json(
        await writes().requestSubscriptionAction(context, c.req.valid('param').id, action, key),
        202,
        { 'Cache-Control': 'no-store' },
      );
    });
  }
  router.openapi(adminSubscriptionChangeRoute, async (c) => {
    const { reason, plan } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'billing.subscriptions', reason });
    const key = c.req.valid('header')['idempotency-key'];
    return c.json(
      await writes().requestSubscriptionAction(
        context,
        c.req.valid('param').id,
        'change',
        key,
        plan,
      ),
      202,
      { 'Cache-Control': 'no-store' },
    );
  });

  // P-0528: A21 changes, asked for approval (202); the executors write on approval.
  router.openapi(adminPriceCreateRoute, async (c) => {
    const { reason, approver_id, ...change } = c.req.valid('json');
    return c.json(
      await requestApproval(
        c,
        approvals(),
        { action: PRICE_CREATE_ACTION, targetId: priceTarget(change), change },
        { reason, approver_id },
      ),
      202,
    );
  });
  router.openapi(adminPriceCloseRoute, async (c) => {
    const { reason, approver_id } = c.req.valid('json');
    return c.json(
      await requestApproval(
        c,
        approvals(),
        { action: PRICE_CLOSE_ACTION, targetId: c.req.valid('param').id, change: {} },
        { reason, approver_id },
      ),
      202,
    );
  });
  router.openapi(adminMatrixUpdateRoute, async (c) => {
    const { reason, approver_id, changes } = c.req.valid('json');
    return c.json(
      await requestApproval(
        c,
        approvals(),
        { action: MATRIX_UPDATE_ACTION, targetId: null, change: { changes } },
        { reason, approver_id },
      ),
      202,
    );
  });

  // P-0529: billing exports are asked for approval (202); the executor queues on approval.
  router.openapi(adminBillingExportRoute, async (c) => {
    const { reason, approver_id, ...change } = c.req.valid('json');
    return c.json(
      await requestApproval(
        c,
        approvals(),
        { action: BILLING_EXPORT_ACTION, targetId: null, change },
        { reason, approver_id },
      ),
      202,
    );
  });
  router.openapi(adminRevenueExportRoute, async (c) => {
    const { reason, ...request } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'analytics.export', reason });
    return c.json(exportItem(await writes().queueRevenueExport(context, request)), 202);
  });

  return router;
};
