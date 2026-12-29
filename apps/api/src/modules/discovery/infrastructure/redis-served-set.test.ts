import { afterAll, describe, expect, test } from 'bun:test';
import { RedisClient } from 'bun';
import { randomUUID } from 'node:crypto';
import { redisServedSet, SERVED_TTL_SECONDS, servedKey } from './redis-served-set';
import { isUnknownCommand } from './redis-unknown-command';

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

  test('which is one SMISMEMBER for every id, in order; none sends nothing (P-1156)', async () => {
    const { redis, calls } = fake((_cmd, args) => args.slice(1).map((t) => (t === 'b' ? 1 : 0)));
    const set = redisServedSet(redis as never);
    expect(await set.which(MEMBER, [], DAY)).toEqual(new Set());
    expect(calls).toEqual([]);
    expect(await set.which(MEMBER, ['a', 'b', 'c'], DAY)).toEqual(new Set(['b']));
    expect(calls).toEqual([['SMISMEMBER', [servedKey(MEMBER, DAY), 'a', 'b', 'c']]]);
  });

  test('which rejects an answer of the wrong shape, never guessing', async () => {
    for (const answer of [1, [1], null]) {
      const { redis } = fake(() => answer);
      await expect(redisServedSet(redis as never).which(MEMBER, ['a', 'b'], DAY)).rejects.toThrow();
    }
  });

  // The reply Bun gives for a command the server does not know (Redis 7, 28 Dec 2026).
  const unknown = () => {
    const error = new Error(
      "ERR unknown command 'SMISMEMBER', with args beginning with: 'feed:served:x' 'a' ",
    );
    error.name = 'RedisError';
    return error;
  };

  test('a server without SMISMEMBER: one SISMEMBER per id, reported once, and SMISMEMBER never sent again', async () => {
    const { redis, calls } = fake((cmd, args) => {
      if (cmd === 'SMISMEMBER') throw unknown();
      return args[1] === 'b' ? 1 : 0;
    });
    const reported: string[] = [];
    const set = redisServedSet(redis as never, 100, '', (command) => reported.push(command));
    expect(await set.which(MEMBER, ['a', 'b', 'c'], DAY)).toEqual(new Set(['b']));
    expect(await set.which(MEMBER, ['b', 'd'], DAY)).toEqual(new Set(['b']));
    expect(reported).toEqual(['SMISMEMBER']);
    expect(calls.map(([cmd]) => cmd)).toEqual([
      'SMISMEMBER',
      'SISMEMBER',
      'SISMEMBER',
      'SISMEMBER',
      'SISMEMBER',
      'SISMEMBER',
    ]);
  });

  test('a timeout or another error is not a missing command: it rejects, nothing is reported, the next read tries SMISMEMBER again', async () => {
    for (const failing of [
      { send: () => new Promise(() => {}) },
      {
        send: () =>
          Promise.reject(
            new Error('WRONGTYPE Operation against a key holding the wrong kind of value'),
          ),
      },
    ]) {
      const sent: string[] = [];
      const redis = {
        send: (cmd: string) => (sent.push(cmd), failing.send()),
      };
      const reported: string[] = [];
      const set = redisServedSet(redis as never, 5, '', (command) => reported.push(command));
      await expect(set.which(MEMBER, ['a', 'b'], DAY)).rejects.toThrow();
      await expect(set.which(MEMBER, ['a', 'b'], DAY)).rejects.toThrow();
      expect(reported).toEqual([]);
      expect(sent).toEqual(['SMISMEMBER', 'SMISMEMBER']);
    }
  });

  test('isUnknownCommand: the server refusing the command only', () => {
    expect(isUnknownCommand(unknown())).toBe(true);
    expect(isUnknownCommand(new Error('ERR Command is not available: smismember'))).toBe(true);
    expect(isUnknownCommand(new Error('served set timed out'))).toBe(false);
    expect(isUnknownCommand(new Error('Connection closed'))).toBe(false);
    expect(isUnknownCommand(new Error('WRONGTYPE Operation against a key'))).toBe(false);
    expect(isUnknownCommand('unknown command')).toBe(false);
  });

  test('an error or a timeout rejects (the route fails closed)', async () => {
    const broken = { send: () => Promise.reject(new Error('down')) };
    const slow = { send: () => new Promise(() => {}) };
    for (const redis of [broken, slow]) {
      const set = redisServedSet(redis as never, 5);
      await expect(set.has(MEMBER, 'a', DAY)).rejects.toThrow();
      await expect(set.which(MEMBER, ['a'], DAY)).rejects.toThrow();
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

  test('which on the real server: the served ids of a list, none for another day (P-1156)', async () => {
    const set = redisServedSet(redis, 500, prefix);
    const ids: string[] = Array.from({ length: 50 }, () => randomUUID());
    const [first = '', last = ''] = [ids[0], ids[49]];
    await set.add(MEMBER, [first, last], '2026-12-14');
    expect(await set.which(MEMBER, ids, '2026-12-14')).toEqual(new Set([first, last]));
    expect(await set.which(MEMBER, ids, '2026-12-15')).toEqual(new Set());
  });
});
