import { describe, expect, test } from 'bun:test';
import type { PasswordReset } from '../modules/member-identity';
import { createMemberGuards } from '../platform/auth';
import { requestContext } from '../platform/http/middleware';
import { errorHandler } from '../platform/http/problem';
import { createRouter } from '../platform/http/router';
import { createLogger } from '../platform/logger';
import { testAppDeps } from '../platform/observability/test-support';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../platform/rate-limit';
import { createSurfaceRouter } from './index';

// `login.ip` guards `POST /v1/auth/password/login` (MOD-03-API-04); seeded, as on every database.
const policies = createPolicyStore(
  staticPolicySource([
    {
      key: 'login.ip',
      scope: 'ip',
      maxRequests: 50,
      windowSeconds: 900,
      lockoutSeconds: null,
      algorithm: 'sliding_window',
      isActive: true,
    },
  ]),
);
await policies.reload();

// The member surface pauses every write in read-only mode, including routes a module adds later
// (MOD-02 rule 12, MOD-02-API-04).
/**
 * A surface served as `createApp` serves it: the request context and the error handler in front, so
 * a problem body carries its `request_id` (P-0953; GAP-MOD19-11's baseline named these). Built after
 * a test adds its routes, since a mounted router's routes are copied when it is mounted.
 */
const served = (router: ReturnType<typeof createSurfaceRouter>) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.route('/', router);
  return app;
};

