import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0085_intro_skip.sql (MOD-08-API-04, P-0448, TRX-258): `skip_intro()` on the
// member login, each rule on its own, without the API's own checks in front of it. Every call runs
// in a transaction that is rolled back; the synthetic members are removed after.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, api: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const api = postgres(urls.api ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
let n = 0;

class Rollback extends Error {}

type After = {
  outcome: string;
  conversation: string | null;
  status: string;
  intro_outcome: string | null;
  skipped_by: string | null;
  opened_via: string | null;
  slots: string[];
  kept: boolean | null;
};

/**
 * Calls skip_intro() as the member `as` for `user` with `limit`, then reads what it wrote, all in
 * one transaction that is rolled back. Answers the result, or the SQLSTATE and message.
 */
const skip = async (
  as: string | null,
  user: string,
  session: string,
  limit: number | null,
): Promise<{ after?: After; error?: string }> => {
  let out: { after?: After; error?: string } = {};
  try {
    await api.begin(async (tx) => {
      if (as) await tx`SELECT set_config('app.user_id', ${as}, true)`;
      const [result] = await tx<{ outcome: string; conversation: string | null }[]>`
        SELECT outcome, conversation_id::text AS conversation
          FROM skip_intro(${session}::uuid, ${user}::uuid, ${limit}::int)`;
      out = { after: { ...result!, ...(await readBack(tx, session)) } };
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) {
      const e = error as { code?: string; message?: string };
      out = { error: `${e.code} ${e.message}` };
    }
  }
  return out;
};

/** What the skip wrote, read inside the member's transaction (participant-scoped reads). */
const readBack = async (tx: postgres.TransactionSql, session: string) => {
  const [row] = await tx<Omit<After, 'outcome' | 'conversation'>[]>`
    SELECT s.status::text AS status, s.outcome AS intro_outcome, s.skipped_by::text AS skipped_by,
           c.opened_via,
           COALESCE((SELECT array_agg(cp.user_id::text ORDER BY cp.user_id) FROM conversation_participants cp
                      WHERE cp.conversation_id = c.id AND cp.holds_slot), '{}') AS slots,
           (SELECT bool_and(m.kept) FROM intro_messages m WHERE m.intro_session_id = s.id) AS kept
      FROM intro_sessions s LEFT JOIN conversations c ON c.intro_session_id = s.id
     WHERE s.id = ${session}::uuid`;
  return row!;
};

const user = async () => {
  n += 1;
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO users (email, first_name, last_name, status, onboarding_step)
    VALUES (${`sk.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
    RETURNING id::text AS id`;
  return row!.id;
};

/** A pair, its active match and an intro session, with the given columns. */
const intro = async (
  extra: { status?: string; expiresIn?: string; decideBy?: string; message?: boolean } = {},
) => {
  const [a, b] = [await user(), await user()].sort() as [string, string];
  const [match] = await owner<{ id: string }[]>`
    INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
    VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day') RETURNING id::text AS id`;
  const live = extra.status === 'live';
  const [session] = await owner<{ id: string }[]>`
    INSERT INTO intro_sessions (match_id, user_a, user_b, status, expires_at, a_opened_at, b_opened_at,
                                started_at, ends_at, decide_by, outcome, decided_at)
    VALUES (${match!.id}::uuid, ${a}::uuid, ${b}::uuid, ${extra.status ?? 'waiting'}::intro_status_t,
            now() + ${extra.expiresIn ?? '1 day'}::interval,
            ${live ? owner`now() - interval '1 minute'` : null},
            ${live ? owner`now() - interval '1 minute'` : null},
            ${live ? owner`now() - interval '10 seconds'` : null},
            ${live ? owner`now() + interval '50 seconds'` : null},
            ${extra.decideBy ?? null}::timestamptz,
            ${extra.status === 'decided' ? 'moved_on' : extra.status === 'expired' ? 'expired' : null},
            ${extra.status === 'decided' ? owner`now()` : null})
    RETURNING id::text AS id`;
  if (extra.message) {
    await owner`
      INSERT INTO intro_messages (intro_session_id, sender_id, kind, body)
      VALUES (${session!.id}::uuid, ${a}::uuid, 'text', 'Hello')`;
  }
  return { a, b, matchId: match!.id, id: session!.id };
};

/** An open conversation in which `member` holds a slot, with a fresh partner. */
const heldSlot = async (member: string) => {
  const other = await user();
  const [x, y] = [member, other].sort() as [string, string];
  const [conv] = await owner<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state) VALUES ('direct_spec', ${x}::uuid, ${y}::uuid, 'open')
    RETURNING id::text AS id`;
  await owner`
    INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
    VALUES (${conv!.id}::uuid, ${member}::uuid, true, now()), (${conv!.id}::uuid, ${other}::uuid, false, NULL)`;
};

describe.skipIf(!ready)('migration 0085: skip_intro()', () => {
  afterAll(async () => {
    await owner`DELETE FROM users WHERE email LIKE ${`sk.${run}.%`}`;
    await Promise.all([owner.end(), api.end()]);
  });

  test('only the member API may call it', async () => {
    const [grants] = await owner<{ api: boolean; admin: boolean; worker: boolean }[]>`
      SELECT has_function_privilege('app_api', 'skip_intro(uuid, uuid, int)', 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', 'skip_intro(uuid, uuid, int)', 'EXECUTE') AS admin,
             has_function_privilege('app_worker', 'skip_intro(uuid, uuid, int)', 'EXECUTE') AS worker`;
    expect(grants).toEqual({ api: true, admin: false, worker: false });
  });

  test('the actor guard: the member context must be the member named', async () => {
    const i = await intro();
    expect((await skip(i.b, i.a, i.id, null)).error).toBe('42501 actor mismatch');
    expect((await skip(null, i.a, i.id, null)).error).toBe('42501 member context required');
    // Refused before anything is read: a decided intro answers the same, not already_decided.
    const decided = await intro({ status: 'decided' });
    expect((await skip(decided.b, decided.a, decided.id, null)).error).toBe('42501 actor mismatch');
    // And nothing changed.
    const [row] = await owner<{ status: string; convs: number }[]>`
      SELECT status::text AS status,
             (SELECT count(*)::int FROM conversations WHERE intro_session_id = ${i.id}::uuid) AS convs
        FROM intro_sessions WHERE id = ${i.id}::uuid`;
    expect(row).toEqual({ status: 'waiting', convs: 0 });
  });

  test('a non-participant is refused, as is an unknown session', async () => {
    const i = await intro();
    const outsider = await user();
    expect((await skip(outsider, outsider, i.id, null)).error).toBe('42501 not a participant');
    // Refused before the intro's state is read: an outsider on a decided or a blocked intro gets
    // 42501 too, not already_decided or blocked (the slot call refuses outsiders as well, so only an
    // intro that stops earlier tells the two checks apart).
    const decided = await intro({ status: 'decided' });
    expect((await skip(outsider, outsider, decided.id, null)).error).toBe(
      '42501 not a participant',
    );
    const blocked = await intro();
    await owner`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocked.a}::uuid, ${blocked.b}::uuid, 'chat_actions')`;
    expect((await skip(outsider, outsider, blocked.id, null)).error).toBe(
      '42501 not a participant',
    );
    expect((await skip(outsider, outsider, crypto.randomUUID(), null)).error).toBe(
      '42501 not a participant',
    );
  });

  test('a skip opens the match conversation; only the skipper takes a slot; the intro is settled', async () => {
    for (const status of ['waiting', 'live', 'ended'] as const) {
      const i = await intro({ status, message: true });
      const { after } = await skip(i.b, i.b, i.id, 20);
      expect(after?.outcome).toBe('skipped_to_chat');
      expect(after?.conversation).not.toBeNull();
      expect(after).toMatchObject({
        status: 'decided',
        intro_outcome: 'skipped_to_chat',
        skipped_by: i.b,
        opened_via: 'skip_intro',
        slots: [i.b],
        kept: true,
      });
    }
  });

  test('only this intro is settled: another intro’s messages and state are left alone', async () => {
    const i = await intro({ message: true });
    const elsewhere = await intro({ message: true });
    // Committed (the members go at the end): a rollback would hide a write to the wrong intro.
    const [result] = await api.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${i.a}, true)`;
      return tx<
        { outcome: string }[]
      >`SELECT outcome FROM skip_intro(${i.id}::uuid, ${i.a}::uuid, NULL)`;
    });
    expect(result?.outcome).toBe('skipped_to_chat');
    const rows = await owner<{ id: string; status: string; kept: boolean }[]>`
      SELECT s.id::text AS id, s.status::text AS status,
             (SELECT bool_and(m.kept) FROM intro_messages m WHERE m.intro_session_id = s.id) AS kept
        FROM intro_sessions s WHERE s.id IN (${i.id}::uuid, ${elsewhere.id}::uuid)`;
    expect(Object.fromEntries(rows.map((r) => [r.id, [r.status, r.kept]]))).toEqual({
      [i.id]: ['decided', true],
      [elsewhere.id]: ['waiting', false],
    });
  });

  test('the skipper’s open conversations count against the limit: 53400 at it, unlimited when null', async () => {
    const i = await intro();
    await heldSlot(i.a);
    expect((await skip(i.a, i.a, i.id, 1)).error).toBe('53400 conversation limit');
    expect((await skip(i.a, i.a, i.id, 2)).after?.outcome).toBe('skipped_to_chat');
    expect((await skip(i.a, i.a, i.id, null)).after?.outcome).toBe('skipped_to_chat');
    // A refused skip wrote nothing.
    const [row] = await owner<{ status: string; convs: number }[]>`
      SELECT status::text AS status,
             (SELECT count(*)::int FROM conversations WHERE intro_session_id = ${i.id}::uuid) AS convs
        FROM intro_sessions WHERE id = ${i.id}::uuid`;
    expect(row).toEqual({ status: 'waiting', convs: 0 });
  });

  test('blocked, decided, expired (or past expires_at or decide_by), match ended, live thread: each says so', async () => {
    const blocked = await intro();
    await owner`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocked.b}::uuid, ${blocked.a}::uuid, 'chat_actions')`;
    expect((await skip(blocked.a, blocked.a, blocked.id, null)).after?.outcome).toBe('blocked');
    // Either way round, and the blocker is refused too.
    const blocking = await intro();
    await owner`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocking.a}::uuid, ${blocking.b}::uuid, 'chat_actions')`;
    expect((await skip(blocking.a, blocking.a, blocking.id, null)).after?.outcome).toBe('blocked');
    expect((await skip(blocking.b, blocking.b, blocking.id, null)).after?.outcome).toBe('blocked');
    // An ended block no longer stands in the way.
    const unblocked = await intro();
    await owner`
      INSERT INTO blocks (blocker_id, blocked_id, surface, unblocked_at, unblock_via)
      VALUES (${unblocked.b}::uuid, ${unblocked.a}::uuid, 'chat_actions', now(), 'blocked_list')`;
    expect((await skip(unblocked.a, unblocked.a, unblocked.id, null)).after?.outcome).toBe(
      'skipped_to_chat',
    );
    const decided = await intro({ status: 'decided' });
    expect((await skip(decided.a, decided.a, decided.id, null)).after?.outcome).toBe(
      'already_decided',
    );
    const expired = await intro({ status: 'expired' });
    const late = await intro({ expiresIn: '-1 minute' });
    const lapsed = await intro({ status: 'ended', decideBy: '2020-01-01T00:00:00Z' });
    for (const i of [expired, late, lapsed]) {
      expect((await skip(i.a, i.a, i.id, null)).after?.outcome).toBe('expired');
    }
    const ended = await intro();
    await owner`
      UPDATE matches SET status = 'unmatched', ended_at = now(), ended_reason = 'unmatch',
             ended_by = ${ended.a}::uuid
       WHERE id = ${ended.matchId}::uuid`;
    expect((await skip(ended.a, ended.a, ended.id, null)).after?.outcome).toBe('match_ended');
    const threaded = await intro();
    await owner`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state)
      VALUES ('match', ${threaded.a}::uuid, ${threaded.b}::uuid, ${threaded.matchId}::uuid, 'open')`;
    expect((await skip(threaded.a, threaded.a, threaded.id, null)).after?.outcome).toBe(
      'already_decided',
    );
  });
});
