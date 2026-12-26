import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';
import { withRemoteConfigForTest } from './test-fixtures';

// Proves migration 0154_meetup_writes.sql (MOD-13-API-03, P-0555; TRX-340; rules 1–8, 29) with
// roles.sql: the member's only write paths for meet-ups. Each case runs in an owner transaction
// that is rolled back; every call is the member API's role with app.user_id set to the actor,
// inside a savepoint, and gives its value or its error as "SQLSTATE message".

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
      VALUES (${`mw.${run}.${n}@example.test`}, ${name}, 'NG', ${verified},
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

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0154: the meet-up write paths', () => {
  test('a date: proposed with its invite expiry, the other person invited, and one date_invite message with the meet-up id only (rules 2, 4, 5)', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const before = await tx<{ n: number }[]>`
        SELECT message_count AS n FROM conversations WHERE id = ${w.chat}::uuid`;
      const id = String(await date(tx, w, w.A));
      const m = await meetupRow(tx, id);
      const rsvps = await tx<{ user_id: string; status: string }[]>`
        SELECT user_id::text AS user_id, status::text AS status FROM meetup_rsvps
         WHERE meetup_id = ${id}::uuid`;
      const messages = await tx<Record<string, unknown>[]>`
        SELECT kind::text AS kind, sender_id::text AS sender, meetup_id::text AS meetup_id, body
          FROM messages WHERE conversation_id = ${w.chat}::uuid`;
      const [after] = await tx<{ n: number; unread: number }[]>`
        SELECT c.message_count AS n, p.unread_count AS unread FROM conversations c
          JOIN conversation_participants p ON p.conversation_id = c.id AND p.user_id = ${w.B}::uuid
         WHERE c.id = ${w.chat}::uuid`;
      return { w, id, m, rsvps, messages, before: before[0]!.n, after };
    });
    expect(seen.m.status).toBe('proposed');
    // Rule 4's default length (120 minutes, seeded) and rule 5's expiry (48 hours, seeded).
    expect(seen.m.ends_at.getTime() - seen.m.starts_at.getTime()).toBe(120 * 60_000);
    expect(Math.abs(seen.m.invite_expires_at!.getTime() - (Date.now() + 48 * HOUR))).toBeLessThan(
      60_000,
    );
    expect(seen.rsvps.map((r) => ({ ...r }))).toEqual([{ user_id: seen.w.B, status: 'invited' }]);
    expect(seen.messages.map((r) => ({ ...r }))).toEqual([
      { kind: 'date_invite', sender: seen.w.A, meetup_id: seen.id, body: null },
    ]);
    expect([seen.after!.n - seen.before, seen.after!.unread]).toEqual([1, 1]);
  });

  test('P-1017 (0294): a blocked pair, either way, is never told: the invitee finds no date, the creator a chat that is not live; unblocked, the answer goes through', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const live = String(await date(tx, w, w.A));
      const out: Record<string, unknown> = {};
      for (const [blocker, blocked] of [
        [w.A, w.B],
        [w.B, w.A],
      ] as const) {
        await tx`SAVEPOINT b`;
        await tx`INSERT INTO blocks (blocker_id, blocked_id, surface)
                 VALUES (${blocker}, ${blocked}, 'chat_actions')`;
        const key = blocker === w.A ? 'aBlocksB' : 'bBlocksA';
        out[key] = [
          await respond(tx, w.B, live, 'going'),
          await propose(tx, w.B, live, new Date(Date.now() + 3 * 86_400_000).toISOString()),
          await propose(tx, w.A, live, new Date(Date.now() + 3 * 86_400_000).toISOString()),
        ];
        await tx`ROLLBACK TO SAVEPOINT b`;
      }
      // The positive control: the same calls with no block.
      out.unblocked = String(await respond(tx, w.B, live, 'going')).split(' ')[0];
      return out;
    });
    // The invitee no longer sees the date (0154's meetup_visible_to): the answer to an unknown
    // meet-up. The creator, who still sees it, gets the answer of a chat that is not live. Neither
    // is `blocked`, and neither depends on who blocked whom.
    const answers = ['P0002 not found', 'P0002 not found', '55000 not live'];
    expect(seen).toEqual({ aBlocksB: answers, bBlocksA: answers, unblocked: 'going' });
  });

  test('P-1019 (0296): a date with a banned or suspended member is refused as with a block; a restricted or deletion-pending one is planned', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const out: Record<string, unknown> = {};
      for (const status of ['banned', 'suspended', 'restricted', 'deletion_pending']) {
        await tx`SAVEPOINT s`;
        await tx`
          UPDATE users SET status = ${status}::account_status_t,
                 deletion_scheduled_for = CASE WHEN ${status} = 'deletion_pending'
                                               THEN now() + interval '14 days' END
           WHERE id = ${w.B}::uuid`;
        const planned = await date(tx, w, w.A);
        out[status] =
          typeof planned === 'string' && /^[0-9a-f-]{36}$/.test(planned) ? 'planned' : planned;
        await tx`ROLLBACK TO SAVEPOINT s`;
      }
      return out;
    });
    expect(seen).toEqual({
      banned: '55000 not live',
      suspended: '55000 not live',
      restricted: 'planned',
      deletion_pending: 'planned',
    });
  });

  test('a date is refused as a send is: a request, read-only or closed chat, a read-only or hidden participant, a blocked pair, a stranger, a second open invite', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const out: Record<string, unknown> = {};
      for (const state of ['request', 'read_only', 'closed']) {
        const chat = await w.conversation(w.A, w.C, state);
        out[state] = await date(tx, w, w.A, { chat });
        await tx`DELETE FROM conversations WHERE id = ${chat}::uuid`;
      }
      await tx`UPDATE conversation_participants SET read_only_reason = 'restricted'
                WHERE conversation_id = ${w.chat}::uuid AND user_id = ${w.A}::uuid`;
      out.readOnlyParticipant = await date(tx, w, w.A);
      await tx`UPDATE conversation_participants SET read_only_reason = NULL, hidden_at = now()
                WHERE conversation_id = ${w.chat}::uuid AND user_id = ${w.A}::uuid`;
      out.hiddenParticipant = await date(tx, w, w.A);
      await tx`UPDATE conversation_participants SET hidden_at = NULL
                WHERE conversation_id = ${w.chat}::uuid AND user_id = ${w.A}::uuid`;
      out.stranger = await date(tx, w, w.C);
      await tx`SAVEPOINT b`;
      await tx`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${w.B}, ${w.A}, 'chat_actions')`;
      out.blocked = await date(tx, w, w.A);
      await tx`ROLLBACK TO SAVEPOINT b`;
      out.first = typeof (await date(tx, w, w.A));
      out.second = await date(tx, w, w.B);
      return out;
    });
    expect(seen).toEqual({
      request: '55000 not live',
      read_only: '55000 not live',
      closed: '55000 not live',
      readOnlyParticipant: '55000 not live',
      hiddenParticipant: '55000 not live',
      stranger: 'P0002 not found',
      // P-1017 (0294): a blocked pair is answered as a chat that is not live (MOD-09 rule 12).
      blocked: '55000 not live',
      first: 'string',
      second: '55000 open invite',
    });
  });

  test('rules 1 and 4 for both kinds: an inactive venue, a past start, an end before the start, a date with a capacity', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      return {
        venue: await date(tx, w, w.A, { venue: w.closedVenue }),
        past: await date(tx, w, w.A, { starts: inHours(-1) }),
        ends: await date(tx, w, w.A, { starts: inHours(24), ends: inHours(23) }),
        capacity: await as(tx, w.A, CREATE, [
          w.A,
          'date',
          'Coffee',
          w.venue,
          inHours(24),
          null,
          w.chat,
          null,
          10,
          null,
        ]),
      };
    });
    expect(seen).toEqual({
      venue: '22023 venue not usable',
      past: '22023 time in the past',
      ends: '22023 ends before it starts',
      capacity: '22023 invalid',
    });
  });

  test('a group event by the owner or an admin-role member, scheduled with the creator going; a plain member is refused, a non-member finds nothing (rules 3, 8)', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const byOwner = String(await event(tx, w, w.A));
      const byAdmin = typeof (await event(tx, w, w.E));
      const row = await meetupRow(tx, byOwner);
      const [rsvp] = await tx<{ status: string; join_rule: string }[]>`
        SELECT r.status::text AS status, m.join_rule::text AS join_rule FROM meetup_rsvps r
          JOIN meetups m ON m.id = r.meetup_id WHERE r.meetup_id = ${byOwner}::uuid AND r.user_id = ${w.A}::uuid`;
      return {
        status: row.status,
        rsvp: { ...rsvp },
        byAdmin,
        member: await event(tx, w, w.C),
        stranger: await event(tx, w, w.B),
      };
    });
    expect(seen).toEqual({
      status: 'scheduled',
      rsvp: { status: 'going', join_rule: 'verified_only' },
      byAdmin: 'string',
      member: '42501 permission',
      stranger: 'P0002 not found',
    });
  });

  test('answering a date: the invitee accepts or declines; the creator cannot answer their own; an expired invite is refused (rules 5, 7)', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await date(tx, w, w.A));
      const creator = await respond(tx, w.A, id, 'going');
      const maybe = await respond(tx, w.B, id, 'maybe');
      const going = await respond(tx, w.B, id, 'going');
      const [cal] = await tx<{ c: boolean }[]>`
        SELECT added_to_calendar AS c FROM meetup_rsvps WHERE meetup_id = ${id}::uuid AND user_id = ${w.B}::uuid`;
      await tx`DELETE FROM meetups WHERE id = ${id}::uuid`;
      const late = String(await date(tx, w, w.A));
      await tx`UPDATE meetups SET invite_expires_at = now() - interval '1 minute' WHERE id = ${late}::uuid`;
      const expired = await respond(tx, w.B, late, 'going');
      await tx`DELETE FROM meetups WHERE id = ${late}::uuid`;
      const no = String(await date(tx, w, w.A));
      const declined = await respond(tx, w.B, no, 'declined');
      return {
        creator,
        maybe,
        going,
        calendar: cal!.c,
        expired,
        declined,
        reason: (await meetupRow(tx, no)).cancel_reason_code,
      };
    });
    expect(seen).toEqual({
      creator: '42501 permission',
      maybe: '22023 invalid',
      going: 'going accepted',
      calendar: true,
      expired: '55000 expired',
      declined: 'declined cancelled',
      reason: 'member_cancelled',
    });
  });

  test('a new time: either person suggests a future one; the other accepts it and the meet-up moves (same length), the rest superseded; the proposer cannot accept their own (rule 6)', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await date(tx, w, w.A));
      const past = await propose(tx, w.B, id, inHours(-2));
      const stranger = await propose(tx, w.C, id, inHours(30));
      const first = String(await propose(tx, w.B, id, inHours(30)));
      const second = String(await propose(tx, w.B, id, inHours(36)));
      const status = (await meetupRow(tx, id)).status;
      const own = await respond(tx, w.B, id, 'going');
      const accepted = await respond(tx, w.A, id, 'going');
      const m = await meetupRow(tx, id);
      const proposals = await tx<{ id: string; status: string }[]>`
        SELECT id::text AS id, status FROM meetup_time_proposals WHERE meetup_id = ${id}::uuid`;
      const byId = Object.fromEntries(proposals.map((p) => [p.id, p.status]));
      return {
        past,
        stranger,
        status,
        own,
        accepted,
        moved: Math.abs(m.starts_at.getTime() - Date.parse(inHours(36))) < 60_000,
        length: m.ends_at.getTime() - m.starts_at.getTime(),
        first: byId[first],
        second: byId[second],
      };
    });
    expect(seen).toEqual({
      past: '22023 time in the past',
      stranger: 'P0002 not found',
      status: 'new_time_suggested',
      own: '42501 permission',
      accepted: 'going accepted',
      moved: true,
      length: 120 * 60_000,
      first: 'superseded',
      second: 'accepted',
    });
  });

  test('a group event under its join rule: verified only, approval, and a capacity that counts going only (rule 8)', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const verifiedOnly = String(await event(tx, w, w.A));
      const unverified = await respond(tx, w.D, verifiedOnly, 'going');
      const unverifiedMaybe = await respond(tx, w.D, verifiedOnly, 'maybe');
      const approve = String(await event(tx, w, w.A, { rule: 'approve' }));
      const asked = await respond(tx, w.C, approve, 'going');
      // The organiser approves (MOD-13-API-10's desk write, here by the owner); a second going keeps it.
      await tx`UPDATE meetup_rsvps SET status = 'going'
                WHERE meetup_id = ${approve}::uuid AND user_id = ${w.C}::uuid`;
      const approvedAgain = await respond(tx, w.C, approve, 'going');
      const small = String(await event(tx, w, w.A, { capacity: 2, rule: 'any_member' }));
      const maybe = await respond(tx, w.D, small, 'maybe');
      const second = await respond(tx, w.C, small, 'going');
      const third = await respond(tx, w.E, small, 'going');
      const again = await respond(tx, w.C, small, 'going');
      const stranger = await respond(tx, w.B, small, 'going');
      return {
        unverified,
        unverifiedMaybe,
        asked,
        approvedAgain,
        maybe,
        second,
        third,
        again,
        stranger,
      };
    });
    expect(seen).toEqual({
      unverified: '42501 verification required',
      unverifiedMaybe: 'maybe scheduled',
      asked: 'pending_approval scheduled',
      approvedAgain: 'going scheduled',
      maybe: 'maybe scheduled',
      second: 'going scheduled',
      third: '55000 full',
      again: 'going scheduled',
      stranger: 'P0002 not found',
    });
  });

  test('a date in a chat that is no longer live takes no answer and no new time, but can still be cancelled (review of #549)', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await date(tx, w, w.A));
      const out: Record<string, unknown> = {};
      await tx`SAVEPOINT s`;
      await tx`UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'unmatched'
                WHERE id = ${w.chat}::uuid`;
      out.closedAnswer = await respond(tx, w.B, id, 'going');
      out.closedPropose = await propose(tx, w.B, id, inHours(30));
      out.closedCancel = await cancel(tx, w.B, id);
      await tx`ROLLBACK TO SAVEPOINT s`;
      await tx`UPDATE conversation_participants SET read_only_reason = 'plan_lapsed'
                WHERE conversation_id = ${w.chat}::uuid AND user_id = ${w.B}::uuid`;
      out.readOnlyAnswer = await respond(tx, w.B, id, 'going');
      out.readOnlyPropose = await propose(tx, w.B, id, inHours(30));
      await tx`UPDATE conversation_participants SET read_only_reason = NULL
                WHERE conversation_id = ${w.chat}::uuid AND user_id = ${w.B}::uuid`;
      out.liveAgain = await respond(tx, w.B, id, 'going');
      return out;
    });
    expect(seen).toEqual({
      closedAnswer: '55000 not live',
      closedPropose: '55000 not live',
      closedCancel: 'cancelled',
      readOnlyAnswer: '55000 not live',
      readOnlyPropose: '55000 not live',
      liveAgain: 'going accepted',
    });
  });

  test('cancel: the creator or the date’s other person, a group’s owner or admin; safe to repeat; live check-ins cancelled; never after the end', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await date(tx, w, w.A));
      await tx`
        INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by)
        VALUES (${id}::uuid, ${w.A}::uuid, now() + interval '26 hours', now() + interval '26 hours 15 minutes')`;
      const stranger = await cancel(tx, w.C, id);
      const byInvitee = await cancel(tx, w.B, id);
      const repeat = await cancel(tx, w.B, id);
      const [checkin] = await tx<{ s: string }[]>`
        SELECT status::text AS s FROM safety_checkins WHERE meetup_id = ${id}::uuid`;
      const ev = String(await event(tx, w, w.A));
      const member = await cancel(tx, w.C, ev);
      const admin = await cancel(tx, w.E, ev);
      const over = String(await event(tx, w, w.A));
      await tx`UPDATE meetups SET starts_at = now() - interval '3 hours', ends_at = now() - interval '1 hour'
                WHERE id = ${over}::uuid`;
      const ended = await cancel(tx, w.A, over);
      return { stranger, byInvitee, repeat, checkin: checkin!.s, member, admin, ended };
    });
    expect(seen).toEqual({
      stranger: 'P0002 not found',
      byInvitee: 'cancelled',
      repeat: 'cancelled',
      checkin: 'cancelled',
      member: '42501 permission',
      admin: 'cancelled',
      ended: '55000 not open',
    });
  });

  test('rule 29: cancel_meetups_for_pair cancels only the actor’s open dates with that member, and the actor is always the caller', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const ab = String(await date(tx, w, w.A));
      const cd = await w.conversation(w.C, w.E);
      const other = String(await date(tx, w, w.C, { chat: cd }));
      const ev = String(await event(tx, w, w.A));
      const forged = await as(tx, w.A, 'SELECT cancel_meetups_for_pair($1::uuid, $2::uuid)', [
        w.C,
        w.E,
      ]);
      const self = await as(tx, w.A, 'SELECT cancel_meetups_for_pair($1::uuid, $2::uuid)', [
        w.A,
        w.A,
      ]);
      const pair = (other: string) =>
        as(tx, w.A, 'SELECT cancel_meetups_for_pair($1::uuid, $2::uuid)', [w.A, other]);
      // Only after a block, as MOD-09's flow calls it: no member labels their own dates unsafe.
      const unblocked = await pair(w.B);
      const stillOpen = (await meetupRow(tx, ab)).status;
      await tx`INSERT INTO blocks (blocker_id, blocked_id, surface)
               VALUES (${w.A}, ${w.B}, 'chat_actions'), (${w.A}, ${w.E}, 'chat_actions')`;
      const none = await pair(w.E);
      const count = await pair(w.B);
      return {
        forged,
        self,
        unblocked,
        stillOpen,
        none,
        count,
        ab: (await meetupRow(tx, ab)).status,
        reason: (await meetupRow(tx, ab)).cancel_reason_code,
        other: (await meetupRow(tx, other)).status,
        event: (await meetupRow(tx, ev)).status,
      };
    });
    expect(seen).toEqual({
      forged: '42501 actor mismatch',
      self: '22023 invalid',
      unblocked: '55000 not blocked',
      stillOpen: 'proposed',
      none: 0,
      count: 1,
      ab: 'cancelled',
      // 0242 (P-0850): member_cancelled, so the other member never reads a block (MOD-09 rule 12).
      reason: 'member_cancelled',
      other: 'proposed',
      event: 'scheduled',
    });
  });

  test('every write checks its actor: another member’s id is refused (the 0007 guard; the no-member branch is the login check of send_message())', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await date(tx, w, w.A));
      return {
        create: await as(tx, w.B, CREATE, [
          w.A,
          'date',
          'Coffee',
          w.venue,
          inHours(24),
          null,
          w.chat,
          null,
          null,
          null,
        ]),
        respond: await as(
          tx,
          w.A,
          `SELECT * FROM respond_meetup($1::uuid, $2::uuid, 'going', false)`,
          [w.B, id],
        ),
        propose: await as(
          tx,
          w.A,
          'SELECT * FROM propose_meetup_time($1::uuid, $2::uuid, $3::timestamptz)',
          [w.B, id, inHours(30)],
        ),
        cancel: await as(tx, w.B, `SELECT cancel_meetup($1::uuid, $2::uuid, NULL)`, [w.A, id]),
      };
    });
    expect(seen).toEqual({
      create: '42501 actor mismatch',
      respond: '42501 actor mismatch',
      propose: '42501 actor mismatch',
      cancel: '42501 actor mismatch',
    });
  });

  test('the five writes are definers with a pinned search_path, run by the member API only; the two helpers are for them alone', async () => {
    const rows = await owner<
      {
        name: string;
        definer: boolean;
        config: string[] | null;
        api: boolean;
        worker: boolean;
        pub: boolean;
      }[]
    >`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
             has_function_privilege('app_readonly', p.oid, 'EXECUTE') AS pub
        FROM pg_proc p
       WHERE p.proname IN ('create_meetup', 'respond_meetup', 'propose_meetup_time', 'cancel_meetup',
                           'cancel_meetups_for_pair', 'meetup_actor_guard', 'meetup_date_live',
                           'meetup_visible_to')
       ORDER BY p.proname`;
    const write = {
      definer: true,
      config: ['search_path=public, pg_temp'],
      api: true,
      worker: false,
      pub: false,
    };
    const helper = {
      definer: false,
      config: ['search_path=public, pg_temp'],
      api: false,
      worker: false,
      pub: false,
    };
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { name: 'cancel_meetup', ...write },
      { name: 'cancel_meetups_for_pair', ...write },
      { name: 'create_meetup', ...write },
      { name: 'meetup_actor_guard', ...helper },
      { name: 'meetup_date_live', ...helper },
      { name: 'meetup_visible_to', ...helper },
      { name: 'propose_meetup_time', ...write },
      { name: 'respond_meetup', ...write },
    ]);
  });
});

