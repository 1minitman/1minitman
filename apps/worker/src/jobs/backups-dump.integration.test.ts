import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { restoreDump } from '../backups/restore';
import { createKeyPairDataKeys, generateKeyPairText } from '../backups/data-keys';
import { backupTestsReady, backupUrl, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createBackupsDump } from './backups-dump';

// The definition of done of MOD-00-WRK-02, locally: a real pg_dump of the test database, as the
// backup login, lands encrypted in the `backups` stand-in and restores with pg_restore into a
// fresh empty database (created and dropped here, on the local container) with the same row
// counts. Staging repeats it against R2 with the staging key pair after MOD-00-OPS-02; production
// uses KMS (1MM-ADR-0082).
const restoreName = `restore_test_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
const urlFor = (database: string) => {
  const url = new URL(migrationUrl ?? 'postgres://unset@localhost/unset');
  url.pathname = `/${database}`;
  return url.toString();
};

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

/** Exact row counts of every table and partition outside the system and queue schemas. */
const countRows = async (sql: postgres.Sql) => {
  const tables = await sql<{ schema: string; name: string }[]>`
    SELECT n.nspname AS schema, c.relname AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pgboss')
       AND n.nspname NOT LIKE 'pg\\_%'`;
  const counts = new Map<string, number>();
  for (const { schema, name } of tables) {
    const [row] = await sql.unsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM ${quote(schema)}.${quote(name)}`,
    );
    counts.set(`${schema}.${name}`, row?.n ?? -1);
  }
  return counts;
};

describe.skipIf(!backupTestsReady)('backups.dump end to end', () => {
  const s3 = startLocalS3();
  // The pre-production mode: the job holds the public key, the restore the private key.
  const pair = generateKeyPairText();
  const dataKeys = createKeyPairDataKeys({ publicKey: pair.publicKey });
  let worker: Database;
  let admin: postgres.Sql;
  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    admin = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${restoreName} WITH (FORCE)`);
    await Promise.all([admin.end(), worker.close(), s3.stop()]);
  });

  test('a dump of the test database is stored encrypted and restores into an empty database', async () => {
    const before = await countRows(admin);
    await createBackupsDump({
      settings: () => ({
        ok: true,
        runtime: {
          databaseUrl: backupUrl ?? '',
          pgDump: 'pg_dump',
          target: {
            endpoint: s3.endpoint,
            credentials: { ...s3.credentials, region: 'auto' },
            bucket: 'backups',
          },
          dataKeys,
        },
      }),
      appEnv: 'local',
      now: () => new Date('2026-12-01T02:00:00Z'),
    }).handle({}, { database: worker, logger: recordingLogger() });
    const after = await countRows(admin);

    const daily = s3.objects.get('backups/daily/2026-12-01.pgdump.enc');
    expect(daily?.body.byteLength).toBeGreaterThan(10_000);
    expect(s3.objects.has('backups/monthly/2026-12.pgdump.enc')).toBe(true);
    // pg_dump's custom format starts with "PGDMP"; the stored object must not.
    expect(Buffer.from(daily!.body.subarray(0, 5)).toString()).not.toBe('PGDMP');

    await admin.unsafe(`CREATE DATABASE ${restoreName}`);
    await restoreDump({
      source: [daily!.body],
      dataKeys: createKeyPairDataKeys({ privateKey: pair.privateKey }),
      pgRestore: 'pg_restore',
      databaseUrl: urlFor(restoreName),
    });

    const restoredSql = postgres(urlFor(restoreName), { max: 1, onnotice: () => {} });
    const restored = await countRows(restoredSql).finally(() => restoredSql.end());
    // Other test files may write while this one runs; a table whose count moved during the
    // dump is not comparable, every other one must match exactly.
    const stable = [...before].filter(([table, n]) => after.get(table) === n);
    expect(stable.length).toBeGreaterThan(200);
    for (const [table, n] of stable) expect([table, restored.get(table)]).toEqual([table, n]);
    for (const table of [
      'public.schema_migrations',
      'public.worker_jobs',
      'public.rate_limit_policies',
      'public.remote_config',
    ]) {
      // A concurrent test file can add and remove its own rows here (worker_jobs, remote_config)
      // between the two counts: the dump holds the count of its own snapshot, which lies between
      // them. When nothing moved, the `stable` loop above has already required an exact match.
      const low = Math.min(before.get(table)!, after.get(table)!);
      const high = Math.max(before.get(table)!, after.get(table)!);
      expect(restored.get(table)).toBeGreaterThanOrEqual(low);
      expect(restored.get(table)).toBeLessThanOrEqual(high);
      expect(restored.get(table)).toBeGreaterThan(0);
    }
  }, 180_000);
});
