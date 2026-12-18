import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import type { AppEnv } from './context';

/*
 * The test-only response check (GAP-MOD19-11, P-0616, TRX-401). The API test preload installs a
 * check; every router `createRouter()` builds then records each `openapi()` route and, after a
 * request, hands the response and the route it reached to the check. Nothing is installed outside
 * the tests, and a process with `NODE_ENV=production` refuses to build a router while one is.
 */

/** A route definition as `createRoute` builds it: what the check reads. */
export interface CheckedRoute {
  method: string;
  path: string;
  responses: Record<string | number, unknown>;
}

export type ResponseCheck = (route: CheckedRoute, c: Context<AppEnv>) => Promise<void>;

const CHECK = Symbol.for('1minitman.api.responseCheck');
type Holder = { [CHECK]?: ResponseCheck };

/** The installed check, if any (only the test preload installs one). */
export const installedResponseCheck = (): ResponseCheck | undefined =>
  (globalThis as Holder)[CHECK];

/** Installs (or with `undefined` removes) the check. Test preload and the check's own tests only. */
export const installResponseCheck = (check: ResponseCheck | undefined): void => {
  (globalThis as Holder)[CHECK] = check;
};

/** Hono keeps the handler of a mounted router under this key when it wraps it. */
const COMPOSED_HANDLER = '__COMPOSED_HANDLER';

/** Each `openapi()` handler with the route it serves, across every router. */
const routeOfHandler = new WeakMap<object, CheckedRoute>();

/** Records the route a handler serves, so the check can find it after the request. */
export const recordRoute = (route: CheckedRoute, handler: object): void => {
  routeOfHandler.set(handler, route);
};

/** Each request's response is checked once, by the innermost router that saw it. */
const checked = new WeakSet<object>();

/**
 * Refuses to run in production with a check installed: the hook exists for tests only.
 * Throws at router construction, so a misconfigured process fails at startup.
 */
export const refuseInProduction = (check: ResponseCheck | undefined): void => {
  if (check && process.env.NODE_ENV === 'production') {
    throw new Error('the test-only response check is installed in a production process');
  }
};

/** The middleware that runs the check after the route (or a guard before it) answered. */
export const responseCheckMiddleware =
  (check: ResponseCheck): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    await next();
    if (checked.has(c)) return;
    for (const { handler } of matchedRoutes(c)) {
      const route =
        routeOfHandler.get(handler) ??
        routeOfHandler.get((handler as unknown as Record<string, object>)[COMPOSED_HANDLER] ?? {});
      if (route) {
        checked.add(c);
        await check(route, c);
        return;
      }
    }
  };
