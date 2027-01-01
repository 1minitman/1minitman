import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { errorLabel, type Logger } from '../../../platform/logger';
import type { ObjectStorage } from '../../../platform/storage';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { contentIssue, fieldErrorsOf, type ContentIssue } from '../domain/content';
import { cmsMediaKey } from '../domain/media';
import { lockStory, serialise, writeEdit, type Row } from './cms-store';
import { ITEM, itemOf, mediaUsage } from './media-store';

/*
 * A story share's photos into its story (P-1187, TRX-961; GAP-MOD15-39; coordinator rulings of
 * 28 Dec 2026). P-1179 attached each share's photos (clean, stripped JPEG `story_photo` uploads)
 * to the share's `contact_submissions` row; nothing used them. Here an editor promotes up to three
 * into the story they wrote from that share, after ticking that no third party and no minor is
 * shown (`third_parties_checked`, GAP-MOD15-39). This is the only way into a story's photo_ids
 * (rule b; cms-store refuses any other id on save, restore and publish).
 *
 * Promote, in one audited transaction: the story is locked under its `ETag`; it must be active,
 * hold the `photos` scope and its consent reference. Each upload is locked and must be a clean,
 * stripped `story_photo` JPEG attached to a share whose partners' `story_consents` belong to this
 * story or to none yet (rule a: the share's consents are then linked to the story, so a partner's
 * later withdrawal reaches it through stories.withdraw), with no partner withdrawn and no legal
 * hold on the share or a partner. Each new photo is copied server-side within quarantine to
 * `cms/{id}/story-photo-N.jpg` and becomes a library item (rule c): an image, ready, not processed
 * (cms.media.process re-hashes and renders it; publish stays blocked by `media_unprocessed` while
 * production's transcoder is a placeholder, rule i), licence `model_release` with the story's
 * consent reference as its consent, release and licence reference, and its source upload and
 * story (0344). photo_ids takes the new ids, one audit row `cms.story.photos_promote` records the
 * tick. If the transaction fails, every copied object is deleted again (as media-store's discard).
 * An upload already promoted for this story answers its existing item (idempotent per upload).
 *
 * Un-promote (rule f), before the story was ever published: the item leaves photo_ids and is
 * deleted, its original and renditions too, so the share's upload can be promoted again. It is
 * deleted rather than archived: an archived item waits for `retention.cms_archived_media_days`,
 * which is unset (never purged), and a couple's photo should not stay for nothing.
 */

export const STORY_PHOTOS_PROMOTE_ACTION = 'cms.story.photos_promote';
export const STORY_PHOTOS_UNPROMOTE_ACTION = 'cms.story.photos_unpromote';
/** The check the tick attests (GAP-MOD15-39), recorded in the audit row. */
export const STORY_PHOTOS_CHECK = 'GAP-MOD15-39';
/** `stories.photo_ids` holds at most 3 [SQL]. */
const MAX_PHOTOS = 3;

export interface StoryPhotosPromoteInput {
  upload_ids: string[];
  third_parties_checked: boolean;
  alt_text_key: string;
}

export interface CmsStoryPhotoService {
  promote(
    context: AuditContext,
    storyId: string,
    token: string,
    input: StoryPhotosPromoteInput,
  ): Promise<{ story: Row; items: Row[] }>;
  unpromote(context: AuditContext, storyId: string, mediaId: string, token: string): Promise<Row>;
}

export interface CmsStoryPhotoDeps {
  database: Database;
  /** Absent (no storage settings): a promotion or an un-promotion answers 503 after its checks. */
  storage?: ObjectStorage;
  logger: Logger;
}

/**
 * A repeat that changes nothing: its answer leaves the transaction by this throw, which rolls it
 * back, because an audited admin transaction must write an audit row (and this one writes none).
 */
class Unchanged extends Error {
  constructor(readonly answer: { story: Row; items: Row[] }) {
    super('unchanged');
  }
}

const invalid = (issues: ContentIssue[]) =>
  new ProblemError('validation', { errors: fieldErrorsOf(issues) });

const uuids = (list: readonly string[]) => sql`${`{${list.join(',')}}`}::uuid[]`;

