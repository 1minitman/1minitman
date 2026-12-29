import { withWorkerTx } from '@1minitman/db';
import { getObjectBytes, sha256Hex } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AbuseRule } from '../media/abuse-rules';
import type { MediaStorage } from '../media/settings';
import type { Transcriber } from '../media/transcriber';
import { decideTranscript, type PromptModeration } from '../media/transcript-moderation';
import { defineJob } from '../platform/job';
import { HASH_MISMATCH_LABEL, REVIEW_RENDITION } from './media-process';

export const MEDIA_TRANSCRIBE_JOB = 'media.transcribe' as const;

/** The marker an attempt without a transcript leaves, so the poller does not send it again. */
export const TRANSCRIPTION_UNAVAILABLE = { transcription: 'unavailable' } as const;

/**
 * P-1053 (TRX-829): the marks a recording whose object is not the file that was checked leaves:
 * no transcript (the answer waits for a person) and why. Since P-1054 the object is the `review`
 * rendition, checked against the SHA-256 `media.process` recorded with it.
 */
export const TRANSCRIPTION_REFUSED = {
  ...TRANSCRIPTION_UNAVAILABLE,
  ...HASH_MISMATCH_LABEL,
} as const;

/**
 * The voice kinds transcribed: voice prompts (TRX-207), and since P-0804 intro voice notes and
 * chat voice notes. A messaging transcript is only stored here: it is checked with the abuse rules
 * at each send, on the surface the text there would get (send path, P-0804), and a voice note with
 * no transcript cannot be sent.
 */
export const TRANSCRIBED_KINDS = ['voice_prompt', 'voice_intro', 'chat_voice'] as const;

/**
 * Voice recordings waiting for a transcript: active, not deleted, none stored and no attempt
 * marked unavailable. `media/transcribe-poller.ts` sends each as a job (TRX-207).
 */
export const UNTRANSCRIBED = sql`kind IN ('voice_prompt', 'voice_intro', 'chat_voice')
  AND status = 'active' AND deleted_at IS NULL
  AND transcript IS NULL AND NOT (moderation_labels ? 'transcription')`;

// Sent by `media/transcribe-poller.ts` with `{ media_id }`, the asset id as its singleton key.
const Payload = z.object({ media_id: z.string().uuid() }).strict();

export interface MediaTranscribeDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => MediaStorage;
  transcriber: Transcriber;
  appEnv: string;
}

interface VoiceRow {
  id: string;
  user_id: string;
  kind: string;
  status: string;
  deleted: boolean;
  /** `variants.review` (P-1054): the re-encoded recording `media.process` stored. */
  review: unknown;
  mime_type: string;
  duration_ms: number | null;
  locale: string;
  has_transcript: boolean;
  answer_id: string | null;
  answer_status: PromptModeration | null;
}

/**
 * `media.transcribe` (MOD-04-WRK-02, rule 15; TRX-207). Sent by the transcription poller for an
 * active voice prompt without a transcript; the payload carries the asset id only. The transcript is stored on the
 * asset and its live prompt answer, and checked with the `prompt_text` abuse rules of the member's
 * locale (the rules typed answers get): a match flags the answer for the A13 queue and records an
 * `abuse_rule_hits` row per rule (never the text); a clean transcript approves a `pending` answer;
 * no transcript (GAP-MOD04-14's placeholder outside local and test) leaves it `pending` for a
 * person and marks the asset `moderation_labels.transcription = "unavailable"`, so it is not sent
 * again; clearing the mark (once a provider is bound) queues it anew. Idempotent (P-1025, TRX-801):
 * an asset that already has a transcript is skipped before the vendor is called, and only the first
 * transcript is stored (`WHERE transcript IS NULL`), so a duplicate or retried job never pays the
 * vendor again, re-decides the answer or records a second hit. Two jobs racing on one asset meet on
 * the row lock of that UPDATE: the second finds the transcript set and writes nothing, so the hits
 * need no unique key of their own. An asset that is gone, deleted, not a voice prompt or not active is
 * skipped. Without storage settings it is skipped in `local` and fails elsewhere.
 *
 * P-1054 (TRX-830, M1): the transcriber reads the `review` rendition from the variants bucket,
 * the recording `media.process` re-encoded (metadata stripped), never the raw upload in quarantine,
 * which is deleted once the asset settles. P-1053's check is kept on that rendition: when
 * `media.process` recorded its SHA-256 (every rendition stored since P-1054) the object is hashed
 * first and must match; one that does not is never sent to the vendor: the asset is marked
 * {@link TRANSCRIPTION_REFUSED}, so the poller stops sending it and its answer waits for a person. A
 * rendition stored before P-1054 has no recorded hash and is read as it is (members cannot write the
 * variants bucket). The log carries the asset's id only. An asset with no review rendition, or one
 * missing from the bucket, fails the attempt.
 */
/** `variants.review` as `media.process` writes it; null when there is none. */
const reviewOf = (
  value: unknown,
): { key: string; mime: string | null; sha256: string | null } | null => {
  // The raw query may hand jsonb back as text.
  const entry: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  if (!entry || typeof entry !== 'object') return null;
  const { key, mime, sha256 } = entry as { key?: unknown; mime?: unknown; sha256?: unknown };
  if (typeof key !== 'string' || key.length === 0) return null;
  return {
    key,
    mime: typeof mime === 'string' ? mime : null,
    sha256: typeof sha256 === 'string' ? sha256 : null,
  };
};

