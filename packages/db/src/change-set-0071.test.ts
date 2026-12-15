import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady, withSharedTablesLock } from './test-env';

// Proves migration 0071_messaging_access_hardening.sql and its roles.sql grants
// (MOD-08-DB-followup-access-hardening, P-0442, TRX-243; GAP-MOD08-14 to -17) on a real database:
// participant-scoped policies on the MOD-08 member tables as the member API (app_api), the
// member column grants, decide_intro() reading the stored decision, the caller check of
// is_blocked_pair(), and the admin API's named-column reads, on the parent and on a partition
// made as partitions.ensure makes one. Fixtures are written as the worker (BYPASSRLS); every row
// is synthetic and removed again or rolled back.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const admin = connect(urls.admin);
const owner = connect(urls.migration);

type Tx = postgres.TransactionSql;
const made: string[] = [];

class Rollback extends Error {}
/** One member API transaction with the member context set; always rolled back. */
const asMember = async <T>(memberId: string, run: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await api
    .begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

/** 'ok', or the SQLSTATE the statement was refused with; in a savepoint, so the tx goes on. */
const attempt = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const count = async (tx: Tx, query: PromiseLike<{ n: number }[]>) => (await query)[0]!.n;

const newMember = async () => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, is_verified, verified_at)
    VALUES (${`p0442-${randomUUID()}@example.test`}, 'Synthetic', 'ACTIVE', true, now())
    RETURNING id`;
  made.push(row!.id);
  return row!.id;
};

/** An open direct-spec conversation of a and b with both participant rows and one message each. */
const newThread = async (a: string, b: string) => {
  const [low, high] = a < b ? [a, b] : [b, a];
  const [conv] = await worker<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state, last_message_preview)
    VALUES ('direct_spec', ${low}, ${high}, 'open', 'Synthetic preview') RETURNING id`;
  const id = conv!.id;
  await worker`INSERT INTO conversation_participants (conversation_id, user_id) VALUES (${id}, ${a}), (${id}, ${b})`;
  // created_at as text, and passed back as ::text::timestamptz: a JS Date (postgres.js serialises
  // timestamptz parameters through one) would drop the microseconds the composite keys need.
  const msgs = await worker<{ id: string; created_at: string; sender_id: string }[]>`
    INSERT INTO messages (conversation_id, sender_id, body)
    VALUES (${id}, ${a}, 'Synthetic from a'), (${id}, ${b}, 'Synthetic from b')
    RETURNING id, created_at::text AS created_at, sender_id`;
  const mine = msgs.find((row) => row.sender_id === a)!;
  const theirs = msgs.find((row) => row.sender_id === b)!;
  await worker`
    INSERT INTO message_reactions (conversation_id, message_id, message_created_at, user_id, emoji)
    VALUES (${id}, ${mine.id}, ${mine.created_at}::text::timestamptz, ${b}, 'ok')`;
  const [media] = await worker<{ id: string }[]>`
    INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes)
    VALUES (${a}, 'chat_image', ${`test/p0442/${randomUUID()}`}, 'image/jpeg', 10) RETURNING id`;
  await worker`
    INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id)
    VALUES (${id}, ${mine.id}, ${mine.created_at}::text::timestamptz, ${media!.id})`;
  await worker`
    INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note)
    VALUES (${id}, ${a}, ${b}, 'direct_spec', 'Synthetic note')`;
  await worker`
    INSERT INTO message_client_ids (sender_id, client_msg_id, conversation_id, message_id)
    VALUES (${a}, ${randomUUID()}, ${id}, ${mine.id})`;
  await worker`
    INSERT INTO message_failures (conversation_id, sender_id, client_msg_id, reason)
    VALUES (${id}, ${a}, ${randomUUID()}, 'other')`;
  const [call] = await worker<{ id: string }[]>`
    INSERT INTO calls (conversation_id, caller_id, callee_id, kind, daily_room_name)
    VALUES (${id}, ${a}, ${b}, 'audio', ${`test-p0442-${randomUUID()}`}) RETURNING id`;
  await worker`INSERT INTO call_feedback (call_id, user_id, feeling) VALUES (${call!.id}, ${a}, 'great')`;
  return { id, mine, theirs, callId: call!.id };
};

/** A match of a and b with its intro session (record_reaction() as the worker) and one intro message. */
const newIntro = async (a: string, b: string) => {
  await worker`SELECT * FROM record_reaction(${a}, ${b}, 'like', ${randomUUID()})`;
  const [row] = await worker<{ s: string; m: string }[]>`
    SELECT o_intro_session_id AS s, o_match_id AS m FROM record_reaction(${b}, ${a}, 'like', ${randomUUID()})`;
  await worker`
    INSERT INTO intro_messages (intro_session_id, sender_id, kind, body)
    VALUES (${row!.s}, ${a}, 'text', 'Synthetic intro')`;
  return { sessionId: row!.s, matchId: row!.m };
};

