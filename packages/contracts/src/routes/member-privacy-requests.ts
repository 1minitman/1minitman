import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  MemberPrivacyRequestCreateSchema,
  MemberPrivacyRequestSchema,
  MemberPrivacyRequestsSchema,
} from '../schemas/privacy-requests';
import { memberGuardProblems, PRIVACY_REQUEST_MEMBER_STATUSES } from './member-guard';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The member's own privacy requests (P-0802; MOD-16 plan §4.1 rules 21 and 22; TRX-577; closes
// GAP-MOD16-63; coordinator rulings of 21 Dec 2026). The DPO works them in A36 as any other.

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const MEMBER_GUARD = memberGuardProblems(PRIVACY_REQUEST_MEMBER_STATUSES);
const IDEMPOTENCY = [
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const member = {
  tags: ['Member privacy'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const myPrivacyRequestCreateRoute = createRoute({
  ...member,
  /** 5 a day per member (coordinator, 21 Dec 2026; migration 0233). */
  [RATE_LIMIT_POLICY_EXTENSION]: 'privacy.request',
  method: 'post',
  path: '/me/privacy-requests',
  summary: 'Ask the DPO about my data',
  description:
    'Opens a privacy request: access, rectify (with `field` `birth_date` or `other`), object, ' +
    '`restrict_processing` or `erase_account`. Active, restricted, suspended and banned members ' +
    'only; a suspended or banned member, refused AS2, asks here. The data export and LG6 keep their ' +
    'own routes. One open request per kind: another while one is open or in progress is 409 ' +
    '`privacy_request_open`. The due date is the kind’s `privacy.sla_days` key (503 while unset); ' +
    'the DPO is told in the console. Needs an `Idempotency-Key`: a resend answers the first ' +
    'result.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(MemberPrivacyRequestCreateSchema), required: true },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...MEMBER_GUARD,
      'privacy_request_open',
      'rate_limited',
      ...IDEMPOTENCY,
    ),
    201: { description: 'Opened.', content: json(MemberPrivacyRequestSchema) },
  },
});

export const myPrivacyRequestsRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/privacy-requests',
  summary: 'My privacy requests',
  description:
    'The member’s own requests from every source (the app, the web form, e-mail, the DPO), newest ' +
    'first, with their reference, kind, state and dates. Never the DPO’s notes, handler, evidence ' +
    'or reason text.',
  responses: {
    ...problemResponses(...MEMBER_GUARD),
    200: { description: 'The requests.', content: json(MemberPrivacyRequestsSchema) },
  },
});
