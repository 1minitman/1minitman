import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// What a visitor does on the pages of W38 (offline page, service worker, /sw-kill) and W39
// (not found, server error): keyboard use, JavaScript off, and the life of the worker from an
// update to its removal. errors.spec.ts and offline.spec.ts hold the first checks of each page.

/** The address without its origin, with or without the closing slash a folder page gets. */
const pathOf = (page: Page) => new URL(page.url()).pathname.replace(/(.)\/$/, '$1');

/** Presses Tab until the element with this test id has the focus; fails after `limit` presses. */
async function tabTo(page: Page, testId: string, limit = 30) {
  for (let presses = 0; presses < limit; presses += 1) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(
      () => (document.activeElement as HTMLElement | null)?.dataset.testid ?? null,
    );
    if (focused === testId) return;
  }
  throw new Error(`${testId} was not reached with the Tab key`);
}

test.describe('not found (W39)', () => {
  test('any unknown address, in any locale folder, answers 404 with the page', async ({ page }) => {
    for (const path of ['/fr/no-such-page', '/pcm/a/b/c', '/help/no/such/article', '/404']) {
      const response = await page.goto(path);
      // /404 is the file itself; every other address has no file behind it.
      expect(response?.status(), path).toBe(path === '/404' ? 200 : 404);
      await expect(page.locator('h1')).toHaveText('We can’t find that page.');
      // The address stays as typed: no redirect to a generic error address.
      expect(pathOf(page)).toBe(path);
    }
  });

  test('"Go to home" opens the home page, by keyboard', async ({ page }) => {
    await page.goto('/no-such-page');
    await tabTo(page, 'notFound.home');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL((url) => url.pathname === '/');
    await expect(page.locator('h1')).not.toHaveText('We can’t find that page.');
    await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
  });

  test('the skip link is the first stop and moves to the content', async ({ page }) => {
    await page.goto('/no-such-page');
    await page.keyboard.press('Tab');
    const skip = page.locator('a[href="#main"]');
    await expect(skip).toBeFocused();
    await expect(skip).toBeVisible();
    await page.keyboard.press('Enter');
    expect(new URL(page.url()).hash).toBe('#main');
  });

  test('it reads and links home with JavaScript off', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto('/no-such-page');
    await expect(page.locator('h1')).toHaveText('We can’t find that page.');
    await page.getByTestId('notFound.home').click();
    await expect(page).toHaveURL((url) => url.pathname === '/');
    await context.close();
  });
});

test.describe('server error (W39)', () => {
  test('the page carries no script at all', async ({ page }) => {
    await page.goto('/500');
    await expect(page.locator('script')).toHaveCount(0);
  });

  test('"Try again" asks for the same address again', async ({ page }) => {
    // As the host shows it: the address the visitor asked for, answered with this page.
    await page.goto('/500?from=checkout#step');
    const again = page.waitForRequest(
      (request) => request.isNavigationRequest() && request.url().includes('/500?from=checkout'),
    );
    await page.getByTestId('serverError.retry').click();
    await again;
    await expect(page.locator('h1')).toHaveText('Something on our side broke.');
  });

  test('the keyboard reaches Try again, home and the help address, in that order', async ({
    page,
  }) => {
    await page.goto('/500');
    const order: (string | null)[] = [];
    for (let presses = 0; presses < 3; presses += 1) {
      await page.keyboard.press('Tab');
      order.push(
        await page.evaluate(
          () => (document.activeElement as HTMLElement | null)?.dataset.testid ?? null,
        ),
      );
    }
    expect(order).toEqual(['serverError.retry', 'serverError.home', 'serverError.email']);
    // The focus ring is drawn by the page's own CSS.
    await expect(page.getByTestId('serverError.email')).toHaveCSS('outline-style', 'solid');
  });

  test('"Go to home" opens the home page', async ({ page }) => {
    await page.goto('/500');
    await page.getByTestId('serverError.home').click();
    await expect(page).toHaveURL((url) => url.pathname === '/');
    await expect(page.locator('h1')).not.toHaveText('Something on our side broke.');
  });

  test('the emergency line is on the page', async ({ page }) => {
    await page.goto('/500');
    await expect(page.getByTestId('emergency.note')).toContainText('call 112');
  });
});

test.describe('offline page (W38)', () => {
  test('the keyboard reaches "Try again", and offline it answers in a live region', async ({
    browser,
  }) => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    await page.goto('/pcm/offline');
    await expect(page.locator('html')).toHaveAttribute('lang', 'pcm');
    await context.setOffline(true);

    await tabTo(page, 'offline.retry');
    await page.keyboard.press('Enter');
    const status = page.getByTestId('offline.status');
    await expect(status).toHaveAttribute('role', 'status');
    await expect(status).toHaveText('Still offline. We’ll keep this page ready.');
    // The page did not reload into a browser error.
    await expect(page.locator('h1')).toHaveText('You’re offline');
    await context.close();
  });

  test('with JavaScript off, "Try again" is a link to the same address', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto('/fr/offline');
    const again = page.waitForRequest(
      (request) => request.isNavigationRequest() && request.url().includes('/fr/offline'),
    );
    await page.getByTestId('offline.retry').click();
    await again;
    await expect(page.locator('h1')).toHaveText('You’re offline');
    expect(pathOf(page)).toBe('/fr/offline');
    await context.close();
  });

  test('the emergency line is on the page in every locale', async ({ page }) => {
    for (const path of ['/offline', '/pcm/offline', '/fr/offline']) {
      await page.goto(path);
      await expect(page.getByTestId('emergency.note'), path).toContainText('112');
    }
  });
});

