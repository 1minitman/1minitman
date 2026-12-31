import { describe, expect, spyOn, test } from 'bun:test';
import { requestContext } from '../http/middleware';
import { errorHandler } from '../http/problem';
import { createRouter } from '../http/router';
import { createLogger } from '../logger';
import {
  ADMIN_PIPELINE,
  createAdminGuards,
  currentAdmin,
  denyAllAdminAuthPorts,
  requireAnyAdmin,
  type AdminAuthPorts,
  type AdminCheck,
  type AdminCheckInput,
  type AdminPrincipal,
  type AdminRequest,
} from './index';

const ADMIN: AdminPrincipal = {
  adminId: '0190a8a4-0000-7000-8000-0000000000b1',
  sessionId: '0190a8a4-0000-7000-8000-0000000000b2',
};
const allow: AdminCheck = () => Promise.resolve({ allow: true });

/** Ports that allow everything and record the order in which they were asked. */
const recordingPorts = (calls: string[], overrides: Partial<AdminAuthPorts> = {}) => {
  const record =
    (name: string, check: AdminCheck): AdminCheck =>
    (input) => {
      calls.push(name);
      return check(input);
    };
  const base: AdminAuthPorts = {
    session: () => {
      calls.push('session');
      return Promise.resolve({ allow: true, principal: ADMIN });
    },
    status: allow,
    permission: allow,
    scope: allow,
    ip: allow,
    reauth: allow,
    reason: allow,
  };
  const ports = { ...base, ...overrides };
  return {
    ...ports,
    session: overrides.session
      ? (request: AdminRequest) => {
          calls.push('session');
          return overrides.session!(request);
        }
      : base.session,
    status: record('status', ports.status),
    permission: record('permission', ports.permission),
    scope: record('scope', ports.scope),
    ip: record('ip', ports.ip),
    reauth: record('reauth', ports.reauth),
    reason: record('reason', ports.reason),
  } satisfies AdminAuthPorts;
};

const appWith = (ports: AdminAuthPorts) => {
  const guards = createAdminGuards(ports);
  const app = createRouter().basePath('/admin/v1');
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.get('/users', guards.requireAdmin('users.read'), (c) => c.json(currentAdmin(c)));
  app.get('/unguarded', (c) => c.json(currentAdmin(c)));
  return app;
};

const expectProblem = async (res: Response, status: number, reason: string) => {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toContain('application/problem+json');
  const body = (await res.json()) as Record<string, unknown>;
  expect(body).toMatchObject({ status, reason });
  expect(typeof body.request_id).toBe('string');
  return body;
};

describe('requireAdmin with the deny-by-default ports', () => {
  test('no credentials: 401 unauthenticated', async () => {
    await expectProblem(
      await appWith(denyAllAdminAuthPorts()).request('/admin/v1/users'),
      401,
      'unauthenticated',
    );
  });

  test('a member access token is not a credential here: still 401', async () => {
    const res = await appWith(denyAllAdminAuthPorts()).request('/admin/v1/users', {
      headers: { authorization: 'Bearer member.access.token' },
    });
    await expectProblem(res, 401, 'unauthenticated');
  });

  test('every stub check refuses with its own registry code', async () => {
    const stubs = denyAllAdminAuthPorts();
    const input: AdminCheckInput = {
      principal: ADMIN,
      permission: 'users.ban',
      scoped: false,
      request: { method: 'GET', path: '/admin/v1/x', headers: new Headers(), ip: '203.0.113.9' },
    };
    expect(await stubs.status(input)).toEqual({ allow: false, code: 'suspended' });
    expect(await stubs.permission(input)).toEqual({
      allow: false,
      code: 'permission',
      details: { permission: 'users.ban' },
    });
    expect(await stubs.scope(input)).toEqual({ allow: false, code: 'not_found' });
    expect(await stubs.ip(input)).toEqual({ allow: false, code: 'ip_not_allowed' });
    expect(await stubs.reauth(input)).toEqual({ allow: false, code: 'reauth_required' });
  });
});

