import { expect, test, type Page } from '@playwright/test';
import { ME, mockMemberApi, problem, SIGNED_IN, type Handler, type Seen } from './member-api';
import { answerHealth, expectNoAxeViolations, expectNoHorizontalScroll, HEALTH } from './support';

/**
 * MOD-10-WEB-01a (P-0903; TRX-678): B9 on the web. A signed-in member pays the Black Badge's
 * one-off fee on Flutterwave's hosted checkout and comes back to /billing/return, which asks the
 * API whether the payment went through. Every API answer is the test's own.
 */

const CHECKOUT_URL = 'https://checkout.flutterwave.e2e.invalid/pay/abc';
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
const badge = (application: { status: string; current_step: string } | null) => ({
  json: {
    application: application
      ? {
          id: '00000000-0000-4000-8000-0000000000b9',
          steps_done: [],
          trigger_surface: null,
          fix_step: null,
          submitted_at: null,
          sla_due_at: null,
          ...application,
        }
      : null,
    price: null,
    pending_action: null,
  },
});
const DUE = badge({ status: 'draft', current_step: 'pay' });

const signedIn = (page: Page, webPayments: boolean, extra: Record<string, Handler>) =>
  mockMemberApi(page, {
    'GET /v1/config': () => config(webPayments),
    'POST /v1/auth/refresh': () => ({ json: SIGNED_IN }),
    'GET /v1/me': () => ({ json: ME }),
    ...extra,
  });
const sent = (seen: Seen[], route: string) =>
  seen.filter(({ method, path }) => `${method} ${path}` === route);

test.beforeEach(async ({ page }) => {
  await answerHealth(page, HEALTH);
  // Flutterwave's hosted page, as far as this app is concerned: somewhere it sends the member.
  await page.route('https://checkout.flutterwave.e2e.invalid/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Checkout</title>' }),
  );
});

test('with web payments off the home page says billing is not open yet, and asks nothing', async ({
  page,
}) => {
  const seen = await signedIn(page, false, { 'GET /v1/badge': () => DUE });
  await page.goto('/');
  await expect(page.getByTestId('home.notOpen')).toBeVisible();
  await expect(page.getByTestId('badge')).toHaveCount(0);
  expect(sent(seen, 'GET /v1/badge')).toEqual([]);
});

test('a payment due: Pay, with no amount, opens the hosted checkout with one Idempotency-Key', async ({
  page,
}) => {
  const seen = await signedIn(page, true, {
    'GET /v1/badge': () => DUE,
    'POST /v1/billing/flutterwave/checkout': () => ({
      json: { checkout_url: CHECKOUT_URL, tx_ref: '1mm-ref-1' },
    }),
  });
  await page.goto('/');
  await expect(page.getByTestId('badge.due')).toBeVisible();
  await expect(page.getByText("You'll see the price before you pay.")).toBeVisible();
  await expect(page.getByTestId('badge')).not.toContainText('$');
  await expectNoAxeViolations(page);
  await expectNoHorizontalScroll(page);
  await page.getByTestId('badge.pay').click();
  await page.waitForURL(CHECKOUT_URL);
  const [checkout] = sent(seen, 'POST /v1/billing/flutterwave/checkout');
  expect(checkout?.body).toEqual({ product: 'black_badge' });
  expect(checkout?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
});

test('no payment due: one status line, no Pay button', async ({ page }) => {
  for (const [application, testId] of [
    [null, 'badge.steps'],
    [{ status: 'draft', current_step: 'media' }, 'badge.steps'],
    [{ status: 'in_review', current_step: 'pay' }, 'badge.review'],
    [{ status: 'needs_fix', current_step: 'photo' }, 'badge.fix'],
    [{ status: 'approved', current_step: 'pay' }, 'badge.verified'],
    [{ status: 'not_approved', current_step: 'pay' }, 'badge.closed'],
  ] as const) {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await answerHealth(page, HEALTH);
    await signedIn(page, true, { 'GET /v1/badge': () => badge(application) });
    await page.goto('/');
    await expect(page.getByTestId(testId)).toBeVisible();
    await expect(page.getByTestId('badge.pay')).toHaveCount(0);
  }
});

test('already paid (409) is said plainly, as the fallback', async ({ page }) => {
  await signedIn(page, true, {
    'GET /v1/badge': () => DUE,
    'POST /v1/billing/flutterwave/checkout': () => problem(409, 'already_paid'),
  });
  await page.goto('/');
  await page.getByTestId('badge.pay').click();
  await expect(page.getByTestId('badge.alreadyPaid')).toBeVisible();
  await expect(page.getByTestId('badge.pay')).toHaveCount(0);
});

test('back from checkout: confirming, then paid, from our own tx_ref (never the query status)', async ({
  page,
}) => {
  let asked = 0;
  const seen = await signedIn(page, true, {
    'GET /v1/billing/flutterwave/verify': () => {
      asked += 1;
      return { json: { tx_ref: '1mm-ref-1', status: asked === 1 ? 'pending' : 'succeeded' } };
    },
  });
  await page.goto('/billing/return?status=cancelled&tx_ref=1mm-ref-1&transaction_id=9');
  await expect(page.getByTestId('return.confirming')).toBeVisible();
  await expect(page.getByTestId('return.paid')).toBeVisible({ timeout: 10_000 });
  const [first] = sent(seen, 'GET /v1/billing/flutterwave/verify');
  expect(first?.path).toBe('/v1/billing/flutterwave/verify');
  await expectNoAxeViolations(page);
  await page.getByTestId('return.home').click();
  await expect(page).toHaveURL(/\/$/);
});

test('a declined payment says nothing was taken and offers to try again', async ({ page }) => {
  await signedIn(page, true, {
    'GET /v1/billing/flutterwave/verify': () => ({
      json: { tx_ref: '1mm-ref-2', status: 'failed' },
    }),
    'GET /v1/badge': () => DUE,
  });
  await page.goto('/billing/return?tx_ref=1mm-ref-2');
  await expect(page.getByTestId('return.declined')).toBeVisible();
  await page.getByTestId('return.home').click();
  await expect(page.getByTestId('badge.pay')).toBeVisible();
});

test('a return with no tx_ref, or one the API does not know, is not found', async ({ page }) => {
  const seen = await signedIn(page, true, {
    'GET /v1/billing/flutterwave/verify': () => problem(404, 'not_found'),
  });
  await page.goto('/billing/return');
  await expect(page.getByTestId('return.notFound')).toBeVisible();
  expect(sent(seen, 'GET /v1/billing/flutterwave/verify')).toEqual([]);
  await page.goto('/billing/return?tx_ref=1mm-unknown');
  await expect(page.getByTestId('return.notFound')).toBeVisible();
});
