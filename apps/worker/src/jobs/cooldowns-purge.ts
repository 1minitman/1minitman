import { withWorkerTx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { defineJob, type RetentionOutput } from '../platform/job';

// MOD-07-WRK-01 (P-0435, TRX-239): `cooldowns.purge`, daily (MOD-07 plan §4.2). Deletes the pair
// cooldowns whose `until` has passed: the discovery query already ignores them, so this only keeps
// the table small. Each batch is its own short transaction; a rerun finds nothing to do.

export const COOLDOWNS_PURGE_JOB = 'cooldowns.purge';
export const COOLDOWNS_PURGE_BATCH = 1000;

export interface PurgeOptions {
  batchSize?: number;
  /** Tests only: limit the run to these members' cooldowns, as the suites share one database. */
  onlyUsers?: string[];
}

export const createCooldownsPurge = (options: PurgeOptions = {}) =>
  defineJob({
    name: COOLDOWNS_PURGE_JOB,
    async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
      const batchSize = options.batchSize ?? COOLDOWNS_PURGE_BATCH;
      const scope = options.onlyUsers ? sql`AND user_id IN (${onlyIn(options.onlyUsers)})` : sql``;
      let deleted = 0;
      for (;;) {
        if (signal?.aborted) break;
        const removed = await withWorkerTx(
          database,
          async (tx) =>
            (
              await tx.execute<{ user_id: string }>(sql`
              DELETE FROM pair_cooldowns
               WHERE (user_id, other_id, reason) IN (
                 SELECT user_id, other_id, reason FROM pair_cooldowns
                  WHERE until < now() ${scope} LIMIT ${batchSize})
              RETURNING user_id::text AS user_id`)
            ).length,
        );
        deleted += removed;
        if (removed < batchSize) break;
      }
      logger.info('pair cooldowns purged', { deleted });
      // P-1336 (GAP-MOD16-56).
      return { rows_affected: { pair_cooldowns: deleted } };
    },
  });

export const cooldownsPurge = createCooldownsPurge();

/** `$1::uuid, $2::uuid, …` for a test's member list; never empty (an empty list matches no one). */
const onlyIn = (ids: string[]): SQL =>
  ids.length === 0
    ? sql`NULL::uuid`
    : sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      );
