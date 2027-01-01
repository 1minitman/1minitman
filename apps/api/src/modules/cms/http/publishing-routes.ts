import {
  adminCmsPreviewLinkCreateRoute,
  adminCmsPublishRunListRoute,
  publicContentExportRoute,
  publicContentPreviewRoute,
} from '@1minitman/contracts/routes';
import { createHash } from 'node:crypto';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import { problemResponse } from '../../../platform/http/problem';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { Logger } from '../../../platform/logger';
import { auditContextFrom } from '../../admin-access';
import { isBuildToken, signPreviewToken, verifyPreviewToken } from '../domain/preview-token';
import type { PublicContentStore } from '../infrastructure/public-content-store';
import { isCursorInstant } from '../infrastructure/cms-store';
import type { PublishingStore } from '../infrastructure/publishing-store';

/*
 * MOD-15-API-07 (P-0856; TRX-630; TRX-021, TRX-023; GAP-MOD15-02, GAP-MOD15-07, GAP-MOD15-12).
 *
 * Public (`/public/v1`, the member and public API login): the build's content export behind the
 * read-only build token, and a preview link's draft behind its signed token. Each token is checked
 * before the database is asked anything, and the database answers only through migration 0253's
 * two definers (public fields only). No admin login serves a public route (coordinator, 23 Dec).
 *
 * Admin (`/admin/v1`): a preview link (`content.manage`, audited) and the publish runs list with
 * P-0853's carried line: while no site deployer is configured, queued runs wait and the list says
 * so.
 */

/** The 401 detail of the export: says nothing of what was wrong with the token. */
const NOT_THE_BUILD = 'The request does not carry the build token';

/** P-0853's carried line (GAP-MOD15-07), shown above the runs while no deployer is configured. */
export const DEPLOYER_NOT_CONFIGURED =
  'The site deployer is not configured: queued runs wait until it is (MOD-15-OPS-01).';

export interface CmsPublicContentDeps {
  /** CMS_BUILD_TOKEN; empty or absent: the export answers 503. */
  buildToken?: string;
  /** CMS_PREVIEW_SECRET; empty or absent: a preview answers 503. */
  previewSecret?: string;
  /** Absent (documents, tests of other surfaces): 503. */
  store?: PublicContentStore;
  logger?: Logger;
  /** Unix seconds; the clock in tests. */
  nowSeconds?: () => number;
}

const clock = () => Math.floor(Date.now() / 1000);

export const mountCmsPublicContentRoutes = (router: Router, deps: CmsPublicContentDeps) => {
  const now = deps.nowSeconds ?? clock;

  router.on('GET', '/content/export', async (c, next) => {
    if (!deps.buildToken || !deps.store) return problemResponse(c, 'dependency_unavailable');
    if (!isBuildToken(deps.buildToken, c.req.header('authorization'))) {
      return problemResponse(c, 'unauthenticated', { detail: NOT_THE_BUILD });
    }
    await next();
  });
  router.openapi(publicContentExportRoute, async (c) => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    const { locale } = c.req.valid('query');
    const items = await deps.store.exportFor(locale);
    const body = {
      locale,
      generated_at: new Date(now() * 1000).toISOString(),
      items,
    };
    // Over the items only, so an unchanged site keeps its ETag from one build to the next.
    const etag = createHash('sha256').update(JSON.stringify(items)).digest('base64url');
    deps.logger?.info('content export served', { locale, items: items.length });
    c.header('Cache-Control', 'no-store');
    c.header('ETag', `"${etag}"`);
    return c.json(body as never, 200);
  });

  router.on('GET', '/preview/:token', async (c, next) => {
    if (!deps.previewSecret || !deps.store) return problemResponse(c, 'dependency_unavailable');
    await next();
  });
  router.openapi(publicContentPreviewRoute, async (c) => {
    if (!deps.previewSecret || !deps.store) throw new ProblemError('dependency_unavailable');
    c.header('Cache-Control', 'no-store');
    c.header('X-Robots-Tag', 'noindex');
    // One answer whichever check failed: malformed, wrongly signed, expired, or no such draft.
    const claims = verifyPreviewToken(deps.previewSecret, c.req.valid('param').token, now());
    const item = claims
      ? await deps.store.preview(claims.entityType, claims.id, claims.locale)
      : null;
    if (!claims || !item) throw new ProblemError('not_found');
    return c.json(
      {
        entity_type: item.entity_type,
        id: claims.id,
        locale: claims.locale,
        status: item.status,
        data: item.data,
        expires_at: new Date(claims.expiresAt * 1000).toISOString(),
      } as never,
      200,
    );
  });
  return router;
};

