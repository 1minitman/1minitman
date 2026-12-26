import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0142_meetup_access.sql (MOD-13-DB-followup-meetup-rls, P-0543; TRX-328;
// GAP-MOD13-13) with roles.sql: row-level security on the meet-up and safety tables, rule 19's
// blocked pairs, and LG5's token read (meetup_share_view, meetup_share_viewed). Each case runs in
// an owner transaction that is rolled back; the member is the API login's role with app.user_id.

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

/** `body` as `role` (with `memberId` set when given): its value, or the error code. */
const as = async <T>(tx: Tx, role: string, memberId: string | null, body: () => Promise<T>) => {
  await tx`SAVEPOINT s`;
  try {
    await tx`SELECT set_config('app.user_id', ${memberId ?? ''}, true)`;
    await tx.unsafe(`SET LOCAL ROLE ${role}`);
    const value = await body();
    await tx`RESET ROLE`;
    await tx`SELECT set_config('app.user_id', '', true)`;
    await tx`RELEASE SAVEPOINT s`;
    return value;
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT s`;
    return (error as { code?: string }).code ?? 'error';
  }
};
const asMember = <T>(tx: Tx, memberId: string, body: () => Promise<T>) =>
  as(tx, 'app_api', memberId, body);

const TOKEN = Buffer.alloc(32, 9);

/**
 * The fixture. A and B have a date (their conversation), B invited; A also runs a group event in
 * a group where C and D are active members, with A and C going; D and A are a blocked pair; E is
 * a stranger. A has a check-in for the date with a coarse location, a verified phone, an active
 * trusted contact with a share link for the date, feedback, an escalation and a staff step.
 */
const world = async (tx: Tx, over: { dateEndsHoursAgo?: number } = {}) => {
  const person = async (name: string) => {
    n += 1;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO users (email, first_name, country, is_verified, verified_at)
      VALUES (${`mra.${run}.${n}@example.test`}, ${name}, 'NG', true, now())
      RETURNING id::text AS id`;
    return row!.id;
  };
  const [A, B, C, D, E, F] = [
    await person('Ada'),
    await person('Bola'),
    await person('Chi'),
    await person('Dayo'),
    await person('Emeka'),
    await person('Funmi'),
  ];
  // P-1030 (0299): LG5 names the match by nickname, never by the legal first name.
  await tx`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
    VALUES (${B}, 'Bee', DATE '1995-01-01', 'woman', 'men', 'long_term')`;
  const [admin] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
    VALUES (${`mra.${run}.${n}@1minit.com`}, 'Synthetic Desk', 'Desk', 'active', 'not-a-real-hash')
    RETURNING id::text AS id`;
  const [venue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location)
    VALUES ('Synthetic cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
    RETURNING id::text AS id`;
  const [low, high] = A < B ? [A, B] : [B, A];
  const [conversation] = await tx<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state)
    VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
  await tx`
    INSERT INTO conversation_participants (conversation_id, user_id)
    VALUES (${conversation!.id}, ${A}), (${conversation!.id}, ${B})`;
  const ends = new Date(Date.now() - (over.dateEndsHoursAgo ?? -2) * HOUR);
  const [date] = await tx<{ id: string }[]>`
    INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at, status)
    VALUES ('date', 'Coffee', ${A}, ${conversation!.id}, ${venue!.id},
            ${new Date(ends.getTime() - 2 * HOUR)}, ${ends}, 'scheduled')
    RETURNING id::text AS id`;
  await tx`INSERT INTO meetup_rsvps (meetup_id, user_id) VALUES (${date!.id}, ${B})`;
  await tx`
    INSERT INTO meetup_time_proposals (meetup_id, proposed_by, starts_at)
    VALUES (${date!.id}, ${B}, ${ends})`;
  const [group] = await tx<{ id: string }[]>`
    INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
    VALUES (${A}, ${`Readers ${word}`}, 'active', now()) RETURNING id::text AS id`;
  for (const member of [A, C, D, F]) {
    await tx`
      INSERT INTO group_members (group_id, user_id, status, joined_at)
      VALUES (${group!.id}, ${member}, 'active', now())
      ON CONFLICT (group_id, user_id) DO UPDATE SET status = 'active'`;
  }
  const [event] = await tx<{ id: string }[]>`
    INSERT INTO meetups (kind, title, created_by, group_id, venue_id, starts_at, ends_at, capacity, status)
    VALUES ('group', 'Book club', ${A}, ${group!.id}, ${venue!.id},
            now() + interval '2 days', now() + interval '2 days 2 hours', 20, 'scheduled')
    RETURNING id::text AS id`;
  await tx`
    INSERT INTO meetup_rsvps (meetup_id, user_id, status)
    VALUES (${event!.id}, ${A}, 'going'), (${event!.id}, ${C}, 'going'), (${event!.id}, ${F}, 'going')`;
  await tx`
    INSERT INTO blocks (blocker_id, blocked_id, surface)
    VALUES (${D}, ${A}, 'group'), (${C}, ${F}, 'group')`;
  const [checkin] = await tx<{ id: string }[]>`
    INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by, last_coarse_location)
    VALUES (${date!.id}, ${A}, ${ends}, ${new Date(ends.getTime() + 15 * 60_000)},
            'SRID=4326;POINT(3.42193 6.42817)')
    RETURNING id::text AS id`;
  await tx`
    INSERT INTO phone_numbers (user_id, e164, country, verified_at)
    VALUES (${A}, '+2348031234567', 'NG', now())`;
  const [contact] = await tx<{ id: string }[]>`
    INSERT INTO trusted_contacts (user_id, name, phone, status, opted_in_at)
    VALUES (${A}, 'Sister', '+2348000000001', 'active', now()) RETURNING id::text AS id`;
  const [share] = await tx<{ id: string }[]>`
    INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
    VALUES (${date!.id}, ${A}, ${contact!.id}, ${TOKEN}, ${new Date(ends.getTime() + 24 * HOUR)})
    RETURNING id::text AS id`;
  await tx`INSERT INTO meetup_feedback (meetup_id, user_id, feeling) VALUES (${date!.id}, ${A}, 'great')`;
  const [escalation] = await tx<{ id: string }[]>`
    INSERT INTO safety_escalations (user_id, kind, checkin_id, meetup_id)
    VALUES (${A}, 'missed_checkin', ${checkin!.id}, ${date!.id}) RETURNING id::text AS id`;
  await tx`
    INSERT INTO safety_escalation_updates (escalation_id, admin_id, kind)
    VALUES (${escalation!.id}, ${admin!.id}, 'acknowledged')`;
  return {
    A,
    B,
    C,
    D,
    E,
    F,
    date: date!.id,
    event: event!.id,
    checkin: checkin!.id,
    contact: contact!.id,
    share: share!.id,
    escalation: escalation!.id,
  };
};

