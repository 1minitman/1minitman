// Connection settings for the worker's database tests (1MM-STD-01 section 3.2). Away from CI a
// file skips itself when a URL is missing; in CI a missing URL fails the file instead, so the
// database tests can never be skipped silently (GAP-STD01-09).
import {
  lockingSiteQueue as lockingSiteQueueAt,
  SITE_QUEUE_WAIT_MS,
  type SiteQueueLockMode,
  TEST_JOB_PREFIX,
  withSharedTablesLock,
} from '@1minitman/db/test-support';
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');

export const workerUrl = process.env.WORKER_DATABASE_URL;
export const queueUrl = process.env.QUEUE_DATABASE_URL;
export const databaseTestsReady = Boolean(workerUrl && queueUrl);
if (ci && !databaseTestsReady) {
  throw new Error('Worker database tests need WORKER_DATABASE_URL and QUEUE_DATABASE_URL in CI');
}

/**
 * The backup tests (MOD-00-WRK-02) also need the dump login, the migration login (to create and
 * drop the restore database) and the PostgreSQL client programs on PATH. Same rule: skipped away
 * from CI when something is missing, a failure in CI.
 */
export const backupUrl = process.env.BACKUP_DATABASE_URL;
export const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const clientTools = Boolean(Bun.which('pg_dump') && Bun.which('pg_restore'));
export const backupTestsReady =
  databaseTestsReady && Boolean(backupUrl && migrationUrl) && clientTools;
if (ci && !backupTestsReady) {
  throw new Error(
    'Backup tests need BACKUP_DATABASE_URL, DATABASE_MIGRATION_URL, pg_dump and pg_restore in CI',
  );
}

/** Prefix reserved for catalogue rows that tests insert and delete again. No seed uses it. */
export { TEST_JOB_PREFIX };

/** A catalogue name no seed uses: lower-case letters only, as the `worker_jobs.name` CHECK wants. */
export const testJobName = (action: string) => {
  const letters = crypto
    .randomUUID()
    .replaceAll('-', '')
    .slice(0, 12)
    .replace(/[0-9]/g, (digit) => 'ghijklmnop'[Number(digit)] ?? 'g');
  return `${TEST_JOB_PREFIX}${letters}.${action}`;
};

/**
 * How long a test may wait for the shared-tables lock, held by another suite on CI's one database
 * (MOD-00-QA-followup-shared-db-sweep set 120 s for its whole-file holds).
 */
export const LOCK_WAIT_MS = 120_000;

/**
 * Runs `run` holding the shared-tables lock, for a set-up or clean-up that deletes users, changes
 * partitions or rewrites shared rows. A span covers one step, never a whole file, so another suite
 * waits for one test at most (MOD-00-QA-followup-worker-lock-spans).
 */
export const locked = <T>(run: () => Promise<T>): Promise<T> =>
  withSharedTablesLock(run, workerUrl);

/**
 * A test body that holds the shared-tables lock from set-up to clean-up (`locked`):
 * `test('…', locking(async () => { … }), LOCK_WAIT_MS)`. The test stays a plain `test(` with its
 * title in the file, as the gate checks that cite tests as proofs require.
 */
export const locking = (body: () => Promise<unknown>) => async (): Promise<void> => {
  await locked(body);
};

/**
 * P-1469 (TRX-1244): a test body that holds the site-queue lock, `shared` for a test that writes or
 * checks queued publish runs of its own, `exclusive` for one that reads or clears every queued run:
 * `test('…', lockingSiteQueue('shared', async () => { … }), SITE_QUEUE_WAIT_MS)`. Taken outside
 * the shared-tables lock (`locked`), never inside it.
 */
export const lockingSiteQueue = (mode: SiteQueueLockMode, body: () => Promise<unknown>) =>
  lockingSiteQueueAt(mode, body, workerUrl);
export { SITE_QUEUE_WAIT_MS };
