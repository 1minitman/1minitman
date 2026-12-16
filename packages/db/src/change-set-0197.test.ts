import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0197_export_download.sql and its grant in roles/roles.sql (MOD-16-API-03,
// P-0627, TRX-411; coordinator rulings of 16 Dec 2026) on a real database: record_export_download()
// as the member API (app_api, in a member context), the bounds and group of
// export.link_valid_days, and the index on data_export_requests (privacy_request_id). The rows are
// seeded by the owner for two synthetic members and removed after; the config row is only read.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const owner = connect(urls.migration);
const api = connect(urls.api);
const run = crypto.randomUUID().slice(0, 8);
let me = '';
let other = '';
/** Export ids by what each row is: ready, ready again (re-download), requested, expired, past. */
const ids: Record<string, string> = {};

/** Calls the function as the member `as` (or with no member context) and commits. */
const download = async (
  as: string | null,
  user: string,
  exportId: string,
): Promise<{ at?: Date; code?: string; hint?: string }> => {
  try {
    const at = await api.begin(async (tx) => {
      if (as) await tx`SELECT set_config('app.user_id', ${as}, true)`;
      const [row] = await tx<{ at: Date }[]>`
        SELECT record_export_download(${user}::uuid, ${exportId}::uuid) AS at`;
      return row!.at;
    });
    return { at: new Date(at) };
  } catch (error) {
    const e = error as { code?: string; hint?: string };
    return { ...(e.code ? { code: e.code } : {}), ...(e.hint ? { hint: e.hint } : {}) };
  }
};

const downloadedAt = async (id: string) => {
  const [row] = await owner<{ at: Date | null }[]>`
    SELECT downloaded_at AS at FROM data_export_requests WHERE id = ${id}::uuid`;
  return row?.at ?? null;
};

describe.skipIf(!ready)('migration 0197: the export download, its link bounds and index', () => {
  beforeAll(async () => {
    const users = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`ex.${run}.1@example.test`}, 'Synthetic', 'Member', 'active', 10),
             (${`ex.${run}.2@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`;
    [me, other] = users.map((r) => r.id) as [string, string];
    const seed = async (
      name: string,
      user: string,
      daysAgo: number,
      status: string,
      ready: boolean,
      linkFromNow: string,
    ) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO data_export_requests (user_id, requested_on, status, ready_at, storage_key,
                                          bytes, link_expires_at)
        VALUES (${user}::uuid, CURRENT_DATE - ${daysAgo}::int, ${status}::export_status_t,
                ${ready ? owner`now() - interval '1 day'` : null},
                ${ready ? `exports/scan-${run}-${name}.zip` : null}, ${ready ? 1024 : null},
                ${ready ? owner`now() + ${linkFromNow}::interval` : null})
        RETURNING id::text AS id`;
      ids[name] = row!.id;
    };
    await seed('ready', me, 0, 'ready', true, '2 days');
    await seed('again', me, 1, 'ready', true, '2 days');
    await seed('requested', me, 2, 'requested', false, '');
    await seed('expired', me, 3, 'expired', false, '');
    await seed('past', me, 4, 'ready', true, '-1 hour');
    // Still building, yet already carrying a key and a live link: only the status says not ready.
    await seed('building', me, 5, 'building', true, '2 days');
    await seed('theirs', other, 0, 'ready', true, '2 days');
  });
  afterAll(async () => {
    await owner`DELETE FROM data_export_requests WHERE user_id IN (${me}::uuid, ${other}::uuid)`;
    await owner`DELETE FROM users WHERE email LIKE ${`ex.${run}.%`}`;
    await Promise.all([owner.end(), api.end()]);
  });

  test('the definer: search_path pinned, no EXECUTE for PUBLIC, EXECUTE for app_api only', async () => {
    const [def] = await owner<{ definer: boolean; path: boolean }[]>`
      SELECT prosecdef AS definer,
             coalesce('search_path=public, pg_temp' = ANY(proconfig), false) AS path
        FROM pg_proc WHERE proname = 'record_export_download'`;
    expect(def).toEqual({ definer: true, path: true });
    const grantees = await owner<{ grantee: string }[]>`
      SELECT coalesce(r.rolname, 'PUBLIC') AS grantee
        FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
        LEFT JOIN pg_roles r ON r.oid = a.grantee
       WHERE p.proname = 'record_export_download' AND a.privilege_type = 'EXECUTE'
         AND a.grantee <> p.proowner
       ORDER BY 1`;
    expect(grantees.map((g) => g.grantee)).toEqual(['app_api']);
    const can = await owner<{ role: string; can: boolean }[]>`
      SELECT r.role, has_function_privilege(r.role, 'record_export_download(uuid, uuid)', 'EXECUTE') AS can
        FROM (VALUES ('app_api'), ('app_admin_api'), ('app_worker')) r(role) ORDER BY 1`;
    expect([...can]).toEqual([
      { role: 'app_admin_api', can: false },
      { role: 'app_api', can: true },
      { role: 'app_worker', can: false },
    ]);
  });

  test('the actor guard: another member, or no member context, is 42501; another member’s export is P0002', async () => {
    expect(await download(me, other, ids.theirs!)).toEqual({ code: '42501' });
    expect(await download(null, me, ids.ready!)).toEqual({ code: '42501' });
    expect(await download(me, me, ids.theirs!)).toEqual({ code: 'P0002' });
    expect(await downloadedAt(ids.theirs!)).toBeNull();
  });

  test('downloaded_at is set once: a second download returns the first time and changes nothing', async () => {
    const first = await download(me, me, ids.again!);
    expect(first.code).toBeUndefined();
    const stored = await downloadedAt(ids.again!);
    expect(stored).not.toBeNull();
    expect(first.at!.getTime()).toBe(new Date(stored!).getTime());
    const second = await download(me, me, ids.again!);
    expect(second.at!.getTime()).toBe(first.at!.getTime());
    expect(new Date((await downloadedAt(ids.again!))!).getTime()).toBe(first.at!.getTime());
  });

  test('refuses a row that is not ready (55000 not_ready) or past its link (55000 expired)', async () => {
    expect(await download(me, me, ids.requested!)).toEqual({ code: '55000', hint: 'not_ready' });
    expect(await download(me, me, ids.expired!)).toEqual({ code: '55000', hint: 'expired' });
    expect(await download(me, me, ids.past!)).toEqual({ code: '55000', hint: 'expired' });
    expect(await download(me, me, ids.building!)).toEqual({ code: '55000', hint: 'not_ready' });
    for (const name of ['requested', 'expired', 'past', 'building']) {
      expect(await downloadedAt(ids[name]!)).toBeNull();
    }
  });

  test('the member API still cannot stamp the row itself', async () => {
    let code = 'ok';
    try {
      await api.begin(async (tx) => {
        await tx`SELECT set_config('app.user_id', ${me}, true)`;
        await tx`UPDATE data_export_requests SET downloaded_at = now() WHERE id = ${ids.ready!}::uuid`;
      });
    } catch (error) {
      code = (error as { code?: string }).code ?? 'error';
    }
    expect(code).toBe('42501');
    expect(await downloadedAt(ids.ready!)).toBeNull();
  });

  test('export.link_valid_days: bounded 1 to 7 days, in the privacy group', async () => {
    // The bound columns A31 checks a write against (MOD-02's `remoteValueProblem`); 8 refused and
    // 7 accepted through that check is proved in privacy-exports.integration.test.ts.
    const [row] = await owner<
      { min: string; max: string; unit: string; group_key: string; type: string }[]
    >`
      SELECT min_value::text AS min, max_value::text AS max, unit, group_key, value_type AS type
        FROM remote_config WHERE key = 'export.link_valid_days'`;
    expect(row).toEqual({ min: '1', max: '7', unit: 'days', group_key: 'privacy', type: 'int' });
  });

  test('the index on data_export_requests (privacy_request_id) exists', async () => {
    const [index] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes
       WHERE tablename = 'data_export_requests' AND indexname = 'idx_exports_privacy_request'`;
    expect(index?.def).toContain('(privacy_request_id)');
  });
});
