import { describe, expect, test } from 'bun:test';
import {
  BadCursorError,
  matchesQuery,
  OPTION_SORTS,
  pageOptions,
  parseOptionType,
  SEARCH_FIELDS,
  type OptionTarget,
} from './member-options';

// MOD-02-API-07: `GET /v1/options/{type}` (GAP-MOD02-16 decisions 2–5): the types, the fixed
// orders, the `q` fields and the cursor.

describe('the option types (decision 2)', () => {
  test('the six catalogues and option sets', () => {
    for (const type of [
      'languages',
      'industries',
      'vibe-tags',
      'cities',
      'report-reasons',
      'message-effects',
    ]) {
      expect(parseOptionType(type)).toEqual({ kind: type } as OptionTarget);
    }
    expect(parseOptionType('option-set.religion')).toEqual({
      kind: 'option-set',
      setKey: 'religion',
    });
  });

  test('anything else is unknown (404), prompts included', () => {
    for (const type of [
      'prompts',
      'vibes',
      'option-set.',
      'option-set.Bad-Key',
      'languagesx',
      '',
    ]) {
      expect(parseOptionType(type)).toBeNull();
    }
  });

  test('every order ends with a unique key, and every kind has search fields', () => {
    for (const [kind, sort] of Object.entries(OPTION_SORTS)) {
      expect(['id', 'key', 'code']).toContain(sort.at(-1)?.column ?? '');
      expect(SEARCH_FIELDS[kind as OptionTarget['kind']].length).toBeGreaterThan(0);
    }
  });
});

describe('q (decision 3)', () => {
  test('matches untranslated fields, aliases included, case and accents aside', () => {
    const row = { native_name: 'Français', aliases: ['French', 'Francais'], name_key: 'lang.fr' };
    expect(matchesQuery(['native_name', 'aliases'], row, 'franc')).toBe(true);
    expect(matchesQuery(['native_name', 'aliases'], row, 'FRENCH')).toBe(true);
    expect(matchesQuery(['native_name', 'aliases'], row, ' çais ')).toBe(true);
    // The label key is not searched.
    expect(matchesQuery(['native_name', 'aliases'], row, 'lang')).toBe(false);
  });

  test('a null field never matches', () => {
    expect(matchesQuery(['ascii_name'], { ascii_name: null }, 'a')).toBe(false);
  });
});

const languages = { kind: 'languages' } as const;
const langRows = [
  { code: 'yo', native_name: 'Yorùbá', aliases: [], popularity: 50 },
  { code: 'en', native_name: 'English', aliases: [], popularity: 100 },
  { code: 'ha', native_name: 'Hausa', aliases: [], popularity: 50 },
  { code: 'ig', native_name: 'Igbo', aliases: [], popularity: 50 },
  { code: 'fr', native_name: 'Français', aliases: ['French'], popularity: 80 },
];
const codes = (items: { code?: unknown }[]) => items.map((item) => item.code);
const page = (query: { limit: number; cursor?: string; q?: string }) =>
  pageOptions('languages', languages, langRows, query, (row) => row);

describe('paging (decision 4)', () => {
  test('languages by popularity descending, then code', () => {
    expect(codes(page({ limit: 50 }).items)).toEqual(['en', 'fr', 'ha', 'ig', 'yo']);
  });

  test('pages follow on from the cursor with nothing repeated or skipped', () => {
    const first = page({ limit: 2 });
    expect(codes(first.items)).toEqual(['en', 'fr']);
    expect(first.has_more).toBe(true);
    expect(first.prev_cursor).toBeNull();
    const second = page({ limit: 2, cursor: first.next_cursor ?? '' });
    expect(codes(second.items)).toEqual(['ha', 'ig']);
    const third = page({ limit: 2, cursor: second.next_cursor ?? '' });
    expect(codes(third.items)).toEqual(['yo']);
    expect(third.has_more).toBe(false);
    expect(third.next_cursor).toBeNull();
  });

  test('a row added before the cursor does not shift the next page', () => {
    const first = page({ limit: 2 });
    const more = [...langRows, { code: 'de', native_name: 'Deutsch', aliases: [], popularity: 90 }];
    const second = pageOptions(
      'languages',
      languages,
      more,
      { limit: 2, cursor: first.next_cursor ?? '' },
      (row) => row,
    );
    expect(codes(second.items)).toEqual(['ha', 'ig']);
  });

  test('q filters before paging', () => {
    expect(codes(page({ limit: 50, q: 'french' }).items)).toEqual(['fr']);
    expect(page({ limit: 50, q: 'zzz' })).toEqual({
      items: [],
      next_cursor: null,
      prev_cursor: null,
      has_more: false,
    });
  });

  test('text sorts A–Z whatever the case and accents, then by code point', () => {
    const cities = { kind: 'cities' } as const;
    const rows = [
      { id: 3, name: 'abuja' },
      { id: 1, name: 'Ábuja' },
      { id: 2, name: 'Accra' },
      { id: 4, name: 'Abuja' },
    ];
    const items = pageOptions('cities', cities, rows, { limit: 50 }, (row) => row).items;
    expect(items.map((row) => row.id)).toEqual([4, 3, 1, 2]);
  });

  test('a cursor of another type, of the wrong shape or not base64url JSON is refused', () => {
    const cursor = page({ limit: 1 }).next_cursor ?? '';
    const refused =
      (type: string, value: string, target: OptionTarget = languages) =>
      () =>
        pageOptions(type, target, langRows, { limit: 1, cursor: value }, (row) => row);
    expect(refused('industries', cursor, { kind: 'industries' })).toThrow(BadCursorError);
    expect(refused('languages', 'not-json')).toThrow(BadCursorError);
    const wrongLength = Buffer.from(JSON.stringify({ t: 'languages', k: [1] })).toString(
      'base64url',
    );
    expect(refused('languages', wrongLength)).toThrow(BadCursorError);
    const wrongValue = Buffer.from(JSON.stringify({ t: 'languages', k: [1, null] })).toString(
      'base64url',
    );
    expect(refused('languages', wrongValue)).toThrow(BadCursorError);
  });
});
