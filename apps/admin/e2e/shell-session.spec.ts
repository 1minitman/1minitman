import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { openShell } from './support/shell';

// MOD-00-ADM-03a: the session-bound parts of the shell (admin spec A04, stage B; boards
// A-A04a, A-A04e, A-A04f). The admin is answered by `support/console-api.ts`.

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });

/** A stand-in `EventSource` the test opens and drops, so the "Live" status can be watched. */
const controlledStream = async (page: Page) => {
  await page.addInitScript(() => {
    const sources: FakeSource[] = [];
    class FakeSource extends EventTarget {
      onopen: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      readyState = 0;
      constructor(readonly url: string) {
        super();
        sources.push(this);
      }
      close() {
        this.readyState = 2;
      }
    }
    const fire = (kind: 'open' | 'error') => {
      for (const source of sources) {
        if (source.readyState === 2) continue;
        source.readyState = kind === 'open' ? 1 : 0;
        const event = new Event(kind);
        (kind === 'open' ? source.onopen : source.onerror)?.(event);
      }
    };
    Object.assign(window, {
      EventSource: FakeSource,
      streamControl: { open: () => fire('open'), drop: () => fire('error') },
    });
  });
};
const stream = (page: Page, kind: 'open' | 'drop') =>
  page.evaluate((which) => {
    const control = (window as unknown as { streamControl: Record<string, () => void> })
      .streamControl;
    control[which]?.();
  }, kind);

test.describe('navigation by permission', () => {
  test('shows only the pages the admin may open, and the palette offers only those', async ({
    page,
  }) => {
    await openShell(page, '/access/audit', {
      console: { permissions: ['audit.read'], roleKeys: ['auditor'] },
    });
    // Admin & Access: Audit log and Sign-in log, and the two pages every admin has. No other
    // group.
    await expect(nav(page).locator('[data-testid^="shell.nav.group."]')).toHaveText([
      'Admin & Access',
    ]);
    await expect(nav(page).getByRole('link')).toHaveText([
      'Approvals',
      'Audit log',
      'Sessions & security',
      'Sign-in log',
    ]);
    await page.getByTestId('shell.palette.open').click();
    const palette = page.getByTestId('shell.palette');
    await palette.getByRole('combobox').fill('member');
    await expect(palette.getByTestId('shell.palette.status')).toHaveText(
      'Nothing matches "member".',
    );
  });

  test('a super admin sees every group', async ({ page }) => {
    await openShell(page);
    await expect(page.getByTestId('shell.nav.group.members')).toBeVisible();
    await expect(page.getByTestId('shell.nav.group.admin_and_access')).toBeVisible();
  });

  test('/ opens the first page the admin may open', async ({ page }) => {
    await openShell(page, '/', { console: { permissions: ['roles.read'] } });
    await expect(page).toHaveURL(/\/access\/roles$/);
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Roles');
  });
});

