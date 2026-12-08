import { z } from '@hono/zod-openapi';
import { cursorPage, listQuerySchema } from './pagination';
import { EnvironmentSchema } from './system';
import { boundedText } from './text';

// Admin surface schemas (MOD-01). Field names follow the tables they come from.

export const ADMIN_STATUSES = ['invited', 'active', 'suspended', 'deactivated'] as const;
export const SCOPE_KINDS = ['global', 'country', 'city', 'queue', 'own'] as const;

export const AdminScopeSchema = z
  .object({
    kind: z.enum(SCOPE_KINDS),
    /** The country, city or queue; null for `global` and `own`. */
    value: z.string().nullable(),
  })
  .openapi('AdminScope');

export const ADMIN_SESSION_KINDS = ['signed_in', 'enrolment', 'recovery'] as const;

export const AdminOwnFactorSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(['totp', 'webauthn']),
    label: z.string(),
    confirmed_at: z.iso.datetime(),
    last_used_at: z.iso.datetime().nullable(),
  })
  .openapi('AdminOwnFactor');

export const AdminMeSchema = z
  .object({
    admin: z.object({
      id: z.string().uuid(),
      email: z.string(),
      full_name: z.string(),
      display_name: z.string(),
      status: z.enum(ADMIN_STATUSES),
      mfa_required: z.boolean(),
      /** While true the session may only change the password and sign out (MOD-01 rule 49). */
      password_change_required: z.boolean(),
    }),
    roles: z.array(
      z.object({
        key: z.string(),
        /** `admin_roles.name`: what the console shows instead of the key. */
        name: z.string(),
        scope: AdminScopeSchema,
        expires_at: z.string().datetime({ offset: true }).nullable(),
        is_break_glass: z.boolean(),
      }),
    ),
    /** Effective permissions now, with their flags and every scope they are held in. */
    permissions: z.array(
      z.object({
        key: z.string(),
        is_sensitive: z.boolean(),
        requires_reason: z.boolean(),
        requires_approval: z.boolean(),
        requires_reauth: z.boolean(),
        scopes: z.array(AdminScopeSchema),
      }),
    ),
    environment: EnvironmentSchema,
    /** The console's own limits, admin-managed in `remote_config` (rule 3); null when unset. */
    settings: z.object({
      password_min_length: z.number().int().nullable(),
      session_idle_minutes: z.number().int().nullable(),
      session_idle_warning_minutes: z.number().int().nullable(),
      reauth_window_minutes: z.number().int().nullable(),
      recovery_codes_low_water: z.number().int().nullable(),
      /**
       * The password rules that are fixed in the API, not in `remote_config` (rule 17,
       * GAP-MOD01-27): the console reads them here so its checklist never repeats a constant.
       */
      password_max_length: z.number().int().positive(),
      /** A password containing this word, in any letter case, is refused. */
      password_banned_word: z.string(),
      /** The e-mail name is matched against the password only when it is at least this long. */
      password_email_name_match_min_length: z.number().int().positive(),
    }),
    /** This session (MOD-01-API-05): the console times its idle warning and lock from it. */
    session: z.object({
      id: z.uuid(),
      /** `enrolment`: an invite; `recovery`: a recovery code, until a new factor is confirmed. */
      kind: z.enum(ADMIN_SESSION_KINDS),
      idle_expires_at: z.iso.datetime(),
      expires_at: z.iso.datetime(),
      /** Step-up holds until then; null when no fresh factor check is in effect. */
      reauth_until: z.iso.datetime().nullable(),
    }),
    /** What is left to set up (rule 16); all done for an active admin with a factor. */
    enrolment: z.object({
      password_set: z.boolean(),
      /** `admin_users.password_set_at`: when the current password was set; null when none is. */
      password_set_at: z.iso.datetime().nullable(),
      confirmed_factors: z.number().int().nonnegative(),
      must_add_factor: z.boolean(),
    }),
    /** Own confirmed factors, most recently used first. */
    factors: z.array(AdminOwnFactorSchema),
    recovery_codes_left: z.number().int().nonnegative(),
    /** False when this environment has no console origin: passkey steps answer 503. */
    passkeys_enabled: z.boolean(),
  })
  .openapi('AdminMe');

export type AdminMe = z.infer<typeof AdminMeSchema>;

// Sign-in (MOD-01-API-04b, [ADM A02]).

/** E-mail and password. The password is not checked against the rules here, only bounded. */
export const AdminPasswordSignInSchema = z
  .object({
    email: z.string().trim().toLowerCase().max(254),
    password: z.string().min(1).max(1024),
  })
  .openapi('AdminPasswordSignIn');
export type AdminPasswordSignIn = z.infer<typeof AdminPasswordSignInSchema>;

export const ADMIN_FACTOR_KINDS = ['totp', 'webauthn'] as const;

