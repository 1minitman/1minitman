import { withWorkerTx, type Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { readWholeSetting } from '../config/settings';
import { PROCESSED_KIND_LIST, releaseRawUpload } from '../jobs/media-process';
import type { Logger } from '../platform/logger';
import { rowsByRuleOf, type RetentionCounts, type RetentionPart } from '../retention/parts';
import {
  deleteListedObjects,
  listObjectDeletions,
  r2DeleteTimeoutMs,
  type DeletionCounts,
  type ListedObject,
} from './object-deletions';
import {
  evidenceTargetsOf,
  type EvidenceTargets,
  type MediaStorage,
  type MediaTargets,
} from './settings';

// The media part of `retention.purge` (MOD-04-WRK-02, TRX-207; MOD-04 plan §3.1, §4.2;
// [TR §16.1]): soft-deleted media past `purge_after`, and prompt answers removed more than 30 days
// ago, leave R2 and the database; uploads never completed are soft-deleted first, so they stop
// holding a place under the member's media cap.
//
// P-1054 (TRX-830): media no member deleted but whose `purge_reason` date has passed (a rejection,
// a moderator's hide, a face that did not match, a failed upload, released chat media) is purged
// the same way (M2, M3); raw uploads still in quarantine after processing are deleted (M1); and an
// asset is also held while an age check, a report about it or an open moderation case refers to it.

/** Assets claimed per query; the part loops until none is left. */
export const PURGE_BATCH = 100;
/** Removed prompt answers are kept this long (plan §3.1: "removed rows 30 days"). */
export const REMOVED_ANSWER_DAYS = 30;
/**
 * A soft-deleted asset is purged this long after (plan §3.1: "soft delete 30 days") when
 * `media.soft_delete_days` is unset or not a whole number above 0; the API reads the same key.
 */
export const SOFT_DELETE_DAYS = 30;
/** The key the API's own soft delete reads (P-1000: the worker hard-coded 30 before). */
export const SOFT_DELETE_DAYS_KEY = 'media.soft_delete_days';
/** The presigned upload URL's life (migration 0052, 60–3600 s). */
export const UPLOAD_TTL_KEY = 'media.upload.url_ttl_seconds';
/** Used when the key is missing or unreadable: its seeded maximum, so the wait is never shorter. */
export const UPLOAD_TTL_FALLBACK_SECONDS = 3600;
/** How long after the URL expires an upload still in `quarantine` counts as abandoned. */
export const ABANDON_MARGIN_HOURS = 24;
/** P-1008 (TRX-784): the margin as a key, read when each run starts (migration 0290). */
export const ABANDON_MARGIN_SETTING = {
  key: 'media.upload.abandon_margin_hours',
  fallback: ABANDON_MARGIN_HOURS,
  min: 1,
  max: 168,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Held as evidence: a report or an appeal points at the asset. `appeal_evidence` refuses the delete
 * (RESTRICT), so the asset and its objects stay until MOD-09 releases the case (TRX-207). A
 * `report_evidence` row holds it only until `evidence.freeze` has settled it (P-1063, migration
 * 0316): once its file is copied (or was found gone), the evidence no longer needs the live asset,
 * and the row loses the link (ON DELETE SET NULL, which 0316's trigger allows only then). Held
 * under a legal hold on its member (`has_legal_hold('user', …)`, a hold waiting for approval
 * included): retention jobs keep the data while it is live [SQL legal_holds] (GAP-MOD10-90,
 * coordinator 15 Dec 2026).
 * P-1054 (TRX-830, M2): also held while an age check points at it, a report is about it (unless that
 * report's evidence row for it is frozen), or a moderation case on it is still open.
 */
// P-1054 with P-1063: a report whose subject is the media holds it unless that report's
// evidence row for the media is frozen ('copied' or 'source_missing' both count, coordinator
// 26 Dec 2026); a subject report with no evidence row holds it until the report is purged.
const notHeld = sql`NOT EXISTS (SELECT 1 FROM report_evidence r
                                 WHERE r.media_id = m.id AND r.frozen_state IS NULL)
                AND NOT EXISTS (SELECT 1 FROM appeal_evidence a WHERE a.media_id = m.id)
                AND NOT EXISTS (SELECT 1 FROM age_verification_requests av WHERE av.media_id = m.id)
                AND NOT EXISTS (SELECT 1 FROM reports rs
                                 WHERE rs.subject_type = 'media' AND rs.subject_id = m.id
                                   AND NOT EXISTS (SELECT 1 FROM report_evidence e
                                                    WHERE e.report_id = rs.id AND e.media_id = m.id
                                                      AND e.frozen_state IS NOT NULL))
                AND NOT EXISTS (SELECT 1 FROM moderation_cases c
                                 WHERE c.source_table = 'media_assets' AND c.source_id = m.id
                                   AND c.status NOT IN ('decided', 'closed'))
                AND NOT has_legal_hold('user', m.user_id)`;

/** Soft-deleted and past `purge_after`. */
const softDeletedDue = (now: Date) =>
  sql`m.deleted_at IS NOT NULL AND m.purge_after IS NOT NULL AND m.purge_after < ${now.toISOString()}::timestamptz`;

/**
 * P-1054 (M2, M3, M4): not deleted by the member, but scheduled for the purge (`purge_reason`) and
 * past its date. The `idx_media_purge` index serves it.
 */
const flaggedDue = (now: Date) =>
  sql`m.purge_reason IS NOT NULL AND m.purge_after IS NOT NULL AND m.purge_after < ${now.toISOString()}::timestamptz`;

/**
 * P-1054 (M1): a raw upload `media.process` no longer needs (the asset active, rejected, hidden or
 * waiting for a person) still marked in quarantine; a failed upload keeps it until its purge. A
 * member under a legal hold keeps it (coordinator ruling 2, 26 Dec 2026).
 */
const rawUploadDue = sql`m.raw_deleted_at IS NULL
  AND m.kind::text = ANY (${`{${PROCESSED_KIND_LIST.join(',')}}`}::text[])
  AND m.deleted_at IS NULL
  AND (m.status IN ('active', 'rejected', 'hidden')
       OR (m.status = 'processing' AND m.face_match <> 'pending' AND m.moderation_status <> 'pending'))
  AND NOT has_legal_hold('user', m.user_id)`;

/** The voice of a prompt answer removed before the cutoff, and of no live answer. */
const removedVoiceDue = (cutoff: Date) =>
  sql`EXISTS (SELECT 1 FROM prompt_answers pa WHERE pa.media_id = m.id AND pa.removed_at < ${cutoff.toISOString()}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM prompt_answers pa WHERE pa.media_id = m.id AND pa.removed_at IS NULL)`;

/**
 * The object keys in `variants`, which `media.process` writes as
 * `{"<rendition>": {"key": "u/<user>/<media>/<rendition>", "mime": …, "bytes": …}}` (MOD-04-WRK-01):
 * every string under a `key` property, at any depth, so a later nesting still purges.
 */
export const variantKeys = (variants: unknown): string[] => {
  const keys = new Set<string>();
  const walk = (value: unknown, property: string | null) => {
    if (typeof value === 'string') {
      if (property === 'key' && value.length > 0) keys.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, property);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [name, item] of Object.entries(value)) walk(item, name);
    }
  };
  walk(variants, null);
  return [...keys];
};

interface AssetRow {
  id: string;
  storage_key: string;
  variants: unknown;
  kind: string;
}

/**
 * The media targets, with the evidence targets an `evidence` asset's clean copy is deleted through
 * (P-1258, TRX-1032: the evidence token and bucket, and the media `originals` while a copy from
 * before the bucket was set may remain); absent, the media ones.
 */
export type PurgeTargets = MediaTargets & { evidence?: EvidenceTargets };

/** A ready storage's targets for the purge. */
export const purgeTargetsOf = (storage: {
  targets: MediaTargets;
  evidence?: EvidenceTargets;
}): PurgeTargets => ({ ...storage.targets, evidence: evidenceTargetsOf(storage) });

/**
 * The objects an asset names: its upload in quarantine, its original (an evidence file's through
 * the evidence targets, P-1258) and every rendition.
 */
const assetObjects = (row: AssetRow): ListedObject[] => {
  // The raw query hands jsonb back as text.
  const variants: unknown =
    typeof row.variants === 'string' ? JSON.parse(row.variants) : row.variants;
  return [
    { bucket: 'quarantine', key: row.storage_key },
    { bucket: row.kind === 'evidence' ? 'evidence_originals' : 'originals', key: row.storage_key },
    ...variantKeys(variants).map((key): ListedObject => ({ bucket: 'variants', key })),
  ];
};

/**
 * One asset, in its own transaction: the row is claimed (`FOR UPDATE SKIP LOCKED`) and still due,
 * its objects are listed (`media_purge`), and the row goes. A restore waits on the lock and then
 * finds no row. P-1393 (TRX-1168): the objects are deleted once that commits, each bounded by
 * `timeoutMs`; one that fails stays listed for the retry. Answers whether the asset was purged.
 */
const purgeAsset = async (
  database: Database,
  targets: PurgeTargets,
  id: string,
  due: SQL,
  timeoutMs: number,
  deletes: DeletionCounts,
  signal?: AbortSignal,
): Promise<boolean> => {
  const objects = await withWorkerTx(database, async (tx) => {
    const [row] = (await tx.execute(sql`
      SELECT m.id::text AS id, m.storage_key, m.variants, m.kind::text AS kind FROM media_assets m
       WHERE m.id = ${id}::uuid AND ${due} AND ${notHeld}
       FOR UPDATE SKIP LOCKED`)) as unknown as AssetRow[];
    if (!row) return null;
    const listed = assetObjects(row);
    await listObjectDeletions(tx, 'media_purge', listed);
    await tx.execute(sql`DELETE FROM media_assets WHERE id = ${id}::uuid`);
    return listed;
  });
  if (!objects) return false;
  const done = await deleteListedObjects(database, targets, objects, timeoutMs, signal);
  deletes.deleted += done.deleted;
  deletes.failed += done.failed;
  return true;
};

/** Purges every due asset, batch by batch; stops when a batch purges nothing. */
const purgeAssets = async (
  database: Database,
  targets: PurgeTargets,
  due: SQL,
  timeoutMs: number,
  deletes: DeletionCounts,
  signal?: AbortSignal,
) => {
  let purged = 0;
  for (;;) {
    if (signal?.aborted) break;
    const ids = (await database.db.execute(sql`
      SELECT m.id::text AS id FROM media_assets m
       WHERE ${due} AND ${notHeld}
       ORDER BY m.purge_after NULLS LAST, m.id
       LIMIT ${PURGE_BATCH}`)) as unknown as { id: string }[];
    if (ids.length === 0) break;
    let batch = 0;
    for (const { id } of ids) {
      if (signal?.aborted) break;
      if (await purgeAsset(database, targets, id, due, timeoutMs, deletes, signal)) batch += 1;
    }
    purged += batch;
    // Every row was taken by another run or stopped being due: leave the rest to it.
    if (batch === 0) break;
  }
  return purged;
};

/** The upload URL's life in seconds, from `remote_config`, or the fallback. */
export const uploadTtlSeconds = async (database: Database): Promise<number> => {
  const [row] = (await database.db.execute(sql`
    SELECT (value #>> '{}') AS value FROM remote_config WHERE key = ${UPLOAD_TTL_KEY}`)) as unknown as {
    value: string | null;
  }[];
  const seconds = Number(row?.value);
  return Number.isInteger(seconds) && seconds > 0 ? seconds : UPLOAD_TTL_FALLBACK_SECONDS;
};

/** `media.soft_delete_days`, read when each run starts, or {@link SOFT_DELETE_DAYS}. */
export const softDeleteDays = async (database: Database): Promise<number> => {
  const [row] = (await database.db.execute(sql`
    SELECT (value #>> '{}') AS value FROM remote_config WHERE key = ${SOFT_DELETE_DAYS_KEY}`)) as unknown as {
    value: string | null;
  }[];
  const days = Number(row?.value);
  return Number.isInteger(days) && days > 0 ? days : SOFT_DELETE_DAYS;
};

/**
 * Uploads never completed: still `quarantine` (completing moves an asset to `processing`) and
 * created before the cutoff. Each is claimed in its own transaction, its quarantine object listed
 * (`media_upload_abandon`) and the row soft-deleted (`deleted`, `purge_after` 30 days on), which
 * frees its place under the cap; the soft-deleted pass removes the row later. P-1393: the object is
 * deleted once that commits; one that fails stays listed for the retry.
 */
const abandonUploads = async (
  database: Database,
  targets: MediaTargets,
  now: Date,
  cutoff: Date,
  days: number,
  timeoutMs: number,
  deletes: DeletionCounts,
  signal?: AbortSignal,
) => {
  const due = sql`m.status = 'quarantine' AND m.deleted_at IS NULL AND m.created_at < ${cutoff.toISOString()}::timestamptz`;
  let abandoned = 0;
  for (;;) {
    if (signal?.aborted) break;
    const ids = (await database.db.execute(sql`
      SELECT m.id::text AS id FROM media_assets m
       WHERE ${due} AND ${notHeld} ORDER BY m.created_at, m.id LIMIT ${PURGE_BATCH}`)) as unknown as {
      id: string;
    }[];
    if (ids.length === 0) break;
    let batch = 0;
    for (const { id } of ids) {
      if (signal?.aborted) break;
      const objects = await withWorkerTx(database, async (tx) => {
        const [row] = (await tx.execute(sql`
          SELECT m.storage_key FROM media_assets m
           WHERE m.id = ${id}::uuid AND ${due} AND ${notHeld}
           FOR UPDATE SKIP LOCKED`)) as unknown as { storage_key: string }[];
        if (!row) return null;
        const listed: ListedObject[] = [{ bucket: 'quarantine', key: row.storage_key }];
        await listObjectDeletions(tx, 'media_upload_abandon', listed);
        await tx.execute(sql`
          UPDATE media_assets
             SET status = 'deleted', deleted_at = ${now.toISOString()}::timestamptz,
                 purge_after = ${new Date(now.getTime() + days * DAY_MS).toISOString()}::timestamptz
           WHERE id = ${id}::uuid`);
        return listed;
      });
      if (!objects) continue;
      const done = await deleteListedObjects(database, targets, objects, timeoutMs, signal);
      deletes.deleted += done.deleted;
      deletes.failed += done.failed;
      batch += 1;
    }
    abandoned += batch;
    if (batch === 0) break;
  }
  return abandoned;
};

/**
 * Removed answers past the cutoff that no asset purge takes: text ones, and voice ones whose
 * recording is still on a live answer (the asset stays for it). A voice answer whose asset is
 * held as evidence keeps its row with it; a member under a legal hold keeps every answer.
 */
const purgeRemovedAnswers = async (database: Database, cutoff: Date, signal?: AbortSignal) => {
  let purged = 0;
  for (;;) {
    if (signal?.aborted) break;
    const deleted = (await database.db.execute(sql`
      DELETE FROM prompt_answers WHERE id IN (
        SELECT id FROM prompt_answers
         WHERE removed_at < ${cutoff.toISOString()}::timestamptz
           AND NOT has_legal_hold('user', prompt_answers.user_id)
           AND (kind = 'text'
                OR EXISTS (SELECT 1 FROM prompt_answers live
                            WHERE live.media_id = prompt_answers.media_id
                              AND live.removed_at IS NULL))
         ORDER BY removed_at LIMIT ${PURGE_BATCH * 10})
      RETURNING id`)) as unknown as unknown[];
    purged += deleted.length;
    if (deleted.length === 0) break;
  }
  return purged;
};

const countHeld = async (database: Database, now: Date, cutoff: Date) => {
  const [row] = (await database.db.execute(sql`
    SELECT count(*)::int AS n FROM media_assets m
     WHERE (${softDeletedDue(now)} OR ${flaggedDue(now)} OR ${removedVoiceDue(cutoff)})
       AND NOT (${notHeld})`)) as unknown as {
    n: number;
  }[];
  return Number(row?.n ?? 0);
};

/**
 * P-1054 (M1): deletes the raw uploads left in quarantine after processing (a delete `media.process`
 * could not make, and every asset processed before it did), batch by batch, marking each. Answers
 * how many were deleted.
 */
export const sweepRawUploads = async (
  database: Database,
  targets: MediaTargets,
  signal?: AbortSignal,
): Promise<number> => {
  let swept = 0;
  for (;;) {
    if (signal?.aborted) break;
    const rows = (await database.db.execute(sql`
      SELECT m.id::text AS id, m.storage_key FROM media_assets m
       WHERE ${rawUploadDue} ORDER BY m.created_at, m.id LIMIT ${PURGE_BATCH}`)) as unknown as {
      id: string;
      storage_key: string;
    }[];
    if (rows.length === 0) break;
    let batch = 0;
    for (const row of rows) {
      if (signal?.aborted) break;
      if (await releaseRawUpload(database, targets.quarantine, row, signal)) batch += 1;
    }
    swept += batch;
    if (batch === 0) break;
  }
  return swept;
};

/**
 * One member's soft-deleted media, object by object (erasure.run, MOD-16-WRK-02 part two, P-0697):
 * the same claim, evidence and legal-hold checks as the retention pass, immediately before each
 * row goes; its objects after (P-1393). Answers the assets purged.
 */
export const purgeMemberMedia = async (
  database: Database,
  targets: PurgeTargets,
  memberId: string,
  signal?: AbortSignal,
) =>
  purgeAssets(
    database,
    targets,
    sql`m.user_id = ${memberId}::uuid AND m.deleted_at IS NOT NULL`,
    await r2DeleteTimeoutMs(database),
    { deleted: 0, failed: 0 },
    signal,
  );

export interface MediaPurgeDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => MediaStorage;
  appEnv: string;
  now?: () => Date;
}

export interface MediaPurgeResult {
  abandoned: number;
  assets: number;
  /** P-1054: rejected, hidden, unmatched, failed or released media past its date (M2–M4). */
  flagged: number;
  /** P-1054: raw uploads deleted from quarantine after processing (M1). */
  rawUploads: number;
  voiceAnswers: number;
  removedAnswers: number;
  held: number;
  /**
   * P-1393: object deletes that failed after their row's transaction; each stays listed in
   * media_object_deletions for the retry.
   */
  deletesFailed: number;
}

/**
 * Destructive: never run on demand. Without storage settings the part is skipped in `local` and
 * fails elsewhere, as `exports.admin.purge` does. Idempotent: a second run finds nothing due.
 */
export const runMediaPurge = async (
  deps: MediaPurgeDeps,
  context: { database: Database; logger: Logger; signal?: AbortSignal },
): Promise<MediaPurgeResult | null> => {
  const storage = deps.storage();
  if (!storage.ok) {
    if (deps.appEnv === 'local') {
      context.logger.warn('retention.purge media skipped: not configured', {
        missing: storage.missing,
      });
      return null;
    }
    throw new Error(`retention.purge media is not configured: set ${storage.missing.join(', ')}`);
  }
  const now = (deps.now ?? (() => new Date()))();
  const cutoff = new Date(now.getTime() - REMOVED_ANSWER_DAYS * DAY_MS);
  const { database, signal } = context;
  const ttl = await uploadTtlSeconds(database);
  const marginHours = await readWholeSetting(database, ABANDON_MARGIN_SETTING);
  const abandonCutoff = new Date(now.getTime() - ttl * 1000 - marginHours * 60 * 60 * 1000);
  const timeoutMs = await r2DeleteTimeoutMs(database);
  const deletes: DeletionCounts = { deleted: 0, failed: 0 };
  const targets = purgeTargetsOf(storage);
  const abandoned = await abandonUploads(
    database,
    storage.targets,
    now,
    abandonCutoff,
    await softDeleteDays(database),
    timeoutMs,
    deletes,
    signal,
  );
  const assets = await purgeAssets(
    database,
    targets,
    softDeletedDue(now),
    timeoutMs,
    deletes,
    signal,
  );
  const flagged = await purgeAssets(database, targets, flaggedDue(now), timeoutMs, deletes, signal);
  const rawUploads = await sweepRawUploads(database, storage.targets, signal);
  const voiceAnswers = await purgeAssets(
    database,
    targets,
    removedVoiceDue(cutoff),
    timeoutMs,
    deletes,
    signal,
  );
  const removedAnswers = await purgeRemovedAnswers(database, cutoff, signal);
  const held = await countHeld(database, now, cutoff);
  return {
    abandoned,
    assets,
    flagged,
    rawUploads,
    voiceAnswers,
    removedAnswers,
    held,
    deletesFailed: deletes.failed,
  };
};

/** The part `retention.purge` runs (MOD-04's; MOD-16-WRK-03 adds the others). */
export const mediaRetentionPart = (deps: MediaPurgeDeps): RetentionPart => ({
  name: 'media',
  // The retention registry rule it enforces (1MM-DB-06 §5; P-0736).
  rules: ['media_soft_deleted'],
  owner: 'MOD-04',
  async run(context) {
    const result = await runMediaPurge(deps, context);
    const counts: RetentionCounts = result ? { ...result } : { skipped: 1 };
    return counts;
  },
  // P-1333: only soft-deleted assets past `purge_after` (`assets`). Not `flagged` (purged under a
  // `purge_reason`, not a soft delete), `voiceAnswers` / `removedAnswers` (removed prompt answers),
  // `rawUploads` (objects only), `abandoned` (soft-deleted, not deleted), `held` (kept) or
  // `deletesFailed` (objects left listed for the retry, P-1393).
  rowsByRule: rowsByRuleOf({ media_soft_deleted: ['assets'] }),
});
