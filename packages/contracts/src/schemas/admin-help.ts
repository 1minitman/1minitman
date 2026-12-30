import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { AppLocaleSchema, CursorSchema } from './primitives';
import { boundedText } from './text';

// Help centre, support macros and feedback for staff (MOD-14-API-04, P-0572; ADM A27; MOD-14 plan
// §4.1, rule 2; TRX-357). Field limits are the schema's (`0001`: `help_categories`,
// `help_articles`, `admin_macros`, `feedback`), which win over the editor's (coordinator, 15 Dec
// 2026, ruling 7; GAP-MOD14-11). Every write of `help.manage`, `macros.manage` and
// `content.review` carries a reason (`requires_reason`, 0001).

export const CONTENT_STATUSES = [
  'draft',
  'in_review',
  'approved',
  'scheduled',
  'published',
  'archived',
] as const;
export const HELP_PLATFORMS = ['ios', 'android', 'all'] as const;
export const HELP_PLANS = ['free', 'premium', 'gold'] as const;
export const FEEDBACK_PLATFORMS = ['ios', 'android', 'web'] as const;
/**
 * Who reads a help article (TRX-108; P-1201, TRX-975; `help_articles.audience`, 0345): members and
 * visitors (`/v1/help`, the website) or staff (the console's staff help, any signed-in admin).
 */
export const HELP_AUDIENCES = ['member', 'staff'] as const;

/** `^[a-z0-9-]{3,80}$`, the `help_articles.slug` CHECK. */
export const HELP_SLUG_PATTERN = /^[a-z0-9-]{3,80}$/;
/** A category key: lower-case words joined by `_`, as the seeded keys (`getting_started`). */
export const HELP_CATEGORY_KEY_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;
/** An i18n key, as `help.cat.safety`: lower-case dotted words. */
export const HELP_I18N_KEY_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/;

const reason = { reason: AdminReasonSchema };
const timestamp = z.iso.datetime({ offset: true });

// ---- Categories ------------------------------------------------------------------------------

export const AdminHelpCategorySchema = z
  .object({
    id: z.number().int(),
    key: z.string(),
    title_key: z.string(),
    icon: z.string(),
    deep_link: z.string().nullable(),
    sort: z.number().int(),
    is_active: z.boolean(),
    /** The entity tag a PATCH sends back in `If-Match` (the table has no version column). */
    etag: z.string(),
  })
  .openapi('AdminHelpCategory');

export const AdminHelpCategoryListSchema = z
  .object({ items: z.array(AdminHelpCategorySchema) })
  .openapi('AdminHelpCategoryList');

const categoryFields = {
  key: z.string().regex(HELP_CATEGORY_KEY_PATTERN),
  title_key: z.string().max(120).regex(HELP_I18N_KEY_PATTERN),
  icon: boundedText({ min: 1, max: 40 }),
  deep_link: boundedText({ min: 1, max: 120 }).nullable(),
  sort: z.number().int().min(-32768).max(32767),
  is_active: z.boolean(),
};

export const AdminHelpCategoryCreateSchema = z
  .strictObject({
    ...categoryFields,
    deep_link: categoryFields.deep_link.optional(),
    sort: categoryFields.sort.optional(),
    is_active: categoryFields.is_active.optional(),
    ...reason,
  })
  .openapi('AdminHelpCategoryCreate');

export const AdminHelpCategoryPatchSchema = z
  .strictObject({
    key: categoryFields.key.optional(),
    title_key: categoryFields.title_key.optional(),
    icon: categoryFields.icon.optional(),
    deep_link: categoryFields.deep_link.optional(),
    sort: categoryFields.sort.optional(),
    is_active: categoryFields.is_active.optional(),
    ...reason,
  })
  .refine((body) => Object.keys(body).some((key) => key !== 'reason'), {
    message: 'Change at least one field',
  })
  .openapi('AdminHelpCategoryPatch');

