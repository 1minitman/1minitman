import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { CMS_CONTENT_STATUSES, cmsWorkflowColumns } from './admin-cms';
import { AdminCmsMediaSchema } from './admin-cms-media';
import { CMS_FAQ_TOPICS, isHttpsUrl } from './cms-blocks';
import { CMS_LOCALES } from './cms-settings';
import { CursorQuerySchema, cursorPage } from './pagination';
import { IsoCountrySchema } from './primitives';
import { boundedText } from './text';

/*
 * The A29 collections API: FAQs, press and the journal (MOD-15-API-06a, P-0854; TRX-628; plan §4.1,
 * rules 9, 13 and 16). FAQs, press items and journal articles take the A28 content workflow
 * (`admin-cms.ts`); journal categories and authors are plain rows. Every write takes a reason, an
 * `Idempotency-Key`, and on an existing row `If-Match` with its `ETag`. Value lists and limits
 * mirror the CHECKs [SQL]; an API test pins them to the database models. Press items have no
 * locale (English only at launch, GAP-MOD15-06), so they take no native review.
 */

const Uuid = z.uuid();
const Instant = z.iso.datetime({ offset: true });
const Locale = z.enum(CMS_LOCALES);
const HttpsUrl = z.string().refine(isHttpsUrl, { message: 'An https URL' });
/** The slug of a routed collection item [SQL]: `^[a-z0-9-]{2,80}$`. */
const ItemSlug = z.string().regex(/^[a-z0-9-]{2,80}$/);

/** `press_items.kind` CHECK [SQL]. */
export const CMS_PRESS_KINDS = ['release', 'coverage', 'kit'] as const;

/**
 * The block kinds a journal article's body may hold (TRX-628, coordinator 22 Dec 2026): the
 * catalogue's text and image kinds only. `rich_text` is Markdown (headings, paragraphs, lists and
 * quotes, raw HTML disabled; ruling of 15 Dec 2026) and `media_feature` an image with its title
 * and text (`cms-blocks.ts`). No embed, form or app call to action. The catalogue marks no kind as
 * article-safe, so the subset is named here.
 */
export const CMS_JOURNAL_BODY_KINDS = ['rich_text', 'media_feature'] as const;

/**
 * A routed item's SEO fields ([WEB §6.1]; plan §2 SEO row), kept as `seo` jsonb on journal
 * articles and press items: the page fields' limits (70 and 170 hard), `og_image` a media id.
 */
export const AdminCmsSeoSchema = z
  .object({
    title: boundedText({ min: 1, max: 70 }).optional(),
    description: boundedText({ min: 1, max: 170, multiline: true }).optional(),
    og_image: Uuid.optional(),
    canonical_override: HttpsUrl.optional(),
    noindex: z.boolean().optional(),
    breadcrumb_label: boundedText({ min: 1, max: 30 }).optional(),
  })
  .strict()
  .openapi('AdminCmsSeo');

// FAQs -----------------------------------------------------------------------------------------

export const AdminCmsFaqSchema = z
  .object({
    id: Uuid,
    question: z.string(),
    answer_md: z.string(),
    locale: Locale,
    topics: z.array(z.enum(CMS_FAQ_TOPICS)),
    sort: z.int(),
    source_rule: z.string().nullable(),
    created_by: Uuid.nullable(),
    created_at: Instant,
    ...cmsWorkflowColumns(true),
  })
  .openapi('AdminCmsFaq');

const faqFields = {
  question: boundedText({ min: 3, max: 120 }),
  answer_md: boundedText({ min: 1, max: 1200, multiline: true }),
  topics: z
    .array(z.enum(CMS_FAQ_TOPICS))
    .max(CMS_FAQ_TOPICS.length)
    .refine((topics) => new Set(topics).size === topics.length, { message: 'A topic once' }),
  sort: z.int().min(0).max(32767),
  source_rule: boundedText({ min: 1, max: 120 }).nullable(),
  translation_group_id: Uuid.nullable(),
  fallback_to_en: z.boolean(),
};

