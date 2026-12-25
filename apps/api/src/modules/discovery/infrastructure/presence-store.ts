import { withMemberTx, type Database } from '@1minitman/db';
import type { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { presenceKey, REALTIME_REDIS_TIMEOUT_MS, withTimeout } from '../../../platform/realtime';
import type { LiveNumber } from '../../../platform/settings';
import {
  PRESENCE_PREF_TTL_SECONDS,
  PRESENCE_TTL_SECONDS,
  type LivePresenceStore,
  type PreferenceSource,
} from '../application/presence';
import { PRESENCE_VALUES, type Presence } from '../domain/status';

// Redis and PostgreSQL behind the presence writer (P-0437; TRX-238).

/** The read-through copy of `profiles.presence_pref` (TRX-238; not a [DD §14] key). */
export const presencePrefKey = (userId: string) => `presence_pref:${userId}`;

const asPresence = (value: string | null): Presence | null =>
  value !== null && (PRESENCE_VALUES as readonly string[]).includes(value)
    ? (value as Presence)
    : null;

/** P-1022 (TRX-798): each command has the live `vendors.redis.command_timeout_ms`. */
export const redisLivePresence = (
  redis: Pick<RedisClient, 'send' | 'del' | 'get'>,
  timeoutMs: LiveNumber = REALTIME_REDIS_TIMEOUT_MS,
): LivePresenceStore => ({
  async put(userId, presence, onlyIfLive) {
    await withTimeout(
      redis.send('SET', [
        presenceKey(userId),
        presence,
        'EX',
        String(PRESENCE_TTL_SECONDS),
        ...(onlyIfLive ? ['XX'] : []),
      ]),
      timeoutMs,
      'presence write',
    );
  },
  async drop(userId) {
    await withTimeout(redis.del(presenceKey(userId)), timeoutMs, 'presence drop');
  },
  async cachedPreference(userId) {
    return asPresence(
      await withTimeout(redis.get(presencePrefKey(userId)), timeoutMs, 'presence preference read'),
    );
  },
  async cachePreference(userId, presence) {
    await withTimeout(
      redis.send('SET', [
        presencePrefKey(userId),
        presence,
        'EX',
        String(PRESENCE_PREF_TTL_SECONDS),
      ]),
      timeoutMs,
      'presence preference write',
    );
  },
});

export const postgresPreferenceSource = (database: Database): PreferenceSource => ({
  presencePreference: (userId) =>
    withMemberTx(database, userId, async (tx) => {
      const [row] = await tx.execute<{ presence: string }>(sql`
        SELECT presence_pref::text AS presence FROM profiles WHERE user_id = ${userId}::uuid`);
      return asPresence(row?.presence ?? null);
    }),
});
