import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0275 (MOD-18-API-03, P-0957; TRX-732, TRX-090; GAP-MOD18-06) and its roles.sql
// lines on a real database:
//   * mv_admin_daily_kpis_by_country counts kind 'match' in `matches` and kind 'maybe' in
//     `maybe_matches`, by the member's users.country (ZZ: none);
//   * refresh_stats_view() records each refresh in stats_view_refreshes and keeps its definer,
//     pinned search_path and worker-only EXECUTE;
//   * only the function writes stats_view_refreshes; the admin API reads it; the member API has
//     no privilege on it.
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

const code = async (run: () => PromiseLike<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

describe.skipIf(!ready)('0275 · the by-country overview and the refresh times', () => {
  test('matches counts kind match, maybe_matches kind maybe, by users.country', async () => {
    // Two reserved test countries; the members are removed at the end, then the view refreshed.
    const run = crypto.randomUUID().slice(0, 8);
    const member = async (country: string | null, i: number) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO users (email, country) VALUES (${`p957.${run}.${i}@example.test`}, ${country})
        RETURNING id::text AS id`;
      return row!.id;
    };
    const ids = [
      await member('QY', 1),
      await member('QY', 2),
      await member('QY', 3),
      await member('QY', 4),
      await member('QX', 5),
      await member('QX', 6),
    ];
    try {
      // users.country decides, not profiles.country (coordinator, 24 Dec 2026).
      const pair = (a: string, b: string) => (a < b ? [a, b] : [b, a]);
      const insertMatch = async (a: string, b: string, kind: string) => {
        const [x, y] = pair(a, b);
        await owner`INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
                VALUES (${x!}::uuid, ${y!}::uuid, ${kind}::match_kind_t, now() + interval '1 day')`;
      };
      const [a, b, c, d, e, f] = ids as [string, string, string, string, string, string];
      await insertMatch(a, b, 'match');
      await insertMatch(c, d, 'maybe');
      await insertMatch(e, f, 'match');
      await worker`SELECT refresh_stats_view('mv_admin_daily_kpis_by_country')`;
      const rows = await admin<{ country: string; matches: string; maybe: string }[]>`
        SELECT country, sum(matches)::text AS matches, sum(maybe_matches)::text AS maybe
          FROM mv_admin_daily_kpis_by_country
         WHERE country IN ('QX', 'QY') AND day = (now() AT TIME ZONE 'UTC')::date
         GROUP BY country ORDER BY country`;
      // A match's country is its user_a's, as before; both pairs here share a country.
      expect(rows.map((r) => ({ ...r }))).toEqual([
        { country: 'QX', matches: '1', maybe: '0' },
        { country: 'QY', matches: '1', maybe: '1' },
      ]);
    } finally {
      await owner`DELETE FROM matches WHERE user_a = ANY(${`{${ids.join(',')}}`}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`;
      await worker`SELECT refresh_stats_view('mv_admin_daily_kpis_by_country')`;
    }
  });

  test('each refresh is recorded; a refused name records nothing', async () => {
    const [before] = await admin<{ at: Date }[]>`SELECT now() AS at`;
    expect((await worker`SELECT refresh_stats_view('mv_moderation_sla') AS ok`)[0]!.ok).toBe(true);
    const [row] = await admin<{ refreshed_at: Date }[]>`
      SELECT refreshed_at FROM stats_view_refreshes WHERE view_name = 'mv_moderation_sla'`;
    expect(row!.refreshed_at.getTime()).toBeGreaterThanOrEqual(before!.at.getTime() - 1000);
    expect(await code(() => worker`SELECT refresh_stats_view('users')`)).toBe('22023');
    const [none] = await owner<{ n: string }[]>`
      SELECT count(*)::text AS n FROM stats_view_refreshes WHERE view_name = 'users'`;
    expect(none!.n).toBe('0');
  });

  test('the function keeps its definer, search_path and worker-only EXECUTE', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[]; grantees: string[] }[]>`
      SELECT p.prosecdef AS definer, p.proconfig AS config,
             ARRAY(SELECT r.rolname::text FROM aclexplode(p.proacl) e JOIN pg_roles r ON r.oid = e.grantee
                    WHERE e.privilege_type = 'EXECUTE' AND r.rolname LIKE 'app\\_%' ORDER BY r.rolname) AS grantees
        FROM pg_proc p
       WHERE p.proname = 'refresh_stats_view' AND p.pronamespace = 'public'::regnamespace`;
    expect(fn).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      grantees: ['app_worker'],
    });
  });

  test('only the function writes the refresh times; the admin API reads them; the member API cannot', async () => {
    expect(await code(() => admin`SELECT count(*) FROM stats_view_refreshes`)).toBe('ok');
    for (const login of [admin, worker]) {
      expect(
        await code(
          () => login`INSERT INTO stats_view_refreshes (view_name, refreshed_at)
                      VALUES ('mv_revenue_daily', now())`,
        ),
      ).toBe('42501');
      expect(await code(() => login`UPDATE stats_view_refreshes SET refreshed_at = now()`)).toBe(
        '42501',
      );
    }
    expect(await code(() => api`SELECT count(*) FROM stats_view_refreshes`)).toBe('42501');
    expect(await code(() => api`SELECT count(*) FROM mv_admin_daily_kpis_by_country`)).toBe(
      '42501',
    );
  });
});
