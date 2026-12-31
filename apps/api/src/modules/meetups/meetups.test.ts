import { describe, expect, test } from 'bun:test';
import type { MeetupRefusal, MeetupWrite } from '@1minitman/db';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { surfaceContext } from '../../surfaces';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { READ_ONLY_EXEMPT_ROUTES, readOnlyGuard } from '../platform-config';
import type { Logger } from '../../platform/logger';
import type {
  CreateMeetupRequest,
  MeetupDetailRow,
  MeetupRow,
  MeetupsStore,
} from './application/meetup-ports';
import { problemFor } from './application/meetups';
import { createMeetups, mountMeetupsRoutes, type Meetups } from './index';

// MOD-13-API-03 (P-0555): the meet-up routes with a fake store. Each of 0154's refusals as its
// problem, the slot entitlement passed for a date only, the views (a date lists both RSVPs; a group
// event the counts and the caller's own only; never a location of a member), the Idempotency-Key
// on create, the bounds of the bodies, and 503 without the service. The SQL is proven in
// packages/db change-set-0154.test.ts and meetups-store.integration.test.ts.

const ME = '0190a5a0-0000-7000-8000-0000000000aa';
const OTHER = '0190a5a0-0000-7000-8000-0000000000bb';
const THIRD = '0190a5a0-0000-7000-8000-0000000000cc';
const ID = '0190a5a0-0000-7000-8000-000000000001';
const VENUE = '0190a5a0-0000-7000-8000-000000000002';
const CHAT = '0190a5a0-0000-7000-8000-000000000003';
const PROPOSAL = '0190a5a0-0000-7000-8000-000000000004';
const at = '2027-01-02T09:00:00.000000Z';

const meetup = (over: Partial<MeetupRow> = {}): MeetupRow => ({
  id: ID,
  kind: 'date',
  title: 'Coffee',
  costNote: null,
  createdBy: ME,
  conversationId: CHAT,
  groupId: null,
  venue: {
    id: VENUE,
    name: 'Synthetic cafe',
    area: 'Lekki',
    category: 'cafe',
    busyHoursNote: null,
    latitude: 6.43,
    longitude: 3.42,
  },
  startsAt: at,
  endsAt: '2027-01-02T11:00:00.000000Z',
  capacity: null,
  joinRule: 'verified_only',
  status: 'proposed',
  shareWithTrusted: true,
  inviteExpiresAt: '2027-01-01T09:00:00.000000Z',
  cancelledAt: null,
  cancelReasonCode: null,
  ...over,
});

const rsvp = (userId: string, status = 'going') => ({
  userId,
  status,
  addedToCalendar: false,
  respondedAt: at,
});

const detail = (over: Partial<MeetupDetailRow> = {}): MeetupDetailRow => ({
  ...meetup(),
  rsvps: [rsvp(OTHER, 'invited'), rsvp(ME)],
  goingCount: 1,
  maybeCount: 0,
  proposals: [],
  myCheckin: null,
  ...over,
});

const ok = <T>(value: T): MeetupWrite<T> => ({ ok: true, value });
const no = (refusal: MeetupRefusal): MeetupWrite<never> => ({ ok: false, refusal });

const fake = (over: Partial<MeetupsStore> = {}) => {
  const created: CreateMeetupRequest[] = [];
  const store: MeetupsStore = {
    create: (_m, input) => {
      created.push(input);
      return Promise.resolve(ok({ id: ID, groupId: null, cardId: null }));
    },
    groupPostContext: () => Promise.resolve(null),
    read: () => Promise.resolve(meetup()),
    detail: () => Promise.resolve(detail()),
    respond: () => Promise.resolve(ok({ rsvpStatus: 'going', meetupStatus: 'accepted' })),
    propose: () => Promise.resolve(ok(PROPOSAL)),
    cancel: () => Promise.resolve(ok({ groupId: null, cardUnpinned: false })),
    cancelForPair: () => Promise.resolve(ok({ count: 1, cancelled: [ID] })),
    rsvp: () => Promise.resolve(rsvp(ME)),
    proposal: () =>
      Promise.resolve({
        id: PROPOSAL,
        proposedBy: ME,
        startsAt: at,
        status: 'pending',
        createdAt: at,
      }),
    answerCheckin: () => Promise.resolve(ok('c1')),
    snoozeCheckin: () => Promise.resolve(ok('c1')),
    recordFeedback: () => Promise.resolve(ok(undefined)),
    checkin: () =>
      Promise.resolve({
        status: 'ok',
        dueAt: at,
        respondBy: at,
        snoozeCount: 0,
        respondedAt: at,
        response: 'ok',
      }),
    raise: (input) =>
      Promise.resolve(
        ok({ id: 'e1', publicRef: 'SE-41', status: 'open', created: input.clientId !== 'replay' }),
      ),
    ...over,
  };
  return { store, created };
};

