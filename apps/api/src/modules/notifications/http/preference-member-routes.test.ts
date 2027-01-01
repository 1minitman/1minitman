import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import type { ActivityPage, NotificationPreferences } from '@1minitman/contracts';
import {
  getNotificationPreferencesRoute,
  PROBLEM_CODES_EXTENSION,
  updateNotificationPreferencesRoute,
} from '@1minitman/contracts/routes';
import { expectContract } from '../../../surfaces/contract-response.test-support';
import {
  createMemberGuards,
  denyAllMemberAuthPorts,
  type AccountStatus,
} from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from '../../member-identity/infrastructure/token-access';
import type { MemberActivity } from '../infrastructure/member-activity';
import type { MemberPreferences } from '../infrastructure/member-preferences';
import { mountPreferenceMemberRoutes } from './preference-member-routes';

// NT1 and D16 routes (MOD-11-API-03) over fake stores, behind the real member guard. The stores'
// SQL is proved in member-preferences.integration.test.ts.

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const access = createAccessTokens(
  accessTokenKeysFromEnv({
    JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  })!,
  accessTokenIssuer('local'),
);
const guardsFor = (status: AccountStatus) =>
  createMemberGuards({
    ...denyAllMemberAuthPorts(),
    tokens: access,
    denyList: { isDenied: () => Promise.resolve(false) },
    accountStatus: { statusOf: () => Promise.resolve(status) },
  });

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const SESSION = '01936f8e-0000-7000-8000-000000000003';
const bearer = `Bearer ${access.issue({ memberId: MEMBER, sessionId: SESSION, clientKind: 'app' }).token}`;

const PREFERENCES: NotificationPreferences = {
  categories: [
    {
      key: 'likes',
      label_key: 'ncat.likes',
      is_transactional: false,
      is_marketing: false,
      switches: [{ channel: 'push', enabled: true, locked: false }],
    },
  ],
  quiet_hours: { enabled: true, start: '23:00', end: '07:00' },
  discreet_mode: false,
  marketing_consent: false,
  push_permission: 'not_registered',
};

const PAGE: ActivityPage = {
  items: [
    {
      kind: 'template',
      id: '01936f8e-0000-7000-8000-0000000000c1',
      template_code: 'N03',
      title_key: 'n03.title',
      body_key: 'n03.body',
      params: { name: 'Ada' },
      deep_link: 'D5-Match',
      group_key: null,
      read_at: null,
      created_at: '2026-12-11T10:00:00.000Z',
      actor: null,
    },
  ],
  next_cursor: null,
  prev_cursor: null,
  has_more: false,
  unread_count: 1,
};

const fakes = (marked = 2) => {
  const calls: unknown[][] = [];
  const preferences: MemberPreferences = {
    read: (...args) => {
      calls.push(['read', ...args]);
      return Promise.resolve(PREFERENCES);
    },
    update: (...args) => {
      calls.push(['update', ...args]);
      return Promise.resolve(PREFERENCES);
    },
  };
  const activity: MemberActivity = {
    list: (...args) => {
      calls.push(['list', ...args]);
      return Promise.resolve(PAGE);
    },
    readAll: (...args) => {
      calls.push(['readAll', ...args]);
      return Promise.resolve(marked);
    },
  };
  const inboxChanged = (memberId: string) => {
    calls.push(['inboxChanged', memberId]);
    return Promise.resolve();
  };
  return { calls, preferences, activity, inboxChanged };
};

type Deps = Partial<Omit<ReturnType<typeof fakes>, 'calls'>>;

const appWith = (deps: Deps = {}, status: AccountStatus = 'active') => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountPreferenceMemberRoutes(v1, { guards: guardsFor(status), ...deps });
  app.route('/', v1);
  return app;
};

