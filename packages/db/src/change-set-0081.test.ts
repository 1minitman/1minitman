import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { createDatabase, type Database } from './client';
import { sendIntroMessage, type SendIntroMessageInput } from './messaging';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withMemberTx, withWorkerTx } from './transactions';

// Proves migration 0081_intro_end_on_unmatch.sql (MOD-08-DB-followup-intro-end-on-unmatch,
// P-0465, TRX-254) on a real database: unmatch() expires the match's open intro session in its own
// transaction, a recorded block expires the pair's open intro sessions (trigger on blocks), and
// send_intro_message() refuses a pair whose match is not active or that is blocked, which the
// typed wrapper reports as not live. Each new clause has its own assertion. Fixtures are written as
// the worker (BYPASSRLS); every member is synthetic and removed again in afterAll.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const owner = connect(urls.migration);
let memberDb: Database;
let workerDb: Database;

type Tx = postgres.TransactionSql;
const made: string[] = [];

class Rollback extends Error {}

/** One member API transaction with the member context set, committed. */
const asMember = <T>(memberId: string, run: (tx: Tx) => Promise<T>): Promise<T> =>
  api.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    return run(tx);
  }) as Promise<T>;

/** The SQLSTATE and message a statement was refused with, or 'ok'; in a savepoint. */
const refusal = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    return `${code} ${message}`;
  }
};