const guards: MemberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
};
const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
} as unknown as Logger;

const appWith = (meetups: Meetups | undefined, readOnly = false) => {
  // The member surface's context, so the contract derives `maintenance` for member writes as the
  // member surface does (GAP-MOD13-25).
  const app = createRouter(surfaceContext('member')).basePath('/v1');
  app.use('*', requestContext(logger));
  if (readOnly) {
    // Read-only maintenance for every client, as the member surface mounts it.
    app.use(
      '*',
      readOnlyGuard(
        () => Promise.resolve({ readOnly: true, retryAfterSeconds: 60 }) as never,
        READ_ONLY_EXEMPT_ROUTES,
      ),
    );
  }
  app.onError(errorHandler);
  mountMeetupsRoutes(app, {
    guards,
    idempotency: createMemoryIdempotencyStore(),
    ...(meetups ? { meetups } : {}),
  });
  return app;
};
const slots = (value: unknown) => ({
  resolve: () => Promise.resolve({ entitlements: { 'chat.open_conversations': value } }),
});
const service = (store: MeetupsStore, slotValue: unknown = 3) =>
  createMeetups({ store, entitlements: slots(slotValue) as never });
const post = (app: ReturnType<typeof appWith>, path: string, body: unknown, key?: string) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
    body: JSON.stringify(body),
  });
const json = async (res: Response) => ({
  status: res.status,
  body: (await res.json()) as Record<string, unknown>,
});

const dateBody = {
  kind: 'date',
  title: 'Coffee',
  venue_id: VENUE,
  starts_at: '2027-01-02T10:00:00+01:00',
  conversation_id: CHAT,
};

