import { RedisClient } from 'bun';
import { readVendorTimeoutSql } from '@1minitman/db';
import { createEntitlementSignal, type EntitlementSignalRedis } from '@1minitman/entitlements';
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
import {
  BillingEventLockUnavailableError,
  createBillingEventLock,
  type BillingEventLock,
} from '../billing/billing-event-lock';
import { defineJob } from '../platform/job';
import { postgresFailureNotifier } from '../platform/failure-notifier';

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
export interface VendorTimeouts {
  /** `vendors.revenuecat.timeout_ms`, read when the run starts (P-1005, TRX-781). */
  revenueCatMs: number;
  /** `vendors.flutterwave.timeout_ms`, the same. */
  flutterwaveMs: number;
}

/**
 * P-1039 (TRX-815): the entitlement signal of `billing.sync`. Unlike the other jobs' it rejects
 * on failure, so `billing.sync` retries it once, then logs it with the event's id and counts it
 * (`notifyFailed`): never dropped unseen.
 */
export const billingSyncSignal = (redis: EntitlementSignalRedis) =>
  createEntitlementSignal({
    redis,
    onError: (_member, error) => {
      throw error;
    },
  });

export const createBillingSync = (options: {
  /** Each client is built when a run starts, with the vendor timeouts read then (P-1005). */
  revenueCat: (timeouts?: VendorTimeouts) => RevenueCatClient;
  redis: () => SignalRedis | null;
  /** The Flutterwave client and the environment this deployment accepts (P-0512). */
  flutterwave?: (timeouts?: VendorTimeouts) => {
    flutterwave: FlutterwaveClient | null;
    deployment: FlutterwaveEnvironment;
    /** P-0522: re-activation for a suspension's resume. */
    subscriptionControl?: FlutterwaveSubscriptionControl | null;
  };
  /** The refund calls (P-0519). */
  refunds?: (
    timeouts?: VendorTimeouts,
  ) => NonNullable<Parameters<typeof syncRevenueCatEvents>[0]['refunds']>;
  /** Flutterwave's chargebacks, for dispute decisions (P-0520). */
  chargebacks?: (timeouts?: VendorTimeouts) => FlutterwaveChargebacks | null;
  /** The trial identity key's settings (P-0513, TRX-300 keyed). */
  trialIdentity?: () => TrialIdentitySettings;
  /**
   * P-1405 (TRX-1180): the run's event locks, on the queue login's direct host. Throws
   * BillingEventLockUnavailableError on a pooled URL: the run then refuses before any event.
   */
  eventLock?: () => BillingEventLock;
}) =>
  defineJob({
    name: 'billing.sync',
    expireInSeconds: 240,
    async handle(_payload, { database, logger, signal }) {
      // P-1405: no event is touched without its lock on a direct connection. A pooled URL stops
      // the job here (it fails and alerts); the events wait as `received` until the setting changes.
      let eventLock: BillingEventLock;
      try {
        eventLock = (options.eventLock ?? eventLockFromProcess)();
      } catch (error) {
        if (error instanceof BillingEventLockUnavailableError) {
          logger.error('billing.sync will not run: fix QUEUE_DATABASE_URL', {
            setting: 'QUEUE_DATABASE_URL',
            reason: error.reason,
          });
        }
        throw error;
      }
      // P-1005 (TRX-781): the vendor timeouts, read once when the run starts.
      const timeouts: VendorTimeouts = {
        revenueCatMs: await readVendorTimeoutSql(database.sql, 'vendors.revenuecat.timeout_ms'),
        flutterwaveMs: await readVendorTimeoutSql(database.sql, 'vendors.flutterwave.timeout_ms'),
      };
      const redis = options.redis();
      const flutterwave = options.flutterwave?.(timeouts) ?? {};
      try {
        const entitlements = redis ? billingSyncSignal(redis) : null;
        const outcome = await syncRevenueCatEvents(
          {
            database,
            eventLock,
            revenueCat: options.revenueCat(timeouts),
            ...flutterwave,
            ...(options.refunds ? { refunds: options.refunds(timeouts) } : {}),
            ...(options.chargebacks ? { chargebacks: options.chargebacks(timeouts) } : {}),
            ...(options.trialIdentity ? { trialIdentity: options.trialIdentity() } : {}),
            logger,
            notify: (memberId) => entitlements?.changed(memberId) ?? Promise.resolve(),
            // P-1329: one alert per member whose waiting credits could not be applied; P-1340
            // (TRX-1115): a failed or held refund's `job.failed`.
            notifier: postgresFailureNotifier(database),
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
        await eventLock.close();
      }
    },
  });

/** P-1405: the event locks on `QUEUE_DATABASE_URL` (the direct host; a pooled one is refused). */
export const eventLockFromProcess = (): BillingEventLock =>
  createBillingEventLock({
    url: process.env.QUEUE_DATABASE_URL?.trim() ?? '',
    applicationName: 'worker-billing-sync',
  });

/** The RevenueCat client from the process settings; an empty key makes every event wait. */
export const revenueCatFromProcess = (timeouts?: VendorTimeouts): RevenueCatClient =>
  createRevenueCatClient({
    apiKey: process.env.REVENUECAT_SECRET_API_KEY?.trim() ?? '',
    ...(timeouts ? { timeoutMs: timeouts.revenueCatMs } : {}),
  });

/** From `REDIS_URL`, or null without it. */
export const signalRedisFromProcess = (): SignalRedis | null => {
  const url = process.env.REDIS_URL?.trim();
  return url ? new RedisClient(url) : null;
};

/**
 * Flutterwave from the process settings: an empty key makes its events wait. Production accepts
 * live payments only, every other environment sandbox ones (TRX-302).
 */
export const flutterwaveFromProcess = (timeouts?: VendorTimeouts) => {
  const secretKey = process.env.FLUTTERWAVE_SECRET_KEY?.trim() ?? '';
  const timeout = timeouts ? { timeoutMs: timeouts.flutterwaveMs } : {};
  return {
    flutterwave: secretKey ? createFlutterwaveClient({ secretKey, ...timeout }) : null,
    subscriptionControl: secretKey
      ? createFlutterwaveSubscriptionControl({ secretKey, ...timeout })
      : null,
    deployment: (process.env.APP_ENV === 'production'
      ? 'production'
      : 'sandbox') as FlutterwaveEnvironment,
  };
};

/** The refund calls from the process settings (P-0519): an empty key makes its refunds wait. */
export const refundsFromProcess = (timeouts?: VendorTimeouts) => {
  const flutterwaveKey = process.env.FLUTTERWAVE_SECRET_KEY?.trim() ?? '';
  const revenueCatKey = process.env.REVENUECAT_SECRET_API_KEY?.trim() ?? '';
  return {
    flutterwaveRefunds: flutterwaveKey
      ? createFlutterwaveRefunds({
          secretKey: flutterwaveKey,
          ...(timeouts ? { timeoutMs: timeouts.flutterwaveMs } : {}),
        })
      : null,
    revenueCatRefunds: revenueCatKey
      ? createRevenueCatRefunds({
          apiKey: revenueCatKey,
          ...(timeouts ? { timeoutMs: timeouts.revenueCatMs } : {}),
        })
      : null,
  };
};

/** Flutterwave's chargebacks from the process settings (P-0520); null without the key. */
export const chargebacksFromProcess = (
  timeouts?: VendorTimeouts,
): FlutterwaveChargebacks | null => {
  const secretKey = process.env.FLUTTERWAVE_SECRET_KEY?.trim() ?? '';
  return secretKey
    ? createFlutterwaveChargebacks({
        secretKey,
        ...(timeouts ? { timeoutMs: timeouts.flutterwaveMs } : {}),
      })
    : null;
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
