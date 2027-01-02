import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0385_face_duplicate_search_switch.sql (P-1467's switch, P-1477, TRX-1252;
// GAP-MOD06-39): verification.duplicate_face_search_enabled seeded false, internal, with its A24
// note naming GAP-MOD06-39; an admin's edit survives a second run. Writes run as the owner inside
// a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0385_face_duplicate_search_switch.sql'),
  'utf8',
);
const KEY = 'verification.duplicate_face_search_enabled';

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

describe.skipIf(!ready)('migration 0385: the face duplicate search switch', () => {
  test('seeded false, a bool, internal, its note naming GAP-MOD06-39', async () => {
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT value, value_type, is_public, description FROM remote_config WHERE key = ${KEY}`;
    expect({ value: row!.value, type: row!.value_type, public: row!.is_public }).toEqual({
      value: false,
      type: 'bool',
      public: false,
    });
    expect(String(row!.description)).toContain('GAP-MOD06-39');
  });

  test("a second run keeps an admin's value", async () => {
    const kept = await owner
      .begin(async (tx) => {
        await tx`UPDATE remote_config SET value = 'true'::jsonb WHERE key = ${KEY}`;
        await tx.unsafe(MIGRATION);
        const [row] = await tx<{ value: unknown }[]>`
          SELECT value FROM remote_config WHERE key = ${KEY}`;
        throw Object.assign(new Rollback(), { value: row?.value });
      })
      .catch((error: unknown) => {
        if (error instanceof Rollback) return (error as Rollback & { value: unknown }).value;
        throw error;
      });
    expect(kept).toBe(true);
  });
});
