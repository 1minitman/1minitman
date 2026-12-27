import { describe, expect, test } from 'bun:test';
import {
  WORKER_HEARTBEAT_KEY,
  WORKER_HEARTBEAT_STALE_SECONDS,
  WorkerHeartbeatSchema,
} from '@1minitman/contracts';
import { beat, type HeartbeatRedis } from './heartbeat';

// The worker's heartbeat (P-1087, TRX-863): one SET of `{ at, version }` that expires after the
// stale limit the API reads, so a stopped worker reads as down even when nobody deletes the key.

const recording = (answer: () => Promise<unknown> = () => Promise.resolve('OK')) => {
  const calls: [string, string[]][] = [];
  const redis: HeartbeatRedis = {
    send: (command, args) => {
      calls.push([command, args]);
      return answer();
    },
  };
  return { calls, redis };
};

describe('the worker heartbeat (P-1087)', () => {
  test('sets the key the API reads to { at, version }, expiring after the stale limit', async () => {
    const { calls, redis } = recording();
    const at = Date.parse('2026-12-26T12:00:00.000Z');
    const value = await beat(redis, { version: '1.4.0', timeoutMs: 1000, now: () => at });
    expect(value).toEqual({ at: '2026-12-26T12:00:00.000Z', version: '1.4.0' });
    expect(calls).toEqual([
      [
        'SET',
        [WORKER_HEARTBEAT_KEY, JSON.stringify(value), 'EX', String(WORKER_HEARTBEAT_STALE_SECONDS)],
      ],
    ]);
    expect(WORKER_HEARTBEAT_KEY).toBe('worker:heartbeat');
    expect(WORKER_HEARTBEAT_STALE_SECONDS).toBe(90);
    expect(WorkerHeartbeatSchema.safeParse(JSON.parse(calls[0]![1][1]!)).success).toBe(true);
  });

  test('a long version is cut to what the API accepts', async () => {
    const { calls, redis } = recording();
    await beat(redis, { version: 'v'.repeat(100), timeoutMs: 1000 });
    const stored = WorkerHeartbeatSchema.parse(JSON.parse(calls[0]![1][1]!));
    expect(stored.version).toHaveLength(64);
  });

  test('a Redis that does not answer fails the beat within the timeout', async () => {
    const { redis } = recording(() => new Promise(() => {}));
    await expect(beat(redis, { version: 'test', timeoutMs: 20 })).rejects.toThrow(
      'heartbeat timed out after 20 ms',
    );
  });
});
