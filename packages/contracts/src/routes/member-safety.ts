import { createRoute, z } from '@hono/zod-openapi';
import { CursorQuerySchema } from '../schemas/pagination';
import { ETagSchema } from '../schemas/primitives';
import {
  AbuseRulePackSchema,
  AgeCheckSchema,
  AgeCheckSubmitSchema,
  BlockCreateSchema,
  BlockedMemberPageSchema,
  BlockIdParamsSchema,
  BlockSchema,
  MyReportPageSchema,
  ReportCreatedSchema,
  ReportCreateSchema,
} from '../schemas/safety';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems, REPORT_MEMBER_STATUSES } from './member-guard';

// Trust and safety on `/v1` (MOD-09-API-01a, P-0481; MOD-09 plan §4.1, §4.3 rules 1–12;
// TRX-035, TRX-037, TRX-274). `GET /v1/me/account-status` and `POST /v1/appeals` are MOD-05's
// (MOD-05-API-07), extended by MOD-09-API-05; the report reasons are `GET /v1/options/report-reasons`.
//
// Block secrecy (rule 12): no route here lists `blocked`. A member blocked by the other person
// gets the answer a missing subject gets, `not_found`.

const json = <T>(schema: T) => ({ 'application/json': { schema } });

/** Refusals of the member guard (GAP-MOD03-62) that the catalogue words today. */
const MEMBER_GUARD = ['unauthenticated', 'session_expired', 'suspended'] as const;
const member = {
  tags: ['Member safety'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const reportCreateRoute = createRoute({
  ...member,
  [RATE_LIMIT_POLICY_EXTENSION]: 'reports.user',
  method: 'post',
  path: '/reports',
  summary: 'Report a person or content (H3)',
  description:
    'Rule 6: 20 a day (`reports.user`, 429); never oneself (422 `validation`, field code `self`). ' +
    'An unknown or inactive `reason_key` is 422 `validation` (`not_allowed`). A subject the caller ' +
    'cannot see, including one hidden by a block by the reported member, is 404 `not_found`; a ' +
    'member the caller has blocked can still be reported. Each screenshot is ' +
    "the caller's own completed `evidence` upload (404 otherwise; 409 `media_not_ready` while it is " +
    'processing). Rules 2–5: severity and due time come from the reason; a report from a chat with ' +
    '`include_messages` freezes the last `reports.evidence_message_count` (50) messages, a call ' +
    'report its time and duration only; the report creates or joins one case. Rule 7: ' +
    '`also_block` files the report with `also_blocked` and blocks the reported member in the same ' +
    'transaction. An `Idempotency-Key` makes a retry answer the first report. The reported member ' +
    'is never told, by any channel (rule 1).',
  request: {
    headers: z.object({ 'idempotency-key': z.uuid().optional() }),
    body: { content: json(ReportCreateSchema), required: true },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(REPORT_MEMBER_STATUSES),
      'not_found',
      'media_not_ready',
      'rate_limited',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    201: {
      description: 'Filed. Quote `public_ref` to support.',
      content: json(ReportCreatedSchema),
    },
  },
});

export const myReportsRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/reports',
  summary: "The caller's reports (H2, Safety centre)",
  description:
    "The caller's own reports, newest first: reference, reason, status and dates. A report never " +
    'names the member it was about here.',
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses('validation', ...memberGuardProblems(REPORT_MEMBER_STATUSES)),
    200: { description: 'One page of reports.', content: json(MyReportPageSchema) },
  },
});

export const blockCreateRoute = createRoute({
  ...member,
  method: 'post',
  path: '/blocks',
  summary: 'Block a member (H4)',
  description:
    'Instant and silent (rule 9): the pair stop seeing each other at once; the irreversible close ' +
    '(match blocked, conversation closed) runs once `undo_until` passes (TRX-004). Oneself is 422 ' +
    '`validation` (`self`); a member who does not exist to the caller is 404, the same answer ' +
    'whether or not the person exists. A pair already blocked by the caller answers the live block ' +
    '(200).',
  request: { body: { content: json(BlockCreateSchema), required: true } },
  responses: {
    ...problemResponses('validation', ...memberGuardProblems(), 'not_found'),
    200: { description: 'Already blocked: the live block.', content: json(BlockSchema) },
    201: { description: 'Blocked; Undo until `undo_until`.', content: json(BlockSchema) },
  },
});

export const blockDeleteRoute = createRoute({
  ...member,
  method: 'delete',
  path: '/blocks/{id}',
  summary: 'Undo a block, or unblock (H4, H5)',
  description:
    "The caller's own block only (404 otherwise). Before `undo_until` it is an Undo (`undo_toast`): " +
    'everything comes back and no wait is written. After it, an unblock (`blocked_list`): the pair ' +
    'can meet again in discovery after `block.rematch_hours` (rule 11). A repeat is a no-op.',
  request: { params: BlockIdParamsSchema },
  responses: {
    ...problemResponses('validation', ...memberGuardProblems(), 'not_found'),
    204: { description: 'Unblocked.' },
  },
});

export const myBlockedRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/blocked',
  summary: 'The people the caller blocked (H5)',
  description:
    "Live blocks the caller made, newest first. The hidden list is MOD-07's `GET /v1/me/hidden`.",
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses('validation', ...memberGuardProblems()),
    200: { description: 'One page of blocked members.', content: json(BlockedMemberPageSchema) },
  },
});

export const abuseRulePackRoute = createRoute({
  ...member,
  method: 'get',
  path: '/abuse-rules/pack',
  summary: 'The client abuse-rule pack',
  description:
    'Active `block_inline` keyword and regex rules, for instant feedback on nickname, bio and ' +
    'notes (GAP-MOD09-12). The server applies the same rules again; `flag`, `warn_receiver` and ' +
    '`auto_restrict` rules never appear. Answered with an `ETag` (the pack `version`); a matching ' +
    '`If-None-Match` is 304.',
  request: { headers: z.object({ 'if-none-match': ETagSchema.optional() }) },
  responses: {
    ...problemResponses(...memberGuardProblems()),
    200: {
      description: 'The pack.',
      headers: z.object({ ETag: ETagSchema }),
      content: json(AbuseRulePackSchema),
    },
    304: { description: 'Not changed since the `If-None-Match` version.' },
  },
});

export const ageCheckSubmitRoute = createRoute({
  ...member,
  method: 'post',
  path: '/me/age-check',
  summary: 'Send ID for an age check',
  description:
    "Rule 19: answers an open age-check request on the caller's account with an ID image, the " +
    "caller's own completed `evidence` upload (404 otherwise; 409 `media_not_ready` while it is " +
    'processing). No open request is 409 `illegal_state`; an ID already sent and waiting for ' +
    'review is 409 `already_requested`. The case goes back to the queue for a reviewer.',
  request: { body: { content: json(AgeCheckSubmitSchema), required: true } },
  responses: {
    ...problemResponses(
      'validation',
      ...MEMBER_GUARD,
      'not_found',
      'media_not_ready',
      'illegal_state',
      'already_requested',
    ),
    200: { description: 'Sent; the request is under review.', content: json(AgeCheckSchema) },
  },
});

/** Every route of this file (all in `DOCS_ONLY_MEMBER_ROUTES` until their handlers exist). */
export const MEMBER_SAFETY_ROUTES = [
  reportCreateRoute,
  myReportsRoute,
  blockCreateRoute,
  blockDeleteRoute,
  myBlockedRoute,
  abuseRulePackRoute,
  ageCheckSubmitRoute,
] as const;
