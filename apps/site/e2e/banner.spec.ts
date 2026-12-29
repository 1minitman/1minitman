import { expect, test, type Page } from '@playwright/test';
import { stubConfig as serveConfig } from './config-stub';

// W06 site banner and form pause (MOD-02-WEB-02). GET /public/v1/config is answered by the test,
// so each case sets the config it needs. The paused form is a fixture added to a built page in
// the test only: the site has no form yet (later modules opt in with `data-form`), and nothing
// of the fixture reaches dist.
test.skip(Boolean(process.env.SITE_BASE_URL), 'runs against the local build');

const banner = (fields: Record<string, unknown> = {}) => ({
  id: 'b1',
  kind: 'info',
  message: { en: 'Now live in Lagos.', fr: 'Disponible à Lagos.' },
  link_label: { en: 'Request an invite', fr: 'Demander une invitation' },
  link_target: '/how-it-works',
  dismissible: true,
  starts_at: null,
  ends_at: null,
  ...fields,
});
const config = (
  fields: Record<string, unknown> = {},
  maintenance: Record<string, unknown> = {},
) => ({
  banner: null,
  app: {},
  locales: [],
  contacts: {},
  help_cache_limit: 50,
  ...fields,
  maintenance: {
    enabled: false,
    message: null,
    until: null,
    status_url: null,
    exempt_forms: ['safety_report'],
    ...maintenance,
  },
});

/** Adds two forms to the built page: one that pauses, and the exempt safety report. */
async function withForms(page: Page, path: string) {
  await page.route(`**${path}`, async (route) => {
    const response = await route.fetch();
    const html = (await response.text()).replace(
      '<main id="main" class="flex-1">',
      `<main id="main" class="flex-1">
        <form data-form="contact" data-testid="fixture.contact"><button>Send</button></form>
        <form data-form="safety_report" data-testid="fixture.safety"><button type="submit">Report</button></form>`,
    );
    await route.fulfill({ response, body: html });
  });
}

test('no config read: no banner, and nothing breaks', async ({ page }) => {
  await serveConfig(page, null);
  await page.goto('/');
  await expect(page.getByTestId('banner')).toBeHidden();
  await expect(page.locator('h1')).toBeVisible();
});

test('an announcement shows above the header in the page language, and stays dismissed this visit', async ({
  page,
}) => {
  await serveConfig(page, config({ banner: banner() }));
  await page.goto('/fr/');
  const shown = page.getByTestId('banner');
  await expect(shown).toBeVisible();
  await expect(shown).toHaveAttribute('role', 'status');
  await expect(shown).toContainText('Disponible à Lagos.');
  await expect(page.getByTestId('banner.link')).toHaveAttribute('href', '/how-it-works');
  // Above the header.
  const [bannerBox, headerBox] = await Promise.all([
    shown.boundingBox(),
    page.locator('header').first().boundingBox(),
  ]);
  expect(bannerBox!.y).toBeLessThan(headerBox!.y);

  await page.getByRole('button', { name: 'Dismiss announcement' }).click();
  await expect(shown).toBeHidden();
  await page.goto('/fr/');
  await expect(page.getByTestId('banner')).toBeHidden();
});

test('a banner past its end does not show, without a rebuild', async ({ page }) => {
  await serveConfig(page, config({ banner: banner({ ends_at: '2020-01-01T00:00:00Z' }) }));
  await page.goto('/');
  await expect(page.getByTestId('banner')).toBeHidden();
});

test('an incident is an alert with no dismiss button', async ({ page }) => {
  await serveConfig(
    page,
    config({
      banner: banner({ id: 'i1', kind: 'incident', dismissible: false, link_target: null }),
    }),
  );
  await page.goto('/');
  await expect(page.getByTestId('banner')).toHaveAttribute('role', 'alert');
  await expect(page.getByTestId('banner.dismiss')).toBeHidden();
  await expect(page.getByTestId('banner.link')).toBeHidden();
});

test('maintenance: one banner, forms paused with the reason, the safety report open', async ({
  page,
}) => {
  await withForms(page, '/how-it-works');
  await serveConfig(
    page,
    config(
      { banner: banner() },
      {
        enabled: true,
        until: '2026-11-22T02:00:00Z',
        status_url: 'https://status.example.com/',
      },
    ),
  );
  await page.goto('/how-it-works');
  const reason = 'Forms are paused until 03:00 WAT (UTC+1), Sun, 22 Nov 2026. Try again then.';
  await expect(page.getByTestId('banner')).toContainText(reason);
  await expect(page.locator('[data-testid="banner"]')).toHaveCount(1);
  await expect(page.getByTestId('banner.link')).toHaveText('Status');

  const contact = page.getByTestId('fixture.contact');
  await expect(contact.getByRole('button', { name: 'Send' })).toBeDisabled();
  await expect(contact.getByTestId('form.paused')).toHaveText(reason);
  await expect(contact.getByRole('button', { name: 'Send' })).toHaveAccessibleDescription(reason);
  const safety = page.getByTestId('fixture.safety');
  await expect(safety.getByRole('button', { name: 'Report' })).toBeEnabled();
  await expect(safety.getByTestId('form.paused')).toHaveCount(0);
});

test('offline: the offline line, from the last config kept', async ({ page, context }) => {
  await serveConfig(page, config({ banner: banner() }));
  await page.goto('/');
  await expect(page.getByTestId('banner')).toContainText('Now live in Lagos.');
  await context.setOffline(true);
  await expect(page.getByTestId('banner')).toContainText(
    'You’re offline. Pages you opened are still here.',
  );
  await context.setOffline(false);
  await expect(page.getByTestId('banner')).toContainText('Now live in Lagos.');
});

test('the service worker is told the help-article limit from the config', async ({ page }) => {
  await serveConfig(page, config({ help_cache_limit: 120 }));
  await page.goto('/');
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const saved = await caches.match('/__settings/help-limit', { cacheName: 'settings' });
        return saved ? saved.text() : null;
      }),
    )
    .toBe('120');
});