const call = (
  app: ReturnType<typeof appWith>,
  method: 'GET' | 'PUT' | 'POST',
  path: string,
  body?: unknown,
  auth: string | null = bearer,
) =>
  app.request(`/v1${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(auth ? { authorization: auth } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const PREFS = '/me/notification-preferences';

describe('GET /v1/me/notification-preferences', () => {
  test("answers the member's preferences, not cached", async () => {
    const fake = fakes();
    const res = await call(appWith(fake), 'GET', PREFS);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(PREFERENCES);
    expect(fake.calls).toEqual([['read', MEMBER]]);
  });

  test('no token 401; suspended 403; onboarding refused; no store 503', async () => {
    const fake = fakes();
    expect((await call(appWith(fake), 'GET', PREFS, undefined, null)).status).toBe(401);
    expect((await call(appWith(fake, 'suspended'), 'GET', PREFS)).status).toBe(403);
    const onboarding = await call(appWith(fake, 'onboarding'), 'GET', PREFS);
    expect(((await onboarding.json()) as { type: string }).type).toEndWith(
      ':onboarding_incomplete',
    );
    expect(fake.calls).toHaveLength(0);
    expect((await call(appWith(), 'GET', PREFS)).status).toBe(503);
  });

  test('a restricted member may read', async () => {
    expect((await call(appWith(fakes(), 'restricted'), 'GET', PREFS)).status).toBe(200);
  });
});

describe('PUT /v1/me/notification-preferences', () => {
  test('passes the change to the store and answers the result', async () => {
    const fake = fakes();
    const body = {
      preferences: [{ category: 'likes', channel: 'push', enabled: false }],
      quiet_hours: { start: '22:30' },
      discreet_mode: true,
    };
    const res = await call(appWith(fake), 'PUT', PREFS, body);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(PREFERENCES);
    expect(fake.calls).toEqual([['update', MEMBER, body]]);
  });

  test.each([
    ['an empty body', {}],
    ['an empty quiet-hours block', { quiet_hours: {} }],
    ['an empty list', { preferences: [] }],
    ['an unknown field', { discreet_mode: true, quiet_start: '23:00' }],
    [
      'in-app as a channel',
      { preferences: [{ category: 'likes', channel: 'in_app', enabled: true }] },
    ],
    ['SMS as a channel', { preferences: [{ category: 'likes', channel: 'sms', enabled: true }] }],
    ['a time past 23:59', { quiet_hours: { start: '24:00' } }],
    ['a time with seconds', { quiet_hours: { end: '07:00:00' } }],
    ['a one-digit hour', { quiet_hours: { end: '7:00' } }],
    [
      'a category key with capitals',
      { preferences: [{ category: 'Likes', channel: 'push', enabled: true }] },
    ],
    [
      'enabled as a string',
      { preferences: [{ category: 'likes', channel: 'push', enabled: 'no' }] },
    ],
  ])('%s is 422', async (_name, body) => {
    const fake = fakes();
    const res = await call(appWith(fake), 'PUT', PREFS, body);
    expect(res.status).toBe(422);
    expect(fake.calls).toHaveLength(0);
  });

  test("the store's refusals reach the member as problems", async () => {
    for (const code of ['category_locked', 'consent_missing'] as const) {
      const fake = fakes();
      const res = await call(
        appWith({
          ...fake,
          preferences: {
            ...fake.preferences,
            update: () => Promise.reject(new ProblemError(code)),
          },
        }),
        'PUT',
        PREFS,
        { discreet_mode: true },
      );
      expect(res.status).toBe(code === 'category_locked' ? 409 : 403);
      expect(((await res.json()) as { type: string }).type).toEndWith(`:${code}`);
    }
  });
});

describe('GET /v1/me/activity', () => {
  test('one page with the unread count; the default page size is 50', async () => {
    const fake = fakes();
    const res = await call(appWith(fake), 'GET', '/me/activity');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(PAGE);
    expect(fake.calls).toEqual([['list', MEMBER, { limit: 50 }]]);
  });

  test('takes a page size and a cursor; any other size is 422', async () => {
    const fake = fakes();
    expect((await call(appWith(fake), 'GET', '/me/activity?limit=25&cursor=abc')).status).toBe(200);
    expect(fake.calls).toEqual([['list', MEMBER, { limit: 25, cursor: 'abc' }]]);
    expect((await call(appWith(fake), 'GET', '/me/activity?limit=10')).status).toBe(422);
  });

  test('no token 401; no store 503', async () => {
    expect((await call(appWith(fakes()), 'GET', '/me/activity', undefined, null)).status).toBe(401);
    expect((await call(appWith(), 'GET', '/me/activity')).status).toBe(503);
  });
});

describe('POST /v1/me/activity/read-all', () => {
  test('marks all read, then signals the other devices: 204', async () => {
    const fake = fakes();
    const res = await call(appWith(fake), 'POST', '/me/activity/read-all');
    expect(res.status).toBe(204);
    expect(fake.calls).toEqual([
      ['readAll', MEMBER],
      ['inboxChanged', MEMBER],
    ]);
  });

  test('nothing unread: 204 and no signal', async () => {
    const fake = fakes(0);
    expect((await call(appWith(fake), 'POST', '/me/activity/read-all')).status).toBe(204);
    expect(fake.calls).toEqual([['readAll', MEMBER]]);
  });

  test('a failed signal still answers 204; no signal wired is fine', async () => {
    const fake = fakes();
    const failing = { ...fake, inboxChanged: () => Promise.reject(new Error('redis down')) };
    expect((await call(appWith(failing), 'POST', '/me/activity/read-all')).status).toBe(204);
    const { inboxChanged: _, ...withoutSignal } = fake;
    expect((await call(appWith(withoutSignal), 'POST', '/me/activity/read-all')).status).toBe(204);
  });

  test('no token 401; no store 503', async () => {
    expect(
      (await call(appWith(fakes()), 'POST', '/me/activity/read-all', undefined, null)).status,
    ).toBe(401);
    expect((await call(appWith(), 'POST', '/me/activity/read-all')).status).toBe(503);
  });
});

// MOD-19-QA-followup-route-coverage-1 (P-0603, TRX-388): both routes against their contracts, every
// declared status but 500 (the error handler's one test): each body as declared, each problem code
// one the route declares for its status.
describe('GET and PUT /v1/me/notification-preferences against their contracts (P-0603)', () => {
  test('GET: 200, 401, 403, 503', async () => {
    const route = getNotificationPreferencesRoute;
    await expectContract(
      route,
      await call(appWith(fakes()), 'GET', '/me/notification-preferences'),
      200,
    );
    await expectContract(
      route,
      await call(appWith(fakes()), 'GET', '/me/notification-preferences', undefined, null),
      401,
    );
    // An account still in onboarding gets the guard's 409 onboarding_incomplete, which the route
    // does not declare (reported, P-0603); only the declared 403 is asserted here.
    for (const status of ['suspended'] as const) {
      await expectContract(
        route,
        await call(appWith(fakes(), status), 'GET', '/me/notification-preferences'),
        403,
      );
    }
    await expectContract(route, await call(appWith(), 'GET', '/me/notification-preferences'), 503);
  });

  test('PUT: 200, 401, 403, 409 (the store refuses), 422, 503', async () => {
    const route = updateNotificationPreferencesRoute;
    const body = { discreet_mode: true };
    await expectContract(
      route,
      await call(appWith(fakes()), 'PUT', '/me/notification-preferences', body),
      200,
    );
    await expectContract(
      route,
      await call(appWith(fakes()), 'PUT', '/me/notification-preferences', body, null),
      401,
    );
    await expectContract(
      route,
      await call(appWith(fakes(), 'suspended'), 'PUT', '/me/notification-preferences', body),
      403,
    );
    // The 409 the store raises: the route's own declared 409 code.
    const declared = ((
      route.responses as unknown as Record<number, Record<string, string[]>>
    )[409] ?? {})[PROBLEM_CODES_EXTENSION]!;
    const refusing = fakes();
    refusing.preferences.update = () => Promise.reject(new ProblemError(declared[0] as never));
    await expectContract(
      route,
      await call(appWith(refusing), 'PUT', '/me/notification-preferences', body),
      409,
    );
    await expectContract(
      route,
      await call(appWith(fakes()), 'PUT', '/me/notification-preferences', {}),
      422,
    );
    await expectContract(
      route,
      await call(appWith(), 'PUT', '/me/notification-preferences', body),
      503,
    );
  });
});
