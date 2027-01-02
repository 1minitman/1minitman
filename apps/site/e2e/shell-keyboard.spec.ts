import { expect, test, type Page } from '@playwright/test';

// The shell (header, footer, theme control) as a visitor uses it: by keyboard, on a phone, with
// a saved theme, with storage blocked and with reduced motion. shell.spec.ts holds the grid of
// locales, widths and themes; this file holds the behaviour.

const LOCALES = [
  { locale: 'en', path: '/' },
  { locale: 'pcm', path: '/pcm/' },
  { locale: 'fr', path: '/fr/' },
] as const;

/** What has the focus: its test id, or its href for a link without one, or its tag. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return 'body';
    return el.dataset.testid ?? el.getAttribute('href') ?? el.tagName.toLowerCase();
  });

/** Every stop the Tab key makes, from the top of the page until the focus leaves it. */
async function tabStops(page: Page, limit = 40) {
  const stops: string[] = [];
  for (let presses = 0; presses < limit; presses += 1) {
    await page.keyboard.press('Tab');
    const stop = await focused(page);
    if (stop === 'body') return stops;
    stops.push(stop);
  }
  throw new Error(`the focus never left the page in ${limit} presses`);
}

const background = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.body).backgroundColor);

const ARIA = {
  System: 'Theme: System. Switch to Light',
  Light: 'Theme: Light. Switch to Dark',
  Dark: 'Theme: Dark. Switch to System',
} as const;

/**
 * Chooses a theme the way a keyboard user does: focus the one button and press Enter until it
 * names the setting wanted (System → Light → Dark, W05). Each press is announced.
 */
async function chooseByKeyboard(page: Page, option: keyof typeof ARIA) {
  const button = page.getByTestId('header.theme');
  await button.focus();
  for (let presses = 0; presses < 3; presses += 1) {
    if ((await button.getAttribute('aria-label')) === ARIA[option]) break;
    await page.keyboard.press('Enter');
  }
  await expect(button).toHaveAttribute('aria-label', ARIA[option]);
  await expect(button).toContainText(option);
}

test.describe('focus order', () => {
  for (const { locale, path } of LOCALES) {
    for (const width of [360, 1440]) {
      test(`${locale} ${width}px: skip link, home, theme, and nothing hidden in between`, async ({
        browser,
      }) => {
        const context = await browser.newContext({ viewport: { width, height: 800 } });
        const page = await context.newPage();
        await page.goto(path);
        // Only links that lead somewhere are built (lib/navigation.ts), so these are all the
        // stops there are until the pages behind the header and footer links exist. The header's
        // language switcher shows from 1024 px; the footer's always (W04). A closed list adds none.
        // The footer's one ready link is the account deletion page (P-1478).
        expect(await tabStops(page)).toEqual([
          '#main',
          'header.brand.home',
          ...(width >= 1024 ? ['header.language.button'] : []),
          'header.theme',
          `${path}delete-account`,
          'footer.language.button',
        ]);
        await expect(page.getByTestId('header.brand.home')).toHaveAttribute('href', path);
        await context.close();
      });
    }
  }

  test('Shift+Tab walks the same stops backwards', async ({ page }) => {
    await page.goto('/');
    await tabStops(page);
    const back: string[] = [];
    for (let presses = 0; presses < 6; presses += 1) {
      await page.keyboard.press('Shift+Tab');
      back.push(await focused(page));
    }
    expect(back).toEqual([
      'footer.language.button',
      '/delete-account',
      'header.theme',
      'header.language.button',
      'header.brand.home',
      '#main',
    ]);
  });

  test('every stop shows the focus ring when reached by keyboard', async ({ page }) => {
    await page.goto('/');
    for (let presses = 0; presses < 5; presses += 1) {
      await page.keyboard.press('Tab');
      const ring = await page.evaluate(() => {
        const style = getComputedStyle(document.activeElement!);
        return `${style.outlineStyle} ${style.outlineWidth}`;
      });
      expect(ring, await focused(page)).toBe('solid 2px');
    }
  });

  test('the skip link is off screen until it has the focus', async ({ page }) => {
    await page.goto('/');
    const skip = page.locator('a[href="#main"]');
    await expect(skip).not.toBeInViewport();
    await page.keyboard.press('Tab');
    await expect(skip).toBeInViewport();
    await expect(skip).toHaveText('Skip to content');
  });

  test('the brand link goes to the home page of the locale', async ({ page }) => {
    await page.goto('/fr/offline');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    expect(await focused(page)).toBe('header.brand.home');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL((url) => url.pathname === '/fr/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
  });
});

test.describe('header on a phone', () => {
  for (const { locale, path } of LOCALES) {
    test(`${locale} 360px: brand and theme control fit side by side`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
      const page = await context.newPage();
      await page.goto(path);
      const brand = (await page.getByTestId('header.brand.home').boundingBox())!;
      const theme = (await page.getByTestId('header.theme').boundingBox())!;
      expect(brand.x).toBeGreaterThanOrEqual(0);
      expect(brand.x + brand.width, 'brand ends before the theme control').toBeLessThanOrEqual(
        theme.x,
      );
      expect(theme.x + theme.width).toBeLessThanOrEqual(360);
      // The control is a full touch target: 44 px high.
      expect(theme.height).toBeGreaterThanOrEqual(44);
      await context.close();
    });
  }

  test('no menu is offered while no page behind it is built', async ({ browser }) => {
    // The header links (How it works, Safety, Plans, Stories, Help) are not ready, so there is
    // no list to open: no navigation landmark and no button that would open an empty menu.
    const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.locator('header nav')).toHaveCount(0);
    // The one button in the header is the theme toggle (W05); nothing opens a menu.
    await expect(page.locator('header button')).toHaveCount(1);
    await expect(page.locator('header button')).toHaveAttribute('data-testid', 'header.theme');
    await expect(page.locator('header [aria-expanded], header [aria-haspopup]')).toHaveCount(0);
    // The footer's navigation holds only its ready link, the account deletion page (P-1478).
    await expect(page.locator('footer nav')).toHaveCount(1);
    await expect(page.locator('footer nav a')).toHaveCount(1);
    await expect(page.locator('footer nav a')).toHaveAttribute('href', '/delete-account');
    await context.close();
  });

  test('the header stays at the top while the page scrolls', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 360, height: 320 } });
    const page = await context.newPage();
    await page.goto('/');
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    const header = (await page.locator('header').boundingBox())!;
    expect(Math.round(header.y)).toBe(0);
    await expect(page.getByTestId('header.theme')).toBeInViewport();
    await context.close();
  });
});

