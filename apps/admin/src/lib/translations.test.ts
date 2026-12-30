import { describe, expect, it } from 'vitest';
import {
  APP_LOCALES,
  FILTER_LABEL,
  PUBLISH_LIST_MAX,
  STATE_LABEL,
  STATUS_FILTERS,
  TRANSLATED,
  cellState,
  englishBadge,
  isMissing,
  isReady,
  localesToPublish,
  matchesFilter,
  matchesSearch,
  needsReview,
  pivot,
  prefixOf,
  publishCount,
  publishListText,
  reviewedCount,
  reviewedItems,
  sortEntries,
  usedByOptions,
  usedByText,
  type TranslationRow,
} from './translations';

const row = (
  key: string,
  locale: TranslationRow['locale'],
  value: string,
  status: TranslationRow['status'] = 'published',
): TranslationRow => ({
  key,
  locale,
  value,
  description: null,
  is_icu: false,
  status,
  max_length: null,
  updated_by: null,
  updated_at: '2026-12-10T12:00:00.000Z',
  reviewed_by: null,
  reviewed_at: null,
});

const ROWS = [
  row('n03.title', 'fr', 'C’est un match !', 'reviewed'),
  row('n03.title', 'en', 'It’s a match!'),
  row('n03.title', 'pcm', 'Una don match!', 'reviewed'),
  row('admin.nav.flags', 'en', 'Flags', 'draft'),
  row('n07.title', 'pcm', 'Direct Spec don land', 'machine'),
  row('n07.title', 'en', 'New Direct Spec'),
  row('zz.only_pidgin', 'pcm', 'Na im'),
];

describe('pivot and sort', () => {
  it('sets each key’s locales side by side, by key', () => {
    const entries = pivot(ROWS);
    expect(entries.map((entry) => entry.key)).toEqual([
      'admin.nav.flags',
      'n03.title',
      'n07.title',
      'zz.only_pidgin',
    ]);
    expect(Object.keys(entries[1]?.rows ?? {}).sort()).toEqual(['en', 'fr', 'pcm']);
    expect(sortEntries(entries, 'desc').map((entry) => entry.key)[0]).toBe('zz.only_pidgin');
    expect(sortEntries(entries, 'asc')[0]?.key).toBe('admin.nav.flags');
    expect(
      pivot([row('b', 'en', 'B'), row('a', 'en', 'A'), row('a', 'fr', 'A2')]).map((e) => e.key),
    ).toEqual(['a', 'b']);
  });

  it('knows the locales and which are translated', () => {
    expect(APP_LOCALES).toEqual(['en', 'pcm', 'fr']);
    expect(TRANSLATED).toEqual(['pcm', 'fr']);
  });
});

describe('status filters (GAP-MOD02-125)', () => {
  const [flags, n03, n07, pidgin] = pivot(ROWS) as [
    ReturnType<typeof pivot>[number],
    ReturnType<typeof pivot>[number],
    ReturnType<typeof pivot>[number],
    ReturnType<typeof pivot>[number],
  ];

  it('reads needs review, missing and ready', () => {
    expect([needsReview(flags), needsReview(n03), needsReview(n07)]).toEqual([true, false, true]);
    expect([isMissing(flags), isMissing(n03), isMissing(n07)]).toEqual([true, false, true]);
    expect([isReady(flags), isReady(n03), isReady(pidgin)]).toEqual([false, true, false]);
  });

  it('filters by each pill', () => {
    const keys = (filter: (typeof STATUS_FILTERS)[number]) =>
      pivot(ROWS)
        .filter((entry) => matchesFilter(entry, filter))
        .map((entry) => entry.key);
    expect(keys('all')).toHaveLength(4);
    expect(keys('review')).toEqual(['admin.nav.flags', 'n07.title']);
    expect(keys('missing')).toEqual(['admin.nav.flags', 'n07.title', 'zz.only_pidgin']);
    expect(keys('ready')).toEqual(['n03.title']);
    expect(STATUS_FILTERS.map((filter) => FILTER_LABEL[filter])).toHaveLength(4);
  });

  it('searches keys and every locale’s text, ignoring case', () => {
    expect(matchesSearch(n03, '')).toBe(true);
    expect(matchesSearch(n03, '  ')).toBe(true);
    expect(matchesSearch(n03, 'N03.T')).toBe(true);
    expect(matchesSearch(n03, 'una DON')).toBe(true);
    expect(matchesSearch(n03, 'c’est')).toBe(true);
    expect(matchesSearch(n03, 'flags')).toBe(false);
  });

  it('gives each cell its state, and English a badge only when not published', () => {
    expect([cellState(n03, 'fr'), cellState(n07, 'fr'), cellState(n07, 'pcm')]).toEqual([
      'reviewed',
      'missing',
      'machine',
    ]);
    expect(englishBadge(n03)).toBeNull();
    expect(englishBadge(flags)).toBe('draft');
    expect(englishBadge(pidgin)).toBe('missing');
    expect(STATE_LABEL.missing).toBe('admin.translations.status_missing');
  });
});

