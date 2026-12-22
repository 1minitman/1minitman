import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0240_group_reaction_frames.sql (P-0834, TRX-608, GAP-MOD12-41) on a real
// database: group_reaction_frames() gives each member of a live message's audience but the actor
// their own reaction counts, leaving out reactors in a blocked pair with that member (rule 19), and
// no row to a member blocked with the sender; a deleted message gives no rows; the 0007 guard and
// the room check hold; only app_api may call it. And its cost at the group cap (500 members),
// EXPLAIN ANALYZE in a rolled-back transaction. Fixtures are the owner's, written with
// foreign-key triggers off (replica mode) inside a transaction that is rolled back: nothing stays.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const SIGNATURE = 'group_reaction_frames(uuid, uuid, uuid)';

afterAll(async () => {
  await owner.end();
});

type Tx = postgres.TransactionSql;
type Frame = { recipient: string; reactions: { emoji: string; count: number }[] };

/** A group of `members` active members (the first its owner) and one message by `sender`. */
const seed = async (tx: Tx, members: string[], sender: string) => {
  await tx`SET LOCAL session_replication_role = replica`;
  const group = randomUUID();
  await tx`
    INSERT INTO groups (id, owner_id, name, status, join_rule, guidelines_accepted_at)
    VALUES (${group}::uuid, ${members[0]!}::uuid, 'Reactors', 'active', 'public', now())`;
  await tx`
    INSERT INTO group_members (group_id, user_id, role, status, joined_at)
    SELECT ${group}::uuid, u, CASE WHEN u = ${members[0]!}::uuid THEN 'owner' ELSE 'member' END::group_role_t,
           'active', now()
      FROM unnest(${`{${members.join(',')}}`}::uuid[]) AS u`;
  const message = randomUUID();
  await tx`
    INSERT INTO group_messages (group_id, id, sender_id, body)
    VALUES (${group}::uuid, ${message}::uuid, ${sender}::uuid, 'hello')`;
  return { group, message };
};
const react = (tx: Tx, group: string, message: string, user: string, emoji: string) =>
  tx`INSERT INTO group_message_reactions (group_id, message_id, message_created_at, user_id, emoji)
     SELECT ${group}::uuid, ${message}::uuid, m.created_at, ${user}::uuid, ${emoji}
       FROM group_messages m WHERE m.group_id = ${group}::uuid AND m.id = ${message}::uuid`;
const block = (tx: Tx, a: string, b: string) =>
  tx`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${a}::uuid, ${b}::uuid, 'group')`;
/** The function as the member API calls it: app_api with the actor as the member context. */
const frames = async (tx: Tx, actor: string, group: string, message: string) => {
  await tx`SET LOCAL session_replication_role = origin`;
  await tx`SELECT set_config('app.user_id', ${actor}, true)`;
  await tx.unsafe('SET LOCAL ROLE app_api');
  const rows = await tx<Frame[]>`
    SELECT recipient::text AS recipient, reactions
      FROM group_reaction_frames(${actor}::uuid, ${group}::uuid, ${message}::uuid)`;
  await tx.unsafe('RESET ROLE');
  return Object.fromEntries(
    rows.map((r) => [
      r.recipient,
      [...r.reactions].sort((x, y) => y.count - x.count || (x.emoji < y.emoji ? -1 : 1)),
    ]),
  );
};
/** Runs `body` in a transaction that is always rolled back. */
const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let result: T | undefined;
  await owner
    .begin(async (tx) => {
      result = await body(tx);
      throw new Error('rollback');
    })
    .catch((error: Error) => {
      if (error.message !== 'rollback') throw error;
    });
  return result as T;
};

