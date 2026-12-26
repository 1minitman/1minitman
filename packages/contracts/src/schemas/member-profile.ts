import { z } from 'zod';

// MOD-04-API-01 (P-0384): the member's own profile in `GET /v1/me` and `PATCH /v1/me/profile`
// (MOD-04 plan §4.1, §4.3 rules 1–5; GAP-MOD04-01 settled by TRX-034 and TRX-037). The value lists
// mirror the database enums ([SQL]; `@1minitman/db` `profile.ts`).

export const INTENTIONS = [
  'long_term',
  'long_open_short',
  'short_term',
  'friends',
  'figuring_out',
] as const;
export const RELATIONSHIP_HISTORIES = [
  'never_married',
  'divorced',
  'separated',
  'widowed',
  'prefer_not',
] as const;
export const PROFILE_MEDIA_KINDS = ['photo', 'clip'] as const;
export const MEDIA_STATUSES = [
  'quarantine',
  'processing',
  'active',
  'hidden',
  'rejected',
  'deleted',
  // P-1054 (TRX-830, M4): processing gave up after its attempts; the app shows a failed tile.
  'failed',
] as const;
export const FACE_MATCHES = [
  'pending',
  'match',
  'no_match',
  'manual_review',
  'not_required',
] as const;
export const MODERATION_STATUSES = ['pending', 'approved', 'flagged', 'rejected'] as const;
export const PROFILE_MEDIA_HIDDEN_REASONS = [
  'plan_lapsed',
  'moderation',
  'member',
  'pending_upgrade',
] as const;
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
export const STRENGTH_ELEMENTS = [
  'photos',
  'bio',
  'prompts',
  'specs',
  'voice_prompt',
  'vibes',
  'languages',
] as const;

/** Field schemas shared with the member app's forms (plan §4.4). */
export const BioSchema = z.string().max(300);
export const JobTitleSchema = z.string().max(40);
export const EmployerSchema = z.string().max(40);
export const HeightCmSchema = z.number().int().min(120).max(230);
/** `languages.code`: lower-case letters, an optional region. */
export const LanguageCodeSchema = z.string().regex(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/);

export const ProfileSchema = z
  .object({
    nickname: z.string(),
    nickname_is_default: z.boolean(),
    nickname_changed_at: z.iso.datetime().nullable(),
    /** When the nickname may change again (`nickname.change_cooldown_days`); null when it may now. */
    nickname_next_change_at: z.iso.datetime().nullable(),
    intention: z.enum(INTENTIONS),
    bio: z.string().nullable(),
    height_cm: z.number().int().nullable(),
    relationship_history: z.enum(RELATIONSHIP_HISTORIES).nullable(),
    job_title: z.string().nullable(),
    employer: z.string().nullable(),
    show_employer: z.boolean(),
    industry_id: z.number().int().nullable(),
    /** Spoken languages, in the member's order; at most 6. */
    languages: z.array(z.string()),
    /** 0–100 (TRX-069). */
    profile_strength: z.number().int().min(0).max(100),
    /** The two missing elements with the largest unearned weight, largest first (TRX-069). */
    strength_hint: z.array(z.enum(STRENGTH_ELEMENTS)).max(2),
    premium_sections_done: z.array(z.string()),
    /** The profile's version: send it back in `If-Match` (also the response's `ETag`). */
    version: z.number().int().min(1),
  })
  .openapi('Profile');

export const MediaSlotSchema = z
  .object({
    media_id: z.uuid(),
    kind: z.enum(PROFILE_MEDIA_KINDS),
    position: z.number().int().min(1).max(20),
    is_main: z.boolean(),
    status: z.enum(MEDIA_STATUSES),
    face_match: z.enum(FACE_MATCHES),
    moderation_status: z.enum(MODERATION_STATUSES),
    hidden_reason: z.enum(PROFILE_MEDIA_HIDDEN_REASONS).nullable(),
    /**
     * A short-lived signed GET of the processed rendition (`media.variant_url_ttl_seconds`);
     * null while the media is still processing. Never cache it past `url_expires_at` (P-0407).
     */
    url: z.string().nullable(),
    url_expires_at: z.iso.datetime().nullable(),
  })
  .openapi('MediaSlot');

export const PromptsSummarySchema = z
  .object({
    count: z.number().int().min(0).max(3),
    positions: z.array(z.number().int().min(1).max(3)),
  })
  .openapi('PromptsSummary');

/** Steps done per upgrade flow (`upgrade_progress`). */
export const UpgradeProgressSchema = z
  .object({
    premium: z.array(z.enum(UPGRADE_STEPS)),
    gold: z.array(z.enum(UPGRADE_STEPS)),
  })
  .openapi('UpgradeProgress');

/**
 * `PATCH /v1/me/profile`: the fields to change, at least one; an absent field is unchanged and
 * `null` clears a nullable one. `languages` replaces the whole list; an empty list is "prefer not
 * to say". The career fields are accepted from every verified member and shown only while the
 * member holds `profile.premium_sections` (TRX-068).
 */
export const ProfilePatchSchema = z
  .object({
    bio: BioSchema.nullable(),
    intention: z.enum(INTENTIONS),
    height_cm: HeightCmSchema.nullable(),
    relationship_history: z.enum(RELATIONSHIP_HISTORIES).nullable(),
    job_title: JobTitleSchema.nullable(),
    employer: EmployerSchema.nullable(),
    show_employer: z.boolean(),
    industry_id: z.number().int().min(1).max(32767).nullable(),
    languages: z.array(LanguageCodeSchema).max(6),
  })
  .partial()
  .strict()
  .refine((change) => Object.keys(change).length > 0, { message: 'Nothing to change' })
  .refine(
    (change) => !change.languages || new Set(change.languages).size === change.languages.length,
    {
      message: 'A language is listed twice',
      path: ['languages'],
    },
  )
  .openapi('ProfilePatch');
