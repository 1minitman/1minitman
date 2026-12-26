import { createDatabase } from '@1minitman/db';
import { afterAll, describe, expect, test } from 'bun:test';
import { createApp } from '../../app';
import { createAdminGuards, denyAllAdminAuthPorts, denyAllAuth } from '../auth';
import type { AdminAuthPorts } from '../auth/admin';
import { createLogger } from '../logger';
import { testAppDeps } from '../observability/test-support';
import { createMemoryRateLimiter, createPolicyStore, postgresPolicySource } from '../rate-limit';
import { createAdminSearch, createAdminSearchRegistry } from './search';

// MOD-00-DB-followup-admin-search-policy (GAP-MOD00-81): with the row migration 0028 seeds,
// `GET /admin/v1/search` answers 429 past 60 searches a minute for one admin, and another admin
// is not counted with them. Needs the local PostgreSQL at the migrations (`pnpm db:migrate`).
const databaseUrl = process.env.DATABASE_URL;
const ready = Boolean(databaseUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) throw new Error('Admin search policy test needs DATABASE_URL in CI');

const database = ready
  ? createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 1 })
  : null;
afterAll(async () => {
  await database?.close();
});

/** The cookie names the admin; every check after the session allows. */
const ports: AdminAuthPorts = {
  ...denyAllAdminAuthPorts(),
  // P-1042: the guard's reason step is proved in reason-check.integration.test.ts.
  reason: () => Promise.resolve({ allow: true as const }),
  session: (request) => {
    const adminId = /mm=(\S+)/.exec(request.headers.get('cookie') ?? '')?.[1];
    return Promise.resolve(
      adminId
        ? { allow: true, principal: { adminId, sessionId: `s-${adminId}` } }
        : { allow: false, code: 'unauthenticated' },
    );
  },
  status: () => Promise.resolve({ allow: true }),
  ip: () => Promise.resolve({ allow: true }),
};

describe.skipIf(!ready)('admin.search from rate_limit_policies', () => {
  test('past 60 searches a minute one admin gets 429; another admin is not counted', async () => {
    const store = createPolicyStore(postgresPolicySource(database!));
    await store.reload();
    expect(store.get('admin.search')).toMatchObject({
      scope: 'account',
      maxRequests: 60,
      windowSeconds: 60,
      lockoutSeconds: null,
      isActive: true,
    });
    const deps = testAppDeps();
    const app = createApp({
      ...deps,
      surfaces: {
        ...deps.surfaces,
        rateLimits: { policies: store, limiter: createMemoryRateLimiter() },
        auth: { ...denyAllAuth(), admin: createAdminGuards(ports) },
        adminSearch: createAdminSearch({
          registry: createAdminSearchRegistry(),
          ports,
          logger: createLogger('error'),
        }),
      },
    });
    const search = (adminId: string) =>
      app.request('/admin/v1/search?q=ada', { headers: { cookie: `mm=${adminId}` } });
    const one = crypto.randomUUID();
    for (let i = 1; i <= 60; i += 1) {
      const response = await search(one);
      if (response.status !== 200) throw new Error(`search ${i} of 60 answered ${response.status}`);
    }
    const limited = await search(one);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('RateLimit-Limit')).toBe('60');
    expect((await search(crypto.randomUUID())).status).toBe(200);
  });
});
