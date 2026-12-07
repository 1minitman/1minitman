import type { Environment } from '@1minitman/contracts';
import { createMiddleware } from 'hono/factory';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AppEnv } from '../http/context';
import { problemResponse } from '../http/problem';

/**
 * The header the admin edge Worker sets on every request it forwards from the console's origin
 * (TRX-009, GAP-MOD01-01). The sources fix the routing, not the header: decided in MOD-01-API-01.
 */
export const ADMIN_EDGE_HEADER = 'X-Admin-Edge';

export interface AdminEdgeGateOptions {
  appEnv: Environment;
  /** `ADMIN_EDGE_SECRET`. Empty outside `local` closes the admin surface. */
  secret: string;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Admin surface gate (TRX-009). `/admin/v1` is served only on the console's own origin
 * (`https://<admin host>/admin/v1/*`), where a Cloudflare Worker forwards it to the API with
 * `X-Admin-Edge`. The API host itself does not expose `/admin/v1`: outside `local`, a request
 * without the header's secret is answered 404 `not_found`, like a path that does not exist. An
 * empty secret fails closed, so a deploy without it serves no admin route rather than every
 * caller. In `local` the console's dev server proxies `/admin/v1` and nothing is refused.
 */
export const adminEdgeGate = ({ appEnv, secret }: AdminEdgeGateOptions) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (appEnv === 'local') return next();
    const presented = c.req.header(ADMIN_EDGE_HEADER);
    if (
      secret === '' ||
      presented === undefined ||
      !timingSafeEqual(digest(presented), digest(secret))
    ) {
      return problemResponse(c, 'not_found');
    }
    return next();
  });