const photoIdsOf = (row: Row): string[] =>
  (Array.isArray(row.photo_ids) ? row.photo_ids : []).map(String);

/** Every `key` in an item's renditions (`[{ key, mime, bytes }]`, cms.media.process). */
const renditionKeys = (renditions: unknown): string[] => {
  const list: unknown =
    typeof renditions === 'string' ? (JSON.parse(renditions) as unknown) : renditions;
  return (Array.isArray(list) ? list : []).flatMap((r) =>
    r && typeof (r as { key?: unknown }).key === 'string' ? [(r as { key: string }).key] : [],
  );
};

interface UploadRow {
  id: string;
  purpose: string;
  mime_type: string;
  scan_status: string;
  exif_stripped: boolean;
  bytes: number;
  sha256: string | null;
  storage_key: string;
  attached_to_type: string | null;
  attached_to_id: string | null;
}

/** The story checks: active consent, the photos scope, the couple's release on record. */
const storyIssues = (story: Row): ContentIssue[] => {
  const issues: ContentIssue[] = [];
  if (story.consent_status !== 'active' || story.withdrawn_at) {
    issues.push(
      contentIssue('consent_status', 'consent_withdrawn', "The story's consent was withdrawn"),
    );
  }
  const scopes = Array.isArray(story.consent_scopes) ? (story.consent_scopes as unknown[]) : [];
  if (!scopes.includes('photos')) {
    issues.push(
      contentIssue('consent_scopes', 'photo_scope', 'The couple did not agree to photos'),
    );
  }
  if (!story.consent_ref) {
    issues.push(
      contentIssue(
        'consent_ref',
        'required',
        "The couple's release (consent_ref) is needed before a photo is used",
      ),
    );
  }
  return issues;
};

/** One upload's own checks: purpose, scan, stripped metadata, type, attached to a share. */
const uploadIssue = (row: UploadRow | undefined, path: string): ContentIssue | null => {
  if (!row) return contentIssue(path, 'upload_unknown', 'No such upload');
  if (row.purpose !== 'story_photo') {
    return contentIssue(path, 'upload_purpose', 'Not a story photo upload');
  }
  if (row.scan_status !== 'clean') {
    return contentIssue(path, 'upload_not_clean', 'The upload has not passed its scan');
  }
  if (!row.exif_stripped) {
    return contentIssue(path, 'upload_not_stripped', 'The photo still has its metadata');
  }
  if (row.mime_type !== 'image/jpeg') {
    return contentIssue(path, 'upload_not_jpeg', 'Only a JPEG has its metadata stripped');
  }
  if (row.attached_to_type !== 'contact_submissions' || !row.attached_to_id || !row.sha256) {
    return contentIssue(path, 'upload_other_story', "Not a photo of this story's share");
  }
  return null;
};

