import { describe, expect, test } from 'bun:test';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import { mountTrialRoutes, refusalOf, type Trials } from './index';

// The trial routes (MOD-10-API-06, P-0513) without a database: sign-in first, 503 without the
// service, each route's answer and refusal as the service gives it. SQL in trials.integration.test.ts.

const MEMBER = '0190a000-0000-7000-8000-000000000513';

const ports = (): MemberAuthPorts => ({
  tokens: {
    verify: (token) =>
      Promise.resolve(
        token === 'good' ? { memberId: MEMBER, sessionId: 's', clientKind: 'app' } : null,
      ),
  },
  denyList: { isDenied: () => Promise.resolve(false) },
  recentAuth: { isRecent: () => Promise.resolve(false) },
  accountStatus: { statusOf: () => Promise.resolve('active' as never) },
});

const policy = (key: string) => ({
  key,
  scope: 'account' as const,
  maxRequests: 100,
  windowSeconds: 60,
  lockoutSeconds: null,
  algorithm: 'sliding_window' as const,
  isActive: true,
});

const app = async (trials?: Trials) => {
  const policies = createPolicyStore(
    staticPolicySource([policy('billing.trial'), policy('billing.reads')]),
  );
  await policies.reload();
  const root = createRouter();
  root.use('*', requestContext(createLogger('error')));
  root.onError(errorHandler);
  root.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountTrialRoutes(v1, {
    guards: createMemberGuards(ports()),
    rateLimits: { policies, limiter: createMemoryRateLimiter() },
    ...(trials ? { trials } : {}),
  });
  root.route('/', v1);
  return root;
};

const call = (
  root: Awaited<ReturnType<typeof app>>,
  method: string,
  path: string,
  token = 'good',
) => root.request(`/v1${path}`, { method, headers: { Authorization: `Bearer ${token}` } });

const trial = {
  started_at: '2026-12-14T00:00:00.000000Z',
  ends_at: '2026-12-17T00:00:00.000000Z',
  converted_at: null,
  cancelled_at: null,
};

describe('the trial routes', () => {
  test('sign-in first; then 503 without the service', async () => {
    const seen: number[] = [];
    for (const [method, path] of [
      ['GET', '/billing/trial'],
      ['POST', '/billing/trial/start'],
      ['POST', '/billing/trial/cancel'],
    ] as const) {
      const root = await app();
      seen.push(
        (await call(root, method, path, 'bad')).status,
        (await call(root, method, path)).status,
      );
    }
    expect(seen).toEqual([401, 503, 401, 503, 401, 503]);
  });

  test('each route answers the service; a refusal is its problem', async () => {
    const calls: string[] = [];
    const trials: Trials = {
      eligibility: (id) => {
        calls.push(`eligibility:${id}`);
        return Promise.resolve({ eligible: true, trial_days: 3, reason: null, trial: null });
      },
      start: (id) => {
        calls.push(`start:${id}`);
        return Promise.resolve({
          trial: 'starting',
          started_at: trial.started_at,
          ends_at: trial.ends_at,
        });
      },
      cancel: () => Promise.reject(new ProblemError('not_found')),
    };
    const root = await app(trials);
    const got = await call(root, 'GET', '/billing/trial');
    const started = await call(root, 'POST', '/billing/trial/start');
    const cancelled = await call(root, 'POST', '/billing/trial/cancel');
    expect({
      got: [got.status, await got.json()],
      started: [started.status, await started.json()],
      cancelled: cancelled.status,
      calls,
    }).toEqual({
      got: [200, { eligible: true, trial_days: 3, reason: null, trial: null }],
      started: [202, { trial: 'starting', started_at: trial.started_at, ends_at: trial.ends_at }],
      cancelled: 404,
      calls: [`eligibility:${MEMBER}`, `start:${MEMBER}`],
    });
  });
});

describe('refusalOf (0129 SQLSTATEs)', () => {
  test('each coded refusal is its contract problem; anything else is not a refusal', () => {
    expect(
      ['MT001', 'MT002', 'MT003', 'MT004', 'MT005', '23505', undefined].map(
        (code) => refusalOf(code)?.code ?? null,
      ),
    ).toEqual([
      'verification_required',
      'illegal_state',
      'trial_already_used',
      'dependency_unavailable',
      'dependency_unavailable',
      null,
      null,
    ]);
  });
});
