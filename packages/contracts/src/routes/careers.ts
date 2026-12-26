import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminApplicationCvRequestSchema,
  AdminApplicationCvSchema,
  AdminApplicationListQuerySchema,
  AdminApplicationPageSchema,
  AdminApplicationPatchSchema,
  AdminApplicationSchema,
  CareerApplicationReceiptSchema,
  CareerApplicationRequestSchema,
} from '../schemas/careers';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// MOD-15-API-09 part a (P-0859; TRX-633; [WEB W30], [ADM A29]; MOD-15 rule 20): the website's job
// application, and the admin's applications: the list under `applications.read`, an edit and the CV under
// `applications.manage`.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const id = z.object({ id: z.uuid() });

const pipelineProblems = [
  'validation',
  'csrf_failed',
  'unsupported_media_type',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
  'not_found',
  'expired',
  'cooldown',
  'bad_request',
] as const satisfies readonly ProblemCode[];

/** `POST /public/v1/careers/{id}/apply`. */
export const publicCareerApplyRoute = createRoute({
  method: 'post',
  path: '/careers/{id}/apply',
  tags: ['Website'],
  summary: 'Apply for a job',
  description:
    'A job application ([WEB W30]) through the public form pipeline (`careers_apply`). The CV is a `cv` upload that must be clean: 409 `media_not_ready` (`upload_not_clean`) otherwise; in production no CV is clean until the real scanner runs (GAP-MOD14-37). A job not open (not live, or past `closes_at`) is 410 `expired` (`job_closed`); the same address applying to the same job within 30 days is 409 `duplicate` (`duplicate_recent`, MOD-15 rule 20). The applicant gets a receipt (W06) and the hiring inbox a notice (W07); no automatic rejection is ever sent. Answers the `J-n` reference only.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { params: id, body: json(CareerApplicationRequestSchema) },
  responses: {
    ...problemResponses(
      ...pipelineProblems,
      'media_not_ready',
      'duplicate',
      'rate_limited',
      'maintenance',
    ),
    202: {
      description: 'Received. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: CareerApplicationReceiptSchema } },
    },
  },
});

const common = {
  tags: ['Admin CMS'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const READ = 'applications.read';
/** Status and notes edits and the CV reveal (coordinator ruling of 24 Dec 2026). */
const MANAGE = 'applications.manage';
const WRITE_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'not_found',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

export const adminApplicationListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/careers/{id}/applications',
  summary: "A job's applications",
  description:
    'Newest first, by cursor, filtered by status. The email is masked; the CV is opened through its own route. [ADM A29]',
  [ADMIN_PERMISSION_EXTENSION]: READ,
  request: { params: id, query: AdminApplicationListQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'permission', 'validation', 'not_found'),
    200: {
      description: 'A page of applications.',
      content: { 'application/json': { schema: AdminApplicationPageSchema } },
    },
  },
});

export const adminApplicationPatchRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/cms/applications/{id}',
  summary: 'Move an application on, or note it',
  description:
    'Its status and internal notes, with a reason and `If-Match`. Nothing is sent to the applicant: no automatic rejection (MOD-15 rule 20), and the staff status email (W12) waits on GAP-MOD15-15. Audited as `cms.application.update`.',
  [ADMIN_PERMISSION_EXTENSION]: MANAGE,
  request: {
    params: id,
    headers: IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape),
    body: json(AdminApplicationPatchSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'precondition_required', 'precondition_failed'),
    200: {
      description: 'The application, with its `ETag`.',
      content: { 'application/json': { schema: AdminApplicationSchema } },
    },
  },
});

export const adminApplicationCvRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/applications/{id}/cv',
  summary: "Open an application's CV",
  description:
    "A signed, short-lived download of the CV, after a reason (MOD-15 rule 20). Only when its scan is `clean`: 409 `media_not_ready` while it is pending or the scanner is a stand-in, for an infected or refused file, and when the stored file is no longer the one scanned (its size and SHA-256 are checked before each open, P-1053). Served as an attachment (`Content-Disposition: attachment`, the file's own type), never shown in the browser. Audited as a reveal, `cms.application.cv_open`. POST, not the plan's GET, because the reason travels in the body.",
  [ADMIN_PERMISSION_EXTENSION]: MANAGE,
  request: {
    params: id,
    headers: IdempotencyHeadersSchema,
    body: json(AdminApplicationCvRequestSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'media_not_ready'),
    200: {
      description: 'The download.',
      content: { 'application/json': { schema: AdminApplicationCvSchema } },
    },
  },
});

/** The admin routes of MOD-15-API-09 part a, for the document and the surface list. */
export const ADMIN_CAREERS_ROUTES = [
  adminApplicationListRoute,
  adminApplicationPatchRoute,
  adminApplicationCvRoute,
];
