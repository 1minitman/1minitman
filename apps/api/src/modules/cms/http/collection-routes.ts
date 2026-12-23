import {
  adminCmsAuthorCreateRoute,
  adminCmsAuthorGetRoute,
  adminCmsAuthorListRoute,
  adminCmsAuthorPatchRoute,
  adminCmsInvestorFinanceSignoffRoute,
  adminCmsJournalCategoryListRoute,
  adminCmsJournalCategoryPatchRoute,
  adminCmsPressLinkCheckRoute,
  adminCmsStoryConsentsRoute,
  adminCmsStoryWithdrawRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import type { AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { CmsStore, Row, StoreResult } from '../infrastructure/cms-store';
import type { CmsCollectionsStore } from '../infrastructure/collections-store';
import type { LinkChecker } from '../infrastructure/link-checker';

/*
 * The A29 collections' own routes (MOD-15-API-06a, P-0854; TRX-628): a press coverage item's link
 * check (rule 16), journal categories (sort and active only, Q4) and journal authors. The
 * workflow items (FAQs, press, journal articles) are mounted by `cms-routes.ts`. Reads need
 * `content.manage`; each write a reason, an `Idempotency-Key`, and on an existing row `If-Match`.
 * MOD-15-API-06b (P-0855; TRX-629) adds a story's partner confirmations and its withdrawal, and an
 * investor document's finance sign-off (`content.finance_signoff`, rule 17).
 */

export interface CmsCollectionAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  store?: CmsStore;
  collections?: CmsCollectionsStore;
  linkChecker?: LinkChecker;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));

const settle = <T>(result: StoreResult<T>): T => {
  if (result.ok) return result.value;
  const details: ProblemDetails = {
    ...(result.detail ? { detail: result.detail } : {}),
    ...(result.errors ? { errors: result.errors } : {}),
  } as ProblemDetails;
  throw new ProblemError(result.code, details);
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An author list cursor: the last row's name and id. */
const decodeAuthorCursor = (cursor: string | undefined) => {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    if (parsed.l === 'journal_authors' && Array.isArray(parsed.v) && parsed.v.length === 2) {
      const [name, id] = parsed.v as unknown[];
      if (typeof name === 'string' && typeof id === 'string' && UUID.test(id)) return { name, id };
    }
  } catch {
    // Refused below.
  }
  throw new ProblemError('validation', {
    errors: [{ path: 'cursor', code: 'invalid_format', message: 'Not a cursor of this list' }],
  });
};

const withETag = (c: Context<AppEnv>, row: Row) => {
  setETag(c, String(row.etag));
  return c.json(row as never, 200);
};
const createdWithETag = (c: Context<AppEnv>, row: Row) => {
  setETag(c, String(row.etag));
  return c.json(row as never, 201);
};

