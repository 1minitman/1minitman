import { expect, test, type Page } from '@playwright/test';
import { ME, mockMemberApi, problem, SIGNED_IN, type Handler, type Seen } from './member-api';
import { answerHealth, expectNoAxeViolations, expectNoHorizontalScroll, HEALTH } from './support';

/**
 * MOD-10-WEB-02b (P-0907; TRX-682): BL3 and the web plan's own actions. "Before you go" with the
 * reasons as checkboxes, Keep plan, Gold's switch to Premium with the downgrade preview, Cancel
 * (202; BL1 read again until it shows the cancel), and in grace paying again with a card. Every
 * API answer is the test's own.
 */

const CHECKOUT_URL = 'https://checkout.flutterwave.e2e.invalid/pay/card';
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
const billing = (
  over: Record<string, unknown> = {},
  banner = 'active',
  planCode: 'premium' | 'gold' = 'premium',
) => ({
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
    'GET /v1/plans': () => ({ json: { plans: [] } }),
    // P-0906's move-up reads Gold's steps for a live Premium plan; not this spec's subject.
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

test('Before you go: any reasons that fit, Keep closes it; Cancel sends them once with a key and shows the end date', async ({
  page,
}) => {
  const seen = await signedIn(page, {
    'POST /v1/billing/flutterwave/subscription/cancel': () => ({
      status: 202,
      json: { cancel_at_period_end: true, ends_at: '2027-01-10T12:00:00.000Z' },
    }),
  });
  await page.goto('/');
  await page.getByTestId('manage.open').click();
  await expect(page.getByTestId('manage.beforeYouGo')).toContainText('Before you go');
  await expect(page.getByTestId('manage.beforeYouGo')).toContainText('Choose any that fit.');
  // Premium's lower plan is Free, the cancel itself: no switch is offered.
  await expect(page.getByTestId('manage.lower')).toHaveCount(0);
  await expectNoAxeViolations(page);
  await expectNoHorizontalScroll(page);
  await page.getByTestId('manage.keep').click();
  await expect(page.getByTestId('manage.beforeYouGo')).toHaveCount(0);
  await page.getByTestId('manage.open').click();
  await page.getByTestId('manage.reason.few').check();
  await page.getByTestId('manage.reason.cost').check();
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('manage.cancelled')).toContainText(
    'Cancelled. Your plan ends on 10 Jan 2027.',
  );
  // P-1080 (TRX-856): the answer to Cancel is announced as a status.
  await expect(page.getByTestId('manage.cancelled').getByRole('status')).toHaveCount(1);
  const [cancel] = sent(seen, 'POST /v1/billing/flutterwave/subscription/cancel');
  expect(cancel?.body).toEqual({ reasons: ['cost', 'few'] });
  expect(cancel?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
});

test('no reason is fine: an empty list is sent', async ({ page }) => {
  const seen = await signedIn(page, {
    'POST /v1/billing/flutterwave/subscription/cancel': () => ({
      status: 202,
      json: { cancel_at_period_end: true, ends_at: '2027-01-10T12:00:00.000Z' },
    }),
  });
  await page.goto('/');
  await page.getByTestId('manage.open').click();
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('manage.cancelled')).toBeVisible();
  expect(sent(seen, 'POST /v1/billing/flutterwave/subscription/cancel')[0]?.body).toEqual({
    reasons: [],
  });
});

test('after the 202, BL1 is read again until its banner shows the cancel', async ({ page }) => {
  let applied = false;
  const seen = await signedIn(page, {
    'GET /v1/me/billing': () =>
      applied ? billing({ scheduled_plan: null }, 'cancelled_ends_soon') : billing(),
    'POST /v1/billing/flutterwave/subscription/cancel': () => {
      applied = true;
      return {
        status: 202,
        json: { cancel_at_period_end: true, ends_at: '2027-01-10T12:00:00.000Z' },
      };
    },
  });
  await page.goto('/');
  const before = sent(seen, 'GET /v1/me/billing').length;
  await page.getByTestId('manage.open').click();
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('plan.banner.cancelled_ends_soon')).toBeVisible({
    timeout: 12_000,
  });
  expect(sent(seen, 'GET /v1/me/billing').length).toBeGreaterThan(before);
});

