import { withWorkerTx } from '@1minitman/db';
import { adminExports } from '@1minitman/db/schema';
import { deleteObject } from '@1minitman/storage';
import { and, asc, eq, isNotNull, lt } from 'drizzle-orm';
import type { ExportStorage } from '../exports/settings';
import { defineJob, type RetentionOutput } from '../platform/job';

/** Expired files handled per statement; the job loops until none is left. */
export const PURGE_BATCH = 100;

export interface ExportsPurgeDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => ExportStorage;
  appEnv: string;
  now?: () => Date;
}

/**
 * `exports.admin.purge` (MOD-01-WRK-02; [SQL] admin_exports, TRX-118). Hourly (migration 0011):
 * deletes the file of every `ready` export past `expires_at` from the `exports` bucket, then marks
 * the row `expired` and clears `storage_key`; the row itself stays (7 years). Destructive: never
 * run on demand. The object is deleted before the row changes, so a run that stops between the
 * two deletes it again next time (deleting a missing object succeeds). Without storage settings
 * it is skipped in `local` and fails elsewhere, as `backups.dump` does.
 */
export const createExportsAdminPurge = (deps: ExportsPurgeDeps) =>
  defineJob({
    name: 'exports.admin.purge',
    async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
      const storage = deps.storage();
      if (!storage.ok) {
        if (deps.appEnv === 'local') {
          logger.warn('exports.admin.purge skipped: not configured', { missing: storage.missing });
          // Nothing was purged (P-1336).
          return { rows_affected: {} };
        }
        throw new Error(`exports.admin.purge is not configured: set ${storage.missing.join(', ')}`);
      }
      const now = (deps.now ?? (() => new Date()))();
      let purged = 0;
      for (;;) {
        if (signal?.aborted) break;
        const due = await database.db
          .select({ id: adminExports.id, storageKey: adminExports.storageKey })
          .from(adminExports)
          .where(
            and(
              eq(adminExports.status, 'ready'),
              isNotNull(adminExports.storageKey),
              lt(adminExports.expiresAt, now),
            ),
          )
          .orderBy(asc(adminExports.expiresAt))
          .limit(PURGE_BATCH);
        for (const row of due) {
          await deleteObject(storage.target, row.storageKey!, signal ? { signal } : {});
          await withWorkerTx(database, (tx) =>
            tx
              .update(adminExports)
              .set({ status: 'expired', storageKey: null })
              .where(and(eq(adminExports.id, row.id), eq(adminExports.status, 'ready'))),
          );
          purged += 1;
        }
        if (due.length < PURGE_BATCH) break;
      }
      if (purged > 0) logger.info('expired export files deleted', { purged });
      // P-1336 (GAP-MOD16-56): the exports whose file went (the rows stay, marked expired).
      return { rows_affected: { admin_exports: purged } };
    },
  });