export const AdminHelpCategoryParamsSchema = z.object({
  id: z.coerce.number().int().min(1).max(32767),
});

// ---- Articles --------------------------------------------------------------------------------

export const AdminHelpArticleSummarySchema = z
  .object({
    id: z.uuid(),
    category_id: z.number().int(),
    category_key: z.string(),
    slug: z.string(),
    locale: AppLocaleSchema,
    title: z.string(),
    audience: z.enum(HELP_AUDIENCES),
    status: z.enum(CONTENT_STATUSES),
    version: z.number().int(),
    is_popular: z.boolean(),
    view_count: z.number().int(),
    helpful_yes: z.number().int(),
    helpful_no: z.number().int(),
    /** Of the "No" answers, those followed by a support chat from the article (GAP-MOD14-63). */
    helpful_no_then_chat: z.number().int(),
    /** Set while a published revision serves members (also while a newer draft is edited). */
    live_revision_id: z.uuid().nullable(),
    updated_by: z.uuid().nullable(),
    updated_at: timestamp,
  })
  .openapi('AdminHelpArticleSummary');

export const AdminHelpArticleSchema = z
  .object({
    ...AdminHelpArticleSummarySchema.shape,
    summary: z.string().nullable(),
    steps: z.array(z.unknown()),
    body_md: z.string().nullable(),
    cta_label_key: z.string().nullable(),
    cta_deep_link: z.string().nullable(),
    related_ids: z.array(z.uuid()),
    applies_to_plans: z.array(z.enum(HELP_PLANS)),
    platforms: z.array(z.enum(HELP_PLATFORMS)),
    last_reviewed_at: timestamp.nullable(),
    created_by: z.uuid().nullable(),
    submitted_at: timestamp.nullable(),
    approved_by: z.uuid().nullable(),
    approved_at: timestamp.nullable(),
    native_reviewed_by: z.uuid().nullable(),
    native_reviewed_at: timestamp.nullable(),
    published_by: z.uuid().nullable(),
    published_at: timestamp.nullable(),
    archived_at: timestamp.nullable(),
    created_at: timestamp,
  })
  .openapi('AdminHelpArticle');

export const AdminHelpArticleListQuerySchema = z
  .object({
    status: z.enum(CONTENT_STATUSES).optional(),
    /** A category `key`. */
    category: z.string().regex(HELP_CATEGORY_KEY_PATTERN).optional(),
    locale: AppLocaleSchema.optional(),
    audience: z.enum(HELP_AUDIENCES).optional(),
    cursor: CursorSchema.optional(),
  })
  .openapi('AdminHelpArticleListQuery');

export const AdminHelpArticlePageSchema = z
  .object({
    /** Most recently changed first; 50 a page. */
    items: z.array(AdminHelpArticleSummarySchema),
    next_cursor: z.string().nullable(),
  })
  .openapi('AdminHelpArticlePage');

const articleFields = {
  category_key: z.string().regex(HELP_CATEGORY_KEY_PATTERN),
  title: boundedText({ min: 3, max: 80 }),
  summary: boundedText({ min: 1, max: 160 }).nullable(),
  /** Each step at most 300 characters (ADM A27's editor). */
  steps: z.array(boundedText({ min: 1, max: 300 })).max(50),
  body_md: boundedText({ min: 1, max: 20000, multiline: true }).nullable(),
  cta_label_key: z.string().max(120).regex(HELP_I18N_KEY_PATTERN).nullable(),
  cta_deep_link: boundedText({ min: 1, max: 120 }).nullable(),
  is_popular: z.boolean(),
  /** Moving a published article to the other audience serves neither until it is published again. */
  audience: z.enum(HELP_AUDIENCES),
  related_ids: z.array(z.uuid()).max(3),
  applies_to_plans: z.array(z.enum(HELP_PLANS)).max(3),
  platforms: z.array(z.enum(HELP_PLATFORMS)).min(1).max(3),
};

