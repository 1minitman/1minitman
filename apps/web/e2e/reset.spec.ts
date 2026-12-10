import { expect, test, type Page } from '@playwright/test';
import { ME, mockMemberApi, noSession, problem, type Handler, type Seen } from './member-api';
import { answerHealth, expectNoAxeViolations, expectNoHorizontalScroll, HEALTH } from './support';

/**
 * MOD-03-WEB-01b: the password reset on the billing web app. R1, the code (L3's flow, no R2
 * board), R3 and R4, from the mobile boards (GAP-MOD03-84, GAP-MOD03-85).
 */

const EMAIL = 'member@example.test';
const NEW_PASSWORD = 'a brand new long passphrase';
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const CODE_SENT = () => ({
  status: 202,
  json: { resend_at: inMinutes(-1), expires_at: inMinutes(15) },
});
const RESET_TOKEN = {
  json: { reset_token: 'reset-token-1', reset_token_expires_at: inMinutes(10) },
};
const WEB_TOKEN = {
  json: {
    token_type: 'Bearer',
    access_token: 'access-after-reset',
    access_token_expires_at: inMinutes(15),
    refresh_token_expires_at: inMinutes(60 * 24 * 30),
  },
};
const CONFIG = {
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
    config: { 'auth.password_min_length': 8 },
    flags: {},
    locales: [{ code: 'en', native_name: 'English' }],
    countries: [],
    i18n: { en: 0, pcm: 0, fr: 0 },
    contacts: {},
  },
};

const sent = (seen: Seen[], route: string) =>
  seen.filter(({ method, path }) => `${method} ${path}` === route);

const open = async (page: Page, handlers: Record<string, Handler> = {}) => {
  const seen = await mockMemberApi(page, {
    'GET /v1/config': () => CONFIG,
    'POST /v1/auth/refresh': noSession,
    'POST /v1/auth/password/reset/start': CODE_SENT,
    'POST /v1/auth/password/reset/verify': () => RESET_TOKEN,
    'POST /v1/auth/password/reset/complete': () => WEB_TOKEN,
    'GET /v1/me': () => ({ json: ME }),
    ...handlers,
  });
  await page.goto('/');
  await page.getByTestId('signIn.email').fill(EMAIL);
  await page.getByTestId('signIn.forgot').click();
  return seen;
};
const sendCode = async (page: Page) => {
  await page.getByTestId('resetStart.send').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Enter the code' })).toBeFocused();
};
const enterCode = async (page: Page, code = '123456') => {
  await page.getByTestId('resetCode.code').fill(code);
  await page.getByTestId('resetCode.verify').click();
};
const choose = async (page: Page, password = NEW_PASSWORD, confirm = password) => {
  await page.getByTestId('newPassword.password').fill(password);
  await page.getByTestId('newPassword.confirm').fill(confirm);
  await page.getByTestId('newPassword.save').click();
};

test.beforeEach(async ({ page }) => {
  await answerHealth(page, HEALTH);
});

test('the whole reset: R1, the code, R3, R4, then home, in cookie mode', async ({ page }) => {
  const seen = await open(page);

  await expect(page.getByRole('heading', { level: 1, name: 'Reset your password' })).toBeFocused();
  await expect(page.getByText(/we’ll send a 6-digit code to reset your password/)).toBeVisible();
  await expect(page.getByTestId('resetStart.email')).toHaveValue(EMAIL);
  // R1's Google and Apple note waits for MOD-03-WEB-01c (GAP-MOD03-85).
  await expect(page.getByText(/Google|Apple/)).toHaveCount(0);
  await expectNoAxeViolations(page);
  await sendCode(page);
  await expect(
    page.getByText(`We sent a 6-digit code to ${EMAIL}.`, { exact: false }),
  ).toBeVisible();
  await expectNoAxeViolations(page);

  await enterCode(page);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Create a new password' }),
  ).toBeFocused();
  await expect(page.getByTestId('newPassword.rules')).toHaveText(
    'At least 8 charactersNot a common or leaked password',
  );
  // Left out (GAP-MOD03-85): the sign-out switch, the letters-and-numbers rule, the meter.
  await expect(page.getByText(/Sign me out|Letters and numbers/)).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await expectNoAxeViolations(page);

  await choose(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Password updated' })).toBeFocused();
  await expect(
    page.getByText(/signed in on this device and signed out everywhere else/),
  ).toBeVisible();
  await expect(page.getByTestId('passwordUpdated.confirmation')).toHaveText(
    'Confirmation sent to your email',
  );
  await expectNoAxeViolations(page);
  await page.getByTestId('passwordUpdated.continue').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible();

  expect(sent(seen, 'POST /v1/auth/password/reset/start')[0]?.body).toEqual({ email: EMAIL });
  expect(sent(seen, 'POST /v1/auth/password/reset/verify')[0]?.body).toEqual({
    email: EMAIL,
    code: '123456',
  });
  const [complete] = sent(seen, 'POST /v1/auth/password/reset/complete');
  expect(complete?.body).toEqual({ reset_token: 'reset-token-1', new_password: NEW_PASSWORD });
  expect(complete?.headers['x-client-mode']).toBe('web');
  expect(complete?.headers['x-csrf']).toBe('1');
  // The access token the reset answered is the one the next call carries.
  expect(sent(seen, 'GET /v1/me')[0]?.headers.authorization).toBe('Bearer access-after-reset');
});

