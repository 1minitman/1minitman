import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type {
  ApprovalCheckRefusal,
  ApprovalExecutor,
  ApprovalRegistry,
} from '../application/approval-registry';

// Roles and grants as approval-gated changes (MOD-01-API-07, rules 25–31; [ADM A05]). Every
// write of A05 is a request the approval engine stores and a second admin approves; these are
// the executors that check and make each change. All need `roles.manage`, a global-only
// permission, so none declares a scope.
//
// Targets and touched fields (the pattern for other modules, coordinator 8 Dec 2026):
// - create and clone: no target; `current` is `{}`; a key taken meanwhile refuses 409
//   `duplicate` when approved.
// - a role's columns, permissions, retirement: `admin_role/<id>`; the touched columns, or the
//   sorted permission set, or `archived_at`.
// - a new grant: `admin_user/<admin_id>`; that admin's live grants of the role.
// - revoke and extend: `admin_user_role/<grant_id>`; `revoked_at` and `expires_at`.

export const ROLES_PERMISSION = 'roles.manage';
/** The key of "second super admin grant: at most N days" (migration 0009). */
export const SUPER_ADMIN_SECOND_GRANT_KEY = 'admin.super_admin_second_grant_max_days';
export const SUPER_ADMIN_ROLE = 'super_admin';

export const ROLE_KEY = /^[a-z_]{3,40}$/;
export const ROLE_NAME = { min: 2, max: 60 } as const;
export const ROLE_DESCRIPTION = { min: 10, max: 500 } as const;
/** `admin_roles.max_holders` is a smallint above zero. */
export const MAX_HOLDERS = { min: 1, max: 32767 } as const;

/** Scope kinds a grant may have; `own` is not used at launch (DEC-010). */
export const GRANT_SCOPE_KINDS = ['global', 'country', 'city', 'queue'] as const;
export type GrantScopeKind = (typeof GRANT_SCOPE_KINDS)[number];

const field = (path: string, code: string, message: string): ApprovalCheckRefusal => ({
  code: 'validation',
  details: { errors: [{ path, code, message }] },
});
const illegal = (detail: string, extra: Record<string, unknown> = {}): ApprovalCheckRefusal => ({
  code: 'illegal_state',
  details: { detail, ...extra },
});

const isText = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.trim() === value && value.length >= min && value.length <= max;

const isHolders = (value: unknown): value is number | null =>
  value === null ||
  (typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MAX_HOLDERS.min &&
    value <= MAX_HOLDERS.max);

const sortedKeys = (value: unknown): string[] | null => {
  if (!Array.isArray(value) || !value.every((key) => typeof key === 'string')) return null;
  return [...new Set(value as string[])].sort();
};

const iso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

type RoleRow = {
  id: string;
  key: string;
  name: string;
  description: string;
  is_system: boolean;
  max_holders: number | null;
  archived_at: Date | string | null;
};

const roleOf = async (tx: Tx, roleId: string | null, lock = false): Promise<RoleRow | null> => {
  if (!roleId) return null;
  const rows = await tx.execute<RoleRow>(sql`
    SELECT id, key, name, description, is_system, max_holders, archived_at
    FROM admin_roles WHERE id = ${roleId}::uuid
    ${lock ? sql`FOR UPDATE` : sql``}`);
  return rows[0] ?? null;
};

const permissionsOf = async (tx: Tx, roleId: string, lock = false): Promise<string[]> => {
  const rows = await tx.execute<{ permission_key: string }>(sql`
    SELECT permission_key FROM admin_role_permissions WHERE role_id = ${roleId}::uuid
    ORDER BY permission_key ${lock ? sql`FOR UPDATE` : sql``}`);
  return rows.map((row) => row.permission_key);
};

/** The catalogue rows of `keys`; unknown keys are missing from the answer. */
const catalogueOf = async (tx: Tx, keys: readonly string[]) =>
  keys.length === 0
    ? []
    : await tx.execute<{ key: string; depends_on: string[]; allowed_scopes: string[] }>(sql`
        SELECT key, depends_on, allowed_scopes::text[] AS allowed_scopes FROM admin_permissions
        WHERE key = ANY(${toTextArray(keys)})`);

