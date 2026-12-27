import { PROBLEM_CODES, type ProblemCode, type ProblemExtensions } from '@1minitman/contracts';

export interface ProblemDetails extends ProblemExtensions {
  /** English, occurrence-specific, safe for a developer: no personal data, SQL or stack. */
  detail?: string;
}

/**
 * Domain and application code throws ProblemError with a registry code; status, title and type
 * come from the registry (1MM-STD-13 section 8). It carries no framework type, so the
 * clean-architecture lint rule allows it in every layer; `platform/http/problem.ts` turns it
 * into problem+json.
 */
export class ProblemError extends Error {
  readonly status: number;
  /**
   * P-1088 (TRX-864): a 5xx that describes a state, not a fault ("The waitlist is not open yet.",
   * a setting not configured). It is logged at `info` and never sent to Sentry (1MM-STD-13
   * section 7.5). Set it only where the message names such a state; `maintenance` always is.
   */
  readonly expected: boolean;

  constructor(
    readonly code: ProblemCode,
    readonly details: ProblemDetails = {},
    options: { expected?: boolean } = {},
  ) {
    super(details.detail ?? PROBLEM_CODES[code].title);
    this.name = 'ProblemError';
    this.status = PROBLEM_CODES[code].status;
    this.expected = options.expected === true;
  }
}
