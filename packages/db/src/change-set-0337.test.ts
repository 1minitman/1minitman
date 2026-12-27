import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { seedDeckPool } from './test-fixtures-deck';
import { databaseReady } from './test-env';

// Proves migration 0337_member_activity.sql (P-1159, TRX-933): touch_member_activity() writes the
// calling member's users.last_active_at, at most once in 15 minutes and never another member's;
// an activity-only update leaves users.updated_at alone while every other update still stamps it;
// the backfill takes the latest sessions.last_used_at; and D1·F "active this week" finds a member
// once they are active (before 0337 nothing wrote the column, so the filter emptied the deck).
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const owner = connect(urls.migration);
const made: string[] = [];
afterAll(async () => {
  if (made.length > 0) await owner`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
  await Promise.all([api, worker, owner].map((sql) => sql.end()));
});

const MIGRATION = readFileSync(
  new URL('../migrations/0337_member_activity.sql', import.meta.url),
  'utf8',
);

const newMember = async (over: { lastActive?: Date | null; deleted?: boolean } = {}) => {
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, is_verified, verified_at, last_active_at, status,
                       deleted_at)
    VALUES (${`p1159-${randomUUID()}@example.test`}, 'Synthetic', 'ACTIVE', true, now(),
            ${over.lastActive ?? null}, ${over.deleted ? 'deleted' : 'active'}::account_status_t,
            ${over.deleted ? new Date() : null})
    RETURNING id::text AS id`;
  made.push(row!.id);
  return row!.id;
};

/** Commits `touch_member_activity()` in a member transaction, as the API does at refresh. */
const touch = (memberId: string) =>
  api.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    await tx`SELECT touch_member_activity()`;
  });

const stateOf = async (memberId: string) => {
  const [row] = await owner<{ last_active_at: Date | null; updated_at: Date }[]>`
    SELECT last_active_at, updated_at FROM users WHERE id = ${memberId}::uuid`;
  return row!;
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 15));

