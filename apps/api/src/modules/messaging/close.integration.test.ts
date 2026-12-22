import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest, withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import type { Logger } from '../../platform/logger';
import {
  chatCodecs,
  createChatReads,
  createConversationCloser,
  nullChatSigner,
  postgresChatReader,
  postgresCloseStore,
} from './index';

// MOD-08-API-09 (P-0453) on PostgreSQL: the close store as the member, through migration 0091's
// functions. The functions' own rules are packages/db's change-set-0091.test.ts; this file covers
// that the store's calls reach them and that an unmatch reports exactly what it closed, and that
// the member blocked sees byte for byte what a member unmatched sees (a block is never told).

const memberUrl = process.env.DATABASE_URL;
const workerUrl = process.env.WORKER_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !workerUrl)('the close store on PostgreSQL (MOD-08-API-09)', () => {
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
      VALUES (${`cc.${run}.${n}@example.test`}, 'Synthetic', 'active', 10, 'NG', 'SUPER', true, now())
      RETURNING id::text AS id`);
    members.push(row!.id);
    return row!.id;
  };
  /** A matched pair (stored order) with an open match conversation, both holding a slot. */
  const newMatchChat = async () => {
    const [x, y] = [await newMember(), await newMember()];
    const [a, b] = x < y ? [x, y] : [y, x];
    await worker.db.execute(
      sql`SELECT * FROM record_reaction(${a}::uuid, ${b}::uuid, 'like', ${crypto.randomUUID()})`,
    );
    const [m] = await worker.db.execute<{ id: string }>(sql`
      SELECT o_match_id::text AS id
        FROM record_reaction(${b}::uuid, ${a}::uuid, 'like', ${crypto.randomUUID()})`);
    const [c] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state, opened_via)
      VALUES ('match', ${a}::uuid, ${b}::uuid, ${m!.id}::uuid, 'open', 'both_keep')
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
      VALUES (${c!.id}::uuid, ${a}::uuid, true, now()), (${c!.id}::uuid, ${b}::uuid, true, now())`);
    return { a, b, match: m!.id, conversation: c!.id };
  };
  const stateOf = async (conversation: string) => {
    const [row] = await worker.db.execute<{
      state: string;
      reason: string | null;
      hidden: number;
      slots: number;
    }>(sql`
      SELECT c.state::text AS state, c.closed_reason AS reason,
             (SELECT count(*)::int FROM conversation_participants p
               WHERE p.conversation_id = c.id AND p.hidden_at IS NOT NULL) AS hidden,
             (SELECT count(*)::int FROM conversation_participants p
               WHERE p.conversation_id = c.id AND p.holds_slot) AS slots
        FROM conversations c WHERE c.id = ${conversation}::uuid`);
    return row!;
  };

  test('rule 1: a match and a maybe-match both get intro.window_hours; a later change leaves an open window alone', async () => {
    /** The pair's match after `first` then `second` react: its kind and window in hours. */
    const pair = async (first: 'like' | 'somewhat', second: 'like' | 'somewhat') => {
      const [a, b] = [await newMember(), await newMember()];
      await worker.db.execute(
        sql`SELECT * FROM record_reaction(${a}::uuid, ${b}::uuid, ${first}::reaction_t, ${crypto.randomUUID()})`,
      );
      const [m] = await worker.db.execute<{ id: string }>(sql`
        SELECT o_match_id::text AS id
          FROM record_reaction(${b}::uuid, ${a}::uuid, ${second}::reaction_t, ${crypto.randomUUID()})`);
      return m!.id;
    };
    const windowOf = async (match: string) => {
      const [row] = await worker.db.execute<{ kind: string; hours: number; at: string }>(sql`
        SELECT kind::text AS kind, intro_expires_at::text AS at,
               round(extract(epoch FROM intro_expires_at - created_at) / 3600)::int AS hours
          FROM matches WHERE id = ${match}::uuid`);
      return row!;
    };
    const { match, maybe } = await withRemoteConfigForTest(
      { 'intro.window_hours': 6 },
      async () => ({
        match: await pair('like', 'like'),
        maybe: await pair('like', 'somewhat'),
      }),
    );
    const before = { match: await windowOf(match), maybe: await windowOf(maybe) };
    expect(before.match).toMatchObject({ kind: 'match', hours: 6 });
    expect(before.maybe).toMatchObject({ kind: 'maybe', hours: 6 });
    // The key back at its seed (24): new pairs get 24 h, the two above keep their 6 h.
    const later = await pair('somewhat', 'somewhat');
    expect(await windowOf(later)).toMatchObject({ kind: 'maybe', hours: 24 });
    expect(await windowOf(match)).toEqual(before.match);
    expect(await windowOf(maybe)).toEqual(before.maybe);
  });

  test('rule 19: unmatch: reports the conversation it closed, once; a stranger is not a participant', async () => {
    const chat = await newMatchChat();
    const stranger = await newMember();
    const store = postgresCloseStore(database);
    expect(await store.unmatch(stranger, chat.match)).toEqual({
      ok: false,
      refusal: 'not_participant',
    });
    expect(await store.unmatch(chat.a, chat.match)).toEqual({
      ok: true,
      closed: [{ id: chat.conversation, userA: chat.a, userB: chat.b }],
    });
    expect(await stateOf(chat.conversation)).toEqual({
      state: 'closed',
      reason: 'unmatched',
      hidden: 2,
      slots: 0,
    });
    expect(await store.unmatch(chat.b, chat.match)).toEqual({ ok: true, closed: [] });
  });

  test('close for a block: hidden inside the undo window, closed after it', async () => {
    const chat = await newMatchChat();
    const store = postgresCloseStore(database);
    await worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${chat.b}::uuid, ${chat.a}::uuid, 'chat_actions')`);
    const input = {
      conversationId: chat.conversation,
      reason: 'blocked',
      actorId: chat.b,
    } as const;
    expect(await store.close(input)).toEqual({
      ok: true,
      userA: chat.a,
      userB: chat.b,
      closed: false,
    });
    expect(await stateOf(chat.conversation)).toEqual({
      state: 'open',
      reason: null,
      hidden: 2,
      slots: 2,
    });
    await worker.db.execute(sql`
      UPDATE blocks SET undo_until = now() - interval '1 second' WHERE blocker_id = ${chat.b}::uuid`);
    expect(await store.close(input)).toEqual({
      ok: true,
      userA: chat.a,
      userB: chat.b,
      closed: true,
    });
    expect(await stateOf(chat.conversation)).toEqual({
      state: 'closed',
      reason: 'blocked',
      hidden: 2,
      slots: 0,
    });
  });

  test('the member blocked sees byte for byte what a member unmatched sees: frame, replies, lists', async () => {
    // Two pairs, one closed by a plain unmatch and one by a block after its undo window. Each
    // "other" member is the one acted on; everything they can observe is compared.
    const unmatched = await newMatchChat();
    const blocked = await newMatchChat();
    for (const chat of [unmatched, blocked]) {
      await worker.db.execute(sql`
        INSERT INTO messages (conversation_id, sender_id, kind, body)
        VALUES (${chat.conversation}::uuid, ${chat.a}::uuid, 'text', 'Synthetic hello')`);
    }
    const frames: { userId: string; frame: unknown }[] = [];
    const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
    const closer = createConversationCloser({
      store: postgresCloseStore(database),
      publish: (userId, frame) => {
        frames.push({ userId, frame });
        return Promise.resolve();
      },
      logger: quiet as unknown as Logger,
    });
    const reads = createChatReads({
      reader: postgresChatReader(database),
      signer: nullChatSigner,
      entitlements: {
        resolve: () => Promise.resolve({ entitlements: { 'chat.read_receipts': true } }),
      } as unknown as EntitlementResolver,
      codecs: chatCodecs(),
    });

    // a acts on b in both pairs: an unmatch, and a block closed after its window.
    await closer.unmatch(unmatched.a, unmatched.match);
    await worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocked.a}::uuid, ${blocked.b}::uuid, 'chat_actions')`);
    // Inside the undo window: only hidden, no frame; the member blocked already reads the thread
    // as one closed by an unmatch (compared below with the ids masked).
    const block = {
      conversationId: blocked.conversation,
      reason: 'blocked',
      actorId: blocked.a,
    } as const;
    expect(await closer.closeConversation(block)).toMatchObject({ ok: true, closed: false });
    expect(frames.filter((f) => f.userId === blocked.b)).toEqual([]);
    const inWindow = await reads.thread(blocked.b, blocked.conversation, undefined);
    const unmatchedThread = await reads.thread(unmatched.b, unmatched.conversation, undefined);
    // Each pair has its own ids, the match's too (P-0837's `match_id`): masked, the two reads
    // must be the same byte for byte.
    const ids = (value: unknown, chat: typeof unmatched) =>
      JSON.stringify(value)
        .replaceAll(chat.conversation, '<c>')
        .replaceAll(chat.a, '<a>')
        .replaceAll(chat.match, '<m>');
    expect(ids(inWindow, blocked)).toBe(ids(unmatchedThread, unmatched));
    await worker.db.execute(sql`
      UPDATE blocks SET undo_until = now() - interval '1 second' WHERE blocker_id = ${blocked.a}::uuid`);
    const closed = await closer.closeConversation({
      conversationId: blocked.conversation,
      reason: 'blocked',
      actorId: blocked.a,
    });
    expect(closed).toMatchObject({ ok: true, closed: true });

    /** What the other member observes, with the pair's own ids replaced. */
    const seen = async (chat: typeof unmatched) => {
      const mask = (value: unknown) =>
        JSON.stringify(value)
          .replaceAll(chat.conversation, '<conversation>')
          .replaceAll(chat.match, '<match>')
          .replaceAll(chat.a, '<actor>')
          .replaceAll(chat.b, '<other>');
      const frame = frames.filter((f) => f.userId === chat.b).map((f) => f.frame);
      const thread = await reads.thread(chat.b, chat.conversation, undefined);
      const list = await reads.list(chat.b, undefined);
      const search = await reads.search(chat.b, { q: 'Synthetic' });
      const inThread = await reads
        .search(chat.b, { q: 'Synthetic', conversation_id: chat.conversation })
        .then(
          (hits) => hits,
          (error: unknown) => ({ refused: (error as { code?: string }).code }),
        );
      // The other member's own unmatch afterwards: the same reply and no frame either way.
      const before = frames.length;
      await closer.unmatch(chat.b, chat.match);
      const later = frames.slice(before);
      return mask({ frame, thread, list, search, inThread, unmatchAgain: 'ok', later });
    };
    const afterUnmatch = await seen(unmatched);
    const afterBlock = await seen(blocked);
    expect(afterBlock).toBe(afterUnmatch);
    // And what that is: told unmatched, the chat closed and empty, in no list or search.
    expect(JSON.parse(afterBlock)).toMatchObject({
      frame: [
        {
          type: 'conversation.closed',
          data: { conversation_id: '<conversation>', reason: 'unmatched' },
        },
      ],
      thread: { participant: { state: 'closed' }, items: [] },
      list: { items: [] },
      later: [],
    });
    expect(afterBlock).not.toContain('blocked');
    // The blocker is told blocked.
    expect(frames.find((f) => f.userId === blocked.a)?.frame).toEqual({
      type: 'conversation.closed',
      data: { conversation_id: blocked.conversation, reason: 'blocked' },
    });
  });
});