describe('the member surface', () => {
  const surface = (readOnly: boolean) => {
    const router = createSurfaceRouter('member', {
      ...testAppDeps().surfaces,
      rateLimits: { policies, limiter: createMemoryRateLimiter() },
      readOnlyGate: () =>
        Promise.resolve(readOnly ? { readOnly: true, retryAfterSeconds: 30 } : { readOnly: false }),
    });
    router.post('/probe', (c) => c.json({ ok: true }));
    return router;
  };

  test('a write answers 503 maintenance while read-only mode is on', async () => {
    const res = await served(surface(true)).request('/v1/probe', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
  });

  // GAP-MOD02-23: each decided exemption stays open; its neighbours do not. `/auth/refresh` and
  // the sign-in steps are real routes (MOD-03-API-02, -04) mounted before the probe, so their own
  // body check answers 422: the request got past the guard, which would have answered 503
  // `maintenance`. The refresh token is optional in the body since the web app's cookie mode
  // (MOD-03-API-09), so its probe sends an empty one, which its body check refuses.
  test.each([
    // Mounted by MOD-09-API-04: past the read-only guard, its member guard answers 401.
    ['/reports', 'the in-app safety report (owner; the member guard answers 401)', 401],
    ['/auth/logout', 'sign-out (owner; the member guard answers 401)', 401],
    ['/auth/refresh', 'token refresh (coordinator)', 422],
    ['/auth/password/login', 'sign-in (coordinator)', 422],
    ['/auth/device/start', 'the new-device code (coordinator)', 422],
    ['/auth/device/verify', 'the new-device check (coordinator)', 422],
  ])('%s stays open in read-only mode: %s', async (path, _why, status) => {
    const router = surface(true);
    router.post(path, (c) => c.json({ ok: true }));
    const body = path === '/auth/refresh' ? JSON.stringify({ refresh_token: '' }) : undefined;
    const headers = body ? { 'content-type': 'application/json' } : undefined;
    expect(
      (
        await served(router).request(`/v1${path}`, {
          method: 'POST',
          ...(body ? { body, headers } : {}),
        })
      ).status,
    ).toBe(status);
  });

  // TRX-144 (4): the other sign-out routes (MOD-03-API-08) are open too; with no token the member
  // guard answers 401, past the read-only guard.
  test.each([
    ['POST', '/auth/logout-others'],
    ['DELETE', '/me/sessions'],
    ['DELETE', `/me/sessions/${crypto.randomUUID()}`],
  ])('%s %s stays open in read-only mode (TRX-144 (4))', async (method, path) => {
    expect((await served(surface(true)).request(`/v1${path}`, { method })).status).toBe(401);
  });

  test('a write next to an exempt one is still paused', async () => {
    const router = surface(true);
    router.post('/auth/password/reset/start', (c) => c.json({ ok: true }));
    router.post('/reports/:id/evidence', (c) => c.json({ ok: true }));
    // Re-auth and the PM6 answer are not sign-in steps: they stay paused (coordinator, API-04).
    expect((await served(router).request('/v1/auth/reauth', { method: 'POST' })).status).toBe(503);
    expect(
      (await served(router).request('/v1/me/security/sign-ins/1/answer', { method: 'POST' }))
        .status,
    ).toBe(503);
    expect(
      (await served(router).request('/v1/auth/password/reset/start', { method: 'POST' })).status,
    ).toBe(503);
    expect(
      (await served(router).request('/v1/reports/1/evidence', { method: 'POST' })).status,
    ).toBe(503);
    // Settings and the password change are not sign-out: paused.
    expect((await served(router).request('/v1/me/settings', { method: 'PUT' })).status).toBe(503);
    expect((await served(router).request('/v1/me/password', { method: 'PUT' })).status).toBe(503);
  });

  test('and passes when it is off', async () => {
    expect((await served(surface(false)).request('/v1/probe', { method: 'POST' })).status).toBe(
      200,
    );
  });

  // MOD-03-API-05: the reset routes are mounted on the member surface. Unwired they answer 503,
  // not 404; wired, the surface hands the request to the reset service.
  test('password reset is mounted: 503 unwired, the service answers when wired', async () => {
    const start = (memberIdentity: Parameters<typeof createSurfaceRouter>[1]['memberIdentity']) => {
      // The app's error handling around the surface, as `createApp` sets it up.
      const app = createRouter();
      app.use('*', requestContext(createLogger('error')));
      app.onError(errorHandler);
      app.route(
        '/',
        createSurfaceRouter('member', {
          ...testAppDeps().surfaces,
          rateLimits: { policies, limiter: createMemoryRateLimiter() },
          ...(memberIdentity ? { memberIdentity } : {}),
        }),
      );
      return app.request('/v1/auth/password/reset/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'reset@example.test' }),
      });
    };
    expect((await start({})).status).toBe(503);
    expect((await start(undefined)).status).toBe(503);
    const at = new Date('2026-12-10T10:00:00Z');
    const reset = {
      start: (input: { email: string }) => {
        expect(input.email).toBe('reset@example.test');
        return Promise.resolve({ resendAt: at, expiresAt: at });
      },
    } as unknown as PasswordReset;
    const wired = await start({ reset });
    expect(wired.status).toBe(202);
    expect(await wired.json()).toEqual({
      resend_at: at.toISOString(),
      expires_at: at.toISOString(),
    });
  });

  // MOD-08-API-11: the calls routes are mounted on the member surface behind the member guard and
  // `calls.enabled`; without a flag reader the flag reads as off.
  test('calls are mounted: 401 signed out, 404 feature_disabled while the flag is off', async () => {
    const call = (
      memberCalls: Parameters<typeof createSurfaceRouter>[1]['memberCalls'],
      signedIn: boolean,
    ) => {
      const app = createRouter();
      app.use('*', requestContext(createLogger('error')));
      app.onError(errorHandler);
      const deps = testAppDeps().surfaces;
      app.route(
        '/',
        createSurfaceRouter('member', {
          ...deps,
          rateLimits: { policies, limiter: createMemoryRateLimiter() },
          auth: {
            ...deps.auth,
            member: createMemberGuards({
              tokens: {
                verify: () =>
                  Promise.resolve(
                    signedIn
                      ? {
                          memberId: '01936f8e-0000-7000-8000-000000000001',
                          sessionId: '01936f8e-0000-7000-8000-000000000002',
                          clientKind: 'app' as const,
                        }
                      : null,
                  ),
              },
              denyList: { isDenied: () => Promise.resolve(false) },
              recentAuth: { isRecent: () => Promise.resolve(false) },
              accountStatus: { statusOf: () => Promise.resolve('active') },
            }),
          },
          ...(memberCalls ? { memberCalls } : {}),
        }),
      );
      return app.request('/v1/calls/01936f8e-0000-7000-8000-000000000004/end', {
        method: 'POST',
        headers: { authorization: 'Bearer token' },
      });
    };
    expect((await call(undefined, false)).status).toBe(401);
    const unwired = await call(undefined, true);
    expect(unwired.status).toBe(404);
    expect(await unwired.json()).toMatchObject({ reason: 'feature_disabled' });
    const asked: string[] = [];
    const off = await call(
      {
        flags: {
          isOn: (key) => {
            asked.push(key);
            return Promise.resolve(false);
          },
        },
      },
      true,
    );
    expect(off.status).toBe(404);
    expect(asked).toEqual(['calls.enabled']);
  });

  test('the admin surface is never paused', async () => {
    const admin = createSurfaceRouter('admin', {
      ...testAppDeps().surfaces,
      readOnlyGate: () => Promise.resolve({ readOnly: true, retryAfterSeconds: 30 }),
    });
    admin.post('/probe', (c) => c.json({ ok: true }));
    expect((await admin.request('/admin/v1/probe', { method: 'POST' })).status).toBe(200);
  });
});
