import { PROBLEM_CODES, problemType, type Problem, type ProblemCode } from '@1minitman/contracts';
import { PROBLEM_CONTENT_TYPE } from '@1minitman/contracts/routes';
import type { Context, ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ProblemError, type ProblemDetails } from '../errors';
import type { AppEnv } from './context';
import { matchedRoutes } from 'hono/route';
import { errorSummary, framesOnly } from '@1minitman/redaction';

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

/** Writes `application/problem+json`; `instance` is the route template (see `requestPathForOutput`). */
export const problemResponse = (
  c: Context<AppEnv>,
  code: ProblemCode,
  details: ProblemDetails = {},
) => {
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

export const notFoundHandler: NotFoundHandler<AppEnv> = (c) => problemResponse(c, 'not_found');

export const errorHandler: ErrorHandler<AppEnv> = (error, c) => {
  if (error instanceof ProblemError) return problemResponse(c, error.code, error.details);
  if (error instanceof HTTPException) {
    const code = HTTP_EXCEPTION_CODES[error.status];
    if (code) return problemResponse(c, code);
  }
  // A failed query's message holds its parameters (P-0468): for one, only the driver code and the
  // cause's class are logged, and the stack keeps its frames, not the message line.
  const summary = errorSummary(error);
  c.get('logger').error('unhandled error', {
    error: summary.message ?? summary.name,
    ...(summary.driver ? { driver: summary.driver } : {}),
    ...(summary.cause ? { cause: summary.cause } : {}),
    stack: summary.query ? framesOnly(error.stack) : error.stack,
  });
  return problemResponse(c, 'internal');
};
