import { documentProblem, type DocumentProblem } from '../media/document-check';
import { MEDIA_PROCESS_JOB, MediaProcessJobSchema } from '@1minitman/contracts';
import {
  recomputeProfileStrength,
  strengthPlanOfRole,
  withWorkerTx,
  type Database,
  type Tx,
} from '@1minitman/db';
import {
  deleteObject,
  getObjectBytes,
  headObject,
  putObject,
  sha256Hex,
  type ObjectTarget,
} from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { readWholeSetting } from '../config/settings';
import { BLURRED_FILE, BLURRED_RENDITION, blurredProblem } from '../media/blur';
import {
  decide,
  FACE_NO_MATCH_PURGE_DAYS,
  MODERATION_PURGE_DAYS,
  purgePlanOf,
  SCHEMA_CLIP_MAX_MS,
  SCHEMA_VOICE_MAX_MS,
  type Outcome,
} from '../media/decide';
import { PlaceholderProviderError } from '../media/placeholders';
import { stripByMime } from '../media/mp4-metadata';
import {
  PHOTO_SIZES,
  type CleanedKind,
  type MediaProviders,
  type ProcessedKind,
  type Rendition,
  type TranscodeResult,
} from '../media/ports';
import type { MediaStorage } from '../media/settings';
import { postgresFailureNotifier, type FailureNotifier } from '../platform/failure-notifier';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';

/*
 * `media.process` (MOD-04-WRK-01; MOD-04 plan §4.2, §4.3 rules 9–13; TRX-205). The API writes the
 * asset as `processing` when the upload is complete (MOD-04-API-04); the pipeline poller sends it
 * here as `{ media_id }`. One attempt: read the upload from quarantine, re-encode it (metadata
 * stripped), store the renditions, match the face, moderate, and record where it ends. An asset that
 * is no longer waiting for processing is left alone, so a repeat is a no-op.
 *
 * P-1053 (TRX-829): the upload is hashed again before anything reads it (the transcoder, the face
 * match, moderation) and must be the file `complete` checked, `media_assets.sha256`. A file that is
 * not (replaced in quarantine after the check, or no hash recorded) is refused as an invalid upload
 * is: deleted from quarantine, the asset `rejected` (labelled `integrity: hash_mismatch`) and its
 * slot removed. The log carries the asset's id only.
 *
 * P-1054 (TRX-830):
 * - M1: once the asset settles (active, rejected, or waiting for a person) the raw upload, EXIF and
 *   GPS intact, is deleted from quarantine and `raw_deleted_at` set; nothing reads it after this
 *   job (transcription reads the `review` rendition). A member under a legal hold keeps it. A
 *   delete that fails is left to the media part of retention.purge, which sweeps what is left.
 * - M2: a rejection is kept `media.moderation_purge_days` and a face that does not match
 *   `media.face_no_match_purge_days` (`purge_reason`, `purge_after`), then retention.purge deletes it.
 * - M4: each attempt is claimed before the file is read (`process_attempts`, `next_process_at`:
 *   `media.process.retry_minutes`, doubled each time), so a retry inside the wait does nothing;
 *   after `media.process.max_attempts` the asset turns `failed` with a short code
 *   (`process_error`), keeps its slot so the member sees it failed, is scheduled for the purge
 *   (`pipeline_failed`, `media.soft_delete_days`) and one `job.failed` alert is raised.
 * - M5: in production a clip or recording whose length was not measured is rejected
 *   (`duration_unknown`); elsewhere the placeholder cannot measure, so it passes with a warning.
 */

/** An asset the pipeline still has to process: `processing` with a pending face match or moderation. */
export const UNPROCESSED = sql`status = 'processing' AND deleted_at IS NULL
  AND (face_match = 'pending' OR moderation_status = 'pending')`;

interface AssetRow {
  id: string;
  user_id: string;
  kind: CleanedKind;
  mime_type: string;
  storage_key: string;
  /** `media_assets.sha256` as hex: the hash `complete` checked; null when none was recorded. */
  sha256: string | null;
  /** This attempt's number, counted when it was claimed (P-1054). */
  process_attempts: number;
}

