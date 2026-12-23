import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from './locales/en';

// P-0923 (TRX-698): every seeded country's `name_key` has an English value in the bundled
// catalogue, the same as the one migration 0015 published to `i18n_strings` (CLDR English names).
// The server's overlay already carries these; the bundle is what a client shows offline, or before
// the overlay arrives, instead of the bare ISO code.

const MIGRATIONS = join(import.meta.dir, '../../db/migrations');

const sqlFiles = () =>
  readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(MIGRATIONS, name), 'utf8') }));

/** Every `name_key` an `INSERT INTO countries` statement seeds, in any migration. */
const seededNameKeys = (): string[] => {
  const keys = new Set<string>();
  for (const { text } of sqlFiles()) {
    for (const statement of text.split(/;\s*\n/)) {
      if (!/INSERT\s+INTO\s+countries\b/i.test(statement)) continue;
      for (const match of statement.matchAll(/\(\s*'([A-Z]{2})'\s*,\s*'(country\.[a-z]{2})'/g)) {
        keys.add(match[2]!);
      }
    }
  }
  return [...keys].sort();
};

/** The published English `country.*` strings the migrations write to `i18n_strings`. */
const publishedNames = (): Record<string, string> => {
  const names: Record<string, string> = {};
  for (const { text } of sqlFiles()) {
    for (const match of text.matchAll(
      /\(\s*'(country\.[a-z]{2})'\s*,\s*'en'\s*,\s*'((?:[^']|'')*)'\s*,\s*'published'/g,
    )) {
      names[match[1]!] = match[2]!.replaceAll("''", "'");
    }
  }
  return names;
};

describe('country names (P-0923)', () => {
  const seeded = seededNameKeys();
  const catalogue = en as Record<string, string>;

  test('the seeds are read: the 19 countries of the baseline', () => {
    expect(seeded).toHaveLength(19);
    expect(seeded).toContain('country.ng');
    expect(seeded).toContain('country.cm');
  });

  test('every seeded name_key has an English value in the catalogue', () => {
    expect(seeded.filter((key) => !catalogue[key])).toEqual([]);
  });

  test('each value is the one published to i18n_strings', () => {
    const published = publishedNames();
    expect(Object.fromEntries(seeded.map((key) => [key, catalogue[key]]))).toEqual(
      Object.fromEntries(seeded.map((key) => [key, published[key]])),
    );
  });
});
