import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';
import { withRemoteConfigForTest } from './test-fixtures';

// Proves migration 0161_checkins_and_help.sql (MOD-13-API-04, P-0563; TRX-348; rules 9–12) with
// roles.sql: check-ins made on accept and moved with the time, the answer, the snooze, and the
// escalation write behind "I need help" and raiseEscalation(). Every length is the 0007 key's
// (changed here through withRemoteConfigForTest). Each case runs in an owner transaction that is
// rolled back; every call is the member API's role with app.user_id set to the actor, inside a
// savepoint, and gives its value or its error as "SQLSTATE message".

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
// Letters only for a group name: ck_groups_name_contact refuses a run of five digits.
const word = run.replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);
let n = 0;
const HOUR = 3_600_000;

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

/** One call as the member API with `member` set: its first column, or "SQLSTATE message". */
const as = async (tx: Tx, member: string | null, query: string, params: unknown[] = []) => {
  await tx`SAVEPOINT c`;
  try {
    await tx`SELECT set_config('app.user_id', ${member ?? ''}, true)`;
    await tx.unsafe('SET LOCAL ROLE app_api');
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

const inHours = (h: number) => new Date(Date.now() + h * HOUR).toISOString();

const CREATE = `SELECT create_meetup($1::uuid, $2::meetup_kind_t, $3, NULL, $4::uuid, $5::timestamptz,
  $6::timestamptz, $7::uuid, $8::uuid, $9::int, $10::meetup_join_rule_t, true, NULL)::text`;

/**
 * A and B: an open conversation (A holds its slot). C: verified, D: not verified. A owns a group
 * where E is an admin and C, D are members. One active and one inactive venue.
 */
const world = async (tx: Tx) => {
  const person = async (name: string, verified = true) => {
    n += 1;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO users (email, first_name, country, is_verified, verified_at)
      VALUES (${`ck.${run}.${n}@example.test`}, ${name}, 'NG', ${verified},
              ${verified ? new Date() : null})
      RETURNING id::text AS id`;
    return row!.id;
  };
  const A = await person('Ada');
  const B = await person('Bola');
  const C = await person('Chi');
  const D = await person('Dayo', false);
  const E = await person('Emeka');
  const [venue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location)
    VALUES ('Synthetic cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
    RETURNING id::text AS id`;
  const [closedVenue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location, is_active)
    VALUES ('Closed cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)', false)
    RETURNING id::text AS id`;
  const conversation = async (x: string, y: string, state = 'open') => {
    const [low, high] = x < y ? [x, y] : [y, x];
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state, closed_at, closed_reason)
      VALUES ('direct_spec', ${low}, ${high}, ${state}::conversation_state_t,
              ${state === 'closed' ? new Date() : null}, ${state === 'closed' ? 'unmatched' : null})
      RETURNING id::text AS id`;
    await tx`
      INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
      VALUES (${row!.id}, ${x}, true, now()), (${row!.id}, ${y}, true, now())`;
    return row!.id;
  };
  const chat = await conversation(A, B);
  const [group] = await tx<{ id: string }[]>`
    INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
    VALUES (${A}, ${`Readers ${word}`}, 'active', now()) RETURNING id::text AS id`;
  for (const [member, role] of [
    [A, 'owner'],
    [E, 'admin'],
    [C, 'member'],
    [D, 'member'],
  ] as const) {
    await tx`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${group!.id}, ${member}, ${role}::group_role_t, 'active', now())
      ON CONFLICT (group_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`;
  }
  return {
    A,
    B,
    C,
    D,
    E,
    venue: venue!.id,
    closedVenue: closedVenue!.id,
    chat,
    group: group!.id,
    conversation,
  };
};

type World = Awaited<ReturnType<typeof world>>;

const date = (tx: Tx, w: World, actor: string, over: Record<string, unknown> = {}) => {
  const o = { venue: w.venue, starts: inHours(24), ends: null, chat: w.chat, ...over };
  return as(tx, actor, CREATE, [
    actor,
    'date',
    'Coffee',
    o.venue,
    o.starts,
    o.ends,
    o.chat,
    null,
    null,
    null,
  ]);
};
const event = (tx: Tx, w: World, actor: string, over: Record<string, unknown> = {}) => {
  const o = { capacity: null, rule: null, ...over };
  return as(tx, actor, CREATE, [
    actor,
    'group',
    'Book club',
    w.venue,
    inHours(48),
    null,
    null,
    w.group,
    o.capacity,
    o.rule,
  ]);
};
const respond = (tx: Tx, actor: string, meetup: string, status: string) =>
  as(
    tx,
    actor,
    `SELECT o_rsvp_status::text || ' ' || o_meetup_status::text
       FROM respond_meetup($1::uuid, $2::uuid, $3::rsvp_status_t, true)`,
    [actor, meetup, status],
  );
const propose = (tx: Tx, actor: string, meetup: string, startsAt: string) =>
  as(
    tx,
    actor,
    `SELECT o_proposal_id::text FROM propose_meetup_time($1::uuid, $2::uuid, $3::timestamptz)`,
    [actor, meetup, startsAt],
  );
const cancel = (tx: Tx, actor: string, meetup: string) =>
  as(tx, actor, `SELECT cancel_meetup($1::uuid, $2::uuid, 'Plans changed')::text`, [actor, meetup]);
const meetupRow = async (tx: Tx, id: string) => {
  const [row] = await tx<
    {
      status: string;
      starts_at: Date;
      ends_at: Date;
      invite_expires_at: Date | null;
      cancel_reason_code: string | null;
    }[]
  >`SELECT status::text AS status, starts_at, ends_at, invite_expires_at, cancel_reason_code
      FROM meetups WHERE id = ${id}::uuid`;
  return row!;
};

const MIN = 60_000;
const answer = (tx: Tx, actor: string, meetup: string, response: string) =>
  as(tx, actor, 'SELECT answer_checkin($1::uuid, $2::uuid, $3)::text', [actor, meetup, response]);
const snooze = (tx: Tx, actor: string, meetup: string) =>
  as(tx, actor, 'SELECT snooze_checkin($1::uuid, $2::uuid)::text', [actor, meetup]);
const raise = (tx: Tx, member: string | null, args: unknown[]) =>
  as(
    tx,
    member,
    `SELECT o_public_ref || ' ' || o_status || ' ' || o_created::text
       FROM raise_escalation($1::uuid, $2::escalation_kind_t, NULL, $3::uuid, $4::uuid, $5::uuid)`,
    args,
  );
const checkins = async (tx: Tx, meetup: string) =>
  (
    await tx<
      {
        user_id: string;
        status: string;
        due_at: Date;
        respond_by: Date;
        snooze_count: number;
        response: string | null;
      }[]
    >`SELECT user_id::text AS user_id, status::text AS status, due_at, respond_by, snooze_count,
             response FROM safety_checkins WHERE meetup_id = ${meetup}::uuid ORDER BY user_id`
  ).map((r) => ({ ...r }));
const escalations = async (tx: Tx, user: string) =>
  (
    await tx<
      { kind: string; status: string; meetup_id: string | null; checkin_id: string | null }[]
    >`
      SELECT kind::text AS kind, status, meetup_id::text AS meetup_id, checkin_id::text AS checkin_id
        FROM safety_escalations WHERE user_id = ${user}::uuid ORDER BY created_at`
  ).map((r) => ({ ...r }));

/** A date between A and B, accepted by B. */
const accepted = async (tx: Tx, w: World) => {
  const id = String(await date(tx, w, w.A));
  const answered = await respond(tx, w.B, id, 'going');
  if (answered !== 'going accepted') throw new Error(String(answered));
  return id;
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0161: check-ins and help', () => {
  test('rule 9: accepting a date gives both people a check-in due at the end, answerable for checkin.response_minutes; a proposed date has none', async () => {
    const seen = await withRemoteConfigForTest({ 'checkin.response_minutes': 20 }, () =>
      rolledBack(async (tx) => {
        const w = await world(tx);
        const id = String(await date(tx, w, w.A));
        const before = (await checkins(tx, id)).length;
        await respond(tx, w.B, id, 'going');
        const m = await meetupRow(tx, id);
        return { w, before, m, rows: await checkins(tx, id) };
      }),
    );
    expect(seen.before).toBe(0);
    expect(seen.rows.map((r) => r.user_id).sort()).toEqual([seen.w.A, seen.w.B].sort());
    for (const r of seen.rows) {
      expect(r).toMatchObject({ status: 'scheduled', snooze_count: 0, response: null });
      expect(r.due_at.getTime()).toBe(seen.m.ends_at.getTime());
      expect(r.respond_by.getTime() - r.due_at.getTime()).toBe(20 * MIN);
    }
  });

  test('rule 9: a new time moves the live check-ins and starts them over; an answered one stays; a cancel cancels them', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = await accepted(tx, w);
      await snooze(tx, w.A, id);
      await tx`UPDATE safety_checkins SET due_at = now() - interval '5 minutes',
                      respond_by = now() + interval '10 minutes'
                WHERE meetup_id = ${id}::uuid AND user_id = ${w.B}::uuid`;
      await answer(tx, w.B, id, 'ok');
      await propose(tx, w.A, id, inHours(40));
      await respond(tx, w.B, id, 'going');
      const m = await meetupRow(tx, id);
      const moved = await checkins(tx, id);
      await cancel(tx, w.A, id);
      return { w, m, moved, after: await checkins(tx, id) };
    });
    const byUser = Object.fromEntries(seen.moved.map((r) => [r.user_id, r]));
    expect(byUser[seen.w.A]).toMatchObject({ status: 'scheduled', snooze_count: 0 });
    expect(byUser[seen.w.A]!.due_at.getTime()).toBe(seen.m.ends_at.getTime());
    expect(byUser[seen.w.B]).toMatchObject({ status: 'ok', response: 'ok' });
    expect(seen.after.map((r) => r.status).sort()).toEqual(['cancelled', 'ok']);
  });

  test('rule 10: ok closes the check-in once it is due, never before; the other person’s stays; a member with no check-in finds nothing; an answer after the alert is taken', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = await accepted(tx, w);
      const early = await answer(tx, w.A, id, 'ok');
      await tx`UPDATE safety_checkins SET due_at = now() - interval '5 minutes',
                      respond_by = now() + interval '10 minutes'
                WHERE meetup_id = ${id}::uuid`;
      const ok = typeof (await answer(tx, w.A, id, 'ok'));
      const again = await answer(tx, w.A, id, 'ok');
      const other = (await checkins(tx, id)).find((r) => r.user_id === w.B)!.status;
      const stranger = await answer(tx, w.C, id, 'ok');
      const bad = await answer(tx, w.B, id, 'maybe');
      await tx`UPDATE safety_checkins SET status = 'alerted'
                WHERE meetup_id = ${id}::uuid AND user_id = ${w.B}::uuid`;
      const late = typeof (await answer(tx, w.B, id, 'ok'));
      return {
        early,
        ok,
        again,
        other,
        stranger,
        bad,
        late,
        rows: (await checkins(tx, id)).map((r) => r.status),
      };
    });
    expect(seen).toEqual({
      early: '55000 not due',
      ok: 'string',
      again: '55000 not open',
      other: 'scheduled',
      stranger: 'P0002 not found',
      bad: '22023 invalid',
      late: 'string',
      rows: ['ok', 'ok'],
    });
  });

  test('rule 12: need_help escalates the check-in and raises one need_help escalation at once, without waiting for respond_by', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = await accepted(tx, w);
      await answer(tx, w.A, id, 'need_help');
      const [checkin] = await tx<{ id: string; status: string }[]>`
        SELECT id::text AS id, status::text AS status FROM safety_checkins
         WHERE meetup_id = ${id}::uuid AND user_id = ${w.A}::uuid`;
      return { id, checkin: checkin!, raised: await escalations(tx, w.A) };
    });
    expect(seen.checkin.status).toBe('escalated');
    expect(seen.raised).toEqual([
      { kind: 'need_help', status: 'open', meetup_id: seen.id, checkin_id: seen.checkin.id },
    ]);
  });

  test('rule 10: a snooze moves due_at by checkin.snooze_minutes and respond_by after it, up to checkin.max_snoozes; never past respond_by or once alerted', async () => {
    const seen = await withRemoteConfigForTest(
      { 'checkin.snooze_minutes': 30, 'checkin.max_snoozes': 2, 'checkin.response_minutes': 15 },
      () =>
        rolledBack(async (tx) => {
          const w = await world(tx);
          const id = await accepted(tx, w);
          const start = (await checkins(tx, id)).find((r) => r.user_id === w.A)!;
          await snooze(tx, w.A, id);
          await snooze(tx, w.A, id);
          const after = (await checkins(tx, id)).find((r) => r.user_id === w.A)!;
          const third = await snooze(tx, w.A, id);
          await tx`UPDATE safety_checkins SET due_at = now() - interval '30 minutes',
                          respond_by = now() - interval '15 minutes'
                    WHERE meetup_id = ${id}::uuid AND user_id = ${w.B}::uuid`;
          const late = await snooze(tx, w.B, id);
          await tx`UPDATE safety_checkins SET due_at = now() + interval '1 hour',
                          respond_by = now() + interval '75 minutes', status = 'alerted'
                    WHERE meetup_id = ${id}::uuid AND user_id = ${w.B}::uuid`;
          const alerted = await snooze(tx, w.B, id);
          return { start, after, third, late, alerted };
        }),
    );
    expect(seen.after.due_at.getTime() - seen.start.due_at.getTime()).toBe(60 * MIN);
    expect(seen.after.respond_by.getTime() - seen.after.due_at.getTime()).toBe(15 * MIN);
    expect([seen.after.status, seen.after.snooze_count]).toEqual(['snoozed', 2]);
    expect([seen.third, seen.late, seen.alerted]).toEqual([
      '55000 snooze limit',
      '55000 not open',
      '55000 not open',
    ]);
  });

  test('raise_escalation: the member’s own only; a repeated client id is the same escalation; an open one takes a new call; a closed one does not', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = await accepted(tx, w);
      const key = crypto.randomUUID();
      const first = String(await raise(tx, w.A, [w.A, 'emergency_call', id, null, key]));
      const retried = String(await raise(tx, w.A, [w.A, 'emergency_call', id, null, key]));
      const merged = String(
        await raise(tx, w.A, [w.A, 'emergency_call', id, null, crypto.randomUUID()]),
      );
      await tx`UPDATE safety_escalations SET status = 'resolved', resolved_at = now(), outcome = 'member_safe'
                WHERE user_id = ${w.A}::uuid`;
      const fresh = String(
        await raise(tx, w.A, [w.A, 'emergency_call', id, null, crypto.randomUUID()]),
      );
      const forOther = await raise(tx, w.A, [w.B, 'need_help', null, null, crypto.randomUUID()]);
      const notMine = await raise(tx, w.C, [w.C, 'need_help', id, null, crypto.randomUUID()]);
      const [bCheckin] = await tx<{ id: string }[]>`
        SELECT id::text AS id FROM safety_checkins WHERE meetup_id = ${id}::uuid AND user_id = ${w.B}::uuid`;
      const othersCheckin = await raise(tx, w.A, [
        w.A,
        'need_help',
        id,
        bCheckin!.id,
        crypto.randomUUID(),
      ]);
      return {
        first,
        retried,
        merged,
        fresh,
        forOther,
        notMine,
        othersCheckin,
        count: (await escalations(tx, w.A)).length,
      };
    });
    const [ref, status, created] = seen.first.split(' ');
    expect([status, created]).toEqual(['open', 'true']);
    expect(seen.retried).toBe(`${ref} open false`);
    expect(seen.merged).toBe(`${ref} open false`);
    expect(seen.fresh.endsWith(' open true')).toBe(true);
    expect(seen.fresh.split(' ')[0]).not.toBe(ref);
    expect([seen.forOther, seen.notMine, seen.othersCheckin, seen.count]).toEqual([
      '42501 actor mismatch',
      'P0002 not found',
      'P0002 not found',
      2,
    ]);
  });

  test('a block after the date does not stop the member’s help or the missed check-in: both are tied to the meet-up (review of #555)', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = await accepted(tx, w);
      // A, the creator, blocks B after the date: a block is either way round (is_blocked_pair).
      await tx`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${w.A}, ${w.B}, 'chat_actions')`;
      const [bCheckin] = await tx<{ id: string }[]>`
        SELECT id::text AS id FROM safety_checkins WHERE meetup_id = ${id}::uuid AND user_id = ${w.B}::uuid`;
      // B is not the creator, so the meet-up is no longer readable to B (rule 19).
      const help = String(await raise(tx, w.B, [w.B, 'need_help', id, null, crypto.randomUUID()]));
      await tx`SAVEPOINT s`;
      await tx.unsafe('SET LOCAL ROLE app_worker');
      const [missed] = await tx<{ ref: string; created: boolean }[]>`
        SELECT o_public_ref AS ref, o_created AS created
          FROM raise_escalation(${w.B}::uuid, 'missed_checkin', NULL, ${id}::uuid, ${bCheckin!.id}::uuid, NULL)`;
      await tx`RESET ROLE`;
      await tx`RELEASE SAVEPOINT s`;
      return { help, missed: { ...missed! }, raised: await escalations(tx, w.B) };
    });
    expect(seen.help.endsWith(' open true')).toBe(true);
    expect(seen.missed.created).toBe(true);
    expect(seen.raised.map((r) => r.kind).sort()).toEqual(['missed_checkin', 'need_help']);
  });

  test('a staff or worker login raises for any member (the service callers); the member API only for itself', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      await tx`SAVEPOINT s`;
      await tx.unsafe('SET LOCAL ROLE app_worker');
      const [row] = await tx<{ ref: string }[]>`
        SELECT o_public_ref AS ref FROM raise_escalation(${w.B}::uuid, 'urgent_report', NULL, NULL, NULL, NULL)`;
      await tx`RESET ROLE`;
      await tx`RELEASE SAVEPOINT s`;
      return { ref: row!.ref, raised: await escalations(tx, w.B) };
    });
    expect(seen.ref).toMatch(/^SE-\d+$/);
    expect(seen.raised).toEqual([
      { kind: 'urgent_report', status: 'open', meetup_id: null, checkin_id: null },
    ]);
  });

  test('the three writes are definers with a pinned search_path; raise_escalation for the member, admin and worker logins, the others for the member API only', async () => {
    const rows = await owner<
      {
        name: string;
        definer: boolean;
        config: string[] | null;
        api: boolean;
        admin: boolean;
        worker: boolean;
      }[]
    >`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker
        FROM pg_proc p
       WHERE p.proname IN ('answer_checkin', 'snooze_checkin', 'raise_escalation',
                           'checkin_response_window', 'meetup_checkins_sync', 'meetup_part_of')
       ORDER BY p.proname`;
    const pinned = ['search_path=public, pg_temp'];
    expect(rows.map((r) => ({ ...r }))).toEqual([
      {
        name: 'answer_checkin',
        definer: true,
        config: pinned,
        api: true,
        admin: false,
        worker: false,
      },
      {
        name: 'checkin_response_window',
        definer: false,
        config: pinned,
        api: false,
        admin: false,
        worker: false,
      },
      {
        name: 'meetup_checkins_sync',
        definer: true,
        config: pinned,
        api: false,
        admin: false,
        worker: false,
      },
      {
        name: 'meetup_part_of',
        definer: false,
        config: pinned,
        api: false,
        admin: false,
        worker: false,
      },
      {
        name: 'raise_escalation',
        definer: true,
        config: pinned,
        api: true,
        admin: true,
        worker: true,
      },
      {
        name: 'snooze_checkin',
        definer: true,
        config: pinned,
        api: true,
        admin: false,
        worker: false,
      },
    ]);
  });
});
