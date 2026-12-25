import { withMemberTx, type Database } from '@1minitman/db';
import type { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { presenceKey } from '../../../platform/realtime';
import {
  HIDDEN,
  PRESENCE_PREF_TTL_SECONDS,
  PRESENCE_TTL_SECONDS,
  type LivePresenceStore,
  type PreferenceSource,
  type SavedPreference,
} from '../application/presence';
import { PRESENCE_VALUES } from '../domain/status';

// Redis and PostgreSQL behind the presence writer (P-0437; TRX-238).

/**
 * The read-through copy of `profiles.presence_pref`, or `hidden` when the member's
 * `show_active_status` is off (TRX-238, P-1030; not a [DD §14] key).
 */
export const presencePrefKey = (userId: string) => `presence_pref:${userId}`;

const asSaved = (value: string | null): SavedPreference | null =>
  value !== null && (value === HIDDEN || (PRESENCE_VALUES as readonly string[]).includes(value))
    ? (value as SavedPreference)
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
    return asSaved(await redis.get(presencePrefKey(userId)));
  },
  async cachePreference(userId, preference) {
    await redis.send('SET', [
      presencePrefKey(userId),
      preference,
      'EX',
      String(PRESENCE_PREF_TTL_SECONDS),
    ]);
  },
  async forgetPreference(userId) {
    await redis.del(presencePrefKey(userId));
  },
});

export const postgresPreferenceSource = (database: Database): PreferenceSource => ({
  presencePreference: (userId) =>
    withMemberTx(database, userId, async (tx) => {
      // P-1030: Show active status off hides the member, with or without a profile.
      const [row] = await tx.execute<{ presence: string | null }>(sql`
        SELECT CASE WHEN NOT coalesce(s.show_active_status, true) THEN ${HIDDEN}
                    ELSE p.presence_pref::text END AS presence
          FROM users u
          LEFT JOIN profiles p ON p.user_id = u.id
          LEFT JOIN user_settings s ON s.user_id = u.id
         WHERE u.id = ${userId}::uuid`);
      return asSaved(row?.presence ?? null);
    }),
});