/** P-1054 (TRX-830, M4): attempts before an upload is failed (migration 0318). */
export const MAX_ATTEMPTS_SETTING = {
  key: 'media.process.max_attempts',
  fallback: 3,
  min: 1,
  max: 10,
} as const;
/** P-1054 (M4): the wait after the first failed attempt, doubled after each (migration 0318). */
export const RETRY_MINUTES_SETTING = {
  key: 'media.process.retry_minutes',
  fallback: 5,
  min: 1,
  max: 1440,
} as const;
/**
 * P-1054 (M4): a failed upload is purged as soft-deleted media is (1MM-DB-06 §5: 30 days), on the
 * key `media/purge.ts` reads (`SOFT_DELETE_DAYS_KEY`; not imported, as purge.ts imports this file).
 */
const FAILED_PURGE_DAYS = {
  key: 'media.soft_delete_days',
  fallback: 30,
  min: 1,
  max: 3650,
} as const;

/** Why an attempt failed: `media_assets.process_error` (0318's CHECK: lower case and `_`). */
export type ProcessError =
  'object_missing' | 'provider_unavailable' | 'blurred_invalid' | 'process_failed';

/** The kinds this job handles; the poller sends no other (P-0804). */
export const PROCESSED_KIND_LIST = [
  'photo',
  'clip',
  'voice_prompt',
  'evidence',
  // P-0804: the messaging kinds (uploaded since P-0803, 0228).
  'voice_intro',
  'chat_voice',
  'chat_image',
] as const;
const PROCESSED_KINDS = new Set<string>(PROCESSED_KIND_LIST);

/** The kinds matched against the member's face template: profile photos and clips only. */
const FACE_MATCHED = new Set<string>(['photo', 'clip']);

/**
 * Claims one attempt (P-1054, M4): an asset still waiting, of a kind this job handles, under the
 * attempt cap and past its wait, has its attempt counted and the next one pushed back before
 * anything reads the file, so a queue retry inside the wait, or a worker that dies mid-attempt,
 * never makes another attempt at once. Null when there is nothing to do now.
 */
const claimAsset = async (
  database: Database,
  mediaId: string,
  maxAttempts: number,
  retryMinutes: number,
): Promise<AssetRow | null> => {
  const [row] = await withWorkerTx(database, (tx) =>
    tx.execute<Record<string, unknown>>(sql`
      UPDATE media_assets
         SET process_attempts = process_attempts + 1,
             next_process_at = now() + make_interval(
               mins => (${retryMinutes}::int * power(2, process_attempts))::int)
       WHERE id = ${mediaId}::uuid AND ${UNPROCESSED}
         AND kind::text = ANY (${`{${PROCESSED_KIND_LIST.join(',')}}`}::text[])
         AND process_attempts < ${maxAttempts}
         AND (next_process_at IS NULL OR next_process_at <= now())
      RETURNING id::text AS id, user_id::text AS user_id, kind::text AS kind, mime_type,
                storage_key, encode(sha256, 'hex') AS sha256, process_attempts`),
  );
  if (!row || !PROCESSED_KINDS.has(String(row.kind))) return null;
  return { ...(row as unknown as AssetRow), process_attempts: Number(row.process_attempts) };
};

/** The short code an attempt's failure is recorded under; never the message (it may name a key). */
export const processErrorOf = (error: unknown): ProcessError => {
  if (error instanceof PlaceholderProviderError) return 'provider_unavailable';
  if (error instanceof MissingUpload) return 'object_missing';
  if (error instanceof BlurredInvalid) return 'blurred_invalid';
  return 'process_failed';
};

/** The upload is not where it should be (quarantine, or originals for evidence). */
class MissingUpload extends Error {}
/** A photo's blurred rendition is missing or not small enough (P-0445). */
class BlurredInvalid extends Error {}

/**
 * Records a failed attempt (P-1054, M4). At the last one the asset, if it still waits, turns
 * `failed` with the code, keeps its slot (the member sees it failed and deletes or replaces it),
 * is scheduled for the purge (`pipeline_failed`) and one `job.failed` alert is raised. Answers
 * whether it gave up.
 */
