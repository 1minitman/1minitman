import { maskEmail } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { adminUsers } from '@1minitman/db/schema';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { defineKeysetList, type ListPage } from '../../../platform/pagination';
import {
  clearLock,
  isActiveSuperAdmin,
  isLocked,
  lockIncidentOpen,
  MANAGE_PERMISSION,
  normaliseEmail,
  UNLOCK_PERMISSION,
} from './admin-management-executors';
import { contextOf, type ApprovalActor, type Refusal } from './approval-engine';
import { withAuditedAdminTx } from './audit-writer';

// The admin list and detail of A08, and the unlock that needs no approval (MOD-01-API-08;
// [ADM A08]; TRX-120). The detail's Roles, Sessions and Activity tabs read the lists that already
// exist (`GET /grants?admin_id=`, `GET /admin-sessions?admin_id=`, `GET /audit?admin_id=`); this
// detail carries the profile, the live roles and the security state.

export const ADMIN_STATUSES = ['invited', 'active', 'suspended', 'deactivated'] as const;
export type AdminStatus = (typeof ADMIN_STATUSES)[number];
/** "No activity for 30 / 60 / 90 days" ([ADM A08] list filter). */
export const INACTIVE_DAYS = [30, 60, 90] as const;

/** Sorts of the list as `field:direction` ([ADM §1.4]); each has its index (migration 0012). */
export const adminUserList = defineKeysetList({
  list: 'admin.admins',
  sorts: {
    'created_at:desc': { column: adminUsers.createdAt, kind: 'timestamp', direction: 'desc' },
    'display_name:asc': { column: adminUsers.displayName, kind: 'text', direction: 'asc' },
  },
  id: adminUsers.id,
});

export interface AdminListFilter {
  status?: AdminStatus;
  /** A role key: admins with a live grant of it. */
  role?: string;
  /** An ISO country: admins with a live grant scoped to it. */
  country?: string;
  mfaGap?: boolean;
  inactiveDays?: (typeof INACTIVE_DAYS)[number];
  /** An exact e-mail when it holds `@`; otherwise the start of either name. */
  q?: string;
}

export interface AdminRoleChip {
  key: string;
  name: string;
  scope_kind: string;
  scope_value: string | null;
  expires_at: string | null;
  is_break_glass: boolean;
}

export interface AdminListItem {
  id: string;
  display_name: string;
  full_name: string;
  /** Masked (`j***@1minit.com`, GAP-MOD01-28) to a reader without `admins.manage` ([ADM A08]). */
  email: string;
  status: AdminStatus;
  roles: AdminRoleChip[];
  mfa: { factors: number; kinds: string[]; gap: boolean };
  last_login_at: string | null;
  last_activity_at: string | null;
  live_sessions: number;
  invited_by: { id: string; display_name: string } | null;
  invite_expires_at: string | null;
  created_at: string;
}

export interface AdminDetail extends AdminListItem {
  deactivated_at: string | null;
  recovery_codes_left: number;
  lock: {
    locked: boolean;
    locked_until: string | null;
    failed_logins: number;
    lock_reason: string | null;
    lock_incident_id: string | null;
    /** True while the linked security incident is open: an unlock then needs approval. */
    incident_open: boolean;
  };
  factors: {
    id: string;
    kind: string;
    label: string;
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
  }[];
}

const iso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** `%` and `_` match themselves in a prefix search. */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * `v_admin_mfa_gaps` for one row: an active admin with no confirmed live factor. The view's own
 * text, written per row, so the planner never reads the view whole (the EXPLAIN check of the
 * list caught a hashed scan of every admin).
 */
const mfaGap = sql`(admin_users.status = 'active' AND NOT EXISTS (
  SELECT 1 FROM admin_mfa_factors f WHERE f.admin_id = admin_users.id
    AND f.revoked_at IS NULL AND f.confirmed_at IS NOT NULL))`;

