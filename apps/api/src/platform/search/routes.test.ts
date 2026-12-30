import { describe, expect, test } from 'bun:test';
import { createApp } from '../../app';
import { createAdminGuards, denyAllAdminAuthPorts, denyAllAuth } from '../auth';
import type { AdminAuthPorts } from '../auth/admin';
import { createLogger } from '../logger';
import { testAppDeps } from '../observability/test-support';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimitPolicy,
} from '../rate-limit';
import { ADMIN_SEARCH_POLICY } from './routes';
import { createAdminSearch, createAdminSearchRegistry } from './search';

// MOD-00-API-followup-search-framework: `GET /admin/v1/search` behind the admin session, with
// the contract's query bounds (GAP-MOD00-82) and the `admin.search` policy applied as soon as its
// row exists (GAP-MOD00-81).

const COOKIE = 'synthetic-session';

/** A signed-in admin when the request carries the cookie; holds `admins.read` only. */
const ports: AdminAuthPorts = {
  ...denyAllAdminAuthPorts(),
  // P-1042: the guard's reason step is proved in reason-check.integration.test.ts.
  reason: () => Promise.resolve({ allow: true as const }),
  session: (request) =>
    Promise.resolve(
      request.headers.get('cookie')?.includes(COOKIE)
        ? { allow: true, principal: { adminId: 'a-1', sessionId: 's-1' } }
        : { allow: false, code: 'unauthenticated' },
    ),
  status: () => Promise.resolve({ allow: true }),
  ip: () => Promise.resolve({ allow: true }),
  permission: ({ permission }) =>
    Promise.resolve(
      permission === 'admins.read'
        ? { allow: true }
        : { allow: false, code: 'permission', details: { permission } },
    ),
  scope: () => Promise.resolve({ allow: true }),
};

const appWith = (policies: RateLimitPolicy[]) => {
  const store = createPolicyStore(staticPolicySource(policies));
  const registry = createAdminSearchRegistry();
  registry.register({
    type: 'admins',
    permission: 'admins.read',
    search: ({ q }) => Promise.resolve([{ id: 'a-2', title: `Admin ${q}`, link: '/admins/a-2' }]),
  });
  registry.register({
    type: 'audit',
    permission: 'audit.read',
    search: () => Promise.resolve([{ id: 'r-1', title: 'Row', link: '/audit/r-1' }]),
  });
  const deps = testAppDeps();
  const app = createApp({
    ...deps,
    surfaces: {
      ...deps.surfaces,
      rateLimits: { policies: store, limiter: createMemoryRateLimiter() },
      auth: { ...denyAllAuth(), admin: createAdminGuards(ports) },
      adminSearch: createAdminSearch({ registry, ports, logger: createLogger('error') }),
    },
  });
  return { app, store };
};

const get = (app: ReturnType<typeof createApp>, query: string, cookie = `mm=${COOKIE}`) =>
  app.request(`/admin/v1/search?${query}`, { headers: cookie ? { cookie } : {} });

describe('GET /admin/v1/search', () => {
  test('needs an admin session', async () => {
    const { app } = appWith([]);
    expect((await get(app, 'q=ada', '')).status).toBe(401);
  });

  test('answers the readable types only, grouped', async () => {
    const { app } = appWith([]);
    const response = await get(app, 'q=%20ada%20');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      groups: [{ type: 'admins', items: [{ id: 'a-2', title: 'Admin ada', link: '/admins/a-2' }] }],
    });
  });

  test('q is 2 to 100 characters after trimming; an unknown type is 422', async () => {
    const { app } = appWith([]);
    const short = await get(app, 'q=%20a%20');
    expect(short.status).toBe(422);
    expect(await short.json()).toMatchObject({ errors: [{ path: 'q', code: 'too_short' }] });
    const long = await get(app, `q=${'a'.repeat(101)}`);
    expect(await long.json()).toMatchObject({ errors: [{ path: 'q', code: 'too_long' }] });
    expect((await get(app, `q=${'a'.repeat(100)}`)).status).toBe(200);
    const unknown = await get(app, 'q=ada&types=admins,members');
    expect(unknown.status).toBe(422);
    expect(await unknown.json()).toMatchObject({ errors: [{ path: 'types' }] });
  });

  test('admin.search limits each admin: past its limit the search is 429', async () => {
    const policies: RateLimitPolicy[] = [
      {
        key: ADMIN_SEARCH_POLICY,
        scope: 'account',
        maxRequests: 2,
        windowSeconds: 60,
        lockoutSeconds: null,
        algorithm: 'sliding_window',
        isActive: true,
      },
    ];
    const { app, store } = appWith(policies);
    await store.reload();
    expect((await get(app, 'q=ada')).status).toBe(200);
    expect((await get(app, 'q=ada')).status).toBe(200);
    const limited = await get(app, 'q=ada');
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as { type: string; retry_after_seconds: number };
    expect(body.type).toEndWith(':rate_limited');
    expect(body.retry_after_seconds).toBeGreaterThan(0);
  });
});

