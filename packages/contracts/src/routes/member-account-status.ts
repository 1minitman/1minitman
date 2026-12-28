import { createRoute, z } from '@hono/zod-openapi';
import {
  AccountStandingSchema,
  AppealCreateSchema,
  AppealSchema,
} from '../schemas/member-account-status';
import { IdempotencyKeySchema } from '../schemas/headers';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems, LIVE_MEMBER_STATUSES } from './member-guard';

// MOD-05-API-07 (P-0394, TRX-209): H6 and AS1. Reachable by restricted, suspended and banned
// members (TRX-005's limited session), as well as active ones.

const common = {
  tags: ['Member account status'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const json = <T>(schema: T) => ({ 'application/json': { schema } });
export const accountStatusRoute = createRoute({
  ...common,
  method: 'get',
  path: '/me/account-status',
  summary: 'Account standing',
  description:
    'H6 and AS1: the live sanction (the most severe when several are live), the appeal of it, ' +
    'whether and until when an appeal is accepted (`appeals.window_days`), the reply promise ' +
    '(`appeals.sla_hours`), paid days credited back at the last lift, and the actions offered. ' +
    'Open to every live account status, suspended and banned included (TRX-005). `legal` lists ' +
    'the Terms, Privacy and Guidelines versions the member is asked to re-accept (MOD-16-API-01b; ' +
    'GAP-MOD16-02, -22): read-only, `blocking` once the version is in effect.',
  responses: {
    ...problemResponses(...memberGuardProblems(LIVE_MEMBER_STATUSES)),
    200: { description: 'The standing.', content: json(AccountStandingSchema) },
  },
});

export const appealCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/appeals',
  summary: 'Appeal a sanction',
  description:
    "One appeal per sanction, for the member's own sanction, within `appeals.window_days` " +
    '(rule 19). Opens an `appeal` case due within `appeals.sla_hours`. A second appeal of the same ' +
    "sanction is 409 `already_requested` with the first one's reference; an expired window is 410 " +
    "`window_closed`; another member's sanction is 404." +
    ' An `Idempotency-Key` is accepted (optional; P-1172): a repeat with the same key and body returns the first answer, so a retry after a lost answer is not refused.',
  request: {
    headers: z.object({ 'idempotency-key': IdempotencyKeySchema.optional() }),
    body: { content: json(AppealCreateSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(LIVE_MEMBER_STATUSES),
      'validation',
      'not_found',
      'already_requested',
      'window_closed',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    201: { description: 'The appeal.', content: json(AppealSchema) },
  },
});
