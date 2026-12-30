import { APP_LOCALES, type AdminI18nStringSchema, type AppLocale } from '@1minitman/contracts';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';

// The A25d list of `/comms/translations` (MOD-02-ADM-04a). `GET /i18n` pages rows by key, then
// locale, with no total; the console reads each locale in full and sets them side by side by key
// (GAP-MOD02-124), so filters, search, sort and pages work on the whole catalogue.

export type TranslationRow = z.infer<typeof AdminI18nStringSchema>;
export type I18nStatus = TranslationRow['status'];

export { APP_LOCALES };

/** One key with its row in each locale, if any. */
export interface TranslationEntry {
  key: string;
  rows: Partial<Record<AppLocale, TranslationRow>>;
}

/** The rows of every locale, one entry per key, by key. */
export const pivot = (rows: readonly TranslationRow[]): TranslationEntry[] => {
  const byKey = new Map<string, TranslationEntry>();
  for (const row of rows) {
    const entry = byKey.get(row.key) ?? { key: row.key, rows: {} };
    entry.rows[row.locale] = row;
    byKey.set(row.key, entry);
  }
  return [...byKey.values()].sort((a, b) => compareKeys(a.key, b.key));
};

const compareKeys = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export type SortDirection = 'asc' | 'desc';

export const sortEntries = (entries: readonly TranslationEntry[], direction: SortDirection) =>
  [...entries].sort((a, b) => (direction === 'asc' ? 1 : -1) * compareKeys(a.key, b.key));

/** The locales other than English, which a translator fills in. */
export const TRANSLATED: readonly AppLocale[] = APP_LOCALES.filter((locale) => locale !== 'en');

// ---- Status filters (GAP-MOD02-125) ------------------------------------------------------------

export const STATUS_FILTERS = ['all', 'review', 'missing', 'ready'] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export const FILTER_LABEL: Record<StatusFilter, MessageKey> = {
  all: 'admin.translations.filter_all',
  review: 'admin.translations.filter_review',
  missing: 'admin.translations.filter_missing',
  ready: 'admin.translations.filter_ready',
};

const statuses = (entry: TranslationEntry) =>
  APP_LOCALES.flatMap((locale) => {
    const row = entry.rows[locale];
    return row ? [row.status] : [];
  });

/** "Needs review": a draft or a machine translation in any locale. */
export const needsReview = (entry: TranslationEntry) =>
  statuses(entry).some((status) => status === 'draft' || status === 'machine');

/** "Missing": no Pidgin or no French row, so members see English there (rule 20). */
export const isMissing = (entry: TranslationEntry) =>
  TRANSLATED.some((locale) => entry.rows[locale] === undefined);

/** "Ready to publish": a reviewed row in any locale. */
export const isReady = (entry: TranslationEntry) =>
  statuses(entry).some((status) => status === 'reviewed');

export const matchesFilter = (entry: TranslationEntry, filter: StatusFilter) =>
  filter === 'all' ||
  (filter === 'review'
    ? needsReview(entry)
    : filter === 'missing'
      ? isMissing(entry)
      : isReady(entry));

/** "Search keys or text": the key or any locale's text, ignoring case. */
export const matchesSearch = (entry: TranslationEntry, search: string) => {
  const needle = search.trim().toLocaleLowerCase();
  if (needle === '') return true;
  return (
    entry.key.toLocaleLowerCase().includes(needle) ||
    APP_LOCALES.some((locale) => entry.rows[locale]?.value.toLocaleLowerCase().includes(needle))
  );
};

// ---- "Used by" from the key's prefix (rule 21; GAP-MOD02-127) ----------------------------------

/** The key's first segment: `n03.title` → `n03`. */
export const prefixOf = (key: string) => key.split('.')[0] ?? key;

const PREFIX_LABEL: Record<string, MessageKey> = {
  admin: 'admin.translations.used_admin',
  app: 'admin.translations.used_app',
  site: 'admin.translations.used_site',
  web: 'admin.translations.used_web',
  ncat: 'admin.translations.used_ncat',
  lang: 'admin.translations.used_lang',
  country: 'admin.translations.used_country',
  prompt: 'admin.translations.used_prompt',
  vibe: 'admin.translations.used_vibe',
  fx: 'admin.translations.used_fx',
  opt: 'admin.translations.used_opt',
  ind: 'admin.translations.used_ind',
  report: 'admin.translations.used_report',
};

