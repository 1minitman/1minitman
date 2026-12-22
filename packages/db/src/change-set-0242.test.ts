import { afterAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0242_block_cancels_dates.sql (P-0850, TRX-624; MOD-13 rule 29) on a real
// database. finalize_block() cancels the pair's open dates with the close: never inside the undo
// window, as member_cancelled (MOD-09 rule 12: no block leak), with pending proposals declined, live
// check-ins cancelled and live shares revoked. Another pair's date, a past date, a cancelled one and
// a group event the two share are untouched; a rerun changes nothing. cancel_meetups_for_pair() now
// records member_cancelled and revokes shares too. Each case runs in an owner transaction that is
// rolled back; fixtures are written with triggers off (replica mode), the calls with them on.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
const word = run.replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);
const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
let n = 0;

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** One call as `role` with app.user_id set to `member`: its first column, or "SQLSTATE message". */
const as = async (tx: Tx, role: string, member: string, query: string, params: unknown[]) => {
  await tx`SAVEPOINT c`;
  try {
    await tx`SELECT set_config('app.user_id', ${member}, true)`;
    await tx.unsafe(`SET LOCAL ROLE ${role}`);
    const rows = await tx.unsafe(query, params as never[]);
    await tx`RESET ROLE`;
    await tx`SELECT set_config('app.user_id', '', true)`;
    await tx`RELEASE SAVEPOINT c`;
    const first = rows[0] as Record<string, unknown> | undefined;
    return first ? Object.values(first)[0] : undefined;
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT c`;
    const e = error as { code?: string; message?: string };
    return `${e.code} ${e.message}`;
  }
};

/**
 * A and B: a direct chat with an open date (a pending proposal, A's live check-in, a live share),
 * a past date and an already cancelled one. A and C: their own open date. A group of A and B with a
 * scheduled event. Fixtures with triggers off; the caller turns them back on before acting.
 */
const world = async (tx: Tx) => {
  await tx`SET LOCAL session_replication_role = replica`;
  const person = async () => {
    n += 1;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO users (email, first_name, country, status, onboarding_step)
      VALUES (${`bcd.${run}.${n}@example.test`}, 'Synthetic', 'NG', 'active', 10)
      RETURNING id::text AS id`;
    return row!.id;
  };
  const [A, B, C] = [await person(), await person(), await person()];
  const [venue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location)
    VALUES (${`Pair ${run}`}, 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
    RETURNING id::text AS id`;
  const chat = async (x: string, y: string) => {
    const [low, high] = x < y ? [x, y] : [y, x];
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
    return row!.id;
  };
  const ab = await chat(A, B);
  const ac = await chat(A, C);
  const [group] = await tx<{ id: string }[]>`
    INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
    VALUES (${A}, ${`Pairs ${word}`}, 'active', now()) RETURNING id::text AS id`;
  const meetup = async (
    kind: 'date' | 'group',
    where: string,
    status: string,
    startsInHours: number,
    reason: string | null = null,
  ) => {
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO meetups (kind, title, created_by, conversation_id, group_id, venue_id, starts_at,
                           ends_at, capacity, status, cancelled_at, cancelled_by_kind,
                           cancel_reason_code)
      VALUES (${kind}::meetup_kind_t, 'Coffee', ${A}, ${kind === 'date' ? where : null},
              ${kind === 'group' ? where : null}, ${venue!.id}, ${at(startsInHours)},
              ${at(startsInHours + 2)}, ${kind === 'group' ? 10 : null},
              ${status}::meetup_status_t, ${status === 'cancelled' ? new Date() : null},
              ${status === 'cancelled' ? 'member' : null}::actor_kind_t, ${reason})
      RETURNING id::text AS id`;
    return row!.id;
  };
  const open = await meetup('date', ab, 'accepted', 24);
  const past = await meetup('date', ab, 'accepted', -5);
  const cancelled = await meetup('date', ab, 'cancelled', 24, 'other');
  const other = await meetup('date', ac, 'accepted', 24);
  const event = await meetup('group', group!.id, 'scheduled', 24);
  await tx`
    INSERT INTO meetup_time_proposals (meetup_id, proposed_by, starts_at, status)
    VALUES (${open}, ${B}, ${at(30)}, 'pending')`;
  await tx`
    INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by, status)
    VALUES (${open}, ${A}, ${at(26)}, ${at(26.25)}, 'scheduled')`;
  const [contact] = await tx<{ id: string }[]>`
    INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at)
    VALUES (${A}, 'Contact', '+2348030000000', 'sms', 'active', now(), now())
    RETURNING id::text AS id`;
  for (const id of [open, other]) {
    await tx`
      INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
      VALUES (${id}, ${A}, ${contact!.id}, ${randomBytes(32)}, ${at(50)})`;
  }
  await tx`SET LOCAL session_replication_role = origin`;
  return { A, B, C, open, past, cancelled, other, event };
};

type World = Awaited<ReturnType<typeof world>>;

