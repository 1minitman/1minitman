import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { ME, mockMemberApi, noSession, problem, type Handler, type Seen } from './member-api';
import {
  answerHealth,
  expectNoAxeViolations,
  expectNoHorizontalScroll,
  HEALTH,
  recordOtherHosts,
} from './support';

/**
 * MOD-03-WEB-01c: Google and Apple sign-in on the billing web app. The client ids come from
 * `GET /v1/config` (TRX-171). Google Identity Services and Sign in with Apple JS are stand-ins
 * served in place of the providers' scripts, so no test reaches Google or Apple.
 */

const GOOGLE_ID = 'web-client.apps.example.test';
const APPLE_ID = 'test.example.web';
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

const config = (oauth: {
  google_web_client_id: string | null;
  apple_services_id: string | null;
}) => ({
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
    flags: {},
    locales: [{ code: 'en', native_name: 'English' }],
    countries: [],
    i18n: { en: 0, pcm: 0, fr: 0 },
    contacts: {},
    oauth,
  },
});
type OAuthIds = { google_web_client_id: string | null; apple_services_id: string | null };
const BOTH: OAuthIds = { google_web_client_id: GOOGLE_ID, apple_services_id: APPLE_ID };
const SIGNED_IN_WEB = {
  json: {
    status: 'signed_in',
    token_type: 'Bearer',
    access_token: 'access-from-provider',
    access_token_expires_at: inMinutes(15),
    refresh_token_expires_at: inMinutes(60 * 24 * 30),
    account_status: 'active',
    onboarding_step: null,
    new_device: false,
  },
};
const LINK_REQUIRED = {
  json: {
    status: 'link_required',
    link_token: 'link-token-1',
    link_token_expires_at: inMinutes(10),
    email_hint: 'a•••@example.test',
    proofs: ['password', 'email_code'],
  },
};

/** Stand-ins for the providers' scripts: they record what the app gave them. */
const GOOGLE_STUB = `
window.google = { accounts: { id: {
  initialize(options) { window.__gis = options; window.__gisInits = (window.__gisInits || 0) + 1; },
  renderButton(parent) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Sign in with Google';
    button.setAttribute('data-testid', 'gis.button');
    button.onclick = () => window.__gis.callback({ credential: 'google-id-token' });
    parent.append(button);
  },
} } };`;
const APPLE_STUB = (answer: string) => `
window.AppleID = { auth: {
  init(options) { window.__apple = options; },
  signIn() { return ${answer}; },
} };`;
const APPLE_OK = `Promise.resolve({ authorization: { id_token: 'apple-id-token' },
  user: { name: { firstName: 'Ada', lastName: 'Okafor' } } })`;

const serveProviders = async (page: Page, apple = APPLE_OK) => {
  const scripts: string[] = [];
  await page.route('https://accounts.google.com/gsi/client', (route) => {
    scripts.push('google');
    return route.fulfill({ contentType: 'text/javascript', body: GOOGLE_STUB });
  });
  await page.route('https://appleid.cdn-apple.com/**', (route) => {
    scripts.push('apple');
    return route.fulfill({ contentType: 'text/javascript', body: APPLE_STUB(apple) });
  });
  return scripts;
};

const sent = (seen: Seen[], route: string) =>
  seen.filter(({ method, path }) => `${method} ${path}` === route);

