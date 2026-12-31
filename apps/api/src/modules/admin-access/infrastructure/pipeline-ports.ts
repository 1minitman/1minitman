import { REMOTE_CONFIG_KEYS, type Database } from '@1minitman/db';
import { adminPermissions, adminSessions, adminUsers, remoteConfig } from '@1minitman/db/schema';
import { and, eq, gt, sql } from 'drizzle-orm';
import type { AdminAuthPorts, AdminCheck, AdminCheckInput } from '../../../platform/auth/admin';
import {
  documentedAdminPermission,
  REASON_EXEMPT_ROUTES,
  REASON_WRITE_METHODS,
} from '../../../platform/auth/reason-exempt';
import { SURFACES } from '@1minitman/contracts';
import { deviceRequiredSql, reachesDeviceSetup } from './device-enforcement';
import { inetOrNull } from '../../../platform/inet';

// The checks of the admin pipeline after the session (MOD-01 rule 1; MOD-01-API-03). Each reads
// the database now, so a change (a suspension, a revoked grant, a new allow-list entry) takes
// effect on the next request. Every check fails closed.

/** The routes a session with `password_change_required` may still reach (rule 49). */
export const PASSWORD_CHANGE_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['POST', `${SURFACES.admin.basePath}/me/password`],
  ['POST', `${SURFACES.admin.basePath}/auth/keep-alive`],
  ['POST', `${SURFACES.admin.basePath}/auth/sign-out`],
  ['GET', `${SURFACES.admin.basePath}/me`],
];

/**
 * The routes a session created with a recovery code may reach until a new factor is confirmed
 * (rule 15): factor enrolment (`MOD-01-API-04c`, `-04d`), sign-out and `GET /me`.
 */
export const FACTOR_ENROLMENT_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['POST', `${SURFACES.admin.basePath}/me/mfa/totp/start`],
  ['POST', `${SURFACES.admin.basePath}/me/mfa/totp/confirm`],
  ['POST', `${SURFACES.admin.basePath}/me/mfa/webauthn/register/options`],
  ['POST', `${SURFACES.admin.basePath}/me/mfa/webauthn/register/verify`],
  ['POST', `${SURFACES.admin.basePath}/auth/sign-out`],
  ['POST', `${SURFACES.admin.basePath}/auth/keep-alive`],
  ['GET', `${SURFACES.admin.basePath}/me`],
];

const reaches = (
  routes: ReadonlyArray<readonly [string, string]>,
  request: { method: string; path: string },
) => routes.some(([method, path]) => method === request.method && path === request.path);

const allow = { allow: true } as const;

/** What an invited admin's enrolment session reaches: a password, then a factor (rule 16). */
export const INVITE_ENROLMENT_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['POST', `${SURFACES.admin.basePath}/me/password`],
  ...FACTOR_ENROLMENT_ROUTES,
];

/**
 * Step 2: `status = 'active'`, not locked; a due password change, a session from a recovery
 * code, or one that needs a trusted device (`device-enforcement.ts`) narrows what it reaches.
 */
const statusCheck =
  (database: Database, now: () => Date): AdminCheck =>
  async ({ principal, request }) => {
    const [row] = await database.db
      .select({
        status: adminUsers.status,
        lockedUntil: adminUsers.lockedUntil,
        passwordChangeRequired: adminUsers.passwordChangeRequired,
        sessionFactor: adminSessions.mfaFactorId,
        deviceRequired: deviceRequiredSql(principal.adminId, principal.sessionId),
      })
      .from(adminUsers)
      .innerJoin(adminSessions, eq(adminSessions.adminId, adminUsers.id))
      .where(and(eq(adminUsers.id, principal.adminId), eq(adminSessions.id, principal.sessionId)))
      .limit(1);
    // An invited admin's session (from an invite) reaches only enrolment (rule 16).
    const enrolling = row?.status === 'invited' && reaches(INVITE_ENROLMENT_ROUTES, request);
    if (!row || (row.status !== 'active' && !enrolling)) return { allow: false, code: 'suspended' };
    if (row.lockedUntil && row.lockedUntil > now()) {
      return { allow: false, code: 'locked', details: { until: row.lockedUntil.toISOString() } };
    }
    if (row.sessionFactor === null && !enrolling && !reaches(FACTOR_ENROLMENT_ROUTES, request)) {
      return { allow: false, code: 'mfa_enrolment_required', details: { cause: 'recovery' } };
    }
    if (row.passwordChangeRequired && !reaches(PASSWORD_CHANGE_ROUTES, request)) {
      return { allow: false, code: 'password_change_required' };
    }
    // A trusted device comes after what the checks above already require: enrolment, a new
    // factor after a recovery code, a due password change. Those routes stay reachable.
    const narrowed =
      enrolling ||
      (row.sessionFactor === null && reaches(FACTOR_ENROLMENT_ROUTES, request)) ||
      (row.passwordChangeRequired && reaches(PASSWORD_CHANGE_ROUTES, request));
    if (row.deviceRequired && !narrowed && !reachesDeviceSetup(request)) {
      return { allow: false, code: 'device_required' };
    }
    return allow;
  };

