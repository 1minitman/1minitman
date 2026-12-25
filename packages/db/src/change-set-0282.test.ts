import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0282_bounds_for_code_clamped_keys.sql (P-1000, TRX-776): the bounds the code
// already enforced are on the key rows now, and a key whose live value is outside them is left
// alone and named in a NOTICE (coordinator, 25 Dec 2026).

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const notices: string[] = [];
const owner = postgres(url ?? '', {
  max: 1,
  onnotice: (notice) => {
    notices.push(String(notice.message));
  },
});
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0282_bounds_for_code_clamped_keys.sql'),
  'utf8',
);

const BOUNDS: Record<string, [number, number]> = {
  'evidence.viewer_idle_minutes': [1, 120],
  'gold.new_account_abroad_ds_7d': [0, 1000],
  'block.undo_seconds': [0, 3600],
  'block.rematch_hours': [0, 8760],
  'webhooks.retry_max_attempts': [1, 10],
  'webhooks.retry_backoff_seconds': [10, 3600],
  'billing.grace_days': [1, 30],
  'spotlight.rotations_per_week': [0, 3],
};

/** Thrown to roll a probe back: nothing it did is kept. */
class Rollback extends Error {}

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0282 · bounds for the keys the code clamped (P-1000)', () => {
  test('each key carries the bounds its reader enforces, and its seeded value is inside them', async () => {
    const rows = await owner<{ key: string; min: number; max: number; value: unknown }[]>`
      SELECT key, min_value::int AS min, max_value::int AS max, value
        FROM remote_config WHERE key IN ${owner(Object.keys(BOUNDS))} ORDER BY key`;
    expect(rows.map((r) => r.key)).toEqual(Object.keys(BOUNDS).sort());
    for (const row of rows) {
      const [lo, hi] = BOUNDS[row.key]!;
      expect({ key: row.key, min: row.min, max: row.max }).toEqual({
        key: row.key,
        min: lo,
        max: hi,
      });
      if (typeof row.value === 'number') {
        expect(row.value).toBeGreaterThanOrEqual(lo);
        expect(row.value).toBeLessThanOrEqual(hi);
      }
    }
  });

  test('a live value outside the new bounds: that key is left alone and named in a NOTICE', async () => {
    notices.length = 0;
    let seen: { key: string; min: number | null; max: number | null }[] = [];
    await owner
      .begin(async (tx) => {
        // As before 0282, with an admin having saved a value the code would have replaced.
        await tx`UPDATE remote_config SET min_value = NULL, max_value = NULL
                  WHERE key IN ${tx(Object.keys(BOUNDS))}`;
        await tx`UPDATE remote_config SET value = '999'::jsonb
                  WHERE key = 'evidence.viewer_idle_minutes'`;
        await tx.unsafe(MIGRATION);
        seen = await tx<{ key: string; min: number | null; max: number | null }[]>`
          SELECT key, min_value::int AS min, max_value::int AS max
            FROM remote_config WHERE key IN ('evidence.viewer_idle_minutes', 'billing.grace_days')
           ORDER BY key`;
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    expect(seen).toEqual([
      { key: 'billing.grace_days', min: 1, max: 30 },
      { key: 'evidence.viewer_idle_minutes', min: null, max: null },
    ]);
    expect(
      notices.some((n) => n.includes('evidence.viewer_idle_minutes') && n.includes('999')),
    ).toBe(true);
    // Rolled back: the live row is as the migration left it.
    const [kept] = await owner<{ min: number; value: unknown }[]>`
      SELECT min_value::int AS min, value FROM remote_config WHERE key = 'evidence.viewer_idle_minutes'`;
    expect(kept!.min).toBe(1);
    expect(kept!.value).not.toBe(999);
  });
});
