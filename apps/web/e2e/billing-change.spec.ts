import { expect, test, type Page } from '@playwright/test';
import { palette } from '@1minitman/tokens';
import { ME, mockMemberApi, problem, SIGNED_IN, type Handler, type Seen } from './member-api';
import { answerHealth, expectNoAxeViolations, expectNoHorizontalScroll, HEALTH } from './support';

/**
 * MOD-10-WEB-01b part 2 (P-0906; TRX-681): GD5 on the web for a live web Premium plan. The Gold
 * offer shows the steps left, then the proration preview ("$9.75 − $1.67 = $8.08 due today"),
 * re-read when the tab regains focus, and Pay, which opens the hosted checkout. Every API answer is
 * the test's own.
 */

const CHECKOUT_URL = 'https://checkout.flutterwave.e2e.invalid/pay/change';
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
const price = (cents: number) => [
  {
    provider: 'flutterwave',
    amount_usd_cents: cents,
    currency: 'USD',
    interval: 'month',
    trial_days: 0,
  },
];
const plan = (code: string, rank: number, prices: unknown) => ({
  code,
  rank,
  name_key: `plan.${code}`,
  tagline_key: null,
  key_perk_keys: [],
  // The tier's colours, as the API sends them (hex); the web app does not draw them.
  tier_colour: { light: palette.black, dark: palette.paper },
  prices,
});
const PLANS = {
  json: {
    plans: [plan('free', 0, []), plan('premium', 1, price(250)), plan('gold', 2, price(975))],
  },
};
const billing = (over: Record<string, unknown> = {}, banner = 'active', planCode = 'premium') => ({
  json: {
    plan: planCode,
    banner,
    subscription: {
      plan: planCode,
      billed_via: 'flutterwave',
      current_period_end: '2027-01-10T12:00:00.000Z',
      grace_ends_at: null,
      trial_end: null,
      scheduled_plan: null,
      scheduled_change_at: null,
      ...over,
    },
    payment_method: null,
    trial: null,
    store_manage_url: null,
  },
});
const goldView = (next: string, done: string[] = []) => ({
  json: {
    plan: 'gold',
    held: false,
    steps: ['international', 'safety_briefing', 'media', 'pay'].map((step) => ({
      step,
      done: done.includes(step),
    })),
    next,
    pending_action: null,
  },
});
const READY = () => goldView('pay', ['international', 'safety_briefing', 'media']);
const preview = (credit: number, due: number) => ({
  json: {
    plan: 'gold',
    current_plan: 'premium',
    kind: 'upgrade',
    current_price_usd_cents: 250,
    new_price_usd_cents: 975,
    credit_usd_cents: credit,
    due_usd_cents: due,
    as_of: '2026-12-24T12:00:00.000Z',
    next_renewal_at: '2027-01-24T12:00:00.000Z',
    effective_at: null,
  },
});

const signedIn = (page: Page, extra: Record<string, Handler>, webPayments = true) =>
  mockMemberApi(page, {
    'GET /v1/config': () => config(webPayments),
    'POST /v1/auth/refresh': () => ({ json: SIGNED_IN }),
    'GET /v1/me': () => ({ json: { ...ME, is_verified: true } }),
    'GET /v1/badge': () => ({
      json: {
        application: {
          status: 'approved',
          current_step: 'pay',
          steps_done: [],
          trigger_surface: null,
          fix_step: null,
          submitted_at: null,
          sla_due_at: null,
          id: '00000000-0000-4000-8000-0000000000b9',
        },
        price: null,
        pending_action: null,
      },
    }),
    'GET /v1/me/billing': () => billing(),
    'GET /v1/me/billing/history': () => ({
      json: { items: [], next_cursor: null, prev_cursor: null, has_more: false },
    }),
    'GET /v1/plans': () => PLANS,
    ...extra,
  });
const sent = (seen: Seen[], route: string) =>
  seen.filter(({ method, path }) => `${method} ${path}` === route);

test.beforeEach(async ({ page }) => {
  await answerHealth(page, HEALTH);
  await page.route('https://checkout.flutterwave.e2e.invalid/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Checkout</title>' }),
  );
});

