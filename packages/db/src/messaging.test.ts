import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import {
  decideIntro,
  isBlockedPair,
  MessagingGuardError,
  sendIntroMessage,
  type SendIntroMessageInput,
  unmatch,
} from './messaging';
import { matches, pairCooldowns } from './schema/discovery';
import { users } from './schema/identity';
import {
  conversationParticipants,
  conversations,
  introDecisions,
  introMessages,
  introSessions,
  messages,
} from './schema/messaging';
import { databaseReady, withSharedTablesLock } from './test-env';
import { type Tx, withMemberTx, withWorkerTx } from './transactions';

// MOD-08-DB-01 (MOD-08 plan §8.1, done-when): the row-level security of messages and
// conversation_participants as the member API (app_api, member context set), and decide_intro(),
// unmatch() and is_blocked_pair() through their typed wrappers (src/messaging.ts), on PostgreSQL
// 16. Fixtures and reads use the worker login, which bypasses row-level security. Every member
// is synthetic and made here; the rows are deleted again in afterAll (reaction_history has no
// foreign key, so it is deleted by hand).
const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

let member: Database;
let worker: Database;
const made: string[] = [];

const newMember = async (): Promise<string> => {
  const rows = await worker.db.execute<{ id: string }>(sql`
    INSERT INTO users (email, first_name, role, is_verified, verified_at)
    VALUES (${`mod08-db01-${randomUUID()}@example.test`}, 'Synthetic', 'ACTIVE', true, now())
    RETURNING id::text AS id`);
  const id = rows[0]!.id;
  made.push(id);
  return id;
};

/** The SQLSTATE of a failed statement, through Drizzle's wrapper. */
const codeOf = (error: unknown): string | undefined => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
};

/** 'ok', or the SQLSTATE `write` was refused with; in a savepoint, so the transaction goes on. */
const attempt = async (tx: Tx, write: (inner: Tx) => Promise<unknown>): Promise<string> => {
  try {
    await tx.transaction(async (inner) => {
      await write(inner);
    });
    return 'ok';
  } catch (error) {
    return codeOf(error) ?? 'unknown';
  }
};

class Rollback extends Error {}
/** Runs `fn` as the member, always rolled back; returns what `fn` returned. */
const asMemberRolledBack = async <T>(memberId: string, fn: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await withMemberTx(member, memberId, async (tx) => {
    value = await fn(tx);
    throw new Rollback();
  }).catch((error: unknown) => {
    if (!(error instanceof Rollback)) throw error;
  });
  return value as T;
};

/** A match of a and b with its intro session, made by record_reaction() as the worker. */
const newMatch = async (a: string, b: string) => {
  const react = (actor: string, target: string) =>
    worker.db.execute<{ match_id: string | null; session_id: string | null }>(sql`
      SELECT o_match_id::text AS match_id, o_intro_session_id::text AS session_id
        FROM record_reaction(${actor}::uuid, ${target}::uuid, 'like', ${randomUUID()}::uuid)`);
  await react(a, b);
  const [row] = await react(b, a);
  if (!row?.match_id || !row.session_id) throw new Error('no match was made');
  return { matchId: row.match_id, sessionId: row.session_id };
};

/** An open direct-spec conversation of a and b with both participant rows, made as the worker. */
const newConversation = async (a: string, b: string): Promise<string> => {
  const [low, high] = a < b ? [a, b] : [b, a];
  const [conversation] = await worker.db
    .insert(conversations)
    .values({ kind: 'direct_spec', userA: low, userB: high, state: 'open' })
    .returning({ id: conversations.id });
  await worker.db.insert(conversationParticipants).values([
    { conversationId: conversation!.id, userId: a },
    { conversationId: conversation!.id, userId: b },
  ]);
  return conversation!.id;
};

const decide = (sessionId: string, userId: string, decision: 'keep' | 'move_on') =>
  withMemberTx(member, userId, (tx) => decideIntro(tx, { sessionId, userId, decision }));

