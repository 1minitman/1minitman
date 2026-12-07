import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

// W39 (not found, server error) and the offline page of W38, at the narrowest and widest
// widths in both themes. The shell tests cover the full grid of widths.
const PAGES = [
  { name: 'not found', path: '/no-such-page', heading: 'We can’t find that page.' },
  { name: 'server error', path: '/500', heading: 'Something on our side broke.' },
  { name: 'offline', path: '/offline', heading: 'You’re offline' },
  { name: 'offline (fr)', path: '/fr/offline', heading: 'You’re offline' },
];

for (const { name, path, heading } of PAGES) {
  for (const width of [360, 1440]) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${name} ${width}px ${theme}`, async ({ browser }) => {
        const context = await browser.newContext({
          viewport: { width, height: 800 },
          colorScheme: theme,
          serviceWorkers: 'block',
        });
        const page = await context.newPage();
        await page.goto(path);
        await expect(page.locator('h1')).toHaveText(heading);
        await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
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
}

test('the not-found page links home', async ({ page }) => {
  const response = await page.goto('/no-such-page');
  expect(response?.status()).toBe(404);
  await expect(page.getByTestId('notFound.home')).toHaveAttribute('href', '/');
});

test('the server-error page renders with everything else unreachable', async ({ browser }) => {
  // Under 20 KB in all [WEB W39].
  expect(statSync(fileURLToPath(new URL('../dist/500.html', import.meta.url))).size).toBeLessThan(
    20_000,
  );

  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  const others: string[] = [];
  // The API, the CMS and every other file of the site are down: only the page itself answers.
  await page.route('**/*', (route) => {
    if (route.request().isNavigationRequest()) return route.continue();
    others.push(route.request().url());
    return route.abort();
  });
  await page.goto('/500');
  await expect(page.locator('h1')).toHaveText('Something on our side broke.');
  // Styled by its own CSS: the button is a filled block, not a bare link.
  await expect(page.getByTestId('serverError.retry')).toHaveCSS('font-weight', '700');
  await expect(page.getByTestId('serverError.email')).toHaveAttribute(
    'href',
    'mailto:help@1minitman.com',
  );
  // It asked for nothing else, favicon aside (a browser asks for that by itself).
  expect(others.filter((url) => !url.endsWith('/favicon.ico'))).toEqual([]);
  await context.close();
});
