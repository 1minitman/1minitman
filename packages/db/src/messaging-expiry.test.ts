import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import {
  claimExpiredIntroAnnouncement,
  endLiveIntro,
  expireDmRequest,
  expireIntroSession,
} from './messaging-expiry';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withWorkerTx } from './transactions';

// The intro and DM request expiry writes (MOD-08-WRK-01, -03; P-0440, P-0441; TRX-242;
// GAP-MOD08-05, GAP-MOD08-20). Every row is this run's own and removed after.

const workerUrl = process.env.WORKER_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!databaseReady || !workerUrl)('intro and request expiry writes', () => {
  let db: Database;
  let n = 0;

  beforeAll(() => {
    db = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await withSharedTablesLock(async () => {
      await db.db.execute(sql`DELETE FROM users WHERE email LIKE ${`mex.${run}.%`}`);
    }, workerUrl);
    await db.close();
  });

  const user = async () => {
    n += 1;
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`mex.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    return row!.id;
  };
  /** A pair (a < b), its match and intro session in `status`. */
  const intro = async (status: string, extra: { untimed?: boolean } = {}) => {
    const [x, y] = [await user(), await user()].sort();
    const [match] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${x}::uuid, ${y}::uuid, 'match', now() - interval '1 hour')
      RETURNING id::text AS id`);
    const started = status === 'live' || status === 'ended';
    const [session] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO intro_sessions (match_id, user_a, user_b, status, expires_at, a_opened_at,
                                  b_opened_at, started_at, ends_at, untimed)
      VALUES (${match!.id}::uuid, ${x}::uuid, ${y}::uuid, ${status}::intro_status_t,
              now() - interval '1 hour',
              ${started ? sql`now() - interval '5 minutes'` : sql`NULL`},
              ${started ? sql`now() - interval '5 minutes'` : sql`NULL`},
              ${started ? sql`now() - interval '2 minutes'` : sql`NULL`},
              ${started ? sql`now() - interval '1 minute'` : sql`NULL`},
              ${extra.untimed ?? false})
      RETURNING id::text AS id`);
    return { a: x!, b: y!, matchId: match!.id, sessionId: session!.id };
  };
  const conversationFor = async (a: string, b: string, kind: string, matchId: string | null) => {
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state)
      VALUES (${kind}::conversation_kind_t, ${a}::uuid, ${b}::uuid, ${matchId}::uuid,
              ${kind === 'match' ? 'open' : 'request'}::conversation_state_t)
      RETURNING id::text AS id`);
    return row!.id;
  };
  const state = async (sessionId: string) => {
    const [row] = await db.db.execute<Record<string, unknown>>(sql`
      SELECT s.status::text AS session, s.outcome, m.status::text AS match, m.ended_reason,
             m.ended_by::text AS ended_by, m.ended_at IS NOT NULL AS ended
        FROM intro_sessions s JOIN matches m ON m.id = s.match_id WHERE s.id = ${sessionId}::uuid`);
    return row!;
  };

  test('a waiting intro expires with its match, by the system; its conversation closes expired', async () => {
    const i = await intro('waiting');
    const conversation = await conversationFor(i.a, i.b, 'match', i.matchId);
    const out = await withWorkerTx(db, (tx) => expireIntroSession(tx, i.sessionId));
    expect(out).toEqual({
      sessionId: i.sessionId,
      matchId: i.matchId,
      userA: i.a,
      userB: i.b,
      conversationId: conversation,
    });
    expect(await state(i.sessionId)).toEqual({
      session: 'expired',
      outcome: 'expired',
      match: 'intro_expired',
      ended_reason: 'intro_expired',
      ended_by: null,
      ended: true,
    });
    const [c] = await db.db.execute<{ state: string; closed_reason: string }>(sql`
      SELECT state::text AS state, closed_reason FROM conversations WHERE id = ${conversation}::uuid`);
    expect(c).toEqual({ state: 'closed', closed_reason: 'expired' });
    // No cooldown, and a second call changes nothing.
    const [cool] = await db.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pair_cooldowns WHERE user_id IN (${i.a}::uuid, ${i.b}::uuid)`);
    expect(cool!.n).toBe(0);
    expect(await withWorkerTx(db, (tx) => expireIntroSession(tx, i.sessionId))).toBeNull();
  });

  test('TRX-256: an expiry records its announcement; an expiry from elsewhere is claimed once', async () => {
    const announced = async (id: string) => {
      const [row] = await db.db.execute<{ at: boolean }>(sql`
        SELECT decided_announced_at IS NOT NULL AS at FROM intro_sessions WHERE id = ${id}::uuid`);
      return row!.at;
    };
    const expired = await intro('waiting');
    await withWorkerTx(db, (tx) => expireIntroSession(tx, expired.sessionId));
    expect(await announced(expired.sessionId)).toBe(true);
    expect(
      await withWorkerTx(db, (tx) => claimExpiredIntroAnnouncement(tx, expired.sessionId)),
    ).toBeNull();
    // Expired elsewhere (0081): claimed once; a session not expired is never claimed.
    const elsewhere = await intro('waiting');
    await db.db.execute(sql`
      UPDATE intro_sessions SET status = 'expired', outcome = 'expired'
       WHERE id = ${elsewhere.sessionId}::uuid`);
    expect(
      await withWorkerTx(db, (tx) => claimExpiredIntroAnnouncement(tx, elsewhere.sessionId)),
    ).toEqual({
      sessionId: elsewhere.sessionId,
      matchId: elsewhere.matchId,
      userA: elsewhere.a,
      userB: elsewhere.b,
    });
    expect(await announced(elsewhere.sessionId)).toBe(true);
    expect(
      await withWorkerTx(db, (tx) => claimExpiredIntroAnnouncement(tx, elsewhere.sessionId)),
    ).toBeNull();
    const waiting = await intro('waiting');
    expect(
      await withWorkerTx(db, (tx) => claimExpiredIntroAnnouncement(tx, waiting.sessionId)),
    ).toBeNull();
    expect(await announced(waiting.sessionId)).toBe(false);
  });

  test('a match already ended, and a conversation already closed, keep their own end', async () => {
    const i = await intro('waiting');
    await db.db.execute(sql`
      UPDATE matches SET status = 'unmatched', ended_at = now(), ended_reason = 'unmatch',
             ended_by = ${i.a}::uuid
       WHERE id = ${i.matchId}::uuid`);
    const conversation = await conversationFor(i.a, i.b, 'match', i.matchId);
    await db.db.execute(sql`
      UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'unmatched'
       WHERE id = ${conversation}::uuid`);
    const out = await withWorkerTx(db, (tx) => expireIntroSession(tx, i.sessionId));
    expect(out?.conversationId).toBeNull();
    expect(await state(i.sessionId)).toMatchObject({
      session: 'expired',
      match: 'unmatched',
      ended_reason: 'unmatch',
      ended_by: i.a,
    });
    const [c] = await db.db.execute<{ closed_reason: string }>(sql`
      SELECT closed_reason FROM conversations WHERE id = ${conversation}::uuid`);
    expect(c!.closed_reason).toBe('unmatched');
  });

  test('an ended intro expires too (decision lapse); a live or decided one does not', async () => {
    const ended = await intro('ended');
    expect(
      (await withWorkerTx(db, (tx) => expireIntroSession(tx, ended.sessionId)))?.conversationId,
    ).toBeNull();
    expect((await state(ended.sessionId)).session).toBe('expired');
    for (const status of ['live', 'decided']) {
      const i = await intro(status);
      expect(await withWorkerTx(db, (tx) => expireIntroSession(tx, i.sessionId))).toBeNull();
      expect((await state(i.sessionId)).session).toBe(status);
    }
  });

  test('a live, timed intro ends with decide_by set once; untimed or not live is left alone', async () => {
    const i = await intro('live');
    const out = await withWorkerTx(db, (tx) => endLiveIntro(tx, i.sessionId, 24));
    expect(out).toMatchObject({
      sessionId: i.sessionId,
      matchId: i.matchId,
      userA: i.a,
      userB: i.b,
    });
    expect(Date.parse(out!.decideBy) - Date.parse(out!.endedAt)).toBe(24 * 3_600_000);
    expect((await state(i.sessionId)).session).toBe('ended');
    // decide_by already set is kept.
    const kept = await intro('live');
    await db.db.execute(sql`
      UPDATE intro_sessions SET decide_by = now() + interval '2 hours' WHERE id = ${kept.sessionId}::uuid`);
    const [before] = await db.db.execute<{ d: string }>(sql`
      SELECT decide_by::text AS d FROM intro_sessions WHERE id = ${kept.sessionId}::uuid`);
    await withWorkerTx(db, (tx) => endLiveIntro(tx, kept.sessionId, 24));
    const [after] = await db.db.execute<{ d: string }>(sql`
      SELECT decide_by::text AS d FROM intro_sessions WHERE id = ${kept.sessionId}::uuid`);
    expect(after!.d).toBe(before!.d);
    const untimed = await intro('live', { untimed: true });
    expect(await withWorkerTx(db, (tx) => endLiveIntro(tx, untimed.sessionId, 24))).toBeNull();
    expect(await withWorkerTx(db, (tx) => endLiveIntro(tx, i.sessionId, 24))).toBeNull();
  });

  test('a pending or filtered request expires and closes its conversation; an answered one does not', async () => {
    const make = async (status: string) => {
      const [x, y] = [await user(), await user()].sort();
      const conversation = await conversationFor(x!, y!, 'direct_spec', null);
      const [row] = await db.db.execute<{ id: string }>(sql`
        INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, status,
                                 responded_at, expires_at)
        VALUES (${conversation}::uuid, ${x}::uuid, ${y}::uuid, 'direct_spec', 'Hello there',
                ${status}::dm_status_t,
                ${['accepted', 'declined'].includes(status) ? sql`now()` : sql`NULL`},
                now() - interval '1 minute')
        RETURNING id::text AS id`);
      return { id: row!.id, conversation, sender: x!, recipient: y! };
    };
    for (const status of ['pending', 'filtered']) {
      const r = await make(status);
      expect(await withWorkerTx(db, (tx) => expireDmRequest(tx, r.id))).toEqual({
        requestId: r.id,
        conversationId: r.conversation,
        senderId: r.sender,
        recipientId: r.recipient,
        conversationClosed: true,
      });
      const [c] = await db.db.execute<{ state: string; closed_reason: string; status: string }>(sql`
        SELECT c.state::text AS state, c.closed_reason, d.status::text AS status
          FROM conversations c JOIN dm_requests d ON d.conversation_id = c.id WHERE d.id = ${r.id}::uuid`);
      expect(c).toEqual({ state: 'closed', closed_reason: 'expired', status: 'expired' });
    }
    // Conversation already closed: the request still expires.
    const closed = await make('pending');
    await db.db.execute(sql`
      UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'blocked'
       WHERE id = ${closed.conversation}::uuid`);
    expect(
      (await withWorkerTx(db, (tx) => expireDmRequest(tx, closed.id)))?.conversationClosed,
    ).toBe(false);
    // A conversation already open (a stale pending row) stays open.
    const open = await make('pending');
    await db.db.execute(
      sql`UPDATE conversations SET state = 'open' WHERE id = ${open.conversation}::uuid`,
    );
    expect((await withWorkerTx(db, (tx) => expireDmRequest(tx, open.id)))?.conversationClosed).toBe(
      false,
    );
    const [stillOpen] = await db.db.execute<{ state: string }>(sql`
      SELECT state::text AS state FROM conversations WHERE id = ${open.conversation}::uuid`);
    expect(stillOpen!.state).toBe('open');
    const accepted = await make('accepted');
    expect(await withWorkerTx(db, (tx) => expireDmRequest(tx, accepted.id))).toBeNull();
  });
});
