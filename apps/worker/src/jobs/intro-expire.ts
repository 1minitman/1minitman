import {
  claimExpiredIntroAnnouncement,
  endLiveIntro,
  expireIntroSession,
  withWorkerTx,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import {
  memberEventsFromEnv,
  type MemberEvents,
  type MemberFrame,
} from '../realtime/member-events';

/** Sessions handled per transaction. */
export const INTRO_EXPIRE_BATCH_SIZE = 200;
/** The seeded `intro.decision_window_hours`, used when the key has no usable value. */
export const DEFAULT_DECISION_WINDOW_HOURS = 24;

export interface IntroExpireOptions {
  logger: Logger;
  now?: Date;
  events?: MemberEvents | null;
  /** Tests only: touch these sessions alone (the database is shared in CI). */
  onlyIds?: readonly string[];
  /** Sessions per transaction; `INTRO_EXPIRE_BATCH_SIZE` by default. */
  batchSize?: number;
}

export interface IntroExpireOutcome {
  ended: number;
  expired: number;
  lapsed: number;
  /** Sessions expired elsewhere (unmatch, a block; 0081) announced by this run (TRX-256). */
  announced: number;
}

const decisionWindowHours = async (tx: Tx): Promise<number> => {
  const [row] = await tx.execute<{ value: unknown }>(sql`
    SELECT value FROM remote_config WHERE key = 'intro.decision_window_hours'`);
  const hours = row?.value;
  return Number.isInteger(hours) && (hours as number) >= 1
    ? (hours as number)
    : DEFAULT_DECISION_WINDOW_HOURS;
};

/** Runs `step` over the due sessions `due` selects, a batch per transaction, until none is left. */
const sweep = async (
  database: Database,
  due: (tx: Tx) => Promise<{ id: string }[]>,
  step: (tx: Tx, id: string) => Promise<MemberFrame[] | null>,
  frames: MemberFrame[],
  batchSize: number,
): Promise<number> => {
  let done = 0;
  for (;;) {
    const batch = await withWorkerTx(database, async (tx) => {
      const rows = await due(tx);
      for (const row of rows) {
        const out = await step(tx, row.id);
        if (out) {
          frames.push(...out);
          done += 1;
        }
      }
      return rows.length;
    });
    if (batch < batchSize) return done;
  }
};

const decidedFrames = (e: { sessionId: string; matchId: string; userA: string; userB: string }) =>
  [e.userA, e.userB].map((userId) => ({
    userId,
    type: 'intro.decided',
    data: { intro_session_id: e.sessionId, match_id: e.matchId, outcome: 'expired' },
  }));

/**
 * `intro.expire` (plan §6; TRX-242; GAP-MOD08-05), each change guarded by the session's state:
 * - a live, timed intro whose timer ran out is `ended` ("time up"), with `decide_by` set, and both
 *   members get `intro.ended`;
 * - an intro still waiting past `expires_at` (`intro.window_hours`) expires, and so does an `ended`
 *   one whose `decide_by` passed with one or no decision: the session and match end
 *   `intro_expired` with no cooldown, and both members get `intro.decided` with outcome `expired`;
 * - an intro expired anywhere else (`unmatch()`, the block trigger; 0081) and not yet announced
 *   gets the same `intro.decided` frame to both members, once (`decided_announced_at`, 0083;
 *   TRX-256). The expiries above set that column in the same write.
 * Frames go out after the writes commit; a failed publish is logged and never fails the run.
 */
export const expireIntros = async (
  database: Database,
  options: IntroExpireOptions,
): Promise<IntroExpireOutcome> => {
  const at = (options.now ?? new Date()).toISOString();
  const scope = options.onlyIds
    ? sql`AND id = ANY(${`{${options.onlyIds.join(',')}}`}::uuid[])`
    : sql``;
  const batchSize = options.batchSize ?? INTRO_EXPIRE_BATCH_SIZE;
  const hours = await withWorkerTx(database, decisionWindowHours);
  const frames: MemberFrame[] = [];
  const pick = (where: ReturnType<typeof sql>) => (tx: Tx) =>
    tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM intro_sessions WHERE ${where} ${scope}
       ORDER BY id LIMIT ${batchSize} FOR UPDATE SKIP LOCKED`);
  const ended = await sweep(
    database,
    pick(sql`status = 'live' AND NOT untimed AND ends_at <= ${at}::timestamptz`),
    async (tx, id) => {
      const e = await endLiveIntro(tx, id, hours);
      return e
        ? [e.userA, e.userB].map((userId) => ({
            userId,
            type: 'intro.ended',
            data: {
              intro_session_id: e.sessionId,
              match_id: e.matchId,
              ended_at: e.endedAt,
              decide_by: e.decideBy,
            },
          }))
        : null;
    },
    frames,
    batchSize,
  );
  const expire = async (tx: Tx, id: string) => {
    const e = await expireIntroSession(tx, id);
    return e ? decidedFrames(e) : null;
  };
  const expired = await sweep(
    database,
    pick(sql`status = 'waiting' AND expires_at <= ${at}::timestamptz`),
    expire,
    frames,
    batchSize,
  );
  const lapsed = await sweep(
    database,
    pick(sql`status = 'ended' AND decide_by <= ${at}::timestamptz`),
    expire,
    frames,
    batchSize,
  );
  const announced = await sweep(
    database,
    pick(sql`status = 'expired' AND decided_announced_at IS NULL`),
    async (tx, id) => {
      const e = await claimExpiredIntroAnnouncement(tx, id);
      return e ? decidedFrames(e) : null;
    },
    frames,
    batchSize,
  );
  if (options.events && frames.length > 0) {
    const failed = await options.events.publish(frames);
    if (failed > 0) options.logger.warn('intro frames not published', { failed });
  }
  return { ended, expired, lapsed, announced };
};

/** `intro.expire`: every 5 minutes (`worker_jobs.cron`, migration 0072). */
export const createIntroExpire = (deps: {
  events: () => MemberEvents | null;
  /** Tests only: run options such as `onlyIds` (the database is shared in CI). */
  run?: Pick<IntroExpireOptions, 'onlyIds' | 'now'>;
}) =>
  defineJob({
    name: 'intro.expire',
    async handle(_payload, { database, logger }) {
      const events = deps.events();
      try {
        const outcome = await expireIntros(database, { ...deps.run, logger, events });
        logger.info('intro expiry run', { ...outcome });
      } finally {
        events?.close();
      }
    },
  });

export const introExpire = createIntroExpire({ events: () => memberEventsFromEnv(process.env) });
