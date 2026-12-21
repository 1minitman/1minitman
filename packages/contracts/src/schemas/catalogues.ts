import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, CursorQuerySchema } from './pagination';
import { boundedText } from './text';

/*
 * The catalogues of MOD-02 (plan §4.1, rule 18; MOD-02-API-07; GAP-MOD02-16, TRX-130): the admin
 * `/catalogues/{type}` resources and the member `GET /v1/options/{type}`. Labels are i18n keys:
 * the API returns keys and clients resolve them through the catalogue of their locale.
 */

/** Admin catalogue types, as they appear in `/admin/v1/catalogues/{type}` [ADM A24]. */
export const ADMIN_CATALOGUE_TYPES = [
  'prompts',
  'vibes',
  'effects',
  'options',
  'industries',
  'languages',
  'report-reasons',
] as const;
export type AdminCatalogueType = (typeof ADMIN_CATALOGUE_TYPES)[number];

/** Member option types of `GET /v1/options/{type}`; an option set is `option-set.<set_key>`. */
export const MEMBER_OPTION_TYPES = [
  'languages',
  'industries',
  'vibe-tags',
  'cities',
  'report-reasons',
  'message-effects',
] as const;
export type MemberOptionType = (typeof MEMBER_OPTION_TYPES)[number];
export const OPTION_SET_TYPE_PREFIX = 'option-set.';

/** The 14 vibe categories of `vibe_tags_category_check` (GAP-MOD02-11). */
export const VIBE_CATEGORIES = [
  'interest',
  'lifestyle',
  'music',
  'food',
  'faith',
  'sport',
  'culture',
  'going_out',
  'travel',
  'fitness',
  'career',
  'pets',
  'home',
  'other',
] as const;

export const MEMBER_ROLE_VALUES = [
  'BASIC',
  'PENDING_REVIEW',
  'ACTIVE',
  'CLASSIC',
  'SUPER',
] as const;
/** Rule 18: a message effect's `min_role` is never below `CLASSIC`. */
export const EFFECT_MIN_ROLES = ['CLASSIC', 'SUPER'] as const;
/** Rule 22: only these can be app locales. */
export const APP_LOCALE_CODES = ['en', 'pcm', 'fr'] as const;

/** An i18n key (decision 6 of GAP-MOD02-16): the format only; A25 shows keys with no string. */
export const I18nKeySchema = z
  .string()
  .regex(/^[a-z0-9_.]+$/)
  .max(120);
const KeySchema = z.string().regex(/^[a-z0-9_]{2,40}$/);
const SlugSchema = z.string().regex(/^[a-z0-9-]{2,40}$/);
const AliasesSchema = z.array(boundedText({ min: 1, max: 60 })).max(30);
const SortSchema = z.number().int().min(0).max(32767);
const PopularitySchema = z.number().int().min(0).max(32767);
/** The content `ETag` of a catalogue row, without quotes: also sent in the `ETag` header. */
const EtagField = z.string().regex(/^[0-9a-f]{16}$/);

// ---- Admin rows ------------------------------------------------------------------------------

export const AdminPromptSchema = z
  .object({
    id: z.number().int(),
    key: z.string(),
    text_key: z.string(),
    allows_text: z.boolean(),
    allows_voice: z.boolean(),
    sort: z.number().int(),
    is_active: z.boolean(),
    etag: EtagField,
  })
  .openapi('AdminCataloguePrompt');

export const AdminVibeSchema = z
  .object({
    id: z.number().int(),
    slug: z.string(),
    category: z.enum(VIBE_CATEGORIES),
    label_key: z.string(),
    aliases: z.array(z.string()),
    popularity: z.number().int(),
    is_active: z.boolean(),
    etag: EtagField,
  })
  .openapi('AdminCatalogueVibe');

export const AdminEffectSchema = z
  .object({
    key: z.string(),
    label_key: z.string(),
    animation_ref: z.string(),
    min_role: z.enum(MEMBER_ROLE_VALUES),
    plays_once: z.boolean(),
    is_active: z.boolean(),
    etag: EtagField,
  })
  .openapi('AdminCatalogueEffect');

export const AdminOptionSchema = z
  .object({
    id: z.number().int(),
    set_key: z.string(),
    key: z.string(),
    label_key: z.string(),
    sort: z.number().int(),
    is_prefer_not_to_say: z.boolean(),
    is_active: z.boolean(),
    etag: EtagField,
  })
  .openapi('AdminCatalogueOption');

export const AdminIndustrySchema = z
  .object({
    id: z.number().int(),
    slug: z.string(),
    label_key: z.string(),
    aliases: z.array(z.string()),
    is_active: z.boolean(),
    etag: EtagField,
  })
  .openapi('AdminCatalogueIndustry');

export const AdminLanguageSchema = z
  .object({
    code: z.string(),
    name_key: z.string(),
    native_name: z.string(),
    aliases: z.array(z.string()),
    is_app_locale: z.boolean(),
    popularity: z.number().int(),
    is_active: z.boolean(),
    etag: EtagField,
  })
  .openapi('AdminCatalogueLanguage');