test('changing the reasons after a refused cancel sends a new key; a plain retry keeps it', async ({
  page,
}) => {
  let calls = 0;
  const seen = await signedIn(page, {
    'POST /v1/billing/flutterwave/subscription/cancel': () => {
      calls += 1;
      return calls < 3
        ? problem(503, 'dependency_unavailable')
        : {
            status: 202,
            json: { cancel_at_period_end: true, ends_at: '2027-01-10T12:00:00.000Z' },
          };
    },
  });
  await page.goto('/');
  await page.getByTestId('manage.open').click();
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('manage.cancelProblem')).toBeVisible();
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('manage.cancelProblem')).toBeVisible();
  await page.getByTestId('manage.reason.met').check();
  await expect(page.getByTestId('manage.cancelProblem')).toHaveCount(0);
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('manage.cancelled')).toBeVisible();
  const keys = sent(seen, 'POST /v1/billing/flutterwave/subscription/cancel').map(
    (request) => request.headers['idempotency-key'],
  );
  expect(keys).toHaveLength(3);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[1]);
});

test('Gold: the switch to Premium shows when it starts, with nothing to pay now, and schedules it', async ({
  page,
}) => {
  const seen = await signedIn(page, {
    'GET /v1/me/billing': () => billing({}, 'active', 'gold'),
    'GET /v1/billing/proration-preview': () => ({
      json: {
        plan: 'premium',
        current_plan: 'gold',
        kind: 'downgrade',
        current_price_usd_cents: 975,
        new_price_usd_cents: 250,
        credit_usd_cents: null,
        due_usd_cents: 0,
        as_of: '2026-12-24T12:00:00.000Z',
        next_renewal_at: null,
        effective_at: '2027-01-10T12:00:00.000Z',
      },
    }),
    'POST /v1/billing/flutterwave/subscription/change': () => ({
      json: {
        kind: 'downgrade',
        checkout_url: null,
        tx_ref: null,
        due_usd_cents: null,
        credit_usd_cents: null,
        scheduled_plan: 'premium',
        effective_at: '2027-01-10T12:00:00.000Z',
      },
    }),
  });
  await page.goto('/');
  await page.getByTestId('manage.open').click();
  await expect(page.getByTestId('manage.lowerWhen')).toHaveText(
    'Or switch to Premium: your plan ends on 10 Jan 2027, then you can choose Premium. Nothing to pay now.',
  );
  await page.getByTestId('manage.lowerConfirm').click();
  await expect(page.getByTestId('manage.lowered')).toContainText(
    'Done. Your plan ends on 10 Jan 2027. You can then choose Premium.',
  );
  const [change] = sent(seen, 'POST /v1/billing/flutterwave/subscription/change');
  expect(change?.body).toEqual({ plan: 'premium' });
  expect(change?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  expect(sent(seen, 'POST /v1/billing/flutterwave/subscription/cancel')).toHaveLength(0);
});

test('in grace: pay again with a card opens the checkout; no switch is offered', async ({
  page,
}) => {
  const seen = await signedIn(page, {
    'GET /v1/me/billing': () =>
      billing({ grace_ends_at: '2027-01-12T12:00:00.000Z' }, 'grace', 'gold'),
    'POST /v1/billing/flutterwave/subscription/payment-method': () => ({
      json: { checkout_url: CHECKOUT_URL, tx_ref: '1mm-card-1' },
    }),
  });
  await page.goto('/');
  await expect(page.getByTestId('manage.retry')).toContainText(
    'Your last renewal failed. Pay again with a card to keep your plan.',
  );
  await page.getByTestId('manage.open').click();
  await expect(page.getByTestId('manage.lower')).toHaveCount(0);
  await page.getByTestId('manage.retryButton').click();
  await page.waitForURL(CHECKOUT_URL);
  const [card] = sent(seen, 'POST /v1/billing/flutterwave/subscription/payment-method');
  expect(card?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
});

test('in grace, a non-https checkout is never followed', async ({ page }) => {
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
    'GET /v1/me/billing': () => billing({ grace_ends_at: '2027-01-12T12:00:00.000Z' }, 'grace'),
    'POST /v1/billing/flutterwave/subscription/payment-method': () => ({
      json: { checkout_url: 'http://checkout.flutterwave.e2e.invalid/pay/card', tx_ref: 'x-1' },
    }),
  });
  await page.goto('/');
  await page.getByTestId('manage.retryButton').click();
  await expect(page.getByTestId('manage.retryProblem')).toBeVisible();
  expect(toCheckout).toEqual([]);
});

