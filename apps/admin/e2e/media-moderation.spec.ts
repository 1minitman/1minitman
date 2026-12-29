import { expect, test, type Page } from '@playwright/test';
import { ruleFindings, violations } from './support/axe';
import { fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import {
  FILTERED,
  GONE,
  HELD,
  MANUAL,
  NUDITY,
  PROCESSING,
  TEXT_ANSWER,
  VOICE,
  VOICE_ANSWER,
  answerMediaModeration,
  servePreviews,
} from './support/media-moderation';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A13 `/safety/media` (MOD-04-ADM-01, P-0891; MOD-04 plan rules 16–21; coordinator,
// 24 Dec 2026): the card grid with thumbnails and sensitive media blurred by default, the tabs and
// filters in the URL, bulk approve and reject (never voice, one request), a media's page with
// claim, approve (a manual face review needs Match or No match; a colour filter or a mismatch is
// refused readably), reject with the API's reason codes, hide (a main photo hides the profile),
// escalate; prompts approved or removed; the voice answer out of scope reads the transcript.

const REVIEWER = ['media.moderate'];

const open = async (
  page: Page,
  path = '/safety/media',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  paging: { pageSize?: number } = {},
) => {
  await mockSystem(page);
  await servePreviews(page);
  const console = await fakeConsoleApi(page, { permissions: REVIEWER, ...initial });
  answerRbac(console);
  const fake = answerMediaModeration(console, paging);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

const card = (page: Page, mediaId: string) =>
  page.locator(`[data-testid="media.card"][data-media-id="${mediaId}"]`);
const decideOp = (id: string) => `POST /admin/v1/media/${id}/decide`;
const BULK = 'POST /admin/v1/media/bulk-decide';

test.describe('media review (A13, P-0891)', () => {
  test('the grid: oldest first, labels and scores in words, the nav item, a clean URL', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Media moderation');
    await expect(page).toHaveURL((url) => url.pathname === '/safety/media' && url.search === '');
    const ids = await page
      .getByTestId('media.card')
      .evaluateAll((cards) => cards.map((item) => item.getAttribute('data-media-id')));
    expect(ids).toEqual([NUDITY, FILTERED, MANUAL, VOICE, PROCESSING, HELD]);
    await expect(card(page, NUDITY).getByTestId('media.card_labels')).toHaveText(
      'nudity 92%, text 10%',
    );
    await expect(card(page, NUDITY).getByTestId('media.card_face')).toHaveText('Match · 97%');
    await expect(card(page, NUDITY).getByTestId('media.card_ai')).toHaveText('4%');
    await expect(card(page, NUDITY).getByTestId('media.card_member')).toHaveText('Amaka · NG');
    await expect(card(page, FILTERED)).toContainText('Colour filter');
    await expect(card(page, MANUAL).getByTestId('media.card_face')).toHaveText(
      'Needs a manual review · 61%',
    );
    await expect(card(page, PROCESSING).getByTestId('media.card_processing')).toBeVisible();
    await expect(card(page, VOICE).getByTestId('media.card_voice')).toBeVisible();
    await expect(
      page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('link', { name: 'Media moderation' }),
    ).toHaveAttribute('aria-current', 'page');
  });

  test('sensitive media is blurred by default, revealed on press; the toggle turns blurring off', async ({
    page,
  }) => {
    await open(page);
    const reveal = card(page, NUDITY).getByTestId('media.reveal');
    await expect(reveal).toHaveAccessibleName('Sensitive media, blurred. Press to reveal.');
    await expect(card(page, FILTERED).getByTestId('media.reveal')).toHaveCount(0);
    await reveal.click();
    await expect(card(page, NUDITY).getByTestId('media.reveal')).toHaveCount(0);
    await page.reload();
    await expect(card(page, NUDITY).getByTestId('media.reveal')).toBeVisible();
    await page.getByTestId('media.blur').uncheck();
    await expect(card(page, NUDITY).getByTestId('media.reveal')).toHaveCount(0);
  });

  test('tabs and filters live in the URL; group avatars wait for Groups', async ({ page }) => {
    await open(page);
    await page.getByTestId('media.tab_face_match').click();
    await expect(page).toHaveURL((url) => url.searchParams.get('tab') === 'face_match');
    await expect(page.getByTestId('media.card')).toHaveCount(1);
    await expect(card(page, MANUAL)).toBeVisible();
    await page.getByTestId('media.tab_media').click();
    await page.getByTestId('media.kind_filter').selectOption('voice_prompt');
    await expect(page.getByTestId('media.card')).toHaveCount(1);
    await expect(page).toHaveURL((url) => url.searchParams.get('kind') === 'voice_prompt');
    await page.getByTestId('media.kind_filter').selectOption('');
    await page.getByTestId('media.country_filter').fill('gh');
    await page.getByTestId('media.apply').click();
    await expect(page).toHaveURL((url) => url.searchParams.get('country') === 'GH');
    await expect(page.getByTestId('media.card')).toHaveCount(1);
    await page.getByTestId('media.country_filter').fill('');
    await page.getByTestId('media.label_filter').fill('qr');
    await page.getByTestId('media.apply').click();
    await expect(page.getByTestId('media.empty')).toContainText('Nothing matches these filters');
    await page.getByTestId('media.tab_group_avatars').click();
    await expect(page.getByTestId('media.group_avatars')).toContainText(
      'Group avatars come here once Groups is switched on.',
    );
  });

  test('Back and Forward bring the label and country fields with the URL (P-1235)', async ({
    page,
  }) => {
    await open(page, '/safety/media?label=nudity&country=NG');
    await expect(page.getByTestId('media.label_filter')).toHaveValue('nudity');
    await expect(page.getByTestId('media.country_filter')).toHaveValue('NG');
    await expect(page.getByTestId('media.card')).toHaveCount(1);
    // The tab link pushes a history entry without the filters (the filters themselves replace).
    await page.getByTestId('media.tab_media').click();
    await expect(page).toHaveURL((url) => url.pathname === '/safety/media' && url.search === '');
    await expect(page.getByTestId('media.card')).toHaveCount(6);
    await page.goBack();
    await expect(page).toHaveURL((url) => url.searchParams.get('label') === 'nudity');
    await expect(page.getByTestId('media.label_filter')).toHaveValue('nudity');
    await expect(page.getByTestId('media.country_filter')).toHaveValue('NG');
    await expect(page.getByTestId('media.card')).toHaveCount(1);
    await expect(card(page, NUDITY)).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL((url) => url.search === '');
    await expect(page.getByTestId('media.label_filter')).toHaveValue('');
    await expect(page.getByTestId('media.country_filter')).toHaveValue('');
    await expect(page.getByTestId('media.card')).toHaveCount(6);
  });

  test('Back to an earlier tab starts it from its first page, never with the other tab’s cursor (P-1238)', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/media?tab=face_match', {}, { pageSize: 2 });
    /** The cursor of each queue read sent since call number `from` (null: the first page). */
    const cursorsSince = (from: number) =>
      console.state.calls
        .slice(from)
        .filter((call) => call.path === '/admin/v1/media/queue')
        .map((call) => new URLSearchParams(call.query).get('cursor'));
    await expect(card(page, MANUAL)).toBeVisible();
    // The Media tab is a link: it pushes a history entry. Page forward there.
    await page.getByTestId('media.tab_media').click();
    await expect(page).toHaveURL((url) => url.pathname === '/safety/media' && url.search === '');
    await expect(page.getByTestId('media.card')).toHaveCount(2);
    await expect(card(page, NUDITY)).toBeVisible();
    await page.getByTestId('media.next').click();
    await expect(card(page, MANUAL)).toBeVisible();
    await expect(card(page, NUDITY)).toHaveCount(0);
    await console.settled();
    expect(cursorsSince(0).at(-1)).toBe('media:2');
    // Back: the face-match tab from its first page; no request carries the Media tab's cursor.
    const before = console.state.calls.length;
    await page.goBack();
    await expect(page).toHaveURL((url) => url.searchParams.get('tab') === 'face_match');
    await expect(page.getByTestId('media.tab_face_match')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('media.card')).toHaveCount(1);
    await expect(card(page, MANUAL)).toBeVisible();
    await expect(page.getByTestId('media.previous')).toHaveCount(0);
    await console.settled();
    expect(cursorsSince(before).filter((cursor) => cursor !== null)).toEqual([]);
    // Forward: the Media tab from its first page too.
    const back = console.state.calls.length;
    await page.goForward();
    await expect(page).toHaveURL((url) => url.search === '');
    await expect(page.getByTestId('media.card')).toHaveCount(2);
    await expect(card(page, NUDITY)).toBeVisible();
    await expect(page.getByTestId('media.previous')).toBeDisabled();
    await console.settled();
    expect(cursorsSince(back).filter((cursor) => cursor !== null)).toEqual([]);
  });

  test('the face-match state and the upload range filter the grid and stay in the URL (P-0985)', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('media.tab_face_match').click();
    await page.getByTestId('media.face_match_filter').selectOption('manual_review');
    await expect(page).toHaveURL((url) => url.searchParams.get('face_match') === 'manual_review');
    await expect(card(page, MANUAL)).toBeVisible();
    await page.getByTestId('media.face_match_filter').selectOption('no_match');
    await expect(page.getByTestId('media.empty')).toContainText('Nothing matches these filters');
    await page.getByTestId('media.face_match_filter').selectOption('');
    await page.getByTestId('media.uploaded_from_filter').fill('2099-01-01');
    await expect(page).toHaveURL((url) => url.searchParams.get('uploaded_from') === '2099-01-01');
    await expect(page.getByTestId('media.empty')).toBeVisible();
    const sent = console.state.calls
      .filter((call) => call.path === '/admin/v1/media/queue')
      .map((call) => new URLSearchParams(call.query));
    expect(sent.some((q) => q.get('face_match') === 'manual_review')).toBe(true);
    expect(sent.some((q) => q.get('uploaded_from') === '2099-01-01')).toBe(true);
    // No face-match filter on the prompts tab, and none is ever sent for it.
    await page.getByTestId('media.tab_prompts').click();
    await expect(page.getByTestId('media.face_match_filter')).toHaveCount(0);
    await expect(page.getByTestId('media.uploaded_from_filter')).toBeVisible();
    const prompts = console.state.calls
      .filter((call) => call.path === '/admin/v1/media/queue')
      .map((call) => new URLSearchParams(call.query))
      .filter((q) => q.get('tab') === 'prompts');
    expect(prompts.every((q) => !q.has('face_match'))).toBe(true);
  });

  test('bulk: voice cannot be selected; one request with a reason code; one decision each', async ({
    page,
  }) => {
    const { console, media } = await open(page);
    await expect(card(page, VOICE).getByTestId('media.select')).toHaveCount(0);
    await expect(card(page, VOICE).getByTestId('media.no_bulk')).toHaveText(
      'Voice is reviewed one at a time.',
    );
    await expect(page.getByTestId('media.bulk_reject')).toBeDisabled();
    await card(page, NUDITY).getByTestId('media.select').check();
    await card(page, FILTERED).getByTestId('media.select').check();
    await expect(page.getByTestId('media.selected_count')).toHaveText('2 selected (at most 50)');
    await page.getByTestId('media.bulk_reject').click();
    const dialog = page.getByTestId('media.bulk_dialog');
    await expect(dialog).toContainText('Reject 2 selected');
    await dialog.getByTestId('media.bulk_dialog.reason').fill('Both break the photo rules');
    await dialog.getByTestId('media.bulk_dialog.confirm').click();
    await expect(dialog).toContainText('Pick a reason.');
    expect(console.sent(BULK)).toEqual([]);
    await dialog.getByTestId('media.bulk_dialog.code').selectOption({ label: 'Nudity' });
    await dialog.getByTestId('media.bulk_dialog.confirm').click();
    await expect(page.getByText('2 decided.')).toBeVisible();
    expect(console.sent(BULK)).toEqual([
      {
        decision: 'reject',
        media_ids: [NUDITY, FILTERED],
        reason: 'Both break the photo rules',
        reason_code: 'nudity',
      },
    ]);
    expect(console.keys(BULK)[0]).toMatch(/.+/);
    expect(media.find((m) => m.media_id === NUDITY)!.status).toBe('rejected');
    await expect(card(page, NUDITY)).toHaveCount(0);
  });

  test('bulk approve that the API refuses: nothing decided, said plainly', async ({ page }) => {
    const { console } = await open(page);
    await card(page, NUDITY).getByTestId('media.select').check();
    await card(page, FILTERED).getByTestId('media.select').check();
    await page.getByTestId('media.bulk_approve').click();
    const dialog = page.getByTestId('media.bulk_dialog');
    await dialog.getByTestId('media.bulk_dialog.reason').fill('Looks fine to me');
    await dialog.getByTestId('media.bulk_dialog.confirm').click();
    await expect(dialog.getByTestId('media.bulk_dialog.notice')).toContainText(
      'Nothing was decided',
    );
    expect(console.sent(BULK)).toEqual([
      { decision: 'approve', media_ids: [NUDITY, FILTERED], reason: 'Looks fine to me' },
    ]);
  });

  test('a colour-filtered photo is refused readably before anything is sent', async ({ page }) => {
    const { console } = await open(page, `/safety/media/${FILTERED}`);
    await expect(page.getByTestId('media.approve_blocked')).toContainText(
      'it has a colour filter. Reject it with the colour filter reason.',
    );
    await page.getByTestId('media.approve').click();
    const dialog = page.getByTestId('media.approve_dialog');
    await dialog.getByTestId('media.approve_dialog.reason').fill('Looks fine to me');
    await dialog.getByTestId('media.approve_dialog.confirm').click();
    await expect(dialog.getByTestId('media.approve_dialog.notice')).toContainText('colour filter');
    expect(console.sent(decideOp(FILTERED))).toEqual([]);
  });

  test('a manual face review: approve needs Match or No match; No match cannot go live', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/media/${MANUAL}`);
    await expect(page.getByTestId('media.cases')).toContainText('Face-match review');
    await page.getByTestId('media.approve').click();
    const dialog = page.getByTestId('media.approve_dialog');
    await dialog.getByTestId('media.approve_dialog.reason').fill('Checked against the selfie');
    await dialog.getByTestId('media.approve_dialog.confirm').click();
    await expect(dialog.getByTestId('media.approve_dialog.notice')).toContainText(
      'Say whether the face matches',
    );
    await dialog.getByTestId('media.face_no_match').check();
    await dialog.getByTestId('media.approve_dialog.confirm').click();
    await expect(dialog.getByTestId('media.approve_dialog.notice')).toContainText(
      "the face doesn't match",
    );
    expect(console.sent(decideOp(MANUAL))).toEqual([]);
    await dialog.getByTestId('media.face_match').check();
    await dialog.getByTestId('media.approve_dialog.confirm').click();
    await expect(page.getByText('Approved.')).toBeVisible();
    expect(console.sent(decideOp(MANUAL))).toEqual([
      { decision: 'approve', face_match: 'match', reason: 'Checked against the selfie' },
    ]);
    expect(console.keys(decideOp(MANUAL))[0]).toMatch(/.+/);
    await expect(page.getByTestId('media.no_open_case')).toBeVisible();
  });

  test("reject with the API's reason codes; claim and release", async ({ page }) => {
    const { console } = await open(page, `/safety/media/${NUDITY}`);
    await expect(page.getByTestId('media.reveal')).toBeVisible();
    await page.getByTestId('media.claim').click();
    await expect(page.getByTestId('media.release')).toBeVisible();
    expect(console.keys(`POST /admin/v1/media/${NUDITY}/claim`)[0]).toMatch(/.+/);
    await page.getByTestId('media.reject').click();
    const dialog = page.getByTestId('media.reject_dialog');
    await expect(dialog.getByTestId('media.reject_dialog.code').locator('option')).toHaveText([
      'Pick a reason',
      'Contact details in image',
      'Nudity',
      'Not you',
      'Colour filter',
      'Other person in main photo',
    ]);
    await dialog.getByTestId('media.reject_dialog.code').selectOption('nudity');
    await dialog.getByTestId('media.reject_dialog.reason').fill('Explicit');
    await dialog.getByTestId('media.reject_dialog.confirm').click();
    await expect(page.getByText('Rejected. The member has been told.')).toBeVisible();
    expect(console.sent(decideOp(NUDITY))).toEqual([
      { decision: 'reject', reason: 'Explicit', reason_code: 'nudity' },
    ]);
  });

  test('hide says a main photo hides the profile; escalate sends the media back up', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/media/${NUDITY}`);
    await page.getByTestId('media.hide').click();
    await expect(page.getByTestId('media.hide_dialog.notice')).toContainText(
      'the profile is hidden instead until a new main photo passes',
    );
    await page.getByTestId('media.hide_dialog.reason').fill('Fine until reported');
    await page.getByTestId('media.hide_dialog.confirm').click();
    await expect(page.getByText('Hidden.')).toBeVisible();
    expect(console.sent(decideOp(NUDITY))).toEqual([
      { decision: 'hide', reason: 'Fine until reported' },
    ]);
    await page.goto(`/safety/media/${FILTERED}`);
    await page.getByTestId('media.escalate').click();
    await page.getByTestId('media.escalate_dialog.reason').fill('Possible impersonation');
    await page.getByTestId('media.escalate_dialog.confirm').click();
    await expect(page.getByText('Escalated.')).toBeVisible();
    expect(console.sent(decideOp(FILTERED))).toEqual([
      { decision: 'escalate', reason: 'Possible impersonation' },
    ]);
    await expect(page.getByTestId('media.cases')).toContainText('Escalated');
  });

  test("another reviewer's claim, a media still processing, and one out of reach", async ({
    page,
  }) => {
    await open(page, `/safety/media/${HELD}`);
    await expect(page.getByTestId('media.claimed_by_other')).toBeVisible();
    await expect(page.getByTestId('media.approve')).toBeDisabled();
    await expect(page.getByTestId('media.claim')).toHaveCount(0);
    await page.goto(`/safety/media/${PROCESSING}`);
    await expect(page.getByTestId('media.preview_processing')).toBeVisible();
    await expect(page.getByTestId('media.approve_blocked')).toContainText('still being processed');
    await page.goto(`/safety/media/${GONE}`);
    await expect(page.getByTestId('media.not_found')).toBeVisible();
  });

  test('a voice prompt opens in the voice player, never blurred', async ({ page }) => {
    await open(page, `/safety/media/${VOICE}`);
    // The shared voice player (its playback is the ui-web component's own test).
    await expect(page.getByRole('group', { name: 'Voice prompt' })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Voice prompt' })).toContainText(
      'Space plays or pauses.',
    );
    await expect(page.getByTestId('media.reveal')).toHaveCount(0);
  });

  test('prompts: approve, remove with no Undo; the recording out of scope reads the transcript', async ({
    page,
  }) => {
    const { console, state } = await open(page, '/safety/media?tab=prompts');
    const text = page.locator(`[data-testid="prompt.row"][data-answer-id="${TEXT_ANSWER}"]`);
    const voice = page.locator(`[data-testid="prompt.row"][data-answer-id="${VOICE_ANSWER}"]`);
    await expect(text.getByTestId('prompt.text')).toHaveText('Call me on 0803 000 0000');
    await expect(text.getByTestId('prompt.labels')).toHaveText('contact_details 88%');
    await expect(voice.getByTestId('prompt.transcript')).toHaveText(
      'Hello, I love long walks by the lagoon.',
    );
    await voice.getByTestId('prompt.listen').click();
    await expect(voice.getByTestId('prompt.voice_unavailable')).toContainText(
      'outside your review scope. Use the transcript.',
    );
    // Production refuses removal until the prompt reasons exist (GAP-MOD04-12).
    state.promptRemovalRefused = true;
    await text.getByTestId('prompt.remove').click();
    const dialog = page.getByTestId('prompt.remove_dialog');
    await expect(dialog.getByTestId('prompt.remove_dialog.notice')).toContainText(
      "Removing can't be undone.",
    );
    await dialog.getByTestId('prompt.remove_dialog.code').selectOption('contact_details_in_image');
    await dialog.getByTestId('prompt.remove_dialog.reason').fill('Phone number in the answer');
    await dialog.getByTestId('prompt.remove_dialog.confirm').click();
    await expect(dialog).toHaveCount(0);
    await expect(text.getByTestId('prompt.refused')).toContainText("can't be removed here yet");
    state.promptRemovalRefused = false;
    await text.getByTestId('prompt.remove').click();
    await dialog.getByTestId('prompt.remove_dialog.code').selectOption('contact_details_in_image');
    await dialog.getByTestId('prompt.remove_dialog.reason').fill('Phone number in the answer');
    await dialog.getByTestId('prompt.remove_dialog.confirm').click();
    await expect
      .poll(() => console.sent(`POST /admin/v1/prompts/${TEXT_ANSWER}/decide`).length)
      .toBe(2);
    await expect(page.getByText('Answer removed. The member has been told.')).toBeVisible();
    const op = `POST /admin/v1/prompts/${TEXT_ANSWER}/decide`;
    expect(console.sent(op).at(-1)).toEqual({
      decision: 'remove',
      reason: 'Phone number in the answer',
      reason_code: 'contact_details_in_image',
    });
    await voice.getByTestId('prompt.approve').click();
    await page.getByTestId('prompt.approve_dialog.reason').fill('Nothing wrong with it');
    await page.getByTestId('prompt.approve_dialog.confirm').click();
    await expect(page.getByText('Answer approved.')).toBeVisible();
    expect(console.sent(`POST /admin/v1/prompts/${VOICE_ANSWER}/decide`)).toEqual([
      { decision: 'approve', reason: 'Nothing wrong with it' },
    ]);
  });

  test('P-1021: C2 a 422 on a prompt decision keeps the dialog open with the reason and the field error', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/media?tab=prompts');
    const op = `POST /admin/v1/prompts/${TEXT_ANSWER}/decide`;
    console.answer(op, () =>
      problem(422, 'validation', {
        errors: [{ path: 'reason', code: 'contact_details', message: 'English' }],
      }),
    );
    const text = page.locator(`[data-testid="prompt.row"][data-answer-id="${TEXT_ANSWER}"]`);
    await text.getByTestId('prompt.approve').click();
    const dialog = page.getByTestId('prompt.approve_dialog');
    await dialog.getByTestId('prompt.approve_dialog.reason').fill('Call 0803 000 0000 to check');
    await dialog.getByTestId('prompt.approve_dialog.confirm').click();
    await expect(dialog.getByTestId('prompt.approve_dialog.reason')).toHaveAccessibleDescription(
      /Remove contact details from Your reason\./,
    );
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('prompt.approve_dialog.reason')).toHaveValue(
      'Call 0803 000 0000 to check',
    );
    await expect(text.getByTestId('prompt.refused')).toHaveCount(0);
    expect(console.sent(op)).toHaveLength(1);
  });

  // P-1182 (TRX-956, P-1174 sweep): the "Press to reveal" label lies over a blurred picture,
  // whose colours no token controls, so axe could only mark its contrast for review. The label
  // sits on its own solid chip, which axe can measure, in both themes, on the grid and the page.
  for (const theme of ['light', 'dark'] as const) {
    test(`the reveal label's contrast is measurable and passes in ${theme}`, async ({ page }) => {
      await page.addInitScript((value) => localStorage.setItem('mm-theme', value), theme);
      await open(page);
      const reveal = `[data-testid="media.card"][data-media-id="${NUDITY}"] [data-testid="media.reveal"]`;
      await expect(page.locator(reveal)).toBeVisible();
      expect(await ruleFindings(page, ['color-contrast'], { include: reveal })).toEqual([]);
      await page.goto(`/safety/media/${NUDITY}`);
      await expect(page.getByTestId('media.reveal')).toBeVisible();
      expect(
        await ruleFindings(page, ['color-contrast'], { include: '[data-testid="media.reveal"]' }),
      ).toEqual([]);
    });
  }

  test('no accessibility violations on the grid, a media page and the prompts', async ({
    page,
  }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
    await page.goto(`/safety/media/${MANUAL}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    expect(await violations(page)).toEqual([]);
    await page.goto('/safety/media?tab=prompts');
    await expect(page.getByTestId('prompt.row').first()).toBeVisible();
    expect(await violations(page)).toEqual([]);
  });
});
