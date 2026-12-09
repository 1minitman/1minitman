import { boolean, pgTable, primaryKey, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { AppLocale } from './notifications';
import { TIMESTAMPTZ } from './types';

// MOD-02-API-08 (TRX-129). The table is the baseline's (schema v3.4); the checks (`key` form,
// `status` values, `max_length > 0`, `i18n_review_not_editor`) are owned by the SQL.

/** `i18n_strings.status` [SQL]: an edit returns a row to `draft`; a publish moves `reviewed` on. */
export type I18nStatus = 'draft' | 'machine' | 'reviewed' | 'published';

/**
 * The ICU message catalogue (en, pcm, fr) edited in A25. A row's value is the working copy; what
 * members read is the newest publish's snapshot (`i18n_publishes`), so editing a published row
 * never changes the live text until the next publish (TRX-082).
 */
export const i18nStrings = pgTable(
  'i18n_strings',
  {
    key: text().notNull(),
    locale: text().$type<AppLocale>().notNull(),
    value: text().notNull(),
    description: text(),
    isIcu: boolean('is_icu').notNull().default(true),
    status: text().$type<I18nStatus>().notNull().default('draft'),
    reviewedBy: uuid('reviewed_by'),
    reviewedAt: timestamp('reviewed_at', TIMESTAMPTZ),
    updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
    updatedBy: uuid('updated_by'),
    maxLength: smallint('max_length'),
  },
  (table) => [primaryKey({ columns: [table.key, table.locale] })],
);