describe('the meet-up routes', () => {
  test('create: 201 with the meet-up and the venue’s point; a date passes the member’s slot limit, Gold is unlimited, a group event none', async () => {
    const { store, created } = fake();
    const app = appWith(service(store, 3));
    const res = await json(await post(app, '/v1/meetups', dateBody, crypto.randomUUID()));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: ID,
      kind: 'date',
      venue: { id: VENUE, location: { latitude: 6.43, longitude: 3.42 } },
      status: 'proposed',
    });
    await post(appWith(service(store, null)), '/v1/meetups', dateBody, crypto.randomUUID());
    const { conversation_id: _c, ...rest } = dateBody;
    await post(
      app,
      '/v1/meetups',
      { ...rest, kind: 'group', group_id: CHAT, capacity: 20 },
      crypto.randomUUID(),
    );
    expect(created.map((c) => [c.kind, c.slotLimit, c.startsAt.toISOString()])).toEqual([
      ['date', 3, '2027-01-02T09:00:00.000Z'],
      ['date', null, '2027-01-02T09:00:00.000Z'],
      ['group', null, '2027-01-02T09:00:00.000Z'],
    ]);
    expect(created[2]).toMatchObject({
      capacity: 20,
      groupId: CHAT,
      conversationId: null,
      joinRule: null,
    });
  });

  test('create needs an Idempotency-Key, and its body is bounded before anything is read', async () => {
    const { store, created } = fake();
    const app = appWith(service(store));
    const missing = await json(await post(app, '/v1/meetups', dateBody));
    const both = await post(
      app,
      '/v1/meetups',
      { ...dateBody, group_id: CHAT },
      crypto.randomUUID(),
    );
    const ends = await post(
      app,
      '/v1/meetups',
      { ...dateBody, ends_at: '2027-01-02T09:00:00Z' },
      crypto.randomUUID(),
    );
    expect([missing.status, missing.body.reason, both.status, ends.status, created.length]).toEqual(
      [400, 'idempotency_key_required', 422, 422, 0],
    );
  });

  test('each refusal of 0154 is its contract problem', () => {
    const cases: [MeetupRefusal, number, string][] = [
      ['venue_not_usable', 422, 'validation'],
      ['time_in_past', 422, 'validation'],
      ['ends_before_start', 422, 'validation'],
      ['invalid', 422, 'validation'],
      ['not_found', 404, 'not_found'],
      ['permission', 403, 'permission'],
      ['restricted', 403, 'restricted'],
      ['verification_required', 403, 'verification_required'],
      ['expired', 410, 'expired'],
      ['not_live', 409, 'illegal_state'],
      ['open_invite', 409, 'illegal_state'],
      ['full', 409, 'illegal_state'],
      ['conversation_limit', 409, 'illegal_state'],
      ['not_open', 409, 'illegal_state'],
      ['not_blocked', 409, 'illegal_state'],
      ['snooze_limit', 409, 'illegal_state'],
      ['contact_limit', 409, 'illegal_state'],
      ['duplicate_contact', 409, 'illegal_state'],
      ['own_number', 422, 'validation'],
      ['not_due', 409, 'illegal_state'],
      ['not_ended', 409, 'illegal_state'],
      ['already_given', 409, 'illegal_state'],
    ];
    expect(cases.map(([r]) => [r, problemFor(r).status, String(problemFor(r).code)])).toEqual(
      cases.map(([r, status, code]) => [r, status, code] as (string | number)[]),
    );
    expect(problemFor('venue_not_usable').details).toMatchObject({
      errors: [{ path: 'venue_id' }],
    });
  });

  test('a refused write answers its problem and reads nothing after it', async () => {
    let reads = 0;
    const { store } = fake({
      create: () => Promise.resolve(no('permission')),
      respond: () => Promise.resolve(no('expired')),
      propose: () => Promise.resolve(no('time_in_past')),
      cancel: () => Promise.resolve(no('not_open')),
      read: () => {
        reads += 1;
        return Promise.resolve(meetup());
      },
    });
    const app = appWith(service(store));
    const statuses = [
      (await post(app, '/v1/meetups', dateBody, crypto.randomUUID())).status,
      (await post(app, `/v1/meetups/${ID}/rsvp`, { status: 'going' })).status,
      (await post(app, `/v1/meetups/${ID}/proposals`, { starts_at: '2027-01-03T10:00:00Z' }))
        .status,
      (await post(app, `/v1/meetups/${ID}/cancel`, {})).status,
    ];
    expect([statuses, reads]).toEqual([[403, 410, 422, 409], 0]);
  });

  test('P-1033: share_with_trusted is the creator’s; the other person’s calendar and answer time are theirs', async () => {
    const theirs = { ...rsvp(OTHER, 'going'), addedToCalendar: true };
    const mine = { ...rsvp(ME, 'going'), addedToCalendar: true };
    const read = async (createdBy: string) =>
      json(
        await appWith(
          service(
            fake({
              detail: () =>
                Promise.resolve(
                  detail({ createdBy, shareWithTrusted: true, rsvps: [theirs, mine] }),
                ),
            }).store,
          ),
        ).request(`/v1/meetups/${ID}`),
      );
    const asGuest = await read(OTHER);
    expect(asGuest.body).toMatchObject({
      share_with_trusted: false,
      rsvps: [
        { user_id: OTHER, added_to_calendar: false, responded_at: null },
        { user_id: ME, added_to_calendar: true, responded_at: at },
      ],
      my_rsvp: { user_id: ME, added_to_calendar: true, responded_at: at },
    });
    expect((await read(ME)).body).toMatchObject({ share_with_trusted: true });
  });

  test('the read: a date lists both RSVPs; a group event only the counts and the caller’s own; 404 when not readable', async () => {
    const date = await json(await appWith(service(fake().store)).request(`/v1/meetups/${ID}`));
    const group = await json(
      await appWith(
        service(
          fake({
            detail: () =>
              Promise.resolve(
                detail({
                  kind: 'group',
                  conversationId: null,
                  groupId: CHAT,
                  rsvps: [rsvp(ME, 'maybe'), rsvp(OTHER), rsvp(THIRD)],
                  goingCount: 2,
                  maybeCount: 1,
                  myCheckin: {
                    status: 'scheduled',
                    dueAt: at,
                    respondBy: at,
                    snoozeCount: 0,
                    respondedAt: null,
                    response: null,
                  },
                }),
              ),
          }).store,
        ),
      ).request(`/v1/meetups/${ID}`),
    );
    const missing = await appWith(
      service(fake({ detail: () => Promise.resolve(null) }).store),
    ).request(`/v1/meetups/${ID}`);
    expect(date.body).toMatchObject({
      rsvps: [
        { user_id: OTHER, status: 'invited' },
        { user_id: ME, status: 'going' },
      ],
      my_rsvp: { user_id: ME, status: 'going' },
      my_checkin: null,
    });
    expect(group.body).toMatchObject({
      rsvps: [],
      going_count: 2,
      maybe_count: 1,
      my_rsvp: { user_id: ME, status: 'maybe' },
      my_checkin: { status: 'scheduled', snooze_count: 0 },
    });
    expect(JSON.stringify(group.body)).not.toContain('coarse');
    expect(missing.status).toBe(404);
  });

  test('answer, suggest and cancel answer with what was written', async () => {
    const app = appWith(service(fake().store));
    const answered = await json(
      await post(app, `/v1/meetups/${ID}/rsvp`, { status: 'going', added_to_calendar: true }),
    );
    const proposed = await json(
      await post(app, `/v1/meetups/${ID}/proposals`, { starts_at: '2027-01-03T10:00:00Z' }),
    );
    const cancelled = await json(
      await post(app, `/v1/meetups/${ID}/cancel`, { reason: 'Plans changed' }),
    );
    expect(answered).toEqual({
      status: 200,
      body: {
        rsvp: { user_id: ME, status: 'going', added_to_calendar: false, responded_at: at },
        meetup_status: 'accepted',
      },
    });
    expect(proposed).toMatchObject({
      status: 201,
      body: { proposal: { id: PROPOSAL }, meetup_status: 'proposed' },
    });
    expect(cancelled).toMatchObject({ status: 200, body: { id: ID } });
    const bad = await post(app, `/v1/meetups/${ID}/rsvp`, { status: 'invited' });
    expect(bad.status).toBe(422);
  });

  test('a write whose row is then unreadable is a 404, not a partial answer', async () => {
    const app = appWith(
      service(
        fake({
          rsvp: () => Promise.resolve(null),
          proposal: () => Promise.resolve(null),
          read: () => Promise.resolve(null),
        }).store,
      ),
    );
    const statuses = [
      (await post(app, `/v1/meetups/${ID}/rsvp`, { status: 'declined' })).status,
      (await post(app, `/v1/meetups/${ID}/proposals`, { starts_at: '2027-01-03T10:00:00Z' }))
        .status,
      (await post(app, `/v1/meetups/${ID}/cancel`, {})).status,
    ];
    expect(statuses).toEqual([404, 404, 404]);
  });

  // P-1288 (GAP-MOD13-16, GAP-MOD12-42): the card is written in the store's transaction; the
  // service sends its frames after the commit, only for a card posted or unpinned, and a frame
  // that fails never fails the member's request.
  test('a group event’s card frames go after the write: posted on create, unpinned on cancel; none for a date or an unchanged card; a failing frame is not the member’s error', async () => {
    const GROUP = '0190a5a0-0000-7000-8000-000000000005';
    const CARD = '0190a5a0-0000-7000-8000-000000000006';
    const calls: string[][] = [];
    const frames = (fail = false) => ({
      posted: (actor: string, group: string, card: string) => {
        calls.push(['posted', actor, group, card]);
        return fail ? Promise.reject(new Error('socket down')) : Promise.resolve();
      },
      unpinned: (actor: string, group: string) => {
        calls.push(['unpinned', actor, group]);
        return fail ? Promise.reject(new Error('socket down')) : Promise.resolve();
      },
    });
    const { store } = fake({
      create: (_m, input) =>
        Promise.resolve(
          ok(
            input.kind === 'group'
              ? { id: ID, groupId: GROUP, cardId: CARD }
              : { id: ID, groupId: null, cardId: null },
          ),
        ),
      cancel: (_m, _id, note) =>
        Promise.resolve(ok({ groupId: GROUP, cardUnpinned: note !== 'again' })),
    });
    const { conversation_id: _c, ...rest } = dateBody;
    const group = { ...rest, kind: 'group' as const, group_id: GROUP, share_with_trusted: false };
    const date = { ...dateBody, kind: 'date' as const, share_with_trusted: false };
    for (const fail of [false, true]) {
      const m = createMeetups({
        store,
        entitlements: slots(3) as never,
        groupCards: frames(fail),
      });
      expect((await m.create(ME, group)).id).toBe(ID);
      expect((await m.create(ME, date)).id).toBe(ID);
      expect((await m.cancel(ME, ID, {})).id).toBe(ID);
      expect((await m.cancel(ME, ID, { reason: 'again' })).id).toBe(ID);
    }
    expect(calls).toEqual([
      ['posted', ME, GROUP, CARD],
      ['unpinned', ME, GROUP],
      ['posted', ME, GROUP, CARD],
      ['unpinned', ME, GROUP],
    ]);
    // Without the frames port the writes still answer.
    const bare = service(store);
    expect((await bare.create(ME, group)).id).toBe(ID);
    expect((await bare.cancel(ME, ID, {})).id).toBe(ID);
  });

  // DEC-031 (P-1306, TRX-1080): a group meet-up posts its card into the room, so its owner or admin
  // creator passes the send's own check (assertMayPost, P-1304) in every group.
  test('DEC-031 (P-1306): a lapsed owner or admin gets 403 entitlement (D15) before anything is written, in an admins-only and an everyone-posts group; with groups.post the meet-up is written; a plain member and an outsider are unchanged; a date reads no post context', async () => {
    const GROUP = '0190a5a0-0000-7000-8000-000000000005';
    let context: { postRule: string; role: string } | null = null;
    const contextReads: string[][] = [];
    const { store, created } = fake({
      groupPostContext: (m, g) => {
        contextReads.push([m, g]);
        return Promise.resolve(context);
      },
    });
    const resolves: string[] = [];
    const plan = (post: boolean) => ({
      resolve: (m: string) => {
        resolves.push(m);
        return Promise.resolve({
          entitlements: { 'chat.open_conversations': 3, ...(post ? { 'groups.post': true } : {}) },
        });
      },
    });
    const { conversation_id: _c, ...rest } = dateBody;
    const group = { ...rest, kind: 'group', group_id: GROUP };
    const attempt = async (
      ctx: { postRule: string; role: string } | null,
      post_: boolean,
      body: unknown = group,
    ) => {
      context = ctx;
      const app = appWith(createMeetups({ store, entitlements: plan(post_) as never }));
      const res = await json(await post(app, '/v1/meetups', body, crypto.randomUUID()));
      return res.status === 201
        ? 201
        : [res.status, res.body.reason, res.body.entitlement, res.body.upsell];
    };
    const admins = (role: string) => ({ postRule: 'admins', role });
    const refused = [403, 'entitlement', 'groups.post', 'D15'];
    expect({
      lapsedOwner: await attempt(admins('owner'), false),
      lapsedAdmin: await attempt(admins('admin'), false),
      writtenAfterRefusals: created.length,
      entitledOwner: await attempt(admins('owner'), true),
      entitledAdmin: await attempt(admins('admin'), true),
    }).toEqual({
      lapsedOwner: refused,
      lapsedAdmin: refused,
      writtenAfterRefusals: 0,
      entitledOwner: 201,
      entitledAdmin: 201,
    });
    // The send's own rule (P-1304): in an everyone-posts group groups.post decides too.
    const everyone = (role: string) => ({ postRule: 'premium_plus', role });
    expect({
      lapsedOwner: await attempt(everyone('owner'), false),
      lapsedAdmin: await attempt(everyone('admin'), false),
      writtenAfterRefusals: created.length,
      entitledOwner: await attempt(everyone('owner'), true),
      entitledAdmin: await attempt(everyone('admin'), true),
    }).toEqual({
      lapsedOwner: refused,
      lapsedAdmin: refused,
      writtenAfterRefusals: 2,
      entitledOwner: 201,
      entitledAdmin: 201,
    });
    resolves.length = 0;
    // Unchanged: a plain member of either group and a caller without an active membership get
    // create_meetup()'s answer (no entitlement read); a date reads no post context.
    expect({
      member: await attempt(admins('member'), false),
      memberEveryone: await attempt(everyone('member'), false),
      outsider: await attempt(null, false),
      date: await attempt(admins('owner'), false, dateBody),
      resolves: resolves.length,
    }).toEqual({ member: 201, memberEveryone: 201, outsider: 201, date: 201, resolves: 1 });
    // Eleven group attempts read the post context; the date none.
    expect(contextReads).toHaveLength(11);
    expect(contextReads.every(([m, g]) => m === ME && g === GROUP)).toBe(true);
    expect(created.map((c) => c.kind)).toEqual([
      'group',
      'group',
      'group',
      'group',
      'group',
      'group',
      'group',
      'date',
    ]);
  });

  test('rule 29: cancelMeetupsForPair gives the number cancelled, and a refusal as its problem', async () => {
    expect(await service(fake().store).cancelMeetupsForPair(ME, OTHER)).toBe(1);
    const refused = service(fake({ cancelForPair: () => Promise.resolve(no('invalid')) }).store);
    await expect(refused.cancelMeetupsForPair(ME, ME)).rejects.toMatchObject({
      code: 'validation',
    });
  });

  test('without the service every route answers 503 after its guard', async () => {
    const app = appWith(undefined);
    const statuses = [
      (await post(app, '/v1/meetups', dateBody, crypto.randomUUID())).status,
      (await app.request(`/v1/meetups/${ID}`)).status,
      (await post(app, `/v1/meetups/${ID}/rsvp`, { status: 'going' })).status,
      (await post(app, `/v1/meetups/${ID}/proposals`, { starts_at: '2027-01-03T10:00:00Z' }))
        .status,
      (await post(app, `/v1/meetups/${ID}/cancel`, {})).status,
    ];
    expect(statuses).toEqual([503, 503, 503, 503, 503]);
  });
});