test('a live web Premium plan: the GD5 equation, the renewal if paid now, and Pay opens the checkout with one key', async ({
  page,
}) => {
  const seen = await signedIn(page, {
    'GET /v1/upgrade': READY,
    'GET /v1/billing/proration-preview': () => preview(167, 808),
    'POST /v1/billing/flutterwave/subscription/change': () => ({
      json: {
        kind: 'upgrade',
        checkout_url: CHECKOUT_URL,
        tx_ref: '1mm-change-1',
        due_usd_cents: 808,
        credit_usd_cents: 167,
        scheduled_plan: null,
        effective_at: null,
      },
    }),
  });
  await page.goto('/');
  await expect(page.getByTestId('moveUp.equation')).toHaveText('$9.75 − $1.67 = $8.08 due today');
  await expect(page.getByTestId('moveUp.current')).toHaveText('You pay $2.50 a month for Premium.');
  await expect(page.getByTestId('moveUp.credit')).toHaveText(
    '$1.67 is the unused part of your Premium month.',
  );
  await expect(page.getByTestId('moveUp.renews')).toHaveText(
    'If you pay now, Gold renews on 24 Jan 2027.',
  );
  await expect(page.getByTestId('moveUp.amountNote')).toHaveText(
    'The exact amount is confirmed at checkout and can be slightly higher the longer you wait.',
  );
  // A member with a live plan is not offered a new one (P-0905).
  await expect(page.getByTestId('choose')).toHaveCount(0);
  await expectNoAxeViolations(page);
  await expectNoHorizontalScroll(page);
  expect(sent(seen, 'GET /v1/billing/proration-preview')[0]?.path).toBe(
    '/v1/billing/proration-preview',
  );
  await page.getByTestId('moveUp.pay').click();
  await page.waitForURL(CHECKOUT_URL);
  const [change] = sent(seen, 'POST /v1/billing/flutterwave/subscription/change');
  expect(change?.body).toEqual({ plan: 'gold' });
  expect(change?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
});

test('the preview is read again when the tab regains focus, and the amounts follow it', async ({
  page,
}) => {
  let reads = 0;
  const seen = await signedIn(page, {
    'GET /v1/upgrade': READY,
    'GET /v1/billing/proration-preview': () => {
      reads += 1;
      return reads === 1 ? preview(167, 808) : preview(160, 815);
    },
  });
  await page.goto('/');
  await expect(page.getByTestId('moveUp.pay')).toHaveText('Pay $8.08');
  // TanStack Query's focus manager listens on window (v5).
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByTestId('moveUp.pay')).toHaveText('Pay $8.15');
  await expect(page.getByTestId('moveUp.equation')).toHaveText('$9.75 − $1.60 = $8.15 due today');
  expect(sent(seen, 'GET /v1/billing/proration-preview').length).toBeGreaterThanOrEqual(2);
});

// P-0936, pinning P-0906's review: only an upgrade preview is paid; a downgrade answer, even with
// every amount, shows no Pay.
test('a downgrade preview, amounts and all, offers no Pay', async ({ page }) => {
  await signedIn(page, {
    'GET /v1/upgrade': READY,
    'GET /v1/billing/proration-preview': () => ({
      json: {
        ...preview(167, 808).json,
        kind: 'downgrade',
        effective_at: '2027-01-10T12:00:00.000Z',
      },
    }),
  });
  await page.goto('/');
  await expect(page.getByTestId('moveUp.problem')).toContainText(
    "Moving up isn't available on the web right now. Try again later.",
  );
  await expect(page.getByTestId('moveUp.pay')).toHaveCount(0);
});

test('steps still to do in the app come first; no preview is read and there is no Pay', async ({
  page,
}) => {
  const seen = await signedIn(page, {
    'GET /v1/upgrade': () => goldView('safety_briefing', ['international']),
  });
  await page.goto('/');
  await expect(page.getByTestId('moveUp.steps')).toContainText(
    'The safety briefingYour photos and clips',
  );
  await expect(page.getByTestId('moveUp.pay')).toHaveCount(0);
  expect(sent(seen, 'GET /v1/billing/proration-preview')).toHaveLength(0);
});

