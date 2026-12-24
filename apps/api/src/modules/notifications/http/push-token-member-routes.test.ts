import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import type { PushToken } from '@1minitman/contracts';
import { forgetPushTokenRoute, registerPushTokenRoute } from '@1minitman/contracts/routes';
import { expectContract } from '../../../surfaces/contract-response.test-support';
import {
  createMemberGuards,
  denyAllMemberAuthPorts,
  type AccountStatus,
} from '../../../platform/auth';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from '../../member-identity/infrastructure/token-access';
import type { MemberPushTokens } from '../infrastructure/member-push-tokens';
import { mountPushTokenMemberRoutes } from './push-token-member-routes';

// `POST` and `DELETE /v1/me/push-tokens` (MOD-11-API-02) over a fake store, behind the real member
// guard. The store's SQL is proved in member-push-tokens.integration.test.ts and in
// `@1minitman/db`'s push-tokens.test.ts.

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
const EXPO = 'ExponentPushToken[abcDEF_123-x]';

const RECORD: PushToken = {
  id: '01936f8e-0000-7000-8000-0000000000b1',
  platform: 'ios',
  os_permission: 'granted',
  is_active: true,
  created_at: '2026-12-10T00:00:00.000Z',
};

const store = () => {
  const calls: unknown[][] = [];
  const pushTokens: MemberPushTokens = {
    register: (...args) => {
      calls.push(['register', ...args]);
      return Promise.resolve(RECORD);
    },
    forget: (...args) => {
      calls.push(['forget', ...args]);
      return Promise.resolve();
    },
  };
  return { calls, pushTokens };
};

const appWith = (pushTokens?: MemberPushTokens, status: AccountStatus = 'active') => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountPushTokenMemberRoutes(v1, {
    guards: guardsFor(status),
    ...(pushTokens ? { pushTokens } : {}),
  });
  app.route('/', v1);
  return app;
};

const call = (
  app: ReturnType<typeof appWith>,
  method: 'POST' | 'DELETE',
  body: unknown,
  auth: string | null = bearer,
) =>
  app.request('/v1/me/push-tokens', {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
    body: JSON.stringify(body),
  });

const REGISTER = { token: EXPO, platform: 'ios', os_permission: 'granted' };

describe('POST /v1/me/push-tokens', () => {
  test("records the token with the session's id and answers the row", async () => {
    const fake = store();
    const res = await call(appWith(fake.pushTokens), 'POST', REGISTER);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(RECORD);
    expect(fake.calls).toEqual([['register', MEMBER, SESSION, REGISTER]]);
  });

  test('both Expo token forms and every permission are taken', async () => {
    const fake = store();
    const app = appWith(fake.pushTokens);
    for (const body of [
      { token: 'ExpoPushToken[x]', platform: 'android', os_permission: 'denied' },
      { token: EXPO, platform: 'ios', os_permission: 'provisional' },
    ]) {
      expect((await call(app, 'POST', body)).status).toBe(200);
    }
  });

  test('an onboarding member may register (C7 before sign-up ends)', async () => {
    expect((await call(appWith(store().pushTokens, 'onboarding'), 'POST', REGISTER)).status).toBe(
      200,
    );
  });

  test.each([
    ['a web platform (no web push)', { ...REGISTER, platform: 'web' }],
    ['a token that is not an Expo token', { ...REGISTER, token: 'fcm:abc' }],
    ['an empty bracket', { ...REGISTER, token: 'ExponentPushToken[]' }],
    ['a device id in the body', { ...REGISTER, device_id: MEMBER }],
    ['an unknown permission', { ...REGISTER, os_permission: 'maybe' }],
    ['no token', { platform: 'ios', os_permission: 'granted' }],
  ])('%s is 422', async (_name, body) => {
    const fake = store();
    const res = await call(appWith(fake.pushTokens), 'POST', body);
    expect(res.status).toBe(422);
    expect(fake.calls).toHaveLength(0);
  });

  test('no token is 401; a suspended member is refused; no store is 503', async () => {
    const fake = store();
    expect((await call(appWith(fake.pushTokens), 'POST', REGISTER, null)).status).toBe(401);
    expect((await call(appWith(fake.pushTokens, 'suspended'), 'POST', REGISTER)).status).toBe(403);
    expect(fake.calls).toHaveLength(0);
    expect((await call(appWith(), 'POST', REGISTER)).status).toBe(503);
  });
});

describe('DELETE /v1/me/push-tokens', () => {
  test("forgets the member's token: 204", async () => {
    const fake = store();
    const res = await call(appWith(fake.pushTokens), 'DELETE', { token: EXPO });
    expect(res.status).toBe(204);
    expect(fake.calls).toEqual([['forget', MEMBER, EXPO]]);
  });

  test('a malformed token is 422; no auth 401; no store 503', async () => {
    const fake = store();
    expect((await call(appWith(fake.pushTokens), 'DELETE', { token: 'nope' })).status).toBe(422);
    expect((await call(appWith(fake.pushTokens), 'DELETE', { token: EXPO }, null)).status).toBe(
      401,
    );
    expect(fake.calls).toHaveLength(0);
    expect((await call(appWith(), 'DELETE', { token: EXPO })).status).toBe(503);
  });
});

// MOD-19-QA-followup-route-coverage-1 (P-0603, TRX-388): both routes against their contracts, every
// declared status but 500 (the error handler's one test): each body as declared, each problem code
// one the route declares for its status.
describe('POST and DELETE /v1/me/push-tokens against their contracts (P-0603)', () => {
  const send = (
    app: ReturnType<typeof appWith>,
    method: 'POST' | 'DELETE',
    body: unknown,
    auth: string | null = bearer,
  ) =>
    app.request('/v1/me/push-tokens', {
      method,
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
      body: JSON.stringify(body),
    });
  const cases = [
    { route: registerPushTokenRoute, method: 'POST' as const, ok: 200, body: REGISTER },
    { route: forgetPushTokenRoute, method: 'DELETE' as const, ok: 204, body: { token: EXPO } },
  ];

  test('success, 401, 403, 422 and 503, each as declared', async () => {
    for (const { route, method, ok, body } of cases) {
      await expectContract(route, await send(appWith(store().pushTokens), method, body), ok);
      await expectContract(route, await send(appWith(store().pushTokens), method, body, null), 401);
      await expectContract(
        route,
        await send(appWith(store().pushTokens, 'suspended'), method, body),
        403,
      );
      await expectContract(
        route,
        await send(appWith(store().pushTokens), method, { token: 'not-an-expo-token' }),
        422,
      );
      await expectContract(route, await send(appWith(), method, body), 503);
    }
  });
});
