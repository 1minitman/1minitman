import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, problemResponse } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { HELP_PAGE_SIZE, mountHelpRoutes, type HelpStore } from './index';

// MOD-14-API-01 (P-0540): the help routes over a stub store and stub member guards (the store, the
// live revisions and the vote function are the integration test's). The vote checks a token when
// one is sent, and keys a visitor by the hash of `visit_id` only.

const MEMBER = '0190a8a4-0000-7000-8000-000000000016';
const guards: MemberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      if (c.req.header('authorization') !== 'Bearer good') {
        return problemResponse(c, 'unauthenticated');
      }
      c.set('member', { memberId: MEMBER, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>((_c, next) => next()),
};

const summary = (n: number) => ({
  id: `0190a8a4-0000-7000-8000-${String(n).padStart(12, '0')}`,
  slug: `article-${String(n).padStart(3, '0')}`,
  locale: 'en' as const,
  fallback: false,
  category_key: 'billing',
  title: `Article ${n}`,
  summary: null,
  is_popular: false,
  last_reviewed_at: null,
});

const recording = (rows = 3) => {
  const calls: unknown[][] = [];
  const store: HelpStore = {
    categories: () =>
      Promise.resolve([
        { key: 'billing', title_key: 'help.billing', icon: 'card', deep_link: null },
      ]),
    list: (filter, limit) => {
      calls.push(['list', filter, limit]);
      return Promise.resolve(Array.from({ length: rows }, (_, i) => summary(i + 1)));
    },
    get: (slug, locale) => {
      calls.push(['get', slug, locale]);
      if (slug !== 'article-001') return Promise.resolve(null);
      return Promise.resolve({
        ...summary(1),
        steps: [],
        body_md: null,
        cta_label_key: null,
        cta_deep_link: null,
        related: [],
        applies_to_plans: [],
        platforms: ['all'],
      });
    },
    vote: (voter, slug, locale, answer) => {
      calls.push(['vote', voter, slug, locale, answer]);
      return Promise.resolve(slug === 'article-001');
    },
  };
  return { store, calls };
};

const appWith = (store?: HelpStore) => {
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  mountHelpRoutes(app, { guards, ...(store ? { store } : {}) });
  return app;
};

const vote = (
  app: ReturnType<typeof appWith>,
  slug: string,
  body: unknown,
  headers: Record<string, string> = {},
  query = '',
) =>
  app.request(`/v1/help/articles/${slug}/vote${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('help routes', () => {
  test('the page size is help.page_size, read per request (P-1007)', async () => {
    const { store, calls } = recording(10);
    let size = 4;
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    mountHelpRoutes(app, { guards, store, pageSize: () => size });
    const first = (await (await app.request('/v1/help/articles?locale=en')).json()) as {
      items: unknown[];
      next_cursor: string | null;
    };
    size = 9;
    const second = (await (await app.request('/v1/help/articles?locale=en')).json()) as {
      items: unknown[];
    };
    expect([first.items.length, first.next_cursor !== null, second.items.length]).toEqual([
      4,
      true,
      9,
    ]);
    expect(calls.map((call) => call[2])).toEqual([4, 9]);
  });

  test('reads: categories, a page with its cursor, an article or 404', async () => {
    const { store, calls } = recording(HELP_PAGE_SIZE + 1);
    const app = appWith(store);
    expect(await (await app.request('/v1/help/categories')).json()).toEqual({
      items: [{ key: 'billing', title_key: 'help.billing', icon: 'card', deep_link: null }],
    });
    const first = await app.request(
      '/v1/help/articles?q=%20pay%20%20card%20&category=billing&popular=true&locale=fr',
    );
    expect(first.status).toBe(200);
    const page = (await first.json()) as { items: { slug: string }[]; next_cursor: string | null };
    expect(page.items).toHaveLength(HELP_PAGE_SIZE);
    expect(page.items[0]).not.toHaveProperty('id');
    expect(calls[0]).toEqual([
      'list',
      { locale: 'fr', words: ['pay', 'card'], categoryKey: 'billing', popular: true },
      HELP_PAGE_SIZE,
    ]);
    expect(page.next_cursor).toEqual(expect.any(String));
    await app.request(`/v1/help/articles?cursor=${page.next_cursor}`);
    expect(calls[1]).toMatchObject([
      'list',
      { locale: 'en', words: [], after: { slug: page.items.at(-1)!.slug } },
      HELP_PAGE_SIZE,
    ]);
    expect((await app.request('/v1/help/articles?cursor=nope!')).status).toBe(422);
    expect((await app.request('/v1/help/articles?locale=de')).status).toBe(422);
    const short = recording(2);
    const last = (await (await appWith(short.store).request('/v1/help/articles')).json()) as {
      next_cursor: string | null;
    };
    expect(last.next_cursor).toBeNull();
    const one = await app.request('/v1/help/articles/article-001?locale=pcm');
    expect(one.status).toBe(200);
    // P-1215 (TRX-989): the article's id, for the ticket H1A opens from it.
    expect(((await one.json()) as { id: string }).id).toBe(summary(1).id);
    expect(calls.at(-1)).toEqual(['get', 'article-001', 'pcm']);
    expect((await app.request('/v1/help/articles/article-404')).status).toBe(404);
    expect((await app.request('/v1/help/articles/NOT_A_SLUG')).status).toBe(422);
  });

  test('vote: a member by token, a visitor by the hash of visit_id; a bad token or no visit_id refused', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    expect(
      (await vote(app, 'article-001', { helpful: true }, { authorization: 'Bearer good' })).status,
    ).toBe(204);
    expect(calls.at(-1)).toEqual([
      'vote',
      { memberId: MEMBER },
      'article-001',
      'en',
      { helpful: true, openedChat: false },
    ]);
    const visit = 'visit-abcdefghijklmnop';
    expect(
      (
        await vote(
          app,
          'article-001',
          { helpful: false, opened_chat: true, visit_id: visit },
          {},
          '?locale=fr',
        )
      ).status,
    ).toBe(204);
    const [, voter, , locale, answer] = calls.at(-1)!;
    expect(locale).toBe('fr');
    expect(answer).toEqual({ helpful: false, openedChat: true });
    expect(
      Buffer.from((voter as { visitHash: Uint8Array }).visitHash).equals(
        createHash('sha256').update(visit).digest(),
      ),
    ).toBe(true);
    expect(JSON.stringify(voter)).not.toContain(visit);
    const before = calls.length;
    expect(
      (await vote(app, 'article-001', { helpful: true }, { authorization: 'Bearer bad' })).status,
    ).toBe(401);
    expect((await vote(app, 'article-001', { helpful: true })).status).toBe(422);
    for (const body of [
      {},
      { helpful: 'yes', visit_id: visit },
      { helpful: true, visit_id: 'short' },
      { helpful: true, visit_id: visit, extra: 1 },
    ]) {
      expect((await vote(app, 'article-001', body)).status).toBe(422);
    }
    expect(calls.length).toBe(before);
    expect((await vote(app, 'article-404', { helpful: true, visit_id: visit })).status).toBe(404);
  });

  test('without a store every route answers 503', async () => {
    const app = appWith();
    expect((await app.request('/v1/help/categories')).status).toBe(503);
    expect((await app.request('/v1/help/articles')).status).toBe(503);
    expect(
      (await vote(app, 'article-001', { helpful: true, visit_id: 'visit-abcdefghijklmnop' }))
        .status,
    ).toBe(503);
  });
});
