import type { BillingBanner, BilledVia } from '@1minitman/contracts';

// BL1's banner (MOD-10-API-05a, P-0510; GAP-MOD10-34): one per member, decided here so every client
// shows the same one. When several apply, the first of this order wins: on hold, grace, trial,
// cancelled, switching to a lower plan, ending at the period end, active. A web downgrade is also
// set to end at the period end (Flutterwave stops the higher plan at once, GAP-MOD10-55), so the
// lower plan it scheduled is checked before the end flag: it shows as switching down, as a store
// downgrade does (P-1285, coordinator ruling of 30 Dec 2026). A cancel clears the scheduled plan.

export interface LiveSubscription {
  status: 'trialing' | 'active' | 'grace' | 'on_hold' | 'cancelled' | 'paused';
  cancelAtPeriodEnd: boolean;
  scheduledPlan: 'free' | 'premium' | 'gold' | null;
  plan: 'premium' | 'gold';
}

const RANK = { free: 0, premium: 1, gold: 2 } as const;

export const bannerOf = (sub: LiveSubscription | null): BillingBanner => {
  if (!sub) return 'none';
  if (sub.status === 'on_hold' || sub.status === 'paused') return 'on_hold';
  if (sub.status === 'grace') return 'grace';
  if (sub.status === 'trialing') return 'trial';
  if (sub.status === 'cancelled') return 'cancelled_ends_soon';
  if (sub.scheduledPlan !== null && RANK[sub.scheduledPlan] < RANK[sub.plan]) {
    return 'switching_down';
  }
  if (sub.cancelAtPeriodEnd) return 'cancelled_ends_soon';
  return 'active';
};

/** `payment_provider_t` to where a plan is billed; `stripe` is legacy and never written (OD-14). */
export const billedViaOf = (provider: string): BilledVia => {
  if (provider === 'app_store' || provider === 'google_play' || provider === 'flutterwave') {
    return provider;
  }
  throw new Error(`unexpected billing provider ${provider}`);
};
