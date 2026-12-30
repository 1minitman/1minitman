import { PHONE_TYPES } from '../domain/phone-step';
import type { PendingPhone, PendingPhones } from '../application/phone-step-ports';
import { ProblemError } from '../../../platform/errors';
import { flooredTimeout } from '../../../platform/redis-timeouts';
import type { LiveNumber } from '../../../platform/settings';

/** Every Redis command here has a timeout (1MM-STD-16 section 6). */
export const PENDING_PHONE_TIMEOUT_MS = 500;

/**
 * P-1298 (TRX-1072): the Retry-After of the 503 when the store does not answer. Verification
 * fails closed: a number is never sent a code it cannot be confirmed against, nor confirmed
 * without what the start kept.
 */
export const PENDING_PHONE_RETRY_AFTER_SECONDS = 2;

export const pendingPhoneKey = (challengeId: string) => `badge:phone:${challengeId}`;

/** The part of Bun's `RedisClient` this needs. */
export interface PendingPhoneRedis {
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}

// P-1006, TRX-782: the timeout may be the live `vendors.redis.command_timeout_ms`, read at each
// command. This site's own 500 ms stays a floor (coordinator ruling Q2(ii)): the shared key can
// lower it no further.
const timed = async <T>(work: Promise<T>, timeoutMs: LiveNumber): Promise<T> => {
  const ms = flooredTimeout(timeoutMs, PENDING_PHONE_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('pending phone store timed out')), ms);
      }),
    ]);
  } catch {
    // P-1298: a timeout or a Redis error is 503 with Retry-After, never a 500.
    throw new ProblemError('dependency_unavailable', {
      retry_after_seconds: PENDING_PHONE_RETRY_AFTER_SECONDS,
    });
  } finally {
    clearTimeout(timer);
  }
};

const parse = (raw: string | null): PendingPhone | null => {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PendingPhone>;
    const channels = ['sms', 'whatsapp', 'voice'];
    return typeof value.memberId === 'string' &&
      typeof value.e164 === 'string' &&
      channels.includes(value.channel as string) &&
      (PHONE_TYPES as readonly string[]).includes(value.type as string)
      ? (value as PendingPhone)
      : null;
  } catch {
    return null;
  }
};

/**
 * What a phone `start` sent a code to, for as long as the code lives (`badge:phone:{challenge}`),
 * since the challenge row holds only a hash of the number. A lost key is a code to ask again for.
 */
export const redisPendingPhones = (
  redis: PendingPhoneRedis,
  timeoutMs: LiveNumber = PENDING_PHONE_TIMEOUT_MS,
): PendingPhones => ({
  put: async (challengeId, pending, seconds) => {
    await timed(
      redis.set(pendingPhoneKey(challengeId), JSON.stringify(pending), 'EX', seconds),
      timeoutMs,
    );
  },
  get: async (challengeId) =>
    parse(await timed(redis.get(pendingPhoneKey(challengeId)), timeoutMs)),
  drop: async (challengeId) => {
    await timed(redis.del(pendingPhoneKey(challengeId)), timeoutMs);
  },
});
