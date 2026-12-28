import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, locked, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  FEED_CACHE_TTL_SECONDS,
  FEED_REFILL_RECENT_SECONDS,
  FEED_REFILL_SET,
  createFeedRefill,
  feedCacheKey,
  feedRefilledKey,
  parseRefillRequest,
  refillFeeds,
  refillRedisFromEnv,
  type RefillRedis,
} from './feed-refill';

// MOD-07-WRK-01 `feed.refill` (P-0622, TRX-405) on PostgreSQL, as the worker: the queued tabs are
// rebuilt from discovery_candidates() (0194) into the list the deck reads, for 15 minutes; a tab
// rebuilt in the last minute is skipped; junk is dropped; an aborted run puts its rest back. Redis is
// an in-memory stand-in for the few commands the job sends. Members sit at a random spot in the
// Southern Ocean, so the viewer's 10 km hold only this file's members.

/** SPOP, SADD and SET (EX, NX) as Redis answers them. */
const memoryRedis = (failSet: ReadonlySet<string> = new Set()) => {
  const sets = new Map<string, Set<string>>();
  const values = new Map<string, { value: string; seconds: number }>();
  let closed = false;
  const redis: RefillRedis = {
    send: (command, args) => {
      const [key, ...rest] = args;
      if (command === 'SPOP') {
        const set = sets.get(key!) ?? new Set<string>();
        const taken = [...set].slice(0, Number(rest[0]));
        for (const value of taken) set.delete(value);
        return Promise.resolve(taken);
      }
      if (command === 'SADD') {
        const set = sets.get(key!) ?? new Set<string>();
        rest.forEach((value) => set.add(value));
        sets.set(key!, set);
        return Promise.resolve(rest.length);
      }
      if (command === 'SET') {
        if (failSet.has(key!)) return Promise.reject(new Error('redis write failed'));
        if (rest.includes('NX') && values.has(key!)) return Promise.resolve(null);
        values.set(key!, { value: rest[0]!, seconds: Number(rest[rest.indexOf('EX') + 1]) });
        return Promise.resolve('OK');
      }
      return Promise.reject(new Error(`unexpected ${command}`));
    },
    close: () => {
      closed = true;
    },
  };
  return { redis, sets, values, closed: () => closed };
};

