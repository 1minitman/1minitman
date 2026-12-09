import { createHash } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import type { CredentialStore, PolicyCounter } from './credential-ports';

/**
 * The member sign-in lockout (MOD-03-API-01; rule 8, [TR §13.3], [DD §14]). Five wrong passwords
 * for an account start the X1 pause (`login.account`); the numbers come only from
 * `rate_limit_policies`. A lock is in Redis (`lock:login.account:{subject}`) and in
 * `account_lockouts`. Every sign-in attempt from an address is counted separately by the
 * `login.ip` middleware on the route (API-03), not here.
 */

export const LOGIN_ACCOUNT_POLICY = 'login.account';

/** The account subject: SHA-256 of the trimmed, lower-cased address (as `resolveSubject` does). */
export const accountSubject = (email: string): string =>
  createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

export interface LockoutServiceDeps {
  store: CredentialStore;
  counter: PolicyCounter;
  now?: () => Date;
}

export const createLockoutService = (deps: LockoutServiceDeps) => {
  const now = deps.now ?? (() => new Date());
  const untilIn = (seconds: number) => new Date(now().getTime() + seconds * 1000);

  /** 423 `locked` with `until` while the account's pause runs; checked before the password. */
  const assertNotLocked = async (email: string): Promise<void> => {
    const seconds = await deps.counter.lockRemaining(LOGIN_ACCOUNT_POLICY, accountSubject(email));
    if (seconds > 0) throw new ProblemError('locked', { until: untilIn(seconds).toISOString() });
  };

  /**
   * Counts one wrong password. Returns the lock's end when this failure started it (the caller
   * answers 423 then, and 401 `invalid_credentials` otherwise, so the answer never says whether
   * the account exists); null when no lock started.
   */
  const recordWrongPassword = async (
    email: string,
    userId: string | null,
  ): Promise<Date | null> => {
    const subject = accountSubject(email);
    // A pause already running is not counted again, and writes no second lockout row.
    const running = await deps.counter.lockRemaining(LOGIN_ACCOUNT_POLICY, subject);
    if (running > 0) return untilIn(running);
    let counted = await deps.counter.hit(LOGIN_ACCOUNT_POLICY, subject);
    if (counted.outcome === 'allowed' && counted.remaining === 0) {
      counted = await deps.counter.hit(LOGIN_ACCOUNT_POLICY, subject);
    }
    if (counted.outcome === 'unavailable' && counted.refuse) {
      throw new ProblemError('dependency_unavailable');
    }
    if (counted.outcome !== 'locked') return null;
    const until = untilIn(counted.retryAfterSeconds);
    await deps.store.recordLockout({
      subjectKind: 'account',
      subjectHash: subject,
      userId,
      reason: 'wrong_password',
      lockedUntil: until,
    });
    return until;
  };

  return { assertNotLocked, recordWrongPassword };
};

export type LockoutService = ReturnType<typeof createLockoutService>;
