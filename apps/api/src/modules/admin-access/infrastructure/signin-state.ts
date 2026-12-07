import { createHash, randomBytes } from 'node:crypto';
import type { RedisClient } from 'bun';
import type { PendingSignIn, SignInState } from '../application/sign-in-ports';

export type { PendingSignIn, SignInState };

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
/** A turn is released when the check ends; this only bounds one that a crash left behind. */
export const TURN_SECONDS = 10;
/** **Recommendation** (GAP-MOD01-16): a passkey ceremony has as long as a pending sign-in. */
export const CHALLENGE_SECONDS = 300;

const tokenKey = (token: string) =>
  `admin:signin:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
const stepKey = (factorId: string, step: number) => `admin:totp:${factorId}:${step}`;
const turnKey = (subject: string) => `admin:signin-turn:${subject}`;
const challengeKey = (key: string) =>
  `admin:webauthn:${createHash('sha256').update(key, 'utf8').digest('hex')}`;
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
  async takeTurn(subject) {
    const token = newToken();
    const set: unknown = await redis.send('SET', [
      turnKey(subject),
      token,
      'EX',
      String(TURN_SECONDS),
      'NX',
    ]);
    return set === 'OK' ? token : null;
  },
  async endTurn(subject, token) {
    // Compare and delete in one step: a turn that expired and was taken by the next request
    // is left alone.
    await redis.send('EVAL', [
      "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
      '1',
      turnKey(subject),
      token,
    ]);
  },
  async putChallenge(key, challenge) {
    await redis.send('SET', [challengeKey(key), challenge, 'EX', String(CHALLENGE_SECONDS)]);
  },
  async takeChallenge(key) {
    const value: unknown = await redis.send('GETDEL', [challengeKey(key)]);
    return typeof value === 'string' ? value : null;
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
    takeTurn(subject) {
      const key = turnKey(subject);
      if (live(key)) return Promise.resolve(null);
      const token = newToken();
      entries.set(key, { value: token, until: now() + TURN_SECONDS * 1000 });
      return Promise.resolve(token);
    },
    endTurn(subject, token) {
      const key = turnKey(subject);
      if (live(key) === token) entries.delete(key);
      return Promise.resolve();
    },
    putChallenge(key, challenge) {
      entries.set(challengeKey(key), { value: challenge, until: now() + CHALLENGE_SECONDS * 1000 });
      return Promise.resolve();
    },
    takeChallenge(key) {
      const value = live(challengeKey(key));
      entries.delete(challengeKey(key));
      return Promise.resolve(value);
    },
  };
};
