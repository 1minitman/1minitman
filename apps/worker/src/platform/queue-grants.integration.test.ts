import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { PgBoss } from 'pg-boss';
import { grantJobReads, JOB_READ_GRANT } from './queue-grants';
import { databaseTestsReady, queueUrl } from './test-database';
import { recordingLogger } from './test-support';

// The grant on the real queue login (app_queue, which owns the pgboss schema). The revoke runs
// inside a transaction that is rolled back, so the shared grant is never left changed.
const ROLLBACK = new Error('rollback');
const canRead = (sql: Pick<Database['sql'], 'unsafe'>) =>
  sql
    .unsafe<{ ok: boolean }[]>(
      "SELECT has_table_privilege('app_admin_api', 'pgboss.job', 'SELECT') AS ok",
    )
    .then(([row]) => row?.ok);

describe.skipIf(!databaseTestsReady)('pgboss.job read grant on PostgreSQL', () => {
  let queue: Database;
  let boss: PgBoss;
  let started = false;

  beforeAll(async () => {
    queue = createDatabase({ url: queueUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    // A started pg-boss guarantees pgboss.job exists, as it does when the worker calls the grant.
    boss = new PgBoss({
      connectionString: queueUrl ?? '',
      createSchema: false,
      schedule: false,
      supervise: false,
    });
    await boss.start();
    started = true;
  });

  afterAll(async () => {
    if (started) await boss.stop({ graceful: false, timeout: 2_000 });
    await queue.close();
  });

  test('the grant gives app_admin_api SELECT on pgboss.job where it had none, and repeats cleanly', async () => {
    const seen: (boolean | undefined)[] = [];
    await queue.sql
      .begin(async (tx) => {
        await tx`REVOKE SELECT ON pgboss.job FROM app_admin_api`;
        seen.push(await canRead(tx));
        await tx.unsafe(JOB_READ_GRANT);
        seen.push(await canRead(tx));
        await tx.unsafe(JOB_READ_GRANT);
        seen.push(await canRead(tx));
        throw ROLLBACK;
      })
      .catch((error: unknown) => {
        if (error !== ROLLBACK) throw error;
      });
    expect(seen).toEqual([false, true, true]);
  });

  test('through pg-boss own connection, as the worker calls it, twice', async () => {
    const logger = recordingLogger();
    expect(await grantJobReads(boss.getDb(), logger)).toBe(true);
    expect(await grantJobReads(boss.getDb(), logger)).toBe(true);
    expect(logger.lines).toEqual([]);
    expect(await canRead(queue.sql)).toBe(true);
  });
});
