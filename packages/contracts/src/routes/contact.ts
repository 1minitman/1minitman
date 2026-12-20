import { createRoute } from '@hono/zod-openapi';
import {
  ContactReceiptSchema,
  ContactSubmissionRequestSchema,
  SafetyReportRequestSchema,
} from '../schemas/contact';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The website's contact form and safety report (MOD-14-API-07, P-0565; TRX-350; MOD-14 plan §4.1
// lines 218–219, rules 13–22). Both run the public form pipeline first.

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
] as const;

/** `POST /public/v1/contact`. */
export const publicContactRoute = createRoute({
  method: 'post',
  path: '/contact',
  tags: ['Website'],
  summary: 'Send the website contact form',
  description:
    'Stored, then routed in the background: `support` opens a support ticket within minutes; ' +
    'other kinds wait in the contact inbox. An acknowledgement (W04) goes to the address given. ' +
    'Uploads must be clean (409 `media_not_ready` otherwise).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: {
    body: {
      content: { 'application/json': { schema: ContactSubmissionRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(...pipelineProblems, 'media_not_ready', 'rate_limited', 'maintenance'),
    202: {
      description: 'Received. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: ContactReceiptSchema } },
    },
  },
});

/** `POST /public/v1/safety-reports`. */
export const publicSafetyReportRoute = createRoute({
  method: 'post',
  path: '/safety-reports',
  tags: ['Website'],
  summary: 'Send a safety report from the website',
  description:
    'Open during maintenance, and never refused for volume: a report over `public.forms` is ' +
    'stored and held for review. Answers the reference only (`SR-n`). Uploads still being scanned ' +
    'are kept with the report and opened only once clean.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: {
    body: {
      content: { 'application/json': { schema: SafetyReportRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(...pipelineProblems),
    202: {
      description: 'Received. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: ContactReceiptSchema } },
    },
  },
});