/** A bound `text[]` parameter. */
const toTextArray = (values: readonly string[]) =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

/**
 * Every key must exist, and every key's `depends_on` must be in the set too: the console
 * selects dependencies, the API never adds them (coordinator, 8 Dec 2026).
 */
const permissionsProblem = async (
  tx: Tx,
  keys: readonly string[],
): Promise<ApprovalCheckRefusal | null> => {
  const rows = await catalogueOf(tx, keys);
  const known = new Set(rows.map((row) => row.key));
  const unknown = keys.filter((key) => !known.has(key));
  if (unknown.length > 0) {
    return field('permissions', 'not_allowed', `unknown permissions: ${unknown.join(', ')}`);
  }
  const chosen = new Set(keys);
  const missing = [
    ...new Set(rows.flatMap((row) => row.depends_on.filter((key) => !chosen.has(key)))),
  ].sort();
  if (missing.length > 0) {
    return field('permissions', 'required', `missing dependencies: ${missing.join(', ')}`);
  }
  return null;
};

/** Rule 26: system roles are never renamed, retired or edited; they are cloned. */
const editable = (role: RoleRow | null): ApprovalCheckRefusal | null => {
  if (!role) return { code: 'not_found' };
  if (role.is_system) return illegal('a system role cannot be changed; clone it');
  return null;
};

/** Does `adminId` hold `roleId` now (any scope, break-glass too)? */
const holdsRole = async (tx: Tx, adminId: string, roleId: string): Promise<boolean> => {
  const rows = await tx.execute(sql`
    SELECT 1 FROM admin_user_roles
    WHERE admin_id = ${adminId}::uuid AND role_id = ${roleId}::uuid
      AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
    LIMIT 1`);
  return rows.length > 0;
};

// Roles.

type NewRole = {
  key: string;
  name: string;
  description: string;
  max_holders: number | null;
  permissions: string[];
  /** Clone only: the role it was copied from, for the audit row. */
  source_role_id?: string;
};

const parseNewRole = (change: unknown, clone: boolean): NewRole | null => {
  const value = change as Partial<NewRole> | null;
  const permissions = sortedKeys(value?.permissions);
  if (
    !value ||
    typeof value.key !== 'string' ||
    !ROLE_KEY.test(value.key) ||
    !isText(value.name, ROLE_NAME.min, ROLE_NAME.max) ||
    !isText(value.description, ROLE_DESCRIPTION.min, ROLE_DESCRIPTION.max) ||
    !isHolders(value.max_holders ?? null) ||
    !permissions ||
    (clone && typeof value.source_role_id !== 'string')
  ) {
    return null;
  }
  return {
    key: value.key,
    name: value.name,
    description: value.description,
    max_holders: value.max_holders ?? null,
    permissions,
    ...(clone ? { source_role_id: value.source_role_id as string } : {}),
  };
};

const keyTaken = async (tx: Tx, key: string) =>
  (await tx.execute(sql`SELECT 1 FROM admin_roles WHERE key = ${key} LIMIT 1`)).length > 0;

const newRoleExecutor = (action: 'role.create' | 'role.clone'): ApprovalExecutor<NewRole> => ({
  action,
  permissionKey: ROLES_PERMISSION,
  targetType: 'admin_role',
  parse: (change) => parseNewRole(change, action === 'role.clone'),
  current: () => Promise.resolve({}),
  async check(tx, _targetId, change) {
    if (await keyTaken(tx, change.key))
      return { code: 'duplicate', details: { detail: 'a role with this key exists' } };
    return permissionsProblem(tx, change.permissions);
  },
  async execute(tx, { change, requestedBy }) {
    // Checked again here as part of the change: a key taken since approval is a failure.
    if (await keyTaken(tx, change.key)) throw new ProblemError('duplicate');
    const [role] = await tx.execute<{ id: string }>(sql`
      INSERT INTO admin_roles (key, name, description, max_holders, created_by)
      VALUES (${change.key}, ${change.name}, ${change.description}, ${change.max_holders},
              ${requestedBy}::uuid)
      RETURNING id`);
    for (const key of change.permissions) {
      await tx.execute(sql`
        INSERT INTO admin_role_permissions (role_id, permission_key, granted_by)
        VALUES (${role?.id}::uuid, ${key}, ${requestedBy}::uuid)`);
    }
    return {
      before: null,
      after: { id: role?.id, ...change },
      plain: ['id', 'key', 'name', 'description', 'max_holders', 'permissions', 'source_role_id'],
      // The request named no role: it names the one made (TRX-178).
      ...(role ? { createdId: role.id } : {}),
    };
  },
});

