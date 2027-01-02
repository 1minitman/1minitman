import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { actorKind } from './admin';
import { intention, interest, plan } from './identity';
import { bytea, sha256Hash, TIMESTAMPTZ } from './types';

// MOD-04 profile, media and prompts (MOD-04-DB-01; plan §3.1; baseline v3.4, migration 0048 for
// TRX-068). Column for column with the tables; the database keeps the rules (slot, main photo,
// active media, colour filter, prompt slots, six languages), and the behaviour tests in
// profile-models.test.ts prove them. `profiles`, `nickname_history`, `prompts` and the option
// catalogues are modelled by MOD-03 (identity.ts) and MOD-02 (catalogues.ts).

const uuidV7 = sql`uuid_v7()`;

export const MEDIA_KINDS = [
  'photo',
  'clip',
  'voice_prompt',
  'voice_intro',
  'chat_image',
  'chat_voice',
  'evidence',
  'group_avatar',
] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];
export const mediaKind = pgEnum('media_kind_t', MEDIA_KINDS);

export const MEDIA_STATUSES = [
  'quarantine',
  'processing',
  'active',
  'hidden',
  'rejected',
  'deleted',
  // P-1054 (TRX-830, M4; migration 0317): media.process gave up on the upload.
  'failed',
] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];
export const mediaStatus = pgEnum('media_status_t', MEDIA_STATUSES);

export const FACE_MATCHES = [
  'pending',
  'match',
  'no_match',
  'manual_review',
  'not_required',
] as const;
export type FaceMatch = (typeof FACE_MATCHES)[number];
export const faceMatch = pgEnum('face_match_t', FACE_MATCHES);

export const MODERATION_STATUSES = ['pending', 'approved', 'flagged', 'rejected'] as const;
export type ModerationStatus = (typeof MODERATION_STATUSES)[number];
export const moderationStatus = pgEnum('moderation_status_t', MODERATION_STATUSES);

export const PROMPT_ANSWER_KINDS = ['text', 'voice'] as const;
export type PromptAnswerKind = (typeof PROMPT_ANSWER_KINDS)[number];
export const promptAnswerKind = pgEnum('prompt_answer_kind_t', PROMPT_ANSWER_KINDS);

/** Why a slot is hidden; `pending_upgrade` is TRX-068's (GAP-MOD04-02, migration 0048). */
export const PROFILE_MEDIA_HIDDEN_REASONS = [
  'plan_lapsed',
  'moderation',
  'member',
  'pending_upgrade',
] as const;
export type ProfileMediaHiddenReason = (typeof PROFILE_MEDIA_HIDDEN_REASONS)[number];

export const LIKES_SORTS = ['new', 'near', 'specs'] as const;
export type LikesSort = (typeof LIKES_SORTS)[number];
export const LIKES_KINDS = ['like', 'somewhat', 'direct'] as const;
export type LikesKind = (typeof LIKES_KINDS)[number];

export const UPGRADE_FLOWS = ['premium', 'gold'] as const;
export const UPGRADE_STEPS = [
  'lifestyle',
  'career',
  'preferences',
  'media',
  'phone_check',
  'international',
  'safety_briefing',
  'pay',
] as const;
export type UpgradeStep = (typeof UPGRADE_STEPS)[number];

/** Spoken languages (P1), at most six (trigger `trg_profile_languages_max`). PII: personal. */
export const profileLanguages = pgTable(
  'profile_languages',
  {
    userId: uuid('user_id').notNull(),
    languageCode: text('language_code').notNull(),
    position: smallint().notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.languageCode] })],
);

/** The member's own answers per option set (P2, P4, GD2). PII: personal or sensitive. */
export const profileAnswers = pgTable(
  'profile_answers',
  {
    userId: uuid('user_id').notNull(),
    optionId: smallint('option_id').notNull(),
    setKey: text('set_key').notNull(),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.optionId] })],
);

/** Up to three prompt answers, text or voice (PM6–PM8). PII: personal. */
export const promptAnswers = pgTable('prompt_answers', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  promptId: smallint('prompt_id').notNull(),
  position: smallint().notNull(),
  kind: promptAnswerKind().notNull(),
  textAnswer: text('text_answer'),
  mediaId: uuid('media_id'),
  voiceDurationMs: integer('voice_duration_ms'),
  transcript: text(),
  moderationStatus: moderationStatus('moderation_status').notNull().default('pending'),
  removedAt: timestamp('removed_at', TIMESTAMPTZ),
  undoUntil: timestamp('undo_until', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  moderationLabels: jsonb('moderation_labels')
    .$type<Record<string, unknown>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  removedByKind: actorKind('removed_by_kind'),
  removedReasonCode: text('removed_reason_code'),
});

