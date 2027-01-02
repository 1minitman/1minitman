import type { FlutterwaveClient, RevenueCatClient } from '@1minitman/billing';
import type { ObjectTarget } from '@1minitman/storage';
import { runBillingReconcile } from '../billing/billing-reconcile';
import { runBriefingRefresh } from '../billing/briefing-refresh';
import { runEntitlementsReconcile } from '../billing/entitlements-reconcile';
import { runBillingGrace, type GraceDeps } from '../billing/grace';
import { runBillingPeriodEnd } from '../billing/period-end';
import { runRenewalWatch } from '../billing/renewal-watch';
import { runDisputePacks } from '../billing/dispute-pack';
import { runInvoices, type InvoiceStorage } from '../billing/invoices';
import { runLapsePurge } from '../billing/lapse-purge';
import { loadEnv } from '../config/env';
import { evidenceTargetsOf, mediaStorageFromProcess } from '../media/settings';
import { exportStorageFromEnv } from '../exports/settings';
import { runTrialReminders } from '../billing/trial-reminder';
import { retryFailedWebhooks } from '../billing/webhooks-retry';
import { createWorkerEntitlementSignal } from '../entitlements/signal';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { defineJob, type RetentionOutput } from '../platform/job';
import {
  flutterwaveFromProcess,
  revenueCatFromProcess,
  signalRedisFromProcess,
  type SignalRedis,
} from './billing-sync';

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
            // P-1292 (ruling 9): the one alert for a web plan ended with no renewal.
            notifier: postgresFailureNotifier(database),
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

/**
 * `billing.period_end` (P-1285, TRX-1059; GAP-MOD10-52): a web cancel or downgrade ends at its
 * period end, every five minutes (migration 0350). The signal's Redis is opened and closed per
 * run, as `billing.grace`'s.
 */
export const createBillingPeriodEnd = (options: { redis: () => SignalRedis | null }) =>
  defineJob({
    name: 'billing.period_end',
    expireInSeconds: 240,
    async handle(_payload, { database, logger, signal }) {
      const redis = options.redis();
      try {
        const entitlements = redis ? createWorkerEntitlementSignal(redis, logger) : null;
        const outcome = await runBillingPeriodEnd(
          {
            database,
            logger,
            notify: (memberId) => entitlements?.changed(memberId) ?? Promise.resolve(),
          },
          signal ? { signal } : {},
        );
        logger.info('billing.period_end finished', { ...outcome });
      } finally {
        redis?.close();
      }
    },
  });

export const billingPeriodEnd = createBillingPeriodEnd({ redis: signalRedisFromProcess });

/**
 * `billing.renewal_watch` (P-1292, TRX-1066; GAP-MOD10-124): hourly (migration 0351), the backstop
 * for a web renewal whose webhook never came. It only reads Flutterwave and writes hand-offs that
 * `billing.sync` applies. Without the Flutterwave key it does nothing.
 */
export const createRenewalWatch = (options: {
  flutterwave: () => Parameters<typeof runRenewalWatch>[0]['flutterwave'];
}) =>
  defineJob({
    name: 'billing.renewal_watch',
    expireInSeconds: 1800,
    async handle(_payload, { database, logger }) {
      const outcome = await runRenewalWatch({
        database,
        flutterwave: options.flutterwave(),
        logger,
      });
      if (outcome === 'not_configured') {
        logger.warn('billing.renewal_watch skipped: Flutterwave is not configured');
        return;
      }
      logger.info('billing.renewal_watch finished', { ...outcome });
    },
  });

export const billingRenewalWatch = createRenewalWatch({
  flutterwave: () => flutterwaveFromProcess().flutterwave,
});

/** `billing.trial_reminder`: N16 once, in the 24 hours before a store trial's charge. */
export const createBillingTrialReminder = (
  options: {
    /**
     * Tests only (P-1462): these members' trials and no others, so a test never reminds a trial
     * another suite left on a shared database. Never set in production wiring.
     */
    onlyUsers?: readonly string[];
  } = {},
) =>
  defineJob({
    name: 'billing.trial_reminder',
    expireInSeconds: 600,
    async handle(_payload, { database, logger, signal }) {
      const outcome = await runTrialReminders(database, {
        ...(signal ? { signal } : {}),
        ...(options.onlyUsers ? { onlyUsers: options.onlyUsers } : {}),
      });
      logger.info('billing.trial_reminder finished', { ...outcome });
    },
  });

