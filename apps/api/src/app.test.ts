import { createTestNotifications } from './modules/notifications';
import { describe, expect, test } from 'bun:test';
import { HEADER, isProblemCode, SURFACE_NAMES, WEB_SESSION_HEADERS } from '@1minitman/contracts';
import { clientIdentityHeaders } from '@1minitman/contracts/client';
import { buildOpenApiDocument, createApp, type AppDeps } from './app';
import { createCheckReadiness } from './modules/system';
import { denyAllAuth } from './platform/auth';
import { createMemoryIdempotencyStore } from './platform/idempotency';
import { createLogger } from './platform/logger';
import { TRACE_HEADERS } from './platform/observability';
import { ORIGIN_SECRET_HEADER } from './platform/origin';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from './platform/rate-limit';
import { createInMemoryRealtime } from './platform/realtime';
import {
  createMemoryWebhookStore,
  createWebhookIntake,
  pendingRowWebhookQueue,
} from './platform/webhooks';

const probe = (name: 'database' | 'redis' | 'migrations', ok: boolean) => ({
  name,
  ping: () => (ok ? Promise.resolve() : Promise.reject(new Error('connection refused'))),
});

const deps = (databaseUp = true, env: Partial<AppDeps['env']> = {}): AppDeps => ({
  env: {
    APP_ENV: 'local',
    APP_VERSION: 'test',
    CORS_ALLOWED_ORIGINS: ['http://localhost:5173'],
    ORIGIN_SHARED_SECRET: '',
    ...env,
  },
  logger: createLogger('error'),
  checkReadiness: createCheckReadiness({
    database: probe('database', databaseUp),
    redis: probe('redis', true),
    migrations: probe('migrations', true),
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
  },
});
const build = (databaseUp = true) => createApp(deps(databaseUp));

describe('system routes', () => {
  test('GET /health answers without touching dependencies', async () => {
    const res = await build(false).request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', service: '1minitman-api' });
    expect(res.headers.get('x-request-id')).toBeTruthy();
  });

  test('GET /ready is 503 when the database is down', async () => {
    const res = await build(false).request('/ready');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      status: 'degraded',
      checks: { database: { status: 'down' } },
    });
  });
});

describe('errors', () => {
  test('unknown routes return problem+json with the request id', async () => {
    const res = await build().request('/v1/nope', { headers: { 'x-request-id': 'req_12345678' } });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(await res.json()).toMatchObject({
      type: 'tag:1minitman.com,2026:problem:not_found',
      status: 404,
      reason: 'not_found',
      request_id: 'req_12345678',
    });
  });

  test('every documented route answers only with registry codes', async () => {
    const app = build(false);
    for (const surface of SURFACE_NAMES) {
      const doc = buildOpenApiDocument(deps(false), surface);
      for (const path of Object.keys(doc.paths ?? {})) {
        const res = await app.request(path, { headers: { authorization: 'Bearer not-a-token' } });
        if (res.status < 400 || !res.headers.get('content-type')?.includes('problem+json'))
          continue;
        const body = (await res.json()) as { reason?: unknown; type?: unknown };
        expect(isProblemCode(body.reason)).toBe(true);
        expect(body.type).not.toBe('about:blank');
      }
    }
  });
});

describe('cors', () => {
  test('only configured origins are allowed', async () => {
    const app = build();
    const ok = await app.request('/health', { headers: { Origin: 'http://localhost:5173' } });
    const no = await app.request('/health', { headers: { Origin: 'https://evil.example' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(no.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('a preflight allows the client identity headers the browser clients send', async () => {
    const app = build();
    const res = await app.request('/health', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'x-client-platform, x-client-version',
      },
    });
    const allowed = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    expect(allowed).toContain('x-client-platform');
    expect(allowed).toContain('x-client-version');
  }, 30_000);

  /** Every header parameter a surface's OpenAPI document declares; the generated clients send these. */
  const documentedRequestHeaders = (): string[] => {
    const names: string[] = [];
    const collect = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(collect);
      if (typeof node !== 'object' || node === null) return;
      const record = node as Record<string, unknown>;
      if (record.in === 'header' && typeof record.name === 'string') names.push(record.name);
      Object.values(record).forEach(collect);
    };
    for (const surface of SURFACE_NAMES) {
      const doc = buildOpenApiDocument(deps(), surface);
      collect(doc.paths);
      collect(doc.components?.parameters);
    }
    return names;
  };

  test('a preflight allows every request header the shared clients set', async () => {
    // Names are read from where the clients take them, so a header added there fails here until
    // `allowHeaders` in app.ts lists it. A browser refuses the real call when one is missing.
    // Read once: each call builds the OpenAPI document (P-0609).
    const documented = documentedRequestHeaders();
    const sent = [
      'Content-Type',
      'Authorization',
      ...Object.keys(clientIdentityHeaders({ platform: 'web', version: '1.0.0' })),
      ...Object.keys(WEB_SESSION_HEADERS),
      HEADER.idempotencyKey,
      HEADER.ifMatch,
      HEADER.requestId,
      ...documented,
      ...TRACE_HEADERS,
    ].map((name) => name.toLowerCase());
    // The sources are not empty: the identity pair and at least one documented header are in the list.
    expect(sent).toContain('x-client-version');
    expect(documented.length).toBeGreaterThan(0);

    const res = await build().request('/health', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': [...new Set(sent)].join(', '),
      },
    });
    const allowed = (res.headers.get('access-control-allow-headers') ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase());
    expect([...new Set(sent)].filter((name) => !allowed.includes(name))).toEqual([]);
  }, 30_000);
});

describe('web cookie session on the member surface (MOD-03-API-09)', () => {
  const withWeb = () => {
    const base = deps();
    return createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        memberIdentity: {
          web: { appEnv: 'local', allowedOrigins: base.env.CORS_ALLOWED_ORIGINS },
        },
      },
    });
  };

  test('a write carrying the refresh cookie from another origin is refused before the route', async () => {
    const res = await withWeb().request('/v1/auth/refresh', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'mm_refresh=t',
        Origin: 'https://evil.example.test',
        'X-CSRF': '1',
      },
      body: '{}',
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ reason: 'csrf_failed' });
  });

  test('the same write from the web app reaches the route', async () => {
    const res = await withWeb().request('/v1/auth/refresh', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'mm_refresh=t',
        Origin: 'http://localhost:5173',
        'X-CSRF': '1',
        'X-Client-Mode': 'web',
      },
      body: '{}',
    });
    // No signing key in this app: the route itself answers.
    expect(res.status).toBe(503);
  });
});

