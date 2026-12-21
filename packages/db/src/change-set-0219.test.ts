import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0219_consent_receipts_maintenance_exempt.sql (MOD-16-API-06, P-0706; TRX-484):
// `consent_receipts` joins `site_settings.maintenance.exempt_forms` beside the safety report, so a
// cookie choice is recorded during website maintenance (coordinator, Q6). Nothing else in the
// setting changes, and a second run adds nothing. The reruns happen in a transaction that is
// rolled back, so the seeded row is left as the migration made it.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  new URL('../migrations/0219_consent_receipts_maintenance_exempt.sql', import.meta.url),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

type Maintenance = { enabled: boolean; exempt_forms?: string[] } & Record<string, unknown>;

const maintenance = async (sql: postgres.Sql | postgres.TransactionSql) => {
  const [row] = await sql<{ value: Maintenance }[]>`
    SELECT value FROM site_settings WHERE key = 'maintenance'`;
  return row!.value;
};

/** Runs `body` in a transaction that is always rolled back. */
const rolledBack = async (body: (tx: postgres.TransactionSql) => Promise<void>) => {
  const rollback = new Error('rollback');
  await owner
    .begin(async (tx) => {
      await body(tx);
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
};

describe.skipIf(!ready)('0219 · consent receipts open during maintenance', () => {
  test('exempt_forms: the safety report, then consent_receipts; maintenance itself stays off', async () => {
    const value = await maintenance(owner);
    expect(value.exempt_forms).toEqual(['safety_report', 'consent_receipts']);
    expect(value.enabled).toBe(false);
  });

  test('a second run adds nothing and changes nothing else', async () => {
    await rolledBack(async (tx) => {
      const before = await maintenance(tx);
      await tx.unsafe(MIGRATION);
      expect(await maintenance(tx)).toEqual(before);
    });
  });

  test('a setting without exempt_forms gets the list with consent_receipts alone, its other keys kept', async () => {
    await rolledBack(async (tx) => {
      await tx`
        UPDATE site_settings SET value = (value - 'exempt_forms') || '{"message": "Back soon"}'::jsonb
         WHERE key = 'maintenance'`;
      const before = await maintenance(tx);
      await tx.unsafe(MIGRATION);
      const after = await maintenance(tx);
      expect(after.exempt_forms).toEqual(['consent_receipts']);
      const { exempt_forms: _added, ...rest } = after;
      expect(rest).toEqual(before);
    });
  });
});
