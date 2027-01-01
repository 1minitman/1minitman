import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { openNotificationRoute } from '@1minitman/contracts/routes';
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
import type { MemberNotificationOpens } from '../infrastructure/member-notification-opens';
import { mountNotificationMemberRoutes } from './notification-member-routes';

// `POST /v1/me/notifications/{id}/opened` (P-1384, GAP-STD18-04) over a fake store, behind the real
// member guard. The store's SQL is proved in member-notification-opens.integration.test.ts and in
// `@1minitman/db`'s notification-opened.test.ts.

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
const NOTIFICATION = '01936f8e-0000-7000-8000-0000000000c1';
const bearer = `Bearer ${access.issue({ memberId: MEMBER, sessionId: SESSION, clientKind: 'app' }).token}`;

const store = (answer = true) => {
  const calls: unknown[][] = [];
  const opens: MemberNotificationOpens = {
    open: (...args) => {
      calls.push(args);
      return Promise.resolve(answer);
    },
  };
  return { calls, opens };
};

const appWith = (opens?: MemberNotificationOpens, status: AccountStatus = 'active') => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountNotificationMemberRoutes(v1, { guards: guardsFor(status), ...(opens ? { opens } : {}) });
  app.route('/', v1);
  return app;
};

const call = (
  app: ReturnType<typeof appWith>,
  id: string = NOTIFICATION,
  auth: string | null = bearer,
) =>
  app.request(`/v1/me/notifications/${id}/opened`, {
    method: 'POST',
    headers: auth ? { authorization: auth } : {},
  });

describe('POST /v1/me/notifications/{id}/opened', () => {
  test("opens the member's own push: 204, the member and the id passed on", async () => {
    const fake = store();
    const res = await call(appWith(fake.opens));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(fake.calls).toEqual([[MEMBER, NOTIFICATION]]);
  });

  test('a repeat is 204 again (the store answers true for an opened push)', async () => {
    const fake = store();
    const app = appWith(fake.opens);
    expect((await call(app)).status).toBe(204);
    expect((await call(app)).status).toBe(204);
    expect(fake.calls).toHaveLength(2);
  });

  test('no such push of this member is 404 not_found', async () => {
    const res = await call(appWith(store(false).opens));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ reason: 'not_found' });
  });

  test('an id that is not a uuid is 422 and reaches no store', async () => {
    const fake = store();
    expect((await call(appWith(fake.opens), 'not-a-uuid')).status).toBe(422);
    expect(fake.calls).toHaveLength(0);
  });

  test('an onboarding member may report a tap; a suspended one is refused; no auth 401; no store 503', async () => {
    const fake = store();
    expect((await call(appWith(fake.opens, 'onboarding'))).status).toBe(204);
    expect((await call(appWith(fake.opens, 'suspended'))).status).toBe(403);
    expect((await call(appWith(fake.opens), NOTIFICATION, null)).status).toBe(401);
    expect(fake.calls).toHaveLength(1);
    expect((await call(appWith())).status).toBe(503);
  });
});

// The route against its contract (P-0603, TRX-388): every declared status but 500.
describe('POST /v1/me/notifications/{id}/opened against its contract (P-0603)', () => {
  test('204, 401, 403, 404, 422 and 503, each as declared', async () => {
    const route = openNotificationRoute;
    await expectContract(route, await call(appWith(store().opens)), 204);
    await expectContract(route, await call(appWith(store().opens), NOTIFICATION, null), 401);
    await expectContract(route, await call(appWith(store().opens, 'suspended')), 403);
    await expectContract(route, await call(appWith(store(false).opens)), 404);
    await expectContract(route, await call(appWith(store().opens), 'not-a-uuid'), 422);
    await expectContract(route, await call(appWith()), 503);
  });
});
