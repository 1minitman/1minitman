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

const unquote = (value: string) => value.replaceAll("''", "'");

/**
 * The published English `country.*` strings a list of migrations writes to `i18n_strings`, in
 * order: an insert row, then any later `UPDATE i18n_strings SET value = '…' WHERE key =
 * 'country.xx'` (P-0929: a rename by update is seen too; one for another locale is skipped). A
 * statement that touches a `country.*` string in any other form throws, so a later migration is
 * never read wrong silently.
 */
export const publishedNames = (
  files: readonly { name: string; text: string }[],
): Record<string, string> => {
  const names: Record<string, string> = {};
  for (const { name, text } of files) {
    for (const statement of text.split(/;\s*\n/)) {
      if (!/i18n_strings/i.test(statement) || !/'country\.[a-z]{2}'/.test(statement)) continue;
      const code = statement.replace(/--[^\n]*/g, '');
      if (/\bUPDATE\s+i18n_strings\b/i.test(code)) {
        const locale = code.match(/\blocale\s*=\s*'([a-z]+)'/i)?.[1];
        if (locale !== undefined && locale !== 'en') continue;
        const value = code.match(/\bSET\s+value\s*=\s*'((?:[^']|'')*)'/i);
        const key = code.match(/\bWHERE\b[\s\S]*\bkey\s*=\s*'(country\.[a-z]{2})'/i);
        if (!value || !key) throw new Error(`${name}: a country.* update this test cannot read`);
        names[key[1]!] = unquote(value[1]!);
        continue;
      }
      if (!/\bINSERT\s+INTO\s+i18n_strings\b/i.test(code)) {
        throw new Error(`${name}: a country.* statement this test cannot read`);
      }
      for (const match of code.matchAll(
        /\(\s*'(country\.[a-z]{2})'\s*,\s*'en'\s*,\s*'((?:[^']|'')*)'\s*,\s*'published'/g,
      )) {
        names[match[1]!] = unquote(match[2]!);
      }
    }
  }
  return names;
};

describe('country names (P-0923)', () => {
  const seeded = seededNameKeys();
  const catalogue = en as Record<string, string>;

  test('the seeds are read: the 19 countries of the baseline', () => {
    // A country seeded by a later migration makes this 20: raise the count here, and give the new
    // `name_key` its English name both in `locales/en/country.json` and in that migration's
    // `i18n_strings` row (the two tests below then hold it to the same text).
    expect(seeded).toHaveLength(19);
    expect(seeded).toContain('country.ng');
    expect(seeded).toContain('country.cm');
  });

  test('every seeded name_key has an English value in the catalogue', () => {
    expect(seeded.filter((key) => !catalogue[key])).toEqual([]);
  });

  test('each value is the one published to i18n_strings', () => {
    const published = publishedNames(sqlFiles());
    expect(Object.fromEntries(seeded.map((key) => [key, catalogue[key]]))).toEqual(
      Object.fromEntries(seeded.map((key) => [key, published[key]])),
    );
  });
});

describe('the published-name reader (P-0929)', () => {
  const insert = (key: string, value: string) =>
    `INSERT INTO i18n_strings (key, locale, value, status, is_icu) VALUES\n ('${key}', 'en', '${value}', 'published', false);\n`;

  test('a later update renames; an update for another locale does not', () => {
    expect(
      publishedNames([
        { name: '0015.sql', text: insert('country.gb', 'United Kingdom') },
        {
          name: '0300.sql',
          text: "UPDATE i18n_strings SET value = 'Britain' WHERE key = 'country.gb' AND locale = 'en';\n",
        },
        {
          name: '0301.sql',
          text: "UPDATE i18n_strings SET value = 'Royaume-Uni' WHERE key = 'country.gb' AND locale = 'fr';\n",
        },
      ]),
    ).toEqual({ 'country.gb': 'Britain' });
  });

  test('a country.* statement in a form it cannot read throws', () => {
    expect(() =>
      publishedNames([
        { name: '0302.sql', text: "DELETE FROM i18n_strings WHERE key = 'country.gb';\n" },
      ]),
    ).toThrow('0302.sql');
    expect(() =>
      publishedNames([
        {
          name: '0303.sql',
          text: "UPDATE i18n_strings SET value = upper(value) WHERE key = 'country.gb';\n",
        },
      ]),
    ).toThrow('0303.sql');
  });
});
