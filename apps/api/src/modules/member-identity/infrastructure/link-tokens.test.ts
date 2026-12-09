import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../../platform/errors';
import {
  createRedisLinkTokens,
  LINK_TIMEOUT_MS,
  LINK_TOKEN_SECONDS,
  linkTokenKey,
  type PendingLink,
} from './link-tokens';

/** A Redis double with GET, SET (EX, XX KEEPTTL) and DEL. */
const fakeRedis = () => {
  const store = new Map<string, string>();
  const sent: string[][] = [];
  return {
    store,
    sent,
    send: (command: string, args: string[]): Promise<unknown> => {
      sent.push([command, ...args]);
      const [key, value, ...flags] = args as [string, string, ...string[]];
      if (command === 'GET') return Promise.resolve(store.get(key) ?? null);
      if (command === 'DEL') return Promise.resolve(store.delete(key) ? 1 : 0);
      if (flags.includes('XX') && !store.has(key)) return Promise.resolve(null);
      store.set(key, value);
      return Promise.resolve('OK');
    },
  };
};

const link: PendingLink = {
  memberId: '00000000-0000-7000-8000-000000000001',
  provider: 'google',
  sub: 'g-1',
  email: 'member@example.test',
  emailVerified: true,
  isPrivateRelay: false,
  device: {
    fingerprintHash: 'ab'.repeat(32),
    platform: 'ios',
    integrity: 'meets_strong',
    ip: null,
  },
};

describe('S2 link tokens (GAP-MOD03-29)', () => {
  test('a token is opaque, kept as its hash for ten minutes, and read back', async () => {
    const redis = fakeRedis();
    const at = new Date('2026-12-09T12:00:00Z');
    const tokens = createRedisLinkTokens({ redis, now: () => at });
    const { token, expiresAt } = await tokens.create(link);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt.getTime() - at.getTime()).toBe(LINK_TOKEN_SECONDS * 1000);
    expect(LINK_TOKEN_SECONDS).toBe(600);
    expect(redis.sent[0]).toEqual(['SET', linkTokenKey(token), JSON.stringify(link), 'EX', '600']);
    expect([...redis.store.keys()].join()).not.toContain(token);
    expect(await tokens.read(token)).toEqual(link);
  });

  test('update keeps the expiry; take spends it once; then it is gone', async () => {
    const redis = fakeRedis();
    const tokens = createRedisLinkTokens({ redis });
    const { token } = await tokens.create(link);
    await tokens.update(token, { ...link, otpChallengeId: 'c-1' });
    expect(redis.sent.at(-1)!.slice(-2)).toEqual(['XX', 'KEEPTTL']);
    expect((await tokens.read(token))?.otpChallengeId).toBe('c-1');
    expect(await tokens.take(token)).toBe(true);
    expect(await tokens.take(token)).toBe(false);
    expect(await tokens.read(token)).toBeNull();
  });

  test('a malformed token is never looked up; junk in Redis reads as none', async () => {
    const redis = fakeRedis();
    const tokens = createRedisLinkTokens({ redis });
    expect(await tokens.read('short')).toBeNull();
    expect(await tokens.take('short')).toBe(false);
    expect(redis.sent).toHaveLength(0);
    const token = 'a'.repeat(43);
    redis.store.set(linkTokenKey(token), 'not json');
    expect(await tokens.read(token)).toBeNull();
    redis.store.set(linkTokenKey(token), JSON.stringify({ other: 1 }));
    expect(await tokens.read(token)).toBeNull();
  });

  test('Redis down or slow: 503, never a link without its state', async () => {
    const down = createRedisLinkTokens({
      redis: { send: () => Promise.reject(new Error('ECONNREFUSED')) },
    });
    const slow = createRedisLinkTokens({
      redis: { send: () => new Promise(() => {}) },
      timeoutMs: 5,
    });
    for (const tokens of [down, slow]) {
      const error = await tokens.create(link).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProblemError);
      expect((error as ProblemError).code).toBe('dependency_unavailable');
    }
    expect(LINK_TIMEOUT_MS).toBe(100);
  });
});
