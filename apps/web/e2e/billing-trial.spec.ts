import { expect, test, type Page } from '@playwright/test';
import { palette } from '@1minitman/tokens';
import { ME, mockMemberApi, problem, SIGNED_IN, type Handler, type Seen } from './member-api';
import { answerHealth, expectNoAxeViolations, expectNoHorizontalScroll, HEALTH } from './support';

/**
 * MOD-10 B11/BL7 on the web (P-0920; TRX-695): the Premium free trial. The offer and its start (no
 * card), the trial running and its last day, Cancel, Keep Premium (P-0905's Start, told first that
 * the free days end), the reasons it is not offered, and Premium kept off the plan offers while a
 * trial runs. Every API answer is the test's own.
 */

const CHECKOUT_URL = 'https://checkout.flutterwave.e2e.invalid/pay/trial';
const HOUR = 3_600_000;
const day = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(
    new Date(iso),
  );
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
const FREE = {
  json: {
    plan: 'free',
    banner: 'none',
    subscription: null,
    payment_method: null,
    trial: null,
    store_manage_url: null,
  },
};
const plan = (code: string, rank: number) => ({
  code,
  rank,
  name_key: `plan.${code}`,
  tagline_key: null,
  key_perk_keys: [],
  // The tier's colours, as the API sends them (hex); the web app does not draw them.
  tier_colour: { light: palette.black, dark: palette.paper },
  prices: [
    {
      provider: 'flutterwave',
      amount_usd_cents: 250 * rank,
      currency: 'USD',
      interval: 'month',
      trial_days: 0,
    },
  ],
});
const liveTrial = (endsInHours: number, over: Record<string, unknown> = {}) => ({
  started_at: new Date(Date.now() - 48 * HOUR).toISOString(),
  ends_at: new Date(Date.now() + endsInHours * HOUR).toISOString(),
  converted_at: null,
  cancelled_at: null,
  ...over,
});
const eligibility = (over: Record<string, unknown> = {}) => ({
  json: { eligible: false, trial_days: 7, reason: null, trial: null, ...over },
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
    'GET /v1/me/billing': () => FREE,
    'GET /v1/me/billing/history': () => ({
      json: { items: [], next_cursor: null, prev_cursor: null, has_more: false },
    }),
    'GET /v1/plans': () => ({
      json: { plans: [plan('free', 0), plan('premium', 1), plan('gold', 2)] },
    }),
    // The plan offers' steps are not this spec's subject.
    'GET /v1/upgrade': () => problem(403, 'entitlement'),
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

test('eligible: the offer, Start with no card, then the trial running; Premium leaves the plan offers', async ({
  page,
}) => {
  const ends = new Date(Date.now() + 7 * 24 * HOUR).toISOString();
  let started = false;
  const seen = await signedIn(page, {
    'GET /v1/billing/trial': () =>
      started
        ? eligibility({ reason: 'trial_already_used', trial: liveTrial(7 * 24, { ends_at: ends }) })
        : eligibility({ eligible: true }),
    'POST /v1/billing/trial/start': () => {
      started = true;
      return {
        status: 202,
        json: { trial: 'starting', started_at: new Date().toISOString(), ends_at: ends },
      };
    },
  });
  await page.goto('/');
  await expect(page.getByTestId('trial.offer')).toContainText('Try Premium free for 7 days');
  await expect(page.getByTestId('trial.offer')).toContainText('No card needed.');
  await expect(page.getByTestId('offer.premium')).toBeVisible();
  await expectNoAxeViolations(page);
  await expectNoHorizontalScroll(page);
  await page.getByTestId('trial.start').click();
  await expect(page.getByTestId('trial.ends')).toHaveText(`Your free trial ends on ${day(ends)}`);
  await expect(page.getByTestId('trial.started')).toBeVisible({ timeout: 12_000 });
  // While the trial runs, Premium is kept from here, not offered there (coordinator, Q3).
  await expect(page.getByTestId('offer.premium')).toHaveCount(0);
  await expect(page.getByTestId('offer.gold')).toBeVisible();
  expect(sent(seen, 'POST /v1/billing/trial/start')).toHaveLength(1);
});

test('the last day, by the member clock; Cancel keeps Premium to the end', async ({ page }) => {
  const trial = liveTrial(10);
  let cancelled = false;
  await signedIn(page, {
    'GET /v1/billing/trial': () =>
      eligibility({
        reason: 'trial_already_used',
        trial: cancelled ? { ...trial, cancelled_at: new Date().toISOString() } : trial,
      }),
    'POST /v1/billing/trial/cancel': () => {
      cancelled = true;
      return { json: { ...trial, cancelled_at: new Date().toISOString() } };
    },
  });
  await page.goto('/');
  await expect(page.getByTestId('trial.ends')).toHaveText('Your free trial ends tomorrow');
  await page.getByTestId('trial.cancel').click();
  await expect(page.getByTestId('trial.ends')).toHaveText(
    `Trial cancelled. You keep Premium until ${day(trial.ends_at)}.`,
  );
  await expect(page.getByTestId('trial.cancel')).toHaveCount(0);
  await expect(page.getByTestId('trial.keep')).toBeVisible();
});

test('Keep Premium says the free days end today, then opens the checkout for Premium with one key', async ({
  page,
}) => {
  const seen = await signedIn(page, {
    'GET /v1/billing/trial': () =>
      eligibility({ reason: 'trial_already_used', trial: liveTrial(72) }),
    'POST /v1/billing/flutterwave/subscription': () => ({
      json: { checkout_url: CHECKOUT_URL, tx_ref: '1mm-trial-1' },
    }),
  });
  await page.goto('/');
  await expect(page.getByTestId('trial.keepNote')).toHaveText(
    "You'll be charged today and your free trial ends now.",
  );
  await page.getByTestId('trial.keep').click();
  await page.waitForURL(CHECKOUT_URL);
  const [keep] = sent(seen, 'POST /v1/billing/flutterwave/subscription');
  expect(keep?.body).toEqual({ plan: 'premium' });
  expect(keep?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
});

for (const [reason, testId, line] of [
  ['trial_already_used', 'trial.used', "You've had your free trial."],
  ['verification_required', 'trial.badgeFirst', 'Get the Black Badge first.'],
  ['identity_unavailable', 'trial.unavailable', "The free trial can't be started right now."],
] as const) {
  test(`not eligible (${reason}): says why, with no Start`, async ({ page }) => {
    await signedIn(page, { 'GET /v1/billing/trial': () => eligibility({ reason }) });
    await page.goto('/');
    await expect(page.getByTestId(testId)).toContainText(line);
    await expect(page.getByTestId('trial.start')).toHaveCount(0);
  });
}

test('nothing for a live plan or no trial price, nor with web payments off, nor on a refused read', async ({
  page,
}) => {
  for (const [answer, webPayments] of [
    [() => eligibility({ reason: 'subscription_exists' }), true],
    [() => eligibility({ reason: 'no_trial_price' }), true],
    [() => eligibility({ eligible: true }), false],
    [() => problem(404, 'not_found'), true],
  ] as const) {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await answerHealth(page, HEALTH);
    await signedIn(page, { 'GET /v1/billing/trial': answer as Handler }, webPayments);
    await page.goto('/');
    await expect(page.getByTestId('plan.name')).toBeVisible();
    await expect(page.getByTestId('trial')).toHaveCount(0);
  }
});

test('a refused start has its line; an outage of the read is shown', async ({ page }) => {
  await signedIn(page, {
    'GET /v1/billing/trial': () => eligibility({ eligible: true }),
    'POST /v1/billing/trial/start': () => problem(409, 'trial_already_used'),
  });
  await page.goto('/');
  await page.getByTestId('trial.start').click();
  await expect(page.getByTestId('trial.problem')).toContainText("You've had your free trial.");

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await answerHealth(page, HEALTH);
  await signedIn(page, { 'GET /v1/billing/trial': () => problem(503, 'dependency_unavailable') });
  await page.goto('/');
  await expect(page.getByTestId('trial')).toBeVisible();
  await expect(page.getByTestId('trial.start')).toHaveCount(0);
});

test('Keep Premium never follows a non-https checkout', async ({ page }) => {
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
    'GET /v1/billing/trial': () =>
      eligibility({ reason: 'trial_already_used', trial: liveTrial(72) }),
    'POST /v1/billing/flutterwave/subscription': () => ({
      json: { checkout_url: 'http://checkout.flutterwave.e2e.invalid/pay/trial', tx_ref: 'x-1' },
    }),
  });
  await page.goto('/');
  await page.getByTestId('trial.keep').click();
  await expect(page.getByTestId('trial.keepProblem')).toBeVisible();
  expect(toCheckout).toEqual([]);
});
