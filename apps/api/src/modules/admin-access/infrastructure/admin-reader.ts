import type { AdminMe, Environment } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import {
  adminMfaFactors,
  adminPermissions,
  adminRecoveryCodes,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
  remoteConfig,
} from '@1minitman/db/schema';
import { and, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import {
  ADMIN_PASSWORD_MAX_LENGTH,
  BRAND_WORD,
  MIN_LOCAL_PART_MATCH,
} from '../domain/password-policy';
import type { Scope } from '../domain/scope';
import { deviceRequiredSql } from './device-enforcement';
import { clampReauthWindowMinutes } from './pipeline-ports';
import { displayTimeZoneOf } from '../domain/display-timezone';

// Reads for `GET /me` and for routes that need the scopes a permission is held in.

/** Whether this session must register a trusted device first (`device-enforcement.ts`). */
const deviceRequired = async (database: Database, adminId: string, sessionId: string) => {
  const [row] = await database.db.execute<{ required: boolean }>(
    sql`SELECT ${deviceRequiredSql(adminId, sessionId)} AS required`,
  );
  return row?.required === true;
};

/** The scopes `permission` is held in now by `adminId`; empty when not held. */
export const adminScopes = async (
  database: Database,
  adminId: string,
  permission: string,
  /**
   * P-1404 (TRX-1179): the caller's transaction, when it has one open: the read then runs on it,
   * never on a second connection of the same pool, which a full pool would never hand over.
   */
  tx?: Tx,
): Promise<Scope[]> => {
  const rows = await (tx ?? database.db).execute<{
    scope_kind: Scope['kind'];
    scope_value: string | null;
  }>(sql`
    SELECT DISTINCT scope_kind, scope_value FROM v_admin_effective_permissions
    WHERE admin_id = ${adminId} AND permission_key = ${permission}`);
  return rows.map((row) => ({ kind: row.scope_kind, value: row.scope_value }));
};

/** The signed-in admin as `GET /me` returns it; null if the admin or the session is gone. */
export const readAdminMe = async (
  database: Database,
  adminId: string,
  sessionId: string,
  environment: Environment,
  passkeysEnabled: boolean,
  now: Date = new Date(),
): Promise<AdminMe | null> => {
  const [admin] = await database.db
    .select({
      id: adminUsers.id,
      email: adminUsers.email,
      full_name: adminUsers.fullName,
      display_name: adminUsers.displayName,
      status: adminUsers.status,
      mfa_required: adminUsers.mfaRequired,
      password_change_required: adminUsers.passwordChangeRequired,
      password_set: sql<boolean>`${adminUsers.passwordHash} IS NOT NULL`,
      password_set_at: adminUsers.passwordSetAt,
      invited_by: adminUsers.invitedBy,
    })
    .from(adminUsers)
    .where(eq(adminUsers.id, adminId))
    .limit(1);
  if (!admin) return null;
  const [session] = await database.db
    .select({
      id: adminSessions.id,
      mfaFactorId: adminSessions.mfaFactorId,
      reauthAt: adminSessions.reauthAt,
      idleExpiresAt: adminSessions.idleExpiresAt,
      expiresAt: adminSessions.expiresAt,
    })
    .from(adminSessions)
    .where(and(eq(adminSessions.id, sessionId), eq(adminSessions.adminId, adminId)))
    .limit(1);
  if (!session) return null;
  const factors = await database.db
    .select({
      id: adminMfaFactors.id,
      kind: adminMfaFactors.kind,
      label: adminMfaFactors.label,
      confirmedAt: adminMfaFactors.confirmedAt,
      lastUsedAt: adminMfaFactors.lastUsedAt,
    })
    .from(adminMfaFactors)
    .where(
      and(
        eq(adminMfaFactors.adminId, adminId),
        isNotNull(adminMfaFactors.confirmedAt),
        isNull(adminMfaFactors.revokedAt),
      ),
    )
    .orderBy(sql`${adminMfaFactors.lastUsedAt} DESC NULLS LAST`, desc(adminMfaFactors.createdAt));
  const [codes] = await database.db
    .select({ left: sql<number>`count(*)::int` })
    .from(adminRecoveryCodes)
    .where(
      and(
        eq(adminRecoveryCodes.adminId, adminId),
        isNull(adminRecoveryCodes.usedAt),
        isNull(adminRecoveryCodes.revokedAt),
      ),
    );

  const roles = await database.db
    .select({
      id: adminRoles.id,
      key: adminRoles.key,
      name: adminRoles.name,
      kind: adminUserRoles.scopeKind,
      value: adminUserRoles.scopeValue,
      expiresAt: adminUserRoles.expiresAt,
      isBreakGlass: adminUserRoles.isBreakGlass,
    })
    .from(adminUserRoles)
    .innerJoin(
      adminRoles,
      and(eq(adminRoles.id, adminUserRoles.roleId), isNull(adminRoles.archivedAt)),
    )
    .where(
      and(
        eq(adminUserRoles.adminId, adminId),
        isNull(adminUserRoles.revokedAt),
        or(isNull(adminUserRoles.expiresAt), gt(adminUserRoles.expiresAt, now)),
      ),
    )
    .orderBy(adminRoles.key);

  const effective = await database.db.execute<{
    permission_key: string;
    scope_kind: Scope['kind'];
    scope_value: string | null;
  }>(sql`
    SELECT DISTINCT permission_key, scope_kind, scope_value FROM v_admin_effective_permissions
    WHERE admin_id = ${adminId} ORDER BY permission_key, scope_kind, scope_value`);
  const keys = [...new Set(effective.map((row) => row.permission_key))];
  const flags = keys.length
    ? await database.db
        .select({
          key: adminPermissions.key,
          isSensitive: adminPermissions.isSensitive,
          requiresReason: adminPermissions.requiresReason,
          requiresApproval: adminPermissions.requiresApproval,
          requiresReauth: adminPermissions.requiresReauth,
        })
        .from(adminPermissions)
        .where(inArray(adminPermissions.key, keys))
    : [];
  const flagOf = new Map(flags.map((f) => [f.key, f]));

  const settingKeys = {
    password_min_length: 'admin.password_min_length',
    session_idle_minutes: 'admin.session_idle_minutes',
    session_idle_warning_minutes: 'admin.session_idle_warning_minutes',
    reauth_window_minutes: 'admin.reauth_window_minutes',
    recovery_codes_low_water: 'admin.recovery_codes_low_water',
  } as const;
  // P-1348 (TRX-1123; GAP-MOD00-05): the console's display time zone, a string key.
  const TIMEZONE_KEY = 'admin.display_timezone';
  const configRows = await database.db
    .select({ key: remoteConfig.key, value: remoteConfig.value })
    .from(remoteConfig)
    .where(inArray(remoteConfig.key, [...Object.values(settingKeys), TIMEZONE_KEY]));
  const configValue = (key: string) => {
    const value = Number(configRows.find((row) => row.key === key)?.value);
    return Number.isInteger(value) ? value : null;
  };

  const {
    password_set: passwordSet,
    password_set_at: passwordSetAt,
    invited_by: invitedBy,
    ...adminRow
  } = admin;
  // GAP-MOD01-22 (a): who sent the invite, by display name (TRX-120).
  const [inviter] = invitedBy
    ? await database.db
        .select({ id: adminUsers.id, display_name: adminUsers.displayName })
        .from(adminUsers)
        .where(eq(adminUsers.id, invitedBy))
        .limit(1)
    : [];
  // An invite's session enrols; a recovery-code session has no factor until it adds one (rule 15).
  const kind =
    admin.status === 'invited' ? 'enrolment' : session.mfaFactorId ? 'signed_in' : 'recovery';
  // P-1043 (TRX-819): the window the guard applies, held to the key's bounds.
  const window =
    clampReauthWindowMinutes(
      configRows.find((row) => row.key === settingKeys.reauth_window_minutes)?.value,
    ) ?? null;
  const reauthUntil =
    session.reauthAt && window && window > 0
      ? new Date(session.reauthAt.getTime() + window * 60_000)
      : null;

  return {
    session: {
      id: session.id,
      kind,
      idle_expires_at: session.idleExpiresAt.toISOString(),
      expires_at: session.expiresAt.toISOString(),
      reauth_until: reauthUntil && reauthUntil > now ? reauthUntil.toISOString() : null,
      device_required: await deviceRequired(database, adminId, session.id),
    },
    enrolment: {
      password_set: passwordSet,
      // The date belongs to the stored password: none without a hash, whatever the column holds.
      password_set_at: passwordSet && passwordSetAt ? passwordSetAt.toISOString() : null,
      confirmed_factors: factors.length,
      must_add_factor: factors.length === 0 || kind === 'recovery',
    },
    factors: factors.map((f) => ({
      id: f.id,
      kind: f.kind as 'totp' | 'webauthn',
      label: f.label,
      confirmed_at: f.confirmedAt!.toISOString(),
      last_used_at: f.lastUsedAt ? f.lastUsedAt.toISOString() : null,
    })),
    recovery_codes_left: codes?.left ?? 0,
    passkeys_enabled: passkeysEnabled,
    settings: {
      password_min_length: configValue(settingKeys.password_min_length),
      session_idle_minutes: configValue(settingKeys.session_idle_minutes),
      session_idle_warning_minutes: configValue(settingKeys.session_idle_warning_minutes),
      reauth_window_minutes: window,
      recovery_codes_low_water: configValue(settingKeys.recovery_codes_low_water),
      display_timezone: displayTimeZoneOf(
        configRows.find((row) => row.key === TIMEZONE_KEY)?.value,
      ),
      // Fixed in `password-policy.ts`, the same values `passwordProblem` judges by (GAP-MOD01-27).
      password_max_length: ADMIN_PASSWORD_MAX_LENGTH,
      password_banned_word: BRAND_WORD,
      password_email_name_match_min_length: MIN_LOCAL_PART_MATCH,
    },
    admin: {
      ...adminRow,
      status: admin.status as AdminMe['admin']['status'],
      invited_by: inviter ?? null,
    },
    roles: roles.map((role) => ({
      id: role.id,
      key: role.key,
      name: role.name,
      scope: { kind: role.kind as Scope['kind'], value: role.value },
      expires_at: role.expiresAt ? role.expiresAt.toISOString() : null,
      is_break_glass: role.isBreakGlass,
    })),
    permissions: keys.map((key) => {
      const flag = flagOf.get(key);
      return {
        key,
        is_sensitive: flag?.isSensitive ?? true,
        requires_reason: flag?.requiresReason ?? true,
        requires_approval: flag?.requiresApproval ?? false,
        requires_reauth: flag?.requiresReauth ?? true,
        scopes: effective
          .filter((row) => row.permission_key === key)
          .map((row) => ({ kind: row.scope_kind, value: row.scope_value })),
      };
    }),
    environment,
  };
};
