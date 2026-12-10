import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../../platform/errors';
import {
  createMemoryNonceLedger,
  createRedisNonceLedger,
  nonceKey,
  NONCE_TIMEOUT_MS,
} from './provider-nonces';
import { CLOCK_SKEW_SECONDS } from './provider-tokens';

const T0 = 1_800_000_000;

/** A Redis double that keeps `SET NX` semantics and records each command. */
const fakeRedis = () => {
  const store = new Set<string>();
  const sent: string[][] = [];
  return {
    sent,
    send: (command: string, args: string[]) => {
      sent.push([command, ...args]);
      if (store.has(args[0]!)) return Promise.resolve(null);
      store.add(args[0]!);
      return Promise.resolve('OK');
    },
  };
};

describe('provider nonces are spent once (GAP-MOD03-27)', () => {
  test('the key holds the provider and a hash, never the raw nonce', () => {
    const key = nonceKey('apple', 'raw-nonce');
    expect(key).toMatch(/^oauth:nonce:apple:[0-9a-f]{64}$/);
    expect(key).not.toContain('raw-nonce');
    expect(nonceKey('google', 'raw-nonce')).not.toBe(key);
  });

  test('Redis: SET NX EX until the token expires plus the skew; the second spend is refused', async () => {
    const redis = fakeRedis();
    const ledger = createRedisNonceLedger(redis, () => T0);
    expect(await ledger.spend('google', 'n1', T0 + 600)).toBe(true);
    expect(await ledger.spend('google', 'n1', T0 + 600)).toBe(false);
    expect(await ledger.spend('apple', 'n1', T0 - 3600)).toBe(true); // other provider; at least 1 s
    expect(redis.sent).toEqual([
      ['SET', nonceKey('google', 'n1'), '1', 'NX', 'EX', String(600 + CLOCK_SKEW_SECONDS)],
      ['SET', nonceKey('google', 'n1'), '1', 'NX', 'EX', String(600 + CLOCK_SKEW_SECONDS)],
      ['SET', nonceKey('apple', 'n1'), '1', 'NX', 'EX', '1'],
    ]);
  });

  test('Redis down or slow: fail closed with dependency_unavailable', async () => {
    const down = createRedisNonceLedger({ send: () => Promise.reject(new Error('ECONNREFUSED')) });
    const slow = createRedisNonceLedger({ send: () => new Promise(() => {}) }, () => T0, 5);
    for (const ledger of [down, slow]) {
      const error = await ledger.spend('google', 'n', T0 + 60).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProblemError);
      expect((error as ProblemError).code).toBe('dependency_unavailable');
    }
    expect(NONCE_TIMEOUT_MS).toBe(100);
  });

  test('memory: spent until the token expires plus the skew, then free again', async () => {
    let at = T0;
    const ledger = createMemoryNonceLedger(() => at);
    expect(await ledger.spend('google', 'n', T0 + 10)).toBe(true);
    expect(await ledger.spend('google', 'n', T0 + 10)).toBe(false);
    at = T0 + 10 + CLOCK_SKEW_SECONDS;
    expect(await ledger.spend('google', 'n', T0 + 10)).toBe(true);
    expect(await createMemoryNonceLedger().spend('apple', 'x', Date.now() / 1000 + 60)).toBe(true);
  });
});
