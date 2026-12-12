import { REQUEST_ID_PATTERN } from '@1minitman/contracts';
import { createMiddleware } from 'hono/factory';
import type { Logger } from '../logger';
import type { AppEnv } from './context';
import { requestPathForOutput } from './problem';

/** Cloudflare's visitor city header, added by the zone's visitor location headers (TRX-182). */
export const EDGE_CITY_HEADER = 'cf-ipcity';

/**
 * Keeps `cf-ipcity` as `edgeCity` only when `trusted` (`TRUST_EDGE_CITY_HEADER`). Cloudflare's
 * documentation does not say it drops a client's own `cf-ipcity`, so until the owner has checked
 * that the zone writes it over (GAP-MOD03-90), the header is ignored and no city is recorded.
 */
export const edgeCity = (options: { trusted: boolean }) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (options.trusted) {
      const value = c.req.header(EDGE_CITY_HEADER);
      if (value !== undefined) c.set('edgeCity', value);
    }
    await next();
  });

/** A request id on every response and log line. A well-formed inbound id is kept. */
export const requestContext = (logger: Logger) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const inbound = c.req.header('x-request-id');
    const requestId = inbound && REQUEST_ID_PATTERN.test(inbound) ? inbound : crypto.randomUUID();
    c.set('requestId', requestId);
    c.set('logger', logger.child({ request_id: requestId }));
    c.header('X-Request-Id', requestId);

    const started = performance.now();
    await next();
    // Path only: query strings can carry personal data.
    c.get('logger').info('request', {
      method: c.req.method,
      path: requestPathForOutput(c),
      status: c.res.status,
      duration_ms: Math.round(performance.now() - started),
    });
  });
