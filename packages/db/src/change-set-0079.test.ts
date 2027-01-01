import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady, withSharedTablesLock } from './test-env';

// Proves migration 0079_intro_open.sql (MOD-08-API-03, P-0446, TRX-247): `open_intro()` on the
// member login, each rule on its own, without the API's own checks in front of it. Every call runs
// in a transaction that is rolled back; the synthetic members are removed after.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, api: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const api = postgres(urls.api ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
let n = 0;

class Rollback extends Error {}

type Outcome = { outcome: string; first_open: boolean; started: boolean };
type Session = {
  status: string;
  started_at: string | null;
  duration_s: number;
  ends_at: string | null;
  decide_by: string | null;
  a_opened_at: string | null;
  b_opened_at: string | null;
};

/**
 * Calls open_intro() as the member `as` (app.user_id) for `user`, then reads the session, all in
 * one transaction that is rolled back. Answers the outcome and the row, or the SQLSTATE and message.
 */
const open = async (
  as: string | null,
  user: string,
  session: string,
  otherPresent: boolean,
  before?: (tx: postgres.TransactionSql) => Promise<unknown>,
): Promise<{ result?: Outcome; row?: Session; error?: string }> => {
  let out: { result?: Outcome; row?: Session; error?: string } = {};
  try {
    await api.begin(async (tx) => {
      if (as) await tx`SELECT set_config('app.user_id', ${as}, true)`;
      if (before) await before(tx);
      const [result] = await tx<Outcome[]>`
        SELECT outcome, first_open, started FROM open_intro(${session}::uuid, ${user}::uuid, ${otherPresent})`;
      const [row] = await tx<Session[]>`
        SELECT status::text AS status, started_at::text AS started_at, duration_s,
               ends_at::text AS ends_at, decide_by::text AS decide_by,
               a_opened_at::text AS a_opened_at, b_opened_at::text AS b_opened_at
          FROM intro_sessions WHERE id = ${session}::uuid`;
      out = { result: result!, row: row! };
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

const user = async () => {
  n += 1;
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO users (email, first_name, last_name, status, onboarding_step)
    VALUES (${`oi.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
    RETURNING id::text AS id`;
  return row!.id;
};

/** A pair, its active match and an intro session, with the given columns. */
const intro = async (
  extra: {
    status?: string;
    expiresIn?: string;
    aOpened?: boolean;
    bOpened?: boolean;
    decideBy?: string;
  } = {},
) => {
  const [a, b] = [await user(), await user()].sort() as [string, string];
  const [match] = await owner<{ id: string }[]>`
    INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
    VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day') RETURNING id::text AS id`;
  const [session] = await owner<{ id: string }[]>`
    INSERT INTO intro_sessions (match_id, user_a, user_b, status, expires_at, a_opened_at, b_opened_at,
                                decide_by, outcome, decided_at)
    VALUES (${match!.id}::uuid, ${a}::uuid, ${b}::uuid, ${extra.status ?? 'waiting'}::intro_status_t,
            now() + ${extra.expiresIn ?? '1 day'}::interval,
            ${extra.aOpened ? owner`now() - interval '1 minute'` : null},
            ${extra.bOpened ? owner`now() - interval '1 minute'` : null},
            ${extra.decideBy ?? null}::timestamptz,
            ${extra.status === 'decided' ? 'moved_on' : null},
            ${extra.status === 'decided' ? owner`now()` : null})
    RETURNING id::text AS id`;
  return { a, b, id: session!.id };
};

describe.skipIf(!ready)('migration 0079: open_intro()', () => {
  afterAll(async () => {
    await owner`DELETE FROM users WHERE email LIKE ${`oi.${run}.%`}`;
    await Promise.all([owner.end(), api.end()]);
  });

  test('the actor guard: the member context must be the member named', async () => {
    const i = await intro();
    expect((await open(i.b, i.a, i.id, false)).error).toBe('42501 actor mismatch');
  });

  test('a non-participant is refused, as is an unknown session', async () => {
    const i = await intro();
    const outsider = await user();
    expect((await open(outsider, outsider, i.id, false)).error).toBe('42501 not a participant');
    expect((await open(outsider, outsider, crypto.randomUUID(), false)).error).toBe(
      '42501 not a participant',
    );
  });

  test('a decided intro answers already_decided; expired, or waiting past expires_at, answers expired', async () => {
    const decided = await intro({ status: 'decided' });
    expect((await open(decided.a, decided.a, decided.id, false)).result?.outcome).toBe(
      'already_decided',
    );
    const expired = await intro({ status: 'expired' });
    expect((await open(expired.a, expired.a, expired.id, false)).result?.outcome).toBe('expired');
    const late = await intro({ expiresIn: '-1 minute' });
    expect((await open(late.a, late.a, late.id, false)).result?.outcome).toBe('expired');
  });

  test('the first open sets the caller’s time once; the timer waits for both to have opened', async () => {
    const i = await intro();
    const first = await open(i.a, i.a, i.id, true);
    expect(first.result).toEqual({ outcome: 'ok', first_open: true, started: false });
    expect(first.row).toMatchObject({ status: 'waiting', started_at: null, b_opened_at: null });
    expect(first.row?.a_opened_at).not.toBeNull();
    const again = await intro({ aOpened: true });
    expect((await open(again.a, again.a, again.id, false)).result?.first_open).toBe(false);
  });

  test('both opened and the other present: the timer starts once with intro.seconds, clamped to 30–300', async () => {
    // intro.seconds is a shared row: changed inside the shared-tables lock and put back.
    await withSharedTablesLock(async () => {
      try {
        for (const [seconds, expected] of [
          [10, 30],
          [900, 300],
          [90, 90],
        ] as const) {
          await owner`UPDATE remote_config SET value = ${JSON.stringify(seconds)}::text::jsonb WHERE key = 'intro.seconds'`;
          const i = await intro({ aOpened: true });
          const opened = await open(i.b, i.b, i.id, true);
          expect(opened.result).toEqual({ outcome: 'ok', first_open: true, started: true });
          expect(opened.row?.status).toBe('live');
          expect(opened.row?.duration_s).toBe(expected);
        }
      } finally {
        await owner`UPDATE remote_config SET value = '60'::jsonb WHERE key = 'intro.seconds'`;
      }
    }, urls.migration);
    // Not present: no start.
    const away = await intro({ aOpened: true });
    expect((await open(away.b, away.b, away.id, false)).result?.started).toBe(false);
  });

  test('decide_by already set is kept; else it is ends_at plus the decision window', async () => {
    const kept = await intro({ aOpened: true, decideBy: '2030-01-01T00:00:00Z' });
    expect((await open(kept.b, kept.b, kept.id, true)).row?.decide_by).toBe(
      '2030-01-01 00:00:00+00',
    );
    const fresh = await intro({ aOpened: true });
    const row = (await open(fresh.b, fresh.b, fresh.id, true)).row!;
    expect(Date.parse(row.decide_by!) - Date.parse(row.ends_at!)).toBe(24 * 3_600_000);
  });
});
