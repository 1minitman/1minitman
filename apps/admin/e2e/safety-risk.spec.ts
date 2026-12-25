import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { M360, answerDuplicates, answerMember360 } from './support/member360';
import { answerMembers } from './support/members';
import { answerRbac } from './support/rbac';
import {
  BAN_APPROVAL,
  HASH_BANNED,
  HASH_RISKY,
  HASH_WAITING,
  LINKED,
  MEMBER,
  OUTSIDE,
  PENDING_APPROVAL,
  REVIEWED_AT,
  answerSafetyRisk,
} from './support/safety-risk';
import { mockSystem } from './support/shell';

// Admin spec A17 `/safety/risk` (MOD-09-ADM-03 part c, P-0795; TRX-570; coordinator, 22 Dec
// 2026): cross-border and block counts and a member's related accounts for `cases.read`; device
// and IP reputation for `network.read` held globally. The page opens for either and shows the
// tabs the admin holds. Related-account reviews are made in place (`cases.claim`); a device ban
// is an approval request (`users.ban`), enforced at sign-in since P-0864 (GAP-MOD09-68). No IP
// address and no device or IP filter is put in the URL (Q5).

const EVERYTHING = ['cases.read', 'cases.claim', 'network.read', 'users.ban'];

const open = async (
  page: Page,
  path = '/safety/risk',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: { scoped?: boolean } = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: EVERYTHING, ...initial });
  answerRbac(console);
  answerApprovals(console);
  const fake = answerSafetyRisk(console, options);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

const tab = (page: Page, name: string) =>
  page.getByRole('group', { name: 'Risk views' }).getByRole('button', { name, exact: true });
const queriesOf = (console: { state: FakeState }, path: string) =>
  console.state.calls.filter((call) => call.path === path).map((call) => call.query);
const linkRow = (page: Page, name: string) =>
  page.getByTestId('links.table').getByRole('row').filter({ hasText: name });
const deviceRow = (page: Page, hash: string) =>
  page
    .getByTestId('devices.table')
    .getByRole('row')
    .filter({ has: page.getByTestId('devices.hash').getByText(hash.slice(0, 12)) });

test.describe('the risk counts (A17, P-0795)', () => {
  test('cross-border: the limit, members at it, one outside the countries by id, pairs summed', async ({
    page,
  }) => {
    const { console } = await open(page);
    await expect(tab(page, 'Cross-border')).toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveURL(/\/safety\/risk$/);
    await expect.poll(() => queriesOf(console, '/admin/v1/risk/cross-border')).toEqual(['days=30']);

    const gold = page.getByTestId('risk.new_gold_abroad');
    await expect(gold).toContainText('may start 5 conversations abroad');
    const items = page.getByTestId('risk.new_gold_abroad.list.item');
    await expect(items.nth(0)).toContainText('Ada');
    await expect(items.nth(0)).toContainText('At the limit');
    await expect(items.nth(0).getByRole('link', { name: 'Ada' })).toHaveAttribute(
      'href',
      `/members/${MEMBER}`,
    );
    // Outside the admin's countries: the id only, no link (GAP-MOD09-71).
    await expect(items.nth(1).getByTestId('risk.member_outside')).toContainText(OUTSIDE);
    await expect(items.nth(1)).toContainText('Outside your countries');
    await expect(items.nth(1).getByRole('link')).toHaveCount(0);
    await expect(items.nth(1)).not.toContainText('At the limit');

    await expect(page.getByRole('img', { name: 'Filtered message requests by day' })).toBeVisible();
    await expect(page.getByRole('img', { name: 'Money-scam escalations by day' })).toBeVisible();

    const pairs = page.getByTestId('risk.warned_messages.row');
    await expect(pairs).toHaveCount(2);
    await expect(pairs.nth(0)).toHaveText(/NG\s*GB\s*7/);
    await expect(pairs.nth(1)).toHaveText(/GH\s*Unknown\s*3/);
    await expect(page.getByTestId('risk.money_report_members.list')).toContainText('Ade · 3');
  });

  test('the window and the country are in the URL and asked for', async ({ page }) => {
    const { console } = await open(page);
    await page.getByTestId('risk.days').selectOption('7');
    await expect(page).toHaveURL(/[?&]days=7(&|$)/);
    await page.getByTestId('risk.country').fill('gh');
    await expect(page).toHaveURL(/[?&]country=GH(&|$)/);
    await expect
      .poll(() => queriesOf(console, '/admin/v1/risk/cross-border').at(-1))
      .toBe('days=7&country=GH');
    await page.getByTestId('risk.days').selectOption('30');
    await expect(page).not.toHaveURL(/days=/);

    // A day count asked for by URL that the list does not offer is kept and shown.
    await page.goto('/safety/risk?days=45');
    await expect(page.getByTestId('risk.days')).toHaveValue('45');
  });

  test('blocks: by day as a chart, by surface in words, the unblock rate; never who blocked whom', async ({
    page,
  }) => {
    await open(page, '/safety/risk?tab=blocks');
    await expect(tab(page, 'Blocks')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('img', { name: 'Blocks by day' })).toBeVisible();
    await expect(page.getByTestId('risk.by_surface.item')).toHaveText([
      'Chat menu · 14',
      'While reporting · 7',
    ]);
    await expect(page.getByTestId('risk.unblock_rate')).toContainText('13%');
    await expect(page.getByTestId('risk.blocked_by_many.list')).toContainText('Ade · 11');
    await expect(page.getByTestId('risk.blocks')).toContainText('Who blocked whom is never listed');
  });

  test('a chart can be read as a table', async ({ page }) => {
    await open(page, '/safety/risk?tab=blocks');
    const view = page.getByRole('group', { name: 'View as' });
    await view.getByRole('button', { name: 'Show as table' }).click();
    await expect(page.getByRole('table', { name: 'Blocks by day' })).toContainText('12');
  });
});

