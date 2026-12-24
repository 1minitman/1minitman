import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import {
  CMS_LEGACY_BLOCK_KINDS,
  CMS_UNDEFINED_BLOCK_KINDS,
  CMS_WRITABLE_BLOCK_KINDS,
  isHttpsUrl,
} from './cms-blocks';
import { CMS_LOCALES } from './cms-settings';
import { CursorQuerySchema, cursorPage } from './pagination';
import { boundedText } from './text';

/*
 * The A28 pages, sections and blocks API (MOD-15-API-02, P-0571; TRX-356; plan §4.1). Every write
 * takes a reason (`content.*` requires one), an `Idempotency-Key`, and on an edit or a workflow
 * step `If-Match` with the row's `ETag` (its `version`). Block content is checked against the
 * schemas of `cms-blocks.ts` on save and again on publish. Value lists mirror the CHECKs [SQL];
 * an API test pins them to the database models.
 */

/** `content_status_t` [SQL]. */
export const CMS_CONTENT_STATUSES = [
  'draft',
  'in_review',
  'approved',
  'scheduled',
  'published',
  'archived',
] as const;

/** `site_pages.page_type` CHECK [SQL]. */
export const CMS_PAGE_TYPES = ['home', 'standard', 'landing', 'legal_wrapper', 'listing'] as const;

/** `site_pages.template` CHECK [SQL]. */
export const CMS_PAGE_TEMPLATES = [
  'landing',
  'generic',
  'legal',
  'safety',
  'careers',
  'investors',
  'press',
  'help',
  'contact',
  'how_it_works',
  'plans',
  'download',
  'offer',
  'waitlist',
  'about',
  'stories',
  'journal',
  'newsletter',
  'status',
  'campaign',
  'error',
] as const;

/** `site_pages.nav_visibility` CHECK [SQL]. */
export const CMS_NAV_VISIBILITY = ['header', 'footer', 'both', 'hidden'] as const;

/** `site_pages.default_store_behaviour` CHECK [SQL]. */
export const CMS_STORE_BEHAVIOURS = ['auto', 'app_store', 'google_play'] as const;

/** `legal_doc_kind_t` [SQL]. */
export const CMS_LEGAL_KINDS = [
  'terms',
  'privacy',
  'guidelines',
  'biometric_notice',
  'cookies',
  'accessibility',
  'offer_terms',
  'refund_policy',
] as const;

/** `site_page_sections.surface` CHECK [SQL]. */
export const CMS_SECTION_SURFACES = ['bg', 'surface', 'ink_band'] as const;

/** Every `site_blocks.kind` [SQL]: the writable ones, the undefined (GAP-MOD15-20) and the legacy. */
export const CMS_ALL_BLOCK_KINDS = [
  ...CMS_WRITABLE_BLOCK_KINDS,
  ...CMS_UNDEFINED_BLOCK_KINDS,
  ...CMS_LEGACY_BLOCK_KINDS,
] as unknown as [string, ...string[]];

/** The workflow steps a page or block takes through its own route. */
export const CMS_WORKFLOW_STEPS = [
  'submit',
  'approve',
  'return',
  'publish',
  'schedule',
  'unpublish',
  'archive',
] as const;
export type CmsWorkflowStep = (typeof CMS_WORKFLOW_STEPS)[number];

const Uuid = z.uuid();
const Instant = z.iso.datetime({ offset: true });
const Locale = z.enum(CMS_LOCALES);
/** `site_pages.slug` CHECK [SQL]: `/`, or `/`-separated segments of `a-z0-9-`. */
const PageSlug = z.string().regex(/^(\/|(\/[a-z0-9-]+)+)$/);
/** `site_blocks.key` [SQL]: unique per locale, no CHECK beyond text. */
const BlockKey = boundedText({ min: 1 });

/** The workflow columns every content row shares [SQL] (`content_workflow_tables()`). */
const WorkflowColumns = {
  status: z.enum(CMS_CONTENT_STATUSES),
  version: z.int().min(1),
  etag: z.string().meta({ description: 'Send in `If-Match` to change this row.' }),
  live_revision_id: Uuid.nullable().meta({
    description: 'The publish snapshot the website serves; a newer draft never replaces it.',
  }),
  live_version: z.string().nullable(),
  submitted_at: Instant.nullable(),
  approved_by: Uuid.nullable(),
  approved_at: Instant.nullable(),
  published_by: Uuid.nullable(),
  published_at: Instant.nullable(),
  publish_at: Instant.nullable(),
  unpublish_at: Instant.nullable(),
  archived_at: Instant.nullable(),
  review_comment: z.string().nullable(),
  translation_group_id: Uuid.nullable(),
  native_reviewed_by: Uuid.nullable(),
  native_reviewed_at: Instant.nullable(),
  fallback_to_en: z.boolean(),
  updated_by: Uuid.nullable(),
  updated_at: Instant,
};

