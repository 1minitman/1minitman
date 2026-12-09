import { sql } from 'drizzle-orm';
import { integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { AppLocale } from './notifications';
import { sha256Hash, TIMESTAMPTZ } from './types';

// MOD-02-DB-02 (migration 0015, TRX-082, TRX-127). Constraints and foreign keys are owned by the
// SQL migration; the model carries names, types, nullability and defaults.

/**
 * One publish of a locale (A25): its version, the snapshot file in R2 that clients
 * (`GET /v1/i18n/{locale}`) and the export read, the file's SHA-256 and who published it. The
 * newest version of a locale is live; `(locale, version)` is unique.
 */
export const i18nPublishes = pgTable('i18n_publishes', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  locale: text().$type<AppLocale>().notNull(),
  version: integer().notNull(),
  stringsCount: integer('strings_count').notNull(),
  storageKey: text('storage_key').notNull(),
  sha256: sha256Hash().notNull(),
  publishedBy: uuid('published_by'),
  publishedAt: timestamp('published_at', TIMESTAMPTZ).notNull().defaultNow(),
});
