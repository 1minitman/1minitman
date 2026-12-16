import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// P-0601 (TRX-385, closes GAP-MOD18-22; api-coordinator 16 Dec 2026): what the member API's login
// (`app_api`) holds on MOD-18's objects after `pnpm db:roles`. The objects are listed by name, so
// a new MOD-18 table or view must be added here on purpose, with its grant decided.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

/** MOD-18's objects the member API never reads or writes (plan §3.1). */
const NONE_FOR_THE_MEMBER_API = [
  'mv_admin_daily_kpis',
  'mv_admin_daily_kpis_by_country',
  'mv_active_users_daily',
  'mv_moderation_sla',
  'mv_revenue_daily',
  'mv_city_weekly_joins',
  'store_installs_daily',
  'web_redirects_daily',
  'analytics_saved_reports',
  'scheduled_exports',
  'research_studies',
  'research_tasks',
  'research_participants',
  'research_sessions',
  'research_task_results',
  'research_findings',
  'v_research_summary',
] as const;

const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];

describe.skipIf(!ready)('MOD-18 grants of the member API login (P-0601)', () => {
  afterAll(async () => {
    await owner.end();
  });

  test('app_api holds no privilege on the 17 rollup, aggregate, report and research objects', async () => {
    const rows = await owner<{ obj: string; privilege: string }[]>`
      SELECT o AS obj, p AS privilege
        FROM unnest(${[...NONE_FOR_THE_MEMBER_API]}::text[]) AS o, unnest(${PRIVILEGES}::text[]) AS p
       WHERE has_table_privilege('app_api', o, p)`;
    expect(rows.map((r) => `${r.obj}:${r.privilege}`)).toEqual([]);
  });

  test('the admin API and the worker keep their reads of them', async () => {
    const rows = await owner<{ role: string; obj: string }[]>`
      SELECT r AS role, o AS obj
        FROM unnest(${[...NONE_FOR_THE_MEMBER_API]}::text[]) AS o,
             unnest(${['app_admin_api', 'app_worker']}::text[]) AS r
       WHERE NOT has_table_privilege(r, o, 'SELECT')`;
    expect(rows.map((r) => `${r.role}:${r.obj}`)).toEqual([]);
  });

  test('analytics_events: the member API inserts, reads back only id, and neither updates nor deletes', async () => {
    const [table] = await owner<
      { insert: boolean; select: boolean; update: boolean; delete: boolean }[]
    >`
      SELECT has_table_privilege('app_api', 'analytics_events', 'INSERT') AS insert,
             has_table_privilege('app_api', 'analytics_events', 'SELECT') AS select,
             has_table_privilege('app_api', 'analytics_events', 'UPDATE') AS update,
             has_table_privilege('app_api', 'analytics_events', 'DELETE') AS delete`;
    expect({ ...table }).toEqual({ insert: true, select: false, update: false, delete: false });
    const columns = await owner<{ column: string }[]>`
      SELECT a.attname AS column FROM pg_attribute a
       WHERE a.attrelid = 'analytics_events'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND has_column_privilege('app_api', 'analytics_events', a.attname, 'SELECT')
       ORDER BY a.attname`;
    // `id` alone, for the ingest's `INSERT ... RETURNING id`.
    expect(columns.map((c) => c.column)).toEqual(['id']);
    // The worker keeps the erasure delete (MOD-16's `erasure.run`).
    const [worker] = await owner<{ delete: boolean }[]>`
      SELECT has_table_privilege('app_worker', 'analytics_events', 'DELETE') AS delete`;
    expect(worker!.delete).toBe(true);
  });

  test('the member API can still record an event as POST /v1/events does', async () => {
    const id = await owner
      .begin(async (tx) => {
        await tx`SET LOCAL ROLE app_api`;
        const [row] = await tx<{ id: number }[]>`
        INSERT INTO analytics_events (occurred_at, event_name) VALUES (now(), 'grant.check')
        RETURNING id`;
        throw Object.assign(new Error('roll back'), { id: row!.id });
      })
      .catch((error: { id?: number | string }) => error.id);
    // A bigint id: postgres.js gives it as text.
    expect(Number(id)).toBeGreaterThan(0);
  });
});
