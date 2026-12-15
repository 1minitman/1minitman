import type { Logger } from '../../platform/logger';
import type { WebhookIntake } from '../../platform/webhooks';
import { createRevenueCatWebhookVendor } from './infrastructure/revenuecat-webhook';

// MOD-10 billing on the API (MOD-10-API-03, P-0508; TRX-296). This task adds the RevenueCat webhook
// route; the events are processed by the worker's `billing.sync`.

export interface BillingEnv {
  APP_ENV: string;
  REVENUECAT_WEBHOOK_AUTH: string;
}

/**
 * Registers `/webhooks/revenuecat`. Without `REVENUECAT_WEBHOOK_AUTH` the route answers 503
 * (GAP-MOD10-25); the missing name is logged once at start outside local, never a value.
 */
export const registerBillingWebhooks = ({
  env,
  webhooks,
  logger,
}: {
  env: BillingEnv;
  webhooks: WebhookIntake;
  logger: Logger;
}): void => {
  webhooks.register(createRevenueCatWebhookVendor({ secret: env.REVENUECAT_WEBHOOK_AUTH }));
  if (!env.REVENUECAT_WEBHOOK_AUTH && env.APP_ENV !== 'local') {
    logger.warn('the RevenueCat webhook is off: its secret is not set', {
      missing: ['REVENUECAT_WEBHOOK_AUTH'],
    });
  }
};

export {
  createRevenueCatWebhookVendor,
  REVENUECAT_EVENT_TYPES,
} from './infrastructure/revenuecat-webhook';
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
