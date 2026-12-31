import { expect, test, type Page } from '@playwright/test';
import { ME, mockMemberApi, problem, SIGNED_IN, type Handler, type Seen } from './member-api';
import { answerHealth, expectNoAxeViolations, expectNoHorizontalScroll, HEALTH } from './support';

/**
 * MOD-10-WEB-02a (P-0904; TRX-679): BL1 and BL2 on the web, read only. They are shown whatever
 * `payments.flutterwave_web` says (coordinator, 23 Dec 2026). Every API answer is the test's own.
 */

const RECEIPT_URL = 'https://receipts.e2e.invalid/r/1.pdf';
const config = (webPayments: boolean) => ({
  json: {
    update: {
      state: 'none',
      min_supported: null,
      latest: null,
      store_url: null,
      download_mb: null,
      min_os_version: null,
      release_notes_key: null,
      runtime_version: null,
    },
    maintenance: null,
    config: {},
    flags: { 'payments.flutterwave_web': webPayments },
    locales: [{ code: 'en', native_name: 'English' }],
    countries: [],
    i18n: { en: 0, pcm: 0, fr: 0 },
    contacts: {},
  },
});
const SUBSCRIPTION = {
  plan: 'premium',
  status: 'active',
  billed_via: 'flutterwave',
  current_period_end: '2027-01-23T12:00:00.000Z',
  cancel_at_period_end: false,
  grace_ends_at: null,
  trial_end: null,
  scheduled_plan: null,
  scheduled_change_at: null,
};
const summary = (over: Record<string, unknown> = {}) => ({
  json: {
    plan: 'premium',
    banner: 'active',
    subscription: SUBSCRIPTION,
    payment_method: { brand: 'visa', last4: '4242', exp_month: 8, exp_year: 2028 },
    trial: null,
    store_manage_url: null,
    ...over,
  },
});
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  occurred_at: '2026-12-20T12:00:00.000Z',
  kind: 'renewal',
  status: 'succeeded',
  product: 'premium_monthly',
  billed_via: 'flutterwave',
  amount_usd_cents: 250,
  proration_credit_usd_cents: 0,
  tax_usd_cents: 0,
  charged_amount_minor: null,
  charged_currency: null,
  charged_display: null,
  card_brand: 'visa',
  card_last4: '4242',
  invoice_id: null,
  invoice_number: null,
  ...over,
});
const historyPage = (items: unknown[], next: string | null) => ({
  json: { items, next_cursor: next, prev_cursor: null, has_more: next !== null },
});
const NO_HISTORY = historyPage([], null);
const onePage = (items: unknown[]) => historyPage(items, null);

const signedIn = (page: Page, extra: Record<string, Handler>, webPayments = true) =>
  mockMemberApi(page, {
    'GET /v1/config': () => config(webPayments),
    'POST /v1/auth/refresh': () => ({ json: SIGNED_IN }),
    'GET /v1/me': () => ({ json: ME }),
    'GET /v1/badge': () => ({ json: { application: null, price: null, pending_action: null } }),
    ...extra,
  });
const sent = (seen: Seen[], route: string) =>
  seen.filter(({ method, path }) => `${method} ${path}` === route);
// Intl writes a no-break space between a currency code and its amount.
const text = async (page: Page, testId: string) =>
  ((await page.getByTestId(testId).textContent()) ?? '').replace(/\u00a0/g, ' ');

test.beforeEach(async ({ page }) => {
  await answerHealth(page, HEALTH);
  await page.clock.setFixedTime(new Date('2026-12-23T12:00:00.000Z'));
});

test('BL1: the plan, its renewal, where it is billed and the saved card', async ({ page }) => {
  await signedIn(page, {
    'GET /v1/me/billing': () => summary(),
    'GET /v1/me/billing/history': () => NO_HISTORY,
  });
  await page.goto('/');
  await expect(page.getByTestId('plan.name')).toHaveText("You're on Premium.");
  await expect(page.getByTestId('plan.banner.active')).toContainText('Renews on 23 Jan 2027.');
  await expect(page.getByTestId('plan.via')).toHaveText('Billed on the web.');
  await expect(page.getByTestId('plan.card')).toHaveText('Visa •••• 4242 · Expires 08/28');
  await expect(page.getByTestId('plan.store')).toHaveCount(0);
  await expect(page.getByTestId('payments.empty')).toBeVisible();
  await expectNoAxeViolations(page);
  await expectNoHorizontalScroll(page);
});

