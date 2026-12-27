import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { MEDIA_STATUSES } from './schema/profile';
import { databaseReady } from './test-env';

// Proves migration 0317_media_status_failed.sql (P-1054, TRX-830, M4): `media_status_t` gains
// 'failed', last, and the Drizzle model lists the same values in the same order; the file holds
// nothing but the enum value (a new value cannot be used in the file that adds it), and a second
// run changes nothing. The file itself is run in a transaction that is rolled back.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0317_media_status_failed.sql'),
  'utf8',
);

/** Thrown to roll a probe back: nothing it did is kept. */
class Rollback extends Error {}

const values = async (tx: postgres.Sql | postgres.TransactionSql) =>
  (
    await tx<{ value: string }[]>`
      SELECT e.enumlabel AS value FROM pg_enum e
       WHERE e.enumtypid = 'media_status_t'::regtype ORDER BY e.enumsortorder`
  ).map((row) => row.value);

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0317 · the failed media status (P-1054)', () => {
  test("media_status_t ends with 'failed', as the Drizzle model lists it", async () => {
    const live = await values(owner);
    expect(live).toEqual([
      'quarantine',
      'processing',
      'active',
      'hidden',
      'rejected',
      'deleted',
      'failed',
    ]);
    expect(live).toEqual([...MEDIA_STATUSES]);
  });

  test('the file holds the enum value alone, and a second run changes nothing', async () => {
    const statements = MIGRATION.split('\n')
      .filter((line) => line.trim() !== '' && !line.trim().startsWith('--'))
      .join(' ');
    expect(statements).toBe("ALTER TYPE media_status_t ADD VALUE IF NOT EXISTS 'failed';");
    let again: string[] = [];
    await owner
      .begin(async (tx) => {
        await tx.unsafe(MIGRATION);
        again = await values(tx);
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    expect(again).toEqual(await values(owner));
  });
});
