import { describe, expect, test } from 'bun:test';
import { createApp, type AppDeps } from '../../app';
import { denyAllAuth } from '../../platform/auth';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import { createInMemoryRealtime } from '../../platform/realtime';
import {
  createMemoryWebhookStore,
  createWebhookIntake,
  pendingRowWebhookQueue,
} from '../../platform/webhooks';
import { createCheckReadiness } from '../system';
import { createTestNotifications } from '../notifications';
import { createFormTokens, unwiredFormTimings } from '.';

// Rule 14 on the whole app (MOD-14-API-05, P-0554; TRX-339): website maintenance pauses website
// forms only. It can never lock staff out of the admin surface (they turn maintenance off there)
// or members out of the app's API.

const ok = { name: 'database' as const, ping: () => Promise.resolve() };

const app = () =>
  createApp({
    env: {
      APP_ENV: 'local',
      APP_VERSION: 'test',
      CORS_ALLOWED_ORIGINS: ['http://localhost:4321'],
      ORIGIN_SHARED_SECRET: '',
    },
    logger: createLogger('error'),
    checkReadiness: createCheckReadiness({
      database: ok,
      redis: { ...ok, name: 'redis' },
      migrations: { ...ok, name: 'migrations' },
    }),
    surfaces: {
      rateLimits: {
        policies: createPolicyStore(staticPolicySource([])),
        limiter: createMemoryRateLimiter(),
      },
      auth: denyAllAuth(),
      idempotency: createMemoryIdempotencyStore(),
      realtime: createInMemoryRealtime(createLogger('error')),
      webhooks: createWebhookIntake({
        store: createMemoryWebhookStore(),
        queue: pendingRowWebhookQueue,
        logger: createLogger('error'),
      }),
      notifications: createTestNotifications().notifications,
      adminAccess: { readMe: () => Promise.resolve(null) },
      // Maintenance on for every website form but the exempt safety report.
      siteConfig: {
        read: () => Promise.reject(new Error('not read here')),
        formGate: (form) =>
          Promise.resolve(
            form === 'safety_report' ? { open: true } : { open: false, retryAfterSeconds: 300 },
          ),
      },
      publicForms: {
        tokens: createFormTokens(Buffer.alloc(32, 1).toString('base64')),
        timings: unwiredFormTimings,
        allowedOrigins: ['http://localhost:4321'],
      },
    },
  } satisfies AppDeps);

describe('the maintenance gate on the whole app', () => {
  test('MOD-15 rule 22: a website form pauses; the exempt safety report does not', async () => {
    const api = app();
    const paused = await api.request('/public/v1/forms/contact/token');
    expect(paused.status).toBe(503);
    expect(paused.headers.get('retry-after')).toBe('300');
    expect((await api.request('/public/v1/forms/safety_report/token')).status).toBe(200);
  });

  test('the admin and member surfaces never answer maintenance', async () => {
    const api = app();
    for (const [method, path] of [
      ['GET', '/admin/v1/me'],
      ['POST', '/admin/v1/auth/password/login'],
      ['GET', '/v1/me'],
    ] as const) {
      const res = await api.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      const body = (await res.json()) as { reason?: string };
      expect({ path, reason: body.reason }).not.toEqual({ path, reason: 'maintenance' });
      expect({ path, status: res.status }).not.toEqual({ path, status: 503 });
    }
  });
});
