import {
  applyBillingCredit,
  claimBadgePayment,
  paidDaysBetween,
  recordBillingCredit,
  requestWebBillingHandoff,
  type BillingEnvironment,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type {
  BadgePayment,
  BadgeRefundView,
  BillingPort,
  CreditPort,
  ErasureBillingPort,
  RefundState,
} from './ports';

// MOD-10's real adapters behind the MOD-05, MOD-06, MOD-09 and MOD-16 ports (MOD-10-API-09,
// P-0522, TRX-310). Money and grant writes go through 0127's definers; web plans change only
// through billing.sync's hand-offs, so the API never calls a provider.

const STORE_PROVIDERS = new Set(['app_store']);

const refundStateOf = (status: string | null): RefundState => {
  switch (status) {
    case null:
      return 'none';
    case 'succeeded':
      return 'succeeded';
    case 'failed':
    case 'cancelled':
      return 'failed';
    default:
      return 'pending';
  }
};

const refundStatus = async (tx: Tx, refundId: string | null): Promise<BadgeRefundView> => {
  if (!refundId) return { state: 'none', provider: null, apple_guidance: false };
  const [row] = await tx.execute<{ status: string; provider: string }>(sql`
    SELECT r.status::text AS status, t.provider::text AS provider
      FROM refunds r JOIN transactions t ON t.id = r.transaction_id
     WHERE r.id = ${refundId}::uuid`);
  if (!row) return { state: 'none', provider: null, apple_guidance: false };
  return {
    state: refundStateOf(row.status),
    provider: row.provider,
    apple_guidance: STORE_PROVIDERS.has(row.provider),
  };
};

/** The environments a deployment serves (GAP-MOD10-35): production only in production. */
export const billingEnvironmentsFor = (appEnv: string): BillingEnvironment[] =>
  appEnv === 'production' ? ['production'] : ['production', 'sandbox'];

/**
 * MOD-06's BadgePayment over real billing: the purchase a submit needs, claimed through
 * claim_badge_payment() (0127; GAP-MOD10-29), and the refund behind B10. Replaces #415's
 * `productionBadgePayment` (503) in production; non-production keeps its sandbox purchase.
 */
export const billingBadgePayment = (options: {
  environments: readonly BillingEnvironment[];
}): BadgePayment => ({
  name: 'billing',
  paidBadgeTransaction: (tx, memberId, applicationId) =>
    claimBadgePayment(tx, { memberId, applicationId, environments: options.environments }),
  refundStatus,
});

/**
 * MOD-09's CreditPort: the paid days a restriction's window overlapped, and their booking as a
 * `billing_credits` row (next part) applied as a `restriction_credit` grant. Replaces #480's
 * `pendingCredits` (503 on credit).
 */
export const billingCreditPort = (): CreditPort => ({
  owedDays: (tx, window) =>
    paidDaysBetween(tx, {
      memberId: window.memberId,
      from: new Date(window.startsAt),
      to: new Date(window.endsAt),
    }),
  credit: async (tx, window) => {
    await recordBillingCredit(tx, {
      memberId: window.memberId,
      restrictionId: window.restrictionId,
      days: window.days,
      reason: window.reason,
    });
  },
});

/**
 * MOD-05's BillingPort: credits applied, and a web plan paused, resumed or cancelled at its period
 * end through billing.sync's hand-offs (rules 11–13). Store plans keep billing (AD-25). Replaces
 * `noopBillingPort` (GAP-MOD05-10). Each call runs on `database`'s pool, outside the caller's
 * transaction, as the port's methods take none.
 */
export const billingPort = (database: Database, options: { requestedBy: string }): BillingPort => {
  const handOff = async (memberId: string, kind: 'pause' | 'resume' | 'cancel_at_period_end') => {
    await requestWebBillingHandoff(database.db, {
      memberId,
      kind,
      requestedBy: options.requestedBy,
    });
  };
  return {
    applyCredit: async (creditId) => ({ applied: await applyBillingCredit(database.db, creditId) }),
    pauseWebSubscription: (memberId) => handOff(memberId, 'pause'),
    resumeWebSubscription: (memberId) => handOff(memberId, 'resume'),
    cancelWebSubscriptionAtPeriodEnd: (memberId) => handOff(memberId, 'cancel_at_period_end'),
    lostPaidDays: (memberId, since) =>
      paidDaysBetween(database.db, { memberId, from: since, to: new Date() }),
  };
};

/** MOD-16's cancel at erasure, the same hand-off path (GAP-MOD10-72: no caller yet). */
export const erasureBillingPort = (database: Database): ErasureBillingPort => ({
  cancelWebPlanForErasure: async (memberId) =>
    (await requestWebBillingHandoff(database.db, {
      memberId,
      kind: 'erasure_cancel',
      requestedBy: 'erasure.run',
    })) !== null,
});
