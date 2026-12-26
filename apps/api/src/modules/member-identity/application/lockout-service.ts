import { createHash } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import { ipCounterKey } from '../../../platform/rate-limit/ip-prefix';
import type { CredentialStore, PolicyCounter, WrongPasswordThrottle } from './credential-ports';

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
 *
 * The wait holds the request open, so it is bounded (coordinator, 26 Dec 2026): one delayed wrong
 * password per account at a time. A request from an address that has already had a wrong password
 * past the count, made while another holds the slot, is answered 429 at once and its password is
 * not checked; an address with no such history (the owner, normally) always has its password
 * checked, so a guesser holding the slot cannot keep the owner out. Re-auth (no address) is never
 * answered 429: it waits when the slot is free and goes on at once when it is not.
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
  /** The bound on held answers; absent (unit tests of other rules), no bound. */
  throttle?: WrongPasswordThrottle;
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
    // An address already past the count, while another answer for the account is being held.
    if (deps.throttle && ip) {
      const account = accountSubject(email);
      if (
        (await deps.throttle.marked(accountIpSubject(email, ip))) &&
        (await deps.throttle.held(account))
      ) {
        throw new ProblemError('rate_limited', { retry_after_seconds: await retryAfter() });
      }
    }
  };

  const delayMs = async () => (deps.wrongPasswordDelayMs ? await deps.wrongPasswordDelayMs() : 0);
  const retryAfter = async () => Math.max(1, Math.ceil((await delayMs()) / 1000));

  /** Past the account-wide count: mark this address, then wait in the slot (or not at all). */
  const slowDown = async (email: string, ip: string | null | undefined, windowSeconds: number) => {
    const delay = await delayMs();
    if (delay <= 0) return;
    if (!deps.throttle) {
      await sleep(delay);
      return;
    }
    const account = accountSubject(email);
    if (ip) await deps.throttle.mark(accountIpSubject(email, ip), windowSeconds);
    const slot = await deps.throttle.take(account, delay + 1000);
    if (slot.kind === 'taken') {
      try {
        await sleep(delay);
      } finally {
        await deps.throttle.release(account, slot.token);
      }
    } else if (slot.kind === 'busy' && ip) {
      throw new ProblemError('rate_limited', { retry_after_seconds: await retryAfter() });
    }
    // 'unavailable' (review of #1023): failing open means not waiting, so the one-held-answer
    // bound never turns into every guess sleeping while the store is down.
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
    if (counted.outcome !== 'locked') {
      // The account-wide count never locks: past its limit the answer is only slowed (bounded).
      const wide = await deps.counter.hit(LOGIN_ACCOUNT_POLICY, accountSubject(email));
      if (wide.outcome === 'limited' || wide.outcome === 'locked') {
        await slowDown(email, ip, wide.policy.windowSeconds);
      }
      return null;
    }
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
