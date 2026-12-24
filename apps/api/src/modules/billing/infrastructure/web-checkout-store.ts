import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { LivePlan, WebCheckoutStore } from '../application/web-checkout';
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

  async sessionDevice(memberId, sessionId) {
    const [row] = await database.db.execute<{ device_id: string | null }>(sql`
      SELECT device_id::text AS device_id FROM sessions
       WHERE id = ${sessionId}::uuid AND user_id = ${memberId}::uuid`);
    return row?.device_id ?? null;
  },
  async handOff(txRef, flutterwaveId) {
    await database.db.execute(sql`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`${VERIFY_EVENT_PREFIX}${txRef}`}, 'charge.completed', true,
              ${JSON.stringify({ source: 'verify', data: { id: flutterwaveId, tx_ref: txRef } })}::jsonb)
      ON CONFLICT (provider, event_id) DO NOTHING`);
  },

  livePlan: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{
        id: string;
        provider: string;
        plan: 'premium' | 'gold';
        price: number;
        actionable: boolean;
        status: string;
        period_start: string;
        period_end: string;
        cancel_at_period_end: boolean;
        scheduled_plan: 'premium' | 'gold' | null;
      }>(sql`
        SELECT s.id::text AS id, s.provider::text AS provider, s.plan_code::text AS plan,
               p.amount_usd_cents::int AS price,
               -- The member API reads no vendor reference (TRX-298): a yes or no, from 0124.
               flutterwave_subscription_actionable(s.id) AS actionable,
               s.status::text AS status, s.current_period_start::text AS period_start,
               s.current_period_end::text AS period_end, s.cancel_at_period_end,
               s.scheduled_plan_code::text AS scheduled_plan
          FROM subscriptions s JOIN prices p ON p.id = s.price_id
         WHERE s.user_id = ${memberId}::uuid AND s.status IN ${LIVE}
         LIMIT 1`);
      if (!row) return null;
      const live: LivePlan = {
        id: row.id,
        provider: row.provider,
        plan: row.plan,
        priceUsdCents: row.price,
        flutterwaveActionable: row.actionable,
        status: row.status,
        periodStart: new Date(row.period_start),
        periodEnd: new Date(row.period_end),
        cancelAtPeriodEnd: row.cancel_at_period_end,
        scheduledPlan: row.scheduled_plan,
      };
      return live;
    }),

  async nextRenewal(at) {
    // The month arithmetic billing.sync uses for a new web period (flutterwave-sync.ts).
    const [row] = await database.db.execute<{ next: string }>(sql`
      SELECT (${at.toISOString()}::timestamptz + interval '1 month')::text AS next`);
    return new Date(row!.next);
  },

  async handOffChange(change) {
    const data =
      change.kind === 'cancel'
        ? {
            subscription_id: change.subscriptionId,
            member_id: change.memberId,
            reasons: change.reasons,
          }
        : change.kind === 'downgrade'
          ? {
              subscription_id: change.subscriptionId,
              member_id: change.memberId,
              plan: change.plan,
            }
          : // P-0935: applied by billing.sync's uncancel, as an admin's resume is (P-0875).
            {
              subscription_id: change.subscriptionId,
              member_id: change.memberId,
              requested_by: `member:${change.memberId}`,
            };
    await database.db.execute(sql`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`${change.kind}:${change.subscriptionId}:${change.requestKey}`},
              ${`subscription.${change.kind}`}, true,
              ${JSON.stringify({ source: change.kind, data })}::jsonb)
      ON CONFLICT (provider, event_id) DO NOTHING`);
  },
});
