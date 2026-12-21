import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  PrivacyEvidenceIdParamsSchema,
  PrivacyEvidenceLinkSchema,
  PrivacyEvidenceListSchema,
  PrivacyEvidenceSchema,
  PrivacyEvidenceUploadRequestSchema,
  PrivacyEvidenceUploadSchema,
  PrivacyEvidenceViewRequestSchema,
} from '../schemas/privacy-evidence';
import { AdminPrivacyRequestIdParamsSchema } from '../schemas/privacy-exports';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Privacy request evidence (P-0759; TRX-536; GAP-MOD16-58; MOD-16 rule 28; coordinator rulings of
// 21 Dec 2026). `privacy.requests` is global only and asks for a fresh step-up; every answer is
// `no-store`. A file is opened only through the audited link, never by its key.

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const admin = {
  tags: ['Admin privacy'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  [ADMIN_PERMISSION_EXTENSION]: 'privacy.requests',
};

const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'not_found',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];

export const adminPrivacyEvidenceUploadRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/requests/{id}/evidence/upload-url',
  summary: 'Upload evidence to a privacy request (A36)',
  description:
    'A presigned `PUT` to the private quarantine bucket for one file (rule 28 evidence), within ' +
    'the `evidence` limits of `media.upload.*` (503 until they are set). Only while the request is ' +
    'open or in progress (409 `illegal_state`). Audited as `privacy.evidence.upload`, with the ' +
    'type and size only.',
  request: {
    params: AdminPrivacyRequestIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(PrivacyEvidenceUploadRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state', 'payload_too_large'),
    201: { description: 'Upload with the URL.', content: json(PrivacyEvidenceUploadSchema) },
  },
});

export const adminPrivacyEvidenceCompleteRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/requests/{id}/evidence/{evidenceId}/complete',
  summary: 'Finish an evidence upload (A36)',
  description:
    'Checks the upload (present with the declared size and type, the declared SHA-256, the ' +
    'file’s signature) and queues `privacy_evidence.process`, which stores a clean copy ' +
    '(images re-encoded, metadata stripped). A mismatch deletes the upload (409 ' +
    '`upload_mismatch`). A repeat answers the file’s state. Not audited (the upload was).',
  request: { params: PrivacyEvidenceIdParamsSchema, headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state', 'upload_mismatch'),
    200: { description: 'The file.', content: json(PrivacyEvidenceSchema) },
  },
});

export const adminPrivacyEvidenceListRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/privacy/requests/{id}/evidence',
  summary: 'A privacy request’s evidence files (A36)',
  description:
    'Every file uploaded to the request, oldest first: type, size, state and whether it is on ' +
    'the request’s list. Never a key, a hash or a link. Not audited (no file content).',
  request: { params: AdminPrivacyRequestIdParamsSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'The files.', content: json(PrivacyEvidenceListSchema) },
  },
});

export const adminPrivacyEvidenceViewRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/privacy/requests/{id}/evidence/{evidenceId}/view',
  summary: 'Open an evidence file (A36)',
  description:
    'A 5-minute link to the clean copy (Q5: `privacy.requests` holders, audited). 409 ' +
    '`media_not_ready` until the file is processed; 409 `illegal_state` once purged or rejected. ' +
    'Audited as ' +
    '`privacy.evidence.view` with the reason, every time; the audit row keeps the ids after the ' +
    'file is purged.',
  request: {
    params: PrivacyEvidenceIdParamsSchema,
    body: { content: json(PrivacyEvidenceViewRequestSchema), required: true },
  },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'media_not_ready', 'illegal_state'),
    200: { description: 'The link.', content: json(PrivacyEvidenceLinkSchema) },
  },
});