type RoleEdit = {
  name?: string;
  description?: string;
  max_holders?: number | null;
};

const roleUpdateExecutor: ApprovalExecutor<RoleEdit> = {
  action: 'role.update',
  permissionKey: ROLES_PERMISSION,
  targetType: 'admin_role',
  parse(change) {
    const value = change as RoleEdit | null;
    if (!value || typeof value !== 'object') return null;
    const edit: RoleEdit = {};
    if ('name' in value) {
      if (!isText(value.name, ROLE_NAME.min, ROLE_NAME.max)) return null;
      edit.name = value.name;
    }
    if ('description' in value) {
      if (!isText(value.description, ROLE_DESCRIPTION.min, ROLE_DESCRIPTION.max)) return null;
      edit.description = value.description;
    }
    if ('max_holders' in value) {
      if (!isHolders(value.max_holders ?? null)) return null;
      edit.max_holders = value.max_holders ?? null;
    }
    return Object.keys(edit).length > 0 ? edit : null;
  },
  async current(tx, targetId, change) {
    const role = await roleOf(tx, targetId, true);
    if (!role) return null;
    return Object.fromEntries(
      Object.keys(change).map((column) => [column, role[column as keyof RoleRow]]),
    );
  },
  check: async (tx, targetId) => editable(await roleOf(tx, targetId)),
  async execute(tx, { targetId, change }) {
    const role = await roleOf(tx, targetId, true);
    await tx.execute(sql`
      UPDATE admin_roles SET
        name = ${'name' in change ? change.name : sql`name`},
        description = ${'description' in change ? change.description : sql`description`},
        max_holders = ${'max_holders' in change ? change.max_holders : sql`max_holders`}
      WHERE id = ${targetId}::uuid`);
    const before = Object.fromEntries(
      Object.keys(change).map((column) => [column, role?.[column as keyof RoleRow] ?? null]),
    );
    return { before, after: { ...change }, plain: ['name', 'description', 'max_holders'] };
  },
};

const rolePermissionsExecutor: ApprovalExecutor<{ permissions: string[] }> = {
  action: 'role.permissions.set',
  permissionKey: ROLES_PERMISSION,
  targetType: 'admin_role',
  parse(change) {
    const permissions = sortedKeys((change as { permissions?: unknown } | null)?.permissions);
    return permissions ? { permissions } : null;
  },
  async current(tx, targetId) {
    const role = await roleOf(tx, targetId, true);
    if (!role) return null;
    return { permissions: await permissionsOf(tx, role.id, true) };
  },
  async check(tx, targetId, change) {
    const role = await roleOf(tx, targetId);
    const refusal = editable(role);
    if (refusal) return refusal;
    if (role?.archived_at) return illegal('the role is retired; restore it first');
    return permissionsProblem(tx, change.permissions);
  },
  // Rule 28: nobody changes the permissions of a role they hold.
  barred: (tx, adminId, targetId) => holdsRole(tx, adminId, targetId ?? ''),
  async execute(tx, { targetId, change, requestedBy }) {
    const before = await permissionsOf(tx, targetId ?? '', true);
    const added = change.permissions.filter((key) => !before.includes(key));
    const removed = before.filter((key) => !change.permissions.includes(key));
    if (removed.length > 0) {
      await tx.execute(sql`
        DELETE FROM admin_role_permissions
        WHERE role_id = ${targetId}::uuid AND permission_key = ANY(${toTextArray(removed)})`);
    }
    for (const key of added) {
      await tx.execute(sql`
        INSERT INTO admin_role_permissions (role_id, permission_key, granted_by)
        VALUES (${targetId}::uuid, ${key}, ${requestedBy}::uuid)`);
    }
    return {
      before: { permissions: before },
      after: { permissions: change.permissions, added, removed },
      plain: ['permissions', 'added', 'removed'],
    };
  },
};

