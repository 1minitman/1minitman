import { allowIdle, idleAllowanceMs, withWorkerTx, type Database } from '@1minitman/db';
import { deleteObject } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { cmsRenditionKey } from '../jobs/cms-media-process';
import { bounded, EVIDENCE_DELETE_TIMEOUT_MS } from '../jobs/evidence-purge';
import { variantKeys } from '../media/purge';
import type { MediaStorage, MediaTargets } from '../media/settings';
import type { JobContext } from '../platform/job';
import {
  SiteDeployPlaceholderError,
  type SiteDeployer,
  type SiteDeployerSource,
} from '../site/deployer';
import { rowsByRuleOf, type RetentionCounts, type RetentionPart } from './parts';

// The CMS media part of `retention.purge` (P-1070; TRX-846; migration 0319; M10 stage 2). The
// website's media library (`media_library`) keeps its original in the quarantine bucket at
// `storage_key` and its renditions in variants (`renditions`); nothing was ever deleted. Two
// cohorts, two clocks:
//
// - A withdrawn story's photos (`image_id`, `photo_ids` of a story whose consent is withdrawn, and
//   since P-1187 every item promoted for it, `source_story_id`, in photo_ids or not:
//   `consent_status`, `withdrawn_at`, or a partner's `story_consents.withdrawn_at`). Chosen by the
//   story, not by `archived_at`, so a photo stage 1 left unarchived (erasure's stories step, or a
//   story archived before the withdrawal) is found too: the part archives it first. Due
//   `retention.story_withdrawn_media_hours` (0319: 24, story_consents' "removed within 24 h") after
//   the earliest withdrawal, even if another page names it (the consent is gone; the export drops
//   it and the validator refuses a republish). Kept, and counted in `held`, while a legal hold
//   covers one of the story's consents: its member (`user`) or its contact submission.
// - Every other archived item: due `retention.cms_archived_media_days` after `archived_at`, and
//   only once that key is set (0319 seeds it unset: counsel sets it). Kept, and counted in
//   `keptLive`, while media_library_live_uses() is true; never purged while an investor document
//   or a press item names it (both kept permanently).
//
// One item per transaction: it is claimed (`FOR UPDATE SKIP LOCKED`) and still due and not held,
// its original and every rendition are deleted (a missing object counts as deleted; each call
// bounded), then its row (every foreign key to it is ON DELETE SET NULL). A storage failure rolls
// the transaction back, so the row stays for the next run. Counts only, never ids.
//
// GAP-MOD15-34 (P-1128, TRX-902; MOD-15-OPS-01): the website's CDN copy of the item is purged too,
// by the prefix siteMediaPrefix(id), after the storage deletes and before the row goes. The
// placeholder deployer (no CDN copy exists without OPS-01) skips it; an unavailable or refusing
// host throws, which rolls the item's transaction back, so it waits for the next run.
//
// GAP-MOD15-33 (P-1180, TRX-954): a third cohort, abandoned uploads. An item still `uploading`
// (its upload URL was issued, the complete check never passed) or `rejected` (the complete check
// failed) is due ABANDONED_UPLOAD_HOURS after `created_at`, when the upload URL was issued. The
// URL lives at most an hour (media.upload.url_ttl_seconds, 60..3600), so nothing due can still be
// uploading. Kept, and counted in `keptAttached`, while any content names it, draft or live
// (ATTACHED). Its original goes the same way as the other cohorts (a rejected upload's was
// usually deleted by the API already: a missing object counts as deleted); it has no renditions
// (cms.media.process takes only ready items) and never reached the website, so no CDN purge.

/**
 * The site path prefix of a library item's files on the website CDN: the key its renditions are
 * written under, `cms/{id}/` (cmsRenditionKey, apps/worker/src/jobs/cms-media-process.ts:87, the
 * same shape as the API's cmsMediaKey, apps/api/src/modules/cms/domain/media.ts:108), at the site
 * root. Assumes the site build serves renditions at that path (plan open question 2).
 */