const newMember = async () => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, is_verified, verified_at)
    VALUES (${`p0465-${randomUUID()}@example.test`}, 'Synthetic', 'ACTIVE', true, now())
    RETURNING id`;
  made.push(row!.id);
  return row!.id;
};

/** A match of a and b with its intro session (record_reaction() as the worker), still waiting. */
const newIntro = async (a: string, b: string) => {
  await worker`SELECT * FROM record_reaction(${a}, ${b}, 'like', ${randomUUID()})`;
  const [row] = await worker<{ s: string; m: string }[]>`
    SELECT o_intro_session_id AS s, o_match_id AS m
      FROM record_reaction(${b}, ${a}, 'like', ${randomUUID()})`;
  return { session: row!.s, match: row!.m };
};

/** Both members present: the session goes live as the presence flow makes it. */
const makeLive = (sessionId: string) => worker`
  UPDATE intro_sessions
     SET a_opened_at = now(), b_opened_at = now(), started_at = now(),
         ends_at = now() + make_interval(secs => duration_s), status = 'live'
   WHERE id = ${sessionId}`;

/** The timer ran out: ended, waiting for the decision (as intro.expire's endLiveIntro leaves it). */
const makeEnded = async (sessionId: string) => {
  await makeLive(sessionId);
  await worker`
    UPDATE intro_sessions SET status = 'ended', decide_by = now() + interval '24 hours'
     WHERE id = ${sessionId}`;
};

interface SessionRow {
  status: string;
  outcome: string | null;
  decided_at: Date | null;
  updated_at: string;
}
const sessionOf = async (sessionId: string, sql: postgres.Sql | Tx = worker) => {
  const [row] = await sql<SessionRow[]>`
    SELECT status, outcome, decided_at, updated_at::text AS updated_at
      FROM intro_sessions WHERE id = ${sessionId}`;
  return row!;
};
const matchOf = async (matchId: string, sql: postgres.Sql | Tx = worker) => {
  const [row] = await sql<
    { status: string; ended_reason: string | null; ended_by: string | null }[]
  >`
    SELECT status, ended_reason, ended_by FROM matches WHERE id = ${matchId}`;
  return row!;
};

const block = (blocker: string, blocked: string) => worker`
  INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blocker}, ${blocked}, 'chat_actions')`;

/** The pair of a session in its stored order (user_a < user_b). */
const pairOf = async (sessionId: string) => {
  const [row] = await worker<{ low: string; high: string }[]>`
    SELECT user_a AS low, user_b AS high FROM intro_sessions WHERE id = ${sessionId}`;
  return row!;
};

const sendCall = (tx: Tx, session: string, sender: string) => tx`
  SELECT id FROM send_intro_message(${session}, ${sender}, 'text', 'Synthetic hello', NULL, NULL,
                                    'clean')`;

const text = (sessionId: string, senderId: string): SendIntroMessageInput => ({
  sessionId,
  senderId,
  kind: 'text',
  body: 'Synthetic hello',
  mediaId: null,
  durationMs: null,
  safetyVerdict: 'clean',
});

beforeAll(() => {
  if (!ready) return;
  const options = { appEnv: 'staging', max: 1, applicationName: 'db-tests' } as const;
  memberDb = createDatabase({ url: urls.api ?? '', surface: 'member', ...options });
  workerDb = createDatabase({ url: urls.worker ?? '', surface: 'worker', ...options });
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
  await Promise.all([api.end(), worker.end(), owner.end()]);
  if (ready) await Promise.all([memberDb.close(), workerDb.close()]);
}, 120_000);

describe.skipIf(!ready)('0081 · unmatch() expires the intro', () => {
  test('a live intro: session expired (status and outcome), match unmatched, in one transaction', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { session, match } = await newIntro(a, b);
    await makeLive(session);

    // As the owner, rolled back: inside the transaction both changed; afterwards neither did.
    let inside: { session: SessionRow; match: { status: string } } | undefined;
    await owner
      .begin(async (tx) => {
        await tx`SELECT unmatch(${match}, ${a})`;
        inside = { session: await sessionOf(session, tx), match: await matchOf(match, tx) };
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    expect(inside).toMatchObject({
      session: { status: 'expired', outcome: 'expired' },
      match: { status: 'unmatched' },
    });
    expect(await sessionOf(session)).toMatchObject({ status: 'live', outcome: null });
    expect((await matchOf(match)).status).toBe('active');

    await asMember(a, (tx) => tx`SELECT unmatch(${match}, ${a})`);
    // intro.expire's write: status and outcome expired, no decided_at; unmatch keeps its match writes.
    expect(await sessionOf(session)).toMatchObject({
      status: 'expired',
      outcome: 'expired',
      decided_at: null,
    });
    expect(await matchOf(match)).toEqual({
      status: 'unmatched',
      ended_reason: 'unmatch',
      ended_by: a,
    });
  });

  test('a waiting intro and an ended one (waiting for the decision) are expired', async () => {
    const [a, b, c] = [await newMember(), await newMember(), await newMember()];
    const waiting = await newIntro(a, b);
    const ended = await newIntro(a, c);
    await makeEnded(ended.session);
    await asMember(b, (tx) => tx`SELECT unmatch(${waiting.match}, ${b})`);
    await asMember(c, (tx) => tx`SELECT unmatch(${ended.match}, ${c})`);
    expect(await sessionOf(waiting.session)).toMatchObject({
      status: 'expired',
      outcome: 'expired',
    });
    expect(await sessionOf(ended.session)).toMatchObject({ status: 'expired', outcome: 'expired' });
  });

  test("a decided or already expired session, and another pair's session, are untouched", async () => {
    const [a, b, c, d] = [
      await newMember(),
      await newMember(),
      await newMember(),
      await newMember(),
    ];
    const decided = await newIntro(a, b);
    await worker`
      UPDATE intro_sessions SET status = 'decided', outcome = 'both_keep', decided_at = now()
       WHERE id = ${decided.session}`;
    const expired = await newIntro(a, c);
    await worker`
      UPDATE intro_sessions SET status = 'expired', outcome = 'expired' WHERE id = ${expired.session}`;
    const others = await newIntro(a, d);
    await makeLive(others.session);
    const before = {
      decided: await sessionOf(decided.session),
      expired: await sessionOf(expired.session),
      others: await sessionOf(others.session),
    };
    await asMember(a, (tx) => tx`SELECT unmatch(${decided.match}, ${a})`);
    await asMember(a, (tx) => tx`SELECT unmatch(${expired.match}, ${a})`);
    expect({
      decided: await sessionOf(decided.session),
      expired: await sessionOf(expired.session),
      others: await sessionOf(others.session),
    }).toEqual(before);
    expect(before.others.status).toBe('live');
    expect((await matchOf(decided.match)).status).toBe('unmatched');
    expect((await matchOf(others.match)).status).toBe('active');
  });

  test('a match with no intro session still unmatches', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { session, match } = await newIntro(a, b);
    await worker`DELETE FROM intro_sessions WHERE id = ${session}`;
    await asMember(a, (tx) => tx`SELECT unmatch(${match}, ${a})`);
    expect(await matchOf(match)).toMatchObject({ status: 'unmatched', ended_reason: 'unmatch' });
  });
});

describe.skipIf(!ready)('0081 · a block expires the intro (trigger on blocks)', () => {
  test('a waiting intro: a block recorded by the member API expires it; match and conversation wait', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { session, match } = await newIntro(a, b);
    // As the member, under blocks_own: the definer trigger writes the session past row security.
    await asMember(
      b,
      (tx) => tx`
        INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${b}, ${a}, 'chat_actions')`,
    );
    expect(await sessionOf(session)).toMatchObject({
      status: 'expired',
      outcome: 'expired',
      decided_at: null,
    });
    // TRX-004: the match closes after undo_until, not at the block.
    expect((await matchOf(match)).status).toBe('active');
  });

  test('either member may block: the lower and the higher id of the pair', async () => {
    const [a, b, c, d] = [
      await newMember(),
      await newMember(),
      await newMember(),
      await newMember(),
    ];
    const first = await newIntro(a, b);
    const second = await newIntro(c, d);
    await makeLive(second.session);
    const p1 = await pairOf(first.session);
    const p2 = await pairOf(second.session);
    await block(p1.low, p1.high);
    await block(p2.high, p2.low);
    expect((await sessionOf(first.session)).status).toBe('expired');
    expect((await sessionOf(second.session)).status).toBe('expired');
  });

  test('live and ended intros are expired', async () => {
    const [a, b, c] = [await newMember(), await newMember(), await newMember()];
    const live = await newIntro(a, b);
    await makeLive(live.session);
    const ended = await newIntro(a, c);
    await makeEnded(ended.session);
    await block(a, b);
    await block(c, a);
    expect(await sessionOf(live.session)).toMatchObject({ status: 'expired', outcome: 'expired' });
    expect(await sessionOf(ended.session)).toMatchObject({ status: 'expired', outcome: 'expired' });
  });

  test("decided, already expired and another pair's sessions, and a row already unblocked, change nothing", async () => {
    const [a, b, c, d, e] = [
      await newMember(),
      await newMember(),
      await newMember(),
      await newMember(),
      await newMember(),
    ];
    const decided = await newIntro(a, b);
    await worker`
      UPDATE intro_sessions SET status = 'decided', outcome = 'moved_on', decided_at = now()
       WHERE id = ${decided.session}`;
    const expired = await newIntro(a, c);
    await worker`
      UPDATE intro_sessions SET status = 'expired', outcome = 'expired' WHERE id = ${expired.session}`;
    const others = await newIntro(a, d);
    await makeLive(others.session);
    const history = await newIntro(a, e);
    await makeLive(history.session);
    const before = {
      decided: await sessionOf(decided.session),
      expired: await sessionOf(expired.session),
      others: await sessionOf(others.session),
      history: await sessionOf(history.session),
    };
    await block(b, a);
    await block(c, a);
    // A row written already unblocked (an imported history row) is not a block.
    await worker`
      INSERT INTO blocks (blocker_id, blocked_id, surface, unblocked_at, unblock_via)
      VALUES (${e}, ${a}, 'chat_actions', now(), 'blocked_list')`;
    expect({
      decided: await sessionOf(decided.session),
      expired: await sessionOf(expired.session),
      others: await sessionOf(others.session),
      history: await sessionOf(history.session),
    }).toEqual(before);
  });

  test('the trigger function runs as definer with a pinned search_path, closed to PUBLIC', async () => {
    const [row] = await owner<
      { definer: boolean; config: string[]; open: boolean; trig: string }[]
    >`
      SELECT p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('public', p.oid, 'EXECUTE') AS open,
             (SELECT t.tgname FROM pg_trigger t
               WHERE t.tgrelid = 'blocks'::regclass AND t.tgfoid = p.oid) AS trig
        FROM pg_proc p WHERE p.proname = 'expire_intros_on_block'`;
    expect(row).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      open: false,
      trig: 'trg_blocks_expire_intros',
    });
  });
});

describe.skipIf(!ready)('0081 · send_intro_message() refuses an ended or blocked pair', () => {
  test("after unmatch: 55000 'intro not live'", async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { session, match } = await newIntro(a, b);
    await makeLive(session);
    await asMember(a, (tx) => tx`SELECT unmatch(${match}, ${a})`);
    const seen = await asMember(b, (tx) => refusal(tx, (i) => sendCall(i, session, b)));
    expect(seen).toBe('55000 intro not live');
  });

  test("a live session whose match is no longer active: 55000 'intro not live'", async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { session, match } = await newIntro(a, b);
    await makeLive(session);
    await worker`
      UPDATE matches SET status = 'unmatched', ended_at = now(), ended_reason = 'unmatch'
       WHERE id = ${match}`;
    const seen = await asMember(a, (tx) => refusal(tx, (i) => sendCall(i, session, a)));
    expect(seen).toBe('55000 intro not live');
  });

  test("after a block: 42501 'blocked' for either member and for the worker", async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { session } = await newIntro(a, b);
    await makeLive(session);
    await block(b, a);
    const seen = {
      blocked: await asMember(a, (tx) => refusal(tx, (i) => sendCall(i, session, a))),
      blocker: await asMember(b, (tx) => refusal(tx, (i) => sendCall(i, session, b))),
      // No member context, BYPASSRLS: is_blocked_pair()'s caller check passes here too.
      worker: await worker.begin((tx) => refusal(tx, (i) => sendCall(i, session, a))),
    };
    expect(seen).toEqual({
      blocked: '42501 blocked',
      blocker: '42501 blocked',
      worker: '42501 blocked',
    });
  });

  test('a live session of an unblocked pair is still written (is_blocked_pair passes as the member)', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const { session } = await newIntro(a, b);
    await makeLive(session);
    const seen = await asMember(a, (tx) => refusal(tx, (i) => sendCall(i, session, a)));
    expect(seen).toBe('ok');
  });

  test('the wrapper answers not_live after unmatch and after a block, with no blocked refusal', async () => {
    const [a, b, c] = [await newMember(), await newMember(), await newMember()];
    const unmatched = await newIntro(a, b);
    await makeLive(unmatched.session);
    await asMember(a, (tx) => tx`SELECT unmatch(${unmatched.match}, ${a})`);
    const blocked = await newIntro(a, c);
    await makeLive(blocked.session);
    await block(c, a);
    const seen = {
      unmatched: await withMemberTx(memberDb, b, (tx) =>
        sendIntroMessage(tx, text(unmatched.session, b)),
      ),
      blocked: await withMemberTx(memberDb, a, (tx) =>
        sendIntroMessage(tx, text(blocked.session, a)),
      ),
      blockedWorker: await withWorkerTx(workerDb, (tx) =>
        sendIntroMessage(tx, text(blocked.session, c)),
      ),
    };
    expect(seen).toEqual({
      unmatched: { ok: false, refusal: 'not_live' },
      blocked: { ok: false, refusal: 'not_live' },
      blockedWorker: { ok: false, refusal: 'not_live' },
    });
  });
});
