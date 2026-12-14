import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { WebCheckoutStore } from '../application/web-checkout';
import { VERIFY_EVENT_PREFIX } from './flutterwave-webhook';

// Reads for web checkout, as the member (row security), and the one write the API makes: handing a
// payment Flutterwave confirmed to `billing.sync` as a stored event (MOD-10-API-04a, P-0512).

/** The statuses `uq_subs_one_live` counts as live (rule 5; `on_hold` included, OD-37). */
const LIVE = sql`('trialing', 'active', 'grace', 'on_hold', 'cancelled', 'paused')`;

export const postgresWebCheckoutStore = (database: Database): WebCheckoutStore => ({
  facts: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{
        email: string | null;
        verified: boolean;
        badge_paid: boolean;
        live: boolean;
      }>(sql`
        SELECT member_email(u.id)::text AS email, u.is_verified AS verified,
               EXISTS (SELECT 1 FROM transactions t JOIN products p ON p.id = t.product_id
                        WHERE t.user_id = u.id AND p.code = 'black_badge'
                          AND t.kind = 'purchase' AND t.status = 'succeeded') AS badge_paid,
               EXISTS (SELECT 1 FROM subscriptions s
                        WHERE s.user_id = u.id AND s.status IN ${LIVE}) AS live
          FROM users u WHERE u.id = ${memberId}::uuid`);
      return {
        email: row?.email ?? null,
        verified: row?.verified ?? false,
        badgePaid: row?.badge_paid ?? false,
        liveSubscription: row?.live ?? false,
      };
    }),

  async price(productCode) {
    const [row] = await database.db.execute<{
      price_id: string;
      amount: number;
      provider_product_id: string;
    }>(sql`
      SELECT pr.id::text AS price_id, pr.amount_usd_cents::int AS amount, pr.provider_product_id
        FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = ${productCode} AND pr.provider = 'flutterwave'
         AND pr.is_active AND pr.valid_to IS NULL
       ORDER BY pr.version DESC LIMIT 1`);
    return row
      ? {
          priceId: row.price_id,
          amountUsdCents: row.amount,
          providerProductId: row.provider_product_id,
        }
      : null;
  },

  applied: (memberId, txRef) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ status: string }>(sql`
        SELECT status::text AS status FROM transactions
         WHERE user_id = ${memberId}::uuid AND idempotency_key = ${`flutterwave:${txRef}`}`);
      if (!row) return null;
      return row.status === 'failed' ? 'failed' : 'succeeded';
    }),

  async handOff(txRef, flutterwaveId) {
    await database.db.execute(sql`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`${VERIFY_EVENT_PREFIX}${txRef}`}, 'charge.completed', true,
              ${JSON.stringify({ source: 'verify', data: { id: flutterwaveId, tx_ref: txRef } })}::jsonb)
      ON CONFLICT (provider, event_id) DO NOTHING`);
  },
});
