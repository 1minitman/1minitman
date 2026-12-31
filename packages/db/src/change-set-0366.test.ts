import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0366_meetup_update_audience.sql (P-1365, TRX-1140, GAP-MOD13-11):
// `meetup_update_audience()` returns the members a meetup.updated frame may go to, exactly those
// `meetup_visible_to()` shows the meet-up to among its parties, so a block-cancelled date reaches
// its creator and never the other member of the pair, whose own read shows nothing either; a
// non-party member is refused. `meetup_pair_cancelled_now()` returns the pair's dates cancelled in
// the current transaction only, and refuses a member outside the pair. Both are server-internal:
// the member API, the console's API and the worker may run them, PUBLIC may not. Rows are seeded
// in an owner transaction that is always rolled back.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end());

const migration = readFileSync(
  new URL('../migrations/0366_meetup_update_audience.sql', import.meta.url),
  'utf8',
);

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

/** `body` as `role` with `memberId` as the member context (none when null); an error's code. */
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

const run = crypto.randomUUID().slice(0, 8);
let n = 0;

/**
 * A creates a date with B (their conversation, B's RSVP). C runs a group event: X is an active
 * member going, Z going but has left the group, Y an active member without an RSVP. O is a member
 * with nothing to do with either.
 */
const world = async (tx: Tx) => {
  const person = async () => {
    n += 1;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO users (email, first_name, country, is_verified, verified_at)
      VALUES (${`p1365.${run}.${n}@example.test`}, 'Synthetic', 'NG', true, now())
      RETURNING id::text AS id`;
    return row!.id;
  };
  const [A, B, C, X, Y, Z, O] = [
    await person(),
    await person(),
    await person(),
    await person(),
    await person(),
    await person(),
    await person(),
  ];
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
  const [date] = await tx<{ id: string }[]>`
    INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at, status)
    VALUES ('date', 'Coffee', ${A}, ${conversation!.id}, ${venue!.id},
            now() + interval '1 day', now() + interval '1 day 2 hours', 'scheduled')
    RETURNING id::text AS id`;
  await tx`INSERT INTO meetup_rsvps (meetup_id, user_id) VALUES (${date!.id}, ${B})`;
  const [group] = await tx<{ id: string }[]>`
    INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
    VALUES (${C}, 'Synthetic group', 'active', now()) RETURNING id::text AS id`;
  for (const [member, status] of [
    [C, 'active'],
    [X, 'active'],
    [Y, 'active'],
    [Z, 'left'],
  ] as const) {
    await tx`
      INSERT INTO group_members (group_id, user_id, status, joined_at)
      VALUES (${group!.id}, ${member}, ${status}, now())
      ON CONFLICT (group_id, user_id) DO UPDATE SET status = EXCLUDED.status`;
  }
  const [event] = await tx<{ id: string }[]>`
    INSERT INTO meetups (kind, title, created_by, group_id, venue_id, starts_at, ends_at, capacity, status)
    VALUES ('group', 'Book club', ${C}, ${group!.id}, ${venue!.id},
            now() + interval '2 days', now() + interval '2 days 2 hours', 20, 'scheduled')
    RETURNING id::text AS id`;
  await tx`
    INSERT INTO meetup_rsvps (meetup_id, user_id, status)
    VALUES (${event!.id}, ${X}, 'going'), (${event!.id}, ${Z}, 'going')`;
  return { A, B, C, X, Y, Z, O, date: date!.id, event: event!.id };
};

const audience = (tx: Tx, role: string, memberId: string | null, meetupId: string) =>
  as(tx, role, memberId, async () =>
    (
      await tx<{ user_id: string }[]>`
        SELECT user_id::text AS user_id FROM meetup_update_audience(${meetupId}::uuid)`
    ).map((r) => r.user_id),
  );

/** `meetup_visible_to()` for each member, with no member context (the rule the audience copies). */
const visibleTo = async (tx: Tx, meetupId: string, members: string[]) => {
  const out: string[] = [];
  for (const member of members) {
    const [row] = await tx<{ v: boolean }[]>`
      SELECT meetup_visible_to(${meetupId}::uuid, ${member}::uuid) AS v`;
    if (row!.v) out.push(member);
  }
  return out.sort();
};

/** What the member's own read (GET, through row security) returns for the meet-up. */
const reads = (tx: Tx, memberId: string, meetupId: string) =>
  as(tx, 'app_api', memberId, async () =>
    (
      await tx<{ status: string }[]>`
        SELECT status::text AS status FROM meetups WHERE id = ${meetupId}::uuid`
    ).map((r) => r.status),
  );

const block = (tx: Tx, blocker: string, blocked: string) =>
  tx`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blocker}, ${blocked}, 'spec_profile')`;

const sorted = (ids: string[]) => [...ids].sort();

describe.skipIf(!ready)('0366 · who hears meetup.updated (P-1365)', () => {
  test('a date: both members; a group event: the creator and RSVP holders still in the group; equal to meetup_visible_to()', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const all = [w.A, w.B, w.C, w.X, w.Y, w.Z, w.O];
      return {
        w,
        date: await audience(tx, 'app_api', w.A, w.date),
        event: await audience(tx, 'app_api', w.X, w.event),
        eventByWorker: await audience(tx, 'app_worker', null, w.event),
        visibleDate: await visibleTo(tx, w.date, [w.A, w.B]),
        visibleEvent: await visibleTo(tx, w.event, [w.C, w.X, w.Z]),
        everyoneVisible: await visibleTo(tx, w.event, all),
      };
    });
    const { w } = seen;
    expect(seen.date).toEqual(sorted([w.A, w.B]));
    expect(seen.date).toEqual(seen.visibleDate);
    // Z has left the group and Y holds no RSVP; O is nobody's.
    expect(seen.event).toEqual(sorted([w.C, w.X]));
    expect(seen.event).toEqual(seen.visibleEvent);
    expect(seen.eventByWorker).toEqual(seen.event);
    expect(seen.everyoneVisible).toEqual(sorted([w.C, w.X, w.Y]));
  });

  test('a date cancelled by a block: its creator hears it and reads `cancelled`; the other member hears nothing and reads nothing, whichever side blocked', async () => {
    const outcome = await rolledBack(async (tx) => {
      const out: Record<string, unknown> = {};
      for (const side of ['creator blocks', 'other blocks'] as const) {
        await tx`SAVEPOINT side`;
        const w = await world(tx);
        if (side === 'creator blocks') await block(tx, w.A, w.B);
        else await block(tx, w.B, w.A);
        await tx`SELECT cancel_pair_dates(${w.A}::uuid, ${w.B}::uuid)`;
        out[side] = {
          cancelled: await as(tx, 'app_api', w.B, async () =>
            (
              await tx<{ meetup_id: string }[]>`
                SELECT meetup_id::text AS meetup_id
                  FROM meetup_pair_cancelled_now(${w.A}::uuid, ${w.B}::uuid)`
            ).map((r) => r.meetup_id),
          ),
          // The blocked or blocking non-creator is a party, so may ask, and is left out.
          audienceAsOther: await audience(tx, 'app_api', w.B, w.date),
          audienceAsCreator: await audience(tx, 'app_api', w.A, w.date),
          creatorReads: await reads(tx, w.A, w.date),
          otherReads: await reads(tx, w.B, w.date),
          expected: { date: w.date, A: w.A },
        };
        await tx`ROLLBACK TO SAVEPOINT side`;
      }
      return out;
    });
    for (const side of ['creator blocks', 'other blocks']) {
      const o = outcome[side] as {
        cancelled: string[];
        audienceAsOther: string[];
        audienceAsCreator: string[];
        creatorReads: string[];
        otherReads: string[];
        expected: { date: string; A: string };
      };
      expect({ side, cancelled: o.cancelled }).toEqual({ side, cancelled: [o.expected.date] });
      expect({ side, audience: o.audienceAsOther }).toEqual({ side, audience: [o.expected.A] });
      expect({ side, audience: o.audienceAsCreator }).toEqual({ side, audience: [o.expected.A] });
      expect({ side, reads: o.creatorReads }).toEqual({ side, reads: ['cancelled'] });
      expect({ side, reads: o.otherReads }).toEqual({ side, reads: [] });
    }
  });

  test('refusals: a member not party to the meet-up, or outside the pair, gets an error and no ids', async () => {
    const codes = await rolledBack(async (tx) => {
      const w = await world(tx);
      await tx`SELECT cancel_pair_dates(${w.A}::uuid, ${w.B}::uuid)`;
      return {
        outsiderAudience: await audience(tx, 'app_api', w.O, w.date),
        groupMemberWithoutRsvp: await audience(tx, 'app_api', w.Y, w.event),
        dateMemberOnEvent: await audience(tx, 'app_api', w.A, w.event),
        outsiderPair: await as(
          tx,
          'app_api',
          w.O,
          () => tx`SELECT * FROM meetup_pair_cancelled_now(${w.A}::uuid, ${w.B}::uuid)`,
        ),
      };
    });
    expect(codes).toEqual({
      outsiderAudience: '42501',
      groupMemberWithoutRsvp: '42501',
      dateMemberOnEvent: '42501',
      outsiderPair: '42501',
    });
  });

  test('pair_cancelled_now: only this transaction’s cancels between the pair, never an earlier or another pair’s', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      // An earlier cancel of a second date between A and B, and a date between A and O.
      const [earlier] = await tx<{ id: string }[]>`
        INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at,
                             status, cancelled_at, cancelled_by_kind, cancel_reason_code)
        SELECT 'date', 'Lunch', ${w.A}, conversation_id, venue_id, starts_at, ends_at,
               'cancelled', now() - interval '1 hour', 'member', 'member_cancelled'
          FROM meetups WHERE id = ${w.date}::uuid
        RETURNING id::text AS id`;
      const before = await as(tx, 'app_worker', null, () =>
        tx`SELECT meetup_id FROM meetup_pair_cancelled_now(${w.A}::uuid, ${w.B}::uuid)`.then(
          (r) => r.length,
        ),
      );
      await tx`SELECT cancel_pair_dates(${w.A}::uuid, ${w.B}::uuid)`;
      const after = await as(tx, 'app_worker', null, async () =>
        (
          await tx<{ meetup_id: string }[]>`
            SELECT meetup_id::text AS meetup_id
              FROM meetup_pair_cancelled_now(${w.B}::uuid, ${w.A}::uuid)`
        ).map((r) => r.meetup_id),
      );
      const otherPair = await as(tx, 'app_worker', null, () =>
        tx`SELECT meetup_id FROM meetup_pair_cancelled_now(${w.A}::uuid, ${w.O}::uuid)`.then(
          (r) => r.length,
        ),
      );
      return { before, after, otherPair, date: w.date, earlier: earlier!.id };
    });
    expect(seen.before).toBe(0);
    expect(seen.after).toEqual([seen.date]);
    expect(seen.after).not.toContain(seen.earlier);
    expect(seen.otherPair).toBe(0);
  });

  test('grants: the member API, the console’s API and the worker; not PUBLIC or read-only; definers with a fixed search path; a second run changes nothing', async () => {
    const state = await rolledBack(async (tx) => {
      const rights = async () =>
        tx<{ fn: string; api: boolean; admin: boolean; worker: boolean; readonly: boolean }[]>`
          SELECT p.proname AS fn,
                 has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
                 has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin,
                 has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
                 has_function_privilege('app_readonly', p.oid, 'EXECUTE') AS readonly
            FROM pg_proc p
           WHERE p.proname IN ('meetup_update_audience', 'meetup_pair_cancelled_now')
           ORDER BY p.proname`.then((r) => r.map((x) => ({ ...x })));
      const shape = async () =>
        tx<{ fn: string; definer: boolean; config: string[]; public: boolean }[]>`
          SELECT p.proname AS fn, p.prosecdef AS definer, p.proconfig AS config,
                 EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0) AS public
            FROM pg_proc p
           WHERE p.proname IN ('meetup_update_audience', 'meetup_pair_cancelled_now')
           ORDER BY p.proname`.then((r) => r.map((x) => ({ ...x })));
      const once = { rights: await rights(), shape: await shape() };
      await tx.unsafe(migration);
      return { once, twice: { rights: await rights(), shape: await shape() } };
    });
    expect(state.once.rights).toEqual([
      { fn: 'meetup_pair_cancelled_now', api: true, admin: true, worker: true, readonly: false },
      { fn: 'meetup_update_audience', api: true, admin: true, worker: true, readonly: false },
    ]);
    for (const fn of state.once.shape) {
      expect(fn).toMatchObject({
        definer: true,
        config: ['search_path=public, pg_temp'],
        public: false,
      });
    }
    expect(state.twice).toEqual(state.once);
  });
});
