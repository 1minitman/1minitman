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

export const AdminRecoverySignInSchema = z
  .object({ code: z.string().trim().max(32) })
  .openapi('AdminRecoverySignIn');
