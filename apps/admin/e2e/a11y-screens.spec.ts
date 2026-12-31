import { expect, test, type Page } from '@playwright/test';
import { answerAdmins, answerAdminWrites } from './support/admins';
import { APPROVAL, answerApprovals, answerDecisions, approvals } from './support/approvals';
import { answerAudit, answerExports, ROW } from './support/audit';
import { violations } from './support/axe';
import { UPGRADE_TX } from './support/billing';
import { fakeConsoleApi, GOOD_CODE, OTHER_ADMIN_ID } from './support/console-api';
import { answerEveryPage, EVERY_PERMISSION } from './support/every-page';
import { fontsReady } from './support/fonts';
import { M360 } from './support/member360';
import { answerRbac, answerRbacWrites, ROLE } from './support/rbac';
import { MINE_CASE } from './support/safety-cases';
import { OPEN_REPORT } from './support/safety-reports';
import { ALL_VIEW_PERMISSIONS, mockSystem } from './support/shell';
import { NAVIGATION } from '../src/shell/navigation';

// MOD-00-QA-followup-console-a11y (P-0248): every signed-in console screen, in both themes at a
// desktop and a phone width, has no axe violation (WCAG 2.2 AA), and every Tab stop is visible,
// shows its focus ring and is not covered (STD-04: visible two-ring focus, never hidden behind
// sticky bars). The sign-in, enrolment and invite screens are scanned in auth.spec.ts.

const PERMISSIONS = [
  ...ALL_VIEW_PERMISSIONS,
  'roles.manage',
  'admins.manage',
  'admins.unlock',
  'approvals.decide',
  'audit.export',
  'config.markets',
];

const SCREENS = [
  '/overview',
  '/notifications',
  '/account/preferences',
  '/account/security',
  '/access/admins',
  `/access/admins/${OTHER_ADMIN_ID}`,
  '/access/admins/invite',
  '/access/roles',
  `/access/roles/${ROLE.reviewer}`,
  `/access/roles/${ROLE.reviewer}/edit`,
  '/access/roles/new',
  '/access/permissions',
  '/access/matrix',
  '/access/grants',
  '/access/approvals',
  '/access/approvals?tab=mine',
  `/access/approvals/${APPROVAL.newRole}`,
  '/access/audit',
  `/access/audit/${ROW.approve.created_at}/${ROW.approve.id}`,
  '/access/audit/chain',
  '/access/sessions',
  '/no-such-page',
];

const open = async (page: Page, path: string, theme: 'light' | 'dark', width: number) => {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript((value) => localStorage.setItem('mm-theme', value), theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: PERMISSIONS });
  answerRbac(console);
  answerRbacWrites(console);
  answerAdmins(console);
  answerAdminWrites(console);
  const items = approvals();
  answerApprovals(console, { items });
  answerDecisions(console, items);
  answerAudit(console);
  answerExports(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
};

/** Where Tab lands: what it is, and whether a sighted keyboard user can see it and its ring. */
const focusStop = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    if (!element || element === document.body) return null;
    // A 2 px outline on the control, or on the frame of a field (`focus-within`).
    const ring = (node: Element | null) => {
      if (!node) return false;
      const style = getComputedStyle(node);
      return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2;
    };
    element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return {
      stop: `${element.tagName.toLowerCase()} "${(element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 40)}"`,
      seen: box.width > 1 && box.height > 1 && getComputedStyle(element).visibility !== 'hidden',
      ring: ring(element) || ring(element.parentElement),
      covered: !hit || !(element.contains(hit) || hit.contains(element)),
    };
  });

for (const width of [1280, 375]) {
  for (const path of SCREENS) {
    test(`${path} at ${width}: no axe violation in either theme`, async ({ page }) => {
      await open(page, path, 'light', width);
      expect(await violations(page)).toEqual([]);
      await page.evaluate(() => localStorage.setItem('mm-theme', 'dark'));
      await page.reload();
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await fontsReady(page);
      expect(await violations(page)).toEqual([]);
    });

    test(`${path} at ${width}: every Tab stop is seen, ringed and not covered`, async ({
      page,
    }) => {
      await open(page, path, 'light', width);
      await page.locator('body').click({ position: { x: 1, y: 1 } });
      const problems: string[] = [];
      const stops: string[] = [];
      for (let tab = 0; tab < 80; tab++) {
        await page.keyboard.press('Tab');
        const stop = await focusStop(page);
        // Focus left the page, or came round to the first stop again.
        if (!stop || (stops.length > 3 && stop.stop === stops[0])) break;
        stops.push(stop.stop);
        if (!stop.seen) problems.push(`${stop.stop} cannot be seen`);
        else if (!stop.ring) problems.push(`${stop.stop} shows no focus ring`);
        else if (stop.covered) problems.push(`${stop.stop} is covered`);
      }
      expect(stops.length).toBeGreaterThan(3);
      expect(problems).toEqual([]);
    });
  }
}

