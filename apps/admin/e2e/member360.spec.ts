import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, forwardClock, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerLegalHolds } from './support/legal-holds';
import {
  EMAIL,
  GONE,
  M360,
  OTHER,
  answerConsents,
  answerDataRequests,
  answerMember360,
  answerNoDataRequests,
  answerLegalHoldsSection,
  HOLD_REFS,
} from './support/member360';
import { MEMBER_ADA, answerMembers } from './support/members';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A10 `/members/{id}` (MOD-05-ADM-02, P-0689). `/admin/v1` is answered by
// `support/console-api.ts` with the made-up member of `support/member360.ts`.

const READER = ['users.read'];

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: { theme?: 'light' | 'dark'; reads?: string[]; clock?: boolean } = {},
) => {
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, options.theme);
  if (options.clock) await page.clock.install();
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: READER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  answerMembers(console);
  answerMember360(console, options.reads);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

test.describe('member 360', () => {
  test('the header shows the photo, age, tier, status and banners; the overview is masked', async ({
    page,
  }) => {
    await open(page, `/members/${M360}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Adaeze');
    await expect(page.getByTestId('member360.header-photo')).toHaveAttribute(
      'src',
      'https://variants.test/photo.jpg',
    );
    await expect(page.getByTestId('member360.header')).toContainText('29 years');
    await expect(page.getByTestId('member360.banners')).toContainText('Restricted');
    await expect(page.getByTestId('member360.panel')).toContainText('a***@e***.test');
    await expect(page.locator('main')).not.toContainText(EMAIL);
  });

  test('the tabs are one Tab stop; arrows, Home and End move between them (P-1080 (TRX-856))', async ({
    page,
  }) => {
    await open(page, `/members/${M360}`);
    const tabs = page.getByRole('tablist').getByRole('tab');
    await expect(tabs.first()).toHaveAttribute('tabindex', '0');
    expect(await tabs.evaluateAll((all) => all.filter((tab) => tab.tabIndex === 0).length)).toBe(1);
    await tabs.first().focus();
    await page.keyboard.press('ArrowRight');
    const second = tabs.nth(1);
    await expect(second).toBeFocused();
    await expect(second).toHaveAttribute('aria-selected', 'true');
    await expect(second).toHaveAttribute('tabindex', '0');
    await page.keyboard.press('End');
    await expect(tabs.last()).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(tabs.first()).toBeFocused();
    await expect(page).not.toHaveURL(/tab=/);
  });

  test('tabs follow the permissions; a direct link to a tab the admin cannot open names the permission', async ({
    page,
  }) => {
    await open(page, `/members/${M360}`);
    await expect(page.getByTestId('member360.tab-media')).toBeVisible();
    await expect(page.getByTestId('member360.tab-billing')).toHaveCount(0);
    await expect(page.getByTestId('member360.tab-audit')).toHaveCount(0);
    await page.goto(`/members/${M360}?tab=billing`);
    await expect(page.getByTestId('member360.no-access')).toContainText('billing.read');
  });

  test('a tab is read only when opened; media show the signed rendition and the face-match fields; a voice answer plays by keyboard with its transcript', async ({
    page,
  }) => {
    const reads: string[] = [];
    await open(page, `/members/${M360}`, {}, { reads });
    expect(reads).toEqual([]);
    await page.getByTestId('member360.tab-media').click();
    await expect(page.getByTestId('member360.photo')).toHaveAttribute(
      'src',
      'https://variants.test/slot.jpg',
    );
    const slots = page.getByTestId('member360.section-slots');
    await expect(slots).toContainText('face match');
    await expect(slots).toContainText('0.98');
    await expect(slots).toContainText('nudity');
    expect(reads).toEqual(['media']);
    await page.getByTestId('member360.tab-prompts').click();
    const voice = page.getByTestId('member360.voice');
    await expect(voice).toContainText('I love long walks');
    const audio = voice.locator('audio');
    await expect(audio).toHaveAttribute('controls', '');
    await audio.focus();
    await expect(audio).toBeFocused();
  });

  test('reveal: a reason, the value for the window with the seconds left, then masked again and gone from the page', async ({
    page,
  }) => {
    const console = await open(
      page,
      `/members/${M360}`,
      { permissions: [...READER, 'users.pii.read'] },
      { clock: true },
    );
    await page.getByRole('button', { name: 'Reveal email' }).click();
    await page.getByRole('textbox', { name: /Reason/ }).fill('Checking a safety report');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Reveal' }).click();
    await expect(page.getByTestId('member360.panel')).toContainText(EMAIL);
    await expect(page.getByTestId('member360.panel')).toContainText('hides in');
    expect(console.sent(`POST /admin/v1/members/${M360}/pii/reveal`)).toEqual([
      { fields: ['email'], reason: 'Checking a safety report' },
    ]);
    // No Idempotency-Key: the API keeps no value for a replay.
    expect(console.keys(`POST /admin/v1/members/${M360}/pii/reveal`)).toEqual([null]);
    await forwardClock(page, 301_000);
    await expect(page.getByTestId('member360.panel')).not.toContainText(EMAIL);
    await expect(page.getByTestId('member360.panel')).toContainText('a***@e***.test');
  });

  test('a value revealed on one member never shows on another member opened in the same page', async ({
    page,
  }) => {
    await open(page, `/members/${M360}`, { permissions: [...READER, 'users.pii.read'] });
    await page.getByRole('button', { name: 'Reveal email' }).click();
    await page.getByRole('textbox', { name: /Reason/ }).fill('Checking a safety report');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Reveal' }).click();
    await expect(page.getByTestId('member360.panel')).toContainText(EMAIL);
    // In-app navigation (no reload): the router keeps the route, only the member changes.
    await page.evaluate((id) => {
      window.history.pushState({}, '', `/members/${id}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, OTHER);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Kofi');
    await expect(page.getByTestId('member360.panel')).toContainText('k***@e***.test');
    await expect(page.locator('main')).not.toContainText(EMAIL);
    await expect(page.getByRole('button', { name: 'Reveal email' })).toBeVisible();
  });

  test('a deletion executed with storage objects left reads as erasing, never deleted (P-1417 (TRX-1192))', async ({
    page,
  }) => {
    const console = await open(page, `/members/${M360}`);
    answerDataRequests(console);
    await page.getByTestId('member360.tab-data-requests').click();
    const states = page.getByTestId('member360.deletion-state');
    await expect(states).toHaveCount(3);
    await expect(states.nth(0)).toHaveAttribute('data-state', 'erasing');
    await expect(states.nth(0)).toHaveText('Rows erased, files still to delete: 2');
    await expect(states.nth(1)).toHaveAttribute('data-state', 'complete');
    await expect(states.nth(1)).toHaveText('Deleted');
    await expect(states.nth(2)).toHaveText('Scheduled');
    expect(await violations(page)).toEqual([]);
  });

  test('the consents tab shows the current state and the history, masked (P-1453 (TRX-1228))', async ({
    page,
  }) => {
    const console = await open(page, `/members/${M360}`);
    answerConsents(console);
    await page.getByTestId('member360.tab-consents').click();
    const current = page.getByTestId('member360.section-current');
    await expect(current).toContainText('location');
    await expect(current).toContainText('withdrawn');
    const history = page.getByTestId('member360.section-history');
    await expect(history.getByTestId('member360.row')).toHaveCount(2);
    await expect(history).toContainText('C6');
    await expect(history).toContainText('102.89.*.*');
  });

  test('the data-requests tab with nothing requested says so in each section (P-1453 (TRX-1228))', async ({
    page,
  }) => {
    const console = await open(page, `/members/${M360}`);
    answerNoDataRequests(console);
    await page.getByTestId('member360.tab-data-requests').click();
    for (const section of ['exports', 'deletions', 'privacy_requests']) {
      await expect(page.getByTestId(`member360.section-${section}`)).toContainText('Nothing in');
    }
    await expect(page.getByTestId('member360.deletion-state')).toHaveCount(0);
    // P-1464: without privacy.legal_holds the API leaves the holds out, and so does the page.
    await expect(page.getByTestId('member360.section-legal_holds')).toHaveCount(0);
    await expect(page.getByTestId('member360.legal_holds_link')).toHaveCount(0);
  });

  test('legal holds covering the member: ref, what it covers, state, review date, and the A36 link (P-1464 (TRX-1239))', async ({
    page,
  }) => {
    const console = await open(page, `/members/${M360}`, {
      permissions: [...READER, 'privacy.legal_holds'],
    });
    answerLegalHoldsSection(console);
    answerLegalHolds(console);
    await page.getByTestId('member360.tab-data-requests').click();
    const section = page.getByTestId('member360.section-legal_holds');
    const rows = section.getByTestId('member360.row');
    await expect(rows).toHaveCount(3);
    for (const [n, ref] of HOLD_REFS.entries()) await expect(rows.nth(n)).toContainText(ref);
    await expect(section.getByTestId('member360.hold-scope')).toHaveText([
      'Conversation',
      'Report',
      'Member',
    ]);
    const states = section.getByTestId('member360.hold-status');
    await expect(states.nth(0)).toHaveAttribute('data-status', 'released');
    await expect(states).toHaveText(['Released', 'Live', 'Waiting for approval']);
    await expect(rows.nth(1)).toContainText('review at');
    expect(await violations(page)).toEqual([]);
    await page.getByTestId('member360.legal_holds_link').click();
    await expect(page).toHaveURL(/\/members\/privacy$/);
    expect(page.url()).not.toContain(M360);
  });

  test('without users.pii.read there is no Reveal button', async ({ page }) => {
    await open(page, `/members/${M360}`);
    await expect(page.getByRole('button', { name: 'Reveal email' })).toHaveCount(0);
    await expect(page.getByTestId('member360.panel')).toContainText(
      'Needs users.pii.read to reveal',
    );
  });

  test('a device address reveals for its own row', async ({ page }) => {
    const console = await open(page, `/members/${M360}?tab=devices`, {
      permissions: [...READER, 'users.pii.read'],
    });
    await page.getByRole('button', { name: 'Reveal last ip' }).click();
    await page.getByRole('textbox', { name: /Reason/ }).fill('Account takeover check');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Reveal' }).click();
    await expect(page.getByTestId('member360.panel')).toContainText('102.89.10.20');
    expect(console.sent(`POST /admin/v1/members/${M360}/pii/reveal`)).toEqual([
      {
        target: { device_id: '0191a2b3-c4d5-7e6f-8a9b-777777777777' },
        fields: ['last_ip'],
        reason: 'Account takeover check',
      },
    ]);
  });

  test('out of scope, unknown or erased reads "Member not found"', async ({ page }) => {
    await page.addInitScript(() => undefined);
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: READER });
    answerRbac(console);
    answerMember360(console);
    await page.goto(`/members/${GONE}`);
    await expect(page.getByTestId('member360.not-found')).toContainText('Member not found');
  });

  test('a directory row opens the member', async ({ page }) => {
    await open(page, '/members');
    await page.getByTestId('members.table').getByText('Adaeze, 29').click();
    await expect(page).toHaveURL(new RegExp(`/members/${MEMBER_ADA}$`));
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`no axe violations at every width (${theme})`, async ({ page }) => {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await open(
          page,
          `/members/${M360}`,
          { permissions: [...READER, 'users.pii.read'] },
          { theme },
        );
        expect(await violations(page)).toEqual([]);
      }
    });
  }
});
