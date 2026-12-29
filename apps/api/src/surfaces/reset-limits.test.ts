import { describe, expect, test } from 'bun:test';
import { createApp, type AppDeps } from '../app';
import { createTestNotifications } from '../modules/notifications';
import { createCheckReadiness } from '../modules/system';
import { createAdminGuards, createMemberGuards, type MemberAuthPorts } from '../platform/auth';
import { denyAllAdminAuthPorts } from '../platform/auth/admin';
import { createMemoryIdempotencyStore } from '../platform/idempotency';
import { createLogger } from '../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimiter,
  type RateLimitPolicy,
  type RateLimits,
} from '../platform/rate-limit';
import { createInMemoryRealtime } from '../platform/realtime';
import {
  createMemoryWebhookStore,
  createWebhookIntake,
  pendingRowWebhookQueue,
} from '../platform/webhooks';

// P-1049 (TRX-825; review of #1021): the reset start's caps are mounted by the real member
// surface, not only by the integration test that mounts the reset routes itself. The app is the
// real one; the limiter allows everything and notes each policy counted.

const ID = '0190a000-0000-7000-8000-000000000001';

const recording = (counted: string[]): RateLimits => {
  const limiter: RateLimiter = {
    consume: (keys) => {
      counted.push(keys.counter.split(':')[1] ?? '');
      return Promise.resolve({ outcome: 'allowed', remaining: 1_000_000, retryAfterSeconds: 0 });
    },
    lockRemaining: () => Promise.resolve(0),
  };
  const policyFor = (key: string): RateLimitPolicy => ({
    key,
    scope: 'ip',
    maxRequests: 1_000_000,
    windowSeconds: 60,
    lockoutSeconds: null,
    algorithm: 'fixed_window',
    isActive: true,
  });
  return { policies: { get: policyFor, reload: () => Promise.resolve(), loaded: true }, limiter };
};

const memberPorts: MemberAuthPorts = {
  tokens: { verify: () => Promise.resolve(null) },
  denyList: { isDenied: () => Promise.resolve(false) },
  recentAuth: { isRecent: () => Promise.resolve(false) },
  accountStatus: { statusOf: () => Promise.resolve('active') },
};

const appWith = (rateLimits: RateLimits) => {
  const logger = createLogger('error');
  const deps: AppDeps = {
    env: {
      APP_ENV: 'local',
      APP_VERSION: 'test',
      CORS_ALLOWED_ORIGINS: [],
      ORIGIN_SHARED_SECRET: '',
    },
    logger,
    checkReadiness: createCheckReadiness({
      database: { name: 'database', ping: () => Promise.resolve() },
      redis: { name: 'redis', ping: () => Promise.resolve() },
      migrations: { name: 'migrations', ping: () => Promise.resolve() },
    }),
    surfaces: {
      rateLimits,
      auth: {
        member: createMemberGuards(memberPorts),
        admin: createAdminGuards(denyAllAdminAuthPorts()),
      },
      idempotency: createMemoryIdempotencyStore(),
      realtime: createInMemoryRealtime(logger),
      webhooks: createWebhookIntake({
        store: createMemoryWebhookStore(),
        queue: pendingRowWebhookQueue,
        logger,
      }),
      notifications: createTestNotifications().notifications,
      adminAccess: { readMe: () => Promise.resolve(null) },
    },
  };
  return createApp(deps);
};

describe('the reset start through the real member surface (P-1049)', () => {
  test('counts reset.start.ip and reset.start.global', async () => {
    const counted: string[] = [];
    const app = appWith(recording(counted));
    await app.request('/v1/auth/password/reset/start', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': '198.51.100.9',
        'idempotency-key': ID,
      },
      body: JSON.stringify({ email: 'nobody@example.test' }),
    });
    expect(counted).toEqual(expect.arrayContaining(['reset.start.ip', 'reset.start.global']));
  });
});

describe('code checks per address through the real member surface (P-1051)', () => {
  const VERIFY_ROUTES = [
    '/v1/auth/password/reset/verify',
    '/v1/auth/email/verify',
    '/v1/auth/phone/verify',
    '/v1/auth/device/verify',
  ];
  const check = (app: ReturnType<typeof appWith>, path: string, ip: string) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: '{}',
    });

  test('otp.verify.ip: one count over every verify route; at the limit each goes on, one over is 429', async () => {
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: 'otp.verify.ip',
          scope: 'ip',
          maxRequests: VERIFY_ROUTES.length,
          windowSeconds: 900,
          lockoutSeconds: null,
          algorithm: 'sliding_window',
          isActive: true,
        },
      ]),
    );
    await policies.reload();
    const app = appWith({ policies, limiter: createMemoryRateLimiter() });
    const statuses: number[] = [];
    for (const path of VERIFY_ROUTES)
      statuses.push((await check(app, path, '198.51.100.20')).status);
    // Up to the limit each route goes on to its own answer (no service here: 422 or 503).
    expect(statuses.filter((s) => s === 429)).toEqual([]);
    for (const path of VERIFY_ROUTES) {
      expect((await check(app, path, '198.51.100.20')).status).toBe(429);
    }
    // Another address has its own allowance.
    expect((await check(app, VERIFY_ROUTES[0]!, '198.51.100.21')).status).not.toBe(429);
  });

  test('each verify route counts otp.verify.ip', async () => {
    for (const path of VERIFY_ROUTES) {
      const counted: string[] = [];
      await check(appWith(recording(counted)), path, '198.51.100.9');
      expect(counted).toContain('otp.verify.ip');
    }
  });
});
