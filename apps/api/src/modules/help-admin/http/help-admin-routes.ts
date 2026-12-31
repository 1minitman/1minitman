import {
  adminFeedbackListRoute,
  adminFeedbackTicketCreateRoute,
  adminHelpArticleApproveRoute,
  adminHelpArticleArchiveRoute,
  adminHelpArticleCreateRoute,
  adminHelpArticleGetRoute,
  adminHelpArticleListRoute,
  adminHelpArticleNativeReviewRoute,
  adminHelpArticlePatchRoute,
  adminHelpArticlePublishRoute,
  adminHelpArticleSubmitRoute,
  adminHelpCategoryCreateRoute,
  adminHelpCategoryListRoute,
  adminHelpCategoryPatchRoute,
  adminStaffHelpArticleGetRoute,
  adminStaffHelpArticleListRoute,
  adminSupportMacroCreateRoute,
  adminSupportMacroDeleteRoute,
  adminSupportMacroListRoute,
  adminSupportReplyMacroListRoute,
  adminSupportMacroPatchRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { createCursorCodec } from '../../../platform/pagination';
import { auditContextFrom, type Scope } from '../../admin-access';
import { macroTextProblem } from '../domain/macro-text';
import type { FeedbackStore } from '../infrastructure/feedback-store';
import {
  REVIEW_PERMISSION,
  SAFETY_CATEGORY,
  SAFETY_REVIEW_PERMISSION,
  type AdminHelpStore,
  type HelpAdminActor,
  type HelpArticleRow,
  type WorkflowStep,
} from '../infrastructure/help-admin-store';
import type { MacroBody, SupportMacroStore } from '../infrastructure/support-macro-store';

// `/admin/v1/help/*`, `/admin/v1/support/macros`, `/admin/v1/feedback` (MOD-14-API-04, P-0572;
// ADM A27; MOD-14 plan §4.1, rule 2; TRX-357; coordinator, 15 Dec 2026). Help writes need
// `help.manage`, approval and native review `content.review` (`content.review_safety` for the
// safety category), macros `macros.manage`, each with a reason; feedback is read under
// `support.tickets` in the admin's scope. Staff help (P-1201, TRX-975; coordinator, 28 Dec 2026,
// ruling 1): the live staff-audience articles, read by any signed-in admin with no permission.

export const HELP_PERMISSION = 'help.manage';
export const MACROS_PERMISSION = 'macros.manage';
export const FEEDBACK_PERMISSION = 'support.tickets';
/** P-0761 (GAP-MOD14-62): the agents who answer tickets read the macros they insert. */
export const REPLY_MACROS_PERMISSION = 'support.tickets';
export const ADMIN_HELP_PAGE = 50;
/** P-1007 (TRX-783): admin-managed within 1..100 (no ADM pager here); the constant is the fallback. */
export const ADMIN_HELP_PAGE_SETTINGS = {
  'help.admin_page_size': { fallback: ADMIN_HELP_PAGE, min: 1, max: 100 },
} as const;

export interface HelpAdminRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Each store absent (documents, other modules' tests): its routes answer 503. */
  help?: AdminHelpStore;
  macros?: SupportMacroStore;
  /** Feedback needs `scopesOf` too (`adminScopes`). */
  feedback?: FeedbackStore;
  scopesOf?: (adminId: string, permission: string) => Promise<Scope[]>;
  /** `help.admin_page_size`, read per request (P-1007); else ADMIN_HELP_PAGE. */
  pageSize?: () => number;
}

const articleCodec = createCursorCodec({
  list: 'admin.help_articles',
  sort: 'updated_at:desc',
  kind: 'timestamp',
});
const feedbackCodec = createCursorCodec({
  list: 'admin.feedback',
  sort: 'created_at:desc',
  kind: 'timestamp',
});
const after = (codec: typeof articleCodec, cursor: string | undefined) => {
  const position = codec.decode(cursor);
  return position ? { at: position.key, id: position.id } : undefined;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 422 on `body.<locale>` for each locale whose text uses any placeholder but `{nickname}`. */
const checkMacroBody = (body: MacroBody | undefined) => {
  if (!body) return;
  const errors = (['en', 'pcm', 'fr'] as const).flatMap((locale) => {
    const text = body[locale];
    const problem = text === undefined ? null : macroTextProblem(text);
    return problem
      ? [{ path: `body.${locale}`, code: 'not_allowed' as const, message: problem.message }]
      : [];
  });
  if (errors.length > 0) throw new ProblemError('validation', { errors });
};

/** The body without its reason, and with no field left undefined. */
const fieldsOf = <T extends { reason: string }>(body: T): Omit<T, 'reason'> => {
  const { reason: _reason, ...rest } = body;
  return Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== undefined),
  ) as Omit<T, 'reason'>;
};

