import { fieldErrorsFromIssues } from '@1minitman/contracts';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { AppEnv } from './context';
import {
  installedResponseCheck,
  recordRoute,
  refuseInProduction,
  responseCheckMiddleware,
} from './contract-check';
import { problemResponse } from './problem';

/**
 * Every module builds its router with this factory so validation failures
 * always come back as problem+json, in the same shape, on every surface.
 */
const newRouter = () =>
  new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (result.success) return;
      return problemResponse(c, 'validation', {
        errors: fieldErrorsFromIssues(result.error.issues),
      });
    },
  });

/**
 * With the test-only response check installed (P-0616), each `openapi()` route is recorded and
 * every response is checked against the route it reached; otherwise the router is untouched.
 */
export const createRouter = () => {
  const router = newRouter();
  const check = installedResponseCheck();
  refuseInProduction(check);
  if (!check) return router;
  router.use('*', responseCheckMiddleware(check));
  return recording(router);
};

/** Records each `openapi()` route, here and on every `basePath()` copy (a new instance). */
const recording = <R extends ReturnType<typeof newRouter>>(router: R): R => {
  const register = router.openapi.bind(router);
  router.openapi = ((route, handler, hook) => {
    recordRoute(route, handler);
    return register(route, handler, hook);
  }) as typeof router.openapi;
  const basePath = router.basePath.bind(router);
  router.basePath = ((path: string) => recording(basePath(path))) as typeof router.basePath;
  return router;
};

export type Router = ReturnType<typeof createRouter>;
