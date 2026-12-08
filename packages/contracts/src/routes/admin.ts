import { createRoute } from '@hono/zod-openapi';
import {
  AdminMeSchema,
  AdminMfaFactorSchema,
  AdminPasskeyRegisterStartSchema,
  AdminPasswordSignInSchema,
  AdminRecoverySignInSchema,
  AdminSignInChallengeSchema,
  AdminTotpSignInSchema,
  AdminWebAuthnAssertionSchema,
  AdminWebAuthnAttestationSchema,
  AdminWebAuthnOptionsSchema,
} from '../schemas/admin';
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
];

/** The seeded policy on every sign-in step: 10 failures per 15 min per account and IP. */
export const ADMIN_LOGIN_POLICY = 'admin.login';

/** The admin session cookie (`__Host-mm_admin`), declared as `adminSession` in the document. */
export const ADMIN_SESSION_SCHEME = 'adminSession';
export const ADMIN_SESSION_SECURITY: Record<string, string[]>[] = [{ [ADMIN_SESSION_SCHEME]: [] }];

/** The refusals of the session part of the pipeline (rule 1, steps 1, 2 and 5). */
export const ADMIN_SESSION_PROBLEMS = [
  'unauthenticated',
  'session_expired',
  'suspended',
  'locked',
  'password_change_required',
  'mfa_enrolment_required',
  'ip_not_allowed',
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
    ...problemResponses(...SIGN_IN_PROBLEMS, 'unauthenticated', 'code_wrong'),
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
    ...problemResponses(...SIGN_IN_PROBLEMS, 'unauthenticated', 'code_wrong'),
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
    ...problemResponses(...SIGN_IN_PROBLEMS, 'unauthenticated', 'code_wrong'),
    204: { description: 'Signed in; the session cookie is set.' },
  },
});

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
  request: { body: json(AdminPasskeyRegisterStartSchema) },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'validation',
      'dependency_unavailable',
      'reauth_required',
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
  request: { body: json(AdminWebAuthnAttestationSchema) },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'validation',
      'dependency_unavailable',
      'code_wrong',
      'duplicate',
      'reauth_required',
    ),
    201: {
      description: 'The confirmed passkey factor.',
      content: { 'application/json': { schema: AdminMfaFactorSchema } },
    },
  },
});
