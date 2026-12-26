import { createRoute, z } from '@hono/zod-openapi';
import {
  AdminDeactivateSchema,
  AdminInviteSchema,
  AdminUnlockResultSchema,
  AdminDeviceListQuerySchema,
  AdminDevicePageSchema,
  AdminDeviceRegisterSchema,
  AdminDeviceRevokeSchema,
  AdminDeviceSchema,
  AdminUpdateSchema,
  AdminUserDetailSchema,
  AdminUserListQuerySchema,
  AdminUserPageSchema,
  AdminMeSchema,
  AdminMfaFactorSchema,
  AdminPasskeyRegisterStartSchema,
  AdminPasswordSignInSchema,
  AdminRecoverySignInSchema,
  AdminSignInChallengeSchema,
  AdminPasswordSetSchema,
  AdminRecoveryCodesSchema,
  AdminTotpConfirmSchema,
  AdminTotpEnrolmentSchema,
  AdminTotpSignInSchema,
  AdminTotpStartSchema,
  AdminWebAuthnAssertionSchema,
  AdminWebAuthnAttestationSchema,
  AdminWebAuthnOptionsSchema,
  AdminOwnSessionListSchema,
  AdminOwnSessionsRevokeOthersResultSchema,
  AdminSessionTimesSchema,
  AdminStepUpResultSchema,
  AdminStepUpSchema,
  AdminLoginAttemptListQuerySchema,
  AdminLoginAttemptPageSchema,
  AdminSessionListQuerySchema,
  AdminSessionPageSchema,
  AdminSessionRevokeAllResultSchema,
  AdminSessionRevokeAllSchema,
  AdminSessionRevokeSchema,
  AdminApprovalApproveSchema,
  AdminApprovalCountQuerySchema,
  AdminApprovalCountSchema,
  AdminApprovalDetailSchema,
  AdminApprovalListQuerySchema,
  AdminApprovalPageSchema,
  AdminApprovalRejectSchema,
  AdminApprovalSchema,
  AdminPermissionListSchema,
  AdminRoleListSchema,
  AdminRoleDetailSchema,
  AdminRoleHistoryPageSchema,
  AdminRoleHistoryQuerySchema,
  AdminRoleMatrixSchema,
  AdminGrantPageSchema,
  AdminGrantListQuerySchema,
  AdminEffectivePermissionListSchema,
  AdminRoleCreateSchema,
  AdminRoleCloneSchema,
  AdminRoleUpdateSchema,
  AdminRolePermissionsSchema,
  AdminApprovalReasonSchema,
  AdminGrantCreateSchema,
  AdminGrantExtendSchema,
  AdminApprovalAcceptedSchema,
  AdminBreakGlassCloseSchema,
  AdminBreakGlassClosedSchema,
  AdminExportLinkSchema,
  AdminExportListQuerySchema,
  AdminExportPageSchema,
  AdminExportSchema,
  AdminSecurityAlertListQuerySchema,
  AdminSecurityAlertPageSchema,
  AdminSecurityAlertRespondSchema,
  AdminSecurityAlertSchema,
  AuditChainRunRequestedSchema,
  AuditChainRunRequestSchema,
  AuditChainStatusSchema,
  AuditEntryDetailSchema,
  AuditEntryPageSchema,
  AuditExportRequestSchema,
  AuditListQuerySchema,
  RoleMatrixExportRequestSchema,
} from '../schemas/admin';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import { AdminStreamEventSchema } from '../schemas/realtime';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Admin surface operations (MOD-01). Every operation needs the admin session cookie
// (`ADMIN_SESSION_SECURITY`); routes that act on data also name a permission.

/**
 * OpenAPI extension on every admin operation: the `admin_permissions.key` it requires, or `null`
 * for a session-only route. The enumeration test calls each one without it (MOD-01-API-03).
 */
export const ADMIN_PERMISSION_EXTENSION = 'x-admin-permission';

/**
 * Admin operations that run before a session exists (`METHOD /admin/v1/path`): sign-in steps and
 * invite acceptance. Every other admin operation declares the session and refuses without it.
 */
export const ADMIN_PRE_SIGN_IN_OPERATIONS: readonly string[] = [
  'POST /admin/v1/auth/password',
  'POST /admin/v1/auth/mfa/totp',
  'POST /admin/v1/auth/recovery-code',
  'POST /admin/v1/auth/mfa/webauthn/options',
  'POST /admin/v1/auth/mfa/webauthn/verify',
  'POST /admin/v1/invites/{token}/accept',
];

/** The seeded policy on every sign-in step: 10 failures per 15 min per account and IP. */
export const ADMIN_LOGIN_POLICY = 'admin.login';

/** The admin session cookie (`__Host-mm_admin`), declared as `adminSession` in the document. */
export const ADMIN_SESSION_SCHEME = 'adminSession';
export const ADMIN_SESSION_SECURITY: Record<string, string[]>[] = [{ [ADMIN_SESSION_SCHEME]: [] }];

/**
 * The refusals of the session part of the pipeline (rule 1, steps 1, 2 and 5), and 503
 * `dependency_unavailable` when the guard cannot read the session or a pipeline check: the guard
 * fails closed then, as the member guard does (P-0615, TRX-400), so every guarded admin operation
 * can answer it.
 */
export const ADMIN_SESSION_PROBLEMS = [
  'unauthenticated',
  'session_expired',
  'suspended',
  'locked',
  'password_change_required',
  'mfa_enrolment_required',
  'ip_not_allowed',
  // The trusted-device rule every guarded admin operation runs (P-0630; GAP-MOD19-11 finding C1).
  'device_required',
  'dependency_unavailable',
] as const;

export const adminMeRoute = createRoute({
  method: 'get',
  path: '/me',
  tags: ['Admin access'],
  summary: 'The signed-in admin, roles, effective permissions and environment',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  // No seeded policy names the session read; it is behind the session and the edge.
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS),
    200: {
      description: 'The signed-in admin.',
      content: { 'application/json': { schema: AdminMeSchema } },
    },
  },
});

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });

/** The sign-in refusals every step can give. */
const SIGN_IN_PROBLEMS = ['validation', 'locked', 'dependency_unavailable'] as const;

export const adminPasswordSignInRoute = createRoute({
  method: 'post',
  path: '/auth/password',
  tags: ['Admin access'],
  summary: 'Sign-in step 1: e-mail and password, then the second factor',
  description:
    'Never says whether the e-mail exists: a wrong e-mail and a wrong password give the same ' +
    'answer in the same time (rule 8). On success, a pending sign-in cookie is set for the ' +
    'second step.',
  security: [],
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: ADMIN_LOGIN_POLICY,
  request: { body: json(AdminPasswordSignInSchema) },
  responses: {
    ...problemResponses(
      ...SIGN_IN_PROBLEMS,
      'invalid_credentials',
      'suspended',
      'ip_not_allowed',
      'mfa_enrolment_required',
    ),
    200: {
      description: 'Password accepted; the factors to choose from.',
      content: { 'application/json': { schema: AdminSignInChallengeSchema } },
    },
  },
});

