import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding } from '../platform/test-admins';
import { databaseTestsReady, locked, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  createCheckinDue,
  createCheckinEscalate,
  escalateMissedCheckins,
  markCheckinsDue,
} from './checkin-jobs';

// checkin.due and checkin.escalate as app_worker (MOD-13-WRK-02; P-0564; TRX-349) with a
// controlled clock. An accepted date's check-ins come from 0161's trigger; the runs are limited
// to this file's check-ins (the database is shared in CI). The acceptance: a missed check-in
// reaches the desk in one run, and running twice creates one escalation, one N25 per due time
// and one desk notice per admin.

const run = crypto.randomUUID().slice(0, 8);
const NOW = new Date('2027-03-01T20:00:00Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();

describe.skipIf(!databaseTestsReady)('the check-in jobs', () => {
  let db: Database;
  let n = 0;
  let venue = '';
  let admin = '';
  const checkinIds: string[] = [];

  beforeAll(async () => {
    db = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    const [v] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO venues (name, area, category, location)
      VALUES (${`Check ${run}`}, 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
      RETURNING id::text AS id`);
    venue = v!.id;
    const [a] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`ck-${run}@example.com`}, 'Synthetic Desk', 'Desk', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`);
    admin = a!.id;
    await db.db.execute(sql`
      INSERT INTO admin_user_roles (admin_id, role_id)
      SELECT ${admin}::uuid, r.id FROM admin_roles r
        JOIN admin_role_permissions rp ON rp.role_id = r.id AND rp.permission_key = 'safety.escalations'
       WHERE r.archived_at IS NULL
       LIMIT 1`);
  });
  afterAll(async () => {
    await locked(async () => {
      await db.db.execute(sql`DELETE FROM notifications WHERE dedupe_key LIKE ${'checkin.due:%'}
                                 AND user_id IN (SELECT id FROM users WHERE email LIKE ${`ckw.${run}.%`})`);
      await db.db.execute(sql`DELETE FROM admin_notifications WHERE admin_id = ${admin}::uuid`);
      await db.db.execute(sql`DELETE FROM safety_escalations
                               WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${`ckw.${run}.%`})`);
      await db.db.execute(sql`DELETE FROM meetups WHERE venue_id = ${venue}::uuid`);
      await db.db.execute(sql`DELETE FROM users WHERE email LIKE ${`ckw.${run}.%`}`);
      await db.db.execute(sql`DELETE FROM admin_users WHERE id = ${admin}::uuid`);
      await db.db.execute(sql`DELETE FROM venues WHERE id = ${venue}::uuid`);
    });
    await db.close();
  });

  const user = async () => {
    n += 1;
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`ckw.${run}.${n}@example.test`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`);
    return row!.id;
  };
  /** An accepted date ending `endsIn` minutes from NOW: 0161 gives both people a check-in. */
  const acceptedDate = async (endsIn: number) => {
    const [a, b] = [await user(), await user()].sort();
    const [conversation] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${a}::uuid, ${b}::uuid, 'open') RETURNING id::text AS id`);
    await db.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${conversation!.id}::uuid, ${a}::uuid), (${conversation!.id}::uuid, ${b}::uuid)`);
    const [m] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at, status)
      VALUES ('date', 'Coffee', ${a}::uuid, ${conversation!.id}::uuid, ${venue}::uuid,
              ${at(endsIn - 120)}::timestamptz, ${at(endsIn)}::timestamptz, 'accepted')
      RETURNING id::text AS id`);
    const rows = await db.db.execute<{ id: string; user_id: string }>(sql`
      SELECT id::text AS id, user_id::text AS user_id FROM safety_checkins
       WHERE meetup_id = ${m!.id}::uuid ORDER BY user_id`);
    checkinIds.push(...rows.map((r) => r.id));
    return { meetup: m!.id, a: a!, b: b!, checkins: rows.map((r) => r.id) };
  };
  const state = async (ids: string[]) =>
    (
      await db.db.execute<{ status: string; alerted: boolean }>(sql`
        SELECT status::text AS status, alert_sent_at IS NOT NULL AS alerted FROM safety_checkins
         WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[]) ORDER BY user_id`)
    ).map((r) => ({ ...r }));
  // N25 goes to push and the inbox (P-0831, MOD-11 rule 3): counted per channel.
  const n25 = async (users: string[], channel: 'push' | 'in_app' = 'push') =>
    Number(
      (
        await db.db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM notifications
           WHERE template_code = 'N25' AND channel = ${channel}::notif_channel_t
             AND user_id = ANY(${`{${users.join(',')}}`}::uuid[])`)
      )[0]!.n,
    );

  test('checkin.due: a check-in at its time becomes due and its member gets N25 once; one not yet due is left; a second run does nothing', async () => {
    const now = await acceptedDate(-1);
    const later = await acceptedDate(30);
    const options = {
      logger: recordingLogger(),
      now: NOW,
      onlyIds: [...now.checkins, ...later.checkins],
    };
    expect(await markCheckinsDue(db, options)).toEqual({ due: 2 });
    expect(await markCheckinsDue(db, options)).toEqual({ due: 0 });
    expect(await state(now.checkins)).toEqual([
      { status: 'due', alerted: false },
      { status: 'due', alerted: false },
    ]);
    expect((await state(later.checkins)).map((s) => s.status)).toEqual(['scheduled', 'scheduled']);
    // N25: one push and one inbox row per member, once.
    expect(await n25([now.a, now.b])).toBe(2);
    expect(await n25([now.a, now.b], 'in_app')).toBe(2);
    expect(await n25([later.a, later.b])).toBe(0);
  });

  test('rule 11: checkin.escalate: past respond_by with no answer, both alerted, one missed_checkin escalation each and a desk notice; an answered one and one still in time are left; a second run adds nothing', async () => {
    const missed = await acceptedDate(-30);
    const inTime = await acceptedDate(-5);
    await db.db.execute(sql`
      UPDATE safety_checkins SET status = 'ok', response = 'ok', responded_at = ${at(-20)}::timestamptz
       WHERE id = ${missed.checkins[1]!}::uuid`);
    const options = {
      logger: recordingLogger(),
      now: NOW,
      onlyIds: [...missed.checkins, ...inTime.checkins],
    };
    const first = await escalateMissedCheckins(db, options);
    const second = await escalateMissedCheckins(db, options);
    expect([first.escalated, second.escalated]).toEqual([1, 0]);
    expect(first.noticed).toBeGreaterThanOrEqual(1);
    expect(second.noticed).toBe(0);
    expect(await state(missed.checkins)).toEqual([
      { status: 'alerted', alerted: true },
      { status: 'ok', alerted: false },
    ]);
    expect((await state(inTime.checkins)).map((s) => s.status)).toEqual(['scheduled', 'scheduled']);
    const raised = await db.db.execute<{
      kind: string;
      checkin_id: string;
      public_ref: string;
      id: string;
    }>(sql`
      SELECT kind::text AS kind, checkin_id::text AS checkin_id, public_ref, id::text AS id
        FROM safety_escalations WHERE user_id = ${missed.a}::uuid`);
    expect(raised.map((r) => [r.kind, r.checkin_id])).toEqual([
      ['missed_checkin', missed.checkins[0]!],
    ]);
    const notices = await db.db.execute<{
      type: string;
      priority: number;
      title: string;
      link: string;
    }>(sql`
      SELECT type, priority, title, link FROM admin_notifications
       WHERE admin_id = ${admin}::uuid AND dedupe_key = ${`safety.escalation_created:${raised[0]!.id}`}`);
    expect(notices.map((r) => ({ ...r }))).toEqual([
      {
        type: 'safety.escalation_created',
        priority: 1,
        title: `Missed check-in ${raised[0]!.public_ref}`,
        link: `/safety/escalations/${raised[0]!.id}`,
      },
    ]);
  });

  test('a member’s open escalation for that meet-up takes the missed check-in: no second escalation', async () => {
    const date = await acceptedDate(-30);
    await db.db.execute(sql`
      INSERT INTO safety_escalations (user_id, kind, meetup_id)
      VALUES (${date.a}::uuid, 'missed_checkin', ${date.meetup}::uuid)`);
    await escalateMissedCheckins(db, {
      logger: recordingLogger(),
      now: NOW,
      onlyIds: date.checkins,
    });
    const [count] = await db.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM safety_escalations WHERE user_id = ${date.a}::uuid`);
    expect(count!.n).toBe(1);
  });

  test('escalation.created (P-0587): one per escalation the run created, after it commits, with the queue row; none for a merged one; a failed publish is logged by id', async () => {
    const fresh = await acceptedDate(-30);
    const merged = await acceptedDate(-30);
    await db.db.execute(sql`
      INSERT INTO safety_escalations (user_id, kind, meetup_id)
      VALUES (${merged.a}::uuid, 'missed_checkin', ${merged.meetup}::uuid)`);
    const sent: {
      row: { id: string; kind: string; status: string; member: unknown };
      country: string | null;
    }[] = [];
    const logger = recordingLogger();
    await escalateMissedCheckins(db, {
      logger,
      now: NOW,
      onlyIds: [fresh.checkins[0]!, merged.checkins[0]!],
      events: {
        escalationCreated: (row, country) => {
          sent.push({ row, country });
          return Promise.resolve();
        },
      },
    });
    const [created] = await db.db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM safety_escalations WHERE checkin_id = ${fresh.checkins[0]!}::uuid`);
    expect(sent.map((e) => [e.row.id, e.row.kind, e.row.status])).toEqual([
      [created!.id, 'missed_checkin', 'open'],
    ]);
    // A publish that fails: the escalation stands, the failure is logged by id only.
    const again = await acceptedDate(-30);
    await escalateMissedCheckins(db, {
      logger,
      now: NOW,
      onlyIds: [again.checkins[0]!],
      events: { escalationCreated: () => Promise.reject(new TypeError('redis')) },
    });
    const [raised] = await db.db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM safety_escalations WHERE checkin_id = ${again.checkins[0]!}::uuid`);
    expect(raised).toBeDefined();
    expect(JSON.stringify(logger.lines)).toContain(raised!.id);
  });

  test('the job wrappers run as checkin.due and checkin.escalate and log counts only', async () => {
    const date = await acceptedDate(-30);
    const logger = recordingLogger();
    const ctx = { database: db, logger } as never;
    await createCheckinDue({ run: { now: NOW, onlyIds: date.checkins } }).handle({} as never, ctx);
    await createCheckinEscalate({ run: { now: NOW, onlyIds: date.checkins } }).handle(
      {} as never,
      ctx,
    );
    expect(createCheckinDue().name).toBe('checkin.due');
    expect(createCheckinEscalate().name).toBe('checkin.escalate');
    const lines = logger.lines.map((l) => [l.message, Object.keys(l.fields ?? {}).sort()]);
    expect(lines).toContainEqual(['check-ins due', ['due']]);
    expect(lines).toContainEqual([
      'missed check-ins escalated',
      ['contacted', 'escalated', 'failed', 'noticed'],
    ]);
    expect(JSON.stringify(logger.lines)).not.toMatch(/\+\d{6,}|latitude|longitude/);
  });

  test('a block after the date does not stop the missed check-in reaching the desk (review of #555)', async () => {
    const date = await acceptedDate(-30);
    // The creator blocks the other person after the date: rule 19 hides the meet-up from B.
    await db.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${date.a}::uuid, ${date.b}::uuid, 'chat_actions')`);
    const outcome = await escalateMissedCheckins(db, {
      logger: recordingLogger(),
      now: NOW,
      onlyIds: date.checkins,
    });
    expect([outcome.escalated, outcome.failed]).toEqual([2, 0]);
    const [b] = await db.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM safety_escalations
       WHERE user_id = ${date.b}::uuid AND kind = 'missed_checkin'`);
    expect(b!.n).toBe(1);
  });

  test('a row that cannot be escalated is left live and logged by id; the others in the same run still escalate, with no spin at a batch of 1', async () => {
    const date = await acceptedDate(-30);
    const stranger = await user();
    // A check-in of someone who is not part of the meet-up: raise_escalation refuses it.
    const [bad] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by)
      VALUES (${date.meetup}::uuid, ${stranger}::uuid, ${at(-60)}::timestamptz, ${at(-45)}::timestamptz)
      RETURNING id::text AS id`);
    const logger = recordingLogger();
    const outcome = await escalateMissedCheckins(db, {
      logger,
      now: NOW,
      batchSize: 1,
      onlyIds: [bad!.id, ...date.checkins],
    });
    expect(outcome).toMatchObject({ escalated: 2, failed: 1 });
    expect(await state([bad!.id])).toEqual([{ status: 'scheduled', alerted: false }]);
    expect((await state(date.checkins)).map((s) => s.status)).toEqual(['alerted', 'alerted']);
    const failure = logger.lines.find((l) => l.message === 'missed check-in not escalated');
    expect(failure?.fields).toEqual({ checkin_id: bad!.id, error: 'Error' });
  });

  // ---- The paths the review of #555 pinned ----

  const setTimes = (id: string, due: number, respond: number, extra = sql``) =>
    db.db.execute(sql`
      UPDATE safety_checkins SET due_at = ${at(due)}::timestamptz, respond_by = ${at(respond)}::timestamptz ${extra}
       WHERE id = ${id}::uuid`);

  test('checkin.due: a snoozed check-in at its time is due, an answered one is not; due_at equal to now counts; a snooze’s new time sends N25 again, a rerun does not', async () => {
    const date = await acceptedDate(60);
    const [snoozed, answered] = date.checkins as [string, string];
    await setTimes(snoozed, 0, 15, sql`, status = 'snoozed', snooze_count = 1`);
    await setTimes(
      answered,
      -5,
      10,
      sql`, status = 'scheduled', response = 'ok', responded_at = ${at(-6)}::timestamptz`,
    );
    const options = { logger: recordingLogger(), now: NOW, onlyIds: date.checkins };
    expect(await markCheckinsDue(db, options)).toEqual({ due: 1 });
    // An answer never becomes due again, whatever its status says.
    expect((await state(date.checkins)).map((s) => s.status)).toEqual(['due', 'scheduled']);
    // The member snoozes: a new due time, and N25 again at it; a rerun at that time sends nothing.
    await setTimes(snoozed, 60, 75, sql`, status = 'snoozed', snooze_count = 2`);
    const later = { ...options, now: new Date(NOW.getTime() + 60 * 60_000) };
    expect(await markCheckinsDue(db, later)).toEqual({ due: 1 });
    await setTimes(snoozed, 60, 75, sql`, status = 'snoozed'`);
    expect(await markCheckinsDue(db, later)).toEqual({ due: 1 });
    const [row] = await db.db.execute<{ user_id: string }>(sql`
      SELECT user_id::text AS user_id FROM safety_checkins WHERE id = ${snoozed}::uuid`);
    const [count] = await db.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM notifications
       WHERE template_code = 'N25' AND channel = 'push' AND user_id = ${row!.user_id}::uuid`);
    expect(count!.n).toBe(2);
  });

  test('checkin.escalate: a due check-in past respond_by escalates, an answered one does not, and respond_by equal to now is still in time', async () => {
    const date = await acceptedDate(60);
    const [due, answered] = date.checkins as [string, string];
    await setTimes(due, -20, -5, sql`, status = 'due'`);
    await setTimes(
      answered,
      -20,
      -5,
      sql`, status = 'due', response = 'ok', responded_at = ${at(-10)}::timestamptz`,
    );
    const other = await acceptedDate(60);
    const [edge] = other.checkins as [string, string];
    await setTimes(edge, -15, 0, sql`, status = 'due'`);
    const outcome = await escalateMissedCheckins(db, {
      logger: recordingLogger(),
      now: NOW,
      onlyIds: [due, answered, edge],
    });
    expect(outcome.escalated).toBe(1);
    expect((await state([due, answered])).map((s) => s.status)).toEqual(['alerted', 'due']);
    expect((await state([edge]))[0]!.status).toBe('due');
  });

  test('desk notices: an active admin holding safety.escalations gets one; a revoked, expired or archived role, a role without it, and an inactive admin get none; a rerun adds none', async () => {
    const word = `ck${run.replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!)}`;
    const role = async (key: string, withPermission: boolean, archived = false) => {
      const [r] = await db.db.execute<{ id: string }>(sql`
        INSERT INTO admin_roles (key, name, description, archived_at)
        VALUES (${key}, ${key}, 'Synthetic role for the check-in job test', ${archived ? sql`now()` : sql`NULL`})
        RETURNING id::text AS id`);
      // Every role holds some permission; only safety.escalations brings the notice.
      await db.db.execute(sql`
        INSERT INTO admin_role_permissions (role_id, permission_key)
        VALUES (${r!.id}::uuid, ${withPermission ? 'safety.escalations' : 'users.read'})`);
      return r!.id;
    };
    const yes = await role(`${word}_yes`, true);
    const no = await role(`${word}_no`, false);
    const archived = await role(`${word}_old`, true, true);
    const admins: Record<string, string> = {};
    const adminWith = async (
      label: string,
      roleId: string,
      opts: { status?: string; revoked?: boolean; expired?: boolean } = {},
    ) => {
      const [a] = await db.db.execute<{ id: string }>(sql`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
        VALUES (${`ck-${run}-${label}@example.com`}, 'Synthetic Desk', 'Desk', ${opts.status ?? 'active'}::admin_status_t,
                'not-a-real-hash')
        RETURNING id::text AS id`);
      await db.db.execute(sql`
        INSERT INTO admin_user_roles (admin_id, role_id, granted_at, expires_at, revoked_at)
        VALUES (${a!.id}::uuid, ${roleId}::uuid, now() - interval '2 days',
                ${opts.expired ? sql`now() - interval '1 day'` : sql`NULL`},
                ${opts.revoked ? sql`now() - interval '1 day'` : sql`NULL`})`);
      admins[label] = a!.id;
    };
    try {
      await adminWith('holder', yes);
      await adminWith('revoked', yes, { revoked: true });
      await adminWith('expired', yes, { expired: true });
      await adminWith('archived', archived);
      await adminWith('noperm', no);
      await adminWith('inactive', yes, { status: 'suspended' });
      const date = await acceptedDate(-30);
      const options = { logger: recordingLogger(), now: NOW, onlyIds: date.checkins };
      await escalateMissedCheckins(db, options);
      // A rerun of the same escalation (the check-ins put back as live): no second notice.
      await db.db.execute(sql`
        UPDATE safety_checkins SET status = 'due', alert_sent_at = NULL
         WHERE id = ANY(${`{${date.checkins.join(',')}}`}::uuid[])`);
      const rerun = await escalateMissedCheckins(db, options);
      expect([rerun.escalated, rerun.failed]).toEqual([2, 0]);
      const counts = await db.db.execute<{ admin_id: string; n: number }>(sql`
        SELECT admin_id::text AS admin_id, count(*)::int AS n FROM admin_notifications
         WHERE admin_id = ANY(${`{${Object.values(admins).join(',')}}`}::uuid[])
           AND type = 'safety.escalation_created'
         GROUP BY admin_id`);
      const byLabel = Object.fromEntries(
        Object.entries(admins).map(([label, id]) => [
          label,
          counts.find((c) => c.admin_id === id)?.n ?? 0,
        ]),
      );
      // Two members missed the check-in: two escalations, one notice each for the holder.
      expect(byLabel).toEqual({
        holder: 2,
        revoked: 0,
        expired: 0,
        archived: 0,
        noperm: 0,
        inactive: 0,
      });
    } finally {
      await locked(async () => {
        await db.db.execute(
          sql`DELETE FROM admin_notifications WHERE admin_id = ANY(${`{${Object.values(admins).join(',')}}`}::uuid[])`,
        );
        await db.db.execute(
          sql`DELETE FROM admin_user_roles WHERE admin_id = ANY(${`{${Object.values(admins).join(',')}}`}::uuid[])`,
        );
        await db.db.execute(
          sql`DELETE FROM admin_users WHERE id = ANY(${`{${Object.values(admins).join(',')}}`}::uuid[])`,
        );
        await db.db.execute(
          sql`DELETE FROM admin_roles WHERE id = ANY(${`{${yes},${no},${archived}}`}::uuid[])`,
        );
      });
    }
  });

  test('rule 11 (P-0568): each active trusted contact gets one missed_checkin message, a contact still waiting for YES none; a second run adds nothing', async () => {
    const date = await acceptedDate(-30);
    const contact = async (phone: string, active: boolean) => {
      const [row] = await db.db.execute<{ id: string }>(sql`
        INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at)
        VALUES (${date.a}::uuid, 'Contact', ${phone}, 'sms',
                ${active ? 'active' : 'waiting_opt_in'}::trusted_status_t, now(),
                ${active ? sql`now()` : sql`NULL`})
        RETURNING id::text AS id`);
      return row!.id;
    };
    const active = await contact('+2348030000201', true);
    const waiting = await contact('+2348030000202', false);
    const options = { logger: recordingLogger(), now: NOW, onlyIds: date.checkins };
    const first = await escalateMissedCheckins(db, options);
    const second = await escalateMissedCheckins(db, options);
    expect([first.contacted, second.contacted]).toEqual([1, 0]);
    const messages = await db.db.execute<{
      contact: string;
      kind: string;
      meetup_id: string;
      channel: string;
    }>(sql`
      SELECT trusted_contact_id::text AS contact, kind, meetup_id::text AS meetup_id, channel::text AS channel
        FROM trusted_contact_messages
       WHERE trusted_contact_id = ANY(${`{${active},${waiting}}`}::uuid[])`);
    expect(messages.map((m) => ({ ...m }))).toEqual([
      { contact: active, kind: 'missed_checkin', meetup_id: date.meetup, channel: 'sms' },
    ]);
    const [e] = await db.db.execute<{ notified: boolean }>(sql`
      SELECT contacts_notified_at IS NOT NULL AS notified FROM safety_escalations
       WHERE user_id = ${date.a}::uuid AND kind = 'missed_checkin'`);
    expect(e!.notified).toBe(true);
  });

  test('two meet-ups missed: each active contact gets one message for each; with no active contact the escalation is not marked contacted', async () => {
    const first = await acceptedDate(-30);
    const a = first.a;
    const [sister] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at)
      VALUES (${a}::uuid, 'Sister', '+2348030000211', 'sms', 'active', now(), now())
      RETURNING id::text AS id`);
    // A second date of the same member, in a chat with someone else.
    const other = await user();
    const [low, high] = [a, other].sort();
    const [chat] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low}::uuid, ${high}::uuid, 'open') RETURNING id::text AS id`);
    await db.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${chat!.id}::uuid, ${a}::uuid), (${chat!.id}::uuid, ${other}::uuid)`);
    const [second] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at, status)
      VALUES ('date', 'Tea', ${a}::uuid, ${chat!.id}::uuid, ${venue}::uuid,
              ${at(-150)}::timestamptz, ${at(-30)}::timestamptz, 'accepted')
      RETURNING id::text AS id`);
    const secondCheckins = (
      await db.db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM safety_checkins WHERE meetup_id = ${second!.id}::uuid`)
    ).map((r) => r.id);
    const outcome = await escalateMissedCheckins(db, {
      logger: recordingLogger(),
      now: NOW,
      onlyIds: [...first.checkins, ...secondCheckins],
    });
    expect(outcome.contacted).toBe(2);
    const messages = await db.db.execute<{ meetup_id: string }>(sql`
      SELECT meetup_id::text AS meetup_id FROM trusted_contact_messages
       WHERE trusted_contact_id = ${sister!.id}::uuid AND kind = 'missed_checkin' ORDER BY meetup_id`);
    expect(messages.map((m) => m.meetup_id)).toEqual([first.meetup, second!.id].sort());
    // B, the other person of the first date, has no contacts: B's escalation is not marked.
    const [b] = await db.db.execute<{ notified: boolean }>(sql`
      SELECT contacts_notified_at IS NOT NULL AS notified FROM safety_escalations
       WHERE user_id = ${first.b}::uuid AND kind = 'missed_checkin'`);
    expect(b!.notified).toBe(false);
  });

  // ---- P-1086 (TRX-862; P-1082 #2; coordinator ruling, 26 Dec 2026) ----

  test('a check-in that cannot be escalated alerts once, by its id, across several runs; it is still tried on every run, and escalates once the cause is fixed', async () => {
    const date = await acceptedDate(-30);
    const stranger = await user();
    // A check-in of someone who is not part of the meet-up: raise_escalation refuses it.
    const [bad] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by)
      VALUES (${date.meetup}::uuid, ${stranger}::uuid, ${at(-60)}::timestamptz, ${at(-45)}::timestamptz)
      RETURNING id::text AS id`);
    const watcher = await testAdminHolding(db.sql, ['jobs.read', 'safety.escalations']);
    try {
      const options = {
        logger: recordingLogger(),
        now: NOW,
        onlyIds: [bad!.id],
        notifier: postgresFailureNotifier(db),
      };
      // Three runs: each tries the check-in again (failed: 1), and it stays live.
      for (let n = 0; n < 3; n += 1) {
        expect(await escalateMissedCheckins(db, options)).toMatchObject({
          escalated: 0,
          failed: 1,
        });
        expect(await state([bad!.id])).toEqual([{ status: 'scheduled', alerted: false }]);
      }
      // One job.failed and one desk notice, however many runs failed.
      expect(await watcher.jobFailed('checkin.escalate', bad!.id)).toBe(1);
      const desk = await watcher.notices(`safety.checkin_not_escalated:${bad!.id}`);
      expect(desk).toEqual([
        {
          type: 'safety.checkin_not_escalated',
          priority: 1,
          title: `Missed check-in not escalated: meet-up ${date.meetup}`,
          link: '/safety/escalations',
        },
      ]);
      // Rule 28: ids only, never the member's name or e-mail.
      expect(JSON.stringify(desk)).not.toMatch(/Synthetic|example\.test/);
      // The cause fixed (the member now takes part in the meet-up): the next run escalates it.
      await db.db.execute(sql`
        INSERT INTO meetup_rsvps (meetup_id, user_id, status)
        VALUES (${date.meetup}::uuid, ${stranger}::uuid, 'going')`);
      expect(await escalateMissedCheckins(db, options)).toMatchObject({ escalated: 1, failed: 0 });
      expect(await state([bad!.id])).toEqual([{ status: 'alerted', alerted: true }]);
      expect(await watcher.jobFailed('checkin.escalate', bad!.id)).toBe(1);
    } finally {
      await watcher.remove();
    }
  });

  test('a check-in that escalates raises no job.failed and no desk alert', async () => {
    const date = await acceptedDate(-30);
    const watcher = await testAdminHolding(db.sql, ['jobs.read', 'safety.escalations']);
    try {
      const outcome = await escalateMissedCheckins(db, {
        logger: recordingLogger(),
        now: NOW,
        onlyIds: date.checkins,
        notifier: postgresFailureNotifier(db),
      });
      expect(outcome).toMatchObject({ escalated: 2, failed: 0 });
      for (const id of date.checkins) {
        expect(await watcher.jobFailed('checkin.escalate', id)).toBe(0);
        expect(await watcher.notices(`safety.checkin_not_escalated:${id}`)).toEqual([]);
      }
    } finally {
      await watcher.remove();
    }
  });
});