test('L1·E offers "Reset password", which keeps the typed address', async ({ page }) => {
  await mockMemberApi(page, {
    'GET /v1/config': () => CONFIG,
    'POST /v1/auth/refresh': noSession,
    'POST /v1/auth/password/login': () => problem(401, 'invalid_credentials'),
  });
  await page.goto('/');
  await expect(page.getByTestId('signIn.resetPassword')).toHaveCount(0);
  await page.getByTestId('signIn.email').fill(EMAIL);
  await page.getByTestId('signIn.password').fill('wrong password');
  await page.getByTestId('signIn.submit').click();
  await page.getByTestId('signIn.resetPassword').click();
  await expect(page.getByTestId('resetStart.email')).toHaveValue(EMAIL);
  await page.getByTestId('resetStart.back').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
});

test('R1: an empty address is caught here; a refusal is said; a lock pauses', async ({ page }) => {
  let answer: Handler = () => problem(409, 'cooldown');
  const seen = await open(page, { 'POST /v1/auth/password/reset/start': (r) => answer(r) });
  await page.getByTestId('resetStart.email').fill('');
  await page.getByTestId('resetStart.send').click();
  await expect(page.getByTestId('resetStart.email')).toBeFocused();
  expect(sent(seen, 'POST /v1/auth/password/reset/start')).toHaveLength(0);

  await page.getByTestId('resetStart.email').fill(EMAIL);
  await page.getByTestId('resetStart.send').click();
  await expect(page.getByTestId('resetStart.message')).toContainText("We've just sent you a code");

  answer = () => problem(423, 'locked', { until: inMinutes(15) });
  await page.getByTestId('resetStart.send').click();
  await expect(
    page.getByRole('heading', { level: 1, name: /Let’s pause for 15 minutes/ }),
  ).toBeVisible();
});

test('the code: incomplete is caught here, a wrong code says so, resend sends again', async ({
  page,
}) => {
  const seen = await open(page, {
    'POST /v1/auth/password/reset/verify': () => problem(422, 'code_wrong'),
  });
  await sendCode(page);
  await enterCode(page, '123');
  await expect(page.getByText('Enter all 6 digits to continue')).toBeVisible();
  expect(sent(seen, 'POST /v1/auth/password/reset/verify')).toHaveLength(0);

  await enterCode(page);
  await expect(page.getByText("That code didn't work. Check it and try again.")).toBeVisible();
  await expect(page.getByTestId('resetCode.code')).toBeFocused();

  await page.getByTestId('resetCode.resend').click();
  await expect.poll(() => sent(seen, 'POST /v1/auth/password/reset/start').length).toBe(2);
});

test('an expired code goes back to R1 with the address and the reason', async ({ page }) => {
  await open(page, {
    'POST /v1/auth/password/reset/verify': () => problem(410, 'code_expired'),
  });
  await sendCode(page);
  await enterCode(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Reset your password' })).toBeVisible();
  await expect(page.getByTestId('resetStart.message')).toContainText('That code has expired');
  await expect(page.getByTestId('resetStart.email')).toHaveValue(EMAIL);
});

test('R3: short and mismatched passwords are caught here', async ({ page }) => {
  const seen = await open(page);
  await sendCode(page);
  await enterCode(page);
  await choose(page, 'short');
  await expect(page.getByText('New password needs at least 8 characters.')).toBeVisible();
  await expect(page.getByTestId('newPassword.password')).toBeFocused();
  await choose(page, NEW_PASSWORD, 'something else');
  await expect(page.getByText('The two passwords don’t match yet.')).toBeVisible();
  await expect(page.getByTestId('newPassword.confirm')).toBeFocused();
  expect(sent(seen, 'POST /v1/auth/password/reset/complete')).toHaveLength(0);
});

test('R3: a breached password is refused by the API and the token stays usable', async ({
  page,
}) => {
  let tries = 0;
  const seen = await open(page, {
    'POST /v1/auth/password/reset/complete': () =>
      ++tries === 1
        ? problem(422, 'validation', {
            errors: [{ path: 'new_password', code: 'breached', message: 'Breached' }],
          })
        : WEB_TOKEN,
  });
  await sendCode(page);
  await enterCode(page);
  await choose(page, 'password1234');
  await expect(page.getByText(/appeared in a data breach/)).toBeVisible();
  await expect(page.getByTestId('newPassword.password')).toBeFocused();
  await choose(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Password updated' })).toBeVisible();
  const bodies = sent(seen, 'POST /v1/auth/password/reset/complete').map(({ body }) => body);
  expect(bodies.map((body) => (body as { reset_token: string }).reset_token)).toEqual([
    'reset-token-1',
    'reset-token-1',
  ]);
});

test('R3: a spent or expired reset token starts again at R1', async ({ page }) => {
  await open(page, {
    'POST /v1/auth/password/reset/complete': () => problem(401, 'unauthenticated'),
  });
  await sendCode(page);
  await enterCode(page);
  await choose(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Reset your password' })).toBeVisible();
  await expect(page.getByTestId('resetStart.message')).toContainText('That code has expired');
});

test('no length rule is shown when the config gives none', async ({ page }) => {
  await open(page, { 'GET /v1/config': () => ({ status: 503, json: {} }) });
  await sendCode(page);
  await enterCode(page);
  await expect(page.getByTestId('newPassword.rules')).toHaveText('Not a common or leaked password');
});