/** The locale columns a row-per-locale table adds to the workflow ones [SQL]. */
const LOCALE_COLUMNS = [
  'translation_group_id',
  'native_reviewed_by',
  'native_reviewed_at',
  'fallback_to_en',
] as const;

/**
 * The workflow columns of a content row, for the A29 collections (MOD-15-API-06a, P-0854): with
 * the locale ones, or without them for a table that has no locale (`press_items`, GAP-MOD15-06).
 */
export const cmsWorkflowColumns = (localised: boolean) =>
  localised
    ? WorkflowColumns
    : (Object.fromEntries(
        Object.entries(WorkflowColumns).filter(
          ([key]) => !(LOCALE_COLUMNS as readonly string[]).includes(key),
        ),
      ) as Omit<typeof WorkflowColumns, (typeof LOCALE_COLUMNS)[number]>);

export const AdminCmsPageSchema = z
  .object({
    id: Uuid,
    slug: z.string(),
    locale: Locale,
    page_type: z.enum(CMS_PAGE_TYPES),
    template: z.enum(CMS_PAGE_TEMPLATES),
    parent_id: Uuid.nullable(),
    nav_visibility: z.enum(CMS_NAV_VISIBILITY),
    title: z.string(),
    seo_title: z.string().nullable(),
    seo_description: z.string().nullable(),
    og_image_id: Uuid.nullable(),
    canonical_override: z.string().nullable(),
    noindex: z.boolean(),
    breadcrumb_label: z.string().nullable(),
    legal_kind: z.enum(CMS_LEGAL_KINDS).nullable(),
    campaign_code: z.string().nullable(),
    ref_code: z.string().nullable(),
    default_store_behaviour: z.enum(CMS_STORE_BEHAVIOURS),
    expires_at: Instant.nullable(),
    created_at: Instant,
    ...WorkflowColumns,
  })
  .openapi('AdminCmsPage');

/** The page fields an editor sets ([SQL] CHECKs as limits). */
const pageFields = {
  page_type: z.enum(CMS_PAGE_TYPES),
  template: z.enum(CMS_PAGE_TEMPLATES),
  parent_id: Uuid.nullable(),
  nav_visibility: z.enum(CMS_NAV_VISIBILITY),
  title: boundedText({ min: 1 }),
  seo_title: boundedText({ min: 1, max: 70 }).nullable(),
  seo_description: boundedText({ min: 1, max: 170, multiline: true }).nullable(),
  og_image_id: Uuid.nullable(),
  canonical_override: z.string().refine(isHttpsUrl, { message: 'An https URL' }).nullable(),
  noindex: z.boolean(),
  breadcrumb_label: boundedText({ min: 1, max: 30 }).nullable(),
  legal_kind: z.enum(CMS_LEGAL_KINDS).nullable(),
  campaign_code: z
    .string()
    .regex(/^[a-z0-9-]{1,40}$/)
    .nullable(),
  ref_code: z.string().min(1).max(40).nullable(),
  default_store_behaviour: z.enum(CMS_STORE_BEHAVIOURS),
  expires_at: Instant.nullable(),
  translation_group_id: Uuid.nullable(),
  fallback_to_en: z.boolean(),
};

