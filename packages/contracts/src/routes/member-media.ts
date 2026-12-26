import { createRoute } from '@hono/zod-openapi';
import {
  MediaAssetStateSchema,
  MediaDeletedSchema,
  MediaIdParamsSchema,
  MediaMainSchema,
  MediaOrderSchema,
  MediaRestoredSchema,
  MediaReviewRequestedSchema,
  MediaSlotsSchema,
  MediaUploadRequestSchema,
  MediaUploadSchema,
} from '../schemas/member-media';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems } from './member-guard';

// MOD-04-API-04 (P-0387; TRX-204; MOD-04 plan §4.1, §4.3 rules 6–13). Uploads go to the
// quarantine bucket only (rule 8); nothing here returns an object key or a download URL.

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const member = {
  tags: ['Member media'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const mediaUploadUrlRoute = createRoute({
  ...member,
  [RATE_LIMIT_POLICY_EXTENSION]: 'media.upload',
  method: 'post',
  path: '/media/upload-url',
  summary: 'Ask for an upload URL (PM1, PM2, PM8, P4, GD4)',
  description:
    'Checks, in order: the `media.upload` rate limit (429); the type against ' +
    '`media.upload.mime_types` for the kind, and one whose file signature is known (415 ' +
    '`unsupported_media_type`); in production, PDF ' +
    'evidence until it can be sanitised (422 `validation` on `mime_type`, GAP-MOD04-43); the size against ' +
    '`media.upload.max_bytes` (413 `payload_too_large`, with `limit`); for a photo or clip, the ' +
    "member's biometric consent when the newest record is a withdrawal (403 `consent_missing`, " +
    "rule 7; no record yet is allowed, P-0671); for a photo or clip, the plan's " +
    'cap, counting the slots and the uploads not yet completed (403 `entitlement` with the ' +
    '`upsell` target, rule 6). Answers a presigned `PUT` to the quarantine bucket (rule 8) that ' +
    'accepts exactly the declared `Content-Type` and `Content-Length`, the headers to send, and ' +
    'when the URL expires (`media.upload.url_ttl_seconds`). The same kind and `sha256` while that ' +
    'upload is not completed returns the same `media_id` with a fresh URL.',
  request: { body: { content: json(MediaUploadRequestSchema), required: true } },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(),
      'rate_limited',
      'unsupported_media_type',
      'payload_too_large',
      'consent_missing',
      'entitlement',
      'dependency_unavailable',
    ),
    200: { description: 'Where and how to upload.', content: json(MediaUploadSchema) },
  },
});

export const mediaCompleteRoute = createRoute({
  ...member,
  [RATE_LIMIT_POLICY_EXTENSION]: 'media.complete',
  method: 'post',
  path: '/media/{id}/complete',
  summary: 'Finish an upload',
  description:
    'The `media.complete` rate limit first (429; P-1055, TRX-831: each call reads the stored ' +
    'object whole). ' +
    "The member's own upload only (404 otherwise). The object must be in quarantine with the " +
    'declared size and type, and its SHA-256, read from the stored object, must equal the ' +
    'declared `sha256`; otherwise 409 `upload_mismatch` (with `cause` `missing`, ' +
    '`size_mismatch`, `type_mismatch` or `hash_mismatch`) and the asset stays as it was. ' +
    "Every upload must also start with its declared type's file signature (P-0518, TRX-304), " +
    'else `type_mismatch` and the object is discarded, so a renamed file is refused. Then the ' +
    'asset moves to `processing`, a photo or clip takes the next free slot of its kind (never ' +
    'the main photo), and `media.process` is queued. Completing again answers the current state.',
  request: { params: MediaIdParamsSchema },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(),
      'not_found',
      'upload_mismatch',
      'dependency_unavailable',
      'provider_error',
      'provider_timeout',
    ),
    200: { description: 'The asset and its slot.', content: json(MediaAssetStateSchema) },
  },
});

export const mediaOrderRoute = createRoute({
  ...member,
  method: 'patch',
  path: '/me/media/order',
  summary: 'Reorder photos and clips (PM1)',
  description:
    "`order` lists every one of the member's slots once (422 `validation` otherwise). Positions " +
    'are rewritten per kind in that order. While a main photo exists it must stay the first ' +
    'photo (409 `main_photo_required`, rule 11).',
  request: { body: { content: json(MediaOrderSchema), required: true } },
  responses: {
    ...problemResponses('validation', ...memberGuardProblems(), 'main_photo_required'),
    200: { description: 'The slots in their new order.', content: json(MediaSlotsSchema) },
  },
});

export const mediaMainRoute = createRoute({
  ...member,
  method: 'put',
  path: '/me/media/main',
  summary: 'Make a photo the main photo (PM2)',
  description:
    "The member's own photo, `active` and shown (409 `media_not_ready` otherwise; 404 for " +
    "another member's). It moves to slot 1 and becomes the main photo; the photo that was in " +
    'slot 1 takes its old place.',
  request: { body: { content: json(MediaMainSchema), required: true } },
  responses: {
    ...problemResponses('validation', ...memberGuardProblems(), 'not_found', 'media_not_ready'),
    200: { description: 'The slots.', content: json(MediaSlotsSchema) },
  },
});

export const mediaDeleteRoute = createRoute({
  ...member,
  method: 'delete',
  path: '/me/media/{id}',
  summary: 'Delete a photo or clip (PM2)',
  description:
    'The main photo cannot be deleted: make another photo main first (409 ' +
    '`main_photo_required`, rule 11). Sets `deleted_at` and a purge date ' +
    '`media.soft_delete_days` ahead, frees the slot and closes the positions up (rule 12). ' +
    'Answers until when it can be restored (`media.delete_undo_seconds`); deleting again answers ' +
    'the same time.',
  request: { params: MediaIdParamsSchema },
  responses: {
    ...problemResponses('validation', ...memberGuardProblems(), 'not_found', 'main_photo_required'),
    200: {
      description: 'Deleted; restorable until `undo_until`.',
      content: json(MediaDeletedSchema),
    },
  },
});

export const mediaRestoreRoute = createRoute({
  ...member,
  method: 'post',
  path: '/me/media/{id}/restore',
  summary: 'Undo a delete (PM2)',
  description:
    'Only before `undo_until` (410 `window_closed`, rule 12). The cap is checked again (403 ' +
    '`entitlement`); the slot is added back at the end of its kind. Restoring media that is not ' +
    'deleted answers its slot.',
  request: { params: MediaIdParamsSchema },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(),
      'not_found',
      'window_closed',
      'entitlement',
      // The restored media cannot take a slot (not active, or not a photo or clip any more);
      // P-0968: declared, GAP-MOD19-11.
      'media_not_ready',
    ),
    200: { description: 'Restored.', content: json(MediaRestoredSchema) },
  },
});

export const mediaReviewRequestRoute = createRoute({
  ...member,
  method: 'post',
  path: '/media/{id}/review-request',
  summary: 'Ask for a human review of a face mismatch (PM2)',
  description:
    "The member's own upload whose face match is `no_match` (409 `illegal_state`, cause " +
    '`no_face_mismatch`, otherwise). Sets the face match to `manual_review` and opens a ' +
    '`face_mismatch_review` case due in `media.review_sla_hours`. Once per asset: a second ' +
    'request is 409 `already_requested` (rule 10).',
  request: { params: MediaIdParamsSchema },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(),
      'not_found',
      'already_requested',
      'illegal_state',
    ),
    200: { description: 'The case opened.', content: json(MediaReviewRequestedSchema) },
  },
});