test.describe('/sw-kill (W38)', () => {
  for (const width of [360, 1440]) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${width}px ${theme}`, async ({ browser }) => {
        const context = await browser.newContext({
          viewport: { width, height: 800 },
          colorScheme: theme,
        });
        const page = await context.newPage();
        await page.goto('/sw-kill');
        await expect(page.locator('h1')).toHaveText('Offline copy removed');
        await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
        // Nothing was saved on this device, and the page still finishes.
        await expect(page.getByTestId('swKill.status')).toHaveText(/are removed/);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, 'horizontal overflow in px').toBeLessThanOrEqual(0);
        const { violations } = await new AxeBuilder({ page }).analyze();
        expect(
          violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`),
        ).toEqual([]);
        await context.close();
      });
    }
  }

  test('the result is announced in a live region', async ({ page }) => {
    await page.goto('/sw-kill');
    const status = page.getByTestId('swKill.status');
    await expect(status).toHaveAttribute('role', 'status');
    await expect(status).toHaveText(
      'The pages saved on this device are removed. The site now loads fresh from the network.',
    );
  });

  test('with JavaScript off it says what to do', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    const response = await page.goto('/sw-kill');
    // Nothing ran, so the page must not claim the copy is removed.
    await expect(page.getByTestId('swKill.status')).toHaveText(
      'Removing the pages saved on this device…',
    );
    // The test browser stops scripts without telling the parser, so it does not draw <noscript>
    // the way a browser with JavaScript switched off does; the text is checked in the page sent.
    expect(await response?.text()).toMatch(
      /<noscript>\s*<p[^>]*>Turn on JavaScript to remove the pages saved on this device\.<\/p>\s*<\/noscript>/,
    );
    await context.close();
  });
});

test.describe('the life of the service worker (W38)', () => {
  // Local build only: a deployed preview sits behind a sign-in that the worker cannot pass.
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

  test('a new version drops what the last one stored and keeps the help articles read', async ({
    page,
  }) => {
    // /sw-kill registers no worker, so the device can be given an earlier version's stores first.
    await page.goto('/sw-kill');
    await expect(page.getByTestId('swKill.status')).toHaveText(/are removed/);
    await page.evaluate(async () => {
      for (const name of ['shell-earlier', 'assets-earlier', 'help']) {
        const cache = await caches.open(name);
        await cache.put(`/${name}-entry`, new Response('kept from before'));
      }
    });

    await withWorker(page);
    const names = await page.evaluate(() => caches.keys());
    expect(names).not.toContain('shell-earlier');
    expect(names).not.toContain('assets-earlier');
    expect(names).toContain('help');
    expect(await page.evaluate(async () => Boolean(await caches.match('/help-entry')))).toBe(true);
  });

  test('offline, the worker never answers for /sw-kill', async ({ page, context }) => {
    await withWorker(page);
    await context.setOffline(true);
    // Not the offline page: the browser's own error, so a broken worker cannot hide this page.
    await expect(page.goto('/sw-kill')).rejects.toThrow(/ERR_INTERNET_DISCONNECTED/);
  });

  test('offline, the offline page opens at its own address and under an unknown one', async ({
    page,
    context,
  }) => {
    await withWorker(page);
    await context.setOffline(true);

    await page.goto('/offline');
    await expect(page.locator('h1')).toHaveText('You’re offline');
    await page.goto('/pcm/no-such-page');
    await expect(page.locator('h1')).toHaveText('You’re offline');
    await expect(page.locator('html')).toHaveAttribute('lang', 'pcm');
    // The address the visitor asked for stays, so "Try again" asks for that page.
    expect(pathOf(page)).toBe('/pcm/no-such-page');
    await expect(page.getByTestId('emergency.note')).toBeVisible();
  });

  test('after /sw-kill nothing answers offline; the next visit brings the worker back', async ({
    page,
    context,
  }) => {
    await withWorker(page);
    await page.goto('/sw-kill');
    await expect(page.getByTestId('swKill.status')).toHaveText(/are removed/);

    await context.setOffline(true);
    await expect(page.goto('/how-it-works')).rejects.toThrow(/ERR_INTERNET_DISCONNECTED/);

    await context.setOffline(false);
    await withWorker(page);
    await context.setOffline(true);
    await page.goto('/how-it-works');
    await expect(page.locator('h1')).toHaveText('You’re offline');
  });
});