export const AdminReportReasonSchema = z
  .object({
    key: z.string(),
    label_key: z.string(),
    severity: z.number().int(),
    sla_minutes: z.number().int(),
    human_within_1h: z.boolean(),
    sort: z.number().int(),
    is_active: z.boolean(),
    etag: EtagField,
  })
  .openapi('AdminCatalogueReportReason');

// ---- Admin writes ----------------------------------------------------------------------------

const reason = { reason: AdminReasonSchema };
const approval = { reason: AdminReasonSchema, approver_id: z.uuid().optional() };
/** A PATCH names at least one field besides the reason. */
const someField = (value: Record<string, unknown>) =>
  Object.keys(value).some((key) => key !== 'reason' && key !== 'approver_id');
const patch = <T extends z.ZodRawShape>(shape: T, extra: z.ZodRawShape = reason) =>
  z
    .object({ ...shape, ...extra })
    .partial()
    .required({ reason: true } as never)
    .strict()
    .refine(someField, { message: 'Name at least one field to change' });

export const AdminPromptCreateSchema = z
  .object({
    key: KeySchema,
    text_key: I18nKeySchema,
    allows_text: z.boolean(),
    allows_voice: z.boolean(),
    sort: SortSchema,
    ...reason,
  })
  .strict()
  .openapi('AdminCataloguePromptCreate');
export const AdminPromptPatchSchema = patch({
  text_key: I18nKeySchema,
  allows_text: z.boolean(),
  allows_voice: z.boolean(),
  sort: SortSchema,
  is_active: z.boolean(),
}).openapi('AdminCataloguePromptPatch');

export const AdminVibeCreateSchema = z
  .object({
    slug: SlugSchema,
    category: z.enum(VIBE_CATEGORIES),
    label_key: I18nKeySchema,
    aliases: AliasesSchema.default([]),
    popularity: PopularitySchema.default(0),
    ...reason,
  })
  .strict()
  .openapi('AdminCatalogueVibeCreate');
export const AdminVibePatchSchema = patch({
  category: z.enum(VIBE_CATEGORIES),
  label_key: I18nKeySchema,
  aliases: AliasesSchema,
  popularity: PopularitySchema,
  is_active: z.boolean(),
}).openapi('AdminCatalogueVibePatch');

export const AdminEffectCreateSchema = z
  .object({
    key: KeySchema,
    label_key: I18nKeySchema,
    animation_ref: boundedText({ min: 1, max: 200 }),
    min_role: z.enum(EFFECT_MIN_ROLES),
    plays_once: z.boolean(),
    ...reason,
  })
  .strict()
  .openapi('AdminCatalogueEffectCreate');
export const AdminEffectPatchSchema = patch({
  label_key: I18nKeySchema,
  animation_ref: boundedText({ min: 1, max: 200 }),
  min_role: z.enum(EFFECT_MIN_ROLES),
  plays_once: z.boolean(),
  is_active: z.boolean(),
}).openapi('AdminCatalogueEffectPatch');

export const AdminOptionCreateSchema = z
  .object({
    set_key: z.string().min(1).max(40),
    key: z.string().regex(/^[a-z0-9_]{1,40}$/),
    label_key: I18nKeySchema,
    sort: SortSchema,
    is_prefer_not_to_say: z.boolean().default(false),
    ...reason,
  })
  .strict()
  .openapi('AdminCatalogueOptionCreate');
export const AdminOptionPatchSchema = patch({
  label_key: I18nKeySchema,
  sort: SortSchema,
  is_prefer_not_to_say: z.boolean(),
  is_active: z.boolean(),
}).openapi('AdminCatalogueOptionPatch');

export const AdminIndustryCreateSchema = z
  .object({
    slug: SlugSchema,
    label_key: I18nKeySchema,
    aliases: AliasesSchema.default([]),
    ...reason,
  })
  .strict()
  .openapi('AdminCatalogueIndustryCreate');
export const AdminIndustryPatchSchema = patch({
  label_key: I18nKeySchema,
  aliases: AliasesSchema,
  is_active: z.boolean(),
}).openapi('AdminCatalogueIndustryPatch');

/** A new language is never an app locale: that goes through approval afterwards (TRX-027). */
export const AdminLanguageCreateSchema = z
  .object({
    code: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/),
    name_key: I18nKeySchema,
    native_name: boundedText({ min: 1, max: 80 }),
    aliases: AliasesSchema.default([]),
    popularity: PopularitySchema.default(0),
    ...reason,
  })
  .strict()
  .openapi('AdminCatalogueLanguageCreate');
/**
 * Either the catalogue fields of a non-app language (`catalogues.manage`), or `is_app_locale`
 * alone (`config.markets`, through approval; TRX-027). Mixing them is a 422.
 */
export const AdminLanguagePatchSchema = patch(
  {
    aliases: AliasesSchema,
    popularity: PopularitySchema,
    is_active: z.boolean(),
    is_app_locale: z.boolean(),
  },
  approval,
).openapi('AdminCatalogueLanguagePatch');