export const adminTotpSignInRoute = createRoute({
  method: 'post',
  path: '/auth/mfa/totp',
  tags: ['Admin access'],
  summary: 'Sign-in step 2: a code from the authenticator app',
  security: [],
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: ADMIN_LOGIN_POLICY,
  request: { body: json(AdminTotpSignInSchema) },
  responses: {
    ...problemResponses(
      ...SIGN_IN_PROBLEMS,
      'unauthenticated',
      'code_wrong',
      // A second step refuses a suspended or invited admin and a disallowed address (P-0630, C2).
      'suspended',
      'ip_not_allowed',
      'mfa_enrolment_required',
    ),
    204: { description: 'Signed in; the session cookie is set.' },
  },
});

export const adminRecoverySignInRoute = createRoute({
  method: 'post',
  path: '/auth/recovery-code',
  tags: ['Admin access'],
  summary: 'Sign-in step 2 without a factor: one recovery code',
  description:
    'The session it creates reaches only factor enrolment, sign-out and GET /me until a new ' +
    'factor is confirmed (rule 15).',
  security: [],
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: ADMIN_LOGIN_POLICY,
  request: { body: json(AdminRecoverySignInSchema) },
  responses: {
    ...problemResponses(
      ...SIGN_IN_PROBLEMS,
      'unauthenticated',
      'code_wrong',
      // A second step refuses a suspended or invited admin and a disallowed address (P-0630, C2).
      'suspended',
      'ip_not_allowed',
      'mfa_enrolment_required',
    ),
    204: { description: 'Signed in for factor enrolment; the session cookie is set.' },
  },
});

export const adminSignOutRoute = createRoute({
  method: 'post',
  path: '/auth/sign-out',
  tags: ['Admin access'],
  summary: 'Sign out: the session is revoked and the cookie cleared',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS),
    204: { description: 'Signed out.' },
  },
});

export const adminWebAuthnSignInOptionsRoute = createRoute({
  method: 'post',
  path: '/auth/mfa/webauthn/options',
  tags: ['Admin access'],
  summary: 'Sign-in step 2 with a passkey: the request options',
  description:
    "Options for the account's own passkeys, with a challenge kept for this pending sign-in. " +
    'Answers 503 when passkeys are not configured on this environment.',
  security: [],
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: ADMIN_LOGIN_POLICY,
  responses: {
    ...problemResponses(...SIGN_IN_PROBLEMS, 'unauthenticated'),
    200: {
      description: 'Pass to `startAuthentication` in the browser.',
      content: { 'application/json': { schema: AdminWebAuthnOptionsSchema } },
    },
  },
});

export const adminWebAuthnSignInVerifyRoute = createRoute({
  method: 'post',
  path: '/auth/mfa/webauthn/verify',
  tags: ['Admin access'],
  summary: 'Sign-in step 2 with a passkey: the assertion',
  description:
    'User verification is required; a signature counter that went backwards refuses and raises ' +
    'a passkey alert (rule 13).',
  security: [],
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: ADMIN_LOGIN_POLICY,
  request: { body: json(AdminWebAuthnAssertionSchema) },
  responses: {
    ...problemResponses(
      ...SIGN_IN_PROBLEMS,
      'unauthenticated',
      'code_wrong',
      // A second step refuses a suspended or invited admin and a disallowed address (P-0630, C2).
      'suspended',
      'ip_not_allowed',
      'mfa_enrolment_required',
    ),
    204: { description: 'Signed in; the session cookie is set.' },
  },
});

/**
 * The refusals of the `Idempotency-Key` itself (TRX-012). Every admin write takes the key; the
 * own-account and own-session writes since MOD-01-API-05d (GAP-MOD01-19 d).
 */
const IDEMPOTENCY_KEY_PROBLEMS = [
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const;

/** On the two writes whose answer is a secret shown once. */
const SECRET_ANSWER_NOTE =
  'The answer is shown once and is not kept for replay: the same `Idempotency-Key` sent again ' +
  'answers 409 `idempotency_key_reused` and nothing runs twice.';

export const adminPasskeyRegisterOptionsRoute = createRoute({
  method: 'post',
  path: '/me/mfa/webauthn/register/options',
  tags: ['Admin access'],
  summary: 'Add a passkey: the creation options',
  description:
    'Reachable from a session made with a recovery code (rule 15). Both steps need a factor ' +
    'verified on this session within the step-up window; a fresh sign-in counts.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminPasskeyRegisterStartSchema) },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'validation',
      'dependency_unavailable',
      'reauth_required',
      ...IDEMPOTENCY_KEY_PROBLEMS,
    ),
    200: {
      description: 'Pass to `startRegistration` in the browser.',
      content: { 'application/json': { schema: AdminWebAuthnOptionsSchema } },
    },
  },
});

export const adminPasskeyRegisterVerifyRoute = createRoute({
  method: 'post',
  path: '/me/mfa/webauthn/register/verify',
  tags: ['Admin access'],
  summary: 'Add a passkey: the attestation',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminWebAuthnAttestationSchema) },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'validation',
      'dependency_unavailable',
      'code_wrong',
      'duplicate',
      'reauth_required',
      ...IDEMPOTENCY_KEY_PROBLEMS,
    ),
    201: {
      description: 'The confirmed passkey factor.',
      content: { 'application/json': { schema: AdminMfaFactorSchema } },
    },
  },
});

/** Own-account writes: the session refusals, plus step-up and the server's dependencies. */
const OWN_ACCOUNT_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'validation',
  'reauth_required',
  'dependency_unavailable',
] as const;

export const adminInviteAcceptRoute = createRoute({
  method: 'post',
  path: '/invites/{token}/accept',
  tags: ['Admin access'],
  summary: 'Accept an invite: an enrolment session',
  description:
    'The token works once and until `admin.invite_valid_hours` after it was sent. The session ' +
    'reaches only password and factor enrolment; the account becomes active once both are done ' +
    '(rule 16). An unknown, used or expired token gets one answer.',
  security: [],
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: ADMIN_LOGIN_POLICY,
  request: { params: z.object({ token: z.string().max(128) }) },
  responses: {
    ...problemResponses(...SIGN_IN_PROBLEMS, 'ip_not_allowed', 'expired'),
    204: { description: 'The enrolment session cookie is set.' },
  },
});

export const adminPasswordSetRoute = createRoute({
  method: 'post',
  path: '/me/password',
  tags: ['Admin access'],
  summary: 'Set or change the password',
  description:
    'Rule 17. Needs a factor verified within the step-up window, except during invite enrolment.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminPasswordSetSchema) },
  responses: {
    ...problemResponses(...OWN_ACCOUNT_PROBLEMS, ...IDEMPOTENCY_KEY_PROBLEMS),
    204: { description: 'Password set.' },
  },
});

