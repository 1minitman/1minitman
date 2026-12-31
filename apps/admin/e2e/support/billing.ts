import { problem, type FakeConsole } from './console-api';

// A19's ledger (P-0888) on the fake API: a web (Flutterwave) Gold plan with an upgrade paid
// ($9.75 with a $1.67 credit) and its rendered invoice; an App Store Premium plan in grace; a
// sandbox Google Play plan; their transactions and invoices; one invoice not rendered yet. The
// lists filter by what the API reads; details by id; the PDF answers a signed link. P-1311: two
// payments still waiting (A19's pending list), a Flutterwave charge on the member's own live plan
// (`renewal_unmatched`) and a Black Badge not given yet; and a payment that looks settled here but
// that the API finds is an unmatched renewal when it is refunded. Made-up data.

export const WEB_SUB = '0191a2b3-c4d5-7e6f-8a9b-810000000001';
export const STORE_SUB = '0191a2b3-c4d5-7e6f-8a9b-810000000002';
export const SANDBOX_SUB = '0191a2b3-c4d5-7e6f-8a9b-810000000003';
export const UPGRADE_TX = '0191a2b3-c4d5-7e6f-8a9b-820000000001';
export const STORE_TX = '0191a2b3-c4d5-7e6f-8a9b-820000000002';
export const SANDBOX_TX = '0191a2b3-c4d5-7e6f-8a9b-820000000003';
export const INVOICE = '0191a2b3-c4d5-7e6f-8a9b-830000000001';
export const PENDING_INVOICE = '0191a2b3-c4d5-7e6f-8a9b-830000000002';
export const UNMATCHED_TX = '0191a2b3-c4d5-7e6f-8a9b-820000000011';
export const WAITING_TX = '0191a2b3-c4d5-7e6f-8a9b-820000000012';
export const LATE_TX = '0191a2b3-c4d5-7e6f-8a9b-820000000013';
export const MEMBER = '0191a2b3-c4d5-7e6f-8a9b-8d00000abcd1';
export const PDF_URL = 'https://r2.test.invalid/invoices/INV-2026-0042.pdf?sig=x';

const sub = (over: { id: string } & Record<string, unknown>) => ({
  user_id: MEMBER,
  plan: 'gold',
  provider: 'flutterwave',
  environment: 'production',
  status: 'active',
  provider_subscription_id: '4321',
  current_period_end: '2027-01-20T09:00:00.000Z',
  cancel_at_period_end: false,
  grace_ends_at: null,
  trial_end: null,
  scheduled_plan: null,
  scheduled_change_at: null,
  paused_reason: null,
  trial_flag: null,
  review_flag: null,
  created_at: '2026-12-20T09:00:00.000Z',
  ...over,
});

const tx = (over: { id: string } & Record<string, unknown>) => ({
  user_id: MEMBER,
  subscription_id: WEB_SUB,
  product: 'gold_monthly',
  provider: 'flutterwave',
  provider_transaction_id: 'flw-881234',
  environment: 'production',
  kind: 'upgrade',
  status: 'succeeded',
  amount_usd_cents: 975,
  proration_credit_usd_cents: 167,
  charged_amount_minor: 1560000,
  charged_currency: 'NGN',
  charged_display: '15600.00 NGN',
  payment_method: 'card',
  three_ds_required: true,
  failure_code: null,
  fulfilment_pending_at: null,
  occurred_at: '2026-12-20T09:05:00.000Z',
  ...over,
});

