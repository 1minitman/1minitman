import { z } from 'zod';
import { PublicFormEnvelopeSchema } from './public-forms';

// `POST /public/v1/uploads` (MOD-14-API-06, P-0562; TRX-347; MOD-14 plan §4.1 line 220, rule 20):
// a presigned PUT into quarantine for a file a website form will attach. Nothing is served or
// attached until the scan marks it clean (MOD-14-WRK-01; API-07 refuses anything else).

/**
 * The purposes this module uploads for (`web_uploads.purpose` CHECK, plan §3 line 78). P-1179
 * (TRX-953, GAP-MOD15-30): `story_photo`, a photo the story share ([WEB W27]) attaches.
 */
export const WEB_UPLOAD_PURPOSES = [
  'contact_attachment',
  'safety_evidence',
  'cv',
  'story_photo',
] as const;
export const WebUploadPurposeSchema = z.enum(WEB_UPLOAD_PURPOSES).meta({ id: 'WebUploadPurpose' });
export type WebUploadPurpose = z.infer<typeof WebUploadPurposeSchema>;

export const WebUploadRequestSchema = z
  .object({
    ...PublicFormEnvelopeSchema.shape,
    purpose: WebUploadPurposeSchema,
    mime_type: z.string().min(3).max(127).meta({
      description:
        'The file type; must be one `web_uploads.mime_types.<purpose>` lists (415 otherwise).',
    }),
    bytes: z
      .int()
      .min(1)
      .max(5_242_880)
      .meta({ description: 'The exact size; at most `web_uploads.max_bytes` (413 otherwise).' }),
  })
  .meta({ id: 'WebUploadRequest' });

export const WebUploadSchema = z
  .object({
    upload_id: z.uuid().meta({ description: 'Sent with the form as one of its `upload_ids`.' }),
    url: z.string().meta({ description: 'Accepts one PUT of exactly the declared type and size.' }),
    headers: z.record(z.string(), z.string()).meta({
      description:
        'Headers the PUT must send unchanged (the declared `Content-Type`, and `If-None-Match: *`, which makes the URL create-only: a second PUT is refused with 412, P-1053); an addition to the plan (P-0562).',
    }),
    expires_at: z.iso
      .datetime()
      .meta({ description: 'After this the URL no longer accepts the PUT.' }),
  })
  .meta({ id: 'WebUpload' });