export const adminTotpStartRoute = createRoute({
  method: 'post',
  path: '/me/mfa/totp/start',
  tags: ['Admin access'],
  summary: 'Add an authenticator app: a new secret',
  description:
    SECRET_ANSWER_NOTE +
    ' The break-glass account enrols no authenticator app (409 `illegal_state`, `cause: break_glass`).',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminTotpStartSchema) },
  responses: {
    ...problemResponses(...OWN_ACCOUNT_PROBLEMS, 'illegal_state', ...IDEMPOTENCY_KEY_PROBLEMS),
    200: {
      description: 'The secret, shown once. Not stored by the client.',
      content: { 'application/json': { schema: AdminTotpEnrolmentSchema } },
    },
  },
});

export const adminTotpConfirmRoute = createRoute({
  method: 'post',
  path: '/me/mfa/totp/confirm',
  tags: ['Admin access'],
  summary: 'Add an authenticator app: confirm with a code',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminTotpConfirmSchema) },
  responses: {
    ...problemResponses(
      ...OWN_ACCOUNT_PROBLEMS,
      'not_found',
      'code_wrong',
      'illegal_state',
      ...IDEMPOTENCY_KEY_PROBLEMS,
    ),
    201: {
      description: 'The confirmed factor.',
      content: { 'application/json': { schema: AdminMfaFactorSchema } },
    },
  },
});

export const adminFactorRemoveRoute = createRoute({
  method: 'delete',
  path: '/me/mfa/{factor_id}',
  tags: ['Admin access'],
  summary: 'Remove a second factor',
  description: 'Never the last confirmed one (rule 14). Needs step-up.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: z.object({ factor_id: z.uuid() }), headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(
      ...OWN_ACCOUNT_PROBLEMS,
      'not_found',
      'last_method',
      ...IDEMPOTENCY_KEY_PROBLEMS,
    ),
    204: { description: 'Removed.' },
  },
});

export const adminRecoveryCodesRoute = createRoute({
  method: 'post',
  path: '/me/recovery-codes/regenerate',
  tags: ['Admin access'],
  summary: 'A new batch of recovery codes',
  description: `Rule 15. The previous unused codes stop working. Needs step-up. ${SECRET_ANSWER_NOTE}`,
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(...OWN_ACCOUNT_PROBLEMS, ...IDEMPOTENCY_KEY_PROBLEMS),
    200: {
      description: 'The ten codes, shown once.',
      content: { 'application/json': { schema: AdminRecoveryCodesSchema } },
    },
  },
});

// Step-up, keep-alive and own sessions (MOD-01-API-05, rules 6 and 18–20, [ADM A03]).

export const adminKeepAliveRoute = createRoute({
  method: 'post',
  path: '/auth/keep-alive',
  tags: ['Admin access'],
  summary: 'Move the idle expiry forward',
  description:
    'The only request that moves the idle expiry (rule 18). The console sends it on real user ' +
    'activity, at most once a minute; background requests never move it. The absolute end of ' +
    'the session never moves.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'dependency_unavailable'),
    200: {
      description: 'The new idle expiry and the unchanged absolute end.',
      content: { 'application/json': { schema: AdminSessionTimesSchema } },
    },
  },
});

export const adminStepUpOptionsRoute = createRoute({
  method: 'post',
  path: '/auth/step-up/webauthn/options',
  tags: ['Admin access'],
  summary: 'Step-up with a passkey: the request options',
  description: 'A challenge kept for this session. Answers 503 when passkeys are not configured.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: ADMIN_LOGIN_POLICY,
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'dependency_unavailable'),
    200: {
      description: "Options for the browser's passkey prompt.",
      content: { 'application/json': { schema: AdminWebAuthnOptionsSchema } },
    },
  },
});

export const adminStepUpRoute = createRoute({
  method: 'post',
  path: '/auth/step-up',
  tags: ['Admin access'],
  summary: "Step-up: confirm it's you with a second factor",
  description:
    'A TOTP code or a passkey; a password never satisfies step-up (rule 6). Wrong codes count ' +
    'towards admin.login like sign-in. After success, resend the refused request with the same ' +
    'Idempotency-Key.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: ADMIN_LOGIN_POLICY,
  request: { body: json(AdminStepUpSchema) },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'validation',
      'code_wrong',
      'rate_limited',
      'dependency_unavailable',
    ),
    200: {
      description: 'Step-up holds until `reauth_until`.',
      content: { 'application/json': { schema: AdminStepUpResultSchema } },
    },
  },
});

export const adminOwnSessionsRoute = createRoute({
  method: 'get',
  path: '/me/sessions',
  tags: ['Admin access'],
  summary: 'Own sessions, newest first',
  description: 'The 50 most recent sessions of the signed-in admin, live and ended.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS),
    200: {
      description: 'Own sessions.',
      content: { 'application/json': { schema: AdminOwnSessionListSchema } },
    },
  },
});

export const adminOwnSessionRevokeRoute = createRoute({
  method: 'delete',
  path: '/me/sessions/{session_id}',
  tags: ['Admin access'],
  summary: 'End one of your own sessions',
  description:
    'No step-up. Ending the current session is the same as signing out and clears the cookie. ' +
    'A session that has already ended answers 409 illegal_state.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: z.object({ session_id: z.uuid() }), headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'not_found',
      'illegal_state',
      ...IDEMPOTENCY_KEY_PROBLEMS,
      'dependency_unavailable',
    ),
    204: { description: 'Ended.' },
  },
});

export const adminOwnSessionsRevokeOthersRoute = createRoute({
  method: 'post',
  path: '/me/sessions/revoke-others',
  tags: ['Admin access'],
  summary: 'End all of your own sessions but this one',
  description:
    'TRX-113. No step-up, as for ending one of your own sessions. Every other live session of ' +
    'the signed-in admin ends, and so does a sign-in of theirs that has passed the password ' +
    'step; the session that sends the request is kept. Answers how many sessions were ended, ' +
    'which may be none.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      ...IDEMPOTENCY_KEY_PROBLEMS,
      'dependency_unavailable',
    ),
    200: {
      description: 'The number of sessions ended.',
      content: { 'application/json': { schema: AdminOwnSessionsRevokeOthersResultSchema } },
    },
  },
});

// Other admins' sessions (MOD-01-API-05b, rule 21, [ADM A03]).

/** The refusals of a permission route: the session ones, the permission and step-up. */
const PERMISSION_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;

/** Writes take an `Idempotency-Key`, so a write resent after step-up runs once (rule 6). */
const IDEMPOTENT_WRITE_PROBLEMS = [
  'validation',
  ...IDEMPOTENCY_KEY_PROBLEMS,
  'dependency_unavailable',
] as const;