test('refusals have their own lines: cancel 503, card 409 not_in_grace, switch preview 409 ending', async ({
  page,
}) => {
  await signedIn(page, {
    'GET /v1/me/billing': () =>
      billing({ grace_ends_at: '2027-01-12T12:00:00.000Z' }, 'grace', 'gold'),
    'POST /v1/billing/flutterwave/subscription/cancel': () =>
      problem(503, 'dependency_unavailable'),
    'POST /v1/billing/flutterwave/subscription/payment-method': () => problem(409, 'not_in_grace'),
  });
  await page.goto('/');
  await page.getByTestId('manage.retryButton').click();
  await expect(page.getByTestId('manage.retryProblem')).toContainText(
    'Your plan has no failed renewal to pay.',
  );
  await page.getByTestId('manage.open').click();
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('manage.cancelProblem')).toContainText(
    "This can't be done on the web right now. Try again later.",
  );

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await answerHealth(page, HEALTH);
  await signedIn(page, {
    'GET /v1/me/billing': () => billing({}, 'active', 'gold'),
    'GET /v1/billing/proration-preview': () => problem(409, 'subscription_ending'),
  });
  await page.goto('/');
  await page.getByTestId('manage.open').click();
  await expect(page.getByTestId('manage.lowerProblem')).toContainText(
    'Your plan is already set to end.',
  );
});

for (const [name, answer, webPayments] of [
  ['a store-billed plan', () => billing({ billed_via: 'app_store' }), true],
  [
    'no live plan',
    () => ({
      json: {
        plan: 'free',
        banner: 'none',
        subscription: null,
        payment_method: null,
        trial: null,
        store_manage_url: null,
      },
    }),
    true,
  ],
  ['web payments off', () => billing(), false],
] as const) {
  test(`nothing to manage on the web for ${name}`, async ({ page }) => {
    const seen = await signedIn(page, { 'GET /v1/me/billing': answer as Handler }, webPayments);
    await page.goto('/');
    await expect(page.getByTestId('plan.name')).toBeVisible();
    await expect(page.getByTestId('manage')).toHaveCount(0);
    expect(sent(seen, 'GET /v1/billing/proration-preview')).toHaveLength(0);
  });
}

test('already cancelled: no second cancel is offered', async ({ page }) => {
  await signedIn(page, {
    'GET /v1/me/billing': () => billing({}, 'cancelled_ends_soon'),
  });
  await page.goto('/');
  await expect(page.getByTestId('manage')).toBeVisible();
  await expect(page.getByTestId('manage.open')).toHaveCount(0);
});

// P-0936 (TRX-711): "Keep my plan" undoes the cancel or the scheduled downgrade (P-0935's route).
test('a plan set to end: Keep my plan undoes it with a key, says when it renews, and BL1 follows', async ({
  page,
}) => {
  let kept = false;
  const seen = await signedIn(page, {
    'GET /v1/me/billing': () => (kept ? billing() : billing({}, 'cancelled_ends_soon')),
    'POST /v1/billing/flutterwave/subscription/resume': () => {
      kept = true;
      return { status: 202, json: { undid: 'cancel', renews_at: '2027-01-10T12:00:00.000Z' } };
    },
  });
  await page.goto('/');
  await expect(page.getByTestId('manage.keep')).toContainText(
    'Changed your mind? Keep your plan and it renews as usual, at its own price.',
  );
  await expectNoAxeViolations(page);
  await page.getByTestId('manage.keepPlan').click();
  await expect(page.getByTestId('manage.kept')).toContainText(
    'Done. Your plan renews on 10 Jan 2027.',
  );
  await expect(page.getByTestId('plan.banner.active')).toBeVisible({ timeout: 12_000 });
  const [resume] = sent(seen, 'POST /v1/billing/flutterwave/subscription/resume');
  expect(resume?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
});

test('a switch down scheduled: Keep my plan is offered too; nothing to undo has its own line', async ({
  page,
}) => {
  await signedIn(page, {
    'GET /v1/me/billing': () => billing({ scheduled_plan: 'premium' }, 'switching_down', 'gold'),
    'POST /v1/billing/flutterwave/subscription/resume': () => problem(409, 'illegal_state'),
  });
  await page.goto('/');
  await page.getByTestId('manage.keepPlan').click();
  await expect(page.getByTestId('manage.keepProblem')).toContainText(
    "Your plan can't be kept this way now: it isn't set to end or change, it's paused, or its period has ended.",
  );
});

test('no Keep my plan for a plan renewing as usual, or set to end while a renewal has failed', async ({
  page,
}) => {
  await signedIn(page, {});
  await page.goto('/');
  await expect(page.getByTestId('manage')).toBeVisible();
  await expect(page.getByTestId('manage.keep')).toHaveCount(0);

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await answerHealth(page, HEALTH);
  await signedIn(page, {
    'GET /v1/me/billing': () =>
      billing({ grace_ends_at: '2027-01-12T12:00:00.000Z' }, 'cancelled_ends_soon'),
  });
  await page.goto('/');
  await expect(page.getByTestId('manage.retry')).toBeVisible();
  await expect(page.getByTestId('manage.keep')).toHaveCount(0);
});

// P-0942 (TRX-717; review of #912): Keep and cancel in one view, either way round.
test('Keep, then cancel in the same view: the renewal line goes and the cancel shows', async ({
  page,
}) => {
  let state: 'ending' | 'kept' | 'cancelled' = 'ending';
  const seen = await signedIn(page, {
    'GET /v1/me/billing': () => (state === 'kept' ? billing() : billing({}, 'cancelled_ends_soon')),
    'POST /v1/billing/flutterwave/subscription/resume': () => {
      state = 'kept';
      return { status: 202, json: { undid: 'cancel', renews_at: '2027-01-10T12:00:00.000Z' } };
    },
    'POST /v1/billing/flutterwave/subscription/cancel': () => {
      state = 'cancelled';
      return {
        status: 202,
        json: { cancel_at_period_end: true, ends_at: '2027-01-10T12:00:00.000Z' },
      };
    },
  });
  await page.goto('/');
  await page.getByTestId('manage.keepPlan').click();
  await expect(page.getByTestId('manage.kept')).toBeVisible();
  await expect(page.getByTestId('plan.banner.active')).toBeVisible({ timeout: 12_000 });
  await page.getByTestId('manage.open').click();
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('manage.cancelled')).toBeVisible();
  await expect(page.getByTestId('manage.kept')).toHaveCount(0);
  // Once BL1 shows the cancel, Keep is offered again, as a new request.
  await expect(page.getByTestId('manage.keepPlan')).toBeVisible({ timeout: 12_000 });
  await page.getByTestId('manage.keepPlan').click();
  await expect(page.getByTestId('manage.kept')).toBeVisible();
  const keys = sent(seen, 'POST /v1/billing/flutterwave/subscription/resume').map(
    (request) => request.headers['idempotency-key'],
  );
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});