export const mountCmsCollectionAdminRoutes = (
  router: Router,
  deps: CmsCollectionAdminDeps,
): Router => {
  const { guards } = deps;
  const write = idempotent(deps.idempotency);

  // Rule 16: check a coverage item's link, then store what the check found. The request runs
  // outside the transaction; the store refuses the answer if the URL changed meanwhile.
  router.on(
    'POST',
    '/cms/press/:id/link-check',
    guards.requireAdmin('content.manage'),
    requireIfMatch(),
    write,
  );
  router.openapi(adminCmsPressLinkCheckRoute, async (c) => {
    if (!deps.store || !deps.linkChecker) return down();
    const { reason } = c.req.valid('json');
    const id = c.req.valid('param').id;
    const token = expectedVersion(c);
    const row = await deps.store.get('press_items', id);
    if (!row) throw new ProblemError('not_found');
    if (String(row.etag) !== token) {
      throw new ProblemError('precondition_failed', {
        detail: 'The resource changed since it was read.',
      });
    }
    if (row.kind !== 'coverage' || typeof row.url !== 'string') {
      throw new ProblemError('illegal_state', {
        detail: 'Only a coverage item with a URL has a link to check.',
      });
    }
    const check = await deps.linkChecker.check(row.url);
    const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
    const item = settle(
      await deps.store.recordLinkCheck(context, id, token, { url: row.url, ...check }),
    );
    setETag(c, String(item.etag));
    return c.json({ item, outcome: check.outcome } as never, 200);
  });

  // Journal categories: seeded; sort and active only.
  router.on('GET', '/cms/journal/categories', guards.requireAdmin('content.manage'));
  router.openapi(adminCmsJournalCategoryListRoute, async (c) => {
    if (!deps.collections) return down();
    return c.json({ items: await deps.collections.categories() } as never, 200);
  });

  router.on(
    'PATCH',
    '/cms/journal/categories/:id',
    guards.requireAdmin('content.manage'),
    requireIfMatch(),
    write,
  );
  router.openapi(adminCmsJournalCategoryPatchRoute, async (c) => {
    if (!deps.collections) return down();
    const { reason, ...fields } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
    const row = settle(
      await deps.collections.patchCategory(
        context,
        c.req.valid('param').id,
        expectedVersion(c),
        fields,
      ),
    );
    return withETag(c, row);
  });

  // Journal authors.
  router.on('GET', '/cms/authors', guards.requireAdmin('content.manage'));
  router.openapi(adminCmsAuthorListRoute, async (c) => {
    if (!deps.collections) return down();
    const query = c.req.valid('query');
    const after = decodeAuthorCursor(query.cursor);
    const page = await deps.collections.authors({
      limit: query.limit,
      ...(after ? { after } : {}),
      ...(query.is_active ? { isActive: query.is_active === 'true' } : {}),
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

  router.on('GET', '/cms/authors/:id', guards.requireAdmin('content.manage'));
  router.openapi(adminCmsAuthorGetRoute, async (c) => {
    if (!deps.collections) return down();
    const row = await deps.collections.author(c.req.valid('param').id);
    if (!row) throw new ProblemError('not_found');
    return withETag(c, row);
  });

  router.on('POST', '/cms/authors', guards.requireAdmin('content.manage'), write);
  router.openapi(adminCmsAuthorCreateRoute, async (c) => {
    if (!deps.collections) return down();
    const { reason, ...input } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
    return createdWithETag(c, settle(await deps.collections.createAuthor(context, input)));
  });

  router.on(
    'PATCH',
    '/cms/authors/:id',
    guards.requireAdmin('content.manage'),
    requireIfMatch(),
    write,
  );
  router.openapi(adminCmsAuthorPatchRoute, async (c) => {
    if (!deps.collections) return down();
    const { reason, ...fields } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
    return withETag(
      c,
      settle(
        await deps.collections.patchAuthor(
          context,
          c.req.valid('param').id,
          expectedVersion(c),
          fields,
        ),
      ),
    );
  });

  // A story's partner confirmations: first names and dates, never an email (P-0855).
  router.on('GET', '/cms/stories/:id/consents', guards.requireAdmin('content.manage'));
  router.openapi(adminCmsStoryConsentsRoute, async (c) => {
    if (!deps.store) return down();
    const items = await deps.store.storyConsents(c.req.valid('param').id);
    if (!items) throw new ProblemError('not_found');
    return c.json({ items } as never, 200);
  });

  // A couple's withdrawal of their story's consent (rule 8; P-0855).
  router.on(
    'POST',
    '/cms/stories/:id/withdraw',
    guards.requireAdmin('content.manage'),
    requireIfMatch(),
    write,
  );
  router.openapi(adminCmsStoryWithdrawRoute, async (c) => {
    if (!deps.store) return down();
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
    return withETag(
      c,
      settle(await deps.store.withdrawStory(context, c.req.valid('param').id, expectedVersion(c))),
    );
  });

  // The finance sign-off of an investor document's figures (rule 17, Q5; P-0855).
  router.on(
    'POST',
    '/cms/investors/:id/finance-signoff',
    guards.requireAdmin('content.finance_signoff'),
    requireIfMatch(),
    write,
  );
  router.openapi(adminCmsInvestorFinanceSignoffRoute, async (c) => {
    if (!deps.store) return down();
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'content.finance_signoff', reason });
    return withETag(
      c,
      settle(await deps.store.financeSignoff(context, c.req.valid('param').id, expectedVersion(c))),
    );
  });

  return router;
};
