import { expect, test, type Page } from '@playwright/test';
import { ME, mockMemberApi, problem, SIGNED_IN, type Handler, type Seen } from './member-api';
import { answerHealth, expectNoAxeViolations, HEALTH } from './support';

/**
 * P-1240 (TRX-1014): MOD-10's remaining web-app cases from the plan's test table (§9, "Web app":
 * abandoned bank check, expired session mid-payment, double submit), and the return page's slow
 * state. The payment's status is only ever the contract's own (`PaymentStatusSchema`: `pending`,
 * `succeeded`, `failed`): a checkout the member left before the bank or 3-D Secure step stays
 * `pending` at Flutterwave, which the API answers as `pending` (web-checkout.ts `status`). Every
 * API answer is the test's own.
 */

const CHECKOUT_URL = 'https://checkout.flutterwave.e2e.invalid/pay/abc';
const CHECKOUT = 'POST /v1/billing/flutterwave/checkout';
const VERIFY = 'GET /v1/billing/flutterwave/verify';
/** The return page's own timing (`lib/billing.ts`): a check every 2 s, for a minute. */
const POLL_EVERY_MS = 2000;
const POLL_FOR_MS = 60_000;

const config = () => ({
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
    flags: { 'payments.flutterwave_web': true },
    locales: [{ code: 'en', native_name: 'English' }],
    countries: [],
    i18n: { en: 0, pcm: 0, fr: 0 },
    contacts: {},
  },
});
const DUE = {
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
};

const api = (page: Page, extra: Record<string, Handler>) =>
  mockMemberApi(page, {
    'GET /v1/config': config,
    'POST /v1/auth/refresh': () => ({ json: SIGNED_IN }),
    'GET /v1/me': () => ({ json: ME }),
    ...extra,
  });
const sent = (seen: Seen[], route: string) =>
  seen.filter(({ method, path }) => `${method} ${path}` === route);

/**
 * Moves the page's clock on one poll at a time, each check answered before the next starts (as a
 * live API answers in under two seconds), until the page says the payment is slow.
 */
const pastTheMinute = async (page: Page, seen: Seen[]) => {
  // Only this loop moves the clock from here, so no check starts while another is answered. The
  // pause is set a second ahead: a busy machine can take longer than a few milliseconds between
  // reading the page's time and pausing, and a pause in the past is refused (P-1246).
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  const slow = page.getByTestId('return.slow');
  for (let step = 0; step < POLL_FOR_MS / POLL_EVERY_MS + 5; step += 1) {
    if ((await slow.count()) > 0) break;
    const asked = sent(seen, VERIFY).length;
    await page.clock.runFor(POLL_EVERY_MS);
    await expect
      .poll(async () => sent(seen, VERIFY).length > asked || (await slow.count()) > 0)
      .toBe(true);
    // The answer is read before the clock moves again.
    await page.waitForLoadState('networkidle');
  }
  await page.clock.resume();
};

test.beforeEach(async ({ page }) => {
  await answerHealth(page, HEALTH);
  await page.route('https://checkout.flutterwave.e2e.invalid/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Checkout</title>' }),
  );
});

test('abandoned bank check: still pending after a minute, the page says the bank is still confirming and offers Check again', async ({
  page,
}) => {
  await page.clock.install();
  const seen = await api(page, {
    // The member left Flutterwave before the bank step: the payment never leaves `pending`.
    [VERIFY]: () => ({ json: { tx_ref: '1mm-ref-3', status: 'pending' } }),
  });
  await page.goto('/billing/return?tx_ref=1mm-ref-3&status=cancelled');
  await expect(page.getByTestId('return.confirming')).toBeVisible();
  await expect.poll(() => sent(seen, VERIFY).length).toBeGreaterThanOrEqual(1);
  // A minute of checks, every one still pending.
  await pastTheMinute(page, seen);
  await expect(page.getByTestId('return.slow')).toContainText(
    'Your bank is still confirming the payment. This can take a little longer.',
  );
  await expect(page.getByTestId('return.paid')).toHaveCount(0);
  await expect(page.getByTestId('return.declined')).toHaveCount(0);
  await expect(page.getByTestId('return.home')).toBeVisible();
  await expectNoAxeViolations(page);
  // Never the query's own `status`: each check names our reference only.
  for (const request of sent(seen, VERIFY)) expect(request.path).toBe(VERIFY.split(' ')[1]);
  const asked = sent(seen, VERIFY).length;
  await page.getByTestId('return.checkAgain').click();
  await expect(page.getByTestId('return.confirming')).toBeVisible();
  await expect.poll(() => sent(seen, VERIFY).length).toBeGreaterThan(asked);
});

