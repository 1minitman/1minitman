import {
  CMS_STEP_PERMISSIONS,
  adminCmsBlockDeleteRoute,
  adminCmsBlockRoutes,
  adminCmsFaqRoutes,
  adminCmsInvestorDocumentRoutes,
  adminCmsJobRoutes,
  adminCmsJournalArticleRoutes,
  adminCmsPageQrRoute,
  adminCmsPageRoutes,
  adminCmsPressRoutes,
  adminCmsSectionsGetRoute,
  adminCmsSectionsPutRoute,
  adminCmsStoryRoutes,
} from '@1minitman/contracts/routes';
import { CMS_WORKFLOW_STEPS, type CmsWorkflowStep } from '@1minitman/contracts';
import type { Context } from 'hono';
import type { AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import { campaignQrSvg, campaignQrUrl, QR_URL_MAX } from '../domain/campaign-qr';
import type { ContentTable } from '../domain/content';
import {
  type CmsStore,
  isCursorInstant,
  type ListQuery,
  type Row,
  type SectionInput,
  type StoreResult,
} from '../infrastructure/cms-store';

/*
 * `/admin/v1/cms/pages`, `/cms/pages/{id}/sections` and `/cms/blocks` [ADM A28] (MOD-15-API-02,
 * P-0571; TRX-356). Reads need `content.manage`; each write its step's permission (plan §4.1),
 * a reason, an `Idempotency-Key`, and on an existing row `If-Match`.
 */

export interface CmsAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  store?: CmsStore;
  /** `PUBLIC_SITE_URL`, the base of a campaign QR's short URL (P-1177). Absent: that route is 503. */
  siteUrl?: string;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwired: CmsStore = {
  list: down,
  get: down,
  create: down,
  patch: down,
  sections: down,
  putSections: down,
  step: down,
  nativeReview: down,
  revisions: down,
  restore: down,
  deleteBlock: down,
  recordLinkCheck: down,
  storyConsents: down,
  withdrawStory: down,
  financeSignoff: down,
};

/** A store refusal as the problem it is. */
const settle = <T>(c: Context<AppEnv>, result: StoreResult<T>): T => {
  if (result.ok) return result.value;
  const details: ProblemDetails = {
    ...(result.detail ? { detail: result.detail } : {}),
    ...(result.errors ? { errors: result.errors } : {}),
  } as ProblemDetails;
  throw new ProblemError(result.code, details);
};

const withETag = (c: Context<AppEnv>, row: Row) => {
  setETag(c, String(row.etag));
  return c.json(row as never, 200);
};
const createdWithETag = (c: Context<AppEnv>, row: Row) => {
  setETag(c, String(row.etag));
  return c.json(row as never, 201);
};

/** A row id in a cursor. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const decodeAfter = (table: string, cursor: string | undefined): ListQuery['after'] => {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    if (parsed.l === table && Array.isArray(parsed.v) && parsed.v.length === 2) {
      const [updatedAt, id] = parsed.v as unknown[];
      // Checked here, so a forged cursor is a 422 and never reaches the timestamptz cast.
      if (
        typeof updatedAt === 'string' &&
        isCursorInstant(updatedAt) &&
        typeof id === 'string' &&
        UUID.test(id)
      ) {
        return { updatedAt, id };
      }
    }
  } catch {
    // Refused below.
  }
  throw new ProblemError('validation', {
    errors: [{ path: 'cursor', code: 'invalid_format', message: 'Not a cursor of this list' }],
  });
};

export const mountCmsAdminRoutes = (router: Router, deps: CmsAdminDeps): Router => {
  const { guards } = deps;
  const store = deps.store ?? unwired;
  const write = idempotent(deps.idempotency);

  const resource = (
    table: ContentTable,
    routes: typeof adminCmsPageRoutes,
    base: string,
    /**
     * The list query key that filters by type: a template, a kind, a topic, a category, a story's
     * city, a job's team.
     */
    typeFilter: 'template' | 'kind' | 'topic' | 'category_id' | 'city' | 'team',
  ) => {
    const one = `${base}/:id`;
    router.on('GET', base, guards.requireAdmin('content.manage'));
    router.on('GET', one, guards.requireAdmin('content.manage'));
    router.on('POST', base, guards.requireAdmin('content.manage'), write);
    router.on('PATCH', one, guards.requireAdmin('content.manage'), requireIfMatch(), write);
    router.on('GET', `${one}/revisions`, guards.requireAdmin('content.manage'));
    router.on(
      'POST',
      `${one}/revisions/:rev/restore`,
      guards.requireAdmin('content.manage'),
      requireIfMatch(),
      write,
    );

    router.openapi(routes.list, async (c) => {
      const query = c.req.valid('query') as {
        limit: number;
        cursor?: string;
        status?: string;
        locale?: string;
        template?: string;
        kind?: string;
        topic?: string;
        category_id?: number;
        city?: string;
        team?: string;
      };
      const page = await store.list(table, {
        limit: query.limit,
        after: decodeAfter(table, query.cursor),
        ...(query.status ? { status: query.status } : {}),
        ...(query.locale ? { locale: query.locale } : {}),
        ...(query[typeFilter] !== undefined ? { type: String(query[typeFilter]) } : {}),
      });
      return c.json(
        {
          items: page.items,
          next_cursor: page.nextCursor,
          prev_cursor: null,
          has_more: page.nextCursor !== null,
        } as never,
        200,
      );
    });

    router.openapi(routes.get, async (c) => {
      const row = await store.get(table, c.req.valid('param').id);
      if (!row) throw new ProblemError('not_found');
      return withETag(c, row);
    });

    router.openapi(routes.create, async (c) => {
      const { reason, ...input } = c.req.valid('json') as Row & { reason: string };
      const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
      return createdWithETag(c, settle(c, await store.create(context, table, input)));
    });

    router.openapi(routes.patch, async (c) => {
      const { reason, ...fields } = c.req.valid('json') as Row & { reason: string };
      const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
      const row = settle(
        c,
        await store.patch(context, table, c.req.valid('param').id, expectedVersion(c), fields),
      );
      return withETag(c, row);
    });

    for (const step of [...CMS_WORKFLOW_STEPS, 'native-review'] as const) {
      // A table with no locale has no native-review route (P-0854).
      const route = routes.steps[step];
      if (!route) continue;
      const permission = CMS_STEP_PERMISSIONS[step];
      router.on('POST', `${one}/${step}`, guards.requireAdmin(permission), requireIfMatch(), write);
      router.openapi(route, async (c) => {
        const body = c.req.valid('json') as {
          reason: string;
          comment?: string;
          publish_at?: string;
        };
        const context = auditContextFrom(c, { permissionKey: permission, reason: body.reason });
        const id = c.req.valid('param').id;
        const result =
          step === 'native-review'
            ? await store.nativeReview(context, table, id, expectedVersion(c))
            : await store.step(context, table, id, expectedVersion(c), step as CmsWorkflowStep, {
                ...(body.comment ? { comment: body.comment } : {}),
                ...(body.publish_at ? { publishAt: body.publish_at } : {}),
              });
        return withETag(c, settle(c, result));
      });
    }

    router.openapi(routes.revisions, async (c) => {
      const items = await store.revisions(table, c.req.valid('param').id);
      if (!items) throw new ProblemError('not_found');
      return c.json({ items } as never, 200);
    });

    router.openapi(routes.restore, async (c) => {
      const { reason } = c.req.valid('json') as { reason: string };
      const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
      const { id, rev } = c.req.valid('param');
      return withETag(
        c,
        settle(c, await store.restore(context, table, id, expectedVersion(c), rev)),
      );
    });
  };

  resource('site_pages', adminCmsPageRoutes, '/cms/pages', 'template');
  resource('site_blocks', adminCmsBlockRoutes as typeof adminCmsPageRoutes, '/cms/blocks', 'kind');
  // A29 collections (MOD-15-API-06a, P-0854): FAQs, press and journal articles take the workflow.
  resource('faqs', adminCmsFaqRoutes as typeof adminCmsPageRoutes, '/cms/faqs', 'topic');
  resource('press_items', adminCmsPressRoutes as typeof adminCmsPageRoutes, '/cms/press', 'kind');
  resource(
    'journal_articles',
    adminCmsJournalArticleRoutes as typeof adminCmsPageRoutes,
    '/cms/journal/articles',
    'category_id',
  );
  // Stories, careers and investors (MOD-15-API-06b, P-0855).
  resource('stories', adminCmsStoryRoutes as typeof adminCmsPageRoutes, '/cms/stories', 'city');
  resource('careers_jobs', adminCmsJobRoutes as typeof adminCmsPageRoutes, '/cms/careers', 'team');
  resource(
    'investor_documents',
    adminCmsInvestorDocumentRoutes as typeof adminCmsPageRoutes,
    '/cms/investors',
    'kind',
  );

  router.on('GET', '/cms/pages/:id/sections', guards.requireAdmin('content.manage'));
  router.openapi(adminCmsSectionsGetRoute, async (c) => {
    const result = await store.sections(c.req.valid('param').id);
    if (!result) throw new ProblemError('not_found');
    setETag(c, String(result.page.etag));
    return c.json(result as never, 200);
  });

  // The campaign QR export [WEB W40] (P-1177, TRX-951; GAP-MOD15-07). A read: not audited.
  router.on('GET', '/cms/pages/:id/qr', guards.requireAdmin('content.manage'));
  router.openapi(adminCmsPageQrRoute, async (c) => {
    const page = await store.get('site_pages', c.req.valid('param').id);
    if (!page) throw new ProblemError('not_found');
    const code = typeof page.campaign_code === 'string' ? page.campaign_code : '';
    if (!code) {
      throw new ProblemError('illegal_state', { detail: 'The page has no campaign_code.' });
    }
    if (!deps.siteUrl) throw new ProblemError('dependency_unavailable');
    const url = campaignQrUrl(deps.siteUrl, code);
    if (url.length > QR_URL_MAX) {
      throw new ProblemError('validation', {
        errors: [
          {
            path: 'campaign_code',
            code: 'too_long',
            message: `The QR URL would be ${url.length} characters; at most ${QR_URL_MAX}`,
          },
        ],
      });
    }
    return c.body(campaignQrSvg(url), 200, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="qr-${code}.svg"`,
    }) as never;
  });

  router.on(
    'PUT',
    '/cms/pages/:id/sections',
    guards.requireAdmin('content.manage'),
    requireIfMatch(),
    write,
  );
  router.openapi(adminCmsSectionsPutRoute, async (c) => {
    const { reason, sections } = c.req.valid('json') as {
      reason: string;
      sections: SectionInput[];
    };
    const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
    const result = settle(
      c,
      await store.putSections(context, c.req.valid('param').id, expectedVersion(c), sections),
    );
    setETag(c, String(result.page.etag));
    return c.json(result as never, 200);
  });

  router.on(
    'DELETE',
    '/cms/blocks/:id',
    guards.requireAdmin('content.manage'),
    requireIfMatch(),
    write,
  );
  router.openapi(adminCmsBlockDeleteRoute, async (c) => {
    const { reason } = c.req.valid('json') as { reason: string };
    const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
    settle(c, await store.deleteBlock(context, c.req.valid('param').id, expectedVersion(c)));
    return c.body(null, 204);
  });

  return router;
};