const cooldownsOf = async (a: string, b: string, reason: 'moved_on' | 'unmatched') =>
  worker.db
    .select({ userId: pairCooldowns.userId, until: pairCooldowns.until })
    .from(pairCooldowns)
    .where(
      and(
        inArray(pairCooldowns.userId, [a, b]),
        inArray(pairCooldowns.otherId, [a, b]),
        eq(pairCooldowns.reason, reason),
      ),
    );

const daysFromNow = (date: Date) => (date.getTime() - Date.now()) / 86_400_000;

beforeAll(() => {
  if (!ready) return;
  const options = { appEnv: 'staging', max: 1, applicationName: 'db-tests' } as const;
  member = createDatabase({ url: urls.api ?? '', surface: 'member', ...options });
  worker = createDatabase({ url: urls.worker ?? '', surface: 'worker', ...options });
});

afterAll(async () => {
  if (ready && made.length > 0) {
    const ids = sql.join(
      made.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    await worker.db.execute(
      sql`DELETE FROM reaction_history WHERE actor_id IN (${ids}) OR target_id IN (${ids})`,
    );
    // Deleting users cascades into partitioned tables: wait for partition DDL of other suites.
    await withSharedTablesLock(async () => {
      await worker.db.delete(users).where(inArray(users.id, made));
    });
  }
  if (ready) await Promise.all([member.close(), worker.close()]);
}, 120_000);

describe.skipIf(!ready)(
  'row-level security on messages and conversation_participants as app_api',
  () => {
    let a: string;
    let b: string;
    let outsider: string;
    let thread: string;
    let otherThread: string;

    beforeAll(async () => {
      [a, b, outsider] = [await newMember(), await newMember(), await newMember()];
      thread = await newConversation(a, b);
      otherThread = await newConversation(b, outsider);
      // One statement gives every row the same created_at; the thread is read in created_at order,
      // so the two rows take distinct times or their order would be a coin toss.
      const at = Date.now();
      await worker.db.insert(messages).values([
        {
          conversationId: thread,
          senderId: a,
          body: 'Synthetic one',
          createdAt: new Date(at - 2000).toISOString(),
        },
        {
          conversationId: thread,
          senderId: b,
          body: 'Synthetic two',
          createdAt: new Date(at - 1000).toISOString(),
        },
        { conversationId: otherThread, senderId: outsider, body: 'Synthetic other' },
      ]);
    });

    const threadOf = (tx: Tx, conversationId: string) =>
      tx
        .select({ body: messages.body })
        .from(messages)
        .where(eq(messages.conversationId, conversationId))
        .orderBy(messages.createdAt);

    test('messages_read: a participant reads their thread; an outsider reads no row of it', async () => {
      const seen = await withMemberTx(member, a, async (tx) => ({
        own: await threadOf(tx, thread),
        other: await threadOf(tx, otherThread),
        all: await tx.select({ id: messages.id }).from(messages),
      }));
      expect(seen.own.map((row) => row.body)).toEqual(['Synthetic one', 'Synthetic two']);
      expect(seen.other).toEqual([]);
      expect(seen.all).toHaveLength(2);
      const outsiderSees = await withMemberTx(member, outsider, (tx) => threadOf(tx, thread));
      expect(outsiderSees).toEqual([]);
    });

    test('messages_read: a participant whose row is hidden reads nothing of that thread', async () => {
      // hidden_at is set by the block and unmatch flows, not by the member (migration 0074).
      const own = and(
        eq(conversationParticipants.conversationId, thread),
        eq(conversationParticipants.userId, a),
      );
      await worker.db.update(conversationParticipants).set({ hiddenAt: new Date() }).where(own);
      try {
        expect(await withMemberTx(member, a, (tx) => threadOf(tx, thread))).toEqual([]);
      } finally {
        await worker.db.update(conversationParticipants).set({ hiddenAt: null }).where(own);
      }
    });

    test('messages_send: a participant sends as themselves; an outsider and an impersonation are refused (42501)', async () => {
      // The member API names its insert columns: a Drizzle insert() lists every column (DEFAULT
      // for those not given), and the member column grant on messages refuses that (migration
      // 0074), so these inserts are written in SQL.
      const send = (inner: Tx, conversationId: string, senderId: string | null) =>
        inner.execute(sql`
          INSERT INTO messages (conversation_id, sender_id, body)
          VALUES (${conversationId}::uuid, ${senderId}::uuid, 'Synthetic')`);
      const seen = await asMemberRolledBack(a, async (tx) => ({
        own: await attempt(tx, (inner) => send(inner, thread, a)),
        asOther: await attempt(tx, (inner) => send(inner, thread, b)),
        notMine: await attempt(tx, (inner) => send(inner, otherThread, a)),
        noSender: await attempt(tx, (inner) => send(inner, thread, null)),
        drizzleInsert: await attempt(tx, (inner) =>
          inner.insert(messages).values({ conversationId: thread, senderId: a, body: 'Synthetic' }),
        ),
      }));
      expect(seen).toEqual({
        own: 'ok',
        asOther: '42501',
        notMine: '42501',
        noSender: '42501',
        drizzleInsert: '42501',
      });
      const outsiderSends = await asMemberRolledBack(outsider, (tx) =>
        attempt(tx, (inner) => send(inner, thread, outsider)),
      );
      expect(outsiderSends).toBe('42501');
    });

    test('cp_member_read and cp_member_update: a member sees and changes only their own participant rows', async () => {
      const seen = await asMemberRolledBack(a, async (tx) => ({
        rows: await tx
          .select({
            conversationId: conversationParticipants.conversationId,
            userId: conversationParticipants.userId,
          })
          .from(conversationParticipants),
        changedOther: await tx
          .update(conversationParticipants)
          .set({ mutedUntil: new Date() })
          .where(eq(conversationParticipants.userId, b))
          .returning({ userId: conversationParticipants.userId }),
        changedOwn: await tx
          .update(conversationParticipants)
          .set({ mutedUntil: new Date() })
          .where(eq(conversationParticipants.conversationId, thread))
          .returning({ userId: conversationParticipants.userId }),
        writeAsOther: await attempt(tx, (inner) =>
          inner
            .insert(conversationParticipants)
            .values({ conversationId: otherThread, userId: outsider }),
        ),
      }));
      expect(seen.rows).toEqual([{ conversationId: thread, userId: a }]);
      expect(seen.changedOther).toEqual([]);
      expect(seen.changedOwn).toEqual([{ userId: a }]);
      expect(seen.writeAsOther).toBe('42501');
      const bSees = await withMemberTx(member, b, (tx) =>
        tx.select({ userId: conversationParticipants.userId }).from(conversationParticipants),
      );
      expect(bSees).toEqual([{ userId: b }, { userId: b }]);
    });
  },
);

describe.skipIf(!ready)('decide_intro() through decideIntro', () => {
  test('keep then keep: waiting, then both_keep with the conversation, both rows and the intro kept', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { matchId, sessionId } = await newMatch(a, b);
    await worker.db.insert(introMessages).values([
      { introSessionId: sessionId, senderId: a, kind: 'text', body: 'Synthetic hello' },
      { introSessionId: sessionId, senderId: b, kind: 'text', body: 'Synthetic hi' },
    ]);
    expect(await decide(sessionId, a, 'keep')).toEqual({ ok: true, outcome: 'waiting' });
    // A repeated decision is ignored (never an update): still waiting, one row.
    expect(await decide(sessionId, a, 'keep')).toEqual({ ok: true, outcome: 'waiting' });
    expect(await decide(sessionId, b, 'keep')).toEqual({ ok: true, outcome: 'both_keep' });

    const [session] = await worker.db
      .select()
      .from(introSessions)
      .where(eq(introSessions.id, sessionId));
    expect(session).toMatchObject({ status: 'decided', outcome: 'both_keep' });
    expect(session?.decidedAt).toBeInstanceOf(Date);
    const [conversation] = await worker.db
      .select()
      .from(conversations)
      .where(eq(conversations.matchId, matchId));
    expect(conversation).toMatchObject({
      kind: 'match',
      state: 'open',
      openedVia: 'both_keep',
      introSessionId: sessionId,
    });
    const participants = await worker.db
      .select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .where(eq(conversationParticipants.conversationId, conversation!.id));
    expect(participants.map((row) => row.userId).sort()).toEqual([a, b].sort());
    const kept = await worker.db
      .select({ kept: introMessages.kept })
      .from(introMessages)
      .where(eq(introMessages.introSessionId, sessionId));
    expect(kept).toEqual([{ kept: true }, { kept: true }]);
    // Settled: a later call returns the stored outcome and writes nothing.
    expect(await decide(sessionId, a, 'move_on')).toEqual({ ok: true, outcome: 'both_keep' });
  });

  test('move on: moved_on, the match ends and both pair cooldowns are written', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { matchId, sessionId } = await newMatch(a, b);
    expect(await decide(sessionId, b, 'move_on')).toEqual({ ok: true, outcome: 'moved_on' });
    const [match] = await worker.db.select().from(matches).where(eq(matches.id, matchId));
    expect(match).toMatchObject({ status: 'moved_on', endedReason: 'moved_on', endedBy: b });
    const cooldowns = await cooldownsOf(a, b, 'moved_on');
    expect(cooldowns.map((row) => row.userId).sort()).toEqual([a, b].sort());
    // discovery.pass_memory_days = 30 (seed).
    for (const row of cooldowns) expect(daysFromNow(row.until)).toBeCloseTo(30, 1);
    const none = await worker.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.matchId, matchId));
    expect(none).toEqual([]);
  });

  test('MOD-08 rule 5: a recorded decision cannot be changed in place: trg_intro_decisions_final (42501)', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { sessionId } = await newMatch(a, b);
    await decide(sessionId, a, 'keep');
    const refused = await withWorkerTx(worker, (tx) =>
      attempt(tx, (inner) =>
        inner
          .update(introDecisions)
          .set({ decision: 'move_on' })
          .where(eq(introDecisions.introSessionId, sessionId)),
      ),
    );
    expect(refused).toBe('42501');
    const rows = await worker.db
      .select({ decision: introDecisions.decision })
      .from(introDecisions)
      .where(eq(introDecisions.introSessionId, sessionId));
    expect(rows).toEqual([{ decision: 'keep' }]);
  });

  // Only the three known refusals are answered; anything else reaches the caller (review of #431).
  test('any other failure propagates: another SQLSTATE, a plain error', async () => {
    const a = await newMember();
    // 22P02: not a uuid, raised before either function body runs.
    for (const call of [
      (tx: Tx) => decideIntro(tx, { sessionId: 'not-a-uuid', userId: a, decision: 'keep' }),
      (tx: Tx) => unmatch(tx, { matchId: 'not-a-uuid', userId: a }),
    ]) {
      const failure = await withMemberTx(member, a, call).catch((error: unknown) => error);
      expect(failure).not.toBeInstanceOf(MessagingGuardError);
      expect((failure as { cause?: { code?: string } }).cause?.code).toBe('22P02');
    }
    const plain = new Error('connection lost');
    const broken = { transaction: () => Promise.reject(plain) } as unknown as Tx;
    expect(
      await decideIntro(broken, { sessionId: randomUUID(), userId: a, decision: 'keep' }).catch(
        (error: unknown) => error,
      ),
    ).toBe(plain);
    expect(
      await unmatch(broken, { matchId: randomUUID(), userId: a }).catch((error: unknown) => error),
    ).toBe(plain);
  });

  test('an outsider or an unknown session is refused; the actor guard throws', async () => {
    const [a, b, c] = [await newMember(), await newMember(), await newMember()];
    const { sessionId } = await newMatch(a, b);
    expect(await decide(sessionId, c, 'keep')).toEqual({ ok: false, refusal: 'not_participant' });
    expect(await decide(randomUUID(), a, 'keep')).toEqual({
      ok: false,
      refusal: 'not_participant',
    });
    const mismatch = await withMemberTx(member, a, (tx) =>
      decideIntro(tx, { sessionId, userId: b, decision: 'keep' }),
    ).catch((error: unknown) => error);
    expect(mismatch).toBeInstanceOf(MessagingGuardError);
    expect(mismatch).toMatchObject({ reason: 'actor_mismatch', cause: expect.anything() });
    const noContext = await member.db
      .transaction((tx) => decideIntro(tx, { sessionId, userId: a, decision: 'keep' }))
      .catch((error: unknown) => error);
    expect(noContext).toMatchObject({ reason: 'member_context_required' });
    // Nothing was recorded, and a refusal leaves the caller's transaction usable.
    const after = await withMemberTx(member, c, async (tx) => {
      const refused = await decideIntro(tx, { sessionId, userId: c, decision: 'keep' });
      const rows = await tx.execute<{ one: number }>(sql`SELECT 1 AS one`);
      return { refused: refused.ok, one: rows[0]?.one };
    });
    expect(after).toEqual({ refused: false, one: 1 });
    const decisions = await worker.db
      .select()
      .from(introDecisions)
      .where(eq(introDecisions.introSessionId, sessionId));
    expect(decisions).toEqual([]);
  });

  test('a settled session returns its stored outcome, whatever it is, and writes nothing', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { sessionId } = await newMatch(a, b);
    expect(await decide(sessionId, a, 'move_on')).toEqual({ ok: true, outcome: 'moved_on' });
    // A repeat after moved_on, by either member and with either decision.
    expect(await decide(sessionId, b, 'keep')).toEqual({ ok: true, outcome: 'moved_on' });
    expect(await decide(sessionId, a, 'move_on')).toEqual({ ok: true, outcome: 'moved_on' });
    const recorded = await worker.db
      .select({ userId: introDecisions.userId })
      .from(introDecisions)
      .where(eq(introDecisions.introSessionId, sessionId));
    expect(recorded).toEqual([{ userId: a }]);

    // Other stored outcomes come back as they are: skipped_to_chat, expired, and null for an
    // expired session with no outcome recorded. The wrapper adds no status or decide_by check.
    const settle = (status: 'decided' | 'expired', outcome: 'skipped_to_chat' | 'expired' | null) =>
      worker.db
        .update(introSessions)
        .set({ status, outcome })
        .where(eq(introSessions.id, sessionId));
    await settle('decided', 'skipped_to_chat');
    expect(await decide(sessionId, b, 'keep')).toEqual({ ok: true, outcome: 'skipped_to_chat' });
    await settle('expired', 'expired');
    expect(await decide(sessionId, b, 'keep')).toEqual({ ok: true, outcome: 'expired' });
    await settle('expired', null);
    expect(await decide(sessionId, b, 'keep')).toEqual({ ok: true, outcome: null });
    expect(
      await worker.db
        .select({ userId: introDecisions.userId })
        .from(introDecisions)
        .where(eq(introDecisions.introSessionId, sessionId)),
    ).toEqual([{ userId: a }]);
  });

  test('the worker decides with no member context', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { sessionId } = await newMatch(a, b);
    const outcome = await withWorkerTx(worker, (tx) =>
      decideIntro(tx, { sessionId, userId: a, decision: 'move_on' }),
    );
    expect(outcome).toEqual({ ok: true, outcome: 'moved_on' });
  });
});

