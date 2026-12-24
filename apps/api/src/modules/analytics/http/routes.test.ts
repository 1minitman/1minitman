import { describe, expect, test } from 'bun:test';
import { createMemberGuards, type MemberAuthPorts } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import { createMemoryRateLimiter, type RateLimits } from '../../../platform/rate-limit';
import type { RateLimitPolicy } from '../../../platform/rate-limit/policies';
import type { EventIngest } from '../application/ingest';
import { mountEventRoutes } from './routes';

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const SESSION = '01936f8e-0000-7000-8000-000000000002';
const ports: MemberAuthPorts = {
  tokens: {
    verify: (token) =>
      Promise.resolve(
        token === 'good' ? { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' } : null,
      ),
  },
  denyList: { isDenied: () => Promise.resolve(false) },
  recentAuth: { isRecent: () => Promise.resolve(false) },
  accountStatus: { statusOf: () => Promise.resolve('active') },
};

const limits = (policy?: Partial<RateLimitPolicy>): RateLimits => {
  const row: RateLimitPolicy | undefined = policy
    ? ({
        key: 'events.user',
        scope: 'account',
        maxRequests: 1,
        windowSeconds: 60,
        lockoutSeconds: null,
        algorithm: 'fixed_window',
        isActive: true,
        ...policy,
      } as RateLimitPolicy)
    : undefined;
  return {
    policies: {
      get: (key) => (key === 'events.user' ? row : undefined),
      reload: () => Promise.resolve(),
      loaded: true,
    },
    limiter: createMemoryRateLimiter(),
  };
};

const appWith = (ingest?: EventIngest, rateLimits = limits()) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountEventRoutes(v1, {
    guards: createMemberGuards(ports),
    rateLimits,
    ...(ingest ? { ingest } : {}),
  });
  app.route('/', v1);
  return app;
};

const BATCH = {
  events: [
    {
      id: '00000000-0000-4000-8000-000000000001',
      name: 'd1.reaction.like',
      occurred_at: '2026-12-10T11:00:00.000Z',
    },
  ],
};
const post = (app: ReturnType<typeof appWith>, body: unknown = BATCH, token = 'good') =>
  app.request('/v1/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

describe('POST /v1/events', () => {
  test('a member batch is counted', async () => {
    const seen: unknown[] = [];
    const ingest: EventIngest = {
      ingest: (member, events) => {
        seen.push(member.memberId, events.length);
        return Promise.resolve({ accepted: 1, dropped: 0 });
      },
    };
    const res = await post(appWith(ingest));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1, dropped: 0 });
    expect(seen).toEqual([MEMBER, 1]);
  });

  test('no member token is 401: no anonymous batches (rule 3)', async () => {
    expect((await post(appWith(), BATCH, 'bad')).status).toBe(401);
  });

  test('rule 3: a batch with no Authorization header at all is 401, and nothing is ingested', async () => {
    let called = false;
    const app = appWith({
      ingest: () => {
        called = true;
        return Promise.resolve({ accepted: 0, dropped: 0 });
      },
    });
    const res = await app.request('/v1/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(BATCH),
    });
    expect(res.status).toBe(401);
    expect(called).toBe(false);
  });

  test('an empty batch or a malformed event is 422', async () => {
    const app = appWith({ ingest: () => Promise.resolve({ accepted: 0, dropped: 0 }) });
    expect((await post(app, { events: [] })).status).toBe(422);
    expect(
      (await post(app, { events: [{ id: 'x', name: 'd1.view', occurred_at: 'now' }] })).status,
    ).toBe(422);
  });

  test('not wired: 503', async () => {
    expect((await post(appWith())).status).toBe(503);
  });

  test('the service refusing passes through as problem+json', async () => {
    const ingest: EventIngest = {
      ingest: () => Promise.reject(new ProblemError('dependency_unavailable')),
    };
    const res = await post(appWith(ingest));
    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
  });

  test('events.user counts batches per account when it is seeded', async () => {
    const ingest: EventIngest = { ingest: () => Promise.resolve({ accepted: 1, dropped: 0 }) };
    const app = appWith(ingest, limits({ maxRequests: 1 }));
    expect((await post(app)).status).toBe(200);
    expect((await post(app)).status).toBe(429);
  });
});
