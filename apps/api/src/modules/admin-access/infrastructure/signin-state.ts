import { createHash, randomBytes } from 'node:crypto';
import type { RedisClient } from 'bun';
import type { PendingSignIn, SignInState } from '../application/sign-in-ports';
import { withTimeout } from '../../../platform/realtime';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

export type { PendingSignIn, SignInState };

/*
 * Short-lived sign-in state in Redis (MOD-01-API-04b):
 * - the pending sign-in between the password and the second factor, keyed by the SHA-256 of an
 *   opaque token that travels only in its own cookie;
 * - the TOTP steps already used per factor, so a code works once (rule 12);
 * - per admin, the time their pending sign-ins were last ended (GAP-MOD01-24). A pending sign-in
 *   is keyed by its token, so the ones of an admin cannot be listed; instead each records when
 *   it began and is refused if that is not after the admin's mark. The mark lives as long as a
 *   pending sign-in can, after which nothing it could refuse is left. Both times are read from
 *   Redis (`TIME`), the one clock every API instance shares: with each process's own clock, an
 *   instance running behind could stamp a mark earlier than a sign-in already begun on another
 *   (review of #113).
 * Nothing here is a credential: the token's hash is the key, and the value names only the admin.
 */

/**
 * **Recommendation** (GAP-MOD01-15 (g)): a pending sign-in lasts 5 minutes, enough to open an
 * authenticator app; the TOTP step claim outlives the ±1-step window.
 */
export const PENDING_SIGNIN_SECONDS = 300;
/**
 * Its `remote_config` key (P-1003, migration 0287), read through the live settings. Lower-only:
 * a longer sign-in window is a security change nothing rules (coordinator, 25 Dec 2026).
 */
export const SIGNIN_SETTINGS = {
  'admin.pending_signin_seconds': {
    fallback: PENDING_SIGNIN_SECONDS,
    min: 60,
    max: PENDING_SIGNIN_SECONDS,
  },
} as const;
export const TOTP_CLAIM_SECONDS = 120;
/** A turn is released when the check ends; this only bounds one that a crash left behind. */
export const TURN_SECONDS = 10;
/** **Recommendation** (GAP-MOD01-16): a passkey ceremony has as long as a pending sign-in. */
export const CHALLENGE_SECONDS = 300;