describe('EV6: feedback (MOD-13-API-08, P-0768)', () => {
  test('204 with no body; the member is always the caller; each refusal of 0236 is its problem', async () => {
    const asked: [string, string, string][] = [];
    const app = appWith(
      service(
        fake({
          recordFeedback: (member, meetup, feeling) => {
            asked.push([member, meetup, feeling]);
            return Promise.resolve(ok(undefined));
          },
        }).store,
      ),
    );
    const res = await post(app, `/v1/meetups/${ID}/feedback`, { feeling: 'noshow' });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(asked).toEqual([[ME, ID, 'noshow']]);
    for (const [refusal, status] of [
      ['not_ended', 409],
      ['already_given', 409],
      ['not_open', 409],
      ['not_found', 404],
    ] as const) {
      const refused = appWith(
        service(fake({ recordFeedback: () => Promise.resolve(no(refusal)) }).store),
      );
      const answer = await post(refused, `/v1/meetups/${ID}/feedback`, { feeling: 'great' });
      expect({ refusal, status: answer.status }).toEqual({ refusal, status });
    }
    // Only the four feelings, and nothing else in the body.
    for (const body of [{ feeling: 'meh' }, { feeling: 'ok', about: OTHER }, {}]) {
      expect((await post(app, `/v1/meetups/${ID}/feedback`, body)).status).toBe(422);
    }
    expect(asked).toHaveLength(1);
    expect(
      (await post(appWith(undefined), `/v1/meetups/${ID}/feedback`, { feeling: 'ok' })).status,
    ).toBe(503);
  });
});

