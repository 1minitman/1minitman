import { expect, test, type Page, type Request } from '@playwright/test';
import { palette } from '@1minitman/tokens';
import { ME, mockMemberApi, problem, SIGNED_IN, type Handler, type Seen } from './member-api';
import { answerHealth, expectNoAxeViolations, expectNoHorizontalScroll, HEALTH } from './support';

/**
 * MOD-10-WEB-01b part 1 (P-0905; TRX-680): starting Premium or Gold on the web (P5, GD5). For a
 * member with no live plan, each paid plan with its web price and what stands before it, or a
 * Start button that opens the hosted checkout. Every API answer is the test's own.
 */

const CHECKOUT_URL = 'https://checkout.flutterwave.e2e.invalid/pay/plan';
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
    provider: 'app_store',
    amount_usd_cents: cents + 24,
    currency: 'USD',
    interval: 'month',
    trial_days: 0,
  },
  {
    provider: 'flutterwave',
    amount_usd_cents: cents,
    currency: 'USD',
    interval: 'month',
    trial_days: 0,
  },
];
const plan = (code: string, rank: number, prices: unknown, perks: string[] = []) => ({
  code,
  rank,
  name_key: `plan.${code}`,
  tagline_key: `plan.${code}.tagline`,
  key_perk_keys: perks,
  // The tier's colours, as the API sends them (hex); the web app does not draw them.
  tier_colour: { light: palette.black, dark: palette.paper },
  prices,
});
const PLANS = {
  json: {
    plans: [
      plan('free', 0, []),
      plan('premium', 1, price(250)),
      plan('gold', 2, price(975), ['plan.gold.tagline', 'perk.not.in.the.bundle']),
    ],
  },
};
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
const view = (planCode: string, next: string, done: string[] = []) => ({
  json: {
    plan: planCode,
    held: false,
    steps: (planCode === 'premium'
      ? ['lifestyle', 'career', 'preferences', 'media', 'pay']
      : ['international', 'safety_briefing', 'media', 'pay']
    ).map((step) => ({ step, done: done.includes(step) })),
    next,
    pending_action: null,
  },
});
const byPlan =
  (answers: Record<string, () => ReturnType<Handler>>): Handler =>
  (request: Request) =>
    answers[new URL(request.url()).searchParams.get('plan') ?? '']!();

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

