import { withWorkerTx, type Database } from '@1minitman/db';
import { getObjectBytes, putObject, sha256Hex } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { readWholeSetting } from '../config/settings';
import { PlaceholderProviderError } from '../media/placeholders';
import type { MediaProviders } from '../media/ports';
import type { MediaStorage } from '../media/settings';
import type { FailureNotifier } from '../platform/failure-notifier';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';

/*
 * `cms.media.process` (MOD-15-WRK-01b, P-0857; TRX-631; [WEB §6.5]; GAP-MOD15-14; coordinator
 * rulings of 23 Dec 2026). Every minute (cron from migration 0255) it takes up to `BATCH` library
 * items that passed the API's complete check (`ready`) and are not processed yet, oldest first:
 *
 * - an image or illustration is read from quarantine and re-encoded through the MOD-04 transcoder
 *   port (`cms_image`: metadata stripped, the website's widths); each rendition goes to the
 *   variants bucket under `cms/{id}/{name}` and is listed in `renditions`. The publish validator
 *   refuses an image or illustration until then (422 `media_unprocessed`).
 * - a video or document has its file signature checked again (MP4 `ftyp`, PDF `%PDF`); nothing is
 *   re-encoded.
 *
 * Until the owner chooses the media provider (GAP-MOD04-04) the transcoder is the PLACEHOLDER,
 * which refuses to run in production: there an image stays unprocessed and does not publish.
 * A failure records a short code in `last_error` (never a file name), counts an attempt and waits
 * 5, then 20 minutes; after the third it gives up and raises one `job.failed` alert. An admin
 * re-queues it (`POST /admin/v1/cms/media/{id}/reprocess`). With no storage configured the job
 * does nothing and counts nothing. Copying renditions to the website's CDN is MOD-15-OPS-01's.
 *
 * P-1053 (TRX-829): before anything else the file is hashed again and must be the one the API's
 * complete check recorded (`media_library.sha256`), as `privacy_evidence.process` does: a file
 * replaced in quarantine since, or an item with no recorded hash, is `hash_mismatch` and, like a
 * wrong signature, is never retried.
 */

export const CMS_MEDIA_PROCESS_JOB = 'cms.media.process';
/** Items taken per run. */
export const BATCH = 10;
/** Attempts before the job gives up on an item (0255's CHECK allows 0 to 3). */
export const MAX_ATTEMPTS = 3;
/** The wait after the first and the second failure. */
export const BACKOFF_MINUTES = [5, 20] as const;
/** P-1008 (TRX-784): the two waits as keys, read when each run starts (migration 0290). */
export const BACKOFF_SETTINGS = {
  first: { key: 'cms.media.retry_first_minutes', fallback: BACKOFF_MINUTES[0], min: 1, max: 1440 },
  second: {
    key: 'cms.media.retry_second_minutes',
    fallback: BACKOFF_MINUTES[1],
    min: 1,
    max: 1440,
  },
} as const;

/** Why an attempt failed: `media_library.last_error` (0255's CHECK: lower case and `_`). */
export type ProcessError =
  | 'object_missing'
  | 'hash_mismatch'
  | 'signature_mismatch'
  | 'provider_unavailable'
  | 'transcode_failed'
  | 'storage_failed';

interface Item {
  id: string;
  kind: string;
  mime_type: string;
  storage_key: string;
  /** The SHA-256 (hex) the API's complete check recorded; null when none was. */
  sha256: string | null;
  processing_attempts: number;
}

/** The kinds re-encoded into renditions; the others only have their signature checked. */
const RENDERED = new Set(['image', 'illustration']);

/** A file's first bytes as each accepted non-image type has them (P-0769's upload check). */
export const signatureMatches = (mime: string, bytes: Uint8Array): boolean => {
  const ascii = (from: number, text: string) =>
    [...text].every((ch, i) => bytes[from + i] === ch.charCodeAt(0));
  if (mime === 'application/pdf') return ascii(0, '%PDF');
  if (mime === 'video/mp4') return bytes.length >= 12 && ascii(4, 'ftyp');
  return false;
};

/** Where a rendition of a library item is stored in the variants bucket. */
export const cmsRenditionKey = (id: string, name: string) => `cms/${id}/${name}`;

class Failed extends Error {
  constructor(readonly code: ProcessError) {
    super(code);
  }
}

export interface CmsMediaProcessDeps {
  storage: () => MediaStorage;
  providers: () => MediaProviders;
  notifier: (database: Database) => FailureNotifier;
  /** Tests only: take these items and no other (the database is shared). */
  onlyIds?: readonly string[];
}

