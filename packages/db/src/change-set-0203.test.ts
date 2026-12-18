import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0203_stats_refresh.sql and its roles.sql grant (MOD-18-WRK-01, P-0654, TRX-435)
// on a real database: refresh_stats_view() is a definer with a pinned search_path that only the
// worker may run; it refuses any name but the six views, answers false while another transaction
// holds that view's lock, and otherwise refreshes it.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const owner = connect(urls.owner);
const api = connect(urls.api);
const admin = connect(urls.admin);
const worker = connect(urls.worker);
afterAll(() => Promise.all([owner, api, admin, worker].map((sql) => sql.end())));

const refusal = async (run: () => PromiseLike<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

describe.skipIf(!ready)('0203 · refresh_stats_view()', () => {
  test('one definer with a pinned search_path, executable by app_worker only', async () => {
    const [fn] = await owner<
      { definer: boolean; config: string[]; grantees: string[]; publicRole: boolean }[]
    >`
      SELECT p.prosecdef AS definer, p.proconfig AS config,
             ARRAY(SELECT r.rolname::text FROM aclexplode(p.proacl) e JOIN pg_roles r ON r.oid = e.grantee
                    WHERE e.privilege_type = 'EXECUTE' AND r.rolname LIKE 'app\\_%' ORDER BY r.rolname) AS grantees,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) e WHERE e.grantee = 0) AS "publicRole"
        FROM pg_proc p
       WHERE p.proname = 'refresh_stats_view' AND p.pronamespace = 'public'::regnamespace`;
    expect(fn).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      grantees: ['app_worker'],
      publicRole: false,
    });
  });

  test('the member API and the admin API may not run it', async () => {
    expect(await refusal(() => api`SELECT refresh_stats_view('mv_moderation_sla')`)).toBe('42501');
    expect(await refusal(() => admin`SELECT refresh_stats_view('mv_moderation_sla')`)).toBe(
      '42501',
    );
  });

  test('any name but the six views is refused (22023), a quoted one too', async () => {
    for (const name of ['users', 'mv_moderation_sla; DROP TABLE users', 'MV_MODERATION_SLA', '']) {
      expect(await refusal(() => worker`SELECT refresh_stats_view(${name})`)).toBe('22023');
    }
    expect(await refusal(() => worker`SELECT refresh_stats_view(NULL)`)).toBe('22023');
  });

  test('true when it refreshes; false while another transaction holds the view’s lock', async () => {
    const [done] = await worker<
      { done: boolean }[]
    >`SELECT refresh_stats_view('mv_moderation_sla') AS done`;
    expect(done!.done).toBe(true);
    await owner.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('stats.refresh:mv_moderation_sla'))`;
      const [held] = await worker<{ done: boolean }[]>`
        SELECT refresh_stats_view('mv_moderation_sla') AS done`;
      expect(held!.done).toBe(false);
    });
  });

  test('the refresh is concurrent: a reader is not blocked while a refresh’s transaction is open', async () => {
    // A plain REFRESH takes ACCESS EXCLUSIVE until commit and would block every dashboard read;
    // CONCURRENTLY takes EXCLUSIVE, which readers pass. The reader gives up after 500 ms.
    await worker.begin(async (tx) => {
      const [done] = await tx<{ done: boolean }[]>`
        SELECT refresh_stats_view('mv_moderation_sla') AS done`;
      expect(done!.done).toBe(true);
      const read = await owner.begin(async (reader) => {
        await reader`SET LOCAL lock_timeout = '500ms'`;
        return refusal(() => reader`SELECT count(*) FROM mv_moderation_sla`);
      });
      expect(read).toBe('ok');
    });
  });
});