test('BL1: every banner the API sends has its line; none has no banner', async ({ page }) => {
  const cases = [
    ['cancelled_ends_soon', {}, 'Cancelled. Your plan ends on 23 Jan 2027.'],
    ['grace', { grace_ends_at: '2026-12-30T12:00:00.000Z' }, 'Update your card by 30 Dec 2026'],
    ['trial', { trial_end: '2026-12-26T12:00:00.000Z' }, 'Free trial until 26 Dec 2026.'],
    [
      'switching_down',
      { scheduled_plan: 'free', scheduled_change_at: '2027-01-23T12:00:00.000Z' },
      'Switching to Free on 23 Jan 2027.',
    ],
    ['on_hold', {}, 'On hold. Your store is retrying the payment.'],
  ] as const;
  for (const [banner, subscription, line] of cases) {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await answerHealth(page, HEALTH);
    await signedIn(page, {
      'GET /v1/me/billing': () =>
        summary({ banner, subscription: { ...SUBSCRIPTION, ...subscription } }),
      'GET /v1/me/billing/history': () => NO_HISTORY,
    });
    await page.goto('/');
    await expect(page.getByTestId(`plan.banner.${banner}`)).toContainText(line);
  }
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await answerHealth(page, HEALTH);
  await signedIn(page, {
    'GET /v1/me/billing': () =>
      summary({ plan: 'free', banner: 'none', subscription: null, payment_method: null }),
    'GET /v1/me/billing/history': () => NO_HISTORY,
  });
  await page.goto('/');
  await expect(page.getByTestId('plan.name')).toHaveText("You're on Free.");
  await expect(page.locator('[data-testid^="plan.banner."]')).toHaveCount(0);
  await expect(page.getByTestId('plan.card')).toHaveCount(0);
});

test('BL1: a store-billed plan is read only, with the store page when it is https', async ({
  page,
}) => {
  await signedIn(page, {
    'GET /v1/me/billing': () =>
      summary({
        subscription: { ...SUBSCRIPTION, billed_via: 'app_store' },
        payment_method: null,
        store_manage_url: 'https://apps.e2e.invalid/account/subscriptions',
      }),
    'GET /v1/me/billing/history': () => NO_HISTORY,
  });
  await page.goto('/');
  await expect(page.getByTestId('plan.via')).toHaveText('Billed through the App Store.');
  await expect(page.getByTestId('plan.storeLink')).toHaveAttribute(
    'href',
    'https://apps.e2e.invalid/account/subscriptions',
  );
  await expect(page.getByTestId('plan.storeLink')).toHaveAttribute('rel', 'noopener noreferrer');

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await answerHealth(page, HEALTH);
  await signedIn(page, {
    'GET /v1/me/billing': () =>
      summary({
        subscription: { ...SUBSCRIPTION, billed_via: 'google_play' },
        store_manage_url: 'http://play.e2e.invalid/subscriptions',
      }),
    'GET /v1/me/billing/history': () => NO_HISTORY,
  });
  await page.goto('/');
  await expect(page.getByTestId('plan.store')).toBeVisible();
  await expect(page.getByTestId('plan.storeLink')).toHaveCount(0);
});

test('BL1 and BL2 show with web payments off; only the payment action waits', async ({ page }) => {
  const seen = await signedIn(
    page,
    {
      'GET /v1/me/billing': () => summary(),
      'GET /v1/me/billing/history': () => onePage([row('00000000-0000-4000-8000-0000000000a1')]),
    },
    false,
  );
  await page.goto('/');
  await expect(page.getByTestId('plan.name')).toBeVisible();
  await expect(page.getByTestId('payments.row.00000000-0000-4000-8000-0000000000a1')).toBeVisible();
  await expect(page.getByTestId('home.notOpen')).toBeVisible();
  expect(sent(seen, 'GET /v1/badge')).toEqual([]);
});

test('BL1: a restricted member sees the refusal, not a plan', async ({ page }) => {
  await signedIn(page, {
    'GET /v1/me/billing': () => problem(403, 'restricted'),
    'GET /v1/me/billing/history': () => NO_HISTORY,
  });
  await page.goto('/');
  await expect(page.getByTestId('plan').getByRole('alert')).toBeVisible();
  await expect(page.getByTestId('plan.name')).toHaveCount(0);
});

