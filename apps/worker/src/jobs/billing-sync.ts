import { RedisClient } from 'bun';
import type { EntitlementSignalRedis } from '@1minitman/entitlements';
import {
  createFlutterwaveChargebacks,
  createFlutterwaveClient,
  createFlutterwaveRefunds,
  createFlutterwaveSubscriptionControl,
  createRevenueCatClient,
  createRevenueCatRefunds,
  type FlutterwaveChargebacks,
  type FlutterwaveClient,
  type FlutterwaveSubscriptionControl,
  type FlutterwaveEnvironment,
  type RevenueCatClient,
  type TrialIdentitySettings,
} from '@1minitman/billing';
import { syncRevenueCatEvents } from '../billing/revenuecat-sync';
import { createWorkerEntitlementSignal } from '../entitlements/signal';
import { defineJob } from '../platform/job';

/** The Redis the signal needs, closed when the run ends. */
export type SignalRedis = EntitlementSignalRedis & { close(): void };

/**
 * `billing.sync` (MOD-10-API-03, P-0508; plan §4.2; TRX-296; GAP-MOD10-26): every minute
 * (`worker_jobs.cron`, migration 0116), the RevenueCat events still `received`, each re-read from
 * RevenueCat and applied in one transaction; after each commit the member's `ent:` cache is
 * cleared and `entitlements.changed` published (P-0507's signal). Without
 * `REVENUECAT_SECRET_API_KEY` nothing is applied: the events wait. The Redis connection is opened
 * when a run starts and closed when it ends; without `REDIS_URL` (local runs only: production
 * requires it) the cached record rebuilds on its next read.
 */
export const createBillingSync = (options: {
  revenueCat: () => RevenueCatClient;
  redis: () => SignalRedis | null;
  /** The Flutterwave client and the environment this deployment accepts (P-0512). */
  flutterwave?: () => {
    flutterwave: FlutterwaveClient | null;
    deployment: FlutterwaveEnvironment;
    /** P-0522: re-activation for a suspension's resume. */
    subscriptionControl?: FlutterwaveSubscriptionControl | null;
  };
  /** The refund calls (P-0519). */
  refunds?: () => NonNullable<Parameters<typeof syncRevenueCatEvents>[0]['refunds']>;
  /** Flutterwave's chargebacks, for dispute decisions (P-0520). */
  chargebacks?: () => FlutterwaveChargebacks | null;
  /** The trial identity key's settings (P-0513, TRX-300 keyed). */
  trialIdentity?: () => TrialIdentitySettings;
}) =>
  defineJob({
    name: 'billing.sync',
    expireInSeconds: 240,
    async handle(_payload, { database, logger, signal }) {
      const redis = options.redis();
      const flutterwave = options.flutterwave?.() ?? {};
      try {
        const entitlements = redis ? createWorkerEntitlementSignal(redis, logger) : null;
        const outcome = await syncRevenueCatEvents(
          {
            database,
            revenueCat: options.revenueCat(),
            ...flutterwave,
            ...(options.refunds ? { refunds: options.refunds() } : {}),
            ...(options.chargebacks ? { chargebacks: options.chargebacks() } : {}),
            ...(options.trialIdentity ? { trialIdentity: options.trialIdentity() } : {}),
            logger,
            notify: (memberId) => entitlements?.changed(memberId) ?? Promise.resolve(),
          },
          signal ? { signal } : {},
        );
        if (outcome.waiting) {
          logger.warn('billing.sync is waiting: RevenueCat is not configured', {
            missing: ['REVENUECAT_SECRET_API_KEY'],
          });
        }
        logger.info('billing.sync finished', { ...outcome });
      } finally {
        redis?.close();
      }
    },
  });

/** The RevenueCat client from the process settings; an empty key makes every event wait. */
export const revenueCatFromProcess = (): RevenueCatClient =>
  createRevenueCatClient({ apiKey: process.env.REVENUECAT_SECRET_API_KEY?.trim() ?? '' });

/** From `REDIS_URL`, or null without it. */
export const signalRedisFromProcess = (): SignalRedis | null => {
  const url = process.env.REDIS_URL?.trim();
  return url ? new RedisClient(url) : null;
};

/**
 * Flutterwave from the process settings: an empty key makes its events wait. Production accepts
 * live payments only, every other environment sandbox ones (TRX-302).
 */
export const flutterwaveFromProcess = () => {
  const secretKey = process.env.FLUTTERWAVE_SECRET_KEY?.trim() ?? '';
  return {
    flutterwave: secretKey ? createFlutterwaveClient({ secretKey }) : null,
    subscriptionControl: secretKey ? createFlutterwaveSubscriptionControl({ secretKey }) : null,
    deployment: (process.env.APP_ENV === 'production'
      ? 'production'
      : 'sandbox') as FlutterwaveEnvironment,
  };
};

/** The refund calls from the process settings (P-0519): an empty key makes its refunds wait. */
export const refundsFromProcess = () => {
  const flutterwaveKey = process.env.FLUTTERWAVE_SECRET_KEY?.trim() ?? '';
  const revenueCatKey = process.env.REVENUECAT_SECRET_API_KEY?.trim() ?? '';
  return {
    flutterwaveRefunds: flutterwaveKey
      ? createFlutterwaveRefunds({ secretKey: flutterwaveKey })
      : null,
    revenueCatRefunds: revenueCatKey ? createRevenueCatRefunds({ apiKey: revenueCatKey }) : null,
  };
};

/** Flutterwave's chargebacks from the process settings (P-0520); null without the key. */
export const chargebacksFromProcess = (): FlutterwaveChargebacks | null => {
  const secretKey = process.env.FLUTTERWAVE_SECRET_KEY?.trim() ?? '';
  return secretKey ? createFlutterwaveChargebacks({ secretKey }) : null;
};

/**
 * TRIAL_IDENTITY_KEY and APP_ENV (P-0513). An unset APP_ENV counts as production, so a missing
 * setting never falls back to the unkeyed identity (GAP-MOD10-96 is for local and staging only).
 */
export const trialIdentityFromProcess = (): TrialIdentitySettings => ({
  secret: process.env.TRIAL_IDENTITY_KEY?.trim() ?? '',
  appEnv: process.env.APP_ENV?.trim() || 'production',
});

export const billingSync = createBillingSync({
  revenueCat: revenueCatFromProcess,
  redis: signalRedisFromProcess,
  flutterwave: flutterwaveFromProcess,
  refunds: refundsFromProcess,
  chargebacks: chargebacksFromProcess,
  trialIdentity: trialIdentityFromProcess,
});
