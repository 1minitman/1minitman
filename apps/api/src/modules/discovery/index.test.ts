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

  test('P-1156: a Redis without SMISMEMBER is logged once as a warning, and the set reads one id at a time', async () => {
    const warned: [string, Record<string, unknown> | undefined][] = [];
    const logger = {
      ...createLogger('error'),
      warn: (message: string, fields?: Record<string, unknown>) => {
        warned.push([message, fields]);
      },
    };
    const sent: string[] = [];
    const redis = {
      send: (cmd: string, args: string[]) => {
        sent.push(cmd);
        if (cmd === 'SMISMEMBER')
          return Promise.reject(new Error("ERR unknown command 'SMISMEMBER'"));
        return Promise.resolve(args[1] === 'b' ? 1 : 0);
      },
    };
    const { servedSet } = createDiscoveryModule({ ...base, logger, redis: redis as never });
    expect(await servedSet.which('m', ['a', 'b'], '2026-12-12')).toEqual(new Set(['b']));
    expect(await servedSet.which('m', ['a', 'b'], '2026-12-12')).toEqual(new Set(['b']));
    expect(warned).toEqual([
      [
        'redis refused a batched command; reading one key at a time',
        // P-1328: the error's label, never its message.
        { command: 'SMISMEMBER', error: 'Error' },
      ],
    ]);
    expect(sent.filter((cmd) => cmd === 'SMISMEMBER')).toHaveLength(1);
  });

  test('takes a given served set', () => {
    const given: ServedSet = {
      has: () => Promise.resolve(false),
      which: () => Promise.resolve(new Set()),
      add: () => Promise.resolve(),
    };
    const redis = { send: () => Promise.reject(new Error('unused')) };
    expect(
      createDiscoveryModule({ ...base, redis: redis as never, servedSet: given }).servedSet,
    ).toBe(given);
  });
});
