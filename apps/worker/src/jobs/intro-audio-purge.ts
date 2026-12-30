import type { Database, QuerySql } from '@1minitman/db';
import { variantKeys } from '../media/purge';
import { MEDIA_BUCKETS, type MediaObjectStore, type MediaStorage } from '../media/storage';
import { defineJob, type RetentionOutput } from '../platform/job';

// `intro.audio.purge` (MOD-08-WRK-02, P-0473; TRX-269): daily (baseline worker_jobs). Intro
// messages not kept, past delete_after and not held go, and a voice note's media asset and its
// object with them. Each batch is one transaction: `claim_intro_purge()` (migration 0094) locks
// the rows with FOR UPDATE SKIP LOCKED, the objects are deleted through the media storage port
// while the locks are held, then `finish_intro_purge()` deletes the rows. A failed object delete
// rolls the batch back; a commit that fails after the objects went leaves the rows for the next
// run, where deleting a missing object succeeds. Logs counts only: no id, key, body or transcript.
// P-1054 (TRX-830, M3): the asset's renditions in the variants bucket (`media.process` writes the
// `review` one) are deleted with its upload; they are read from the assets the claim locked.

/** Rows per transaction: small, so the locks are not held across many storage calls. */
export const INTRO_PURGE_BATCH = 25;
/** Batches per run at most; the next day carries on. */
export const INTRO_PURGE_MAX_BATCHES = 40;

export interface IntroPurgeOutcome {
  messages: number;
  media: number;
  objects: number;
  /** Held rows passed over, counted up to one batch per call. */
  held: number;
  batches: number;
}

type Claimed = { o_ids: string[]; o_storage_keys: string[]; o_held: number };
type Finished = { o_messages: number; o_media: number };
type TxSql = QuerySql;

/** One batch inside the caller's transaction. Exported so a test can fail the commit after it. */
export const purgeIntroBatch = async (
  tx: TxSql,
  store: MediaObjectStore,
  batchSize: number,
  signal?: AbortSignal,
) => {
  const [claim] = await tx<Claimed[]>`SELECT * FROM claim_intro_purge(${batchSize}::int)`;
  const { o_ids: ids, o_storage_keys: keys, o_held: held } = claim!;
  const options = signal ? { signal } : {};
  let objects = 0;
  for (const key of keys) {
    for (const bucket of MEDIA_BUCKETS) {
      await store.delete(bucket, key, options);
      objects += 1;
    }
  }
  if (keys.length > 0) {
    // The claim locked these assets; their renditions go before finish_intro_purge deletes the rows.
    const rows = await tx<{ variants: unknown }[]>`
      SELECT variants FROM media_assets WHERE storage_key = ANY (${tx.array(keys)}::text[])`;
    for (const row of rows) {
      const variants: unknown =
        typeof row.variants === 'string' ? JSON.parse(row.variants) : row.variants;
      for (const key of variantKeys(variants)) {
        await store.delete('variants', key, options);
        objects += 1;
      }
    }
  }
  if (ids.length === 0) return { claimed: 0, messages: 0, media: 0, objects, held };
  const [done] = await tx<Finished[]>`SELECT * FROM finish_intro_purge(${tx.array(ids)}::uuid[])`;
  return { claimed: ids.length, messages: done!.o_messages, media: done!.o_media, objects, held };
};

export const purgeIntroAudio = async (
  database: Database,
  store: MediaObjectStore,
  {
    batchSize = INTRO_PURGE_BATCH,
    maxBatches = INTRO_PURGE_MAX_BATCHES,
    signal,
  }: { batchSize?: number; maxBatches?: number; signal?: AbortSignal } = {},
): Promise<IntroPurgeOutcome> => {
  const outcome: IntroPurgeOutcome = { messages: 0, media: 0, objects: 0, held: 0, batches: 0 };
  while (outcome.batches < maxBatches && !signal?.aborted) {
    const batch = await database.sql.begin((tx) => purgeIntroBatch(tx, store, batchSize, signal));
    outcome.batches += 1;
    outcome.messages += batch.messages;
    outcome.media += batch.media;
    outcome.objects += batch.objects;
    outcome.held = Math.max(outcome.held, batch.held);
    if (batch.claimed < batchSize) break;
  }
  return outcome;
};

export interface IntroAudioPurgeDeps {
  /** Read at run time, so a worker without media settings still starts and runs its other jobs. */
  storage: () => MediaStorage;
  appEnv: string;
}

export const createIntroAudioPurge = (deps: IntroAudioPurgeDeps) =>
  defineJob({
    name: 'intro.audio.purge',
    async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
      const storage = deps.storage();
      if (!storage.ok) {
        if (deps.appEnv === 'local') {
          logger.warn('intro.audio.purge skipped: not configured', { missing: storage.missing });
          // Nothing was purged (P-1336).
          return { rows_affected: {} };
        }
        throw new Error(`intro.audio.purge is not configured: set ${storage.missing.join(', ')}`);
      }
      const outcome = await purgeIntroAudio(database, storage.store, signal ? { signal } : {});
      logger.info('intro messages purged', {
        messages: outcome.messages,
        media: outcome.media,
        objects: outcome.objects,
        held: outcome.held,
        batches: outcome.batches,
      });
      // P-1336 (GAP-MOD16-56): the intro messages deleted (each voice note's media with it).
      return { rows_affected: { intro_voice_notes: outcome.messages } };
    },
  });
