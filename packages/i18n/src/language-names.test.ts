import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from './locales/en';

// P-0951 (TRX-726): the 34 language names are published in English by migration 0015; the bundle
// carries the same words, so a client offline, or before the overlay arrives, shows "Yoruba" and
// not `lang.yo` (as P-0923 did for countries).
const MIGRATIONS = join(import.meta.dir, '../../db/migrations');
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8');

const published = (): Record<string, string> => {
  const names: Record<string, string> = {};
  for (const match of read('0015_i18n_publishes_and_names.sql').matchAll(
    /\(\s*'(lang\.[a-z]+)'\s*,\s*'en'\s*,\s*'((?:[^']|'')*)'\s*,\s*'published'/g,
  )) {
    names[match[1]!] = match[2]!.replaceAll("''", "'");
  }
  return names;
};

describe('language names (P-0951)', () => {
  test('0015 publishes 34; each is in the bundle with the same English', () => {
    const names = published();
    expect(Object.keys(names)).toHaveLength(34);
    const catalogue = en as Record<string, string>;
    expect(Object.fromEntries(Object.keys(names).map((key) => [key, catalogue[key]]))).toEqual(
      names,
    );
  });
});
