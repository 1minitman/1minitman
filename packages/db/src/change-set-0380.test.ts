import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0380_emergency_numbers_text_only.sql (P-1429, TRX-1204; GAP-MOD15-08): the
// website's `emergency_numbers` setting holds no number or verification (TRX-022: `countries` is
// their source). After the migration the stored value carries none; run again on a value that
// does, it strips exactly those three keys and keeps the country and its text; a value without
// them is left as it is. Every write runs in an owner transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = new URL('../migrations/0380_emergency_numbers_text_only.sql', import.meta.url);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

const stored = (tx: postgres.Sql | postgres.TransactionSql) =>
  tx<{ value: Record<string, unknown>[]; version: number }[]>`
    SELECT value, version FROM site_settings WHERE key = 'emergency_numbers'`;

describe.skipIf(!ready)('0380 · emergency_numbers holds text only', () => {
  test('after the migration the stored value names no number or verification', async () => {
    const [row] = await stored(owner);
    expect(row).toBeDefined();
    for (const entry of row!.value) {
      expect(
        Object.keys(entry).filter((k) => ['number', 'verified_by', 'verified_at'].includes(k)),
      ).toEqual([]);
    }
    // The seeded country stays (0001: Nigeria).
    expect(row!.value.map((entry) => entry.country)).toContain('NG');
  });

  test('run again: strips only the three keys, keeps order and text; a clean value is untouched', async () => {
    const sql = await Bun.file(MIGRATION.pathname).text();
    try {
      await owner.begin(async (tx) => {
        const legacy = [
          {
            country: 'NG',
            number: '112',
            verified_by: 'legal',
            verified_at: '2026-12-01T00:00:00Z',
            service: { en: 'Police, fire and ambulance' },
          },
          { country: 'GH', number: '112', notes: { en: 'Free from any phone' } },
          { country: 'KE' },
        ];
        await tx`UPDATE site_settings SET value = ${JSON.stringify(legacy)}::text::jsonb
                  WHERE key = 'emergency_numbers'`;
        const [before] = await stored(tx);
        await tx.unsafe(sql);
        const [after] = await stored(tx);
        expect(after!.value).toEqual([
          { country: 'NG', service: { en: 'Police, fire and ambulance' } },
          { country: 'GH', notes: { en: 'Free from any phone' } },
          { country: 'KE' },
        ]);
        expect(after!.version).toBe(before!.version + 1);
        // A second run finds nothing to strip: the value and its version stay.
        await tx.unsafe(sql);
        expect([...(await stored(tx))]).toEqual([after!]);
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
  });
});
