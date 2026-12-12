import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

/**
 * A `pg_dump` that reads the snapshot `snapshot` (exported by the test) instead of taking its
 * own, so the row counts the test takes in that snapshot are exactly what the dump holds, however
 * other test files write meanwhile. `--version` is passed through as is (pg_dump wants it first).
 */
const snapshotPgDump = async (dir: string, snapshot: string) => {
  const path = join(dir, 'pg_dump');
  await writeFile(
    path,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then exec pg_dump "$@"; fi',
      `exec pg_dump --snapshot=${snapshot} "$@"`,
      '',
    ].join('\n'),
  );
  await chmod(path, 0o700);
  return path;
};

/** Exact row counts of every table and partition outside the system and queue schemas. */
const countRows = async (sql: postgres.Sql | postgres.ReservedSql) => {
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
  // The restore target is a full copy of the schema, and DROP DATABASE requests a checkpoint: on
  // a busy CI runner that took longer than the 5 s default and failed the suite after its test
  // had passed (run 48827204422, P-0350). WITH (FORCE) ends any session still on the target; the
  // hook gets its own bound, and the clients that need no database close first.
  afterAll(async () => {
    await Promise.all([worker.close(), s3.stop()]);
    await admin.unsafe(`DROP DATABASE IF EXISTS ${restoreName} WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  test('a dump of the test database is stored encrypted and restores into an empty database', async () => {
    // Concurrent test files insert and delete rows while this runs, so counts taken before or
    // after the dump need not match it. The test exports a snapshot, counts in it, and has the
    // job's pg_dump read that same snapshot: every table must then restore exactly.
    const dir = await mkdtemp(join(tmpdir(), 'backups-e2e-'));
    const snap = await admin.reserve();
    let expected: Map<string, number>;
    try {
      await snap.unsafe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const [exported] = await snap.unsafe<{ id: string }[]>('SELECT pg_export_snapshot() AS id');
      expected = await countRows(snap);
      const pgDump = await snapshotPgDump(dir, exported!.id);
      await createBackupsDump({
        settings: () => ({
          ok: true,
          runtime: {
            databaseUrl: backupUrl ?? '',
            pgDump,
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
    } finally {
      await snap.unsafe('COMMIT').catch(() => undefined);
      snap.release();
      await rm(dir, { recursive: true, force: true });
    }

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
    expect(expected.size).toBeGreaterThan(200);
    expect(Object.fromEntries(restored)).toEqual(Object.fromEntries(expected));
    for (const table of [
      'public.schema_migrations',
      'public.worker_jobs',
      'public.rate_limit_policies',
      'public.remote_config',
    ]) {
      expect(restored.get(table)).toBeGreaterThan(0);
    }
  }, 180_000);
});
