import { RedisClient } from 'bun';
import type { EntitlementSignalRedis } from '@1minitman/entitlements';
import { createRevenueCatClient, type RevenueCatClient } from '@1minitman/billing';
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
}) =>
  defineJob({
    name: 'billing.sync',
    expireInSeconds: 240,
    async handle(_payload, { database, logger, signal }) {
      const redis = options.redis();
      try {
        const entitlements = redis ? createWorkerEntitlementSignal(redis, logger) : null;
        const outcome = await syncRevenueCatEvents(
          {
            database,
            revenueCat: options.revenueCat(),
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

export const billingSync = createBillingSync({
  revenueCat: revenueCatFromProcess,
  redis: signalRedisFromProcess,
});