describe.skipIf(!ready)('send_intro_message() through sendIntroMessage', () => {
  /** A match of a and b whose intro is live: both present, as the presence flow makes it. */
  const newLiveIntro = async (a: string, b: string) => {
    const { sessionId } = await newMatch(a, b);
    await worker.db.execute(sql`
      UPDATE intro_sessions
         SET a_opened_at = now(), b_opened_at = now(), started_at = now(),
             ends_at = now() + make_interval(secs => duration_s), status = 'live'
       WHERE id = ${sessionId}::uuid`);
    return sessionId;
  };
  const newMedia = async (userId: string, kind: 'voice_intro' | 'chat_image') => {
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms)
      VALUES (${userId}::uuid, ${kind}::media_kind_t, ${`test/mod08/${randomUUID()}`}, 'audio/ogg', 10, 1000)
      RETURNING id::text AS id`);
    return row!.id;
  };
  const text = (sessionId: string, senderId: string): SendIntroMessageInput => ({
    sessionId,
    senderId,
    kind: 'text',
    body: 'Synthetic hello',
    mediaId: null,
    durationMs: null,
    safetyVerdict: 'clean',
  });
  const send = (memberId: string, input: SendIntroMessageInput) =>
    withMemberTx(member, memberId, (tx) => sendIntroMessage(tx, input));

  test('a text and a warned voice note are stored, with the server columns set', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const sessionId = await newLiveIntro(a, b);
    const sent = await send(a, text(sessionId, a));
    expect(sent).toMatchObject({
      ok: true,
      message: {
        introSessionId: sessionId,
        senderId: a,
        kind: 'text',
        body: 'Synthetic hello',
        mediaId: null,
        durationMs: null,
        transcript: null,
        safetyVerdict: 'clean',
        kept: false,
      },
    });
    if (!sent.ok) throw new Error('not sent');
    expect(sent.message.createdAt).toBeInstanceOf(Date);
    expect(daysFromNow(sent.message.deleteAfter)).toBeCloseTo(30, 0);
    const media = await newMedia(b, 'voice_intro');
    const voice = await send(b, {
      ...text(sessionId, b),
      kind: 'voice',
      body: null,
      mediaId: media,
      durationMs: 1500,
      safetyVerdict: 'warned',
    });
    expect(voice).toMatchObject({
      ok: true,
      message: { kind: 'voice', mediaId: media, durationMs: 1500, safetyVerdict: 'warned' },
    });
    const stored = await worker.db
      .select({ senderId: introMessages.senderId })
      .from(introMessages)
      .where(eq(introMessages.introSessionId, sessionId));
    expect(stored).toHaveLength(2);
  });

  test('typed refusals: already sent, not live, media not owned, not a participant', async () => {
    const [a, b, c] = [await newMember(), await newMember(), await newMember()];
    const live = await newLiveIntro(a, b);
    const { sessionId: waiting } = await newMatch(a, c);
    const othersMedia = await newMedia(b, 'voice_intro');
    const ownImage = await newMedia(a, 'chat_image');
    const voiceWith = (mediaId: string): SendIntroMessageInput => ({
      ...text(live, a),
      kind: 'voice',
      body: null,
      mediaId,
      durationMs: 1000,
    });
    expect(await send(a, voiceWith(othersMedia))).toEqual({
      ok: false,
      refusal: 'media_not_owned',
    });
    expect(await send(a, voiceWith(ownImage))).toEqual({ ok: false, refusal: 'media_not_owned' });
    expect(await send(a, text(waiting, a))).toEqual({ ok: false, refusal: 'not_live' });
    expect(await send(c, text(live, c))).toEqual({ ok: false, refusal: 'not_participant' });
    expect(await send(a, text(randomUUID(), a))).toEqual({
      ok: false,
      refusal: 'not_participant',
    });
    // One message per sender per intro; the refusal leaves the caller's transaction usable.
    const twice = await withMemberTx(member, a, async (tx) => {
      const first = await sendIntroMessage(tx, text(live, a));
      const second = await sendIntroMessage(tx, text(live, a));
      const rows = await tx.execute<{ one: number }>(sql`SELECT 1 AS one`);
      return { first: first.ok, second, one: rows[0]?.one };
    });
    expect(twice).toEqual({ first: true, second: { ok: false, refusal: 'already_sent' }, one: 1 });
  });

  test('the actor guard throws; a verdict outside clean and warned, and any other failure, propagate', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const sessionId = await newLiveIntro(a, b);
    const mismatch = await send(a, text(sessionId, b)).catch((error: unknown) => error);
    expect(mismatch).toBeInstanceOf(MessagingGuardError);
    expect(mismatch).toMatchObject({ reason: 'actor_mismatch' });
    const noContext = await member.db
      .transaction((tx) => sendIntroMessage(tx, text(sessionId, a)))
      .catch((error: unknown) => error);
    expect(noContext).toMatchObject({ reason: 'member_context_required' });
    const blocked = await send(a, {
      ...text(sessionId, a),
      safetyVerdict: 'blocked' as SendIntroMessageInput['safetyVerdict'],
    }).catch((error: unknown) => error);
    expect(blocked).not.toBeInstanceOf(MessagingGuardError);
    expect((blocked as { cause?: { code?: string } }).cause?.code).toBe('22023');
    const plain = new Error('connection lost');
    const broken = { transaction: () => Promise.reject(plain) } as unknown as Tx;
    expect(
      await sendIntroMessage(broken, text(sessionId, a)).catch((error: unknown) => error),
    ).toBe(plain);
  });

  test('the worker sends with no member context', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const sessionId = await newLiveIntro(a, b);
    const sent = await withWorkerTx(worker, (tx) => sendIntroMessage(tx, text(sessionId, b)));
    expect(sent).toMatchObject({ ok: true, message: { senderId: b } });
  });
});

describe.skipIf(!ready)('unmatch() through unmatch', () => {
  test('closes the match and its conversation and writes the unmatched cooldown both ways', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { matchId, sessionId } = await newMatch(a, b);
    await decide(sessionId, a, 'keep');
    await decide(sessionId, b, 'keep');
    expect(await withMemberTx(member, b, (tx) => unmatch(tx, { matchId, userId: b }))).toEqual({
      ok: true,
    });

    const [match] = await worker.db.select().from(matches).where(eq(matches.id, matchId));
    expect(match).toMatchObject({ status: 'unmatched', endedReason: 'unmatch', endedBy: b });
    const [conversation] = await worker.db
      .select()
      .from(conversations)
      .where(eq(conversations.matchId, matchId));
    expect(conversation).toMatchObject({ state: 'closed', closedReason: 'unmatched' });
    expect(conversation?.closedAt).toBeInstanceOf(Date);
    const cooldowns = await cooldownsOf(a, b, 'unmatched');
    expect(cooldowns.map((row) => row.userId).sort()).toEqual([a, b].sort());
    // unmatch.cooldown_days = 30 (seed).
    for (const row of cooldowns) expect(daysFromNow(row.until)).toBeCloseTo(30, 1);

    // No longer active: a second unmatch returns quietly and changes nothing.
    expect(await withMemberTx(member, a, (tx) => unmatch(tx, { matchId, userId: a }))).toEqual({
      ok: true,
    });
    const [again] = await worker.db.select().from(matches).where(eq(matches.id, matchId));
    expect(again).toMatchObject({ endedBy: b, endedAt: match!.endedAt });
  });

  test('an outsider or an unknown match is refused; the actor guard throws', async () => {
    const [a, b, c] = [await newMember(), await newMember(), await newMember()];
    const { matchId } = await newMatch(a, b);
    expect(await withMemberTx(member, c, (tx) => unmatch(tx, { matchId, userId: c }))).toEqual({
      ok: false,
      refusal: 'not_participant',
    });
    expect(
      await withMemberTx(member, a, (tx) => unmatch(tx, { matchId: randomUUID(), userId: a })),
    ).toEqual({ ok: false, refusal: 'not_participant' });
    const mismatch = await withMemberTx(member, a, (tx) =>
      unmatch(tx, { matchId, userId: b }),
    ).catch((error: unknown) => error);
    expect(mismatch).toBeInstanceOf(MessagingGuardError);
    expect(mismatch).toMatchObject({ reason: 'actor_mismatch' });
    const [match] = await worker.db.select().from(matches).where(eq(matches.id, matchId));
    expect(match?.status).toBe('active');
  });
});

describe.skipIf(!ready)('is_blocked_pair() through isBlockedPair', () => {
  test('true either way round while a block is active; false for another pair and after unblock', async () => {
    const [a, b, c] = [await newMember(), await newMember(), await newMember()];
    await worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${b}::uuid, ${a}::uuid, 'chat_actions')`);
    // As the member who was blocked: the definer function sees a block placed by the other.
    const seen = await withMemberTx(member, a, async (tx) => ({
      ab: await isBlockedPair(tx, a, b),
      ba: await isBlockedPair(tx, b, a),
      ac: await isBlockedPair(tx, a, c),
    }));
    expect(seen).toEqual({ ab: true, ba: true, ac: false });
    // The caller check (migration 0071, TRX-243): a member asks only about a pair they are in.
    const foreign = await withMemberTx(member, c, (tx) => isBlockedPair(tx, a, b)).catch(
      (error: unknown) => error,
    );
    expect(foreign).toBeInstanceOf(MessagingGuardError);
    expect(foreign).toMatchObject({ reason: 'actor_mismatch' });
    const noContext = await member.db
      .transaction((tx) => isBlockedPair(tx, a, b))
      .catch((error: unknown) => error);
    expect(noContext).toMatchObject({ reason: 'member_context_required' });
    await worker.db.execute(sql`
      UPDATE blocks SET unblocked_at = now(), unblock_via = 'blocked_list' WHERE blocker_id = ${b}::uuid AND blocked_id = ${a}::uuid`);
    expect(await withWorkerTx(worker, (tx) => isBlockedPair(tx, a, b))).toBe(false);
  });
});

