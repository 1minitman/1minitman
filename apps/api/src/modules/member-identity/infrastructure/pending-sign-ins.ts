import type { Tx } from '@1minitman/db';
import type { RedisClient } from 'bun';
import { createHash, randomBytes } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import type { PendingSignIn, PendingSignIns } from '../application/sign-in';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

// The pending sign-in of L1 → L2 → L3 (GAP-MOD03-41, DD §14 `signin:pending:{token_hash}`): an
// opaque 32-byte token, kept only as its SHA-256, alive for `otp.ttl_minutes`, spent once by
// `device/verify`. It names the member, the device and the `new_device_challenges` row; nothing
// in it is a secret, so the value is plain JSON.

/** `signin:pending:{sha256 hex of the token}`. */
export const pendingSignInKey = (token: string) =>
  `signin:pending:${createHash('sha256').update(token).digest('hex')}`;

/** A pending token is 43 base64url characters; anything else is not looked up. */
export const PENDING_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Every Redis command on a request has a timeout (1MM-STD-16 §6). */
export const PENDING_TIMEOUT_MS = 100;

// P-1006, TRX-782: the timeout may be the live `vendors.redis.command_timeout_ms`, read at each command.
const withTimeout = async <T>(work: Promise<T>, timeoutMs: LiveNumber): Promise<T> => {
  const ms = liveValue(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`pending sign-in timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const parse = (raw: unknown): PendingSignIn | null => {
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw) as PendingSignIn;
    return typeof value.memberId === 'string' && typeof value.challengeId === 'string'
      ? value
      : null;
  } catch {
    return null;
  }
};

export const createRedisPendingSignIns = (deps: {
  redis: RedisClient;
  /** `otp.ttl_minutes`, read when a token is made, on the caller's transaction. */
  ttlMinutes: (tx: Tx) => Promise<number>;
  timeoutMs?: LiveNumber;
  now?: () => Date;
}): PendingSignIns => {
  const timeoutMs = deps.timeoutMs ?? defaultRedisCommandTimeout;
  const now = deps.now ?? (() => new Date());
  // Redis failing is a 503: a sign-in never goes on without its pending state.
  const run = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await withTimeout(work(), timeoutMs);
    } catch {
      throw new ProblemError('dependency_unavailable');
    }
  };

  return {
    async create(tx, pending) {
      const minutes = await deps.ttlMinutes(tx);
      const token = randomBytes(32).toString('base64url');
      const seconds = minutes * 60;
      await run(() =>
        deps.redis.send('SET', [
          pendingSignInKey(token),
          JSON.stringify(pending),
          'EX',
          String(seconds),
        ]),
      );
      return { token, expiresAt: new Date(now().getTime() + seconds * 1000) };
    },

    async read(token) {
      if (!PENDING_TOKEN.test(token)) return null;
      return parse(await run(() => deps.redis.send('GET', [pendingSignInKey(token)])));
    },

    async update(token, pending) {
      await run(() =>
        deps.redis.send('SET', [pendingSignInKey(token), JSON.stringify(pending), 'XX', 'KEEPTTL']),
      );
    },

    async take(token) {
      if (!PENDING_TOKEN.test(token)) return false;
      const removed: unknown = await run(() => deps.redis.send('DEL', [pendingSignInKey(token)]));
      return removed === 1;
    },
  };
};
