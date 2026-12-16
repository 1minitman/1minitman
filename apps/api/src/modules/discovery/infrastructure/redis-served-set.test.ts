import { afterAll, describe, expect, test } from 'bun:test';
import { RedisClient } from 'bun';
import { randomUUID } from 'node:crypto';
import { redisServedSet, SERVED_TTL_SECONDS, servedKey } from './redis-served-set';

// The served set (MOD-07-API-04, P-0430): the command shape with a fake client, then the real
// thing on the development Redis under a random test prefix; every key written is deleted.

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const DAY = '2026-12-12';

const fake = (answer: (cmd: string, args: string[]) => unknown = () => 1) => {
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

describe('served set commands', () => {
  test('the key is feed:served:{member}:{local day}, kept 48 hours', () => {
    expect(servedKey(MEMBER, DAY)).toBe(`feed:served:${MEMBER}:${DAY}`);
    expect(SERVED_TTL_SECONDS).toBe(172_800);
  });

  test('add is SADD then EXPIRE NX (later adds never extend it); none adds nothing', async () => {
    const { redis, calls } = fake();
    const set = redisServedSet(redis as never);
    await set.add(MEMBER, [], DAY);
    expect(calls).toEqual([]);
    await set.add(MEMBER, ['a', 'b'], DAY);
    expect(calls).toEqual([
      ['SADD', [servedKey(MEMBER, DAY), 'a', 'b']],
      ['EXPIRE', [servedKey(MEMBER, DAY), '172800', 'NX']],
    ]);
  });

  test('has is SISMEMBER', async () => {
    const { redis, calls } = fake((_cmd, args) => (args[1] === 'a' ? 1 : 0));
    const set = redisServedSet(redis as never);
    expect(await set.has(MEMBER, 'a', DAY)).toBe(true);
    expect(await set.has(MEMBER, 'b', DAY)).toBe(false);
    expect(calls[0]).toEqual(['SISMEMBER', [servedKey(MEMBER, DAY), 'a']]);
  });

  test('an error or a timeout rejects (the route fails closed)', async () => {
    const broken = { send: () => Promise.reject(new Error('down')) };
    const slow = { send: () => new Promise(() => {}) };
    for (const redis of [broken, slow]) {
      const set = redisServedSet(redis as never, 5);
      await expect(set.has(MEMBER, 'a', DAY)).rejects.toThrow();
      await expect(set.add(MEMBER, ['a'], DAY)).rejects.toThrow();
    }
  });
});

const redisUrl = process.env.REDIS_URL;
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !redisUrl) throw new Error('Served-set tests need REDIS_URL in CI');

describe.skipIf(!redisUrl)('served set on Redis', () => {
  const redis = new RedisClient(redisUrl ?? '');
  const prefix = `test:p430:${randomUUID()}:`;
  afterAll(async () => {
    const keys = (await redis.send('KEYS', [`${prefix}*`])) as string[];
    if (keys.length > 0) await redis.del(...keys);
    redis.close();
  });

  test('add, has, per member and per day, with a 48-hour expiry set once', async () => {
    const set = redisServedSet(redis, 500, prefix);
    const [a, b] = [randomUUID(), randomUUID()];
    await set.add(MEMBER, [a], DAY);
    expect(await set.has(MEMBER, a, DAY)).toBe(true);
    expect(await set.has(MEMBER, b, DAY)).toBe(false);
    expect(await set.has(MEMBER, a, '2026-12-13')).toBe(false);
    expect(await set.has(randomUUID(), a, DAY)).toBe(false);

    const key = prefix + servedKey(MEMBER, DAY);
    const ttl = Number(await redis.send('TTL', [key]));
    expect(ttl).toBeGreaterThan(SERVED_TTL_SECONDS - 10);
    expect(ttl).toBeLessThanOrEqual(SERVED_TTL_SECONDS);
    await redis.send('EXPIRE', [key, '100']);
    await set.add(MEMBER, [b], DAY);
    expect(await set.has(MEMBER, b, DAY)).toBe(true);
    expect(Number(await redis.send('TTL', [key]))).toBeLessThanOrEqual(100);
  });
});