export const AdminSignInFactorSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(ADMIN_FACTOR_KINDS),
    label: z.string(),
  })
  .openapi('AdminSignInFactor');

/** The second step: the confirmed factors, most recently used first (the default). */
export const AdminSignInChallengeSchema = z
  .object({
    factors: z.array(AdminSignInFactorSchema).min(1),
    expires_at: z.iso.datetime(),
    /** False when this environment has no console origin: hide "Use your passkey". */
    passkeys_enabled: z.boolean(),
    /** True when the account has unused recovery codes: show "Use a recovery code". */
    recovery_codes_enabled: z.boolean(),
  })
  .openapi('AdminSignInChallenge');
export type AdminSignInChallenge = z.infer<typeof AdminSignInChallengeSchema>;

export const AdminTotpSignInSchema = z
  .object({
    factor_id: z.uuid(),
    code: z.string().trim().max(16),
  })
  .openapi('AdminTotpSignIn');

/**
 * WebAuthn JSON as the browser library gives it (`@simplewebauthn/browser`): base64url strings.
 * The server checks everything inside; this schema only bounds the shape and sizes.
 */
const b64url = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[A-Za-z0-9_-]*$/);

export const AdminWebAuthnAssertionSchema = z
  .object({
    id: b64url(1366),
    rawId: b64url(1366),
    type: z.literal('public-key'),
    response: z.object({
      clientDataJSON: b64url(4096),
      authenticatorData: b64url(4096),
      signature: b64url(2048),
      userHandle: b64url(128).optional(),
    }),
    authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  })
  .openapi('AdminWebAuthnAssertion');
export type AdminWebAuthnAssertion = z.infer<typeof AdminWebAuthnAssertionSchema>;

export const AdminWebAuthnAttestationSchema = z
  .object({
    id: b64url(1366),
    rawId: b64url(1366),
    type: z.literal('public-key'),
    response: z.object({
      clientDataJSON: b64url(4096),
      attestationObject: b64url(16384),
      transports: z.array(z.string().max(32)).max(8).optional(),
      authenticatorData: b64url(16384).optional(),
      publicKey: b64url(4096).optional(),
      publicKeyAlgorithm: z.number().int().optional(),
    }),
    authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  })
  .openapi('AdminWebAuthnAttestation');
export type AdminWebAuthnAttestation = z.infer<typeof AdminWebAuthnAttestationSchema>;

/** `PublicKeyCredentialRequestOptionsJSON` or `…CreationOptionsJSON`, for the browser library. */
export const AdminWebAuthnOptionsSchema = z
  .object({ challenge: z.string() })
  .catchall(z.unknown())
  .openapi('AdminWebAuthnOptions');

export const AdminPasskeyRegisterStartSchema = z
  .object({ label: z.string().trim().min(1).max(60) })
  .openapi('AdminPasskeyRegisterStart');

export const AdminMfaFactorSchema = z
  .object({ id: z.uuid(), kind: z.enum(ADMIN_FACTOR_KINDS), label: z.string() })
  .openapi('AdminMfaFactor');

export const AdminRecoverySignInSchema = z
  .object({ code: z.string().trim().max(32) })
  .openapi('AdminRecoverySignIn');

/** `POST /me/password`: rule 17 is checked by the server (length, words, breached, current). */
export const AdminPasswordSetSchema = z
  .object({ password: z.string().min(1).max(512) })
  .openapi('AdminPasswordSet');

export const AdminTotpStartSchema = z
  .object({ label: z.string().trim().min(1).max(60) })
  .openapi('AdminTotpStart');

/** The new secret, shown once: for the QR code and for typing in by hand. */
export const AdminTotpEnrolmentSchema = z
  .object({
    factor_id: z.uuid(),
    secret: z.string(),
    otpauth_uri: z.string(),
  })
  .openapi('AdminTotpEnrolment');

export const AdminTotpConfirmSchema = z
  .object({ factor_id: z.uuid(), code: z.string().trim().max(16) })
  .openapi('AdminTotpConfirm');

/** Ten codes, shown once; the previous unused batch no longer works (rule 15). */
export const AdminRecoveryCodesSchema = z
  .object({ codes: z.array(z.string()).length(10) })
  .openapi('AdminRecoveryCodes');

// Step-up, keep-alive and own sessions (MOD-01-API-05, [ADM A03]).

/** `POST /auth/step-up`: a TOTP code, or a passkey assertion for the step-up challenge. */
export const AdminStepUpSchema = z
  .union([
    z.object({ factor_id: z.uuid(), code: z.string().trim().max(16) }).strict(),
    z.object({ webauthn: AdminWebAuthnAssertionSchema }).strict(),
  ])
  .openapi('AdminStepUp');
export type AdminStepUp = z.infer<typeof AdminStepUpSchema>;