/** Everything a list row shows, from `admin_users`. */
const itemColumns = sql`
  admin_users.id::text AS id, admin_users.display_name, admin_users.full_name, admin_users.email::text AS email,
  admin_users.status::text AS status, admin_users.last_login_at, admin_users.invite_expires_at, admin_users.created_at,
  (SELECT coalesce(json_agg(json_build_object(
            'key', r.key, 'name', r.name, 'scope_kind', g.scope_kind, 'scope_value', g.scope_value,
            'expires_at', g.expires_at, 'is_break_glass', g.is_break_glass)
          ORDER BY r.key, g.scope_kind, g.scope_value), '[]'::json)
     FROM admin_user_roles g JOIN admin_roles r ON r.id = g.role_id
     WHERE g.admin_id = admin_users.id AND g.revoked_at IS NULL
       AND (g.expires_at IS NULL OR g.expires_at > now())) AS roles,
  (SELECT count(*)::int FROM admin_mfa_factors f
     WHERE f.admin_id = admin_users.id AND f.revoked_at IS NULL AND f.confirmed_at IS NOT NULL) AS factors,
  (SELECT coalesce(array_agg(DISTINCT f.kind::text), '{}') FROM admin_mfa_factors f
     WHERE f.admin_id = admin_users.id AND f.revoked_at IS NULL AND f.confirmed_at IS NOT NULL) AS kinds,
  ${mfaGap} AS mfa_gap,
  (SELECT a.created_at FROM admin_audit_log a WHERE a.admin_id = admin_users.id
     ORDER BY a.created_at DESC LIMIT 1) AS last_activity_at,
  (SELECT count(*)::int FROM admin_sessions s
     WHERE s.admin_id = admin_users.id AND s.revoked_at IS NULL
       AND s.expires_at > now() AND s.idle_expires_at > now()) AS live_sessions,
  i.id::text AS invited_by_id, i.display_name AS invited_by_name`;

type ItemRow = {
  id: string;
  display_name: string;
  full_name: string;
  email: string;
  status: AdminStatus;
  last_login_at: Date | string | null;
  invite_expires_at: Date | string | null;
  created_at: Date | string;
  roles: (Omit<AdminRoleChip, 'expires_at'> & { expires_at: string | null })[] | string;
  factors: number;
  kinds: string[];
  mfa_gap: boolean;
  last_activity_at: Date | string | null;
  live_sessions: number;
  invited_by_id: string | null;
  invited_by_name: string | null;
};

const toItem = (row: ItemRow, showEmail: boolean): AdminListItem => {
  const roles =
    typeof row.roles === 'string' ? (JSON.parse(row.roles) as ItemRow['roles']) : row.roles;
  return {
    id: row.id,
    display_name: row.display_name,
    full_name: row.full_name,
    email: showEmail ? row.email : maskEmail(row.email),
    status: row.status,
    roles: (roles as AdminRoleChip[]).map((role) => ({
      ...role,
      expires_at: iso(role.expires_at),
    })),
    mfa: { factors: row.factors, kinds: [...row.kinds].sort(), gap: row.mfa_gap },
    last_login_at: iso(row.last_login_at),
    last_activity_at: iso(row.last_activity_at),
    live_sessions: row.live_sessions,
    invited_by:
      row.invited_by_id && row.invited_by_name
        ? { id: row.invited_by_id, display_name: row.invited_by_name }
        : null,
    invite_expires_at: iso(row.invite_expires_at),
    created_at: iso(row.created_at) ?? '',
  };
};

