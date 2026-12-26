import { describe, expect, test } from 'bun:test';
import { wholeWithin } from './whole-setting';

// P-1008 (TRX-784): a whole-number key held to its row's bounds, else the coded fallback.

describe('a whole-number setting read through getOr', () => {
  const setting = { fallback: 5, min: 0, max: 5 };

  test('a whole number within the bounds is used', () => {
    expect([0, 3, 5].map((v) => wholeWithin(v, setting))).toEqual([0, 3, 5]);
  });

  test('anything else reads as the fallback', () => {
    for (const bad of [-1, 6, 2.5, '3', null, undefined, true, [3]]) {
      expect({ bad, read: wholeWithin(bad, setting) }).toEqual({ bad, read: 5 });
    }
  });
});
