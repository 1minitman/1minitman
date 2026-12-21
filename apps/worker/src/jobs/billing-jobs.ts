import { runBillingGrace, type GraceDeps } from '../billing/grace';
import { runTrialReminders } from '../billing/trial-reminder';
import { retryFailedWebhooks } from '../billing/webhooks-retry';
import { createWorkerEntitlementSignal } from '../entitlements/signal';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { defineJob } from '../platform/job';
import { signalRedisFromProcess, type SignalRedis } from './billing-sync';

// MOD-10-WRK-01 (P-0521; plan §4.2; TRX-309): `billing.grace`, `billing.trial_reminder` and
// `webhooks.retry`, on the crons of migration 0113 (`5 * * * *`, `10 * * * *`, every minute).

/**
 * `billing.grace`: N15 on days 1, 4 and 6, and the end of grace. The Redis for the signal is opened
 * when a run starts and closed when it ends; without `REDIS_URL` (local only) the cached record
 * rebuilds on its next read. The lapse port is a no-op: BL6's choices and defaults are applied in
 * the database on the plan drop (migration 0232, P-0820; GAP-MOD10-66 closed).
 */
export const createBillingGrace = (options: {
  redis: () => SignalRedis | null;
  afterLapse?: GraceDeps['afterLapse'];
}) =>
  defineJob({
    name: 'billing.grace',
    expireInSeconds: 600,
    async handle(_payload, { database, logger, signal }) {
      const redis = options.redis();
      try {
        const entitlements = redis ? createWorkerEntitlementSignal(redis, logger) : null;
        const outcome = await runBillingGrace(
          {
            database,
            logger,
            notify: (memberId) => entitlements?.changed(memberId) ?? Promise.resolve(),
            afterLapse: options.afterLapse ?? (() => Promise.resolve()),
          },
          signal ? { signal } : {},
        );
        logger.info('billing.grace finished', { ...outcome });
      } finally {
        redis?.close();
      }
    },
  });

export const billingGrace = createBillingGrace({ redis: signalRedisFromProcess });

/** `billing.trial_reminder`: N16 once, in the 24 hours before a store trial's charge. */
export const billingTrialReminder = defineJob({
  name: 'billing.trial_reminder',
  expireInSeconds: 600,
  async handle(_payload, { database, logger, signal }) {
    const outcome = await runTrialReminders(database, signal ? { signal } : {});
    logger.info('billing.trial_reminder finished', { ...outcome });
  },
});

/** `webhooks.retry`: failed billing webhook events back to `received` after their backoff. */
export const webhooksRetry = defineJob({
  name: 'webhooks.retry',
  expireInSeconds: 50,
  async handle(_payload, { database, logger }) {
    const outcome = await retryFailedWebhooks({
      database,
      notifier: postgresFailureNotifier(database),
    });
    logger.info('webhooks.retry finished', { ...outcome });
  },
});
