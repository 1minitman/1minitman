import { z } from 'zod';
import {
  FACE_MATCHES,
  MEDIA_STATUSES,
  MediaSlotSchema,
  MODERATION_STATUSES,
} from './member-profile';

// MOD-04-API-04 (P-0387; TRX-204): the member's media (MOD-04 plan §4.1, §4.3 rules 6–13). The
// limits are remote config (`media.upload.*`, GAP-MOD04-10), never written here; the schema
// ceilings below are the database's.

/** The profile and prompt kinds: their limits are always set, as one entry each in the keys. */
export const PROFILE_UPLOAD_KINDS = ['photo', 'clip', 'voice_prompt'] as const;
export type ProfileUploadKind = (typeof PROFILE_UPLOAD_KINDS)[number];

/**
 * What a member may upload here: the profile and prompt kinds, and `evidence` (an ID for an age
 * check, an appeal's screenshot; P-0503, TRX-292). Evidence takes no slot and needs no biometric
 * consent; its limits are the optional `evidence` entries of the same keys (503 while not set).
 */
/**
 * The messaging kinds (P-0803, TRX-578; MOD-08 rules 3 and 4): an intro voice note and chat
 * attachments. Like evidence they take no slot and need no biometric consent; their limits are
 * their own optional entries of the same keys (503 while not set). An upload stays unprocessed,
 * and so cannot be sent, until `media.process` handles these kinds (P-0804, GAP-MOD08-25, -58).
 */
export const MESSAGING_UPLOAD_KINDS = ['voice_intro', 'chat_voice', 'chat_image'] as const;
export type MessagingUploadKind = (typeof MESSAGING_UPLOAD_KINDS)[number];

export const MEDIA_UPLOAD_KINDS = [
  ...PROFILE_UPLOAD_KINDS,
  'evidence',
  ...MESSAGING_UPLOAD_KINDS,
] as const;
export type MediaUploadKind = (typeof MEDIA_UPLOAD_KINDS)[number];

/** `media_assets.bytes <= 104857600` [SQL]. */
export const MEDIA_MAX_BYTES_CEILING = 104_857_600;

/** `POST /v1/media/upload-url`. The type and size are checked against config, not here. */
export const MediaUploadRequestSchema = z
  .object({
    kind: z.enum(MEDIA_UPLOAD_KINDS),
    /** `type/subtype`, as the upload will send it in `Content-Type`. */
    mime_type: z.string().min(3).max(127),
    bytes: z.number().int().min(1).max(MEDIA_MAX_BYTES_CEILING),
    /** SHA-256 of the file, 64 lower-case hex characters; checked again on complete. */
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    /**
     * P4 and GD4 (P-0886, TRX-661; TRX-068): the plan the member is upgrading to. Honoured for a
     * verified member below that plan, for a photo or clip: the cap is that plan's, and what lands
     * above the current cap stays hidden (`pending_upgrade`) until the plan is held, or is deleted
     * after `media.pending_upgrade_days`. Otherwise ignored, and the current cap applies.
     */
    upgrade_plan: z.enum(['premium', 'gold']).optional(),
  })
  .strict()
  .openapi('MediaUploadRequest');

export const MediaUploadSchema = z
  .object({
    media_id: z.uuid(),
    /** A presigned `PUT` to the quarantine bucket. */
    url: z.url(),
    /**
     * The headers the `PUT` sends, exactly: `Content-Type`, `Content-Length` and (P-1053)
     * `If-None-Match: *` are signed, so the URL only creates: a second PUT is refused with 412. An
     * HTTP client that sets `Content-Length` from the body itself (browsers) may leave it out.
     */
    headers: z.record(z.string(), z.string()),
    expires_at: z.iso.datetime(),
  })
  .openapi('MediaUpload');

export const MediaIdParamsSchema = z.object({ id: z.uuid() });

/** `POST /v1/media/{id}/complete`: the asset's state and its slot, if it took one. */
export const MediaAssetStateSchema = z
  .object({
    media_id: z.uuid(),
    kind: z.enum(MEDIA_UPLOAD_KINDS),
    status: z.enum(MEDIA_STATUSES),
    face_match: z.enum(FACE_MATCHES),
    moderation_status: z.enum(MODERATION_STATUSES),
    /** A photo or clip takes the next free slot of its kind; a voice prompt or evidence, none. */
    slot: MediaSlotSchema.nullable(),
  })
  .openapi('MediaAssetState');

/** Every one of the member's slots, by position (as in `GET /v1/me`). */
export const MediaSlotsSchema = z.object({ media: z.array(MediaSlotSchema) }).openapi('MediaSlots');

/** `PATCH /v1/me/media/order`: all of the member's slots, each once, in the new order. */
export const MediaOrderSchema = z
  .object({ order: z.array(z.uuid()).min(1).max(40) })
  .strict()
  .refine((body) => new Set(body.order).size === body.order.length, {
    message: 'A media id is listed twice',
    path: ['order'],
  })
  .openapi('MediaOrder');

export const MediaMainSchema = z.object({ media_id: z.uuid() }).strict().openapi('MediaMain');

export const MediaDeletedSchema = z
  .object({
    /** Until then `POST /v1/me/media/{id}/restore` brings it back (`media.delete_undo_seconds`). */
    undo_until: z.iso.datetime(),
  })
  .openapi('MediaDeleted');

export const MediaRestoredSchema = z
  .object({
    media_id: z.uuid(),
    /** The slot re-appended at the end of its kind; null for an upload that had none yet. */
    slot: MediaSlotSchema.nullable(),
  })
  .openapi('MediaRestored');

export const MediaReviewRequestedSchema = z
  .object({ case_id: z.uuid() })
  .openapi('MediaReviewRequested');

/**
 * The `media.process` job (MOD-04-WRK-01), as `POST /v1/media/{id}/complete` hands it over: the
 * payload is exactly `{ media_id }` (the worker reads the rest from `media_assets`) and the
 * pg-boss `singletonKey` is the media id, so duplicates collapse. Shared by the API and the worker.
 */
export const MEDIA_PROCESS_JOB = 'media.process' as const;
export const MediaProcessJobSchema = z.object({ media_id: z.uuid() }).strict();
export type MediaProcessJob = z.infer<typeof MediaProcessJobSchema>;
