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
import { BLURRED_FILE, BLURRED_RENDITION, blurredProblem } from '../media/blur';
import { decide, SCHEMA_CLIP_MAX_MS, SCHEMA_VOICE_MAX_MS, type Outcome } from '../media/decide';
import type { CleanedKind, MediaProviders, ProcessedKind, Rendition } from '../media/ports';
import type { MediaStorage } from '../media/settings';
import { defineJob } from '../platform/job';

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
}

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

const loadAsset = async (database: Database, mediaId: string): Promise<AssetRow | null> => {
  const [row] = await withWorkerTx(database, (tx) =>
    tx.execute<Record<string, unknown>>(sql`
      SELECT id::text AS id, user_id::text AS user_id, kind::text AS kind, mime_type, storage_key,
             encode(sha256, 'hex') AS sha256
        FROM media_assets WHERE id = ${mediaId}::uuid AND ${UNPROCESSED}`),
  );
  if (!row || !PROCESSED_KINDS.has(String(row.kind))) return null;
  return row as unknown as AssetRow;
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

const storeRendition = async (
  target: ObjectTarget,
  key: string,
  rendition: Rendition,
  signal?: AbortSignal,
) => {
  const file = new Blob([rendition.bytes], { type: rendition.mime });
  await putObject(
    target,
    key,
    { file, sha256: sha256Hex(rendition.bytes), contentType: rendition.mime },
    signal ? { signal } : {},
  );
};

/** The label a refused upload carries in `moderation_labels` (P-1053). */
export const HASH_MISMATCH_LABEL = { integrity: 'hash_mismatch' } as const;

/** The bytes are the file `complete` checked: their SHA-256 is the recorded one (P-1053). */
export const matchesRecordedHash = (bytes: Uint8Array, recorded: string | null): boolean =>
  recorded !== null && sha256Hex(bytes) === recorded;

/**
 * Refuses an upload whose bytes are not the file `complete` checked (P-1053): the quarantine object
 * is deleted (it is not the member's verified file), then, if the asset still waits, it turns
 * `rejected` with {@link HASH_MISMATCH_LABEL}, loses its slot and the profile strength is
 * recomputed, as for a rejected upload. Answers whether this attempt rejected it.
 */
export const refuseMismatch = async (
  database: Database,
  quarantine: ObjectTarget,
  asset: { id: string; user_id: string; storage_key: string },
  signal?: AbortSignal,
): Promise<boolean> => {
  await deleteObject(quarantine, asset.storage_key, signal ? { signal } : {});
  return withWorkerTx(database, async (tx) => {
    const rejected = await tx.execute(sql`
      UPDATE media_assets
         SET status = 'rejected',
             moderation_labels = moderation_labels || ${JSON.stringify(HASH_MISMATCH_LABEL)}::jsonb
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
    const clean = cleaned.renditions[0];
    if (!clean) throw new Error('the transcoder made no clean copy');
    await storeRendition(targets.originals, asset.storage_key, clean, signal);
    await deleteObject(targets.quarantine, asset.storage_key, options);
  } else if (!(await headObject(targets.originals, asset.storage_key, options))) {
    throw new Error('the upload is in neither quarantine nor originals');
  }
  await withWorkerTx(database, (tx) =>
    tx.execute(sql`
      UPDATE media_assets
         SET status = 'active', face_match = 'not_required'
       WHERE id = ${asset.id}::uuid AND ${UNPROCESSED}`),
  );
  return { outcome: 'evidence' };
};

export interface MediaProcessDeps {
  storage: () => MediaStorage;
  providers: () => MediaProviders;
}

export const createMediaProcess = (deps: MediaProcessDeps) =>
  defineJob({
    name: MEDIA_PROCESS_JOB,
    payload: MediaProcessJobSchema,
    async handle({ media_id: mediaId }, { database, logger, signal }) {
      const asset = await loadAsset(database, mediaId);
      if (!asset) return;
      const storage = deps.storage();
      if (!storage.ok)
        throw new Error(`media storage is not configured: ${storage.missing.join(', ')}`);
      const providers = deps.providers();
      if (asset.kind === 'evidence') {
        // P-1055: with the evidence token when one is set.
        const done = await processEvidence(
          database,
          storage.evidence ?? storage.targets,
          providers,
          asset,
          signal,
        );
        logger.info('media processed', {
          media_id: asset.id,
          kind: asset.kind,
          ...done,
        });
        return;
      }

      const upload = await getObjectBytes(
        storage.targets.quarantine,
        asset.storage_key,
        signal ? { signal } : {},
      );
      if (!upload) throw new Error('the upload is not in quarantine');
      // P-1053: before the transcoder or any check, the bytes must be the file complete checked.
      if (!matchesRecordedHash(upload, asset.sha256)) {
        await refuseMismatch(database, storage.targets.quarantine, asset, signal);
        logger.warn('media refused: not the file that was checked', {
          media_id: asset.id,
          outcome: 'hash_mismatch',
        });
        return;
      }
      const transcoded = await providers.transcoder.process({
        kind: asset.kind,
        mime: asset.mime_type,
        bytes: upload,
      });
      const first = transcoded.renditions[0];
      if (!first) throw new Error('the transcoder made no rendition');
      // A photo is never stored without a blurred rendition that passes the check (P-0445): the
      // attempt fails and is retried, and the asset stays waiting.
      if (asset.kind === 'photo') {
        const problem = blurredProblem(transcoded.blurred);
        if (problem) throw new Error(problem);
      }
      const variants: Record<string, { key: string; mime: string; bytes: number }> = {};
      for (const [index, rendition] of transcoded.renditions.entries()) {
        const key = renditionKey(asset.user_id, asset.id, rendition.name);
        await storeRendition(storage.targets.variants, key, rendition, signal);
        // jsonb keeps no key order: the rendition the matcher and moderator see is named `review`,
        // the one A13's preview signs (agreed with MOD-04-API-05).
        variants[index === 0 ? REVIEW_RENDITION : rendition.name] = {
          key,
          mime: rendition.mime,
          bytes: rendition.bytes.length,
        };
      }
      if (asset.kind === 'photo' && transcoded.blurred) {
        const key = renditionKey(asset.user_id, asset.id, BLURRED_FILE);
        await storeRendition(storage.targets.variants, key, transcoded.blurred, signal);
        variants[BLURRED_RENDITION] = {
          key,
          mime: transcoded.blurred.mime,
          bytes: transcoded.blurred.bytes.length,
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
        });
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
                 status = ${outcome.status}::media_status_t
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
      if (settled)
        logger.info('media processed', {
          media_id: asset.id,
          kind: asset.kind,
          outcome: settled.reason,
        });
    },
  });
