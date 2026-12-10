import type { RedisClient } from 'bun';
import { ProblemError } from '../../../platform/errors';
import type { SeenEvents } from '../domain/ports';

// Rule 8 across retries (TRX-173, GAP-MOD18-19): `evt:seen:{member_id}:{event_id}`, set NX with a
// 24-hour expiry, the mobile outbox's "offline for a day" (plan §9). Per member, so two members'
// ids never collide. Never a column or a property. Fails closed: when Redis cannot answer, the
// batch is refused with 503 and nothing is written.

export const SEEN_TTL_SECONDS = 24 * 60 * 60;
export const SEEN_TIMEOUT_MS = 250;

export const seenKey = (memberId: string, eventId: string) => `evt:seen:${memberId}:${eventId}`;

const within = async <T>(work: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('seen-events store timed out')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Deletes each key that still holds this request's nonce, so a claim that failed part-way gives
 * back only what it took: an id another request (or an earlier batch) holds stays held.
 */
export const RELEASE_MINE = `for _, key in ipairs(KEYS) do
  if redis.call('GET', key) == ARGV[1] then redis.call('DEL', key) end
end
return 0`;

export const createRedisSeenEvents = (
  redis: Pick<RedisClient, 'send'>,
  timeoutMs: number = SEEN_TIMEOUT_MS,
  nonce: () => string = () => crypto.randomUUID(),
): SeenEvents => ({
  async claim(memberId, ids) {
    const mine = nonce();
    const keys = ids.map((id) => seenKey(memberId, id));
    try {
      const answers = await within(
        Promise.all(
          keys.map((key) => redis.send('SET', [key, mine, 'NX', 'EX', String(SEEN_TTL_SECONDS)])),
        ),
        timeoutMs,
      );
      return new Set(ids.filter((_, i) => answers[i] === 'OK'));
    } catch {
      // A timeout can follow some SETs that landed: give those back, or a retry of the same batch
      // would drop them for 24 hours. Best effort; if Redis is gone, the keys expire on their own.
      await within(
        redis.send('EVAL', [RELEASE_MINE, String(keys.length), ...keys, mine]),
        timeoutMs,
      ).catch(() => {});
      throw new ProblemError('dependency_unavailable');
    }
  },
  async release(memberId, ids) {
    if (ids.length === 0) return;
    await within(
      redis.send(
        'DEL',
        ids.map((id) => seenKey(memberId, id)),
      ),
      timeoutMs,
    );
  },
});
