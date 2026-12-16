import type { Database } from '@1minitman/db';

// The system refund command in the worker (MOD-10-API-08a, P-0519; rule 13; TRX-308): the same
// request as the API's `createSystemRefunds`, for jobs that run here (MOD-06's `badge.refund`,
// through MOD-10-API-09's BadgeRefunds adapter). It writes the refund request (`pending`,
// `initiated_by = 'system'`, no approval: rule 14 gates admins only) and its `refund:<id>` hand-off;
// `billing.sync` refunds at the provider. Rule 15 is the database's (`refund_amount_guard()`).

export type SystemRefundReason = 'badge_not_approved' | 'service_issue' | 'duplicate';
export type RefundAccessAction = 'keep_until_period_end' | 'revoke_now' | 'not_applicable';

export interface SystemRefundRequest {
  transactionId: string;
  amountUsdCents: number;
  reason: SystemRefundReason;
  /** Absent: `not_applicable` for a one-off product, `revoke_now` for a plan (GAP-MOD10-65). */
  accessAction?: RefundAccessAction;
  /** Asking again with the same key answers the first refund. */
  idempotencyKey: string;
}

/**
 * `guided`: an App Store purchase (rule 13). The request is recorded `pending` and marked
 * `store_guided`, with no hand-off: Apple refunds it, the member is guided there, and RevenueCat's
 * store refund event settles the row (it never expires; coordinator, 14 Dec 2026).
 * `validation`: more than remains, or not paid.
 */
export type SystemRefundResult =
  { ok: true; refundId: string; guided: boolean } | { ok: false; code: 'not_found' | 'validation' };

export interface WorkerSystemRefunds {
  request(input: SystemRefundRequest): Promise<SystemRefundResult>;
}

/** Who refunds a provider's purchases: us (Flutterwave; Google Play through RevenueCat). */
const HAND_OFF_PROVIDER: Record<string, string> = {
  flutterwave: 'flutterwave',
  google_play: 'revenuecat',
};

export const createWorkerSystemRefunds = (database: Database): WorkerSystemRefunds => ({
  request: (input) =>
    database.sql.begin(async (tx): Promise<SystemRefundResult> => {
      const key = `system:${input.idempotencyKey}`;
      const [before] = await tx<{ id: string; guided: boolean }[]>`
        SELECT id::text AS id, store_guided AS guided FROM refunds WHERE idempotency_key = ${key}`;
      if (before) return { ok: true, refundId: before.id, guided: before.guided };
      if (!/^[0-9a-f-]{36}$/i.test(input.transactionId)) return { ok: false, code: 'not_found' };
      const [paid] = await tx<
        { provider: string; status: string; paid: number; kind: string; taken: number }[]
      >`
        SELECT t.provider::text AS provider, t.status::text AS status,
               t.amount_usd_cents::int AS paid, p.kind::text AS kind,
               (SELECT coalesce(sum(r.amount_usd_cents), 0)::int FROM refunds r
                 WHERE r.transaction_id = t.id
                   AND r.status IN ('pending_approval', 'pending', 'processing', 'succeeded')) AS taken
          FROM transactions t JOIN products p ON p.id = t.product_id
         WHERE t.id = ${input.transactionId}::uuid
         FOR UPDATE OF t`;
      if (!paid) return { ok: false, code: 'not_found' };
      const provider = HAND_OFF_PROVIDER[paid.provider];
      const guided = paid.provider === 'app_store';
      if (!provider && !guided) return { ok: false, code: 'not_found' };
      if (
        !['succeeded', 'partially_refunded'].includes(paid.status) ||
        input.amountUsdCents < 1 ||
        paid.taken + input.amountUsdCents > paid.paid
      ) {
        return { ok: false, code: 'validation' };
      }
      const accessAction =
        input.accessAction ?? (paid.kind === 'one_off' ? 'not_applicable' : 'revoke_now');
      const [made] = await tx<{ id: string }[]>`
        INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by,
                             idempotency_key, access_action, store_guided)
        VALUES (${input.transactionId}::uuid, ${input.amountUsdCents},
                ${input.reason}::refund_reason_t, 'pending', 'system', ${key}, ${accessAction},
                ${guided})
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING id::text AS id`;
      if (!made) {
        // A concurrent first call won: its own statement sees that commit.
        const [first] = await tx<{ id: string; guided: boolean }[]>`
          SELECT id::text AS id, store_guided AS guided FROM refunds WHERE idempotency_key = ${key}`;
        return { ok: true, refundId: first!.id, guided: first!.guided };
      }
      if (guided) return { ok: true, refundId: made.id, guided };
      await tx`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
        VALUES (${provider!}, ${`refund:${made.id}`}, 'refund.request', true,
                ${JSON.stringify({ source: 'refund', data: { refund_id: made.id } })}::jsonb)
        ON CONFLICT (provider, event_id) DO NOTHING`;
      return { ok: true, refundId: made.id, guided };
    }),
});
