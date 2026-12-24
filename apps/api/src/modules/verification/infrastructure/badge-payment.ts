import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type {
  BadgePayment,
  BadgeRefundView,
  PaidBadgeTransaction,
} from '../application/badge-payment';
import { refundStateOf } from '../domain/submission';

// `BadgePayment` adapters (P-0415, TRX-224). The purchase and refund rows are read from PostgreSQL
// in every environment; only where a purchase comes from differs:
// - `readerBadgePayment` (production): the rows as they are (MOD-10 writes them). 402 when there is
//   none; it never mints a purchase.
// - `sandboxBadgePayment` (local, test, staging; PLACEHOLDER, GAP-MOD06-25): with no purchase,
//   records a `sandbox` one at the store price through record_sandbox_badge_purchase() (migration
//   0118, P-0510): the member API writes no billing row itself, and the function refuses in
//   production, works only on the member's own application and returns the existing row on a
//   repeat (coordinator, 16 Dec 2026: the design agreed in 0118).

const STORE_PROVIDERS = new Set(['app_store']);

const refundStatus = async (tx: Tx, refundId: string | null): Promise<BadgeRefundView> => {
  if (!refundId) return { state: 'none', provider: null, apple_guidance: false };
  const [row] = await tx.execute<{ status: string; provider: string }>(sql`
    SELECT r.status, t.provider::text AS provider
      FROM refunds r JOIN transactions t ON t.id = r.transaction_id
     WHERE r.id = ${refundId}::uuid`);
  if (!row) return { state: 'none', provider: null, apple_guidance: false };
  return {
    state: refundStateOf(row.status),
    provider: row.provider,
    apple_guidance: STORE_PROVIDERS.has(row.provider),
  };
};

const findPurchase = async (
  tx: Tx,
  memberId: string,
  applicationId: string,
): Promise<PaidBadgeTransaction | null> => {
  // MOD-06 rule 23 (P-0967; TRX-003): a re-verification application carries the member's
  // original purchase from the start, so it pays with that one again: no new charge.
  const [carried] = await tx.execute<{ id: string; provider: string }>(sql`
    SELECT t.id::text AS id, t.provider::text AS provider
      FROM badge_applications b
      JOIN reverification_requests r ON r.badge_application_id = b.id AND r.status = 'open'
      JOIN transactions t ON t.id = b.payment_transaction_id
     WHERE b.id = ${applicationId}::uuid AND b.user_id = ${memberId}::uuid`);
  if (carried) return { transactionId: carried.id, provider: carried.provider };
  const [row] = await tx.execute<{ id: string; provider: string }>(sql`
    SELECT t.id::text AS id, t.provider::text AS provider
      FROM transactions t JOIN products p ON p.id = t.product_id
     WHERE t.user_id = ${memberId}::uuid AND p.code = 'black_badge'
       AND t.kind = 'purchase' AND t.status = 'succeeded'
       AND NOT EXISTS (SELECT 1 FROM badge_applications b
                        WHERE b.payment_transaction_id = t.id AND b.id <> ${applicationId}::uuid)
     ORDER BY t.occurred_at, t.id
     LIMIT 1`);
  return row ? { transactionId: row.id, provider: row.provider } : null;
};

export const readerBadgePayment = (): BadgePayment => ({
  name: 'reader',
  paidBadgeTransaction: findPurchase,
  refundStatus,
});

export const sandboxBadgePayment = (): BadgePayment => ({
  name: 'sandbox',
  paidBadgeTransaction: async (tx, memberId, applicationId) => {
    const found = await findPurchase(tx, memberId, applicationId);
    if (found) return found;
    // One sandbox purchase per application (the function's key), at the newest store price.
    const [row] = await tx.execute<{ id: string; provider: string }>(sql`
      SELECT transaction_id::text AS id, provider::text AS provider
        FROM record_sandbox_badge_purchase(${memberId}::uuid, ${applicationId}::uuid)`);
    return row ? { transactionId: row.id, provider: row.provider } : null;
  },
  refundStatus,
});

/** The adapter for an `APP_ENV`: production reads real purchases only; elsewhere the sandbox. */
export const badgePaymentFor = (appEnv: string): BadgePayment =>
  appEnv === 'production' ? readerBadgePayment() : sandboxBadgePayment();
