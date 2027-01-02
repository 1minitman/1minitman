import { createHash } from 'node:crypto';
import {
  recomputeProfileStrength,
  recordTrustSignal,
  strengthPlanOfRole,
  TrustSignalWeightMissing,
  withWorkerTx,
  type Database,
  type Tx,
} from '@1minitman/db';
import { getObjectBytes } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FaceMatcher } from '../media/ports';
import type { MediaStorage } from '../media/settings';
import { defineJob } from '../platform/job';
import { errorLabel } from '../platform/logger';
import { AWS_REKOGNITION_VENDOR } from '../verification/aws-face';
import {
  FaceNotKeptError,
  FACE_TEMPLATE_REF_COLUMN,
  type DuplicateFaceMatch,
  type LivenessTemplateSettings,
} from '../verification/liveness-template';

// MOD-06-WRK-followup-liveness-template (P-0423, TRX-226; MOD-06 rule 10, TRX-199): after a face
// check passes, the worker
//   1. stores the vendor's template reference, sealed, in `face_templates` (latest biometric
//      consent; a new pass rotates it);
//   2. links the member to any other account whose live or ban-retained template has the same
//      fingerprint, or (P-1467, AWS only) a face the collection finds similar at the admin's
//      threshold (`identity_links`, `face`, for A11d's duplicates review), and a match with a
//      ban-retained template or a banned account sends the session to manual review and writes a
//      `banned_face_match` trust signal, so the application cannot be decided automatically while
//      that link is unreviewed; nothing here rejects or bans;
//   3. matches the member's active photos and clips against the new template: a photo accepted
//      before the face check (no template then, so no match was required) that does not match
//      follows rule 10 (slot removed, kept for review); one for manual review is hidden with a
//      `face_mismatch_review` case. The member is not told yet: no template exists (GAP-MOD06-21).
// The API marks the session passed; the poller below feeds this job, so nothing enqueues in the
// API (the same pattern as media.process).

export const LIVENESS_TEMPLATE_JOB = 'liveness.template';
export const LivenessTemplateJobSchema = z.strictObject({ session_id: z.uuid() });

/**
 * Passed sessions whose template is not stored yet (no template at least as new as the pass), for a
 * member whose latest biometric consent is a grant given no later than the pass: a withdrawal
 * (which deletes the template, P-0416) is never undone by an older pass, and a pass from before a
 * new grant does not count (review on #413).
 */
export const TEMPLATE_DUE = sql`
  ls.status = 'pass' AND ls.completed_at IS NOT NULL AND ls.face_index_failed_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM face_templates f
                   WHERE f.user_id = ls.user_id AND f.deleted_at IS NULL
                     AND COALESCE(f.rotated_at, f.created_at) >= ls.completed_at)
  AND EXISTS (SELECT 1 FROM (SELECT c.action, c.created_at FROM consent_records c
                              WHERE c.user_id = ls.user_id AND c.kind = 'biometric'
                              ORDER BY c.created_at DESC, c.id DESC LIMIT 1) latest
               WHERE latest.action = 'granted' AND latest.created_at <= ls.completed_at)`;

interface SessionRow {
  id: string;
  user_id: string;
  vendor: string;
  vendor_session_id: string;
}

interface AssetRow {
  id: string;
  kind: 'photo' | 'clip';
  review_key: string | null;
  review_mime: string | null;
}

export interface LivenessTemplateDeps {
  /** P-1360: the settings and the matcher are given the run's database (AWS timeouts, FaceIds). */
  settings: (database: Database) => LivenessTemplateSettings;
  storage: () => MediaStorage;
  faceMatcher: (database: Database) => FaceMatcher;
}

const loadSession = async (database: Database, id: string): Promise<SessionRow | null> => {
  const [row] = await withWorkerTx(database, (tx) =>
    tx.execute<Record<string, unknown>>(sql`
      SELECT ls.id::text AS id, ls.user_id::text AS user_id, ls.vendor, ls.vendor_session_id
        FROM liveness_sessions ls WHERE ls.id = ${id}::uuid AND ${TEMPLATE_DUE}`),
  );
  return (row as unknown as SessionRow) ?? null;
};

/**
 * P-1024 (TRX-800): a passed session whose template is already stored (by an earlier attempt)
 * while the member still has active media never matched against it (`face_match = 'not_required'`,
 * set when there was no template). A retry finishes that pass instead of stopping at the stored
 * template, and a pass that keeps failing exhausts the retries and raises the `job.failed` alert.
 */
