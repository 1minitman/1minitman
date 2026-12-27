import { REQUEST_ID_PATTERN, SURFACES, WEBHOOKS_BASE_PATH } from '@1minitman/contracts';
import { errorSummary, framesOnly } from '@1minitman/redaction';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { Logger } from '../logger';
import { routeKeyOf } from '../observability/observe';
import { NO_STORE } from './cache';
import type { AppEnv, RequestProblem } from './context';
import { currentProblem, requestPathForOutput } from './problem';

/**
 * P-1116 (TRX-890): `Cache-Control: no-store` unless the route chose otherwise. Registered first
 * in `createApp`, so its code after `next()` runs for every response: a route's own, an early
 * refusal by a later middleware (origin lock, edge gate, guard, rate or body limit, validation),
 * `notFound` and `onError`. A response of 400 or more is always `no-store`, even if the route set
 * a cacheable value before it failed; a response under 400 keeps a value the route set (through
 * `cacheFor`, or `no-cache` from Hono's `streamSSE`).
 */
export const defaultNoStore = () =>
  createMiddleware<AppEnv>(async (c, next) => {
    await next();
    if (c.res.status >= 400 || !c.res.headers.has('Cache-Control')) {
      c.header('Cache-Control', NO_STORE);
    }
  });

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

/** The API's surfaces as a log line names them (1MM-STD-13 section 7.3). */
export type LogSurface = 'member' | 'public' | 'admin' | 'webhooks' | 'system';

const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`);

/** The surface a path belongs to, from its prefix; anything else (`/health`) is `system`. */
export const surfaceOf = (path: string): LogSurface => {
  if (under(path, SURFACES.admin.basePath)) return 'admin';
  if (under(path, SURFACES.public.basePath)) return 'public';
  if (under(path, SURFACES.member.basePath)) return 'member';
  if (under(path, WEBHOOKS_BASE_PATH)) return 'webhooks';
  return 'system';
};

type Level = 'info' | 'warn' | 'error';

/**
 * The level of a request's line (1MM-STD-13 section 7.3): `error` for an unexpected 5xx, `warn`
 * for `token_reuse` and for 401/403 on the admin surface, `info` otherwise (an expected 503 too).
 */
export const requestLevel = (problem: RequestProblem | undefined, surface: LogSurface): Level => {
  if (!problem) return 'info';
  if (problem.status >= 500) return problem.expected ? 'info' : 'error';
  if (problem.code === 'token_reuse') return 'warn';
  if (surface === 'admin' && (problem.status === 401 || problem.status === 403)) return 'warn';
  return 'info';
};

/**
 * The problem's members on the request line: its `reason`, its log-only `fields`, and, for an
 * unexpected 5xx, the thrown error's message and stack, redacted as `errorHandler` redacts them (a
 * failed query's message holds its parameters, P-0468). An admin 401/403 that a handler raised
 * after the guard let it through names the guard's own session principal.
 */
const problemFields = (
  c: Context<AppEnv>,
  problem: RequestProblem,
  level: Level,
  surface: LogSurface,
): Record<string, unknown> => {
  const fields: Record<string, unknown> = { ...problem.fields, reason: problem.code };
  const admin = c.get('admin');
  if (level === 'warn' && surface === 'admin' && admin && fields.admin_id === undefined) {
    fields.admin_id = admin.adminId;
    fields.admin_session_id = admin.sessionId;
  }
  if (level === 'error' && problem.error !== undefined) {
    const summary = errorSummary(problem.error);
    fields.error = summary.message ?? summary.name;
    if (summary.driver) fields.driver = summary.driver;
    if (summary.cause) fields.cause = summary.cause;
    const stack = summary.query
      ? framesOnly(problem.error)
      : problem.error instanceof Error
        ? problem.error.stack
        : undefined;
    if (stack !== undefined) fields.stack = stack;
  }
  return fields;
};

/**
 * A request id on every response and log line. A well-formed inbound id is kept. One `request`
 * line per request, after the handler, with the final status: for a problem it is the line of
 * 1MM-STD-13 section 7.3 (P-1088, TRX-864): `reason`, `surface`, `status`, the route template and
 * the problem's fields, at the level `requestLevel` gives.
 */
export const requestContext = (logger: Logger) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const inbound = c.req.header('x-request-id');
    const requestId = inbound && REQUEST_ID_PATTERN.test(inbound) ? inbound : crypto.randomUUID();
    c.set('requestId', requestId);
    c.set('logger', logger.child({ request_id: requestId }));
    c.header('X-Request-Id', requestId);

    const started = performance.now();
    await next();
    const problem = currentProblem(c);
    const surface = surfaceOf(c.req.path);
    const level = requestLevel(problem, surface);
    // Path only: query strings can carry personal data.
    c.get('logger')[level]('request', {
      method: c.req.method,
      path: requestPathForOutput(c),
      route: routeKeyOf(c),
      surface,
      status: c.res.status,
      duration_ms: Math.round(performance.now() - started),
      ...(problem ? problemFields(c, problem, level, surface) : {}),
    });
  });