export const answerBilling = (console: FakeConsole) => {
  const subscriptions = [
    sub({ id: WEB_SUB }),
    sub({
      id: STORE_SUB,
      plan: 'premium',
      provider: 'app_store',
      status: 'grace',
      provider_subscription_id: '1000000999',
      grace_ends_at: '2026-12-28T09:00:00.000Z',
      // P-1203: a store trial billing.sync flagged (TRX-300).
      trial_flag: 'trial_already_used',
      created_at: '2026-12-10T09:00:00.000Z',
    }),
    sub({
      id: SANDBOX_SUB,
      plan: 'premium',
      provider: 'google_play',
      environment: 'sandbox',
      provider_subscription_id: 'GPA.0001',
      created_at: '2026-12-01T09:00:00.000Z',
    }),
  ];
  const transactions = [
    tx({ id: UPGRADE_TX }),
    tx({
      id: STORE_TX,
      subscription_id: STORE_SUB,
      product: 'premium_monthly',
      provider: 'app_store',
      provider_transaction_id: '2000000777',
      kind: 'renewal',
      status: 'failed',
      amount_usd_cents: 250,
      proration_credit_usd_cents: 0,
      charged_amount_minor: null,
      charged_currency: null,
      charged_display: null,
      payment_method: 'store',
      three_ds_required: null,
      failure_code: 'billing_issue',
      occurred_at: '2026-12-21T09:00:00.000Z',
    }),
    tx({
      id: SANDBOX_TX,
      subscription_id: SANDBOX_SUB,
      product: 'premium_monthly',
      provider: 'google_play',
      environment: 'sandbox',
      kind: 'purchase',
      amount_usd_cents: 250,
      proration_credit_usd_cents: 0,
      payment_method: 'store',
      occurred_at: '2026-12-01T09:05:00.000Z',
    }),
  ];
  const invoices = [
    {
      id: INVOICE,
      number: 'INV-2026-0042',
      user_id: MEMBER,
      transaction_id: UPGRADE_TX,
      total_usd_cents: 808,
      billed_via: 'flutterwave',
      issued_at: '2026-12-20T09:06:00.000Z',
      rendered: true,
    },
    {
      id: PENDING_INVOICE,
      number: 'INV-2026-0043',
      user_id: MEMBER,
      transaction_id: SANDBOX_TX,
      total_usd_cents: 250,
      billed_via: 'google_play',
      issued_at: '2026-12-21T09:06:00.000Z',
      rendered: false,
    },
  ];
  const page = (items: unknown[]) => ({
    status: 200,
    json: { items, next_cursor: null, prev_cursor: null, has_more: false },
  });
  const sorted = <T extends Record<string, unknown>>(items: T[], key: string, asc: boolean) =>
    [...items].sort((a, b) =>
      asc
        ? String(a[key]).localeCompare(String(b[key]))
        : String(b[key]).localeCompare(String(a[key])),
    );
  const filtered = <T extends Record<string, unknown>>(
    items: T[],
    query: URLSearchParams,
    keys: string[],
  ) => items.filter((item) => keys.every((key) => !query.get(key) || item[key] === query.get(key)));

  console.answer('GET /admin/v1/billing/subscriptions', (_body, _state, _path, query) =>
    page(
      sorted(
        filtered(subscriptions, query, ['status', 'provider', 'environment', 'user_id'])
          .filter(
            (item) =>
              !query.get('trial_flag') ||
              (query.get('trial_flag') === 'any'
                ? item.trial_flag !== null
                : item.trial_flag === query.get('trial_flag')),
          )
          .filter(
            (item) =>
              !query.get('review_flag') ||
              (query.get('review_flag') === 'any'
                ? item.review_flag !== null
                : item.review_flag === query.get('review_flag')),
          ),
        'created_at',
        query.get('sort') === 'created_at:asc',
      ),
    ),
  );
  console.answer('GET /admin/v1/billing/transactions', (_body, _state, _path, query) =>
    page(
      sorted(
        filtered(transactions, query, ['status', 'kind', 'provider', 'environment', 'user_id']),
        'occurred_at',
        query.get('sort') === 'occurred_at:asc',
      ),
    ),
  );
  console.answer('GET /admin/v1/billing/invoices', (_body, _state, _path, query) =>
    page(sorted(invoices, 'issued_at', query.get('sort') === 'issued_at:asc')),
  );

  for (const item of subscriptions) {
    console.answer(`GET /admin/v1/billing/subscriptions/${item.id}`, () => ({
      status: 200,
      json: {
        subscription: item,
        events: [
          {
            event: 'created',
            from_plan: null,
            to_plan: 'premium',
            trial_flag: null,
            review_flag: null,
            occurred_at: '2026-12-10T09:00:00.000Z',
          },
          ...(item.trial_flag
            ? [
                {
                  event: 'trial_started',
                  from_plan: null,
                  to_plan: 'premium',
                  trial_flag: item.trial_flag,
                  review_flag: null,
                  occurred_at: '2026-12-10T09:00:01.000Z',
                },
              ]
            : []),
          {
            event: 'upgraded',
            from_plan: 'premium',
            to_plan: 'gold',
            trial_flag: null,
            review_flag: null,
            occurred_at: '2026-12-20T09:05:00.000Z',
          },
        ],
        grants: [
          {
            id: '0191a2b3-c4d5-7e6f-8a9b-840000000001',
            source: 'subscription',
            plan: item.plan,
            starts_at: '2026-12-20T09:05:00.000Z',
            ends_at: null,
            revoked_at: null,
          },
        ],
        transactions: transactions.filter((t) => t.subscription_id === item.id),
        trial: null,
        lapse_choice: null,
      },
    }));
  }
  // P-1311: A19's waiting payments, oldest first. Kept apart from the ledger's own list.
  const waiting = [
    tx({
      id: UNMATCHED_TX,
      provider_transaction_id: 'flw-990011',
      kind: 'renewal',
      amount_usd_cents: 1300,
      proration_credit_usd_cents: 0,
      failure_code: 'renewal_unmatched',
      fulfilment_pending_at: '2026-12-22T08:00:00.000Z',
      occurred_at: '2026-12-22T08:00:00.000Z',
    }),
    tx({
      id: WAITING_TX,
      subscription_id: null,
      product: 'black_badge',
      provider_transaction_id: 'flw-990012',
      kind: 'purchase',
      amount_usd_cents: 4900,
      proration_credit_usd_cents: 0,
      failure_code: 'badge_unfulfilled',
      fulfilment_pending_at: '2026-12-23T08:00:00.000Z',
      occurred_at: '2026-12-23T08:00:00.000Z',
    }),
  ];
  const late = tx({
    id: LATE_TX,
    provider_transaction_id: 'flw-990013',
    kind: 'renewal',
    amount_usd_cents: 1300,
    proration_credit_usd_cents: 0,
  });
  console.answer('GET /admin/v1/billing/pending-fulfilment', () =>
    page(
      waiting.map((item) => ({
        transaction: item,
        cause: item.failure_code,
        next_step: item.failure_code === 'renewal_unmatched' ? 'investigate' : 'refund',
        refund_path: '/admin/v1/billing/refunds',
        investigate_path: `/admin/v1/billing/transactions/${item.id}`,
      })),
    ),
  );

  for (const item of [...transactions, ...waiting, late]) {
    console.answer(`GET /admin/v1/billing/transactions/${item.id}`, () => ({
      status: 200,
      json: {
        transaction: item,
        invoice:
          item.id === UPGRADE_TX
            ? { id: INVOICE, number: 'INV-2026-0042', total_usd_cents: 808, rendered: true }
            : item.id === SANDBOX_TX
              ? {
                  id: PENDING_INVOICE,
                  number: 'INV-2026-0043',
                  total_usd_cents: 250,
                  rendered: false,
                }
              : null,
        refunds: [],
      },
    }));
  }
  console.answer(`GET /admin/v1/billing/invoices/${INVOICE}/pdf`, () => ({
    status: 200,
    json: { url: PDF_URL, expires_at: '2026-12-23T16:05:00.000Z' },
  }));
  const missing = '0191a2b3-c4d5-7e6f-8a9b-810000000099';
  console.answer(`GET /admin/v1/billing/subscriptions/${missing}`, () => problem(404, 'not_found'));
  return { subscriptions, transactions, invoices, missing, waiting };
};
