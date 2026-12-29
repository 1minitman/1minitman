import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { MEDIA_MAX_BYTES_CEILING } from './member-media';
import { CursorQuerySchema, cursorPage } from './pagination';

/*
 * The A28 media library (MOD-15-API-05, P-0769; TRX-544; plan §4.1 rows :282–283, rules 6 and 15;
 * coordinator rulings of 22 Dec 2026). Staff upload by a signed `PUT` to quarantine with the
 * item's licence and consent declared up front, so rule 6 holds from the first row; complete checks
 * the file and makes the item `ready`, and only ready media publishes. Every write takes a reason
 * (`content.manage` requires one) and an `Idempotency-Key`; an edit takes `If-Match`. A member's
 * media never enters the library (rule 15): the API makes every key itself, under `cms/`. The
 * object key is never shown.
 */

/** `media_library.kind` CHECK [SQL]. */
export const CMS_MEDIA_KINDS = [
  'image',
  'illustration',
  'svg',
  'video',
  'document',
  'font',
  'zip',
] as const;

/** `media_library.licence` CHECK [SQL]. */
export const CMS_MEDIA_LICENCES = ['CC0', 'CC-BY', 'commercial', 'owned', 'model_release'] as const;

/** `media_library.status` CHECK (0237). */
export const CMS_MEDIA_STATUSES = ['uploading', 'ready', 'rejected'] as const;

/** Where a content row names a media item (the A28 grid's usage). */
export const CmsMediaUsageSchema = z
  .object({
    table: z.string().meta({ description: 'The content table, such as `site_blocks`.' }),
    id: z.uuid(),
    field: z
      .string()
      .meta({ description: 'The column, or `content` for a media key inside a block.' }),
  })
  .openapi('CmsMediaUsage');

const FocalPointSchema = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) });

const https = z.url().regex(/^https:\/\//);
const text = (max: number) => z.string().trim().min(1).max(max);

export const AdminCmsMediaSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(CMS_MEDIA_KINDS),
    mime_type: z.string(),
    bytes: z.int().min(1),
    width: z.int().nullable(),
    height: z.int().nullable(),
    alt_text_key: z.string().nullable(),
    decorative: z.boolean(),
    caption_key: z.string().nullable(),
    credit: z.string().nullable(),
    source_url: z.string().nullable(),
    licence: z.enum(CMS_MEDIA_LICENCES),
    licence_url: z.string().nullable(),
    licence_ref: z.string().nullable(),
    consent_ref: z.string().nullable(),
    model_release_ref: z.string().nullable(),
    is_real_member_or_model: z.boolean(),
    focal_point: FocalPointSchema.nullable(),
    dark_variant_id: z.uuid().nullable(),
    renditions: z.array(z.unknown()),
    internal_only: z.boolean(),
    expires_at: z.iso.datetime({ offset: true }).nullable(),
    archived_at: z.iso.datetime({ offset: true }).nullable(),
    status: z.enum(CMS_MEDIA_STATUSES),
    /** P-0857 (0255): when `cms.media.process` made the renditions or re-checked the file. */
    processed_at: z.iso.datetime({ offset: true }).nullable(),
    /** Processing attempts so far; at 3 the job gives up until the item is re-queued. */
    processing_attempts: z.int().min(0).max(3),
    /** The last failure as a short code (`object_missing`, `signature_mismatch`, ...). */
    last_error: z.string().nullable(),
    version: z.int().min(1),
    etag: z.string(),
    uploaded_by: z.uuid().nullable(),
    created_at: z.iso.datetime({ offset: true }),
    updated_at: z.iso.datetime({ offset: true }),
    usage_count: z.int().min(0).meta({ description: 'How many content fields name the item.' }),
  })
  .openapi('AdminCmsMedia');

export const AdminCmsMediaDetailSchema = AdminCmsMediaSchema.extend({
  usage: z.array(CmsMediaUsageSchema),
}).openapi('AdminCmsMediaDetail');

/** The licence, consent and display fields an editor sets (rule 6 is checked as a whole). */
const metadataFields = {
  alt_text_key: text(120).nullable(),
  decorative: z.boolean(),
  caption_key: text(120).nullable(),
  credit: text(200).nullable(),
  source_url: https.nullable(),
  licence: z.enum(CMS_MEDIA_LICENCES),
  licence_url: https.nullable(),
  licence_ref: text(200).nullable(),
  consent_ref: text(200).nullable(),
  model_release_ref: text(200).nullable(),
  is_real_member_or_model: z.boolean(),
  expires_at: z.iso.datetime({ offset: true }).nullable(),
};

/** `POST /cms/media/upload-url`. */
export const AdminCmsMediaUploadRequestSchema = z
  .object({
    kind: z.enum(CMS_MEDIA_KINDS),
    mime_type: z.string().trim().min(3).max(100),
    bytes: z.int().min(1).max(MEDIA_MAX_BYTES_CEILING),
    /** SHA-256 of the file, 64 lower-case hex characters; checked again on complete. */
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    file_name: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/)
      .meta({ description: 'Letters, digits, dot, dash and underscore; the key’s last part.' }),
    ...z.object(metadataFields).partial().shape,
    licence: metadataFields.licence,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsMediaUploadRequest');

export const AdminCmsMediaUploadSchema = z
  .object({
    media_id: z.uuid(),
    /** A presigned `PUT` to the quarantine bucket. */
    url: z.url(),
    /**
     * The headers the `PUT` sends, exactly (`Content-Type`, `Content-Length` and, P-1053,
     * `If-None-Match: *` are signed: the URL only creates, a second PUT is refused with 412).
     */
    headers: z.record(z.string(), z.string()),
    expires_at: z.iso.datetime(),
  })
  .openapi('AdminCmsMediaUpload');

export const AdminCmsMediaCompleteSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminCmsMediaComplete');

export const AdminCmsMediaPatchSchema = z
  .object({
    ...z.object(metadataFields).partial().shape,
    focal_point: FocalPointSchema.nullable().optional(),
    dark_variant_id: z.uuid().nullable().optional(),
    internal_only: z.boolean().optional(),
    archived: z.boolean().optional().meta({ description: 'Archive (true) or restore (false).' }),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsMediaPatch');

export const AdminCmsMediaListQuerySchema = CursorQuerySchema.extend({
  kind: z.enum(CMS_MEDIA_KINDS).optional(),
  licence: z.enum(CMS_MEDIA_LICENCES).optional(),
  status: z.enum(CMS_MEDIA_STATUSES).optional(),
  archived: z
    .enum(['true', 'false'])
    .optional()
    .meta({ description: 'Archived only (true), or current only (false); both when absent.' }),
  expiring_before: z.iso
    .datetime({ offset: true })
    .optional()
    .meta({ description: 'Items whose licence or consent expires before this instant.' }),
});

export const AdminCmsMediaPageSchema = cursorPage(AdminCmsMediaSchema).openapi('AdminCmsMediaList');
