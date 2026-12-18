import type { BillingPort } from '../application/member-actions-ports';

/**
 * Until MOD-10 builds billing, a credit is recorded (`billing_credits.applied_at` NULL) and
 * nothing applies it; MOD-10 replaces this adapter and applies unapplied credits (MOD-05 plan
 * §8, MOD-05-API-05's billing port).
 */
export const noopBillingPort: BillingPort = {
  applyCredit: () => Promise.resolve({ applied: false }),
};
