import type {
  AdminNotification,
  AdminNotificationPage,
  AdminSavedView,
  ProblemCode,
} from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { decodeCursor, encodeCursor } from '../../platform-config/domain/config-admin';

// The console shell's own rows (MOD-00-API-followup-notifications-saved-views; GAP-MOD00-07,
// TRX-026; GAP-MOD00-85, GAP-MOD00-86). Every query is bound to the signed-in admin: another
// admin's row is never read, changed or named, and its id answers exactly as an unknown id does.

type Row = Record<string, unknown>;
export type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };
export type Result<T> = { ok: true; value: T } | Refusal;

const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
const isoOrNull = (value: unknown): string | null => (value == null ? null : iso(value));

// ---- Notifications ---------------------------------------------------------------------------

const NOTIFICATION_LIST = 'admin-notifications';

const notificationOut = (row: Row): AdminNotification => ({
  id: row.id as string,
  type: row.type as string,
  priority: Number(row.priority) as 1 | 2 | 3,
  title: row.title as string,
  body: (row.body as string | null) ?? null,
  link: (row.link as string | null) ?? null,
  created_at: iso(row.created_at),
  read_at: isoOrNull(row.read_at),
});

export interface NotificationQuery {
  limit: number;
  cursor?: string | undefined;
  unread?: boolean;
  type?: string | undefined;
}

// ---- Saved views -----------------------------------------------------------------------------

/** The version token of a view (microseconds of `updated_at`), sent as its `ETag`. */
const VIEW_VERSION = sql`((extract(epoch from v.updated_at) * 1000000)::bigint)::text`;

/**
 * A shared view is shared only while its owner holds its role through a live grant, the rule
 * `heldRoles` applies to the viewer (P-0723, TRX-502): an owner who loses the role stops sharing
 * the view without any write, and sharing resumes if the role comes back.
 */
const OWNER_HOLDS = sql`(v.shared_role_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM admin_user_roles og
   WHERE og.admin_id = v.admin_id AND og.role_id = v.shared_role_id AND og.revoked_at IS NULL
     AND (og.expires_at IS NULL OR og.expires_at > now())))`;

export interface SavedViewWithVersion {
  view: AdminSavedView;
  version: string;
}

const viewOut = (row: Row, adminId: string): SavedViewWithVersion => {
  const own = row.admin_id === adminId;
  return {
    view: {
      id: row.id as string,
      module: row.module as string,
      name: row.name as string,
      query: row.query as string,
      columns: (row.columns as string[] | null) ?? [],
      // Who a shared view is shared with is its owner's business (GAP-MOD00-85).
      shared_role_id: own ? ((row.shared_role_id as string | null) ?? null) : null,
      shared: !own,
      // Only the owner learns whether their share is live (P-0723); null when not shared.
      share_active: own && row.shared_role_id ? row.share_active === true : null,
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
      // The ETag's token, so a view read from the list can be changed (GAP-MOD00-95, P-0701).
      version: row.version as string,
    },
    version: row.version as string,
  };
};

/**
 * The roles the admin holds now: a grant not revoked and not expired, the rule of
 * `v_admin_effective_permissions`. A viewer whose grant ends stops seeing views shared with it.
 */
const heldRoles = (adminId: string): SQL => sql`
  SELECT g.role_id FROM admin_user_roles g
  WHERE g.admin_id = ${adminId}::uuid AND g.revoked_at IS NULL
    AND (g.expires_at IS NULL OR g.expires_at > now())`;

export interface SavedViewInput {
  module: string;
  name: string;
  query: string;
  columns: string[];
  shared_role_id: string | null;
}
export type SavedViewPatch = Partial<Omit<SavedViewInput, 'module'>>;

/**
 * The audited fields of a view written as they are. `query` and `name` are masked: a saved query
 * is a list's query string and can hold a member's e-mail, phone or name, and a name is free
 * text an admin may fill the same way (`member_ids` is not offered).
 */
