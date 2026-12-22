import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0234_chat_reaction_set.sql (P-0805, TRX-580, GAP-MOD08-09) on a real database:
// `chat.reaction_set` is seeded as a public json key of the chat group, not set, so the API
// accepts any single emoji until an admin sets the owner's list (actions.test.ts proves both).
// Groups keep their own key. Reads only.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0234 · chat.reaction_set (P-0805)', () => {
  test('a public json key of the chat group, seeded not set; groups keep their own key', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value_type, is_public, group_key, source_ref,
             (value IS NULL OR value = 'null'::jsonb) AS unset
        FROM remote_config WHERE key IN ('chat.reaction_set', 'groups.reaction_set')
       ORDER BY key`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      {
        key: 'chat.reaction_set',
        value_type: 'json',
        is_public: true,
        group_key: 'chat',
        source_ref: 'GAP-MOD08-09',
        unset: true,
      },
      {
        key: 'groups.reaction_set',
        value_type: 'json',
        is_public: true,
        group_key: 'groups',
        source_ref: 'GAP-MOD12-36',
        unset: true,
      },
    ]);
  });
});
