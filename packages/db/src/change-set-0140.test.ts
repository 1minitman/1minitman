import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0140_help_votes.sql (MOD-14-API-01, P-0540; TRX-325) with roles.sql: only the
// member API casts a help vote, and a visitor's vote needs a whole SHA-256 visit hash. The votes and
// counters through the member API are the API's integration test.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const api = postgres(urls.member ?? '', { max: 1, onnotice: () => {} });
const FN = 'cast_help_vote(uuid, boolean, boolean, bytea)';

afterAll(async () => {
  await owner.end();
  await api.end();
});

describe.skipIf(!ready)('migration 0140: cast_help_vote', () => {
  test('a pinned-search-path definer, executable by the member API only', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = ${FN}::regprocedure`;
    expect({ ...fn }).toEqual({ definer: true, config: ['search_path=public, pg_temp'] });
    const grants = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role, has_function_privilege(r, ${FN}, 'EXECUTE') AS ok
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker', 'app_readonly']) AS r
       WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)`;
    expect(Object.fromEntries(grants.map((g) => [g.role, g.ok]))).toMatchObject({
      app_api: true,
      app_admin_api: false,
      app_worker: false,
    });
  });

  test('a visitor (no member set) with a hash that is not 32 bytes, or none, is refused (22023)', async () => {
    for (const hash of [Buffer.alloc(16, 1), null]) {
      const code = await api`
        SELECT cast_help_vote(gen_random_uuid(), true, false, ${hash}::bytea)`.then(
        () => 'ok',
        (error: unknown) => (error as { code?: string }).code,
      );
      expect(code).toBe('22023');
    }
  });
});
