import { memberConfigRoute } from '@1minitman/contracts/routes';
import { cacheFor } from '../../../platform/http/cache';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { ConfigBootstrapReader } from '../application/bootstrap';

/**
 * `GET /v1/config` (MOD-02-API-02). No sign-in: it is the first call, before consent. Every
 * caller is evaluated signed out until MOD-03 verifies member tokens (TRX-128 (3)), so the answer
 * depends only on the query and can be cached at the edge for 60 s (MOD-02 plan §4.1).
 */
export const mountConfigRoute = (router: Router, bootstrap: ConfigBootstrapReader): Router => {
  router.openapi(memberConfigRoute, async (c) => {
    const query = c.req.valid('query');
    const body = await bootstrap({
      platform: query.platform,
      version: query.version,
      ...(query.os_version !== undefined ? { osVersion: query.os_version } : {}),
    });
    cacheFor(c, 'public, max-age=60');
    return c.json(body, 200);
  });
  return router;
};

/** Mounted when the API runs without the config module (tests, tools): 503, never a guess. */
export const unwiredConfigBootstrap: ConfigBootstrapReader = () =>
  Promise.reject(new ProblemError('dependency_unavailable'));
