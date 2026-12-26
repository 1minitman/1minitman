import type { RedisClient } from 'bun';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { hashPassword, verifyPassword } from '../../../platform/passwords/hash';
import {
  checkRateLimit,
  rateLimitKeys,
  type RateLimits,
} from '../../../platform/rate-limit/middleware';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import type {
  CodeHasher,
  IntegrityVerifier,
  PolicyCounter,
  ResendCooldown,
} from '../application/credential-ports';
import { INTEGRITY_VERDICTS, type IntegrityVerdict } from '../domain/device';

// Redis, rate-limit, hashing and integrity adapters of the credential core (MOD-03-API-01).

/** `otp:cooldown:{destination_hash}` [DD §14]. */
export const otpCooldownKey = (destinationHash: string) => `otp:cooldown:${destinationHash}`;

/**
 * Coded default like the other Redis reads (1MM-STD-16 §6; GAP-STD16-02): a cool-down that
 * cannot be read within this refuses the send (503), so a code is never sent unchecked.
 */
export const COOLDOWN_TIMEOUT_MS = 100;

// P-1006, TRX-782: the timeout may be the live `vendors.redis.command_timeout_ms`, read at each command.
const withTimeout = async <T>(
  work: Promise<T>,
  timeoutMs: LiveNumber,
  what: string,
): Promise<T> => {
  const ms = liveValue(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** The resend cool-down in Redis: `SET NX EX`, and `TTL` when one is already running. */
export const createRedisResendCooldown = (
  redis: RedisClient,
  timeoutMs: LiveNumber = COOLDOWN_TIMEOUT_MS,
): ResendCooldown => ({
  async start(destinationHash, seconds) {
    const key = otpCooldownKey(destinationHash);
    try {
      const set: unknown = await withTimeout(
        redis.send('SET', [key, '1', 'NX', 'EX', String(seconds)]),
        timeoutMs,
        'otp cool-down',
      );
      if (set === 'OK') return { started: true };
      const ttl: unknown = await withTimeout(redis.send('TTL', [key]), timeoutMs, 'otp cool-down');
      return {
        started: false,
        remainingSeconds: typeof ttl === 'number' && ttl > 0 ? ttl : seconds,
      };
    } catch {
      throw new ProblemError('dependency_unavailable');
    }
  },
});

/** The same cool-down in memory, for tests and single-process tools. */
export const createMemoryResendCooldown = (now: () => number = Date.now): ResendCooldown => {
  const until = new Map<string, number>();
  return {
    start(destinationHash, seconds) {
      const current = now();
      const ends = until.get(destinationHash);
      if (ends !== undefined && ends > current) {
        return Promise.resolve({
          started: false,
          remainingSeconds: Math.max(1, Math.ceil((ends - current) / 1000)),
        });
      }
      until.set(destinationHash, current + seconds * 1000);
      return Promise.resolve({ started: true });
    },
  };
};

/** Counting through `rate_limit_policies` with the platform limiter. */
export const createPolicyCounter = (rateLimits: RateLimits, logger: Logger): PolicyCounter => ({
  hit: (policyKey, subject) => checkRateLimit(rateLimits, policyKey, subject, logger),
  async lockRemaining(policyKey, subject) {
    const policy = rateLimits.policies.get(policyKey);
    if (!policy?.isActive || policy.lockoutSeconds === null) return 0;
    try {
      return await rateLimits.limiter.lockRemaining(rateLimitKeys(policy.key, subject).lock);
    } catch {
      // A lockout policy fails closed (DEC-002): the lock cannot be read, so nothing goes on.
      throw new ProblemError('dependency_unavailable');
    }
  },
  maxRequests(policyKey) {
    const policy = rateLimits.policies.get(policyKey);
    return policy?.isActive ? policy.maxRequests : null;
  },
});

/**
 * Codes are hashed like passwords, with Argon2id (GAP-MOD03-19): a six-digit code under a
 * fast hash falls to a million guesses offline.
 */
export const argon2CodeHasher: CodeHasher = {
  hash: (code) => hashPassword(code),
  verify: (code, hash) => verifyPassword(code, hash),
};

/**
 * Integrity outside production when nothing is configured: the token `local:<verdict>` gives that
 * verdict, anything else `unavailable`. Lets tests and local runs walk every branch of rule 10.
 */
export const localIntegrityVerifier: IntegrityVerifier = {
  verify({ token }) {
    const named = token?.startsWith('local:') ? token.slice('local:'.length) : null;
    const verdict = INTEGRITY_VERDICTS.find((value) => value === named);
    return Promise.resolve(verdict ?? 'unavailable');
  },
};

/** A hosted environment with no vendor settings: every verdict is `unavailable`, never invented. */
export const unconfiguredIntegrityVerifier: IntegrityVerifier = {
  verify: () => Promise.resolve<IntegrityVerdict>('unavailable'),
};

/**
 * Picks the integrity adapter. Play Integrity and App Attest need vendor keys (owner items); until
 * they exist, `local` uses the local adapter and every other environment the unconfigured one.
 */
export const integrityVerifierFor = (appEnv: string): IntegrityVerifier =>
  appEnv === 'local' ? localIntegrityVerifier : unconfiguredIntegrityVerifier;