const archiveExecutor = (
  action: 'role.retire' | 'role.restore',
): ApprovalExecutor<Record<string, never>> => ({
  action,
  permissionKey: ROLES_PERMISSION,
  targetType: 'admin_role',
  parse: (change) => (change && typeof change === 'object' ? {} : null),
  async current(tx, targetId) {
    const role = await roleOf(tx, targetId, true);
    return role ? { archived_at: iso(role.archived_at) } : null;
  },
  async check(tx, targetId) {
    const role = await roleOf(tx, targetId);
    const refusal = editable(role);
    if (refusal) return refusal;
    if (action === 'role.retire' && role?.archived_at) return illegal('the role is retired');
    if (action === 'role.restore' && !role?.archived_at) return illegal('the role is not retired');
    return null;
  },
  async execute(tx, { targetId }) {
    const role = await roleOf(tx, targetId, true);
    // Rule 31: the view joins on `archived_at IS NULL`, so the permissions go at once.
    const [row] = await tx.execute<{ archived_at: Date | null }>(sql`
      UPDATE admin_roles
      SET archived_at = ${action === 'role.retire' ? sql`now()` : sql`NULL`}
      WHERE id = ${targetId}::uuid RETURNING archived_at`);
    return {
      before: { archived_at: iso(role?.archived_at) },
      after: { archived_at: iso(row?.archived_at) },
      plain: ['archived_at'],
    };
  },
});

// Grants.

export type NewGrant = {
  role_id: string;
  /** `own` only so that `check` refuses it by name. */
  scope_kind: GrantScopeKind | 'own';
  scope_value: string | null;
  expires_at: string | null;
};

type GrantRow = {
  id: string;
  admin_id: string;
  role_id: string;
  scope_kind: string;
  scope_value: string | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  is_break_glass: boolean;
};

const grantOf = async (tx: Tx, grantId: string | null, lock = false): Promise<GrantRow | null> => {
  if (!grantId) return null;
  const rows = await tx.execute<GrantRow>(sql`
    SELECT id, admin_id, role_id, scope_kind::text AS scope_kind, scope_value, expires_at,
           revoked_at, is_break_glass
    FROM admin_user_roles WHERE id = ${grantId}::uuid ${lock ? sql`FOR UPDATE` : sql``}`);
  const row = rows[0];
  if (!row) return null;
  // A raw `execute` answers timestamps as text: compared with a Date, text is always false.
  const at = (value: Date | string | null) => (value === null ? null : new Date(value));
  return { ...row, expires_at: at(row.expires_at), revoked_at: at(row.revoked_at) };
};

/** The admins who hold `roleId` now, counted once each; break-glass grants do not count (rule 24). */
const holderCount = async (tx: Tx, roleId: string): Promise<number> => {
  const [row] = await tx.execute<{ used: number }>(sql`
    SELECT count(DISTINCT admin_id)::int AS used FROM admin_user_roles
    WHERE role_id = ${roleId}::uuid AND revoked_at IS NULL AND NOT is_break_glass
      AND (expires_at IS NULL OR expires_at > now())`);
  return row?.used ?? 0;
};

/** Is `adminId` counted among the role's holders now (live, not break-glass)? */
const countedHolder = async (tx: Tx, adminId: string, roleId: string): Promise<boolean> => {
  const rows = await tx.execute(sql`
    SELECT 1 FROM admin_user_roles
    WHERE admin_id = ${adminId}::uuid AND role_id = ${roleId}::uuid AND NOT is_break_glass
      AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
    LIMIT 1`);
  return rows.length > 0;
};

