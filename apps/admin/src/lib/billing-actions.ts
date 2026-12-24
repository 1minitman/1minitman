import { AdminSubscriptionChangeSchema, type AdminPlansSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import type { AdminSubscription } from './billing';

// A19's actions on a web subscription (MOD-10-ADM-01, P-0912; TRX-687; the API is P-0875's):
// which of cancel, resume, pause, unpause and change the page offers for a plan, as the API's
// own checks would let them through (a 409 still speaks when the row moved meanwhile). A
// store-billed plan offers none: the member changes it in the store. Unpause is an admin's
// pause only; a suspension's or the store's is lifted where it was set (coordinator, 23 Dec
// 2026). The plans a change can go to come from the API's plans list and its rank, never a
// fixed order (rule 3). Pure: the page and its tests share it.

export const SUBSCRIPTION_ACTIONS = ['cancel', 'resume', 'pause', 'unpause', 'change'] as const;
export type SubscriptionAction = (typeof SUBSCRIPTION_ACTIONS)[number];
export type AdminPlan = z.infer<typeof AdminPlansSchema>['items'][number];
/** The plans the change body takes: what the API itself would accept. */
const CHANGE_PLANS: readonly string[] = AdminSubscriptionChangeSchema.shape.plan.options;

type ActionRow = Pick<
  AdminSubscription,
  | 'provider'
  | 'status'
  | 'plan'
  | 'cancel_at_period_end'
  | 'scheduled_plan'
  | 'paused_reason'
  | 'current_period_end'
>;

/** The active plans ranked strictly below `current` by the API's rank, highest first. */
export const lowerPlans = (current: string, plans: readonly AdminPlan[]): AdminPlan[] => {
  const from = plans.find((plan) => plan.code === current);
  if (!from) return [];
  return plans
    .filter((plan) => plan.is_active && plan.rank < from.rank)
    .sort((a, b) => b.rank - a.rank);
};

/**
 * The plans a downgrade can go to: the lower plans the change body takes, highest first (the
 * dialog preselects the first, so the nearest plan down).
 */
export const downgradeTargets = (current: string, plans: readonly AdminPlan[]): AdminPlan[] =>
  lowerPlans(current, plans).filter((plan) => CHANGE_PLANS.includes(plan.code));

/** The actions offered for a subscription now, in the page's order. */
export const subscriptionActions = (
  sub: ActionRow,
  plans: readonly AdminPlan[] | undefined,
  now: Date,
): SubscriptionAction[] => {
  if (sub.provider !== 'flutterwave') return [];
  const live = sub.status === 'active' || sub.status === 'grace';
  const paused = sub.status === 'paused';
  const ended = new Date(sub.current_period_end).getTime() <= now.getTime();
  const offered: Record<SubscriptionAction, boolean> = {
    // A scheduled downgrade can still become a cancel; a cancel cannot repeat.
    cancel: live && !(sub.cancel_at_period_end && !sub.scheduled_plan),
    resume: sub.cancel_at_period_end && !paused && !ended,
    pause: !paused && (live || sub.status === 'cancelled'),
    unpause: paused && sub.paused_reason === 'admin',
    change: live && !sub.cancel_at_period_end && downgradeTargets(sub.plan, plans ?? []).length > 0,
  };
  return SUBSCRIPTION_ACTIONS.filter((action) => offered[action]);
};
