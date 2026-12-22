import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import { createMeetups, postgresMeetupsStore } from './index';

// MOD-13-API-08 (P-0768; TRX-543): EV6 feedback and MOD-13 rule 22 on PostgreSQL through the
// member login, over migration 0236's `record_meetup_feedback()`. Feedback is private; `noshow`
// and `bad` write one trust signal against the other member of a date meet-up, weighted by
// `trust.signal_weights`; `great` and `ok` write none; a group meet-up's feedback names no one
// (GAP-MOD13-28). Once, after the end, from a participant of a meet-up that took place. Fixtures go
// in through the owner and are deleted in afterAll.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const word = run.replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

describe.skipIf(!memberUrl || !ownerUrl)('meet-up feedback on PostgreSQL (rule 22)', () => {
  let database: Database;
  let owner: postgres.Sql;
  const users: string[] = [];
  let venue = '';
  let n = 0;
  const meetups = () =>
    createMeetups({
      store: postgresMeetupsStore(database),
      entitlements: { resolve: () => Promise.resolve({ entitlements: {} }) } as never,
    });

  const person = async () => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country, is_verified, verified_at)
      VALUES (${`fb.${run}.${n}@example.test`}, 'NG', true, now())
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };

  /** A date meet-up of two members: `a` made it, `b` answered `rsvp` (going by default). */
  const date = async (
    opts: { status?: string; endedHoursAgo?: number; rsvp?: string } = {},
  ): Promise<{ a: string; b: string; id: string }> => {
    const [a, b] = [await person(), await person()];
    const [low, high] = a < b ? [a, b] : [b, a];
    const [conv] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
    const ended = opts.endedHoursAgo ?? 1;
    const [m] = await owner<{ id: string }[]>`
      INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at,
                           status)
      VALUES ('date', 'Coffee', ${a}, ${conv!.id}, ${venue}, ${hoursAgo(ended + 2)},
              ${hoursAgo(ended)}, ${opts.status ?? 'accepted'}::meetup_status_t)
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO meetup_rsvps (meetup_id, user_id, status)
      VALUES (${m!.id}, ${a}, 'going'), (${m!.id}, ${b}, ${opts.rsvp ?? 'going'}::rsvp_status_t)`;
    return { a, b, id: m!.id };
  };

  const signals = async (meetupId: string) => [
    ...(await owner<{ user_id: string; signal: string; weight: number }[]>`
      SELECT user_id::text, signal, weight FROM trust_signals
       WHERE source_ref = ${meetupId}::uuid ORDER BY id`),
  ];

  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'none',
      (error: unknown) => (error instanceof ProblemError ? String(error.code) : 'thrown'),
    );

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO venues (name, area, category, location)
      VALUES (${`Feedback ${run}`}, 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
      RETURNING id::text AS id`;
    venue = row!.id;
  });
  afterAll(async () => {
    if (users.length > 0) {
      await owner`DELETE FROM trust_signals WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM meetups WHERE created_by = ANY(${users}::uuid[])`;
      await owner`DELETE FROM conversations WHERE user_a = ANY(${users}::uuid[]) OR user_b = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_members WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM blocks WHERE blocker_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    if (venue) await owner`DELETE FROM venues WHERE id = ${venue}::uuid`;
    await owner.end();
    await database.close();
  });

  test('rule 22: noshow and bad each write one signal against the other member, weighted by trust.signal_weights; great and ok write none', async () => {
    const m = await date();
    await withRemoteConfigForTest(
      {
        'trust.signal_weights': {
          no_show: 2.5,
          didnt_feel_right: 1,
          money_report: 1,
          scam_report: 1,
          carrier_clear: 1,
          sim_swap: 1,
          verified: 1,
          long_tenure: 1,
          blocked_by_many: 1,
        },
      },
      async () => {
        await meetups().feedback(m.b, m.id, { feeling: 'noshow' });
        await meetups().feedback(m.a, m.id, { feeling: 'bad' });
      },
    );
    expect(await signals(m.id)).toEqual([
      { user_id: m.a, signal: 'no_show', weight: 2.5 },
      { user_id: m.b, signal: 'didnt_feel_right', weight: 1 },
    ]);
    const quiet = await date();
    await meetups().feedback(quiet.a, quiet.id, { feeling: 'great' });
    await meetups().feedback(quiet.b, quiet.id, { feeling: 'ok' });
    expect(await signals(quiet.id)).toEqual([]);
    const [stored] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM meetup_feedback WHERE meetup_id = ${quiet.id}::uuid`;
    expect(stored!.n).toBe(2);
  });

  test('rule 22: feedback is private: each member reads their own row only; a block does not stop the signal', async () => {
    const m = await date();
    await owner`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${m.a}, ${m.b}, 'chat_actions')`;
    await meetups().feedback(m.a, m.id, { feeling: 'bad' });
    await meetups().feedback(m.b, m.id, { feeling: 'great' });
    const visible = (reader: string) =>
      withMemberTx(database, reader, (tx) =>
        tx.execute<{ user_id: string; feeling: string }>(sql`
          SELECT user_id::text, feeling::text FROM meetup_feedback WHERE meetup_id = ${m.id}::uuid`),
      ).then((rows) => [...rows]);
    expect(await visible(m.a)).toEqual([{ user_id: m.a, feeling: 'bad' }]);
    expect(await visible(m.b)).toEqual([{ user_id: m.b, feeling: 'great' }]);
    expect((await signals(m.id)).map((s) => [s.user_id, s.signal])).toEqual([
      [m.b, 'didnt_feel_right'],
    ]);
  });

  test('once, after the end, from a participant of a meet-up that took place; nothing written when refused', async () => {
    const m = await date();
    await meetups().feedback(m.b, m.id, { feeling: 'noshow' });
    expect(await refusal(meetups().feedback(m.b, m.id, { feeling: 'bad' }))).toBe('illegal_state');
    const ongoing = await date({ endedHoursAgo: -1 });
    expect(await refusal(meetups().feedback(ongoing.b, ongoing.id, { feeling: 'noshow' }))).toBe(
      'illegal_state',
    );
    const cancelled = await date({ status: 'cancelled' });
    expect(
      await refusal(meetups().feedback(cancelled.b, cancelled.id, { feeling: 'noshow' })),
    ).toBe('illegal_state');
    const declined = await date({ rsvp: 'declined' });
    expect(await refusal(meetups().feedback(declined.b, declined.id, { feeling: 'noshow' }))).toBe(
      'not_found',
    );
    const stranger = await person();
    expect(await refusal(meetups().feedback(stranger, m.id, { feeling: 'noshow' }))).toBe(
      'not_found',
    );
    expect((await signals(m.id)).map((s) => s.signal)).toEqual(['no_show']);
    for (const id of [ongoing.id, cancelled.id, declined.id]) {
      expect(await signals(id)).toEqual([]);
      const [none] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM meetup_feedback WHERE meetup_id = ${id}::uuid`;
      expect({ id, n: none!.n }).toEqual({ id, n: 0 });
    }
  });

  test('GAP-MOD13-28: a group meet-up’s feedback is stored with no signal; the body names no one', async () => {
    const [host, guest] = [await person(), await person()];
    const [group] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
      VALUES (${host}, ${`Walkers ${word}`}, 'active', now())
      RETURNING id::text AS id`;
    const [m] = await owner<{ id: string }[]>`
      INSERT INTO meetups (kind, title, created_by, group_id, venue_id, starts_at, ends_at,
                           capacity, status)
      VALUES ('group', 'Walk', ${host}, ${group!.id}, ${venue}, ${hoursAgo(3)}, ${hoursAgo(1)}, 10,
              'scheduled')
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO meetup_rsvps (meetup_id, user_id, status) VALUES (${m!.id}, ${guest}, 'going')`;
    await meetups().feedback(guest, m!.id, { feeling: 'noshow' });
    await meetups().feedback(host, m!.id, { feeling: 'bad' });
    expect(await signals(m!.id)).toEqual([]);
    const [stored] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM meetup_feedback WHERE meetup_id = ${m!.id}::uuid`;
    expect(stored!.n).toBe(2);
  });
});