// P-1282 (TRX-1056, GAP-MOD05-20): the term in the body, never in a URL; the GET is deprecated and
// refuses a contact-shaped term without repeating it.
const post = (
  app: ReturnType<typeof createApp>,
  body: unknown,
  headers: Record<string, string> = { cookie: `mm=${COOKIE}` },
) =>
  app.request('/admin/v1/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('POST /admin/v1/search (P-1282)', () => {
  test('answers as the GET did, from the body, never cached', async () => {
    const { app } = appWith([]);
    const response = await post(app, { q: ' ada ' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      groups: [{ type: 'admins', items: [{ id: 'a-2', title: 'Admin ada', link: '/admins/a-2' }] }],
    });
    // A contact-shaped term is searched here: the providers decide (members match none, rule 4).
    expect((await post(app, { q: 'ada@example.test' })).status).toBe(200);
  });

  test('the same session, bounds, types and admin.search policy as the GET', async () => {
    const policies: RateLimitPolicy[] = [
      {
        key: ADMIN_SEARCH_POLICY,
        scope: 'account',
        maxRequests: 1,
        windowSeconds: 60,
        lockoutSeconds: null,
        algorithm: 'sliding_window',
        isActive: true,
      },
    ];
    const { app } = appWith([]);
    expect((await post(app, { q: 'ada' }, {})).status).toBe(401);
    const short = await post(app, { q: ' a ' });
    expect(short.status).toBe(422);
    expect(await short.json()).toMatchObject({ errors: [{ path: 'q', code: 'too_short' }] });
    expect((await post(app, { q: 'ada', types: 'admins,members' })).status).toBe(422);
    expect((await post(app, {})).status).toBe(422);
    const limited = appWith(policies);
    await limited.store.reload();
    expect((await post(limited.app, { q: 'ada' })).status).toBe(200);
    // The GET and the POST share the one budget.
    expect((await get(limited.app, 'q=ada')).status).toBe(429);
    expect((await post(limited.app, { q: 'ada' })).status).toBe(429);
  });

  test('the deprecated GET refuses a contact-shaped term with 422 and never repeats it', async () => {
    const { app } = appWith([]);
    for (const q of ['ada@example.test', '+2348012345678', '0801 234 5678', 'call 080123456789']) {
      const response = await get(app, `q=${encodeURIComponent(q)}`);
      expect(response.status).toBe(422);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({
        errors: [{ path: 'q', code: 'invalid_format' }],
      });
      expect(text).not.toContain(q);
      expect(text).toContain('POST /admin/v1/search');
    }
    // Names and member ids still answer.
    expect((await get(app, 'q=ada')).status).toBe(200);
    expect((await get(app, 'q=0f1e2d3c')).status).toBe(200);
    expect((await get(app, `q=${crypto.randomUUID()}`)).status).toBe(200);
  });

  // The admin surface's cross-site protections cover the POST as every admin POST: the session
  // cookie is SameSite=Strict (a cross-site request carries none), CORS names no foreign origin,
  // and outside local the surface answers only requests the console's edge forwarded (TRX-009,
  // proved for every /admin/v1 path in app.test.ts).
  test('a cross-origin POST is refused', async () => {
    const { app } = appWith([]);
    const foreign = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' };
    // A cross-site browser request: SameSite=Strict leaves the cookie out.
    expect((await post(app, { q: 'ada' }, foreign)).status).toBe(401);
    // Its preflight gets no permission to send a JSON body from that origin.
    const preflight = await app.request('/admin/v1/search', {
      method: 'OPTIONS',
      headers: {
        ...foreign,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
  });
});
