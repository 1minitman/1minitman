import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { BREACHED_PASSWORD, CONSOLE_ORIGIN } from './settings';

// The A02 journey against the real local API (MOD-01-ADM-01-followup-real-api-e2e): an invite
// from `admin:dev-invite`, a password, an authenticator app, recovery codes, a passkey from
// Chromium's virtual authenticator, sign-in by each method, and the changes on "Your security".
// The fake-API suite (`e2e/auth.spec.ts`) covers every state and refusal; this run holds that
// the console and the API agree on the wire. Left to the fake-API suite: `reauth_required` after
// the fresh-sign-in window, which needs a five-minute wait here.
//
// The account is new on every run (a reserved `.test` address), so a local run leaves one
// `e2e-…@console.test` admin in the database of `.env.development`; CI's database is thrown away.
// Nothing secret is printed:
// the invite token, the password, the authenticator secret and the codes stay in this process.

const EMAIL = `e2e-${Date.now()}-${randomBytes(3).toString('hex')}@console.test`;
const PASSWORD = `${randomBytes(9).toString('base64url')} quiet lantern ${randomBytes(4).toString('hex')}`;

/** A new invite link for EMAIL, from the developer tool, on the same database the API uses. */
const mintInvite = () => {
  const out = execFileSync(
    'pnpm',
    [
      '--filter',
      '@1minitman/api',
      'exec',
      'bun',
      '--env-file=../../.env.development',
      'src/cli/dev-admin-invite.ts',
      '--email',
      EMAIL,
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, APP_ENV: 'local', ADMIN_CONSOLE_ORIGIN: CONSOLE_ORIGIN },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const link = /^Invite link: (\S+)$/m.exec(out)?.[1];
  if (!link?.startsWith(`${CONSOLE_ORIGIN}/invite/`))
    throw new Error('admin:dev-invite printed no invite link for the console under test');
  return link.slice(CONSOLE_ORIGIN.length);
};

const base32 = (text: string) => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of text.replace(/=+$/, '').toUpperCase())
    bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
};
/** RFC 6238: SHA-1, six digits, 30-second steps, as the API issues them. */
const totp = (secret: string, at = Date.now()) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac('sha1', base32(secret)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
};
const used = new Set<string>();
/** A code not used before in this run: codes work once, so wait for the next step if needed. */
const freshCode = async (page: Page, secret: string) => {
  for (;;) {
    const code = totp(secret);
    if (!used.has(code)) {
      used.add(code);
      return code;
    }
    await page.waitForTimeout(2000);
  }
};

const signIn = async (page: Page, password: string) => {
  await page.getByTestId('sign-in.email').fill(EMAIL);
  await page.getByTestId('sign-in.password').fill(password);
  await page.getByTestId('sign-in.submit').click();
};
/** On the second step, shows the method's form: the page may open on another method. */
const chooseMethod = async (page: Page, form: string, switcher: string) => {
  await expect(page).toHaveURL(/\/sign-in\/mfa$/);
  const target = page.getByTestId(form);
  await expect(target.or(page.getByTestId(switcher)).first()).toBeVisible();
  if (!(await target.isVisible())) await page.getByTestId(switcher).click();
  await expect(target).toBeVisible();
};
const useApp = (page: Page) => chooseMethod(page, 'mfa.code', 'mfa.use-app');
const signOut = async (page: Page) => {
  await page.goto('/account/security');
  await page.getByTestId('security.sign-out').click();
  await expect(page).toHaveURL(/\/signed-out\?reason=signed-out$/);
  await page.getByTestId('signed-out.sign-in').click();
};
/** Adds an authenticator app; a wrong code is refused first. Returns the secret. */
const addApp = async (page: Page, label: string) => {
  await page.getByTestId('factor.app.label').fill(label);
  await page.getByTestId('factor.app.start').click();
  await expect(page.getByTestId('factor.qr')).toBeVisible();
  await page.getByTestId('factor.secret.toggle').click();
  const secret = (await page.getByTestId('factor.secret').textContent())!.trim();
  await page.getByTestId('factor.code').fill('000000');
  await page.getByTestId('factor.confirm').click();
  await expect(page.getByText("That code didn't work.")).toBeVisible();
  await page.getByTestId('factor.code').fill(await freshCode(page, secret));
  await page.getByTestId('factor.confirm').click();
  return secret;
};
const finishSetup = async (page: Page) => {
  await page.getByTestId('enrol.codes.saved').check();
  await page.getByTestId('enrol.codes.finish').click();
  await page.getByTestId('enrol.open-console').click();
  await expect(page).toHaveURL(/\/overview$/);
};

