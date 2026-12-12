import { withMemberTx, type Database } from '@1minitman/db';
import type { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { presenceKey } from '../../../platform/realtime';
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

export const redisLivePresence = (redis: RedisClient): LivePresenceStore => ({
  async put(userId, presence, onlyIfLive) {
    await redis.send('SET', [
      presenceKey(userId),
      presence,
      'EX',
      String(PRESENCE_TTL_SECONDS),
      ...(onlyIfLive ? ['XX'] : []),
    ]);
  },
  async drop(userId) {
    await redis.del(presenceKey(userId));
  },
  async cachedPreference(userId) {
    return asPresence(await redis.get(presencePrefKey(userId)));
  },
  async cachePreference(userId, presence) {
    await redis.send('SET', [
      presencePrefKey(userId),
      presence,
      'EX',
      String(PRESENCE_PREF_TTL_SECONDS),
    ]);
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