export const siteMediaPrefix = (id: string) => `/${cmsRenditionKey(id, '')}`;

/** Items claimed per query; the part loops until a batch purges nothing. */
export const CMS_MEDIA_BATCH = 100;

export const STORY_WITHDRAWN_MEDIA_HOURS_KEY = 'retention.story_withdrawn_media_hours';
/** story_consents: removed within 24 h of a withdrawal; used when the key is missing or not a number. */
export const STORY_WITHDRAWN_MEDIA_HOURS_FALLBACK = 24;
export const STORY_WITHDRAWN_MEDIA_HOURS_MIN = 1;
export const STORY_WITHDRAWN_MEDIA_HOURS_MAX = 720;

export const CMS_ARCHIVED_MEDIA_DAYS_KEY = 'retention.cms_archived_media_days';
export const CMS_ARCHIVED_MEDIA_DAYS_MIN = 30;
export const CMS_ARCHIVED_MEDIA_DAYS_MAX = 3650;

/**
 * GAP-MOD15-33 (P-1180, TRX-954): hours after `created_at` that an upload left `uploading` or
 * `rejected` is purged. Ruled 24 h by the coordinator on 28 Dec 2026: no source names a period,
 * and keeping unattached personal media for less time only reduces exposure. A constant, not a
 * setting; the owner is told.
 */
export const ABANDONED_UPLOAD_HOURS = 24;

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.trunc(value)));

/** The hours: the fallback when the value is not a number, else a whole number within the bounds. */
export const parseStoryWithdrawnMediaHours = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? clamp(value, STORY_WITHDRAWN_MEDIA_HOURS_MIN, STORY_WITHDRAWN_MEDIA_HOURS_MAX)
    : STORY_WITHDRAWN_MEDIA_HOURS_FALLBACK;

/** The days, or null while the key is not set (or not a number): the general cohort waits. */
export const parseCmsArchivedMediaDays = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value)
    ? clamp(value, CMS_ARCHIVED_MEDIA_DAYS_MIN, CMS_ARCHIVED_MEDIA_DAYS_MAX)
    : null;

const readKey = async (database: Database, key: string): Promise<unknown> => {
  const [row] = (await database.db.execute(sql`
    SELECT value FROM remote_config WHERE key = ${key}`)) as unknown as { value: unknown }[];
  return row?.value ?? null;
};

export interface CmsMediaCounts {
  /** Withdrawn-story photos deleted (objects and row). */
  purgedWithdrawn: number;
  /** Other archived items deleted (objects and row). */
  purgedArchived: number;
  /** Withdrawn-story photos found unarchived and archived by this run. */
  archived: number;
  /** Withdrawn-story photos due but kept by a legal hold. */
  held: number;
  /** Archived items past their days but still named by live content. */
  keptLive: number;
  /** GAP-MOD15-33: uploads left uploading or rejected past their hours, deleted (objects and row). */
  purgedAbandoned: number;
  /** GAP-MOD15-33: uploads left uploading or rejected past their hours but named by content. */
  keptAttached: number;
  /** P-1394 (0373): objects listed in media_object_deletions deleted this run, their rows gone. */
  retriedDeleted: number;
  /** P-1394: listed objects whose delete failed again this run (their attempts counted). */
  retryFailed: number;
}

export interface CmsMediaOptions {
  signal?: AbortSignal;
  /** Tests only: rows per query. */
  batchSize?: number;
  /** Tests only: the bound on one storage delete. */
  deleteTimeoutMs?: number;
  /** Tests only: consider these library items and no others (the suites share a database). */
  onlyMediaIds?: readonly string[];
  /**
   * Tests only: retry these media_object_deletions rows and no others. With `onlyMediaIds` given
   * and this absent, no listed object is retried.
   */
  onlyDeletionIds?: readonly string[];
  /** GAP-MOD15-34: the website deployer whose CDN copy is purged; absent, none is. */
  site?: SiteDeployer;
}

