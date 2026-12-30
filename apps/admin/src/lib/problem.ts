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
  /** The read-only entitlement keys a matrix change named (A21, GAP-MOD10-92). */
  readOnlyKeys?: string[];
  /**
   * The failed fields of a `validation` problem. P-1206 (TRX-980): where a refusal has them (an
   * A17 regex pattern), the refused character's 0-based `position` and a finer `reason` code.
   */
  errors: { path: string; code: FieldCode | undefined; position?: number; reason?: string }[];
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
        if (path === undefined) return [];
        const position = whole(entry.position);
        const reason = text(entry.reason);
        return [
          {
            path,
            code: isFieldCode(entry.code) ? entry.code : undefined,
            ...(position !== undefined ? { position } : {}),
            ...(reason !== undefined ? { reason } : {}),
          },
        ];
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
    ...(Array.isArray(source.read_only_keys)
      ? { readOnlyKeys: source.read_only_keys.filter((key) => typeof key === 'string') }
      : {}),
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

/**
 * The console's own sentence for a refusal whose shared sentence speaks to a member ("Your
 * plan…", "…for this intro"), P-1016 (X7). Placeholder wording under GAP-MOD02-10 (English only;
 * `packages/i18n` `PLACEHOLDER_COPY`). A code not here keeps the shared sentence, which already
 * reads right to staff.
 */
export const ADMIN_PROBLEM_WORDING: Readonly<Record<string, MessageKey>> = {
  already_decided: 'admin.common.problem_already_decided',
  already_paid: 'admin.common.problem_already_paid',
  already_requested: 'admin.common.problem_already_requested',
  blocked: 'admin.common.problem_blocked',
  consent_missing: 'admin.common.problem_consent_missing',
  deletion_state: 'admin.common.problem_deletion_state',
  dependency_unavailable: 'admin.common.problem_dependency_unavailable',
  entitlement: 'admin.common.problem_entitlement',
  main_photo_required: 'admin.common.problem_main_photo_required',
  nickname_unavailable: 'admin.common.problem_nickname_unavailable',
  not_in_grace: 'admin.common.problem_not_in_grace',
  not_rendered: 'admin.common.problem_not_rendered',
  onboarding_incomplete: 'admin.common.problem_onboarding_incomplete',
  payment_declined: 'admin.common.problem_payment_declined',
  permission: 'admin.common.problem_permission',
  privacy_request_open: 'admin.common.problem_privacy_request_open',
  quota_exhausted: 'admin.common.problem_quota_exhausted',
  renewal_unmatched_review: 'admin.common.problem_renewal_unmatched_review',
  restricted: 'admin.common.problem_restricted',
  store_billed: 'admin.common.problem_store_billed',
  subscription_ending: 'admin.common.problem_subscription_ending',
  subscription_exists: 'admin.common.problem_subscription_exists',
  suspended: 'admin.common.problem_suspended',
  trial_already_used: 'admin.common.problem_trial_already_used',
  verification_required: 'admin.common.problem_verification_required',
  window_closed: 'admin.common.problem_window_closed',
};

/** The field codes whose sentence names a bound, which a field error does not carry. */
const BOUND_CODES: ReadonlySet<FieldCode> = new Set(['too_short', 'too_long', 'out_of_range']);

/**
 * P-1021 (X8): the sentence for one field a 422 `validation` refused, by its code only (STD-13:
 * never the API's English), with the field's own name. A field with no known code, or one whose
 * sentence needs a bound the error does not give, reads as not in the right format.
 */
export const fieldErrorText = (code: FieldCode | undefined, label: string): string =>
  t(
    `error.field.${code === undefined || BOUND_CODES.has(code) ? 'invalid_format' : code}` as MessageKey,
    { label },
  );

/**
 * P-1021 (X8): the fields a 422 `validation` refused, each as its sentence, keyed by the form's
 * own field. `paths` maps an API path to the form's field; a path the form has no field for is
 * left out, so an empty answer means the screen still says the problem in its own way.
 */
export const fieldErrorsOf = <TField extends string>(
  problem: ApiProblem,
  paths: Readonly<Partial<Record<string, TField>>>,
  labelOf: (field: TField) => string,
): Partial<Record<TField, string>> => {
  const found: Partial<Record<TField, string>> = {};
  if (problem.reason !== 'validation') return found;
  for (const error of problem.errors) {
    // A path inside a list or object (`platforms.0`) belongs to its field.
    const field = paths[error.path] ?? paths[error.path.split('.')[0] ?? ''];
    if (field !== undefined && found[field] === undefined) {
      found[field] = fieldErrorText(error.code, labelOf(field));
    }
  }
  return found;
};

/** True when a `fieldErrorsOf` answer placed at least one field. */
export const anyFieldError = (found: Partial<Record<string, string>>): boolean =>
  Object.values(found).some((text) => text !== undefined);

/** The catalogue sentence for a refusal the screen has no wording of its own for. */
export const problemMessage = (problem: ApiProblem): string => {
  const { reason } = problem;
  // A key the API will not answer twice (a secret is never stored): the action starts again,
  // with a new key, which the caller's next press makes.
  if (reason === 'idempotency_key_reused') return t('admin.security.start_again');
  if (reason === 'rate_limited') {
    return t('error.rate_limited', { seconds: problem.retryAfterSeconds ?? 1 });
  }
  const own = ADMIN_PROBLEM_WORDING[reason];
  if (own) return t(own);
  const key: MessageKey =
    isProblemCode(reason) || reason === 'no_connection' || reason === 'bad_response'
      ? (errorMessageKey(reason) as MessageKey)
      : 'error.internal';
  return t(key, { request_id: problem.requestId ?? '' });
};
