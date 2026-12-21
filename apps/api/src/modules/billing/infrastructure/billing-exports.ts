import type { Database, Tx } from '@1minitman/db';
import { adminExports } from '@1minitman/db/schema';
import { z } from '@hono/zod-openapi';
import { sql } from 'drizzle-orm';
import {
  EXPORT_COLUMNS,
  withAuditedAdminTx,
  type ApprovalExecutor,
  type AuditContext,
  type QueuedExportRow,
} from '../../admin-access';

// Billing and revenue exports (P-0529, MOD-10-API-10d, TRX-311). The API files the row;
// `exports.admin.build` writes the CSV. Member rows carry user ids only, never email, phone,
// name or nickname: Member 360 identifies a member, under its own audit.

export const BILLING_EXPORT_ACTION = 'billing.export';
export const REVENUE_EXPORT_ACTION = 'billing.revenue.export';
/** `admin_exports.module` per console page. */
export const BILLING_EXPORT_MODULE = 'A19';
export const REVENUE_EXPORT_MODULE = 'A23';
export const REVENUE_EXPORT_KIND = 'revenue_daily';

const day = z.iso.date();
export const billingExportChange = z
  .object({
    kind: z.enum(['transactions', 'subscriptions', 'invoices']),
    from: day,
    to: day,
    format: z.literal('csv'),
  })
  .strict();
export type BillingExportChange = z.infer<typeof billingExportChange>;

/** `admin_exports.kind` of a billing export: `billing_transactions` and so on. */
export const billingExportKind = (kind: BillingExportChange['kind']) => `billing_${kind}`;

/**
 * `billing.export` is member-level data (AD-06), so it is asked for and approved (four eyes,
 * re-auth) before anything is queued. On approval one `admin_exports` row is filed for the
 * requester, never the approver: the file is theirs to fetch. Idempotent on the approval: the
 * engine holds the approval row locked and runs execute once per approval, and a row already
 * filed for it is returned again rather than a second one.
 */
export const billingExportExecutor: ApprovalExecutor<BillingExportChange> = {
  action: BILLING_EXPORT_ACTION,
  permissionKey: 'billing.export',
  targetType: 'admin_export',
  parse: (change) => {
    const parsed = billingExportChange.safeParse(change);
    return parsed.success ? parsed.data : null;
  },
  // The export is created on approval: nothing to compare.
  current: () => Promise.resolve({}),
  async execute(tx: Tx, { approvalId, change }) {
    const after = { kind: change.kind, from: change.from, to: change.to, format: change.format };
    const [filed] = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM admin_exports WHERE approval_id = ${approvalId}::uuid LIMIT 1`);
    if (!filed) {
      const [approval] = await tx.execute<{ requested_by: string }>(sql`
        SELECT requested_by::text AS requested_by FROM admin_approvals
         WHERE id = ${approvalId}::uuid`);
      if (!approval) throw new Error('approval row missing during its own execution');
      await tx.insert(adminExports).values({
        requestedBy: approval.requested_by,
        permissionKey: 'billing.export',
        approvalId,
        module: BILLING_EXPORT_MODULE,
        kind: billingExportKind(change.kind),
        filters: { from: change.from, to: change.to },
        format: change.format,
      });
    }
    return { before: {}, after, plain: Object.keys(after) };
  },
};

export interface RevenueExportRequest {
  from: string;
  to: string;
  include_sandbox: boolean;
  format: 'csv';
}

/**
 * A23's export: daily totals only, no member rows, so a reason and no approval
 * (`analytics.export`). Queued at once and audited in the same transaction.
 */
export const queueRevenueExport = (
  database: Database,
  context: AuditContext,
  request: RevenueExportRequest,
): Promise<QueuedExportRow> =>
  withAuditedAdminTx(database, context, async (tx, audit) => {
    if (context.actorKind !== 'admin') throw new Error('revenue exports are asked for by an admin');
    const filters = {
      from: request.from,
      to: request.to,
      include_sandbox: request.include_sandbox,
    };
    const [row] = await tx
      .insert(adminExports)
      .values({
        requestedBy: context.adminId,
        permissionKey: 'analytics.export',
        module: REVENUE_EXPORT_MODULE,
        kind: REVENUE_EXPORT_KIND,
        filters,
        format: request.format,
      })
      .returning(EXPORT_COLUMNS);
    if (!row) throw new Error('admin_exports insert returned no row');
    const after = { ...filters, format: request.format };
    await audit({
      action: REVENUE_EXPORT_ACTION,
      targetType: 'admin_export',
      targetId: row.id,
      after,
      plain: Object.keys(after),
    });
    return row as QueuedExportRow;
  });
