import type { Database } from '@1minitman/db';
import { defineJob, type RetentionOutput } from '../platform/job';

// `messages.purge` (MOD-08-WRK-04, P-0457; TRX-268; GAP-MOD08-07, GAP-MOD08-31): hourly,
// destructive, never run on demand (worker_jobs, migration 0007). Each pass runs inside
// `purge_messages()` (migration 0093), which keeps every held message and claims rows with
// FOR UPDATE SKIP LOCKED. This job only loops it and logs counts: no id, body or preview.

/** Rows each pass takes per call. */
export const MESSAGES_PURGE_BATCH = 500;
/** Calls per run at most, so one run stays short; the next hour carries on. */
export const MESSAGES_PURGE_MAX_BATCHES = 40;

export interface MessagesPurgeOutcome {
  deleted: number;
  erased: number;
  /** Held rows passed over, counted up to one batch per call. */
  held: number;
  clientIds: number;
  failures: number;
  /** Passes off because their key is set to null (the two member-content passes, if an admin unsets them). */
  off: number;
  /** Deleted messages whose chat media pass b checked for release (migration 0340). */
  mediaChecked: number;
  batches: number;
}

type Row = {
  o_deleted: number;
  o_erased: number;
  o_held: number;
  o_client_ids: number;
  o_failures: number;
  o_off: number;
  o_media_checked: number;
};

export const purgeMessages = async (
  database: Database,
  {
    batchSize = MESSAGES_PURGE_BATCH,
    maxBatches = MESSAGES_PURGE_MAX_BATCHES,
    signal,
  }: { batchSize?: number; maxBatches?: number; signal?: AbortSignal } = {},
): Promise<MessagesPurgeOutcome> => {
  const outcome: MessagesPurgeOutcome = {
    deleted: 0,
    erased: 0,
    held: 0,
    clientIds: 0,
    failures: 0,
    off: 0,
    mediaChecked: 0,
    batches: 0,
  };
  while (outcome.batches < maxBatches && !signal?.aborted) {
    const [row] = await database.sql<Row[]>`SELECT * FROM purge_messages(${batchSize}::int)`;
    const r = row!;
    outcome.batches += 1;
    outcome.deleted += r.o_deleted;
    outcome.erased += r.o_erased;
    outcome.held = Math.max(outcome.held, r.o_held);
    outcome.clientIds += r.o_client_ids;
    outcome.failures += r.o_failures;
    outcome.off = r.o_off;
    outcome.mediaChecked += r.o_media_checked;
    // Every pass came back short: nothing more is due this run.
    if (
      r.o_deleted < batchSize &&
      r.o_erased < batchSize &&
      r.o_client_ids < batchSize &&
      r.o_failures < batchSize &&
      r.o_media_checked < batchSize
    ) {
      break;
    }
  }
  return outcome;
};

export const messagesPurge = defineJob({
  name: 'messages.purge',
  async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
    const outcome = await purgeMessages(database, signal ? { signal } : {});
    if (outcome.off > 0) {
      logger.info('messages purge: retention not configured for some passes', { off: outcome.off });
    }
    logger.info('messages purged', {
      deleted: outcome.deleted,
      erased: outcome.erased,
      held: outcome.held,
      client_ids: outcome.clientIds,
      failures: outcome.failures,
      media_checked: outcome.mediaChecked,
      batches: outcome.batches,
    });
    // P-1336 (GAP-MOD16-56): messages deleted plus deleted messages' bodies erased. The client id
    // count adds `message_client_ids` and `group_message_client_ids` together (pass c and c2 of
    // `purge_messages()`), so it cannot be split per rule: both are left out (unknown), not guessed.
    return { rows_affected: { messages: outcome.deleted + outcome.erased } };
  },
});
