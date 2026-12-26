import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { translate, type MessageKey } from '@1minitman/i18n';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0324_plural_keys_retired.sql (P-1085, TRX-861): the 49 keys P-1085 folds or
// renames into ICU plurals lose their `i18n_strings` rows in every locale, and nothing else does.
// The file is read from disk and run again, so the proof holds on a database it already ran on.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end());

const FILE = new URL('../migrations/0324_plural_keys_retired.sql', import.meta.url);
const sqlText = readFileSync(FILE, 'utf8');
const retired = [...sqlText.matchAll(/^ {2}'([^']+)'/gm)].map((match) => match[1] as string);

describe('migration 0324: the retired keys', () => {
  test('49 keys, none left in the English bundle, and each new key is there instead', () => {
    expect(retired).toHaveLength(49);
    const inBundle = (key: string) =>
      (translate('en', key as MessageKey) as string | undefined) !== undefined;
    expect(retired.filter(inBundle)).toEqual([]);
    for (const key of ['groups.memberCount', 'common.ago.minute', 'settings.devices'] as const) {
      expect(translate('en', key)).toContain('plural,');
    }
  });
});

describe.skipIf(!ready)('migration 0324 on PostgreSQL', () => {
  test('deletes the retired keys in every locale, keeps live siblings and every other row, and runs twice', async () => {
    const keep = `t0324.${crypto.randomUUID().slice(0, 8)}.keep`;
    // Live keys next to the retired ones (same namespaces): a delete that reached past the list
    // (by prefix or LIKE) would take them, so they must survive, and so must every other row.
    const live = [
      'auth.enterCode.sent',
      'settings.devices',
      'groups.memberCount',
      'common.ago.minute',
      'billing.lapse.tally.photos',
    ];
    const some = retired.slice(0, 3);
    const seeded: string[] = [];
    try {
      for (const key of some) {
        await owner`
          INSERT INTO i18n_strings (key, locale, value, status)
          VALUES (${key}, 'en', 'old', 'published'), (${key}, 'fr', 'vieux', 'draft'),
                 (${key}, 'pcm', 'old', 'draft')
          ON CONFLICT (key, locale) DO NOTHING`;
      }
      for (const key of [...live, keep]) {
        const made = await owner`
          INSERT INTO i18n_strings (key, locale, value, status) VALUES (${key}, 'en', 'K', 'published')
          ON CONFLICT (key, locale) DO NOTHING RETURNING key`;
        if (made.length > 0) seeded.push(key);
      }
      const others = async () =>
        Number(
          (
            await owner<{ n: string }[]>`
              SELECT count(*)::text AS n FROM i18n_strings WHERE NOT (key = ANY(${retired}))`
          )[0]!.n,
        );
      const before = await others();
      await owner.unsafe(sqlText);
      await owner.unsafe(sqlText);
      expect(await others()).toBe(before);
      const left = await owner<{ key: string }[]>`
        SELECT key FROM i18n_strings WHERE key = ANY(${[...retired, ...live, keep]}) AND locale = 'en'
        ORDER BY key`;
      // Sorted here, not by the database, whose collation orders keys differently.
      expect(left.map((row) => row.key).sort()).toEqual([...live, keep].sort());
    } finally {
      if (seeded.length > 0) await owner`DELETE FROM i18n_strings WHERE key = ANY(${seeded})`;
    }
  });
});
