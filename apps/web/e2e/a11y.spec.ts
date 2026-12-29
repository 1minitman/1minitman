import { expect, test, type Locator, type Page } from '@playwright/test';
import { API_URL, APP_URL } from '../playwright.config';
import {
  answerHealth,
  expectNoAxeFindings,
  expectNoAxeViolations,
  expectNoHorizontalScroll,
  HEALTH,
} from './support';

/**
 * Accessibility and keyboard paths of the pages the billing web app has today: the shell in its
 * three service states, and the fallback of the error boundary. axe finds what a rule can find;
 * the rest of 1MM-STD-04 section 15 (status messages, focus ring, targets, reflow, the brand
 * guide's own contrast floors) is asserted here by hand. Every test runs at phone and desktop
 * widths, in light and dark.
 */

/** A response the screen cannot render, so the error boundary shows its fallback. */
const UNRENDERABLE_HEALTH = { ...HEALTH, environment: {} };

/** Holds the answer to `GET /health` until `release` is called. */
const holdHealth = async (page: Page) => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${API_URL}/health`, async (route) => {
    await held;
    await route.fulfill({
      json: HEALTH,
      headers: {
        'access-control-allow-origin': APP_URL,
        'access-control-allow-credentials': 'true',
      },
    });
  });
  return release;
};

/**
 * WCAG contrast ratio between an element's text colour and the page background. The browser
 * paints both colours to a canvas first, so any CSS colour form reads as plain red, green, blue.
 */
const contrastWithPage = (
  locator: Locator,
  property: 'color' | 'outlineColor' | 'borderTopColor' = 'color',
) =>
  locator.evaluate((element, cssProperty) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('no canvas');
    const luminance = (colour: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data;
      const linear = (channel: number) => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    };
    const front = luminance(getComputedStyle(element)[cssProperty]);
    const back = luminance(getComputedStyle(document.body).backgroundColor);
    return (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05);
  }, property);

const focusedTestId = (page: Page) =>
  page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);

const focusIsOnThePage = (page: Page) =>
  page.evaluate(() => document.activeElement === document.body);

test.describe('accessibility of the shell', () => {
  test('has a language, a title, one main region and one top heading', async ({ page }) => {
    await answerHealth(page, HEALTH);
    await page.goto('/');

    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    // Each page names itself; with no session that is L1 (MOD-03-WEB-01a).
    await expect(page).toHaveTitle('Welcome back · 1minitman');
    await expect(page.getByRole('main')).toHaveCount(1);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.getByRole('heading')).toHaveCount(1);
    // The mark is decoration beside the name: nothing for a screen reader to read twice.
    await expect(page.getByRole('img')).toHaveCount(0);
  });

  test('passes axe while the service is still being checked', async ({ page }) => {
    const release = await holdHealth(page);
    await page.goto('/');

    const status = page.getByTestId('web.status.api');
    await expect(status).not.toBeEmpty();
    await expect(status).not.toContainText(HEALTH.environment);
    await expectNoAxeViolations(page);

    release();
    await expect(status).toContainText(HEALTH.environment);
  });

  test('announces the service state as a status message', async ({ page }) => {
    // WCAG 4.1.3: the line changes without a page load and takes no focus, so it needs a role.
    // The region must be on the page before its text changes, or the change is not announced.
    const release = await holdHealth(page);
    await page.goto('/');

    const status = page.getByRole('status');
    await expect(status).toHaveCount(1);
    await expect(status).toHaveAttribute('data-testid', 'web.status.api');
    const checking = await status.innerText();
    expect(checking.trim()).not.toBe('');

    release();
    await expect(status).toContainText(HEALTH.environment);
    expect(await status.innerText()).not.toBe(checking);
  });

  test('announces a service that cannot be reached in the same region', async ({ page }) => {
    await answerHealth(page, null);
    await page.goto('/');

    const status = page.getByRole('status');
    await expect(status).toHaveCount(1);
    // The failed state is an icon and words, not colour alone.
    await expect(status.locator('svg')).toHaveAttribute('aria-hidden', 'true');
    await expect(status).not.toContainText(HEALTH.environment);
    await expect(status).not.toBeEmpty();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  for (const [name, health] of [
    ['running', HEALTH],
    ['not reachable', null],
  ] as const) {
    test(`meets the contrast floors of the brand guide with the service ${name}`, async ({
      page,
    }) => {
      await answerHealth(page, health);
      await page.goto('/');
      const status = page.getByTestId('web.status.api');
      // Both answered states carry an icon; the state before the answer has none.
      await expect(status.locator('svg')).toBeVisible();

      // 1MM-STD-04 section 15: body text at least 7:1, secondary text at least 4.5:1.
      expect(
        await contrastWithPage(page.getByRole('heading', { level: 1 })),
      ).toBeGreaterThanOrEqual(7);
      expect(await contrastWithPage(page.locator('main > p'))).toBeGreaterThanOrEqual(4.5);
      expect(await contrastWithPage(status.locator('span span'))).toBeGreaterThanOrEqual(7);
      // The signal colour of the state is not text: the icon and the border, at least 3:1.
      expect(await contrastWithPage(status.locator('svg'))).toBeGreaterThanOrEqual(3);
      expect(
        await contrastWithPage(status.locator('> span'), 'borderTopColor'),
      ).toBeGreaterThanOrEqual(3);
    });
  }

  test('the keyboard reaches each sign-in control once, in reading order', async ({ page }) => {
    await answerHealth(page, HEALTH);
    await page.goto('/');
    await expect(page.getByTestId('web.status.api')).toContainText(HEALTH.environment);

    // Focus starts on the page title (MOD-03-WEB-01a); Tab then walks the form and the link.
    // "Forgot password?" sits under the password, as on L1 (MOD-03-WEB-01b).
    const order: (string | null)[] = [];
    for (let stop = 0; stop < 6; stop += 1) {
      await page.keyboard.press('Tab');
      order.push(await focusedTestId(page));
    }
    expect(order).toEqual([
      'signIn.email',
      'signIn.password',
      'signIn.password.toggle',
      'signIn.forgot',
      'signIn.submit',
      'signIn.createAccount',
    ]);
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.closest('main'))).toBeNull();
  });

  for (const [name, health] of [
    ['running', HEALTH],
    ['not reachable', null],
  ] as const) {
    test(`reflows at 320 px wide with the service ${name}`, async ({ page }) => {
      // WCAG 1.4.10: the width of a 1280 px window zoomed to 400%.
      await page.setViewportSize({ width: 320, height: 640 });
      await answerHealth(page, health);
      await page.goto('/');

      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(page.getByTestId('web.status.api')).toBeVisible();
      await expectNoHorizontalScroll(page);
      await expectNoAxeViolations(page);
    });
  }
});

test.describe('accessibility of the error fallback', () => {
  const openFallback = async (page: Page) => {
    await answerHealth(page, UNRENDERABLE_HEALTH);
    await page.goto('/');
    await expect(page.getByTestId('web.error.fallback')).toBeVisible();
  };

  /** From here on the API answers properly, so a reload brings the shell back. */
  const healTheApi = async (page: Page) => {
    await page.unroute(`${API_URL}/health`);
    await answerHealth(page, HEALTH);
  };

  test('is one main region whose message is an alert', async ({ page }) => {
    await openFallback(page);

    await expect(page.getByRole('main')).toHaveCount(1);
    const alert = page.getByRole('main').getByRole('alert');
    await expect(alert).toHaveCount(1);
    await expect(alert).not.toBeEmpty();
    expect(await contrastWithPage(alert)).toBeGreaterThanOrEqual(7);
    // The button says what it does in words.
    await expect(page.getByRole('button')).toHaveCount(1);
    await expect(page.getByRole('button')).toHaveAccessibleName(/\S/);
  });

  // P-1181 (P-1174 sweep, axe best practice `page-has-heading-one`): the message is the page's
  // one h1, and it is still the alert.
  test("P-1181: the message is the page's h1, inside the alert", async ({ page }) => {
    await openFallback(page);

    const heading = page.getByRole('heading', { level: 1 });
    await expect(heading).toHaveCount(1);
    await expect(heading).toHaveText(
      'This page hit a problem on our side. Reload the page to carry on.',
    );
    await expect(page.getByRole('alert').getByRole('heading', { level: 1 })).toHaveCount(1);
    await expectNoAxeFindings(page, ['page-has-heading-one']);
  });

  test('the button is the first and only stop, with a visible focus ring', async ({ page }) => {
    await openFallback(page);

    expect(await focusIsOnThePage(page)).toBe(true);
    await page.keyboard.press('Tab');
    expect(await focusedTestId(page)).toBe('web.error.retry');

    // 1MM-STD-04 section 15: a 2 px ring in the text colour, 2 px off the control, at least 3:1.
    const button = page.getByTestId('web.error.retry');
    const ring = await button.evaluate((element) => {
      const style = getComputedStyle(element);
      return { style: style.outlineStyle, width: style.outlineWidth, offset: style.outlineOffset };
    });
    expect(ring).toEqual({ style: 'solid', width: '2px', offset: '2px' });
    // The ring's colour is eased in over 150 ms with the button's other colours.
    await expect.poll(() => contrastWithPage(button, 'outlineColor')).toBeGreaterThanOrEqual(3);
    // Once the fade is over the ring is the page's own text colour, not a shade on the way.
    await expect
      .poll(() =>
        button.evaluate(
          (element) =>
            getComputedStyle(element).outlineColor === getComputedStyle(document.body).color,
        ),
      )
      .toBe(true);
    await expectNoAxeViolations(page);

    // Nothing else takes focus: the next Tab leaves the page, and Shift+Tab comes back.
    await page.keyboard.press('Tab');
    expect(await focusIsOnThePage(page)).toBe(true);
    await page.keyboard.press('Shift+Tab');
    expect(await focusedTestId(page)).toBe('web.error.retry');
  });

  for (const key of ['Enter', 'Space'] as const) {
    test(`${key} on the button reloads the page`, async ({ page }) => {
      await openFallback(page);
      await healTheApi(page);

      await page.keyboard.press('Tab');
      expect(await focusedTestId(page)).toBe('web.error.retry');
      await page.keyboard.press(key);

      await expect(page.getByTestId('web.status.api')).toContainText(HEALTH.environment);
      await expect(page.getByTestId('web.error.fallback')).toHaveCount(0);
    });
  }

  test('the button is a full-size target', async ({ page }) => {
    await openFallback(page);

    // 1MM-STD-04 section 15: at least 44 by 44 px.
    const box = await page.getByTestId('web.error.retry').boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
  });

  test('reflows at 320 px wide', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await openFallback(page);

    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByTestId('web.error.retry')).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expectNoAxeViolations(page);
  });
});
