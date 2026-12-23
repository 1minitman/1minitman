import {
  FlutterwaveQueryError,
  FlutterwaveUnavailableError,
  type FlutterwaveChargebacks,
} from '@1minitman/billing';
import type postgres from 'postgres';
import { openChargebackCases } from './chargeback-case';
import { disputeStatusOf } from './disputes-sync';
import { BillingSyncRefusal } from './sync-common';

// `billing.sync` for a dispute decision (MOD-10-API-08b, P-0520; ADM A20; TRX-308; coordinator,
// 14 Dec 2026, Q2). The API records the admin's decision on the dispute (once: a second answers
// 409) with a `dispute:<id>` hand-off; this applies it at Flutterwave. Sending the same decision
// again moves no money, so there is no submitted marker; but the chargeback is read first, and
// one Flutterwave already shows decided is recorded as it stands, never decided again. A refusal
// (4xx) is left to an admin; a timeout or a 5xx is retried, and an hourly alert covers a decision
// still unapplied near its due date (disputes-sync).

type Tx = postgres.TransactionSql;

/** A stored dispute decision hand-off. */
export interface StoredDisputeEvent {
  source: 'dispute';
  /** The admin's comment goes to Flutterwave with a decline (at most 500 characters there). */
  data?: { dispute_id?: unknown; comment?: unknown };
}

export const isDisputeEvent = (payload: unknown): payload is StoredDisputeEvent =>
  (payload as { source?: unknown } | null)?.source === 'dispute';

/** Flutterwave's states that mean the chargeback was decided already. */
const DECIDED = new Set(['accepted', 'declined', 'won', 'lost']);

/** Applies one decision; the dispute's transaction's member, for the caller's log. */
export const applyDisputeDecision = async (
  tx: Tx,
  chargebacks: FlutterwaveChargebacks | null,
  event: StoredDisputeEvent,
): Promise<string | null> => {
  const disputeId = event.data?.dispute_id;
  if (typeof disputeId !== 'string') throw new BillingSyncRefusal('unreadable_event');
  const [dispute] = await tx<
    {
      provider_dispute_id: string;
      status: string;
      decision: 'accepted' | 'declined' | null;
      submitted: boolean;
      member: string;
    }[]
  >`
    SELECT d.provider_dispute_id, d.status::text AS status, d.decision,
           d.evidence_submitted_at IS NOT NULL AS submitted, t.user_id::text AS member
      FROM disputes d JOIN transactions t ON t.id = d.transaction_id
     WHERE d.id = ${disputeId}::uuid
     FOR UPDATE OF d`;
  if (!dispute?.decision) throw new BillingSyncRefusal('dispute_not_decided');
  // Applied already, or closed at Flutterwave meanwhile: nothing to send.
  if (
    dispute.submitted ||
    dispute.status === 'closed' ||
    dispute.status === 'won' ||
    dispute.status === 'lost'
  ) {
    return dispute.member;
  }
  if (!chargebacks) throw new FlutterwaveUnavailableError('not configured');

  const record = async (status: string) => {
    const final = status === 'won' || status === 'lost' || status === 'closed';
    await tx`
      UPDATE disputes
         SET status = ${status}::dispute_status_t,
             evidence_submitted_at = CASE WHEN ${dispute.decision} = 'declined'
                                          THEN COALESCE(evidence_submitted_at, now())
                                          ELSE evidence_submitted_at END,
             closed_at = CASE WHEN ${final} THEN COALESCE(closed_at, now()) ELSE closed_at END
       WHERE id = ${disputeId}::uuid`;
    // Rule 23 (P-0870): a lost dispute opens its chargeback review case, in this transaction.
    if (status === 'lost') await openChargebackCases(tx, disputeId);
  };

  try {
    // Condition 1: what Flutterwave shows first; a decided chargeback is recorded, not re-sent.
    const current = await chargebacks.find(dispute.provider_dispute_id);
    if (!current) throw new BillingSyncRefusal('dispute_not_in_provider');
    if (DECIDED.has(current.status)) {
      await record(disputeStatusOf(current.status) ?? dispute.status);
      return dispute.member;
    }
    const action = dispute.decision === 'accepted' ? 'accept' : 'decline';
    await chargebacks.decide(
      dispute.provider_dispute_id,
      action,
      typeof event.data?.comment === 'string' ? event.data.comment : '',
    );
    await record(action === 'accept' ? 'closed' : 'under_review');
    return dispute.member;
  } catch (error) {
    if (
      error instanceof FlutterwaveQueryError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 429
    ) {
      throw new BillingSyncRefusal(`provider_refused_${error.status}`);
    }
    throw error;
  }
};