describe('EV5: the check-in and "I need help" (MOD-13-API-04)', () => {
  const HELP = { kind: 'need_help', client_id: '0190a5a0-0000-7000-8000-0000000000ee' };

  test('an answer and a snooze answer with the member’s own check-in; each refusal is its problem', async () => {
    const app = appWith(service(fake().store));
    const answered = await json(await post(app, `/v1/meetups/${ID}/checkin`, { response: 'ok' }));
    const snoozed = await json(await post(app, `/v1/meetups/${ID}/checkin/snooze`, {}));
    expect(answered).toMatchObject({ status: 200, body: { status: 'ok', response: 'ok' } });
    expect(snoozed.status).toBe(200);
    const refused = appWith(
      service(
        fake({
          answerCheckin: () => Promise.resolve(no('not_open')),
          snoozeCheckin: () => Promise.resolve(no('snooze_limit')),
        }).store,
      ),
    );
    const statuses = [
      (await post(refused, `/v1/meetups/${ID}/checkin`, { response: 'need_help' })).status,
      (await post(refused, `/v1/meetups/${ID}/checkin/snooze`, {})).status,
      (await post(refused, `/v1/meetups/${ID}/checkin`, { response: 'maybe' })).status,
    ];
    expect(statuses).toEqual([409, 409, 422]);
    const gone = appWith(service(fake({ checkin: () => Promise.resolve(null) }).store));
    expect((await post(gone, `/v1/meetups/${ID}/checkin`, { response: 'ok' })).status).toBe(404);
  });

  test('help: 201 with the reference; the member is always the caller; a repeat returns the same escalation', async () => {
    const raised: unknown[] = [];
    const { store } = fake({
      raise: (input) => {
        raised.push(input);
        return Promise.resolve(
          ok({ id: 'e1', publicRef: 'SE-41', status: 'open', created: raised.length === 1 }),
        );
      },
    });
    const app = appWith(service(store));
    const first = await json(await post(app, '/v1/safety/help', { ...HELP, meetup_id: ID }));
    const again = await json(await post(app, '/v1/safety/help', { ...HELP, meetup_id: ID }));
    expect([first, again]).toEqual([
      { status: 201, body: { public_ref: 'SE-41', status: 'open' } },
      { status: 201, body: { public_ref: 'SE-41', status: 'open' } },
    ]);
    expect(raised[0]).toEqual({
      userId: ME,
      kind: 'need_help',
      meetupId: ID,
      clientId: HELP.client_id,
    });
    const bad = await post(app, '/v1/safety/help', {
      ...HELP,
      location: { latitude: 6.4, longitude: 3.4 },
    });
    expect(bad.status).toBe(422);
  });

  test('a new escalation reaches the desk after it commits, once; a merged one does not; a failed announce never fails the member (P-0587)', async () => {
    const announced: string[] = [];
    let n = 0;
    const { store } = fake({
      raise: () => {
        n += 1;
        return Promise.resolve(
          ok({ id: `e${n}`, publicRef: `SE-${n}`, status: 'open', created: n !== 2 && n !== 5 }),
        );
      },
    });
    const s = createMeetups({
      store,
      entitlements: slots(3) as never,
      escalationRaised: (id) => {
        announced.push(id);
        return id === 'e3' ? Promise.reject(new Error('hub down')) : Promise.resolve();
      },
    });
    await s.help(ME, { kind: 'need_help', client_id: ID });
    await s.help(ME, { kind: 'need_help', client_id: ID });
    expect(await s.help(ME, { kind: 'emergency_call', client_id: ID })).toEqual({
      public_ref: 'SE-3',
      status: 'open',
    });
    await s.raiseEscalation({ userId: ME, kind: 'urgent_report', reportId: ID });
    // A report merged into the member's open escalation: nothing new to announce.
    await s.raiseEscalation({ userId: ME, kind: 'urgent_report', reportId: ID });
    expect(announced).toEqual(['e1', 'e3', 'e4']);
  });

  test('a safety answer is never refused by read-only maintenance: help, check-in and snooze go through, other writes are 503', async () => {
    const app = appWith(service(fake().store), true);
    const statuses = [
      (await post(app, '/v1/safety/help', HELP)).status,
      (await post(app, `/v1/meetups/${ID}/checkin`, { response: 'need_help' })).status,
      (await post(app, `/v1/meetups/${ID}/checkin/snooze`, {})).status,
      (await post(app, `/v1/meetups/${ID}/cancel`, {})).status,
    ];
    expect(statuses).toEqual([201, 200, 200, 503]);
  });

  test('raiseEscalation for MOD-09 and MOD-14 passes the call through and gives the escalation; a refusal is its problem', async () => {
    const s = service(fake().store);
    expect(
      await s.raiseEscalation({ userId: ME, kind: 'urgent_report', reportId: ID }),
    ).toMatchObject({
      publicRef: 'SE-41',
      created: true,
    });
    const refused = service(fake({ raise: () => Promise.resolve(no('not_found')) }).store);
    await expect(refused.raiseEscalation({ userId: ME, kind: 'need_help' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(refused.help(ME, { kind: 'need_help', client_id: ID })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('meetup.updated (P-1365, GAP-MOD13-11)', () => {
  const sentBy = (store: MeetupsStore) => {
    const sent: unknown[] = [];
    const meetups = createMeetups({
      store,
      entitlements: slots(3) as never,
      updated: (actorId, meetupId, status) => {
        sent.push({ actorId, meetupId, status });
        return Promise.resolve();
      },
    });
    return { meetups, sent };
  };

  test('an answer that moves the date’s status sends once; one that leaves it sends nothing', async () => {
    const moved = sentBy(
      fake({ read: () => Promise.resolve(meetup({ status: 'proposed' })) }).store,
    );
    await moved.meetups.respond(ME, ID, { status: 'going', added_to_calendar: false });
    expect(moved.sent).toEqual([{ actorId: ME, meetupId: ID, status: 'accepted' }]);
    const same = sentBy(
      fake({ read: () => Promise.resolve(meetup({ status: 'accepted' })) }).store,
    );
    await same.meetups.respond(ME, ID, { status: 'going', added_to_calendar: false });
    expect(same.sent).toEqual([]);
  });

  test('a cancel sends `cancelled` once; repeating it sends nothing', async () => {
    let status = 'scheduled';
    const { meetups, sent } = sentBy(
      fake({
        read: () => Promise.resolve(meetup({ status })),
        cancel: () => {
          status = 'cancelled';
          return Promise.resolve({ ok: true, value: { groupId: null, cardUnpinned: false } });
        },
      }).store,
    );
    await meetups.cancel(ME, ID, {});
    await meetups.cancel(ME, ID, {});
    expect(sent).toEqual([{ actorId: ME, meetupId: ID, status: 'cancelled' }]);
  });

  test('a new time sends `new_time_suggested` once', async () => {
    let status = 'proposed';
    const { meetups, sent } = sentBy(
      fake({
        read: () => Promise.resolve(meetup({ status })),
        propose: () => {
          status = 'new_time_suggested';
          return Promise.resolve({ ok: true, value: PROPOSAL });
        },
      }).store,
    );
    await meetups.propose(ME, ID, { starts_at: '2027-01-02T09:00:00.000Z' });
    expect(sent).toEqual([{ actorId: ME, meetupId: ID, status: 'new_time_suggested' }]);
  });

  test('rule 29: each date a pair cancel ended, once; the ids never reach the caller', async () => {
    const { meetups, sent } = sentBy(
      fake({
        cancelForPair: () =>
          Promise.resolve({ ok: true, value: { count: 2, cancelled: [ID, CHAT] } }),
      }).store,
    );
    expect(await meetups.cancelMeetupsForPair(ME, OTHER)).toBe(2);
    expect(sent).toEqual([
      { actorId: ME, meetupId: ID, status: 'cancelled' },
      { actorId: ME, meetupId: CHAT, status: 'cancelled' },
    ]);
  });

  test('a refused write sends nothing, and a failing frame never fails the request', async () => {
    const refused = sentBy(fake({ cancel: () => Promise.resolve(no('not_found')) }).store);
    await expect(refused.meetups.cancel(ME, ID, {})).rejects.toMatchObject({ code: 'not_found' });
    expect(refused.sent).toEqual([]);
    const failing = createMeetups({
      store: fake({ read: () => Promise.resolve(meetup({ status: 'proposed' })) }).store,
      entitlements: slots(3) as never,
      updated: () => Promise.reject(new Error('redis down')),
    });
    await expect(
      failing.respond(ME, ID, { status: 'going', added_to_calendar: false }),
    ).resolves.toBeDefined();
  });
});
