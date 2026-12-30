import type postgres from 'postgres';

// P-1313 (TRX-1087; ruling 9, reviewer's nit on #1239). A web plan goes into grace as
// `renewal_unconfirmed` when its period end and the access buffer passed with no charge recorded and
// Flutterwave could not be asked. Nobody has seen that the renewal did not come, so the plan is not
// ended at the end of grace until `billing.renewal_watch` has asked Flutterwave again and recorded
// the answer: a `billing_issue` event with `reason: 'renewal_confirmed'`, written by `billing.sync`,
// later than the grace's own `grace_started` event. A late charge recovers the row as usual.

/**
 * The condition, on a subscription aliased `s`, that its latest `grace_started` is
 * `renewal_unconfirmed` and no confirmation has been recorded after it.
 */
export const unconfirmedGrace = (sql: postgres.Sql | postgres.TransactionSql) => sql`
  EXISTS (SELECT 1
            FROM (SELECT g.id, g.details ->> 'reason' AS reason FROM subscription_events g
                   WHERE g.subscription_id = s.id AND g.event = 'grace_started'
                   ORDER BY g.occurred_at DESC, g.id DESC LIMIT 1) latest
           WHERE latest.reason = 'renewal_unconfirmed'
             AND NOT EXISTS (SELECT 1 FROM subscription_events c
                              WHERE c.subscription_id = s.id AND c.event = 'billing_issue'
                                AND c.details ->> 'reason' = 'renewal_confirmed'
                                AND c.id > latest.id))`;
