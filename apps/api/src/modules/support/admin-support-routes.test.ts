import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../../platform/auth/admin';
import { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, problemResponse } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import { ADMIN_SUPPORT_PAGE, mountAdminSupportRoutes, type AdminSupportStore } from './index';

// MOD-14-API-03 (P-0546): the inbox routes over stub guards and a stub store (scope, audit rows and
// the database are the integration test's).

const ADMIN = '00000000-0000-7000-8000-0000000000a1';
const ID = '00000000-0000-7000-8000-0000000000e5';
/** The ticket's full path, so the contract freeze's scan reads each request (P-0603). */
const TICKET = `/admin/v1/support/tickets/${ID}`;
const guards: AdminGuards = {
  requireAdmin: (permission, options) =>
    createMiddleware<AppEnv>(async (c, next) => {
      // `x-test-deny`: the permissions the admin lacks, comma-separated.
      if ((c.req.header('x-test-deny') ?? '').split(',').includes(permission)) {
        return problemResponse(c, 'permission', { permission });
      }
      // As the real guard: a country-scoped admin holds the permission only on a route that
      // matches its target against the scopes itself (`{ scoped: true }`).
      if (c.req.header('x-test-country-admin') === '1' && options?.scoped !== true) {
        return problemResponse(c, 'permission');
      }
      c.set('admin', { adminId: ADMIN, sessionId: 's' });
      await next();
    }),
  requireAdminSession: () => createMiddleware<AppEnv>((_c, next) => next()),
};

