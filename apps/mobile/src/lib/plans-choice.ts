import type { UpgradePlan } from '@1minitman/contracts';
import { flowOf, payHref, stepHref } from './upgrade-flow';
import type { UpgradeView } from './upgrade';

/**
 * D15's choices (MOD-10-MOB-01, P-1434): which plan is picked when it opens, which can be picked,
 * and where Continue goes. The route's `plan` only pre-selects (P-1457): names, prices and what the
 * member holds are the server's and the store's.
 */

export const PLAN_RANK = { free: 0, premium: 1, gold: 2 } as const;
export type HeldPlan = keyof typeof PLAN_RANK;

/** A paid plan above the one held can be chosen; the held plan and those below cannot. */
export const canChoose = (plan: UpgradePlan, held: HeldPlan) => PLAN_RANK[plan] > PLAN_RANK[held];

/**
 * The plan picked when D15 opens: the one the trigger named (the `upsell` of a gating refusal,
 * TR §8.1) when it can still be chosen, else the first plan above the one held; null when the
 * member holds the top plan.
 */
export const preselected = (
  param: string | string[] | undefined,
  held: HeldPlan,
): UpgradePlan | null => {
  const named = flowOf(param);
  if (named && canChoose(named, held)) return named;
  if (canChoose('premium', held)) return 'premium';
  if (canChoose('gold', held)) return 'gold';
  return null;
};

export type Onward =
  | { kind: 'step'; href: string }
  | { kind: 'pay'; href: string }
  | { kind: 'web'; url: string }
  | { kind: 'unavailable' };

/**
 * Where Continue goes for `plan`: its first step not done yet (P1–P4, GD2–GD4), then the pay
 * step: P5/GD5 in a build with the store purchase, else the billing web app while the link-out is
 * allowed (P-1110), else nowhere (the member is told buying is not available in this app).
 */
export const onward = (
  plan: UpgradePlan,
  view: UpgradeView,
  store: boolean,
  webApp: string | null,
): Onward => {
  const next = view.steps.find((entry) => !entry.done)?.step ?? 'pay';
  const href = next === 'pay' ? null : stepHref(plan, next);
  if (href) return { kind: 'step', href };
  if (store) return { kind: 'pay', href: payHref(plan) };
  if (webApp) return { kind: 'web', url: webApp };
  return { kind: 'unavailable' };
};
