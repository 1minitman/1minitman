import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminMemberIdParamSchema,
  AdminRestrictionCreateSchema,
  AdminSanctionLiftSchema,
  AdminSanctionOptionsSchema,
  AdminSanctionParamSchema,
  AdminSanctionSchema,
  AdminSuspensionCreateSchema,
} from '../schemas/admin-sanctions';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1` A11 sanctions (MOD-05-API-05; plan §4.1, rules 9–12 and 15; TRX-026, TRX-214). A
// member outside the admin's scope is 404 (rule 2). `users.suspend` carries step-up
// (`requires_reauth`), which the guard checks.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'not_found',
  'illegal_state',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const base = (permission: string) => ({
  tags: ['Admin members: sanctions'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});
const answer = (description: string) => ({
  ...problemResponses(...PROBLEMS),
  200: { description, content: body(AdminSanctionSchema) },
});

export const adminRestrictionCreateRoute = createRoute({
  ...base('users.restrict'),
  method: 'post',
  path: '/members/{id}/restrictions',
  summary: 'Restrict a member',
  description:
    'Rule 9: from now the member cannot use the restricted scopes (403 `restricted`); discovery and Spotlight leave them out when listed. One live restriction per member (409 `illegal_state`). The duration is one of `safety.sanction_durations.restrict_hours`, a custom end, or none. Notifies N21. Audited `member.restriction.create`.',
  request: {
    params: AdminMemberIdParamSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminRestrictionCreateSchema),
  },
  responses: answer('The restriction.'),
});

export const adminRestrictionLiftRoute = createRoute({
  ...base('users.restrict'),
  method: 'post',
  path: '/members/{id}/restrictions/{rid}/lift',
  summary: 'Lift a restriction',
  description:
    'Rule 10: lifted now, the account status recomputed, optional credit days. Notifies N35. Audited `member.restriction.lift`.',
  request: {
    params: AdminSanctionParamSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminSanctionLiftSchema),
  },
  responses: answer('The lifted restriction.'),
});

export const adminSuspensionCreateRoute = createRoute({
  ...base('users.suspend'),
  method: 'post',
  path: '/members/{id}/suspensions',
  summary: 'Suspend a member',
  description:
    'Rule 11: for one of `safety.sanction_durations.suspend_days`, or with no end under a `permanent_*` reason. Sessions are revoked, the profile hidden and the web subscription paused (store subscriptions keep billing). Notifies N36. Audited `member.suspension.create`.',
  request: {
    params: AdminMemberIdParamSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminSuspensionCreateSchema),
  },
  responses: answer('The suspension.'),
});

export const adminSuspensionLiftRoute = createRoute({
  ...base('users.suspend'),
  method: 'post',
  path: '/members/{id}/suspensions/{rid}/lift',
  summary: 'Lift a suspension',
  description:
    'Rule 12: lifted now, the account status recomputed, the profile shown again (unless hidden for another reason), the web subscription resumed and lost paid days credited. Notifies N35. Audited `member.suspension.lift`.',
  request: {
    params: AdminSanctionParamSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminSanctionLiftSchema),
  },
  responses: answer('The lifted suspension.'),
});

export const adminSanctionOptionsRoute = createRoute({
  ...base('users.restrict'),
  method: 'get',
  path: '/members/{id}/sanction-options',
  summary: "A member's sanction options",
  description:
    'GAP-MOD05-19 (P-0695, TRX-472): for the A11 dialogs, the active sanction reasons with the actions each allows (a `minor` reason is a ban only, rule 15), the offered durations (`safety.sanction_durations`) and the ladder suggestion for this member per reason (rule 26). Open to a holder of any of `users.restrict`, `users.suspend` or `users.ban`; a member outside that scope, unknown or erased is 404 (rule 2). No personal data; not audited.',
  request: { params: AdminMemberIdParamSchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'permission', 'not_found'),
    200: { description: 'The options.', content: body(AdminSanctionOptionsSchema) },
  },
});
