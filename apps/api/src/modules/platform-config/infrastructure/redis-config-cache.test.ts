import { describe, expect, test } from 'bun:test';
import type { RemoteConfigRow } from '../domain/remote-config';
import { createRedisConfigCache, REMOTE_CONFIG_CACHE_KEY } from './redis-config-cache';

// The cache's Redis replies and its timeout, without a server. The server round-trip is in
// platform-config.integration.test.ts.
describe('the cfg:* cache', () => {
  test('reads a field/value array reply (RESP2) as well as a map', async () => {
    const row: RemoteConfigRow = { key: 'a', value: 1, valueType: 'int', isPublic: true };
    const sent: unknown[][] = [];
    const cache = createRedisConfigCache({
      send: (command: string, args: string[]) => {
        sent.push([command, ...args]);
        return Promise.resolve(['a', JSON.stringify(row)]);
      },
    });
    expect(await cache.readRemoteConfig()).toEqual([row]);
    expect(sent).toEqual([['HGETALL', REMOTE_CONFIG_CACHE_KEY]]);
  });

  test('a missing hash is a miss', async () => {
    const cache = createRedisConfigCache({ send: () => Promise.resolve(null) });
    expect(await cache.readFlags()).toBeNull();
  });

  test('a command with no answer in time rejects, so the reader can use the database', async () => {
    const cache = createRedisConfigCache({ send: () => new Promise(() => {}) }, { timeoutMs: 5 });
    await expect(cache.readRemoteConfig()).rejects.toThrow('config cache timed out after 5 ms');
    await expect(cache.writeFlags([])).rejects.toThrow('config cache timed out after 5 ms');
  });
});