test('at a phone width the hidden table header takes no focus: no sort button is a Tab stop', async ({
  page,
}) => {
  await open(page, '/access/approvals', 'light', 375);
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  const stops: string[] = [];
  for (let tab = 0; tab < 40; tab++) {
    await page.keyboard.press('Tab');
    const stop = await focusStop(page);
    if (!stop) break;
    stops.push(stop.stop);
  }
  expect(stops.some((stop) => stop.includes('Sort by'))).toBe(false);
  // The column names stay for screen readers.
  await expect(page.getByRole('columnheader', { name: 'Requested', exact: true })).toBeAttached();
});

test('the notifications panel: Tab from the bell goes into it, Esc gives focus back', async ({
  page,
}) => {
  await open(page, '/overview', 'light', 1280);
  const bell = page.getByTestId('shell.bell');
  await bell.focus();
  await page.keyboard.press('Enter');
  const panel = page.getByRole('dialog', { name: 'Notifications' });
  await expect(panel).toBeVisible();
  await page.keyboard.press('Tab');
  expect(await panel.evaluate((node) => node.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(bell).toBeFocused();
});

// P-1079 (TRX-855): every page of the navigation, read from the navigation itself so a new page
// is covered as soon as it is listed. One load and one axe pass each (desktop, light), scanning
// `<main>` only: the shell around it is scanned in full by the screens above, which also cover
// their own pages at both widths and in both themes. The pages run in a few groups, one page and
// one fake console per group, so the sweep costs one browser context per worker, not per page.
// P-1209: module tabs with input of their own, beside their item's first page (A21's matrix;
// P-1226, its trials' member filter; P-1311, A19's waiting payments).
const TAB_PAGES = ['/revenue/entitlements', '/revenue/trials', '/revenue/pending'];
const NAV_PAGES = [
  ...NAVIGATION.flatMap((group) => group.items.map((item) => item.to)),
  ...TAB_PAGES,
].filter((path) => !SCREENS.includes(path));
const GROUPS = 4;

const openEvery = async (page: Page, path: string) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: EVERY_PERMISSION });
  answerEveryPage(page, console, { tuning: path.startsWith('/engagement/tuning') });
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await console.settled();
  return console;
};

/** The tuning page answers remote config with keys of its own, so it gets a group to itself. */
const tuning = (path: string) => path.startsWith('/engagement/tuning');
const sweep = NAV_PAGES.filter((path) => !tuning(path));
const NAV_GROUPS = [
  ...Array.from({ length: GROUPS }, (_, index) =>
    sweep.filter((_path, at) => at % GROUPS === index),
  ),
  NAV_PAGES.filter(tuning),
].filter((group) => group.length > 0);

test.describe('every page of the navigation (P-1079)', () => {
  NAV_GROUPS.forEach((paths, index) => {
    test(`group ${index + 1} of ${NAV_GROUPS.length}: no axe violation in the main region`, async ({
      page,
    }) => {
      test.setTimeout(30_000 + paths.length * 10_000);
      await mockSystem(page);
      const console = await fakeConsoleApi(page, { permissions: EVERY_PERMISSION });
      answerEveryPage(page, console, { tuning: paths.some(tuning) });
      for (const path of paths) {
        await test.step(path, async () => {
          await page.goto(path);
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
          await console.settled();
          // Soft, so one page's failure still lets the rest of its group be scanned.
          expect.soft(await violations(page, { include: 'main' }), path).toEqual([]);
        });
      }
    });
  });
});

