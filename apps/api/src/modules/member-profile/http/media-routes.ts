import {
  mediaCompleteRoute,
  mediaDeleteRoute,
  mediaMainRoute,
  mediaOrderRoute,
  mediaRestoreRoute,
  mediaReviewRequestRoute,
  mediaUploadUrlRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { MediaService } from '../application/media';
import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../../../platform/http/context';

export interface MediaRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  media?: MediaService;
}

/**
 * The member's media (MOD-04-API-04; plan §4.1). Active and restricted members (the default
 * guard). The analytics names of §4.1 are client events (`POST /v1/events`), sent by the app with
 * these calls; the API does not send them itself.
 */
export const mountMediaRoutes = (router: Router, deps: MediaRoutesDeps): Router => {
  const need = () => {
    if (!deps.media) throw new ProblemError('dependency_unavailable');
    return deps.media;
  };
  const member = deps.guards.requireMember();
  const memberId = (c: Parameters<typeof currentMember>[0]) => currentMember(c).memberId;
  // Slots in these answers carry short-lived signed URLs (P-0407): never cached past expiry.
  const noStore = createMiddleware<AppEnv>(async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  router.use('/media/*', noStore);
  router.use('/me/media/*', noStore);

  // The rate limit is the first check after sign-in (rule order of the upload-url row).
  router.on('POST', '/media/upload-url', member, rateLimit(deps.rateLimits, 'media.upload'));
  router.openapi(mediaUploadUrlRoute, async (c) =>
    c.json(await need().uploadUrl(memberId(c), c.req.valid('json')), 200),
  );

  // P-1055 (TRX-831): each complete streams the stored object through SHA-256 (up to the upload
  // cap), so it is capped per member, after sign-in.
  router.on('POST', '/media/:id/complete', member, rateLimit(deps.rateLimits, 'media.complete'));
  router.openapi(mediaCompleteRoute, async (c) =>
    c.json((await need().complete(memberId(c), c.req.valid('param').id)) as never, 200),
  );

  router.on('POST', '/media/:id/review-request', member);
  router.openapi(mediaReviewRequestRoute, async (c) =>
    c.json(await need().requestReview(memberId(c), c.req.valid('param').id), 200),
  );

  router.on('PATCH', '/me/media/order', member);
  router.openapi(mediaOrderRoute, async (c) =>
    c.json({ media: await need().order(memberId(c), c.req.valid('json').order) } as never, 200),
  );

  router.on('PUT', '/me/media/main', member);
  router.openapi(mediaMainRoute, async (c) =>
    c.json(
      { media: await need().setMain(memberId(c), c.req.valid('json').media_id) } as never,
      200,
    ),
  );

  router.on('DELETE', '/me/media/:id', member);
  router.openapi(mediaDeleteRoute, async (c) =>
    c.json(await need().remove(memberId(c), c.req.valid('param').id), 200),
  );

  router.on('POST', '/me/media/:id/restore', member);
  router.openapi(mediaRestoreRoute, async (c) =>
    c.json((await need().restore(memberId(c), c.req.valid('param').id)) as never, 200),
  );

  return router;
};
