import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import { problemResponse } from '../../platform/http/problem';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger, type Logger } from '../../platform/logger';
import type { AppEnv } from '../../platform/http/context';
import { mountVerificationRoutes, type VerificationRoutesDeps } from './http/verification-routes';
import type { MyVerification, VerificationStore } from './infrastructure/verification-store';

// PM4's routes wired to their store (MOD-06-API-06, P-0416): the signed-in member, the re-auth
// guard on withdrawal, the after-commit step (never inside, never failing the withdrawal), and 503
// without a store.

const MEMBER = '0190a8a4-0000-7000-8000-000000000016';
const guardsWith = (recent: boolean): MemberGuards => ({
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('member', { memberId: MEMBER, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () =>
    createMiddleware<AppEnv>(async (c, next) =>
      recent ? next() : problemResponse(c, 'reauth_required'),
    ),
});

const VIEW: MyVerification = {
  phone: { masked: '+234 ••• ••• 4567', verified_at: '2026-12-01T10:00:00.000Z' },
  face_check: { result: 'pass', checked_at: '2026-12-01T10:05:00.000Z' },
  template_held: { held: true, since: '2026-12-01T10:05:00.000Z' },
  verified_since: '2026-12-02T09:00:00.000Z',
};

const appWith = (deps: Partial<VerificationRoutesDeps> & { recent?: boolean } = {}) => {
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  const { recent = true, ...rest } = deps;
  mountVerificationRoutes(app, { guards: guardsWith(recent), ...rest });
  return app;
};

const fakeStore = (calls: unknown[]): VerificationStore => ({
  mine: (id) => {
    calls.push(['mine', id]);
    return Promise.resolve(VIEW);
  },
  withdrawFace: (id) => {
    calls.push(['withdraw', id]);
    return Promise.resolve();
  },
});

describe('the PM4 routes', () => {
  test('GET /v1/me/verification answers the store’s view for the signed-in member', async () => {
    const calls: unknown[] = [];
    const response = await appWith({ verification: fakeStore(calls) }).request(
      '/v1/me/verification',
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(VIEW);
    expect(calls).toEqual([['mine', MEMBER]]);
  });

  test('DELETE /v1/me/verification/face withdraws, then runs the after-commit step, and answers 204', async () => {
    const calls: unknown[] = [];
    const response = await appWith({
      verification: fakeStore(calls),
      afterWithdraw: (id) => {
        calls.push(['after', id]);
        return Promise.resolve();
      },
    }).request('/v1/me/verification/face', { method: 'DELETE' });
    expect(response.status).toBe(204);
    expect(calls).toEqual([
      ['withdraw', MEMBER],
      ['after', MEMBER],
    ]);
  });

  test('outside the re-auth window the withdrawal is refused before the store is asked', async () => {
    const calls: unknown[] = [];
    const response = await appWith({ verification: fakeStore(calls), recent: false }).request(
      '/v1/me/verification/face',
      { method: 'DELETE' },
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('reauth_required');
    expect(calls).toEqual([]);
    // The read needs no recent sign-in.
    expect(
      (
        await appWith({ verification: fakeStore(calls), recent: false }).request(
          '/v1/me/verification',
        )
      ).status,
    ).toBe(200);
  });

  test('a failing after-commit step is logged and the withdrawal still answers 204', async () => {
    const warned: unknown[] = [];
    const logger = { warn: (...args: unknown[]) => warned.push(args) } as unknown as Logger;
    const response = await appWith({
      verification: fakeStore([]),
      // P-1328: a canary in the message; the log line carries the error's name only.
      afterWithdraw: () =>
        Promise.reject(new Error('redis down canary.member@example.com +447700900123')),
      logger,
    }).request('/v1/me/verification/face', { method: 'DELETE' });
    expect(response.status).toBe(204);
    expect(warned).toEqual([['after-withdrawal step failed', { error: 'Error' }]]);
    expect(JSON.stringify(warned)).not.toContain('canary.member@example.com');
    expect(JSON.stringify(warned)).not.toContain('447700900123');
    const thrown = await appWith({
      verification: fakeStore([]),
      afterWithdraw: () => Promise.reject('not an error'),
    }).request('/v1/me/verification/face', { method: 'DELETE' });
    expect(thrown.status).toBe(204);
  });

  test('a failing withdrawal never runs the after-commit step', async () => {
    let after = 0;
    const verification = {
      ...fakeStore([]),
      withdrawFace: () => Promise.reject(new Error('rolled back')),
    };
    const response = await appWith({
      verification,
      afterWithdraw: () => {
        after += 1;
        return Promise.resolve();
      },
    }).request('/v1/me/verification/face', { method: 'DELETE' });
    expect(response.status).toBe(500);
    expect(after).toBe(0);
  });

  test('without a store both routes answer 503', async () => {
    const app = appWith();
    expect((await app.request('/v1/me/verification')).status).toBe(503);
    expect((await app.request('/v1/me/verification/face', { method: 'DELETE' })).status).toBe(503);
  });
});
