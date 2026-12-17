import { fieldErrorsFromIssues } from '@1minitman/contracts';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { AppEnv } from './context';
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

/**
 * Registers each `openapi()` route as its derived copy (P-0630, `deriveResponses`): the answers the
 * platform gives it are declared in the documents, and the route constant is never changed. Every
 * `basePath()` copy (a new instance) does the same, with the base path added to the context.
 */
const deriving = <R extends ReturnType<typeof newRouter>>(router: R, ctx: DeriveContext): R => {
  const register = router.openapi.bind(router);
  router.openapi = ((route, handler, hook) =>
    register(deriveResponses(route, ctx), handler, hook)) as typeof router.openapi;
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
 */
export const createRouter = (ctx: DeriveContext = {}) => deriving(newRouter(), ctx);

export type Router = ReturnType<typeof createRouter>;
