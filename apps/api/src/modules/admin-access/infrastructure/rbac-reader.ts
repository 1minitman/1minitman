import type { Database } from '@1minitman/db';
import { adminAuditLog, adminUserRoles } from '@1minitman/db/schema';
import { and, eq, gt, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { defineKeysetList, type ListPage } from '../../../platform/pagination';
import type { ScopeKind } from '../domain/scope';

// The reads of A05 (MOD-01-API-07, `roles.read`): the catalogue, roles, one role, the matrix,
// grants, and an admin's effective permissions. Roles and the catalogue are small and seeded
// (10 system roles, about 90 permissions), so they come whole; grants are a keyset list.

export type PermissionItem = {
  key: string;
  domain: string;
  description: string;
  is_sensitive: boolean;
  requires_reason: boolean;
  requires_approval: boolean;
  requires_reauth: boolean;
  allowed_scopes: ScopeKind[];
  depends_on: string[];
};

export type RoleItem = {
  id: string;
  key: string;
  name: string;
  description: string;
  is_system: boolean;
  max_holders: number | null;
  permission_count: number;
  /** Admins who hold it now, once each; break-glass grants are not counted (rule 24). */
  holders: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};

export type GrantStatus = 'live' | 'expired' | 'revoked';

export type GrantItem = {
  id: string;
  admin_id: string;
  role_id: string;
  role_key: string;
  scope_kind: ScopeKind;
  scope_value: string | null;
  granted_by: string | null;
  granted_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  is_break_glass: boolean;
  status: GrantStatus;
};

const iso = (value: Date | string | null) =>
  value === null ? null : new Date(value).toISOString();

/** `GET /grants`: newest first. */
export const grantList = defineKeysetList({
  list: 'admin.grants',
  sorts: {
    'granted_at:desc': { column: adminUserRoles.grantedAt, kind: 'timestamp', direction: 'desc' },
  },
  formerly: { 'granted_at:desc': 'granted_at' },
  id: adminUserRoles.id,
});

/**
 * `GET /roles/{role_id}/history` (TRX-183): by `created_at` then the bigint id, as `GET /audit`.
 * Each of its three conditions is a `(target_type, target_id)` lookup on idx_audit_target.
 */
export const roleHistoryList = defineKeysetList({
  list: 'admin.role_history',
  sorts: {
    'created_at:desc': { column: adminAuditLog.createdAt, kind: 'timestamp', direction: 'desc' },
    'created_at:asc': { column: adminAuditLog.createdAt, kind: 'timestamp', direction: 'asc' },
  },
  id: adminAuditLog.id,
  idKind: 'bigint',
});

/**
 * The `before` and `after` fields the history shows: those the role and grant executors and the
 * approval requests write in plain (rbac-executors.ts, approval-engine.ts). Any other field stays
 * behind `audit.read` (TRX-183).
 */
export const ROLE_HISTORY_FIELDS = [
  'id',
  'key',
  'name',
  'description',
  'max_holders',
  'permissions',
  'added',
  'removed',
  'source_role_id',
  'archived_at',
  'role_id',
  'scope_kind',
  'scope_value',
  'expires_at',
  'revoked_at',
  'revoked_by',
  'replaces',
  'status',
  'approver_id',
] as const;

const shownFields = (value: unknown): Record<string, unknown> | null => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    ROLE_HISTORY_FIELDS.filter((key) => Object.hasOwn(record, key)).map((key) => [
      key,
      record[key],
    ]),
  );
};

export type RoleHistoryItem = {
  id: string;
  created_at: string;
  actor_kind: 'admin' | 'system' | 'member';
  admin_id: string | null;
  admin_display_name: string | null;
  action: string;
  target_type: 'admin_role' | 'admin_user_role' | 'admin_user';
  target_id: string | null;
  grantee_id: string | null;
  grantee_display_name: string | null;
  reason: string | null;
  approval_id: string | null;
  /** The admin who asked for `approval_id`, in any state; null without one (TRX-195). */
  requester_display_name: string | null;
  /** The admin who approved `approval_id`; null when none did (TRX-195, GAP-MOD01-60). */
  approver_display_name: string | null;
  /** A `role.clone` row's source role, while it exists; null on every other row (TRX-195). */
  source_role_name: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};

/**
 * The approval states that follow an approval: the request was approved, then executed or failed
 * on execution (a `failed` request keeps its decider and may be retried). `rejected` also has a
 * decider, who did not approve it.
 */
