import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { ADMIN_ID, fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';
import {
  CASE_REF,
  CLOSED_TICKET,
  GONE_TICKET,
  NOTE_TEXT,
  OTHER_TICKET,
  SAFETY_TICKET,
  TICKET,
  answerSupportInbox,
} from './support/support-inbox';

// Admin spec A27 `/support/inbox` and a ticket (MOD-14-ADM, P-0741; MOD-14 plan §4.3 rules 5,
// 8–12; TRX-518).

const open = async (
  page: Page,
  path = '/support/inbox',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, {
    permissions: ['support.tickets', 'users.read'],
    ...initial,
  });
  answerRbac(console);
  answerApprovals(console);
  answerSupportInbox(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const rows = (page: Page) => page.getByTestId('support.table').getByTestId('support.ref');

test.describe('support inbox (A27)', () => {
  test('the queue: most urgent first, then oldest; an overdue reply is marked; filters are URL parameters', async ({
    page,
  }) => {
    const console = await open(page);
    await expect(rows(page)).toHaveText(['S-102', 'S-101', 'S-103', 'S-104']);
    await expect(page.getByText('Reply overdue').first()).toBeVisible();
    await page.getByTestId('support.status').selectOption('closed');
    await expect(page).toHaveURL(/status=closed/);
    await expect(rows(page)).toHaveText(['S-104']);
    await page.getByTestId('support.channel').selectOption('email');
    await expect(page.getByTestId('support.empty')).toContainText('No tickets match');
    const last = console.state.calls
      .filter((call) => call.method === 'GET' && call.path === '/admin/v1/support/tickets')
      .at(-1);
    expect(last?.query).toContain('status=closed');
    expect(last?.query).toContain('channel=email');
  });

  test('rule 5: the internal note shows in the notes, never in the member thread', async ({
    page,
  }) => {
    await open(page, `/support/inbox/${TICKET}`);
    await expect(page.getByTestId('support.thread')).toContainText('I paid but Premium is not on');
    await expect(page.getByTestId('support.thread')).not.toContainText(NOTE_TEXT);
    await expect(page.getByTestId('support.notes')).toContainText(NOTE_TEXT);
    await expect(page.getByTestId('support.notes')).toContainText('The member never sees these.');
  });

  test('a reply and a note: each with an Idempotency-Key; the note stays out of the thread', async ({
    page,
  }) => {
    const console = await open(page, `/support/inbox/${TICKET}`);
    await page.getByTestId('support.reply_text').fill('Your Premium is on now.');
    await page.getByTestId('support.send_reply').click();
    await expect(page.getByText('Reply sent.')).toBeVisible();
    await expect(page.getByTestId('support.thread')).toContainText('Your Premium is on now.');
    await expect(page.getByTestId('support.reply_text')).toHaveValue('');

    await page.getByTestId('support.note_text').fill('Refund checked with billing');
    await page.getByTestId('support.add_note').click();
    await expect(page.getByText('Note added.')).toBeVisible();
    await expect(page.getByTestId('support.notes')).toContainText('Refund checked with billing');
    await expect(page.getByTestId('support.thread')).not.toContainText(
      'Refund checked with billing',
    );
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/messages`)).toEqual([
      { body: 'Your Premium is on now.' },
    ]);
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/notes`)).toEqual([
      { body: 'Refund checked with billing' },
    ]);
    for (const op of ['messages', 'notes']) {
      expect(console.keys(`POST /admin/v1/support/tickets/${TICKET}/${op}`)[0]).toMatch(/.+/);
    }
  });

  test('P-0756: the notes panel only adds notes; its box and button sit inside the staff-only panel', async ({
    page,
  }) => {
    const console = await open(page, `/support/inbox/${TICKET}`);
    const notes = page.getByTestId('support.notes');
    await expect(notes.getByTestId('support.note_text')).toBeVisible();
    await expect(notes.getByTestId('support.add_note')).toBeVisible();
    await expect(notes.getByTestId('support.send_reply')).toHaveCount(0);
    await notes.getByTestId('support.note_text').fill('Only staff should read this');
    // The reply button reads only the reply box, which is empty: it cannot send the note.
    await expect(page.getByTestId('support.send_reply')).toBeDisabled();
    await notes.getByTestId('support.add_note').click();
    await expect(page.getByText('Note added.')).toBeVisible();
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/notes`)).toEqual([
      { body: 'Only staff should read this' },
    ]);
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/messages`)).toEqual([]);
  });

  test('P-0756: the reply box only replies; it sits outside the notes panel', async ({ page }) => {
    const console = await open(page, `/support/inbox/${TICKET}`);
    const composer = page.getByTestId('support.composer');
    await expect(composer.getByTestId('support.add_note')).toHaveCount(0);
    await expect(page.getByTestId('support.notes').getByTestId('support.reply_text')).toHaveCount(
      0,
    );
    await composer.getByTestId('support.reply_text').fill('We have fixed it.');
    // The note button reads only the note box, which is empty: it cannot post the reply as a note.
    await expect(page.getByTestId('support.add_note')).toBeDisabled();
    await composer.getByTestId('support.send_reply').click();
    await expect(page.getByText('Reply sent.')).toBeVisible();
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/messages`)).toEqual([
      { body: 'We have fixed it.' },
    ]);
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/notes`)).toEqual([]);
  });

  test('P-0756: the two drafts never carry over; sending one leaves the other as typed', async ({
    page,
  }) => {
    const console = await open(page, `/support/inbox/${TICKET}`);
    await page.getByTestId('support.reply_text').fill('Draft reply');
    await expect(page.getByTestId('support.note_text')).toHaveValue('');
    await page.getByTestId('support.note_text').fill('Draft note');
    await expect(page.getByTestId('support.reply_text')).toHaveValue('Draft reply');
    await page.getByTestId('support.add_note').click();
    await expect(page.getByText('Note added.')).toBeVisible();
    await expect(page.getByTestId('support.note_text')).toHaveValue('');
    await expect(page.getByTestId('support.reply_text')).toHaveValue('Draft reply');
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/notes`)).toEqual([
      { body: 'Draft note' },
    ]);
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/messages`)).toEqual([]);
  });

  test('P-0761: Insert macro puts the text in the member’s locale with their nickname, at the caret; the reply is sent as shown', async ({
    page,
  }) => {
    const console = await open(page, `/support/inbox/${TICKET}`);
    const box = page.getByTestId('support.reply_text');
    await box.fill('Hello. ');
    await page.getByTestId('support.macro').selectOption({ label: 'Refund on the way' });
    await page.getByTestId('support.insert_macro').click();
    await expect(box).toHaveValue('Hello. How far Adaeze, your refund dey come.');
    await expect(box).toBeFocused();
    await expect(page.getByTestId('support.placeholder_left')).toHaveCount(0);
    await page.getByTestId('support.send_reply').click();
    await expect(page.getByText('Reply sent.')).toBeVisible();
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/messages`)).toEqual([
      { body: 'Hello. How far Adaeze, your refund dey come.' },
    ]);
  });

  test('P-0761: no nickname known and a locale the macro lacks: English, {nickname} left, and Send waits until it is replaced', async ({
    page,
  }) => {
    const console = await open(page, `/support/inbox/${OTHER_TICKET}`);
    await page.getByTestId('support.macro').selectOption({ label: 'Refund on the way' });
    await page.getByTestId('support.insert_macro').click();
    const box = page.getByTestId('support.reply_text');
    await expect(box).toHaveValue('Hi {nickname}, your refund is on the way.');
    await expect(page.getByTestId('support.placeholder_left')).toContainText('{nickname}');
    await expect(page.getByTestId('support.send_reply')).toBeDisabled();
    await box.fill('Hi there, your refund is on the way.');
    await expect(page.getByTestId('support.placeholder_left')).toHaveCount(0);
    await expect(page.getByTestId('support.send_reply')).toBeEnabled();
    expect(console.sent(`POST /admin/v1/support/tickets/${OTHER_TICKET}/messages`)).toEqual([]);
  });

  test('P-0761: any {word} typed by hand also holds Send; the picker is in the reply composer only', async ({
    page,
  }) => {
    await open(page, `/support/inbox/${TICKET}`);
    await page.getByTestId('support.reply_text').fill('Dear {first_name}, thanks');
    await expect(page.getByTestId('support.placeholder_left')).toContainText('{first_name}');
    await expect(page.getByTestId('support.send_reply')).toBeDisabled();
    await expect(
      page.getByTestId('support.composer').getByTestId('support.macro_picker'),
    ).toBeVisible();
    await expect(page.getByTestId('support.notes').getByTestId('support.macro_picker')).toHaveCount(
      0,
    );
  });

  test('rule 11: naming a password or a code warns, and the reply can still be sent', async ({
    page,
  }) => {
    const console = await open(page, `/support/inbox/${TICKET}`);
    await page.getByTestId('support.reply_text').fill('Hi, thanks for waiting.');
    await expect(page.getByTestId('support.secret_warning')).toHaveCount(0);
    await page.getByTestId('support.reply_text').fill('Please tell me the code we sent you');
    await expect(page.getByTestId('support.secret_warning')).toBeVisible();
    await expect(page.getByTestId('support.send_reply')).toBeEnabled();
    await page.getByTestId('support.send_reply').click();
    await expect(page.getByText('Reply sent.')).toBeVisible();
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/messages`)).toHaveLength(1);
  });

  test('status, priority and assignee: only what changed, with If-Match', async ({ page }) => {
    const console = await open(page, `/support/inbox/${TICKET}`);
    await expect(page.getByTestId('support.save')).toBeDisabled();
    await page.getByTestId('support.set_status').selectOption('solved');
    await page.getByTestId('support.set_priority').selectOption('5');
    await page.getByTestId('support.save').click();
    await expect(page.getByText('Ticket updated.')).toBeVisible();
    const patches = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(patches.map((call) => [call.body, call.ifMatch])).toEqual([
      [{ status: 'solved', priority: 5 }, '"1"'],
    ]);
    // The edit carries an Idempotency-Key as well (P-0994).
    expect(patches[0]?.idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  test('P-1021: X8 (i) an assignee the API does not allow is said on the assignee select', async ({
    page,
  }) => {
    const console = await open(page, `/support/inbox/${TICKET}`);
    console.answer(`PATCH /admin/v1/support/tickets/${TICKET}`, () =>
      problem(422, 'validation', {
        errors: [{ path: 'assigned_admin_id', code: 'not_allowed', message: 'English' }],
      }),
    );
    await page.getByTestId('support.set_assignee').selectOption(ADMIN_ID);
    await page.getByTestId('support.save').click();
    await expect(page.getByTestId('support.set_assignee')).toHaveAccessibleDescription(
      /That choice for Assignee isn.t available\. Pick another\./,
    );
    await expect(page.getByTestId('support.set_assignee')).toHaveValue(ADMIN_ID);
    // Said on the field, not as a toast.
    await expect(page.getByText('Some details need fixing')).toHaveCount(0);
  });

  test('merge (rule 9): a whole id of another ticket, confirmed; then the ticket says where it went', async ({
    page,
  }) => {
    const console = await open(page, `/support/inbox/${TICKET}`);
    const merge = page.getByTestId('support.merge');
    await page.getByTestId('support.merge_target').fill(TICKET);
    await expect(merge).toBeDisabled();
    await page.getByTestId('support.merge_target').fill(OTHER_TICKET.toUpperCase());
    await merge.click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Merge' }).click();
    await expect(page.getByText('Ticket merged.')).toBeVisible();
    await expect(page.getByTestId('support.merged')).toBeVisible();
    expect(console.sent(`POST /admin/v1/support/tickets/${TICKET}/merge`)).toEqual([
      { target_id: OTHER_TICKET },
    ]);
    await expect(page.getByTestId('support.send_reply')).toBeDisabled();
  });

  test('escalate (rule 10): confirmed, then the case reference is shown', async ({ page }) => {
    const console = await open(page, `/support/inbox/${TICKET}`);
    await page.getByTestId('support.escalate').click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Escalate to trust and safety' })
      .click();
    await expect(page.getByTestId('support.case_ref')).toContainText(CASE_REF);
    expect(console.keys(`POST /admin/v1/support/tickets/${TICKET}/escalate`)[0]).toMatch(/.+/);
  });

  test('a closed ticket takes notes but no reply; a contact shows their masked address', async ({
    page,
  }) => {
    await open(page, `/support/inbox/${CLOSED_TICKET}`);
    await page.getByTestId('support.note_text').fill('Archived note');
    await expect(page.getByTestId('support.send_reply')).toBeDisabled();
    await expect(page.getByTestId('support.add_note')).toBeEnabled();
    await expect(page.getByTestId('support.header')).toContainText('j***@example.test');
  });

  test('a safety ticket says where evidence lives and links to no member record (rule 10)', async ({
    page,
  }) => {
    await open(page, `/support/inbox/${SAFETY_TICKET}`);
    await expect(page.getByTestId('support.safety')).toBeVisible();
    await expect(page.getByTestId('support.member')).toHaveCount(0);
  });

  test('a ticket the admin may not see answers as a missing one', async ({ page }) => {
    await open(page, `/support/inbox/${GONE_TICKET}`);
    await expect(page.getByTestId('support.not_found')).toBeVisible();
  });
});

// P-1217 (TRX-991; GAP-MOD14-61): the admin stream's support events (P-1202) read the open ticket
// and the inbox again at once, well inside their 10 s and 30 s timers; connecting reads them once.
// Whether the timers stop (live for any holder of an inbox permission, P-1236) is covered by
// `src/support/support-live.test.ts`.
test.describe('live updates (P-1217)', () => {
  const event = (type: string, data: object) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, data, at: new Date().toISOString() })}\n\n`;

  /**
   * The page with a stream that answers `events` once `release` is called (after the page's first
   * read is on screen). Routed after the fake console, so it answers the stream instead.
   */
  const openWithStream = async (page: Page, path: string, events: string) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ['support.tickets', 'users.read'] });
    answerRbac(console);
    answerApprovals(console);
    answerSupportInbox(console);
    let release = () => {};
    const shown = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/admin/v1/stream', async (route) => {
      await shown;
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: `retry: 3600000\n\n${events}`,
      });
    });
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    return { console, release };
  };
  const reads = (console: { state: FakeState }, path: string) =>
    console.state.calls.filter((call) => call.method === 'GET' && call.path === path).length;

  test('a new message on the open ticket reads it again at once', async ({ page }) => {
    const { console, release } = await openWithStream(
      page,
      `/support/inbox/${TICKET}`,
      event('support.message.new', {
        ticket_id: TICKET,
        message_id: '0191a2b3-c4d5-7e6f-8a9b-5e00000000ff',
        kind: 'member',
      }),
    );
    await expect(page.getByTestId('support.thread')).toBeVisible();
    const path = `/admin/v1/support/tickets/${TICKET}`;
    const before = reads(console, path);
    release();
    // One read as the stream connects, one for the event.
    await expect
      .poll(() => reads(console, path), { timeout: 5_000 })
      .toBeGreaterThanOrEqual(before + 2);
  });

  test('connecting reads the inbox once; another queue’s counts read nothing more', async ({
    page,
  }) => {
    const { console, release } = await openWithStream(
      page,
      '/support/inbox',
      event('queue.counts', { queue: 'media' }),
    );
    await expect(rows(page).first()).toBeVisible();
    const path = '/admin/v1/support/tickets';
    const before = reads(console, path);
    release();
    await expect.poll(() => reads(console, path), { timeout: 5_000 }).toBe(before + 1);
    // The media queue's counts are not the inbox's.
    await page.waitForTimeout(1_500);
    expect(reads(console, path)).toBe(before + 1);
  });

  test('the support queue’s counts read the inbox again', async ({ page }) => {
    const { console, release } = await openWithStream(
      page,
      '/support/inbox',
      event('queue.counts', { queue: 'support' }),
    );
    await expect(rows(page).first()).toBeVisible();
    const path = '/admin/v1/support/tickets';
    const before = reads(console, path);
    release();
    await expect
      .poll(() => reads(console, path), { timeout: 5_000 })
      .toBeGreaterThanOrEqual(before + 2);
  });
});
