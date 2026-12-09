// Test support for the database behaviour tests (GAP-STD01-09). Away from CI a test file skips
// itself when its connection variables are absent; in CI that would let a mis-configured run pass
// with the database tests never run, so there a missing variable fails the test file instead.

/**
 * Names that tests give the rows they add to seeded tables, and that no seed uses. Every suite
 * shares CI's one database and the suites run at the same time, so a test that counts a seeded
 * table leaves these rows out: `worker_jobs` names, and `remote_config` / `feature_flags` keys.
 */
export const TEST_JOB_PREFIX = 'test_wrk_';
export const TEST_KEY_PREFIX = 'test.';

const isCi = (env: Record<string, string | undefined>) => {
  const value = env.CI?.trim().toLowerCase();
  return Boolean(value) && value !== 'false' && value !== '0';
};

/**
 * True when every connection URL is set. When one is missing it returns false, so the caller can
 * `describe.skipIf(!ready)`, except in CI, where it throws and names the missing variables.
 */
export const databaseReady = (
  urls: Record<string, string | undefined>,
  env: Record<string, string | undefined> = process.env,
): boolean => {
  const missing = Object.entries(urls)
    .filter(([, url]) => !url)
    .map(([name]) => name);
  if (missing.length === 0) return true;
  if (isCi(env)) {
    throw new Error(
      `Database tests cannot run in CI: no connection URL for ${missing.join(', ')}. ` +
        'CI copies .env.example to .env.development; check that step and the variables.',
    );
  }
  return false;
};

/**
 * Database tests of different packages run at the same time against one database (Turbo runs
 * each package's `test` in parallel). Two kinds take conflicting table locks: partition DDL (the
 * worker's `partitions.retain` test adds partitions whose foreign keys lock `users` in SHARE ROW
 * EXCLUSIVE) and the clean-up deletes of `users` (whose cascade locks the referencing
 * partitions). Run together they deadlock (40P01). Both take this advisory lock instead, so one
 * waits for the other; nothing else is serialised.
 */
export const SHARED_TABLES_TEST_LOCK = 4_710_001;

/** Takes the lock on a connection of its own; the returned function releases it. */
export const acquireSharedTablesLock = async (
  url: string | undefined = process.env.WORKER_DATABASE_URL,
): Promise<() => Promise<void>> => {
  const { default: postgres } = await import('postgres');
  const lock = postgres(url ?? '', { max: 1, onnotice: () => {} });
  await lock`SELECT pg_advisory_lock(${SHARED_TABLES_TEST_LOCK})`;
  return async () => {
    await lock`SELECT pg_advisory_unlock(${SHARED_TABLES_TEST_LOCK})`;
    await lock.end();
  };
};

/** Runs `run` while holding the lock (for a clean-up delete of `users`). */
export const withSharedTablesLock = async <T>(run: () => Promise<T>, url?: string): Promise<T> => {
  const release = await acquireSharedTablesLock(url);
  try {
    return await run();
  } finally {
    await release();
  }
};

// The EXPLAIN checks for hot queries (MOD-00-OPS-05) are test support too: one entry,
// `@1minitman/db/test-support`, for everything tests import from this package.
export { explain, planNodes, planProblems, recordQueries } from './test-explain';
export type { PlanExpectation, PlanNode, RecordedQuery } from './test-explain';
