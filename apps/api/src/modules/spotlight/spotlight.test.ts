import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../../platform/auth/admin';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import type { Scope } from '../admin-access';
import type { AdminSpotlightTurn, SpotlightAdminStore } from './application/admin';
import { createSpotlightMember, type SpotlightMemberStore } from './application/spotlight';
import {
  SPOTLIGHT_BLACK_BADGE_UPSELL,
  SPOTLIGHT_PREMIUM_UPSELL,
  spotlightUpsell,
  turnAuditAction,
} from './domain/spotlight';
import { mountSpotlightAdminRoutes, mountSpotlightMemberRoutes } from './http/routes';

// MOD-07-API-08 (P-0434): Spotlight's rules and routes without a database. The SQL is
// spotlight.integration.test.ts.

const MEMBER = '0190a000-0000-7000-8000-000000000001';
const TURN = '0190a000-0000-7000-8000-0000000000aa';
const turn = {
  id: TURN,
  status: 'scheduled',
  starts_at: '2026-12-14T18:00:00.000Z',
  ends_at: '2026-12-14T18:30:00.000Z',
  impressions: 0,
  likes_received: 0,
  somewhats_received: 0,
};

const memberStore = (over: Partial<SpotlightMemberStore> & { turns?: number } = {}) => {
  const writes: boolean[] = [];
  const store: SpotlightMemberStore = {
    off: () => Promise.resolve(null),
    member: () =>
      Promise.resolve({ turnsPerWeek: over.turns ?? 3, isVerified: true, optOut: false }),
    turn: () => Promise.resolve(turn),
    setOptOut: (_m, optOut) => (writes.push(optOut), Promise.resolve()),
    ...over,
  };
  return { store, writes };
};

describe('the Spotlight rules', () => {
  test('the upsell: Black Badge when unverified, Premium when verified', () => {
    expect(spotlightUpsell(false)).toBe(SPOTLIGHT_BLACK_BADGE_UPSELL);
    expect(spotlightUpsell(true)).toBe(SPOTLIGHT_PREMIUM_UPSELL);
    expect(turnAuditAction('skip')).toBe('spotlight.turn.skip');
    expect(turnAuditAction('cancel')).toBe('spotlight.turn.cancel');
  });

  test('a paid member sees the turn and the opt-out, and can change the opt-out', async () => {
    const { store, writes } = memberStore();
    const spotlight = createSpotlightMember(store);
    expect(await spotlight.view(MEMBER)).toEqual({ turn, opt_out: false });
    expect(await spotlight.setOptOut(MEMBER, true)).toEqual({ opt_out: true });
    expect(writes).toEqual([true]);
  });

  test('Spotlight off for any reason: 404 feature_disabled on both routes, nothing written', async () => {
    for (const reason of ['disabled', 'peak_window_not_set', 'turn_minutes_not_set']) {
      const { store, writes } = memberStore({ off: () => Promise.resolve(reason) });
      const spotlight = createSpotlightMember(store);
      await expect(spotlight.view(MEMBER)).rejects.toMatchObject({ code: 'feature_disabled' });
      await expect(spotlight.setOptOut(MEMBER, true)).rejects.toMatchObject({
        code: 'feature_disabled',
      });
      expect(writes).toEqual([]);
    }
  });

  test('a Free tier: 403 entitlement with its upsell on both routes', async () => {
    const unverified = memberStore({
      member: () => Promise.resolve({ turnsPerWeek: 0, isVerified: false, optOut: false }),
    });
    await expect(createSpotlightMember(unverified.store).view(MEMBER)).rejects.toMatchObject({
      code: 'entitlement',
      details: { entitlement: 'spotlight.turns_per_week', upsell: 'B0' },
    });
    const verified = memberStore({ turns: 0 });
    await expect(
      createSpotlightMember(verified.store).setOptOut(MEMBER, true),
    ).rejects.toMatchObject({
      code: 'entitlement',
      details: { upsell: 'D15?plan=premium' },
    });
    expect(verified.writes).toEqual([]);
    const gone = memberStore({ member: () => Promise.resolve(null) });
    await expect(createSpotlightMember(gone.store).view(MEMBER)).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

const ADMIN = '0190a000-0000-7000-8000-0000000000ad';
const memberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('member', { memberId: MEMBER, sessionId: 's' } as never);
      await next();
    }),
} as unknown as MemberGuards;
const adminGuards = {
  requireAdmin: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('admin', { adminId: ADMIN, sessionId: 's' } as never);
      await next();
    }),
} as unknown as AdminGuards;