test('BL2: newest first in pages, USD with two decimals, the charged amount, kind and status', async ({
  page,
}) => {
  const A = '00000000-0000-4000-8000-0000000000a1';
  const B = '00000000-0000-4000-8000-0000000000b2';
  const seen = await signedIn(page, {
    'GET /v1/me/billing': () => summary(),
    'GET /v1/me/billing/history': (request) =>
      new URL(request.url()).searchParams.get('cursor') === 'next-1'
        ? onePage([
            row(B, {
              kind: 'refund',
              status: 'refunded',
              amount_usd_cents: -250,
              occurred_at: '2026-11-20T12:00:00.000Z',
            }),
          ])
        : historyPage(
            [
              row(A, {
                kind: 'upgrade',
                product: 'gold_monthly',
                amount_usd_cents: 975,
                charged_amount_minor: 1_462_500,
                charged_currency: 'NGN',
                charged_display: '14625.00 NGN',
              }),
            ],
            'next-1',
          ),
  });
  await page.goto('/');
  await expect(page.getByTestId(`payments.row.${A}`)).toContainText('Gold');
  await expect(page.getByTestId(`payments.amount.${A}`)).toHaveText('$9.75');
  await expect(page.getByTestId(`payments.row.${A}`)).toContainText('20 Dec 2026 · Upgrade · Paid');
  expect(await text(page, `payments.charged.${A}`)).toBe('Your card was charged NGN 14,625.00.');
  await expect(page.getByTestId(`payments.row.${B}`)).toHaveCount(0);

  await page.getByTestId('payments.more').click();
  await expect(page.getByTestId(`payments.row.${B}`)).toContainText('Refund · Refunded');
  await expect(page.getByTestId(`payments.amount.${B}`)).toHaveText('-$2.50');
  await expect(page.getByTestId(`payments.charged.${B}`)).toHaveCount(0);
  await expect(page.getByTestId('payments.more')).toHaveCount(0);
  const asked = sent(seen, 'GET /v1/me/billing/history');
  expect(asked).toHaveLength(2);
  await expectNoAxeViolations(page);
});

test('BL2: a receipt opens when it is ready, says when it is being prepared, and when it is not found', async ({
  page,
}) => {
  const READY = '00000000-0000-4000-8000-00000000c001';
  const LATER = '00000000-0000-4000-8000-00000000c002';
  const GONE = '00000000-0000-4000-8000-00000000c003';
  const invoice = (n: string) => `00000000-0000-4000-8000-0000000d${n}`;
  await page.route('https://receipts.e2e.invalid/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Receipt</title>' }),
  );
  await signedIn(page, {
    'GET /v1/me/billing': () => summary(),
    'GET /v1/me/billing/history': () =>
      onePage([
        row(READY, { invoice_id: invoice('0001'), invoice_number: '1MM-000001' }),
        row(LATER, { invoice_id: invoice('0002'), invoice_number: '1MM-000002' }),
        row(GONE, { invoice_id: invoice('0003'), invoice_number: '1MM-000003' }),
      ]),
    [`GET /v1/me/invoices/${invoice('0002')}/pdf`]: () => problem(409, 'not_rendered'),
    [`GET /v1/me/invoices/${invoice('0003')}/pdf`]: () => problem(404, 'not_found'),
    [`GET /v1/me/invoices/${invoice('0001')}/pdf`]: () => ({
      json: { url: RECEIPT_URL, expires_at: '2026-12-23T12:05:00.000Z' },
    }),
  });
  await page.goto('/');
  await page.getByTestId(`payments.receipt.${LATER}`).click();
  await expect(page.getByTestId(`payments.receiptProblem.${LATER}`)).toContainText(
    'Your receipt is being prepared.',
  );
  await page.getByTestId(`payments.receipt.${GONE}`).click();
  await expect(page.getByTestId(`payments.receiptProblem.${GONE}`)).toContainText(
    "We couldn't find this receipt.",
  );
  await expect(page.getByTestId(`payments.receipt.${READY}`)).toHaveText(
    'Download receipt 1MM-000001',
  );
  await page.getByTestId(`payments.receipt.${READY}`).click();
  await page.waitForURL(RECEIPT_URL);
});

test('a receipt or checkout link that is not https is refused, and the app stays put', async ({
  page,
}) => {
  const ROW = '00000000-0000-4000-8000-00000000e001';
  const INVOICE = '00000000-0000-4000-8000-00000000f001';
  await signedIn(page, {
    'GET /v1/me/billing': () => summary(),
    'GET /v1/me/billing/history': () =>
      onePage([row(ROW, { invoice_id: INVOICE, invoice_number: '1MM-000009' })]),
    [`GET /v1/me/invoices/${INVOICE}/pdf`]: () => ({
      json: { url: 'http://receipts.e2e.invalid/r/9.pdf', expires_at: '2026-12-23T12:05:00Z' },
    }),
    'GET /v1/badge': () => ({
      json: {
        application: {
          id: '00000000-0000-4000-8000-0000000000b9',
          status: 'draft',
          current_step: 'pay',
          steps_done: [],
          trigger_surface: null,
          fix_step: null,
          submitted_at: null,
          sla_due_at: null,
        },
        price: null,
        pending_action: null,
      },
    }),
    'POST /v1/billing/flutterwave/checkout': () => ({
      json: { checkout_url: 'javascript:alert(1)', tx_ref: '1mm-ref-x' },
    }),
  });
  await page.goto('/');
  await page.getByTestId(`payments.receipt.${ROW}`).click();
  await expect(page.getByTestId(`payments.receiptProblem.${ROW}`)).toBeVisible();
  await page.getByTestId('badge.pay').click();
  await expect(page.getByTestId('badge').getByRole('alert')).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
});