export const createAdminDirectory = (database: Database, now: () => Date = () => new Date()) => {
  const { db } = database;

  /** Does the reader see e-mail addresses ([ADM A08]: masked to non-managers)? */
  const managesAdmins = async (readerId: string) =>
    (
      await db.execute(sql`
        SELECT 1 FROM v_admin_effective_permissions
        WHERE admin_id = ${readerId}::uuid AND permission_key = ${MANAGE_PERMISSION} LIMIT 1`)
    ).length > 0;

  const filters = (filter: AdminListFilter, showEmail: boolean): SQL[] => {
    const where: SQL[] = [];
    if (filter.status) where.push(sql`admin_users.status = ${filter.status}::admin_status_t`);
    if (filter.role) {
      where.push(sql`EXISTS (SELECT 1 FROM admin_user_roles g JOIN admin_roles r ON r.id = g.role_id
        WHERE g.admin_id = admin_users.id AND r.key = ${filter.role} AND g.revoked_at IS NULL
          AND (g.expires_at IS NULL OR g.expires_at > now()))`);
    }
    if (filter.country) {
      where.push(sql`EXISTS (SELECT 1 FROM admin_user_roles g
        WHERE g.admin_id = admin_users.id AND g.scope_kind = 'country' AND g.scope_value = ${filter.country}
          AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now()))`);
    }
    if (filter.mfaGap !== undefined) {
      where.push(filter.mfaGap ? mfaGap : sql`NOT ${mfaGap}`);
    }
    if (filter.inactiveDays) {
      // No audit row in the window, through idx_audit_admin.
      where.push(sql`NOT EXISTS (SELECT 1 FROM admin_audit_log a WHERE a.admin_id = admin_users.id
        AND a.created_at > now() - make_interval(days => ${filter.inactiveDays}::int))`);
    }
    if (filter.q) {
      // The e-mail form is for readers who see addresses; anyone else could confirm a guess at a
      // masked address with it, so for them `q` is only ever a name prefix (TRX-120).
      if (showEmail && filter.q.includes('@')) {
        const email = normaliseEmail(filter.q);
        where.push(email ? sql`admin_users.email = ${email}::citext` : sql`false`);
      } else {
        const prefix = `${escapeLike(filter.q)}%`;
        where.push(
          sql`(admin_users.display_name ILIKE ${prefix} OR admin_users.full_name ILIKE ${prefix})`,
        );
      }
    }
    return where;
  };

  return {
    /** `GET /admins`. */
    async list(
      readerId: string,
      query: { limit: number; cursor?: string; sort: string },
      filter: AdminListFilter,
    ): Promise<ListPage & { items: AdminListItem[] }> {
      const page = adminUserList.plan(query);
      const showEmail = await managesAdmins(readerId);
      const conditions = [page.where, ...filters(filter, showEmail)].filter((c): c is SQL =>
        Boolean(c),
      );
      const where = conditions.length > 0 ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``;
      const rows = await db.execute<ItemRow & { cursor_key: string }>(sql`
        SELECT ${itemColumns}, ${page.key} AS cursor_key
        FROM admin_users LEFT JOIN admin_users i ON i.id = admin_users.invited_by
        ${where}
        ORDER BY ${sql.join(page.orderBy, sql`, `)}
        LIMIT ${page.fetch}`);
      return page.toResponse(rows, ({ cursor_key: _key, ...row }) => toItem(row, showEmail));
    },

    /** `GET /admins/:id`; null when there is no such admin. No secret is read. */
    async detail(readerId: string, adminId: string): Promise<AdminDetail | null> {
      const [row] = await db.execute<
        ItemRow & {
          deactivated_at: Date | string | null;
          locked_until: Date | string | null;
          failed_logins: number;
          lock_reason: string | null;
          lock_incident_id: string | null;
          incident_open: boolean;
          codes_left: number;
        }
      >(sql`
        SELECT ${itemColumns}, admin_users.deactivated_at, admin_users.locked_until, admin_users.failed_logins, admin_users.lock_reason,
          admin_users.lock_incident_id::text AS lock_incident_id,
          EXISTS (SELECT 1 FROM security_incidents si WHERE si.id = admin_users.lock_incident_id
                    AND si.status IN ('open', 'contained')) AS incident_open,
          (SELECT count(*)::int FROM admin_recovery_codes c WHERE c.admin_id = admin_users.id
             AND c.used_at IS NULL AND c.revoked_at IS NULL) AS codes_left
        FROM admin_users LEFT JOIN admin_users i ON i.id = admin_users.invited_by
        WHERE admin_users.id = ${adminId}::uuid`);
      if (!row) return null;
      const factors = await db.execute<{
        id: string;
        kind: string;
        label: string;
        created_at: Date;
        last_used_at: Date | null;
        revoked_at: Date | null;
      }>(sql`
        SELECT id::text AS id, kind::text AS kind, label, created_at, last_used_at, revoked_at
        FROM admin_mfa_factors WHERE admin_id = ${adminId}::uuid AND confirmed_at IS NOT NULL
        ORDER BY created_at DESC`);
      return {
        ...toItem(row, await managesAdmins(readerId)),
        deactivated_at: iso(row.deactivated_at),
        recovery_codes_left: row.codes_left,
        lock: {
          locked: isLocked(row, now()),
          locked_until: iso(row.locked_until),
          failed_logins: row.failed_logins,
          lock_reason: row.lock_reason,
          lock_incident_id: row.lock_incident_id,
          incident_open: row.incident_open,
        },
        factors: factors.map((factor) => ({
          id: factor.id,
          kind: factor.kind,
          label: factor.label,
          created_at: iso(factor.created_at) ?? '',
          last_used_at: iso(factor.last_used_at),
          revoked_at: iso(factor.revoked_at),
        })),
      };
    },

    /**
     * `POST /admins/:id/unlock` without an approval (rule 44): clears the lock now, audited as
     * `admin.unlock`. Answers `approval_required` when the lock names an open security incident:
     * the route then asks for the `admin.unlock` approval instead.
     */
    async unlock(
      actor: ApprovalActor,
      adminId: string,
      reason: string,
    ): Promise<{ ok: true } | { ok: false; approvalRequired: true } | Refusal> {
      type Outcome = { ok: true } | { ok: false; approvalRequired: true } | Refusal;
      class Stop extends Error {
        constructor(readonly outcome: Outcome) {
          super('stop');
        }
      }
      try {
        return await withAuditedAdminTx(
          database,
          contextOf(actor, UNLOCK_PERMISSION, reason),
          async (tx, audit) => {
            // Rule 42: not your own account.
            if (adminId === actor.adminId) {
              throw new Stop({
                ok: false,
                code: 'permission',
                details: { permission: UNLOCK_PERMISSION },
              });
            }
            const [admin] = await tx.execute<{
              locked_until: Date | null;
              lock_incident_id: string | null;
            }>(sql`
              SELECT locked_until, lock_incident_id::text AS lock_incident_id
              FROM admin_users WHERE id = ${adminId}::uuid FOR NO KEY UPDATE`);
            if (!admin) throw new Stop({ ok: false, code: 'not_found' });
            if (!isLocked(admin, now())) {
              throw new Stop({
                ok: false,
                code: 'illegal_state',
                details: { detail: 'the admin is not locked' },
              });
            }
            if (await lockIncidentOpen(tx, admin.lock_incident_id)) {
              throw new Stop({ ok: false, approvalRequired: true });
            }
            const cleared = await clearLock(tx, adminId);
            await audit({
              action: 'admin.unlock',
              targetType: 'admin_user',
              targetId: adminId,
              before: cleared.before,
              after: cleared.after,
              plain: [...cleared.plain],
            });
            return { ok: true as const };
          },
        );
      } catch (error) {
        if (error instanceof Stop) return error.outcome;
        throw error;
      }
    },

    /** Rule of [ADM A08]: only a super admin asks to re-invite a deactivated admin. */
    isSuperAdmin: (adminId: string) =>
      database.db.transaction((tx) => isActiveSuperAdmin(tx, adminId)),

    /** The admin that has this address (exact, any status): the invite route's target. */
    async byEmail(email: string) {
      const [row] = await db
        .select({ id: adminUsers.id, status: adminUsers.status })
        .from(adminUsers)
        .where(and(eq(adminUsers.email, email)))
        .limit(1);
      return row ?? null;
    },
  };
};

export type AdminDirectory = ReturnType<typeof createAdminDirectory>;