/** Every upload, from quarantine to active (PM2, B4, chat). PII: personal; biometric source while in quarantine. */
export const mediaAssets = pgTable('media_assets', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  kind: mediaKind().notNull(),
  storageKey: text('storage_key').notNull(),
  mimeType: text('mime_type').notNull(),
  bytes: integer().notNull(),
  width: smallint(),
  height: smallint(),
  durationMs: integer('duration_ms'),
  sha256: sha256Hash(),
  phash: bigint({ mode: 'bigint' }),
  status: mediaStatus().notNull().default('quarantine'),
  faceMatch: faceMatch('face_match').notNull().default('pending'),
  faceMatchScore: numeric('face_match_score', { precision: 5, scale: 4 }),
  faceCount: smallint('face_count'),
  moderationStatus: moderationStatus('moderation_status').notNull().default('pending'),
  moderationLabels: jsonb('moderation_labels')
    .$type<Record<string, unknown>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  colourFilterDetected: boolean('colour_filter_detected').notNull().default(false),
  aiGeneratedScore: numeric('ai_generated_score', { precision: 5, scale: 4 }),
  altText: text('alt_text'),
  variants: jsonb()
    .$type<Record<string, unknown>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  transcript: text(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', TIMESTAMPTZ),
  purgeAfter: timestamp('purge_after', TIMESTAMPTZ),
  /** P-0886 (TRX-661, 0256): the plan a photo or clip was taken for in an upgrade flow. */
  upgradePlan: plan('upgrade_plan'),
  /** P-1054 (TRX-830, 0318): when the raw upload left quarantine (M1). */
  rawDeletedAt: timestamp('raw_deleted_at', TIMESTAMPTZ),
  /** P-1054 (0318): why the asset is purged at `purge_after` without a member delete (M2). */
  purgeReason: text('purge_reason'),
  /** P-1054 (0318): media.process attempts, the next one's time and the last failure (M4). */
  processAttempts: smallint('process_attempts').notNull().default(0),
  nextProcessAt: timestamp('next_process_at', TIMESTAMPTZ),
  processError: text('process_error'),
});

/** Ordered photo and clip slots; the main photo is always slot 1 (PM1, PM2, P4). PII: personal. */
export const profileMedia = pgTable(
  'profile_media',
  {
    userId: uuid('user_id').notNull(),
    mediaId: uuid('media_id').notNull(),
    kind: mediaKind().notNull(),
    position: smallint().notNull(),
    isMain: boolean('is_main').notNull().default(false),
    hiddenReason: text('hidden_reason').$type<ProfileMediaHiddenReason>(),
    hiddenUntil: timestamp('hidden_until', TIMESTAMPTZ),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.mediaId] })],
);

/** P3 filters and the likes list's sort and kinds. PII: personal. */
export const partnerPreferences = pgTable('partner_preferences', {
  userId: uuid('user_id').primaryKey(),
  showMe: interest('show_me').notNull().default('women'),
  ageMin: smallint('age_min').notNull().default(18),
  ageMax: smallint('age_max').notNull().default(45),
  maxDistanceKm: smallint('max_distance_km').notNull().default(25),
  intentions: intention()
    .array()
    .notNull()
    .default(sql`'{long_term,long_open_short}'::intention_t[]`),
  verifiedOnly: boolean('verified_only').notNull().default(false),
  activeThisWeek: boolean('active_this_week').notNull().default(true),
  includeInternational: boolean('include_international').notNull().default(false),
  openToLongDistance: boolean('open_to_long_distance').notNull().default(false),
  openToRelocating: boolean('open_to_relocating').notNull().default(false),
  openWhenTravelling: boolean('open_when_travelling').notNull().default(false),
  likesSort: text('likes_sort').$type<LikesSort>().notNull().default('new'),
  likesKinds: text('likes_kinds')
    .array()
    .$type<LikesKind[]>()
    .notNull()
    .default(sql`'{like,somewhat,direct}'::text[]`),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** The "open to" options of P3. PII: personal or sensitive. */
export const partnerPreferenceOptions = pgTable(
  'partner_preference_options',
  {
    userId: uuid('user_id').notNull(),
    optionId: smallint('option_id').notNull(),
    setKey: text('set_key').notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.optionId] })],
);

/** The deal-breaker switch per option set (GD3). PII: personal. */
export const partnerPreferenceSections = pgTable(
  'partner_preference_sections',
  {
    userId: uuid('user_id').notNull(),
    setKey: text('set_key').notNull(),
    isDealbreaker: boolean('is_dealbreaker').notNull().default(false),
    updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.setKey] })],
);

/** Languages a member wants in a match (P3). PII: personal. */
export const partnerPreferenceLanguages = pgTable(
  'partner_preference_languages',
  {
    userId: uuid('user_id').notNull(),
    languageCode: text('language_code').notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.languageCode] })],
);

/** Steps done per upgrade flow (P1–P4, GD1–GD4). PII: personal. */
export const upgradeProgress = pgTable(
  'upgrade_progress',
  {
    userId: uuid('user_id').notNull(),
    flow: plan().notNull(),
    step: text().$type<UpgradeStep>().notNull(),
    completedAt: timestamp('completed_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.flow, table.step] })],
);

/**
 * The face-match reference (MOD-06; read here for the media checks of MOD-04-WRK-01). PII:
 * biometric. `vendor_template_ref_enc` is sealed and never returned: no member- or admin-facing
 * select names it (profile-models.test.ts).
 */
export const faceTemplates = pgTable('face_templates', {
  userId: uuid('user_id').primaryKey(),
  vendor: text().notNull(),
  vendorTemplateRefEnc: bytea('vendor_template_ref_enc').notNull(),
  dedupeFingerprint: sha256Hash('dedupe_fingerprint'),
  consentRecordId: uuid('consent_record_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  rotatedAt: timestamp('rotated_at', TIMESTAMPTZ),
  deletedAt: timestamp('deleted_at', TIMESTAMPTZ),
  retainedForBan: boolean('retained_for_ban').notNull().default(false),
  /** When the vendor confirmed the template deleted after a withdrawal (migration 0060, TRX-225). */
  vendorDeletedAt: timestamp('vendor_deleted_at', TIMESTAMPTZ),
  /**
   * P-1467 (migration 0384): SHA-256 of the vendor face reference (the AWS FaceId), so the duplicate
   * search maps a face it returns to its member. Cleared with the template.
   */
  vendorFaceRefHash: bytea('vendor_face_ref_hash'),
});
