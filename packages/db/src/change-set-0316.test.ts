import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0316_frozen_evidence.sql and its grant in roles/roles.sql (P-1063, TRX-839;
// GAP-MOD09-101) from the catalogue: both evidence tables carry the frozen-copy columns and their
// CHECKs, the update trigger is evidence_freeze_only(), app_worker may update the four columns and
// no other, the admin API reads them, the member API reads none, and `evidence.freeze` is
// catalogued every 5 minutes. The rows' behaviour (the freeze once, a key under e/frozen/, the
// worker refused any other column) is proven with the job in the worker's
// evidence/freeze.integration.test.ts.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

const TABLES = ['report_evidence', 'appeal_evidence'] as const;
const FROZEN = ['frozen_key', 'frozen_mime', 'frozen_at', 'frozen_state'] as const;

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0316: frozen evidence copies', () => {
  test('both tables have the four nullable columns and the three CHECKs', async () => {
    for (const table of TABLES) {
      const columns = await owner<{ column: string; type: string; nullable: string }[]>`
        SELECT column_name AS column, data_type AS type, is_nullable AS nullable
          FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = ${table}
           AND column_name = ANY (${`{${FROZEN.join(',')}}`}::text[])
         ORDER BY column_name`;
      expect([...columns]).toEqual([
        { column: 'frozen_at', type: 'timestamp with time zone', nullable: 'YES' },
        { column: 'frozen_key', type: 'text', nullable: 'YES' },
        { column: 'frozen_mime', type: 'text', nullable: 'YES' },
        { column: 'frozen_state', type: 'text', nullable: 'YES' },
      ]);
      const checks = await owner<{ name: string }[]>`
        SELECT conname AS name FROM pg_constraint
         WHERE conrelid = ${table}::regclass AND contype = 'c' AND conname LIKE ${`${table}_frozen%`}
         ORDER BY conname`;
      expect(checks.map((c) => c.name)).toEqual([
        `${table}_frozen_copy_check`,
        `${table}_frozen_key_check`,
        `${table}_frozen_state_check`,
      ]);
    }
  });

  test('the update trigger of both tables is evidence_freeze_only()', async () => {
    const triggers = await owner<{ table: string; fn: string }[]>`
      SELECT t.tgrelid::regclass::text AS table, p.proname AS fn
        FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE t.tgname IN ('trg_report_evidence_frozen', 'trg_appeal_evidence_frozen')
       ORDER BY 1`;
    expect([...triggers]).toEqual([
      { table: 'appeal_evidence', fn: 'evidence_freeze_only' },
      { table: 'report_evidence', fn: 'evidence_freeze_only' },
    ]);
  });

  test('app_worker updates the frozen columns only; the admin API reads them; the member API reads none', async () => {
    for (const table of TABLES) {
      const rows = await owner<{ column: string; worker: boolean; admin: boolean; api: boolean }[]>`
        SELECT a.attname AS column,
               has_column_privilege('app_worker', ${table}::regclass, a.attname, 'UPDATE') AS worker,
               has_column_privilege('app_admin_api', ${table}::regclass, a.attname, 'SELECT') AS admin,
               has_column_privilege('app_api', ${table}::regclass, a.attname, 'SELECT') AS api
          FROM pg_attribute a
         WHERE a.attrelid = ${table}::regclass AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY a.attname`;
      expect(rows.length).toBeGreaterThan(FROZEN.length);
      for (const row of rows) {
        expect([row.column, row.worker]).toEqual([
          row.column,
          (FROZEN as readonly string[]).includes(row.column),
        ]);
        expect([row.column, row.admin, row.api]).toEqual([row.column, true, false]);
      }
    }
  });

  test('evidence.freeze is catalogued every 5 minutes, runnable on demand, not destructive', async () => {
    const [job] = await owner<
      { cron: string; run_now_allowed: boolean; is_destructive: boolean; is_active: boolean }[]
    >`SELECT cron, run_now_allowed, is_destructive, is_active FROM worker_jobs
       WHERE name = 'evidence.freeze'`;
    expect(job).toEqual({
      cron: '*/5 * * * *',
      run_now_allowed: true,
      is_destructive: false,
      is_active: true,
    });
  });
});