const recordFailure = async (
  database: Database,
  notifier: FailureNotifier,
  logger: Logger,
  asset: AssetRow,
  maxAttempts: number,
  code: ProcessError,
): Promise<boolean> => {
  const last = asset.process_attempts >= maxAttempts;
  const failedDays = last ? await readWholeSetting(database, FAILED_PURGE_DAYS) : 0;
  const gaveUp = await withWorkerTx(database, async (tx) => {
    const rows = await tx.execute(sql`
      UPDATE media_assets
         SET process_error = ${code},
             status = ${last ? sql`'failed'::media_status_t` : sql`status`},
             next_process_at = ${last ? null : sql`next_process_at`},
             purge_reason = ${last ? 'pipeline_failed' : sql`purge_reason`},
             purge_after = ${last ? sql`now() + make_interval(days => ${failedDays}::int)` : sql`purge_after`}
       WHERE id = ${asset.id}::uuid AND ${UNPROCESSED}
      RETURNING id`);
    if (!last || rows.length === 0) return false;
    await recomputeProfileStrength(tx, asset.user_id, await strengthPlanOfRole(tx, asset.user_id));
    return true;
  });
  logger.warn('media not processed', {
    media_id: asset.id,
    error: code,
    attempt: asset.process_attempts,
    gave_up: gaveUp,
  });
  if (gaveUp) {
    // One alert per give-up; the time is part of the id, so a later give-up is a new alert.
    await notifier.jobFailed({
      job: MEDIA_PROCESS_JOB,
      jobId: `${asset.id}@${new Date().toISOString()}`,
      reason: 'run_failed',
    });
  }
  return gaveUp;
};

/**
 * Deletes the raw upload from quarantine once the asset no longer needs it (P-1054, M1) and marks
 * it (`raw_deleted_at`). A member under a legal hold keeps it (coordinator ruling 2). Answers
 * whether it was deleted.
 */
export const releaseRawUpload = async (
  database: Database,
  quarantine: ObjectTarget,
  asset: { id: string; storage_key: string },
  signal?: AbortSignal,
): Promise<boolean> => {
  const [due] = await withWorkerTx(database, (tx) =>
    tx.execute(sql`
      SELECT 1 FROM media_assets m
       WHERE m.id = ${asset.id}::uuid AND m.raw_deleted_at IS NULL
         AND NOT has_legal_hold('user', m.user_id)`),
  );
  if (!due) return false;
  await deleteObject(quarantine, asset.storage_key, signal ? { signal } : {});
  await withWorkerTx(database, (tx) =>
    tx.execute(sql`
      UPDATE media_assets SET raw_deleted_at = now()
       WHERE id = ${asset.id}::uuid AND raw_deleted_at IS NULL`),
  );
  return true;
};