describe.skipIf(!ready)('0337 · touch_member_activity() and the backfill (P-1159)', () => {
  test('definer with a fixed search_path; app_api may call it, PUBLIC and the worker may not', async () => {
    const [row] = await owner<
      {
        definer: boolean;
        config: string[] | null;
        api: boolean;
        worker: boolean;
        public: boolean;
      }[]
    >`
      SELECT p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) a
                      WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public
        FROM pg_proc p WHERE p.oid = 'touch_member_activity()'::regprocedure`;
    expect(row).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      api: true,
      worker: false,
      public: false,
    });
  });

  test('without a member transaction it refuses (42501)', async () => {
    const refused = await api`SELECT touch_member_activity()`.then(
      () => 'ok',
      (error: { code?: string }) => error.code,
    );
    expect(refused).toBe('42501');
  });

  test('only the caller’s own row, at most once in 15 minutes', async () => {
    const me = await newMember();
    const other = await newMember();
    await touch(me);
    const first = await stateOf(me);
    expect(first.last_active_at).not.toBeNull();
    expect(Date.now() - first.last_active_at!.getTime()).toBeLessThan(60_000);
    expect((await stateOf(other)).last_active_at).toBeNull();

    // Inside the interval: nothing is rewritten.
    await tick();
    await touch(me);
    expect((await stateOf(me)).last_active_at).toEqual(first.last_active_at);

    // Past it (16 minutes ago): moved to now.
    await owner`UPDATE users SET last_active_at = now() - interval '16 minutes' WHERE id = ${me}::uuid`;
    await touch(me);
    const later = (await stateOf(me)).last_active_at!;
    expect(Date.now() - later.getTime()).toBeLessThan(60_000);
    expect((await stateOf(other)).last_active_at).toBeNull();
  });

  test('a deleted member is never touched', async () => {
    const gone = await newMember({ deleted: true });
    await touch(gone);
    expect((await stateOf(gone)).last_active_at).toBeNull();
  });

  test('updated_at: an activity-only update leaves it; any other change, erasure’s too, stamps it', async () => {
    const me = await newMember();
    const before = await stateOf(me);
    await tick();
    await touch(me);
    const touched = await stateOf(me);
    expect(touched.last_active_at).not.toBeNull();
    expect(touched.updated_at).toEqual(before.updated_at);

    // Another column changes: stamped.
    await tick();
    await owner`UPDATE users SET first_name = 'Renamed' WHERE id = ${me}::uuid`;
    const renamed = await stateOf(me);
    expect(renamed.updated_at.getTime()).toBeGreaterThan(touched.updated_at.getTime());

    // Erasure's shape: last_active_at cleared with other columns: stamped.
    await tick();
    await owner`
      UPDATE users SET first_name = 'Deleted', last_name = NULL, last_active_at = NULL
       WHERE id = ${me}::uuid`;
    const erased = await stateOf(me);
    expect(erased.last_active_at).toBeNull();
    expect(erased.updated_at.getTime()).toBeGreaterThan(renamed.updated_at.getTime());

    // An update of updated_at and last_active_at only is still activity-only.
    await tick();
    await owner`UPDATE users SET last_active_at = now() WHERE id = ${me}::uuid`;
    expect((await stateOf(me)).updated_at).toEqual(erased.updated_at);
  });

  test('backfill: NULL takes the latest session use; a value or a deleted member is kept; re-running changes nothing', async () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
    const empty = await newMember();
    const set = await newMember({ lastActive: hoursAgo(240) });
    const gone = await newMember({ deleted: true });
    const none = await newMember();
    const session = (user: string, used: Date) => owner`
      INSERT INTO sessions (user_id, auth_method, absolute_expires_at, client_kind, last_used_at)
      VALUES (${user}::uuid, 'password', now() + interval '30 days', 'app', ${used})`;
    await session(empty, hoursAgo(3));
    await session(empty, hoursAgo(1));
    await session(set, hoursAgo(1));
    await session(gone, hoursAgo(1));
    const emptyUpdated = (await stateOf(empty)).updated_at;

    await owner.unsafe(MIGRATION);
    const filled = await stateOf(empty);
    expect(Math.abs(filled.last_active_at!.getTime() - hoursAgo(1).getTime())).toBeLessThan(60_000);
    // The backfill is activity-only: updated_at is not rewritten for every member.
    expect(filled.updated_at).toEqual(emptyUpdated);
    expect(
      Math.abs((await stateOf(set)).last_active_at!.getTime() - hoursAgo(240).getTime()),
    ).toBeLessThan(60_000);
    expect((await stateOf(gone)).last_active_at).toBeNull();
    expect((await stateOf(none)).last_active_at).toBeNull();

    // Idempotent: a second run leaves the filled value where it was.
    await owner.unsafe(MIGRATION);
    expect((await stateOf(empty)).last_active_at).toEqual(filled.last_active_at);
  });

  test('D1·F "active this week": empty while nobody is active, the member found once they are', async () => {
    const pool = await seedDeckPool(owner, 24);
    try {
      const viewer = pool.viewers[0]!;
      const [enumRow] = await owner<{ intentions: string }[]>`
        SELECT enum_range(NULL::intention_t)::text AS intentions`;
      const intentions = enumRow!.intentions;
      const prefs = (activeThisWeek: boolean) => owner`
        INSERT INTO partner_preferences (user_id, show_me, age_min, age_max, max_distance_km,
                                         intentions, verified_only, active_this_week)
        VALUES (${viewer}::uuid, 'men', 18, 99, 500, ${intentions}::intention_t[], false,
                ${activeThisWeek})
        ON CONFLICT (user_id) DO UPDATE SET active_this_week = EXCLUDED.active_this_week`;
      const deck = () =>
        api.begin(async (tx) => {
          await tx`SELECT set_config('app.user_id', ${viewer}, true)`;
          const rows = await tx<{ user_id: string }[]>`
            SELECT user_id::text AS user_id FROM discovery_candidates(${viewer}::uuid, 'for_you', 50, false)`;
          return rows.map((row) => row.user_id);
        });
      // Nobody has a value, as on every database before 0337.
      await owner`UPDATE users SET last_active_at = NULL WHERE id = ANY(${pool.members}::uuid[])`;

      await prefs(false);
      const eligible = await deck();
      expect(eligible.length).toBeGreaterThan(0);

      await prefs(true);
      expect(await deck()).toEqual([]);

      // The member signs in (the API's startSession calls the function in its transaction).
      const member = eligible[0]!;
      await touch(member);
      expect(await deck()).toEqual([member]);
    } finally {
      await pool.drop();
    }
  });
});
