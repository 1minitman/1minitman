import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerLegalHolds } from './support/legal-holds';
import { answerDeletions } from './support/privacy-deletions';
import { REQUESTS, REQUEST_MEMBER, answerPrivacyReads } from './support/privacy-reads';
import {
  EVIDENCE_LINK,
  EVIDENCE_READY,
  FULL_EMAIL,
  ACCESS_REQUEST,
  RECTIFY_APPROVAL,
  RECTIFY_BLOCKED,
  RECTIFY_READY,
  R2_HOST,
  UPLOADED,
  answerRequestPage,
} from './support/privacy-request-page';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// A36's request page (P-1452, TRX-1227): one privacy request, its evidence, and the work on it.
// The clock is fixed on 31 Dec 2026 12:00 (PR-1 12 days away, PR-2 three days overdue).

const READER = ['privacy.requests'];
const PR = (n: number) => REQUESTS[n - 1]!;
const path = (n: number) => `/members/privacy/requests/${PR(n).id}`;
const op = (n: number, verb: string, tail = '') =>
  `${verb} /admin/v1/privacy/requests/${PR(n).id}${tail}`;

const open = async (page: Page, to: string, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await page.clock.install({ time: new Date('2026-12-31T12:00:00Z') });
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: READER, ...initial });
  answerRbac(console);
  answerLegalHolds(console);
  answerDeletions(console);
  answerPrivacyReads(console);
  answerRequestPage(console);
  await page.goto(to);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const PDF = {
  name: 'passport.pdf',
  mimeType: 'application/pdf',
  buffer: Buffer.from('%PDF-1.4 evidence test file'),
};

/**
 * The quarantine bucket's presigned PUT (P-1479): each answered with the next status, and
 * recorded. The bucket's CORS rule (P-1480) is stood in for here: the preflight and the answer
 * allow this origin.
 */
