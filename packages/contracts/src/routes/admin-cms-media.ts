import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminCmsMediaCompleteSchema,
  AdminCmsMediaDetailSchema,
  AdminCmsMediaListQuerySchema,
  AdminCmsMediaPageSchema,
  AdminCmsMediaPatchSchema,
  AdminCmsMediaSchema,
  AdminCmsMediaUploadRequestSchema,
  AdminCmsMediaUploadSchema,
} from '../schemas/admin-cms-media';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The A28 media library (MOD-15-API-05, P-0769; TRX-544; plan §4.1, rules 6 and 15), all under
// `content.manage`, which requires a reason. A wrong type or size is refused before anything is
// stored: 415 `unsupported_media_type`, 413 `payload_too_large` (the plan's preamble and web
// uploads; coordinator, 22 Dec 2026). SVG, font and zip are refused until `cms.media.process`
// sanitises or signature-checks them (GAP-MOD15-27). Rule 6 (alt text or decorative, a licence
// reference, consent for a real person, a release for a model licence) is 422 `validation`.

const TAG = ['Admin CMS'];
const PERMISSION = 'content.manage';
const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'validation',
  'not_found',
] as const satisfies readonly ProblemCode[];
const WRITE_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const common = { tags: TAG, security: ADMIN_SESSION_SECURITY, [RATE_LIMIT_POLICY_EXTENSION]: null };
const editHeaders = IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape);
const id = z.object({ id: z.uuid() });
const mediaContent = { 'application/json': { schema: AdminCmsMediaSchema } };

export const adminCmsMediaUploadRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/media/upload-url',
  summary: 'Upload to the media library',
  description:
    'The item’s licence and consent are declared with the upload and checked as rule 6 (422); ' +
    'then a presigned `PUT` to the private quarantine bucket, within the kind’s ' +
    '`cms.media.*` limits (415, 413; 503 until they are set). The item is `uploading` until ' +
    'complete. Audited as `cms.media.upload`.',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminCmsMediaUploadRequestSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'payload_too_large', 'unsupported_media_type'),
    201: {
      description: 'The item, with the upload URL.',
      content: { 'application/json': { schema: AdminCmsMediaUploadSchema } },
    },
  },
});

export const adminCmsMediaCompleteRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/media/{id}/complete',
  summary: 'Finish a media upload',
  description:
    'Checks the upload (present with the declared size and type, the declared SHA-256, the ' +
    'file’s signature) and makes the item `ready`, the only state a publish accepts. A mismatch ' +
    'deletes the upload and leaves the item `rejected` (409 `upload_mismatch`). A repeat answers ' +
    'the item. Audited as `cms.media.complete`.',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: {
    params: id,
    headers: IdempotencyHeadersSchema,
    body: json(AdminCmsMediaCompleteSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'upload_mismatch'),
    200: { description: 'The item.', content: mediaContent },
  },
});

export const adminCmsMediaReprocessRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/media/{id}/reprocess',
  summary: 'Queue a media item for processing again',
  description:
    'For a ready item that `cms.media.process` has not processed (it gave up after three ' +
    'attempts, or is waiting to retry): clears its attempts, error and wait, so the job takes it ' +
    'within a minute. An image or illustration publishes only once processed. 409 ' +
    '`illegal_state` for an item not ready or already processed. Audited as `cms.media.reprocess` ' +
    '(P-0857, TRX-631).',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: {
    params: id,
    headers: IdempotencyHeadersSchema,
    body: json(AdminCmsMediaCompleteSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'illegal_state'),
    200: { description: 'The item.', content: mediaContent },
  },
});

export const adminCmsMediaListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/media',
  summary: 'The media library',
  description:
    'Newest first, with how many content fields name each item; filtered by kind, licence, ' +
    'state, archived, or a licence or consent expiring before an instant.',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: { query: AdminCmsMediaListQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'The items.',
      content: { 'application/json': { schema: AdminCmsMediaPageSchema } },
    },
  },
});

export const adminCmsMediaReadRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/media/{id}',
  summary: 'A media item',
  description: 'The item, with its `ETag` and every content field that names it.',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: { params: id },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'The item and its usage.',
      content: { 'application/json': { schema: AdminCmsMediaDetailSchema } },
    },
  },
});

export const adminCmsMediaPatchRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/cms/media/{id}',
  summary: 'Change a media item',
  description:
    'Its text keys, credit, licence, consent and release references, focal point, dark variant, ' +
    'whether it is internal, its expiry, or archived. Rule 6 is checked on the item as changed ' +
    '(422). Audited as `cms.media.update`.',
  [ADMIN_PERMISSION_EXTENSION]: PERMISSION,
  request: { params: id, headers: editHeaders, body: json(AdminCmsMediaPatchSchema) },
  responses: {
    ...problemResponses(
      ...WRITE_PROBLEMS,
      'not_found',
      'precondition_required',
      'precondition_failed',
    ),
    200: { description: 'The item, with its new `ETag`.', content: mediaContent },
  },
});

/** Every A28 media library route. */
export const ADMIN_CMS_MEDIA_ROUTES = [
  adminCmsMediaUploadRoute,
  adminCmsMediaCompleteRoute,
  adminCmsMediaReprocessRoute,
  adminCmsMediaListRoute,
  adminCmsMediaReadRoute,
  adminCmsMediaPatchRoute,
];
