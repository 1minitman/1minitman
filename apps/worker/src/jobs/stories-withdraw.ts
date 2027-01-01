import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import {
  deleteListedWith,
  listObjectDeletionsSql,
  r2DeleteTimeoutMs,
} from '../media/object-deletions';
import { defineJob } from '../platform/job';
import { quarantineObjects, storeRemover } from '../web-uploads/deletions';
import {
  openWebUploadStore,
  uuidList,
  type WebUploadObjectStore,
  type WebUploadStorage,
} from '../web-uploads/storage';

/*
 * `stories.withdraw` (MOD-15-WRK-02b, P-0858; TRX-632; DN-18; coordinator rulings of 23 Dec 2026).
 * Every 15 minutes (cron from migration 0259) it takes every story a partner has withdrawn from
 * (`story_consents.withdrawn_at`, set by the consent flow, MOD-15-API-09) and, as a repair, any
 * story marked withdrawn that is not archived (Q3). Each is withdrawn as `POST /cms/stories/{id}/
 * withdraw` does (P-0855): with every row of its translation group (the couple's consent covers
 * every locale), `consent_status = 'withdrawn'`, `withdrawn_at` and `status = 'archived'` through
 * the workflow guard, which takes the live snapshot offline (B2); a row that was live gets an
 * `unpublish` revision and an `unpublish` publish run, so `site.publish` purges its page within the
 * 24-hour SLA. Rows are locked in id order, so a run and an admin's withdrawal cannot deadlock. An
 * archived, withdrawn story is never taken again. Ids and counts only in the log.
 *
 * P-1054 (TRX-830, M10 stage 1): the story's photos (`image_id`, `photo_ids`, the couple's own,
 * consented) are archived in the media library with it, so they are no longer exported, granted
 * or reused; the API refuses to unarchive one while a withdrawn story uses it. Deleting their
 * objects is stage 2 (a retention period counsel sets).
 *
 * P-1187 (TRX-961): a photo promoted from the story's share (`media_library.source_story_id`, 0344)
 * is the story's photo even once an editor dropped it from photo_ids, so it is archived here too
 * and the cms-media retention part deletes it within 24 h.
 *
 * P-1179 (TRX-953, GAP-MOD15-30; coordinator, 28 Dec 2026): the photos a story share attached
 * (`web_uploads` on the share's `contact_submissions` row) are deleted, object then row, once
 * either partner has withdrawn or declined (`story_consents.withdrawn_at`), well within DN-18's
 * 24 h. Kept while a legal hold covers the submission, as `web_uploads.purge` and
 * `contact.retention` keep them. One upload per transaction (FOR UPDATE SKIP LOCKED, the
 * condition checked again), which deletes the row and lists its object in media_object_deletions
 * (`stories_withdraw`). P-1406 (TRX-1181): the object is deleted once that commits, bounded by
 * `vendors.r2.timeout_ms`; one that fails stays listed for the retry in `retention.purge`. One
 * audit row per deleted upload, its id and why only. Runs after the stories, so a missing bucket
 * setting never holds a story online.
 */

export const STORIES_WITHDRAW_JOB = 'stories.withdraw';

export interface StoriesWithdrawOptions {
  /** Tests only: consider these stories and no others (the suites share a database). */
  onlyIds?: readonly string[];
}

/**
 * A story due: a partner withdrew, or it is marked withdrawn, and the story is still not archived
 * and marked withdrawn, or one of its photos is still in use. P-1054 (M10): a story archived before
 * the withdrawal (by an editor, or by erasure, which archives the story but not its photos) is due
 * until its photos are archived too.
 */
const DUE = sql`(s.consent_status = 'withdrawn'
    OR EXISTS (SELECT 1 FROM story_consents c WHERE c.story_id = s.id AND c.withdrawn_at IS NOT NULL))
  AND (s.status <> 'archived' OR s.consent_status <> 'withdrawn'
    OR EXISTS (SELECT 1 FROM media_library m
                WHERE (m.id = s.image_id OR m.id = ANY (s.photo_ids) OR m.source_story_id = s.id)
                  AND m.archived_at IS NULL))`;

/** Archives a withdrawn story's photos in the media library (P-1054, M10); answers how many. */
export const archiveStoryPhotos = async (
  tx: Parameters<Parameters<typeof withWorkerTx>[1]>[0],
  storyId: string,
): Promise<number> => {
  const archived = (await tx.execute(sql`
    UPDATE media_library m
       SET archived_at = now(), version = m.version + 1, updated_at = now()
      FROM stories s
     WHERE s.id = ${storyId}::uuid
       AND (m.id = s.image_id OR m.id = ANY (s.photo_ids) OR m.source_story_id = s.id)
       AND m.archived_at IS NULL
    RETURNING m.id`)) as unknown as unknown[];
  return archived.length;
};

