import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { fakeConsoleApi, problem, type FakeNotice } from './support/console-api';
import { ALL_VIEW_PERMISSIONS, openShell } from './support/shell';

// MOD-00-ADM-03b: the bell and `/notifications` (board A-A04d; GAP-MOD00-89, GAP-MOD00-90), the
// global search (A-A04b; GAP-MOD00-82, GAP-MOD00-83) and the approvals chip (A-A04a;
// GAP-MOD00-84). The admin is answered by `support/console-api.ts`.

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const notice = (n: number, extra: Partial<FakeNotice> = {}): FakeNotice => ({
  id: `0193b0a4-1c2d-7e3f-8a9b-${String(n).padStart(12, '0')}`,
  type: 'approval.requested',
  priority: 2,
  title: `Notice ${n}`,
  body: null,
  link: '/access/approvals',
  created_at: minutesAgo(n),
  read_at: null,
  ...extra,
});

const bell = (page: Page) => page.getByTestId('shell.bell');
const panel = (page: Page) => page.getByRole('dialog', { name: 'Notifications' });

test.describe('notifications', () => {
  test('the bell counts unread notices; the panel shows All or Unread, urgent ones marked', async ({
    page,
  }) => {
    await openShell(page, '/overview', {
      console: {
        notices: [
          notice(18, {
            title: 'Safety escalation SE-312',
            body: 'A member has not checked in after a date.',
            priority: 1,
          }),
          notice(40),
          notice(300, { read_at: minutesAgo(200) }),
        ],
      },
    });
    await expect(bell(page)).toHaveAccessibleName('Notifications, 2 unread');
    await expect(page.getByTestId('shell.bell.count')).toHaveText('2');

    await bell(page).click();
    await expect(bell(page)).toHaveAttribute('aria-expanded', 'true');
    const rows = panel(page).getByTestId('notice');
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toContainText('Safety escalation SE-312');
    await expect(rows.first()).toContainText('18 min ago');
    await expect(rows.first()).toContainText('Urgent');
    await expect(rows.nth(1)).not.toContainText('Urgent');
    expect(await violations(page)).toEqual([]);

    await panel(page).getByRole('button', { name: 'Unread', exact: true }).click();
    await expect(rows).toHaveCount(2);

    // Esc closes it and gives focus back to the bell.
    await page.keyboard.press('Escape');
    await expect(panel(page)).toBeHidden();
    await expect(bell(page)).toBeFocused();
  });

  test('opening a notice marks it read and follows its link; "Mark all read" clears the count', async ({
    page,
  }) => {
    const fake = await fakeConsoleApi(page, {
      permissions: ALL_VIEW_PERMISSIONS,
      notices: [notice(5, { link: '/access/audit' }), notice(9), notice(12)],
    });
    await openShell(page, '/overview', { session: false });
    await bell(page).click();
    await panel(page).getByTestId('notice').first().click();
    await expect(page).toHaveURL(/\/access\/audit/);
    await expect(panel(page)).toBeHidden();
    expect(fake.keys('POST /admin/v1/notifications/{notification_id}/read')).toHaveLength(1);
    await expect(bell(page)).toHaveAccessibleName('Notifications, 2 unread');

    await bell(page).click();
    await panel(page).getByRole('button', { name: 'Mark all read' }).click();
    await expect(bell(page)).toHaveAccessibleName('Notifications');
    await expect(page.getByTestId('shell.bell.count')).toBeHidden();
    await expect(panel(page).getByRole('button', { name: 'Mark all read' })).toBeDisabled();
    expect(fake.keys('POST /admin/v1/notifications/read-all')).toEqual([expect.any(String)]);
  });

  test('GAP-MOD00-31 (P-1316): a job.failed notice is worded from its type and opens Jobs, even without a link', async ({
    page,
  }) => {
    await fakeConsoleApi(page, {
      permissions: ALL_VIEW_PERMISSIONS,
      notices: [notice(4, { type: 'job.failed', title: 'retention.purge', link: null })],
    });
    await openShell(page, '/overview', { session: false });
    await bell(page).click();
    const row = panel(page).getByTestId('notice').first();
    await expect(row).toContainText('Background job retention.purge failed');
    await expect(row).toContainText('Open Jobs to see its last error.');
    await row.click();
    await expect(page).toHaveURL(/\/platform\/jobs$/);
  });

  test('a priority 1 notice is a banner: Dismiss hides it, Open follows it', async ({ page }) => {
    await openShell(page, '/overview', {
      console: {
        notices: [notice(3, { title: 'Audit chain broken', priority: 1, link: '/access/audit' })],
      },
    });
    const banner = page.getByTestId('shell.urgent');
    await expect(banner).toHaveRole('alert');
    await expect(banner).toContainText('Audit chain broken');
    await banner.getByRole('button', { name: 'Dismiss' }).click();
    await expect(banner).toBeHidden();
    // Dismissed, not read: the bell still counts it.
    await expect(bell(page)).toHaveAccessibleName('Notifications, 1 unread');

    await page.reload();
    await page.getByTestId('shell.urgent.open').click();
    await expect(page).toHaveURL(/\/access\/audit/);
    await expect(page.getByTestId('shell.urgent')).toBeHidden();
  });

  test('"See all" opens /notifications: All or Unread, a page at a time', async ({ page }) => {
    const many = Array.from({ length: 30 }, (_, i) =>
      notice(i + 1, { read_at: i % 2 ? null : minutesAgo(0) }),
    );
    await openShell(page, '/overview', { console: { notices: many } });
    await bell(page).click();
    await panel(page).getByRole('link', { name: 'See all' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible();
    const list = page.getByTestId('notifications.list').getByTestId('notice');
    await expect(list).toHaveCount(25);
    await page.getByTestId('notifications.more').click();
    await expect(list).toHaveCount(30);
    await expect(page.getByTestId('notifications.more')).toBeHidden();
    expect(await violations(page)).toEqual([]);

    await page
      .getByTestId('notifications.show')
      .getByRole('button', { name: 'Unread', exact: true })
      .click();
    await expect(page).toHaveURL(/unread=true/);
    await expect(list).toHaveCount(15);

    await page.getByTestId('notifications.read-all').click();
    await expect(page.getByText('Nothing unread')).toBeVisible();
  });

  test('P-1021: C8 a mark refused on the bell, a notice or the page is said in a toast', async ({
    page,
  }) => {
    const fake = await fakeConsoleApi(page, {
      permissions: ALL_VIEW_PERMISSIONS,
      notices: [notice(5, { link: '/notifications' }), notice(9)],
    });
    const refused = () => problem(503, 'dependency_unavailable');
    fake.answer('POST /admin/v1/notifications/read-all', refused);
    fake.answer('POST /admin/v1/notifications/{notification_id}/read', refused);
    await openShell(page, '/overview', { session: false });
    const toast = page.getByRole('region', { name: 'Notifications' });
    const sentence = /A service this needs isn.t connected or isn.t answering\./;

    await bell(page).click();
    await panel(page).getByRole('button', { name: 'Mark all read' }).click();
    await expect(toast).toContainText(sentence);
    await expect(bell(page)).toHaveAccessibleName('Notifications, 2 unread');

    await page.goto('/notifications');
    await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible();
    await page.getByTestId('notifications.read-all').click();
    await expect(toast).toContainText(sentence);

    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible();
    await page.getByTestId('notifications.list').getByTestId('notice').first().click();
    await expect(toast).toContainText(sentence);
    expect(fake.keys('POST /admin/v1/notifications/{notification_id}/read')).toHaveLength(1);
  });

  test('with nothing sent, the panel and the page say so', async ({ page }) => {
    await openShell(page, '/notifications');
    await expect(page.getByText('No notifications yet')).toBeVisible();
    await expect(bell(page)).toHaveAccessibleName('Notifications');
    await bell(page).click();
    await expect(page.getByTestId('shell.bell.empty')).toHaveText('No notifications yet');
  });
});

test.describe('global search', () => {
  const GROUPS = [
    {
      type: 'member',
      items: [
        { id: 'm1', title: 'Adaeze (…3f2a)', subtitle: '29 · Lagos · Gold', link: '/access/audit' },
        { id: 'm2', title: 'Adanna (…91c0)', link: '/access/sessions' },
      ],
    },
    { type: 'group', items: [{ id: 'g1', title: 'Adashi Lagos', link: '/access/roles' }] },
  ];

  test('"/" reaches the field; results come grouped; arrows move and Enter opens', async ({
    page,
  }) => {
    await openShell(page, '/overview', { console: { searchGroups: GROUPS } });
    await page.locator('body').press('/');
    const field = page.getByRole('combobox', { name: 'Search members, cases, payments or IPs' });
    await expect(field).toBeFocused();

    await field.fill('a');
    await expect(page.getByText('Type at least 2 characters.')).toBeVisible();

    await field.fill('ada');
    const box = page.getByRole('listbox', { name: 'Search results' });
    await expect(box.getByRole('group')).toHaveCount(2);
    const options = box.getByRole('option');
    await expect(options).toHaveCount(3);
    await expect(options.first()).toHaveAttribute('aria-selected', 'true');
    expect(await violations(page)).toEqual([]);

    await field.press('ArrowDown');
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
    await field.press('ArrowUp');
    await field.press('ArrowUp');
    await expect(options.nth(2)).toHaveAttribute('aria-selected', 'true');
    await field.press('Enter');
    await expect(page).toHaveURL(/\/access\/roles/);
    await expect(box).toBeHidden();
  });

  test('a server refusal of the length says keep typing or too long, with no number and no error (P-1027)', async ({
    page,
  }) => {
    // The server enforces admin.search_query_min_chars / _max_chars, here stricter than the
    // contract's 2..100 the box checks itself.
    const fake = await fakeConsoleApi(page, { permissions: ALL_VIEW_PERMISSIONS });
    fake.answer('POST /admin/v1/search', (body) =>
      problem(422, 'validation', {
        errors: [
          {
            path: 'q',
            code: ((body as { q: string }).q ?? '').length < 4 ? 'too_short' : 'too_long',
          },
        ],
      }),
    );
    await openShell(page, '/overview', { session: false });
    const field = page.getByTestId('shell.search');
    const results = page.getByTestId('shell.search.results');
    await field.fill('ada');
    await expect(results).toHaveText('Keep typing.');
    await expect(results.getByRole('alert')).toHaveCount(0);
    await field.fill('x'.repeat(40));
    await expect(results).toHaveText("That's too long.");
    await expect(results.getByRole('alert')).toHaveCount(0);
  });

  // P-1282 (TRX-1056, GAP-MOD05-20): an e-mail or phone typed in the box never travels in a URL.
  test('P-1282: the term goes in a POST body; no request URL carries it', async ({ page }) => {
    const urls: string[] = [];
    page.on('request', (request) => urls.push(request.url()));
    const fake = await fakeConsoleApi(page, {
      permissions: ALL_VIEW_PERMISSIONS,
      searchGroups: GROUPS,
    });
    await openShell(page, '/overview', { session: false });
    const term = 'ada.lovelace@example.test';
    await page.getByTestId('shell.search').fill(term);
    await expect(page.getByTestId('shell.search.empty')).toBeVisible();
    await expect.poll(() => fake.sent('POST /admin/v1/search')).toContainEqual({ q: term });
    for (const url of urls) {
      const decoded = decodeURIComponent(url);
      expect(decoded).not.toContain('ada.lovelace');
      expect(decoded).not.toContain('q=');
    }
  });

  test('no match says so; Esc closes the results', async ({ page }) => {
    await openShell(page, '/overview', { console: { searchGroups: GROUPS } });
    const field = page.getByTestId('shell.search');
    await field.fill('qwzx');
    await expect(page.getByTestId('shell.search.empty')).toContainText('No matches for "qwzx"');
    await field.press('Escape');
    await expect(page.getByTestId('shell.search.results')).toBeHidden();
  });
});

test.describe('P-1021 (C7): too many searches', () => {
  test('P-1021: C7 a 429 on the search says how long to wait, from retry_after_seconds', async ({
    page,
  }) => {
    const fake = await fakeConsoleApi(page, { permissions: ALL_VIEW_PERMISSIONS });
    fake.answer('POST /admin/v1/search', () =>
      problem(429, 'rate_limited', { retry_after_seconds: 20 }),
    );
    await openShell(page, '/overview', { session: false });
    await page.getByTestId('shell.search').fill('ada');
    await expect(page.getByRole('alert').filter({ hasText: 'searches' })).toHaveText(
      'Too many searches in a short time. Try again in 20 seconds.',
    );
    await expect(page.getByText('Search isn’t available right now.')).toHaveCount(0);
  });
});

test.describe('approvals chip (GAP-MOD00-84)', () => {
  /** A super admin: every view permission, and `approvals.read`. */
  const APPROVERS = [...ALL_VIEW_PERMISSIONS, 'approvals.read', 'approvals.decide'];
  const COUNT = 'GET /admin/v1/approvals/count';
  const counted = (count: number) => ({ status: 200, json: { count } });

  test('says how many wait for the admin, from the count, and links to them', async ({ page }) => {
    const fake = await fakeConsoleApi(page, { permissions: APPROVERS });
    fake.answer(COUNT, () => counted(6));
    await openShell(page, '/overview', { session: false });
    const chip = page.getByTestId('shell.approvals-chip');
    await expect(chip).toHaveText('6 waiting for you');
    await expect(chip).toHaveAttribute('title', 'Approvals waiting for you');
    const asked = fake.state.calls.find((call) => call.path === '/admin/v1/approvals/count');
    expect(new URLSearchParams(asked?.query)).toEqual(new URLSearchParams({ tab: 'waiting' }));
    expect(fake.state.calls.filter((call) => call.path === '/admin/v1/approvals')).toEqual([]);
    await chip.click();
    await expect(page).toHaveURL(/\/access\/approvals\?tab=waiting/);
  });

  test('shows the whole count with no cap, and is hidden at zero', async ({ page }) => {
    const fake = await fakeConsoleApi(page, { permissions: APPROVERS });
    fake.answer(COUNT, () => counted(250));
    await openShell(page, '/overview', { session: false });
    await expect(page.getByTestId('shell.approvals-chip')).toHaveText('250 waiting for you');

    fake.answer(COUNT, () => counted(0));
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByTestId('shell.approvals-chip')).toBeHidden();
  });

  test('is hidden when the count cannot be read, and the page still works', async ({ page }) => {
    const fake = await fakeConsoleApi(page, { permissions: APPROVERS });
    fake.answer(COUNT, () => problem(503, 'dependency_unavailable'));
    await openShell(page, '/overview', { session: false });
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByTestId('shell.approvals-chip')).toBeHidden();
    expect(fake.state.calls.some((call) => call.path === '/admin/v1/approvals/count')).toBe(true);
  });

  test('a count that fails on a later read hides the chip, not a stale number', async ({
    page,
  }) => {
    const fake = await fakeConsoleApi(page, { permissions: APPROVERS });
    let reads = 0;
    fake.answer(COUNT, () => (++reads === 1 ? counted(6) : problem(503, 'dependency_unavailable')));
    await openShell(page, '/overview', { session: false });
    const chip = page.getByTestId('shell.approvals-chip');
    await expect(chip).toHaveText('6 waiting for you');
    // The tab comes back into view: the chip reads the count again, and this time it fails.
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(() => reads).toBeGreaterThan(1);
    await expect(chip).toBeHidden();
  });

  test('is not asked for without approvals.read', async ({ page }) => {
    const fake = await fakeConsoleApi(page, {
      permissions: ['audit.read'],
      roleKeys: ['auditor'],
    });
    await openShell(page, '/access/audit', { session: false });
    await expect(page.getByTestId('shell.approvals-chip')).toBeHidden();
    expect(fake.state.calls.filter((call) => call.path.startsWith('/admin/v1/approvals'))).toEqual(
      [],
    );
  });
});
