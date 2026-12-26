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

  test('an unfrozen row may not lose its media_id: neither directly nor by its asset’s deletion (ON DELETE SET NULL)', async () => {
    // As the owner login, which no grant stops: only the trigger can refuse.
    const run = crypto.randomUUID().slice(0, 8);
    const users = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`p1063.db.${run}.1@example.invalid`}, 'Synthetic', 'active', 10),
             (${`p1063.db.${run}.2@example.invalid`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
    const [reporter, reported] = users.map((u) => u.id) as [string, string];
    let reportId: string | undefined;
    const refused = async (body: (tx: postgres.TransactionSql) => Promise<unknown>) => {
      try {
        await owner.begin(async (tx) => {
          await body(tx);
        });
        return 'ok';
      } catch (error) {
        return (error as { code?: string }).code ?? 'error';
      }
    };
    try {
      const [report] = await owner<{ id: string }[]>`
        INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                             severity, sla_due_at)
        VALUES (${reporter}::uuid, ${reported}::uuid, 'user', 'chat_actions', 'harass', 3,
                now() + interval '1 hour')
        RETURNING id::text AS id`;
      reportId = report!.id;
      const [asset] = await owner<{ id: string }[]>`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                  moderation_status)
        VALUES (${reported}::uuid, 'photo', ${`u/${reported}/${run}`}, 'image/jpeg', 3, 'active',
                'not_required', 'approved')
        RETURNING id::text AS id`;
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO report_evidence (report_id, kind, media_id)
        VALUES (${reportId}::uuid, 'media', ${asset!.id}::uuid) RETURNING id::text AS id`;

      expect(
        await refused(
          (tx) => tx`UPDATE report_evidence SET media_id = NULL WHERE id = ${row!.id}::uuid`,
        ),
      ).toBe('42501');
      expect(
        await refused((tx) => tx`DELETE FROM media_assets WHERE id = ${asset!.id}::uuid`),
      ).toBe('42501');
      const [still] = await owner<{ media_id: string | null; assets: number }[]>`
        SELECT media_id::text AS media_id,
               (SELECT count(*)::int FROM media_assets WHERE id = ${asset!.id}::uuid) AS assets
          FROM report_evidence WHERE id = ${row!.id}::uuid`;
      expect({ ...still }).toEqual({ media_id: asset!.id, assets: 1 });
    } finally {
      await owner.begin(async (tx) => {
        // report_evidence is append-only: it goes with its report (ON DELETE CASCADE).
        if (reportId) await tx`DELETE FROM reports WHERE id = ${reportId}::uuid`;
        await tx`DELETE FROM media_assets WHERE user_id IN (${reporter}::uuid, ${reported}::uuid)`;
        await tx`DELETE FROM users WHERE id IN (${reporter}::uuid, ${reported}::uuid)`;
      });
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
