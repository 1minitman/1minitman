import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  time,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { actorKind } from './admin';
import { consentKind, memberRole } from './catalogues';
import type { AppLocale } from './notifications';
import { platform } from './platform';
import { appLocale, citext, geographyPoint, inet, isoCountry, sha256Hash, TIMESTAMPTZ } from './types';

// Member identity (MOD-03; schema sections 4-5, plan §3.1). Constraints, indexes, foreign keys,
// triggers and row-level security are owned by the SQL migrations; models carry only what queries
// need: names, types, nullability, defaults. Value lists below mirror the enums and CHECKs of
// migration 0001 (and 0018 for `users.first_name` and `users.onboarding_draft`).

/** `account_status_t` [SQL]. */
export const ACCOUNT_STATUSES = [
  'onboarding',
  'active',
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
  'deleted',
] as const;
export const accountStatus = pgEnum('account_status_t', ACCOUNT_STATUSES);
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

/** `member_role_t` [SQL]. */
export const MEMBER_ROLES = ['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

/** `plan_t` [SQL]. */
export const PLANS = ['free', 'premium', 'gold'] as const;
export const plan = pgEnum('plan_t', PLANS);
export type Plan = (typeof PLANS)[number];

/** `signup_path_t` [SQL]. */
export const SIGNUP_PATHS = ['email', 'google', 'apple'] as const;
export const signupPath = pgEnum('signup_path_t', SIGNUP_PATHS);
export type SignupPath = (typeof SIGNUP_PATHS)[number];

/** `oauth_provider_t` [SQL]. */
export const OAUTH_PROVIDERS = ['google', 'apple'] as const;
export const oauthProvider = pgEnum('oauth_provider_t', OAUTH_PROVIDERS);
export type OauthProvider = (typeof OAUTH_PROVIDERS)[number];

/** `phone_type_t` [SQL]. */
export const PHONE_TYPES = ['mobile', 'fixed', 'voip', 'virtual', 'unknown'] as const;
export const phoneType = pgEnum('phone_type_t', PHONE_TYPES);
export type PhoneType = (typeof PHONE_TYPES)[number];

/** `otp_channel_t` [SQL]. */
export const OTP_CHANNELS = ['sms', 'whatsapp', 'voice', 'email'] as const;
export const otpChannel = pgEnum('otp_channel_t', OTP_CHANNELS);
export type OtpChannel = (typeof OTP_CHANNELS)[number];

/** `otp_purpose_t` [SQL]. */
export const OTP_PURPOSES = [
  'signup_email',
  'email_change',
  'new_device',
  'password_reset',
  'phone_verify',
  'phone_sign_in',
  'link_provider',
  'reauth',
  'waitlist_confirm',
  'offer_claim',
] as const;
export const otpPurpose = pgEnum('otp_purpose_t', OTP_PURPOSES);
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

/** `platform_t` [SQL]. */
export const PLATFORMS = ['ios', 'android', 'web'] as const;
export type Platform = (typeof PLATFORMS)[number];

/** `lock_subject_t` [SQL]. */
export const LOCK_SUBJECTS = ['account', 'ip', 'device', 'phone', 'email'] as const;
export const lockSubject = pgEnum('lock_subject_t', LOCK_SUBJECTS);
export type LockSubject = (typeof LOCK_SUBJECTS)[number];

/** `device_answer_t` [SQL]: the PM6 "Was this you?" answer. */
export const DEVICE_ANSWERS = ['pending', 'was_me', 'not_me', 'expired'] as const;
export const deviceAnswer = pgEnum('device_answer_t', DEVICE_ANSWERS);
export type DeviceAnswer = (typeof DEVICE_ANSWERS)[number];

/** `gender_t` [SQL]. */
export const GENDERS = ['man', 'woman'] as const;
export const gender = pgEnum('gender_t', GENDERS);
export type Gender = (typeof GENDERS)[number];

/** `interest_t` [SQL]. */
export const INTERESTS = ['men', 'women', 'both'] as const;
export const interest = pgEnum('interest_t', INTERESTS);
export type Interest = (typeof INTERESTS)[number];

/** `intention_t` [SQL]. */
export const INTENTIONS = [
  'long_term',
  'long_open_short',
  'short_term',
  'friends',
  'figuring_out',
] as const;
export const intention = pgEnum('intention_t', INTENTIONS);
export type Intention = (typeof INTENTIONS)[number];

/** `presence_t` [SQL]. */
export const PRESENCES = ['online', 'away', 'dnd', 'invisible'] as const;
export const presence = pgEnum('presence_t', PRESENCES);
export type Presence = (typeof PRESENCES)[number];

/** `theme_t` [SQL]. */
export const THEMES = ['system', 'light', 'dark'] as const;
export const theme = pgEnum('theme_t', THEMES);
export type Theme = (typeof THEMES)[number];

/** `intro_time_t` (0352, P-1276): the 1-Minute Intro length a member needs (D17 Accessibility). */
export const INTRO_TIMES = ['standard', 'extended', 'untimed'] as const;
export const introTime = pgEnum('intro_time_t', INTRO_TIMES);
export type IntroTime = (typeof INTRO_TIMES)[number];

/** `consent_kind_t` [SQL]. */
export const CONSENT_KINDS = [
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
] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

/** `consent_action_t` [SQL]. */
export const CONSENT_ACTIONS = ['granted', 'withdrawn'] as const;
export const consentAction = pgEnum('consent_action_t', CONSENT_ACTIONS);
export type ConsentAction = (typeof CONSENT_ACTIONS)[number];

/** `legal_doc_kind_t` [SQL]. */
export const LEGAL_DOC_KINDS = [
  'terms',
  'privacy',
  'guidelines',
  'biometric_notice',
  'cookies',
  'accessibility',
  'offer_terms',
  'refund_policy',
] as const;
export const legalDocKind = pgEnum('legal_doc_kind_t', LEGAL_DOC_KINDS);
export type LegalDocKind = (typeof LEGAL_DOC_KINDS)[number];

/** `content_status_t` [SQL]. */
export const CONTENT_STATUSES = [
  'draft',
  'in_review',
  'approved',
  'scheduled',
  'published',
  'archived',
] as const;
export const contentStatus = pgEnum('content_status_t', CONTENT_STATUSES);
export type ContentStatus = (typeof CONTENT_STATUSES)[number];

/** `oauth_identities.linked_via` CHECK. */
export const OAUTH_LINKED_VIA = ['signup', 'link_password', 'link_email_code', 'settings'] as const;
export type OauthLinkedVia = (typeof OAUTH_LINKED_VIA)[number];

/** `devices.integrity_verdict` CHECK (Play Integrity / App Attest). */
export const INTEGRITY_VERDICTS = [
  'meets_strong',
  'meets_device',
  'meets_basic',
  'failed',
  'unavailable',
] as const;
export type IntegrityVerdict = (typeof INTEGRITY_VERDICTS)[number];

/** `sessions.auth_method` CHECK. */
export const SESSION_AUTH_METHODS = ['password', 'google', 'apple', 'phone_otp', 'reset'] as const;
export type SessionAuthMethod = (typeof SESSION_AUTH_METHODS)[number];

/** `sessions.revoke_reason` CHECK. */
export const SESSION_REVOKE_REASONS = [
  'sign_out',
  'sign_out_others',
  'password_changed',
  'token_reuse',
  'not_me',
  'deletion',
  'admin',
  'suspended',
] as const;
export type SessionRevokeReason = (typeof SESSION_REVOKE_REASONS)[number];

/** `login_attempts.method` CHECK. */
export const LOGIN_METHODS = ['password', 'google', 'apple', 'phone_otp'] as const;
export type LoginMethod = (typeof LOGIN_METHODS)[number];

/** `login_attempts.failure_reason` CHECK. */
export const LOGIN_FAILURE_REASONS = [
  'invalid_credentials',
  'locked',
  'not_linked',
  'provider_error',
  'integrity_failed',
  'suspended',
  'rate_limited',
] as const;
export type LoginFailureReason = (typeof LOGIN_FAILURE_REASONS)[number];

/** `account_lockouts.reason` CHECK. */
export const LOCKOUT_REASONS = [
  'wrong_password',
  'wrong_code',
  'otp_send_limit',
  'signup_velocity',
  'risk',
] as const;
export type LockoutReason = (typeof LOCKOUT_REASONS)[number];

/** `password_resets.source` CHECK. */
export const PASSWORD_RESET_SOURCES = ['forgot', 'not_me', 'admin', 'breach'] as const;
export type PasswordResetSource = (typeof PASSWORD_RESET_SOURCES)[number];

/** `profiles.location_source` CHECK. */
export const LOCATION_SOURCES = ['gps', 'city', 'ip'] as const;
export type LocationSource = (typeof LOCATION_SOURCES)[number];

/** `profiles.hidden_reason` CHECK. */
export const PROFILE_HIDDEN_REASONS = [
  'member_break',
  'deletion_pending',
  'restricted',
  'suspended',
  'banned',
  'unverified_consent',
  'age_check',
] as const;
export type ProfileHiddenReason = (typeof PROFILE_HIDDEN_REASONS)[number];

/** `profiles.relationship_history` CHECK. */
export const RELATIONSHIP_HISTORIES = [
  'never_married',
  'divorced',
  'separated',
  'widowed',
  'prefer_not',
] as const;
export type RelationshipHistory = (typeof RELATIONSHIP_HISTORIES)[number];

/** `profiles.premium_sections_done` CHECK: the allowed array elements. */
export const PREMIUM_SECTIONS = ['lifestyle', 'career', 'preferences', 'media'] as const;
export type PremiumSection = (typeof PREMIUM_SECTIONS)[number];

/** `beta_invites.status` CHECK. */
export const BETA_INVITE_STATUSES = ['sent', 'redeemed', 'expired', 'revoked'] as const;
export type BetaInviteStatus = (typeof BETA_INVITE_STATUSES)[number];

const uuidV7 = sql`uuid_v7()`;

/** One row per member account (email, private first/last name, onboarding). PII: personal. */
export const users = pgTable('users', {
  id: uuid().primaryKey().default(uuidV7),
  email: citext().notNull(),
  emailVerifiedAt: timestamp('email_verified_at', TIMESTAMPTZ),
  firstName: text('first_name'),
  lastName: text('last_name'),
  status: accountStatus().notNull().default('onboarding'),
  role: memberRole().notNull().default('BASIC'),
  plan: plan().notNull().default('free'),
  isVerified: boolean('is_verified').notNull().default(false),
  verifiedAt: timestamp('verified_at', TIMESTAMPTZ),
  signupPath: signupPath('signup_path').notNull().default('email'),
  onboardingStep: smallint('onboarding_step').notNull().default(1),
  onboardingCompletedAt: timestamp('onboarding_completed_at', TIMESTAMPTZ),
  locale: text().$type<AppLocale>().notNull().default('en'),
  country: isoCountry(),
  signupCountryHint: isoCountry('signup_country_hint'),
  lastActiveAt: timestamp('last_active_at', TIMESTAMPTZ),
  deletionScheduledFor: timestamp('deletion_scheduled_for', TIMESTAMPTZ),
  deletedAt: timestamp('deleted_at', TIMESTAMPTZ),
  roleRecomputedAt: timestamp('role_recomputed_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  onboardingDraft: jsonb('onboarding_draft').$type<Record<string, unknown>>(),
});

/** Argon2id password hash, one per member who has a password. PII: sensitive (credential). */
export const passwordCredentials = pgTable('password_credentials', {
  userId: uuid('user_id').primaryKey(),
  passwordHash: text('password_hash').notNull(),
  setAt: timestamp('set_at', TIMESTAMPTZ).notNull().defaultNow(),
  breachCheckedAt: timestamp('breach_checked_at', TIMESTAMPTZ).notNull().defaultNow(),
  mustChange: boolean('must_change').notNull().default(false),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Google / Apple sign-in links, matched by provider sub. PII: personal. */
export const oauthIdentities = pgTable('oauth_identities', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  provider: oauthProvider().notNull(),
  providerSub: text('provider_sub').notNull(),
  providerEmail: citext('provider_email'),
  emailVerified: boolean('email_verified').notNull().default(false),
  isPrivateRelay: boolean('is_private_relay').notNull().default(false),
  nameShared: boolean('name_shared').notNull().default(false),
  linkedVia: text('linked_via').$type<OauthLinkedVia>().notNull().default('signup'),
  linkedAt: timestamp('linked_at', TIMESTAMPTZ).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', TIMESTAMPTZ),
  unlinkedAt: timestamp('unlinked_at', TIMESTAMPTZ),
});

/**
 * Verified mobile numbers (E.164), one account per number. PII: personal.
 * `e164` is the `e164` domain over text; the model states the base type.
 */
export const phoneNumbers = pgTable('phone_numbers', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  e164: text().notNull(),
  country: isoCountry().notNull(),
  numberType: phoneType('number_type').notNull().default('unknown'),
  carrierName: text('carrier_name'),
  verifiedAt: timestamp('verified_at', TIMESTAMPTZ),
  verifiedChannel: otpChannel('verified_channel'),
  signInEnabled: boolean('sign_in_enabled').notNull().default(false),
  simSwapDetectedAt: timestamp('sim_swap_detected_at', TIMESTAMPTZ),
  releasedAt: timestamp('released_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Known devices per member, with the integrity verdict. PII: personal. */
export const devices = pgTable('devices', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  fingerprintHash: sha256Hash('fingerprint_hash').notNull(),
  platform: platform().notNull(),
  model: text(),
  osVersion: text('os_version'),
  appVersion: text('app_version'),
  integrityVerdict: text('integrity_verdict').$type<IntegrityVerdict>(),
  integrityCheckedAt: timestamp('integrity_checked_at', TIMESTAMPTZ),
  trustedAt: timestamp('trusted_at', TIMESTAMPTZ),
  firstSeenAt: timestamp('first_seen_at', TIMESTAMPTZ).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', TIMESTAMPTZ).notNull().defaultNow(),
  lastIp: inet('last_ip'),
  lastCity: text('last_city'),
  revokedAt: timestamp('revoked_at', TIMESTAMPTZ),
});

/** A refresh-token family per device sign-in. PII: personal (IP, city). */
export const sessions = pgTable('sessions', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  deviceId: uuid('device_id'),
  authMethod: text('auth_method').$type<SessionAuthMethod>().notNull(),
  /** web or app; set at creation and never changed (migration 0122, P-0517). */
  clientKind: text('client_kind').$type<'web' | 'app'>().notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', TIMESTAMPTZ).notNull().defaultNow(),
  absoluteExpiresAt: timestamp('absolute_expires_at', TIMESTAMPTZ).notNull(),
  ip: inet(),
  city: text(),
  revokedAt: timestamp('revoked_at', TIMESTAMPTZ),
  revokeReason: text('revoke_reason').$type<SessionRevokeReason>(),
});

/** Rotating refresh tokens, SHA-256 digests only. PII: none. */
export const refreshTokens = pgTable('refresh_tokens', {
  id: uuid().primaryKey().default(uuidV7),
  sessionId: uuid('session_id').notNull(),
  tokenHash: sha256Hash('token_hash').notNull(),
  issuedAt: timestamp('issued_at', TIMESTAMPTZ).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ).notNull(),
  usedAt: timestamp('used_at', TIMESTAMPTZ),
  replacedBy: uuid('replaced_by'),
});

/** Every one-time code (sign-up, new device, reset, phone, re-auth), stored hashed. PII: personal. */
export const otpChallenges = pgTable('otp_challenges', {
  id: uuid().primaryKey().default(uuidV7),
  purpose: otpPurpose().notNull(),
  channel: otpChannel().notNull(),
  userId: uuid('user_id'),
  destinationHash: sha256Hash('destination_hash').notNull(),
  destinationHint: text('destination_hint'),
  newEmail: citext('new_email'),
  codeHash: text('code_hash').notNull(),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ).notNull(),
  attempts: smallint().notNull().default(0),
  maxAttempts: smallint('max_attempts').notNull(),
  sends: smallint().notNull().default(1),
  lastSentAt: timestamp('last_sent_at', TIMESTAMPTZ).notNull().defaultNow(),
  lockedUntil: timestamp('locked_until', TIMESTAMPTZ),
  consumedAt: timestamp('consumed_at', TIMESTAMPTZ),
  provider: text(),
  providerMsgId: text('provider_msg_id'),
  deviceId: uuid('device_id'),
  ip: inet(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  /** The destination's country from its dial code (migration 0278; null for e-mail or shared). */
  country: isoCountry(),
  /** The provider's delivery receipt (0278; written once the phone sender is wired, GAP-MOD18-12). */
  deliveredAt: timestamp('delivered_at', TIMESTAMPTZ),
  deliveryFailedAt: timestamp('delivery_failed_at', TIMESTAMPTZ),
});

/** Member sign-in attempts, for lockouts. PII: personal (IP). */
export const loginAttempts = pgTable('login_attempts', {
  id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  userId: uuid('user_id'),
  identifierHash: sha256Hash('identifier_hash').notNull(),
  method: text().$type<LoginMethod>().notNull(),
  success: boolean().notNull(),
  failureReason: text('failure_reason').$type<LoginFailureReason>(),
  deviceFingerprintHash: sha256Hash('device_fingerprint_hash'),
  ip: inet(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Durable copy of lockouts (wrong password, OTP locks). PII: personal (hashed). */
export const accountLockouts = pgTable('account_lockouts', {
  id: uuid().primaryKey().default(uuidV7),
  subjectKind: lockSubject('subject_kind').notNull(),
  subjectHash: sha256Hash('subject_hash').notNull(),
  userId: uuid('user_id'),
  reason: text().$type<LockoutReason>().notNull(),
  lockedAt: timestamp('locked_at', TIMESTAMPTZ).notNull().defaultNow(),
  lockedUntil: timestamp('locked_until', TIMESTAMPTZ).notNull(),
  clearedAt: timestamp('cleared_at', TIMESTAMPTZ),
});

/** Password reset flow; `user_id` is null when the email has no account. PII: personal. */
export const passwordResets = pgTable('password_resets', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id'),
  otpChallengeId: uuid('otp_challenge_id'),
  requestedIp: inet('requested_ip'),
  requestedAt: timestamp('requested_at', TIMESTAMPTZ).notNull().defaultNow(),
  completedAt: timestamp('completed_at', TIMESTAMPTZ),
  signedOutOthers: boolean('signed_out_others').notNull().default(true),
  source: text().$type<PasswordResetSource>().notNull().default('forgot'),
});

/** New-device code plus the "Was this you?" answer. PII: personal. */
export const newDeviceChallenges = pgTable('new_device_challenges', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  deviceId: uuid('device_id').notNull(),
  otpChallengeId: uuid('otp_challenge_id'),
  confirmedAt: timestamp('confirmed_at', TIMESTAMPTZ),
  alertEmailSentAt: timestamp('alert_email_sent_at', TIMESTAMPTZ),
  answer: deviceAnswer().notNull().default('pending'),
  answeredAt: timestamp('answered_at', TIMESTAMPTZ),
  fraudReviewCaseId: uuid('fraud_review_case_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Under-18 device flags (device hash only, never the birth date). PII: none. */
export const ageGateBlocks = pgTable('age_gate_blocks', {
  deviceHash: sha256Hash('device_hash').primaryKey(),
  blockedUntil: timestamp('blocked_until', TIMESTAMPTZ).notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Every member role / plan change. PII: none. */
export const roleHistory = pgTable('role_history', {
  id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  userId: uuid('user_id').notNull(),
  fromRole: memberRole('from_role'),
  toRole: memberRole('to_role').notNull(),
  fromPlan: plan('from_plan'),
  toPlan: plan('to_plan').notNull(),
  reason: text().notNull(),
  actorKind: actorKind('actor_kind').notNull(),
  adminId: uuid('admin_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/**
 * Public-facing profile (nickname, birthday, gender, intention, location, presence, bio, career).
 * PII: personal. `location` is PostGIS geography(Point, 4326), modeled with `geographyPoint`.
 */
export const profiles = pgTable('profiles', {
  userId: uuid('user_id').primaryKey(),
  nickname: text().notNull(),
  nicknameIsDefault: boolean('nickname_is_default').notNull().default(true),
  nicknameChangedAt: timestamp('nickname_changed_at', TIMESTAMPTZ),
  birthDate: date('birth_date', { mode: 'string' }).notNull(),
  birthDateLockedAt: timestamp('birth_date_locked_at', TIMESTAMPTZ).notNull().defaultNow(),
  gender: gender().notNull(),
  interestedIn: interest('interested_in').notNull(),
  intention: intention().notNull(),
  bio: text(),
  heightCm: smallint('height_cm'),
  relationshipHistory: text('relationship_history').$type<RelationshipHistory>(),
  jobTitle: text('job_title'),
  employer: text(),
  showEmployer: boolean('show_employer').notNull().default(false),
  industryId: smallint('industry_id'),
  location: geographyPoint(),
  locationSource: text('location_source').$type<LocationSource>(),
  locationPreciseOk: boolean('location_precise_ok').notNull().default(false),
  cityId: integer('city_id'),
  cityName: text('city_name'),
  country: isoCountry(),
  timezone: text().notNull().default('Africa/Lagos'),
  locationUpdatedAt: timestamp('location_updated_at', TIMESTAMPTZ),
  presencePref: presence('presence_pref').notNull().default('online'),
  statusNote: text('status_note'),
  statusNoteExpiresAt: timestamp('status_note_expires_at', TIMESTAMPTZ),
  isHidden: boolean('is_hidden').notNull().default(false),
  hiddenReason: text('hidden_reason').$type<ProfileHiddenReason>(),
  spotlightOptOut: boolean('spotlight_opt_out').notNull().default(false),
  showDistance: boolean('show_distance').notNull().default(true),
  profileStrength: smallint('profile_strength').notNull().default(0),
  premiumSectionsDone: text('premium_sections_done')
    .array()
    .$type<PremiumSection[]>()
    .notNull()
    .default(sql`'{}'::text[]`),
  version: integer().notNull().default(1),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  incognito: boolean().notNull().default(false),
  /**
   * P-1441 (migration 0383): when the member paused ("Just need a break?"), null while not paused.
   * Written only by `set_profile_pause()`; separate from `isHidden` (admin, sanction, deletion).
   */
  pausedAt: timestamp('paused_at', TIMESTAMPTZ),
});

/** Previous nicknames, held 90 days for impersonation checks. PII: personal. */
export const nicknameHistory = pgTable('nickname_history', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  nickname: text().notNull(),
  usedFrom: timestamp('used_from', TIMESTAMPTZ).notNull(),
  usedTo: timestamp('used_to', TIMESTAMPTZ).notNull().defaultNow(),
  heldUntil: timestamp('held_until', TIMESTAMPTZ).notNull(),
});

/** App settings and sensory preferences (theme, haptics, quiet hours). PII: none. */
export const userSettings = pgTable('user_settings', {
  userId: uuid('user_id').primaryKey(),
  theme: theme().notNull().default('system'),
  dataSaver: boolean('data_saver').notNull().default(false),
  hapticsEnabled: boolean('haptics_enabled').notNull().default(true),
  soundsEnabled: boolean('sounds_enabled').notNull().default(false),
  reduceMotion: boolean('reduce_motion'),
  showActiveStatus: boolean('show_active_status').notNull().default(true),
  discreetMode: boolean('discreet_mode').notNull().default(false),
  quietHoursStart: time('quiet_hours_start').notNull().default('23:00:00'),
  quietHoursEnd: time('quiet_hours_end').notNull().default('07:00:00'),
  coachTipsDoneAt: timestamp('coach_tips_done_at', TIMESTAMPTZ),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  showPlanRing: boolean('show_plan_ring').notNull().default(true),
  sendReadReceipts: boolean('send_read_receipts').notNull().default(true),
  quietHoursEnabled: boolean('quiet_hours_enabled').notNull().default(true),
  /** P-1276 (0352): standard, extended or untimed; either member's choice applies to the intro. */
  introTime: introTime('intro_time').notNull().default('standard'),
});

/** Append-only consent log; a withdrawal is a new row. PII: personal. */
export const consentRecords = pgTable('consent_records', {
  id: uuid().primaryKey().default(uuidV7),
  /** NULL once an onboarding purge replaced it with `subjectPseudonym` (0022, GAP-MOD03-21). */
  userId: uuid('user_id'),
  /** One random id per purged person; exactly one of this and `userId` is set (0022). */
  subjectPseudonym: uuid('subject_pseudonym'),
  kind: consentKind().notNull(),
  action: consentAction().notNull(),
  documentId: uuid('document_id'),
  version: text().notNull(),
  screenCode: text('screen_code').notNull(),
  textHash: sha256Hash('text_hash'),
  ip: inet(),
  userAgent: text('user_agent'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/**
 * The website's cookie-consent log (W03; MOD-16 rule 24, P-0706): a random receipt id (also in the
 * `mm_consent` cookie), the choices, the cookie policy version, GPC and the locale. Append-only
 * (a trigger refuses updates and deletes); never an IP or a user agent. PII: none.
 */
export const consentReceipts = pgTable('consent_receipts', {
  receiptId: uuid('receipt_id').primaryKey().default(uuidV7),
  choices: jsonb().$type<{ analytics: boolean; marketing: boolean }>().notNull(),
  policyVersion: text('policy_version').notNull(),
  gpc: boolean().notNull().default(false),
  locale: appLocale().notNull().default('en'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  /** No value until the lawyer sets the period (GAP-MOD16-10); nothing purges yet. */
  retentionUntil: timestamp('retention_until', TIMESTAMPTZ),
});

/** Versioned legal documents (Terms, Privacy, Guidelines, notices) in Markdown. PII: none. */
export const legalDocuments = pgTable('legal_documents', {
  id: uuid().primaryKey().default(uuidV7),
  kind: legalDocKind().notNull(),
  version: text().notNull(),
  locale: text().$type<AppLocale>().notNull(),
  title: text().notNull(),
  shortVersionMd: text('short_version_md').notNull(),
  bodyMd: text('body_md').notNull(),
  isMaterialChange: boolean('is_material_change').notNull().default(false),
  status: contentStatus().notNull().default('draft'),
  publishedAt: timestamp('published_at', TIMESTAMPTZ),
  effectiveAt: timestamp('effective_at', TIMESTAMPTZ),
  reacceptFrom: timestamp('reaccept_from', TIMESTAMPTZ),
  approvedBy: uuid('approved_by'),
  changeSummary: text('change_summary'),
  counselReviewRef: text('counsel_review_ref'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  approvedAt: timestamp('approved_at', TIMESTAMPTZ),
  publishedBy: uuid('published_by'),
  publishAt: timestamp('publish_at', TIMESTAMPTZ),
  unpublishAt: timestamp('unpublish_at', TIMESTAMPTZ),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
  reviewComment: text('review_comment'),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  liveRevisionId: uuid('live_revision_id'),
  liveVersion: text('live_version'),
  translationGroupId: uuid('translation_group_id'),
  nativeReviewedBy: uuid('native_reviewed_by'),
  nativeReviewedAt: timestamp('native_reviewed_at', TIMESTAMPTZ),
  fallbackToEn: boolean('fallback_to_en').notNull().default(false),
});

/** Closed-beta invites with a single-use hashed code. PII: personal (hashed identifier). */
export const betaInvites = pgTable('beta_invites', {
  id: uuid().primaryKey().default(uuidV7),
  waitlistEntryId: uuid('waitlist_entry_id'),
  identifierHash: sha256Hash('identifier_hash').notNull(),
  cityId: integer('city_id'),
  codeHash: sha256Hash('code_hash').notNull(),
  status: text().$type<BetaInviteStatus>().notNull().default('sent'),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ).notNull(),
  redeemedBy: uuid('redeemed_by'),
  redeemedAt: timestamp('redeemed_at', TIMESTAMPTZ),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});
