import type { Database } from '@1minitman/db';
import { isIP } from 'node:net';
import { adminPermissions, adminSessions, adminUsers, remoteConfig } from '@1minitman/db/schema';
import { and, eq, gt, sql } from 'drizzle-orm';
import type { AdminAuthPorts, AdminCheck, AdminCheckInput } from '../../../platform/auth/admin';
import { SURFACES } from '@1minitman/contracts';

// The checks of the admin pipeline after the session (MOD-01 rule 1; MOD-01-API-03). Each reads
// the database now, so a change (a suspension, a revoked grant, a new allow-list entry) takes
// effect on the next request. Every check fails closed.

/** The routes a session with `password_change_required` may still reach (rule 49). */
export const PASSWORD_CHANGE_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['POST', `${SURFACES.admin.basePath}/me/password`],
  ['POST', `${SURFACES.admin.basePath}/auth/sign-out`],
  ['GET', `${SURFACES.admin.basePath}/me`],
];

const allow = { allow: true } as const;

/** Step 2: `status = 'active'`, not locked; a due password change narrows the session. */
const statusCheck =
  (database: Database, now: () => Date): AdminCheck =>
  async ({ principal, request }) => {
    const [row] = await database.db
      .select({
        status: adminUsers.status,
        lockedUntil: adminUsers.lockedUntil,
        passwordChangeRequired: adminUsers.passwordChangeRequired,
      })
      .from(adminUsers)
      .where(eq(adminUsers.id, principal.adminId))
      .limit(1);
    if (!row || row.status !== 'active') return { allow: false, code: 'suspended' };
    if (row.lockedUntil && row.lockedUntil > now()) {
      return { allow: false, code: 'locked', details: { until: row.lockedUntil.toISOString() } };
    }
    if (
      row.passwordChangeRequired &&
      !PASSWORD_CHANGE_ROUTES.some(
        ([method, path]) => method === request.method && path === request.path,
      )
    ) {
      return { allow: false, code: 'password_change_required' };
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
 * Step 4 at the guard: the permission is held in some scope (step 3 proved it). Which rows the
 * admin may touch is decided against the target by the route, with `adminScopes` and
 * `scopeAllows` (404 for a row outside, never 403; lists filter in the query) (rule 2).
 */
const scopeCheck: AdminCheck = () => Promise.resolve(allow);

/**
 * Step 5: `ip_access_rules` for scope `admin` or `all`, live. A deny rule that contains the
 * address refuses; with any allow rule live, the address must be inside one (rule 3).
 */
const ipCheck =
  (database: Database): AdminCheck =>
  async ({ request }) => {
    // An address the edge could not supply matches no rule: refused when an allow-list is set.
    const ip = isIP(request.ip) ? request.ip : null;
    const rows = await database.db.execute<{
      denied: boolean;
      has_allow: boolean;
      allowed: boolean;
    }>(sql`
      WITH live AS (
        SELECT cidr, list FROM ip_access_rules
        WHERE removed_at IS NULL AND scope IN ('admin', 'all')
          AND (expires_at IS NULL OR expires_at > now())
      )
      SELECT
        EXISTS (SELECT 1 FROM live WHERE list = 'deny' AND cidr >>= ${ip}::inet) AS denied,
        EXISTS (SELECT 1 FROM live WHERE list = 'allow') AS has_allow,
        EXISTS (SELECT 1 FROM live WHERE list = 'allow' AND cidr >>= ${ip}::inet) AS allowed`);
    const result = rows[0];
    if (!result || result.denied || (result.has_allow && !result.allowed)) {
      return { allow: false, code: 'ip_not_allowed' };
    }
    return allow;
  };

/**
 * Step 6: a `requires_reauth` permission needs MFA verified within
 * `admin.reauth_window_minutes` on this session (rule 6). A missing or unreadable window
 * refuses: step-up is never skipped for want of a setting.
 */
const reauthCheck =
  (database: Database, now: () => Date): AdminCheck =>
  async ({ principal, permission }: AdminCheckInput) => {
    const [flag] = await database.db
      .select({ requiresReauth: adminPermissions.requiresReauth })
      .from(adminPermissions)
      .where(eq(adminPermissions.key, permission))
      .limit(1);
    if (!flag?.requiresReauth) return allow;
    const [window] = await database.db
      .select({ value: remoteConfig.value })
      .from(remoteConfig)
      .where(eq(remoteConfig.key, 'admin.reauth_window_minutes'))
      .limit(1);
    const minutes = Number(window?.value);
    if (!Number.isFinite(minutes) || minutes <= 0) return { allow: false, code: 'reauth_required' };
    const since = new Date(now().getTime() - minutes * 60_000);
    const [fresh] = await database.db
      .select({ id: adminSessions.id })
      .from(adminSessions)
      .where(and(eq(adminSessions.id, principal.sessionId), gt(adminSessions.mfaVerifiedAt, since)))
      .limit(1);
    return fresh ? allow : { allow: false, code: 'reauth_required' };
  };

/** The five checks after the session, on the admin pool. */
export const createPipelinePorts = (
  database: Database,
  now: () => Date = () => new Date(),
): Omit<AdminAuthPorts, 'session'> => ({
  status: statusCheck(database, now),
  permission: permissionCheck(database),
  scope: scopeCheck,
  ip: ipCheck(database),
  reauth: reauthCheck(database, now),
});
