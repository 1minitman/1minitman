import type {
  BillingHistoryItem,
  MemberBilling,
  MemberSubscription,
  TrialEligibility,
} from './billing';

// MOD-10-MOB-03 (P-0899): synthetic billing fixtures (no member data).
export const NOW = Date.parse('2026-12-23T12:00:00.000Z');
export const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

export const subscription = (over: Partial<MemberSubscription> = {}): MemberSubscription => ({
  plan: 'premium',
  status: 'active',
  billed_via: 'app_store',
  current_period_end: iso(NOW + 10 * DAY),
  cancel_at_period_end: false,
  grace_ends_at: null,
  trial_end: null,
  scheduled_plan: null,
  scheduled_change_at: null,
  ...over,
});

export const billing = (over: Partial<MemberBilling> = {}): MemberBilling => ({
  plan: 'premium',
  banner: 'active',
  subscription: subscription(),
  payment_method: null,
  trial: null,
  store_manage_url: 'https://apps.example.test/account/subscriptions',
  ...over,
});

export const ledger = (n: number, over: Partial<BillingHistoryItem> = {}): BillingHistoryItem => ({
  id: `0190f0f0-0000-7000-8000-0000000b1${String(n).padStart(3, '0')}`,
  occurred_at: iso(NOW - n * DAY),
  kind: 'renewal',
  status: 'succeeded',
  product: 'premium_monthly',
  billed_via: 'app_store',
  amount_usd_cents: 1299,
  proration_credit_usd_cents: 0,
  tax_usd_cents: 0,
  charged_amount_minor: null,
  charged_currency: null,
  charged_display: null,
  card_brand: null,
  card_last4: null,
  invoice_id: null,
  invoice_number: null,
  ...over,
});

export const eligibility = (over: Partial<TrialEligibility> = {}): TrialEligibility => ({
  eligible: false,
  trial_days: 7,
  reason: 'subscription_exists',
  trial: null,
  ...over,
});

export const runningTrial = (endsInMs: number, over: Record<string, string | null> = {}) => ({
  started_at: iso(NOW - DAY),
  ends_at: iso(NOW + endsInMs),
  converted_at: null,
  cancelled_at: null,
  ...over,
});
