import { errorMessageKey, isFieldCode, isProblemCode, type FieldCode } from '@1minitman/contracts';
import { t, type MessageKey } from './i18n';

/**
 * An API refusal, read from the problem document (1MM-STD-13 section 2.1). The console
 * branches on `reason` and, where the API gives one, on `cause`; it never shows the API's
 * own English text.
 */
export interface ApiProblem {
  /** 0 when no answer arrived at all. */
  status: number;
  /** The error code, or `no_connection` / `bad_response` when there was no usable answer. */
  reason: string;
  /** A finer cause within the code (for example `invited` within `mfa_enrolment_required`). */
  cause?: string;
  /** When a lockout ends. */
  until?: string;
  triesLeft?: number;
  retryAfterSeconds?: number;
  requestId?: string;
  /** A refused limit and how much of it is used (a role's holder limit, A05 rule 5). */
  limit?: number;
  used?: number;
  /** The failed fields of a `validation` problem. */
  errors: { path: string; code: FieldCode | undefined }[];
}

export class ApiError extends Error {
  constructor(public readonly problem: ApiProblem) {
    super(problem.reason);
    this.name = 'ApiError';
  }
}

const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
const whole = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;

/** Reads a problem body. Anything that is not one becomes `bad_response`. */
export const toProblem = (status: number, body: unknown): ApiProblem => {
  const source = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const reason = text(source.reason);
  const errors = Array.isArray(source.errors)
    ? source.errors.flatMap((item: unknown) => {
        const entry =
          typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {};
        const path = text(entry.path);
        return path === undefined
          ? []
          : [{ path, code: isFieldCode(entry.code) ? entry.code : undefined }];
      })
    : [];
  return {
    status,
    reason: reason ?? 'bad_response',
    cause: text(source.cause),
    until: text(source.until),
    triesLeft: whole(source.tries_left),
    retryAfterSeconds: whole(source.retry_after_seconds),
    requestId: text(source.request_id),
    limit: whole(source.limit),
    used: whole(source.used),
    errors,
  };
};

/**
 * Runs one API call and returns its data, or throws an `ApiError`. A request that never got
 * an answer (offline, blocked, DNS) is the problem `no_connection`.
 */
export const call = async <TData>(
  request: Promise<{ data?: TData; error?: unknown; response: Response }>,
): Promise<TData> => {
  let result: { data?: TData; error?: unknown; response: Response };
  try {
    result = await request;
  } catch {
    throw new ApiError({ status: 0, reason: 'no_connection', errors: [] });
  }
  if (result.response.ok) return result.data as TData;
  throw new ApiError(toProblem(result.response.status, result.error));
};

export const problemOf = (error: unknown): ApiProblem =>
  error instanceof ApiError ? error.problem : { status: 0, reason: 'bad_response', errors: [] };

/** The catalogue sentence for a refusal the screen has no wording of its own for. */
export const problemMessage = (problem: ApiProblem): string => {
  const { reason } = problem;
  // A key the API will not answer twice (a secret is never stored): the action starts again,
  // with a new key, which the caller's next press makes.
  if (reason === 'idempotency_key_reused') return t('admin.security.start_again');
  if (reason === 'rate_limited') {
    return t('error.rate_limited', { seconds: problem.retryAfterSeconds ?? 1 });
  }
  const key: MessageKey =
    isProblemCode(reason) || reason === 'no_connection' || reason === 'bad_response'
      ? (errorMessageKey(reason) as MessageKey)
      : 'error.internal';
  return t(key, { request_id: problem.requestId ?? '' });
};
