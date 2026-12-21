import { MEMBER_WS_PATH } from '@1minitman/contracts';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { matchedRoutes } from 'hono/route';
import { ProblemError } from '../errors';
import type { AppEnv } from '../http/context';
import { ipPrefix } from './ip-prefix';
import { userAgentFamily } from './user-agent';
import {
  ROLLUP_METHODS,
  UNKNOWN_COUNTRY,
  UNKNOWN_PLATFORM,
  type RequestMetrics,
  type RollupMethod,
} from './request-metrics';
import type { Telemetry } from './telemetry';

/**
 * The client's platform and version. No source names the headers that carry them:
 * **Recommendation** in GAP-MOD00-39. Only the `platform_t` values [SQL] and a semver are kept,
 * so a caller cannot write arbitrary text into the rollups.
 */
export const CLIENT_PLATFORM_HEADER = 'X-Client-Platform';
export const CLIENT_VERSION_HEADER = 'X-Client-Version';
const PLATFORMS = new Set(['ios', 'android', 'web']);
const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;

/** The country Cloudflare resolves at its edge; `XX` is its own "unknown". */
export const CLIENT_COUNTRY_HEADER = 'CF-IPCountry';

/** `route_key` of a request that matched no route, so random paths do not each get a row. */
export const UNMATCHED_ROUTE = 'unmatched';

/** Headers that carry the caller's trace, so the app's span and the API's join (TRX-097). */
export const TRACE_HEADERS = ['sentry-trace', 'baggage'] as const;

const METHODS = new Set<string>(ROLLUP_METHODS);

/** The matched route pattern (`/v1/things/:id`), never the concrete path. */
export const routeKeyOf = (c: Context): string => {
  const routes = matchedRoutes(c);
  for (let i = routes.length - 1; i >= 0; i -= 1) {
    const route = routes[i];
    // `use()` middleware is registered for ALL methods; the handler is the last specific one.
    if (route && route.method !== 'ALL') return route.path;
  }
  return UNMATCHED_ROUTE;
};

const rollupMethod = (c: Context, routeKey: string): RollupMethod | undefined => {
  const method = c.req.method.toUpperCase();
  if (method === 'GET' && routeKey === MEMBER_WS_PATH) return 'WS';
  // HEAD and OPTIONS (CORS preflight) are not in the table's CHECK [SQL]; they are not counted.
  return METHODS.has(method) ? (method as RollupMethod) : undefined;
};

const length = (value: string | undefined | null): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

/**
 * The country the edge reports for the caller (`CF-IPCountry`, DEC-009), upper-case alpha-2, or
 * null when unknown: missing, malformed, `XX` (no data) or `T1` (Tor, not a country).
 */
export const clientCountry = (c: Context): string | null =>
  countryCode(c.req.header(CLIENT_COUNTRY_HEADER));

/**
 * A country header's value as upper-case alpha-2, or null when unknown: missing, malformed, `XX`
 * (no data) or `T1` (Tor, not a country).
 */
export const countryCode = (header: string | undefined): string | null => {
  const value = header?.trim().toUpperCase();
  return value && /^[A-Z]{2}$/.test(value) && value !== 'XX' && value !== 'T1' ? value : null;
};

const country = (c: Context): string => {
  const value = c.req.header(CLIENT_COUNTRY_HEADER)?.trim().toUpperCase();
  return value && /^[A-Z]{2}$/.test(value) && value !== 'XX' ? value : UNKNOWN_COUNTRY;
};

/** The registry code of a problem response, read from the error that produced it. */
const errorCode = (c: Context, status: number): string | null => {
  if (status < 400) return null;
  if (c.error instanceof ProblemError) return c.error.code;
  return status >= 500 ? 'internal' : null;
};

export interface ObserveOptions {
  metrics: RequestMetrics;
  telemetry: Telemetry;
  /** Milliseconds since the epoch; replaced in tests. */
  now?: () => number;
}

/**
 * One middleware for each request's span, error report and rollup entry (MOD-00-API-09). It runs
 * after `requestContext()`, so the request id is known, and before everything else, so a refusal
 * by the origin lock or a rate limit is counted too. Recording is synchronous and cannot throw;
 * the write happens later in the flusher.
 */
export const observe = ({ metrics, telemetry, now = Date.now }: ObserveOptions) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const started = performance.now();
    const requestId = c.get('requestId');
    await telemetry.traceRequest(
      {
        method: c.req.method,
        requestId,
        headers: {
          sentryTrace: c.req.header(TRACE_HEADERS[0]),
          baggage: c.req.header(TRACE_HEADERS[1]),
        },
      },
      async (span) => {
        await next();
        try {
          const status = c.res.status;
          const routeKey = routeKeyOf(c);
          span.setRoute(c.req.method, routeKey);
          span.setStatus(status);
          // An error the handler did not turn into a problem: the error handler answered 500.
          if (c.error && !(c.error instanceof ProblemError) && status >= 500) {
            telemetry.captureException(c.error, { request_id: requestId, route: routeKey });
          }
          const method = rollupMethod(c, routeKey);
          if (!method) return;
          const platform = c.req.header(CLIENT_PLATFORM_HEADER)?.trim().toLowerCase();
          const version = c.req.header(CLIENT_VERSION_HEADER)?.trim();
          metrics.record({
            at: now(),
            requestId,
            routeKey,
            method,
            status,
            latencyMs: performance.now() - started,
            platform: platform && PLATFORMS.has(platform) ? platform : UNKNOWN_PLATFORM,
            country: country(c),
            bytesIn: length(c.req.header('content-length')),
            bytesOut: length(c.res.headers.get('content-length')),
            ipPrefix: ipPrefix(c.get('clientIp')),
            appVersion: version && SEMVER.test(version) ? version : null,
            errorCode: errorCode(c, status),
            userAgentFamily: userAgentFamily(c.req.header('user-agent')),
          });
        } catch {
          // Observability never fails a request.
        }
      },
    );
  });