let a: string;
let b: string;
let outsider: string;
let other: string;
let thread: Awaited<ReturnType<typeof newThread>>;
let otherThread: Awaited<ReturnType<typeof newThread>>;
let intro: Awaited<ReturnType<typeof newIntro>>;

beforeAll(async () => {
  if (!ready) return;
  [a, b, outsider, other] = [
    await newMember(),
    await newMember(),
    await newMember(),
    await newMember(),
  ];
  thread = await newThread(a, b);
  otherThread = await newThread(outsider, other);
  intro = await newIntro(a, b);
});

afterAll(async () => {
  if (ready && made.length > 0) {
    await worker`DELETE FROM reaction_history WHERE actor_id = ANY(${made}) OR target_id = ANY(${made})`;
    // Conversations cascade into messages, as users do: both wait for partition DDL (40P01).
    await withSharedTablesLock(async () => {
      await worker`DELETE FROM conversations WHERE user_a = ANY(${made}) OR user_b = ANY(${made})`;
      await worker`DELETE FROM users WHERE id = ANY(${made})`;
    });
  }
  await Promise.all([api.end(), worker.end(), admin.end(), owner.end()]);
}, 120_000);

describe.skipIf(!ready)('0071 · conversation_participants (GAP-MOD08-14)', () => {
  test('no member insert or delete: participant rows are written by definer functions only', async () => {
    const seen = await asMember(outsider, async (tx) => ({
      joinOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO conversation_participants (conversation_id, user_id) VALUES (${thread.id}, ${outsider})`,
      ),
      addOwnThread: await attempt(
        tx,
        (i) => i`
        INSERT INTO conversation_participants (conversation_id, user_id)
        VALUES (${otherThread.id}, ${outsider}) ON CONFLICT DO NOTHING`,
      ),
      deleteOwn: await count(
        tx,
        tx<{ n: number }[]>`
        WITH d AS (DELETE FROM conversation_participants WHERE user_id = ${outsider} RETURNING 1)
        SELECT count(*)::int AS n FROM d`,
      ),
      readsAfter: await count(
        tx,
        tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM messages WHERE conversation_id = ${thread.id}`,
      ),
    }));
    expect(seen).toEqual({
      joinOther: '42501',
      addOwnThread: '42501',
      deleteOwn: 0,
      readsAfter: 0,
    });
  });

  test('a member updates the settable columns of their own row only', async () => {
    const seen = await asMember(a, async (tx) => ({
      own: await count(
        tx,
        tx<{ n: number }[]>`
        WITH u AS (UPDATE conversation_participants
                      SET muted_until = now(), archived_at = now(), send_read_receipts = false
                    WHERE conversation_id = ${thread.id} RETURNING user_id)
        SELECT count(*)::int AS n FROM u WHERE user_id = ${a}`,
      ),
      others: await count(
        tx,
        tx<{ n: number }[]>`
        WITH u AS (UPDATE conversation_participants SET muted_until = now() WHERE user_id = ${b} RETURNING 1)
        SELECT count(*)::int AS n FROM u`,
      ),
      slot: await attempt(
        tx,
        (i) => i`
        UPDATE conversation_participants SET holds_slot = true, slot_acquired_at = now()
         WHERE conversation_id = ${thread.id}`,
      ),
      readOnly: await attempt(
        tx,
        (i) => i`
        UPDATE conversation_participants SET read_only_reason = NULL WHERE conversation_id = ${thread.id}`,
      ),
      moveRow: await attempt(
        tx,
        (i) => i`
        UPDATE conversation_participants SET user_id = ${b} WHERE conversation_id = ${thread.id}`,
      ),
      // Migration 0087 (TRX-262): the read position and the unread count move only through
      // mark_read(), so a member cannot forge them.
      readMark: await attempt(
        tx,
        (i) => i`
        UPDATE conversation_participants SET last_read_at = now() WHERE conversation_id = ${thread.id}`,
      ),
      unread: await attempt(
        tx,
        (i) => i`
        UPDATE conversation_participants SET unread_count = 0 WHERE conversation_id = ${thread.id}`,
      ),
    }));
    expect(seen).toEqual({
      own: 1,
      others: 0,
      slot: '42501',
      readOnly: '42501',
      moveRow: '42501',
      readMark: '42501',
      unread: '42501',
    });
  });
});

