import { withAdminTx, type Database, type Tx } from '@1minitman/db';
import { adminAuditLog, adminPermissions, adminUsers } from '@1minitman/db/schema';
import { eq } from 'drizzle-orm';
import { auditDiff, revealRecord } from '../domain/audit-diff';

// The audit writer every module uses (MOD-01-API-02, rules 37 and 38). A row is written in the
// transaction of the change it records, so either both persist or neither does; the database
// chains it (`trg_audit_chain`) and refuses any later UPDATE or DELETE (`trg_audit_immutable`,
// and `app_admin_api` holds INSERT and SELECT only).

/** Who acted and under what authority; one per request (`auditContextFrom` in http). */
export type AuditContext =
  | {
      actorKind: 'admin';
      adminId: string;
      sessionId?: string;
      /** The permission the route required. */
      permissionKey?: string;
      reason?: string;
      approvalId?: string;
      ip?: string;
      userAgent?: string;
      requestId?: string;
    }
  | {
      /** A job or the platform itself; no admin. */
      actorKind: 'system';
      reason?: string;
      approvalId?: string;
      requestId?: string;
    };

export interface AuditEntry {
  /** Dotted verb, e.g. `admin.suspend`, `config.update`, `member.pii.reveal`. */
  action: string;
  targetType: string;
  targetId?: string | number;
  /** The row before and after the change; only changed fields are kept, values masked by default. */
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  /** Fields of this table known to hold no personal data, written as they are. */
  plain?: readonly string[];
  /**
   * A PII reveal or evidence view: the fields shown. The row records their names in `after`,
   * never their values (DEC-054); `before` and `after` of the entry are then ignored.
   */
  revealed?: readonly string[];
  /** Overrides the context's reason for this row. */
  reason?: string;
  /**
   * Overrides the context's permission for this row: one approval transaction records the
   * decision under `approvals.decide` and the change it executes under the request's own key.
   */
  permissionKey?: string;
  /** Overrides the context's approval for this row (a request learns its id inside the tx). */
  approvalId?: string;
}

export interface AuditedRow {
  id: number;
  createdAt: Date;
  chainSeq: number | null;
}

/** `admin.suspend`, `member.pii.reveal`: lower-case words joined by dots, at least two. */
const ACTION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/** An entry the permanent log must not take: a malformed action or an unknown permission. */
export class AuditEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditEntryError';
  }
}

/**
 * Writes one audit row inside `tx`, the transaction that makes the change. The row is permanent,
 * so the action's form and the permission key (against `admin_permissions`, which has no foreign
 * key from the log) are checked first; a bad entry rolls the change back.
 */
export const writeAudit = async (
  tx: Tx,
  context: AuditContext,
  entry: AuditEntry,
): Promise<AuditedRow> => {
  if (!ACTION_PATTERN.test(entry.action))
    throw new AuditEntryError(`malformed audit action: ${entry.action}`);
  const permissionKey =
    context.actorKind === 'admin' ? (entry.permissionKey ?? context.permissionKey) : undefined;
  if (permissionKey) {
    const [known] = await tx
      .select({ key: adminPermissions.key })
      .from(adminPermissions)
      .where(eq(adminPermissions.key, permissionKey))
      .limit(1);
    if (!known) throw new AuditEntryError(`unknown permission key: ${permissionKey}`);
  }
  const diff = entry.revealed
    ? { before: null, after: revealRecord(entry.revealed) }
    : auditDiff(entry.before, entry.after, { plain: entry.plain });
  const admin = context.actorKind === 'admin' ? context : undefined;
  // Rule 24: every action of the break-glass account carries `after.break_glass = true`, added
  // after masking so no field list can hide it (point 16, TRX-123).
  const after =
    admin && (await isBreakGlassAdmin(tx, admin.adminId))
      ? { ...(diff.after ?? {}), break_glass: true }
      : diff.after;
  const before = diff.before;
  const [row] = await tx
    .insert(adminAuditLog)
    .values({
      actorKind: context.actorKind,
      adminId: admin?.adminId,
      sessionId: admin?.sessionId,
      permissionKey,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId === undefined ? undefined : String(entry.targetId),
      reason: entry.reason ?? context.reason,
      approvalId: entry.approvalId ?? context.approvalId,
      before,
      after,
      ip: admin?.ip,
      userAgent: admin?.userAgent,
      requestId: context.requestId,
    })
    .returning({
      id: adminAuditLog.id,
      createdAt: adminAuditLog.createdAt,
      chainSeq: adminAuditLog.chainSeq,
    });
  if (!row) throw new Error('admin_audit_log insert returned no row');
  return row;
};

/** True when `adminId` is the single `is_break_glass` account. */
const isBreakGlassAdmin = async (tx: Tx, adminId: string): Promise<boolean> => {
  const [row] = await tx
    .select({ isBreakGlass: adminUsers.isBreakGlass })
    .from(adminUsers)
    .where(eq(adminUsers.id, adminId))
    .limit(1);
  return row?.isBreakGlass ?? false;
};

/** A write transaction that recorded nothing: rolled back, because rule 37 has no exceptions. */
export class AuditMissingError extends Error {
  constructor() {
    super('an audited admin transaction wrote no audit row');
    this.name = 'AuditMissingError';
  }
}

export type AuditFn = (entry: AuditEntry) => Promise<AuditedRow>;

/** One row an audited transaction wrote, told to listeners once the transaction has committed. */
export interface AuditAppended {
  id: number;
  action: string;
  createdAt: Date;
}

const committedListeners = new Set<(rows: AuditAppended[]) => void>();

/**
 * Hears the rows of every audited transaction once it has committed (GAP-MOD01-05 (e): the
 * `audit.appended` stream event, TRX-121). A rolled-back transaction tells nothing. A listener
 * that throws is ignored: the change has committed and stands. Returns the way to stop
 * listening.
 */
export const onAuditCommitted = (listener: (rows: AuditAppended[]) => void): (() => void) => {
  committedListeners.add(listener);
  return () => {
    committedListeners.delete(listener);
  };
};

const tellCommitted = (rows: AuditAppended[]) => {
  for (const listener of committedListeners) {
    try {
      listener(rows);
    } catch {
      // The transaction has committed; a listener cannot undo it.
    }
  }
};

/**
 * An admin write transaction with its audit: `fn` makes the change and calls `audit(...)` for
 * each thing it changed, revealed or viewed. If `fn` throws, or returns without one audit row,
 * the whole transaction rolls back.
 */
export const withAuditedAdminTx = async <T>(
  database: Database,
  context: AuditContext,
  fn: (tx: Tx, audit: AuditFn) => Promise<T>,
): Promise<T> => {
  const written: AuditAppended[] = [];
  const result = await withAdminTx(database, async (tx) => {
    const audit: AuditFn = async (entry) => {
      const row = await writeAudit(tx, context, entry);
      written.push({ id: row.id, action: entry.action, createdAt: row.createdAt });
      return row;
    };
    const value = await fn(tx, audit);
    if (written.length === 0) throw new AuditMissingError();
    return value;
  });
  tellCommitted(written);
  return result;
};
