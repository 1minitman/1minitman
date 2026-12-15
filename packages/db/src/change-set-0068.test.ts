import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0068_mark_likes_seen.sql (MOD-07-API-06, P-0432; TRX-246): the function marks
// only the calling member's own received reactions not seen yet, runs as its owner with pg_temp
// last in its search_path, and only app_api may call it (roles.sql). Its one caller, the likes
// list, is proven in apps/api/src/modules/discovery/likes.integration.test.ts.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);

afterAll(async () => {
  if (ready) await owner`DELETE FROM users WHERE email LIKE ${`seen0068.${run}.%`}`;
  await owner.end();
});

describe.skipIf(!ready)('migration 0068: mark_likes_seen()', () => {
  test('runs as its owner, pins pg_temp last, and only app_api may execute it', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
       WHERE oid = 'mark_likes_seen(uuid[])'::regprocedure`;
    expect(fn?.definer).toBe(true);
    expect(fn?.config).toEqual(['search_path=public, pg_temp']);
    const roles = [
      'app_api',
      'app_admin_api',
      'app_worker',
      'app_queue',
      'app_readonly',
      'app_backup',
      'public',
    ];
    const rows = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role,
             has_function_privilege(r, 'mark_likes_seen(uuid[])', 'EXECUTE') AS ok
        FROM unnest(${roles}::text[]) AS r`;
    expect(Object.fromEntries(rows.map((row) => [row.role, row.ok]))).toEqual({
      app_api: true,
      app_admin_api: false,
      app_worker: false,
      app_queue: false,
      app_readonly: false,
      app_backup: false,
      public: false,
    });
  });

  test('marks the caller’s received reactions once, never another member’s, and counts them', async () => {
    const users: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO users (email, first_name, status, onboarding_step)
        VALUES (${`seen0068.${run}.${i}@example.test`}, 'Synthetic', 'active', 10)
        RETURNING id::text AS id`;
      users.push(row!.id);
    }
    const [me, a, b] = users as [string, string, string];
    const react = async (actor: string, target: string) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id)
        VALUES (${actor}::uuid, ${target}::uuid, 'like', ${crypto.randomUUID()}::uuid)
        RETURNING id::text AS id`;
      return row!.id;
    };
    const mine = await react(a, me);
    const theirs = await react(a, b);
    const sentByMe = await react(me, b);
    const markAs = (memberId: string, ids: string[]) =>
      owner.begin(async (tx) => {
        await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
        const [row] = await tx<{ n: number }[]>`SELECT mark_likes_seen(${ids}::uuid[]) AS n`;
        return row!.n;
      });
    expect(await markAs(me, [mine, theirs, sentByMe])).toBe(1);
    expect(await markAs(me, [mine])).toBe(0);
    const seen = await owner<{ id: string; seen: boolean }[]>`
      SELECT id::text AS id, seen_by_target_at IS NOT NULL AS seen FROM reactions
       WHERE id IN (${mine}::uuid, ${theirs}::uuid, ${sentByMe}::uuid)`;
    expect(Object.fromEntries(seen.map((row) => [row.id, row.seen]))).toEqual({
      [mine]: true,
      [theirs]: false,
      [sentByMe]: false,
    });
    // With no member set, nothing is marked.
    expect(await markAs('', [theirs])).toBe(0);
  });
});
