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
import {
  ADMIN_HELP_PAGE,
  asProblem,
  feedbackInScope,
  macroTextProblem,
  mountHelpAdminRoutes,
  sqlStateOf,
  type AdminHelpStore,
  type FeedbackStore,
  type HelpAdminRoutesDeps,
  type HelpArticleRow,
  type SupportMacroStore,
} from './index';

// MOD-14-API-04 (P-0572): the staff help, macro and feedback routes over stub guards and recording
// stores (the workflow, scope, audit rows and the database are the integration test's), and the
// macro text scanner.

const ADMIN = '00000000-0000-7000-8000-0000000000a1';
const ID = '00000000-0000-7000-8000-0000000000e5';
const SAFE_ID = '00000000-0000-7000-8000-0000000000e6';
const REASON = 'Fixing the help centre';

/** Records the permission each request was guarded with; `x-test-deny` refuses one. */
const guarded: string[] = [];
const guards: AdminGuards = {
  requireAdmin: (permission, options) =>
    createMiddleware<AppEnv>(async (c, next) => {
      guarded.push(options?.scoped ? `${permission} (scoped)` : permission);
      if (c.req.header('x-test-deny') === permission) return problemResponse(c, 'permission');
      c.set('admin', { adminId: ADMIN, sessionId: 's' });
      await next();
    }),
  // `x-test-signed-out` answers as a request with no admin session (P-1201's staff help).
  requireAdminSession: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      if (c.req.header('x-test-signed-out')) return problemResponse(c, 'unauthenticated');
      await next();
    }),
};

const article = (n: number): HelpArticleRow => ({
  id: `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  category_id: 1,
  category_key: 'account',
  slug: `article-${n}`,
  locale: 'en',
  title: `Article ${n}`,
  audience: 'member',
  status: 'draft',
  version: 3,
  is_popular: false,
  view_count: 0,
  helpful_yes: 0,
  helpful_no: 0,
  helpful_no_then_chat: 0,
  live_revision_id: null,
  updated_by: ADMIN,
  updated_at: '2026-12-15T10:00:00.000000Z',
  summary: null,
  steps: [],
  body_md: null,
  cta_label_key: null,
  cta_deep_link: null,
  related_ids: [],
  applies_to_plans: [],
  platforms: ['all'],
  last_reviewed_at: null,
  created_by: ADMIN,
  submitted_at: null,
  approved_by: null,
  approved_at: null,
  native_reviewed_by: null,
  native_reviewed_at: null,
  published_by: null,
  published_at: null,
  archived_at: null,
  created_at: '2026-12-15T10:00:00.000000Z',
});
const staffArticle = {
  id: ID,
  slug: 'refund-runbook',
  locale: 'en' as const,
  category_key: 'account',
  title: 'Refund runbook',
  summary: 'For agents',
  last_reviewed_at: '2026-12-20T10:00:00.000000Z',
};
const category = {
  id: 4,
  key: 'chats_groups',
  title_key: 'help.cat.chats_groups',
  icon: 'users',
  deep_link: null,
  sort: 4,
  is_active: true,
  etag: 'abc123',
};
const macro = {
  id: ID,
  name: 'Refund received',
  body: { en: 'Hi {nickname}' },
  topic_key: null,
  is_active: true,
  created_at: '2026-12-15T10:00:00.000000Z',
  updated_at: '2026-12-15T10:00:00.000000Z',
};
const feedbackRow = (n: number) => ({
  id: `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  member_id: null,
  rating: 4,
  text: 'Nice',
  screen_code: 'H1',
  platform: 'ios' as const,
  app_version: '1.0.0',
  created_at: '2026-12-15T10:00:00.000000Z',
  ticket_id: null,
  position: String(1_797_000_000_000_000 - n),
});