const APPROVED_STATES = sql`'approved', 'executed', 'failed'`;

/**
 * A list of uuids as one `text[]` parameter (an array literal), so a role with many grants never
 * meets PostgreSQL's 65,535 parameters to a statement. Only uuids are passed: no commas, quotes or
 * braces to escape.
 */
export const uuidTextArray = (values: readonly string[]) => {
  if (values.some((value) => !/^[0-9a-f-]{36}$/i.test(value))) {
    throw new Error('uuidTextArray takes uuids only');
  }
  return sql`${`{${values.join(',')}}`}::text[]`;
};

const roleColumns = sql`
  r.id, r.key, r.name, r.description, r.is_system, r.max_holders, r.created_by, r.created_at,
  r.updated_at, r.archived_at,
  (SELECT count(*)::int FROM admin_role_permissions rp WHERE rp.role_id = r.id) AS permission_count,
  (SELECT count(DISTINCT ur.admin_id)::int FROM admin_user_roles ur
    WHERE ur.role_id = r.id AND ur.revoked_at IS NULL AND NOT ur.is_break_glass
      AND (ur.expires_at IS NULL OR ur.expires_at > now())) AS holders`;

type RoleRecord = Omit<RoleItem, 'created_at' | 'updated_at' | 'archived_at'> & {
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
};

const roleItem = (row: RoleRecord): RoleItem => ({
  id: row.id,
  key: row.key,
  name: row.name,
  description: row.description,
  is_system: row.is_system,
  max_holders: row.max_holders,
  permission_count: row.permission_count,
  holders: row.holders,
  created_by: row.created_by,
  created_at: iso(row.created_at) ?? '',
  updated_at: iso(row.updated_at) ?? '',
  archived_at: iso(row.archived_at),
});

