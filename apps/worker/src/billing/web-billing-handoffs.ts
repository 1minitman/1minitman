import type { FlutterwaveClient, FlutterwaveSubscriptionControl } from '@1minitman/billing';
import type postgres from 'postgres';
import { BillingSyncRefusal } from './sync-common';

// MOD-05's suspension pause and resume of a web plan (MOD-05 rules 11–12; MOD-10-API-09, P-0522,
// TRX-310), applied by billing.sync from the `pause:` and `resume:` hand-offs that
// request_web_billing_handoff() (0127) stores. Flutterwave has no pause: a pause cancels the plan
// there (it stops charging) unless it was already stopped, and the resume re-activates it.
// Our subscription row is `paused` meanwhile; its status before the pause is kept on the `paused`
// event and restored. Lost paid days are credited by MOD-05 through apply_billing_credit, so the
// resume does not move the period. Store plans keep billing and never reach here (AD-25).

type Tx = postgres.TransactionSql;
type Data = Record<string, unknown>;

interface Paused {
  id: string;
  plan: string;
  status: string;
  provider_subscription_id: string | null;
  cancel_at_period_end: boolean;
}

const subscriptionOf = async (tx: Tx, data: Data): Promise<Paused & { member: string }> => {
  const sub = data.subscription_id;
  const member = data.member_id;
  if (typeof sub !== 'string' || typeof member !== 'string') {
    throw new BillingSyncRefusal('unreadable_event');
  }
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`billing.member:${member}`}, 0))`;
  const [row] = await tx<Paused[]>`
    SELECT id::text AS id, plan_code::text AS plan, status::text AS status,
           provider_subscription_id, cancel_at_period_end
      FROM subscriptions
     WHERE id = ${sub}::uuid AND user_id = ${member}::uuid AND provider = 'flutterwave'
     FOR UPDATE`;
  if (!row) throw new BillingSyncRefusal('subscription_not_live');
  return { ...row, member };
};

/** Flutterwave's own id; our `fw-tx:` fallback is not one (GAP-MOD10-56). */
const flutterwaveId = (id: string | null) => (id && /^[0-9]+$/.test(id) ? id : null);

const emailOf = async (tx: Tx, member: string) => {
  const [row] = await tx<{ email: string | null }[]>`
    SELECT email::text AS email FROM users WHERE id = ${member}::uuid`;
  return row?.email ?? null;
};

/** The suspension pause: Flutterwave stops charging, our row is `paused`. Twice is once. */
export const applyPause = async (
  tx: Tx,
  client: FlutterwaveClient,
  data: Data,
): Promise<string> => {
  const sub = await subscriptionOf(tx, data);
  if (sub.status === 'paused') return sub.member;
  if (!['active', 'grace', 'cancelled'].includes(sub.status)) {
    throw new BillingSyncRefusal('subscription_not_live');
  }
  // Already stopped (a member's cancel or a downgrade): nothing is charging, so Flutterwave is left
  // alone. A plan in grace may still be retried by Flutterwave (not documented; GAP-MOD10-75), so
  // it counts as charging: stopped now, re-activated at the lift.
  const charging = (sub.status === 'active' || sub.status === 'grace') && !sub.cancel_at_period_end;
  if (charging) {
    const id = flutterwaveId(sub.provider_subscription_id);
    if (!id) throw new BillingSyncRefusal('no_provider_subscription');
    await client.cancelSubscription(id, await emailOf(tx, sub.member));
  }
  await tx`
    UPDATE subscriptions
       SET status = 'paused', paused_at = now(), paused_reason = 'suspension',
           latest_event_at = now(), updated_at = now()
     WHERE id = ${sub.id}::uuid`;
  await tx`
    INSERT INTO subscription_events (subscription_id, event, from_plan, occurred_at, details)
    VALUES (${sub.id}::uuid, 'paused', ${sub.plan}, now(),
            ${JSON.stringify({ store: 'flutterwave', reason: 'suspension', from_status: sub.status, charging, requested_by: data.requested_by ?? null })}::jsonb)`;
  return sub.member;
};

/** The lift: the status before the pause comes back, and a plan that was charging charges again. */
export const applyResume = async (
  tx: Tx,
  control: FlutterwaveSubscriptionControl | null,
  data: Data,
): Promise<string> => {
  const sub = await subscriptionOf(tx, data);
  if (sub.status !== 'paused') return sub.member;
  const [paused] = await tx<{ details: { from_status?: string; charging?: boolean } }[]>`
    SELECT details FROM subscription_events
     WHERE subscription_id = ${sub.id}::uuid AND event = 'paused'
     ORDER BY occurred_at DESC, id DESC
     LIMIT 1`;
  const before = paused?.details.from_status ?? 'active';
  if (paused?.details.charging) {
    if (!control) throw new BillingSyncRefusal('no_subscription_control');
    const id = flutterwaveId(sub.provider_subscription_id);
    if (!id) throw new BillingSyncRefusal('no_provider_subscription');
    await control.activateSubscription(id, await emailOf(tx, sub.member));
  }
  await tx`
    UPDATE subscriptions
       SET status = ${before}::subscription_status_t, paused_at = NULL, paused_reason = NULL,
           latest_event_at = now(), updated_at = now()
     WHERE id = ${sub.id}::uuid`;
  await tx`
    INSERT INTO subscription_events (subscription_id, event, from_plan, occurred_at, details)
    VALUES (${sub.id}::uuid, 'resumed', ${sub.plan}, now(),
            ${JSON.stringify({ store: 'flutterwave', to_status: before, requested_by: data.requested_by ?? null })}::jsonb)`;
  return sub.member;
};

/** MOD-16's erasure: the deletion records that the web plan was cancelled (`web_billing_cancelled_at`). */
export const markErasureCancelled = async (tx: Tx, member: string): Promise<void> => {
  await tx`
    UPDATE account_deletions SET web_billing_cancelled_at = now()
     WHERE user_id = ${member}::uuid AND web_billing_cancelled_at IS NULL`;
};
