import {
  AppError,
  clientError,
  errorFromResponse,
  isAppError,
  messageKeyFor,
  shouldReport,
  toAppError,
  waitEndsAt,
  withoutCause,
} from './errors';

const problem = (reason: string, status: number, extra: Record<string, unknown> = {}) => ({
  type: `tag:1minitman.com,2026:problem:${reason}`,
  title: 'Title',
  status,
  instance: '/v1/thing',
  request_id: 'req_12345678',
  reason,
  ...extra,
});

describe('errorFromResponse', () => {
  it('reads a known code with its retry class and request id', () => {
    const error = errorFromResponse(
      429,
      problem('rate_limited', 429, { retry_after_seconds: 30 }),
      null,
    );
    expect(error).toMatchObject({
      reason: 'rate_limited',
      status: 429,
      requestId: 'req_12345678',
      retry: 'after',
      retryAfterSeconds: 30,
    });
  });

  it('carries the failed fields of a validation problem', () => {
    const fields = [{ path: 'profile.nickname', code: 'required', message: 'Required' }];
    const error = errorFromResponse(422, problem('validation', 422, { errors: fields }), null);
    expect(error.retry).toBe('fix');
    expect(error.fields).toEqual(fields);
  });

  it('carries the upsell target and the time a lock ends', () => {
    expect(
      errorFromResponse(403, problem('entitlement', 403, { upsell: 'D15' }), null).upsell,
    ).toBe('D15');
    const until = '2026-12-07T10:00:00Z';
    expect(errorFromResponse(423, problem('locked', 423, { until }), null).until).toBe(until);
  });

  it('carries the wrong-code tries left, and null when the problem has none', () => {
    expect(
      errorFromResponse(422, problem('code_wrong', 422, { tries_left: 3 }), null).triesLeft,
    ).toBe(3);
    expect(errorFromResponse(410, problem('code_expired', 410), null).triesLeft).toBeNull();
  });

  it('carries a quota’s limit and use (P-0815), and null when the problem has none', () => {
    const quota = errorFromResponse(
      402,
      problem('quota_exhausted', 402, { limit: 20, used: 20 }),
      null,
    );
    expect([quota.limit, quota.used]).toEqual([20, 20]);
    expect(withoutCause(Object.assign(quota, { cause: new Error('x') })).limit).toBe(20);
    const none = errorFromResponse(410, problem('code_expired', 410), null);
    expect([none.limit, none.used]).toEqual([null, null]);
  });

  it('treats a code from a newer API by status class and never crashes', () => {
    expect(errorFromResponse(409, problem('brand_new_code', 409), null).retry).toBe('never');
    expect(errorFromResponse(503, problem('brand_new_code', 503), null).retry).toBe('backoff');
  });

  it('calls an error with no problem document a bad response and keeps the header id', () => {
    const error = errorFromResponse(502, '<html>Bad gateway</html>', 'req_fromheader');
    expect(error).toMatchObject({
      reason: 'bad_response',
      status: 502,
      requestId: 'req_fromheader',
      retry: 'never',
    });
  });
});

describe('clientError', () => {
  it('offers Retry for no connection and a timeout, not for an unreadable answer', () => {
    expect(clientError('no_connection').retry).toBe('backoff');
    expect(clientError('timeout').retry).toBe('backoff');
    expect(clientError('bad_response').retry).toBe('never');
    expect(clientError('no_connection')).toMatchObject({ status: null, requestId: null });
  });
});

describe('toAppError', () => {
  it('passes an AppError through', () => {
    const error = clientError('timeout');
    expect(toAppError(error)).toBe(error);
  });

  it('wraps anything else and keeps it as the cause', () => {
    const bug = new TypeError('undefined is not a function');
    const error = toAppError(bug);
    expect(isAppError(error)).toBe(true);
    expect(error.reason).toBe('bad_response');
    expect(error.cause).toBe(bug);
  });
});

describe('messageKeyFor', () => {
  it('uses the code as the i18n key', () => {
    expect(messageKeyFor(clientError('no_connection'))).toBe('error.no_connection');
    expect(messageKeyFor(errorFromResponse(404, problem('not_found', 404), null))).toBe(
      'error.not_found',
    );
  });

  it('uses the internal wording for a code this build does not know', () => {
    expect(messageKeyFor(errorFromResponse(409, problem('brand_new_code', 409), null))).toBe(
      'error.internal',
    );
  });
});

describe('shouldReport', () => {
  const fromApi = (reason: string, status: number) =>
    errorFromResponse(status, problem(reason, status), null);

  it.each([
    ['internal', 500],
    ['bad_request', 400],
    ['idempotency_key_reused', 409],
    ['precondition_required', 428],
    ['dependency_unavailable', 503],
    ['brand_new_code', 409],
  ])('reports %s', (reason, status) => {
    expect(shouldReport(fromApi(reason, status))).toBe(true);
  });

  it.each([
    ['validation', 422],
    ['rate_limited', 429],
    ['locked', 423],
    ['not_found', 404],
    ['entitlement', 403],
    ['invalid_credentials', 401],
    ['maintenance', 503],
  ])('does not report %s, an expected outcome', (reason, status) => {
    expect(shouldReport(fromApi(reason, status))).toBe(false);
  });

  it('reports an unreadable answer but not being offline', () => {
    expect(shouldReport(clientError('bad_response'))).toBe(true);
    expect(shouldReport(clientError('no_connection'))).toBe(false);
    expect(shouldReport(clientError('timeout'))).toBe(false);
  });

  it('puts the code and the request id in the message, and nothing else', () => {
    const error = new AppError({
      reason: 'internal',
      status: 500,
      requestId: 'req_12345678',
      retry: 'backoff',
      fields: [],
      upsell: null,
      until: null,
      retryAfterSeconds: null,
    });
    expect(error.message).toBe('internal (req_12345678)');
  });
});

describe('waitEndsAt (P-1012)', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  it('is the until of a pause or a cooldown, the Retry-After of a 429, and null otherwise', () => {
    const until = '2026-12-25T12:15:00.000Z';
    expect(waitEndsAt(errorFromResponse(423, problem('locked', 423, { until }), null), now)).toBe(
      Date.parse(until),
    );
    expect(waitEndsAt(errorFromResponse(409, problem('cooldown', 409, { until }), null), now)).toBe(
      Date.parse(until),
    );
    expect(
      waitEndsAt(
        errorFromResponse(429, problem('rate_limited', 429, { retry_after_seconds: 30 }), null),
        now,
      ),
    ).toBe(now + 30_000);
    expect(waitEndsAt(errorFromResponse(423, problem('locked', 423), null), now)).toBeNull();
    expect(waitEndsAt(errorFromResponse(404, problem('not_found', 404), null), now)).toBeNull();
  });
});
