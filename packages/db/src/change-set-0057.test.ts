import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0057_member360_overview_items.sql (MOD-05-API-03a, P-0400; GAP-MOD05-11) on a
// real database: the Member 360 overview length is seeded with its value, type, visibility,
// bounds and group, and running the file again keeps a value already set. Writes only inside a
// rolled-back transaction.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

const KEY = 'admin.member360_overview_items';

describe.skipIf(!ready)('migration 0057: the Member 360 overview length', () => {
  test('the key carries the value, type, visibility, bounds and group of GAP-MOD05-11', async () => {
    const rows = await owner`
      SELECT key, value, value_type, is_public, source_ref, min_value::text, max_value::text,
             unit, group_key
        FROM remote_config WHERE key = ${KEY}`;
    expect([...rows]).toEqual([
      {
        key: KEY,
        value: 10,
        value_type: 'int',
        is_public: false,
        source_ref: 'A10',
        min_value: '1',
        max_value: '25',
        unit: 'items',
        group_key: 'admin',
      },
    ]);
  });

  test('running the file a second time keeps a value already set', async () => {
    const file = await Bun.file(
      new URL('../migrations/0057_member360_overview_items.sql', import.meta.url),
    ).text();
    let value: unknown = 'not read';
    await owner
      .begin(async (tx) => {
        await tx`UPDATE remote_config SET value = '5'::jsonb WHERE key = ${KEY}`;
        await tx.unsafe(file);
        const [row] = await tx<{ value: unknown }[]>`
          SELECT value FROM remote_config WHERE key = ${KEY}`;
        value = row?.value;
        throw new Error('rollback');
      })
      .catch((error: unknown) => {
        if (!(error instanceof Error) || error.message !== 'rollback') throw error;
      });
    expect(value).toBe(5);
  });
});
