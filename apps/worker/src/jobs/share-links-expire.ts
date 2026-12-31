import { withWorkerTx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob, type RetentionOutput } from '../platform/job';

// MOD-13-WRK-04b (P-0770, TRX-545; MOD-13 plan §7 and rule 16; coordinator rulings of 22 Dec
// 2026): `share_links.expire`, hourly (cron from migration 0141). An LG5 share still live in the
// table is revoked once it is past its `expires_at` (24 h after the meet-up, 0172's trigger) or
// its meet-up was cancelled. `meetup_share_view()` (0142) already shows nothing for either, so a
// link answers 404 at read time; this makes the stored state say so too, as a share exposes a
// meet-up's place and time (defence in depth, coordinator). A revoked share keeps its first
// `revoked_at`. Nothing is sent and no row is deleted: `retention.purge` (`meetups.shares`)
// deletes rows 30 days after `expires_at`. Counts only; a rerun finds nothing.

export const SHARE_LINKS_EXPIRE_JOB = 'share_links.expire';
export const SHARE_LINKS_EXPIRE_BATCH = 1000;

export interface ShareLinksExpireOptions {
  batchSize?: number;
  /** Tests only: these shares and no others; the suites share one database. */
  onlyIds?: readonly string[];
}

export const createShareLinksExpire = (options: ShareLinksExpireOptions = {}) =>
  defineJob({
    name: SHARE_LINKS_EXPIRE_JOB,
    async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
      const batchSize = options.batchSize ?? SHARE_LINKS_EXPIRE_BATCH;
      const scope = options.onlyIds ? `{${options.onlyIds.join(',')}}` : null;
      let revoked = 0;
      for (;;) {
        if (signal?.aborted) break;
        const changed = await withWorkerTx(
          database,
          async (tx) =>
            (
              await tx.execute(sql`
                -- MATERIALIZED: the batch is taken once and exactly (the planner may not inline
                -- and re-run the locking subquery; #786's CI finding).
                WITH due AS MATERIALIZED (
                  SELECT s.id FROM meetup_shares s JOIN meetups m ON m.id = s.meetup_id
                   WHERE s.revoked_at IS NULL
                     AND (s.expires_at <= now() OR m.status = 'cancelled')
                     AND (${scope}::uuid[] IS NULL OR s.id = ANY (${scope}::uuid[]))
                   ORDER BY s.expires_at, s.id
                   LIMIT ${batchSize}
                     FOR UPDATE OF s SKIP LOCKED)
                UPDATE meetup_shares x SET revoked_at = now()
                  FROM due
                 WHERE x.id = due.id AND x.revoked_at IS NULL
                RETURNING 1`)
            ).length,
        );
        revoked += changed;
        if (changed < batchSize) break;
      }
      logger.info('share links revoked', { revoked });
      // P-1336 (GAP-MOD16-56): the share links expired (revoked); retention.purge deletes the rows.
      return { rows_affected: { meetup_shares: revoked } };
    },
  });

export const shareLinksExpire = createShareLinksExpire();