export const withdrawStories = async (
  database: Database,
  options: StoriesWithdrawOptions = {},
): Promise<{ stories: number; unpublished: number }> => {
  const scope = options.onlyIds ? `{${options.onlyIds.join(',')}}` : null;
  const due = (await database.db.execute(sql`
    SELECT s.id::text AS id FROM stories s
     WHERE ${DUE} AND (${scope}::uuid[] IS NULL OR s.id = ANY (${scope}::uuid[]))
     ORDER BY s.id`)) as unknown as { id: string }[];
  const outcome = { stories: 0, unpublished: 0 };
  for (const { id } of due) {
    const done = await withWorkerTx(database, async (tx) => {
      const [first] = (await tx.execute(sql`
        SELECT translation_group_id::text AS group_id FROM stories WHERE id = ${id}::uuid`)) as unknown as {
        group_id: string | null;
      }[];
      if (!first) return { stories: 0, unpublished: 0 };
      const rows = (await tx.execute(sql`
        SELECT s.id::text AS id, s.version, s.live_revision_id IS NOT NULL AS live,
               s.status <> 'archived' OR s.consent_status <> 'withdrawn' AS open
          FROM stories s
         WHERE s.id = ${id}::uuid
            OR (${first.group_id}::uuid IS NOT NULL AND s.translation_group_id = ${first.group_id}::uuid)
         ORDER BY s.id FOR UPDATE`)) as unknown as {
        id: string;
        version: number;
        live: boolean;
        open: boolean;
      }[];
      const counted = { stories: 0, unpublished: 0 };
      for (const story of rows.filter((r) => r.open)) {
        await tx.execute(sql`
          UPDATE stories
             SET consent_status = 'withdrawn', withdrawn_at = coalesce(withdrawn_at, now()),
                 status = 'archived'
           WHERE id = ${story.id}::uuid`);
        counted.stories += 1;
        await archiveStoryPhotos(tx, story.id);
        if (story.live) {
          // As the admin withdrawal: the unpublish is a revision holding the row as it now is (a
          // restore copies back only the fields an editor may set), then the site rebuilds.
          await tx.execute(sql`
            INSERT INTO content_revisions (entity_type, entity_id, version, kind, status, data)
            SELECT 'stories', ${story.id},
                   (SELECT coalesce(max(r.version), 0) + 1 FROM content_revisions r
                     WHERE r.entity_type = 'stories' AND r.entity_id = ${story.id}),
                   'unpublish', 'archived', to_jsonb(s)
              FROM stories s WHERE s.id = ${story.id}::uuid`);
          await tx.execute(sql`
            INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger)
            VALUES ('stories', ${story.id}, ${Math.max(1, Number(story.version))}, 'queued', 'unpublish')`);
          counted.unpublished += 1;
        }
      }
      // Already archived and withdrawn (erasure, or an earlier run): only the photos are left.
      for (const story of rows.filter((r) => !r.open)) await archiveStoryPhotos(tx, story.id);
      return counted;
    });
    outcome.stories += done.stories;
    outcome.unpublished += done.unpublished;
  }
  return outcome;
};

/** The audit action of a withdrawn share's deleted photo (P-1179). */
export const STORY_UPLOAD_PURGE_ACTION = 'stories.withdraw.upload';
/** Uploads listed per query; each is deleted in its own transaction. */
export const STORY_UPLOAD_PURGE_BATCH = 100;

export interface StoryUploadPurgeOptions {
  batchSize?: number;
  signal?: AbortSignal;
  /** Tests only: consider these submissions and no others (the suites share a database). */
  onlySubmissions?: readonly string[];
  /** Tests only: the bound on one storage delete; otherwise `vendors.r2.timeout_ms`. */
  deleteTimeoutMs?: number;
}

export interface StoryUploadPurgeOutcome {
  /** Uploads deleted (their rows). */
  uploads: number;
  /** P-1406: their objects whose delete failed after commit; listed for the retry. */
  objectsPending: number;
}

