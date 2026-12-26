import { MEMBER_WS_PATH } from '@1minitman/contracts';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { matchedRoutes } from 'hono/route';
import { PROBLEM_CODES } from '@1minitman/contracts';
import type { AppEnv, RequestProblem } from '../http/context';
import { HTTPException } from 'hono/http-exception';
import { ProblemError } from '../errors';
import { currentProblem } from '../http/problem';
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

/**
 * The registry code of a problem response, read from the problem `problemResponse` recorded, so a
 * problem answered directly (a guard, the rate limiter) keeps its code too (P-1088). A 5xx with no
 * problem (`/ready` while degraded) counts as `internal`.
 */
const errorCode = (problem: RequestProblem | undefined, status: number): string | null => {
  if (status < 400) return null;
  if (problem) return problem.code;
  return status >= 500 ? 'internal' : null;
};

/** At most this many Sentry events per reason and route per minute, per instance. */
export const SENTRY_EVENTS_PER_MINUTE = 10;

/**
 * The Sentry cap (P-1088): an outage answers every request with the same 5xx, and without a cap
 * each one would be an event and spend the plan's quota. Counts per `reason route` in the current
 * minute; the map starts again each minute, so it stays small.
 */
export const createSentryCap = (now: () => number, limit = SENTRY_EVENTS_PER_MINUTE) => {
  let minute = -1;
  const counts = new Map<string, number>();
  return (reason: string, route: string): boolean => {
    const current = Math.floor(now() / 60_000);
    if (current !== minute) {
      minute = current;
      counts.clear();
    }
    const key = `${reason} ${route}`;
    const count = counts.get(key) ?? 0;
    if (count >= limit) return false;
    counts.set(key, count + 1);
    return true;
  };
};

/**
 * What Sentry gets for a handled 5xx: the code, the message and the stack only, never the
 * problem's extension members (`ProblemError.details`) or log-only fields.
 */
/** An error no code turned into a problem: `errorHandler` answered 500 `internal` for it. */
const unhandled = (problem: RequestProblem): boolean =>
  problem.error !== undefined &&
  !(problem.error instanceof ProblemError) &&
  !(problem.error instanceof HTTPException);

const reportable = (problem: RequestProblem): Error => {
  const source = problem.error;
  const message =
    source instanceof Error && source.message !== ''
      ? source.message
      : PROBLEM_CODES[problem.code].title;
  const error = new Error(`${problem.code}: ${message}`);
  error.name = 'ProblemError';
  if (source instanceof Error && source.stack !== undefined) {
    const header = source.message === '' ? source.name : `${source.name}: ${source.message}`;
    const frames = source.stack.startsWith(header) ? source.stack.slice(header.length) : '';
    error.stack = `${error.name}: ${error.message}${frames}`;
  }
  return error;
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
export const observe = ({ metrics, telemetry, now = Date.now }: ObserveOptions) => {
  const allow = createSentryCap(now);
  return createMiddleware<AppEnv>(async (c, next) => {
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
          const problem = currentProblem(c);
          // 1MM-STD-13 section 7.5 (P-1088): every unexpected 5xx goes to Sentry, handled or not;
          // an expected one (a state, not a fault) does not. Capped per reason and route.
          if (problem && problem.status >= 500 && !problem.expected) {
            if (allow(problem.code, routeKey)) {
              const tags = { request_id: requestId, route: routeKey, reason: problem.code };
              // An error the handler did not turn into a problem keeps its own grouping; a
              // problem groups by reason and route, so an outage is one issue.
              if (unhandled(problem)) {
                telemetry.captureException(problem.error, tags);
              } else {
                telemetry.captureException(reportable(problem), tags, {
                  fingerprint: [problem.code, routeKey],
                });
              }
            }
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
            errorCode: errorCode(problem, status),
            userAgentFamily: userAgentFamily(c.req.header('user-agent')),
          });
        } catch {
          // Observability never fails a request.
        }
      },
    );
  });
};
