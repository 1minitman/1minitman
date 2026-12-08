import { expect, test } from '@playwright/test';
import {
  answerHealth,
  expectNoAxeViolations,
  expectNoHorizontalScroll,
  HEALTH,
  recordOtherHosts,
} from './support';

/** Relative luminance of a CSS `rgb()` colour, 0 (black) to 1 (white). */
const luminance = (rgb: string) => {
  const [r = 0, g = 0, b = 0] = (rgb.match(/[\d.]+/g) ?? []).map(Number);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
};

test.describe('the shell', () => {
  test('renders with the API reachable, in the theme the browser asks for', async ({
    page,
    colorScheme,
  }) => {
    await answerHealth(page, HEALTH);
    await page.goto('/');

    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByTestId('web.status.api')).toContainText(HEALTH.environment);

    // The page background and text are the theme tokens `--bg` and `--fg` of that scheme.
    const colours = await page.evaluate(() => {
      const probe = document.createElement('div');
      document.body.append(probe);
      const resolve = (token: string) => {
        probe.style.color = `var(${token})`;
        return getComputedStyle(probe).color;
      };
      const body = getComputedStyle(document.body);
      const out = {
        background: body.backgroundColor,
        text: body.color,
        bg: resolve('--bg'),
        fg: resolve('--fg'),
      };
      probe.remove();
      return out;
    });
    expect(colours.background).toBe(colours.bg);
    expect(colours.text).toBe(colours.fg);
    const backgroundIsLighter = luminance(colours.background) > luminance(colours.text);
    expect(backgroundIsLighter).toBe(colorScheme === 'light');

    await expectNoHorizontalScroll(page);
    await expectNoAxeViolations(page);
  });

  test('a saved theme choice wins over the browser setting', async ({ page, colorScheme }) => {
    const chosen = colorScheme === 'light' ? 'dark' : 'light';
    await page.addInitScript((theme) => localStorage.setItem('mm-theme', theme), chosen);
    await answerHealth(page, HEALTH);
    await page.goto('/');

    await expect(page.locator('html')).toHaveAttribute('data-theme', chosen);
    const [background, text] = await page.evaluate(() => {
      const body = getComputedStyle(document.body);
      return [body.backgroundColor, body.color];
    });
    expect(luminance(background ?? '') > luminance(text ?? '')).toBe(chosen === 'light');
    await expectNoAxeViolations(page);
  });

  test('says so when the API cannot be reached, and stays usable', async ({ page }) => {
    await answerHealth(page, null);
    await page.goto('/');

    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByTestId('web.status.api')).not.toContainText(HEALTH.environment);
    await expect(page.getByTestId('web.error.fallback')).toHaveCount(0);
    await expectNoAxeViolations(page);
  });

  test('with no Sentry DSN, loads no Sentry code and calls no other host', async ({ page }) => {
    const otherHosts = recordOtherHosts(page);
    const scripts: string[] = [];
    page.on('request', (request) => {
      if (request.resourceType() === 'script') scripts.push(request.url());
    });
    // A response the screen cannot render: the error boundary catches it (see errors.spec.ts).
    await answerHealth(page, { ...HEALTH, environment: {} });
    await page.goto('/');
    await expect(page.getByTestId('web.error.fallback')).toBeVisible();
    await page.waitForLoadState('networkidle');

    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.filter((url) => /sentry/i.test(url))).toEqual([]);
    expect(otherHosts.map((request) => request.url())).toEqual([]);
  });
});
