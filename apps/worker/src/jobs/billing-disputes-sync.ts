import type { FlutterwaveChargebacks } from '@1minitman/billing';
import { syncDisputes } from '../billing/disputes-sync';
import { defineJob } from '../platform/job';
import { chargebacksFromProcess } from './billing-sync';

/**
 * `billing.disputes_sync` (MOD-10-API-08b, P-0520; ADM A20): Flutterwave's chargebacks copied into
 * `disputes` every hour (`worker_jobs.cron`, migration 0125), with the admin alerts for unmatched
 * and nearly due ones. Without `FLUTTERWAVE_SECRET_KEY` the run lists nothing; the due alerts
 * still go out.
 */
export const createBillingDisputesSync = (options: {
  chargebacks: () => FlutterwaveChargebacks | null;
}) =>
  defineJob({
    name: 'billing.disputes_sync',
    expireInSeconds: 600,
    async handle(_payload, { database, logger, signal }) {
      const chargebacks = options.chargebacks();
      if (!chargebacks) {
        logger.warn('billing.disputes_sync is waiting: Flutterwave is not configured', {
          missing: ['FLUTTERWAVE_SECRET_KEY'],
        });
      }
      const outcome = await syncDisputes(
        { database, chargebacks, logger },
        signal ? { signal } : {},
      );
      logger.info('billing.disputes_sync finished', { ...outcome });
    },
  });

export const billingDisputesSync = createBillingDisputesSync({
  chargebacks: chargebacksFromProcess,
});