/** A new report reason sets severity and SLA, so it goes through approval (`abuse_rules.manage`). */
export const AdminReportReasonCreateSchema = z
  .object({
    key: KeySchema,
    label_key: I18nKeySchema,
    severity: z.number().int().min(1).max(5),
    sla_minutes: z.number().int().min(1).max(10080),
    human_within_1h: z.boolean(),
    sort: SortSchema,
    ...approval,
  })
  .strict()
  .openapi('AdminCatalogueReportReasonCreate');
/**
 * Either `label_key`, `sort`, `is_active` (`catalogues.manage`), or the handling fields
 * `severity`, `sla_minutes`, `human_within_1h` (`abuse_rules.manage`, through approval). Mixing
 * them is a 422.
 */
export const AdminReportReasonPatchSchema = patch(
  {
    label_key: I18nKeySchema,
    sort: SortSchema,
    is_active: z.boolean(),
    severity: z.number().int().min(1).max(5),
    sla_minutes: z.number().int().min(1).max(10080),
    human_within_1h: z.boolean(),
  },
  approval,
).openapi('AdminCatalogueReportReasonPatch');

/** The fields of each type whose change needs approval, and under which permission. */
export const CATALOGUE_APPROVAL_FIELDS = {
  languages: { permission: 'config.markets', fields: ['is_app_locale'] },
  'report-reasons': {
    permission: 'abuse_rules.manage',
    fields: ['severity', 'sla_minutes', 'human_within_1h'],
  },
} as const;

export const AdminOptionListQuerySchema = z.object({ set_key: z.string().max(40).optional() });

/** Option sets, read-only: their structure is fixed by migration (rule 18). */
export const AdminOptionSetSchema = z
  .object({
    key: z.string(),
    label_key: z.string(),
    question_key: z.string().nullable(),
    multi_select: z.boolean(),
    max_select: z.number().int().nullable(),
    in_profile: z.boolean(),
    in_preferences: z.boolean(),
    premium_only: z.boolean(),
    sort: z.number().int(),
  })
  .openapi('AdminCatalogueOptionSet');

// ---- Member reads ----------------------------------------------------------------------------

/** `GET /v1/options/{type}`: `q` searches untranslated fields only (GAP-MOD02-16 decision 3). */
export const MemberOptionsQuerySchema = CursorQuerySchema.extend({
  q: boundedText({ min: 1, max: 60 }).optional(),
});

export const MemberLanguageOptionSchema = z.object({
  code: z.string(),
  name_key: z.string(),
  native_name: z.string(),
  aliases: z.array(z.string()),
  is_app_locale: z.boolean(),
});
export const MemberIndustryOptionSchema = z.object({
  id: z.number().int(),
  slug: z.string(),
  label_key: z.string(),
});
export const MemberVibeTagOptionSchema = z.object({
  id: z.number().int(),
  slug: z.string(),
  category: z.enum(VIBE_CATEGORIES),
  label_key: z.string(),
});
export const MemberCityOptionSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  country: z.string(),
  admin_area: z.string().nullable(),
  market_status: z.enum(['live', 'beta', 'waitlist']).nullable(),
});
export const MemberReportReasonOptionSchema = z.object({
  key: z.string(),
  label_key: z.string(),
  sort: z.number().int(),
  /**
   * `report_reasons.human_within_1h` (GAP-MOD09-10, P-0753): a person reviews this reason within
   * the hour, so the report sheet can say so before the member sends it.
   */
  human_within_1h: z.boolean(),
});
/** Every active effect with its `min_role`; the client shows the ones above the member locked. */
export const MemberMessageEffectOptionSchema = z.object({
  key: z.string(),
  label_key: z.string(),
  animation_ref: z.string(),
  plays_once: z.boolean(),
  min_role: z.enum(MEMBER_ROLE_VALUES),
});
export const MemberOptionSetOptionSchema = z.object({
  id: z.number().int(),
  key: z.string(),
  label_key: z.string(),
  sort: z.number().int(),
  is_prefer_not_to_say: z.boolean(),
});
export const MemberOptionSetSchema = z.object({
  key: z.string(),
  label_key: z.string(),
  question_key: z.string().nullable(),
  multi_select: z.boolean(),
  max_select: z.number().int().nullable(),
  premium_only: z.boolean(),
  can_be_dealbreaker: z.boolean(),
  needs_consent: z.string().nullable(),
});

export const MemberOptionItemSchema = z
  .union([
    MemberLanguageOptionSchema,
    MemberIndustryOptionSchema,
    MemberVibeTagOptionSchema,
    MemberCityOptionSchema,
    MemberReportReasonOptionSchema,
    MemberMessageEffectOptionSchema,
    MemberOptionSetOptionSchema,
  ])
  .openapi('MemberOptionItem');

/** One page of a catalogue; `set` is present for an option set only. */
export const MemberOptionsPageSchema = cursorPage(MemberOptionItemSchema)
  .extend({ type: z.string(), set: MemberOptionSetSchema.optional() })
  .openapi('MemberOptionsPage');