export const createMediaTranscribe = (deps: MediaTranscribeDeps) =>
  defineJob({
    name: 'media.transcribe',
    payload: Payload,
    async handle({ media_id: mediaId }, { database, logger, signal }) {
      const [row] = (await database.db.execute(sql`
        SELECT m.id::text AS id, m.user_id::text AS user_id, m.kind::text AS kind,
               m.status::text AS status, m.deleted_at IS NOT NULL AS deleted,
               m.variants -> ${REVIEW_RENDITION} AS review, m.mime_type, m.duration_ms,
               u.locale::text AS locale,
               m.transcript IS NOT NULL AS has_transcript,
               pa.id::text AS answer_id, pa.moderation_status::text AS answer_status
          FROM media_assets m
          JOIN users u ON u.id = m.user_id
          LEFT JOIN prompt_answers pa ON pa.media_id = m.id AND pa.removed_at IS NULL
         WHERE m.id = ${mediaId}::uuid`)) as unknown as VoiceRow[];
      const transcribed = (TRANSCRIBED_KINDS as readonly string[]).includes(row?.kind ?? '');
      if (!row || row.deleted || !transcribed || row.status !== 'active' || row.has_transcript) {
        logger.info('media.transcribe skipped', {
          reason: !row
            ? 'missing'
            : row.deleted
              ? 'deleted'
              : !transcribed
                ? 'kind'
                : row.status !== 'active'
                  ? 'status'
                  : 'transcribed',
        });
        return;
      }
      const storage = deps.storage();
      if (!storage.ok) {
        if (deps.appEnv === 'local') {
          logger.warn('media.transcribe skipped: not configured', { missing: storage.missing });
          return;
        }
        throw new Error(`media.transcribe is not configured: set ${storage.missing.join(', ')}`);
      }
      const review = reviewOf(row.review);
      if (!review) throw new Error('the recording has no review rendition');
      const recording = await getObjectBytes(
        storage.targets.variants,
        review.key,
        signal ? { signal } : {},
      );
      if (!recording) throw new Error('the review rendition is not in the variants bucket');
      if (review.sha256 !== null && sha256Hex(recording) !== review.sha256) {
        await database.db.execute(sql`
          UPDATE media_assets
             SET moderation_labels = moderation_labels || ${JSON.stringify(TRANSCRIPTION_REFUSED)}::jsonb
           WHERE id = ${row.id}::uuid`);
        logger.warn('media.transcribe refused: not the file that was checked', {
          media_id: row.id,
        });
        return;
      }
      const result = await deps.transcriber.transcribe({
        // The re-encoded rendition, never the raw upload (P-1054).
        source: { target: storage.targets.variants, key: review.key },
        mimeType: review.mime ?? row.mime_type,
        durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
        languageHint: row.locale,
        ...(signal ? { signal } : {}),
      });
      if (!result) {
        await database.db.execute(sql`
          UPDATE media_assets
             SET moderation_labels = moderation_labels || ${JSON.stringify(TRANSCRIPTION_UNAVAILABLE)}::jsonb
           WHERE id = ${row.id}::uuid`);
        logger.info('media.transcribe no transcript; the answer waits for review', {
          transcriber: deps.transcriber.name,
        });
        return;
      }
      await withWorkerTx(database, async (tx) => {
        const changed = (await tx.execute(sql`
          UPDATE media_assets SET transcript = ${result.text}
           WHERE id = ${row.id}::uuid AND transcript IS NULL
           RETURNING id`)) as unknown as unknown[];
        if (changed.length === 0 || !row.answer_id) return;
        const rules = (await tx.execute(sql`
          SELECT id::text AS id, key, kind::text AS kind, pattern, action::text AS action
            FROM abuse_rules
           WHERE is_active AND 'prompt_text' = ANY (applies_to)
             AND (cardinality(locales) = 0 OR ${row.locale}::app_locale = ANY (locales))
           ORDER BY key`)) as unknown as AbuseRule[];
        const [answer] = (await tx.execute(sql`
          SELECT moderation_status::text AS status FROM prompt_answers
           WHERE id = ${row.answer_id}::uuid AND removed_at IS NULL FOR UPDATE`)) as unknown as {
          status: PromptModeration;
        }[];
        if (!answer) return;
        const decision = decideTranscript(result.text, answer.status, rules, (rule) =>
          logger.warn('abuse rule pattern does not compile', { rule: rule.key }),
        );
        await tx.execute(sql`
          UPDATE prompt_answers
             SET transcript = ${result.text},
                 moderation_status = COALESCE(${decision.status}::moderation_status_t, moderation_status),
                 moderation_labels = moderation_labels || ${JSON.stringify(decision.labels)}::jsonb,
                 updated_at = now()
           WHERE id = ${row.answer_id}::uuid`);
        for (const match of decision.matches) {
          await tx.execute(sql`
            INSERT INTO abuse_rule_hits (rule_id, user_id, surface, subject_ref, action_taken)
            VALUES (${match.ruleId}::uuid, ${row.user_id}::uuid, 'prompt_text',
                    ${row.answer_id}::uuid, ${match.action}::rule_action_t)`);
        }
        logger.info('media.transcribe done', {
          status: decision.status ?? answer.status,
          matches: decision.matches.length,
        });
      });
    },
  });
