import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { CONFIG_PATH, stubConfig } from './config-stub';

// The M1 shell [WEB §7]: every locale, at the four widths of 1MM-STD-01 §3.6, in both themes.
const LOCALES = [
  { locale: 'en', path: '/' },
  { locale: 'pcm', path: '/pcm/' },
  { locale: 'fr', path: '/fr/' },
] as const;
const WIDTHS = [360, 600, 1024, 1440] as const;
const THEMES = ['light', 'dark'] as const;

/** Collects what a strict Content-Security-Policy would report, and every request made. */
function watch(page: Page) {
  const problems: string[] = [];
  const requests: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('request', (request) => requests.push(request.url()));
  return { problems, requests };
}

for (const { locale, path } of LOCALES) {
  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      test(`shell ${locale} ${width}px ${theme}`, async ({ browser, baseURL }) => {
        const context = await browser.newContext({
          viewport: { width, height: 800 },
          colorScheme: theme,
        });
        await stubConfig(context);
        const page = await context.newPage();
        const { problems, requests } = watch(page);
        await page.goto(path);
        // Fonts are the last thing the page fetches; nothing else loads after them.
        await page.evaluate(() => document.fonts.ready);

        await expect(page.locator('html')).toHaveAttribute('lang', locale);
        await expect(page.locator('h1')).toBeVisible();

        // No horizontal scroll [WEB §4.0].
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, 'horizontal overflow in px').toBeLessThanOrEqual(0);

        // Zero third-party requests before consent [WEB §3.10]. The one call elsewhere is the
        // website's own API, at the address the build names (W06): its config, nothing more.
        const origin = new URL(baseURL!).origin;
        const api = await page.getByTestId('banner').getAttribute('data-api-url');
        const config = new URL(CONFIG_PATH, api!).href;
        expect(requests.filter((url) => new URL(url).origin !== origin && url !== config)).toEqual(
          [],
        );

        // Nothing blocked by the Content-Security-Policy, no script error.
        expect(problems).toEqual([]);

        // axe: 0 violations [WEB §4.0].
        const { violations } = await new AxeBuilder({ page }).analyze();
        expect(
          violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`),
        ).toEqual([]);

        await context.close();
      });
    }
  }
}

test('a saved theme is applied before first paint, under the policy', async ({ browser }) => {
  // The system says light, the visitor chose dark: the hashed inline script must run.
  const context = await browser.newContext({ colorScheme: 'light' });
  await context.addInitScript(() => localStorage.setItem('mm-theme', 'dark'));
  await stubConfig(context);
  const page = await context.newPage();
  const { problems } = watch(page);
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(problems).toEqual([]);
  await context.close();
});

test('the theme control works with external scripts only', async ({ page }) => {
  await page.goto('/');
  await page.locator('#theme').click();
  await page.locator('#theme').click();
  await expect(page.getByTestId('header.theme.status')).toHaveText('Dark theme on');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('the page reads with JavaScript off', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.locator('h1')).toBeVisible();
  await expect(page.locator('main')).toBeVisible();
  await context.close();
});

test('the policy blocks an injected inline script', async ({ page }) => {
  await page.goto('/');
  const blocked = await page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        document.addEventListener('securitypolicyviolation', (event) =>
          resolve(event.violatedDirective),
        );
        const script = document.createElement('script');
        script.textContent = 'window.__injected = true';
        document.head.append(script);
        setTimeout(() => resolve('not blocked'), 1000);
      }),
  );
  expect(blocked).toContain('script-src');
  expect(await page.evaluate(() => '__injected' in window)).toBe(false);
});