export const adminSessionsListRoute = createRoute({
  method: 'get',
  path: '/admin-sessions',
  tags: ['Admin access'],
  summary: "Admins' sessions, newest first",
  description:
    'Filter by `admin_id`, by `live` and by `status` (one of the four states a row carries). ' +
    'Each row names its admin: `admin_display_name`, and `admin_email_masked`, never the ' +
    'address. Keyset pages of 25, 50 or 100.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'admins.manage',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: AdminSessionListQuerySchema },
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS, 'validation'),
    200: {
      description: 'One page of sessions.',
      content: { 'application/json': { schema: AdminSessionPageSchema } },
    },
  },
});

export const adminSessionRevokeRoute = createRoute({
  method: 'delete',
  path: '/admin-sessions/{session_id}',
  tags: ['Admin access'],
  summary: "End another admin's session",
  description:
    'Rule 21: a reason and step-up, no approval. The session is refused on its next request. ' +
    'A session that has already ended answers 409 illegal_state.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'admins.sessions.revoke',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    params: z.object({ session_id: z.uuid() }),
    headers: IdempotencyHeadersSchema,
    body: json(AdminSessionRevokeSchema),
  },
  responses: {
    ...problemResponses(
      ...PERMISSION_PROBLEMS,
      ...IDEMPOTENT_WRITE_PROBLEMS,
      'not_found',
      'illegal_state',
    ),
    204: { description: 'Ended.' },
  },
});

export const adminSessionsRevokeAllRoute = createRoute({
  method: 'post',
  path: '/admin-sessions/revoke-all',
  tags: ['Admin access'],
  summary: 'End every live session of an admin',
  description:
    'Rule 21: a reason and step-up, no approval. Your own current session is kept when the ' +
    'admin is you. Answers how many sessions were ended.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'admins.sessions.revoke',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminSessionRevokeAllSchema) },
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS, ...IDEMPOTENT_WRITE_PROBLEMS, 'not_found'),
    200: {
      description: 'The number of sessions ended.',
      content: { 'application/json': { schema: AdminSessionRevokeAllResultSchema } },
    },
  },
});

// The sign-in log (MOD-01-API-05d, [ADM A03]).

export const adminLoginAttemptsListRoute = createRoute({
  method: 'get',
  path: '/admin-login-attempts',
  tags: ['Admin access'],
  summary: 'The sign-in log, newest first',
  description:
    'Every sign-in step of every admin: password, second factor and invite. Keyset pages of ' +
    '25, 50 or 100. The id is a 64-bit number sent as text.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'audit.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: AdminLoginAttemptListQuerySchema },
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS, 'validation'),
    200: {
      description: 'One page of sign-in attempts.',
      content: { 'application/json': { schema: AdminLoginAttemptPageSchema } },
    },
  },
});

// The audit log (MOD-01-API-10, rules 39 and 40, [ADM A07]; parameters TRX-117).

export const auditListRoute = createRoute({
  method: 'get',
  path: '/audit',
  tags: ['Admin access'],
  summary: 'Search the audit log',
  description:
    'Rule 39: `from` and `to` are required and at most `admin.audit_query_max_days` (31) days ' +
    'apart, so partitions are pruned; a wider or reversed range is a 422 on `to`. `action` is a ' +
    'prefix of at least 2 characters, `q` an exact `request_id`, every other filter an exact ' +
    'match. Keyset pages of 25, 50 or 100; the id is a 64-bit number sent as text. 503 when the ' +
    'range limit cannot be read.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'audit.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: AuditListQuerySchema },
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS, 'validation', 'dependency_unavailable'),
    200: {
      description: 'One page of audit rows.',
      content: { 'application/json': { schema: AuditEntryPageSchema } },
    },
  },
});

export const auditEntryRoute = createRoute({
  method: 'get',
  path: '/audit/{created_at}/{id}',
  tags: ['Admin access'],
  summary: 'One audit row with its changes and hashes',
  description:
    'The row is addressed by its partition key and id. `chain` says where the row stands in the ' +
    'latest finished nightly verification: checked and whole, at or past its first bad row, or ' +
    "not reached (`chain_seq` above the run's `last_chain_seq`).",
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'audit.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    params: z.object({
      created_at: z.iso.datetime({ offset: true }),
      // At most the largest bigint: a longer number would fail the cast, not miss a row. Compared
      // as text, never cast: Zod runs this check even when the pattern failed, and a cast of
      // `abc` would throw (a 500, not a 422). Up to 19 digits, text order is number order.
      id: z
        .string()
        .regex(/^\d{1,19}$/)
        .refine(
          (id) => id.length < 19 || id <= '9223372036854775807',
          'Past the largest 64-bit id',
        ),
    }),
  },
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS, 'validation', 'not_found'),
    200: {
      description: 'The audit row.',
      content: { 'application/json': { schema: AuditEntryDetailSchema } },
    },
  },
});

export const auditChainStatusRoute = createRoute({
  method: 'get',
  path: '/audit/chain-status',
  tags: ['Admin access'],
  summary: 'The latest audit chain verifications',
  description:
    'The newest nightly `admin_audit_chain_runs` row by start time (`run_by` null), running or ' +
    'finished, and apart from it the newest range check (`run_by` set; TRX-181). A clean range ' +
    'check never replaces a broken or failed nightly run.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'audit.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS),
    200: {
      description: 'The latest nightly run and the latest range check, each null before the first.',
      content: { 'application/json': { schema: AuditChainStatusSchema } },
    },
  },
});

export const auditExportRoute = createRoute({
  method: 'post',
  path: '/audit/exports',
  tags: ['Admin access'],
  summary: 'Ask for an audit export',
  description:
    'Rule 40: a reason and step-up; at most one year, CSV or JSONL. The export is queued for ' +
    '`exports.admin.build`; the file always carries `chain_seq`, `prev_hash` and `row_hash`. ' +
    'Writes `audit.export`.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'audit.export',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AuditExportRequestSchema) },
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS, ...IDEMPOTENT_WRITE_PROBLEMS),
    202: {
      description: 'The queued export.',
      content: { 'application/json': { schema: AdminExportSchema } },
    },
  },
});

// "Verify range now" (GAP-MOD01-39, TRX-181).

export const auditChainRunRequestRoute = createRoute({
  method: 'post',
  path: '/audit/chain-runs',
  tags: ['Admin access'],
  summary: 'Check a range of the audit chain now',
  description:
    '[ADM A07] "Verify range now": up to 7 days, `to` not in the future. Files a run of ' +
    '`audit.verify_chain` for the worker, which checks that range only and stores the run with ' +
    '`run_by` and the range; it shows as `range_run` in `GET /audit/chain-status`. One request ' +
    'waits at a time (409 `duplicate`). The only way to file this job. Writes ' +
    '`audit.chain.verify_request`.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'audit.verify_chain',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AuditChainRunRequestSchema) },
  responses: {
    ...problemResponses(
      ...PERMISSION_PROBLEMS,
      ...IDEMPOTENT_WRITE_PROBLEMS,
      'duplicate',
      'illegal_state',
    ),
    202: {
      description: 'The request is filed.',
      content: { 'application/json': { schema: AuditChainRunRequestedSchema } },
    },
  },
});