const open = async (page: Page, handlers: Record<string, Handler>, oauth: OAuthIds = BOTH) => {
  const seen = await mockMemberApi(page, {
    'GET /v1/config': () => config(oauth),
    'POST /v1/auth/refresh': noSession,
    'GET /v1/me': () => ({ json: ME }),
    ...handlers,
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
  return seen;
};

test.beforeEach(async ({ page }) => {
  await answerHealth(page, HEALTH);
});

test('with no client ids there is no provider row and no provider script', async ({ page }) => {
  const others = recordOtherHosts(page);
  await open(page, {}, { google_web_client_id: null, apple_services_id: null });
  await expect(page.getByText('OR SIGN IN WITH')).toHaveCount(0);
  await expect(page.getByTestId('signIn.google')).toHaveCount(0);
  await expect(page.getByTestId('signIn.apple')).toHaveCount(0);
  expect(others.map((request) => request.url())).toEqual([]);
});

test('only the provider whose id is set is offered', async ({ page }) => {
  const scripts = await serveProviders(page);
  await open(page, {}, { google_web_client_id: null, apple_services_id: APPLE_ID });
  await expect(page.getByTestId('signIn.apple')).toBeVisible();
  await expect(page.getByTestId('signIn.google')).toHaveCount(0);
  // Apple's script loads only when the button is used.
  expect(scripts).toEqual([]);
});

test('Google: its button, the raw nonce to the API, signed in, in cookie mode', async ({
  page,
}) => {
  const scripts = await serveProviders(page);
  const seen = await open(page, { 'POST /v1/auth/oauth/google': () => SIGNED_IN_WEB });
  await expect(page.getByText('OR SIGN IN WITH')).toBeVisible();
  await expect(
    page.getByText('Optional. These work only if you’ve added them to your account.'),
  ).toBeVisible();
  await expectNoAxeViolations(page);
  await expectNoHorizontalScroll(page);
  const given = await page.evaluate(
    () => (window as unknown as { __gis: { nonce: string; client_id: string } }).__gis,
  );
  expect(given.client_id).toBe(GOOGLE_ID);
  expect(given.nonce).toMatch(/^[0-9a-f]{64}$/);

  await page.getByTestId('gis.button').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible();
  expect(scripts).toEqual(['google']);
  const [call] = sent(seen, 'POST /v1/auth/oauth/google');
  expect(call?.body).toEqual({
    id_token: 'google-id-token',
    nonce: given.nonce,
    intent: 'sign_in',
    device_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    integrity_token: null,
    locale: 'en',
  });
  expect(call?.headers['x-client-mode']).toBe('web');
  expect(call?.headers['x-csrf']).toBe('1');
  // The answer carries the account status, so the page lands without waiting for `GET /v1/me`;
  // one is sent afterwards for `users.locale`, which the answer does not carry (P-1090).
  await expect.poll(() => sent(seen, 'GET /v1/me').length).toBe(1);
});

test('Apple: the hash of the nonce to Apple, the raw nonce and the name to the API', async ({
  page,
}) => {
  await serveProviders(page);
  const seen = await open(page, { 'POST /v1/auth/oauth/apple': () => SIGNED_IN_WEB });
  await page.getByTestId('signIn.apple').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible();
  const given = await page.evaluate(
    () => (window as unknown as { __apple: Record<string, unknown> }).__apple,
  );
  const [call] = sent(seen, 'POST /v1/auth/oauth/apple');
  const body = call?.body as { nonce: string; id_token: string; name: unknown };
  expect(body.id_token).toBe('apple-id-token');
  expect(body.name).toEqual({ first: 'Ada', last: 'Okafor' });
  expect(given).toMatchObject({
    clientId: APPLE_ID,
    usePopup: true,
    scope: 'name email',
    redirectURI: new URL(page.url()).origin,
  });
  expect(given.nonce).toBe(createHash('sha256').update(body.nonce).digest('hex'));
});

test('a new nonce for each Google try', async ({ page }) => {
  await serveProviders(page);
  const seen = await open(page, {
    'POST /v1/auth/oauth/google': () => problem(401, 'provider_token_invalid'),
  });
  await page.getByTestId('gis.button').click();
  await expect(page.getByTestId('signIn.message')).toContainText(
    "We couldn't confirm that sign-in",
  );
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __gisInits: number }).__gisInits))
    .toBe(2);
  await page.getByTestId('gis.button').click();
  await expect.poll(() => sent(seen, 'POST /v1/auth/oauth/google').length).toBe(2);
  const [first, second] = sent(seen, 'POST /v1/auth/oauth/google').map(
    ({ body }) => (body as { nonce: string }).nonce,
  );
  expect(first).not.toBe(second);
});

test('closing Apple’s window says nothing; a script that will not load says so', async ({
  page,
}) => {
  await serveProviders(page, `Promise.reject({ error: 'popup_closed_by_user' })`);
  await open(page, {});
  await page.getByTestId('signIn.apple').click();
  await expect(page.getByTestId('signIn.apple')).toBeEnabled();
  await expect(page.getByTestId('signIn.message')).toHaveCount(0);

  await page.unroute('https://appleid.cdn-apple.com/**');
  await page.route('https://appleid.cdn-apple.com/**', (route) => route.abort('failed'));
  await page.reload();
  await page.getByTestId('signIn.apple').click();
  await expect(page.getByTestId('signIn.message')).toContainText("isn't responding properly");
});

