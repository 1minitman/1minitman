import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type Request } from '@playwright/test';
import { QUIET_CONFIG, stubConfig } from './config-stub';

// P-1478 (TRX-1253; GAP-MOD16-72): the account deletion page the Google Play listing links to.
// The API is answered here: the token, then the contact form, with the CORS answers a browser
// needs for a JSON POST to the API's origin. The page runs under its own
// Content-Security-Policy (e2e/serve.mjs), so the call to the API is checked against connect-src.
test.skip(Boolean(process.env.SITE_BASE_URL), 'runs against the local build');

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST',
  'access-control-allow-headers': 'content-type, idempotency-key, accept',
};

/** Answers the token read and the contact POST; `contact` is the POST's answer. */
async function stubForm(page: Page, contact: { status: number; body: unknown }) {
  const posts: Request[] = [];
  await page.route('**/public/v1/forms/contact/token', (route) =>
    route.fulfill({
      headers: CORS,
      json: {
        token: 'tok-1',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        not_before: new Date(Date.now() - 1_000).toISOString(),
      },
    }),
  );
  await page.route('**/public/v1/contact', (route) => {
    if (route.request().method() === 'OPTIONS')
      return route.fulfill({ status: 204, headers: CORS });
    posts.push(route.request());
    return route.fulfill({ status: contact.status, headers: CORS, json: contact.body });
  });
  return posts;
}

async function fill(page: Page) {
  await page.getByLabel('Your name').fill('Ada Obi');
  await page.getByLabel('Email address').fill('ada@example.test');
  await page.getByLabel(/Anything that helps us find your account/).fill('0803 000 0000');
}

test('the page names the app and developer, the in-app steps, and the identity check', async ({
  page,
}) => {
  await stubConfig(page);
  await page.goto('/delete-account');
  await expect(page.locator('h1')).toHaveText('Delete your account');
  await expect(page.getByTestId('deleteAccount.intro')).toContainText('1MINITMAN DATING SERVICES');
  await expect(page.getByTestId('deleteAccount.steps')).toContainText(
    'Go to Settings, then Delete account.',
  );
  await expect(page.getByTestId('deleteAccount.subscription')).toContainText(
    'App Store or Google Play',
  );
  await expect(page.getByTestId('deleteAccount.identity')).toHaveText(
    "Before we delete anything, we confirm that you own the account. We'll write to the email address you give to check.",
  );
  await expect(page.getByTestId('deleteAccount.form')).toBeVisible();
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test('the footer links to it on every page', async ({ page }) => {
  await stubConfig(page);
  await page.goto('/');
  await page.getByRole('link', { name: 'Delete your account' }).click();
  // Served as a folder: the address gains its closing slash, as on Cloudflare Pages.
  await expect(page).toHaveURL(/\/delete-account\/?$/);
  await page.goto('/fr/');
  await expect(page.getByRole('link', { name: 'Delete your account' })).toHaveAttribute(
    'href',
    '/fr/delete-account',
  );
});

test('sending: one erasure request on the contact form, then the same thanks, the form closed', async ({
  page,
}) => {
  await stubConfig(page);
  const posts = await stubForm(page, { status: 202, body: { reference: 'W-41' } });
  await page.goto('/fr/delete-account');
  await fill(page);
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByTestId('deleteAccount.status')).toHaveText(
    "Thanks. We'll be in touch at the email address you gave.",
  );
  expect(posts).toHaveLength(1);
  const body = posts[0]!.postDataJSON();
  expect(body).toMatchObject({
    form_token: 'tok-1',
    kind: 'data_request',
    topic: 'erase_account',
    name: 'Ada Obi',
    email: 'ada@example.test',
    message: '0803 000 0000',
    locale: 'fr',
    source_page: '/delete-account',
    honeypot: '',
  });
  expect(posts[0]!.headers()['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  // The reference is not shown: the thanks is the same whatever happened to the request.
  await expect(page.getByText('W-41')).toHaveCount(0);
  await expect(page.getByLabel('Your name')).toBeDisabled();
});

test('a refusal says what to do, and the form can be sent again', async ({ page }) => {
  await stubConfig(page);
  await stubForm(page, { status: 429, body: { reason: 'rate_limited', status: 429 } });
  await page.goto('/delete-account');
  await fill(page);
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByTestId('deleteAccount.status')).toHaveText(
    'Too many requests from here. Try again in a few minutes.',
  );
  await expect(page.getByRole('button', { name: 'Send request' })).toBeEnabled();
});

test('an empty email is caught before anything is sent', async ({ page }) => {
  await stubConfig(page);
  const posts = await stubForm(page, { status: 202, body: {} });
  await page.goto('/delete-account');
  await page.getByLabel('Your name').fill('Ada Obi');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByLabel('Email address')).toBeFocused();
  expect(posts).toHaveLength(0);
});

test('during maintenance the form is paused with the reason (W06)', async ({ page }) => {
  await stubConfig(page, {
    ...QUIET_CONFIG,
    maintenance: { ...QUIET_CONFIG.maintenance, enabled: true },
  });
  await page.goto('/delete-account');
  await expect(page.getByRole('button', { name: 'Send request' })).toBeDisabled();
  await expect(page.getByTestId('deleteAccount.form').getByTestId('form.paused')).toBeVisible();
});

test('without JavaScript the steps still read, and the form is not offered', async ({
  browser,
}) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/delete-account');
  await expect(page.getByTestId('deleteAccount.steps')).toBeVisible();
  await expect(page.getByTestId('deleteAccount.identity')).toBeVisible();
  await expect(page.getByTestId('deleteAccount.form')).toBeHidden();
  await expect(page.getByTestId('deleteAccount.noScript')).toBeVisible();
  await context.close();
});