const uuidLiteral = (ids: readonly string[] | undefined): string | null =>
  ids ? `{${ids.join(',')}}` : null;

/**
 * Story `s` names library item `m`, or `m` was promoted for `s` from its share (P-1187, 0344): a
 * photo dropped from photo_ids is still the couple's, so a withdrawal deletes it too.
 */
const NAMES = sql`(s.image_id = m.id OR m.id = ANY (s.photo_ids) OR m.source_story_id = s.id)`;
/** Story `s`'s consent is withdrawn. */
const WITHDRAWN = sql`(s.consent_status = 'withdrawn' OR s.withdrawn_at IS NOT NULL
  OR EXISTS (SELECT 1 FROM story_consents c
              WHERE c.story_id = s.id AND c.withdrawn_at IS NOT NULL))`;
/** Item `m` is a withdrawn story's photo (cohort a). */
const STORY_PHOTO = sql`EXISTS (SELECT 1 FROM stories s WHERE ${NAMES} AND ${WITHDRAWN})`;

/**
 * Cohort a: a withdrawn story's photo past its hours. The earliest withdrawal starts the clock; a
 * story marked withdrawn with no withdrawal time anywhere starts it when the photo was archived
 * (this part archives such a photo first), so it never waits for ever.
 */
const withdrawnDue = (hours: number) => sql`EXISTS (
  SELECT 1 FROM stories s
   WHERE ${NAMES} AND ${WITHDRAWN}
     AND COALESCE(LEAST(s.withdrawn_at,
                        (SELECT min(c.withdrawn_at) FROM story_consents c WHERE c.story_id = s.id)),
                  m.archived_at)
         < now() - make_interval(hours => ${hours}::int))`;

/** What keeps a withdrawn story's photo: a hold on a consent's member or contact submission. */
const HELD = sql`EXISTS (
  SELECT 1 FROM stories s JOIN story_consents c ON c.story_id = s.id
   WHERE ${NAMES} AND ${WITHDRAWN}
     AND ((c.user_id IS NOT NULL AND has_legal_hold('user', c.user_id))
          OR (c.submission_id IS NOT NULL
              AND has_legal_hold('contact_submission', c.submission_id))))`;

/** Never purged by age: an investor document or a press item names it (both permanent). */
const EXEMPT = sql`(
  EXISTS (SELECT 1 FROM investor_documents d
           WHERE d.file_id = m.id OR m.id = ANY (d.attachment_ids))
  OR EXISTS (SELECT 1 FROM press_items p
              WHERE p.file_id = m.id OR p.logo_id = m.id OR m.id = ANY (p.attachment_ids)))`;

/** Cohort b: an archived item past the days (never while the key is unset), not exempt. */
const archivedDue = (days: number | null) => sql`(
  m.archived_at IS NOT NULL AND NOT ${STORY_PHOTO}
  AND ${days}::int IS NOT NULL
  AND m.archived_at < now() - make_interval(days => ${days}::int)
  AND NOT ${EXEMPT})`;

const LIVE = sql`media_library_live_uses(m.id)`;

/** Cohort c (GAP-MOD15-33): an upload left uploading or rejected, past its hours. */
const ABANDONED_DUE = sql`(m.status IN ('uploading', 'rejected')
  AND m.created_at < now() - make_interval(hours => ${ABANDONED_UPLOAD_HOURS}::int))`;

/**
 * Any content names item `m`, draft or live: the API's mediaUsage() fields (media foreign keys,
 * investor and press id arrays, a dark variant, block and section content; media-store.ts), with
 * story photos, article bodies and Open Graph images, plus every live use and snapshot
 * (media_library_live_uses(), which also covers items approved or scheduled to go live).
 */
