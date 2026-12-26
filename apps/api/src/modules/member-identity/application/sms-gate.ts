import { ProblemError } from '../../../platform/errors';

/*
 * P-1051 (TRX-827): the checks before a paid text (SMS, WhatsApp or voice) to a number, shared by
 * phone sign-in and trusted contacts, as the Black Badge phone step makes them (P-1049):
 *   - the number's country must be in `sms.allowed_countries` (0307; an empty list refuses every
 *     country, and a number whose country is not in the catalogue is refused too);
 *   - each send counts per country (`sms.country`) and in total (`sms.global`); over either the
 *     send is refused, and when the limiter cannot answer it is refused as well (both fail closed);
 *   - a cap reached raises an ops notice (`capReached`), once per cap, subject and window start,
 *     never awaited: the member's answer and its timing are the same with or without it
 *     (coordinator, 26 Dec 2026).
 */

export type SmsCapPolicy = 'sms.country' | 'sms.global';

/** One counted hit of a rate-limit policy for a subject (`checkRateLimit`). */
export type SmsLimiter = (
  policy: SmsCapPolicy,
  subject: string,
) => Promise<
  | { outcome: 'allowed' | 'skipped' }
  | {
      outcome: 'limited' | 'locked';
      retryAfterSeconds: number;
      /** The policy's window, for the notice's window start; a day when absent. */
      policy?: { windowSeconds: number };
    }
  | { outcome: 'unavailable'; refuse: boolean }
>;

/** A cap reached: which, for whom (a country, or `all`), and the start of its window. */
export interface SmsCapReached {
  policy: SmsCapPolicy;
  subject: string;
  windowStart: Date;
}

export interface SmsGateDeps {
  /** The country (ISO alpha-2) of an E.164 number by `countries.dial_code`; null when none. */
  countryOf(e164: string): Promise<string | null>;
  /** `sms.allowed_countries`. */
  allowedCountries(): Promise<readonly string[]>;
  limit: SmsLimiter;
  /** The ops notice (`raise_sms_cap_alert`); absent (tests of other parts), none. */
  capReached?: (cap: SmsCapReached) => Promise<void>;
  /** The clock the window start is read from; the real one unless a test gives its own. */
  now?: () => number;
}

/** What counting one send answered: go on, over a cap, or the limiter could not answer. */
export type SmsCount =
  | { outcome: 'allowed' }
  | { outcome: 'limited'; retryAfterSeconds: number }
  | { outcome: 'unavailable' };

const SUBJECTS = (country: string): [SmsCapPolicy, string][] => [
  ['sms.country', country],
  ['sms.global', 'all'],
];

export const createSmsGate = (deps: SmsGateDeps) => {
  const now = deps.now ?? Date.now;
  /** Notices already raised by this process, by cap, subject and window start. */
  const raised = new Set<string>();

  /** Raises the notice once per window, off the caller's path; a failure is the notifier's. */
  const notify = (policy: SmsCapPolicy, subject: string, windowSeconds: number) => {
    if (!deps.capReached) return;
    const windowMs = Math.max(1, windowSeconds) * 1000;
    const windowStart = new Date(Math.floor(now() / windowMs) * windowMs);
    const key = `${policy}:${subject}:${windowStart.getTime()}`;
    if (raised.has(key)) return;
    raised.add(key);
    const capReached = deps.capReached;
    void Promise.resolve()
      .then(() => capReached({ policy, subject, windowStart }))
      .catch(() => raised.delete(key));
  };

  /**
   * The number's country when a text may go there; otherwise 422 `validation` with
   * `not_allowed` on `path`, before anything is counted or sent.
   */
  const country = async (e164: string, path: string): Promise<string> => {
    const allowed = new Set((await deps.allowedCountries()).map((iso) => iso.toUpperCase()));
    const iso = await deps.countryOf(e164);
    if (!iso || !allowed.has(iso.toUpperCase())) {
      throw new ProblemError('validation', {
        errors: [
          { path, code: 'not_allowed', message: 'Numbers from this country are not supported.' },
        ],
      });
    }
    return iso.toUpperCase();
  };

  /** Counts one send to `country` on both caps; stops at the first that refuses. */
  const tryCount = async (iso: string): Promise<SmsCount> => {
    for (const [policy, subject] of SUBJECTS(iso)) {
      const check = await deps.limit(policy, subject);
      if (check.outcome === 'limited' || check.outcome === 'locked') {
        notify(policy, subject, check.policy?.windowSeconds ?? 86_400);
        return { outcome: 'limited', retryAfterSeconds: check.retryAfterSeconds };
      }
      if (check.outcome === 'unavailable' && check.refuse) return { outcome: 'unavailable' };
    }
    return { outcome: 'allowed' };
  };

  /** Counts one send on the request path: 429 `rate_limited` over a cap, 503 when unanswered. */
  const count = async (iso: string): Promise<void> => {
    const counted = await tryCount(iso);
    if (counted.outcome === 'limited') {
      throw new ProblemError('rate_limited', { retry_after_seconds: counted.retryAfterSeconds });
    }
    if (counted.outcome === 'unavailable') throw new ProblemError('dependency_unavailable');
  };

  return { country, count, tryCount };
};

export type SmsGate = ReturnType<typeof createSmsGate>;
