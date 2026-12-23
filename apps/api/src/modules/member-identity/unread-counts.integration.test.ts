import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { postgresLikesReader } from '../discovery';
import { postgresUnreadCounts } from './infrastructure/unread-counts';

// P-0882 (TRX-035, GAP-MOD00-06) on PostgreSQL: the four tab-badge counts of `GET /v1/me`, each as
// the list it opens counts, read in the member's own transaction. chats: D8's rows with unread
// messages (hidden, archived and closed conversations are not on D8; muted ones count, ruling Q2);
// likes: `GET /v1/likes/summary`'s new likes (seen ones drop out, MOD-07 rule 21); activity: unread
// inbox rows; requests: pending Direct Specs not expired.

const memberUrl = process.env.DATABASE_URL;
const workerUrl = process.env.WORKER_DATABASE_URL;

describe.skipIf(!memberUrl || !workerUrl)('the /me unread counts on PostgreSQL (P-0882)', () => {
  let database: Database;
  let worker: Database;
  const members: string[] = [];

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
  });
  afterAll(async () => {
    await withSharedTablesLock(async () => {
      await worker.db.execute(sql`DELETE FROM reaction_history
                                   WHERE actor_id IN ${members} OR target_id IN ${members}`);
      await worker.db.execute(sql`DELETE FROM dm_requests
                                   WHERE sender_id IN ${members} OR recipient_id IN ${members}`);
      await worker.db.execute(sql`DELETE FROM conversations
                                   WHERE user_a IN ${members} OR user_b IN ${members}`);
      await worker.db.execute(sql`DELETE FROM users WHERE id IN ${members}`);
    }, workerUrl!);
    await database.close();
    await worker.close();
  });

  let n = 0;
  const newMember = async () => {
    n += 1;
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, country, role, is_verified, verified_at)
      VALUES (${`un.${randomUUID()}@example.test`}, 'Synthetic', 'active', 10, 'NG', 'SUPER', true, now())
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Un${n}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    members.push(row!.id);
    return row!.id;
  };
  /** A request conversation between `me` and `other`, with `me`'s participant row as given. */
  const chat = async (
    me: string,
    other: string,
    mine: { unread: number; hidden?: boolean; archived?: boolean; muted?: boolean },
    state = 'request',
  ) => {
    const [a, b] = me < other ? [me, other] : [other, me];
    const [c] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state, closed_at, closed_reason)
      VALUES ('direct_spec', ${a}::uuid, ${b}::uuid, ${state}::conversation_state_t,
              ${state === 'closed' ? new Date().toISOString() : null}::timestamptz,
              ${state === 'closed' ? 'declined' : null})
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id, unread_count, hidden_at,
                                             archived_at, muted_until)
      VALUES (${c!.id}::uuid, ${me}::uuid, ${mine.unread},
              ${mine.hidden ? new Date().toISOString() : null}::timestamptz,
              ${mine.archived ? new Date().toISOString() : null}::timestamptz,
              ${mine.muted ? new Date(Date.now() + 3_600_000).toISOString() : null}::timestamptz),
             (${c!.id}::uuid, ${other}::uuid, 0, NULL, NULL, NULL)`);
    return c!.id;
  };
  const request = async (from: string, to: string, expiresIn = '14 days', status = 'pending') => {
    const conversation = await chat(to, from, { unread: 0 });
    await worker.db.execute(sql`
      INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, status, expires_at,
                               responded_at)
      VALUES (${conversation}::uuid, ${from}::uuid, ${to}::uuid, 'direct_spec', 'hello there',
              ${status}::dm_status_t, now() + ${expiresIn}::interval,
              CASE WHEN ${status} IN ('pending', 'filtered', 'expired') THEN NULL ELSE now() END)`);
  };
  const inbox = async (member: string, read: boolean) => {
    await worker.db.execute(sql`
      INSERT INTO inbox_items (user_id, template_code, params, deep_link, read_at)
      SELECT ${member}::uuid, t.code, '{}'::jsonb, '/activity',
             ${read ? new Date().toISOString() : null}::timestamptz
        FROM notification_templates t ORDER BY t.code LIMIT 1`);
  };
  const counter = () => {
    const likes = postgresLikesReader(database);
    return postgresUnreadCounts(database, {
      newLikes: async (memberId) => (await likes.summary(memberId)).new_likes,
    });
  };

  test('a new member has nothing unread', async () => {
    const me = await newMember();
    expect(await counter().counts(me)).toEqual({ chats: 0, likes: 0, activity: 0, requests: 0 });
  });

  test("each count is its list's: unread chats (muted too, not hidden, archived or closed), new likes, unread activity, pending requests", async () => {
    const me = await newMember();
    const others = await Promise.all(Array.from({ length: 8 }, () => newMember()));
    // chats: two count (one muted); hidden, archived, closed and read ones do not.
    await chat(me, others[0]!, { unread: 3 });
    await chat(me, others[1]!, { unread: 1, muted: true });
    await chat(me, others[2]!, { unread: 2, hidden: true });
    await chat(me, others[3]!, { unread: 2, archived: true });
    await chat(me, others[4]!, { unread: 2 }, 'closed');
    await chat(me, others[5]!, { unread: 0 });
    // likes: two received, one of them seen (rule 21).
    for (const from of [others[0]!, others[1]!]) {
      await worker.db.execute(
        sql`SELECT * FROM record_reaction(${from}::uuid, ${me}::uuid, 'like', ${randomUUID()})`,
      );
    }
    await worker.db.execute(sql`
      UPDATE reactions SET seen_by_target_at = now()
       WHERE actor_id = ${others[1]!}::uuid AND target_id = ${me}::uuid`);
    // activity: two unread, one read.
    await inbox(me, false);
    await inbox(me, false);
    await inbox(me, true);
    // requests: one pending; one expired does not count.
    await request(others[6]!, me);
    await request(others[7]!, me, '-1 hour');

    const counts = await counter().counts(me);
    expect(counts).toMatchObject({ chats: 2, activity: 2, requests: 1 });
    // likes is GET /v1/likes/summary's new_likes, whatever that counts: one unseen like (the seen
    // one dropped out, rule 21) and the Direct Specs v_likes_received lists as kind `direct`.
    const summary = await postgresLikesReader(database).summary(me);
    expect(counts.likes).toBe(summary.new_likes);
    expect(summary.counts.like).toBe(2);
    expect(counts.likes).toBe(1 + summary.counts.direct);
    // Another member's counts are their own.
    expect((await counter().counts(others[0]!)).chats).toBe(0);
  });

  test('requests: only pending ones from a sender the member may see (review of #865)', async () => {
    const me = await newMember();
    const [pending, accepted, declined, blocked] = await Promise.all(
      Array.from({ length: 4 }, () => newMember()),
    );
    await request(pending!, me);
    await request(accepted!, me, '14 days', 'accepted');
    await request(declined!, me, '14 days', 'declined');
    await request(blocked!, me);
    await worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${me}::uuid, ${blocked!}::uuid, 'dm_thread')`);
    expect((await counter().counts(me)).requests).toBe(1);
  });
});
