import {
  CLIENT_ERROR_CODES,
  PROBLEM_CODES,
  ProblemSchema,
  errorMessageKey,
  isProblemCode,
  type ClientErrorCode,
  type FieldError,
  type ProblemCode,
  type RetryClass,
} from '@1minitman/contracts';

/**
 * The app's one error module (1MM-STD-13 section 6.1): every failed request becomes an
 * `AppError`, and screens branch on `reason` and `retry`, never on the HTTP status.
 */
export interface AppErrorDetails {
  /** A registry code, a client-side condition, or the raw `reason` of a newer API. */
  reason: string;
  /** Null when no response arrived. */
  status: number | null;
  /** Shown, copyable, on every generic error state; attached to crash reports. */
  requestId: string | null;
  retry: RetryClass;
  fields: readonly FieldError[];
  upsell: string | null;
  until: string | null;
  retryAfterSeconds: number | null;
  /** Wrong-code tries still allowed (`tries_left` on `code_wrong`); null when not given. */
  triesLeft?: number | null;
  /** A quota's size and what is used of it (`limit`, `used` on `quota_exhausted`); null when not given. */
  limit?: number | null;
  used?: number | null;
}

export class AppError extends Error implements AppErrorDetails {
  readonly reason: string;
  readonly status: number | null;
  readonly requestId: string | null;
  readonly retry: RetryClass;
  readonly fields: readonly FieldError[];
  readonly upsell: string | null;
  readonly until: string | null;
  readonly retryAfterSeconds: number | null;
  readonly triesLeft: number | null;
  readonly limit: number | null;
  readonly used: number | null;

  constructor(details: AppErrorDetails) {
    // The message is for logs and crash reports: a code and an id, never a person's data.
    super(`${details.reason}${details.requestId ? ` (${details.requestId})` : ''}`);
    this.name = 'AppError';
    this.reason = details.reason;
    this.status = details.status;
    this.requestId = details.requestId;
    this.retry = details.retry;
    this.fields = details.fields;
    this.upsell = details.upsell;
    this.until = details.until;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.triesLeft = details.triesLeft ?? null;
    this.limit = details.limit ?? null;
    this.used = details.used ?? null;
  }
}

export const isAppError = (value: unknown): value is AppError => value instanceof AppError;

const CLIENT_RETRY: Record<ClientErrorCode, RetryClass> = {
  // Both are shown with Retry (1MM-STD-13 section 4.2).
  no_connection: 'backoff',
  timeout: 'backoff',
  // Repeating the request returns the same unreadable answer.
  bad_response: 'never',
};

/** A condition with no HTTP response, or one the client could not read. */
export const clientError = (
  reason: ClientErrorCode,
  extra: { status?: number; requestId?: string | null } = {},
): AppError =>
  new AppError({
    reason,
    status: extra.status ?? null,
    requestId: extra.requestId ?? null,
    retry: CLIENT_RETRY[reason],
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

/**
 * Turns an error response into an `AppError`. A `reason` this build does not know (a newer API)
 * is treated by status class: 4xx cannot succeed by repeating, 5xx may (section 6.1 rule 2).
 */
export const errorFromResponse = (
  status: number,
  body: unknown,
  requestIdHeader: string | null,
): AppError => {
  const parsed = ProblemSchema.safeParse(body);
  if (!parsed.success) {
    // An error status without a problem document (a proxy page, a cut-off body).
    return clientError('bad_response', { status, requestId: requestIdHeader });
  }
  const problem = parsed.data;
  const retry: RetryClass = isProblemCode(problem.reason)
    ? PROBLEM_CODES[problem.reason].retry
    : status >= 500
      ? 'backoff'
      : 'never';
  return new AppError({
    reason: problem.reason,
    status,
    requestId: problem.request_id,
    retry,
    fields: problem.errors ?? [],
    upsell: problem.upsell ?? null,
    until: problem.until ?? null,
    retryAfterSeconds: problem.retry_after_seconds ?? null,
    triesLeft: problem.tries_left ?? null,
    limit: problem.limit ?? null,
    used: problem.used ?? null,
  });
};

/** Anything thrown, as an `AppError`. A bug in our own code keeps its stack as the cause. */
export const toAppError = (thrown: unknown): AppError => {
  if (isAppError(thrown)) return thrown;
  const error = clientError('bad_response');
  error.cause = thrown;
  return error;
};

/** A copy that carries the code and ids only, for a report that must not include the cause. */
export const withoutCause = (error: AppError): AppError =>
  error.cause === undefined
    ? error
    : new AppError({
        reason: error.reason,
        status: error.status,
        requestId: error.requestId,
        retry: error.retry,
        fields: [],
        upsell: error.upsell,
        until: error.until,
        retryAfterSeconds: error.retryAfterSeconds,
        triesLeft: error.triesLeft,
        limit: error.limit,
        used: error.used,
      });

const isClientCode = (reason: string): reason is ClientErrorCode =>
  (CLIENT_ERROR_CODES as readonly string[]).includes(reason);

/**
 * The i18n key of the message a person reads. A code this build has no wording for uses the
 * `internal` wording (section 6.1 rule 2).
 */
export const messageKeyFor = (error: AppError) =>
  isProblemCode(error.reason) || isClientCode(error.reason)
    ? errorMessageKey(error.reason)
    : errorMessageKey('internal');

// Section 6.1 rule 4. Expected outcomes of normal use are not crash reports.
const ALWAYS_REPORTED: ReadonlySet<string> = new Set<ProblemCode | ClientErrorCode>([
  'internal',
  'bad_request',
  'bad_response',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'precondition_required',
]);

/** Whether the error goes to Sentry: the named codes, any other 5xx, and unknown codes. */
export const shouldReport = (error: AppError): boolean => {
  if (ALWAYS_REPORTED.has(error.reason)) return true;
  if (isClientCode(error.reason)) return false;
  if (!isProblemCode(error.reason)) return true;
  return error.status !== null && error.status >= 500 && error.reason !== 'maintenance';
};

/**
 * When a refused call may be tried again (P-1012, TRX-788), as a time in milliseconds: a pause
 * (423 `locked`) or a cooldown (409 `cooldown`) until its `until`, and a 429 `rate_limited` after
 * its `Retry-After`. Null for any other refusal, or when the answer gives no time.
 */
export const waitEndsAt = (error: AppError, now: number): number | null => {
  if ((error.reason === 'locked' || error.reason === 'cooldown') && error.until) {
    const at = Date.parse(error.until);
    return Number.isNaN(at) ? null : at;
  }
  if (error.reason === 'rate_limited' && error.retryAfterSeconds !== null) {
    return now + error.retryAfterSeconds * 1000;
  }
  return null;
};

/**
 * Refusals that say the account's own state changed during the session (P-1012, X4): the member
 * guard answers `suspended` for a suspended or banned account and `deletion_state` for one whose
 * deletion is pending (contracts' memberStatusRefusal). The member is read again when one comes.
 */
export const STANDING_REFUSALS: ReadonlySet<string> = new Set(['suspended', 'deletion_state']);
