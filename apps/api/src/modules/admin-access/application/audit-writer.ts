import { withAdminTx, type Database, type Tx } from '@1minitman/db';
import { adminAuditLog } from '@1minitman/db/schema';
import { auditDiff } from '../domain/audit-diff';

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
  /** The row before and after the change; only changed fields are kept. */
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  /** A PII reveal or evidence view: personal fields are kept unmasked; secrets never are. */
  reveal?: boolean;
  /** Overrides the context's reason for this row. */
  reason?: string;
}

export interface AuditedRow {
  id: number;
  createdAt: Date;
  chainSeq: number | null;
}

/** Writes one audit row inside `tx`, the transaction that makes the change. */
export const writeAudit = async (
  tx: Tx,
  context: AuditContext,
  entry: AuditEntry,
): Promise<AuditedRow> => {
  const { before, after } = auditDiff(entry.before, entry.after, { reveal: entry.reveal ?? false });
  const admin = context.actorKind === 'admin' ? context : undefined;
  const [row] = await tx
    .insert(adminAuditLog)
    .values({
      actorKind: context.actorKind,
      adminId: admin?.adminId,
      sessionId: admin?.sessionId,
      permissionKey: admin?.permissionKey,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId === undefined ? undefined : String(entry.targetId),
      reason: entry.reason ?? context.reason,
      approvalId: context.approvalId,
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

/** A write transaction that recorded nothing: rolled back, because rule 37 has no exceptions. */
export class AuditMissingError extends Error {
  constructor() {
    super('an audited admin transaction wrote no audit row');
    this.name = 'AuditMissingError';
  }
}

export type AuditFn = (entry: AuditEntry) => Promise<AuditedRow>;

/**
 * An admin write transaction with its audit: `fn` makes the change and calls `audit(...)` for
 * each thing it changed, revealed or viewed. If `fn` throws, or returns without one audit row,
 * the whole transaction rolls back.
 */
export const withAuditedAdminTx = async <T>(
  database: Database,
  context: AuditContext,
  fn: (tx: Tx, audit: AuditFn) => Promise<T>,
): Promise<T> =>
  withAdminTx(database, async (tx) => {
    let written = 0;
    const audit: AuditFn = async (entry) => {
      const row = await writeAudit(tx, context, entry);
      written += 1;
      return row;
    };
    const result = await fn(tx, audit);
    if (written === 0) throw new AuditMissingError();
    return result;
  });