test.describe('theme control by keyboard (W05)', () => {
  test('Dark, Light and System apply at once and are kept', async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: 'light' });
    const page = await context.newPage();
    await page.goto('/');
    const html = page.locator('html');
    const system = await background(page);
    await expect(page.getByTestId('header.theme')).toHaveAttribute('aria-label', ARIA.System);

    await chooseByKeyboard(page, 'Dark');
    await expect(html).toHaveAttribute('data-theme', 'dark');
    expect(await page.evaluate(() => localStorage.getItem('mm-theme'))).toBe('dark');
    const dark = await background(page);
    expect(dark).not.toBe(system);

    await chooseByKeyboard(page, 'Light');
    await expect(html).toHaveAttribute('data-theme', 'light');
    expect(await page.evaluate(() => localStorage.getItem('mm-theme'))).toBe('light');
    expect(await background(page)).toBe(system);

    // System forgets the choice instead of storing a third value.
    await chooseByKeyboard(page, 'System');
    await expect(html).not.toHaveAttribute('data-theme');
    expect(await page.evaluate(() => localStorage.getItem('mm-theme'))).toBeNull();
    await context.close();
  });

  test('a chosen theme beats the system setting, on every page, and the control shows it', async ({
    browser,
  }) => {
    const context = await browser.newContext({ colorScheme: 'dark' });
    const page = await context.newPage();
    await page.goto('/');
    const systemDark = await background(page);
    await chooseByKeyboard(page, 'Light');
    const light = await background(page);
    expect(light).not.toBe(systemDark);

    for (const path of ['/fr/', '/pcm/offline', '/no-such-page', '/sw-kill']) {
      await page.goto(path);
      await expect(page.locator('html'), path).toHaveAttribute('data-theme', 'light');
      await expect(page.getByTestId('header.theme'), path).toHaveAttribute(
        'aria-label',
        ARIA.Light,
      );
      await expect(page.getByTestId('header.theme'), path).toContainText('Light');
      expect(await background(page), path).toBe(light);
    }
    await context.close();
  });

  test('the illustration follows the theme chosen, not only the system', async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: 'dark' });
    const page = await context.newPage();
    await page.goto('/');
    const lightArt = page.locator('img.art-light');
    const darkArt = page.locator('img.art-dark');
    await expect(darkArt).toBeVisible();
    await expect(lightArt).toBeHidden();

    await chooseByKeyboard(page, 'Light');
    await expect(lightArt).toBeVisible();
    await expect(darkArt).toBeHidden();

    await chooseByKeyboard(page, 'Dark');
    await expect(darkArt).toBeVisible();
    await expect(lightArt).toBeHidden();
    await context.close();
  });

  test('with storage blocked the theme still applies, for this visit', async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: 'light' });
    await context.addInitScript(() => {
      const refuse = () => {
        throw new DOMException('blocked', 'SecurityError');
      };
      Object.defineProperty(window, 'localStorage', { get: refuse });
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto('/');
    await expect(page.getByTestId('header.theme')).toHaveAttribute('aria-label', ARIA.System);
    await chooseByKeyboard(page, 'Dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(errors).toEqual([]);

    // Nothing could be saved, so the next page is back on the system theme.
    await page.goto('/fr/');
    await expect(page.locator('html')).not.toHaveAttribute('data-theme');
    expect(errors).toEqual([]);
    await context.close();
  });

  test('one press per step, System → Light → Dark → System, each announced politely', async ({
    page,
  }) => {
    await page.goto('/');
    const button = page.getByTestId('header.theme');
    const status = page.getByTestId('header.theme.status');
    await expect(status).toHaveAttribute('role', 'status');
    await expect(button).toHaveAccessibleName(ARIA.System);
    for (const [name, announced] of [
      ['Light', 'Light theme on'],
      ['Dark', 'Dark theme on'],
      ['System', 'System theme on'],
    ] as const) {
      await button.click();
      await expect(button).toHaveAccessibleName(ARIA[name]);
      await expect(button).toContainText(name);
      await expect(status).toHaveText(announced);
    }
  });

  test('a saved setting is named on the button before any component script runs', async ({
    browser,
  }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto('/');
    // With scripts off only the System state shows; the CSS reads data-theme, not a script.
    await expect(page.locator('#theme .theme-system')).toBeVisible();
    await expect(page.locator('#theme .theme-light')).toBeHidden();
    await expect(page.locator('#theme .theme-dark')).toBeHidden();
    await context.close();

    const saved = await browser.newContext();
    await saved.addInitScript(() => localStorage.setItem('mm-theme', 'dark'));
    const next = await saved.newPage();
    await next.route('**/*.js', (route) => route.abort());
    await next.goto('/');
    await expect(next.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(next.locator('#theme .theme-dark')).toBeVisible();
    await expect(next.locator('#theme .theme-system')).toBeHidden();
    await expect(next.locator('#theme .theme-light')).toBeHidden();
    await saved.close();
  });

  test('a value that is not a theme is ignored', async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: 'light' });
    await context.addInitScript(() => localStorage.setItem('mm-theme', 'sepia'));
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.locator('html')).not.toHaveAttribute('data-theme');
    await context.close();
  });
});

