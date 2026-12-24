import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from './locales/en';

// P-0948: every seeded industry's `label_key` has an English value in the bundled catalogue, so
// P2 never shows a bare key (it showed "ind.other" before). Read from the migrations, as the
// countries guard (P-0923) reads its seeds.

const MIGRATIONS = join(import.meta.dir, '../../db/migrations');

/** Every `label_key` an `INSERT INTO industries` statement seeds, in any migration. */
const seededLabelKeys = (): string[] => {
  const keys = new Set<string>();
  for (const name of readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql'))) {
    const text = readFileSync(join(MIGRATIONS, name), 'utf8');
    for (const statement of text.split(/;\s*\n/)) {
      if (!/INSERT\s+INTO\s+industries\b/i.test(statement)) continue;
      for (const match of statement.matchAll(/\(\s*'[a-z_]+'\s*,\s*'(ind\.[a-z_]+)'\s*\)/g)) {
        keys.add(match[1]!);
      }
    }
  }
  return [...keys].sort();
};

describe('industry names (P-0948)', () => {
  const seeded = seededLabelKeys();

  test('the seeds are read: the 27 industries of the baseline', () => {
    // An industry seeded by a later migration makes this 28: raise the count here and give the
    // new `label_key` its English value in `locales/en/ind.json`.
    expect(seeded).toHaveLength(27);
    expect(seeded).toContain('ind.other');
  });

  test('every seeded label_key has an English value in the catalogue', () => {
    const catalogue = en as Record<string, string>;
    expect(seeded.filter((key) => !catalogue[key])).toEqual([]);
  });
});
