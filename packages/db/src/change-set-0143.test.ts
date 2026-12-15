import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0143_support_member_writes.sql (MOD-14-API-02, P-0544; TRX-329) with roles.sql:
// the support definers answer for a member only, only the member API executes them, and the client
// ids are no API's to read. The behaviour through the member API is the API's integration test.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const api = postgres(urls.member ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
  await api.end();
});

const FUNCTIONS = [
  'open_support_ticket(uuid, text, text, uuid, text)',
  'post_support_message(uuid, uuid, text, text)',
  'mark_support_read(uuid)',
  'support_ticket_messages(uuid, timestamptz, uuid, integer)',
  'send_feedback(uuid, smallint, text, text, platform_t, text)',
];

describe.skipIf(!ready)('migration 0143: support member writes', () => {
  test('each definer: a pinned search path, executable by the member API only', async () => {
    for (const fn of FUNCTIONS) {
      const [row] = await owner<{ definer: boolean; config: string[] | null }[]>`
        SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = ${fn}::regprocedure`;
      expect({ fn, definer: row?.definer, config: row?.config }).toEqual({
        fn,
        definer: true,
        config: ['search_path=public, pg_temp'],
      });
      const grants = await owner<{ role: string; ok: boolean }[]>`
        SELECT r AS role, has_function_privilege(r, ${fn}, 'EXECUTE') AS ok
          FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) AS r`;
      expect(Object.fromEntries(grants.map((g) => [g.role, g.ok]))).toEqual({
        app_api: true,
        app_admin_api: false,
        app_worker: false,
      });
    }
  });

  test('the two helpers are callable by no API role', async () => {
    for (const fn of ['support_member()', 'support_claim_client_id(uuid, uuid, text)']) {
      const grants = await owner<{ role: string; ok: boolean }[]>`
        SELECT r AS role, has_function_privilege(r, ${fn}, 'EXECUTE') AS ok
          FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) AS r`;
      expect({ fn, grants: Object.fromEntries(grants.map((g) => [g.role, g.ok])) }).toEqual({
        fn,
        grants: { app_api: false, app_admin_api: false, app_worker: false },
      });
    }
  });

  test('with no member set, every definer refuses (42501)', async () => {
    const calls = [
      api`SELECT * FROM open_support_ticket(gen_random_uuid(), 'x', NULL, NULL, NULL)`,
      api`SELECT post_support_message(gen_random_uuid(), gen_random_uuid(), 'x', NULL)`,
      api`SELECT mark_support_read(gen_random_uuid())`,
      api`SELECT * FROM support_ticket_messages(gen_random_uuid(), NULL, NULL, 10)`,
      api`SELECT send_feedback(gen_random_uuid(), 3::smallint, NULL, NULL, NULL, NULL)`,
    ];
    for (const call of calls) {
      const code = await call.then(
        () => 'ok',
        (error: unknown) => (error as { code?: string }).code,
      );
      expect(code).toBe('42501');
    }
  });

  test('support_client_ids: row security on, no policy, no member API grant', async () => {
    const [table] = await owner<{ on: boolean; policies: number }[]>`
      SELECT relrowsecurity AS on,
             (SELECT count(*)::int FROM pg_policies WHERE tablename = 'support_client_ids') AS policies
        FROM pg_class WHERE relname = 'support_client_ids' AND relkind = 'r'`;
    expect({ ...table }).toEqual({ on: true, policies: 0 });
    const [grant] = await owner<{ ok: boolean }[]>`
      SELECT has_table_privilege('app_api', 'support_client_ids', 'SELECT, INSERT, UPDATE, DELETE') AS ok`;
    expect(grant!.ok).toBe(false);
  });
});
