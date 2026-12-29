import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { RedisClient, type Socket, type TCPSocketListener } from 'bun';
import { createRedisSessionDenyList } from './auth/redis-session-deny-list';
import { createRedisRateLimiter } from './rate-limit/redis-rate-limiter';
import {
  defaultRedisCommandTimeout,
  REDIS_COMMAND_TIMEOUT_MS,
  TEST_REDIS_COMMAND_TIMEOUT_MS,
} from './redis-timeouts';

/**
 * P-1223 (TRX-997): integration tests lost Redis commands to the 100 ms production timeout when
 * the machine was loaded, and the adapters failed closed (deny list, OTP limiter, sliding
 * window). This replays that deterministically: a proxy in front of the real Redis holds every
 * reply for STALL_MS, longer than the production timeout and far below the test fallback. On the
 * production default the adapters time out and fail closed; with no explicit timeout they run on
 * the test fallback (test-preload sets it) and answer. Before P-1223 the adapters' own default was
 * 100 ms, so the second half failed.
 */
const STALL_MS = 300;

const redisUrl = process.env.REDIS_URL;

type Link = { upstream?: Promise<Socket<undefined>> };

let proxy: TCPSocketListener<Link> | undefined;
let stalled: RedisClient | undefined;

beforeAll(() => {
  if (!redisUrl) return;
  const target = new URL(redisUrl);
  proxy = Bun.listen<Link>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(client) {
        client.data = {};
        client.data.upstream = Bun.connect({
          hostname: target.hostname,
          port: Number(target.port || 6379),
          socket: {
            data(_upstream, chunk) {
              const copy = Buffer.from(chunk);
              setTimeout(() => client.write(copy), STALL_MS);
            },
            close() {
              client.end();
            },
          },
        });
      },
      async data(client, chunk) {
        const copy = Buffer.from(chunk);
        (await client.data.upstream)?.write(copy);
      },
      async close(client) {
        (await client.data.upstream)?.end();
      },
    },
  });
  stalled = new RedisClient(`redis://127.0.0.1:${proxy.port}${target.pathname}`, {
    autoReconnect: false,
    connectionTimeout: 10_000,
  });
});

afterAll(() => {
  stalled?.close();
  proxy?.stop(true);
});

const rule = {
  limit: 3,
  windowSeconds: 10,
  algorithm: 'sliding_window',
  lockoutSeconds: null,
} as const;
const limiterKeys = () => {
  const id = crypto.randomUUID();
  return { counter: `rl:test.p1223:${id}`, lock: `lock:test.p1223:${id}` };
};

describe.skipIf(!redisUrl)('a Redis that answers slower than production allows (P-1223)', () => {
  test('the stall is real: a command through the proxy takes at least STALL_MS', async () => {
    const started = performance.now();
    expect(await stalled!.exists(`p1223:${crypto.randomUUID()}`)).toBe(false);
    expect(performance.now() - started).toBeGreaterThanOrEqual(STALL_MS - 5);
    expect(STALL_MS).toBeGreaterThan(REDIS_COMMAND_TIMEOUT_MS);
    expect(STALL_MS * 4).toBeLessThan(TEST_REDIS_COMMAND_TIMEOUT_MS);
  });

  test('on the production timeout the adapters time out and fail closed', async () => {
    await expect(
      createRedisSessionDenyList(stalled!, REDIS_COMMAND_TIMEOUT_MS).isDenied('any'),
    ).rejects.toThrow(`timed out after ${REDIS_COMMAND_TIMEOUT_MS} ms`);
    await expect(
      createRedisRateLimiter(stalled!, REDIS_COMMAND_TIMEOUT_MS).consume(limiterKeys(), rule),
    ).rejects.toThrow(`rate limiter timed out after ${REDIS_COMMAND_TIMEOUT_MS} ms`);
  });

  test('with no explicit timeout the adapters run on the test fallback and answer', async () => {
    expect(defaultRedisCommandTimeout()).toBe(TEST_REDIS_COMMAND_TIMEOUT_MS);
    expect(await createRedisSessionDenyList(stalled!).isDenied('any')).toBe(false);
    const decision = await createRedisRateLimiter(stalled!).consume(limiterKeys(), rule);
    expect(decision.outcome).toBe('allowed');
  });
});
