import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { CMS_LOCALES } from './cms-settings';
import { CursorQuerySchema, cursorPage } from './pagination';

/*
 * The website's content reads and the publish runs (MOD-15-API-07, P-0856; TRX-630; TRX-021,
 * TRX-023; GAP-MOD15-02, GAP-MOD15-07, GAP-MOD15-12).
 *
 * - `GET /public/v1/content/export?locale`: the build's content for one locale, behind the
 *   read-only build token. Only live items, at their published snapshot; public fields only (the
 *   database pins them per entity, migration 0253).
 * - `POST /admin/v1/cms/preview-links` and `GET /public/v1/preview/{token}`: a signed, stateless
 *   link to one item's working copy, for `cms.preview_link_days` (7) days.
 * - `GET /admin/v1/cms/publish-runs`: the `site.publish` runs, newest first, and whether the site
 *   deployer is configured (P-0853's carried line).
 */

const Uuid = z.uuid();
const Instant = z.iso.datetime({ offset: true });
const Locale = z.enum(CMS_LOCALES);

/** The workflow tables the export and a preview read (`content_export_tables()`, 0253). */
export const CMS_EXPORT_CONTENT_TYPES = [
  'site_pages',
  'site_blocks',
  'stories',
  'careers_jobs',
  'press_items',
  'help_articles',
  'legal_documents',
  'faqs',
  'journal_articles',
] as const;
export type CmsExportContentType = (typeof CMS_EXPORT_CONTENT_TYPES)[number];

/** Everything the export carries: the content types and the reference data the pages need. */
export const CMS_EXPORT_ENTITY_TYPES = [
  ...CMS_EXPORT_CONTENT_TYPES,
  'site_settings',
  'redirects',
  'countries',
  'journal_categories',
  'journal_authors',
  'help_categories',
  'media_library',
] as const;

/** `cms_publish_runs.status` CHECK (0250). */
export const CMS_PUBLISH_RUN_STATUSES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'rolled_back',
] as const;

/** `cms_publish_runs.trigger` CHECK (0250). */
export const CMS_PUBLISH_RUN_TRIGGERS = [
  'publish',
  'unpublish',
  'schedule',
  'rebuild',
  'settings',
] as const;

export const ContentExportQuerySchema = z.object({ locale: Locale });

export const ContentExportItemSchema = z
  .object({
    entity_type: z.enum(CMS_EXPORT_ENTITY_TYPES),
    entity_id: z.string().min(1),
    /** The live snapshot's revision number; null for reference data. */
    revision: z.number().int().positive().nullable(),
    /** The entity's public fields (0253 pins them); a page carries its `sections`. */
    data: z.record(z.string(), z.unknown()),
  })
  .openapi('ContentExportItem');

export const ContentExportSchema = z
  .object({
    locale: Locale,
    generated_at: Instant,
    items: z.array(ContentExportItemSchema),
  })
  .openapi('ContentExport');

/** A preview token: a base64url payload, a dot, and its HMAC-SHA256 in lower-case hex. */
export const PREVIEW_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,400}\.[0-9a-f]{64}$/;

/**
 * Any short path segment: the token's form is checked with its signature, so a malformed token is
 * the same 404 as a wrong or expired one, never a 422 that tells them apart.
 */
export const ContentPreviewParamsSchema = z.object({
  token: z.string().min(1).max(512),
});

export const ContentPreviewSchema = z
  .object({
    entity_type: z.enum(CMS_EXPORT_CONTENT_TYPES),
    id: Uuid,
    locale: Locale,
    /** The working copy's workflow status (draft content; never archived). */
    status: z.string(),
    /** The item's public fields; a page carries its current `sections` and the `blocks` they use. */
    data: z.record(z.string(), z.unknown()),
    expires_at: Instant,
  })
  .openapi('ContentPreview');

export const AdminCmsPreviewLinkCreateSchema = z
  .object({
    reason: AdminReasonSchema,
    entity_type: z.enum(CMS_EXPORT_CONTENT_TYPES),
    id: Uuid,
    /** The locale to preview; a page's, a block's, a story's (…) own. */
    locale: Locale,
  })
  .strict()
  .openapi('AdminCmsPreviewLinkCreate');

export const AdminCmsPreviewLinkSchema = z
  .object({
    token: z.string().regex(PREVIEW_TOKEN_PATTERN),
    /** The public API path that serves the draft. */
    path: z.string().startsWith('/public/v1/preview/'),
    /**
     * Where A28 opens the preview: `<CMS_PREVIEW_ORIGIN>/preview/{token}` on the preview project
     * (TRX-1203, TRX-1217). Absent while the origin is not set.
     */
    url: z.url().optional(),
    expires_at: Instant,
  })
  .openapi('AdminCmsPreviewLink');

export const AdminCmsPublishRunListQuerySchema = CursorQuerySchema.extend({
  status: z.enum(CMS_PUBLISH_RUN_STATUSES).optional(),
});

export const AdminCmsPublishRunSchema = z
  .object({
    id: Uuid,
    entity_type: z.string(),
    entity_id: z.string(),
    version: z.number().int().positive(),
    status: z.enum(CMS_PUBLISH_RUN_STATUSES),
    trigger: z.enum(CMS_PUBLISH_RUN_TRIGGERS),
    steps: z.array(z.unknown()),
    error: z.string().nullable(),
    started_by: Uuid.nullable(),
    queued_at: Instant,
    started_at: Instant,
    finished_at: Instant.nullable(),
  })
  .openapi('AdminCmsPublishRun');

export const AdminCmsPublishRunPageSchema = cursorPage(AdminCmsPublishRunSchema)
  .extend({
    deployer: z.object({
      configured: z.boolean(),
      /** Shown above the list while runs cannot build: "The site deployer is not configured…". */
      notice: z.string().nullable(),
    }),
  })
  .openapi('AdminCmsPublishRunList');
