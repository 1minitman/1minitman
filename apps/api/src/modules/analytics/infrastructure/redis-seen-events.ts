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

export const createRedisSeenEvents = (
  redis: Pick<RedisClient, 'send'>,
  timeoutMs: number = SEEN_TIMEOUT_MS,
): SeenEvents => ({
  async claim(memberId, ids) {
    try {
      const answers = await within(
        Promise.all(
          ids.map((id) =>
            redis.send('SET', [seenKey(memberId, id), '1', 'NX', 'EX', String(SEEN_TTL_SECONDS)]),
          ),
        ),
        timeoutMs,
      );
      return new Set(ids.filter((_, i) => answers[i] === 'OK'));
    } catch {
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
