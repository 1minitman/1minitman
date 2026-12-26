import { describe, expect, test } from 'bun:test';
import en from './locales/en';
import { PLACEHOLDER_COPY } from './placeholder-copy';

// P-0951: every key the register lists has English in the bundle, and waits on one of the copy
// gaps the coordinator ruled (P-1016 adds GAP-MOD02-10, the console's own wording; P-1084 adds
// GAP-MOD15-35, the website's own wording).
describe('the placeholder copy register (P-0951)', () => {
  const keys = Object.keys(PLACEHOLDER_COPY);
  const catalogue = en as Record<string, string>;

  test('100 keys, each in the en catalogue with words', () => {
    expect(keys).toHaveLength(100);
    expect(keys.filter((key) => !catalogue[key]?.trim())).toEqual([]);
  });

  test('per gap: 26 compare.* (P-1034 adds Incognito), 9 sanction.*, 4 age-check, 30 seeded keys with no source copy, 25 console refusals, 6 website labels', () => {
    const count: Record<string, number> = {};
    for (const gap of Object.values(PLACEHOLDER_COPY)) count[gap] = (count[gap] ?? 0) + 1;
    expect(count).toEqual({
      'GAP-MOD10-15': 26,
      'GAP-MOD09-94': 9,
      'GAP-MOD09-47': 4,
      'GAP-MOD02-15': 30,
      'GAP-MOD02-10': 25,
      'GAP-MOD15-35': 6,
    });
  });
});
