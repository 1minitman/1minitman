import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { QuerySql } from '@1minitman/db';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { notifySuperAdmins } from '../platform/super-admins';

// `i18n.publish` (MOD-02-WRK-01, GAP-MOD02-35, GAP-MOD02-36, TRX-153): every 15 minutes, check
// that the newest published snapshot of each locale is there and is what was published (its
// SHA-256 in `i18n_publishes`). The API writes snapshots at publish time (TRX-129); this job only
// reads them. A missing or changed snapshot is raised to the super admins once per version.

export const I18N_SNAPSHOT_TYPE = 'translation.snapshot_invalid';
export const TRANSLATIONS_LINK = '/comms/translations';

/** The only keys a snapshot has (as the API's snapshot store): anything else is refused. */
const SNAPSHOT_KEY = /^i18n\/(en|pcm|fr)\/v[0-9]{1,9}-[0-9a-f]{16}\.json$/;

export type SnapshotOutcome = 'ok' | 'missing' | 'mismatch';

export interface SnapshotCheck {
  locale: string;
  version: number;
  outcome: SnapshotOutcome;
}

/**
 * The snapshot directory, or the reason there is none. The worker shares the API's directory
 * only through an absolute path: a relative one (the `.env.example` value) would resolve from the
 * worker's own working directory and report every snapshot missing.
 */
export const snapshotDirectory = (
  value: string | undefined,
): { dir: string } | { skipped: 'not_set' | 'not_absolute' } => {
  const dir = value?.trim();
  if (!dir) return { skipped: 'not_set' };
  if (!isAbsolute(dir)) return { skipped: 'not_absolute' };
  return { dir };
};

/** `I18N_SNAPSHOT_DIR` as the job reads it when each run starts. */
export const snapshotDirFromProcess = (): string | undefined => process.env.I18N_SNAPSHOT_DIR;

const sha256Hex = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex');

/** Reads one snapshot: null when the file is not there. Any other read error is thrown (retry). */
const readSnapshot = async (dir: string, key: string): Promise<string | null> => {
  if (!SNAPSHOT_KEY.test(key)) return null;
  try {
    return await readFile(join(dir, key), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

/** Checks the newest publish of every locale and raises each bad one. */
export const checkSnapshots = async (
  sql: QuerySql,
  { dir, logger }: { dir: string; logger: Logger },
): Promise<SnapshotCheck[]> => {
  const newest = await sql<
    { locale: string; version: number; storage_key: string; sha256: string }[]
  >`
    SELECT DISTINCT ON (locale) locale::text AS locale, version, storage_key,
           encode(sha256, 'hex') AS sha256
      FROM i18n_publishes
     ORDER BY locale, version DESC`;
  const checks: SnapshotCheck[] = [];
  for (const row of newest) {
    const body = await readSnapshot(dir, row.storage_key);
    const outcome: SnapshotOutcome =
      body === null ? 'missing' : sha256Hex(body) === row.sha256 ? 'ok' : 'mismatch';
    checks.push({ locale: row.locale, version: row.version, outcome });
    if (outcome === 'ok') continue;
    await notifySuperAdmins(sql, {
      type: I18N_SNAPSHOT_TYPE,
      title: `${row.locale} v${row.version} ${outcome}`,
      link: TRANSLATIONS_LINK,
      dedupeKey: `${I18N_SNAPSHOT_TYPE}:${row.locale}:${row.version}:${outcome}`,
    });
  }
  const bad = checks.filter((check) => check.outcome !== 'ok');
  logger[bad.length ? 'warn' : 'info']('i18n snapshots checked', {
    locales: checks.length,
    bad: bad.map((check) => `${check.locale}:v${check.version}:${check.outcome}`),
  });
  return checks;
};

export const createI18nPublishCheck = ({
  snapshotDir,
}: {
  snapshotDir: () => string | undefined;
}) =>
  defineJob({
    name: 'i18n.publish',
    handle: async (_payload, { database, logger }) => {
      const where = snapshotDirectory(snapshotDir());
      if ('skipped' in where) {
        // Hosted runs wait for the owner's snapshot bucket (GAP-MOD02-17).
        logger.warn('i18n snapshot check skipped', {
          missing: ['I18N_SNAPSHOT_DIR'],
          reason: where.skipped,
        });
        return;
      }
      await checkSnapshots(database.sql, { dir: where.dir, logger });
    },
  });
