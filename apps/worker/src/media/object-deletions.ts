import { readVendorTimeoutSql, type Database, type Tx } from '@1minitman/db';
import type { MediaObjectDeletionBucket, MediaObjectDeletionSource } from '@1minitman/db/schema';
import { deleteObject } from '@1minitman/storage';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { bounded } from '../jobs/evidence-purge';
import { deleteEvidenceObject, type EvidenceTargets, type MediaTargets } from './settings';

// Storage deletes after the commit (P-1393, TRX-1168; migration 0375). A purge's transaction drops
// (or releases) its row and lists every object the row named in `media_object_deletions` (0373,
// P-1394); once it has committed, each object is deleted with its own bound, `vendors.r2.timeout_ms`
// (P-1005), and its listed row goes. A delete that fails leaves its row, counted as one attempt, for
// the retry in `retention.purge` (the cms-media part); `ops.checks` alerts at three attempts. So no
// transaction waits on R2, and no object is left behind for good.

/** One object in a bucket the retry knows (`media_object_deletions.bucket`). */
export interface ListedObject {
  bucket: MediaObjectDeletionBucket;
  key: string;
}

/**
 * The media targets, with the evidence targets an evidence file is deleted through (P-1258,
 * TRX-1032); absent, the media ones.
 */
export type DeletionTargets = MediaTargets & { evidence?: EvidenceTargets };

/**
 * Deletes one listed object. `evidence_quarantine` and `evidence_originals` go through the evidence
 * targets (`evidence_originals` also from the media `originals` while a copy from before the
 * evidence bucket may remain); the rest through the media bucket of that name. A missing object
 * counts as deleted.
 */
export const deleteListedObject = (
  targets: DeletionTargets,
  object: ListedObject,
  options: { signal?: AbortSignal } = {},
): Promise<void> => {
  switch (object.bucket) {
    case 'evidence_quarantine':
      return deleteEvidenceObject(targets.evidence ?? targets, 'quarantine', object.key, options);
    case 'evidence_originals':
      return deleteEvidenceObject(targets.evidence ?? targets, 'originals', object.key, options);
    default:
      return deleteObject(targets[object.bucket], object.key, options);
  }
};

/** The per-call bound: `vendors.r2.timeout_ms`, read when a run starts, unless a test gives one. */
export const r2DeleteTimeoutMs = async (database: Database, given?: number): Promise<number> =>
  given ?? (await readVendorTimeoutSql(database.sql, 'vendors.r2.timeout_ms'));

/**
 * Lists `objects` in the caller's transaction, under `source`. An object already listed (the same
 * bucket and key) keeps its row and its attempts.
 */
export const listObjectDeletions = async (
  tx: Tx,
  source: MediaObjectDeletionSource,
  objects: readonly ListedObject[],
): Promise<void> => {
  if (objects.length === 0) return;
  const rows = JSON.stringify(objects.map((o) => ({ bucket: o.bucket, storage_key: o.key })));
  await tx.execute(sql`
    INSERT INTO media_object_deletions (bucket, storage_key, source)
    SELECT o.bucket, o.storage_key, ${source}
      FROM jsonb_to_recordset(${rows}::jsonb) AS o (bucket text, storage_key text)
    ON CONFLICT (bucket, storage_key) DO NOTHING`);
};

/** A postgres.js transaction, as the website-upload jobs open them (`database.sql.begin`). */
type SqlTx = postgres.TransactionSql;

/** {@link listObjectDeletions} in a postgres.js transaction (P-1406). */
export const listObjectDeletionsSql = async (
  tx: SqlTx,
  source: MediaObjectDeletionSource,
  objects: readonly ListedObject[],
): Promise<void> => {
  if (objects.length === 0) return;
  const rows = JSON.stringify(objects.map((o) => ({ bucket: o.bucket, storage_key: o.key })));
  await tx`
    INSERT INTO media_object_deletions (bucket, storage_key, source)
    SELECT o.bucket, o.storage_key, ${source}
      FROM jsonb_to_recordset(${rows}::jsonb) AS o (bucket text, storage_key text)
    ON CONFLICT (bucket, storage_key) DO NOTHING`;
};

/** Deletes one listed object; a missing one counts as deleted. */
export type ObjectRemover = (
  object: ListedObject,
  options: { signal?: AbortSignal },
) => Promise<void>;

/** The remover over the media targets (see {@link deleteListedObject}). */
export const targetsRemover =
  (targets: DeletionTargets): ObjectRemover =>
  (object, options) =>
    deleteListedObject(targets, object, options);

export interface DeletionCounts {
  deleted: number;
  failed: number;
}

/** What {@link deleteListedObjects} did: the counts, and the objects whose delete failed. */
export interface DeletionResult extends DeletionCounts {
  failedObjects: ListedObject[];
}

/** One listed object's identity (`media_object_deletions` holds one row per bucket and key). */
export const listedObjectId = (object: ListedObject): string => `${object.bucket}/${object.key}`;

/**
 * Deletes listed objects now, with no transaction open, each bounded by `timeoutMs`: a deleted one
 * loses its row; a failed one keeps it, one attempt counted. Stops, counting nothing more, once
 * `signal` aborts: the rows stay for the retry.
 */
export const deleteListedObjects = (
  database: Database,
  targets: DeletionTargets,
  objects: readonly ListedObject[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DeletionResult> =>
  deleteListedWith(database, targetsRemover(targets), objects, timeoutMs, signal);

/**
 * {@link deleteListedObjects} through any remover (P-1406: the website-upload jobs delete through
 * their own store, the media quarantine bucket).
 */
export const deleteListedWith = async (
  database: Database,
  remove: ObjectRemover,
  objects: readonly ListedObject[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DeletionResult> => {
  const counts: DeletionResult = { deleted: 0, failed: 0, failedObjects: [] };
  for (const object of objects) {
    if (signal?.aborted) break;
    try {
      await bounded((bound) => remove(object, { signal: bound }), timeoutMs, signal);
    } catch {
      if (signal?.aborted) break;
      await database.db.execute(sql`
        UPDATE media_object_deletions
           SET attempts = attempts + 1, last_attempt_at = now()
         WHERE bucket = ${object.bucket} AND storage_key = ${object.key}`);
      counts.failed += 1;
      counts.failedObjects.push(object);
      continue;
    }
    await database.db.execute(sql`
      DELETE FROM media_object_deletions
       WHERE bucket = ${object.bucket} AND storage_key = ${object.key}`);
    counts.deleted += 1;
  }
  return counts;
};
