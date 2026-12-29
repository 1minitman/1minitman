import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, ruleFindings, violations } from './support/axe';
import {
  CODES,
  GOOD_CODE,
  GOOD_PASSWORD,
  addPasskeyDevice,
  cancelPasskeyPrompts,
  fakeConsoleApi,
  forwardClock,
  passkeyFactor,
  problem,
  totpFactor,
  type FakeState,
} from './support/console-api';
import { fontsReady } from './support/fonts';

/** A sign-in pause of one minute on the API's clock, from the moment the API answers. */
const PAUSE_MS = 60_000;
const lockEnds = (state: FakeState) =>
  new Date(Date.now() + state.clockAhead + PAUSE_MS).toISOString();
import { ALL_VIEW_PERMISSIONS, mockSystem } from './support/shell';

// Admin spec A02 (MOD-01-ADM-01): sign-in, the second step, invite and setup, "Your security"
// and the signed-out page. `/admin/v1` is answered by `support/console-api.ts`.
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  theme?: 'light' | 'dark',
) => {
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL_VIEW_PERMISSIONS, ...initial });
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const fillSignIn = async (page: Page, password = GOOD_PASSWORD) => {
  await page.getByTestId('sign-in.email').fill('ada@console.test');
  await page.getByTestId('sign-in.password').fill(password);
  await page.getByTestId('sign-in.submit').click();
};

test.describe('session guard', () => {
  test('a signed-out visit goes to sign-in and comes back after both steps', async ({ page }) => {
    await open(page, '/safety/cases?status=open', { session: 'none', factors: [totpFactor()] });
    await expect(page).toHaveURL(/\/sign-in\?next=%2Fsafety%2Fcases%3Fstatus%3Dopen$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Sign in' })).toBeFocused();
    await expect(page).toHaveTitle('[STAGING] Sign in · 1minitman admin');
    // No shell before sign-in.
    await expect(page.getByTestId('shell.environment.badge')).toHaveCount(1);
    await expect(page.getByRole('navigation')).toHaveCount(0);

    await fillSignIn(page);
    await expect(page).toHaveURL(/\/sign-in\/mfa$/);
    await expect(page.getByText('ada@console.test')).toBeVisible();
    await page.getByTestId('mfa.code').fill(GOOD_CODE);
    await page.getByTestId('mfa.confirm').click();

    await expect(page).toHaveURL(/\/safety\/cases\?status=open$/);
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  });

  test('a session that ended for good goes to the signed-out page with the reason', async ({
    page,
  }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ALL_VIEW_PERMISSIONS });
    console.answer('GET /admin/v1/me', () => problem(401, 'session_expired', { cause: 'expired' }));
    await page.goto('/overview');
    await expect(page).toHaveURL(/\/signed-out\?reason=session-ended$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your session ended');
    await page.getByTestId('signed-out.sign-in').click();
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  test('a required password change holds the console until it is set', async ({ page }) => {
    await open(page, '/overview', { passwordChangeRequired: true });
    await expect(page).toHaveURL(/\/enrol\/password$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Set a new password');
    await page.getByTestId('password.new').fill(GOOD_PASSWORD);
    await page.getByTestId('password.submit').click();
    await expect(page).toHaveURL(/\/overview$/);
  });

  test('when the API cannot be reached the shell says so and Retry loads the page', async ({
    page,
  }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ALL_VIEW_PERMISSIONS });
    console.answer('GET /admin/v1/me', () => problem(503, 'dependency_unavailable'));
    await page.goto('/overview');
    await expect(page.getByText("This page didn't load")).toBeVisible();
    console.answer('GET /admin/v1/me', () => problem(401, 'unauthenticated'));
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page).toHaveURL(/\/sign-in\?next=%2Foverview$/);
  });
});