describe('origin lock (MOD-00 rule 9)', () => {
  const secret = 'b'.repeat(64);
  const staging = () => createApp(deps(true, { APP_ENV: 'staging', ORIGIN_SHARED_SECRET: secret }));
  const viaCloudflare = { [ORIGIN_SECRET_HEADER]: secret, 'cf-connecting-ip': '203.0.113.9' };

  test('staging /ready is 200 through Cloudflare and refused at the origin directly', async () => {
    const app = staging();
    expect((await app.request('/ready', { headers: viaCloudflare })).status).toBe(200);
    const direct = await app.request('/ready');
    expect(direct.status).toBe(404);
    expect(await direct.json()).toMatchObject({ reason: 'not_found' });
  });

  test('every path is locked, the docs and the webhooks included', async () => {
    const app = staging();
    for (const path of ['/health', '/docs', '/openapi/member.json', '/v1/ws']) {
      expect((await app.request(path)).status).toBe(404);
    }
    const webhook = await app.request('/webhooks/any', { method: 'POST', body: '{}' });
    expect(webhook.status).toBe(404);
  });

  test('local serves direct requests', async () => {
    expect((await build().request('/ready')).status).toBe(200);
  });
});

describe('body limits (MOD-00 behaviour 12)', () => {
  test('a public body over 64 KiB is 413 payload_too_large with the limit', async () => {
    const res = await build().request('/public/v1/anything', {
      method: 'POST',
      body: 'a'.repeat(64 * 1024 + 1),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ reason: 'payload_too_large', limit: 65_536 });
  });

  test('a webhook body over 1 MiB is refused before the intake reads it', async () => {
    const res = await build().request('/webhooks/fake', {
      method: 'POST',
      body: 'a'.repeat(1024 * 1024 + 1),
    });
    expect(res.status).toBe(413);
  });
});

describe('admin edge gate in the app (TRX-009, MOD-01-API-01)', () => {
  const secret = 'origin-secret-for-tests-only-0123456789';
  const edge = 'admin-edge-secret-for-tests-only-0123456789';
  const staging = () => {
    const app = createApp(
      deps(true, { APP_ENV: 'staging', ORIGIN_SHARED_SECRET: secret, ADMIN_EDGE_SECRET: edge }),
    );
    // Routes added after createApp still pass the gate registered inside it.
    app.get('/admin/v1', (c) => c.json({ ok: true }));
    app.get('/admin/v1/probe', (c) => c.json({ ok: true }));
    return app;
  };
  const via = (extra: Record<string, string> = {}) => ({
    headers: { 'x-origin-secret': secret, 'cf-connecting-ip': '203.0.113.9', ...extra },
  });

  test.each(['/admin/v1', '/admin/v1/probe'])(
    '%s is 404 on the API host without X-Admin-Edge',
    async (path) => {
      const res = await staging().request(path, via());
      expect(res.status).toBe(404);
    },
  );

  test.each(['/admin/v1', '/admin/v1/probe'])(
    '%s is served when forwarded by the admin edge',
    async (path) => {
      const res = await staging().request(path, via({ 'x-admin-edge': edge }));
      expect(res.status).toBe(200);
    },
  );
});

describe('admin sign-in without wiring (MOD-01-API-04b)', () => {
  test('every step answers 503: a tool or test without sign-in never signs anyone in', async () => {
    const res = await build().request('/admin/v1/auth/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'x' }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ reason: 'dependency_unavailable' });
  });
});
