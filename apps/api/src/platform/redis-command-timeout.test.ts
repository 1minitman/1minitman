import { Glob } from 'bun';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { CONFIG_CACHE_TIMEOUT_MS } from '../modules/platform-config';
import { SESSION_DENY_LIST_TIMEOUT_MS } from './auth/redis-session-deny-list';
import { IDEMPOTENCY_STORE_TIMEOUT_MS } from './idempotency/redis-store';
import { RATE_LIMITER_TIMEOUT_MS } from './rate-limit/redis-rate-limiter';
import { REALTIME_REDIS_TIMEOUT_MS } from './realtime/timeout';
import {
  REDIS_COMMAND_TIMEOUT_MS,
  REDIS_SETTINGS,
  defaultRedisCommandTimeout,
  TEST_REDIS_COMMAND_TIMEOUT_MS,
} from './redis-timeouts';

// P-1223 (TRX-997): one coded default for the request-path Redis commands. Production keeps
// 100 ms; only the API's test process raises its own fallback, and main.ts still hands every
// Redis adapter the live `vendors.redis.command_timeout_ms`.

const SRC = join(import.meta.dir, '..');
const APPS = join(SRC, '..', '..');
const read = (file: string) => readFileSync(file, 'utf8');

/** The source of each balanced `( … )` that opens at `open` (string literals not parsed). */
const argumentsAt = (source: string, open: number): string => {
  let depth = 0;
  for (let at = open; at < source.length; at += 1) {
    if (source[at] === '(') depth += 1;
    if (source[at] === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, at);
    }
  }
  throw new Error(`unbalanced call at ${open}`);
};

describe('the Redis command timeout default (P-1223)', () => {
  test("production's coded default is the key's fallback, 100 ms, and every named copy matches", () => {
    expect(REDIS_COMMAND_TIMEOUT_MS).toBe(100);
    expect(REDIS_SETTINGS['vendors.redis.command_timeout_ms'].fallback).toBe(
      REDIS_COMMAND_TIMEOUT_MS,
    );
    for (const named of [
      RATE_LIMITER_TIMEOUT_MS,
      SESSION_DENY_LIST_TIMEOUT_MS,
      IDEMPOTENCY_STORE_TIMEOUT_MS,
      CONFIG_CACHE_TIMEOUT_MS,
      REALTIME_REDIS_TIMEOUT_MS,
    ]) {
      expect(named).toBe(REDIS_COMMAND_TIMEOUT_MS);
    }
  });

  test('this test process runs on the raised fallback, which test-preload set', () => {
    expect(defaultRedisCommandTimeout()).toBe(TEST_REDIS_COMMAND_TIMEOUT_MS);
    expect(TEST_REDIS_COMMAND_TIMEOUT_MS).toBeLessThanOrEqual(
      REDIS_SETTINGS['vendors.redis.command_timeout_ms'].max,
    );
  });

  test('only test-preload calls the setter: no app source does', () => {
    const callers = [...new Glob('*/src/**/*.{ts,tsx}').scanSync(APPS)]
      .filter((file) => !file.endsWith('.test.ts') && !file.endsWith('.test.tsx'))
      .filter((file) => read(join(APPS, file)).includes('setRedisCommandTimeoutFallback'))
      .map((file) => relative(join(APPS, 'api', 'src'), join(APPS, file)));
    expect(callers.sort()).toEqual(['platform/redis-timeouts.ts', 'test-preload.ts']);
  });

  test('no Redis adapter keeps a default of its own: each takes the shared fallback', () => {
    const own =
      /(?:=|\?\?)\s*(?:QUOTA|SERVED|ENTITLEMENT_CACHE|COOLDOWN|LINK|PENDING|NONCE|REAUTH|CONFIG_CACHE|SESSION_DENY_LIST|IDEMPOTENCY_STORE|RATE_LIMITER|REALTIME_REDIS)_TIMEOUT_MS\b/;
    const offenders = [...new Glob('**/*.ts').scanSync(SRC)]
      .filter((file) => !file.endsWith('.test.ts'))
      .filter((file) =>
        read(join(SRC, file))
          .split('\n')
          .some((line) => own.test(line) && !/^\s*export const \w+_TIMEOUT_MS = /.test(line)),
      );
    expect(offenders).toEqual([]);
  });

  test('main.ts gives every Redis adapter it builds the live key', () => {
    const main = read(join(SRC, 'main.ts'));
    expect(main).toContain(
      "const redisCommandTimeout = redisSetting['vendors.redis.command_timeout_ms'];",
    );
    // The feed refill queue is built without it and keeps the coded 100 ms in production.
    const CODED = new Set(['redisRefillQueue']);
    const calls = [...main.matchAll(/\b((?:createRedis|redis)[A-Z]\w*)\(/g)].map((match) => ({
      name: match[1]!,
      live: argumentsAt(main, match.index + match[0].length - 1).includes('redisCommandTimeout'),
    }));
    expect(calls.length).toBeGreaterThan(20);
    expect(calls.filter((call) => !call.live && !CODED.has(call.name))).toEqual([]);
  });
});
