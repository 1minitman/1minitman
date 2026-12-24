// MOD-10-WEB-02b (P-0907; TRX-682): BL3 and the web plan's own actions. Pure rules, no React.
//
// For a web-billed plan only (a store plan is changed in the store; BL1 links there):
// - BL3 "Before you go": optional reasons (`subscriptions.cancel_reasons`), Keep plan, the
//   lower plan (Gold → Premium through `POST /v1/billing/flutterwave/subscription/change`, shown
//   with the downgrade preview; for Premium the lower plan is Free, which is the cancel itself),
//   and Cancel (`POST /v1/billing/flutterwave/subscription/cancel`, 202, applied within a minute);
// - in grace only, retry the renewal with a card (`POST …/subscription/payment-method`, a hosted
//   checkout; GAP-MOD10-58: there is no card change without a payment).
// Rulings: coordinator, 24 Dec 2026. The app-only links of BL3 (D1·F, H3) are not on the web.

import type { BillingSummary } from './billing-account';
import type { MessageKey } from './i18n';

/** `subscriptions.cancel_reasons`, in the spec's order. */
export const CANCEL_REASONS = ['cost', 'met', 'few', 'break', 'unsafe', 'other'] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

/** What the web may do with the member's live plan. */
export interface Manage {
  /** BL3's cancel: the plan is not already set to end. */
  cancel: boolean;
  /** BL3's lower plan when it is a paid one (Gold → Premium); null when it is Free. */
  lowerPlan: 'premium' | null;
  /** In grace or on hold: retry the failed renewal with a card. */
  retryCard: boolean;
  /**
   * P-0936 (TRX-711): set to end, or switching down at the period end: "Keep my plan" undoes it
   * (`POST /v1/billing/flutterwave/subscription/resume`, P-0935). Not while a renewal has failed.
   */
  keep: boolean;
}

/** Null when the web has nothing to offer: no live plan, or one billed by a store. */
export const manageOf = (billing: BillingSummary | undefined): Manage | null => {
  const subscription = billing?.subscription;
  if (!billing || !subscription || subscription.billed_via !== 'flutterwave') return null;
  const failing =
    billing.banner === 'grace' ||
    billing.banner === 'on_hold' ||
    subscription.grace_ends_at !== null;
  const ending = billing.banner === 'cancelled_ends_soon';
  const scheduled = subscription.scheduled_plan !== null || billing.banner === 'switching_down';
  return {
    cancel: !ending,
    lowerPlan: subscription.plan === 'gold' && !ending && !scheduled && !failing ? 'premium' : null,
    retryCard: failing,
    keep: (ending || scheduled) && !failing,
  };
};

/**
 * The cancel's body: the reasons chosen, once each and in the spec's order, or none (a reason is
 * optional; the API takes at most the six).
 */
export const cancelBody = (chosen: readonly CancelReason[]) => ({
  reasons: CANCEL_REASONS.filter((reason) => chosen.includes(reason)),
});

/** P-0936: BL1 shows the undo once its banner no longer says the plan ends or switches. */
export const keepApplied = (billing: BillingSummary | undefined) =>
  billing !== undefined &&
  billing.banner !== 'cancelled_ends_soon' &&
  billing.banner !== 'switching_down' &&
  billing.subscription?.scheduled_plan == null;

/** BL1 shows the cancel once its banner says so (applied within about a minute). */
export const cancelApplied = (billing: BillingSummary | undefined) =>
  billing?.banner === 'cancelled_ends_soon';

/** How long and how often BL1 is read again after the 202 (coordinator, 24 Dec 2026). */
export const SETTLE_EVERY_MS = 5000;
export const SETTLE_FOR_MS = 60_000;

/** The downgrade preview's date: when Premium starts and nothing is due; null otherwise. */
export const downgradeDateOf = (
  preview: { kind: 'upgrade' | 'downgrade'; effective_at: string | null } | undefined,
): string | null => (preview?.kind === 'downgrade' ? preview.effective_at : null);

/** The line for a refusal of these actions; null for one the shared wording covers. */
export const manageRefusalKey = (reason: string): MessageKey | null => {
  switch (reason) {
    case 'payment_declined':
      return 'web.billing.manage.declined';
    case 'subscription_ending':
      return 'web.billing.manage.ending';
    case 'store_billed':
      return 'web.billing.manage.storeBilled';
    case 'not_in_grace':
      return 'web.billing.manage.notInGrace';
    case 'illegal_state':
      return 'web.billing.manage.nothingToKeep';
    case 'dependency_unavailable':
      return 'web.billing.manage.unavailable';
    default:
      return null;
  }
};
