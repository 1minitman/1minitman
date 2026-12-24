// MOD-10-WEB-01b part 2 (P-0906; TRX-681): GD5's proration preview on the web, a live web Premium
// plan moving up to Gold. Pure rules, no React. The preview is `GET /v1/billing/proration-preview`
// (P-0885, TRX-660) and paying is `POST /v1/billing/flutterwave/subscription/change`: the same
// checks and amounts, so the page never shows an amount the change would not charge. A downgrade
// (preview and action) is WEB-02b, P-0907 (coordinator, 24 Dec 2026).

import type { BillingSummary } from './billing-account';
import type { MessageKey } from './i18n';

/** `ProrationPreview`, as the API answers it. */
export interface ProrationPreview {
  plan: 'premium' | 'gold';
  current_plan: 'premium' | 'gold';
  kind: 'upgrade' | 'downgrade';
  current_price_usd_cents: number;
  new_price_usd_cents: number | null;
  credit_usd_cents: number | null;
  due_usd_cents: number | null;
  as_of: string;
  next_renewal_at: string | null;
  effective_at: string | null;
}

/** Banners under which the change refuses (402 `payment_declined`, 409 `subscription_ending`). */
const NOT_NOW = new Set(['on_hold', 'grace', 'cancelled_ends_soon', 'switching_down']);

/**
 * Whether the Gold offer is shown to a member with a live plan: a Premium plan billed on the web
 * (Flutterwave), not set to end or to switch, with no failed renewal. A store plan is changed in the
 * store (BL1 says so); the API still refuses anything this lets through.
 */
export const mayMoveUp = (billing: BillingSummary | undefined): boolean => {
  const subscription = billing?.subscription;
  if (!billing || !subscription) return false;
  return (
    subscription.billed_via === 'flutterwave' &&
    subscription.plan === 'premium' &&
    subscription.scheduled_plan === null &&
    subscription.grace_ends_at === null &&
    !NOT_NOW.has(billing.banner)
  );
};

/** GD5's equation: the new price, less the unused credit, is what is due today. */
export interface Equation {
  price: number;
  credit: number;
  due: number;
  current: number;
  renewsAt: string | null;
}

/** The equation of an upgrade preview; null for anything else (nothing to pay now). */
export const equationOf = (preview: ProrationPreview | undefined): Equation | null => {
  if (!preview || preview.kind !== 'upgrade') return null;
  const { new_price_usd_cents: price, credit_usd_cents: credit, due_usd_cents: due } = preview;
  if (price === null || credit === null || due === null) return null;
  return {
    price,
    credit,
    due,
    current: preview.current_price_usd_cents,
    renewsAt: preview.next_renewal_at,
  };
};

/**
 * The line for a refusal of the preview or the change; null for one the shared problem wording
 * covers. A failed renewal is retried first; a plan set to end, or billed by a store, is not
 * changed here; 503 is "not on the web right now".
 */
export const changeRefusalKey = (reason: string): MessageKey | null => {
  switch (reason) {
    case 'payment_declined':
      return 'web.billing.change.declined';
    case 'subscription_ending':
      return 'web.billing.change.ending';
    case 'store_billed':
      return 'web.billing.change.storeBilled';
    case 'dependency_unavailable':
      return 'web.billing.change.unavailable';
    default:
      return null;
  }
};