const AUDIT_PLAIN = ['module', 'columns', 'shared_role_id'] as const;
const auditShape = (
  view: Pick<SavedViewInput, 'module' | 'name' | 'query' | 'columns' | 'shared_role_id'>,
) => ({
  module: view.module,
  name: view.name,
  query: view.query,
  columns: view.columns,
  shared_role_id: view.shared_role_id,
});

const isUniqueViolation = (error: unknown): boolean => {
  const code =
    (error as { code?: unknown; cause?: { code?: unknown } }).code ??
    (error as { cause?: { code?: unknown } }).cause?.code;
  return code === '23505';
};

/** A mark that changed nothing (already read, or not the admin's): rolled back, no audit row. */
class Unchanged<T> extends Error {
  constructor(readonly value: T) {
    super('unchanged');
  }
}

class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
  }
}
const refuse = (code: ProblemCode, details?: Record<string, unknown>): never => {
  throw new Refused({ ok: false, code, ...(details ? { details } : {}) });
};
const sharedRoleRefusal = () =>
  refuse('validation', {
    errors: [
      {
        path: 'shared_role_id',
        code: 'not_allowed',
        message: 'Share only with a role you hold',
      },
    ],
  });

export interface ConsoleRepository {
  listNotifications(
    adminId: string,
    query: NotificationQuery,
  ): Promise<Result<AdminNotificationPage>>;
  markRead(context: AuditContext, id: string): Promise<AdminNotification | undefined>;
  markAllRead(context: AuditContext): Promise<number>;
  listViews(adminId: string, module: string): Promise<SavedViewWithVersion[]>;
  createView(context: AuditContext, input: SavedViewInput): Promise<Result<SavedViewWithVersion>>;
  patchView(
    context: AuditContext,
    id: string,
    expected: string,
    patch: SavedViewPatch,
  ): Promise<Result<SavedViewWithVersion>>;
  deleteView(context: AuditContext, id: string, expected: string): Promise<Result<null>>;
}

const adminOf = (context: AuditContext): string => {
  if (context.actorKind !== 'admin') throw new Error('a saved view belongs to an admin');
  return context.adminId;
};

