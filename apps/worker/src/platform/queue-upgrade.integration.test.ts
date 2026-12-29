import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { getRollbackPlans, PgBoss } from 'pg-boss';
import { databaseTestsReady, migrationUrl, queueUrl } from './test-database';

// P-1141 (TRX-915): pg-boss 12.39 -> 12.43 adds its schema migrations 48 (queue.paused_on) and 49
// (create_queue builds job_i18; BAM builds job_i18 on the job tables that already exist). The
// worker migrates pg-boss's schema on start as the queue login (app_queue, which owns `pgboss` and
// nothing else). This file runs that upgrade under the queue login, from a schema at version 47
// (what 12.39 left), and then the worker's queue calls.
//
// The upgrade runs in a schema of its own, never in the shared `pgboss`: rolling `pgboss` back
// would break every other suite's pg-boss mid-run. The owner login makes the schema for app_queue
// (roles.sql grants it SET on app_queue); the queue login drops it again, as its owner. Version 47
// is reached with pg-boss's own rollback of 49 and 48, which restores 12.39's create_queue and
// drops the column 48 adds.
const SCHEMA = 'pgboss_upgrade_probe';
const FROM_VERSION = 47;
const TO_VERSION = 49;
const STANDARD = 'p1141-upgrade-standard';
const PARTITIONED = 'p1141-upgrade-partitioned';
const BAM_WAIT_MS = 60_000;

const options = {
  connectionString: queueUrl ?? '',
  schema: SCHEMA,
  createSchema: false,
  schedule: false,
  supervise: false,
};