describe.skipIf(!ready)('0071 · participant-scoped reads and writes (GAP-MOD08-16)', () => {
  /** Rows of each MOD-08 table the member can see, for thread t and the intro session. */
  const visible = (tx: Tx, t: string, callId: string) =>
    tx<
      {
        conversations: number;
        messages: number;
        reactions: number;
        attachments: number;
        dm: number;
        client_ids: number;
        failures: number;
        calls: number;
        feedback: number;
        sessions: number;
        intro_messages: number;
        decisions: number;
      }[]
    >`
      SELECT (SELECT count(*)::int FROM conversations WHERE id = ${t}) AS conversations,
             (SELECT count(*)::int FROM messages WHERE conversation_id = ${t}) AS messages,
             (SELECT count(*)::int FROM message_reactions WHERE conversation_id = ${t}) AS reactions,
             (SELECT count(*)::int FROM message_attachments WHERE conversation_id = ${t}) AS attachments,
             (SELECT count(*)::int FROM dm_requests WHERE conversation_id = ${t}) AS dm,
             (SELECT count(*)::int FROM message_client_ids WHERE conversation_id = ${t}) AS client_ids,
             (SELECT count(*)::int FROM message_failures WHERE conversation_id = ${t}) AS failures,
             (SELECT count(*)::int FROM calls WHERE conversation_id = ${t}) AS calls,
             (SELECT count(*)::int FROM call_feedback WHERE call_id = ${callId}) AS feedback,
             (SELECT count(*)::int FROM intro_sessions WHERE id = ${intro.sessionId}) AS sessions,
             (SELECT count(*)::int FROM intro_messages WHERE intro_session_id = ${intro.sessionId}) AS intro_messages,
             (SELECT count(*)::int FROM intro_decisions WHERE intro_session_id = ${intro.sessionId}) AS decisions`.then(
      (rows) => rows[0]!,
    );

  test('an outsider reads no row of another pair in any MOD-08 table', async () => {
    const seen = await asMember(outsider, (tx) => visible(tx, thread.id, thread.callId));
    expect(seen).toEqual({
      conversations: 0,
      messages: 0,
      reactions: 0,
      attachments: 0,
      dm: 0,
      client_ids: 0,
      failures: 0,
      calls: 0,
      feedback: 0,
      sessions: 0,
      intro_messages: 0,
      decisions: 0,
    });
  });

  test('the participants read their own thread and session; own-row tables show only their rows', async () => {
    await worker`
      INSERT INTO intro_decisions (intro_session_id, user_id, decision)
      VALUES (${intro.sessionId}, ${b}, 'keep')`;
    try {
      const seenA = await asMember(a, (tx) => visible(tx, thread.id, thread.callId));
      expect(seenA).toEqual({
        conversations: 1,
        messages: 2,
        reactions: 1,
        attachments: 1,
        dm: 1,
        client_ids: 1,
        failures: 1,
        calls: 1,
        feedback: 1,
        sessions: 1,
        intro_messages: 1,
        decisions: 0, // b's decision stays blind to a
      });
      const seenB = await asMember(b, (tx) => visible(tx, thread.id, thread.callId));
      expect(seenB).toMatchObject({ dm: 1, client_ids: 0, failures: 0, feedback: 0, decisions: 1 });
    } finally {
      await worker`DELETE FROM intro_decisions WHERE intro_session_id = ${intro.sessionId}`;
    }
  });

  test('member writes: own reactions, intro messages, Direct Spec requests, send rows and call feedback', async () => {
    // A request has a conversation of its own (dm_requests.conversation_id is unique).
    const [low, high] = b < outsider ? [b, outsider] : [outsider, b];
    const [spec] = await worker<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id`;
    // An intro message is sent once the intro is live (migration 0074); back to waiting after.
    await worker`
      UPDATE intro_sessions
         SET a_opened_at = now(), b_opened_at = now(), started_at = now(),
             ends_at = now() + make_interval(secs => duration_s), status = 'live'
       WHERE id = ${intro.sessionId}`;
    const seen = await asMember(b, async (tx) => ({
      react: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_reactions (conversation_id, message_id, message_created_at, user_id, emoji)
        VALUES (${thread.id}, ${thread.theirs.id}, ${thread.theirs.created_at}::text::timestamptz, ${b}, 'ok')`,
      ),
      reactAsOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_reactions (conversation_id, message_id, message_created_at, user_id, emoji)
        VALUES (${thread.id}, ${thread.theirs.id}, ${thread.theirs.created_at}::text::timestamptz, ${a}, 'ok')`,
      ),
      reactElsewhere: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_reactions (conversation_id, message_id, message_created_at, user_id, emoji)
        VALUES (${otherThread.id}, ${otherThread.mine.id}, ${otherThread.mine.created_at}::text::timestamptz, ${b}, 'ok')`,
      ),
      unreact: await count(
        tx,
        tx<{ n: number }[]>`
        WITH d AS (DELETE FROM message_reactions WHERE conversation_id = ${thread.id} RETURNING 1)
        SELECT count(*)::int AS n FROM d`,
      ),
      introMessage: await attempt(
        tx,
        (i) => i`
        INSERT INTO intro_messages (intro_session_id, sender_id, kind, body)
        VALUES (${intro.sessionId}, ${b}, 'text', 'Synthetic')`,
      ),
      introAsOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO intro_messages (intro_session_id, sender_id, kind, body)
        VALUES (${intro.sessionId}, ${a}, 'text', 'Synthetic')`,
      ),
      dmRequest: await attempt(
        tx,
        (i) => i`
        INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note)
        VALUES (${spec!.id}, ${b}, ${outsider}, 'direct_spec', 'Synthetic')`,
      ),
      dmAsOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note)
        VALUES (${spec!.id}, ${outsider}, ${b}, 'direct_spec', 'Synthetic')`,
      ),
      dmElsewhere: await attempt(
        tx,
        (i) => i`
        INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note)
        VALUES (${otherThread.id}, ${b}, ${outsider}, 'direct_spec', 'Synthetic')`,
      ),
      clientId: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_client_ids (sender_id, client_msg_id, conversation_id, message_id)
        VALUES (${b}, ${randomUUID()}, ${thread.id}, ${thread.theirs.id})`,
      ),
      failure: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_failures (conversation_id, sender_id, client_msg_id, reason)
        VALUES (${thread.id}, ${b}, ${randomUUID()}, 'other')`,
      ),
      failureAsOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_failures (conversation_id, sender_id, client_msg_id, reason)
        VALUES (${thread.id}, ${a}, ${randomUUID()}, 'other')`,
      ),
      feedback: await attempt(
        tx,
        (i) => i`
        INSERT INTO call_feedback (call_id, user_id, feeling) VALUES (${thread.callId}, ${b}, 'ok')`,
      ),
      feedbackElsewhere: await attempt(
        tx,
        (i) => i`
        INSERT INTO call_feedback (call_id, user_id, feeling) VALUES (${otherThread.callId}, ${b}, 'ok')`,
      ),
      conversation: await attempt(tx, (i) =>
        i`
        UPDATE conversations SET last_message_preview = 'Synthetic' WHERE id = ${thread.id} RETURNING 1`.then(
          (rows) => {
            if (rows.length > 0) throw Object.assign(new Error('changed'), { code: 'changed' });
          },
        ),
      ),
    }));
    expect(seen).toEqual({
      react: 'ok',
      reactAsOther: '42501',
      reactElsewhere: '42501',
      unreact: 2, // the reaction made above and the fixture's, both b's own
      introMessage: 'ok',
      introAsOther: '42501',
      // Since 0089 (P-0452): no member insert of a request remains.
      dmRequest: '42501',
      dmAsOther: '42501',
      dmElsewhere: '42501',
      clientId: 'ok',
      failure: 'ok',
      failureAsOther: '42501',
      feedback: 'ok',
      feedbackElsewhere: '42501',
      conversation: 'ok', // no member update policy on conversations: no row changed
    });
    await worker`
      UPDATE intro_sessions
         SET status = 'waiting', started_at = NULL, ends_at = NULL, a_opened_at = NULL, b_opened_at = NULL
       WHERE id = ${intro.sessionId}`;
  });

  test('a member updates no message directly (deletes go through delete_message(), 0087); safety columns stay closed', async () => {
    // Migration 0087 (TRX-262) took back the member's UPDATE on messages: a sender deletes through
    // delete_message() (change-set-0087.test.ts), and no member can rewrite a body or undelete.
    const seen = await asMember(a, async (tx) => ({
      own: await attempt(
        tx,
        (i) => i`
        UPDATE messages SET deleted_at = now() WHERE id = ${thread.mine.id}`,
      ),
      theirs: await attempt(
        tx,
        (i) => i`
        UPDATE messages SET deleted_at = now() WHERE id = ${thread.theirs.id}`,
      ),
      elsewhere: await attempt(
        tx,
        (i) => i`
        UPDATE messages SET deleted_at = now() WHERE conversation_id = ${otherThread.id}`,
      ),
      safety: await attempt(
        tx,
        (i) => i`
        UPDATE messages SET safety_verdict = 'clean', safety_flags = '{}' WHERE id = ${thread.mine.id}`,
      ),
      reassign: await attempt(
        tx,
        (i) => i`
        UPDATE messages SET sender_id = ${b} WHERE id = ${thread.mine.id}`,
      ),
      hardDelete: await count(
        tx,
        tx<{ n: number }[]>`
        WITH d AS (DELETE FROM messages WHERE id = ${thread.mine.id} RETURNING 1)
        SELECT count(*)::int AS n FROM d`,
      ),
    }));
    expect(seen).toEqual({
      own: '42501',
      theirs: '42501',
      elsewhere: '42501',
      safety: '42501',
      reassign: '42501',
      hardDelete: 0,
    });
  });

  test('send-path rows and call feedback: only the member’s own, only in a conversation they are in', async () => {
    const seen = await asMember(b, async (tx) => ({
      clientIdElsewhere: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_client_ids (sender_id, client_msg_id, conversation_id, message_id)
        VALUES (${b}, ${randomUUID()}, ${otherThread.id}, ${otherThread.mine.id})`,
      ),
      clientIdAsOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_client_ids (sender_id, client_msg_id, conversation_id, message_id)
        VALUES (${a}, ${randomUUID()}, ${thread.id}, ${thread.mine.id})`,
      ),
      failureElsewhere: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_failures (conversation_id, sender_id, client_msg_id, reason)
        VALUES (${otherThread.id}, ${b}, ${randomUUID()}, 'other')`,
      ),
      failureAsOtherElsewhere: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_failures (conversation_id, sender_id, client_msg_id, reason)
        VALUES (${otherThread.id}, ${outsider}, ${randomUUID()}, 'other')`,
      ),
      failureNoConversation: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_failures (conversation_id, sender_id, client_msg_id, reason)
        VALUES (NULL, ${b}, ${randomUUID()}, 'no_connection')`,
      ),
      failureNoConversationAsOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO message_failures (conversation_id, sender_id, client_msg_id, reason)
        VALUES (NULL, ${a}, ${randomUUID()}, 'no_connection')`,
      ),
      feedbackAsOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO call_feedback (call_id, user_id, feeling) VALUES (${thread.callId}, ${a}, 'ok')`,
      ),
    }));
    expect(seen).toEqual({
      clientIdElsewhere: '42501',
      clientIdAsOther: '42501',
      failureElsewhere: '42501',
      failureAsOtherElsewhere: '42501',
      failureNoConversation: 'ok',
      failureNoConversationAsOther: '42501',
      feedbackAsOther: '42501',
    });
  });

  // Each clause of the member policies below holds on its own (review of #433).
  test('a Direct Spec request goes to the other member of its own conversation only', async () => {
    // A pair of its own: one live conversation per pair, and b and outsider already have one.
    const fresh = await newMember();
    const [low, high] = b < fresh ? [b, fresh] : [fresh, b];
    const [spec] = await worker<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id`;
    const seen = await asMember(b, async (tx) => ({
      toSomeoneOutsideThePair: await attempt(
        tx,
        (i) => i`
        INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note)
        VALUES (${spec!.id}, ${b}, ${a}, 'direct_spec', 'Synthetic')`,
      ),
      toSelf: await attempt(
        tx,
        (i) => i`
        INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note)
        VALUES (${spec!.id}, ${b}, ${b}, 'direct_spec', 'Synthetic')`,
      ),
      toTheOtherMember: await attempt(
        tx,
        (i) => i`
        INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note)
        VALUES (${spec!.id}, ${b}, ${fresh}, 'direct_spec', 'Synthetic')`,
      ),
    }));
    // Since migration 0089 (P-0452) no member insert remains: a request is written only by
    // send_direct_spec(), so even the insert this policy once admitted is refused.
    expect(seen).toEqual({
      toSomeoneOutsideThePair: '42501',
      toSelf: '42501',
      toTheOtherMember: '42501',
    });
  });

  test('a participant removes only their own reactions', async () => {
    // The fixture's one reaction in the thread is b's; a sees it and removes nothing.
    const seen = await asMember(a, async (tx) => ({
      visible: await count(
        tx,
        tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM message_reactions WHERE conversation_id = ${thread.id}`,
      ),
      removed: await count(
        tx,
        tx<{ n: number }[]>`
        WITH d AS (DELETE FROM message_reactions WHERE conversation_id = ${thread.id} RETURNING 1)
        SELECT count(*)::int AS n FROM d`,
      ),
    }));
    expect(seen).toEqual({ visible: 1, removed: 0 });
  });

  test('a participant who hid the thread reads none of its reactions or attachments', async () => {
    await worker`
      UPDATE conversation_participants SET hidden_at = now()
       WHERE conversation_id = ${thread.id} AND user_id = ${a}`;
    try {
      const seen = await asMember(a, (tx) => visible(tx, thread.id, thread.callId));
      expect(seen).toMatchObject({ messages: 0, reactions: 0, attachments: 0 });
    } finally {
      await worker`
        UPDATE conversation_participants SET hidden_at = NULL
         WHERE conversation_id = ${thread.id} AND user_id = ${a}`;
    }
  });

  test('attachments are read by the thread’s own participants only', async () => {
    const [outsiderSees, otherSees, aSees] = [
      await asMember(outsider, (tx) => visible(tx, thread.id, thread.callId)),
      await asMember(other, (tx) => visible(tx, thread.id, thread.callId)),
      await asMember(a, (tx) => visible(tx, thread.id, thread.callId)),
    ];
    // outsider and other are participants of a thread of their own, with an attachment of its own.
    // The policy's subquery reads conversation_participants under cp_member_read (own rows only),
    // so its own-participant clause and that policy say the same thing.
    expect([outsiderSees.attachments, otherSees.attachments, aSees.attachments]).toEqual([0, 0, 1]);
  });

  test('call feedback comes from the call’s caller or callee only', async () => {
    // A call in a and b's thread between a and outsider: b is a participant but was not on it.
    // The policy's subquery reads calls under their caller-or-callee read policy, which says the same.
    const [call] = await worker<{ id: string }[]>`
      INSERT INTO calls (conversation_id, caller_id, callee_id, kind, daily_room_name)
      VALUES (${thread.id}, ${a}, ${outsider}, 'audio', ${`test-p0442-${randomUUID()}`}) RETURNING id`;
    const seen = await asMember(b, (tx) =>
      attempt(
        tx,
        (i) =>
          i`INSERT INTO call_feedback (call_id, user_id, feeling) VALUES (${call!.id}, ${b}, 'ok')`,
      ),
    );
    expect(seen).toBe('42501');
  });

  test('v_likes_received: the target reads the likes aimed at them; the actor reads their own outgoing rows', async () => {
    const [actor, target] = [await newMember(), await newMember()];
    await worker`SELECT * FROM record_reaction(${actor}, ${target}, 'like', ${randomUUID()})`;
    const likesOf = (memberId: string) =>
      asMember(memberId, (tx) =>
        tx<{ user_id: string; from_user_id: string; kind: string }[]>`
          SELECT user_id, from_user_id, kind FROM v_likes_received
           WHERE ${actor} IN (user_id, from_user_id) OR ${target} IN (user_id, from_user_id)`.then(
          (rows) => [...rows],
        ),
      );
    const row = { user_id: target, from_user_id: actor, kind: 'like' };
    expect(await likesOf(target)).toEqual([row]);
    expect(await likesOf(actor)).toEqual([row]);
    expect(await likesOf(outsider)).toEqual([]);
    // A like back makes the pair mutual: the view drops the row for both (the reverse reaction is
    // readable to each of them as actor or target).
    await worker`SELECT * FROM record_reaction(${target}, ${actor}, 'like', ${randomUUID()})`;
    expect(await likesOf(target)).toEqual([]);
    expect(await likesOf(actor)).toEqual([]);
  });

  test('a messages partition is reached through the parent only', async () => {
    const [part] = await worker<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'messages'::regclass ORDER BY c.relname LIMIT 1`;
    const seen = await asMember(a, (tx) =>
      attempt(tx, (i) => i`SELECT count(*) FROM ${i(part!.name)}`),
    );
    expect(seen).toBe('42501');
  });

  test('the member views return the caller’s rows through the table policies', async () => {
    const [options] = await worker<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_class
       WHERE relname IN ('v_chat_list', 'v_fresh_matches', 'v_likes_received', 'v_unread_counts')
         AND reloptions @> ARRAY['security_invoker=true']`;
    expect(options?.n).toBe(4);
    const freshFor = (memberId: string) =>
      asMember(memberId, (tx) =>
        tx<
          { user_id: string }[]
        >`SELECT user_id FROM v_fresh_matches WHERE match_id = ${intro.matchId}`.then((rows) => [
          ...rows,
        ]),
      );
    const badgeOfB = (memberId: string) =>
      asMember(memberId, async (tx) => ({
        requests: (
          await tx<{ n: number }[]>`
          SELECT requests_pending::int AS n FROM v_unread_counts WHERE user_id = ${b}`
        )[0]?.n,
        likes: await count(
          tx,
          tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM v_likes_received WHERE user_id = ${b} AND kind = 'direct'`,
        ),
        chats: await count(
          tx,
          tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM v_chat_list WHERE conversation_id = ${thread.id}`,
        ),
      }));
    // The fresh-match row lists both members of the pair for a participant, none for an outsider.
    expect((await freshFor(a)).map((row) => row.user_id).sort()).toEqual([a, b].sort());
    expect(await freshFor(outsider)).toEqual([]);
    // b's pending Direct Spec request (sent by a) counts on b's badge and in b's likes; an
    // outsider reads none of it. b's thread is in b's chat list (no profile rows here: the name is
    // null), and in no one else's.
    expect(await badgeOfB(b)).toEqual({ requests: 1, likes: 1, chats: 1 });
    expect(await badgeOfB(outsider)).toEqual({ requests: 0, likes: 0, chats: 0 });
  });

  test('v_chat_list lists a participant’s thread with the other member’s profile', async () => {
    await worker`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${a}, 'Synth a', DATE '1995-01-01', 'man', 'women', 'long_term'),
             (${b}, 'Synth b', DATE '1995-01-01', 'man', 'women', 'long_term')`;
    try {
      const rowsOf = (memberId: string) =>
        asMember(memberId, (tx) =>
          tx<
            {
              user_id: string;
              other_user_id: string;
              other_nickname: string | null;
              other_main_photo_id: string | null;
              last_message_preview: string;
            }[]
          >`
            SELECT user_id, other_user_id, other_nickname, other_main_photo_id, last_message_preview
              FROM v_chat_list WHERE conversation_id = ${thread.id}`.then((rows) => [...rows]),
        );
      const listed = { user_id: a, other_user_id: b, last_message_preview: 'Synthetic preview' };
      expect(await rowsOf(a)).toEqual([
        { ...listed, other_nickname: 'Synth b', other_main_photo_id: null },
      ]);
      expect(await rowsOf(outsider)).toEqual([]);
      // b's profile hidden: the thread stays listed for a, with the name and photo null.
      await worker`UPDATE profiles SET is_hidden = true WHERE user_id = ${b}`;
      expect(await rowsOf(a)).toEqual([
        { ...listed, other_nickname: null, other_main_photo_id: null },
      ]);
    } finally {
      await worker`DELETE FROM profiles WHERE user_id IN (${a}, ${b})`;
    }
  });

  test('v_chat_list keeps its column set', async () => {
    const rows = await worker<{ name: string }[]>`
      SELECT attname AS name FROM pg_attribute
       WHERE attrelid = 'v_chat_list'::regclass AND attnum > 0 ORDER BY attnum`;
    expect(rows.map((row) => row.name)).toEqual([
      'user_id',
      'conversation_id',
      'kind',
      'state',
      'other_user_id',
      'other_nickname',
      'other_main_photo_id',
      'last_message_at',
      'last_message_preview',
      'unread_count',
      'holds_slot',
      'muted_until',
      'read_only_reason',
    ]);
  });
});

