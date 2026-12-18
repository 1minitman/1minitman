import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, problemResponse } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { createMemoryRateLimiter, type RateLimits } from '../../platform/rate-limit';
import type { RateLimitPolicy } from '../../platform/rate-limit/policies';
import { ProblemError } from '../../platform/errors';
import { mountSupportRoutes, SUPPORT_TICKET_PAGE, type SupportStore } from './index';
import { FEEDBACK_SEND_POLICY, SUPPORT_MESSAGES_POLICY } from './http/support-routes';

// MOD-14-API-02 (P-0544): the support routes over stub guards and a stub store (the definers, row
// security and the isolation per route are the integration test's).

const MEMBER = '0190a8a4-0000-7000-8000-000000000016';
const TICKET = '0190a8a4-0000-7000-8000-0000000000e5';
const guards: MemberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      if (!c.req.header('authorization')) return problemResponse(c, 'unauthenticated');
      c.set('member', { memberId: MEMBER, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>((_c, next) => next()),
};

const ticket = (n: number) => ({
  id: `0190a8a4-0000-7000-8000-${String(n).padStart(12, '0')}`,
  public_ref: `S-${n}`,
  channel: 'in_app_chat',
  status: 'pending_agent',
  topic_key: null,
  help_article_id: null,
  unread: 0,
  created_at: `2026-12-15T10:00:${String(59 - (n % 60)).padStart(2, '0')}.000000Z`,
  updated_at: '2026-12-15T10:00:00.000000Z',
  position: String(1_797_000_000_000_000 - n),
});
const message = {
  id: '0190a8a4-0000-7000-8000-0000000000f1',
  author_kind: 'member' as const,
  agent_display_name: null,
  body: 'Hello',
  quick_topic: null,
  created_at: '2026-12-15T10:00:00.000000Z',
  read_by_member_at: null,
  position: '1797000000000000',
};

const recording = (refuse?: string) => {
  const calls: unknown[][] = [];
  const fail = () => (refuse ? Promise.reject(new ProblemError(refuse as never)) : undefined);
  const store: SupportStore = {
    open: (...args) => {
      calls.push(['open', ...args]);
      return fail() ?? Promise.resolve({ ticket: ticket(1), message, reused: false });
    },
    tickets: (...args) => {
      calls.push(['tickets', ...args]);
      return Promise.resolve(
        Array.from({ length: SUPPORT_TICKET_PAGE + 1 }, (_, i) => ticket(i + 1)),
      );
    },
    messages: (...args) => {
      calls.push(['messages', ...args]);
      return fail() ?? Promise.resolve([message]);
    },
    reply: (...args) => {
      calls.push(['reply', ...args]);
      return fail() ?? Promise.resolve(message);
    },
    markRead: (...args) => {
      calls.push(['read', ...args]);
      return fail() ?? Promise.resolve();
    },
    feedback: (...args) => {
      calls.push(['feedback', ...args]);
      return fail() ?? Promise.resolve();
    },
  };
  return { store, calls };
};

/** The limiter with these policy rows (none: nothing is enforced, as before the owner seeds). */
const limits = (...keys: string[]): RateLimits => {
  const rows = new Map<string, RateLimitPolicy>(
    keys.map((key) => [
      key,
      {
        key,
        scope: 'account',
        maxRequests: 1,
        windowSeconds: 60,
        lockoutSeconds: null,
        algorithm: 'fixed_window',
        isActive: true,
      } as RateLimitPolicy,
    ]),
  );
  return {
    policies: { get: (key) => rows.get(key), reload: () => Promise.resolve(), loaded: true },
    limiter: createMemoryRateLimiter(),
  };
};

const appWith = (store?: SupportStore, rateLimits: RateLimits = limits()) => {
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  mountSupportRoutes(app, { guards, rateLimits, ...(store ? { store } : {}) });
  return app;
};
const AUTH = { authorization: 'Bearer t', 'Content-Type': 'application/json' };
const post = (
  app: ReturnType<typeof appWith>,
  path: string,
  body: unknown,
  headers: Record<string, string> = AUTH,
) => app.request(`/v1${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

describe('support routes', () => {
  test('open, reply, read and feedback pass the member and the client id; lists page by cursor', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    const cid = crypto.randomUUID();
    const opened = await post(app, '/support/tickets', {
      client_id: cid,
      body: '  I cannot pay ',
      topic_key: 'billing',
    });
    expect(opened.status).toBe(201);
    expect(calls[0]).toEqual([
      'open',
      MEMBER,
      { clientId: cid, body: 'I cannot pay', topicKey: 'billing' },
    ]);
    expect(
      (
        await post(app, `/support/tickets/${TICKET}/messages`, {
          client_id: cid,
          body: 'More',
          quick_topic: 'pay',
        })
      ).status,
    ).toBe(201);
    expect(calls.at(-1)).toEqual([
      'reply',
      MEMBER,
      TICKET,
      { clientId: cid, body: 'More', quickTopic: 'pay' },
    ]);
    expect(
      (await app.request(`/v1/support/tickets/${TICKET}/read`, { method: 'POST', headers: AUTH }))
        .status,
    ).toBe(204);
    expect(
      (await post(app, '/feedback', { client_id: cid, rating: 5, platform: 'ios' })).status,
    ).toBe(204);
    expect(calls.at(-1)).toEqual([
      'feedback',
      MEMBER,
      { clientId: cid, rating: 5, platform: 'ios' },
    ]);
    const list = (await (await app.request('/v1/support/tickets', { headers: AUTH })).json()) as {
      items: unknown[];
      next_cursor: string;
    };
    expect(list.items).toHaveLength(SUPPORT_TICKET_PAGE);
    expect(list.items[0]).not.toHaveProperty('position');
    await app.request(`/v1/support/tickets?cursor=${list.next_cursor}`, { headers: AUTH });
    expect(calls.at(-1)?.[2]).toEqual({
      at: ticket(SUPPORT_TICKET_PAGE).position,
      id: ticket(SUPPORT_TICKET_PAGE).id,
    });
    expect((await app.request('/v1/support/tickets?cursor=bad!', { headers: AUTH })).status).toBe(
      422,
    );
    expect(
      (await app.request(`/v1/support/tickets/${TICKET}/messages`, { headers: AUTH })).status,
    ).toBe(200);
  });

  test('refusals: no token, bad bodies, the store’s answers, no store', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    expect(
      (
        await post(
          app,
          '/support/tickets',
          { client_id: crypto.randomUUID(), body: 'x' },
          { 'Content-Type': 'application/json' },
        )
      ).status,
    ).toBe(401);
    for (const [path, body] of [
      ['/support/tickets', { body: 'no client id' }],
      ['/support/tickets', { client_id: crypto.randomUUID(), body: '   ' }],
      ['/support/tickets', { client_id: crypto.randomUUID(), body: 'x'.repeat(4001) }],
      ['/support/tickets', { client_id: crypto.randomUUID(), body: 'x', extra: 1 }],
      ['/feedback', { client_id: crypto.randomUUID(), rating: 6 }],
      ['/feedback', { client_id: crypto.randomUUID(), rating: 3, text: 'x'.repeat(501) }],
      [`/support/tickets/not-a-uuid/messages`, { client_id: crypto.randomUUID(), body: 'x' }],
    ] as const) {
      expect((await post(app, path, body)).status).toBe(422);
    }
    expect(calls).toEqual([]);
    for (const [code, status] of [
      ['not_found', 404],
      ['ticket_closed', 409],
      ['idempotency_key_reused', 409],
    ] as const) {
      const refusing = appWith(recording(code).store);
      expect(
        (
          await post(refusing, `/support/tickets/${TICKET}/messages`, {
            client_id: crypto.randomUUID(),
            body: 'x',
          })
        ).status,
      ).toBe(status);
    }
    const bare = appWith();
    expect((await bare.request('/v1/support/tickets', { headers: AUTH })).status).toBe(503);
    expect(
      (await post(bare, '/feedback', { client_id: crypto.randomUUID(), rating: 3 })).status,
    ).toBe(503);
  });

  test('rate limits: support.messages counts a new ticket and a reply per member, feedback.send feedback; reads are never counted (P-0684)', async () => {
    const { store } = recording();
    const app = appWith(store, limits(SUPPORT_MESSAGES_POLICY, FEEDBACK_SEND_POLICY));
    const message = () => ({ client_id: crypto.randomUUID(), body: 'Hello' });
    expect((await post(app, '/support/tickets', message())).status).toBe(201);
    const limited = await post(app, '/support/tickets', message());
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { type: string }).type).toContain('rate_limited');
    expect((await post(app, `/support/tickets/${ticket(1).id}/messages`, message())).status).toBe(
      429,
    );
    expect(
      (await post(app, '/feedback', { client_id: crypto.randomUUID(), rating: 3 })).status,
    ).toBe(204);
    expect(
      (await post(app, '/feedback', { client_id: crypto.randomUUID(), rating: 3 })).status,
    ).toBe(429);
    for (let i = 0; i < 3; i += 1) {
      expect((await app.request('/v1/support/tickets', { headers: AUTH })).status).toBe(200);
    }
  });
});
