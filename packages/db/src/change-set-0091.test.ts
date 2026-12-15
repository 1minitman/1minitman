import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import {
  closeConversation,
  conversationsClosedByUnmatch,
  unhideConversation,
  type CloseConversationInput,
} from './close-conversation';
import { declineDmRequest, sendDirectSpec } from './direct-specs';
import { MessagingGuardError, unmatch } from './messaging';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withMemberTx, withWorkerTx } from './transactions';

// Proves migration 0091_close_conversation.sql (MOD-08-API-09, P-0453, TRX-266) on a real
// database: the one close path (closed with its reason, hidden for both, both slots released) for
// unmatch, decline and close_conversation(); TRX-004's hide inside a block's undo window and the
// Undo; the guards and the grants. Calls go through the typed wrappers as the member API (app_api
// with the member context) or the worker; fixtures and reads use the worker login, which bypasses
// row-level security. Every member is synthetic and made here; the rows go in afterAll.

const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

class Rollback extends Error {}

describe.skipIf(!ready)('0091 · the one close path', () => {
  let member: Database;
  let worker: Database;
  const made: string[] = [];

  beforeAll(() => {
    member = createDatabase({ url: urls.api!, surface: 'member', appEnv: 'local', max: 2 });
    worker = createDatabase({ url: urls.worker!, surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await withSharedTablesLock(async () => {
      await worker.db.execute(sql`DELETE FROM reaction_history
                                   WHERE actor_id IN ${made} OR target_id IN ${made}`);
      await worker.db.execute(sql`DELETE FROM conversations
                                   WHERE user_a IN ${made} OR user_b IN ${made}`);
      await worker.db.execute(sql`DELETE FROM users WHERE id IN ${made}`);
    }, urls.worker);
    await member.close();
    await worker.close();
  });

  const one = async <T>(query: Promise<T[]>) => (await query)[0]!;

  const newMember = async () => {
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, country, role, is_verified, verified_at)
      VALUES (${`p0453-${randomUUID()}@example.test`}, 'Synthetic', 'active', 10, 'NG',
              'SUPER', true, now())
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Cc${made.length}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    made.push(row!.id);
    return row!.id;
  };

  /** A pair (stored order) with a match, its waiting intro and an open match conversation, both holding a slot. */
  const newMatchChat = async () => {
    const [x, y] = [await newMember(), await newMember()];
    const [a, b] = x < y ? [x, y] : [y, x];
    await worker.db.execute(
      sql`SELECT * FROM record_reaction(${a}::uuid, ${b}::uuid, 'like', ${randomUUID()})`,
    );
    const made2 = await one(
      worker.db.execute<{ s: string; m: string }>(sql`
        SELECT o_intro_session_id::text AS s, o_match_id::text AS m
          FROM record_reaction(${b}::uuid, ${a}::uuid, 'like', ${randomUUID()})`),
    );
    const conv = await one(
      worker.db.execute<{ id: string }>(sql`
        INSERT INTO conversations (kind, user_a, user_b, match_id, state, opened_via)
        VALUES ('match', ${a}::uuid, ${b}::uuid, ${made2.m}::uuid, 'open', 'both_keep')
        RETURNING id::text AS id`),
    );
    await worker.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
      VALUES (${conv.id}::uuid, ${a}::uuid, true, now()), (${conv.id}::uuid, ${b}::uuid, true, now())`);
    return { a, b, match: made2.m, session: made2.s, conversation: conv.id };
  };

  type State = {
    state: string;
    closed_reason: string | null;
    hidden: number;
    slots: number;
  };
  const stateOf = (conversation: string, db: { execute: Database['db']['execute'] } = worker.db) =>
    one(
      db.execute<State>(sql`
        SELECT c.state::text AS state, c.closed_reason,
               (SELECT count(*)::int FROM conversation_participants p
                 WHERE p.conversation_id = c.id AND p.hidden_at IS NOT NULL) AS hidden,
               (SELECT count(*)::int FROM conversation_participants p
                 WHERE p.conversation_id = c.id AND p.holds_slot AND p.slot_acquired_at IS NOT NULL) AS slots
          FROM conversations c WHERE c.id = ${conversation}::uuid`),
    );
  const OPEN: State = { state: 'open', closed_reason: null, hidden: 0, slots: 2 };
  const closedAs = (reason: string): State => ({
    state: 'closed',
    closed_reason: reason,
    hidden: 2,
    slots: 0,
  });

  const close = (actor: string, conversationId: string, reason: CloseConversationInput['reason']) =>
    withMemberTx(member, actor, (tx) =>
      closeConversation(tx, { conversationId, reason, actorId: actor }),
    );
  const unhide = (actor: string, conversationId: string) =>
    withMemberTx(member, actor, (tx) => unhideConversation(tx, { conversationId, actorId: actor }));
  const block = (blocker: string, blocked: string) =>
    worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blocker}::uuid, ${blocked}::uuid, 'chat_actions')`);
  const windowOver = (blocker: string) =>
    worker.db.execute(sql`
      UPDATE blocks SET undo_until = now() - interval '1 second'
       WHERE blocker_id = ${blocker}::uuid AND unblocked_at IS NULL`);
  const unblock = (blocker: string, via: 'undo_toast' | 'blocked_list') =>
    worker.db.execute(sql`
      UPDATE blocks SET unblocked_at = now(), unblock_via = ${via}
       WHERE blocker_id = ${blocker}::uuid AND unblocked_at IS NULL`);

  test('unmatch: the intro expires and the chat closes unmatched, hidden for both, slots released, in one transaction', async () => {
    const chat = await newMatchChat();
    // Rolled back: inside the transaction both writes are there; afterwards neither is.
    let inside: { state: State; intro: string } | undefined;
    await worker.db
      .transaction(async (tx) => {
        await tx.execute(sql`SELECT unmatch(${chat.match}::uuid, ${chat.a}::uuid)`);
        const intro = await one(
          tx.execute<{ status: string }>(
            sql`SELECT status::text AS status FROM intro_sessions WHERE id = ${chat.session}::uuid`,
          ),
        );
        inside = { state: await stateOf(chat.conversation, tx), intro: intro.status };
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    expect(inside).toEqual({ state: closedAs('unmatched'), intro: 'expired' });
    expect(await stateOf(chat.conversation)).toEqual(OPEN);

    // Through the wrapper as the member, with what it closed read back in the same transaction.
    const closed = await withMemberTx(member, chat.b, async (tx) => {
      expect(await unmatch(tx, { matchId: chat.match, userId: chat.b })).toEqual({ ok: true });
      return conversationsClosedByUnmatch(tx, chat.match);
    });
    expect(closed).toEqual([{ id: chat.conversation, userA: chat.a, userB: chat.b }]);
    expect(await stateOf(chat.conversation)).toEqual(closedAs('unmatched'));
    // Again: the match is no longer active, nothing changes and nothing is reported closed.
    const again = await withMemberTx(member, chat.a, async (tx) => {
      expect(await unmatch(tx, { matchId: chat.match, userId: chat.a })).toEqual({ ok: true });
      return conversationsClosedByUnmatch(tx, chat.match);
    });
    expect(again).toEqual([]);
  });

  test('decline: the request conversation closes declined, hidden for both, slots released', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const sent = await withMemberTx(member, a, (tx) =>
      sendDirectSpec(tx, {
        senderId: a,
        targetId: b,
        note: 'Synthetic note.',
        promptAnswerId: null,
        spamScore: null,
        filtered: false,
        weekLimit: 20,
        abroadLimit: 2,
        expiryDays: 14,
      }),
    );
    if (!sent.ok) throw new Error('send failed');
    // A slot held on the request side as well, to see it released.
    await worker.db.execute(sql`
      UPDATE conversation_participants SET holds_slot = true, slot_acquired_at = now()
       WHERE conversation_id = ${sent.conversationId}::uuid`);
    expect(
      await withMemberTx(member, b, (tx) =>
        declineDmRequest(tx, { requestId: sent.id, memberId: b }),
      ),
    ).toEqual({ ok: true, conversationId: sent.conversationId });
    expect(await stateOf(sent.conversationId)).toEqual(closedAs('declined'));
  });

  test('block: inside the undo window only hidden; after it, closed blocked; a second call closes nothing', async () => {
    const chat = await newMatchChat();
    await block(chat.a, chat.b);
    expect(await close(chat.a, chat.conversation, 'blocked')).toEqual({
      ok: true,
      userA: chat.a,
      userB: chat.b,
      closed: false,
    });
    expect(await stateOf(chat.conversation)).toEqual({ ...OPEN, hidden: 2 });
    await windowOver(chat.a);
    expect(await close(chat.a, chat.conversation, 'blocked')).toEqual({
      ok: true,
      userA: chat.a,
      userB: chat.b,
      closed: true,
    });
    expect(await stateOf(chat.conversation)).toEqual(closedAs('blocked'));
    expect(await close(chat.a, chat.conversation, 'blocked')).toMatchObject({
      ok: true,
      closed: false,
    });
    // A closed conversation keeps its first reason.
    const kept = await withWorkerTx(worker, (tx) =>
      closeConversation(tx, {
        conversationId: chat.conversation,
        reason: 'moderation',
        actorId: chat.a,
      }),
    );
    expect(kept).toMatchObject({ ok: true, closed: false });
    expect(await stateOf(chat.conversation)).toEqual(closedAs('blocked'));
  });

  test('a member closes only as blocked, only their own chat, only with their own active block', async () => {
    const chat = await newMatchChat();
    const stranger = await newMember();
    expect(await close(chat.a, chat.conversation, 'unmatched')).toEqual({
      ok: false,
      refusal: 'reason_not_allowed',
    });
    expect(await close(chat.a, chat.conversation, 'blocked')).toEqual({
      ok: false,
      refusal: 'not_blocked',
    });
    // The other member's block is not the actor's.
    await block(chat.b, chat.a);
    expect(await close(chat.a, chat.conversation, 'blocked')).toEqual({
      ok: false,
      refusal: 'not_blocked',
    });
    await block(stranger, chat.a);
    expect(await close(stranger, chat.conversation, 'blocked')).toEqual({
      ok: false,
      refusal: 'not_participant',
    });
    expect(await close(chat.a, randomUUID(), 'blocked')).toEqual({
      ok: false,
      refusal: 'not_found',
    });
    // A block undone before the deferred close: the close finds no active block and writes nothing.
    await unblock(chat.b, 'undo_toast');
    const late = await withWorkerTx(worker, (tx) =>
      closeConversation(tx, {
        conversationId: chat.conversation,
        reason: 'blocked',
        actorId: chat.b,
      }),
    );
    expect(late).toEqual({ ok: false, refusal: 'not_blocked' });
    expect(await stateOf(chat.conversation)).toEqual(OPEN);
  });

  test('the worker closes with any reason; a bad reason, actor mismatch and no context are refused', async () => {
    const chat = await newMatchChat();
    // 22023 bad reason is not a named refusal: the wrapper throws it as it came.
    const bad = withWorkerTx(worker, (tx) =>
      closeConversation(tx, {
        conversationId: chat.conversation,
        reason: 'archived' as CloseConversationInput['reason'],
        actorId: chat.a,
      }),
    );
    const code = await bad.then(
      () => 'ok',
      (error: unknown) => {
        for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
          const found = (e as { code?: unknown }).code;
          if (typeof found === 'string') return found;
        }
        return 'none';
      },
    );
    expect(code).toBe('22023');
    await expect(
      withMemberTx(member, chat.a, (tx) =>
        closeConversation(tx, {
          conversationId: chat.conversation,
          reason: 'blocked',
          actorId: chat.b,
        }),
      ),
    ).rejects.toBeInstanceOf(MessagingGuardError);
    await expect(
      member.db.transaction((tx) =>
        closeConversation(tx, {
          conversationId: chat.conversation,
          reason: 'blocked',
          actorId: chat.a,
        }),
      ),
    ).rejects.toMatchObject({ reason: 'member_context_required' });
    await expect(
      withMemberTx(member, chat.a, (tx) =>
        unhideConversation(tx, { conversationId: chat.conversation, actorId: chat.b }),
      ),
    ).rejects.toBeInstanceOf(MessagingGuardError);
    const moderated = await withWorkerTx(worker, (tx) =>
      closeConversation(tx, {
        conversationId: chat.conversation,
        reason: 'moderation',
        actorId: chat.a,
      }),
    );
    expect(moderated).toEqual({ ok: true, userA: chat.a, userB: chat.b, closed: true });
    expect(await stateOf(chat.conversation)).toEqual(closedAs('moderation'));
  });

  test('Undo: the toast brings the chat back; a blocked-list unblock, a live block or a closed chat do not', async () => {
    const chat = await newMatchChat();
    await block(chat.a, chat.b);
    await close(chat.a, chat.conversation, 'blocked');
    expect(await unhide(chat.a, chat.conversation)).toEqual({ ok: true, changed: false }); // still blocked
    await unblock(chat.a, 'undo_toast');
    expect(await unhide(chat.b, chat.conversation)).toEqual({ ok: true, changed: false }); // not b's block
    expect(await unhide(chat.a, chat.conversation)).toEqual({ ok: true, changed: true });
    expect(await stateOf(chat.conversation)).toEqual(OPEN);
    expect(await unhide(chat.a, chat.conversation)).toEqual({ ok: true, changed: false });

    // Blocked again, then unblocked from the blocked list: the chat stays hidden.
    await block(chat.a, chat.b);
    await close(chat.a, chat.conversation, 'blocked');
    await unblock(chat.a, 'blocked_list');
    expect(await unhide(chat.a, chat.conversation)).toEqual({ ok: true, changed: false });
    expect(await stateOf(chat.conversation)).toEqual({ ...OPEN, hidden: 2 });

    // The worker may unhide an open chat with no block; a closed chat stays hidden for anyone.
    const byWorker = await withWorkerTx(worker, (tx) =>
      unhideConversation(tx, { conversationId: chat.conversation, actorId: chat.a }),
    );
    expect(byWorker).toEqual({ ok: true, changed: true });
    await withWorkerTx(worker, (tx) =>
      closeConversation(tx, {
        conversationId: chat.conversation,
        reason: 'moderation',
        actorId: chat.a,
      }),
    );
    const closedStays = await withWorkerTx(worker, (tx) =>
      unhideConversation(tx, { conversationId: chat.conversation, actorId: chat.a }),
    );
    expect(closedStays).toEqual({ ok: true, changed: false });

    const stranger = await newMember();
    expect(await unhide(stranger, chat.conversation)).toEqual({
      ok: false,
      refusal: 'not_participant',
    });
    expect(await unhide(chat.a, randomUUID())).toEqual({ ok: false, refusal: 'not_found' });
  });

  test('reviewer: an Undo does not show the chat while the other member has since blocked', async () => {
    // A blocks B and undoes from the toast; B then blocks A. A's own latest block was undone from
    // the toast, so only the pair's live block keeps the conversation hidden.
    const chat = await newMatchChat();
    await block(chat.a, chat.b);
    await close(chat.a, chat.conversation, 'blocked');
    await unblock(chat.a, 'undo_toast');
    await block(chat.b, chat.a);
    expect(await unhide(chat.a, chat.conversation)).toEqual({ ok: true, changed: false });
    expect(await stateOf(chat.conversation)).toEqual({ ...OPEN, hidden: 2 });
  });

  test('grants: close and unhide for the member API and the worker; the core for no login', async () => {
    const rows = await worker.db.execute<{ fn: string; role: string; can: boolean }>(sql`
      SELECT f.fn, r.role, has_function_privilege(r.role, f.fn, 'EXECUTE') AS can
        FROM (VALUES ('close_conversation(uuid, text, uuid)'), ('unhide_conversation(uuid, uuid)'),
                     ('close_conversation_core(uuid, text)')) f(fn),
             (VALUES ('app_api'), ('app_worker'), ('app_admin_api')) r(role)
       ORDER BY 1, 2`);
    expect(rows.map((row) => `${row.fn} ${row.role} ${row.can}`).sort()).toEqual([
      'close_conversation(uuid, text, uuid) app_admin_api false',
      'close_conversation(uuid, text, uuid) app_api true',
      'close_conversation(uuid, text, uuid) app_worker true',
      'close_conversation_core(uuid, text) app_admin_api false',
      'close_conversation_core(uuid, text) app_api false',
      'close_conversation_core(uuid, text) app_worker false',
      'unhide_conversation(uuid, uuid) app_admin_api false',
      'unhide_conversation(uuid, uuid) app_api true',
      'unhide_conversation(uuid, uuid) app_worker true',
    ]);
    const defs = await worker.db.execute<{ name: string; definer: boolean; path: boolean }>(sql`
      SELECT proname AS name, prosecdef AS definer,
             coalesce('search_path=public, pg_temp' = ANY(proconfig), false) AS path
        FROM pg_proc WHERE proname IN ('close_conversation', 'unhide_conversation', 'close_conversation_core')
       ORDER BY 1`);
    expect([...defs]).toEqual([
      { name: 'close_conversation', definer: true, path: true },
      { name: 'close_conversation_core', definer: true, path: true },
      { name: 'unhide_conversation', definer: true, path: true },
    ]);
  });
});
