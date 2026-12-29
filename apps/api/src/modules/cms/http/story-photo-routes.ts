import {
  adminCmsStoryPhotoRemoveRoute,
  adminCmsStoryPhotosPromoteRoute,
} from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { CmsStoryPhotoService } from '../infrastructure/story-photos-store';

/*
 * `/admin/v1/cms/stories/{id}/photos` [ADM A29] (P-1187, TRX-961; GAP-MOD15-39): a story share's
 * photos promoted into its story, and one removed again before the story is published. Both under
 * `content.manage`, which requires a reason, with an `Idempotency-Key` and the story's `If-Match`.
 */

const PERMISSION = 'content.manage';

export interface CmsStoryPhotoAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): both routes refuse with 503. */
  photos?: CmsStoryPhotoService;
}

export const mountCmsStoryPhotoAdminRoutes = (
  router: Router,
  deps: CmsStoryPhotoAdminDeps,
): Router => {
  /** Absent (documents, tests of other modules): 503. */
  const photos = (): CmsStoryPhotoService => {
    if (!deps.photos) throw new ProblemError('dependency_unavailable');
    return deps.photos;
  };
  const guard = deps.guards.requireAdmin(PERMISSION);
  const write = idempotent(deps.idempotency);

  router.on('POST', '/cms/stories/:id/photos', guard, requireIfMatch(), write);
  router.openapi(adminCmsStoryPhotosPromoteRoute, async (c) => {
    const { reason, ...input } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const result = await photos().promote(
      context,
      c.req.valid('param').id,
      expectedVersion(c),
      input,
    );
    setETag(c, String(result.story.etag));
    return c.json(result as never, 200);
  });

  router.on('DELETE', '/cms/stories/:id/photos/:mediaId', guard, requireIfMatch(), write);
  router.openapi(adminCmsStoryPhotoRemoveRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const { id, mediaId } = c.req.valid('param');
    const story = await photos().unpromote(context, id, mediaId, expectedVersion(c));
    setETag(c, String(story.etag));
    return c.json(story as never, 200);
  });

  return router;
};