/** A live face template exists for the member (`face_templates`, not deleted). */
export const hasLiveTemplate = async (database: Database, userId: string): Promise<boolean> => {
  const [row] = await withWorkerTx(database, (tx) =>
    tx.execute<{ held: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM face_templates WHERE user_id = ${userId}::uuid AND deleted_at IS NULL)
             AS held`),
  );
  return row?.held === true;
};

const configSeconds = async (tx: Tx, key: string, fallback: number): Promise<number> => {
  const [row] = await tx.execute<{ value: unknown }>(
    sql`SELECT value FROM remote_config WHERE key = ${key}`,
  );
  const value = Number(row?.value);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/**
 * The duration to store: the schema refuses a clip above 30 s and a recording above 20 s, so a
 * longer one (rejected for it, rule 13) is stored without a duration.
 */
export const storableDuration = (kind: ProcessedKind, durationMs: number | null): number | null => {
  if (durationMs === null) return null;
  if (kind === 'clip' && durationMs > SCHEMA_CLIP_MAX_MS) return null;
  if ((kind === 'voice_prompt' || kind === 'voice_intro') && durationMs > SCHEMA_VOICE_MAX_MS)
    return null;
  return durationMs;
};

/** The `variants` entry of the rendition the face matcher and moderator look at. */
export const REVIEW_RENDITION = 'review';

/** The variants bucket key of a rendition: the owner's folder, then the asset's. */
export const renditionKey = (userId: string, mediaId: string, name: string) =>
  `u/${userId}/${mediaId}/${name}`;

/** Stores a rendition; answers its SHA-256 (hex), recorded with it in `variants` (P-1054). */
const storeRendition = async (
  target: ObjectTarget,
  key: string,
  rendition: Rendition,
  signal?: AbortSignal,
): Promise<string> => {
  const file = new Blob([rendition.bytes], { type: rendition.mime });
  const sha256 = sha256Hex(rendition.bytes);
  await putObject(
    target,
    key,
    { file, sha256, contentType: rendition.mime },
    signal ? { signal } : {},
  );
  return sha256;
};

/** The label a refused upload carries in `moderation_labels` (P-1053). */
export const HASH_MISMATCH_LABEL = { integrity: 'hash_mismatch' } as const;

/** The bytes are the file `complete` checked: their SHA-256 is the recorded one (P-1053). */
export const matchesRecordedHash = (bytes: Uint8Array, recorded: string | null): boolean =>
  recorded !== null && sha256Hex(bytes) === recorded;

/**
 * P-1481 (TRX-1256, GAP-MOD04-47): the label of a clip or recording whose container cannot be read
 * whole, so its location and device metadata cannot be removed: refused, never stored as it is.
 */
export const UNREADABLE_CONTAINER_LABEL = { integrity: 'unreadable_container' } as const;

/**
 * Refuses an upload whose bytes are not the file `complete` checked (P-1053): the quarantine object
 * is deleted (it is not the member's verified file), then, if the asset still waits, it turns
 * `rejected` with {@link HASH_MISMATCH_LABEL}, loses its slot and the profile strength is
 * recomputed, as for a rejected upload. Answers whether this attempt rejected it.
 */
export const refuseMismatch = (
  database: Database,
  quarantine: ObjectTarget,
  asset: { id: string; user_id: string; storage_key: string },
  signal?: AbortSignal,
): Promise<boolean> => refuseUpload(database, quarantine, asset, HASH_MISMATCH_LABEL, signal);

/** The refusal of {@link refuseMismatch}, under any integrity label (P-1481: an unreadable container). */
export const refuseUpload = async (
  database: Database,
  quarantine: ObjectTarget,
  asset: { id: string; user_id: string; storage_key: string },
  label: Record<string, string>,
  signal?: AbortSignal,
): Promise<boolean> => {
  await deleteObject(quarantine, asset.storage_key, signal ? { signal } : {});
  // P-1054 (M1, M2): the quarantine object is gone, and the rejection is purged as others are.
  const days = await readWholeSetting(database, MODERATION_PURGE_DAYS);
  return withWorkerTx(database, async (tx) => {
    const rejected = await tx.execute(sql`
      UPDATE media_assets
         SET status = 'rejected',
             moderation_labels = moderation_labels || ${JSON.stringify(label)}::jsonb,
             raw_deleted_at = now(), purge_reason = 'pipeline_rejected',
             purge_after = now() + make_interval(days => ${days}::int)
       WHERE id = ${asset.id}::uuid AND ${UNPROCESSED}
      RETURNING id`);
    if (rejected.length === 0) return false;
    await tx.execute(sql`DELETE FROM profile_media WHERE media_id = ${asset.id}::uuid`);
    await recomputeProfileStrength(tx, asset.user_id, await strengthPlanOfRole(tx, asset.user_id));
    return true;
  });
};

/**
 * Evidence (an ID for an age check, an appeal's screenshot; P-0503, TRX-292, GAP-MOD09-61): the
 * upload is cleaned (metadata stripped), the clean copy stored in `originals` at its
 * `storage_key`, and the raw upload deleted from quarantine before the asset turns `active`, so
 * no raw ID outlives the step. No face match and no automated moderation: a human opens it under
 * `age_checks.view_document` or the appeal's evidence permission. A retry that finds the raw upload
 * gone but the clean copy stored only finishes the status change.
 */
/**
 * How evidence was settled (P-1053 and P-1055, merged in #1024): the recorded hash is checked
 * first, so only the bytes `complete` verified are examined; then the document check.
 */
export type EvidenceOutcome =
  | { outcome: 'evidence' }
  | { outcome: 'hash_mismatch' }
  | { outcome: 'unreadable_container' }
  | { outcome: 'evidence_refused'; problem: DocumentProblem };

export const processEvidence = async (
  database: Database,
  targets: { quarantine: ObjectTarget; originals: ObjectTarget },
  providers: MediaProviders,
  asset: {
    id: string;
    user_id: string;
    kind: CleanedKind;
    mime_type: string;
    storage_key: string;
    sha256: string | null;
  },
  signal?: AbortSignal,
): Promise<EvidenceOutcome> => {
  const options = signal ? { signal } : {};
  const upload = await getObjectBytes(targets.quarantine, asset.storage_key, options);
  if (upload) {
    // P-1053: only the file `complete` checked is examined, cleaned and kept.
    if (!matchesRecordedHash(upload, asset.sha256)) {
      await refuseMismatch(database, targets.quarantine, asset, signal);
      return { outcome: 'hash_mismatch' };
    }
    // P-1055 (TRX-831; GAP-MOD04-43): evidence a person will open carries nothing that runs, acts
    // or embeds. A PDF that does (or that cannot be read through) is rejected and its raw upload
    // deleted at once; nothing of it reaches `originals`.
    const problem = documentProblem(asset.mime_type, upload);
    if (problem) {
      // The status first (review of #1024): if the delete then fails, a retry finds the asset
      // settled and leaves it; the raw upload goes with the rejected media's purge.
      await withWorkerTx(database, (tx) =>
        tx.execute(sql`
          UPDATE media_assets
             SET status = 'rejected', face_match = 'not_required', moderation_status = 'rejected'
           WHERE id = ${asset.id}::uuid AND ${UNPROCESSED}`),
      );
      await deleteObject(targets.quarantine, asset.storage_key, options);
      return { outcome: 'evidence_refused', problem };
    }
    const cleaned = await providers.transcoder.process({
      kind: 'evidence',
      mime: asset.mime_type,
      bytes: upload,
    });
    const made = cleaned.renditions[0];
    if (!made) throw new Error('the transcoder made no clean copy');
    // P-1482 (GAP-MOD04-58): an ID photographed as HEIC keeps where it was taken in its Exif and
    // XMP items; they are zeroed as for any member photo. One that cannot be read whole is
    // rejected at once, as a refused document is, and its raw upload deleted.
    const bytes = stripByMime(made.mime, made.bytes);
    if (!bytes) {
      await withWorkerTx(database, (tx) =>
        tx.execute(sql`
          UPDATE media_assets
             SET status = 'rejected', face_match = 'not_required', moderation_status = 'rejected',
                 moderation_labels = moderation_labels || ${JSON.stringify(UNREADABLE_CONTAINER_LABEL)}::jsonb
           WHERE id = ${asset.id}::uuid AND ${UNPROCESSED}`),
      );
      await deleteObject(targets.quarantine, asset.storage_key, options);
      return { outcome: 'unreadable_container' };
    }
    const clean = { ...made, bytes };
    await storeRendition(targets.originals, asset.storage_key, clean, signal);
    await deleteObject(targets.quarantine, asset.storage_key, options);
  } else if (!(await headObject(targets.originals, asset.storage_key, options))) {
    throw new MissingUpload('the upload is in neither quarantine nor originals');
  }
  await withWorkerTx(database, (tx) =>
    tx.execute(sql`
      UPDATE media_assets
         SET status = 'active', face_match = 'not_required', raw_deleted_at = now()
       WHERE id = ${asset.id}::uuid AND ${UNPROCESSED}`),
  );
  return { outcome: 'evidence' };
};

export interface MediaProcessDeps {
  storage: () => MediaStorage;
  /** P-1360: given the run's database (the AWS face matcher reads the member's FaceId). */
  providers: (database: Database) => MediaProviders;
  /**
   * The process's `APP_ENV` (P-1054, M5): only production requires a measured length. Default: the
   * process environment's, `local` when unset (as the placeholder providers read it).
   */
  appEnv?: string;
  /** Raises the give-up alert (P-1054, M4); the console notification by default. */
  notifier?: (database: Database) => FailureNotifier;
}

type ReadyStorage = Extract<MediaStorage, { ok: true }>;

export const createMediaProcess = (deps: MediaProcessDeps) =>
  defineJob({
    name: MEDIA_PROCESS_JOB,
    payload: MediaProcessJobSchema,
    async handle({ media_id: mediaId }, { database, logger, signal }) {
      // Checked before an attempt is claimed: a worker without storage spends none.
      const storage = deps.storage();
      if (!storage.ok)
        throw new Error(`media storage is not configured: ${storage.missing.join(', ')}`);
      const maxAttempts = await readWholeSetting(database, MAX_ATTEMPTS_SETTING);
      const retryMinutes = await readWholeSetting(database, RETRY_MINUTES_SETTING);
      const asset = await claimAsset(database, mediaId, maxAttempts, retryMinutes);
      if (!asset) return;
      try {
        await processClaimed(deps, database, logger, storage, asset, signal);
      } catch (error) {
        const notifier = (deps.notifier ?? postgresFailureNotifier)(database);
        const gaveUp = await recordFailure(
          database,
          notifier,
          logger,
          asset,
          maxAttempts,
          processErrorOf(error),
        );
        // Not the last attempt: the attempt fails (logged, reported) and the poller sends the asset
        // again once its wait is over.
        if (!gaveUp) throw error;
      }
    },
  });

/**
 * The transcoder's output with every rendition stripped by type ({@link stripByMime}): the
 * renditions, the named sizes and the blurred copy. Null when any cannot be read whole.
 */
export const stripRenditions = (result: TranscodeResult): TranscodeResult | null => {
  const strip = (rendition: Rendition): Rendition | null => {
    const bytes = stripByMime(rendition.mime, rendition.bytes);
    return bytes ? { ...rendition, bytes } : null;
  };
  const renditions: Rendition[] = [];
  for (const rendition of result.renditions) {
    const stripped = strip(rendition);
    if (!stripped) return null;
    renditions.push(stripped);
  }
  let sized: TranscodeResult['sized'] = result.sized;
  if (result.sized) {
    const entries: [string, Rendition][] = [];
    for (const [size, rendition] of Object.entries(result.sized)) {
      if (!rendition) continue;
      const stripped = strip(rendition);
      if (!stripped) return null;
      entries.push([size, stripped]);
    }
    sized = Object.fromEntries(entries) as TranscodeResult['sized'];
  }
  let blurred = result.blurred;
  if (result.blurred) {
    const stripped = strip(result.blurred);
    if (!stripped) return null;
    blurred = stripped;
  }
  return { ...result, renditions, sized, blurred };
};

/** One claimed attempt: every step after the claim. Throws when the attempt fails. */
const processClaimed = async (
  deps: MediaProcessDeps,
  database: Database,
  logger: Logger,
  storage: ReadyStorage,
  asset: AssetRow,
  signal?: AbortSignal,
) => {
  const providers = deps.providers(database);
  if (asset.kind === 'evidence') {
    // P-1055: with the evidence token when one is set.
    const done = await processEvidence(
      database,
      storage.evidence ?? storage.targets,
      providers,
      asset,
      signal,
    );
    logger.info('media processed', { media_id: asset.id, kind: asset.kind, ...done });
    return;
  }

  const upload = await getObjectBytes(
    storage.targets.quarantine,
    asset.storage_key,
    signal ? { signal } : {},
  );
  if (!upload) throw new MissingUpload('the upload is not in quarantine');
  // P-1053: before the transcoder or any check, the bytes must be the file complete checked.
  if (!matchesRecordedHash(upload, asset.sha256)) {
    await refuseMismatch(database, storage.targets.quarantine, asset, signal);
    logger.warn('media refused: not the file that was checked', {
      media_id: asset.id,
      outcome: 'hash_mismatch',
    });
    return;
  }
  const processed = await providers.transcoder.process({
    kind: asset.kind,
    mime: asset.mime_type,
    bytes: upload,
  });
  // P-1481 (GAP-MOD04-47), P-1482 (GAP-MOD04-58): every MP4, QuickTime, M4A, HEIC or HEIF
  // rendition loses its location and device metadata, whatever the transcoder: the renditions, a
  // photo's named sizes and its blurred copy alike. One that cannot be read whole refuses the
  // upload at once (no retry would read it better), so nothing is stored with its metadata.
  const transcoded = stripRenditions(processed);
  if (!transcoded) {
    await refuseUpload(
      database,
      storage.targets.quarantine,
      asset,
      UNREADABLE_CONTAINER_LABEL,
      signal,
    );
    logger.warn('media refused: the container cannot be read', {
      media_id: asset.id,
      outcome: 'unreadable_container',
    });
    return;
  }
  const first = transcoded.renditions[0];
  if (!first) throw new Error('the transcoder made no rendition');
  // A photo is never stored without a blurred rendition that passes the check (P-0445): the
  // attempt fails and is retried, and the asset stays waiting.
  if (asset.kind === 'photo') {
    const problem = blurredProblem(transcoded.blurred);
    if (problem) throw new BlurredInvalid(problem);
  }
  // Each rendition's SHA-256 is recorded with it (P-1054): a reader (media.transcribe) checks
  // the bytes it reads are the ones stored here.
  const variants: Record<string, { key: string; mime: string; bytes: number; sha256: string }> = {};
  for (const [index, rendition] of transcoded.renditions.entries()) {
    const key = renditionKey(asset.user_id, asset.id, rendition.name);
    const sha256 = await storeRendition(storage.targets.variants, key, rendition, signal);
    // jsonb keeps no key order: the rendition the matcher and moderator see is named `review`,
    // the one A13's preview signs (agreed with MOD-04-API-05).
    variants[index === 0 ? REVIEW_RENDITION : rendition.name] = {
      key,
      mime: rendition.mime,
      bytes: rendition.bytes.length,
      sha256,
    };
  }
  // P-1106 (TRX-880): a photo's named sizes, each under its own name and hashed like every
  // rendition; `review` stays the first rendition. A size the transcoder did not make is left out
  // (signed as null).
  if (asset.kind === 'photo') {
    for (const size of PHOTO_SIZES) {
      const rendition = transcoded.sized?.[size];
      if (!rendition) continue;
      const key = renditionKey(asset.user_id, asset.id, rendition.name);
      const sha256 = await storeRendition(storage.targets.variants, key, rendition, signal);
      variants[size] = { key, mime: rendition.mime, bytes: rendition.bytes.length, sha256 };
    }
  }
  if (asset.kind === 'photo' && transcoded.blurred) {
    const key = renditionKey(asset.user_id, asset.id, BLURRED_FILE);
    const sha256 = await storeRendition(storage.targets.variants, key, transcoded.blurred, signal);
    variants[BLURRED_RENDITION] = {
      key,
      mime: transcoded.blurred.mime,
      bytes: transcoded.blurred.bytes.length,
      sha256,
    };
  }
  // No template yet (the face check comes after the photo step): nothing to match against, so
  // no match is required; liveness.template matches the media once one exists (TRX-226).
  const face =
    !FACE_MATCHED.has(asset.kind) || !(await hasLiveTemplate(database, asset.user_id))
      ? { result: 'not_required' as const, score: null, faceCount: null }
      : await providers.faceMatcher.compare({
          userId: asset.user_id,
          kind: asset.kind as 'photo' | 'clip',
          rendition: first,
        });
  const moderation = await providers.moderator.review({
    kind: asset.kind as ProcessedKind,
    rendition: first,
  });

  const production = (deps.appEnv ?? process.env.APP_ENV ?? 'local') === 'production';
  const purgeDays: Record<string, number> = {
    [MODERATION_PURGE_DAYS.key]: await readWholeSetting(database, MODERATION_PURGE_DAYS),
    [FACE_NO_MATCH_PURGE_DAYS.key]: await readWholeSetting(database, FACE_NO_MATCH_PURGE_DAYS),
  };
  const settled = await withWorkerTx(database, async (tx) => {
    // Taken again under a lock: another attempt may have finished first.
    const [still] = await tx.execute(sql`
          SELECT 1 FROM media_assets WHERE id = ${asset.id}::uuid AND ${UNPROCESSED} FOR UPDATE`);
    if (!still) return null;
    const outcome: Outcome = decide({
      kind: asset.kind as ProcessedKind,
      durationMs: transcoded.durationMs,
      clipMaxSeconds: await configSeconds(tx, 'media.clip_max_seconds', 30),
      voiceMaxSeconds: await configSeconds(tx, 'intro.voice_max_seconds', 20),
      chatVoiceMaxSeconds: await configSeconds(tx, 'chat.voice_max_seconds', 60),
      face: face.result,
      moderation: moderation.result,
      colourFilterDetected: transcoded.colourFilterDetected,
      durationRequired: production,
    });
    const purge = purgePlanOf(outcome);
    // moderation_labels is merged, never replaced: other jobs add their own (WRK-02's transcription).
    await tx.execute(sql`
          UPDATE media_assets
             SET variants = ${JSON.stringify(variants)}::jsonb,
                 duration_ms = ${storableDuration(asset.kind as ProcessedKind, transcoded.durationMs)},
                 width = ${transcoded.width}, height = ${transcoded.height},
                 face_match = ${face.result}::face_match_t, face_match_score = ${face.score},
                 face_count = ${face.faceCount},
                 moderation_status = ${moderation.result === 'rejected' ? 'rejected' : moderation.result}::moderation_status_t,
                 moderation_labels = moderation_labels || ${JSON.stringify(moderation.labels)}::jsonb,
                 ai_generated_score = ${moderation.aiGeneratedScore},
                 colour_filter_detected = ${transcoded.colourFilterDetected},
                 status = ${outcome.status}::media_status_t,
                 process_error = NULL, next_process_at = NULL,
                 purge_reason = ${purge?.reason ?? null},
                 purge_after = ${
                   purge
                     ? sql`now() + make_interval(days => ${purgeDays[purge.daysKey] ?? purge.fallbackDays}::int)`
                     : sql`purge_after`
                 }
           WHERE id = ${asset.id}::uuid`);
    if (outcome.removeSlot) {
      await tx.execute(sql`DELETE FROM profile_media WHERE media_id = ${asset.id}::uuid`);
    } else if (outcome.hideSlot) {
      // A main photo cannot be hidden (CHECK); only active media is shown, so it waits as it is.
      await tx.execute(sql`
            UPDATE profile_media SET hidden_reason = 'moderation'
             WHERE media_id = ${asset.id}::uuid AND NOT is_main`);
    }
    if (outcome.abuseHit) {
      // 0229: one flag hit per rejected chat image (never auto_restrict); the rule may be off.
      await tx.execute(sql`
            INSERT INTO abuse_rule_hits (rule_id, user_id, surface, subject_ref, action_taken)
            SELECT r.id, ${asset.user_id}::uuid, 'message', ${asset.id}::uuid, r.action
              FROM abuse_rules r WHERE r.key = 'chat_image_rejected' AND r.is_active`);
    }
    for (const kind of outcome.cases) {
      await tx.execute(sql`
            INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country, sla_due_at)
            SELECT ${kind}::case_kind_t, u.id, 'media_assets', ${asset.id}::uuid, u.country,
                   now() + make_interval(hours => COALESCE((
                     SELECT (value #>> '{}')::int FROM remote_config WHERE key = 'media.review_sla_hours'), 24))
              FROM users u WHERE u.id = ${asset.user_id}::uuid
            ON CONFLICT (kind, source_table, source_id) DO NOTHING`);
    }
    if (outcome.status !== 'processing') {
      await recomputeProfileStrength(
        tx,
        asset.user_id,
        await strengthPlanOfRole(tx, asset.user_id),
      );
    }
    return outcome;
  });
  if (!settled) return;
  logger.info('media processed', {
    media_id: asset.id,
    kind: asset.kind,
    outcome: settled.reason,
  });
  const timed = ['clip', 'voice_prompt', 'voice_intro', 'chat_voice'].includes(asset.kind);
  if (timed && transcoded.durationMs === null && !production) {
    // P-1054 (M5): the placeholder cannot measure; production would have rejected it.
    logger.warn('media length not measured: passed outside production', {
      media_id: asset.id,
      kind: asset.kind,
    });
  }
  // P-1054 (M1): settled, so the raw upload is no longer needed. A failed delete is left to the
  // retention sweep and never fails the attempt (the asset has settled).
  try {
    await releaseRawUpload(database, storage.targets.quarantine, asset, signal);
  } catch {
    logger.warn('raw upload not deleted; the retention sweep retries', { media_id: asset.id });
  }
};
