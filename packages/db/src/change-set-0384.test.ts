import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0384_face_duplicate_search.sql (P-1467, TRX-1242; GAP-MOD06-36, GAP-MOD06-22):
// face_templates.vendor_face_ref_hash and its index, 'banned_face_match' as a trust signal, its
// weight added to trust.signal_weights without overwriting an admin's edit, and
// verification.duplicate_face_threshold seeded at 80; a second run changes nothing. Writes run as
// the owner inside a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0384_face_duplicate_search.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}
const rolledBack = async <T>(run: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await owner
    .begin(async (tx) => {
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

describe.skipIf(!ready)('migration 0384: the face duplicate search', () => {
  test('the hash column, nullable, with its partial index', async () => {
    const [column] = await owner<{ type: string; nullable: string }[]>`
      SELECT data_type AS type, is_nullable AS nullable FROM information_schema.columns
       WHERE table_name = 'face_templates' AND column_name = 'vendor_face_ref_hash'`;
    expect({ ...column }).toEqual({ type: 'bytea', nullable: 'YES' });
    const [index] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'idx_face_templates_ref_hash'`;
    expect(index!.def).toContain('(vendor_face_ref_hash)');
    expect(index!.def).toContain('WHERE (vendor_face_ref_hash IS NOT NULL)');
  });

  test('banned_face_match is a trust signal, at weight 1 unless an admin set one', async () => {
    const accepted = await rolledBack(async (tx) => {
      const [user] = await tx<{ id: string }[]>`
        INSERT INTO users (email, first_name, country)
        VALUES (${`p1467.${crypto.randomUUID()}@example.test`}, 'Synthetic', 'NG')
        RETURNING id::text AS id`;
      await tx`INSERT INTO trust_signals (user_id, signal, weight)
               VALUES (${user!.id}::uuid, 'banned_face_match', 1)`;
      return true;
    });
    expect(accepted).toBe(true);
    const [weights] = await owner<{ weight: number }[]>`
      SELECT (value ->> 'banned_face_match')::float AS weight FROM remote_config
       WHERE key = 'trust.signal_weights'`;
    expect(weights!.weight).toBe(1);
    // An admin's weight is kept by a second run, and the other signals' are untouched.
    const kept = await rolledBack(async (tx) => {
      await tx`UPDATE remote_config SET value = value || '{"banned_face_match": 4}'::jsonb
                WHERE key = 'trust.signal_weights'`;
      await tx.unsafe(MIGRATION);
      const [row] = await tx<{ mine: number; other: number }[]>`
        SELECT (value ->> 'banned_face_match')::float AS mine,
               (value ->> 'scam_report')::float AS other
          FROM remote_config WHERE key = 'trust.signal_weights'`;
      return row;
    });
    expect({ ...kept }).toEqual({ mine: 4, other: 1 });
  });

  test('the threshold: 80 percent, 0 to 100, set, internal; an edit survives a second run', async () => {
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT value, value_type, is_public, min_value::float AS min, max_value::float AS max, unit
        FROM remote_config WHERE key = 'verification.duplicate_face_threshold'`;
    expect({ ...row }).toEqual({
      value: 80,
      value_type: 'number',
      is_public: false,
      min: 0,
      max: 100,
      unit: 'percent',
    });
    const kept = await rolledBack(async (tx) => {
      await tx`UPDATE remote_config SET value = '90'::jsonb
                WHERE key = 'verification.duplicate_face_threshold'`;
      await tx.unsafe(MIGRATION);
      const [after] = await tx<{ value: unknown }[]>`
        SELECT value FROM remote_config WHERE key = 'verification.duplicate_face_threshold'`;
      return after!.value;
    });
    expect(kept).toBe(90);
  });
});