export const AdminHelpArticleCreateSchema = z
  .strictObject({
    category_key: articleFields.category_key,
    slug: z.string().regex(HELP_SLUG_PATTERN),
    locale: AppLocaleSchema,
    title: articleFields.title,
    /** `member` when absent. */
    audience: articleFields.audience.optional(),
    summary: articleFields.summary.optional(),
    steps: articleFields.steps.optional(),
    body_md: articleFields.body_md.optional(),
    cta_label_key: articleFields.cta_label_key.optional(),
    cta_deep_link: articleFields.cta_deep_link.optional(),
    is_popular: articleFields.is_popular.optional(),
    related_ids: articleFields.related_ids.optional(),
    applies_to_plans: articleFields.applies_to_plans.optional(),
    platforms: articleFields.platforms.optional(),
    ...reason,
  })
  .openapi('AdminHelpArticleCreate');

export const AdminHelpArticlePatchSchema = z
  .strictObject({
    category_key: articleFields.category_key.optional(),
    slug: z.string().regex(HELP_SLUG_PATTERN).optional(),
    title: articleFields.title.optional(),
    audience: articleFields.audience.optional(),
    summary: articleFields.summary.optional(),
    steps: articleFields.steps.optional(),
    body_md: articleFields.body_md.optional(),
    cta_label_key: articleFields.cta_label_key.optional(),
    cta_deep_link: articleFields.cta_deep_link.optional(),
    is_popular: articleFields.is_popular.optional(),
    related_ids: articleFields.related_ids.optional(),
    applies_to_plans: articleFields.applies_to_plans.optional(),
    platforms: articleFields.platforms.optional(),
    ...reason,
  })
  .refine((body) => Object.keys(body).some((key) => key !== 'reason'), {
    message: 'Change at least one field',
  })
  .openapi('AdminHelpArticlePatch');

// ---- Staff help (P-1201, TRX-975; coordinator, 28 Dec 2026, ruling 1) ------------------------

/**
 * A live staff article as every signed-in admin reads it: from its live revision (the text that was
 * reviewed and published, not an edit in progress), as members read theirs.
 */
export const AdminStaffHelpArticleSummarySchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    locale: AppLocaleSchema,
    category_key: z.string(),
    title: z.string(),
    summary: z.string().nullable(),
    last_reviewed_at: timestamp.nullable(),
  })
  .openapi('AdminStaffHelpArticleSummary');

export const AdminStaffHelpArticleListSchema = z
  .object({
    /** Every live staff article, by category order, then title. */
    items: z.array(AdminStaffHelpArticleSummarySchema),
  })
  .openapi('AdminStaffHelpArticleList');

export const AdminStaffHelpArticleSchema = z
  .object({
    ...AdminStaffHelpArticleSummarySchema.shape,
    steps: z.array(z.unknown()),
    body_md: z.string().nullable(),
  })
  .openapi('AdminStaffHelpArticle');

export const AdminHelpReasonSchema = z.strictObject(reason).openapi('AdminHelpReason');

// ---- Support macros (admin_macros, domain 'support') -----------------------------------------

/** A reply text per locale; `en` is required (`admin_macros.body ? 'en'`). */
const macroText = boundedText({ min: 1, max: 4000, multiline: true });
export const SupportMacroBodySchema = z
  .strictObject({ en: macroText, pcm: macroText.optional(), fr: macroText.optional() })
  .openapi('SupportMacroBody');

export const SupportMacroSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    body: z.object({ en: z.string(), pcm: z.string().optional(), fr: z.string().optional() }),
    topic_key: z.string().nullable(),
    is_active: z.boolean(),
    created_at: timestamp,
    updated_at: timestamp,
  })
  .openapi('SupportMacro');

export const SupportMacroListSchema = z
  .object({ items: z.array(SupportMacroSchema) })
  .openapi('SupportMacroList');

