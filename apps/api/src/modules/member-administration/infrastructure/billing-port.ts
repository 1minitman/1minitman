import type { BillingPort } from '../application/member-actions-ports';

/**
 * The no-op stand-in, for tests only: main.ts wires MOD-10's `billingPort` (P-1284, TRX-1058;
 * GAP-MOD05-10). With it a credit is recorded and not applied, nothing is paused, resumed or
 * cancelled, and no paid days are counted as lost.
 */
export const noopBillingPort: BillingPort = {
  applyCredit: () => Promise.resolve({ applied: false }),
  pauseWebSubscription: () => Promise.resolve(),
  resumeWebSubscription: () => Promise.resolve(),
  lostPaidDays: () => Promise.resolve(0),
  cancelWebSubscriptionAtPeriodEnd: () => Promise.resolve(),
};
