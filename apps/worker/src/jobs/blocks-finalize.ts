import { finalizeBlock, withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { conversationClosedFrames } from '../realtime/closed-frames';
import {
  memberEventsFromEnv,
  type MemberEvents,
  type MemberFrame,
} from '../realtime/member-events';
import { pairCancelledFrames } from '../realtime/meetup-frames';

/** Blocks finalized per transaction. */
export const BLOCKS_FINALIZE_BATCH_SIZE = 100;
/** Batches per run at most: the next run, a minute later, takes the rest. */
export const BLOCKS_FINALIZE_MAX_BATCHES = 50;

export interface BlocksFinalizeOptions {
  logger: Logger;
  now?: Date;
  events?: MemberEvents | null;
  /** Tests only: touch these blocks alone (the database is shared in CI). */
  onlyIds?: readonly string[];
  batchSize?: number;
}

/**
 * `blocks.finalize` (MOD-09-WRK-02, P-0497; TRX-004, TRX-286; closes GAP-MOD09-32): every live
 * block past its undo window and not yet finalized gets its irreversible effects through
 * finalize_block() (migrations 0099, 0106; the only place they happen): the pair's active match
 * blocked and its open conversations closed `blocked`. A batch per transaction, each block locked
 * with SKIP LOCKED, so two runs never take the same block; finalize_block() sets finalized_at, so
 * a run that stops halfway is finished by the next. After the commit each closed conversation is
 * announced: the blocker is told `blocked`, the member blocked only `unmatched` (closedFrames). A
 * failed publish is logged and never fails the run.
 */
export const finalizeBlocks = async (
  database: Database,
  options: BlocksFinalizeOptions,
): Promise<{ finalized: number; closed: number }> => {
  const at = (options.now ?? new Date()).toISOString();
  const size = options.batchSize ?? BLOCKS_FINALIZE_BATCH_SIZE;
  const scope = options.onlyIds
    ? sql`AND id = ANY(${`{${options.onlyIds.join(',')}}`}::uuid[])`
    : sql``;
  let finalized = 0;
  let closed = 0;
  for (let batch = 0; batch < BLOCKS_FINALIZE_MAX_BATCHES; batch += 1) {
    const frames: MemberFrame[] = [];
    const taken = await withWorkerTx(database, async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM blocks
         WHERE unblocked_at IS NULL AND finalized_at IS NULL AND undo_until <= ${at}::timestamptz
               ${scope}
         ORDER BY undo_until, id LIMIT ${size} FOR UPDATE SKIP LOCKED`);
      for (const row of rows) {
        const done = await finalizeBlock(tx, row.id);
        if (done.blockerId === null || done.blockedId === null) continue;
        finalized += 1;
        closed += done.closed;
        const [userA, userB] = [done.blockerId, done.blockedId].sort();
        for (const conversationId of done.conversationIds) {
          frames.push(
            ...conversationClosedFrames(
              conversationId,
              { userA: userA!, userB: userB! },
              'blocked',
              done.blockerId,
            ),
          );
        }
        // P-1367: the pair's dates the finalize cancelled, to whoever can still read each (its
        // creator; never the other member of the blocked pair).
        frames.push(...(await pairCancelledFrames(tx, done.blockerId, done.blockedId)));
      }
      return rows.length;
    });
    // After the commit: the closes are written; a frame that fails is the client's to refetch.
    if (options.events && frames.length > 0) {
      const failed = await options.events.publish(frames);
      if (failed > 0) options.logger.warn('block close frames not published', { failed });
    }
    if (taken < size) break;
  }
  return { finalized, closed };
};

/** `blocks.finalize`: every minute (`worker_jobs.cron`, migration 0106). */
export const createBlocksFinalize = (deps: {
  events: () => MemberEvents | null;
  /** Tests only: run options such as `onlyIds` (the database is shared in CI). */
  run?: Pick<BlocksFinalizeOptions, 'onlyIds' | 'now' | 'batchSize'>;
}) =>
  defineJob({
    name: 'blocks.finalize',
    async handle(_payload, { database, logger }) {
      const events = deps.events();
      try {
        const outcome = await finalizeBlocks(database, { ...deps.run, logger, events });
        logger.info('block finalize run', { ...outcome });
      } finally {
        events?.close();
      }
    },
  });

export const blocksFinalize = createBlocksFinalize({
  events: () => memberEventsFromEnv(process.env),
});
