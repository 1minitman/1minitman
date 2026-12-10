import type { Database } from '@1minitman/db';
import { defineJob } from '../platform/job';

/** Challenges closed per transaction; the job loops until none is left. */
export const DEVICE_EXPIRE_BATCH = 500;

export interface DeviceExpireOutcome {
  expired: number;
  batches: number;
}

/**
 * Marks `expired` every new-device challenge (L2/L3) that is still `pending`, was never
 * confirmed, and whose one-time code can no longer confirm it (TRX-131 (2)):
 *
 * - its code (`otp_challenges.expires_at`) has passed and was not consumed; or
 * - its code row is gone (`otp_challenge_id` NULL: the foreign key sets NULL when the code is
 *   removed), so nothing can confirm it.
 *
 * A confirmed challenge is never touched: its device is trusted and the PM6 "Was this you?"
 * answer stays open to the member. `answered_at` stays empty, as no one answered.
 *
 * Rows are claimed with `FOR UPDATE SKIP LOCKED` and the UPDATE re-checks `pending` and
 * `confirmed_at`, so a challenge being confirmed or answered at that moment is left alone, and a
 * second run changes nothing. Each batch is one short transaction.
 */
export const expireDeviceChallenges = async (
  database: Database,
  {
    batchSize = DEVICE_EXPIRE_BATCH,
    signal,
    onlyUsers,
  }: {
    batchSize?: number;
    signal?: AbortSignal;
    /** Tests only: consider these members' challenges and no others (the suites share a database). */
    onlyUsers?: readonly string[];
  } = {},
): Promise<DeviceExpireOutcome> => {
  const scope = onlyUsers ? [...onlyUsers] : null;
  let expired = 0;
  let batches = 0;
  for (;;) {
    if (signal?.aborted) break;
    const rows = await database.sql.begin(
      // MATERIALIZED: the batch is chosen once. As a plain subquery the planner may rescan it for
      // each joined row, and every rescan skips the rows already updated and takes the next ones.
      (tx) => tx<{ id: string }[]>`
        WITH due AS MATERIALIZED (
          SELECT n.id
            FROM new_device_challenges n
            LEFT JOIN otp_challenges o ON o.id = n.otp_challenge_id
           WHERE n.answer = 'pending' AND n.confirmed_at IS NULL
             AND (n.otp_challenge_id IS NULL
                  OR (o.expires_at <= now() AND o.consumed_at IS NULL))
             AND (${scope}::uuid[] IS NULL OR n.user_id = ANY(${scope}::uuid[]))
           ORDER BY n.created_at, n.id
           LIMIT ${batchSize}
           FOR UPDATE OF n SKIP LOCKED)
        UPDATE new_device_challenges c
           SET answer = 'expired'
          FROM due
         WHERE c.id = due.id AND c.answer = 'pending' AND c.confirmed_at IS NULL
        RETURNING c.id`,
    );
    if (rows.length === 0) break;
    expired += rows.length;
    batches += 1;
    if (rows.length < batchSize) break;
  }
  return { expired, batches };
};

/**
 * `auth.device_challenges.expire` (MOD-03-WRK-01; TRX-131 (2), GAP-MOD03-05): hourly, a pending
 * new-device challenge whose code expired unconfirmed becomes `expired`. Schedule:
 * `worker_jobs.cron` (migration 0018).
 */
export const authDeviceChallengesExpire = defineJob({
  name: 'auth.device_challenges.expire',
  async handle(_payload, { database, logger, signal }) {
    const outcome = await expireDeviceChallenges(database, signal ? { signal } : {});
    logger.info('device challenges expired', {
      expired: outcome.expired,
      batches: outcome.batches,
    });
  },
});