/**
 * Rule 27: the role's `max_holders` against the admins who hold it now. An admin who already
 * holds the role (another scope, or the grant being extended) takes no new place; one who holds
 * it only by break-glass does, since break-glass grants are not counted.
 */
const holdersProblem = async (
  tx: Tx,
  role: RoleRow,
  adminId: string,
): Promise<ApprovalCheckRefusal | null> => {
  if (role.max_holders === null) return null;
  // Serialises grants of one role, so two approvals cannot both take the last place.
  await tx.execute(sql`SELECT 1 FROM admin_roles WHERE id = ${role.id}::uuid FOR UPDATE`);
  if (await countedHolder(tx, adminId, role.id)) return null;
  const used = await holderCount(tx, role.id);
  if (used < role.max_holders) return null;
  return illegal('the role has as many holders as it allows', {
    limit: role.max_holders,
    used,
  });
};

/**
 * The second super admin (coordinator, 8 Dec 2026): a `super_admin` grant made while another
 * admin holds a live one must expire within `admin.super_admin_second_grant_max_days`.
 * Break-glass grants are not made here and have their own 4 h CHECK.
 */
const secondSuperAdminProblem = async (
  tx: Tx,
  role: RoleRow,
  adminId: string,
  expiresAt: string | null,
): Promise<ApprovalCheckRefusal | null> => {
  if (role.key !== SUPER_ADMIN_ROLE) return null;
  const others = await tx.execute(sql`
    SELECT 1 FROM admin_user_roles
    WHERE role_id = ${role.id}::uuid AND admin_id <> ${adminId}::uuid AND revoked_at IS NULL
      AND NOT is_break_glass AND (expires_at IS NULL OR expires_at > now())
    LIMIT 1`);
  if (others.length === 0) return null;
  const [config] = await tx.execute<{
    value: unknown;
    min_value: string | null;
    max_value: string | null;
  }>(sql`
    SELECT value, min_value, max_value FROM remote_config
    WHERE key = ${SUPER_ADMIN_SECOND_GRANT_KEY}`);
  const days = Number(config?.value);
  if (
    !config ||
    !Number.isInteger(days) ||
    days <= 0 ||
    (config.min_value !== null && days < Number(config.min_value)) ||
    (config.max_value !== null && days > Number(config.max_value))
  ) {
    return { code: 'dependency_unavailable' };
  }
  const limit = new Date(Date.now() + days * 86_400_000);
  if (expiresAt === null || new Date(expiresAt) > limit) {
    return field(
      'expires_at',
      'out_of_range',
      `a second super admin grant expires within ${days} days`,
    );
  }
  return null;
};

/** Rule 29 as decided (coordinator, 8 Dec 2026), and the scope value must exist. */
const scopeProblem = async (
  tx: Tx,
  roleId: string,
  kind: GrantScopeKind,
  value: string | null,
): Promise<ApprovalCheckRefusal | null> => {
  if (kind === 'global') return null;
  // At least one permission of the role allows the kind. The others are inert under this
  // grant: a non-scoped route accepts a permission only in global scope (rule 2).
  // P-1043 (TRX-819), ruling (ii): this is the rule migration 0312's guard applies to live city
  // grants; a role whose every permission lost city (the case and report keys) is refused here.
  // The case and report queues match no city scope, so a mixed role's grant gives them nothing.
  const allowing = await tx.execute(sql`
    SELECT 1 FROM admin_role_permissions rp
    JOIN admin_permissions p ON p.key = rp.permission_key
    WHERE rp.role_id = ${roleId}::uuid AND ${kind}::scope_kind_t = ANY(p.allowed_scopes)
    LIMIT 1`);
  if (allowing.length === 0) {
    return field(
      'scope_kind',
      'not_allowed',
      'no permission of the role can be held in this scope',
    );
  }
  const exists =
    kind === 'country'
      ? sql`SELECT 1 FROM countries WHERE iso2::text = ${value}`
      : kind === 'city'
        ? sql`SELECT 1 FROM cities WHERE id::text = ${value}`
        : sql`SELECT 1 FROM unnest(enum_range(NULL::case_kind_t)) AS q(v) WHERE v::text = ${value}`;
  if ((await tx.execute(exists)).length === 0) {
    return field('scope_value', 'not_allowed', `no such ${kind}`);
  }
  return null;
};

