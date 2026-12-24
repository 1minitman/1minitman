import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { ALL_VIEW_PERMISSIONS, openShell } from './support/shell';

// A04 stage B's rest (MOD-00-ADM-03, P-0893; coordinator, 24 Dec 2026): the review queues' counts
// beside their navigation items, overdue in words, for the queues the admin may read; and
// members in the global search, by nickname or id, never by email or phone, which the sheet sends
// to the Members page.

const COUNTS = [
  { queue: 'badges', open: 14, overdue: 3 },
  { queue: 'cases', open: 5, overdue: 0 },
  { queue: 'escalations', open: 2, overdue: null },
];

const open = async (
  page: Page,
  state: Partial<Omit<FakeState, 'calls'>> = {},
  counts: unknown[] = COUNTS,
) => {
  const console = await fakeConsoleApi(page, { permissions: ALL_VIEW_PERMISSIONS, ...state });
  console.answer('GET /admin/v1/queues/counts', () => ({ status: 200, json: { items: counts } }));
  await openShell(page, '/overview', { session: false });
  return console;
};

const safety = async (page: Page) => {
  const nav = page.getByRole('navigation', { name: 'Main' });
  const group = nav.getByRole('button', { name: 'Trust & Safety' });
  if ((await group.getAttribute('aria-expanded')) !== 'true') await group.click();
  return nav;
};

test.describe('queue counts (A04, P-0893)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('beside each queue the admin reads: open, and overdue in words', async ({ page }) => {
    await open(page);
    const nav = await safety(page);
    const count = (name: RegExp) => nav.getByRole('link', { name }).getByTestId('nav.queue_count');
    await expect(count(/^Black Badge review/)).toHaveText('14 · 3 overdue');
    await expect(count(/^Cases/)).toHaveText('5');
    await expect(count(/^Safety desk/)).toHaveText('2');
    // A queue the answer leaves out shows no count.
    await expect(count(/^Media moderation/)).toHaveCount(0);
    expect(await violations(page)).toEqual([]);
  });

  test('an admin who reads no review queue is never asked', async ({ page }) => {
    const console = await open(page, { permissions: ['audit.read'] });
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    expect(console.state.calls.some((call) => call.path.endsWith('/queues/counts'))).toBe(false);
  });
});

test.describe('members in the global search (A04, P-0893)', () => {
  test('a member is found by nickname under "Members" and opens the member', async ({ page }) => {
    await open(page, {
      searchGroups: [
        {
          type: 'members',
          items: [
            {
              id: '0191a2b3-c4d5-7e6f-8a9b-d10000000001',
              title: 'Amaka',
              subtitle: '…10000001 · NG',
              link: '/members/0191a2b3-c4d5-7e6f-8a9b-d10000000001',
            },
          ],
        },
      ],
    });
    const field = page.getByTestId('shell.search');
    await field.fill('ama');
    const box = page.getByRole('listbox', { name: 'Search results' });
    await expect(box.getByRole('group', { name: 'Members' })).toBeVisible();
    await expect(box.getByRole('option')).toContainText('…10000001 · NG');
    await expect(page.getByTestId('shell.search.identifier')).toHaveCount(0);
  });

  test('an email or a phone is sent to the Members page', async ({ page }) => {
    await open(page);
    const field = page.getByTestId('shell.search');
    for (const typed of ['ada@example.com', '+234 803 000 0123']) {
      await field.fill(typed);
      const hint = page.getByTestId('shell.search.identifier');
      await expect(hint).toContainText('Search by email or phone on Members.');
      await expect(hint.getByRole('link', { name: 'Open Members' })).toHaveAttribute(
        'href',
        '/members',
      );
    }
  });
});
