import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';
import {
  APPROVED_EN,
  DRAFT_EN,
  GONE_ARTICLE,
  MINE_IN_REVIEW,
  NEW_ARTICLE,
  PUBLISHED_EN,
  REVIEW_PCM,
  SAFETY_REVIEW,
  STAFF_DRAFT,
  answerSupportHelp,
} from './support/support-help';

// Admin spec A27 `/support/help` (MOD-14-ADM, P-0743; MOD-14-API-04; MOD-14 plan rule 2; TRX-520).

const EDITOR = ['help.manage', 'content.review'];

const open = async (
  page: Page,
  path = '/support/help',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: EDITOR, ...initial });
  answerRbac(console);
  answerApprovals(console);
  const help = answerSupportHelp(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...help };
};

const titles = (page: Page) => page.getByTestId('help.table').getByTestId('help.row_title');
const article = (id: string) => `/admin/v1/help/articles/${id}`;

test.describe('help centre (A27, P-0743)', () => {
  test('the list: every locale row, views and helpful %, filters in the URL', async ({ page }) => {
    await open(page);
    await expect(titles(page)).toHaveCount(8);
    const row = (title: string) =>
      page.getByRole('row').filter({ has: page.getByText(title, { exact: true }) });
    const refunds = row('Refunds');
    await expect(refunds.getByTestId('help.helpful')).toHaveText('75% (9 yes, 3 no)');
    await expect(row('Refund dey').getByTestId('help.helpful')).toHaveText('No answers yet');
    // P-1208 (GAP-MOD14-63): of the No answers, those followed by a chat from the article.
    await expect(refunds.getByTestId('help.no_then_chat')).toHaveText('2 of 3');
    await expect(row('Refund dey').getByTestId('help.no_then_chat')).toHaveText('0 of 0');
    await page.getByTestId('help.status').selectOption('in_review');
    await expect(page).toHaveURL(/status=in_review/);
    await expect(titles(page)).toHaveText(['Refund dey', 'Cancel Premium', 'Report someone'], {
      useInnerText: true,
    });
    await page.getByTestId('help.locale').selectOption('pcm');
    await expect(titles(page)).toHaveText(['Refund dey']);
  });

  test('P-1201: the audience column, filter (in the URL) and the API query', async ({ page }) => {
    const { console } = await open(page);
    const row = (title: string) =>
      page.getByRole('row').filter({ has: page.getByText(title, { exact: true }) });
    await expect(row('Refund runbook').getByTestId('help.row_audience')).toHaveText('Staff');
    await expect(row('Refunds').getByTestId('help.row_audience')).toHaveText('Members');
    await page.getByTestId('help.audience').selectOption('staff');
    await expect(page).toHaveURL(/audience=staff/);
    await expect(titles(page)).toHaveText(['Refund runbook', 'Chargeback runbook']);
    const last = console.state.calls
      .filter((call) => call.path === '/admin/v1/help/articles')
      .at(-1);
    expect(new URLSearchParams(last?.query).get('audience')).toBe('staff');
    await page.getByTestId('help.audience').selectOption('member');
    await expect(titles(page)).toHaveCount(6);
    // A staff draft opens in A27 like any other, its audience in the editor.
    await page.goto(`/support/help/articles/${STAFF_DRAFT}`);
    await expect(page.getByTestId('help.audience_pick')).toHaveValue('staff');
    // Ruling (1), 28 Dec 2026: a changed audience applies at the next publish, and the editor says so.
    await expect(page.getByTestId('help.audience_republish')).toHaveCount(0);
    await page.getByTestId('help.audience_pick').selectOption('member');
    await expect(page.getByTestId('help.audience_republish')).toContainText('Republish to apply');
    await page.getByTestId('help.audience_pick').selectOption('staff');
    await expect(page.getByTestId('help.audience_republish')).toHaveCount(0);
  });

  test('without help.manage the shell refuses the page and nothing is read', async ({ page }) => {
    const { console } = await open(page, '/support/help', { permissions: ['support.tickets'] });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
    expect(console.sent('GET /admin/v1/help/articles')).toEqual([]);
  });

  test('categories: in order; a new one with its reason and key; a change with If-Match; a key in use', async ({
    page,
  }) => {
    const { console } = await open(page, '/support/help/categories');
    const keys = page.getByTestId('help.categories_table').getByTestId('help.category_row');
    await expect(keys).toHaveText(['account', 'billing', 'safety']);

    await page.getByTestId('help.new_category').click();
    await page.getByTestId('help.category_key').fill('groups');
    await page.getByTestId('help.category_titleKey').fill('help.cat.groups');
    await page.getByTestId('help.category_icon').fill('users');
    await page.getByTestId('help.category_sort').fill('25');
    await page.getByTestId('help.category_reason').fill('Groups launch');
    await page.getByTestId('help.category_save').click();
    await expect(page.getByText('Category saved.')).toBeVisible();
    expect(console.sent('POST /admin/v1/help/categories')).toEqual([
      {
        key: 'groups',
        title_key: 'help.cat.groups',
        icon: 'users',
        sort: 25,
        is_active: true,
        reason: 'Groups launch',
      },
    ]);
    expect(console.keys('POST /admin/v1/help/categories')[0]).toMatch(/.+/);
    await expect(keys).toHaveText(['account', 'billing', 'groups', 'safety']);

    await page.getByRole('button', { name: 'Edit billing' }).click();
    await page.getByTestId('help.category_sort').fill('5');
    await page.getByTestId('help.category_reason').fill('Billing first');
    await page.getByTestId('help.category_save').click();
    // The first save's toast may still be showing.
    await expect(page.getByText('Category saved.').last()).toBeVisible();
    expect(console.sent('PATCH /admin/v1/help/categories/2')).toEqual([
      { sort: 5, reason: 'Billing first' },
    ]);
    // The edit carries an Idempotency-Key as well as If-Match (P-0994).
    expect(console.keys('PATCH /admin/v1/help/categories/2')[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    await expect(keys.first()).toHaveText('billing');

    await page.getByTestId('help.category_key').fill('account');
    await page.getByTestId('help.category_reason').fill('Rename');
    await page.getByTestId('help.category_save').click();
    await expect(page.getByText('Another category already has this key.')).toBeVisible();
  });

  test('P-1021: X8 (g) a category refused by the API says so under the field, on a new one and a change', async ({
    page,
  }) => {
    const { console } = await open(page, '/support/help/categories');
    const refused = (path: string) => () =>
      problem(422, 'validation', { errors: [{ path, code: 'not_allowed', message: 'English' }] });
    console.answer('POST /admin/v1/help/categories', refused('icon'));
    console.answer('PATCH /admin/v1/help/categories/2', refused('title_key'));

    await page.getByTestId('help.new_category').click();
    await page.getByTestId('help.category_key').fill('groups');
    await page.getByTestId('help.category_titleKey').fill('help.cat.groups');
    await page.getByTestId('help.category_icon').fill('rocket');
    await page.getByTestId('help.category_sort').fill('25');
    await page.getByTestId('help.category_reason').fill('Groups launch');
    await page.getByTestId('help.category_save').click();
    await expect(page.getByTestId('help.category_icon')).toHaveAccessibleDescription(
      /That choice for Icon isn.t available\. Pick another\./,
    );
    await expect(page.getByTestId('help.category_icon')).toHaveValue('rocket');
    await expect(page.getByTestId('help.category_reason')).toHaveValue('Groups launch');

    await page.getByRole('button', { name: 'Edit billing' }).click();
    await page.getByTestId('help.category_titleKey').fill('help.cat.money');
    await page.getByTestId('help.category_reason').fill('Clearer title');
    await page.getByTestId('help.category_save').click();
    await expect(page.getByTestId('help.category_titleKey')).toHaveAccessibleDescription(
      /That choice for Title key isn.t available\. Pick another\./,
    );
    await expect(page.getByTestId('help.category_titleKey')).toHaveValue('help.cat.money');
    await expect(page.getByTestId('help.category_reason')).toHaveValue('Clearer title');
  });

  test('a new article: its errors, then a draft with a reason and a key, opened after', async ({
    page,
  }) => {
    const { console } = await open(page, '/support/help/articles/new');
    await page.getByTestId('help.save').click();
    await expect(page.getByText('Choose a category.')).toBeVisible();
    await expect(
      page.getByText('Use 3 to 80 lower-case letters, digits or hyphens.'),
    ).toBeVisible();
    expect(console.sent('POST /admin/v1/help/articles')).toEqual([]);

    await page.getByTestId('help.category_key').selectOption('account');
    await page.getByTestId('help.locale_pick').selectOption('fr');
    await page.getByTestId('help.slug').fill('delete-account');
    await page.getByTestId('help.title').fill('Supprimer le compte');
    await expect(page.getByTestId('help.audience_pick')).toHaveValue('member');
    await page.getByTestId('help.audience_pick').selectOption('staff');
    await page.getByTestId('help.steps').fill('Ouvrez Réglages\n\nTouchez Compte');
    await page.getByTestId('help.platform_all').uncheck();
    await page.getByTestId('help.platform_ios').check();
    await page.getByTestId('help.reason').fill('French version');
    await page.getByTestId('help.save').click();
    await expect(page.getByText('Draft created.')).toBeVisible();
    expect(console.sent('POST /admin/v1/help/articles')).toEqual([
      {
        slug: 'delete-account',
        locale: 'fr',
        category_key: 'account',
        title: 'Supprimer le compte',
        audience: 'staff',
        steps: ['Ouvrez Réglages', 'Touchez Compte'],
        is_popular: false,
        related_ids: [],
        applies_to_plans: [],
        platforms: ['ios'],
        reason: 'French version',
      },
    ]);
    expect(console.keys('POST /admin/v1/help/articles')[0]).toMatch(/.+/);
    await expect(page).toHaveURL(new RegExp(`/support/help/articles/${NEW_ARTICLE}$`));
  });

  test('a slug already used in that language is shown on the slug', async ({ page }) => {
    await open(page, '/support/help/articles/new');
    await page.getByTestId('help.category_key').selectOption('billing');
    await page.getByTestId('help.slug').fill('refunds');
    await page.getByTestId('help.title').fill('Refunds again');
    await page.getByTestId('help.reason').fill('Duplicate try');
    await page.getByTestId('help.save').click();
    await expect(page.getByText('This slug is already used in this language.')).toBeVisible();
  });

  test('an edit sends only what changed with If-Match; past draft it says the article goes back to draft', async ({
    page,
  }) => {
    const { console } = await open(page, `/support/help/articles/${APPROVED_EN}`);
    await expect(page.getByTestId('help.back_to_draft')).toBeVisible();
    await expect(page.getByTestId('help.save')).toBeDisabled();
    await page.getByTestId('help.summary').fill('Move between Free, Premium and Gold');
    await page.getByTestId('help.reason').fill('Clearer summary');
    await page.getByTestId('help.save').click();
    await expect(page.getByText('Article saved.')).toBeVisible();
    expect(console.sent(`PATCH ${article(APPROVED_EN)}`)).toEqual([
      { summary: 'Move between Free, Premium and Gold', reason: 'Clearer summary' },
    ]);
    expect(console.keys(`PATCH ${article(APPROVED_EN)}`)[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    // The fake API answers 412 unless If-Match is the version it holds ("1"): the save proves it.
    await expect(page.getByTestId('help.facts')).toContainText('Draft');
    await expect(page.getByTestId('help.back_to_draft')).toHaveCount(0);
  });

  test('P-1208: the facts show how many No answers were followed by a chat (GAP-MOD14-63)', async ({
    page,
  }) => {
    await open(page, `/support/help/articles/${DRAFT_EN}`);
    const facts = page.getByTestId('help.facts');
    await expect(facts.getByTestId('help.helpful')).toHaveText('75% (9 yes, 3 no)');
    await expect(facts.getByTestId('help.no_then_chat')).toHaveText('2 of 3');
    await expect(facts).toContainText('No, then chat');
    await expect(facts).toContainText('those followed by a support chat opened from this article');
    await expect(facts).not.toContainText('not counted');
  });

  test('a published article being edited says members keep the live version', async ({ page }) => {
    await open(page, `/support/help/articles/${PUBLISHED_EN}`);
    await expect(page.getByTestId('help.back_to_draft')).toContainText(
      'Members keep seeing the published version',
    );
  });

  test('changed elsewhere meanwhile: 412, then "Load the latest" shows it', async ({ page }) => {
    const { changeElsewhere } = await open(page, `/support/help/articles/${DRAFT_EN}`);
    changeElsewhere(DRAFT_EN);
    await page.getByTestId('help.title').fill('Refunds, step by step');
    await page.getByTestId('help.reason').fill('Better title');
    await page.getByTestId('help.save').click();
    await expect(page.getByTestId('help.stale')).toBeVisible();
    await page.getByRole('button', { name: 'Load the latest' }).click();
    await expect(page.getByTestId('help.title')).toHaveValue('Refunds (edited elsewhere)');
  });

  test('submit: a reason first, then sent with it and a key', async ({ page }) => {
    const { console } = await open(page, `/support/help/articles/${DRAFT_EN}`);
    const workflow = page.getByTestId('help.workflow');
    await workflow.getByTestId('help.action_submit').click();
    await expect(workflow).toContainText('Enter a reason of at least 5 characters.');
    expect(console.sent(`POST ${article(DRAFT_EN)}/submit`)).toEqual([]);
    await page.getByTestId('help.workflow_reason').fill('Ready for review');
    await workflow.getByTestId('help.action_submit').click();
    await expect(page.getByText('Done.')).toBeVisible();
    expect(console.sent(`POST ${article(DRAFT_EN)}/submit`)).toEqual([
      { reason: 'Ready for review' },
    ]);
    expect(console.keys(`POST ${article(DRAFT_EN)}/submit`)[0]).toMatch(/.+/);
    await expect(page.getByTestId('help.facts')).toContainText('In review');
  });

  test('the last editor cannot approve: the button is held and says why', async ({ page }) => {
    await open(page, `/support/help/articles/${MINE_IN_REVIEW}`);
    await expect(page.getByTestId('help.action_approve')).toBeDisabled();
    await expect(page.getByTestId('help.blocked_approve')).toHaveText(
      'You made the last change, so someone else must do this.',
    );
  });

  test('pcm: approve waits for the native review; after it, approve goes through', async ({
    page,
  }) => {
    const { console } = await open(page, `/support/help/articles/${REVIEW_PCM}`);
    await expect(page.getByTestId('help.native_state')).toHaveText('Not yet done');
    await expect(page.getByTestId('help.action_approve')).toBeDisabled();
    await expect(page.getByTestId('help.blocked_approve')).toContainText('native speaker');
    await page.getByTestId('help.workflow_reason').fill('Checked by a native speaker');
    await page.getByTestId('help.action_native-review').click();
    await expect(page.getByText('Done.')).toBeVisible();
    await expect(page.getByTestId('help.native_state')).not.toHaveText('Not yet done');
    await page.getByTestId('help.workflow_reason').fill('Approved for members');
    await page.getByTestId('help.action_approve').click();
    await expect(page.getByTestId('help.facts')).toContainText('Approved');
    expect(console.sent(`POST ${article(REVIEW_PCM)}/approve`)).toEqual([
      { reason: 'Approved for members' },
    ]);
  });

  test('a safety article: no approve without content.review_safety; with it, approve shows', async ({
    page,
  }) => {
    await open(page, `/support/help/articles/${SAFETY_REVIEW}`);
    await expect(page.getByTestId('help.action_approve')).toHaveCount(0);
  });

  test('a safety article with content.review_safety can be approved', async ({ page }) => {
    await open(page, `/support/help/articles/${SAFETY_REVIEW}`, {
      permissions: [...EDITOR, 'content.review_safety'],
    });
    await page.getByTestId('help.workflow_reason').fill('Safety lead approved');
    await page.getByTestId('help.action_approve').click();
    await expect(page.getByTestId('help.facts')).toContainText('Approved');
  });

  test('publish and archive are confirmed first', async ({ page }) => {
    const { console } = await open(page, `/support/help/articles/${APPROVED_EN}`);
    await page.getByTestId('help.workflow_reason').fill('Go live');
    await page.getByTestId('help.action_publish').click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Members will see this version.');
    await dialog.getByRole('button', { name: 'Publish' }).click();
    await expect(page.getByTestId('help.facts')).toContainText('Published');
    expect(console.sent(`POST ${article(APPROVED_EN)}/publish`)).toEqual([{ reason: 'Go live' }]);

    await page.getByTestId('help.workflow_reason').fill('Out of date');
    await page.getByTestId('help.action_archive').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Archive' }).click();
    await expect(page.getByTestId('help.facts')).toContainText('Archived');
    await expect(page.getByTestId('help.no_actions')).toBeVisible();
  });

  test('other languages: an existing one links to it; a missing one starts its draft', async ({
    page,
  }) => {
    await open(page, `/support/help/articles/${DRAFT_EN}`);
    const translations = page.getByTestId('help.translations');
    await expect(translations.getByTestId('help.translation_pcm')).toContainText('In review');
    await translations.getByTestId('help.add_fr').click();
    await expect(page).toHaveURL(/\/support\/help\/articles\/new\?/);
    await expect(page.getByTestId('help.slug')).toHaveValue('refunds');
    await expect(page.getByTestId('help.locale_pick')).toHaveValue('fr');
    await expect(page.getByTestId('help.category_key')).toHaveValue('billing');
  });

  test('an article that does not exist says so; the nav shows the help centre', async ({
    page,
  }) => {
    await open(page, `/support/help/articles/${GONE_ARTICLE}`);
    await expect(page.getByTestId('help.not_found')).toBeVisible();
    await expect(
      page.getByTestId('shell.nav').getByRole('link', { name: 'Help centre' }),
    ).toBeVisible();
  });
});
