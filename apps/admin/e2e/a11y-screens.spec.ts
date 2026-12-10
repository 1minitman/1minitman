import { expect, test, type Page } from '@playwright/test';
import { answerAdmins, answerAdminWrites } from './support/admins';
import { APPROVAL, answerApprovals, answerDecisions, approvals } from './support/approvals';
import { answerAudit, answerExports, ROW } from './support/audit';
import { violations } from './support/axe';
import { fakeConsoleApi, OTHER_ADMIN_ID } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac, answerRbacWrites, ROLE } from './support/rbac';
import { ALL_VIEW_PERMISSIONS, mockSystem } from './support/shell';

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