const ticket = (n: number) => ({
  id: `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  public_ref: `S-${n}`,
  member_id: null,
  contact_email_masked: null,
  channel: 'in_app_chat',
  status: 'pending_agent',
  priority: 3,
  topic_key: null,
  subject: null,
  assigned_admin_id: null,
  merged_into_id: null,
  last_member_message_at: null,
  reply_due_at: null,
  first_response_at: null,
  solved_at: null,
  created_at: '2026-12-15T10:00:00.000000Z',
  updated_at: '2026-12-15T10:00:00.000000Z',
});
const message = {
  id: '00000000-0000-7000-8000-0000000000f1',
  author_kind: 'agent' as const,
  author_admin_id: ADMIN,
  agent_display_name: 'Tobi',
  body: 'Hi',
  quick_topic: null,
  is_internal_note: false,
  read_by_member_at: null,
  created_at: '2026-12-15T10:00:00.000000Z',
};

const recording = () => {
  const calls: unknown[][] = [];
  const store: AdminSupportStore = {
    queue: (...args) => {
      calls.push(['queue', ...args]);
      return Promise.resolve(
        Array.from({ length: ADMIN_SUPPORT_PAGE + 1 }, (_, i) => ({
          ...ticket(i + 1),
          position: `3:${1_797_000_000_000_000 + i}`,
        })),
      );
    },
    detail: (actor, id) => {
      calls.push(['detail', actor, id]);
      return Promise.resolve(
        id === ID
          ? {
              ticket: ticket(1),
              member: { member_nickname: 'Ada', member_locale: 'pcm' },
              messages: [message],
              version: '17',
            }
          : null,
      );
    },
    reply: (...args) => {
      calls.push(['reply', ...args]);
      return Promise.resolve(message);
    },
    note: (...args) => {
      calls.push(['note', ...args]);
      return Promise.resolve({ ...message, is_internal_note: true });
    },
    patch: (...args) => {
      calls.push(['patch', ...args]);
      return Promise.resolve({ ticket: ticket(1), version: '18' });
    },
    merge: (...args) => {
      calls.push(['merge', ...args]);
      return Promise.resolve(ticket(2));
    },
    escalate: (...args) => {
      calls.push(['escalate', ...args]);
      return Promise.resolve({ case_ref: 'SE-301' });
    },
  };
  return { store, calls };
};

/** The permissions whose scopes the routes read, in order. */
const scoped: string[] = [];
const appWith = (store?: AdminSupportStore, withScopes = true, pageSize?: () => number) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  const admin = createRouter().basePath('/admin/v1') as Router;
  mountAdminSupportRoutes(admin, {
    guards,
    idempotency: createMemoryIdempotencyStore(),
    ...(pageSize ? { pageSize } : {}),
    ...(withScopes
      ? {
          scopesOf: (_adminId: string, permission: string) => {
            scoped.push(permission);
            return Promise.resolve(
              permission === 'cases.read'
                ? [{ kind: 'global' as const, value: null }]
                : [{ kind: 'country' as const, value: 'NG' }],
            );
          },
        }
      : {}),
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
  app.request(path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('admin support routes', () => {
  test('the queue page is support.admin_page_size, read per request (P-1007)', async () => {
    const { store, calls } = recording();
    let size = 4;
    const app = appWith(store, true, () => size);
    const first = (await (await app.request('/admin/v1/support/tickets')).json()) as {
      items: unknown[];
      next_cursor: string | null;
    };
    size = 9;
    const second = (await (await app.request('/admin/v1/support/tickets')).json()) as {
      items: unknown[];
    };
    expect([first.items.length, first.next_cursor !== null, second.items.length]).toEqual([
      4,
      true,
      9,
    ]);
    expect(calls.filter((call) => call[0] === 'queue').map((call) => call.at(-1))).toEqual([4, 9]);
  });

  test('queue and detail: scopes passed, a page with its cursor, the ETag', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    const res = await app.request(
      '/admin/v1/support/tickets?status=pending_agent&assigned=me&priority=3',
    );
    const page = (await res.json()) as { items: { id: string }[]; next_cursor: string };
    expect(page.items).toHaveLength(ADMIN_SUPPORT_PAGE);
    expect(page.items[0]).not.toHaveProperty('position');
    expect(calls[0]).toEqual([
      'queue',
      {
        adminId: ADMIN,
        scopes: [{ kind: 'country', value: 'NG' }],
        caseScopes: [{ kind: 'global', value: null }],
      },
      { status: 'pending_agent', assigned: 'me', priority: 3 },
      ADMIN_SUPPORT_PAGE,
    ]);
    await app.request(`/admin/v1/support/tickets?cursor=${page.next_cursor}`);
    expect(calls[1]?.[2]).toEqual({
      after: {
        priority: 3,
        at: String(1_797_000_000_000_000 + ADMIN_SUPPORT_PAGE - 1),
        id: page.items.at(-1)!.id,
      },
    });
    expect((await app.request('/admin/v1/support/tickets?cursor=nope!')).status).toBe(422);
    const detail = await app.request(`/admin/v1/support/tickets/${ID}`);
    expect(detail.status).toBe(200);
    expect(detail.headers.get('etag')).toBe('"17"');
    // P-0761: the member's nickname and locale beside the ticket, for a reply macro.
    expect(await detail.json()).toMatchObject({ member_nickname: 'Ada', member_locale: 'pcm' });
    expect((await app.request(`/admin/v1/support/tickets/${crypto.randomUUID()}`)).status).toBe(
      404,
    );
  });

  test('writes: reply, note, patch with If-Match, merge, escalate', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    expect((await send(app, 'POST', `${TICKET}/messages`, { body: ' Hello ' })).status).toBe(201);
    expect(calls.at(-1)?.slice(2)).toEqual([ID, 'Hello']);
    expect(
      (calls.at(-1)?.[1] as { context: { permissionKey: string } }).context.permissionKey,
    ).toBe('support.tickets');
    expect((await send(app, 'POST', `${TICKET}/notes`, { body: 'Note' })).status).toBe(201);
    // The full path, so the contract freeze (MOD-19-QA-01b) sees the PATCH requested.
    const unconditional = await app.request(`/admin/v1/support/tickets/${ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ priority: 5 }),
    });
    expect(unconditional.status).toBe(428);
    const patched = await send(
      app,
      'PATCH',
      `${TICKET}`,
      { priority: 5, assigned_admin_id: null },
      { 'If-Match': '"17"' },
    );
    expect(patched.status).toBe(200);
    expect(patched.headers.get('etag')).toBe('"18"');
    expect(calls.at(-1)?.slice(2)).toEqual([ID, '17', { priority: 5, assigned_admin_id: null }]);
    expect((await send(app, 'PATCH', `${TICKET}`, {}, { 'If-Match': '"17"' })).status).toBe(422);
    expect((await send(app, 'POST', `${TICKET}/merge`, { target_id: ID })).status).toBe(200);
    expect((await send(app, 'POST', `${TICKET}/escalate`)).status).toBe(201);
    for (const [path, body] of [
      [`${TICKET}/messages`, { body: '' }],
      [`${TICKET}/messages`, { body: 'x'.repeat(4001) }],
      [`${TICKET}/merge`, { target_id: 'nope' }],
    ] as const) {
      expect((await send(app, 'POST', path, body)).status).toBe(422);
    }
    expect(
      (
        await send(
          app,
          'POST',
          `${TICKET}/messages`,
          { body: 'x' },
          { 'x-test-deny': 'cases.read,support.tickets' },
        )
      ).status,
    ).toBe(403);
  });

  test('every route reads support.tickets and cases.read; the store gets both, the write actor too', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    scoped.length = 0;
    await app.request(`/admin/v1/support/tickets/${ID}`);
    expect([...scoped].sort()).toEqual(['cases.read', 'support.tickets']);
    expect((await send(app, 'POST', `${TICKET}/notes`, { body: 'Note' })).status).toBe(201);
    expect(calls.at(-1)?.[1]).toMatchObject({
      adminId: ADMIN,
      scopes: [{ kind: 'country', value: 'NG' }],
      caseScopes: [{ kind: 'global', value: null }],
      context: { permissionKey: 'support.tickets' },
    });
  });

  test('the gate: support.tickets or cases.read lets every route through; neither is 403 naming support.tickets', async () => {
    const { store } = recording();
    const app = appWith(store);
    const routes = (headers: Record<string, string>) => [
      app.request('/admin/v1/support/tickets', { headers }),
      app.request(`/admin/v1/support/tickets/${ID}`, { headers }),
      send(app, 'POST', `${TICKET}/messages`, { body: 'Hi' }, headers),
      send(app, 'POST', `${TICKET}/notes`, { body: 'Note' }, headers),
      send(app, 'PATCH', `${TICKET}`, { priority: 4 }, { ...headers, 'If-Match': '"17"' }),
      send(app, 'POST', `${TICKET}/merge`, { target_id: ID }, headers),
      send(app, 'POST', `${TICKET}/escalate`, undefined, headers),
    ];
    const statuses = async (headers: Record<string, string>) =>
      (await Promise.all(routes(headers))).map((res) => res.status);
    const ok = [200, 200, 201, 201, 200, 200, 201];
    // Trust and safety (no support.tickets), a support agent (no cases.read), both: let through;
    // a country-scoped one too (the gate is scoped for each permission).
    expect(await statuses({ 'x-test-deny': 'support.tickets' })).toEqual(ok);
    expect(await statuses({ 'x-test-deny': 'cases.read' })).toEqual(ok);
    expect(await statuses({})).toEqual(ok);
    expect(
      await statuses({ 'x-test-deny': 'support.tickets', 'x-test-country-admin': '1' }),
    ).toEqual(ok);
    // Neither: the refusal of today, 403 `permission` naming support.tickets, on every route.
    for (const res of await Promise.all(routes({ 'x-test-deny': 'cases.read,support.tickets' }))) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        reason: 'permission',
        permission: 'support.tickets',
      });
    }
  });

  test('the audit context names a permission the admin holds: cases.read for trust and safety alone', async () => {
    const { store, calls } = recording();
    const contextOf = async (scopes: { kind: 'country'; value: string }[]) => {
      const app = createRouter();
      app.use('*', requestContext(createLogger('error')));
      app.onError(errorHandler);
      const admin = createRouter().basePath('/admin/v1') as Router;
      mountAdminSupportRoutes(admin, {
        guards,
        idempotency: createMemoryIdempotencyStore(),
        scopesOf: (_id, permission) =>
          Promise.resolve(
            permission === 'support.tickets' ? scopes : [{ kind: 'global', value: null }],
          ),
        store,
      });
      app.route('/', admin);
      await send(app as unknown as Router, 'POST', `${TICKET}/notes`, { body: 'Note' });
      return (calls.at(-1)?.[1] as { context: { permissionKey: string } }).context.permissionKey;
    };
    expect(await contextOf([])).toBe('cases.read');
    expect(await contextOf([{ kind: 'country', value: 'NG' }])).toBe('support.tickets');
  });

  test('a safety ticket the store hides answers 404 on detail, as a missing one', async () => {
    const { store } = recording();
    const app = appWith({ ...store, detail: () => Promise.resolve(null) });
    const hidden = await app.request(`/admin/v1/support/tickets/${ID}`);
    const missing = await app.request(`/admin/v1/support/tickets/${crypto.randomUUID()}`);
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    const strip = (body: unknown) => {
      const { instance: _i, request_id: _r, ...rest } = body as Record<string, unknown>;
      return rest;
    };
    expect(strip(await hidden.json())).toEqual(strip(await missing.json()));
  });

  test('without a store every route answers 503', async () => {
    const app = appWith();
    expect((await app.request('/admin/v1/support/tickets')).status).toBe(503);
    expect((await send(app, 'POST', `${TICKET}/escalate`)).status).toBe(503);
  });

  test('a store without its scope reader answers 503 too', async () => {
    const { store, calls } = recording();
    const app = appWith(store, false);
    expect((await app.request('/admin/v1/support/tickets')).status).toBe(503);
    expect(calls).toEqual([]);
  });

  test('a replayed write with the same Idempotency-Key answers the first result and runs once', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    const key = { 'Idempotency-Key': crypto.randomUUID() };
    const first = await send(app, 'POST', `${TICKET}/messages`, { body: 'Hello' }, key);
    const again = await send(app, 'POST', `${TICKET}/messages`, { body: 'Hello' }, key);
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(await again.json()).toEqual(await first.json());
    expect(calls.filter((call) => call[0] === 'reply')).toHaveLength(1);
  });

  // P-0994 (TRX-769): the ticket edit takes an Idempotency-Key as well as If-Match.
  test('PATCH without a key is 400 idempotency_key_required and changes nothing', async () => {
    const { store, calls } = recording();
    const res = await appWith(store).request(TICKET, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"17"' },
      body: JSON.stringify({ priority: 4 }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { reason: string }).reason).toBe('idempotency_key_required');
    expect(calls.filter((call) => call[0] === 'patch')).toEqual([]);
  });

  test('PATCH replayed with the same key and the old If-Match gets the first answer, not 412', async () => {
    const { store } = recording();
    let version = '17';
    const app = appWith({
      ...store,
      patch: (_actor, _id, expected) => {
        if (expected !== version) return Promise.reject(new ProblemError('precondition_failed'));
        version = '18';
        return Promise.resolve({ ticket: ticket(1), version });
      },
    });
    const key = { 'Idempotency-Key': crypto.randomUUID(), 'If-Match': '"17"' };
    const first = await send(app, 'PATCH', TICKET, { priority: 4 }, key);
    expect(first.status).toBe(200);
    expect((await send(app, 'PATCH', TICKET, { priority: 4 }, { 'If-Match': '"17"' })).status).toBe(
      412,
    );
    const again = await send(app, 'PATCH', TICKET, { priority: 4 }, key);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(await first.json());
  });

  test('the last page of the queue has no next cursor', async () => {
    const { store } = recording();
    const app = appWith({
      ...store,
      queue: () => Promise.resolve([{ ...ticket(1), position: '3:1797000000000000' }]),
    });
    const page = (await (await app.request('/admin/v1/support/tickets')).json()) as {
      items: unknown[];
      next_cursor: string | null;
    };
    expect(page).toMatchObject({ next_cursor: null });
    expect(page.items).toHaveLength(1);
  });

  test('a country-scoped agent reaches every inbox route: the guard is scoped, the store filters', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    const country = { 'x-test-country-admin': '1' };
    expect((await app.request('/admin/v1/support/tickets', { headers: country })).status).toBe(200);
    expect(
      (await app.request(`/admin/v1/support/tickets/${ID}`, { headers: country })).status,
    ).toBe(200);
    expect((await send(app, 'POST', `${TICKET}/messages`, { body: 'Hi' }, country)).status).toBe(
      201,
    );
    expect((await send(app, 'POST', `${TICKET}/notes`, { body: 'Note' }, country)).status).toBe(
      201,
    );
    expect(
      (await send(app, 'PATCH', `${TICKET}`, { priority: 4 }, { ...country, 'If-Match': '"17"' }))
        .status,
    ).toBe(200);
    expect((await send(app, 'POST', `${TICKET}/merge`, { target_id: ID }, country)).status).toBe(
      200,
    );
    expect((await send(app, 'POST', `${TICKET}/escalate`, undefined, country)).status).toBe(201);
    // The store got the country scope to filter by.
    expect(calls[0]).toEqual([
      'queue',
      {
        adminId: ADMIN,
        scopes: [{ kind: 'country', value: 'NG' }],
        caseScopes: [{ kind: 'global', value: null }],
      },
      {},
      ADMIN_SUPPORT_PAGE,
    ]);
  });
});
