import { sql } from 'drizzle-orm';
import { bigint, jsonb, pgTable, pgView, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { consentKind } from './catalogues';
import { consentAction, plan } from './identity';
import type { AppLocale } from './notifications';
import { platform } from './platform';
import { isoCountry, TIMESTAMPTZ } from './types';

// Analytics (MOD-18-DB-01; plan §3.1). Constraints, partitions and indexes are owned by the SQL
// migrations; models carry only what queries need: names, types, nullability, defaults.

/**
 * Our own append-only copy of product events, stored only after analytics consent (plan §4.3
 * rule 1). Partitioned monthly by `occurred_at` (`analytics_events_pYYYYMM`, made by
 * `partitions.ensure`), with `analytics_events_default` for a month that has none; the primary
 * key is (`occurred_at`, `id`). PII: pseudonymous (member and anonymous ids, no free text).
 */
export const analyticsEvents = pgTable('analytics_events', {
  id: bigint({ mode: 'number' })
    .notNull()
    .default(sql`nextval('analytics_events_id_seq'::regclass)`),
  occurredAt: timestamp('occurred_at', TIMESTAMPTZ).notNull(),
  receivedAt: timestamp('received_at', TIMESTAMPTZ).notNull().defaultNow(),
  userId: uuid('user_id'),
  anonId: uuid('anon_id'),
  sessionId: uuid('session_id'),
  /** `^[a-z0-9_.]{2,80}$` (CHECK). */
  eventName: text('event_name').notNull(),
  screenCode: text('screen_code'),
  platform: platform(),
  appVersion: text('app_version'),
  locale: text().$type<AppLocale>(),
  country: isoCountry(),
  plan: plan(),
  properties: jsonb().$type<Record<string, unknown>>().notNull().default({}),
});

/**
 * `v_current_consents` [SQL]: the latest `consent_records` row per member and kind. A plain
 * view (not security_invoker), so a member-surface read is not limited by the table's RLS.
 */
export const currentConsents = pgView('v_current_consents', {
  userId: uuid('user_id'),
  kind: consentKind().notNull(),
  action: consentAction().notNull(),
  version: text().notNull(),
  documentId: uuid('document_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull(),
}).existing();