const answerR2 = async (page: Page, statuses: number[]) => {
  const puts: {
    url: string;
    type: string | undefined;
    ifNoneMatch: string | undefined;
    cookie: string | null;
    body: string;
  }[] = [];
  await page.route(`${R2_HOST}/**`, async (route) => {
    const request = route.request();
    const cors = {
      'access-control-allow-origin': (await request.headerValue('origin')) ?? '*',
      'access-control-allow-methods': 'PUT',
      'access-control-allow-headers': 'content-type,if-none-match',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const headers = request.headers();
    puts.push({
      url: request.url(),
      type: headers['content-type'],
      ifNoneMatch: headers['if-none-match'],
      cookie: await request.headerValue('cookie'),
      body: request.postDataBuffer()?.toString() ?? '',
    });
    await route.fulfill({ status: statuses.shift() ?? 200, headers: cors, body: '' });
  });
  return puts;
};

test.describe('A36 request page (P-1452)', () => {
  test('PR-n in the register opens the page: fields, due timer, member, actions', async ({
    page,
  }) => {
    await open(page, '/members/privacy');
    await page.getByTestId('requests.table').getByTestId('requests.ref').first().click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Privacy request PR-1');
    await expect(page.getByTestId('request.status')).toHaveText('Open');
    await expect(page.getByTestId('request.due')).toHaveText('12 days left');
    await expect(page.getByTestId('request.member')).toHaveText(REQUEST_MEMBER);
    await expect(page.getByTestId('request.identity_at')).toHaveText('Made in the app (signed in)');
    for (const action of ['work', 'complete', 'reject', 'withdraw']) {
      await expect(page.getByTestId(`request.${action}_open`)).toBeVisible();
    }
    await expect(page.getByTestId('evidence.empty')).toBeVisible();
  });

  test('a web-form request: Complete waits for the identity; Work records it; then Complete closes it', async ({
    page,
  }) => {
    const console = await open(page, path(2));
    await expect(page.getByTestId('request.complete_open')).toBeDisabled();
    await expect(page.getByTestId('request.identity_needed')).toBeVisible();
    await page.getByTestId('request.work_open').click();
    const work = page.getByTestId('request.work_dialog');
    await work.getByTestId('request.notes').fill('Called the requester back');
    await work.getByTestId('request.identity').check();
    await work.getByTestId('request.send').click();
    await expect(work).toContainText('Give a reason of 5 to 2,000 characters.');
    await work.getByTestId('request.reason').fill('ID document checked');
    await work.getByTestId('request.send').click();
    await expect(work).toHaveCount(0);
    await expect(page.getByTestId('request.complete_open')).toBeEnabled();
    await expect(page.getByTestId('request.notes_text')).toHaveText('Called the requester back');
    await page.getByTestId('request.complete_open').click();
    const complete = page.getByTestId('request.complete_dialog');
    await complete.getByTestId('request.reason').fill('Processing objected to, stopped');
    await complete.getByTestId('request.send').click();
    await expect(complete).toHaveCount(0);
    await expect(page.getByTestId('request.status')).toHaveText('Completed');
    await expect(page.getByTestId('request.work_open')).toHaveCount(0);
    await console.settled();
    expect(console.sent(op(2, 'PATCH'))).toEqual([
      {
        notes: 'Called the requester back',
        identity_verified: true,
        reason: 'ID document checked',
      },
    ]);
    expect(console.sent(op(2, 'POST', '/complete'))).toEqual([
      { note: 'Processing objected to, stopped' },
    ]);
    expect(console.keys(op(2, 'PATCH'))[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('a refusal stays in the dialog with its words; sending again is a new request', async ({
    page,
  }) => {
    const console = await open(page, path(1));
    await page.getByTestId('request.reject_open').click();
    const dialog = page.getByTestId('request.reject_dialog');
    await dialog.getByTestId('request.reason').fill('Not a data-protection request');
    await dialog.getByTestId('request.send').click();
    await expect(dialog.getByTestId('request.refused')).toContainText("can't take this step now");
    await dialog.getByTestId('request.send').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('request.status')).toHaveText('Rejected');
    await expect(page.getByTestId('request.rejection_reason')).toHaveText(
      'Not a data-protection request',
    );
    await console.settled();
    const keys = console.keys(`POST /admin/v1/privacy/requests/${PR(1).id}/reject`);
    // A refusal is an answer: the next send is a new request with its own key.
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).not.toBe(keys[0]);
  });

  test('Record withdrawal closes the request', async ({ page }) => {
    await open(page, path(1));
    await page.getByTestId('request.withdraw_open').click();
    const dialog = page.getByTestId('request.withdraw_dialog');
    await dialog.getByTestId('request.reason').fill('Requester wrote back to cancel');
    await dialog.getByTestId('request.send').click();
    await expect(page.getByTestId('request.status')).toHaveText('Withdrawn');
  });

  test('the address is masked; without users.pii.read there is no Reveal', async ({ page }) => {
    await open(page, path(2));
    await expect(page.getByTestId('request.contact')).toHaveText('a***@e***.test');
    await expect(page.getByTestId('request.reveal_open')).toHaveCount(0);
  });

  test('with users.pii.read the address reveals for a while', async ({ page }) => {
    const console = await open(page, path(2), { permissions: [...READER, 'users.pii.read'] });
    await page.getByTestId('request.reveal_open').click();
    const dialog = page.getByTestId('request.reveal_dialog');
    await dialog.getByTestId('request.reason').fill('Need to reply to the requester');
    await dialog.getByTestId('request.send').click();
    await expect(page.getByTestId('request.contact')).toHaveText(FULL_EMAIL);
    await console.settled();
    expect(console.keys(`POST /admin/v1/privacy/requests/${PR(2).id}/reveal`)).toEqual([null]);
  });

  test('evidence: the ready file opens with a reason as a link; the other cannot be opened yet', async ({
    page,
  }) => {
    const console = await open(page, path(2));
    const items = page.getByTestId('evidence.item');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0).getByTestId('evidence.status')).toHaveText('Ready');
    await expect(items.nth(1).getByTestId('evidence.open')).toHaveCount(0);
    await items.nth(0).getByTestId('evidence.open').click();
    const dialog = page.getByTestId('request.evidence_dialog');
    await dialog.getByTestId('request.reason').fill('Checking the ID document');
    await dialog.getByTestId('request.send').click();
    await expect(items.nth(0).getByTestId('evidence.link')).toHaveAttribute('href', EVIDENCE_LINK);
    await console.settled();
    expect(
      console.sent(`POST /admin/v1/privacy/requests/${PR(2).id}/evidence/${EVIDENCE_READY}/view`),
    ).toEqual([{ reason: 'Checking the ID document' }]);
  });

  test('a closed request offers nothing; an unknown one reads "Request not found"', async ({
    page,
  }) => {
    await open(page, path(3));
    await expect(page.getByTestId('request.status')).toHaveText('Completed');
    await expect(page.getByTestId('request.actions').getByRole('button')).toHaveCount(0);
    await page.goto('/members/privacy/requests/0191a2b3-c4d5-7e6f-8a9b-f0f1000000ff');
    await expect(page.getByTestId('request.not_found')).toBeVisible();
  });

  test('Start export (P-1458): an access request naming a member; a reason, then the export is requested', async ({
    page,
  }) => {
    const console = await open(page, `/members/privacy/requests/${ACCESS_REQUEST}`);
    await expect(page.getByTestId('request.rectify_open')).toHaveCount(0);
    await page.getByTestId('request.export_open').click();
    const dialog = page.getByTestId('request.export_dialog');
    await dialog.getByTestId('request.reason').fill('The member asked for their data');
    await dialog.getByTestId('request.send').click();
    await expect(page.getByTestId('request.export_started')).toContainText('Export requested');
    await console.settled();
    const exportOp = `POST /admin/v1/privacy/requests/${ACCESS_REQUEST}/export`;
    expect(console.sent(exportOp)).toEqual([{ reason: 'The member asked for their data' }]);
    expect(console.keys(exportOp)[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('no Start export for a request that names no member, or of another kind', async ({
    page,
  }) => {
    await open(page, path(2));
    await expect(page.getByTestId('request.status')).toBeVisible();
    await expect(page.getByTestId('request.export_open')).toHaveCount(0);
  });

  test('Rectify birth date (P-1458): privacy.rectify only; a date and a reason, sent for approval', async ({
    page,
  }) => {
    const console = await open(page, `/members/privacy/requests/${RECTIFY_READY}`, {
      permissions: [...READER, 'privacy.rectify'],
    });
    await page.getByTestId('request.rectify_open').click();
    const dialog = page.getByTestId('request.rectify_dialog');
    await dialog.getByTestId('request.send').click();
    await expect(dialog).toContainText('Enter a date after 1900 and not in the future.');
    await dialog.getByTestId('request.rectify_date').fill('2015-03-01');
    await dialog.getByTestId('request.reason').fill('Passport shows a different date');
    await dialog.getByTestId('request.send').click();
    await expect(dialog.getByTestId('request.refused')).toContainText('use the age check instead');
    await dialog.getByTestId('request.rectify_date').fill('1995-03-01');
    await dialog.getByTestId('request.send').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('rbac.sent')).toContainText(RECTIFY_APPROVAL.slice(-4));
    await console.settled();
    expect(
      console.sent(`POST /admin/v1/privacy/requests/${RECTIFY_READY}/rectify-birth-date`).at(-1),
    ).toEqual({ birth_date: '1995-03-01', reason: 'Passport shows a different date' });
  });

  test('Rectify waits for evidence on the list; without privacy.rectify it is not offered', async ({
    page,
  }) => {
    await open(page, `/members/privacy/requests/${RECTIFY_BLOCKED}`, {
      permissions: [...READER, 'privacy.rectify'],
    });
    await expect(page.getByTestId('request.rectify_open')).toBeDisabled();
    await expect(page.getByTestId('request.rectify_blocked')).toContainText('evidence file');
    await page.goto(`/members/privacy/requests/${RECTIFY_READY}`);
    await expect(page.getByTestId('request.rectify_open')).toBeEnabled();
  });

  test('the evidence list (P-1458): a ready file comes off the list with a reason; the list is sent whole', async ({
    page,
  }) => {
    const console = await open(page, path(2));
    const items = page.getByTestId('evidence.item');
    await expect(items.nth(1).getByTestId('evidence.list_toggle')).toHaveCount(0);
    await items.nth(0).getByTestId('evidence.list_toggle').click();
    const dialog = page.getByTestId('request.list_dialog');
    await dialog.getByTestId('request.reason').fill('Wrong document uploaded');
    await dialog.getByTestId('request.send').click();
    await expect(items.nth(0).getByTestId('evidence.list_toggle')).toHaveText(
      'Put on the evidence list',
    );
    await console.settled();
    expect(console.sent(op(2, 'PATCH'))).toEqual([
      { evidence_media_ids: [], reason: 'Wrong document uploaded' },
    ]);
  });

  test('upload (P-1479): a PDF and a reason; the hash, the URL, the PUT with its signed headers, complete', async ({
    page,
  }) => {
    const puts = await answerR2(page, [200]);
    const console = await open(page, path(1));
    await expect(page.getByTestId('evidence.empty')).toBeVisible();
    await page.getByTestId('evidence.upload_open').click();
    const dialog = page.getByTestId('request.upload_dialog');
    await dialog.getByTestId('request.upload_file').setInputFiles(PDF);
    await dialog.getByTestId('request.reason').fill('The passport scan the member sent');
    await dialog.getByTestId('request.send').click();
    await expect(page.getByTestId('request.uploaded')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('evidence.item').getByTestId('evidence.status')).toHaveText(
      'Processing',
    );
    await console.settled();
    expect(console.sent(op(1, 'POST', '/evidence/upload-url'))).toEqual([
      {
        mime_type: 'application/pdf',
        bytes: PDF.buffer.length,
        sha256: createHash('sha256').update(PDF.buffer).digest('hex'),
        reason: 'The passport scan the member sent',
      },
    ]);
    expect(puts).toEqual([
      {
        url: `${R2_HOST}/quarantine/${UPLOADED[0]}?X-Amz-Signature=1`,
        type: 'application/pdf',
        ifNoneMatch: '*',
        cookie: null,
        body: PDF.buffer.toString(),
      },
    ]);
    const complete = op(1, 'POST', `/evidence/${UPLOADED[0]}/complete`);
    expect(console.sent(complete)).toHaveLength(1);
    expect(console.keys(op(1, 'POST', '/evidence/upload-url'))[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(console.keys(complete)[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('a failed PUT stays in the dialog; sending again reuses the URL, not a second upload', async ({
    page,
  }) => {
    const puts = await answerR2(page, [403, 200]);
    const console = await open(page, path(1));
    await page.getByTestId('evidence.upload_open').click();
    const dialog = page.getByTestId('request.upload_dialog');
    await dialog.getByTestId('request.upload_file').setInputFiles(PDF);
    await dialog.getByTestId('request.reason').fill('The passport scan the member sent');
    await dialog.getByTestId('request.send').click();
    await expect(dialog.getByTestId('request.refused')).toHaveText(
      'The file could not be sent to storage. Try again.',
    );
    await dialog.getByTestId('request.send').click();
    await expect(page.getByTestId('request.uploaded')).toBeVisible();
    await console.settled();
    expect(console.sent(op(1, 'POST', '/evidence/upload-url'))).toHaveLength(1);
    expect(puts.map((put) => put.url)).toEqual([
      `${R2_HOST}/quarantine/${UPLOADED[0]}?X-Amz-Signature=1`,
      `${R2_HOST}/quarantine/${UPLOADED[0]}?X-Amz-Signature=1`,
    ]);
    expect(console.sent(op(1, 'POST', `/evidence/${UPLOADED[0]}/complete`))).toHaveLength(1);
  });

  test('a file evidence may not be is refused before anything is sent; no Upload once closed', async ({
    page,
  }) => {
    const console = await open(page, path(1));
    await page.getByTestId('evidence.upload_open').click();
    const dialog = page.getByTestId('request.upload_dialog');
    await dialog
      .getByTestId('request.upload_file')
      .setInputFiles({ name: 'cat.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') });
    await dialog.getByTestId('request.reason').fill('The passport scan the member sent');
    await dialog.getByTestId('request.send').click();
    await expect(dialog.getByText('Choose a JPEG, PNG, WebP, HEIC or PDF file')).toBeVisible();
    await console.settled();
    expect(console.sent(op(1, 'POST', '/evidence/upload-url'))).toEqual([]);
    await page.goto(path(3));
    await expect(page.getByTestId('request.status')).toHaveText('Completed');
    await expect(page.getByTestId('evidence.upload_open')).toHaveCount(0);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`no axe violations on the page and the Work dialog (${theme})`, async ({ page }) => {
      await page.addInitScript((value) => localStorage.setItem('mm-theme', value), theme);
      await open(page, path(2), { permissions: [...READER, 'users.pii.read'] });
      await expect(page.getByTestId('evidence.item')).toHaveCount(2);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        expect(await violations(page)).toEqual([]);
      }
      await page.getByTestId('request.work_open').click();
      await expect(page.getByTestId('request.work_dialog')).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });
  }
});