export interface CmsPublishingAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** CMS_PREVIEW_SECRET; empty or absent: creating a link answers 503. */
  previewSecret?: string;
  /** CMS_PREVIEW_ORIGIN (P-1442, TRX-1217); empty or absent: a link has no `url`. */
  previewOrigin?: string;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  store?: PublishingStore;
  /**
   * Whether the worker's `site.publish` has the real website deployer. P-1426 (TRX-1201): read at
   * each request from the worker's heartbeat (`createSiteDeployerCheck`), since the deployer's
   * settings live on the worker only; a fixed value in tests. Absent: not configured.
   */
  deployerConfigured?: boolean | (() => Promise<boolean>);
  nowSeconds?: () => number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const encodeCursor = (queuedAt: string, id: string) =>
  Buffer.from(JSON.stringify({ l: 'cms_publish_runs', v: [queuedAt, id] }), 'utf8').toString(
    'base64url',
  );
const decodeCursor = (cursor: string | undefined) => {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    if (parsed.l === 'cms_publish_runs' && Array.isArray(parsed.v) && parsed.v.length === 2) {
      const [queuedAt, id] = parsed.v as unknown[];
      if (
        typeof queuedAt === 'string' &&
        isCursorInstant(queuedAt) &&
        typeof id === 'string' &&
        UUID.test(id)
      ) {
        return { queuedAt, id };
      }
    }
  } catch {
    // Refused below.
  }
  throw new ProblemError('validation', {
    errors: [{ path: 'cursor', code: 'invalid_format', message: 'Not a cursor of this list' }],
  });
};

export const mountCmsPublishingAdminRoutes = (router: Router, deps: CmsPublishingAdminDeps) => {
  const { guards } = deps;
  const now = deps.nowSeconds ?? clock;
  const write = idempotent(deps.idempotency);

  router.on('POST', '/cms/preview-links', guards.requireAdmin('content.manage'), write);
  router.openapi(adminCmsPreviewLinkCreateRoute, async (c) => {
    if (!deps.store || !deps.previewSecret) throw new ProblemError('dependency_unavailable');
    const { reason, entity_type, id, locale } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'content.manage', reason });
    const expiresAt = await deps.store.createPreviewLink(
      context,
      { entityType: entity_type, id, locale },
      now(),
    );
    if (expiresAt === null) throw new ProblemError('not_found');
    const token = signPreviewToken(deps.previewSecret, {
      entityType: entity_type,
      id,
      locale,
      expiresAt,
    });
    return c.json(
      {
        token,
        path: `/public/v1/preview/${token}`,
        ...(deps.previewOrigin ? { url: `${deps.previewOrigin}/preview/${token}` } : {}),
        expires_at: new Date(expiresAt * 1000).toISOString(),
      } as never,
      201,
    );
  });

  router.on('GET', '/cms/publish-runs', guards.requireAdmin('content.manage'));
  router.openapi(adminCmsPublishRunListRoute, async (c) => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    const query = c.req.valid('query');
    const after = decodeCursor(query.cursor);
    const rows = await deps.store.listRuns({
      limit: query.limit,
      ...(query.status ? { status: query.status } : {}),
      ...(after ? { after } : {}),
    });
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    const more = rows.length > query.limit && last !== undefined;
    const items = page.map(({ cursorAt: _cursor, ...run }) => run);
    const configured =
      typeof deps.deployerConfigured === 'function'
        ? await deps.deployerConfigured()
        : (deps.deployerConfigured ?? false);
    return c.json(
      {
        items,
        next_cursor: more ? encodeCursor(last.cursorAt, last.id) : null,
        prev_cursor: null,
        has_more: more,
        deployer: { configured, notice: configured ? null : DEPLOYER_NOT_CONFIGURED },
      } as never,
      200,
    );
  });
  return router;
};
