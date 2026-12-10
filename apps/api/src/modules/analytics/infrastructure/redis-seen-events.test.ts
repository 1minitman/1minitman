import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../../platform/errors';
import {
  createRedisSeenEvents,
  RELEASE_MINE,
  SEEN_TTL_SECONDS,
  seenKey,
} from './redis-seen-events';

const MEMBER = 'm-1';
const fakeRedis = (answer: (cmd: string, args: string[]) => unknown) => {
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

describe('ids already received (rule 8; TRX-173)', () => {
  test('each id is SET NX with a 24-hour expiry under evt:seen:{member}:{id}', async () => {
    const { redis, calls } = fakeRedis((_cmd, args) => (args[0]?.endsWith(':b') ? null : 'OK'));
    const fresh = await createRedisSeenEvents(redis as never, 250, () => 'n-1').claim(MEMBER, [
      'a',
      'b',
    ]);
    expect([...fresh]).toEqual(['a']);
    expect(SEEN_TTL_SECONDS).toBe(86_400);
    expect(calls[0]).toEqual(['SET', [seenKey(MEMBER, 'a'), 'n-1', 'NX', 'EX', '86400']]);
    expect(seenKey(MEMBER, 'a')).toBe('evt:seen:m-1:a');
  });

  test('release deletes the keys in one call, and does nothing for none', async () => {
    const { redis, calls } = fakeRedis(() => 1);
    const seen = createRedisSeenEvents(redis as never);
    await seen.release(MEMBER, []);
    await seen.release(MEMBER, ['a', 'b']);
    expect(calls).toEqual([['DEL', ['evt:seen:m-1:a', 'evt:seen:m-1:b']]]);
  });

  test('fails closed: an error or a timeout is 503', async () => {
    const broken = { send: () => Promise.reject(new Error('down')) };
    const slow = { send: () => new Promise(() => {}) };
    for (const redis of [broken, slow]) {
      const claim = createRedisSeenEvents(redis as never, 5).claim(MEMBER, ['a']);
      await expect(claim).rejects.toBeInstanceOf(ProblemError);
      await expect(claim).rejects.toMatchObject({ code: 'dependency_unavailable' });
    }
  });

  test('a claim that fails part-way gives back only the keys holding its own nonce', async () => {
    const calls: [string, string[]][] = [];
    const redis = {
      send: (cmd: string, args: string[]) => {
        calls.push([cmd, args]);
        if (cmd === 'EVAL') return Promise.resolve(0);
        return args[0]?.endsWith(':b') ? new Promise(() => {}) : Promise.resolve('OK');
      },
    };
    const claim = createRedisSeenEvents(redis as never, 5, () => 'n-2').claim(MEMBER, ['a', 'b']);
    await expect(claim).rejects.toMatchObject({ code: 'dependency_unavailable' });
    expect(calls.at(-1)).toEqual([
      'EVAL',
      [RELEASE_MINE, '2', seenKey(MEMBER, 'a'), seenKey(MEMBER, 'b'), 'n-2'],
    ]);
    expect(RELEASE_MINE).toContain("redis.call('GET', key) == ARGV[1]");
  });
});
