import { expect, test, type Page } from '@playwright/test';
import { mockMemberApi, noSession, problem, SIGNED_IN, type Seen } from './member-api';
import { answerHealth, expectNoAxeViolations, expectNoHorizontalScroll, HEALTH } from './support';

/**
 * MOD-02-WEB-03: the web app reads `GET /v1/config?platform=web` first and shows maintenance,
 * read-only mode and the offline banner from it (MOD-02 plan §6, rules 11 and 12).
 */

const UNTIL = '2026-12-11T01:30:00.000Z';
const windowOf = (kind: string, readOnly: boolean) => ({
  active: true,
  kind,
  read_only: readOnly,
  message_key: 'maintenance.upgrade',
  until: UNTIL,
  status_page_url: 'https://status.example.test/incidents/1',
});
const config = (maintenance: unknown) => ({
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
    maintenance,
    config: {},
    flags: {},
    locales: [{ code: 'en', native_name: 'English' }],
    countries: [],
    i18n: { en: 2, pcm: 0, fr: 0 },
    contacts: {},
  },
});
const MESSAGE = 'We are upgrading our servers. Your plan is safe.';
const CATALOGUE = {
  json: { locale: 'en', version: 2, strings: { 'maintenance.upgrade': MESSAGE } },
};
const sent = (seen: Seen[], route: string) =>
  seen.filter(({ method, path }) => `${method} ${path}` === route);

test.beforeEach(async ({ page }) => {
  await answerHealth(page, HEALTH);
  await page.clock.install({ time: new Date('2026-12-11T00:00:00.000Z') });
});

test('config comes first, as the web platform at the build version', async ({ page }) => {
  const seen = await mockMemberApi(page, {
    'GET /v1/config': () => config(null),
    'GET /v1/i18n/en': () => CATALOGUE,
    'POST /v1/auth/refresh': noSession,
  });
  const read = page.waitForRequest((request) => new URL(request.url()).pathname === '/v1/config');
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
  expect(seen[0]?.path).toBe('/v1/config');
  const query = new URL((await read).url()).searchParams;
  expect(query.get('platform')).toBe('web');
  expect(query.get('version')).toMatch(/^\d+\.\d+\.\d+/);
  await expect(page.getByTestId('maintenance.banner')).toHaveCount(0);
});

const paused = async (page: Page) => {
  let window: unknown = windowOf('maintenance', false);
  const seen = await mockMemberApi(page, {
    'GET /v1/config': () => config(window),
    'GET /v1/i18n/en': () => CATALOGUE,
    'POST /v1/auth/refresh': noSession,
  });
  await page.goto('/');
  return { seen, lift: () => (window = null) };
};

test('maintenance: one page with the published message, no sign-in form', async ({ page }) => {
  const { seen } = await paused(page);
  await expect(page.getByRole('heading', { level: 1, name: 'We’ll be right back' })).toBeFocused();
  await expect(page.getByText(MESSAGE)).toBeVisible();
  await expect(page.getByTestId('maintenance.until')).toHaveText(/^Expected back by \d\d:\d\d /);
  await expect(page.getByTestId('maintenance.status')).toHaveText(
    'Status updates at status.example.test',
  );
  await expect(page.getByTestId('signIn.email')).toHaveCount(0);
  expect(sent(seen, 'GET /v1/config').length).toBeGreaterThan(0);
  // The published catalogue is kept, with its version.
  expect(await page.evaluate(() => localStorage.getItem('1minitman.i18n.en'))).toContain(MESSAGE);
  await expectNoHorizontalScroll(page);
  await expectNoAxeViolations(page);
});

test('maintenance: retry says it is checking, then how often it has looked', async ({ page }) => {
  await paused(page);
  await page.getByTestId('maintenance.retry').click();
  await expect(page.getByTestId('maintenance.checked')).toHaveText(
    'Still working on it · checked 1x',
  );
});

test('maintenance lifts on retry and the app goes on to sign-in', async ({ page }) => {
  const { lift } = await paused(page);
  await expect(page.getByTestId('maintenance')).toBeVisible();
  lift();
  await page.getByTestId('maintenance.retry').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
});

test('maintenance is read again every minute and on focus', async ({ page }) => {
  const { seen, lift } = await paused(page);
  await expect(page.getByTestId('maintenance')).toBeVisible();
  const reads = () => sent(seen, 'GET /v1/config').length;
  const before = reads();
  await page.clock.runFor(60_000);
  await expect.poll(reads).toBe(before + 1);
  lift();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
});

test('read-only: the banner shows on every page and sign-in stays open', async ({ page }) => {
  await mockMemberApi(page, {
    'GET /v1/config': () => config(windowOf('maintenance', true)),
    'GET /v1/i18n/en': () => CATALOGUE,
    'POST /v1/auth/refresh': noSession,
    'POST /v1/auth/password/login': () => ({ json: SIGNED_IN }),
  });
  await page.goto('/');
  const banner = page.getByTestId('maintenance.banner');
  await expect(banner).toContainText(MESSAGE);
  await expect(banner).toContainText('Expected back by');
  await expect(banner.getByRole('status')).toHaveCount(1);
  await expectNoAxeViolations(page);

  await page.getByTestId('signIn.email').fill('member@example.test');
  await page.getByTestId('signIn.password').fill('correct horse battery staple');
  await page.getByTestId('signIn.submit').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Plan and billing' })).toBeVisible();
  await expect(banner).toContainText(MESSAGE);
});

test('offline_banner: a banner only; the update kinds show nothing', async ({ page }) => {
  let window: unknown = windowOf('offline_banner', false);
  await mockMemberApi(page, {
    'GET /v1/config': () => config(window),
    'GET /v1/i18n/en': () => CATALOGUE,
    'POST /v1/auth/refresh': noSession,
  });
  await page.goto('/');
  await expect(page.getByTestId('maintenance.banner')).toContainText(MESSAGE);
  await expect(page.getByTestId('signIn.email')).toBeVisible();

  window = windowOf('required_update', false);
  await page.reload();
  await expect(page.getByTestId('signIn.email')).toBeVisible();
  await expect(page.getByTestId('maintenance.banner')).toHaveCount(0);
});

test('a write refused for maintenance reads the config again; it is not sent again', async ({
  page,
}) => {
  let window: unknown = null;
  const seen = await mockMemberApi(page, {
    'GET /v1/config': () => config(window),
    'GET /v1/i18n/en': () => CATALOGUE,
    'POST /v1/auth/refresh': noSession,
    'POST /v1/auth/password/login': () => {
      window = windowOf('maintenance', false);
      return problem(503, 'maintenance', { retry_after_seconds: 600 });
    },
  });
  await page.goto('/');
  await page.getByTestId('signIn.email').fill('member@example.test');
  await page.getByTestId('signIn.password').fill('correct horse battery staple');
  await page.getByTestId('signIn.submit').click();

  await expect(page.getByRole('heading', { level: 1, name: 'We’ll be right back' })).toBeVisible();
  expect(sent(seen, 'POST /v1/auth/password/login')).toHaveLength(1);
});

test('the kept catalogue is used on the next load without fetching it again', async ({ page }) => {
  const { seen } = await paused(page);
  await expect(page.getByText(MESSAGE)).toBeVisible();
  await page.reload();
  await expect(page.getByText(MESSAGE)).toBeVisible();
  expect(sent(seen, 'GET /v1/i18n/en')).toHaveLength(1);
});
