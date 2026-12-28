import { describe, expect, test } from 'bun:test';
import type { Tx } from '@1minitman/db';
import { changesSite, queueLanguageSiteBuild } from './index';

// P-1176 (GAP-MOD15-36): which `languages` changes reach the website, and the run they queue.

const row = (fields: Record<string, unknown> = {}) => ({
  code: 'yo',
  name_key: 'language.yo',
  native_name: 'Yorùbá',
  aliases: ['Yoruba'],
  is_app_locale: false,
  popularity: 10,
  is_active: true,
  ...fields,
});
const listed = ['en', 'pcm', 'fr', 'yo'];
const unlisted = ['en', 'pcm', 'fr'];

describe('changesSite', () => {
  test('a listed language going off or on, or renamed, changes the site', () => {
    expect(changesSite(row(), row({ is_active: false }), listed)).toBe(true);
    expect(changesSite(row({ is_active: false }), row(), listed)).toBe(true);
    expect(changesSite(row(), row({ native_name: 'Yoruba' }), listed)).toBe(true);
  });

  test('a language becoming or ceasing to be an app language changes the site', () => {
    expect(changesSite(row({ code: 'pcm' }), row({ code: 'pcm', is_app_locale: true }), [])).toBe(
      true,
    );
    expect(changesSite(row({ code: 'pcm', is_app_locale: true }), row({ code: 'pcm' }), [])).toBe(
      true,
    );
  });

  test('the same values, or aliases only, do not', () => {
    expect(changesSite(row(), row(), listed)).toBe(false);
    expect(changesSite(row(), row({ aliases: [] }), listed)).toBe(false);
  });

  test('a language the site does not show does not', () => {
    expect(changesSite(row(), row({ popularity: 99 }), unlisted)).toBe(false);
    expect(changesSite(row(), row({ is_active: false }), unlisted)).toBe(false);
    expect(
      changesSite(row({ is_active: false }), row({ is_active: false, popularity: 1 }), listed),
    ).toBe(false);
  });

  test('popularity orders only the languages the setting does not list', () => {
    // Listed: ordered by the setting, so popularity changes nothing.
    expect(changesSite(row(), row({ popularity: 99 }), listed)).toBe(false);
    // An app language the setting leaves out is ordered by popularity.
    const app = { code: 'fr', is_app_locale: true };
    expect(changesSite(row(app), row({ ...app, popularity: 99 }), ['en'])).toBe(true);
  });

  test('a new language counts only when the site shows it', () => {
    expect(changesSite(null, row(), listed)).toBe(true);
    expect(changesSite(null, row(), unlisted)).toBe(false);
  });

  test('a setting that is not a list shows the app languages only', () => {
    expect(changesSite(row(), row({ is_active: false }), null)).toBe(false);
    const app = { is_app_locale: true };
    expect(changesSite(row(app), row({ ...app, native_name: 'x' }), null)).toBe(true);
  });
});

describe('queueLanguageSiteBuild', () => {
  /** A transaction that answers the setting read and records every statement. */
  const fakeTx = (setting: unknown, fail = false) => {
    const statements: string[] = [];
    const tx = {
      execute: (query: { queryChunks?: unknown[] }) => {
        const text = JSON.stringify(query.queryChunks ?? query);
        statements.push(text);
        if (text.includes('INSERT INTO cms_publish_runs')) {
          return fail ? Promise.reject(new Error('queue down')) : Promise.resolve([]);
        }
        return Promise.resolve(setting === undefined ? [] : [{ value: setting }]);
      },
    } as unknown as Tx;
    return { tx, inserts: () => statements.filter((s) => s.includes('cms_publish_runs')).length };
  };

  test('a change the site shows queues one run', async () => {
    const { tx, inserts } = fakeTx(listed);
    expect(await queueLanguageSiteBuild(tx, row(), row({ is_active: false }), 'admin')).toBe(true);
    expect(inserts()).toBe(1);
  });

  test('a change it does not show queues none', async () => {
    const { tx, inserts } = fakeTx(listed);
    expect(await queueLanguageSiteBuild(tx, row(), row({ aliases: [] }), 'admin')).toBe(false);
    expect(inserts()).toBe(0);
  });

  test('no locales setting: only app languages count', async () => {
    const { tx, inserts } = fakeTx(undefined);
    expect(await queueLanguageSiteBuild(tx, row(), row({ is_active: false }), null)).toBe(false);
    expect(inserts()).toBe(0);
  });

  test('a failure to queue is thrown, so the change rolls back', async () => {
    const { tx } = fakeTx(listed, true);
    await expect(
      queueLanguageSiteBuild(tx, row(), row({ is_active: false }), 'admin'),
    ).rejects.toThrow('queue down');
  });
});
