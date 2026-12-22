import { expect, test, type Page } from '@playwright/test';
import { fakeConsoleApi } from './support/console-api';
import { mockSystem } from './support/shell';

// P-0830 (TRX-604; coordinator, 22 Dec 2026): every list page reads its URL search through its
// own validator again (`useValidSearch`), so a stray key or a bad value in the address never
// reaches the API, which would refuse it and leave the page broken. Each page opens with junk in
// the URL; the list request it sends must hold none of it. Sign-in keeping its `next` beside a
// stray key is in `auth.spec.ts`.

const PERMISSIONS = [
  'users.read',
  'admins.read',
  'audit.read',
  'cases.read',
  'reports.read',
  'support.tickets',
  'macros.manage',
  'help.manage',
  'appeals.decide',
  'sanctions.manage',
];

/** A stray key, and the same bad value for keys the pages do filter on. */
const JUNK = 'junk=zz9&status=zz9&sort=zz9&kind=zz9&severity=zz9&topic=zz9&q_type=zz9&cursor_x=zz9';

const PAGES: { path: string; api: string }[] = [
  { path: '/members', api: '/admin/v1/members' },
  { path: '/access/admins', api: '/admin/v1/admins' },
  { path: '/access/approvals', api: '/admin/v1/approvals' },
  { path: '/access/audit', api: '/admin/v1/audit' },
  { path: '/safety/cases', api: '/admin/v1/cases' },
  { path: '/safety/reports', api: '/admin/v1/reports' },
  { path: '/support/inbox', api: '/admin/v1/support/tickets' },
  { path: '/support/macros', api: '/admin/v1/support/macros' },
  { path: '/safety/macros', api: '/admin/v1/macros' },
  { path: '/support/feedback', api: '/admin/v1/feedback' },
  { path: '/support/help', api: '/admin/v1/help/articles' },
  { path: '/safety/rules', api: '/admin/v1/abuse-rules' },
  { path: '/safety/appeals', api: '/admin/v1/appeals' },
  { path: '/safety/sanctions', api: '/admin/v1/sanctions/ladder' },
  { path: '/safety/risk', api: '/admin/v1/risk/cross-border' },
];

const listRequest = (page: Page, api: string) =>
  page.waitForRequest((request) => {
    const url = new URL(request.url());
    return request.method() === 'GET' && url.pathname === api;
  });

test.describe('a bad URL parameter is dropped, not sent (P-0830)', () => {
  for (const { path, api } of PAGES) {
    test(`${path}: only what the page accepts reaches ${api}`, async ({ page }) => {
      await mockSystem(page);
      await fakeConsoleApi(page, { permissions: PERMISSIONS });
      const sent = listRequest(page, api);
      await page.goto(`${path}?${JUNK}`);
      const query = new URL((await sent).url()).search;
      expect({ path, query: query.includes('zz9') || query.includes('junk') }).toEqual({
        path,
        query: false,
      });
    });
  }

  test('signed-out keeps its reason beside a stray key', async ({ page }) => {
    await mockSystem(page);
    await page.goto('/signed-out?reason=session-ended&junk=zz9');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your session ended');
  });
});