test('not linked: S1·E, then back to sign in with email', async ({ page }) => {
  await serveProviders(page);
  await open(page, { 'POST /v1/auth/oauth/google': () => ({ json: { status: 'not_linked' } }) });
  await page.getByTestId('gis.button').click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'No account uses this Google login' }),
  ).toBeFocused();
  await expect(page.getByText('Why we ask')).toBeVisible();
  // No sign-up on the web, and no Settings (GAP-MOD03-86).
  await expect(page.getByText(/I’m new|Settings/)).toHaveCount(0);
  await expectNoAxeViolations(page);
  await page.getByTestId('notLinked.useEmail').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
});

test('link required: S2 with the password links and signs in', async ({ page }) => {
  await serveProviders(page);
  const seen = await open(page, {
    'POST /v1/auth/oauth/apple': () => LINK_REQUIRED,
    'POST /v1/auth/oauth/link': () => SIGNED_IN_WEB,
  });
  await page.getByTestId('signIn.apple').click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Link Apple to your account?' }),
  ).toBeFocused();
  await expect(
    page.getByText('a•••@example.test already has a 1minitman account.', { exact: false }),
  ).toBeVisible();
  await expectNoAxeViolations(page);
  await page.getByTestId('linkAccount.submit').click();
  await expect(page.getByTestId('linkAccount.password')).toBeFocused();
  expect(sent(seen, 'POST /v1/auth/oauth/link')).toHaveLength(0);
  await page.getByTestId('linkAccount.password').fill('correct horse battery staple');
  await page.getByTestId('linkAccount.submit').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible();
  const [link] = sent(seen, 'POST /v1/auth/oauth/link');
  expect(link?.body).toEqual({
    link_token: 'link-token-1',
    password: 'correct horse battery staple',
  });
  expect(link?.headers['x-client-mode']).toBe('web');
});

test('link required: a wrong password says so; a spent link token starts again', async ({
  page,
}) => {
  let answer: Handler = () => problem(401, 'invalid_credentials');
  await serveProviders(page);
  await open(page, {
    'POST /v1/auth/oauth/google': () => LINK_REQUIRED,
    'POST /v1/auth/oauth/link': (request) => answer(request),
  });
  await page.getByTestId('gis.button').click();
  await page.getByTestId('linkAccount.password').fill('wrong');
  await page.getByTestId('linkAccount.submit').click();
  await expect(page.getByTestId('linkAccount.message')).toContainText(
    'Email or password is wrong.',
  );
  answer = () => problem(401, 'unauthenticated');
  await page.getByTestId('linkAccount.password').fill('again');
  await page.getByTestId('linkAccount.submit').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
});

test('link required: a code by e-mail instead, then a device to confirm', async ({ page }) => {
  await serveProviders(page);
  const seen = await open(page, {
    'POST /v1/auth/oauth/google': () => LINK_REQUIRED,
    'POST /v1/auth/oauth/link/start': () => ({
      status: 202,
      json: {
        destination_hint: 'a•••@example.test',
        resend_at: inMinutes(-1),
        expires_at: inMinutes(15),
      },
    }),
    'POST /v1/auth/oauth/link': () => ({
      json: {
        status: 'device_confirmation_required',
        pending_token: 'pending-1',
        pending_token_expires_at: inMinutes(10),
        channels: ['email', 'sms'],
      },
    }),
  });
  await page.getByTestId('gis.button').click();
  await page.getByTestId('linkAccount.emailCode').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Enter the code' })).toBeFocused();
  await expect(
    page.getByText('We sent a 6-digit code to a•••@example.test.', { exact: false }),
  ).toBeVisible();
  await page.getByTestId('linkCode.code').fill('123456');
  await page.getByTestId('linkCode.verify').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Confirm it’s you' })).toBeVisible();
  expect(sent(seen, 'POST /v1/auth/oauth/link/start')[0]?.body).toEqual({
    link_token: 'link-token-1',
  });
  expect(sent(seen, 'POST /v1/auth/oauth/link')[0]?.body).toEqual({
    link_token: 'link-token-1',
    code: '123456',
  });
});

test('S2: "Not now" goes back to sign in; "Forgot password?" opens the reset', async ({ page }) => {
  await serveProviders(page);
  await open(page, { 'POST /v1/auth/oauth/google': () => LINK_REQUIRED });
  await page.getByTestId('gis.button').click();
  await page.getByTestId('linkAccount.forgot').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Reset your password' })).toBeVisible();
  await page.getByTestId('resetStart.back').click();
  await page.getByTestId('gis.button').click();
  await page.getByTestId('linkAccount.notNow').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
});