test.describe('the tabs each permission opens (A17, P-0795)', () => {
  test('cases.read alone: the count tabs and related accounts', async ({ page }) => {
    await open(page, '/safety/risk', { permissions: ['cases.read'] });
    await expect(page.getByRole('group', { name: 'Risk views' }).getByRole('button')).toHaveText([
      'Cross-border',
      'Blocks',
      'Related accounts',
    ]);
  });

  test('network.read alone: devices first, with no tab in the URL; a count tab asked for is not shown', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/risk?tab=blocks', {
      permissions: ['network.read'],
    });
    await expect(page.getByRole('group', { name: 'Risk views' }).getByRole('button')).toHaveText([
      'Devices',
      'IP addresses',
    ]);
    await expect(tab(page, 'Devices')).toHaveAttribute('aria-pressed', 'true');
    expect(queriesOf(console, '/admin/v1/risk/blocks')).toEqual([]);
    await tab(page, 'IP addresses').click();
    await expect(page).toHaveURL(/[?&]tab=ips(&|$)/);
    await tab(page, 'Devices').click();
    await expect(page).not.toHaveURL(/tab=/);
  });

  test('a network.read grant that is not global: the views say so', async ({ page }) => {
    await open(page, '/safety/risk?tab=devices', {}, { scoped: true });
    await expect(page.getByTestId('risk.needs_global')).toContainText(
      'This view needs a global grant',
    );
    await tab(page, 'IP addresses').click();
    await expect(page.getByTestId('risk.needs_global')).toBeVisible();
  });

  test('the nav item shows for either permission, and for neither the page is refused', async ({
    page,
  }) => {
    await open(page, '/safety/risk', { permissions: ['network.read'] });
    await expect(page.getByRole('link', { name: 'Risk', exact: true })).toBeVisible();
    await open(page, '/safety/risk', { permissions: ['cases.read'] });
    await expect(page.getByRole('link', { name: 'Risk', exact: true })).toBeVisible();
    await mockSystem(page);
    await fakeConsoleApi(page, { permissions: ['audit.read'] });
    await page.goto('/safety/risk');
    await expect(page.getByTestId('shell.access.denied')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Risk', exact: true })).toHaveCount(0);
  });

  test('an admin with only network.read follows the nav item and the page opens', async ({
    page,
  }) => {
    await open(page, '/access/sessions', { permissions: ['network.read'] });
    const nav = page.getByRole('navigation', { name: 'Main' });
    await nav.getByRole('button', { name: 'Trust & Safety' }).click();
    await nav.getByRole('link', { name: 'Risk', exact: true }).click();
    await expect(page).toHaveURL(/\/safety\/risk$/);
    await expect(page.getByTestId('devices.table')).toBeVisible();
    await expect(page.getByTestId('shell.access.denied')).toHaveCount(0);
  });
});

