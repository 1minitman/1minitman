import type { Database } from '@1minitman/db';

// The badge refund (MOD-06-WRK-02, P-0419; plan §4.2 "Interface required from MOD-10", item 4).
// Since the coordinator's ruling of 12 Dec 2026 the worker's `badge.refund` is the only refund
// path, so this is the one refund port: MOD-10 supplies the real adapter.

export type BadgePaymentErrorCode = 'unknown_transaction' | 'provider_error' | 'unavailable';

/** `unknown_transaction` is final (a person looks); the others mean "retry on the next run". */
export class BadgePaymentError extends Error {
  constructor(readonly code: BadgePaymentErrorCode) {
    super(`badge refund failed: ${code}`);
    this.name = 'BadgePaymentError';
  }
}

export interface BadgeRefundResult {
  refundId: string;
  /** App Store: no provider call; the member is guided to Apple (OD-04). */
  guidedAppleStep: boolean;
}

export interface BadgeRefunds {
  readonly name: string;
  /**
   * The system refund `{transactionId, reason: 'badge_not_approved'}` for one application,
   * idempotent per application: a repeat with the same `applicationId` returns the first refund.
   */
  refund(input: {
    applicationId: string;
    transactionId: string;
    reason: 'badge_not_approved';
    signal?: AbortSignal;
  }): Promise<BadgeRefundResult>;
}

/** The refunds row's idempotency key for an application's refund: the prefix and the id. */
export const BADGE_REFUND_KEY_PREFIX = 'badge_refund:';
export const badgeRefundKey = (applicationId: string) =>
  `${BADGE_REFUND_KEY_PREFIX}${applicationId}`;

/**
 * GAP-MOD06-23 (PLACEHOLDER): no MOD-10 adapter yet. In `local` and `test` it writes the `pending`
 * system refund row MOD-10 would (`badge_applications.refund_id` references `refunds`), once per
 * application (the row's unique idempotency key); anywhere else every call throws `unavailable`,
 * so no refund is ever recorded that does not exist.
 */
export const placeholderBadgeRefunds = (appEnv: string, database: Database): BadgeRefunds => ({
  name: 'placeholder',
  async refund({ applicationId, transactionId, reason }) {
    if (appEnv !== 'local' && appEnv !== 'test') throw new BadgePaymentError('unavailable');
    const key = badgeRefundKey(applicationId);
    const [paid] = await database.sql<{ provider: string }[]>`
      SELECT provider::text AS provider FROM transactions
       WHERE id = ${transactionId}::uuid AND status = 'succeeded'`;
    if (!paid) throw new BadgePaymentError('unknown_transaction');
    const [made] = await database.sql<{ id: string }[]>`
      INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by,
                           idempotency_key)
      SELECT id, amount_usd_cents, ${reason}::refund_reason_t, 'pending', 'system', ${key}
        FROM transactions WHERE id = ${transactionId}::uuid
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id::text AS id`;
    // A repeat, or a concurrent first call that won: its own statement, so it sees that commit.
    const [first] = made
      ? [made]
      : await database.sql<{ id: string }[]>`
          SELECT id::text AS id FROM refunds WHERE idempotency_key = ${key}`;
    if (!first) throw new BadgePaymentError('provider_error');
    return { refundId: first.id, guidedAppleStep: paid.provider === 'app_store' };
  },
});