export const createRbacReader = (database: Database) => {
  const { db } = database;

  const permissions = async (): Promise<PermissionItem[]> => [
    ...(await db.execute<PermissionItem>(sql`
      SELECT key, domain, description, is_sensitive, requires_reason, requires_approval,
             requires_reauth, allowed_scopes::text[] AS allowed_scopes, depends_on
      FROM admin_permissions ORDER BY key`)),
  ];

  const roles = async (): Promise<RoleItem[]> =>
    (
      await db.execute<RoleRecord>(sql`SELECT ${roleColumns} FROM admin_roles r ORDER BY r.key`)
    ).map(roleItem);

  /** One role with its permissions; `scopable` when a permission allows more than global. */
  const role = async (roleId: string) => {
    const [row] = await db.execute<RoleRecord>(
      sql`SELECT ${roleColumns} FROM admin_roles r WHERE r.id = ${roleId}::uuid`,
    );
    if (!row) return null;
    const granted = await db.execute<{ key: string; allowed_scopes: ScopeKind[] }>(sql`
      SELECT p.key, p.allowed_scopes::text[] AS allowed_scopes
      FROM admin_role_permissions rp JOIN admin_permissions p ON p.key = rp.permission_key
      WHERE rp.role_id = ${roleId}::uuid ORDER BY p.key`);
    return {
      ...roleItem(row),
      permissions: granted.map((permission) => ({
        key: permission.key,
        allowed_scopes: permission.allowed_scopes,
        scopable: permission.allowed_scopes.some((scope) => scope !== 'global'),
      })),
    };
  };

  /** Every role against every permission: the keys each role holds. */
  const matrix = async () => {
    const [catalogue, rows, cells] = await Promise.all([
      db.execute<{ key: string }>(sql`SELECT key FROM admin_permissions ORDER BY key`),
      db.execute<{
        id: string;
        key: string;
        name: string;
        is_system: boolean;
        archived_at: Date | null;
      }>(sql`SELECT id, key, name, is_system, archived_at FROM admin_roles ORDER BY key`),
      db.execute<{ role_id: string; permission_key: string }>(
        sql`SELECT role_id, permission_key FROM admin_role_permissions ORDER BY permission_key`,
      ),
    ]);
    return {
      permissions: catalogue.map((row) => row.key),
      roles: rows.map((row) => ({
        id: row.id,
        key: row.key,
        name: row.name,
        is_system: row.is_system,
        archived_at: iso(row.archived_at),
        permissions: cells
          .filter((cell) => cell.role_id === row.id)
          .map((cell) => cell.permission_key),
      })),
    };
  };

  const statusOf = (column: typeof adminUserRoles, status: GrantStatus, at: Date): SQL =>
    (status === 'revoked'
      ? isNotNull(column.revokedAt)
      : status === 'expired'
        ? and(isNull(column.revokedAt), isNotNull(column.expiresAt), lte(column.expiresAt, at))
        : and(
            isNull(column.revokedAt),
            or(isNull(column.expiresAt), gt(column.expiresAt, at)),
          )) as SQL;

  const grants = async (
    query: { limit: number; cursor?: string; sort: string },
    filter: { adminId?: string; roleId?: string; status?: GrantStatus },
  ): Promise<ListPage & { items: GrantItem[] }> => {
    const at = new Date();
    const page = grantList.plan(query);
    const conditions: (SQL | undefined)[] = [page.where];
    if (filter.adminId) conditions.push(eq(adminUserRoles.adminId, filter.adminId));
    if (filter.roleId) conditions.push(eq(adminUserRoles.roleId, filter.roleId));
    if (filter.status) conditions.push(statusOf(adminUserRoles, filter.status, at));
    const rows = await db
      .select({
        id: adminUserRoles.id,
        adminId: adminUserRoles.adminId,
        roleId: adminUserRoles.roleId,
        roleKey: sql<string>`(SELECT key FROM admin_roles WHERE id = ${adminUserRoles.roleId})`,
        scopeKind: adminUserRoles.scopeKind,
        scopeValue: adminUserRoles.scopeValue,
        grantedBy: adminUserRoles.grantedBy,
        grantedAt: adminUserRoles.grantedAt,
        expiresAt: adminUserRoles.expiresAt,
        revokedAt: adminUserRoles.revokedAt,
        revokedBy: adminUserRoles.revokedBy,
        isBreakGlass: adminUserRoles.isBreakGlass,
        cursor_key: page.key,
      })
      .from(adminUserRoles)
      .where(and(...conditions))
      .orderBy(...page.orderBy)
      .limit(page.fetch);
    return page.toResponse(rows, (row) => ({
      id: row.id,
      admin_id: row.adminId,
      role_id: row.roleId,
      role_key: row.roleKey,
      scope_kind: row.scopeKind,
      scope_value: row.scopeValue,
      granted_by: row.grantedBy,
      granted_at: row.grantedAt.toISOString(),
      expires_at: iso(row.expiresAt),
      revoked_at: iso(row.revokedAt),
      revoked_by: row.revokedBy,
      is_break_glass: row.isBreakGlass,
      status: row.revokedAt ? 'revoked' : row.expiresAt && row.expiresAt <= at ? 'expired' : 'live',
    }));
  };

  /**
   * The role's audit rows; null when the role does not exist. The grant ids and grantees are read
   * first, so each condition reaches idx_audit_target with its values in hand.
   */
  const roleHistory = async (
    roleId: string,
    query: { limit: number; cursor?: string; sort: string },
  ): Promise<(ListPage & { items: RoleHistoryItem[] }) | null> => {
    const found = await db.execute(sql`SELECT 1 FROM admin_roles WHERE id = ${roleId}::uuid`);
    if (found.length === 0) return null;
    const grants = await db.execute<{ id: string; admin_id: string }>(sql`
      SELECT id::text AS id, admin_id::text AS admin_id
      FROM admin_user_roles WHERE role_id = ${roleId}::uuid`);
    const grantIds = grants.map((grant) => grant.id);
    const grantees = [...new Set(grants.map((grant) => grant.admin_id))];
    const page = roleHistoryList.plan(query);
    const own = and(
      eq(adminAuditLog.targetType, 'admin_role'),
      eq(adminAuditLog.targetId, roleId),
    ) as SQL;
    const belongs = [own];
    if (grantIds.length > 0) {
      belongs.push(
        and(
          eq(adminAuditLog.targetType, 'admin_user_role'),
          sql`${adminAuditLog.targetId} = ANY(${uuidTextArray(grantIds)})`,
        ) as SQL,
      );
    }
    if (grantees.length > 0) {
      // Only the grant of this role: other actions on the grantee are not the role's history.
      belongs.push(
        and(
          eq(adminAuditLog.targetType, 'admin_user'),
          sql`${adminAuditLog.targetId} = ANY(${uuidTextArray(grantees)})`,
          eq(adminAuditLog.action, 'grant.create'),
          sql`${adminAuditLog.after} ->> 'role_id' = ${roleId}`,
        ) as SQL,
      );
    }
    const granteeId = sql<string | null>`CASE ${adminAuditLog.targetType}
      WHEN 'admin_user' THEN ${adminAuditLog.targetId}::uuid
      WHEN 'admin_user_role' THEN (SELECT g.admin_id FROM admin_user_roles g
                                   WHERE g.id = ${adminAuditLog.targetId}::uuid)
    END`;
    // Three more names, each a primary-key lookup per row of the page, as the actor's (TRX-195):
    // who asked for the row's request, who approved it, and a clone's source role while it
    // exists. Subqueries in the select list run only for the rows the limit keeps; a join would
    // run before the sort. The source id is cast only when it is shaped as a uuid, so an odd
    // value gives null, not an error.
    const requesterName = sql<string | null>`(SELECT u.display_name
      FROM admin_approvals a JOIN admin_users u ON u.id = a.requested_by
      WHERE a.id = ${adminAuditLog.approvalId})`;
    const approverName = sql<string | null>`(SELECT u.display_name
      FROM admin_approvals a JOIN admin_users u ON u.id = a.decided_by
      WHERE a.id = ${adminAuditLog.approvalId} AND a.status IN (${APPROVED_STATES}))`;
    const sourceId = sql`${adminAuditLog.after} ->> 'source_role_id'`;
    const sourceName = sql<string | null>`CASE
      WHEN ${adminAuditLog.action} = 'role.clone'
       AND ${sourceId} ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN (SELECT r.name FROM admin_roles r WHERE r.id = (${sourceId})::uuid)
    END`;
    const rows = await db
      .select({
        id: sql<string>`(${adminAuditLog.id})::text`,
        createdAt: sql<string>`to_char(${adminAuditLog.createdAt} AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        actorKind: adminAuditLog.actorKind,
        adminId: adminAuditLog.adminId,
        adminName: sql<
          string | null
        >`(SELECT u.display_name FROM admin_users u WHERE u.id = ${adminAuditLog.adminId})`,
        action: adminAuditLog.action,
        targetType: adminAuditLog.targetType,
        targetId: adminAuditLog.targetId,
        granteeId,
        granteeName: sql<
          string | null
        >`(SELECT u.display_name FROM admin_users u WHERE u.id = ${granteeId})`,
        reason: adminAuditLog.reason,
        approvalId: adminAuditLog.approvalId,
        requesterName,
        approverName,
        sourceName,
        before: adminAuditLog.before,
        after: adminAuditLog.after,
        cursor_key: page.key,
      })
      .from(adminAuditLog)
      .where(and(or(...belongs), page.where))
      .orderBy(...page.orderBy)
      .limit(page.fetch);
    return page.toResponse(rows, (row) => ({
      id: row.id,
      created_at: row.createdAt,
      actor_kind: row.actorKind,
      admin_id: row.adminId,
      admin_display_name: row.adminName,
      action: row.action,
      target_type: row.targetType as RoleHistoryItem['target_type'],
      target_id: row.targetId,
      grantee_id: row.granteeId,
      grantee_display_name: row.granteeName,
      reason: row.reason,
      approval_id: row.approvalId,
      requester_display_name: row.requesterName,
      approver_display_name: row.approverName,
      source_role_name: row.sourceName,
      before: shownFields(row.before),
      after: shownFields(row.after),
    }));
  };

  /** Rows of `v_admin_effective_permissions`; null when the admin does not exist. */
  const effectivePermissions = async (adminId: string) => {
    const admin = await db.execute(sql`SELECT 1 FROM admin_users WHERE id = ${adminId}::uuid`);
    if (admin.length === 0) return null;
    const rows = await db.execute<{
      permission_key: string;
      scope_kind: ScopeKind;
      scope_value: string | null;
      role_key: string;
    }>(sql`
      SELECT permission_key, scope_kind::text AS scope_kind, scope_value, role_key
      FROM v_admin_effective_permissions WHERE admin_id = ${adminId}::uuid
      ORDER BY permission_key, role_key, scope_kind, scope_value NULLS FIRST`);
    return [...rows];
  };

  return { permissions, roles, role, matrix, grants, roleHistory, effectivePermissions };
};

export type RbacReader = ReturnType<typeof createRbacReader>;
