import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import {
  databaseTestsReady,
  LOCK_WAIT_MS,
  locked,
  locking,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import type { RetentionOutput } from '../platform/job';
import { recordingLogger } from '../platform/test-support';
import { partitionsRetain, purgeExpiredRows } from './partitions-retain';

// partitions.retain on the local database, as app_worker: only expired partitions go, the
// current and future ones and the held tables are untouched, and a second run changes nothing.
// The old partitions are created here through ensure_monthly_partitions() (the worker's own
// definer function) and whatever survives is dropped again at the end by the migration login.
const OLD = '2025-01-01'; // past every retention period
const ready = databaseTestsReady && Boolean(migrationUrl);

const monthsAgo = (months: number) => {
  const at = new Date();
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - months, 1))
    .toISOString()
    .slice(0, 10);
};
const suffix = (month: string) => month.slice(0, 7).replace('-', '');

describe.skipIf(!ready)('partitions.retain', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const made: [string, string][] = [];
  const exists = async (name: string) => {
    const [row] = await worker.sql<{ found: boolean }[]>`
      SELECT to_regclass(${name}) IS NOT NULL AS found`;
    return row?.found ?? false;
  };
  const ensure = async (table: string, month: string) => {
    await worker.sql`SELECT ensure_monthly_partitions(${table}, ${month}::date, 1)`;
    made.push([table, `${table}_p${suffix(month)}`]);
  };

  // Partition DDL locks `users` through foreign keys, so every step that adds or drops partitions
  // holds the shared-tables lock for that step only: the db package's clean-ups wait meanwhile.
  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    await locked(async () => {
      for (const table of [
        'api_request_samples',
        'feed_impressions',
        'api_request_rollups',
        'messages',
        'admin_audit_log',
        'analytics_events',
      ]) {
        await ensure(table, OLD);
      }
      // 2 months ago: past 14 days (samples) but inside 13 months (rollups).
      await ensure('api_request_samples', monthsAgo(2));
      await ensure('api_request_rollups', monthsAgo(2));
    });
  }, LOCK_WAIT_MS);
  // Detach first: tables referencing `messages` keep a constraint on each attached partition.
  // The held tables' partitions cannot go through detach_monthly_partition(), so this drops them
  // as that function does (migration 0036, TRX-179): every lock first, in one order, all by one
  // deadline, up to 5 tries. Raw DETACH deadlocked with a test deleting an admin (P-0305).
  const dropPartition = async (table: string, name: string) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await owner.begin(async (tx) => {
          const [clock] = await tx<{ deadline: Date }[]>`
            SELECT clock_timestamp() + interval '500 ms' AS deadline`;
          if (!clock) throw new Error('no deadline');
          const { deadline } = clock;
          await tx`SELECT lock_partitioned_table_for_ddl(${table}::regclass, true, ${deadline})`;
          await tx`SELECT lock_timeout_until(${deadline})`;
          const [row] = await tx<{ attached: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = to_regclass(${name})) AS attached`;
          if (row?.attached) await tx.unsafe(`ALTER TABLE "${table}" DETACH PARTITION "${name}"`);
          await tx.unsafe(`DROP TABLE IF EXISTS "${name}"`);
        });
        return;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (attempt >= 5 || code !== '55P03') throw error;
        await Bun.sleep(50 * attempt + Math.random() * 100);
      }
    }
  };

  afterAll(async () => {
    await locked(async () => {
      for (const [table, name] of made) await dropPartition(table, name);
    });
    await Promise.all([owner.end(), worker.close()]);
  }, LOCK_WAIT_MS);

  test(
    'drops only partitions whose month is past retention, and a rerun changes nothing',
    locking(async () => {
      const logger = recordingLogger();
      const output = (await partitionsRetain.handle(
        {},
        { database: worker, logger },
      )) as RetentionOutput;
      // P-1336: a rule whose table dropped a partition is left out (its rows were not counted);
      // the messages tables count under no rule of this job.
      expect(output.rows_affected).not.toHaveProperty('feed_notifications');
      expect(output.rows_affected).not.toHaveProperty('request_logs');
      expect(output.rows_affected).not.toHaveProperty('messages');

      expect(await exists(`api_request_samples_p${suffix(OLD)}`)).toBe(false);
      expect(await exists(`api_request_samples_p${suffix(monthsAgo(2))}`)).toBe(false);
      expect(await exists(`feed_impressions_p${suffix(OLD)}`)).toBe(false);
      expect(await exists(`api_request_rollups_p${suffix(OLD)}`)).toBe(false);
      // Inside retention.
      expect(await exists(`api_request_rollups_p${suffix(monthsAgo(2))}`)).toBe(true);
      // Held: no age-based deletion (messages), cold storage (audit log), aggregation (analytics).
      expect(await exists(`messages_p${suffix(OLD)}`)).toBe(true);
      expect(await exists(`admin_audit_log_p${suffix(OLD)}`)).toBe(true);
      expect(await exists(`analytics_events_p${suffix(OLD)}`)).toBe(true);
      // The current month and the months ahead are never touched.
      for (const month of [monthsAgo(0), monthsAgo(-1), monthsAgo(-2)]) {
        expect(await exists(`api_request_samples_p${suffix(month)}`)).toBe(true);
      }
      expect(logger.lines).toContainEqual({
        level: 'info',
        message: 'partitions retained',
        fields: expect.objectContaining({ table: 'feed_impressions', dropped: ['2025-01'] }),
      });

      const again = recordingLogger();
      await partitionsRetain.handle({}, { database: worker, logger: again });
      for (const line of again.lines) expect(line.fields?.dropped).toEqual([]);
      expect(await exists(`api_request_rollups_p${suffix(monthsAgo(2))}`)).toBe(true);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'P-1058: rows past retention go daily, the default partition included; fresh rows and held tables stay',
    locking(async () => {
      const marker = `p1058-${crypto.randomUUID()}`;
      const row = (daysAgo: number, tag: string) => owner`
      INSERT INTO api_request_samples (at, request_id, route_key, method, status, latency_ms)
      VALUES (now() - make_interval(days => ${daysAgo}), ${`${marker}-${tag}`}, 'GET /t', 'GET', 200, 1)`;
      // 15 days: past the 14-day retention; 400 days: a month with no partition (the default one).
      await row(15, 'past');
      await row(400, 'default');
      await row(1, 'fresh');
      const inDefault = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM api_request_samples_default
       WHERE request_id = ${`${marker}-default`}`;
      expect(inDefault[0]!.n).toBe(1);
      // The job runs the row purge for every table (here as it runs each day).
      const logger = recordingLogger();
      await partitionsRetain.handle({}, { database: worker, logger });
      const samples = logger.lines.find(
        (line) =>
          line.message === 'partitions retained' &&
          line.fields?.['table'] === 'api_request_samples',
      );
      expect(Number(samples?.fields?.['rows_purged'] ?? 0)).toBeGreaterThanOrEqual(2);
      const left = await owner<{ request_id: string }[]>`
      SELECT request_id FROM api_request_samples WHERE request_id LIKE ${`${marker}-%`}
       ORDER BY request_id`;
      expect(left.map((r) => r.request_id)).toEqual([`${marker}-fresh`]);
      // A table with no age-based retention is left alone.
      const [held] = await worker.sql<{ rows: string }[]>`
      SELECT purge_expired_partition_rows('messages')::text AS rows`;
      expect(held!.rows).toBe('0');
      await owner`DELETE FROM api_request_samples WHERE request_id LIKE ${`${marker}-%`}`;
    }),
    LOCK_WAIT_MS,
  );

  test('review of #1026: one call deletes one batch; the job repeats until a batch is short', async () => {
    const marker = `p1058b-${crypto.randomUUID()}`;
    for (const tag of ['a', 'b', 'c']) {
      await owner`
        INSERT INTO api_request_samples (at, request_id, route_key, method, status, latency_ms)
        VALUES (now() - interval '20 days', ${`${marker}-${tag}`}, 'GET /t', 'GET', 200, 1)`;
    }
    const left = async () =>
      (
        await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM api_request_samples WHERE request_id LIKE ${`${marker}-%`}`
      )[0]!.n;
    const [one] = await worker.sql<{ rows: string }[]>`
      SELECT purge_expired_partition_rows('api_request_samples', 1)::text AS rows`;
    expect(one!.rows).toBe('1');
    expect(await left()).toBe(2);
    // The job's loop, a batch of 1: it calls until a call deletes fewer than the batch.
    const logger = recordingLogger();
    await purgeExpiredRows(worker, 'api_request_samples', logger, undefined, 1);
    expect(await left()).toBe(0);
    // A failure (here a batch the function refuses) is logged, not thrown: the drops still run.
    const failing = recordingLogger();
    expect(await purgeExpiredRows(worker, 'api_request_samples', failing, undefined, 0)).toBe(0);
    expect(failing.lines.some((line) => line.message === 'partition rows not purged')).toBe(true);
  });

  test('P-1058: partitions.retain runs daily, and the purge refuses a batch out of range', async () => {
    const [job] = await owner<{ cron: string }[]>`
      SELECT cron FROM worker_jobs WHERE name = 'partitions.retain'`;
    expect(job!.cron).toBe('5 4 * * *');
    await expect(
      worker.sql`SELECT purge_expired_partition_rows('api_request_samples', 0)`,
    ).rejects.toThrow('out of range');
  });

  test('the function refuses the current month, a future month and a day that is not the first', async () => {
    const refused = (month: string, table = 'api_request_samples') =>
      expect(
        worker.sql`SELECT detach_monthly_partition(${table}, ${month}::date)`,
      ).rejects.toThrow();
    await refused(monthsAgo(0));
    await refused(monthsAgo(-1));
    await refused('2025-01-15');
    await refused(OLD, 'remote_config'); // not a partitioned table
    const [held] = await worker.sql<{ outcome: string }[]>`
      SELECT detach_monthly_partition('messages', ${OLD}::date) AS outcome`;
    expect(held?.outcome).toBe('held');
    const [kept] = await worker.sql<{ outcome: string }[]>`
      SELECT detach_monthly_partition('api_request_rollups', ${monthsAgo(2)}::date) AS outcome`;
    expect(kept?.outcome).toBe('kept');
    const [absent] = await worker.sql<{ outcome: string }[]>`
      SELECT detach_monthly_partition('api_request_samples', '2024-06-01'::date) AS outcome`;
    expect(absent?.outcome).toBe('absent');
  });

  test('the worker cannot drop a partition directly', async () => {
    await expect(
      worker.sql.unsafe(`DROP TABLE "api_request_rollups_p${suffix(monthsAgo(2))}"`),
    ).rejects.toThrow(/must be owner|permission denied/);
  });
});