export const roleMatrixExportRoute = createRoute({
  method: 'post',
  path: '/matrix/exports',
  tags: ['Admin access'],
  summary: 'Ask for a permission matrix export',
  description:
    '[ADM A05] "Export CSV" (GAP-MOD01-42, TRX-184): a reason and step-up under `audit.export`. ' +
    'Queues a CSV of every permission against every live role for `exports.admin.build` ' +
    '(module `A05`, kind `role_matrix`); a granted cell holds the allowed scope kinds. Writes ' +
    '`role.matrix.export` (GAP-MOD01-57).',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'audit.export',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(RoleMatrixExportRequestSchema) },
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS, ...IDEMPOTENT_WRITE_PROBLEMS),
    202: {
      description: 'The queued export.',
      content: { 'application/json': { schema: AdminExportSchema } },
    },
  },
});

// Console exports (GAP-MOD01-05 (d), rule 40, TRX-118): the caller's own files.

const ExportIdParamsSchema = z.object({ id: z.uuid() });

export const adminExportListRoute = createRoute({
  method: 'get',
  path: '/exports',
  tags: ['Admin access'],
  summary: 'My exports',
  description:
    "The caller's own exports, newest first, in every state. Another admin's exports are never " +
    'listed.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: AdminExportListQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'validation'),
    200: {
      description: 'One page of exports.',
      content: { 'application/json': { schema: AdminExportPageSchema } },
    },
  },
});

export const adminExportRoute = createRoute({
  method: 'get',
  path: '/exports/{id}',
  tags: ['Admin access'],
  summary: 'One of my exports',
  description: "Another admin's export answers `not_found`.",
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: ExportIdParamsSchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'validation', 'not_found'),
    200: {
      description: 'The export.',
      content: { 'application/json': { schema: AdminExportSchema } },
    },
  },
});

export const adminExportDownloadLinkRoute = createRoute({
  method: 'post',
  path: '/exports/{id}/download-link',
  tags: ['Admin access'],
  summary: 'A download link for one of my exports',
  description:
    'Requester only, and only while the caller still holds the permission the export was made ' +
    'under (`permission_key`, step-up when that permission requires it; for an audit export ' +
    '`audit.export`). A holder below global scope gets the link only while the export is inside ' +
    'their scopes (a members export: every member in it); outside them, `not_found`, as for no ' +
    'export. The link lives `admin.export_link_ttl_minutes` (5 to 60) and never past the file ' +
    '(`expires_at`). Not ready yet: `illegal_state`; past its life: `expired`. Counts the ' +
    'download and writes `<module>.export.download` (`audit.export.download`). No ' +
    '`Idempotency-Key`: each call signs a new link, so a signed URL is never kept for a replay; ' +
    'answered with `Cache-Control: no-store`.',
  security: ADMIN_SESSION_SECURITY,
  // The permission is the export's own, checked per export.
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  // P-1043 (TRX-819): no Idempotency-Key, as for the PII reveal.
  request: { params: ExportIdParamsSchema },
  responses: {
    ...problemResponses(
      ...PERMISSION_PROBLEMS,
      'validation',
      'dependency_unavailable',
      'not_found',
      'illegal_state',
      'expired',
    ),
    200: {
      description: 'The signed link.',
      // P-1043 (TRX-819): never kept by a cache.
      headers: z.object({ 'Cache-Control': z.literal('no-store') }),
      content: { 'application/json': { schema: AdminExportLinkSchema } },
    },
  },
});

// The admin event stream (MOD-01-API-05c, [ADM §1.6]).

export const adminStreamRoute = createRoute({
  method: 'get',
  path: '/stream',
  tags: ['Admin access'],
  summary: 'Server-sent events for this tab',
  description:
    "One `text/event-stream` per console tab. Each event's SSE `event` field is its type and its " +
    '`data` field is an `AdminStreamEvent` as JSON; a comment every 25 s keeps the connection ' +
    'open. Events are filtered on the server by the session, the permission and the scope. ' +
    '`session.revoked` reaches only a tab whose own session was ended (sign-out, revoke, a ' +
    'password change or factor removal), and the stream closes after it; a session that ends by ' +
    'time is not announced (the next request answers `session_expired`). While the stream is down ' +
    '(503 or a dropped connection) the console polls every 30 s.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'dependency_unavailable'),
    200: {
      description: 'The event stream; each `data` line is one event.',
      content: { 'text/event-stream': { schema: AdminStreamEventSchema } },
    },
  },
});

// Approvals (MOD-01-API-06, [ADM A06]; rules 32–36). The request itself is made by each
// approval-gated route, which answers 202 with `AdminApprovalAccepted` (rule 7).

const approvalParams = z.object({ approval_id: z.uuid() });

export const adminApprovalsListRoute = createRoute({
  method: 'get',
  path: '/approvals',
  tags: ['Admin approvals'],
  summary: 'Approval requests',
  description:
    '`tab=waiting`: pending requests you could decide; `tab=mine` (default): your requests; ' +
    '`tab=all`: every request, with `approvals.read`. Filter by `status`, `permission_key`, ' +
    '`requester_id`, `target_type`, and `from` / `to` on the request time. Sort ' +
    '`requested_at:desc` (default), `requested_at:asc`, `expires_at:asc` or `expires_at:desc`. ' +
    'Keyset pages of 25, 50 or 100.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: AdminApprovalListQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'permission', 'validation'),
    200: {
      description: 'One page of requests.',
      content: { 'application/json': { schema: AdminApprovalPageSchema } },
    },
  },
});

export const adminApprovalsCountRoute = createRoute({
  method: 'get',
  path: '/approvals/count',
  tags: ['Admin approvals'],
  summary: 'How many requests wait for you',
  description:
    '`tab=waiting`: the pending requests you could decide, the same set as the waiting list ' +
    '(GAP-MOD01-48). For the navigation and top-bar badges.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: AdminApprovalCountQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'validation'),
    200: {
      description: 'The count.',
      content: { 'application/json': { schema: AdminApprovalCountSchema } },
    },
  },
});

export const adminApprovalRoute = createRoute({
  method: 'get',
  path: '/approvals/{approval_id}',
  tags: ['Admin approvals'],
  summary: 'One approval request, with the target now and its audit rows',
  description:
    'Shown to the requester, to an admin who may decide it, and to holders of ' +
    '`approvals.read`; anyone else gets 404. `can_decide` says whether you may approve it ' +
    'now, and `refusal` why not (GAP-MOD01-44).',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: approvalParams },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'not_found'),
    200: {
      description: 'The request.',
      content: { 'application/json': { schema: AdminApprovalDetailSchema } },
    },
  },
});