export const createConsoleRepository = (database: Database): ConsoleRepository => {
  const rows = async (query: SQL): Promise<Row[]> =>
    (await database.db.execute(query)) as unknown as Row[];

  const audited = async <T>(
    context: AuditContext,
    fn: Parameters<typeof withAuditedAdminTx<T>>[2],
  ): Promise<Result<T>> => {
    try {
      return { ok: true, value: await withAuditedAdminTx(database, context, fn) };
    } catch (error) {
      if (error instanceof Refused) return error.refusal;
      if (isUniqueViolation(error)) return { ok: false, code: 'duplicate' };
      throw error;
    }
  };

  const ownView = (tx: { execute: (q: SQL) => Promise<unknown> }, adminId: string, id: string) =>
    tx.execute(sql`
      SELECT v.*, ${VIEW_VERSION} AS version FROM admin_saved_views v
      WHERE v.id = ${id}::uuid AND v.admin_id = ${adminId}::uuid FOR UPDATE`) as Promise<unknown> as Promise<
      Row[]
    >;

  const holdsRole = async (
    tx: { execute: (q: SQL) => Promise<unknown> },
    adminId: string,
    roleId: string,
  ): Promise<boolean> =>
    (
      (await tx.execute(
        sql`SELECT 1 FROM (${heldRoles(adminId)}) h WHERE h.role_id = ${roleId}::uuid`,
      )) as Row[]
    ).length > 0;

  return {
    async listNotifications(adminId, query) {
      let after: (string | number)[] | undefined;
      if (query.cursor) {
        try {
          after = decodeCursor(NOTIFICATION_LIST, 2, query.cursor);
        } catch {
          return {
            ok: false,
            code: 'validation',
            details: {
              errors: [{ path: 'cursor', code: 'invalid_format', message: 'Unknown cursor' }],
            },
          };
        }
      }
      const filters: SQL[] = [sql`n.admin_id = ${adminId}::uuid`];
      if (query.unread) filters.push(sql`n.read_at IS NULL`);
      if (query.type) filters.push(sql`n.type = ${query.type}`);
      if (after) {
        filters.push(sql`(n.created_at, n.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)`);
      }
      const found = await rows(sql`
        SELECT n.* FROM admin_notifications n
        WHERE ${sql.join(filters, sql` AND `)}
        ORDER BY n.created_at DESC, n.id DESC
        LIMIT ${query.limit + 1}`);
      const [count] = await rows(sql`
        SELECT count(*)::int AS unread FROM admin_notifications
        WHERE admin_id = ${adminId}::uuid AND read_at IS NULL`);
      const items = found.slice(0, query.limit);
      const last = items.at(-1);
      const hasMore = found.length > query.limit;
      return {
        ok: true,
        value: {
          items: items.map(notificationOut),
          next_cursor:
            hasMore && last
              ? encodeCursor(NOTIFICATION_LIST, [iso(last.created_at), last.id as string])
              : null,
          prev_cursor: null,
          has_more: hasMore,
          unread_count: Number(count?.unread ?? 0),
        },
      };
    },

    async markRead(context, id) {
      const adminId = adminOf(context);
      try {
        return await withAuditedAdminTx(database, context, async (tx, audit) => {
          const [row] = (await tx.execute(sql`
            SELECT * FROM admin_notifications
            WHERE id = ${id}::uuid AND admin_id = ${adminId}::uuid FOR UPDATE`)) as unknown as Row[];
          if (!row) throw new Unchanged(undefined);
          if (row.read_at != null) throw new Unchanged(notificationOut(row));
          const [read] = (await tx.execute(sql`
            UPDATE admin_notifications SET read_at = now() WHERE id = ${id}::uuid
            RETURNING *`)) as unknown as Row[];
          await audit({
            action: 'admin.notification.read',
            targetType: 'admin_notification',
            targetId: id,
            before: { read_at: null },
            after: { read_at: iso(read!.read_at) },
            plain: ['read_at'],
          });
          return notificationOut(read!);
        });
      } catch (error) {
        if (error instanceof Unchanged) return error.value as AdminNotification | undefined;
        throw error;
      }
    },

    async markAllRead(context) {
      const adminId = adminOf(context);
      try {
        return await withAuditedAdminTx(database, context, async (tx, audit) => {
          const changed = (await tx.execute(sql`
            UPDATE admin_notifications SET read_at = now()
            WHERE admin_id = ${adminId}::uuid AND read_at IS NULL
            RETURNING id`)) as unknown as Row[];
          if (changed.length === 0) throw new Unchanged(0);
          // One row for the whole mark, with the count, not one per notification.
          await audit({
            action: 'admin.notification.read_all',
            targetType: 'admin_notification',
            after: { marked: changed.length },
            plain: ['marked'],
          });
          return changed.length;
        });
      } catch (error) {
        if (error instanceof Unchanged) return error.value as number;
        throw error;
      }
    },

    async listViews(adminId, module) {
      const found = await rows(sql`
        SELECT v.*, ${VIEW_VERSION} AS version, ${OWNER_HOLDS} AS share_active
          FROM admin_saved_views v
        WHERE v.module = ${module}
          AND (v.admin_id = ${adminId}::uuid
            OR (v.shared_role_id IN (${heldRoles(adminId)}) AND ${OWNER_HOLDS}))
        ORDER BY (v.admin_id = ${adminId}::uuid) DESC, lower(v.name), v.id`);
      return found.map((row) => viewOut(row, adminId));
    },

    async createView(context, input) {
      const adminId = adminOf(context);
      return audited(context, async (tx, audit) => {
        if (input.shared_role_id && !(await holdsRole(tx, adminId, input.shared_role_id))) {
          sharedRoleRefusal();
        }
        const [row] = (await tx.execute(sql`
          INSERT INTO admin_saved_views AS v (admin_id, module, name, query, columns, shared_role_id)
          VALUES (${adminId}::uuid, ${input.module}, ${input.name}, ${input.query},
            ${sql`ARRAY[${sql.join(
              input.columns.map((column) => sql`${column}`),
              sql`, `,
            )}]::text[]`}, ${input.shared_role_id}::uuid)
          RETURNING v.*, ${VIEW_VERSION} AS version, ${OWNER_HOLDS} AS share_active`)) as unknown as Row[];
        await audit({
          action: 'admin.saved_view.create',
          targetType: 'admin_saved_view',
          targetId: row!.id as string,
          after: auditShape(input),
          plain: AUDIT_PLAIN,
        });
        return viewOut(row!, adminId);
      });
    },

    async patchView(context, id, expected, patch) {
      const adminId = adminOf(context);
      return audited(context, async (tx, audit) => {
        const [before] = await ownView(tx, adminId, id);
        if (!before) return refuse('not_found');
        if (before.version !== expected) {
          return refuse('precondition_failed', {
            detail: 'The resource changed since it was read.',
          });
        }
        if (
          patch.shared_role_id &&
          patch.shared_role_id !== before.shared_role_id &&
          !(await holdsRole(tx, adminId, patch.shared_role_id))
        ) {
          sharedRoleRefusal();
        }
        const next: SavedViewInput = {
          module: before.module as string,
          name: patch.name ?? (before.name as string),
          query: patch.query ?? (before.query as string),
          columns: patch.columns ?? (before.columns as string[] | null) ?? [],
          shared_role_id:
            patch.shared_role_id === undefined
              ? ((before.shared_role_id as string | null) ?? null)
              : patch.shared_role_id,
        };
        const [row] = (await tx.execute(sql`
          UPDATE admin_saved_views AS v SET name = ${next.name}, query = ${next.query},
            columns = ${sql`ARRAY[${sql.join(
              next.columns.map((column) => sql`${column}`),
              sql`, `,
            )}]::text[]`}, shared_role_id = ${next.shared_role_id}::uuid
          WHERE v.id = ${id}::uuid
          RETURNING v.*, ${VIEW_VERSION} AS version, ${OWNER_HOLDS} AS share_active`)) as unknown as Row[];
        await audit({
          action: 'admin.saved_view.update',
          targetType: 'admin_saved_view',
          targetId: id,
          before: auditShape({
            module: before.module as string,
            name: before.name as string,
            query: before.query as string,
            columns: (before.columns as string[] | null) ?? [],
            shared_role_id: (before.shared_role_id as string | null) ?? null,
          }),
          after: auditShape(next),
          plain: AUDIT_PLAIN,
        });
        return viewOut(row!, adminId);
      });
    },

    async deleteView(context, id, expected) {
      const adminId = adminOf(context);
      return audited(context, async (tx, audit) => {
        const [before] = await ownView(tx, adminId, id);
        if (!before) return refuse('not_found');
        if (before.version !== expected) {
          return refuse('precondition_failed', {
            detail: 'The resource changed since it was read.',
          });
        }
        await tx.execute(sql`DELETE FROM admin_saved_views WHERE id = ${id}::uuid`);
        await audit({
          action: 'admin.saved_view.delete',
          targetType: 'admin_saved_view',
          targetId: id,
          before: auditShape({
            module: before.module as string,
            name: before.name as string,
            query: before.query as string,
            columns: (before.columns as string[] | null) ?? [],
            shared_role_id: (before.shared_role_id as string | null) ?? null,
          }),
          plain: AUDIT_PLAIN,
        });
        return null;
      });
    },
  };
};
