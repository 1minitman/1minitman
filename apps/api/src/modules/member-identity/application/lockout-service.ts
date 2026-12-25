import { createHash } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import { ipCounterKey } from '../../../platform/rate-limit/ip-prefix';
import type { CredentialStore, PolicyCounter } from './credential-ports';

/**
 * The member sign-in lockout (MOD-03-API-01; rule 8, [TR §13.3], [DD §14]).
 *
 * P-1050 (TRX-826): no stranger can lock a member out. Wrong passwords are counted per account
 * *and address* (`login.account_ip`): five from one address start the X1 pause for that address
 * only, held in Redis and in `account_lockouts`. The account-wide count (`login.account`) has a
 * higher threshold and locks nothing: past it, each further wrong password is answered only after
 * `login.wrong_password_delay_ms`, which slows a spread-out guessing run without keeping the owner
 * out. The numbers come from `rate_limit_policies` and `remote_config`. Every sign-in attempt from
 * an address is counted separately by the `login.ip` middleware on the route (API-03).
 */

export const LOGIN_ACCOUNT_POLICY = 'login.account';
export const LOGIN_ACCOUNT_IP_POLICY = 'login.account_ip';

/** The account subject: SHA-256 of the trimmed, lower-cased address (as `resolveSubject` does). */
export const accountSubject = (email: string): string =>
  createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

/** The pair subject: the account and the caller's address (`-` when it has none, at re-auth). */
export const accountIpSubject = (email: string, ip: string | null | undefined): string =>
  createHash('sha256')
    .update(`${email.trim().toLowerCase()}|${ip ? ipCounterKey(ip) : '-'}`)
    .digest('hex');

export interface LockoutServiceDeps {
  store: CredentialStore;
  counter: PolicyCounter;
  /** `login.wrong_password_delay_ms`: the wait past the account-wide count; 0 for none. */
  wrongPasswordDelayMs?: () => Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export const createLockoutService = (deps: LockoutServiceDeps) => {
  const now = deps.now ?? (() => new Date());
  const untilIn = (seconds: number) => new Date(now().getTime() + seconds * 1000);

  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  /** 423 `locked` with `until` while this address's pause runs; checked before the password. */
  const assertNotLocked = async (email: string, ip?: string | null): Promise<void> => {
    const seconds = await deps.counter.lockRemaining(
      LOGIN_ACCOUNT_IP_POLICY,
      accountIpSubject(email, ip),
    );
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
    ip?: string | null,
  ): Promise<Date | null> => {
    // The account-wide count never locks: past its limit the answer is only slowed.
    const wide = await deps.counter.hit(LOGIN_ACCOUNT_POLICY, accountSubject(email));
    if (wide.outcome === 'limited' || wide.outcome === 'locked') {
      const delay = deps.wrongPasswordDelayMs ? await deps.wrongPasswordDelayMs() : 0;
      if (delay > 0) await sleep(delay);
    }
    const subject = accountIpSubject(email, ip);
    // A pause already running is not counted again, and writes no second lockout row.
    const running = await deps.counter.lockRemaining(LOGIN_ACCOUNT_IP_POLICY, subject);
    if (running > 0) return untilIn(running);
    let counted = await deps.counter.hit(LOGIN_ACCOUNT_IP_POLICY, subject);
    if (counted.outcome === 'allowed' && counted.remaining === 0) {
      counted = await deps.counter.hit(LOGIN_ACCOUNT_IP_POLICY, subject);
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