const ATTACHED = sql`(
  EXISTS (SELECT 1 FROM site_pages x WHERE x.og_image_id = m.id)
  OR EXISTS (SELECT 1 FROM stories x WHERE x.image_id = m.id OR m.id = ANY (x.photo_ids))
  OR EXISTS (SELECT 1 FROM investor_documents x
              WHERE x.file_id = m.id OR m.id = ANY (x.attachment_ids))
  OR EXISTS (SELECT 1 FROM press_items x
              WHERE x.file_id = m.id OR x.logo_id = m.id OR m.id = ANY (x.attachment_ids))
  OR EXISTS (SELECT 1 FROM journal_authors x WHERE x.photo_id = m.id)
  OR EXISTS (SELECT 1 FROM journal_articles x
              WHERE x.hero_image_id = m.id OR x.seo ->> 'og_image' = m.id::text
                 OR x.body::text LIKE '%' || m.id::text || '%')
  OR EXISTS (SELECT 1 FROM media_library x WHERE x.dark_variant_id = m.id)
  OR EXISTS (SELECT 1 FROM site_blocks x WHERE x.content::text LIKE '%' || m.id::text || '%')
  OR EXISTS (SELECT 1 FROM site_page_sections x
              WHERE x.inline_content::text LIKE '%' || m.id::text || '%')
  OR ${LIVE})`;

interface Selectors {
  scope: ReturnType<typeof sql>;
  /** Cohort a, due and not held. */
  withdrawn: ReturnType<typeof sql>;
  /** Cohort b, due and not named live. */
  archived: ReturnType<typeof sql>;
  /** Cohort c, due and named by no content. */
  abandoned: ReturnType<typeof sql>;
}

type Cohort = 'withdrawn' | 'abandoned' | 'archived';

interface Claimed {
  storage_key: string;
  renditions: unknown;
  cohort: Cohort;
}

/** One item in its own transaction; answers which cohort it was purged in, or null. */
const purgeOne = (
  database: Database,
  targets: MediaTargets,
  id: string,
  selectors: Selectors,
  timeoutMs: number,
  signal?: AbortSignal,
  site?: SiteDeployer,
): Promise<Cohort | null> =>
  withWorkerTx(database, async (tx) => {
    const [row] = (await tx.execute(sql`
      SELECT m.storage_key, m.renditions,
             CASE WHEN ${selectors.withdrawn} THEN 'withdrawn'
                  WHEN ${selectors.abandoned} THEN 'abandoned'
                  ELSE 'archived' END AS cohort
        FROM media_library m
       WHERE m.id = ${id}::uuid AND ${selectors.scope}
         AND (${selectors.withdrawn} OR ${selectors.archived} OR ${selectors.abandoned})
       FOR UPDATE OF m SKIP LOCKED`)) as unknown as Claimed[];
    if (!row) return null;
    const remove = (target: MediaTargets[keyof MediaTargets], objectKey: string) =>
      bounded((bound) => deleteObject(target, objectKey, { signal: bound }), timeoutMs, signal);
    await remove(targets.quarantine, row.storage_key);
    // The raw query hands jsonb back as text.
    const renditions: unknown =
      typeof row.renditions === 'string' ? JSON.parse(row.renditions) : row.renditions;
    // P-1390: the R2 deletes and the CDN purge run back to back inside this transaction, each
    // bounded by the run's R2 timeout; P-1393 runs them after it.
    await allowIdle(
      tx,
      idleAllowanceMs(timeoutMs, 2 + variantKeys(renditions).length),
      'R2 deletes and CDN purge',
    );
    for (const key of variantKeys(renditions)) await remove(targets.variants, key);
    // An abandoned upload was never ready, so never published: no CDN copy to purge.
    if (site && row.cohort !== 'abandoned') {
      try {
        await bounded(
          (bound) => site.purge({ prefixes: [siteMediaPrefix(id)] }, bound),
          timeoutMs,
          signal,
        );
      } catch (error) {
        // No CDN copy exists while the deployer is a placeholder; anything else keeps the row.
        if (!(error instanceof SiteDeployPlaceholderError)) throw error;
      }
    }
    await tx.execute(sql`DELETE FROM media_library WHERE id = ${id}::uuid`);
    return row.cohort;
  });