export const adminApprovalApproveRoute = createRoute({
  method: 'post',
  path: '/approvals/{approval_id}/approve',
  tags: ['Admin approvals'],
  summary: 'Approve a request and execute it once',
  description:
    "Needs `approvals.decide` (step-up) and the request's own permission in the target's " +
    'scope; never the requester (403 `approval_self`), and only the named approver when there ' +
    'is one. The target must still be as the request saw it (409 `approval_target_changed`). ' +
    'The change runs in the transaction that records it. If the change fails at a provider, ' +
    "the request becomes `failed` and the answer is the provider's problem; approving a " +
    '`failed` request retries it.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'approvals.decide',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    params: approvalParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminApprovalApproveSchema),
  },
  responses: {
    ...problemResponses(
      ...PERMISSION_PROBLEMS,
      ...IDEMPOTENT_WRITE_PROBLEMS,
      'not_found',
      'approval_self',
      'not_pending',
      'approval_target_changed',
      'provider_error',
    ),
    200: {
      description: 'Executed.',
      content: { 'application/json': { schema: AdminApprovalSchema } },
    },
  },
});

export const adminApprovalRejectRoute = createRoute({
  method: 'post',
  path: '/approvals/{approval_id}/reject',
  tags: ['Admin approvals'],
  summary: 'Reject a pending request',
  description: 'The same gate as approve; a note of 5–2,000 characters.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'approvals.decide',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    params: approvalParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminApprovalRejectSchema),
  },
  responses: {
    ...problemResponses(
      ...PERMISSION_PROBLEMS,
      ...IDEMPOTENT_WRITE_PROBLEMS,
      'not_found',
      'approval_self',
      'not_pending',
    ),
    200: {
      description: 'Rejected.',
      content: { 'application/json': { schema: AdminApprovalSchema } },
    },
  },
});

export const adminApprovalCancelRoute = createRoute({
  method: 'post',
  path: '/approvals/{approval_id}/cancel',
  tags: ['Admin approvals'],
  summary: 'Withdraw your own pending request',
  description: 'Only the requester, while the request is pending; anyone else gets 404.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: approvalParams, headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      ...IDEMPOTENT_WRITE_PROBLEMS,
      'not_found',
      'not_pending',
    ),
    200: {
      description: 'Cancelled.',
      content: { 'application/json': { schema: AdminApprovalSchema } },
    },
  },
});

// Sign-in alerts (MOD-01-API-09 (a), rules 22 and 23, [ADM A03], TRX-121).

export const adminSecurityAlertsListRoute = createRoute({
  method: 'get',
  path: '/security-alerts',
  tags: ['Admin access'],
  summary: 'Sign-in alerts, newest first',
  description:
    "Your own alerts; every admin's with `admins.manage`, which also filters by `admin_id`. " +
    "Without it, another admin's id gives an empty page. Filters `status` and `rule`. Keyset " +
    'pages of 25, 50 or 100.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: AdminSecurityAlertListQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'validation'),
    200: {
      description: 'One page of alerts.',
      content: { 'application/json': { schema: AdminSecurityAlertPageSchema } },
    },
  },
});

export const adminSecurityAlertRespondRoute = createRoute({
  method: 'post',
  path: '/security-alerts/{alert_id}/respond',
  tags: ['Admin access'],
  summary: 'Answer an alert: expected, or "This wasn\'t me"',
  description:
    'Rule 23. The admin the alert is about may answer it as it is. Anyone else needs ' +
    '`admins.manage` with step-up and a reason (kept in the audit row), for either answer. An ' +
    'alert you may not see is 404. `not_me` locks ' +
    'the account for `admin.security_alert_lock_hours` at once (no approval), requires a new ' +
    'password, ends every session of the admin, the one that answers included (the cookie is ' +
    'cleared then), and opens a security incident. A `spray` alert names no admin, so `not_me` ' +
    'on it, like any answer to an answered alert, is 409 `illegal_state`.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    params: z.object({ alert_id: z.uuid() }),
    headers: IdempotencyHeadersSchema,
    body: json(AdminSecurityAlertRespondSchema),
  },
  responses: {
    ...problemResponses(
      ...PERMISSION_PROBLEMS,
      ...IDEMPOTENT_WRITE_PROBLEMS,
      'not_found',
      'illegal_state',
    ),
    200: {
      description: 'The alert as answered.',
      content: { 'application/json': { schema: AdminSecurityAlertSchema } },
    },
  },
});

// Roles, permissions and grants (MOD-01-API-07, [ADM A05]; rules 25–31).

const roleParams = z.object({ role_id: z.uuid() });
const grantParams = z.object({ grant_id: z.uuid() });

const readResponses = <T extends z.ZodType>(summary: string, schema: T) => ({
  ...problemResponses(...PERMISSION_PROBLEMS, 'validation', 'not_found'),
  200: { description: summary, content: { 'application/json': { schema } } },
});

const readBase = {
  method: 'get' as const,
  tags: ['Admin roles'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'roles.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminPermissionsListRoute = createRoute({
  ...readBase,
  path: '/permissions',
  summary: 'The permission catalogue, with flags, scopes and dependencies',
  responses: readResponses('The catalogue.', AdminPermissionListSchema),
});

export const adminRolesListRoute = createRoute({
  ...readBase,
  path: '/roles',
  summary: 'Every role, with permission and holder counts',
  responses: readResponses('The roles.', AdminRoleListSchema),
});

export const adminRoleRoute = createRoute({
  ...readBase,
  path: '/roles/{role_id}',
  summary: 'One role and its permissions',
  request: { params: roleParams },
  responses: readResponses('The role.', AdminRoleDetailSchema),
});

export const adminRoleHistoryRoute = createRoute({
  ...readBase,
  path: '/roles/{role_id}/history',
  summary: "The role's audit rows, newest first",
  description:
    "The role's own changes, its grants' revokes and extensions, and the grants that gave it " +
    '(TRX-183). `sort=created_at:desc` (default) or `created_at:asc`; keyset pages of 25, 50 or ' +
    '100. No session, IP or user agent: the full row is `GET /audit/{created_at}/{id}` under ' +
    '`audit.read`.',
  request: { params: roleParams, query: AdminRoleHistoryQuerySchema },
  responses: readResponses('One page of audit rows.', AdminRoleHistoryPageSchema),
});

export const adminRoleMatrixRoute = createRoute({
  ...readBase,
  path: '/matrix',
  summary: 'Every role against every permission',
  responses: readResponses('The matrix.', AdminRoleMatrixSchema),
});

export const adminGrantsListRoute = createRoute({
  ...readBase,
  path: '/grants',
  summary: 'Role grants, newest first',
  description: 'Filter by `admin_id`, `role_id` and `status`. Keyset pages of 25, 50 or 100.',
  request: { query: AdminGrantListQuerySchema },
  responses: readResponses('One page of grants.', AdminGrantPageSchema),
});