/** Deletes the photos of withdrawn or declined story shares (P-1179); answers how many. */
export const purgeWithdrawnStoryUploads = async (
  database: Database,
  store: WebUploadObjectStore,
  {
    batchSize = STORY_UPLOAD_PURGE_BATCH,
    signal,
    onlySubmissions,
    deleteTimeoutMs,
  }: StoryUploadPurgeOptions = {},
): Promise<StoryUploadPurgeOutcome> => {
  const scope = uuidList(onlySubmissions);
  const timeoutMs = await r2DeleteTimeoutMs(database, deleteTimeoutMs);
  const outcome: StoryUploadPurgeOutcome = { uploads: 0, objectsPending: 0 };
  for (;;) {
    if (signal?.aborted) break;
    // Due: attached to a story share a partner withdrew from or declined, and not under a legal
    // hold on that submission.
    const due = await database.sql<{ id: string }[]>`
      SELECT w.id::text AS id FROM web_uploads w
       WHERE w.attached_to_type = 'contact_submissions'
         AND EXISTS (SELECT 1 FROM story_consents c
                      WHERE c.submission_id = w.attached_to_id AND c.withdrawn_at IS NOT NULL)
         AND NOT has_legal_hold('contact_submission', w.attached_to_id)
         AND (${scope}::uuid[] IS NULL OR w.attached_to_id = ANY (${scope}::uuid[]))
       ORDER BY w.id
       LIMIT ${batchSize}`;
    if (due.length === 0) break;
    let deleted = 0;
    for (const { id } of due) {
      if (signal?.aborted) break;
      const listed = await database.sql.begin(async (tx) => {
        // Still due and not held: another run or a new hold may have come between.
        const [row] = await tx<{ storage_key: string; attached_to_id: string }[]>`
          SELECT w.storage_key, w.attached_to_id::text AS attached_to_id FROM web_uploads w
           WHERE w.id = ${id}::uuid AND w.attached_to_type = 'contact_submissions'
             AND EXISTS (SELECT 1 FROM story_consents c
                          WHERE c.submission_id = w.attached_to_id AND c.withdrawn_at IS NOT NULL)
             AND NOT has_legal_hold('contact_submission', w.attached_to_id)
           FOR UPDATE SKIP LOCKED`;
        if (!row) return null;
        const objects = quarantineObjects([row.storage_key]);
        await listObjectDeletionsSql(tx, 'stories_withdraw', objects);
        await tx`DELETE FROM web_uploads WHERE id = ${id}::uuid`;
        await tx`UPDATE contact_submissions SET attachment_ids = array_remove(attachment_ids, ${id}::uuid)
                  WHERE id = ${row.attached_to_id}::uuid`;
        await tx`
          INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, after)
          VALUES ('system', ${STORY_UPLOAD_PURGE_ACTION}, 'web_uploads', ${id},
                  jsonb_build_object('reason', 'story_withdrawn'))`;
        return objects;
      });
      if (listed === null) continue;
      const done = await deleteListedWith(database, storeRemover(store), listed, timeoutMs, signal);
      outcome.objectsPending += done.failed;
      deleted += 1;
      outcome.uploads += 1;
    }
    // Every row was taken by another run or stopped being due: leave the rest to it.
    if (deleted === 0) break;
  }
  return outcome;
};

export interface StoriesWithdrawDeps {
  /** The quarantine bucket of website uploads, read at run time (P-1179). */
  storage: () => WebUploadStorage;
  appEnv: string;
  /** Tests only: as `StoriesWithdrawOptions.onlyIds`. */
  onlyIds?: readonly string[];
  /** Tests only: as `StoryUploadPurgeOptions.onlySubmissions`. */
  onlySubmissions?: readonly string[];
}

export const createStoriesWithdraw = (deps: StoriesWithdrawDeps) =>
  defineJob({
    name: STORIES_WITHDRAW_JOB,
    async handle(_payload, { database, logger, signal }) {
      const outcome = await withdrawStories(
        database,
        deps.onlyIds ? { onlyIds: deps.onlyIds } : {},
      );
      if (outcome.stories > 0) logger.info('withdrawn stories taken offline', outcome);
      // After the stories: without bucket settings this is skipped (local) or fails (elsewhere),
      // and the stories above are already offline.
      const store = openWebUploadStore(STORIES_WITHDRAW_JOB, deps.storage(), deps.appEnv, logger);
      if (!store) return;
      const uploads = await purgeWithdrawnStoryUploads(database, store, {
        ...(signal ? { signal } : {}),
        ...(deps.onlySubmissions ? { onlySubmissions: deps.onlySubmissions } : {}),
      });
      if (uploads.uploads > 0) {
        logger.info('withdrawn story share photos deleted', {
          uploads: uploads.uploads,
          objects_pending: uploads.objectsPending,
        });
      }
    },
  });
