import { expiredCheckinLocations, withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob, type RetentionOutput } from '../platform/job';

// `safety.location.purge` (MOD-13-WRK-04, P-0735, TRX-513; GAP-MOD13-26; 1MM-DB-06 §5 row 9), daily
// (catalogue: baseline row, cron from 0141). A safety check-in's coarse location is deleted 30 days
// after its meet-up: `last_coarse_location` becomes NULL, the check-in itself stays. The period and
// the holds (a legal hold on the member; an escalation of the check-in still being worked, whose
// evidence it is) are `@1minitman/db`'s `expiredCheckinLocations`, the same predicate A36's
// `checkin_locations_overdue` check counts with, so a run leaves that check at 0 except for rows
// it must keep.
//
// Rows are taken in batches, each in its own transaction, claimed with `FOR UPDATE SKIP LOCKED` in
// a MATERIALIZED CTE (as `approvals.expire`), so a check-in being written at that moment is left
// to the next run and two runs never take the same row. Each batch writes one system audit row
// with its count only: no member, no check-in, no place. Nothing is sent to anyone. A second run
// finds nothing.

export const SAFETY_LOCATION_PURGE_JOB = 'safety.location.purge';
export const LOCATION_PURGE_BATCH = 500;
export const LOCATION_PURGE_ACTION = 'safety.location.purge';
export const LOCATION_PURGE_TARGET = 'safety_checkins';

export interface LocationPurgeOutcome {
  cleared: number;
  batches: number;
}

export const purgeCheckinLocations = async (
  database: Database,
  {
    batchSize = LOCATION_PURGE_BATCH,
    signal,
    onlyIds,
  }: {
    batchSize?: number;
    signal?: AbortSignal;
    /** Tests only: these check-ins and no others, as the suites share one database. */
    onlyIds?: readonly string[];
  } = {},
): Promise<LocationPurgeOutcome> => {
  const only = onlyIds ? sql`AND c.id = ANY(${`{${onlyIds.join(',')}}`}::uuid[])` : sql``;
  let cleared = 0;
  let batches = 0;
  for (;;) {
    if (signal?.aborted) break;
    const count = await withWorkerTx(database, async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        WITH due AS MATERIALIZED (
          SELECT c.id FROM safety_checkins c
            JOIN ${expiredCheckinLocations()} AS expired ON expired.id = c.id
           WHERE true ${only}
           ORDER BY c.id
           LIMIT ${batchSize}
             FOR UPDATE OF c SKIP LOCKED)
        UPDATE safety_checkins s SET last_coarse_location = NULL
          FROM due
         WHERE s.id = due.id AND s.last_coarse_location IS NOT NULL
        RETURNING s.id::text AS id`);
      if (rows.length > 0) {
        await tx.execute(sql`
          INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, after)
          VALUES ('system', ${LOCATION_PURGE_ACTION}, ${LOCATION_PURGE_TARGET}, NULL,
                  jsonb_build_object('locations_cleared', ${rows.length}::int))`);
      }
      return rows.length;
    });
    // Only an empty batch ends the run: a short one can mean only that some rows were locked.
    if (count === 0) break;
    cleared += count;
    batches += 1;
  }
  return { cleared, batches };
};

/** `safety.location.purge`: every expired, unheld check-in location, deleted. */
export const safetyLocationPurge = defineJob({
  name: SAFETY_LOCATION_PURGE_JOB,
  async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
    const outcome = await purgeCheckinLocations(database, { signal });
    logger.info('check-in locations purged', {
      cleared: outcome.cleared,
      batches: outcome.batches,
    });
    // P-1336 (GAP-MOD16-56): the check-ins whose location was cleared.
    return { rows_affected: { checkin_location: outcome.cleared } };
  },
});
