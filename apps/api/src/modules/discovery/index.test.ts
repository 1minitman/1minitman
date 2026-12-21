import type { Database } from '@1minitman/db';
import { describe, expect, test } from 'bun:test';
import { createLogger } from '../../platform/logger';
import { createDiscoveryModule, servedKey, type ServedSet } from '.';

describe('createDiscoveryModule', () => {
  const base = {
    database: {} as Database,
    outbox: { enqueue: () => Promise.resolve() },
    publish: () => Promise.resolve(),
    logger: createLogger('error'),
    pendingCapture: { capture: () => Promise.resolve() },
  };

  test('defaults to the Redis served set', async () => {
    const calls: [string, string[]][] = [];
    const redis = {
      send: (cmd: string, args: string[]) => {
        calls.push([cmd, args]);
        return Promise.resolve(1);
      },
    };
    const { servedSet, reactions } = createDiscoveryModule({ ...base, redis: redis as never });
    expect(await servedSet.has('m', 't', '2026-12-12')).toBe(true);
    expect(calls).toEqual([['SISMEMBER', [servedKey('m', '2026-12-12'), 't']]]);
    expect(typeof reactions.react).toBe('function');
  });

  test('takes a given served set', () => {
    const given: ServedSet = { has: () => Promise.resolve(false), add: () => Promise.resolve() };
    const redis = { send: () => Promise.reject(new Error('unused')) };
    expect(
      createDiscoveryModule({ ...base, redis: redis as never, servedSet: given }).servedSet,
    ).toBe(given);
  });
});
