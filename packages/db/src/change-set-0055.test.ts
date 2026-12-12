import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0055_member_admin_constants.sql (MOD-05-DB-01, P-0392; GAP-MOD05-05, TRX-052)
// on a real database: the four member-administration constants are seeded with the spec's values,
// types, visibility, bounds and groups, and running the file again keeps a value already set.
// Writes only inside a rolled-back transaction.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

const KEYS = [
  'admin.bulk_action_max',
  'admin.pii_reveal_seconds',
  'appeals.restricted_text_max',
  'safety.sanction_durations',
];

interface Row {
  key: string;
  value: unknown;
  value_type: string;
  is_public: boolean;
  source_ref: string;
  min_value: string | null;
  max_value: string | null;
  unit: string | null;
  group_key: string | null;
}

describe.skipIf(!ready)('migration 0055: member-administration constants', () => {
  test('the four keys carry the values, types, visibility, bounds and groups of GAP-MOD05-05', async () => {
    const rows = await owner<Row[]>`
      SELECT key, value, value_type, is_public, source_ref, min_value::text, max_value::text,
             unit, group_key
        FROM remote_config WHERE key IN ${owner(KEYS)} ORDER BY key`;
    expect([...rows]).toEqual([
      {
        key: 'admin.bulk_action_max',
        value: 50,
        value_type: 'int',
        is_public: false,
        source_ref: 'A09',
        min_value: '1',
        max_value: '50',
        unit: 'members',
        group_key: 'admin',
      },
      {
        key: 'admin.pii_reveal_seconds',
        value: 300,
        value_type: 'int',
        is_public: false,
        source_ref: 'A10',
        min_value: '60',
        max_value: '1800',
        unit: 'seconds',
        group_key: 'admin',
      },
      {
        key: 'appeals.restricted_text_max',
        value: 600,
        value_type: 'int',
        is_public: true,
        source_ref: 'AS1',
        min_value: '1',
        max_value: '1500',
        unit: 'characters',
        group_key: 'appeals',
      },
      {
        key: 'safety.sanction_durations',
        value: { restrict_hours: [24, 168, 720], suspend_days: [7, 30] },
        value_type: 'json',
        is_public: false,
        source_ref: 'A11',
        min_value: null,
        max_value: null,
        unit: null,
        group_key: 'safety',
      },
    ]);
  });

  test('running the file a second time keeps a value already set', async () => {
    const file = await Bun.file(
      new URL('../migrations/0055_member_admin_constants.sql', import.meta.url),
    ).text();
    let value: unknown = 'not read';
    await owner
      .begin(async (tx) => {
        await tx`UPDATE remote_config SET value = '25'::jsonb WHERE key = 'admin.bulk_action_max'`;
        await tx.unsafe(file);
        const [row] = await tx<{ value: unknown }[]>`
          SELECT value FROM remote_config WHERE key = 'admin.bulk_action_max'`;
        value = row?.value;
        throw new Error('rollback');
      })
      .catch((error: unknown) => {
        if (!(error instanceof Error) || error.message !== 'rollback') throw error;
      });
    expect(value).toBe(25);
  });
});
