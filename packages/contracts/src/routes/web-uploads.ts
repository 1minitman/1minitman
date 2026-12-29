import { createRoute } from '@hono/zod-openapi';
import { WebUploadRequestSchema, WebUploadSchema } from '../schemas/web-uploads';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

/**
 * `POST /public/v1/uploads` (MOD-14-API-06, P-0562; TRX-347; plan §4.1 line 220). Runs the public
 * form pipeline of the form the file is for (`contact`, or `safety_report`, which stays open in
 * maintenance; `careers_apply` for a CV; `story_submission` for a story photo, P-1179). Answers
 * a presigned PUT into quarantine.
 */
export const publicUploadRoute = createRoute({
  method: 'post',
  path: '/uploads',
  tags: ['Website'],
  summary: 'A presigned upload into quarantine for a website form attachment',
  description:
    'The file is scanned before any form may attach it (rule 20). In production a PDF of safety ' +
    'evidence is refused (422) until the PDF sanitiser exists (GAP-MOD04-43). A story photo ' +
    '(`story_photo`, P-1179) runs the story share pipeline (`story_submission`) and is a JPEG ' +
    '(`web_uploads.mime_types.story_photo`) until images are re-encoded (DEC-036, GAP-MOD14-37).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: {
    body: { content: { 'application/json': { schema: WebUploadRequestSchema } }, required: true },
  },
  responses: {
    ...problemResponses(
      'unsupported_media_type',
      'payload_too_large',
      'validation',
      'csrf_failed',
      'rate_limited',
      'idempotency_key_required',
      'idempotency_key_reused',
      'idempotency_in_progress',
      'maintenance',
      'dependency_unavailable',
      'not_found',
      'expired',
      'cooldown',
      'bad_request',
    ),
    201: {
      description: 'The upload URL. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: WebUploadSchema } },
    },
  },
});