describe.skipIf(!ready)('sensitive content: only the worker and backup roles read it', () => {
  // The member words of MOD-08. The worker (purge) and backup (dump) roles read them by design;
  // the admin API reads the other columns of these tables by name (roles.sql, TRX-243, P-0442).
  const COLUMNS = [
    ['messages', 'body'],
    ['intro_messages', 'body'],
    ['intro_messages', 'transcript'],
    ['dm_requests', 'note'],
  ] as const;

  test.each(['app_readonly', 'app_queue'])(
    '%s cannot select messages.body, intro_messages.body, intro_messages.transcript or dm_requests.note',
    async (role) => {
      const seen: Record<string, boolean> = {};
      for (const [table, column] of COLUMNS) {
        const [row] = await worker.db.execute<{ allowed: boolean }>(sql`
          SELECT has_column_privilege(${role}, ${table}, ${column}, 'SELECT') AS allowed`);
        seen[`${table}.${column}`] = row!.allowed;
      }
      expect(seen).toEqual({
        'messages.body': false,
        'intro_messages.body': false,
        'intro_messages.transcript': false,
        'dm_requests.note': false,
      });
    },
  );

  test('app_admin_api reads every column of the four tables but the member-written text', async () => {
    const rows = await worker.db.execute<{ table: string; column: string; allowed: boolean }>(sql`
      SELECT c.relname AS table, a.attname AS column,
             has_column_privilege('app_admin_api', c.oid, a.attname, 'SELECT') AS allowed
        FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
       WHERE c.relname IN ('messages', 'intro_messages', 'dm_requests', 'conversations')
         AND c.relnamespace = 'public'::regnamespace AND a.attnum > 0 AND NOT a.attisdropped`);
    const closed = rows
      .filter((row) => !row.allowed)
      .map((row) => `${row.table}.${row.column}`)
      .sort();
    expect(closed).toEqual([
      'conversations.last_message_preview',
      'dm_requests.note',
      'intro_messages.body',
      'intro_messages.transcript',
      'messages.body',
    ]);
    expect(rows.length).toBeGreaterThan(40);
  });

  test('message_failures keeps no body, only body_hash', async () => {
    const rows = await worker.db.execute<{ name: string }>(sql`
      SELECT attname AS name FROM pg_attribute
       WHERE attrelid = 'message_failures'::regclass AND attnum > 0 AND NOT attisdropped`);
    const names = rows.map((row) => row.name);
    expect(names).toContain('body_hash');
    expect(names.filter((name) => /body|note|text|transcript|preview/.test(name))).toEqual([
      'body_hash',
    ]);
  });
});
