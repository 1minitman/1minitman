import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, enqueueNotification, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import type { MemberEvents, MemberFrame } from '../realtime/member-events';
import {
  eventTime,
  GROUP_REMINDER_TEMPLATE,
  remindGroupEvent,
  sendMeetupReminders,
  unpinEndedCards,
  type Enqueue,
} from './meetup-reminders';

// meetup.reminders as app_worker (MOD-13-WRK-01, P-0623; plan §4.2; TRX-058, TRX-406). Every run
// is limited to this file's own meet-ups (`onlyMeetups`); its rows are removed after (the
// notification rows go with the members).

describe('N08 `when`: the event’s day and time in the member’s locale and zone', () => {
  test('English (and Pidgin), French; the zone moves the hour and the day', () => {
    const at = new Date('2026-12-19T10:00:00Z'); // a Saturday
    expect(eventTime(at, 'en', 'Africa/Lagos')).toBe('Saturday 11:00');
    expect(eventTime(at, 'pcm', 'Africa/Lagos')).toBe('Saturday 11:00');
    expect(eventTime(at, 'fr', 'Africa/Lagos')).toBe('samedi 11:00');
    expect(eventTime(new Date('2026-12-19T23:30:00Z'), 'en', 'Africa/Lagos')).toBe('Sunday 00:30');
  });
});