const tokenKey = (token: string) =>
  `admin:signin:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
/** When an admin's pending sign-ins were last ended (GAP-MOD01-24; [DD §14] by TRX-112). */
const voidKey = (adminId: string) => `admin:signin:revoked:${adminId}`;
const stepKey = (factorId: string, step: number) => `admin:totp:${factorId}:${step}`;
const turnKey = (subject: string) => `admin:signin-turn:${subject}`;
const challengeKey = (key: string) =>
  `admin:webauthn:${createHash('sha256').update(key, 'utf8').digest('hex')}`;
const newToken = () => randomBytes(32).toString('base64url');
const isToken = (token: string) => /^[A-Za-z0-9_-]{43}$/.test(token);

/** What is stored for a pending sign-in: the admin and when it began (ms since the epoch). */
interface StoredPending extends PendingSignIn {
  begunAt?: number;
}

/**
 * Whether a pending sign-in was ended by the admin's mark. A record without a time (written
 * before this rule) counts as begun before any mark. A tie goes to the mark: refusing a sign-in
 * begun in the same millisecond costs a retry, letting it through could defeat the revoke.
 */
/** The fields of a pending sign-in; one stored before `passwordSetAt` existed reads as null. */
const pendingOf = (pending: PendingSignIn): PendingSignIn => ({
  adminId: pending.adminId,
  passwordSetAt: pending.passwordSetAt ?? null,
});

const voided = (pending: StoredPending, mark: string | null): boolean =>
  mark !== null && (pending.begunAt ?? 0) <= Number(mark);

/** The time on the Redis server, in ms since the epoch: `TIME` answers seconds and microseconds. */
const redisTime = async (redis: Pick<RedisClient, 'send'>): Promise<number> => {
  const answer: unknown = await redis.send('TIME', []);
  const [seconds, micros] = Array.isArray(answer) ? answer.map(Number) : [];
  if (!Number.isFinite(seconds) || !Number.isFinite(micros)) {
    throw new Error('Redis TIME did not answer with a time');
  }
  return (seconds as number) * 1000 + Math.floor((micros as number) / 1000);
};

/**
 * `clock` replaces the Redis server's time in tests only. `pendingSeconds` is the life of a pending
 * sign-in and of a passkey challenge, a number or a getter read on each write (P-1003:
 * `admin.pending_signin_seconds`, lower-only, 60 to 300).
 */
export const createRedisSignInState = (
  client: RedisClient,
  clock?: () => number,
  options: { pendingSeconds?: LiveNumber; timeoutMs?: LiveNumber } = {},
): SignInState => {
  // P-1022 (TRX-798): every command, `TIME` included, has the live
  // `vendors.redis.command_timeout_ms`. A timeout rejects as a Redis failure does, so a pending
  // sign-in is never read as present, a TOTP step never counts as claimed and no turn is granted:
  // the sign-in is refused, never let through.
  const timeoutMs = options.timeoutMs ?? defaultRedisCommandTimeout;
  const redis = {
    send: (command: string, args: string[]): Promise<unknown> =>
      withTimeout(client.send(command, args), timeoutMs, `admin sign-in ${command}`),
    get: (key: string) => withTimeout(client.get(key), timeoutMs, 'admin sign-in GET'),
    del: (key: string) => withTimeout(client.del(key), timeoutMs, 'admin sign-in DEL'),
  };
  const now = (): Promise<number> => (clock ? Promise.resolve(clock()) : redisTime(redis));
  const pendingLife = () => String(liveValue(options.pendingSeconds ?? PENDING_SIGNIN_SECONDS));
  return {
    async begin(pending) {
      const token = newToken();
      const begunAt = await now();
      await redis.send('SET', [
        tokenKey(token),
        JSON.stringify({ ...pendingOf(pending), begunAt } satisfies StoredPending),
        'EX',
        pendingLife(),
      ]);
      return token;
    },
    async read(token) {
      if (!isToken(token)) return null;
      const value = await redis.get(tokenKey(token));
      if (!value) return null;
      const pending = JSON.parse(value) as StoredPending;
      if (voided(pending, await redis.get(voidKey(pending.adminId)))) {
        await redis.del(tokenKey(token));
        return null;
      }
      return pendingOf(pending);
    },
    async voidPending(adminId) {
      await redis.send('SET', [voidKey(adminId), String(await now()), 'EX', pendingLife()]);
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
      // As long as a pending sign-in (GAP-MOD01-16 (c)), so it follows the same setting.
      await redis.send('SET', [challengeKey(key), challenge, 'EX', pendingLife()]);
    },
    async takeChallenge(key) {
      const value: unknown = await redis.send('GETDEL', [challengeKey(key)]);
      return typeof value === 'string' ? value : null;
    },
  };
};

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
        value: JSON.stringify({ ...pendingOf(pending), begunAt: now() } satisfies StoredPending),
        until: now() + PENDING_SIGNIN_SECONDS * 1000,
      });
      return Promise.resolve(token);
    },
    read(token) {
      const value = isToken(token) ? live(tokenKey(token)) : null;
      if (!value) return Promise.resolve(null);
      const pending = JSON.parse(value) as StoredPending;
      if (voided(pending, live(voidKey(pending.adminId)))) {
        entries.delete(tokenKey(token));
        return Promise.resolve(null);
      }
      return Promise.resolve(pendingOf(pending));
    },
    voidPending(adminId) {
      entries.set(voidKey(adminId), {
        value: String(now()),
        until: now() + PENDING_SIGNIN_SECONDS * 1000,
      });
      return Promise.resolve();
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
