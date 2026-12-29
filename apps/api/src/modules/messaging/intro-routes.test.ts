import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import { createPolicyStore, staticPolicySource } from '../../platform/rate-limit';
import { createMemoryRateLimiter } from '../../platform/rate-limit/rate-limiter';
import { mountIntroRoutes, requestLanguage } from './http/intro-routes';
import type { IntroService } from './infrastructure/intro-store';

// The intro routes wired to their service (MOD-08-API-03, P-0446): the signed-in member, the path
// id, the validated body, the request language, the message rate limit and 503 without a service.

const MEMBER = '0190a8a4-0000-7000-8000-000000000001';
const SESSION = '0190a8a4-0000-7000-8000-0000000000aa';
const guards: MemberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('member', { memberId: MEMBER, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
};

/** The last router's policy store, loaded by the rate-limit test. */
let policies: ReturnType<typeof createPolicyStore>;

const appWith = (intros?: IntroService, maxMessages = 30) => {
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  mountIntroRoutes(app, {
    guards,
    idempotency: createMemoryIdempotencyStore(),
    rateLimits: {
      policies: (policies = createPolicyStore(
        staticPolicySource([
          {
            key: 'messages.user',
            scope: 'account',
            maxRequests: maxMessages,
            windowSeconds: 60,
            lockoutSeconds: null,
            algorithm: 'sliding_window',
            isActive: true,
          },
          {
            key: 'chat.actions',
            scope: 'account',
            maxRequests: maxMessages,
            windowSeconds: 60,
            lockoutSeconds: null,
            algorithm: 'sliding_window',
            isActive: true,
          },
        ]),
      )),
      limiter: createMemoryRateLimiter(),
    },
    ...(intros ? { intros } : {}),
  });
  return app;
};

const session = {
  id: SESSION,
  match_id: SESSION,
  status: 'waiting',
  my_opened_at: null,
  other_opened_at: null,
  started_at: null,
  ends_at: null,
  duration_s: 60,
  untimed: false,
  expires_at: '2027-03-02T12:00:00.000Z',
  decide_by: null,
  outcome: null,
  messages: [],
};
const message = {
  id: SESSION,
  intro_session_id: SESSION,
  sender_id: MEMBER,
  kind: 'text' as const,
  body: 'Hi',
  media_id: null,
  duration_ms: null,
  url: null,
  url_expires_at: null,
  created_at: '2027-03-01T12:00:00.000Z',
};

describe('the intro routes', () => {
  test('open and message ask the service for the member, the session, the body and the language', async () => {
    const calls: unknown[] = [];
    const intros: IntroService = {
      open: (member, id) => {
        calls.push(['open', member, id]);
        return Promise.resolve(session);
      },
      message: (member, id, input, locale) => {
        calls.push(['message', member, id, input, locale]);
        return Promise.resolve(message);
      },
      decide: (member, id, decision) => {
        calls.push(['decide', member, id, decision]);
        return Promise.resolve({ outcome: 'waiting' });
      },
      skip: (member, id) => {
        calls.push(['skip', member, id]);
        return Promise.resolve({ outcome: 'skipped_to_chat', conversation_id: SESSION });
      },
    };
    const app = appWith(intros);
    const opened = await app.request(`/v1/intros/${SESSION}/open`, { method: 'POST' });
    expect(opened.status).toBe(200);
    const sent = await app.request(`/v1/intros/${SESSION}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-language': 'fr-FR,fr;q=0.9' },
      body: JSON.stringify({ kind: 'text', body: 'Hi' }),
    });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ kind: 'text', body: 'Hi' });
    const decided = await app.request(`/v1/intros/${SESSION}/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'keep' }),
    });
    expect(await decided.json()).toEqual({ outcome: 'waiting' });
    const skipped = await app.request(`/v1/intros/${SESSION}/skip`, { method: 'POST' });
    expect(await skipped.json()).toEqual({ outcome: 'skipped_to_chat', conversation_id: SESSION });
    expect(calls).toEqual([
      ['open', MEMBER, SESSION],
      ['message', MEMBER, SESSION, { kind: 'text', body: 'Hi' }, 'fr'],
      ['decide', MEMBER, SESSION, 'keep'],
      ['skip', MEMBER, SESSION],
    ]);
    // An empty body or an unknown kind never reaches the service.
    for (const body of [{ kind: 'text', body: '' }, { kind: 'gif' }]) {
      const res = await app.request(`/v1/intros/${SESSION}/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(422);
    }
    expect(calls).toHaveLength(4);
  });

  test('the message route is rate limited per member (messages.user)', async () => {
    const intros: IntroService = {
      open: () => Promise.resolve(session),
      message: () => Promise.resolve(message),
      decide: () => Promise.resolve({ outcome: 'waiting' }),
      skip: () => Promise.reject(new Error('not called')),
    };
    const app = appWith(intros, 1);
    await policies.reload();
    const send = () =>
      app.request(`/v1/intros/${SESSION}/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'text', body: 'Hi' }),
      });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(429);
  });

  test('TRX-267: open is rate limited per member (chat.actions), 429 with Retry-After', async () => {
    const intros: IntroService = {
      open: () => Promise.resolve(session),
      message: () => Promise.resolve(message),
      decide: () => Promise.reject(new Error('not called')),
      skip: () => Promise.reject(new Error('not called')),
    };
    const app = appWith(intros, 1);
    await policies.reload();
    const open = () => app.request(`/v1/intros/${SESSION}/open`, { method: 'POST' });
    expect((await open()).status).toBe(200);
    const refused = await open();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  test('P-1172: message, decision and skip take an optional Idempotency-Key; a keyed retry gets the first answer', async () => {
    let sent = 0;
    let decisions = 0;
    let skips = 0;
    const intros: IntroService = {
      open: () => Promise.resolve(session),
      // As the store: one message per member per intro, then 409 `already_sent`.
      message: () =>
        sent++ === 0 ? Promise.resolve(message) : Promise.reject(new ProblemError('already_sent')),
      decide: () => {
        decisions += 1;
        return Promise.resolve({ outcome: 'waiting' });
      },
      skip: () =>
        skips++ === 0
          ? Promise.resolve({ outcome: 'skipped_to_chat', conversation_id: SESSION })
          : Promise.reject(new ProblemError('already_decided')),
    };
    // Two messages a minute: a replay must not use up the second.
    const app = appWith(intros, 2);
    await policies.reload();
    const post = (path: string, key?: string, body?: unknown) =>
      app.request(`/v1/intros/${SESSION}/${path}`, {
        method: 'POST',
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(key ? { 'idempotency-key': key } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const hi = { kind: 'text', body: 'Hi' };

    const key = crypto.randomUUID();
    const first = await post('message', key, hi);
    expect(first.status).toBe(200);
    const again = await post('message', key, hi);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(await first.json());
    expect(sent).toBe(1);
    // The same key with another body is refused, never replayed.
    const reused = await post('message', key, { kind: 'text', body: 'Hello' });
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ reason: 'idempotency_key_reused' });
    // With no key a repeat is refused as before; the replay above did not count against the limit.
    const bare = await post('message', undefined, hi);
    expect(bare.status).toBe(409);
    expect(await bare.json()).toMatchObject({ reason: 'already_sent' });

    const decision = crypto.randomUUID();
    expect((await post('decision', decision, { decision: 'keep' })).status).toBe(200);
    expect((await post('decision', decision, { decision: 'keep' })).status).toBe(200);
    expect(decisions).toBe(1);

    const skip = crypto.randomUUID();
    expect((await post('skip', skip)).status).toBe(200);
    const skipAgain = await post('skip', skip);
    expect(skipAgain.status).toBe(200);
    expect(await skipAgain.json()).toEqual({
      outcome: 'skipped_to_chat',
      conversation_id: SESSION,
    });
    expect(skips).toBe(1);
    expect((await post('skip')).status).toBe(409);
  });

  test('P-1172: the guard comes before the key, so a refused member never spends it', async () => {
    const refusing: MemberGuards = {
      ...guards,
      requireMember: () =>
        createMiddleware<AppEnv>(() => Promise.reject(new ProblemError('unauthenticated'))),
    };
    const memory = createMemoryIdempotencyStore();
    const claimed: string[] = [];
    const store = {
      ...memory,
      begin: (...args: Parameters<typeof memory.begin>) => {
        claimed.push(args[0]);
        return memory.begin(...args);
      },
    };
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    mountIntroRoutes(app, {
      guards: refusing,
      idempotency: store,
      rateLimits: {
        policies: createPolicyStore(staticPolicySource([])),
        limiter: createMemoryRateLimiter(),
      },
    });
    const key = crypto.randomUUID();
    const res = await app.request(`/v1/intros/${SESSION}/skip`, {
      method: 'POST',
      headers: { 'idempotency-key': key },
    });
    expect(res.status).toBe(401);
    expect(claimed).toEqual([]);
  });

  test('without a service both routes answer 503', async () => {
    const app = appWith();
    expect((await app.request(`/v1/intros/${SESSION}/open`, { method: 'POST' })).status).toBe(503);
    const res = await app.request(`/v1/intros/${SESSION}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'text', body: 'Hi' }),
    });
    expect(res.status).toBe(503);
  });

  test('the request language: the first tag’s primary subtag, else English', () => {
    expect(requestLanguage('fr-FR,fr;q=0.9,en;q=0.8')).toBe('fr');
    expect(requestLanguage('PCM')).toBe('pcm');
    expect(requestLanguage('en;q=0.5')).toBe('en');
    expect(requestLanguage('')).toBe('en');
    expect(requestLanguage(undefined)).toBe('en');
  });
});
