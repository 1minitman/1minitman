import { describe, expect, test } from 'bun:test';
import { boundedWhole, readWholeSetting } from './settings';

// P-1008 (TRX-784): a job's whole-number key, held to its bounds, else the coded fallback.

const setting = { key: 'test.p1008_key', fallback: 24, min: 1, max: 168 };

describe('a whole-number setting', () => {
  test('a whole number within the bounds is used; anything else reads as the fallback', () => {
    expect([1, 48, 168].map((v) => boundedWhole(v, setting))).toEqual([1, 48, 168]);
    expect(boundedWhole('72', setting)).toBe(72);
    for (const bad of [0, 169, 2.5, -1, '', ' ', 'x', null, undefined, true, [3], { v: 3 }]) {
      expect({ bad, read: boundedWhole(bad, setting) }).toEqual({ bad, read: 24 });
    }
  });

  test('the read asks for the one key and bounds what it finds', async () => {
    const asked: unknown[] = [];
    const database = (value: string | null | undefined) => ({
      db: {
        execute: (query: unknown) => {
          asked.push(query);
          return Promise.resolve(value === undefined ? [] : [{ value }]);
        },
      },
    });
    expect(await readWholeSetting(database('36') as never, setting)).toBe(36);
    expect(await readWholeSetting(database('500') as never, setting)).toBe(24);
    expect(await readWholeSetting(database(null) as never, setting)).toBe(24);
    expect(await readWholeSetting(database(undefined) as never, setting)).toBe(24);
    expect(asked).toHaveLength(4);
  });
});
