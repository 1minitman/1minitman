import { withWorkerTx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';

// MOD-15-WRK-02a (P-0766, TRX-541; [WEB W5] closed beta): `beta_invites.expire`, hourly (cron
// from migration 0225). An invite still `sent` past its `expires_at` becomes `expired`, so the
// console and the redemption read say what the row means. Nothing is sent. A redeemed or revoked
// invite is never touched. The rows themselves are kept: no rule deletes them yet
// (GAP-MOD15-26). Counts only; a rerun finds nothing.

export const BETA_INVITES_EXPIRE_JOB = 'beta_invites.expire';
export const BETA_INVITES_EXPIRE_BATCH = 1000;

export interface BetaInvitesExpireOptions {
  batchSize?: number;
  /** Tests only: these invites and no others; the suites share one database. */
  onlyIds?: readonly string[];
}

export const createBetaInvitesExpire = (options: BetaInvitesExpireOptions = {}) =>
  defineJob({
    name: BETA_INVITES_EXPIRE_JOB,
    async handle(_payload, { database, logger, signal }) {
      const batchSize = options.batchSize ?? BETA_INVITES_EXPIRE_BATCH;
      const scope = options.onlyIds ? `{${options.onlyIds.join(',')}}` : null;
      let expired = 0;
      for (;;) {
        if (signal?.aborted) break;
        const changed = await withWorkerTx(
          database,
          async (tx) =>
            (
              await tx.execute(sql`
                UPDATE beta_invites SET status = 'expired'
                 WHERE id IN (
                   SELECT id FROM beta_invites
                    WHERE status = 'sent' AND expires_at <= now()
                      AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
                    ORDER BY expires_at, id
                    LIMIT ${batchSize}
                      FOR UPDATE SKIP LOCKED)
                   AND status = 'sent'
                RETURNING 1`)
            ).length,
        );
        expired += changed;
        if (changed < batchSize) break;
      }
      logger.info('beta invites expired', { expired });
    },
  });

export const betaInvitesExpire = createBetaInvitesExpire();