test.describe('reduced motion', () => {
  const durations = (page: Page) =>
    page.evaluate(() => {
      const seconds = (value: string) => Math.max(...value.split(',').map(Number.parseFloat));
      return ['body', 'header', '#theme', 'h1'].map((selector) => {
        const style = getComputedStyle(document.querySelector(selector)!);
        return {
          selector,
          animation: seconds(style.animationDuration),
          transition: seconds(style.transitionDuration),
        };
      });
    });

  test('with the setting on, nothing animates and no transition runs past 150 ms', async ({
    browser,
  }) => {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    const page = await context.newPage();
    await page.goto('/');
    for (const { selector, animation, transition } of await durations(page)) {
      expect(animation, `${selector} animation in seconds`).toBeLessThanOrEqual(0.001);
      expect(transition, `${selector} transition in seconds`).toBeLessThanOrEqual(0.15);
    }
    // The page does not scroll smoothly behind the visitor's back either.
    expect(
      await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior),
    ).toBe('auto');
    await context.close();
  });

  test('with the setting on, a theme change settles within the 150 ms cross-fade', async ({
    browser,
  }) => {
    const context = await browser.newContext({ reducedMotion: 'reduce', colorScheme: 'light' });
    const page = await context.newPage();
    await page.goto('/');
    const before = await background(page);
    await chooseByKeyboard(page, 'Dark');
    // The base rule gives every change a 150 ms fade under this setting [BG §13]: once no
    // transition is running, the page must sit on another background than before.
    await expect
      .poll(() => page.evaluate(() => document.getAnimations().length), { timeout: 1000 })
      .toBe(0);
    expect(await background(page)).not.toBe(before);
    await context.close();
  });
});
