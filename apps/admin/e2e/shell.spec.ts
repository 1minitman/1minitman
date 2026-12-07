import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import { fontsReady } from './support/fonts';

type Environment = 'local' | 'dev' | 'demo' | 'staging' | 'production';

// The shell reads GET /health only (stage A). The API is answered here, so no server is needed.
const openShell = async (
  page: Page,
  path = '/overview',
  options: { theme?: 'light' | 'dark'; environment?: Environment | 'down' } = {},
) => {
  const environment = options.environment ?? 'staging';
  await page.addInitScript(({ theme }) => {
    if (theme) localStorage.setItem('mm-theme', theme);
  }, options);
  await page.route('http://localhost:4000/health', (route) =>
    environment === 'down'
      ? route.abort()
      : route.fulfill({
          json: {
            status: 'ok',
            service: 'api',
            version: '0.1.0',
            environment,
            time: '2026-01-01T00:00:00.000Z',
          },
          headers: { 'access-control-allow-origin': '*' },
        }),
  );
  await page.route('http://localhost:4000/ready', (route) =>
    environment === 'down'
      ? route.abort()
      : route.fulfill({
          json: {
            status: 'ready',
            checks: {
              database: { status: 'up', latency_ms: 2 },
              redis: { status: 'up', latency_ms: 1 },
            },
          },
          headers: { 'access-control-allow-origin': '*' },
        }),
  );
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
};

