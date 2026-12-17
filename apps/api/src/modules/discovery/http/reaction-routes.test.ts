import { describe, expect, test } from 'bun:test';
import { createMemberGuards, type MemberAuthPorts } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import { createMemoryRateLimiter, type RateLimits } from '../../../platform/rate-limit';
import type { RateLimitPolicy } from '../../../platform/rate-limit/policies';
import type { ReactInput, Reactions } from '../application/reactions';
import { mountReactionRoutes } from './reaction-routes';

// MOD-07-API-04: the three reaction routes over a fake service: guards, the `reactions.user`
// limit, the body, and the problems the service raises.

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const SESSION = '01936f8e-0000-7000-8000-000000000002';
const TARGET = '01936f8e-0000-7000-8000-000000000003';
const CLIENT = '01936f8e-0000-4000-8000-000000000004';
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

const limits = (maxRequests?: number): RateLimits => {
  const row = maxRequests
    ? ({
        key: 'reactions.user',
        scope: 'account',
        maxRequests,
        windowSeconds: 60,
        lockoutSeconds: null,
        algorithm: 'fixed_window',
        isActive: true,
      } as RateLimitPolicy)
    : undefined;
  return {
    policies: {
      get: (key) => (key === 'reactions.user' ? row : undefined),
      reload: () => Promise.resolve(),
      loaded: true,
    },
    limiter: createMemoryRateLimiter(),
  };
};

const appWith = (reactions?: Reactions, rateLimits = limits()) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountReactionRoutes(v1, {
    guards: createMemberGuards(ports),
    rateLimits,
    ...(reactions ? { reactions } : {}),
  });
  app.route('/', v1);
  return app;
};

const post = (app: ReturnType<typeof appWith>, path: string, body: unknown, token = 'good') =>
  app.request(`/v1${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

const REACTION = { target_id: TARGET, kind: 'like', client_id: CLIENT, surface: 'nearby' };

const fake = (overrides: Partial<Reactions> = {}) => {
  const calls: unknown[] = [];
  const reactions: Reactions = {
    react: (memberId: string, input: ReactInput) => {
      calls.push(['react', memberId, input]);
      return Promise.resolve({ reaction_id: CLIENT, replayed: false });
    },
    undo: (memberId, targetId) => {
      calls.push(['undo', memberId, targetId]);
      return Promise.resolve({ reaction_id: CLIENT });
    },
    rewind: (memberId, targetId) => {
      calls.push(['rewind', memberId, targetId]);
      return Promise.resolve({ reaction_id: CLIENT });
    },
    replayPending: () => Promise.resolve('done'),
    ...overrides,
  };
  return { reactions, calls };
};

describe('POST /v1/reactions, /undo, /rewind', () => {
  test('the signed-in member reacts; the wire body becomes the service input', async () => {
    const { reactions, calls } = fake();
    const res = await post(appWith(reactions), '/reactions', REACTION);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reaction_id: CLIENT, replayed: false });
    expect(calls).toEqual([
      [
        'react',
        MEMBER,
        { targetId: TARGET, kind: 'like', clientReactionId: CLIENT, surface: 'nearby' },
      ],
    ]);
  });

  test('undo and rewind take the target', async () => {
    const { reactions, calls } = fake();
    const app = appWith(reactions);
    expect((await post(app, '/reactions/undo', { target_id: TARGET })).status).toBe(200);
    const res = await post(app, '/reactions/rewind', { target_id: TARGET });
    expect(await res.json()).toEqual({ reaction_id: CLIENT });
    expect(calls).toEqual([
      ['undo', MEMBER, TARGET],
      ['rewind', MEMBER, TARGET],
    ]);
  });

  test('no token is 401 on each route, before the service', async () => {
    const { reactions, calls } = fake();
    const app = appWith(reactions);
    for (const path of ['/reactions', '/reactions/undo', '/reactions/rewind']) {
      expect((await post(app, path, REACTION, 'bad')).status).toBe(401);
    }
    expect(calls).toEqual([]);
  });

  test('a body outside the contract is 422 (strict: no unknown keys)', async () => {
    const app = appWith(fake().reactions);
    expect((await post(app, '/reactions', { ...REACTION, kind: 'love' })).status).toBe(422);
    expect((await post(app, '/reactions', { ...REACTION, extra: 1 })).status).toBe(422);
    expect((await post(app, '/reactions/undo', {})).status).toBe(422);
  });

  test('the Black Badge refusal carries the entitlement and the B0 upsell', async () => {
    const { reactions } = fake({
      react: () =>
        Promise.reject(
          new ProblemError('entitlement', { entitlement: 'react.like_somewhat', upsell: 'B0' }),
        ),
    });
    const res = await post(appWith(reactions), '/reactions', REACTION);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      reason: 'entitlement',
      entitlement: 'react.like_somewhat',
      upsell: 'B0',
    });
  });

  test('reactions.user limits all three routes together (rule 25)', async () => {
    const app = appWith(fake().reactions, limits(2));
    expect((await post(app, '/reactions', REACTION)).status).toBe(200);
    expect((await post(app, '/reactions/undo', { target_id: TARGET })).status).toBe(200);
    const limited = await post(app, '/reactions/rewind', { target_id: TARGET });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ reason: 'rate_limited' });
  });

  test('unwired, each route answers 503 after its guards', async () => {
    const app = appWith();
    expect((await post(app, '/reactions', REACTION)).status).toBe(503);
    expect((await post(app, '/reactions/undo', { target_id: TARGET })).status).toBe(503);
    expect((await post(app, '/reactions/rewind', { target_id: TARGET })).status).toBe(503);
    expect((await post(app, '/reactions', REACTION, 'bad')).status).toBe(401);
  });
});