const recording = () => {
  const calls: unknown[][] = [];
  const record = <T>(name: string, value: T) =>
    ((...args: unknown[]) => {
      calls.push([name, ...args]);
      return Promise.resolve(value);
    }) as never;
  const help: AdminHelpStore = {
    categories: record('categories', [category]),
    createCategory: record('createCategory', category),
    patchCategory: record('patchCategory', { ...category, etag: 'def456' }),
    articles: record(
      'articles',
      Array.from({ length: ADMIN_HELP_PAGE + 1 }, (_, i) => ({
        ...article(i + 1),
        position: String(1_797_000_000_000_000 - i),
      })),
    ),
    article: (id: string) => {
      calls.push(['article', id]);
      return Promise.resolve(id === ID ? article(1) : null);
    },
    categoryKeyOf: (id: string) => {
      calls.push(['categoryKeyOf', id]);
      return Promise.resolve(id === SAFE_ID ? 'safety' : 'account');
    },
    createArticle: record('createArticle', article(1)),
    patchArticle: record('patchArticle', { ...article(1), version: 4 }),
    step: record('step', article(1)),
    staffArticles: record('staffArticles', [staffArticle]),
    staffArticle: (id: string) => {
      calls.push(['staffArticle', id]);
      return Promise.resolve(
        id === ID ? { ...staffArticle, steps: ['Open A04'], body_md: 'Hi' } : null,
      );
    },
  };
  const macros: SupportMacroStore = {
    list: record('macros', [macro]),
    create: record('createMacro', { macro, version: '1797' }),
    patch: record('patchMacro', { macro, version: '1798' }),
    remove: record('removeMacro', undefined),
  };
  const feedback: FeedbackStore = {
    list: record(
      'feedback',
      Array.from({ length: ADMIN_HELP_PAGE + 1 }, (_, i) => feedbackRow(i + 1)),
    ),
    weekly: record('weekly', [
      { week: '2026-W51', week_start: '2026-12-14', count: 51, average_rating: 4 },
    ]),
    openTicket: record('openTicket', { ticket_id: '0193b0a4-1c2d-7e3f-8a9b-00000000f00d' }),
  };
  return { help, macros, feedback, calls };
};

