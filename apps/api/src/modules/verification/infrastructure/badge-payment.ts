import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type {
  BadgePayment,
  BadgeRefundView,
  PaidBadgeTransaction,
} from '../application/badge-payment';
import { refundStateOf } from '../domain/submission';

// `BadgePayment` adapters until MOD-10 (P-0415, TRX-224). The purchase and refund rows are read
// from PostgreSQL in every environment; only where a purchase comes from differs:
// - `readerBadgePayment`: the rows as they are (MOD-10 writes them). 402 when there is none.
// - `sandboxBadgePayment` (local, test, staging; PLACEHOLDER, GAP-MOD06-25): with no purchase, records a
//   `sandbox` one at the store price, so the flow can be walked before billing exists.
// - `productionBadgePayment`: no billing yet, so a submit answers 503 (no purchase is invented;
//   GAP-MOD06-25).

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
    // One sandbox purchase per application (the key), at the newest store price.
    const [row] = await tx.execute<{ id: string; provider: string }>(sql`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      SELECT ${memberId}::uuid, pr.product_id, pr.id, pr.provider,
             ${`sandbox:${applicationId}`}, ${`badge_sandbox:${applicationId}`}, 'purchase',
             'succeeded', pr.amount_usd_cents, 'store', 'sandbox'
        FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'black_badge' AND pr.provider = 'app_store'
       ORDER BY pr.version DESC
       LIMIT 1
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id::text AS id, provider::text AS provider`);
    return row
      ? { transactionId: row.id, provider: row.provider }
      : findPurchase(tx, memberId, applicationId);
  },
  refundStatus,
});

export const productionBadgePayment = (): BadgePayment => ({
  name: 'production',
  paidBadgeTransaction: () =>
    Promise.reject(
      new ProblemError('dependency_unavailable', {
        detail: 'Black Badge payment is not available yet.',
      }),
    ),
  refundStatus,
});

/** The adapter for an `APP_ENV`: production refuses until MOD-10; elsewhere the sandbox. */
export const badgePaymentFor = (appEnv: string): BadgePayment =>
  appEnv === 'production' ? productionBadgePayment() : sandboxBadgePayment();