describe.skipIf(!ready)('0240 · group_reaction_frames (GAP-MOD12-41)', () => {
  test('rule 20 and rule 19: each recipient’s own counts: a reactor blocked with them is left out; a member blocked with the sender and the actor get no row', async () => {
    const [actor, r1, r2, sender, cut] = Array.from({ length: 5 }, () => randomUUID());
    const seen = await rolledBack(async (tx) => {
      const { group, message } = await seed(tx, [actor!, r1!, r2!, sender!, cut!], sender!);
      await react(tx, group, message, actor!, '👍');
      await react(tx, group, message, r1!, '👍');
      await react(tx, group, message, sender!, '❤️');
      await block(tx, r2!, actor!); // r2 must not count the actor's 👍
      await block(tx, sender!, cut!); // cut sees nothing of the sender's message
      return frames(tx, actor!, group, message);
    });
    expect(seen).toEqual({
      [r1!]: [
        { emoji: '👍', count: 2 },
        { emoji: '❤️', count: 1 },
      ],
      [r2!]: [
        { emoji: '❤️', count: 1 },
        { emoji: '👍', count: 1 },
      ].sort((x, y) => y.count - x.count || (x.emoji < y.emoji ? -1 : 1)),
      [sender!]: [
        { emoji: '👍', count: 2 },
        { emoji: '❤️', count: 1 },
      ],
    });
  });

  test('rule 19: a reactor blocked both ways is left out once: R and X block each other, Y’s 👍 still counts, so R sees 1 (#821 review)', async () => {
    const [actor, sender, r, x, y] = Array.from({ length: 5 }, () => randomUUID());
    const seen = await rolledBack(async (tx) => {
      const { group, message } = await seed(tx, [actor!, sender!, r!, x!, y!], sender!);
      await react(tx, group, message, x!, '👍');
      await react(tx, group, message, y!, '👍');
      // Two live block rows for one pair (uq_blocks_active is on the ordered pair).
      await block(tx, r!, x!);
      await block(tx, x!, r!);
      return frames(tx, actor!, group, message);
    });
    expect(seen[r!]).toEqual([{ emoji: '👍', count: 1 }]);
    expect(seen[sender!]).toEqual([{ emoji: '👍', count: 2 }]);
  });

  test('a deleted message gives no rows; a recipient with nothing visible gets []', async () => {
    const [actor, other] = [randomUUID(), randomUUID()];
    const seen = await rolledBack(async (tx) => {
      const live = await seed(tx, [actor, other], actor);
      const empty = await frames(tx, actor, live.group, live.message);
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE group_messages SET deleted_at = now() WHERE id = ${live.message}::uuid`;
      const gone = await frames(tx, actor, live.group, live.message);
      return { empty, gone };
    });
    expect(seen).toEqual({ empty: { [other]: [] }, gone: {} });
  });

  test('the 0007 guard and the room check refuse; only app_api may execute it', async () => {
    const codes = await rolledBack(async (tx) => {
      const [actor, outsider] = [randomUUID(), randomUUID()];
      const { group, message } = await seed(tx, [actor], actor);
      await tx`SET LOCAL session_replication_role = origin`;
      const out: string[] = [];
      for (const [as, who] of [
        [actor, outsider], // another member's id: actor mismatch
        [outsider, outsider], // not a member of the group
      ] as const) {
        await tx`SAVEPOINT s`;
        try {
          await tx`SELECT set_config('app.user_id', ${as}, true)`;
          await tx.unsafe('SET LOCAL ROLE app_api');
          await tx`SELECT * FROM group_reaction_frames(${who}::uuid, ${group}::uuid, ${message}::uuid)`;
          out.push('ok');
        } catch (error) {
          out.push(`${(error as { code?: string }).code} ${(error as Error).message}`);
        }
        await tx`ROLLBACK TO SAVEPOINT s`;
      }
      return out;
    });
    expect(codes).toEqual(['42501 actor mismatch', '42501 group role required']);
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = ${SIGNATURE}::regprocedure`;
    const roles = await owner<{ role: string }[]>`
      SELECT r AS role FROM unnest(${['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public']}::text[]) AS r
       WHERE has_function_privilege(r, ${SIGNATURE}, 'EXECUTE')`;
    expect({ ...fn, roles: roles.map((r) => r.role) }).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      roles: ['app_api'],
    });
  });

  test('cost at the group cap: 500 members, 200 reactions, 20 blocks: one row per member but the actor, the reactions read once', async () => {
    const members = Array.from({ length: 500 }, () => randomUUID());
    const result = await rolledBack(async (tx) => {
      const { group, message } = await seed(tx, members, members[1]!);
      await tx`
        INSERT INTO group_message_reactions (group_id, message_id, message_created_at, user_id, emoji)
        SELECT ${group}::uuid, ${message}::uuid, m.created_at, u, (ARRAY['👍','❤️','😂','🙌'])[1 + (i % 4)]
          FROM group_messages m,
               unnest(${`{${members.slice(0, 200).join(',')}}`}::uuid[]) WITH ORDINALITY AS t(u, i)
         WHERE m.group_id = ${group}::uuid AND m.id = ${message}::uuid`;
      // Reactor-recipient blocks only (members 2–21 react; the sender, member 1, is blocked by none).
      for (let i = 0; i < 20; i += 1) await block(tx, members[300 + i]!, members[2 + i]!);
      await tx`ANALYZE group_members`;
      await tx`ANALYZE group_message_reactions`;
      await tx`ANALYZE blocks`;
      await tx`SET LOCAL session_replication_role = origin`;
      await tx`SELECT set_config('app.user_id', ${members[0]!}, true)`;
      await tx.unsafe('SET LOCAL ROLE app_api');
      const started = performance.now();
      const rows = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM group_reaction_frames(${members[0]!}::uuid, ${group}::uuid, ${message}::uuid)`;
      const elapsed = performance.now() - started;
      await tx.unsafe('RESET ROLE');
      // The function's query by hand, as the definer runs it, for its plan (the entry's cost).
      const plan = await tx<{ 'QUERY PLAN': string }[]>`
        EXPLAIN (ANALYZE, BUFFERS)
        WITH rx AS (
          SELECT r.user_id, r.emoji FROM group_message_reactions r
           WHERE r.group_id = ${group}::uuid AND r.message_id = ${message}::uuid),
        totals AS (SELECT x.emoji, count(*)::int AS n FROM rx x GROUP BY x.emoji),
        rcpt AS (
          SELECT gm.user_id FROM group_members gm
           WHERE gm.group_id = ${group}::uuid AND gm.status = 'active'
             AND gm.user_id <> ${members[0]!}::uuid),
        hidden AS (
          SELECT c.user_id AS recipient, x.emoji, count(DISTINCT x.user_id)::int AS k
            FROM rcpt c
            JOIN blocks b ON b.unblocked_at IS NULL
                         AND (b.blocker_id = c.user_id OR b.blocked_id = c.user_id)
            JOIN rx x ON x.user_id = CASE WHEN b.blocker_id = c.user_id THEN b.blocked_id
                                          ELSE b.blocker_id END
           WHERE x.user_id <> c.user_id
           GROUP BY c.user_id, x.emoji)
        SELECT c.user_id,
               (SELECT jsonb_agg(jsonb_build_object('emoji', t.emoji, 'count', t.n - coalesce(h.k, 0)))
                  FROM totals t LEFT JOIN hidden h ON h.recipient = c.user_id AND h.emoji = t.emoji
                 WHERE t.n - coalesce(h.k, 0) > 0)
          FROM rcpt c`;
      return { n: rows[0]!.n, elapsed, plan: plan.map((p) => p['QUERY PLAN']).join('\n') };
    });
    console.log(
      `P-0834 cap run: ${result.n} rows in ${result.elapsed.toFixed(1)} ms\n${result.plan}`,
    );
    expect(result.n).toBe(499);
    // Set-based: the reactions are read once (one scan, not one per recipient).
    expect(result.plan).toMatch(/Scan on group_message_reactions r [^\n]*loops=1\)/);
    expect(result.elapsed).toBeLessThan(5000);
  });
});
