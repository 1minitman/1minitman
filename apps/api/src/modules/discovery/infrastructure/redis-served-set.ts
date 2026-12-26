import type { RedisClient } from 'bun';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import type { ServedSet } from '../application/served-set';

// `feed:served:{member_id}:{local_day}` [DD §14] (MOD-07 plan §3.1): a Redis set of the member
// ids served that local day, expiring 48 hours after it is created. `add` is SADD then EXPIRE NX,
// so later adds never push the expiry out; `has` is SISMEMBER. Every command has a timeout
// (1MM-STD-16 §6) and a timeout rejects: the reaction route then fails closed with 503.

export const SERVED_TTL_SECONDS = 48 * 60 * 60;
export const SERVED_TIMEOUT_MS = 100;

export const servedKey = (memberId: string, localDay: string) =>
  `feed:served:${memberId}:${localDay}`;

// P-1006, TRX-782: the timeout may be the live `vendors.redis.command_timeout_ms`, read at each command.
const within = async <T>(work: Promise<T>, timeoutMs: LiveNumber): Promise<T> => {
  const ms = liveValue(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('served set timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** `prefix` is for tests on the shared development Redis; production uses none. */
export const redisServedSet = (
  redis: Pick<RedisClient, 'send'>,
  timeoutMs: LiveNumber = SERVED_TIMEOUT_MS,
  prefix = '',
): ServedSet => ({
  async has(memberId, targetId, localDay) {
    const answer: unknown = await within(
      redis.send('SISMEMBER', [prefix + servedKey(memberId, localDay), targetId]),
      timeoutMs,
    );
    return Number(answer) === 1;
  },
  async add(memberId, targetIds, localDay) {
    if (targetIds.length === 0) return;
    const key = prefix + servedKey(memberId, localDay);
    await within(
      (async () => {
        await redis.send('SADD', [key, ...targetIds]);
        await redis.send('EXPIRE', [key, String(SERVED_TTL_SECONDS), 'NX']);
      })(),
      timeoutMs,
    );
  },
});
