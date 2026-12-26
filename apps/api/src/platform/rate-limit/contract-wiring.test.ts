import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp, type AppDeps } from '../../app';
import { createCheckReadiness } from '../../modules/system';
import { createTestNotifications } from '../../modules/notifications';
import { unwiredFormTimings } from '../../modules/public-forms';
import { createAdminGuards, createMemberGuards, type MemberAuthPorts } from '../auth';
import { denyAllAdminAuthPorts } from '../auth/admin';
import { createRouter } from '../http/router';
import { createMemoryIdempotencyStore } from '../idempotency';
import { createLogger } from '../logger';
import { createInMemoryRealtime } from '../realtime';
import { createMemoryWebhookStore, createWebhookIntake, pendingRowWebhookQueue } from '../webhooks';
import { rateLimit } from './middleware';
import type { RateLimitPolicy } from './policies';
import type { RateLimiter, RateLimits } from './index';

// P-1050 (TRX-826): a contract's `x-rate-limit-policy` is what a route promises; this proves the
// promise is kept. Every member and public operation that names a policy is called once through
// the real app, with a member token that passes and a limiter that records each policy counted;
// the named policy must be among them. A few policies are counted inside a service, after the
// body and the database have been read: those are listed below with the test that proves them.

const OPENAPI = join(import.meta.dir, '../../../../../packages/contracts/openapi');

interface Operation {
  method: string;
  path: string;
  policy: string;
}

/** Every operation of the member and public documents that names a policy. */
const declared = (): Operation[] => {
  const files = [
    ...readdirSync(join(OPENAPI, 'member'))
      .filter((name) => name.startsWith('paths-'))
      .map((name) => join(OPENAPI, 'member', name)),
    join(OPENAPI, 'public.json'),
  ];
  const out: Operation[] = [];
  for (const file of files) {
    const document = JSON.parse(readFileSync(file, 'utf8')) as {
      paths?: Record<string, Record<string, Record<string, unknown>>>;
    };
    const paths =
      document.paths ?? (document as Record<string, Record<string, Record<string, unknown>>>);
    for (const [path, operations] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(operations ?? {})) {
        const policy = operation?.['x-rate-limit-policy'];
        if (typeof policy === 'string') out.push({ method: method.toUpperCase(), path, policy });
      }
    }
  }
  return out;
};

/** Policies counted in a service once the request has been read, each with its proof. */
export const SERVICE_ENFORCED: Readonly<Record<string, string>> = {
  'POST /v1/auth/email/verify otp.verify.email':
    'member-identity: otp-service counts wrong codes (otp-service.test.ts)',
  'POST /v1/verification/phone/confirm otp.verify.sms':
    'member-identity: otp-service counts wrong codes (otp-service.test.ts)',
  'POST /v1/groups/{id}/messages group_messages.user':
    'groups: groups-messages counts each post (groups-messages.test.ts)',
  'POST /v1/conversations/{id}/messages messages.user':
    'messaging: send counts messages.user and messages.daily per message (send.test.ts)',
  'POST /public/v1/email/unsubscribe public.unsubscribe.token':
    'notifications: the handler counts per link once the token is read (email-unsubscribe.integration.test.ts)',
  'POST /public/v1/email/unsubscribe/status public.unsubscribe.token':
    'notifications: the handler counts per link once the token is read (email-unsubscribe.integration.test.ts)',
};

const ID = '0190a000-0000-7000-8000-000000000001';
const ORIGIN = 'https://www.example.test';

/** Calls each operation once and answers the ones whose policy was never counted. */
export const unenforced = async (
  app: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
  operations: readonly Operation[],
  counted: string[],
): Promise<string[]> => {
  const missing: string[] = [];
  for (const operation of operations) {
    counted.length = 0;
    const url = operation.path.replace(/\{[^}]+\}/g, ID);
    await app.request(url, {
      method: operation.method,
      headers: {
        authorization: 'Bearer good',
        'content-type': 'application/json',
        'cf-connecting-ip': '198.51.100.9',
        'idempotency-key': ID,
        origin: ORIGIN,
      },
      ...(operation.method === 'GET' ? {} : { body: '{}' }),
    });
    if (!counted.includes(operation.policy)) {
      missing.push(`${operation.method} ${operation.path} ${operation.policy}`);
    }
  }
  return missing;
};

