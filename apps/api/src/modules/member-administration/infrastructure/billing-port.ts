import type { BillingPort } from '../application/member-actions-ports';

/**
 * Until MOD-10 builds billing, a credit is recorded (`billing_credits.applied_at` NULL) and
 * nothing applies it; MOD-10 replaces this adapter and applies unapplied credits (MOD-05 plan
 * §8, MOD-05-API-05's billing port).
 */
export const noopBillingPort: BillingPort = {
  applyCredit: () => Promise.resolve({ applied: false }),
  // GAP-MOD05-10 (PLACEHOLDER): no web subscription is paused or resumed, and no paid days are
  // counted as lost, until MOD-10.
  pauseWebSubscription: () => Promise.resolve(),
  resumeWebSubscription: () => Promise.resolve(),
  lostPaidDays: () => Promise.resolve(0),
  // GAP-MOD05-10 (PLACEHOLDER): a banned member's web subscription is not cancelled until MOD-10.
  cancelWebSubscriptionAtPeriodEnd: () => Promise.resolve(),
};
