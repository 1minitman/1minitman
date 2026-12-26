import { fieldErrorsFromIssues } from '@1minitman/contracts';
import { ADMIN_PERMISSION_EXTENSION } from '@1minitman/contracts/routes';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { AppEnv } from './context';
import {
  installedResponseCheck,
  recordRoute,
  refuseInProduction,
  responseCheckMiddleware,
} from './contract-check';
import { noteAdminRoutePermission } from '../auth/reason-exempt';
import { type DeriveContext, deriveResponses } from './derive-responses';
import { problemResponse } from './problem';

const newRouter = () =>
  new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (result.success) return;
      return problemResponse(c, 'validation', {
        errors: fieldErrorsFromIssues(result.error.issues),
      });
    },
  });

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

/**
 * Registers each `openapi()` route as its derived copy (P-0630, `deriveResponses`): the answers the
 * platform gives it are declared in the documents, and the route constant is never changed. Every
 * `basePath()` copy (a new instance) does the same, with the base path added to the context.
 */
const deriving = <R extends ReturnType<typeof newRouter>>(router: R, ctx: DeriveContext): R => {
  const register = router.openapi.bind(router);
  router.openapi = ((route, handler, hook) => {
    // P-1042 (TRX-818): the guard's reason check reads the route's documented permission.
    const permission = (route as { [ADMIN_PERMISSION_EXTENSION]?: unknown })[
      ADMIN_PERMISSION_EXTENSION
    ];
    if (ctx.surface === 'admin' && typeof permission === 'string') {
      noteAdminRoutePermission(
        `${route.method.toUpperCase()} ${ctx.basePath ?? ''}${route.path}`,
        permission,
      );
    }
    return register(deriveResponses(route, ctx), handler, hook);
  }) as typeof router.openapi;
  const basePath = router.basePath.bind(router);
  router.basePath = ((path: string) =>
    deriving(basePath(path), {
      ...ctx,
      basePath: `${ctx.basePath ?? ''}${path}`,
    })) as typeof router.basePath;
  return router;
};

/**
 * Every module builds its router with this factory so validation failures always come back as
 * problem+json, in the same shape, on every surface. `ctx` says where it serves (a surface router
 * passes its surface and, for members, the read-only guard's exempt routes).
 *
 * With the test-only response check installed (P-0616), each `openapi()` route is recorded and every
 * response checked against it. The recording sits inside the derivation, so the check records the
 * route as registered, with its derived answers (P-0630): a 422, 429 or 503 the platform gives is
 * declared, not a violation.
 */
export const createRouter = (ctx: DeriveContext = {}) => {
  const router = newRouter();
  const check = installedResponseCheck();
  refuseInProduction(check);
  if (!check) return deriving(router, ctx);
  router.use('*', responseCheckMiddleware(check));
  return deriving(recording(router), ctx);
};

export type Router = ReturnType<typeof createRouter>;