const adminStatusProblem = async (
  tx: Tx,
  adminId: string,
): Promise<ApprovalCheckRefusal | null> => {
  const [admin] = await tx.execute<{ status: string; is_break_glass: boolean }>(sql`
    SELECT status::text AS status, is_break_glass FROM admin_users WHERE id = ${adminId}::uuid`);
  if (!admin) return { code: 'not_found' };
  // Invited is allowed: the role waits for the invite to be accepted.
  if (admin.status === 'suspended' || admin.status === 'deactivated') {
    return illegal(`the admin is ${admin.status}`);
  }
  // The break-glass account holds only its 4-hour break-glass grant (MOD-01-API-09 (c),
  // TRX-123): a plain grant would outlive the close.
  if (admin.is_break_glass) {
    return illegal('the break-glass account holds only its break-glass grant', {
      cause: 'break_glass',
    });
  }
  return null;
};

const liveGrantsOf = async (tx: Tx, adminId: string, roleId: string) =>
  (
    await tx.execute<{
      scope_kind: string;
      scope_value: string | null;
      expires_at: Date | null;
    }>(sql`
      SELECT scope_kind::text AS scope_kind, scope_value, expires_at FROM admin_user_roles
      WHERE admin_id = ${adminId}::uuid AND role_id = ${roleId}::uuid AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > now())
      ORDER BY scope_kind, scope_value NULLS FIRST
      FOR UPDATE`)
  ).map((row) => ({
    scope_kind: row.scope_kind,
    scope_value: row.scope_value,
    expires_at: iso(row.expires_at),
  }));

/** A grant as a request carries it; null when malformed. */
export const parseGrant = (change: unknown): NewGrant | null => {
  const value = change as Partial<NewGrant> | null;
  if (!value || typeof value.role_id !== 'string') return null;
  // `own` parses so that `check` can refuse it by name (DEC-010), not as a malformed change.
  const kind = value.scope_kind === 'own' ? 'own' : value.scope_kind;
  if (kind !== 'own' && !GRANT_SCOPE_KINDS.includes(kind as GrantScopeKind)) return null;
  const global = kind === 'global' || kind === 'own';
  const scopeValue = value.scope_value ?? null;
  if (global !== (scopeValue === null)) return null;
  if (scopeValue !== null && !isText(scopeValue, 1, 100)) return null;
  const expires = value.expires_at ?? null;
  if (expires !== null && iso(expires) === null) return null;
  return {
    role_id: value.role_id,
    scope_kind: kind as GrantScopeKind | 'own',
    scope_value: scopeValue,
    expires_at: expires === null ? null : iso(expires),
  };
};

/**
 * The grant rules for an invite's initial roles (MOD-01-API-08, TRX-120; [ADM A08] "scope per
 * A05 rule 7"): the rules of `grant.create` that do not depend on an existing admin. `adminId`
 * is the deactivated admin being re-invited, or null for a new one; neither holds a live grant.
 */
export const inviteGrantProblem = async (
  tx: Tx,
  adminId: string | null,
  change: NewGrant,
): Promise<ApprovalCheckRefusal | null> => {
  if (change.scope_kind === 'own') {
    return field('roles', 'not_allowed', 'own is not a scope a grant can have');
  }
  const role = await roleOf(tx, change.role_id);
  if (!role) return field('roles', 'not_allowed', 'no such role');
  if (role.archived_at) return illegal('the role is retired');
  if (change.expires_at !== null && new Date(change.expires_at) <= new Date()) {
    return field('roles', 'out_of_range', 'the expiry is in the past');
  }
  // The nil uuid names no admin: every holder counts as another one.
  const holder = adminId ?? '00000000-0000-0000-0000-000000000000';
  return (
    (await scopeProblem(tx, role.id, change.scope_kind, change.scope_value)) ??
    (await secondSuperAdminProblem(tx, role, holder, change.expires_at)) ??
    (await holdersProblem(tx, role, holder))
  );
};

