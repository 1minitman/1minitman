import { expect, test, type Page } from '@playwright/test';
import { openShell } from './support/shell';

// Journeys through the stage A shell that the frame tests in shell.spec.ts do not walk:
// every navigation item, history, focus order, theme, reduced motion, and failures.

const nav = (page: Page) => page.getByTestId('shell.nav');

/** Opens every navigation group that is closed, so every item is in the page. */
const openEveryGroup = async (page: Page) => {
  const closed = nav(page).locator('button[aria-expanded="false"]');
  while ((await closed.count()) > 0) await closed.first().click();
};

/** The focused element's test id, else its label or text: enough to read a tab order. */
const focusedName = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    if (!element || element === document.body) return '(nothing)';
    return (
      element.getAttribute('data-testid') ??
      element.getAttribute('aria-label') ??
      element.textContent?.replace(/\s+/g, ' ').trim() ??
      element.tagName
    );
  });

const tabOrder = async (page: Page, count: number) => {
  const names: string[] = [];
  for (let step = 0; step < count; step += 1) {
    await page.keyboard.press('Tab');
    names.push(await focusedName(page));
  }
  return names;
};

test.describe('navigation', () => {
  test('every navigation item opens its page: heading, tab title, current mark, focus', async ({
    page,
  }) => {
    test.slow();
    // Starts away from the first item, so every item is a move to a new page.
    await openShell(page, '/account/preferences');
    await openEveryGroup(page);
    const items = await nav(page)
      .getByRole('link')
      .evaluateAll((links) =>
        links.map((link) => ({
          name: link.textContent?.trim() ?? '',
          href: link.getAttribute('href') ?? '',
        })),
      );
    expect(items).toHaveLength(50);
    expect(new Set(items.map((item) => item.href)).size).toBe(50);
    // A page that is built names itself as its board does (A03b: the item "Sessions &
    // security" opens the page "Sessions"); a page still to come carries the item's name.
    const headings: Record<string, string> = {
      '/access/sessions': 'Sessions',
      '/platform/flags': 'Flags',
      // A27 (P-0741): the item "Inbox" in the Support group opens the page "Support inbox".
      '/support/inbox': 'Support inbox',
      // A21 (P-1209): the item "Plans and prices" opens its first tab, the page "Plans".
      '/revenue/plans': 'Plans',
    };

    for (const item of items) {
      await openEveryGroup(page);
      await nav(page).getByRole('link', { name: item.name, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${item.href}$`));
      const heading = page.getByRole('heading', { level: 1 });
      const title = headings[item.href] ?? item.name;
      await expect(heading).toHaveText(title);
      await expect(heading).toBeFocused();
      await expect(page).toHaveTitle(`[STAGING] ${title} · 1minitman admin`);
      const current = nav(page).locator('[aria-current="page"]');
      await expect(current).toHaveCount(1);
      await expect(current).toHaveText(item.name);
    }
  });

  test('Back and Forward move between pages; the current mark and focus follow', async ({
    page,
  }) => {
    await openShell(page);
    await page.keyboard.press('g');
    await page.keyboard.press('m');
    await expect(page).toHaveURL(/\/members$/);
    await page.keyboard.press('g');
    await page.keyboard.press('r');
    await expect(page).toHaveURL(/\/safety\/cases$/);
    const heading = page.getByRole('heading', { level: 1 });
    const current = nav(page).locator('[aria-current="page"]');

    await page.goBack();
    await expect(page).toHaveURL(/\/members$/);
    await expect(heading).toHaveText('Member directory');
    await expect(heading).toBeFocused();
    await expect(current).toHaveText('Member directory');

    await page.goForward();
    await expect(page).toHaveURL(/\/safety\/cases$/);
    await expect(heading).toBeFocused();
    await expect(current).toHaveCount(1);
    await expect(current).toHaveAttribute('href', '/safety/cases');
  });

  test('a group opens and closes with Enter and with Space, and stays as left', async ({
    page,
  }) => {
    await openShell(page);
    const members = page.getByTestId('shell.nav.group.members');
    await members.focus();
    await expect(members).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Enter');
    await expect(members).toHaveAttribute('aria-expanded', 'true');
    await expect(nav(page).getByRole('link', { name: 'Member directory' })).toBeVisible();
    await page.keyboard.press('Space');
    await expect(members).toHaveAttribute('aria-expanded', 'false');
    await expect(nav(page).getByRole('link', { name: 'Member directory' })).toHaveCount(0);

    // The current page's group can be closed, and a move inside the console does not reopen it.
    const overview = page.getByTestId('shell.nav.group.overview');
    await expect(overview).toHaveAttribute('aria-expanded', 'true');
    await overview.click();
    await expect(overview).toHaveAttribute('aria-expanded', 'false');
    await page.getByTestId('shell.user.open').click();
    await page.getByTestId('shell.user.preferences').click();
    await expect(page).toHaveURL(/\/account\/preferences$/);
    await expect(overview).toHaveAttribute('aria-expanded', 'false');
  });
});

test.describe('focus order', () => {
  test('at 1280 px: skip link, brand, search, palette, shortcuts, help, bell, user menu, navigation, page', async ({
    page,
  }) => {
    await openShell(page, '/account/preferences');
    expect(await tabOrder(page, 9)).toEqual([
      'Skip to content',
      'shell.brand.home',
      'shell.search',
      'shell.palette.open',
      'shell.shortcuts.open',
      'shell.help',
      'shell.bell',
      'shell.user.open',
      'shell.nav.group.overview',
    ]);
    // After the navigation comes the page, never the top bar again.
    const inNav = () => page.evaluate(() => !!document.activeElement?.closest('nav'));
    let steps = 0;
    while ((await inNav()) && steps < 40) {
      await page.keyboard.press('Tab');
      steps += 1;
    }
    expect(await page.evaluate(() => !!document.activeElement?.closest('main'))).toBe(true);
  });

  test('at 375 px: skip link, Menu, brand, palette, help, bell, user menu, then the page', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await openShell(page, '/account/preferences');
    expect(await tabOrder(page, 7)).toEqual([
      'Skip to content',
      'shell.menu.open',
      'shell.brand.home',
      'shell.palette.open',
      'shell.help',
      'shell.bell',
      'shell.user.open',
    ]);
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('main'))).toBe(true);
  });

  test('a page whose code loads on its first visit still gets focus on its heading', async ({
    page,
  }) => {
    // Preferences and Overview are separate files, each fetched the first time it is opened.
    await openShell(page, '/account/preferences');
    await page.getByTestId('shell.brand.home').click();
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeFocused();
    await page.getByTestId('shell.user.open').click();
    await page.getByTestId('shell.user.preferences').click();
    await expect(page.getByRole('heading', { level: 1, name: 'Preferences' })).toBeFocused();
  });

  test('every top bar control shows a focus ring from the keyboard', async ({ page }) => {
    await openShell(page);
    await page.keyboard.press('Tab');
    for (let step = 0; step < 6; step += 1) {
      await page.keyboard.press('Tab');
      const ring = await page.evaluate(() => {
        const style = getComputedStyle(document.activeElement!);
        return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
      });
      expect(ring.style, await focusedName(page)).toBe('solid');
      expect(ring.width).toBeGreaterThanOrEqual(2);
    }
  });

  test('a dialog opened from its button gives focus back to that button', async ({ page }) => {
    await openShell(page);
    for (const [button, dialog] of [
      ['shell.shortcuts.open', 'shell.shortcuts'],
      ['shell.palette.open', 'shell.palette'],
    ] as const) {
      await page.getByTestId(button).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId(dialog)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId(dialog)).toHaveCount(0);
      await expect(page.getByTestId(button)).toBeFocused();
    }
  });

  test('Tab stays inside the command palette while it is open', async ({ page }) => {
    await openShell(page);
    await page.keyboard.press('Control+k');
    const palette = page.getByTestId('shell.palette');
    await expect(palette).toBeVisible();
    for (let step = 0; step < 6; step += 1) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(
        true,
      );
    }
  });
});

test.describe('reflow', () => {
  test('at 320 px nothing scrolls sideways: page, drawer, palette', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const fits = () =>
      page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    for (const path of ['/overview', '/account/preferences', '/safety/cases', '/nowhere']) {
      await openShell(page, path);
      expect(await fits(), path).toBe(true);
    }
    await page.getByTestId('shell.menu.open').click();
    const drawer = page.getByTestId('shell.nav.drawer');
    await expect(drawer).toBeVisible();
    expect((await drawer.boundingBox())!.width).toBeLessThanOrEqual(320);
    expect(await fits()).toBe(true);
    await page.keyboard.press('Escape');
    await page.getByTestId('shell.palette.open').click();
    const palette = page.getByTestId('shell.palette');
    await expect(palette).toBeVisible();
    const box = (await palette.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  });

  test('at 320 px the overview status wraps inside <main> (P-1080 (TRX-856))', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await openShell(page, '/overview');
    const status = page.getByTestId('overview.status.api');
    await expect(status).toContainText('Running');
    // <main> scrolls on its own, so a too-wide line shows there and not as page scroll.
    expect(
      await page.evaluate(() => {
        const main = document.getElementById('main')!;
        return main.scrollWidth <= main.clientWidth;
      }),
    ).toBe(true);
    const box = (await status.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  });
});

test.describe('theme', () => {
  const background = (page: Page) =>
    page.evaluate(() => getComputedStyle(document.body).backgroundColor);

  test('with no saved choice the console follows the system, and changes with it', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await openShell(page);
    await expect(page.locator('html')).not.toHaveAttribute('data-theme');
    const light = await background(page);
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => background(page)).not.toBe(light);
    await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  });

  test('a saved choice wins over the system, and System gives the choice back', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await openShell(page, '/account/preferences');
    const light = await background(page);
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => background(page)).not.toBe(light);
    const dark = await background(page);

    await page.getByTestId('preferences.theme').getByRole('button', { name: 'Light' }).click();
    await expect.poll(() => background(page)).toBe(light);
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    expect(await background(page)).toBe(light);

    await page.getByTestId('preferences.theme').getByRole('button', { name: 'System' }).click();
    await expect.poll(() => background(page)).toBe(dark);
    expect(await page.evaluate(() => localStorage.getItem('mm-theme'))).toBeNull();
  });
});

test.describe('reduced motion', () => {
  /** The longest transition and animation set on any element in the page, in milliseconds. */
  const durations = (page: Page) =>
    page.evaluate(() => {
      const ms = (value: string) =>
        Math.max(
          ...value.split(',').map((part) => {
            const text = part.trim();
            return text.endsWith('ms') ? parseFloat(text) : parseFloat(text) * 1000;
          }),
        );
      let transition = 0;
      let animation = 0;
      for (const element of document.querySelectorAll('*')) {
        const style = getComputedStyle(element);
        transition = Math.max(transition, ms(style.transitionDuration));
        animation = Math.max(animation, ms(style.animationDuration));
      }
      return { transition, animation, elements: document.querySelectorAll('*').length };
    });

  test('with reduced motion nothing animates and no fade is longer than 150 ms', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 375, height: 800 });
    await openShell(page);
    // The rule is in force: every element's animation is cut to 0.01 ms, none is left at 0.
    expect(await page.evaluate(() => getComputedStyle(document.body).animationDuration)).toBe(
      '1e-05s',
    );

    const check = async (what: string) => {
      const found = await durations(page);
      expect(found.elements, what).toBeGreaterThan(20);
      expect(found.transition, what).toBeLessThanOrEqual(150);
      expect(found.animation, what).toBeLessThanOrEqual(0.011);
    };
    await check('page');
    await page.getByTestId('shell.menu.open').click();
    const drawer = page.getByTestId('shell.nav.drawer');
    await expect(drawer).toBeVisible();
    await drawer.getByRole('button', { name: 'Members' }).click();
    await expect(drawer.getByRole('link', { name: 'Member directory' })).toBeVisible();
    await check('drawer with a group open');
    await page.keyboard.press('Escape');
    await page.getByTestId('shell.palette.open').click();
    await expect(page.getByTestId('shell.palette')).toBeVisible();
    await check('command palette');
  });

  test('with reduced motion the navigation group chevron turns without a transition (P-1080 (TRX-856))', async ({
    page,
  }) => {
    const chevronTransition = () =>
      page
        .getByTestId('shell.nav.group.members')
        .locator('svg')
        .last()
        .evaluate((element) => getComputedStyle(element).transitionProperty);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openShell(page);
    expect(await chevronTransition()).not.toBe('none');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(chevronTransition).toBe('none');
  });
});

test.describe('failures', () => {
  test('a page whose code does not load says so inside the shell, and Try again loads it', async ({
    page,
  }) => {
    await openShell(page);
    // The Preferences page is its own file, fetched on first visit: make that fetch fail.
    let failing = true;
    let refused = 0;
    await page.route(/\/assets\/account\.preferences.*\.js$/, (route) => {
      if (!failing) return route.continue();
      refused += 1;
      return route.abort();
    });
    await page.getByTestId('shell.user.open').click();
    await page.getByTestId('shell.user.preferences').click();
    // The router reloads the page once to fetch the file again, then gives up and says so.
    await expect(page.getByRole('heading', { name: "This page didn't load" })).toBeVisible();
    // The page's own alert; the toast region is another one, and stays empty.
    await expect(page.getByRole('alert').filter({ hasText: 'Nothing was changed.' })).toBeVisible();
    expect(refused).toBeGreaterThan(0);
    // The shell is still there and still works.
    await expect(nav(page)).toBeVisible();
    await expect(page.getByTestId('shell.environment.badge')).toBeVisible();
    await expect(page).toHaveURL(/\/account\/preferences$/);

    failing = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Preferences' })).toBeVisible();
    await expect(page.getByRole('heading', { name: "This page didn't load" })).toHaveCount(0);
    // The button that had focus is gone: focus is on the page's heading, not lost.
    await expect(page.getByRole('heading', { level: 1, name: 'Preferences' })).toBeFocused();
  });

  test('after a page fails, the navigation still opens other pages', async ({ page }) => {
    await openShell(page);
    await page.route(/\/assets\/.*preferences.*\.js$/, (route) => route.abort());
    await page.getByTestId('shell.user.open').click();
    await page.getByTestId('shell.user.preferences').click();
    await expect(page.getByRole('heading', { name: "This page didn't load" })).toBeVisible();
    await page.getByTestId('shell.brand.home').click();
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
  });

  test('the offline bar is announced, stays across pages and fits at 375 px', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await openShell(page);
    await context.setOffline(true);
    const bar = page.getByRole('status').filter({ hasText: "You're offline. Changes are paused." });
    await expect(bar).toBeVisible();
    // A page already loaded in this visit still opens while offline.
    await page.getByTestId('shell.brand.home').click();
    await expect(bar).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await context.setOffline(false);
    await expect(bar).toHaveCount(0);
  });

  test('with browser storage blocked the shell loads and choices last for the visit', async ({
    page,
  }) => {
    // Blocked storage throws when `localStorage` itself is read, before any method is called.
    await page.addInitScript(() => {
      for (const name of ['localStorage', 'sessionStorage'] as const) {
        Object.defineProperty(window, name, {
          configurable: true,
          get: () => {
            throw new DOMException('The operation is insecure.', 'SecurityError');
          },
        });
      }
    });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openShell(page, '/account/preferences');
    await page.getByTestId('preferences.theme').getByRole('button', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.getByTestId('preferences.density').getByRole('button', { name: 'Compact' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
    await page.getByTestId('shell.nav.rail-toggle').click();
    await expect(nav(page)).toHaveAttribute('data-rail', 'true');
    await page.getByTestId('shell.brand.home').click();
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeFocused();
    expect(errors).toEqual([]);
  });

  test('an unknown path: title, no breadcrumbs, and the shortcuts still work', async ({ page }) => {
    await openShell(page, '/members/nowhere/at-all');
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    await expect(page).toHaveTitle('[STAGING] Page not found · 1minitman admin');
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toHaveCount(0);
    await expect(nav(page).locator('[aria-current="page"]')).toHaveCount(0);
    await page.keyboard.press('g');
    await page.keyboard.press('o');
    await expect(page).toHaveURL(/\/overview$/);
  });
});
