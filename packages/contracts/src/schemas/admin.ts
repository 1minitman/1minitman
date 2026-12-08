import { z } from '@hono/zod-openapi';
import { EnvironmentSchema } from './system';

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
    }),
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
