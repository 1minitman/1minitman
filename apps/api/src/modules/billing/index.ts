import { createFlutterwaveClient } from '@1minitman/billing';
import type { Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import type { WebhookIntake } from '../../platform/webhooks';
import { createWebCheckout, type WebCheckout } from './application/web-checkout';
import { createFlutterwaveWebhookVendor } from './infrastructure/flutterwave-webhook';
import { createRevenueCatWebhookVendor } from './infrastructure/revenuecat-webhook';
import { postgresWebCheckoutStore } from './infrastructure/web-checkout-store';

// MOD-10 billing on the API: the RevenueCat and Flutterwave webhook routes (MOD-10-API-03, P-0508;
// MOD-10-API-04a, P-0512) and web checkout through Flutterwave (P-0512). Every event and payment is
// applied by the worker's `billing.sync`.

export interface BillingEnv {
  APP_ENV: string;
  REVENUECAT_WEBHOOK_AUTH: string;
  FLUTTERWAVE_WEBHOOK_HASH: string;
  FLUTTERWAVE_SECRET_KEY: string;
  BILLING_WEB_URL: string;
}

/**
 * Registers `/webhooks/revenuecat` and `/webhooks/flutterwave`. Without its secret a route answers
 * 503 (GAP-MOD10-25); the missing names are logged once at start outside local, never a value.
 */
export const registerBillingWebhooks = ({
  env,
  webhooks,
  logger,
}: {
  env: Pick<BillingEnv, 'APP_ENV' | 'REVENUECAT_WEBHOOK_AUTH' | 'FLUTTERWAVE_WEBHOOK_HASH'>;
  webhooks: WebhookIntake;
  logger: Logger;
}): void => {
  webhooks.register(createRevenueCatWebhookVendor({ secret: env.REVENUECAT_WEBHOOK_AUTH }));
  webhooks.register(createFlutterwaveWebhookVendor({ secret: env.FLUTTERWAVE_WEBHOOK_HASH }));
  if (!env.REVENUECAT_WEBHOOK_AUTH && env.APP_ENV !== 'local') {
    logger.warn('the RevenueCat webhook is off: its secret is not set', {
      missing: ['REVENUECAT_WEBHOOK_AUTH'],
    });
  }
  if (!env.FLUTTERWAVE_WEBHOOK_HASH && env.APP_ENV !== 'local') {
    logger.warn('the Flutterwave webhook is off: its secret is not set', {
      missing: ['FLUTTERWAVE_WEBHOOK_HASH'],
    });
  }
};

/**
 * Web checkout (P-0512). Without `FLUTTERWAVE_SECRET_KEY` or `BILLING_WEB_URL` its routes answer
 * 503; outside a web-app session (the principal's `clientKind`, P-0593) they answer 403.
 */
export const createWebCheckoutModule = ({
  database,
  env,
  flutterwaveTimeoutMs,
}: {
  database: Database;
  env: BillingEnv;
  /** Reads `vendors.flutterwave.timeout_ms` on every call (P-1005); the coded 10 s when absent. */
  flutterwaveTimeoutMs?: () => Promise<number>;
}): WebCheckout =>
  createWebCheckout({
    store: postgresWebCheckoutStore(database),
    flutterwave: () =>
      env.FLUTTERWAVE_SECRET_KEY
        ? createFlutterwaveClient({
            secretKey: env.FLUTTERWAVE_SECRET_KEY,
            ...(flutterwaveTimeoutMs ? { timeoutMs: flutterwaveTimeoutMs } : {}),
          })
        : null,
    webUrl: env.BILLING_WEB_URL || null,
  });

export {
  createRevenueCatWebhookVendor,
  REVENUECAT_EVENT_TYPES,
} from './infrastructure/revenuecat-webhook';
export {
  createWebCheckout,
  type WebCheckout,
  type WebCheckoutStore,
} from './application/web-checkout';
export {
  createFlutterwaveWebhookVendor,
  FLUTTERWAVE_EVENT_TYPES,
} from './infrastructure/flutterwave-webhook';
export { postgresWebCheckoutStore } from './infrastructure/web-checkout-store';
export { mountWebBillingRoutes, type WebBillingRoutesDeps } from './http/web-routes';
export {
  defaultAccessAction,
  postgresRefundReads,
  refundExecutor,
  registerBillingExecutors,
  type RefundReads,
} from './infrastructure/refunds';
export { postgresDisputeStore, type DisputeStore } from './infrastructure/disputes';
// P-0876 (TRX-651): A23 payouts, the CSV import and the list.
export { createPayouts, type Payouts } from './infrastructure/payouts';
export { mountPayoutsRoutes, type PayoutsRoutesDeps } from './http/payouts-routes';
export { mountAdminBillingRoutes, type AdminBillingRoutesDeps } from './http/admin-routes';
export {
  invoiceStorageFromEnv,
  type InvoiceStorage,
  type InvoiceStorageEnv,
} from './infrastructure/invoice-storage';
export { bannerOf, billedViaOf, type LiveSubscription } from './domain/banner';
export {
  createMemberBillingStore,
  historyList,
  type MemberBillingStore,
} from './infrastructure/member-billing-store';
export {
  mountMemberBillingRoutes,
  type MemberBillingRoutesDeps,
} from './http/member-billing-routes';

export {
  createAdminBillingStore,
  pendingCauseOf,
  type AdminBillingStore,
} from './infrastructure/admin-billing-store';
export {
  mountAdminBillingReadRoutes,
  type AdminBillingReadRoutesDeps,
} from './http/admin-billing-routes';
export {
  createAdminBillingWrites,
  resyncEventId,
  type AdminBillingWrites,
} from './infrastructure/admin-billing-writes';
export {
  matrixUpdateExecutor,
  priceCloseExecutor,
  priceCreateExecutor,
  READ_ONLY_MATRIX_KEYS,
  registerBillingChangeExecutors,
} from './infrastructure/billing-executors';
