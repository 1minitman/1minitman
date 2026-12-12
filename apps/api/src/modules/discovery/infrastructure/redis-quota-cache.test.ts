import { afterAll, describe, expect, test } from 'bun:test';
import { RedisClient } from 'bun';
import { randomUUID } from 'node:crypto';
import { PUT_SCRIPT, quotaExpiresAt, quotaKey, redisQuotaCache } from './redis-quota-cache';

// The spec-quota fast path (MOD-07-API-03, P-0429): the command shape with a fake client, then the
// real thing on the development Redis under a random test prefix; every key written is deleted.

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const DAY = '2026-12-12';

const fake = (answer: (cmd: string, args: string[]) => unknown) => {
  const calls: [string, string[]][] = [];
  return {
    calls,
    redis: {
      send: (cmd: string, args: string[]) => {
        calls.push([cmd, args]);
        return Promise.resolve(answer(cmd, args));
      },
    },
  };
};

describe('quota cache commands', () => {
  test('the key is quota:specs:{member}:{local day}; it lives to the day’s latest end + 24 h', () => {
    expect(quotaKey(MEMBER, DAY)).toBe(`quota:specs:${MEMBER}:${DAY}`);
    // 2026-12-13 12:00 UTC (the end of 12 Dec at UTC−12), plus 24 hours.
    expect(quotaExpiresAt(DAY)).toBe(Date.parse('2026-12-14T12:00:00Z') / 1000);
  });

  test('get is HMGET used limit; a miss, an unreadable value or a missing limit is null', async () => {
    const answers: unknown[] = [
      ['7', '25'],
      ['70', 'none'],
      [null, null],
      ['x', '25'],
      ['7', null],
      'junk',
    ];
    const { redis, calls } = fake(() => answers.shift());
    const cache = redisQuotaCache(redis as never);
    expect(await cache.get(MEMBER, DAY)).toEqual({ used: 7, limit: 25 });
    expect(await cache.get(MEMBER, DAY)).toEqual({ used: 70, limit: null });
    for (let i = 0; i < 4; i += 1) expect(await cache.get(MEMBER, DAY)).toBeNull();
    expect(calls[0]).toEqual(['HMGET', [quotaKey(MEMBER, DAY), 'used', 'limit']]);
  });

  test('put is one script: key, used, limit (none for no limit), expire-at', async () => {
    const { redis, calls } = fake(() => 1);
    const cache = redisQuotaCache(redis as never, 100, 'p:');
    await cache.put(MEMBER, DAY, { used: 3, limit: 25 });
    await cache.put(MEMBER, DAY, { used: 4, limit: null });
    const at = String(quotaExpiresAt(DAY));
    expect(calls).toEqual([
      ['EVAL', [PUT_SCRIPT, '1', `p:${quotaKey(MEMBER, DAY)}`, '3', '25', at]],
      ['EVAL', [PUT_SCRIPT, '1', `p:${quotaKey(MEMBER, DAY)}`, '4', 'none', at]],
    ]);
  });

  test('an error or a timeout rejects (the caller falls back or ignores it)', async () => {
    const broken = { send: () => Promise.reject(new Error('down')) };
    const slow = { send: () => new Promise(() => {}) };
    for (const redis of [broken, slow]) {
      const cache = redisQuotaCache(redis as never, 5);
      await expect(cache.get(MEMBER, DAY)).rejects.toThrow();
      await expect(cache.put(MEMBER, DAY, { used: 1, limit: 25 })).rejects.toThrow();
    }
  });
});

const redisUrl = process.env.REDIS_URL;
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !redisUrl) throw new Error('Quota cache tests need REDIS_URL in CI');

describe.skipIf(!redisUrl)('quota cache on Redis', () => {
  const redis = new RedisClient(redisUrl ?? '');
  const prefix = `test:p429:${randomUUID()}:`;
  afterAll(async () => {
    const keys = (await redis.send('KEYS', [`${prefix}*`])) as string[];
    if (keys.length > 0) await redis.del(...keys);
    redis.close();
  });

  test('put then get; used never moves back; per member and per day; the expiry is set', async () => {
    const cache = redisQuotaCache(redis, 500, prefix);
    const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect(await cache.get(MEMBER, day)).toBeNull();
    await cache.put(MEMBER, day, { used: 5, limit: 25 });
    expect(await cache.get(MEMBER, day)).toEqual({ used: 5, limit: 25 });
    // A write that commits earlier but arrives later never lowers the count.
    await cache.put(MEMBER, day, { used: 4, limit: 25 });
    expect(await cache.get(MEMBER, day)).toEqual({ used: 5, limit: 25 });
    // The same count refreshes the limit (a role change confirmed by the database).
    await cache.put(MEMBER, day, { used: 5, limit: 50 });
    expect(await cache.get(MEMBER, day)).toEqual({ used: 5, limit: 50 });
    await cache.put(MEMBER, day, { used: 6, limit: null });
    expect(await cache.get(MEMBER, day)).toEqual({ used: 6, limit: null });
    expect(await cache.get(randomUUID(), day)).toBeNull();
    expect(await cache.get(MEMBER, DAY)).toBeNull();

    const expireAt = Number(await redis.send('EXPIRETIME', [prefix + quotaKey(MEMBER, day)]));
    expect(expireAt).toBe(quotaExpiresAt(day));
  });
});
