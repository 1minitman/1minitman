import { AppError, type AppErrorDetails } from '@/lib/errors';

/** Test helper for the sign-up screens' tests: an API refusal as the API client throws it. */
export const refused = (reason: string, extra: Partial<AppErrorDetails> = {}): AppError =>
  new AppError({
    reason,
    status: 422,
    requestId: 'req_12345678',
    retry: 'fix',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
    ...extra,
  });

/** A 422 `validation` naming one field and its code. */
export const validation = (path: string, code: string): AppError =>
  refused('validation', { fields: [{ path, code, message: 'x' }] as AppError['fields'] });
