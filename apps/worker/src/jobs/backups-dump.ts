import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readVendorTimeoutSql } from '@1minitman/db';
import { headObject, putObject } from '@1minitman/storage';
import { dumpEncrypted } from '../backups/dump';
import { assertSameMajor, childEnv, serverMajor, toolMajor } from '../backups/postgres-tools';
import type { BackupSettings } from '../backups/settings';
import { defineJob } from '../platform/job';

/**
 * Object keys in the `backups` bucket (**Recommendation**, GAP-MOD00-40: no source fixes a
 * layout). One nightly object per UTC day, so a retry or a "Run now" replaces that day's dump
 * instead of adding one; the first dump of each month is also kept under `monthly/`. The bucket's
 * lifecycle rules (OPS-01) expire `daily/` after 30 days and `monthly/` after 12 months
 * [TR §10.3].
 */
export const dailyKey = (now: Date) => `daily/${now.toISOString().slice(0, 10)}.pgdump.enc`;
export const monthlyKey = (now: Date) => `monthly/${now.toISOString().slice(0, 7)}.pgdump.enc`;

const CONTENT_TYPE = 'application/octet-stream';
export interface BackupsDumpDeps {
  /**
   * Read at run time, so a worker without backup settings still starts; given
   * `vendors.aws.timeout_ms` as read when the run starts (P-1005, TRX-781).
   */
  settings: (timeouts: { kmsTimeoutMs: number }) => BackupSettings;
  appEnv: string;
  now?: () => Date;
}

/**
 * `backups.dump` (TRX-049; [TR §10.3], [TR §4.3], TRX-011): `pg_dump` in custom format, streamed
 * through client-side encryption to a temporary file and uploaded to the `backups` bucket, then
 * kept as the month's copy if it is the first of the month. Schedule: `worker_jobs.cron`
 * (migration 0008). Without settings it is skipped in `local` and fails elsewhere; settings that
 * are refused (production without KMS, a key that does not parse) fail it everywhere.
 */
export const createBackupsDump = (deps: BackupsDumpDeps) =>
  defineJob({
    name: 'backups.dump',
    async handle(_payload, { database, logger, signal }) {
      // P-1005 (TRX-781): the KMS and storage timeouts, read once when the run starts. The HEAD of
      // the monthly copy is bounded by `vendors.r2.timeout_ms` (GAP-MOD00-38's 5 s by default).
      const kmsTimeoutMs = await readVendorTimeoutSql(database.sql, 'vendors.aws.timeout_ms');
      const headTimeoutMs = await readVendorTimeoutSql(database.sql, 'vendors.r2.timeout_ms');
      const settings = deps.settings({ kmsTimeoutMs });
      // Settings that were given but are not acceptable fail in every environment.
      if (!settings.ok && 'refused' in settings) {
        throw new Error(`backups.dump is refused: ${settings.refused}`);
      }
      if (!settings.ok) {
        if (deps.appEnv === 'local') {
          logger.warn('backups.dump skipped: not configured', { missing: settings.missing });
          return;
        }
        throw new Error(`backups.dump is not configured: set ${settings.missing.join(', ')}`);
      }
      const { runtime } = settings;
      const [server, tool] = await Promise.all([
        serverMajor(database),
        toolMajor(runtime.pgDump, childEnv({})),
      ]);
      assertSameMajor(runtime.pgDump, tool, server);

      const now = (deps.now ?? (() => new Date()))();
      const dir = await mkdtemp(join(tmpdir(), 'backups-dump-'));
      try {
        const path = join(dir, 'dump.pgdump.enc');
        const dump = await dumpEncrypted({ ...runtime, path, signal });
        const body = { file: Bun.file(path), sha256: dump.sha256, contentType: CONTENT_TYPE };
        const key = dailyKey(now);
        await putObject(runtime.target, key, body, { signal });

        const monthly = monthlyKey(now);
        const headSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(headTimeoutMs)])
          : AbortSignal.timeout(headTimeoutMs);
        const kept = await headObject(runtime.target, monthly, { signal: headSignal });
        if (!kept) await putObject(runtime.target, monthly, body, { signal });
        logger.info('database dump stored', {
          key,
          bytes: dump.bytes,
          keyMode: runtime.dataKeys.mode,
          // Public: names the key pair, so a wrong BACKUP_PUBLIC_KEY shows before a restore.
          ...(runtime.dataKeys.keyId ? { keyId: runtime.dataKeys.keyId } : {}),
          monthlyCopy: kept ? null : monthly,
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  });
