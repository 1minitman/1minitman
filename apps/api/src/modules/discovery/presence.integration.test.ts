import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { presenceKey } from '../../platform/realtime';
import {
  createPresenceWriter,
  INVISIBLE_ENTITLEMENT,
  postgresPreferenceSource,
  PRESENCE_PREF_TTL_SECONDS,
  PRESENCE_TTL_SECONDS,
  presencePrefKey,
  redisLivePresence,
} from './index';

// Live presence on Redis and PostgreSQL (P-0437; TRX-238): the keys, their lifetimes and SET XX,
// the profile read as the member, and the writer end to end. Keys are this run's members only;
// the members are removed after, and so are their keys.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl || !redisUrl)('live presence on Redis (P-0437)', () => {
  let database: Database;
  let admin: Database;
  const redis = new RedisClient(redisUrl ?? '');
  const members: string[] = [];
  let n = 0;

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
  });
  afterAll(async () => {
    for (const id of members) await redis.del(presenceKey(id), presencePrefKey(id));
    await withSharedTablesLock(
      () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`presence.${run}.%`}`),
      adminUrl,
    );
    redis.close();
    await database.close();
    await admin.close();
  });

  const member = async (presence: string | null) => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`presence.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    const id = row!.id;
    members.push(id);
    if (presence) {
      await admin.db.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                              presence_pref)
        VALUES (${id}::uuid, ${`Prs${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term',
                ${presence}::presence_t)`);
    }
    return id;
  };
  const entitlements = (invisible: boolean): EntitlementResolver => ({
    resolve: () =>
      Promise.resolve({ entitlements: { [INVISIBLE_ENTITLEMENT]: invisible } } as never),
  });
  const writer = (invisible: boolean) =>
    createPresenceWriter({
      live: redisLivePresence(redis),
      preferences: postgresPreferenceSource(database),
      entitlements: entitlements(invisible),
    });
  const ttl = (key: string) => redis.ttl(key);

  test('a heartbeat writes presence:{user_id} for 120 s and caches the preference for a day', async () => {
    const id = await member('away');
    await writer(false).heartbeat(id);
    expect(await redis.get(presenceKey(id))).toBe('away');
    expect(await ttl(presenceKey(id))).toBeGreaterThan(PRESENCE_TTL_SECONDS - 5);
    expect(await ttl(presenceKey(id))).toBeLessThanOrEqual(PRESENCE_TTL_SECONDS);
    expect(await redis.get(presencePrefKey(id))).toBe('away');
    expect(await ttl(presencePrefKey(id))).toBeGreaterThan(PRESENCE_PREF_TTL_SECONDS - 5);
  });

  test('switching to invisible removes the live key immediately, and heartbeats keep it away', async () => {
    const id = await member('online');
    await writer(true).heartbeat(id);
    expect(await redis.get(presenceKey(id))).toBe('online');
    await writer(true).saved(id, 'invisible');
    expect(await redis.exists(presenceKey(id))).toBe(false);
    expect(await redis.get(presencePrefKey(id))).toBe('invisible');
    await writer(true).heartbeat(id);
    expect(await redis.exists(presenceKey(id))).toBe(false);
    // Gold ends: the same stored choice now shows online.
    await writer(false).heartbeat(id);
    expect(await redis.get(presenceKey(id))).toBe('online');
  });

  test('a change while not connected writes no live key (SET XX); a member with no profile shows online', async () => {
    const offline = await member('online');
    await writer(false).saved(offline, 'dnd');
    expect(await redis.exists(presenceKey(offline))).toBe(false);
    expect(await redis.get(presencePrefKey(offline))).toBe('dnd');
    const noProfile = await member(null);
    expect(await postgresPreferenceSource(database).presencePreference(noProfile)).toBeNull();
    await writer(false).heartbeat(noProfile);
    expect(await redis.get(presenceKey(noProfile))).toBe('online');
  });

  test('a copy that is not a presence is ignored and the profile is read again', async () => {
    const id = await member('dnd');
    await redis.send('SET', [presencePrefKey(id), 'busy']);
    expect(await redisLivePresence(redis).cachedPreference(id)).toBeNull();
    await writer(false).heartbeat(id);
    expect(await redis.get(presenceKey(id))).toBe('dnd');
    expect(await redis.get(presencePrefKey(id))).toBe('dnd');
  });
});