test.describe('sign-in', () => {
  test('empty fields are named and nothing is sent', async ({ page }) => {
    const console = await open(page, '/sign-in', { session: 'none' });
    await page.getByTestId('sign-in.submit').click();
    await expect(page.getByText('Enter Email.')).toBeVisible();
    await expect(page.getByText('Enter Password.')).toBeVisible();
    await expect(page.getByTestId('sign-in.email')).toBeFocused();
    await expect(page.getByTestId('sign-in.email')).toHaveAttribute('aria-invalid', 'true');
    expect(console.sent('POST /admin/v1/auth/password')).toEqual([]);
  });

  test('a wrong password says so, clears the password and keeps the e-mail', async ({ page }) => {
    const console = await open(page, '/sign-in', { session: 'none' });
    await fillSignIn(page, 'not the password');
    await expect(page.getByRole('alert')).toContainText('Email or password is wrong.');
    await expect(page.getByTestId('sign-in.password')).toHaveValue('');
    await expect(page.getByTestId('sign-in.email')).toHaveValue('ada@console.test');
    expect(console.sent('POST /admin/v1/auth/password')).toEqual([
      { email: 'ada@console.test', password: 'not the password' },
    ]);
  });

  test('the password can be shown and hidden', async ({ page }) => {
    await open(page, '/sign-in', { session: 'none' });
    const password = page.getByTestId('sign-in.password');
    await password.fill('secret words');
    await expect(password).toHaveAttribute('type', 'password');
    await page.getByRole('button', { name: 'Show password' }).click();
    await expect(password).toHaveAttribute('type', 'text');
    await page.getByRole('button', { name: 'Hide password' }).click();
    await expect(password).toHaveAttribute('type', 'password');
  });

  test('a pause shows when it ends and holds the form until then', async ({ page }) => {
    const console = await open(page, '/sign-in', { session: 'none' });
    const until = new Date(Date.now() + 30 * 60_000).toISOString();
    console.answer('POST /admin/v1/auth/password', () => problem(423, 'locked', { until }));
    await fillSignIn(page);
    await expect(page.getByRole('alert')).toContainText(
      /Too many tries\. Try again at \d\d:\d\d\./,
    );
    await expect(page.getByTestId('sign-in.submit')).toBeDisabled();
    await expect(page.getByTestId('sign-in.email')).toHaveAttribute('readonly', '');
    await expect(page.getByText(/Fields are paused until \d\d:\d\d\./)).toBeVisible();
  });

  test('the form comes back when the pause ends', async ({ page }) => {
    // The page's clock, not the wall clock: the pause lasts until the clock is moved past it.
    await page.clock.install();
    const console = await open(page, '/sign-in', { session: 'none' });
    console.answer('POST /admin/v1/auth/password', (_body, state) =>
      problem(423, 'locked', { until: lockEnds(state) }),
    );
    await fillSignIn(page);
    // The pause landed (not only the request still out), then holds half-way through.
    await expect(page.getByText(/Fields are paused until \d\d:\d\d\./)).toBeVisible();
    await expect(page.getByTestId('sign-in.submit')).toBeDisabled();
    // Half-way through, the pause still holds (not only while the request was out).
    await forwardClock(page, PAUSE_MS / 2);
    await expect(page.getByTestId('sign-in.submit')).toBeDisabled();
    await forwardClock(page, PAUSE_MS / 2 + 1_000);
    await expect(page.getByTestId('sign-in.submit')).toBeEnabled();
  });

  for (const [name, answer, title] of [
    [
      'an invited admin',
      problem(403, 'mfa_enrolment_required', { cause: 'invited' }),
      'Finish setting up your account from your invite email.',
    ],
    [
      'an admin with no factor',
      problem(403, 'mfa_enrolment_required', { cause: 'no_factor' }),
      'A second factor is required.',
    ],
    ['an admin whose access is off', problem(403, 'suspended'), 'Your access is off.'],
    [
      'a network that is not allowed',
      problem(403, 'ip_not_allowed'),
      "This network isn't allowed for the admin console.",
    ],
    [
      'too many requests',
      problem(429, 'rate_limited', { retry_after_seconds: 3 }),
      "Sign-in didn't work.",
    ],
  ] as const) {
    test(`${name} is told what to do`, async ({ page }) => {
      const console = await open(page, '/sign-in', { session: 'none' });
      console.answer('POST /admin/v1/auth/password', () => answer);
      await fillSignIn(page);
      await expect(page.getByText(title)).toBeVisible();
      await expect(page).toHaveURL(/\/sign-in$/);
    });
  }

  test('offline: the form says so and cannot be sent', async ({ page, context }) => {
    await open(page, '/sign-in', { session: 'none' });
    await context.setOffline(true);
    await expect(page.getByText("You're offline.")).toBeVisible();
    await expect(page.getByTestId('sign-in.submit')).toBeDisabled();
    await context.setOffline(false);
    await expect(page.getByTestId('sign-in.submit')).toBeEnabled();
  });

  test('P-0830: a stray URL parameter beside next changes nothing; it still comes back there', async ({
    page,
  }) => {
    await open(page, '/sign-in?next=%2Fsafety%2Fcases&junk=zz9&expired=zz9', {
      session: 'none',
      factors: [totpFactor()],
    });
    await fillSignIn(page);
    await page.getByTestId('mfa.code').fill(GOOD_CODE);
    await page.getByTestId('mfa.confirm').click();
    await expect(page).toHaveURL(/localhost:\d+\/safety\/cases$/);
  });

  test('a return address on another site is ignored', async ({ page }) => {
    await open(page, '/sign-in?next=//evil.example/x', {
      session: 'none',
      factors: [totpFactor()],
    });
    await fillSignIn(page);
    await page.getByTestId('mfa.code').fill(GOOD_CODE);
    await page.getByTestId('mfa.confirm').click();
    await expect(page).toHaveURL(/localhost:\d+\/overview$/);
  });
});

