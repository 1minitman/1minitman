import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { OTHER_MEMBER, TRIAL_MEMBER, TRIAL_SUB, answerPlans } from './support/plans';
import { mockSystem } from './support/shell';

// Admin spec A21 "Trials" (MOD-10-ADM-03, P-1226; TRX-1000): the app's trial rows, newest first, a
// page at a time; where each stands in words; one member's when `user_id` is set (a UUID, or
// nothing); the member to Member 360 for users.read; a link to A19's flagged store trials, which
// have no trial row. Read-only.

const FINANCE = ['billing.read', 'users.read'];
const GET = 'GET /admin/v1/trials';

const open = async (
  page: Page,
  path = '/revenue/trials',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: FINANCE, ...initial });
  answerPlans(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Trials');
  await fontsReady(page);
  return console;
};

const queries = (console: Awaited<ReturnType<typeof open>>) =>
  console.state.calls
    .filter((call) => `${call.method} ${call.path}` === GET)
    .map((call) => call.query);

test.describe('A21 trials (P-1226)', () => {
  test('the list: newest first, status in words, paged, with the tabs and the A19 link', async ({
    page,
  }) => {
    const console = await open(page);
    await expect(page.getByTestId('plans.tabs').getByRole('link')).toHaveText([
      'Plans',
      'Prices',
      'Entitlements',
      'Trials',
    ]);
    await expect(
      page.getByTestId('plans.tabs').getByRole('link', { name: 'Trials' }),
    ).toHaveAttribute('aria-current', 'page');
    const status = page.getByTestId('trials.status');
    await expect(status).toHaveCount(2);
    await expect(status.nth(0)).toHaveText('Running');
    await expect(status.nth(1)).toContainText('Converted 20 Dec 2026');
    await expect(page.getByTestId('trials.table')).toContainText('Google Play');
    await expect(page.getByTestId('trials.subscription')).toHaveAttribute(
      'href',
      `/revenue/subscriptions/${TRIAL_SUB}`,
    );
    await expect(page.getByTestId('billing.member').first()).toHaveAttribute(
      'href',
      `/members/${TRIAL_MEMBER}`,
    );
    const link = page.getByTestId('trials.flagged_link');
    await expect(page.getByTestId('trials.store_note')).toContainText(
      'A store trial flagged by billing sync has no trial row here.',
    );
    await expect(link).toHaveAttribute('href', '/revenue/subscriptions?trial_flag=any');
    expect(await violations(page)).toEqual([]);

    await page.getByRole('button', { name: /next/i }).click();
    await expect(status.nth(0)).toContainText('Cancelled 19 Dec 2026');
    await expect(status.nth(1)).toHaveText('Ended');
    expect(queries(console)).toEqual([
      'sort=started_at%3Adesc&limit=50',
      'sort=started_at%3Adesc&limit=50&cursor=trials-2',
    ]);
  });

  test('the member filter: in the URL, a bad id refused or dropped, then cleared', async ({
    page,
  }) => {
    const console = await open(page);
    await page.getByTestId('trials.member').fill('0191a2b3');
    await page.getByTestId('trials.apply').click();
    await expect(page.getByText("Enter a member's full id")).toBeVisible();
    await expect(page).not.toHaveURL(/user_id/);

    await page.getByTestId('trials.member').fill(OTHER_MEMBER);
    await page.getByTestId('trials.apply').click();
    await expect(page).toHaveURL(new RegExp(`user_id=${OTHER_MEMBER}`));
    const status = page.getByTestId('trials.status');
    await expect(status).toHaveCount(2);
    await expect(status.nth(1)).toHaveText('Ended');
    expect(queries(console).at(-1)).toBe(`sort=started_at%3Adesc&limit=50&user_id=${OTHER_MEMBER}`);

    await page.getByTestId('trials.clear').click();
    await expect(page).not.toHaveURL(/user_id/);
    await expect(page.getByTestId('trials.member')).toHaveValue('');

    // An id in the URL that is not a UUID is dropped, never sent.
    await page.goto('/revenue/trials?user_id=not-an-id');
    await expect(status).toHaveCount(2);
    expect(queries(console).every((query) => !query.includes('not-an-id'))).toBe(true);
  });

  test('P-1231: Back and Forward put the URL member back in the field and the list', async ({
    page,
  }) => {
    const console = await open(page, `/revenue/trials?user_id=${OTHER_MEMBER}`);
    const field = page.getByTestId('trials.member');
    await expect(field).toHaveValue(OTHER_MEMBER);

    // In-app navigation (the Trials tab), so the page stays mounted as Back and Forward run.
    await page.getByTestId('plans.tabs').getByRole('link', { name: 'Trials' }).click();
    await expect(page).not.toHaveURL(/user_id/);
    await expect(field).toHaveValue('');

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`user_id=${OTHER_MEMBER}`));
    await expect(field).toHaveValue(OTHER_MEMBER);
    await expect(page.getByTestId('trials.status').nth(1)).toHaveText('Ended');
    expect(queries(console).at(-1)).toBe(`sort=started_at%3Adesc&limit=50&user_id=${OTHER_MEMBER}`);

    await page.goForward();
    await expect(page).not.toHaveURL(/user_id/);
    await expect(field).toHaveValue('');
  });

  test('empty and filtered-empty', async ({ page }) => {
    const console = await open(page, `/revenue/trials?user_id=${TRIAL_SUB}`);
    await expect(page.getByTestId('trials.empty')).toHaveText('This member has no trial.');
    console.answer(GET, () => ({
      status: 200,
      json: { items: [], next_cursor: null, prev_cursor: null, has_more: false },
    }));
    await page.goto('/revenue/trials');
    await expect(page.getByTestId('trials.empty')).toHaveText('No trial yet.');
    expect(await violations(page)).toEqual([]);
  });

  test('billing.read without users.read: the member as a short id, not a link', async ({
    page,
  }) => {
    await open(page, '/revenue/trials', { permissions: ['billing.read'] });
    const member = page.getByTestId('billing.member').first();
    await expect(member).toHaveText('000abcd1');
    await expect(member).not.toHaveAttribute('href');
  });
});