test.describe('accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    for (const width of WIDTHS) {
      test(`shell has no axe violations in ${theme} at ${width} px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await openShell(page, '/safety/cases', { theme });
        await expect(page.getByTestId('shell.environment.badge')).toHaveAttribute(
          'data-environment',
          'staging',
        );
        expect(await violations(page)).toEqual([]);

        // The navigation as this width shows it: drawer below 1024 px, rail or full above.
        if (width < 1024) {
          await page.getByTestId('shell.menu.open').click();
          await expect(page.getByTestId('shell.nav.drawer')).toBeVisible();
          expect(await violations(page)).toEqual([]);
          await page.keyboard.press('Escape');
        }

        await page.getByTestId('shell.palette.open').click();
        await expect(page.getByTestId('shell.palette')).toBeVisible();
        expect(await violations(page)).toEqual([]);
        await page.keyboard.press('Escape');

        await page.goto('/account/preferences');
        await expect(page.getByRole('heading', { level: 1, name: 'Preferences' })).toBeVisible();
        expect(await violations(page)).toEqual([]);
      });
    }

    test(`shortcut help and the offline bar have no axe violations in ${theme}`, async ({
      page,
      context,
    }) => {
      await openShell(page, '/overview', { theme });
      await page.keyboard.press('?');
      await expect(page.getByTestId('shell.shortcuts')).toBeVisible();
      expect(await violations(page)).toEqual([]);
      await page.keyboard.press('Escape');
      await context.setOffline(true);
      await expect(page.getByText("You're offline. Changes are paused.")).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });
  }
});

test.describe('landmarks and frame', () => {
  test('skip link is first, then header, navigation "Main" and main', async ({ page }) => {
    await openShell(page);
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('main')).toBeFocused();
    await expect(page.getByRole('banner')).toHaveCount(1);
    await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(1);
    await expect(page.getByRole('main')).toHaveCount(1);
    const bar = await page.getByRole('banner').boundingBox();
    expect(bar?.height).toBe(56);
  });

  test('the brand opens the overview', async ({ page }) => {
    await openShell(page, '/members');
    await page.getByTestId('shell.brand.home').click();
    await expect(page).toHaveURL(/\/overview$/);
  });

  test('navigation is 256 px at 1280, a 64 px rail at 1024 and a drawer below', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openShell(page, '/safety/cases');
    const nav = page.getByTestId('shell.nav');
    expect((await nav.boundingBox())?.width).toBe(256);
    await expect(page.getByTestId('shell.menu.open')).toHaveCount(0);

    await page.setViewportSize({ width: 1024, height: 800 });
    await expect(nav).toHaveAttribute('data-rail', 'true');
    expect((await nav.boundingBox())?.width).toBe(64);
    await expect(nav.getByRole('link')).toHaveCount(0);
    const railButton = nav.getByRole('button', { name: 'Members' });
    await expect(railButton).toHaveAttribute('aria-haspopup', 'dialog');
    await expect(railButton).not.toHaveAttribute('aria-expanded');

    await page.setViewportSize({ width: 768, height: 800 });
    await expect(nav).toHaveCount(0);
    await expect(page.getByTestId('shell.menu.open')).toBeVisible();
  });

  test('the rail opens the full navigation with the chosen group open', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    await openShell(page);
    await page.getByTestId('shell.nav').getByRole('button', { name: 'Revenue' }).click();
    const drawer = page.getByTestId('shell.nav.drawer');
    await expect(drawer.getByRole('link', { name: 'Refunds' })).toBeVisible();
    await drawer.getByRole('link', { name: 'Refunds' }).click();
    await expect(page).toHaveURL(/\/revenue\/refunds$/);
    await expect(drawer).toHaveCount(0);
  });

  test('the navigation can be folded to the rail at 1280 and the choice is kept', async ({
    page,
  }) => {
    await openShell(page);
    await page.getByTestId('shell.nav.rail-toggle').click();
    await expect(page.getByTestId('shell.nav')).toHaveAttribute('data-rail', 'true');
    await page.reload();
    await expect(page.getByTestId('shell.nav')).toHaveAttribute('data-rail', 'true');
    await page.getByTestId('shell.nav.rail-toggle').click();
    expect((await page.getByTestId('shell.nav').boundingBox())?.width).toBe(256);
  });

  test('group headings are buttons with aria-expanded; the current page is marked', async ({
    page,
  }) => {
    await openShell(page, '/safety/cases');
    const nav = page.getByTestId('shell.nav');
    const safety = nav.getByRole('button', { name: 'Trust & Safety' });
    await expect(safety).toHaveAttribute('aria-expanded', 'true');
    await expect(nav.getByRole('link', { name: 'Cases' })).toHaveAttribute('aria-current', 'page');
    await safety.click();
    await expect(safety).toHaveAttribute('aria-expanded', 'false');
    await expect(nav.getByRole('link', { name: 'Cases' })).toHaveCount(0);
    const revenue = nav.getByRole('button', { name: 'Revenue' });
    await expect(revenue).toHaveAttribute('aria-expanded', 'false');
    await revenue.click();
    await expect(nav.getByRole('link', { name: 'Refunds' })).toBeVisible();
  });

  test('the drawer below 1024 px traps focus, closes on Esc and returns focus to Menu', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await openShell(page, '/safety/cases');
    const menu = page.getByTestId('shell.menu.open');
    await menu.click();
    const drawer = page.getByRole('dialog', { name: 'Main' });
    await expect(drawer.getByRole('link', { name: 'Cases' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    for (let index = 0; index < 40; index += 1) await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(
      true,
    );
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(menu).toBeFocused();

    await menu.click();
    await drawer.getByRole('button', { name: 'Members' }).click();
    await drawer.getByRole('link', { name: 'Member directory' }).click();
    await expect(page).toHaveURL(/\/members$/);
    await expect(drawer).toHaveCount(0);
  });

  test('no page scrolls sideways at any width', async ({ page }) => {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      await openShell(page, '/safety/cases');
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
  });
});

test.describe('breadcrumbs, title and environment', () => {
  test('breadcrumbs are Group › Module, and one link back below 1024 px', async ({ page }) => {
    await openShell(page, '/safety/cases');
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumbs' });
    await expect(crumbs.getByRole('link', { name: 'Trust & Safety' })).toBeVisible();
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText('Cases');
    await page.setViewportSize({ width: 768, height: 800 });
    await expect(crumbs.getByRole('link', { name: 'Back to Trust & Safety' })).toBeVisible();
    await expect(crumbs.locator('[aria-current="page"]')).toBeHidden();
  });

  test('the overview has no breadcrumbs', async ({ page }) => {
    await openShell(page);
    await expect(page.getByRole('navigation', { name: 'Breadcrumbs' })).toHaveCount(0);
  });

  for (const [environment, title] of [
    ['staging', '[STAGING] Cases · 1minitman admin'],
    ['local', '[LOCAL] Cases · 1minitman admin'],
    ['demo', '[DEMO] Cases · 1minitman admin'],
    ['production', 'Cases · 1minitman admin'],
  ] as const) {
    test(`${environment}: badge and tab title`, async ({ page }) => {
      await openShell(page, '/safety/cases', { environment });
      await expect(page.getByTestId('shell.environment.badge')).toHaveAttribute(
        'data-environment',
        environment,
      );
      await expect(page).toHaveTitle(title);
    });
  }

  test('with the API unreachable the shell still works and says so', async ({ page }) => {
    await openShell(page, '/overview', { environment: 'down' });
    await expect(page.getByTestId('shell.environment.badge')).toHaveAttribute(
      'data-environment',
      'unknown',
    );
    await expect(page.getByTestId('overview.status.api')).toHaveText('Not reachable');
    await expect(page).toHaveTitle('Overview · 1minitman admin');
  });

  test('an unknown path says so inside the shell', async ({ page }) => {
    await openShell(page, '/nowhere');
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    await expect(page.getByTestId('shell.nav')).toBeVisible();
  });
});

test.describe('command palette', () => {
  test('Ctrl + K opens it; typing filters; arrows and Enter open a page', async ({ page }) => {
    await openShell(page);
    await page.keyboard.press('Control+k');
    const palette = page.getByTestId('shell.palette');
    const input = palette.getByRole('combobox', { name: 'Search pages' });
    await expect(input).toBeFocused();
    await expect(palette.getByRole('option')).toHaveCount(29);
    await input.fill('audit');
    await expect(palette.getByRole('option')).toHaveCount(1);
    await input.fill('re');
    const first = palette.getByRole('option').first();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowDown');
    await expect(palette.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowUp');
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await input.fill('member dir');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/members$/);
    await expect(palette).toHaveCount(0);
  });

  test('no match says so; Esc closes and returns focus; it reopens empty', async ({ page }) => {
    await openShell(page);
    const opener = page.getByTestId('shell.palette.open');
    await opener.click();
    const palette = page.getByTestId('shell.palette');
    const status = palette.getByTestId('shell.palette.status');
    await expect(status).toHaveText('Pages found: 29');
    await palette.getByRole('combobox').fill('audit');
    await expect(status).toHaveText('Pages found: 1');
    await palette.getByRole('combobox').fill('zzzz');
    await expect(status).toHaveText('No page matches "zzzz".');
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    await expect(opener).toBeFocused();
    await opener.click();
    await expect(palette.getByRole('combobox')).toHaveValue('');
  });

  test('it lists pages only: no option that changes anything', async ({ page }) => {
    await openShell(page);
    await page.keyboard.press('Control+k');
    const palette = page.getByTestId('shell.palette');
    await expect(palette.getByRole('button')).toHaveCount(0);
    await palette.getByRole('option', { name: /Audit log/ }).click();
    await expect(page).toHaveURL(/\/access\/audit$/);
  });
});

test.describe('keyboard shortcuts', () => {
  test('"g" then a key goes to the page', async ({ page }) => {
    await openShell(page);
    for (const [key, url] of [
      ['m', /\/members$/],
      ['b', /\/safety\/badges$/],
      ['r', /\/safety\/cases$/],
      ['s', /\/support\/inbox$/],
      ['a', /\/access\/approvals$/],
      ['o', /\/overview$/],
    ] as const) {
      await page.keyboard.press('g');
      await page.keyboard.press(key);
      await expect(page).toHaveURL(url);
    }
  });

  test('"?" lists the shortcuts; single keys never fire while typing', async ({ page }) => {
    await openShell(page);
    await page.keyboard.press('?');
    const help = page.getByTestId('shell.shortcuts');
    await expect(help.getByRole('rowheader', { name: 'Go to Members' })).toBeVisible();
    await page.keyboard.press('Escape');

    await page.keyboard.press('Control+k');
    await page.getByTestId('shell.palette').getByRole('combobox').fill('g m ?');
    await expect(help).toHaveCount(0);
    await expect(page).toHaveURL(/\/overview$/);
  });

  test('single-key shortcuts can be turned off, and the choice is kept', async ({ page }) => {
    await openShell(page, '/account/preferences');
    await page.getByTestId('preferences.single-key').getByRole('button', { name: 'Off' }).click();
    await page.keyboard.press('g');
    await page.keyboard.press('m');
    await page.keyboard.press('?');
    await expect(page).toHaveURL(/\/account\/preferences$/);
    await expect(page.getByTestId('shell.shortcuts')).toHaveCount(0);

    await page.reload();
    await expect(
      page.getByTestId('preferences.single-key').getByRole('button', { name: 'Off' }),
    ).toHaveAttribute('aria-pressed', 'true');
    // Ctrl + K is not a single key: it still works.
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('shell.palette')).toBeVisible();
  });

  test('"j" and "k" move between the rows of a list', async ({ page }) => {
    await page.goto('/_design');
    await expect(page.getByRole('heading', { level: 1, name: 'Design gallery' })).toBeVisible();
    const rows = page.locator('main tr[data-row]');
    await page.keyboard.press('j');
    await expect(rows.nth(0)).toBeFocused();
    await page.keyboard.press('j');
    await expect(rows.nth(1)).toBeFocused();
    await page.keyboard.press('k');
    await expect(rows.nth(0)).toBeFocused();
  });
});

test.describe('focus', () => {
  test('a new page moves focus to its heading: link, shortcut and palette', async ({ page }) => {
    await openShell(page, '/safety/cases');
    await page.getByTestId('shell.nav').getByRole('link', { name: 'Appeals' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Appeals' })).toBeFocused();

    await page.keyboard.press('g');
    await page.keyboard.press('m');
    await expect(page.getByRole('heading', { level: 1, name: 'Member directory' })).toBeFocused();

    await page.keyboard.press('Control+k');
    await page.getByTestId('shell.palette').getByRole('combobox').fill('audit');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeFocused();
  });

  test('the first page load leaves focus alone', async ({ page }) => {
    await openShell(page);
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('BODY');
  });

  test('single keys do nothing while a dialog or the drawer is open', async ({ page }) => {
    await openShell(page);
    await page.getByTestId('shell.shortcuts.open').click();
    const help = page.getByTestId('shell.shortcuts');
    await help.getByRole('button', { name: 'Close' }).focus();
    await page.keyboard.press('g');
    await page.keyboard.press('m');
    await expect(page).toHaveURL(/\/overview$/);
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');

    await page.setViewportSize({ width: 375, height: 800 });
    await page.getByTestId('shell.menu.open').click();
    await page.getByRole('button', { name: 'Close menu' }).focus();
    await page.keyboard.press('?');
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await expect(page.getByTestId('shell.shortcuts')).toHaveCount(0);
    await expect(page).toHaveURL(/\/overview$/);
  });
});

test.describe('preferences and states', () => {
  test('theme and density are chosen on the Preferences page and kept', async ({ page }) => {
    await openShell(page, '/account/preferences');
    await page.getByTestId('preferences.theme').getByRole('button', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.getByTestId('preferences.density').getByRole('button', { name: 'Compact' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
  });

  test('the offline bar shows while the browser is offline and goes when it is back', async ({
    page,
    context,
  }) => {
    await openShell(page);
    const bar = page.getByText("You're offline. Changes are paused.");
    await expect(bar).toHaveCount(0);
    await context.setOffline(true);
    await expect(bar).toBeVisible();
    await context.setOffline(false);
    await expect(bar).toHaveCount(0);
  });
});