/** Processes one item; the renditions and dimensions to record, or throws `Failed`. */
const processOne = async (
  item: Item,
  storage: Extract<MediaStorage, { ok: true }>['targets'],
  providers: MediaProviders,
  signal?: AbortSignal,
) => {
  const options = signal ? { signal } : {};
  let bytes: Uint8Array | null;
  try {
    bytes = await getObjectBytes(storage.quarantine, item.storage_key, options);
  } catch {
    throw new Failed('storage_failed');
  }
  if (!bytes) throw new Failed('object_missing');
  if (item.sha256 === null || sha256Hex(bytes) !== item.sha256) throw new Failed('hash_mismatch');
  if (!RENDERED.has(item.kind)) {
    if (!signatureMatches(item.mime_type, bytes)) throw new Failed('signature_mismatch');
    return { renditions: [], width: null, height: null };
  }
  let result;
  try {
    result = await providers.transcoder.process({ kind: 'cms_image', mime: item.mime_type, bytes });
  } catch (error) {
    throw new Failed(
      error instanceof PlaceholderProviderError ? 'provider_unavailable' : 'transcode_failed',
    );
  }
  if (result.renditions.length === 0) throw new Failed('transcode_failed');
  const renditions = [];
  for (const rendition of result.renditions) {
    try {
      await putObject(
        storage.variants,
        cmsRenditionKey(item.id, rendition.name),
        {
          file: new Blob([rendition.bytes], { type: rendition.mime }),
          sha256: sha256Hex(rendition.bytes),
          contentType: rendition.mime,
        },
        options,
      );
    } catch {
      throw new Failed('storage_failed');
    }
    renditions.push({
      key: cmsRenditionKey(item.id, rendition.name),
      mime: rendition.mime,
      bytes: rendition.bytes.length,
    });
  }
  return { renditions, width: result.width, height: result.height };
};

export const createCmsMediaProcess = (deps: CmsMediaProcessDeps) => {
  const scope = deps.onlyIds ? `{${deps.onlyIds.join(',')}}` : null;
  return defineJob({
    name: CMS_MEDIA_PROCESS_JOB,
    async handle(_payload, { database, logger, signal }) {
      const storage = deps.storage();
      if (!storage.ok) {
        logger.warn('cms.media.process skipped: not configured', { missing: storage.missing });
        return;
      }
      const firstWait = await readWholeSetting(database, BACKOFF_SETTINGS.first);
      const secondWait = await readWholeSetting(database, BACKOFF_SETTINGS.second);
      // Each item is claimed (an attempt counted, the next attempt pushed back) before the file
      // is read, so a worker that dies mid-item never makes another retry at once.
      const items = await withWorkerTx(
        database,
        async (tx) =>
          (await tx.execute(sql`
          WITH due AS MATERIALIZED (
            SELECT id FROM media_library
             WHERE status = 'ready' AND processed_at IS NULL AND archived_at IS NULL
               AND processing_attempts < ${MAX_ATTEMPTS}
               AND (next_attempt_at IS NULL OR next_attempt_at <= now())
               AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
             ORDER BY created_at, id
             LIMIT ${BATCH}
               FOR UPDATE SKIP LOCKED)
          UPDATE media_library m
             SET processing_attempts = m.processing_attempts + 1,
                 next_attempt_at = now() + make_interval(mins => CASE m.processing_attempts
                   WHEN 0 THEN ${firstWait}::int ELSE ${secondWait}::int END)
            FROM due WHERE m.id = due.id
          RETURNING m.id::text AS id, m.kind, m.mime_type, m.storage_key, m.sha256,
                    m.processing_attempts`)) as unknown as Item[],
      );
      const providers = deps.providers();
      let processed = 0;
      for (const item of items) {
        try {
          const done = await processOne(item, storage.targets, providers, signal);
          await database.db.execute(sql`
            UPDATE media_library
               SET processed_at = now(), last_error = NULL, next_attempt_at = NULL,
                   renditions = ${JSON.stringify(done.renditions)}::jsonb,
                   width = coalesce(${done.width}::smallint, width),
                   height = coalesce(${done.height}::smallint, height)
             WHERE id = ${item.id}::uuid`);
          processed += 1;
        } catch (error) {
          if (!(error instanceof Failed)) throw error;
          await failed(database, deps, logger, item, error.code);
        }
      }
      if (items.length > 0) logger.info('cms media processed', { taken: items.length, processed });
    },
  });
};

/** Records a failed attempt; at the last one, gives up and alerts once. */
const failed = async (
  database: Database,
  deps: CmsMediaProcessDeps,
  logger: Logger,
  item: Item,
  code: ProcessError,
) => {
  // A file that is not what it claims, or not the file that was checked, never becomes so: no retry.
  const last =
    code === 'signature_mismatch' ||
    code === 'hash_mismatch' ||
    item.processing_attempts >= MAX_ATTEMPTS;
  await database.db.execute(sql`
    UPDATE media_library
       SET last_error = ${code},
           processing_attempts = ${last ? MAX_ATTEMPTS : item.processing_attempts},
           next_attempt_at = ${last ? null : sql`next_attempt_at`}
     WHERE id = ${item.id}::uuid`);
  logger.warn('cms media not processed', { media_id: item.id, error: code, gave_up: last });
  if (last) {
    // One alert per give-up: an item given up is never taken again until an admin re-queues it,
    // and a later give-up (after a re-queue) is a new alert, so the time is part of the id.
    await deps.notifier(database).jobFailed({
      job: CMS_MEDIA_PROCESS_JOB,
      jobId: `${item.id}@${new Date().toISOString()}`,
      reason: 'run_failed',
    });
  }
};