for (const [status, reason, line] of [
  [402, 'payment_declined', 'Your last renewal failed. Retry it first, then move up.'],
  [409, 'subscription_ending', "Your plan is set to end, so it can't be changed now."],
  [409, 'store_billed', 'Your plan is billed by the app store. Change it there.'],
  [
    503,
    'dependency_unavailable',
    "Moving up isn't available on the web right now. Try again later.",
  ],
] as const) {
  test(`a ${status} ${reason} from the preview has its own line and no Pay`, async ({ page }) => {
    await signedIn(page, {
      'GET /v1/upgrade': READY,
      'GET /v1/billing/proration-preview': () => problem(status, reason),
    });
    await page.goto('/');
    await expect(page.getByTestId('moveUp.problem')).toContainText(line);
    await expect(page.getByTestId('moveUp.pay')).toHaveCount(0);
  });
}

test('a refused Pay shows its line and stays on the page', async ({ page }) => {
  await signedIn(page, {
    'GET /v1/upgrade': READY,
    'GET /v1/billing/proration-preview': () => preview(167, 808),
    'POST /v1/billing/flutterwave/subscription/change': () => problem(402, 'payment_declined'),
  });
  await page.goto('/');
  await page.getByTestId('moveUp.pay').click();
  await expect(page.getByTestId('moveUp.payProblem')).toContainText(
    'Your last renewal failed. Retry it first, then move up.',
  );
  await expect(page.getByTestId('moveUp.pay')).toBeVisible();
});

test('a non-https checkout is never followed', async ({ page }) => {
  const toCheckout: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).hostname === 'checkout.flutterwave.e2e.invalid') {
      toCheckout.push(request.url());
    }
  });
  await page.route('http://checkout.flutterwave.e2e.invalid/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Checkout</title>' }),
  );
  await signedIn(page, {
    'GET /v1/upgrade': READY,
    'GET /v1/billing/proration-preview': () => preview(167, 808),
    'POST /v1/billing/flutterwave/subscription/change': () => ({
      json: {
        kind: 'upgrade',
        checkout_url: 'http://checkout.flutterwave.e2e.invalid/pay/change',
        tx_ref: '1mm-change-2',
        due_usd_cents: 808,
        credit_usd_cents: 167,
        scheduled_plan: null,
        effective_at: null,
      },
    }),
  });
  await page.goto('/');
  await page.getByTestId('moveUp.pay').click();
  await expect(page.getByTestId('moveUp.payProblem')).toBeVisible();
  expect(new URL(page.url()).hostname).not.toBe('checkout.flutterwave.e2e.invalid');
  expect(toCheckout).toEqual([]);
});

test('back from the checkout, the return page names Gold', async ({ page }) => {
  await signedIn(page, {
    'GET /v1/upgrade': READY,
    'GET /v1/billing/proration-preview': () => preview(167, 808),
    'POST /v1/billing/flutterwave/subscription/change': () => ({
      json: {
        kind: 'upgrade',
        checkout_url: CHECKOUT_URL,
        tx_ref: '1mm-change-3',
        due_usd_cents: 808,
        credit_usd_cents: 167,
        scheduled_plan: null,
        effective_at: null,
      },
    }),
    'GET /v1/billing/flutterwave/verify': () => ({
      json: { tx_ref: '1mm-change-3', status: 'succeeded' },
    }),
  });
  await page.goto('/');
  await page.getByTestId('moveUp.pay').click();
  await page.waitForURL(CHECKOUT_URL);
  await page.goto('/billing/return?tx_ref=1mm-change-3');
  await expect(page.getByTestId('return.paid')).toContainText("Paid. You're on Gold");
});

for (const [name, answer, webPayments] of [
  ['a store-billed Premium plan', () => billing({ billed_via: 'app_store' }), true],
  ['a Gold plan', () => billing({}, 'active', 'gold'), true],
  ['a plan switching down', () => billing({ scheduled_plan: 'free' }, 'switching_down'), true],
  ['a plan in grace', () => billing({ grace_ends_at: '2027-01-12T12:00:00.000Z' }, 'grace'), true],
  ['web payments off', () => billing(), false],
] as const) {
  test(`no Gold move-up, and no upgrade or preview read, for ${name}`, async ({ page }) => {
    const seen = await signedIn(page, { 'GET /v1/me/billing': answer as Handler }, webPayments);
    await page.goto('/');
    await expect(page.getByTestId('plan.name')).toBeVisible();
    await expect(page.getByTestId('moveUp')).toHaveCount(0);
    expect(sent(seen, 'GET /v1/upgrade')).toHaveLength(0);
    expect(sent(seen, 'GET /v1/billing/proration-preview')).toHaveLength(0);
  });
}
