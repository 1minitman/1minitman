import type { Database } from './client';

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

// More markers for rows tests add to, or values they set on, seeded tables (P-0185). The db seeds
// test leaves out exactly these, so its counts stay those of the migrations.
/** Keys of the catalogue rows tests add: prompts, options, report reasons. */
export const TEST_CATALOGUE_KEY_PREFIX = 'test_';
/** Language codes tests add: ISO 639 keeps `qaa`–`qtz` for local use; a region may follow. */
export const TEST_LANGUAGE_CODE = /^q[a-t][a-z](-[A-Z]{2})?$/;
/** Countries tests add: ISO 3166-1 leaves `QM`–`QZ` to users; no seed takes one. */
export const TEST_COUNTRY_CODES: readonly string[] = [...'MNOPQRSTUVWXYZ'].map((c) => `Q${c}`);
/**
 * `admin_area` prefix of the cities tests add in a real (seeded) country: no seeded city has an
 * admin area starting `t-`, so the seeds test leaves these rows out (MOD-00-QA-followup-shared-db-sweep).
 */
export const TEST_ADMIN_AREA_PREFIX = 't-';
/** Their dial code: +999 is reserved by the ITU and dials no country. */
export const TEST_DIAL_CODE = '+999';
/** Store URLs of the app versions tests add: the `.invalid` name never resolves (RFC 2606). */
export const TEST_STORE_URL_PREFIX = 'https://test.invalid/';
/**
 * Notification template codes tests add: `N80`–`N99`. The seeds use `N01`–`N39` and `W01`–`W08`
 * (migrations 0033 and 0034), so a test that reads every template leaves these out, and each
 * suite that adds templates takes its codes from here (MOD-11-QA-followup-notification-copy-test-codes).
 */
export const TEST_TEMPLATE_CODES = [
  'N80',
  'N81',
  'N82',
  'N83',
  'N84',
  'N85',
  'N86',
  'N87',
  'N88',
  'N89',
  'N90',
  'N91',
  'N92',
  'N93',
  'N94',
  'N95',
  'N96',
  'N97',
  'N98',
  'N99',
] as const;
export type TestTemplateCode = (typeof TEST_TEMPLATE_CODES)[number];
/** Secret references tests set on a seeded vendor, cleared again afterwards. */
export const TEST_SECRET_REF_PREFIX = 'vault://test/';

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

/**
 * P-1469 (TRX-1244): the site queue. The worker's `queueSiteRun` adds a site-wide run only when no
 * run is queued anywhere in `cms_publish_runs`, so a test of it reads the whole table. A test that
 * writes queued runs, or checks its own, holds this lock `shared`: such tests run together. A test
 * that reads or clears every queued run holds it `exclusive`: no other suite's queued run comes or
 * goes meanwhile. It is taken outside the shared-tables lock, never inside it.
 */
export const SITE_QUEUE_TEST_LOCK = 4_710_002;

export type SiteQueueLockMode = 'shared' | 'exclusive';

/**
 * Takes advisory lock `key` in `mode` on a connection of its own; the returned function releases
 * it. Shared holders run together; an exclusive one waits for them and they for it.
 */
export const acquireAdvisoryTestLock = async (
  key: number,
  mode: SiteQueueLockMode,
  url: string | undefined = process.env.WORKER_DATABASE_URL,
): Promise<() => Promise<void>> => {
  const { default: postgres } = await import('postgres');
  const lock = postgres(url ?? '', { max: 1, onnotice: () => {} });
  if (mode === 'shared') await lock`SELECT pg_advisory_lock_shared(${key})`;
  else await lock`SELECT pg_advisory_lock(${key})`;
  return async () => {
    if (mode === 'shared') await lock`SELECT pg_advisory_unlock_shared(${key})`;
    else await lock`SELECT pg_advisory_unlock(${key})`;
    await lock.end();
  };
};

/** Takes the site-queue lock on a connection of its own; the returned function releases it. */
export const acquireSiteQueueLock = (mode: SiteQueueLockMode, url?: string) =>
  acquireAdvisoryTestLock(SITE_QUEUE_TEST_LOCK, mode, url);

/** Runs `run` while holding the site-queue lock in `mode`. */
export const withSiteQueueLock = async <T>(
  mode: SiteQueueLockMode,
  run: () => Promise<T>,
  url?: string,
): Promise<T> => {
  const release = await acquireSiteQueueLock(mode, url);
  try {
    return await run();
  } finally {
    await release();
  }
};

/**
 * A test body that holds the site-queue lock from set-up to its last check:
 * `test('…', lockingSiteQueue('shared', async () => { … }), SITE_QUEUE_WAIT_MS)`. The test stays
 * a plain `test(` with its title in the file, as the gate checks that cite tests as proofs need.
 */
export const lockingSiteQueue =
  (mode: SiteQueueLockMode, body: () => Promise<unknown>, url?: string) =>
  async (): Promise<void> => {
    await withSiteQueueLock(mode, body, url);
  };

/** How long a test may wait for the site-queue lock (as the shared-tables lock's 120 s). */
export const SITE_QUEUE_WAIT_MS = 120_000;

// The EXPLAIN checks for hot queries (MOD-00-OPS-05) are test support too: one entry,
// `@1minitman/db/test-support`, for everything tests import from this package.
/**
 * A face template row for a test member (MOD-06-API-06, P-0416), written through `database`, whose
 * role may insert the sealed column. It lives here so that tests in `apps/api` never name the
 * template column: TRX-199's source scan (`profile-models.test.ts`) covers all of `apps/api`.
 */
export const insertTestFaceTemplate = async (
  database: Pick<Database, 'sql'>,
  userId: string,
): Promise<void> => {
  await database.sql`
    INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc)
    VALUES (${userId}::uuid, 'test', '\\x00'::bytea)`;
};

export { explain, planNodes, planProblems, recordQueries } from './test-explain';
export type { PlanExpectation, PlanNode, RecordedQuery } from './test-explain';

// Fixtures that write columns API code must never name (TRX-199).
export { insertFaceTemplateFixture } from './test-fixtures';
// Config values a test needs, set and put back as the owner (P-0480).
export { withRemoteConfigForTest } from './test-fixtures';
export { setMemberRoleForTest, type MemberRoleForTest } from './test-fixtures';

// The conversation.closed frame rule as cases, run by the API's and the worker's copies of the rule
// (MOD-09-WRK-02, P-0497; GAP-MOD09-52).
export { CLOSED_FRAME_CASES } from './closed-frame-cases';
export type { ClosedFrameCase, ClosedFrameMember, ClosedFrameReason } from './closed-frame-cases';
// MOD-18-API-04b (P-0607): the MOD-18 domain fixture (P-0606), for the API's route tests.
// MOD-18-API-03 (P-0970): with the view fixture (P-0596), for the overview's route test.
export {
  BIG_COUNTRY,
  FIXTURE_COUNTRY,
  loadAnalyticsFixture,
  loadDomainFixture,
  OTHER_COUNTRY,
  refreshAnalyticsViews,
  SMALL_COUNTRY,
  type AnalyticsFixture,
  type DomainFixture,
} from './test-fixtures-analytics';

// P-0704: a face template row for API tests, which may not name its sealed column (TRX-199).
export { insertSyntheticFaceTemplate } from './test-fixtures-biometric';
