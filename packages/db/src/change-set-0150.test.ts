import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0150_group_event_removed_members.sql (P-0551; TRX-336; rule 19): an RSVP no
// longer opens a group event on its own. A member who left the group, was removed or was banned,
// and still holds an RSVP, reads no event, none of its other RSVPs and no proposal (the API's
// 404); only their own RSVP row. Active again, they read all of it. The creator still reads their
// own event, and a date is unchanged (its RSVP holder and its conversation's participants). Each
// case runs in an owner transaction that is rolled back; the member is the API login's role with
// app.user_id. meetup_visible's definer attributes and grants are change-set-0142.test.ts's.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
// Letters only for a group name: ck_groups_name_contact refuses a run of five digits.
const word = run.replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);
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

/** `body` as the member API with `memberId` set. */
const asMember = async <T>(tx: Tx, memberId: string, body: () => Promise<T>): Promise<T> => {
  await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
  await tx.unsafe('SET LOCAL ROLE app_api');
  try {
    return await body();
  } finally {
    await tx`RESET ROLE`;
    await tx`SELECT set_config('app.user_id', '', true)`;
  }
};

/**
 * A (creator) runs a group event in a group where C is an active member going; B and A have a
 * date in their conversation. The event has a proposed time.
 */
const world = async (tx: Tx) => {
  const person = async (name: string) => {
    n += 1;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO users (email, first_name, country, is_verified, verified_at)
      VALUES (${`grm.${run}.${n}@example.test`}, ${name}, 'NG', true, now())
      RETURNING id::text AS id`;
    return row!.id;
  };
  const [A, B, C, E] = [
    await person('Ada'),
    await person('Bola'),
    await person('Chi'),
    await person('Emeka'),
  ];
  const [venue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location)
    VALUES ('Synthetic cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
    RETURNING id::text AS id`;
  const [group] = await tx<{ id: string }[]>`
    INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
    VALUES (${A}, ${`Readers ${word}`}, 'active', now()) RETURNING id::text AS id`;
  for (const member of [A, C]) {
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
    VALUES (${event!.id}, ${A}, 'going'), (${event!.id}, ${C}, 'going')`;
  await tx`
    INSERT INTO meetup_time_proposals (meetup_id, proposed_by, starts_at)
    VALUES (${event!.id}, ${A}, now() + interval '3 days')`;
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
  return { A, B, C, E, group: group!.id, event: event!.id, date: date!.id };
};

type World = Awaited<ReturnType<typeof world>>;

/** What one member reads of the group event, or of the date. */
const readsOf = (tx: Tx, w: World, member: string, meetup: string) =>
  asMember(tx, member, async () => {
    const meetups = await tx<{ title: string }[]>`
      SELECT title FROM meetups WHERE id = ${meetup}::uuid`;
    const rsvps = await tx<{ user_id: string }[]>`
      SELECT user_id::text AS user_id FROM meetup_rsvps WHERE meetup_id = ${meetup}::uuid
       ORDER BY user_id`;
    const [proposals] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM meetup_time_proposals WHERE meetup_id = ${meetup}::uuid`;
    const name = (id: string) =>
      id === w.A ? 'A' : id === w.B ? 'B' : id === w.C ? 'C' : id === w.E ? 'E' : id;
    return {
      meetups: meetups.map((r) => r.title),
      rsvps: rsvps.map((r) => name(r.user_id)).sort(),
      proposals: proposals!.n,
    };
  });

const setStatus = (tx: Tx, w: World, member: string, status: string) => tx`
  UPDATE group_members SET status = ${status}::group_member_status_t,
         left_at = CASE WHEN ${status} = 'active' THEN NULL ELSE now() END
   WHERE group_id = ${w.group}::uuid AND user_id = ${member}::uuid`;

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)(
  'migration 0150: a group event is read by its creator and active members only',
  () => {
    test('removed, banned or left with an RSVP still standing: no event, no other RSVP, no proposal; only their own RSVP row', async () => {
      const seen = await rolledBack(async (tx) => {
        const w = await world(tx);
        const out: Record<string, unknown> = { before: await readsOf(tx, w, w.C, w.event) };
        for (const status of ['removed', 'banned', 'left', 'active']) {
          await setStatus(tx, w, w.C, status);
          out[status] = await readsOf(tx, w, w.C, w.event);
        }
        return out;
      });
      const cut = { meetups: [], rsvps: ['C'], proposals: 0 };
      const full = { meetups: ['Book club'], rsvps: ['A', 'C'], proposals: 1 };
      expect(seen).toEqual({ before: full, removed: cut, banned: cut, left: cut, active: full });
    });

    test('an RSVP without any membership opens no group event', async () => {
      const seen = await rolledBack(async (tx) => {
        const w = await world(tx);
        await tx`INSERT INTO meetup_rsvps (meetup_id, user_id, status)
               VALUES (${w.event}, ${w.E}, 'going')`;
        return readsOf(tx, w, w.E, w.event);
      });
      expect(seen).toEqual({ meetups: [], rsvps: ['E'], proposals: 0 });
    });

    test('the creator still reads their own group event after leaving the group', async () => {
      const seen = await rolledBack(async (tx) => {
        const w = await world(tx);
        await setStatus(tx, w, w.A, 'left');
        return readsOf(tx, w, w.A, w.event);
      });
      expect(seen).toEqual({ meetups: ['Book club'], rsvps: ['A', 'C'], proposals: 1 });
    });

    test('a date is unchanged: its RSVP holder and its conversation’s participants read it, a stranger does not', async () => {
      const seen = await rolledBack(async (tx) => {
        const w = await world(tx);
        // B is both; E holds an RSVP only (outside the conversation); C neither.
        await tx`INSERT INTO meetup_rsvps (meetup_id, user_id) VALUES (${w.date}, ${w.E})`;
        return {
          b: await readsOf(tx, w, w.B, w.date),
          e: (await readsOf(tx, w, w.E, w.date)).meetups,
          c: (await readsOf(tx, w, w.C, w.date)).meetups,
        };
      });
      expect(seen).toEqual({
        b: { meetups: ['Coffee'], rsvps: ['B', 'E'], proposals: 0 },
        e: ['Coffee'],
        c: [],
      });
    });
  },
);
