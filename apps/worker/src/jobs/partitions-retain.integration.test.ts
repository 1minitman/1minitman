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
import { recordingLogger } from '../platform/test-support';
import { partitionsRetain } from './partitions-retain';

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
      await partitionsRetain.handle({}, { database: worker, logger });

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
