import { SURFACES } from '@1minitman/contracts';
import { sql, type SQL } from 'drizzle-orm';

// Trusted-device enforcement (MOD-01-API-followup-trusted-device-enforcement, P-0330; GAP-MOD01-34
// decided by the owner 11 Dec 2026, GAP-MOD01-59; TRX-186). While
// `admin.trusted_device_enforcement` is true, a holder of a role in
// `admin.trusted_device_required_roles` must be signed in with the passkey of one of their
// approved devices (MOD-01-API-09 (b)). A session signed in any other way (a TOTP code, a passkey
// that is not an approved device, or one whose device was revoked since) reaches only what it
// takes to register a device: the first registration needs a second admin's approval, so a
// holder is never locked out. The break-glass account is exempt; it has its own controls.

export const ENFORCEMENT_KEY = 'admin.trusted_device_enforcement';
export const REQUIRED_ROLES_KEY = 'admin.trusted_device_required_roles';

const base = SURFACES.admin.basePath;

/**
 * What a session that needs a device reaches: `GET /me`, keep-alive and sign-out; step-up, which
 * a registration request needs; a passkey's registration (a device is a confirmed passkey); the
 * own device list and a registration request; and cancelling one's own request (the engine allows
 * only the requester to cancel).
 */
export const DEVICE_SETUP_ROUTES: ReadonlyArray<readonly [string, string | RegExp]> = [
  ['GET', `${base}/me`],
  ['POST', `${base}/auth/keep-alive`],
  ['POST', `${base}/auth/sign-out`],
  // A registration needs a recent second step (step-up), like every request of its kind.
  ['POST', `${base}/auth/step-up/webauthn/options`],
  ['POST', `${base}/auth/step-up`],
  ['POST', `${base}/me/mfa/webauthn/register/options`],
  ['POST', `${base}/me/mfa/webauthn/register/verify`],
  ['GET', `${base}/admin-devices`],
  ['POST', `${base}/admin-devices`],
  ['POST', new RegExp(`^${base}/approvals/[^/]+/cancel$`)],
];

export const reachesDeviceSetup = (request: { method: string; path: string }) =>
  DEVICE_SETUP_ROUTES.some(
    ([method, path]) =>
      method === request.method &&
      (typeof path === 'string' ? path === request.path : path.test(request.path)),
  );

/**
 * True when this session must register a device before anything else: enforcement is on, the
 * admin is not the break-glass account, holds a listed role now (the validity of
 * `v_admin_effective_permissions`), and the session's factor is not the passkey of an approved,
 * unrevoked device of theirs. A role list that cannot be read while enforcement is on counts
 * every role (fails closed); rule 46 keeps it a non-empty list of role keys.
 */
export const deviceRequiredSql = (
  adminId: string,
  sessionId: string,
): SQL<boolean> => sql<boolean>`(
  COALESCE((SELECT c.value = 'true'::jsonb FROM remote_config c WHERE c.key = ${ENFORCEMENT_KEY}), false)
  AND EXISTS (SELECT 1 FROM admin_users au WHERE au.id = ${adminId}::uuid AND NOT au.is_break_glass)
  AND EXISTS (
    SELECT 1 FROM admin_user_roles ur
    JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
    WHERE ur.admin_id = ${adminId}::uuid AND ur.revoked_at IS NULL
      AND (ur.expires_at IS NULL OR ur.expires_at > now())
      AND COALESCE((
        SELECT CASE WHEN jsonb_typeof(c.value) = 'array' THEN c.value @> to_jsonb(r.key) END
        FROM remote_config c WHERE c.key = ${REQUIRED_ROLES_KEY}), true))
  AND NOT EXISTS (
    SELECT 1 FROM admin_sessions s
    JOIN admin_trusted_devices d ON d.admin_id = s.admin_id AND d.mfa_factor_id = s.mfa_factor_id
    JOIN admin_mfa_factors f ON f.id = d.mfa_factor_id AND f.revoked_at IS NULL
    WHERE s.id = ${sessionId}::uuid AND d.approved_by IS NOT NULL
      AND d.revoked_at IS NULL AND d.rejected_at IS NULL)
)`;
