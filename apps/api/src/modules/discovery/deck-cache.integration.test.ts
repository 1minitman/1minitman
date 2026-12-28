import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { RedisClient } from 'bun';
import type { CachedDeck, DeckCandidate } from './domain/deck';
import { deckCacheKey, redisDeckCache } from './infrastructure/redis-deck';

// P-1183 (TRX-957) on the development Redis: the deck's stamped list and its compare-and-set. The
// remainder a page writes back replaces the list only while it still carries the stamp the page
// read, in one script, keeping the list's TTL; a refill written in between stands. Member ids are
// random and every key written is deleted.

const redisUrl = process.env.REDIS_URL;
const ready = Boolean(redisUrl);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) throw new Error('Deck cache tests need REDIS_URL in CI');

const candidate = (n: number): DeckCandidate => ({
  userId: `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  spotlight: false,
  sharedSpecs: [],
  lastActive: 'today',
  distanceBand: '2',
});

describe.skipIf(!ready)('the deck’s stamped list on Redis (P-1183)', () => {
  let redis: RedisClient;
  const keys: string[] = [];
  const memberOf = () => {
    const id = randomUUID();
    keys.push(deckCacheKey(id, 'for_you'));
    return id;
  };
  const deckOf = (candidates: DeckCandidate[], stamp = randomUUID()): CachedDeck => ({
    candidates,
    stamp,
    day: '2026-12-28',
    builtAt: Date.now(),
  });

  beforeAll(() => {
    redis = new RedisClient(redisUrl ?? '');
  });

  afterAll(async () => {
    if (keys.length > 0) await redis.del(...keys);
    redis.close();
  });

  test('a list is kept for a day and read back as written', async () => {
    const member = memberOf();
    const cache = redisDeckCache(redis);
    const deck = deckOf([1, 2, 3].map(candidate));
    await cache.set(member, 'for_you', deck);
    expect(await cache.get(member, 'for_you')).toEqual(deck);
    const ttl = Number(await redis.send('TTL', [deckCacheKey(member, 'for_you')]));
    expect(ttl).toBeGreaterThan(86_400 - 60);
    expect(ttl).toBeLessThanOrEqual(86_400);
  });

  test('the remainder replaces its own list only, keeping the TTL; a refill in between stands; a gone list stays gone', async () => {
    const member = memberOf();
    const key = deckCacheKey(member, 'for_you');
    const cache = redisDeckCache(redis);
    const read = deckOf([1, 2, 3, 4].map(candidate));
    await cache.set(member, 'for_you', read);
    await redis.send('EXPIRE', [key, '1234']);
    expect(await cache.keep(member, 'for_you', { ...read, candidates: [candidate(4)] })).toBe(true);
    expect((await cache.get(member, 'for_you'))?.candidates).toEqual([candidate(4)]);
    const ttl = Number(await redis.send('TTL', [key]));
    expect(ttl).toBeGreaterThan(1200);
    expect(ttl).toBeLessThanOrEqual(1234);

    // Sent in order on one connection: a page's write, a refill, then a later page's write from the
    // list it read before the refill. The refill's list is what remains.
    const refill = deckOf([9, 10].map(candidate));
    const results = await Promise.all([
      cache.keep(member, 'for_you', { ...read, candidates: [candidate(3), candidate(4)] }),
      cache.set(member, 'for_you', refill),
      cache.keep(member, 'for_you', { ...read, candidates: [] }),
    ]);
    expect(results).toEqual([true, undefined, false]);
    expect(await cache.get(member, 'for_you')).toEqual(refill);

    // Expired or dropped (P-1155's invalidation) since the read: nothing is written back.
    await redis.del(key);
    expect(await cache.keep(member, 'for_you', refill)).toBe(false);
    expect(await redis.exists(key)).toBe(false);
  });

  test('the whole stamp is compared: one differing in its last character is another list', async () => {
    const member = memberOf();
    const key = deckCacheKey(member, 'for_you');
    const cache = redisDeckCache(redis);
    const stored = deckOf([candidate(1)]);
    await cache.set(member, 'for_you', stored);
    const before = await redis.get(key);
    const last = stored.stamp.at(-1) === '0' ? '1' : '0';
    const other = { ...stored, stamp: `${stored.stamp.slice(0, -1)}${last}`, candidates: [] };
    expect(await cache.keep(member, 'for_you', other)).toBe(false);
    expect(await redis.get(key)).toBe(before);
  });
});
