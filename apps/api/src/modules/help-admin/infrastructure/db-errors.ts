import { ProblemError } from '../../../platform/errors';

// The SQLSTATEs the help, macro and workflow writes can meet, as problems (MOD-14-API-04, P-0572).
// The routes check each rule first; these are the fallback when the database refuses anyway (a
// race, or a rule only the database holds): `content_workflow_guard()` raises 42501 for the
// two-person rule and 23514 for a workflow refusal (0001).

/** The SQLSTATE anywhere in the cause chain (Drizzle wraps the driver's error). */
export const sqlStateOf = (error: unknown): string | undefined => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
};

/** Rethrows `error`, as a problem when its SQLSTATE is one of these. */
export const asProblem = (error: unknown, permission?: string): never => {
  switch (sqlStateOf(error)) {
    case '23505':
      throw new ProblemError('duplicate');
    case '42501':
      throw new ProblemError('permission', {
        ...(permission ? { permission } : {}),
        detail: 'The approver cannot be the last editor.',
      });
    case '23514':
      throw new ProblemError('illegal_state', {
        detail: 'The article cannot take that state. Refresh it and try again.',
      });
    case '23503':
      throw new ProblemError('illegal_state', {
        detail: 'Another record still refers to this one.',
      });
    default:
      throw error;
  }
};