/** A limiter that allows everything and notes each policy counted. */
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
  return {
    policies: { get: policyFor, reload: () => Promise.resolve(), loaded: true },
    limiter,
  };
};

const memberPorts: MemberAuthPorts = {
  tokens: {
    verify: (token) =>
      Promise.resolve(token === 'good' ? { memberId: ID, sessionId: ID, clientKind: 'app' } : null),
  },
  denyList: { isDenied: () => Promise.resolve(false) },
  recentAuth: { isRecent: () => Promise.resolve(true) },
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
      // The website's origin, so a form passes its CSRF check and reaches its limit.
      publicForms: { allowedOrigins: [ORIGIN], tokens: null, timings: unwiredFormTimings },
      // Forms open (no maintenance), so each form reaches its limit.
      siteConfig: {
        read: () => Promise.reject(new Error('not read here')),
        formGate: () => Promise.resolve({ open: true, retryAfterSeconds: 0 }),
      } as never,
    },
  };
  return createApp(deps);
};

describe('every policy a contract names is counted on its route (P-1050)', () => {
  test('the member and public surfaces keep every promise', async () => {
    const counted: string[] = [];
    const app = appWith(recording(counted));
    const operations = declared();
    expect(operations.length).toBeGreaterThan(40);
    const missing = (await unenforced(app, operations, counted)).filter(
      (op) => !(op in SERVICE_ENFORCED),
    );
    expect(missing).toEqual([]);
  });

  test('controls: a wired route passes, a route that names a policy it never counts is caught', async () => {
    const counted: string[] = [];
    const limits = recording(counted);
    const app = createRouter();
    app.on('POST', '/wired', rateLimit(limits, 'test.wired'));
    app.post('/wired', (c) => c.body(null, 204));
    // The negative control exists only here, never in the real route table.
    app.post('/unwired', (c) => c.body(null, 204));
    const operations = [
      { method: 'POST', path: '/wired', policy: 'test.wired' },
      { method: 'POST', path: '/unwired', policy: 'test.unwired' },
    ];
    expect(await unenforced(app, operations, counted)).toEqual(['POST /unwired test.unwired']);
  });

  test('every service-enforced entry is still declared, so the list cannot go stale', () => {
    const named = new Set(declared().map((op) => `${op.method} ${op.path} ${op.policy}`));
    expect(Object.keys(SERVICE_ENFORCED).filter((op) => !named.has(op))).toEqual([]);
  });

  test('every device-scoped limit is paired with an address or account limit on its route', async () => {
    // A device id is supplied by the client: a caller who changes it gets a fresh allowance, so a
    // device limit never stands alone (P-1047 M5). The pairs, and the seeded device policies:
    const PAIRED: Readonly<Record<string, Operation>> = {
      'signup.device': { method: 'POST', path: '/v1/auth/email/start', policy: 'signup.ip' },
    };
    const migrations = join(import.meta.dir, '../../../../../packages/db/migrations');
    const seeded = new Set<string>();
    for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql'))) {
      const text = readFileSync(join(migrations, file), 'utf8');
      for (const match of text.matchAll(/\(\s*'([a-z0-9_]+\.[a-z0-9_.]+)'\s*,\s*'device'\s*,/g)) {
        seeded.add(match[1]!);
      }
    }
    expect([...seeded].sort()).toEqual(Object.keys(PAIRED).sort());
    const counted: string[] = [];
    const app = appWith(recording(counted));
    expect(await unenforced(app, Object.values(PAIRED), counted)).toEqual([]);
  });
});