export const createCmsStoryPhotoService = (deps: CmsStoryPhotoDeps): CmsStoryPhotoService => {
  const { database } = deps;
  const storage = (): ObjectStorage => {
    if (!deps.storage) {
      throw new ProblemError(
        'dependency_unavailable',
        { detail: 'Story photos are off: object storage is not set.' },
        { expected: true },
      );
    }
    return deps.storage;
  };

  /** Deletes a copied object again; a failure is logged and leaves it in quarantine. */
  const discard = async (key: string) => {
    try {
      await storage().delete({ bucket: 'quarantine', key });
    } catch (error) {
      deps.logger.warn('could not delete a copied story photo; it stays in quarantine', {
        error: errorLabel(error),
      });
    }
  };

  /** The items, in the order of `ids`, as the media library shows them. */
  const itemsOf = async (tx: Tx, ids: readonly string[]): Promise<Row[]> => {
    if (ids.length === 0) return [];
    const rows = (await tx.execute(sql`
      SELECT ${ITEM} FROM media_library m WHERE m.id = ANY(${uuids(ids)})`)) as unknown as Row[];
    const counts = new Map<string, number>();
    for (const use of await mediaUsage(tx, ids)) {
      counts.set(use.media_id, (counts.get(use.media_id) ?? 0) + 1);
    }
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [itemOf(row, counts.get(id) ?? 0)] : [];
    });
  };

  return {
    async promote(context, storyId, token, input) {
      // GAP-MOD15-39: nothing is checked or copied without the editor's tick.
      if (input.third_parties_checked !== true) {
        throw invalid([
          contentIssue(
            'third_parties_checked',
            'third_parties_unchecked',
            'Confirm that no one but the couple, and no minor, is shown (GAP-MOD15-39)',
          ),
        ]);
      }
      const uploadIds = input.upload_ids;
      if (new Set(uploadIds).size !== uploadIds.length) {
        throw invalid([contentIssue('upload_ids', 'invalid', 'Each upload once')]);
      }
      /**
       * P-1394 (TRX-1169): every check the promotion makes, and its plan (the new items' ids and
       * keys, and photo_ids), with nothing written. Run twice: before the copies, and again in the
       * transaction that writes, which keeps the first plan's new ids (`reuse`, by upload).
       */
      const plan = async (tx: Tx, reuse?: ReadonlyMap<string, string>) => {
        const story = await lockStory(tx, storyId, token);
        const refused = storyIssues(story);
        if (refused.length > 0) throw invalid(refused);

        const uploads = (await tx.execute(sql`
            SELECT id::text AS id, purpose, mime_type, scan_status, exif_stripped, bytes,
                   encode(sha256, 'hex') AS sha256, storage_key, attached_to_type,
                   attached_to_id::text AS attached_to_id
              FROM web_uploads WHERE id = ANY(${uuids(uploadIds)})
             ORDER BY id FOR UPDATE`)) as unknown as UploadRow[];
        const byId = new Map(uploads.map((u) => [u.id, u]));
        const issues: ContentIssue[] = [];
        const onEach = (reason: string, message: string) =>
          uploadIds.forEach((_, i) =>
            issues.push(contentIssue(`upload_ids.${i}`, reason, message)),
          );
        uploadIds.forEach((id, i) => {
          const issue = uploadIssue(byId.get(id), `upload_ids.${i}`);
          if (issue) issues.push(issue);
        });
        if (issues.length > 0) throw invalid(issues);

        // Rule a: one share, whose partners' consents belong to this story or to none yet.
        const shares = new Set(uploads.map((u) => u.attached_to_id!));
        if (shares.size > 1) {
          onEach('upload_other_story', 'The photos come from more than one share');
          throw invalid(issues);
        }
        const share = [...shares][0]!;
        const consents = (await tx.execute(sql`
            SELECT submission_id::text AS submission_id, story_id::text AS story_id,
                   withdrawn_at, user_id::text AS user_id
              FROM story_consents
             WHERE submission_id = ${share}::uuid OR story_id = ${storyId}::uuid
             ORDER BY id FOR UPDATE`)) as unknown as {
          submission_id: string | null;
          story_id: string | null;
          withdrawn_at: unknown;
          user_id: string | null;
        }[];
        const own = consents.filter((c) => c.submission_id === share);
        const elsewhere =
          own.length === 0 ||
          own.some((c) => c.story_id !== null && c.story_id !== storyId) ||
          consents.some((c) => c.story_id === storyId && c.submission_id !== share);
        // An upload promoted already for another story is not this story's either.
        const promoted = (await tx.execute(sql`
            SELECT id::text AS id, source_upload_id::text AS upload_id,
                   source_story_id::text AS story_id
              FROM media_library WHERE source_upload_id = ANY(${uuids(uploadIds)})
             FOR UPDATE`)) as unknown as {
          id: string;
          upload_id: string;
          story_id: string | null;
        }[];
        if (elsewhere || promoted.some((p) => p.story_id !== storyId)) {
          onEach('upload_other_story', "Not a photo of this story's share");
          throw invalid(issues);
        }
        if (own.some((c) => c.withdrawn_at !== null && c.withdrawn_at !== undefined)) {
          onEach('upload_consent_withdrawn', 'A partner withdrew or declined');
          throw invalid(issues);
        }
        const [hold] = (await tx.execute(sql`
            SELECT has_legal_hold('contact_submission', ${share}::uuid)
                OR EXISTS (SELECT 1 FROM story_consents c
                            WHERE c.submission_id = ${share}::uuid AND c.user_id IS NOT NULL
                              AND has_legal_hold('user', c.user_id)) AS held`)) as unknown as {
          held: boolean;
        }[];
        if (hold?.held) {
          onEach('upload_held', 'A legal hold covers the share');
          throw invalid(issues);
        }

        // The new items' ids, then photo_ids: the story's own first, the new ones after.
        const existing = new Map(promoted.map((p) => [p.upload_id, p.id]));
        const fresh: { upload: UploadRow; id: string }[] = [];
        for (const id of uploadIds) {
          if (existing.has(id)) continue;
          const kept = reuse?.get(id);
          const [made] = kept
            ? [{ id: kept }]
            : ((await tx.execute(sql`SELECT uuid_v7()::text AS id`)) as unknown as {
                id: string;
              }[]);
          fresh.push({ upload: byId.get(id)!, id: made!.id });
        }
        const mediaIds = uploadIds.map(
          (id) => existing.get(id) ?? fresh.find((f) => f.upload.id === id)!.id,
        );
        const before = photoIdsOf(story);
        const photoIds = [...before, ...mediaIds.filter((id) => !before.includes(id))];
        if (photoIds.length > MAX_PHOTOS) {
          throw invalid([
            contentIssue('upload_ids', 'too_many_photos', 'A story shows at most 3 photos'),
          ]);
        }

        const keys = new Map(
          fresh.map((f) => [
            f.id,
            cmsMediaKey(f.id, `story-photo-${photoIds.indexOf(f.id) + 1}.jpg`),
          ]),
        );
        return { story, share, fresh, mediaIds, before, photoIds, keys };
      };
      const copied: string[] = [];
      try {
        // The copies run with no transaction open (P-1394, TRX-1169; coordinator, 1 Jan 2027). The
        // first plan writes nothing, so it needs no transaction either: each read runs on its own
        // (MOD-01 rule 37 asks an audited transaction of writes; the second plan, which writes,
        // runs in one).
        const first = await plan(database.db as unknown as Tx);
        for (const { upload, id } of first.fresh) {
          const key = first.keys.get(id)!;
          // Listed first: a copy that fails half-way is deleted too (a missing object is fine).
          copied.push(key);
          await storage().copy(
            { bucket: 'quarantine', key: upload.storage_key },
            { bucket: 'quarantine', key },
          );
        }
        return await withAuditedAdminTx(database, context, async (tx, audit) => {
          const again = await plan(tx, new Map(first.fresh.map((f) => [f.upload.id, f.id])));
          // What was copied is what is written: a story or share that changed meanwhile is refused,
          // and the copies are discarded below.
          if (
            JSON.stringify(again.photoIds) !== JSON.stringify(first.photoIds) ||
            JSON.stringify(again.fresh.map((f) => f.id)) !==
              JSON.stringify(first.fresh.map((f) => f.id))
          ) {
            throw new ProblemError('illegal_state', {
              detail: 'The story changed while its photos were copied; try again.',
            });
          }
          const { story, share, fresh, mediaIds, before, photoIds, keys } = again;

          // Rule a: the share's consents now belong to this story.
          await tx.execute(sql`
            UPDATE story_consents SET story_id = ${storyId}::uuid
             WHERE submission_id = ${share}::uuid AND story_id IS NULL`);

          const consentRef = String(story.consent_ref);
          for (const { upload, id } of fresh) {
            const key = keys.get(id)!;
            await tx.execute(sql`
              INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, sha256, status,
                                         alt_text_key, decorative, licence, licence_ref,
                                         consent_ref, model_release_ref, is_real_member_or_model,
                                         uploaded_by, source_upload_id, source_story_id)
              VALUES (${id}::uuid, ${key}, 'image', 'image/jpeg', ${Number(upload.bytes)},
                      ${upload.sha256}, 'ready', ${input.alt_text_key}, false, 'model_release',
                      ${consentRef}, ${consentRef}, ${consentRef}, true,
                      ${context.actorKind === 'admin' ? sql`${context.adminId}::uuid` : sql`NULL`},
                      ${upload.id}::uuid, ${storyId}::uuid)`);
          }

          let after = story;
          const changed = JSON.stringify(photoIds) !== JSON.stringify(before);
          if (changed) {
            after = (await writeEdit(tx, context, 'stories', story, { photo_ids: photoIds })).after;
          }
          // A repeat that changes nothing answers the existing items and writes nothing.
          if (!changed && fresh.length === 0) {
            throw new Unchanged({ story: serialise(story), items: await itemsOf(tx, mediaIds) });
          }
          await audit({
            action: STORY_PHOTOS_PROMOTE_ACTION,
            targetType: 'stories',
            targetId: storyId,
            before: { photo_ids: before },
            after: {
              upload_ids: uploadIds,
              media_ids: mediaIds,
              third_parties_checked: true,
              check: STORY_PHOTOS_CHECK,
            },
            plain: ['photo_ids', 'upload_ids', 'media_ids', 'third_parties_checked', 'check'],
          });
          return { story: serialise(after), items: await itemsOf(tx, mediaIds) };
        });
      } catch (error) {
        if (error instanceof Unchanged) return error.answer;
        for (const key of copied) await discard(key);
        throw error;
      }
    },

    async unpromote(context, storyId, mediaId, token) {
      const store = storage();
      const done = await withAuditedAdminTx(database, context, async (tx, audit) => {
        const story = await lockStory(tx, storyId, token);
        // Rule f: only before the story was ever published (its page may have shown the photo).
        if (
          story.status === 'published' ||
          story.status === 'scheduled' ||
          story.live_revision_id ||
          story.published_at
        ) {
          throw new ProblemError('illegal_state', {
            detail: 'The story has been published or is scheduled: its photos stay.',
          });
        }
        const [item] = (await tx.execute(sql`
          SELECT storage_key, renditions, source_upload_id::text AS upload_id
            FROM media_library
           WHERE id = ${mediaId}::uuid AND source_story_id = ${storyId}::uuid
           FOR UPDATE`)) as unknown as {
          storage_key: string;
          renditions: unknown;
          upload_id: string | null;
        }[];
        if (!item) throw new ProblemError('not_found');
        if ((await mediaUsage(tx, [mediaId])).length > 0) {
          throw new ProblemError('illegal_state', {
            detail: 'Other content names this photo.',
          });
        }
        const before = photoIdsOf(story);
        const photoIds = before.filter((id) => id !== mediaId);
        let after = story;
        if (photoIds.length !== before.length) {
          after = (await writeEdit(tx, context, 'stories', story, { photo_ids: photoIds })).after;
        }
        await tx.execute(sql`DELETE FROM media_library WHERE id = ${mediaId}::uuid`);
        await audit({
          action: STORY_PHOTOS_UNPROMOTE_ACTION,
          targetType: 'stories',
          targetId: storyId,
          before: { photo_ids: before, media_id: mediaId },
          after: { photo_ids: photoIds, media_id: null, upload_id: item.upload_id },
          plain: ['photo_ids', 'media_id', 'upload_id'],
        });
        // P-1394 (TRX-1169; coordinator, 1 Jan 2027): the objects are deleted after this commits,
        // so no transaction waits on R2; each is recorded here first, so a delete that fails is
        // retried by the worker (retention.purge) until it goes, with an alert past three tries.
        const objects: { bucket: 'quarantine' | 'variants'; key: string }[] = [
          { bucket: 'quarantine', key: item.storage_key },
          ...renditionKeys(item.renditions).map((key) => ({ bucket: 'variants' as const, key })),
        ];
        for (const object of objects) {
          await tx.execute(sql`
            INSERT INTO media_object_deletions (bucket, storage_key, source)
            VALUES (${object.bucket}, ${object.key}, 'story_photo_unpromote')
            ON CONFLICT (bucket, storage_key) DO NOTHING`);
        }
        return { story: serialise(after), objects };
      });
      // A missing object counts as deleted. A failure leaves its row for the worker's retry.
      for (const object of done.objects) {
        try {
          await store.delete({ bucket: object.bucket, key: object.key });
          await database.db.execute(sql`
            DELETE FROM media_object_deletions
             WHERE bucket = ${object.bucket} AND storage_key = ${object.key}`);
        } catch (error) {
          deps.logger.warn('a story photo object was not deleted; the worker retries it', {
            error: errorLabel(error),
          });
        }
      }
      return done.story;
    },
  };
};