/**
 * P-1409 (TRX-1184): the sign-in API traffic of the run, for a failure to name its cause. Method,
 * path, status and the time since `mark` only: the /admin/v1/auth/ paths carry no token, and no
 * body, header, code, password or address is kept.
 */
const authTraffic = (page: Page) => {
  const lines: string[] = [];
  let since = Date.now();
  const at = () => `+${Date.now() - since}ms`;
  const path = (url: string) => new URL(url).pathname;
  const ours = (url: string) => path(url).startsWith('/admin/v1/auth/');
  page.on('request', (request) => {
    if (ours(request.url())) lines.push(`${at()} -> ${request.method()} ${path(request.url())}`);
  });
  page.on('response', (response) => {
    if (ours(response.url())) {
      lines.push(
        `${at()} <- ${response.status()} ${response.request().method()} ${path(response.url())}`,
      );
    }
  });
  page.on('requestfailed', (request) => {
    if (ours(request.url())) {
      lines.push(
        `${at()} xx ${request.method()} ${path(request.url())} ${request.failure()?.errorText ?? ''}`,
      );
    }
  });
  return {
    /** Starts a step's log: earlier lines are dropped and times count from now. */
    mark: () => {
      lines.length = 0;
      since = Date.now();
    },
    lines: () => [...lines],
  };
};

/**
 * P-1409 (TRX-1184): waits for `expected` as `toHaveURL` does; when it is not reached, fails with
 * what the page said (its alerts, and whether the field was refused) and the step's sign-in
 * traffic, so a rare failure in CI names its cause. It retries nothing. `timeout` (P-1497): the
 * wait, `toHaveURL`'s 5 s unless given.
 */
const expectURLOrExplain = async (
  page: Page,
  expected: RegExp,
  traffic: ReturnType<typeof authTraffic>,
  field: string,
  timeout?: number,
) => {
  const reached = await expect(page)
    .toHaveURL(expected, timeout === undefined ? {} : { timeout })
    .then(
      () => true,
      () => false,
    );
  if (reached) return;
  const alerts = await page.getByRole('alert').allInnerTexts();
  const invalid = await page.getByTestId(field).getAttribute('aria-invalid');
  throw new Error(
    [
      `expected ${String(expected)}, still on ${new URL(page.url()).pathname}`,
      `alerts: ${JSON.stringify(alerts.map((text) => text.replace(/\s+/g, ' ').trim()))}`,
      `${field} aria-invalid: ${invalid ?? 'absent'}`,
      'sign-in traffic of the step:',
      ...traffic.lines().map((line) => `  ${line}`),
    ].join('\n'),
  );
};

