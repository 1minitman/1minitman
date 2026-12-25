import type { ProviderSubscription } from './client';

// What RevenueCat's records mean in our billing terms (MOD-10-API-03, P-0508; plan §4.3 rules 7,
// 9; TRX-296). Pure: no secrets, no I/O. Used by `billing.sync` (worker) and restore (P-0511).

/** The previous subscription row, as far as the rules need it. */
export interface PreviousSubscription {
  status: string;
}

/** The status the provider's record means now (the event never decides alone). */
export const statusOf = (state: ProviderSubscription, now: Date, paused: boolean): string => {
  if (state.refundedAt) return 'refunded';
  if (paused) return 'paused';
  const expires = state.expiresAt ? new Date(state.expiresAt) : null;
  const graceUntil = state.gracePeriodExpiresAt ? new Date(state.gracePeriodExpiresAt) : null;
  if (state.billingIssueAt && graceUntil && graceUntil > now) return 'grace';
  if (expires && expires <= now) return state.billingIssueAt ? 'on_hold' : 'lapsed';
  if (state.billingIssueAt) return 'grace';
  return state.periodType === 'trial' ? 'trialing' : 'active';
};

/**
 * P-1039 (TRX-815): whether the provider's record says the subscription is paused now. The record
 * decides, never the event's type: a pause event read after the resume finds it not paused.
 */
export const pausedOf = (state: ProviderSubscription, now: Date): boolean =>
  !!state.autoResumeAt && new Date(state.autoResumeAt) > now;

/** Statuses that keep access (rule 9: grace keeps it; on_hold, lapse, refund and pause do not). */
export const LIVE_STATUSES: ReadonlySet<string> = new Set(['trialing', 'active', 'grace']);

/** The `subscription_event_t` an event records. */
export const eventOf = (
  type: string,
  previous: PreviousSubscription | undefined,
  next: { status: string; rank: number | null },
  previousRank: number | null,
): string => {
  switch (type) {
    case 'INITIAL_PURCHASE':
      return next.status === 'trialing' ? 'trial_started' : 'created';
    case 'RENEWAL':
      return previous?.status === 'trialing' ? 'trial_converted' : 'renewed';
    case 'PRODUCT_CHANGE':
      return (next.rank ?? 0) > (previousRank ?? 0) ? 'upgraded' : 'downgrade_scheduled';
    case 'CANCELLATION':
      return previous?.status === 'trialing' ? 'trial_cancelled' : 'cancel_scheduled';
    case 'UNCANCELLATION':
      return 'uncancelled';
    case 'BILLING_ISSUE':
      return 'grace_started';
    case 'EXPIRATION':
      return 'lapsed';
    case 'REFUND':
      return 'refunded';
    case 'SUBSCRIPTION_PAUSED':
      return 'paused';
    default:
      return 'restored';
  }
};

/** The money row an event writes, if any (a trial start and a cancellation move no money). */
export const transactionKindOf = (eventName: string): string | null => {
  switch (eventName) {
    case 'created':
      return 'purchase';
    case 'renewed':
      return 'renewal';
    case 'trial_converted':
      return 'trial_conversion';
    case 'upgraded':
      return 'upgrade';
    default:
      return null;
  }
};
