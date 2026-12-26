import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { presenceKey } from '../../platform/realtime';
import { createAccountRepository } from '../member-identity';
import {
  createMatchViews,
  createPresenceWriter,
  HIDDEN,
  INVISIBLE_ENTITLEMENT,
  postgresMatchReader,
  postgresPreferenceSource,
  PRESENCE_PREF_TTL_SECONDS,
  PRESENCE_TTL_SECONDS,
  presencePrefKey,
  redisLivePresence,
  redisPresence,
} from './index';

// Live presence on Redis and PostgreSQL (P-0437; TRX-238): the keys, their lifetimes and SET XX,
// the profile read as the member, and the writer end to end. Keys are this run's members only;
// the members are removed after, and so are their keys. P-1030 (TRX-806): D17's "Show active
// status" off keeps the member's key away, whatever their plan, and the match card says so too.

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
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, role, is_verified,
                         verified_at)
      VALUES (${`presence.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10,
              'ACTIVE', true, now())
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
  /** D17's "Show active status", as the member's own settings save writes it. */
  const showActiveStatus = (id: string, shown: boolean) =>
    createAccountRepository(database).updateSettings(id, { show_active_status: shown });

  /** The other member's card in `GET /v1/matches/{id}`, read by `viewer`, on a live match. */
  const matchCard = async (viewer: string, other: string) => {
    const [a, b] = viewer < other ? [viewer, other] : [other, viewer];
    const [m] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day')
      RETURNING id::text AS id`);
    const views = createMatchViews({
      reader: postgresMatchReader(database),
      signer: { sign: () => Promise.resolve(null) },
      consent: {
        sensitiveSets: () => Promise.resolve(new Map()),
        hasConsent: () => Promise.resolve(false),
      },
      presence: redisPresence(redis),
      badge: { clear: () => Promise.resolve() },
      entitlements: entitlements(false),
    });
    return (await views.view(viewer, m!.id)).other;
  };

  test('P-1030: Show active status off: a heartbeat leaves no presence key, even with Invisible held; the deck’s presence read and the match card say not active', async () => {
    const viewer = await member('online');
    const hidden = await member('online');
    await showActiveStatus(hidden, false);
    for (const invisible of [false, true]) {
      await writer(invisible).heartbeat(hidden);
      expect(await redis.exists(presenceKey(hidden))).toBe(false);
    }
    expect(await redis.get(presencePrefKey(hidden))).toBe(HIDDEN);
    expect(await postgresPreferenceSource(database).presencePreference(hidden)).toBe(HIDDEN);
    // The deck's cards and the match view read the same presence key.
    expect([...(await redisPresence(redis).present([hidden]))]).toEqual([]);
    expect((await matchCard(viewer, hidden)).active_now).toBe(false);
    // A status saved meanwhile does not bring the key back.
    await writer(false).saved(hidden, 'dnd');
    expect(await redis.exists(presenceKey(hidden))).toBe(false);
  });

  test('P-1030: the match card masks a member whose Show active status is off, even if a stale key says online; a shown one reads active', async () => {
    const viewer = await member('online');
    const hidden = await member('online');
    const shown = await member('online');
    await showActiveStatus(hidden, false);
    // A key left from before the switch (written straight, as a lost drop would leave it).
    await redis.send('SET', [presenceKey(hidden), 'online', 'EX', '60']);
    await writer(false).heartbeat(shown);
    expect((await matchCard(viewer, hidden)).active_now).toBe(false);
    expect((await matchCard(viewer, shown)).active_now).toBe(true);
  });

  test('P-1030: turning Show active status off drops the key at once; turning it back on restores it', async () => {
    const id = await member('away');
    await writer(false).heartbeat(id);
    expect(await redis.get(presenceKey(id))).toBe('away');
    expect(await redis.get(presencePrefKey(id))).toBe('away');
    await showActiveStatus(id, false);
    await writer(false).activeStatusSaved(id, false);
    expect(await redis.exists(presenceKey(id))).toBe(false);
    expect(await redis.exists(presencePrefKey(id))).toBe(false);
    await writer(false).heartbeat(id);
    expect(await redis.exists(presenceKey(id))).toBe(false);
    await showActiveStatus(id, true);
    await writer(false).activeStatusSaved(id, true);
    expect(await redis.get(presenceKey(id))).toBe('away');
    expect(await redis.get(presencePrefKey(id))).toBe('away');
    expect(await ttl(presenceKey(id))).toBeGreaterThan(PRESENCE_TTL_SECONDS - 5);
  });
});