test.describe('no-access states', () => {
  test('a page whose view permission is not held says so, and goes back to one that is', async ({
    page,
  }) => {
    await openShell(page, '/members', { console: { permissions: ['audit.read'] } });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
    await expect(page).toHaveTitle("[STAGING] You can't open this page · 1minitman admin");
    await page.getByTestId('shell.access.home').click();
    await expect(page).toHaveURL(/\/access\/approvals$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Approvals');
  });

  test('an account with no role has no access yet, and can sign out from there', async ({
    page,
  }) => {
    await openShell(page, '/access/sessions', { console: { permissions: [], roleKeys: [] } });
    await expect(page.getByTestId('shell.access.no-role')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Your account has no access yet',
    );
    // Their own account pages still open.
    await page.getByTestId('shell.user.open').click();
    await expect(page.getByTestId('shell.user.menu')).toContainText('No role yet');
    await page.getByTestId('shell.user.security').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your security');
    await page.goto('/overview');
    await page.getByTestId('shell.access.sign-out').click();
    await expect(page).toHaveURL(/\/signed-out\?reason=signed-out$/);
  });
});

test.describe('user menu', () => {
  test('names the admin and their roles, hides most of the e-mail, and closes with Esc', async ({
    page,
  }) => {
    await openShell(page, '/overview', {
      console: {
        displayName: 'Kemi Adebayo',
        email: 'kemi@console.test',
        roleKeys: ['super_admin', 'support'],
      },
    });
    const opener = page.getByTestId('shell.user.open');
    await expect(opener).toHaveAccessibleName('Kemi Adebayo Your account');
    await expect(opener).toHaveAttribute('aria-expanded', 'false');
    await opener.click();
    const menu = page.getByTestId('shell.user.menu');
    await expect(opener).toHaveAttribute('aria-expanded', 'true');
    await expect(menu.getByTestId('shell.user.name')).toHaveText('Kemi Adebayo');
    await expect(menu.getByTestId('shell.user.email')).toHaveText('k••••@console.test');
    await expect(menu.getByTestId('shell.user.roles').getByRole('listitem')).toHaveCount(2);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(opener).toBeFocused();
    // A click outside closes it too.
    await opener.click();
    await page.getByRole('heading', { level: 1 }).click();
    await expect(menu).toHaveCount(0);
  });

  test('theme and density change at once and stay in this browser', async ({ page }) => {
    await openShell(page);
    await page.getByTestId('shell.user.open').click();
    await page.getByTestId('shell.user.theme').getByRole('button', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.getByTestId('shell.user.density').getByRole('button', { name: 'Compact' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
  });

  test('opens the shortcut list, and signs out', async ({ page }) => {
    await openShell(page);
    await page.getByTestId('shell.user.open').click();
    await page.getByTestId('shell.user.shortcuts').click();
    await expect(page.getByTestId('shell.shortcuts')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByTestId('shell.user.open').click();
    await page.getByTestId('shell.user.sign-out').click();
    await expect(page).toHaveURL(/\/signed-out\?reason=signed-out$/);
  });

  test('fits a phone screen', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await openShell(page);
    await page.getByTestId('shell.user.open').click();
    const box = await page.getByTestId('shell.user.menu').boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 375).toBe(true);
  });
});

test.describe('palette actions', () => {
  test('switch the theme and sign out', async ({ page }) => {
    await openShell(page);
    await page.keyboard.press('Control+k');
    const input = page.getByTestId('shell.palette').getByRole('combobox');
    await input.fill('theme dark');
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.keyboard.press('Control+k');
    await input.fill('sign out');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/signed-out\?reason=signed-out$/);
  });
});

test.describe('live status', () => {
  test('says Live while the stream is connected and paused while it is down', async ({ page }) => {
    await controlledStream(page);
    await openShell(page);
    const status = page.getByTestId('shell.live');
    await expect(status).toHaveText('Live updates paused');
    await stream(page, 'open');
    await expect(status).toHaveText('Live');
    await expect(status).toHaveAttribute('data-live', 'true');
    await stream(page, 'drop');
    await expect(status).toHaveText('Live updates paused');
  });

  test('a page with no session has no status and no user menu', async ({ page }) => {
    await openShell(page, '/_design', { session: false });
    await expect(page.getByTestId('shell.live')).toHaveCount(0);
    await expect(page.getByTestId('shell.user.open')).toHaveCount(0);
  });
});

test.describe('accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`the user menu has no violations in ${theme}`, async ({ page }) => {
      await openShell(page, '/overview', { theme });
      await page.getByTestId('shell.user.open').click();
      await expect(page.getByTestId('shell.user.menu')).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    test(`"You can't open this page" has no violations in ${theme}`, async ({ page }) => {
      await openShell(page, '/members', { theme, console: { permissions: ['audit.read'] } });
      await expect(page.getByTestId('shell.access.denied')).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    test(`"no access yet" has no violations in ${theme}`, async ({ page }) => {
      await openShell(page, '/overview', { theme, console: { permissions: [], roleKeys: [] } });
      await expect(page.getByTestId('shell.access.no-role')).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });
  }
});