const stateOf = async (tx: Tx, w: World) => {
  const rows = await tx<{ id: string; status: string; reason: string | null }[]>`
    SELECT id::text AS id, status::text AS status, cancel_reason_code AS reason
      FROM meetups WHERE id IN (${w.open}, ${w.past}, ${w.cancelled}, ${w.other}, ${w.event})`;
  const of = (id: string) => rows.find((r) => r.id === id)!;
  const [side] = await tx<
    { proposal: string; checkin: string; share: boolean; otherShare: boolean }[]
  >`
    SELECT (SELECT status::text FROM meetup_time_proposals WHERE meetup_id = ${w.open}) AS proposal,
           (SELECT status::text FROM safety_checkins WHERE meetup_id = ${w.open}) AS checkin,
           (SELECT revoked_at IS NOT NULL FROM meetup_shares WHERE meetup_id = ${w.open}) AS share,
           (SELECT revoked_at IS NOT NULL FROM meetup_shares WHERE meetup_id = ${w.other}) AS "otherShare"`;
  return {
    open: [of(w.open).status, of(w.open).reason],
    past: of(w.past).status,
    cancelled: [of(w.cancelled).status, of(w.cancelled).reason],
    other: of(w.other).status,
    event: of(w.event).status,
    ...side!,
  };
};

const UNTOUCHED = {
  past: 'accepted',
  cancelled: ['cancelled', 'other'],
  other: 'accepted',
  event: 'scheduled',
  otherShare: false,
};

const block = async (tx: Tx, blocker: string, blocked: string, undoSeconds: number) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO blocks (blocker_id, blocked_id, surface, undo_until)
    VALUES (${blocker}, ${blocked}, 'chat_actions', now() + make_interval(secs => ${undoSeconds}))
    RETURNING id::text AS id`;
  return row!.id;
};
const finalize = (tx: Tx, id: string) => tx`SELECT * FROM finalize_block(${id}::uuid)`;

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0242 · a finalized block cancels the pair’s open dates (rule 29)', () => {
  test('rule 29: finalize cancels exactly the pair’s open dates as member_cancelled, proposals declined, check-ins cancelled, shares revoked; a rerun changes nothing', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = await block(tx, w.A, w.B, -5);
      await finalize(tx, id);
      const first = await stateOf(tx, w);
      await finalize(tx, id);
      const [again] = await tx<{ n: number }[]>`SELECT cancel_pair_dates(${w.A}, ${w.B}) AS n`;
      return { first, second: await stateOf(tx, w), again: again!.n };
    });
    const cancelled = {
      open: ['cancelled', 'member_cancelled'],
      ...UNTOUCHED,
      proposal: 'declined',
      checkin: 'cancelled',
      share: true,
    };
    expect(seen).toEqual({ first: cancelled, second: cancelled, again: 0 });
  });

  test('rule 29: inside the undo window, or after an Undo, finalize cancels nothing', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const inside = await block(tx, w.A, w.B, 60);
      await finalize(tx, inside);
      const whileInside = await stateOf(tx, w);
      await tx`UPDATE blocks SET unblocked_at = now(), unblock_via = 'undo_toast',
                                 undo_until = now() - interval '1 second'
                WHERE id = ${inside}`;
      await finalize(tx, inside);
      return { whileInside, afterUndo: await stateOf(tx, w) };
    });
    const open = {
      open: ['accepted', null],
      ...UNTOUCHED,
      proposal: 'pending',
      checkin: 'scheduled',
      share: false,
    };
    expect(seen).toEqual({ whileInside: open, afterUndo: open });
  });

  test('rule 29: cancel_meetups_for_pair records member_cancelled and revokes the dates’ shares', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      await block(tx, w.A, w.B, 60);
      const count = await as(
        tx,
        'app_api',
        w.A,
        'SELECT cancel_meetups_for_pair($1::uuid, $2::uuid)',
        [w.A, w.B],
      );
      return { count, state: await stateOf(tx, w) };
    });
    expect(seen).toEqual({
      count: 1,
      state: {
        open: ['cancelled', 'member_cancelled'],
        ...UNTOUCHED,
        proposal: 'declined',
        checkin: 'cancelled',
        share: true,
      },
    });
  });

  test('cancel_pair_dates is internal: no login may execute it; the two callers keep their grants', async () => {
    const [grants] = await owner<Record<string, boolean>[]>`
      SELECT has_function_privilege('app_api', 'cancel_pair_dates(uuid, uuid)', 'EXECUTE') AS api,
             has_function_privilege('app_worker', 'cancel_pair_dates(uuid, uuid)', 'EXECUTE') AS worker,
             has_function_privilege('app_admin_api', 'cancel_pair_dates(uuid, uuid)', 'EXECUTE') AS admin,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                      WHERE p.proname IN ('cancel_pair_dates', 'finalize_block', 'cancel_meetups_for_pair')
                        AND x.grantee = 0) AS public,
             has_function_privilege('app_worker', 'finalize_block(uuid)', 'EXECUTE') AS finalize,
             has_function_privilege('app_api', 'cancel_meetups_for_pair(uuid, uuid)', 'EXECUTE') AS pair`;
    expect({ ...grants }).toEqual({
      api: false,
      worker: false,
      admin: false,
      public: false,
      finalize: true,
      pair: true,
    });
  });
});