const grantCreateExecutor: ApprovalExecutor<NewGrant> = {
  action: 'grant.create',
  permissionKey: ROLES_PERMISSION,
  targetType: 'admin_user',
  parse: parseGrant,
  async current(tx, targetId, change) {
    // The admin row is the lock (rule 34): a first grant has no grant row to lock, so without
    // it two approvals for one admin both read "no grants" and both insert. NO KEY UPDATE
    // serialises them without blocking other tables' inserts that reference the admin.
    const admin = await tx.execute(
      sql`SELECT 1 FROM admin_users WHERE id = ${targetId}::uuid FOR NO KEY UPDATE`,
    );
    if (admin.length === 0) return null;
    return { grants: await liveGrantsOf(tx, targetId ?? '', change.role_id) };
  },
  async check(tx, targetId, change) {
    if (change.scope_kind === 'own') {
      return field('scope_kind', 'not_allowed', 'own is not a scope a grant can have');
    }
    const adminId = targetId ?? '';
    const status = await adminStatusProblem(tx, adminId);
    if (status) return status;
    const role = await roleOf(tx, change.role_id);
    if (!role) return field('role_id', 'not_allowed', 'no such role');
    if (role.archived_at) return illegal('the role is retired');
    if (change.expires_at !== null && new Date(change.expires_at) <= new Date()) {
      return field('expires_at', 'out_of_range', 'the expiry is in the past');
    }
    const [duplicate] = await tx.execute<{ live: boolean }>(sql`
      SELECT (expires_at IS NULL OR expires_at > now()) AS live FROM admin_user_roles
      WHERE admin_id = ${adminId}::uuid AND role_id = ${role.id}::uuid
        AND scope_kind = ${change.scope_kind}::scope_kind_t
        AND coalesce(scope_value, '') = ${change.scope_value ?? ''} AND revoked_at IS NULL
      ORDER BY 1 DESC LIMIT 1`);
    if (duplicate?.live) {
      return { code: 'duplicate', details: { detail: 'the admin holds this role in this scope' } };
    }
    // An expired grant still holds its place until revoked (`uq_admin_user_role_live`).
    if (duplicate) {
      return {
        code: 'duplicate',
        details: { detail: 'an expired grant of this role in this scope must be revoked first' },
      };
    }
    return (
      (await scopeProblem(tx, role.id, change.scope_kind, change.scope_value)) ??
      (await secondSuperAdminProblem(tx, role, adminId, change.expires_at)) ??
      (await holdersProblem(tx, role, adminId))
    );
  },
  // Rule 28: nobody changes their own grants.
  barred: (_tx, adminId, targetId) => Promise.resolve(adminId === targetId),
  async execute(tx, { targetId, change, requestedBy }) {
    const [grant] = await tx.execute<{ id: string }>(sql`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, scope_value, granted_by, expires_at)
      VALUES (${targetId}::uuid, ${change.role_id}::uuid, ${change.scope_kind}::scope_kind_t,
              ${change.scope_value}, ${requestedBy}::uuid, ${change.expires_at}::timestamptz)
      RETURNING id`);
    return {
      before: null,
      after: { id: grant?.id, ...change },
      plain: ['id', 'role_id', 'scope_kind', 'scope_value', 'expires_at'],
    };
  },
};

const grantFields = (grant: GrantRow) => ({
  revoked_at: iso(grant.revoked_at),
  expires_at: iso(grant.expires_at),
});

