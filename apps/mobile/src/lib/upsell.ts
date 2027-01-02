import type { UpgradePlan } from '@1minitman/contracts';

/**
 * Where an upsell leads (P-1436; MOD-10 plan §7 "Gating and upsell"): a lock elsewhere opens D15
 * with the plan the API named pre-selected (the `upsell` of a refusal, TR §8.1, or the plan that
 * holds a client-checked entitlement). `B0` (Black Badge) leads nowhere until its screen exists
 * (MOD-06-MOB-01), and so does any value this build does not know: the API may add targets before
 * the app knows them, and nothing links to a screen that is not built.
 */
export interface UpsellTarget {
  href: string;
  plan: UpgradePlan | null;
}

const D15 = '/upgrade/plans';

export const upsellTarget = (value: string | null | undefined): UpsellTarget | null => {
  if (!value) return null;
  if (value === 'D15') return { href: D15, plan: null };
  const match = /^D15\?plan=(premium|gold)$/.exec(value);
  if (match) {
    const plan = match[1] as UpgradePlan;
    return { href: `${D15}?plan=${plan}`, plan };
  }
  return null;
};

/** The upsell for a lock the app checks itself: the plan that holds the entitlement. */
export const planUpsell = (plan: UpgradePlan) => `D15?plan=${plan}`;

/**
 * The next plan up for a member's own limit (a full set of photo slots): Free to Premium once
 * verified (below the Black Badge the way is B0), Premium to Gold, and nothing above Gold.
 */
export const nextPlanUpsell = (held: { plan: string; is_verified: boolean }): string | null => {
  if (held.plan === 'gold') return null;
  if (held.plan === 'premium') return planUpsell('gold');
  return held.is_verified ? planUpsell('premium') : 'B0';
};