/** The element that has focus, as a test id or a tag, for a readable failure. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement;
    if (!element || element === document.body) return 'body';
    return element.getAttribute('data-testid') ?? element.tagName.toLowerCase();
  });

test.describe('keys inside menus (P-1079)', () => {
  test('the Columns menu: the arrow keys move focus from item to item', async ({ page }) => {
    await mockSystem(page);
    await page.goto('/_design');
    await page.getByRole('button', { name: 'Columns' }).focus();
    await page.keyboard.press('Enter');
    // Focus goes to the first item that can be changed; the arrow keys move it on and back.
    const current = page.locator('[role="menuitemcheckbox"]:focus');
    await expect(current).toHaveCount(1);
    const first = await current.textContent();
    await page.keyboard.press('ArrowDown');
    await expect(current).toHaveCount(1);
    await expect(current).not.toHaveText(first ?? '');
    await expect(current).toBeInViewport();
    await page.keyboard.press('ArrowUp');
    await expect(current).toHaveText(first ?? '');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Columns' })).toBeFocused();
  });

  test('the command palette: the arrow keys move the active option, which is shown', async ({
    page,
  }) => {
    await openEvery(page, '/overview');
    await page.keyboard.press('Control+k');
    const input = page.getByRole('combobox');
    await expect(input).toBeFocused();
    const options = page.getByRole('option');
    await expect(options.nth(1)).toBeVisible();
    const before = await input.getAttribute('aria-activedescendant');
    await page.keyboard.press('ArrowDown');
    await expect(input).not.toHaveAttribute('aria-activedescendant', before ?? '');
    const active = await input.getAttribute('aria-activedescendant');
    await expect(page.locator(`[id="${active}"]`)).toBeInViewport();
    await expect(input).toBeFocused();
  });
});

test.describe('a refused send moves focus to what to fix (P-1079)', () => {
  test('the refund form: focus goes to its list of fields to fix', async ({ page }) => {
    await openEvery(page, `/revenue/refunds/new?transaction_id=${UPGRADE_TX}`);
    await page.getByTestId('refund.amount').fill('9.76');
    await page.getByTestId('refund.send').press('Enter');
    const summary = page.getByTestId('rbac.error-summary');
    await expect(summary).toBeFocused();
    await expect(summary).not.toHaveAttribute('role', 'alert');
    await expect(summary.getByRole('link')).toHaveText([
      'That is more than is left to refund.',
      'Choose a refund reason.',
      'Choose what happens to the plan.',
      'Write a reason (5 to 2,000 characters).',
    ]);
    // The plan choice's error is tied to its group.
    const plan = page.getByTestId('refund.access');
    await expect(plan).toHaveAttribute('aria-invalid', 'true');
    await expect(plan).toHaveAccessibleDescription('Choose what happens to the plan.');
    expect(await violations(page)).toEqual([]);
  });

  test('the claim dialog: focus goes to the reason, which says what is wrong', async ({ page }) => {
    await openEvery(page, '/safety/cases');
    await page.getByRole('row').filter({ hasText: 'R-1042' }).getByTestId('cases.claim').click();
    const dialog = page.getByTestId('queue.claim-dialog');
    await dialog.getByTestId('queue.claim-confirm').press('Enter');
    const reason = dialog.getByTestId('queue.claim-reason');
    await expect(reason).toBeFocused();
    await expect(reason).toHaveAccessibleDescription(/Enter a reason of at least 5 characters\./);
  });
});

test.describe('focus after a dialog whose opener is gone (P-1079)', () => {
  test('the user menu: Keyboard shortcuts closes back to the menu button', async ({ page }) => {
    await openEvery(page, '/overview');
    await page.getByTestId('shell.user.open').focus();
    await page.keyboard.press('Enter');
    await page.getByTestId('shell.user.shortcuts').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('shell.shortcuts')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('shell.user.open')).toBeFocused();
  });

  test('member actions: Restrict closes back to the Actions button', async ({ page }) => {
    await openEvery(page, `/members/${M360}`);
    await page.getByTestId('member_actions.open').focus();
    await page.keyboard.press('Enter');
    await page.getByTestId('member_actions.restrict').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('member_actions.open')).toBeFocused();
  });

  test('the evidence viewer: Show moves focus to the evidence it uncovers', async ({ page }) => {
    await openEvery(page, `/safety/reports/${OPEN_REPORT}`);
    await page.getByTestId('evidence.open').click();
    await page.getByRole('textbox', { name: /Why you need to see it/ }).fill('Checking the chat');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Open evidence' }).click();
    await expect(page.getByTestId('evidence.viewer')).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.getByTestId('evidence.reveal').focus();
    await page.keyboard.press('Enter');
    const content = page.getByTestId('evidence.content');
    await expect(content).toHaveAttribute('data-blurred', 'false');
    await expect(content).toBeFocused();
    expect(await focused(page)).toBe('evidence.content');
  });

  test('step-up, then a sign-in method removed: focus is kept on the page, not dropped', async ({
    page,
  }) => {
    await mockSystem(page);
    await fakeConsoleApi(page, { permissions: ALL_VIEW_PERMISSIONS, recentlyVerified: false });
    await page.goto('/account/security');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'Remove Laptop' }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Laptop' }).focus();
    await page.keyboard.press('Enter');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.keyboard.press('Enter');
    await expect(page.getByText('Sign-in method removed.')).toBeVisible();
    await expect(page.getByTestId('step-up')).toHaveCount(0);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect.poll(() => focused(page)).not.toBe('body');
  });

  test('a case decision refused on the page moves focus to its list of fields to fix', async ({
    page,
  }) => {
    await openEvery(page, `/safety/cases/${MINE_CASE}`);
    const open = page.getByTestId('case_decide.open');
    await expect(open).toBeVisible();
    await open.press('Enter');
    await expect(
      page.getByTestId('case_decide.panel').getByTestId('rbac.error-summary'),
    ).toBeFocused();
  });
});
