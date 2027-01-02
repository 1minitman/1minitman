import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PROBLEM_TYPE_PREFIX } from '@1minitman/contracts';
import { meetupCreateRoute } from '@1minitman/contracts/routes';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import { createEntitlementResolver } from '@1minitman/entitlements';
import { createMiddleware } from 'hono/factory';
import postgres from 'postgres';
import type { MemberGuards } from '../../platform/auth/member';
import { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import type { Logger } from '../../platform/logger';
import { surfaceContext } from '../../surfaces';
import { violationsOf } from '../../surfaces/response-check.test-support';
import { postgresGroupCardWrites, type GroupCardWrites } from '../groups';
import { postgresEntitlementSource } from '../member-identity/infrastructure/account-repository';
import { createMeetups, mountMeetupsRoutes, postgresMeetupsStore } from './index';

// MOD-13-API-03 (P-0555; TRX-340) on PostgreSQL through the member login: the service and store
// over migration 0154's definers and 0142's row security (0150's group rule). A date from create
// to accept by a new time to cancel, read by each person; a group event whose detail never names
// who else is going, and hides a member blocked with the caller (rule 19); rule 29's pair cancel;
// a stranger's 404. A group event's pinned card is posted with it and unpinned by its cancel, in
// the same transaction (P-1288); a lapsed owner or admin writes neither, in any group (DEC-031,
// P-1306). Each refusal of the card reaches `POST /v1/meetups` as a declared problem (P-1310).
// Fixtures go in through the owner and are deleted in afterAll.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
// Letters only for a group name: ck_groups_name_contact refuses a run of five digits.
const word = run.replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

describe.skipIf(!memberUrl || !ownerUrl)('meet-ups on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const users: string[] = [];
  let venue = '';
  let n = 0;
  // A group event's creator posts its card, so they hold groups.post (MOD-12 rule 10, P-1306); the
  // DEC-031 test below reads the real plans instead.
  const posting = {
    resolve: () => Promise.resolve({ entitlements: { 'groups.post': true } }),
  } as never;
  const meetups = () =>
    createMeetups({ store: postgresMeetupsStore(database), entitlements: posting });

  const person = async (verified = true) => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country, is_verified, verified_at)
      VALUES (${`mt.${run}.${n}@example.test`}, 'NG', ${verified}, ${verified ? new Date() : null})
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };
  const chat = async (x: string, y: string) => {
    const [low, high] = x < y ? [x, y] : [y, x];
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
    await owner`
      INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
      VALUES (${row!.id}, ${x}, true, now()), (${row!.id}, ${y}, true, now())`;
    return row!.id;
  };

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO venues (name, area, category, location)
      VALUES (${`Meet ${run}`}, 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
      RETURNING id::text AS id`;
    venue = row!.id;
  });
  afterAll(async () => {
    if (users.length > 0) {
      await owner`DELETE FROM safety_escalations WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_messages WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM meetups WHERE created_by = ANY(${users}::uuid[])`;
      await owner`DELETE FROM messages WHERE sender_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM conversations WHERE user_a = ANY(${users}::uuid[]) OR user_b = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_members WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM blocks WHERE blocker_id = ANY(${users}::uuid[])`;
      // P-1305's store plan, its event and grant.
      await owner`DELETE FROM subscription_events WHERE subscription_id IN
                    (SELECT id FROM subscriptions WHERE user_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    if (venue) await owner`DELETE FROM venues WHERE id = ${venue}::uuid`;
    await owner.end();
    await database.close();
  });

  test('a date: create, both read it, a new time is suggested and accepted, then cancelled; a stranger reads nothing', async () => {
    const [a, b, stranger] = [await person(), await person(), await person()];
    const conversation = await chat(a, b);
    const m = meetups();
    const created = await m.create(a, {
      kind: 'date',
      title: 'Coffee',
      venue_id: venue,
      starts_at: inHours(24),
      conversation_id: conversation,
      share_with_trusted: true,
    });
    expect(created).toMatchObject({
      kind: 'date',
      status: 'proposed',
      created_by: a,
      venue: { id: venue, location: { latitude: 6.4281, longitude: 3.4219 } },
    });
    const byB = await m.detail(b, created.id);
    expect(byB.rsvps.map((r) => [r.user_id, r.status])).toEqual([[b, 'invited']]);
    expect(byB.my_rsvp).toMatchObject({ user_id: b, status: 'invited' });

    const proposed = await m.propose(b, created.id, { starts_at: inHours(30) });
    expect(proposed).toMatchObject({
      proposal: { proposed_by: b, status: 'pending' },
      meetup_status: 'new_time_suggested',
    });
    const accepted = await m.respond(a, created.id, { status: 'going', added_to_calendar: true });
    expect(accepted).toMatchObject({
      rsvp: { user_id: a, status: 'going', added_to_calendar: true },
      meetup_status: 'accepted',
    });
    const after = await m.detail(a, created.id);
    expect([after.status, after.proposals.map((p) => p.status)]).toEqual([
      'accepted',
      ['accepted'],
    ]);
    expect(Math.abs(Date.parse(after.starts_at) - Date.parse(inHours(30)))).toBeLessThan(60_000);

    await expect(m.detail(stranger, created.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(m.cancel(stranger, created.id, {})).rejects.toMatchObject({ code: 'not_found' });
    const cancelled = await m.cancel(b, created.id, { reason: 'Something came up' });
    expect([cancelled.status, cancelled.cancel_reason_code]).toEqual([
      'cancelled',
      'member_cancelled',
    ]);
    // A second invite opens once the first is cancelled.
    const again = await m.create(b, {
      kind: 'date',
      title: 'Lunch',
      venue_id: venue,
      starts_at: inHours(48),
      conversation_id: conversation,
      share_with_trusted: false,
    });
    expect(again.status).toBe('proposed');
    await expect(
      m.create(a, {
        kind: 'date',
        title: 'Dinner',
        venue_id: venue,
        starts_at: inHours(50),
        conversation_id: conversation,
        share_with_trusted: true,
      }),
    ).rejects.toMatchObject({ code: 'illegal_state' });
  });

  test('P-1305 (GAP-MOD10-101): an unverified member whose store Premium purchase was honoured and flagged is still refused a verification-gated action', async () => {
    const [host, buyer] = [await person(), await person(false)];
    const [group] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
      VALUES (${host}, ${`Flagged ${word}`}, 'active', now()) RETURNING id::text AS id`;
    for (const [member, role] of [
      [host, 'owner'],
      [buyer, 'member'],
    ] as const) {
      await owner`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at)
        VALUES (${group!.id}, ${member}, ${role}::group_role_t, 'active', now())`;
    }
    // As billing.sync leaves an unverified member's store purchase: granted, its event flagged.
    const [price] = await owner<{ id: string }[]>`
      SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = 'app_store'
       ORDER BY pr.version DESC LIMIT 1`;
    const [sub] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      VALUES (${buyer}, 'premium', ${price!.id}, 'app_store', ${`p1305.${run}`}, 'active',
              now() - interval '1 day', now() + interval '29 days')
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO subscription_events (subscription_id, event, to_plan, details, occurred_at)
      VALUES (${sub!.id}, 'created', 'premium',
              ${JSON.stringify({ store: 'app_store', type: 'INITIAL_PURCHASE', review_flag: 'verification_required' })}::text::jsonb,
              now())`;
    await owner`
      SELECT grant_entitlement(${buyer}::uuid, 'subscription'::grant_source_t, ${sub!.id}::uuid,
                               'premium'::plan_t, now() - interval '1 day',
                               now() + interval '29 days', 'test'::text)`;
    const m = meetups();
    const ev = await m.create(host, {
      kind: 'group',
      title: 'Flagged buyer',
      venue_id: venue,
      starts_at: inHours(72),
      group_id: group!.id,
      capacity: 10,
      share_with_trusted: true,
    });
    await expect(
      m.respond(buyer, ev.id, { status: 'going', added_to_calendar: false }),
    ).rejects.toMatchObject({ code: 'verification_required' });
  });

  test('a group event: counts and the caller’s own RSVP only, a member blocked with the caller not counted (blocked pairs, MOD-12 rule 19); join rules through the service', async () => {
    const [host, c, d, blocked] = [
      await person(),
      await person(),
      await person(false),
      await person(),
    ];
    const [group] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
      VALUES (${host}, ${`Readers ${word}`}, 'active', now()) RETURNING id::text AS id`;
    for (const [member, role] of [
      [host, 'owner'],
      [c, 'member'],
      [d, 'member'],
      [blocked, 'member'],
    ] as const) {
      await owner`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at)
        VALUES (${group!.id}, ${member}, ${role}::group_role_t, 'active', now())`;
    }
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${c}, ${blocked}, 'group')`;
    const m = meetups();
    const ev = await m.create(host, {
      kind: 'group',
      title: 'Book club',
      venue_id: venue,
      starts_at: inHours(72),
      group_id: group!.id,
      capacity: 10,
      share_with_trusted: true,
    });
    await expect(
      m.create(c, {
        kind: 'group',
        title: 'Not mine',
        venue_id: venue,
        starts_at: inHours(72),
        group_id: group!.id,
        share_with_trusted: true,
      }),
    ).rejects.toMatchObject({ code: 'permission' });
    await expect(
      m.respond(d, ev.id, { status: 'going', added_to_calendar: false }),
    ).rejects.toMatchObject({
      code: 'verification_required',
    });
    await m.respond(blocked, ev.id, { status: 'going', added_to_calendar: false });
    const mine = await m.respond(c, ev.id, { status: 'maybe', added_to_calendar: false });
    expect(mine).toMatchObject({
      rsvp: { user_id: c, status: 'maybe' },
      meetup_status: 'scheduled',
    });
    const seen = await m.detail(c, ev.id);
    expect({
      rsvps: seen.rsvps,
      going: seen.going_count,
      maybe: seen.maybe_count,
      mine: seen.my_rsvp?.status,
    }).toEqual({
      rsvps: [],
      // The host only: the member c blocked is not counted for c.
      going: 1,
      maybe: 1,
      mine: 'maybe',
    });
    expect((await m.detail(host, ev.id)).going_count).toBe(2);
  });

  // P-1069 (TRX-845; P-1068 survey): respond_meetup() locks the meet-up row before it counts who
  // is going (0154:250, 318-321). Two members answer going at once for the last place.
  test('RSVP capacity under a race: two going at once with one place left; one is going, the other is refused full (P-1069)', async () => {
    const [host, c, d] = [await person(), await person(), await person()];
    const [group] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
      VALUES (${host}, ${`Racers ${word}`}, 'active', now()) RETURNING id::text AS id`;
    for (const [member, role] of [
      [host, 'owner'],
      [c, 'member'],
      [d, 'member'],
    ] as const) {
      await owner`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at)
        VALUES (${group!.id}, ${member}, ${role}::group_role_t, 'active', now())`;
    }
    const m = meetups();
    // The creator is going, so a capacity of 2 leaves one place.
    const ev = await m.create(host, {
      kind: 'group',
      title: 'Last place',
      venue_id: venue,
      starts_at: inHours(72),
      group_id: group!.id,
      capacity: 2,
      join_rule: 'any_member',
      share_with_trusted: false,
    });
    const outcomes = await Promise.allSettled(
      [c, d].map((who) => m.respond(who, ev.id, { status: 'going', added_to_calendar: false })),
    );
    const refused = outcomes.filter((o) => o.status === 'rejected');
    const [going] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM meetup_rsvps WHERE meetup_id = ${ev.id}::uuid AND status = 'going'`;
    expect({
      fulfilled: outcomes.filter((o) => o.status === 'fulfilled').length,
      refused: refused.map((o) => ({
        code: (o.reason as { code?: string }).code,
        detail: (o.reason as { details?: { detail?: string } }).details?.detail,
      })),
      going: going!.n,
    }).toEqual({
      fulfilled: 1,
      refused: [{ code: 'illegal_state', detail: 'The event is full.' }],
      going: 2,
    });
  });

  test('rule 29: cancelMeetupsForPair cancels the actor’s open dates with the other member only', async () => {
    const [a, b, c] = [await person(), await person(), await person()];
    const ab = await chat(a, b);
    const ac = await chat(a, c);
    const m = meetups();
    const withB = await m.create(a, {
      kind: 'date',
      title: 'Coffee',
      venue_id: venue,
      starts_at: inHours(24),
      conversation_id: ab,
      share_with_trusted: true,
    });
    const withC = await m.create(a, {
      kind: 'date',
      title: 'Tea',
      venue_id: venue,
      starts_at: inHours(24),
      conversation_id: ac,
      share_with_trusted: true,
    });
    // Only after a block (the caller's own pair, blocked).
    await expect(m.cancelMeetupsForPair(b, a)).rejects.toMatchObject({ code: 'illegal_state' });
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${b}, ${a}, 'chat_actions')`;
    expect(await m.cancelMeetupsForPair(b, a)).toBe(1);
    expect([(await m.detail(a, withB.id)).status, (await m.detail(a, withC.id)).status]).toEqual([
      'cancelled',
      'proposed',
    ]);
  });

  test('EV5 through the member login: an accepted date’s check-in is the member’s own; ok, a snooze, and help that returns one escalation per client id', async () => {
    const [a, b] = [await person(), await person()];
    const conversation = await chat(a, b);
    const m = meetups();
    const created = await m.create(a, {
      kind: 'date',
      title: 'Coffee',
      venue_id: venue,
      starts_at: inHours(24),
      conversation_id: conversation,
      share_with_trusted: true,
    });
    await expect(m.snoozeCheckin(a, created.id)).rejects.toMatchObject({ code: 'not_found' });
    await m.respond(b, created.id, { status: 'going', added_to_calendar: false });
    const mine = (await m.detail(a, created.id)).my_checkin;
    expect(mine).toMatchObject({ status: 'scheduled', snooze_count: 0, response: null });
    expect(mine!.due_at).toBe((await m.detail(a, created.id)).ends_at);
    const snoozed = await m.snoozeCheckin(a, created.id);
    expect([snoozed.status, snoozed.snooze_count]).toEqual(['snoozed', 1]);
    await expect(m.answerCheckin(b, created.id, { response: 'ok' })).rejects.toMatchObject({
      code: 'illegal_state',
    });
    await owner`UPDATE safety_checkins SET due_at = now() - interval '5 minutes',
                       respond_by = now() + interval '10 minutes'
                 WHERE meetup_id = ${created.id}::uuid AND user_id = ${b}::uuid`;
    const ok = await m.answerCheckin(b, created.id, { response: 'ok' });
    expect([ok.status, ok.response]).toEqual(['ok', 'ok']);
    await expect(m.answerCheckin(b, created.id, { response: 'ok' })).rejects.toMatchObject({
      code: 'illegal_state',
    });
    const key = crypto.randomUUID();
    const help = await m.help(a, { kind: 'need_help', meetup_id: created.id, client_id: key });
    const again = await m.help(a, { kind: 'need_help', meetup_id: created.id, client_id: key });
    expect(help.public_ref).toMatch(/^SE-\d+$/);
    expect(again).toEqual(help);
    const [count] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM safety_escalations WHERE user_id = ${a}::uuid`;
    expect(count!.n).toBe(1);
    await expect(
      m.raiseEscalation({ userId: b, kind: 'need_help', meetupId: created.id, clientId: key }),
    ).resolves.toMatchObject({ created: true });
  });

  test('P-1431 (rule 11): the coarse location on the member’s own check-in: snapped, replaced, kept by a snooze, need_help and help, cleared by ok; never failing the answer or the press', async () => {
    const [a, b] = [await person(), await person()];
    const conversation = await chat(a, b);
    const m = meetups();
    const created = await m.create(a, {
      kind: 'date',
      title: 'Coffee',
      venue_id: venue,
      starts_at: inHours(24),
      conversation_id: conversation,
      share_with_trusted: true,
    });
    await m.respond(b, created.id, { status: 'going', added_to_calendar: false });
    const kept = async (user: string) => {
      const [row] = await owner<{ lat: number | null; lng: number | null }[]>`
        SELECT ST_Y(last_coarse_location::geometry) AS lat,
               ST_X(last_coarse_location::geometry) AS lng
          FROM safety_checkins WHERE meetup_id = ${created.id}::uuid AND user_id = ${user}::uuid`;
      return row!;
    };
    const due = (user: string) => owner`
      UPDATE safety_checkins SET due_at = now() - interval '5 minutes',
             respond_by = now() + interval '10 minutes'
       WHERE meetup_id = ${created.id}::uuid AND user_id = ${user}::uuid`;

    // A snooze keeps it, snapped: the precise point is never stored.
    await m.snoozeCheckin(a, created.id, {
      coarse_location: { latitude: 6.432187, longitude: 3.421946 },
    });
    expect((await kept(a)).lat).toBeCloseTo(6.43, 10);
    expect((await kept(a)).lng).toBeCloseTo(3.42, 10);
    expect((await kept(b)).lat).toBeNull();
    // A snooze without one leaves it as it was.
    await m.snoozeCheckin(a, created.id);
    expect((await kept(a)).lat).toBeCloseTo(6.43, 10);

    // need_help replaces it: one value.
    await due(a);
    await m.answerCheckin(a, created.id, {
      response: 'need_help',
      coarse_location: { latitude: 6.5149, longitude: 3.3791 },
    });
    // The nearest grid line: 3.3791 is 3.38.
    expect((await kept(a)).lat).toBeCloseTo(6.51, 10);
    expect((await kept(a)).lng).toBeCloseTo(3.38, 10);

    // ok clears anything kept, even with a point sent.
    await owner`UPDATE safety_checkins SET last_coarse_location = 'SRID=4326;POINT(3.42 6.43)'
                 WHERE meetup_id = ${created.id}::uuid AND user_id = ${b}::uuid`;
    await due(b);
    await m.answerCheckin(b, created.id, {
      response: 'ok',
      coarse_location: { latitude: 6.43, longitude: 3.42 },
    });
    expect(await kept(b)).toEqual({ lat: null, lng: null });

    // Help on an answered-ok check-in still answers; nothing is kept. Without a meet-up: ignored.
    const help = await m.help(b, {
      kind: 'need_help',
      meetup_id: created.id,
      client_id: crypto.randomUUID(),
      coarse_location: { latitude: 6.6, longitude: 3.3 },
    });
    expect(help.public_ref).toMatch(/^SE-\d+$/);
    expect(await kept(b)).toEqual({ lat: null, lng: null });
    await m.help(a, {
      kind: 'emergency_call',
      client_id: crypto.randomUUID(),
      coarse_location: { latitude: 6.7, longitude: 3.2 },
    });
    expect((await kept(a)).lat).toBeCloseTo(6.51, 10);

    // Help naming the meet-up keeps it on the presser's open check-in.
    await owner`UPDATE safety_checkins SET status = 'alerted'
                 WHERE meetup_id = ${created.id}::uuid AND user_id = ${a}::uuid`;
    await m.help(a, {
      kind: 'need_help',
      meetup_id: created.id,
      client_id: crypto.randomUUID(),
      coarse_location: { latitude: 6.4551, longitude: 3.3941 },
    });
    expect((await kept(a)).lat).toBeCloseTo(6.46, 10);
    expect((await kept(a)).lng).toBeCloseTo(3.39, 10);
  });

  // P-1288 (TRX-1062; GAP-MOD13-16, GAP-MOD12-42): the group event card.
  const groupWith = async (
    host: string,
    members: [string, 'admin' | 'member'][] = [],
    postRule: 'premium_plus' | 'admins' = 'premium_plus',
  ) => {
    n += 1;
    const [group] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, guidelines_accepted_at, post_rule)
      VALUES (${host}, ${`Cards ${word} ${n}`}, 'active', now(), ${postRule}::group_post_rule_t)
      RETURNING id::text AS id`;
    for (const [member, role] of [[host, 'owner'] as const, ...members]) {
      await owner`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at)
        VALUES (${group!.id}, ${member}, ${role}::group_role_t, 'active', now())`;
    }
    return group!.id;
  };
  const cardsOf = (groupId: string) =>
    owner<
      {
        id: string;
        kind: string;
        sender_id: string | null;
        body: string | null;
        meetup_id: string | null;
        is_pinned: boolean;
      }[]
    >`
      SELECT id::text AS id, kind::text AS kind, sender_id::text AS sender_id, body,
             meetup_id::text AS meetup_id, is_pinned
        FROM group_messages WHERE group_id = ${groupId}::uuid ORDER BY created_at, id`;
  const groupBody = (groupId: string, title = 'Book club') => ({
    kind: 'group' as const,
    title,
    venue_id: venue,
    starts_at: inHours(72),
    group_id: groupId,
    share_with_trusted: false,
  });
  const spy = () => {
    const calls: unknown[][] = [];
    return {
      calls,
      groupCards: {
        posted: (...args: unknown[]) => {
          calls.push(['posted', ...args]);
          return Promise.resolve();
        },
        unpinned: (...args: unknown[]) => {
          calls.push(['unpinned', ...args]);
          return Promise.resolve();
        },
      },
    };
  };
  const withCards = (frames: ReturnType<typeof spy>, cards?: GroupCardWrites) =>
    createMeetups({
      store: postgresMeetupsStore(database, cards),
      entitlements: posting,
      groupCards: frames.groupCards,
    });

  test('a group event posts exactly one pinned card, as its creator, with the meet-up; its frame after the commit; a date posts none (P-1288, GAP-MOD13-16)', async () => {
    const [host, a, b] = [await person(), await person(), await person()];
    const groupId = await groupWith(host);
    const frames = spy();
    const m = withCards(frames);
    const ev = await m.create(host, groupBody(groupId));
    const cards = await cardsOf(groupId);
    expect(cards.map(({ id: _id, ...card }) => card)).toEqual([
      { kind: 'system', sender_id: null, body: null, meetup_id: ev.id, is_pinned: true },
    ]);
    expect(frames.calls).toEqual([['posted', host, groupId, cards[0]!.id]]);

    const conversation = await chat(a, b);
    const date = await m.create(a, {
      kind: 'date',
      title: 'Coffee',
      venue_id: venue,
      starts_at: inHours(24),
      conversation_id: conversation,
      share_with_trusted: true,
    });
    const [dateCards] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM group_messages WHERE meetup_id = ${date.id}::uuid`;
    expect(dateCards!.n).toBe(0);
    expect(frames.calls).toHaveLength(1);
    expect(await cardsOf(groupId)).toHaveLength(1);
  });

  // DEC-031 (P-1306, TRX-1080): the card is a post into the room, so its owner or admin creator
  // passes the send's own check (assertMayPost, P-1304) in every group.
  test('DEC-031 (P-1306): with the real entitlement read and plan roles, a lapsed owner or admin gets 403 entitlement (D15) in an admins-only and an everyone-posts group, and no meet-up or card is written; entitled, both create the meet-up and its card in both; a date is unchanged', async () => {
    const [host, admin, a, b] = [await person(), await person(), await person(), await person()];
    const adminsOnly = await groupWith(host, [[admin, 'admin']], 'admins');
    const everyone = await groupWith(host, [[admin, 'admin']]);
    const premium = (id: string) =>
      setMemberRoleForTest(id, { role: 'CLASSIC', plan: 'premium' }, ownerUrl);
    const lapse = (id: string) =>
      setMemberRoleForTest(id, { role: 'ACTIVE', plan: 'free' }, ownerUrl);
    const frames = spy();
    // A fresh resolver per round: each round reads the plan as it stands.
    const service = () =>
      createMeetups({
        store: postgresMeetupsStore(database),
        entitlements: createEntitlementResolver({ source: postgresEntitlementSource(database) }),
        groupCards: frames.groupCards,
      });
    const attempt = (actor: string, groupId: string, title: string) =>
      service()
        .create(actor, groupBody(groupId, title))
        .then(
          () => 'ok',
          (error: unknown) =>
            error instanceof ProblemError
              ? [
                  error.status,
                  error.code,
                  (error.details as { entitlement?: string }).entitlement ?? '',
                  (error.details as { upsell?: string }).upsell ?? '',
                ].join(' ')
              : String(error),
        );
    const written = async (groupId: string) =>
      (
        await owner<{ meetups: number; cards: number }[]>`
          SELECT (SELECT count(*)::int FROM meetups WHERE group_id = ${groupId}::uuid) AS meetups,
                 (SELECT count(*)::int FROM group_messages
                   WHERE group_id = ${groupId}::uuid AND kind = 'system') AS cards`
      )[0];

    for (const id of [host, admin, a]) await lapse(id);
    const lapsed = {
      owner: await attempt(host, adminsOnly, 'Lapsed owner'),
      admin: await attempt(admin, adminsOnly, 'Lapsed admin'),
    };
    const afterRefusals = await written(adminsOnly);
    const postedAfterRefusals = frames.calls.length;
    // The send's own rule (P-1304): in an everyone-posts group groups.post decides too.
    const lapsedEveryone = {
      owner: await attempt(host, everyone, 'Lapsed owner'),
      admin: await attempt(admin, everyone, 'Lapsed admin'),
    };
    const everyoneAfterRefusals = await written(everyone);
    // Unchanged: a date.
    const date = await service().create(a, {
      kind: 'date',
      title: 'Coffee',
      venue_id: venue,
      starts_at: inHours(24),
      conversation_id: await chat(a, b),
      share_with_trusted: true,
    });

    for (const id of [host, admin]) await premium(id);
    const entitled = {
      owner: await attempt(host, adminsOnly, 'Premium owner'),
      admin: await attempt(admin, adminsOnly, 'Premium admin'),
    };
    const entitledEveryone = {
      owner: await attempt(host, everyone, 'Premium owner'),
      admin: await attempt(admin, everyone, 'Premium admin'),
    };
    const cards = await cardsOf(adminsOnly);
    expect({
      lapsed,
      afterRefusals,
      postedAfterRefusals,
      lapsedEveryone,
      everyoneAfterRefusals,
      date: [date.kind, date.status],
      entitled,
      afterEntitled: await written(adminsOnly),
      entitledEveryone,
      afterEntitledEveryone: await written(everyone),
      cards: cards.map((c) => [c.kind, c.sender_id, c.is_pinned]),
    }).toEqual({
      lapsed: {
        owner: '403 entitlement groups.post D15',
        admin: '403 entitlement groups.post D15',
      },
      afterRefusals: { meetups: 0, cards: 0 },
      postedAfterRefusals: 0,
      lapsedEveryone: {
        owner: '403 entitlement groups.post D15',
        admin: '403 entitlement groups.post D15',
      },
      everyoneAfterRefusals: { meetups: 0, cards: 0 },
      date: ['date', 'proposed'],
      entitled: { owner: 'ok', admin: 'ok' },
      afterEntitled: { meetups: 2, cards: 2 },
      entitledEveryone: { owner: 'ok', admin: 'ok' },
      afterEntitledEveryone: { meetups: 2, cards: 2 },
      cards: [
        ['system', null, true],
        ['system', null, true],
      ],
    });
    const [creators] = await owner<{ by: string[] }[]>`
      SELECT array_agg(created_by::text ORDER BY created_at) AS by FROM meetups
       WHERE group_id = ${adminsOnly}::uuid`;
    expect(creators!.by).toEqual([host, admin]);
  });

  test('cancelling a group event unpins its card in the cancel: by its creator, and by the owner for an admin’s event; a repeat changes nothing (P-1288, GAP-MOD12-42)', async () => {
    const [host, admin, plain] = [await person(), await person(), await person()];
    const groupId = await groupWith(host, [
      [admin, 'admin'],
      [plain, 'member'],
    ]);
    const frames = spy();
    const m = withCards(frames);
    const byHost = await m.create(host, groupBody(groupId, 'Walk'));
    const byAdmin = await m.create(admin, groupBody(groupId, 'Swim'));
    const pinned = async () =>
      Object.fromEntries((await cardsOf(groupId)).map((c) => [c.meetup_id!, c.is_pinned]));
    expect(await pinned()).toEqual({ [byHost.id]: true, [byAdmin.id]: true });
    frames.calls.length = 0;

    await expect(m.cancel(plain, byHost.id, {})).rejects.toMatchObject({ code: 'permission' });
    expect(await pinned()).toEqual({ [byHost.id]: true, [byAdmin.id]: true });

    expect((await m.cancel(host, byHost.id, {})).status).toBe('cancelled');
    expect(await pinned()).toEqual({ [byHost.id]: false, [byAdmin.id]: true });
    expect(frames.calls).toEqual([['unpinned', host, groupId]]);

    // The owner cancels the admin's event: the owner unpins its card.
    expect((await m.cancel(host, byAdmin.id, { reason: 'Rain' })).status).toBe('cancelled');
    expect(await pinned()).toEqual({ [byHost.id]: false, [byAdmin.id]: false });
    expect(frames.calls).toEqual([
      ['unpinned', host, groupId],
      ['unpinned', host, groupId],
    ]);

    // Safe to repeat: nothing left to unpin, no frame.
    expect((await m.cancel(host, byHost.id, {})).status).toBe('cancelled');
    expect(frames.calls).toHaveLength(2);
    // A date's cancel touches no card and sends no frame.
    const [a, b] = [await person(), await person()];
    const date = await m.create(a, {
      kind: 'date',
      title: 'Tea',
      venue_id: venue,
      starts_at: inHours(24),
      conversation_id: await chat(a, b),
      share_with_trusted: true,
    });
    expect((await m.cancel(b, date.id, {})).status).toBe('cancelled');
    expect(frames.calls).toHaveLength(2);
  });

  test('the meet-up and its card roll back together: a card write that fails, or a card refused (an admin in a blocked pair with the owner, 404), leaves neither (P-1288)', async () => {
    const [host, admin] = [await person(), await person()];
    const groupId = await groupWith(host, [[admin, 'admin']]);
    const frames = spy();
    const failing: GroupCardWrites = {
      ...postgresGroupCardWrites,
      post: () => Promise.reject(new Error('card store down')),
    };
    await expect(
      withCards(frames, failing).create(host, groupBody(groupId, 'Lost')),
    ).rejects.toThrow('card store down');

    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${host}, ${admin}, 'group')`;
    await expect(
      withCards(frames).create(admin, groupBody(groupId, 'Hidden')),
    ).rejects.toMatchObject({ code: 'not_found' });

    const [left] = await owner<{ meetups: number; rsvps: number }[]>`
      SELECT (SELECT count(*)::int FROM meetups WHERE group_id = ${groupId}::uuid) AS meetups,
             (SELECT count(*)::int FROM meetup_rsvps r JOIN meetups mt ON mt.id = r.meetup_id
               WHERE mt.group_id = ${groupId}::uuid) AS rsvps`;
    expect(left).toEqual({ meetups: 0, rsvps: 0 });
    expect([...(await cardsOf(groupId))]).toEqual([]);
    expect(frames.calls).toEqual([]);
  });

  // P-1310 (TRX-1084): the card's refusals (0171, TRX-1062) are the route's, so `POST /v1/meetups`
  // declares each. `create_meetup()` checks the group and the membership first, so the card's
  // 403 and 409 come from a change that commits between those checks and the card: made here on
  // the owner connection, just before the real card post. Every answer goes through the route, so
  // the test preload's response check judges it too (P-0616).
  test('POST /v1/meetups answers each card refusal as a declared problem, with neither written: 404 (a block with the owner), 403 group_role_required (the membership ended), 409 group_paused (the group was paused) (P-1310)', async () => {
    const [host, blocked, leaver, pauser] = [
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const blockedIn = await groupWith(host, [[blocked, 'admin']]);
    const leftIn = await groupWith(host, [[leaver, 'admin']]);
    const pausedIn = await groupWith(host, [[pauser, 'admin']]);
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${host}, ${blocked}, 'group')`;
    // What commits between create_meetup()'s checks and the card, by group.
    const between: Record<string, () => Promise<unknown>> = {
      [leftIn]: () =>
        owner`UPDATE group_members SET status = 'left', left_at = now()
               WHERE group_id = ${leftIn}::uuid AND user_id = ${leaver}::uuid`,
      [pausedIn]: () => owner`UPDATE groups SET status = 'paused' WHERE id = ${pausedIn}::uuid`,
    };
    const racing: GroupCardWrites = {
      ...postgresGroupCardWrites,
      post: async (tx, actorId, groupId, meetupId) => {
        await between[groupId]?.();
        return postgresGroupCardWrites.post(tx, actorId, groupId, meetupId);
      },
    };
    const guards: MemberGuards = {
      requireMember: () =>
        createMiddleware<AppEnv>(async (c, next) => {
          c.set('member', {
            memberId: c.req.header('x-test-member')!,
            sessionId: 's',
            clientKind: 'app',
          });
          await next();
        }),
      requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
    };
    const quiet = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      child: () => quiet,
    } as unknown as Logger;
    const frames = spy();
    const app = createRouter(surfaceContext('member')).basePath('/v1');
    app.use('*', requestContext(quiet));
    app.onError(errorHandler);
    mountMeetupsRoutes(app, {
      guards,
      idempotency: createMemoryIdempotencyStore(),
      meetups: createMeetups({
        store: postgresMeetupsStore(database, racing),
        entitlements: posting,
        groupCards: frames.groupCards,
      }),
    });
    const create = async (actor: string, groupId: string) => {
      const res = await app.request('/v1/meetups', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
          'x-test-member': actor,
        },
        body: JSON.stringify(groupBody(groupId, 'Refused')),
      });
      const problem = (await res.clone().json()) as { type?: string };
      return {
        status: res.status,
        code: problem.type?.slice(PROBLEM_TYPE_PREFIX.length),
        // Against the authored contract: the status is declared, the body is a problem, and its
        // code is one the route declares for the status.
        violations: await violationsOf(meetupCreateRoute, res),
      };
    };
    const written = async (groupId: string) =>
      (
        await owner<{ meetups: number; cards: number }[]>`
          SELECT (SELECT count(*)::int FROM meetups WHERE group_id = ${groupId}::uuid) AS meetups,
                 (SELECT count(*)::int FROM group_messages WHERE group_id = ${groupId}::uuid) AS cards`
      )[0];

    expect({
      blocked: await create(blocked, blockedIn),
      left: await create(leaver, leftIn),
      paused: await create(pauser, pausedIn),
      written: [await written(blockedIn), await written(leftIn), await written(pausedIn)],
      frames: frames.calls,
    }).toEqual({
      blocked: { status: 404, code: 'not_found', violations: [] },
      left: { status: 403, code: 'group_role_required', violations: [] },
      paused: { status: 409, code: 'group_paused', violations: [] },
      written: [
        { meetups: 0, cards: 0 },
        { meetups: 0, cards: 0 },
        { meetups: 0, cards: 0 },
      ],
      frames: [],
    });
  });

  test('a card the cancelling member cannot unpin leaves the cancel standing: a plain member is refused, a member who left finds none (P-1288)', async () => {
    const [host, plain, leaver] = [await person(), await person(), await person()];
    const groupId = await groupWith(host, [
      [plain, 'member'],
      [leaver, 'member'],
    ]);
    const ev = await withCards(spy()).create(host, groupBody(groupId, 'Hike'));
    await owner`UPDATE group_members SET status = 'left', left_at = now()
                 WHERE group_id = ${groupId}::uuid AND user_id = ${leaver}::uuid`;
    const unpin = (actor: string) =>
      withMemberTx(database, actor, (tx) =>
        postgresGroupCardWrites.unpin(tx, actor, groupId, ev.id),
      );
    expect(await unpin(plain)).toBe(false);
    expect(await unpin(leaver)).toBe(false);
    expect((await cardsOf(groupId)).map((c) => c.is_pinned)).toEqual([true]);
    expect(await unpin(host)).toBe(true);
    expect(await unpin(host)).toBe(false);
  });
});