test('each plan with its web price; ready to pay offers Start, which opens the checkout with one key', async ({
  page,
}) => {
  const seen = await signedIn(page, {
    'GET /v1/upgrade': byPlan({
      premium: () => view('premium', 'lifestyle'),
      gold: () => view('gold', 'pay', ['international', 'safety_briefing', 'media']),
    }),
    'POST /v1/billing/flutterwave/subscription': () => ({
      json: { checkout_url: CHECKOUT_URL, tx_ref: '1mm-plan-1' },
    }),
  });
  await page.goto('/');
  await expect(page.getByTestId('offer.premium.price')).toHaveText('$2.50 a month');
  await expect(page.getByTestId('offer.gold.price')).toHaveText('$9.75 a month');
  // A perk key the bundle lacks is skipped; one it has is shown.
  await expect(page.getByTestId('offer.gold.perks')).toHaveText('Everything, unlimited');
  // Premium: the steps left, in order, finished in the app; no Start.
  await expect(page.getByTestId('offer.premium.steps')).toContainText(
    "Your lifestyleYour careerWho you're looking forYour photos and clips",
  );
  await expect(page.getByTestId('offer.premium.start')).toHaveCount(0);
  await expectNoAxeViolations(page);
  await expectNoHorizontalScroll(page);
  await page.getByTestId('offer.gold.start').click();
  await page.waitForURL(CHECKOUT_URL);
  const [start] = sent(seen, 'POST /v1/billing/flutterwave/subscription');
  expect(start?.body).toEqual({ plan: 'gold' });
  expect(start?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
});

test('back from the checkout, the return page names the plan paid for', async ({ page }) => {
  await signedIn(page, {
    'GET /v1/upgrade': byPlan({
      premium: () => view('premium', 'pay', ['lifestyle', 'career', 'preferences', 'media']),
      gold: () => view('gold', 'international'),
    }),
    'POST /v1/billing/flutterwave/subscription': () => ({
      json: { checkout_url: CHECKOUT_URL, tx_ref: '1mm-plan-2' },
    }),
    'GET /v1/billing/flutterwave/verify': () => ({
      json: { tx_ref: '1mm-plan-2', status: 'succeeded' },
    }),
  });
  await page.goto('/');
  await page.getByTestId('offer.premium.start').click();
  await page.waitForURL(CHECKOUT_URL);
  await page.goto('/billing/return?tx_ref=1mm-plan-2');
  await expect(page.getByTestId('return.paid')).toContainText("Paid. You're on Premium");
  // P-1080 (TRX-856): the answer replaces "Confirming…", so it is announced as a status.
  await expect(page.getByTestId('return.paid').getByRole('status')).toHaveCount(1);
});

test('an unverified member is told the Black Badge comes first; no Start', async ({ page }) => {
  await signedIn(page, {
    'GET /v1/upgrade': () => problem(403, 'entitlement'),
  });
  await page.goto('/');
  await expect(page.getByTestId('offer.premium.badgeFirst')).toBeVisible();
  await expect(page.getByTestId('offer.gold.badgeFirst')).toBeVisible();
  await expect(page.locator('[data-testid$=".start"]')).toHaveCount(0);
});

test('a plan with no web price says so and offers no Start', async ({ page }) => {
  await signedIn(page, {
    'GET /v1/plans': () => ({
      json: { plans: [plan('free', 0, []), plan('premium', 1, null), plan('gold', 2, price(975))] },
    }),
    'GET /v1/upgrade': byPlan({
      premium: () => view('premium', 'pay', ['lifestyle', 'career', 'preferences', 'media']),
      gold: () => view('gold', 'international'),
    }),
  });
  await page.goto('/');
  await expect(page.getByTestId('offer.premium.price')).toHaveText('Not available on the web yet');
  await expect(page.getByTestId('offer.premium.start')).toHaveCount(0);
});

test('refusals at the start: a plan already there, and web payments not set up', async ({
  page,
}) => {
  let answer = problem(409, 'subscription_exists');
  await signedIn(page, {
    'GET /v1/upgrade': byPlan({
      premium: () => view('premium', 'pay', ['lifestyle', 'career', 'preferences', 'media']),
      gold: () => view('gold', 'international'),
    }),
    'POST /v1/billing/flutterwave/subscription': () => answer,
  });
  await page.goto('/');
  await page.getByTestId('offer.premium.start').click();
  await expect(page.getByTestId('offer.premium.problem')).toContainText('You already have a plan.');
  answer = problem(503, 'dependency_unavailable');
  await page.getByTestId('offer.premium.start').click();
  await expect(page.getByTestId('offer.premium.problem')).toContainText(
    "This plan can't be started on the web right now.",
  );
});

test('no offers, and no upgrade read for them, with a live plan, or with web payments off', async ({
  page,
}) => {
  // P-0906: a live web Premium plan now gets the Gold move-up (billing-change.spec.ts), which
  // reads Gold's steps; the offers here read nothing, so Premium is never asked about.
  const asked: string[] = [];
  const seen = await signedIn(page, {
    'GET /v1/upgrade': (request) => {
      asked.push(new URL(request.url()).searchParams.get('plan') ?? '');
      return view('gold', 'international');
    },
    'GET /v1/me/billing': () => ({
      json: {
        ...FREE.json,
        plan: 'premium',
        banner: 'active',
        subscription: {
          plan: 'premium',
          status: 'active',
          billed_via: 'flutterwave',
          current_period_end: '2027-01-23T12:00:00.000Z',
          cancel_at_period_end: false,
          grace_ends_at: null,
          trial_end: null,
          scheduled_plan: null,
          scheduled_change_at: null,
        },
      },
    }),
  });
  await page.goto('/');
  await expect(page.getByTestId('plan.name')).toBeVisible();
  await expect(page.getByTestId('choose')).toHaveCount(0);
  await expect(page.getByTestId('moveUp.steps')).toBeVisible();
  expect(asked.filter((plan) => plan !== 'gold')).toEqual([]);
  expect(sent(seen, 'POST /v1/billing/flutterwave/subscription')).toEqual([]);

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await answerHealth(page, HEALTH);
  const off = await signedIn(page, {}, false);
  await page.goto('/');
  await expect(page.getByTestId('home.notOpen')).toBeVisible();
  await expect(page.getByTestId('choose')).toHaveCount(0);
  expect(sent(off, 'GET /v1/upgrade')).toEqual([]);
});

// P-1240 (TRX-1014): the plan's Start, like the Black Badge's Pay, starts one checkout however
// quickly it is pressed twice.
test('P-1240: a double click on Start sends one subscription checkout, Start off while it waits', async ({
  page,
}) => {
  const seen = await signedIn(page, {
    'GET /v1/upgrade': byPlan({
      premium: () => view('premium', 'lifestyle'),
      gold: () => view('gold', 'pay', ['international', 'safety_briefing', 'media']),
    }),
    'POST /v1/billing/flutterwave/subscription': () => ({
      json: { checkout_url: CHECKOUT_URL, tx_ref: '1mm-plan-9' },
      delayMs: 800,
    }),
  });
  await page.goto('/');
  const start = page.getByTestId('offer.gold.start');
  await expect(start).toBeVisible();
  await start.dblclick();
  await expect(start).toHaveAttribute('aria-disabled', 'true');
  await page.waitForURL(CHECKOUT_URL);
  expect(sent(seen, 'POST /v1/billing/flutterwave/subscription')).toHaveLength(1);
});
