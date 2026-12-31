import { withWorkerTx, type Database } from '@1minitman/db';
import { deleteObject, listObjects, type ObjectTarget } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import type { ExportStorage } from '../exports/settings';
import { defineJob, type RetentionOutput } from '../platform/job';

/** Rows handled per statement; each stage loops until none is left. */
export const MEMBER_EXPORT_PURGE_BATCH = 100;

/** A member export row is deleted this many days after it was asked for (MOD-16 rule 11; DB-06). */
export const MEMBER_EXPORT_ROW_DAYS = 30;

/** Where member archives live: `data-exports/{export id}.zip` (export-build.ts, memberExportKey). */
export const MEMBER_EXPORT_PREFIX = 'data-exports/';

/**
 * How old an archive with no row must be before the orphan sweep deletes it (P-0709, GAP-MOD16-50;
 * coordinator, 20 Dec 2026). A build stores its archive before it records the key (export-build.ts),
 * and holds its claim for at most MEMBER_EXPORT_LEASE_MS (30 min). A day is far longer than that,
 * so an archive whose build is still running, or was just retried after a lapsed lease, is never
 * taken for an orphan; and no orphan outlives the next day's run by more than a day.
 */
export const EXPORT_ORPHAN_GRACE_MS = 24 * 60 * 60_000;

/** Listing pages per run (1,000 keys each at most); the rest wait for the next day. */
export const EXPORT_ORPHAN_MAX_PAGES = 20;

const UUID_LENGTH = 36;
const HEX = new Set('0123456789abcdef');

/** The export id of a member archive key, or null for anything else (no regex: fixed positions). */
export const exportIdOfKey = (key: string): string | null => {
  if (!key.startsWith(MEMBER_EXPORT_PREFIX) || !key.endsWith('.zip')) return null;
  const id = key.slice(MEMBER_EXPORT_PREFIX.length, key.length - '.zip'.length);
  if (id.length !== UUID_LENGTH) return null;
  for (let i = 0; i < id.length; i += 1) {
    const dash = i === 8 || i === 13 || i === 18 || i === 23;
    if (dash ? id[i] !== '-' : !HEX.has(id[i]!)) return null;
  }
  return id;
};

export interface OrphanCounts {
  /** Keys listed under the prefix. */
  scanned: number;
  /** Archives with no row, past the grace: deleted. */
  deleted: number;
  /** Archives with a row, or younger than the grace. */
  kept: number;
  /** Keys under the prefix that are not `{export id}.zip`: never touched. */
  malformed: number;
  /** 1 when the listing was refused or failed (a 403, a timeout): logged, never thrown. */
  listFailed: number;
  /** Deletes that failed: tried again next run. */
  deleteFailed: number;
}

/**
 * The orphan sweep (P-0709; GAP-MOD16-50): archives in the `exports` bucket that no
 * `data_export_requests` row names any more, for example an erasure's archive delete that failed
 * after its transaction committed (P-0708). Only keys starting exactly with `data-exports/` that
 * parse to an export id are considered; a key is deleted only when no row has that id and the
 * object is older than EXPORT_ORPHAN_GRACE_MS. A row that still exists keeps its archive: the row's
 * own stages delete it. Exports are not kept under a legal hold (1MM-DB-06 §7: a hold does not stop
 * an export), and an orphan has no row to hold, so no hold is read. A failed listing is counted and
 * logged by the caller; it never stops the purge.
 */
export const sweepExportOrphans = async (
  database: Database,
  target: ObjectTarget,
  now: Date,
  signal?: AbortSignal,
  /** Keys per listing page; the store's own maximum (1,000) when omitted. Tests page with less. */
  pageSize?: number,
): Promise<OrphanCounts> => {
  const counts: OrphanCounts = {
    scanned: 0,
    deleted: 0,
    kept: 0,
    malformed: 0,
    listFailed: 0,
    deleteFailed: 0,
  };
  const before = now.getTime() - EXPORT_ORPHAN_GRACE_MS;
  let token: string | undefined;
  for (let page = 0; page < EXPORT_ORPHAN_MAX_PAGES; page += 1) {
    if (signal?.aborted) break;
    let listed;
    try {
      listed = await listObjects(
        target,
        {
          prefix: MEMBER_EXPORT_PREFIX,
          ...(token ? { continuationToken: token } : {}),
          ...(pageSize ? { maxKeys: pageSize } : {}),
        },
        signal ? { signal } : {},
      );
    } catch {
      counts.listFailed = 1;
      break;
    }
    counts.scanned += listed.objects.length;
    const candidates: { key: string; id: string; old: boolean }[] = [];
    for (const object of listed.objects) {
      const id = exportIdOfKey(object.key);
      if (id === null) counts.malformed += 1;
      else candidates.push({ key: object.key, id, old: object.lastModified.getTime() < before });
    }
    const ids = `{${candidates.map((c) => c.id).join(',')}}`;
    const rows =
      candidates.length === 0
        ? []
        : ((await database.db.execute(sql`
            SELECT id::text AS id FROM data_export_requests WHERE id = ANY (${ids}::uuid[])`)) as unknown as {
            id: string;
          }[]);
    const named = new Set(rows.map((r) => r.id));
    for (const candidate of candidates) {
      if (named.has(candidate.id) || !candidate.old) {
        counts.kept += 1;
        continue;
      }
      try {
        await deleteObject(target, candidate.key, signal ? { signal } : {});
        counts.deleted += 1;
      } catch {
        counts.deleteFailed += 1;
      }
    }
    if (!listed.nextToken) break;
    token = listed.nextToken;
  }
  return counts;
};

