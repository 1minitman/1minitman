import type { Tx } from '@1minitman/db';

// The port shapes MOD-10-API-09 (P-0522, TRX-310) implements, as their modules declare them.
// The ports live on branches not merged yet (api-coordinator, 14 Dec 2026, Q1 a). They are
// re-declared here, typed structurally, and whichever of each port's branch and P-0522 lands
// second wires the adapter, where the build then checks the two shapes agree:
// - BadgePayment: MOD-06-API-05 (#415), apps/api/src/modules/verification/application/badge-payment.ts
// - CreditPort: MOD-09-API-08 (#480), apps/api/src/modules/safety-appeals/application/ports.ts
// - BillingPort: MOD-05-API-05/06 (#395, #403), member-administration/application/member-actions-ports.ts
// - The erasure cancel: MOD-16 has no caller yet (GAP-MOD10-72).

/** #415 RefundState. */
export type RefundState = 'none' | 'pending' | 'succeeded' | 'failed';

/** #415 PaidBadgeTransaction. */
export interface PaidBadgeTransaction {
  transactionId: string;
  provider: string;
}

/** #415 BadgeRefundView. */
export interface BadgeRefundView {
  state: RefundState;
  provider: string | null;
  apple_guidance: boolean;
}

/** #415 BadgePayment. */
export interface BadgePayment {
  readonly name: string;
  paidBadgeTransaction(
    tx: Tx,
    memberId: string,
    applicationId: string,
  ): Promise<PaidBadgeTransaction | null>;
  refundStatus(tx: Tx, refundId: string | null): Promise<BadgeRefundView>;
}

/** #480 CreditWindow. */
export interface CreditWindow {
  memberId: string;
  restrictionId: string;
  startsAt: string;
  endsAt: string;
}

/** #480 CreditPort. */
export interface CreditPort {
  owedDays(tx: Tx, window: CreditWindow): Promise<number>;
  credit(tx: Tx, window: CreditWindow & { days: number; reason: string }): Promise<void>;
}

/** #395 and #403 BillingPort. */
export interface BillingPort {
  applyCredit(creditId: string): Promise<{ applied: boolean }>;
  pauseWebSubscription(memberId: string): Promise<void>;
  resumeWebSubscription(memberId: string): Promise<void>;
  lostPaidDays(memberId: string, since: Date): Promise<number>;
  cancelWebSubscriptionAtPeriodEnd(memberId: string): Promise<void>;
}

/** MOD-16's cancel command at erasure (MOD-10 plan §4.2); no caller yet (GAP-MOD10-72). */
export interface ErasureBillingPort {
  /** Hands off the cancel of the member's web plan; false when they have none (store plans). */
  cancelWebPlanForErasure(memberId: string): Promise<boolean>;
}
