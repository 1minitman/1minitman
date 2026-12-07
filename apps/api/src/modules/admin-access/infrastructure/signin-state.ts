import { createHash, randomBytes } from 'node:crypto';
import type { RedisClient } from 'bun';

/*
 * Short-lived sign-in state in Redis (MOD-01-API-04b):
 * - the pending sign-in between the password and the second factor, keyed by the SHA-256 of an
 *   opaque token that travels only in its own cookie;
 * - the TOTP steps already used per factor, so a code works once (rule 12).
 * Nothing here is a credential: the token's hash is the key, and the value names only the admin.
 */

/**
 * **Recommendation** (GAP-MOD01-15 (g)): a pending sign-in lasts 5 minutes, enough to open an
 * authenticator app; the TOTP step claim outlives the ±1-step window.
 */
export const PENDING_SIGNIN_SECONDS = 300;
export const TOTP_CLAIM_SECONDS = 120;

export interface PendingSignIn {
  adminId: string;
}

export interface SignInState {
  /** Starts a pending sign-in; returns the token for the cookie. */
  begin(pending: PendingSignIn): Promise<string>;
  read(token: string): Promise<PendingSignIn | null>;
  end(token: string): Promise<void>;
  /** True the first time a factor's step is claimed, false after. */
  claimTotpStep(factorId: string, step: number): Promise<boolean>;
}

const tokenKey = (token: string) =>
  `admin:signin:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
const stepKey = (factorId: string, step: number) => `admin:totp:${factorId}:${step}`;
const newToken = () => randomBytes(32).toString('base64url');
const isToken = (token: string) => /^[A-Za-z0-9_-]{43}$/.test(token);

export const createRedisSignInState = (redis: RedisClient): SignInState => ({
  async begin(pending) {
    const token = newToken();
    await redis.send('SET', [
      tokenKey(token),
      JSON.stringify(pending),
      'EX',
      String(PENDING_SIGNIN_SECONDS),
    ]);
    return token;
  },
  async read(token) {
    if (!isToken(token)) return null;
    const value = await redis.get(tokenKey(token));
    return value ? (JSON.parse(value) as PendingSignIn) : null;
  },
  async end(token) {
    if (isToken(token)) await redis.del(tokenKey(token));
  },
  async claimTotpStep(factorId, step) {
    const set: unknown = await redis.send('SET', [
      stepKey(factorId, step),
      '1',
      'EX',
      String(TOTP_CLAIM_SECONDS),
      'NX',
    ]);
    return set === 'OK';
  },
});

/** The same in memory, for tests and single-process tools. */
export const createMemorySignInState = (now: () => number = Date.now): SignInState => {
  const entries = new Map<string, { value: string; until: number }>();
  const live = (key: string) => {
    const entry = entries.get(key);
    if (!entry || entry.until <= now()) {
      entries.delete(key);
      return null;
    }
    return entry.value;
  };
  return {
    begin(pending) {
      const token = newToken();
      entries.set(tokenKey(token), {
        value: JSON.stringify(pending),
        until: now() + PENDING_SIGNIN_SECONDS * 1000,
      });
      return Promise.resolve(token);
    },
    read(token) {
      const value = isToken(token) ? live(tokenKey(token)) : null;
      return Promise.resolve(value ? (JSON.parse(value) as PendingSignIn) : null);
    },
    end(token) {
      entries.delete(tokenKey(token));
      return Promise.resolve();
    },
    claimTotpStep(factorId, step) {
      const key = stepKey(factorId, step);
      if (live(key)) return Promise.resolve(false);
      entries.set(key, { value: '1', until: now() + TOTP_CLAIM_SECONDS * 1000 });
      return Promise.resolve(true);
    },
  };
};