export const adminEffectivePermissionsRoute = createRoute({
  ...readBase,
  path: '/admins/{admin_id}/effective-permissions',
  summary: "An admin's effective permissions now, with scope and the role that gives each",
  request: { params: z.object({ admin_id: z.uuid() }) },
  responses: readResponses(
    'The rows of `v_admin_effective_permissions`.',
    AdminEffectivePermissionListSchema,
  ),
});

const requestResponses = {
  ...problemResponses(
    ...PERMISSION_PROBLEMS,
    ...IDEMPOTENT_WRITE_PROBLEMS,
    'not_found',
    'illegal_state',
    'duplicate',
  ),
  202: {
    description: 'Sent for approval; nothing has changed yet.',
    content: { 'application/json': { schema: AdminApprovalAcceptedSchema } },
  },
};

/** An A05 write: `roles.manage` (reason, step-up, approval); 202 with the request (rule 7). */
const requestBase = (summary: string, description: string) => ({
  tags: ['Admin roles'],
  summary,
  description:
    description +
    " Needs `roles.manage` with step-up, and a second admin's approval: the answer is 202 " +
    'with the request (`GET /approvals/{approval_id}`).',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'roles.manage',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: requestResponses,
});

export const adminRoleCreateRoute = createRoute({
  ...requestBase(
    'Create a custom role',
    'A key `^[a-z_]{3,40}$` not in use, and a permission set that includes every dependency.',
  ),
  method: 'post',
  path: '/roles',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminRoleCreateSchema) },
});

export const adminRoleUpdateRoute = createRoute({
  ...requestBase(
    'Rename a custom role, or change its description or holder limit',
    'System roles are never changed (409 `illegal_state`).',
  ),
  method: 'patch',
  path: '/roles/{role_id}',
  request: {
    params: roleParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminRoleUpdateSchema),
  },
});

export const adminRolePermissionsRoute = createRoute({
  ...requestBase(
    'Set the permissions of a custom role',
    'The whole set, with every dependency. Nobody changes the permissions of a role they hold (rule 28).',
  ),
  method: 'put',
  path: '/roles/{role_id}/permissions',
  request: {
    params: roleParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminRolePermissionsSchema),
  },
});

export const adminRoleCloneRoute = createRoute({
  ...requestBase(
    'Copy a role, system or custom, into a new custom role',
    'The permissions are copied as they are when the request is made.',
  ),
  method: 'post',
  path: '/roles/{role_id}/clone',
  request: {
    params: roleParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminRoleCloneSchema),
  },
});

export const adminRoleRetireRoute = createRoute({
  ...requestBase('Retire a custom role', 'Its permissions leave every holder at once (rule 31).'),
  method: 'post',
  path: '/roles/{role_id}/retire',
  request: {
    params: roleParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminApprovalReasonSchema),
  },
});

export const adminRoleRestoreRoute = createRoute({
  ...requestBase(
    'Restore a retired custom role',
    'A role that is not retired answers 409 `illegal_state`.',
  ),
  method: 'post',
  path: '/roles/{role_id}/restore',
  request: {
    params: roleParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminApprovalReasonSchema),
  },
});

export const adminGrantCreateRoute = createRoute({
  ...requestBase(
    'Grant a role to an admin',
    "Not to yourself (rule 28); not past the role's `max_holders` (409 with `limit` and `used`); the scope allowed by at least one permission of the role (rule 29).",
  ),
  method: 'post',
  path: '/grants',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminGrantCreateSchema) },
});

export const adminGrantRevokeRoute = createRoute({
  ...requestBase('Revoke a grant', 'Not your own (rule 28).'),
  method: 'post',
  path: '/grants/{grant_id}/revoke',
  request: {
    params: grantParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminApprovalReasonSchema),
  },
});

export const adminGrantExtendRoute = createRoute({
  ...requestBase(
    'Extend a time-boxed grant',
    'A new grant with the later expiry replaces it. Not your own, not a break-glass grant, not one already revoked or expired.',
  ),
  method: 'post',
  path: '/grants/{grant_id}/extend',
  request: {
    params: grantParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminGrantExtendSchema),
  },
});

// Admin user management (MOD-01-API-08, rules 41–45 and 48, [ADM A08]; TRX-120).

const adminParams = z.object({ admin_id: z.uuid() });

const adminsReadBase = {
  method: 'get' as const,
  tags: ['Admin users'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'admins.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminUsersListRoute = createRoute({
  ...adminsReadBase,
  path: '/admins',
  summary: 'Admin accounts',
  description:
    'Newest first, or `sort=display_name:asc`. Filters `status`, `role` (key), `country` (a grant scoped to it), `mfa_gap`, `inactive_days` (30, 60, 90: no audit row in that time) and `q` (an exact e-mail, or the start of a name). E-mail is masked (`j***@1minit.com`, GAP-MOD01-28) without `admins.manage`.',
  request: { query: AdminUserListQuerySchema },
  responses: readResponses('One page of admins.', AdminUserPageSchema),
});

export const adminUserRoute = createRoute({
  ...adminsReadBase,
  path: '/admins/{admin_id}',
  summary: 'One admin: profile and security, without secrets',
  request: { params: adminParams },
  responses: readResponses('The admin.', AdminUserDetailSchema),
});

const adminRequestResponses = {
  ...problemResponses(
    ...PERMISSION_PROBLEMS,
    ...IDEMPOTENT_WRITE_PROBLEMS,
    'not_found',
    'illegal_state',
    'duplicate',
    'dependency_unavailable',
  ),
  202: requestResponses[202],
};

/** An A08 write: `admins.manage` (reason, step-up, approval); 202 with the request (rule 7). */
const adminRequestBase = (summary: string, description: string) => ({
  tags: ['Admin users'],
  summary,
  description:
    description +
    " Not on your own account (rule 42). Needs `admins.manage` with step-up, and a second admin's approval: the answer is 202 with the request (`GET /approvals/{approval_id}`).",
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'admins.manage',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: adminRequestResponses,
});

const adminAction = <B extends z.ZodType>(
  path: string,
  summary: string,
  description: string,
  body: B,
) =>
  createRoute({
    ...adminRequestBase(summary, description),
    method: 'post',
    path: `/admins/{admin_id}/${path}`,
    request: { params: adminParams, headers: IdempotencyHeadersSchema, body: json(body) },
  });

export const adminInviteRoute = createRoute({
  ...adminRequestBase(
    'Invite an admin',
    'A staff-domain address (rule 45) with at least one role. On approval the admin is `invited` and N37 is queued with the link; the e-mail names no role. An address of a deactivated admin re-invites that admin (same row; only a super admin may ask); any other address in use is 409 `duplicate`.',
  ),
  method: 'post',
  path: '/admins/invite',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminInviteSchema) },
});