describe.skipIf(!ready)('0071 · decide_intro() reads the stored decision (GAP-MOD08-15)', () => {
  test('keep, then a repeat move_on: waiting, and the session is not moved on', async () => {
    const [x, y] = [await newMember(), await newMember()];
    const { sessionId, matchId } = await newIntro(x, y);
    const decide = (decision: string) =>
      api.begin(async (tx) => {
        await tx`SELECT set_config('app.user_id', ${x}, true)`;
        const [row] = await tx<{ o: string }[]>`
          SELECT decide_intro(${sessionId}, ${x}, ${decision}::intro_decision_t) AS o`;
        return row!.o;
      });
    expect(await decide('keep')).toBe('waiting');
    expect(await decide('move_on')).toBe('waiting');
    const [session] = await worker<{ status: string; outcome: string | null }[]>`
      SELECT status::text, outcome FROM intro_sessions WHERE id = ${sessionId}`;
    expect(session).toEqual({ status: 'waiting', outcome: null });
    const [match] = await worker<
      { status: string }[]
    >`SELECT status::text FROM matches WHERE id = ${matchId}`;
    expect(match?.status).toBe('active');
    const decisions = await worker<{ decision: string }[]>`
      SELECT decision::text FROM intro_decisions WHERE intro_session_id = ${sessionId}`;
    expect([...decisions]).toEqual([{ decision: 'keep' }]);
    const cooldowns = await worker<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pair_cooldowns WHERE user_id IN (${x}, ${y}) AND other_id IN (${x}, ${y})`;
    expect(cooldowns[0]?.n).toBe(0);
  });
});

describe.skipIf(!ready)('0071 · is_blocked_pair() checks its caller (GAP-MOD08-16)', () => {
  test('a member asks only about a pair they are in; the member login needs a member context', async () => {
    const seen = await asMember(a, async (tx) => ({
      own: await attempt(tx, (i) => i`SELECT is_blocked_pair(${a}, ${b})`),
      reversed: await attempt(tx, (i) => i`SELECT is_blocked_pair(${b}, ${a})`),
      foreign: await attempt(tx, (i) => i`SELECT is_blocked_pair(${outsider}, ${other})`),
    }));
    expect(seen).toEqual({ own: 'ok', reversed: 'ok', foreign: '42501' });
    const noContext = await api`SELECT is_blocked_pair(${a}, ${b})`.then(
      () => 'ok',
      (error: { code?: string }) => error.code,
    );
    expect(noContext).toBe('42501');
  });

  test('the worker and admin logins call it with no member context', async () => {
    const [w] = await worker<{ x: boolean }[]>`SELECT is_blocked_pair(${outsider}, ${other}) AS x`;
    const [ad] = await admin<{ x: boolean }[]>`SELECT is_blocked_pair(${outsider}, ${other}) AS x`;
    expect([w?.x, ad?.x]).toEqual([false, false]);
  });
});

describe.skipIf(!ready)('0071 · admin API reads named columns only (GAP-MOD08-17)', () => {
  const CLOSED = [
    ['messages', 'body'],
    ['intro_messages', 'body'],
    ['intro_messages', 'transcript'],
    ['dm_requests', 'note'],
    ['conversations', 'last_message_preview'],
  ] as const;

  test.each(CLOSED)('app_admin_api cannot select %s.%s (42501)', async (table, column) => {
    const error = await admin`SELECT ${admin(column)} FROM ${admin(table)} LIMIT 1`.then(
      () => null,
      (reason: { code?: string }) => reason.code,
    );
    expect(error).toBe('42501');
  });

  test('app_admin_api still selects the other columns, and the worker reads the text', async () => {
    const [conv] = await admin<{ id: string; state: string; message_count: number }[]>`
      SELECT id, state::text, message_count FROM conversations WHERE id = ${thread.id}`;
    expect(conv).toMatchObject({ id: thread.id, state: 'open' });
    const msgs = await admin<{ sender_id: string; deleted_at: Date | null }[]>`
      SELECT sender_id, deleted_at FROM messages WHERE conversation_id = ${thread.id}`;
    expect(msgs).toHaveLength(2);
    const [dm] = await admin<{ status: string }[]>`
      SELECT status::text FROM dm_requests WHERE conversation_id = ${thread.id}`;
    expect(dm?.status).toBe('pending');
    const [im] = await admin<{ kept: boolean }[]>`
      SELECT kept FROM intro_messages WHERE intro_session_id = ${intro.sessionId}`;
    expect(im?.kept).toBe(false);
    const [text] = await worker<{ body: string }[]>`
      SELECT body FROM messages WHERE id = ${thread.mine.id}`;
    expect(text?.body).toBe('Synthetic from a');
  });

  test('no messages partition grants app_api or app_admin_api anything; worker and backup keep theirs', async () => {
    const rows = await worker<
      { name: string; api: boolean; adm: boolean; wrk: boolean; bak: boolean }[]
    >`
      SELECT c.relname AS name,
             has_table_privilege('app_api', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS api,
             has_table_privilege('app_admin_api', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS adm,
             has_table_privilege('app_worker', c.oid, 'SELECT') AS wrk,
             has_table_privilege('app_backup', c.oid, 'SELECT') AS bak
        FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'messages'::regclass`;
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.filter((row) => row.api || row.adm || !row.wrk || !row.bak)).toEqual([]);
  });

  test('a partition made as partitions.ensure makes one is closed to the admin API too', async () => {
    // A far month no other suite uses; made by the worker through the definer function, as the
    // job does, read through the parent by the admin login, then dropped by the owner.
    const month = '2099-12-01';
    const name = 'messages_p209912';
    await withSharedTablesLock(async () => {
      try {
        const [made] = await worker<{ n: number }[]>`
          SELECT ensure_monthly_partitions('messages', ${month}::date, 1) AS n`;
        expect(made?.n).toBe(1);
        const [grants] = await worker<
          { adm: boolean; body: boolean; api: boolean; wrk: boolean; bak: boolean }[]
        >`
          SELECT has_table_privilege('app_admin_api', ${name}::regclass, 'SELECT') AS adm,
                 has_column_privilege('app_admin_api', ${name}::regclass, 'body', 'SELECT') AS body,
                 has_table_privilege('app_api', ${name}::regclass, 'SELECT') AS api,
                 has_table_privilege('app_worker', ${name}::regclass, 'SELECT') AS wrk,
                 has_table_privilege('app_backup', ${name}::regclass, 'SELECT') AS bak`;
        expect(grants).toEqual({ adm: false, body: false, api: false, wrk: true, bak: true });
        await worker`
          INSERT INTO messages (conversation_id, created_at, sender_id, body)
          VALUES (${thread.id}, ${'2099-12-15T00:00:00Z'}, ${a}, 'Synthetic far')`;
        const direct = await admin`SELECT body FROM ${admin(name)}`.then(
          () => 'ok',
          (error: { code?: string }) => error.code,
        );
        expect(direct).toBe('42501');
        const viaParent = await admin`
          SELECT body FROM messages WHERE created_at >= ${month}::timestamptz`.then(
          () => 'ok',
          (error: { code?: string }) => error.code,
        );
        expect(viaParent).toBe('42501');
        const [meta] = await admin<{ n: number }[]>`
          SELECT count(*)::int AS n FROM messages WHERE created_at >= ${month}::timestamptz AND sender_id = ${a}`;
        expect(meta?.n).toBe(1);
      } finally {
        // Detach first: the composite foreign keys of reactions and attachments reach the partition.
        await owner`DELETE FROM messages WHERE created_at >= ${month}::timestamptz`;
        if ((await owner`SELECT to_regclass(${name}) AS r`)[0]?.r) {
          await owner`ALTER TABLE messages DETACH PARTITION ${owner(name)}`;
          await owner`DROP TABLE ${owner(name)}`;
        }
      }
    });
  });
});