export const AdminCmsFaqCreateSchema = z
  .object({
    locale: Locale,
    ...z.object(faqFields).partial().shape,
    question: faqFields.question,
    answer_md: faqFields.answer_md,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsFaqCreate');

export const AdminCmsFaqPatchSchema = z
  .object({ ...z.object(faqFields).partial().shape, reason: AdminReasonSchema })
  .strict()
  .openapi('AdminCmsFaqPatch');

export const AdminCmsFaqListQuerySchema = CursorQuerySchema.extend({
  status: z.enum(CMS_CONTENT_STATUSES).optional(),
  topic: z.enum(CMS_FAQ_TOPICS).optional(),
  locale: Locale.optional(),
});

export const AdminCmsFaqPageSchema = cursorPage(AdminCmsFaqSchema).openapi('AdminCmsFaqList');

// Press ----------------------------------------------------------------------------------------

export const AdminCmsPressSchema = z
  .object({
    id: Uuid,
    kind: z.enum(CMS_PRESS_KINDS),
    title: z.string(),
    outlet: z.string().nullable(),
    url: z.string().nullable(),
    summary: z.string().nullable(),
    body_md: z.string().nullable(),
    file_id: Uuid.nullable(),
    logo_id: Uuid.nullable(),
    logo_permission: z.boolean(),
    attachment_ids: z.array(Uuid),
    published_on: z.iso.date().nullable(),
    slug: z.string().nullable(),
    seo: z.record(z.string(), z.unknown()),
    link_status: z.int().nullable().meta({
      description:
        'The HTTP status of the last link check of a coverage item (0: no answer); rule 16 publishes it only with 2xx or 3xx.',
    }),
    link_checked_at: Instant.nullable(),
    created_by: Uuid.nullable(),
    created_at: Instant,
    ...cmsWorkflowColumns(false),
  })
  .openapi('AdminCmsPress');

const pressFields = {
  title: boundedText({ min: 1, max: 200 }),
  outlet: boundedText({ min: 1, max: 80 }).nullable(),
  url: HttpsUrl.nullable(),
  summary: boundedText({ min: 1, max: 500, multiline: true }).nullable(),
  body_md: boundedText({ min: 1, max: 20000, multiline: true }).nullable(),
  file_id: Uuid.nullable(),
  logo_id: Uuid.nullable(),
  logo_permission: z.boolean(),
  attachment_ids: z.array(Uuid).max(10),
  published_on: z.iso.date().nullable(),
  slug: ItemSlug.nullable(),
  seo: AdminCmsSeoSchema,
};

export const AdminCmsPressCreateSchema = z
  .object({
    kind: z.enum(CMS_PRESS_KINDS),
    ...z.object(pressFields).partial().shape,
    title: pressFields.title,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsPressCreate');

export const AdminCmsPressPatchSchema = z
  .object({ ...z.object(pressFields).partial().shape, reason: AdminReasonSchema })
  .strict()
  .openapi('AdminCmsPressPatch');

export const AdminCmsPressListQuerySchema = CursorQuerySchema.extend({
  status: z.enum(CMS_CONTENT_STATUSES).optional(),
  kind: z.enum(CMS_PRESS_KINDS).optional(),
});

export const AdminCmsPressPageSchema = cursorPage(AdminCmsPressSchema).openapi('AdminCmsPressList');

/** What a link check found (rule 16). */
export const CMS_LINK_CHECK_OUTCOMES = [
  'ok',
  'http_error',
  'unreachable',
  'timeout',
  'blocked_address',
  'not_https',
  'too_many_redirects',
] as const;

export const AdminCmsPressLinkCheckSchema = z
  .object({
    item: AdminCmsPressSchema,
    outcome: z.enum(CMS_LINK_CHECK_OUTCOMES).meta({
      description:
        '`ok`: 2xx or 3xx over https. `http_error`: another status. `unreachable`: no answer. `timeout`: no answer within 5 s. `blocked_address`: the host, or that of a redirect, resolves to an address that is not public. `not_https`: a redirect leaves https. `too_many_redirects`: more than 3. `ok` and `http_error` store the last status; the others store 0.',
    }),
  })
  .openapi('AdminCmsPressLinkCheck');

// Journal articles -----------------------------------------------------------------------------

/** One part of an article's body: a block kind of `CMS_JOURNAL_BODY_KINDS` and its content. */
export const AdminCmsJournalBodyPartSchema = z
  .object({
    kind: z.enum(CMS_JOURNAL_BODY_KINDS),
    content: z.record(z.string(), z.unknown()),
  })
  .strict()
  .openapi('AdminCmsJournalBodyPart');

export const AdminCmsJournalArticleSchema = z
  .object({
    id: Uuid,
    slug: z.string(),
    locale: Locale,
    title: z.string(),
    excerpt: z.string(),
    category_id: z.int(),
    tags: z.array(z.string()),
    author_id: Uuid.nullable(),
    hero_image_id: Uuid.nullable(),
    body: z.array(z.record(z.string(), z.unknown())),
    reading_time_min: z.int().nullable(),
    related_ids: z.array(Uuid),
    seo: z.record(z.string(), z.unknown()),
    medical_or_legal_review: z.boolean(),
    reviewer_id: Uuid.nullable().meta({
      description:
        'The content.review_legal approver of an article that needs a medical or legal review; set when it is approved.',
    }),
    is_featured: z.boolean(),
    created_by: Uuid.nullable(),
    created_at: Instant,
    ...cmsWorkflowColumns(true),
  })
  .openapi('AdminCmsJournalArticle');

const articleFields = {
  title: boundedText({ min: 3, max: 80 }),
  excerpt: boundedText({ min: 1, max: 160, multiline: true }),
  category_id: z.int().min(1).max(32767),
  tags: z
    .array(z.string().regex(/^[a-z0-9-]{1,40}$/))
    .max(10)
    .refine((tags) => new Set(tags).size === tags.length, { message: 'A tag once' }),
  author_id: Uuid.nullable(),
  hero_image_id: Uuid.nullable(),
  body: z.array(AdminCmsJournalBodyPartSchema).max(100),
  reading_time_min: z.int().min(1).max(120).nullable(),
  related_ids: z
    .array(Uuid)
    .max(3)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'An article once' }),
  seo: AdminCmsSeoSchema,
  medical_or_legal_review: z.boolean(),
  is_featured: z.boolean().meta({
    description:
      'One published featured article per locale: featuring one while another published article of its locale is featured, or publishing a second, is 409 `duplicate`.',
  }),
  translation_group_id: Uuid.nullable(),
  fallback_to_en: z.boolean(),
};

export const AdminCmsJournalArticleCreateSchema = z
  .object({
    slug: ItemSlug,
    locale: Locale,
    ...z.object(articleFields).partial().shape,
    title: articleFields.title,
    excerpt: articleFields.excerpt,
    category_id: articleFields.category_id,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsJournalArticleCreate');

export const AdminCmsJournalArticlePatchSchema = z
  .object({
    slug: ItemSlug.optional(),
    ...z.object(articleFields).partial().shape,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsJournalArticlePatch');

export const AdminCmsJournalArticleListQuerySchema = CursorQuerySchema.extend({
  status: z.enum(CMS_CONTENT_STATUSES).optional(),
  category_id: z.coerce.number().int().min(1).max(32767).optional(),
  locale: Locale.optional(),
});

export const AdminCmsJournalArticlePageSchema = cursorPage(AdminCmsJournalArticleSchema).openapi(
  'AdminCmsJournalArticleList',
);

// Journal categories ---------------------------------------------------------------------------

export const AdminCmsJournalCategorySchema = z
  .object({
    id: z.int(),
    slug: z.string(),
    name_key: z.string(),
    sort: z.int(),
    requires_ts_review: z.boolean().meta({
      description:
        'A safety article needs a content.review_safety approver (rule 9). Changed by migration only.',
    }),
    is_active: z.boolean(),
    etag: z.string().meta({ description: 'Send in `If-Match` to change this row.' }),
  })
  .openapi('AdminCmsJournalCategory');

export const AdminCmsJournalCategoryListSchema = z
  .object({ items: z.array(AdminCmsJournalCategorySchema) })
  .openapi('AdminCmsJournalCategoryList');

/** Sort and the active flag only: a category's name is a copy key and its review a migration. */
export const AdminCmsJournalCategoryPatchSchema = z
  .object({
    sort: z.int().min(0).max(32767).optional(),
    is_active: z.boolean().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .refine((patch) => patch.sort !== undefined || patch.is_active !== undefined, {
    message: 'Change sort or is_active',
    path: ['sort'],
  })
  .openapi('AdminCmsJournalCategoryPatch');

// Journal authors ------------------------------------------------------------------------------

export const AdminCmsAuthorSchema = z
  .object({
    id: Uuid,
    name: z.string(),
    role_key: z.string().nullable(),
    photo_id: Uuid.nullable(),
    consent_ref: z.string().nullable(),
    is_active: z.boolean(),
    created_at: Instant,
    updated_at: Instant,
    etag: z.string().meta({ description: 'Send in `If-Match` to change this row.' }),
  })
  .openapi('AdminCmsAuthor');

const authorFields = {
  name: boundedText({ min: 2, max: 80 }),
  role_key: z
    .string()
    .regex(/^[a-z0-9_.]{1,80}$/)
    .nullable(),
  photo_id: Uuid.nullable(),
  consent_ref: boundedText({ min: 1, max: 120 }).nullable(),
  is_active: z.boolean(),
};

/** A photo needs its consent reference (the CHECK [SQL]; rule 6). */
const photoConsented = (author: { photo_id?: string | null; consent_ref?: string | null }) =>
  !author.photo_id || Boolean(author.consent_ref);

export const AdminCmsAuthorCreateSchema = z
  .object({
    ...z.object(authorFields).partial().shape,
    name: authorFields.name,
    reason: AdminReasonSchema,
  })
  .strict()
  .refine(photoConsented, { message: 'A photo needs its consent_ref', path: ['consent_ref'] })
  .openapi('AdminCmsAuthorCreate');

export const AdminCmsAuthorPatchSchema = z
  .object({ ...z.object(authorFields).partial().shape, reason: AdminReasonSchema })
  .strict()
  .openapi('AdminCmsAuthorPatch');

export const AdminCmsAuthorListQuerySchema = CursorQuerySchema.extend({
  is_active: z.enum(['true', 'false']).optional(),
});

export const AdminCmsAuthorPageSchema =
  cursorPage(AdminCmsAuthorSchema).openapi('AdminCmsAuthorList');

// Stories, careers and investors (MOD-15-API-06b, P-0855; TRX-629; plan §4.1, rules 8, 12 and 17;
// coordinator rulings of 23 Dec 2026) ---------------------------------------------------------

/** `stories.consent_scopes` CHECK [SQL]: what both partners agreed may be shown. */
export const CMS_STORY_CONSENT_SCOPES = ['text', 'photos', 'first_names', 'social'] as const;

export const AdminCmsStorySchema = z
  .object({
    id: Uuid,
    slug: z.string(),
    locale: Locale,
    title: z.string(),
    body_md: z.string(),
    image_id: Uuid.nullable(),
    couple_display_names: z.string().nullable(),
    city: z.string().nullable(),
    met_year: z.int().nullable(),
    pull_quote: z.string().nullable(),
    photo_ids: z.array(Uuid),
    tags: z.array(z.string()),
    seo: z.record(z.string(), z.unknown()),
    consent_ref: z.string().nullable().meta({
      description: "The couple's signed release; set by the consent flow, never by an editor.",
    }),
    both_consented_at: Instant.nullable(),
    consent_status: z.enum(['active', 'withdrawn']),
    consented_locales: z.array(Locale).meta({
      description: 'The locales the couple agreed to; a story publishes only in one of them (Q1).',
    }),
    consent_scopes: z.array(z.enum(CMS_STORY_CONSENT_SCOPES)),
    approved_text_version: z.int().nullable().meta({
      description:
        'The text version both partners approved. An edit of the title, the body or the pull quote clears it; publishing needs it, with each partner having approved that version (Q2).',
    }),
    withdrawn_at: Instant.nullable(),
    created_by: Uuid.nullable(),
    created_at: Instant,
    ...cmsWorkflowColumns(true),
  })
  .openapi('AdminCmsStory');

const storyFields = {
  title: boundedText({ min: 3, max: 70 }),
  body_md: boundedText({ min: 1, max: 6000, multiline: true }),
  image_id: Uuid.nullable(),
  couple_display_names: boundedText({ min: 1, max: 80 }).nullable(),
  city: boundedText({ min: 1, max: 80 }).nullable(),
  met_year: z.int().min(1900).max(2100).nullable(),
  pull_quote: boundedText({ min: 1, max: 120 }).nullable(),
  photo_ids: z
    .array(Uuid)
    .max(3)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'A photo once' })
    .meta({
      description:
        'Only photos promoted for this story from its share (`POST /cms/stories/{id}/photos`); any other id is 422 on its path (`photo_not_promoted`, P-1187). Reorder or drop them here; a story being created has none.',
    }),
  tags: articleFields.tags,
  seo: AdminCmsSeoSchema,
  translation_group_id: Uuid.nullable(),
  fallback_to_en: z.boolean(),
};

export const AdminCmsStoryCreateSchema = z
  .object({
    slug: ItemSlug,
    locale: Locale,
    ...z.object(storyFields).partial().shape,
    title: storyFields.title,
    body_md: storyFields.body_md,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsStoryCreate');

export const AdminCmsStoryPatchSchema = z
  .object({
    slug: ItemSlug.optional(),
    ...z.object(storyFields).partial().shape,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsStoryPatch');

export const AdminCmsStoryListQuerySchema = CursorQuerySchema.extend({
  status: z.enum(CMS_CONTENT_STATUSES).optional(),
  city: boundedText({ min: 1, max: 80 }).optional(),
  locale: Locale.optional(),
});

export const AdminCmsStoryPageSchema = cursorPage(AdminCmsStorySchema).openapi('AdminCmsStoryList');

/** One partner's confirmation of a story, as the consent panel shows it: never an email. */
export const AdminCmsStoryConsentSchema = z
  .object({
    id: Uuid,
    partner_no: z.int(),
    first_name: z.string(),
    confirmed_at: Instant.nullable(),
    text_approved_version: z.int().nullable(),
    withdrawn_at: Instant.nullable(),
    created_at: Instant,
  })
  .openapi('AdminCmsStoryConsent');

export const AdminCmsStoryConsentListSchema = z
  .object({ items: z.array(AdminCmsStoryConsentSchema) })
  .openapi('AdminCmsStoryConsentList');

/**
 * `POST /cms/stories/{id}/photos` (P-1187, TRX-961; GAP-MOD15-39): a story share's photos promoted
 * into the story. `third_parties_checked` is the editor's attestation that the photos show no one
 * but the couple and no minor: anything but `true` is 422 (`third_parties_unchecked`).
 */
export const AdminCmsStoryPhotosPromoteSchema = z
  .object({
    upload_ids: z
      .array(Uuid)
      .min(1)
      .max(3)
      .refine((ids) => new Set(ids).size === ids.length, { message: 'An upload once' })
      .meta({ description: "The share's `story_photo` uploads (P-1179), 1 to 3." }),
    third_parties_checked: z.boolean().meta({
      description:
        'True once the editor checked that no third party and no minor is shown (GAP-MOD15-39); false is 422 `third_parties_unchecked`.',
    }),
    alt_text_key: boundedText({ min: 1, max: 120 }).meta({
      description: "The photos' alt text key (rule 6).",
    }),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsStoryPhotosPromote');

/** The story after a promotion, and the promoted items in the order of `upload_ids`. */
export const AdminCmsStoryPhotosSchema = z
  .object({ story: AdminCmsStorySchema, items: z.array(AdminCmsMediaSchema) })
  .openapi('AdminCmsStoryPhotos');

/** `DELETE /cms/stories/{id}/photos/{mediaId}` (P-1187, rule f): the reason only. */
export const AdminCmsStoryPhotoRemoveSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminCmsStoryPhotoRemove');

// Careers --------------------------------------------------------------------------------------

/** `careers_jobs` CHECKs [SQL]. */
export const CMS_JOB_EMPLOYMENT_TYPES = [
  'full_time',
  'part_time',
  'contract',
  'internship',
] as const;
export const CMS_JOB_REMOTE_POLICIES = ['onsite', 'hybrid', 'remote'] as const;
export const CMS_JOB_SALARY_PERIODS = ['year', 'month', 'hour'] as const;
export const CMS_JOB_APPLY_METHODS = ['internal_form', 'external_url'] as const;

export const AdminCmsJobSchema = z
  .object({
    id: Uuid,
    slug: z.string(),
    title: z.string(),
    team: z.string(),
    location: z.string(),
    employment_type: z.enum(CMS_JOB_EMPLOYMENT_TYPES),
    remote_policy: z.enum(CMS_JOB_REMOTE_POLICIES).nullable(),
    description_md: z.string(),
    summary: z.string().nullable(),
    responsibilities: z.array(z.string()).nullable(),
    requirements: z.array(z.string()).nullable(),
    nice_to_have: z.array(z.string()).nullable(),
    benefits: z.array(z.string()).nullable(),
    hiring_process: z.array(z.string()).nullable(),
    salary_min: z.int().nullable(),
    salary_max: z.int().nullable(),
    salary_currency: z.string().nullable(),
    salary_period: z.enum(CMS_JOB_SALARY_PERIODS).nullable(),
    city: z.string().nullable(),
    country: z.string().nullable(),
    applicant_countries: z.array(z.string()),
    apply_method: z.enum(CMS_JOB_APPLY_METHODS),
    external_url: z.string().nullable(),
    hiring_manager_email: z.string().nullable().meta({
      description: 'Internal only: never on the website.',
    }),
    apply_email: z.string().nullable(),
    closes_at: Instant.nullable().meta({
      description:
        'A job publishes only with a closing time still ahead (rule 12, Q4); scheduling needs it after `publish_at`.',
    }),
    seo: z.record(z.string(), z.unknown()),
    created_by: Uuid.nullable(),
    created_at: Instant,
    ...cmsWorkflowColumns(false),
  })
  .openapi('AdminCmsJob');

const JobList = z.array(boundedText({ min: 1, max: 300 })).max(20);

const jobFields = {
  title: boundedText({ min: 3, max: 80 }),
  team: boundedText({ min: 1, max: 80 }),
  location: boundedText({ min: 1, max: 120 }),
  employment_type: z.enum(CMS_JOB_EMPLOYMENT_TYPES),
  remote_policy: z.enum(CMS_JOB_REMOTE_POLICIES).nullable(),
  description_md: boundedText({ min: 1, max: 20000, multiline: true }),
  summary: boundedText({ min: 1, max: 200, multiline: true }).nullable(),
  responsibilities: JobList.nullable(),
  requirements: JobList.nullable(),
  nice_to_have: JobList.nullable(),
  benefits: JobList.nullable(),
  hiring_process: JobList.nullable(),
  salary_min: z.int().min(0).max(2_000_000_000).nullable(),
  salary_max: z.int().min(0).max(2_000_000_000).nullable(),
  salary_currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable(),
  salary_period: z.enum(CMS_JOB_SALARY_PERIODS).nullable(),
  city: boundedText({ min: 1, max: 80 }).nullable(),
  country: IsoCountrySchema.nullable(),
  applicant_countries: z
    .array(IsoCountrySchema)
    .max(250)
    .refine((codes) => new Set(codes).size === codes.length, { message: 'A country once' }),
  apply_method: z.enum(CMS_JOB_APPLY_METHODS),
  external_url: HttpsUrl.nullable(),
  hiring_manager_email: z.email().max(254).nullable(),
  apply_email: z.email().max(254).nullable(),
  closes_at: Instant.nullable(),
  seo: AdminCmsSeoSchema,
};

export const AdminCmsJobCreateSchema = z
  .object({
    slug: ItemSlug,
    ...z.object(jobFields).partial().shape,
    title: jobFields.title,
    team: jobFields.team,
    location: jobFields.location,
    employment_type: jobFields.employment_type,
    description_md: jobFields.description_md,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsJobCreate');

export const AdminCmsJobPatchSchema = z
  .object({
    slug: ItemSlug.optional(),
    ...z.object(jobFields).partial().shape,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsJobPatch');

export const AdminCmsJobListQuerySchema = CursorQuerySchema.extend({
  status: z.enum(CMS_CONTENT_STATUSES).optional(),
  team: boundedText({ min: 1, max: 80 }).optional(),
});

export const AdminCmsJobPageSchema = cursorPage(AdminCmsJobSchema).openapi('AdminCmsJobList');

// Investor documents ---------------------------------------------------------------------------

/** `investor_documents.kind` and `.visibility` CHECKs [SQL]. */
export const CMS_INVESTOR_KINDS = [
  'update',
  'deck',
  'report',
  'faq',
  'financials',
  'cap_table',
  'dd_pack',
] as const;
export const CMS_INVESTOR_VISIBILITIES = ['public', 'gated'] as const;

/**
 * The kinds that carry figures, published only after a finance sign-off (rule 17; coordinator
 * ruling Q5 of 23 Dec 2026).
 */
export const CMS_INVESTOR_FIGURE_KINDS = [
  'financials',
  'cap_table',
  'report',
  'deck',
  'dd_pack',
] as const;

export const AdminCmsInvestorDocumentSchema = z
  .object({
    id: Uuid,
    kind: z.enum(CMS_INVESTOR_KINDS),
    visibility: z.enum(CMS_INVESTOR_VISIBILITIES).meta({
      description:
        'A gated document has no public URL; its file and attachments must be internal-only media (rule 17, Q6).',
    }),
    title: z.string(),
    summary: z.string().nullable(),
    doc_date: z.iso.date().nullable(),
    body_md: z.string().nullable(),
    file_id: Uuid.nullable(),
    attachment_ids: z.array(Uuid),
    legal_review_ref: z.string().nullable(),
    finance_signoff_by: Uuid.nullable().meta({
      description:
        'Who signed off its figures (`content.finance_signoff`); any edit clears it. Kinds with figures publish only with it (rule 17).',
    }),
    slug: z.string().nullable(),
    seo: z.record(z.string(), z.unknown()),
    created_by: Uuid.nullable(),
    created_at: Instant,
    ...cmsWorkflowColumns(false),
  })
  .openapi('AdminCmsInvestorDocument');

const investorFields = {
  visibility: z.enum(CMS_INVESTOR_VISIBILITIES),
  title: boundedText({ min: 1, max: 200 }),
  summary: boundedText({ min: 1, max: 500, multiline: true }).nullable(),
  doc_date: z.iso.date().nullable(),
  body_md: boundedText({ min: 1, max: 20000, multiline: true }).nullable(),
  file_id: Uuid.nullable(),
  attachment_ids: z
    .array(Uuid)
    .max(10)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'An attachment once' }),
  legal_review_ref: boundedText({ min: 1, max: 120 }).nullable(),
  slug: ItemSlug.nullable(),
  seo: AdminCmsSeoSchema,
};

export const AdminCmsInvestorDocumentCreateSchema = z
  .object({
    kind: z.enum(CMS_INVESTOR_KINDS),
    ...z.object(investorFields).partial().shape,
    title: investorFields.title,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsInvestorDocumentCreate');

export const AdminCmsInvestorDocumentPatchSchema = z
  .object({ ...z.object(investorFields).partial().shape, reason: AdminReasonSchema })
  .strict()
  .openapi('AdminCmsInvestorDocumentPatch');

export const AdminCmsInvestorDocumentListQuerySchema = CursorQuerySchema.extend({
  status: z.enum(CMS_CONTENT_STATUSES).optional(),
  kind: z.enum(CMS_INVESTOR_KINDS).optional(),
});

export const AdminCmsInvestorDocumentPageSchema = cursorPage(
  AdminCmsInvestorDocumentSchema,
).openapi('AdminCmsInvestorDocumentList');
