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
import { ipRollupsPurge } from './ip-rollups-purge';

// ip_rollups.purge (MOD-17-WRK-03, P-0843) on the local database, as app_worker. This run's rows
// carry their own route key, so other suites' rows never change what is asserted. The old month
// partitions are made through ensure_monthly_partitions() (the worker's definer function, as in
// partitions.retain's test); whatever survives is dropped again at the end by the migration login.
const TABLE = 'api_request_ip_rollups';
const EMPTY_MONTH = '2025-01-01'; // past the 30-day retention, and empty
const HELD_ROW_MONTH = '2025-02-01'; // past retention, with one old row until the purge
const ready = databaseTestsReady && Boolean(migrationUrl);
const suffix = (month: string) => month.slice(0, 7).replace('-', '');

describe.skipIf(!ready)('ip_rollups.purge', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const route = `test.p0843.${crypto.randomUUID().slice(0, 8)}`;
  const made: string[] = [];

  const exists = async (name: string) => {
    const [row] = await worker.sql<{ found: boolean }[]>`
      SELECT to_regclass(${name}) IS NOT NULL AS found`;
    return row?.found ?? false;
  };
  /** One bucket of this run's route, `at` an SQL expression for its start. */
  const bucket = (at: string, third: number) =>
    worker.sql.unsafe(
      `INSERT INTO ${TABLE} (bucket_start, ip_prefix, route_key, requests)
       VALUES (date_trunc('minute', ${at}), '192.0.${third}.0/24', $1, 1)`,
      [route],
    );
  const left = async () =>
    (
      await worker.sql<{ third: number }[]>`
        SELECT split_part(host(ip_prefix), '.', 3)::int AS third FROM api_request_ip_rollups
         WHERE route_key = ${route} ORDER BY 1`
    ).map((row) => row.third);

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    await locked(async () => {
      for (const month of [EMPTY_MONTH, HELD_ROW_MONTH]) {
        await worker.sql`SELECT ensure_monthly_partitions(${TABLE}, ${month}::date, 1)`;
        made.push(`${TABLE}_p${suffix(month)}`);
      }
    });
  }, LOCK_WAIT_MS);

  afterAll(async () => {
    await worker.sql`DELETE FROM api_request_ip_rollups WHERE route_key = ${route}`;
    await locked(async () => {
      for (const name of made) {
        await owner.begin(async (tx) => {
          const [row] = await tx<{ attached: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = to_regclass(${name})) AS attached`;
          if (row?.attached) await tx.unsafe(`ALTER TABLE "${TABLE}" DETACH PARTITION "${name}"`);
          await tx.unsafe(`DROP TABLE IF EXISTS "${name}"`);
        });
      }
    });
    await Promise.all([owner.end(), worker.close()]);
  }, LOCK_WAIT_MS);

  test(
    'MOD-17-WRK-03 (P-0843): buckets past 30 days go and newer ones stay; an emptied past month partition is dropped through detach_monthly_partition; a rerun changes nothing',
    locking(async () => {
      await bucket(`now() - interval '31 days'`, 31);
      await bucket(`now() - interval '29 days'`, 29);
      await bucket('now()', 0);
      await bucket(`'2025-02-10 12:00+00'::timestamptz`, 2);
      expect(await left()).toEqual([0, 2, 29, 31]);

      const logger = recordingLogger();
      await ipRollupsPurge.handle({}, { database: worker, logger });

      expect(await left()).toEqual([0, 29]);
      expect(await exists(`${TABLE}_p${suffix(EMPTY_MONTH)}`)).toBe(false);
      expect(await exists(`${TABLE}_p${suffix(HELD_ROW_MONTH)}`)).toBe(false);
      // The current month is never offered.
      const current = new Date().toISOString().slice(0, 7).replace('-', '');
      expect(await exists(`${TABLE}_p${current}`)).toBe(true);
      const [line] = logger.lines.filter((l) => l.message === 'ip rollups purged');
      expect(line?.fields?.deleted).toBeGreaterThanOrEqual(2);
      expect(line?.fields?.dropped).toEqual(expect.arrayContaining(['2025-01', '2025-02']));

      const again = recordingLogger();
      // P-1336: the rerun deleted nothing, and says so under the registry rule.
      expect(await ipRollupsPurge.handle({}, { database: worker, logger: again })).toEqual({
        rows_affected: { request_logs: 0 },
      });
      expect(again.lines).toContainEqual({
        level: 'info',
        message: 'ip rollups purged',
        fields: expect.objectContaining({ deleted: 0, dropped: [] }),
      });
      expect(await left()).toEqual([0, 29]);
    }),
    LOCK_WAIT_MS,
  );
});