const loadUnfinishedPass = async (database: Database, id: string): Promise<SessionRow | null> => {
  const [row] = await withWorkerTx(database, (tx) =>
    tx.execute<Record<string, unknown>>(sql`
      SELECT ls.id::text AS id, ls.user_id::text AS user_id, ls.vendor, ls.vendor_session_id
        FROM liveness_sessions ls
       WHERE ls.id = ${id}::uuid AND ls.status = 'pass' AND ls.completed_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM face_templates f
                      WHERE f.user_id = ls.user_id AND f.deleted_at IS NULL
                        AND COALESCE(f.rotated_at, f.created_at) >= ls.completed_at)
         AND EXISTS (SELECT 1 FROM media_assets a
                      WHERE a.user_id = ls.user_id AND a.status = 'active' AND a.deleted_at IS NULL
                        AND a.kind IN ('photo', 'clip') AND a.face_match = 'not_required')`),
  );
  return (row as unknown as SessionRow) ?? null;
};

/** The member's active photos and clips, with the rendition the matcher looks at. */
const activeMedia = async (database: Database, userId: string): Promise<AssetRow[]> =>
  withWorkerTx(
    database,
    async (tx) =>
      (await tx.execute<Record<string, unknown>>(sql`
      SELECT id::text AS id, kind::text AS kind, variants -> 'review' ->> 'key' AS review_key,
             variants -> 'review' ->> 'mime' AS review_mime
        FROM media_assets
       WHERE user_id = ${userId}::uuid AND status = 'active' AND deleted_at IS NULL
         AND kind IN ('photo', 'clip')
         -- Accepted with no template to match (P-1024): what the re-match is for, and what is
         -- left of it after a retry.
         AND face_match = 'not_required'
       ORDER BY created_at`)) as unknown as AssetRow[],
  );

const openCase = (tx: Tx, userId: string, assetId: string) =>
  tx.execute(sql`
    INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country, sla_due_at)
    SELECT 'face_mismatch_review', u.id, 'media_assets', ${assetId}::uuid, u.country,
           now() + make_interval(hours => COALESCE((
             SELECT (value #>> '{}')::int FROM remote_config WHERE key = 'media.review_sla_hours'), 24))
      FROM users u WHERE u.id = ${userId}::uuid
    ON CONFLICT (kind, source_table, source_id) DO NOTHING`);

