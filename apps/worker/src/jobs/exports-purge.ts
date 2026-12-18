import { withWorkerTx } from '@1minitman/db';
import { deleteObject } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import type { ExportStorage } from '../exports/settings';
import { defineJob } from '../platform/job';

/** Rows handled per statement; each stage loops until none is left. */
export const MEMBER_EXPORT_PURGE_BATCH = 100;

/** A member export row is deleted this many days after it was asked for (MOD-16 rule 11; DB-06). */
export const MEMBER_EXPORT_ROW_DAYS = 30;

export interface ExportsPurgeDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => ExportStorage;
  appEnv: string;
  now?: () => Date;
}

/**
 * `exports.purge` (MOD-16-WRK-01, P-0691; TRX-468; MOD-16 rule 11; 1MM-DB-06 retention table).
 * Daily (migration 0207, 03:20 UTC). Destructive: never run on demand. Two stages:
 *   1. every `ready` member export past `link_expires_at`: its file is deleted from the `exports`
 *      bucket, then the row becomes `expired` with no storage key;
 *   2. every row asked for more than 30 days ago, in any status: a file still named is deleted,
 *      then the row.
 * The object always goes before the row, so a run that stops between the two deletes it again
 * next time (deleting a missing object succeeds). Counts only in the log. Without storage settings
 * it is skipped in `local` and fails elsewhere, as `exports.admin.purge` does.
 */
export const createExportsPurge = (deps: ExportsPurgeDeps) =>
  defineJob({
    name: 'exports.purge',
    async handle(_payload, { database, logger, signal }) {
      const storage = deps.storage();
      if (!storage.ok) {
        if (deps.appEnv === 'local') {
          logger.warn('exports.purge skipped: not configured', { missing: storage.missing });
          return;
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
           ORDER BY requested_at, id
           LIMIT ${MEMBER_EXPORT_PURGE_BATCH}`)) as unknown as {
          id: string;
          storage_key: string | null;
        }[];
        for (const row of old) {
          if (row.storage_key) await remove(row.storage_key);
          await withWorkerTx(database, (tx) =>
            tx.execute(sql`
              DELETE FROM data_export_requests WHERE id = ${row.id}::uuid AND requested_at < ${cutoff.toISOString()}::timestamptz`),
          );
          deleted += 1;
        }
        if (old.length < MEMBER_EXPORT_PURGE_BATCH) break;
      }
      if (expired > 0 || deleted > 0) {
        logger.info('member exports purged', { expired, deleted });
      }
    },
  });
