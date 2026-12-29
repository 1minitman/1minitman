import type { AppLocale } from '@1minitman/contracts';
import { publicLegalVersionsRoute } from '@1minitman/contracts/routes';
import { cacheFor } from '../../../platform/http/cache';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { MemberSetup } from '../application/member-setup';

// `GET /public/v1/legal/{kind}/versions` (MOD-16-API-01; GAP-MOD16-03, GAP-MOD16-19): W35's
// "Previous versions" on the public surface, as TRX-021 lists it (the Technical Reference's
// extensions log outranks the module plan's `/v1` path). No credential; cached at the edge for
// 60 s like `/public/v1/config`, so no rate-limit policy. Reads `legal_documents` alone.

export const PUBLIC_LEGAL_CACHE_CONTROL = 'public, max-age=60';

/** Without `setup` the route answers 503. */
export const mountPublicLegalRoutes = (router: Router, deps: { setup?: MemberSetup }): Router => {
  router.openapi(publicLegalVersionsRoute, async (c) => {
    if (!deps.setup) throw new ProblemError('dependency_unavailable');
    const { kind } = c.req.valid('param');
    const served = await deps.setup.listLegalVersions(kind, c.req.valid('query').locale ?? 'en');
    cacheFor(c, PUBLIC_LEGAL_CACHE_CONTROL);
    return c.json(
      {
        kind,
        locale: served.locale as AppLocale,
        versions: served.versions.map((document) => ({
          id: document.id,
          version: document.version,
          title: document.title,
          // Published rows only: `published_at` is set (the row's CHECK).
          published_at: document.publishedAt!.toISOString(),
          effective_at: document.effectiveAt?.toISOString() ?? null,
          is_material_change: document.isMaterialChange,
          change_summary: document.changeSummary,
        })),
      },
      200,
    );
  });
  return router;
};
