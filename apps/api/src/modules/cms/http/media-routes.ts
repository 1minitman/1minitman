import {
  adminCmsMediaCompleteRoute,
  adminCmsMediaListRoute,
  adminCmsMediaPatchRoute,
  adminCmsMediaReadRoute,
  adminCmsMediaReprocessRoute,
  adminCmsMediaUploadRoute,
} from '@1minitman/contracts/routes';
import { type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import { isCursorInstant, type Row } from '../infrastructure/cms-store';
import type { CmsMediaService, MediaQuery, MediaUploadInput } from '../infrastructure/media-store';

/*
 * `/admin/v1/cms/media` [ADM A28] (MOD-15-API-05, P-0769; TRX-544; plan rules 6 and 15), all under
 * `content.manage`, which requires a reason. Every write takes an `Idempotency-Key`; an edit names
 * the version it read (`If-Match`).
 */

const PERMISSION = 'content.manage';

export interface CmsMediaAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  media?: CmsMediaService;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwired: CmsMediaService = {
  upload: down,
  complete: down,
  reprocess: down,
  list: down,
  read: down,
  patch: down,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const decodeAfter = (cursor: string | undefined): MediaQuery['after'] => {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    if (parsed.l === 'media' && Array.isArray(parsed.v) && parsed.v.length === 2) {
      const [createdAt, id] = parsed.v as unknown[];
      // Checked here, so a forged cursor is a 422 and never reaches the timestamptz cast (#574).
      if (
        typeof createdAt === 'string' &&
        isCursorInstant(createdAt) &&
        typeof id === 'string' &&
        UUID.test(id)
      ) {
        return { createdAt, id };
      }
    }
  } catch {
    // Refused below.
  }
  throw new ProblemError('validation', {
    errors: [{ path: 'cursor', code: 'invalid_format', message: 'Not a cursor of this list' }],
  });
};

export const mountCmsMediaAdminRoutes = (router: Router, deps: CmsMediaAdminDeps): Router => {
  const media = deps.media ?? unwired;
  const write = idempotent(deps.idempotency);
  const guard = deps.guards.requireAdmin(PERMISSION);

  router.on('POST', '/cms/media/upload-url', guard, write);
  router.openapi(adminCmsMediaUploadRoute, async (c) => {
    const { reason, ...input } = c.req.valid('json') as MediaUploadInput & { reason: string };
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    return c.json((await media.upload(context, input)) as never, 201);
  });

  router.on('POST', '/cms/media/:id/complete', guard, write);
  router.openapi(adminCmsMediaCompleteRoute, async (c) => {
    const { reason } = c.req.valid('json') as { reason: string };
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const item = await media.complete(context, c.req.valid('param').id);
    setETag(c, String(item.etag));
    return c.json(item as never, 200);
  });

  // P-0857 (TRX-631): an item cms.media.process gave up on goes back in its queue.
  router.on('POST', '/cms/media/:id/reprocess', guard, write);
  router.openapi(adminCmsMediaReprocessRoute, async (c) => {
    const { reason } = c.req.valid('json') as { reason: string };
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const item = await media.reprocess(context, c.req.valid('param').id);
    setETag(c, String(item.etag));
    return c.json(item as never, 200);
  });

  router.on('GET', '/cms/media', guard);
  router.openapi(adminCmsMediaListRoute, async (c) => {
    const query = c.req.valid('query') as {
      limit: number;
      cursor?: string;
      kind?: string;
      licence?: string;
      status?: string;
      archived?: 'true' | 'false';
      expiring_before?: string;
    };
    const page = await media.list({
      limit: query.limit,
      after: decodeAfter(query.cursor),
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.licence ? { licence: query.licence } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.archived ? { archived: query.archived === 'true' } : {}),
      ...(query.expiring_before ? { expiringBefore: query.expiring_before } : {}),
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

  router.on('GET', '/cms/media/:id', guard);
  router.openapi(adminCmsMediaReadRoute, async (c) => {
    const item = await media.read(c.req.valid('param').id);
    setETag(c, String(item.etag));
    return c.json(item as never, 200);
  });

  router.on('PATCH', '/cms/media/:id', guard, requireIfMatch(), write);
  router.openapi(adminCmsMediaPatchRoute, async (c) => {
    const { reason, ...fields } = c.req.valid('json') as Row & { reason: string };
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const item = await media.patch(context, c.req.valid('param').id, expectedVersion(c), fields);
    setETag(c, String(item.etag));
    return c.json(item as never, 200);
  });

  return router;
};
