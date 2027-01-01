import {
  applyBillingCredit,
  paidDaysBetween,
  requestWebBillingHandoff,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import {
  BadgePaymentError,
  badgeRefundKey,
  type BadgeRefunds,
} from '../verification/badge-payment';
import type { WorkerSystemRefunds } from './refund-request';

export type { WorkerSystemRefunds } from './refund-request';

// MOD-10's real adapters on the worker side (MOD-10-API-09, P-0522, TRX-310).
// - billingBadgeRefunds: MOD-06's BadgeRefunds over P-0519's system refund command
//   (`createWorkerSystemRefunds`), in place of `placeholderBadgeRefunds` (GAP-MOD06-23).
// - billingWorkerPort: MOD-05's BillingPort for the worker's restriction jobs (#398), the same
//   hand-offs and credits as the API's.

/**
 * The badge refund, the full price paid, once per application (its key). A store purchase Apple
 * refunds is a guided step (P-0519 records its pending row). An unknown or unrefundable
 * transaction is final (a person looks); a failure to reach the command is retried on the next run.
 */
export const billingBadgeRefunds = (
  refunds: WorkerSystemRefunds,
  database: Database,
): BadgeRefunds => ({
  name: 'billing',
  async refund({ applicationId, transactionId }) {
    const [paid] = await database.db.execute<{ amount: number }>(sql`
      SELECT amount_usd_cents AS amount FROM transactions WHERE id = ${transactionId}::uuid`);
    if (!paid) throw new BadgePaymentError('unknown_transaction');
    let answer: Awaited<ReturnType<WorkerSystemRefunds['request']>>;
    try {
      answer = await refunds.request({
        transactionId,
        amountUsdCents: Number(paid.amount),
        reason: 'badge_not_approved',
        accessAction: 'not_applicable',
        idempotencyKey: badgeRefundKey(applicationId),
      });
    } catch {
      throw new BadgePaymentError('provider_error');
    }
    if (answer.ok) return { refundId: answer.refundId, guidedAppleStep: answer.guided };
    // Unknown, or nothing left to refund (rule 15): final, a person looks.
    throw new BadgePaymentError('unknown_transaction');
  },
});

/** MOD-05's BillingPort shape (#395, #403), for the worker's restriction jobs. */
export interface WorkerBillingPort {
  applyCredit(creditId: string): Promise<{ applied: boolean }>;
  pauseWebSubscription(memberId: string): Promise<void>;
  resumeWebSubscription(memberId: string): Promise<void>;
  /** On the caller's transaction (P-1411): the count runs inside the lift that credits it. */
  lostPaidDays(tx: Tx, memberId: string, since: Date): Promise<number>;
  cancelWebSubscriptionAtPeriodEnd(memberId: string): Promise<void>;
}

export const billingWorkerPort = (
  database: Database,
  options: { requestedBy: string },
): WorkerBillingPort => {
  const handOff = async (memberId: string, kind: 'pause' | 'resume' | 'cancel_at_period_end') => {
    await requestWebBillingHandoff(database.db, {
      memberId,
      kind,
      requestedBy: options.requestedBy,
    });
  };
  return {
    applyCredit: async (creditId) => ({ applied: await applyBillingCredit(database.db, creditId) }),
    pauseWebSubscription: (memberId) => handOff(memberId, 'pause'),
    resumeWebSubscription: (memberId) => handOff(memberId, 'resume'),
    cancelWebSubscriptionAtPeriodEnd: (memberId) => handOff(memberId, 'cancel_at_period_end'),
    lostPaidDays: (tx, memberId, since) =>
      paidDaysBetween(tx, { memberId, from: since, to: new Date() }),
  };
};