describe('requireAdmin pipeline', () => {
  test('runs session, status, permission, scope, IP, re-auth in that order', async () => {
    const calls: string[] = [];
    const res = await appWith(recordingPorts(calls)).request('/admin/v1/users');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(ADMIN);
    expect(calls).toEqual(['session', ...ADMIN_PIPELINE]);
    expect(ADMIN_PIPELINE).toEqual(['status', 'permission', 'scope', 'ip', 'reauth', 'reason']);
  });

  test('checks receive the principal, the route permission and the request', async () => {
    const seen: AdminCheckInput[] = [];
    const ports = recordingPorts([], {
      permission: (input) => {
        seen.push(input);
        return Promise.resolve({ allow: true });
      },
    });
    await appWith(ports).request('/admin/v1/users?q=secret', {
      headers: { 'cf-connecting-ip': '203.0.113.7' },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.principal).toEqual(ADMIN);
    expect(seen[0]?.permission).toBe('users.read');
    expect(seen[0]?.request).toMatchObject({
      method: 'GET',
      path: '/admin/v1/users',
      ip: '203.0.113.7',
    });
  });

  test('a session refusal (revoked, idle, expired) stops before any other check', async () => {
    const calls: string[] = [];
    const ports = recordingPorts(calls, {
      session: () => Promise.resolve({ allow: false, code: 'session_expired' }),
    });
    await expectProblem(await appWith(ports).request('/admin/v1/users'), 401, 'session_expired');
    expect(calls).toEqual(['session']);
  });

  const refusals = [
    { step: 'status', code: 'suspended', status: 403 },
    { step: 'permission', code: 'permission', status: 403 },
    { step: 'scope', code: 'not_found', status: 404 },
    { step: 'ip', code: 'ip_not_allowed', status: 403 },
    { step: 'reauth', code: 'reauth_required', status: 403 },
  ] as const;

  for (const { step, code, status } of refusals) {
    test(`a ${step} refusal answers ${status} ${code} and later checks never run`, async () => {
      const calls: string[] = [];
      const ports = recordingPorts(calls, { [step]: denyAllAdminAuthPorts()[step] });
      const body = await expectProblem(
        await appWith(ports).request('/admin/v1/users'),
        status,
        code,
      );
      const index = ADMIN_PIPELINE.indexOf(step);
      expect(calls).toEqual(['session', ...ADMIN_PIPELINE.slice(0, index + 1)]);
      if (step === 'permission') expect(body.permission).toBe('users.read');
    });
  }

  // P-0615 (TRX-400): a dependency read that fails is 503 `dependency_unavailable`, as the member
  // guard answers (it was 500 `internal` before). Still never an allow: the handler is not reached
  // and later checks never run; the failure is logged at error level so an outage alerts.
  for (const source of ['session', ...ADMIN_PIPELINE] as const) {
    test(`a failing ${source} read is 503 dependency_unavailable, never an allow`, async () => {
      const calls: string[] = [];
      // P-1328: a canary in the message; the log line carries the error's name only.
      const failing = () =>
        Promise.reject(new Error('db down canary.member@example.com +447700900123'));
      const ports = recordingPorts(calls, { [source]: failing });
      let reached = false;
      const guards = createAdminGuards(ports);
      const app = createRouter().basePath('/admin/v1');
      app.use('*', requestContext(createLogger('error')));
      app.onError(errorHandler);
      app.get('/users', guards.requireAdmin('users.read'), (c) => {
        reached = true;
        return c.json(currentAdmin(c));
      });
      const lines: string[] = [];
      const spy = spyOn(console, 'error').mockImplementation((line: unknown) => {
        lines.push(String(line));
      });
      try {
        await expectProblem(await app.request('/admin/v1/users'), 503, 'dependency_unavailable');
      } finally {
        spy.mockRestore();
      }
      expect(reached).toBe(false);
      const index = source === 'session' ? -1 : ADMIN_PIPELINE.indexOf(source);
      expect(calls).toEqual(['session', ...ADMIN_PIPELINE.slice(0, index + 1)]);
      const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(logged).toContainEqual(
        expect.objectContaining({
          level: 'error',
          message: `admin ${source === 'session' ? 'session' : `${source} check`} unavailable, refusing request`,
          error: 'Error',
        }),
      );
      expect(JSON.stringify(lines)).not.toContain('canary.member@example.com');
      expect(JSON.stringify(lines)).not.toContain('447700900123');
    });
  }

  test('requireAdminSession fails closed the same way', async () => {
    const ports = recordingPorts([], { status: () => Promise.reject(new Error('db down')) });
    const guards = createAdminGuards(ports);
    const app = createRouter().basePath('/admin/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    let reached = false;
    app.get('/me', guards.requireAdminSession(), (c) => {
      reached = true;
      return c.json(currentAdmin(c));
    });
    await expectProblem(await app.request('/admin/v1/me'), 503, 'dependency_unavailable');
    expect(reached).toBe(false);
  });

  test('an error after the guard is still an internal error: only the reads are caught', async () => {
    const guards = createAdminGuards(recordingPorts([]));
    const app = createRouter().basePath('/admin/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.get('/users', guards.requireAdmin('users.read'), () => {
      throw new Error('handler bug');
    });
    await expectProblem(await app.request('/admin/v1/users'), 500, 'internal');
  });

  test('a permission key is required to build the guard', () => {
    expect(() => createAdminGuards(denyAllAdminAuthPorts()).requireAdmin('')).toThrow();
  });
});

describe('currentAdmin', () => {
  test('on a route without the guard it raises 401 rather than returning nothing', async () => {
    await expectProblem(
      await appWith(denyAllAdminAuthPorts()).request('/admin/v1/unguarded'),
      401,
      'unauthenticated',
    );
  });
});

describe('requireAnyAdmin (MOD-16-API-01: privacy.requests or analytics.read)', () => {
  const appHolding = (held: string[], fresh = true) => {
    const calls: string[] = [];
    const ports = recordingPorts(calls, {
      permission: ({ permission }) =>
        Promise.resolve(
          held.includes(permission)
            ? { allow: true }
            : { allow: false, code: 'permission', details: { permission } },
        ),
      reauth: ({ permission }) =>
        Promise.resolve(
          fresh || permission === 'analytics.read'
            ? { allow: true }
            : { allow: false, code: 'reauth_required', details: { permission } },
        ),
    });
    const guards = createAdminGuards(ports);
    const app = createRouter().basePath('/admin/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.get('/either', requireAnyAdmin(guards, ['analytics.read', 'privacy.requests']), (c) =>
      c.json(currentAdmin(c)),
    );
    return { app, calls };
  };
  const cookie = { headers: { cookie: 'mm_admin=x' } };

  test('the first permission held lets the request through, with the principal', async () => {
    const analyst = appHolding(['analytics.read']);
    const res = await analyst.app.request('/admin/v1/either', cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(ADMIN);
    const officer = appHolding(['privacy.requests']);
    expect((await officer.app.request('/admin/v1/either', cookie)).status).toBe(200);
    // The second pipeline ran after the first refused at the permission step.
    expect(officer.calls.filter((c) => c === 'permission')).toHaveLength(2);
  });

  test("none held: the last permission's refusal; a step-up refusal is kept", async () => {
    const body = await expectProblem(
      await appHolding([]).app.request('/admin/v1/either', cookie),
      403,
      'permission',
    );
    expect(body.permission).toBe('privacy.requests');
    await expectProblem(
      await appHolding(['privacy.requests'], false).app.request('/admin/v1/either', cookie),
      403,
      'reauth_required',
    );
  });

  test('an outage is 503 at once: a failing check is never hidden behind a later refusal', async () => {
    const calls: string[] = [];
    const guards = createAdminGuards(
      recordingPorts(calls, { permission: () => Promise.reject(new Error('db down')) }),
    );
    const app = createRouter().basePath('/admin/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    let reached = false;
    app.get('/either', requireAnyAdmin(guards, ['analytics.read', 'privacy.requests']), (c) => {
      reached = true;
      return c.json(currentAdmin(c));
    });
    const spy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expectProblem(
        await app.request('/admin/v1/either', cookie),
        503,
        'dependency_unavailable',
      );
    } finally {
      spy.mockRestore();
    }
    expect(reached).toBe(false);
    // The second permission's pipeline never ran: one permission check, then the answer.
    expect(calls.filter((c) => c === 'permission')).toHaveLength(1);
  });

  test('scoped is passed to every permission’s pipeline; without it, none is scoped', async () => {
    for (const scoped of [true, undefined]) {
      const seen: boolean[] = [];
      const guards = createAdminGuards(
        recordingPorts([], {
          permission: (input) => {
            seen.push(input.scoped);
            return Promise.resolve({
              allow: false,
              code: 'permission',
              details: { permission: input.permission },
            });
          },
        }),
      );
      const app = createRouter().basePath('/admin/v1');
      app.use('*', requestContext(createLogger('error')));
      app.onError(errorHandler);
      app.get(
        '/either',
        requireAnyAdmin(
          guards,
          ['cases.read', 'support.tickets'],
          scoped === undefined ? undefined : { scoped },
        ),
        (c) => c.json(currentAdmin(c)),
      );
      const body = await expectProblem(
        await app.request('/admin/v1/either', cookie),
        403,
        'permission',
      );
      expect(body.permission).toBe('support.tickets');
      expect(seen).toEqual(scoped ? [true, true] : [false, false]);
    }
  });

  test('needs at least one permission', () => {
    expect(() => requireAnyAdmin(createAdminGuards(denyAllAdminAuthPorts()), [])).toThrow();
  });
});
