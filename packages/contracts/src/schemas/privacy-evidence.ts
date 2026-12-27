import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { MEDIA_MAX_BYTES_CEILING } from './member-media';

// Privacy request evidence (P-0759; TRX-536; GAP-MOD16-58; MOD-16 rule 28; coordinator rulings of
// 21 Dec 2026). Files an admin attaches to a privacy request, owned by the request: a signed PUT to
// the quarantine bucket, checked on complete, cleaned into `originals` by `privacy_evidence.process`,
// opened only through an audited 5-minute link.

export const PRIVACY_EVIDENCE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'application/pdf',
] as const;

/**
 * At most this many files on one request's list: the ceiling. The server enforces
 * `privacy.evidence_max` (P-1008, TRX-784), seeded at this value.
 */
export const PRIVACY_EVIDENCE_MAX_LISTED = 10;

export const PrivacyEvidenceIdParamsSchema = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
  evidenceId: z.uuid().openapi({ param: { name: 'evidenceId', in: 'path' } }),
});

/** `POST /privacy/requests/{id}/evidence/upload-url`. */
export const PrivacyEvidenceUploadRequestSchema = z
  .object({
    mime_type: z.enum(PRIVACY_EVIDENCE_MIME_TYPES),
    bytes: z.number().int().min(1).max(MEDIA_MAX_BYTES_CEILING),
    /** SHA-256 of the file, 64 lower-case hex characters; checked again on complete. */
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('PrivacyEvidenceUploadRequest');

export const PrivacyEvidenceUploadSchema = z
  .object({
    evidence_id: z.uuid(),
    /** A presigned `PUT` to the quarantine bucket. */
    url: z.url(),
    /**
     * The headers the `PUT` sends, exactly (`Content-Type`, `Content-Length` and, P-1053,
     * `If-None-Match: *` are signed: the URL only creates, a second PUT is refused with 412).
     */
    headers: z.record(z.string(), z.string()),
    expires_at: z.iso.datetime(),
  })
  .openapi('PrivacyEvidenceUpload');

export const PrivacyEvidenceStatusSchema = z.enum([
  'quarantine',
  'processing',
  'active',
  'rejected',
  'deleted',
]);

/** One file as A36 lists it: never its key, its hash or a link. */
export const PrivacyEvidenceSchema = z
  .object({
    id: z.uuid(),
    mime_type: z.enum(PRIVACY_EVIDENCE_MIME_TYPES),
    bytes: z.number().int(),
    status: PrivacyEvidenceStatusSchema,
    listed: z.boolean().openapi({ description: 'In the request’s `evidence_media_ids`.' }),
    created_at: z.iso.datetime(),
    deleted_at: z.iso.datetime().nullable(),
  })
  .strict()
  .openapi('PrivacyEvidence');

export const PrivacyEvidenceListSchema = z
  .object({ items: z.array(PrivacyEvidenceSchema) })
  .strict()
  .openapi('PrivacyEvidenceList');

/** `POST …/evidence/{evidenceId}/view`: why the file is opened (audited). */
export const PrivacyEvidenceViewRequestSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('PrivacyEvidenceViewRequest');

export const PrivacyEvidenceLinkSchema = z
  .object({ url: z.url(), expires_at: z.iso.datetime() })
  .strict()
  .openapi('PrivacyEvidenceLink');