export const mountHelpAdminRoutes = (router: Router, deps: HelpAdminRoutesDeps): Router => {
  const { guards } = deps;
  const help = (): AdminHelpStore => {
    if (!deps.help) throw new ProblemError('dependency_unavailable');
    return deps.help;
  };
  const macros = (): SupportMacroStore => {
    if (!deps.macros) throw new ProblemError('dependency_unavailable');
    return deps.macros;
  };
  const feedback = () => {
    if (!deps.feedback || !deps.scopesOf) throw new ProblemError('dependency_unavailable');
    return { store: deps.feedback, scopesOf: deps.scopesOf };
  };

  /** The reviewer's permission each approve request was guarded with. */
  const reviewPermission = new WeakMap<Request, string>();
  /**
   * Approve: `content.review`, or `content.review_safety` when the article is in the safety
   * category (rule 2). The session is checked before the article is looked up.
   */
  const reviewGuard = createMiddleware<AppEnv>(async (c, next) => {
    const id = c.req.param('id');
    const key = deps.help && id && UUID.test(id) ? await deps.help.categoryKeyOf(id) : null;
    const permission = key === SAFETY_CATEGORY ? SAFETY_REVIEW_PERMISSION : REVIEW_PERMISSION;
    reviewPermission.set(c.req.raw, permission);
    return guards.requireAdmin(permission)(c, next);
  });

  const helpGuard = guards.requireAdmin(HELP_PERMISSION);
  const macroGuard = guards.requireAdmin(MACROS_PERMISSION);
  const once = idempotent(deps.idempotency);
  router.on('GET', ['/help/categories', '/help/articles', '/help/articles/:id'], helpGuard);
  router.on(
    'GET',
    ['/help/staff-articles', '/help/staff-articles/:id'],
    guards.requireAdminSession(),
  );
  router.on('POST', '/help/categories', helpGuard, once);
  router.on('PATCH', '/help/categories/:id', helpGuard, requireIfMatch(), once);
  router.on(
    'POST',
    [
      '/help/articles',
      '/help/articles/:id/submit',
      '/help/articles/:id/publish',
      '/help/articles/:id/archive',
    ],
    helpGuard,
    once,
  );
  router.on('PATCH', '/help/articles/:id', helpGuard, requireIfMatch(), once);
  router.on(
    'POST',
    '/help/articles/:id/native-review',
    guards.requireAdmin(REVIEW_PERMISSION),
    once,
  );
  router.on('POST', '/help/articles/:id/approve', guards.requireAdminSession(), reviewGuard, once);
  router.on('GET', '/support/macros', macroGuard);
  // P-0761 (GAP-MOD14-62): an agent reads the active macros to insert into a reply.
  router.on('GET', '/support/reply-macros', guards.requireAdmin(REPLY_MACROS_PERMISSION));
  router.on('POST', '/support/macros', macroGuard, once);
  router.on('PATCH', '/support/macros/:id', macroGuard, requireIfMatch(), once);
  router.on('DELETE', '/support/macros/:id', macroGuard, once);
  router.on('GET', '/feedback', guards.requireAdmin(FEEDBACK_PERMISSION, { scoped: true }));
  // P-1323 (GAP-MOD14-43): open a ticket from a feedback row; `support.tickets` asks for no
  // reason or step-up (its seed), so none here.
  router.on(
    'POST',
    '/feedback/:id/ticket',
    guards.requireAdmin(FEEDBACK_PERMISSION, { scoped: true }),
    once,
  );

  const actor = (c: Context<AppEnv>, permission: string, reason: string): HelpAdminActor => ({
    adminId: currentAdmin(c).adminId,
    permission,
    context: auditContextFrom(c, { permissionKey: permission, reason }),
  });
  const article = (c: Context<AppEnv>, row: HelpArticleRow, status: 200 | 201 = 200): never => {
    setETag(c, String(row.version));
    return c.json(row as never, status) as never;
  };

  // ---- Categories ----------------------------------------------------------------------------

  router.openapi(adminHelpCategoryListRoute, async (c) =>
    c.json({ items: await help().categories() } as never, 200),
  );

  router.openapi(adminHelpCategoryCreateRoute, async (c) => {
    const body = c.req.valid('json');
    const ctx = c as unknown as Context<AppEnv>;
    const created = await help().createCategory(
      actor(ctx, HELP_PERMISSION, body.reason),
      fieldsOf(body),
    );
    setETag(ctx, created.etag);
    return c.json(created as never, 201);
  });

  router.openapi(adminHelpCategoryPatchRoute, async (c) => {
    const body = c.req.valid('json');
    const ctx = c as unknown as Context<AppEnv>;
    const row = await help().patchCategory(
      actor(ctx, HELP_PERMISSION, body.reason),
      c.req.valid('param').id,
      expectedVersion(ctx),
      fieldsOf(body),
    );
    setETag(ctx, row.etag);
    return c.json(row as never, 200);
  });

  // ---- Articles ------------------------------------------------------------------------------

  router.openapi(adminHelpArticleListRoute, async (c) => {
    const query = c.req.valid('query');
    const position = after(articleCodec, query.cursor);
    const size = deps.pageSize?.() ?? ADMIN_HELP_PAGE;
    const rows = await help().articles(
      {
        ...(query.status ? { status: query.status } : {}),
        ...(query.category ? { category: query.category } : {}),
        ...(query.locale ? { locale: query.locale } : {}),
        ...(query.audience ? { audience: query.audience } : {}),
        ...(position ? { after: position } : {}),
      },
      size,
    );
    const items = rows.slice(0, size);
    const last = items.at(-1);
    return c.json(
      {
        items: items.map(({ position: _position, ...item }) => item),
        next_cursor:
          rows.length > size && last
            ? articleCodec.encode({ key: last.position, id: last.id, toward: 'next' })
            : null,
      } as never,
      200,
    );
  });

  router.openapi(adminHelpArticleGetRoute, async (c) => {
    const row = await help().article(c.req.valid('param').id);
    if (!row) throw new ProblemError('not_found');
    return article(c as unknown as Context<AppEnv>, row);
  });

  router.openapi(adminHelpArticleCreateRoute, async (c) => {
    const body = c.req.valid('json');
    const ctx = c as unknown as Context<AppEnv>;
    const row = await help().createArticle(
      actor(ctx, HELP_PERMISSION, body.reason),
      fieldsOf(body),
    );
    return article(ctx, row, 201);
  });

  router.openapi(adminHelpArticlePatchRoute, async (c) => {
    const body = c.req.valid('json');
    const ctx = c as unknown as Context<AppEnv>;
    const row = await help().patchArticle(
      actor(ctx, HELP_PERMISSION, body.reason),
      c.req.valid('param').id,
      expectedVersion(ctx),
      fieldsOf(body),
    );
    return article(ctx, row);
  });

  const steps: [typeof adminHelpArticleSubmitRoute, WorkflowStep, string | null][] = [
    [adminHelpArticleSubmitRoute, 'submit', HELP_PERMISSION],
    [adminHelpArticleNativeReviewRoute, 'native_review', REVIEW_PERMISSION],
    [adminHelpArticleApproveRoute, 'approve', null],
    [adminHelpArticlePublishRoute, 'publish', HELP_PERMISSION],
    [adminHelpArticleArchiveRoute, 'archive', HELP_PERMISSION],
  ];
  for (const [route, step, permission] of steps) {
    router.openapi(route, async (c) => {
      const ctx = c as unknown as Context<AppEnv>;
      const held = permission ?? reviewPermission.get(c.req.raw) ?? REVIEW_PERMISSION;
      const row = await help().step(
        actor(ctx, held, c.req.valid('json').reason),
        c.req.valid('param').id,
        step,
      );
      return article(ctx, row);
    });
  }

  // ---- Staff help ----------------------------------------------------------------------------

  router.openapi(adminStaffHelpArticleListRoute, async (c) =>
    c.json({ items: await help().staffArticles() } as never, 200),
  );

  router.openapi(adminStaffHelpArticleGetRoute, async (c) => {
    const row = await help().staffArticle(c.req.valid('param').id);
    if (!row) throw new ProblemError('not_found');
    return c.json(row as never, 200);
  });

  // ---- Support macros ------------------------------------------------------------------------

  router.openapi(adminSupportMacroListRoute, async (c) => {
    const { active } = c.req.valid('query');
    const items = await macros().list(active === undefined ? undefined : active === 'true');
    return c.json({ items } as never, 200);
  });

  router.openapi(adminSupportReplyMacroListRoute, async (c) => {
    const items = (await macros().list(true)).map(({ id, name, body, topic_key }) => ({
      id,
      name,
      body,
      topic_key,
    }));
    return c.json({ items } as never, 200);
  });

  router.openapi(adminSupportMacroCreateRoute, async (c) => {
    const body = c.req.valid('json');
    checkMacroBody(body.body);
    const ctx = c as unknown as Context<AppEnv>;
    const { macro, version } = await macros().create(
      actor(ctx, MACROS_PERMISSION, body.reason),
      fieldsOf(body),
    );
    setETag(ctx, version);
    return c.json(macro as never, 201);
  });

  router.openapi(adminSupportMacroPatchRoute, async (c) => {
    const body = c.req.valid('json');
    checkMacroBody(body.body);
    const ctx = c as unknown as Context<AppEnv>;
    const { macro, version } = await macros().patch(
      actor(ctx, MACROS_PERMISSION, body.reason),
      c.req.valid('param').id,
      expectedVersion(ctx),
      fieldsOf(body),
    );
    setETag(ctx, version);
    return c.json(macro as never, 200);
  });

  router.openapi(adminSupportMacroDeleteRoute, async (c) => {
    const ctx = c as unknown as Context<AppEnv>;
    await macros().remove(
      actor(ctx, MACROS_PERMISSION, c.req.valid('json').reason),
      c.req.valid('param').id,
    );
    return c.body(null, 204);
  });

  // ---- Feedback ------------------------------------------------------------------------------

  router.openapi(adminFeedbackListRoute, async (c) => {
    const query = c.req.valid('query');
    const { store, scopesOf } = feedback();
    const scopes = await scopesOf(
      currentAdmin(c as unknown as Context<AppEnv>).adminId,
      FEEDBACK_PERMISSION,
    );
    const filter = {
      ...(query.rating ? { rating: query.rating } : {}),
      ...(query.screen ? { screen: query.screen } : {}),
      ...(query.platform ? { platform: query.platform } : {}),
      ...(query.version ? { version: query.version } : {}),
      ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}),
    };
    const position = after(feedbackCodec, query.cursor);
    const size = deps.pageSize?.() ?? ADMIN_HELP_PAGE;
    const rows = await store.list(
      scopes,
      { ...filter, ...(position ? { after: position } : {}) },
      size,
    );
    const items = rows.slice(0, size);
    const last = items.at(-1);
    return c.json(
      {
        items: items.map(({ position: _position, ...item }) => item),
        next_cursor:
          rows.length > size && last
            ? feedbackCodec.encode({ key: last.position, id: last.id, toward: 'next' })
            : null,
        weekly: await store.weekly(scopes, filter),
      } as never,
      200,
    );
  });

  // P-1323 (GAP-MOD14-43, [ADM A27] "Create ticket from feedback"): one `feedback` ticket per row.
  router.openapi(adminFeedbackTicketCreateRoute, async (c) => {
    const ctx = c as unknown as Context<AppEnv>;
    const { store, scopesOf } = feedback();
    const adminId = currentAdmin(ctx).adminId;
    const opened = await store.openTicket(
      {
        adminId,
        permission: FEEDBACK_PERMISSION,
        context: auditContextFrom(ctx, { permissionKey: FEEDBACK_PERMISSION }),
      },
      await scopesOf(adminId, FEEDBACK_PERMISSION),
      c.req.valid('param').id,
    );
    return c.json(opened as never, 201);
  });

  return router;
};