test('cancel, then Keep in the same view: the cancel line goes and a new cancel is possible', async ({
  page,
}) => {
  let state: 'active' | 'cancelled' | 'kept' = 'active';
  const seen = await signedIn(page, {
    'GET /v1/me/billing': () =>
      state === 'cancelled' ? billing({}, 'cancelled_ends_soon') : billing(),
    'POST /v1/billing/flutterwave/subscription/cancel': () => {
      state = 'cancelled';
      return {
        status: 202,
        json: { cancel_at_period_end: true, ends_at: '2027-01-10T12:00:00.000Z' },
      };
    },
    'POST /v1/billing/flutterwave/subscription/resume': () => {
      state = 'kept';
      return { status: 202, json: { undid: 'cancel', renews_at: '2027-01-10T12:00:00.000Z' } };
    },
  });
  await page.goto('/');
  await page.getByTestId('manage.open').click();
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('manage.cancelled')).toBeVisible();
  await expect(page.getByTestId('manage.keepPlan')).toBeVisible({ timeout: 12_000 });
  await page.getByTestId('manage.keepPlan').click();
  await expect(page.getByTestId('manage.kept')).toBeVisible();
  await expect(page.getByTestId('manage.cancelled')).toHaveCount(0);
  await expect(page.getByTestId('manage.open')).toBeVisible({ timeout: 12_000 });
  await page.getByTestId('manage.open').click();
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('manage.cancelled')).toBeVisible();
  const keys = sent(seen, 'POST /v1/billing/flutterwave/subscription/cancel').map(
    (request) => request.headers['idempotency-key'],
  );
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});

// P-1245 (TRX-1019; MOD-10 plan §6 "Restricted and suspended"): a restricted member still sees
// BL1 and can cancel what they pay for. The API answers both for them now.
test('P-1245: a restricted member sees their plan and can cancel it', async ({ page }) => {
  const seen = await signedIn(page, {
    'POST /v1/auth/refresh': () => ({ json: { ...SIGNED_IN, account_status: 'restricted' } }),
    'GET /v1/me': () => ({ json: { ...ME, status: 'restricted', is_verified: true } }),
    'POST /v1/billing/flutterwave/subscription/cancel': () => ({
      status: 202,
      json: { cancel_at_period_end: true, ends_at: '2027-01-10T12:00:00.000Z' },
    }),
  });
  await page.goto('/');
  await page.getByTestId('manage.open').click();
  await page.getByTestId('manage.cancel').click();
  await expect(page.getByTestId('manage.cancelled')).toContainText(
    'Cancelled. Your plan ends on 10 Jan 2027.',
  );
  expect(sent(seen, 'GET /v1/me/billing').length).toBeGreaterThan(0);
  expect(sent(seen, 'POST /v1/billing/flutterwave/subscription/cancel')).toHaveLength(1);
});