test.describe('related accounts (A17, P-0795)', () => {
  test('a member by id: links either way, banned in words, one outside the countries by id', async ({
    page,
  }) => {
    await open(page, '/safety/risk?tab=links');
    await expect(page.getByTestId('risk.links_empty')).toBeVisible();
    await expect(page.getByTestId('risk.show_links')).toBeDisabled();
    await page.getByTestId('risk.member_id').fill(MEMBER.toUpperCase());
    await page.getByTestId('risk.show_links').click();
    await expect(page).toHaveURL(new RegExp(`[?&]user=${MEMBER}(&|$)`));

    await expect(linkRow(page, 'Ade')).toContainText('Same device');
    await expect(linkRow(page, 'Ade')).toContainText('92%');
    await expect(linkRow(page, 'Ade')).toContainText('Not reviewed');
    await expect(linkRow(page, 'Bisi')).toContainText('Banned');
    await expect(linkRow(page, 'Bisi')).toContainText('Confirmed');
    await expect(linkRow(page, 'Bisi')).toContainText('Tola');
    await expect(linkRow(page, OUTSIDE)).toContainText('Outside your countries');
  });

  test('a review: If-Match as "unreviewed" or the review time; a reason; saved in words', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/risk?tab=links&user=${MEMBER}`);
    await linkRow(page, 'Ade').getByTestId('links.review_open').click();
    const panel = page.getByTestId('links.review_panel');
    await expect(panel).toContainText('Now: Not reviewed.');
    await panel.getByRole('button', { name: 'Not a duplicate' }).click();
    await panel.getByTestId('links.send').click();
    await expect(panel).toContainText('Give a reason of 5 to 2,000 characters.');
    expect(
      console.sent('PATCH /admin/v1/risk/identity-links/00000000-0000-4000-8000-000000000001'),
    ).toEqual([]);

    await panel.getByTestId('rbac.reason').fill('Different people, same family phone.');
    await panel.getByTestId('links.send').click();
    await expect(page.getByTestId('links.saved')).toContainText('Review saved: Not a duplicate.');
    const patches = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(patches.map((call) => [call.ifMatch, call.body])).toEqual([
      [
        '"unreviewed"',
        { review_status: 'not_duplicate', reason: 'Different people, same family phone.' },
      ],
    ]);
    expect(patches[0]?.idempotencyKey).toBeTruthy();

    await linkRow(page, 'Bisi').getByTestId('links.review_open').click();
    await page.getByTestId('rbac.reason').fill('Confirmed again after the appeal.');
    await page.getByTestId('links.send').click();
    await expect(page.getByTestId('links.saved')).toBeVisible();
    expect(console.state.calls.filter((call) => call.method === 'PATCH').at(-1)?.ifMatch).toBe(
      `"${REVIEWED_AT}"`,
    );
  });

  test('reviewed meanwhile is 412, and "Load the latest" closes the form and reads again', async ({
    page,
  }) => {
    const { links } = await open(page, `/safety/risk?tab=links&user=${MEMBER}`);
    await linkRow(page, 'Ade').getByTestId('links.review_open').click();
    links[0]!.reviewed_at = '2026-12-22T09:00:00.000000Z';
    links[0]!.review_status = 'confirmed';
    await page.getByTestId('rbac.reason').fill('Same device, same face.');
    await page.getByTestId('links.send').click();
    await expect(page.getByTestId('links.stale')).toContainText('Someone reviewed this link');
    await expect(page.getByTestId('links.send')).toBeDisabled();
    await page.getByRole('button', { name: 'Load the latest' }).click();
    await expect(page.getByTestId('links.review_panel')).toHaveCount(0);
    await expect(linkRow(page, 'Ade')).toContainText('Confirmed');
  });

  test('without cases.claim the links are read only', async ({ page }) => {
    await open(page, `/safety/risk?tab=links&user=${MEMBER}`, { permissions: ['cases.read'] });
    await expect(linkRow(page, 'Ade')).toBeVisible();
    await expect(page.getByTestId('links.review_open')).toHaveCount(0);
  });

  test('the member’s page leads to their related accounts', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ['users.read', 'cases.read'] });
    answerRbac(console);
    answerMembers(console);
    answerMember360(console);
    answerDuplicates(console);
    await page.goto(`/members/${M360}?tab=safety`);
    await expect(page.getByTestId('member360.section-identity_links')).toBeVisible();
    await expect(page.getByTestId('member360.related_accounts')).toHaveAttribute(
      'href',
      `/safety/risk?tab=links&user=${M360}`,
    );

    await mockSystem(page);
    const reader = await fakeConsoleApi(page, { permissions: ['users.read'] });
    answerRbac(reader);
    answerMembers(reader);
    answerMember360(reader);
    answerDuplicates(reader);
    await page.goto(`/members/${M360}?tab=safety`);
    await expect(page.getByTestId('member360.section-identity_links')).toBeVisible();
    await expect(page.getByTestId('member360.related_accounts')).toHaveCount(0);
  });
});

test.describe('devices and IP addresses (A17, P-0795)', () => {
  test('devices: by risk; reasons as codes; banned, with no not-enforced note (P-0864); a waiting request', async ({
    page,
  }) => {
    await open(page, '/safety/risk?tab=devices');
    const hashes = page.getByTestId('devices.hash');
    await expect(hashes).toHaveText([
      `${HASH_BANNED.slice(0, 12)}…`,
      `${HASH_RISKY.slice(0, 12)}…`,
      `${HASH_WAITING.slice(0, 12)}…`,
    ]);
    await expect(deviceRow(page, HASH_RISKY).getByTestId('devices.reasons')).toHaveText(
      'farm, emulator',
    );
    await expect(deviceRow(page, HASH_RISKY)).toContainText('87%');
    const banned = deviceRow(page, HASH_BANNED);
    await expect(banned.getByTestId('devices.ban')).toContainText('Banned');
    await expect(banned.getByTestId('devices.not_enforced')).toHaveCount(0);
    await expect(banned).toContainText('Account farm');
    await expect(banned.getByTestId('devices.do_unban')).toBeVisible();
    const waiting = deviceRow(page, HASH_WAITING);
    await expect(waiting).toContainText('Waiting for approval');
    await expect(waiting.getByTestId('rbac.view-request')).toHaveAttribute(
      'href',
      `/access/approvals/${PENDING_APPROVAL}`,
    );
    await expect(waiting.getByTestId('devices.ban')).not.toContainText('Banned');
    await expect(waiting.getByRole('button', { name: /Ban device|Lift ban/ })).toHaveCount(0);
  });

  test('a ban: its reason checked, no not-enforced note (P-0864), sent for approval; the filters stay out of the URL', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/risk?tab=devices');
    await page.getByTestId('devices.banned_filter').selectOption('false');
    await page.getByTestId('devices.sort').selectOption('last_seen_at:desc');
    await expect(page).toHaveURL(/\/safety\/risk\?tab=devices$/);
    await expect
      .poll(() => queriesOf(console, '/admin/v1/risk/devices').at(-1))
      .toBe('limit=50&sort=last_seen_at%3Adesc&banned=false');

    await deviceRow(page, HASH_RISKY).getByTestId('devices.do_ban').click();
    const panel = page.getByTestId('devices.panel');
    await expect(panel.getByTestId('devices.panel_not_enforced')).toHaveCount(0);
    await panel.getByTestId('devices.ban_reason').fill('farm');
    await panel.getByTestId('rbac.reason').fill('Six accounts from one emulator.');
    await panel.getByTestId('devices.send').click();
    await expect(panel).toContainText('Give a ban reason of 5 to 500 characters.');
    await panel.getByTestId('devices.ban_reason').fill('Account farm on an emulator');
    await panel.getByTestId('devices.send').click();
    await expect(page.getByTestId('rbac.sent')).toContainText(`…${BAN_APPROVAL.slice(-4)}`);
    await expect(page.getByTestId('devices.panel')).toHaveCount(0);
    expect(console.sent(`POST /admin/v1/risk/devices/${HASH_RISKY}/ban`)).toEqual([
      { ban_reason: 'Account farm on an emulator', reason: 'Six accounts from one emulator.' },
    ]);
    expect(console.keys(`POST /admin/v1/risk/devices/${HASH_RISKY}/ban`)[0]).toBeTruthy();
  });

  test('lifting a ban; a device already in that state is the API’s problem', async ({ page }) => {
    const { console, state } = await open(page, '/safety/risk?tab=devices');
    state.illegal = true;
    await deviceRow(page, HASH_BANNED).getByTestId('devices.do_unban').click();
    const panel = page.getByTestId('devices.panel');
    await expect(panel.getByTestId('devices.ban_reason')).toHaveCount(0);
    await expect(panel.getByTestId('devices.panel_not_enforced')).toHaveCount(0);
    await panel.getByTestId('rbac.reason').fill('Owner proved it is their own phone.');
    await panel.getByTestId('devices.send').click();
    // P-1016 (A4): the refusal is said and the panel, made from the old row, closes; it is
    // opened again from the row as read now.
    await expect(
      page.getByText('That has already changed. Refresh to see where it stands now.'),
    ).toBeVisible();
    await expect(panel).toHaveCount(0);
    state.illegal = false;
    await deviceRow(page, HASH_BANNED).getByTestId('devices.do_unban').click();
    await panel.getByTestId('rbac.reason').fill('Owner proved it is their own phone.');
    await panel.getByTestId('devices.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent(`POST /admin/v1/risk/devices/${HASH_BANNED}/unban`)).toHaveLength(2);
  });

  test('P-1016: A4 a ban refused as illegal_state reads the devices again, so the row shows the ban', async ({
    page,
  }) => {
    const { console, devices, state } = await open(page, '/safety/risk?tab=devices');
    const risky = deviceRow(page, HASH_RISKY);
    await expect(risky.getByTestId('devices.do_ban')).toBeVisible();
    const reads = () =>
      console.state.calls.filter((call) => call.path === '/admin/v1/risk/devices');
    // Another admin's ban lands while this page still shows the device as not banned.
    Object.assign(
      devices.find((item) => item.fingerprint_hash === HASH_RISKY)!,
      {
        banned_at: '2026-12-24T10:00:00Z',
        ban_reason: 'Banned meanwhile',
        banned_by: { admin_id: '0191a2b3-c4d5-7e6f-8a9b-c00000000001', display_name: 'Tola' },
      },
    );
    state.illegal = true;
    await risky.getByTestId('devices.do_ban').click();
    const panel = page.getByTestId('devices.panel');
    await panel.getByTestId('devices.ban_reason').fill('Account farm on an emulator');
    await panel.getByTestId('rbac.reason').fill('Six accounts from one emulator.');
    await console.settled();
    const before = reads().length;
    await panel.getByTestId('devices.send').click();
    // The panel, made from the old row, closes and says why; it does not offer the same ban again.
    await expect(
      page.getByText('That has already changed. Refresh to see where it stands now.'),
    ).toBeVisible();
    await expect(panel).toHaveCount(0);
    await expect.poll(() => reads().length).toBeGreaterThan(before);
    await expect(risky.getByTestId('devices.ban')).toContainText('Banned');
    await expect(risky).toContainText('Banned meanwhile');
    expect(console.sent(`POST /admin/v1/risk/devices/${HASH_RISKY}/ban`)).toHaveLength(1);
  });

  test('without users.ban there is no ban action', async ({ page }) => {
    await open(page, '/safety/risk?tab=devices', { permissions: ['network.read'] });
    await expect(deviceRow(page, HASH_RISKY)).toBeVisible();
    await expect(page.getByRole('button', { name: /Ban device|Lift ban/ })).toHaveCount(0);
  });

  test('IP addresses: in full, unknowns in words; filters asked for, never in the URL', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/risk?tab=ips');
    await expect(page.getByTestId('ips.ip')).toHaveText(['203.0.113.7', '198.51.100.20']);
    const unknown = page
      .getByTestId('ips.table')
      .getByRole('row')
      .filter({ hasText: '198.51.100.20' });
    await expect(unknown.getByTestId('ips.vpn')).toHaveText('Unknown');
    await expect(unknown.getByTestId('ips.hosting')).toHaveText('No');
    await page.getByTestId('ips.vpn_filter').selectOption('true');
    await expect(page.getByTestId('ips.ip')).toHaveText(['203.0.113.7']);
    await page.getByTestId('ips.sort').selectOption('updated_at:desc');
    await expect
      .poll(() => queriesOf(console, '/admin/v1/risk/ips').at(-1))
      .toBe('limit=50&sort=updated_at%3Adesc&is_vpn=true');
    await expect(page).toHaveURL(/\/safety\/risk\?tab=ips$/);
  });
});

test.describe('accessibility (A17, P-0795)', () => {
  for (const [path, ready] of [
    ['/safety/risk', 'risk.cross_border'],
    ['/safety/risk?tab=blocks', 'risk.blocks'],
    ['/safety/risk?tab=devices', 'devices.table'],
    ['/safety/risk?tab=ips', 'ips.table'],
    [`/safety/risk?tab=links&user=${MEMBER}`, 'links.table'],
  ] as const) {
    test(`no axe violations in light and dark: ${path}`, async ({ page }) => {
      await open(page, path);
      await expect(page.getByTestId(ready)).toBeVisible();
      expect(await violations(page)).toEqual([]);
      await page.evaluate(() => document.documentElement.classList.add('dark'));
      expect(await violations(page)).toEqual([]);
    });
  }
});

// The linked member of a link is shown by nickname; its page is theirs.
test('a linked member opens their page', async ({ page }) => {
  await open(page, `/safety/risk?tab=links&user=${MEMBER}`);
  await expect(linkRow(page, 'Ade').getByRole('link', { name: 'Ade' })).toHaveAttribute(
    'href',
    `/members/${LINKED}`,
  );
});
