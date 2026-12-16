import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

/*
 * The database half of MOD-10's real adapters behind other modules' ports (MOD-10-API-09, P-0522,
 * TRX-310; migration 0127). Money and grant writes go through the definers only; each call runs
 * in the caller's transaction (or on its pool), as `grantEntitlement` does.
 */

type Exec = Pick<Tx, 'execute'>;

/** The environments a deployment serves: production only in production (GAP-MOD10-35, TRX-298). */
export type BillingEnvironment = 'production' | 'sandbox';

/** A web-plan hand-off for billing.sync (MOD-05 rules 11–13, MOD-16 erasure). */
export type WebBillingHandoff = 'pause' | 'resume' | 'cancel_at_period_end' | 'erasure_cancel';

/**
 * MOD-06 at submit: the member's purchase that pays for `applicationId` (the one it holds, or a
 * free one), claimed (its `fulfilment_pending_at` cleared, GAP-MOD10-29); null when there is none.
 */
export const claimBadgePayment = async (
  tx: Exec,
  input: { memberId: string; applicationId: string; environments: readonly BillingEnvironment[] },
): Promise<{ transactionId: string; provider: string } | null> => {
  const [row] = await tx.execute<{ transaction_id: string; provider: string }>(sql`
    SELECT transaction_id::text AS transaction_id, provider
      FROM claim_badge_payment(${input.memberId}::uuid, ${input.applicationId}::uuid,
                               ${`{${input.environments.join(',')}}`}::text[])`);
  return row ? { transactionId: row.transaction_id, provider: row.provider } : null;
};

/** Stores the hand-off for the member's web plan; its event id, or null without one (store plan). */
export const requestWebBillingHandoff = async (
  tx: Exec,
  input: { memberId: string; kind: WebBillingHandoff; requestedBy: string },
): Promise<string | null> => {
  const [row] = await tx.execute<{ event_id: string | null }>(sql`
    SELECT request_web_billing_handoff(${input.memberId}::uuid, ${input.kind},
                                       ${input.requestedBy}) AS event_id`);
  return row?.event_id ?? null;
};

/** Applies a credit row as a `restriction_credit` grant; false when the member has no paid plan. */
export const applyBillingCredit = async (tx: Exec, creditId: string): Promise<boolean> => {
  const [row] = await tx.execute<{ applied: boolean }>(sql`
    SELECT apply_billing_credit(${creditId}::uuid) AS applied`);
  return row?.applied === true;
};

/** Books `days` for a restriction under the next free part, then applies it; the credit's id. */
export const recordBillingCredit = async (
  tx: Exec,
  input: { memberId: string; restrictionId: string; days: number; reason: string },
): Promise<string> => {
  const [row] = await tx.execute<{ id: string }>(sql`
    SELECT record_billing_credit(${input.memberId}::uuid, ${input.restrictionId}::uuid,
                                 ${input.days}::int, ${input.reason})::text AS id`);
  return row!.id;
};

/**
 * Paid days the member had between `from` and `to`, rounded up: the union of their paid
 * subscription and trial grants (a grant with no end runs to `to`, a revoked one stops at its
 * revocation) cut to the window, so two grants over the same days count once. MOD-05's lostPaidDays and MOD-09's owedDays.
 */
export const paidDaysBetween = async (
  tx: Exec,
  input: { memberId: string; from: Date; to: Date },
): Promise<number> => {
  if (!(input.to > input.from)) return 0;
  const [row] = await tx.execute<{ days: number }>(sql`
    WITH paid AS (
      SELECT range_agg(tstzrange(g.starts_at, g.until))
               * tstzmultirange(tstzrange(${input.from.toISOString()}::timestamptz,
                                          ${input.to.toISOString()}::timestamptz)) AS spans
        FROM (SELECT starts_at,
                     -- A grant runs to its end (the window's end without one) and stops when revoked.
                     least(coalesce(ends_at, ${input.to.toISOString()}::timestamptz),
                           coalesce(revoked_at, 'infinity'::timestamptz)) AS until
                FROM entitlement_grants
               WHERE user_id = ${input.memberId}::uuid AND source IN ('subscription', 'trial')
                 AND plan_code IN ('premium', 'gold')) g
       WHERE g.starts_at < g.until)
    SELECT coalesce(ceil(sum(extract(epoch FROM upper(s) - lower(s))) / 86400), 0)::int AS days
      FROM paid, unnest(paid.spans) AS s`);
  return row?.days ?? 0;
};
