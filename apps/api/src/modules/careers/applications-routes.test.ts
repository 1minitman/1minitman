import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../../platform/auth/admin';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, problemResponse } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import { mountApplicationsAdminRoutes, type ApplicationsStore } from '.';

// The admin's applications routes (MOD-15-API-09 part a, P-0859; TRX-633; [ADM A29]; rule 20)
// over stub guards and a recording store: `applications.read` on the list and `applications.manage` on the edit and the CV, the reason as audit
// context, `If-Match` on an edit, a cursor that round-trips, and a CV download answered with
// `no-store`. The database side is careers.integration.test.ts's.

const ADMIN = '0190a000-0000-7000-8000-0000000000d1';
const JOB = '0190a000-0000-7000-8000-0000000000a1';
const APP = '0190a000-0000-7000-8000-0000000000b1';
const REASON = 'reviewing the shortlist';

const row = {
  id: APP,
  job_id: JOB,
  reference: 'J-100001',
  full_name: 'Ada Obi',
  email_masked: 'a***@example.test',
  current_location: null,
  right_to_work: null,
  status: 'received',
  consent_at: '2026-12-24T10:00:00.000Z',
  consent_future_roles: false,
  retention_until: null,
  created_at: '2026-12-24T10:00:00.000Z',
  cv_scan_status: 'clean',
  internal_notes: null,
  version: 'abc123',
};

describe('applications admin routes (P-0859)', () => {
  const guarded: string[] = [];
  const guards: AdminGuards = {
    requireAdmin: (permission) =>
      createMiddleware<AppEnv>(async (c, next) => {
        guarded.push(permission);
        if (c.req.header('x-test-deny') === permission) return problemResponse(c, 'permission');
        c.set('admin', { adminId: ADMIN, sessionId: 's' });
        await next();
      }),
    requireAdminSession: () => createMiddleware<AppEnv>((_c, next) => next()),
  };
  const recording = () => {
    const calls: unknown[][] = [];
    const store: ApplicationsStore = {
      list: (...args) => {
        calls.push(['list', ...args]);
        return Promise.resolve(
          args[0] === JOB
            ? { items: [row], next: { createdAt: '2026-12-24 10:00:00.123456+00', id: APP } }
            : null,
        );
      },
      patch: (...args) => (
        calls.push(['patch', ...args]),
        Promise.resolve({ ...row, status: 'reviewing' })
      ),
      openCv: (...args) => (
        calls.push(['openCv', ...args]),
        Promise.resolve({
          url: 'https://r2.example.test/cv',
          expiresAt: new Date('2027-01-01T00:00:00Z'),
        })
      ),
    };
    return { calls, store };
  };
  const appWith = (store?: ApplicationsStore) => {
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    const admin = createRouter().basePath('/admin/v1') as Router;
    mountApplicationsAdminRoutes(admin, {
      guards,
      idempotency: createMemoryIdempotencyStore(),
      ...(store ? { store } : {}),
    });
    app.route('/', admin);
    return app as unknown as Router;
  };
  const send = (
    app: Router,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  test('the list under applications.read, the edit and CV open under applications.manage; the reason reaches the store; a cursor round-trips', async () => {
    guarded.length = 0;
    const { calls, store } = recording();
    const app = appWith(store);
    const list = await send(app, 'GET', `/cms/careers/${JOB}/applications?status=received`);
    expect(list.status).toBe(200);
    const page = (await list.json()) as {
      items: unknown[];
      next_cursor: string;
      has_more: boolean;
    };
    expect(page).toMatchObject({ items: [row], has_more: true });
    const next = await send(
      app,
      'GET',
      `/cms/careers/${JOB}/applications?cursor=${page.next_cursor}`,
    );
    expect(next.status).toBe(200);
    expect(calls[1]).toEqual([
      'list',
      JOB,
      { limit: expect.any(Number), after: { createdAt: '2026-12-24 10:00:00.123456+00', id: APP } },
    ]);
    expect((await send(app, 'GET', `/cms/careers/${APP}/applications`)).status).toBe(404);
    expect(new Set(guarded)).toEqual(new Set(['applications.read']));
    guarded.length = 0;

    const edited = await send(
      app,
      'PATCH',
      `/cms/applications/${APP}`,
      { reason: REASON, status: 'reviewing' },
      { 'if-match': '"abc123"' },
    );
    expect(edited.status).toBe(200);
    expect(edited.headers.get('etag')).toBe('"abc123"');
    const patch = calls.find((c) => c[0] === 'patch')!;
    expect(patch.slice(2)).toEqual([APP, 'abc123', { status: 'reviewing' }]);
    expect((patch[1] as { reason: string }).reason).toBe(REASON);

    const opened = await send(app, 'POST', `/cms/applications/${APP}/cv`, { reason: REASON });
    expect(opened.status).toBe(200);
    expect(opened.headers.get('cache-control')).toBe('no-store');
    expect(await opened.json()).toEqual({
      url: 'https://r2.example.test/cv',
      expires_at: '2027-01-01T00:00:00.000Z',
    });
    expect(new Set(guarded)).toEqual(new Set(['applications.manage']));
  });

  test('applications.read alone: the list answers; the edit and the CV open are 403 and reach no store', async () => {
    const { calls, store } = recording();
    const app = appWith(store);
    const deny = { 'x-test-deny': 'applications.manage' };
    expect(
      (await send(app, 'GET', `/cms/careers/${JOB}/applications`, undefined, deny)).status,
    ).toBe(200);
    const edited = await send(
      app,
      'PATCH',
      `/cms/applications/${APP}`,
      { reason: REASON, status: 'reviewing' },
      { 'if-match': '"abc123"', ...deny },
    );
    expect(edited.status).toBe(403);
    const opened = await send(app, 'POST', `/cms/applications/${APP}/cv`, { reason: REASON }, deny);
    expect(opened.status).toBe(403);
    expect(calls.map((c) => c[0])).toEqual(['list']);
  });

  test('an edit needs If-Match and something to change; a CV open needs a reason; a forged cursor is 422; no store is 503', async () => {
    const { store } = recording();
    const app = appWith(store);
    expect(
      (await send(app, 'PATCH', `/cms/applications/${APP}`, { reason: REASON, status: 'offer' }))
        .status,
    ).toBe(428);
    expect(
      (
        await send(
          app,
          'PATCH',
          `/cms/applications/${APP}`,
          { reason: REASON },
          { 'if-match': '"x"' },
        )
      ).status,
    ).toBe(422);
    expect((await send(app, 'POST', `/cms/applications/${APP}/cv`, {})).status).toBe(422);
    expect(
      (await send(app, 'GET', `/cms/careers/${JOB}/applications?cursor=bm90LWEtY3Vyc29y`)).status,
    ).toBe(422);
    expect((await send(appWith(), 'GET', `/cms/careers/${JOB}/applications`)).status).toBe(503);
    expect(
      (
        await send(app, 'GET', `/cms/careers/${JOB}/applications`, undefined, {
          'x-test-deny': 'applications.read',
        })
      ).status,
    ).toBe(403);
  });
});
