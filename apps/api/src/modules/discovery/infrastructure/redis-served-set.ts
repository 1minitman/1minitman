import type { RedisClient } from 'bun';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import type { ServedSet } from '../application/served-set';
import { isUnknownCommand, type OnUnsupportedCommand } from './redis-unknown-command';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

// `feed:served:{member_id}:{local_day}` [DD §14] (MOD-07 plan §3.1): a Redis set of the member
// ids served that local day, expiring 48 hours after it is created. `add` is SADD then EXPIRE NX,
// so later adds never push the expiry out; `has` is SISMEMBER and `which` one SMISMEMBER (P-1156,
// Redis 6.2 or later). A server that refuses SMISMEMBER as unknown is reported once through
// `onUnsupported`, and `which` then sends one SISMEMBER per id for the life of the process. Every command has a timeout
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
  timeoutMs: LiveNumber = defaultRedisCommandTimeout,
  prefix = '',
  onUnsupported?: OnUnsupportedCommand,
): ServedSet => {
  let batchUnsupported = false;
  const has = async (memberId: string, targetId: string, localDay: string) => {
    const answer: unknown = await within(
      redis.send('SISMEMBER', [prefix + servedKey(memberId, localDay), targetId]),
      timeoutMs,
    );
    return Number(answer) === 1;
  };
  // One SISMEMBER per id; the first failure rejects (P-1150: the deck then stops reading).
  const eachOf = async (memberId: string, targetIds: readonly string[], localDay: string) => {
    const seen = new Set<string>();
    for (const id of targetIds) {
      if (await has(memberId, id, localDay)) seen.add(id);
    }
    return seen;
  };
  return {
    has,
    async which(memberId, targetIds, localDay) {
      if (targetIds.length === 0) return new Set<string>();
      if (batchUnsupported) return eachOf(memberId, targetIds, localDay);
      let answer: unknown;
      try {
        answer = await within(
          redis.send('SMISMEMBER', [prefix + servedKey(memberId, localDay), ...targetIds]),
          timeoutMs,
        );
      } catch (error) {
        if (!isUnknownCommand(error)) throw error;
        batchUnsupported = true;
        onUnsupported?.('SMISMEMBER', error);
        return eachOf(memberId, targetIds, localDay);
      }
      if (!Array.isArray(answer) || answer.length !== targetIds.length) {
        throw new Error('served set answered out of shape');
      }
      const seen = new Set<string>();
      targetIds.forEach((id, i) => {
        if (Number(answer[i]) === 1) seen.add(id);
      });
      return seen;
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
  };
};
