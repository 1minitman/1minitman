import { withMemberTx, type Database } from '@1minitman/db';
import type { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { presenceKey, withTimeout } from '../../../platform/realtime';
import type { LiveNumber } from '../../../platform/settings';
import {
  HIDDEN,
  PRESENCE_PREF_TTL_SECONDS,
  PRESENCE_TTL_SECONDS,
  type LivePresenceStore,
  type PreferenceSource,
  type SavedPreference,
} from '../application/presence';
import { PRESENCE_VALUES } from '../domain/status';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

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

/** P-1022 (TRX-798): each command has the live `vendors.redis.command_timeout_ms`. */
export const redisLivePresence = (
  redis: Pick<RedisClient, 'send' | 'del' | 'get'>,
  timeoutMs: LiveNumber = defaultRedisCommandTimeout,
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
    return asSaved(
      await withTimeout(redis.get(presencePrefKey(userId)), timeoutMs, 'presence preference read'),
    );
  },
  async cachePreference(userId, preference) {
    await withTimeout(
      redis.send('SET', [
        presencePrefKey(userId),
        preference,
        'EX',
        String(PRESENCE_PREF_TTL_SECONDS),
      ]),
      timeoutMs,
      'presence preference write',
    );
  },
  async forgetPreference(userId) {
    await withTimeout(redis.del(presencePrefKey(userId)), timeoutMs, 'presence preference forget');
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
