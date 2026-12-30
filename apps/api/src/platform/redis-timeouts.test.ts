import { describe, expect, test } from 'bun:test';
import { createRedisSeenEvents } from '../modules/analytics';
import { redisDeckCache } from '../modules/discovery';
import { CONFIG_CACHE_TIMEOUT_MS, createRedisConfigCache } from '../modules/platform-config';
import { redisPendingPhones } from '../modules/verification';
import { createLogger } from './logger';
import {
  createRedisSessionDenyList,
  SESSION_DENY_LIST_TIMEOUT_MS,
} from './auth/redis-session-deny-list';
import { createRedisRateLimiter, RATE_LIMITER_TIMEOUT_MS } from './rate-limit/redis-rate-limiter';
import { createRedisConnectionRegistry, createRedisRelay } from './realtime';
import { REALTIME_REDIS_TIMEOUT_MS, withTimeout } from './realtime/timeout';
import { flooredTimeout, REDIS_SETTINGS } from './redis-timeouts';
import { boundedWhole, createLiveSettings } from './settings/live-settings';

// P-1006 (TRX-782): the Redis timeouts as live settings. Each adapter reads its getter at each
// command; the slower sites keep their own value as a floor.

const COMMAND = 'vendors.redis.command_timeout_ms';
const PUBLISH = 'vendors.redis.publish_timeout_ms';

/** A Redis that never answers. */
const hung = () => new Promise<never>(() => {});
const hungRedis = { send: hung, pttl: hung, exists: hung, get: hung, set: hung };

const failure = (work: Promise<unknown>) =>
  work.then(
    () => '',
    (error: unknown) => (error as Error).message,
  );

describe('the Redis timeout keys (P-1006)', () => {
  test('each fallback lies within its bounds and is the value coded before', () => {
    for (const spec of Object.values(REDIS_SETTINGS)) {
      expect(boundedWhole(spec.fallback, spec)).toBe(spec.fallback);
    }
    for (const coded of [
      RATE_LIMITER_TIMEOUT_MS,
      SESSION_DENY_LIST_TIMEOUT_MS,
      CONFIG_CACHE_TIMEOUT_MS,
      REALTIME_REDIS_TIMEOUT_MS,
    ]) {
      expect(coded).toBe(REDIS_SETTINGS[COMMAND].fallback);
    }
    expect(REDIS_SETTINGS[PUBLISH].fallback).toBe(1000);
  });

  test('a floored timeout: a fixed number as given, a getter never below the floor', () => {
    expect(flooredTimeout(5, 300)).toBe(5);
    expect(flooredTimeout(() => 20, 300)).toBe(300);
    expect(flooredTimeout(() => 900, 300)).toBe(900);
  });
});

describe('a getter given as timeoutMs is read at each command', () => {
  test('the rate limiter', async () => {
    let ms = 5;
    const limiter = createRedisRateLimiter(hungRedis as never, () => ms);
    expect(await failure(limiter.lockRemaining('lock'))).toBe('rate limiter timed out after 5 ms');
    ms = 8;
    expect(await failure(limiter.lockRemaining('lock'))).toBe('rate limiter timed out after 8 ms');
  });

  test('the session deny list', async () => {
    let ms = 5;
    const denyList = createRedisSessionDenyList(hungRedis as never, () => ms);
    expect(await failure(denyList.isDenied('s'))).toBe('session denylist timed out after 5 ms');
    ms = 9;
    expect(await failure(denyList.isDenied('s'))).toBe('session denylist timed out after 9 ms');
  });

  test('the config cache', async () => {
    let ms = 6;
    const cache = createRedisConfigCache(hungRedis, { timeoutMs: () => ms });
    expect(await failure(cache.readFlags())).toBe('config cache timed out after 6 ms');
    ms = 7;
    expect(await failure(cache.writeFlags([]))).toBe('config cache timed out after 7 ms');
  });

  test('the deck keeps its own 300 ms as a floor under a smaller live value', async () => {
    const cache = redisDeckCache(hungRedis, () => 20);
    const started = performance.now();
    expect(await failure(cache.get('m', 'new'))).toBe('deck cache timed out');
    expect(performance.now() - started).toBeGreaterThanOrEqual(300 - 5); // DECK_REDIS_TIMEOUT_MS
  });

  // Review of #996: the other two floors, and the realtime layer's shared helper with a getter.
  test('seen events keep their own 250 ms as a floor under a smaller live value', async () => {
    const seen = createRedisSeenEvents(hungRedis, () => 20);
    const started = performance.now();
    expect(await failure(seen.claim('m', ['e1']))).not.toBe('');
    expect(performance.now() - started).toBeGreaterThanOrEqual(250 - 5); // SEEN_TIMEOUT_MS
  });

  test('pending phones keep their own 500 ms as a floor under a smaller live value', async () => {
    const phones = redisPendingPhones(hungRedis as never, () => 20);
    const started = performance.now();
    // P-1298 (TRX-1072): the timeout answers as the 503 problem, never the bare error.
    expect(await failure(phones.get('c'))).toBe('Dependency unavailable');
    expect(performance.now() - started).toBeGreaterThanOrEqual(500 - 5); // PENDING_PHONE_TIMEOUT_MS
  });

  test("the realtime layer's withTimeout reads a getter at each call", async () => {
    let ms = 5;
    const read = () => failure(withTimeout(hung(), () => ms, 'work'));
    expect(await read()).toBe('work timed out after 5 ms');
    ms = 9;
    expect(await read()).toBe('work timed out after 9 ms');
  });

  test('the relay (subscribe and publish, which the gateway sends through) and the connection registry', async () => {
    let ms = 6;
    const relay = createRedisRelay({
      subscriber: { subscribe: hung, unsubscribe: hung, onconnect: null } as never,
      publisher: { publish: hung },
      logger: createLogger('error'),
      timeoutMs: () => ms,
    });
    expect(await failure(relay.publish('ch', 'm'))).toBe('realtime publish timed out after 6 ms');
    ms = 8;
    expect(await failure(relay.publish('ch', 'm'))).toBe('realtime publish timed out after 8 ms');
    const registry = createRedisConnectionRegistry(hungRedis, () => ms);
    expect(await failure(registry.add('u', 'c'))).toBe('connection registry timed out after 8 ms');
    ms = 7;
    expect(await failure(registry.refresh('u', 'c'))).toBe(
      'connection registry timed out after 7 ms',
    );
  });
});

describe('through the live settings', () => {
  test('after a refresh the adapter times out at the key; out of bounds, at the fallback', async () => {
    let value: unknown = 30;
    const settings = createLiveSettings({
      read: (keys) => Promise.resolve(new Map(keys.map((key) => [key, value]))),
    });
    const timeout = settings.register(REDIS_SETTINGS)[COMMAND];
    const denyList = createRedisSessionDenyList(hungRedis as never, timeout);
    expect(timeout()).toBe(100);
    await settings.refresh();
    expect(await failure(denyList.isDenied('s'))).toBe('session denylist timed out after 30 ms');
    value = 10; // below its minimum of 20
    await settings.refresh();
    expect(timeout()).toBe(100);
    value = 5001; // above its maximum of 5000
    await settings.refresh();
    expect(await failure(denyList.isDenied('s'))).toBe('session denylist timed out after 100 ms');
  });
});