describe.skipIf(!databaseTestsReady || !migrationUrl)(
  'pg-boss 12.39 -> 12.43 schema upgrade under the app_queue login',
  () => {
    const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const queue = postgres(queueUrl ?? '', { max: 1, onnotice: () => {} });
    let boss: PgBoss | undefined;
    const errors: string[] = [];

    const version = async () =>
      (await queue<{ version: number }[]>`SELECT version FROM ${queue(SCHEMA)}.version`)[0]
        ?.version;

    beforeAll(async () => {
      await queue`DROP SCHEMA IF EXISTS ${queue(SCHEMA)} CASCADE`;
      await owner`CREATE SCHEMA ${owner(SCHEMA)} AUTHORIZATION app_queue`;
      // Install at the current version, put a job in each kind of queue, then roll back to 47.
      const install = new PgBoss(options);
      install.on('error', (error) => errors.push(`install: ${error.message}`));
      await install.start();
      await install.createQueue(STANDARD);
      await install.createQueue(PARTITIONED, { partition: true });
      await install.send(STANDARD, { n: 1 });
      await install.send(PARTITIONED, { n: 2 }, { group: { id: 'g1' } });
      await install.stop({ graceful: false, timeout: 2_000 });
      for (const from of [TO_VERSION, FROM_VERSION + 1]) {
        await queue.unsafe(getRollbackPlans(SCHEMA, from));
      }
      // The install's BAM pass claimed the 60-second BAM interval; a worker restarting after an
      // upgrade finds it long expired. Clear the claim so the upgrade's pass runs on start.
      await queue`UPDATE ${queue(SCHEMA)}.version SET bam_on = NULL`;
    }, BAM_WAIT_MS);

    afterAll(async () => {
      if (boss) await boss.stop({ graceful: false, timeout: 2_000 });
      await queue`DROP SCHEMA IF EXISTS ${queue(SCHEMA)} CASCADE`;
      await queue.end();
      await owner.end();
    });

    test('the probe schema starts where 12.39 left it: version 47, no paused_on, no job_i18', async () => {
      expect(await version()).toBe(FROM_VERSION);
      const [column] = await queue`
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${SCHEMA} AND table_name = 'queue' AND column_name = 'paused_on'`;
      expect(column).toBeUndefined();
      const indexes = await queue`
        SELECT indexname FROM pg_indexes WHERE schemaname = ${SCHEMA} AND indexname LIKE '%i18'`;
      expect([...indexes]).toEqual([]);
    });

    test(
      'the worker start migrates 47 to 49 as app_queue, and BAM builds job_i18 on every job table',
      async () => {
        // As the worker starts it (apps/worker/src/main.ts): migrate on, BAM on.
        boss = new PgBoss(options);
        boss.on('error', (error) => errors.push(`upgrade: ${error.message}`));
        await boss.start();
        expect(await version()).toBe(TO_VERSION);

        const deadline = Date.now() + BAM_WAIT_MS;
        let open = -1;
        while (Date.now() < deadline) {
          const [row] = await queue<{ open: number }[]>`
            SELECT count(*)::int AS open FROM ${queue(SCHEMA)}.bam
            WHERE version > ${FROM_VERSION} AND status <> 'completed'`;
          open = row?.open ?? -1;
          if (open === 0) break;
          await Bun.sleep(250);
        }
        expect(open).toBe(0);
        const statuses = await queue<{ status: string }[]>`
          SELECT DISTINCT status FROM ${queue(SCHEMA)}.bam WHERE version > ${FROM_VERSION}`;
        expect(statuses.map((row) => row.status)).toEqual(['completed']);

        const [column] = await queue`
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = ${SCHEMA} AND table_name = 'queue' AND column_name = 'paused_on'`;
        expect(column).toBeDefined();
        // job_common and the partitioned queue's own table, each with job_i18 (BAM renames it per table).
        const [tables] = await queue<{ job_tables: number; with_i18: number }[]>`
          SELECT count(*)::int AS job_tables,
                 count(*) FILTER (WHERE EXISTS (
                   SELECT 1 FROM pg_indexes i
                   WHERE i.schemaname = ${SCHEMA} AND i.tablename = q.table_name
                     AND i.indexdef LIKE '%(name, group_id, priority DESC, created_on, start_after)%'))::int AS with_i18
          FROM (SELECT DISTINCT table_name FROM ${queue(SCHEMA)}.queue) q`;
        expect(tables).toEqual({ job_tables: 2, with_i18: 2 });
        const [fn] = await queue<{ builds: boolean }[]>`
          SELECT position('job_i18' in p.prosrc) > 0 AS builds FROM pg_proc p
          WHERE p.pronamespace = ${SCHEMA}::regnamespace AND p.proname = 'create_queue'`;
        expect(fn?.builds).toBe(true);
        expect(errors).toEqual([]);
      },
      BAM_WAIT_MS + 10_000,
    );

    test('after the upgrade every object in the schema is app_queue own, and app_queue owns nothing outside its schemas', async () => {
      const foreign = await queue`
        SELECT c.relname AS name FROM pg_class c
          WHERE c.relnamespace = ${SCHEMA}::regnamespace AND c.relowner <> 'app_queue'::regrole
        UNION ALL SELECT p.proname FROM pg_proc p
          WHERE p.pronamespace = ${SCHEMA}::regnamespace AND p.proowner <> 'app_queue'::regrole
        UNION ALL SELECT t.typname FROM pg_type t
          WHERE t.typnamespace = ${SCHEMA}::regnamespace AND t.typowner <> 'app_queue'::regrole`;
      expect([...foreign]).toEqual([]);
      const outside = await queue`
        SELECT n.nspname || '.' || c.relname AS name FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relowner = 'app_queue'::regrole
            AND n.nspname NOT IN ('pgboss', ${SCHEMA}, 'pg_toast')
        UNION ALL SELECT n.nspname || '.' || p.proname FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proowner = 'app_queue'::regrole AND n.nspname NOT IN ('pgboss', ${SCHEMA})
        UNION ALL SELECT n.nspname FROM pg_namespace n
          WHERE n.nspowner = 'app_queue'::regrole AND n.nspname NOT IN ('pgboss', ${SCHEMA})`;
      expect([...outside]).toEqual([]);
    });

    test('on the upgraded schema the worker queue calls work: send, fetch, complete, fail, pause and resume', async () => {
      if (!boss) throw new Error('the upgrade test did not start pg-boss');
      const sent = await boss.send(STANDARD, { n: 3 });
      const fetched = await boss.fetch(STANDARD, { batchSize: 5 });
      expect(fetched.map((job) => job.id)).toContain(sent ?? '');
      await boss.complete(
        STANDARD,
        fetched.map((job) => job.id),
      );

      await boss.send(PARTITIONED, { n: 4 }, { group: { id: 'g2' }, retryLimit: 0 });
      const grouped = await boss.fetch(PARTITIONED, { batchSize: 5, groupConcurrency: 1 });
      // One active job per group: g1 (sent before the upgrade) and g2.
      expect(grouped.length).toBe(2);
      await boss.fail(
        PARTITIONED,
        grouped.map((job) => job.id),
        { reason: 'p1141' },
      );

      // pauseQueue and resumeQueue are the 12.40 calls that read and write v48's paused_on.
      await boss.send(STANDARD, { n: 5 });
      await boss.pauseQueue(STANDARD);
      expect(await boss.fetch(STANDARD)).toEqual([]);
      await boss.resumeQueue(STANDARD);
      expect((await boss.fetch(STANDARD)).length).toBe(1);

      const states = await queue<{ name: string; state: string; n: number }[]>`
        SELECT name, state::text AS state, count(*)::int AS n FROM ${queue(SCHEMA)}.job
        GROUP BY 1, 2 ORDER BY 1, 2`;
      expect([...states]).toEqual([
        // g2 was sent with no retries; g1 kept the queue's default of 2 and waits to retry.
        { name: PARTITIONED, state: 'failed', n: 1 },
        { name: PARTITIONED, state: 'retry', n: 1 },
        { name: STANDARD, state: 'active', n: 1 },
        { name: STANDARD, state: 'completed', n: 2 },
      ]);
      expect(errors).toEqual([]);
    });

    test('the worker and the other app logins get nothing in the upgraded schema, and no login but the queue can write its BAM commands', async () => {
      // GHSA-hv8m-hv26-jwwv (12.41): BAM runs the stored commands as the migrating role, so a second
      // role with write access to bam could choose that SQL. Here only app_queue can write it.
      const rows = await owner<
        { role: string; usage: boolean; probe: boolean; bam_write: boolean }[]
      >`
        SELECT r.rolname AS role,
               has_schema_privilege(r.rolname, 'pgboss', 'USAGE') AS usage,
               has_schema_privilege(r.rolname, ${SCHEMA}, 'USAGE') AS probe,
               has_table_privilege(r.rolname, ${`${SCHEMA}.bam`}, 'INSERT, UPDATE') AS bam_write
        FROM pg_roles r
        WHERE r.rolname IN ('app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'app_backup')
        ORDER BY 1`;
      // app_admin_api has USAGE on pgboss for its SELECT on pgboss.job (roles.sql, TRX-136) only.
      expect([...rows]).toEqual([
        { role: 'app_admin_api', usage: true, probe: false, bam_write: false },
        { role: 'app_api', usage: false, probe: false, bam_write: false },
        { role: 'app_backup', usage: false, probe: false, bam_write: false },
        { role: 'app_readonly', usage: false, probe: false, bam_write: false },
        { role: 'app_worker', usage: false, probe: false, bam_write: false },
      ]);
    });
  },
);
