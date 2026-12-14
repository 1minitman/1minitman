import {
  enqueueNotification,
  spotlightConfig,
  spotlightEligibleSql,
  spotlightLiveKey,
  withWorkerTx,
  type Database,
  type SpotlightConfig,
} from '@1minitman/db';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';

/** Turns started per transaction. */
export const START_BATCH_SIZE = 200;

/** The Redis commands the live sets need (Bun's `RedisClient` has them). */
export interface SpotlightRedis {
  send(command: string, args: string[]): Promise<unknown>;
  close(): void;
}

export interface StartOptions {
  logger: Logger;
  now?: Date;
  /** Null without `REDIS_URL`: the database stays the record (`idx_spotlight_live`). */
  redis?: SpotlightRedis | null;
  /** Tests only: touch these turns alone (the database is shared in CI). */
  onlyIds?: readonly string[];
}

export interface StartOutcome {
  off: SpotlightConfig['off'];
  started: number;
  skipped: number;
  ended: number;
}

type Turn = { id: string; user_id: string; city_id: number | null; ends_at: string };

const epoch = (at: string | Date) => Math.floor(new Date(at).getTime() / 1000);

/**
 * Keeps each touched city's live set equal to its live turns (agreed with MOD-07-API-02): adds the
 * started members (score = `ends_at`), removes the ended ones and anything past its end, and lets
 * the key expire when the city's last live turn ends. A Redis failure is logged: the deck falls back
 * to the database.
 */
