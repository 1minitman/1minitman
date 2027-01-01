import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { compareCatalogue, postgresCatalogue } from '../platform/catalogue';
import { databaseTestsReady, TEST_JOB_PREFIX, workerUrl } from '../platform/test-database';
import { jobs, pendingJobs } from './index';

// The catalogue test (MOD-00 plan section 4.2 rule 1, task MOD-00-WRK-01): the handler registry
// plus the pending manifest name exactly the jobs of `worker_jobs`, read as `app_worker`. Rows with
// the reserved test prefix belong to the runner test, which may be running at the same time.
describe.skipIf(!databaseTestsReady)('job catalogue against worker_jobs', () => {
  let database: Database;
  beforeAll(() => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(() => database.close());

  const catalogued = async () =>
    (await postgresCatalogue(database).list()).filter(
      (row) => !row.name.startsWith(TEST_JOB_PREFIX),
    );

  // 0164 (TRX-352) seeds `web_uploads.scan` ON CONFLICT DO NOTHING: 0138 (TRX-322) already has it.
  test('registry and manifest equal the catalogue (96 rows: 66 baseline + 4 TRX-049 + 1 TRX-127 + 1 TRX-123 + 2 TRX-131 + 1 TRX-198 + 1 TRX-225 + 1 TRX-226 + 1 TRX-286 + 1 TRX-293 + 1 TRX-294 + 1 TRX-308 + 1 TRX-322 + 2 TRX-058 + 1 TRX-424 + 1 TRX-432 + 1 TRX-460 + 1 TRX-536 + 1 TRX-813 + 1 TRX-839 + 1 TRX-862 + 2 TRX-865 + 1 TRX-1059 + 1 TRX-1066 + 1 TRX-1143)', async () => {
    const rows = await catalogued();
    expect(rows).toHaveLength(96);
    const report = compareCatalogue(
      jobs.map((job) => job.name),
      pendingJobs,
      rows.map((row) => row.name),
    );
    expect(report).toEqual({
      unclaimed: [],
      handlersWithoutRow: [],
      pendingWithoutRow: [],
      handledAndPending: [],
      duplicates: [],
    });
  });

  test('rule 26: every catalogued cron has five fields, and no destructive job runs on demand', async () => {
    for (const row of await catalogued()) {
      if (row.cron !== null) expect(row.cron.trim().split(/\s+/)).toHaveLength(5);
      expect(row.runNowAllowed && row.isDestructive).toBe(false);
    }
  });

  test('P-1334 (GAP-MOD00-32): every job keeps the retries it had, 2 after a 1 s first delay, until its row is edited', async () => {
    for (const row of await catalogued()) {
      expect({ name: row.name, limit: row.retryLimit, delay: row.retryDelaySeconds }).toEqual({
        name: row.name,
        limit: 2,
        delay: 1,
      });
    }
  });

  test('a registered job reads its own row', async () => {
    const catalogue = postgresCatalogue(database);
    expect(await catalogue.get('partitions.ensure')).toEqual({
      name: 'partitions.ensure',
      cron: '0 3 1 * *',
      isActive: true,
      runNowAllowed: true,
      isDestructive: false,
      retryLimit: 2,
      retryDelaySeconds: 1,
    });
    expect(await catalogue.get('no_such.job')).toBeUndefined();
  });

  test('billing.period_end runs every five minutes and may be run on demand (migration 0350, TRX-1059)', async () => {
    expect(await postgresCatalogue(database).get('billing.period_end')).toEqual({
      name: 'billing.period_end',
      cron: '*/5 * * * *',
      isActive: true,
      runNowAllowed: true,
      isDestructive: false,
      retryLimit: 2,
      retryDelaySeconds: 1,
    });
  });

  test('billing.renewal_watch runs hourly at :40 and may be run on demand (migration 0351, TRX-1066)', async () => {
    expect(await postgresCatalogue(database).get('billing.renewal_watch')).toEqual({
      name: 'billing.renewal_watch',
      cron: '40 * * * *',
      isActive: true,
      runNowAllowed: true,
      isDestructive: false,
      retryLimit: 2,
      retryDelaySeconds: 1,
    });
  });

  test('faces.reconcile runs daily at 05:10 UTC, destructive, never on demand (migration 0368, TRX-1143)', async () => {
    expect(await postgresCatalogue(database).get('faces.reconcile')).toEqual({
      name: 'faces.reconcile',
      cron: '10 5 * * *',
      isActive: true,
      runNowAllowed: false,
      isDestructive: true,
      retryLimit: 2,
      retryDelaySeconds: 1,
    });
  });

  test('retention.purge runs daily at 03:30 UTC (migration 0173, TRX-363) and never on demand', async () => {
    expect(await postgresCatalogue(database).get('retention.purge')).toEqual({
      name: 'retention.purge',
      cron: '30 3 * * *',
      isActive: true,
      runNowAllowed: false,
      isDestructive: true,
      retryLimit: 2,
      retryDelaySeconds: 1,
    });
  });

  test('the MOD-00 jobs of WRK-02 carry their cron (migration 0008; partitions.retain daily since 0314) and their run-now rule', async () => {
    const catalogue = postgresCatalogue(database);
    expect(await catalogue.get('backups.dump')).toEqual({
      name: 'backups.dump',
      cron: '0 2 * * *',
      isActive: true,
      runNowAllowed: true,
      isDestructive: false,
      retryLimit: 2,
      retryDelaySeconds: 1,
    });
    expect(await catalogue.get('partitions.retain')).toEqual({
      name: 'partitions.retain',
      // P-1058 (TRX-834, migration 0314): daily, so rows past retention go each day.
      cron: '5 4 * * *',
      isActive: true,
      runNowAllowed: false,
      isDestructive: true,
      retryLimit: 2,
      retryDelaySeconds: 1,
    });
  });

  test('evidence.freeze runs every 5 minutes (migration 0316, TRX-839) and may be run on demand', async () => {
    expect(await postgresCatalogue(database).get('evidence.freeze')).toEqual({
      name: 'evidence.freeze',
      cron: '*/5 * * * *',
      isActive: true,
      runNowAllowed: true,
      isDestructive: false,
      retryLimit: 2,
      retryDelaySeconds: 1,
    });
  });
});
