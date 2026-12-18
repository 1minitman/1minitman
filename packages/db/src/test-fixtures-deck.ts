import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';

// A seeded discovery pool for the MOD-07 API gate (P-0634, rule 27): `size` synthetic members at a
// random spot in the Southern Ocean (no other fixture puts anyone there), spread over about 40 km,
// with reactions, blocks and pair cooldowns among them, then ANALYZE. Written as the owner (or the
// worker) in a few set-based statements. `drop()` removes every row again.

export interface DeckPool {
  viewers: string[];
  members: string[];
  drop(): Promise<void>;
}

export const seedDeckPool = async (sql: postgres.Sql, size: number): Promise<DeckPool> => {
  const run = randomUUID().slice(0, 8);
  const lat = -55 - Math.random() * 5;
  const lon = -170 + Math.random() * 340;
  const ids = await sql<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status, is_verified, verified_at, last_active_at)
    SELECT 'deckpool-' || ${run} || '-' || g || '@example.test', 'Synthetic',
           (CASE WHEN g % 3 = 0 THEN 'BASIC' ELSE 'ACTIVE' END)::member_role_t, 'active',
           g % 3 <> 0, CASE WHEN g % 3 <> 0 THEN now() END,
           now() - make_interval(hours => (g % 400))
      FROM generate_series(1, ${size}) g
    RETURNING id::text AS id`;
  const members = ids.map((row) => row.id);
  const list = `{${members.join(',')}}`;
  await sql`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, location,
                          country, show_distance)
    SELECT u, 'Pool ' || chr(97 + (n % 26)::int) || chr(97 + ((n / 26) % 26)::int),
           current_date - make_interval(years => 22 + (n % 20)::int) - interval '10 days',
           (CASE WHEN n % 2 = 0 THEN 'man' ELSE 'woman' END)::gender_t,
           (CASE WHEN n % 2 = 0 THEN 'women' ELSE 'men' END)::interest_t,
           (CASE WHEN n % 4 = 0 THEN 'short_term' ELSE 'long_term' END)::intention_t,
           ST_SetSRID(ST_MakePoint(${lon} + ((n % 97) - 48) * 0.004, ${lat} + ((n % 89) - 44) * 0.004), 4326)::geography,
           'NG', n % 10 <> 0
      FROM unnest(${list}::uuid[]) WITH ORDINALITY AS t(u, n)`;
  // Reactions, blocks and cooldowns among the pool: each member reacts to the next two.
  await sql`
    INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id, pass_count)
    SELECT a.u, b.u, (CASE WHEN (a.n + s) % 3 = 0 THEN 'pass' ELSE 'like' END)::reaction_t,
           gen_random_uuid(), CASE WHEN (a.n + s) % 3 = 0 THEN 1 ELSE 0 END
      FROM unnest(${list}::uuid[]) WITH ORDINALITY AS a(u, n)
      CROSS JOIN generate_series(1, 2) s
      JOIN unnest(${list}::uuid[]) WITH ORDINALITY AS b(u, n) ON b.n = (a.n % ${size}) + s`;
  await sql`
    INSERT INTO blocks (blocker_id, blocked_id, surface)
    SELECT a.u, b.u, 'spec_profile'
      FROM unnest(${list}::uuid[]) WITH ORDINALITY AS a(u, n)
      JOIN unnest(${list}::uuid[]) WITH ORDINALITY AS b(u, n) ON b.n = ((a.n + 7) % ${size}) + 1
     WHERE a.n % 5 = 0`;
  await sql`
    INSERT INTO pair_cooldowns (user_id, other_id, reason, until)
    SELECT a.u, b.u, 'pass', now() + interval '20 days'
      FROM unnest(${list}::uuid[]) WITH ORDINALITY AS a(u, n)
      JOIN unnest(${list}::uuid[]) WITH ORDINALITY AS b(u, n) ON b.n = ((a.n + 11) % ${size}) + 1
     WHERE a.n % 4 = 0`;
  for (const table of ['users', 'profiles', 'reactions', 'blocks', 'pair_cooldowns']) {
    await sql.unsafe(`ANALYZE ${table}`);
  }
  // Viewers: women who want men (an even split of the pool), across the spread.
  const viewers = members.filter((_, i) => (i + 1) % 2 === 1).slice(0, 50);
  return {
    viewers,
    members,
    drop: async () => {
      await sql`DELETE FROM users WHERE id = ANY(${list}::uuid[])`;
    },
  };
};