export interface ExportsPurgeDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => ExportStorage;
  appEnv: string;
  now?: () => Date;
}

/**
 * `exports.purge` (MOD-16-WRK-01, P-0691; TRX-468; MOD-16 rule 11; 1MM-DB-06 retention table).
 * Daily (migration 0207, 03:20 UTC). Destructive: never run on demand. Three stages:
 *   1. every `ready` member export past `link_expires_at`: its file is deleted from the `exports`
 *      bucket, then the row becomes `expired` with no storage key;
 *   2. every row asked for more than 30 days ago, in any status: a file still named is deleted,
 *      then the row;
 *   3. the orphan sweep (P-0709, sweepExportOrphans): archives no row names, older than a day.
 * The object always goes before the row, so a run that stops between the two deletes it again
 * next time (deleting a missing object succeeds). Counts only in the log. Without storage settings
 * it is skipped in `local` and fails elsewhere, as `exports.admin.purge` does.
 */
export const createExportsPurge = (deps: ExportsPurgeDeps) =>
  defineJob({
    name: 'exports.purge',
    async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
      const storage = deps.storage();
      if (!storage.ok) {
        if (deps.appEnv === 'local') {
          logger.warn('exports.purge skipped: not configured', { missing: storage.missing });
          // Nothing was purged (P-1336).
          return { rows_affected: {} };
        }
        throw new Error(`exports.purge is not configured: set ${storage.missing.join(', ')}`);
      }
      const now = (deps.now ?? (() => new Date()))();
      const cutoff = new Date(now.getTime() - MEMBER_EXPORT_ROW_DAYS * 86_400_000);
      const remove = (key: string) => deleteObject(storage.target, key, signal ? { signal } : {});

      let expired = 0;
      for (;;) {
        if (signal?.aborted) break;
        const due = (await database.db.execute(sql`
          SELECT id::text AS id, storage_key FROM data_export_requests
           WHERE status = 'ready' AND storage_key IS NOT NULL AND link_expires_at < ${now.toISOString()}::timestamptz
           ORDER BY link_expires_at, id
           LIMIT ${MEMBER_EXPORT_PURGE_BATCH}`)) as unknown as {
          id: string;
          storage_key: string;
        }[];
        for (const row of due) {
          await remove(row.storage_key);
          await withWorkerTx(database, (tx) =>
            tx.execute(sql`
              UPDATE data_export_requests SET status = 'expired', storage_key = NULL
               WHERE id = ${row.id}::uuid AND status = 'ready'`),
          );
          expired += 1;
        }
        if (due.length < MEMBER_EXPORT_PURGE_BATCH) break;
      }

      let deleted = 0;
      for (;;) {
        if (signal?.aborted) break;
        const old = (await database.db.execute(sql`
          SELECT id::text AS id, storage_key FROM data_export_requests
           WHERE requested_at < ${cutoff.toISOString()}::timestamptz
             -- P-1058 (TRX-834; ruling): a member under a legal hold keeps the request row; the
             -- archive itself still goes at link expiry (step 1), as a link is a security control.
             AND NOT has_legal_hold('user', user_id)
           ORDER BY requested_at, id
           LIMIT ${MEMBER_EXPORT_PURGE_BATCH}`)) as unknown as {
          id: string;
          storage_key: string | null;
        }[];
        for (const row of old) {
          if (row.storage_key) await remove(row.storage_key);
          await withWorkerTx(database, (tx) =>
            tx.execute(sql`
              DELETE FROM data_export_requests WHERE id = ${row.id}::uuid AND requested_at < ${cutoff.toISOString()}::timestamptz
                 AND NOT has_legal_hold('user', user_id)`),
          );
          deleted += 1;
        }
        if (old.length < MEMBER_EXPORT_PURGE_BATCH) break;
      }
      if (expired > 0 || deleted > 0) {
        logger.info('member exports purged', { expired, deleted });
      }

      // 3. Orphans (P-0709): after the row stages, so a refused listing never stops them. Counts
      // only: a key carries an export id.
      const orphans = await sweepExportOrphans(database, storage.target, now, signal);
      if (orphans.listFailed > 0 || orphans.deleteFailed > 0) {
        logger.warn('member export orphan sweep incomplete', { ...orphans });
      } else if (orphans.deleted > 0 || orphans.malformed > 0) {
        logger.info('member export orphans swept', { ...orphans });
      }
      // P-1336 (GAP-MOD16-56): the three stages' counts added, as retention.purge adds a part's:
      // exports expired (file deleted), rows deleted, orphan archives deleted.
      return { rows_affected: { member_exports: expired + deleted + orphans.deleted } };
    },
  });