const appWith = (stores: Partial<Omit<HelpAdminRoutesDeps, 'guards' | 'idempotency'>> = {}) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  const admin = createRouter().basePath('/admin/v1') as Router;
  mountHelpAdminRoutes(admin, { guards, idempotency: createMemoryIdempotencyStore(), ...stores });
  app.route('/', admin);
  return app as unknown as Router;
};
const wired = () => {
  const r = recording();
  return {
    ...r,
    app: appWith({
      help: r.help,
      macros: r.macros,
      feedback: r.feedback,
      scopesOf: () => Promise.resolve([{ kind: 'country' as const, value: 'NG' }]),
    }),
  };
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
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

describe('macro text: only {nickname}, scanned in one pass', () => {
  test('accepts plain text, {nickname} and ICU quoting', () => {
    for (const text of [
      'Thanks for writing.',
      'Hi {nickname}, we are on it.',
      'Hi { nickname }!',
      "Don't worry, {nickname}.",
      "Write '{email}' literally, it''s fine.",
      "An unclosed quote '{ is literal to the end",
    ]) {
      expect(macroTextProblem(text)).toBeNull();
    }
  });

  test('refuses any other placeholder, nesting and stray braces', () => {
    expect(macroTextProblem('Hi {email}')).toEqual({
      message: 'Only {nickname} may be used',
      at: 3,
    });
    expect(macroTextProblem('{nickname, select, other {x}}')?.message).toBe(
      'Only {nickname} may be used',
    );
    expect(macroTextProblem('Hi {nickname')?.message).toBe('An opening brace with no closing one');
    expect(macroTextProblem('Hi }')?.message).toBe('A closing brace with no opening one');
    expect(macroTextProblem('{}')?.message).toBe('Only {nickname} may be used');
    expect(macroTextProblem('Hi {a{nickname}}')).not.toBeNull();
  });

  test('is linear: a long hostile text is scanned at once', () => {
    const text = `${"'{".repeat(50_000)}${'{'.repeat(50_000)}`;
    const started = performance.now();
    macroTextProblem(text);
    macroTextProblem('{'.repeat(100_000));
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('database refusals as problems', () => {
  test('SQLSTATEs map to their problem codes, anywhere in the cause chain', () => {
    const wrapped = (code: string) => ({ message: 'x', cause: { code } });
    const codeOf = (error: unknown) => {
      try {
        asProblem(error, 'content.review');
      } catch (e) {
        return e instanceof ProblemError ? [e.code, e.details.permission ?? null] : 'raw';
      }
      return 'none';
    };
    expect(sqlStateOf(wrapped('23505'))).toBe('23505');
    expect(sqlStateOf(new ProblemError('not_found'))).toBeUndefined();
    expect(codeOf(wrapped('23505'))).toEqual(['duplicate', null]);
    expect(codeOf(wrapped('42501'))).toEqual(['permission', 'content.review']);
    expect(codeOf(wrapped('23514'))).toEqual(['illegal_state', null]);
    expect(codeOf(wrapped('23503'))).toEqual(['illegal_state', null]);
    expect(codeOf(wrapped('40001'))).toBe('raw');
  });

  test('feedback scope: global sees all, countries by member, nothing else sees nothing', () => {
    const text = (scopes: Parameters<typeof feedbackInScope>[0]) =>
      JSON.stringify(feedbackInScope(scopes));
    expect(text([{ kind: 'global', value: null }])).toContain('true');
    expect(text([{ kind: 'own', value: null }])).toContain('false');
    expect(text([{ kind: 'country', value: 'NG' }])).toContain('u.country');
  });
});

describe('help admin routes', () => {
  test('without stores every route answers 503', async () => {
    const app = appWith();
    for (const [method, path, body] of [
      ['GET', '/help/categories'],
      ['GET', `/help/articles/${ID}`],
      ['GET', '/help/staff-articles'],
      ['GET', `/help/staff-articles/${ID}`],
      ['POST', `/help/articles/${ID}/approve`, { reason: REASON }],
      ['GET', '/support/macros'],
      ['GET', '/support/reply-macros'],
      ['GET', '/feedback'],
      ['POST', `/feedback/${ID}/ticket`],
    ] as const) {
      expect((await send(app, method, path, body)).status).toBe(503);
    }
  });

  test('categories: list, create with a reason, PATCH with If-Match', async () => {
    const { app, calls } = wired();
    const list = await send(app, 'GET', '/help/categories');
    expect(list.status).toBe(200);
    expect((await json(list)).items).toEqual([category]);

    const created = await send(app, 'POST', '/help/categories', {
      key: 'new_topic',
      title_key: 'help.cat.new_topic',
      icon: 'star',
      reason: REASON,
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"abc123"');
    const [, createActor, input] = calls.find((c) => c[0] === 'createCategory')!;
    expect(input).toEqual({ key: 'new_topic', title_key: 'help.cat.new_topic', icon: 'star' });
    expect(createActor).toMatchObject({
      adminId: ADMIN,
      permission: 'help.manage',
      context: { permissionKey: 'help.manage', reason: REASON },
    });

    expect(
      (await send(app, 'POST', '/help/categories', { key: 'x', title_key: 'help.x', icon: 'a' }))
        .status,
    ).toBe(422);
    expect(
      (await send(app, 'PATCH', '/help/categories/4', { icon: 'moon', reason: REASON })).status,
    ).toBe(428);
    expect(
      (
        await send(
          app,
          'PATCH',
          '/help/categories/4',
          { reason: REASON },
          { 'If-Match': '"abc123"' },
        )
      ).status,
    ).toBe(422);
    const patched = await send(
      app,
      'PATCH',
      '/help/categories/4',
      { icon: 'moon', reason: REASON },
      { 'If-Match': '"abc123"' },
    );
    expect(patched.status).toBe(200);
    expect(patched.headers.get('etag')).toBe('"def456"');
    expect(calls.find((c) => c[0] === 'patchCategory')!.slice(2)).toEqual([
      4,
      'abc123',
      { icon: 'moon' },
    ]);
    expect(guarded.filter((p) => p === 'help.manage').length).toBeGreaterThan(0);
  });

  test('the articles and feedback pages are help.admin_page_size, read per request (P-1007)', async () => {
    const r = recording();
    let size = 5;
    const app = appWith({
      help: r.help,
      macros: r.macros,
      feedback: r.feedback,
      scopesOf: () => Promise.resolve([{ kind: 'country' as const, value: 'NG' }]),
      pageSize: () => size,
    });
    const articles = await json(await send(app, 'GET', '/help/articles'));
    size = 7;
    const feedback = await json(await send(app, 'GET', '/feedback'));
    expect([(articles.items as unknown[]).length, (feedback.items as unknown[]).length]).toEqual([
      5, 7,
    ]);
    const asked = r.calls.filter((call) => call[0] === 'articles' || call[0] === 'feedback');
    expect(asked.map((call) => [call[0], call.at(-1)])).toEqual([
      ['articles', 5],
      ['feedback', 7],
    ]);
  });

  test('articles: a keyset page with filters, a read with its ETag, create and PATCH', async () => {
    const { app, calls } = wired();
    const page = await send(app, 'GET', '/help/articles?status=draft&category=account&locale=pcm');
    expect(page.status).toBe(200);
    const body = await json(page);
    expect((body.items as unknown[]).length).toBe(ADMIN_HELP_PAGE);
    expect((body.items as Record<string, unknown>[])[0]).not.toHaveProperty('position');
    expect(calls[0]).toEqual([
      'articles',
      { status: 'draft', category: 'account', locale: 'pcm' },
      ADMIN_HELP_PAGE,
    ]);
    const next = await send(app, 'GET', `/help/articles?cursor=${body.next_cursor as string}`);
    expect(next.status).toBe(200);
    expect(calls[1]![1]).toEqual({
      after: { at: String(1_797_000_000_000_000 - (ADMIN_HELP_PAGE - 1)), id: article(50).id },
    });
    expect((await send(app, 'GET', '/help/articles?cursor=nope')).status).toBe(422);

    const read = await send(app, 'GET', `/help/articles/${ID}`);
    expect(read.status).toBe(200);
    expect(read.headers.get('etag')).toBe('"3"');
    expect((await send(app, 'GET', `/help/articles/${SAFE_ID}`)).status).toBe(404);

    const created = await send(app, 'POST', '/help/articles', {
      category_key: 'account',
      slug: 'how-to-reset',
      locale: 'fr',
      title: 'Réinitialiser',
      steps: ['Ouvrir'],
      platforms: ['ios'],
      reason: REASON,
    });
    expect(created.status).toBe(201);
    expect(calls.find((c) => c[0] === 'createArticle')![2]).toEqual({
      category_key: 'account',
      slug: 'how-to-reset',
      locale: 'fr',
      title: 'Réinitialiser',
      steps: ['Ouvrir'],
      platforms: ['ios'],
    });
    // Schema limits win (ruling 7).
    for (const bad of [
      { slug: 'No_Caps' },
      { title: 'ab' },
      { summary: 'x'.repeat(161) },
      { related_ids: [ID, ID, ID, ID] },
      { platforms: ['web'] },
    ]) {
      const res = await send(app, 'POST', '/help/articles', {
        category_key: 'account',
        slug: 'fine-slug',
        locale: 'en',
        title: 'Fine title',
        reason: REASON,
        ...bad,
      });
      expect(res.status).toBe(422);
    }

    const patched = await send(
      app,
      'PATCH',
      `/help/articles/${ID}`,
      { title: 'A new title', reason: REASON },
      { 'If-Match': '"3"' },
    );
    expect(patched.status).toBe(200);
    expect(patched.headers.get('etag')).toBe('"4"');
    expect(calls.find((c) => c[0] === 'patchArticle')!.slice(2)).toEqual([
      ID,
      '3',
      { title: 'A new title' },
    ]);
  });

  test('audience (P-1201): A27 filters the list by audience and writes it on create and PATCH', async () => {
    const { app, calls } = wired();
    expect((await send(app, 'GET', '/help/articles?audience=staff')).status).toBe(200);
    expect(calls[0]).toEqual(['articles', { audience: 'staff' }, ADMIN_HELP_PAGE]);
    expect((await send(app, 'GET', '/help/articles?audience=visitor')).status).toBe(422);
    const created = await send(app, 'POST', '/help/articles', {
      category_key: 'account',
      slug: 'refund-runbook',
      locale: 'en',
      title: 'Refund runbook',
      audience: 'staff',
      reason: REASON,
    });
    expect(created.status).toBe(201);
    expect(calls.find((c) => c[0] === 'createArticle')![2]).toMatchObject({ audience: 'staff' });
    expect(
      (
        await send(app, 'POST', '/help/articles', {
          category_key: 'account',
          slug: 'refund-runbook',
          locale: 'en',
          title: 'Refund runbook',
          audience: 'everyone',
          reason: REASON,
        })
      ).status,
    ).toBe(422);
    const patched = await send(
      app,
      'PATCH',
      `/help/articles/${ID}`,
      { audience: 'member', reason: REASON },
      { 'If-Match': '"3"' },
    );
    expect(patched.status).toBe(200);
    expect(calls.find((c) => c[0] === 'patchArticle')!.slice(2)).toEqual([
      ID,
      '3',
      { audience: 'member' },
    ]);
  });

  test('staff help (P-1201): any signed-in admin, no permission; 401 signed out; 404 for no live staff article', async () => {
    const { app, calls } = wired();
    guarded.length = 0;
    const list = await send(app, 'GET', '/help/staff-articles');
    expect(list.status).toBe(200);
    expect(await json(list)).toEqual({ items: [staffArticle] });
    const read = await send(app, 'GET', `/help/staff-articles/${ID}`);
    expect(read.status).toBe(200);
    expect(await json(read)).toEqual({ ...staffArticle, steps: ['Open A04'], body_md: 'Hi' });
    expect((await send(app, 'GET', `/help/staff-articles/${SAFE_ID}`)).status).toBe(404);
    expect((await send(app, 'GET', '/help/staff-articles/not-a-uuid')).status).toBe(422);
    // No permission was asked for: the session guard alone.
    expect(guarded).toEqual([]);
    const out = { 'x-test-signed-out': '1' };
    expect((await send(app, 'GET', '/help/staff-articles', undefined, out)).status).toBe(401);
    expect((await send(app, 'GET', `/help/staff-articles/${ID}`, undefined, out)).status).toBe(401);
    expect(calls.map((c) => c[0])).toEqual(['staffArticles', 'staffArticle', 'staffArticle']);
  });

  test('workflow: each step with its permission; approve needs content.review_safety for a safety article', async () => {
    const { app, calls } = wired();
    guarded.length = 0;
    for (const [path, step] of [
      ['submit', 'submit'],
      ['native-review', 'native_review'],
      ['publish', 'publish'],
      ['archive', 'archive'],
    ] as const) {
      const res = await send(app, 'POST', `/help/articles/${ID}/${path}`, { reason: REASON });
      expect(res.status).toBe(200);
      expect(res.headers.get('etag')).toBe('"3"');
      expect(calls.at(-1)!.slice(2)).toEqual([ID, step]);
    }
    expect(guarded).toEqual(['help.manage', 'content.review', 'help.manage', 'help.manage']);
    expect((await send(app, 'POST', `/help/articles/${ID}/submit`, {})).status).toBe(422);

    guarded.length = 0;
    expect(
      (await send(app, 'POST', `/help/articles/${ID}/approve`, { reason: REASON })).status,
    ).toBe(200);
    expect((calls.at(-1)![1] as { permission: string }).permission).toBe('content.review');
    expect(
      (await send(app, 'POST', `/help/articles/${SAFE_ID}/approve`, { reason: REASON })).status,
    ).toBe(200);
    expect(calls.at(-1)![1]).toMatchObject({
      permission: 'content.review_safety',
      context: { permissionKey: 'content.review_safety', reason: REASON },
    });
    expect(guarded).toEqual(['content.review', 'content.review_safety']);
    // A safety article refuses a reviewer without content.review_safety at the guard.
    expect(
      (
        await send(
          app,
          'POST',
          `/help/articles/${SAFE_ID}/approve`,
          { reason: REASON },
          { 'x-test-deny': 'content.review_safety' },
        )
      ).status,
    ).toBe(403);
    // A malformed id is never looked up.
    const before = calls.filter((c) => c[0] === 'categoryKeyOf').length;
    expect(
      (await send(app, 'POST', '/help/articles/not-an-id/approve', { reason: REASON })).status,
    ).toBe(422);
    expect(calls.filter((c) => c[0] === 'categoryKeyOf').length).toBe(before);
  });

  test('reply macros (P-0761): support.tickets, active only, without who or when; refused without the permission', async () => {
    const { app, calls } = wired();
    guarded.length = 0;
    const list = await send(app, 'GET', '/support/reply-macros');
    expect(list.status).toBe(200);
    expect(guarded).toEqual(['support.tickets']);
    expect(calls).toEqual([['macros', true]]);
    expect(await json(list)).toEqual({
      items: [{ id: ID, name: 'Refund received', body: { en: 'Hi {nickname}' }, topic_key: null }],
    });
    const denied = await send(app, 'GET', '/support/reply-macros', undefined, {
      'x-test-deny': 'support.tickets',
    });
    expect(denied.status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  test('support macros: {nickname} only, 422 on body.<locale> otherwise; If-Match; delete with a reason', async () => {
    const { app, calls } = wired();
    const list = await send(app, 'GET', '/support/macros?active=true');
    expect(list.status).toBe(200);
    expect(calls[0]).toEqual(['macros', true]);
    await send(app, 'GET', '/support/macros');
    expect(calls[1]).toEqual(['macros', undefined]);

    const created = await send(app, 'POST', '/support/macros', {
      name: 'Refund received',
      body: { en: 'Hi {nickname}', fr: 'Bonjour {nickname}' },
      reason: REASON,
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"1797"');
    expect(calls.at(-1)![1]).toMatchObject({ permission: 'macros.manage' });

    const refused = await send(app, 'POST', '/support/macros', {
      name: 'Leaky',
      body: { en: 'Hi {nickname}', pcm: 'Your mail {email}' },
      reason: REASON,
    });
    expect(refused.status).toBe(422);
    expect(((await json(refused)).errors as { path: string }[]).map((e) => e.path)).toEqual([
      'body.pcm',
    ]);
    // A brace inside the argument is nesting, not {nickname}.
    const nested = await send(app, 'POST', '/support/macros', {
      name: 'Nested',
      body: { en: 'Hi {a{nickname}}' },
      reason: REASON,
    });
    expect(nested.status).toBe(422);
    expect(((await json(nested)).errors as { path: string }[]).map((e) => e.path)).toEqual([
      'body.en',
    ]);
    expect(
      (
        await send(app, 'POST', '/support/macros', {
          name: 'No en',
          body: { fr: 'x' },
          reason: REASON,
        })
      ).status,
    ).toBe(422);

    const patch = (body: unknown) =>
      send(app, 'PATCH', `/support/macros/${ID}`, body, { 'If-Match': '"1797"' });
    expect((await patch({ body: { en: '{phone}' }, reason: REASON })).status).toBe(422);
    const patched = await patch({ is_active: false, reason: REASON });
    expect(patched.status).toBe(200);
    expect(patched.headers.get('etag')).toBe('"1798"');
    expect(calls.at(-1)!.slice(2)).toEqual([ID, '1797', { is_active: false }]);

    expect((await send(app, 'DELETE', `/support/macros/${ID}`, {})).status).toBe(422);
    expect((await send(app, 'DELETE', `/support/macros/${ID}`, { reason: REASON })).status).toBe(
      204,
    );
    expect(calls.at(-1)!.slice(2)).toEqual([ID]);
  });

  test('feedback: support.tickets in scope, filters, keyset pages and weeks', async () => {
    const { app, calls } = wired();
    guarded.length = 0;
    const res = await send(
      app,
      'GET',
      '/feedback?rating=4&screen=H1&platform=ios&version=1.0.0&from=2026-12-01T00:00:00Z&to=2026-12-16T00:00:00Z',
    );
    expect(res.status).toBe(200);
    expect(guarded).toEqual(['support.tickets (scoped)']);
    const body = await json(res);
    expect((body.items as unknown[]).length).toBe(ADMIN_HELP_PAGE);
    expect(body.weekly).toEqual([
      { week: '2026-W51', week_start: '2026-12-14', count: 51, average_rating: 4 },
    ]);
    const filter = {
      rating: 4,
      screen: 'H1',
      platform: 'ios',
      version: '1.0.0',
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-16T00:00:00Z',
    };
    expect(calls[0]).toEqual([
      'feedback',
      [{ kind: 'country', value: 'NG' }],
      filter,
      ADMIN_HELP_PAGE,
    ]);
    expect(calls[1]).toEqual(['weekly', [{ kind: 'country', value: 'NG' }], filter]);
    const next = await send(app, 'GET', `/feedback?cursor=${body.next_cursor as string}`);
    expect(next.status).toBe(200);
    expect((calls[2]![2] as { after: unknown }).after).toEqual({
      at: feedbackRow(ADMIN_HELP_PAGE).position,
      id: feedbackRow(ADMIN_HELP_PAGE).id,
    });
    expect(
      (await send(app, 'GET', '/feedback?from=2026-12-16T00:00:00Z&to=2026-12-01T00:00:00Z'))
        .status,
    ).toBe(422);
    expect((await send(app, 'GET', '/feedback?platform=web')).status).toBe(200);
  });

  test('P-1323 (GAP-MOD14-43): a ticket from feedback, under support.tickets in scope; 201 with its id', async () => {
    const { app, calls } = wired();
    guarded.length = 0;
    const res = await send(app, 'POST', `/feedback/${ID}/ticket`);
    expect(res.status).toBe(201);
    expect(await json(res)).toEqual({ ticket_id: '0193b0a4-1c2d-7e3f-8a9b-00000000f00d' });
    expect(guarded).toEqual(['support.tickets (scoped)']);
    const call = calls.find((entry) => entry[0] === 'openTicket')!;
    expect(call[1]).toMatchObject({ permission: 'support.tickets' });
    expect(call.slice(2)).toEqual([[{ kind: 'country', value: 'NG' }], ID]);
    expect((await send(app, 'POST', '/feedback/not-a-uuid/ticket')).status).toBe(422);
  });
});

// P-0994 (TRX-769): the three edits take an Idempotency-Key as well as If-Match. A retry with the
// same key is answered as the first was, though its If-Match is stale by then: the store, which
// would refuse the stale version with 412, is not called again.
describe('edits take an Idempotency-Key (P-0994)', () => {
  const EDITS = [
    { path: '/help/categories/4', body: { icon: 'moon', reason: REASON }, ifMatch: '"abc123"' },
    {
      path: `/help/articles/${ID}`,
      body: { title: 'A new title', reason: REASON },
      ifMatch: '"3"',
    },
    {
      path: `/support/macros/${ID}`,
      body: { is_active: false, reason: REASON },
      ifMatch: '"1797"',
    },
  ];

  test('without a key: 400 idempotency_key_required, and the store is not called', async () => {
    for (const edit of EDITS) {
      const { app, calls } = wired();
      const res = await app.request(`/admin/v1${edit.path}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'If-Match': edit.ifMatch },
        body: JSON.stringify(edit.body),
      });
      expect(res.status).toBe(400);
      expect((await json(res)).reason).toBe('idempotency_key_required');
      expect(calls.filter((c) => String(c[0]).startsWith('patch'))).toEqual([]);
    }
  });

  test('a retry with the same key and the old If-Match gets the first answer, not 412', async () => {
    for (const edit of EDITS) {
      const { app, calls } = wired();
      const key = { 'Idempotency-Key': crypto.randomUUID(), 'If-Match': edit.ifMatch };
      const first = await send(app, 'PATCH', edit.path, edit.body, key);
      expect(first.status).toBe(200);
      const again = await send(app, 'PATCH', edit.path, edit.body, key);
      expect(again.status).toBe(200);
      expect(await json(again)).toEqual(await json(first));
      expect(calls.filter((c) => String(c[0]).startsWith('patch'))).toHaveLength(1);
    }
  });

  test('with a store that refuses a stale version: a new key is 412, the same key replays 200', async () => {
    const r = recording();
    let etag = 'abc123';
    const app = appWith({
      help: {
        ...r.help,
        patchCategory: (async (_actor: unknown, _id: number, expected: string) => {
          if (expected !== etag) throw new ProblemError('precondition_failed');
          etag = 'def456';
          return { ...category, etag };
        }) as never,
      },
      macros: r.macros,
      feedback: r.feedback,
      scopesOf: () => Promise.resolve([{ kind: 'country' as const, value: 'NG' }]),
    });
    const body = { icon: 'moon', reason: REASON };
    const key = { 'Idempotency-Key': crypto.randomUUID(), 'If-Match': '"abc123"' };
    const first = await send(app, 'PATCH', '/help/categories/4', body, key);
    expect(first.status).toBe(200);
    // The old If-Match is stale now: under a new key the store refuses it.
    const fresh = await send(app, 'PATCH', '/help/categories/4', body, { 'If-Match': '"abc123"' });
    expect(fresh.status).toBe(412);
    // Under the first key it is the first answer again.
    const again = await send(app, 'PATCH', '/help/categories/4', body, key);
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(await json(first));
  });

  test('the same key with another body: 409 idempotency_key_reused', async () => {
    for (const edit of EDITS) {
      const { app } = wired();
      const key = { 'Idempotency-Key': crypto.randomUUID(), 'If-Match': edit.ifMatch };
      expect((await send(app, 'PATCH', edit.path, edit.body, key)).status).toBe(200);
      const other = await send(app, 'PATCH', edit.path, { ...edit.body, reason: 'Another' }, key);
      expect(other.status).toBe(409);
      expect((await json(other)).reason).toBe('idempotency_key_reused');
    }
  });
});
