import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { recordMemberView } from '../../member-administration';
import { buildEvidence, type EvidenceKey, type EvidenceSection } from './evidence-pack';

// Disputes (MOD-10-API-08b, P-0520; ADM A20; rule 23; TRX-308). `billing.disputes_sync` copies
// Flutterwave's chargebacks into `disputes` hourly; here an admin reads them and decides one:
// accept (the amount stays with the member) or decline with a comment. The decision is written on
// the dispute with its audit row and a `dispute:<id>` hand-off, in one transaction; `billing.sync`
// sends it to Flutterwave (coordinator, 14 Dec 2026, Q2). A decision is final: a second answers
// 409 `already_decided`, and a dispute no longer open 409 `not_pending`. `billing.disputes` takes a
// reason, not an approval (plan §4.3, ADM A20). A lost dispute only suggests a restriction (rule
// 23): nothing here restricts anyone. The evidence pack (P-0525) is built here too, while the
// dispute is open and undecided, and a decline records the sections the admin kept.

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
  /** The evidence pack as last built; empty until built. */
  evidence: EvidenceSection[];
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
  /** A decline's kept evidence sections; absent, the pack is left as built. */
  sections?: readonly EvidenceKey[];
}

export interface DisputeStore {
  list(filter: { status?: string; transactionId?: string }): Promise<AdminDispute[]>;
  get(id: string): Promise<AdminDisputeDetail | null>;
  /**
   * P-1042 (TRX-818): an admin opening a dispute and its evidence pack. As `get`, and writes
   * `member.view` for the paying member in the read's transaction; an unknown id writes nothing.
   */
  view(context: AuditContext, id: string): Promise<AdminDisputeDetail | null>;
  decide(context: AuditContext, id: string, decision: DisputeDecision): Promise<AdminDispute>;
  /** Builds (or rebuilds) the evidence pack of an open, undecided dispute. */
  buildEvidence(context: AuditContext, id: string): Promise<AdminDisputeDetail>;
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

const detailOf = async (tx: Tx | Database['db'], id: string) => {
  const [row] = (await tx.execute(sql`
    SELECT ${COLUMNS},
           json_build_object(
             'kind', t.kind::text, 'status', t.status::text,
             'amount_usd_cents', t.amount_usd_cents::int, 'product_code', p.code,
             'occurred_at', ${iso(sql`t.occurred_at`)}) AS transaction,
           d.evidence_sections AS evidence
      FROM disputes d JOIN transactions t ON t.id = d.transaction_id
      JOIN products p ON p.id = t.product_id
     WHERE d.id = ${id}::uuid`)) as unknown as AdminDisputeDetail[];
  return row ?? null;
};

/** A view that found nothing: rolled back, nothing audited, null. */
class NoDispute extends Error {}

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
    return detailOf(database.db, id);
  },
  async view(context, id) {
    try {
      return await withAuditedAdminTx(database, context, async (tx, audit) => {
        const detail = await detailOf(tx, id);
        if (!detail) throw new NoDispute();
        await recordMemberView(audit, detail.user_id);
        return detail;
      });
    } catch (error) {
      if (error instanceof NoDispute) return null;
      throw error;
    }
  },
  async decide(context, id, { action, comment, sections }) {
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
      // The sections the admin kept (data minimisation, ADM A20); the rest stay out of the pack.
      if (action === 'decline' && sections) {
        const keep = JSON.stringify([...new Set(sections)]);
        await tx.execute(sql`
          UPDATE disputes
             SET evidence_sections = COALESCE((
                   SELECT jsonb_agg(s || jsonb_build_object('included', (s ->> 'key') IN
                            (SELECT jsonb_array_elements_text(${keep}::jsonb)))
                                    ORDER BY n)
                     FROM jsonb_array_elements(evidence_sections) WITH ORDINALITY AS e(s, n)),
                   '[]'::jsonb)
           WHERE id = ${id}::uuid`);
      }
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
        after: {
          decision,
          ...(action === 'decline' && sections ? { sections: [...sections] } : {}),
        },
        plain: ['decision', 'sections'],
      });
      return (await one(tx, id))!;
    });
  },
  async buildEvidence(context, id) {
    return withAuditedAdminTx(database, context, async (tx, audit) => {
      const [held] = (await tx.execute(sql`
        SELECT d.status::text AS status, d.decision, t.id::text AS transaction_id,
               t.user_id::text AS user_id, p.code AS product_code,
               t.amount_usd_cents::int AS amount_usd_cents, ${iso(sql`t.occurred_at`)} AS paid_at,
               t.refund_policy_document_id::text AS refund_policy_document_id,
               t.three_ds_result, t.device_id::text AS device_id, t.ip_country::text AS ip_country
          FROM disputes d JOIN transactions t ON t.id = d.transaction_id
          JOIN products p ON p.id = t.product_id
         WHERE d.id = ${id}::uuid
         FOR UPDATE OF d`)) as unknown as Record<string, string | number | null>[];
      if (!held) throw new ProblemError('not_found');
      if (held.decision) throw new ProblemError('already_decided');
      if (held.status !== 'needs_response') throw new ProblemError('not_pending');
      const sections = await buildEvidence(tx, {
        transactionId: held.transaction_id as string,
        userId: held.user_id as string,
        productCode: held.product_code as string,
        amountUsdCents: held.amount_usd_cents as number,
        paidAt: held.paid_at as string,
        refundPolicyDocumentId: held.refund_policy_document_id as string | null,
        threeDsResult: held.three_ds_result as string | null,
        deviceId: held.device_id as string | null,
        ipCountry: held.ip_country as string | null,
      });
      await tx.execute(sql`
        UPDATE disputes SET evidence_sections = ${JSON.stringify(sections)}::jsonb
         WHERE id = ${id}::uuid`);
      // The section names and whether each holds anything; never their facts.
      await audit({
        action: 'billing.dispute.evidence_build',
        targetType: 'disputes',
        targetId: id,
        after: { recorded: sections.filter((s) => s.recorded).map((s) => s.key) },
        plain: ['recorded'],
      });
      // P-1042 (TRX-818): the answer shows the pack, so the member is viewed too.
      await recordMemberView(audit, held.user_id as string);
      return (await detailOf(tx, id))!;
    });
  },
});
