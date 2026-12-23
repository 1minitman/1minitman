import { errorMessageKey, isProblemCode } from '@1minitman/contracts';
import { t, type MessageKey } from './i18n';

/**
 * An API refusal, read from the problem document (1MM-STD-13 section 2.1). The app branches on
 * `reason`; it never shows the API's own English text.
 */
export interface ApiProblem {
  /** 0 when no answer arrived at all. */
  status: number;
  /** The error code, or `no_connection` / `bad_response` when there was no usable answer. */
  reason: string;
  /** When a lockout or a cooldown ends. */
  until?: string | undefined;
  triesLeft?: number | undefined;
  retryAfterSeconds?: number | undefined;
  requestId?: string | undefined;
  /** Field-level refusals of a `validation` problem: which field, and the code. */
  fields?: { path: string; code: string }[] | undefined;
}

export class ApiError extends Error {
  constructor(public readonly problem: ApiProblem) {
    super(problem.reason);
    this.name = 'ApiError';
  }
}

const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
const fieldsOf = (value: unknown) =>
  Array.isArray(value)
    ? value.flatMap((item: unknown) => {
        const { path, code } = (typeof item === 'object' && item !== null ? item : {}) as Record<
          string,
          unknown
        >;
        return typeof path === 'string' && typeof code === 'string' ? [{ path, code }] : [];
      })
    : undefined;
const whole = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;

/** Reads a problem body. Anything that is not one becomes `bad_response`. */
export const toProblem = (status: number, body: unknown): ApiProblem => {
  const source = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  return {
    status,
    reason: text(source.reason) ?? 'bad_response',
    until: text(source.until),
    triesLeft: whole(source.tries_left),
    retryAfterSeconds: whole(source.retry_after_seconds),
    requestId: text(source.request_id),
    fields: fieldsOf(source.errors),
  };
};

/**
 * Runs one API call and returns its data, or throws an `ApiError`. A request that never got an
 * answer (offline, blocked, DNS) is the problem `no_connection`.
 */
export const call = async <TData>(
  request: Promise<{ data?: TData; error?: unknown; response: Response }>,
): Promise<TData> => {
  let result: { data?: TData; error?: unknown; response: Response };
  try {
    result = await request;
  } catch {
    throw new ApiError({ status: 0, reason: 'no_connection' });
  }
  if (result.response.ok) return result.data as TData;
  throw new ApiError(toProblem(result.response.status, result.error));
};

export const problemOf = (error: unknown): ApiProblem =>
  error instanceof ApiError ? error.problem : { status: 0, reason: 'bad_response' };

/**
 * react-query's `retry` for a read: try again (twice) only when no answer came or the server
 * failed; a refusal (4xx) is shown at once (P-0904).
 */
export const retryUnlessRefused = (failures: number, error: unknown) => {
  const { status } = problemOf(error);
  return failures < 2 && (status === 0 || status >= 500);
};

/** The catalogue sentence for a refusal the screen has no wording of its own for. */
export const problemMessage = (problem: ApiProblem): string => {
  const { reason } = problem;
  if (reason === 'rate_limited') {
    return t('error.rate_limited', { seconds: problem.retryAfterSeconds ?? 1 });
  }
  const key: MessageKey =
    isProblemCode(reason) || reason === 'no_connection' || reason === 'bad_response'
      ? (errorMessageKey(reason) as MessageKey)
      : 'error.internal';
  return t(key, { request_id: problem.requestId ?? '' });
};
