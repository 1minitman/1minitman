import type { Tx } from '@1minitman/db';
import type { RefundState } from '../domain/submission';

// The API side of the Black Badge payment (MOD-06-API-05, P-0415, TRX-224; plan §4.4 `BadgePayment`
// (MOD-10)). Refunds are the worker's `badge.refund` only (coordinator, 12 Dec 2026), so this port
// reads: the purchase a submit needs (rule 2) and the refund state B10 shows (rule 15). MOD-10
// implements it over real billing; until then the adapters in `infrastructure/badge-payment.ts`
// stand in (GAP-MOD06-25). Every adapter passes the contract test in
// `submission.integration.test.ts`.

/** A succeeded Black Badge purchase of the member that no other application holds. */
export interface PaidBadgeTransaction {
  transactionId: string;
  provider: string;
}

/** The contract's `BadgeRefund` block (B10). */
export interface BadgeRefundView {
  state: RefundState;
  provider: string | null;
  /** A store purchase: the member asks Apple for the refund. */
  apple_guidance: boolean;
}

export interface BadgePayment {
  readonly name: string;
  /**
   * The purchase that pays for `applicationId` (the one it already holds, or a free one), or null
   * when the member has none (402 `payment_required`). Throws `ProblemError` 503 when payment
   * cannot be checked.
   */
  paidBadgeTransaction(
    tx: Tx,
    memberId: string,
    applicationId: string,
  ): Promise<PaidBadgeTransaction | null>;
  /** The refund behind `badge_applications.refund_id`; state `none` when there is none. */
  refundStatus(tx: Tx, refundId: string | null): Promise<BadgeRefundView>;
}
