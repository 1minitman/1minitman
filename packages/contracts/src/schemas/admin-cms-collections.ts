import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { CMS_CONTENT_STATUSES, cmsWorkflowColumns } from './admin-cms';
import { CMS_FAQ_TOPICS, isHttpsUrl } from './cms-blocks';
import { CMS_LOCALES } from './cms-settings';
import { CursorQuerySchema, cursorPage } from './pagination';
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

export const AdminCmsPressPageSchema = cursorPage(AdminCmsPressSchema).openapi(
  'AdminCmsPressList',
);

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

export const AdminCmsAuthorPageSchema = cursorPage(AdminCmsAuthorSchema).openapi(
  'AdminCmsAuthorList',
);