test('A02 journey: invite, setup, sign-in by each method, and "Your security"', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const traffic = authTraffic(page);
  let offeredAlgorithms: number[] | undefined;
  page.on('response', async (response) => {
    if (!response.url().endsWith('/webauthn/register/options') || !response.ok()) return;
    const options = (await response.json()) as { pubKeyCredParams?: { alg: number }[] };
    offeredAlgorithms = options.pubKeyCredParams?.map((item) => item.alg);
  });

  // A platform authenticator in the browser: real WebAuthn messages, no hardware.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  const invite = mintInvite();
  let secret = '';
  let codes: string[] = [];
  const changedPassword = `${PASSWORD} again`;

  await test.step('the invite opens password setup; a breached password is refused', async () => {
    await page.goto(invite);
    await expect(page).toHaveURL(/\/enrol\/password$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Set your password');
    await page.getByTestId('password.new').fill('short');
    await expect(page.getByTestId('password.submit')).toBeDisabled();
    await page.getByTestId('password.new').fill(BREACHED_PASSWORD);
    await page.getByTestId('password.submit').click();
    await expect(page.getByText('This password has appeared in a data breach')).toBeVisible();
    await page.getByTestId('password.new').fill(PASSWORD);
    await page.getByTestId('password.submit').click();
    await expect(page).toHaveURL(/\/enrol\/mfa$/);
  });

  await test.step('the console is held on setup until a sign-in method exists', async () => {
    await page.goto('/overview');
    await expect(page).toHaveURL(/\/enrol\/mfa$/);
  });

  await test.step('an authenticator app is confirmed and ten recovery codes are shown', async () => {
    secret = await addApp(page, 'Test phone');
    await expect(page).toHaveURL(/\/enrol\/recovery-codes$/);
    await expect(page.getByTestId('recovery.codes').getByRole('listitem')).toHaveCount(10);
    await finishSetup(page);
  });

  await test.step('the same invite link no longer works', async () => {
    await page.goto(invite);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('This invite has expired.');
  });

  await test.step('a passkey is added from "Your security"', async () => {
    await page.goto('/account/security');
    await expect(page.getByTestId('security.factor')).toHaveCount(1);
    await expect(page.getByTestId('security.factor.remove')).toBeDisabled();
    await page.getByTestId('security.add').click();
    await page.getByTestId('factor.passkey.label').fill('Test key');
    await page.getByTestId('factor.passkey.create').click();
    await expect(page.getByText('Sign-in method added.')).toBeVisible();
    await expect(page.getByTestId('security.factor')).toHaveCount(2);
    // GAP-MOD01-23: only algorithms whose signatures fit the contract (EdDSA, ES256, RS256).
    expect(offeredAlgorithms).toEqual([-8, -7, -257]);
  });

  await test.step('a wrong password is refused; the passkey signs in', async () => {
    await signOut(page);
    await signIn(page, 'not the password at all');
    await expect(page.getByText('Email or password is wrong.')).toBeVisible();
    await signIn(page, PASSWORD);
    await chooseMethod(page, 'mfa.passkey', 'mfa.use-passkey');
    await page.getByTestId('mfa.passkey').click();
    await expect(page).toHaveURL(/\/overview$/);
  });

  await test.step('an authenticator code signs in once; the same code again is refused', async () => {
    await signOut(page);
    await signIn(page, PASSWORD);
    await useApp(page);
    const code = await freshCode(page, secret);
    await page.getByTestId('mfa.code').fill(code);
    await page.getByTestId('mfa.confirm').click();
    await expect(page).toHaveURL(/\/overview$/);
    await signOut(page);
    await signIn(page, PASSWORD);
    await useApp(page);
    await page.getByTestId('mfa.code').fill(code);
    await page.getByTestId('mfa.confirm').click();
    await expect(page.getByText("That code didn't work.")).toBeVisible();
    await page.getByTestId('mfa.code').fill(await freshCode(page, secret));
    await page.getByTestId('mfa.confirm').click();
    await expect(page).toHaveURL(/\/overview$/);
  });

  await test.step('new recovery codes replace the old ones', async () => {
    await page.goto('/account/security');
    await page.getByTestId('security.codes.make').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Make new codes' }).click();
    const items = page.getByTestId('security.codes.dialog').getByRole('listitem');
    await expect(items).toHaveCount(10);
    codes = (await items.allTextContents()).map((code) => code.trim());
    await page.getByTestId('security.codes.done').click();
    await expect(page.getByTestId('security.codes')).toContainText('10 of 10 left');
  });

  await test.step('the passkey is removed; the last method cannot be', async () => {
    await page.getByRole('button', { name: 'Remove Test key' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Test key' }).click();
    await expect(page.getByText('Sign-in method removed.')).toBeVisible();
    await expect(page.getByTestId('security.factor')).toHaveCount(1);
    await expect(page.getByTestId('security.factor.remove')).toBeDisabled();
  });

  await test.step('the password is changed', async () => {
    await page.getByTestId('security.password.change').click();
    await page.getByTestId('password.new').fill(changedPassword);
    await page.getByTestId('password.submit').click();
    await expect(page.getByText('Password changed.')).toBeVisible();
  });

  await test.step('a recovery code signs in and holds the console until a new method', async () => {
    await signOut(page);
    traffic.mark();
    await signIn(page, PASSWORD);
    await expect(page.getByText('Email or password is wrong.')).toBeVisible();
    await signIn(page, changedPassword);
    await page.getByTestId('mfa.use-recovery').click();
    await page.getByTestId('mfa.recovery.code').fill(codes[0]!);
    // P-1497 (TRX-1272; survey P-1495): CI once timed out here still on /sign-in/mfa, the code's
    // answer slow on a cold API. Wait for the sign-in's own answer (the run's own account and
    // code, so no limiter or code is shared with another run), then for the redirect with room for
    // the console's session read. A missing answer still fails, with the step's traffic.
    const answered = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/admin/v1/auth/recovery-code',
      { timeout: 30_000 },
    );
    await page.getByTestId('mfa.recovery.submit').click();
    await answered.catch(() => undefined);
    await expectURLOrExplain(page, /\/enrol\/mfa$/, traffic, 'mfa.recovery.code', 15_000);
    await page.goto('/overview');
    await expect(page).toHaveURL(/\/enrol\/mfa$/);
    await addApp(page, 'Test phone 2');
    await expect(page).toHaveURL(/\/enrol\/recovery-codes$/);
    await finishSetup(page);
  });

  expect(pageErrors).toEqual([]);
});
