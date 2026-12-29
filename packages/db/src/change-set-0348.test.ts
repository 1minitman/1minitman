import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0348_groups_icon_keys_row.sql (P-1266, TRX-1040; GAP-MOD12-26): the
// `groups.icon_keys` row exists, not set (JSON null), typed json, public, in the groups group,
// changed under `config.remote` like the other keys, so the console can set the list; and running
// the file again keeps a list already set (in a transaction rolled back, so nothing stays).

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const FILE = join(import.meta.dir, '..', 'migrations', '0348_groups_icon_keys_row.sql');

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0348 · groups.icon_keys row (P-1266)', () => {
  test('seeded not set: JSON null, json, public, groups, config.remote', async () => {
    const [row] = await owner<
      {
        is_null: boolean;
        value_type: string;
        is_public: boolean;
        group_key: string;
        permission_key: string;
        source_ref: string;
      }[]
    >`
      SELECT value = 'null'::jsonb AS is_null, value_type::text AS value_type, is_public, group_key,
             permission_key, source_ref
        FROM remote_config WHERE key = 'groups.icon_keys'`;
    expect(row).toEqual({
      is_null: true,
      value_type: 'json',
      is_public: true,
      group_key: 'groups',
      permission_key: 'config.remote',
      source_ref: 'GAP-MOD12-26',
    });
  });

  test('running the file again keeps a list already set', async () => {
    const sentinel = new Error('roll back');
    const kept = await owner
      .begin(async (tx) => {
        await tx`UPDATE remote_config SET value = '["books","music"]'::jsonb WHERE key = 'groups.icon_keys'`;
        await tx.unsafe(readFileSync(FILE, 'utf8'));
        const [row] = await tx<{ value: unknown }[]>`
          SELECT value FROM remote_config WHERE key = 'groups.icon_keys'`;
        throw Object.assign(sentinel, { value: row?.value });
      })
      .catch((error: unknown) =>
        error === sentinel ? (sentinel as Error & { value: unknown }).value : error,
      );
    expect(kept).toEqual(['books', 'music']);
    const [after] = await owner<{ is_null: boolean }[]>`
      SELECT value = 'null'::jsonb AS is_null FROM remote_config WHERE key = 'groups.icon_keys'`;
    expect(after!.is_null).toBe(true);
  });
});