describe.skipIf(!databaseTestsReady)('meetup.reminders', () => {
  let worker: Database;
  const users: string[] = [];
  const meetups: string[] = [];
  let venueId = '';
  let groupId = '';
  let conversationId = '';
  /** Letters only: a run of digits trips ck_groups_name_contact (a phone number in a name). */
  const groupName = `Readers ${crypto
    .randomUUID()
    .slice(0, 8)
    .replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!)}`;
  const ids: Record<string, string> = {};
  const who: Record<string, string> = {};

  const member = async (tag: string) => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`mrm-${tag}-${id}@example.invalid`}, 'Test', 'active', 10)`;
    users.push(id);
    who[tag] = id;
    return id;
  };

  const groupEvent = async (
    tag: string,
    startsIn: string,
    extra: { status?: string; reminded?: boolean; endsIn?: string } = {},
  ) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO meetups (kind, title, created_by, group_id, venue_id, starts_at, ends_at,
                           capacity, status, reminder_sent_at, cancelled_at)
      VALUES ('group', ${`Book club ${tag}`}, ${who.host!}, ${groupId}, ${venueId},
              now() + ${startsIn}::interval, now() + ${extra.endsIn ?? startsIn}::interval + interval '2 hours',
              20, ${extra.status ?? 'scheduled'}::meetup_status_t,
              ${extra.reminded ? new Date().toISOString() : null}::timestamptz,
              ${extra.status === 'cancelled' ? new Date().toISOString() : null}::timestamptz)
      RETURNING id::text AS id`;
    meetups.push(row!.id);
    ids[tag] = row!.id;
    return row!.id;
  };

  const going = async (meetup: string, ...members: string[]) => {
    for (const user of members) {
      await worker.sql`
        INSERT INTO meetup_rsvps (meetup_id, user_id, status) VALUES (${meetup}, ${user}, 'going')`;
    }
  };

  const queued = async (meetup: string) => [
    ...(await worker.sql<
      { user_id: string; channel: string; params: Record<string, string>; dedupe_key: string }[]
    >`
      SELECT user_id::text AS user_id, channel::text AS channel, params, dedupe_key
        FROM notifications
       WHERE template_code = ${GROUP_REMINDER_TEMPLATE} AND dedupe_key LIKE ${`meetup_reminder:${meetup}:%`}
       ORDER BY user_id, channel`),
  ];

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    for (const tag of ['host', 'goer', 'leaver', 'blocker', 'blocked', 'invitee', 'later']) {
      await member(tag);
    }
    // The goer's own zone differs from their market's: `when` follows the profile (TRX-191 (3)).
    await worker.sql`UPDATE users SET country = 'NG' WHERE id = ${who.goer!}`;
    await worker.sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, timezone)
      VALUES (${who.goer!}, 'Goer', DATE '1995-01-01', 'woman', 'men', 'long_term', 'America/New_York')`;
    const [venue] = await worker.sql<{ id: string }[]>`
      INSERT INTO venues (name, area, category, location)
      VALUES ('Synthetic cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
      RETURNING id::text AS id`;
    venueId = venue!.id;
    const [group] = await worker.sql<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
      VALUES (${who.host!}, ${groupName}, 'active', now())
      RETURNING id::text AS id`;
    groupId = group!.id;
    for (const [tag, status] of [
      ['host', 'active'],
      ['goer', 'active'],
      ['leaver', 'left'],
      ['blocker', 'active'],
      ['blocked', 'active'],
      ['invitee', 'active'],
      ['later', 'active'],
    ] as const) {
      await worker.sql`
        INSERT INTO group_members (group_id, user_id, status, joined_at, left_at)
        VALUES (${groupId}, ${who[tag]!}, ${status}::group_member_status_t, now(),
                ${status === 'left' ? new Date().toISOString() : null}::timestamptz)
        ON CONFLICT (group_id, user_id) DO UPDATE
          SET status = EXCLUDED.status, left_at = EXCLUDED.left_at`;
    }
    // A block each way with the host: the blocker blocked the host; the host blocked "blocked".
    await worker.sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${who.blocker!}, ${who.host!}, 'group'), (${who.host!}, ${who.blocked!}, 'group')`;

    // E1: in 12 hours, five going; E2: in 30 hours; E3: cancelled; E4: already reminded; P1: over.
    await groupEvent('E1', '12 hours');
    await going(ids.E1!, who.host!, who.goer!, who.leaver!, who.blocker!, who.blocked!);
    await worker.sql`
      INSERT INTO meetup_rsvps (meetup_id, user_id, status) VALUES (${ids.E1!}, ${who.invitee!}, 'invited')`;
    await groupEvent('E2', '30 hours');
    await going(ids.E2!, who.goer!);
    await groupEvent('E3', '12 hours', { status: 'cancelled' });
    await going(ids.E3!, who.goer!);
    await groupEvent('E4', '6 hours', { reminded: true });
    // E6: started an hour ago, ends in an hour: neither reminded nor completed.
    await groupEvent('E6', '-1 hour');
    await going(ids.E6!, who.goer!);
    await going(ids.E4!, who.goer!);
    await groupEvent('P1', '-3 hours', { endsIn: '-3 hours' });
    await groupEvent('C1', '-3 hours', { status: 'cancelled', endsIn: '-3 hours' });

    // Dates between host and goer: D1 past its invite expiry, D2 not.
    const [low, high] = who.host! < who.goer! ? [who.host!, who.goer!] : [who.goer!, who.host!];
    const [conversation] = await worker.sql<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
    conversationId = conversation!.id;
    for (const [tag, expires] of [
      ['D1', '-1 hour'],
      ['D2', '1 hour'],
    ] as const) {
      const [row] = await worker.sql<{ id: string }[]>`
        INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at,
                             status, invite_expires_at)
        VALUES ('date', 'Coffee', ${who.host!}, ${conversationId}, ${venueId},
                now() + interval '3 days', now() + interval '3 days 2 hours', 'proposed',
                now() + ${expires}::interval)
        RETURNING id::text AS id`;
      meetups.push(row!.id);
      ids[tag] = row!.id;
    }
  });

  afterAll(async () => {
    if (meetups.length > 0)
      await worker.sql`DELETE FROM meetups WHERE id = ANY(${meetups}::uuid[])`;
    if (conversationId) await worker.sql`DELETE FROM conversations WHERE id = ${conversationId}`;
    if (groupId) await worker.sql`DELETE FROM groups WHERE id = ${groupId}`;
    if (venueId) await worker.sql`DELETE FROM venues WHERE id = ${venueId}`;
    if (users.length > 0) {
      await worker.sql`DELETE FROM blocks WHERE blocker_id = ANY(${users}::uuid[])`;
      await withSharedTablesLock(
        () => worker.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`,
      );
    }
    await worker.close();
  });

  test('app_worker may update meet-ups (it holds BYPASSRLS; no grant is added here)', async () => {
    const [row] = await worker.sql<{ ok: boolean }[]>`
      SELECT has_table_privilege(current_user, 'meetups', 'UPDATE') AS ok`;
    expect(row!.ok).toBe(true);
  });

  test('a failing enqueue rolls the claim back; the next run sends it', async () => {
    const id = await groupEvent('E5', '20 hours');
    await going(id, who.later!);
    const failing: Enqueue = () => Promise.reject(new Error('outbox down'));
    await expect(
      sendMeetupReminders(worker, { onlyMeetups: [id], enqueue: failing }),
    ).rejects.toThrow('outbox down');
    const [after] = await worker.sql<{ sent: Date | null }[]>`
      SELECT reminder_sent_at AS sent FROM meetups WHERE id = ${id}`;
    expect(after!.sent).toBeNull();
    expect(await queued(id)).toEqual([]);

    const retried = await sendMeetupReminders(worker, {
      onlyMeetups: [id],
      enqueue: enqueueNotification,
    });
    expect(retried).toMatchObject({ eventsReminded: 1, membersNotified: 1 });
    expect((await queued(id)).map((r) => r.user_id)).toEqual([who.later!, who.later!]);
  });

  test('one run: N08 to the going, active, unblocked members of E1 only; a date expires; one completes', async () => {
    const scope = ['E1', 'E2', 'E3', 'E4', 'E6', 'P1', 'C1', 'D1', 'D2'].map((tag) => ids[tag]!);
    // P-1367: a publisher double recording the meetup.updated frames of the run.
    const frames: MemberFrame[] = [];
    const events: MemberEvents = {
      publish: (batch) => {
        frames.push(...batch);
        return Promise.resolve(0);
      },
      close: () => {},
    };
    expect(await sendMeetupReminders(worker, { onlyMeetups: scope, events })).toEqual({
      eventsReminded: 1,
      membersNotified: 2, // host and goer; not the leaver, the blocker, the blocked, the invitee
      datesExpired: 1,
      completed: 1,
      cardsUnpinned: 0,
    });
    // P-1367: one frame per member who can read each expired date and completed meet-up, its
    // creator included, with the new status; nothing for the others in scope.
    const changed = await worker.sql<{ id: string; status: string; creator: string }[]>`
      SELECT id::text AS id, status::text AS status, created_by::text AS creator FROM meetups
       WHERE id = ANY(${scope}::uuid[]) AND status IN ('expired', 'completed')`;
    expect(changed).toHaveLength(2);
    expect(
      new Set(frames.map((f) => `${String(f.data.meetup_id)}:${String(f.data.status)}`)),
    ).toEqual(new Set(changed.map((r) => `${r.id}:${r.status}`)));
    for (const row of changed) {
      expect(frames).toContainEqual({
        userId: row.creator,
        type: 'meetup.updated',
        data: { meetup_id: row.id, status: row.status },
      });
    }
    expect(frames.every((f) => f.type === 'meetup.updated')).toBe(true);
    expect(new Set(frames.map((f) => `${f.userId}:${String(f.data.meetup_id)}`)).size).toBe(
      frames.length,
    );

    const rows = await queued(ids.E1!);
    const [starts] = await worker.sql<
      { at: Date }[]
    >`SELECT starts_at AS at FROM meetups WHERE id = ${ids.E1!}`;
    const expected = [who.host!, who.goer!].sort().flatMap((user) =>
      ['in_app', 'push'].map((channel) => ({
        user_id: user,
        channel,
        params: {
          group: groupName,
          event: 'Book club E1',
          // The host has no profile and no market: UTC; the goer's profile zone wins over NG's.
          when: eventTime(
            new Date(starts!.at),
            'en',
            user === who.goer! ? 'America/New_York' : 'UTC',
          ),
          place: 'Synthetic cafe',
          // P-1033 (TRX-809; MOD-12 rule 19): who is going as each one's app counts it. The host
          // has a block either way with two of the five going, so theirs reads 3; the goer's, 5.
          count: user === who.host! ? '3' : '5',
        },
        dedupe_key: `meetup_reminder:${ids.E1!}:${user}:n08:${channel}`,
      })),
    );
    expect(rows).toEqual(expected);
    for (const tag of ['E2', 'E3', 'E4']) expect(await queued(ids[tag]!)).toEqual([]);

    const states = await worker.sql<{ id: string; status: string; reminded: boolean }[]>`
      SELECT id::text AS id, status::text AS status, reminder_sent_at IS NOT NULL AS reminded
        FROM meetups WHERE id = ANY(${scope}::uuid[])`;
    const state = (tag: string) => states.find((s) => s.id === ids[tag]);
    expect({
      E1: state('E1'),
      E2: state('E2'),
      E3: state('E3'),
      E6: state('E6'),
      P1: state('P1')!.status,
      C1: state('C1')!.status,
      D1: state('D1')!.status,
      D2: state('D2')!.status,
    }).toEqual({
      E1: { id: ids.E1!, status: 'scheduled', reminded: true },
      E2: { id: ids.E2!, status: 'scheduled', reminded: false },
      E3: { id: ids.E3!, status: 'cancelled', reminded: false },
      E6: { id: ids.E6!, status: 'scheduled', reminded: false },
      P1: 'completed',
      C1: 'cancelled',
      D1: 'expired',
      D2: 'proposed',
    });

    // A rerun changes and queues nothing.
    expect(await sendMeetupReminders(worker, { onlyMeetups: scope })).toEqual({
      eventsReminded: 0,
      membersNotified: 0,
      datesExpired: 0,
      completed: 0,
      cardsUnpinned: 0,
    });
    expect(await queued(ids.E1!)).toHaveLength(4);
    // The claim itself refuses an event already reminded (another worker's run got there first).
    expect(await remindGroupEvent(worker, ids.E1!)).toBeNull();
    expect(await remindGroupEvent(worker, ids.E4!)).toBeNull();
    // Nor does it take a cancelled event, or one already started.
    expect(await remindGroupEvent(worker, ids.E3!)).toBeNull();
    expect(await remindGroupEvent(worker, ids.E6!)).toBeNull();
    expect(await queued(ids.E6!)).toEqual([]);
    expect(await queued(ids.E4!)).toEqual([]);
  });

  // P-1288 (TRX-1062; GAP-MOD12-42): a group event's card leaves the pinned strip once the
  // meet-up is over or cancelled; a live event's card and other pinned messages stay pinned.
  test('a card whose meet-up is over (completed this run, or past its end) or cancelled is unpinned; a live one’s is not; a rerun changes nothing', async () => {
    const live = await groupEvent('K1', '12 hours');
    const ended = await groupEvent('K2', '-3 hours', { endsIn: '-3 hours' });
    const done = await groupEvent('K3', '-5 hours', { status: 'completed', endsIn: '-5 hours' });
    const cancelled = await groupEvent('K4', '20 hours', { status: 'cancelled' });
    const card = async (meetup: string | null, kind = 'system') =>
      (
        await worker.sql<{ id: string }[]>`
          INSERT INTO group_messages (group_id, sender_id, kind, body, meetup_id, is_pinned)
          VALUES (${groupId}, ${kind === 'system' ? null : who.host!}, ${kind}::message_kind_t,
                  ${kind === 'system' ? null : 'Bring a book'}, ${meetup}, true)
          RETURNING id::text AS id`
      )[0]!.id;
    const cards = {
      live: await card(live),
      ended: await card(ended),
      done: await card(done),
      cancelled: await card(cancelled),
      text: await card(null, 'text'),
    };
    const pinned = async () =>
      Object.fromEntries(
        (
          await worker.sql<{ id: string; is_pinned: boolean }[]>`
            SELECT id::text AS id, is_pinned FROM group_messages
             WHERE id = ANY(${Object.values(cards)}::uuid[])`
        ).map((r) => [Object.entries(cards).find(([, id]) => id === r.id)![0], r.is_pinned]),
      );
    const scope = [live, ended, done, cancelled];

    expect(await sendMeetupReminders(worker, { onlyMeetups: scope })).toMatchObject({
      completed: 1,
      cardsUnpinned: 3,
    });
    expect(await pinned()).toEqual({
      live: true,
      ended: false,
      done: false,
      cancelled: false,
      text: true,
    });
    expect(await unpinEndedCards(worker, scope)).toBe(0);

    // Pinned again after the cancel (a manager's pin): the next run unpins it again.
    await worker.sql`UPDATE group_messages SET is_pinned = true WHERE id = ${cards.cancelled}`;
    expect(await unpinEndedCards(worker, [cancelled])).toBe(1);
    expect((await pinned()).live).toBe(true);
  });
});
