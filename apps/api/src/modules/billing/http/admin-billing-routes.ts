import {
  adminBillingDriftRoute,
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
  adminTrialsRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import type { Bucket, ObjectStorage } from '../../../platform/storage';
import { auditContextFrom } from '../../admin-access';
import type { AdminBillingStore } from '../infrastructure/admin-billing-store';

// `/admin/v1` billing reads (MOD-10-API-10a, P-0523; [ADM A19], [ADM A21], [ADM A22], [ADM A23];
// TRX-311). Each route's guard holds its permission (A19 and A21 `billing.read`, A23
// `analytics.read`, A22 `offers.read` / `offers.publish`); answers are `no-store`. The reads are
// global (GAP-MOD10-76). Nothing here writes billing data.

export interface AdminBillingReadRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): every route answers 503 after its guard. */
  billing?: AdminBillingStore;
  /** The receipts bucket (P-0510); absent, a rendered receipt's link answers 503. */
  invoices?: { storage: ObjectStorage; bucket: Bucket };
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
  router.on('POST', '/offers/:id/publish', deps.guards.requireAdmin('offers.publish'));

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
    send(c, await store().subscriptions(c.req.valid('query'))),
  );
  router.openapi(adminBillingSubscriptionRoute, async (c) =>
    send(c, found(await store().subscription(audit(c), c.req.valid('param').id))),
  );
  router.openapi(adminBillingTransactionsRoute, async (c) =>
    send(c, await store().transactions(c.req.valid('query'))),
  );
  router.openapi(adminBillingTransactionRoute, async (c) =>
    send(c, found(await store().transaction(audit(c), c.req.valid('param').id))),
  );
  router.openapi(adminBillingPendingFulfilmentRoute, async (c) =>
    send(c, await store().pendingFulfilment(c.req.valid('query'))),
  );
  router.openapi(adminBillingInvoicesRoute, async (c) =>
    send(c, await store().invoices(c.req.valid('query'))),
  );
  router.openapi(adminBillingInvoicePdfRoute, async (c) => {
    const invoice = await store().invoiceKey(c.req.valid('param').id);
    if (invoice === 'not_found') throw new ProblemError('not_found');
    if (invoice.key === null) throw new ProblemError('not_rendered');
    if (!deps.invoices) throw new ProblemError('dependency_unavailable');
    const link = deps.invoices.storage.presignDownload(
      { bucket: deps.invoices.bucket, key: invoice.key },
      { responseContentType: 'application/pdf' },
    );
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
    send(c, await store().trials(c.req.valid('query'))),
  );
  router.openapi(adminRevenueReportRoute, async (c) =>
    send(c, await store().revenue(c.req.valid('query'))),
  );
  router.openapi(adminOffersRoute, async (c) => send(c, await store().offers()));
  // A22 is deferred (OD-01): publishing is refused while `offers.enabled` is false, and it is.
  router.openapi(adminOfferPublishRoute, () => {
    throw new ProblemError('offers_disabled');
  });

  return router;
};
