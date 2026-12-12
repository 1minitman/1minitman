import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady, withSharedTablesLock } from './test-env';

// Proves migration 0075_discovery_access_bounds.sql (P-0460; TRX-249): the access bounds the RLS
// audit asked for (agent-ops/rls-audit-P-0443.md, H1, M3, M4), each against its probe, as the real
// member API login with the member set (`app.user_id`), every probe in a rolled-back transaction.
// The fixture rows are written by the admin login (it bypasses RLS) and removed after.
const urls = {
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const admin = connect(urls.admin);
const owner = connect(urls.migration);
const run = crypto.randomUUID().slice(0, 8);
type Tx = postgres.TransactionSql;

class Rollback extends Error {}

/** `probe` as the member API login acting for `memberId`; nothing is kept. */
const asMember = async <T>(memberId: string, probe: (tx: Tx) => Promise<T>): Promise<T> => {
  let result: T | undefined;
  try {
    await api.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      result = await probe(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return result as T;
};

/** The SQLSTATE a probe fails with, or 'ok'. */
const outcome = async (memberId: string, probe: (tx: Tx) => Promise<unknown>) =>
  asMember(memberId, async (tx) => {
    try {
      await tx`SAVEPOINT p`;
      await probe(tx);
      return 'ok';
    } catch (error) {
      await tx`ROLLBACK TO SAVEPOINT p`;
      return (error as { code?: string }).code ?? 'error';
    }
  });

const ids = { a: '', b: '', c: '', mAB: '', mBC: '' };

beforeAll(async () => {
  if (!ready) return;
  const made = await admin<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, onboarding_step, is_verified, verified_at, role)
    SELECT 'bounds0075.' || ${run} || '.' || g || '@example.test', 'Synthetic', 'active', 10, true,
           now(), 'ACTIVE'
      FROM generate_series(1, 3) g
    RETURNING id::text AS id`;
  [ids.a, ids.b, ids.c] = made.map((row) => row.id).sort() as [string, string, string];
  const [ab] = await admin<{ id: string }[]>`
    INSERT INTO matches (user_a, user_b, kind, status, intro_expires_at, ended_at, ended_by,
                         ended_reason)
    VALUES (${ids.a}, ${ids.b}, 'match', 'unmatched', now() + interval '1 day', now(), ${ids.a},
            'unmatch')
    RETURNING id::text AS id`;
  const [bc] = await admin<{ id: string }[]>`
    INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
    VALUES (${ids.b}, ${ids.c}, 'match', now() + interval '1 day')
    RETURNING id::text AS id`;
  ids.mAB = ab!.id;
  ids.mBC = bc!.id;
  await admin`
    INSERT INTO pair_cooldowns (user_id, other_id, reason, until)
    VALUES (${ids.b}, ${ids.a}, 'unmatched', now() + interval '30 days'),
           (${ids.a}, ${ids.c}, 'pass', now() + interval '30 days')`;
  await admin`
    INSERT INTO usage_counters (user_id, metric, period_start, period_kind, count)
    VALUES (${ids.a}, 'specs_viewed', current_date, 'day', 20),
           (${ids.b}, 'specs_viewed', current_date, 'day', 5)`;
  await admin`
    INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id)
    VALUES (${ids.b}, ${ids.a}, 'pass', gen_random_uuid()),
           (${ids.c}, ${ids.a}, 'like', gen_random_uuid()),
           (${ids.a}, ${ids.c}, 'pass', gen_random_uuid())`;
  await admin`
    INSERT INTO reaction_history (actor_id, target_id, kind, event)
    VALUES (${ids.a}, ${ids.c}, 'pass', 'react'), (${ids.b}, ${ids.a}, 'pass', 'react')`;
  await admin`
    INSERT INTO spotlight_rotations (user_id, week_start, turn_no, starts_at, ends_at)
    VALUES (${ids.b}, date_trunc('week', current_date)::date, 1, now(), now() + interval '1 hour')`;
  await admin`
    INSERT INTO feed_impressions (user_id, target_id, surface, position, shown_at)
    VALUES (${ids.b}, ${ids.a}, 'for_you', 0, now())`;
  await admin`
    INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${ids.b}, ${ids.c}, 'spec_profile')`;
  await admin`
    INSERT INTO hidden_profiles (user_id, hidden_user_id) VALUES (${ids.b}, ${ids.c})`;
});

afterAll(async () => {
  if (ready) {
    await admin`DELETE FROM feed_impressions WHERE user_id = ANY(${[ids.a, ids.b, ids.c]}::uuid[])`;
    await admin`DELETE FROM reaction_history WHERE actor_id = ANY(${[ids.a, ids.b, ids.c]}::uuid[])`;
    await withSharedTablesLock(
      () => admin`DELETE FROM users WHERE email LIKE ${`bounds0075.${run}.%`}`,
      urls.admin,
    );
  }
  await Promise.all([api.end(), admin.end(), owner.end()]);
}, 120_000);

describe.skipIf(!ready)('migration 0075: H1 · matches', () => {
  test('P01: a member reads the matches they are in, and no other', async () => {
    const seen = await asMember(
      ids.a,
      (tx) => tx<{ id: string }[]>`SELECT id::text AS id FROM matches
      WHERE id IN (${ids.mAB}, ${ids.mBC})`,
    );
    expect(seen.map((row) => row.id)).toEqual([ids.mAB]);
  });

  test('P02 and P03: no member update reopens their own match or ends another; no insert, no delete', async () => {
    const reopened = await asMember(
      ids.a,
      (tx) => tx`UPDATE matches
      SET status = 'active', ended_at = NULL, ended_by = NULL, ended_reason = NULL
      WHERE id = ${ids.mAB}`,
    );
    expect(reopened.count).toBe(0);
    const ended = await asMember(
      ids.a,
      (tx) => tx`UPDATE matches
      SET status = 'blocked', ended_at = now(), ended_reason = 'block' WHERE id = ${ids.mBC}`,
    );
    expect(ended.count).toBe(0);
    const removed = await asMember(ids.a, (tx) => tx`DELETE FROM matches WHERE id = ${ids.mAB}`);
    expect(removed.count).toBe(0);
    expect(
      await outcome(
        ids.a,
        (tx) => tx`INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
        VALUES (${ids.a}, ${ids.c}, 'match', now() + interval '1 day')`,
      ),
    ).toBe('42501');
    const [ab] = await admin<
      { status: string }[]
    >`SELECT status::text AS status FROM matches WHERE id = ${ids.mAB}`;
    expect(ab!.status).toBe('unmatched');
  });

  test('mark_match_seen: the caller’s own column on a match they are in, and nothing on another', async () => {
    const result = await asMember(ids.a, async (tx) => {
      const [mine] = await tx<{ ok: boolean }[]>`SELECT mark_match_seen(${ids.mAB}) AS ok`;
      const [theirs] = await tx<{ ok: boolean }[]>`SELECT mark_match_seen(${ids.mBC}) AS ok`;
      const flags = await tx<{ id: string; a: boolean; b: boolean }[]>`
        SELECT id::text AS id, seen_by_a_at IS NOT NULL AS a, seen_by_b_at IS NOT NULL AS b
          FROM matches WHERE id = ${ids.mAB}`;
      return { mine: mine!.ok, theirs: theirs!.ok, flags: [...flags] };
    });
    expect(result.mine).toBe(true);
    expect(result.theirs).toBe(false);
    // ids.a is user_a of the A-B match: only seen_by_a_at moves.
    expect(result.flags).toEqual([{ id: ids.mAB, a: true, b: false }]);
    const [bc] = await admin<{ a: boolean; b: boolean }[]>`
      SELECT seen_by_a_at IS NOT NULL AS a, seen_by_b_at IS NOT NULL AS b FROM matches WHERE id = ${ids.mBC}`;
    expect(bc).toEqual({ a: false, b: false });
  });
});

describe.skipIf(!ready)('migration 0075: the views run as the caller', () => {
  test('v_fresh_matches and v_likes_received are security_invoker, so no match or pass leaks through them', async () => {
    const views = await owner<{ name: string; options: string[] | null }[]>`
      SELECT relname AS name, reloptions AS options FROM pg_class
       WHERE relname IN ('v_fresh_matches', 'v_likes_received') ORDER BY relname`;
    expect(views.map((v) => [v.name, (v.options ?? []).includes('security_invoker=true')])).toEqual(
      [
        ['v_fresh_matches', true],
        ['v_likes_received', true],
      ],
    );
    const fresh = await asMember(
      ids.a,
      (tx) => tx<{ match_id: string }[]>`
      SELECT match_id::text AS match_id FROM v_fresh_matches WHERE match_id = ${ids.mBC}`,
    );
    expect([...fresh]).toEqual([]);
  });
});

describe.skipIf(!ready)('migration 0075: M3 · reactions', () => {
  test('P23: a direct insert is refused (record_reaction is the only writer), even toward a member who blocked them', async () => {
    expect(
      await outcome(
        ids.c,
        (tx) => tx`INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id)
        VALUES (${ids.c}, ${ids.b}, 'like', gen_random_uuid())`,
      ),
    ).toBe('42501');
  });

  test('P30: a member reads their own reactions and the likes aimed at them, never a pass aimed at them', async () => {
    const seen = await asMember(
      ids.a,
      (tx) => tx<{ actor: string; kind: string }[]>`
      SELECT actor_id::text AS actor, kind::text AS kind FROM reactions
       WHERE actor_id = ${ids.a} OR target_id = ${ids.a} ORDER BY kind`,
    );
    expect([...seen]).toEqual([
      { actor: ids.c, kind: 'like' },
      { actor: ids.a, kind: 'pass' },
    ]);
  });
});

describe.skipIf(!ready)('migration 0075: M4 · discovery state', () => {
  test('P08: a member cannot clear the cooldown the other member holds, and reads only their own', async () => {
    const cleared = await asMember(
      ids.a,
      (tx) => tx`DELETE FROM pair_cooldowns
      WHERE user_id = ${ids.b} AND other_id = ${ids.a}`,
    );
    expect(cleared.count).toBe(0);
    const own = await asMember(
      ids.a,
      (tx) => tx<{ user_id: string }[]>`
      SELECT user_id::text AS user_id FROM pair_cooldowns
       WHERE user_id = ANY(${[ids.a, ids.b]}::uuid[])`,
    );
    expect(own.map((row) => row.user_id)).toEqual([ids.a]);
    const ownDelete = await asMember(
      ids.a,
      (tx) => tx`DELETE FROM pair_cooldowns WHERE user_id = ${ids.a}`,
    );
    expect(ownDelete.count).toBe(0);
  });

  test('P09: a member cannot reset their quota; they read only their own counter', async () => {
    const reset = await asMember(
      ids.a,
      (tx) => tx`UPDATE usage_counters SET count = 0 WHERE user_id = ${ids.a}`,
    );
    expect(reset.count).toBe(0);
    const rows = await asMember(
      ids.a,
      (tx) => tx<{ user_id: string; count: number }[]>`
      SELECT user_id::text AS user_id, count FROM usage_counters
       WHERE user_id = ANY(${[ids.a, ids.b]}::uuid[]) AND period_start = current_date`,
    );
    expect([...rows]).toEqual([{ user_id: ids.a, count: 20 }]);
  });

  test('spend_spec_view runs as its owner for the calling member only, and only app_api and app_worker may run it', async () => {
    const spent = await asMember(ids.a, async (tx) => {
      const [row] = await tx<{ o_allowed: boolean; o_used: number }[]>`
        SELECT * FROM spend_spec_view(${ids.a}, current_date)`;
      return row!;
    });
    expect(spent).toMatchObject({ o_allowed: true, o_used: 21 });
    // The member login with no member set is refused (the guard's second branch).
    let noContext = '';
    try {
      await api.begin(async (tx) => {
        await tx`SELECT * FROM spend_spec_view(${ids.a}, current_date)`;
        throw new Rollback();
      });
    } catch (error) {
      noContext = error instanceof Rollback ? 'ok' : ((error as { code?: string }).code ?? 'error');
    }
    expect(noContext).toBe('42501');
    expect(
      await outcome(ids.a, (tx) => tx`SELECT * FROM spend_spec_view(${ids.b}, current_date)`),
    ).toBe('42501');
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
       WHERE oid = 'spend_spec_view(uuid, date)'::regprocedure`;
    expect(fn).toEqual({ definer: true, config: ['search_path=public, pg_temp'] });
    const roles = ['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public'];
    const grants = await owner<{ role: string; spend: boolean; seen: boolean }[]>`
      SELECT r AS role,
             has_function_privilege(r, 'spend_spec_view(uuid, date)', 'EXECUTE') AS spend,
             has_function_privilege(r, 'mark_match_seen(uuid)', 'EXECUTE') AS seen
        FROM unnest(${roles}::text[]) AS r`;
    expect(Object.fromEntries(grants.map((g) => [g.role, [g.spend, g.seen]]))).toEqual({
      app_api: [true, true],
      app_admin_api: [false, false],
      app_worker: [true, false],
      app_readonly: [false, false],
      public: [false, false],
    });
  });

  test('history, spotlight turns and impressions: own rows only, no member writes', async () => {
    const read = await asMember(ids.a, async (tx) => ({
      history: (
        await tx`SELECT 1 FROM reaction_history WHERE actor_id = ANY(${[ids.a, ids.b]}::uuid[])`
      ).length,
      spotlight: (await tx`SELECT 1 FROM spotlight_rotations WHERE user_id = ${ids.b}`).length,
      impressions: (await tx`SELECT 1 FROM feed_impressions WHERE user_id = ${ids.b}`).length,
    }));
    expect(read).toEqual({ history: 1, spotlight: 0, impressions: 0 });
    expect(
      await outcome(
        ids.a,
        (tx) => tx`INSERT INTO reaction_history (actor_id, target_id, kind, event)
        VALUES (${ids.a}, ${ids.b}, 'like', 'react')`,
      ),
    ).toBe('42501');
    expect(
      await outcome(
        ids.a,
        (tx) => tx`INSERT INTO feed_impressions (user_id, target_id, surface, position, shown_at)
        VALUES (${ids.a}, ${ids.b}, 'for_you', 0, now())`,
      ),
    ).toBe('42501');
    const own = await asMember(ids.b, async (tx) => ({
      spotlight: (await tx`SELECT 1 FROM spotlight_rotations WHERE user_id = ${ids.b}`).length,
      impressions: (await tx`SELECT 1 FROM feed_impressions WHERE user_id = ${ids.b}`).length,
    }));
    expect(own).toEqual({ spotlight: 1, impressions: 1 });
  });

  test('feed_impressions partitions are reached through the parent only', async () => {
    const rows = await owner<{ name: string; api: boolean; admin: boolean }[]>`
      SELECT c.relname AS name,
             has_table_privilege('app_api', c.oid, 'SELECT') AS api,
             has_table_privilege('app_admin_api', c.oid, 'SELECT') AS admin
        FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'public.feed_impressions'::regclass`;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.api || row.admin)).toEqual([]);
    const [parent] = await owner<{ api: boolean }[]>`
      SELECT has_table_privilege('app_api', 'feed_impressions', 'SELECT') AS api`;
    expect(parent!.api).toBe(true);
  });

  test('a feed_impressions partition made after 0075 is restricted too (not only messages)', async () => {
    let privileges: { api: boolean; admin: boolean } | undefined;
    try {
      await owner.begin(async (tx) => {
        // A far-future month, made and dropped inside this rolled-back transaction.
        await tx`CREATE TABLE feed_impressions_p209901 PARTITION OF feed_impressions
                   FOR VALUES FROM ('2099-01-01') TO ('2099-02-01')`;
        await tx`GRANT SELECT ON feed_impressions_p209901 TO app_api, app_admin_api`;
        await tx`SELECT restrict_partition_privileges('feed_impressions', 'feed_impressions_p209901')`;
        const [row] = await tx<{ api: boolean; admin: boolean }[]>`
          SELECT has_table_privilege('app_api', 'feed_impressions_p209901', 'SELECT') AS api,
                 has_table_privilege('app_admin_api', 'feed_impressions_p209901', 'SELECT') AS admin`;
        privileges = row;
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    expect(privileges).toEqual({ api: false, admin: false });
  });

  test('hidden_profiles: a member keeps their own list, and neither reads nor writes another’s', async () => {
    const result = await asMember(ids.a, async (tx) => {
      await tx`INSERT INTO hidden_profiles (user_id, hidden_user_id) VALUES (${ids.a}, ${ids.c})`;
      const lists = await tx<{ user_id: string }[]>`
        SELECT user_id::text AS user_id FROM hidden_profiles
         WHERE user_id = ANY(${[ids.a, ids.b]}::uuid[])`;
      const removedOther = await tx`DELETE FROM hidden_profiles WHERE user_id = ${ids.b}`;
      return { lists: lists.map((row) => row.user_id), removedOther: removedOther.count };
    });
    expect(result).toEqual({ lists: [ids.a], removedOther: 0 });
    expect(
      await outcome(
        ids.a,
        (tx) => tx`INSERT INTO hidden_profiles (user_id, hidden_user_id)
        VALUES (${ids.b}, ${ids.a})`,
      ),
    ).toBe('42501');
  });
});
