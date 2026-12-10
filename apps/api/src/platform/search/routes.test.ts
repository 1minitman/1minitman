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

  test('admin.search applies as soon as its row exists', async () => {
    const policies: RateLimitPolicy[] = [];
    const { app, store } = appWith(policies);
    await store.reload();
    // No row: nothing is counted.
    for (let i = 0; i < 5; i += 1) expect((await get(app, 'q=ada')).status).toBe(200);
    // The row is added (as a migration or an A32 edit would) and the store reloads.
    policies.push({
      key: ADMIN_SEARCH_POLICY,
      scope: 'account',
      maxRequests: 2,
      windowSeconds: 60,
      lockoutSeconds: null,
      algorithm: 'sliding_window',
      isActive: true,
    });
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