const adminTurn = (status: string): AdminSpotlightTurn => ({
  id: TURN,
  user_id: MEMBER,
  city_id: 7,
  week_start: '2026-12-14',
  turn_no: 1,
  position: 1,
  is_priority: true,
  starts_at: turn.starts_at,
  ends_at: turn.ends_at,
  status,
  impressions: 0,
  likes_received: 0,
  nickname: 'Ada',
  photo: { url: null, url_expires_at: null },
});

const app = (options: {
  scopes?: Scope[];
  store?: Partial<SpotlightAdminStore>;
  wired?: boolean;
}) => {
  // Each surface has its own router, as in the app: both have a `GET /spotlight`.
  const surface = () => {
    const r = createRouter();
    r.use('*', requestContext(createLogger('error')));
    r.onError(errorHandler);
    return r;
  };
  const member = surface();
  const router = surface();
  const calls: string[] = [];
  const store: SpotlightAdminStore = {
    city: (cityId) => Promise.resolve(cityId === 7 ? { country: 'NG', city: '7' } : null),
    list: () => Promise.resolve([adminTurn('scheduled')]),
    turn: (id) => Promise.resolve(id === TURN ? { country: 'NG', city: '7' } : null),
    change: (_c, _id, change) => (
      calls.push(change),
      Promise.resolve({
        ok: true as const,
        turn: adminTurn(change === 'skip' ? 'skipped' : 'cancelled'),
      })
    ),
    ...options.store,
  };
  if (options.wired === false) {
    mountSpotlightMemberRoutes(member, { guards: memberGuards });
    mountSpotlightAdminRoutes(router, {
      guards: adminGuards,
      idempotency: createMemoryIdempotencyStore(),
    });
  } else {
    mountSpotlightMemberRoutes(member, {
      guards: memberGuards,
      service: createSpotlightMember(memberStore().store),
    });
    mountSpotlightAdminRoutes(router, {
      guards: adminGuards,
      idempotency: createMemoryIdempotencyStore(),
      store,
      scopesOf: () => Promise.resolve(options.scopes ?? [{ kind: 'country', value: 'NG' }]),
    });
  }
  return { member, router, calls };
};

const post = (path: string, key = crypto.randomUUID()) =>
  new Request(`http://local${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify({ reason: 'Member asked to pause' }),
  });

describe('the Spotlight routes', () => {
  test('member: GET /spotlight and PUT /me/spotlight', async () => {
    const { member } = app({});
    const view = await member.request('/spotlight');
    expect(view.status).toBe(200);
    expect(await view.json()).toEqual({ turn, opt_out: false });
    const put = await member.request('/me/spotlight', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ opt_out: true }),
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ opt_out: true });
  });

  test('admin list: the city in scope gives its turns; outside every scope, or no such city, 404', async () => {
    const ok = await app({}).router.request('/spotlight?week=2026-12-14&city_id=7');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ items: [adminTurn('scheduled')] });
    const other = await app({ scopes: [{ kind: 'country', value: 'GH' }] }).router.request(
      '/spotlight?week=2026-12-14&city_id=7',
    );
    expect(other.status).toBe(404);
    expect((await app({}).router.request('/spotlight?week=2026-12-14&city_id=8')).status).toBe(404);
  });

  test('admin skip and cancel: in scope, changed; out of scope or unknown, 404; not scheduled, 409', async () => {
    const { router, calls } = app({ scopes: [{ kind: 'city', value: '7' }] });
    const skipped = await router.request(post(`/spotlight/${TURN}/skip`));
    expect(skipped.status).toBe(200);
    expect(await skipped.json()).toMatchObject({ status: 'skipped' });
    const cancelled = await router.request(post(`/spotlight/${TURN}/cancel`));
    expect(await cancelled.json()).toMatchObject({ status: 'cancelled' });
    expect(calls).toEqual(['skip', 'cancel']);
    const outside = app({ scopes: [{ kind: 'city', value: '9' }] });
    expect((await outside.router.request(post(`/spotlight/${TURN}/skip`))).status).toBe(404);
    expect(outside.calls).toEqual([]);
    const unknown = await router.request(
      post('/spotlight/0190a000-0000-7000-8000-0000000000ff/skip'),
    );
    expect(unknown.status).toBe(404);
    const live = app({
      store: {
        change: () => Promise.resolve({ ok: false as const, code: 'illegal_state' as const }),
      },
    });
    const refused = await live.router.request(post(`/spotlight/${TURN}/cancel`));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ reason: 'illegal_state' });
  });

  test('unwired (documents, other modules’ tests): every route answers 503', async () => {
    const { member, router } = app({ wired: false });
    expect((await member.request('/spotlight')).status).toBe(503);
    expect((await router.request('/spotlight?week=2026-12-14&city_id=7')).status).toBe(503);
    expect((await router.request(post(`/spotlight/${TURN}/skip`))).status).toBe(503);
  });
});