const grantRevokeExecutor: ApprovalExecutor<Record<string, never>> = {
  action: 'grant.revoke',
  permissionKey: ROLES_PERMISSION,
  targetType: 'admin_user_role',
  parse: (change) => (change && typeof change === 'object' ? {} : null),
  async current(tx, targetId) {
    const grant = await grantOf(tx, targetId, true);
    return grant ? grantFields(grant) : null;
  },
  async check(tx, targetId) {
    const grant = await grantOf(tx, targetId);
    if (!grant) return { code: 'not_found' };
    if (grant.revoked_at) return illegal('the grant is revoked');
    return null;
  },
  barred: async (tx, adminId, targetId) => (await grantOf(tx, targetId))?.admin_id === adminId,
  async execute(tx, { targetId, requestedBy }) {
    const grant = await grantOf(tx, targetId, true);
    const [row] = await tx.execute<{ revoked_at: Date }>(sql`
      UPDATE admin_user_roles SET revoked_at = now(), revoked_by = ${requestedBy}::uuid
      WHERE id = ${targetId}::uuid RETURNING revoked_at`);
    return {
      before: grant ? grantFields(grant) : null,
      after: { revoked_at: iso(row?.revoked_at), revoked_by: requestedBy },
      plain: ['revoked_at', 'expires_at', 'revoked_by'],
    };
  },
};

const grantExtendExecutor: ApprovalExecutor<{ expires_at: string }> = {
  action: 'grant.extend',
  permissionKey: ROLES_PERMISSION,
  targetType: 'admin_user_role',
  parse(change) {
    const expires = iso((change as { expires_at?: unknown } | null)?.expires_at);
    return expires ? { expires_at: expires } : null;
  },
  async current(tx, targetId) {
    const grant = await grantOf(tx, targetId, true);
    return grant ? grantFields(grant) : null;
  },
  async check(tx, targetId, change) {
    const grant = await grantOf(tx, targetId);
    if (!grant) return { code: 'not_found' };
    if (grant.revoked_at) return illegal('the grant is revoked');
    if (grant.expires_at && grant.expires_at <= new Date()) return illegal('the grant has expired');
    if (grant.is_break_glass) return illegal('a break-glass grant cannot be extended');
    // Shortening is a revoke; a grant with no expiry cannot be extended.
    if (!grant.expires_at || new Date(change.expires_at) <= grant.expires_at) {
      return field(
        'expires_at',
        'out_of_range',
        'the new expiry must be later than the current one',
      );
    }
    const role = await roleOf(tx, grant.role_id);
    if (!role) return { code: 'not_found' };
    if (role.archived_at) return illegal('the role is retired');
    return (
      (await secondSuperAdminProblem(tx, role, grant.admin_id, change.expires_at)) ??
      (await holdersProblem(tx, role, grant.admin_id))
    );
  },
  barred: async (tx, adminId, targetId) => (await grantOf(tx, targetId))?.admin_id === adminId,
  async execute(tx, { targetId, change, requestedBy }) {
    const grant = await grantOf(tx, targetId, true);
    if (!grant) throw new Error(`grant ${targetId} vanished under its lock`);
    await tx.execute(sql`
      UPDATE admin_user_roles SET revoked_at = now(), revoked_by = ${requestedBy}::uuid
      WHERE id = ${grant.id}::uuid`);
    const [next] = await tx.execute<{ id: string }>(sql`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, scope_value, granted_by, expires_at)
      VALUES (${grant.admin_id}::uuid, ${grant.role_id}::uuid, ${grant.scope_kind}::scope_kind_t,
              ${grant.scope_value}, ${requestedBy}::uuid, ${change.expires_at}::timestamptz)
      RETURNING id`);
    return {
      before: { id: grant.id, expires_at: iso(grant.expires_at) },
      after: { id: next?.id, expires_at: change.expires_at, replaces: grant.id },
      plain: ['id', 'expires_at', 'replaces'],
    };
  },
};

/** Registers the A05 executors; the composition root calls it once at start-up. */
export const registerRbacExecutors = (registry: ApprovalRegistry): void => {
  registry.register(newRoleExecutor('role.create'));
  registry.register(newRoleExecutor('role.clone'));
  registry.register(roleUpdateExecutor);
  registry.register(rolePermissionsExecutor);
  registry.register(archiveExecutor('role.retire'));
  registry.register(archiveExecutor('role.restore'));
  registry.register(grantCreateExecutor);
  registry.register(grantRevokeExecutor);
  registry.register(grantExtendExecutor);
};
