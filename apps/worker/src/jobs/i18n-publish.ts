import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { QuerySql } from '@1minitman/db';
import { getObjectText, type ObjectTarget } from '@1minitman/storage';
import { loadEnv, type WorkerEnv } from '../config/env';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { notifySuperAdmins } from '../platform/super-admins';

// `i18n.publish` (MOD-02-WRK-01, GAP-MOD02-35, GAP-MOD02-36, TRX-153): every 15 minutes, check
// that the newest published snapshot of each locale is there and is what was published (its
// SHA-256 in `i18n_publishes`). The API writes snapshots at publish time (TRX-129); this job only
// reads them. A missing or changed snapshot is raised to the super admins once per version.
// Hosted environments keep snapshots in R2 (`R2_BUCKET_I18N_SNAPSHOTS`, P-0346), which this job
// reads with the worker's media token (MOD-02-WRK-followup-r2-snapshot-check, P-0348); locally
// it reads `I18N_SNAPSHOT_DIR`.

export const I18N_SNAPSHOT_TYPE = 'translation.snapshot_invalid';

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

const sha256Hex = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex');

/**
 * Reads one snapshot: null when it is not there, or when the key is outside the snapshot layout
 * (never resolved). Any other read error is thrown, so the run fails and is retried.
 */
export type SnapshotReader = (key: string) => Promise<string | null>;

/** Snapshots as files under `dir` (local). */
export const directoryReader =
  (dir: string): SnapshotReader =>
  async (key) => {
    if (!SNAPSHOT_KEY.test(key)) return null;
    try {
      return await readFile(join(dir, key), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };

/**
 * The storage timeout when `vendors.r2.timeout_ms` is not set or not a whole number in its bounds:
 * the API's `DEFAULT_STORAGE_TIMEOUT_MS`, seeded at the same value by migration 0281.
 */
export const SNAPSHOT_READ_TIMEOUT_MS = 5000;

/** `vendors.r2.timeout_ms`, read when each run starts (P-0995); the default when unusable. */
export const storageTimeoutMs = async (sql: QuerySql): Promise<number> => {
  const [row] = await sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = 'vendors.r2.timeout_ms'`;
  const value = row?.value;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1000 && value <= 30000
    ? value
    : SNAPSHOT_READ_TIMEOUT_MS;
};

/** Snapshots as objects in the R2 bucket (hosted). */
export const r2Reader =
  (target: ObjectTarget, timeoutMs = SNAPSHOT_READ_TIMEOUT_MS): SnapshotReader =>
  (key) =>
    SNAPSHOT_KEY.test(key)
      ? getObjectText(target, key, { signal: AbortSignal.timeout(timeoutMs) })
      : Promise.resolve(null);

/** Checks the newest publish of every locale and raises each bad one. */
export const checkSnapshots = async (
  sql: QuerySql,
  { read, logger }: { read: SnapshotReader; logger: Logger },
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
    const body = await read(row.storage_key);
    const outcome: SnapshotOutcome =
      body === null ? 'missing' : sha256Hex(body) === row.sha256 ? 'ok' : 'mismatch';
    checks.push({ locale: row.locale, version: row.version, outcome });
    if (outcome === 'ok') continue;
    await notifySuperAdmins(sql, {
      type: I18N_SNAPSHOT_TYPE,
      title: `${row.locale} v${row.version} ${outcome}`,
      link: ADMIN_NOTICE_LINKS.translations(),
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

/** Where this run reads snapshots, or why it checks nothing. */
export type SnapshotSource =
  { read: SnapshotReader; where: 'r2' | 'directory' } | { skipped: 'not_set' | 'not_absolute' };

type SourceEnv = Partial<
  Pick<
    WorkerEnv,
    | 'R2_ACCOUNT_ID'
    | 'R2_ENDPOINT'
    | 'R2_ACCESS_KEY_ID'
    | 'R2_SECRET_ACCESS_KEY'
    | 'R2_BUCKET_I18N_SNAPSHOTS'
  >
> & { I18N_SNAPSHOT_DIR?: string | undefined };

/**
 * The bucket when `R2_BUCKET_I18N_SNAPSHOTS` is set, with the media token (as the API writes it);
 * a missing credential then fails the run, named, never its value, since a hosted check that
 * quietly checks nothing hides a lost catalogue. Otherwise the directory, as before.
 */
export const snapshotSourceFromEnv = (
  env: SourceEnv,
  timeoutMs: number = SNAPSHOT_READ_TIMEOUT_MS,
): SnapshotSource => {
  if (env.R2_BUCKET_I18N_SNAPSHOTS) {
    const required = {
      R2_ACCOUNT_ID: env.R2_ENDPOINT ? 'set' : env.R2_ACCOUNT_ID,
      R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
      R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
    };
    const missing = Object.entries(required)
      .filter(([, value]) => !value)
      .map(([name]) => name);
    if (missing.length > 0) {
      throw new Error(`i18n snapshot check: set ${missing.join(', ')} (see .env.example)`);
    }
    return {
      where: 'r2',
      read: r2Reader(
        {
          endpoint: env.R2_ENDPOINT ?? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
          // R2 signs with region `auto`.
          credentials: {
            accessKeyId: env.R2_ACCESS_KEY_ID!,
            secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
            region: 'auto',
          },
          bucket: env.R2_BUCKET_I18N_SNAPSHOTS,
        },
        timeoutMs,
      ),
    };
  }
  const where = snapshotDirectory(env.I18N_SNAPSHOT_DIR);
  return 'skipped' in where ? where : { where: 'directory', read: directoryReader(where.dir) };
};

/** The same from the process environment, read when each run starts. */
export const snapshotSourceFromProcess = (
  source: Record<string, string | undefined> = process.env,
  timeoutMs?: number,
): SnapshotSource =>
  snapshotSourceFromEnv(
    { ...loadEnv(source), I18N_SNAPSHOT_DIR: source.I18N_SNAPSHOT_DIR },
    timeoutMs,
  );

/** The source of one run from the process environment, with the run's storage timeout. */
export const snapshotSourceForRun = (timeoutMs: number): SnapshotSource =>
  snapshotSourceFromProcess(process.env, timeoutMs);

export const createI18nPublishCheck = ({
  source,
}: {
  /** Built when each run starts, with the run's storage timeout. */
  source: (timeoutMs: number) => SnapshotSource;
}) =>
  defineJob({
    name: 'i18n.publish',
    handle: async (_payload, { database, logger }) => {
      // Whether there is anything to check is known before any query; the timeout is read only
      // when a source exists, and the source is then built with it.
      const probe = source(SNAPSHOT_READ_TIMEOUT_MS);
      const found = 'skipped' in probe ? probe : source(await storageTimeoutMs(database.sql));
      if ('skipped' in found) {
        // Neither a bucket nor a usable directory: nothing to check against.
        logger.warn('i18n snapshot check skipped', {
          missing: ['R2_BUCKET_I18N_SNAPSHOTS', 'I18N_SNAPSHOT_DIR'],
          reason: found.skipped,
        });
        return;
      }
      await checkSnapshots(database.sql, { read: found.read, logger });
    },
  });