/** Purges every due item, batch by batch, until a batch purges nothing or the signal aborts. */
export const purgeCmsMedia = async (
  database: Database,
  targets: MediaTargets,
  {
    signal,
    batchSize = CMS_MEDIA_BATCH,
    deleteTimeoutMs = EVIDENCE_DELETE_TIMEOUT_MS,
    onlyMediaIds,
    onlyDeletionIds,
    site,
  }: CmsMediaOptions = {},
): Promise<CmsMediaCounts> => {
  const hours = parseStoryWithdrawnMediaHours(
    await readKey(database, STORY_WITHDRAWN_MEDIA_HOURS_KEY),
  );
  const days = parseCmsArchivedMediaDays(await readKey(database, CMS_ARCHIVED_MEDIA_DAYS_KEY));
  const ids = uuidLiteral(onlyMediaIds);
  const scope = sql`(${ids}::uuid[] IS NULL OR m.id = ANY (${ids}::uuid[]))`;
  const selectors: Selectors = {
    scope,
    withdrawn: sql`(${withdrawnDue(hours)} AND NOT ${HELD})`,
    archived: sql`(${archivedDue(days)} AND NOT ${LIVE})`,
    abandoned: sql`(${ABANDONED_DUE} AND NOT ${ATTACHED})`,
  };
  const counts: CmsMediaCounts = {
    purgedWithdrawn: 0,
    purgedArchived: 0,
    archived: 0,
    held: 0,
    keptLive: 0,
    purgedAbandoned: 0,
    keptAttached: 0,
    retriedDeleted: 0,
    retryFailed: 0,
  };

  // A withdrawn story's photo stage 1 left unarchived is archived first, due or not, so it is no
  // longer exported, granted or reused while it waits.
  const archived = (await withWorkerTx(database, (tx) =>
    tx.execute(sql`
      UPDATE media_library m
         SET archived_at = now(), version = m.version + 1, updated_at = now()
       WHERE m.archived_at IS NULL AND ${scope} AND ${STORY_PHOTO}
      RETURNING m.id`),
  )) as unknown as unknown[];
  counts.archived = archived.length;

  for (;;) {
    if (signal?.aborted) break;
    const due = (await database.db.execute(sql`
      SELECT m.id::text AS id FROM media_library m
       WHERE ${scope}
         AND (${selectors.withdrawn} OR ${selectors.archived} OR ${selectors.abandoned})
       ORDER BY m.archived_at, m.id LIMIT ${batchSize}`)) as unknown as { id: string }[];
    if (due.length === 0) break;
    let batch = 0;
    for (const { id } of due) {
      if (signal?.aborted) break;
      const cohort = await purgeOne(
        database,
        targets,
        id,
        selectors,
        deleteTimeoutMs,
        signal,
        site,
      );
      if (cohort === 'withdrawn') counts.purgedWithdrawn += 1;
      if (cohort === 'archived') counts.purgedArchived += 1;
      if (cohort === 'abandoned') counts.purgedAbandoned += 1;
      if (cohort) batch += 1;
    }
    // Every row was taken by another run or stopped being due: leave the rest to it.
    if (batch === 0 || due.length < batchSize) break;
  }

  // P-1394 (0373, TRX-1169): objects whose delete failed after their row's transaction (a story
  // photo unpromoted in the console) are tried again, one at a time and each bounded; a deleted one
  // (a missing object counts) loses its row, a failed one counts an attempt. No transaction is open
  // while storage is called. ops.checks alerts while one has failed three times or more.
  const deletionScope =
    onlyMediaIds && !onlyDeletionIds
      ? sql`false`
      : onlyDeletionIds
        ? sql`d.id = ANY (${uuidLiteral(onlyDeletionIds)}::uuid[])`
        : sql`true`;
  const listed = (await database.db.execute(sql`
    SELECT d.id::text AS id, d.bucket, d.storage_key FROM media_object_deletions d
     WHERE ${deletionScope}
     ORDER BY d.last_attempt_at NULLS FIRST, d.requested_at, d.id
     LIMIT ${batchSize}`)) as unknown as {
    id: string;
    bucket: keyof MediaTargets;
    storage_key: string;
  }[];
  for (const object of listed) {
    if (signal?.aborted) break;
    try {
      await bounded(
        (bound) => deleteObject(targets[object.bucket], object.storage_key, { signal: bound }),
        deleteTimeoutMs,
        signal,
      );
      await database.db.execute(
        sql`DELETE FROM media_object_deletions WHERE id = ${object.id}::uuid`,
      );
      counts.retriedDeleted += 1;
    } catch {
      await database.db.execute(sql`
        UPDATE media_object_deletions
           SET attempts = attempts + 1, last_attempt_at = now()
         WHERE id = ${object.id}::uuid`);
      counts.retryFailed += 1;
    }
  }

  const [row] = (await database.db.execute(sql`
    SELECT count(*) FILTER (WHERE ${withdrawnDue(hours)} AND ${HELD})::int AS held,
           count(*) FILTER (WHERE ${archivedDue(days)} AND ${LIVE})::int AS kept_live,
           count(*) FILTER (WHERE ${ABANDONED_DUE} AND ${ATTACHED})::int AS kept_attached
      FROM media_library m WHERE ${scope}`)) as unknown as {
    held: number;
    kept_live: number;
    kept_attached: number;
  }[];
  counts.held = Number(row?.held ?? 0);
  counts.keptLive = Number(row?.kept_live ?? 0);
  counts.keptAttached = Number(row?.kept_attached ?? 0);
  return counts;
};