describe.skipIf(!ready)('migration 0154: the paths the review of #549 pinned', () => {
  const proposals = async (tx: Tx, meetup: string) =>
    Object.fromEntries(
      (
        await tx<{ id: string; status: string }[]>`
          SELECT id::text AS id, status FROM meetup_time_proposals WHERE meetup_id = ${meetup}::uuid`
      ).map((p) => [p.id, p.status]),
    );
  const checkinOf = async (tx: Tx, meetup: string, user: string) => {
    await tx`INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by)
             VALUES (${meetup}::uuid, ${user}::uuid, now() + interval '26 hours',
                     now() + interval '26 hours 15 minutes')`;
  };
  const checkinStatus = async (tx: Tx, meetup: string) =>
    (
      await tx<{ s: string }[]>`
        SELECT status::text AS s FROM safety_checkins WHERE meetup_id = ${meetup}::uuid`
    ).map((r) => r.s);

  test('create: an expired invite does not hold the chat; a first message takes a slot and is refused under a new_conversations restriction; the invite expiry is its key; a paused group is not found', async () => {
    const seen = await withRemoteConfigForTest({ 'meetup.invite_expiry_hours': 12 }, () =>
      rolledBack(async (tx) => {
        const w = await world(tx);
        const old = String(await date(tx, w, w.A));
        await tx`UPDATE meetups SET invite_expires_at = now() - interval '1 minute' WHERE id = ${old}::uuid`;
        const fresh = String(await date(tx, w, w.B));
        const [m] = await tx<
          { e: Date }[]
        >`SELECT invite_expires_at AS e FROM meetups WHERE id = ${fresh}::uuid`;
        // A chat where C has not written yet: the date is their first message.
        const ac = await w.conversation(w.A, w.C);
        await tx`UPDATE conversation_participants SET holds_slot = false, slot_acquired_at = NULL
                  WHERE conversation_id = ${ac}::uuid AND user_id = ${w.C}::uuid`;
        await tx`SAVEPOINT r`;
        await tx`INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code)
                 VALUES (${w.C}::uuid, 'restricted', '{new_conversations}', 'moderator', 'test')`;
        const restricted = await date(tx, w, w.C, { chat: ac });
        await tx`ROLLBACK TO SAVEPOINT r`;
        const slotted = typeof (await date(tx, w, w.C, { chat: ac }));
        const [slot] = await tx<{ h: boolean }[]>`
          SELECT holds_slot AS h FROM conversation_participants
           WHERE conversation_id = ${ac}::uuid AND user_id = ${w.C}::uuid`;
        await tx`UPDATE groups SET status = 'paused' WHERE id = ${w.group}::uuid`;
        const paused = await event(tx, w, w.A);
        return {
          fresh: typeof fresh,
          expiry: m!.e.getTime(),
          restricted,
          slotted,
          slot: slot!.h,
          paused,
        };
      }),
    );
    expect(Math.abs(seen.expiry - (Date.now() + 12 * HOUR))).toBeLessThan(60_000);
    expect({ ...seen, expiry: 0 }).toEqual({
      fresh: 'string',
      expiry: 0,
      restricted: '42501 restricted',
      slotted: 'string',
      slot: true,
      paused: 'P0002 not found',
    });
  });

  test('respond: only an answer status; never after the end; a decline cancels live check-ins; acceptance clears the invite expiry', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await date(tx, w, w.A));
      const out: Record<string, unknown> = {};
      for (const status of ['invited', 'pending_approval', 'waitlist']) {
        out[status] = await respond(tx, w.B, id, status);
      }
      await respond(tx, w.B, id, 'going');
      out.expiry = (await meetupRow(tx, id)).invite_expires_at;
      await tx`UPDATE meetups SET starts_at = now() - interval '3 hours', ends_at = now() - interval '1 hour'
                WHERE id = ${id}::uuid`;
      out.ended = await respond(tx, w.B, id, 'declined');
      await tx`DELETE FROM meetups WHERE id = ${id}::uuid`;
      const no = String(await date(tx, w, w.A));
      await checkinOf(tx, no, w.A);
      await respond(tx, w.B, no, 'declined');
      out.checkins = await checkinStatus(tx, no);
      return out;
    });
    expect(seen).toEqual({
      invited: '22023 invalid',
      pending_approval: '22023 invalid',
      waitlist: '22023 invalid',
      expiry: null,
      ended: '55000 not open',
      checkins: ['cancelled'],
    });
  });

  test('accepting a new time: refused once it has passed; keeps the meet-up’s own length; supersedes every other pending proposal', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      // Three hours long, not the default. Both ends from one clock reading (P-0745): two calls of
      // inHours() could straddle a millisecond and make the length 3 h + 1 ms.
      const t0 = Date.now();
      const at = (h: number) => new Date(t0 + h * HOUR).toISOString();
      const id = String(await date(tx, w, w.A, { starts: at(24), ends: at(27) }));
      const mine = String(await propose(tx, w.A, id, inHours(28)));
      const theirs = String(await propose(tx, w.B, id, inHours(40)));
      // An older pending proposal of A's, as a second device might leave it.
      await tx`UPDATE meetup_time_proposals SET status = 'pending' WHERE id = ${mine}::uuid`;
      await tx`SAVEPOINT p`;
      await tx`UPDATE meetup_time_proposals SET starts_at = now() - interval '1 hour' WHERE id = ${theirs}::uuid`;
      const past = await respond(tx, w.A, id, 'going');
      await tx`ROLLBACK TO SAVEPOINT p`;
      const accepted = await respond(tx, w.A, id, 'going');
      const m = await meetupRow(tx, id);
      return {
        past,
        accepted,
        length: m.ends_at.getTime() - m.starts_at.getTime(),
        p: await proposals(tx, id),
        mine,
        theirs,
      };
    });
    expect([seen.past, seen.accepted, seen.length]).toEqual([
      '22023 time in the past',
      'going accepted',
      3 * HOUR,
    ]);
    expect([seen.p[seen.mine], seen.p[seen.theirs]]).toEqual(['superseded', 'accepted']);
  });

  test('propose: an earlier pending proposal is superseded at once; refused on a cancelled date or an expired invite', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await date(tx, w, w.A));
      const first = String(await propose(tx, w.B, id, inHours(30)));
      const second = String(await propose(tx, w.A, id, inHours(31)));
      const after = await proposals(tx, id);
      await tx`SAVEPOINT x`;
      await tx`UPDATE meetups SET status = 'proposed', invite_expires_at = now() - interval '1 minute' WHERE id = ${id}::uuid`;
      const expired = await propose(tx, w.B, id, inHours(32));
      await tx`ROLLBACK TO SAVEPOINT x`;
      await cancel(tx, w.A, id);
      const cancelled = await propose(tx, w.B, id, inHours(32));
      return {
        first: after[first],
        second: after[second],
        expired,
        cancelled,
        declined: (await proposals(tx, id))[second],
      };
    });
    expect(seen).toEqual({
      first: 'superseded',
      second: 'pending',
      expired: '55000 not open',
      cancelled: '55000 not open',
      // cancel: pending proposals become declined
      declined: 'declined',
    });
  });

  test('the pair cancel: an ended date is left as it is; live check-ins of a cancelled date are cancelled', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const live = String(await date(tx, w, w.A));
      await checkinOf(tx, live, w.A);
      const cd = await w.conversation(w.A, w.C);
      const ended = String(await date(tx, w, w.A, { chat: cd }));
      await tx`UPDATE meetups SET starts_at = now() - interval '3 hours', ends_at = now() - interval '1 hour'
                WHERE id = ${ended}::uuid`;
      await tx`INSERT INTO blocks (blocker_id, blocked_id, surface)
               VALUES (${w.A}, ${w.B}, 'chat_actions'), (${w.A}, ${w.C}, 'chat_actions')`;
      const b = await as(tx, w.A, 'SELECT cancel_meetups_for_pair($1::uuid, $2::uuid)', [w.A, w.B]);
      const c = await as(tx, w.A, 'SELECT cancel_meetups_for_pair($1::uuid, $2::uuid)', [w.A, w.C]);
      return {
        b,
        c,
        checkins: await checkinStatus(tx, live),
        ended: (await meetupRow(tx, ended)).status,
      };
    });
    expect(seen).toEqual({ b: 1, c: 0, checkins: ['cancelled'], ended: 'proposed' });
  });

  test('live and visible: a hidden participant cannot answer a date; a group member blocked by the event’s creator finds nothing', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await date(tx, w, w.A));
      await tx`UPDATE conversation_participants SET hidden_at = now()
                WHERE conversation_id = ${w.chat}::uuid AND user_id = ${w.B}::uuid`;
      const hidden = await respond(tx, w.B, id, 'going');
      const ev = String(await event(tx, w, w.A, { rule: 'any_member' }));
      await tx`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${w.A}, ${w.C}, 'group')`;
      const blocked = await respond(tx, w.C, ev, 'going');
      return { hidden, blocked };
    });
    expect(seen).toEqual({ hidden: '55000 not live', blocked: 'P0002 not found' });
  });
});