/** Step 3: the permission is held now (`v_admin_effective_permissions`). */
const permissionCheck =
  (database: Database): AdminCheck =>
  async ({ principal, permission }) => {
    const rows = await database.db.execute<{ held: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM v_admin_effective_permissions
        WHERE admin_id = ${principal.adminId} AND permission_key = ${permission}
      ) AS held`);
    return rows[0]?.held ? allow : { allow: false, code: 'permission', details: { permission } };
  };

/**
 * Step 4 at the guard (rule 2). A `scoped` route matches its target itself (`scopeAllows`, or a
 * list filtered by `adminScopes`), so holding the permission in any scope is enough here. Any
 * other route accepts the permission only in global scope: a forgotten scope check refuses
 * (404, never 403) instead of showing a scoped admin every row.
 */
const scopeCheck =
  (database: Database): AdminCheck =>
  async ({ principal, permission, scoped }) => {
    if (scoped) return allow;
    const rows = await database.db.execute<{ global: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM v_admin_effective_permissions
        WHERE admin_id = ${principal.adminId} AND permission_key = ${permission}
          AND scope_kind = 'global'
      ) AS global`);
    return rows[0]?.global ? allow : { allow: false, code: 'not_found' };
  };

/**
 * Step 5: `ip_access_rules` for scope `admin` or `all`, live. A deny rule that contains the
 * address refuses; with any allow rule live, the address must be inside one (rule 3).
 */
const ipCheck =
  (database: Database): AdminCheck =>
  async ({ request }) => {
    // An address the edge could not supply can be checked against neither list: refused while
    // any rule is live. With no rule at all (a new install, local) it passes.
    // P-1355: parsed as `inet` takes it (an IPv6 zone id passes `isIP` but not the cast).
    const ip = inetOrNull(request.ip);
    const rows = await database.db.execute<{
      denied: boolean;
      has_allow: boolean;
      allowed: boolean;
      any_rule: boolean;
    }>(sql`
      WITH live AS (
        SELECT cidr, list FROM ip_access_rules
        WHERE removed_at IS NULL AND scope IN ('admin', 'all')
          AND (expires_at IS NULL OR expires_at > now())
      )
      SELECT
        EXISTS (SELECT 1 FROM live WHERE list = 'deny' AND cidr >>= ${ip}::inet) AS denied,
        EXISTS (SELECT 1 FROM live WHERE list = 'allow') AS has_allow,
        EXISTS (SELECT 1 FROM live WHERE list = 'allow' AND cidr >>= ${ip}::inet) AS allowed,
        EXISTS (SELECT 1 FROM live) AS any_rule`);
    const result = rows[0];
    if (
      !result ||
      result.denied ||
      (result.has_allow && !result.allowed) ||
      (!ip && result.any_rule)
    ) {
      return { allow: false, code: 'ip_not_allowed' };
    }
    return allow;
  };

const REAUTH_WINDOW_KEY = REMOTE_CONFIG_KEYS['admin.reauth_window_minutes'];

/**
 * P-1043 (TRX-819; survey P-1040): `admin.reauth_window_minutes` held to the key's own bounds
 * (1–5 minutes, from the generated key specs), as P-0995's `clampDownloadSeconds` holds
 * `storage.download_url_seconds`. The config write path checks the bounds, the database does not:
 * a stored 60 must not stretch step-up past five minutes, and a stored 0 or negative acts as the
 * minimum. Undefined for a missing or unreadable value (null, empty, not a number), which refuses.
 */