describe('"Used by" from the prefix (rule 21; GAP-MOD02-127)', () => {
  it('names known prefixes and notifications; others as they are', () => {
    expect(prefixOf('n03.title')).toBe('n03');
    expect(prefixOf('plain')).toBe('plain');
    expect(usedByText('n03')).toBe('Notification N03');
    expect(usedByText('admin')).toBe('Admin console');
    expect(usedByText('report')).toBe('Report reasons');
    expect(usedByText('zz')).toBe('zz');
  });

  it('lists the prefixes present once, by what they read', () => {
    expect(usedByOptions(pivot(ROWS))).toEqual([
      { prefix: 'admin', label: 'Admin console' },
      { prefix: 'n03', label: 'Notification N03' },
      { prefix: 'n07', label: 'Notification N07' },
      { prefix: 'zz', label: 'zz' },
    ]);
  });
});

describe('publish (GAP-MOD02-128)', () => {
  it('counts the reviewed rows and the locales to publish', () => {
    const entries = pivot([...ROWS, row('n10.body', 'en', 'Ready', 'reviewed')]);
    expect(reviewedItems(entries)).toEqual([
      { key: 'n03.title', locales: ['pcm', 'fr'] },
      { key: 'n10.body', locales: ['en'] },
    ]);
    expect(reviewedCount(entries)).toBe(3);
    expect(localesToPublish(entries)).toEqual(['en', 'pcm', 'fr']);
    expect(localesToPublish(pivot(ROWS))).toEqual(['pcm', 'fr']);
    expect(reviewedCount(pivot([row('a', 'en', 'A')]))).toBe(0);
  });

  // P-1273 (TRX-1047): the pending counts decide, so a fresh import is offered too.
  it('with the pending counts: each locale above 0; unknown or unread counts fall back to reviewed rows', () => {
    const entries = pivot(ROWS);
    // A fresh import: English has nothing reviewed but 2 published strings not live yet.
    expect(localesToPublish(entries, { en: 2, pcm: 0, fr: 1 })).toEqual(['en', 'fr']);
    expect(publishCount(entries, { en: 2, pcm: 0, fr: 1 })).toBe(3);
    // Up to date: nothing to publish anywhere.
    expect(localesToPublish(entries, { en: 0, pcm: 0, fr: 0 })).toEqual([]);
    expect(publishCount(entries, { en: 0, pcm: 0, fr: 0 })).toBe(0);
    // A locale whose count is unknown keeps today's rule for that locale only.
    expect(localesToPublish(entries, { en: 0, pcm: null, fr: 0 })).toEqual(['pcm']);
    expect(publishCount(entries, { en: 0, pcm: null, fr: 0 })).toBe(1);
    // Before the counts are read: the reviewed rows, as before.
    expect(localesToPublish(entries)).toEqual(['pcm', 'fr']);
    expect(publishCount(entries)).toBe(reviewedCount(entries));
  });

  it('lists the first ten, then how many more', () => {
    expect(publishListText(pivot(ROWS))).toBe('n03.title (pcm, fr)');
    const many = pivot(
      Array.from({ length: PUBLISH_LIST_MAX + 2 }, (_, index) =>
        row(`k.${String(index).padStart(2, '0')}`, 'fr', 'x', 'reviewed'),
      ),
    );
    const text = publishListText(many);
    expect(text.startsWith('k.00 (fr), k.01 (fr)')).toBe(true);
    expect(text).toContain('k.09 (fr)');
    expect(text).not.toContain('k.10');
    expect(text.endsWith('and 2 more')).toBe(true);
  });
});
