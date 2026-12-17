import type { BillingBanner, BilledVia } from '@1minitman/contracts';

// BL1's banner (MOD-10-API-05a, P-0510; GAP-MOD10-34): one per member, decided here so every client
// shows the same one. When several apply, the first of this order wins: on hold, grace, trial,
// cancelled (ends soon), switching to a lower plan, active.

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
  if (sub.status === 'cancelled' || sub.cancelAtPeriodEnd) return 'cancelled_ends_soon';
  if (sub.scheduledPlan !== null && RANK[sub.scheduledPlan] < RANK[sub.plan]) {
    return 'switching_down';
  }
  return 'active';
};

/** `payment_provider_t` to where a plan is billed; `stripe` is legacy and never written (OD-14). */
export const billedViaOf = (provider: string): BilledVia => {
  if (provider === 'app_store' || provider === 'google_play' || provider === 'flutterwave') {
    return provider;
  }
  throw new Error(`unexpected billing provider ${provider}`);
};
