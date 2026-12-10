import type { Database } from '@1minitman/db';
import { adminUserRoles } from '@1minitman/db/schema';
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

  return { permissions, roles, role, matrix, grants, effectivePermissions };
};

export type RbacReader = ReturnType<typeof createRbacReader>;
