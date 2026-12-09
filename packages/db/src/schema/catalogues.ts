import {
  boolean,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import type { AppLocale } from './notifications';
import { geographyPoint, isoCountry, TIMESTAMPTZ } from './types';

// Markets, catalogues and translations: the MOD-02 tables (MOD-02-DB-01, MOD-02 plan §3.1).
// Constraints, indexes and foreign keys are owned by the SQL migrations; models carry only what
// queries need: names, types, nullability, defaults. Option-set structure is fixed by migration.

/** Enum `member_role_t`. A message effect's `min_role` is never below `CLASSIC` (MOD-02 rule 18). */
export const memberRole = pgEnum('member_role_t', [
  'BASIC',
  'PENDING_REVIEW',
  'ACTIVE',
  'CLASSIC',
  'SUPER',
]);

/** Enum `consent_kind_t`: the consent an option set needs before it is asked. */
export const consentKind = pgEnum('consent_kind_t', [
  'age_18',
  'terms',
  'privacy',
  'guidelines',
  'biometric',
  'genotype',
  'faith',
  'marketing',
  'research',
  'location',
  'push',
  'analytics',
  'cross_border_safety',
  'trusted_contact',
]);

/** A city's website market status (CHECK). NULL: not shown on the website. */
export type MarketStatus = 'live' | 'beta' | 'waitlist';

/** Countries: dial codes, launch markets, emergency numbers. Changes need approval in production. */
export const countries = pgTable('countries', {
  iso2: isoCountry().primaryKey(),
  nameKey: text('name_key').notNull(),
  dialCode: text('dial_code').notNull(),
  emergencyNumber: text('emergency_number'),
  isLaunchMarket: boolean('is_launch_market').notNull().default(false),
  allowsInternational: boolean('allows_international').notNull().default(false),
  defaultLocale: text('default_locale').$type<AppLocale>().notNull().default('en'),
  timezoneDefault: text('timezone_default').notNull().default('Africa/Lagos'),
  emergencyNumberVerifiedBy: uuid('emergency_number_verified_by'),
  emergencyNumberVerifiedAt: timestamp('emergency_number_verified_at', TIMESTAMPTZ),
  approvalId: uuid('approval_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  defaultMarketStatus: text('default_market_status').$type<'beta' | 'waitlist'>(),
});

/**
 * City catalogue (C6, OB3) and the website markets list. Lagos areas are rows with
 * `admin_area = 'Lagos'` and no `market_status` (v3.4 M23).
 */
export const cities = pgTable('cities', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  country: isoCountry().notNull(),
  name: text().notNull(),
  asciiName: text('ascii_name').notNull(),
  adminArea: text('admin_area'),
  centroid: geographyPoint().notNull(),
  timezone: text().notNull(),
  isPopular: boolean('is_popular').notNull().default(false),
  marketStatus: text('market_status').$type<MarketStatus>(),
  launchNoteKey: text('launch_note_key'),
  displayOrder: smallint('display_order'),
  stats: jsonb(),
  approvalId: uuid('approval_id'),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Languages (34 seeded); `en`, `pcm` and `fr` are the app locales. */
export const languages = pgTable('languages', {
  code: text().primaryKey(),
  nameKey: text('name_key').notNull(),
  nativeName: text('native_name').notNull(),
  aliases: text().array().notNull().default([]),
  isAppLocale: boolean('is_app_locale').notNull().default(false),
  popularity: smallint().notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
});

/** Every choice field's set. Read-only structure: the API never changes a set. */
export const optionSets = pgTable('option_sets', {
  key: text().primaryKey(),
  labelKey: text('label_key').notNull(),
  questionKey: text('question_key'),
  piiClass: text('pii_class')
    .$type<'none' | 'personal' | 'sensitive'>()
    .notNull()
    .default('personal'),
  needsConsent: consentKind('needs_consent'),
  multiSelect: boolean('multi_select').notNull().default(false),
  maxSelect: smallint('max_select'),
  inProfile: boolean('in_profile').notNull().default(true),
  inPreferences: boolean('in_preferences').notNull().default(true),
  canBeDealbreaker: boolean('can_be_dealbreaker').notNull().default(true),
  premiumOnly: boolean('premium_only').notNull().default(false),
  showOnProfile: boolean('show_on_profile').notNull().default(true),
  sort: smallint().notNull().default(0),
});

/** The options of a set. A referenced option is deactivated, never deleted (MOD-02 rule 18). */
export const options = pgTable('options', {
  id: smallint().primaryKey().generatedAlwaysAsIdentity(),
  setKey: text('set_key').notNull(),
  key: text().notNull(),
  labelKey: text('label_key').notNull(),
  sort: smallint().notNull().default(0),
  isPreferNotToSay: boolean('is_prefer_not_to_say').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
});

/** The vibe-tag categories (CHECK; 14 since v3.4, GAP-MOD02-11). */
export type VibeCategory =
  | 'interest'
  | 'lifestyle'
  | 'music'
  | 'food'
  | 'faith'
  | 'sport'
  | 'culture'
  | 'going_out'
  | 'travel'
  | 'fitness'
  | 'career'
  | 'pets'
  | 'home'
  | 'other';

/** Vibe tags a member picks for their profile. */
export const vibeTags = pgTable('vibe_tags', {
  id: smallint().primaryKey().generatedAlwaysAsIdentity(),
  slug: text().notNull(),
  category: text().$type<VibeCategory>().notNull(),
  labelKey: text('label_key').notNull(),
  aliases: text().array().notNull().default([]),
  popularity: smallint().notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
});

/** Industries for the work field. */
export const industries = pgTable('industries', {
  id: smallint().primaryKey().generatedAlwaysAsIdentity(),
  slug: text().notNull(),
  labelKey: text('label_key').notNull(),
  aliases: text().array().notNull().default([]),
  isActive: boolean('is_active').notNull().default(true),
});

/** Profile prompts, answered by text, voice or both. */
export const prompts = pgTable('prompts', {
  id: smallint().primaryKey().generatedAlwaysAsIdentity(),
  key: text().notNull(),
  textKey: text('text_key').notNull(),
  allowsText: boolean('allows_text').notNull().default(true),
  allowsVoice: boolean('allows_voice').notNull().default(true),
  sort: smallint().notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Chat message effects and the lowest member role that may send each. */
export const messageEffects = pgTable('message_effects', {
  key: text().primaryKey(),
  labelKey: text('label_key').notNull(),
  animationRef: text('animation_ref').notNull(),
  minRole: memberRole('min_role').notNull().default('CLASSIC'),
  playsOnce: boolean('plays_once').notNull().default(true),
  isActive: boolean('is_active').notNull().default(true),
});

/** Report reasons with their severity (1–5) and review time. */
export const reportReasons = pgTable('report_reasons', {
  key: text().primaryKey(),
  labelKey: text('label_key').notNull(),
  severity: smallint().notNull(),
  slaMinutes: integer('sla_minutes').notNull(),
  humanWithin1h: boolean('human_within_1h').notNull().default(false),
  sort: smallint().notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
});

/** A translation's review state (CHECK). */
export type I18nStatus = 'draft' | 'machine' | 'reviewed' | 'published';

/**
 * The ICU catalogue, one row per key and app locale. The last editor never marks their own value
 * reviewed (CHECK `i18n_review_not_editor`). No seed yet (GAP-MOD02-03, MOD-02-DB-02).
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
