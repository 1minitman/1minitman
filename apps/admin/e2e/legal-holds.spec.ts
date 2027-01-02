import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import {
  EXPIRED_HOLD,
  HELD_MEMBER,
  INCIDENT,
  LIVE_HOLD,
  LONG_REASON,
  PLACE_APPROVAL,
  RELEASED_HOLD,
  RELEASE_APPROVAL,
  REVIEW_APPROVAL,
  WAITING_HOLD,
  answerLegalHolds,
} from './support/legal-holds';
import { answerDeletions } from './support/privacy-deletions';
import { answerPrivacyReads } from './support/privacy-reads';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// A36 `/members/privacy`, the Legal holds tab (MOD-16-ADM-02, P-1376, TRX-1151; coordinator,
// 31 Dec 2026): the register with its filters (the scope id never in the URL), the hold's page
// with the reason in full, and the three approval requests: place, release, new review date. The
// page's clock is fixed on 31 Dec 2026 so the review dates stay in the future.

const HOLDER = ['privacy.legal_holds'];
const LIST = 'GET /admin/v1/privacy/legal-holds';
const PLACE = 'POST /admin/v1/privacy/legal-holds';

const open = async (
  page: Page,
  path = '/members/privacy',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await page.clock.install({ time: new Date('2026-12-31T12:00:00Z') });
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: HOLDER, ...initial });
  answerRbac(console);
  const fake = answerLegalHolds(console);
  answerDeletions(console);
  answerPrivacyReads(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

const refs = (page: Page) => page.getByTestId('holds.table').getByTestId('holds.ref');

test.describe('A36 legal holds (P-1376)', () => {
  test('the register: every hold, its status in words, the reason cut, review due marked', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Data and privacy');
    await expect(refs(page)).toHaveText(['LH-001', 'LH-002', 'LH-003', 'LH-004']);
    const statuses = page.getByTestId('holds.table').getByTestId('holds.status');
    await expect(statuses).toHaveText([
      'Live',
      'Waiting for approval',
      'Approval expired, still protecting',
      'Released',
    ]);
    // The list shows the reason's first line only (coordinator: in full on the hold's page).
    const first = page.getByTestId('holds.table').getByTestId('holds.reason').first();
    await expect(first).toContainText('Regulator inquiry');
    await expect(first).not.toContainText('Second line');
    // LH-002's review date has passed and it still protects: "Review due".
    await expect(page.getByTestId('holds.table').getByTestId('holds.review').nth(1)).toContainText(
      'Review due',
    );
    await expect(page.getByTestId('holds.table').getByTestId('holds.scope').nth(1)).toContainText(
      'Security incident',
    );
    await expect(page.getByRole('link', { name: 'Data and privacy' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  test('filters: status, scope and review due in the URL; the scope id only in the page', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('holds.filter_status').selectOption('pending_approval');
    await expect(page).toHaveURL(/status=pending_approval/);
    await expect(refs(page)).toHaveText(['LH-002', 'LH-003']);
    await page.getByTestId('holds.filter_scope_kind').selectOption('security_incident');
    await expect(page).toHaveURL(/scope_kind=security_incident/);
    await expect(refs(page)).toHaveText(['LH-002']);
    await page.getByTestId('holds.filter_status').selectOption('');
    await page.getByTestId('holds.filter_scope_kind').selectOption('');
    await page.getByTestId('holds.filter_review_due').check();
    await expect(page).toHaveURL(/review_due=true/);
    await expect(refs(page)).toHaveText(['LH-002']);
    await page.getByTestId('holds.filter_review_due').uncheck();

    // A partial id is refused in the page and not sent.
    await page.getByTestId('holds.filter_scope_id').fill(HELD_MEMBER.slice(0, 20));
    await page.getByTestId('holds.find').click();
    await expect(page.getByText('Enter a full id (36 characters).')).toBeVisible();
    await page.getByTestId('holds.filter_scope_id').fill(INCIDENT);
    await page.getByTestId('holds.find').click();
    await expect(refs(page)).toHaveText(['LH-002']);
    expect(page.url()).not.toContain(INCIDENT);
    expect(page.url()).not.toContain('scope_id');
    await console.settled();
    const lastQuery = console.state.calls
      .filter((call) => call.method === 'GET' && call.path === '/admin/v1/privacy/legal-holds')
      .at(-1);
    expect(lastQuery?.query).toContain(`scope_id=${INCIDENT}`);

    // An unknown or forged URL key is dropped, the scope id included.
    await page.goto(`/members/privacy?scope_id=${HELD_MEMBER}&status=nope`);
    await expect(refs(page)).toHaveText(['LH-001', 'LH-002', 'LH-003', 'LH-004']);
  });

  test('place a hold: fields checked first, then one approval request with a key', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('holds.place').click();
    const dialog = page.getByTestId('hold.place_dialog');
    await dialog.getByTestId('hold.send').click();
    await expect(dialog).toContainText('Enter a full id (36 characters).');
    await expect(dialog).toContainText('Write a reason of 5 to 2,000 characters.');
    await expect(dialog).toContainText('Choose a day after today.');
    expect(console.sent(PLACE)).toEqual([]);

    await dialog.getByTestId('hold.scope_kind').selectOption('security_incident');
    await dialog.getByTestId('hold.scope_id').fill(INCIDENT);
    await dialog.getByTestId('hold.reason').fill('Regulator inquiry');
    await dialog.getByTestId('hold.reference').fill('REG-12');
    // A day the page allows but the API refuses: the API's 422 shows on the date field.
    await dialog.getByTestId('hold.review_date').fill('2099-01-01');
    await dialog.getByTestId('hold.send').click();
    await expect(dialog).toContainText('Choose a day after today.');

    await dialog.getByTestId('hold.review_date').fill('2027-03-01');
    await dialog.getByTestId('hold.send').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('rbac.sent')).toContainText('Sent for approval');
    await expect(page.getByTestId('rbac.sent').getByRole('link')).toHaveAttribute(
      'href',
      `/access/approvals/${PLACE_APPROVAL}`,
    );
    expect(console.sent(PLACE).at(-1)).toEqual({
      scope_kind: 'security_incident',
      scope_id: INCIDENT,
      reason: 'Regulator inquiry',
      reference: 'REG-12',
      review_at: '2027-03-01T00:00:00Z',
    });
    expect(console.keys(PLACE).at(-1)).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('a live hold: the reason in full, a new review date and a release, each for approval', async ({
    page,
  }) => {
    const { console } = await open(page, `/members/privacy/holds/${LIVE_HOLD}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Legal hold LH-001');
    await expect(page.getByTestId('hold.reason')).toHaveText(LONG_REASON);
    await expect(page.getByTestId('hold.member_link')).toHaveAttribute(
      'href',
      `/members/${HELD_MEMBER}`,
    );

    await page.getByTestId('hold.review_open').click();
    const review = page.getByTestId('hold.review_dialog');
    await review.getByTestId('hold.new_review_date').fill('2026-12-31');
    await review.getByTestId('hold.review_reason').fill('Inquiry extended');
    await review.getByTestId('hold.send').click();
    await expect(review).toContainText('Choose a day after today.');
    await review.getByTestId('hold.new_review_date').fill('2027-09-01');
    await review.getByTestId('hold.send').click();
    await expect(review).toHaveCount(0);
    await expect(page.getByTestId('rbac.sent').getByRole('link')).toHaveAttribute(
      'href',
      `/access/approvals/${REVIEW_APPROVAL}`,
    );
    expect(
      console.sent(`POST /admin/v1/privacy/legal-holds/${LIVE_HOLD}/review-date`).at(-1),
    ).toEqual({ review_at: '2027-09-01T00:00:00Z', reason: 'Inquiry extended' });

    await page.getByTestId('hold.release_open').click();
    const release = page.getByTestId('hold.release_dialog');
    await release.getByTestId('hold.send').click();
    await expect(release).toContainText('Write a reason of 5 to 2,000 characters.');
    await release.getByTestId('hold.release_note').fill('Inquiry closed');
    await release.getByTestId('hold.send').click();
    await expect(release).toHaveCount(0);
    await expect(page.getByTestId('rbac.sent').getByRole('link').first()).toHaveAttribute(
      'href',
      `/access/approvals/${RELEASE_APPROVAL}`,
    );
    expect(console.sent(`PATCH /admin/v1/privacy/legal-holds/${LIVE_HOLD}`).at(-1)).toEqual({
      release: { note: 'Inquiry closed' },
    });
  });

  test('which actions a hold offers: expired placement releases; waiting and released none', async ({
    page,
  }) => {
    await open(page, `/members/privacy/holds/${EXPIRED_HOLD}`);
    await expect(page.getByTestId('hold.expired_note')).toBeVisible();
    await expect(page.getByTestId('hold.release_open')).toBeVisible();
    await expect(page.getByTestId('hold.review_open')).toHaveCount(0);

    await page.goto(`/members/privacy/holds/${WAITING_HOLD}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Legal hold LH-002');
    await expect(page.getByTestId('hold.release_open')).toHaveCount(0);
    await expect(page.getByTestId('hold.review_open')).toHaveCount(0);

    await page.goto(`/members/privacy/holds/${RELEASED_HOLD}`);
    await expect(page.getByTestId('hold.release_note_text')).toHaveText('Order lifted');
    await expect(page.getByTestId('hold.release_open')).toHaveCount(0);
  });

  test('an unknown hold says so', async ({ page }) => {
    await open(page, '/members/privacy/holds/0191a2b3-c4d5-7e6f-8a9b-9d00000000ff');
    await expect(page.getByTestId('hold.not_found')).toBeVisible();
  });

  test('with privacy.requests only: the page opens on its first tab, Requests (P-1451), the holds tab does not, no hold is read', async ({
    page,
  }) => {
    const { console } = await open(page, '/members/privacy', {
      permissions: ['privacy.requests'],
    });
    await expect(page.getByTestId('privacy.tab-requests')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('privacy.tab-holds')).toHaveCount(0);
    await expect(page.getByTestId('holds.place')).toHaveCount(0);
    await console.settled();
    expect(console.sent(LIST)).toEqual([]);
  });

  test('without either permission the shell refuses the page', async ({ page }) => {
    const { console } = await open(page, '/members/privacy', { permissions: ['users.read'] });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
    expect(console.sent(LIST)).toEqual([]);
  });

  test('no axe violations on the register, the hold page and the place dialog', async ({
    page,
  }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
    await page.getByTestId('holds.place').click();
    await expect(page.getByTestId('hold.place_dialog')).toBeVisible();
    expect(await violations(page)).toEqual([]);
    await page.goto(`/members/privacy/holds/${LIVE_HOLD}`);
    await expect(page.getByTestId('hold.reason')).toBeVisible();
    expect(await violations(page)).toEqual([]);
  });
});