export const AdminCmsPageCreateSchema = z
  .object({
    slug: PageSlug,
    locale: Locale,
    ...z.object(pageFields).partial().shape,
    template: pageFields.template,
    title: pageFields.title,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsPageCreate');

export const AdminCmsPagePatchSchema = z
  .object({
    slug: PageSlug.optional(),
    ...z.object(pageFields).partial().shape,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsPagePatch');

export const AdminCmsPageListQuerySchema = CursorQuerySchema.extend({
  status: z.enum(CMS_CONTENT_STATUSES).optional(),
  template: z.enum(CMS_PAGE_TEMPLATES).optional(),
  locale: Locale.optional(),
});

/** A section's content written in place: a block kind and its content, checked like a block. */
export const AdminCmsInlineContentSchema = z
  .object({ kind: z.enum(CMS_ALL_BLOCK_KINDS), content: z.record(z.string(), z.unknown()) })
  .strict()
  .openapi('AdminCmsInlineContent');

const sectionFields = {
  block_id: Uuid.nullable(),
  inline_content: AdminCmsInlineContentSchema.nullable(),
  is_visible: z.boolean(),
  surface: z.enum(CMS_SECTION_SURFACES),
  anchor_id: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .nullable(),
  visible_locales: z.array(Locale).nullable(),
  visible_from: Instant.nullable(),
  visible_until: Instant.nullable(),
};

export const AdminCmsSectionSchema = z
  .object({ id: Uuid, position: z.int().min(0), ...sectionFields })
  .openapi('AdminCmsSection');

export const AdminCmsSectionInputSchema = z
  .object({
    ...z.object(sectionFields).partial().shape,
    surface: sectionFields.surface.default('bg'),
    is_visible: sectionFields.is_visible.default(true),
  })
  .strict()
  .refine((s) => ((s.block_id ?? null) === null) !== ((s.inline_content ?? null) === null), {
    message: 'A section has a block_id or inline_content, not both',
    path: ['block_id'],
  })
  .openapi('AdminCmsSectionInput');

export const AdminCmsSectionsPutSchema = z
  .object({ sections: z.array(AdminCmsSectionInputSchema), reason: AdminReasonSchema })
  .strict()
  .openapi('AdminCmsSectionsPut');

export const AdminCmsSectionsSchema = z
  .object({ page: AdminCmsPageSchema, sections: z.array(AdminCmsSectionSchema) })
  .openapi('AdminCmsPageSections');

export const AdminCmsBlockSchema = z
  .object({
    id: Uuid,
    key: z.string(),
    locale: Locale,
    name: z.string().nullable(),
    reusable: z.boolean(),
    kind: z.enum(CMS_ALL_BLOCK_KINDS),
    content: z.record(z.string(), z.unknown()),
    ...WorkflowColumns,
  })
  .openapi('AdminCmsBlock');

export const AdminCmsBlockCreateSchema = z
  .object({
    key: BlockKey,
    locale: Locale,
    name: boundedText({ min: 1, max: 80 }).nullable().optional(),
    reusable: z.boolean().optional(),
    kind: z.enum(CMS_ALL_BLOCK_KINDS),
    content: z.record(z.string(), z.unknown()),
    translation_group_id: Uuid.nullable().optional(),
    fallback_to_en: z.boolean().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsBlockCreate');

export const AdminCmsBlockPatchSchema = z
  .object({
    name: boundedText({ min: 1, max: 80 }).nullable().optional(),
    reusable: z.boolean().optional(),
    content: z.record(z.string(), z.unknown()).optional(),
    translation_group_id: Uuid.nullable().optional(),
    fallback_to_en: z.boolean().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsBlockPatch');

export const AdminCmsBlockListQuerySchema = CursorQuerySchema.extend({
  status: z.enum(CMS_CONTENT_STATUSES).optional(),
  kind: z.enum(CMS_ALL_BLOCK_KINDS).optional(),
  locale: Locale.optional(),
});

/** A workflow step: a reason, and for a return an optional comment to the editor. */
export const AdminCmsStepSchema = z
  .object({
    reason: AdminReasonSchema,
    comment: boundedText({ min: 1, max: 1000, multiline: true }).optional(),
  })
  .strict()
  .openapi('AdminCmsStep');

/** Scheduling names the future time the item goes live. */
export const AdminCmsScheduleSchema = z
  .object({ reason: AdminReasonSchema, publish_at: Instant })
  .strict()
  .openapi('AdminCmsSchedule');

export const AdminCmsRevisionSchema = z
  .object({
    id: Uuid,
    version: z.int().min(1),
    kind: z.enum(['save', 'submit', 'approve', 'publish', 'unpublish', 'restore']),
    status: z.enum(CMS_CONTENT_STATUSES).nullable(),
    comment: z.string().nullable(),
    created_by: Uuid.nullable(),
    created_at: Instant,
  })
  .openapi('AdminCmsRevision');

export const AdminCmsRevisionListSchema = z
  .object({ items: z.array(AdminCmsRevisionSchema) })
  .openapi('AdminCmsRevisionList');

export const AdminCmsPagePageSchema = cursorPage(AdminCmsPageSchema).openapi('AdminCmsPageList');

export const AdminCmsBlockPageSchema = cursorPage(AdminCmsBlockSchema).openapi('AdminCmsBlockList');