export const adminResendInviteRoute = adminAction(
  'resend-invite',
  'Send a new invite link',
  'Only to an `invited` admin; the old link stops working.',
  AdminApprovalReasonSchema,
);

export const adminUpdateRoute = createRoute({
  ...adminRequestBase('Change the names of an admin', 'Full name, display name, or both.'),
  method: 'patch',
  path: '/admins/{admin_id}',
  request: {
    params: adminParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminUpdateSchema),
  },
});

export const adminSuspendRoute = adminAction(
  'suspend',
  'Suspend an admin',
  'Only an active admin, never the last active super admin (409 `illegal_state`, `cause: last_super_admin`). Ends every session; grants are kept.',
  AdminApprovalReasonSchema,
);

export const adminReactivateRoute = adminAction(
  'reactivate',
  'Reactivate a suspended admin',
  'Only from `suspended`; a deactivated admin is re-invited instead.',
  AdminApprovalReasonSchema,
);

export const adminDeactivateRoute = adminAction(
  'deactivate',
  'Deactivate an admin (a leaver)',
  'Never the last active super admin. Ends sessions; revokes grants, factors, recovery codes and trusted devices; moves their work to its queues or to `reassign_to` (rule 41); cancels their pending requests.',
  AdminDeactivateSchema,
);

export const adminResetMfaRoute = adminAction(
  'reset-mfa',
  'Reset the MFA of an admin',
  'The reason says how identity was checked. Approved only by a super admin (rule 43). Revokes factors, recovery codes and sessions; the next sign-in enrols a factor and changes the password.',
  AdminApprovalReasonSchema,
);

export const adminUnlockRoute = createRoute({
  method: 'post',
  path: '/admins/{admin_id}/unlock',
  tags: ['Admin users'],
  summary: 'Unlock a locked admin early',
  description:
    "Needs `admins.unlock` with a reason and step-up. 200 when done. While a security incident linked to the lock is open, a second admin's approval is needed (rule 44, OD-29): 202 with the request.",
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'admins.unlock',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    params: adminParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminApprovalReasonSchema),
  },
  responses: {
    ...adminRequestResponses,
    200: {
      description: 'Unlocked.',
      content: { 'application/json': { schema: AdminUnlockResultSchema } },
    },
  },
});

// Trusted devices (MOD-01-API-09 (b), [ADM A03]; TRX-122). Every signed-in admin lists and
// registers their own; `admins.manage` sees everyone's and revokes any. Enforcement of
// `admin.trusted_device_required_roles` and device certificates wait (GAP-MOD01-34).

const deviceParams = z.object({ device_id: z.uuid() });

export const adminDevicesListRoute = createRoute({
  method: 'get',
  path: '/admin-devices',
  tags: ['Admin access'],
  summary: 'Trusted devices',
  description:
    "Newest first. Your own devices; with `admins.manage`, everyone's (or one admin's with `admin_id`). `admin_id` of another admin without `admins.manage` is 403 `permission`. Filter `status`.",
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: AdminDeviceListQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'permission', 'validation'),
    200: {
      description: 'One page of devices.',
      content: { 'application/json': { schema: AdminDevicePageSchema } },
    },
  },
});

export const adminDeviceRegisterRoute = createRoute({
  method: 'post',
  path: '/admin-devices',
  tags: ['Admin access'],
  summary: 'Register one of your passkeys as a trusted device',
  description:
    'Any signed-in admin, for one of their own confirmed passkeys, with a reason and step-up. The device is `pending` until an admin with `admins.manage` approves it (`admin.device.register`): the answer is 202 with the request. A passkey that is already a live or pending device is 409 `duplicate`.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminDeviceRegisterSchema) },
  responses: {
    ...problemResponses(
      ...OWN_ACCOUNT_PROBLEMS,
      ...IDEMPOTENCY_KEY_PROBLEMS,
      'not_found',
      'illegal_state',
      'duplicate',
    ),
    202: requestResponses[202],
  },
});

export const adminDeviceRevokeRoute = createRoute({
  method: 'post',
  path: '/admin-devices/{device_id}/revoke',
  tags: ['Admin access'],
  summary: 'Revoke a trusted device',
  description:
    "Done at once, with no approval (TRX-026): your own device, or anyone's with `admins.manage`; a reason and step-up either way. Only an `active` device: a pending one is cancelled through its request (409 `illegal_state`, `cause: pending`). Another admin's device without `admins.manage` is 404.",
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    params: deviceParams,
    headers: IdempotencyHeadersSchema,
    body: json(AdminDeviceRevokeSchema),
  },
  responses: {
    ...problemResponses(
      ...OWN_ACCOUNT_PROBLEMS,
      ...IDEMPOTENCY_KEY_PROBLEMS,
      'not_found',
      'illegal_state',
    ),
    200: {
      description: 'The revoked device.',
      content: { 'application/json': { schema: AdminDeviceSchema } },
    },
  },
});

// Break-glass (MOD-01-API-09 (c), rule 24, [ADM A03g], TRX-123).

export const adminBreakGlassActivateRoute = createRoute({
  method: 'post',
  path: '/break-glass/activate',
  tags: ['Admin access'],
  summary: 'Ask to open the break-glass account',
  description:
    'Needs `security.break_glass` with step-up and a reason; a second super admin approves ' +
    '(`approvals.decide` and `security.break_glass`). On approval the single `is_break_glass` ' +
    'account becomes active with a global `super_admin` grant for 4 hours, and every super ' +
    'admin gets a `breakglass.activated` notification. 404 when no break-glass account exists; ' +
    '409 `illegal_state` when it is not suspended or a grant is still open. When no super admin ' +
    'can sign in, the custodians use the offline CLI instead.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'security.break_glass',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminApprovalReasonSchema) },
  responses: requestResponses,
});

export const adminBreakGlassCloseRoute = createRoute({
  method: 'post',
  path: '/break-glass/close',
  tags: ['Admin access'],
  summary: 'Close the break-glass account now',
  description:
    'Needs `security.break_glass` with step-up and a reason: the break-glass session itself or ' +
    'any super admin. Done at once, never sent for approval. Revokes the grant, ends every ' +
    "session of the account (the caller's too, when it is the account), suspends it with a " +
    'password change due, opens a security incident linking the grant and the audit range, and ' +
    'notifies every super admin (`breakglass.closed`). 409 `illegal_state` when no grant is open. ' +
    'A grant that reaches its end is closed the same way by the `admin.break_glass.expire` job.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'security.break_glass',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { headers: IdempotencyHeadersSchema, body: json(AdminBreakGlassCloseSchema) },
  responses: {
    ...problemResponses(
      ...PERMISSION_PROBLEMS,
      ...IDEMPOTENT_WRITE_PROBLEMS,
      'not_found',
      'illegal_state',
    ),
    200: {
      description: 'Closed.',
      content: { 'application/json': { schema: AdminBreakGlassClosedSchema } },
    },
  },
});