/**
 * A macro as an agent inserts it into a reply (P-0761, GAP-MOD14-62): active support macros only,
 * without who changed them or when. The agent's console fills `{nickname}` and picks the locale.
 */
export const SupportReplyMacroSchema = SupportMacroSchema.pick({
  id: true,
  name: true,
  body: true,
  topic_key: true,
}).openapi('SupportReplyMacro');

export const SupportReplyMacroListSchema = z
  .object({ items: z.array(SupportReplyMacroSchema) })
  .openapi('SupportReplyMacroList');

export const SupportMacroListQuerySchema = z
  .object({ active: z.enum(['true', 'false']).optional() })
  .openapi('SupportMacroListQuery');

const macroFields = {
  name: boundedText({ min: 2, max: 80 }),
  body: SupportMacroBodySchema,
  topic_key: boundedText({ min: 1, max: 60 }).nullable(),
  is_active: z.boolean(),
};

export const SupportMacroCreateSchema = z
  .strictObject({
    name: macroFields.name,
    body: macroFields.body,
    topic_key: macroFields.topic_key.optional(),
    is_active: macroFields.is_active.optional(),
    ...reason,
  })
  .openapi('SupportMacroCreate');

export const SupportMacroPatchSchema = z
  .strictObject({
    name: macroFields.name.optional(),
    body: macroFields.body.optional(),
    topic_key: macroFields.topic_key.optional(),
    is_active: macroFields.is_active.optional(),
    ...reason,
  })
  .refine((body) => Object.keys(body).some((key) => key !== 'reason'), {
    message: 'Change at least one field',
  })
  .openapi('SupportMacroPatch');

// ---- Feedback --------------------------------------------------------------------------------

export const AdminFeedbackQuerySchema = z
  .object({
    rating: z.coerce.number().int().min(1).max(5).optional(),
    /** A `screen_code`. */
    screen: z.string().trim().min(1).max(60).optional(),
    platform: z.enum(FEEDBACK_PLATFORMS).optional(),
    /** An `app_version`. */
    version: z.string().trim().min(1).max(40).optional(),
    from: timestamp.optional(),
    to: timestamp.optional(),
    cursor: CursorSchema.optional(),
  })
  .refine((query) => !query.from || !query.to || Date.parse(query.to) > Date.parse(query.from), {
    path: ['to'],
    message: 'Must be after from',
  })
  .openapi('AdminFeedbackQuery');

export const AdminFeedbackItemSchema = z
  .object({
    id: z.uuid(),
    /** The member, by id only; null once the account is gone. */
    member_id: z.uuid().nullable(),
    rating: z.number().int(),
    text: z.string().nullable(),
    screen_code: z.string().nullable(),
    platform: z.enum(FEEDBACK_PLATFORMS).nullable(),
    app_version: z.string().nullable(),
    created_at: timestamp,
    /** The support ticket opened from it (P-1323, GAP-MOD14-43), or null. */
    ticket_id: z.uuid().nullable(),
  })
  .openapi('AdminFeedbackItem');

/** P-1323 (GAP-MOD14-43): the ticket opened from a feedback row. */
export const AdminFeedbackTicketSchema = z
  .object({ ticket_id: z.uuid() })
  .openapi('AdminFeedbackTicket');

export const AdminFeedbackWeekSchema = z
  .object({
    /** ISO week, `2026-W51`. */
    week: z.string(),
    /** The Monday the week starts on (UTC). */
    week_start: z.iso.date(),
    count: z.number().int(),
    /** Two decimals. */
    average_rating: z.number(),
  })
  .openapi('AdminFeedbackWeek');

export const AdminFeedbackPageSchema = z
  .object({
    /** Newest first; 50 a page. */
    items: z.array(AdminFeedbackItemSchema),
    next_cursor: z.string().nullable(),
    /** Every ISO week with feedback under the same filters and scope, oldest first. */
    weekly: z.array(AdminFeedbackWeekSchema),
  })
  .openapi('AdminFeedbackPage');
