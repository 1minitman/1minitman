import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import type { MembershipRefusal } from './application/groups-membership';
import {
  createGroupsMembership,
  mountGroupsMembershipRoutes,
  problemOf,
  type GroupsMembershipWriter,
} from './index';

// MOD-12-API-04 (P-0547): the membership routes with a fake writer. Each 0146 refusal is its
// contract answer; leave is 204; mute without a membership is 404; the flag; 503 without service.

const ME = '0190a5a0-0000-7000-8000-0000000000aa';
const G = '0190a5a0-0000-7000-8000-0000000000cc';
const U = '0190a5a0-0000-7000-8000-0000000000dd';
const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
} as unknown as Logger;
const guards: MemberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
};
const MEMBERSHIP = {
  status: 'active',
  role: 'member',
  muted: false,
  unreadCount: 0,
  lastReadAt: null,
  joinedAt: '2026-12-15T10:00:00.000000Z',
  requestedAt: null,
};
const MEMBER = {
  userId: U,
  nickname: 'Ada',
  role: 'member',
  status: 'active',
  joinedAt: '2026-12-15T10:00:00.000000Z',
  requestedAt: null,
};

const appWith = (writer: Partial<GroupsMembershipWriter> | null, on = true) => {
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  const full: GroupsMembershipWriter = {
    join: () => Promise.resolve({ ok: true, value: MEMBERSHIP }),
    leave: () => Promise.resolve({ ok: true, value: null }),
    mute: () => Promise.resolve(MEMBERSHIP),
    decide: () => Promise.resolve({ ok: true, value: MEMBER }),
    remove: () => Promise.resolve({ ok: true, value: { ...MEMBER, status: 'removed' } }),
    ...writer,
  };
  mountGroupsMembershipRoutes(app, {
    guards,
    ...(writer === null
      ? {}
      : {
          groups: createGroupsMembership({
            writer: full,
            flags: { isOn: () => Promise.resolve(on) },
          }),
        }),
  });
  return app;
};
const call = async (
  app: ReturnType<typeof appWith>,
  method: string,
  path: string,
  body?: unknown,
) => {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const json = text
    ? (JSON.parse(text) as { reason?: string; upsell?: string; status?: string })
    : null;
  return [res.status, json?.reason ?? json?.status ?? null, json?.upsell ?? null];
};

describe('the membership routes', () => {
  test('each refusal of 0146 is its contract answer', () => {
    const refusals: MembershipRefusal[] = [
      'not found',
      'group paused',
      'badge required',
      'invite only',
      'banned',
      'group full',
      'owner cannot leave',
      'group role required',
      'not pending',
    ];
    expect(
      refusals.map((r) => {
        const p = problemOf(r);
        return [p.code, (p.details as { upsell?: string }).upsell ?? null];
      }),
    ).toEqual([
      ['not_found', null],
      ['group_paused', null],
      ['entitlement', 'B0'],
      ['group_role_required', null],
      ['group_banned', null],
      ['group_full', null],
      ['owner_cannot_leave', null],
      ['group_role_required', null],
      ['not_pending', null],
    ]);
  });

  test('answers: join 200, leave 204, mute 200 and 404 without a membership, decisions 200; refusals through', async () => {
    const ok = appWith({});
    expect([
      await call(ok, 'POST', `/v1/groups/${G}/join`),
      await call(ok, 'POST', `/v1/groups/${G}/leave`),
      await call(ok, 'PUT', `/v1/groups/${G}/mute`, { muted: true }),
      await call(appWith({ mute: () => Promise.resolve(null) }), 'PUT', `/v1/groups/${G}/mute`, {
        muted: true,
      }),
      await call(ok, 'POST', `/v1/groups/${G}/members/${U}/approve`),
      await call(ok, 'POST', `/v1/groups/${G}/members/${U}/decline`),
      await call(ok, 'POST', `/v1/groups/${G}/members/${U}/remove`),
      await call(
        appWith({ join: () => Promise.resolve({ ok: false, refusal: 'badge required' }) }),
        'POST',
        `/v1/groups/${G}/join`,
      ),
      await call(
        appWith({ leave: () => Promise.resolve({ ok: false, refusal: 'owner cannot leave' }) }),
        'POST',
        `/v1/groups/${G}/leave`,
      ),
    ]).toEqual([
      [200, 'active', null],
      [204, null, null],
      [200, 'active', null],
      [404, 'not_found', null],
      [200, 'active', null],
      [200, 'active', null],
      [200, 'removed', null],
      [403, 'entitlement', 'B0'],
      [409, 'owner_cannot_leave', null],
    ]);
  });

  test('rule 1: the flag off is 404 feature_disabled; no service is 503; a malformed id is 422', async () => {
    expect([
      await call(appWith({}, false), 'POST', `/v1/groups/${G}/join`),
      await call(appWith(null), 'POST', `/v1/groups/${G}/join`),
      (await appWith({}).request('/v1/groups/not-a-uuid/join', { method: 'POST' })).status,
    ]).toEqual([[404, 'feature_disabled', null], [503, 'dependency_unavailable', null], 422]);
  });
});