export interface CmsMediaPartDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => MediaStorage;
  appEnv: string;
  /** GAP-MOD15-34 (P-1128): the website deployer, read at run time; absent, no CDN purge. */
  site?: SiteDeployerSource;
  /** Tests only. */
  options?: Pick<
    CmsMediaOptions,
    'batchSize' | 'deleteTimeoutMs' | 'onlyMediaIds' | 'onlyDeletionIds'
  >;
}

/**
 * The part `retention.purge` runs (MOD-15's data, P-1070). Without storage settings it is skipped
 * in `local` and fails elsewhere, as the media and age-check ID parts.
 */
export const cmsArchivedMediaPart = (deps: CmsMediaPartDeps): RetentionPart => ({
  name: 'cms-media',
  // The retention registry rule it enforces (P-1070, TRX-846; DB-06 silent).
  rules: ['cms_archived_media'],
  // P-1333: items deleted in each cohort; not `archived` (archived, not deleted), `held`,
  // `keptLive` or `keptAttached` (kept).
  rowsByRule: rowsByRuleOf({
    cms_archived_media: ['purgedWithdrawn', 'purgedArchived', 'purgedAbandoned'],
  }),
  owner: 'MOD-15',
  async run(context: JobContext): Promise<RetentionCounts> {
    const storage = deps.storage();
    if (!storage.ok) {
      if (deps.appEnv === 'local') {
        context.logger.warn('retention.purge cms-media skipped: not configured', {
          missing: storage.missing,
        });
        return { skipped: 1 };
      }
      throw new Error(
        `retention.purge cms-media is not configured: set ${storage.missing.join(', ')}`,
      );
    }
    const site = deps.site ? await deps.site(context.database) : undefined;
    const counts = await purgeCmsMedia(context.database, storage.targets, {
      ...deps.options,
      ...(site ? { site } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
    });
    return { ...counts };
  },
});
