import { expect, test, type Page } from '@playwright/test';
import { SITE_URL } from '../playwright.config';
import { ME, mockMemberApi, noSession, problem, SIGNED_IN, type Seen } from './member-api';
import {
  answerHealth,
  expectNoAxeFindings,
  expectNoAxeViolations,
  expectNoHorizontalScroll,
  HEALTH,
} from './support';

/**
 * MOD-03-WEB-01a: sign-in on the billing web app in cookie mode (rule 11, rule 28). The API is a
 * stand-in (`member-api.ts`); these tests check what the page sends and what a person sees.
 */

const EMAIL = 'member@example.test';
const PASSWORD = 'correct horse battery staple';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const fill = async (page: Page, password = PASSWORD) => {
  await page.getByTestId('signIn.email').fill(EMAIL);
  await page.getByTestId('signIn.password').fill(password);
  await page.getByTestId('signIn.submit').click();
};
const sent = (seen: Seen[], route: string) =>
  seen.filter(({ method, path }) => `${method} ${path}` === route);

test.beforeEach(async ({ page }) => {
  await answerHealth(page, HEALTH);
});

test('no session: L1 with the board copy, axe clean, nothing said', async ({ page }) => {
  const seen = await mockMemberApi(page, { 'POST /v1/auth/refresh': noSession });
  await page.goto('/');

  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeFocused();
  await expect(page.getByText('Sign in to pick up where you left off.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  // No phone sign-in on the web (Q3); Google and Apple wait for MOD-03-WEB-01c.
  await expect(page.getByText(/phone number|Google|Apple/)).toHaveCount(0);
  await expect(page.getByTestId('signIn.createAccount')).toHaveAttribute(
    'href',
    `${SITE_URL}/download`,
  );
  // Boot asked for a session with the cookie, in cookie mode, with no token in the body.
  const [refresh] = sent(seen, 'POST /v1/auth/refresh');
  expect(refresh?.headers['x-client-mode']).toBe('web');
  expect(refresh?.headers['x-csrf']).toBe('1');
  expect(refresh?.headers['x-client-platform']).toBe('web');
  expect(refresh?.body).toEqual({});
  await expectNoHorizontalScroll(page);
  await expectNoAxeViolations(page);
});

test('an empty form names each missing field and sends nothing', async ({ page }) => {
  const seen = await mockMemberApi(page, { 'POST /v1/auth/refresh': noSession });
  await page.goto('/');
  await page.getByTestId('signIn.submit').click();

  await expect(page.getByText('Enter Email.')).toBeVisible();
  await expect(page.getByText('Enter Password.')).toBeVisible();
  await expect(page.getByTestId('signIn.email')).toBeFocused();
  await expect(page.getByTestId('signIn.email')).toHaveAttribute('aria-invalid', 'true');
  expect(sent(seen, 'POST /v1/auth/password/login')).toEqual([]);
  await expectNoAxeViolations(page);
});

test('the password switch shows and hides the password', async ({ page }) => {
  await mockMemberApi(page, { 'POST /v1/auth/refresh': noSession });
  await page.goto('/');
  const toggle = page.getByTestId('signIn.password.toggle');
  await expect(toggle).toHaveAccessibleName('Show password');
  await toggle.click();
  await expect(page.getByTestId('signIn.password')).toHaveAttribute('type', 'text');
  await expect(toggle).toHaveAccessibleName('Hide password');
});

test('a known device signs in, keeps its device id, and signs out', async ({ page }) => {
  const seen = await mockMemberApi(page, {
    'POST /v1/auth/refresh': noSession,
    'POST /v1/auth/password/login': () => ({ json: SIGNED_IN }),
    'POST /v1/auth/logout': () => ({ status: 204 }),
  });
  await page.goto('/');
  await fill(page);

  await expect(page.getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible();
  await expect(page.getByText('Open the 1minitman app to see your account status.')).toHaveCount(0);
  const [login] = sent(seen, 'POST /v1/auth/password/login');
  expect(login?.body).toEqual({
    email: EMAIL,
    password: PASSWORD,
    device_id: expect.stringMatching(UUID),
  });
  expect(login?.headers['x-client-mode']).toBe('web');
  expect(login?.headers.authorization).toBeUndefined();
  const deviceId = (login?.body as { device_id: string }).device_id;
  expect(await page.evaluate(() => localStorage.getItem('1minitman.device_id'))).toBe(deviceId);
  // The refresh token never reaches script.
  expect(await page.evaluate(() => JSON.stringify(localStorage) + document.cookie)).not.toContain(
    'refresh',
  );
  await expectNoAxeViolations(page);

  await page.getByTestId('home.signOut').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
  const [logout] = sent(seen, 'POST /v1/auth/logout');
  expect(logout?.headers.authorization).toBe('Bearer access-1');
  expect(logout?.headers['x-csrf']).toBe('1');
});

test('L1·E: a wrong password says so, clears the password and keeps the email', async ({
  page,
}) => {
  await mockMemberApi(page, {
    'POST /v1/auth/refresh': noSession,
    'POST /v1/auth/password/login': () => problem(401, 'invalid_credentials'),
  });
  await page.goto('/');
  await fill(page, 'wrong');

  await expect(page.getByRole('alert')).toContainText(
    'That email and password don’t match. Check for typos or reset your password.',
  );
  await expect(page.getByTestId('signIn.email')).toHaveValue(EMAIL);
  await expect(page.getByTestId('signIn.password')).toHaveValue('');
  await expectNoAxeViolations(page);
});

test('X1: a lockout shows the pause and its countdown; back returns to L1', async ({ page }) => {
  await mockMemberApi(page, {
    'POST /v1/auth/refresh': noSession,
    'POST /v1/auth/password/login': () =>
      problem(423, 'locked', { until: new Date(Date.now() + 15 * 60_000).toISOString() }),
  });
  await page.goto('/');
  await fill(page, 'wrong');

  await expect(
    page.getByRole('heading', { level: 1, name: 'Let’s pause for 15 minutes' }),
  ).toBeFocused();
  await expect(page.getByTestId('locked.timer')).toHaveText(/^1[45]:\d\d$/);
  await expect(page.getByTestId('locked.timer')).toHaveAccessibleName(
    'Time until you can try again',
  );
  // P-1181 (P-1174 sweep, axe `aria-prohibited-attr`): the name sits on a timer, a role that
  // may be named, so screen readers read it.
  await expect(page.getByRole('timer', { name: 'Time until you can try again' })).toBeVisible();
  await expectNoAxeFindings(page, ['aria-prohibited-attr']);
  await expectNoAxeViolations(page);
  await page.getByTestId('locked.back').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
});

test('X1: the lock page offers the reset with the typed e-mail; the pause stays (P-1252)', async ({
  page,
}) => {
  const seen = await mockMemberApi(page, {
    'POST /v1/auth/refresh': noSession,
    'POST /v1/auth/password/login': () =>
      problem(423, 'locked', { until: new Date(Date.now() + 15 * 60_000).toISOString() }),
  });
  await page.goto('/');
  await fill(page, 'wrong');
  await expect(page.getByTestId('locked.resetNow')).toHaveText('You can reset your password now.');
  await expectNoAxeViolations(page);
  await page.getByRole('button', { name: 'Reset password' }).click();
  // R1, with the e-mail typed at L1; nothing was asked of the API on the way.
  await expect(page.getByRole('heading', { level: 1, name: 'Reset your password' })).toBeFocused();
  await expect(page.getByTestId('resetStart.email')).toHaveValue(EMAIL);
  expect(sent(seen, 'POST /v1/auth/password/login')).toHaveLength(1);
  expect(seen.filter(({ path }) => path.startsWith('/v1/auth/password/reset'))).toEqual([]);
});

test('a new device: L2 channel choice, L3 code with a wrong try, then signed in', async ({
  page,
}) => {
  const resendAt = new Date(Date.now() + 60_000).toISOString();
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  let tries = 0;
  const seen = await mockMemberApi(page, {
    'POST /v1/auth/refresh': noSession,
    'POST /v1/auth/password/login': () => ({
      json: {
        status: 'device_confirmation_required',
        pending_token: 'pending-1',
        pending_token_expires_at: expiresAt,
        channels: ['email', 'sms'],
      },
    }),
    'POST /v1/auth/device/start': () => ({
      status: 202,
      json: { destination_hint: '+234 ••• ••• 4521', resend_at: resendAt, expires_at: expiresAt },
    }),
    'POST /v1/auth/device/verify': () =>
      (tries += 1) === 1
        ? problem(422, 'code_wrong', { tries_left: 2 })
        : { json: { ...SIGNED_IN, new_device: true, account_status: 'onboarding' } },
  });
  await page.goto('/');
  await fill(page);

  // L2
  await expect(page.getByRole('heading', { level: 1, name: 'Confirm it’s you' })).toBeFocused();
  await expect(
    page.getByText('You’re signing in on a new device.', { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole('radio')).toHaveCount(2);
  await expect(page.getByRole('radio', { name: 'Email' })).toBeChecked();
  await expectNoAxeViolations(page);
  await page.getByRole('radio', { name: 'Text message' }).check();
  await page.getByTestId('confirmDevice.send').click();

  // L3
  await expect(page.getByRole('heading', { level: 1, name: 'Enter the code' })).toBeFocused();
  // L3 shows only once device/start has answered, so its request is recorded by now; read
  // straight after the click, it could still be on its way (run 48796598717, P-0333).
  expect(sent(seen, 'POST /v1/auth/device/start')[0]?.body).toEqual({
    pending_token: 'pending-1',
    channel: 'sms',
  });
  await expect(
    page.getByText('We texted a 6-digit code to +234 ••• ••• 4521. It expires in 10 minutes.'),
  ).toBeVisible();
  await expect(page.getByTestId('enterCode.code')).toHaveAttribute('autocomplete', 'one-time-code');
  await expect(page.getByTestId('enterCode.resendIn')).toContainText('Resend code in');
  await page.getByTestId('enterCode.verify').click();
  await expect(page.getByText('Enter all 6 digits to continue')).toBeVisible();
  expect(sent(seen, 'POST /v1/auth/device/verify')).toEqual([]);
  await expectNoAxeViolations(page);

  await page.getByTestId('enterCode.code').fill('111 111');
  await page.getByTestId('enterCode.verify').click();
  await expect(
    page.getByText('That code isn’t right. Check the latest text and try again. 2 tries left.'),
  ).toBeVisible();
  await page.getByTestId('enterCode.code').fill('123456');
  await page.getByTestId('enterCode.verify').click();

  await expect(page.getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible();
  // An account still in onboarding is told where to look (GAP-MOD03-83, provisional).
  await expect(page.getByText('Open the 1minitman app to see your account status.')).toBeVisible();
  expect(sent(seen, 'POST /v1/auth/device/verify').map(({ body }) => body)).toEqual([
    { pending_token: 'pending-1', code: '111111' },
    { pending_token: 'pending-1', code: '123456' },
  ]);
});

test('L3: "Use another way" and the back arrow return to L2', async ({ page }) => {
  const later = new Date(Date.now() + 10 * 60_000).toISOString();
  await mockMemberApi(page, {
    'POST /v1/auth/refresh': noSession,
    'POST /v1/auth/password/login': () => ({
      json: {
        status: 'device_confirmation_required',
        pending_token: 'pending-1',
        pending_token_expires_at: later,
        channels: ['email'],
      },
    }),
    'POST /v1/auth/device/start': () => ({
      status: 202,
      json: { destination_hint: 'm•••r@example.test', resend_at: later, expires_at: later },
    }),
  });
  await page.goto('/');
  await fill(page);
  await page.getByTestId('confirmDevice.send').click();
  await expect(page.getByText(/^We sent a 6-digit code to m•••r@example\.test\./)).toBeVisible();
  await page.getByTestId('enterCode.useAnother').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Confirm it’s you' })).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
});

test('boot with a session: refresh, then /v1/me with the new access token', async ({ page }) => {
  const seen = await mockMemberApi(page, {
    'POST /v1/auth/refresh': () => ({ json: { ...SIGNED_IN, status: undefined } }),
    'GET /v1/me': () => ({ json: ME }),
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible();
  expect(sent(seen, 'GET /v1/me')[0]?.headers.authorization).toBe('Bearer access-1');
});

test('sign-out with an expired access token refreshes, signs out, and stays out', async ({
  page,
}) => {
  // The stand-in API: one cookie session; `access-1` has expired by the time of sign-out.
  let refreshes = 0;
  let signedOut = false;
  const seen = await mockMemberApi(page, {
    'POST /v1/auth/refresh': () => {
      if (signedOut) return problem(401, 'unauthenticated');
      refreshes += 1;
      return { json: { ...SIGNED_IN, status: undefined, access_token: `access-${refreshes}` } };
    },
    'GET /v1/me': () => ({ json: ME }),
    'POST /v1/auth/logout': (request) => {
      if (request.headers().authorization !== 'Bearer access-2') {
        return problem(401, 'unauthenticated');
      }
      signedOut = true;
      return { status: 204 };
    },
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible();

  await page.getByTestId('home.signOut').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
  expect(sent(seen, 'POST /v1/auth/logout').map(({ headers }) => headers.authorization)).toEqual([
    'Bearer access-1',
    'Bearer access-2',
  ]);

  // The cookie is gone: a reload does not sign the member back in.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
});

test('a reused refresh token: L1 says why', async ({ page }) => {
  await mockMemberApi(page, {
    'POST /v1/auth/refresh': () => problem(401, 'token_reuse'),
  });
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText(
    'For your safety we signed you out on this device.',
  );
});

test('two tabs booting at once refresh one after the other (navigator.locks)', async ({
  context,
}) => {
  let inFlight = 0;
  let most = 0;
  const pages = await Promise.all([context.newPage(), context.newPage()]);
  for (const page of pages) {
    await answerHealth(page, HEALTH);
    await mockMemberApi(page, {
      'POST /v1/auth/refresh': async () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 400));
        inFlight -= 1;
        return { json: { ...SIGNED_IN, status: undefined } };
      },
      'GET /v1/me': () => ({ json: ME }),
    });
  }
  await Promise.all(pages.map((page) => page.goto('/')));
  for (const page of pages) {
    await expect(page.getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible();
  }
  expect(most).toBe(1);
});

test('offline: sign-in says so and sends nothing', async ({ page, context }) => {
  const seen = await mockMemberApi(page, { 'POST /v1/auth/refresh': noSession });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
  await context.setOffline(true);
  await fill(page);
  await expect(
    page.getByText("You're offline. Check your connection and try again."),
  ).toBeVisible();
  expect(sent(seen, 'POST /v1/auth/password/login')).toEqual([]);
  await context.setOffline(false);
});