/** The surface a prefix names; a prefix the console doesn't know shows as it is. */
export const usedByText = (prefix: string) => {
  const notification = /^n(\d+)$/.exec(prefix);
  if (notification)
    return t('admin.translations.used_notification', { code: `N${notification[1]}` });
  const known = PREFIX_LABEL[prefix];
  return known ? t(known) : prefix;
};

/** The prefixes present, for the "Used by" filter, by what they read. */
export const usedByOptions = (entries: readonly TranslationEntry[]) =>
  [...new Set(entries.map((entry) => prefixOf(entry.key)))]
    .map((prefix) => ({ prefix, label: usedByText(prefix) }))
    .sort((a, b) => a.label.localeCompare(b.label));

// ---- Status badges (GAP-MOD02-126) -------------------------------------------------------------

export type CellState = I18nStatus | 'missing';

export const STATE_LABEL: Record<CellState, MessageKey> = {
  draft: 'admin.translations.status_draft',
  machine: 'admin.translations.status_machine',
  reviewed: 'admin.translations.status_reviewed',
  published: 'admin.translations.status_published',
  missing: 'admin.translations.status_missing',
};

/** A locale's state for its cell: its row's status, or missing. */
export const cellState = (entry: TranslationEntry, locale: AppLocale): CellState =>
  entry.rows[locale]?.status ?? 'missing';

/** English shows a badge only while it waits for review or publishing, or when there is none. */
export const englishBadge = (entry: TranslationEntry): CellState | null => {
  const state = cellState(entry, 'en');
  return state === 'published' ? null : state;
};

// ---- Publish (GAP-MOD02-128) -------------------------------------------------------------------

/** The reviewed rows a publish applies, by key with their locales. */
export const reviewedItems = (entries: readonly TranslationEntry[]) =>
  entries.flatMap((entry) => {
    const locales = APP_LOCALES.filter((locale) => entry.rows[locale]?.status === 'reviewed');
    return locales.length > 0 ? [{ key: entry.key, locales }] : [];
  });

export const reviewedCount = (entries: readonly TranslationEntry[]) =>
  reviewedItems(entries).reduce((count, item) => count + item.locales.length, 0);

/**
 * P-1273 (TRX-1047): per locale, how many keys a publish would change now
 * (`GET /admin/v1/i18n/pending`); null where the API could not tell.
 */
export type PendingCounts = Record<AppLocale, number | null>;

/**
 * The locales a publish goes to, one publish each, in the catalogue's order: each whose pending
 * count is above 0, so the first publish after an import (nothing reviewed) is offered too. A
 * locale whose count is unknown, or every locale while the counts are not read, falls back to
 * having something reviewed.
 */
export const localesToPublish = (
  entries: readonly TranslationEntry[],
  pending?: PendingCounts,
): AppLocale[] => {
  const items = reviewedItems(entries);
  const reviewed = (locale: AppLocale) => items.some((item) => item.locales.includes(locale));
  return APP_LOCALES.filter((locale) => {
    const count = pending?.[locale];
    return count === null || count === undefined ? reviewed(locale) : count > 0;
  });
};

/**
 * How many changes a publish makes: the pending counts' sum, a locale with an unknown count
 * taking its reviewed rows; the reviewed rows alone while the counts are not read.
 */
export const publishCount = (
  entries: readonly TranslationEntry[],
  pending?: PendingCounts,
): number => {
  const items = reviewedItems(entries);
  const reviewedIn = (locale: AppLocale) =>
    items.filter((item) => item.locales.includes(locale)).length;
  return APP_LOCALES.reduce((sum, locale) => {
    const count = pending?.[locale];
    return sum + (count === null || count === undefined ? reviewedIn(locale) : count);
  }, 0);
};

export const PUBLISH_LIST_MAX = 10;

/** "n03.title (pcm, fr), n03.body (pcm)", the first ten, then "and N more". */
export const publishListText = (entries: readonly TranslationEntry[]) => {
  const items = reviewedItems(entries);
  const shown = items
    .slice(0, PUBLISH_LIST_MAX)
    .map((item) => `${item.key} (${item.locales.join(', ')})`)
    .join(', ');
  const more = items.length - PUBLISH_LIST_MAX;
  return more > 0 ? t('admin.translations.publish_more', { list: shown, count: more }) : shown;
};
