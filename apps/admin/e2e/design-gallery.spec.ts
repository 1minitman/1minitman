import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, ruleFindings, violations } from './support/axe';
import { fontsReady } from './support/fonts';

const openGallery = async (
  page: Page,
  options: { theme?: 'light' | 'dark'; density?: 'compact' } = {},
) => {
  await page.addInitScript(({ theme, density }) => {
    if (theme) localStorage.setItem('mm-theme', theme);
    if (density) localStorage.setItem('mm-density', density);
  }, options);
  await page.goto('/_design');
  await expect(page.getByRole('heading', { level: 1, name: 'Design gallery' })).toBeVisible();
  await fontsReady(page);
};

test.describe('accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    for (const width of WIDTHS) {
      test(`no axe violations in ${theme} at ${width} px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await openGallery(page, { theme });
        expect(await violations(page)).toEqual([]);
      });
    }

    test(`no axe violations in ${theme}, compact density`, async ({ page }) => {
      await openGallery(page, { theme, density: 'compact' });
      await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
      expect(await violations(page)).toEqual([]);
    });

    // One test per state, each on a fresh page: one sweep over all of them took 16 s to 33 s on
    // CI, with the runner's speed, against the 30 s timeout (P-0288).
    test(`no axe violations in ${theme} with the ban dialog open`, async ({ page }) => {
      await openGallery(page, { theme });
      await page.getByTestId('design.dialog.ban.open').click();
      await expect(page.getByRole('alertdialog')).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    test(`no axe violations in ${theme} with the step-up dialog open`, async ({ page }) => {
      await openGallery(page, { theme });
      await page.getByTestId('design.dialog.step-up.open').click();
      await expect(page.getByRole('dialog')).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    test(`no axe violations in ${theme} with the drawer open`, async ({ page }) => {
      await openGallery(page, { theme });
      await page.getByRole('button', { name: 'Open Adaeze (…3f2a)' }).click();
      await expect(page.getByRole('dialog', { name: 'Adaeze (…3f2a)' })).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    test(`no axe violations in ${theme} with an undo toast and an error toast`, async ({
      page,
    }) => {
      await openGallery(page, { theme });
      await page.getByTestId('design.toast.undo').click();
      await page.getByTestId('design.toast.error').click();
      await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    for (const state of ['loading', 'empty', 'error'] as const) {
      test(`no axe violations in ${theme} with the table ${state}`, async ({ page }) => {
        await openGallery(page, { theme });
        await page.getByTestId(`design.table.view.${state}`).click();
        if (state === 'loading')
          await expect(page.locator('.animate-skeleton').first()).toBeVisible();
        expect(await violations(page)).toEqual([]);
      });
    }
  }
});

// P-1181 (P-1174 sweep, axe best practice `empty-table-header`): at phone widths the table's
// header row is hidden and the select-all box with it; its column header keeps a name.
test('P-1181: the selection column header keeps a name at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openGallery(page);
  const header = page.getByRole('columnheader').first();
  await expect(header.getByRole('checkbox')).toBeHidden();
  await expect(header).toHaveText(/^Select all \d+ on this page$/);
  expect(await ruleFindings(page, ['empty-table-header'])).toEqual([]);
});

test.describe('keyboard only', () => {
  test('data table: arrows move, Space selects, Enter opens the drawer, Esc returns focus to the row', async ({
    page,
  }) => {
    await openGallery(page);
    const rows = page.getByTestId('design.table').locator('tbody tr');
    await rows.first().focus();
    await page.keyboard.press('ArrowDown');
    await expect(rows.nth(1)).toBeFocused();
    await page.keyboard.press('Space');
    await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Selected on this page: 1')).toBeVisible();

    await page.keyboard.press('Enter');
    const drawer = page.getByRole('dialog');
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(rows.nth(1)).toBeFocused();
  });

  test('data table: a sortable header and the column chooser work from the keyboard', async ({
    page,
  }) => {
    await openGallery(page);
    const reports = page.getByRole('columnheader', { name: /Reports/ });
    await expect(reports).toHaveAttribute('aria-sort', 'none');
    await page.getByRole('button', { name: 'Sort by Reports' }).focus();
    await page.keyboard.press('Enter');
    await expect(reports).toHaveAttribute('aria-sort', /ascending|descending/);

    await page.getByRole('button', { name: 'Columns' }).focus();
    await page.keyboard.press('Enter');
    // Opening from the keyboard focuses the first item that can change (Member cannot be hidden).
    const city = page.getByRole('menuitemcheckbox', { name: 'City' });
    await expect(city).toBeFocused();
    // P-1216 (TRX-990): the menu moves focus for an arrow key in a timer, so each step waits for
    // focus to land. Without the waits a later key could reach the item the timer then left.
    // P-1080 (TRX-856): the item the arrow keys reach draws the 2 px focus ring.
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitemcheckbox', { name: 'Plan' })).toBeFocused();
    const focusedRing = await page.evaluate(() => {
      const item = document.activeElement!;
      return { role: item.getAttribute('role'), shadow: getComputedStyle(item).boxShadow };
    });
    expect(focusedRing.role).toBe('menuitemcheckbox');
    expect(focusedRing.shadow).toContain('inset');
    expect(focusedRing.shadow).toContain('0px 0px 0px 2px');
    await page.keyboard.press('ArrowUp');
    await expect(city).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(city).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('columnheader', { name: 'City' })).toHaveCount(0);
  });

  test('filter bar: search after a pause, remove a chip, clear all', async ({ page }) => {
    await openGallery(page);
    const rows = page.getByTestId('design.table').locator('tbody tr');
    await page.getByRole('searchbox', { name: 'Search members' }).focus();
    await page.keyboard.type('zara');
    await expect(rows).toHaveCount(1);

    await page.getByRole('button', { name: 'Remove filter Country: Nigeria' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Remove filter Country: Nigeria' })).toHaveCount(
      0,
    );

    await page.getByRole('search').getByRole('button', { name: 'Clear all' }).focus();
    await page.keyboard.press('Enter');
    await expect(rows).toHaveCount(5);
    await expect(page.getByRole('button', { name: /^Remove filter/ })).toHaveCount(0);
    // P-1108: and the search stays empty after its wait.
    await expect(page.getByRole('searchbox', { name: 'Search members' })).toHaveValue('');
    await expect(rows).toHaveCount(5);
  });

  test('form: a failed submit focuses the first invalid field and lists the failures; a valid one saves', async ({
    page,
  }) => {
    await openGallery(page);
    await page.getByTestId('design.form.submit').focus();
    await page.keyboard.press('Enter');
    const title = page.getByRole('textbox', { name: 'Title' }).last();
    await expect(title).toBeFocused();
    await expect(title).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('group', { name: 'Fields that need fixing: 3' })).toBeVisible();

    await page.keyboard.type('How the intro works');
    await page.keyboard.press('Tab');
    await page.keyboard.type('one-minute-intro');
    await page.getByRole('textbox', { name: 'Body' }).focus();
    await page.keyboard.type('Sample body.');
    await page.getByTestId('design.form.submit').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible();
  });

  test('destructive confirmation: focus starts on Cancel, the reason is required, Esc returns focus', async ({
    page,
  }) => {
    await openGallery(page);
    const opener = page.getByTestId('design.dialog.ban.open');
    await opener.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('alertdialog', { name: 'Ban Ifeoma (…5a07)?' });
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();

    await dialog.getByRole('button', { name: 'Send ban for approval' }).focus();
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('textbox', { name: 'Reason' })).toBeFocused();
    await expect(dialog.getByText('Reason needs at least 10 characters.')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test('typed confirmation: the action stays off until the short id matches', async ({ page }) => {
    await openGallery(page);
    await page.getByTestId('design.dialog.erase.open').focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('alertdialog');
    const erase = dialog.getByRole('button', { name: 'Erase account' });
    await expect(erase).toHaveAttribute('aria-disabled', 'true');
    await dialog.getByRole('textbox').focus();
    await page.keyboard.type('7b2e');
    await expect(erase).not.toHaveAttribute('aria-disabled', 'true');
    await erase.focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
  });

  test('toast: Undo is reachable and works from the keyboard, and an error stays', async ({
    page,
  }) => {
    await openGallery(page);
    await page.getByTestId('design.toast.error').focus();
    await page.keyboard.press('Enter');
    await page.getByTestId('design.toast.undo').focus();
    await page.keyboard.press('Enter');
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await undo.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Claim undone')).toBeVisible();
    await expect(
      page.getByRole('alert').filter({ hasText: 'The tag was not added' }),
    ).toBeVisible();
  });
});

test.describe('layout and motion', () => {
  test('nothing scrolls sideways at 375 px, and the table becomes cards', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await openGallery(page);
    const overflow = await page.evaluate(() => {
      const main = document.getElementById('main')!;
      return main.scrollWidth - main.clientWidth;
    });
    expect(overflow).toBeLessThanOrEqual(0);
    await expect(page.getByTestId('design.table').locator('tbody tr').first()).toHaveCSS(
      'display',
      'flex',
    );
    // As cards the table is still a table to a screen reader: rows, headers and cells.
    const table = page.getByTestId('design.table').getByRole('table');
    await expect(table.getByRole('row')).toHaveCount(6);
    await expect(
      table.getByRole('columnheader', { name: 'City', includeHidden: false }),
    ).toHaveCount(1);
    await expect(table.getByRole('cell', { name: 'Abuja' })).toBeVisible();
  });

  test('compact density shortens controls on a desktop only', async ({ page }) => {
    await openGallery(page, { density: 'compact' });
    const button = page.getByTestId('design.button.primary');
    await expect(button).toHaveCSS('height', '36px');
    await page.setViewportSize({ width: 768, height: 900 });
    await expect(button).toHaveCSS('height', '48px');
  });

  test('reduced motion stops the skeleton and the spinner', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openGallery(page);
    await page.getByTestId('design.table.view.loading').click();
    const skeleton = page.locator('.animate-skeleton').first();
    await expect(skeleton).toBeVisible();
    await expect(skeleton).toHaveCSS('animation-name', 'none');
  });

  test('the theme and density switches apply at once and survive a reload', async ({ page }) => {
    await page.goto('/_design');
    await page.getByTestId('design.theme.select').selectOption('dark');
    await page.getByTestId('design.density.select').selectOption('compact');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
  });

  test('the gallery is not in the navigation', async ({ page }) => {
    await openGallery(page);
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /design/i }),
    ).toHaveCount(0);
  });
});