export const billingTrialReminder = createBillingTrialReminder();

/** `webhooks.retry`: failed billing webhook events back to `received` after their backoff. */
export const createWebhooksRetry = (
  options: {
    /**
     * Tests only (P-1462): these events and no others, so a test never requeues an event another
     * suite left on a shared database. Never set in production wiring.
     */
    onlyEvents?: readonly string[];
  } = {},
) =>
  defineJob({
    name: 'webhooks.retry',
    expireInSeconds: 50,
    async handle(_payload, { database, logger }) {
      const outcome = await retryFailedWebhooks(
        { database, notifier: postgresFailureNotifier(database) },
        options.onlyEvents ? { onlyEvents: options.onlyEvents } : {},
      );
      logger.info('webhooks.retry finished', { ...outcome });
    },
  });

export const webhooksRetry = createWebhooksRetry();

// MOD-10-WRK-02 (P-0526; plan §4.2, §8 row 13; TRX-313): `billing.reconcile`,
// `entitlements.reconcile`, `lapse.purge`, `briefing.refresh` and `invoices.render`, on the crons
// of migration 0113.

/** `billing.reconcile`: our ledger against each configured provider for the previous UTC day. */
export const createBillingReconcile = (options: {
  flutterwave: () => Pick<FlutterwaveClient, 'verifyByReference'> | null;
  revenueCat: () => Pick<RevenueCatClient, 'subscriber'> | null;
  productionOnly: boolean;
}) =>
  defineJob({
    name: 'billing.reconcile',
    expireInSeconds: 1800,
    async handle(_payload, { database, logger }) {
      const results = await runBillingReconcile({
        database,
        flutterwave: options.flutterwave(),
        revenueCat: options.revenueCat(),
        productionOnly: options.productionOnly,
        notifier: postgresFailureNotifier(database),
        logger,
      });
      const waiting = results.filter((r) => r.state === 'not_configured').map((r) => r.provider);
      if (waiting.length > 0) logger.warn('billing.reconcile skipped providers', { waiting });
      logger.info('billing.reconcile finished', {
        results: results.map((r) => `${r.provider}:${r.state}`),
      });
    },
  });

const productionOnly = (process.env.APP_ENV ?? 'local') === 'production';

export const billingReconcile = createBillingReconcile({
  flutterwave: () => flutterwaveFromProcess().flutterwave,
  revenueCat: () =>
    process.env.REVENUECAT_SECRET_API_KEY?.trim() ? revenueCatFromProcess() : null,
  productionOnly,
});

/** `entitlements.reconcile`: every drifted member's role repaired, with a provider re-read. */
export const createEntitlementsReconcile = (options: { redis: () => SignalRedis | null }) =>
  defineJob({
    name: 'entitlements.reconcile',
    expireInSeconds: 1800,
    async handle(_payload, { database, logger, signal }) {
      const redis = options.redis();
      try {
        const entitlements = redis ? createWorkerEntitlementSignal(redis, logger) : null;
        const outcome = await runEntitlementsReconcile(
          {
            database,
            logger,
            notify: (memberId) => entitlements?.changed(memberId) ?? Promise.resolve(),
          },
          signal ? { signal } : {},
        );
        if (outcome.drifted > 0) logger.warn('entitlements.reconcile found drift', { ...outcome });
        else logger.info('entitlements.reconcile finished', { ...outcome });
      } finally {
        redis?.close();
      }
    },
  });

export const entitlementsReconcile = createEntitlementsReconcile({ redis: signalRedisFromProcess });

/** `lapse.purge`: lapsed extras deleted after their hide, under the legal-hold check. */
export const lapsePurge = defineJob({
  name: 'lapse.purge',
  expireInSeconds: 1800,
  async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
    const outcome = await runLapsePurge(database, signal ? { signal } : {});
    logger.info('lapse.purge finished', { ...outcome });
    // P-1336 (GAP-MOD16-56): the lapsed slots deleted, each asset soft-deleted. The BL6 choices
    // it deletes (`choicesDeleted`) belong to no registry rule.
    return { rows_affected: { media_soft_deleted: outcome.deleted } };
  },
});