export const AdminStepUpResultSchema = z
  .object({ reauth_until: z.iso.datetime() })
  .openapi('AdminStepUpResult');

/** `POST /auth/keep-alive`: the moved idle expiry; the absolute end never moves (rule 18). */
export const AdminSessionTimesSchema = z
  .object({ idle_expires_at: z.iso.datetime(), expires_at: z.iso.datetime() })
  .openapi('AdminSessionTimes');

export const ADMIN_SESSION_STATES = ['live', 'idle', 'expired', 'revoked'] as const;

export const AdminOwnSessionSchema = z
  .object({
    id: z.uuid(),
    created_at: z.iso.datetime(),
    last_seen_at: z.iso.datetime(),
    idle_expires_at: z.iso.datetime(),
    expires_at: z.iso.datetime(),
    factor: z.object({ kind: z.enum(ADMIN_FACTOR_KINDS), label: z.string() }).nullable(),
    ip: z.string().nullable(),
    ip_country: z.string().nullable(),
    ip_city: z.string().nullable(),
    /** As the browser sent it (at most 512 characters); the console parses it. */
    user_agent: z.string().nullable(),
    status: z.enum(ADMIN_SESSION_STATES),
    revoke_reason: z.string().nullable(),
    is_current: z.boolean(),
  })
  .openapi('AdminOwnSession');

export const AdminOwnSessionListSchema = z
  .object({ items: z.array(AdminOwnSessionSchema) })
  .openapi('AdminOwnSessionList');

// Other admins' sessions (MOD-01-API-05b, rule 21, [ADM A03]).

export const AdminSessionSchema = AdminOwnSessionSchema.omit({ is_current: true })
  .extend({
    admin_id: z.uuid(),
    /** `admin_users.display_name` of the session's admin (GAP-MOD01-26 (a)). */
    admin_display_name: z.string(),
    /** The admin's e-mail masked, `j***@example.com` (GAP-MOD01-28); never the address itself. */
    admin_email_masked: z.string(),
  })
  .openapi('AdminSession');

export const AdminSessionPageSchema = cursorPage(AdminSessionSchema).openapi('AdminSessionPage');

/**
 * `GET /admin-sessions`: newest first; `live=true` keeps only sessions that can still be used.
 * `status` keeps the sessions in that one state now, the same value each row carries
 * (GAP-MOD01-26 (b)). Filters are joined with "and": `live=false&status=live` matches nothing.
 */
export const AdminSessionListQuerySchema = listQuerySchema(['created_at'], 'created_at').extend({
  admin_id: z.uuid().optional(),
  live: z.enum(['true', 'false']).optional(),
  status: z.enum(ADMIN_SESSION_STATES).optional(),
});

// The sign-in log (MOD-01-API-05d, [ADM A03]).

export const ADMIN_LOGIN_STEPS = ['password', 'mfa', 'invite'] as const;

export const AdminLoginAttemptSchema = z
  .object({
    /** A 64-bit number as decimal text: it does not fit a JSON number past 2^53. */
    id: z.string().regex(/^\d{1,19}$/),
    created_at: z.iso.datetime(),
    /** Null when the attempt named no known admin, or the admin has since been deleted. */
    admin_id: z.uuid().nullable(),
    step: z.enum(ADMIN_LOGIN_STEPS),
    success: z.boolean(),
    failure_reason: z.string().nullable(),
    ip: z.string().nullable(),
    ip_country: z.string().nullable(),
    ip_city: z.string().nullable(),
    user_agent: z.string().nullable(),
  })
  .openapi('AdminLoginAttempt');

export const AdminLoginAttemptPageSchema =
  cursorPage(AdminLoginAttemptSchema).openapi('AdminLoginAttemptPage');

/** `GET /admin-login-attempts`: newest first. */
export const AdminLoginAttemptListQuerySchema = listQuerySchema(['created_at'], 'created_at');

/** Rule 5: the reason is 5 to 2,000 characters and goes into `admin_audit_log.reason`. */
export const AdminReasonSchema = boundedText({ min: 5, max: 2000, multiline: true });

export const AdminSessionRevokeSchema = z
  .object({ reason: AdminReasonSchema })
  .openapi('AdminSessionRevoke');

export const AdminSessionRevokeAllSchema = z
  .object({ admin_id: z.uuid(), reason: AdminReasonSchema })
  .openapi('AdminSessionRevokeAll');

export const AdminSessionRevokeAllResultSchema = z
  .object({ revoked: z.number().int().nonnegative() })
  .openapi('AdminSessionRevokeAllResult');

/** `POST /me/sessions/revoke-others`: how many of the caller's other sessions were ended. */
export const AdminOwnSessionsRevokeOthersResultSchema = z
  .object({ revoked: z.number().int().nonnegative() })
  .openapi('AdminOwnSessionsRevokeOthersResult');