export const clampReauthWindowMinutes = (raw: unknown): number | undefined => {
  const value =
    typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '')
      ? Number(raw)
      : Number.NaN;
  if (!Number.isFinite(value)) return undefined;
  return Math.min(REAUTH_WINDOW_KEY.max, Math.max(REAUTH_WINDOW_KEY.min, Math.floor(value)));
};

/**
 * Step 6: a `requires_reauth` permission needs a factor checked within
 * `admin.reauth_window_minutes` on this session (rule 6): `reauth_at`, set at sign-in, by
 * step-up and when a factor is confirmed; never by an invite. A missing or unreadable window
 * refuses: step-up is never skipped for want of a setting.
 */
const reauthCheck =
  (database: Database, now: () => Date, readWindow: () => Promise<unknown>): AdminCheck =>
  async ({ principal, permission }: AdminCheckInput) => {
    const [flag] = await database.db
      .select({ requiresReauth: adminPermissions.requiresReauth })
      .from(adminPermissions)
      .where(eq(adminPermissions.key, permission))
      .limit(1);
    // A key the catalogue does not know is a bug in the route: refuse rather than skip step-up.
    if (!flag) return { allow: false, code: 'permission', details: { permission } };
    if (!flag.requiresReauth) return allow;
    const minutes = clampReauthWindowMinutes(await readWindow());
    // `permission` names the action in the StepUpDialog (MOD-01-API-05).
    const refused = { allow: false, code: 'reauth_required', details: { permission } } as const;
    if (minutes === undefined) return refused;
    const since = new Date(now().getTime() - minutes * 60_000);
    const [fresh] = await database.db
      .select({ id: adminSessions.id })
      .from(adminSessions)
      .where(and(eq(adminSessions.id, principal.sessionId), gt(adminSessions.reauthAt, since)))
      .limit(1);
    return fresh ? allow : refused;
  };

/** `admin.reauth_window_minutes` from `remote_config`; undefined when the row is missing. */
export const reauthWindowFromConfig = (database: Database) => async (): Promise<unknown> => {
  const [row] = await database.db
    .select({ value: remoteConfig.value })
    .from(remoteConfig)
    .where(eq(remoteConfig.key, 'admin.reauth_window_minutes'))
    .limit(1);
  return row?.value;
};

/**
 * P-1042 (TRX-818; survey P-1040, ruling 11): defence in depth for `requires_reason`. Each route's
 * request schema already requires `reason`; this refuses a write of a flagged permission that
 * arrives without one, before the handler, unless the route is on `REASON_EXEMPT_ROUTES`. Reads are
 * never asked: the flag is about the permission's actions.
 */
const reasonCheck =
  (database: Database): AdminCheck =>
  async ({ permission, request }: AdminCheckInput) => {
    if (!REASON_WRITE_METHODS.has(request.method) || !request.route) return allow;
    // Only the route's own documented permission: a probe of another one is not the route's act.
    if (documentedAdminPermission(request.route) !== permission) return allow;
    if (REASON_EXEMPT_ROUTES[request.route]) return allow;
    const [flag] = await database.db
      .select({ requiresReason: adminPermissions.requiresReason })
      .from(adminPermissions)
      .where(eq(adminPermissions.key, permission))
      .limit(1);
    if (!flag) return { allow: false, code: 'permission', details: { permission } };
    if (!flag.requiresReason) return allow;
    const body = await request.readJson?.();
    const reason =
      body !== null && typeof body === 'object' ? (body as { reason?: unknown }).reason : undefined;
    if (typeof reason === 'string' && reason.trim().length > 0) return allow;
    return {
      allow: false,
      code: 'validation',
      details: {
        errors: [{ path: 'reason', code: 'required', message: 'A reason is required.' }],
      },
    };
  };

/** The six checks after the session, on the admin pool. */
export const createPipelinePorts = (
  database: Database,
  now: () => Date = () => new Date(),
  readWindow: () => Promise<unknown> = reauthWindowFromConfig(database),
): Omit<AdminAuthPorts, 'session'> => ({
  status: statusCheck(database, now),
  permission: permissionCheck(database),
  scope: scopeCheck(database),
  ip: ipCheck(database),
  reauth: reauthCheck(database, now, readWindow),
  reason: reasonCheck(database),
});
