import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { HTTPException } from 'hono/http-exception';
import {
  createAdminGuards,
  denyAllAdminAuthPorts,
  requireAnyAdmin,
  type AdminAuthPorts,
} from '../auth/admin';
import { ProblemError } from '../errors';
import { createLogger } from '../logger';
import { EDGE_CITY_HEADER, edgeCity, requestContext, surfaceOf } from './middleware';
import { errorHandler, problemResponse } from './problem';
import { createRouter } from './router';

// MOD-00: a request id on every response and log line; a well-formed inbound id is kept, any
// other is replaced, so a caller cannot write what it likes into the logs.

const log = spyOn(console, 'log').mockImplementation(() => {});
afterEach(() => log.mockClear());

const lines = () =>
  log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

const app = () => {
  const router = createRouter();
  router.use('*', requestContext(createLogger('info')));
  router.get('/ping', (c) => {
    c.get('logger').info('inside');
    return c.text(c.get('requestId'));
  });
  return router;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('requestContext', () => {
  test('a well-formed inbound id is kept, echoed and on every log line', async () => {
    const res = await app().request('/ping', { headers: { 'X-Request-Id': 'req_abcdef12' } });
    expect(res.headers.get('X-Request-Id')).toBe('req_abcdef12');
    expect(await res.text()).toBe('req_abcdef12');
    expect(lines().map((line) => [line.message, line.request_id])).toEqual([
      ['inside', 'req_abcdef12'],
      ['request', 'req_abcdef12'],
    ]);
  });

  test('a malformed inbound id is replaced by a fresh one', async () => {
    for (const bad of ['short', 'has space in it', 'x'.repeat(65), 'quote"and/slash00']) {
      log.mockClear();
      const res = await app().request('/ping', { headers: { 'X-Request-Id': bad } });
      const id = res.headers.get('X-Request-Id') ?? '';
      expect(id).toMatch(UUID);
      expect(lines().every((line) => line.request_id === id)).toBe(true);
    }
  });

  test('no inbound id: a fresh one per request', async () => {
    const [a, b] = await Promise.all([app().request('/ping'), app().request('/ping')]);
    const ids = [a.headers.get('X-Request-Id'), b.headers.get('X-Request-Id')];
    expect(ids.every((id) => UUID.test(id ?? ''))).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
  });
});

describe('edgeCity (TRX-182)', () => {
  const cityApp = (trusted: boolean) => {
    const router = createRouter();
    router.use('*', edgeCity({ trusted }));
    router.get('/city', (c) => c.json({ city: c.get('edgeCity') ?? null }));
    return router;
  };
  const city = async (trusted: boolean, headers: Record<string, string>) =>
    ((await (await cityApp(trusted).request('/city', { headers })).json()) as { city: unknown })
      .city;

  test("untrusted: a client's own cf-ipcity is never read", async () => {
    expect(await city(false, { [EDGE_CITY_HEADER]: 'Lagos' })).toBeNull();
  });

  test('trusted: the header is kept as it came; absent stays absent', async () => {
    expect(await city(true, { [EDGE_CITY_HEADER]: 'Abuja' })).toBe('Abuja');
    expect(await city(true, {})).toBeNull();
  });
});

// P-1088 (TRX-864): the request line is the error line of 1MM-STD-13 section 7.3: `reason`,
// `surface`, `status` and the route template; `info` for an expected 4xx or 503, `warn` for an
// admin 401/403 (with the admin and session ids from the guard's own session) and `token_reuse`,
// `error` for an unexpected 5xx (with the redacted message and stack).
describe('the request line (1MM-STD-13 section 7.3)', () => {
  const ADMIN = {
    adminId: 'a0000000-0000-4000-8000-000000000001',
    sessionId: 'b0000000-0000-4000-8000-000000000002',
  };
  const ports = (overrides: Partial<AdminAuthPorts> = {}): AdminAuthPorts => ({
    ...denyAllAdminAuthPorts(),
    session: () => Promise.resolve({ allow: true, principal: ADMIN }),
    status: () => Promise.resolve({ allow: true }),
    ip: () => Promise.resolve({ allow: true }),
    scope: () => Promise.resolve({ allow: true }),
    reauth: () => Promise.resolve({ allow: true }),
    reason: () => Promise.resolve({ allow: true }),
    ...overrides,
  });
  const lineApp = () => {
    const router = createRouter();
    router.use('*', requestContext(createLogger('info')));
    router.onError(errorHandler);
    router.get('/v1/things/:id', () => {
      throw new ProblemError('not_found');
    });
    router.get('/v1/ok', (c) => c.text('ok'));
    router.get('/v1/limited', (c) =>
      problemResponse(c, 'rate_limited', { retry_after_seconds: 3 }),
    );
    router.get('/public/v1/closed', () => {
      throw new ProblemError(
        'dependency_unavailable',
        { detail: 'The waitlist is not open yet.' },
        { expected: true },
      );
    });
    router.get('/v1/maintenance', (c) =>
      problemResponse(c, 'maintenance', { retry_after_seconds: 60 }),
    );
    router.get('/v1/vendor', () => {
      throw new ProblemError('provider_error', { detail: 'vendor answered 500' });
    });
    router.get('/webhooks/broken', () => {
      throw new Error('boom');
    });
    router.get('/admin/v1/denied', createAdminGuards(ports()).requireAdmin('members.read'), (c) =>
      c.text('never'),
    );
    router.get(
      '/admin/v1/signed-out',
      createAdminGuards(
        ports({ session: () => Promise.resolve({ allow: false, code: 'unauthenticated' }) }),
      ).requireAdmin('members.read'),
      (c) => c.text('never'),
    );
    router.get(
      '/admin/v1/inside',
      createAdminGuards(ports({ permission: () => Promise.resolve({ allow: true }) })).requireAdmin(
        'members.read',
      ),
      () => {
        throw new ProblemError('permission', { permission: 'members.write' });
      },
    );
    // The first permission refuses, the second lets the request through: no problem is logged.
    const any = createAdminGuards(
      ports({
        permission: ({ permission }) =>
          Promise.resolve(
            permission === 'b.read'
              ? { allow: true }
              : { allow: false, code: 'permission', details: { permission } },
          ),
      }),
    );
    router.get('/admin/v1/any', requireAnyAdmin(any, ['a.read', 'b.read']), (c) => c.text('ok'));
    router.get('/health', () => {
      throw new HTTPException(503);
    });
    return router;
  };

  type Line = Record<string, unknown>;
  const err = spyOn(console, 'error').mockImplementation(() => {});
  afterEach(() => err.mockClear());
  const requestLine = async (path: string, headers: Record<string, string> = {}): Promise<Line> => {
    log.mockClear();
    err.mockClear();
    await lineApp().request(path, { headers });
    const all = [...log.mock.calls, ...err.mock.calls].map(
      ([line]) => JSON.parse(String(line)) as Line,
    );
    const found = all.filter((line) => line.message === 'request');
    expect(found).toHaveLength(1);
    return found[0]!;
  };

  test('surfaces come from the path prefix', () => {
    expect(
      ['/v1/x', '/v1', '/public/v1/x', '/admin/v1/x', '/webhooks/stripe', '/health', '/v10/x'].map(
        surfaceOf,
      ),
    ).toEqual(['member', 'member', 'public', 'admin', 'webhooks', 'system', 'system']);
  });

  test('a 2xx is an info line with no reason', async () => {
    const line = await requestLine('/v1/ok');
    expect(line).toMatchObject({ level: 'info', status: 200, surface: 'member', route: '/v1/ok' });
    expect(line).not.toHaveProperty('reason');
  });

  test('an expected 4xx is an info line with reason, surface, status and route template', async () => {
    const line = await requestLine('/v1/things/abc-123');
    expect(line).toMatchObject({
      level: 'info',
      reason: 'not_found',
      surface: 'member',
      status: 404,
      route: '/v1/things/:id',
      path: '/v1/things/:id',
    });
    expect(JSON.stringify(line)).not.toContain('abc-123');
    expect(line).not.toHaveProperty('stack');
  });

  test('a problem answered directly keeps its reason (the rate limiter)', async () => {
    expect(await requestLine('/v1/limited')).toMatchObject({
      level: 'info',
      reason: 'rate_limited',
      status: 429,
    });
  });

  test('an admin 403 from a guard step is warn, with the ids of the guard session only', async () => {
    const line = await requestLine('/admin/v1/denied', {
      'x-admin-id': 'c0000000-0000-4000-8000-000000000009',
      'x-admin-session-id': 'c0000000-0000-4000-8000-000000000009',
    });
    expect(line).toMatchObject({
      level: 'warn',
      reason: 'permission',
      surface: 'admin',
      status: 403,
      admin_id: ADMIN.adminId,
      admin_session_id: ADMIN.sessionId,
    });
    expect(JSON.stringify(line)).not.toContain('c0000000');
    // Log-only: the body never carries them.
    const res = await lineApp().request('/admin/v1/denied');
    expect(await res.text()).not.toContain(ADMIN.adminId);
  });

  test('an admin 403 raised after the guard names the guard principal', async () => {
    expect(await requestLine('/admin/v1/inside')).toMatchObject({
      level: 'warn',
      reason: 'permission',
      admin_id: ADMIN.adminId,
      admin_session_id: ADMIN.sessionId,
    });
  });

  test('an admin 401 with no valid session is warn with no id', async () => {
    const line = await requestLine('/admin/v1/signed-out');
    expect(line).toMatchObject({ level: 'warn', reason: 'unauthenticated', status: 401 });
    expect(line).not.toHaveProperty('admin_id');
    expect(line).not.toHaveProperty('admin_session_id');
  });

  test("an earlier guard's refusal is not logged when another lets the request through", async () => {
    const line = await requestLine('/admin/v1/any');
    expect(line).toMatchObject({ level: 'info', status: 200 });
    expect(line).not.toHaveProperty('reason');
  });

  test('an expected 503 (a state, not a fault) and maintenance are info lines', async () => {
    expect(await requestLine('/public/v1/closed')).toMatchObject({
      level: 'info',
      reason: 'dependency_unavailable',
      surface: 'public',
      status: 503,
    });
    expect(await requestLine('/v1/maintenance')).toMatchObject({
      level: 'info',
      reason: 'maintenance',
    });
  });

  test('an unexpected 5xx is an error line with the message and stack', async () => {
    const line = await requestLine('/v1/vendor');
    expect(line).toMatchObject({
      level: 'error',
      reason: 'provider_error',
      status: 502,
      error: 'vendor answered 500',
    });
    expect(String(line.stack)).toContain('middleware.test.ts');
    const thrown = await requestLine('/webhooks/broken');
    expect(thrown).toMatchObject({
      level: 'error',
      reason: 'internal',
      surface: 'webhooks',
      error: 'boom',
    });
    expect(await requestLine('/health')).toMatchObject({
      level: 'error',
      reason: 'dependency_unavailable',
      surface: 'system',
    });
  });
});
