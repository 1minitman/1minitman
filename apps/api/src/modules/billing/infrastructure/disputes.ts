import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';

// Disputes (MOD-10-API-08b, P-0520; ADM A20; rule 23; TRX-308). `billing.disputes_sync` copies
// Flutterwave's chargebacks into `disputes` hourly; here an admin reads them and decides one:
// accept (the amount stays with the member) or decline with a comment. The decision is written on
// the dispute with its audit row and a `dispute:<id>` hand-off, in one transaction; `billing.sync`
// sends it to Flutterwave (coordinator, 14 Dec 2026, Q2). A decision is final: a second answers
// 409 `already_decided`, and a dispute no longer open 409 `not_pending`. `billing.disputes` takes a
// reason, not an approval (plan §4.3, ADM A20). A lost dispute only suggests a restriction (rule
// 23): nothing here restricts anyone.

export interface AdminDispute {
  id: string;
  transaction_id: string;
  user_id: string;
  provider_dispute_id: string;
  reason: string;
  amount_usd_cents: number;
  status: string;
  evidence_due_by: string | null;
  overdue: boolean;
  evidence_submitted_at: string | null;
  closed_at: string | null;
  decision: 'accepted' | 'declined' | null;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
}

export interface AdminDisputeDetail extends AdminDispute {
  transaction: {
    kind: string;
    status: string;
    amount_usd_cents: number;
    product_code: string;
    occurred_at: string | null;
  };
}

export interface DisputeDecision {
  action: 'accept' | 'decline';
  /** The comment sent with a decline; an acceptance sends none. */
  comment?: string;
}

export interface DisputeStore {
  list(filter: { status?: string; transactionId?: string }): Promise<AdminDispute[]>;
  get(id: string): Promise<AdminDisputeDetail | null>;
  decide(context: AuditContext, id: string, decision: DisputeDecision): Promise<AdminDispute>;
}

const iso = (column: ReturnType<typeof sql>) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const COLUMNS = sql`
  d.id::text AS id, d.transaction_id::text AS transaction_id, t.user_id::text AS user_id,
  d.provider_dispute_id, d.reason, d.amount_usd_cents::int AS amount_usd_cents,
  d.status::text AS status, ${iso(sql`d.evidence_due_by`)} AS evidence_due_by,
  (d.status = 'needs_response' AND d.evidence_submitted_at IS NULL
   AND d.evidence_due_by IS NOT NULL AND d.evidence_due_by < now()) AS overdue,
  ${iso(sql`d.evidence_submitted_at`)} AS evidence_submitted_at,
  ${iso(sql`d.closed_at`)} AS closed_at, d.decision, d.decided_by::text AS decided_by,
  ${iso(sql`d.decided_at`)} AS decided_at, ${iso(sql`d.created_at`)} AS created_at`;

const one = async (tx: Tx | Database['db'], id: string) => {
  const [row] = (await tx.execute(sql`
    SELECT ${COLUMNS} FROM disputes d JOIN transactions t ON t.id = d.transaction_id
     WHERE d.id = ${id}::uuid`)) as unknown as AdminDispute[];
  return row ?? null;
};

export const postgresDisputeStore = (database: Database): DisputeStore => ({
  // Reads: one statement each, no transaction.
  async list({ status, transactionId }) {
    return (await database.db.execute(sql`
      SELECT ${COLUMNS} FROM disputes d JOIN transactions t ON t.id = d.transaction_id
       WHERE (${status ?? null}::text IS NULL OR d.status::text = ${status ?? null})
         AND (${transactionId ?? null}::uuid IS NULL OR d.transaction_id = ${transactionId ?? null}::uuid)
       ORDER BY d.evidence_due_by ASC NULLS LAST, d.created_at DESC, d.id DESC
       LIMIT 100`)) as unknown as AdminDispute[];
  },
  async get(id) {
    const [row] = (await database.db.execute(sql`
      SELECT ${COLUMNS},
             json_build_object(
               'kind', t.kind::text, 'status', t.status::text,
               'amount_usd_cents', t.amount_usd_cents::int, 'product_code', p.code,
               'occurred_at', ${iso(sql`t.occurred_at`)}) AS transaction
        FROM disputes d JOIN transactions t ON t.id = d.transaction_id
        JOIN products p ON p.id = t.product_id
       WHERE d.id = ${id}::uuid`)) as unknown as AdminDisputeDetail[];
    return row ?? null;
  },
  async decide(context, id, { action, comment }) {
    const decision = action === 'accept' ? 'accepted' : 'declined';
    return withAuditedAdminTx(database, context, async (tx, audit) => {
      const [held] = (await tx.execute(sql`
        SELECT status::text AS status, decision FROM disputes WHERE id = ${id}::uuid
         FOR UPDATE`)) as unknown as { status: string; decision: string | null }[];
      if (!held) throw new ProblemError('not_found');
      if (held.decision) throw new ProblemError('already_decided');
      if (held.status !== 'needs_response') throw new ProblemError('not_pending');
      const adminId = context.actorKind === 'admin' ? context.adminId : null;
      await tx.execute(sql`
        UPDATE disputes SET decision = ${decision}, decided_by = ${adminId}::uuid, decided_at = now()
         WHERE id = ${id}::uuid`);
      // The hand-off `billing.sync` applies; the comment goes to Flutterwave with a decline.
      await tx.execute(sql`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
        VALUES ('flutterwave', ${`dispute:${id}`}, 'dispute.decision', true,
                ${JSON.stringify({
                  source: 'dispute',
                  data: { dispute_id: id, ...(comment ? { comment } : {}) },
                })}::jsonb)
        ON CONFLICT (provider, event_id) DO NOTHING`);
      await audit({
        action: action === 'accept' ? 'billing.dispute.accept' : 'billing.dispute.submit',
        targetType: 'disputes',
        targetId: id,
        before: { decision: null },
        after: { decision },
        plain: ['decision'],
      });
      return (await one(tx, id))!;
    });
  },
});