type World = Awaited<ReturnType<typeof world>>;

/** What one member reads of the fixture's rows, table by table. */
const readsOf = async (tx: Tx, w: World, member: string) =>
  asMember(tx, member, async () => {
    const ids = [w.date, w.event];
    const meetups = await tx<{ title: string }[]>`
      SELECT title FROM meetups WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[]) ORDER BY title`;
    const rsvps = await tx<{ user_id: string; meetup_id: string }[]>`
      SELECT user_id::text AS user_id, meetup_id::text AS meetup_id FROM meetup_rsvps
       WHERE meetup_id = ANY(${`{${ids.join(',')}}`}::uuid[])`;
    const count = async (table: string, column: string, id: string) =>
      Number(
        (
          await tx.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1::uuid`, [
            id,
          ])
        )[0]!.n,
      );
    return {
      meetups: meetups.map((r) => r.title),
      rsvps: rsvps.map((r) => `${r.meetup_id === w.date ? 'date' : 'event'}:${r.user_id}`).sort(),
      proposals: await count('meetup_time_proposals', 'meetup_id', w.date),
      feedback: await count('meetup_feedback', 'meetup_id', w.date),
      checkins: await count('safety_checkins', 'meetup_id', w.date),
      shares: await count('meetup_shares', 'meetup_id', w.date),
      escalations: await count('safety_escalations', 'id', w.escalation),
      updates: await count('safety_escalation_updates', 'escalation_id', w.escalation),
    };
  });

const viewOf = (tx: Tx) =>
  as(tx, 'app_api', null, () =>
    tx<Record<string, unknown>[]>`SELECT * FROM meetup_share_view(${TOKEN})`.then((r) =>
      r.map((x) => ({ ...x })),
    ),
  );

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0142: meet-up row-level security and the LG5 token read', () => {
  test('row security is on (not forced) for the eight member tables', async () => {
    const names = [
      'meetup_feedback',
      'meetup_rsvps',
      'meetup_shares',
      'meetup_time_proposals',
      'meetups',
      'safety_checkins',
      'safety_escalation_updates',
      'safety_escalations',
    ];
    const rows = await owner<{ name: string; on: boolean; forced: boolean }[]>`
      SELECT relname AS name, relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class
       WHERE relname = ANY(${`{${names.join(',')}}`}::text[]) AND relkind = 'r' ORDER BY relname`;
    expect(rows.map((r) => ({ ...r }))).toEqual(
      names.map((name) => ({ name, on: true, forced: false })),
    );
  });

  test('the creator reads all of their own: both meet-ups, every RSVP, their check-in, share, feedback and escalation; never the desk timeline', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      return { w, a: await readsOf(tx, w, w.A) };
    });
    expect(seen.a).toEqual({
      meetups: ['Book club', 'Coffee'],
      rsvps: [
        `date:${seen.w.B}`,
        `event:${seen.w.A}`,
        `event:${seen.w.C}`,
        `event:${seen.w.F}`,
      ].sort(),
      proposals: 1,
      feedback: 1,
      checkins: 1,
      shares: 1,
      escalations: 1,
      updates: 0,
    });
  });

  test("the date's other person reads the date, its RSVP and proposal, never A's check-in, share, feedback or escalation", async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      return { w, b: await readsOf(tx, w, w.B) };
    });
    expect(seen.b).toEqual({
      meetups: ['Coffee'],
      rsvps: [`date:${seen.w.B}`],
      proposals: 1,
      feedback: 0,
      checkins: 0,
      shares: 0,
      escalations: 0,
      updates: 0,
    });
  });

  test('blocked pairs (MOD-12 rule 19, not MOD-13 rule 19): a group member reads the event and who is going, except a member they blocked; a member blocked with the creator sees neither; a stranger nothing', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      return {
        w,
        c: await readsOf(tx, w, w.C),
        d: await readsOf(tx, w, w.D),
        e: await readsOf(tx, w, w.E),
      };
    });
    expect(seen.c).toMatchObject({
      meetups: ['Book club'],
      rsvps: [`event:${seen.w.A}`, `event:${seen.w.C}`].sort(),
      proposals: 0,
    });
    expect(seen.d).toMatchObject({ meetups: [], rsvps: [] });
    expect(seen.e).toMatchObject({ meetups: [], rsvps: [], proposals: 0, checkins: 0 });
  });

  test('only an active membership reads a group event: a member who left or was removed, or is banned, pending or invited, reads no event, RSVP or proposal', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      // G: a group member with no RSVP (an RSVP is its own way in), who never blocked anyone.
      n += 1;
      const [g] = await tx<{ id: string }[]>`
        INSERT INTO users (email, first_name, country, is_verified, verified_at)
        VALUES (${`mra.${run}.${n}@example.test`}, 'Gbenga', 'NG', true, now())
        RETURNING id::text AS id`;
      const G = g!.id;
      const [group] = await tx<{ group_id: string }[]>`
        SELECT group_id::text AS group_id FROM meetups WHERE id = ${w.event}::uuid`;
      await tx`
        INSERT INTO meetup_time_proposals (meetup_id, proposed_by, starts_at)
        VALUES (${w.event}, ${w.A}, now() + interval '3 days')`;
      const readsOfG = async () => {
        const reads = await readsOf(tx, w, G);
        if (typeof reads === 'string') throw new Error(reads);
        const proposals = await asMember(tx, G, async () =>
          Number(
            (
              await tx<{ n: number }[]>`
                SELECT count(*)::int AS n FROM meetup_time_proposals
                 WHERE meetup_id = ${w.event}::uuid`
            )[0]!.n,
          ),
        );
        return { meetups: reads.meetups, rsvps: reads.rsvps.length, proposals };
      };
      const out: Record<string, unknown> = {};
      for (const status of ['left', 'removed', 'banned', 'pending_approval', 'invited', 'active']) {
        await tx`
          INSERT INTO group_members (group_id, user_id, status, joined_at, left_at)
          VALUES (${group!.group_id}, ${G}, ${status}::group_member_status_t, now(),
                  CASE WHEN ${status} IN ('left', 'removed', 'banned') THEN now() END)
          ON CONFLICT (group_id, user_id) DO UPDATE
            SET status = EXCLUDED.status, left_at = EXCLUDED.left_at`;
        out[status] = await readsOfG();
      }
      return out;
    });
    const none = { meetups: [], rsvps: 0, proposals: 0 };
    expect(seen).toEqual({
      left: none,
      removed: none,
      banned: none,
      pending_approval: none,
      invited: none,
      // The control: active, G reads the event, who is going (A, C, F) and the proposal.
      active: { meetups: ['Book club'], rsvps: 3, proposals: 1 },
    });
  });

  test('a date is read through its own conversation only: a participant of another conversation reads no date, RSVP or proposal', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      // E and B have their own open conversation; E is in none of the date's.
      const [low, high] = w.E < w.B ? [w.E, w.B] : [w.B, w.E];
      const [other] = await tx<{ id: string }[]>`
        INSERT INTO conversations (kind, user_a, user_b, state)
        VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
      await tx`
        INSERT INTO conversation_participants (conversation_id, user_id)
        VALUES (${other!.id}, ${w.E}), (${other!.id}, ${w.B})`;
      return { e: await readsOf(tx, w, w.E), b: await readsOf(tx, w, w.B) };
    });
    expect(seen.e).toMatchObject({ meetups: [], rsvps: [], proposals: 0 });
    // B, in both conversations, still reads the date (the control).
    expect(seen.b).toMatchObject({ meetups: ['Coffee'], proposals: 1 });
  });

  test('with no member set, the member API reads nothing', async () => {
    const counts = await rolledBack(async (tx) => {
      await world(tx);
      return as(tx, 'app_api', null, async () => {
        const out: number[] = [];
        for (const table of [
          'meetups',
          'meetup_rsvps',
          'safety_checkins',
          'meetup_shares',
          'safety_escalations',
        ]) {
          out.push(Number((await tx.unsafe(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n));
        }
        return out;
      });
    });
    expect(counts).toEqual([0, 0, 0, 0, 0]);
  });

  test('rule 18: LG5 before a missed check-in: time, place and the match; no phone, no location', async () => {
    const rows = await rolledBack(async (tx) => {
      await world(tx);
      return viewOf(tx);
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      meetup_title: 'Coffee',
      venue_name: 'Synthetic cafe',
      venue_area: 'Lekki',
      venue_longitude: 3.4219,
      venue_latitude: 6.4281,
      match_nickname: 'Bee',
      match_verified: true,
      alerted: false,
      member_phone: null,
      coarse_longitude: null,
      coarse_latitude: null,
    });
  });

  test('rule 18: LG5 after a missed check-in: the member’s verified number and a rounded coarse location', async () => {
    const rows = await rolledBack(async (tx) => {
      const w = await world(tx);
      await tx`UPDATE safety_checkins SET status = 'alerted', alert_sent_at = now() WHERE id = ${w.checkin}`;
      return viewOf(tx);
    });
    expect(rows[0]).toMatchObject({
      alerted: true,
      member_phone: '+2348031234567',
      coarse_longitude: 3.42,
      coarse_latitude: 6.43,
    });
  });

  test('a revoked, expired, cancelled, opted-out or long-ended share shows nothing', async () => {
    const cases: Record<string, unknown[] | string> = {};
    const variant = async (
      name: string,
      change: (tx: Tx, w: World) => Promise<unknown>,
      ago?: number,
    ) => {
      cases[name] = await rolledBack(async (tx) => {
        const w = await world(tx, ago === undefined ? {} : { dateEndsHoursAgo: ago });
        await change(tx, w);
        return viewOf(tx);
      });
    };
    await variant(
      'revoked',
      (tx, w) => tx`UPDATE meetup_shares SET revoked_at = now() WHERE id = ${w.share}`,
    );
    await variant(
      'expired',
      (tx, w) =>
        tx`UPDATE meetup_shares SET expires_at = now() - interval '1 minute' WHERE id = ${w.share}`,
    );
    await variant(
      'cancelled',
      (tx, w) =>
        tx`UPDATE meetups SET status = 'cancelled', cancelled_at = now() WHERE id = ${w.date}`,
    );
    await variant(
      'opted out',
      (tx, w) =>
        tx`UPDATE trusted_contacts SET status = 'opted_out', opted_out_at = now() WHERE id = ${w.contact}`,
    );
    // Ended 25 hours ago: past share_link.expiry_hours_after (24) even with a later expires_at.
    await variant(
      'long ended',
      (tx, w) =>
        tx`UPDATE meetup_shares SET expires_at = now() + interval '1 day' WHERE id = ${w.share}`,
      25,
    );
    // Ended 23 hours ago: still inside the window.
    await variant(
      'recently ended',
      (tx, w) =>
        tx`UPDATE meetup_shares SET expires_at = now() + interval '1 day' WHERE id = ${w.share}`,
      23,
    );
    expect(
      Object.fromEntries(
        Object.entries(cases).map(([k, v]) => [k, Array.isArray(v) ? v.length : v]),
      ),
    ).toEqual({
      revoked: 0,
      expired: 0,
      cancelled: 0,
      'opted out': 0,
      'long ended': 0,
      'recently ended': 1,
    });
  });

  test('a view never writes; counting a view is its own call, and only for a share that shows', async () => {
    const state = await rolledBack(async (tx) => {
      const w = await world(tx);
      const counts = async () =>
        (
          await tx<{ view_count: number; seen: boolean }[]>`
          SELECT view_count, first_viewed_at IS NOT NULL AS seen FROM meetup_shares WHERE id = ${w.share}`
        )[0];
      await viewOf(tx);
      await viewOf(tx);
      const afterReads = await counts();
      const counted = await as(tx, 'app_api', null, () =>
        tx<{ ok: boolean }[]>`SELECT meetup_share_viewed(${TOKEN}) AS ok`.then((r) => r[0]!.ok),
      );
      const afterCount = await counts();
      await tx`UPDATE meetup_shares SET revoked_at = now() WHERE id = ${w.share}`;
      const refused = await as(tx, 'app_api', null, () =>
        tx<{ ok: boolean }[]>`SELECT meetup_share_viewed(${TOKEN}) AS ok`.then((r) => r[0]!.ok),
      );
      const afterRevoked = await counts();
      const volatility = await tx<{ name: string; v: string }[]>`
        SELECT proname AS name, provolatile AS v FROM pg_proc
         WHERE proname IN ('meetup_share_view', 'meetup_share_viewed') ORDER BY proname`;
      return {
        afterReads,
        counted,
        afterCount,
        refused,
        afterRevoked,
        volatility: volatility.map((r) => ({ ...r })),
      };
    });
    expect(state.afterReads).toEqual({ view_count: 0, seen: false });
    expect(state.counted).toBe(true);
    expect(state.afterCount).toEqual({ view_count: 1, seen: true });
    expect(state.refused).toBe(false);
    expect(state.afterRevoked).toEqual({ view_count: 1, seen: true });
    expect(state.volatility).toEqual([
      { name: 'meetup_share_view', v: 's' },
      { name: 'meetup_share_viewed', v: 'v' },
    ]);
  });

  test('the token functions and meetup_visible: definers with a pinned search_path, run by the member API only', async () => {
    const rows = await owner<
      {
        name: string;
        definer: boolean;
        config: string[] | null;
        api: boolean;
        readonly: boolean;
        worker: boolean;
      }[]
    >`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_readonly', p.oid, 'EXECUTE') AS readonly,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker
        FROM pg_proc p
       WHERE p.proname IN ('meetup_share_view', 'meetup_share_viewed', 'meetup_visible')
       ORDER BY p.proname`;
    expect(rows.map((r) => ({ ...r }))).toEqual(
      ['meetup_share_view', 'meetup_share_viewed', 'meetup_visible'].map((name) => ({
        name,
        definer: true,
        config: ['search_path=public, pg_temp'],
        api: true,
        readonly: false,
        worker: false,
      })),
    );
  });
});
