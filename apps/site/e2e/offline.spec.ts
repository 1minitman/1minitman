import { expect, test, type Page } from '@playwright/test';

// W38: the offline page and the service worker. Local build only: a deployed preview sits
// behind a sign-in that the worker cannot pass.
test.skip(Boolean(process.env.SITE_BASE_URL), 'runs against the local build');

/** Opens a page and waits until the service worker is installed and controls it. */
async function withWorker(page: Page, path = '/') {
  await page.goto(path);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) =>
        navigator.serviceWorker.addEventListener('controllerchange', resolve),
      );
    }
  });
}

/** Every address the worker has stored, as paths with their query strings. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const paths: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        const url = new URL(request.url);
        paths.push(url.pathname + url.search);
      }
    }
    return paths;
  });

test('the worker takes control on the first visit, without a reload', async ({ page }) => {
  await withWorker(page);
  expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
});

test('offline, a page that is not saved shows the offline page in its locale', async ({
  page,
  context,
}) => {
  await withWorker(page);
  await context.setOffline(true);

  await page.goto('/how-it-works');
  await expect(page.locator('h1')).toHaveText('You’re offline');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  // Styled: the stylesheet came from the saved copy.
  await expect(page.getByTestId('offline.retry')).toHaveCSS('font-weight', '700');

  await page.goto('/fr/plans');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
  await expect(page.getByTestId('offline.retry')).toBeVisible();
});

test('"Try again" says so while the device is still offline, then reloads once it is back', async ({
  page,
  context,
}) => {
  await withWorker(page);
  await context.setOffline(true);
  await page.goto('/fr/');
  await page.getByTestId('offline.retry').click();
  await expect(page.getByTestId('offline.status')).toHaveText(
    'Still offline. We’ll keep this page ready.',
  );

  await context.setOffline(false);
  await page.getByTestId('offline.retry').click();
  // The address never changed, so the reload brings the page that was asked for.
  await expect(page.locator('h1')).not.toHaveText('You’re offline');
  expect(new URL(page.url()).pathname).toBe('/fr/');
});

test('only the shell and fingerprinted files are stored', async ({ page }) => {
  await withWorker(page);
  // Pages and addresses that must never be kept [WEB W38].
  for (const path of [
    '/get?src=web',
    '/t/abc123',
    '/newsletter/confirm?token=abc',
    '/fr/',
    '/404',
  ]) {
    await page.goto(path);
  }
  await page.goto('/');
  const paths = await stored(page);
  expect(paths.length).toBeGreaterThan(0);
  const allowed =
    /^\/(_astro\/[^?]+|((pcm|fr)\/)?offline\/|favicon\.svg|apple-touch-icon-180\.png)$/;
  expect(paths.filter((path) => !allowed.test(path))).toEqual([]);
});

test('/sw-kill removes the worker and everything it stored', async ({ page }) => {
  await withWorker(page);
  await page.goto('/sw-kill');
  await expect(page.getByTestId('swKill.status')).toHaveText(/are removed/);
  expect(
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length),
  ).toBe(0);
  expect(await page.evaluate(async () => (await caches.keys()).length)).toBe(0);
});
