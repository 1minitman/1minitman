import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0325_vendor_health_checks_redis.sql (P-1096, TRX-870): vendor_health_checks
// takes the worker's Redis probe (vendor 'redis') and still refuses a vendor not on the list, and
// a second run changes nothing. Every probe that writes runs in a transaction rolled back.

const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0325_vendor_health_checks_redis.sql'),
  'utf8',
);
const CONSTRAINT = 'vendor_health_checks_vendor_check';

/** Thrown to roll a probe back: nothing it did is kept. */
class Rollback extends Error {}
const probe = async <T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let result: T | undefined;
  await owner
    .begin(async (tx) => {
      result = await fn(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result as T;
};

/** Inserts one probe row of `vendor`; the SQLSTATE of the refusal, or null when it is taken. */
const insertVendor = async (tx: postgres.TransactionSql, vendor: string) => {
  try {
    await tx.savepoint(
      (sp) => sp`
      INSERT INTO vendor_health_checks (vendor, ok, latency_ms, detail)
      VALUES (${vendor}, true, 1, 'pong')`,
    );
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? 'unknown';
  }
};

/** Every CHECK on vendor_health_checks that names the vendor column: name and definition. */
const vendorChecks = (sql: postgres.Sql | postgres.TransactionSql) =>
  sql<{ name: string; def: string }[]>`
    SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'vendor_health_checks'::regclass AND c.contype = 'c'
       AND a.attname = 'vendor'
     ORDER BY c.conname`;

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0325 · vendor_health_checks takes redis (P-1096)', () => {
  test('one CHECK on vendor, under the baseline`s generated name, listing redis', async () => {
    const checks = await vendorChecks(owner);
    expect(checks.map((check) => check.name)).toEqual([CONSTRAINT]);
    expect(checks[0]!.def).toContain("'redis'::text");
    // The baseline's 14 stay.
    for (const vendor of ['termii', 'twilio', 'whatsapp', 'cloudflare', 'posthog', 'stripe']) {
      expect(checks[0]!.def).toContain(`'${vendor}'::text`);
    }
  });

  test('a redis probe row is taken; a vendor not on the list is refused (23514)', async () => {
    const outcome = await probe(async (tx) => ({
      // Positive control: a baseline vendor is taken.
      termii: await insertVendor(tx, 'termii'),
      redis: await insertVendor(tx, 'redis'),
      unknown: await insertVendor(tx, 'memcached'),
      empty: await insertVendor(tx, ''),
    }));
    expect(outcome).toEqual({ termii: null, redis: null, unknown: '23514', empty: '23514' });
  });

  test('a second run changes nothing: the same one CHECK, redis still taken', async () => {
    const before = await vendorChecks(owner);
    const after = await probe(async (tx) => {
      await tx.unsafe(MIGRATION).simple();
      return {
        checks: (await vendorChecks(tx)).map((check) => ({ ...check })),
        redis: await insertVendor(tx, 'redis'),
        unknown: await insertVendor(tx, 'memcached'),
      };
    });
    expect(after).toEqual({
      checks: before.map((check) => ({ ...check })),
      redis: null,
      unknown: '23514',
    });
  });
});