/** `briefing.refresh`: GD3 shown again to Gold members whose tick has expired. */
export const briefingRefresh = defineJob({
  name: 'briefing.refresh',
  expireInSeconds: 600,
  async handle(_payload, { database, logger }) {
    const outcome = await runBriefingRefresh(database);
    logger.info('briefing.refresh finished', { ...outcome });
  },
});

/** The invoice documents bucket from the process settings (the media token, P-0515). */
export const invoiceStorageFromProcess = (
  source: Record<string, string | undefined> = process.env,
): InvoiceStorage => {
  const env = loadEnv(source);
  if (!env.R2_BUCKET_INVOICES) return { ok: false, missing: ['R2_BUCKET_INVOICES'] };
  const storage = exportStorageFromEnv({ ...env, R2_BUCKET_EXPORTS: env.R2_BUCKET_INVOICES });
  return storage;
};

/**
 * P-1330: the evidence bucket a dispute's evidence pack is stored in (the evidence token; the media
 * `originals` until R2_BUCKET_EVIDENCE is set, P-1258), or null without storage settings.
 */
export const disputePackTargetFromProcess = (): ObjectTarget | null => {
  const storage = mediaStorageFromProcess();
  return storage.ok ? evidenceTargetsOf(storage).originals : null;
};

/**
 * `invoices.render`: numbers (off in production, GAP-MOD10-88), then PDFs; then (P-1330,
 * GAP-MOD10-81) the evidence pack PDF of each declined dispute.
 */
export const createInvoicesRender = (options: {
  storage: () => InvoiceStorage;
  appEnv: string;
  /** P-1330: the evidence bucket for dispute packs; absent or null, none is rendered. */
  disputePacks?: () => ObjectTarget | null;
  /**
   * Tests only (P-1462): these members' invoices and these disputes and no others, so a test never
   * renders what another suite left on a shared database. Never set in production wiring.
   */
  onlyUsers?: readonly string[];
  onlyDisputes?: readonly string[];
}) =>
  defineJob({
    name: 'invoices.render',
    expireInSeconds: 240,
    async handle(_payload, { database, logger, signal }) {
      const storage = options.storage();
      const outcome = await runInvoices(
        {
          database,
          storage,
          numbering: options.appEnv !== 'production',
          onRenderFailed: (invoiceId, error) =>
            logger.warn('invoices.render could not store a PDF', {
              invoice: invoiceId,
              error: error instanceof Error ? error.name : 'error',
            }),
        },
        {
          ...(signal ? { signal } : {}),
          ...(options.onlyUsers ? { onlyUsers: options.onlyUsers } : {}),
        },
      );
      if (!storage.ok)
        logger.warn('invoices.render is waiting for storage', { missing: storage.missing });
      const packs = await runDisputePacks(
        {
          database,
          target: options.disputePacks?.() ?? null,
          // The field names printed, never their values (the coordinator's P-1330 condition).
          onRendered: (disputeId, fields) =>
            logger.info('invoices.render stored a dispute evidence pack', {
              dispute: disputeId,
              fields,
            }),
          onRenderFailed: (disputeId, error) =>
            logger.warn('invoices.render could not store a dispute evidence pack', {
              dispute: disputeId,
              error: error instanceof Error ? error.name : 'error',
            }),
          // P-1356: one alert for a dispute that keeps failing.
          notifier: postgresFailureNotifier(database),
          logger,
        },
        {
          ...(signal ? { signal } : {}),
          ...(options.onlyDisputes ? { onlyDisputes: options.onlyDisputes } : {}),
        },
      );
      logger.info('invoices.render finished', {
        ...outcome,
        disputePacks: packs.rendered,
        disputePacksFailed: packs.failed,
      });
    },
  });

export const invoicesRender = createInvoicesRender({
  storage: invoiceStorageFromProcess,
  disputePacks: disputePackTargetFromProcess,
  appEnv: process.env.APP_ENV ?? 'local',
});
