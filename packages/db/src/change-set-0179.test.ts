import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0179_group_staff_pause.sql (MOD-12-API-09, P-0584; TRX-369): groups.paused_by_admin
// names an admin; members cannot write it (row security on groups has only SELECT policies, so
// app_api changes a group only through the definers; app_admin_api and app_worker bypass it by
// design), and update_group() is still a definer with the search path pinned for app_api only.
// What the marker does is proven in apps/api `groups-admin.integration.test.ts`.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const SIGNATURE = 'update_group(uuid, uuid, text, jsonb)';
const ROLES = ['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public'];

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0179 · the staff pause', () => {
  test('the marker names an admin; groups take no member write; update_group as before', async () => {
    const [column] = await owner<{ type: string; nullable: string; references: string | null }[]>`
      SELECT c.data_type AS type, c.is_nullable AS nullable,
             (SELECT confrelid::regclass::text FROM pg_constraint
               WHERE conrelid = 'groups'::regclass AND contype = 'f'
                 AND conkey = ARRAY[c.ordinal_position::smallint]) AS references
        FROM information_schema.columns c
       WHERE c.table_schema = 'public' AND c.table_name = 'groups' AND c.column_name = 'paused_by_admin'`;
    const [rls] = await owner<{ on: boolean }[]>`
      SELECT relrowsecurity AS on FROM pg_class WHERE oid = 'groups'::regclass`;
    const policies = await owner<{ cmd: string }[]>`
      SELECT DISTINCT cmd FROM pg_policies WHERE schemaname = 'public' AND tablename = 'groups'`;
    const bypass = await owner<{ role: string }[]>`
      SELECT rolname AS role FROM pg_roles
       WHERE rolname = ANY(${ROLES}::text[]) AND rolbypassrls ORDER BY rolname`;
    const [fn] = await owner<{ definer: boolean; config: string[] | null; body: string }[]>`
      SELECT prosecdef AS definer, proconfig AS config, prosrc AS body
        FROM pg_proc WHERE oid = ${SIGNATURE}::regprocedure`;
    const callers = await owner<{ role: string }[]>`
      SELECT r AS role FROM unnest(${ROLES}::text[]) AS r
       WHERE has_function_privilege(r, ${SIGNATURE}, 'EXECUTE')`;
    expect({
      column,
      rls: [rls!.on, policies.map((p) => p.cmd)],
      bypass: bypass.map((b) => b.role),
      definer: [fn!.definer, fn!.config, fn!.body.includes("'paused by staff'")],
      callers: callers.map((c) => c.role),
    }).toEqual({
      column: { type: 'uuid', nullable: 'YES', references: 'admin_users' },
      rls: [true, ['SELECT']],
      bypass: ['app_admin_api', 'app_worker'],
      definer: [true, ['search_path=public, pg_temp'], true],
      callers: ['app_api'],
    });
  });
});