export const createLivenessTemplate = (deps: LivenessTemplateDeps) =>
  defineJob({
    name: LIVENESS_TEMPLATE_JOB,
    payload: LivenessTemplateJobSchema,
    async handle({ session_id: sessionId }, { database, logger, signal, lastAttempt }) {
      const due = await loadSession(database, sessionId);
      // P-1024: the template may already be stored by an attempt that died during the re-match.
      const unfinished = due ? null : await loadUnfinishedPass(database, sessionId);
      if (!due && !unfinished) return;
      const linked = due ? await storeTemplate(due) : { links: 0, banned: false };
      if (!linked) return;
      await rematch((due ?? unfinished)!, linked);

      async function storeTemplate(session: SessionRow) {
        const { cipher, source, duplicates } = deps.settings(database);
        if (!cipher)
          throw new Error('field encryption is not configured: the template cannot be sealed');
        let fetched: Awaited<ReturnType<typeof source.fetchTemplate>>;
        try {
          fetched = await source.fetchTemplate({
            vendor: session.vendor,
            vendorSessionId: session.vendor_session_id,
            ...(signal ? { signal } : {}),
          });
        } catch (error) {
          if (!(error instanceof FaceNotKeptError)) throw error;
          // P-1362 (TRX-1137): the face cannot be had any more (AWS keeps it three minutes): a
          // person decides, the poller raises one alert, and the session is never due again.
          await withWorkerTx(database, (tx) =>
            tx.execute(sql`
              UPDATE liveness_sessions
                 SET face_index_failed_at = COALESCE(face_index_failed_at, now()),
                     sent_to_manual_review = true
               WHERE id = ${session.id}::uuid`),
          );
          logger.warn('liveness face not kept', { session_id: session.id, reason: error.reason });
          return null;
        }
        const sealed = await cipher.encrypt(
          FACE_TEMPLATE_REF_COLUMN,
          session.user_id,
          fetched.templateRef,
        );
        // P-1467 (TRX-1242, GAP-MOD06-36): the faces of other accounts like this one, searched
        // before the transaction (AWS already holds the face), so a failed search commits nothing
        // and the retry does the whole step again. The attempt that exhausts the retries sends the
        // session to a person instead, so a short outage never floods review.
        const refHash = createHash('sha256').update(fetched.templateRef).digest();
        let similar: DuplicateFaceMatch[] = [];
        let searchFailed = false;
        if (duplicates && session.vendor === AWS_REKOGNITION_VENDOR) {
          try {
            similar =
              (await duplicates.search(new TextDecoder().decode(fetched.templateRef))) ?? [];
          } catch (error) {
            if (!lastAttempt) throw error;
            searchFailed = true;
            logger.error('face duplicate search failed: retries used, sent to manual review', {
              session_id: session.id,
              error: errorLabel(error),
            });
          }
        }

        const linked = await withWorkerTx(database, async (tx) => {
          // Taken again under a lock: another attempt may have stored it first.
          const [still] = await tx.execute(sql`
          SELECT 1 FROM liveness_sessions ls WHERE ls.id = ${session.id}::uuid AND ${TEMPLATE_DUE}
             FOR UPDATE OF ls`);
          if (!still) return null;
          const fingerprint = fetched.dedupeFingerprint
            ? Buffer.from(fetched.dedupeFingerprint)
            : null;
          await tx.execute(sql`
          INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint,
                                      consent_record_id, vendor_face_ref_hash)
          VALUES (${session.user_id}::uuid, ${session.vendor}, ${Buffer.from(sealed)}, ${fingerprint},
                  (SELECT id FROM consent_records
                    WHERE user_id = ${session.user_id}::uuid AND kind = 'biometric' AND action = 'granted'
                    ORDER BY created_at DESC, id DESC LIMIT 1), ${refHash})
          ON CONFLICT (user_id) DO UPDATE
             SET vendor = EXCLUDED.vendor, vendor_template_ref_enc = EXCLUDED.vendor_template_ref_enc,
                 dedupe_fingerprint = EXCLUDED.dedupe_fingerprint,
                 vendor_face_ref_hash = EXCLUDED.vendor_face_ref_hash,
                 consent_record_id = EXCLUDED.consent_record_id, rotated_at = now(), deleted_at = NULL`);
          // P-1362: the sealed FaceId has moved into face_templates; the session keeps no copy.
          await tx.execute(sql`
          UPDATE liveness_sessions SET vendor_face_ref_enc = NULL
           WHERE id = ${session.id}::uuid AND vendor_face_ref_enc IS NOT NULL`);
          // The same face by fingerprint (exact), at confidence 1 (P-0423).
          const matches: { user_id: string; banned: boolean; confidence: number }[] = fingerprint
            ? (
                await tx.execute<{ user_id: string; banned: boolean }>(sql`
            SELECT user_id::text AS user_id, (deleted_at IS NOT NULL AND retained_for_ban) AS banned
              FROM face_templates
             WHERE dedupe_fingerprint = ${fingerprint} AND user_id <> ${session.user_id}::uuid
               AND (deleted_at IS NULL OR retained_for_ban)`)
              ).map((row) => ({ ...row, confidence: 1 }))
            : [];
          // P-1467: a similar face by the search, at its similarity. A FaceId maps to its member by
          // the reference's hash; a deleted face counts only while a ban keeps it, as above.
          if (similar.length > 0) {
            const byHash = new Map(
              similar.map((match) => [
                createHash('sha256').update(match.faceId).digest('hex'),
                match.similarity,
              ]),
            );
            const found = await tx.execute<{ user_id: string; banned: boolean; hash: string }>(sql`
            SELECT user_id::text AS user_id, (deleted_at IS NOT NULL AND retained_for_ban) AS banned,
                   encode(vendor_face_ref_hash, 'hex') AS hash
              FROM face_templates
             WHERE vendor_face_ref_hash IN (
                     SELECT decode(h, 'hex') FROM unnest(${`{${[...byHash.keys()].join(',')}}`}::text[]) h)
               AND user_id <> ${session.user_id}::uuid
               AND (deleted_at IS NULL OR retained_for_ban)`);
            for (const row of found) {
              const confidence = Math.min(1, Math.max(0, (byHash.get(row.hash) ?? 0) / 100));
              if (!matches.some((match) => match.user_id === row.user_id)) {
                matches.push({ user_id: row.user_id, banned: row.banned, confidence });
              }
            }
          }
          for (const match of matches) {
            await tx.execute(sql`
            INSERT INTO identity_links (user_id, linked_user_id, link_type, confidence)
            VALUES (LEAST(${session.user_id}::uuid, ${match.user_id}::uuid),
                    GREATEST(${session.user_id}::uuid, ${match.user_id}::uuid), 'face',
                    ${match.confidence})
            ON CONFLICT (user_id, linked_user_id, link_type) DO NOTHING`);
          }
          // Linked to a banned account's kept template, or to any account under a ban: no automatic
          // decision while A11d's review is open (coordinator, 12 Dec 2026).
          const banned = matches.some((match) => match.banned)
            ? true
            : matches.length > 0 &&
              (
                await tx.execute<{ banned: boolean }>(sql`
                SELECT EXISTS (SELECT 1 FROM users WHERE status = 'banned'
                                 AND id IN (${sql.join(
                                   matches.map((m) => sql`${m.user_id}::uuid`),
                                   sql`, `,
                                 )})) AS banned`)
              )[0]?.banned === true;
          if (banned) {
            // P-1467 (GAP-MOD06-22): evidence for the person who decides, never an action, written
            // by the shared writer at trust.signal_weights' weight (seeded 1, set in A24).
            try {
              await recordTrustSignal(tx, {
                userId: session.user_id,
                signal: 'banned_face_match',
                sourceRef: session.id,
              });
            } catch (error) {
              // An admin took the weight out of trust.signal_weights: nothing is written, the
              // session still goes to a person, and the job does not fail over it.
              if (!(error instanceof TrustSignalWeightMissing)) throw error;
              logger.warn('banned_face_match has no weight: no trust signal written', {
                session_id: session.id,
              });
            }
          }
          if (banned || searchFailed) {
            await tx.execute(
              sql`UPDATE liveness_sessions SET sent_to_manual_review = true WHERE id = ${session.id}::uuid`,
            );
          }
          return { links: matches.length, banned: banned || searchFailed };
        });
        return linked;
      }

      // The re-match: media accepted before there was a template to match against.
      async function rematch(session: SessionRow, linked: { links: number; banned: boolean }) {
        const storage = deps.storage();
        const matcher = deps.faceMatcher(database);
        let mismatched = 0;
        for (const asset of await activeMedia(database, session.user_id)) {
          if (!asset.review_key || !storage.ok) continue;
          const bytes = await getObjectBytes(
            storage.targets.variants,
            asset.review_key,
            signal ? { signal } : {},
          );
          if (!bytes) continue;
          const face = await matcher.compare({
            userId: session.user_id,
            kind: asset.kind,
            rendition: {
              name: 'review',
              mime: asset.review_mime ?? 'application/octet-stream',
              bytes,
            },
          });
          if (face.result !== 'no_match' && face.result !== 'manual_review') {
            // P-1024: recorded, so a retry after a crash does not match it again.
            await withWorkerTx(database, (tx) =>
              tx.execute(sql`
              UPDATE media_assets SET face_match = ${face.result}::face_match_t,
                     face_match_score = ${face.score}, face_count = ${face.faceCount}
               WHERE id = ${asset.id}::uuid AND status = 'active' AND face_match = 'not_required'`),
            );
            continue;
          }
          mismatched += 1;
          await withWorkerTx(database, async (tx) => {
            const [still] = await tx.execute(sql`
            SELECT 1 FROM media_assets WHERE id = ${asset.id}::uuid AND status = 'active' FOR UPDATE`);
            if (!still) return;
            // Rule 10: no longer shown; it waits for the member's review request or a moderator.
            await tx.execute(sql`
            UPDATE media_assets SET face_match = ${face.result}::face_match_t,
                   face_match_score = ${face.score}, face_count = ${face.faceCount}, status = 'processing'
             WHERE id = ${asset.id}::uuid`);
            if (face.result === 'no_match') {
              await tx.execute(sql`DELETE FROM profile_media WHERE media_id = ${asset.id}::uuid`);
            } else {
              await tx.execute(sql`
              UPDATE profile_media SET hidden_reason = 'moderation'
               WHERE media_id = ${asset.id}::uuid AND NOT is_main`);
              await openCase(tx, session.user_id, asset.id);
            }
            await recomputeProfileStrength(
              tx,
              session.user_id,
              await strengthPlanOfRole(tx, session.user_id),
            );
          });
        }
        logger.info('face template stored', {
          session_id: session.id,
          links: linked.links,
          manual_review: linked.banned,
          mismatched,
          resumed: !due,
        });
      }
    },
  });
