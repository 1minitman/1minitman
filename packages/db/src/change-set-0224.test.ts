import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0224_discovery_distance_steps.sql (MOD-07, P-0777, TRX-552, GAP-MOD07-06): the
// public `discovery.distance_steps_km` row is seeded as an ascending list within 1–500 km, and the
// migration run again keeps a value an editor has set. Writes run as the owner in a transaction
// that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0224_discovery_distance_steps.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

const rolledBack = async (fn: (tx: postgres.TransactionSql) => Promise<void>) => {
  try {
    await owner.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
};

const row = async (tx: postgres.Sql | postgres.TransactionSql) => {
  const [found] = await tx<
    { value: unknown; value_type: string; is_public: boolean; group_key: string }[]
  >`SELECT value, value_type, is_public, group_key FROM remote_config
     WHERE key = 'discovery.distance_steps_km'`;
  return found;
};

describe.skipIf(!ready)('migration 0224: discovery.distance_steps_km', () => {
  test('seeded public in the discovery group, ascending, within 1–500 km', async () => {
    const found = await row(owner);
    expect(found).toMatchObject({ value_type: 'json', is_public: true, group_key: 'discovery' });
    const steps = found!.value as number[];
    expect(steps).toEqual([10, 25, 50, 100, 200, 500]);
    for (const [i, step] of steps.entries()) {
      expect(Number.isInteger(step) && step >= 1 && step <= 500).toBe(true);
      if (i > 0) expect(step).toBeGreaterThan(steps[i - 1]!);
    }
  });

  test('run again, it keeps a value an editor has set', async () => {
    await rolledBack(async (tx) => {
      await tx`UPDATE remote_config SET value = '[20, 40]'::jsonb
                WHERE key = 'discovery.distance_steps_km'`;
      await tx.unsafe(MIGRATION);
      expect((await row(tx))!.value).toEqual([20, 40]);
    });
  });
});
