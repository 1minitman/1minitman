import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import type { AppEnv } from '../../platform/http/context';
import { mountBadgeRoutes } from './http/badge-routes';
import type { BadgeApplicationView } from './infrastructure/application-store';
import type { BadgeStore } from './infrastructure/badge-store';
import type { SubmissionStore } from './infrastructure/submission-store';

// The B0 and B7 routes wired to their store (MOD-06-API-02, P-0410): the signed-in member, the
// validated body, and 503 without a store. Submit, status and fix (MOD-06-API-05, P-0415): the
// member, `Idempotency-Key` required and replayed, 503 without a store.

const MEMBER = '0190a8a4-0000-7000-8000-000000000001';
const guards: MemberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('member', { memberId: MEMBER, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
};

const appWith = (badge?: BadgeStore, submission?: SubmissionStore) => {
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  mountBadgeRoutes(app, {
    guards,
    idempotency: createMemoryIdempotencyStore(),
    ...(badge ? { badge } : {}),
    ...(submission ? { submission } : {}),
  });
  return app;
};

describe('the badge routes', () => {
  test('each route asks the store for the signed-in member, with the validated body', async () => {
    const calls: unknown[] = [];
    const badge = {
      overview: (id: string) => {
        calls.push(['overview', id]);
        return Promise.resolve({ application: null, price: null, pending_action: null });
      },
      putVibes: (id: string, input: unknown) => {
        calls.push(['putVibes', id, input]);
        return Promise.resolve({ vibe_tag_ids: [1, 2, 3], application: null });
      },
      vibeSuggestions: (id: string) => {
        calls.push(['suggestions', id]);
        return Promise.resolve({ vibe_tag_ids: [4] });
      },
    } as unknown as BadgeStore;
    const app = appWith(badge);
    expect((await app.request('/v1/badge')).status).toBe(200);
    const put = await app.request('/v1/me/vibes', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vibe_tag_ids: [1, 2, 3] }),
    });
    expect(await put.json()).toEqual({ vibe_tag_ids: [1, 2, 3], application: null });
    expect(await (await app.request('/v1/me/vibes/suggestions')).json()).toEqual({
      vibe_tag_ids: [4],
    });
    expect(calls).toEqual([
      ['overview', MEMBER],
      ['putVibes', MEMBER, { vibe_tag_ids: [1, 2, 3] }],
      ['suggestions', MEMBER],
    ]);
    // Two tags, or one tag twice, never reach the store.
    for (const vibe_tag_ids of [
      [1, 2],
      [1, 1, 2],
    ]) {
      const res = await app.request('/v1/me/vibes', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vibe_tag_ids }),
      });
      expect(res.status).toBe(422);
    }
    expect(calls).toHaveLength(3);
  });

  test('without a store every route answers 503', async () => {
    const app = appWith();
    expect((await app.request('/v1/badge')).status).toBe(503);
    expect((await app.request('/v1/me/vibes/suggestions')).status).toBe(503);
    expect((await app.request('/v1/badge/status')).status).toBe(503);
    const key = { 'idempotency-key': crypto.randomUUID() };
    expect((await app.request('/v1/badge/submit', { method: 'POST', headers: key })).status).toBe(
      503,
    );
  });

  test('submit and fix need an Idempotency-Key and replay the first answer; status reads', async () => {
    const calls: string[] = [];
    const application: BadgeApplicationView = {
      id: 'a',
      status: 'submitted',
      steps_done: [],
      current_step: 'pay',
      trigger_surface: null,
      fix_step: null,
      submitted_at: null,
      sla_due_at: null,
    };
    const submission: SubmissionStore = {
      submit: (id) => {
        calls.push(`submit ${id}`);
        return Promise.resolve({ application });
      },
      fix: (id) => {
        calls.push(`fix ${id}`);
        return Promise.resolve({ application });
      },
      status: (id) => {
        calls.push(`status ${id}`);
        return Promise.resolve({
          status: 'submitted',
          fix_step: null,
          member_message_key: null,
          sla_hours: 24,
          refund: null,
          pending_action: null,
        });
      },
    };
    const app = appWith(undefined, submission);
    for (const path of ['/v1/badge/submit', '/v1/badge/fix']) {
      expect((await app.request(path, { method: 'POST' })).status).toBe(400);
      const headers = { 'idempotency-key': crypto.randomUUID() };
      const first = await app.request(path, { method: 'POST', headers });
      const again = await app.request(path, { method: 'POST', headers });
      expect(first.status).toBe(200);
      expect(await again.json()).toEqual(await first.json());
    }
    const status = await app.request('/v1/badge/status');
    expect(await status.json()).toMatchObject({ status: 'submitted', sla_hours: 24 });
    expect(calls).toEqual([`submit ${MEMBER}`, `fix ${MEMBER}`, `status ${MEMBER}`]);
  });
});