test.describe('second step', () => {
  const toSecondStep = async (page: Page, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
    const console = await open(page, '/sign-in', { session: 'none', ...initial });
    await fillSignIn(page);
    await expect(page).toHaveURL(/\/sign-in\/mfa$/);
    return console;
  };

  test('opened directly, it starts sign-in again', async ({ page }) => {
    await open(page, '/sign-in/mfa', { session: 'none' });
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  test('the factor used most recently is offered first', async ({ page }) => {
    await toSecondStep(page, { factors: [passkeyFactor(), totpFactor()] });
    await expect(page.getByTestId('mfa.passkey')).toBeVisible();
    await page.getByTestId('mfa.use-app').click();
    await expect(page.getByTestId('mfa.code')).toBeVisible();
    await expect(page.getByTestId('mfa.code')).toHaveAttribute('autocomplete', 'one-time-code');
    await expect(page.getByTestId('mfa.code')).toHaveAttribute('inputmode', 'numeric');
    await page.getByTestId('mfa.use-passkey').click();
    await expect(page.getByTestId('mfa.passkey')).toBeVisible();
  });

  test('a wrong code is refused and a malformed one is never sent', async ({ page }) => {
    const console = await toSecondStep(page, { factors: [totpFactor()] });
    await page.getByTestId('mfa.code').fill('12');
    await page.getByTestId('mfa.confirm').click();
    await expect(page.getByText("Check 6-digit code: it isn't in the right format.")).toBeVisible();
    // P-1080 (TRX-856): the refused send moves focus to the field, which carries the message.
    await expect(page.getByTestId('mfa.code')).toBeFocused();
    expect(console.sent('POST /admin/v1/auth/mfa/totp')).toEqual([]);

    await page.getByTestId('mfa.code').fill('000000');
    await page.getByTestId('mfa.confirm').click();
    await expect(page.getByRole('alert')).toContainText("That code didn't work.");
    await expect(page.getByTestId('mfa.code')).toHaveValue('');
    await expect(page).toHaveURL(/\/sign-in\/mfa$/);
  });

  test('a cancelled passkey prompt offers the authenticator app', async ({ page }) => {
    await cancelPasskeyPrompts(page);
    await toSecondStep(page, { factors: [passkeyFactor(), totpFactor()] });
    await page.getByTestId('mfa.passkey').click();
    await expect(page.getByRole('alert')).toContainText('Passkey cancelled.');
    await expect(page.getByRole('alert')).toContainText('Try again or use your authenticator app.');
    await page.getByTestId('mfa.use-app').click();
    await page.getByTestId('mfa.code').fill(GOOD_CODE);
    await page.getByTestId('mfa.confirm').click();
    await expect(page).toHaveURL(/\/overview$/);
  });

  test('a passkey the API refuses says to use another method', async ({ page }) => {
    await addPasskeyDevice(page);
    const console = await toSecondStep(page, { factors: [passkeyFactor()] });
    // The device has no credential for this site, so the prompt itself fails here; the
    // refusal of a copied passkey is the API's, answered below.
    console.answer('POST /admin/v1/auth/mfa/webauthn/options', () => problem(401, 'code_wrong'));
    await page.getByTestId('mfa.passkey').click();
    await expect(page.getByRole('alert')).toContainText("This passkey can't be used.");
  });

  test('a second step that ran out of time starts again and says why', async ({ page }) => {
    const console = await toSecondStep(page, { factors: [totpFactor()] });
    console.answer('POST /admin/v1/auth/mfa/totp', () => problem(401, 'unauthenticated'));
    await page.getByTestId('mfa.code').fill(GOOD_CODE);
    await page.getByTestId('mfa.confirm').click();
    await expect(page).toHaveURL(/\/sign-in\?expired=true$/);
    await expect(page.getByText('Sign-in took too long.')).toBeVisible();
  });

  test('"Not you?" goes back to the first step', async ({ page }) => {
    await toSecondStep(page, { factors: [totpFactor()] });
    await page.getByTestId('mfa.not-you').click();
    await expect(page).toHaveURL(/\/sign-in$/);
    await page.goto('/sign-in/mfa');
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  test('a recovery code signs in, then a new factor and new codes are required', async ({
    page,
  }) => {
    const console = await toSecondStep(page, { factors: [totpFactor()] });
    await page.getByTestId('mfa.use-recovery').click();
    await page.getByTestId('mfa.recovery.code').fill(CODES[0]!);
    await page.getByTestId('mfa.recovery.submit').click();

    await expect(page).toHaveURL(/\/enrol\/mfa$/);
    await expect(page.getByText('You signed in with a recovery code.')).toBeVisible();
    // The console is held until the factor is added.
    await page.goto('/overview');
    await expect(page).toHaveURL(/\/enrol\/mfa$/);

    await page.getByTestId('factor.app.label').fill('New phone');
    await page.getByTestId('factor.app.start').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Set up your authenticator app',
    );
    await expect(page.getByTestId('factor.qr')).toBeVisible();
    await page.getByTestId('factor.code').fill(GOOD_CODE);
    await page.getByTestId('factor.confirm').click();

    await expect(page).toHaveURL(/\/enrol\/recovery-codes$/);
    await expect(page.getByTestId('recovery.codes').getByRole('listitem')).toHaveCount(10);
    expect(console.sent('POST /admin/v1/me/mfa/totp/start')).toEqual([{ label: 'New phone' }]);
  });

  test('with no passkey or app usable here, the recovery code is the first thing offered', async ({
    page,
  }) => {
    await toSecondStep(page, { factors: [passkeyFactor()], passkeysEnabled: false });
    await expect(page.getByTestId('mfa.recovery.code')).toBeVisible();
    await expect(page.getByTestId('mfa.passkey')).toHaveCount(0);
    await expect(page.getByTestId('mfa.recovery.back')).toHaveCount(0);
  });

  test('with no method usable at all, the page says so instead of offering a dead button', async ({
    page,
  }) => {
    await toSecondStep(page, { factors: [passkeyFactor()], passkeysEnabled: false, codesLeft: 0 });
    await expect(page.getByText('A second factor is required.')).toBeVisible();
    await expect(page.getByRole('button')).toHaveCount(0);
  });

  test('a pause on the second step lifts by itself', async ({ page }) => {
    await page.clock.install();
    const console = await toSecondStep(page, { factors: [totpFactor()] });
    console.answer('POST /admin/v1/auth/mfa/totp', (_body, state) =>
      problem(423, 'locked', { until: lockEnds(state) }),
    );
    await page.getByTestId('mfa.code').fill(GOOD_CODE);
    await page.getByTestId('mfa.confirm').click();
    await expect(page.getByText(/Too many tries\. Try again at \d\d:\d\d\./)).toBeVisible();
    await expect(page.getByTestId('mfa.confirm')).toBeDisabled();
    // Half-way through, the pause still holds (not only while the request was out).
    await forwardClock(page, PAUSE_MS / 2);
    await expect(page.getByTestId('mfa.confirm')).toBeDisabled();
    await forwardClock(page, PAUSE_MS / 2 + 1_000);
    await expect(page.getByTestId('mfa.confirm')).toBeEnabled();
  });

  test('recovery codes made for one session are not shown to the next one in the tab', async ({
    page,
  }) => {
    const console = await open(page, '/enrol/mfa', {
      session: 'enrolment',
      factors: [],
      codesLeft: 0,
    });
    const go = (path: string) =>
      page.evaluate((to) => {
        window.history.pushState(null, '', to);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, path);
    await page.getByTestId('factor.app.label').fill('Phone');
    await page.getByTestId('factor.app.start').click();
    await page.getByTestId('factor.code').fill(GOOD_CODE);
    await page.getByTestId('factor.confirm').click();
    await expect(page.getByTestId('recovery.codes')).toBeVisible();

    // Leave without finishing and sign out. No reload: the tab's memory is what is tested.
    await go('/account/security');
    await page.getByTestId('security.sign-out').click();
    await expect(page).toHaveURL(/\/signed-out/);

    // The next session in this tab asks for the codes page. Sign-out reads the session once
    // more, and that read answers 401: let it land before the next session starts, or the app
    // may take the late 401 for the new session's and go to sign-in.
    await console.settled();
    console.state.session = 'signed_in';
    await go('/enrol/recovery-codes');
    await expect(page).toHaveURL(/\/account\/security$/);
    await expect(page.getByTestId('recovery.codes')).toHaveCount(0);
  });

  test('no recovery link when the account has no codes left', async ({ page }) => {
    await toSecondStep(page, { factors: [totpFactor()], codesLeft: 0 });
    await expect(page.getByTestId('mfa.use-recovery')).toHaveCount(0);
  });
});

test.describe('invite and setup', () => {
  test('an invite is set up end to end with a passkey, then signs in with it', async ({ page }) => {
    await addPasskeyDevice(page);
    const console = await open(page, '/invite/good-token', { session: 'none' });

    // Password.
    await expect(page).toHaveURL(/\/enrol\/password$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Set your password');
    await expect(page.getByText('Welcome, Ada.')).toBeVisible();
    await expect(page.getByRole('list', { name: 'Setup progress' })).toContainText('Password');
    const submit = page.getByTestId('password.submit');
    await expect(submit).toBeDisabled();
    await expect(page.getByText('Continue turns on when the rules above are met.')).toBeVisible();

    const rules = page.getByTestId('password.rules').getByRole('listitem');
    await page.getByTestId('password.new').fill('ada 1minit');
    await expect(rules.nth(0)).toHaveAttribute('data-state', 'not_met');
    await expect(rules.nth(1)).toHaveAttribute('data-state', 'not_met');
    await expect(rules.nth(2)).toHaveAttribute('data-state', 'not_met');
    await expect(submit).toBeDisabled();

    await page.getByTestId('password.new').fill('breached passphrase 1');
    await expect(rules.nth(0)).toHaveAttribute('data-state', 'met');
    await submit.click();
    await expect(
      page.getByText('This password has appeared in a data breach. Choose a different one.'),
    ).toBeVisible();
    await expect(rules.nth(3)).toHaveAttribute('data-state', 'not_met');

    await page.getByTestId('password.new').fill(GOOD_PASSWORD);
    await expect(page.getByTestId('password.strength')).toContainText('Strong');
    await submit.click();

    // Second factor: a passkey, made by the browser's own prompt.
    await expect(page).toHaveURL(/\/enrol\/mfa$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Add a second factor');
    await page.getByTestId('factor.passkey.create').click();
    await expect(page.getByText('Enter Label.')).toBeVisible();
    await page.getByTestId('factor.passkey.label').fill('Laptop');
    await page.getByTestId('factor.passkey.create').click();

    // Recovery codes.
    await expect(page).toHaveURL(/\/enrol\/recovery-codes$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Save your recovery codes');
    await expect(page.getByTestId('recovery.codes').getByRole('listitem')).toHaveCount(10);
    const finish = page.getByTestId('enrol.codes.finish');
    await expect(finish).toBeDisabled();
    const download = page.waitForEvent('download');
    await page.getByTestId('recovery.download').click();
    expect((await download).suggestedFilename()).toBe('1minitman-admin-recovery-codes.txt');
    await page.getByTestId('enrol.codes.saved').check();
    await finish.click();

    // Done.
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You're set up");
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    await page.getByTestId('enrol.open-console').click();
    await expect(page).toHaveURL(/\/overview$/);

    expect(console.sent('POST /admin/v1/me/mfa/webauthn/register/options')).toEqual([
      { label: 'Laptop' },
    ]);
    const attestation = console.sent('POST /admin/v1/me/mfa/webauthn/register/verify')[0];
    expect(attestation).toMatchObject({ type: 'public-key', response: {} });

    // Sign out from "Your security", then back in with the passkey just made.
    await page.getByTestId('shell.user.open').click();
    await page.getByTestId('shell.user.security').click();
    await page.getByTestId('security.sign-out').click();
    await expect(page).toHaveURL(/\/signed-out\?reason=signed-out$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You're signed out");
    await page.getByTestId('signed-out.sign-in').click();
    await fillSignIn(page);
    await page.getByTestId('mfa.passkey').click();
    await expect(page).toHaveURL(/\/overview$/);
    expect(console.sent('POST /admin/v1/auth/mfa/webauthn/verify')[0]).toMatchObject({
      type: 'public-key',
    });
  });

  test('an invite link is spent once: Back does not open it again', async ({ page }) => {
    const console = await open(page, '/invite/good-token', { session: 'none' });
    await expect(page).toHaveURL(/\/enrol\/password$/);
    expect(console.sent('POST /admin/v1/invites/{token}/accept')).toHaveLength(1);
    await page.goBack();
    expect(console.sent('POST /admin/v1/invites/{token}/accept')).toHaveLength(1);
  });

  test('a used, wrong or expired invite says so', async ({ page }) => {
    await open(page, '/invite/some-old-token', { session: 'none' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('This invite has expired.');
    await page.getByRole('link', { name: 'Back to sign in' }).click();
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  test('the setup key can be shown, and a wrong code keeps the admin on the step', async ({
    page,
  }) => {
    await open(page, '/enrol/mfa', { session: 'enrolment', factors: [], codesLeft: 0 });
    // P-1080 (TRX-856): a send with no name moves focus to the name field.
    await page.getByTestId('factor.app.start').click();
    await expect(page.getByTestId('factor.app.label')).toBeFocused();
    await expect(page.getByTestId('factor.app.label')).toHaveAttribute('aria-invalid', 'true');
    await page.getByTestId('factor.app.label').fill('Phone');
    await page.getByTestId('factor.app.start').click();
    await expect(page.getByTestId('factor.secret')).toHaveCount(0);
    await page.getByTestId('factor.secret.toggle').click();
    await expect(page.getByTestId('factor.secret')).toHaveText('JBSWY3DPEHPK3PXP');
    await page.getByTestId('factor.code').fill('999999');
    await page.getByTestId('factor.confirm').click();
    await expect(page.getByText("That code didn't work.")).toBeVisible();
    await expect(page.getByTestId('factor.code')).toBeFocused();
    await expect(page).toHaveURL(/\/enrol\/mfa$/);
  });

  test('where passkeys are not set up, only the authenticator app is offered', async ({ page }) => {
    await open(page, '/enrol/mfa', {
      session: 'enrolment',
      factors: [],
      codesLeft: 0,
      passkeysEnabled: false,
    });
    await expect(page.getByTestId('factor.passkey.unavailable')).toBeVisible();
    await expect(page.getByTestId('factor.passkey.create')).toHaveCount(0);
  });

  test('the codes page without codes in memory goes to "Your security"', async ({ page }) => {
    await open(page, '/enrol/recovery-codes');
    await expect(page).toHaveURL(/\/account\/security$/);
  });

  test('the setup pages need a session', async ({ page }) => {
    await open(page, '/enrol/password', { session: 'none' });
    await expect(page).toHaveURL(/\/sign-in$/);
  });
});

test.describe('your security', () => {
  test('lists the sign-in methods and removes one after a confirmation', async ({ page }) => {
    const console = await open(page, '/account/security');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your security');
    const factors = page.getByTestId('security.factor');
    await expect(factors).toHaveCount(2);
    await expect(factors.nth(0)).toContainText('Work phone');
    await expect(factors.nth(0)).toContainText('Authenticator app');
    await expect(factors.nth(0)).toContainText('Added 5 Jan 2026 · last used 1 Feb 2026');
    await expect(factors.nth(1)).toContainText('Added 6 Jan 2026 · not used yet');

    await page.getByRole('button', { name: 'Remove Laptop' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Remove Laptop?');
    await dialog.getByRole('button', { name: 'Remove Laptop' }).click();

    await expect(page.getByText('Sign-in method removed.')).toBeVisible();
    await expect(factors).toHaveCount(1);
    // The last method cannot be removed, and the page says why.
    await expect(page.getByTestId('security.factor.remove')).toBeDisabled();
    await expect(page.getByText('Add another method first', { exact: true })).toBeVisible();
    expect(console.state.calls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
  });

  test('adds an authenticator app from the dialog', async ({ page }) => {
    await open(page, '/account/security', { factors: [passkeyFactor()] });
    await page.getByTestId('security.add').click();
    const dialog = page.getByTestId('security.add.dialog');
    await dialog.getByTestId('factor.app.label').fill('New phone');
    await dialog.getByTestId('factor.app.start').click();
    await dialog.getByTestId('factor.code').fill(GOOD_CODE);
    await dialog.getByTestId('factor.confirm').click();
    await expect(page.getByText('Sign-in method added.')).toBeVisible();
    await expect(page.getByTestId('security.factor')).toHaveCount(2);
  });

  test('warns when few codes are left and shows a new set once', async ({ page }) => {
    await open(page, '/account/security', { codesLeft: 2 });
    await expect(page.getByTestId('security.codes')).toContainText('2 of 10 left');
    await expect(page.getByText('Only 2 codes left. Make a new set.')).toBeVisible();

    await page.getByTestId('security.codes.make').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Make new codes' }).click();
    const dialog = page.getByTestId('security.codes.dialog');
    await expect(dialog.getByTestId('recovery.codes').getByRole('listitem')).toHaveCount(10);
    await page.getByTestId('security.codes.done').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('security.codes')).toContainText('10 of 10 left');
    await expect(page.getByText('Only 2 codes left. Make a new set.')).toHaveCount(0);
  });

  test('changes the password', async ({ page }) => {
    const console = await open(page, '/account/security');
    await page.getByTestId('security.password.change').click();
    const dialog = page.getByTestId('security.password.dialog');
    await dialog.getByTestId('password.new').fill(GOOD_PASSWORD);
    await dialog.getByTestId('password.submit').click();
    await expect(page.getByText('Password changed.')).toBeVisible();
    expect(console.sent('POST /admin/v1/me/password')).toEqual([{ password: GOOD_PASSWORD }]);
  });

  // Admin spec A03 on "Your security": an old sign-in opens "Confirm it's you"; the action is
  // then sent again with the same key and runs once.
  for (const [name, operation, needed, act, done] of [
    [
      'removing a method',
      'DELETE /admin/v1/me/mfa/{factor_id}',
      'Needed to remove a sign-in method.',
      async (page: Page) => {
        await page.getByRole('button', { name: 'Remove Laptop' }).click();
        await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Laptop' }).click();
      },
      async (page: Page) => {
        await expect(page.getByText('Sign-in method removed.')).toBeVisible();
        await expect(page.getByTestId('security.factor')).toHaveCount(1);
      },
    ],
    [
      'making new codes',
      'POST /admin/v1/me/recovery-codes/regenerate',
      'Needed to make new recovery codes.',
      async (page: Page) => {
        await page.getByTestId('security.codes.make').click();
        await page.getByRole('alertdialog').getByRole('button', { name: 'Make new codes' }).click();
      },
      async (page: Page) => {
        await expect(page.getByTestId('security.codes.dialog').getByRole('listitem')).toHaveCount(
          10,
        );
      },
    ],
    [
      'changing the password',
      'POST /admin/v1/me/password',
      'Needed to change your password.',
      async (page: Page) => {
        await page.getByTestId('security.password.change').click();
        await page.getByTestId('password.new').fill(GOOD_PASSWORD);
        await page.getByTestId('password.submit').click();
      },
      async (page: Page) => {
        await expect(page.getByText('Password changed.')).toBeVisible();
      },
    ],
    [
      'adding a method',
      'POST /admin/v1/me/mfa/totp/start',
      'Needed to add a sign-in method.',
      async (page: Page) => {
        await page.getByTestId('security.add').click();
        await page.getByTestId('factor.app.label').fill('Phone');
        await page.getByTestId('factor.app.start').click();
      },
      async (page: Page) => {
        await expect(
          page.getByTestId('security.add.dialog').getByTestId('factor.code'),
        ).toBeVisible();
      },
    ],
  ] as const) {
    test(`${name} with an old sign-in asks to confirm it's you, then runs once`, async ({
      page,
    }) => {
      const console = await open(page, '/account/security', { recentlyVerified: false });
      await act(page);
      const stepUp = page.getByTestId('step-up');
      await expect(stepUp).toContainText("Confirm it's you");
      await expect(stepUp).toContainText(needed);
      // A password is never asked for here, and nothing says to sign in again.
      await expect(stepUp.getByLabel(/password/i)).toHaveCount(0);
      await expect(page.getByText('Sign in again to do this')).toHaveCount(0);

      await page.getByTestId('step-up.code').fill(GOOD_CODE);
      await page.getByTestId('step-up.confirm').click();
      await expect(stepUp).toHaveCount(0);
      await done(page);
      // Refused once, sent again once: two requests, one key.
      const keys = console.keys(operation);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toMatch(UUID_V4);
      expect(keys[1]).toBe(keys[0]);
    });
  }

  test("closing Confirm it's you returns to the dialog that asked, and nothing is done", async ({
    page,
  }) => {
    const console = await open(page, '/account/security', { recentlyVerified: false });
    const operation = 'DELETE /admin/v1/me/mfa/{factor_id}';
    await page.getByRole('button', { name: 'Remove Laptop' }).click();
    const asked = page.getByRole('alertdialog');
    await asked.getByRole('button', { name: 'Remove Laptop' }).click();
    await expect(page.getByTestId('step-up')).toBeVisible();
    await page.getByTestId('step-up.cancel').click();
    await expect(page.getByTestId('step-up')).toHaveCount(0);
    await expect(asked).toContainText('Remove Laptop?');
    await expect(page.getByTestId('security.factor')).toHaveCount(2);
    await expect(page.getByText("That didn't work.")).toHaveCount(0);

    // The same action again asks again, and then runs with the key it began with.
    await asked.getByRole('button', { name: 'Remove Laptop' }).click();
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByText('Sign-in method removed.')).toBeVisible();
    expect(new Set(console.keys(operation)).size).toBe(1);
    expect(console.keys(operation)).toHaveLength(3);
  });

  test('on a phone the Preferences page links to it', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await open(page, '/account/preferences');
    await page.getByTestId('preferences.security').click();
    await expect(page).toHaveURL(/\/account\/security$/);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  test('the user menu links to it, and it is reachable by keyboard', async ({ page }) => {
    await open(page, '/overview');
    await page.getByTestId('shell.user.open').focus();
    await page.keyboard.press('Enter');
    const link = page.getByRole('link', { name: 'Your security' });
    await link.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/account\/security$/);
  });
});

test.describe('P-1021: own-account refusals', () => {
  test('P-1021: C4 the break-glass account is told it uses its hardware key only', async ({
    page,
  }) => {
    const console = await open(page, '/account/security', { factors: [passkeyFactor()] });
    console.answer('POST /admin/v1/me/mfa/totp/start', () =>
      problem(409, 'illegal_state', { cause: 'break_glass' }),
    );
    await page.getByTestId('security.add').click();
    const dialog = page.getByTestId('security.add.dialog');
    await dialog.getByTestId('factor.app.label').fill('New phone');
    await dialog.getByTestId('factor.app.start').click();
    await expect(dialog).toContainText(
      'The break-glass account signs in with its hardware key only. It can’t add an authenticator app.',
    );
    await expect(dialog.getByTestId('factor.code')).toHaveCount(0);
  });

  for (const [status, reason] of [
    [404, 'not_found'],
    [409, 'illegal_state'],
  ] as const) {
    test(`P-1021: C4 a setup gone or confirmed (${status}) goes back to the start and says so`, async ({
      page,
    }) => {
      const console = await open(page, '/account/security', { factors: [passkeyFactor()] });
      console.answer('POST /admin/v1/me/mfa/totp/confirm', () => problem(status, reason));
      await page.getByTestId('security.add').click();
      const dialog = page.getByTestId('security.add.dialog');
      await dialog.getByTestId('factor.app.label').fill('New phone');
      await dialog.getByTestId('factor.app.start').click();
      await dialog.getByTestId('factor.code').fill(GOOD_CODE);
      await dialog.getByTestId('factor.confirm').click();
      await expect(dialog).toContainText('This setup can’t be finished');
      await expect(dialog).toContainText('It has ended or was already confirmed.');
      await expect(dialog.getByTestId('factor.code')).toHaveCount(0);
      await expect(dialog.getByTestId('factor.app.start')).toBeVisible();
    });
  }

  test('P-1021: C5 a method already removed (404) reads "me" again, so it leaves the list', async ({
    page,
  }) => {
    const console = await open(page, '/account/security');
    console.answer('DELETE /admin/v1/me/mfa/{factor_id}', (_body, state) => {
      // Removed elsewhere meanwhile: gone from the account, and this delete finds nothing.
      state.factors = state.factors.filter((factor) => factor.kind !== 'webauthn');
      return problem(404, 'not_found');
    });
    const factors = page.getByTestId('security.factor');
    await expect(factors).toHaveCount(2);
    const reads = () =>
      console.state.calls.filter((call) => call.method === 'GET' && call.path === '/admin/v1/me')
        .length;
    const before = reads();
    await page.getByRole('button', { name: 'Remove Laptop' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Laptop' }).click();
    await expect.poll(reads).toBeGreaterThan(before);
    await expect(factors).toHaveCount(1);
    await expect(factors.first()).toContainText('Work phone');
  });
});

test.describe('P-1021 (C6): too many tries pauses the form', () => {
  const LIMIT_S = 30;

  test('P-1021: C6 sign-in: a 429 holds Sign in for retry_after_seconds', async ({ page }) => {
    await page.clock.install();
    const console = await open(page, '/sign-in', { session: 'none' });
    console.answer('POST /admin/v1/auth/password', () =>
      problem(429, 'rate_limited', { retry_after_seconds: LIMIT_S }),
    );
    await fillSignIn(page);
    await expect(page.getByText(/Fields are paused until \d\d:\d\d\./)).toBeVisible();
    await expect(page.getByTestId('sign-in.submit')).toBeDisabled();
    await forwardClock(page, (LIMIT_S / 2) * 1000);
    await expect(page.getByTestId('sign-in.submit')).toBeDisabled();
    await forwardClock(page, (LIMIT_S / 2) * 1000 + 1_000);
    await expect(page.getByTestId('sign-in.submit')).toBeEnabled();
  });

  test('P-1021: C6 second step: a 429 holds Confirm for retry_after_seconds', async ({ page }) => {
    await page.clock.install();
    const console = await open(page, '/sign-in', { session: 'none', factors: [totpFactor()] });
    await fillSignIn(page);
    await expect(page).toHaveURL(/\/sign-in\/mfa$/);
    console.answer('POST /admin/v1/auth/mfa/totp', () =>
      problem(429, 'rate_limited', { retry_after_seconds: LIMIT_S }),
    );
    await page.getByTestId('mfa.code').fill(GOOD_CODE);
    await page.getByTestId('mfa.confirm').click();
    await expect(page.getByText(/Wait 30 seconds/)).toBeVisible();
    await expect(page.getByTestId('mfa.confirm')).toBeDisabled();
    await forwardClock(page, (LIMIT_S / 2) * 1000);
    await expect(page.getByTestId('mfa.confirm')).toBeDisabled();
    await forwardClock(page, (LIMIT_S / 2) * 1000 + 1_000);
    await expect(page.getByTestId('mfa.confirm')).toBeEnabled();
  });

  test("P-1021: C6 Confirm it's you: a 429 holds Confirm for retry_after_seconds", async ({
    page,
  }) => {
    await page.clock.install();
    const console = await open(page, '/account/security', { recentlyVerified: false });
    console.answer('POST /admin/v1/auth/step-up', () =>
      problem(429, 'rate_limited', { retry_after_seconds: LIMIT_S }),
    );
    await page.getByRole('button', { name: 'Remove Laptop' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Laptop' }).click();
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('step-up')).toContainText(/Wait 30 seconds/);
    await expect(page.getByTestId('step-up.confirm')).toBeDisabled();
    await forwardClock(page, (LIMIT_S / 2) * 1000);
    await expect(page.getByTestId('step-up.confirm')).toBeDisabled();
    await forwardClock(page, (LIMIT_S / 2) * 1000 + 1_000);
    await expect(page.getByTestId('step-up.confirm')).toBeEnabled();
  });
});

test.describe('idempotency keys', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  test('every own-account write carries its own key', async ({ page }) => {
    await addPasskeyDevice(page);
    const console = await open(page, '/account/security');

    // Authenticator app: start and confirm.
    await page.getByTestId('security.add').click();
    await page.getByTestId('factor.app.label').fill('New phone');
    await page.getByTestId('factor.app.start').click();
    await page.getByTestId('factor.code').fill(GOOD_CODE);
    await page.getByTestId('factor.confirm').click();
    await expect(page.getByText('Sign-in method added.')).toBeVisible();
    // Passkey: verify.
    await page.getByTestId('security.add').click();
    await page.getByTestId('factor.passkey.label').fill('New key');
    await page.getByTestId('factor.passkey.create').click();
    await expect(page.getByTestId('security.add.dialog')).toHaveCount(0);
    // Remove a method.
    await page.getByRole('button', { name: 'Remove Laptop' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Laptop' }).click();
    await expect(page.getByText('Sign-in method removed.')).toBeVisible();
    // New recovery codes, twice: two actions, two keys.
    for (let round = 0; round < 2; round += 1) {
      await page.getByTestId('security.codes.make').click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Make new codes' }).click();
      await page.getByTestId('security.codes.done').click();
    }
    // Password.
    await page.getByTestId('security.password.change').click();
    await page.getByTestId('password.new').fill(GOOD_PASSWORD);
    await page.getByTestId('password.submit').click();
    await expect(page.getByText('Password changed.')).toBeVisible();

    const keys = [
      'POST /admin/v1/me/mfa/totp/start',
      'POST /admin/v1/me/mfa/totp/confirm',
      // The options request is a write too and needs its own key (MOD-01-API-05d).
      'POST /admin/v1/me/mfa/webauthn/register/options',
      'POST /admin/v1/me/mfa/webauthn/register/verify',
      'DELETE /admin/v1/me/mfa/{factor_id}',
      'POST /admin/v1/me/recovery-codes/regenerate',
      'POST /admin/v1/me/password',
    ].flatMap((operation) => {
      const sent = console.keys(operation);
      expect(sent.length, operation).toBeGreaterThan(0);
      for (const key of sent) expect(key, operation).toMatch(UUID);
      return sent;
    });
    expect(keys).toHaveLength(8);
    expect(new Set(keys).size).toBe(8);
  });

  test('a write that got no answer is retried with the same key, and a new action gets a new one', async ({
    page,
  }) => {
    const console = await open(page, '/account/security');
    let lost = true;
    await page.route('**/admin/v1/me/password', (route) => {
      if (!lost) return route.fallback();
      lost = false;
      return route.abort();
    });
    await page.getByTestId('security.password.change').click();
    await page.getByTestId('password.new').fill(GOOD_PASSWORD);
    const sent = page.waitForRequest('**/admin/v1/me/password');
    await page.getByTestId('password.submit').click();
    const first = await (await sent).headerValue('idempotency-key');
    await expect(
      page.getByText("You're offline. Check your connection and try again."),
    ).toBeVisible();

    await page.getByTestId('password.submit').click();
    await expect(page.getByText('Password changed.')).toBeVisible();
    expect(console.keys('POST /admin/v1/me/password')).toEqual([first]);

    await page.getByTestId('security.password.change').click();
    await page.getByTestId('password.new').fill(GOOD_PASSWORD);
    await page.getByTestId('password.submit').click();
    await expect(page.getByTestId('security.password.dialog')).toHaveCount(0);
    const keys = console.keys('POST /admin/v1/me/password');
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(first);
  });

  test('a key the API will not answer twice says to start again, and the next try has a new key', async ({
    page,
  }) => {
    const console = await open(page, '/account/security');
    let refuse = true;
    console.answer('POST /admin/v1/me/recovery-codes/regenerate', (_body, state) => {
      if (refuse) {
        refuse = false;
        return problem(409, 'idempotency_key_reused');
      }
      state.codesLeft = CODES.length;
      return { status: 200, json: { codes: CODES } };
    });
    const make = async () => {
      await page.getByTestId('security.codes.make').click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Make new codes' }).click();
    };
    await make();
    await expect(page.getByText("That request can't be repeated. Start again.")).toBeVisible();
    await make();
    await expect(page.getByTestId('security.codes.dialog')).toBeVisible();
    const keys = console.keys('POST /admin/v1/me/recovery-codes/regenerate');
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });
});

test.describe('signed-out page', () => {
  for (const [reason, title] of [
    ['signed-out', "You're signed out"],
    ['session-ended', 'Your session ended'],
    ['access-changed', 'Your access changed'],
    ['signed-out-elsewhere', 'Signed out from another device'],
    ['made-up', "You're signed out"],
  ] as const) {
    test(`words the reason "${reason}"`, async ({ page }) => {
      await open(page, `/signed-out?reason=${reason}`, { session: 'none' });
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
      await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    });
  }
});

test.describe('accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    for (const width of WIDTHS) {
      test(`sign-in and its errors have no axe violations in ${theme} at ${width} px`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 900 });
        await open(page, '/sign-in', { session: 'none', factors: [totpFactor()] }, theme);
        expect(await violations(page)).toEqual([]);
        await page.getByTestId('sign-in.submit').click();
        await expect(page.getByText('Enter Email.')).toBeVisible();
        expect(await violations(page)).toEqual([]);
        await fillSignIn(page, 'wrong');
        await expect(page.getByRole('alert')).toBeVisible();
        expect(await violations(page)).toEqual([]);
        await fillSignIn(page);
        await expect(page).toHaveURL(/\/sign-in\/mfa$/);
        expect(await violations(page)).toEqual([]);
        await page.getByTestId('mfa.use-recovery').click();
        expect(await violations(page)).toEqual([]);
      });

      test(`setup has no axe violations in ${theme} at ${width} px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await open(page, '/invite/good-token', { session: 'none' }, theme);
        await expect(page).toHaveURL(/\/enrol\/password$/);
        await page.getByTestId('password.new').fill('short');
        expect(await violations(page)).toEqual([]);
        await page.getByTestId('password.new').fill(GOOD_PASSWORD);
        await page.getByTestId('password.submit').click();
        await expect(page).toHaveURL(/\/enrol\/mfa$/);
        expect(await violations(page)).toEqual([]);
        await page.getByTestId('factor.app.label').fill('Phone');
        await page.getByTestId('factor.app.start').click();
        await expect(page.getByTestId('factor.qr')).toBeVisible();
        expect(await violations(page)).toEqual([]);
        await page.getByTestId('factor.code').fill(GOOD_CODE);
        await page.getByTestId('factor.confirm').click();
        await expect(page).toHaveURL(/\/enrol\/recovery-codes$/);
        expect(await violations(page)).toEqual([]);
        await page.getByTestId('enrol.codes.saved').check();
        await page.getByTestId('enrol.codes.finish').click();
        await expect(page.getByTestId('enrol.done')).toBeVisible();
        expect(await violations(page)).toEqual([]);
      });

      test(`"Your security" has no axe violations in ${theme} at ${width} px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await open(page, '/account/security', { codesLeft: 1, factors: [totpFactor()] }, theme);
        expect(await violations(page)).toEqual([]);
        await page.getByTestId('security.add').click();
        await expect(page.getByTestId('security.add.dialog')).toBeVisible();
        expect(await violations(page)).toEqual([]);
        await page.keyboard.press('Escape');
        await page.getByTestId('security.password.change').click();
        await expect(page.getByTestId('security.password.dialog')).toBeVisible();
        expect(await violations(page)).toEqual([]);
      });
    }

    test(`the signed-out and expired-invite pages have no axe violations in ${theme}`, async ({
      page,
    }) => {
      await open(page, '/signed-out?reason=access-changed', { session: 'none' }, theme);
      expect(await violations(page)).toEqual([]);
      await page.goto('/invite/old-token');
      await expect(page.getByTestId('invite.problem')).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });
  }

  // P-1181 (P-1174 sweep, axe best practice `region`): on all seven pages before sign-in the
  // environment badge is in the banner and the "authorised staff only" line in the contentinfo,
  // so no content sits outside a landmark.
  for (const width of [1280, 390]) {
    test(`P-1181: the pages before sign-in keep all content in landmarks at ${width} px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const expectLandmarks = async (path: RegExp) => {
        await expect(page).toHaveURL(path);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await expect(page.getByRole('banner')).toHaveCount(1);
        await expect(page.getByRole('main')).toHaveCount(1);
        await expect(page.getByRole('contentinfo')).toHaveText(
          'Authorised staff only. Every action is recorded.',
        );
        expect(await ruleFindings(page, ['region'])).toEqual([]);
      };
      await open(page, '/sign-in', { session: 'none', factors: [totpFactor()] });
      await expectLandmarks(/\/sign-in$/);
      await fillSignIn(page);
      await expectLandmarks(/\/sign-in\/mfa$/);

      await page.goto('/invite/good-token');
      await expectLandmarks(/\/enrol\/password$/);
      await page.getByTestId('password.new').fill(GOOD_PASSWORD);
      await page.getByTestId('password.submit').click();
      await expectLandmarks(/\/enrol\/mfa$/);
      await page.getByTestId('factor.app.label').fill('Phone');
      await page.getByTestId('factor.app.start').click();
      await expect(page.getByTestId('factor.qr')).toBeVisible();
      await page.getByTestId('factor.code').fill(GOOD_CODE);
      await page.getByTestId('factor.confirm').click();
      await expectLandmarks(/\/enrol\/recovery-codes$/);

      await page.goto('/invite/old-token');
      await expect(page.getByTestId('invite.problem')).toBeVisible();
      await expectLandmarks(/\/invite\/old-token$/);
      await page.goto('/signed-out?reason=access-changed');
      await expectLandmarks(/\/signed-out/);
    });
  }

  test('the QR code stays dark on light in the dark theme', async ({ page }) => {
    await open(page, '/enrol/mfa', { session: 'enrolment', factors: [], codesLeft: 0 }, 'dark');
    await page.getByTestId('factor.app.label').fill('Phone');
    await page.getByTestId('factor.app.start').click();
    const luminance = await page.getByTestId('factor.qr').evaluate((svg) => {
      const light = (colour: string) => {
        const [r = 0, g = 0, b = 0] = (colour.match(/\d+/g) ?? []).map(Number);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const style = getComputedStyle(svg);
      return { ground: light(style.backgroundColor), squares: light(style.color) };
    });
    expect(luminance.ground).toBeGreaterThan(200);
    expect(luminance.squares).toBeLessThan(60);
  });
});
