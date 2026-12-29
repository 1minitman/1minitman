import { PROBLEM_CODES, problemType, type Problem, type ProblemCode } from '@1minitman/contracts';
import { PROBLEM_CONTENT_TYPE } from '@1minitman/contracts/routes';
import type { Context, ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ProblemError, type ProblemDetails } from '../errors';
import type { AppEnv, RequestProblem } from './context';
import { matchedRoutes } from 'hono/route';
import { driverCode, errorSummary, framesOnly } from '@1minitman/redaction';

/** Builds the problem document for a registry code (1MM-STD-13 section 2.1). */
export const buildProblem = (
  code: ProblemCode,
  instance: string,
  requestId: string,
  details: ProblemDetails = {},
): Problem => {
  const { status, title } = PROBLEM_CODES[code];
  // The registry members come after `details`, so nothing a caller passes can change them.
  return {
    ...details,
    type: problemType(code),
    title,
    status,
    instance,
    request_id: requestId,
    reason: code,
  };
};

/**
 * The path to show in a response or a log line: the matched route's template
 * (`/admin/v1/invites/:token/accept`), never the concrete path, so a token, code or id carried in
 * the path is not echoed back or written to the logs (MOD-01-QA-followup-no-secrets-in-responses).
 * A request no route matches has no template and keeps its concrete path, without the query
 * string (query strings can carry personal data).
 */
export const requestPathForOutput = (c: Context<AppEnv>) => {
  const template = matchedRoutes(c).findLast((route) => route.method !== 'ALL')?.path;
  return template ?? c.req.path;
};

/** What a problem carries besides its body (P-1088, TRX-864); see `RequestProblem`. */
export interface ProblemOptions {
  /** Log-only ids from the server's session context; never in the body or Sentry. */
  fields?: Record<string, string>;
  /** A 5xx that describes a state, not a fault (`ProblemError`'s `expected`). */
  expected?: boolean;
  /** The error that was thrown, when one was. */
  error?: unknown;
}

/**
 * Writes `application/problem+json`; `instance` is the route template (see `requestPathForOutput`).
 * It also records the problem on the context (`problem`), so the request's log line, Sentry and
 * the rollup see every problem, thrown or answered directly (P-1088, TRX-864).
 */
export const problemResponse = (
  c: Context<AppEnv>,
  code: ProblemCode,
  details: ProblemDetails = {},
  options: ProblemOptions = {},
) => {
  const status = PROBLEM_CODES[code].status;
  // A 5xx answered directly (a guard's fail-closed refusal) has no error of its own: one made
  // here gives Sentry the stack of the place that answered.
  const error =
    options.error ??
    (status >= 500 ? new ProblemError(code, { detail: details.detail }) : undefined);
  c.set('problem', {
    code,
    status,
    ...(options.fields ? { fields: options.fields } : {}),
    expected: options.expected === true || code === 'maintenance',
    ...(error !== undefined ? { error } : {}),
  });
  const body = buildProblem(code, requestPathForOutput(c), c.get('requestId'), details);
  const headers: Record<string, string> = { 'Content-Type': PROBLEM_CONTENT_TYPE };
  if (body.retry_after_seconds !== undefined) {
    headers['Retry-After'] = String(body.retry_after_seconds);
  }
  return c.body(JSON.stringify(body), body.status as ContentfulStatusCode, headers);
};

/**
 * Hono raises HTTPException for conditions it detects itself (a body over the limit, a body
 * that is not JSON). Each status maps to the platform code for that condition. Codes that must
 * carry an extension member (`validation`, `locked`, `rate_limited`) are left out: an
 * HTTPException cannot supply it, so those statuses fall through to `internal` and are logged.
 */
const HTTP_EXCEPTION_CODES: Partial<Record<number, ProblemCode>> = {
  400: 'bad_request',
  401: 'unauthenticated',
  404: 'not_found',
  410: 'expired',
  412: 'precondition_failed',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  428: 'precondition_required',
  502: 'provider_error',
  503: 'dependency_unavailable',
  504: 'provider_timeout',
};

/**
 * The problem this request was answered with, or undefined. A problem recorded by a response that
 * was not sent (one guard of `requireAnyAdmin` refused, another let the request through) does not
 * count: its status must be the response's.
 */
export const currentProblem = (c: Context<AppEnv>): RequestProblem | undefined => {
  const problem = c.get('problem');
  return problem && problem.status === c.res.status ? problem : undefined;
};

/** PostgreSQL's `query_canceled`, raised when a statement passes `statement_timeout`. */
export const STATEMENT_TIMEOUT_SQLSTATE = '57014';

export const notFoundHandler: NotFoundHandler<AppEnv> = (c) => problemResponse(c, 'not_found');

export const errorHandler: ErrorHandler<AppEnv> = (error, c) => {
  if (error instanceof ProblemError) {
    return problemResponse(c, error.code, error.details, { error, expected: error.expected });
  }
  if (error instanceof HTTPException) {
    const code = HTTP_EXCEPTION_CODES[error.status];
    if (code) return problemResponse(c, code, {}, { error });
  }
  // A statement that ran past its pool's limit (P-1144, TRX-918; SQLSTATE 57014 `query_canceled`)
  // is the database being slow, not a bug in the route: 503 `dependency_unavailable`, an
  // unexpected one (reported). The driver's error is not passed on: only the fixed detail and the
  // SQLSTATE (a log-only field) leave this handler.
  if (driverCode(error) === STATEMENT_TIMEOUT_SQLSTATE) {
    return problemResponse(
      c,
      'dependency_unavailable',
      { detail: 'The database took too long to answer.' },
      { fields: { driver: STATEMENT_TIMEOUT_SQLSTATE } },
    );
  }
  // A failed query's message holds its parameters (P-0468): for one, only the driver code and the
  // cause's class are logged, and the stack keeps its frames, not the message line.
  const summary = errorSummary(error);
  c.get('logger').error('unhandled error', {
    error: summary.message ?? summary.name,
    ...(summary.driver ? { driver: summary.driver } : {}),
    ...(summary.cause ? { cause: summary.cause } : {}),
    stack: summary.query ? framesOnly(error) : error.stack,
  });
  return problemResponse(c, 'internal', {}, { error });
};