test('slow, then paid: Check again after the minute picks up the payment', async ({ page }) => {
  await page.clock.install();
  let done = false;
  const seen = await api(page, {
    [VERIFY]: () => ({ json: { tx_ref: '1mm-ref-4', status: done ? 'succeeded' : 'pending' } }),
  });
  await page.goto('/billing/return?tx_ref=1mm-ref-4');
  await expect(page.getByTestId('return.confirming')).toBeVisible();
  await pastTheMinute(page, seen);
  await expect(page.getByTestId('return.slow')).toBeVisible();
  done = true;
  await page.getByTestId('return.checkAgain').click();
  await expect(page.getByTestId('return.paid')).toBeVisible();
});

test('session expired while away at checkout: sign in again, then back to the payment return', async ({
  page,
}) => {
  let refreshes = 0;
  let signedInAgain = false;
  const seen = await api(page, {
    // Boot finds the session; it then ends while the return page asks (the refresh is refused).
    'POST /v1/auth/refresh': () => {
      refreshes += 1;
      return refreshes === 1 ? { json: SIGNED_IN } : problem(401, 'session_expired');
    },
    'POST /v1/auth/password/login': () => {
      signedInAgain = true;
      return { json: { ...SIGNED_IN, access_token: 'access-2' } };
    },
    [VERIFY]: (request) =>
      signedInAgain && request.headers().authorization === 'Bearer access-2'
        ? { json: { tx_ref: '1mm-ref-5', status: 'succeeded' } }
        : problem(401, 'unauthenticated'),
  });
  await page.goto('/billing/return?tx_ref=1mm-ref-5');
  // The sign-in page, saying why, and the return address kept.
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
  await expect(page.getByText('Your session has ended. Sign in again to carry on.')).toBeVisible();
  await expect(page).toHaveURL(/\/billing\/return\?tx_ref=1mm-ref-5$/);
  await expect(page.getByTestId('return.paid')).toHaveCount(0);
  await page.getByTestId('signIn.email').fill('member@example.test');
  await page.getByTestId('signIn.password').fill('correct horse battery staple');
  await page.getByTestId('signIn.submit').click();
  // Back on the return page, the payment is checked again with the new session.
  await expect(page.getByTestId('return.paid')).toBeVisible();
  const checks = sent(seen, VERIFY);
  expect(checks.at(-1)?.headers.authorization).toBe('Bearer access-2');
  expect(new URL(`https://x${checks.at(-1)?.path ?? ''}`).pathname).toBe(
    '/v1/billing/flutterwave/verify',
  );
});

test('double submit (a): two quick clicks, or Enter twice, start one checkout, Pay off while it waits', async ({
  page,
}) => {
  for (const how of ['dblclick', 'enter'] as const) {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await answerHealth(page, HEALTH);
    await page.route('https://checkout.flutterwave.e2e.invalid/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Checkout</title>' }),
    );
    const seen = await api(page, {
      'GET /v1/badge': () => DUE,
      [CHECKOUT]: () => ({
        json: { checkout_url: CHECKOUT_URL, tx_ref: '1mm-ref-6' },
        delayMs: 800,
      }),
    });
    await page.goto('/');
    await page.evaluate(() => sessionStorage.clear());
    const pay = page.getByTestId('badge.pay');
    await expect(pay).toBeVisible();
    if (how === 'dblclick') {
      await pay.dblclick();
    } else {
      await pay.focus();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
    }
    await expect(pay).toHaveAttribute('aria-disabled', 'true');
    await expect(pay).toHaveAttribute('aria-busy', 'true');
    await expect(page).toHaveURL(CHECKOUT_URL);
    const posts = sent(seen, CHECKOUT);
    expect(posts.length, how).toBe(1);
    expect(posts[0]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  }
});

test('double submit (b): Back from checkout and Pay again sends the same Idempotency-Key, so the API gives the same attempt', async ({
  page,
}) => {
  const seen = await api(page, {
    'GET /v1/badge': () => DUE,
    [CHECKOUT]: () => ({ json: { checkout_url: CHECKOUT_URL, tx_ref: '1mm-ref-7' } }),
  });
  await page.goto('/');
  await page.getByTestId('badge.pay').click();
  await page.waitForURL(CHECKOUT_URL);
  await page.goBack();
  await expect(page.getByTestId('badge.pay')).toBeVisible();
  await page.getByTestId('badge.pay').click();
  await page.waitForURL(CHECKOUT_URL);
  const posts = sent(seen, CHECKOUT);
  expect(posts).toHaveLength(2);
  const [first, second] = posts.map((post) => post.headers['idempotency-key']);
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(second).toBe(first);
  expect(posts.map((post) => post.body)).toEqual([
    { product: 'black_badge' },
    { product: 'black_badge' },
  ]);
});