describe.skipIf(!databaseTestsReady)('feed.refill on PostgreSQL (P-0622)', () => {
  let worker: Database;
  const run = crypto.randomUUID().slice(0, 8);
  const members: string[] = [];
  const LAT = -55 - Math.random() * 5;
  const LON = -170 + Math.random() * 340;

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await locked(
      () => worker.sql`DELETE FROM users WHERE id = ANY(${`{${members.join(',')}}`}::uuid[])`,
    );
    await worker.close();
  });

  const member = async (gender: 'man' | 'woman', interestedIn: 'men' | 'women', km: number) => {
    const id = crypto.randomUUID();
    members.push(id);
    await worker.sql`INSERT INTO users (id, email, first_name, status, last_active_at)
                     VALUES (${id}, ${`refill-${run}-${id.slice(0, 8)}@example.test`}, 'Test', 'active', now())`;
    await worker.sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, location)
      VALUES (${id}, ${`Refill${'abcdefghijklmnop'[members.length % 16]}`}, current_date - interval '30 years',
              ${gender}::gender_t, ${interestedIn}::interest_t, 'long_term',
              ${`SRID=4326;POINT(${LON} ${LAT + km * 0.009})`}::geography)`;
    return id;
  };

  /** P-1183: the day a request names, and the stored list as the deck reads it. */
  const DAY = '2026-12-28';
  const STORED = new RegExp(`^v2:([0-9a-f-]{36}):${DAY}:(\\d+):`);
  const listOf = (value: string) => {
    const header = STORED.exec(value);
    expect(header).not.toBeNull();
    return JSON.parse(value.slice(header![0].length)) as { userId: string }[];
  };

  test('a request is `<member>:<tab>:<0|1>:<day>` for a sourced tab (P-1183); anything else is not one', () => {
    const id = '0190a000-0000-7000-8000-000000000622';
    expect(parseRefillRequest(`${id}:for_you:0:${DAY}`)).toEqual({
      memberId: id,
      tab: 'for_you',
      dealbreakers: false,
      day: DAY,
    });
    expect(parseRefillRequest(`${id}:international:1:2026-12-29`)).toEqual({
      memberId: id,
      tab: 'international',
      dealbreakers: true,
      day: '2026-12-29',
    });
    for (const junk of [
      `${id}:nearby:0:${DAY}`,
      `${id}:for_you:2:${DAY}`,
      `${id}:for_you`,
      // Queued before P-1183 (no day): dropped, the deck builds that list itself.
      `${id}:for_you:0`,
      `${id}:for_you:0:x`,
      `${id}:for_you:0:${DAY}:x`,
      `x:for_you:0:${DAY}`,
      7,
      null,
    ]) {
      expect(parseRefillRequest(junk)).toBeNull();
    }
  });

  test('queued tabs are rebuilt into the deck’s list; recent ones skipped; junk dropped', async () => {
    const viewer = await member('woman', 'men', 0);
    const near = await member('man', 'women', 0.5);
    const recent = await member('woman', 'men', 0);
    const { redis, sets, values } = memoryRedis();
    sets.set(
      FEED_REFILL_SET,
      new Set([`${viewer}:for_you:0:${DAY}`, `${recent}:for_you:0:${DAY}`, 'junk']),
    );
    values.set(feedRefilledKey(recent, 'for_you'), { value: '1', seconds: 30 });
    const outcome = await refillFeeds(worker, redis);
    expect(outcome).toEqual({ rebuilt: 1, recent: 1, dropped: 1 });
    expect(sets.get(FEED_REFILL_SET)?.size).toBe(0);
    const list = values.get(feedCacheKey(viewer, 'for_you'))!;
    // P-1183: the deck's own day (DECK_CACHE_TTL_SECONDS), as a literal so a changed constant shows.
    expect(list.seconds).toBe(86_400);
    expect(FEED_CACHE_TTL_SECONDS).toBe(86_400);
    const cached = listOf(list.value) as unknown as Record<string, unknown>[];
    // Built now, under a stamp of its own (the deck's remainder never replaces it).
    expect(Math.abs(Number(STORED.exec(list.value)![2]) - Date.now())).toBeLessThan(60_000);
    expect(cached.filter((c) => c.userId === near)).toEqual([
      { userId: near, spotlight: false, sharedSpecs: [], lastActive: 'today', distanceBand: '2' },
    ]);
    expect(values.get(feedRefilledKey(viewer, 'for_you'))?.seconds).toBe(
      FEED_REFILL_RECENT_SECONDS,
    );
    // Asked again within the minute: skipped, the list untouched.
    sets.get(FEED_REFILL_SET)!.add(`${viewer}:for_you:0:${DAY}`);
    expect(await refillFeeds(worker, redis)).toEqual({ rebuilt: 0, recent: 1, dropped: 0 });
    expect(values.has(feedCacheKey(recent, 'for_you'))).toBe(false);
  });

  test('a batch is bounded, and an aborted run puts what it did not reach back', async () => {
    const viewers = [
      await member('woman', 'men', 0),
      await member('woman', 'men', 0),
      await member('woman', 'men', 0),
    ];
    const { redis, sets } = memoryRedis();
    sets.set(FEED_REFILL_SET, new Set(viewers.map((id) => `${id}:for_you:0:${DAY}`)));
    expect((await refillFeeds(worker, redis, { batchSize: 2 })).rebuilt).toBe(2);
    expect(sets.get(FEED_REFILL_SET)?.size).toBe(1);
    const stopped = new AbortController();
    stopped.abort();
    expect(await refillFeeds(worker, redis, { signal: stopped.signal })).toEqual({
      rebuilt: 0,
      recent: 0,
      dropped: 0,
    });
    expect(sets.get(FEED_REFILL_SET)?.size).toBe(1);
  });

  test('a request that fails does not cost the rest of the pop: the next one is rebuilt, the failure counted', async () => {
    const failing = await member('woman', 'men', 0);
    const good = await member('woman', 'men', 0);
    const { redis, sets, values } = memoryRedis(new Set([feedCacheKey(failing, 'for_you')]));
    // A set keeps no order: both are popped in one batch, whichever comes first.
    sets.set(FEED_REFILL_SET, new Set([`${failing}:for_you:0:${DAY}`, `${good}:for_you:0:${DAY}`]));
    expect(await refillFeeds(worker, redis)).toEqual({ rebuilt: 1, recent: 0, dropped: 1 });
    expect(values.has(feedCacheKey(good, 'for_you'))).toBe(true);
    expect(values.has(feedCacheKey(failing, 'for_you'))).toBe(false);
  });

  test('the deal-breaker flag is the request’s: :1 leaves out a candidate who misses a saved deal-breaker, :0 keeps them', async () => {
    const set = `test_${run.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!)}_refill`;
    const viewer = await member('woman', 'men', 0);
    const misses = await member('man', 'women', 0.5);
    // Catalogue and preference rows as the owner: the worker login does not write the catalogue.
    const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    await owner`INSERT INTO option_sets (key, label_key, needs_consent, show_on_profile)
                     VALUES (${set}, 'test.refill', NULL, true)`;
    try {
      await owner`INSERT INTO options (set_key, key, label_key, sort, is_prefer_not_to_say)
                       VALUES (${set}, 'yes', 'test.yes', 1, false)`;
      await owner`INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker)
                       VALUES (${viewer}, ${set}, true)`;
      await owner`INSERT INTO partner_preference_options (user_id, option_id, set_key)
                       SELECT ${viewer}, id, set_key FROM options WHERE set_key = ${set}`;
      const listFor = async (flag: '0' | '1') => {
        const { redis, sets, values } = memoryRedis();
        sets.set(FEED_REFILL_SET, new Set([`${viewer}:for_you:${flag}:${DAY}`]));
        await refillFeeds(worker, redis);
        return listOf(values.get(feedCacheKey(viewer, 'for_you'))!.value).map((c) => c.userId);
      };
      expect((await listFor('0')).includes(misses)).toBe(true);
      expect((await listFor('1')).includes(misses)).toBe(false);
    } finally {
      await owner`DELETE FROM partner_preference_options WHERE set_key = ${set}`;
      await owner`DELETE FROM partner_preference_sections WHERE set_key = ${set}`;
      await owner`DELETE FROM option_sets WHERE key = ${set}`;
      await owner.end();
    }
  });

  test('migration 0195: feed.refill runs every minute', async () => {
    const [row] = await worker.sql<{ cron: string | null }[]>`
      SELECT cron FROM worker_jobs WHERE name = 'feed.refill'`;
    expect(row?.cron).toBe('* * * * *');
  });

  test('the job closes its Redis, and without one it does nothing', async () => {
    const { redis, closed } = memoryRedis();
    const logger = recordingLogger();
    await createFeedRefill({ redis: () => redis }).handle({}, { database: worker, logger });
    expect(closed()).toBe(true);
    await createFeedRefill({ redis: () => null }).handle({}, { database: worker, logger });
    expect(logger.lines.map((line) => line.message)).toContain('feed refill skipped: no Redis');
  });

  test('Redis comes from REDIS_URL, or none without it', () => {
    const urls: string[] = [];
    const fake = memoryRedis().redis;
    const connect = (url: string) => (urls.push(url), fake);
    expect(refillRedisFromEnv({ REDIS_URL: ' redis://cache:6379 ' }, connect)).toBe(fake);
    expect(refillRedisFromEnv({ REDIS_URL: '  ' }, connect)).toBeNull();
    expect(refillRedisFromEnv({}, connect)).toBeNull();
    expect(urls).toEqual(['redis://cache:6379']);
  });
});
