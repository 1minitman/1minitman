import { publicConfigRoute } from '@1minitman/contracts/routes';
import type { MiddlewareHandler } from 'hono';
import { cacheFor } from '../../../platform/http/cache';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import type { SiteConfig } from '../application/site-config';

/** The edge and browser life of `GET /public/v1/config` (TRX-021: edge-cached 60 s). */
export const PUBLIC_CONFIG_CACHE_CONTROL = 'public, max-age=60';

/**
 * Stands in where no config source is wired (documents, tests of other surfaces): every read
 * answers 503 `dependency_unavailable`, so the route is still declared and never guesses.
 */
export const unavailableSiteConfig: SiteConfig = {
  read: () => Promise.reject(new ProblemError('dependency_unavailable')),
  formGate: () => Promise.reject(new ProblemError('dependency_unavailable')),
};

/** `GET /public/v1/config` (MOD-02-API-03). */
export const mountSiteConfigRoutes = (router: Router, deps: { siteConfig: SiteConfig }): Router => {
  router.openapi(publicConfigRoute, async (c) => {
    const body = await deps.siteConfig.read();
    cacheFor(c, PUBLIC_CONFIG_CACHE_CONTROL);
    return c.json(body, 200);
  });
  return router;
};

/**
 * The maintenance guard for a website form endpoint (plan §4.3 rule 13, [WEB W06], OD-32). While
 * the website is in maintenance it answers 503 `maintenance` with `Retry-After`, unless `form`
 * is in `site_settings.maintenance.exempt_forms` (the safety report). Attach it to each form
 * route, before the work: `router.use(path, websiteFormGuard(siteConfig, 'contact'))`.
 */
export const websiteFormGuard =
  (siteConfig: SiteConfig, form: string): MiddlewareHandler<AppEnv> =>
  async (_c, next) => {
    const gate = await siteConfig.formGate(form);
    if (!gate.open) {
      throw new ProblemError('maintenance', {
        retry_after_seconds: gate.retryAfterSeconds,
        detail: 'Website forms are paused for maintenance.',
      });
    }
    await next();
  };
