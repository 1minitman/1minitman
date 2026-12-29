import { describe, expect, test } from 'bun:test';
import { boundedNumber, boundedWhole, readBoundedSettings, readWholeSetting } from './settings';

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

// P-1089 (TRX-865): int and number keys read together, each held to its bounds.
describe('bounded settings', () => {
  const rate = { key: 'test.rate', fallback: 14.4, min: 1, max: 1000, whole: false };
  const minutes = { key: 'test.minutes', fallback: 60, min: 5, max: 1440, whole: true };

  test('a number key takes decimals within its bounds; a whole key does not', () => {
    expect([1, 6.5, '14.4', 1000].map((v) => boundedNumber(v, rate))).toEqual([1, 6.5, 14.4, 1000]);
    for (const bad of [0.99, 1000.5, '', 'x', null, Number.NaN, Infinity, true, [2]]) {
      expect({ bad, read: boundedNumber(bad, rate) }).toEqual({ bad, read: 14.4 });
    }
    expect(boundedNumber(30, minutes)).toBe(30);
    expect(boundedNumber(30.5, minutes)).toBe(60);
  });

  test('one read for every key; a missing or bad row reads as its fallback', async () => {
    const asked: unknown[][] = [];
    const sql = ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      asked.push(values);
      return Promise.resolve([
        { key: 'test.rate', value: '20.5' },
        { key: 'test.minutes', value: '4' },
      ]);
    }) as never;
    expect(await readBoundedSettings(sql, { rate, minutes })).toEqual({ rate: 20.5, minutes: 60 });
    expect(asked).toEqual([[['test.rate', 'test.minutes']]]);
  });
});
