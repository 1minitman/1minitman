// MOD-10-WEB-01b part 1 (P-0905; TRX-680): P5 and GD5 on the web, starting Premium or Gold.
// Pure rules, no React. The plans and prices come from `GET /v1/plans`, the steps still needed
// from `GET /v1/upgrade?plan=`, the start from `POST /v1/billing/flutterwave/subscription`.

import type { ApiProblem } from './problem';

export type PaidPlan = 'premium' | 'gold';
export const PAID_PLANS: readonly PaidPlan[] = ['premium', 'gold'];

/** The parts of a `GET /v1/plans` row the offer reads. */
export interface PlanRow {
  code: 'free' | 'premium' | 'gold';
  name_key: string;
  tagline_key: string | null;
  key_perk_keys: string[];
  prices: { provider: string; amount_usd_cents: number; interval: 'none' | 'month' }[] | null;
}

/**
 * The web price: Flutterwave's monthly price, in USD cents. Null when the plan is sold but no
 * web price can be charged yet (`prices: null`, or no Flutterwave price; GAP-MOD10-30).
 */
export const webPriceOf = (row: PlanRow | undefined): number | null =>
  row?.prices?.find((price) => price.provider === 'flutterwave' && price.interval === 'month')
    ?.amount_usd_cents ?? null;

/** The parts of `GET /v1/upgrade` the offer reads. */
export interface UpgradeView {
  held: boolean;
  steps: { step: string; done: boolean }[];
  next: string | null;
}

/**
 * What one plan's offer shows:
 * - `badgeFirst`: the member is not verified (403 `entitlement`); the Black Badge comes first;
 * - `held`: the member holds this plan or a higher one;
 * - `steps`: steps are still to be done in the app (their names, in order);
 * - `ready`: everything but paying is done.
 */
export type Offer =
  { kind: 'badgeFirst' } | { kind: 'held' } | { kind: 'steps'; left: string[] } | { kind: 'ready' };

export const offerOf = (
  view: UpgradeView | undefined,
  refusal: ApiProblem | null,
): Offer | null => {
  if (refusal?.reason === 'entitlement') return { kind: 'badgeFirst' };
  if (!view) return null;
  if (view.held) return { kind: 'held' };
  if (view.next === null || view.next === 'pay') return { kind: 'ready' };
  return {
    kind: 'steps',
    left: view.steps.filter((step) => !step.done && step.step !== 'pay').map((step) => step.step),
  };
};

/** The member's own plan rank: a member on Gold has no Premium offer to start. */
const RANK = { free: 0, premium: 1, gold: 2 } as const;

/**
 * Whether the web may read `GET /v1/upgrade` for `plan` (P-0919's habit on the client side too):
 * only with no live subscription and the plan not already held, so a web read never meets a held
 * plan's pending action.
 */
export const mayAskUpgrade = (
  billing: { plan: 'free' | 'premium' | 'gold'; subscription: unknown } | undefined,
  plan: PaidPlan,
) => billing !== undefined && billing.subscription === null && RANK[billing.plan] < RANK[plan];