const syncLiveSets = async (
  database: Database,
  redis: SpotlightRedis,
  started: Turn[],
  ended: Turn[],
  now: Date,
  logger: Logger,
): Promise<void> => {
  const cities = new Set([...started, ...ended].map((t) => t.city_id));
  try {
    for (const t of started) {
      await redis.send('ZADD', [spotlightLiveKey(t.city_id), String(epoch(t.ends_at)), t.user_id]);
    }
    for (const t of ended) await redis.send('ZREM', [spotlightLiveKey(t.city_id), t.user_id]);
    for (const city of cities) {
      const key = spotlightLiveKey(city);
      await redis.send('ZREMRANGEBYSCORE', [key, '-inf', String(epoch(now))]);
      const [last] = await withWorkerTx(database, (tx) =>
        tx.execute<{ ends_at: string | null }>(sql`
          SELECT max(ends_at)::text AS ends_at FROM spotlight_rotations
           WHERE status = 'live' AND city_id IS NOT DISTINCT FROM ${city}`),
      );
      if (last?.ends_at) await redis.send('EXPIREAT', [key, String(epoch(last.ends_at))]);
    }
  } catch (error) {
    logger.warn('spotlight live set not updated', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
};

/**
 * `spotlight.start` (plan §6, rule 23; TRX-240), each step guarded by the turn's current status so an
 * admin's skip or cancel (MOD-07-API-08) always wins:
 * - live turns past `ends_at` become `done` (even while Spotlight is off);
 * - scheduled turns that ended without starting become `skipped`;
 * - while Spotlight runs, each due scheduled turn goes `live` if its member is still eligible, with
 *   N09 once (`spotlight:<turn>`), `push_sent_at` and the week's `spotlight_turns` counter, and is
 *   `skipped` if not.
 */
export const startSpotlight = async (
  database: Database,
  options: StartOptions,
): Promise<StartOutcome> => {
  const now = options.now ?? new Date();
  const at = now.toISOString();
  const scope = options.onlyIds
    ? sql`AND r.id = ANY(${`{${options.onlyIds.join(',')}}`}::uuid[])`
    : sql``;
  const ended = await withWorkerTx(database, (tx) =>
    tx.execute<Turn>(sql`
      UPDATE spotlight_rotations r SET status = 'done'
       WHERE r.status = 'live' AND r.ends_at <= ${at}::timestamptz ${scope}
      RETURNING r.id::text AS id, r.user_id::text AS user_id, r.city_id, r.ends_at::text AS ends_at`),
  );
  const missed = await withWorkerTx(database, (tx) =>
    tx.execute<{ id: string }>(sql`
      UPDATE spotlight_rotations r SET status = 'skipped'
       WHERE r.status = 'scheduled' AND r.ends_at <= ${at}::timestamptz ${scope}
      RETURNING r.id`),
  );
  const config = await withWorkerTx(database, spotlightConfig);
  const outcome: StartOutcome = {
    off: config.off,
    started: 0,
    skipped: missed.length,
    ended: ended.length,
  };
  const started: Turn[] = [];
  if (config.off) {
    options.logger.info('spotlight is off: no turn started', { reason: config.off });
  } else {
    for (;;) {
      const batch = await withWorkerTx(database, async (tx) => {
        const due = await tx.execute<Turn & { eligible: boolean; week_start: string }>(sql`
          SELECT r.id::text AS id, r.user_id::text AS user_id, r.city_id,
                 r.ends_at::text AS ends_at, r.week_start::text AS week_start,
                 EXISTS (SELECT 1 FROM users u WHERE u.id = r.user_id AND ${spotlightEligibleSql('u')})
                   AS eligible
            FROM spotlight_rotations r
           WHERE r.status = 'scheduled' AND r.starts_at <= ${at}::timestamptz
             AND r.ends_at > ${at}::timestamptz ${scope}
           ORDER BY r.starts_at, r.position, r.id
           LIMIT ${START_BATCH_SIZE}
             FOR UPDATE OF r SKIP LOCKED`);
        for (const turn of due) {
          if (!turn.eligible) {
            await tx.execute(sql`
              UPDATE spotlight_rotations SET status = 'skipped'
               WHERE id = ${turn.id}::uuid AND status = 'scheduled'`);
            outcome.skipped += 1;
            continue;
          }
          await tx.execute(sql`
            UPDATE spotlight_rotations SET status = 'live', push_sent_at = ${at}::timestamptz
             WHERE id = ${turn.id}::uuid AND status = 'scheduled'`);
          await enqueueNotification(tx, {
            templateCode: 'N09',
            recipient: { kind: 'member', userId: turn.user_id },
            params: {},
            dedupeKey: `spotlight:${turn.id}`,
          });
          await tx.execute(sql`
            INSERT INTO usage_counters (user_id, metric, period_start, period_kind, count)
            VALUES (${turn.user_id}::uuid, 'spotlight_turns', ${turn.week_start}::date, 'week', 1)
            ON CONFLICT (user_id, metric, period_start)
              DO UPDATE SET count = usage_counters.count + 1, updated_at = now()`);
          started.push(turn);
          outcome.started += 1;
        }
        return due.length;
      });
      if (batch < START_BATCH_SIZE) break;
    }
  }
  if (options.redis && (started.length > 0 || ended.length > 0)) {
    await syncLiveSets(database, options.redis, started, ended, now, options.logger);
  }
  return outcome;
};

/** From `REDIS_URL`, or null without it (local runs): the live sets are then not written. */
export const spotlightRedisFromEnv = (
  env: Record<string, string | undefined>,
  connect: (url: string) => SpotlightRedis = (url) => new RedisClient(url),
): SpotlightRedis | null => {
  const url = env.REDIS_URL?.trim();
  return url ? connect(url) : null;
};

/** `spotlight.start`: every minute (`worker_jobs.cron`, migration 0070). */
export const createSpotlightStart = (deps: {
  redis: () => SpotlightRedis | null;
  /** Tests only: run options such as `onlyIds` (the database is shared in CI). */
  run?: Pick<StartOptions, 'onlyIds' | 'now'>;
}) =>
  defineJob({
    name: 'spotlight.start',
    async handle(_payload, { database, logger }) {
      const redis = deps.redis();
      try {
        const outcome = await startSpotlight(database, { ...deps.run, logger, redis });
        logger.info('spotlight start run', { ...outcome });
      } finally {
        redis?.close();
      }
    },
  });

export const spotlightStart = createSpotlightStart({
  redis: () => spotlightRedisFromEnv(process.env),
});
